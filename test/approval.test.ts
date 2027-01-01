/**
 * Rule AR and the approval queue (ADR-003 §5.2, §5.6; ADR-004
 * `ApprovalQueue`, `HoldStatement`, `SignedAction`, decisions 10 and 12;
 * 18-11 task 1): AP-1 to AP-5, AP-8, AP-9, AP-11, AP-13 to AP-16, plan holds
 * with several approver roles (D-18-42) and the pending-hold count on
 * decision (D-18-49).
 *
 * Every test drives a real gate over the in-memory store, with a gate clock
 * the test moves by hand; nothing is synchronised by sleeps. Principals come
 * from `testPrincipal`, or from the real token mapping with the test
 * identity kit where the identity rules matter (AP-15, AP-16).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import { canonicalise } from '../src/canonical.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { open, sealAd } from '../src/crypto/seal.js';
import { createGate } from '../src/gate.js';
import type { Gate, GateOptions } from '../src/gate.js';
import type { CallerStatusCheck } from '../src/approvals/caller-status.js';
import { DECIDE_ATTEMPTS } from '../src/approvals/queue.js';
import { askCallerStatus, callerStatusFor } from '../src/approvals/caller-status.js';
import { approverKeyOf, attestationRefusal, identityOverlap } from '../src/approvals/rule-ar.js';
import type { ApprovalDecisionRequest } from '../src/approvals/rule-ar.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import {
  actionDigestOf,
  DEFAULT_APPROVER_RESOURCE,
  holdStatement,
  jsonDigest,
  signedAction,
  statementDigestOf,
} from '../src/approvals/statement.js';
import type { HoldStatementInput } from '../src/approvals/statement.js';
import { callerKeysOf, createHoldStore, grantKeyOf, holdKeyOf, requestKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord, DedupeEntry, StoredRequest } from '../src/holds/hold-store.js';
import { snapshotIdentityConfig } from '../src/identity/config.js';
import type { IdentityConfig, TrustedIssuerConfig } from '../src/identity/config.js';
import { mapVerifiedToken } from '../src/identity/principal.js';
import { PLAN_HOLD_MIN_COUNT_MS, releaseHold, EMPTY_USER } from '../src/plans/admission.js';
import type { UserAdmission } from '../src/plans/admission.js';
import { admissionKeyOfPerson, createPlanStore, principalDigest, requesterOf } from '../src/plans/plan-store.js';
import type { PlanHoldRecord, PlanHoldRequest, PlanRecord } from '../src/plans/plan-store.js';
import { CLOCK_UNAVAILABLE_TEXT, GENERIC_REFUSAL_TEXT, newDecisionId, PLAN_HINT_TEXTS } from '../src/pipeline/refusals.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CommitBatch, CallerEvidenceRecord, EvidenceRecord, GateEvidenceRecord, HoldEvent, StateStore } from '../src/state/store.js';
import type { MCPackHandlerContext } from '../src/types.js';
import { isFencedBatch } from '../src/evidence/buffer.js';
import { JournalFailedError } from '../src/journal/fileops.js';
import { ANSWERS, runRoute } from '../src/approver/routes.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { testPrincipal, unreadablePrincipals } from './support/gate-harness.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, TestIssuer, toVerifiedToken } from './support/identity-kit.js';

const ISS = 'https://issuer.example.com';
const TENANT = 'corp/t1';

/** A verified person in the test tenant, with an OAuth client of their own. */
const person = (subject: string, extra: Partial<Principal> = {}): Principal =>
  testPrincipal({ kind: 'verified', issuer: ISS, subject, clientId: `${subject}-app`, tenant: TENANT, ...extra });

/** The caller (role agent) and the approvers: BOB finance, CAROL lead, DAVE controller. */
const ALICE = person('person-a');
const BOB = person('person-b');
const CAROL = person('person-c');
const DAVE = person('person-d');

const SCHEMAS: Record<string, StrictSchema> = {
  issue_refund: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 }, note: { type: 'string' } },
    required: ['invoice_id', 'amount'],
  },
  export_customers: { type: 'object', properties: { segment: { type: 'string' } }, required: ['segment'] },
  note: { type: 'object', properties: { text: { type: 'string' } } },
};
const NAMES = Object.keys(SCHEMAS);

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    issue_refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: { approvalThreshold: 10_000, approverRole: 'finance', alsoApprovedBy: ['controller'] },
      sideEffects: 'once',
      handlerTimeoutMs: 1000,
    },
    export_customers: {
      needsPlan: true,
      effect: 'export data',
      hold: { approvalThreshold: 0, approverRole: 'lead' },
      sideEffects: 'none',
      handlerTimeoutMs: 1000,
    },
    note: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: {
    '*': {
      tools: { issue_refund: { calls: 20, measure: 1_000_000 }, export_customers: { calls: 20 } },
      maxExpiresInSeconds: 7 * 86_400,
    },
  },
};

const ROLES = {
  agent: { tools: ['issue_refund', 'export_customers', 'note'] },
  finance: { tools: ['issue_refund', 'note'] },
  lead: { tools: ['note'] },
  controller: { tools: ['note'] },
};

type Json = Record<string, unknown>;
const json = (result: CallToolResult): Json => JSON.parse(textOf(result)) as Json;
const plain = (text: string): string => text.replace(/ \(decision dec_[A-Za-z0-9_-]+\)$/, '');
const T0 = Date.UTC(2026, 11, 8, 9);

interface FixtureInput {
  readonly rulebook?: Rulebook;
  readonly callerStatus?: CallerStatusCheck;
  readonly selfApprovalRoles?: ReadonlySet<string>;
  readonly developerApprover?: boolean;
  readonly roleOf?: (principal: Principal) => string | undefined;
  readonly approverResource?: string;
  readonly callerStatusTimeoutMs?: number;
  /** Put a wrapper between the gate and the memory store. */
  readonly wrap?: (memory: MemoryStateStore) => StateStore;
  /** A configured risk engine (21A-16a). */
  readonly riskEngine?: RiskEngine;
}

const gates: Gate[] = [];
const engines: MCPackEngine[] = [];
afterEach(() => {
  for (const gate of gates.splice(0)) gate.destroy();
  for (const engine of engines.splice(0)) engine.destroy();
});

