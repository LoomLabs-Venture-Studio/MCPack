/**
 * The self-check for the board's real-client test server (plan 18-20,
 * Task 1): an automated end-to-end run, so the board's time isn't spent on a
 * broken server. It drives `test/harness/rc18-server.ts` exactly as a client
 * does (spawned over stdio with `npx tsx test/harness/rc18-server.ts`,
 * through the SDK's own stdio client transport) and approves with
 * `mcpack-approve` on the default socket.
 *
 * Run from the repository root, with no RC server running and after
 * `npm run build` (the board's approve command is the built bin):
 *   npx tsx test/harness/rc18-self-check.ts
 *
 * Runs:
 * - A (RC-1/RC-2 flow, M-B): a client on 2026-07-28, so the SDK probes the
 *   era on a short-lived sibling process first, as a negotiating client
 *   does. search_tools 'deploy a service'; deploy staging -> PLAN_REQUIRED ->
 *   declare_intent -> retry with plan_handle -> runs; deploy prod -> held on
 *   deploy.prod; approve with mcpack-approve (the in-process CLI and the
 *   built bin) and the token file; check back -> runs exactly once;
 *   send_email to 2 recipients under a plan of at most 2 -> counted as 2.
 *   The run log must show all of it. Stopped with SIGTERM.
 * - B (RC-3, --mrtr): a 2026-07-28 client with form elicitation; deploy
 *   prod -> the hold prompt form; approved while the form is open; one plain
 *   Accept (no content) -> the result; ran once. Stopped by closing stdin.
 * - C (RC-4, --phase17-list): a 2025-era client (as Claude Desktop speaks
 *   over stdio) sees only search_tools and call_tool, byte-identical to
 *   Phase 17's, and no tools/list_changed; it declares through call_tool
 *   (deploy with only goal and tools, as the PLAN_REQUIRED hint says; email
 *   with a recipient limit) and completes the same flow. Stopped with SIGTERM
 *   to the launcher process (npx), so the signal must reach the server.
 * - D (contrast): the default surface to a 2025-era client lists
 *   declare_intent and does send tools/list_changed.
 * - E (--private-socket): two instances at once, as Claude Desktop runs
 *   them; each has its own socket in its private directory and neither
 *   touches the default one; a hold made through instance B is approved
 *   through B's socket (`--socket`) and runs once.
 *
 * Exit 0 only when every check passes and no RC server process, private
 * directory or socket is left behind. Timeouts are generous (60 s per
 * request, 30 s per wait) for slow machines.
 *
 * @since v2.0 (Phase 18)
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import type { ElicitResult } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { runApproveCli } from '../../src/approver/cli.js';
import { currentEnvironment, defaultApproverSocketPath } from '../../src/approver/listener.js';
import { CALL_TOOL_DEFINITION } from '../../src/gate.js';
import { HOLD_PROMPT_SCHEMA, MRTR_PROTOCOL_VERSION } from '../../src/holds/mrtr.js';

// ─── Setup ─────────────────────────────────────────────────────────────────────

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER = 'test/harness/rc18-server.ts';
const BIN = 'dist/bin/mcpack-approve.js';
const REQUEST_TIMEOUT_MS = 60_000;
const WAIT_MS = 30_000;
const TOTAL_TIMEOUT_MS = 10 * 60_000;
const DIR_PREFIX = 'mcpack-rc18-';

type Json = Record<string, unknown>;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// ─── Results ───────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function check(id: string, ok: boolean, what: string, detail = ''): boolean {
  if (ok) passed += 1;
  else failed += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${id.padEnd(4)} ${what}${!ok && detail !== '' ? `\n        ${detail}` : ''}\n`);
  return ok;
}

/** A check that the run can't continue without. */
function must(id: string, ok: boolean, what: string, detail = ''): void {
  if (!check(id, ok, what, detail)) throw new Error(`${id} failed: ${what}`);
}

// ─── Processes and files ───────────────────────────────────────────────────────

const SERVER_ARG = /(^|[\s/])test\/harness\/rc18-server\.ts(\s|$)/;

/** This process and its ancestors: never counted as RC servers. */
function ancestors(): Set<number> {
  const out = new Set<number>([process.pid]);
  let pid = process.ppid;
  while (pid > 1 && !out.has(pid)) {
    out.add(pid);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch {
      break;
    }
  }
  return out;
}

