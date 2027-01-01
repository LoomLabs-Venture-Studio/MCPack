import { describe, it, expect, afterEach } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/server';
import { MCPackEngine } from '../src/core.js';
import { CALL_TOOL_SHAPE_ERROR, createGate, parseCallToolArguments } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { ephemeralKeyRing } from '../src/keys/provider.js';
import { toolRefOf } from '../src/state/records.js';
import type { Principal } from '../src/contracts.js';
import type { RoleConfig } from '../src/types.js';
import { connectGate, testPrincipal } from './support/gate-harness.js';
import type { GateClient } from './support/gate-harness.js';
import { SDK_SERVER_VERSION, sdkServerAtLeast } from './support/sdk-version.js';

// ADR-002 §1: call_tool is gated exactly like a direct call (R-11; threats
// TM-21 and TM-51). Each comparison below is on whole results and whole
// events, not substrings.

// ─── Fixture ───────────────────────────────────────────────────────────────────

const ALICE = testPrincipal({ subject: 'alice' }); // reader
const BOB = testPrincipal({ subject: 'bob' }); // writer: inherits reader
const MALLORY = testPrincipal({ subject: 'mallory' }); // no role
const PRINCIPALS = [ALICE, BOB, MALLORY] as const;

const ROLE_BY_SUBJECT = new Map([
  ['alice', 'reader'],
  ['bob', 'writer'],
]);

const ROLES: RoleConfig = {
  reader: { tools: ['list_payments', 'get_balance'] },
  writer: { inherits: ['reader'], tools: ['create_customer'] },
};

const TOOL_NAMES = ['list_payments', 'get_balance', 'create_customer', 'delete_account'];

/** One content key for every side, so a name the gate doesn't serve has the same keyed hash both ways (19-11). */
const CONTENT_KEY = ephemeralKeyRing();
/** How a denial names a tool outside the snapshot: its keyed hash (19-11). */
const hashed = (name: string): string => toolRefOf(CONTENT_KEY, name, false).tool;

/** What the test expects each principal may call, worked out independently of the gate. */
const VISIBLE = new Map<Principal, ReadonlySet<string>>([
  [ALICE, new Set(['list_payments', 'get_balance'])],
  [BOB, new Set(['list_payments', 'get_balance', 'create_customer'])],
  [MALLORY, new Set()],
]);
const VISIBLE_WITH_ALLOW_ALL: ReadonlySet<string> = new Set(TOOL_NAMES);

/** What a handler received, without the per-request signal. */
interface Payload {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly toolName: string;
  readonly subject: string;
  readonly role: string | undefined;
}

interface Side {
  readonly gate: Gate;
  readonly engine: MCPackEngine;
  readonly payloads: Payload[];
  readonly clients: Map<Principal, GateClient>;
}

const engines: MCPackEngine[] = [];
const openClients: GateClient[] = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) await client.close();
  for (const engine of engines.splice(0)) engine.destroy();
});

/** One gate with every principal connected. Handlers echo their arguments. */
async function makeSide(opts: { allowAll?: boolean } = {}): Promise<Side> {
  const payloads: Payload[] = [];
  const tools: BuildToolDefinition[] = TOOL_NAMES.map((name) => ({
    name,
    description: `${name.replace('_', ' ')} tool`,
    inputSchema: { type: 'object' },
    handler: (args, ctx) => {
      expect(ctx.signal).toBeInstanceOf(AbortSignal);
      payloads.push({ tool: name, args, toolName: ctx.toolName, subject: ctx.principal.subject, role: ctx.role });
      return `ran ${name}: ${JSON.stringify(args)}`;
    },
  }));
  const { backend, toolDefinitions } = createBuildBackend(tools);
  const allowAll = opts.allowAll === true;
  const roles = snapshotRoleConfig(allowAll ? undefined : ROLES, TOOL_NAMES, { mode: 'enforce', allowAll });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  engines.push(engine);
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: (principal) => ROLE_BY_SUBJECT.get(principal.subject),
    backend,
    toolNames: new Set(TOOL_NAMES),
    serverInfo: { name: 'call-tool-test', version: '0.0.0' },
    contentKey: () => CONTENT_KEY,
  });
  const clients = new Map<Principal, GateClient>();
  for (const principal of PRINCIPALS) {
    const client = await connectGate(gate, principal);
    openClients.push(client);
    clients.set(principal, client);
  }
  return { gate, engine, payloads, clients };
}

