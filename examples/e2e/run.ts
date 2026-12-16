/**
 * MCPack's end-to-end example (SC2; D-20-08), without credentials:
 *
 *   npm ci && npm run build && npm run example:e2e
 *
 * An agent declares a plan, an over-limit refund is held, a person approves
 * it through the approver API, the gate runs it exactly once (one delivery at
 * the upstream), the agent's check-back gets the stored result, and the
 * evidence chain verifies. Every step prints one line; the run exits 0 only
 * if every check passed.
 *
 * Three processes:
 * - this one, playing three roles: the agent (an SDK 2.x `Client` over the
 *   SDK's `StdioClientTransport`, which starts the gate as a client starts a
 *   stdio server), the approver (`createApproverClient({ journal })`, another
 *   process from the gate's point of view) and the auditor (the sink's
 *   records through `readFileSinkRecords` and `verifyEvidenceChain`, then
 *   `mcpack journal verify`);
 * - `gate.ts`: MCPack in proxy mode, with the checked-in `manifest.json`;
 * - `counting-upstream.mjs`, started by the gate: a real MCP server that
 *   writes every `tools/call` it receives to a ledger (`ledger.ts`).
 *
 * It uses only `node:*`, the MCP SDK and the package's public entry
 * (`test/examples-guard.test.ts` enforces that). `@llvs/mcpack` resolves to
 * the built package (`dist/`), so build first. The `mcpack` command is run as
 * the package's own `bin` with this Node (never `npx mcpack`, which would
 * fetch the 1.x release from npm).
 *
 * POSIX only (the journal, the approver's Unix socket, `fileKeyProvider`): on
 * Windows, run it inside WSL. The run directory is made under the system's
 * temporary directory, which must be a local disk (the journal refuses tmpfs):
 * set TMPDIR if yours isn't.
 *
 * Options: `--keep` keeps the run directory (keys, journal, evidence, ledger)
 * after a passing run; a failing run always keeps it. `--upstream stripe` is
 * the Stripe check (`stripe.ts`): it takes only a test-mode key in
 * STRIPE_SECRET_KEY and exits 2, starting nothing, as its scenario isn't in
 * this release. `--upstream counting`, the default, is the run below.
 *
 * Self-tests: `MCPACK_E2E_FAULT=<fault>` breaks one property the run proves,
 * and the run must then fail (exit 1). `FAULTS` below lists them; CI runs
 * each.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createApproverClient, readFileSinkRecords, verifyEvidenceChain } from '@llvs/mcpack';
import type { CallerEvidenceRecord, Checkpoint, EvidenceRecord, HoldView } from '@llvs/mcpack';
import { canonicalise, checkDelivery, parseLedger } from './ledger.js';
import type { ExpectedDelivery } from './ledger.js';
import { STRIPE_SCENARIO_UNAVAILABLE, stripeKeyProblem } from './stripe.js';

// ─── Settings ──────────────────────────────────────────────────────────────────

const GATE = fileURLToPath(new URL('./gate.ts', import.meta.url));

/** The longest any one wait may take: the gate's startup, the listener, the run on approval. */
const WAIT_MS = 60_000;
/** How often the agent checks back while a hold runs. */
const POLL_MS = 200;

/** The self-tests, each with what it breaks. Every one must make the run exit 1. */
const FAULTS = {
  'deliver-twice': 'the upstream records the call MCPack runs on approval twice',
  'deliver-at-shutdown': 'the upstream records the call MCPack ran on approval again while the gate stops',
  'drop-evidence': "one record is removed from the middle of the sink's first file before the audit",
  'drop-first-evidence': "the sink's first record is removed before the audit, as if the drain had never sent it",
  'view-differs': 'the approver is shown 2500 cents (the request, its display and the facts) where 25000 cents will run',
  'drop-last-checkpoint': "the last checkpoint is removed from the sink's checkpoints.jsonl before the audit, as if the shutdown had not anchored the sink's last record",
  'evidence-after-delivery': "the upstream notes the journal's size from before the run's authorized record, as if the gate had delivered the call before writing it",
  'fresh-run-key': "the upstream records a fresh random idempotency key for the call MCPack runs on approval, not the hold's",
  'torn-journal-tail': "the start of a batch is appended to the journal before the audit, as if a write had been cut off after the shutdown's last batch",
  'torn-checkpoint-line': 'an incomplete line is appended to checkpoints.jsonl before the audit, as if an append had been cut off',
  'stderr-error-line': "the upstream writes an MCPack shutdown error line to the gate's stderr while the gate stops",
} as const;
type Fault = keyof typeof FAULTS;
/** The faults the upstream itself plays (counting-upstream.mjs): the gate passes MCPACK_E2E_FAULT on to it. */
const UPSTREAM_FAULTS: ReadonlySet<Fault> = new Set<Fault>(['deliver-twice', 'deliver-at-shutdown', 'evidence-after-delivery', 'fresh-run-key', 'stderr-error-line']);

