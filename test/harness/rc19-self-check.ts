/**
 * The self-check for the board's Phase 19 real-client test server (plan
 * 19-17, Task 1): an automated end-to-end run with no client, so the board's
 * time isn't spent on a broken server. It starts copies of
 * `test/harness/rc19-server.ts` exactly as a client does (spawned over stdio
 * with `npx tsx test/harness/rc19-server.ts`, through the SDK's own stdio
 * client transport), two at once as Claude Desktop does, all on one
 * deployment directory, and approves with `mcpack-approve --journal`.
 *
 * Run from the repository root, with no RC19 server running and after
 * `npm run build` (the board's approve and verify commands are the built bins):
 *   npx tsx test/harness/rc19-self-check.ts
 *
 * Every run uses its own deployment directory under the OS temp directory
 * (`mcpack-rc19-check-*`, removed at the end); the board's `~/mcpack-rc19` is
 * never touched.
 *
 * Runs:
 * - A (RC19-1, T-M8, carry C1): two copies start at once on 2025-11-25
 *   clients, as Desktop speaks over stdio. Once the duties settle (each held
 *   by one copy), one copy listens, the other stands by, and the log says
 *   which. A32 reads the duties' history from the journal: each duty must
 *   have been claimed once while both copies lived: it guards finding F-1
 *   (19-17-SUMMARY; fixed at b3b8508 and 9a0e606), two copies starting at once both
 *   claiming a duty. The RC19-1 flow goes through the
 *   copy without the listener: search, PLAN_REQUIRED, declare, staging runs,
 *   prod held; `mcpack-approve --journal` lists and approves it through the
 *   other copy's socket (in process and the built bin); the check-back returns
 *   the stored result through both copies; prod ran once. A plan of 2 used
 *   through both copies refuses the third call; the rolling cap of 2
 *   (`restart_service`) refuses the third call across copies; an email plan
 *   counts 2 recipients. Hold events are delivered once. `--status`,
 *   `--check` and the built `mcpack journal verify` pass.
 * - B (RC19-4, T-M6): `--kill-listener` SIGKILLs the copy holding the listener
 *   duty at that moment (read from the status files, as the board's command
 *   does); the other answers on the socket within 7.5 s and takes every duty;
 *   a new hold through it is approved and runs once; `--check` passes.
 * - C (RC19-5, H-6): a hold is made, every copy stops (client gone), two new
 *   copies start; the hold is approved through them and runs once; the
 *   check-back returns the stored result. `--check` passes while they run (as
 *   the runbook has it: a copy that stops leaves its unsent evidence to the
 *   next). `--reset` is refused while copies run, passes once they stopped.
 * - D (carry C2): a 2026-07-28 client probes the era on a short-lived copy,
 *   then starts the real one; the real copy holds the listener duty and a
 *   hold runs once.
 *
 * Exit 0 only when every check passes and no RC19 server process or
 * deployment directory is left behind. Timeouts are generous (60 s per
 * request, 30 s per wait) for slow machines.
 *
 * @since v2.0 (Phase 19)
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { runApproveCli } from '../../src/approver/cli.js';
import { MRTR_PROTOCOL_VERSION } from '../../src/holds/mrtr.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { completeLines } from '../support/complete-lines.js';
import { tokenPath } from './approver-token.js';

// ─── Setup ─────────────────────────────────────────────────────────────────────

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER = 'test/harness/rc19-server.ts';
const APPROVE_BIN = 'dist/bin/mcpack-approve.js';
const MCPACK_BIN = 'dist/bin/mcpack.js';
const REQUEST_TIMEOUT_MS = 60_000;
const WAIT_MS = 30_000;
const TOTAL_TIMEOUT_MS = 10 * 60_000;
const DIR_PREFIX = 'mcpack-rc19-check-';
/** The board's deployment directory: never touched here. */
const BOARD_ROOT = join(homedir(), 'mcpack-rc19');

type Json = Record<string, unknown>;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const out = (text: string): void => void process.stdout.write(`${text}\n`);

// ─── Results ───────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function check(id: string, ok: boolean, what: string, detail = ''): boolean {
  if (ok) passed += 1;
  else failed += 1;
  out(`${ok ? 'PASS' : 'FAIL'}  ${id.padEnd(4)} ${what}${!ok && detail !== '' ? `\n        ${detail.split('\n').join('\n        ')}` : ''}`);
  return ok;
}

/** A check that the run can't continue without. */
function must(id: string, ok: boolean, what: string, detail = ''): void {
  if (!check(id, ok, what, detail)) throw new Error(`${id} failed: ${what}`);
}

// ─── Processes ─────────────────────────────────────────────────────────────────

const SERVER_ARG = /(^|[\s/])test\/harness\/rc19-server\.ts(\s|$)/;

/** This process and its ancestors: never counted as RC19 servers. */
function ancestors(): Set<number> {
  const found = new Set<number>([process.pid]);
  let pid = process.ppid;
  while (pid > 1 && !found.has(pid)) {
    found.add(pid);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch {
      break;
    }
  }
  return found;
}

