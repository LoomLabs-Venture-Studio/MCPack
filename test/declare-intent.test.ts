/**
 * declare_intent and the plan store (18-08; ADR-003 §1, §3; D-18-01,
 * D-18-16, D-18-33, D-18-35): the surface (DI-1, DI-3), call_tool parity is in
 * call-tool.test.ts (DI-2), plan_handle advertised (DI-4), one lookup path for
 * unknown and foreign handles (PH-2, text and shape; the timing part is the
 * separate statistical job test/harness/ph2-timing.ts), secret caps (PH-5),
 * role cap tables and the plan-hold approver (DI-9), composite targets
 * (DI-10) and per-tool limits (DI-8).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { ADMISSION_TRIES } from '../src/plans/admission-line.js';
import { DECLARE_INTENT_DEFINITION, parsePlanRequest, PLAN_HELD_TEXT } from '../src/plans/declare.js';
import type { PlanHoldRecord, PlanRecord } from '../src/plans/plan-store.js';
import { createPlanStore, DEFAULT_PLAN_EXPIRES_SECONDS } from '../src/plans/plan-store.js';
import { GENERIC_REFUSAL_TEXT, PLAN_HINT_TEXTS, PLAN_REQUIRED_TEXT } from '../src/pipeline/refusals.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord, CommitBatch, StateStore } from '../src/state/store.js';
import type { PipelineHooks } from '../src/pipeline/stages.js';
import { isFencedBatch, isOrdinaryBatch } from '../src/evidence/buffer.js';
import { JournalFailedError } from '../src/journal/fileops.js';
import { UNAVAILABLE_TEXT } from '../src/pipeline/refusals.js';
import { quotaFixture } from './support/counting-upstream.js';
import { connectGate, testPrincipal } from './support/gate-harness.js';

// ─── Fixture ────────────────────────────────────────────────────────────────────

const AGENT = testPrincipal({ subject: 'agent-1' });
const AGENT_OTHER = testPrincipal({ subject: 'agent-2' });
const OPS = testPrincipal({ subject: 'ops-1' });
const ROLE_BY_SUBJECT = new Map([
  ['agent-1', 'agent'],
  ['agent-2', 'agent'],
  ['ops-1', 'ops'],
]);

const SCHEMAS: Record<string, StrictSchema> = {
  delete_rows: { type: 'object', properties: { table: { type: 'string' }, rows: { type: 'integer' } }, required: ['table', 'rows'] },
  send_email: {
    type: 'object',
    properties: { to: { type: 'array', items: { type: 'string' } }, subject: { type: 'string' } },
    required: ['to'],
  },
  push_branch: { type: 'object', properties: { repo: { type: 'string' }, branch: { type: 'string' } }, required: ['repo', 'branch'] },
  read_rows: { type: 'object', properties: { table: { type: 'string' } } },
  wipe: { type: 'object', properties: {} },
  hidden_tool: { type: 'object', properties: {} },
};
const NAMES = Object.keys(SCHEMAS);
const AGENT_TOOLS = ['delete_rows', 'send_email', 'push_branch', 'read_rows', 'wipe'];
const ROLES = {
  agent: { tools: AGENT_TOOLS },
  ops: { tools: AGENT_TOOLS },
  lead: { tools: '*' as const },
  'mail-admin': { tools: [] },
  'platform-lead': { tools: [] },
  'ops-lead': { tools: [] },
};

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    delete_rows: {
      needsPlan: true,
      measure: { arg: 'rows', unit: 'rows' },
      target: { arg: 'table', canonicalise: ['trim', 'casefold'], pattern: '[a-z_]+' },
    },
    send_email: {
      needsPlan: true,
      measure: { arg: 'to', of: 'length', unit: 'emails' },
      target: { arg: 'to', each: true, canonicalise: ['trim', 'casefold'], pattern: '[^@\\s]+@[^@\\s]+' },
      effect: 'send email',
      hold: { approverRole: 'mail-admin', approvalThreshold: 1000 },
    },
    push_branch: {
      needsPlan: true,
      target: { arg: ['repo', 'branch'], canonicalise: ['trim'], pattern: ['[a-z0-9-]+', '[A-Za-z0-9/._-]+'], sensitive: true, onVariant: 'forward' },
    },
    read_rows: { needsPlan: false },
    wipe: { needsPlan: true, forbiddenFor: ['agent'] },
    hidden_tool: { needsPlan: true },
  },
  planApproverRole: 'platform-lead',
  planCaps: {
    '*': { tools: { delete_rows: { calls: 5, measure: 100 }, send_email: { calls: 3, measure: 10 } }, maxExpiresInSeconds: 3600 },
    ops: { tools: { delete_rows: { calls: 50, measure: 1000 } }, maxExpiresInSeconds: 7200, aboveCapPerDay: 5, planApproverRole: 'ops-lead' },
  },
};

interface Fixture {
  readonly gate: Gate;
  readonly store: MemoryStateStore;
  readonly ran: string[];
  declare(principal: Principal, args: unknown): Promise<CallToolResult>;
  call(principal: Principal, tool: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

const engines: MCPackEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.destroy();
  vi.useRealTimers();
});

/** The memory store behind a plain object, so a test can spy on its methods. */
function spyableStore(): MemoryStateStore {
  // The gate runs on the store's gate clock (R1-B-7); reading Date.now late lets a test move it with fake timers.
  const inner = createMemoryStateStore({ clock: createGateClock({ wall: () => Date.now() }) });
  return {
    durability: inner.durability,
    sharing: inner.sharing,
    clock: inner.clock,
    open: () => inner.open(),
    getMany: inner.getMany,
    get: (key, opts) => inner.get(key, opts),
    commit: (batch, opts) => inner.commit(batch, opts),
    scan: (prefix, opts) => inner.scan(prefix, opts),
    close: () => inner.close(),
  };
}

function fixture(rulebook: Rulebook = RULEBOOK, extra: { readonly wrap?: (store: MemoryStateStore) => StateStore; readonly hooks?: PipelineHooks } = {}): Fixture {
  const ran: string[] = [];
  const tools: BuildToolDefinition[] = NAMES.map((name) => ({
    name,
    description: `${name.replace('_', ' ')} tool`,
    inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
    handler: (args) => {
      ran.push(`${name} ${JSON.stringify(args)}`);
      return `ran ${name}`;
    },
  }));
  const { backend, toolDefinitions } = createBuildBackend(tools);
  const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(rulebook, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  engines.push(engine);
  const store = spyableStore();
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: (p) => ROLE_BY_SUBJECT.get(p.subject),
    backend,
    toolNames: new Set(NAMES),
    serverInfo: { name: 'declare-test', version: '0.0.0' },
    schemas: new Map(Object.entries(SCHEMAS)),
    rulebook: rb,
    policyHash: policyHash(rb),
    store: extra.wrap === undefined ? store : extra.wrap(store),
    ...(extra.hooks === undefined ? {} : { hooks: extra.hooks }),
  });
  const signal = new AbortController().signal;
  return {
    gate,
    store,
    ran,
    declare: (principal, args) => gate.callTool(principal, 'declare_intent', args, signal),
    call: (principal, tool, args) => gate.callTool(principal, tool, args, signal),
  };
}

const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;
const bodyOf = (result: CallToolResult): Record<string, unknown> => JSON.parse(textOf(result)) as Record<string, unknown>;
const norm = (text: string): string => text.replace(/dec_[A-Za-z0-9_-]{22}/g, 'dec_X');
const PLAN_DENIED = 'Plan denied. (decision dec_X)';

async function records<T>(store: MemoryStateStore, prefix: string): Promise<T[]> {
  const out: T[] = [];
  for await (const [, entry] of store.scan(prefix)) out.push(entry.value as T);
  return out;
}

const hint = (key: keyof typeof PLAN_HINT_TEXTS): string => `${PLAN_HINT_TEXTS[key]} (decision dec_X)`;

// ─── DI-1, DI-3, DI-4 ───────────────────────────────────────────────────────────

