/**
 * A decision is answered only from what is on disk (QA of PR #52), with two
 * copies in processes of their own and the journal's write lock really held by
 * a third. A decision that this copy only has queued is never told, shown or
 * listed as made: if the copy dies, the hold is what the journal says, and
 * another approver may decide it the other way. In one process, with every
 * way a queued batch can end and 1,000 random orders:
 * `test/decision-on-disk.test.ts`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApproverClient } from '../../src/approver/client.js';
import { runApproveCli } from '../../src/approver/cli.js';
import { copyDeployment, startLockHelper } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

/** The token file is in memory, whatever the temporary directory is on (`mcpack-approve` asks on Linux). */
const inMemoryFile = (): number => 0x01021994;

const procs: CopyProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const UNAVAILABLE = { ok: false, reason: 'journal_unavailable' };
const WAITING = { view: 'pending', pending: true, dead: null, deadListed: false };
const DEAD = { view: 'uncertain', pending: false, dead: 'uncertain', deadListed: true };
const TIMEOUT = 120_000;
/**
 * The durable wait of every copy: one value, as the fingerprint covers it. The tests hold the write lock for as long
 * as they want `journal_unavailable`; any other answer waits for a real `fsync`, so a slow one has to fit.
 */
const DURABLE_WAIT = 5_000;

/** The hold ID in the answer to a call that must be held. */
function heldId({ text }: CallAnswer): string {
  const id = /hold_[A-Za-z0-9_-]{20,}/.exec(text)?.[0];
  if (id === undefined) throw new Error(`the call wasn't held; its answer: ${text}`);
  return id;
}

/** Two copies, a hold on a refund, and a third process that can take the write lock. */
async function heldRefund() {
  // Short, for the approver's socket path.
  const root = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'mcpack-dd-'));
  roots.push(root);
  const d = copyDeployment(root, { tipCap: 1_000, durableWaitTimeoutMs: DURABLE_WAIT, handlerTimeoutMs: 1_000, holdSweepMs: 200, compactionTimers: false, approverToken: true });
  const [a, b] = await d.startMany(2);
  procs.push(a!, b!);
  const { plan_handle } = await a!.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 10 });
  const holdId = heldId(await a!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 200, plan_handle } }));
  const lock = await startLockHelper(root);
  procs.push(lock);
  await lock.request('open', { dir: d.journalDir });
  return {
    d,
    root,
    holdId,
    a: a!,
    b: b!,
    decide: (by: CopyProcess, as: string, decision: 'approve' | 'deny') => by.request('approve', { holdId, as, decision }),
    act: (by: CopyProcess, as: string, action: string) => by.request('act', { holdId, as, action }),
    shown: (by: CopyProcess, as = 'fin1') => by.request('shown', { holdId, as }),
    holdLock: () => lock.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' }),
    freeLock: () => lock.request('release', { dir: d.journalDir, name: 'write' }),
    refunds: () => d.effects('refund').length,
  };
}
type Held = Awaited<ReturnType<typeof heldRefund>>;

/** The copy that has the decision queued dies, and the other copy's approver decides: that decision is the one there is. */
async function diesThenApproved(t: Held): Promise<void> {
  await t.a.kill();
  await t.freeLock();
  expect(await t.shown(t.b)).toEqual(WAITING);
  expect(await t.decide(t.b, 'fin3', 'approve')).toEqual({ ok: true, status: 'executing' });
  await vi.waitFor(async () => expect(await t.shown(t.b)).toMatchObject({ view: 'completed' }), { timeout: 30_000, interval: 50 });
  expect(t.refunds()).toBe(1);
}

it('a queued denial is not told as made: not to the approver who made it, nor by the approver API or its CLI', async () => {
  const t = await heldRefund();
  const socketPath = join(t.root, 'a.sock');
  await t.a.request('listen', { socketPath });
  await t.a.request('whenActive');
  const client = createApproverClient({ socketPath, token: readFileSync(t.d.tokenFile!, 'utf8').trim() });
  const { statementDigest } = (await client.getHold(t.holdId))!;
  const deny = () => client.decide(t.holdId, { decision: 'deny', statementDigest });
  await t.holdLock();
  expect(await deny()).toEqual(UNAVAILABLE);
  expect(await deny()).toEqual(UNAVAILABLE);
  expect(await client.getHold(t.holdId)).toMatchObject({ status: 'pending', statementDigest });
  expect((await client.listHolds({ status: 'pending' })).holds.map((h) => h.holdId)).toEqual([t.holdId]);
  expect((await client.listHolds({ status: 'denied' })).holds).toEqual([]);
  let said = '';
  const out = { write: (text: string) => (said += text) };
  const cli = (...argv: string[]) => runApproveCli([...argv, '--socket', socketPath, '--token-file', t.d.tokenFile!], { stdout: out, stderr: out, fileSystem: inMemoryFile });
  expect(await cli('deny', t.holdId, '--digest', statementDigest)).toBe(1);
  expect(said).not.toMatch(/denied|already/i);
  expect(await cli('show', t.holdId)).toBe(0);
  expect(said).toMatch(/pending/);
  await diesThenApproved(t);
}, TIMEOUT);