/** Every running process with the RC server script as one of its arguments. */
function rcServerPids(): number[] {
  const skip = ancestors();
  const found: number[] = [];
  if (existsSync('/proc/self/cmdline')) {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || skip.has(Number(entry))) continue;
      let argv: string[];
      try {
        argv = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0');
      } catch {
        continue;
      }
      if (argv.some((arg) => SERVER_ARG.test(arg))) found.push(Number(entry));
    }
    return found;
  }
  const ps = spawnSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' });
  for (const line of ps.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match !== null && !skip.has(Number(match[1])) && SERVER_ARG.test(match[2]!)) found.push(Number(match[1]));
  }
  return found;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function until(test: () => boolean | Promise<boolean>, ms = WAIT_MS, every = 200): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await test()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(every);
  }
}

const rcDirs = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith(DIR_PREFIX)).sort();
const modeOf = (path: string): number => statSync(path).mode & 0o777;

// ─── The approver CLI ──────────────────────────────────────────────────────────

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** `mcpack-approve`, in process, on the default socket (as the board runs it, without --socket). */
async function approveCli(argv: readonly string[]): Promise<CliRun> {
  let stdout = '';
  let stderr = '';
  const code = await runApproveCli(argv, {
    stdout: { write: (text: string) => void (stdout += text) },
    stderr: { write: (text: string) => void (stderr += text) },
  });
  return { code, stdout, stderr };
}

/** The built bin, as the board runs it: `node dist/bin/mcpack-approve.js …`. */
function approveBin(argv: readonly string[]): CliRun {
  const run = spawnSync(process.execPath, [BIN, ...argv], { cwd: REPO, encoding: 'utf8', timeout: REQUEST_TIMEOUT_MS });
  return { code: run.status ?? -1, stdout: run.stdout, stderr: run.stderr };
}

/** The pending holds `list` shows: their IDs, first column. */
async function pendingHolds(tokenFile: string): Promise<string[]> {
  const run = await approveCli(['list', '--status', 'pending', '--token-file', tokenFile]);
  if (run.code !== 0) throw new Error(`mcpack-approve list exited ${run.code}: ${run.stderr.trim()}`);
  return run.stdout
    .split('\n')
    .map((line) => line.split(/\s+/)[0]!)
    .filter((id) => id.startsWith('hold_'));
}

// ─── A server session ──────────────────────────────────────────────────────────

interface Paths {
  readonly privateDir: string;
  readonly tokenFile: string;
  readonly socket: string;
  readonly log: string;
  readonly pid: number;
}

interface Session {
  readonly name: string;
  /** Started with --private-socket: mcpack-approve needs --socket with its path. */
  readonly privateSocket: boolean;
  readonly client: Client;
  readonly transport: StdioClientTransport;
  readonly paths: Paths;
  readonly stderr: string[];
  readonly elicitations: unknown[];
  listChanged: number;
  closed: boolean;
}

const sessions: Session[] = [];

/** The tools the default surface listed in run A, for run C's comparison. */
let defaultList: readonly { readonly name: string }[] | undefined;

interface SessionOptions {
  readonly flags?: readonly string[];
  /** 'modern' pins 2026-07-28 (the SDK probes on a sibling process first); 'legacy' is the 2025 handshake. */
  readonly era: 'modern' | 'legacy';
  /** Declare form elicitation and answer each form with this. */
  readonly elicit?: (params: unknown) => Promise<ElicitResult>;
}

function parsePaths(lines: readonly string[]): Paths {
  const value = (label: string): string => {
    const prefix = `rc18-server: ${label}: `;
    const line = lines.find((l) => l.startsWith(prefix));
    if (line === undefined) throw new Error(`the server printed no "${label}" line`);
    return line.slice(prefix.length);
  };
  const pid = /pid (\d+)/.exec(lines.find((l) => l.startsWith('rc18-server: node ')) ?? '');
  if (pid === null) throw new Error('the server printed no pid');
  return { privateDir: value('private dir'), tokenFile: value('token file'), socket: value('socket'), log: value('log'), pid: Number(pid[1]) };
}

