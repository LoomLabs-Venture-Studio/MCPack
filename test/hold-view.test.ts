/**
 * What an approver sees (ADR-004 `HoldView`, decision 10; ADR-003 §5.2; red
 * team RT-09, RT-10; 18-13 task 2): VW-1 (the target in full and
 * distinguishable; invisible characters escaped in every display field; the
 * goal labelled as the agent's), VW-2 (truncation only shrinks, property
 * test), FU-09 (the mixedScript fact), HV-1 (a composite target as labelled
 * parts, never joined), the statement rebuilt from its one source, the parts
 * shown only while pending, plan holds, the self-approval flag, and the
 * queue's `list` and `get` visibility (rule AR rules 1 to 3).
 *
 * A real gate over the in-memory store with a hand-moved gate clock, as in
 * `test/approval.test.ts`; principals from `testPrincipal`. VW-2's property
 * test uses a seeded generator, so a failure names its case.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { Gate, GateOptions } from '../src/gate.js';
import { HOLD_PAGE, HOLD_PAGE_MAX } from '../src/approvals/queue.js';
import { jsonDigest } from '../src/approvals/statement.js';
import { fitFacts, holdView, truncatedFact } from '../src/approver/hold-view.js';
import type { HoldView } from '../src/approver/hold-view.js';
import { holdKeyOf, requesterOf } from '../src/plans/plan-store.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { GENERIC_REFUSAL_TEXT } from '../src/pipeline/refusals.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord, TruncatedFact } from '../src/state/store.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';
import type { LoadedKeyRing } from '../src/keys/provider.js';

const ISS = 'https://issuer.example.com';
const TENANT = 'corp/t1';

const person = (subject: string, extra: Partial<Principal> = {}): Principal =>
  testPrincipal({ kind: 'verified', issuer: ISS, subject, clientId: `${subject}-app`, tenant: TENANT, ...extra });

/** ALICE asks (agent); BOB approves transfers (finance); CAROL leads (pushes, plans, pages). */
const ALICE = person('person-a');
const BOB = person('person-b');
const CAROL = person('person-c');

const SCHEMAS: Record<string, StrictSchema> = {
  transfer: {
    type: 'object',
    properties: { account: { type: 'string' }, amount: { type: 'integer', minimum: 0 }, memo: { type: 'string' } },
    required: ['account', 'amount'],
  },
  push: {
    type: 'object',
    properties: { repo: { type: 'string' }, branch: { type: 'string' }, force: { type: 'boolean' } },
    required: ['repo', 'branch'],
  },
  page_oncall: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  note: { type: 'object', properties: { text: { type: 'string' } } },
};
const NAMES = Object.keys(SCHEMAS);

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    // Any target at all (no canonicalisation, any characters), so the view's escaping is what is tested.
    transfer: {
      needsPlan: true,
      effect: 'transfer',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/account', canonicalise: [], pattern: '[\\s\\S]+' },
      hold: { approvalThreshold: 1_000, approverRole: 'finance' },
      sideEffects: 'once',
    },
    push: {
      needsPlan: true,
      effect: 'git push',
      target: { arg: ['/repo', '/branch'], canonicalise: ['trim'], pattern: ['[\\s\\S]+', '[\\s\\S]+'] },
      hold: { when: [{ id: 'push.force', arg: '/force', op: 'eq', value: true }], approverRole: 'lead' },
      sideEffects: 'retryable',
    },
    page_oncall: { needsPlan: false, effect: 'page', hold: { approvalThreshold: 0, approverRole: 'lead' }, sideEffects: 'once' },
    note: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { transfer: { calls: 20, measure: 1_000_000 }, push: { calls: 20 } }, maxExpiresInSeconds: 7 * 86_400 } },
};

const ROLES = {
  agent: { tools: ['transfer', 'push', 'page_oncall', 'note'] },
  finance: { tools: ['note'] },
  lead: { tools: ['note'] },
};

type Json = Record<string, unknown>;
const json = (result: CallToolResult): Json => JSON.parse(textOf(result)) as Json;
const T0 = Date.UTC(2026, 11, 8, 9);

const gates: Gate[] = [];
const engines: MCPackEngine[] = [];
afterEach(() => {
  for (const gate of gates.splice(0)) gate.destroy();
  for (const engine of engines.splice(0)) engine.destroy();
});

