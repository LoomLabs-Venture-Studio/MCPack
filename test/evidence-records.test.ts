/**
 * Evidence records (19-05): the union of 19-FORMAT-DRAFT §3 as signed off,
 * `role` on every caller record (board Q6a), every pseudonym under the
 * principal key (Q6b), gate records with no caller fields (D-19-41), a record
 * for every decision (Q2 (a)), the upstream on wrap and proxy records
 * (D-19-39), and the caller-field caps (T-S2).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createBuildBackend, createWrapBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { keyedDigest } from '../src/crypto/digest.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import { createGate } from '../src/gate.js';
import type { GateOptions } from '../src/gate.js';
import { fittingArgHash, holdKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import type { StaticPrincipalConfig } from '../src/identity/config.js';
import { ephemeralKeyRing, keyCheckValue } from '../src/keys/provider.js';
import type { LoadedKey, LoadedKeyRing } from '../src/keys/provider.js';
import { approverKeyOf } from '../src/approvals/rule-ar.js';
import { principalDigest } from '../src/plans/plan-store.js';
import { GENERIC_REFUSAL_TEXT, PLAN_HINT_TEXTS, PLAN_REQUIRED_TEXT } from '../src/pipeline/refusals.js';
import { createProxyBackend, readUpstreams } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { assemble, PROXY_CONFIG_KEYS, servingSurface, startAssembled, WRAP_CONFIG_KEYS } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import {
  buildCallerEvidence,
  buildClockEvidence,
  buildGateEvidence,
  carryEvidenceShape,
  commitDenied,
  committedBytesOf,
  evidenceKey,
  fitRecord,
  mapEvidence,
  recordBytesOf,
  toolRefOf,
  UNCHAINED,
  withRecords,
  withUpstreamEvidence,
} from '../src/state/records.js';
import type { CallerEvidenceInput, GateEvidenceInput } from '../src/state/records.js';
import type { CallerEvidenceRecord, CommitBatch, EvidenceRecord, KeyedDigest, StateStore } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import { createHttpEdge } from '../src/transport/http-edge.js';
import { MCPackStdioTransport } from '../src/transport/stdio.js';
import type { MCPackConfig } from '../src/types.js';
import { testPrincipal } from './support/gate-harness.js';
import { padded, paddedTo, shapedStore, worstName, worstRecord, worstText } from './support/record-limits.js';
import { seeded } from '../src/conformance/seeded.js';
import { decidingFirst, judgeCallerMeta } from '../src/pipeline/stages.js';
import { metaEvidenceOf } from '../src/meta/evidence.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import { DECISION_ID, decisionIdOf, scanRefusal } from './support/ingress-answers.js';
import { createStdioPair } from './support/line-transport.js';

type Json = Record<string, unknown>;
const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;
const json = (result: CallToolResult): Json => JSON.parse(textOf(result)) as Json;
const plain = (text: string): string => text.replace(/ \(decision dec_[A-Za-z0-9_-]+\)$/, '');

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** A key ring with the key ID given, so a keyed digest shows which purpose keyed it. */
function ring(id: string): LoadedKeyRing {
  const key = new Uint8Array(randomBytes(32));
  const active: LoadedKey = Object.freeze({ id, key, checkValue: keyCheckValue(key) });
  return Object.freeze({ active, retired: Object.freeze([]), byId: (k: string) => (k === id ? active : undefined) });
}

const ISS = 'https://issuer.test.invalid';
const TENANT = 'corp/t1';
const person = (subject: string): Principal =>
  testPrincipal({ kind: 'verified', issuer: ISS, subject, clientId: `${subject}-app`, tenant: TENANT });
/** ALICE asks (agent); BOB approves (finance); IVY is an intern; OLIVER works dead letters (ops); NOBODY has no role. */
const ALICE = person('person-a');
const BOB = person('person-b');
const IVY = person('person-i');
const OLIVER = person('person-o');
const NOBODY = person('person-n');
const ROLE_OF: Readonly<Record<string, string>> = { 'person-a': 'agent', 'person-b': 'finance', 'person-i': 'intern', 'person-o': 'ops' };

const SCHEMAS: Record<string, StrictSchema> = {
  issue_refund: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, amount: { type: 'integer' }, note: { type: 'string' } },
    required: ['invoice_id', 'amount'],
  },
  send_email: { type: 'object', properties: { to: { type: 'array', items: { type: 'string' } } }, required: ['to'] },
  note: { type: 'object', properties: { text: { type: 'string' } } },
  audit_log: { type: 'object', properties: {} },
};
const NAMES = Object.keys(SCHEMAS);

/** Every stage can refuse: 4 (intern), 5 (arguments), 6 (plans), 7 (`denyIf`), 9 (the rolling cap on `note`). */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    issue_refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: { approvalThreshold: 10_000, approverRole: 'finance' },
      forbiddenFor: ['intern'],
      denyIf: [{ id: 'refund.too_large', arg: '/amount', op: 'gt', value: 1_000_000 }],
      sideEffects: 'once',
      deadLetter: { role: 'ops' },
      handlerTimeoutMs: 50,
    },
    send_email: { needsPlan: false, effect: 'notify', target: { arg: '/to', each: true, canonicalise: [], pattern: '^[a-z0-9.]+@[a-z.]+$' } },
    note: { needsPlan: false },
    audit_log: { needsPlan: false },
  },
  planApproverRole: 'finance',
  planCaps: { '*': { tools: { issue_refund: { calls: 20, measure: 5_000_000 } }, maxExpiresInSeconds: 86_400 } },
  rollingCaps: [{ id: 'notes-day', tools: ['note'], windowSeconds: 86_400, calls: 2 }],
};
const ROLES = {
  agent: { tools: ['issue_refund', 'send_email', 'note'] },
  intern: { tools: ['issue_refund'] },
  finance: { tools: ['note', 'audit_log'] },
  ops: { tools: ['note'] },
};
const T0 = Date.UTC(2026, 11, 9, 9);

interface FixtureInput {
  readonly wrap?: (store: StateStore) => StateStore;
  readonly roleOf?: GateOptions['roleOf'];
}

/** A gate with the rulebook above, its content key `c1`, principal key `p1` and request key `r1`. */
function fixture(input: FixtureInput = {}) {
  const calls: { tool: string; args: Json }[] = [];
  const hanging = new Set<string>();
  const tools: BuildToolDefinition[] = NAMES.map((name) => ({
    name,
    inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
    handler: async (args: Record<string, unknown>) => {
      calls.push({ tool: name, args });
      if (hanging.has(name)) await new Promise(() => undefined);
      return `done ${name}`;
    },
  }));
  const { backend, toolDefinitions } = createBuildBackend(tools);
  const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  cleanups.push(() => engine.destroy());
  let t = T0;
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const content = ring('c1');
  const principal = ring('p1');
  const request = ring('r1');
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: input.roleOf ?? ((p) => ROLE_OF[p.subject]),
    backend,
    toolNames: new Set(NAMES),
    serverInfo: { name: 'evidence-test', version: '0.0.0' },
    schemas: new Map(Object.entries(SCHEMAS)),
    rulebook: rb,
    policyHash: policyHash(rb),
    store: input.wrap === undefined ? memory : input.wrap(memory),
    contentKey: () => content,
    principalKey: () => principal,
    requestKey: () => request,
    holdSweepMs: 0,
  });
  cleanups.push(() => gate.destroy());
  const signal = new AbortController().signal;
  const f = {
    gate,
    memory,
    content,
    principal,
    calls,
    hanging,
    policy: policyHash(rb),
    advance: (ms: number) => void (t += ms),
    call: (who: Principal, tool: string, args: Json = {}) => gate.callTool(who, tool, args, signal),
    async planHandle(who: Principal = ALICE): Promise<string> {
      const reply = json(await f.call(who, 'declare_intent', { goal: 'refund a customer', tools: ['issue_refund'] }));
      expect(reply.status).toBe('approved');
      return reply.plan_handle as string;
    },
    async held(handle: string, amount = 20_000): Promise<string> {
      const reply = json(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-42', amount, plan_handle: handle }));
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    async hold(holdId: string): Promise<CallHoldRecord> {
      return (await memory.get<CallHoldRecord>(holdKeyOf(content, holdId)))!.value;
    },
    async all(): Promise<EvidenceRecord[]> {
      const out: [number, EvidenceRecord][] = [];
      for await (const [, entry] of memory.scan('evidence/')) out.push([entry.version, entry.value as EvidenceRecord]);
      return out.sort(([a], [b]) => a - b).map(([, record]) => record);
    },
    async callers(): Promise<CallerEvidenceRecord[]> {
      return (await f.all()).filter((e): e is CallerEvidenceRecord => 'principalKey' in e);
    },
  };
  return f;
}
type Fixture = ReturnType<typeof fixture>;

const CALLER_FIELDS = ['principalKey', 'role', 'tool', 'toolBytes', 'argHash', 'args', 'outcome', 'rulesFired', 'planId', 'holdId', 'facts'];

/** The union's invariants, for every record a test wrote (EVD-1). */
function checkShape(records: readonly EvidenceRecord[], f: Pick<Fixture, 'content' | 'principal'>): void {
  for (const record of records) {
    if (!('principalKey' in record)) {
      for (const field of CALLER_FIELDS) expect(record).not.toHaveProperty(field);
      continue;
    }
    expect(record.principalKey).toMatch(new RegExp(`^hmac-sha384:${f.principal.active.id}:[0-9a-f]{96}$`));
    expect(record).toHaveProperty('role');
    if (record.toolBytes !== undefined) expect(record.tool).toMatch(new RegExp(`^hmac-sha384:${f.content.active.id}:[0-9a-f]{96}$`));
    if (record.tool === null) expect(record.phase).toBe('denied');
    if (typeof record.tool === 'string' && record.toolBytes === undefined) {
      expect(Buffer.byteLength(record.tool)).toBeLessThanOrEqual(PERSISTED_LIMITS.toolNameBytes);
    }
  }
}

// ─── EVD-1: the union ─────────────────────────────────────────────────────────

describe('EVD-1: caller records and gate records (19-FORMAT-DRAFT §3; D-19-41)', () => {
  it('EVD-1: a gate record carries no caller fields; a caller record must; toolBytes only with a hashed tool; tool: null only on denied', async () => {
    const clock = buildClockEvidence({ clock: { event: 'raised', wall: 1, highWater: 61_001, stepMs: 61_000 }, policyHash: UNCHAINED });
    expect(Object.keys(clock).sort()).toEqual(['clock', 'decisionId', 'evidencePrev', 'evidenceSeq', 'hash', 'phase', 'policyHash', 'prev', 'seq', 'ts', 'v']);
    expect(clock).toMatchObject({ v: 0, ts: 61_001, phase: 'clock', policyHash: UNCHAINED, seq: 0, prev: UNCHAINED });
    expect(clock.decisionId).toMatch(/^clk_[A-Za-z0-9_-]{22}$/);
    expect(Object.isFrozen(clock)).toBe(true);
    const gap = buildGateEvidence({ ts: 1, phase: 'gap', decisionId: 'gap_1', policyHash: UNCHAINED, cause: 'torn_tail', lastGoodSeq: 3 });
    const checkpoint = buildGateEvidence({
      ts: 1, phase: 'checkpoint', decisionId: 'cp_1', policyHash: UNCHAINED, reason: 'first', nextHash: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
    });
    const alarm = buildGateEvidence({ ts: 1, phase: 'alarm_gap', decisionId: 'gap_2', policyHash: UNCHAINED, unverifiable: { fromSeq: 1, throughSeq: 9 } });
    for (const record of [clock, gap, checkpoint, alarm]) for (const field of CALLER_FIELDS) expect(record).not.toHaveProperty(field);

    // The type refuses the mixed shapes (checked by typecheck:test).
    const base = { ts: 1, decisionId: 'dec_x', policyHash: UNCHAINED, principalKey: `hmac-sha384:p1:${'a'.repeat(96)}` as KeyedDigest, role: null, argHash: null, outcome: 'deny', rulesFired: [], planId: null, holdId: null, facts: null } as const;
    // @ts-expect-error a tool-less record is a refusal before parsing: 'denied' only
    const notDenied: CallerEvidenceInput = { ...base, phase: 'authorized', tool: null };
    // @ts-expect-error toolBytes names a hashed tool, never a plain name
    const plainBytes: CallerEvidenceInput = { ...base, phase: 'denied', tool: 'refund', toolBytes: 6 };
    // @ts-expect-error a caller record has its caller
    const callerless: CallerEvidenceInput = { ts: 1, phase: 'denied', decisionId: 'dec_x', policyHash: UNCHAINED, tool: 'x', argHash: null, outcome: 'deny', rulesFired: [], planId: null, holdId: null, facts: null };
    // @ts-expect-error a gate record has no caller
    const withCaller: GateEvidenceInput = { ts: 1, phase: 'gap', decisionId: 'gap_1', policyHash: UNCHAINED, cause: 'torn_tail', principalKey: base.principalKey };
    void [notDenied, plainBytes, callerless, withCaller];

    // A hashed name: the content key's digest and the byte length; a plain name: the name.
    const content = ring('c1');
    expect(toolRefOf(content, 'issue_refund')).toEqual({ tool: 'issue_refund' });
    const unknown = toolRefOf(content, 'issue_refund', false);
    expect(unknown).toEqual({ tool: keyedDigest(content, 'mcpack-tool-name-v1', Buffer.from('issue_refund')), toolBytes: 12 });
    expect(toolRefOf(content, 'é'.repeat(65))).toMatchObject({ toolBytes: 130 });
    expect(toolRefOf(content, 'a'.repeat(128))).toEqual({ tool: 'a'.repeat(128) });
    // The builder never writes an over-long name in clear.
    expect(() => buildCallerEvidence({ ...base, phase: 'denied', tool: 'a'.repeat(129) })).toThrow(/more than 128 bytes in clear/);
    expect(buildCallerEvidence({ ...base, phase: 'denied', ...toolRefOf(content, 'a'.repeat(129)) })).toMatchObject({ toolBytes: 129 });

    // Through the gate: every record of a run of decisions keeps the invariants.
    const f = fixture();
    await f.call(ALICE, 'note', { text: 'hi' });
    await f.call(ALICE, 'no_such_tool', {});
    await f.gate.scanRefused(ALICE, 'duplicate_key');
    const handle = await f.planHandle();
    await f.held(handle);
    f.advance(-60_000);
    f.gate.now();
    await new Promise((resolve) => setImmediate(resolve));
    const records = await f.all();
    expect(records.map((e) => e.phase).sort()).toEqual(['authorized', 'clock', 'completed', 'denied', 'denied', 'held', 'plan']);
    checkShape(records, f);
    expect(records.find((e) => e.phase === 'clock')).toMatchObject({ clock: { event: 'raised', stepMs: 60_000 } });
  });
});

// ─── EVD-2: role ──────────────────────────────────────────────────────────────

describe('EVD-2: role on every caller record (board Q6a)', () => {
  it('EVD-2: every caller record carries the role decided; approval, run and dead-letter records carry the caller\'s stored role, not the approver\'s or operator\'s', async () => {
    const f = fixture();
    f.hanging.add('issue_refund');
    const handle = await f.planHandle();
    const holdId = await f.held(handle);
    await f.call(ALICE, 'note', { text: 'a' });
    await f.call(NOBODY, 'note', { text: 'b' });
    const statementDigest = (await f.hold(holdId)).statementDigest;
    expect(await f.gate.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest })).toEqual({ ok: true, status: 'executing' });
    await f.gate.runsIdle();
    const hold = await f.hold(holdId);
    expect(hold).toMatchObject({ status: 'uncertain', callerRole: 'agent' });
    const settled = await f.gate.approvals.act(OLIVER, holdId, {
      action: 'settle_done', executionId: hold.executions.at(-1)!.id, statementDigest: hold.statementDigest, resultRef: 'txn-1',
    });
    expect(settled).toMatchObject({ ok: true });

    const records = await f.callers();
    checkShape(records, f);
    const byPhase = (phase: string) => records.filter((e) => e.phase === phase);
    // ALICE's own decisions.
    for (const phase of ['plan', 'held', 'authorized', 'uncertain', 'completed']) {
      expect(byPhase(phase).length, phase).toBeGreaterThan(0);
      for (const e of byPhase(phase)) {
        if (e.principalKey === principalDigest(f.principal, ALICE)) expect(e.role, phase).toBe('agent');
      }
    }
    // BOB approved and OLIVER settled, but the records name the hold's caller and role; theirs are in `approval`.
    const [approval] = byPhase('approval');
    expect(approval).toMatchObject({ role: 'agent', principalKey: principalDigest(f.principal, ALICE), approval: { approverRole: 'finance' } });
    const [deadLetter] = byPhase('dead_letter');
    expect(deadLetter).toMatchObject({ role: 'agent', principalKey: principalDigest(f.principal, ALICE), approval: { approverRole: 'ops', decision: 'settle_done' } });
    const run = byPhase('authorized').find((e) => e.holdId === holdId)!;
    expect(run).toMatchObject({ role: 'agent', approval: { approverRole: 'finance' } });
    // A caller with no role: null.
    const nobody = records.find((e) => e.principalKey === principalDigest(f.principal, NOBODY))!;
    expect(nobody).toMatchObject({ phase: 'denied', role: null, rulesFired: ['role.not_visible'] });
    // Every caller record has the field; at most 64 bytes.
    for (const e of records) expect(e.role === null || Buffer.byteLength(e.role) <= PERSISTED_LIMITS.roleBytes).toBe(true);
  });
});