describe('declare_intent: the surface', () => {
  it('DI-1: tools/list is search_tools, declare_intent and call_tool for every caller', async () => {
    const { gate } = fixture();
    for (const principal of [AGENT, OPS, testPrincipal({ subject: 'nobody' })]) {
      const client = await connectGate(gate, principal);
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
      expect(tools[1]).toEqual(DECLARE_INTENT_DEFINITION);
      await client.close();
    }
    expect(JSON.stringify(DECLARE_INTENT_DEFINITION)).toContain("measure, in the tool's unit");
    expect(DECLARE_INTENT_DEFINITION.description).toContain('Give max_calls for every tool: a plan without it may be denied.');
    expect(Object.isFrozen(DECLARE_INTENT_DEFINITION.inputSchema)).toBe(true);
  });

  it('DI-3: the server advertises tools.listChanged and sends notifications/tools/list_changed once the client is initialised', async () => {
    const { gate } = fixture();
    const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
    const server = gate.newServer(AGENT);
    await server.connect(serverEnd);
    const client = new Client({ name: 'di-3', version: '0.0.0' });
    const seen: string[] = [];
    client.setNotificationHandler('notifications/tools/list_changed', (n) => {
      seen.push(n.method);
    });
    await client.connect(clientEnd);
    await vi.waitFor(() => expect(seen).toEqual(['notifications/tools/list_changed']));
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
    await client.close();
    await server.close();
  });

  it('DI-3: a server whose push fails (closed connection) swallows the error', async () => {
    const { gate } = fixture();
    const server = gate.newServer(AGENT);
    const send = vi.spyOn(server, 'sendToolListChanged').mockRejectedValue(new Error('closed'));
    server.oninitialized?.();
    expect(send).toHaveBeenCalledTimes(1);
    await Promise.resolve();
  });

  it('DI-4: search_tools advertises plan_handle in the schemas of tools that need a plan, and only those', async () => {
    const { gate } = fixture();
    const client = await connectGate(gate, AGENT);
    const found = (await client.search({ tools: ['delete_rows', 'read_rows'] })) as {
      tools: { name: string; schema: { inputSchema: { properties: Record<string, unknown> } } }[];
    };
    const byName = new Map(found.tools.map((r) => [r.name, r.schema]));
    expect(byName.get('delete_rows')!.inputSchema.properties).toHaveProperty('plan_handle');
    expect(byName.get('read_rows')!.inputSchema.properties).not.toHaveProperty('plan_handle');
    // The same object on a second search: built once; the stored schema keeps no plan_handle.
    const again = (await client.search({ query: 'delete rows', detail: 'full' })) as typeof found;
    expect(again.tools.find((r) => r.name === 'delete_rows')!.schema.inputSchema.properties).toHaveProperty('plan_handle');
    await client.close();
  });

  it('DI-4: without a rulebook no schema advertises plan_handle, and a plan for any visible tool is approved', async () => {
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    const { backend, toolDefinitions } = createBuildBackend(
      NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'], handler: () => 'ok' })),
    );
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: (p) => ROLE_BY_SUBJECT.get(p.subject), backend, toolNames: new Set(NAMES),
      serverInfo: { name: 'x', version: '0' },
    });
    const client = await connectGate(gate, AGENT);
    const found = (await client.search({ tools: ['delete_rows'] })) as { tools: { schema: { inputSchema: { properties: object } } }[] };
    expect(found.tools[0]!.schema.inputSchema.properties).not.toHaveProperty('plan_handle');
    const result = await client.callTool('declare_intent', { goal: 'g', tools: ['delete_rows'] });
    expect(bodyOf(result).status).toBe('approved');
    // Nothing is gated without a rulebook, so no expiry cap is judged (D-18-41): the same answer for any expiry.
    const long = await client.callTool('declare_intent', { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 7200 });
    expect(bodyOf(long).status).toBe('approved');
    await client.close();
  });
});

// ─── Request validation ─────────────────────────────────────────────────────────

describe('declare_intent: strict request validation', () => {
  it.each<[string, unknown]>([
    ['not an object', 'x'],
    ['an unknown key', { goal: 'g', tools: ['delete_rows'], extra: 1 }],
    ['no tools', { goal: 'g', tools: [] }],
    ['duplicate tools', { goal: 'g', tools: ['delete_rows', 'delete_rows'] }],
    ['11 tools', { goal: 'g', tools: Array.from({ length: 11 }, (_, i) => `t${i}`) }],
    ['a non-string tool', { goal: 'g', tools: [1] }],
    ['a goal over 500 characters', { goal: 'x'.repeat(501), tools: ['delete_rows'] }],
    ['a goal that is not a string', { goal: 5, tools: ['delete_rows'] }],
    ['limits for an unnamed tool', { goal: 'g', tools: ['delete_rows'], limits: { send_email: { max_calls: 1 } } }],
    ['a non-integer limit', { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 1.5 } } }],
    ['a zero max_calls', { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 0 } } }],
    ['a negative max_measure', { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: -1 } } }],
    ['an unknown limit key', { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_amount: 1 } } }],
    ['limits not an object', { goal: 'g', tools: ['delete_rows'], limits: [] }],
    ['a limit not an object', { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: 3 } }],
    ['expiry of 0', { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 0 }],
    ['targets for an unnamed tool', { goal: 'g', tools: ['delete_rows'], targets: { send_email: ['a@b'] } }],
    ['11 targets', { goal: 'g', tools: ['delete_rows'], targets: { delete_rows: Array.from({ length: 11 }, () => 'orders') } }],
    ['an empty target list', { goal: 'g', tools: ['delete_rows'], targets: { delete_rows: [] } }],
    ['a target over 128 bytes', { goal: 'g', tools: ['delete_rows'], targets: { delete_rows: ['é'.repeat(65)] } }],
    ['a numeric target', { goal: 'g', tools: ['delete_rows'], targets: { delete_rows: [5] } }],
    ['an empty composite', { goal: 'g', tools: ['push_branch'], targets: { push_branch: [[]] } }],
    ['targets not an object', { goal: 'g', tools: ['delete_rows'], targets: 'orders' }],
    ['targets not a list', { goal: 'g', tools: ['delete_rows'], targets: { delete_rows: 'orders' } }],
    ['an accessor goal', Object.defineProperty({ tools: ['delete_rows'] }, 'goal', { get: () => 'g', enumerable: true })],
    ['a symbol key', { goal: 'g', tools: ['delete_rows'], [Symbol('s')]: 1 }],
    ['an accessor inside limits', { goal: 'g', tools: ['delete_rows'], limits: Object.defineProperty({}, 'delete_rows', { get: () => ({}), enumerable: true }) }],
    ['an accessor inside a limit', { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: Object.defineProperty({}, 'max_calls', { get: () => 1, enumerable: true }) } }],
    ['an accessor inside targets', { goal: 'g', tools: ['delete_rows'], targets: Object.defineProperty({}, 'delete_rows', { get: () => ['x'], enumerable: true }) }],
  ])('a request with %s is denied with the fixed text', async (_label, args) => {
    const { declare, store } = fixture();
    expect(parsePlanRequest(args)).toBeUndefined();
    expect(norm(textOf(await declare(AGENT, args)))).toBe(PLAN_DENIED);
    expect(await records(store, 'plan/')).toEqual([]);
    const evidence = await records<CallerEvidenceRecord>(store, 'evidence/');
    expect(evidence.map((e) => e.rulesFired)).toEqual([['plan.invalid_request']]);
  });

  it('a well-formed request parses into a frozen copy', () => {
    const request = parsePlanRequest({
      goal: 'g',
      tools: ['delete_rows', 'push_branch'],
      limits: { delete_rows: { max_calls: 1, max_measure: 0 } },
      expires_in_seconds: 60,
      targets: { delete_rows: ['orders'], push_branch: [['repo', 'main']] },
    });
    expect(request).toEqual({
      goal: 'g',
      tools: ['delete_rows', 'push_branch'],
      limits: { delete_rows: { max_calls: 1, max_measure: 0 } },
      expires_in_seconds: 60,
      targets: { delete_rows: ['orders'], push_branch: [['repo', 'main']] },
    });
    expect(Object.isFrozen(request)).toBe(true);
  });

  it.each<[string, Principal, unknown]>([
    ['a tool the role cannot see', AGENT, { goal: 'g', tools: ['delete_rows', 'hidden_tool'] }],
    ['an unknown tool', AGENT, { goal: 'g', tools: ['no_such_tool'] }],
    ['a forbidden tool', AGENT, { goal: 'g', tools: ['wipe'] }],
    ['max_measure for a tool without a measure', AGENT, { goal: 'g', tools: ['push_branch'], limits: { push_branch: { max_measure: 1 } }, targets: { push_branch: [['r', 'main']] } }],
    ['targets for a tool without a target', OPS, { goal: 'g', tools: ['read_rows'], targets: { read_rows: ['x'] } }],
  ])('TM-19: naming %s gets the generic Plan denied, which names no tool', async (_label, principal, args) => {
    const { declare, store } = fixture();
    const text = textOf(await declare(principal, args));
    expect(norm(text)).toBe(PLAN_DENIED);
    for (const name of NAMES) expect(norm(text)).not.toContain(name);
    expect(await records(store, 'plan/')).toEqual([]);
  });

  it('a caller without a usable principal gets Unknown tool for declare_intent, directly and through call_tool', async () => {
    const { gate } = fixture();
    const signal = new AbortController().signal;
    const expected = { content: [{ type: 'text', text: 'Unknown tool: declare_intent' }], isError: true };
    expect(await gate.callTool(undefined, 'declare_intent', { goal: 'g', tools: ['delete_rows'] }, signal)).toEqual(expected);
    expect(
      await gate.callTool(null, 'call_tool', { name: 'declare_intent', arguments: { goal: 'g', tools: ['delete_rows'] } }, signal),
    ).toEqual(expected);
  });
});

