/**
 * The self-check for the `_meta` live test's servers (plan 21A-26; contracts draft §7.2). An automated end-to-end run
 * with no real client, so the board's time isn't spent on a broken server. It starts `test/harness/rc21a-server.ts`
 * exactly as a client does (over stdio, `npx tsx`, through the SDK's own stdio client transport) in three roles, each in
 * its own directory: the gate-off control, the gate in watch mode and the gate in enforce mode (MCPack's test seam),
 * and drives §7.2's six checks through each. Each check is judged against the control: the same request, straight to
 * the same test upstream, shows the effect a gate then changes (or keeps).
 *
 * Run from the repository root, after `npm run build` (the board's approve command is the built bin):
 *   npx tsx test/harness/rc21a-self-check.ts
 *   npx tsx test/harness/rc21a-self-check.ts --fault <name>    # a deliberately broken gate: the matching check must FAIL
 *
 * Faults (`rc21a-server.ts --fake-gate`; a stand-in for the gate in both gated columns, never a change to `src/`):
 *   drop-progress      check 1      drop-traceparent   check 2      leak-extension  checks 3 and 4
 *   leak-reserved      check 4      keep-result-key    check 5      no-hold         check 6
 * A fault run keeps only the enforce column and judges what a client sees (no evidence, no approval); it exits 1
 * when any check fails, which is its pass.
 *
 * The checks (the agent's values are unique per request, so the client SDK's own envelope keys are told apart):
 *   1  a long call's progress reaches the client             control, watch, enforce
 *   2  a traceparent (and tracestate) the client sends reaches the upstream
 *   3  an extension key: dropped in enforce unless the tool lists it; forwarded in watch and recorded (wouldDrop)
 *   4  the agent's mcpack/ and mcp-reserved keys never reach the upstream
 *   5  a result's mcp/www_authenticate (and its spellings) never reaches the client; a harmless key does
 *   6  a held call's run carries none of the caller's keys                                   enforce only
 *   E  each gate's evidence chain verifies (`--check`)
 *
 * Every run uses its own directory under the OS temp directory (`mcpack-rc21a-check-*`, removed at the end); the
 * board's `~/mcpack-rc21a` is never touched. Exit 0 only when every check passes and no server process is left.
 *
 * @since v2.0 (Phase 21)
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  ACTION_KEYS_REMOVED,
  ACTION_KEY_KEPT,
  FAULTS,
  REGION_KEY,
  parseLog,
  resultMetaKeys,
  rootPaths,
} from './rc21a-server.js';
import type { Fault, RootPaths } from './rc21a-server.js';

// ─── Setup ─────────────────────────────────────────────────────────────────────

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER = 'test/harness/rc21a-server.ts';
const APPROVE_BIN = 'dist/bin/mcpack-approve.js';
const WAIT_MS = 40_000;
const DIR_PREFIX = 'mcpack-rc21a-check-';
/** The board's deployment directory: never touched here. */
const BOARD_DIR = join(homedir(), 'mcpack-rc21a');

type Json = Record<string, unknown>;
type Column = 'control' | 'watch' | 'enforce';

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const out = (text: string): void => void process.stdout.write(`${text}\n`);
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

// ─── Results ───────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures: string[] = [];
/** The matrix: check ID -> column -> 'PASS' | 'FAIL' | 'n/a'. */
const matrix = new Map<string, Map<Column, string>>();

function mark(id: string, column: Column, state: 'PASS' | 'FAIL' | 'n/a'): void {
  if (!matrix.has(id)) matrix.set(id, new Map());
  const row = matrix.get(id)!;
  // A column fails if any of its parts failed.
  if (row.get(column) !== 'FAIL') row.set(column, state);
}

