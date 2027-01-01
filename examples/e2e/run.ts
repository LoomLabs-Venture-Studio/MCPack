/**
 * MCPack's end-to-end example (SC2; D-20-08), without credentials:
 *
 *   npm ci && npm run build && npm run example:e2e
 *
 * An agent searches for a tool, makes a call with no plan, declares a plan,
 * and makes a refund over the rulebook's approval threshold. The gate is in
 * watch mode, because this process, the agent, shares an OS user with the
 * gate: it forwards each of those calls, records what enforce mode would have
 * done (`wouldBe`) and blocks nothing on risk, while a role-denied call is
 * still denied. The run then checks that every call reached the upstream
 * exactly once, with its arguments as the agent sent them, and that the
 * evidence chain verifies. Every step prints one line; the run exits 0 only
 * if every check passed.
 *
 * The enforce flow, where a refund over the threshold is held, a person
 * approves it through the approver API and the gate runs it, at most once,
 * needs a gate that runs as another OS user (docs/enforce-mode.md): it runs
 * in the `separate-user` CI job.
 *
 * `--upstream https` (21B contracts §8.4) is the same run with the gate given
 * a URL: this process starts `https-upstream.mjs`, a real SDK server over
 * HTTPS with the same tools and ledger that requires a token, and makes the
 * certificates and the token at the start of the run (`certificates.ts`). It
 * needs `openssl`. It adds one check: the token's text is in none of the run's
 * files or output but the two token files.
 *
 * Three processes (four with `--upstream https`):
 * - this one, playing two roles: the agent (an SDK 2.x `Client` over the
 *   SDK's `StdioClientTransport`, which starts the gate as a client starts a
 *   stdio server) and the auditor (the sink's records through
 *   `readFileSinkRecords` and `verifyEvidenceChain`, then
 *   `mcpack journal verify`);
 * - `gate.ts`: MCPack in proxy mode, in watch mode, with the checked-in
 *   `manifest.json`;
 * - `counting-upstream.mjs`, started by the gate: a real MCP server that
 *   writes every `tools/call` it receives to a ledger (`ledger.ts`).
 *
 * It uses only `node:*`, the MCP SDK and the package's public entry
 * (`test/examples-guard.test.ts` enforces that). `@llvs/mcpack` resolves to
 * the built package (`dist/`), so build first. The `mcpack` command is run as
 * the package's own `bin` with this Node (never `npx mcpack`, which would
 * fetch the 1.x release from npm).
 *
 * POSIX only (the journal, `fileKeyProvider`): on Windows, run it inside WSL.
 * The run directory is made under the system's temporary directory, which
 * must be a local disk (the journal refuses tmpfs): set TMPDIR if yours isn't.
 *
 * Options: `--keep` keeps the run directory (keys, journal, evidence, ledger)
 * after a passing run; a failing run always keeps it. `--upstream stripe` is
 * the Stripe check (`stripe.ts`): it takes only a test-mode key in
 * STRIPE_SECRET_KEY and exits 2, starting nothing, as its scenario isn't in
 * this release. `--upstream https` is described above. `--upstream counting`,
 * the default, is the run below.
 *
 * Self-tests: `MCPACK_E2E_FAULT=<fault>` breaks one property the run proves,
 * and the run must then fail (exit 1). `FAULTS` below lists them; CI runs
 * each. The `https-` ones need `--upstream https`, the others the default.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { readFileSinkRecords, verifyEvidenceChain } from '@llvs/mcpack';
import { makeHttpsFiles } from './certificates.js';
import type { HttpsFiles } from './certificates.js';
import type { CallerEvidenceRecord, Checkpoint, EvidenceRecord } from '@llvs/mcpack';
import { canonicalise, checkHoldArgHashes, checkWatchDelivery, parseLedger } from './ledger.js';
import type { ExpectedWatchDelivery } from './ledger.js';
import { LARGE_REFUND, LOOKUP, SMALL_REFUND, UNPLANNED_REFUND, agentMeta, agentOwnKeys, forwardedMeta } from './requests.js';
import { STRIPE_SCENARIO_UNAVAILABLE, stripeKeyProblem } from './stripe.js';

// ─── Settings ──────────────────────────────────────────────────────────────────

const GATE = fileURLToPath(new URL('./gate.ts', import.meta.url));
const HTTPS_UPSTREAM = fileURLToPath(new URL('./https-upstream.mjs', import.meta.url));

/** The longest any one wait may take: the gate's startup, a call, the gate's stop. */
const WAIT_MS = 60_000;
/** How often a wait polls. */
const POLL_MS = 200;

/** The self-tests, each with what it breaks. Every one must make the run exit 1. */
const FAULTS = {
  'deliver-twice': 'the upstream records the large refund (over the approval threshold) twice',
  'deliver-at-shutdown': 'the upstream records the large refund again while the gate stops',
  'drop-evidence': "one record is removed from the middle of the sink's first file before the audit",
  'drop-first-evidence': "the sink's first record is removed before the audit, as if the drain had never sent it",
  'view-differs': "the auditor is shown the large refund's record with 2500 cents (its facts) where 25000 cents reached the upstream",
  'drop-last-checkpoint': "the last checkpoint is removed from the sink's checkpoints.jsonl before the audit, as if the shutdown had not anchored the sink's last record",
  'evidence-after-delivery': "the upstream notes the journal's size from before the large refund's authorized record, as if the gate had delivered the call before writing it",
  'fresh-run-key': "the upstream records a fresh random idempotency key for the large refund, a key MCPack never sends on a call it only watches",
  'torn-journal-tail': "the start of a batch is appended to the journal before the audit, as if a write had been cut off after the shutdown's last batch",
  'torn-checkpoint-line': 'an incomplete line is appended to checkpoints.jsonl before the audit, as if an append had been cut off',
  'stderr-error-line': "the upstream writes an MCPack shutdown error line to the gate's stderr while the gate stops",
  'https-deliver-twice': 'the HTTPS upstream records the large refund twice',
  'https-echo-token': 'the auditor is given an output that contains the token',
  'https-wrong-ca': 'the gate is given a CA that did not sign the server certificate',
} as const;
type Fault = keyof typeof FAULTS;
/** The faults the upstream itself plays (counting-upstream.mjs): the gate passes MCPACK_E2E_FAULT on to it. */
const UPSTREAM_FAULTS: ReadonlySet<Fault> = new Set<Fault>(['deliver-twice', 'deliver-at-shutdown', 'evidence-after-delivery', 'fresh-run-key', 'stderr-error-line']);

/**
 * The upstream's ID in the gate's configuration (`gate.ts`). The agent, the rulebook and the evidence call its tools
 * `counting.<name>`; the upstream itself, and so its ledger, knows only `<name>`.
 */