const PLAN = {
  goal: 'Refund two invoices for one customer',
  tools: ['issue_refund'],
  limits: { issue_refund: { max_calls: 2, max_measure: 27_500 } },
  expires_in_seconds: 600,
};
const LOOKUP = { invoice_id: 'inv_1002' };
const SMALL_REFUND = { invoice_id: 'inv_1001', amount: 2_500 };
/** Over the rulebook's approval threshold for issue_refund (10,000 cents): held for finance. */
const LARGE_REFUND = { invoice_id: 'inv_1002', amount: 25_000 };
/**
 * The `_meta` the agent sends with every call. The gate must pass none of it on: a direct call reaches the
 * upstream without `_meta`, and a run on approval with MCPack's own two keys only. The agent even sends
 * those two keys, with values of its own, which must not arrive in place of MCPack's.
 */
const AGENT_META = {
  'e2e-agent/note': "the agent's own _meta: the gate must not pass it on",
  'mcpack/execution-id': 'exe_chosen_by_the_agent',
  'mcpack/idempotency-key': 'idk_chosen_by_the_agent',
};

// ─── Output and checks ─────────────────────────────────────────────────────────

const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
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

/**
 * The view-differs self-test: the hold's view with another amount in what the approver is shown (the request,
 * its display and the facts), as a gate defect could show it. What runs is unchanged.
 */