// ─── PH-2 (text and shape) ──────────────────────────────────────────────────────

describe('PH-2: unknown, compacted and foreign handles share one path', () => {
  it('PH-2: a garbage handle, a compacted plan\'s handle and another principal\'s live handle give byte-identical answers, with one store read each', async () => {
    const { declare, call, store, gate } = fixture();
    const mine = bodyOf(await declare(AGENT, { goal: 'mine', tools: ['delete_rows'] })).plan_handle as string;
    const theirs = bodyOf(await declare(AGENT_OTHER, { goal: 'theirs', tools: ['delete_rows'] })).plan_handle as string;
    // Compact "mine" away: delete its plan record (records name no raw principal, so find it by goal).
    const keys: string[] = [];
    for await (const [key, entry] of store.scan('plan/')) {
      if ((entry.value as PlanRecord).goal === 'mine') keys.push(key);
    }
    expect(keys).toHaveLength(1);
    expect((await store.commit({ put: { [keys[0]!]: null } })).ok).toBe(true);

    const get = vi.spyOn(store, 'get');
    const answers: string[] = [];
    const reads: number[] = [];
    for (const handle of ['pln_garbage', 'not even a handle', mine, theirs]) {
      get.mockClear();
      const result = await call(AGENT, 'delete_rows', { table: 'orders', rows: 1, plan_handle: handle });
      answers.push(norm(JSON.stringify(result)));
      reads.push(get.mock.calls.filter(([key]) => String(key).startsWith('plan/')).length);
    }
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toBe(JSON.stringify({ content: [{ type: 'text', text: hint('invalid') }], isError: true }));
    expect(reads).toEqual([1, 1, 1, 1]);
    // The owner's own live handle still works.
    const owner = await gate.callTool(AGENT_OTHER, 'delete_rows', { table: 'orders', rows: 1, plan_handle: theirs }, new AbortController().signal);
    expect(textOf(owner)).toBe('ran delete_rows');
  });

  it('PH-2: a non-string plan_handle is "not valid", and a call without one gets PLAN_REQUIRED', async () => {
    const { call } = fixture();
    expect(norm(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 1, plan_handle: 5 })))).toBe(hint('invalid'));
    expect(norm(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 1 })))).toBe(`${PLAN_REQUIRED_TEXT} (decision dec_X)`);
  });
});

// ─── Plan checks 2 to 5 ─────────────────────────────────────────────────────────

describe('plan checks', () => {
  it('a held plan answers "waiting for approval"; a closed one "not valid"; a changed policy and an expired plan "expired"; a tool outside the plan "not in the plan"', async () => {
    const { declare, call, store } = fixture();
    const held = bodyOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 6 } } }));
    expect(held.status).toBe('held');
    expect(held.message).toBe(PLAN_HELD_TEXT);
    expect(String(held.hold_id)).toMatch(/^hold_[A-Za-z0-9_-]{32}$/);
    expect(norm(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 1, plan_handle: held.plan_handle })))).toBe(hint('pending'));

    const handle = bodyOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 60 })).plan_handle as string;
    expect(norm(textOf(await call(AGENT, 'send_email', { to: ['a@b'], plan_handle: handle })))).toBe(hint('not_in_plan'));

    // Rewrite the record: closed, then another policy hash.
    const entries: [string, PlanRecord, number][] = [];
    for await (const [key, entry] of store.scan('plan/')) {
      const plan = entry.value as PlanRecord;
      if (plan.status === 'approved') entries.push([key, plan, entry.version]);
    }
    const [key, plan, version] = entries[0]!;
    await store.commit({ expect: { [key]: version }, put: { [key]: { ...plan, status: 'closed' } } });
    expect(norm(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 1, plan_handle: handle })))).toBe(hint('invalid'));
    const v2 = (await store.get<PlanRecord>(key))!.version;
    await store.commit({ expect: { [key]: v2 }, put: { [key]: { ...plan, policyHash: 'sha384:other' } } });
    expect(norm(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 1, plan_handle: handle })))).toBe(hint('expired'));

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    const v3 = (await store.get<PlanRecord>(key))!.version;
    await store.commit({ expect: { [key]: v3 }, put: { [key]: plan } });
    expect(norm(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 1, plan_handle: handle })))).toBe(hint('expired'));
  });
});

describe('plans written before 21A (21A-16b; draft 4, A-26)', () => {
  it('a v: 1 plan the first start missed is refused plan.legacy with the expired hint, before the tool-in-plan check; the same plan at v: 2 is used; a v: 1 plan hold and plan are ended by the pass with their records', async () => {
    const { declare, call, store, gate } = fixture();
    const handle = bodyOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 60 })).plan_handle as string;
    const held = bodyOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 6 } } }));
    expect(held.status).toBe('held');
    const rewrite = async (patch: Record<string, unknown>, only: (plan: PlanRecord) => boolean): Promise<void> => {
      for await (const [key, entry] of store.scan('plan/')) {
        if (only(entry.value as PlanRecord)) await store.commit({ expect: { [key]: entry.version }, put: { [key]: { ...(entry.value as object), ...patch } } });
      }
    };
    const approved = (plan: PlanRecord): boolean => plan.status === 'approved';
    await rewrite({ v: 1 }, approved);
    // A tool the plan doesn't name still reads `expired` first: the legacy check precedes the tool check.
    expect(norm(textOf(await call(AGENT, 'send_email', { to: ['a@b'], plan_handle: handle })))).toBe(hint('expired'));
    expect(norm(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 1, plan_handle: handle })))).toBe(hint('expired'));
    const denied = (await records<{ phase: string; rulesFired: string[] }>(store, 'evidence/')).filter((r) => r.phase === 'denied');
    expect(denied.map((r) => r.rulesFired)).toEqual([['plan.legacy'], ['plan.legacy']]);
    await rewrite({ v: 2 }, approved);
    expect(norm(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 1, plan_handle: handle })))).toBe('ran delete_rows');

    // The pass: the held plan (pending) and its hold, both written by the earlier code.
    await rewrite({ v: 1 }, () => true);
    for await (const [key, entry] of store.scan('hold/')) await store.commit({ expect: { [key]: entry.version }, put: { [key]: { ...(entry.value as object), v: 1 } } });
    expect(await gate.legacyPass()).toEqual({ holds: 0, planHolds: 1, plans: 2 });
    expect((await records<PlanRecord>(store, 'plan/')).map((p) => p.status)).toEqual(['closed', 'closed']);
    const evidence = await records<{ phase: string; rulesFired: string[]; planId: string | null }>(store, 'evidence/');
    expect(evidence.filter((r) => r.phase === 'plan' && r.rulesFired[0] === 'plan.legacy')).toHaveLength(2);
    expect(evidence.filter((r) => r.phase === 'expired').map((r) => r.rulesFired)).toEqual([['plan.legacy']]);
  });
});