function fixture(input: { selfApprovalRoles?: ReadonlySet<string>; developerApprover?: boolean } = {}) {
  const tools: BuildToolDefinition[] = NAMES.map((name) => ({
    name,
    inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
    handler: () => `done ${name}`,
  }));
  const { backend, toolDefinitions } = createBuildBackend(tools);
  const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  engines.push(engine);
  let t = T0;
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const content = testRing();
  let request: LoadedKeyRing = testRing();
  const roleMap: Record<string, string> = {
    'person-a': 'agent',
    'person-b': 'finance',
    'person-c': 'lead',
    'person-a-finance': 'finance',
    'person-\u200ba': 'agent',
  };
  const options: GateOptions = {
    mode: 'enforce',
    engine,
    roles,
    roleOf: (p) => roleMap[p.subject],
    backend,
    toolNames: new Set(NAMES),
    serverInfo: { name: 'hold-view-test', version: '0.0.0' },
    schemas: new Map(Object.entries(SCHEMAS)),
    rulebook: rb,
    policyHash: policyHash(rb),
    store: memory,
    contentKey: () => content,
    requestKey: () => request,
    holdSweepMs: 0,
    approverResource: 'https://gate.example.com/approver',
    ...(input.selfApprovalRoles === undefined ? {} : { selfApprovalRoles: input.selfApprovalRoles }),
    ...(input.developerApprover === undefined ? {} : { developerApprover: input.developerApprover }),
  };
  const gate = createGate(options);
  gates.push(gate);
  const signal = new AbortController().signal;
  const f = {
    gate,
    memory,
    content,
    advance: (ms: number) => void (t += ms),
    /** Swap the request key ring (a copy that lacks the key holds were sealed under). */
    swapRequestKey: () => {
      const old = request;
      request = testRing();
      return () => void (request = old);
    },
    call: async (principal: Principal, tool: string, args: Json): Promise<Json> => json(await gate.callTool(principal, tool, args, signal)),
    async plan(principal: Principal, tools: readonly string[], extra: Json = {}): Promise<Json> {
      return f.call(principal, 'declare_intent', { goal: 'move money for a customer', tools, ...extra });
    },
    async handle(principal: Principal = ALICE, tools: readonly string[] = ['transfer'], extra: Json = {}): Promise<string> {
      const reply = await f.plan(principal, tools, extra);
      expect(reply.status).toBe('approved');
      return reply.plan_handle as string;
    },
    /** A held call; its hold ID. */
    async held(tool: string, args: Json, principal: Principal = ALICE, plan: Json = {}): Promise<string> {
      const handle = RULEBOOK.tools[tool]!.needsPlan ? await f.handle(principal, [tool], plan) : undefined;
      const reply = await f.call(principal, tool, { ...args, ...(handle === undefined ? {} : { plan_handle: handle }) });
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    view: (approver: Principal, holdId: string) => gate.approvals.get(approver, holdId),
    async evidence(): Promise<CallerEvidenceRecord[]> {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of memory.scan('evidence/')) if ('principalKey' in (entry.value as object)) out.push(entry.value as CallerEvidenceRecord);
      return out;
    },
  };
  return f;
}

/** The view without its exact parts (`request`, `requesterExact`, `statement`): what a screen renders. */
function displayed(view: HoldView): string {
  const { request: _request, requesterExact: _requesterExact, statement, ...rest } = view;
  return JSON.stringify({ ...rest, facts: statement?.facts });
}

/** Raw invisible characters: BiDi override, C1 NEL, zero-width space. */
const RAW_INVISIBLE = /[\u202e\u0085\u200b]/u;

// ─── VW-1 ─────────────────────────────────────────────────────────────────────

