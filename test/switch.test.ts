/**
 * The startup switch of hash method or key (plan 19-15, Task 2): CP-4, CP-5,
 * CP-6, T-S3, T-M5 (switch form), T-C6, RD-8 and RD-10 in full. Gate-level
 * cases run over a real journal through `test/support/journal-gate.ts`;
 * T-M5's lock cases through `serve.ts` with two in-process copies sharing a
 * lock table. A method switch runs at the store level only: the gate keys
 * everything under SHA-384 and no configuration names another method (19-15
 * summary). Deterministic: injected clocks, a fault hook between closing
 * batches; the only waits are on outcomes.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { readStartupAnchor } from '../src/evidence/checkpoint.js';
import type { Checkpoint, CheckpointStore } from '../src/evidence/sink.js';
import { appendVerdict } from '../src/evidence/checkpoint.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';
import { callerKeysFor, callerKeysOf, holdKeyOf, requestKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { CARRIED_KEY } from '../src/journal/chain.js';
import { COMPACTION_KEY, createCompactionDuty, KEPT_FILE, RETIRED_KEY } from '../src/journal/compaction.js';
import type { DutyHandle } from '../src/journal/duties.js';
import {
  createFileStateStore,
  JOURNAL_FILE,
  retiredKeyRefusal,
  SWITCH_NEEDS_ALONE,
  SwitchNeededError,
  switchRefusal,
  weakerMethodRefusal,
} from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import { MAX_PAYLOAD_BYTES } from '../src/journal/format.js';
import type { JournalRecord } from '../src/journal/format.js';
import { userAdmissionKeyOf } from '../src/plans/plan-store.js';
import type { UserAdmission } from '../src/plans/admission.js';
import { openJournalLocks, probeExclusiveInChild } from '../src/journal/locks.js';
import { inspectJournal } from '../src/journal/recover.js';
import { carriedTooLargeMessage, CLOSE_BATCH_ITEMS, readJournalSetting, runStartupSwitch, takePresenceForSwitch } from '../src/journal/switch.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { legacyPassLine, legacyUnrecordedSwitchWarning, startAssembled, unanchoredSwitchWarning, unrecordedSwitchWarning } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import { separateApprover, separateApproverMapping } from './support/separate-approver.js';
import type { Assembled } from '../src/serve.js';
import { createGateClock } from '../src/state/memory-store.js';
import { buildClockEvidence, evidenceKey } from '../src/state/records.js';
import type { HashSetting } from '../src/state/store.js';
import type { MCPackConfig } from '../src/types.js';
import { ALICE, BOB, journalEvidence, journalHome, json, key, LEAD, lockTable, memoryLocks, OPS, person, ring, RULEBOOK as RULEBOOK_GATE, startGate, T0 } from './support/journal-gate.js';
import { textOf } from './support/counting-upstream.js';
import type { GateKeys, JournalGate, JournalHome } from './support/journal-gate.js';
import { smallJournal, withNewerBatch } from './support/journal-builder.js';

const homes: JournalHome[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const home of homes) await rm(home.root, { recursive: true, force: true });
});

async function home(): Promise<JournalHome> {
  const h = await journalHome('mcpack-sw15-');
  homes.push(h);
  return h;
}

const C1 = key('c1');
const C2 = key('c2');
const P1 = key('p1');
const P2 = key('p2');
const R1 = key('r1');
const before = (): GateKeys => ({ content: ring(C1), principal: ring(P1), request: ring(R1) });
const contentSwitched = (): GateKeys => ({ content: ring(C2, [C1]), principal: ring(P1), request: ring(R1) });
const principalSwitched = (): GateKeys => ({ content: ring(C1), principal: ring(P2, [P1]), request: ring(R1) });
const DAY = 86_400_000;
const signal = (): AbortSignal => new AbortController().signal;

const POLICY = `sha384:${'4b'.repeat(48)}` as const;
const S384: HashSetting = { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' };

function storeOf(h: JournalHome, setting: HashSetting, extra: Partial<Parameters<typeof createFileStateStore>[0]> = {}): FileStateStore {
  return createFileStateStore({
    durableWaitTimeoutMs: 30_000,
    dir: h.dir,
    fileOps: createFileOps(),
    locks: memoryLocks(),
    clock: createGateClock({ wall: () => h.clock.t }),
    setting,
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: POLICY,
    idleFlushMs: 1,
    log: (line) => h.logs.push(line),
    ...extra,
  });
}

/** Every journal record, in order. */
async function records(h: JournalHome): Promise<JournalRecord[]> {
  const out: JournalRecord[] = [];
  const report = await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps(), { onBatch: (b) => void out.push(...b.records) });
  expect(report.damage).toBeNull();
  return out;
}

// ─── CP-4: one-way ───────────────────────────────────────────────────────────

describe('switches are one-way', () => {
  it('CP-4: a switch to a weaker method, or reuse of a retired key ID, refuses startup', async () => {
    const h = await home();
    const first = storeOf(h, S384);
    await first.open();
    await first.close();
    // Weaker.
    const weaker = { ...S384, alg: 'sha256' as const };
    await expect(storeOf(h, weaker).open()).rejects.toThrow(weakerMethodRefusal(S384, weaker));
    // A content-key switch, then the old key ID active again.
    const next = { ...S384, contentKeyId: 'c2' };
    await expect(storeOf(h, next).open()).rejects.toBeInstanceOf(SwitchNeededError);
    const switching = storeOf(h, next);
    await switching.open({ switching: true });
    expect(switching.switchPending).toBe(true);
    expect(switching.activeSetting).toEqual(S384);
    expect((await runStartupSwitch(switching, { now: () => T0 })).to).toEqual(next);
    await switching.writeWriterRecord();
    expect(switching.activeSetting).toEqual(next);
    expect(switching.retiredKeys().content).toEqual(new Set(['c1']));
    await switching.close();
    await expect(storeOf(h, S384).open()).rejects.toThrow(retiredKeyRefusal('content', 'c1', next));
    // The same after compaction: the retired IDs are restated (mcpack/retired), not only the switch history.
    const reopened = storeOf(h, next);
    await reopened.open();
    expect((await reopened.get(RETIRED_KEY))?.value).toEqual({ v: 0, content: ['c1'], principal: [] });
    expect(await reopened.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000, seq: 1_000 } } })).toEqual({ ok: true });
    h.clock.t += DAY;
    const duty = createCompactionDuty({ store: reopened, deployment: 'd', subscribers: () => [], gateNow: () => reopened.clock.now(), policyHash: POLICY, timers: false });
    duty.start({ fence: () => ({}) } as unknown as DutyHandle);
    await duty.tick();
    expect(reopened.journalMetrics().compactions).toBe(1);
    await reopened.close();
    await expect(storeOf(h, S384).open()).rejects.toThrow(retiredKeyRefusal('content', 'c1', next));
    expect(switchRefusal(next, { ...next, principalKeyId: 'p0' }, { content: new Set(), principal: new Set(['p0']) })).toBe(retiredKeyRefusal('principal', 'p0', next));
    expect(switchRefusal(next, { ...next, alg: 'sha512' }, { content: new Set(['c1']), principal: new Set() })).toBeNull();
  });
});

// ─── CP-5, CP-6 ──────────────────────────────────────────────────────────────

describe('what a switch does to running limits and pseudonyms', () => {
  const deploy = async (g: Awaited<ReturnType<typeof startGate>>) => g.call(ALICE, 'deploy', { service: 'api' });

  it('CP-5: after a content-key switch at noon, a person at 4 of 5 daily deploys gets exactly 1 more; the old counters leave at their window\'s end', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before() });
    for (let i = 0; i < 4; i += 1) expect((await deploy(g)).isError).not.toBe(true);
    expect(g.calls).toHaveLength(4);
    await g.close();
    // Noon: the operator rotates the content key.
    h.clock.t += 3 * 3_600_000;
    g = await startGate(h, { keys: contentSwitched() });
    expect(g.switched).toMatchObject({ to: { contentKeyId: 'c2' }, carried: 1 });
    // This start's upstream: exactly one more deploy (the fifth of the day), then refused.
    expect((await deploy(g)).isError).not.toBe(true);
    expect(g.calls).toHaveLength(1);
    const refused = await g.call(ALICE, 'deploy', { service: 'api' });
    expect(refused.isError).toBe(true);
    expect(g.calls).toHaveLength(1);
    // A day after the morning's calls: they left the window; the noon call still counts (4 more, then refused).
    h.clock.t += DAY - 3 * 3_600_000 + 30 * 60_000;
    for (let i = 0; i < 4; i += 1) expect((await deploy(g)).isError).not.toBe(true);
    expect(g.calls).toHaveLength(5);
    expect((await g.call(ALICE, 'deploy', { service: 'api' })).isError).toBe(true);
    // The sweep deletes the spent old window; the next compaction drops its carried entry.
    await g.sweep();
    const carried = (await g.store.get<{ items: Record<string, unknown> }>(CARRIED_KEY))!.value.items;
    expect(Object.keys(carried).some((k) => k.startsWith('rolling/'))).toBe(true);
    for (const k of Object.keys(carried)) expect(await g.store.get(k)).toBeUndefined();
    expect(await g.store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000, seq: 1_000_000 } } })).toEqual({ ok: true });
    h.clock.t += DAY;
    const duty = createCompactionDuty({ store: g.store, deployment: 'd', subscribers: () => [], gateNow: () => g.store.clock.now(), policyHash: POLICY, timers: false });
    duty.start({ fence: () => ({}) } as unknown as DutyHandle);
    await duty.tick();
    expect((await g.store.get<{ items: Record<string, unknown> }>(CARRIED_KEY))!.value.items).toEqual({});
    await g.close();
  });

  it('a principal-key switch over a dead letter past its retention, not yet swept, re-keys it, so it can still be settled', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before() });
    const id = await g.deadLetter();
    await g.close();
    h.clock.t += 8 * DAY;
    g = await startGate(h, { keys: principalSwitched() });
    expect(g.switched).toMatchObject({ recomputed: 1, notRecomputed: 0 });
    expect(await g.act(OPS, id, { action: 'settle_done' } as never)).toMatchObject({ ok: true, status: 'completed' });
    await g.close();
  });

  it('CP-6: a principal-key switch closes no plan or hold, and new pseudonyms use the new key ID; the old hold is still decided under rule AR', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before() });
    const handle = await g.planHandle();
    const own = await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: handle });
    const other = await g.held('issue_refund', { invoice_id: 'inv-2', amount: 16_000, plan_handle: handle });
    await g.close();
    g = await startGate(h, { keys: principalSwitched() });
    expect(g.switched).toMatchObject({ closed: 0, closingBatches: 0, carried: 0, recomputed: 2, notRecomputed: 0, to: { principalKeyId: 'p2' } });
    expect((await g.record(own))!.status).toBe('pending');
    // The plan still works for its principal (its pseudonym verifies under the retired key).
    expect(textOf(await g.call(ALICE, 'issue_refund', { invoice_id: 'inv-3', amount: 50, plan_handle: handle }))).toBe('done issue_refund');
    // Self-approval is still refused (fail closed under the old key), and another approver decides.
    expect(await g.decide(ALICE, own)).toMatchObject({ ok: false });
    expect(await g.decide(BOB, other)).toEqual({ ok: true, status: 'executing' });
    await g.settled();
    const keyed = (await records(h)).flatMap((r) => (r.kind === 'evidence' && 'principalKey' in r.record ? [(r.record as unknown as { principalKey: string }).principalKey] : []));
    expect(keyed.at(-1)).toMatch(/^hmac-sha384:p2:/);
    await g.close();
    // Without the retired principal key, the old hold can't be decided (fail closed).
    g = await startGate(h, { keys: { content: ring(C1), principal: ring(P2), request: ring(R1) } });
    expect(await g.decide(ALICE, own)).toMatchObject({ ok: false });
    await g.close();
  });
});

