/**
 * Hold admission, stage 8 (ADR-003 §5.1, §5.3; ADR-004 decision 12; 18-10):
 * GN-1, H-3, H-5, H-13, RA-10, VW-3 (deny part), AP-7, dedupe, admission
 * limits, seal accounting over the state store, the result size limit (G10)
 * and the sweep, with the sweep duty's fence and stop (19-FIX-duties I-2,
 * N-3). Nothing here is synchronised by sleeps: concurrency is
 * `Promise.all` over the compare-and-set store, and time is a hand-moved
 * gate clock; the served copy's sweep waits on a held fsync.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import { canonicalise } from '../src/canonical.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import { open, sealAd, SealCounter, SealLimitError } from '../src/crypto/seal.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import { admitCallHold, createHoldAdmission, createHoldPrediction, DEFAULT_HOLD_TTL_MS, heldText, holdFacts, holdFitBytes, sealedRequestBytesOf } from '../src/holds/admit.js';
import { createCheckBack } from '../src/holds/check-back.js';
import {
  callerKeysOf,
  contentHashOf,
  createHoldStore,
  holdKeyOf,
  holdRulesDigestOf,
  requestKeyOf,
  resultKeyOf,
  sealCounterKey,
  stateSealCounterStore,
  truncateResult,
  TRUNCATED_RESULT_TEXT,
} from '../src/holds/hold-store.js';
import type { CallHoldRecord, EngineRun, HoldStore, HoldStoreOptions, StoredExecution, StoredRequest } from '../src/holds/hold-store.js';
import { dutyKey } from '../src/journal/duties.js';
import type { DutyHandle } from '../src/journal/duties.js';
import { nodeRawFs } from '../src/journal/fileops.js';
import type { RawFs } from '../src/journal/fileops.js';
import type { LockName } from '../src/journal/locks.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { EMPTY_DEPLOYMENT, EMPTY_USER, pruneDeployment } from '../src/plans/admission.js';
import { personDigest, principalDigest } from '../src/plans/plan-store.js';
import type { PlanHoldRecord } from '../src/plans/plan-store.js';
import { GENERIC_REFUSAL_TEXT, UNAVAILABLE_TEXT } from '../src/pipeline/refusals.js';
import { JournalFailedError } from '../src/journal/fileops.js';
import { OPERATION_RETENTION_MS } from '../src/pipeline/reserve.js';
import type { OperationRecord } from '../src/pipeline/reserve.js';
import type { StagedCall } from '../src/pipeline/stages.js';
import { judgeCallerMeta } from '../src/pipeline/stages.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { createSweepDuty, startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import type { Assembled } from '../src/serve.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { noteEngineHits } from '../src/engine/rule-engine.js';
import { DEFAULT_ADMISSION } from '../src/rulebook/types.js';
import type { NormalisedRulebook } from '../src/rulebook/types.js';
import { buildCallerEvidence, committedBytesOf, recordBytesOf } from '../src/state/records.js';
import type { EvidenceProfile } from '../src/evidence/profile.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CommitBatch, CallerEvidenceRecord, HoldEvent, StateStore } from '../src/state/store.js';
import { quotaFixture, testRing, textOf } from './support/counting-upstream.js';
import type { QuotaFixture } from './support/counting-upstream.js';
import { deepContains } from './support/canary.js';
import { testPrincipal } from './support/gate-harness.js';
import { key as keyOf, lockTable, ring as ringOf } from './support/journal-gate.js';
import { longDigest, shapedStore, worstName, worstText } from './support/record-limits.js';

const ALICE = testPrincipal({ subject: 'person-a', clientId: 'oauth-a1' });
const BOB = testPrincipal({ subject: 'person-b' });

const SCHEMAS: Record<string, StrictSchema> = {
  push: {
    type: 'object',
    properties: { repo: { type: 'string' }, branch: { type: 'string' }, force: { type: 'boolean' } },
    required: ['repo', 'branch'],
  },
  export_report: {
    type: 'object',
    properties: { name: { type: 'string' }, note: { type: 'string' } },
    required: ['name'],
  },
  delete_path: {
    type: 'object',
    properties: { path: { type: 'string' }, recursive: { type: 'boolean' } },
    required: ['path'],
  },
  send_email: {
    type: 'object',
    properties: { to: { type: 'array', items: { type: 'string' } } },
    required: ['to'],
  },
  write_file: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
  },
  free: { type: 'object', properties: { q: { type: 'string' } } },
};

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    push: {
      needsPlan: true,
      effect: 'git push',
      target: { arg: ['/repo', '/branch'], canonicalise: ['trim', 'casefold'], pattern: ['^[a-z0-9._-]+/[a-z0-9._-]+$', '^[a-z0-9._/-]+$'], onVariant: 'forward' },
      hold: {
        when: [
          { id: 'push.force', arg: '/force', op: 'eq', value: true },
          { id: 'push.main', arg: '/branch', op: 'in', value: ['main', 'master'] },
        ],
        approverRole: 'lead',
      },
      sideEffects: 'retryable',
    },
    export_report: {
      needsPlan: true,
      effect: 'export data',
      sideEffects: 'none',
      hold: { approvalThreshold: 0, approverRole: 'lead' },
    },
    delete_path: {
      needsPlan: true,
      effect: 'delete files',
      target: { arg: '/path', canonicalise: ['trim', 'posixPath'], pattern: '^/workspace/.+' },
      hold: { when: [{ id: 'path.recursive', arg: '/recursive', op: 'eq', value: true }], approverRole: 'lead' },
    },
    send_email: {
      needsPlan: true,
      effect: 'send email',
      measure: { arg: '/to', of: 'length', unit: 'recipients' },
      target: { arg: '/to', each: true, canonicalise: ['trim', 'nfkc', 'casefold'], capture: '[a-z0-9._%+-]*@([a-z0-9.-]+)', pattern: '^[a-z0-9.-]{1,253}$', onVariant: 'forward' },
      hold: { approvalThreshold: 50, when: [{ id: 'email.external', arg: '/to', op: 'notMatches', value: '@example\\.com$' }], approverRole: 'lead' },
    },
    write_file: {
      needsPlan: true,
      effect: 'write file',
      measure: { arg: '/content', of: 'bytes', unit: 'bytes' },
      target: { arg: '/path', canonicalise: ['trim', 'posixPath'], pattern: '^/workspace/.+' },
    },
    free: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: {
    '*': {
      tools: {
        push: { calls: 50 },
        export_report: { calls: 50 },
        delete_path: { calls: 50 },
        send_email: { calls: 50, measure: 1000 },
        write_file: { calls: 50, measure: 100_000 },
      },
      maxExpiresInSeconds: 7 * 86_400,
    },
  },
};

const DEC = / \(decision dec_[A-Za-z0-9_-]{22}\)$/;
const plain = (text: string): string => text.replace(DEC, '');

interface HoldFixture extends QuotaFixture {
  readonly holdStore: HoldStore;
  admitHold(call: StagedCall, decision: Decision): Promise<CallToolResult>;
  plan(principal: Principal, tools: string[], extra?: Record<string, unknown>): Promise<string>;
  records(prefix: string): Promise<[string, unknown][]>;
}

/** The real plan store, quotas, holds and check-back over one memory store. */
function holdFixture(
  input: { rulebook?: Rulebook; holdTtlMs?: number; store?: Partial<HoldStoreOptions> } = {},
): HoldFixture {
  let admit!: (call: StagedCall, decision: Decision) => Promise<CallToolResult>;
  let checkBack!: ReturnType<typeof createCheckBack>;
  const f = quotaFixture({
    schemas: SCHEMAS,
    rulebook: input.rulebook ?? RULEBOOK,
    hooks: { admitHold: (call, decision) => admit(call, decision), checkBack: (i) => checkBack(i) },
  });
  const content = testRing();
  const request = testRing();
  const holdStore = createHoldStore({
    store: f.store,
    contentKey: () => content,
    requestKey: () => request,
    now: () => f.now(),
    ...input.store,
  });
  admit = createHoldAdmission(holdStore, {
    rulebook: f.rulebook,
    policyHash: policyHash(f.rulebook),
    ...(input.holdTtlMs === undefined ? {} : { holdTtlMs: input.holdTtlMs }),
  });
  checkBack = createCheckBack(holdStore);
  return Object.assign(f, {
    holdStore,
    admitHold: (call: StagedCall, decision: Decision) => admit(call, decision),
    async plan(principal: Principal, tools: string[], extra: Record<string, unknown> = {}) {
      const reply = await f.declare(principal, { goal: 'g', tools, ...extra });
      expect(reply.status).toBe('approved');
      return reply.plan_handle as string;
    },
    async records(prefix: string) {
      const out: [string, unknown][] = [];
      for await (const [key, entry] of f.memory.scan(prefix)) out.push([key, entry.value]);
      return out;
    },
  });
}

const heldOf = (result: CallToolResult | { result: CallToolResult }): Record<string, string> =>
  JSON.parse(textOf(result as CallToolResult)) as Record<string, string>;

const callHolds = async (f: HoldFixture): Promise<[string, CallHoldRecord][]> =>
  (await f.records('hold/')).filter(([, v]) => (v as { kind: string }).kind === 'call') as [string, CallHoldRecord][];

const evidenceOf = async (f: HoldFixture, phase: string): Promise<CallerEvidenceRecord[]> =>
  (await f.records('evidence/')).map(([, v]) => v as CallerEvidenceRecord).filter((r) => r.phase === phase);

const PUSH = { repo: 'org/app', branch: 'feature', force: true };

describe('hold admission (stage 8)', () => {
  it('GN-1: a push with force true is held by hold.when; force false is allowed', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const held = await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan });
    expect(held).toMatchObject({ stage: 8, outcome: 'hold', rulesFired: ['push.force'] });
    const body = heldOf(held.result);
    expect(body.status).toBe('held');
    expect(body.hold_id).toMatch(/^hold_[A-Za-z0-9_-]{32}$/);
    expect(body.message).toBe(heldText(body.hold_id!, body.decision!));
    expect(Date.parse(body.expires_at!)).toBeGreaterThan(f.now());
    expect(held.result.isError).toBeUndefined();
    expect(f.upstream.received).toHaveLength(0);

    const allowed = await f.call(ALICE, 'push', { ...PUSH, force: false, plan_handle: plan });
    expect(allowed).toMatchObject({ stage: 9, outcome: 'allow' });
    expect(f.upstream.effects).toHaveLength(1);
    // ' MAIN' is canonicalised before the condition sees it.
    expect((await f.call(ALICE, 'push', { ...PUSH, force: false, branch: ' MAIN', plan_handle: plan })).outcome).toBe('hold');
  });

  it('writes the hold, its sealed request, the dedupe entry, the held evidence and the hold.created event in one batch', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const commit = vi.spyOn(f.store, 'commit');
    const body = heldOf((await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })).result);
    const batch = commit.mock.calls.map(([b]) => b).find((b) => Object.keys(b.put).some((k) => k.startsWith('hold/')))!;
    const keys = Object.keys(batch.put);
    expect(keys.filter((k) => k.startsWith('hold/'))).toHaveLength(1);
    expect(keys.filter((k) => k.startsWith('hold-request/'))).toHaveLength(1);
    expect(keys.filter((k) => k.startsWith('hold-dedupe/'))).toHaveLength(1);
    expect(keys.filter((k) => k.startsWith('admission/'))).toHaveLength(2);
    const evidence = keys.filter((k) => k.startsWith('evidence/')).map((k) => batch.put[k] as CallerEvidenceRecord);
    expect(evidence.map((e) => e.phase)).toEqual(['held']);
    expect(evidence[0]).toMatchObject({ outcome: 'hold', holdId: body.hold_id, rulesFired: ['push.force'] });
    expect(evidence[0]!.facts).toEqual({
      effect: 'git push',
      'target.repo': 'org/app',
      'target.branch': 'feature',
      mixedScript: false,
      nonAscii: false,
      cumulative: 1,
    });
    const events = keys.filter((k) => k.startsWith('outbox/')).map((k) => batch.put[k] as HoldEvent);
    expect(events).toEqual([expect.objectContaining({ type: 'hold.created', holdId: body.hold_id, kind: 'call', status: 'pending', approverRole: 'lead' })]);

    // The record: keyed hashes only; the raw hold ID only sealed.
    const [[key, record]] = await callHolds(f);
    expect(key).not.toContain(body.hold_id);
    expect(JSON.stringify(record)).not.toContain(body.hold_id);
    expect(record).toMatchObject({ status: 'pending', tool: 'push', approverRole: 'lead', v: 2, holdRulesDigest: holdRulesDigestOf({ rules: ['push.force'] }), resultSeals: 8 });
    expect(record).not.toHaveProperty('holdRules');
    expect(f.holdStore.holdIdOf(key, record)).toBe(body.hold_id);

    // The sealed request opens under the request key, with the salted digests and the idempotency key inside.
    const sealed = (await f.memory.get<string>(requestKeyOf(key)))!.value;
    expect(sealed).toMatch(/^aes256gcm:test:/);
    const stored = JSON.parse(
      Buffer.from(open(f.holdStore.requestKey(), sealed, sealAd('request', body.hold_id!, record.contentHash))).toString('utf8'),
    ) as StoredRequest;
    expect(stored).toMatchObject({ tool: 'push', args: PUSH, role: 'agent', principal: { subject: 'person-a' } });
    expect(stored.idempotencyKey).toMatch(/^mcpack-idk2-[A-Za-z0-9_-]{22}$/);
    expect(stored.requestDigest).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(stored.requesterDigest).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(textOf(await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan }))).not.toContain(stored.idempotencyKey);
    // Seal accounting: one counter for the request key, read and written by compare-and-set.
    expect((await f.memory.get<number>(sealCounterKey(f.holdStore.requestKey().active)))!.value).toBe(4096);
  });

  it('dedupe: an identical pending call returns the same hold; 20 concurrent identical calls make one hold', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const results = await Promise.all(Array.from({ length: 20 }, () => f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })));
    const ids = new Set(results.map((r) => heldOf(r.result).hold_id));
    expect(ids.size).toBe(1);
    expect(await callHolds(f)).toHaveLength(1);
    expect(await evidenceOf(f, 'held')).toHaveLength(1);
    // A different call is a different hold; so is the same call from another person.
    const other = heldOf((await f.call(ALICE, 'push', { ...PUSH, branch: 'other', plan_handle: plan })).result).hold_id;
    expect(ids.has(other!)).toBe(false);
    const bobPlan = await f.plan(BOB, ['push']);
    expect(ids.has(heldOf((await f.call(BOB, 'push', { ...PUSH, plan_handle: bobPlan })).result).hold_id!)).toBe(false);
    expect(f.upstream.received).toHaveLength(0);
  });

  it('H-3: the same arguments held under plans A and B give two holds, each bound to its own plan', async () => {
    const f = holdFixture();
    const a = await f.plan(ALICE, ['push']);
    const b = await f.plan(ALICE, ['push']);
    const holdA = heldOf((await f.call(ALICE, 'push', { ...PUSH, plan_handle: a })).result).hold_id!;
    const holdB = heldOf((await f.call(ALICE, 'push', { ...PUSH, plan_handle: b })).result).hold_id!;
    expect(holdA).not.toBe(holdB);
    const planIds = (await callHolds(f)).map(([, r]) => r.planId);
    expect(new Set(planIds).size).toBe(2);
    expect((await f.holdStore.read(holdA))!.record.planId).not.toBe((await f.holdStore.read(holdB))!.record.planId);
    // Neither hold reserved anything in either plan.
    for (const [, plan] of await f.records('plan/')) expect((plan as { used: Record<string, { calls: number }> }).used.push!.calls).toBe(0);
  });

  it('H-5: a hold expires no later than its plan; an identical call after expiry, before the sweep, expires the old hold and makes a new one in one batch', async () => {
    const f = holdFixture();
    const short = await f.plan(ALICE, ['push'], { expires_in_seconds: 600 });
    const held = heldOf((await f.call(ALICE, 'push', { ...PUSH, plan_handle: short })).result);
    expect(Date.parse(held.expires_at!)).toBe((await callHolds(f))[0]![1].planExpiresAt);

    const g = holdFixture({ holdTtlMs: 60_000 });
    const plan = await g.plan(ALICE, ['push']);
    const first = heldOf((await g.call(ALICE, 'push', { ...PUSH, plan_handle: plan })).result).hold_id!;
    expect((await g.holdStore.read(first))!.record.expiresAt).toBe(g.now() + 60_000);
    g.advance(60_001);
    const commit = vi.spyOn(g.store, 'commit');
    const second = heldOf((await g.call(ALICE, 'push', { ...PUSH, plan_handle: plan })).result).hold_id!;
    expect(second).not.toBe(first);
    const old = (await g.holdStore.read(first))!;
    expect(old.record.status).toBe('expired');
    expect(await g.memory.get(requestKeyOf(old.key))).toBeUndefined();
    const batches = commit.mock.calls.map(([b]) => b as CommitBatch);
    const both = batches.filter((b) => Object.hasOwn(b.put, old.key));
    expect(both).toHaveLength(1);
    const phases = Object.values(both[0]!.put).filter((v) => (v as CallerEvidenceRecord | null)?.phase !== undefined).map((v) => (v as CallerEvidenceRecord).phase);
    expect(phases.sort()).toEqual(['expired', 'held']);
    const types = Object.values(both[0]!.put).filter((v) => (v as HoldEvent | null)?.type !== undefined).map((v) => (v as HoldEvent).type);
    expect(types.sort()).toEqual(['hold.created', 'hold.expired']);
    // The expired hold is never returned again.
    expect(heldOf((await g.call(ALICE, 'push', { ...PUSH, plan_handle: plan })).result).hold_id).toBe(second);
  });

  it('H-13: a request over heldRequestBytes is denied, not held, with the evidence fact hold.request_too_large', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['export_report']);
    const big = await f.call(ALICE, 'export_report', { name: 'r', note: 'n'.repeat(PERSISTED_LIMITS.heldRequestBytes), plan_handle: plan });
    expect(big.stage).toBe(8);
    expect(plain(textOf(big))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await callHolds(f)).toHaveLength(0);
    expect(await evidenceOf(f, 'denied')).toEqual([expect.objectContaining({ rulesFired: ['hold.request_too_large'], facts: { 'hold.request_too_large': true } })]);
    // Under the limit, and held: the run's authorized record is sized by its own fields (the profile writes no
    // arguments here), where the old worst case counted them and refused it record_too_large (21A-07b, B-21A-21).
    const near = 'n'.repeat(PERSISTED_LIMITS.heldRequestBytes - 200);
    expect(heldOf((await f.call(ALICE, 'export_report', { name: 'r', note: near, plan_handle: plan })).result).status).toBe('held');
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired[0])).toEqual(['hold.request_too_large']);
    const fits = 'n'.repeat(6 * 1024);
    expect(heldOf((await f.call(ALICE, 'export_report', { name: 'r', note: fits, plan_handle: plan })).result).status).toBe('held');
  });

  it('A-29: a principal over heldPrincipalBytes (eight 256-byte delegation hops) is denied at hold time (hold.request_too_large), small arguments or not', async () => {
    const f = holdFixture();
    const note = 'n'.repeat(7 * 1024);
    const deep = testPrincipal({
      subject: 'person-c',
      delegation: Array.from({ length: PERSISTED_LIMITS.delegationHops }, (_, i) => ({ subject: `${i}`.padEnd(PERSISTED_LIMITS.subjectBytes, 's'), issuer: 'test-issuer' })),
    });
    const plain1 = await f.plan(ALICE, ['export_report']);
    expect(heldOf((await f.call(ALICE, 'export_report', { name: 'r', note, plan_handle: plain1 })).result).status).toBe('held');
    const plan = await f.plan(deep, ['export_report']);
    const out = await f.call(deep, 'export_report', { name: 'r', note, plan_handle: plan });
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired)).toEqual([['hold.request_too_large']]);
    expect(await callHolds(f)).toHaveLength(1);
    // Every held call's records fit with a maximum-size attestation: the real hold record is well under the limit.
    for (const [, record] of await callHolds(f)) expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThan(PERSISTED_LIMITS.recordBytes);
  });

  it('A-29: a principal of 600 scopes (over heldPrincipalBytes) is denied at hold time, before anything is sealed', async () => {
    const f = holdFixture();
    const wide = testPrincipal({ subject: 'person-e', scopes: Array.from({ length: 600 }, (_, i) => `scope.${i}.${'s'.repeat(12)}`) });
    const plan = await f.plan(wide, ['export_report']);
    const out = await f.call(wide, 'export_report', { name: 'r', note: 'n'.repeat(4 * 1024), plan_handle: plan });
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired)).toEqual([['hold.request_too_large']]);
    expect(await callHolds(f)).toHaveLength(0);
    expect(await f.records('hold-request/')).toHaveLength(0);
  });

  it('VW-3 (deny part): a call whose target cannot be shown in full is denied, not held (hold.facts_unshowable)', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['delete_path']);
    const long = `/workspace/${'a'.repeat(PERSISTED_LIMITS.factsBytes)}`;
    const out = await f.call(ALICE, 'delete_path', { path: long, recursive: true, plan_handle: plan });
    expect(out.stage).toBe(8);
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired)).toEqual([['hold.facts_unshowable']]);
    expect(await callHolds(f)).toHaveLength(0);
    // A target that fits is shown in full, with invisible characters escaped and mixed scripts flagged.
    const ok = await f.call(ALICE, 'delete_path', { path: '/workspace/a\u202Eb/pаth', recursive: true, plan_handle: plan });
    const [[, record]] = await callHolds(f);
    expect(heldOf(ok.result).status).toBe('held');
    expect(record.facts).toEqual({ effect: 'delete files', target: '/workspace/a\\u{202e}b/pаth', mixedScript: true, nonAscii: true, cumulative: 1 });
  });

  it('per-element facts for an each target, with the measure and its unit and the cumulative usage', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['send_email']);
    const out = await f.call(ALICE, 'send_email', { to: ['a@Other.org', 'b@example.com'], plan_handle: plan });
    expect(heldOf(out.result).status).toBe('held');
    const [[, record]] = await callHolds(f);
    expect(record.facts).toEqual({
      effect: 'send email',
      measure: 2,
      unit: 'recipients',
      cumulative: 2,
      'target.0': 'other.org',
      'target.1': 'example.com',
      mixedScript: false,
      nonAscii: false,
    });
  });

  it('AP-7: a hold decision naming no approver role, with no rulebook default, is denied, not held', async () => {
    const f = holdFixture();
    const call: StagedCall = Object.freeze({
      decisionId: 'dec_AAAAAAAAAAAAAAAAAAAAAA',
      principal: ALICE,
      role: 'agent',
      tool: 'write_file',
      args: { path: '/workspace/x', content: 'c' },
      canonicalArgs: '{"content":"c","path":"/workspace/x"}',
      measure: 1,
      plan: undefined,
      now: f.now(),
      operationId: 'op',
    });
    const engine: Decision = {
      outcome: 'hold',
      decisionId: call.decisionId,
      policyHash: policyHash(f.rulebook),
      engine: { name: 'test', version: '1' },
      scores: {},
      rulesFired: [{ id: 'test.hold', severity: 'high' }],
      hold: { reason: 'test' },
    };
    expect(plain(textOf(await f.admitHold(call, engine)))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired)).toEqual([['hold.no_approver']]);
    expect(await callHolds(f)).toHaveLength(0);
    // The engine's own approver role is enough, and is recorded; with no plan the hold lives for the server's lifetime.
    const held = heldOf(await f.admitHold(call, { ...engine, hold: { reason: 'test', approverRole: 'lead' } }));
    expect(held.status).toBe('held');
    expect((await f.holdStore.read(held.hold_id!))!.record).toMatchObject({ approverRole: 'lead', planId: null, expiresAt: f.now() + 86_400_000 });
    // A tool with no rulebook entry: no facts beyond what the call has.
    expect(holdFacts(undefined, call)).toEqual({});
  });

  it('R1-A-11: a target written wholly in another script is not mixed-script, but the nonAscii fact flags it for the approver', () => {
    const rule = normaliseRulebook(
      {
        version: 1,
        tools: { pay: { needsPlan: false, effect: 'pay', target: { arg: '/to', canonicalise: [], pattern: '^.+$' }, hold: { when: [{ id: 'x', arg: '/to', op: 'exists' }], approverRole: 'lead' } } },
        planApproverRole: 'lead',
        planCaps: {},
      },
      { tools: [{ name: 'pay', inputSchema: { type: 'object', properties: { to: { type: 'string', maxLength: 64 } }, required: ['to'] } }], roles: { lead: { tools: '*' } }, mode: 'enforce', keys: true, warn: () => undefined },
    ).tools.pay!;
    const facts = (to: string) => holdFacts(rule, Object.freeze({
      decisionId: 'dec_AAAAAAAAAAAAAAAAAAAAAA', principal: ALICE, role: 'agent', tool: 'pay', args: { to }, canonicalArgs: JSON.stringify({ to }),
      measure: 1, plan: undefined, now: 0, operationId: 'op',
    }) as StagedCall);
    // Looks like "payee", every letter Cyrillic.
    expect(facts('\u0440\u0430\u0443\u0435\u0435')).toMatchObject({ mixedScript: false, nonAscii: true });
    expect(facts('payee')).toMatchObject({ mixedScript: false, nonAscii: false });
  });

  it('admission: the pending-hold limit per person refuses the next hold with the generic refusal; another person is unaffected', async () => {
    const admission = { openPlans: 32, pendingHolds: 2, perMinute: 60, burst: 20, deploymentWide: 10_000 };
    const f = holdFixture({ rulebook: { ...RULEBOOK, admission } });
    const plan = await f.plan(ALICE, ['push']);
    for (const branch of ['b1', 'b2']) expect(heldOf((await f.call(ALICE, 'push', { ...PUSH, branch, plan_handle: plan })).result).status).toBe('held');
    expect(plain(textOf(await f.call(ALICE, 'push', { ...PUSH, branch: 'b3', plan_handle: plan })))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired)).toEqual([['hold.pending_hold_limit']]);
    const bobPlan = await f.plan(BOB, ['push']);
    expect(heldOf((await f.call(BOB, 'push', { ...PUSH, plan_handle: bobPlan })).result).status).toBe('held');
  });

  it('admitCallHold: deployment-wide cap, creation rate and pending holds, in that order', () => {
    const limits = { openPlans: 32, pendingHolds: 1, perMinute: 60, burst: 1, deploymentWide: 1 };
    const now = 1_000_000;
    const far = now + 1e9;
    const first = admitCallHold(EMPTY_USER, pruneDeployment(EMPTY_DEPLOYMENT, now), limits, { expiresAt: far, now });
    if (!first.ok) throw new Error('first hold refused');
    expect(admitCallHold(first.user, pruneDeployment(first.deployment, now), limits, { expiresAt: far, now })).toEqual({ ok: false, rule: 'hold.deployment_limit' });
    const wide = { ...limits, deploymentWide: 10 };
    expect(admitCallHold(first.user, pruneDeployment(first.deployment, now), wide, { expiresAt: far, now })).toEqual({ ok: false, rule: 'hold.rate_limit' });
    const later = now + 60_000;
    expect(admitCallHold(first.user, pruneDeployment(first.deployment, later), wide, { expiresAt: far, now: later })).toEqual({ ok: false, rule: 'hold.pending_hold_limit' });
    // A hold past its count no longer counts.
    expect(admitCallHold(first.user, pruneDeployment(first.deployment, far), wide, { expiresAt: far + 10, now: far }).ok).toBe(true);
  });
});