// ─── PH-5 ───────────────────────────────────────────────────────────────────────

/** Every number in a JSON value. */
function numbersIn(value: unknown, out: number[] = []): number[] {
  if (typeof value === 'number') out.push(value);
  else if (Array.isArray(value)) for (const v of value) numbersIn(v, out);
  else if (typeof value === 'object' && value !== null) for (const v of Object.values(value)) numbersIn(v, out);
  return out;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('PH-5: the caps are secret', () => {
  it('PH-5: a plan with no limits, and one with only max_calls, are approved with no limit in the reply the agent did not send', async () => {
    const { declare } = fixture();
    const none = bodyOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'] }));
    expect(none.status).toBe('approved');
    expect(Object.keys(none)).toEqual(['status', 'plan_handle', 'tools', 'expires_at']);
    expect(numbersIn(none)).toEqual([]);
    const calls = bodyOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 2 } } }));
    expect(calls.limits).toEqual({ delete_rows: { max_calls: 2 } });
    expect(numbersIn(calls)).toEqual([2]);
    expect(String(none.plan_handle)).toMatch(/^pln_[A-Za-z0-9_-]{32}$/);
  });

  it('PH-5: over 300 random requests, no reply carries a number the request did not', async () => {
    const { declare } = fixture();
    const next = mulberry32(0x18080005);
    const principals = [AGENT, OPS, AGENT_OTHER];
    const statuses = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const tools = ['delete_rows', 'send_email'].filter(() => next() < 0.7);
      if (tools.length === 0) tools.push('delete_rows');
      const limits: Record<string, Record<string, number>> = {};
      for (const tool of tools) {
        const l: Record<string, number> = {};
        if (next() < 0.5) l.max_calls = 1 + Math.floor(next() * 60);
        if (next() < 0.5) l.max_measure = Math.floor(next() * 1200);
        if (Object.keys(l).length > 0) limits[tool] = l;
      }
      const request: Record<string, unknown> = { goal: `goal ${i}`, tools };
      if (Object.keys(limits).length > 0) request.limits = limits;
      if (next() < 0.3) request.expires_in_seconds = 1 + Math.floor(next() * 7200);
      const principal = principals[Math.floor(next() * principals.length)]!;
      const reply = await declare(principal, request);
      const sent = new Set(numbersIn(request));
      const text = textOf(reply);
      if (reply.isError === true) {
        expect(norm(text)).toBe(PLAN_DENIED);
        statuses.add('denied');
        continue;
      }
      const body = JSON.parse(text) as Record<string, unknown>;
      statuses.add(String(body.status));
      for (const n of numbersIn(body)) expect(sent.has(n), `${i}: ${text}`).toBe(true);
      // No cap value appears as text either (handles and the expiry instant are random or clock text).
      const bare = text.replace(/"(plan_handle|hold_id|expires_at)":"[^"]*"/g, '');
      for (const cap of [5, 100, 3, 10, 50, 1000, 3600, 7200]) {
        if (!sent.has(cap)) expect(bare, `${i}`).not.toMatch(new RegExp(`[^0-9]${cap}[^0-9]`));
      }
    }
    expect([...statuses].sort()).toEqual(['approved', 'denied', 'held']);
  });
});

// ─── DI-9 ───────────────────────────────────────────────────────────────────────

describe('DI-9: role cap tables and the plan-hold approver (D-18-33)', () => {
  it('DI-9: a role table overrides "*" per tool; a tool missing from it falls back to "*"; a tool in neither is always plan-held', async () => {
    const { declare } = fixture();
    const status = async (p: Principal, req: unknown) => bodyOf(await declare(p, req)).status;
    // delete_rows: ops' own table (50 calls), agent's '*' table (5 calls).
    expect(await status(OPS, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 40 } } })).toBe('approved');
    expect(await status(AGENT, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 40 } } })).toBe('held');
    expect(await status(OPS, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 1001 } } })).toBe('held');
    // send_email is not in ops' table: '*' applies (3 calls).
    expect(await status(OPS, { goal: 'g', tools: ['send_email'], limits: { send_email: { max_calls: 3 } } })).toBe('approved');
    expect(await status(OPS, { goal: 'g', tools: ['send_email'], limits: { send_email: { max_calls: 4 } } })).toBe('held');
    // push_branch is in neither table: held even for one call.
    const one = { goal: 'g', tools: ['push_branch'], limits: { push_branch: { max_calls: 1 } }, targets: { push_branch: [['repo', 'main']] } };
    expect(await status(OPS, one)).toBe('held');
    // Expiry: ops may ask for 7200 s, the '*' table only 3600 s.
    expect(await status(OPS, { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 7200 })).toBe('approved');
    expect(await status(OPS, { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 7201 })).toBe('held');
  });

  it('DI-9: a plan hold for a tool without `hold` goes to planApproverRole or the role\'s override; a tool with `hold` to its own approver', async () => {
    const { declare, store } = fixture();
    await declare(AGENT, { goal: 'a', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 6 } } });
    await declare(OPS, { goal: 'b', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 60 } } });
    await declare(AGENT_OTHER, { goal: 'c', tools: ['send_email'], limits: { send_email: { max_calls: 9 } } });
    await declare(OPS, { goal: 'd', tools: ['delete_rows', 'send_email'], limits: { delete_rows: { max_calls: 60 }, send_email: { max_calls: 9 } } });
    const holds = await records<PlanHoldRecord>(store, 'hold/');
    const byGoal = new Map<string, PlanHoldRecord>();
    const plans = new Map<string, PlanRecord>();
    for await (const [key, entry] of store.scan('plan/')) plans.set(key, entry.value as PlanRecord);
    for (const hold of holds) byGoal.set(plans.get(hold.planKey)!.goal, hold);
    expect(byGoal.get('a')!.approverRole).toBe('platform-lead');
    expect(byGoal.get('b')!.approverRole).toBe('ops-lead');
    expect(byGoal.get('c')!.approverRole).toBe('mail-admin');
    expect(byGoal.get('d')!.approverRoles).toEqual(['ops-lead', 'mail-admin']);
    for (const hold of holds) {
      expect(hold.status).toBe('pending');
      expect(hold.kind).toBe('plan');
      expect(hold.countsUntil - hold.createdAt).toBeGreaterThanOrEqual(15 * 60 * 1000);
    }
    // Each hold was written with its hold.created outbox entry.
    const events = await records<{ type: string; kind: string }>(store, 'outbox/');
    expect(events).toHaveLength(4);
    expect(events.every((e) => e.type === 'hold.created' && e.kind === 'plan')).toBe(true);
  });
});

// ─── DI-10 ──────────────────────────────────────────────────────────────────────