describe('VW-1: the target in full and distinguishable; invisible characters made visible; the goal labelled as the agent\'s', () => {
  it('VW-1: a long target is shown in full, never truncated or hashed: in the facts and in requestDisplay', async () => {
    const f = fixture();
    const account = `acct-${'7'.repeat(600)}`;
    const holdId = await f.held('transfer', { account, amount: 5_000 });
    const view = (await f.view(BOB, holdId))!;
    expect(view.statement!.facts.target).toBe(account);
    expect(view.requestDisplay).toContain(account);
    expect(Object.values(view.statement!.facts).some((v) => typeof v === 'object')).toBe(false);
  });

  it('VW-1: two targets that differ only by an invisible character are shown in full and distinguishably', async () => {
    const f = fixture();
    const plain = await f.held('transfer', { account: 'acct-42', amount: 5_000 });
    const spoof = await f.held('transfer', { account: 'acct-4\u200b2', amount: 5_000 });
    const a = (await f.view(BOB, plain))!;
    const b = (await f.view(BOB, spoof))!;
    expect(a.statement!.facts.target).toBe('acct-42');
    expect(b.statement!.facts.target).toBe('acct-4\\u{200b}2');
    expect(b.requestDisplay).toContain('acct-4\\u{200b}2');
    expect(a.statementDigest).not.toBe(b.statementDigest);
    expect(displayed(b)).not.toMatch(RAW_INVISIBLE);
  });

  it('VW-1: BiDi and C1 characters in the arguments, the goal, the plan\'s targets, the requester and the facts appear as escapes in every display field', async () => {
    const f = fixture();
    const caller = person('person-a', { subject: 'person-a', delegation: Object.freeze([{ subject: 'agent\u202e-1', issuer: ISS }]) });
    const account = 'acct-\u202e99\u0085';
    const holdId = await f.held('transfer', { account, amount: 250_000, memo: 'see \u202eattached\u0085' }, caller, {
      goal: 'refund $5 \u202eonly',
      targets: { transfer: [account] },
    });
    const view = (await f.view(BOB, holdId))!;
    expect(view.statement!.facts.target).toBe('acct-\\u{202e}99\\u{85}');
    expect(view.agentStatement).toBe('refund $5 \\u{202e}only');
    expect(view.plan!.targets.transfer).toEqual(['acct-\\u{202e}99\\u{85}']);
    expect(view.requester!.delegation).toEqual([{ subject: 'agent\\u{202e}-1', issuer: ISS }]);
    expect(view.requesterExact!.delegation).toEqual([{ subject: 'agent\u202e-1', issuer: ISS }]);
    expect(jsonDigest({ salt: view.requesterSalt, requester: view.requesterExact })).toBe(view.statement!.requesterDigest);
    expect(view.requestDisplay).toContain('see \\u{202e}attached\\u{85}');
    expect(view.requestDisplay).toContain('acct-\\u{202e}99\\u{85}');
    expect(displayed(view)).not.toMatch(RAW_INVISIBLE);
    // The exact request stays exact, for recomputing requestDigest.
    expect(view.request).toEqual({ tool: 'transfer', args: { account, amount: 250_000, memo: 'see \u202eattached\u0085' } });
    expect(jsonDigest({ salt: view.requestSalt, request: view.request })).toBe(view.statement!.requestDigest);
  });

  it('VW-1: a goal that disagrees with the amount leaves the facts showing the real amount; the goal is the agent\'s, never a fact', async () => {
    const f = fixture();
    const holdId = await f.held('transfer', { account: 'acct-1', amount: 250_000 }, ALICE, { goal: 'a tiny refund of 5 cents' });
    const view = (await f.view(BOB, holdId))!;
    expect(view.statement!.facts).toMatchObject({ measure: 250_000, unit: 'USD cents', effect: 'transfer', target: 'acct-1' });
    expect(view.agentStatement).toBe('a tiny refund of 5 cents');
    expect(JSON.stringify(view.statement)).not.toContain('tiny refund');
  });
});

// ─── VW-2 ─────────────────────────────────────────────────────────────────────