/** A real gate with the test rulebook over a memory store and a hand-moved gate clock. */
function fixture(input: FixtureInput = {}) {
  const calls: { tool: string; args: Json; ctx: MCPackHandlerContext }[] = [];
  const tools: BuildToolDefinition[] = NAMES.map((name) => ({
    name,
    inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
    handler: (args: Record<string, unknown>, ctx: MCPackHandlerContext) => {
      calls.push({ tool: name, args, ctx });
      return `done ${name}`;
    },
  }));
  const { backend, toolDefinitions } = createBuildBackend(tools);
  const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(input.rulebook ?? RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  engines.push(engine);
  let t = T0;
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const content = testRing();
  const request = testRing();
  // The pseudonyms in evidence and on holds are keyed with the principal key (board Q6b; 19-05).
  const principal = testRing();
  const roleMap: Record<string, string> = { 'person-a': 'agent', 'person-b': 'finance', 'person-c': 'lead', 'person-d': 'controller' };
  const options: GateOptions = {
    mode: 'enforce',
    engine,
    roles,
    roleOf: input.roleOf ?? ((p) => roleMap[p.subject]),
    backend,
    toolNames: new Set(NAMES),
    serverInfo: { name: 'approval-test', version: '0.0.0' },
    schemas: new Map(Object.entries(SCHEMAS)),
    rulebook: rb,
    policyHash: policyHash(rb),
    store: input.wrap === undefined ? memory : input.wrap(memory),
    contentKey: () => content,
    principalKey: () => principal,
    requestKey: () => request,
    holdSweepMs: 0,
    ...(input.callerStatus === undefined ? {} : { callerStatus: input.callerStatus }),
    ...(input.selfApprovalRoles === undefined ? {} : { selfApprovalRoles: input.selfApprovalRoles }),
    ...(input.developerApprover === undefined ? {} : { developerApprover: input.developerApprover }),
    ...(input.approverResource === undefined ? {} : { approverResource: input.approverResource }),
    ...(input.callerStatusTimeoutMs === undefined ? {} : { callerStatusTimeoutMs: input.callerStatusTimeoutMs }),
    ...(input.riskEngine === undefined ? {} : { riskEngine: input.riskEngine }),
  };
  const gate = createGate(options);
  gates.push(gate);
  const signal = new AbortController().signal;
  const f = {
    gate,
    memory,
    content,
    principal,
    request,
    roleMap,
    calls,
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
    call: (principal: Principal, tool: string, args: Json) => gate.callTool(principal, tool, args, signal),
    async declare(principal: Principal, tools: readonly string[], extra: Json = {}): Promise<Json> {
      return json(await gate.callTool(principal, 'declare_intent', { goal: 'refund a customer', tools, ...extra }, signal));
    },
    async planHandle(principal: Principal = ALICE, tools: readonly string[] = ['issue_refund']): Promise<string> {
      const reply = await f.declare(principal, tools);
      expect(reply.status).toBe('approved');
      return reply.plan_handle as string;
    },
    /** A held refund of `amount` for `principal` under `handle`; its hold ID. */
    async held(handle: string, amount = 20_000, invoice = 'inv-42', principal: Principal = ALICE): Promise<string> {
      const reply = json(await f.call(principal, 'issue_refund', { invoice_id: invoice, amount, plan_handle: handle }));
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    async record<T = CallHoldRecord>(holdId: string): Promise<T> {
      return (await memory.get<T>(holdKeyOf(content, holdId)))!.value;
    },
    async decide(approver: Principal, holdId: string, decision: 'approve' | 'deny', extra: Partial<ApprovalDecisionRequest> = {}) {
      const found = await memory.get<{ statementDigest: string }>(holdKeyOf(content, holdId));
      const statementDigest = (found?.value.statementDigest ?? 'sha384:00') as ApprovalDecisionRequest['statementDigest'];
      return gate.approvals.decide(approver, holdId, { decision, statementDigest, ...extra });
    },
    async scan<T>(prefix: string): Promise<[string, T][]> {
      const out: [string, T][] = [];
      for await (const [key, entry] of memory.scan(prefix)) out.push([key, entry.value as T]);
      return out;
    },
    /** The caller records (19-05: gate records, such as the clock alarm's, have no caller). */
    async evidence(): Promise<CallerEvidenceRecord[]> {
      return (await f.scan<EvidenceRecord>('evidence/')).map(([, value]) => value).filter((e): e is CallerEvidenceRecord => 'principalKey' in e);
    },
    async events(): Promise<HoldEvent[]> {
      return (await f.scan<HoldEvent>('outbox/')).map(([, value]) => value);
    },
    idle: () => gate.runsIdle(),
  };
  return f;
}

/** A record's size as the store limits it. */
const recordBytes = (key: string, value: unknown): number => Buffer.byteLength(JSON.stringify([key, value]), 'utf8');

// ─── AP-1: an approval runs the call once; the attestation is carried unchanged ───

describe('rule AR: who may decide', () => {
  it('AP-1: an approver with the hold\'s role approves → the call runs once; evidence names the approver and the caller; a 4 KiB attestation is carried unchanged into the grant and both records', async () => {
    const f = fixture();
    const handle = await f.planHandle();
    const holdId = await f.held(handle);
    expect(f.calls).toHaveLength(0);
    const attestation = 'A_-z09'.repeat(682) + 'AbCd';
    expect(Buffer.byteLength(attestation)).toBe(PERSISTED_LIMITS.attestationBytes);

    expect(await f.decide(BOB, holdId, 'approve', { attestation })).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.args).toEqual({ amount: 20_000, invoice_id: 'inv-42' });
    expect((await f.record(holdId)).status).toBe('completed');
    // The same decision again by the same approver: the current status, nothing runs again.
    expect(await f.decide(BOB, holdId, 'approve', { attestation })).toEqual({ ok: true, status: 'completed' });
    await f.idle();
    expect(f.calls).toHaveLength(1);

    const key = holdKeyOf(f.content, holdId);
    const grant = (await f.memory.get<Json>(grantKeyOf(key, 0)))!.value;
    const evidence = await f.evidence();
    const approval = evidence.find((e) => e.phase === 'approval')!;
    const authorized = evidence.find((e) => e.phase === 'authorized' && e.holdId === holdId)!;
    for (const carried of [grant.attestation, approval.approval!.attestation, authorized.approval!.attestation]) {
      expect(carried).toBe(attestation);
    }
    // Pseudonymous names: the approver's keyed digest, the caller's principal digest.
    expect(approval.approval).toMatchObject({ decision: 'approve', approverRole: 'finance', approverKind: 'verified', selfApproval: false });
    expect(approval.approval!.approverKey).toBe(approverKeyOf(f.principal, BOB));
    expect(approval.principalKey).toBe(principalDigest(f.principal, ALICE));
    expect(authorized.principalKey).toBe(principalDigest(f.principal, ALICE));
    expect(JSON.stringify(evidence)).not.toContain('person-b');
    expect(grant).toMatchObject({ holdId, planId: expect.any(String), decision: 'approve' });
    // Each record carrying it fits the record limit, also with the raw arguments in evidence.
    const approvalKey = `evidence/${approval.decisionId}/approval`;
    const authorizedKey = `evidence/${authorized.decisionId}/authorized`;
    expect(recordBytes(grantKeyOf(key, 0), grant)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
    expect(recordBytes(approvalKey, approval)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
    const raw = { ...authorized, args: { invoice_id: 'inv-42', amount: 20_000, note: 'n'.repeat(6000) } };
    expect(recordBytes(authorizedKey, raw)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
  });

  it('AP-1: an attestation with other characters is attestation_invalid, one over 4 KiB attestation_too_large; neither is cut and the hold stays pending', async () => {
    const f = fixture();
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(BOB, holdId, 'approve', { attestation: 'abc+/=' })).toEqual({ ok: false, reason: 'attestation_invalid' });
    expect(await f.decide(BOB, holdId, 'approve', { attestation: 'A'.repeat(4097) })).toEqual({ ok: false, reason: 'attestation_too_large' });
    expect(
      await f.decide(BOB, holdId, 'approve', { attestation: 42 as unknown as string }),
    ).toEqual({ ok: false, reason: 'attestation_invalid' });
    expect((await f.record(holdId)).status).toBe('pending');
    expect(f.calls).toHaveLength(0);
    expect(attestationRefusal(undefined)).toBeUndefined();
    expect(attestationRefusal('')).toBeUndefined();
    const refused = (await f.evidence()).filter((e) => e.phase === 'approval').map((e) => e.rulesFired[0]).sort();
    expect(refused).toEqual(['approval.attestation_invalid', 'approval.attestation_invalid', 'approval.attestation_too_large']);
  });

  it('AP-2: an approver with another role → not_found; the hold is unchanged; a refused-attempt record names the approver', async () => {
    const f = fixture();
    const holdId = await f.held(await f.planHandle());
    const before = await f.memory.get(holdKeyOf(f.content, holdId));
    expect(await f.decide(CAROL, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect(await f.memory.get(holdKeyOf(f.content, holdId))).toEqual(before);
    const [record] = (await f.evidence()).filter((e) => e.phase === 'approval');
    expect(record).toMatchObject({ outcome: 'deny', rulesFired: ['approval.role'], holdId });
    expect(record!.approval).toMatchObject({ approverKey: approverKeyOf(f.principal, CAROL), approverRole: 'lead' });
    // alsoApprovedBy: the controller may approve it.
    expect(await f.decide(DAVE, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    expect(f.calls).toHaveLength(1);
  });

  it('AP-2: an unknown hold ID, a garbage one and a non-string read as not_found, with a refused-attempt record; an unusable approver records nothing', async () => {
    const f = fixture();
    expect(await f.decide(BOB, 'hold_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect(await f.gate.approvals.decide(BOB, 42 as unknown as string, { decision: 'deny', statementDigest: 'sha384:00' })).toEqual({
      ok: false,
      reason: 'not_found',
    });
    const records = (await f.evidence()).filter((e) => e.phase === 'approval');
    expect(records.map((r) => [r.rulesFired[0], r.holdId, r.tool])).toEqual([
      ['approval.unknown_hold', null, ''],
      ['approval.unknown_hold', null, ''],
    ]);
    // Unusable: malformed (an empty subject). An unfrozen copy of BOB is usable since 20-RV-2 (m8).
    const unusable = { ...BOB, subject: '' } as Principal;
    expect(await f.gate.approvals.decide(unusable, 'hold_x', { decision: 'approve', statementDigest: 'sha384:00' })).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect((await f.evidence()).filter((e) => e.phase === 'approval')).toHaveLength(2);
    await expect(f.gate.approvals.decide(BOB, 'hold_x', { decision: 'maybe' } as unknown as ApprovalDecisionRequest)).rejects.toThrow(
      /^MCPack: a decision must be/,
    );
    await expect(f.gate.approvals.decide(BOB, 'hold_x', null as unknown as ApprovalDecisionRequest)).rejects.toThrow(/^MCPack:/);
  });

  it('AP-2: a static approver is refused unless the developer approver is enabled; a role mapping that throws gives no role', async () => {
    const staticBob = testPrincipal({ kind: 'static', issuer: ISS, subject: 'person-b', tenant: TENANT });
    const f = fixture();
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(staticBob, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect((await f.evidence()).find((e) => e.phase === 'approval')!.approval).toMatchObject({ approverKind: 'static' });

    const g = fixture({ developerApprover: true });
    const id = await g.held(await g.planHandle());
    expect(await g.decide(staticBob, id, 'approve')).toEqual({ ok: true, status: 'executing' });
    await g.idle();
    const record = (await g.evidence()).find((e) => e.phase === 'approval')!;
    expect(record.approval).toMatchObject({ approverKind: 'static', decision: 'approve' });

    const h = fixture({
      roleOf: (p) => {
        if (p.subject === 'person-b') throw new Error('directory down');
        return p.subject === 'person-a' ? 'agent' : undefined;
      },
    });
    const id2 = await h.held(await h.planHandle());
    expect(await h.decide(BOB, id2, 'approve')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('AP-3: approver and caller are the same person → self_approval; with the rulebook allowing it for the role → approved, and evidence says selfApproval: true', async () => {
    // ALICE in the finance role can call the tool and approve its holds.
    const finance = (p: Principal) => (p.subject === 'person-a' ? 'finance' : p.subject === 'person-b' ? 'finance' : undefined);
    const f = fixture({ roleOf: finance });
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(ALICE, holdId, 'approve')).toEqual({ ok: false, reason: 'self_approval' });
    expect((await f.evidence()).find((e) => e.phase === 'approval')!.rulesFired).toEqual(['approval.self_approval']);
    expect((await f.record(holdId)).status).toBe('pending');

    const g = fixture({ roleOf: finance, selfApprovalRoles: new Set(['finance']) });
    const id = await g.held(await g.planHandle());
    expect(await g.decide(ALICE, id, 'approve')).toEqual({ ok: true, status: 'executing' });
    await g.idle();
    expect(g.calls).toHaveLength(1);
    const approval = (await g.evidence()).find((e) => e.phase === 'approval')!;
    expect(approval.approval!.selfApproval).toBe(true);
    // Another approver is no self-approval, even where it would be allowed.
    const id2 = await g.held(await g.planHandle(), 20_000, 'inv-43');
    expect(await g.decide(BOB, id2, 'approve')).toEqual({ ok: true, status: 'executing' });
    await g.idle();
    expect((await g.evidence()).filter((e) => e.phase === 'approval').map((e) => e.approval!.selfApproval).sort()).toEqual([false, true]);
  });

  it('AP-4: the same person through another OAuth client (another quotaKey, the same userKey) → self_approval', async () => {
    const otherClient = person('person-a', { clientId: 'second-app' });
    expect(otherClient.quotaKey).not.toBe(ALICE.quotaKey);
    expect(otherClient.userKey).toBe(ALICE.userKey);
    const f = fixture({ roleOf: (p) => (p.clientId === 'second-app' ? 'finance' : p.subject === 'person-a' ? 'agent' : undefined) });
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(otherClient, holdId, 'approve')).toEqual({ ok: false, reason: 'self_approval' });
    expect(f.calls).toHaveLength(0);
  });

  it('AP-5: the approver in the caller\'s delegation chain, or the caller in the approver\'s → self_approval; ambiguous issuer-less hops and a shared client are refused; distinct people are not', () => {
    const ring = testRing();
    const keys = (p: Principal) => callerKeysOf(ring, p);
    const caller = person('person-a', { delegation: [{ subject: 'agent-1', issuer: ISS }] });
    // The approver appears as a hop of the caller's chain (with its own issuer).
    expect(identityOverlap(keys(person('agent-1')), keys(caller))).toBe('self');
    // The caller appears in the approver's chain.
    expect(identityOverlap(keys(person('person-b', { delegation: [{ subject: 'person-a', issuer: ISS }] })), keys(caller))).toBe('self');
    // An issuer-less hop takes its token's issuer: same issuer, an exact match.
    expect(identityOverlap(keys(person('person-b', { delegation: [{ subject: 'person-a' }] })), keys(caller))).toBe('self');
    // Different issuers and an issuer-less hop sharing a subject: ambiguous, either way round.
    const elsewhere = { issuer: 'https://other.example.com' };
    expect(identityOverlap(keys(person('person-b', { ...elsewhere, delegation: [{ subject: 'person-a' }] })), keys(caller))).toBe('ambiguous');
    const callerHop = person('person-a', { delegation: [{ subject: 'person-b' }] });
    expect(identityOverlap(keys(person('person-b', elsewhere)), keys(callerHop))).toBe('ambiguous');
    // The same OAuth client on both tokens.
    expect(identityOverlap(keys(person('person-b', { clientId: 'shared' })), keys(person('person-a', { clientId: 'shared' })))).toBe('self');
    // NEW-M2: a person claim that isn't sub; the approver's own issuer and sub as a hop in the caller's chain.
    const byOid = (subject: string, oid: string, extra: Partial<Principal> = {}) =>
      person(subject, { userKey: JSON.stringify([ISS, oid]), ...extra });
    expect(
      identityOverlap(keys(byOid('sub-b', 'oid-b')), keys(byOid('sub-a', 'oid-a', { delegation: [{ subject: 'sub-b', issuer: ISS }] }))),
    ).toBe('self');
    expect(
      identityOverlap(keys(byOid('sub-b', 'oid-b', { delegation: [{ subject: 'sub-a', issuer: ISS }] })), keys(byOid('sub-a', 'oid-a'))),
    ).toBe('self');
    // Two people whose subs and person keys differ, with no shared hop: no self-approval.
    expect(identityOverlap(keys(byOid('sub-b', 'oid-b')), keys(byOid('sub-a', 'oid-a', { delegation: [{ subject: 'agent-9' }] })))).toBe('none');
    expect(identityOverlap(keys(person('person-b', { clientId: undefined })), keys(person('person-a', { clientId: undefined })))).toBe('none');
  });

  it('AP-5: through the gate, a delegation overlap is self_approval and an ambiguous one is recorded as approval.identity_ambiguous', async () => {
    const delegated = person('person-a', { delegation: [{ subject: 'person-b', issuer: ISS }] });
    const f = fixture({ roleOf: (p) => (p.subject === 'person-a' ? 'agent' : p.subject === 'person-b' ? 'finance' : undefined) });
    const handle = await f.planHandle(delegated);
    const holdId = await f.held(handle, 20_000, 'inv-42', delegated);
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: false, reason: 'self_approval' });

    const issuerless = person('person-a', { delegation: [{ subject: 'person-b' }] });
    const handle2 = await f.planHandle(issuerless);
    const holdId2 = await f.held(handle2, 20_000, 'inv-43', issuerless);
    const foreign = person('person-b', { issuer: 'https://other.example.com' });
    expect(await f.decide(foreign, holdId2, 'approve')).toEqual({ ok: false, reason: 'self_approval' });
    const rules = (await f.evidence()).filter((e) => e.phase === 'approval').map((e) => e.rulesFired[0]).sort();
    expect(rules).toEqual(['approval.identity_ambiguous', 'approval.self_approval']);
  });

  it('AP-8: an authorized approver denies → denied; nothing runs; the check-back says not approved; the stored request and the dedupe entry are deleted', async () => {
    const f = fixture();
    const handle = await f.planHandle();
    const holdId = await f.held(handle);
    const key = holdKeyOf(f.content, holdId);
    const dedupeKey = (await f.record(holdId)).dedupeKey;
    expect(await f.memory.get(requestKeyOf(key))).toBeDefined();
    expect(await f.decide(BOB, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect(f.calls).toHaveLength(0);
    expect((await f.record(holdId)).status).toBe('denied');
    expect(await f.memory.get(requestKeyOf(key))).toBeUndefined();
    expect(await f.memory.get<DedupeEntry>(dedupeKey)).toBeUndefined();
    expect(await f.memory.get(grantKeyOf(key, 0))).toBeUndefined();
    const back = json(await f.call(ALICE, 'issue_refund', { hold_id: holdId }));
    expect(back.status).toBe('denied');
    expect(plain(back.message as string)).toBe('This call was not approved. It did not run.');
    const approval = (await f.evidence()).find((e) => e.phase === 'approval')!;
    expect(approval).toMatchObject({ outcome: 'deny', rulesFired: ['approval.denied'] });
    expect((await f.events()).filter((e) => e.type === 'hold.decided')).toEqual([
      expect.objectContaining({ holdId, status: 'denied', kind: 'call', approverRole: 'finance' }),
    ]);
    // Another decision now: already_decided; the same denial again: the current status.
    expect(await f.decide(DAVE, holdId, 'approve')).toEqual({ ok: false, reason: 'already_decided' });
    expect(await f.decide(BOB, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: false, reason: 'already_decided' });
    // An identical call holds anew: the dedupe entry no longer points at the denied hold.
    expect(await f.held(handle)).not.toBe(holdId);
  });

  it('AP-11: an approval after the hold expired → expired; nothing runs; the hold becomes expired with its evidence and event', async () => {
    const f = fixture();
    const reply = await f.declare(ALICE, ['issue_refund'], { expires_in_seconds: 600 });
    const holdId = await f.held(reply.plan_handle as string);
    const record = await f.record(holdId);
    expect(record.expiresAt).toBe(f.now() + 600_000);
    f.advance(600_000);
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: false, reason: 'expired' });
    expect(f.calls).toHaveLength(0);
    expect((await f.record(holdId)).status).toBe('expired');
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdId)))).toBeUndefined();
    expect(await f.memory.get(record.dedupeKey)).toBeUndefined();
    const evidence = await f.evidence();
    expect(evidence.filter((e) => e.phase === 'expired')).toHaveLength(1);
    expect(evidence.find((e) => e.phase === 'approval')!.rulesFired).toEqual(['approval.expired']);
    expect((await f.events()).some((e) => e.type === 'hold.expired' && e.holdId === holdId)).toBe(true);
    // Once expired, a decision is too late.
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: false, reason: 'already_decided' });
  });

  it('AP-13: a caller with the approver role denies their own held call → accepted', async () => {
    const f = fixture({ roleOf: (p) => (p.subject === 'person-a' ? 'finance' : undefined) });
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(ALICE, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect(f.calls).toHaveLength(0);
  });

  it('AP-14: the caller-status hook says inactive → ok, status refused, caller_inactive, and hold.completed follows; nothing runs', async () => {
    const asked: [Principal, Json][] = [];
    const f = fixture({
      callerStatus: async (p, call) => {
        asked.push([p, { ...call }]);
        return false;
      },
    });
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'refused', refusal: 'caller_inactive' });
    expect(f.calls).toHaveLength(0);
    expect(asked).toEqual([[ALICE, { tool: 'issue_refund', role: 'agent' }]]);
    expect((await f.events()).filter((e) => e.holdId === holdId).map((e) => `${e.type}:${e.status}`).sort()).toEqual([
      'hold.completed:refused',
      'hold.created:pending',
    ]);
  });

  it('AP-14: a hook that times out → ok: false, caller_check_unavailable; the hold stays pending, and a later approval succeeds', async () => {
    let hang = true;
    const f = fixture({
      callerStatusTimeoutMs: 20,
      callerStatus: (_p, _c, signal) =>
        hang ? new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(true))) : Promise.resolve(true),
    });
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: false, reason: 'caller_check_unavailable' });
    expect((await f.record(holdId)).status).toBe('pending');
    expect(await f.memory.get(grantKeyOf(holdKeyOf(f.content, holdId), 0))).toBeUndefined();
    expect((await f.evidence()).find((e) => e.phase === 'approval')!.rulesFired).toEqual(['caller.check_unavailable']);
    expect(f.calls).toHaveLength(0);
    hang = false;
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    expect(f.calls).toHaveLength(1);
  });

  it('AP-9: a decision with an out-of-date statement digest → stale_statement; the hold is unchanged', async () => {
    const f = fixture();
    const holdId = await f.held(await f.planHandle());
    expect(
      await f.gate.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest: `sha384:${'1'.repeat(96)}` }),
    ).toEqual({ ok: false, reason: 'stale_statement' });
    expect((await f.record(holdId)).status).toBe('pending');
    expect((await f.evidence()).find((e) => e.phase === 'approval')!.rulesFired).toEqual(['approval.stale_statement']);
  });
});