/** Every analytics event so far, in order, without timestamps (two calls never share one). */
function events(engine: MCPackEngine): unknown[] {
  const snapshot = engine.getAnalytics();
  const all = [
    ...snapshot.searches.map((e) => ({ type: 'search', ...e })),
    ...snapshot.calls.map((e) => ({ type: 'call', ...e })),
    ...snapshot.denials.map((e) => ({ type: 'denial', ...e })),
    ...snapshot.misses.map((e) => ({ type: 'miss', ...e })),
  ];
  return all.map(({ ts, ...rest }) => {
    expect(typeof ts).toBe('number');
    return rest;
  });
}

function unknownTool(name: string): CallToolResult {
  return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
}

const SHAPE_ERROR: CallToolResult = { content: [{ type: 'text', text: CALL_TOOL_SHAPE_ERROR }], isError: true };

/** Both answers to one call: as the client parsed them, and as the server sent them (JSON text). */
interface BothWays {
  readonly direct: CallToolResult;
  readonly viaCallTool: CallToolResult;
  readonly directWire: string;
  readonly viaCallToolWire: string;
}

/** Send `raw` as one tools/call and return the parsed result and the server's bytes. */
async function callWithWire(client: GateClient, name: string, raw: Record<string, unknown>) {
  const result = await client.callTool(name, raw);
  return { result, wire: client.lastResultJson()! };
}

/** Call `name` directly on one side and through call_tool on the other. */
async function both(
  direct: Side,
  viaCallTool: Side,
  principal: Principal,
  name: string,
  args: Record<string, unknown>,
): Promise<BothWays> {
  const d = await callWithWire(direct.clients.get(principal)!, name, args);
  const v = await callWithWire(viaCallTool.clients.get(principal)!, 'call_tool', { name, arguments: args });
  return { direct: d.result, viaCallTool: v.result, directWire: d.wire, viaCallToolWire: v.wire };
}

/** Results (parsed and on the wire, byte for byte), events and handler payloads are the same on both sides. */
/** Decision IDs are random per call (18-07); compare answers with them normalised. */
const DECISION_ID = /dec_[A-Za-z0-9_-]{22}/g;
function normalised<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replace(DECISION_ID, 'dec_X')) as T;
}

/** A "__proto__", "constructor" or "prototype" key anywhere: refused for every tool (D-18-37). */
function hasForbiddenKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasForbiddenKey);
  if (typeof value !== 'object' || value === null) return false;
  return Object.keys(value).some(
    (key) => ['__proto__', 'constructor', 'prototype'].includes(key) || hasForbiddenKey((value as Record<string, unknown>)[key]),
  );
}

const GENERIC_REFUSED = { content: [{ type: 'text', text: 'Refused. (decision dec_X)' }], isError: true };
const PLAN_DENIED = { content: [{ type: 'text', text: 'Plan denied. (decision dec_X)' }], isError: true };

function expectSameBothWays(results: BothWays, direct: Side, viaCallTool: Side): void {
  expect(normalised(results.viaCallTool)).toEqual(normalised(results.direct));
  expect(normalised(results.viaCallToolWire)).toBe(normalised(results.directWire));
  expect(events(viaCallTool.engine)).toEqual(events(direct.engine));
  expect(viaCallTool.payloads).toEqual(direct.payloads);
}

// ─── CT-1 to CT-3 ──────────────────────────────────────────────────────────────