/** mulberry32: a small seeded generator, so a failing case can be named and replayed. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
const ALPHABET = ['a', 'b', 'z', '0', ' ', '/', 'é', '€', '\u{1f600}', '"', '\\', 'ж'];

describe('VW-2: truncation only shrinks (property test)', () => {
  it('VW-2: truncation never makes the facts bigger; the result is at most 1 KiB or undefined (denied); a mandatory fact is never truncated; only values longer than their truncated form go, longest first', () => {
    const ring = testRing();
    for (let seed = 1; seed <= 600; seed += 1) {
      const next = seeded(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
      const facts: Record<string, string | number | boolean> = {};
      const count = 1 + Math.floor(next() * 12);
      for (let i = 0; i < count; i += 1) {
        const key = `k${i}.${pick(['target', 'effect', 'note', 'x'])}`;
        const kind = next();
        if (kind < 0.7) facts[key] = Array.from({ length: Math.floor(next() * 420) }, () => pick(ALPHABET)).join('');
        else if (kind < 0.85) facts[key] = Math.floor(next() * 1e12);
        else facts[key] = next() < 0.5;
      }
      const mandatory = new Set(Object.keys(facts).filter(() => next() < 0.35));
      const fitted = fitFacts(facts, mandatory, ring);
      const label = `seed ${seed}`;
      const eligible = Object.keys(facts).filter(
        (k) => !mandatory.has(k) && typeof facts[k] === 'string' && bytes(facts[k]) > bytes(truncatedFact(ring, facts[k] as string)),
      );
      if (bytes(facts) <= PERSISTED_LIMITS.factsBytes) {
        expect(fitted, label).toEqual(facts);
        continue;
      }
      if (fitted === undefined) {
        // Denied only when even every eligible value truncated doesn't fit.
        const smallest = { ...facts };
        for (const k of eligible) smallest[k] = truncatedFact(ring, facts[k] as string) as unknown as string;
        expect(bytes(smallest), label).toBeGreaterThan(PERSISTED_LIMITS.factsBytes);
        continue;
      }
      expect(bytes(fitted), label).toBeLessThanOrEqual(PERSISTED_LIMITS.factsBytes);
      expect(bytes(fitted), label).toBeLessThanOrEqual(bytes(facts));
      expect(Object.keys(fitted).sort(), label).toEqual(Object.keys(facts).sort());
      for (const k of mandatory) expect(fitted[k], `${label} ${k}`).toBe(facts[k]);
      const replaced = Object.keys(facts).filter((k) => fitted[k] !== facts[k]);
      for (const k of replaced) {
        expect(eligible, `${label} ${k}`).toContain(k);
        expect(fitted[k], `${label} ${k}`).toEqual(truncatedFact(ring, facts[k] as string));
        const short = fitted[k] as TruncatedFact;
        expect(short.bytes).toBe(Buffer.byteLength(facts[k] as string, 'utf8'));
      }
      // Longest first: every value kept is no longer than every value replaced.
      const kept = eligible.filter((k) => !replaced.includes(k));
      if (kept.length > 0 && replaced.length > 0) {
        expect(Math.max(...kept.map((k) => bytes(facts[k]))), label).toBeLessThanOrEqual(Math.min(...replaced.map((k) => bytes(facts[k]))));
      }
    }
  });

  it('VW-2: with every fact mandatory (hold admission\'s facts), the rule is "unchanged within 1 KiB, else denied"', () => {
    const ring = testRing();
    const small = { target: 'acct-1', effect: 'transfer', measure: 5 };
    expect(fitFacts(small, new Set(Object.keys(small)), ring)).toEqual(small);
    const large = { target: 'x'.repeat(1_100), effect: 'transfer' };
    expect(fitFacts(large, new Set(Object.keys(large)), ring)).toBeUndefined();
    // Not mandatory, the same long value is truncated to fit, and bound by its keyed hash.
    const fitted = fitFacts(large, new Set(['effect']), ring)!;
    expect(fitted.target).toEqual({ truncated: true, hash: truncatedFact(ring, large.target).hash, bytes: 1_100 });
    expect(fitted.effect).toBe('transfer');
  });

  it('VW-2: through hold admission, held facts are within 1 KiB and never truncated; a call whose facts don\'t fit is denied, not held', async () => {
    const f = fixture();
    const handle = await f.handle(ALICE, ['transfer']);
    const next = seeded(42);
    let held = 0;
    let denied = 0;
    for (let i = 0; i < 24; i += 1) {
      const account = `acct-${i}-${'9'.repeat(800 + Math.floor(next() * 400))}`;
      const reply = await answer(f, ALICE, 'transfer', { account, amount: 5_000, plan_handle: handle });
      if (typeof reply === 'object' && reply.status === 'held') {
        held += 1;
        const view = (await f.view(BOB, reply.hold_id as string))!;
        expect(view.statement!.facts.target).toBe(account);
        expect(bytes(view.statement!.facts)).toBeLessThanOrEqual(PERSISTED_LIMITS.factsBytes);
      } else {
        expect(reply).toBe(GENERIC_REFUSAL_TEXT);
        denied += 1;
      }
    }
    const refusals = (await f.evidence()).filter((e) => e.rulesFired.includes('hold.facts_unshowable'));
    expect(refusals).toHaveLength(denied);
    expect(held).toBeGreaterThan(0);
    expect(denied).toBeGreaterThan(0);
  });
});

/** A gate answer that may be the generic refusal's text rather than JSON. */
async function answer(f: ReturnType<typeof fixture>, principal: Principal, tool: string, args: Json): Promise<Json | string> {
  const result = await f.gate.callTool(principal, tool, args, new AbortController().signal);
  const text = textOf(result);
  return text.startsWith('{') ? (JSON.parse(text) as Json) : text.replace(/ \(decision dec_[A-Za-z0-9_-]+\)$/, '');
}