describe('seal accounting over the state store', () => {
  it('the seal counter is one integer per request key under seal-counter:<key check value>, written by compare-and-set', async () => {
    const store = createMemoryStateStore();
    const adapter = stateSealCounterStore(store);
    const k1 = testRing().active;
    expect(await adapter.get(sealCounterKey(k1))).toBeUndefined();
    expect(await adapter.compareAndSet(sealCounterKey(k1), undefined, 5)).toBe(true);
    const read = (await adapter.get(sealCounterKey(k1)))!;
    expect(read.value).toBe(5);
    expect(await adapter.compareAndSet(sealCounterKey(k1), undefined, 9)).toBe(false);
    expect(await adapter.compareAndSet(sealCounterKey(k1), read.version + 1, 9)).toBe(false);
    expect(await adapter.compareAndSet(sealCounterKey(k1), read.version, 9)).toBe(true);
    const counter = new SealCounter(adapter);
    const k2 = testRing().active;
    const [a, b] = await Promise.all([counter.reserve(k2, 10), counter.reserve(k2, 10)]);
    expect(a.remaining + b.remaining).toBe(20);
    expect((await store.get<number>(sealCounterKey(k2)))!.value).toBe(20);
  });

  it('a new hold is denied once its seals cannot all be reserved (hold.seal_limit); a pending hold still seals its result', async () => {
    const f = holdFixture({ store: { sealCounter: { limit: 25 } } });
    const plan = await f.plan(ALICE, ['push']);
    const ids: string[] = [];
    for (const branch of ['b1', 'b2']) ids.push(heldOf((await f.call(ALICE, 'push', { ...PUSH, branch, plan_handle: plan })).result).hold_id!);
    expect((await f.memory.get<number>(sealCounterKey(f.holdStore.requestKey().active)))!.value).toBe(20);
    expect(plain(textOf(await f.call(ALICE, 'push', { ...PUSH, branch: 'b3', plan_handle: plan })))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired)).toEqual([['hold.seal_limit']]);
    // The first hold's result is sealed from the seals it reserved, with no counter change.
    const hold = (await f.holdStore.read(ids[0]!))!;
    await f.memory.commit({ expect: { [hold.key]: hold.version }, put: { [hold.key]: { ...hold.record, status: 'executing' } } });
    expect(await f.holdStore.recordResult({ holdId: ids[0]!, result: { content: [{ type: 'text', text: 'done' }] }, status: 'completed', decisionId: 'dec_x' })).toBe(true);
    expect((await f.memory.get<number>(sealCounterKey(f.holdStore.requestKey().active)))!.value).toBe(20);
    expect((await f.holdStore.read(ids[0]!))!.record.resultSeals).toBe(7);
  });

  it('a block smaller than a hold, and a limit below the block, both still deny cleanly', async () => {
    const f = holdFixture({ store: { sealBlock: 4, sealCounter: { limit: 5 } } });
    const plan = await f.plan(ALICE, ['push']);
    expect(plain(textOf(await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired)).toEqual([['hold.seal_limit']]);
    await expect(f.holdStore.takeSeals(10)).rejects.toBeInstanceOf(SealLimitError);
  });

  it('a result sealed after a request-key rotation takes a seal from the new key', async () => {
    let ring = testRing();
    const f = holdFixture({ store: { requestKey: () => ring } });
    const plan = await f.plan(ALICE, ['push']);
    const id = heldOf((await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })).result).hold_id!;
    const hold = (await f.holdStore.read(id))!;
    await f.memory.commit({ expect: { [hold.key]: hold.version }, put: { [hold.key]: { ...hold.record, status: 'executing', sealKeyId: 'old' } } });
    const before = ring;
    const next = { ...testRing().active, id: 'next' };
    ring = Object.freeze({ ...before, active: next, byId: (k: string) => (k === 'next' ? next : before.byId(k)) });
    expect(await f.holdStore.recordResult({ holdId: id, result: { content: [{ type: 'text', text: 'ok' }] }, status: 'completed', decisionId: 'dec_x' })).toBe(true);
    expect((await f.memory.get<number>(sealCounterKey(next)))!.value).toBe(4096);
    expect((await f.memory.get<number>(sealCounterKey(before.active)))!.value).toBe(4096);
  });
});

describe('turns at the admission records', () => {
  it("a repeat that waits for the first hold's write keeps nobody waiting", async () => {
    const f = holdFixture();
    const [alice, bob] = [await f.plan(ALICE, ['push']), await f.plan(BOB, ['push'])];
    await f.call(ALICE, 'push', { ...PUSH, plan_handle: alice });
    // The line's own timer stands still: a turn held for the disk would never end.
    vi.useFakeTimers({ toFake: ['setInterval'] });
    const original = f.store.commit.bind(f.store);
    let written!: () => void;
    const disk = new Promise<void>((resolve) => (written = resolve));
    const asked = vi.spyOn(f.store, 'commit').mockImplementation(async (batch, options) => {
      if (Object.keys(batch.put).length === 0) await disk;
      return original(batch, options);
    });
    try {
      const repeat = f.call(ALICE, 'push', { ...PUSH, plan_handle: alice });
      await vi.waitFor(() => expect(asked).toHaveBeenCalled());
      expect(heldOf((await f.call(BOB, 'push', { ...PUSH, plan_handle: bob })).result).status).toBe('held');
      written();
      expect(heldOf((await repeat).result).status).toBe('held');
    } finally {
      vi.useRealTimers();
    }
    expect(await callHolds(f)).toHaveLength(2);
  });

  it('a hold whose batch lost to other writers is written as it was made, under the seals it took once', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const seals = vi.spyOn(f.holdStore, 'takeSeals');
    const original = f.store.commit.bind(f.store);
    const tried = new Set<string>();
    let lost = 0;
    vi.spyOn(f.store, 'commit').mockImplementation(async (batch, options) => {
      const hold = Object.keys(batch.put).find((name) => name.startsWith('hold/'));
      if (hold !== undefined) tried.add(hold);
      if (hold !== undefined && (lost += 1) <= 5) return { ok: false, conflict: 'version:admission/deployment' };
      return original(batch, options);
    });
    expect(heldOf((await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })).result).status).toBe('held');
    expect([lost, tried.size, seals.mock.calls.length]).toEqual([6, 1, 1]);
    expect(await callHolds(f)).toHaveLength(1);
  });
});

describe('store failures', () => {
  it('a store that keeps conflicting, refuses or throws gives the generic refusal and no hold', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const original = f.store.commit.bind(f.store);
    const commit = vi.spyOn(f.store, 'commit');
    const holdBatch = (b: CommitBatch): boolean => Object.keys(b.put).some((k) => k.startsWith('hold/'));
    commit.mockImplementation(async (b, o) => (holdBatch(b) ? { ok: false, conflict: 'version:hold/x' } : original(b, o)));
    expect(plain(textOf(await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })))).toBe(GENERIC_REFUSAL_TEXT);
    commit.mockImplementation(async (b, o) => (holdBatch(b) ? { ok: false, conflict: 'record_too_large' } : original(b, o)));
    expect(plain(textOf(await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })))).toBe(GENERIC_REFUSAL_TEXT);
    commit.mockImplementation(async (b, o) => {
      if (holdBatch(b)) throw new Error('disk');
      return original(b, o);
    });
    expect(plain(textOf(await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })))).toBe(GENERIC_REFUSAL_TEXT);
    commit.mockRestore();
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired[0]).sort()).toEqual(['hold.store_contention', 'hold.store_refused', 'record_too_large']);
    expect(await callHolds(f)).toHaveLength(0);
  });

  it('a seal-counter store that throws denies the hold', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const realGet = f.store.get.bind(f.store);
    const spy = vi.spyOn(f.store, 'get').mockImplementation(async (key: string, o?: { readonly fresh?: boolean }) => {
      if (key.startsWith('seal-counter:')) throw new Error('disk');
      return realGet(key, o);
    });
    expect(plain(textOf(await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })))).toBe(GENERIC_REFUSAL_TEXT);
    spy.mockRestore();
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired[0])).toEqual(['hold.store_refused']);
  });
});