async function open(name: string, options: SessionOptions): Promise<Session> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['--no-install', 'tsx', SERVER, ...(options.flags ?? [])],
    cwd: REPO,
    env,
    stderr: 'pipe',
  });
  const stderr: string[] = [];
  const ready = new Promise<void>((done, fail) => {
    let partial = '';
    const stream = transport.stderr as Readable;
    stream.setEncoding('utf8');
    stream.on('data', (text: string) => {
      const lines = (partial + text).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) {
        stderr.push(line);
        if (line === 'rc18-server: ready') done();
        if (line.startsWith('rc18-server: could not start')) fail(new Error(line));
      }
    });
  });
  const client = new Client(
    { name: 'rc18-self-check', version: '1.0.0' },
    {
      ...(options.era === 'modern' ? { versionNegotiation: { mode: { pin: MRTR_PROTOCOL_VERSION } } } : {}),
      capabilities: options.elicit === undefined ? {} : { elicitation: { form: {} } },
    },
  );
  const elicitations: unknown[] = [];
  const privateSocket = (options.flags ?? []).includes('--private-socket');
  const session = { name, privateSocket, client, transport, stderr, elicitations, listChanged: 0, closed: false } as Omit<Session, 'paths'> & {
    paths?: Paths;
  };
  if (options.elicit !== undefined) {
    const answer = options.elicit;
    client.setRequestHandler('elicitation/create', async (request) => {
      elicitations.push(request.params);
      return answer(request.params);
    });
  }
  client.setNotificationHandler('notifications/tools/list_changed', () => {
    session.listChanged += 1;
  });
  transport.onclose = () => {
    session.closed = true;
  };
  await client.connect(transport);
  const started = await Promise.race([ready.then(() => true), sleep(WAIT_MS).then(() => false)]);
  if (!started) throw new Error(`${name}: the server did not print "ready" within ${WAIT_MS / 1000} s`);
  session.paths = parsePaths(stderr);
  const full = session as Session;
  sessions.push(full);
  return full;
}

/** Stop a session for good: close the client, then make sure its server and directory are gone. */
async function dispose(session: Session): Promise<void> {
  await Promise.race([session.client.close().catch(() => undefined), sleep(10_000)]);
  if (alive(session.paths.pid)) {
    process.kill(session.paths.pid, 'SIGTERM');
    if (!(await until(() => !alive(session.paths.pid), 3_000))) process.kill(session.paths.pid, 'SIGKILL');
  }
  rmSync(session.paths.privateDir, { recursive: true, force: true });
}

const call = (s: Session, name: string, args: Json): Promise<CallToolResult> =>
  s.client.callTool({ name, arguments: args }, { timeout: REQUEST_TIMEOUT_MS }) as Promise<CallToolResult>;
const viaCallTool = (s: Session, name: string, args: Json): Promise<CallToolResult> => call(s, 'call_tool', { name, arguments: args });
const textOf = (result: CallToolResult): string => {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : JSON.stringify(result);
};
function bodyOf(result: CallToolResult): Json {
  try {
    const value: unknown = JSON.parse(textOf(result));
    return typeof value === 'object' && value !== null ? (value as Json) : {};
  } catch {
    return {};
  }
}

const logOf = (s: Session): string => (existsSync(s.paths.log) ? readFileSync(s.paths.log, 'utf8') : '');

/** Wait until the run log matches `pattern`. */
const logShows = (s: Session, pattern: RegExp): Promise<boolean> => until(() => pattern.test(logOf(s)));

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ─── Steps shared by the runs ──────────────────────────────────────────────────

const STAGING = { service: 'web', env: 'staging', image: 'web:1.4' };
const PROD = { service: 'web', env: 'prod', image: 'web:1.4' };
const EMAIL = { to: ['a@example.com', 'b@example.com'], subject: 'release' };

/** Check back through call_tool with only hold_id until the hold has run (or `WAIT_MS` passes); the last answer. */
async function checkBackUntilRun(s: Session, holdId: string): Promise<CallToolResult> {
  let last: CallToolResult = await viaCallTool(s, 'deploy_service', { hold_id: holdId });
  await until(async () => {
    if (bodyOf(last).status !== 'held') return true;
    last = await viaCallTool(s, 'deploy_service', { hold_id: holdId });
    return bodyOf(last).status !== 'held';
  }, WAIT_MS, 500);
  return last;
}

/** The token file, plus `--socket` for a session with a private socket (the default socket otherwise). */
const cliAuth = (s: Session): string[] => ['--token-file', s.paths.tokenFile, ...(s.privateSocket ? ['--socket', s.paths.socket] : [])];

/** Approve `holdId` with the in-process CLI (list, show, approve) and the built bin (list). */
async function approveWithCli(id: string, s: Session, holdId: string): Promise<void> {
  const where = s.privateSocket ? '--socket (private)' : 'default socket';
  const listed = await approveCli(['list', '--status', 'pending', ...cliAuth(s)]);
  check(`${id}a`, listed.code === 0 && listed.stdout.includes(`${holdId}  pending  deploy_service (call hold)  by rc18-agent`), `mcpack-approve list (${where}) shows the hold, pending`, JSON.stringify(listed));
  const bin = approveBin(['list', '--status', 'pending', ...cliAuth(s)]);
  check(`${id}b`, bin.code === 0 && bin.stdout.includes(holdId), `node ${BIN} list shows the hold (run npm run build first)`, JSON.stringify(bin));
  const shown = await approveCli(['show', holdId, ...cliAuth(s)]);
  check(
    `${id}c`,
    shown.code === 0 && /target\.env: prod/.test(shown.stdout) && /approver role:\s+release-manager/.test(shown.stdout) && /deploy_service: calls \d+ of \d+/.test(shown.stdout),
    'mcpack-approve show: target env prod, approver role release-manager, the plan\'s usage',
    JSON.stringify(shown),
  );
  const approved = await approveCli(['approve', holdId, ...cliAuth(s)]);
  must(`${id}d`, approved.code === 0 && approved.stdout.includes(`Approved hold ${holdId}`), 'mcpack-approve approve', JSON.stringify(approved));
}