it.each([
  ['approve', 'approve'],
  ['approve', 'deny'],
  ['deny', 'approve'],
  ['deny', 'deny'],
] as const)("a queued '%s' and another approver's '%s': neither is told that the hold is decided", async (first, second) => {
  const t = await heldRefund();
  await t.holdLock();
  expect(await t.decide(t.a, 'fin1', first)).toEqual(UNAVAILABLE);
  expect(await Promise.all([t.decide(t.a, 'fin1', first), t.decide(t.a, 'fin2', second), t.shown(t.a)])).toEqual([UNAVAILABLE, UNAVAILABLE, WAITING]);
  await diesThenApproved(t);
}, TIMEOUT);

it('a queued decision that lands while its repeat waits: the repeat gets the status, and another approver already_decided', async () => {
  const t = await heldRefund();
  await t.holdLock();
  expect(await t.decide(t.a, 'fin1', 'deny')).toEqual(UNAVAILABLE);
  const asked = Promise.all([t.decide(t.a, 'fin1', 'deny'), t.decide(t.a, 'fin2', 'approve')]);
  await t.freeLock();
  expect(await asked).toEqual([
    { ok: true, status: 'denied' },
    { ok: false, reason: 'already_decided' },
  ]);
  for (const by of [t.a, t.b]) expect(await t.shown(by)).toEqual({ view: 'denied', pending: false, dead: null, deadListed: false });
  expect(t.refunds()).toBe(0);
}, TIMEOUT);

it.each(['settle_done', 'redispatch'] as const)("a dead letter's queued %s is not told as made, and another operator can still act", async (action) => {
  const t = await heldRefund();
  await t.a.request('arm', { point: 'hang' });
  expect(await t.decide(t.a, 'fin1', 'approve')).toEqual({ ok: true, status: 'executing' });
  await vi.waitFor(async () => expect(await t.shown(t.a)).toEqual(DEAD), { timeout: 30_000, interval: 50 });
  // Named as it is on disk: the copy's own record of the hold names the queued run once there is one.
  const [{ id: executionId }] = (await t.b.request<{ executions: [{ id: string }] }>('hold', { holdId: t.holdId })).executions;
  const act = (as: string, what: string) => t.a.request('act', { holdId: t.holdId, as, action: what, executionId });
  await t.holdLock();
  expect(await act('op1', action)).toEqual(UNAVAILABLE);
  expect(await Promise.all([act('op1', action), act('op2', 'settle_done'), t.shown(t.a)])).toEqual([UNAVAILABLE, UNAVAILABLE, DEAD]);
  await t.a.kill();
  await t.freeLock();
  expect(await t.shown(t.b)).toEqual(DEAD);
  expect(await t.act(t.b, 'op2', 'settle_done')).toEqual({ ok: true, status: 'completed' });
}, TIMEOUT);

/**
 * ADR-001 §4.4: a copy whose flush fails stops and keeps the write lock, whoever asked for the flush, so every copy
 * refuses until that one is stopped. It says so itself, once: the others only know that the disk is too slow.
 */