// ─── AP-9: the hold statement, its digest and the signed action ───

describe('the hold statement and the signed action (AP-9)', () => {
  const base: HoldStatementInput = {
    resource: DEFAULT_APPROVER_RESOURCE,
    holdId: 'hold_x',
    hold: {
      kind: 'call',
      tool: 'issue_refund',
      contentHash: 'hmac-sha384:k:00',
      planId: 'plan_1',
      policyHash: 'sha384:00',
      approverRole: 'finance',
      tenant: TENANT,
      facts: { measure: 20_000, unit: 'USD cents', target: 'inv-42' },
      createdAt: T0,
      expiresAt: T0 + 3600_000,
    },
    requestDigest: jsonDigest({ salt: 's1', request: { tool: 'issue_refund', args: { invoice_id: 'inv-42', amount: 20_000 } } }),
    requesterDigest: jsonDigest({ salt: 's2', requester: requesterOf(ALICE) }),
    planScope: { tools: ['issue_refund'], limits: { issue_refund: { calls: 20, measure: 1_000_000 } }, targets: {}, expiresAt: T0 + 3600_000 },
  };
  const digest = (input: HoldStatementInput) => statementDigestOf(holdStatement(input));

  it('AP-9: with everything else equal, the digest changes when any requester field differs, and when the plan scope differs', () => {
    const d0 = digest(base);
    expect(digest({ ...base })).toBe(d0);
    const requester = (p: Principal) => ({ ...base, requesterDigest: jsonDigest({ salt: 's2', requester: requesterOf(p) }) });
    const variants = [
      requester(person('person-a', { issuer: 'https://other.example.com' })),
      requester(person('person-z')),
      requester(person('person-a', { clientId: 'other-app' })),
      requester(person('person-a', { delegation: [{ subject: 'agent-1' }] })),
      requester(person('person-a', { delegation: [{ subject: 'agent-1', issuer: ISS }] })),
      { ...base, planScope: { ...base.planScope!, tools: ['issue_refund', 'note'] } },
      { ...base, planScope: { ...base.planScope!, limits: { issue_refund: { calls: 21, measure: 1_000_000 } } } },
      { ...base, planScope: { ...base.planScope!, expiresAt: T0 + 3600_001 } },
      { ...base, planScope: null },
      { ...base, requestDigest: jsonDigest({ salt: 's1', request: { tool: 'issue_refund', args: { invoice_id: 'inv-42', amount: 20_001 } } }) },
      { ...base, hold: { ...base.hold, tenant: undefined } },
      { ...base, resource: 'https://gate.example.com/approver' },
    ];
    const digests = new Set([d0, ...variants.map(digest)]);
    expect(digests.size).toBe(variants.length + 1);
    // A requester differing only in salt: a different digest too (the salt is per hold).
    expect(digest({ ...base, requesterDigest: jsonDigest({ salt: 's3', requester: requesterOf(ALICE) }) })).not.toBe(d0);
  });

  it('AP-9: a plan hold\'s statement binds the plan\'s tools, limits and expiry', () => {
    const plan: HoldStatementInput = {
      ...base,
      hold: { ...base.hold, kind: 'plan', tool: 'declare_intent', approverRoles: ['finance', 'lead'] },
      requestDigest: undefined,
    };
    const statement = holdStatement(plan);
    expect(statement).not.toHaveProperty('requestDigest');
    expect(statement.approverRoles).toEqual(['finance', 'lead']);
    const d0 = statementDigestOf(statement);
    expect(digest({ ...plan, planScope: { ...plan.planScope!, tools: ['issue_refund', 'export_customers'] } })).not.toBe(d0);
    expect(digest({ ...plan, planScope: { ...plan.planScope!, limits: { issue_refund: { calls: 20, measure: 999 } } } })).not.toBe(d0);
    expect(digest({ ...plan, planScope: { ...plan.planScope!, expiresAt: 1 } })).not.toBe(d0);
    expect(digest({ ...plan, hold: { ...plan.hold, approverRoles: ['finance'] } })).not.toBe(d0);
  });

  it('AP-9: the action digests of an approval and a denial of one statement differ, as do two dead-letter actions naming different executions', () => {
    const at = { resource: DEFAULT_APPROVER_RESOURCE, holdId: 'hold_x', statementDigest: digest(base), notAfter: T0 } as const;
    const approve = actionDigestOf(signedAction({ ...at, action: 'approve' }));
    const deny = actionDigestOf(signedAction({ ...at, action: 'deny' }));
    expect(approve).not.toBe(deny);
    const e1 = actionDigestOf(signedAction({ ...at, action: 'redispatch', executionId: 'exe_1' }));
    const e2 = actionDigestOf(signedAction({ ...at, action: 'redispatch', executionId: 'exe_2' }));
    expect(e1).not.toBe(e2);
    const done = signedAction({ ...at, action: 'settle_done', executionId: 'exe_1', resultRef: 'txn:1' });
    expect(done).toEqual({ v: 0, ...at, action: 'settle_done', executionId: 'exe_1', resultRef: 'txn:1' });
    expect(actionDigestOf(done)).not.toBe(actionDigestOf(signedAction({ ...at, action: 'settle_done', executionId: 'exe_1' })));
  });

  it('AP-9: through the gate, a test signer\'s signature over one SignedAction verifies against exactly one recorded decision', async () => {
    const f = fixture();
    // A plan hold needing two roles (D-18-42): one approves, the other denies, both of one statement.
    const reply = await f.declare(ALICE, ['issue_refund', 'export_customers'], {
      limits: { issue_refund: { max_calls: 25 }, export_customers: { max_calls: 25 } },
    });
    expect(reply.status).toBe('held');
    const holdId = reply.hold_id as string;
    const record = await f.record<PlanHoldRecord>(holdId);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const approveAction = signedAction({
      resource: DEFAULT_APPROVER_RESOURCE,
      holdId,
      statementDigest: record.statementDigest,
      action: 'approve',
      notAfter: record.expiresAt,
    });
    const signature = sign(null, Buffer.from(canonicalise(approveAction)), privateKey).toString('base64url');
    expect(await f.decide(BOB, holdId, 'approve', { attestation: signature })).toEqual({ ok: true, status: 'pending' });
    expect(await f.decide(CAROL, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
    const decisions = (await f.evidence()).filter((e) => e.phase === 'approval' && e.holdId === holdId);
    expect(decisions).toHaveLength(2);
    expect(new Set(decisions.map((d) => d.approval!.statementDigest))).toEqual(new Set([record.statementDigest]));
    // A verifier outside MCPack: the signed bytes' digest must be the recorded one, and the signature valid.
    const verifies = decisions.filter(
      (d) =>
        jsonDigest(approveAction) === d.approval!.actionDigest &&
        verify(null, Buffer.from(canonicalise(approveAction)), publicKey, Buffer.from(signature, 'base64url')),
    );
    expect(verifies).toHaveLength(1);
    expect(verifies[0]!.approval!.decision).toBe('approve');
  });

  it('the persisted statement digest is the one a view rebuilds from the record, the sealed request and the plan: one source', async () => {
    const f = fixture({ approverResource: 'https://gate.example.com/approver' });
    const handle = await f.planHandle();
    const holdId = await f.held(handle);
    const key = holdKeyOf(f.content, holdId);
    const record = await f.record(holdId);
    const sealed = (await f.memory.get<string>(requestKeyOf(key)))!.value;
    const stored = JSON.parse(Buffer.from(open(f.request, sealed, sealAd('request', holdId, record.contentHash))).toString()) as StoredRequest;
    const plan = (await f.scan<PlanRecord>('plan/')).map(([, p]) => p).find((p) => p.id === record.planId)!;
    const rebuilt = holdStatement({
      resource: 'https://gate.example.com/approver',
      holdId,
      hold: { ...record, tenant: record.tenant },
      requestDigest: stored.requestDigest,
      requesterDigest: stored.requesterDigest,
      planScope: { tools: plan.tools, limits: plan.limits, targets: plan.targets, expiresAt: plan.expiresAt },
    });
    expect(statementDigestOf(rebuilt)).toBe(record.statementDigest);
    expect(stored.requestDigest).toBe(jsonDigest({ salt: stored.requestSalt, request: { tool: 'issue_refund', args: stored.args } }));
    expect(stored.requesterDigest).toBe(jsonDigest({ salt: stored.requesterSalt, requester: requesterOf(ALICE) }));
    expect(stored.planHandle).toBe(handle);

    // A plan hold: its caller, role and requester salt are sealed; its statement rebuilds the same way.
    const reply = await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 25 } } });
    const planHold = await f.record<PlanHoldRecord>(reply.hold_id as string);
    const planKey = holdKeyOf(f.content, reply.hold_id as string);
    const opened = JSON.parse(
      Buffer.from(open(f.request, (await f.memory.get<string>(requestKeyOf(planKey)))!.value, sealAd('request', reply.hold_id as string, planHold.contentHash))).toString(),
    ) as PlanHoldRequest;
    expect(opened).toMatchObject({ v: 1, principal: ALICE, role: 'agent' });
    const planStatement = holdStatement({
      resource: 'https://gate.example.com/approver',
      holdId: reply.hold_id as string,
      hold: { ...planHold, facts: {} },
      requesterDigest: opened.requesterDigest,
      planScope: planHold.planScope,
    });
    expect(statementDigestOf(planStatement)).toBe(planHold.statementDigest);
  });
});

// ─── AP-15, AP-16: tenants and persons, through the real token mapping ───