const UPSTREAM_ID = 'counting';
const LOOKUP_TOOL = `${UPSTREAM_ID}.lookup_invoice`;
const REFUND_TOOL = `${UPSTREAM_ID}.issue_refund`;

const REFUND_LIMITS = { max_calls: 2, max_measure: 27_500 };
const PLAN = {
  goal: 'Refund two invoices for one customer',
  tools: [REFUND_TOOL],
  limits: { [REFUND_TOOL]: REFUND_LIMITS },
  expires_in_seconds: 600,
};

// ─── Output and checks ─────────────────────────────────────────────────────────

/** Every line printed, as written before the token is masked: the HTTPS run searches them for it. */
const printed: string[] = [];
/** The HTTPS run's token, once made: never printed, whatever a failing check quotes. */
let secret: string | undefined;
const out = (line: string): void => {
  printed.push(line);
  process.stdout.write(`${secret === undefined ? line : line.replaceAll(secret, '[the token]')}\n`);
};

/** A failed check: what was expected, and what happened. */
class CheckFailed extends Error {
  constructor(
    readonly role: string,
    readonly what: string,
    readonly detail: string,
  ) {
    super(`${role}: ${what}`);
  }
}

let checks = 0;

/** One step: passes (and prints its line) only when `ok`. */
function check(ok: boolean, role: string, what: string, detail = ''): asserts ok {
  if (!ok) throw new CheckFailed(role, what, detail);
  checks += 1;
  out(`PASS  ${role.padEnd(9)} ${what}`);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Wait on the steady clock until `ready()` is true or `ms` pass; whether it became true. */
async function until(ready: () => boolean | Promise<boolean>, ms: number, every = POLL_MS): Promise<boolean> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (await ready()) return true;
    if (performance.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}

/** Wait for `promise` for at most `ms`; the timer is cleared either way, so it never holds the process open. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

interface ToolResult {
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
  readonly isError?: boolean;
}

const textOf = (result: ToolResult): string => result.content?.find((part) => part.type === 'text')?.text ?? '';

/** `text` parsed as JSON, or undefined when it isn't JSON. */
function parsed(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

/** Whether `value` is `expected` (canonical JSON text), compared in canonical form. */
function sameJson(value: unknown, expected: string): boolean {
  try {
    return canonicalise(value) === expected;
  } catch {
    return false;
  }
}

/** The result's text as a JSON object, or `{}`. */
function bodyOf(result: ToolResult): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(textOf(result));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The package's own `bin` entry `name`, from its package.json, as npm links
 * it into node_modules/.bin. Found from where `@llvs/mcpack` resolves.
 */
function packageBin(name: string): string {
  let dir = dirname(fileURLToPath(import.meta.resolve('@llvs/mcpack')));
  for (;;) {
    const file = join(dir, 'package.json');
    if (existsSync(file)) {
      const pkg = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown; bin?: Record<string, unknown> };
      const bin = pkg.bin?.[name];
      if (pkg.name === '@llvs/mcpack' && typeof bin === 'string') return join(dir, bin);
    }
    if (dirname(dir) === dir) throw new Error(`the @llvs/mcpack package's "${name}" command wasn't found`);
    dir = dirname(dir);
  }
}

/** What every `mcpack` command printed: the HTTPS run searches it for the token. */
const commandOutput: string[] = [];

/** Run the package's `mcpack` command with this Node; its exit code and output. */
function mcpack(args: readonly string[]): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [packageBin('mcpack'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), WAIT_MS);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      commandOutput.push(stdout, stderr);
      resolve({ code, stdout, stderr });
    });
  });
}

/** The fault this run injects (the example's self-test), from MCPACK_E2E_FAULT. */
function faultOf(value: string | undefined): Fault | undefined {
  if (value === undefined || value === '') return undefined;
  if (Object.hasOwn(FAULTS, value)) return value as Fault;
  out(`MCPACK_E2E_FAULT must be one of ${Object.keys(FAULTS).join(', ')}, or unset`);
  process.exit(2);
}

/** A started `https-upstream.mjs`. */
interface HttpsUpstream {
  readonly url: string;
  /** Its stdout and stderr, as they arrive. */
  readonly lines: string[];
  /** Stop it and wait until it has exited. */
  stop(): Promise<void>;
}

/** Start `https-upstream.mjs` with the run's certificate and token; its URL is its first line. */
async function startHttpsUpstream(files: HttpsFiles, ledger: string, journal: string, fault: Fault | undefined, onSpawn: (kill: () => void) => void): Promise<HttpsUpstream> {
  const env = { ...getDefaultEnvironment(), ...(fault === 'https-deliver-twice' ? { MCPACK_E2E_FAULT: fault } : {}) };
  const child = spawn(
    process.execPath,
    [HTTPS_UPSTREAM, `--cert=${files.cert}`, `--key=${files.key}`, `--token-file=${files.serverToken}`, `--ledger=${ledger}`, `--journal=${journal}`],
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  onSpawn(() => child.kill('SIGKILL'));
  const lines: string[] = [];
  const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));
  for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', (line) => lines.push(line));
  const stop = async (): Promise<void> => {
    child.stdin.end();
    await within(exited, 5_000);
    child.kill('SIGKILL');
    await exited;
  };
  const listening = (): string | undefined => lines.find((line) => line.startsWith('https-upstream: listening '));
  await until(() => listening() !== undefined || child.exitCode !== null, WAIT_MS, 20);
  const url = listening()?.slice('https-upstream: listening '.length);
  if (url === undefined) {
    await stop();
    throw new Error(`https-upstream.mjs didn't start:\n${lines.join('\n')}`);
  }
  return { url, lines, stop };
}

/** Every file under `dir`. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : entry.isFile() ? [path] : [];
  });
}

/** Remove the record at line `index` (from 0) of the sink's first evidence file (the drop-evidence self-tests). */
function dropEvidenceRecord(evidenceDir: string, index: number): void {
  const first = readdirSync(evidenceDir).filter((name) => /^evidence-\d{16}\.jsonl$/.test(name)).sort()[0];
  if (first === undefined) return;
  const file = join(evidenceDir, first);
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.splice(index, 1);
  writeFileSync(file, lines.join('\n'));
}

/**
 * The checkpoints in a `checkpoints.jsonl` (docs/evidence.md), in the order appended: one per line; blank
 * lines skipped; a last line without its newline is an append that never completed, so it is left out.
 */
function checkpointsIn(file: string): Checkpoint[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const complete = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter((line) => line.trim() !== '');
  return complete.map((line) => JSON.parse(line) as Checkpoint);
}