describe('DI-10: composite targets on the wire are string[]', () => {
  it('DI-10: a composite target is a list of parts, stored as its canonical JSON array and kept apart per part', async () => {
    const { declare, store, call } = fixture();
    const request = {
      goal: 'push',
      tools: ['push_branch'],
      limits: { push_branch: { max_calls: 1 } },
      targets: { push_branch: [[' repo-a ', 'main'], ['repo-b', 'release/1.0']] },
    };
    const reply = bodyOf(await declare(OPS, request));
    expect(reply.status).toBe('held'); // push_branch has no cap
    const plans = await records<PlanRecord>(store, 'plan/');
    expect(plans[0]!.targets).toEqual({ push_branch: ['["repo-a","main"]', '["repo-b","release/1.0"]'] });
    const hold = (await records<PlanHoldRecord>(store, 'hold/'))[0]!;
    // Parts stay labelled by argument: the stored value parses back to its parts, never a joined string.
    const parts = hold.planScope.targets.push_branch!.map((t) => JSON.parse(t) as string[]);
    expect(parts.map(([repo, branch]) => `repo: ${repo}, branch: ${branch}`)).toEqual([
      'repo: repo-a, branch: main',
      'repo: repo-b, branch: release/1.0',
    ]);
    // A joined string, a wrong part count or a part outside its pattern is denied.
    for (const bad of [['repo-a,main'], [['repo-a']], [['Repo A', 'main']]]) {
      const text = textOf(await declare(OPS, { goal: 'x', tools: ['push_branch'], targets: { push_branch: bad } }));
      expect(norm(text)).toBe(PLAN_DENIED);
    }
    // A sensitive composite tool without targets: denied.
    expect(norm(textOf(await declare(OPS, { goal: 'x', tools: ['push_branch'] })))).toBe(PLAN_DENIED);
    // While pending, a call is "waiting for approval".
    expect(norm(textOf(await call(OPS, 'push_branch', { repo: 'repo-a', branch: 'main', plan_handle: reply.plan_handle })))).toBe(hint('pending'));
  });

  it('DI-10: an approved plan with a composite target matches calls part by part', async () => {
    const rulebook: Rulebook = {
      ...RULEBOOK,
      planCaps: { ...RULEBOOK.planCaps, '*': { ...RULEBOOK.planCaps['*']!, tools: { ...RULEBOOK.planCaps['*']!.tools, push_branch: { calls: 5 } } } },
    };
    const { declare, call, ran } = fixture(rulebook);
    const reply = bodyOf(await declare(AGENT, { goal: 'p', tools: ['push_branch'], targets: { push_branch: [['repo-a', 'main']] } }));
    expect(reply.status).toBe('approved');
    expect(reply.targets).toEqual({ push_branch: [['repo-a', 'main']] });
    const handle = reply.plan_handle;
    expect(textOf(await call(AGENT, 'push_branch', { repo: ' repo-a', branch: 'main ', plan_handle: handle }))).toBe('ran push_branch');
    expect(norm(textOf(await call(AGENT, 'push_branch', { repo: 'repo-a', branch: 'dev', plan_handle: handle })))).toBe(hint('not_in_plan'));
    expect(norm(textOf(await call(AGENT, 'push_branch', { repo: 'main', branch: 'repo-a', plan_handle: handle })))).toBe(hint('not_in_plan'));
    expect(ran).toEqual(['push_branch {"branch":"main","repo":"repo-a"}']);
  });
});

// ─── DI-8 ───────────────────────────────────────────────────────────────────────

describe('DI-8: per-tool limits', () => {
  it('DI-8: a plan for delete_rows + send_email keeps rows and recipients apart; the echo stays per tool and only as requested', async () => {
    const { declare, call, ran } = fixture();
    const request = {
      goal: 'clean up and notify',
      tools: ['delete_rows', 'send_email'],
      limits: { delete_rows: { max_calls: 2, max_measure: 50 }, send_email: { max_measure: 2 } },
    };
    const reply = bodyOf(await declare(AGENT, request));
    expect(reply.status).toBe('approved');
    expect(reply.limits).toEqual({ delete_rows: { max_calls: 2, max_measure: 50 }, send_email: { max_measure: 2 } });
    const handle = reply.plan_handle;
    // 40 rows fit delete_rows' 50; 3 recipients exceed send_email's 2, though 3 < 50.
    expect(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 40, plan_handle: handle }))).toBe('ran delete_rows');
    expect(norm(textOf(await call(AGENT, 'send_email', { to: ['a@x', 'b@x', 'c@x'], plan_handle: handle })))).toBe(hint('over_limits'));
    expect(textOf(await call(AGENT, 'send_email', { to: ['a@x', 'b@x'], plan_handle: handle }))).toBe('ran send_email');
    // 60 rows exceed delete_rows' 50, though 60 is nothing to send_email.
    expect(norm(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 60, plan_handle: handle })))).toBe(hint('over_limits'));
    // The cap of a tool with no requested limit (send_email's 3 calls) is applied, not echoed.
    expect(JSON.stringify(reply)).not.toContain('max_calls":3');
    expect(ran).toHaveLength(2);
  });
});

// ─── Engine and store edges ─────────────────────────────────────────────────────