// ─── T-S3: a switch larger than one batch ────────────────────────────────────

describe('a switch larger than one batch', () => {
  it('T-S3: a content-key switch whose closing records exceed one batch is written in several batches within the limit; stopped between two of them, the restart completes it; the journal verifies and no item is closed twice', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before() });
    const handle = await g.planHandle();
    const held: string[] = [];
    for (let i = 0; i < 3; i += 1) held.push(await g.held('issue_refund', { invoice_id: `inv-${i}`, amount: 11_000 + i, plan_handle: handle }));
    await g.close();
    // Stop between the second and the third batch (one item each).
    await expect(
      startGate(h, {
        keys: contentSwitched(),
        batchItems: 1,
        beforeClosingBatch: (i) => {
          if (i === 2) throw new Error('kill -9');
        },
      }),
    ).rejects.toThrow('kill -9');
    // No announcement was written: the next start still needs the switch, and continues.
    expect((await readJournalSetting(join(h.dir, JOURNAL_FILE), createFileOps()))?.contentKeyId).toBe('c1');
    g = await startGate(h, { keys: contentSwitched(), batchItems: 1 });
    expect(g.switched!.closed).toBe(2);
    expect(g.switched!.closingBatches).toBe(2);
    const all = await records(h);
    // Each hold and the plan closed exactly once.
    const closings = all.filter((r) => r.kind === 'state' && typeof r.value === 'object' && r.value !== null && ['closed', 'expired'].includes((r.value as { status?: string }).status ?? ''));
    expect(closings).toHaveLength(4);
    expect(new Set(closings.map((r) => (r.kind === 'state' ? r.key : ''))).size).toBe(4);
    for (const id of held) expect((await g.record(id, ring(C1)))!.status).toBe('closed');
    // A closed plan gets the normal "declare a new plan" answer.
    const calls = g.calls.length;
    expect((await g.call(ALICE, 'issue_refund', { invoice_id: 'inv-9', amount: 1, plan_handle: handle })).isError).toBe(true);
    expect(g.calls).toHaveLength(calls);
    expect(CLOSE_BATCH_ITEMS).toBe(128);
    await g.close();
  });
});

// ─── 21A-16b: v: 1 holds and plans inside a switch ───────────────────────────

describe('holds and plans written before 21A, inside a content-key switch (21A-16b; draft 4, A-26)', () => {
  /** What a journal from before 21A holds: a pending call hold, a pending plan hold (and its pending plan) and the approved plan, all `v: 1`, and a `v: 2` call hold. */
  async function legacyJournal(h: JournalHome): Promise<{ call: string; modern: string; planHold: string }> {
    const g = await startGate(h, { keys: before() });
    const handle = await g.planHandle();
    const call = await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: handle });
    const modern = await g.held('issue_refund', { invoice_id: 'inv-2', amount: 16_000, plan_handle: handle });
    const planHold = json(await g.call(ALICE, 'declare_intent', { goal: 'refund a batch', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 25 } } })).hold_id as string;
    const asV1 = async (key: string): Promise<void> => {
      const read = (await g.store.get<Record<string, unknown>>(key, { fresh: true }))!;
      expect(await g.store.commit({ expect: { [key]: read.version }, put: { [key]: { ...read.value, v: 1 } } })).toEqual({ ok: true });
    };
    await asV1(holdKeyOf(before().content, call));
    await asV1(holdKeyOf(before().content, planHold));
    const planKeys: string[] = [];
    for await (const [key] of g.store.scan('plan/')) planKeys.push(key);
    expect(planKeys).toHaveLength(2);
    for (const key of planKeys) await asV1(key);
    await g.close();
    return { call, modern, planHold };
  }

  it('the switch ends each v: 1 item with the pass\'s own records in its closing batches (expired with hold.legacy and its hold.expired event, expired with plan.legacy, a plan record with plan.legacy), no silent closed; a v: 2 hold closes as before; the journal verifies', async () => {
    const h = await home();
    const { call, modern, planHold } = await legacyJournal(h);
    const g = await startGate(h, { keys: contentSwitched() });
    expect(g.switched).toMatchObject({ closed: 5, unrecorded: 0, legacyUnrecorded: 0 });
    const all = await batches(h.dir);
    const under = ring(C1);
    // The call hold: its change, its record and its event in one batch, before the switch's checkpoint.
    const callBatch = batchWriting(all, holdKeyOf(under, call), 'expired');
    expect(evidenceIn(callBatch).filter((r) => r['holdId'] === call)).toEqual([expect.objectContaining({ phase: 'expired', outcome: 'deny', rulesFired: ['hold.legacy'] })]);
    expect(eventsIn(callBatch).filter((e) => e['holdId'] === call)).toEqual([expect.objectContaining({ type: 'hold.expired', kind: 'call', status: 'expired' })]);
    const planHoldBatch = batchWriting(all, holdKeyOf(under, planHold), 'expired');
    expect(evidenceIn(planHoldBatch).filter((r) => r['holdId'] === planHold)).toEqual([expect.objectContaining({ phase: 'expired', outcome: 'deny', rulesFired: ['plan.legacy'] })]);
    expect(eventsIn(planHoldBatch).filter((e) => e['holdId'] === planHold)).toEqual([expect.objectContaining({ type: 'hold.expired', kind: 'plan' })]);
    const switchAt = all.findIndex((b) => evidenceIn(b).some((r) => r['phase'] === 'checkpoint' && r['reason'] === 'switch'));
    expect(Math.max(all.indexOf(callBatch), all.indexOf(planHoldBatch))).toBeLessThan(switchAt);
    const planRecords = all.flatMap(evidenceIn).filter((r) => r['phase'] === 'plan' && (r['rulesFired'] as string[])[0] === 'plan.legacy');
    expect(planRecords).toHaveLength(2);
    for (const record of planRecords) expect(record).toMatchObject({ outcome: 'deny', tool: 'declare_intent', argHash: null });
    expect(new Set(planRecords.map((r) => r['planId'])).size).toBe(2);
    // Their sealed requests are gone; the v: 2 hold is closed with no record, as before.
    expect(await g.store.get(requestKeyOf(holdKeyOf(under, call)))).toBeUndefined();
    expect((await g.record(call, under))!.status).toBe('expired');
    expect((await g.record(modern, under))!).toMatchObject({ status: 'closed' });
    expect(all.flatMap(evidenceIn).filter((r) => r['holdId'] === modern && r['phase'] !== 'held')).toEqual([]);
    // Nothing is left for the pass after the writer record to end; every record was written once.
    expect(await g.gate.legacyPass()).toEqual({ holds: 0, planHolds: 0, plans: 0 });
    expect(all.flatMap(evidenceIn).filter((r) => (r['rulesFired'] as string[] | undefined)?.[0]?.endsWith('.legacy'))).toHaveLength(4);
    await g.close();
    const { chain, verifyExit, verifyErr } = await journalEvidence(h, before());
    expect(chain).toMatchObject({ ok: true, setting: { contentKeyId: 'c2' } });
    expect([verifyExit, verifyErr]).toEqual([0, '']);
  });

  it('with the old content key not loaded the holds\' records can\'t be built (a plan\'s needs no key): they still close as before, counted in legacyUnrecorded, and none is left live', async () => {
    const h = await home();
    await legacyJournal(h);
    const g = await startGate(h, { keys: { content: ring(C2), principal: ring(P1), request: ring(R1) } });
    expect(g.switched).toMatchObject({ closed: 5, unrecorded: 0, legacyUnrecorded: 2 });
    const legacy = (await records(h)).flatMap((r) => (r.kind === 'evidence' ? [r.record as unknown as Fields] : [])).filter((r) => (r['rulesFired'] as string[] | undefined)?.[0]?.endsWith('.legacy'));
    expect(legacy.map((r) => r['phase'])).toEqual(['plan', 'plan']);
    expect(await g.gate.legacyPass()).toEqual({ holds: 0, planHolds: 0, plans: 0 });
    await g.close();
  });

  /** A served copy (c1) holding a refund, rewritten as the code before 21A wrote it (`v: 1`), then stopped. Its hold ID and key. */
  async function servedV1Hold(h: JournalHome, table: ReturnType<typeof lockTable>): Promise<{ holdId: string; key: string }> {
    const first = await servedHolding(h, table, 1, 'c1', async () => 'done');
    expect((await first.gate.callTool(first.stdioPrincipal, 'refund', { invoice: 'inv_1' }, signal())).isError).not.toBe(true);
    const [pending] = (await first.handle.approvals.list(separateApprover())).holds;
    const store = first.journal!.store()!;
    const key = holdKeyOf(first.keys!.content, pending!.holdId);
    const read = (await store.get<Record<string, unknown>>(key, { fresh: true }))!;
    expect(await store.commit({ expect: { [key]: read.version }, put: { [key]: { ...read.value, v: 1 } } })).toEqual({ ok: true });
    await first.handle.destroy({ timeoutMs: 0 });
    await first.journal?.close();
    return { holdId: pending!.holdId, key };
  }

  it('through serve.ts: the first start ends a v: 1 held call before serving, with its record and one operator line (counts only); a restart ends nothing and says nothing', async () => {
    const h = await home();
    const table = lockTable();
    const { holdId, key } = await servedV1Hold(h, table);
    const second = await servedHolding(h, table, 2, 'c1', async () => 'done');
    expect((await second.journal!.store()!.get<CallHoldRecord>(key, { fresh: true }))!.value).toMatchObject({ v: 1, status: 'expired' });
    expect(h.logs.filter((l) => l.includes('written before this version'))).toEqual([
      'MCPack: ended 1 call hold written before this version (hold.legacy, plan.legacy): none can be approved or used now; the agent asks again.',
    ]);
    expect(legacyPassLine({ holds: 2, planHolds: 1, plans: 3 })).toBe(
      'MCPack: ended 2 call holds, 1 plan hold, 3 plans written before this version (hold.legacy, plan.legacy): none can be approved or used now; the agent asks again.',
    );
    expect(await second.handle.approvals.get(separateApprover(), holdId)).toMatchObject({ status: 'expired' });
    await second.handle.destroy({ timeoutMs: 0 });
    await second.journal?.close();
    const all = await batches(h.dir);
    expect(all.flatMap(evidenceIn).filter((r) => r['holdId'] === holdId && r['phase'] === 'expired')).toEqual([expect.objectContaining({ rulesFired: ['hold.legacy'] })]);
    const again = await servedHolding(h, table, 3, 'c1', async () => 'done');
    expect(h.logs.filter((l) => l.includes('written before this version'))).toHaveLength(1);
    await again.handle.destroy({ timeoutMs: 0 });
    await again.journal?.close();
  }, 60_000);

  it('through serve.ts: a switch with the old content key not loaded ends the hold without its record and says so once; the pass then has nothing to end', async () => {
    const h = await home();
    const table = lockTable();
    const { key } = await servedV1Hold(h, table);
    const second = await servedHolding(h, table, 2, 'c2-alone', async () => 'done');
    expect((await second.journal!.store()!.get<CallHoldRecord>(key, { fresh: true }))!.value).toMatchObject({ v: 1, status: 'closed' });
    const warning = h.logs.filter((l) => l.includes('written before this version'));
    expect(warning).toHaveLength(1);
    expect(warning[0]).toBe(
      'MCPack: warning: the hash or key switch ended 1 hold or plan written before this version without an evidence record ' +
        '(the old content key "c1" isn\'t loaded, they were made under a principal key older than "p1", or the record couldn\'t be built).',
    );
    const two = legacyUnrecordedSwitchWarning({ from: S384, to: { ...S384, contentKeyId: 'c2', principalKeyId: 'p2' }, closed: 3, closingBatches: 1, carried: 0, legacyUnrecorded: 2 });
    expect(two).toContain('ended 2 holds and plans written before this version');
    // The journal's key before this switch, not the one it changes to.
    expect(two).toContain('older than "p1"');
    await second.handle.destroy({ timeoutMs: 0 });
    await second.journal?.close();
  }, 60_000);

  it('with the principal key changed before this switch and every key loaded, the plans\' records can\'t be built (a plan keeps its old pseudonym): counted in legacyUnrecorded, and the line names that cause', async () => {
    const h = await home();
    await legacyJournal(h);
    await (await startGate(h, { keys: principalSwitched() })).close();
    const g = await startGate(h, { keys: { content: ring(C2, [C1]), principal: ring(P2, [P1]), request: ring(R1) } });
    expect(g.switched).toMatchObject({ closed: 5, unrecorded: 0, legacyUnrecorded: 2 });
    expect(legacyUnrecordedSwitchWarning(g.switched!)).toContain('(the old content key "c1" isn\'t loaded, they were made under a principal key older than "p2", or ');
    await g.close();
  });

  it('a switch stopped between its batches and continued ends each v: 1 item once', async () => {
    const h = await home();
    await legacyJournal(h);
    await expect(
      startGate(h, {
        keys: contentSwitched(),
        batchItems: 2,
        beforeClosingBatch: (i) => {
          if (i === 2) throw new Error('kill -9');
        },
      }),
    ).rejects.toThrow('kill -9');
    const g = await startGate(h, { keys: contentSwitched(), batchItems: 2 });
    const legacy = (await batches(h.dir)).flatMap(evidenceIn).filter((r) => (r['rulesFired'] as string[] | undefined)?.[0]?.endsWith('.legacy'));
    expect(legacy).toHaveLength(4);
    expect(new Set(legacy.map((r) => r['decisionId'])).size).toBe(4);
    await g.close();
  });
});