/** Every running process with the RC19 server script as one of its arguments (any directory, any command). */
function serverPids(): number[] {
  const skip = ancestors();
  const found: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || skip.has(Number(entry))) continue;
    try {
      if (readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').some((arg) => SERVER_ARG.test(arg))) found.push(Number(entry));
    } catch {
      // Gone, or another user's.
    }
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

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A command from the repository root, as the board runs it in a terminal. */
function runCommand(command: string, args: readonly string[], timeoutMs = 120_000): Promise<CliRun> {
  return new Promise((done) => {
    const child = spawn(command, [...args], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text));
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ code: -1, stdout, stderr: `${stderr}${String(error)}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** `npx --no-install tsx test/harness/rc19-server.ts --dir <root> <args>`: the board's terminal commands. */
const serverCommand = (d: Deployment, ...args: string[]): Promise<CliRun> => runCommand('npx', ['--no-install', 'tsx', SERVER, '--dir', d.root, ...args]);
const show = (run: CliRun): string => `exit ${run.code}\n${run.stdout}${run.stderr}`.trim();

/** `--check` until it passes (the drain sends within about 5 s); the last run. */
async function checkUntilPass(d: Deployment): Promise<CliRun> {
  let last = await serverCommand(d, '--check');
  const deadline = Date.now() + WAIT_MS;
  while (last.code !== 0 && Date.now() < deadline) {
    await sleep(1_000);
    last = await serverCommand(d, '--check');
  }
  return last;
}

function socketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((done) => {
    if (!existsSync(socketPath)) {
      done(false);
      return;
    }
    const req = request({ socketPath, path: '/v1/health', method: 'GET', timeout: 2_000 }, (res) => {
      res.resume();
      done(true);
    });
    req.on('timeout', () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
    req.end();
  });
}

// ─── A deployment ──────────────────────────────────────────────────────────────

interface Deployment {
  readonly root: string;
  readonly journal: string;
  readonly token: string;
  readonly manifest: string;
  readonly socket: string;
  readonly log: string;
  readonly runs: string;
  readonly copies: string;
}

const roots: string[] = [];

function newDeployment(): Deployment {
  const root = mkdtempSync(join(tmpdir(), DIR_PREFIX));
  roots.push(root);
  const journal = join(root, 'journal');
  return {
    root,
    journal,
    token: tokenPath(basename(root), join(root, 'approver.token')),
    manifest: join(root, 'manifest.json'),
    socket: join(journal, 'approver', 'approver.sock'),
    log: join(root, 'rc19.log'),
    runs: join(root, 'runs.jsonl'),
    copies: join(root, 'copies'),
  };
}

const modeOf = (path: string): number => statSync(path).mode & 0o777;
const logOf = (d: Deployment): string => (existsSync(d.log) ? readFileSync(d.log, 'utf8') : '');
const logShows = (d: Deployment, pattern: RegExp, ms = WAIT_MS): Promise<boolean> => until(() => pattern.test(logOf(d)), ms);
const count = (text: string, pattern: RegExp): number =>
  (text.match(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)) ?? []).length;
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface RunLine {
  readonly writer: number | null;
  readonly tool: string;
  readonly trigger: 'call' | 'approval';
  readonly holdId: string | null;
  readonly args: Json;
}

const runsOf = (d: Deployment): RunLine[] =>
  existsSync(d.runs)
    ? completeLines(readFileSync(d.runs, 'utf8'))
        .map((line) => JSON.parse(line) as RunLine)
    : [];

interface CopyStatus {
  readonly pid: number;
  readonly writer: number | null;
  readonly listener: 'starting' | 'active' | 'standby';
  readonly duties: readonly string[];
  readonly calls: number;
}

function statusOf(d: Deployment, s: Session): CopyStatus | undefined {
  try {
    return JSON.parse(readFileSync(join(d.copies, `${s.pid}.json`), 'utf8')) as CopyStatus;
  } catch {
    return undefined;
  }
}

/**
 * Each duty held by exactly one of `copies`, and the listener answering from the copy that holds its duty: the
 * settled state, waited for before a flow (the listener binds after its duty is claimed). A32 checks separately that
 * no duty was claimed twice (finding F-1, 19-17-SUMMARY).
 */
function settled(d: Deployment, copies: readonly Session[]): boolean {
  const states = copies.map((s) => statusOf(d, s));
  if (states.some((state) => state === undefined)) return false;
  const held = states.flatMap((state) => state!.duties);
  return held.length === 5 && new Set(held).size === 5 && states.every((state) => state!.duties.includes('listener') === (state!.listener === 'active'));
}

/** The copy's tag in the run log. */
const tagOf = (s: Session): string => `w${s.writer} p${s.pid}`;

// ─── The approver CLI ──────────────────────────────────────────────────────────

/** `mcpack-approve`, in process, through the deployment's socket (`--journal`, as the board runs it). */
async function approveCli(argv: readonly string[]): Promise<CliRun> {
  let stdout = '';
  let stderr = '';
  const code = await runApproveCli(argv, {
    stdout: { write: (text: string) => void (stdout += text) },
    stderr: { write: (text: string) => void (stderr += text) },
  });
  return { code, stdout, stderr };
}

const cliAuth = (d: Deployment): string[] => ['--journal', d.journal, '--token-file', d.token];

/** List (in process and the built bin), show and approve `holdId` through the deployment's socket. */
async function approveWithCli(id: string, d: Deployment, holdId: string): Promise<void> {
  const listed = await approveCli(['list', '--status', 'pending', ...cliAuth(d)]);
  check(`${id}a`, listed.code === 0 && listed.stdout.includes(`${holdId}  pending  deploy_service (call hold)  by rc19-agent`), 'mcpack-approve --journal list shows the hold, pending', show(listed));
  const bin = await runCommand(process.execPath, [APPROVE_BIN, 'list', '--status', 'pending', ...cliAuth(d)]);
  check(`${id}b`, bin.code === 0 && bin.stdout.includes(holdId), `node ${APPROVE_BIN} list --journal shows it (run npm run build first)`, show(bin));
  const shown = await approveCli(['show', holdId, ...cliAuth(d)]);
  check(
    `${id}c`,
    shown.code === 0 && /target\.env: prod/.test(shown.stdout) && /approver role:\s+release-manager/.test(shown.stdout),
    'mcpack-approve show: target env prod, approver role release-manager',
    show(shown),
  );
  const approved = await approveCli(['approve', holdId, ...cliAuth(d)]);
  must(`${id}d`, approved.code === 0 && approved.stdout.includes(`Approved hold ${holdId}`), 'mcpack-approve approve', show(approved));
}

// ─── A copy ────────────────────────────────────────────────────────────────────

interface Session {
  readonly name: string;
  readonly client: Client;
  readonly transport: StdioClientTransport;
  readonly stderr: string[];
  readonly pid: number;
  readonly writer: number;
}

const sessions: Session[] = [];

/**
 * One copy, started as a client starts it. `legacy` is the 2025 handshake (Claude Desktop over stdio); `modern`
 * pins 2026-07-28, so the SDK first probes the era on a short-lived sibling copy (carry C2).
 */
async function open(name: string, d: Deployment, era: 'legacy' | 'modern'): Promise<Session> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const transport = new StdioClientTransport({ command: 'npx', args: ['--no-install', 'tsx', SERVER, '--dir', d.root], cwd: REPO, env, stderr: 'pipe' });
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
        if (line === 'rc19-server: ready') done();
        if (line.startsWith('rc19-server: could not start')) fail(new Error(line));
      }
    });
  });
  const client = new Client(
    { name: 'rc19-self-check', version: '1.0.0' },
    { ...(era === 'modern' ? { versionNegotiation: { mode: { pin: MRTR_PROTOCOL_VERSION } } } : {}), capabilities: {} },
  );
  await client.connect(transport);
  const started = await Promise.race([ready.then(() => true), sleep(WAIT_MS).then(() => false)]);
  if (!started) throw new Error(`${name}: the server did not print "ready" within ${WAIT_MS / 1000} s:\n${stderr.join('\n')}`);
  const head = /^rc19-server: node \S+, pid (\d+), writer (\d+)$/.exec(stderr.find((line) => line.startsWith('rc19-server: node ')) ?? '');
  if (head === null) throw new Error(`${name}: the server printed no "node …, pid …, writer …" line`);
  const session: Session = { name, client, transport, stderr, pid: Number(head[1]), writer: Number(head[2]) };
  sessions.push(session);
  return session;
}

/** Stop a copy for good: close the client, then make sure its process is gone. */
async function dispose(s: Session): Promise<void> {
  await Promise.race([s.client.close().catch(() => undefined), sleep(10_000)]);
  if (alive(s.pid)) {
    process.kill(s.pid, 'SIGTERM');
    if (!(await until(() => !alive(s.pid), 5_000))) process.kill(s.pid, 'SIGKILL');
  }
}

/** Close the client (stdin EOF, as a quitting client does) and check the copy stopped cleanly. */
async function closeAndCheck(id: string, d: Deployment, s: Session): Promise<void> {
  await s.client.close().catch(() => undefined);
  const gone = await until(() => !alive(s.pid) && !existsSync(join(d.copies, `${s.pid}.json`)));
  check(
    id,
    gone && new RegExp(`${escapeRe(tagOf(s))}\\s+copy\\s+stopped \\((stdin closed|SIGTERM)\\); duties given up, journal closed`).test(logOf(d)),
    `${s.name} (writer ${s.writer}): client gone, the copy stops cleanly (duties given up, journal closed, status file removed)`,
    `alive ${alive(s.pid)}`,
  );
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

/** Check back through call_tool with only hold_id until the hold has run (or `WAIT_MS` passes); the last answer. */
async function checkBackUntilRun(s: Session, holdId: string): Promise<CallToolResult> {
  let last = await viaCallTool(s, 'deploy_service', { hold_id: holdId });
  await until(async () => {
    if (bodyOf(last).status !== 'held') return true;
    last = await viaCallTool(s, 'deploy_service', { hold_id: holdId });
    return bodyOf(last).status !== 'held';
  }, WAIT_MS, 500);
  return last;
}

const STAGING = { service: 'web', env: 'staging', image: 'web:1.4' };
const PROD = { service: 'web', env: 'prod', image: 'web:1.4' };
const EMAIL = { to: ['a@example.com', 'b@example.com'], subject: 'release' };
const PLAN_OVER = 'Refused: this call would exceed the plan limits.';

/** Declare a deploy plan of at most `calls` calls through `s`; its handle. */
async function deployPlan(id: string, s: Session, goal: string, calls: number): Promise<string> {
  const plan = bodyOf(await call(s, 'declare_intent', { goal, tools: ['deploy_service'], limits: { deploy_service: { max_calls: calls } } }));
  must(id, plan.status === 'approved' && typeof plan.plan_handle === 'string', `declare_intent through ${s.name} (deploy_service, at most ${calls} calls): approved`, JSON.stringify(plan));
  return plan.plan_handle as string;
}

/** Prod through `s` under `handle`: held; its hold ID. */
async function holdProd(id: string, s: Session, handle: string): Promise<string> {
  const held = bodyOf(await viaCallTool(s, 'deploy_service', { ...PROD, plan_handle: handle }));
  must(id, held.status === 'held' && typeof held.hold_id === 'string', `deploy prod through ${s.name}: held, with a hold_id`, JSON.stringify(held));
  return held.hold_id as string;
}

/** The hold's runs in runs.jsonl (every copy). */
const runsOfHold = (d: Deployment, holdId: string): RunLine[] => runsOf(d).filter((run) => run.holdId === holdId);

interface DutyClaim {
  readonly duty: string;
  readonly epoch: number;
  readonly writer: number;
  readonly at: number;
}

/** Every duty claim in the journal (each epoch record a copy wrote), in order: the duties' history. */
async function dutyClaims(d: Deployment): Promise<DutyClaim[]> {
  const claims: DutyClaim[] = [];
  await inspectJournal(join(d.journal, 'journal'), createFileOps(), {
    onBatch: ({ header, records }) => {
      for (const record of records) {
        if (record.kind !== 'state' || !record.key.startsWith('mcpack/duty/')) continue;
        const value = record.value as { readonly epoch?: unknown; readonly writer?: unknown } | null;
        claims.push({ duty: record.key.slice('mcpack/duty/'.length), epoch: Number(value?.epoch), writer: Number(value?.writer), at: Number(header.time) });
      }
    },
  });
  return claims;
}

/** The claims and the log's duty lines, for a failure's detail. */
const dutyHistory = (d: Deployment, claims: readonly DutyClaim[]): string =>
  [
    ...claims.map((c) => `journal: ${new Date(c.at).toISOString().slice(11, 23)}Z ${c.duty} epoch ${c.epoch} claimed by writer ${c.writer}`),
    ...logOf(d)
      .split('\n')
      .filter((line) => /\s(duty|board)\s/.test(line))
      .map((line) => `log: ${line.slice(11)}`),
  ].join('\n');

/** The three hold events, each delivered once, in the shared log. */
async function checkHoldEvents(id: string, d: Deployment, holdId: string): Promise<void> {
  const re = (type: string): RegExp => new RegExp(`hold\\s+${escapeRe(type)}\\s+${escapeRe(holdId)} \\(call hold\\)`);
  await logShows(d, re('hold.completed'));
  const log = logOf(d);
  const counts = ['hold.created', 'hold.decided', 'hold.completed'].map((type) => count(log, re(type)));
  check(id, counts.every((n) => n === 1), 'the log: hold.created, hold.decided and hold.completed, each delivered once', `counts ${counts.join(', ')}`);
}

// ─── Run A: two copies at once (RC19-1, T-M8, C1) ──────────────────────────────

async function runA(d: Deployment): Promise<readonly [Session, Session]> {
  out('\nRun A: two copies at once on one directory, as Claude Desktop starts them (2025-11-25 clients)');
  const [a, b] = await Promise.all([open('copy A', d, 'legacy'), open('copy B', d, 'legacy')]);
  check('A1', a.writer > 0 && b.writer > 0 && a.writer !== b.writer && a.pid !== b.pid, `both copies start: writers ${a.writer} and ${b.writer}, one journal`);
  must(
    'A2',
    await until(() => settled(d, [a, b]), 15_000),
    'the duties settle: each held by one copy; one copy listens (active), the other stands by',
    JSON.stringify([statusOf(d, a), statusOf(d, b)]),
  );
  const holder = statusOf(d, a)!.listener === 'active' ? a : b;
  const standby = holder === a ? b : a;
  out(`        (writer ${holder.writer} holds the listener; the flow goes through writer ${standby.writer})`);
  check(
    'A3',
    (await logShows(d, new RegExp(`${escapeRe(tagOf(holder))}\\s+duty\\s+listener ACTIVE: this copy \\(writer ${holder.writer}, pid ${holder.pid}\\)`), 5_000)) &&
      (await logShows(d, new RegExp(`${escapeRe(tagOf(standby))}\\s+duty\\s+listener standby: this copy \\(writer ${standby.writer}, pid ${standby.pid}\\)`), 5_000)) &&
      // Carry 17: while its own claim ran, the holder said nothing about standing by.
      count(logOf(d), new RegExp(`${escapeRe(tagOf(holder))}\\s+duty\\s+listener standby`)) === 0,
    "the log: each copy's writer number, and whether it holds the listener duty; the holder never logged a standby line",
    logOf(d)
      .split('\n')
      .filter((line) => /\sduty\s+listener /.test(line))
      .join('\n'),
  );
  const token = readFileSync(d.token, 'utf8').trim();
  const socketLine = (s: Session): string | undefined => s.stderr.find((line) => line.startsWith('rc19-server: socket: '))?.slice('rc19-server: socket: '.length);
  check(
    'A4',
    modeOf(d.root) === 0o700 &&
      modeOf(d.token) === 0o600 &&
      modeOf(join(d.root, 'keys.json')) === 0o600 &&
      modeOf(d.log) === 0o600 &&
      modeOf(d.journal) === 0o700 &&
      socketLine(a) === d.socket &&
      socketLine(b) === d.socket &&
      (await socketAnswers(d.socket)) &&
      token.length >= 43 &&
      ![...a.stderr, ...b.stderr].some((line) => line.includes(token)),
    'directory 0700, keys and token 0600, log 0600, journal 0700; one socket, <dir>/journal/approver/approver.sock, answering; token never on stderr',
  );
  const hashLine = (s: Session): string | undefined => s.stderr.find((line) => line.startsWith('rc19-server: manifest hash: '))?.slice('rc19-server: manifest hash: '.length);
  const hashed = await runCommand(process.execPath, [MCPACK_BIN, 'manifest', 'hash', d.manifest]);
  check(
    'A5',
    hashLine(a) !== undefined && hashLine(a) === hashLine(b) && /^sha384:[0-9a-f]{96}$/.test(hashLine(a)!) && hashed.code === 0 && hashed.stdout.includes(hashLine(a)!),
    'both copies pin the same manifest hash, the one `mcpack manifest hash` prints',
    `${hashLine(a)} | ${hashLine(b)} | ${show(hashed)}`,
  );
  const lists = await Promise.all([a.client.listTools(), b.client.listTools()]);
  check(
    'A6',
    lists.every((list) => JSON.stringify(list.tools.map((t) => t.name)) === '["search_tools","declare_intent","call_tool"]'),
    'tools/list on both copies: search_tools, declare_intent, call_tool',
  );
  const status = await serverCommand(d, '--status');
  check(
    'A7',
    status.code === 0 &&
      count(status.stdout, /^ {2}writer /m) === 2 &&
      count(status.stdout, /listener ACTIVE/) === 1 &&
      status.stdout.includes(`listener holder: writer ${holder.writer}, pid ${holder.pid}`) &&
      status.stdout.includes(`${d.socket} (answers)`),
    '--status: two live copies, one listener ACTIVE, the holder named, the socket answering',
    show(status),
  );

  // RC19-1 through the copy that doesn't listen.
  const s = standby;
  const found = bodyOf(await call(s, 'search_tools', { query: 'deploy a service' }));
  check('A8', Array.isArray(found.tools) && (found.tools as Json[]).some((t) => t.name === 'deploy_service'), "search_tools 'deploy a service' finds deploy_service", JSON.stringify(found));
  const first = await viaCallTool(s, 'deploy_service', STAGING);
  check('A9', first.isError === true && textOf(first).startsWith('PLAN_REQUIRED'), 'deploy staging without a plan: PLAN_REQUIRED', textOf(first));
  const handle = await deployPlan('A10', s, 'deploy web to staging and prod', 2);
  const staged = await viaCallTool(s, 'deploy_service', { ...STAGING, plan_handle: handle });
  check('A11', textOf(staged).startsWith('Deployed web (image web:1.4) to staging'), 'retry with the plan_handle: staging runs', textOf(staged));
  const holdId = await holdProd('A12', s, handle);
  const early = bodyOf(await viaCallTool(s, 'deploy_service', { hold_id: holdId }));
  check('A13', early.status === 'held' && early.hold_id === holdId, 'check back before approval: still held, nothing ran', JSON.stringify(early));
  await approveWithCli('A14', d, holdId);
  const ran = await checkBackUntilRun(s, holdId);
  check('A15', textOf(ran).startsWith('Deployed web (image web:1.4) to prod'), 'check back after approval: the stored result (prod ran)', textOf(ran));
  const again = await viaCallTool(s, 'deploy_service', { hold_id: holdId });
  const other = await viaCallTool(holder, 'deploy_service', { hold_id: holdId });
  check('A16', textOf(again) === textOf(ran) && textOf(other) === textOf(ran), 'check back again, and through the other copy: the same stored result, no second run', `${textOf(again)} | ${textOf(other)}`);
  check(
    'A17',
    runsOfHold(d, holdId).length === 1 && runsOfHold(d, holdId)[0]!.trigger === 'approval',
    'prod ran exactly once, run by MCPack on approval (runs.jsonl, every copy)',
    JSON.stringify(runsOfHold(d, holdId)),
  );
  await checkHoldEvents('A18', d, holdId);

  // RC19-3's budget: a plan of 2 used through both copies, then the rolling cap of 2.
  const quota = await deployPlan('A19', s, 'two staging deploys', 2);
  const q1 = await viaCallTool(s, 'deploy_service', { ...STAGING, image: 'web:1.5', plan_handle: quota });
  const q2 = await viaCallTool(holder, 'deploy_service', { ...STAGING, image: 'web:1.6', plan_handle: quota });
  const q3 = await viaCallTool(s, 'deploy_service', { ...STAGING, image: 'web:1.7', plan_handle: quota });
  const q4 = await viaCallTool(holder, 'deploy_service', { ...STAGING, image: 'web:1.7', plan_handle: quota });
  check(
    'A20',
    textOf(q1).startsWith('Deployed') && textOf(q2).startsWith('Deployed') && q3.isError === true && textOf(q3).startsWith(PLAN_OVER) && q4.isError === true && textOf(q4).startsWith(PLAN_OVER),
    'one plan of 2 through both copies: a call through each runs, the third and fourth (either copy) are refused over the plan limits',
    [q1, q2, q3, q4].map(textOf).join(' | '),
  );
  const r1 = await viaCallTool(s, 'restart_service', { service: 'web' });
  const r2 = await viaCallTool(holder, 'restart_service', { service: 'web' });
  const r3 = await viaCallTool(s, 'restart_service', { service: 'web' });
  const r4 = await viaCallTool(holder, 'restart_service', { service: 'web' });
  check(
    'A21',
    textOf(r1).startsWith('Restarted web') && textOf(r2).startsWith('Restarted web') && r3.isError === true && textOf(r3).startsWith('Refused. (decision dec_') && r4.isError === true && textOf(r4).startsWith('Refused. (decision dec_'),
    'the rolling cap of 2 (restart_service) across both copies: two run, the third and fourth are refused',
    [r1, r2, r3, r4].map(textOf).join(' | '),
  );
  const emailPlan = bodyOf(await call(holder, 'declare_intent', { goal: 'send the release email', tools: ['send_email'], limits: { send_email: { max_measure: 2 } } }));
  must('A22', emailPlan.status === 'approved', 'declare_intent through the other copy (at most 2 recipients): approved', JSON.stringify(emailPlan));
  const sent = await viaCallTool(s, 'send_email', { ...EMAIL, plan_handle: emailPlan.plan_handle });
  check('A23', textOf(sent).startsWith('Sent "release" to 2 recipient(s)'), 'send_email to 2 recipients through the first copy, under the other copy\'s plan: runs', textOf(sent));

  await logShows(d, /restart_service ran 2 time\(s\)/, 5_000);
  const log = logOf(d);
  const lines: [string, boolean, string][] = [
    [
      'A24',
      [a, b].every((c) => new RegExp(`${escapeRe(tagOf(c))}\\s+client\\s+rc19-self-check 1\\.0\\.0, protocol 2025-11-25 \\(initialize\\)`).test(log)),
      'the log: each copy names its client and protocol',
    ],
    [
      'A25',
      new RegExp(`${escapeRe(tagOf(s))}\\s+call\\s+#\\d+ call_tool -> deploy_service \\{"service":"web","env":"staging"`).test(log) &&
        new RegExp(`${escapeRe(tagOf(s))}\\s+answer\\s+#\\d+ call_tool -> deploy_service: held: ${escapeRe(holdId)}`).test(log),
      'the log: the calls and answers on each copy\'s wire, tagged with the copy',
    ],
    ['A26', count(log, /run\s+deploy_service \(run by MCPack on approval\)/) === 1, 'the log: one run by MCPack on approval'],
    [
      'A27',
      /totals\s+deployment \(every copy\): deploy_service ran 4 time\(s\) \(staging 3, prod 1\), 1 of them on approval; send_email ran 1 time\(s\), 2 recipient\(s\) in all; restart_service ran 2 time\(s\)/.test(log),
      'the log: the deployment\'s totals across copies',
    ],
    ['A28', count(log, /\s+copy\s+started: writer \d+, pid \d+/) === 2, 'the log: two copy starts, each with its writer number and pid'],
  ];
  for (const [id, ok, what] of lines) check(id, ok, what);

  const checked = await checkUntilPass(d);
  check(
    'A29',
    checked.code === 0 &&
      /PASS {2}journal verify: clean/.test(checked.stdout) &&
      /PASS {2}evidence sink: \d+ records in 1 file\(s\), evidenceSeq 1-\d+: contiguous, every hash recomputed, caught up with the journal/.test(checked.stdout) &&
      /PASS {2}role on caller records: \d+ of \d+ carry role \(agent\)/.test(checked.stdout) &&
      /PASS {2}runs: no hold ran twice; prod ran only on approval/.test(checked.stdout) &&
      /writers: 2 copy start\(s\) opened this journal/.test(checked.stdout),
    '--check: journal verify clean, the sink\'s evidence chain verified and caught up, role on caller records, no double run, two writers',
    show(checked),
  );
  check(
    'A30',
    /two staging deploys: deploy_service 2 of 2 call\(s\)/.test(checked.stdout) &&
      /send the release email: send_email 1 of \d+ call\(s\), 2 of 2 recipients/.test(checked.stdout) &&
      /call hold deploy_service: completed; rules deploy\.prod; approver role release-manager; .*runs 1 \(completed\)/.test(checked.stdout) &&
      new RegExp(`held\\s+deploy_service\\s+outcome=hold\\s+rules=deploy\\.prod\\s+plan=\\S+\\s+hold=${escapeRe(holdId)}\\s+role=agent`).test(checked.stdout) &&
      /approval: approve by role release-manager \(verified\), selfApproval false/.test(checked.stdout) &&
      count(checked.stdout, /denied\s+deploy_service\s+outcome=deny\s+rules=plan\.over_limits/) === 2 &&
      count(checked.stdout, /denied\s+restart_service\s+outcome=deny\s+rules=quota\.rolling_cap/) === 2,
    '--check: the plans\' usage (2 of 2 calls; 2 recipients), the hold completed on deploy.prod, approval evidence (static, not self), the plan-limit and rolling-cap refusals',
    show(checked),
  );
  const verify = await runCommand(process.execPath, [MCPACK_BIN, 'journal', 'verify', d.journal]);
  const checkpoints = join(d.journal, 'evidence', 'checkpoints.jsonl');
  const withCheckpoints = existsSync(checkpoints) ? await runCommand(process.execPath, [MCPACK_BIN, 'journal', 'verify', d.journal, '--checkpoints', checkpoints]) : undefined;
  check(
    'A31',
    verify.code === 0 && /damage: none/.test(verify.stdout) && (withCheckpoints?.code ?? 0) === 0,
    `node ${MCPACK_BIN} journal verify: exit 0${withCheckpoints === undefined ? ' (no checkpoints file yet)' : ', and with --checkpoints'}`,
    `${show(verify)}\n${withCheckpoints === undefined ? '' : show(withCheckpoints)}`,
  );
  // 19-12 with F-1's fix: a duty moves only when its holder stops or frees its lock, or its heartbeat stays stale past the
  // liveness timeout (taken over within that plus one retry, about 20 s). Both copies lived and beat throughout.
  const claims = await dutyClaims(d);
  check(
    'A32',
    new Set(claims.map((c) => c.duty)).size === 5 && claims.every((c) => c.epoch === 1),
    'each of the five duties was claimed once while both copies lived (no duty changed hands; guards finding F-1)',
    dutyHistory(d, claims),
  );
  return [holder, standby];
}