// ─── FU-09 ────────────────────────────────────────────────────────────────────

describe('FU-09: the mixedScript fact', () => {
  it('FU-09: a target mixing Unicode scripts carries mixedScript true; one script does not; an all-Cyrillic look-alike is flagged nonAscii', async () => {
    const f = fixture();
    const cases: [string, boolean, boolean][] = [
      ['prod-db', false, false],
      ['prоd-db', true, true],
      ['прод', false, true],
    ];
    for (const [account, mixed, nonAscii] of cases) {
      const holdId = await f.held('transfer', { account, amount: 5_000 });
      const facts = (await f.view(BOB, holdId))!.statement!.facts;
      expect([account, facts.mixedScript, facts.nonAscii]).toEqual([account, mixed, nonAscii]);
    }
    // A composite target: one mixed part flags the whole target.
    const holdId = await f.held('push', { repo: 'org/app', branch: 'feаture', force: true });
    expect((await f.view(CAROL, holdId))!.statement!.facts).toMatchObject({ mixedScript: true, nonAscii: true });
  });
});

// ─── HV-1 ─────────────────────────────────────────────────────────────────────

describe('HV-1: a composite target is shown as labelled parts, never joined', () => {
  it('HV-1: repo and branch are separate facts labelled by argument; a part containing " / " stays unambiguous', async () => {
    const f = fixture();
    const simple = (await f.view(CAROL, await f.held('push', { repo: 'org/app', branch: 'feature', force: true })))!;
    expect(simple.statement!.facts).toMatchObject({ 'target.repo': 'org/app', 'target.branch': 'feature' });
    expect(simple.statement!.facts).not.toHaveProperty('target');
    // Two calls whose parts would read the same if joined with " / ".
    const left = (await f.view(CAROL, await f.held('push', { repo: 'org / app', branch: 'main', force: true })))!;
    const right = (await f.view(CAROL, await f.held('push', { repo: 'org', branch: 'app / main', force: true })))!;
    expect(left.statement!.facts).toMatchObject({ 'target.repo': 'org / app', 'target.branch': 'main' });
    expect(right.statement!.facts).toMatchObject({ 'target.repo': 'org', 'target.branch': 'app / main' });
    expect(left.statementDigest).not.toBe(right.statementDigest);
    expect(left.requestDisplay).not.toBe(right.requestDisplay);
    for (const view of [simple, left, right]) {
      for (const value of Object.values(view.statement!.facts)) expect(String(value)).not.toMatch(/^org( \/ )?app \/ (main|feature)$/);
      expect(displayed(view)).not.toContain('org / app / main');
    }
  });
});

// ─── The statement, from its one source ────────────────────────────────────────

