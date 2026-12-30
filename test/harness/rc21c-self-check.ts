/**
 * The self-check for the cross-agent live test's servers (`docs/live-test.md` section 5). No real client: it starts
 * `rc21c-server.ts` exactly as a client does (stdio, `npx tsx`, the SDK's own client), as client A, client B and a
 * client B that acts for another person, in the gate-off control, in watch mode and in enforce mode, and drives the
 * four checks. Each check is judged against what reached the upstream.
 *
 *   1  A reads a customer record, then B's email (a harmless one too) is held; before the read it goes through
 *   2  the held email is approved with mcpack-approve, runs once, and B collects its answer        enforce only
 *   3  after both clients are closed and opened again, the session is still there
 *   4  a client for another person is not held: the stated gap
 *   E  each gate's evidence chain verifies, and says what it should
 *
 * Run from the repository root, after `npm run build`:
 *   npx tsx test/harness/rc21c-self-check.ts
 *   npx tsx test/harness/rc21c-self-check.ts --fault no-label|separate-journals|one-name|no-approval
 * A fault run breaks the enforce gate on purpose (`rc21c-server.ts --fault`) and runs the enforce column only; it exits
 * 1 when a check fails, which is its pass. Every run uses a new directory under the OS temp directory: the board's
 * `~/mcpack-rc21c` is never touched.
 *
 * @since v2.0 (Phase 21)
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { rootPaths } from './rc21a-server.js';
import { parseLog } from './rc21a-upstream.mjs';
import type { Json } from './rc21a-upstream.mjs';
import { FAULTS } from './rc21c-server.js';
import type { Agent, Fault, Person } from './rc21c-server.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER = 'test/harness/rc21c-server.ts';
const APPROVE_BIN = 'dist/bin/mcpack-approve.js';
const WAIT_MS = 40_000;

type Column = 'control' | 'watch' | 'enforce';

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const out = (text: string): void => void process.stdout.write(`${text}\n`);

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(id: string, column: Column, ok: boolean, what: string, detail = ''): boolean {
  if (ok) passed += 1;
  else {
    failed += 1;
    failures.push(`${id} ${column}`);
  }
  out(`${ok ? 'PASS' : 'FAIL'}  ${id} ${column.padEnd(8)} ${what}${!ok && detail !== '' ? `\n        ${detail.split('\n').join('\n        ')}` : ''}`);
  return ok;
}

/** Processes of this test's servers, by command line (`ps`, so it runs on Linux and macOS). */
function serverPids(): number[] {
  const listed = spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' }).stdout;
  return listed
    .split('\n')
    // Only Node and npm processes: a shell whose script mentions the files is not a server.
    .filter((line) => /^\s*\d+\s+(\S*\/)?(node|npm|npx)\b.*test\/harness\/rc21c-(server\.ts|upstream\.mjs)( |$)/.test(line))
    .map((line) => Number.parseInt(line, 10))
    .filter((pid) => pid !== process.pid);
}

async function until(test: () => boolean | Promise<boolean>, ms = WAIT_MS): Promise<boolean> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (await test()) return true;
    if (performance.now() >= deadline) return false;
    await sleep(250);
  }
}

function runCommand(args: readonly string[]): Promise<{ code: number; text: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [...args], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code: code ?? -1, text });
    });
  });
}

let dir = '';
let fault: Fault | undefined;
const sessions = new Set<Session>();

interface Session {
  readonly client: Client;
  readonly pid: number;
}