describe('results and retention', () => {
  it('G10: a result over heldResultBytes is cut to fit and marked with its full length; a smaller one is kept as is', () => {
    const small: CallToolResult = { content: [{ type: 'text', text: 'ok' }] };
    expect(truncateResult(small)).toEqual({ result: small, truncated: false, bytes: Buffer.byteLength(JSON.stringify(small)) });
    const big: CallToolResult = {
      content: [{ type: 'text', text: 'x'.repeat(10_000) }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: 'tail' }],
      isError: true,
    };
    const full = Buffer.byteLength(JSON.stringify(big));
    const cut = truncateResult(big);
    expect(cut.truncated).toBe(true);
    expect(cut.bytes).toBe(full);
    expect(Buffer.byteLength(JSON.stringify(cut.result))).toBeLessThanOrEqual(PERSISTED_LIMITS.heldResultBytes);
    expect(Buffer.byteLength(JSON.stringify(cut.result))).toBeGreaterThan(PERSISTED_LIMITS.heldResultBytes - 16);
    expect(cut.result.isError).toBe(true);
    expect(cut.result.content).toHaveLength(2);
    expect((cut.result.content[1] as { text: string }).text).toBe(TRUNCATED_RESULT_TEXT(full));
    // Never splits a surrogate pair.
    const emoji = truncateResult({ content: [{ type: 'text', text: '\u{1F600}'.repeat(5000) }] }, 100);
    const text = (emoji.result.content[0] as { text: string }).text;
    expect(text).toBe('\u{1F600}'.repeat(text.length / 2));
  });

  it('the sweep expires pending holds past expiry, deletes results after 24 h and tombstones after their end', async () => {
    const f = holdFixture({ holdTtlMs: 60_000 });
    const plan = await f.plan(ALICE, ['push'], { expires_in_seconds: 3600 });
    const pending = heldOf((await f.call(ALICE, 'push', { ...PUSH, branch: 'p', plan_handle: plan })).result).hold_id!;
    const done = heldOf((await f.call(ALICE, 'push', { ...PUSH, branch: 'd', plan_handle: plan })).result).hold_id!;
    const hold = (await f.holdStore.read(done))!;
    await f.memory.commit({ expect: { [hold.key]: hold.version }, put: { [hold.key]: { ...hold.record, status: 'executing' } } });
    expect(await f.holdStore.recordResult({ holdId: done, result: { content: [{ type: 'text', text: 'r' }] }, status: 'completed', decisionId: 'dec_x' })).toBe(true);
    // A second result for the same hold is refused: it is no longer executing.
    expect(await f.holdStore.recordResult({ holdId: done, result: { content: [] }, status: 'failed', decisionId: 'dec_y' })).toBe(false);
    expect(await f.holdStore.sweep()).toEqual({ expired: 0, uncertain: 0, deadLetters: 0, results: 0, tombstones: 0, operations: 0, windows: 0, errors: 0 });

    f.advance(60_001);
    expect(await f.holdStore.sweep()).toEqual({ expired: 1, uncertain: 0, deadLetters: 0, results: 0, tombstones: 0, operations: 0, windows: 0, errors: 0 });
    const expired = (await f.holdStore.read(pending))!;
    expect(expired.record.status).toBe('expired');
    expect(await f.memory.get(expired.record.dedupeKey)).toBeUndefined();
    expect((await evidenceOf(f, 'expired')).length).toBe(1);

    f.advance(24 * 3600 * 1000);
    expect(await f.holdStore.sweep()).toEqual({ expired: 0, uncertain: 0, deadLetters: 0, results: 1, tombstones: 0, operations: 0, windows: 0, errors: 0 });
    const doneHold = (await f.holdStore.read(done))!;
    expect(await f.memory.get(resultKeyOf(doneHold.key))).toBeUndefined();
    expect(await f.holdStore.sweep()).toEqual({ expired: 0, uncertain: 0, deadLetters: 0, results: 0, tombstones: 0, operations: 0, windows: 0, errors: 0 });

    f.advance(3600 * 1000);
    expect(await f.holdStore.sweep()).toEqual({ expired: 0, uncertain: 0, deadLetters: 0, results: 0, tombstones: 2, operations: 0, windows: 0, errors: 0 });
    expect(await callHolds(f)).toHaveLength(0);
  });

  it('the sweep skips and counts a record it cannot handle, and still sweeps the others', async () => {
    const f = holdFixture({ holdTtlMs: 60_000 });
    const plan = await f.plan(ALICE, ['push']);
    const broken = heldOf((await f.call(ALICE, 'push', { ...PUSH, branch: 'x', plan_handle: plan })).result).hold_id!;
    const fine = heldOf((await f.call(ALICE, 'push', { ...PUSH, branch: 'y', plan_handle: plan })).result).hold_id!;
    const h = (await f.holdStore.read(broken))!;
    await f.memory.commit({ expect: { [h.key]: h.version }, put: { [h.key]: { ...h.record, sealedId: 'aes256gcm:test:AAAA' } } });
    f.advance(60_001);
    expect(await f.holdStore.sweep()).toEqual({ expired: 1, uncertain: 0, deadLetters: 0, results: 0, tombstones: 0, operations: 0, windows: 0, errors: 1 });
    expect((await f.holdStore.read(fine))!.record.status).toBe('expired');
    expect((await f.holdStore.read(broken))!.record.status).toBe('pending');
  });

  it('the sweep leaves a dedupe entry that already points at a newer hold', async () => {
    const f = holdFixture({ holdTtlMs: 60_000 });
    const plan = await f.plan(ALICE, ['push']);
    const first = heldOf((await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })).result).hold_id!;
    const old = (await f.holdStore.read(first))!;
    const entry = (await f.memory.get(old.record.dedupeKey))!;
    await f.memory.commit({ expect: { [old.record.dedupeKey]: entry.version }, put: { [old.record.dedupeKey]: { holdKey: 'hold/other' } } });
    f.advance(60_001);
    expect((await f.holdStore.sweep()).expired).toBe(1);
    expect(await f.memory.get(old.record.dedupeKey)).toMatchObject({ value: { holdKey: 'hold/other' } });
  });

  it('caller keys: person, subject, client and every delegation hop, a hop without an issuer taking its token\'s issuer', () => {
    const ring = testRing();
    const principal = testPrincipal({ subject: 'person-d', clientId: 'oauth-d', delegation: [{ subject: 'agent-1' }, { subject: 'agent-2', issuer: 'other-issuer' }] });
    const keys = callerKeysOf(ring, principal);
    expect(keys.client).toMatch(/^hmac-sha384:test:/);
    expect(keys.hops).toHaveLength(2);
    expect(keys.hops[0]!.subjectOnly).toBeDefined();
    expect(keys.hops[1]!.subjectOnly).toBeUndefined();
    // The issuer-less hop compares as (token issuer, subject).
    expect(keys.hops[0]!.hop).toBe(callerKeysOf(ring, testPrincipal({ subject: 'agent-1' })).subject);
    expect(callerKeysOf(ring, testPrincipal({ subject: 'person-d' })).client).toBeUndefined();
  });

  it('a content hash is keyed: the same call under another content key differs', () => {
    expect(contentHashOf(testRing(), 't', '{}')).not.toBe(contentHashOf(testRing(), 't', '{}'));
  });
});