describe('declare_intent: the configured engine and the store', () => {
  it('a RiskEngine may deny or hold a plan within the caps, and sees the caps per tool', async () => {
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    const { toolDefinitions } = createBuildBackend(
      NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'], handler: () => 'ok' })),
    );
    const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    const seen: unknown[] = [];
    let outcome: 'deny' | 'hold' | 'allow' = 'deny';
    let approverRole: string | undefined;
    const store = createMemoryStateStore();
    const plans = createPlanStore({
      mode: 'enforce',
      store,
      contentKey: () => ({ active: { id: 'k1', key: new Uint8Array(32), checkValue: 'x' }, retired: [], byId: () => undefined }),
      rulebook: rb,
      policyHash: policyHash(rb),
      isVisible: () => true,
      toolNames: new Set(NAMES),
      riskEngine: {
        name: 'e',
        version: '1',
        evaluateCall: () => {
          throw new Error('unused');
        },
        evaluatePlan: (ctx) => {
          seen.push(ctx.caps);
          return {
            outcome, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'e', version: '1' }, scores: {},
            rulesFired: [{ id: 'risk.rule' }], ...(outcome === 'hold' ? { hold: { reason: 'r', ...(approverRole ? { approverRole } : {}) } } : {}),
          };
        },
      },
    });
    let n = 0;
    const run = (principal: Principal, role: string, tools: string[]) =>
      plans.declare({ decisionId: `dec_${String(n++).padStart(22, 'a')}`, principal, role, args: { goal: 'g', tools } });
    expect(norm(textOf(await run(AGENT, 'agent', ['delete_rows'])))).toBe(PLAN_DENIED);
    expect(seen).toEqual([{ delete_rows: { calls: 5, measure: 100 } }]);
    // B-21A-18: the engine's rule IDs stay on the record, after the rule that refused.
    expect((await records<CallerEvidenceRecord>(store, 'evidence/')).filter((r) => r.phase === 'plan').map((r) => r.rulesFired)).toEqual([['plan.engine_deny', 'risk.rule']]);
    outcome = 'hold';
    approverRole = 'mail-admin';
    expect(bodyOf(await run(AGENT, 'agent', ['delete_rows', 'read_rows'])).status).toBe('held');
    approverRole = undefined;
    expect(bodyOf(await run(AGENT_OTHER, 'agent', ['delete_rows'])).status).toBe('held');
    const holds = await records<PlanHoldRecord>(store, 'hold/');
    expect(holds.map((h) => h.approverRole).sort()).toEqual(['mail-admin', 'platform-lead']);
    outcome = 'allow';
    expect(bodyOf(await run(OPS, 'ops', ['delete_rows'])).status).toBe('approved');
    expect(plans.metrics()).toMatchObject({ plansApproved: 1, plansHeld: 2, refusals: { 'plan.engine_deny': 1 } });
  });

  it('21A-16a: a plan the caps hold and the engine holds naming role X is held once only when the caps\' roles are exactly [X]; otherwise refused plan.approvers_incompatible with the engine\'s rule IDs; an engine naming none defers to the caps; the plan and hold are v: 2', async () => {
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    const { toolDefinitions } = createBuildBackend(
      NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'], handler: () => 'ok' })),
    );
    const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    let named: string | undefined;
    const build = () => {
      const store = createMemoryStateStore();
      const plans = createPlanStore({
        mode: 'enforce',
        store,
        contentKey: () => ({ active: { id: 'k1', key: new Uint8Array(32), checkValue: 'x' }, retired: [], byId: () => undefined }),
        rulebook: rb,
        policyHash: policyHash(rb),
        isVisible: () => true,
        toolNames: new Set(NAMES),
        riskEngine: {
          name: 'e', version: '1', evaluateCall: () => { throw new Error('unused'); },
          evaluatePlan: (ctx) => ({
            outcome: 'hold', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'e', version: '1' }, scores: {},
            rulesFired: [{ id: 'risk.one' }, { id: 'risk.two' }], hold: { reason: 'r', ...(named === undefined ? {} : { approverRole: named }) },
          }),
        },
      });
      let n = 0;
      // Above the caps for the agent (50 calls against 5): the caps hold it for the platform lead.
      const above = (tools: string[] = ['delete_rows']) =>
        plans.declare({ decisionId: `dec_${String(n++).padStart(22, 'a')}`, principal: AGENT, role: 'agent', args: { goal: 'g', tools, limits: { delete_rows: { max_calls: 50 } } } });
      return { store, plans, above };
    };
    // A different role: refused, nothing created, the engine's rule IDs kept after the rule.
    named = 'mail-admin';
    const refused = build();
    expect(norm(textOf(await refused.above()))).toBe(PLAN_DENIED);
    expect(await records(refused.store, 'plan/')).toEqual([]);
    expect(await records(refused.store, 'hold/')).toEqual([]);
    const evidence = await records<CallerEvidenceRecord>(refused.store, 'evidence/');
    expect(evidence.map((e) => [e.phase, e.outcome, e.rulesFired])).toEqual([['plan', 'deny', ['plan.approvers_incompatible', 'risk.one', 'risk.two']]]);
    expect(refused.plans.metrics().refusals).toEqual({ 'plan.approvers_incompatible': 1 });
    // The caps' roles are not exactly [X] when two tools are held for two roles, even if X is one of them.
    named = 'platform-lead';
    const same = build();
    expect(bodyOf(await same.above()).status).toBe('held');
    const [hold] = await records<PlanHoldRecord>(same.store, 'hold/');
    expect(hold).toMatchObject({ v: 2, approverRole: 'platform-lead', approverRoles: ['platform-lead'] });
    expect((await records<PlanRecord>(same.store, 'plan/'))[0]).toMatchObject({ v: 2, status: 'pending' });
    expect(await records(same.store, 'hold/')).toHaveLength(1);
    // The engine names no role: it defers to the caps' roles, held once.
    named = undefined;
    const defers = build();
    expect(bodyOf(await defers.above()).status).toBe('held');
    expect((await records<PlanHoldRecord>(defers.store, 'hold/'))[0]).toMatchObject({ approverRoles: ['platform-lead'] });
    // Two caps-held tools (two approver roles) and an engine naming one of them: not exactly the caps' roles.
    named = 'platform-lead';
    const two = build();
    const text = norm(textOf(await two.plans.declare({
      decisionId: 'dec_bbbbbbbbbbbbbbbbbbbbbb', principal: AGENT, role: 'agent',
      args: { goal: 'g', tools: ['delete_rows', 'send_email'], limits: { delete_rows: { max_calls: 50 }, send_email: { max_calls: 30 } } },
    })));
    // send_email's rule names mail-admin: the caps hold the plan for two roles.
    expect(text).toBe(PLAN_DENIED);
    expect((await records<CallerEvidenceRecord>(two.store, 'evidence/'))[0]!.rulesFired[0]).toBe('plan.approvers_incompatible');
  });

  it('an engine hold without a rulebook has no approver and is denied', async () => {
    const plans = createPlanStore({
      mode: 'enforce',
      store: createMemoryStateStore(),
      contentKey: () => ({ active: { id: 'k1', key: new Uint8Array(32), checkValue: 'x' }, retired: [], byId: () => undefined }),
      rulebook: undefined,
      policyHash: 'sha384:x',
      isVisible: () => true,
      toolNames: new Set(['t']),
      riskEngine: {
        name: 'e', version: '1', evaluateCall: () => { throw new Error('unused'); },
        evaluatePlan: (ctx) => ({ outcome: 'hold', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'e', version: '1' }, scores: {}, rulesFired: [] }),
      },
    });
    const result = await plans.declare({ decisionId: 'dec_aaaaaaaaaaaaaaaaaaaaaa', principal: AGENT, role: undefined, args: { goal: 'g', tools: ['t'] } });
    expect(norm(textOf(result))).toBe(PLAN_DENIED);
  });

  it('a store that refuses the batch, or keeps conflicting, gives Plan denied and creates nothing', async () => {
    const { declare, store } = fixture();
    const commit = vi.spyOn(store, 'commit');
    commit.mockResolvedValueOnce({ ok: false, conflict: 'record_too_large' });
    expect(norm(textOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'] })))).toBe(PLAN_DENIED);
    commit.mockResolvedValueOnce({ ok: false, conflict: 'version:x' }).mockRejectedValueOnce(new Error('io'));
    expect(norm(textOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'] })))).toBe(PLAN_DENIED);
    for (let i = 0; i < ADMISSION_TRIES; i++) commit.mockResolvedValueOnce({ ok: false, conflict: 'version:x' });
    expect(norm(textOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'] })))).toBe(PLAN_DENIED);
    // The refusal is on record, although it got no turn to take a token.
    expect((await records(store, 'evidence/')).map((record) => (record as CallerEvidenceRecord).rulesFired)).toContainEqual(['plan.store_contention']);
    commit.mockRestore();
    expect(await records(store, 'plan/')).toEqual([]);
    expect(bodyOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'] })).status).toBe('approved');
  });

  it('the gate reads the content key on every use: a key that arrives after startup is used from then on', async () => {
    let ring: { active: { id: string; key: Uint8Array; checkValue: string }; retired: never[]; byId: () => undefined } | undefined;
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    const { backend, toolDefinitions } = createBuildBackend(
      NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'], handler: () => 'ok' })),
    );
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    const store = createMemoryStateStore();
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: (p) => ROLE_BY_SUBJECT.get(p.subject), backend, toolNames: new Set(NAMES),
      serverInfo: { name: 'x', version: '0' }, store, contentKey: () => ring,
    });
    const signal = new AbortController().signal;
    await gate.callTool(AGENT, 'declare_intent', { goal: 'g', tools: ['read_rows'] }, signal);
    ring = { active: { id: 'late', key: new Uint8Array(32).fill(7), checkValue: 'x' }, retired: [], byId: () => undefined };
    await gate.callTool(AGENT, 'declare_intent', { goal: 'g', tools: ['read_rows'] }, signal);
    const keys: string[] = [];
    for await (const [key] of store.scan('plan/')) keys.push(key);
    expect(keys.map((k) => k.split(':')[1]).sort()).toEqual(['ephemeral', 'late']);
    expect(gate.planMetrics().plansApproved).toBe(2);
  });
});

// ─── Review round 1, batch B (R1-B) ─────────────────────────────────────────────

const R1_SCHEMAS: Record<string, StrictSchema> = {
  delete_rows: { type: 'object', properties: { table: { type: 'string' }, limit: { type: 'integer' } }, required: ['table', 'limit'] },
  read_rows: { type: 'object', properties: { table: { type: 'string' } } },
  export_rows: { type: 'object', properties: { table: { type: 'string' }, limit: { type: 'integer' } }, required: ['table', 'limit'] },
};

const r1Rulebook = (maxExpiresInSeconds: number): Rulebook => ({
  version: 1,
  tools: {
    delete_rows: { needsPlan: true, measure: { arg: '/limit', unit: 'rows' } },
    read_rows: { needsPlan: false },
    export_rows: { needsPlan: true, measure: { arg: '/limit', unit: 'rows' } },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { delete_rows: { calls: 10, measure: 1000 }, export_rows: { calls: 10 } }, maxExpiresInSeconds } },
});

describe('review round 1 (R1-B)', () => {
  it('R1-B-2: a call over a limit the agent did not request gets a check marked generic; over a requested limit, the hint', async () => {
    const f = quotaFixture({ schemas: R1_SCHEMAS, rulebook: r1Rulebook(3600) });
    const policy = policyHash(f.rulebook);
    const check = (handle: string, measure: number) =>
      f.plans.check({
        handle, principal: AGENT, role: 'agent', tool: 'delete_rows', args: { table: 't', limit: measure }, measure, policyHash: policy, now: f.now(),
      });
    const handleOf = async (request: unknown): Promise<string> => (await f.declare(AGENT, request)).plan_handle as string;
    // No limits: both come from the cap, so going over either is generic.
    const capOnly = await handleOf({ goal: 'g', tools: ['delete_rows'] });
    expect(await check(capOnly, 1000)).toMatchObject({ ok: true });
    expect(await check(capOnly, 1001)).toEqual({ ok: false, hint: 'over_limits', rule: 'plan.over_cap_limit', generic: true });
    // A requested measure: the hint.
    const asked = await handleOf({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } });
    expect(await check(asked, 501)).toEqual({ ok: false, hint: 'over_limits', rule: 'plan.over_limits' });
    // Calls requested, measure from the cap: over the measure is generic, over the calls the hint.
    const calls = await handleOf({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 1 } } });
    expect(await check(calls, 1001)).toMatchObject({ ok: false, generic: true });
    expect((await f.call(AGENT, 'delete_rows', { table: 't', limit: 1, plan_handle: calls })).outcome).toBe('allow');
    expect(await check(calls, 1)).toEqual({ ok: false, hint: 'over_limits', rule: 'plan.over_limits' });
    // Over a requested and a cap-derived limit at once: generic.
    expect(await check(calls, 5000)).toMatchObject({ ok: false, generic: true });
  });

  it('R1-B-2: a plan that asks for no expiry gets the fixed default whatever the role maximum, judged against it like a requested one', async () => {
    const long = quotaFixture({ schemas: R1_SCHEMAS, rulebook: r1Rulebook(7200) });
    const before = long.now();
    const reply = await long.declare(AGENT, { goal: 'g', tools: ['delete_rows'] });
    expect(reply.status).toBe('approved');
    expect(Date.parse(reply.expires_at as string) - before).toBe(DEFAULT_PLAN_EXPIRES_SECONDS * 1000);
    // A role maximum below the default: the default is over it, so the plan is held (the above-cap limit).
    const short = quotaFixture({ schemas: R1_SCHEMAS, rulebook: r1Rulebook(1800) });
    expect((await short.declare(AGENT, { goal: 'g', tools: ['delete_rows'] })).status).toBe('held');
    expect((await short.declare(AGENT, { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 1800 })).status).toBe('approved');
  });

  it('R1-B-2: a plan naming only tools that need no plan gets the same answer whatever the expiry caps', async () => {
    for (const max of [600, 3600, 7200]) {
      const f = quotaFixture({ schemas: R1_SCHEMAS, rulebook: r1Rulebook(max) });
      for (const expires of [60, 3600, 7201]) {
        expect((await f.declare(AGENT, { goal: 'g', tools: ['read_rows'], expires_in_seconds: expires })).status).toBe('approved');
      }
      expect((await f.declare(AGENT, { goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
    }
  });

  it('R1-B-6: plan and plan-hold records keep keyed digests of the quota and person keys, never the raw keys', async () => {
    const { declare, call, store } = fixture();
    const handle = bodyOf(await declare(AGENT, { goal: 'g', tools: ['delete_rows'] })).plan_handle as string;
    await declare(AGENT, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 6 } } });
    const stored = [...(await records<PlanRecord>(store, 'plan/')), ...(await records<PlanHoldRecord>(store, 'hold/'))];
    expect(stored).toHaveLength(3);
    for (const record of stored) {
      const json = JSON.stringify(record);
      for (const raw of [AGENT.quotaKey, AGENT.userKey]) expect(json).not.toContain(JSON.stringify(raw).slice(1, -1));
      expect(json).not.toContain(AGENT.subject);
      expect(record.principalKey).toMatch(/^hmac-sha384:/);
      expect(record.userKey).toMatch(/^hmac-sha384:/);
    }
    // The owner still uses the plan; another principal's call with the handle is "not valid".
    expect(textOf(await call(AGENT, 'delete_rows', { table: 'orders', rows: 1, plan_handle: handle }))).toBe('ran delete_rows');
    expect(norm(textOf(await call(AGENT_OTHER, 'delete_rows', { table: 'orders', rows: 1, plan_handle: handle })))).toBe(hint('invalid'));
  });

  it('R1-B-7: the gate\'s plan store, quotas and pipeline run on the store\'s gate clock, not the wall clock', async () => {
    let wall = Date.UTC(2031, 0, 1, 9);
    const store = createMemoryStateStore({ clock: createGateClock({ wall: () => wall }) });
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    // The operation record, read while the call runs: a settled call named by its decision ID leaves none (19-15).
    const inFlight: { reservedAt: number }[] = [];
    const { backend, toolDefinitions } = createBuildBackend(
      NAMES.map((name) => ({
        name,
        inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
        handler: async () => {
          inFlight.push(...((await records(store, 'op/')) as { reservedAt: number }[]));
          return `ran ${name}`;
        },
      })),
    );
    const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: (p) => ROLE_BY_SUBJECT.get(p.subject), backend, toolNames: new Set(NAMES),
      serverInfo: { name: 'clock', version: '0' }, schemas: new Map(Object.entries(SCHEMAS)), rulebook: rb, policyHash: policyHash(rb), store,
    });
    const signal = new AbortController().signal;
    const reply = bodyOf(await gate.callTool(AGENT, 'declare_intent', { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 60 }, signal));
    expect(reply.expires_at).toBe(new Date(wall + 60_000).toISOString());
    const args = { table: 'orders', rows: 1, plan_handle: reply.plan_handle };
    expect(textOf(await gate.callTool(AGENT, 'delete_rows', args, signal))).toBe('ran delete_rows');
    expect(inFlight.map((op) => op.reservedAt)).toEqual([wall]);
    expect(await records(store, 'op/')).toEqual([]);
    // Gate time passes the plan's expiry while the wall clock does not.
    wall += 61_000;
    expect(norm(textOf(await gate.callTool(AGENT, 'delete_rows', args, signal)))).toBe(hint('expired'));
    gate.destroy();
  });

  it('R1-B-9: a measured tool whose cap has no measure is always plan-held, however little the plan asks for', async () => {
    const f = quotaFixture({ schemas: R1_SCHEMAS, rulebook: r1Rulebook(3600) });
    expect((await f.declare(AGENT, { goal: 'g', tools: ['export_rows'] })).status).toBe('held');
    const small = { goal: 'g', tools: ['export_rows'], limits: { export_rows: { max_calls: 1, max_measure: 1 } } };
    expect((await f.declare(AGENT, small)).status).toBe('held');
    // A cap with a measure still approves within it.
    expect((await f.declare(AGENT, { goal: 'g', tools: ['delete_rows'] })).status).toBe('approved');
  });
});

