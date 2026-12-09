/**
 * Hold admission, stage 8 (ADR-003 §5.1, §5.3; ADR-004 decision 12; 18-10):
 * GN-1, H-3, H-5, H-13, RA-10, VW-3 (deny part), AP-7, dedupe, admission
 * limits, seal accounting over the state store, the result size limit (G10)
 * and the sweep. Nothing here is synchronised by sleeps: concurrency is
 * `Promise.all` over the compare-and-set store, and time is a hand-moved
 * gate clock.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import { MCPackEngine } from '../src/core.js';
import { createGate, OPERATION_META_KEY } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import { open, sealAd, SealCounter, SealLimitError } from '../src/crypto/seal.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import { admitCallHold, createHoldAdmission, DEFAULT_HOLD_TTL_MS, heldText, holdFacts } from '../src/holds/admit.js';
import { createCheckBack } from '../src/holds/check-back.js';
import {
  callerKeysOf,
  contentHashOf,
  createHoldStore,
  holdKeyOf,
  requestKeyOf,
  resultKeyOf,
  sealCounterKey,
  stateSealCounterStore,
  truncateResult,
  TRUNCATED_RESULT_TEXT,
} from '../src/holds/hold-store.js';
import type { CallHoldRecord, HoldStore, HoldStoreOptions, StoredRequest } from '../src/holds/hold-store.js';
import { EMPTY_DEPLOYMENT, EMPTY_USER, pruneDeployment } from '../src/plans/admission.js';
import { personDigest, principalDigest } from '../src/plans/plan-store.js';
import { GENERIC_REFUSAL_TEXT } from '../src/pipeline/refusals.js';
import { OPERATION_RETENTION_MS } from '../src/pipeline/reserve.js';
import type { StagedCall } from '../src/pipeline/stages.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CommitBatch, CallerEvidenceRecord, HoldEvent, StateStore } from '../src/state/store.js';
import { quotaFixture, testRing, textOf } from './support/counting-upstream.js';
import type { QuotaFixture } from './support/counting-upstream.js';
import { deepContains } from './support/canary.js';
import { testPrincipal } from './support/gate-harness.js';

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
    expect(record).toMatchObject({ status: 'pending', tool: 'push', approverRole: 'lead', holdRules: ['push.force'], resultSeals: 8 });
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
    // Under the limit, but too big for the worst-case authorized record with raw arguments: record_too_large instead.
    const near = 'n'.repeat(PERSISTED_LIMITS.heldRequestBytes - 200);
    expect(plain(textOf(await f.call(ALICE, 'export_report', { name: 'r', note: near, plan_handle: plan })))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired[0]).sort()).toEqual(['hold.request_too_large', 'record_too_large']);
    const fits = 'n'.repeat(6 * 1024);
    expect(heldOf((await f.call(ALICE, 'export_report', { name: 'r', note: fits, plan_handle: plan })).result).status).toBe('held');
  });

  it('RA-10: a call whose worst-case authorized record would not fit is denied at hold time (record_too_large)', async () => {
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
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired)).toEqual([['record_too_large']]);
    expect(await callHolds(f)).toHaveLength(1);
    // Every held call's records fit with a maximum-size attestation: the real hold record is well under the limit.
    for (const [, record] of await callHolds(f)) expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThan(PERSISTED_LIMITS.recordBytes);
  });

  it('RA-10: a sealed request that would not fit the record limit is denied (record_too_large)', async () => {
    const f = holdFixture();
    const wide = testPrincipal({ subject: 'person-e', scopes: Array.from({ length: 600 }, (_, i) => `scope.${i}.${'s'.repeat(12)}`) });
    const plan = await f.plan(wide, ['export_report']);
    const out = await f.call(wide, 'export_report', { name: 'r', note: 'n'.repeat(4 * 1024), plan_handle: plan });
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await evidenceOf(f, 'denied')).map((e) => e.rulesFired)).toEqual([['record_too_large']]);
    expect(await callHolds(f)).toHaveLength(0);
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
    input: { rulebook?: boolean; riskEngine?: RiskEngine; holdSweepMs?: number; wrap?: (store: MemoryStateStore) => StateStore } = {},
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
    const meta = { [OPERATION_META_KEY]: 'op-sweep' };
    expect(textOf(await g.gate.callTool(ALICE, 'push', { ...PUSH, force: false }, new AbortController().signal, { meta }))).toBe('pushed');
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

  it('R1-B-7: a hold store built without a clock reads the wall clock', () => {
    const holdStore = createHoldStore({ store: createMemoryStateStore(), contentKey: () => testRing(), requestKey: () => testRing() });
    const before = Date.now();
    const now = holdStore.now();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });
});

// ─── Review round 1, batch C (R1-C) ─────────────────────────────────────────────

describe('review round 1 (R1-C)', () => {
  it('R1-C-4: a call hold stores keyed digests of the caller\'s keys, never the raw budgetKey or userKey; the check-back compares digests', async () => {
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
      for (const raw of [ALICE.budgetKey, ALICE.userKey]) expect(deepContains(value, raw)).toBeUndefined();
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