describe('call_tool is gated exactly like a direct call', () => {
  it.each([
    ['alice', ALICE, 'delete_account'],
    ['alice', ALICE, 'create_customer'],
    ['mallory (no role)', MALLORY, 'list_payments'],
  ])('CT-1: %s calling %s outside the role gets the same Unknown tool result and denial event both ways', async (_label, principal, name) => {
    const [direct, viaCallTool] = [await makeSide(), await makeSide()];
    const results = await both(direct, viaCallTool, principal, name, { amount: 1 });

    expect(results.direct).toEqual(unknownTool(name));
    expectSameBothWays(results, direct, viaCallTool);
    expect(events(direct.engine)).toEqual([{ type: 'denial', tool: name, role: ROLE_BY_SUBJECT.get(principal.subject) ?? '' }]);
    expect(direct.payloads).toEqual([]);
  });

  it('CT-2: an unknown inner name gets exactly the answer a hidden one gets; the two cannot be told apart', async () => {
    const side = await makeSide();
    const client = side.clients.get(ALICE)!;
    const placeholder = (wire: string, name: string) => wire.replaceAll(name, '<name>');

    const hidden = await callWithWire(client, 'call_tool', { name: 'delete_account', arguments: {} });
    const hiddenEvents = events(side.engine);
    const absent = await callWithWire(client, 'call_tool', { name: 'delete_acount', arguments: {} });
    const absentEvents = events(side.engine).slice(hiddenEvents.length);

    expect(hidden.result).toEqual(unknownTool('delete_account'));
    expect(absent.result).toEqual(unknownTool('delete_acount'));
    // Byte for byte, as the server sent them, apart from the name itself.
    expect(placeholder(absent.wire, 'delete_acount')).toBe(placeholder(hidden.wire, 'delete_account'));
    expect(absentEvents).toEqual([{ type: 'denial', tool: hashed('delete_acount'), role: 'reader' }]);
    expect(hiddenEvents).toEqual([{ type: 'denial', tool: 'delete_account', role: 'reader' }]);

    // And an unknown name is the same both ways.
    const [direct, viaCallTool] = [await makeSide(), await makeSide()];
    expectSameBothWays(await both(direct, viaCallTool, BOB, 'no_such_tool', {}), direct, viaCallTool);
  });

  it.each(['search_tools', 'call_tool'])(
    'CT-3: the reserved name %s as the inner name gets Unknown tool; nothing runs and no search happens',
    async (name) => {
      const side = await makeSide();
      const client = side.clients.get(BOB)!;
      const inner = name === 'search_tools' ? { query: 'payments' } : { name: 'list_payments', arguments: {} };

      expect(await client.callTool('call_tool', { name, arguments: inner })).toEqual(unknownTool(name));
      expect(side.payloads).toEqual([]);
      expect(events(side.engine)).toEqual([{ type: 'denial', tool: hashed(name), role: 'writer' }]);
    },
  );

  it('DI-2: declare_intent is reachable as call_tool\'s inner name, with byte-identical answers both ways (D-18-01)', async () => {
    const [direct, viaCallTool] = [await makeSide(), await makeSide()];
    // A refused request: the same fixed text both ways, no event, nothing runs.
    const refused = await both(direct, viaCallTool, BOB, 'declare_intent', { goal: 'x' });
    expect(normalised(refused.direct)).toEqual(PLAN_DENIED);
    expectSameBothWays(refused, direct, viaCallTool);
    expect(events(direct.engine)).toEqual([]);
    // An approved plan: the same result shape and bytes, apart from the random handle and expiry.
    const plan = { goal: 'list payments', tools: ['list_payments'], limits: { list_payments: { max_calls: 2 } } };
    const approved = await both(direct, viaCallTool, BOB, 'declare_intent', plan);
    const strip = (wire: string): string =>
      wire.replace(/pln_[A-Za-z0-9_-]{32}/g, 'pln_X').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T');
    expect(strip(approved.viaCallToolWire)).toBe(strip(approved.directWire));
    const body = JSON.parse((approved.direct.content[0] as { text: string }).text) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['status', 'plan_handle', 'tools', 'limits', 'expires_at']);
    expect(body.status).toBe('approved');
    expect(direct.payloads).toEqual([]);
    expect(viaCallTool.payloads).toEqual([]);
  });

  it('CT-1: a role-visible tool runs through the same path both ways, with one call event', async () => {
    const [direct, viaCallTool] = [await makeSide(), await makeSide()];
    const results = await both(direct, viaCallTool, ALICE, 'list_payments', { customerId: 'c1' });
    expect(results.direct).toEqual({ content: [{ type: 'text', text: 'ran list_payments: {"customerId":"c1"}' }] });
    expectSameBothWays(results, direct, viaCallTool);
    expect(events(direct.engine)).toEqual([{ type: 'call', tool: 'list_payments', role: 'reader' }]);
  });
});

