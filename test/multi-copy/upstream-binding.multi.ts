/**
 * Approvals bound to the tool server, across real copies (21B contracts draft §5.5, PR 4a: HU-R2's crash, HU-R3). The
 * copies are proxy-style, their upstream's account a variable's value. Runs through `npm run test:multi`; its children run
 * `dist/` (build first). Every wait is on an outcome, never on an interval.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lowerGenerationRefusal } from '../../src/journal/file-store.js';
import { SUPERSEDED_EXIT_CODE } from '../../src/serve.js';
import { copyDeployment, journalVerify, stopOutsideWriteLock } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess, CopyTweak, StartOptions } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];
afterEach(async () => {
  for (const proc of procs.splice(0)) {
    proc.signal('SIGCONT');
    await proc.kill().catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function deployment(): CopyDeployment {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-bind-'));
  roots.push(root);
  // A superseded copy's drain ends the process too (75): a second later, so a refused start's own text is always read.
  return copyDeployment(root, { handlerTimeoutMs: 600_000, compactionTimers: false, exitDelayMs: 1_000 });
}
async function start(d: CopyDeployment, options: StartOptions): Promise<CopyProcess> {
  const proc = await d.start(options);
  procs.push(proc);
  return proc;
}
const account = (name: string, pass?: CopyTweak['pass']): CopyTweak => ({ forwardedEnv: { PATH: '/usr/bin', ACCOUNT: name }, ...(pass === undefined ? {} : { pass }) });

type Row = { readonly kind: string; readonly phase?: string; readonly rulesFired?: readonly string[]; readonly holdId?: string | null; readonly planId?: string | null; readonly type?: string };
type Entry = readonly [string, { readonly status: string; readonly binding?: string }];
const ended = async (proc: CopyProcess): Promise<Row[]> => (await proc.request<Row[]>('journal')).filter((r) => r.rulesFired?.[0]?.endsWith('.upstream_changed') === true);
/** Every hold and plan somebody could still approve or use. */
const live = async (proc: CopyProcess): Promise<Entry[]> =>
  [...(await proc.request<Entry[]>('scan', { prefix: 'hold/' })), ...(await proc.request<Entry[]>('scan', { prefix: 'plan/' })).map(([k, v]) => [`p:${k}`, v] as const)].filter(([k, v]) => v.status === 'pending' || (k.startsWith('p:') && v.status === 'approved'));

/** An approved plan, two calls held under it, and a plan hold with its plan: five items. */
async function made(proc: CopyProcess): Promise<{ calls: [string, string]; planHold: string }> {
  const plan = await proc.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 5 });
  const hold = async (amount: number): Promise<string> =>
    (JSON.parse((await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount, plan_handle: plan.plan_handle } })).text) as { hold_id: string }).hold_id;
  const calls: [string, string] = [await hold(150), await hold(160)];
  return { calls, planHold: (await proc.request<{ hold_id: string }>('declare', { tool: 'refund', calls: 200_000 })).hold_id };
}