describe('holds through the gate, and the hold sweep', () => {
  const engines: MCPackEngine[] = [];
  const gates: Gate[] = [];
  afterEach(() => {
    for (const gate of gates.splice(0)) gate.destroy();
    for (const engine of engines.splice(0)) engine.destroy();
    vi.useRealTimers();
  });

  /** A real gate over a memory store with a rulebook (or none); fake timers must already be on. */
  const gateFixture = (
    input: {
      rulebook?: boolean;
      riskEngine?: RiskEngine;
      holdSweepMs?: number;
      wrap?: (store: MemoryStateStore) => StateStore;
      sweepFence?: () => Readonly<Record<string, number>> | null;
    } = {},
  ) => {
    const effects: string[] = [];
    const { backend, toolDefinitions } = createBuildBackend([
      {
        name: 'push',
        inputSchema: SCHEMAS.push as BuildToolDefinition['inputSchema'],
        handler: (args: Record<string, unknown>) => {
          effects.push(JSON.stringify(args));
          return 'pushed';
        },
      },
    ]);
    const names = ['push'];
    const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(
      { version: 1, tools: { push: RULEBOOK.tools.push! }, planApproverRole: 'lead', planCaps: { '*': { tools: { push: { calls: 50 } }, maxExpiresInSeconds: 3600 } } },
      { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined },
    );
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => Date.now() }) });
    const content = testRing();
    const timersBefore = vi.getTimerCount();
    const gate = createGate({
      mode: 'enforce',
      engine,
      roles,
      roleOf: () => 'agent',
      backend,
      toolNames: new Set(names),
      serverInfo: { name: 'hold-test', version: '0.0.0' },
      schemas: new Map([['push', SCHEMAS.push!]]),
      ...(input.rulebook === false ? {} : { rulebook: rb, policyHash: policyHash(rb) }),
      ...(input.riskEngine === undefined ? {} : { riskEngine: input.riskEngine }),
      store: input.wrap === undefined ? memory : input.wrap(memory),
      contentKey: () => content,
      requestKey: () => testRingFixed,
      ...(input.holdSweepMs === undefined ? {} : { holdSweepMs: input.holdSweepMs }),
      ...(input.sweepFence === undefined ? {} : { sweepFence: input.sweepFence }),
    });
    gates.push(gate);
    const signal = new AbortController().signal;
    return {
      gate,
      memory,
      content,
      effects,
      timersStarted: vi.getTimerCount() - timersBefore,
      call: (name: string, args: unknown) => gate.callTool(ALICE, name, args, signal),
      async plan(extra: Record<string, unknown> = {}) {
        return (JSON.parse(textOf(await gate.callTool(ALICE, 'declare_intent', { goal: 'g', tools: ['push'], ...extra }, signal))) as { plan_handle: string }).plan_handle;
      },
      /** Advance one sweep interval and let the sweep it starts finish. */
      async tick(ms = 60_000) {
        const before = gate.holdMetrics().sweeps + gate.holdMetrics().skipped;
        await vi.advanceTimersByTimeAsync(ms);
        for (let i = 0; i < 10_000 && gate.holdMetrics().sweeps + gate.holdMetrics().skipped === before; i += 1) await Promise.resolve();
      },
      async records(prefix: string) {
        const out: unknown[] = [];
        for await (const [, entry] of memory.scan(prefix)) out.push(entry.value);
        return out;
      },
    };
  };
  const testRingFixed = testRing();

  it('holds are live by default: a held push through createGate answers HeldResult; the check-back answers it, directly and through call_tool; nothing runs', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    const g = gateFixture();
    const plan = await g.plan();
    const held = JSON.parse(textOf(await g.call('push', { ...PUSH, plan_handle: plan }))) as Record<string, string>;
    expect(held.status).toBe('held');
    const again = JSON.parse(textOf(await g.call('push', { hold_id: held.hold_id }))) as Record<string, string>;
    expect(again).toMatchObject({ status: 'held', hold_id: held.hold_id });
    const inner = JSON.parse(textOf(await g.call('call_tool', { name: 'push', arguments: { hold_id: held.hold_id } }))) as Record<string, string>;
    expect(inner).toMatchObject({ status: 'held', hold_id: held.hold_id });
    expect(plain(textOf(await g.call('push', { hold_id: 'hold_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })))).toBe(GENERIC_REFUSAL_TEXT);
    expect(textOf(await g.call('push', { ...PUSH, force: false, plan_handle: plan }))).toBe('pushed');
    expect(g.effects).toHaveLength(1);
  });

  it('the sweep runs every 60 s: a result past retention is deleted, a tombstone past its end is removed, an expired pending hold becomes expired and emits hold.expired', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    const g = gateFixture();
    const plan = await g.plan({ expires_in_seconds: 600 });
    const pending = (JSON.parse(textOf(await g.call('push', { ...PUSH, plan_handle: plan }))) as Record<string, string>).hold_id!;
    const done = (JSON.parse(textOf(await g.call('push', { ...PUSH, branch: 'done', plan_handle: plan }))) as Record<string, string>).hold_id!;
    // Make the second hold a completed one with a stored result (18-11's run does this for real).
    const key = holdKeyOf(g.content, done);
    const read = (await g.memory.get<CallHoldRecord>(key))!;
    const t0 = Date.now();
    await g.memory.commit({
      expect: { [key]: read.version },
      put: {
        [key]: { ...read.value, status: 'completed', finishedAt: t0, resultUntil: t0 + 120_000, tombstoneUntil: t0 + 300_000 },
        [resultKeyOf(key)]: { sealed: 'aes256gcm:test:AAAA', truncated: false, bytes: 1 },
      },
    });

    await g.tick();
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 1, results: 0, tombstones: 0, expired: 0, errors: 0 });
    await g.tick();
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 2, results: 1 });
    expect(await g.memory.get(resultKeyOf(key))).toBeUndefined();
    for (let i = 0; i < 3; i += 1) await g.tick();
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 5, tombstones: 1 });
    expect(await g.memory.get(key)).toBeUndefined();

    expect((await g.memory.get<CallHoldRecord>(holdKeyOf(g.content, pending)))!.value.status).toBe('pending');
    for (let i = 0; i < 5; i += 1) await g.tick();
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 10, expired: 1, skipped: 0, errors: 0 });
    expect((await g.memory.get<CallHoldRecord>(holdKeyOf(g.content, pending)))!.value.status).toBe('expired');
    const events = (await g.records('outbox/')) as HoldEvent[];
    expect(events.filter((e) => e.type === 'hold.expired')).toEqual([expect.objectContaining({ holdId: pending, status: 'expired', kind: 'call' })]);
    expect(((await g.records('evidence/')) as CallerEvidenceRecord[]).filter((e) => e.phase === 'expired')).toHaveLength(1);
    // The check-back now reads expired.
    expect((JSON.parse(textOf(await g.call('push', { hold_id: pending }))) as Record<string, string>).status).toBe('expired');
  });

  it('never two sweeps at once: a tick during a sweep is skipped; a failing sweep is counted and nothing is logged', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    let release!: () => void;
    let gateScan: Promise<void> | undefined = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fail = false;
    const g = gateFixture({
      holdSweepMs: 1000,
      wrap: (memory) => ({
        durability: memory.durability,
        sharing: memory.sharing,
        open: () => memory.open(),
        getMany: memory.getMany,
        get: (k, o) => memory.get(k, o),
        commit: (b, o) => memory.commit(b, o),
        close: () => memory.close(),
        async *scan(prefix, o) {
          if (gateScan !== undefined) await gateScan;
          if (fail) throw new Error('scan failed');
          yield* memory.scan(prefix, o);
        },
      }),
    });
    const logged = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
    await vi.advanceTimersByTimeAsync(1000);
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 0, skipped: 0 });
    await g.tick(1000);
    await g.tick(1000);
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 0, skipped: 2 });
    gateScan = undefined;
    release();
    for (let i = 0; i < 10_000 && g.gate.holdMetrics().sweeps === 0; i += 1) await Promise.resolve();
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 1, skipped: 2, errors: 0 });
    fail = true;
    await g.tick(1000);
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 2, errors: 1 });
    for (const spy of logged) expect(spy).not.toHaveBeenCalled();
  });

  it('D-18-51: the sweep pauses while the clock alarm is active: a hold past its expiry stays pending; the first tick after the alarm clears expires it', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const g = gateFixture();
      const plan = await g.plan({ expires_in_seconds: 600 });
      const pending = (JSON.parse(textOf(await g.call('push', { ...PUSH, plan_handle: plan }))) as Record<string, string>).hold_id!;
      const key = holdKeyOf(g.content, pending);
      const expiresAt = (await g.memory.get<CallHoldRecord>(key))!.value.expiresAt;
      // Past the hold's expiry at the gate's time, then the system clock steps back 180 s (timers don't run).
      vi.setSystemTime(expiresAt + 1_000);
      expect(g.gate.now()).toBe(expiresAt + 1_000);
      vi.setSystemTime(expiresAt + 1_000 - 180_000);
      // Two ticks while the system clock is 120 s and then 60 s behind: paused, nothing swept.
      for (let i = 0; i < 2; i += 1) await vi.advanceTimersByTimeAsync(60_000);
      expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 0, skipped: 0 });
      expect(g.gate.clockMetrics()).toMatchObject({ alarms: 1, active: true, sweepsPaused: 2 });
      expect((await g.memory.get<CallHoldRecord>(key))!.value.status).toBe('pending');
      // The next tick finds the system clock back at the mark: the alarm clears and the sweep runs.
      await g.tick();
      expect(g.gate.clockMetrics()).toMatchObject({ alarms: 1, active: false, sweepsPaused: 2 });
      expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 1, expired: 1, errors: 0 });
      expect((await g.memory.get<CallHoldRecord>(key))!.value.status).toBe('expired');
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('destroy() clears the timer; with no rulebook, or holdSweepMs 0, no timer starts', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    const g = gateFixture();
    expect(g.timersStarted).toBe(1);
    const count = vi.getTimerCount();
    g.gate.destroy();
    expect(vi.getTimerCount()).toBe(count - 1);
    g.gate.destroy();
    expect(gateFixture({ rulebook: false }).timersStarted).toBe(0);
    expect(gateFixture({ holdSweepMs: 0 }).timersStarted).toBe(0);
  });

  it('R1-C-6: with a risk engine and no rulebook the sweep runs too; holdMetrics reports the operations and windows it deleted', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    const allow: RiskEngine = {
      name: 'allow', version: '1',
      evaluateCall: (ctx) => ({ outcome: 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'allow', version: '1' }, scores: {}, rulesFired: [] }),
    };
    const g = gateFixture({ rulebook: false, riskEngine: allow });
    expect(g.timersStarted).toBe(1);
    // An operation MCPack named keeps its record for a reconcile; a spent usage window waits for the sweep.
    expect(textOf(await g.gate.callTool(ALICE, 'push', { ...PUSH, force: false }, new AbortController().signal, { operationId: 'op-sweep' }))).toBe('pushed');
    expect(await g.records('op/')).toHaveLength(1);
    expect((await g.memory.commit({ expect: { 'usage/spent': 0 }, put: { 'usage/spent': { v: 1, buckets: [], windowSeconds: 60 } } })).ok).toBe(true);
    await g.tick();
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 1, operations: 0, windows: 1, errors: 0 });
    expect(await g.records('usage/')).toHaveLength(0);
    // Past the operation's retention, the next sweep deletes its record.
    vi.setSystemTime(Date.now() + OPERATION_RETENTION_MS);
    await g.tick();
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 2, operations: 1, windows: 1, errors: 0 });
    expect(await g.records('op/')).toHaveLength(0);
    // Neither a rulebook nor a risk engine: still no timer.
    expect(gateFixture({ rulebook: false }).timersStarted).toBe(0);
  });

  /** A gate whose store records each batch, with two pending holds past their expiry and the sweep duty's epoch record. */
  const fencedGate = async (sweepFence: () => Readonly<Record<string, number>> | null) => {
    const batches: CommitBatch[] = [];
    const g = gateFixture({
      holdSweepMs: 1000,
      sweepFence,
      wrap: (memory) => ({
        durability: memory.durability,
        sharing: memory.sharing,
        open: () => memory.open(),
        getMany: memory.getMany,
        get: (k, o) => memory.get(k, o),
        commit: (b, o) => {
          batches.push(b);
          return memory.commit(b, o);
        },
        close: () => memory.close(),
        scan: (prefix, o) => memory.scan(prefix, o),
      }),
    });
    const plan = await g.plan({ expires_in_seconds: 600 });
    const holds: string[] = [];
    for (const branch of ['a', 'b']) holds.push((JSON.parse(textOf(await g.call('push', { ...PUSH, branch, plan_handle: plan }))) as Record<string, string>).hold_id!);
    expect((await g.memory.commit({ put: { [dutyKey('sweep')]: { v: 0, epoch: 1, writer: 1, at: 0 } } })).ok).toBe(true);
    const fence = { [dutyKey('sweep')]: (await g.memory.get(dutyKey('sweep')))!.version };
    vi.setSystemTime(Date.now() + 601_000);
    batches.length = 0;
    const statuses = async (): Promise<string[]> =>
      Promise.all(holds.map(async (id) => (await g.memory.get<CallHoldRecord>(holdKeyOf(g.content, id)))!.value.status));
    return { g, batches, fence, statuses };
  };

  it('19-FIX-duties I-2: a copy whose sweep fence reads null doesn\'t sweep; the holder\'s sweep commits carry its fence', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    let current: Readonly<Record<string, number>> | null = null;
    const { g, batches, fence, statuses } = await fencedGate(() => current);
    await vi.advanceTimersByTimeAsync(1000);
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 0, skipped: 0 });
    expect(batches).toHaveLength(0);
    current = fence;
    // And a person whom nothing limits any more.
    expect((await g.memory.commit({ put: { 'admission/user/gone': { open: [], holds: [], aboveCap: [], unused: [], rate: { tokens: 20, at: 0 } } } })).ok).toBe(true);
    await g.tick(1000);
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 1, expired: 2, errors: 0 });
    // The two holds, then their plan, which expired with them, and that person's record.
    expect(batches).toHaveLength(4);
    for (const batch of batches) expect(batch.expect).toMatchObject(fence);
    expect(await statuses()).toEqual(['expired', 'expired']);
    expect(Object.values(batches[2]!.put)).toMatchObject([{ status: 'closed', tools: ['push'] }]);
    expect(batches[3]!.put).toEqual({ 'admission/user/gone': null });
  });

  it('19-FIX-duties I-2: the fence reads null in the middle of a sweep: it stops there, and no error is counted', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    let reads = 0;
    let fence: Readonly<Record<string, number>> = {};
    // The tick's own read, the first commit's, then null: the duty was lost.
    const { g, batches, fence: current, statuses } = await fencedGate(() => (reads++ < 2 ? fence : null));
    fence = current;
    reads = 0;
    await g.tick(1000);
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 1, expired: 1, errors: 0 });
    expect(batches).toHaveLength(1);
    expect((await statuses()).sort()).toEqual(['expired', 'pending']);
  });

  it('19-FIX-duties N-3: sweepIdle resolves once the sweep in flight has finished, at once when none runs', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    let release!: () => void;
    const scanning = new Promise<void>((resolve) => (release = resolve));
    let stalled = true;
    const g = gateFixture({
      holdSweepMs: 1000,
      wrap: (memory) => ({
        durability: memory.durability,
        sharing: memory.sharing,
        open: () => memory.open(),
        getMany: memory.getMany,
        get: (k, o) => memory.get(k, o),
        commit: (b, o) => memory.commit(b, o),
        close: () => memory.close(),
        async *scan(prefix, o) {
          if (stalled) await scanning;
          yield* memory.scan(prefix, o);
        },
      }),
    });
    await g.gate.sweepIdle();
    await vi.advanceTimersByTimeAsync(1000);
    let idle = false;
    const waiting = g.gate.sweepIdle().then(() => (idle = true));
    for (let i = 0; i < 100; i += 1) await Promise.resolve();
    expect(idle).toBe(false);
    stalled = false;
    release();
    await waiting;
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 1, errors: 0 });
  });

  it('19-FIX-duties I-2: expireAtMark sweeps without the duty\'s fence (a clock reset runs before the duties start)', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
    const { g, statuses } = await fencedGate(() => null);
    const guard = 'clock-reset/test';
    expect((await g.memory.commit({ put: { [guard]: { v: 0 } } })).ok).toBe(true);
    const version = (await g.memory.get(guard))!.version;
    expect(await g.gate.expireAtMark({ mark: Date.now(), to: Date.now() - 601_000, guard: { key: guard, version } })).toBeGreaterThanOrEqual(2);
    expect(await statuses()).toEqual(['expired', 'expired']);
    expect(g.gate.holdMetrics()).toMatchObject({ sweeps: 1, expired: 2, errors: 0 });
  });

  it('R1-B-7: a hold store built without a clock reads the wall clock', () => {
    const holdStore = createHoldStore({ store: createMemoryStateStore(), contentKey: () => testRing(), requestKey: () => testRing() });
    const before = Date.now();
    const now = holdStore.now();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  // ─── The legacy pass (21A-16b; contracts draft 4, A-26) ───────────────────────

  describe('the legacy pass (21A-16b)', () => {
    type G = ReturnType<typeof gateFixture>;
    /** Rewrite a stored record as the code before 21A wrote it (`v: 1`), with `patch` over it. */
    const asLegacy = async (g: G, key: string, patch: Record<string, unknown> = {}): Promise<void> => {
      const read = (await g.memory.get<Record<string, unknown>>(key))!;
      expect((await g.memory.commit({ expect: { [key]: read.version }, put: { [key]: { ...read.value, v: 1, ...patch } } })).ok).toBe(true);
    };
    const holdOf = async (g: G, id: string): Promise<CallHoldRecord> => (await g.memory.get<CallHoldRecord>(holdKeyOf(g.content, id)))!.value;
    const planKeys = async (g: G): Promise<[string, { status: string; id: string }][]> => {
      const out: [string, { status: string; id: string }][] = [];
      for await (const [key, entry] of g.memory.scan('plan/')) out.push([key, entry.value as { status: string; id: string }]);
      return out;
    };
    /** A fixture whose store runs `before` ahead of every commit (and counts them). */
    const watched = (before: (batch: CommitBatch) => Promise<void> | void) =>
      gateFixture({
        wrap: (memory) => ({
          durability: memory.durability,
          sharing: memory.sharing,
          open: () => memory.open(),
          getMany: memory.getMany,
          get: (k, o) => memory.get(k, o),
          commit: async (b, o) => {
            await before(b);
            return memory.commit(b, o);
          },
          close: () => memory.close(),
          scan: (prefix, o) => memory.scan(prefix, o),
        }),
      });
    const evidence = async (g: G, phase: string): Promise<CallerEvidenceRecord[]> =>
      ((await g.records('evidence/')) as CallerEvidenceRecord[]).filter((e) => e.phase === phase);
    const events = async (g: G): Promise<HoldEvent[]> => (await g.records('outbox/')) as HoldEvent[];
    const heldPush = async (g: G, plan: string, branch = 'feature'): Promise<string> =>
      (JSON.parse(textOf(await g.call('push', { ...PUSH, branch, plan_handle: plan }))) as Record<string, string>).hold_id!;
    /** A plan over the role's cap of 50 calls: held for the plan approver, its plan pending. Returns the hold ID. */
    const heldPlan = async (g: G): Promise<string> =>
      (JSON.parse(textOf(await g.call('declare_intent', { goal: 'g', tools: ['push'], limits: { push: { max_calls: 80 } } }))) as Record<string, string>).hold_id!;

    it('a v: 1 call hold pending or approved expires with hold.legacy: its expired record, its request deleted, a hold.expired event, its dedupe entry freed; the plan it names (v: 2) is untouched', async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
      const g = gateFixture();
      const plan = await g.plan();
      const pending = await heldPush(g, plan, 'a');
      const approved = await heldPush(g, plan, 'b');
      const key = (id: string): string => holdKeyOf(g.content, id);
      const dedupe = (await holdOf(g, pending)).dedupeKey;
      expect((await g.memory.get<{ holdKey: string }>(dedupe))?.value.holdKey).toBe(key(pending));
      await asLegacy(g, key(pending));
      await asLegacy(g, key(approved), { status: 'approved' });
      expect(await g.gate.legacyPass()).toEqual({ holds: 2, planHolds: 0, plans: 0 });
      for (const id of [pending, approved]) {
        expect(await holdOf(g, id)).toMatchObject({ v: 1, status: 'expired' });
        expect(await g.memory.get(requestKeyOf(key(id)))).toBeUndefined();
        expect(await g.memory.get((await holdOf(g, id)).dedupeKey)).toBeUndefined();
      }
      const expired = await evidence(g, 'expired');
      expect(expired).toHaveLength(2);
      for (const record of expired) expect(record).toMatchObject({ outcome: 'deny', rulesFired: ['hold.legacy'], tool: 'push' });
      expect((await events(g)).filter((e) => e.type === 'hold.expired').map((e) => e.holdId).sort()).toEqual([pending, approved].sort());
      expect((JSON.parse(textOf(await g.call('push', { hold_id: pending }))) as Record<string, string>).status).toBe('expired');
      // The plan is v: 2 and still usable; a second pass ends nothing and writes nothing.
      expect((await planKeys(g)).map(([, p]) => p.status)).toEqual(['approved']);
      const written = (await g.records('evidence/')).length;
      expect(await g.gate.legacyPass()).toEqual({ holds: 0, planHolds: 0, plans: 0 });
      expect((await g.records('evidence/')).length).toBe(written);
    });

    it('a v: 1 plan hold pending expires with plan.legacy and a v: 1 plan pending or approved is closed with a plan record (deny, plan.legacy, its plan ID); each in one batch', async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
      let counting = false;
      const batches: number[] = [];
      const g = watched(() => {
        if (counting) batches.push(1);
      });
      const approvedPlan = await g.plan();
      const holdId = await heldPlan(g);
      expect(holdId).toBeDefined();
      await asLegacy(g, holdKeyOf(g.content, holdId));
      for (const [key] of await planKeys(g)) await asLegacy(g, key);
      const plans = await planKeys(g);
      expect(plans.map(([, p]) => p.status).sort()).toEqual(['approved', 'pending']);
      counting = true;
      expect(await g.gate.legacyPass()).toEqual({ holds: 0, planHolds: 1, plans: 2 });
      expect(batches).toHaveLength(3);
      expect((await planKeys(g)).map(([, p]) => p.status)).toEqual(['closed', 'closed']);
      const hold = (await g.memory.get<PlanHoldRecord>(holdKeyOf(g.content, holdId)))!.value;
      expect(hold).toMatchObject({ v: 1, status: 'expired' });
      expect(await g.memory.get(requestKeyOf(holdKeyOf(g.content, holdId)))).toBeUndefined();
      expect(await evidence(g, 'expired')).toEqual([expect.objectContaining({ outcome: 'deny', rulesFired: ['plan.legacy'], tool: 'declare_intent', holdId })]);
      const closed = await evidence(g, 'plan');
      const legacy = closed.filter((r) => r.rulesFired[0] === 'plan.legacy');
      expect(legacy).toHaveLength(2);
      for (const record of legacy) expect(record).toMatchObject({ outcome: 'deny', tool: 'declare_intent', argHash: null, facts: null });
      expect(new Set(legacy.map((r) => r.planId))).toEqual(new Set(plans.map(([, p]) => p.id)));
      expect((await events(g)).filter((e) => e.type === 'hold.expired')).toEqual([expect.objectContaining({ holdId, status: 'expired', approverRoles: ['lead'] })]);
      // The closed plan is gone for its caller.
      expect(((await g.call('push', { ...PUSH, plan_handle: approvedPlan })) as { isError?: boolean }).isError).toBe(true);
    });

    it('holds already executing or uncertain, every final status, and every v: 2 record are left alone', async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
      const g = gateFixture();
      const plan = await g.plan();
      const ids = { executing: await heldPush(g, plan, 'e'), uncertain: await heldPush(g, plan, 'u'), completed: await heldPush(g, plan, 'c'), denied: await heldPush(g, plan, 'd'), modern: await heldPush(g, plan, 'm') };
      for (const [status, id] of Object.entries(ids)) if (status !== 'modern') await asLegacy(g, holdKeyOf(g.content, id), { status });
      const before = await g.records('hold/');
      const written = (await g.records('evidence/')).length;
      expect(await g.gate.legacyPass()).toEqual({ holds: 0, planHolds: 0, plans: 0 });
      expect(await g.records('hold/')).toEqual(before);
      expect((await g.records('evidence/')).length).toBe(written);
      expect((await holdOf(g, ids.modern)).status).toBe('pending');
    });

    it('a v: 1 plan the pass missed is refused at use: plan.legacy, the expired hint, a denied record', async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
      const g = gateFixture();
      const plan = await g.plan();
      const planKey = (await planKeys(g))[0]![0];
      await asLegacy(g, planKey);
      const refused = await g.call('push', { ...PUSH, branch: 'x', plan_handle: plan });
      expect(refused.isError).toBe(true);
      expect(plain(textOf(refused))).toMatch(/expired/i);
      const denied = await evidence(g, 'denied');
      // As `plan.policy_changed`'s: a stage-6 refusal's record carries no plan ID (the check refused before one was staged).
      expect(denied.at(-1)).toMatchObject({ rulesFired: ['plan.legacy'], outcome: 'deny' });
      // The same plan at v: 2 is used as before.
      await asLegacy(g, planKey, { v: 2 });
      expect(JSON.parse(textOf(await g.call('push', { ...PUSH, branch: 'x', plan_handle: plan }))).status).toBe('held');
    });

    it('two passes at once end each record once; a record an approver changed meanwhile is read again and judged as it is now', async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
      const g = gateFixture();
      const plan = await g.plan();
      const ids = [await heldPush(g, plan, 'a'), await heldPush(g, plan, 'b'), await heldPush(g, plan, 'c')];
      for (const id of ids) await asLegacy(g, holdKeyOf(g.content, id));
      for (const [key] of await planKeys(g)) await asLegacy(g, key);
      const reports = await Promise.all([g.gate.legacyPass(), g.gate.legacyPass()]);
      expect(reports.reduce((n, r) => n + r.holds, 0)).toBe(3);
      expect(reports.reduce((n, r) => n + r.plans, 0)).toBe(1);
      expect((await evidence(g, 'expired')).filter((r) => r.rulesFired[0] === 'hold.legacy')).toHaveLength(3);
      expect((await evidence(g, 'plan')).filter((r) => r.rulesFired[0] === 'plan.legacy')).toHaveLength(1);
      expect((await events(g)).filter((e) => e.type === 'hold.expired')).toHaveLength(3);
    });

    it('a record that becomes executing between the scan and its batch is left alone', async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
      let key = '';
      let race: (() => Promise<void>) | undefined;
      let raced = false;
      // The pass's batch finds the record changed: an approver's run moved the hold to executing just before it.
      const g = watched(async (batch) => {
        if (race !== undefined && batch.put[key] !== undefined && !raced) {
          raced = true;
          await race();
        }
      });
      const plan = await g.plan();
      const id = await heldPush(g, plan);
      key = holdKeyOf(g.content, id);
      await asLegacy(g, key);
      race = () => asLegacy(g, key, { status: 'executing' });
      expect(await g.gate.legacyPass()).toEqual({ holds: 0, planHolds: 0, plans: 0 });
      expect(raced).toBe(true);
      expect((await holdOf(g, id)).status).toBe('executing');
    });

    it('a record that changes under every attempt rejects the pass after eight tries rather than serving with it live', async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
      let key = '';
      let changes = 0;
      let race: (() => Promise<void>) | undefined;
      const g = watched(async (batch) => {
        if (race !== undefined && batch.put[key] !== undefined) {
          changes += 1;
          await race();
        }
      });
      const plan = await g.plan();
      const id = await heldPush(g, plan);
      key = holdKeyOf(g.content, id);
      await asLegacy(g, key);
      // Every batch of the pass finds the record at a newer version (a bump that leaves it pending).
      race = () => asLegacy(g, key);
      await expect(g.gate.legacyPass()).rejects.toThrow('it kept changing');
      expect(changes).toBe(8);
      expect((await holdOf(g, id)).status).toBe('pending');
    });

    it('a batch the journal refuses rejects the pass, which fails startup; nothing is ended', async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12) });
      let refuse = false;
      const g = gateFixture({
        wrap: (memory) => ({
          durability: memory.durability,
          sharing: memory.sharing,
          open: () => memory.open(),
          getMany: memory.getMany,
          get: (k, o) => memory.get(k, o),
          commit: async (b, o) => (refuse && Object.keys(b.put).some((k) => k.startsWith('hold/')) ? { ok: false, conflict: 'journal.failed' } : memory.commit(b, o)),
          close: () => memory.close(),
          scan: (prefix, o) => memory.scan(prefix, o),
        }),
      });
      const plan = await g.plan();
      const id = await heldPush(g, plan);
      await asLegacy(g, holdKeyOf(g.content, id));
      refuse = true;
      await expect(g.gate.legacyPass()).rejects.toThrow("couldn't end a hold or plan written before 21A (journal.failed)");
      expect((await holdOf(g, id)).status).toBe('pending');
    });
  });
});

// ─── Review round 1, batch C (R1-C) ─────────────────────────────────────────────

describe('review round 1 (R1-C)', () => {
  it('R1-C-4: a call hold stores keyed digests of the caller\'s keys, never the raw quotaKey or userKey; the check-back compares digests', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const held = heldOf((await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })).result);
    const [[, record]] = await callHolds(f);
    const ring = f.holdStore.contentKey();
    // The caller's pseudonym is keyed with the principal key (board Q6b; 19-05), the person key with the content key.
    expect(record.principalKey).toBe(principalDigest(f.holdStore.principalKey(), ALICE));
    expect(record.principalKey).not.toBe(principalDigest(ring, ALICE));
    expect(record.userKey).toBe(personDigest(ring, ALICE.userKey));
    // No stored hold record (call or plan hold) carries either raw key, anywhere in it.
    const holds = await f.records('hold/');
    expect(holds.length).toBeGreaterThanOrEqual(1);
    for (const [, value] of holds) {
      for (const raw of [ALICE.quotaKey, ALICE.userKey]) expect(deepContains(value, raw)).toBeUndefined();
    }
    // The check-back finds the caller's own hold by its digest; another principal's check-back gets the unknown-hold answer.
    expect(heldOf((await f.call(ALICE, 'push', { hold_id: held.hold_id })).result)).toMatchObject({ status: 'held', hold_id: held.hold_id });
    expect(plain(textOf(await f.call(BOB, 'push', { hold_id: held.hold_id })))).toBe(GENERIC_REFUSAL_TEXT);
    // The expiry evidence names the same keyed digest as every other record of this principal.
    f.advance(DEFAULT_HOLD_TTL_MS + 1);
    expect((await f.holdStore.sweep()).expired).toBe(1);
    expect((await evidenceOf(f, 'expired')).map((e) => e.principalKey)).toEqual([principalDigest(f.holdStore.principalKey(), ALICE)]);
  });

  it('R1-C-5: a result sealed after the request key changed its bytes under the same key ID takes a fresh seal, not a carried one', async () => {
    let ring = testRing();
    const f = holdFixture({ store: { requestKey: () => ring } });
    const plan = await f.plan(ALICE, ['push']);
    const id = heldOf((await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan })).result).hold_id!;
    const hold = (await f.holdStore.read(id))!;
    // The record names the request key by ID and by check value.
    expect(hold.record.sealKeyId).toBe(ring.active.id);
    expect(hold.record.sealKeyCheck).toBe(ring.active.checkValue);
    await f.memory.commit({ expect: { [hold.key]: hold.version }, put: { [hold.key]: { ...hold.record, status: 'executing' } } });
    const before = ring.active;
    // Other bytes under the same key ID.
    const changed = testRing().active;
    expect(changed.id).toBe(before.id);
    expect(changed.checkValue).not.toBe(before.checkValue);
    ring = Object.freeze({ active: changed, retired: Object.freeze([]), byId: (k: string) => (k === changed.id ? changed : undefined) });
    const result = { content: [{ type: 'text' as const, text: 'ok' }] };
    expect(await f.holdStore.recordResult({ holdId: id, result, status: 'completed', decisionId: 'dec_x' })).toBe(true);
    // The seal came from a reservation under the new bytes' counter; the carried seals stay unused.
    expect((await f.memory.get<number>(sealCounterKey(changed)))?.value).toBe(4096);
    const after = (await f.holdStore.read(id))!;
    expect(after.record.resultSeals).toBe(hold.record.resultSeals);
    expect(await f.holdStore.readResult(id, after)).toEqual(result);
  });
});

// ─── 19-FIX-duties: the expiry sweep marks an execution uncertain once (I-2, M-1) ─────