// ─── RD-8, RD-10 ─────────────────────────────────────────────────────────────

describe('dead letters across a switch', () => {
  it('RD-8 (full): restarts, a stop without a clean close, sweeps, a switch and the end of retention never start a run', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before() });
    const holdId = await g.deadLetter();
    const seen = g.calls.length;
    await g.close();
    g = await startGate(h, { keys: before() });
    await g.sweep();
    await g.crash();
    g = await startGate(h, { keys: contentSwitched() });
    await g.sweep();
    expect(g.calls).toHaveLength(0);
    g.advance(8 * DAY);
    await g.sweep();
    await g.close();
    g = await startGate(h, { keys: contentSwitched() });
    await g.settled();
    expect(g.calls).toHaveLength(0);
    expect(seen).toBe(1);
    void holdId;
    await g.close();
  });

  it('RD-10 (full): after a content-key switch an old dead letter is read and settled, a re-dispatch is refused, its idempotency key unchanged; compaction and restarts verify; a new or unlisted hold with an old tag, and a carried listing outside a switch batch, are rejected', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before() });
    const holdId = await g.deadLetter();
    const second = await g.deadLetter({ invoice_id: 'inv-8', amount: 13_000 });
    const idk = ((await g.gate.approvals.deadLetter(OPS, holdId)) as { idempotencyKey: string }).idempotencyKey;
    await g.close();
    g = await startGate(h, { keys: contentSwitched() });
    expect(g.switched!.carried).toBeGreaterThanOrEqual(2);
    // Read through the carried lookup: same idempotency key; a re-dispatch refused (its plan was closed).
    const view = (await g.gate.approvals.deadLetter(OPS, holdId)) as { idempotencyKey: string; status: string };
    expect(view).toMatchObject({ status: 'uncertain', idempotencyKey: idk });
    // Refused at its checks (ADR-003 §5.10): the plan was closed at the switch; nothing runs.
    expect(await g.act(OPS, holdId, { action: 'redispatch' }, ring(C1))).toEqual({ ok: true, status: 'uncertain', refusal: 'plan_expired' });
    expect(g.calls).toHaveLength(0);
    expect(await g.act(OPS, holdId, { action: 'settle_done', resultRef: 'ref-1' } as never, ring(C1))).toMatchObject({ ok: true });
    // A new hold record with an old tag, or an unlisted one: rejected by the journal.
    const oldTagged = { ...(await g.record(second, ring(C1)))! };
    expect(await g.store.commit({ put: { [`hold/${'e'.repeat(20)}`]: oldTagged } })).toEqual({ ok: false, conflict: 'record_invalid' });
    // A carried listing outside a switch batch: rejected.
    const carried = await g.store.get<{ v: 0; items: Record<string, HashSetting> }>(CARRIED_KEY);
    const listed = { v: 0, items: { ...carried!.value.items, [`hold/${'e'.repeat(20)}`]: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } } };
    expect(await g.store.commit({ expect: { [CARRIED_KEY]: carried!.version }, put: { [CARRIED_KEY]: listed } })).toEqual({ ok: false, conflict: 'record_invalid' });
    // Compact, restart cleanly, then after a stop without a clean close: the journal verifies each time.
    expect(await g.store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000, seq: 1_000_000 } } })).toEqual({ ok: true });
    h.clock.t += DAY;
    const duty = createCompactionDuty({ store: g.store, deployment: 'd', subscribers: () => [], gateNow: () => g.store.clock.now(), policyHash: POLICY, timers: false });
    duty.start({ fence: () => ({}) } as unknown as DutyHandle);
    await duty.tick();
    expect(g.store.journalMetrics().compactions).toBe(1);
    await g.close();
    await records(h);
    g = await startGate(h, { keys: contentSwitched() });
    expect(await g.act(OPS, second, { action: 'settle_done', resultRef: 'ref-2' } as never, ring(C1))).toMatchObject({ ok: true });
    await g.crash();
    await records(h);
    g = await startGate(h, { keys: contentSwitched() });
    expect((await g.record(second, ring(C1)))!.status).toBe('completed');
    await g.close();
    void holdKeyOf;
  });

  it("a dead letter whose usage windows ended before a content-key switch is settled as not done: only what still counts is given back, once", async () => {
    const h = await home();
    // The dead letter counts in a window of a day, which ends before the switch, and in a cap of 30 days, which goes on.
    const rulebook = {
      ...RULEBOOK_GATE,
      tools: { ...RULEBOOK_GATE.tools, issue_refund: { ...RULEBOOK_GATE.tools['issue_refund'], deadLetter: { role: 'ops', overrideRole: 'lead' } } },
      rollingCaps: [...RULEBOOK_GATE.rollingCaps!, { id: 'refunds-month', tools: ['issue_refund'], windowSeconds: 30 * 86_400, calls: 50 }],
    } as Rulebook;
    let g = await startGate(h, { keys: before(), rulebook });
    const holdId = await g.deadLetter();
    const counted = async (prefix: string): Promise<number> => {
      let calls = 0;
      for await (const [, entry] of g.store.scan(prefix)) for (const [, n] of (entry.value as { buckets: [number, number, number][] }).buckets) calls += n;
      return calls;
    };
    expect([await counted('usage/'), await counted('rolling/')]).toEqual([1, 1]);
    await g.close();
    h.clock.t += 2 * DAY;
    g = await startGate(h, { keys: contentSwitched(), rulebook });
    expect(await g.act(LEAD, holdId, { action: 'settle_not_done', reason: 'the processor shows no charge' }, ring(C1))).toEqual({ ok: true, status: 'not_done' });
    // The window that ended is left as it was: nothing reads it, and the next compaction drops it.
    expect([await counted('usage/'), await counted('rolling/')]).toEqual([1, 0]);
    await g.close();
    g = await startGate(h, { keys: contentSwitched(), rulebook });
    expect((await g.record(holdId, ring(C1)))!.status).toBe('not_done');
    await g.close();
    await records(h);
  });

  it('RD-10 (full): a pre-switch dead letter carried across a hash-method switch is settled, compacted and restarted; the journal verifies', async () => {
    const h = await home();
    const s = storeOf(h, S384);
    await s.open();
    const hold = `hold/${'a'.repeat(20)}`;
    const record = { v: 1, kind: 'call', status: 'uncertain', contentHash: `hmac-sha384:c1:${'1'.repeat(96)}`, statementDigest: `sha384:${'2'.repeat(96)}` };
    expect(await s.commit({ put: { [hold]: record } })).toEqual({ ok: true });
    await s.close();
    const S512 = { ...S384, alg: 'sha512' as const };
    const sw = storeOf(h, S512);
    await sw.open({ switching: true });
    const report = await runStartupSwitch(sw, { now: () => T0 });
    expect(report.carried).toBe(1);
    await sw.writeWriterRecord();
    // Settled: the hold keeps its old tags (carried); a new record with them is rejected.
    const found = await sw.get(hold);
    expect(await sw.commit({ expect: { [hold]: found!.version }, put: { [hold]: { ...record, status: 'completed' } } })).toEqual({ ok: true });
    expect(await sw.commit({ put: { [`hold/${'b'.repeat(20)}`]: record } })).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(await sw.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000, seq: 1_000_000 } } })).toEqual({ ok: true });
    h.clock.t += DAY;
    const duty = createCompactionDuty({ store: sw, deployment: 'd', subscribers: () => [], gateNow: () => sw.clock.now(), policyHash: POLICY, timers: false });
    duty.start({ fence: () => ({}) } as unknown as DutyHandle);
    await duty.tick();
    expect(sw.journalMetrics().compactions).toBe(1);
    await sw.close();
    const all = await records(h);
    expect(all[0]).toMatchObject({ kind: 'evidence', record: { reason: 'restatement', nextHash: S512 } });
    const again = storeOf(h, S512);
    await again.open();
    expect((await again.get(hold))?.value).toMatchObject({ status: 'completed' });
    await again.close();
  });
});

