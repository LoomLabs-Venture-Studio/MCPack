/**
 * 21A-16b (21A-CONTRACTS-DRAFT §4, "Holds and plans written before 21A are ended at the first 21A start", with its
 * content-key-switch paragraph; A-26; N15; B-21A-29; AP's legacy tests): a copy built from Phase 20's `main` (a58cc87,
 * `test/support/prior-build.ts`) writes the `v: 1` state, then 21A copies start over it.
 *
 * - **Two copies starting at once** end each `v: 1` record once: a pending call hold (`hold.legacy`), a pending plan hold
 *   (`plan.legacy`) and the plans (a `plan` record, `plan.legacy`), each with its record and event written once; a hold
 *   already running is left alone and nothing runs.
 * - **A Phase 20 copy resumed after the pass** fails at its first write, writes nothing after a format-2 batch, and no
 *   `v: 1` hold or plan is live after the pass (21A-02's helper, second scenario; MODE's pre-21A copy over format 2).
 * - **Inside a content-key switch** (21A-fix1; draft 4's content-key-switch paragraph): a 21A copy started with a new
 *   content key (c2, c1 retired) over the Phase 20 copy's journal ends each `v: 1` item in the switch's closing batches
 *   with the pass's own records, once; the run still going becomes a dead letter with its `hold.switch` record, as any
 *   switch makes it; nothing runs, the pass after the switch ends nothing, and `mcpack journal verify` is clean. (Until
 *   21A-fix1 a served copy couldn't start a content-key switch over real OS locks at all: the store the switch reopens
 *   handed the write lock over a second time; the 21A-16b summary, section 5. The in-process form is in
 *   `test/switch.test.ts`, "holds and plans written before 21A, inside a content-key switch".)
 *
 * Needs the commit in the checkout (CI: `fetch-depth: 0`): missing locally the tests skip, under `CI` they fail. Runs
 * through `npm run test:multi`; its children run `dist/` (build first). Every wait is on an outcome; no test times an
 * interval with the wall clock. The Phase 20 copy is paused only while a lock helper holds the journal's write lock
 * (`stopOutsideWriteLock`, 21A-fix6), so it never keeps that lock while paused.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import { decodeHeader, HEADER_BYTES } from '../../src/journal/format.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { copyDeployment, journalVerify, stopOutsideWriteLock, writtenSince } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess, StartOptions } from '../support/copy-runner.js';
import { priorBuildDist } from '../support/prior-build.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) {
    proc.signal('SIGCONT');
    await proc.kill().catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-leg-'));
  roots.push(dir);
  return dir;
}

let prior: string | null = null;
// The first run builds a58cc87 (a tsc run), reused afterwards.
beforeAll(() => {
  prior = priorBuildDist();
}, 240_000);

async function start(d: CopyDeployment, options: StartOptions = {}): Promise<CopyProcess> {
  const proc = await d.start(options);
  procs.push(proc);
  return proc;
}

async function startMany(d: CopyDeployment, n: number, options: StartOptions = {}): Promise<CopyProcess[]> {
  const started = await d.startMany(n, options);
  procs.push(...started);
  return started;
}

/** Each batch's header format and writer, from the bytes on disk. */
function batchesOnDisk(path: string): { readonly format: number; readonly writer: number }[] {
  const raw = readFileSync(path);
  const out: { format: number; writer: number }[] = [];
  for (let at = 0; at < raw.length; ) {
    const decoded = decodeHeader(raw.subarray(at, at + HEADER_BYTES));
    if (!decoded.ok) throw new Error(`the journal has an undecodable header at byte ${at}`);
    out.push({ format: raw.readUInt16LE(at + 4), writer: decoded.header.writer });
    at += HEADER_BYTES + decoded.header.payloadBytes;
  }
  return out;
}

/** What a Phase 20 copy wrote: the IDs, and the hold's key under the content key it was written under. */
interface Legacy {
  /** Pending call holds. */
  readonly calls: readonly string[];
  /** A pending plan hold. */
  readonly planHold: string;
  /** A call hold whose run is still going (`executing`), when asked for. */
  readonly running: string | undefined;
  readonly keys: Readonly<Record<string, string>>;
}

async function held(proc: CopyProcess, handle: string, amount: number): Promise<string> {
  const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount, plan_handle: handle } });
  const reply = JSON.parse(answer.text) as { status?: string; hold_id?: string };
  expect(reply.status).toBe('held');
  return reply.hold_id!;
}