/** Files and modes while the server runs; the token never on stderr. */
function checkFiles(id: string, s: Session): void {
  const token = readFileSync(s.paths.tokenFile, 'utf8').trim();
  check(
    `${id}`,
    modeOf(s.paths.privateDir) === 0o700 &&
      modeOf(s.paths.tokenFile) === 0o600 &&
      modeOf(s.paths.log) === 0o600 &&
      modeOf(dirname(s.paths.socket)) === 0o700 &&
      s.paths.privateDir.startsWith(join(tmpdir(), DIR_PREFIX)) &&
      s.paths.socket === (s.privateSocket ? join(s.paths.privateDir, 'approver.sock') : defaultApproverSocketPath(currentEnvironment())) &&
      token.length >= 43 &&
      !s.stderr.some((line) => line.includes(token)),
    `private dir 0700, token file 0600, log 0600, socket dir 0700, ${s.privateSocket ? 'socket in the private dir' : 'default socket path'}, token never on stderr`,
  );
}

/** After the server stopped: its process, private directory and socket are gone. */
async function checkStopped(id: string, s: Session, how: string): Promise<void> {
  const gone = await until(() => !alive(s.paths.pid) && !existsSync(s.paths.privateDir) && !existsSync(s.paths.socket));
  check(id, gone, `${how}: the server exits and removes its private directory and the socket`, `pid alive ${alive(s.paths.pid)}, dir ${existsSync(s.paths.privateDir)}, socket ${existsSync(s.paths.socket)}`);
}

// ─── Run A: the RC-1/RC-2 flow (M-B) ───────────────────────────────────────────