// ─── 20-FIX-1: a run still going at a switch ─────────────────────────────────

/** The journal's batches, in order, each with its records. */
async function batches(dir: string): Promise<(readonly JournalRecord[])[]> {
  const out: (readonly JournalRecord[])[] = [];
  const report = await inspectJournal(join(dir, JOURNAL_FILE), createFileOps(), { onBatch: (b) => void out.push([...b.records]) });
  expect(report.damage).toBeNull();
  return out;
}

type Fields = Readonly<Record<string, unknown>>;
const evidenceIn = (batch: readonly JournalRecord[]): Fields[] => batch.flatMap((r) => (r.kind === 'evidence' ? [r.record as unknown as Fields] : []));
const eventsIn = (batch: readonly JournalRecord[]): Fields[] => batch.flatMap((r) => (r.kind === 'event' ? [r.event as Fields] : []));
/** The batch that writes `key` with `status`. */
const batchWriting = (all: readonly (readonly JournalRecord[])[], key: string, status: string): readonly JournalRecord[] => {
  const found = all.filter((b) => b.some((r) => r.kind === 'state' && r.key === key && (r.value as { status?: unknown } | null)?.status === status));
  expect(found).toHaveLength(1);
  return found[0]!;
};

/** `issue_refund`'s run outlives its copy (a long handler timeout), and its dead letters are kept 3 days. */
const LONG_RUN = {
  ...RULEBOOK_GATE,
  tools: {
    ...RULEBOOK_GATE.tools,
    issue_refund: { ...RULEBOOK_GATE.tools['issue_refund'], handlerTimeoutMs: 600_000, deadLetter: { role: 'ops', overrideRole: 'ops-lead', retentionDays: 3 } },
  },
} as Rulebook;

describe('a run still going at a switch (20-FIX-1)', () => {
  it('a content-key switch marks a run still going as the sweep\'s copy_died does: the execution uncertain (errorClass switch), its uncertain record (hold.switch) and one hold.uncertain event in the batch that changes it, the tool\'s retention; the journal verifies', async () => {
    const h = await home();
    const first = await startGate(h, { keys: before(), rulebook: LONG_RUN });
    first.hang('issue_refund');
    const handle = await first.planHandle();
    // To compare with: a run whose copy died, which the sweep finds past its deadline (copy_died).
    const died = await first.held('issue_refund', { invoice_id: 'inv-1', amount: 12_000, plan_handle: handle });
    expect(await first.decide(BOB, died)).toEqual({ ok: true, status: 'executing' });
    first.advance(700_000);
    await first.sweep();
    const diedHold = (await first.record(died))!;
    expect(diedHold.executions.at(-1)).toMatchObject({ outcome: 'uncertain', errorClass: 'copy_died' });
    // The subject: a run still going when its copy stops; the next start switches the content key.
    const running = await first.held('issue_refund', { invoice_id: 'inv-2', amount: 13_000, plan_handle: handle });
    expect(await first.decide(BOB, running)).toEqual({ ok: true, status: 'executing' });
    await first.crash();
    const at = h.clock.t;
    // Two closings: the run (weighing 2: the hold and its record) and the plan; two items a batch is one each.
    const g = await startGate(h, { keys: contentSwitched(), rulebook: LONG_RUN, batchItems: 2 });
    expect(g.switched).toMatchObject({ closed: 2, closingBatches: 2, unrecorded: 0 });
    const hold = (await g.record(running, ring(C1)))!;
    expect(hold).toMatchObject({ status: 'uncertain', deadLetterUntil: at + 3 * DAY });
    expect(hold.executions).toHaveLength(1);
    expect(hold.executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'switch' });
    expect(hold.executions[0]).not.toHaveProperty('finishedAt');
    // The operator sees the dead letter and why.
    const view = (await g.gate.approvals.deadLetter(OPS, running))!;
    expect(view).toMatchObject({ status: 'uncertain', deadLetterUntil: at + 3 * DAY });
    expect(view.executions.at(-1)).toMatchObject({ outcome: 'uncertain', errorClass: 'switch' });
    expect(g.calls).toHaveLength(0);
    await g.close();
    first.release();

    const all = await batches(h.dir);
    // The change, its record and its event in one batch, under the old setting: before the switch's checkpoint.
    const batch = batchWriting(all, holdKeyOf(ring(C1), running), 'uncertain');
    const records = evidenceIn(batch).filter((r) => r['holdId'] === running);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record).toMatchObject({ phase: 'uncertain', outcome: 'allow', rulesFired: ['hold.uncertain', 'hold.switch'], holdId: running, ts: at, facts: hold.facts });
    expect(record['decisionId']).toMatch(/^swt_[A-Za-z0-9_-]{22}\.uncertain$/);
    expect(record['argHash']).toBe(hold.contentHash);
    expect(eventsIn(batch)).toEqual([expect.objectContaining({ type: 'hold.uncertain', holdId: running, kind: 'call', status: 'uncertain', at })]);
    const switchAt = all.findIndex((b) => evidenceIn(b).some((r) => r['phase'] === 'checkpoint' && r['reason'] === 'switch'));
    expect(all.indexOf(batch)).toBeLessThan(switchAt);
    // One hold.uncertain event for it in the whole journal, and one uncertain record.
    expect(all.flatMap(eventsIn).filter((e) => e['holdId'] === running && e['type'] === 'hold.uncertain')).toHaveLength(1);
    expect(all.flatMap(evidenceIn).filter((r) => r['holdId'] === running && r['phase'] === 'uncertain')).toHaveLength(1);
    // The same record the sweep wrote for the dead copy's run, but for its cause and its decision.
    const diedBatch = batchWriting(all, holdKeyOf(ring(C1), died), 'uncertain');
    const diedRecord = evidenceIn(diedBatch).find((r) => r['holdId'] === died)!;
    expect(diedRecord['rulesFired']).toEqual(['hold.uncertain', 'hold.copy_died']);
    expect(eventsIn(diedBatch)).toEqual([expect.objectContaining({ type: 'hold.uncertain', holdId: died })]);
    // The sweep keeps its dead letter for the tool's retention too (3 days), as the switch does.
    expect(diedHold.deadLetterUntil).toBe((diedRecord['ts'] as number) + 3 * DAY);
    expect(Object.keys(record).sort()).toEqual(Object.keys(diedRecord).sort());
    for (const field of ['v', 'phase', 'outcome', 'principalKey', 'role', 'tool', 'planId', 'policyHash']) expect(record[field]).toEqual(diedRecord[field]);
    // The journal and its evidence chain verify.
    const { chain, verifyExit, verifyErr } = await journalEvidence(h, before());
    expect(chain).toMatchObject({ ok: true, setting: { contentKeyId: 'c2' } });
    expect([verifyExit, verifyErr]).toEqual([0, '']);
  });

  it('through serve.ts: the record passes the manifest\'s evidence profile (minimal: no facts), and the dead letter keeps the rulebook\'s retention for its tool', async () => {
    const h = await home();
    const { second, holdId, release } = await aRunAtSwitch(h, 'c2');
    expect(second.journal!.switched()).toMatchObject({ to: { contentKeyId: 'c2' }, unrecorded: 0 });
    const hold = (await second.journal!.store()!.get<CallHoldRecord>(holdKeyOf(ring(C1), holdId)))!.value;
    expect(hold.status).toBe('uncertain');
    expect(hold.executions.at(-1)).toMatchObject({ outcome: 'uncertain', errorClass: 'switch' });
    expect(hold.facts).not.toBeNull();
    await second.handle.destroy({ timeoutMs: 0 });
    await second.journal?.close();
    release();

    const batch = batchWriting(await batches(h.dir), holdKeyOf(ring(C1), holdId), 'uncertain');
    const record = evidenceIn(batch).find((r) => r['holdId'] === holdId)!;
    expect(record).toMatchObject({ phase: 'uncertain', rulesFired: ['hold.uncertain', 'hold.switch'], facts: null, tool: 'refund' });
    expect(record).not.toHaveProperty('upstream');
    expect(hold.deadLetterUntil).toBe((record['ts'] as number) + 2 * DAY);
    expect(eventsIn(batch)).toEqual([expect.objectContaining({ type: 'hold.uncertain', holdId })]);
    expect(h.logs.filter((l) => l.includes('without an evidence record'))).toEqual([]);
  }, 60_000);

  it('through serve.ts: a run closed without its record (the old content key not loaded) is still a dead letter, and the operator is told once on stderr', async () => {
    const h = await home();
    const { second, holdId, release } = await aRunAtSwitch(h, 'c2-alone');
    const report = second.journal!.switched()!;
    expect(report).toMatchObject({ to: { contentKeyId: 'c2' }, unrecorded: 1 });
    const hold = (await second.journal!.store()!.get<CallHoldRecord>(holdKeyOf(ring(C1), holdId)))!.value;
    expect(hold.status).toBe('uncertain');
    expect(hold.executions.at(-1)).toMatchObject({ outcome: 'uncertain', errorClass: 'switch' });
    await second.handle.destroy({ timeoutMs: 0 });
    await second.journal?.close();
    release();

    const batch = batchWriting(await batches(h.dir), holdKeyOf(ring(C1), holdId), 'uncertain');
    expect(evidenceIn(batch).filter((r) => r['phase'] === 'uncertain')).toEqual([]);
    // The fallback keeps the tool's retention too (2 days), not the default 7; a day either way absorbs clock steps.
    expect(hold.deadLetterUntil).toBeGreaterThan(Date.now() + DAY);
    expect(hold.deadLetterUntil).toBeLessThan(Date.now() + 3 * DAY);
    expect(h.logs.filter((l) => l.includes('without an evidence record'))).toEqual([unrecordedSwitchWarning(report)]);
    expect(unrecordedSwitchWarning(report)).toBe(
      'MCPack: warning: the hash or key switch closed 1 running hold without an evidence record ' +
        '(the old content key "c1" isn\'t loaded, or the record couldn\'t be built).',
    );
  }, 60_000);

  for (const loaded of [true, false]) {
    it(`a run that an earlier change of the principal key left under the older one, at a switch of both keys: ${loaded ? 'recorded with the old principal key loaded' : 'closed without its record without it, and the line names that key'}`, async () => {
      const h = await home();
      const P3 = key('p3');
      const R2 = key('r2');
      const first = await startGate(h, { keys: before(), rulebook: LONG_RUN });
      first.hang('issue_refund');
      const running = await first.held('issue_refund', { invoice_id: 'inv-1', amount: 12_000, plan_handle: await first.planHandle() });
      expect(await first.decide(BOB, running)).toEqual({ ok: true, status: 'executing' });
      await first.crash();
      // p1 to p2 without the request key: the hold's request can't be opened, so its pseudonym stays under p1.
      const second = await startGate(h, { keys: { content: ring(C1), principal: ring(P2, [P1]), request: ring(R2) }, rulebook: LONG_RUN });
      expect(second.switched).toMatchObject({ recomputed: 0, notRecomputed: 1 });
      await second.close();
      const third = await startGate(h, { keys: { content: ring(C2, [C1]), principal: loaded ? ring(P3, [P2]) : ring(P3), request: ring(R2, [R1]) }, rulebook: LONG_RUN });
      await third.close();
      first.release();
      expect(third.switched).toMatchObject({ from: { contentKeyId: 'c1', principalKeyId: 'p2' }, to: { contentKeyId: 'c2', principalKeyId: 'p3' }, unrecorded: loaded ? 0 : 1 });
      if (!loaded) {
        expect(unrecordedSwitchWarning(third.switched!)).toBe(
          'MCPack: warning: the hash or key switch closed 1 running hold without an evidence record ' +
            '(the old content key "c1" or the old principal key "p2" isn\'t loaded, or the record couldn\'t be built).',
        );
      }
    });
  }

  it('the operator line counts the holds it names', () => {
    const report = { from: S384, to: { ...S384, contentKeyId: 'c2' }, closed: 3, closingBatches: 1, carried: 0 };
    expect(unrecordedSwitchWarning({ ...report, unrecorded: 2 })).toBe(
      'MCPack: warning: the hash or key switch closed 2 running holds without an evidence record ' +
        '(the old content key "c1" isn\'t loaded, or the record couldn\'t be built).',
    );
  });
});