function check(id: string, column: Column, ok: boolean, what: string, detail = ''): boolean {
  mark(id, column, ok ? 'PASS' : 'FAIL');
  if (ok) passed += 1;
  else {
    failed += 1;
    failures.push(`${id} ${column}`);
  }
  out(`${ok ? 'PASS' : 'FAIL'}  ${id.padEnd(2)} ${column.padEnd(8)} ${what}${!ok && detail !== '' ? `\n        ${detail.split('\n').join('\n        ')}` : ''}`);
  return ok;
}

// ─── Processes ─────────────────────────────────────────────────────────────────

const SERVER_ARG = /(^|[\s/])test\/harness\/rc21a-(server\.ts|upstream\.mjs)(\s|$)/;

function serverPids(): number[] {
  const skip = new Set<number>([process.pid, process.ppid]);
  const found: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || skip.has(Number(entry))) continue;
    try {
      if (readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').some((arg) => SERVER_ARG.test(arg) || /rc21a-(server\.ts|upstream\.mjs)$/.test(arg))) found.push(Number(entry));
    } catch {
      // Gone, or another user's.
    }
  }
  return found;
}

async function until(test: () => boolean | Promise<boolean>, ms = WAIT_MS, every = 200): Promise<boolean> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (await test()) return true;
    if (performance.now() >= deadline) return false;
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

const show = (run: CliRun): string => `exit ${run.code}\n${run.stdout}${run.stderr}`.trim();

// ─── A session: one server, one client ─────────────────────────────────────────

interface Session {
  readonly column: Column;
  readonly client: Client;
  readonly transport: StdioClientTransport;
  readonly paths: RootPaths;
  readonly stderr: string[];
  readonly pid: number;
}

let dir = '';
let fault: Fault | undefined;
const sessions: Session[] = [];

/** The server command for one column, as a client entry runs it. */
function serverArgs(column: Column): string[] {
  if (fault !== undefined && column !== 'control') return ['--no-install', 'tsx', SERVER, '--fake-gate', fault, '--dir', dir];
  return ['--no-install', 'tsx', SERVER, ...(column === 'control' ? ['--control'] : ['--gate', column]), '--dir', dir];
}

/** The root a column's server records into (a fake gate uses the control's root). */
const pathsOf = (column: Column): RootPaths => rootPaths(dir, column === 'control' ? 'control' : fault !== undefined ? 'fault' : column);