describe('identity scoping (AP-15, AP-16)', () => {
  const issuerA = new TestIssuer({ issuer: 'https://issuer-a.example.com' });
  const issuerB = new TestIssuer({ issuer: 'https://issuer-b.example.com' });
  const trusted = (issuer: string, namespace: string, extra: Partial<TrustedIssuerConfig> = {}): TrustedIssuerConfig => ({
    issuer,
    namespace,
    tenant: { claim: 'tid' },
    person: { claim: 'oid' },
    ...extra,
  });
  const identity = (issuers: TrustedIssuerConfig[]) =>
    snapshotIdentityConfig({ issuers, resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER } } as IdentityConfig);
  const mapped = async (
    issuer: TestIssuer,
    claims: Json,
    endpoint: 'mcp' | 'approver',
    snapshot: ReturnType<typeof identity>,
  ): Promise<Principal | null> =>
    mapVerifiedToken(
      toVerifiedToken(issuer, { aud: endpoint === 'mcp' ? AUDIENCE_MCP : AUDIENCE_APPROVER, ...claims }, { tenantClaim: 'tid' }),
      endpoint,
      snapshot,
    );
  /** Callers by sub agent-*, approvers by sub approver-*. */
  const bySub = (p: Principal) => (p.subject.startsWith('agent') ? 'agent' : p.subject.startsWith('approver') ? 'finance' : undefined);

  it('AP-15: an approver with the right role from another tenant → not_found; namespaces keep equal labels apart; one namespace is one tenant; no tenant matches nothing', async () => {
    const snapshot = identity([trusted(issuerA.issuer, 'ns-a'), trusted(issuerB.issuer, 'ns-b')]);
    const caller = (await mapped(issuerA, { sub: 'agent-1', oid: 'p-1', tid: 'tenant-1' }, 'mcp', snapshot))!;
    expect(caller.tenant).toBe('ns-a/tenant-1');
    const f = fixture({ roleOf: bySub });
    const holdId = await f.held(await f.planHandle(caller), 20_000, 'inv-42', caller);
    const before = await f.memory.get(holdKeyOf(f.content, holdId));

    const otherTenant = (await mapped(issuerA, { sub: 'approver-1', oid: 'p-2', tid: 'tenant-2' }, 'approver', snapshot))!;
    expect(await f.decide(otherTenant, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    // Issuer B names its tenant tenant-1 too, but in its own namespace: another tenant.
    const sameLabel = (await mapped(issuerB, { sub: 'approver-2', oid: 'p-3', tid: 'tenant-1' }, 'approver', snapshot))!;
    expect(sameLabel.tenant).toBe('ns-b/tenant-1');
    expect(await f.decide(sameLabel, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    // A principal without a tenant, from a custom resolver, matches no hold.
    const noTenant = testPrincipal({ kind: 'verified', issuer: issuerA.issuer, subject: 'approver-3' });
    expect(await f.decide(noTenant, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect(await f.memory.get(holdKeyOf(f.content, holdId))).toEqual(before);
    expect((await f.evidence()).filter((e) => e.phase === 'approval').map((e) => e.rulesFired[0])).toEqual([
      'approval.tenant',
      'approval.tenant',
      'approval.tenant',
    ]);

    // Two issuers configured into one namespace: the same tenant.
    const shared = identity([trusted(issuerA.issuer, 'corp'), trusted(issuerB.issuer, 'corp')]);
    const caller2 = (await mapped(issuerA, { sub: 'agent-2', oid: 'p-4', tid: 'tenant-1', client_id: 'agent-app' }, 'mcp', shared))!;
    const approver2 = (await mapped(issuerB, { sub: 'approver-4', oid: 'p-5', tid: 'tenant-1', client_id: 'approver-app' }, 'approver', shared))!;
    const holdId2 = await f.held(await f.planHandle(caller2), 20_000, 'inv-42', caller2);
    expect(await f.decide(approver2, holdId2, 'approve')).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    // A caller without a tenant: no approver matches its hold.
    const tenantless = testPrincipal({ kind: 'verified', issuer: ISS, subject: 'agent-9', clientId: 'x' });
    const holdId3 = await f.held(await f.planHandle(tenantless), 20_000, 'inv-42', tenantless);
    expect(await f.decide(person('approver-9'), holdId3, 'approve')).toEqual({ ok: false, reason: 'not_found' });

    // A token whose issuer names tenants by a claim but whose claim is empty or missing: refused (401).
    expect(await mapped(issuerA, { sub: 'approver-5', oid: 'p-6', tid: '' }, 'approver', snapshot)).toBeNull();
    expect(await mapVerifiedToken(toVerifiedToken(issuerA, { aud: AUDIENCE_APPROVER, sub: 'approver-5', oid: 'p-6' }, { omit: ['tid'] }), 'approver', snapshot)).toBeNull();
  });

  it('AP-16: two OAuth clients of one person at a pairwise-sub provider (other sub, the same oid) → self_approval; the admission limits are shared', async () => {
    const snapshot = identity([trusted(issuerA.issuer, 'corp')]);
    const viaAgent = issuerA.mintPairwise('p-7', 'agent-app', { aud: AUDIENCE_MCP });
    const viaApprover = issuerA.mintPairwise('p-7', 'approver-app', { aud: AUDIENCE_APPROVER });
    const wrap = (token: string) => {
      const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as Json;
      return {
        token,
        clientId: payload.client_id as string,
        scopes: ['mcp'],
        expiresAt: payload.exp as number,
        resource: new URL(payload.aud as string),
        extra: { iss: payload.iss, sub: payload.sub, act: payload.act, aud: payload.aud, tenant: payload.tid, claims: payload },
      };
    };
    const caller = (await mapVerifiedToken(wrap(viaAgent), 'mcp', snapshot))!;
    const approver = (await mapVerifiedToken(wrap(viaApprover), 'approver', snapshot))!;
    expect(caller.subject).not.toBe(approver.subject);
    expect(caller.userKey).toBe(approver.userKey);
    const f = fixture({
      roleOf: (p) => (p.clientId?.startsWith('agent-app') === true ? 'agent' : p.clientId === 'approver-app' ? 'finance' : undefined),
      rulebook: { ...RULEBOOK, admission: { openPlans: 32, pendingHolds: 1, perMinute: 60, burst: 20, deploymentWide: 10_000 } },
    });
    const holdId = await f.held(await f.planHandle(caller), 20_000, 'inv-42', caller);
    expect(await f.decide(approver, holdId, 'approve')).toEqual({ ok: false, reason: 'self_approval' });
    // The second client counts against the same person's pending holds (limit 1): refused.
    const viaSecond = (await mapVerifiedToken(wrap(issuerA.mintPairwise('p-7', 'agent-app-2', { aud: AUDIENCE_MCP })), 'mcp', snapshot))!;
    const second = await f.call(viaSecond, 'issue_refund', { invoice_id: 'inv-43', amount: 20_000, plan_handle: await f.planHandle(viaSecond) });
    expect(plain(textOf(second))).toBe(GENERIC_REFUSAL_TEXT);
    // A token without its issuer's person claim is refused at both endpoints.
    for (const [aud, endpoint] of [[AUDIENCE_MCP, 'mcp'], [AUDIENCE_APPROVER, 'approver']] as const) {
      const token = toVerifiedToken(issuerA, { aud, sub: 'agent-3', tid: 'tenant-1' }, { omit: ['oid'], tenantClaim: 'tid' });
      expect(await mapVerifiedToken(token, endpoint, snapshot)).toBeNull();
    }
    // An issuer with neither a person claim nor a hook, or sub for a pairwise-only issuer: refused at startup.
    expect(() => identity([{ issuer: issuerA.issuer, namespace: 'corp', tenant: { claim: 'tid' } } as unknown as TrustedIssuerConfig])).toThrow(/^MCPack: /);
    expect(() =>
      snapshotIdentityConfig(
        {
          issuers: [trusted(issuerA.issuer, 'corp', { person: { claim: 'sub' }, publicSubjects: true })],
          resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
          issuerMetadata: { [issuerA.issuer]: { subjectTypesSupported: ['pairwise'] } },
        } as unknown as IdentityConfig,
      ),
    ).toThrow(/^MCPack: /);
  });
});

// ─── D-18-42: plan holds with several approver roles ───

describe('plan holds need every distinct approver role (D-18-42)', () => {
  it('D-18-42: the plan is approved only when the last required role approves; the record and the events carry every role', async () => {
    const f = fixture();
    const reply = await f.declare(ALICE, ['issue_refund', 'export_customers'], {
      limits: { issue_refund: { max_calls: 25 }, export_customers: { max_calls: 25 } },
    });
    expect(reply.status).toBe('held');
    const holdId = reply.hold_id as string;
    const handle = reply.plan_handle as string;
    const record = await f.record<PlanHoldRecord>(holdId);
    expect(record).toMatchObject({ status: 'pending', approverRoles: ['finance', 'lead'], tenant: TENANT, decisions: [] });
    const created = (await f.events()).find((e) => e.type === 'hold.created' && e.holdId === holdId)!;
    expect(created).toMatchObject({ kind: 'plan', approverRole: 'finance', approverRoles: ['finance', 'lead'] });

    // The controller is no required role of a plan hold.
    expect(await f.decide(DAVE, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'pending' });
    // Still waiting for the lead: the plan refuses calls.
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-1', amount: 1, plan_handle: handle })))).toBe(
      'Refused: this plan is still waiting for approval.',
    );
    // The same role again: the same approver gets the status, another member already_decided.
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'pending' });
    expect(await f.decide(person('person-e'), holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    f.roleMap['person-e'] = 'finance';
    expect(await f.decide(person('person-e'), holdId, 'approve')).toEqual({ ok: false, reason: 'already_decided' });

    expect(await f.decide(CAROL, holdId, 'approve')).toEqual({ ok: true, status: 'approved' });
    const done = await f.record<PlanHoldRecord>(holdId);
    expect(done.status).toBe('approved');
    expect(done.decisions.map((d) => [d.approverRole, d.decision])).toEqual([
      ['finance', 'approve'],
      ['lead', 'approve'],
    ]);
    // A grant per role.
    const key = holdKeyOf(f.content, holdId);
    expect(await f.memory.get(grantKeyOf(key, 0))).toBeDefined();
    expect(await f.memory.get(grantKeyOf(key, 1))).toBeDefined();
    const decided = (await f.events()).filter((e) => e.type === 'hold.decided' && e.holdId === holdId);
    expect(decided).toEqual([expect.objectContaining({ status: 'approved', kind: 'plan', approverRoles: ['finance', 'lead'] })]);
    // The plan now works: a small refund runs.
    expect(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-1', amount: 1, plan_handle: handle }))).toBe('done issue_refund');
    expect((await f.evidence()).filter((e) => e.phase === 'approval' && e.holdId === holdId).map((e) => e.rulesFired[0]).sort()).toEqual([
      'approval.already_decided',
      'approval.approved',
      'approval.approved_partly',
      'approval.role',
      'approval.role',
    ]);
    // Decided: any later decision is already_decided.
    expect(await f.decide(CAROL, holdId, 'deny')).toEqual({ ok: false, reason: 'already_decided' });
  });

  it('D-18-42: a denial by any required role denies the plan and closes it, after a partial approval too', async () => {
    const f = fixture();
    const reply = await f.declare(ALICE, ['issue_refund', 'export_customers'], {
      limits: { issue_refund: { max_calls: 25 }, export_customers: { max_calls: 25 } },
    });
    const holdId = reply.hold_id as string;
    expect(await f.decide(CAROL, holdId, 'approve')).toEqual({ ok: true, status: 'pending' });
    expect(await f.decide(BOB, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect((await f.record<PlanHoldRecord>(holdId)).status).toBe('denied');
    const plan = (await f.scan<PlanRecord>('plan/')).map(([, p]) => p).find((p) => p.holdKey === holdKeyOf(f.content, holdId))!;
    expect(plan.status).toBe('closed');
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-1', amount: 1, plan_handle: reply.plan_handle })))).toBe(
      'Refused: plan_handle is not valid for this caller. Call declare_intent to get a new plan.',
    );
    expect((await f.events()).filter((e) => e.type === 'hold.decided')).toEqual([
      expect.objectContaining({ status: 'denied', approverRoles: ['finance', 'lead'] }),
    ]);
  });

  it('D-18-42: a single-role plan hold is approved by that role alone; an approval after the plan\'s expiry is expired (L-13); a plan gone is never approved', async () => {
    const f = fixture();
    const reply = await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 25 } }, expires_in_seconds: 600 });
    const holdId = reply.hold_id as string;
    expect((await f.record<PlanHoldRecord>(holdId)).approverRoles).toEqual(['finance']);
    const late = await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 26 } }, expires_in_seconds: 60 });
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'approved' });
    f.advance(60_000);
    expect(await f.decide(BOB, late.hold_id as string, 'approve')).toEqual({ ok: false, reason: 'expired' });
    expect((await f.record<PlanHoldRecord>(late.hold_id as string)).status).toBe('expired');
    expect((await f.events()).some((e) => e.type === 'hold.expired' && e.holdId === late.hold_id)).toBe(true);

    // A plan record that is gone (swept) can't be approved: expired.
    const third = await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 27 } } });
    const planKey = (await f.record<PlanHoldRecord>(third.hold_id as string)).planKey;
    const found = (await f.memory.get(planKey))!;
    await f.memory.commit({ expect: { [planKey]: found.version }, put: { [planKey]: null } });
    expect(await f.decide(BOB, third.hold_id as string, 'approve')).toEqual({ ok: false, reason: 'expired' });
    // Review round 1: the hold expires in that batch, its sealed request deleted; it is decided now.
    const thirdKey = holdKeyOf(f.content, third.hold_id as string);
    expect((await f.record<PlanHoldRecord>(third.hold_id as string)).status).toBe('expired');
    expect(await f.memory.get(requestKeyOf(thirdKey))).toBeUndefined();
    expect((await f.evidence()).find((e) => e.phase === 'approval' && e.holdId === third.hold_id)!.rulesFired).toEqual(['approval.plan_gone']);
    expect(await f.decide(BOB, third.hold_id as string, 'deny')).toEqual({ ok: false, reason: 'already_decided' });
  });

  it('D-18-42: a plan hold whose approval batch waits past the plan\'s expiry at the lock is refused by notAfter', async () => {
    let moved = false;
    let advance = (_ms: number): void => undefined;
    const f = fixture({
      wrap: (memory) => ({
        durability: memory.durability,
        sharing: memory.sharing,
        clock: memory.clock,
        open: () => memory.open(),
        getMany: memory.getMany,
        get: (k, o) => memory.get(k, o),
        scan: (p, o) => memory.scan(p, o),
        close: () => memory.close(),
        commit(batch, o) {
          // The approval batch reaches the lock after the plan's expiry.
          if (!moved && batch.notAfter !== undefined && Object.keys(batch.put).some((k) => k.startsWith('hold-grant/'))) {
            moved = true;
            advance(600_000);
          }
          return memory.commit(batch, o);
        },
      }),
    });
    advance = (ms) => f.advance(ms);
    const reply = await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 25 } }, expires_in_seconds: 600 });
    const holdId = reply.hold_id as string;
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: false, reason: 'expired' });
    expect(moved).toBe(true);
    expect((await f.record<PlanHoldRecord>(holdId)).status).toBe('expired');
  });
});

// ─── D-18-49: what counts toward the pending-hold limit ───