describe('the statement an approver sees is the one rule AR checks', () => {
  it('rebuilds the persisted digest for a call hold; requestDigest and requesterDigest recompute from the view', async () => {
    const f = fixture();
    const holdId = await f.held('transfer', { account: 'acct-1', amount: 5_000 });
    const view = (await f.view(BOB, holdId))!;
    const record = (await f.memory.get<{ statementDigest: string }>(holdKeyOf(f.content, holdId)))!.value;
    expect(view.statementDigest).toBe(record.statementDigest);
    expect(jsonDigest(view.statement)).toBe(view.statementDigest);
    expect(view.statement).toMatchObject({ v: 0, resource: 'https://gate.example.com/approver', holdId, kind: 'call', tool: 'transfer', approverRole: 'finance', tenant: TENANT });
    expect(jsonDigest({ salt: view.requesterSalt, requester: requesterOf(ALICE) })).toBe(view.statement!.requesterDigest);
    expect(view.requester).toEqual(requesterOf(ALICE));
    expect(view).not.toHaveProperty('requesterExact');
    expect(view.plan).toMatchObject({ tools: ['transfer'], used: { transfer: { calls: 0, measure: 0 } } });
    expect(view.statement!.planScope).toMatchObject({ tools: ['transfer'], expiresAt: view.plan!.expiresAt });
    // The approver echoes the view's digest: the decision is recorded.
    expect(await f.gate.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest: view.statementDigest })).toEqual({ ok: true, status: 'executing' });
  });

  it('requesterExact: a requester that escaping changes also comes exact, and the exact form recomputes requesterDigest; an ordinary requester has none and recomputes it itself', async () => {
    const f = fixture();
    const odd = person('person-\u200ba');
    const holdId = await f.held('transfer', { account: 'acct-1', amount: 5_000 }, odd);
    const view = (await f.view(BOB, holdId))!;
    expect(view.requester).toMatchObject({ subject: 'person-\\u{200b}a', clientId: 'person-\\u{200b}a-app' });
    expect(view.requesterExact).toEqual(requesterOf(odd));
    expect(view.requesterExact).toMatchObject({ subject: 'person-\u200ba', clientId: 'person-\u200ba-app' });
    expect(jsonDigest({ salt: view.requesterSalt, requester: view.requesterExact })).toBe(view.statement!.requesterDigest);
    expect(jsonDigest({ salt: view.requesterSalt, requester: view.requester })).not.toBe(view.statement!.requesterDigest);
    expect(Object.isFrozen(view.requesterExact) && Object.isFrozen(view.requesterExact!.delegation)).toBe(true);
    expect(displayed(view)).not.toMatch(RAW_INVISIBLE);

    // A plan hold by the same caller: the same pair.
    const planHold = (await f.plan(odd, ['transfer'], { limits: { transfer: { max_calls: 25 } } })).hold_id as string;
    const planView = (await f.view(BOB, planHold))!;
    expect(planView.requester!.subject).toBe('person-\\u{200b}a');
    expect(planView.requesterExact!.subject).toBe('person-\u200ba');
    expect(jsonDigest({ salt: planView.requesterSalt, requester: planView.requesterExact })).toBe(planView.statement!.requesterDigest);

    // An ordinary requester: no requesterExact; requester itself recomputes the digest.
    const plain = (await f.view(BOB, await f.held('transfer', { account: 'acct-2', amount: 5_000 })))!;
    expect(plain).not.toHaveProperty('requesterExact');
    expect(jsonDigest({ salt: plain.requesterSalt, requester: plain.requester })).toBe(plain.statement!.requesterDigest);

    // The same visibility as requester: gone once the hold is decided.
    expect(await f.gate.approvals.decide(BOB, holdId, { decision: 'deny', statementDigest: view.statementDigest })).toEqual({ ok: true, status: 'denied' });
    const after = (await f.view(BOB, holdId))!;
    expect(after).not.toHaveProperty('requester');
    expect(after).not.toHaveProperty('requesterExact');
  });

  it('a hold on a tool that needs no plan: no plan, no plan scope, no agent statement', async () => {
    const f = fixture();
    const holdId = await f.held('page_oncall', { text: 'wake up' });
    const view = (await f.view(CAROL, holdId))!;
    expect(view).toMatchObject({ kind: 'call', tool: 'page_oncall', plan: null, status: 'pending' });
    expect(view.statement!.planScope).toBeNull();
    expect(view).not.toHaveProperty('agentStatement');
    expect(jsonDigest(view.statement)).toBe(view.statementDigest);
  });

  it('a plan hold: the plan scope it grants, every required role, the requester, no request; the goal as the agent\'s', async () => {
    const f = fixture();
    const reply = await f.plan(ALICE, ['transfer'], { goal: 'refund \u202ebatch', limits: { transfer: { max_calls: 25 } } });
    expect(reply.status).toBe('held');
    const holdId = reply.hold_id as string;
    // A plan hold for a tool with its own approver role goes to that role (D-18-33).
    expect(await f.view(CAROL, holdId)).toBeUndefined();
    const view = (await f.view(BOB, holdId))!;
    expect(view).toMatchObject({ holdId, kind: 'plan', tool: 'declare_intent', status: 'pending', selfApproval: false });
    expect(view.statement).toMatchObject({ kind: 'plan', approverRole: 'finance', approverRoles: ['finance'], facts: {} });
    expect(view.statement!.planScope!.limits.transfer).toMatchObject({ calls: 25 });
    expect(jsonDigest(view.statement)).toBe(view.statementDigest);
    expect(jsonDigest({ salt: view.requesterSalt, requester: requesterOf(ALICE) })).toBe(view.statement!.requesterDigest);
    expect(view).not.toHaveProperty('request');
    expect(view).not.toHaveProperty('requestDisplay');
    expect(view.plan).toMatchObject({ tools: ['transfer'] });
    expect(view.agentStatement).toBe('refund \\u{202e}batch');
    // Once decided, the sealed request is gone: the status, the digest and the decision remain.
    expect(await f.gate.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest: view.statementDigest })).toEqual({ ok: true, status: 'approved' });
    const after = (await f.view(BOB, holdId))!;
    expect(after).toMatchObject({ status: 'approved', statementDigest: view.statementDigest, decided: { decision: 'approve', approverRole: 'finance' } });
    expect(after).not.toHaveProperty('statement');
    expect(after).not.toHaveProperty('requester');
  });

  it('shows the request and the requester only while pending; a final hold keeps its status, digest, decision and refusal', async () => {
    const f = fixture();
    const holdId = await f.held('transfer', { account: 'acct-1', amount: 5_000 });
    const before = (await f.view(BOB, holdId))!;
    expect(await f.gate.approvals.decide(BOB, holdId, { decision: 'deny', statementDigest: before.statementDigest })).toEqual({ ok: true, status: 'denied' });
    const after = (await f.view(BOB, holdId))!;
    expect(after).toMatchObject({ holdId, status: 'denied', statementDigest: before.statementDigest, decided: { decision: 'deny', approverRole: 'finance' } });
    for (const key of ['statement', 'request', 'requestDisplay', 'requestSalt', 'requester', 'requesterExact', 'requesterSalt']) expect(after).not.toHaveProperty(key);
    // A view built from a verified statement of a hold no longer pending still hides the request.
    const built = holdView({
      holdId,
      kind: 'call',
      tool: 'transfer',
      status: 'executing',
      statementDigest: before.statementDigest,
      statement: before.statement!,
      caller: { principal: ALICE, salt: before.requesterSalt! },
      request: { tool: 'transfer', args: before.request!.args, salt: before.requestSalt! },
      selfApproval: false,
      refusal: 'caller_inactive',
    });
    expect(built).toMatchObject({ status: 'executing', statement: before.statement, refusal: 'caller_inactive', plan: null });
    expect(built).not.toHaveProperty('request');
    expect(built).not.toHaveProperty('requester');
    expect(Object.isFrozen(built)).toBe(true);
  });

  it('leaves out what it can\'t read: a request sealed under a key this copy lacks, or a plan that is gone', async () => {
    const f = fixture();
    const holdId = await f.held('transfer', { account: 'acct-1', amount: 5_000 });
    const planHold = (await f.plan(ALICE, ['transfer'], { limits: { transfer: { max_calls: 25 } } })).hold_id as string;
    const restore = f.swapRequestKey();
    const blind = (await f.view(BOB, holdId))!;
    expect(blind).toMatchObject({ holdId, status: 'pending', plan: null });
    for (const key of ['statement', 'request', 'requester', 'requesterExact']) expect(blind).not.toHaveProperty(key);
    const blindPlan = (await f.view(BOB, planHold))!;
    expect(blindPlan).toMatchObject({ kind: 'plan', status: 'pending' });
    expect(blindPlan).not.toHaveProperty('statement');
    // Their IDs are sealed too: a list from this copy can't name them.
    expect((await f.gate.approvals.list(BOB)).holds).toEqual([]);
    restore();
    expect((await f.view(BOB, holdId))!.statement).toBeDefined();
    // The plan gone: no plan and no statement (its scope can't be shown), the request withheld with it.
    const plans: [string, PlanRecord][] = [];
    for await (const [key, entry] of f.memory.scan('plan/')) plans.push([key, entry.value as PlanRecord]);
    const put: Record<string, null> = {};
    for (const [key] of plans) put[key] = null;
    expect((await f.memory.commit({ put })).ok).toBe(true);
    const orphan = (await f.view(BOB, holdId))!;
    expect(orphan).toMatchObject({ plan: null, status: 'pending' });
    expect(orphan).not.toHaveProperty('statement');
    expect(orphan).not.toHaveProperty('request');
    const orphanPlan = (await f.view(BOB, planHold))!;
    expect(orphanPlan.plan).toBeNull();
    expect(orphanPlan.statement).toBeDefined();
  });
});