async function open(column: Column): Promise<Session> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const transport = new StdioClientTransport({ command: 'npx', args: serverArgs(column), cwd: REPO, env, stderr: 'pipe' });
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
        if (/^rc21a-server: (ready|.*: ready)/.test(line)) done();
        if (line.startsWith('rc21a-server: could not start')) fail(new Error(line));
      }
    });
  });
  const client = new Client({ name: 'rc21a-self-check', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  const started = await Promise.race([ready.then(() => true), sleep(WAIT_MS).then(() => false)]);
  if (!started) throw new Error(`${column}: the server did not print "ready" within ${WAIT_MS / 1000} s:\n${stderr.join('\n')}`);
  const pid = transport.pid ?? -1;
  const session: Session = { column, client, transport, paths: pathsOf(column), stderr, pid };
  sessions.push(session);
  return session;
}

/** Close the client (stdin EOF, as a quitting client does) and wait for the server to stop. */
async function dispose(session: Session): Promise<boolean> {
  await Promise.race([session.client.close().catch(() => undefined), sleep(10_000)]);
  const gone = await until(() => !alive(session.pid), 15_000);
  if (!gone && session.pid > 0) {
    try {
      process.kill(session.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  return gone;
}

function alive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ─── Calls and what they leave ─────────────────────────────────────────────────

const readLog = (path: string): Json[] => (existsSync(path) ? parseLog(readFileSync(path, 'utf8')) : []);
const upstreamCalls = (s: Session): Json[] => readLog(s.paths.upstreamLog);

interface Progress {
  readonly progress: number;
  readonly total?: number;
}

async function call(s: Session, name: string, args: Json, meta?: Json, progress?: Progress[]): Promise<CallToolResult> {
  const options = progress === undefined ? undefined : { onprogress: (p: Progress) => void progress.push({ progress: p.progress, ...(p.total === undefined ? {} : { total: p.total }) }) };
  return (await s.client.callTool(
    { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
    options as never,
  )) as CallToolResult;
}

const textOf = (result: CallToolResult): string => String((result.content.find((part) => part.type === 'text') as { text?: string } | undefined)?.text ?? '');

/** The upstream's log lines added by `act`, which makes calls. */
async function newUpstreamCalls(s: Session, act: () => Promise<unknown>): Promise<Json[]> {
  const before = upstreamCalls(s).length;
  await act();
  return upstreamCalls(s).slice(before);
}

const metaOfCall = (line: Json | undefined): Json => (line !== undefined && isObject(line.meta) ? line.meta : {});
const unique = (): string => randomBytes(6).toString('hex');
const traceparent = (): string => `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
/** The upstream's whole log line, for a search that must find nothing. */
const wholeLine = (line: Json | undefined): string => JSON.stringify(line ?? null);

// ─── The checks ────────────────────────────────────────────────────────────────

/** 1: progress. */
async function check1(s: Session): Promise<void> {
  const progress: Progress[] = [];
  const result = await call(s, 'slow', { steps: 4, delay_ms: 150 }, undefined, progress);
  // One short of all four is allowed: the SDK client drops the handler when the result arrives, so a progress report that
  // shares a read with the result (the last, sent right before it) can be lost client-side. The wire logs hold all four.
  const rising = progress.every((p, i) => i === 0 || p.progress > progress[i - 1]!.progress);
  check('1', s.column, textOf(result) === 'slow finished: 4 steps' && progress.length >= 3 && rising && progress.every((p) => p.total === 4), `slow: ${progress.length} progress notifications reached the client (progress ${progress.map((p) => p.progress).join(',')} of 4)`, `result ${textOf(result)}; progress ${JSON.stringify(progress)}`);
}

/** 2: trace keys. */
async function check2(s: Session): Promise<void> {
  const tp = traceparent();
  const ts = `vendor=${unique()}`;
  const [line] = await newUpstreamCalls(s, () => call(s, 'echo_meta', { note: 'trace' }, { traceparent: tp, tracestate: ts }));
  const meta = metaOfCall(line);
  check('2', s.column, meta.traceparent === tp && meta.tracestate === ts, 'traceparent and tracestate arrive at the upstream as sent', `upstream received ${JSON.stringify(meta)}`);
}

/** 3: an extension key. Returns the unique name's marker for the evidence check. */
async function check3(s: Session): Promise<void> {
  const region = `eu-${unique()}`;
  const other = `agent-${unique()}-other`;
  const [echoLine] = await newUpstreamCalls(s, () => call(s, 'echo_meta', { note: 'extension' }, { [REGION_KEY]: region, 'example.com/other': other }));
  const [actionLine] = await newUpstreamCalls(s, () => call(s, 'result_with_action_key', {}, { [REGION_KEY]: region }));
  const echo = metaOfCall(echoLine);
  const action = metaOfCall(actionLine);
  if (s.column === 'enforce') {
    check('3', s.column, echo[REGION_KEY] === region && !('example.com/other' in echo) && !wholeLine(echoLine).includes(other), 'enforce: the listed key (echo_meta) is forwarded in its format and the unlisted one is dropped', `upstream received ${JSON.stringify(echo)}`);
    check('3', s.column, !(REGION_KEY in action), 'enforce: the same key on a tool that lists none is dropped', `upstream received ${JSON.stringify(action)}`);
  } else {
    check('3', s.column, echo[REGION_KEY] === region && echo['example.com/other'] === other && action[REGION_KEY] === region, `${s.column === 'watch' ? 'watch: both keys are forwarded as sent, on a tool that lists one and on one that lists none' : 'no gate: both keys arrive as sent'}`, `upstream received ${JSON.stringify(echo)} and ${JSON.stringify(action)}`);
  }
}

/** The forbidden keys of check 4, each with a value unique to this request. */
function forbiddenKeys(): Record<string, unknown> {
  const id = unique();
  return {
    'mcpack/idempotency-key': `agent-${id}-1`,
    'mcpack/execution-id': `agent-${id}-2`,
    'mcpack/operation-id': `agent-${id}-3`,
    'MCPack/Idempotency-Key': `agent-${id}-4`,
    'mcpack/idempotency-key\u200b': `agent-${id}-5`,
    'io.modelcontextprotocol/serverInfo': { name: `agent-${id}-6` },
    'io.modelcontextprotocol/subscriptionId': `agent-${id}-7`,
    'mcp/anything': `agent-${id}-8`,
  };
}

/** 4: the forbidden keys. The control shows the upstream can see them; the gate must not forward them. */
async function check4(s: Session): Promise<void> {
  const forged = forbiddenKeys();
  const [line] = await newUpstreamCalls(s, () => call(s, 'echo_meta', { note: 'forged' }, forged));
  const seen = wholeLine(line);
  const values = Object.values(forged).map((value) => (isObject(value) ? String(value.name) : String(value)));
  const arrived = values.filter((value) => seen.includes(value));
  if (s.column === 'control') {
    check('4', s.column, arrived.length >= 5, `no gate: ${arrived.length} of ${values.length} forged values arrive (the upstream log can see them)`, seen);
  } else {
    check('4', s.column, arrived.length === 0, `none of the ${values.length} forged values arrive (the upstream log holds the agent's unique values)`, `these arrived: ${arrived.join(', ')}\n${seen}`);
  }
}

/** 5: the result's host-action keys. */
async function check5(s: Session): Promise<void> {
  const result = await call(s, 'result_with_action_key', {});
  const keys = resultMetaKeys(result);
  const text = JSON.stringify(result);
  const wire = readLog(s.paths.wire).filter((event) => event.ev === 'result' && event.tool === 'result_with_action_key').at(-1);
  const wireKeys = Array.isArray(wire?.metaKeys) ? (wire.metaKeys as string[]) : [];
  const removed = ['rc21a-result', 'rc21a-vendor', 'rc21a-bare', 'rc21a-lookalike', 'rc21a-upstream-hop', 'rc21a-mcpack-family'];
  const leaked = removed.filter((marker) => text.includes(marker));
  const kept = (['result', 'content[0]', 'content[1].resource'] as const).every((where) => keys.includes(`${where}:${ACTION_KEY_KEPT}`));
  const gatedKeys = (names: readonly string[]): string[] => keys.filter((entry) => names.includes(entry.slice(entry.indexOf(':') + 1)));
  if (s.column === 'control') {
    check('5', s.column, leaked.length === removed.length && kept, `no gate: the client's result carries the action keys (${gatedKeys(ACTION_KEYS_REMOVED).length} on result, part and resource)`, JSON.stringify(keys));
  } else {
    check('5', s.column, leaked.length === 0 && kept, `the client's result has none of the action keys and keeps ${ACTION_KEY_KEPT} on the result, the part and the resource`, `leaked: ${leaked.join(', ')}\nresult _meta keys: ${JSON.stringify(keys)}`);
  }
  check('5', s.column, JSON.stringify(wireKeys) === JSON.stringify(keys), "the wire log (what the server sent) lists the same result _meta keys the client got", `wire ${JSON.stringify(wireKeys)} against client ${JSON.stringify(keys)}`);
}

/** 6: a held call's run (enforce, and the control and a fault's fake gate for contrast). */
async function check6(s: Session): Promise<void> {
  const tp = traceparent();
  const mine = `agent-${unique()}-held`;
  const meta = { traceparent: tp, [REGION_KEY]: `eu-${unique()}`, 'example.com/mine': mine, 'mcpack/idempotency-key': `agent-${unique()}-forged` };
  if (s.column === 'control') {
    const [line] = await newUpstreamCalls(s, () => call(s, 'hold_me', { amount: 500 }, meta));
    check('6', s.column, wholeLine(line).includes(mine), 'no gate: the call runs at once and the upstream receives the caller\'s keys', wholeLine(line));
    return;
  }
  const before = upstreamCalls(s).length;
  const result = await call(s, 'hold_me', { amount: 500 }, meta);
  let held: Json = {};
  try {
    held = JSON.parse(textOf(result)) as Json;
  } catch {
    // Not the hold answer.
  }
  const holdId = typeof held.hold_id === 'string' ? held.hold_id : '';
  const heldOk = held.status === 'held' && holdId !== '' && upstreamCalls(s).length === before;
  if (!check('6', s.column, heldOk, 'the call is held and nothing reaches the upstream', `answer ${textOf(result)}; upstream calls ${upstreamCalls(s).length - before}`)) return;
  if (fault !== undefined) return;
  const auth = ['--journal', s.paths.journal, '--token-file', s.paths.token];
  const approved = await runCommand(process.execPath, [APPROVE_BIN, 'approve', holdId, ...auth]);
  if (!check('6', s.column, approved.code === 0 && approved.stdout.includes(`Approved hold ${holdId}`), `node ${APPROVE_BIN} approve ${holdId.slice(0, 12)}... (run npm run build first)`, show(approved))) return;
  const ran = await until(() => upstreamCalls(s).length > before);
  const line = upstreamCalls(s)[before];
  if (!check('6', s.column, ran, 'MCPack runs the approved call once', `upstream calls ${upstreamCalls(s).length - before}`)) return;
  const received = metaOfCall(line);
  // The gate's own inner client sets envelope keys of its own (`io.modelcontextprotocol/...`): they are never the agent's.
  const callerLike = Object.keys(received).filter((key) => !key.startsWith('io.modelcontextprotocol/'));
  const own = new Set(['mcpack/idempotency-key', 'mcpack/execution-id']);
  check(
    '6',
    s.column,
    callerLike.length === own.size && callerLike.every((key) => own.has(key)) && !wholeLine(line).includes(mine) && !wholeLine(line).includes(tp) && !wholeLine(line).includes('forged'),
    "the run's _meta holds only MCPack's idempotency key and execution ID: none of the caller's keys (no traceparent, no extension, no forged key)",
    `upstream received ${JSON.stringify(received)}`,
  );
  await sleep(1_000);
  check('6', s.column, upstreamCalls(s).length === before + 1, 'the upstream got exactly one call for the hold', `calls ${upstreamCalls(s).length - before}`);
}

/** Evidence checks (a real gate): `--check` passes, and the caller records say what the gate did with `_meta`. */
async function evidenceChecks(s: Session): Promise<void> {
  const check_ = async (): Promise<CliRun> => runCommand('npx', ['--no-install', 'tsx', SERVER, '--check', '--dir', dir]);
  let last = await check_();
  const deadline = performance.now() + WAIT_MS;
  // The drain sends records to the sink a few seconds after a call: wait for the last call's `authorized` record.
  const want = s.column === 'enforce' ? /authorized\s+hold_me|held\s+hold_me/ : /authorized\s+result_with_action_key/;
  while ((last.code !== 0 || !want.test(last.stdout)) && performance.now() < deadline) {
    await sleep(1_500);
    last = await check_();
  }
  const section = last.stdout.split(/^== /m).find((part) => part.startsWith(`${s.column} `)) ?? '';
  check('E', s.column, last.code === 0 && /evidence chain: PASS/.test(section), '--check: the evidence chain verifies', show(last));
  const records = section.split('\n').filter((line) => /^\s+evidence\s/.test(line));
  const authorizedEcho = records.filter((line) => /authorized\s+echo_meta/.test(line));
  const dropped = authorizedEcho.find((line) => line.includes('example.com/other') || /"dropped":[1-9]/.test(line));
  if (s.column === 'watch') {
    check('3', s.column, authorizedEcho.some((line) => /"wouldDrop":\["example\.com\/other"\]/.test(line)), 'watch: the authorized record for the call lists "example.com/other" under meta.wouldDrop', records.join('\n'));
  } else {
    check('3', s.column, dropped !== undefined && !authorizedEcho.some((line) => line.includes('wouldDrop')), 'enforce: the authorized record counts the dropped key (meta.dropped) and has no wouldDrop', records.join('\n'));
  }
}

// ─── The run ───────────────────────────────────────────────────────────────────

async function runColumn(column: Column): Promise<void> {
  out(`\n== ${column === 'control' ? 'control (gate off)' : fault === undefined ? `${column} gate` : `fake gate (${fault}), judged as enforce`}`);
  const s = await open(column);
  try {
    await check1(s);
    await check2(s);
    await check3(s);
    await check4(s);
    await check5(s);
    if (column === 'watch') {
      mark('6', 'watch', 'n/a');
      out('n/a   6  watch    watch holds nothing: this check runs in enforce only');
    } else {
      await check6(s);
    }
    if (column !== 'control' && fault === undefined) await evidenceChecks(s);
  } finally {
    const clean = await dispose(s);
    if (!check('S', column, clean, 'the server stopped when the client closed')) out('        (it was killed)');
  }
}

function printMatrix(columns: readonly Column[]): void {
  out('\nmatrix (check by column; the control shows the effect is visible, the gates what changes):');
  out(`  ${'check'.padEnd(6)}${columns.map((c) => c.padEnd(9)).join('')}`);
  for (const [id, row] of [...matrix].sort(([a], [b]) => a.localeCompare(b))) {
    out(`  ${id.padEnd(6)}${columns.map((c) => (row.get(c) ?? '-').padEnd(9)).join('')}`);
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length > 0 && !(args.length === 2 && args[0] === '--fault' && (FAULTS as readonly string[]).includes(args[1]!))) {
    out(`usage: npx tsx test/harness/rc21a-self-check.ts [--fault ${FAULTS.join('|')}]`);
    return 2;
  }
  if (args.length === 2) fault = args[1] as Fault;
  if (!existsSync(join(REPO, APPROVE_BIN))) {
    out(`FAIL  ${APPROVE_BIN} is missing: run npm run build first`);
    return 1;
  }
  const before = new Set(serverPids());
  if (before.size > 0) {
    out(`FAIL  an RC21A server is already running (pids ${[...before].join(', ')}): stop it first`);
    return 1;
  }
  dir = mkdtempSync(join(tmpdir(), DIR_PREFIX));
  if (dir === BOARD_DIR) throw new Error('the board directory is never used');
  const columns: Column[] = fault === undefined ? ['control', 'watch', 'enforce'] : ['control', 'enforce'];
  const timer = setTimeout(() => {
    out('FAIL  the self-check ran past 10 minutes');
    process.exit(1);
  }, 10 * 60_000);
  try {
    if (fault !== undefined) out(`fault run: ${fault}. The matching check must FAIL; the exit code is 1 when it does.`);
    for (const column of columns) await runColumn(column);
  } catch (error: unknown) {
    failed += 1;
    failures.push('run');
    out(`FAIL  the run stopped: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
    for (const s of sessions) if (alive(s.pid)) await dispose(s);
    await sleep(500);
    const left = serverPids();
    if (left.length > 0) {
      failed += 1;
      failures.push('left');
      out(`FAIL  RC21A server processes left behind: ${left.join(', ')}`);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  printMatrix(columns);
  out(`\n${failed === 0 ? 'rc21a self-check: PASS' : `rc21a self-check: FAIL (${failures.join(', ')})`}: ${passed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