describe('pending-hold counts on decision (D-18-49)', () => {
  const ONE_HOLD: Rulebook = { ...RULEBOOK, admission: { openPlans: 32, pendingHolds: 1, perMinute: 60, burst: 20, deploymentWide: 10_000 } };

  it('D-18-49: an approved call hold stops counting toward pendingHolds when approved; a denied one keeps counting until its end', async () => {
    const f = fixture({ rulebook: ONE_HOLD });
    const handle = await f.planHandle();
    const first = await f.held(handle);
    // The limit is 1: a second hold is refused while the first is pending.
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-43', amount: 20_000, plan_handle: handle })))).toBe(
      GENERIC_REFUSAL_TEXT,
    );
    expect(await f.decide(BOB, first, 'approve')).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    const admission = (await f.memory.get<UserAdmission>(admissionKeyOfPerson((await f.record(first)).userKey)))!.value;
    expect(admission.holds).toEqual([]);
    const second = await f.held(handle, 20_000, 'inv-43');

    // A denial keeps counting until the hold's own end.
    expect(await f.decide(BOB, second, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-44', amount: 20_000, plan_handle: handle })))).toBe(
      GENERIC_REFUSAL_TEXT,
    );
    f.advance((await f.record(second)).expiresAt - f.now());
    const reply = await f.declare(ALICE, ['issue_refund']);
    expect(await f.held(reply.plan_handle as string, 20_000, 'inv-44')).toMatch(/^hold_/);
  });

  it('D-18-49: an approval refused at run time still releases the hold (a person approved it); an expired one is never released', async () => {
    const f = fixture({ rulebook: ONE_HOLD, callerStatus: async () => false });
    const first = await f.held(await f.planHandle());
    expect(await f.decide(BOB, first, 'approve')).toEqual({ ok: true, status: 'refused', refusal: 'caller_inactive' });
    const admissionKey = admissionKeyOfPerson((await f.record(first)).userKey);
    expect((await f.memory.get<UserAdmission>(admissionKey))!.value.holds).toEqual([]);
    // Released: a second hold is admitted at the limit of 1.
    const reply = await f.declare(ALICE, ['issue_refund'], { expires_in_seconds: 600 });
    const second = await f.held(reply.plan_handle as string, 20_000, 'inv-43');
    const end = (await f.record(second)).expiresAt;
    f.advance(600_000);
    expect(await f.decide(BOB, second, 'approve')).toEqual({ ok: false, reason: 'expired' });
    // The expired hold's entry stays until its own end (here, its expiry); nothing released it early.
    expect((await f.memory.get<UserAdmission>(admissionKey))!.value.holds).toEqual([end]);
  });

  it('D-18-49: a plan hold counts at least 15 minutes and stops counting when its last role approves; denied it keeps counting', async () => {
    const f = fixture({ rulebook: ONE_HOLD });
    const reply = await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 25 } }, expires_in_seconds: 60 });
    const hold = await f.record<PlanHoldRecord>(reply.hold_id as string);
    expect(hold.countsUntil).toBe(f.now() + PLAN_HOLD_MIN_COUNT_MS);
    expect(await f.decide(BOB, reply.hold_id as string, 'approve')).toEqual({ ok: true, status: 'approved' });
    const admissionKey = admissionKeyOfPerson(hold.userKey);
    expect((await f.memory.get<UserAdmission>(admissionKey))!.value.holds).toEqual([]);

    const denied = await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 26 } } });
    expect(await f.decide(BOB, denied.hold_id as string, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect((await f.memory.get<UserAdmission>(admissionKey))!.value.holds).toHaveLength(1);
    // Until its original end (its plan's expiry, an hour), another held plan is refused; after it, one is admitted.
    const deniedHold = await f.record<PlanHoldRecord>(denied.hold_id as string);
    expect(deniedHold.countsUntil).toBe(deniedHold.expiresAt);
    const refusedPlan = await f.gate.callTool(ALICE, 'declare_intent', { goal: 'g', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 27 } } }, new AbortController().signal);
    expect(plain(textOf(refusedPlan))).toBe('Plan denied.');
    f.advance(deniedHold.countsUntil - f.now());
    expect((await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 28 } } })).status).toBe('held');
  });

  it('D-18-49: an expired plan hold keeps counting until its original end, at least 15 minutes after it was made', async () => {
    const f = fixture({ rulebook: ONE_HOLD });
    const reply = await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 25 } }, expires_in_seconds: 60 });
    const hold = await f.record<PlanHoldRecord>(reply.hold_id as string);
    f.advance(60_000);
    expect(await f.decide(BOB, reply.hold_id as string, 'approve')).toEqual({ ok: false, reason: 'expired' });
    expect((await f.memory.get<UserAdmission>(admissionKeyOfPerson(hold.userKey)))!.value.holds).toEqual([hold.countsUntil]);
    const again = () =>
      f.gate.callTool(ALICE, 'declare_intent', { goal: 'g', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 26 } } }, new AbortController().signal);
    expect(plain(textOf(await again()))).toBe('Plan denied.');
    f.advance(hold.countsUntil - f.now());
    expect((JSON.parse(textOf(await again())) as Json).status).toBe('held');
  });

  it('releaseHold takes out one entry for the instant, and leaves a record without one unchanged', () => {
    const user: UserAdmission = { ...EMPTY_USER, holds: [5, 7, 5] };
    expect(releaseHold(user, 5).holds).toEqual([7, 5]);
    expect(releaseHold(user, 9)).toBe(user);
  });
});

// ─── The caller-status hook (ADR-004 decision 1) ───

describe('the caller-status hook, failing closed', () => {
  it('true is active, false inactive; a throw, a non-boolean or a timeout unavailable; one answer is reused for 30 s of one decision', async () => {
    const p = ALICE;
    const call = { tool: 'issue_refund', role: 'agent' };
    expect(await askCallerStatus(async () => true, p, call)).toBe('active');
    expect(await askCallerStatus(async () => false, p, call)).toBe('inactive');
    expect(await askCallerStatus(async () => { throw new Error('x'); }, p, call)).toBe('unavailable');
    expect(await askCallerStatus((async () => 'yes') as unknown as CallerStatusCheck, p, call)).toBe('unavailable');
    expect(await askCallerStatus(() => { throw new Error('sync'); }, p, call)).toBe('unavailable');
    let aborted = false;
    expect(
      await askCallerStatus(
        (_p, _c, signal) => new Promise<boolean>(() => signal.addEventListener('abort', () => { aborted = true; })),
        p,
        call,
        10,
      ),
    ).toBe('unavailable');
    expect(aborted).toBe(true);

    let t = 0;
    let asked = 0;
    const ask = callerStatusFor(async () => { asked += 1; return true; }, () => t);
    expect(await ask.ask(p, call)).toBe('active');
    t = 29_999;
    expect(await ask.ask(p, call)).toBe('active');
    expect(asked).toBe(1);
    t = 30_000;
    expect(await ask.ask(p, call)).toBe('active');
    expect(asked).toBe(2);
    expect(await callerStatusFor(undefined, () => 0).ask(p, call)).toBe('active');
  });
});

// ─── Decisions when the store conflicts or refuses ───

type Script = (batch: CommitBatch) => 'conflict' | 'refuse' | 'reject' | undefined;
/** A store over `memory` whose commits a script may make conflict, refuse or throw. */
const scripted = (script: Script) => (memory: MemoryStateStore): StateStore =>
  ({
    durability: memory.durability,
    sharing: memory.sharing,
    clock: memory.clock,
    open: () => memory.open(),
    get: (k: string, o?: { readonly fresh?: boolean }) => memory.get(k, o),
    getMany: memory.getMany.bind(memory),
    scan: (p: string, o?: { readonly limit?: number }) => memory.scan(p, o),
    close: () => memory.close(),
    async commit(batch: CommitBatch, o?: { readonly durable?: boolean }) {
      const what = script(batch);
      if (what === 'conflict') return { ok: false, conflict: 'version:test' };
      if (what === 'refuse') return { ok: false, conflict: 'batch_too_large' };
      if (what === 'reject') throw new Error('disk gone');
      return memory.commit(batch, o);
    },
  }) as unknown as StateStore;
const values = (batch: CommitBatch): Json[] => Object.values(batch.put).filter((v): v is Json => typeof v === 'object' && v !== null);
const moves = (batch: CommitBatch, kind: string, status: string): boolean => values(batch).some((v) => v.kind === kind && v.status === status);

describe('decisions when the store conflicts or refuses', () => {
  it('a refused attempt whose evidence can\'t be written still gets its answer', async () => {
    const f = fixture({
      wrap: scripted((batch) => (Object.keys(batch.put).every((k) => k.endsWith('/approval')) ? 'reject' : undefined)),
    });
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(CAROL, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect(await f.evidence()).not.toContainEqual(expect.objectContaining({ phase: 'approval' }));
  });

  it('a denial that conflicts is decided again from a fresh read; one the store refuses is an error; a hold that keeps changing gives up', async () => {
    let mode: 'conflict' | 'refuse' | 'always' = 'conflict';
    let conflicts = 0;
    const f = fixture({
      wrap: scripted((batch) => {
        if (!moves(batch, 'call', 'denied')) return undefined;
        if (mode === 'refuse') return 'refuse';
        if (mode === 'always' || conflicts === 0) {
          conflicts += 1;
          return 'conflict';
        }
        return undefined;
      }),
    });
    const handle = await f.planHandle();
    const first = await f.held(handle);
    expect(await f.decide(BOB, first, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect(conflicts).toBe(1);
    mode = 'refuse';
    const second = await f.held(handle, 20_000, 'inv-43');
    await expect(f.decide(BOB, second, 'deny')).rejects.toThrow(/^MCPack: the decision could not be recorded: the state store refused it/);
    mode = 'always';
    conflicts = 0;
    await expect(f.decide(BOB, second, 'deny')).rejects.toThrow(/the hold kept changing/);
    expect(conflicts).toBe(DECIDE_ATTEMPTS);
    expect((await f.record(second)).status).toBe('pending');
  });

  it('a run refused at its checks whose batch conflicts is decided again; a plan approval the store refuses is an error', async () => {
    let conflicts = 0;
    const f = fixture({
      callerStatus: async () => false,
      wrap: scripted((batch) => {
        if (moves(batch, 'call', 'refused') && conflicts === 0) {
          conflicts += 1;
          return 'conflict';
        }
        return moves(batch, 'plan', 'approved') ? 'refuse' : undefined;
      }),
    });
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'refused', refusal: 'caller_inactive' });
    expect(conflicts).toBe(1);
    // A repeat of the approval answers the refusal it ended in.
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'refused', refusal: 'caller_inactive' });
    const reply = await f.declare(ALICE, ['issue_refund'], { limits: { issue_refund: { max_calls: 25 } } });
    await expect(f.decide(BOB, reply.hold_id as string, 'approve')).rejects.toThrow(/the state store refused it/);
  });

  it('an expiry batch that conflicts is decided again; one the store fails is an error, never told as expired', async () => {
    let mode: 'conflict' | 'reject' = 'conflict';
    let seen = 0;
    const f = fixture({
      wrap: scripted((batch) => {
        if (!moves(batch, 'call', 'expired')) return undefined;
        seen += 1;
        if (mode === 'reject') return 'reject';
        return seen === 1 ? 'conflict' : undefined;
      }),
    });
    const handle = await f.planHandle(ALICE, ['issue_refund']);
    const a = await f.held(handle);
    const b = await f.held(handle, 20_000, 'inv-43');
    f.advance(3600_000);
    expect(await f.decide(BOB, a, 'approve')).toEqual({ ok: false, reason: 'expired' });
    expect(seen).toBe(2);
    expect((await f.record(a)).status).toBe('expired');
    mode = 'reject';
    await expect(f.decide(BOB, b, 'approve')).rejects.toThrow('disk gone');
    expect((await f.record(b)).status).toBe('pending');
  });
});

// ─── Edge cases ───

