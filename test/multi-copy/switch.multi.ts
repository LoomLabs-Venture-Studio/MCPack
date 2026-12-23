/**
 * The startup content-key switch over the file store's real OS locks (21A-fix1; ADR-001 §7 T-M5's switch form, §4.7
 * item 10; ADR-004 decision 9; plan 19-15; red team RT-17). Phase 19 tested the switch in process only, over an
 * injected lock table, which has no write-lock hand-over; over the real locks a served copy started with a new content
 * key died with "the write lock was already handed over" (the 21A-16b summary, section 5): the store the switch reopens
 * handed the write lock file to a second worker thread.
 *
 * - **One copy restarted with a new content key** (c1 to c2, c1 retired; keys are in the fingerprint, so a higher
 *   generation): it switches alone, closes what the switch closes (a pending call hold closed and its sealed request
 *   deleted, a pending plan hold expired, a running call a dead letter with its `uncertain` record, `hold.switch`, and
 *   its `hold.uncertain` event, the plans closed), runs nothing, serves, and `mcpack journal verify` is clean, with the
 *   switch in the setting history and the checkpoints file agreeing; a copy started afterwards with the old key is
 *   refused (a retired key ID is never active again).
 * - **A copy needing the switch while another copy runs** is refused (it needs every other copy stopped), and the
 *   running copy goes on, under the old key; once it stops, the switch runs.
 * - **Two copies needing the switch at once** both start: one switches, the other reads the new setting on a busy
 *   retry and starts normally; neither stops writing.
 *
 * Runs through `npm run test:multi`; its children run `dist/` (build first). Every wait is on an outcome; no test times
 * an interval with the wall clock.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECKPOINTS_FILE } from '../../src/evidence/file-sink.js';
import { SWITCH_NEEDS_ALONE } from '../../src/journal/file-store.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { readJournalSetting } from '../../src/journal/switch.js';
import { copyDeployment, journalVerify } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess, StartOptions } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-sw-'));
  roots.push(dir);
  return dir;
}

async function start(d: CopyDeployment, options: StartOptions = {}): Promise<CopyProcess> {
  const proc = await d.start(options);
  procs.push(proc);
  return proc;
}

/** A copy with c2 active and c1 retired, at `generation` (default 2). */
const SWITCHED = (generation = 2): StartOptions => ({ generation, tweak: { contentKey: 'c2' } });

type Entry = readonly [string, Record<string, unknown>];
type Row = { readonly kind: string; readonly seq: number; readonly phase?: string; readonly rulesFired?: readonly string[]; readonly holdId?: string | null; readonly type?: string };
type Switched = { readonly from: { readonly contentKeyId: string }; readonly to: { readonly contentKeyId: string }; readonly closed: number; readonly unrecorded?: number; readonly legacyUnrecorded?: number } | null;

const valueAt = async (proc: CopyProcess, prefix: string, key: string): Promise<Record<string, unknown> | undefined> =>
  (await proc.request<Entry[]>('scan', { prefix })).find(([k]) => k === key)?.[1];

async function held(proc: CopyProcess, handle: string, amount: number): Promise<string> {
  const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount, plan_handle: handle } });
  const reply = JSON.parse(answer.text) as { status?: string; hold_id?: string };
  expect(reply.status).toBe('held');
  return reply.hold_id!;
}

/** A gated call and a call under a new plan answer: the copy serves. */
async function serves(proc: CopyProcess): Promise<void> {
  expect(await proc.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).toEqual({ isError: false, text: 'done tip' });
  const plan = await proc.request<{ status: string; plan_handle: string }>('declare', { tool: 'pay', calls: 2 });
  expect(plan.status).toBe('approved');
  expect(await proc.request<CallAnswer>('call', { tool: 'pay', args: { amount: 5, plan_handle: plan.plan_handle } })).toEqual({ isError: false, text: 'done pay' });
}