function withOtherAmount(view: HoldView, amount: number): HoldView {
  if (view.request === undefined) return view;
  const args = { ...view.request.args, amount };
  const facts = view.statement === undefined ? undefined : { ...view.statement.facts, measure: amount, cumulative: amount };
  return {
    ...view,
    request: { tool: view.request.tool, args },
    requestDisplay: JSON.stringify({ tool: view.request.tool, args: JSON.parse(canonicalise(args)) as unknown }),
    ...(view.statement === undefined || facts === undefined ? {} : { statement: { ...view.statement, facts } }),
  };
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

if (process.platform === 'win32') {
  out('The end-to-end example is POSIX only (the journal, the Unix socket and the key file): run it inside WSL.');
  process.exit(1);
}
const USAGE = 'usage: npm run example:e2e [-- [--keep] [--upstream counting|stripe]]';
let options: { readonly keep?: boolean; readonly upstream?: string };
try {
  options = parseArgs({ options: { keep: { type: 'boolean' }, upstream: { type: 'string' } } }).values;
} catch {
  out(USAGE);
  process.exit(2);
}
if (options.upstream !== undefined && options.upstream !== 'counting' && options.upstream !== 'stripe') {
  out(USAGE);
  process.exit(2);
}
if (options.upstream === 'stripe') {
  // The Stripe check (stripe.ts): a test-mode key only, checked before anything starts and never printed.
  out(stripeKeyProblem(process.env.STRIPE_SECRET_KEY) ?? STRIPE_SCENARIO_UNAVAILABLE);
  process.exit(2);
}
const keep = options.keep === true;
const fault = faultOf(process.env.MCPACK_E2E_FAULT);

const started = performance.now();
const runDir = mkdtempSync(join(tmpdir(), 'mcpack-e2e-'));
const journalDir = join(runDir, 'journal');
const evidenceDir = join(journalDir, 'evidence');
const ledgerFile = join(runDir, 'ledger.jsonl');
const tokenFile = join(runDir, 'approver.token');

out('MCPack end-to-end example: proxy mode, a plan, a held refund, an approval, one run, verified evidence');
out(`run directory: ${runDir}`);
if (fault !== undefined) out(`self-test: MCPACK_E2E_FAULT=${fault} (${FAULTS[fault]}); this run must fail`);

/** The gate's stderr: MCPack's operator lines, the upstream's, and the gate's own `e2e-gate:` lines. */
const gateLines: string[] = [];
let agent: Client | undefined;
let gateStderrEnded: Promise<void> = Promise.resolve();

try {
  // ── Setup: the deployment keys and the developer approver's token ─────────
  const keysFile = join(runDir, 'keys.json');
  const keys = await mcpack(['keys', 'init', keysFile, '--json']);
  const keyIds = (keys.code === 0 ? (JSON.parse(keys.stdout) as { keyIds: Record<string, string> }).keyIds : {}) as Record<string, string>;
  check(
    keys.code === 0 && typeof keyIds.content === 'string' && typeof keyIds.principal === 'string',
    'setup',
    `mcpack keys init: key IDs ${Object.entries(keyIds).map(([purpose, id]) => `${purpose} ${id}`).join(', ')} (mode 600; keys never printed)`,
    `exit ${keys.code}: ${keys.stderr.trim()}`,
  );
  writeFileSync(tokenFile, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
  check(true, 'setup', "the developer approver's token file (mode 600; never printed)");

  // ── The agent connects: this starts the gate, which starts the upstream ───
  const transport = new StdioClientTransport({
    command: process.execPath,
    // The gate runs under the same TypeScript loader as this script (tsx).
    args: [...process.execArgv, GATE, runDir],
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
  check(true, 'agent', 'connected to the gate over stdio (MCPack started the counting upstream)');
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> =>
    (await agent!.callTool({ name, arguments: args, _meta: AGENT_META }, { timeout: WAIT_MS })) as ToolResult;
  /** The ledger's text as the upstream has written it so far ('' before its first delivery). */
  const ledgerText = (): string => (existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8') : '');
  const deliveries = (): number => parseLedger(ledgerText()).length;
  /** Check-backs sent (each is recorded as a `denied` record with rule hold.check_back). */
  let checkBacks = 0;
  const checkBack = (holdId: string, through: 'direct' | 'call_tool' = 'direct'): Promise<ToolResult> => {
    checkBacks += 1;
    return through === 'direct'
      ? call('issue_refund', { hold_id: holdId })
      : call('call_tool', { name: 'issue_refund', arguments: { hold_id: holdId } });
  };

  const listed = (await agent.listTools()).tools.map((tool) => tool.name);
  check(
    JSON.stringify(listed) === JSON.stringify(['search_tools', 'declare_intent', 'call_tool']),
    'agent',
    'tools/list: search_tools, declare_intent, call_tool (no schema dump)',
    JSON.stringify(listed),
  );

  const found = bodyOf(await call('search_tools', { query: 'refund an invoice' }));
  const foundTools = Array.isArray(found.tools) ? (found.tools as { name?: unknown; schema?: unknown }[]) : [];
  check(
    foundTools.some((tool) => tool.name === 'issue_refund' && tool.schema !== undefined),
    'agent',
    `search_tools "refund an invoice": ${foundTools.map((tool) => String(tool.name)).join(', ')}, with schemas`,
    JSON.stringify(found),
  );

  const lookup = await call('lookup_invoice', LOOKUP);
  check(
    lookup.isError !== true && bodyOf(lookup).invoice_id === LOOKUP.invoice_id && deliveries() === 1,
    'agent',
    `lookup_invoice ${LOOKUP.invoice_id} (needs no plan): ran, ${textOf(lookup)}`,
    textOf(lookup),
  );

  const unplanned = await call('issue_refund', SMALL_REFUND);
  check(
    unplanned.isError === true && textOf(unplanned).startsWith('PLAN_REQUIRED') && deliveries() === 1,
    'agent',
    `issue_refund ${SMALL_REFUND.invoice_id} ${SMALL_REFUND.amount} cents without a plan: PLAN_REQUIRED, nothing delivered`,
    textOf(unplanned),
  );

  const plan = bodyOf(await call('declare_intent', PLAN));
  const planHandle = plan.plan_handle;
  check(
    plan.status === 'approved' && typeof planHandle === 'string',
    'agent',
    `declare_intent (issue_refund, at most ${PLAN.limits.issue_refund.max_calls} calls and ${PLAN.limits.issue_refund.max_measure} cents): approved by rule`,
    JSON.stringify(plan),
  );

  const small = await call('issue_refund', { ...SMALL_REFUND, plan_handle: planHandle });
  check(
    small.isError !== true && textOf(small).startsWith(`Refunded ${SMALL_REFUND.amount} cents on ${SMALL_REFUND.invoice_id}`) && deliveries() === 2,
    'agent',
    `issue_refund ${SMALL_REFUND.invoice_id} ${SMALL_REFUND.amount} cents under the plan: ran, "${textOf(small)}"`,
    textOf(small),
  );

  const held = bodyOf(await call('issue_refund', { ...LARGE_REFUND, plan_handle: planHandle }));
  const holdId = held.hold_id;
  check(
    held.status === 'held' && typeof holdId === 'string' && deliveries() === 2,
    'agent',
    `issue_refund ${LARGE_REFUND.invoice_id} ${LARGE_REFUND.amount} cents (over 10000): held as ${String(holdId)}, nothing delivered`,
    JSON.stringify(held),
  );

  const early = bodyOf(await checkBack(holdId));
  check(
    early.status === 'held' && early.hold_id === holdId && deliveries() === 2,
    'agent',
    'check back before approval: still held, nothing delivered',
    JSON.stringify(early),
  );

  // ── The approver, once the gate's approver listener is active ─────────────
  const ready = await until(() => gateSaid('ready') !== undefined || gateSaid('stopped') !== undefined, WAIT_MS);
  check(ready && gateSaid('ready') !== undefined, 'gate', 'ready: the approver listener is active (listener.whenActive())', gateLines.join('\n'));

  const approver = createApproverClient({ journal: journalDir, token: readFileSync(tokenFile, 'utf8') });
  const pending = await approver.listHolds({ status: 'pending' });
  check(
    pending.holds.length === 1 && pending.holds[0]?.holdId === holdId,
    'approver',
    `createApproverClient({ journal }), listHolds pending: ${pending.holds.map((h) => `${h.holdId} (${h.kind} hold, ${h.tool})`).join(', ')}`,
    JSON.stringify(pending.holds.map((h) => h.holdId)),
  );

  const fetched = await approver.getHold(holdId);
  const view = fault === 'view-differs' && fetched !== undefined ? withOtherAmount(fetched, SMALL_REFUND.amount) : fetched;
  const facts = Object.entries(view?.statement?.facts ?? {})
    .map(([name, value]) => `${name} ${typeof value === 'object' ? '(shortened)' : String(value)}`)
    .join(', ');
  // What the approver decides on must be what the agent sent, and so what will run: the exact request
  // (for recomputing its digest), the display a screen renders, and the facts the gate read from it.
  const heldRequest = canonicalise({ tool: 'issue_refund', args: LARGE_REFUND });
  check(
    view !== undefined &&
      view.status === 'pending' &&
      view.selfApproval === false &&
      typeof view.statementDigest === 'string' &&
      SHA384.test(view.statementDigest) &&
      sameJson(view.request, heldRequest) &&
      sameJson(parsed(view.requestDisplay), heldRequest) &&
      view.statement?.facts.measure === LARGE_REFUND.amount &&
      view.statement.facts.target === LARGE_REFUND.invoice_id,
    'approver',
    `getHold: ${facts}; request ${view?.requestDisplay ?? '?'}; the request, its display, the measure and the target are what the agent sent; not a self-approval`,
    `the held request is ${heldRequest}; the view: ${JSON.stringify(view)}`,
  );

  const decided = await approver.decide(holdId, { decision: 'approve', statementDigest: view.statementDigest });
  check(decided.ok && decided.status === 'executing', 'approver', 'decide approve (bound to the statement digest): executing', JSON.stringify(decided));

  // The first decision wins (rule AR 6): the same decision repeated answers the hold's status and
  // starts nothing; any other decision is refused.
  const repeat = await approver.decide(holdId, { decision: 'approve', statementDigest: view.statementDigest });
  check(
    repeat.ok && (repeat.status === 'executing' || repeat.status === 'completed'),
    'approver',
    `decide approve again: the hold's status (${repeat.ok ? repeat.status : '?'}), nothing started`,
    JSON.stringify(repeat),
  );
  const reversed = await approver.decide(holdId, { decision: 'deny', statementDigest: view.statementDigest });
  check(!reversed.ok && reversed.reason === 'already_decided', 'approver', 'decide deny after the approval: already_decided', JSON.stringify(reversed));

  // ── Exactly once: the agent's check-back gets the stored result ───────────
  const polled = performance.now();
  let result = await checkBack(holdId);
  await until(async () => {
    if (bodyOf(result).status !== 'held') return true;
    result = await checkBack(holdId);
    return bodyOf(result).status !== 'held';
  }, WAIT_MS);
  const stored = textOf(result);
  check(
    result.isError !== true && stored.startsWith(`Refunded ${LARGE_REFUND.amount} cents on ${LARGE_REFUND.invoice_id}`),
    'agent',
    `check back after approval: the stored result after ${Math.round(performance.now() - polled)} ms, "${stored}"`,
    stored,
  );

  const direct = textOf(await checkBack(holdId));
  const viaCallTool = textOf(await checkBack(holdId, 'call_tool'));
  check(
    direct === stored && viaCallTool === stored && deliveries() >= 3,
    'agent',
    'check back again, directly and through call_tool: the same stored result, nothing run again',
    `${direct} | ${viaCallTool}`,
  );

  const ledgerBeforeStop = ledgerText();
  const ledger = parseLedger(ledgerBeforeStop);
  const expectOnce = (expected: ExpectedDelivery, received = ledger): string => {
    const verdict = checkDelivery(received, expected);
    return verdict.ok ? '' : verdict.problem;
  };
  const EXPECTED: readonly ExpectedDelivery[] = [
    { tool: 'issue_refund', arguments: LARGE_REFUND, ranOnApproval: true, callerMeta: AGENT_META },
    { tool: 'issue_refund', arguments: SMALL_REFUND, ranOnApproval: false, callerMeta: AGENT_META },
    { tool: 'lookup_invoice', arguments: LOOKUP, ranOnApproval: false, callerMeta: AGENT_META },
  ];
  const heldProblem = expectOnce(EXPECTED[0]!);
  check(
    heldProblem === '',
    'ledger',
    `issue_refund ${LARGE_REFUND.invoice_id}: delivered exactly once, canonical arguments, _meta only mcpack/execution-id (exe_ and 22 base64url characters) and mcpack/idempotency-key (mcpack-idk2- and 22), neither the agent's`,
    heldProblem,
  );
  const directProblems = EXPECTED.slice(1).map((expected) => expectOnce(expected)).filter((problem) => problem !== '');
  check(
    directProblems.length === 0 && ledger.length === 3,
    'ledger',
    `issue_refund ${SMALL_REFUND.invoice_id} and lookup_invoice ${LOOKUP.invoice_id}: delivered once each, without the _meta the agent sent; ${ledger.length} deliveries in all`,
    [...directProblems, `${ledger.length} deliveries`].join('; '),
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
  const operatorLines = gateLines.filter((line) => line.startsWith('MCPack:') && !MACHINE_WARNING.test(line) && !STARTUP_LINE.test(line));
  check(
    lastLine === 'e2e-gate: exit 0' && operatorLines.length === 0 && startupLines.length === 1,
    'gate',
    // The text stays what CI and docs/walkthrough.md quote; the one mode line a gated start writes is allowed besides.
    "exited with code 0; no MCPack: line on its stderr (but the machine's fsync warning, when its disk is slow)",
    [
      ...(lastLine === 'e2e-gate: exit 0' ? [] : [`the gate's last line is ${JSON.stringify(lastLine ?? null)}, not "e2e-gate: exit 0"`]),
      ...(startupLines.length === 1 ? [] : [`the gate wrote ${startupLines.length} mode lines, not one`]),
      ...operatorLines,
    ].join('\n'),
  );

  // Nothing may reach the upstream while the gate stops (a retried run, the sweep, a re-dispatch).
  // The gate's stderr has ended, and the upstream shares it, so the upstream has exited too.
  const ledgerAfterStop = ledgerText();
  let afterProblems: string[];
  try {
    const after = parseLedger(ledgerAfterStop);
    afterProblems = [`${after.length} deliveries after the shutdown, ${ledger.length} before it`, ...EXPECTED.map((expected) => expectOnce(expected, after))];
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
  const ofHold = (phase: string, extra: (record: CallerEvidenceRecord) => boolean = () => true): CallerEvidenceRecord[] =>
    caller.filter((record) => record.holdId === holdId && record.phase === phase && extra(record));
  const heldRecords = ofHold('held', (record) => record.rulesFired.includes('hold.threshold'));
  const approvals = ofHold('approval', (record) => record.outcome === 'allow' && record.approval?.decision === 'approve');
  const refusedDeny = ofHold('approval', (record) => record.outcome === 'deny' && record.rulesFired.includes('approval.already_decided'));
  const runs = ofHold('authorized');
  const completions = ofHold('completed', (record) => record.outcome === 'allow');
  // A check-back record names the rule, not the hold: the hold_id is the caller's to give.
  const checkBackRecords = caller.filter((record) => record.phase === 'denied' && record.tool === 'issue_refund' && record.rulesFired.includes('hold.check_back'));
  const [held1] = heldRecords;
  const [approval] = approvals;
  const [run] = runs;
  const [completion] = completions;
  const [refused] = refusedDeny;
  // The hold's records, in order, are exactly these and nothing else (no second run, no duplicate
  // uncertain, no expiry). Only the run's completion and the refused deny may come in either order:
  // the run goes on while the approver decides again, unless the repeated approval saw it completed.
  const tagOf = (record: CallerEvidenceRecord): string => `${record.phase} ${record.outcome} (${record.rulesFired.join(', ')})`;
  /** A record's decision: its decisionId up to the first dot. A run's later records add a suffix (`.completed`, `.uncertain`). */
  const stemOf = (record: CallerEvidenceRecord): string => record.decisionId.split('.')[0]!;
  const holdSequence = caller.filter((record) => record.holdId === holdId).map(tagOf);
  const [HELD, APPROVED, RAN, DONE, REFUSED] = [
    'held hold (hold.threshold)',
    'approval allow (approval.approved)',
    'authorized allow (hold.run)',
    'completed allow (hold.completed)',
    'approval deny (approval.already_decided)',
  ];
  const holdSequences = [[HELD, APPROVED, RAN, DONE, REFUSED], ...(repeat.ok && repeat.status === 'completed' ? [] : [[HELD, APPROVED, RAN, REFUSED, DONE]])];
  const sequenceOk = holdSequences.some((expected) => JSON.stringify(expected) === JSON.stringify(holdSequence));
  const earlyCheckBacks = checkBackRecords.filter((record) => held1 !== undefined && approval !== undefined && record.evidenceSeq > held1.evidenceSeq && record.evidenceSeq < approval.evidenceSeq);
  check(
    sequenceOk &&
      heldRecords.length === 1 &&
      approvals.length === 1 &&
      approval!.approval?.approverKind === 'static' &&
      approval!.approval.selfApproval === false &&
      runs.length === 1 &&
      run!.evidenceSeq === approval!.evidenceSeq + 1 &&
      // The approval, and the run it started, name the statement the approver was shown: a digest, never two absent ones.
      typeof view.statementDigest === 'string' &&
      SHA384.test(view.statementDigest) &&
      approval!.approval.statementDigest === view.statementDigest &&
      run!.approval?.statementDigest === view.statementDigest &&
      completions.length === 1 &&
      completion!.evidenceSeq > run!.evidenceSeq &&
      stemOf(completion!) === run!.decisionId &&
      held1!.evidenceSeq < approval!.evidenceSeq &&
      earlyCheckBacks.length === 1 &&
      checkBackRecords.length === checkBacks &&
      refusedDeny.length === 1 &&
      // The hold's own records name one request, in one form (contracts draft §5.1): the hold's content hash, the run's
      // authorized record and its completed record included.
      [approval!, run!, completion!, refused!].every((record) => record.argHash !== null && record.argHash === held1!.argHash),
    'auditor',
    `the hold's records, in order and nothing else: held (hold.threshold), approval (approval.approved), authorized (hold.run), then its completed (hold.completed, of the run's decision) and the refused deny (approval.already_decided); ` +
      `the approval (static, selfApproval false) just before the authorized, both naming the statement digest the approver was shown; one argHash on the held, approval, authorized, completed and refused records; ` +
      `denied (hold.check_back) for the early check-back, ${checkBacks} in all`,
    JSON.stringify(
      caller
        .filter((record) => record.holdId === holdId || record.rulesFired.includes('hold.check_back'))
        .map((record) => ({
          evidenceSeq: record.evidenceSeq,
          phase: record.phase,
          outcome: record.outcome,
          rules: record.rulesFired,
          holdId: record.holdId,
          argHash: record.argHash,
          approval: record.approval?.decision,
          statementDigest: record.approval?.statementDigest,
        })),
    ) + `; the view's statement digest: ${view.statementDigest}; the hold's sequence: ${JSON.stringify(holdSequence)}`,
  );

  const planRecords = caller.filter((record) => record.phase === 'plan' && record.outcome === 'allow');
  const planRequired = caller.filter((record) => record.phase === 'denied' && record.rulesFired.includes('plan.required'));
  /** A direct call's records: one authorized and one completed (both allow), in that order, of one decision. */
  const ranDirectly = (tool: string, planned: boolean): boolean => {
    const of = (phase: string): CallerEvidenceRecord[] =>
      caller.filter(
        (record) => record.tool === tool && record.phase === phase && record.outcome === 'allow' && record.holdId === null && (record.planId !== null) === planned,
      );
    const [authorized, ...moreAuthorized] = of('authorized');
    const [completed, ...moreCompleted] = of('completed');
    return (
      authorized !== undefined &&
      completed !== undefined &&
      moreAuthorized.length === 0 &&
      moreCompleted.length === 0 &&
      authorized.evidenceSeq < completed.evidenceSeq &&
      stemOf(completed) === authorized.decisionId
    );
  };
  const upstreamRecords = caller.filter((record) => record.tool === 'issue_refund' || record.tool === 'lookup_invoice');
  // Every record is accounted for: the deployment's first checkpoint, the only gate record (no gap, alarm_gap,
  // clock or later checkpoint record), then the caller records: the hold's 5, one per check-back, and the 6 named here.
  const expectedCallerRecords = 5 + checkBacks + 6;
  const [firstRecord] = evidence;
  const gateRecords = evidence.filter((record) => !('principalKey' in record));
  // One rulebook was in force throughout: every record carries the policyHash of the deployment's first record.
  const policy = firstRecord?.policyHash;
  const otherPolicies = evidence.filter((record) => record.policyHash !== policy);
  check(
    planRecords.length === 1 &&
      planRequired.length === 1 &&
      ranDirectly('lookup_invoice', false) &&
      ranDirectly('issue_refund', true) &&
      upstreamRecords.every((record) => record.upstream === 'counting') &&
      caller.length === expectedCallerRecords &&
      firstRecord?.phase === 'checkpoint' &&
      firstRecord.reason === 'first' &&
      gateRecords.length === 1 &&
      evidence.length === 1 + expectedCallerRecords &&
      policy !== undefined &&
      SHA384.test(policy) &&
      otherPolicies.length === 0,
    'auditor',
    `the other records: the plan (allow); denied (plan.required); for lookup_invoice and the planned refund, authorized then completed (allow), of one decision; every record about the upstream's tools names upstream "counting"; ` +
      `${evidence.length} records, each accounted for: the deployment's first checkpoint, the only gate record (no gap, alarm_gap or clock record), then ${caller.length} caller records; ` +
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
              holdId: record.holdId,
              upstream: record.upstream,
              ...(record.policyHash === policy ? {} : { policyHash: record.policyHash }),
            }
          : { evidenceSeq: record.evidenceSeq, phase: record.phase, ...(record.policyHash === policy ? {} : { policyHash: record.policyHash }) },
      ),
    ) + `; ${evidence.length} records (${gateRecords.length} gate, ${caller.length} caller), ${1 + expectedCallerRecords} expected (1 gate, ${expectedCallerRecords} caller); the deployment's policyHash ${String(policy)}`,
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
    if (authorized === undefined || completed === undefined || authorized.tool !== delivery.tool || (authorized.holdId !== null) !== (delivery._meta !== undefined)) {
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
}