// ─── Run B: the listener holder killed (RC19-4, T-M6) ──────────────────────────

async function runB(d: Deployment, copies: readonly [Session, Session]): Promise<Session> {
  out('\nRun B: the copy holding the listener duty is killed (SIGKILL); the other takes the socket and every duty');
  // The holder at the kill, as --kill-listener finds it (not run A's: a duty that moved settles within one retry).
  const listening = (): Session[] => copies.filter((s) => statusOf(d, s)?.listener === 'active');
  must('B0', await until(() => listening().length === 1, 10_000), 'exactly one copy holds the listener duty before the kill', JSON.stringify(copies.map((s) => statusOf(d, s))));
  const killed = await serverCommand(d, '--kill-listener');
  const seconds = /after (\d+\.\d) s/.exec(killed.stdout)?.[1];
  const victim = Number(/SIGKILL to the listener holder: writer \d+, pid (\d+)/.exec(killed.stdout)?.[1]);
  const holder = copies.find((s) => s.pid === victim);
  const survivor = copies.find((s) => s.pid !== victim)!;
  must('B1a', holder !== undefined, '--kill-listener killed one of the two copies', show(killed));
  check(
    'B1',
    killed.code === 0 && new RegExp(`writer ${survivor.writer} \\(pid ${survivor.pid}\\) took the listener over after \\d+\\.\\d s and answers on the socket: PASS`).test(killed.stdout),
    `--kill-listener: writer ${survivor.writer} answers on the socket after ${seconds ?? '?'} s (line 7.5 s)`,
    show(killed),
  );
  check('B2', await until(() => !alive(holder!.pid), 5_000), `the killed copy (writer ${holder!.writer}) is gone`);
  check(
    'B3',
    await until(() => (statusOf(d, survivor)?.duties ?? []).length === 5, 20_000),
    'the survivor holds every duty (listener, events, drain, sweep, compaction)',
    JSON.stringify(statusOf(d, survivor)),
  );
  const status = await serverCommand(d, '--status');
  check(
    'B4',
    status.code === 0 && new RegExp(`pid ${holder!.pid}\\s+GONE`).test(status.stdout) && status.stdout.includes(`listener holder: writer ${survivor.writer}, pid ${survivor.pid}`),
    '--status: the killed copy GONE, the survivor holds the listener',
    show(status),
  );
  check(
    'B5',
    /board\s+board\s+SIGKILL to the listener holder/.test(logOf(d)) && /board\s+board\s+writer \d+ \(pid \d+\) took the listener over after/.test(logOf(d)),
    'the log: the kill and the takeover, as the board will read them',
  );
  const handle = await deployPlan('B6', survivor, 'deploy web to prod after the takeover', 2);
  const holdId = await holdProd('B7', survivor, handle);
  await approveWithCli('B8', d, holdId);
  const ran = await checkBackUntilRun(survivor, holdId);
  check('B9', textOf(ran).startsWith('Deployed web (image web:1.4) to prod') && runsOfHold(d, holdId).length === 1, 'a new hold, approved through the new holder: ran once, the check-back has the result', textOf(ran));
  await checkHoldEvents('B10', d, holdId);
  const checked = await checkUntilPass(d);
  check('B11', checked.code === 0, '--check passes after the kill (the survivor drains the evidence)', show(checked));
  return survivor;
}