// ─── CT-4: property test ───────────────────────────────────────────────────────

/** mulberry32: a small seeded PRNG, so every run generates the same cases. */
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

const NAME_POOL = [
  ...TOOL_NAMES, // visible or hidden, depending on the principal
  'no_such_tool',
  'LIST_PAYMENTS',
  'list_payments ',
  'ʟist_payments',
  '',
  '__proto__',
  'constructor',
  'toString',
  'declare_intent', // the standard surface, reachable through call_tool (D-18-01); these arguments never make a plan
];
const KEY_POOL = ['a', 'customerId', 'amount', 'ключ', '名前', 'emoji_🎉', '__proto__', 'constructor', 'nested'];
const STRING_POOL = ['', 'plain', 'héllo — 日本語', '🎉🚀', 'quote " and \\ backslash', '\u0000\u001f', 'line\nbreak'];

/** A random JSON value of bounded depth. Objects are built with own keys only, "__proto__" included. */
function randomValue(next: () => number, depth: number): unknown {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const kind = Math.floor(next() * (depth > 0 ? 7 : 5));
  switch (kind) {
    case 0:
      return pick(STRING_POOL);
    case 1:
      return pick([0, -1, 42, 3.5, 2 ** 53 - 1, -1e-7]);
    case 2:
      return next() < 0.5;
    case 3:
      return null;
    case 4:
      return pick(STRING_POOL) + String(Math.floor(next() * 100));
    case 5:
      return Array.from({ length: Math.floor(next() * 4) }, () => randomValue(next, depth - 1));
    default:
      return randomObject(next, depth - 1);
  }
}

function randomObject(next: () => number, depth: number): Record<string, unknown> {
  const size = Math.floor(next() * 4);
  return Object.fromEntries(
    Array.from({ length: size }, () => [KEY_POOL[Math.floor(next() * KEY_POOL.length)]!, randomValue(next, depth)]),
  );
}

type Category = 'visible' | 'hidden' | 'unknown' | 'declare';

function categoryOf(name: string, visible: ReadonlySet<string>): Category {
  if (name === 'declare_intent') return 'declare';
  if (!TOOL_NAMES.includes(name)) return 'unknown';
  return visible.has(name) ? 'visible' : 'hidden';
}