describe('decision edge cases', () => {
  it('a hold past its tombstone reads as not_found', async () => {
    const f = fixture();
    const holdId = await f.held(await f.planHandle());
    expect(await f.decide(BOB, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
    f.advance((await f.record(holdId)).tombstoneUntil! - f.now());
    expect(await f.decide(BOB, holdId, 'deny')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('an approval goes through when the dedupe entry no longer points at the hold, and when the person\'s admission record is gone or has no entry for it', async () => {
    const f = fixture();
    const handle = await f.planHandle();
    const remove = async (key: string) => f.memory.commit({ expect: { [key]: (await f.memory.get(key))!.version }, put: { [key]: null } });
    const first = await f.held(handle);
    const record = await f.record(first);
    await remove(record.dedupeKey);
    await remove(admissionKeyOfPerson(record.userKey));
    expect(await f.decide(BOB, first, 'approve')).toEqual({ ok: true, status: 'executing' });
    const second = await f.held(handle, 20_000, 'inv-43');
    const admissionKey = admissionKeyOfPerson(record.userKey);
    const admission = (await f.memory.get<UserAdmission>(admissionKey))!;
    await f.memory.commit({ expect: { [admissionKey]: admission.version }, put: { [admissionKey]: { ...admission.value, holds: [] } } });
    expect(await f.decide(BOB, second, 'approve')).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    expect(f.calls).toHaveLength(2);
  });

  it('a plan hold whose caller has no tenant matches no approver', async () => {
    const tenantless = testPrincipal({ kind: 'verified', issuer: ISS, subject: 'person-a', clientId: 'x' });
    const f = fixture();
    const reply = await f.declare(tenantless, ['issue_refund'], { limits: { issue_refund: { max_calls: 25 } } });
    expect(reply.status).toBe('held');
    expect(await f.record<PlanHoldRecord>(reply.hold_id as string)).not.toHaveProperty('tenant');
    expect(await f.decide(BOB, reply.hold_id as string, 'approve')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('a plan hold whose request can\'t be sealed is denied (plan.seal_limit); a plan store without sealing keeps no request', async () => {
    const { toolDefinitions } = createBuildBackend(
      NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'], handler: () => 'x' })),
    );
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    const store = createMemoryStateStore();
    const content = testRing();
    const base = {
      mode: 'enforce' as const, store, contentKey: () => content, rulebook: rb, policyHash: policyHash(rb),
      isVisible: () => true, toolNames: new Set(NAMES),
    };
    const failing = createPlanStore({ ...base, holds: { sealRequest: () => Promise.reject(new Error('no seals')) } });
    const args = { goal: 'g', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 25 } } };
    const denied = await failing.declare({ decisionId: newDecisionId(), principal: ALICE, role: 'agent', args });
    expect(plain(textOf(denied))).toBe('Plan denied.');
    expect(failing.metrics().refusals['plan.seal_limit']).toBe(1);
    const unsealed = createPlanStore(base);
    const held = JSON.parse(textOf(await unsealed.declare({ decisionId: newDecisionId(), principal: ALICE, role: 'agent', args }))) as Json;
    expect(held.status).toBe('held');
    let requests = 0;
    for await (const entry of store.scan('hold-request/')) if (entry !== undefined) requests += 1;
    expect(requests).toBe(0);
  });
});

// ─── Review round 1: plan holds are cleaned up ───

describe('plan holds are cleaned up (review round 1)', () => {
  const sweeper = (f: ReturnType<typeof fixture>) =>
    createHoldStore({ store: f.memory, contentKey: () => f.content, principalKey: () => f.principal, requestKey: () => f.request, now: () => f.now() });
  const capped = (n: number, extra: Json = {}) => ({ limits: { issue_refund: { max_calls: n } }, ...extra });

  it('R1-1: a plan hold approved, denied, or expired by a decision or by the sweep loses its sealed request in the batch that ends it', async () => {
    // Four above-cap plans in a day: more than the default of 3 (FU-16).
    const f = fixture({ rulebook: { ...RULEBOOK, planCaps: { '*': { ...RULEBOOK.planCaps['*']!, aboveCapPerDay: 10 } } } });
    const request = (holdId: string) => f.memory.get(requestKeyOf(holdKeyOf(f.content, holdId)));
    const approved = (await f.declare(ALICE, ['issue_refund'], capped(25))).hold_id as string;
    const denied = (await f.declare(ALICE, ['issue_refund'], capped(26))).hold_id as string;
    const lateDecided = (await f.declare(ALICE, ['issue_refund'], capped(27, { expires_in_seconds: 60 }))).hold_id as string;
    const swept = (await f.declare(ALICE, ['issue_refund'], capped(28, { expires_in_seconds: 60 }))).hold_id as string;
    for (const id of [approved, denied, lateDecided, swept]) expect(await request(id)).toBeDefined();

    const t0 = f.now();
    expect(await f.decide(BOB, approved, 'approve')).toEqual({ ok: true, status: 'approved' });
    expect(await f.decide(BOB, denied, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect(await request(approved)).toBeUndefined();
    expect(await request(denied)).toBeUndefined();
    const done = await f.record<PlanHoldRecord>(approved);
    // The tombstone ends at the later of 24 h after it ended and the plan's expiry plus 24 h.
    expect(done).toMatchObject({ finishedAt: t0, tombstoneUntil: Math.max(t0, done.expiresAt) + 86_400_000 });

    f.advance(60_000);
    expect(await f.decide(BOB, lateDecided, 'approve')).toEqual({ ok: false, reason: 'expired' });
    expect(await request(lateDecided)).toBeUndefined();
    expect((await f.evidence()).filter((e) => e.phase === 'expired' && e.holdId === lateDecided)).toHaveLength(1);

    // The sweep: the pending plan hold past its expiry becomes expired, with its evidence and event.
    const report = await sweeper(f).sweep();
    expect(report).toMatchObject({ expired: 1, errors: 0 });
    const sweptRecord = await f.record<PlanHoldRecord>(swept);
    expect(sweptRecord).toMatchObject({ status: 'expired', finishedAt: f.now() });
    expect(await request(swept)).toBeUndefined();
    expect((await f.evidence()).find((e) => e.phase === 'expired' && e.holdId === swept)).toMatchObject({
      tool: 'declare_intent',
      rulesFired: ['hold.expired'],
      principalKey: principalDigest(f.principal, ALICE),
      role: 'agent',
    });
    expect((await f.events()).filter((e) => e.type === 'hold.expired' && e.holdId === swept)).toEqual([
      expect.objectContaining({ kind: 'plan', status: 'expired', approverRoles: ['finance'] }),
    ]);
    // Expired, it still counts toward the pending holds until its original end (D-18-49).
    const admission = (await f.memory.get<UserAdmission>(admissionKeyOfPerson(sweptRecord.userKey)))!.value;
    expect(admission.holds).toContain(sweptRecord.countsUntil);
    expect((await f.scan('hold-request/')).length).toBe(0);
  });

  it('R1-1: past its tombstone the sweep deletes a finished plan hold with its request and every grant; the hold ID is then unknown', async () => {
    const f = fixture();
    const both = { limits: { issue_refund: { max_calls: 25 }, export_customers: { max_calls: 25 } } };
    const approved = (await f.declare(ALICE, ['issue_refund', 'export_customers'], both)).hold_id as string;
    const deniedLate = (await f.declare(ALICE, ['issue_refund', 'export_customers'], both)).hold_id as string;
    const swept = (await f.declare(ALICE, ['issue_refund'], capped(29, { expires_in_seconds: 60 }))).hold_id as string;
    expect(await f.decide(BOB, approved, 'approve')).toEqual({ ok: true, status: 'pending' });
    expect(await f.decide(CAROL, approved, 'approve')).toEqual({ ok: true, status: 'approved' });
    expect(await f.decide(BOB, deniedLate, 'approve')).toEqual({ ok: true, status: 'pending' });
    expect(await f.decide(CAROL, deniedLate, 'deny')).toEqual({ ok: true, status: 'denied' });
    f.advance(60_000);
    const sweep = sweeper(f);
    expect((await sweep.sweep()).expired).toBe(1);
    const keyOf = (id: string) => holdKeyOf(f.content, id);
    expect(await f.memory.get(grantKeyOf(keyOf(approved), 0))).toBeDefined();
    expect(await f.memory.get(grantKeyOf(keyOf(approved), 1))).toBeDefined();
    expect(await f.memory.get(grantKeyOf(keyOf(deniedLate), 0))).toBeDefined();

    const ends = await Promise.all([approved, deniedLate, swept].map(async (id) => (await f.record<PlanHoldRecord>(id)).tombstoneUntil!));
    const last = Math.max(...ends);
    f.advance(Math.min(...ends) - 1 - f.now());
    expect((await sweep.sweep()).tombstones).toBe(0);
    // Inside the tombstone a decision is already_decided; at its end, the hold reads as unknown.
    expect(await f.decide(BOB, approved, 'deny')).toEqual({ ok: false, reason: 'already_decided' });
    f.advance(last - f.now());
    expect(await f.decide(BOB, approved, 'deny')).toEqual({ ok: false, reason: 'not_found' });
    expect((await sweep.sweep()).tombstones).toBe(3);
    for (const id of [approved, deniedLate, swept]) {
      expect(await f.memory.get(keyOf(id))).toBeUndefined();
      expect(await f.memory.get(requestKeyOf(keyOf(id)))).toBeUndefined();
    }
    expect((await f.scan('hold-grant/')).length).toBe(0);
    expect((await f.scan('hold/')).length).toBe(0);
  });

  it('R1-1: once its plan holds are final, the store holds no raw field of the caller\'s principal and no requester salt; past the tombstone not even its tenant', async () => {
    const caller = person('person-r', { clientId: 'agent-r-app', delegation: [{ subject: 'agent-r1', issuer: ISS }] });
    const f = fixture();
    f.roleMap['person-r'] = 'agent';
    const ids = [
      (await f.declare(caller, ['issue_refund'], capped(25))).hold_id as string,
      (await f.declare(caller, ['issue_refund'], capped(26))).hold_id as string,
      (await f.declare(caller, ['issue_refund'], capped(27, { expires_in_seconds: 60 }))).hold_id as string,
    ];
    const salts: string[] = [];
    for (const id of ids) {
      const record = await f.record<PlanHoldRecord>(id);
      const sealed = (await f.memory.get<string>(requestKeyOf(holdKeyOf(f.content, id))))!.value;
      const opened = JSON.parse(Buffer.from(open(f.request, sealed, sealAd('request', id, record.contentHash))).toString()) as PlanHoldRequest;
      expect(opened.principal).toEqual(caller);
      salts.push(opened.requesterSalt);
    }
    const raw = [caller.subject, caller.clientId!, 'agent-r1', ISS];
    const text = async () => JSON.stringify(await f.scan(''));
    // Pending: the principal is only inside the sealed request.
    for (const value of [...raw, ...salts]) expect(await text()).not.toContain(value);
    expect(await f.decide(BOB, ids[0]!, 'approve')).toEqual({ ok: true, status: 'approved' });
    expect(await f.decide(BOB, ids[1]!, 'deny')).toEqual({ ok: true, status: 'denied' });
    f.advance(60_000);
    expect((await sweeper(f).sweep()).expired).toBe(1);
    const final = await text();
    for (const value of [...raw, ...salts]) expect(final).not.toContain(value);
    expect((await f.scan('hold-request/')).length).toBe(0);
    // The tenant stays on the hold record (ADR-004 Hold.tenant, rule AR rule 2) until the tombstone ends.
    expect(final).toContain(TENANT);
    const ends = await Promise.all(ids.map(async (id) => (await f.record<PlanHoldRecord>(id)).tombstoneUntil!));
    f.advance(Math.max(...ends) - f.now());
    expect((await sweeper(f).sweep()).tombstones).toBe(3);
    expect(await text()).not.toContain(TENANT);
  });

  it('R1-1: the sweep skips and counts a plan hold it can\'t name (made without sealing), and leaves an unfinished one alone', async () => {
    const { toolDefinitions } = createBuildBackend(
      NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'], handler: () => 'x' })),
    );
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    let t = T0;
    const store = createMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
    const content = testRing();
    const plans = createPlanStore({
      mode: 'enforce',
      store, contentKey: () => content, rulebook: rb, policyHash: policyHash(rb), isVisible: () => true, toolNames: new Set(NAMES), now: () => t,
    });
    const args = { goal: 'g', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 25 } }, expires_in_seconds: 60 };
    const reply = JSON.parse(textOf(await plans.declare({ decisionId: newDecisionId(), principal: ALICE, role: 'agent', args }))) as Json;
    expect(reply.status).toBe('held');
    const holds = createHoldStore({ store, contentKey: () => content, requestKey: () => testRing(), now: () => t });
    expect(await holds.sweep()).toMatchObject({ expired: 0, errors: 0 });
    t += 60_000;
    expect(await holds.sweep()).toMatchObject({ expired: 0, errors: 1 });
    expect((await store.get<PlanHoldRecord>(holdKeyOf(content, reply.hold_id as string)))!.value.status).toBe('pending');
  });
});

// ─── D-18-51: the clock alarm ─────────────────────────────────────────────────

describe('D-18-51: the gate clock alarm', () => {
  /** Let the alarm's evidence write (best effort, queued after its warning) land. */
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  type ClockRecord = Extract<GateEvidenceRecord, { readonly phase: 'clock' }>;
  /** The 'clock' records in commit order (the store's version): raised before cleared. */
  const clockRecords = async (f: ReturnType<typeof fixture>): Promise<ClockRecord[]> => {
    const found: [number, ClockRecord][] = [];
    for await (const [, entry] of f.memory.scan('evidence/')) {
      const record = entry.value as EvidenceRecord;
      if (record.phase === 'clock') found.push([entry.version, record]);
    }
    return found.sort(([a], [b]) => a - b).map(([, record]) => record);
  };
  const declareArgs = { goal: 'refund a customer', tools: ['issue_refund'] };

  it('a 60 s backward step raises the alarm (one warning, one evidence record, the metric): decisions, plan-gated calls and declare_intent are refused, the hold stays pending and an expired plan stays expired; once the clock catches up it clears (one warning, one record) and the same actions work', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const f = fixture();
      const handle = await f.planHandle();
      const holdId = await f.held(handle);
      const short = await f.declare(ALICE, ['issue_refund'], { expires_in_seconds: 60 });
      expect(short.status).toBe('approved');
      f.advance(61_000);
      // The short plan expired at the gate's time; this call puts the high-water mark at T0 + 61 s.
      const expiredCall = { invoice_id: 'inv-7', amount: 5, plan_handle: short.plan_handle };
      expect(plain(textOf(await f.call(ALICE, 'issue_refund', expiredCall)))).toBe(PLAN_HINT_TEXTS.expired);
      expect(f.gate.clockMetrics()).toEqual({ alarms: 0, active: false, stepMs: 0, largestStepMs: 0, refusals: 0, sweepsPaused: 0, recordsLost: 0 });

      // The system clock steps back 60 s: the gate's time stays at the mark.
      f.advance(-60_000);
      expect(f.gate.now()).toBe(T0 + 61_000);
      expect(f.gate.clockMetrics()).toEqual({ alarms: 1, active: true, stepMs: 60_000, largestStepMs: 60_000, refusals: 0, sweepsPaused: 0, recordsLost: 0 });
      expect(warn.mock.calls).toEqual([
        [
          "MCPack: clock alarm: the system clock is 60000 ms behind the gate's time (the tolerance is 5000 ms). " +
            'Approval decisions, dead-letter actions, plan-gated calls and declare_intent are refused until it catches up; holds stay pending.',
        ],
      ]);
      await settle();
      const raised = await clockRecords(f);
      // A gate record (D-19-41; 19-05): no placeholder principal, tool, outcome or rules, as Phase 18 wrote.
      expect(raised).toEqual([
        expect.objectContaining({
          v: 0,
          ts: T0 + 61_000,
          phase: 'clock',
          policyHash: expect.stringMatching(/^sha384:/),
          clock: { event: 'raised', wall: T0 + 1_000, highWater: T0 + 61_000, stepMs: 60_000 },
        }),
      ]);
      for (const field of ['principalKey', 'role', 'tool', 'argHash', 'outcome', 'rulesFired', 'planId', 'holdId', 'facts']) {
        expect(raised[0]).not.toHaveProperty(field);
      }
      expect(raised[0]!.decisionId).toMatch(/^clk_[A-Za-z0-9_-]{22}$/);

      // Refused, temporarily: a decision (before the hold is read), plan-gated calls with and without a
      // usable plan, and declare_intent, direct and through call_tool.
      expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: false, reason: 'clock_unavailable' });
      const refusedDecision = (await f.evidence()).filter((e) => e.rulesFired.includes('approval.clock_unavailable'));
      expect(refusedDecision).toEqual([expect.objectContaining({ phase: 'approval', outcome: 'deny', holdId: null, ts: T0 + 61_000 })]);
      for (const args of [{ invoice_id: 'inv-43', amount: 5, plan_handle: handle }, expiredCall]) {
        const answer = await f.call(ALICE, 'issue_refund', args);
        expect(answer.isError).toBe(true);
        expect(textOf(answer)).toMatch(/^CLOCK_UNAVAILABLE: .* \(decision dec_[A-Za-z0-9_-]+\)$/);
        expect(plain(textOf(answer))).toBe(CLOCK_UNAVAILABLE_TEXT);
      }
      expect(plain(textOf(await f.call(ALICE, 'declare_intent', declareArgs)))).toBe(CLOCK_UNAVAILABLE_TEXT);
      expect(plain(textOf(await f.call(ALICE, 'call_tool', { name: 'declare_intent', arguments: declareArgs })))).toBe(CLOCK_UNAVAILABLE_TEXT);
      // Not refused: the check-back of the held call (it reads, and the hold reads pending), and a tool that needs no plan.
      expect(json(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toMatchObject({ status: 'held', hold_id: holdId });
      expect(textOf(await f.call(ALICE, 'note', { text: 'still here' }))).toBe('done note');
      expect((await f.record(holdId)).status).toBe('pending');
      expect(f.calls.map((c) => c.tool)).toEqual(['note']);
      expect(f.gate.clockMetrics()).toMatchObject({ alarms: 1, active: true, refusals: 5 });
      expect(warn).toHaveBeenCalledTimes(1);

      // The system clock catches up to within 5 s: the alarm clears; the gate's time is still the mark.
      f.advance(55_000);
      expect(f.gate.now()).toBe(T0 + 61_000);
      expect(f.gate.clockMetrics()).toEqual({ alarms: 1, active: false, stepMs: 5_000, largestStepMs: 60_000, refusals: 5, sweepsPaused: 0, recordsLost: 0 });
      expect(warn.mock.calls[1]).toEqual(["MCPack: clock alarm cleared: the system clock is within 5000 ms of the gate's time again."]);
      await settle();
      const records = await clockRecords(f);
      expect(records.map((e) => [e.ts, e.clock])).toEqual([
        [T0 + 61_000, { event: 'raised', wall: T0 + 1_000, highWater: T0 + 61_000, stepMs: 60_000 }],
        [T0 + 61_000, { event: 'cleared', wall: T0 + 56_000, highWater: T0 + 61_000, stepMs: 5_000 }],
      ]);
      // D-19-41 (19-05): a gate record names no caller, tool, arguments, outcome or rules; Phase 18 carried placeholders.
      for (const e of records) {
        expect(Object.keys(e).sort()).toEqual(['clock', 'decisionId', 'evidencePrev', 'evidenceSeq', 'hash', 'phase', 'policyHash', 'prev', 'seq', 'ts', 'v']);
      }

      // The same actions work again; the expired plan is still expired (nothing un-expired).
      expect(plain(textOf(await f.call(ALICE, 'issue_refund', expiredCall)))).toBe(PLAN_HINT_TEXTS.expired);
      expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
      await f.idle();
      expect(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-43', amount: 5, plan_handle: handle }))).toBe('done issue_refund');
      expect((await f.declare(ALICE, ['issue_refund'])).status).toBe('approved');
      expect(f.calls.map((c) => c.tool)).toEqual(['note', 'issue_refund', 'issue_refund']);
      expect(f.gate.clockMetrics()).toMatchObject({ alarms: 1, active: false, refusals: 5 });
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('within the 5 s tolerance (a 3 s step back) the gate time holds at the mark: nothing is refused, no warning, no record; then it moves on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const f = fixture();
      const handle = await f.planHandle();
      const holdId = await f.held(handle);
      f.advance(-3_000);
      expect(f.gate.now()).toBe(T0);
      expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
      await f.idle();
      expect(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-43', amount: 5, plan_handle: handle }))).toBe('done issue_refund');
      expect((await f.declare(ALICE, ['issue_refund'])).status).toBe('approved');
      expect(f.gate.clockMetrics()).toEqual({ alarms: 0, active: false, stepMs: 3_000, largestStepMs: 3_000, refusals: 0, sweepsPaused: 0, recordsLost: 0 });
      f.advance(3_500);
      expect(f.gate.now()).toBe(T0 + 500);
      expect(f.gate.clockMetrics()).toMatchObject({ alarms: 0, stepMs: 0, largestStepMs: 3_000 });
      await settle();
      expect(await clockRecords(f)).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('its evidence record is retried once with the next batch (D-19-18): a store that refuses the raise record leaves the warning, the metric and the refusals; the raise is written again, before the clear record', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let refuseClock = true;
      const f = fixture({
        wrap: (memory) =>
          Object.assign(
            {
              durability: memory.durability,
              sharing: memory.sharing,
              open: () => memory.open(),
              getMany: memory.getMany,
              get: <T>(key: string, opts?: { readonly fresh?: boolean }) => memory.get<T>(key, opts),
              scan: (prefix: string, opts?: { readonly limit?: number }) => memory.scan(prefix, opts),
              close: () => memory.close(),
              commit: (batch: CommitBatch, opts?: { readonly durable?: boolean }) =>
                refuseClock && Object.keys(batch.put).some((key) => key.endsWith('/clock'))
                  ? Promise.reject(new Error('the disk is full'))
                  : memory.commit(batch, opts),
            },
            { clock: memory.clock },
          ),
      });
      f.advance(-60_000);
      expect(f.gate.clockMetrics()).toMatchObject({ alarms: 1, active: true });
      expect(plain(textOf(await f.call(ALICE, 'declare_intent', declareArgs)))).toBe(CLOCK_UNAVAILABLE_TEXT);
      await settle();
      expect(await clockRecords(f)).toEqual([]);
      refuseClock = false;
      f.advance(60_000);
      expect(f.gate.clockMetrics()).toMatchObject({ alarms: 1, active: false, refusals: 1 });
      await settle();
      // D-19-18 (19-14): the refused raise rides the next batch, here the clear record's, and goes first.
      expect((await clockRecords(f)).map((e) => e.clock.event)).toEqual(['raised', 'cleared']);
      expect(f.gate.clockMetrics().recordsLost).toBe(0);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('observe(ts) more than 5 s ahead of the system clock (a record from the future, as from a copy whose clock is ahead) raises the alarm; the gate time never returns to the system clock', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const f = fixture();
      f.memory.clock.observe(T0 + 60_000);
      expect(f.gate.clockMetrics()).toMatchObject({ alarms: 1, active: true, stepMs: 60_000 });
      expect(f.gate.now()).toBe(T0 + 60_000);
      expect(plain(textOf(await f.call(ALICE, 'declare_intent', declareArgs)))).toBe(CLOCK_UNAVAILABLE_TEXT);
      f.advance(55_000);
      expect((await f.declare(ALICE, ['issue_refund'])).status).toBe('approved');
      expect(f.gate.now()).toBe(T0 + 60_000);
      expect(warn).toHaveBeenCalledTimes(2);
      await settle();
      expect((await clockRecords(f)).map((e) => e.clock)).toEqual([
        { event: 'raised', wall: T0, highWater: T0 + 60_000, stepMs: 60_000 },
        { event: 'cleared', wall: T0 + 55_000, highWater: T0 + 60_000, stepMs: 5_000 },
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

// ─── Principals from outside (draft §7; 20-07b) ─────────────────────────────────

describe('handle.approvals: an approver from outside goes through the identity check (draft §7)', () => {
  const APPROVALS_LINE = "MCPack: a caller of handle.approvals gave a principal over MCPack's identity limits; it was refused.";
  const limitLines = (warn: { mock: { calls: unknown[][] } }): unknown[] =>
    warn.mock.calls.map((call) => call[0]).filter((line) => typeof line === 'string' && line.includes('identity limits'));
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('an approver over the scope limit is answered by list, get and decide as an unusable one: nothing seen, nothing decided, nothing recorded; the handle.approvals line is printed once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture();
    const holdId = await f.held(await f.planHandle());
    const over = Object.freeze({ ...BOB, scopes: Object.freeze(Array.from({ length: 129 }, (_, i) => `scope-${i}`)) }) as Principal;
    // BOB, within the limits, sees the hold.
    expect(await f.gate.approvals.get(BOB, holdId)).toBeDefined();
    expect((await f.gate.approvals.list(BOB)).holds).toHaveLength(1);
    const recorded = (await f.evidence()).length;
    expect(await f.gate.approvals.list(over)).toEqual({ holds: [] });
    expect(await f.gate.approvals.list(over, { status: 'pending' })).toEqual({ holds: [] });
    expect(await f.gate.approvals.get(over, holdId)).toBeUndefined();
    expect(await f.decide(over, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect(await f.decide(over, holdId, 'deny')).toEqual({ ok: false, reason: 'not_found' });
    expect((await f.evidence()).length).toBe(recorded);
    expect((await f.record(holdId)).status).toBe('pending');
    expect(limitLines(warn)).toEqual([APPROVALS_LINE]);
    // The hold is still BOB's to decide.
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    expect(f.calls).toHaveLength(1);
  });

  it('an approver with a lone surrogate, or of another kind, is refused silently; an approver whose scopes change after a decision can\'t change what was recorded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture();
    const holdId = await f.held(await f.planHandle());
    for (const bad of [{ tenant: `${TENANT}\uD800` }, { kind: 'admin' }]) {
      const approver = Object.freeze({ ...BOB, ...bad }) as Principal;
      expect(await f.gate.approvals.get(approver, holdId)).toBeUndefined();
      expect(await f.decide(approver, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    }
    expect(limitLines(warn)).toEqual([]);
    const mutable = ['approvals'];
    const shallow = Object.freeze({ ...BOB, scopes: mutable }) as Principal;
    expect(await f.decide(shallow, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    mutable.push(...Array.from({ length: 200 }, (_, i) => `later-${i}`));
    await f.idle();
    expect(f.calls).toHaveLength(1);
    expect((await f.record(holdId)).status).toBe('completed');
  });

  it.each(unreadablePrincipals(BOB))(
    '20-RV-5 (#4): %s is answered by list, get and decide as an unusable approver, never thrown; nothing is decided or recorded',
    async (_label, make) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const f = fixture();
      const holdId = await f.held(await f.planHandle());
      const recorded = (await f.evidence()).length;
      expect(await f.gate.approvals.list(make() as Principal)).toEqual({ holds: [] });
      expect(await f.gate.approvals.get(make() as Principal, holdId)).toBeUndefined();
      expect(await f.decide(make() as Principal, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
      expect((await f.evidence()).length).toBe(recorded);
      expect((await f.record(holdId)).status).toBe('pending');
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('20-RV-2 (m8): a plain, unfrozen approver within every limit is answered as its checked copy by list, get and decide; changing it afterwards changes nothing; over a limit, it is still refused', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture();
    const holdId = await f.held(await f.planHandle());
    const over = { ...BOB, scopes: Array.from({ length: 129 }, (_, i) => `scope-${i}`) } as Principal;
    expect(await f.gate.approvals.list(over)).toEqual({ holds: [] });
    expect(await f.decide(over, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    const plain = { ...BOB, scopes: ['approvals'] } as { -readonly [K in keyof Principal]: Principal[K] };
    expect(Object.isFrozen(plain)).toBe(false);
    expect((await f.gate.approvals.list(plain)).holds.map((hold) => hold.holdId)).toEqual([holdId]);
    expect((await f.gate.approvals.get(plain, holdId))?.holdId).toBe(holdId);
    expect(await f.decide(plain, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    plain.subject = 'person-x';
    (plain.scopes as string[]).push(...Array.from({ length: 200 }, (_, i) => `later-${i}`));
    await f.idle();
    expect(f.calls).toHaveLength(1);
    expect((await f.record(holdId)).status).toBe('completed');
  });
});

// ─── 21A-08b: D9 and the generation fence at every approver committer (draft 2.7's table, last column) ───

/** The conflicts a commit the journal can't take answers, as a test store throws or returns them. */
const JOURNAL_CAUSES = [
  'evidence_unavailable:buffer',
  'evidence_unavailable:disk',
  'evidence_unavailable:failed',
  'journal_failed',
  'durable_timeout',
  'superseded',
] as const;

/** A store that answers `cause` to every batch `isFencedBatch` fences (an approver's decision, a run's reservation). */
const armed = { on: false };
afterEach(() => {
  armed.on = false;
});
const failing = (cause: (typeof JOURNAL_CAUSES)[number], when: (batch: CommitBatch) => boolean = isFencedBatch) => (memory: MemoryStateStore): StateStore =>
  ({
    durability: memory.durability,
    sharing: memory.sharing,
    clock: memory.clock,
    open: () => memory.open(),
    get: (k: string, o?: { readonly fresh?: boolean }) => memory.get(k, o),
    getMany: memory.getMany.bind(memory),
    scan: (p: string, o?: { readonly limit?: number }) => memory.scan(p, o),
    close: () => memory.close(),
    async commit(batch: CommitBatch, o?: { readonly durable?: boolean }) {
      if (!armed.on || !when(batch)) return memory.commit(batch, o);
      if (cause === 'journal_failed') throw new JournalFailedError({ op: 'append', code: 'EIO' } as never);
      return { ok: false, conflict: cause };
    },
  }) as unknown as StateStore;

const UNAVAILABLE_DECISION = { ok: false, reason: 'journal_unavailable' } as const;

describe('an approver decision the journal can not take answers journal_unavailable (21A-08b)', () => {
  it.each(JOURNAL_CAUSES)('%s: an approval (the run\'s reservation) answers journal_unavailable; nothing runs; the hold stays pending; the API answers 503 with its fixed body', async (cause) => {
    const f = fixture({ wrap: failing(cause) });
    const holdId = await f.held(await f.planHandle());
    const before = await f.record(holdId);
    armed.on = true;
    expect(await f.decide(BOB, holdId, 'approve')).toEqual(UNAVAILABLE_DECISION);
    const statementDigest = before.statementDigest;
    const answer = await runRoute(f.gate.approvals, BOB, { name: 'decision', holdId }, { decision: 'approve', statementDigest });
    expect(answer).toBe(ANSWERS.journalUnavailable);
    expect([answer.status, answer.body]).toEqual([503, '{"error":"journal_unavailable"}']);
    await f.idle();
    expect(f.calls).toHaveLength(0);
    expect(await f.record(holdId)).toEqual(before);
  });

  it.each(JOURNAL_CAUSES)('%s: a denial of a call hold answers journal_unavailable; the hold is pending and its sealed request is kept', async (cause) => {
    const f = fixture({ wrap: failing(cause) });
    const holdId = await f.held(await f.planHandle());
    const before = await f.record(holdId);
    const request = requestKeyOf(holdKeyOf(f.content, holdId));
    armed.on = true;
    expect(await f.decide(BOB, holdId, 'deny')).toEqual(UNAVAILABLE_DECISION);
    const answer = await runRoute(f.gate.approvals, BOB, { name: 'decision', holdId }, { decision: 'deny', statementDigest: before.statementDigest });
    expect([answer.status, answer.body]).toEqual([503, '{"error":"journal_unavailable"}']);
    expect(await f.record(holdId)).toEqual(before);
    expect(await f.memory.get(request)).toBeDefined();
  });

  it.each(JOURNAL_CAUSES)('%s: a denial of a plan hold answers journal_unavailable; the hold and its plan are unchanged', async (cause) => {
    const f = fixture({ wrap: failing(cause) });
    const reply = await f.declare(ALICE, ['issue_refund', 'export_customers'], { limits: { issue_refund: { max_calls: 25 }, export_customers: { max_calls: 25 } } });
    const holdId = reply.hold_id as string;
    const before = await f.record<PlanHoldRecord>(holdId);
    const plans = await f.scan<PlanRecord>('plan/');
    armed.on = true;
    expect(await f.decide(BOB, holdId, 'deny')).toEqual(UNAVAILABLE_DECISION);
    expect(await f.record<PlanHoldRecord>(holdId)).toEqual(before);
    expect(await f.scan<PlanRecord>('plan/')).toEqual(plans);
  });

  it('a decision a superseded copy refuses for its own reasons still writes its refusal record (a refusal that only writes evidence is not fenced)', async () => {
    const f = fixture({ wrap: failing('superseded') });
    const holdId = await f.held(await f.planHandle());
    armed.on = true;
    expect(await f.decide(CAROL, holdId, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect((await f.evidence()).filter((e) => e.phase === 'approval').map((e) => e.rulesFired)).toEqual([['approval.role']]);
  });

  it('a start batch that lands late leaves an executing hold with nothing running; the answer was journal_unavailable', async () => {
    const queued: CommitBatch[] = [];
    let memory!: MemoryStateStore;
    const f = fixture({
      wrap: (m) => {
        memory = m;
        const real = failing('durable_timeout', (b) => Object.keys(b.put).some((k) => k.startsWith('hold-grant/')))(m);
        return { ...real, get: real.get.bind(real), scan: real.scan.bind(real), commit: async (b: CommitBatch, o?: never) => (queued.push(b), real.commit(b, o)) } as unknown as StateStore;
      },
    });
    const holdId = await f.held(await f.planHandle());
    armed.on = true;
    expect(await f.decide(BOB, holdId, 'approve')).toEqual(UNAVAILABLE_DECISION);
    const start = queued.find((b) => Object.keys(b.put).some((k) => k.startsWith('hold-grant/')))!;
    expect(await memory.commit(start)).toMatchObject({ ok: true });
    await f.idle();
    expect(f.calls).toHaveLength(0);
    expect((await f.record(holdId)).status).toBe('executing');
  });

  it('a late-landed call hold is approved and runs once; a retry after that makes a fresh hold (the documented limit)', async () => {
    const landed: CommitBatch[] = [];
    let memory!: MemoryStateStore;
    let timeout = false;
    const f = fixture({
      wrap: (m) => {
        memory = m;
        return {
          durability: m.durability, sharing: m.sharing, clock: m.clock, open: () => m.open(), get: m.get.bind(m), getMany: m.getMany.bind(m), scan: m.scan.bind(m), close: () => m.close(),
          commit: async (b: CommitBatch, o?: never) => {
            if (timeout && Object.keys(b.put).some((k) => k.startsWith('hold/'))) {
              landed.push(b);
              return { ok: false, conflict: 'durable_timeout' };
            }
            return m.commit(b, o);
          },
        } as unknown as StateStore;
      },
    });
    const handle = await f.planHandle();
    timeout = true;
    const args = { invoice_id: 'inv-42', amount: 20_000, plan_handle: handle };
    const first = await f.call(ALICE, 'issue_refund', args);
    expect(first.isError).toBe(true);
    expect(plain(textOf(first))).toMatch(/^UNAVAILABLE: /);
    timeout = false;
    expect(await memory.commit(landed[0]!)).toMatchObject({ ok: true });
    const [[, hold]] = await f.scan<CallHoldRecord>('hold/');
    expect(hold.status).toBe('pending');
    const holdId = (await f.events()).find((e) => e.type === 'hold.created')!.holdId;
    expect(await f.decide(BOB, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    expect(f.calls).toHaveLength(1);
    // The dedupe entry is gone with the approval: a retry makes a fresh hold, not a second run.
    const retried = json(await f.call(ALICE, 'issue_refund', args));
    expect(retried.status).toBe('held');
    expect(retried.hold_id).not.toBe(holdId);
    expect(f.calls).toHaveLength(1);
  });

  it('the gate counts an UNAVAILABLE call as denied, not held', async () => {
    const f = fixture({ wrap: failing('durable_timeout', (b) => Object.keys(b.put).some((k) => k.startsWith('hold/'))) });
    const handle = await f.planHandle();
    armed.on = true;
    const answer = await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-42', amount: 20_000, plan_handle: handle });
    expect(plain(textOf(answer))).toMatch(/^UNAVAILABLE: /);
    expect(f.gate.decisionMetrics()).toMatchObject({ held: 0, denied: 1 });
  });
});

// ─── Alternates only under the rule's own role (21A-16a; contracts draft 4, N6) ───

describe('alsoApprovedBy applies only to a hold of the rule\'s own role (21A-16a)', () => {
  /** An engine that holds `issue_refund` for `state.role`, with `risk.a`, while `state.on`. */
  const holdingEngine = () => {
    const state = { on: true, role: 'lead' };
    const engine: RiskEngine = {
      name: 'role-engine',
      version: '1',
      evaluateCall(ctx) {
        const base = { decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'role-engine', version: '1' }, scores: {} };
        return state.on
          ? ({ ...base, outcome: 'hold', rulesFired: [{ id: 'risk.a' }], hold: { reason: 'test', approverRole: state.role } } as Decision)
          : ({ ...base, outcome: 'allow', rulesFired: [] } as Decision);
      },
    };
    return { engine, state };
  };
  /** Rewrite a stored hold as a pre-21A (`v: 1`) record with `fields`. */
  const asV1 = async (f: ReturnType<typeof fixture>, holdId: string, fields: Partial<CallHoldRecord>): Promise<void> => {
    const key = holdKeyOf(f.content, holdId);
    const found = (await f.memory.get<CallHoldRecord>(key))!;
    const { holdRulesDigest: _digest, ...rest } = found.value;
    const done = await f.memory.commit({ expect: { [key]: found.version }, put: { [key]: { ...rest, v: 1, holdRules: ['hold.threshold'], ...fields } } });
    expect(done.ok).toBe(true);
  };

  it('an engine-chosen role approves alone: the controller may not approve a hold for lead, the lead may; the rule\'s own role keeps its alternate', async () => {
    const { engine, state } = holdingEngine();
    const f = fixture({ riskEngine: engine });
    // The rule holds this refund for finance (alternate controller) and the engine for lead: two roles, refused.
    const handle = await f.planHandle();
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-42', amount: 20_000, plan_handle: handle })))).toBe(GENERIC_REFUSAL_TEXT);
    // Under threshold the rule allows; the engine alone holds, naming lead: its alternates are none.
    const chosen = await f.held(handle, 5_000, 'inv-43');
    expect(await f.record(chosen)).toMatchObject({ v: 2, approverRole: 'lead', alsoApprovedBy: [] });
    expect(await f.decide(DAVE, chosen, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect(await f.gate.approvals.get(DAVE, chosen)).toBeUndefined();
    expect(await f.gate.approvals.get(CAROL, chosen)).toBeDefined();
    expect(await f.decide(CAROL, chosen, 'approve')).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    expect(f.calls.map((c) => c.args.amount)).toEqual([5_000]);
    // Both for the rule's own role: the controller may approve it, as before.
    state.role = 'finance';
    const own = await f.held(handle, 20_000, 'inv-44');
    expect(await f.record(own)).toMatchObject({ v: 2, approverRole: 'finance', alsoApprovedBy: ['controller'] });
    expect(await f.decide(DAVE, own, 'approve')).toEqual({ ok: true, status: 'executing' });
    await f.idle();
    expect(f.calls.map((c) => c.args.amount)).toEqual([5_000, 20_000]);
  });

  it('a hold for different roles from the rule and the engine is refused hold.approvers_incompatible and records both sources\' IDs', async () => {
    const { engine } = holdingEngine();
    const f = fixture({ riskEngine: engine });
    const handle = await f.planHandle();
    const reply = await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-42', amount: 20_000, plan_handle: handle });
    expect(plain(textOf(reply))).toBe(GENERIC_REFUSAL_TEXT);
    const [denied] = (await f.evidence()).filter((e) => e.phase === 'denied');
    expect(denied!.rulesFired).toEqual(['hold.approvers_incompatible', 'hold.threshold', 'risk.a']);
    expect((await f.scan('hold/')).filter(([, v]) => (v as { kind: string }).kind === 'call')).toHaveLength(0);
  });

  it('a v: 1 hold grants its rule\'s alternates only under the rule\'s own role: a hold for another role refuses the alternate; the rule\'s own role accepts it', async () => {
    const f = fixture();
    const handle = await f.planHandle();
    const other = await f.held(handle, 20_000, 'inv-50');
    await asV1(f, other, { approverRole: 'lead', alsoApprovedBy: ['controller'] });
    expect(await f.decide(DAVE, other, 'approve')).toEqual({ ok: false, reason: 'not_found' });
    expect(await f.gate.approvals.get(DAVE, other)).toBeUndefined();
    const own = await f.held(handle, 20_000, 'inv-51');
    await asV1(f, own, {});
    expect(await f.gate.approvals.get(DAVE, own)).toBeDefined();
    expect((await f.gate.approvals.list(DAVE, { status: 'pending' })).holds).toHaveLength(1);
  });

  it('a v: 1 executing or uncertain hold for another role is not shown to an alternate approver', async () => {
    const f = fixture();
    const handle = await f.planHandle();
    for (const status of ['executing', 'uncertain'] as const) {
      const holdId = await f.held(handle, 20_000, status === 'executing' ? 'inv-60' : 'inv-61');
      const execution = { id: 'exe_x', attempt: 1, startedAt: f.now(), reservedAt: f.now(), deadline: f.now() + 60_000, outcome: status === 'executing' ? 'running' : 'uncertain', opKey: 'op/x' };
      await asV1(f, holdId, { status, approverRole: 'lead', alsoApprovedBy: ['controller'], executions: [execution as never] });
      expect(await f.gate.approvals.get(DAVE, holdId)).toBeUndefined();
      expect(await f.gate.approvals.get(CAROL, holdId)).toBeDefined();
    }
  });
});