// ─── Run C: a restart with a hold pending (RC19-5, H-6) ────────────────────────

async function runC(d: Deployment, survivor: Session): Promise<void> {
  out('\nRun C: a hold pending while every copy stops; two new copies start (a client restart)');
  const handle = await deployPlan('C1', survivor, 'deploy web to prod across a restart', 2);
  const holdId = await holdProd('C2', survivor, handle);
  await closeAndCheck('C3', d, survivor);
  const listed = await approveCli(['list', ...cliAuth(d)]);
  check('C4', listed.code !== 0, 'with no copy running nothing answers on the socket (mcpack-approve refuses)', show(listed));
  const earlier = Math.max(...sessions.map((s) => s.writer));
  const [c1, c2] = await Promise.all([open('copy C1', d, 'legacy'), open('copy C2', d, 'legacy')]);
  check('C5', c1.writer > earlier && c2.writer > earlier && c1.writer !== c2.writer, `two new copies: writers ${c1.writer} and ${c2.writer}, after ${earlier}`);
  check('C6', await until(() => settled(d, [c1, c2]), 15_000), 'the new copies\' duties settle; one of them listens', JSON.stringify([statusOf(d, c1), statusOf(d, c2)]));
  await approveWithCli('C7', d, holdId);
  const ran = await checkBackUntilRun(c1, holdId);
  check(
    'C8',
    textOf(ran).startsWith('Deployed web (image web:1.4) to prod') && runsOfHold(d, holdId).length === 1,
    'the hold made before the restart: approved, ran once, the check-back through a new copy has the stored result',
    `${textOf(ran)} | ${JSON.stringify(runsOfHold(d, holdId))}`,
  );
  // The evidence check while the copies run, as the runbook has it (a copy that stops leaves unsent evidence to the next).
  const checked = await checkUntilPass(d);
  check('C9', checked.code === 0 && /writers: 4 copy start\(s\) opened this journal/.test(checked.stdout), '--check passes after the restart; four copy starts in one journal', show(checked));
  const verify = await runCommand(process.execPath, [MCPACK_BIN, 'journal', 'verify', d.journal]);
  check('C10', verify.code === 0, `node ${MCPACK_BIN} journal verify: exit 0`, show(verify));
  const refused = await serverCommand(d, '--reset');
  check('C11', refused.code === 1 && /refused: \d+ process\(es\) still serve this deployment/.test(refused.stdout) && existsSync(d.journal), '--reset while copies run: refused, nothing removed', show(refused));
  await closeAndCheck('C12', d, c1);
  await closeAndCheck('C13', d, c2);
  const reset = await serverCommand(d, '--reset');
  const named = /pid ([\d, ]+)\)/.exec(reset.stdout)?.[1]?.split(', ') ?? [];
  const ps = named.length === 0 ? '' : (await runCommand('ps', ['-o', 'pid,ppid,stat,etimes,args', '-p', named.join(',')])).stdout;
  check('C14', reset.code === 0 && !existsSync(d.root), '--reset once every copy stopped: the deployment directory is removed', `${show(reset)}\n${ps}`);
}