/**
 * The one `MCPack:` line a clean run may print on the gate's stderr: the startup warning that the journal
 * directory's fsync p99 puts the latency budget above its ceiling, which depends on the machine's disk.
 */
const MACHINE_WARNING = /^MCPack: warning: fsync p99 in the journal directory is /;
/** The one mode line a gated start writes to stderr (21A-10; contracts draft §1.6): watch for this example, which gives no `config.enforce`. */
const STARTUP_LINE = /^MCPack: (watch mode \(config\.enforce isn't given\)|enforce mode): /;
/** The line a watch gate writes for a tool server it starts itself: this run's, unless the upstream is reached by URL. */
const OWN_SERVER_LINE = 'MCPack: this gate starts tool server "counting" as the gate\'s own user: it could read every key and credential, approve calls and change the record.';

/** A `sha384:` digest, as statement digests and policy hashes are written. */
const SHA384 = /^sha384:[0-9a-f]{96}$/;

/** A digest shortened for a PASS line: its method and 12 hex digits. */
const short = (digest: string): string => `${digest.slice(0, digest.indexOf(':') + 13)}…`;

/** Remove the last checkpoint from a `checkpoints.jsonl` (the drop-last-checkpoint self-test). */
function dropLastCheckpoint(file: string): void {
  const lines = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
  writeFileSync(file, lines.slice(0, -1).map((line) => `${line}\n`).join(''));
}

// ─── The run ───────────────────────────────────────────────────────────────────

/**
 * The first line of every run (contracts draft 1.11, "The example says what it runs in"): the agent and the gate
 * share an OS user, so the gate is in watch mode. A test and CI quote it.
 */
const WATCH_LINE = "watch mode: this run's agent and gate share a user, so the gate records and blocks nothing on risk (docs/enforce-mode.md)";

if (process.platform === 'win32') {
  out('The end-to-end example is POSIX only (the journal, the Unix socket and the key file): run it inside WSL.');
  process.exit(1);
}
const USAGE = 'usage: npm run example:e2e [-- [--keep] [--upstream counting|https|stripe]]';
let options: { readonly keep?: boolean; readonly upstream?: string };
try {
  options = parseArgs({ options: { keep: { type: 'boolean' }, upstream: { type: 'string' } } }).values;
} catch {
  out(USAGE);
  process.exit(2);
}
if (options.upstream !== undefined && !['counting', 'https', 'stripe'].includes(options.upstream)) {
  out(USAGE);
  process.exit(2);
}
if (options.upstream === 'stripe') {
  // The Stripe check (stripe.ts): a test-mode key only, checked before anything starts and never printed.
  out(stripeKeyProblem(process.env.STRIPE_SECRET_KEY) ?? STRIPE_SCENARIO_UNAVAILABLE);
  process.exit(2);
}
const keep = options.keep === true;
const https = options.upstream === 'https';
const fault = faultOf(process.env.MCPACK_E2E_FAULT);
if (fault !== undefined && fault.startsWith('https-') !== https) {
  out(`MCPACK_E2E_FAULT=${fault} ${https ? 'does not run with' : 'needs'} --upstream https`);
  process.exit(2);
}

const started = performance.now();
const runDir = mkdtempSync(join(tmpdir(), 'mcpack-e2e-'));
const journalDir = join(runDir, 'journal');
const evidenceDir = join(journalDir, 'evidence');
const ledgerFile = join(runDir, 'ledger.jsonl');

out(WATCH_LINE);
out('MCPack end-to-end example: proxy mode in watch mode, a plan, a refund over the threshold forwarded and recorded, verified evidence');
out(`run directory: ${runDir}`);
if (fault !== undefined) out(`self-test: MCPACK_E2E_FAULT=${fault} (${FAULTS[fault]}); this run must fail`);

/** The gate's stderr: MCPack's operator lines, the upstream's, and the gate's own `e2e-gate:` lines. */
const gateLines: string[] = [];
let agent: Client | undefined;
let gateStderrEnded: Promise<void> = Promise.resolve();
let httpsFiles: HttpsFiles | undefined;
let httpsUpstream: HttpsUpstream | undefined;

try {
  // ── Setup: the deployment keys ────────────────────────────────────────────
  const keysFile = join(runDir, 'keys.json');
  const keys = await mcpack(['keys', 'init', keysFile, '--json']);
  const keyIds = (keys.code === 0 ? (JSON.parse(keys.stdout) as { keyIds: Record<string, string> }).keyIds : {}) as Record<string, string>;
  check(
    keys.code === 0 && typeof keyIds.content === 'string' && typeof keyIds.principal === 'string',
    'setup',
    `mcpack keys init: key IDs ${Object.entries(keyIds).map(([purpose, id]) => `${purpose} ${id}`).join(', ')} (mode 600; keys never printed)`,
    `exit ${keys.code}: ${keys.stderr.trim()}`,
  );

  // ── The HTTPS form: certificates, the token and the server, before the gate ─
  if (https) {
    // Ctrl-C and SIGTERM stop the server and remove the certificates, keys and token files, then end the run as
    // the signal does (the gate stops as its stdin ends). SIGKILL can't be caught.
    let killUpstream: () => void = () => undefined;
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        killUpstream();
        rmSync(join(runDir, 'https'), { recursive: true, force: true });
        process.kill(process.pid, signal);
      });
    }
    httpsFiles = makeHttpsFiles(runDir);
    secret = httpsFiles.token;
    // The wrong-CA self-test: the gate's CA file holds a CA that signed nothing the server presents.
    if (fault === 'https-wrong-ca') writeFileSync(httpsFiles.ca, readFileSync(httpsFiles.otherCa));
    httpsUpstream = await startHttpsUpstream(httpsFiles, ledgerFile, join(journalDir, 'journal'), fault, (kill) => (killUpstream = kill));
    out(`upstream: https-upstream.mjs at ${httpsUpstream.url}, with a certificate and a token made for this run`);
  }

  // ── The agent connects: this starts the gate, which starts or reaches the upstream ───
  const transport = new StdioClientTransport({
    command: process.execPath,
    // The gate runs under the same TypeScript loader as this script (tsx).
    args: [...process.execArgv, GATE, runDir, ...(httpsUpstream === undefined ? [] : [httpsUpstream.url])],
    env: { ...getDefaultEnvironment(), ...(fault !== undefined && UPSTREAM_FAULTS.has(fault) ? { MCPACK_E2E_FAULT: fault } : {}) },
    stderr: 'pipe',
  });
  // With stderr: 'pipe', the transport gives the gate's stderr as a stream at once, before the gate starts.
  const stderr = transport.stderr;
  if (!(stderr instanceof Readable)) throw new Error("the SDK's StdioClientTransport gave no stderr stream");
  gateStderrEnded = new Promise((resolve) => stderr.once('end', () => resolve()).once('close', () => resolve()));
  createInterface({ input: stderr }).on('line', (line) => gateLines.push(line));
  const gateSaid = (prefix: string): string | undefined => gateLines.find((line) => line.startsWith(`e2e-gate: ${prefix}`));

  // The 2025 initialize handshake on this one process ('auto' would also start
  // a short-lived second copy of the gate to probe for the 2026 protocol).
  agent = new Client({ name: 'mcpack-e2e-agent', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
  try {
    await agent.connect(transport, { timeout: WAIT_MS });
  } catch (error) {
    check(false, 'agent', 'connect to the gate over stdio', messageOf(error));
  }
  check(true, 'agent', `connected to the gate over stdio (MCPack ${https ? 'reached the counting upstream over HTTPS' : 'started the counting upstream'})`);
  // The gate says it is ready once `handle.metrics().copy.mode` is 'watch' (gate.ts). It serves stdio first, so the
  // agent may already be talking to it; the check below is on what it said.
  const ready = await until(() => gateSaid('ready') !== undefined || gateSaid('stopped') !== undefined, WAIT_MS);
  check(ready && gateSaid('ready') !== undefined, 'gate', "ready: handle.metrics().copy.mode is 'watch' (the gate came up in the mode this run's line says)", gateLines.join('\n'));

  /** What the agent sent to the upstream's tools directly, in order, as the ledger should show it (the arguments as sent, the forwarded `_meta`). */
  const sentToUpstream: ExpectedWatchDelivery[] = [];
  let requests = 0;
  /** Everything the gate answered the agent, `initialize` included: the HTTPS run searches it for the token. */
  const answers: unknown[] = [agent.getServerVersion(), agent.getInstructions(), agent.getServerCapabilities(), agent.getNegotiatedProtocolVersion()];
  /** One request, with the agent's `_meta` (`agentMeta`, every value unique to the request). `plan_handle` is the gate's, never forwarded. */
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    requests += 1;
    // The agent's keys, and two of MCPack's own with values it chose: the gate must pass none of MCPack's on.
    const meta = { ...agentMeta(requests), ...agentOwnKeys(requests) };
    if (name === LOOKUP_TOOL || name === REFUND_TOOL) {
      const { plan_handle: _planHandle, ...forwarded } = args;
      sentToUpstream.push({ tool: name.slice(`${UPSTREAM_ID}.`.length), arguments: forwarded, meta: forwardedMeta(meta) });
    }
    const result = (await agent!.callTool({ name, arguments: args, _meta: meta }, { timeout: WAIT_MS })) as ToolResult;
    answers.push(result);
    return result;
  };
  /** The ledger's text as the upstream has written it so far ('' before its first delivery). */
  const ledgerText = (): string => (existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8') : '');
  const deliveries = (): number => parseLedger(ledgerText()).length;

  const { tools: listedTools } = await agent.listTools();
  answers.push(listedTools);
  const listed = listedTools.map((tool) => tool.name);
  check(
    JSON.stringify(listed) === JSON.stringify(['search_tools', 'declare_intent', 'call_tool']),
    'agent',
    'tools/list: search_tools, declare_intent, call_tool (no schema dump)',
    JSON.stringify(listed),
  );

  const found = bodyOf(await call('search_tools', { query: 'refund an invoice' }));
  const foundTools = Array.isArray(found.tools) ? (found.tools as { name?: unknown; schema?: unknown }[]) : [];
  check(
    foundTools.some((tool) => tool.name === REFUND_TOOL && tool.schema !== undefined),
    'agent',
    `search_tools "refund an invoice": ${foundTools.map((tool) => String(tool.name)).join(', ')}, with schemas`,
    JSON.stringify(found),
  );

  const lookup = await call(LOOKUP_TOOL, LOOKUP);
  check(
    lookup.isError !== true && bodyOf(lookup).invoice_id === LOOKUP.invoice_id && deliveries() === 1,
    'agent',
    `${LOOKUP_TOOL} ${LOOKUP.invoice_id} (needs no plan): ran, ${textOf(lookup)}`,
    textOf(lookup),
  );

  // Enforce mode refuses this call (PLAN_REQUIRED). Watch forwards it and records what enforce would have done.
  const unplanned = await call(REFUND_TOOL, UNPLANNED_REFUND);
  check(
    unplanned.isError !== true && textOf(unplanned).startsWith(`Refunded ${UNPLANNED_REFUND.amount} cents on ${UNPLANNED_REFUND.invoice_id}`) && deliveries() === 2,
    'agent',
    `${REFUND_TOOL} ${UNPLANNED_REFUND.invoice_id} ${UNPLANNED_REFUND.amount} cents without a plan: forwarded, "${textOf(unplanned)}" (enforce mode would refuse it; watch records that)`,
    textOf(unplanned),
  );

  const plan = bodyOf(await call('declare_intent', PLAN));
  const planHandle = plan.plan_handle;
  check(
    plan.status === 'approved' && typeof planHandle === 'string',
    'agent',
    `declare_intent (${REFUND_TOOL}, at most ${REFUND_LIMITS.max_calls} calls and ${REFUND_LIMITS.max_measure} cents): approved by rule`,
    JSON.stringify(plan),
  );

  const small = await call(REFUND_TOOL, { ...SMALL_REFUND, plan_handle: planHandle });
  check(
    small.isError !== true && textOf(small).startsWith(`Refunded ${SMALL_REFUND.amount} cents on ${SMALL_REFUND.invoice_id}`) && deliveries() === 3,
    'agent',
    `${REFUND_TOOL} ${SMALL_REFUND.invoice_id} ${SMALL_REFUND.amount} cents under the plan: ran, "${textOf(small)}"`,
    textOf(small),
  );

  // Enforce mode holds this call for finance. Watch forwards it at once and records `wouldBe` hold.
  const large = await call(REFUND_TOOL, { ...LARGE_REFUND, plan_handle: planHandle });
  check(
    large.isError !== true && textOf(large).startsWith(`Refunded ${LARGE_REFUND.amount} cents on ${LARGE_REFUND.invoice_id}`) && bodyOf(large).status !== 'held' && deliveries() >= 4,
    'agent',
    `${REFUND_TOOL} ${LARGE_REFUND.invoice_id} ${LARGE_REFUND.amount} cents (over 10000): forwarded at once, not held, "${textOf(large)}" (enforce mode would hold it for finance; watch records that)`,
    textOf(large),
  );

  // The ledger's exact count is checked below (a call delivered twice is the ledger's to catch, not this step's).
  const afterLarge = deliveries();

  // What watch still refuses: a name outside the caller's role is `Unknown tool`, as in enforce mode, and nothing is forwarded.
  const outside = await call('delete_invoice', LOOKUP);
  check(
    outside.isError === true && textOf(outside) === 'Unknown tool: delete_invoice' && deliveries() === afterLarge,
    'agent',
    'delete_invoice (not a tool of the agent\'s role): "Unknown tool: delete_invoice", nothing delivered (watch mode still denies on role)',
    textOf(outside),
  );

  const ledgerBeforeStop = ledgerText();
  const ledger = parseLedger(ledgerBeforeStop);
  // The large refund is the fourth call to the upstream. Its checks come first: they are the ones the faults break.
  const [expectedLookup, expectedUnplanned, expectedSmall, expectedLarge] = sentToUpstream as [ExpectedWatchDelivery, ExpectedWatchDelivery, ExpectedWatchDelivery, ExpectedWatchDelivery];
  const problemOf = (expected: ExpectedWatchDelivery, received = ledger): string => {
    const verdict = checkWatchDelivery(received, expected);
    return verdict.ok ? '' : verdict.problem;
  };
  const largeProblem = problemOf(expectedLarge);
  check(
    largeProblem === '',
    'ledger',
    `issue_refund ${LARGE_REFUND.invoice_id}: delivered exactly once, arguments as sent (invoice_id before amount, not canonical order), _meta the agent's note, traceparent, tracestate and baggage as sent and none of the mcpack/ keys it also sent`,
    largeProblem,
  );
  const otherProblems = [expectedLookup, expectedUnplanned, expectedSmall].map((expected) => problemOf(expected)).filter((problem) => problem !== '');
  // In the order the agent called them, one each.
  const order = [expectedLookup, expectedUnplanned, expectedSmall, expectedLarge].map((expected) => ledger.findIndex((delivery) => delivery.tool === expected.tool && JSON.stringify(delivery.arguments) === JSON.stringify(expected.arguments)));
  const inOrder = order.every((position, index) => position === index);
  check(
    otherProblems.length === 0 && ledger.length === 4 && inOrder,
    'ledger',
    `lookup_invoice ${LOOKUP.invoice_id}, issue_refund ${UNPLANNED_REFUND.invoice_id} (no plan) and ${SMALL_REFUND.invoice_id} (planned): delivered once each, arguments and _meta as sent (the agent's mcpack/ keys removed); ${ledger.length} deliveries in all, in the order called`,
    [...otherProblems, `${ledger.length} deliveries`, ...(inOrder ? [] : [`the deliveries are not in the order called (positions ${JSON.stringify(order)})`])].join('; '),
  );

  // ── The agent leaves; the gate stops in order and sends the last evidence ─
  await agent.close();
  agent = undefined;
  await within(gateStderrEnded, WAIT_MS);
  const stopped = gateSaid('stopped');
  check(
    stopped !== undefined,
    'gate',
    `${stopped?.slice('e2e-gate: '.length) ?? 'stopped'}: the final drain ran, then the journal and the upstream closed`,
    `the gate exited without finishing handle.destroy():\n${gateLines.join('\n')}`,
  );

  // The gate's exit code is its last line (gate.ts writes it as it exits), and MCPack logged no error or
  // unexpected warning: operator lines start `MCPack:`.
  const lastLine = gateLines[gateLines.length - 1];
  const startupLines = gateLines.filter((line) => STARTUP_LINE.test(line));
  const ownServerLines = gateLines.filter((line) => line === OWN_SERVER_LINE);
  const operatorLines = gateLines.filter((line) => line.startsWith('MCPack:') && !MACHINE_WARNING.test(line) && !STARTUP_LINE.test(line) && line !== OWN_SERVER_LINE);
  check(
    lastLine === 'e2e-gate: exit 0' && operatorLines.length === 0 && startupLines.length === 1 && ownServerLines.length === (https ? 0 : 1),
    'gate',
    // The text stays what CI and docs/walkthrough.md quote; the startup lines (the mode, the server the gate starts itself) are allowed besides.
    "exited with code 0; no MCPack: line on its stderr (but the machine's fsync warning, when its disk is slow)",
    [
      ...(lastLine === 'e2e-gate: exit 0' ? [] : [`the gate's last line is ${JSON.stringify(lastLine ?? null)}, not "e2e-gate: exit 0"`]),
      ...(startupLines.length === 1 ? [] : [`the gate wrote ${startupLines.length} mode lines, not one`]),
      ...(ownServerLines.length === (https ? 0 : 1) ? [] : [`the gate wrote ${ownServerLines.length} lines about a tool server it starts itself, not ${https ? 'none' : 'one'}`]),
      ...operatorLines,
    ].join('\n'),
  );

  // Nothing may reach the upstream while the gate stops (a retried run, the sweep, a re-dispatch).
  // The gate's stderr has ended, and the stdio upstream shares it, so that one has exited too; the
  // HTTPS one is this process's own child, and is stopped here.
  await httpsUpstream?.stop();
  const ledgerAfterStop = ledgerText();
  let afterProblems: string[];
  try {
    const after = parseLedger(ledgerAfterStop);
    afterProblems = [`${after.length} deliveries after the shutdown, ${ledger.length} before it`, ...sentToUpstream.map((expected) => problemOf(expected, after))];
  } catch (error) {
    afterProblems = [messageOf(error)];
  }
  check(
    ledgerAfterStop === ledgerBeforeStop,
    'ledger',
    `read again after the gate stopped: unchanged, ${ledger.length} deliveries; nothing reached the upstream during the shutdown`,
    afterProblems.filter((problem) => problem !== '').join('\n'),
  );

  // ── The auditor ───────────────────────────────────────────────────────────
  if (fault === 'drop-evidence') dropEvidenceRecord(evidenceDir, 1);
  if (fault === 'drop-first-evidence') dropEvidenceRecord(evidenceDir, 0);
  const checkpointsFile = join(evidenceDir, 'checkpoints.jsonl');
  if (fault === 'drop-last-checkpoint') dropLastCheckpoint(checkpointsFile);
  // A batch's first 20 bytes (its magic and part of its 44-byte header): a write cut off mid-header.
  if (fault === 'torn-journal-tail') appendFileSync(join(journalDir, 'journal'), readFileSync(join(journalDir, 'journal')).subarray(0, 20));
  if (fault === 'torn-checkpoint-line') appendFileSync(checkpointsFile, '{"deployment":"mcpack-e2e-example","evidenceHead":"sha384:');
  const records = await readFileSinkRecords(evidenceDir);
  const setting = { alg: 'sha384', contentKeyId: keyIds.content!, principalKeyId: keyIds.principal! } as const;
  const chain = verifyEvidenceChain(records, { setting });
  /** The sink's records, their shapes checked by verifyEvidenceChain (nothing below runs unless it passed). */
  const evidence = records as readonly EvidenceRecord[];
  // verifyEvidenceChain checks the records it is given; that they start at the deployment's
  // first record is the auditor's to require (without `after`, any first evidenceSeq is accepted).
  const firstSeq = evidence[0]?.evidenceSeq;
  const lastSeq = chain.ok ? chain.last?.evidenceSeq : undefined;
  check(
    chain.ok && firstSeq === 1 && lastSeq === records.length,
    'auditor',
    `readFileSinkRecords and verifyEvidenceChain (sha384, ${setting.contentKeyId}/${setting.principalKeyId}): ${records.length} records, evidenceSeq ${firstSeq ?? '?'}-${lastSeq ?? '?'}, from the deployment's first record with none missing, every hash recomputed`,
    !chain.ok
      ? `${chain.problem} at record ${chain.index}: ${chain.message}`
      : firstSeq === undefined
        ? 'the sink holds no records'
        : `the sink's first record is evidenceSeq ${firstSeq}, not 1: it is missing the deployment's first records (${records.length} records through evidenceSeq ${String(lastSeq)})`,
  );

  const caller = evidence.filter((record): record is CallerEvidenceRecord => 'principalKey' in record);
  /** A decision's records: its decisionId up to the first dot. A run's later records add a suffix (`.completed`). */
  const stemOf = (record: CallerEvidenceRecord): string => record.decisionId.split('.')[0]!;
  /** The tool's records of one phase, in the order written. */
  const ofTool = (tool: string, phase: string): CallerEvidenceRecord[] => caller.filter((record) => record.tool === tool && record.phase === phase);
  /** What enforce mode would have done with a call, as the watch record says it: `wouldBe`, or '-' for a call enforce would have allowed. */
  const wouldBeOf = (record: CallerEvidenceRecord | undefined): string => (record?.wouldBe === undefined ? '-' : `${record.wouldBe.outcome} at ${record.wouldBe.stage}`);
  const [lookupRecord] = ofTool(LOOKUP_TOOL, 'authorized');
  const [unplannedRecord, smallRecord, largeRecord, ...moreRefunds] = ofTool(REFUND_TOOL, 'authorized');
  // The view-differs self-test: the large refund's record is read with another measure, as a defect in what the evidence says could show it.
  const largeShown =
    fault === 'view-differs' && largeRecord?.facts !== null && largeRecord?.facts !== undefined
      ? { ...largeRecord, facts: { ...largeRecord.facts, measure: SMALL_REFUND.amount, cumulative: SMALL_REFUND.amount } }
      : largeRecord;

  // What the record of the large refund says must be what the upstream received: the measure and the target the gate
  // read from the arguments are the ledger's amount and invoice (and so what enforce mode's approver would have been shown).
  const [receivedLarge] = ledger.filter((delivery) => delivery.tool === 'issue_refund' && JSON.stringify(delivery.arguments) === JSON.stringify(LARGE_REFUND));
  const receivedArgs = (receivedLarge?.arguments ?? {}) as { amount?: unknown; invoice_id?: unknown };
  const shownFacts = largeShown?.facts ?? {};
  check(
    receivedLarge !== undefined &&
      largeShown !== undefined &&
      largeShown.wouldBe?.outcome === 'hold' &&
      largeShown.wouldBe.stage === 'rules' &&
      largeShown.rulesFired.includes('hold.threshold') &&
      shownFacts.measure === receivedArgs.amount &&
      shownFacts.target === receivedArgs.invoice_id,
    'auditor',
    `the large refund's authorized record: wouldBe hold at rules (hold.threshold), and its facts, measure ${String(shownFacts.measure)} and target ${String(shownFacts.target)}, are what reached the upstream (${String(receivedArgs.amount)} cents on ${String(receivedArgs.invoice_id)})`,
    `the record says measure ${String(shownFacts.measure)} on ${String(shownFacts.target)}, wouldBe ${wouldBeOf(largeShown)}; the upstream received ${JSON.stringify(receivedLarge?.arguments)}`,
  );

  // Watch holds nothing: no record names a hold. The four-way argHash line (a hold's held, approval, authorized and
  // completed records carry one hash) has nothing to judge here; the enforce flow, which holds, runs it.
  const holdIds = [...new Set(caller.map((record) => record.holdId).filter((id): id is string => id !== null))];
  const hashProblems = holdIds.map((id) => checkHoldArgHashes(caller.filter((record) => record.holdId === id))).filter((problem) => problem !== '');
  check(
    holdIds.length === 0 && hashProblems.length === 0 && !caller.some((record) => record.phase === 'held' || record.phase === 'approval'),
    'auditor',
    'no record names a hold, and none is held or approved: watch holds nothing (where a hold exists, its held, approval, authorized and completed records carry one argHash)',
    [...holdIds.map((id) => `a record names hold ${id}`), ...hashProblems].join('; '),
  );

  const planRecords = caller.filter((record) => record.phase === 'plan' && record.outcome === 'allow');
  const deniedRecords = caller.filter((record) => record.phase === 'denied');
  /** A forwarded call's records: one authorized and one completed (both allow), in that order, of one decision. */
  const ranDirectly = (authorized: CallerEvidenceRecord | undefined): boolean => {
    const completed = caller.filter((record) => record.phase === 'completed' && authorized !== undefined && stemOf(record) === authorized.decisionId);
    return (
      authorized !== undefined &&
      authorized.outcome === 'allow' &&
      authorized.holdId === null &&
      completed.length === 1 &&
      completed[0]!.outcome === 'allow' &&
      completed[0]!.tool === authorized.tool &&
      authorized.evidenceSeq < completed[0]!.evidenceSeq
    );
  };
  const upstreamRecords = caller.filter((record) => record.tool === REFUND_TOOL || record.tool === LOOKUP_TOOL);
  // Every record is accounted for: the deployment's first checkpoint and the gate's start, the only gate records (no
  // gap, alarm_gap, clock or later checkpoint record), then the caller records: the 4 forwarded calls' two each, the
  // plan's one and the denied call's one.
  const expectedCallerRecords = 4 * 2 + 1 + 1;
  const [firstRecord, startRecord] = evidence;
  // Which tool servers the gate started as the gate's own user, and that nobody confirmed it: this is watch mode.
  const startSays = { mode: 'watch', stdioServers: https ? [] : ['counting'], declaration: [] };
  const gateRecords = evidence.filter((record) => !('principalKey' in record));
  // One rulebook was in force throughout: every record carries the policyHash of the deployment's first record.
  const policy = firstRecord?.policyHash;
  const otherPolicies = evidence.filter((record) => record.policyHash !== policy);
  check(
    [lookupRecord, unplannedRecord, smallRecord, largeRecord].every(ranDirectly) &&
      moreRefunds.length === 0 &&
      // What enforce mode would have done, as the record says: refuse the call with no plan, hold the large one, allow the rest.
      wouldBeOf(lookupRecord) === '-' &&
      wouldBeOf(unplannedRecord) === 'deny at plan' &&
      unplannedRecord!.rulesFired.includes('plan.required') &&
      wouldBeOf(smallRecord) === '-' &&
      wouldBeOf(largeRecord) === 'hold at rules' &&
      planRecords.length === 1 &&
      planRecords[0]!.wouldBe === undefined &&
      // Blocked on risk: nothing. The one refusal is the call outside the agent's role.
      deniedRecords.length === 1 &&
      deniedRecords[0]!.outcome === 'deny' &&
      deniedRecords[0]!.rulesFired.length === 1 &&
      deniedRecords[0]!.rulesFired[0] === 'tool.unknown' &&
      upstreamRecords.every((record) => record.upstream === UPSTREAM_ID) &&
      caller.length === expectedCallerRecords &&
      firstRecord?.phase === 'checkpoint' &&
      firstRecord.reason === 'first' &&
      startRecord?.phase === 'start' &&
      isDeepStrictEqual({ mode: startRecord.start.mode, stdioServers: startRecord.start.stdioServers, declaration: startRecord.start.declaration }, startSays) &&
      gateRecords.length === 2 &&
      evidence.length === 2 + expectedCallerRecords &&
      policy !== undefined &&
      SHA384.test(policy) &&
      otherPolicies.length === 0,
    'auditor',
    `the other records: for each of the 4 forwarded calls, authorized then completed (allow), of one decision, with wouldBe as enforce mode would have decided (the lookup and the planned small refund: nothing; the refund with no plan: deny at plan, plan.required; the large refund: hold at rules); the plan (allow); the one refusal, denied (tool.unknown), is the call outside the role, and nothing was refused on risk; every record about the upstream's tools names upstream "counting"; ` +
      `${evidence.length} records, each accounted for: the deployment's first checkpoint and the gate's start (${https ? 'it started no tool server itself' : 'it started "counting" as the gate\'s own user, confirmed by nobody'}), the only gate records (no gap, alarm_gap or clock record), then ${caller.length} caller records; ` +
      `every record carries the deployment's policyHash (${policy === undefined ? '?' : short(policy)})`,
    JSON.stringify(
      evidence.map((record) =>
        'principalKey' in record
          ? {
              evidenceSeq: record.evidenceSeq,
              phase: record.phase,
              outcome: record.outcome,
              decisionId: record.decisionId,
              tool: record.tool,
              rules: record.rulesFired,
              wouldBe: record.wouldBe,
              holdId: record.holdId,
              upstream: record.upstream,
              ...(record.policyHash === policy ? {} : { policyHash: record.policyHash }),
            }
          : { evidenceSeq: record.evidenceSeq, phase: record.phase, ...(record.policyHash === policy ? {} : { policyHash: record.policyHash }) },
      ),
    ) + `; ${evidence.length} records (${gateRecords.length} gate, ${caller.length} caller), ${2 + expectedCallerRecords} expected (2 gate, ${expectedCallerRecords} caller); the deployment's policyHash ${String(policy)}`,
  );

  // Evidence before acting, as far as it can be seen from outside the gate: the call's authorized record was
  // written to the journal file before the call reached the upstream. The upstream noted the file's size as
  // each call arrived; `mcpack journal verify` on a copy of that many bytes says which evidence records they
  // held (complete batches only: a batch still being written is reported as the tail, not read). This does not
  // show the record was durable (fsynced): bytes in the operating system's page cache read the same, and a
  // record that lands while the upstream is being called can be counted. A gate that dispatched before its
  // fsync could therefore pass this check on some runs. Its seq must start at 1: a compaction would have
  // replaced the file.
  const journalNow = readFileSync(join(journalDir, 'journal'));
  const authorizedRecords = caller.filter((record) => record.phase === 'authorized');
  const seenAtDelivery: string[] = [];
  const evidenceProblems: string[] =
    authorizedRecords.length === ledger.length ? [] : [`${authorizedRecords.length} authorized records for ${ledger.length} deliveries`];
  for (const [index, delivery] of ledger.entries()) {
    const what = `delivery ${delivery.n} (${delivery.tool})`;
    const authorized = authorizedRecords[index];
    const completed = caller.find(
      (record) =>
        authorized !== undefined &&
        record.phase === 'completed' &&
        record.tool === authorized.tool &&
        record.holdId === authorized.holdId &&
        record.evidenceSeq > authorized.evidenceSeq,
    );
    if (authorized === undefined || completed === undefined || authorized.tool !== `${UPSTREAM_ID}.${delivery.tool}`) {
      evidenceProblems.push(`${what}: no authorized and completed record of its own, in delivery order`);
      continue;
    }
    if (delivery.journalBytes === undefined || delivery.journalBytes > journalNow.length) {
      evidenceProblems.push(`${what}: the ledger notes no journal size within the journal (${String(delivery.journalBytes)} of ${journalNow.length} bytes)`);
      continue;
    }
    const copy = join(runDir, `journal-at-delivery-${delivery.n}`);
    mkdirSync(copy, { mode: 0o700 });
    writeFileSync(join(copy, 'journal'), journalNow.subarray(0, delivery.journalBytes), { mode: 0o600 });
    const atDelivery = await mcpack(['journal', 'verify', copy, '--json']);
    const prefix = parsed(atDelivery.stdout) as { seq?: { first?: unknown } | null; evidenceSeq?: { last?: unknown } | null; damage?: unknown } | undefined;
    const heldThrough = prefix?.evidenceSeq?.last;
    if (atDelivery.code !== 0 || prefix?.damage !== null || prefix.seq?.first !== 1 || typeof heldThrough !== 'number') {
      evidenceProblems.push(`${what}: mcpack journal verify on the journal's first ${delivery.journalBytes} bytes: exit ${atDelivery.code}: ${atDelivery.stdout.trim()} ${atDelivery.stderr.trim()}`);
      continue;
    }
    if (!(authorized.evidenceSeq <= heldThrough && heldThrough < completed.evidenceSeq)) {
      evidenceProblems.push(
        `${what}: when it arrived the journal held evidence through evidenceSeq ${heldThrough}, ` +
          `but its authorized record is evidenceSeq ${authorized.evidenceSeq} and its completed record ${completed.evidenceSeq}`,
      );
      continue;
    }
    seenAtDelivery.push(`${authorized.evidenceSeq} <= ${heldThrough} < ${completed.evidenceSeq}`);
  }
  check(
    evidenceProblems.length === 0,
    'auditor',
    `evidence before acting: as each of the ${ledger.length} calls reached the upstream, the journal file already held its authorized record (written, not shown to be fsynced) and not yet its completed one ` +
      `(mcpack journal verify on the file's bytes as the upstream found them; authorized <= held < completed: ${seenAtDelivery.join(', ')})`,
    evidenceProblems.join('\n'),
  );

  const verified = await mcpack(['journal', 'verify', journalDir, '--json', '--checkpoints', checkpointsFile]);
  let report: {
    damage?: unknown;
    tail?: unknown;
    evidenceSeq?: { last?: unknown };
    checkpoints?: { count?: unknown; tornLine?: unknown; divergence?: unknown };
  } = {};
  try {
    report = JSON.parse(verified.stdout) as typeof report;
  } catch {
    // Not JSON: the check below fails with the command's output.
  }
  const sinkLast = chain.ok ? chain.last?.evidenceSeq : undefined;
  check(
    // A stopped gate leaves no write half done: an incomplete last batch (`tail`) or checkpoint line (`tornLine`),
    // which verify reports without failing, would be a write the shutdown cut off.
    verified.code === 0 &&
      report.damage === null &&
      report.tail === null &&
      report.checkpoints?.tornLine === false &&
      report.checkpoints.divergence === null &&
      report.evidenceSeq?.last === sinkLast,
    'auditor',
    `mcpack journal verify --json --checkpoints: no damage, no torn batch or checkpoint line, no divergence (${String(report.checkpoints?.count)} checkpoints); the sink's last evidenceSeq ${String(sinkLast)} is the journal's`,
    [
      ...(report.tail === null || report.tail === undefined ? [] : [`the journal ends in an incomplete batch: ${JSON.stringify(report.tail)}`]),
      ...(report.checkpoints?.tornLine === true ? ['checkpoints.jsonl ends in an incomplete line'] : []),
      `exit ${verified.code}: ${verified.stdout.trim()} ${verified.stderr.trim()}`,
    ].join('\n'),
  );

  // No divergence says only that each checkpoint matches the journal. The shutdown's last checkpoint must
  // also anchor everything the sink holds, so a rewrite of the sink's tail can't go unnoticed.
  const checkpoints = checkpointsIn(checkpointsFile);
  const latest = checkpoints[checkpoints.length - 1];
  const tail = chain.ok ? chain.last : null;
  const checkpointPolicies = checkpoints.filter((checkpoint) => checkpoint.policyHash !== policy);
  check(
    latest !== undefined && tail !== null && latest.evidenceSeq === tail.evidenceSeq && latest.evidenceHead === tail.hash && checkpointPolicies.length === 0,
    'auditor',
    `checkpoints.jsonl: the last checkpoint anchors the sink's last record (evidenceSeq ${String(tail?.evidenceSeq)}, evidenceHead ${tail === null ? '?' : short(tail.hash)}); ` +
      `every checkpoint names the deployment's policyHash`,
    latest === undefined
      ? `${checkpointsFile} holds no checkpoint`
      : [
          ...(tail !== null && latest.evidenceSeq === tail.evidenceSeq && latest.evidenceHead === tail.hash
            ? []
            : [`the last checkpoint names evidenceSeq ${latest.evidenceSeq} (${latest.evidenceHead}), but the sink's last record is evidenceSeq ${String(tail?.evidenceSeq)} (${String(tail?.hash)})`]),
          ...checkpointPolicies.map((checkpoint) => `the checkpoint at seq ${checkpoint.seq} names policyHash ${checkpoint.policyHash}, not the deployment's ${String(policy)}`),
        ].join('\n'),
  );

  // The HTTPS form's one extra check, over everything the run wrote and printed.
  if (httpsFiles !== undefined && httpsUpstream !== undefined) {
    const { token, gateToken, serverToken } = httpsFiles;
    const outputs: readonly (readonly [string, readonly string[]])[] = [
      ["this run's output", printed],
      ["the gate's stderr", gateLines],
      ["the upstream's output", httpsUpstream.lines],
      ["the mcpack commands' output", commandOutput],
      ["the gate's answers to the agent", [JSON.stringify(answers)]],
      ...(fault === 'https-echo-token' ? [['an output added by this self-test', [`Authorization: Bearer ${token}`]] as const] : []),
    ];
    // The two token files hold the token, so the same walk and the same read must find both: otherwise the
    // search didn't search, and finding nothing elsewhere would prove nothing.
    const files = filesUnder(runDir);
    const holding = files.filter((file) => readFileSync(file).includes(token));
    const isTokenFile = (file: string): boolean => file === gateToken || file === serverToken;
    const inTokenFiles = holding.filter(isTokenFile).length;
    const searched = files.filter((file) => !isTokenFile(file));
    const found = [
      ...holding.filter((file) => !isTokenFile(file)),
      ...outputs.filter(([, lines]) => lines.some((line) => line.includes(token))).map(([name]) => name),
    ];
    check(
      found.length === 0 && inTokenFiles === 2,
      'auditor',
      `the token appears in none of the run's ${searched.length} files or its output (this run's, the gate's, the upstream's, the mcpack commands', the answers to the agent), only in the 2 token files`,
      inTokenFiles === 2 ? `the token appears in: ${found.join(', ')}` : `the search found the token in ${inTokenFiles} of the 2 token files`,
    );
  }

  out(`PASS  all ${checks} checks in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  if (keep) out(`kept: ${runDir}`);
  else rmSync(runDir, { recursive: true, force: true });
} catch (error) {
  if (error instanceof CheckFailed) {
    out(`FAIL  ${error.role.padEnd(9)} ${error.what}`);
    for (const line of error.detail.split('\n')) if (line !== '') out(`        ${line}`);
  } else {
    out(`FAIL  ${messageOf(error)}`);
  }
  if (agent !== undefined) await agent.close().catch(() => undefined);
  await within(gateStderrEnded, 5_000);
  if (gateLines.length > 0) {
    out("the gate's stderr:");
    for (const line of gateLines) out(`  ${line}`);
  }
  out(`kept for inspection: ${runDir}`);
  out(`FAILED after ${checks} passing checks (${((performance.now() - started) / 1000).toFixed(1)} s)`);
  process.exitCode = 1;
} finally {
  await httpsUpstream?.stop();
  // The certificates, their keys and the token files never outlive the run, kept directory or not.
  if (https) rmSync(join(runDir, 'https'), { recursive: true, force: true });
}