/**
 * A run on approval still going when its copy stops, as after a crash (the first copy, content key c1), and the
 * next start, which switches the content key: to c2 with c1 retired, or to c2 alone (c1 not loaded).
 */
async function aRunAtSwitch(h: JournalHome, next: 'c2' | 'c2-alone'): Promise<{ second: Assembled; holdId: string; release: () => void }> {
  const table = lockTable();
  let entered = 0;
  let release!: () => void;
  const latch = new Promise<void>((resolve) => (release = resolve));
  const handler = async (): Promise<string> => {
    entered += 1;
    await latch;
    return 'done';
  };
  const first = await servedHolding(h, table, 1, 'c1', handler);
  expect((await first.gate.callTool(first.stdioPrincipal, 'refund', { invoice: 'inv_1' }, signal())).isError).not.toBe(true);
  const approver = separateApprover();
  const [pending] = (await first.handle.approvals.list(approver)).holds;
  const holdId = pending!.holdId;
  expect(await first.handle.approvals.decide(approver, holdId, { decision: 'approve', statementDigest: pending!.statementDigest })).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(entered).toBe(1), { timeout: 30_000 });
  await first.handle.destroy({ timeoutMs: 0 });
  await first.journal?.close();
  return { second: await servedHolding(h, table, 2, next, handler), holdId, release };
}

/** A refund held for a separate approver, whose run outlives its copy; dead letters kept 2 days; the `minimal` profile. */
const HELD_REFUND = {
  version: 1,
  planApproverRole: 'approver',
  planCaps: {},
  tools: {
    refund: {
      needsPlan: false,
      effect: 'refund an invoice',
      hold: { approvalThreshold: 0, approverRole: 'approver' },
      sideEffects: 'once',
      handlerTimeoutMs: 600_000,
      deadLetter: { role: 'approver', retentionDays: 2 },
    },
  },
} as Rulebook;