/** From a Phase 20 copy: an approved plan, two held calls, a plan hold over the role's cap (its plan pending), and optionally a run still going. */
async function writeLegacy(old: CopyProcess, running: boolean): Promise<Legacy> {
  const declared = await old.request<{ status: string; plan_handle: string }>('declare', { tool: 'refund', calls: 5 });
  expect(declared.status).toBe('approved');
  const calls = [await held(old, declared.plan_handle, 150), await held(old, declared.plan_handle, 160)];
  const planHeld = await old.request<{ status: string; hold_id: string }>('declare', { tool: 'refund', calls: 200_000 });
  expect(planHeld.status).toBe('held');
  let run: string | undefined;
  if (running) {
    run = await held(old, declared.plan_handle, 170);
    await old.request('arm', { point: 'hang' });
    expect(await old.request('approve', { holdId: run, as: 'fin1' })).toMatchObject({ ok: true, status: 'executing' });
  }
  const keys: Record<string, string> = {};
  for (const id of [...calls, planHeld.hold_id, ...(run === undefined ? [] : [run])]) keys[id] = await old.request<string>('holdKey', { holdId: id });
  return { calls, planHold: planHeld.hold_id, running: run, keys };
}

type Entry = readonly [string, Record<string, unknown>];
type Row = { readonly kind: string; readonly seq: number; readonly phase?: string; readonly rulesFired?: readonly string[]; readonly holdId?: string | null; readonly planId?: string | null; readonly type?: string; readonly decisionId?: string };

const stateOf = async (proc: CopyProcess, key: string): Promise<Record<string, unknown> | undefined> =>
  (await proc.request<Entry[]>('scan', { prefix: 'hold/' })).find(([k]) => k === key)?.[1];
const legacyRows = (rows: readonly Row[]): Row[] => rows.filter((r) => r.kind === 'evidence' && (r.rulesFired ?? [])[0]?.endsWith('.legacy'));

/** The legacy records are exactly one of each: two call holds, a plan hold and two plans, each named once; their events once. */
function expectEndedOnce(rows: readonly Row[], legacy: Legacy): void {
  const ended = legacyRows(rows);
  expect(ended).toHaveLength(5);
  expect(new Set(ended.map((r) => r.decisionId)).size).toBe(5);
  for (const id of legacy.calls) expect(ended.filter((r) => r.holdId === id)).toEqual([expect.objectContaining({ phase: 'expired', rulesFired: ['hold.legacy'] })]);
  expect(ended.filter((r) => r.holdId === legacy.planHold)).toEqual([expect.objectContaining({ phase: 'expired', rulesFired: ['plan.legacy'] })]);
  const plans = ended.filter((r) => r.phase === 'plan');
  expect(plans).toHaveLength(2);
  for (const record of plans) expect(record.rulesFired).toEqual(['plan.legacy']);
  expect(new Set(plans.map((r) => r.planId)).size).toBe(2);
  const events = rows.filter((r) => r.kind === 'event' && r.type === 'hold.expired').map((r) => r.holdId);
  expect(events.sort()).toEqual([...legacy.calls, legacy.planHold].sort());
}