// ─── Review round 1, batch C (R1-C) ─────────────────────────────────────────────

describe('review round 1 (R1-C)', () => {
  it('R1-C-8: through the real gate, a call over a cap-derived plan limit gets the generic refusal; over a limit the agent requested, the over-limits hint', async () => {
    const f = fixture();
    const handleOf = async (request: unknown): Promise<string> => bodyOf(await f.declare(AGENT, request)).plan_handle as string;
    const call = (handle: string, rows: number) => f.call(AGENT, 'delete_rows', { table: 'logs', rows, plan_handle: handle });
    const refused = `${GENERIC_REFUSAL_TEXT} (decision dec_X)`;
    // Nothing requested: both limits come from the '*' cap (5 calls, 100 rows).
    const capOnly = await handleOf({ goal: 'g', tools: ['delete_rows'] });
    expect(textOf(await call(capOnly, 100))).toBe('ran delete_rows');
    expect(norm(textOf(await call(capOnly, 1)))).toBe(refused);
    // A requested measure, calls from the cap: over the measure is the hint.
    const asked = await handleOf({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 50 } } });
    expect(norm(textOf(await call(asked, 51)))).toBe(hint('over_limits'));
    expect(textOf(await call(asked, 50))).toBe('ran delete_rows');
    // Requested calls, measure from the cap: over the calls is the hint, over the cap-derived measure is not.
    const calls = await handleOf({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 1 } } });
    expect(norm(textOf(await call(calls, 101)))).toBe(refused);
    expect(textOf(await call(calls, 1))).toBe('ran delete_rows');
    expect(norm(textOf(await call(calls, 1)))).toBe(hint('over_limits'));
    expect(f.ran).toHaveLength(3);
  });
});

// ─── 21A-08b: D9 and the fence at a plan's commit; `declare_intent` asks the journal first (draft 2.3 row 0, 2.7) ───