// ─── EVD-3: the principal key ─────────────────────────────────────────────────

describe('EVD-3: every pseudonym under the principal key (board Q6b; 19-FORMAT-DRAFT §4)', () => {
  it('EVD-3: principalKey and approverKey are tagged with the principal key\'s ID, never the content key\'s', async () => {
    const f = fixture();
    const holdId = await f.held(await f.planHandle());
    const statementDigest = (await f.hold(holdId)).statementDigest;
    await f.gate.approvals.decide(BOB, holdId, { decision: 'deny', statementDigest });
    const records = await f.callers();
    expect(records.length).toBeGreaterThan(2);
    for (const e of records) {
      expect(e.principalKey.startsWith('hmac-sha384:p1:')).toBe(true);
      if (e.approval !== undefined) expect(e.approval.approverKey.startsWith('hmac-sha384:p1:')).toBe(true);
    }
    const approval = records.find((e) => e.phase === 'approval')!;
    expect(approval.approval!.approverKey).toBe(approverKeyOf(f.principal, BOB));
    expect(approval.approval!.approverKey).not.toBe(approverKeyOf(f.content, BOB));
    // The hold stores the same pseudonym (a principal-key switch recomputes stored caller keys, 19-15); the person key stays a content-key digest.
    const hold = await f.hold(holdId);
    expect(hold.principalKey).toBe(principalDigest(f.principal, ALICE));
    expect(hold.userKey.startsWith('hmac-sha384:c1:')).toBe(true);
    expect(hold.decided!.approverKey).toBe(approverKeyOf(f.principal, BOB));
    // Without deployment keys each purpose gets its own random ring, named 'ephemeral'.
    const ephemeral = ephemeralKeyRing();
    expect(ephemeral.byId('ephemeral')).toBe(ephemeral.active);
    expect(ephemeral.byId('p1')).toBeUndefined();
    expect(ephemeralKeyRing().active.checkValue).not.toBe(ephemeral.active.checkValue);
  });
});

// ─── EVD-4: a record for every refusal ────────────────────────────────────────

describe('EVD-4: every refusal writes exactly one denied record before it is answered (board Q2 (a))', () => {
  it('EVD-4: stages 1 to 7, 9 and the role denial each write one denied record with the stage\'s rule IDs; the wire text is unchanged', async () => {
    const f = fixture();
    const handle = await f.planHandle();
    const refund = (amount: number, extra: Json = {}) => ({ invoice_id: 'inv-42', amount, plan_handle: handle, ...extra });
    const cases: { readonly who: Principal; readonly tool: string; readonly args: Json; readonly rules: readonly string[]; readonly text: string; readonly known?: boolean }[] = [
      // Role: a tool outside the role, and a name outside the snapshot.
      { who: ALICE, tool: 'audit_log', args: {}, rules: ['role.not_visible'], text: 'Unknown tool: audit_log' },
      { who: ALICE, tool: 'no_such_tool', args: {}, rules: ['tool.unknown'], text: 'Unknown tool: no_such_tool', known: false },
      // 3: the check-back of an unknown hold.
      { who: ALICE, tool: 'issue_refund', args: { hold_id: 'hold_unknown' }, rules: ['hold.check_back'], text: GENERIC_REFUSAL_TEXT },
      // 4: a hard rule.
      { who: IVY, tool: 'issue_refund', args: refund(5), rules: ['rules.forbidden'], text: GENERIC_REFUSAL_TEXT },
      // 5: the arguments.
      { who: ALICE, tool: 'issue_refund', args: refund(5, { extra: 1 }), rules: ['args.unknown_key'], text: GENERIC_REFUSAL_TEXT },
      // 6: plans.
      { who: ALICE, tool: 'issue_refund', args: { invoice_id: 'inv-42', amount: 5 }, rules: ['plan.required'], text: PLAN_REQUIRED_TEXT },
      { who: ALICE, tool: 'issue_refund', args: refund(5, { plan_handle: 'pln_nope' }), rules: ['plan.unknown'], text: PLAN_HINT_TEXTS.invalid },
      // 7: an argument-dependent hard rule.
      { who: ALICE, tool: 'issue_refund', args: refund(2_000_000), rules: ['refund.too_large'], text: GENERIC_REFUSAL_TEXT },
    ];
    for (const c of cases) {
      const before = (await f.callers()).length;
      const answer = await f.call(c.who, c.tool, c.args);
      expect(answer.isError, c.rules[0]).toBe(true);
      expect(plain(textOf(answer)), c.rules[0]).toBe(c.text);
      const added = (await f.callers()).slice(before);
      expect(added, c.rules[0]).toHaveLength(1);
      expect(added[0], c.rules[0]).toMatchObject({
        phase: 'denied', outcome: 'deny', rulesFired: c.rules, role: ROLE_OF[c.who.subject], principalKey: principalDigest(f.principal, c.who), holdId: null,
      });
      if (c.known === false) expect(added[0]).toMatchObject({ tool: toolRefOf(f.content, c.tool, false).tool, toolBytes: c.tool.length });
      else expect(added[0]).toMatchObject({ tool: c.tool });
      expect(added[0]!.toolBytes === undefined).toBe(c.known !== false);
      // The decision ID the caller sees names its record.
      const id = /\(decision (dec_[A-Za-z0-9_-]+)\)$/.exec(textOf(answer))?.[1];
      if (id !== undefined) expect(added[0]!.decisionId).toBe(id);
    }
    // 9: the rolling cap (two notes a day): the third is refused, recorded with its argument hash and facts.
    await f.call(ALICE, 'note', { text: '1' });
    await f.call(ALICE, 'note', { text: '2' });
    const before = (await f.callers()).length;
    expect(plain(textOf(await f.call(ALICE, 'note', { text: '3' })))).toBe(GENERIC_REFUSAL_TEXT);
    const [capped] = (await f.callers()).slice(before);
    expect(capped).toMatchObject({ phase: 'denied', rulesFired: ['quota.rolling_cap'], tool: 'note', role: 'agent', facts: {} });
    expect(capped!.argHash).toMatch(/^hmac-sha384:c1:/);
    // Stage 7 and later name the parsed call: its argument hash and declared facts.
    const tooLarge = (await f.callers()).find((e) => e.rulesFired[0] === 'refund.too_large')!;
    expect(tooLarge.argHash).toMatch(/^hmac-sha384:c1:/);
    expect(tooLarge.facts).toMatchObject({ measure: 2_000_000, unit: 'USD cents', target: 'inv-42', effect: 'refund' });
    expect(tooLarge.planId).toMatch(/^plan_/);
    // Before parsing there is nothing to hash.
    expect((await f.callers()).find((e) => e.rulesFired[0] === 'args.unknown_key')).toMatchObject({ argHash: null, facts: null });
    // A malformed call_tool, and no usable principal: the shape error is recorded; nobody to record for the other.
    const n = (await f.callers()).length;
    expect(textOf(await f.call(ALICE, 'call_tool', { name: 1 }))).toMatch(/^call_tool requires/);
    expect(textOf(await f.gate.callTool(undefined, 'note', {}, new AbortController().signal))).toBe('Unknown tool: note');
    expect(textOf(await f.gate.callTool(undefined, 'call_tool', { name: 1 }, new AbortController().signal))).toMatch(/^call_tool requires/);
    await f.gate.scanRefused(undefined, 'duplicate_key');
    expect((await f.callers()).slice(n).map((e) => [e.tool, e.rulesFired])).toEqual([['call_tool', ['call_tool.shape']]]);
    checkShape(await f.all(), f);
  });

  it('EVD-4: every declare_intent refusal is recorded, during the clock alarm too (board Q2 (a) over R1-B-15\'s recording limit)', async () => {
    const f = fixture();
    const N = 5;
    for (let i = 0; i < N; i++) expect(textOf(await f.call(ALICE, 'declare_intent', { goal: 'g', tools: [] }))).toMatch(/^Plan denied/);
    f.advance(-60_000);
    f.gate.now();
    for (let i = 0; i < N; i++) {
      expect(textOf(await f.call(ALICE, 'declare_intent', { goal: 'refunds', tools: ['issue_refund'] }))).toMatch(/^CLOCK_UNAVAILABLE/);
    }
    const plans = (await f.callers()).filter((e) => e.phase === 'plan');
    expect(plans.map((e) => e.rulesFired[0])).toEqual([...Array(N).fill('plan.invalid_request'), ...Array(N).fill('clock.unavailable')]);
    for (const e of plans) {
      expect(e).toMatchObject({ outcome: 'deny', tool: 'declare_intent', role: 'agent', principalKey: principalDigest(f.principal, ALICE) });
    }
    // During the alarm nothing is read: the request isn't hashed.
    expect(plans.slice(N).every((e) => e.argHash === null)).toBe(true);
  });

  it('EVD-4: a refusal is answered only once its denied record is committed; a store that refuses the record changes nothing about the answer', async () => {
    let pause: { arrived: () => void; go: Promise<void> } | undefined;
    let fail = false;
    const f = fixture({
      wrap: (inner) => ({
        ...inner,
        commit: async (batch: CommitBatch, opts) => {
          const held = pause;
          pause = undefined;
          if (held !== undefined) {
            held.arrived();
            await held.go;
          }
          if (fail) throw new Error('disk full');
          return inner.commit(batch, opts);
        },
        get: (k, o) => inner.get(k, o),
        scan: (p, o) => inner.scan(p, o),
      }),
    });
    let release!: () => void;
    const reached = new Promise<void>((arrived) => {
      pause = { arrived, go: new Promise<void>((go) => (release = go)) };
    });
    let answered = false;
    const answer = f.call(ALICE, 'audit_log', {}).then((r) => ((answered = true), r));
    await reached;
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);
    release();
    expect(textOf(await answer)).toBe('Unknown tool: audit_log');
    expect((await f.callers()).map((e) => e.rulesFired)).toEqual([['role.not_visible']]);
    fail = true;
    expect(textOf(await f.call(ALICE, 'audit_log', {}))).toBe('Unknown tool: audit_log');
    await f.gate.scanRefused(ALICE, 'too_deep');
  });
});