describe('21A-fix1: the startup content-key switch over real OS locks (T-M5, switch form)', () => {
  it('T-M5: a copy restarted with a new content key switches alone: what the switch closes is closed, a running call is a dead letter with its record, nothing runs, it serves, the journal verifies; a copy with the old key is refused afterwards', async () => {
    const d = copyDeployment(root(), { handlerTimeoutMs: 600_000, compactionTimers: false });
    const old = await start(d);
    const declared = await old.request<{ status: string; plan_handle: string }>('declare', { tool: 'refund', calls: 5 });
    expect(declared.status).toBe('approved');
    const pending = await held(old, declared.plan_handle, 150);
    const running = await held(old, declared.plan_handle, 160);
    const planHeld = await old.request<{ status: string; hold_id: string }>('declare', { tool: 'refund', calls: 200_000 });
    expect(planHeld.status).toBe('held');
    await old.request('arm', { point: 'hang' });
    expect(await old.request('approve', { holdId: running, as: 'fin1' })).toMatchObject({ ok: true, status: 'executing' });
    const keys: Record<string, string> = {};
    for (const id of [pending, running, planHeld.hold_id]) keys[id] = await old.request<string>('holdKey', { holdId: id });
    // The copy running the call dies with it.
    await old.kill();
    const effectsBefore = d.upstream().length;

    const b = await start(d, SWITCHED());
    expect(await b.request<Switched>('switched')).toMatchObject({ from: { contentKeyId: 'c1' }, to: { contentKeyId: 'c2' }, closed: 5, unrecorded: 0, legacyUnrecorded: 0 });
    // Closed as the switch says (docs/journal.md, "Switching keys or the hash method", step 2).
    expect(await valueAt(b, 'hold/', keys[pending]!)).toMatchObject({ status: 'closed' });
    expect(await valueAt(b, 'hold-request/', `hold-request/${keys[pending]!.slice('hold/'.length)}`)).toBeUndefined();
    expect(await valueAt(b, 'hold/', keys[planHeld.hold_id]!)).toMatchObject({ kind: 'plan', status: 'expired' });
    expect(await valueAt(b, 'hold/', keys[running]!)).toMatchObject({ status: 'uncertain' });
    const plans = await b.request<Entry[]>('scan', { prefix: 'plan/' });
    expect(plans.map(([, p]) => p['status'])).toEqual(['closed', 'closed']);
    const rows = await b.request<Row[]>('journal');
    expect(rows.filter((r) => r.kind === 'evidence' && r.holdId === running && r.phase === 'uncertain')).toEqual([
      expect.objectContaining({ rulesFired: ['hold.uncertain', 'hold.switch'] }),
    ]);
    expect(rows.filter((r) => r.kind === 'event' && r.holdId === running).map((r) => r.type)).toContain('hold.uncertain');
    // Nothing ran: the upstream saw only the call that was going when its copy died.
    expect(d.upstream()).toHaveLength(effectsBefore);
    await serves(b);
    expect(await b.request('journalHead')).toMatchObject({ state: 'ok' });
    await b.close();

    // `mcpack journal verify` is clean: the switch is in the setting history, and the checkpoints file agrees.
    const checkpoints = join(d.journalDir, 'evidence', CHECKPOINTS_FILE);
    expect(existsSync(checkpoints)).toBe(true);
    const verified = await journalVerify(d.journalDir, checkpoints);
    expect([verified.code, verified.stderr]).toEqual([0, '']);
    expect(verified.json).toMatchObject({ damage: null, tail: null, checkpoints: { divergence: null } });
    expect((verified.json['settings'] as { contentKeyId: string; reason: string }[]).map((s) => [s.contentKeyId, s.reason])).toEqual([
      ['c1', 'first'],
      ['c2', 'switch'],
    ]);

    // A copy with the old key (a newer generation, so the generation check passes) is refused, and writes nothing.
    const bytes = readFileSync(d.journalPath);
    await expect(start(d, { generation: 3 })).rejects.toThrow(/active content key "c1" was retired by an earlier switch/);
    expect(readFileSync(d.journalPath)).toEqual(bytes);
  }, 120_000);

  it('T-M5: a copy needing the switch while another copy runs is refused and the running copy goes on under the old key; once it stops, the switch runs', async () => {
    const d = copyDeployment(root(), { compactionTimers: false, switchWaitMs: 300 });
    const a = await start(d);
    expect(await a.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).toEqual({ isError: false, text: 'done tip' });
    await expect(start(d, SWITCHED())).rejects.toThrow(SWITCH_NEEDS_ALONE);
    expect(await a.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).toEqual({ isError: false, text: 'done tip' });
    expect((await readJournalSetting(d.journalPath, createFileOps()))?.contentKeyId).toBe('c1');
    expect(await a.request('journalHead')).toMatchObject({ state: 'ok' });
    await a.close();
    const b = await start(d, SWITCHED());
    expect(await b.request<Switched>('switched')).toMatchObject({ to: { contentKeyId: 'c2' } });
    await serves(b);
    await b.close();
    expect((await journalVerify(d.journalDir)).json).toMatchObject({ damage: null });
  }, 120_000);

  it('T-M5: two copies needing the switch at once both start: one switches, the other reads the new setting on a busy retry and starts normally; neither stops writing', async () => {
    const d = copyDeployment(root(), { compactionTimers: false });
    const a = await start(d);
    expect(await a.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).toEqual({ isError: false, text: 'done tip' });
    await a.close();
    const [b, c] = await d.startMany(2, SWITCHED());
    procs.push(b!, c!);
    const reports = [await b!.request<Switched>('switched'), await c!.request<Switched>('switched')];
    expect(reports.filter((r) => r !== null)).toEqual([expect.objectContaining({ to: expect.objectContaining({ contentKeyId: 'c2' }) })]);
    for (const copy of [b!, c!]) await serves(copy);
    for (const copy of [b!, c!]) expect(await copy.request('journalHead')).toMatchObject({ state: 'ok' });
    await b!.close();
    await c!.close();
    const verified = await journalVerify(d.journalDir);
    expect(verified.json).toMatchObject({ damage: null });
    expect((verified.json['settings'] as { contentKeyId: string }[]).map((s) => s.contentKeyId)).toEqual(['c1', 'c2']);
  }, 120_000);

  it('21A-18: after the switch the person\'s carried admission record is read, not written; a copy compacts over the real locks, another starts over the snapshot, and the journal verifies', async () => {
    const d = copyDeployment(root(), { compactionTimers: false });
    const old = await start(d);
    expect((await old.request<{ status: string }>('declare', { tool: 'pay', calls: 2 })).status).toBe('approved');
    await old.close();
    const b = await start(d, SWITCHED());
    expect(await b.request<Switched>('switched')).toMatchObject({ to: { contentKeyId: 'c2' }, carried: expect.any(Number) });
    const open = async (proc: CopyProcess): Promise<number[]> =>
      (await proc.request<Entry[]>('scan', { prefix: 'admission/user/' })).map(([, record]) => (record['open'] as unknown[]).length).sort();
    // The old key's record keeps its one plan; nothing is written to it.
    expect(await open(b)).toEqual([1]);
    expect((await b.request<{ status: string }>('declare', { tool: 'pay', calls: 2 })).status).toBe('approved');
    // The new key's record holds the new plan only; the carried one counts, but stays where it is.
    expect(await open(b)).toEqual([1, 1]);
    expect(await b.request('compact')).toMatchObject({ done: true });
    // A second copy started over the snapshot reads the carried record from it and serves.
    const c = await start(d, SWITCHED());
    expect(await open(c)).toEqual([1, 1]);
    await serves(c);
    await b.close();
    await c.close();
    expect((await journalVerify(d.journalDir)).json).toMatchObject({ damage: null });
  }, 120_000);
});