async function runProperty(opts: { seed: number; cases: number; allowAll: boolean }): Promise<Record<Category | 'refused', number>> {
  const next = mulberry32(opts.seed);
  const [direct, viaCallTool] = [await makeSide(opts), await makeSide(opts)];
  const seen: Record<Category | 'refused', number> = { visible: 0, hidden: 0, unknown: 0, declare: 0, refused: 0 };

  for (let i = 0; i < opts.cases; i++) {
    const principal = PRINCIPALS[Math.floor(next() * PRINCIPALS.length)]!;
    const name = NAME_POOL[Math.floor(next() * NAME_POOL.length)]!;
    const argsKind = Math.floor(next() * 3);
    const args: Record<string, unknown> =
      argsKind === 0
        ? {}
        : argsKind === 1
          ? randomObject(next, 3)
          : { text: STRING_POOL[Math.floor(next() * STRING_POOL.length)]!, ...randomObject(next, 1) };
    const visible = opts.allowAll ? VISIBLE_WITH_ALLOW_ALL : VISIBLE.get(principal)!;
    const category = categoryOf(name, visible);
    seen[category] += 1;

    const label = `case ${i}: ${principal.subject} ${JSON.stringify(name)} (${category})`;
    const results = await both(direct, viaCallTool, principal, name, args);

    // The decision is right, not just the same: the oracle above, not the gate, says what runs.
    // A prototype key at any depth is refused with the generic refusal (D-18-37); every
    // other visible call reaches its handler with the arguments as sent, keys in the order sent (P1-5).
    // A top-level "__proto__" is dropped on both paths, as the SDK drops it from a direct call.
    const delivered = Object.fromEntries(Object.entries(args).filter(([key]) => key !== '__proto__'));
    const refused = category === 'visible' && hasForbiddenKey(delivered);
    if (refused) seen.refused += 1;
    const expected =
      category === 'declare'
        ? PLAN_DENIED
        : category !== 'visible'
        ? unknownTool(name)
        : refused
          ? GENERIC_REFUSED
          : { content: [{ type: 'text', text: `ran ${name}: ${JSON.stringify(delivered)}` }] };
    expect(normalised(results.direct), label).toEqual(expected);
    expect(normalised(results.viaCallToolWire), label).toBe(normalised(results.directWire));
    expect(normalised(results.viaCallTool), label).toEqual(normalised(results.direct));
  }

  // Whole histories: every event and every handler payload, in order.
  expect(events(viaCallTool.engine)).toEqual(events(direct.engine));
  expect(viaCallTool.payloads).toEqual(direct.payloads);
  expect(direct.payloads).toHaveLength(seen.visible - seen.refused);
  // declare_intent records no analytics event; a refused call is a denial, as its denied record is (19-11).
  expect(events(direct.engine)).toHaveLength(opts.cases - seen.declare);
  return seen;
}

describe('CT-4: generated calls behave identically directly and through call_tool', () => {
  it('CT-4: 500 cases from seed 0x17110004 over two roles and an unmapped principal', async () => {
    const seen = await runProperty({ seed: 0x17110004, cases: 500, allowAll: false });
    // The generator really covered every category.
    const { refused, ...categories } = seen;
    for (const count of Object.values(categories)) expect(count).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(0);
  }, 120_000);

  it('CT-4: 200 cases from seed 0x1711a11a with allowAll, where only the snapshot refuses', async () => {
    const seen = await runProperty({ seed: 0x1711a11a, cases: 200, allowAll: true });
    expect(seen.hidden).toBe(0);
    for (const category of ['visible', 'unknown', 'declare'] as const) expect(seen[category]).toBeGreaterThan(10);
  }, 120_000);
});

// ─── call_tool's own shape ─────────────────────────────────────────────────────