// ─── EVD-5: raw-scan refusals ─────────────────────────────────────────────────

describe('EVD-5: a message the raw scan refuses leaves a tool-less denied record of its caller (carry C6)', () => {
  const CALLER: StaticPrincipalConfig = { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: '["static","stdio"]', role: 'agent' };
  const DUPLICATE = '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"note","name":"audit_log","arguments":{}}}';

  async function served() {
    const issuers = await startIssuerServer();
    cleanups.push(() => issuers.close());
    const issuer = issuers.addIssuer('e');
    const verifier = await createOidcVerifier({ issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP, AUDIENCE_APPROVER] }], allowInsecureLocalhost: true });
    let pause: { arrived: () => void; go: Promise<void> } | undefined;
    const memory = createTestMemoryStateStore();
    const store: StateStore = {
      ...memory,
      get: (k, o) => memory.get(k, o),
      scan: (p, o) => memory.scan(p, o),
      commit: async (batch, opts) => {
        const held = pause;
        pause = undefined;
        if (held !== undefined) {
          held.arrived();
          await held.go;
        }
        return memory.commit(batch, opts);
      },
    };
    const config: MCPackConfig = {
      roles: { agent: { tools: ['note'] }, finance: { tools: ['note'] } },
      keys: {
        request: { active: { id: 'req-1', key: randomBytes(32) } },
        requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
        content: { active: { id: 'ct-1', key: randomBytes(32) } },
        webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
        principal: { active: { id: 'pr-1', key: randomBytes(32) } },
      },
      identity: {
        static: CALLER,
        issuers: [{ issuer: issuer.issuer, namespace: 'local', tenant: 'single', person: { claim: 'oid' } }],
        resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
        verifier,
      },
      roleMapping: () => 'finance',
    };
    const tools: BuildToolDefinition[] = [{ name: 'note', inputSchema: { type: 'object', properties: {} }, handler: () => 'noted' }];
    const assembled = await startAssembled(assemble(config, { ...createBuildBackend(tools), serverInfo: { name: 'evd5', version: '1.0.0' }, store }));
    const surface = servingSurface(assembled);
    cleanups.push(() => surface.handle.destroy());
    return {
      assembled,
      surface,
      token: () => issuer.mint({ sub: 'alice', oid: 'alice', client_id: 'alice-app' }, { aud: AUDIENCE_MCP }),
      pauseNextCommit(): { reached: Promise<void>; release: () => void } {
        let release!: () => void;
        const reached = new Promise<void>((arrived) => {
          pause = { arrived, go: new Promise<void>((go) => (release = go)) };
        });
        return { reached, release: () => release() };
      },
      async denied(): Promise<CallerEvidenceRecord[]> {
        const out: CallerEvidenceRecord[] = [];
        for await (const [, entry] of memory.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
        return out.filter((e) => e.phase === 'denied');
      },
    };
  }

  it('EVD-5 (stdio): a duplicate key refuses the line; its record names the static caller and no tool, and is committed before the error line', async () => {
    const d = await served();
    const pair = createStdioPair();
    const conn = await d.surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    cleanups.push(() => conn.close());
    const lines: string[] = [];
    pair.serverOutput.on('data', (chunk: Buffer) => lines.push(...chunk.toString('utf8').split('\n').filter((l) => l !== '')));
    const paused = d.pauseNextCommit();
    pair.serverInput.write(`${DUPLICATE}\n`);
    await paused.reached;
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines).toEqual([]);
    paused.release();
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toMatch(scanRefusal('duplicate_key', '7'));
    const records = await d.denied();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      tool: null, role: 'agent', rulesFired: ['raw_scan.duplicate_key'], argHash: null, facts: null, outcome: 'deny',
      principalKey: principalDigest(d.assembled.keys!.principal, d.assembled.stdioPrincipal!),
    });
    expect(records[0]!.principalKey.startsWith('hmac-sha384:pr-1:')).toBe(true);
    expect(records[0]).not.toHaveProperty('toolBytes');
    expect(records[0]).not.toHaveProperty('upstream');
    // The connection carries on.
    pair.serverInput.write('{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"x","arguments":{"__proto__":{}}}}\n');
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect((await d.denied()).map((e) => e.rulesFired)).toEqual(expect.arrayContaining([['raw_scan.duplicate_key'], ['raw_scan.forbidden_key']]));
  });

  it('EVD-5 (http): a duplicate key refuses the body with 400; its record names the verified caller and no tool, and is committed before the answer', async () => {
    const d = await served();
    const listener = await d.surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => listener.close());
    const url = `http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`;
    const token = d.token();
    const paused = d.pauseNextCommit();
    let answered = false;
    const response = fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: DUPLICATE,
    }).then((r) => ((answered = true), r));
    await paused.reached;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answered).toBe(false);
    paused.release();
    const res = await response;
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(scanRefusal('duplicate_key', '7'));
    const caller = await d.assembled.runtime.authenticate('mcp', `Bearer ${token}`);
    const records = await d.denied();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      tool: null, role: 'finance', rulesFired: ['raw_scan.duplicate_key'], principalKey: principalDigest(d.assembled.keys!.principal, caller),
    });
    // The same through the edge's fetch face.
    const again = await listener.fetch(
      new Request(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: '{"a":{"constructor":1}}',
      }),
    );
    expect(again.status).toBe(400);
    expect((await d.denied()).map((e) => e.rulesFired[0]).sort()).toEqual(['raw_scan.duplicate_key', 'raw_scan.forbidden_key']);
  });
  it('IG-18 (stdio and http): the answer carries the decision ID of the denied record written for it', async () => {
    const d = await served();
    const pair = createStdioPair();
    const conn = await d.surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    cleanups.push(() => conn.close());
    const lines: string[] = [];
    pair.serverOutput.on('data', (chunk: Buffer) => lines.push(...chunk.toString('utf8').split('\n').filter((l) => l !== '')));
    pair.serverInput.write(`${DUPLICATE}\n{"jsonrpc":"2.0","id":"s2","method":"x","params":{"__proto__":1}}\n`);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    const listener = await d.surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => listener.close());
    const url = `http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${d.token()}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{"jsonrpc":"2.0","id":"h1","method":"x","params":{"deep":' + '['.repeat(70) + ']'.repeat(70) + '}}',
    });
    const answers = [...lines, await res.text()];
    expect(answers).toEqual([
      expect.stringMatching(scanRefusal('duplicate_key', '7')),
      expect.stringMatching(scanRefusal('forbidden_key', '"s2"')),
      expect.stringMatching(scanRefusal('too_deep', '"h1"')),
    ]);
    const records = await d.denied();
    const byRule = new Map(records.map((e) => [e.rulesFired[0], e.decisionId]));
    expect(answers.map((a) => decisionIdOf(a))).toEqual([
      byRule.get('raw_scan.duplicate_key'),
      byRule.get('raw_scan.forbidden_key'),
      byRule.get('raw_scan.too_deep'),
    ]);
    expect(new Set(answers.map((a) => decisionIdOf(a))).size).toBe(3);
  });
});

describe('IG-18: gate.scanRefused resolves to the decision ID it used, always a fresh one', () => {
  it('IG-18: with evidence the record carries the returned ID; with no usable principal or a failing store, an ID still comes back', async () => {
    let fail = false;
    const f = fixture({
      wrap: (inner) => ({
        ...inner,
        commit: async (batch: CommitBatch, opts) => {
          if (fail) throw new Error('disk full');
          return inner.commit(batch, opts);
        },
        get: (k, o) => inner.get(k, o),
        scan: (p, o) => inner.scan(p, o),
      }),
    });
    const n = (await f.callers()).length;
    const recorded = await f.gate.scanRefused(ALICE, 'hook');
    expect(recorded).toMatch(DECISION_ID);
    const records = (await f.callers()).slice(n);
    expect(records.map((e) => [e.rulesFired, e.decisionId])).toEqual([[['raw_scan.hook'], recorded]]);
    const nobody = await f.gate.scanRefused(undefined, 'too_deep');
    expect(nobody).toMatch(DECISION_ID);
    fail = true;
    const failed = await f.gate.scanRefused(ALICE, 'duplicate_key');
    expect(failed).toMatch(DECISION_ID);
    expect((await f.callers()).slice(n)).toHaveLength(1);
    expect(new Set([recorded, nobody, failed]).size).toBe(3);
  });
});

describe('EVD-5: the transports answer a scan refusal even when its record fails', () => {
  it('EVD-5 (stdio transport): a callback that throws or rejects is reported and the line still answered, in order; a transport closed meanwhile writes nothing', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const errors: string[] = [];
    let later!: () => void;
    const answers = [
      () => {
        throw new Error('sync');
      },
      () => Promise.reject(new Error('async')),
      () => new Promise<string>((resolve) => (later = () => resolve('dec_AAAAAAAAAAAAAAAAAAAAAA'))),
    ];
    let n = 0;
    const transport = new MCPackStdioTransport(input, output, { onScanRefused: () => answers[n++]!() });
    transport.onerror = (error) => errors.push(error.message);
    const lines: string[] = [];
    output.on('data', (chunk: Buffer) => lines.push(...chunk.toString('utf8').split('\n').filter((l) => l !== '')));
    await transport.start();
    input.write('{"a":1,"a":2}\n{"b":{"__proto__":1}}\n');
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(errors).toEqual(['sync', 'async']);
    // A refusal whose record is still pending when the transport closes: no line after the close.
    input.write('{"c":1,"c":2}\n');
    await vi.waitFor(() => expect(n).toBe(3));
    await transport.close();
    later();
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines).toHaveLength(2);
  });

  it('EVD-5 (http edge): a callback that rejects is warned about once and the 400 still sent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warn.mockRestore());
    const caller = testPrincipal({ kind: 'verified', subject: 'alice' });
    const edge = await createHttpEdge({
      factory: () => new Server({ name: 'x', version: '1' }, { capabilities: { tools: {} } }) as never,
      authenticate: async () => caller,
      resourceUrl: 'http://localhost/mcp',
      authorizationServers: ['https://issuer.test.invalid'],
      onScanRefused: () => Promise.reject(new Error('disk full')),
    });
    cleanups.push(() => edge.close());
    const post = () =>
      edge.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: '{"a":1,"a":2}',
      }));
    expect((await post()).status).toBe(400);
    expect((await post()).status).toBe(400);
    expect(warn.mock.calls.filter(([text]) => String(text).includes('scan refusal could not be recorded'))).toEqual([
      ['MCPack: a scan refusal could not be recorded; the request was refused.'],
    ]);
  });
});

// ─── EVD-6: allowed calls of a tool with no rule ──────────────────────────────

describe('EVD-6: a call of a tool with no rule writes authorized before its handler runs and completed after (board Q2 (a))', () => {
  /** A gate without a rulebook; the handler looks for its own authorized record. */
  function noRule(opts: { riskEngine?: RiskEngine; failRecords?: boolean | 'throw'; handler?: (ctx: { readonly signal: AbortSignal }) => unknown } = {}) {
    const seen: (string | undefined)[] = [];
    const commits: { phases: string[]; durable: boolean | undefined }[] = [];
    const memory = createMemoryStateStore();
    const store: StateStore = {
      ...memory,
      get: (k, o) => memory.get(k, o),
      scan: (p, o) => memory.scan(p, o),
      commit: async (batch, o) => {
        const phases = Object.keys(batch.put).filter((k) => k.startsWith('evidence/')).map((k) => k.split('/').at(-1)!);
        commits.push({ phases, durable: o?.durable });
        if (opts.failRecords === true && phases.length > 0) return { ok: false, conflict: 'record_too_large' };
        if (opts.failRecords === 'throw' && phases.length > 0) throw new Error('disk gone');
        return memory.commit(batch, o);
      },
    };
    const tools: BuildToolDefinition[] = [
      {
        name: 'echo',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        handler: async (_args: Record<string, unknown>, ctx: { readonly signal: AbortSignal }) => {
          const found: string[] = [];
          for await (const [key] of memory.scan('evidence/')) found.push(key.split('/').at(-1)!);
          seen.push(found.join(','));
          return opts.handler === undefined ? 'echoed' : (opts.handler(ctx) as string);
        },
      },
    ];
    const { backend, toolDefinitions } = createBuildBackend(tools);
    const roles = snapshotRoleConfig({ agent: { tools: ['echo'] } }, ['echo'], { mode: 'enforce', allowAll: false });
    const engine = new MCPackEngine(toolDefinitions, { roles });
    cleanups.push(() => engine.destroy());
    const principal = ring('p1');
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(['echo']), serverInfo: { name: 'evd6', version: '0' },
      schemas: new Map([['echo', toolDefinitions[0]!.inputSchema as StrictSchema]]), store, contentKey: () => ring('c1'), principalKey: () => principal,
      ...(opts.riskEngine === undefined ? {} : { riskEngine: opts.riskEngine }),
    });
    cleanups.push(() => gate.destroy());
    const records = async (): Promise<CallerEvidenceRecord[]> => {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of memory.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
      return out;
    };
    return { gate, seen, commits, records, principal };
  }
  const allowAll: RiskEngine = {
    name: 'allow', version: '1',
    evaluateCall: (ctx) => ({ decisionId: ctx.decisionId, policyHash: ctx.policyHash, outcome: 'allow', rulesFired: [], scores: {}, engine: { name: 'allow', version: '1' } }),
  };

  it.each([
    ['the P1-5 fast path', {}],
    ['with a risk engine', { riskEngine: allowAll }],
  ] as const)('EVD-6 (%s): authorized durable before the handler, completed after without waiting for the disk', async (_name, opts) => {
    const n = noRule(opts);
    const answer = await n.gate.callTool(ALICE, 'echo', { text: 'hi' }, new AbortController().signal);
    expect(textOf(answer)).toBe('echoed');
    expect(n.seen).toEqual(['authorized']);
    const [authorized, completed] = (await n.records()).sort((a, b) => (a.phase < b.phase ? -1 : 1));
    expect(authorized).toMatchObject({ phase: 'authorized', outcome: 'allow', tool: 'echo', role: 'agent', rulesFired: [], planId: null, holdId: null, facts: {} });
    expect(completed).toMatchObject({ phase: 'completed', outcome: 'allow', tool: 'echo', role: 'agent', decisionId: authorized!.decisionId });
    expect(authorized!.argHash).toBe(completed!.argHash);
    expect(authorized!.principalKey).toBe(principalDigest(n.principal, ALICE));
    expect(n.commits.filter((c) => c.phases.length > 0)).toEqual([
      { phases: ['authorized'], durable: undefined },
      { phases: ['completed'], durable: false },
    ]);
  });

  it.each([[true], ['throw']] as const)('EVD-6: a call whose authorized record the store refuses (%s) never runs', async (failRecords) => {
    const n = noRule({ failRecords });
    const answer = await n.gate.callTool(ALICE, 'echo', { text: 'hi' }, new AbortController().signal);
    expect(plain(textOf(answer))).toBe(GENERIC_REFUSAL_TEXT);
    expect(n.seen).toEqual([]);
  });

  it('EVD-6: a dispatch that throws still gets its completed record, then rejects the call as before', async () => {
    const { createPipeline } = await import('../src/pipeline/stages.js');
    const { createQuotas } = await import('../src/pipeline/reserve.js');
    const memory = createMemoryStateStore();
    const quotas = createQuotas({ store: memory, contentKey: () => ring('c1'), rulebook: undefined, policyHash: UNCHAINED });
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(), isVisible: () => true, hooks: quotas.hooks, now: () => T0,
      dispatch: () => Promise.reject(new Error('boom')),
    });
    await expect(pipeline({ decisionId: 'dec_x', principal: ALICE, role: 'agent', tool: 'echo', args: {}, signal: new AbortController().signal })).rejects.toThrow('boom');
    const phases: string[] = [];
    for await (const [key] of memory.scan('evidence/')) phases.push(key);
    expect(phases.sort()).toEqual(['evidence/dec_x/authorized', 'evidence/dec_x/completed']);
  });

  it('21A-05 (§5.4): a handler that throws is the tool\'s answer and sets toolError on the unreserved path; a success, and a failure MCPack made itself, do not', async () => {
    const threw = noRule({
      handler: () => {
        throw new Error('boom');
      },
    });
    expect((await threw.gate.callTool(ALICE, 'echo', { text: 'hi' }, new AbortController().signal)).isError).toBe(true);
    expect((await threw.records()).find((r) => r.phase === 'completed')).toMatchObject({ outcome: 'allow', toolError: true });

    const ok = noRule();
    await ok.gate.callTool(ALICE, 'echo', { text: 'hi' }, new AbortController().signal);
    expect((await ok.records()).find((r) => r.phase === 'completed')).not.toHaveProperty('toolError');

    // The gate's own abort passed on by the handler is no answer from the tool.
    const abort = new AbortController();
    const cancelled = noRule({
      handler: (ctx) => {
        abort.abort(new Error('caller left'));
        ctx.signal.throwIfAborted();
      },
    });
    await cancelled.gate.callTool(ALICE, 'echo', { text: 'hi' }, abort.signal);
    const completed = (await cancelled.records()).filter((r) => r.phase === 'completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).not.toHaveProperty('toolError');
  });
});

// ─── EVD-8: the upstream ──────────────────────────────────────────────────────

describe('EVD-8: wrap-mode records carry upstream "wrap", proxy records the upstream ID, build mode none (D-19-39)', () => {
  const TOOL = { name: 'echo', description: 'Echo', inputSchema: { type: 'object' as const, properties: {} } };
  const roles = { agent: { tools: ['echo'] } };

  // Each deployment is assembled as mcpack() and createMCPackServer() assemble it, with an injected test store in
  // the journal's place: a role-only deployment keeps no evidence (D-19-04; test/no-evidence.test.ts).
  async function served(assembled: Assembled, store: StateStore, tool = 'echo') {
    const surface = servingSurface(assembled);
    cleanups.push(() => surface.handle.destroy());
    const pair = createStdioPair();
    const conn = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'evd8', version: '1.0.0' });
    await client.connect(pair.client as never);
    cleanups.push(async () => {
      await client.close();
      await conn.close();
    });
    await client.callTool({ name: tool, arguments: {} });
    await client.callTool({ name: 'nope', arguments: {} });
    const out: CallerEvidenceRecord[] = [];
    for await (const [, entry] of store.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
    return out;
  }

  it('EVD-8 (wrap): every record about a wrapped tool names upstream "wrap"; a hashed name names none', async () => {
    const server = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [TOOL] }));
    server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    const store = createTestMemoryStateStore();
    const wrapped = await createWrapBackend(server);
    const assembled = await startAssembled(assemble({ roles, defaultRole: 'agent' }, { ...wrapped, configKeys: WRAP_CONFIG_KEYS, toolUpstream: 'wrap', store }));
    const records = await served(assembled, store);
    expect(records.map((e) => [e.phase, e.tool === 'echo' ? 'echo' : 'hashed', e.upstream]).sort()).toEqual([
      ['authorized', 'echo', 'wrap'],
      ['completed', 'echo', 'wrap'],
      ['denied', 'hashed', undefined],
    ]);
  });

  it('EVD-8 (build): no record names an upstream', async () => {
    const store = createTestMemoryStateStore();
    const assembled = await startAssembled(
      assemble({ roles, defaultRole: 'agent' }, { ...createBuildBackend([{ ...TOOL, handler: () => 'ok' }]), serverInfo: { name: 'b', version: '1.0.0' }, store }),
    );
    const records = await served(assembled, store);
    expect(records).toHaveLength(3);
    for (const e of records) expect(e).not.toHaveProperty('upstream');
  });

  it('EVD-8 (proxy): records about the upstream\'s tools name its ID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpack-evd8-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fixturePath = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
    const proxied = await createProxyBackend(
      (readUpstreams([{ id: 'payments', transport: 'stdio', command: process.execPath, args: [fixturePath, `--log=${join(dir, 'up.log')}`] }]) as ProxyUpstream),
    );
    cleanups.push(() => proxied.backend.close?.());
    const store = createTestMemoryStateStore();
    const assembled = await startAssembled(
      assemble(
        { roles: { agent: { tools: ['payments.echo'] } }, defaultRole: 'agent' },
        { backend: proxied.backend, toolDefinitions: proxied.toolDefinitions, serverInfo: proxied.serverInfo, configKeys: PROXY_CONFIG_KEYS, upstream: proxied.upstream, store },
      ),
    );
    const records = await served(assembled, store, 'payments.echo');
    expect(records.filter((e) => e.tool === 'payments.echo').map((e) => [e.phase, e.upstream]).sort()).toEqual([
      ['authorized', 'payments'],
      ['completed', 'payments'],
    ]);
  }, 30_000);

  it('EVD-8: the stamp skips hashed names, tool-less refusals and gate records', async () => {
    const memory = createMemoryStateStore();
    const store = withUpstreamEvidence(memory, (tool) => (tool === 'echo' ? 'up' : undefined));
    const content = ring('c1');
    const base = { ts: 1, decisionId: 'dec_1', policyHash: UNCHAINED, principalKey: `hmac-sha384:p1:${'a'.repeat(96)}` as KeyedDigest, role: null, argHash: null, outcome: 'deny', rulesFired: [], planId: null, holdId: null, facts: null } as const;
    const records = [
      buildCallerEvidence({ ...base, phase: 'denied', tool: 'echo' }),
      buildCallerEvidence({ ...base, decisionId: 'dec_2', phase: 'denied', ...toolRefOf(content, 'echo', false) }),
      buildCallerEvidence({ ...base, decisionId: 'dec_3', phase: 'denied', tool: null }),
      buildClockEvidence({ clock: { event: 'cleared', wall: 1, highWater: 1, stepMs: 0 }, policyHash: UNCHAINED }),
    ];
    expect(await store.commit(withRecords({ put: { 'evidence/x': null } }, { evidence: records }))).toEqual({ ok: true });
    const out: EvidenceRecord[] = [];
    for await (const [, entry] of memory.scan('evidence/')) out.push(entry.value as EvidenceRecord);
    expect(out.map((e) => ('upstream' in e ? e.upstream : undefined))).toEqual(expect.arrayContaining(['up', undefined, undefined, undefined]));
    expect(out.filter((e) => 'upstream' in e)).toHaveLength(1);
  });
});

// ─── T-S2: caller fields within PERSISTED_LIMITS ──────────────────────────────

describe('T-S2: caller-controlled sizes are bounded or refused before persisting (TM-49)', () => {
  it('T-S2: an over-long or unknown tool name is stored hashed with its byte length; a configured over-long name too', async () => {
    const f = fixture();
    const long = 'x'.repeat(5_000);
    expect(textOf(await f.call(ALICE, long, {}))).toBe(`Unknown tool: ${long}`);
    const [record] = await f.callers();
    expect(record).toMatchObject({ toolBytes: 5_000, tool: toolRefOf(f.content, long, false).tool });
    expect(JSON.stringify(record)).not.toContain('xxxxxxxxxx');

    // A served tool whose name is over 128 bytes: its own records hash it too.
    const name = `t_${'n'.repeat(140)}`;
    const memory = createMemoryStateStore();
    const { backend, toolDefinitions } = createBuildBackend([{ name, inputSchema: { type: 'object', properties: {} }, handler: () => 'ok' }]);
    const engine = new MCPackEngine(toolDefinitions, { roles: undefined });
    cleanups.push(() => engine.destroy());
    const content = ring('c1');
    const gate = createGate({
      mode: 'enforce',
      engine, roles: undefined, roleOf: () => undefined, backend, toolNames: new Set([name]), serverInfo: { name: 'ts2', version: '0' },
      store: memory, contentKey: () => content,
    });
    cleanups.push(() => gate.destroy());
    expect(textOf(await gate.callTool(ALICE, name, {}, new AbortController().signal))).toBe('ok');
    const out: CallerEvidenceRecord[] = [];
    for await (const [, entry] of memory.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
    expect(out).toHaveLength(2);
    for (const e of out) expect(e).toMatchObject({ tool: toolRefOf(content, name).tool, toolBytes: 142, role: null });
  });

  it('T-S2: role names over 64 bytes and raw names over 128 bytes are refused by the builder; more than 16 rules keep the first 16', () => {
    const base = { ts: 1, phase: 'denied', decisionId: 'dec_1', policyHash: UNCHAINED, principalKey: `hmac-sha384:p1:${'a'.repeat(96)}` as KeyedDigest, tool: 'note', argHash: null, outcome: 'deny', planId: null, holdId: null, facts: null } as const;
    expect(() => buildCallerEvidence({ ...base, role: 'r'.repeat(65), rulesFired: [] })).toThrow(/role is more than 64 bytes/);
    expect(buildCallerEvidence({ ...base, role: 'r'.repeat(64), rulesFired: [] }).role).toHaveLength(64);
    const rules = Array.from({ length: 20 }, (_, i) => `rule.${i}`);
    expect(buildCallerEvidence({ ...base, role: null, rulesFired: rules }).rulesFired).toEqual(rules.slice(0, 16));
  });

  it('T-S2: an engine firing its 16 rules at stage 7: the denied record keeps them, within the cap', async () => {
    const sixteen = (prefix: string) => Array.from({ length: 16 }, (_, i) => ({ id: `${prefix}.${i}` }));
    const denyAll: RiskEngine = {
      name: 'deny', version: '1',
      evaluateCall: (ctx) => ({ decisionId: ctx.decisionId, policyHash: ctx.policyHash, outcome: 'deny', rulesFired: sixteen('risk'), scores: {}, engine: { name: 'deny', version: '1' } }),
    };
    const memory = createMemoryStateStore();
    const { backend, toolDefinitions } = createBuildBackend([{ name: 'echo', inputSchema: { type: 'object', properties: {} }, handler: () => 'ok' }]);
    const engine = new MCPackEngine(toolDefinitions, { roles: undefined });
    cleanups.push(() => engine.destroy());
    const gate = createGate({ mode: 'enforce', engine, roles: undefined, roleOf: () => undefined, backend, toolNames: new Set(['echo']), serverInfo: { name: 'ts2', version: '0' }, store: memory, riskEngine: denyAll });
    cleanups.push(() => gate.destroy());
    expect(plain(textOf(await gate.callTool(ALICE, 'echo', {}, new AbortController().signal)))).toBe(GENERIC_REFUSAL_TEXT);
    const out: CallerEvidenceRecord[] = [];
    for await (const [, entry] of memory.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
    expect(out).toHaveLength(1);
    expect(out[0]!.rulesFired).toEqual(sixteen('risk').map((r) => r.id));
  });

  it('T-S2: a check-back with a garbage hold ID never stores the ID it was sent', async () => {
    const f = fixture();
    const garbage = `hold_${'z'.repeat(4_000)}`;
    await f.call(ALICE, 'issue_refund', { hold_id: garbage });
    const [record] = await f.callers();
    expect(record).toMatchObject({ phase: 'denied', holdId: null, rulesFired: ['hold.check_back'] });
    // Without the decision ID: it is random and can hold "zzzz".
    expect(JSON.stringify({ ...record, decisionId: null })).not.toContain('zzzz');
  });
});

// ─── 21A-05: fittingArgHash by hash setting (contracts draft §5.1) ────────────

describe('21A-05: fittingArgHash names the method it was given', () => {
  it.each(['sha256', 'sha384', 'sha512'] as const)('%s: a hash made under the active key and this method is kept; another method or another key gives null', (alg) => {
    const active = ring('c1');
    const hash = keyedDigest(active, 'label', Buffer.from('x'), alg);
    expect(hash.startsWith(`hmac-${alg}:c1:`)).toBe(true);
    expect(fittingArgHash(active, hash, alg)).toBe(hash);
    for (const other of (['sha256', 'sha384', 'sha512'] as const).filter((a) => a !== alg)) expect(fittingArgHash(active, hash, other)).toBeNull();
    expect(fittingArgHash(ring('c2'), hash, alg)).toBeNull();
  });
});

// ─── 21A-07a: exact record fitting and the `cut` field (contracts draft §5.3) ──────

const LIMIT_BYTES = PERSISTED_LIMITS.recordBytes;

describe('21A-07a: records are fitted exactly to 16,384 bytes, and `cut` says what was lost', () => {
  const LIMIT = PERSISTED_LIMITS.recordBytes;
  const sizeOf = (store: StateStore, record: CallerEvidenceRecord): number => committedBytesOf(store, record);
  /** What the writer measures, from the record's own key, for a record the store actually commits. */
  const writerBytes = (record: CallerEvidenceRecord): number => recordBytesOf(evidenceKey(record), record);

  it('RC-1: the measure is the writer\'s own, after the upstream stamp and the profile: 16,384 is written, 16,385 is not', async () => {
    const store = shapedStore('raw', 'u'.repeat(64));
    const base = worstRecord({ phase: 'authorized', rules: 1, args: { text: 'a' } });
    for (const [delta, writes] of [[-1, true], [0, true], [1, false]] as const) {
      const record = paddedTo(store, { ...base, decisionId: `dec_${delta + 2}` } as CallerEvidenceRecord, LIMIT + delta);
      expect(sizeOf(store, record)).toBe(LIMIT + delta);
      // The stamp is counted: the record as built is shorter than what the writer sees.
      expect(writerBytes(record)).toBeLessThan(sizeOf(store, record));
      const committed = await store.commit(withRecords({ put: {} }, { evidence: [record] }));
      expect(committed.ok, JSON.stringify(committed)).toBe(writes);
    }
  });

  it('RC-2: an enforce record (steps 1 to 5) at 16,383 and 16,384 is returned as built; at 16,385 it keeps its arguments and rules and does not fit', () => {
    const store = shapedStore();
    const base = worstRecord({ phase: 'authorized', rules: 1, args: { text: 'a' } });
    for (const target of [LIMIT - 1, LIMIT]) {
      const record = paddedTo(store, base, target);
      expect(fitRecord(store, record, 'enforce')).toEqual({ record, fits: true, bytes: target });
    }
    const over = paddedTo(store, base, LIMIT + 1);
    const fitted = fitRecord(store, over, 'enforce');
    expect(fitted.fits).toBe(false);
    expect(fitted.record.args).toEqual({ text: 'a' });
    expect(fitted.record.rulesFired).toEqual(over.rulesFired);
    expect(fitted.record).not.toHaveProperty('cut');
  });

  it('RC-3: a denied record one byte over loses its scores first, and keeps its arguments when that fits; `cut` is exact and its marker is counted', () => {
    const store = shapedStore();
    const base = worstRecord({ phase: 'denied', rules: 2, scores: 16, args: { text: 'keep me' } });
    const over = paddedTo(store, base, LIMIT + 1);
    // Step 4: the scores past the first 4 names, in sorted order.
    const names = Object.keys(over.scores!).sort();
    const four = Object.fromEntries(names.slice(0, 4).map((n) => [n, over.scores![n]!]));
    const afterFour = { ...over, scores: four, cut: ['scores'] } as CallerEvidenceRecord;
    expect(sizeOf(store, afterFour)).toBeLessThan(LIMIT);
    const fitted = fitRecord(store, over, 'denied');
    expect(fitted.fits).toBe(true);
    expect(fitted.record.cut).toEqual(['scores']);
    expect(Object.keys(fitted.record.scores!)).toEqual(Object.keys(four));
    expect(fitted.record.args).toEqual({ text: 'keep me' });
    expect(fitted.bytes).toBe(sizeOf(store, fitted.record));
    expect(fitted.bytes).toBeLessThanOrEqual(LIMIT);
  });

  /** The record with `cut`'s steps applied by hand, the oracle the stopping tests compare the fitting code with. */
  const byHand = (record: CallerEvidenceRecord, step: number): CallerEvidenceRecord => {
    const r: Record<string, unknown> = { ...record };
    const cut = new Set<string>();
    const meta = { ...(r['meta'] as Record<string, unknown>) };
    if (step >= 1) {
      delete meta['values'];
      delete meta['redacted'];
      cut.add('meta');
    }
    if (step >= 2) delete meta['wouldDrop'];
    if (step >= 3) meta['received'] = [];
    if (step >= 4) {
      const names = Object.keys(record.scores!).sort().slice(0, 4);
      r['scores'] = Object.fromEntries(names.map((n) => [n, record.scores![n]]));
      cut.add('scores');
    }
    if (step >= 5) delete r['scores'];
    if (step >= 6) {
      delete r['args'];
      cut.add('args');
    }
    if (step >= 7) {
      r['rulesFired'] = record.rulesFired.slice(0, 4);
      cut.add('rulesFired');
    }
    r['meta'] = meta;
    r['cut'] = [...cut].sort();
    return r as unknown as CallerEvidenceRecord;
  };

  it('RC-4: fitting stops at the first step after which the record fits, counting each step\'s marker (steps 1 to 7, each at its exact byte)', () => {
    const store = shapedStore();
    const meta = {
      received: Array.from({ length: 16 }, (_, i) => worstName(i)),
      dropped: 3,
      wouldDrop: ['x-b3', 'x-trace'],
      hash: `hmac-sha384:${'k'.repeat(32)}:${'0'.repeat(96)}`,
      values: { a: 1, b: 'two' },
      redacted: { c: { bytes: 5 } },
      truncated: true,
    };
    const base = worstRecord({ phase: 'denied', rules: 6, scores: 8, args: { text: 'a'.repeat(300) }, meta });
    for (let step = 1; step <= 7; step += 1) {
      // The pad that makes the record exactly 16,384 bytes after `step` steps: it fits at that step and at no earlier one.
      const pad = LIMIT - sizeOf(store, byHand(padded(base, 0), step));
      const record = padded(base, pad);
      const fitted = fitRecord(store, record, 'denied');
      expect(fitted.fits).toBe(true);
      expect(fitted.bytes).toBe(LIMIT);
      // The fitted record is the one the store would commit: it carries the stamp.
      expect(fitted.record).toEqual({ ...byHand(record, step), upstream: 'up' });
      // One byte more, and step `step` leaves it at 16,385: the next step runs, and takes at least a byte.
      if (step < 7) expect(fitRecord(store, padded(base, pad + 1), 'denied').record).toEqual({ ...byHand(padded(base, pad + 1), step + 1), upstream: 'up' });
    }
  });

  it('RC-5: a step with nothing to cut is skipped and marks nothing; all four markers are 44 bytes', () => {
    const store = shapedStore();
    const record = worstRecord({ phase: 'denied', rules: 6, args: { text: 'a' } });
    const over = paddedTo(store, record, LIMIT + 1);
    const fitted = fitRecord(store, over, 'denied');
    // No meta, no scores: step 6 takes the arguments, and the record then fits.
    expect(fitted.record.cut).toEqual(['args']);
    expect(fitted.record.rulesFired).toEqual(record.rulesFired);
    const four = { ...record, cut: ['args', 'meta', 'rulesFired', 'scores'] };
    expect(recordBytesOf('k', four) - recordBytesOf('k', record)).toBe(',"cut":["args","meta","rulesFired","scores"]'.length);
    expect(',"cut":["args","meta","rulesFired","scores"]'.length).toBe(44);
    expect(',"cut":["meta"]'.length).toBe(15);
  });

  it('RC-6: a plan record is fitted without its arguments only; steps 6 and 7 never touch an enforce record', () => {
    const store = shapedStore();
    const plan = worstRecord({ phase: 'plan', rules: 5, scores: 6, args: { goal: 'g' } });
    const over = paddedTo(store, plan, LIMIT + 1);
    const fitted = fitRecord(store, over, 'plan');
    expect(fitted.record.cut).toEqual(['args']);
    expect(fitted.record.rulesFired).toEqual(plan.rulesFired);
    expect(fitted.record.scores).toEqual(plan.scores);
    // An enforce record loses scores before anything else, and never its arguments or its rules.
    const call = paddedTo(store, worstRecord({ phase: 'authorized', rules: 5, scores: 16, args: { text: 'a' } }), LIMIT + 1);
    const cut = fitRecord(store, call, 'enforce');
    expect(cut.record.cut).toEqual(['scores']);
    expect(cut.record.args).toEqual({ text: 'a' });
    expect(cut.record.rulesFired).toEqual(call.rulesFired);
  });

  it('RC-7: the profile is applied before measuring: under facts the arguments are not part of the size, and cutting them is not claimed', () => {
    const store = shapedStore('facts');
    const withArgs = worstRecord({ phase: 'denied', rules: 1, args: { text: 'a'.repeat(20_000) } });
    // As built the record is far over, but the store drops its arguments: it fits, and is returned as built.
    expect(fitRecord(store, withArgs, 'denied')).toMatchObject({ fits: true, record: withArgs });
    const over = paddedTo(store, worstRecord({ phase: 'denied', rules: 6, args: { text: 'a' } }), LIMIT + 1);
    const fitted = fitRecord(store, over, 'denied');
    expect(fitted.record.cut).toEqual(['rulesFired']);
    expect(fitted.record).not.toHaveProperty('args');
    expect(fitted.record.rulesFired).toEqual(over.rulesFired.slice(0, 4));
  });

  it('RC-8: more than 16 rules keep the first 16 and say so; exactly 16 say nothing', () => {
    const seventeen = Array.from({ length: 17 }, (_, i) => `rule.${i}`);
    const base = { ts: 1, phase: 'denied', decisionId: 'dec_1', policyHash: UNCHAINED, principalKey: `hmac-sha384:p1:${'a'.repeat(96)}` as KeyedDigest, role: null, tool: 'note', argHash: null, outcome: 'deny', planId: null, holdId: null, facts: null } as const;
    const record = buildCallerEvidence({ ...base, rulesFired: seventeen });
    expect(record.rulesFired).toEqual(seventeen.slice(0, 16));
    expect(record.cut).toEqual(['rulesFired']);
    expect(buildCallerEvidence({ ...base, rulesFired: seventeen.slice(0, 16) })).not.toHaveProperty('cut');
    // A cut already on the input merges, sorted.
    expect(buildCallerEvidence({ ...base, rulesFired: seventeen, cut: ['args'] }).cut).toEqual(['args', 'rulesFired']);
  });

  it('RC-9: the deciding rule comes first, then the other critical hits in firing order, then the rest; step 7 keeps it', () => {
    const hit = (id: string, severity: 'low' | 'critical' = 'low') => ({ id, severity });
    // Engine one allowed (no critical hits); engine two denied with its critical hits first (v1 §3.3 rule 6).
    const fired = ['a.low1', 'a.low2', 'b.crit1', 'b.crit2', 'b.low1', 'b.low2'];
    const hits = [hit('b.crit1', 'critical'), hit('b.crit2', 'critical'), hit('b.low1'), hit('b.low2')];
    expect(decidingFirst(fired, 2, hits)).toEqual(['b.crit1', 'b.crit2', 'a.low1', 'a.low2', 'b.low1', 'b.low2']);
    // A critical hit fired fifth: the deciding rule is first, and the record keeps it after step 7.
    const six = worstRecord({ phase: 'denied', rules: 6 }).rulesFired;
    const late = six.map((id, i) => hit(id, i === 4 ? 'critical' : 'low'));
    const ordered = decidingFirst(six, 0, late);
    expect(ordered[0]).toBe(six[4]);
    const store = shapedStore();
    const record = paddedTo(store, { ...worstRecord({ phase: 'denied', rules: 6 }), rulesFired: ordered } as CallerEvidenceRecord, LIMIT + 1);
    const fitted = fitRecord(store, record, 'denied');
    expect(fitted.fits).toBe(true);
    expect(fitted.record.rulesFired).toEqual([six[4], six[0], six[1], six[2]]);
    // No deciding hit at all (an engine's empty list): the order is unchanged.
    expect(decidingFirst(['r'], 0, [])).toEqual(['r']);
    // No critical hit: the engine's first hit decides.
    expect(decidingFirst(['p', 'q', 'r'], 1, [hit('q'), hit('r')])).toEqual(['q', 'p', 'r']);
  });

  it('RC-10: commitDenied fits before the first commit: scores go before arguments, and a record that still fits keeps them', async () => {
    const store = shapedStore();
    const committed: CallerEvidenceRecord[] = [];
    const spy: StateStore = { ...store, commit: (batch, o) => { for (const v of Object.values(batch.put)) committed.push(v as CallerEvidenceRecord); return store.commit(batch, o); } };
    carryEvidenceShape(store, spy);
    const over = paddedTo(store, worstRecord({ phase: 'denied', rules: 2, scores: 16, args: { text: 'kept' } }), LIMIT + 1);
    await commitDenied(spy, over);
    expect(committed).toHaveLength(1);
    expect(committed[0]!.cut).toEqual(['scores']);
    expect(committed[0]!.args).toEqual({ text: 'kept' });
    // Too large even without scores: the arguments go as well, in one commit.
    committed.length = 0;
    await commitDenied(spy, paddedTo(store, worstRecord({ phase: 'denied', rules: 2, scores: 16, args: { text: worstText(2_000) } }), LIMIT + 9_000));
    expect(committed).toHaveLength(1);
    expect(committed[0]!.cut).toEqual(['args', 'scores']);
    expect(committed[0]).not.toHaveProperty('args');
  });

  it('RC-11: a store that refuses the first commit as too large reaches the fallback, which writes the record without its arguments and merges `args` into `cut`', async () => {
    const memory = createMemoryStateStore();
    const written: CallerEvidenceRecord[] = [];
    let first = true;
    const store: StateStore = {
      ...memory,
      commit: async (batch, o) => {
        if (first) {
          first = false;
          return { ok: false, conflict: 'record_too_large' };
        }
        for (const v of Object.values(batch.put)) written.push(v as CallerEvidenceRecord);
        return memory.commit(batch, o);
      },
    };
    await commitDenied(store, worstRecord({ phase: 'denied', rules: 1, scores: 2, args: { text: 'x' }, cut: ['scores'] }));
    expect(written).toHaveLength(1);
    expect(written[0]!.cut).toEqual(['args', 'scores']);
    expect(written[0]).not.toHaveProperty('args');
    // The first refusal for another conflict, or a record with no arguments, is not retried.
    first = true;
    written.length = 0;
    await commitDenied(store, worstRecord({ phase: 'denied', rules: 1 }));
    expect(written).toHaveLength(0);
  });

  it('RC-12: only a pure change takes part in measuring: a counting change runs once per commit, never while fitting', async () => {
    let runs = 0;
    const memory = createMemoryStateStore();
    const profiled = shapedStore('raw');
    const counted = mapEvidence(profiled, (record) => {
      runs += 1;
      return record;
    });
    const wrapped = carryEvidenceShape(profiled, { ...counted, commit: (b, o) => counted.commit(b, o) });
    void memory;
    const over = paddedTo(wrapped, worstRecord({ phase: 'denied', rules: 6, args: { text: 'a' } }), LIMIT + 1);
    fitRecord(wrapped, over, 'denied');
    expect(runs).toBe(0);
    // The upstream stamp of the inner store is counted by the measure, through the wrappers.
    expect(sizeOf(wrapped, over)).toBe(LIMIT + 1);
    await commitDenied(wrapped, over);
    expect(runs).toBe(1);
  });

  it('RC-V: vectors E and D (draft §5.3) rebuilt with the real builders, without `meta` (it arrives in 21A-23, which re-asserts both): both fit, D with all four `cut` values', () => {
    const store = shapedStore('raw', 'u'.repeat(64));
    // 1,024 bytes of JSON in worst-escaped text.
    let n = 1_000;
    while (Buffer.byteLength(JSON.stringify({ effect: worstText(n) })) > PERSISTED_LIMITS.factsBytes) n -= 1;
    const facts = { effect: worstText(n) };
    const names = (count: number): string[] => Array.from({ length: count }, (_, i) => worstName(i));
    const E = { ...worstRecord({ phase: 'authorized', rules: 0, scores: 16 }), rulesFired: ['quota.reserved'], facts } as unknown as CallerEvidenceRecord;
    const D = { ...worstRecord({ phase: 'denied', rules: 0 }), rulesFired: names(4), facts, cut: ['args', 'meta', 'rulesFired', 'scores'] } as unknown as CallerEvidenceRecord;
    // The draft's 11,206 and 4,963 include `meta`; these are the same records without it.
    expect(sizeOf(store, E)).toBe(9_920);
    expect(sizeOf(store, D)).toBe(4_867);
    expect(fitRecord(store, E, 'enforce').fits).toBe(true);
    expect(fitRecord(store, D, 'denied')).toMatchObject({ fits: true, record: D });
  });

  it('RC-W: vectors W and W-raw (draft §5.3) rebuilt with the real builders, without `meta` (21A-23 re-asserts both): a watch `authorized` record fits by steps 1 to 7, its watch fields and rules never cut', () => {
    const store = shapedStore('raw', 'u'.repeat(64));
    let n = 1_000;
    while (Buffer.byteLength(JSON.stringify({ effect: worstText(n) })) > PERSISTED_LIMITS.factsBytes) n -= 1;
    const facts = { effect: worstText(n) };
    const watchFields = {
      facts,
      wouldBe: { outcome: 'hold', stage: 'hold' },
      cumulativeSkipped: ['approval_window', 'plan_admission', 'plan_usage', 'rolling_cap'],
    };
    // W: 16 worst-escaped rules and scores, every watch field.
    const W = { ...worstRecord({ phase: 'authorized', rules: 16, scores: 16 }), ...watchFields } as unknown as CallerEvidenceRecord;
    // Without `meta` (the draft's 18,557 includes its 3,911 at most) the record is 16,223 bytes and fits as built: the plan's
    // "cut: ['scores'] until meta exists" doesn't hold, since nothing needs cutting; 21A-23 re-asserts W with `meta`.
    expect(sizeOf(store, W)).toBe(16_223);
    const fittedW = fitRecord(store, W, 'denied');
    expect(fittedW).toMatchObject({ fits: true, record: W });
    expect(fittedW.record).not.toHaveProperty('cut');
    // W-raw: the same under `raw`, with a 12,000-byte argument: the arguments go, then the scores.
    const raw = { ...worstRecord({ phase: 'authorized', rules: 16, scores: 16, args: { text: 'x'.repeat(12_000) } }), ...watchFields } as unknown as CallerEvidenceRecord;
    const fittedRaw = fitRecord(store, raw, 'denied');
    expect(fittedRaw.fits).toBe(true);
    expect(fittedRaw.record.cut).toEqual(['args', 'scores']);
    expect(fittedRaw.record).not.toHaveProperty('args');
    expect(fittedRaw.record.wouldBe).toEqual(watchFields.wouldBe);
    expect(fittedRaw.record.cumulativeSkipped).toEqual(watchFields.cumulativeSkipped);
    expect(fittedRaw.bytes).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
  });

  it('RC-V2: the later records of a held call, pinned at their attainable maxima (vectors S, A, L; draft §5.3): each fits with worst escaping, so a change that grows one fails here before an admitted hold\'s record can become unwritable', () => {
    const store = shapedStore('raw', 'u'.repeat(64));
    // The legal maxima (21A-27b): `facts` of exactly 1,024 bytes of JSON (168 control characters, 6 bytes each, and 3 ASCII)
    // and a plan ID of 27 characters on every record, since a call held under a plan's handle carries both.
    const facts = { effect: `${worstText(168)}eee` };
    expect(Buffer.byteLength(JSON.stringify(facts), 'utf8')).toBe(PERSISTED_LIMITS.factsBytes);
    const planId = `plan_${'A'.repeat(22)}`;
    const digest = `sha384:${'0'.repeat(96)}` as const;
    const key = `hmac-sha384:${'k'.repeat(32)}:${'0'.repeat(96)}` as KeyedDigest;
    const later = (phase: string, extra: Record<string, unknown> = {}): CallerEvidenceRecord =>
      ({
        ...worstRecord({ phase: 'authorized', rules: 2 }),
        phase,
        decisionId: `dec_AAAAAAAAAAAAAAAAAAAAAA.${phase}`,
        holdId: `hold_${'h'.repeat(32)}`,
        planId,
        facts,
        ...extra,
      }) as unknown as CallerEvidenceRecord;
    const approvalOf = (extra: Record<string, unknown>) => ({
      approverKey: key,
      approverRole: worstText(PERSISTED_LIMITS.roleBytes),
      approverKind: 'verified',
      selfApproval: false,
      statementDigest: digest,
      actionDigest: digest,
      attestation: 'A'.repeat(PERSISTED_LIMITS.attestationBytes),
      ...extra,
    });

    // S: `completed` (with `toolError`), `uncertain` and `expired`, two worst-escaped rules each.
    const completed = sizeOf(store, later('completed', { toolError: true }));
    const uncertain = sizeOf(store, later('uncertain'));
    const expired = sizeOf(store, later('expired'));
    expect([completed, uncertain, expired]).toEqual([4_156, 4_139, 4_131]);
    // A: the `approval` record, a 4,096-byte attestation.
    const approval = sizeOf(store, later('approval', { rulesFired: [worstName(0)], approval: approvalOf({ decision: 'approve' }) }));
    expect(approval).toBe(8_747);
    // L: the `dead_letter` record of an accepted override: 500 characters each escaped to 10 bytes of JSON, a 256-byte
    // proof reference, a 64-byte execution ID and an attestation. A refused action's record carries a subset.
    const override = approvalOf({
      decision: 'settle_not_done',
      executionId: 'x'.repeat(64),
      proofRef: 'p'.repeat(PERSISTED_LIMITS.resultRefBytes),
      override: true,
      reason: '\\u{e01ef}'.repeat(PERSISTED_LIMITS.overrideReasonChars),
    });
    const deadLetter = sizeOf(store, later('dead_letter', { rulesFired: [worstName(0)], approval: override }));
    expect(deadLetter).toBe(14_146);
    for (const bytes of [completed, uncertain, expired, approval, deadLetter]) expect(bytes).toBeLessThanOrEqual(LIMIT);
    // Held at 8 attempts, an `uncertain` record names the earlier attempts' rules: the rule list stays within the 16.
    expect(sizeOf(store, later('uncertain', { rulesFired: names16() }))).toBeLessThanOrEqual(LIMIT);
  });

  it('21A-23: vectors E, D, W and W-raw (draft 5.3) with `meta`, at the legal maxima: E and D fit whole; W fits after step 4 (cut meta and scores, 4 kept); W-raw after step 6', () => {
    const bytes = new Uint8Array(randomBytes(32));
    const active: LoadedKey = Object.freeze({ id: 'c'.repeat(32), key: bytes, checkValue: keyCheckValue(bytes) });
    const ring: LoadedKeyRing = Object.freeze({ active, retired: Object.freeze([]), byId: (id: string) => (id === active.id ? active : undefined) });
    // 1,024 bytes of facts, as escape-heavy as they go: 168 control characters (6 bytes of JSON each) and 3 ASCII.
    const facts = { effect: `${worstText(168)}eee` };
    expect(Buffer.byteLength(JSON.stringify(facts), 'utf8')).toBe(PERSISTED_LIMITS.factsBytes);
    const planId = `plan_${'A'.repeat(22)}`;
    const metaNames = (n: number, prefix: string): string[] => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(3, '0')}${'m'.repeat(60)}`);
    const valued = (keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, 'v']));
    const factsStore = shapedStore('facts', 'u'.repeat(64));
    const rawStore = shapedStore('raw', 'u'.repeat(64));

    // E: a direct enforce `authorized` under a plan: `quota.reserved`, 16 worst-escaped scores; `meta` of 31 names and a
    // valid traceparent, which enforce forwards (a hash): 16 names shown, 31 dropped, truncated.
    const traceparent = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
    const eMeta = metaEvidenceOf(judgeCallerMeta({ ...valued(metaNames(31, 'a')), traceparent }, undefined, 'enforce')!, ring, false).meta;
    const E = { ...worstRecord({ phase: 'authorized', rules: 0, scores: 16 }), rulesFired: ['quota.reserved'], planId, facts, meta: eMeta } as unknown as CallerEvidenceRecord;
    // D: a `denied` record's core under a plan: 4 worst-escaped rules, `meta` emptied (32 dropped, truncated), all four cut.
    const D = {
      ...worstRecord({ phase: 'denied', rules: 4 }), planId, facts, meta: { received: [], dropped: 32, hash: null, truncated: true }, cut: ['args', 'meta', 'rulesFired', 'scores'],
    } as unknown as CallerEvidenceRecord;
    // W: a watch `authorized`: 16 worst-escaped rules and scores, full `meta` (32 names forwarded that enforce would drop,
    // 10 more past the 32 judged), the longest `wouldBe` and all four `cumulativeSkipped`. A would-be `rolling_cap` names
    // no plan, as enforce's rolling-cap refusal names none; one decided later names the plan (W-plan, below).
    const wIn = { ...valued([...metaNames(16, 'a'), ...metaNames(16, 'b')]), ...valued(Array.from({ length: 10 }, (_, i) => `example.com/late${i}`)) };
    const wJudged = judgeCallerMeta(wIn, undefined, 'watch')!;
    const watchFields = { facts, wouldBe: { outcome: 'deny', stage: 'rolling_cap' }, cumulativeSkipped: ['approval_window', 'plan_admission', 'plan_usage', 'rolling_cap'] };
    const wMeta = metaEvidenceOf(wJudged, ring, false).meta;
    const W = { ...worstRecord({ phase: 'authorized', rules: 16, scores: 16 }), ...watchFields, meta: wMeta } as unknown as CallerEvidenceRecord;
    const step3 = { ...W, meta: { received: [], dropped: wMeta.dropped, hash: wMeta.hash, truncated: true }, cut: ['meta'] } as unknown as CallerEvidenceRecord;
    // W-raw: the same under `raw` with a 12,000-byte argument; its `values` and `redacted` are full, so its `cut` says meta.
    const rawBuilt = metaEvidenceOf(wJudged, ring, true);
    const Wraw = { ...worstRecord({ phase: 'authorized', rules: 16, scores: 16, args: { text: 'x'.repeat(12_000) } }), ...watchFields, meta: rawBuilt.meta, cut: ['meta'] } as unknown as CallerEvidenceRecord;
    expect(rawBuilt.omitted).toBe(true);

    const fittedW = fitRecord(factsStore, W, 'denied');
    const fittedRaw = fitRecord(rawStore, Wraw, 'denied');
    expect({
      E: sizeOf(factsStore, E), D: sizeOf(factsStore, D),
      W: sizeOf(factsStore, W), WAfterStep3: sizeOf(factsStore, step3), WFitted: fittedW.bytes,
      Wraw: sizeOf(rawStore, Wraw), WrawFitted: fittedRaw.bytes,
    }).toEqual({ E: 11_223, D: 4_960, W: 18_594, WAfterStep3: 16_452, WFitted: 11_505, Wraw: 31_349, WrawFitted: 9_849 });
    expect(fitRecord(factsStore, E, 'enforce')).toMatchObject({ fits: true, record: E });
    expect(fitRecord(factsStore, D, 'denied')).toMatchObject({ fits: true, record: D });
    // W reaches step 4: step 3's record is over the limit, so the scores past the first 4 go too.
    expect(sizeOf(factsStore, step3)).toBeGreaterThan(LIMIT);
    expect(fittedW.fits).toBe(true);
    expect(fittedW.record.cut).toEqual(['meta', 'scores']);
    expect(Object.keys(fittedW.record.scores!)).toHaveLength(4);
    expect(fittedW.record.meta).toEqual({ received: [], dropped: wMeta.dropped, hash: wMeta.hash, truncated: true });
    expect(fittedW.record.rulesFired).toEqual(W.rulesFired);
    expect(fittedW.record.wouldBe).toEqual(watchFields.wouldBe);
    expect(fittedW.record.cumulativeSkipped).toEqual(watchFields.cumulativeSkipped);
    // W-plan (board decision 5, 2026-12-19): a would-be from stage 7 on names the plan the call would have used. With a
    // 27-character plan ID and the stage `engine` it is 20 bytes over W (25 for the ID, 5 fewer for the stage name), and
    // fits the same way: step 3 is still over the limit, step 4 fits.
    const wPlan = { ...W, planId, wouldBe: { outcome: 'deny', stage: 'engine' } } as unknown as CallerEvidenceRecord;
    const fittedPlan = fitRecord(factsStore, wPlan, 'denied');
    expect([sizeOf(factsStore, wPlan), sizeOf(factsStore, { ...step3, planId, wouldBe: wPlan.wouldBe } as unknown as CallerEvidenceRecord), fittedPlan.bytes]).toEqual([18_614, 16_472, 11_525]);
    expect(fittedPlan.fits).toBe(true);
    expect(fittedPlan.record.cut).toEqual(['meta', 'scores']);
    expect(fittedPlan.record.planId).toBe(planId);
    // W-raw: arguments, meta's details and the scores go; the watch fields and the rules stay.
    expect(fittedRaw.fits).toBe(true);
    expect(fittedRaw.record.cut).toEqual(['args', 'meta', 'scores']);
    expect(fittedRaw.record).not.toHaveProperty('args');
    expect(fittedRaw.record.rulesFired).toEqual(Wraw.rulesFired);
    expect(fittedRaw.record.wouldBe).toEqual(watchFields.wouldBe);
  });

  it('RC-13: 10,000 seeded legal records: no record fitting returns as fitting is over 16,384 as the store commits it; what it cut is named in `cut`; the writer takes every one', async () => {
    const memory = createMemoryStateStore();
    const store = withUpstreamEvidence(memory, () => 'up');
    const profiled = shapedStore('raw');
    const rng = seeded(21_007);
    for (let i = 0; i < 10_000; i += 1) {
      const phase = rng.pick(['authorized', 'denied', 'plan'] as const);
      const kind = phase === 'authorized' ? 'enforce' : phase === 'denied' ? 'denied' : 'plan';
      const meta = rng.chance(0.5)
        ? { received: Array.from({ length: rng.int(17) }, (_, j) => worstName(j)), dropped: rng.int(40), hash: null, ...(rng.chance(0.5) ? { values: { k: worstText(rng.int(100)) } } : {}), ...(rng.chance(0.3) ? { wouldDrop: ['x'] } : {}) }
        : undefined;
      const built = worstRecord({
        phase,
        rules: rng.int(17),
        scores: rng.int(17),
        args: { text: worstText(rng.int(2_800)) },
        ...(meta === undefined ? {} : { meta }),
      });
      const record = { ...built, decisionId: `dec_${i}` } as CallerEvidenceRecord;
      const fitted = fitRecord(profiled, record, kind);
      expect(fitted.bytes).toBe(sizeOf(profiled, fitted.record));
      expect(fitted.fits).toBe(fitted.bytes <= LIMIT);
      if (fitted.record !== record) {
        const lost = new Set(fitted.record.cut ?? []);
        if (fitted.record.args === undefined && record.args !== undefined) expect(lost.has('args')).toBe(true);
        if ((fitted.record.scores === undefined ? 0 : Object.keys(fitted.record.scores).length) < Object.keys(record.scores ?? {}).length) expect(lost.has('scores')).toBe(true);
        if (fitted.record.rulesFired.length < record.rulesFired.length) expect(lost.has('rulesFired')).toBe(true);
        expect([...lost]).toEqual([...lost].sort());
      } else {
        expect(fitted.record).not.toHaveProperty('cut');
      }
      if (fitted.fits && i % 50 === 0) expect((await store.commit(withRecords({ put: {} }, { evidence: [fitted.record] }))).ok).toBe(true);
    }
  });

  // A gate with no rulebook (the unreserved path) and a configured engine, under the raw profile.
  function rawGate(engine: RiskEngine, profile: 'raw' | 'facts' = 'raw', mode: 'watch' | 'enforce' = 'enforce') {
    const memory = createMemoryStateStore();
    const { backend, toolDefinitions } = createBuildBackend([{ name: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, handler: () => 'echoed' }]);
    const eng = new MCPackEngine(toolDefinitions, { roles: undefined });
    cleanups.push(() => eng.destroy());
    const gate = createGate({
      engine: eng, roles: undefined, roleOf: () => undefined, backend, toolNames: new Set(['echo']), serverInfo: { name: 'fit', version: '0' }, store: memory,
      riskEngine: engine, evidenceProfile: profile, contentKey: () => ring('c1'), principalKey: () => ring('p1'), mode,
    });
    cleanups.push(() => gate.destroy());
    return {
      call: (text: string) => gate.callTool(ALICE, 'echo', { text }, new AbortController().signal),
      async records(): Promise<CallerEvidenceRecord[]> {
        const out: CallerEvidenceRecord[] = [];
        for await (const [, entry] of memory.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
        return out;
      },
    };
  }
  const decide = (outcome: 'allow' | 'deny', hits: readonly { id: string; severity?: 'low' | 'critical' }[], scores: Record<string, number> = {}): RiskEngine => ({
    name: 'fit', version: '1',
    evaluateCall: (ctx) => ({ decisionId: ctx.decisionId, policyHash: ctx.policyHash, outcome, rulesFired: hits.map((h) => ({ id: h.id, severity: h.severity ?? 'low' })), scores, engine: { name: 'fit', version: '1' } }),
  });
  const sixteenScores = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`score.${String(i).padStart(2, '0')}.${'s'.repeat(50)}`, 0.5 + i / 100]));

  it('21A-07a RC: the unreserved path\'s authorized record loses its scores (steps 1 to 5) before the call is refused, and keeps its arguments, byte by byte', async () => {
    const probe = rawGate(decide('allow', [], sixteenScores));
    await probe.call('t'.repeat(100));
    const small = (await probe.records()).find((r) => r.phase === 'authorized')!;
    expect(Object.keys(small.scores!)).toHaveLength(16);
    const bytes = (r: CallerEvidenceRecord): number => recordBytesOf(evidenceKey(r), r);
    // One byte over with its scores: the scores past the first 4 go, the arguments stay.
    const n = 100 + LIMIT_BYTES - bytes(small) + 1;
    const f = rawGate(decide('allow', [], sixteenScores));
    expect(textOf(await f.call('t'.repeat(n)))).toBe('echoed');
    const authorized = (await f.records()).find((r) => r.phase === 'authorized')!;
    expect(authorized).toMatchObject({ cut: ['scores'], args: { text: 't'.repeat(n) } });
    expect(Object.keys(authorized.scores!)).toHaveLength(4);
    expect(bytes(authorized)).toBeLessThanOrEqual(LIMIT_BYTES);
    // Past what the scores can give back: refused record_too_large, before the call runs; the arguments are in no record.
    const g = rawGate(decide('allow', [], sixteenScores));
    expect(textOf(await g.call('t'.repeat(n + 3_000)))).toMatch(/^Refused\./);
    const records = await g.records();
    expect(records.map((r) => r.phase)).toEqual(['denied']);
    expect(records[0]).toMatchObject({ rulesFired: ['record_too_large'], cut: ['args'] });
    expect(JSON.stringify(records)).not.toContain('tttttttt');
  });

  it('21A-07a RC: the deciding rule is first on a stage 7 denied record whatever order the engine listed it, and an engine\'s 17 hits capped to 16 mark `cut: [rulesFired]`', async () => {
    const hits = [...Array.from({ length: 5 }, (_, i) => ({ id: `low.${i}` })), { id: 'crit.fifth', severity: 'critical' as const }, { id: 'low.5' }];
    const f = rawGate(decide('deny', hits));
    await f.call('x');
    const [denied] = await f.records();
    expect(denied!.rulesFired).toEqual(['crit.fifth', 'low.0', 'low.1', 'low.2', 'low.3', 'low.4', 'low.5']);
    expect(denied).not.toHaveProperty('cut');
    const seventeen = Array.from({ length: 17 }, (_, i) => ({ id: `r.${i}` }));
    const g = rawGate(decide('deny', seventeen));
    await g.call('x');
    const [capped] = await g.records();
    expect(capped!.rulesFired).toHaveLength(16);
    expect(capped!.cut).toEqual(['rulesFired']);
  });

  it('21A-17b RC: through a real gate, a watch call one byte over the fit of enforce\'s own record carries wouldBe record, and is forwarded with its arguments cut', async () => {
    const probe = rawGate(decide('allow', []));
    await probe.call('t'.repeat(100));
    const small = (await probe.records()).find((r) => r.phase === 'authorized')!;
    const n = 100 + LIMIT_BYTES - recordBytesOf(evidenceKey(small), small);
    // Enforce: exactly 16,384 is written, one more is refused.
    const fit = rawGate(decide('allow', []));
    expect(textOf(await fit.call('t'.repeat(n)))).toBe('echoed');
    const over = rawGate(decide('allow', []));
    expect(textOf(await over.call('t'.repeat(n + 1)))).not.toBe('echoed');
    // Watch: the same arguments are forwarded either way, the verdict only on the one that enforce would refuse.
    const watchFit = rawGate(decide('allow', []), 'raw', 'watch');
    expect(textOf(await watchFit.call('t'.repeat(n)))).toBe('echoed');
    expect((await watchFit.records()).find((r) => r.phase === 'authorized')).not.toHaveProperty('wouldBe');
    const watchOver = rawGate(decide('allow', []), 'raw', 'watch');
    expect(textOf(await watchOver.call('t'.repeat(n + 1)))).toBe('echoed');
    const record = (await watchOver.records()).find((r) => r.phase === 'authorized')!;
    expect(record).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'record' }, rulesFired: ['record_too_large'], cut: ['args'] });
    expect(record).not.toHaveProperty('args');
  });

  it('21A-17b RC: through a real gate, a watch call over a stage 8 check is wouldBe deny hold, forwarded, and no hold is made', async () => {
    // No role is configured here, so a holder can't name one: hold.no_approver, and 17 rules are hold.too_many_rules first.
    const holds = (ids: number): RiskEngine => ({
      name: 'h', version: '1',
      evaluateCall: (ctx) => ({
        decisionId: ctx.decisionId, policyHash: ctx.policyHash, outcome: 'hold', scores: {}, engine: { name: 'h', version: '1' },
        rulesFired: Array.from({ length: ids }, (_, i) => ({ id: `h.${String(i).padStart(2, '0')}`, severity: 'low' as const })), hold: { reason: 'r' },
      }),
    });
    for (const [ids, rule] of [[2, 'hold.no_approver'], [17, 'hold.too_many_rules']] as const) {
      const g = rawGate(holds(ids), 'facts', 'watch');
      expect(textOf(await g.call('x'))).toBe('echoed');
      const records = await g.records();
      const record = records.find((r) => r.phase === 'authorized')!;
      expect(record.wouldBe).toEqual({ outcome: 'deny', stage: 'hold' });
      expect(record.rulesFired[0]).toBe(rule);
      expect(records.filter((r) => r.phase === 'held' || r.phase === 'denied')).toEqual([]);
    }
  });

  it('21A-07a RC: a stage 7 denied record with 16 scores over the limit loses scores past 4 first and keeps its arguments and rules', async () => {
    const probe = rawGate(decide('deny', [{ id: 'deny.me' }], sixteenScores));
    await probe.call('t'.repeat(100));
    const small = (await probe.records())[0]!;
    const n = 100 + LIMIT_BYTES - recordBytesOf(evidenceKey(small), small) + 1;
    const f = rawGate(decide('deny', [{ id: 'deny.me' }], sixteenScores));
    await f.call('t'.repeat(n));
    const [denied] = await f.records();
    expect(denied).toMatchObject({ cut: ['scores'], rulesFired: ['deny.me'], args: { text: 't'.repeat(n) } });
    expect(Object.keys(denied!.scores!)).toHaveLength(4);
  });
});

/** 16 rule IDs of 64 worst-escaped bytes. */
function names16(): string[] {
  return Array.from({ length: 16 }, (_, i) => worstName(i));
}