describe('the sweep and an execution past its deadline (19-FIX-duties I-2)', () => {
  interface Running {
    readonly holdId: string;
    readonly key: string;
    readonly executionId: string;
    readonly opKey: string;
  }

  /** A held push made `executing`: one execution running until a second from now, with its operation record, as the run on approval leaves them. */
  const running = async (f: HoldFixture, branch = 'run'): Promise<Running> => {
    const plan = await f.plan(ALICE, ['push']);
    const holdId = heldOf((await f.call(ALICE, 'push', { ...PUSH, branch, plan_handle: plan })).result).hold_id!;
    const hold = (await f.holdStore.read(holdId))!;
    const now = f.now();
    const opKey = `op/${branch}`;
    const execution: StoredExecution = { id: `exe_${branch}`, attempt: 1, startedAt: now, reservedAt: now, deadline: now + 1000, outcome: 'running', opKey };
    const op: OperationRecord = {
      v: 1,
      status: 'running',
      tool: 'push',
      argHash: hold.record.contentHash,
      decisionId: 'dec_run',
      planId: hold.record.planId,
      policyHash: hold.record.policyHash,
      attempt: 1,
      notAfter: null,
      reservedAt: now,
      keepUntil: null,
      charges: { plan: null, windows: [] },
      result: null,
    };
    const ok = await f.memory.commit({
      expect: { [hold.key]: hold.version, [opKey]: 0 },
      put: { [hold.key]: { ...hold.record, status: 'executing', executions: [execution] }, [opKey]: op },
    });
    expect(ok.ok).toBe(true);
    return { holdId, key: hold.key, executionId: execution.id, opKey };
  };

  /** The run's own settlement at its handler timeout (`src/approvals/run.ts`, a tool with side effects): the operation and the execution in one batch. */
  const timeoutSettles = (f: HoldFixture, run: Running): ReturnType<HoldFixture['quotas']['settleOperation']> =>
    f.quotas.settleOperation({
      opKey: run.opKey,
      now: f.now(),
      change: (op) => ({ ...op, status: 'uncertain' }),
      usage: () => 'keep',
      extra: () =>
        f.holdStore.executionParts({
          holdId: run.holdId,
          executionId: run.executionId,
          outcome: 'uncertain',
          errorClass: 'handler_timeout',
          decisionId: 'dec_run',
          late: false,
          now: f.now(),
        }),
    });

  const uncertainEvents = async (f: HoldFixture): Promise<HoldEvent[]> =>
    (await f.records('outbox/')).map(([, v]) => v as HoldEvent).filter((e) => e.type === 'hold.uncertain');

  it('two sweepers: the second read the execution running before the first marked it; it marks nothing more: one record, one event', async () => {
    const f = holdFixture();
    const run = await running(f);
    f.advance(1000);
    // The second sweeper has scanned `hold/` (the execution still running) and waits there.
    let scanned!: () => void;
    const atScan = new Promise<void>((resolve) => (scanned = resolve));
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => (resume = resolve));
    const paused: StateStore = {
      durability: f.memory.durability,
      sharing: f.memory.sharing,
      open: () => f.memory.open(),
      getMany: f.memory.getMany,
      get: (k, o) => f.memory.get(k, o),
      commit: (b, o) => f.memory.commit(b, o),
      close: () => f.memory.close(),
      async *scan(prefix, o) {
        yield* f.memory.scan(prefix, o);
        if (prefix !== 'hold/') return;
        scanned();
        await resumed;
      },
    };
    const second = createHoldStore({ store: paused, contentKey: () => f.holdStore.contentKey(), requestKey: () => f.holdStore.requestKey(), now: () => f.now() });
    const late = second.sweep();
    await atScan;
    expect(await f.holdStore.sweep()).toMatchObject({ uncertain: 1, errors: 0 });
    resume();
    expect(await late).toMatchObject({ uncertain: 0, errors: 0 });
    const record = (await f.holdStore.read(run.holdId))!.record;
    expect([record.status, record.executions[0]!.outcome, record.executions[0]!.errorClass]).toEqual(['uncertain', 'uncertain', 'copy_died']);
    expect(await evidenceOf(f, 'uncertain')).toHaveLength(1);
    expect(await uncertainEvents(f)).toHaveLength(1);
  });

  it('M-1: the run\'s own timeout settles after the sweep marked its execution copy_died: nothing changes, the state a dead copy leaves', async () => {
    const f = holdFixture();
    const run = await running(f);
    f.advance(1000);
    expect((await f.holdStore.sweep()).uncertain).toBe(1);
    const hold = await f.memory.get(run.key);
    const op = await f.memory.get<OperationRecord>(run.opKey);
    // The timeout's settlement is refused whole: neither the hold nor its operation record changes.
    expect(await timeoutSettles(f, run)).toBe(false);
    expect(await f.memory.get(run.key)).toEqual(hold);
    expect(await f.memory.get(run.opKey)).toEqual(op);
    // What a copy that died leaves: the hold a dead letter marked copy_died, its operation still running (charged).
    expect(hold!.value).toMatchObject({ status: 'uncertain', executions: [{ outcome: 'uncertain', errorClass: 'copy_died' }] });
    expect(op!.value.status).toBe('running');
    expect(await evidenceOf(f, 'uncertain')).toHaveLength(1);
    expect(await uncertainEvents(f)).toHaveLength(1);
  });

  it('M-1: the sweep commits between the timeout\'s read and its commit: the timeout\'s retry finds the execution uncertain and stops', async () => {
    const f = holdFixture();
    const run = await running(f);
    f.advance(1000);
    // The timeout's batch, built while the execution ran, waits at the store; the sweep commits first.
    const pause = f.store.pauseNextCommit();
    const settling = timeoutSettles(f, run);
    await pause.reached;
    expect((await f.holdStore.sweep()).uncertain).toBe(1);
    pause.go();
    expect(await settling).toBe(false);
    expect((await f.memory.get<OperationRecord>(run.opKey))!.value.status).toBe('running');
    expect((await f.holdStore.read(run.holdId))!.record.executions[0]!.errorClass).toBe('copy_died');
    expect(await evidenceOf(f, 'uncertain')).toHaveLength(1);
    expect(await uncertainEvents(f)).toHaveLength(1);
  });

  it('the timeout first: the execution is uncertain (handler_timeout) and the sweep leaves it', async () => {
    const f = holdFixture();
    const run = await running(f);
    expect(await timeoutSettles(f, run)).toBe(true);
    f.advance(1000);
    expect((await f.holdStore.sweep()).uncertain).toBe(0);
    expect((await f.holdStore.read(run.holdId))!.record.executions[0]!.errorClass).toBe('handler_timeout');
    expect((await f.memory.get<OperationRecord>(run.opKey))!.value.status).toBe('uncertain');
    expect(await evidenceOf(f, 'uncertain')).toHaveLength(1);
    expect(await uncertainEvents(f)).toHaveLength(1);
  });
});