/** A served copy of {@link HELD_REFUND} over `h`'s journal, with the shared lock table's provider. */
async function servedHolding(
  h: JournalHome,
  table: ReturnType<typeof lockTable>,
  generation: number,
  content: 'c1' | 'c2' | 'c2-alone',
  handler: () => Promise<string>,
): Promise<Assembled> {
  const tools = [
    { name: 'refund', description: 'Refund an invoice', inputSchema: { type: 'object', properties: { invoice: { type: 'string', maxLength: 16 } } }, handler },
  ] as BuildToolDefinition[];
  const file = join(h.root, `manifest-held-${generation}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      mcpackManifest: 1,
      deployment: { id: 'sw-fix1', generation },
      evidence: { profile: 'minimal' },
      hooks: {},
      rulebook: HELD_REFUND,
      tools: tools.map((t) => manifestToolEntry(t, 'local')),
    }),
  );
  const config: MCPackConfig = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } },
    defaultRole: 'agent',
    keys: keyConfig(content),
    manifest: { file, hash: loadManifest(file).hash },
    journal: { dir: h.dir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
    // B-21A-4: enforce mode has no developer approver; a separate, verified approver decides.
    roleMapping: separateApproverMapping('approver'),
  };
  const assembled = assembleEnforcing(config, {
    ...createBuildBackend(tools),
    serverInfo: { name: 'sw-fix1', version: '1.0.0' },
    journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked', locks: table.provider(), presenceWaitMs: 2_000, compactionTimers: false },
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, log: (line: string) => h.logs.push(line) },
  });
  const started = await startAssembled(assembled);
  cleanups.push(() => started.handle.destroy({ timeoutMs: 0 }));
  return started;
}

// ─── T-C6: the sink verifies its own chain ───────────────────────────────────

/** A reference compare-and-append checkpoint store. */
function checkpointStore(): CheckpointStore & { held: Checkpoint[] } {
  const s = {
    location: 'remote' as const,
    destination: 'test:switch',
    held: [] as Checkpoint[],
    async latest() {
      return s.held[s.held.length - 1] ?? null;
    },
    async append(cp: Checkpoint) {
      const verdict = appendVerdict(s.held[s.held.length - 1] ?? null, cp);
      if (verdict === 'append') s.held.push(cp);
      return verdict === 'conflict' ? ({ ok: false, conflict: true } as never) : ({ ok: true } as never);
    },
  };
  return s;
}

describe('the sink verifies its own chain', () => {
  it('T-C6: from the sink\'s records alone, evidenceSeq is contiguous and each evidencePrev matches across a compaction and a hash-method switch; a deleted, reordered or edited record is detected; the latest checkpoint\'s evidenceHead equals the sink\'s record at its evidenceSeq', async () => {
    const h = await home();
    const cps = checkpointStore();
    const sink: Record<string, unknown>[] = [];
    const drainTo = async (s: FileStateStore): Promise<void> => {
      const last = (sink.at(-1)?.['seq'] as number | undefined) ?? 0;
      for (const r of await s.readAfter(last, { limit: 1_000_000 })) if (r.kind === 'evidence') sink.push(r.record as unknown as Record<string, unknown>);
    };
    const open = async (setting: HashSetting, switching = false): Promise<FileStateStore> => {
      const anchor = await readStartupAnchor({ store: cps, deployment: 'd', declared: true });
      const s = storeOf(h, setting, { startupCheck: anchor });
      await s.open(switching ? { switching } : {});
      if (switching) await runStartupSwitch(s, { now: () => s.clock.now() });
      await anchor.extend({ commit: (put) => s.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
      if (switching) await s.writeWriterRecord();
      return s;
    };
    const clock = async (s: FileStateStore, n: number): Promise<void> => {
      for (let i = 0; i < n; i += 1) {
        const r = buildClockEvidence({ clock: { event: 'raised', wall: T0, highWater: T0 + i, stepMs: 6_000 }, policyHash: POLICY });
        expect(await s.commit({ put: { [evidenceKey(r)]: r } })).toEqual({ ok: true });
      }
    };
    let s = await open(S384);
    await clock(s, 3);
    await drainTo(s);
    // A compaction (the sink has everything), then more evidence.
    expect(await s.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: sink.length, seq: sink.at(-1)!['seq'] } } })).toEqual({ ok: true });
    h.clock.t += DAY;
    const duty = createCompactionDuty({ store: s, checkpoints: cps, deployment: 'd', subscribers: () => [], gateNow: () => s.clock.now(), policyHash: POLICY, timers: false });
    duty.start({ fence: () => ({}) } as unknown as DutyHandle);
    await duty.tick();
    expect(s.journalMetrics().compactions).toBe(1);
    await clock(s, 2);
    await drainTo(s);
    await s.close();
    // A hash-method switch at the next start, then more.
    const S512 = { ...S384, alg: 'sha512' as const };
    s = await open(S512, true);
    await clock(s, 2);
    await drainTo(s);
    await s.close();

    const result = verifyEvidenceChain(sink, { setting: S384 });
    expect(result).toMatchObject({ ok: true, records: sink.length, setting: S512 });
    expect(sink.map((r) => r['evidenceSeq'])).toEqual(sink.map((_, i) => i + 1));
    expect(sink.some((r) => r['reason'] === 'restatement')).toBe(true);
    expect(sink.some((r) => r['reason'] === 'switch')).toBe(true);
    // Tampering at the sink.
    expect(verifyEvidenceChain([...sink.slice(0, 3), ...sink.slice(4)], { setting: S384 }).ok).toBe(false);
    expect(verifyEvidenceChain([sink[1], sink[0], ...sink.slice(2)], { setting: S384 }).ok).toBe(false);
    expect(verifyEvidenceChain(sink.map((r, i) => (i === 2 ? { ...r, ts: (r['ts'] as number) + 1 } : r)), { setting: S384 }).ok).toBe(false);
    // The latest checkpoint names the sink's record at its evidenceSeq.
    const latest = cps.held.at(-1)!;
    expect(sink[latest.evidenceSeq - 1]!['hash']).toBe(latest.evidenceHead);
    expect(latest.setting).toEqual(S512);
  });
});

// ─── T-M5 (switch form), through serve.ts ────────────────────────────────────

const RULEBOOK = { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'approver', planCaps: {} } as Rulebook;
const TOOLS = (): BuildToolDefinition[] =>
  [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} }, handler: () => 'pong' }] as BuildToolDefinition[];

/** The deployment keys: content key c1, c2 with c1 retired, or c2 alone (c1 not loaded). */
function keyConfig(content: 'c1' | 'c2' | 'c2-alone'): DeploymentKeysConfig {
  const k = (id: string, bytes: Uint8Array) => ({ id, key: bytes });
  return {
    request: { active: k('r1', R1.key) },
    requestState: { active: k('s1', S1) },
    content: content === 'c1' ? { active: k('c1', C1.key) } : content === 'c2' ? { active: k('c2', C2.key), retired: [k('c1', C1.key)] } : { active: k('c2', C2.key) },
    webhook: { active: k('w1', W1) },
    principal: { active: k('p1', P1.key) },
  };
}
const S1 = new Uint8Array(randomBytes(32));
const W1 = new Uint8Array(randomBytes(32));

/** A served copy over `dir`, with the shared lock table's provider. */
async function served(
  h: JournalHome,
  table: ReturnType<typeof lockTable>,
  generation: number,
  content: 'c1' | 'c2',
  io: Record<string, unknown> = {},
  evidence: Record<string, unknown> = {},
): Promise<Assembled> {
  const file = join(h.root, `manifest-${generation}.json`);
  writeFileSync(
    file,
    JSON.stringify({ mcpackManifest: 1, deployment: { id: 'sw15', generation }, evidence: { profile: 'facts' }, hooks: {}, rulebook: RULEBOOK, tools: TOOLS().map((t) => manifestToolEntry(t, 'local')) }),
  );
  const config: MCPackConfig = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } },
    defaultRole: 'agent',
    keys: keyConfig(content),
    manifest: { file, hash: loadManifest(file).hash },
    journal: { dir: h.dir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
    ...(Object.keys(evidence).length === 0 ? {} : { evidence: evidence as never }),
  };
  const assembled = assembleEnforcing(config, {
    ...createBuildBackend(TOOLS()),
    serverInfo: { name: 'sw15', version: '1.0.0' },
    journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked', locks: table.provider(), presenceWaitMs: 2_000, compactionTimers: false, ...io },
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, log: (line: string) => h.logs.push(line) },
  });
  const started = await startAssembled(assembled);
  cleanups.push(async () => {
    started.handle.destroy();
    await started.journal?.close();
  });
  return started;
}

const stop = async (a: Assembled): Promise<void> => {
  a.handle.destroy();
  await a.journal?.close();
};
const ping = async (a: Assembled): Promise<string> => JSON.stringify(await a.gate.callTool(a.stdioPrincipal, 'ping', {}, signal()));

describe('T-M5 (switch form): switches with several copies', () => {
  it('T-M5: a switch with another copy running is refused; with every copy stopped it runs; a later copy with the old setting refuses', async () => {
    const h = await home();
    const table = lockTable();
    const a = await served(h, table, 1, 'c1');
    await expect(served(h, table, 2, 'c2', { switchWaitMs: 50 })).rejects.toThrow(SWITCH_NEEDS_ALONE);
    // The refused copy wrote nothing, and the running one goes on.
    expect(await ping(a)).toContain('pong');
    expect((await readJournalSetting(join(h.dir, JOURNAL_FILE), createFileOps()))?.contentKeyId).toBe('c1');
    await stop(a);
    const b = await served(h, table, 2, 'c2');
    expect(b.journal!.switched()).toMatchObject({ to: { contentKeyId: 'c2' } });
    expect(await ping(b)).toContain('pong');
    // No checkpoint store answered in time? The default file sink keeps local checkpoints: the switch is anchored.
    expect(h.logs.some((l) => l.includes("isn't anchored outside"))).toBe(false);
    await stop(b);
    // A later copy with the old setting refuses (its configuration is older, and its key is retired).
    await expect(served(h, table, 2, 'c1')).rejects.toThrow(/retired by an earlier switch|generation|another configuration/);
    expect(unanchoredSwitchWarning({ from: S384, to: { ...S384, contentKeyId: 'c2' }, closed: 0, closingBatches: 0, carried: 0 })).toContain("isn't anchored outside the journal");
  });

  it('T-M5: two copies needing the switch at once never deadlock and both start: one switches, the other re-reads the setting on a busy retry and keeps serving, without the failed state', async () => {
    const h = await home();
    const table = lockTable();
    const a = await served(h, table, 1, 'c1');
    expect(await ping(a)).toContain('pong');
    await stop(a);
    const [b, c] = await Promise.all([served(h, table, 2, 'c2'), served(h, table, 2, 'c2')]);
    const switched = [b, c].filter((x) => x.journal!.switched() !== undefined);
    expect(switched).toHaveLength(1);
    for (const copy of [b, c]) {
      expect(await ping(copy)).toContain('pong');
      await copy.journal!.store()!.catchUp();
      expect(copy.journal!.store()!.journalMetrics().state).toBe('ok');
    }
    // Calls from both copies after the switch: still no failed state ("changed hash setting" never trips).
    expect(await ping(b)).toContain('pong');
    await c.journal!.store()!.catchUp();
    expect(c.journal!.store()!.journalMetrics().state).toBe('ok');
    expect(h.logs.filter((l) => l.includes('stopped writing the journal'))).toEqual([]);
    await stop(b);
    await stop(c);
  });

  it('21A-fix1: over the real lock files (I-worker, no injected locks), a served copy restarted with a new content key switches and serves: the refused first open hands the write lock back before the store the switch reopens takes it', async () => {
    const h = await home();
    const table = lockTable();
    // `locks: undefined` replaces the shared table: serve.ts opens the journal's own lock files.
    const real = { locks: undefined };
    const a = await served(h, table, 1, 'c1', real);
    expect(await ping(a)).toContain('pong');
    await stop(a);
    const b = await served(h, table, 2, 'c2', real);
    expect(b.journal!.switched()).toMatchObject({ from: { contentKeyId: 'c1' }, to: { contentKeyId: 'c2' } });
    expect(await ping(b)).toContain('pong');
    expect(b.journal!.store()!.journalMetrics().state).toBe('ok');
    await stop(b);
    expect((await readJournalSetting(join(h.dir, JOURNAL_FILE), createFileOps()))?.contentKeyId).toBe('c2');
    expect((await records(h)).length).toBeGreaterThan(0);
  });

  it('T-M5: a running copy that sees a switch another process wrote stops writing (the failed state)', async () => {
    const h = await home();
    const running = storeOf(h, S384);
    await running.open();
    // A process that ignored the presence lock switches under it.
    const rogue = storeOf(h, { ...S384, contentKeyId: 'c2' });
    await rogue.open({ switching: true });
    await runStartupSwitch(rogue, { now: () => T0 });
    await rogue.writeWriterRecord();
    await rogue.close();
    await running.catchUp();
    expect(running.journalMetrics().state).toBe('failed');
    expect(h.logs.some((l) => l.includes("hash setting changed under this copy"))).toBe(true);
    await running.close();
  });

  it('the presence lock for a switch: exclusive when free, "switched" once another copy switched, the refusal past the deadline', async () => {
    const table = lockTable();
    const mine = table.provider();
    const other = table.provider();
    expect(other.tryShared('presence')).toBe(true);
    let reads = 0;
    const setting = { ...S384, contentKeyId: 'c2' };
    const sleeps: number[] = [];
    const got = await takePresenceForSwitch(mine, {
      setting,
      readSetting: async () => (++reads >= 3 ? setting : S384),
      sleep: async (ms) => void sleeps.push(ms),
      random: () => 0.5,
    });
    expect([got, reads, sleeps]).toEqual(['switched', 3, [100, 100]]);
    await expect(takePresenceForSwitch(mine, { setting, readSetting: async () => null, waitMs: 250, sleep: async () => undefined, random: () => 0 })).rejects.toThrow(SWITCH_NEEDS_ALONE);
    other.release('presence');
    expect(await takePresenceForSwitch(mine, { setting, readSetting: async () => S384 })).toBe('exclusive');
    expect(await readJournalSetting('/nonexistent/journal', createFileOps())).toBeNull();
    void KEPT_FILE;
    void COMPACTION_KEY;
  });
});

describe('21A-fix1: a store opened again after SwitchNeededError, over the real lock files', () => {
  it('the refused open leaves no worker and no descriptor of the write lock file; the store opens again with switching and switches, one worker at a time; a second store while that worker lives is still refused', async () => {
    const h = await home();
    const locks = await openJournalLocks(h.dir, { probe: async () => 'blocked' });
    cleanups.push(async () => locks.close());
    const file = join(locks.dir, 'write.lock');
    /** This process's descriptors of the write lock file (Linux: /proc/self/fd); elsewhere nothing is checked. */
    const expectDescriptors = (n: number): void => {
      if (process.platform !== 'linux') return;
      const target = realpathSync(file);
      const fds = readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return realpathSync(join('/proc/self/fd', fd)) === target;
        } catch {
          return false;
        }
      });
      expect(fds).toHaveLength(n);
    };
    const first = storeOf(h, S384, { locks });
    await first.open();
    expect(await first.commit({ put: { k: 1 } })).toEqual({ ok: true });
    expectDescriptors(1);
    await first.close();
    expectDescriptors(0);
    const next = { ...S384, contentKeyId: 'c2' };
    const switching = storeOf(h, next, { locks });
    await expect(switching.open()).rejects.toBeInstanceOf(SwitchNeededError);
    // Its worker exited and handed the file back: nothing in this process has it open, and the lock is free.
    expectDescriptors(0);
    expect(await probeExclusiveInChild(file)).toBe('acquired');
    // The same store opens again (19-15), its own worker taking the file.
    await switching.open({ switching: true });
    expect(switching.switchPending).toBe(true);
    expectDescriptors(1);
    // While that worker lives, a second store on these lock files can't hand the file over again.
    await expect(storeOf(h, next, { locks }).open({ switching: true })).rejects.toThrow(/already handed over/);
    expectDescriptors(1);
    expect((await runStartupSwitch(switching, { now: () => T0 })).to).toEqual(next);
    await switching.writeWriterRecord();
    expect(await switching.commit({ put: { k: 2 } })).toEqual({ ok: true });
    await switching.close();
    expectDescriptors(0);
    expect(await probeExclusiveInChild(file)).toBe('acquired');
    expect((await readJournalSetting(join(h.dir, JOURNAL_FILE), createFileOps()))?.contentKeyId).toBe('c2');
    expect((await records(h)).length).toBeGreaterThan(0);
  });
});

describe('21A-02: readJournalSetting refuses a newer format', () => {
  it('a journal with a batch of a newer format is refused with the newer-version text, not read as the setting before it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcpack-sw-newer-'));
    try {
      const { bytes } = withNewerBatch(smallJournal(2), 4);
      writeFileSync(join(dir, 'journal'), bytes);
      await expect(readJournalSetting(join(dir, 'journal'), createFileOps())).rejects.toThrow(
        'MCPack: the journal was written by a newer version of MCPack (format 4); this version reads formats 1, 2 and 3. Upgrade this copy or stop it.',
      );
      // Without the newer batch, the same journal reads its setting.
      writeFileSync(join(dir, 'journal'), smallJournal(2).bytes());
      expect((await readJournalSetting(join(dir, 'journal'), createFileOps()))?.alg).toBe('sha384');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ─── Edges ───────────────────────────────────────────────────────────────────

describe('switch: edges', () => {
  const oldTag = (fill: string) => `hmac-sha384:c1:${fill.repeat(96).slice(0, 96)}`;

  it('closing and carrying: pending plan holds expire, running calls become dead letters, closed plans and unreadable items are left; an item carried by an earlier switch stays listed once', async () => {
    const h = await home();
    const s = storeOf(h, S384);
    await s.open();
    await expect(runStartupSwitch(s, { now: () => T0 })).rejects.toThrow('no startup switch is pending');
    const put = {
      'hold/a': 'unreadable',
      'hold/b': { kind: 'plan', status: 'pending', contentHash: oldTag('1') },
      'hold/c': { kind: 'plan', status: 'approved', contentHash: oldTag('2') },
      'hold/d': { kind: 'call', status: 'executing', contentHash: oldTag('3') },
      'hold/e': { kind: 'call', status: 'uncertain', contentHash: oldTag('4') },
      'plan/x': { v: 1, id: 'pln_x', status: 'closed' },
      'plan/y': 'unreadable',
      [`rolling/${oldTag('5')}`]: 'not a window',
      [`rolling/${oldTag('6')}`]: { v: 1, buckets: [[T0, 1, 0]], windowSeconds: 0 },
      [`admission/${oldTag('7')}`]: { open: [], holds: [T0 + 1], aboveCap: [], unused: [] },
      [`admission/${oldTag('8')}`]: { open: [], holds: [], aboveCap: [], unused: [] },
    };
    expect(await s.commit({ put })).toEqual({ ok: true });
    await s.close();
    const C2S = { ...S384, contentKeyId: 'c2' };
    const sw = storeOf(h, C2S);
    await sw.open({ switching: true });
    const report = await runStartupSwitch(sw, { now: () => T0 });
    expect(report).toMatchObject({ closed: 2, carried: 4, unrecorded: 1 });
    expect((await sw.get('hold/b'))?.value).toMatchObject({ status: 'expired' });
    expect((await sw.get('hold/c'))?.value).toMatchObject({ status: 'approved' });
    expect((await sw.get('hold/d'))?.value).toMatchObject({ status: 'uncertain', deadLetterUntil: expect.any(Number) });
    const carried = Object.keys((await sw.get<{ items: object }>(CARRIED_KEY))!.value.items);
    expect(carried).toEqual(['admission/' + oldTag('7'), 'hold/d', 'hold/e', `rolling/${oldTag('6')}`].sort());
    await sw.writeWriterRecord();
    await sw.close();
    // A second content-key switch: the dead letters are listed already (under c1), and stay so.
    const C3S = { ...S384, contentKeyId: 'c3' };
    const again = storeOf(h, C3S);
    await again.open({ switching: true });
    const second = await runStartupSwitch(again, { now: () => T0 });
    expect(second.carried).toBe(0);
    const items = (await again.get<{ items: Record<string, HashSetting> }>(CARRIED_KEY))!.value.items;
    expect(items['hold/e']).toEqual(S384);
    await again.writeWriterRecord();
    await again.close();
  });

  it('20-FIX-1: a running call whose record can\'t be made (a hold ID that doesn\'t open, the old content key not loaded) is still closed with its tool\'s retention, its running execution marked switch, and counted', async () => {
    const run = { id: 'exe_1', outcome: 'running' };
    const holds = {
      'hold/a': { kind: 'call', status: 'executing', tool: 'issue_refund', contentHash: oldTag('1'), executions: [{ id: 'exe_0', outcome: 'uncertain', errorClass: 'handler_timeout' }, run] },
      'hold/b': { kind: 'call', status: 'executing', tool: 'note', contentHash: oldTag('2'), sealedId: { ct: 'x' }, executions: [{ id: 'exe_2', outcome: 'completed' }] },
    };
    for (const content of [ring(C2, [C1]), ring(C2)]) {
      const h = await home();
      const s = storeOf(h, S384);
      await s.open();
      expect(await s.commit({ put: holds })).toEqual({ ok: true });
      await s.close();
      const sw = storeOf(h, { ...S384, contentKeyId: 'c2' });
      await sw.open({ switching: true });
      const report = await runStartupSwitch(sw, {
        now: () => T0,
        keys: { content, principal: ring(P1), request: ring(R1) },
        deadLetterMs: (tool) => (tool === 'issue_refund' ? DAY : 2 * DAY),
      });
      expect(report).toMatchObject({ closed: 2, unrecorded: 2 });
      expect((await sw.get('hold/a'))?.value).toEqual({
        ...holds['hold/a'],
        status: 'uncertain',
        deadLetterUntil: T0 + DAY,
        executions: [holds['hold/a'].executions[0], { ...run, outcome: 'uncertain', errorClass: 'switch' }],
      });
      // An execution that isn't running is left as it is.
      expect((await sw.get('hold/b'))?.value).toEqual({ ...holds['hold/b'], status: 'uncertain', deadLetterUntil: T0 + 2 * DAY });
      expect((await records(h)).filter((r) => r.kind === 'evidence' && r.record.phase === 'uncertain')).toEqual([]);
      await sw.writeWriterRecord();
      await sw.close();
    }
  });

  it('a principal-key switch recomputes what it can: a hold without a pseudonym, or already under the new key, is left; one whose request is gone or doesn\'t open is counted', async () => {
    const h = await home();
    const s = storeOf(h, S384);
    await s.open();
    const sealed = { ct: 'x' };
    expect(
      await s.commit({
        put: {
          'hold/a': { kind: 'call', status: 'pending', contentHash: oldTag('1') },
          'hold/b': { kind: 'call', status: 'pending', contentHash: oldTag('2'), principalKey: `hmac-sha384:p2:${'9'.repeat(96)}` },
          'hold/c': { kind: 'call', status: 'pending', contentHash: oldTag('3'), principalKey: `hmac-sha384:p1:${'9'.repeat(96)}`, sealedId: sealed },
        },
      }),
    ).toEqual({ ok: true });
    await s.close();
    const P2S = { ...S384, principalKeyId: 'p2' };
    const sw = storeOf(h, P2S);
    await sw.open({ switching: true });
    const report = await runStartupSwitch(sw, { now: () => T0, keys: { content: ring(C1), principal: ring(P2, [P1]), request: ring(R1) } });
    expect(report).toMatchObject({ closed: 0, recomputed: 0, notRecomputed: 1 });
    await sw.writeWriterRecord();
    await sw.close();
  });

  const RETIRING: readonly [string, Partial<HashSetting>][] = [['a retired content key', { contentKeyId: 'c2' }], ['the hash method before', { alg: 'sha512' }]];
  describe.each(RETIRING)('a principal-key switch over a hold under %s, its request still there', (_, retiring) => it.each<[string, Fields, boolean]>([
    ['a waiting call hold', {}, false],
    ['a dead letter that is not on the carried list', { status: 'uncertain' }, false],
    ['an approved v: 1 call hold', { status: 'approved' }, false],
    ['an expired plan hold', { kind: 'plan', status: 'expired' }, true],
    ['an approved plan hold', { kind: 'plan', status: 'approved' }, true],
    ['a closed call hold', { status: 'closed' }, true],
  ])('%s', async (_, change, starts) => {
    const h = await home();
    const table = lockTable();
    const first = await servedHolding(h, table, 1, 'c1', async () => 'done');
    await first.gate.callTool(first.stdioPrincipal, 'refund', { invoice: 'inv_1' }, signal());
    const files = first.journal!.store()!;
    for await (const [at, found] of files.scan('hold/')) {
      expect(await files.commit({ expect: { [at]: found.version }, put: { [at]: { ...(found.value as Fields), ...change } } })).toMatchObject({ ok: true });
    }
    await stop(first);
    // A change that closed nothing.
    const identity = { generation: 2, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' } as const;
    const c2 = storeOf(h, { ...S384, ...retiring }, { identity });
    await c2.open({ switching: true });
    await c2.announceSwitch({ carried: null });
    await c2.writeWriterRecord();
    await c2.close();
    const sw = storeOf(h, { ...S384, ...retiring, principalKeyId: 'p2' }, { identity });
    await sw.open({ switching: true });
    const switched = runStartupSwitch(sw, { now: () => T0, keys: { content: ring(C2, [C1]), principal: ring(P2, [P1]), request: ring(R1) } });
    if (starts) expect(await switched).toMatchObject({ recomputed: 0, notRecomputed: 1 });
    else await expect(switched).rejects.toThrow("couldn't recompute the holds' pseudonyms (record_invalid)");
    await sw.close();
  }));

  it('admission counters carried across a content-key switch: the person\'s pending holds still count, so a rotation never frees an admission limit', async () => {
    const h = await home();
    const limited = (pendingHolds: number): Rulebook =>
      ({ ...RULEBOOK_GATE, admission: { openPlans: 10, pendingHolds, perMinute: 60, burst: 10, deploymentWide: 1_000 } }) as Rulebook;
    let g = await startGate(h, { keys: before(), rulebook: limited(1) });
    const handle = await g.planHandle();
    await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: handle });
    await g.close();
    g = await startGate(h, { keys: contentSwitched(), rulebook: limited(1) });
    const fresh = await g.planHandle();
    // The old pending hold was closed by the switch, but its admission instant is carried: one pending hold is the limit.
    const refused = await g.call(ALICE, 'issue_refund', { invoice_id: 'inv-2', amount: 15_000, plan_handle: fresh });
    expect([refused.isError, textOf(refused).startsWith('Refused.')]).toEqual([true, true]);
    await g.close();
    g = await startGate(h, { keys: contentSwitched(), rulebook: limited(2) });
    expect(json(await g.call(ALICE, 'issue_refund', { invoice_id: 'inv-3', amount: 15_000, plan_handle: await g.planHandle() }))).toHaveProperty('status', 'held');
    await g.close();
  });

  it('a switch with a sink that keeps no checkpoints logs that it isn\'t anchored outside the journal', async () => {
    const h = await home();
    const table = lockTable();
    const sink = { name: 'plain', destination: 'test:plain', write: async (batch: readonly { evidenceSeq: number }[]) => ({ ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq }), close: async () => undefined };
    const a = await served(h, table, 1, 'c1', {}, { sink });
    expect(a.journal!.compaction()).toBeDefined();
    await a.journal!.compaction()!.tick();
    await stop(a);
    const b = await served(h, table, 2, 'c2', {}, { sink });
    expect(h.logs.some((l) => l.includes("isn't anchored outside the journal"))).toBe(true);
    await stop(b);
  });
});

// ─── Security: rule AR after a switch ────────────────────────────────────────

describe('security: rule AR after a switch', () => {
  it('rule AR after a content-key switch: the caller acting as operator on their own carried dead letter is still refused (keys computed under the hold\'s key); another operator settles it; a key no longer loaded gives no keys (fail closed)', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before() });
    const holdId = await g.deadLetter();
    // The same person as ALICE (her person key), holding the dead-letter role.
    const aliceAsOps = person('person-o', { userKey: ALICE.userKey });
    const settle = { action: 'settle_done', resultRef: 'ref-1' } as never;
    const before1 = await g.act(aliceAsOps, holdId, settle);
    expect(before1).toMatchObject({ ok: false });
    await g.close();
    g = await startGate(h, { keys: contentSwitched() });
    // After the switch the approver's keys are computed under c1, the key the hold's keys name: still self.
    expect(await g.act(aliceAsOps, holdId, settle, ring(C1))).toEqual(before1);
    expect(await g.act(OPS, holdId, settle, ring(C1))).toMatchObject({ ok: true });
    await g.close();
    const stored = callerKeysOf(ring(C1), ALICE);
    expect(callerKeysFor(ring(C2, [C1]), ALICE, stored)).toEqual(stored);
    expect(callerKeysFor(ring(C1), ALICE, stored)).toEqual(stored);
    expect(callerKeysFor(ring(C2), ALICE, stored)).toBeUndefined();
  });
});

// ─── 21A-18: admission records across a content-key switch ───────────────────

describe('21A-18: plan admission counts the counters a content-key switch carried, and the merged balance is what is spent', () => {
  /** Burst `burst`, one token a minute and a frozen clock: no refill. */
  const limited = (burst: number, extra: { openPlans?: number; pendingHolds?: number } = {}): Rulebook =>
    ({ ...RULEBOOK_GATE, admission: { openPlans: 10, pendingHolds: 10, perMinute: 1, burst, deploymentWide: 1_000, ...extra } }) as Rulebook;
  const declare = (g: JournalGate, principal = ALICE) => g.call(principal, 'declare_intent', { goal: 'run it', tools: ['issue_refund'] });
  const approved = (r: Awaited<ReturnType<typeof declare>>): boolean => !r.isError && json(r).status === 'approved';
  const userKeyUnder = (keys: GateKeys, content: 'c1' | 'c2') => userAdmissionKeyOf(content === 'c1' ? ring(C1) : keys.content, ALICE.userKey);

  it('burst 2, one token left under the old key: one plan is admitted after the switch, not two, and the active record holds the merged balance', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before(), rulebook: limited(2) });
    expect(approved(await declare(g))).toBe(true);
    expect(((await g.store.get<UserAdmission>(userKeyUnder(g.keys, 'c1')))!.value).rate.tokens).toBe(1);
    await g.close();
    g = await startGate(h, { keys: contentSwitched(), rulebook: limited(2) });
    expect(approved(await declare(g))).toBe(true);
    // The merged bucket after the token, in the active record; the old record is read only.
    const own = (await g.store.get<UserAdmission>(userKeyUnder(g.keys, 'c2')))!.value;
    expect(own.rate.tokens).toBe(0);
    expect(own.open).toHaveLength(1);
    expect(((await g.store.get<UserAdmission>(userKeyUnder(g.keys, 'c1')))!.value).rate.tokens).toBe(1);
    expect((await declare(g)).isError).toBe(true);
    await g.close();
  });

  it('burst 3: a plan and a call hold after the switch share the one merged balance, so a second hold is refused', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before(), rulebook: limited(3) });
    expect(approved(await declare(g))).toBe(true);
    await g.close();
    g = await startGate(h, { keys: contentSwitched(), rulebook: limited(3) });
    const handle = await g.planHandle();
    await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: handle });
    expect(((await g.store.get<UserAdmission>(userKeyUnder(g.keys, 'c2')))!.value).rate.tokens).toBe(0);
    const refused = await g.call(ALICE, 'issue_refund', { invoice_id: 'inv-2', amount: 15_000, plan_handle: handle });
    expect([refused.isError, textOf(refused).startsWith('Refused.')]).toEqual([true, true]);
    await g.close();
  });

  it('burst 2: a refusal that takes a token takes it from the merged balance, so the next declaration is refused for rate', async () => {
    const h = await home();
    let g = await startGate(h, { keys: before(), rulebook: limited(2) });
    expect(approved(await declare(g))).toBe(true);
    await g.close();
    g = await startGate(h, { keys: contentSwitched(), rulebook: limited(2) });
    // An invalid request is refused and takes a token (the one left, merged).
    expect((await g.call(ALICE, 'declare_intent', {})).isError).toBe(true);
    expect(((await g.store.get<UserAdmission>(userKeyUnder(g.keys, 'c2')))!.value).rate.tokens).toBe(0);
    expect((await declare(g)).isError).toBe(true);
    await g.close();
  });

  it('a carried record with expired plans and holds and one recent above-cap instant: the declaration is judged without them; a live carried plan still counts', async () => {
    const stale: UserAdmission = {
      open: [{ key: 'plan/old', expiresAt: T0 - 1_000, auto: false }],
      holds: [T0 - 1_000],
      rate: { tokens: -1, at: 0 },
      aboveCap: [T0 - 500],
      unused: [],
    };
    const run = async (record: UserAdmission): Promise<boolean> => {
      const h = await home();
      let g = await startGate(h, { keys: before(), rulebook: limited(10, { openPlans: 1, pendingHolds: 1 }) });
      expect(await g.store.commit({ put: { [userKeyUnder(g.keys, 'c1')]: record } })).toEqual({ ok: true });
      await g.close();
      g = await startGate(h, { keys: contentSwitched(), rulebook: limited(10, { openPlans: 1, pendingHolds: 1 }) });
      expect(Object.keys((await g.store.get<{ items: object }>(CARRIED_KEY))!.value.items)).toContain(userKeyUnder(g.keys, 'c1'));
      const ok = approved(await declare(g));
      await g.close();
      return ok;
    };
    expect(await run(stale)).toBe(true);
    // The same record with the plan still open (and the instant recent): it counts against `openPlans`.
    expect(await run({ ...stale, open: [{ key: 'plan/old', expiresAt: T0 + 3_600_000, auto: false }] })).toBe(false);
  });
});

describe('21A-18: a switch whose carried list does not fit one journal batch is refused at startup', () => {
  const S = S384;
  const TO = { ...S384, contentKeyId: 'c2' };
  const usageTag = (i: number) => `hmac-sha384:c1:${i.toString(16).padStart(96, '0')}`;
  const window = { v: 1, buckets: [[T0, 1, 0]], windowSeconds: 86_400 };
  const listOf = (prefix: string, n: number): Record<string, HashSetting> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${usageTag(i)}`, S]));

  /** A journal under c1 with these state records, opened by a copy that switches to c2. */
  async function switching(put: Readonly<Record<string, unknown>> = {}): Promise<{ h: JournalHome; sw: FileStateStore }> {
    const h = await home();
    const s = storeOf(h, S384);
    await s.open();
    const entries = Object.entries(put);
    for (let i = 0; i < entries.length; i += 4_000) expect(await s.commit({ put: Object.fromEntries(entries.slice(i, i + 4_000)) })).toEqual({ ok: true });
    await s.close();
    const sw = storeOf(h, TO);
    await sw.open({ switching: true });
    return { h, sw };
  }
  /** The most names under `prefix` that fit, by the store's own measure: `n` fit and `n + 1` don't. */
  function most(sw: FileStateStore, prefix: string): number {
    const one = sw.switchBytes(listOf(prefix, 1));
    const n = 1 + Math.floor((MAX_PAYLOAD_BYTES - one) / (sw.switchBytes(listOf(prefix, 2)) - one));
    expect(sw.switchBytes(listOf(prefix, n))).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    expect(sw.switchBytes(listOf(prefix, n + 1))).toBeGreaterThan(MAX_PAYLOAD_BYTES);
    return n;
  }

  it('the measured maxima, of each kind of name alone (key IDs c1 and p1): 21,519 to 23,322 fit one batch', async () => {
    const { sw } = await switching();
    const maximum = Object.fromEntries(['usage/', 'rolling/', 'admission/user/', 'admission/watch/user/'].map((prefix) => [prefix, most(sw, prefix)]));
    expect(maximum).toEqual({ 'usage/': 23_322, 'rolling/': 23_064, 'admission/user/': 22_205, 'admission/watch/user/': 21_519 });
    await sw.close();
  });

  it('a list one byte too long is refused with the text before any closing batch, the file as it was; one byte less switches, and the compaction after it holds the list', async () => {
    const probe = await switching();
    const windows = most(probe.sw, 'usage/') - 1;
    // The dead letter's key name is padded until the measure is what the test wants (one byte per character).
    const base = probe.sw.switchBytes({ ...listOf('usage/', windows), 'hold/d': S });
    await probe.sw.close();
    const at = (target: number): Record<string, unknown> => ({
      ...Object.fromEntries(Object.keys(listOf('usage/', windows)).map((name) => [name, window])),
      [`hold/d${'x'.repeat(target - base)}`]: { kind: 'call', status: 'uncertain', contentHash: `hmac-sha384:c1:${'1'.repeat(96)}` },
    });
    const over = await switching(at(MAX_PAYLOAD_BYTES + 1));
    const bytes = readFileSync(join(over.h.dir, JOURNAL_FILE));
    await expect(runStartupSwitch(over.sw, { now: () => T0 })).rejects.toThrow(carriedTooLargeMessage(windows + 1, MAX_PAYLOAD_BYTES + 1));
    expect(readFileSync(join(over.h.dir, JOURNAL_FILE)).equals(bytes)).toBe(true);
    expect(carriedTooLargeMessage(100_000, 17_900_000)).toBe(
      'MCPack: the content-key switch would carry 100,000 running limits and dead letters by name, more than one journal batch holds (17,900,000 bytes; the limit is 4,194,304, ' +
        'about 23,431 names of this length). The switch changed nothing. Keep the current key, and try again later: ended limits leave the list at a compaction, at the latest a day after they end while a copy is running. See docs/journal.md ("Switching keys or the hash method").',
    );
    await over.sw.close();

    const { h, sw } = await switching(at(MAX_PAYLOAD_BYTES));
    expect(await runStartupSwitch(sw, { now: () => T0 })).toMatchObject({ carried: windows + 1 });
    await sw.writeWriterRecord();
    expect(await sw.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    await sw.close();
    const list = (await records(h)).find((r) => r.kind === 'state' && r.key === CARRIED_KEY) as { value: { items: object } };
    expect(Object.keys(list.value.items)).toHaveLength(windows + 1);
  }, 120_000);

  it('a running call counts as a dead letter in the measure, as the closing batches make it one', async () => {
    const probe = await switching();
    const windows = most(probe.sw, 'usage/');
    await probe.sw.close();
    // The windows alone fit; with the running call's hold as one more item the list does not.
    const { sw } = await switching({
      ...Object.fromEntries(Object.keys(listOf('usage/', windows)).map((name) => [name, window])),
      [`hold/${'r'.repeat(200)}`]: { kind: 'call', status: 'executing', contentHash: usageTag(999), executions: [] },
    });
    await expect(runStartupSwitch(sw, { now: () => T0 })).rejects.toThrow(`would carry ${(windows + 1).toLocaleString('en-US')} running limits`);
    await sw.close();
  }, 120_000);
});
