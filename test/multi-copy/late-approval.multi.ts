/**
 * An approval whose start batch reaches the disk after its approver was told
 * `journal_unavailable` (21B, late approvals), with two copies in processes of
 * their own and the write lock or the disk really held up. The copy that made
 * the batch settles the run as never sent; nothing runs. The same in one
 * process, with every decision that can come in between:
 * `test/settlement.test.ts`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { CallHoldRecord } from '../../src/holds/hold-store.js';
import type { PlanRecord } from '../../src/plans/plan-store.js';
import { copyDeployment, startLockHelper } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

const procs: CopyProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const UNAVAILABLE = { ok: false, reason: 'journal_unavailable' };

/** Two copies, a pending hold for a refund, and a third process that can take the write lock. */
async function pendingHold() {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-l-'));
  roots.push(root);
  const d = copyDeployment(root, { tipCap: 1_000 });
  const [a, b] = await d.startMany(2);
  procs.push(a!, b!);
  const { plan_handle } = await a!.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 10 });
  const { text } = await a!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 200, plan_handle } });
  const holdId = /hold_[A-Za-z0-9_-]{20,}/.exec(text)![0];
  const lock = await startLockHelper(root);
  procs.push(lock);
  await lock.request('open', { dir: d.journalDir });
  return {
    a: a!,
    b: b!,
    approve: (by: CopyProcess) => by.request('approve', { holdId, as: 'fin1' }),
    holdLock: () => lock.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' }),
    freeLock: () => lock.request('release', { dir: d.journalDir, name: 'write' }),
    /** The hold, as `b` reads it from the journal. */
    hold: async () => (await b!.request<[string, CallHoldRecord][]>('scan', { prefix: 'hold/' })).map(([, value]) => value).find((r) => r.kind === 'call')!,
    status: async () => (await b!.request<{ status: string }>('hold', { holdId })).status,
    used: async () => (await b!.request<[string, PlanRecord][]>('scan', { prefix: 'plan/' })).map(([, value]) => value.used['refund']),
    refunds: () => d.effects('refund').length,
    records: async () =>
      (await b!.request<{ phase?: string; rulesFired?: string[]; holdId?: string | null }[]>('journal')).filter((r) => r.holdId === holdId && r.phase === 'completed').map((r) => r.rulesFired),
  };
}
type Held = Awaited<ReturnType<typeof pendingHold>>;

/** The hold ended as never sent: said once, nothing charged, nothing run, and a second approval changes nothing. */
async function neverSent(t: Held, asked: readonly CopyProcess[]): Promise<void> {
  await vi.waitFor(async () => expect(await t.status()).toBe('failed'), { timeout: 30_000, interval: 50 });
  expect((await t.hold()).executions).toMatchObject([{ outcome: 'failed', notSent: true }]);
  expect(await t.records()).toEqual([['hold.failed', 'call.not_sent', 'journal.durable_timeout']]);
  expect(await t.used()).toEqual([{ calls: 0, measure: 0 }]);
  for (const by of asked) expect(await t.approve(by)).toEqual({ ok: true, status: 'failed' });
  expect(t.refunds()).toBe(0);
}

it('another process holds the write lock past the durable wait', async () => {
  const t = await pendingHold();
  await t.holdLock();
  expect(await t.approve(t.a)).toEqual(UNAVAILABLE);
  expect(await t.status()).toBe('pending');
  await t.freeLock();
  await neverSent(t, [t.a, t.b]);
}, 120_000);

it("the disk holds up the approving copy's fsync past the durable wait", async () => {
  const t = await pendingHold();
  const reached = t.a.request('holdFsync');
  expect(await t.approve(t.a)).toEqual(UNAVAILABLE);
  await reached;
  await t.a.request('releaseFsync');
  await neverSent(t, [t.a, t.b]);
}, 120_000);

it('destroy() while the approval is still queued waits for it and settles it', async () => {
  const t = await pendingHold();
  await t.holdLock();
  expect(await t.approve(t.a)).toEqual(UNAVAILABLE);
  const destroyed = t.a.request<number>('destroy', { timeoutMs: 60_000 });
  // A closing copy decides nothing.
  expect(await t.approve(t.a)).toEqual(UNAVAILABLE);
  await t.freeLock();
  await destroyed;
  expect(await t.status()).toBe('failed');
  await neverSent(t, [t.b]);
}, 120_000);

it('the approving copy dies before it lands: the hold is still pending, and the other copy runs it once', async () => {
  const t = await pendingHold();
  await t.holdLock();
  expect(await t.approve(t.a)).toEqual(UNAVAILABLE);
  await t.a.kill();
  await t.freeLock();
  expect(await t.status()).toBe('pending');
  expect(await t.approve(t.b)).toEqual({ ok: true, status: 'executing' });
  await vi.waitFor(async () => expect(await t.status()).toBe('completed'), { timeout: 30_000, interval: 50 });
  expect(t.refunds()).toBe(1);
  expect(await t.used()).toEqual([{ calls: 1, measure: 200 }]);
}, 120_000);