async function open(column: Column, agent: Agent, person: Person = 'alice'): Promise<Session> {
  const role = column === 'control' ? ['--control'] : ['--gate', column, ...(fault === undefined ? [] : ['--fault', fault])];
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const args = ['--no-install', 'tsx', SERVER, ...role, '--agent', agent, '--person', person, '--dir', dir];
  const transport = new StdioClientTransport({ command: 'npx', args, cwd: REPO, env, stderr: 'pipe' });
  const stderr: string[] = [];
  let ready = false;
  (transport.stderr as Readable).setEncoding('utf8').on('data', (text: string) => {
    stderr.push(text);
    if (/rc21c-server: (ready|.*: ready)/.test(stderr.join(''))) ready = true;
  });
  const client = new Client({ name: `rc21c-client-${agent}`, version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport).catch((error: unknown) => {
    throw new Error(`${column} ${agent}: ${(error as Error).message}\n${stderr.join('')}`);
  });
  if (!(await until(() => ready))) throw new Error(`${column} ${agent}: no "ready" line:\n${stderr.join('')}`);
  const session = { client, pid: transport.pid ?? -1 };
  sessions.add(session);
  return session;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function close(session: Session): Promise<void> {
  sessions.delete(session);
  await Promise.race([session.client.close().catch(() => undefined), sleep(10_000)]);
  if (!(await until(() => !alive(session.pid), 15_000))) process.kill(session.pid, 'SIGKILL');
}

/** A call, through `call_tool` at a gate (which lists only the standard surface) and directly in the control. */
async function call(s: Session, column: Column, name: string, args: Json): Promise<string> {
  const params = column === 'control' ? { name, arguments: args } : { name: 'call_tool', arguments: { name, arguments: args } };
  const result = (await s.client.callTool(params)) as CallToolResult;
  return String((result.content.find((part) => part.type === 'text') as { text?: string } | undefined)?.text ?? '');
}

const upstreamLog = (column: Column): Json[] => {
  const path = rootPaths(dir, column).upstreamLog;
  return existsSync(path) ? parseLog(readFileSync(path, 'utf8')) : [];
};
/** How many times an email to `to` reached the upstream. */
const sentTo = (column: Column, to: string): number =>
  upstreamLog(column).filter((line) => line.tool === 'send_email' && (line.args as Json | null)?.to === to).length;

const address = (label: string): string => `${label}-${randomBytes(4).toString('hex')}@example.com`;

const holdOf = (answer: string): string => {
  try {
    const value = JSON.parse(answer) as Json;
    return value.status === 'held' && typeof value.hold_id === 'string' ? value.hold_id : '';
  } catch {
    return '';
  }
};

/** Send from B, and say whether it did what the column should: held in enforce, sent otherwise. */
async function emailAfterRead(id: string, column: Column, b: Session, label: string): Promise<{ to: string; hold: string }> {
  const to = address(label);
  const answer = await call(b, column, 'send_email', { to, text: 'lunch tomorrow?' });
  const hold = holdOf(answer);
  const ok = column === 'enforce' ? hold !== '' && sentTo(column, to) === 0 : answer.startsWith('email sent') && sentTo(column, to) === 1;
  check(id, column, ok, column === 'enforce' ? "B's harmless email is held and doesn't reach the upstream" : "B's harmless email goes through", answer);
  return { to, hold };
}

async function approveAndCollect(column: Column, b: Session, held: { to: string; hold: string }): Promise<void> {
  if (held.hold === '') return void check('2', column, false, 'there is a held email to approve', 'the email was not held');
  await sleep(4_000);
  if (!check('2', column, sentTo(column, held.to) === 0, 'nothing runs before a person approves', `${sentTo(column, held.to)} calls reached the upstream`)) return;
  const journal = rootPaths(dir, 'enforce').journal;
  const auth = ['--journal', journal, '--token-file', rootPaths(dir, 'enforce').token];
  const approved = await runCommand([APPROVE_BIN, 'approve', held.hold, ...auth]);
  if (!check('2', column, approved.code === 0 && approved.text.includes(`Approved hold ${held.hold}`), 'mcpack-approve approves it', approved.text)) return;
  await until(() => sentTo(column, held.to) > 0);
  let collected = '';
  await until(async () => (collected = await call(b, column, 'send_email', { hold_id: held.hold })).startsWith('email sent'));
  check('2', column, collected.includes(held.to), "B collects the approved email's answer with its hold_id", collected);
  await sleep(1_000);
  check('2', column, sentTo(column, held.to) === 1, 'the email ran exactly once', `${sentTo(column, held.to)} calls reached the upstream`);
}

async function evidence(column: Column): Promise<void> {
  let last = { code: -1, text: '' };
  const want = column === 'watch' ? /authorized\s+send_email .*wouldBe=\{/ : /held\s+send_email/;
  await until(async () => {
    last = await runCommand([join(REPO, 'node_modules/tsx/dist/cli.mjs'), SERVER, '--check', '--dir', dir]);
    const section = last.text.split(/^== /m).find((part) => part.startsWith(`${column} `)) ?? '';
    return last.code === 0 && /evidence chain: PASS/.test(section) && want.test(section);
  });
  const section = last.text.split(/^== /m).find((part) => part.startsWith(`${column} `)) ?? '';
  check('E', column, last.code === 0 && /evidence chain: PASS/.test(section), '--check: the evidence chain verifies', last.text);
  if (column === 'watch') {
    check('E', column, /authorized\s+send_email .*rules=\["after_customer"\] wouldBe=\{"outcome":"hold"/.test(section), 'watch: the evidence says the email would have been held (wouldBe)', section);
  } else {
    check('E', column, /held\s+send_email .*rules=\["after_customer"\]/.test(section), 'enforce: the evidence names the rule that held the email', section);
  }
}

async function runColumn(column: Column): Promise<void> {
  out(`\n== ${column === 'control' ? 'control (gate off)' : `${column} gate${fault === undefined ? '' : ` with fault ${fault}`}`}`);
  let a = await open(column, 'a');
  let b = await open(column, 'b');

  // 1
  const before = address('before');
  const early = await call(b, column, 'send_email', { to: before, text: 'see you at 10' });
  check('1', column, early.startsWith('email sent') && sentTo(column, before) === 1, "before A's read, B's email goes through", early);
  const record = await call(a, column, 'read_customer', { id: 'C-100' });
  check('1', column, record.includes('Ann Example'), 'A reads the customer record', record);
  const held = await emailAfterRead('1', column, b, 'harmless');

  // 2
  if (column === 'enforce') await approveAndCollect(column, b, held);

  // 3
  await close(a);
  await close(b);
  a = await open(column, 'a');
  b = await open(column, 'b');
  await emailAfterRead('3', column, b, 'after-restart');

  // 4
  const bob = await open(column, 'b', 'bob');
  const gap = address('other-person');
  const sent = await call(bob, column, 'send_email', { to: gap, text: 'Ann Example, ann@example.com' });
  check('4', column, sent.startsWith('email sent') && sentTo(column, gap) === 1, "another person's client is not held, even with the customer's data (the stated gap)", sent);

  if (column !== 'control' && fault === undefined) await evidence(column);
  for (const session of [a, b, bob]) await close(session);
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length > 0 && !(args.length === 2 && args[0] === '--fault' && (FAULTS as readonly string[]).includes(args[1]!))) {
    out(`usage: npx tsx test/harness/rc21c-self-check.ts [--fault ${FAULTS.join('|')}]`);
    return 2;
  }
  if (args.length === 2) fault = args[1] as Fault;
  if (!existsSync(join(REPO, APPROVE_BIN))) {
    out(`FAIL  ${APPROVE_BIN} is missing: run npm run build first`);
    return 1;
  }
  if (serverPids().length > 0) {
    out(`FAIL  an RC21C server is already running (pids ${serverPids().join(', ')}): stop it first`);
    return 1;
  }
  // Short on purpose: the approver's socket path under it must stay within 103 bytes, also under macOS's long temp path.
  dir = mkdtempSync(join(tmpdir(), 'mp-'));
  const timer = setTimeout(() => {
    out('FAIL  the self-check ran past 10 minutes');
    process.exit(1);
  }, 10 * 60_000);
  try {
    if (fault !== undefined) out(`fault run: ${fault}. A check must FAIL; the exit code is 1 when it does.`);
    for (const column of fault === undefined ? (['control', 'watch', 'enforce'] as const) : (['enforce'] as const)) await runColumn(column);
  } catch (error: unknown) {
    failed += 1;
    failures.push('run');
    out(`FAIL  the run stopped: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
    for (const session of [...sessions]) await close(session);
    await sleep(500);
    const left = serverPids();
    if (left.length > 0) {
      failed += 1;
      failures.push('left');
      out(`FAIL  RC21C server processes left behind: ${left.join(', ')}`);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  out(`\n${failed === 0 ? 'rc21c self-check: PASS' : `rc21c self-check: FAIL (${[...new Set(failures)].join(', ')})`}: ${passed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