describe('a fenced sweep (19-FIX-duties I-2)', () => {
  /** Three pending holds past their expiry, a spent usage window, and the sweep duty's epoch record: its fence. */
  const due = async (): Promise<{ readonly f: HoldFixture; readonly fence: Readonly<Record<string, number>>; readonly holds: string[] }> => {
    const f = holdFixture({ holdTtlMs: 60_000 });
    const plan = await f.plan(ALICE, ['push']);
    const holds: string[] = [];
    for (const branch of ['a', 'b', 'c']) holds.push(heldOf((await f.call(ALICE, 'push', { ...PUSH, branch, plan_handle: plan })).result).hold_id!);
    expect((await f.memory.commit({ expect: { 'usage/spent': 0 }, put: { 'usage/spent': { v: 1, buckets: [], windowSeconds: 60 } } })).ok).toBe(true);
    expect((await f.memory.commit({ put: { [dutyKey('sweep')]: { v: 0, epoch: 1, writer: 1, at: 0 } } })).ok).toBe(true);
    const fence = { [dutyKey('sweep')]: (await f.memory.get(dutyKey('sweep')))!.version };
    f.advance(60_001);
    return { f, fence, holds };
  };
  const statuses = async (f: HoldFixture, holds: string[]): Promise<string[]> =>
    Promise.all(holds.map(async (id) => (await f.holdStore.read(id))!.record.status));
  const NOTHING = { expired: 0, uncertain: 0, deadLetters: 0, results: 0, tombstones: 0, operations: 0, windows: 0, errors: 0 };

  it('every commit carries the fence; while it holds, the sweep does everything', async () => {
    const { f, fence, holds } = await due();
    const commit = vi.spyOn(f.store, 'commit');
    expect(await f.holdStore.sweep({ fence: () => fence })).toEqual({ ...NOTHING, expired: 3, windows: 1 });
    expect(commit).toHaveBeenCalledTimes(4);
    for (const [batch] of commit.mock.calls) expect(batch.expect).toMatchObject(fence);
    expect(await statuses(f, holds)).toEqual(['expired', 'expired', 'expired']);
  });

  it('the fence reads null mid-sweep (the duty was lost): the sweep stops before its next commit, and counts no error', async () => {
    const { f, fence, holds } = await due();
    const commit = vi.spyOn(f.store, 'commit');
    let reads = 0;
    expect(await f.holdStore.sweep({ fence: () => (reads++ === 0 ? fence : null) })).toEqual({ ...NOTHING, expired: 1 });
    expect(commit).toHaveBeenCalledTimes(1);
    expect((await statuses(f, holds)).sort()).toEqual(['expired', 'pending', 'pending']);
    expect(await f.memory.get('usage/spent')).toBeDefined();
    // Null from the start: nothing is committed.
    expect(await f.holdStore.sweep({ fence: () => null })).toEqual(NOTHING);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('a commit refused on the fence (another copy wrote a newer epoch): the sweep stops there, and counts no error', async () => {
    const { f, fence, holds } = await due();
    const found = (await f.memory.get(dutyKey('sweep')))!;
    expect((await f.memory.commit({ expect: { [dutyKey('sweep')]: found.version }, put: { [dutyKey('sweep')]: { v: 0, epoch: 2, writer: 2, at: 1 } } })).ok).toBe(true);
    const commit = vi.spyOn(f.store, 'commit');
    expect(await f.holdStore.sweep({ fence: () => fence })).toEqual(NOTHING);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(await statuses(f, holds)).toEqual(['pending', 'pending', 'pending']);
  });

  it('a conflict on a record, not the fence, skips that record only', async () => {
    const { f, fence, holds } = await due();
    // The first hold's batch waits at the store while its dedupe entry changes: that batch conflicts.
    const pause = f.store.pauseNextCommit();
    const sweeping = f.holdStore.sweep({ fence: () => fence });
    await pause.reached;
    const first = (await callHolds(f)).find(([, r]) => r.status === 'pending')![1];
    const entry = (await f.memory.get(first.dedupeKey))!;
    expect((await f.memory.commit({ expect: { [first.dedupeKey]: entry.version }, put: { [first.dedupeKey]: entry.value } })).ok).toBe(true);
    pause.go();
    expect(await sweeping).toEqual({ ...NOTHING, expired: 2, windows: 1 });
    expect((await statuses(f, holds)).sort()).toEqual(['expired', 'expired', 'pending']);
  });
});

// ─── 19-FIX-duties N-3: the sweep duty's stop waits for a sweep in flight ─────

describe('the sweep duty in a served copy (19-FIX-duties N-3)', () => {
  const roots: string[] = [];
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    for (const close of closers.splice(0)) await close();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  interface Sweeper {
    readonly started: Assembled;
    /** Whether this copy holds `name` in the lock table. */
    holds(name: LockName): boolean;
    /** Hold this copy's next fsync of the journal file: `reached` once it waits, `release()` lets it go on. */
    holdFsync(): { readonly reached: Promise<void>; release(): void };
  }

  /** One served copy on a journal (in-process locks; duties driven by the test), sweeping every 10 ms. */
  const sweeper = async (): Promise<Sweeper> => {
    const root = await mkdtemp(join(tmpdir(), 'mcpack-hsw-'));
    roots.push(root);
    const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
    const tools: BuildToolDefinition[] = [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, handler: async () => 'pong' }];
    const file = join(root, 'manifest.json');
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1,
        deployment: { id: 'sweep-test', generation: 1 },
        evidence: { profile: 'facts' },
        hooks: {},
        rulebook: { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'agent', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } } },
        tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    let hold: { readonly reached: () => void; readonly gate: Promise<void> } | undefined;
    let releaseHeld = (): void => undefined;
    const journalFds = new Set<number>();
    const raw: RawFs = {
      ...nodeRawFs,
      open: async (path, flags, mode) => {
        const fd = await nodeRawFs.open(path, flags, mode);
        if (path.endsWith('/journal')) journalFds.add(fd);
        return fd;
      },
      fsync: async (fd) => {
        const held = hold;
        if (held !== undefined && journalFds.has(fd)) {
          hold = undefined;
          held.reached();
          await held.gate;
        }
        return nodeRawFs.fsync(fd);
      },
    };
    const locks = lockTable().provider();
    const assembled = assembleEnforcing(
      {
        roles: { agent: { tools: '*' } },
        defaultRole: 'agent',
        keys: { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') },
        manifest: { file, hash: loadManifest(file).hash },
        journal: { dir: join(root, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
      },
      {
        ...createBuildBackend(tools),
        serverInfo: { name: 'sweep-test', version: '1.0.0' },
        holdSweepMs: 10,
        journalIo: { allowTmpfsForTests: true, locks, raw, exit: () => undefined, duties: { timers: false }, compactionTimers: false },
        evidenceIo: { log: () => undefined },
      },
    );
    const started = await startAssembled(assembled);
    closers.push(async () => {
      hold = undefined;
      releaseHeld();
      started.handle.destroy();
      await started.journal?.close();
    });
    return {
      started,
      holds: (name) => locks.held(name) !== null,
      holdFsync() {
        let reached!: () => void;
        let release!: () => void;
        const arrived = new Promise<void>((resolve) => (reached = resolve));
        hold = { reached, gate: new Promise<void>((resolve) => (release = resolve)) };
        releaseHeld = () => release();
        return { reached: arrived, release };
      },
    };
  };

  const handleWith = (fence: () => Readonly<Record<string, number>> | null): DutyHandle =>
    ({ name: 'sweep', held: true, lockHeld: true, epoch: 1, takeovers: 0, fence }) as DutyHandle;

  it('its fence: null until the duty starts, the duty\'s while held, null from the stop on, back at the next start', async () => {
    let held: Readonly<Record<string, number>> | null = { [dutyKey('sweep')]: 3 };
    const handle = handleWith(() => held);
    let finish!: () => void;
    let running = Promise.resolve();
    const sweep = createSweepDuty(() => running, 60_000);
    expect(sweep.fence()).toBeNull();
    await sweep.work.start(handle);
    expect(sweep.fence()).toEqual({ [dutyKey('sweep')]: 3 });
    held = null;
    expect(sweep.fence()).toBeNull();
    held = { [dutyKey('sweep')]: 3 };
    // The stop makes the fence null at once, and waits for the sweep in flight.
    running = new Promise<void>((resolve) => (finish = resolve));
    let stopped = false;
    const stopping = Promise.resolve(sweep.work.stop('lost')).then(() => (stopped = true));
    expect(sweep.fence()).toBeNull();
    for (let i = 0; i < 100; i += 1) await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await stopping;
    await sweep.work.start(handle);
    expect(sweep.fence()).toEqual({ [dutyKey('sweep')]: 3 });
  });

  it('its stop waits for a sweep that never ends at most waitMs', async () => {
    vi.useFakeTimers();
    const sweep = createSweepDuty(() => new Promise<void>(() => undefined), 2_000);
    await sweep.work.start(handleWith(() => ({ [dutyKey('sweep')]: 1 })));
    let stopped = false;
    const stopping = Promise.resolve(sweep.work.stop('stopped')).then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(stopped).toBe(true);
  });

  it('a stop with a sweep\'s commit in flight waits for it before the duty\'s lock is released', async () => {
    const s = await sweeper();
    const duties = s.started.journal!.duties()!;
    expect(duties.held('sweep')).toBe(true);
    // A spent usage window, for the next sweep to delete; that sweep's commit waits at its fsync.
    expect((await s.started.journal!.store()!.commit({ expect: { 'usage/spent': 0 }, put: { 'usage/spent': { v: 1, buckets: [], windowSeconds: 60 } } })).ok).toBe(true);
    const sweepFsync = s.holdFsync();
    await sweepFsync.reached;
    let stopped = false;
    const stopping = duties.unregister('sweep').then(() => (stopped = true));
    // Event-loop turns, not time: nothing but the held fsync can finish the sweep, so the stop must still wait.
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    expect(s.holds('duty-sweep')).toBe(true);
    sweepFsync.release();
    await stopping;
    expect(s.holds('duty-sweep')).toBe(false);
    expect(s.started.gate.holdMetrics()).toMatchObject({ windows: 1, errors: 0 });
  });
});

// ─── Hold limits and admission by exact fitting (21A-07b; contracts draft §5.3) ───────────────────────────────

/**
 * A hold admission over a store that stamps a 64-character `upstream` and applies the profile, as the gate's does,
 * with 32-character key IDs (the longest) and a hand-built rulebook entry: the tool's name, the caller's role, the
 * engine's strings, the rule IDs and the scores are the test's, at the escaping bounds of the draft's section 5.3.
 * The call goes through the real `createHoldAdmission`, sealing and store; the records it writes are read back.
 * Everything reads the harness's time `T`, the store's `notAfter` checks too, so no result depends on the calendar.
 */
function limitsHarness(input: { readonly profile?: EvidenceProfile; readonly tool?: string; readonly alsoApprovedBy?: readonly string[]; readonly roles?: readonly string[]; readonly effectBytes?: number; readonly upstream?: string } = {}) {
  const T = Date.UTC(2026, 11, 16, 12);
  const tool = input.tool ?? 'x';
  const profile = input.profile ?? 'raw';
  const store = shapedStore(profile, input.upstream ?? 'u'.repeat(64), createGateClock({ wall: () => T }));
  const content = ringOf(keyOf('c'.repeat(32)));
  const principalRing = ringOf(keyOf('p'.repeat(32)));
  const request = ringOf(keyOf('r'.repeat(32)));
  const holdStore = createHoldStore({ store, contentKey: () => content, principalKey: () => principalRing, requestKey: () => request, now: () => T });
  // `{"effect":"…"}`: 13 bytes of JSON around the text, so the facts are exactly `effectBytes` (1,024 by default).
  const effect = 'e'.repeat((input.effectBytes ?? PERSISTED_LIMITS.factsBytes) - 13);
  const rule = {
    needsPlan: false,
    effect,
    hold: { windowSeconds: 0, when: [], approverRole: 'lead', alsoApprovedBy: input.alsoApprovedBy ?? [] },
    forbiddenFor: [],
    denyIf: [],
    sideEffects: 'once',
    handlerTimeoutMs: 1000,
  };
  const rulebook = { version: 1, tools: { [tool]: rule }, planCaps: {}, planApproverRole: 'lead', rollingCaps: [], admission: { ...DEFAULT_ADMISSION, perRole: {} } } as unknown as NormalisedRulebook;
  const policy = `sha384:${'0'.repeat(96)}` as const;
  const options = { rulebook, policyHash: policy, evidenceProfile: profile, ...(input.roles === undefined ? {} : { roles: input.roles }) };
  const admit = createHoldAdmission(holdStore, options);
  const predict = createHoldPrediction(holdStore, options);
  const decisionId = 'dec_AAAAAAAAAAAAAAAAAAAAAA';
  const staged = (args: Record<string, unknown>, extra: { principal?: Principal; role?: string; scores?: Record<string, number> } = {}): StagedCall =>
    Object.freeze({
      decisionId,
      principal: extra.principal ?? ALICE,
      role: 'role' in extra ? extra.role : 'agent',
      tool,
      args,
      canonicalArgs: canonicalise(args),
      measure: 1,
      plan: undefined,
      now: T,
      operationId: 'op',
      ...(extra.scores === undefined ? {} : { scores: extra.scores }),
    }) as StagedCall;
  const decision = (ids: readonly string[], engine = { name: 'engine', version: '1' }, found?: readonly string[]): Decision => {
    const made = Object.freeze({
      outcome: 'hold' as const,
      decisionId,
      policyHash: policy,
      engine,
      scores: {},
      rulesFired: ids.map((id) => ({ id, severity: 'high' as const })),
      hold: { reason: 'test', approverRole: 'lead' },
    }) as Decision;
    if (found !== undefined) noteEngineHits(made, found, ids);
    return made;
  };
  const all = async <T>(prefix: string): Promise<T[]> => {
    const out: T[] = [];
    for await (const [, entry] of store.scan(prefix)) out.push(entry.value as T);
    return out;
  };
  const phase = async (name: string): Promise<CallerEvidenceRecord[]> => (await all<CallerEvidenceRecord>('evidence/')).filter((r) => r.phase === name);
  return {
    T, tool, store, content, request, holdStore, admit, predict, staged, decision, all, phase, decisionId,
    /** What admission wrote: holds, sealed requests and hold.created events. */
    written: async () => ({ holds: (await all('hold/')).length, requests: (await all('hold-request/')).length, events: (await all('outbox/')).length }),
    /** A written record as the journal writer measures it. */
    bytes: (record: CallerEvidenceRecord): number => committedBytesOf(store, record),
  };
}

type LimitsHarness = ReturnType<typeof limitsHarness>;

/** `n` rule IDs of 64 ASCII bytes, distinct. */
const asciiRules = (n: number): string[] => Array.from({ length: n }, (_, i) => `${i.toString(36).padStart(2, '0')}${'r'.repeat(62)}`);
/** `n` rule IDs of 64 worst-escaped bytes, distinct. */
const worstRules = (n: number): string[] => Array.from({ length: n }, (_, i) => worstName(i));
/** `n` scores named like `names(n)`, each value 25 bytes of JSON. */
const scoresOf = (names: readonly string[]): Record<string, number> => Object.fromEntries(names.map((name) => [name, -0.0000012345678901234567]));
/** Arguments `{ note }` whose canonical `{ tool, args }` is exactly `bytes` long. */
const argsOfBytes = (tool: string, bytes: number): Record<string, unknown> => {
  const base = Buffer.byteLength(canonicalise({ tool, args: { note: '' } }), 'utf8');
  const args = { note: 'n'.repeat(bytes - base) };
  expect(Buffer.byteLength(canonicalise({ tool, args }), 'utf8')).toBe(bytes);
  return args;
};
const statusOf = (result: CallToolResult): string | undefined => (result.isError === true ? undefined : (JSON.parse(textOf(result)) as { status?: string }).status);
const principalOfBytes = (bytes: number): Principal => {
  const base = JSON.stringify(ALICE).length;
  const made = testPrincipal({ subject: ALICE.subject, clientId: ALICE.clientId, userKey: `${ALICE.userKey}${'u'.repeat(bytes - base)}` });
  expect(Buffer.byteLength(JSON.stringify(made), 'utf8')).toBe(bytes);
  return made;
};

describe('hold limits (A-29; 21A-07b)', () => {
  it('the harness reads its own time, never the calendar: with the system clock a year past its holds\' expiry, a call is still held (21A-fix13)', async () => {
    vi.useFakeTimers({ now: Date.UTC(2027, 11, 16, 12), toFake: ['Date'] });
    try {
      const h = limitsHarness();
      expect(Date.now()).toBeGreaterThan(h.T + DEFAULT_HOLD_TTL_MS);
      expect(statusOf(await h.admit(h.staged({ note: 'a' }), h.decision(['r'])))).toBe('held');
      expect(await h.written()).toEqual({ holds: 1, requests: 1, events: 1 });
      expect(await h.phase('denied')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('limit 1: 16 rule IDs held, 17 refused hold.too_many_rules, counted on the engine\'s full list before its cap; nothing sealed or stored', async () => {
    const h = limitsHarness();
    const args = { note: 'a' };
    // 16 kept of 16 found.
    const ok = await h.admit(h.staged(args), h.decision(asciiRules(16), undefined, asciiRules(16)));
    expect(statusOf(ok)).toBe('held');
    expect((await h.phase('held'))[0]).toMatchObject({ rulesFired: asciiRules(16) });
    expect((await h.phase('held'))[0]!.cut).toBeUndefined();

    // 16 kept of 17 found: the engine's cap hid the seventeenth.
    const g = limitsHarness();
    const refused = await g.admit(g.staged(args), g.decision(asciiRules(16), undefined, asciiRules(17)));
    expect(plain(textOf(refused))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await g.written()).toEqual({ holds: 0, requests: 0, events: 0 });
    const [denied] = await g.phase('denied');
    expect(denied).toMatchObject({ outcome: 'deny', holdId: null });
    // That rule first, then the engine's hits cut to 16, said so.
    expect(denied!.rulesFired).toEqual(['hold.too_many_rules', ...asciiRules(15)]);
    expect(denied!.cut).toEqual(['rulesFired']);
    expect(denied!.argHash).toBe(contentHashOf(g.content, 'x', canonicalise(args)));
    expect(await g.phase('held')).toEqual([]);

    // A decision with no recorded full list counts what it lists.
    const h2 = limitsHarness();
    expect(plain(textOf(await h2.admit(h2.staged(args), h2.decision(asciiRules(17)))))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await h2.phase('denied'))[0]!.rulesFired[0]).toBe('hold.too_many_rules');
    // Seventeen hits of one ID are one rule.
    const h3 = limitsHarness();
    expect(statusOf(await h3.admit(h3.staged(args), h3.decision(['same'], undefined, Array.from({ length: 17 }, () => 'same'))))).toBe('held');
  });

  it('limit 1, through the rule engine: a rulebook entry with 16 matching conditions and a crossed threshold fires 17 and is refused; with 15 it holds', async () => {
    const conditions = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${String(i).padStart(2, '0')}`, arg: '/note', op: 'exists' as const }));
    const withConditions = (n: number): Rulebook => ({
      ...RULEBOOK,
      tools: { ...RULEBOOK.tools, export_report: { ...RULEBOOK.tools.export_report!, hold: { approvalThreshold: 0, when: conditions(n), approverRole: 'lead' } } },
    });
    const sixteen = holdFixture({ rulebook: withConditions(16) });
    const plan = await sixteen.plan(ALICE, ['export_report']);
    const out = await sixteen.call(ALICE, 'export_report', { name: 'r', note: 'x', plan_handle: plan });
    expect(out).toMatchObject({ stage: 8 });
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    const denied = await evidenceOf(sixteen, 'denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]!.rulesFired[0]).toBe('hold.too_many_rules');
    expect(denied[0]!.rulesFired).toHaveLength(16);
    expect(denied[0]!.cut).toEqual(['rulesFired']);
    expect(await callHolds(sixteen)).toHaveLength(0);
    // The threshold alone (no `note`, so no condition matches) holds.
    expect(heldOf((await sixteen.call(ALICE, 'export_report', { name: 'r', plan_handle: plan })).result).status).toBe('held');

    const fifteen = holdFixture({ rulebook: withConditions(15) });
    const plan15 = await fifteen.plan(ALICE, ['export_report']);
    expect(heldOf((await fifteen.call(ALICE, 'export_report', { name: 'r', note: 'x', plan_handle: plan15 })).result).status).toBe('held');
    expect((await evidenceOf(fifteen, 'held'))[0]!.rulesFired).toHaveLength(16);
  });

  it('limit 3: a principal of 2,048 bytes of JSON is held, one of 2,049 refused hold.request_too_large with its fact, small arguments or not, before sealing', async () => {
    const ok = limitsHarness();
    expect(statusOf(await ok.admit(ok.staged({ note: 'a' }, { principal: principalOfBytes(2048) }), ok.decision(['r'])))).toBe('held');
    const over = limitsHarness();
    const out = await over.admit(over.staged({ note: 'a' }, { principal: principalOfBytes(2049) }), over.decision(['r']));
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await over.written()).toEqual({ holds: 0, requests: 0, events: 0 });
    expect(await over.phase('denied')).toEqual([expect.objectContaining({ rulesFired: ['hold.request_too_large'], facts: { 'hold.request_too_large': true } })]);
    // The request bound still reads as before.
    const big = limitsHarness();
    expect(plain(textOf(await big.admit(big.staged(argsOfBytes('x', PERSISTED_LIMITS.heldRequestBytes + 1) as Record<string, unknown>), big.decision(['r']))))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await big.phase('denied'))[0]!.rulesFired).toEqual(['hold.request_too_large']);
  });
});

describe('hold admission by exact fitting (A-23, 21A-07b)', () => {
  const POLICY = `sha384:${'0'.repeat(96)}` as const;
  const BOUND = PERSISTED_LIMITS.heldRequestBytes;
  const WORST = worstText(PERSISTED_LIMITS.roleBytes);
  /** The names the draft's worst vectors use: role, engine strings, the 16 rules and 16 scores, all at the escaping bound. */
  const worst = { role: WORST, engine: { name: WORST, version: WORST }, rules: worstRules(16), scoreNames: worstRules(16) };
  const ascii = { role: 'r'.repeat(64), engine: { name: 'e'.repeat(64), version: 'v'.repeat(64) }, rules: asciiRules(16), scoreNames: asciiRules(16).map((id) => `s${id.slice(1)}`) };

  /** One admission, through the real code; the written `held` record, or the refusal. */
  async function run(
    h: LimitsHarness,
    names: { role: string; engine: { name: string; version: string }; rules: readonly string[]; scoreNames: readonly string[] },
    args: Record<string, unknown>,
    scores = true,
  ) {
    const call = h.staged(args, { role: names.role, ...(scores ? { scores: scoresOf(names.scoreNames) } : {}) });
    const result = await h.admit(call, h.decision(names.rules, names.engine, names.rules));
    const [held] = await h.phase('held');
    return { result, held, status: statusOf(result) };
  }

  it('H1: a held record of ASCII names (16 rules and scores, a 128-byte tool, role and engine of 64) fits whole', async () => {
    const tool = 't'.repeat(128);
    const h = limitsHarness({ profile: 'facts', tool, roles: [ascii.role] });
    const out = await run(h, ascii, { note: 'a' });
    expect(out.status).toBe('held');
    expect(out.held!.cut).toBeUndefined();
    expect(Object.keys(out.held!.scores!)).toHaveLength(16);
    expect(h.bytes(out.held!)).toBe(FIGURES.H1);
  });

  it('H2: worst escaping everywhere (a 128-control-character tool, 16 rules, 16 scores) is held after step 4: cut scores, the first 4 kept', async () => {
    const h = limitsHarness({ profile: 'facts', tool: worstText(128), roles: [WORST] });
    const out = await run(h, worst, { note: 'a' });
    expect(out.status).toBe('held');
    expect(out.held!.cut).toEqual(['scores']);
    expect(Object.keys(out.held!.scores!)).toEqual(worst.scoreNames.slice().sort().slice(0, 4));
    expect(out.held!.rulesFired).toEqual(worst.rules);
    expect(h.bytes(out.held!)).toBe(FIGURES.H2);
    expect(h.bytes(out.held!)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
  });

  it('H3: raw arguments at the held-request bound with ASCII names and tool x fit whole: held, nothing cut', async () => {
    const h = limitsHarness({ roles: [ascii.role] });
    const out = await run(h, ascii, argsOfBytes('x', BOUND));
    expect(out.status).toBe('held');
    expect(out.held!.cut).toBeUndefined();
    expect(out.held!.args).toEqual(argsOfBytes('x', BOUND));
    expect(h.bytes(out.held!)).toBe(FIGURES.H3);
  });

  it('H5: raw arguments at the bound, ASCII rule IDs, worst escaping elsewhere: held after step 4, cut scores, 4 kept', async () => {
    const h = limitsHarness({ roles: [WORST] });
    const out = await run(h, { ...worst, rules: ascii.rules }, argsOfBytes('x', BOUND));
    expect(out.status).toBe('held');
    expect(out.held!.cut).toEqual(['scores']);
    expect(Object.keys(out.held!.scores!)).toHaveLength(4);
    expect(h.bytes(out.held!)).toBe(FIGURES.H5);
  });

  it('H4: raw arguments at the bound with worst escaping everywhere is refused record_too_large, and nothing is held (B-21A-21: the old worst case, with ASCII roles, admitted it)', async () => {
    const h = limitsHarness({ roles: [WORST] });
    const out = await run(h, worst, argsOfBytes('x', BOUND));
    expect(out.status).toBeUndefined();
    expect(plain(textOf(out.result))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await h.written()).toEqual({ holds: 0, requests: 0, events: 0 });
    expect(out.held).toBeUndefined();
    const [denied] = await h.phase('denied');
    expect(denied!.rulesFired).toEqual(['record_too_large']);
    // Its denied record is written, as every refusal's is.
    expect(h.bytes(denied!)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
  });

  it('a call the old worst case refused is held: raw arguments at the bound under an ordinary role and principal', async () => {
    const h = limitsHarness({ roles: ['lead', 'agent'] });
    const call = h.staged(argsOfBytes('x', BOUND));
    expect(statusOf(await h.admit(call, h.decision(['r'])))).toBe('held');
    expect(await h.written()).toEqual({ holds: 1, requests: 1, events: 1 });
  });

  it('a held record of exactly 16,383 and 16,384 bytes is admitted with its later records fitting, and one of 16,385 is refused record_too_large (the padded fixture: tool x, 1,024-byte facts, worst-escaped names, raw arguments)', async () => {
    const names = { ...worst, scoreNames: [] as string[] };
    const admitted = async (target: number) => {
      // The record grows one byte for each byte of `note`: measure with none, then pad to `target`.
      const probe = limitsHarness({ roles: [WORST] });
      const base = probe.bytes((await run(probe, names, { note: '' }, false)).held!);
      const h = limitsHarness({ roles: [WORST] });
      const args = { note: 'n'.repeat(target - base) };
      return { h, args, ...(await run(h, names, args, false)) };
    };
    for (const target of [PERSISTED_LIMITS.recordBytes - 1, PERSISTED_LIMITS.recordBytes]) {
      const { h, args, held, status } = await admitted(target);
      expect(status).toBe('held');
      expect(held!.cut).toBeUndefined();
      expect(h.bytes(held!)).toBe(target);
      expect(await h.written()).toEqual({ holds: 1, requests: 1, events: 1 });
      // Every later record of the hold fits: the run's authorized record at its largest, and the sealed request and
      // the stored hold, which admission measured on the way (the writer refused nothing).
      expect(h.bytes(runAuthorized(h, 'x', args, FACTS))).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
    }
    const over = await admitted(PERSISTED_LIMITS.recordBytes + 1);
    expect(over.status).toBeUndefined();
    expect(plain(textOf(over.result))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await over.h.written()).toEqual({ holds: 0, requests: 0, events: 0 });
    expect((await over.h.phase('denied')).map((r) => r.rulesFired)).toEqual([['record_too_large']]);
  });

  it('step 5 is a guard on the longest configured upstream: a run\'s authorized record that would not fit (a 600-character upstream) is refused at admission', async () => {
    const fits = limitsHarness({ roles: [WORST] });
    expect(statusOf(await fits.admit(fits.staged(argsOfBytes('x', BOUND), { role: WORST }), fits.decision(['r'])))).toBe('held');
    const long = limitsHarness({ roles: [WORST], upstream: 'u'.repeat(600) });
    const out = await long.admit(long.staged(argsOfBytes('x', BOUND), { role: WORST }), long.decision(['r']));
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await long.written()).toEqual({ holds: 0, requests: 0, events: 0 });
    expect((await long.phase('denied')).map((r) => r.rulesFired)).toEqual([['record_too_large']]);
    // The held record itself fitted: only the run's record decided it.
    expect(long.bytes(runAuthorized(long, 'x', argsOfBytes('x', BOUND), FACTS))).toBeGreaterThan(PERSISTED_LIMITS.recordBytes);
  });

  it('step 6 counts the longest configured role by its JSON form: alsoApprovedBy lists the ASCII worst case admitted are refused when a role that JSON escapes is configured (B-21A-21)', async () => {
    const approvers = (n: number): string[] => Array.from({ length: n }, (_, i) => `a${String(i).padStart(4, '0')}${'r'.repeat(59)}`);
    const outcome = async (n: number, roles: readonly string[]) => {
      const h = limitsHarness({ profile: 'facts', alsoApprovedBy: approvers(n), roles });
      return statusOf(await h.admit(h.staged({ note: 'a' }, { role: 'agent' }), h.decision(['r'])));
    };
    // The largest list the ASCII worst case holds.
    let n = 1;
    while ((await outcome(n + 1, ['lead'])) === 'held') n += 1;
    expect(n).toBeGreaterThan(10);
    expect(await outcome(n, ['lead'])).toBe('held');
    expect(await outcome(n + 1, ['lead'])).toBeUndefined();
    // The same list, with a configured role of 64 control characters: its callerRole and two approver roles cost 322 bytes each more.
    expect(await outcome(n, [WORST])).toBeUndefined();
  });

  // ─── The records a held call writes later: R1 to R3, and P, at the bounds ─────────────────────────────────

  /** A run's `authorized` record at its largest, rebuilt here from the contracts draft's description (not from admission's code). */
  const runAuthorized = (h: LimitsHarness, tool: string, args: unknown, facts: Record<string, unknown> | null): CallerEvidenceRecord =>
    buildCallerEvidence({
      ts: h.T,
      phase: 'authorized',
      decisionId: h.decisionId,
      principalKey: longDigest('a'),
      role: WORST,
      tool,
      argHash: longDigest('b'),
      ...(args === undefined ? {} : { args }),
      outcome: 'allow',
      rulesFired: ['hold.run'],
      planId: null,
      holdId: `hold_${'h'.repeat(32)}`,
      policyHash: POLICY,
      facts: facts as never,
      approval: {
        decision: 'redispatch',
        executionId: 'x'.repeat(64),
        newExecutionId: 'x'.repeat(64),
        approverKey: longDigest('c'),
        approverRole: WORST,
        approverKind: 'verified',
        selfApproval: false,
        statementDigest: POLICY,
        actionDigest: POLICY,
        attestation: 'A'.repeat(PERSISTED_LIMITS.attestationBytes),
      },
    });
  const FACTS = { effect: 'e'.repeat(PERSISTED_LIMITS.factsBytes - 13) };

  it('R1 and R2: a run\'s authorized record, raw arguments at the bound, the largest approval, fits with the tool x or a 128-control-character tool (they share the bound)', () => {
    const h = limitsHarness();
    const r1 = h.bytes(runAuthorized(h, 'x', argsOfBytes('x', BOUND), FACTS));
    const r2 = h.bytes(runAuthorized(h, worstText(128), argsOfBytes(worstText(128), BOUND), FACTS));
    expect(r1).toBe(FIGURES.R1);
    // The tool's name is JSON-escaped in the record (770 bytes against 3), but it shares the bound's bytes with the arguments.
    expect(r2).toBe(FIGURES.R2);
    expect(Math.max(r1, r2)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
  });

  it('R3: a run\'s authorized record with facts and no arguments fits with a 128-control-character tool', () => {
    const h = limitsHarness({ profile: 'facts' });
    expect(h.bytes(runAuthorized(h, worstText(128), undefined, FACTS))).toBe(FIGURES.R3);
  });

  it('P: the sealed request at the held-request bound with tool x, a worst-escaped role and a principal of 2,048 bytes fits with room to spare', async () => {
    const h = limitsHarness({ roles: [WORST] });
    const principal = principalOfBytes(PERSISTED_LIMITS.heldPrincipalBytes);
    const call = h.staged(argsOfBytes('x', BOUND), { principal, role: WORST });
    expect(statusOf(await h.admit(call, h.decision(['r'])))).toBe('held');
    const sealedRequests: [string, unknown][] = [];
    for await (const [k, entry] of h.store.scan('hold-request/')) sealedRequests.push([k, entry.value]);
    expect(sealedRequests).toHaveLength(1);
    // The sealed request's record, its 154-byte key (`hold-request/` and a keyed digest) included.
    expect(sealedRequests[0]![0]).toHaveLength(154);
    const recordBytes = Buffer.byteLength(JSON.stringify(sealedRequests[0]), 'utf8');
    expect(recordBytes).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
    expect(PERSISTED_LIMITS.recordBytes - recordBytes).toBe(FIGURES.P_SPARE);
  });
});

/** The measured sizes of the draft's vectors, as the writer measures them (without `meta`, which 21A-23 adds). */
const FIGURES = {
  H1: 5082,
  H2: 11_983,
  H3: 13_135,
  H5: 14_276,
  R1: 15_913,
  R2: 15_913,
  R3: 8500,
  P_SPARE: 1230,
};

describe('21A-23: the held vectors with `meta`, at the legal maxima (draft 5.3)', () => {
  const BOUND = PERSISTED_LIMITS.heldRequestBytes;
  const WORST = worstText(PERSISTED_LIMITS.roleBytes);
  const worst = { role: WORST, engine: { name: WORST, version: WORST }, rules: worstRules(16), scoreNames: worstRules(16) };
  const ascii = { role: 'r'.repeat(64), engine: { name: 'e'.repeat(64), version: 'v'.repeat(64) }, rules: asciiRules(16), scoreNames: asciiRules(16).map((id) => `s${id.slice(1)}`) };
  /** A held call under a plan carries its 27-character ID (`plan_` and 22 base64url characters, src/plans/plan-store.ts). */
  const planOf = (tool: string) => Object.freeze({ id: `plan_${'A'.repeat(22)}`, tools: [tool], limits: {}, used: {}, targets: {}, expiresAt: Number.MAX_SAFE_INTEGER });
  /** `n` distinct 64-byte ASCII `_meta` names (the key syntax is ASCII), as the gate judges them in enforce. */
  const metaOf = (n: number) =>
    judgeCallerMeta(Object.fromEntries(Array.from({ length: n }, (_, i) => [`a${String(i).padStart(3, '0')}${'m'.repeat(60)}`, 'v'])), undefined, 'enforce');

  async function run(h: LimitsHarness, names: typeof worst, args: Record<string, unknown>, metaNames = 16) {
    const call = { ...h.staged(args, { role: names.role, scores: scoresOf(names.scoreNames) }), plan: planOf(h.tool), meta: metaOf(metaNames) } as unknown as StagedCall;
    const decision = h.decision(names.rules, names.engine, names.rules);
    const predicted = h.predict(call, decision);
    const result = await h.admit(call, decision);
    const [held] = await h.phase('held');
    return { result, held, predicted, status: statusOf(result) };
  }

  it('H1: ASCII names, a 128-byte tool, 16 meta names, under a plan: 6,226 bytes, nothing cut (the draft\'s 6,246 is 20 bytes over its own fields)', async () => {
    const h = limitsHarness({ profile: 'facts', tool: 't'.repeat(128), roles: [ascii.role] });
    const out = await run(h, ascii, { note: 'a' });
    expect(out.status).toBe('held');
    expect(out.held!.cut).toBeUndefined();
    expect(out.held!.planId).toBe(`plan_${'A'.repeat(22)}`);
    expect(out.held!.meta).toEqual({ received: metaOf(16)!.received, dropped: 16, hash: null });
    expect(h.bytes(out.held!)).toBe(6_226);
  });

  it('H2: worst escaping everywhere, 16 meta names, under a plan: held after step 4 at the draft\'s 12,063 bytes, cut meta and scores, 4 kept', async () => {
    const h = limitsHarness({ profile: 'facts', tool: worstText(128), roles: [WORST] });
    const out = await run(h, worst, { note: 'a' });
    expect(out.status).toBe('held');
    expect(out.held!.cut).toEqual(['meta', 'scores']);
    expect(out.held!.meta).toEqual({ received: [], dropped: 16, hash: null });
    expect(Object.keys(out.held!.scores!)).toEqual(worst.scoreNames.slice().sort().slice(0, 4));
    expect(out.held!.rulesFired).toEqual(worst.rules);
    expect(h.bytes(out.held!)).toBe(12_063);
  });

  it('H3: raw arguments at the bound, ASCII names, tool x: 14,279 bytes, nothing cut (the draft\'s 14,299 is 20 over, as H1)', async () => {
    const h = limitsHarness({ roles: [ascii.role] });
    const out = await run(h, ascii, argsOfBytes('x', BOUND));
    expect(out.status).toBe('held');
    expect(out.held!.cut).toBeUndefined();
    expect(h.bytes(out.held!)).toBe(14_279);
  });

  it('H5: raw at the bound, ASCII rule IDs, worst escaping elsewhere: held after step 4, cut meta and scores, 4 kept: 14,356 bytes (the draft\'s 14,376 is 20 over, as H1)', async () => {
    const h = limitsHarness({ roles: [WORST] });
    const out = await run(h, { ...worst, rules: ascii.rules }, argsOfBytes('x', BOUND));
    expect(out.status).toBe('held');
    expect(out.held!.cut).toEqual(['meta', 'scores']);
    expect(Object.keys(out.held!.scores!)).toHaveLength(4);
    expect(h.bytes(out.held!)).toBe(14_356);
  });

  it('H4: raw at the bound with worst escaping everywhere is refused record_too_large, and watch\'s stage 8 prediction says the same', async () => {
    const h = limitsHarness({ roles: [WORST] });
    const out = await run(h, worst, argsOfBytes('x', BOUND));
    expect(out.status).toBeUndefined();
    expect(out.predicted?.rule).toBe('record_too_large');
    expect(plain(textOf(out.result))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await h.written()).toEqual({ holds: 0, requests: 0, events: 0 });
  });

  // H4's line (draft 5.3): bytes of argument JSON with tool x, 1,024-byte facts and worst escaping, by the number of
  // `_meta` names received: 16 or fewer, no `truncated`; 17 to 99, `truncated` kept (17 bytes); a byte less for each
  // further digit of `meta.dropped`, which on a hold counts every received name.
  it.each([
    [16, 6_743],
    [17, 6_726],
    [99, 6_726],
    [100, 6_725],
    [1_000, 6_724],
  ])('H4\'s line with %i meta names: %i bytes of arguments are held at exactly 16,384 bytes with every later record proven; one more is refused, and predicted refused', async (count, line) => {
    const argsOf = (bytes: number) => ({ a: 'z'.repeat(bytes - 8) });
    expect(Buffer.byteLength(canonicalise(argsOf(line)), 'utf8')).toBe(line);
    const at = limitsHarness({ roles: [WORST] });
    const fits = await run(at, worst, argsOf(line), count);
    expect(fits.status).toBe('held');
    expect(fits.predicted).toBeUndefined();
    expect(at.bytes(fits.held!)).toBe(PERSISTED_LIMITS.recordBytes);
    expect(fits.held!.cut).toEqual(['meta', 'scores']);
    expect(fits.held!.meta).toEqual({ received: [], dropped: count, hash: null, ...(count > 16 ? { truncated: true } : {}) });
    expect(fits.held!.planId).toBe(`plan_${'A'.repeat(22)}`);
    // Admission proved the run's authorized record and the stored hold (steps 5 and 6) and wrote the hold.
    expect(await at.written()).toEqual({ holds: 1, requests: 1, events: 1 });
    const over = limitsHarness({ roles: [WORST] });
    const refused = await run(over, worst, argsOf(line + 1), count);
    expect(refused.status).toBeUndefined();
    expect(refused.predicted?.rule).toBe('record_too_large');
    expect(await over.written()).toEqual({ holds: 0, requests: 0, events: 0 });
    expect((await over.phase('denied')).map((r) => r.rulesFired)).toEqual([['record_too_large']]);
  });
});

describe('a call hold whose commit did not resolve (21A-08b; draft 2.7)', () => {
  const UNAVAILABLE = (text: string): string => text.replace(DEC, '');
  const isHoldBatch = (b: CommitBatch): boolean => Object.keys(b.put).some((k) => k.startsWith('hold/'));
  const heldCall = async (f: HoldFixture) => f.call(ALICE, 'push', { ...PUSH, plan_handle: await f.plan(ALICE, ['push']) });

  /** The store answers `durable_timeout` for the hold's batch and keeps it: it may land later. */
  const timingOut = async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const original = f.store.commit.bind(f.store);
    const queued: CommitBatch[] = [];
    vi.spyOn(f.store, 'commit').mockImplementation(async (b, o) => {
      if (!isHoldBatch(b)) return original(b, o);
      queued.push(b);
      return { ok: false, conflict: 'durable_timeout' };
    });
    return { f, plan, queued, original, call: () => f.call(ALICE, 'push', { ...PUSH, plan_handle: plan }) };
  };

  it('answers UNAVAILABLE, isError, with no hold_id and no retry advice; no record, no hold, nothing runs', async () => {
    const t = await timingOut();
    const outcome = await t.call();
    expect(outcome).toMatchObject({ stage: 8, outcome: 'hold' });
    expect(outcome.result.isError).toBe(true);
    expect(UNAVAILABLE(textOf(outcome.result))).toBe(UNAVAILABLE_TEXT);
    expect(textOf(outcome.result)).toMatch(DEC);
    // Without the decision ID: it is random and can spell "try".
    expect(UNAVAILABLE(textOf(outcome.result))).not.toMatch(/hold_|again|retry|try/i);
    expect(await callHolds(t.f)).toHaveLength(0);
    expect((await evidenceOf(t.f, 'denied')).length + (await evidenceOf(t.f, 'held')).length).toBe(0);
    expect(t.f.upstream.received).toHaveLength(0);
  });

  it('a JournalFailedError rejection answers the same', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const original = f.store.commit.bind(f.store);
    vi.spyOn(f.store, 'commit').mockImplementation(async (b, o) => {
      if (isHoldBatch(b)) throw new JournalFailedError({ op: 'append', code: 'EIO' } as never);
      return original(b, o);
    });
    const outcome = await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan });
    expect(UNAVAILABLE(textOf(outcome.result))).toBe(UNAVAILABLE_TEXT);
    expect(await callHolds(f)).toHaveLength(0);
    expect(await evidenceOf(f, 'denied')).toHaveLength(0);
  });

  it('a batch that lands late is an ordinary pending hold: one held record and hold.created; a retry after the landing gets its hold_id', async () => {
    const t = await timingOut();
    expect(UNAVAILABLE(textOf((await t.call()).result))).toBe(UNAVAILABLE_TEXT);
    expect(await t.original(t.queued[0]!)).toMatchObject({ ok: true });
    const [[, hold]] = await callHolds(t.f);
    expect(hold.status).toBe('pending');
    expect((await evidenceOf(t.f, 'held')).length).toBe(1);
    const created = (await t.f.records('outbox/')).filter(([, v]) => (v as HoldEvent).type === 'hold.created');
    expect(created).toHaveLength(1);
    vi.restoreAllMocks();
    const retried = heldOf((await t.call()).result);
    expect(retried.status).toBe('held');
    expect(await callHolds(t.f)).toHaveLength(1);
    expect(t.f.upstream.received).toHaveLength(0);
  });

  it('a retry before the batch lands makes the one pending hold; the late batch then cannot land (a version conflict)', async () => {
    const t = await timingOut();
    expect(UNAVAILABLE(textOf((await t.call()).result))).toBe(UNAVAILABLE_TEXT);
    vi.restoreAllMocks();
    expect(heldOf((await t.call()).result).status).toBe('held');
    expect(await t.original(t.queued[0]!)).toMatchObject({ ok: false });
    expect(await callHolds(t.f)).toHaveLength(1);
  });

  it('a dedupe hit that read a batch that is not on disk does not name its hold: UNAVAILABLE again while it may land, a new hold once it never will', async () => {
    const t = await timingOut();
    await t.call();
    // The retry reads the queued batch (reads include queued writes), as the journal's own store does; asked whether it
    // is on disk (a batch that puts nothing), that store waits for it, here past the durable wait.
    const batch = t.queued[0]!;
    const realGet = t.f.store.get.bind(t.f.store);
    const get = vi.spyOn(t.f.store, 'get').mockImplementation(async (key: string, o?: { readonly fresh?: boolean }) => {
      if (key in batch.put && batch.put[key] !== null) return { value: batch.put[key], version: -1 } as never;
      return realGet(key, o);
    });
    vi.mocked(t.f.store.commit).mockRestore();
    const realCommit = t.f.store.commit.bind(t.f.store);
    const asked: string[] = [];
    const commit = vi.spyOn(t.f.store, 'commit').mockImplementation(async (b, o) => {
      if (Object.keys(b.put).length > 0 || b.expect === undefined) return realCommit(b, o);
      asked.push(...Object.keys(b.expect));
      return { ok: false, conflict: 'durable_timeout' };
    });
    expect(UNAVAILABLE(textOf((await t.call()).result))).toBe(UNAVAILABLE_TEXT);
    expect(asked).toEqual(Object.keys(batch.put).filter((key) => /^hold\/[^/]+$/.test(key)));
    expect(await callHolds(t.f)).toHaveLength(0);
    get.mockRestore();
    commit.mockRestore();
    expect(heldOf((await t.call()).result).status).toBe('held');
    expect(await callHolds(t.f)).toHaveLength(1);
    expect(t.f.upstream.received).toHaveLength(0);
  });

  it.each([
    ['evidence_unavailable:buffer', 'evidence.buffer_full'],
    ['evidence_unavailable:disk', 'journal.disk_low'],
    ['evidence_unavailable:failed', 'journal.failed'],
    ['superseded', 'journal.superseded'],
    ['notAfter', 'hold.store_refused'],
    ['record_too_large', 'record_too_large'],
  ])('%s is a refusal under %s with its denied record (the batch was never written)', async (conflict, rule) => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    const original = f.store.commit.bind(f.store);
    vi.spyOn(f.store, 'commit').mockImplementation(async (b, o) => (isHoldBatch(b) ? { ok: false, conflict: conflict as never } : original(b, o)));
    const outcome = await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan });
    expect(plain(textOf(outcome.result))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired[0])).toEqual([rule]);
    expect(await callHolds(f)).toHaveLength(0);
  });
});

// ─── Two sources holding for different approver roles (21A-16a; contracts draft 4) ─────────────────────────

describe('two sources holding (21A-16a, draft 4)', () => {
  const RULES_ENGINE = { name: 'mcpack-rules', version: '1' };
  const CONFIGURED = { name: 'engine', version: '1' };
  /** A hold decision of `member` with its own rule IDs and role (`null`: none named), its full list noted. */
  const holder = (h: LimitsHarness, member: 'rules' | 'engine', ids: readonly string[], role: string | null = 'lead', found: readonly string[] = ids): EngineRun => {
    const base = h.decision(ids, member === 'rules' ? RULES_ENGINE : CONFIGURED, found);
    const made = Object.freeze({ ...base, hold: { reason: 'test', ...(role === null ? {} : { approverRole: role }) } }) as Decision;
    noteEngineHits(made, found, ids);
    return { member, decision: made };
  };
  /** A decision that allowed (an engine that ran and didn't hold). */
  const allowed = (h: LimitsHarness, member: 'rules' | 'engine'): EngineRun => ({
    member,
    decision: Object.freeze({ outcome: 'allow' as const, decisionId: h.decisionId, policyHash: `sha384:${'0'.repeat(96)}`, engine: member === 'rules' ? RULES_ENGINE : CONFIGURED, scores: {}, rulesFired: [] }) as Decision,
  });
  const admitRuns = (h: LimitsHarness, runs: readonly EngineRun[], call = h.staged({ note: 'a' })) => {
    const first = runs.find((run) => run.decision.outcome === 'hold')!;
    return h.admit(call, first.decision, runs);
  };
  const holdOf = async (h: LimitsHarness): Promise<CallHoldRecord> => (await h.all<CallHoldRecord>('hold/'))[0]!;

  it('AP: the same role from both holders: one hold, one approval; rulesFired is the union in firing order without repeats; the hold keeps one digest, v: 2, no IDs', async () => {
    const h = limitsHarness({ roles: ['lead'] });
    const runs = [holder(h, 'rules', ['a', 'b']), holder(h, 'engine', ['b', 'c'])];
    expect(statusOf(await admitRuns(h, runs))).toBe('held');
    expect(await h.written()).toEqual({ holds: 1, requests: 1, events: 1 });
    expect((await h.phase('held'))[0]!.rulesFired).toEqual(['a', 'b', 'c']);
    const record = await holdOf(h);
    expect(record).toMatchObject({ v: 2, approverRole: 'lead', holdRulesDigest: holdRulesDigestOf({ rules: ['a', 'b'], engine: ['b', 'c'] }) });
    expect(record).not.toHaveProperty('holdRules');
  });

  it('AP: the digest has one member per engine that ran: null for one that ran and did not hold, [] for a hold with no hits, sorted distinct IDs otherwise', async () => {
    const cases: [string, (h: LimitsHarness) => EngineRun[], Record<string, string[] | null>][] = [
      ['rules holds, engine allowed', (h) => [holder(h, 'rules', ['z', 'a', 'a']), allowed(h, 'engine')], { rules: ['a', 'z'], engine: null }],
      ['engine holds with no hits', (h) => [allowed(h, 'rules'), holder(h, 'engine', [])], { rules: null, engine: [] }],
      ['the engine alone ran', (h) => [holder(h, 'engine', ['r'])], { engine: ['r'] }],
    ];
    const digests = new Set<string>();
    for (const [, build, members] of cases) {
      const h = limitsHarness({ roles: ['lead'] });
      expect(statusOf(await admitRuns(h, build(h)))).toBe('held');
      const digest = (await holdOf(h)).holdRulesDigest;
      expect(digest).toBe(holdRulesDigestOf(members));
      digests.add(digest!);
    }
    expect(digests.size).toBe(3);
    expect(holdRulesDigestOf({ engine: null })).not.toBe(holdRulesDigestOf({ engine: [] }));
  });

  it('AP: holders naming different roles are refused hold.approvers_incompatible: that rule first, then every engine\'s hits in firing order, the content hash as argHash; nothing stored', async () => {
    const h = limitsHarness({ roles: ['lead', 'finance'] });
    const args = { note: 'a' };
    const out = await admitRuns(h, [holder(h, 'rules', ['a', 'b']), holder(h, 'engine', ['c'], 'finance')], h.staged(args));
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await h.written()).toEqual({ holds: 0, requests: 0, events: 0 });
    const [denied] = await h.phase('denied');
    expect(denied).toMatchObject({ outcome: 'deny', holdId: null, rulesFired: ['hold.approvers_incompatible', 'a', 'b', 'c'], argHash: contentHashOf(h.content, 'x', canonicalise(args)) });
    // An engine that only allowed, with hits of its own, is listed too (every engine's hits), and doesn't make the roles differ.
    const g = limitsHarness({ roles: ['lead', 'finance'] });
    const noisy = allowed(g, 'rules');
    const withHits = { member: 'rules' as const, decision: Object.freeze({ ...noisy.decision, rulesFired: [{ id: 'q', severity: 'high' as const }] }) as Decision };
    expect(statusOf(await admitRuns(g, [withHits, holder(g, 'engine', ['c'])]))).toBe('held');
    expect((await g.phase('held'))[0]!.rulesFired).toEqual(['c']);
  });

  it('AP: a holder with no role where the rule names none is refused hold.no_approver, whichever holder it is', async () => {
    for (const order of ['second', 'first'] as const) {
      const h = limitsHarness({ roles: ['lead'] });
      // A tool with no rulebook entry: the roles are the decisions' own.
      const call = { ...h.staged({ note: 'a' }), tool: 'unlisted' } as StagedCall;
      const named = holder(h, 'rules', ['a'], 'lead');
      const none = holder(h, 'engine', ['b'], null);
      const out = await admitRuns(h, order === 'second' ? [named, none] : [none, named], call);
      expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
      expect((await h.phase('denied'))[0]!.rulesFired).toEqual(['hold.no_approver']);
      expect(await h.written()).toEqual({ holds: 0, requests: 0, events: 0 });
    }
    // A holder naming none defers to the rule's role: both holders hold for the rule's.
    const ok = limitsHarness({ roles: ['lead'] });
    expect(statusOf(await admitRuns(ok, [holder(ok, 'rules', ['a'], null), holder(ok, 'engine', ['b'], null)]))).toBe('held');
  });

  it('AP: the union is counted across holders on their full lists: 16 held (shared IDs once), 17 refused hold.too_many_rules, though each list alone is 16 or fewer', async () => {
    const ids = asciiRules(18);
    const ok = limitsHarness({ roles: ['lead'] });
    expect(statusOf(await admitRuns(ok, [holder(ok, 'rules', ids.slice(0, 9)), holder(ok, 'engine', ids.slice(7, 16))]))).toBe('held');
    expect((await ok.phase('held'))[0]!.rulesFired).toEqual(ids.slice(0, 16));
    const over = limitsHarness({ roles: ['lead'] });
    const out = await admitRuns(over, [holder(over, 'rules', ids.slice(0, 9)), holder(over, 'engine', ids.slice(8, 17))]);
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await over.written()).toEqual({ holds: 0, requests: 0, events: 0 });
    const [denied] = await over.phase('denied');
    expect(denied!.rulesFired[0]).toBe('hold.too_many_rules');
    expect(denied!.rulesFired).toHaveLength(16);
    expect(denied!.cut).toEqual(['rulesFired']);
    // A configured engine's 17 hits, capped to 16 by its own cut, count in full beside the rule engine's one.
    const capped = limitsHarness({ roles: ['lead'] });
    const engineRun = holder(capped, 'engine', ids.slice(0, 16), 'lead', ids.slice(0, 17));
    expect(plain(textOf(await admitRuns(capped, [holder(capped, 'rules', ['solo']), engineRun])))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await capped.phase('denied'))[0]!.rulesFired[0]).toBe('hold.too_many_rules');
  });

  it('AP: the rule\'s alternates are stored only when the hold\'s role is the rule\'s own; an engine-chosen role approves alone', async () => {
    const own = limitsHarness({ roles: ['lead', 'finance', 'controller'], alsoApprovedBy: ['controller'] });
    expect(statusOf(await admitRuns(own, [holder(own, 'rules', ['a'], 'lead'), holder(own, 'engine', ['b'], 'lead')]))).toBe('held');
    expect(await holdOf(own)).toMatchObject({ approverRole: 'lead', alsoApprovedBy: ['controller'] });
    const chosen = limitsHarness({ roles: ['lead', 'finance', 'controller'], alsoApprovedBy: ['controller'] });
    expect(statusOf(await admitRuns(chosen, [holder(chosen, 'engine', ['b'], 'finance')]))).toBe('held');
    expect(await holdOf(chosen)).toMatchObject({ approverRole: 'finance', alsoApprovedBy: [] });
    // Two holders that both name the other role: the same.
    const both = limitsHarness({ roles: ['lead', 'finance', 'controller'], alsoApprovedBy: ['controller'] });
    expect(statusOf(await admitRuns(both, [holder(both, 'rules', ['a'], 'finance'), holder(both, 'engine', ['b'], 'finance')]))).toBe('held');
    expect(await holdOf(both)).toMatchObject({ approverRole: 'finance', alsoApprovedBy: [] });
  });

  it('H2 and H5 (draft 5.3) with the rules split between two holders any way: the same held record, the same bytes, nothing refused', async () => {
    const WORST = worstText(PERSISTED_LIMITS.roleBytes);
    const names = { role: WORST, engine: { name: WORST, version: WORST }, rules: worstRules(16), scoreNames: worstRules(16) };
    for (const split of [0, 1, 8, 15, 16]) {
      const h = limitsHarness({ profile: 'facts', tool: worstText(128), roles: [WORST] });
      const call = h.staged({ note: 'a' }, { role: names.role, scores: scoresOf(names.scoreNames) });
      const a = h.decision(names.rules.slice(0, split), names.engine, names.rules.slice(0, split));
      const b = h.decision(names.rules.slice(split), names.engine, names.rules.slice(split));
      const runs: EngineRun[] = [{ member: 'rules', decision: a }, { member: 'engine', decision: b }];
      expect(statusOf(await h.admit(call, split === 0 ? b : a, runs))).toBe('held');
      const [held] = await h.phase('held');
      expect(held!.cut).toEqual(['scores']);
      expect(held!.rulesFired).toEqual(names.rules);
      expect(h.bytes(held!)).toBe(FIGURES.H2);
    }
    const raw = limitsHarness({ roles: [WORST] });
    const call = raw.staged(argsOfBytes('x', PERSISTED_LIMITS.heldRequestBytes), { role: names.role, scores: scoresOf(names.scoreNames) });
    const ascii16 = asciiRules(16);
    const a = raw.decision(ascii16.slice(0, 5), names.engine, ascii16.slice(0, 5));
    const b = raw.decision(ascii16.slice(5), names.engine, ascii16.slice(5));
    expect(statusOf(await raw.admit(call, a, [{ member: 'rules', decision: a }, { member: 'engine', decision: b }]))).toBe('held');
    const [held] = await raw.phase('held');
    expect(held!.cut).toEqual(['scores']);
    expect(raw.bytes(held!)).toBe(FIGURES.H5);
  });
});

// ─── The stored hold at its largest, proven at startup (limit 4; vector HS; 21A-16a) ──────────────────────

describe('the startup proof of the stored hold (draft 5.3 "Hold limits" 4; vector HS)', () => {
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  const WORST = worstText(PERSISTED_LIMITS.roleBytes);
  const TOOL = worstText(PERSISTED_LIMITS.toolNameBytes);
  /** The nth worst-escaped alternate: 64 control characters, the last one telling them apart. */
  const alternate = (n: number): string => `${worstText(63)}${String.fromCharCode(2 + n)}`;
  const start = (alternates: readonly string[], tool = TOOL) => {
    const tools = [{ name: tool, description: 'd', inputSchema: { type: 'object' as const }, handler: async () => 'ok' }];
    const roles: Record<string, { tools: string[] }> = { [WORST]: { tools: [tool] } };
    for (const name of alternates) roles[name] = { tools: [tool] };
    return assembleEnforcing(
      {
        roles,
        keys: { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') },
        rulebook: {
          version: 1,
          tools: { [tool]: { needsPlan: false, effect: 'e', hold: { approvalThreshold: 0, approverRole: WORST, alsoApprovedBy: alternates }, sideEffects: 'none' } },
          planApproverRole: WORST,
          planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
        },
      } as never,
      { ...createBuildBackend(tools as never), serverInfo: { name: 'hs', version: '1.0.0' }, store: createTestMemoryStateStore() },
    );
  };
  const alts = (n: number): string[] => Array.from({ length: n }, (_, i) => alternate(i));

  it('HS: a tool of 128 control characters under worst-escaped roles starts with 0 to 2 alternates and 3 refuse startup with the fixed text and the figure', () => {
    // 15,232 with none (154 of them the upstream binding and 256 the two marks on eight executions, 21B), 386 for the first
    // alternate and 387 for each after (a comma): 16,005 with 2, 16,392 with 3.
    expect([0, 1, 2, 3, 4, 5].map((n) => holdFitBytes(TOOL, [WORST], alts(n)))).toEqual([15_232, 15_618, 16_005, 16_392, 16_779, 17_166]);
    for (const n of [0, 1, 2]) start(alts(n)).handle.destroy();
    expect(() => start(alts(3))).toThrow(
      `MCPack: config.rulebook.tools[${JSON.stringify(TOOL)}]: a hold of this tool might not fit the journal's record limit (16392 bytes at its largest); shorten its role names or list fewer alsoApprovedBy roles.`,
    );
  });

  it('HS: 16,384 bytes at the largest starts, 16,385 refuses (the limit is inclusive)', () => {
    // Four alternates, the last two shorter: 61 plain characters in the fourth make 16,384, 62 make 16,385.
    const exact = [...alts(2), worstText(50), `${worstText(2)}${'p'.repeat(61)}`];
    const over = [...alts(2), worstText(50), `${worstText(2)}${'p'.repeat(62)}`];
    expect(holdFitBytes(TOOL, [WORST], exact)).toBe(PERSISTED_LIMITS.recordBytes);
    expect(holdFitBytes(TOOL, [WORST], over)).toBe(PERSISTED_LIMITS.recordBytes + 1);
    start(exact).handle.destroy();
    expect(() => start(over)).toThrow(/\(16385 bytes at its largest\)/);
  });

  it('HS: a tool whose rule can not hold is not measured, and every tool is when a risk engine is configured', () => {
    // The check is the rulebook tool's: a tool with no `hold` has no alternates and is not refused for a long name.
    const tool = worstText(128);
    const tools = [{ name: tool, description: 'd', inputSchema: { type: 'object' as const }, handler: async () => 'ok' }];
    const base = {
      roles: { [WORST]: { tools: [tool] } },
      keys: { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') },
    };
    const rulebook = { version: 1, tools: { [tool]: { needsPlan: false } }, planApproverRole: WORST, planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } } };
    const input = () => ({ ...createBuildBackend(tools as never), serverInfo: { name: 'hs', version: '1.0.0' }, store: createTestMemoryStateStore() });
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    assembleEnforcing({ ...base, rulebook } as never, input()).handle.destroy();
    quiet.mockRestore();
    // With a risk engine and no rulebook every tool is measured: the largest hold with no alternates fits.
    const engine = { name: 'e', version: '1', evaluateCall: () => ({}) } as unknown as RiskEngine;
    assembleEnforcing({ ...base, riskEngine: engine } as never, input()).handle.destroy();
  });

  it('HS: the startup bound is no smaller than a real hold at its largest (the real sealing, the real fields; eight executions)', async () => {
    const f = holdFixture();
    const plan = await f.plan(ALICE, ['push']);
    await f.call(ALICE, 'push', { ...PUSH, plan_handle: plan });
    const [[key, record]] = await callHolds(f);
    const at = record.createdAt;
    const execution = { id: 'x'.repeat(64), attempt: 1, startedAt: at, reservedAt: at, deadline: at, outcome: 'settled_not_done' as const, errorClass: 'handler_timeout' as const, finishedAt: at, notSent: true as const, httpStatus: 599, opKey: `op/hmac-sha384:${'k'.repeat(32)}:${'0'.repeat(96)}` };
    const largest = {
      ...record,
      status: 'uncertain',
      executions: Array.from({ length: PERSISTED_LIMITS.attempts }, (_, i) => ({ ...execution, attempt: i + 1 })),
      decided: { decision: 'approve', approverKey: `hmac-sha384:${'k'.repeat(32)}:${'0'.repeat(96)}`, approverRole: 'lead', at },
      deadLetterUntil: at, refusal: 'request_unreadable', genericAnswer: true, finishedAt: at, resultUntil: at, tombstoneUntil: at,
    };
    expect(record.v).toBe(2);
    expect(recordBytesOf(key, largest)).toBeLessThanOrEqual(holdFitBytes('push', ['agent', 'lead'], []));
  });
});

describe('stage 8 predicted without a hold (21A-17b; contracts draft 2.1 row 8)', () => {
  const BOUND = PERSISTED_LIMITS.heldRequestBytes;
  const WORST = worstText(PERSISTED_LIMITS.roleBytes);
  const worstNames = { engine: { name: WORST, version: WORST }, rules: worstRules(16), scores: worstRules(16) };

  /** One scenario: a harness, a call and a decision (with the runs, when given). */
  interface Scenario {
    readonly make: () => LimitsHarness;
    readonly call: (h: LimitsHarness) => StagedCall;
    readonly decision: (h: LimitsHarness) => Decision;
  }
  const worstScenario = (h: LimitsHarness, args: Record<string, unknown>): { call: StagedCall; decision: Decision } => ({
    call: h.staged(args, { role: WORST, scores: scoresOf(worstNames.scores) }),
    decision: h.decision(worstNames.rules, worstNames.engine, worstNames.rules),
  });
  const SCENARIOS: readonly (readonly [string, Scenario, string | undefined])[] = [
    ['an ordinary hold', { make: () => limitsHarness({ roles: ['lead', 'agent'] }), call: (h) => h.staged({ note: 'a' }), decision: (h) => h.decision(['r']) }, undefined],
    ['raw arguments at the held-request bound, an ordinary role', { make: () => limitsHarness({ roles: ['lead', 'agent'] }), call: (h) => h.staged(argsOfBytes('x', BOUND)), decision: (h) => h.decision(['r']) }, undefined],
    ['17 rules (counted on the full list before the engine\'s cap)', { make: () => limitsHarness({ roles: ['lead', 'agent'] }), call: (h) => h.staged({ note: 'a' }), decision: (h) => h.decision(asciiRules(16), undefined, asciiRules(17)) }, 'hold.too_many_rules'],
    ['arguments one byte over the held-request bound', { make: () => limitsHarness({ roles: ['lead', 'agent'] }), call: (h) => h.staged(argsOfBytes('x', BOUND + 1)), decision: (h) => h.decision(['r']) }, 'hold.request_too_large'],
    ['a principal of 2,049 bytes', { make: () => limitsHarness({ roles: ['lead', 'agent'] }), call: (h) => h.staged({ note: 'a' }, { principal: principalOfBytes(PERSISTED_LIMITS.heldPrincipalBytes + 1) }), decision: (h) => h.decision(['r']) }, 'hold.request_too_large'],
    ['a principal of 2,048 bytes', { make: () => limitsHarness({ roles: ['lead', 'agent'] }), call: (h) => h.staged({ note: 'a' }, { principal: principalOfBytes(PERSISTED_LIMITS.heldPrincipalBytes) }), decision: (h) => h.decision(['r']) }, undefined],
    ['vector H4: raw arguments at the bound with worst escaping everywhere else', { make: () => limitsHarness({ roles: [WORST] }), call: (h) => worstScenario(h, argsOfBytes('x', BOUND)).call, decision: (h) => worstScenario(h, argsOfBytes('x', BOUND)).decision }, 'record_too_large'],
    ['vector H2: worst escaping, small arguments (held after step 4)', { make: () => limitsHarness({ tool: worstText(128), roles: [WORST], profile: 'facts' }), call: (h) => worstScenario(h, { note: 'a' }).call, decision: (h) => worstScenario(h, { note: 'a' }).decision }, undefined],
    ['step 5: a run record that would not fit (a 600-character upstream)', { make: () => limitsHarness({ roles: [WORST], upstream: 'u'.repeat(600) }), call: (h) => h.staged(argsOfBytes('x', BOUND), { role: WORST }), decision: (h) => h.decision(['r']) }, 'record_too_large'],
  ];

  it.each(SCENARIOS)('%s: the prediction names the rule hold admission refuses with, or none when it holds', async (_name, scenario, refused) => {
    const predicting = scenario.make();
    const predicted = predicting.predict(scenario.call(predicting), scenario.decision(predicting));
    expect(predicted?.rule).toBe(refused);
    // Nothing was sealed or stored: no record of any kind, not even a seal counter.
    expect(await predicting.all('')).toEqual([]);

    const admitting = scenario.make();
    const out = await admitting.admit(scenario.call(admitting), scenario.decision(admitting));
    if (refused === undefined) {
      expect(statusOf(out)).toBe('held');
    } else {
      expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
      const [denied] = await admitting.phase('denied');
      // The rules the refusal records are the prediction's, in order (the record's own cut at 16 aside).
      expect(denied!.rulesFired.slice(0, 1 + (predicted!.also.length > 15 ? 15 : predicted!.also.length))).toEqual([predicted!.rule, ...predicted!.also].slice(0, 16));
    }
  });

  it('the held record at exactly 16,384 bytes is predicted a hold and one byte more record_too_large, as admission decides', async () => {
    const names = { ...worstNames, scores: [] as string[] };
    const heldBytes = async (args: Record<string, unknown>) => {
      const h = limitsHarness({ roles: [WORST] });
      const call = h.staged(args, { role: WORST });
      return { h, call, decision: h.decision(names.rules, names.engine, names.rules) };
    };
    const probe = await heldBytes({ note: '' });
    await probe.h.admit(probe.call, probe.decision);
    const base = probe.h.bytes((await probe.h.phase('held'))[0]!);
    for (const [target, refused] of [[PERSISTED_LIMITS.recordBytes - 1, undefined], [PERSISTED_LIMITS.recordBytes, undefined], [PERSISTED_LIMITS.recordBytes + 1, 'record_too_large']] as const) {
      const one = await heldBytes({ note: 'n'.repeat(target - base) });
      expect(one.h.predict(one.call, one.decision)?.rule).toBe(refused);
    }
  });

  it('the sealed request\'s size is computed from its plaintext: equal to the record admission seals and stores', async () => {
    const h = limitsHarness({ roles: ['lead', 'agent'] });
    const call = h.staged({ note: 'a'.repeat(300) });
    const predicted = sealedRequestBytesOf(h.holdStore, call, null, `sha384:${'0'.repeat(96)}`);
    expect(statusOf(await h.admit(call, h.decision(['r'])))).toBe('held');
    const stored: [string, unknown][] = [];
    for await (const [key, entry] of h.store.scan('hold-request/')) stored.push([key, entry.value]);
    expect(stored).toHaveLength(1);
    const [[key, value]] = stored as [[string, unknown]];
    expect(predicted).toBe(recordBytesOf(key, value));
  });
});