// ─── Who sees what: list, get, selfApproval ────────────────────────────────────

describe('list and get: only holds the approver may decide (rule AR rules 1 to 3); the self-approval flag', () => {
  it('another role, another tenant, the caller, a static approver and no usable principal all see nothing; an unknown ID reads undefined', async () => {
    const f = fixture();
    const holdId = await f.held('transfer', { account: 'acct-1', amount: 5_000 });
    expect((await f.view(BOB, holdId))?.holdId).toBe(holdId);
    const elsewhere = person('person-b', { tenant: 'corp/t2' });
    const staticBob = testPrincipal({ kind: 'static', issuer: 'static', subject: 'person-b', tenant: TENANT });
    // No usable principal: null, and a malformed one (an unfrozen copy of BOB is usable since 20-RV-2, m8).
    for (const who of [CAROL, ALICE, elsewhere, staticBob, null as unknown as Principal, { ...BOB, subject: '' } as Principal]) {
      expect(await f.view(who, holdId)).toBeUndefined();
      expect((await f.gate.approvals.list(who)).holds).toEqual([]);
    }
    expect(await f.view(BOB, 'hold_unknown')).toBeUndefined();
    expect(await f.view(BOB, 7 as unknown as string)).toBeUndefined();
    // With the developer approver enabled, a static approver in the tenant with the role sees it.
    const g = fixture({ developerApprover: true });
    const id = await g.held('transfer', { account: 'acct-1', amount: 5_000 });
    const staticFinance = testPrincipal({ kind: 'static', issuer: 'static', subject: 'person-b', tenant: TENANT, userKey: '["static","b"]' });
    expect((await g.view(staticFinance, id))?.holdId).toBe(id);
  });

  it('selfApproval: true when this approver would be refused as a self-approval, false when the rulebook allows it for the role', async () => {
    const sameAlice = person('person-a-finance', { userKey: ALICE.userKey });
    const f = fixture();
    const holdId = await f.held('transfer', { account: 'acct-1', amount: 5_000 });
    expect((await f.view(sameAlice, holdId))!.selfApproval).toBe(true);
    expect((await f.view(BOB, holdId))!.selfApproval).toBe(false);
    expect(await f.gate.approvals.decide(sameAlice, holdId, { decision: 'approve', statementDigest: (await f.view(BOB, holdId))!.statementDigest })).toEqual({
      ok: false,
      reason: 'self_approval',
    });
    const g = fixture({ selfApprovalRoles: new Set(['finance']) });
    const id = await g.held('transfer', { account: 'acct-1', amount: 5_000 });
    expect((await g.view(sameAlice, id))!.selfApproval).toBe(false);
  });

  it('list filters by status, pages with a cursor (default 50, at most 100), refuses a status that isn\'t one, and drops holds past their tombstone', async () => {
    const f = fixture();
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(await f.held('transfer', { account: `acct-${i}`, amount: 5_000 }));
    expect(HOLD_PAGE).toBe(50);
    expect(HOLD_PAGE_MAX).toBe(100);
    const all = await f.gate.approvals.list(BOB, { limit: 2.5 });
    expect(all.holds).toHaveLength(3);
    const page = await f.gate.approvals.list(BOB, { limit: 1 });
    expect(page.holds).toHaveLength(1);
    expect(typeof page.next).toBe('string');
    const rest = await f.gate.approvals.list(BOB, { limit: 1_000, cursor: page.next! });
    expect([...page.holds, ...rest.holds].map((h) => h.holdId).sort()).toEqual([...ids].sort());
    expect((await f.gate.approvals.list(BOB, { status: 'denied' })).holds).toEqual([]);
    expect((await f.gate.approvals.list(BOB, { status: 'pending' })).holds).toHaveLength(3);
    await expect(f.gate.approvals.list(BOB, { status: 'asleep' as never })).rejects.toThrow(TypeError);
    await expect(f.gate.approvals.list(BOB, { status: 7 as never })).rejects.toThrow(
      'MCPack: a hold list filter\'s status must be a hold status, such as "pending".',
    );
    // Denied, then past the tombstone (result retention and the plan's expiry plus the margin): gone.
    const digest = (await f.view(BOB, ids[0]!))!.statementDigest;
    expect((await f.gate.approvals.decide(BOB, ids[0]!, { decision: 'deny', statementDigest: digest })).ok).toBe(true);
    expect((await f.gate.approvals.list(BOB, { status: 'denied' })).holds.map((h) => h.holdId)).toEqual([ids[0]]);
    f.advance(30 * 86_400 * 1000);
    expect((await f.gate.approvals.list(BOB, { status: 'denied' })).holds).toEqual([]);
    expect(await f.view(BOB, ids[0]!)).toBeUndefined();
  });

  it('the generic refusal answers a held call whose target is unreadable, so no view exists for it', async () => {
    const f = fixture();
    const handle = await f.handle(ALICE, ['transfer']);
    expect(await answer(f, ALICE, 'transfer', { account: '', amount: 5_000, plan_handle: handle })).toBe(GENERIC_REFUSAL_TEXT);
    expect((await f.gate.approvals.list(BOB)).holds).toEqual([]);
  });
});