describe('HU-R3: copies of two generations with different tool servers', () => {
  it('the old copy\'s run settles on the old route; its decision queued while the new generation starts is journal_unavailable; nothing of the old binding is left', async () => {
    const d = deployment();
    const old = await start(d, { generation: 1, tweak: account('a') });
    const { calls, planHold } = await made(old);
    await old.request('arm', { point: 'late' });
    expect(await old.request('approve', { holdId: calls[0], as: 'fin1' })).toEqual({ ok: true, status: 'executing' });
    await vi.waitFor(() => expect(d.upstream().filter((l) => l.kind === 'seen')).toHaveLength(1), { timeout: 20_000 });
    await stopOutsideWriteLock(old, d);
    // In the old copy's input while the new generation starts; it answers once resumed.
    const decision = old.request('approve', { holdId: calls[1], as: 'fin1' });
    const next = await start(d, { generation: 2, tweak: account('b') });
    old.signal('SIGCONT');
    expect(await decision).toEqual({ ok: false, reason: 'journal_unavailable' });
    expect(await old.request('release')).toBe(true);
    expect((await old.exited).code).toBe(SUPERSEDED_EXIT_CODE);

    expect(await next.request('hold', { holdId: calls[0] })).toMatchObject({ status: 'completed' });
    expect(d.effects('refund')).toEqual([expect.objectContaining({ pid: old.pid, holdId: calls[0] })]);
    expect(await live(next)).toEqual([]);
    const rows = await ended(next);
    expect(rows.map((r) => [r.phase, r.rulesFired, r.holdId]).sort()).toEqual([['expired', ['hold.upstream_changed'], calls[1]], ['expired', ['plan.upstream_changed'], planHold], ['plan', ['plan.upstream_changed'], null], ['plan', ['plan.upstream_changed'], null]].sort());
    expect(await next.request('approve', { holdId: calls[1], as: 'fin1' })).toEqual({ ok: false, reason: 'already_decided' });
    expect(d.effects('refund')).toHaveLength(1);
  }, 90_000);

  it('two copies of the new generation starting at once end each item once', async () => {
    const d = deployment();
    const old = await start(d, { generation: 1, tweak: account('a') });
    await made(old);
    await old.close();
    const both = await d.startMany(2, { generation: 2, tweak: account('b') });
    procs.push(...both);
    const rows = await ended(both[0]!);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => r.holdId ?? r.planId)).size).toBe(5);
    expect(await live(both[1]!)).toEqual([]);
  }, 90_000);

  it('a slow copy that sees a still newer generation during its pass ends nothing more and refuses its start: what that generation kept stays usable', async () => {
    const d = deployment();
    const old = await start(d, { generation: 1, tweak: account('a') });
    const { calls } = await made(old);
    await old.close();
    const slow = expect(d.start({ generation: 2, tweak: account('b', { holdAfter: 1 }) })).rejects.toThrow(lowerGenerationRefusal(2, 3));
    await vi.waitFor(() => expect(existsSync(join(d.root, 'paused'))).toBe(true), { timeout: 20_000 });
    // Generation 3 goes back to the first account: it keeps the four items the slow copy hasn't ended.
    const newest = await start(d, { generation: 3, tweak: account('a') });
    expect(await live(newest)).toHaveLength(4);
    writeFileSync(join(d.root, 'go'), '');
    await slow;
    expect(await ended(newest)).toHaveLength(1);
    expect(await live(newest)).toHaveLength(4);
    // At least one of the two calls is still waiting (the one item ended is the first in key order), and it runs.
    const rows = await ended(newest);
    const waiting = calls.find((holdId) => holdId !== rows[0]!.holdId)!;
    expect(await newest.request('approve', { holdId: waiting, as: 'fin1' })).toEqual({ ok: true, status: 'executing' });
    await vi.waitFor(() => expect(d.effects('refund').map((l) => l.holdId)).toEqual([waiting]), { timeout: 20_000 });
  }, 90_000);
});

describe('GW-B6: real copies of a gate with two tool servers, `up` (refund) and `mail` (pay)', () => {
  const servers = (up: string, mail: string): CopyTweak => ({ ...account(up), mailEnv: { PATH: '/usr/bin', ACCOUNT: mail } });

  it("another account for one: two copies that start at once end what names it once, a call under a mixed plan with it, and the other's approval still runs", async () => {
    const d = deployment();
    const old = await start(d, { generation: 1, tweak: servers('a', 'a') });
    const plans = [await old.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 5 }), await old.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 5, also: ['pay'] })];
    const [kept, mixed] = await Promise.all(plans.map(async ({ plan_handle }) => (JSON.parse((await old.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150, plan_handle } })).text) as { hold_id: string }).hold_id));
    // One configuration for both copies of a generation, each server's account included.
    await expect(d.start({ generation: 1, tweak: servers('a', 'b') })).rejects.toThrow(/another configuration already runs as generation 1/);
    await old.close();

    const both = await d.startMany(2, { generation: 2, tweak: servers('a', 'b') });
    procs.push(...both);
    const rows = await ended(both[0]!);
    expect(rows.map((r) => [r.phase, r.rulesFired, r.holdId]).sort()).toEqual([['expired', ['hold.upstream_changed'], mixed], ['plan', ['plan.upstream_changed'], null]]);
    expect((await live(both[1]!)).map(([, item]) => item.status).sort()).toEqual(['approved', 'pending']);
    expect(await both[0]!.request('approve', { holdId: mixed, as: 'fin1' })).toEqual({ ok: false, reason: 'already_decided' });
    expect(await both[1]!.request('approve', { holdId: kept, as: 'fin1' })).toEqual({ ok: true, status: 'executing' });
    await vi.waitFor(() => expect(d.effects('refund').map((l) => l.holdId)).toEqual([kept]), { timeout: 20_000 });
  }, 90_000);
});

describe('HU-R2: a crash between two items', () => {
  it('kill -9 as the third batch is written: two items ended with their records, and the next start ends the other three once', async () => {
    const d = deployment();
    const old = await start(d, { generation: 1, tweak: account('a') });
    await made(old);
    await old.close();
    await expect(d.start({ generation: 2, tweak: account('b', { killAt: 3 }) })).rejects.toThrow(/exited before it was ready/);
    expect((await journalVerify(d.journalDir)).json).toMatchObject({ damage: null });
    const next = await start(d, { generation: 2, tweak: account('b') });
    expect(next.stderr).toMatch(/ended 1 (call|plan) hold, 2 plans: /);
    const rows = await ended(next);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => r.holdId ?? r.planId)).size).toBe(5);
    expect(await live(next)).toEqual([]);
  }, 90_000);
});