describe('21A-16b: holds and plans written by a Phase 20 copy, ended at the first 21A start', () => {
  it('two 21A copies starting at once end each v: 1 record once, each with its record and event; a run still going is left alone and nothing runs', async (ctx) => {
    if (prior === null) return ctx.skip();
    const d = copyDeployment(root(), { handlerTimeoutMs: 600_000, compactionTimers: false });
    const old = await start(d, { dist: prior });
    const legacy = await writeLegacy(old, true);
    await old.kill();
    const effectsBefore = d.upstream().length;
    // A Phase 20 copy's fingerprint is `fingerprint: 1` (21A-03): the 21A copies are generation 2.
    const [a, b] = await startMany(d, 2, { generation: 2 });
    const rows = await a!.request<Row[]>('journal');
    expectEndedOnce(rows, legacy);
    for (const id of legacy.calls) expect(await stateOf(b!, legacy.keys[id]!)).toMatchObject({ v: 1, status: 'expired' });
    expect(await stateOf(b!, legacy.keys[legacy.planHold]!)).toMatchObject({ v: 1, status: 'expired' });
    expect(await a!.request('request', { holdId: legacy.calls[0] })).toBe(false);
    // The run still going is not touched.
    expect(await stateOf(a!, legacy.keys[legacy.running!]!)).toMatchObject({ v: 1, status: 'executing' });
    const plans = await a!.request<Entry[]>('scan', { prefix: 'plan/' });
    expect(plans.map(([, p]) => [p['v'], p['status']])).toEqual([[1, 'closed'], [1, 'closed']]);
    // An approver's decision after it is refused, and nothing ran: the upstream saw only the run that was going.
    expect(await a!.request('approve', { holdId: legacy.calls[0], as: 'fin1' })).toMatchObject({ ok: false, reason: 'already_decided' });
    expect(d.upstream()).toHaveLength(effectsBefore);
    // A third start ends nothing more; the journal verifies.
    const c = await start(d, { generation: 2 });
    expectEndedOnce(await c.request<Row[]>('journal'), legacy);
    expect((await inspectJournal(d.journalPath, createFileOps())).damage).toBeNull();
  }, 120_000);

  it('a Phase 20 copy paused through the pass and resumed fails at its first write and writes nothing after a format-3 batch; no v: 1 hold or plan is live after the pass', async (ctx) => {
    if (prior === null) return ctx.skip();
    const d = copyDeployment(root(), { compactionTimers: false });
    const old = await start(d, { dist: prior });
    const legacy = await writeLegacy(old, false);
    await stopOutsideWriteLock(old, d);
    const a = await start(d, { generation: 2 });
    expectEndedOnce(await a.request<Row[]>('journal'), legacy);
    for (const [, hold] of await a.request<Entry[]>('scan', { prefix: 'hold/' })) {
      if (hold['v'] === 1) expect(['pending', 'approved']).not.toContain(hold['status']);
    }
    for (const [, plan] of await a.request<Entry[]>('scan', { prefix: 'plan/' })) {
      if (plan['v'] === 1) expect(plan['status']).toBe('closed');
    }
    const bytesBefore = readFileSync(d.journalPath);
    const effectsBefore = d.upstream().length;
    old.signal('SIGCONT');
    const answer = await old.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } });
    expect(answer.isError).toBe(true);
    expect(old.stderr).toMatch(/format 3, which this version doesn't read/);
    // Nothing written by the old copy after a format-3 batch: the journal still begins with the bytes it was, and what
    // follows is the 21A copy's own.
    expect(writtenSince(d.journalPath, bytesBefore).filter((batch) => batch.writer !== a.writer || batch.format !== 3)).toEqual([]);
    const after = batchesOnDisk(d.journalPath);
    const firstNew = after.findIndex((batch) => batch.format === 3);
    expect(after.slice(firstNew).filter((batch) => batch.writer === old.writer || batch.format !== 3)).toEqual([]);
    expect(d.upstream()).toHaveLength(effectsBefore);
    await old.kill();
    expect((await inspectJournal(d.journalPath, createFileOps())).damage).toBeNull();
  }, 120_000);

  it('the switch form of the legacy pass over real locks: a 21A copy started with a new content key ends each v: 1 record once in the switch (hold.legacy, plan.legacy), the run still going is a dead letter with its hold.switch record, nothing runs, the pass after it ends nothing; the journal verifies', async (ctx) => {
    if (prior === null) return ctx.skip();
    const d = copyDeployment(root(), { handlerTimeoutMs: 600_000, compactionTimers: false });
    const old = await start(d, { dist: prior });
    const legacy = await writeLegacy(old, true);
    await old.kill();
    const effectsBefore = d.upstream().length;
    // c2 active, c1 retired; keys are in the fingerprint, so generation 2.
    const a = await start(d, { generation: 2, tweak: { contentKey: 'c2' } });
    expect(await a.request('switched')).toMatchObject({ from: { contentKeyId: 'c1' }, to: { contentKeyId: 'c2' }, closed: 6, unrecorded: 0, legacyUnrecorded: 0 });
    const rows = await a.request<Row[]>('journal');
    expectEndedOnce(rows, legacy);
    // The switch's closing batches wrote them, before its checkpoint: the pass that runs after the switch ended nothing.
    expect(a.stderr).not.toMatch(/written before this version/);
    for (const id of legacy.calls) expect(await stateOf(a, legacy.keys[id]!)).toMatchObject({ v: 1, status: 'expired' });
    expect(await stateOf(a, legacy.keys[legacy.planHold]!)).toMatchObject({ v: 1, status: 'expired' });
    const plans = await a.request<Entry[]>('scan', { prefix: 'plan/' });
    expect(plans.map(([, p]) => [p['v'], p['status']])).toEqual([[1, 'closed'], [1, 'closed']]);
    // The run still going: a dead letter, as any switch makes it, with its record and event.
    expect(await stateOf(a, legacy.keys[legacy.running!]!)).toMatchObject({ v: 1, status: 'uncertain' });
    expect(rows.filter((r) => r.kind === 'evidence' && r.holdId === legacy.running && r.phase === 'uncertain')).toEqual([
      expect.objectContaining({ rulesFired: ['hold.uncertain', 'hold.switch'] }),
    ]);
    expect(rows.filter((r) => r.kind === 'event' && r.holdId === legacy.running).map((r) => r.type)).toContain('hold.uncertain');
    // An approver's decision is refused, and nothing ran.
    expect(await a.request('approve', { holdId: legacy.calls[0], as: 'fin1' })).toMatchObject({ ok: false });
    expect(d.upstream()).toHaveLength(effectsBefore);
    // A restart ends nothing more; `mcpack journal verify` is clean, with the switch in the setting history.
    await a.close();
    const b = await start(d, { generation: 2, tweak: { contentKey: 'c2' } });
    expect(await b.request('switched')).toBeNull();
    expectEndedOnce(await b.request<Row[]>('journal'), legacy);
    await b.close();
    const verified = await journalVerify(d.journalDir);
    expect([verified.code, verified.stderr]).toEqual([0, '']);
    expect(verified.json).toMatchObject({ damage: null, tail: null });
    expect((verified.json['settings'] as { contentKeyId: string; reason: string }[]).map((s) => [s.contentKeyId, s.reason])).toEqual([
      ['c1', 'first'],
      ['c2', 'switch'],
    ]);
  }, 120_000);
});