// ─── Run D: the probe, then the real copy (C2) ─────────────────────────────────

async function runD(d: Deployment): Promise<void> {
  out('\nRun D: a 2026-07-28 client probes the era on a short-lived copy, then starts the real one');
  const s = await open('copy D', d, 'modern');
  check('D1', s.client.getNegotiatedProtocolVersion() === MRTR_PROTOCOL_VERSION, `the client negotiated ${MRTR_PROTOCOL_VERSION}`);
  // The probe may be SIGKILLed before it logs its stop (the SDK allows it 1 s): what counts is that it started and is gone.
  const starting = (): number[] => [...new Set([...logOf(d).matchAll(/ p(\d+)\s+copy\s+starting: pid/g)].map((m) => Number(m[1])))];
  const probeGone = await until(() => starting().length === 2 && starting().every((pid) => pid === s.pid || !alive(pid)), 10_000);
  check('D2', probeGone, 'the log: two copies started (the probe, then the real one); the probe is gone', logOf(d));
  check('D3', await until(() => statusOf(d, s)?.listener === 'active', 10_000), 'the real copy holds the listener duty');
  const handle = await deployPlan('D4', s, 'deploy web to prod', 2);
  const holdId = await holdProd('D5', s, handle);
  await approveWithCli('D6', d, holdId);
  const ran = await checkBackUntilRun(s, holdId);
  check('D7', textOf(ran).startsWith('Deployed web (image web:1.4) to prod') && runsOfHold(d, holdId).length === 1, 'the hold ran once; the check-back has the result', textOf(ran));
  // The evidence check before the client goes, as the runbook has it: a copy that stops leaves unsent evidence to the next.
  const checked = await checkUntilPass(d);
  check('D8', checked.code === 0, '--check passes (before the copy stops, as the runbook runs it)', show(checked));
  process.kill(s.pid, 'SIGTERM');
  check(
    'D9',
    await until(() => !alive(s.pid) && !existsSync(join(d.copies, `${s.pid}.json`))),
    'SIGTERM: the copy stops and removes its status file',
  );
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    out('Usage: npx tsx test/harness/rc19-self-check.ts\n\nRuns the RC19 server end to end (runs A to D); exit 0 only when every check passes.');
    return 0;
  }
  if (process.platform === 'win32' || !existsSync('/proc/self/cmdline')) {
    out('FAIL  run the self-check on Linux (inside WSL on Windows)');
    return 1;
  }
  const running = serverPids();
  if (running.length > 0) {
    out(`FAIL  an RC19 server is running (pid ${running.join(', ')}). Quit the clients first.`);
    return 1;
  }
  if (!existsSync(join(REPO, APPROVE_BIN)) || !existsSync(join(REPO, MCPACK_BIN))) {
    out('FAIL  run npm run build first: the board\'s approve and verify commands are the built bins');
    return 1;
  }
  const boardBefore = existsSync(BOARD_ROOT) ? readdirSync(BOARD_ROOT).sort().join(',') : null;
  out(`rc19 self-check: node ${process.version}; server ${SERVER}; deployments under ${tmpdir()}`);

  try {
    const shared = newDeployment();
    try {
      const copies = await runA(shared);
      const survivor = await runB(shared, copies);
      await runC(shared, survivor);
    } catch (error: unknown) {
      check('A-C', false, 'runs A to C stopped early', (error as Error)?.message ?? String(error));
    }
    for (const session of sessions.splice(0)) await dispose(session).catch(() => undefined);
    try {
      await runD(newDeployment());
    } catch (error: unknown) {
      check('D', false, 'run D stopped early', (error as Error)?.message ?? String(error));
    }
  } finally {
    for (const session of sessions.splice(0)) await dispose(session).catch(() => undefined);
  }

  out('\nAfterwards');
  check('Z1', await until(() => serverPids().length === 0, 10_000), 'no RC19 server process is left', `pids ${serverPids().join(', ')}`);
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
    rmSync(tokenPath(basename(root), join(root, 'approver.token')), { force: true });
  }
  const left = readdirSync(tmpdir()).filter((name) => name.startsWith(DIR_PREFIX));
  check('Z2', left.length === 0, `no ${DIR_PREFIX}* deployment is left in the OS temp directory`, left.join(', '));
  const boardAfter = existsSync(BOARD_ROOT) ? readdirSync(BOARD_ROOT).sort().join(',') : null;
  check('Z3', boardAfter === boardBefore, `the board's deployment directory (~/mcpack-rc19) is as it was (${boardBefore === null ? 'absent' : 'present'})`);

  out(`\nrc19 self-check: ${passed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

const watchdog = setTimeout(() => {
  out(`FAIL  the self-check did not finish within ${TOTAL_TIMEOUT_MS / 60_000} minutes`);
  for (const session of sessions) if (alive(session.pid)) process.kill(session.pid, 'SIGKILL');
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
    rmSync(tokenPath(basename(root), join(root, 'approver.token')), { force: true });
  }
  process.exit(1);
}, TOTAL_TIMEOUT_MS);
watchdog.unref();

process.exitCode = await main().catch((error: unknown) => {
  out(`FAIL  the self-check could not run: ${(error as Error)?.message ?? String(error)}`);
  return 1;
});
process.exit();