describe('a copy whose flush fails says that it is the one to stop', () => {
  /**
   * `failing` and `other`, and holds made by `other`. With `webhookUrl`, `failing` has the duties, but for the drain's: its
   * lock is a third process's, so that no flush of the drain comes before the webhook's.
   */
  const scene = async (webhookUrl?: string) => {
    const root = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'mcpack-ds-'));
    roots.push(root);
    const d = copyDeployment(root, {
      tipCap: 1_000, durableWaitTimeoutMs: DURABLE_WAIT, holdSweepMs: 60_000, compactionTimers: false, approverToken: true,
      ...(webhookUrl === undefined ? {} : { events: { subscribers: [], webhookUrl } }),
    });
    if (webhookUrl !== undefined) {
      const lock = await startLockHelper(root);
      procs.push(lock);
      await lock.request('open', { dir: d.journalDir });
      await lock.request('hold', { dir: d.journalDir, name: 'duty-drain', mode: 'exclusive' });
    }
    const start = async (): Promise<CopyProcess> => {
      const copy = await d.start();
      procs.push(copy);
      return copy;
    };
    const first = await start();
    const second = await start();
    const [failing, other] = webhookUrl === undefined ? [second, first] : [first, second];
    const { plan_handle } = await other.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 100 });
    let amount = 200;
    /** A new hold, in the last batch of the journal: the failing copy can't know that it is on disk. */
    const hold = async (): Promise<string> => heldId(await other.request<CallAnswer>('call', { tool: 'refund', args: { amount: (amount += 1), plan_handle } }));
    const tip = (by: CopyProcess) => by.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } });
    /** The failing copy named the cause and itself, once; every copy refuses until it is stopped, and then the other goes on. */
    const expectNamed = async (what: string): Promise<void> => {
      const line = `MCPack: ${what} failed (EIO: i/o error, fsync). This copy (writer ${failing.writer}, pid ${failing.pid}) stopped writing and keeps the write lock: every copy on this journal refuses gated calls until this one is stopped.`;
      await vi.waitFor(() => expect(failing.stderr).toContain(line), { timeout: 30_000, interval: 20 });
      for (const by of [failing, other]) expect(await tip(by)).toMatchObject({ isError: true, text: expect.stringMatching(/^Refused\./) as string });
      expect(failing.stderr.split('This copy (writer')).toHaveLength(2);
      expect(other.stderr).not.toContain('This copy (writer');
      await failing.kill();
      expect(await tip(other)).toMatchObject({ isError: false });
    };
    return { d, root, failing, other, hold, tip, expectNamed };
  };

  it.each(['a view', 'a list'] as const)('%s asked for it', async (what) => {
    const t = await scene();
    const socketPath = join(t.root, 'a.sock');
    await t.failing.request('listen', { socketPath });
    await t.failing.request('whenActive');
    const client = createApproverClient({ socketPath, token: readFileSync(t.d.tokenFile!, 'utf8').trim() });
    expect((await client.getHold(await t.hold()))?.status).toBe('pending');
    await t.failing.request('failFsync', { of: 'journal' });
    const holdId = await t.hold();
    const asked = what === 'a view' ? client.getHold(holdId) : client.listHolds({ status: 'pending' });
    await expect(asked).rejects.toMatchObject({ status: 503 });
    let said = '';
    const out = { write: (text: string) => (said += text) };
    expect(await runApproveCli([...(what === 'a view' ? ['show', holdId] : ['list']), '--socket', socketPath, '--token-file', t.d.tokenFile!], { stdout: out, stderr: out, fileSystem: inMemoryFile })).toBe(1);
    expect(said).toBe('mcpack-approve: the approver API answered HTTP 503 (unavailable). Try again later.\n');
    await t.expectNamed("the journal's flush");
  }, TIMEOUT);

  it("the webhook's poll asked for it, and the webhook hears nothing of the hold", async () => {
    const heard: string[] = [];
    const hook = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += String(chunk)));
      req.on('end', () => {
        heard.push(body);
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => hook.listen(0, '127.0.0.1', resolve));
    try {
      const t = await scene(`http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`);
      const { events, drain } = (await t.failing.request<{ duties: Record<string, { held: boolean }> }>('metricsAll')).duties;
      expect([events!.held, drain!.held]).toEqual([true, false]);
      const first = await t.hold();
      await vi.waitFor(() => expect(heard.join()).toContain(first), { timeout: 30_000, interval: 20 });
      // The failing copy still stores that the webhook has it. If that were its first failed flush, it would stop before
      // the next call is held, and that call would rightly be refused.
      const { seq } = (await t.other.request<{ kind: string; holdId?: string; seq: number }[]>('journal')).find((r) => r.kind === 'event' && r.holdId === first)!;
      await vi.waitFor(async () => {
        const stored = await t.other.request<[string, { seq: number }][]>('scan', { prefix: 'outbox-cursor/' });
        expect(stored.map(([, position]) => position.seq >= seq)).toEqual([true]);
      }, { timeout: 30_000, interval: 20 });
      await t.failing.request('failFsync', { of: 'journal' });
      const holdId = await t.hold();
      await t.expectNamed("the journal's flush");
      expect(heard.join()).not.toContain(holdId);
    } finally {
      hook.close();
    }
  }, TIMEOUT);

  it("its first write after another copy's compaction asked for the flush of the folder", async () => {
    const t = await scene();
    expect(await t.other.request('compact')).toMatchObject({ done: true });
    await t.failing.request('failFsync', { of: 'folder' });
    expect(await t.tip(t.failing)).toMatchObject({ isError: true });
    await t.expectNamed("the flush of the journal's folder");
  }, TIMEOUT);
});