describe("call_tool's own argument shape", () => {
  it.each([
    ['no name', { arguments: {} }],
    ['a numeric name', { name: 5, arguments: {} }],
    ['a null name', { name: null, arguments: {} }],
    ['arguments that are an array', { name: 'list_payments', arguments: [1] }],
    ['arguments that are null', { name: 'list_payments', arguments: null }],
    ['arguments that are a string', { name: 'list_payments', arguments: 'x' }],
    ['an extra key', { name: 'list_payments', arguments: {}, extra: 1 }],
    ['an extra key next to a hidden name', { name: 'delete_account', arguments: {}, extra: 1 }],
    ['nothing at all', {}],
  ])('call_tool shape: %s gets exactly the fixed shape error, and nothing is recorded', async (_label, args) => {
    const side = await makeSide();
    expect(await side.clients.get(BOB)!.callTool('call_tool', args)).toEqual(SHAPE_ERROR);
    expect(events(side.engine)).toEqual([]);
    expect(side.payloads).toEqual([]);
  });

  it('call_tool shape: the SDK drops an own "__proto__" key next to name before the gate; the call then runs like the direct call', async () => {
    const [direct, viaCallTool] = [await makeSide(), await makeSide()];
    const raw = JSON.parse('{"name": "list_payments", "arguments": {"k": 1}, "__proto__": {}}') as Record<string, unknown>;
    const d = await callWithWire(direct.clients.get(ALICE)!, 'list_payments', { k: 1 });
    const v = await callWithWire(viaCallTool.clients.get(ALICE)!, 'call_tool', raw);
    const results: BothWays = { direct: d.result, viaCallTool: v.result, directWire: d.wire, viaCallToolWire: v.wire };
    expect(results.direct).toEqual({ content: [{ type: 'text', text: 'ran list_payments: {"k":1}' }] });
    expectSameBothWays(results, direct, viaCallTool);
  });

  it('CT-4: a top-level "__proto__" argument key is dropped both ways; a nested one is refused both ways (D-18-37)', async () => {
    const [direct, viaCallTool] = [await makeSide(), await makeSide()];
    const top = await both(direct, viaCallTool, ALICE, 'list_payments', JSON.parse('{"__proto__": {"polluted": true}, "k": 1}') as Record<string, unknown>);
    expect(top.direct).toEqual({ content: [{ type: 'text', text: 'ran list_payments: {"k":1}' }] });
    expectSameBothWays(top, direct, viaCallTool);
    expect(Object.hasOwn(direct.payloads[0]!.args, '__proto__')).toBe(false);
    const nested = await both(direct, viaCallTool, ALICE, 'list_payments', JSON.parse('{"k": 1, "nested": {"__proto__": {"deep": true}}}') as Record<string, unknown>);
    expect(normalised(nested.direct)).toEqual(GENERIC_REFUSED);
    expectSameBothWays(nested, direct, viaCallTool);
    expect(direct.payloads).toHaveLength(1);
  });

  it('call_tool shape: call_tool sent with no arguments object gets the shape error', async () => {
    const side = await makeSide();
    expect(await side.gate.callTool(BOB, 'call_tool', undefined, new AbortController().signal)).toEqual(SHAPE_ERROR);
    expect(events(side.engine)).toEqual([]);
  });

  it('call_tool shape: arguments left out mean {} and run through the same path', async () => {
    const side = await makeSide();
    expect(await side.clients.get(ALICE)!.callTool('call_tool', { name: 'list_payments' })).toEqual({
      content: [{ type: 'text', text: 'ran list_payments: {}' }],
    });
    expect(events(side.engine)).toEqual([{ type: 'call', tool: 'list_payments', role: 'reader' }]);
  });

  it('call_tool shape: parseCallToolArguments reads own data properties only', () => {
    const accessor = Object.defineProperty({ arguments: {} }, 'name', { get: () => 'list_payments', enumerable: true });
    const inherited = Object.create({ name: 'list_payments' }) as Record<string, unknown>;
    inherited.arguments = {};
    const withSymbol = { name: 'list_payments', arguments: {}, [Symbol('extra')]: 1 };
    class Wrapper {
      name = 'list_payments';
      arguments = {};
    }
    const ownProto = JSON.parse('{"name": "list_payments", "arguments": {}, "__proto__": {}}') as unknown;
    for (const raw of [accessor, inherited, withSymbol, ownProto, new Wrapper(), [], 'call', null, undefined]) {
      expect(parseCallToolArguments(raw)).toBeUndefined();
    }
    expect(parseCallToolArguments({ name: 'x', arguments: new Map() })).toBeUndefined();
  });

  it('call_tool shape: parseCallToolArguments accepts exactly { name, arguments? }', () => {
    const inner = { customerId: 'c1' };
    expect(parseCallToolArguments({ name: 'list_payments', arguments: inner })).toEqual({
      name: 'list_payments',
      arguments: inner,
    });
    expect(parseCallToolArguments({ name: 'list_payments' })).toEqual({ name: 'list_payments', arguments: {} });
    expect(parseCallToolArguments({ name: 'list_payments', arguments: undefined })).toEqual({
      name: 'list_payments',
      arguments: {},
    });
    const nullPrototype = Object.assign(Object.create(null) as Record<string, unknown>, { k: 1 });
    expect(parseCallToolArguments({ name: '', arguments: nullPrototype })).toEqual({ name: '', arguments: nullPrototype });
  });
});