describe('declare_intent and the journal (21A-08b)', () => {
  const UNAVAILABLE = `${UNAVAILABLE_TEXT} (decision dec_X)`;
  const planBatch = (b: CommitBatch): boolean => Object.keys(b.put).some((k) => k.startsWith('plan/'));
  const admissionKeys = async (store: MemoryStateStore): Promise<string[]> => {
    const out: string[] = [];
    for await (const [key] of store.scan('admission/')) out.push(key);
    return out;
  };

  it.each(['evidence.buffer_full', 'journal.disk_low', 'journal.failed', 'journal.superseded'])(
    'under %s a declaration is refused before anything is read: no token is taken, it counts under its rule, and its record is written',
    async (rule) => {
      const f = fixture(RULEBOOK, { hooks: { journal: () => ({ rule }) } });
      expect(norm(textOf(await f.declare(AGENT, { goal: 'g', tools: ['delete_rows'] })))).toBe(PLAN_DENIED);
      // A request that wouldn't parse is refused for the journal's reason, not its own: nothing was read.
      expect(norm(textOf(await f.declare(AGENT, 'garbage')))).toBe(PLAN_DENIED);
      expect(await admissionKeys(f.store)).toEqual([]);
      expect(await records(f.store, 'plan/')).toEqual([]);
      expect(f.gate.planMetrics().refusals).toEqual({ [rule]: 2 });
      const denied = (await records<CallerEvidenceRecord>(f.store, 'evidence/')).filter((r) => r.phase === 'plan' && r.outcome === 'deny');
      expect(denied.map((r) => r.rulesFired)).toEqual([[rule], [rule]]);
    },
  );

  it('sixteen refused declarations leave the principal its creation-rate tokens', async () => {
    let blocked = true;
    const f = fixture(RULEBOOK, { hooks: { journal: () => (blocked ? { rule: 'evidence.buffer_full' } : undefined) } });
    for (let i = 0; i < 16; i += 1) await f.declare(AGENT, { goal: 'g', tools: ['delete_rows'] });
    blocked = false;
    expect(await admissionKeys(f.store)).toEqual([]);
    expect(bodyOf(await f.declare(AGENT, { goal: 'g', tools: ['delete_rows'] })).status).toBe('approved');
  });

  const SIMPLE = { goal: 'g', tools: ['delete_rows'] };
  const timeoutOnPlan = (landed: CommitBatch[]) => (memory: MemoryStateStore): StateStore => ({
    ...memory,
    get: memory.get.bind(memory),
    scan: memory.scan.bind(memory),
    commit: async (batch, opts) => {
      if (!planBatch(batch)) return memory.commit(batch, opts);
      landed.push(batch);
      return { ok: false as const, conflict: 'durable_timeout' as const };
    },
  });

  it('a commit that timed out answers UNAVAILABLE: no record, no token, no handle; the batch landing later is an ordinary plan', async () => {
    const landed: CommitBatch[] = [];
    const f = fixture(RULEBOOK, { wrap: timeoutOnPlan(landed) });
    const answer = await f.declare(AGENT, SIMPLE);
    expect(answer.isError).toBe(true);
    expect(norm(textOf(answer))).toBe(UNAVAILABLE);
    // Without the decision ID: it is random and can spell "retry".
    expect(norm(textOf(answer))).not.toMatch(/again|retry|plan_handle|hold_id/i);
    expect(await records(f.store, 'plan/')).toEqual([]);
    expect(await records(f.store, 'evidence/')).toEqual([]);
    expect(await admissionKeys(f.store)).toEqual([]);
    expect(f.gate.planMetrics().refusals).toEqual({});
    // It lands after all (the store was never told to cancel it): a plan like any other, with the batch's own record.
    expect(await f.store.commit(landed[0]!)).toMatchObject({ ok: true });
    expect(await records(f.store, 'plan/')).toHaveLength(1);
    expect((await records<CallerEvidenceRecord>(f.store, 'evidence/')).map((r) => r.phase)).toEqual(['plan']);
  });

  it('a plan hold whose commit timed out answers the same text; once landed it is a pending hold with one hold.created', async () => {
    const landed: CommitBatch[] = [];
    const f = fixture(RULEBOOK, { wrap: timeoutOnPlan(landed) });
    const answer = await f.declare(AGENT, { goal: 'g', tools: ['send_email'], limits: { send_email: { max_calls: 50 } } });
    expect(norm(textOf(answer))).toBe(UNAVAILABLE);
    expect(await records(f.store, 'hold/')).toEqual([]);
    expect(await f.store.commit(landed[0]!)).toMatchObject({ ok: true });
    expect(await records(f.store, 'hold/')).toHaveLength(1);
    const created = (await records<{ type: string }>(f.store, 'outbox/')).filter((e) => e.type === 'hold.created');
    expect(created).toHaveLength(1);
  });

  it('a rejection with JournalFailedError answers the same text', async () => {
    const f = fixture(RULEBOOK, {
      wrap: (memory) => ({
        ...memory,
        get: memory.get.bind(memory),
        scan: memory.scan.bind(memory),
        commit: async (batch, opts) => {
          if (planBatch(batch)) throw new JournalFailedError({ op: 'append', code: 'EIO' } as never);
          return memory.commit(batch, opts);
        },
      }),
    });
    expect(norm(textOf(await f.declare(AGENT, SIMPLE)))).toBe(UNAVAILABLE);
    expect(await records(f.store, 'plan/')).toEqual([]);
  });

  it.each([
    ['evidence_unavailable:buffer', 'evidence.buffer_full'],
    ['evidence_unavailable:disk', 'journal.disk_low'],
    ['evidence_unavailable:failed', 'journal.failed'],
    ['superseded', 'journal.superseded'],
    ['notAfter', 'plan.store_refused'],
    ['something_else', 'plan.store_refused'],
  ])('a commit answering %s is a refusal under %s, with its record (the batch was never written)', async (conflict, rule) => {
    const f = fixture(RULEBOOK, {
      wrap: (memory) => ({
        ...memory,
        get: memory.get.bind(memory),
        scan: memory.scan.bind(memory),
        commit: async (batch, opts) => {
          if (planBatch(batch)) return { ok: false as const, conflict: conflict as never };
          // The journal's answer to the refusal's own batch (21A-fix16; draft 1.7, 2.7): once superseded, every fenced
          // batch is refused `superseded`; under D9 the buffer refuses every ordinary batch and lets a refusal through.
          if (conflict === 'superseded' && isFencedBatch(batch)) return { ok: false as const, conflict: 'superseded' as const };
          if (conflict.startsWith('evidence_unavailable:') && isOrdinaryBatch(batch)) return { ok: false as const, conflict: conflict as never };
          return memory.commit(batch, opts);
        },
      }),
    });
    expect(norm(textOf(await f.declare(AGENT, SIMPLE)))).toBe(PLAN_DENIED);
    expect(f.gate.planMetrics().refusals).toEqual({ [rule]: 1 });
    expect(await records(f.store, 'plan/')).toEqual([]);
    const denied = (await records<CallerEvidenceRecord>(f.store, 'evidence/')).filter((r) => r.phase === 'denied' || r.phase === 'plan');
    expect(denied.map((r) => r.rulesFired)).toEqual([[rule]]);
    // D9's causes and a newer generation take no creation-rate token, as at row 0 (draft 2.3 row 0, 2.7): only the record.
    if (conflict.startsWith('evidence_unavailable:') || conflict === 'superseded') expect(await admissionKeys(f.store)).toEqual([]);
  });

  it("a refusal that takes a creation-rate token, fenced as superseded, still answers its fixed text and is still counted", async () => {
    const f = fixture(RULEBOOK, {
      wrap: (memory) => ({
        ...memory,
        get: memory.get.bind(memory),
        scan: memory.scan.bind(memory),
        commit: async (batch, opts) => (isFencedBatch(batch) ? { ok: false as const, conflict: 'superseded' as const } : memory.commit(batch, opts)),
      }),
    });
    expect(norm(textOf(await f.declare(AGENT, { goal: 'g', tools: ['no_such_tool'] })))).toBe(PLAN_DENIED);
    expect(Object.values(f.gate.planMetrics().refusals).reduce((a, b) => a + b, 0)).toBe(1);
    expect(await admissionKeys(f.store)).toEqual([]);
  });
});