async function runA(): Promise<void> {
  process.stdout.write('\nRun A: phase 18 surface, M-B holds, a 2026-07-28 client (era probe on a sibling process)\n');
  const s = await open('A', { era: 'modern' });
  check('A0', s.client.getNegotiatedProtocolVersion() === MRTR_PROTOCOL_VERSION, `the client negotiated ${MRTR_PROTOCOL_VERSION}`);
  checkFiles('A1', s);
  const list = await s.client.listTools();
  defaultList = list.tools;
  check('A2', JSON.stringify(list.tools.map((t) => t.name)) === '["search_tools","declare_intent","call_tool"]', 'tools/list: search_tools, declare_intent, call_tool');

  const found = bodyOf(await call(s, 'search_tools', { query: 'deploy a service' }));
  check('A3', Array.isArray(found.tools) && (found.tools as Json[]).some((t) => t.name === 'deploy_service'), "search_tools 'deploy a service' finds deploy_service", JSON.stringify(found));

  const first = await viaCallTool(s, 'deploy_service', STAGING);
  check('A4', first.isError === true && textOf(first).startsWith('PLAN_REQUIRED'), 'deploy staging without a plan: PLAN_REQUIRED', textOf(first));
  const plan = bodyOf(await call(s, 'declare_intent', { goal: 'deploy web to staging and prod', tools: ['deploy_service'], limits: { deploy_service: { max_calls: 2 } } }));
  must('A5', plan.status === 'approved' && typeof plan.plan_handle === 'string', 'declare_intent (2 deploys): approved, with a plan_handle', JSON.stringify(plan));
  const handle = plan.plan_handle as string;
  const staged = await viaCallTool(s, 'deploy_service', { ...STAGING, plan_handle: handle });
  check('A6', staged.isError !== true && textOf(staged).startsWith('Deployed web (image web:1.4) to staging'), 'retry with the plan_handle: staging runs', textOf(staged));

  const held = bodyOf(await viaCallTool(s, 'deploy_service', { ...PROD, plan_handle: handle }));
  must('A7', held.status === 'held' && typeof held.hold_id === 'string', 'deploy prod: held, with a hold_id', JSON.stringify(held));
  const holdId = held.hold_id as string;
  check('A8', await logShows(s, new RegExp(`evidence  held\\s+deploy_service  outcome=hold  rules=deploy\\.prod .*hold=${escapeRe(holdId)}`)), 'the log: held on rule deploy.prod (hold.when)');
  const early = bodyOf(await viaCallTool(s, 'deploy_service', { hold_id: holdId }));
  check('A9', early.status === 'held' && early.hold_id === holdId, 'check back before approval: still held, nothing ran', JSON.stringify(early));

  await approveWithCli('A10', s, holdId);
  const ran = await checkBackUntilRun(s, holdId);
  check('A11', textOf(ran).startsWith('Deployed web (image web:1.4) to prod'), 'check back after approval: the stored result (prod ran)', textOf(ran));
  const again = await viaCallTool(s, 'deploy_service', { hold_id: holdId });
  check('A12', textOf(again) === textOf(ran), 'check back again: the same result, no second run', textOf(again));

  const outside = await viaCallTool(s, 'send_email', { ...EMAIL, plan_handle: handle });
  check('A13', outside.isError === true && textOf(outside).includes('not in the plan'), 'send_email under the deploy plan: refused, not in the plan', textOf(outside));
  const emailPlan = bodyOf(await call(s, 'declare_intent', { goal: 'send the release email', tools: ['send_email'], limits: { send_email: { max_measure: 2 } } }));
  must('A14', emailPlan.status === 'approved', 'declare_intent (at most 2 recipients): approved', JSON.stringify(emailPlan));
  const sent = await viaCallTool(s, 'send_email', { ...EMAIL, plan_handle: emailPlan.plan_handle });
  check('A15', textOf(sent).startsWith('Sent "release" to 2 recipient(s)'), 'send_email to 2 recipients: runs', textOf(sent));

  check('A16', await logShows(s, /hold\.completed\s+hold_/), 'the log: hold.created, hold.decided, hold.completed events');
  const log = logOf(s);
  const lines: [string, RegExp, string][] = [
    ['A17', /client\s+rc18-self-check 1\.0\.0, protocol 2026-07-28 \(per-request envelope\)/, 'the log: the client, its version and protocol'],
    ['A18', /call\s+#\d+ call_tool -> deploy_service \{"service":"web","env":"staging"/, 'the log: each call on the wire, through call_tool'],
    ['A19', /answer\s+#\d+ call_tool -> deploy_service: refused or failed: PLAN_REQUIRED/, 'the log: each answer (PLAN_REQUIRED)'],
    ['A20', /run\s+deploy_service #1 \(as the agent called it\) \{"env":"staging"/, 'the log: staging ran as called'],
    ['A21', /run\s+deploy_service #2 \(run by MCPack on approval\) \{"env":"prod"/, 'the log: prod ran on approval'],
    ['A22', new RegExp(`hold\\s+hold\\.created\\s+${escapeRe(holdId)} \\(call hold\\) status pending, approver role release-manager`), 'the log: hold created'],
    ['A23', new RegExp(`hold\\s+hold\\.decided\\s+${escapeRe(holdId)} \\(call hold\\) status executing`), 'the log: hold approved (decided, executing)'],
    ['A24', /evidence\s+approval\s+deploy_service .*approval: approve by role release-manager \(verified\), selfApproval false/, 'the log: approval evidence, separate approver (verified), not self-approval'],
    ['A25', /plan\s+plan_\S+ \(approved\), goal send the release email: used send_email 1 call\(s\), 2 recipients/, 'the log: the gate counted 2 recipients (measure /to length)'],
    ['A26', /totals\s+deploy_service ran 2 time\(s\) \(staging 1, prod 1\), 1 of them on approval; send_email ran 1 time\(s\), 2 recipient\(s\) in all/, 'the log: totals, prod ran exactly once'],
  ];
  for (const [id, pattern, what] of lines) check(id, pattern.test(log), what);
  check('A27', !/deploy_service #3/.test(log), 'the log: no third deploy');

  process.kill(s.paths.pid, 'SIGTERM');
  await checkStopped('A28', s, 'SIGTERM to the server');
  await dispose(s);
}

// ─── Run B: RC-3 (--mrtr) ──────────────────────────────────────────────────────

async function runB(): Promise<void> {
  process.stdout.write('\nRun B: --mrtr, a 2026-07-28 client with form elicitation; approve while the form is open, then one plain Accept\n');
  let tokenFile = '';
  let approvedHold: string | undefined;
  const s = await open('B', {
    flags: ['--mrtr'],
    era: 'modern',
    elicit: async () => {
      const pending = await pendingHolds(tokenFile);
      if (pending.length === 1) {
        const run = await approveCli(['approve', pending[0]!, '--token-file', tokenFile]);
        if (run.code === 0) approvedHold = pending[0];
      }
      return { action: 'accept' };
    },
  });
  tokenFile = s.paths.tokenFile;
  checkFiles('B1', s);
  const plan = bodyOf(await call(s, 'declare_intent', { goal: 'deploy web to prod', tools: ['deploy_service'], limits: { deploy_service: { max_calls: 2 } } }));
  must('B2', plan.status === 'approved', 'declare_intent: approved', JSON.stringify(plan));
  const result = await viaCallTool(s, 'deploy_service', { ...PROD, plan_handle: plan.plan_handle });
  check('B3', s.elicitations.length === 1, 'the held call showed the form once');
  const form = s.elicitations[0] as { requestedSchema?: unknown } | undefined;
  check(
    'B4',
    JSON.stringify(form?.requestedSchema) === JSON.stringify(HOLD_PROMPT_SCHEMA) && !JSON.stringify(form?.requestedSchema).includes('"required"'),
    'the form: one optional boolean continue (default true), nothing required',
    JSON.stringify(form),
  );
  check('B5', approvedHold !== undefined, 'approved with mcpack-approve while the form was open');
  check('B6', textOf(result).startsWith('Deployed web (image web:1.4) to prod'), 'one plain Accept (no content): the result', textOf(result));
  check('B7', await logShows(s, /hold\.completed\s+hold_/), 'the log: hold completed');
  const log = logOf(s);
  check('B8', /answer\s+#\d+ call_tool -> deploy_service: input required: the hold prompt form \(MRTR\)/.test(log), 'the log: the first answer was the hold prompt');
  check('B9', /call\s+#\d+ call_tool -> deploy_service .*\[MRTR retry: carries the requestState\]/.test(log), 'the log: the client retried with the requestState');
  check('B10', /totals\s+deploy_service ran 1 time\(s\) \(prod 1\), 1 of them on approval/.test(log) && !/deploy_service #2/.test(log), 'the log: prod ran exactly once, on approval');
  await s.client.close();
  await checkStopped('B11', s, 'stdin closed (the client went away)');
  await dispose(s);
}

// ─── Run C: RC-4 (--phase17-list) ──────────────────────────────────────────────

async function runC(): Promise<void> {
  process.stdout.write('\nRun C: --phase17-list, a 2025-era client (as Claude Desktop over stdio) declares through call_tool\n');
  const s = await open('C', { flags: ['--phase17-list'], era: 'legacy' });
  check('C0', s.client.getNegotiatedProtocolVersion() === '2025-11-25', 'the client negotiated 2025-11-25');
  const list = await s.client.listTools();
  check('C1', JSON.stringify(list.tools.map((t) => t.name)) === '["search_tools","call_tool"]', 'tools/list: search_tools and call_tool only');
  const listed = list.tools.find((t) => t.name === 'call_tool');
  const same = (name: string): boolean =>
    defaultList !== undefined && isDeepStrictEqual(list.tools.find((t) => t.name === name), defaultList.find((t) => t.name === name));
  check(
    'C2',
    isDeepStrictEqual(listed, CALL_TOOL_DEFINITION) && same('search_tools') && same('call_tool'),
    'call_tool is the Phase 17 definition; both tools are exactly what the default surface lists (run A)',
    JSON.stringify(list.tools),
  );
  const found = bodyOf(await call(s, 'search_tools', { query: 'deploy a service' }));
  check('C3', Array.isArray(found.tools) && (found.tools as Json[]).some((t) => t.name === 'deploy_service'), "search_tools 'deploy a service' finds deploy_service");

  const first = await viaCallTool(s, 'deploy_service', STAGING);
  check('C4', textOf(first).startsWith('PLAN_REQUIRED'), 'deploy staging without a plan: PLAN_REQUIRED');
  const plan = bodyOf(await viaCallTool(s, 'declare_intent', { goal: 'deploy web to staging and prod', tools: ['deploy_service'] }));
  must('C5', plan.status === 'approved' && typeof plan.plan_handle === 'string', 'call_tool -> declare_intent with only goal and tools (the hint\'s words): approved', JSON.stringify(plan));
  const staged = await viaCallTool(s, 'deploy_service', { ...STAGING, plan_handle: plan.plan_handle });
  check('C6', textOf(staged).startsWith('Deployed web (image web:1.4) to staging'), 'retry with the plan_handle: staging runs', textOf(staged));
  const held = bodyOf(await viaCallTool(s, 'deploy_service', { ...PROD, plan_handle: plan.plan_handle }));
  must('C7', held.status === 'held' && typeof held.hold_id === 'string', 'deploy prod: held', JSON.stringify(held));
  const holdId = held.hold_id as string;
  await approveWithCli('C8', s, holdId);
  const ran = await checkBackUntilRun(s, holdId);
  check('C9', textOf(ran).startsWith('Deployed web (image web:1.4) to prod'), 'check back after approval: prod ran', textOf(ran));
  const emailPlan = bodyOf(await viaCallTool(s, 'declare_intent', { goal: 'send the release email', tools: ['send_email'], limits: { send_email: { max_measure: 2 } } }));
  must('C10', emailPlan.status === 'approved', 'call_tool -> declare_intent (at most 2 recipients): approved', JSON.stringify(emailPlan));
  const sent = await viaCallTool(s, 'send_email', { ...EMAIL, plan_handle: emailPlan.plan_handle });
  check('C11', textOf(sent).startsWith('Sent "release" to 2 recipient(s)'), 'send_email to 2 recipients: runs', textOf(sent));

  check('C12', await logShows(s, /hold\.completed\s+hold_/), 'the log: hold completed');
  await sleep(1_500);
  check('C13', s.listChanged === 0, 'no tools/list_changed reached the client', `received ${s.listChanged}`);
  const log = logOf(s);
  check('C14', /list\s+tools\/list -> search_tools, call_tool \(--phase17-list; the server listed search_tools, declare_intent, call_tool\)/.test(log), 'the log: the Phase 17 list was served');
  check('C15', /call\s+#\d+ call_tool -> declare_intent \{"goal":"deploy web to staging and prod","tools":\["deploy_service"\]\}/.test(log), 'the log: declare_intent reached through call_tool');
  check('C16', /client\s+rc18-self-check 1\.0\.0, protocol 2025-11-25 \(initialize\)/.test(log), 'the log: the client and its protocol');
  check('C17', /plan\s+plan_\S+ \(approved\), goal send the release email: used send_email 1 call\(s\), 2 recipients/.test(log), 'the log: the gate counted 2 recipients');
  check('C18', /totals\s+deploy_service ran 2 time\(s\) \(staging 1, prod 1\), 1 of them on approval; send_email ran 1 time\(s\), 2 recipient\(s\) in all/.test(log), 'the log: totals, prod ran exactly once');

  const launcher = s.transport.pid;
  if (launcher !== null) process.kill(launcher, 'SIGTERM');
  await checkStopped('C19', s, 'SIGTERM to the launcher (npx)');
  await dispose(s);
}

// ─── Run D: the default surface's notification (contrast for C) ────────────────

async function runD(): Promise<void> {
  process.stdout.write('\nRun D: the default surface to a 2025-era client (contrast for run C)\n');
  const s = await open('D', { era: 'legacy' });
  const list = await s.client.listTools();
  check('D1', JSON.stringify(list.tools.map((t) => t.name)) === '["search_tools","declare_intent","call_tool"]', 'tools/list: search_tools, declare_intent, call_tool');
  check('D2', await until(() => s.listChanged >= 1, 5_000), 'tools/list_changed reaches the client (the drop in run C is the simulation, not an accident)');
  await s.client.close();
  await checkStopped('D3', s, 'stdin closed');
  await dispose(s);
}

// ─── Run E: --private-socket, two instances at once (Claude Desktop) ──────────

async function runE(): Promise<void> {
  process.stdout.write('\nRun E: --private-socket, two instances at once (as Claude Desktop runs them), 2025-era clients\n');
  const defaultSocket = defaultApproverSocketPath(currentEnvironment());
  const defaultBefore = existsSync(defaultSocket);
  const [a, b] = await Promise.all([
    open('E-a', { flags: ['--private-socket'], era: 'legacy' }),
    open('E-b', { flags: ['--private-socket'], era: 'legacy' }),
  ]);
  check(
    'E1',
    a.paths.socket === join(a.paths.privateDir, 'approver.sock') && b.paths.socket === join(b.paths.privateDir, 'approver.sock') && a.paths.socket !== b.paths.socket,
    'both instances start, each with its socket in its own private directory',
    `${a.paths.socket} | ${b.paths.socket}`,
  );
  checkFiles('E2', a);
  checkFiles('E3', b);
  check('E4', existsSync(defaultSocket) === defaultBefore, 'neither instance touches the default socket');
  check(
    'E5',
    [a, b].every((s) => s.stderr.some((line) => line.startsWith('rc18-server: approve with: ') && line.endsWith(`--socket "${s.paths.socket}"`))),
    'the approve hint on stderr names --socket with the private path',
  );
  check('E6', /server\s+ready: socket \S+ \(private to this instance; mcpack-approve needs --socket\)/.test(logOf(b)), 'the log names the private socket');

  const plan = bodyOf(await viaCallTool(b, 'declare_intent', { goal: 'deploy web to prod', tools: ['deploy_service'] }));
  must('E7', plan.status === 'approved' && typeof plan.plan_handle === 'string', 'instance B: declare_intent approved', JSON.stringify(plan));
  const held = bodyOf(await viaCallTool(b, 'deploy_service', { ...PROD, plan_handle: plan.plan_handle }));
  must('E8', held.status === 'held' && typeof held.hold_id === 'string', 'instance B: deploy prod held', JSON.stringify(held));
  const holdId = held.hold_id as string;
  const onA = await approveCli(['list', ...cliAuth(a)]);
  check('E9', onA.code === 0 && !onA.stdout.includes(holdId), "instance A's socket doesn't list B's hold", JSON.stringify(onA));
  await approveWithCli('E10', b, holdId);
  const ran = await checkBackUntilRun(b, holdId);
  check('E11', textOf(ran).startsWith('Deployed web (image web:1.4) to prod'), 'instance B: check back after approval, prod ran', textOf(ran));
  check(
    'E12',
    (await logShows(b, /totals\s+deploy_service ran 1 time\(s\) \(prod 1\), 1 of them on approval/)) && !/deploy_service #2/.test(logOf(b)),
    'instance B ran it exactly once, on approval',
  );
  check('E13', !/run\s+deploy_service/.test(logOf(a)), 'nothing ran on instance A');

  await Promise.all([a.client.close(), b.client.close()]);
  await checkStopped('E14', a, 'instance A, stdin closed');
  await checkStopped('E15', b, 'instance B, stdin closed');
  await dispose(a);
  await dispose(b);
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write('Usage: npx tsx test/harness/rc18-self-check.ts\n\nRuns the RC server end to end (runs A to E); exit 0 only when every check passes.\n');
    return 0;
  }
  if (process.platform === 'win32') {
    process.stdout.write('FAIL  the RC server is POSIX-only: run the self-check inside WSL\n');
    return 1;
  }
  const running = rcServerPids();
  if (running.length > 0) {
    process.stdout.write(`FAIL  another RC server is running (pid ${running.join(', ')}); it holds the approver socket. Stop it first.\n`);
    return 1;
  }
  const dirsBefore = rcDirs();
  const socket = defaultApproverSocketPath(currentEnvironment());
  const socketDirBefore = existsSync(dirname(socket));
  process.stdout.write(`rc18 self-check: node ${process.version}; server ${SERVER}; approver socket ${socket}\n`);

  const runs: [string, () => Promise<void>][] = [['A', runA], ['B', runB], ['C', runC], ['D', runD], ['E', runE]];
  for (const [name, run] of runs) {
    try {
      await run();
    } catch (error: unknown) {
      check(name, false, `run ${name} stopped early`, (error as Error)?.message ?? String(error));
    }
    for (const session of sessions.splice(0)) await dispose(session).catch(() => undefined);
  }

  process.stdout.write('\nAfterwards\n');
  const left = await until(() => rcServerPids().length === 0, 10_000);
  check('Z1', left, 'no RC server process is left', `pids ${rcServerPids().join(', ')}`);
  const dirsAfter = rcDirs().filter((name) => !dirsBefore.includes(name));
  check('Z2', dirsAfter.length === 0, `no ${DIR_PREFIX}* directory is left in the OS temp directory`, dirsAfter.join(', '));
  check('Z3', !existsSync(socket) && existsSync(dirname(socket)) === socketDirBefore, 'no approver socket is left; its directory is as it was', `socket ${existsSync(socket)}, dir ${existsSync(dirname(socket))} (before ${socketDirBefore})`);

  process.stdout.write(`\nrc18 self-check: ${passed} passed, ${failed} failed\n`);
  return failed === 0 ? 0 : 1;
}

const watchdog = setTimeout(() => {
  process.stdout.write(`FAIL  the self-check did not finish within ${TOTAL_TIMEOUT_MS / 60_000} minutes\n`);
  for (const session of sessions) {
    if (alive(session.paths.pid)) process.kill(session.paths.pid, 'SIGKILL');
    rmSync(session.paths.privateDir, { recursive: true, force: true });
  }
  process.exit(1);
}, TOTAL_TIMEOUT_MS);
watchdog.unref();

process.exitCode = await main().catch((error: unknown) => {
  process.stdout.write(`FAIL  the self-check could not run: ${(error as Error)?.message ?? String(error)}\n`);
  return 1;
});
process.exit();