// ─── Malformed tools/call and tools/list requests (21A-fix13) ──────────────────

/**
 * Sends `params` as one raw `method` request to a gate server for `principal`, after the handshake, and returns the
 * JSON-RPC message the server answered it with. Raw, because an SDK client won't send malformed params.
 */
async function rawRequest(gate: Gate, principal: Principal, method: string, params: unknown): Promise<JSONRPCMessage> {
  const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
  const server = gate.newServer(principal);
  await server.connect(serverEnd);
  const answers = new Map<unknown, JSONRPCMessage>();
  const waiting = new Map<unknown, () => void>();
  clientEnd.onmessage = (message) => {
    if (!('id' in message)) return;
    answers.set(message.id, message);
    waiting.get(message.id)?.();
  };
  await clientEnd.start();
  const ask = async (message: { jsonrpc: '2.0'; id: number; method: string; params: unknown }): Promise<JSONRPCMessage> => {
    const answered = new Promise<void>((resolve) => waiting.set(message.id, resolve));
    await clientEnd.send(message as JSONRPCMessage);
    await answered;
    return answers.get(message.id)!;
  };
  try {
    await ask({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw-client', version: '0.0.0' } },
    });
    await clientEnd.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return await ask({ jsonrpc: '2.0', id: 2, method, params });
  } finally {
    await clientEnd.close();
    await server.close();
  }
}

/** The JSON-RPC error of a raw answer; fails the test when the answer is a result. */
function errorOf(answer: JSONRPCMessage): { code: number; message: string } {
  expect(answer).not.toHaveProperty('result');
  expect(answer).toMatchObject({ jsonrpc: '2.0', id: 2 });
  return (answer as unknown as { error: { code: number; message: string } }).error;
}

describe('malformed requests are answered by the SDK before the gate runs (SDK 2.6.0: -32602 on tools/list too)', () => {
  it.each([
    ['a numeric name', { name: 5, arguments: {} }],
    ['no name', { arguments: {} }],
    ['arguments that are a string', { name: 'create_customer', arguments: 'x' }],
    ['arguments that are an array', { name: 'create_customer', arguments: [1] }],
  ])(`tools/call with %s: -32602 "Invalid tools/call request", the SDK Server's own check on every SDK (server ${SDK_SERVER_VERSION}); nothing recorded or run`, async (_label, params) => {
    const side = await makeSide();
    const error = errorOf(await rawRequest(side.gate, BOB, 'tools/call', params));
    expect(error.code).toBe(-32602);
    expect(error.message).toMatch(/^Invalid tools\/call request: /);
    expect(events(side.engine)).toEqual([]);
    expect(side.payloads).toEqual([]);
  });

  it(`tools/list with a numeric cursor: -32602 "Invalid params for tools/list" from SDK 2.6.0, -32603 with the validator's text alone before (server ${SDK_SERVER_VERSION})`, async () => {
    // SDK 2.6.0's release: invalid params on a spec method answer -32602, no longer -32603. MCPack matches neither
    // code; its tools/list handler never runs either way, so nothing is listed or recorded.
    const side = await makeSide();
    const error = errorOf(await rawRequest(side.gate, BOB, 'tools/list', { cursor: 5 }));
    if (sdkServerAtLeast(2, 6)) {
      expect(error.code).toBe(-32602);
      expect(error.message).toMatch(/^Invalid params for tools\/list: /);
    } else {
      expect(error.code).toBe(-32603);
    }
    expect(events(side.engine)).toEqual([]);
  });

  it('the same session with well-formed params runs the call and lists the surface: the raw driver itself is sound', async () => {
    const side = await makeSide();
    const called = await rawRequest(side.gate, BOB, 'tools/call', { name: 'create_customer', arguments: { k: 1 } });
    expect(called).toMatchObject({ id: 2, result: { content: [{ type: 'text', text: 'ran create_customer: {"k":1}' }] } });
    expect(side.payloads).toHaveLength(1);
    const listed = (await rawRequest(side.gate, BOB, 'tools/list', {})) as unknown as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((tool) => tool.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
  });
});
