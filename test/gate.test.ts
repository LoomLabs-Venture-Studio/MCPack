import { describe, it, expect, afterEach, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import type { AuthInfo, CallToolResult } from '@modelcontextprotocol/server';
import { buildIndex } from '../src/index-builder.js';
import { MCPackEngine, SEARCH_ARGS_ERROR } from '../src/core.js';
import {
  CALL_TOOL_DEFINITION,
  assertNoReservedToolNames,
  createGate,
  toSdkTools,
} from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { createBuildBackend, normalizeResult, toolFailure } from '../src/backend.js';
import type { BuildToolDefinition, GateHandlerContext, ToolBackend } from '../src/backend.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { GateMode, Principal } from '../src/contracts.js';
import { admitPrincipal } from '../src/identity/limits.js';
import { createStaticPrincipal } from '../src/identity/static.js';
import type { RoleConfig, ToolDefinition } from '../src/types.js';
import { createPipeline } from '../src/pipeline/stages.js';
import type { StagedCall } from '../src/pipeline/stages.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { GateClock } from '../src/state/memory-store.js';
import { connectGate, testPrincipal, unreadablePrincipals } from './support/gate-harness.js';
import type { GateClient } from './support/gate-harness.js';
import { deepContains, newCanary } from './support/canary.js';

// IE-5 (gate) counts index builds through the real builder.
vi.mock('../src/index-builder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/index-builder.js')>();
  return { ...actual, buildIndex: vi.fn(actual.buildIndex) };
});

// R1-C-7 reads the configuration the gate gives the real pipeline.
vi.mock('../src/pipeline/stages.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/pipeline/stages.js')>();
  return { ...actual, createPipeline: vi.fn(actual.createPipeline) };
});

// ─── Test Helpers ──────────────────────────────────────────────────────────────

interface Recorded {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly ctx: GateHandlerContext;
}

const ALICE = testPrincipal({ subject: 'alice' }); // role reader
const BOB = testPrincipal({ subject: 'bob' }); // role admin ('*')
const MALLORY = testPrincipal({ subject: 'mallory' }); // no role

const ROLE_BY_SUBJECT = new Map([
  ['alice', 'reader'],
  ['bob', 'admin'],
]);
const ROLE_OF = (principal: Principal): string | undefined => ROLE_BY_SUBJECT.get(principal.subject);

const ROLES: RoleConfig = {
  reader: { tools: ['list_payments'] },
  admin: { tools: '*' },
};

function makeTool(
  name: string,
  description: string,
  recorded: Recorded[],
  result: (args: Record<string, unknown>) => unknown = () => `ran ${name}`,
): BuildToolDefinition {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: {} },
    handler: (args, ctx) => {
      recorded.push({ name, args, ctx });
      return result(args);
    },
  };
}

interface GateFixture {
  readonly gate: Gate;
  readonly engine: MCPackEngine;
  readonly recorded: Recorded[];
  readonly backendCall: ReturnType<typeof vi.fn<ToolBackend['call']>>;
  readonly toolDefinitions: readonly ToolDefinition[];
}

const engines: MCPackEngine[] = [];
const clients: GateClient[] = [];

function makeGate(opts: {
  roles?: RoleConfig;
  allowAll?: boolean;
  roleOf?: (principal: Principal) => string | undefined;
  tools?: (recorded: Recorded[]) => BuildToolDefinition[];
  backend?: ToolBackend;
  toolNames?: readonly string[];
  mode?: GateMode;
} = {}): GateFixture {
  const recorded: Recorded[] = [];
  const tools = opts.tools?.(recorded) ?? [
    makeTool('list_payments', 'List all payments for a customer', recorded),
    makeTool('create_customer', 'Create a new customer record', recorded),
    makeTool('delete_account', 'Delete a user account permanently', recorded),
  ];
  const built = createBuildBackend(tools);
  const names = built.toolDefinitions.map((t) => t.name);
  const roles = snapshotRoleConfig(opts.allowAll === true ? undefined : (opts.roles ?? ROLES), names, {
    mode: 'enforce',
    allowAll: opts.allowAll === true,
  });
  const engine = new MCPackEngine(built.toolDefinitions, { roles });
  engines.push(engine);
  const inner = opts.backend ?? built.backend;
  const backendCall = vi.fn<ToolBackend['call']>((name, args, ctx) => inner.call(name, args, ctx));
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: opts.roleOf ?? ROLE_OF,
    backend: { call: backendCall },
    toolNames: new Set(opts.toolNames ?? names),
    serverInfo: { name: 'gate-test', version: '0.0.0' },
    schemas: new Map(built.toolDefinitions.map((t) => [t.name, t.inputSchema])),
    ...(opts.mode === undefined ? {} : { mode: opts.mode }),
  });
  return { gate, engine, recorded, backendCall, toolDefinitions: built.toolDefinitions };
}

async function connect(gate: Gate, principal: Principal, opts?: { implicitHandle?: string }): Promise<GateClient> {
  const client = await connectGate(gate, principal, opts);
  clients.push(client);
  return client;
}

/** Connect an SDK client to any server; `authInfo` rides on every message the client sends. */
async function rawConnect(server: Server, authInfo?: AuthInfo): Promise<Client> {
  const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
  if (authInfo !== undefined) {
    const send = clientEnd.send.bind(clientEnd);
    clientEnd.send = (message, options) => send(message, { ...options, authInfo });
  }
  await server.connect(serverEnd);
  const client = new Client({ name: 'gate-test-raw', version: '0.0.0' });
  await client.connect(clientEnd);
  clients.push({ close: () => client.close() } as GateClient);
  return client;
}

/** The generic refusal with its random decision ID. */
const GENERIC = /^Refused\. \(decision dec_[A-Za-z0-9_-]{22}\)$/;

function unknownTool(name: string): CallToolResult {
  return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
}

function text(value: string): CallToolResult {
  return { content: [{ type: 'text', text: value }] };
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const engine of engines.splice(0)) engine.destroy();
  vi.restoreAllMocks();
});

// ─── IE-11: the standard surface ────────────────────────────────────────────────

describe('gate: the standard tool surface', () => {
  it('IE-11: tools/list is exactly search_tools, declare_intent and call_tool for a mapped, an unmapped and an allowAll caller', async () => {
    const { gate } = makeGate();
    const { gate: allowAllGate } = makeGate({ allowAll: true });

    const lists = [
      await (await connect(gate, ALICE)).listTools(),
      await (await connect(gate, MALLORY)).listTools(),
      await (await connect(allowAllGate, MALLORY)).listTools(),
    ];
    for (const tools of lists) {
      expect(tools.map((t) => t.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
      expect(tools).toEqual(lists[0]);
    }
    expect(lists[0]![2]).toEqual(CALL_TOOL_DEFINITION);
    expect(gate.listTools().map((t) => t.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
  });

  it('IE-11: the call_tool definition is frozen, and tools/list hands the SDK copies', () => {
    expect(Object.isFrozen(CALL_TOOL_DEFINITION)).toBe(true);
    expect(Object.isFrozen(CALL_TOOL_DEFINITION.inputSchema)).toBe(true);
    const [copy] = toSdkTools([CALL_TOOL_DEFINITION]);
    expect(copy).toEqual(CALL_TOOL_DEFINITION);
    expect(copy).not.toBe(CALL_TOOL_DEFINITION);
    copy!.description = 'changed';
    expect(CALL_TOOL_DEFINITION.description).toContain('Call a tool that you found with search_tools');
  });

  it.each(['search_tools', 'call_tool', 'declare_intent'])(
    'IE-11: a user tool named %s is refused at startup',
    (name) => {
      const message = `MCPack: tool name "${name}" is reserved by MCPack's standard tool surface. Rename the tool.`;
      expect(() => assertNoReservedToolNames(['list_payments', name])).toThrow(message);
      expect(() => makeGate({ tools: (recorded) => [makeTool(name, 'clash', recorded)] })).toThrow(message);
    },
  );

  it.each([
    ['an unknown key', { query: 'payments', extra: true }],
    ['no query', {}],
    ['a query that is not a string', { query: 42 }],
  ])('IE-11: search_tools with %s returns the engine\'s fixed argument error and records no search', async (_label, args) => {
    const { gate, engine } = makeGate();
    const client = await connect(gate, BOB);
    expect(await client.callTool('search_tools', args)).toEqual({
      content: [{ type: 'text', text: SEARCH_ARGS_ERROR }],
      isError: true,
    });
    expect(engine.getAnalytics().searches).toEqual([]);
  });

  it('IE-11: ordinary names, including Object.prototype member names, are not reserved', () => {
    expect(() => assertNoReservedToolNames(['list_payments', 'constructor', '__proto__', 'searchTools'])).not.toThrow();
  });
});

// ─── IE-7 (gate): the startup snapshot ──────────────────────────────────────────

describe('gate: names outside the startup snapshot', () => {
  it('IE-7 (gate): with allowAll, a name outside the snapshot gets Unknown tool and the backend is not called', async () => {
    const { gate, backendCall, engine } = makeGate({ allowAll: true });
    const client = await connect(gate, MALLORY);

    expect(await client.callTool('unlisted_tool')).toEqual(unknownTool('unlisted_tool'));
    expect(await client.callTool('call_tool', { name: 'unlisted_tool', arguments: {} })).toEqual(
      unknownTool('unlisted_tool'),
    );
    expect(backendCall).not.toHaveBeenCalled();
    // A name outside the snapshot is recorded, and so counted, as its keyed hash (19-11).
    const denials = engine.getAnalytics().denials;
    expect(denials.map((d) => d.role)).toEqual(['', '']);
    expect(denials[0]!.tool).toMatch(/^hmac-sha384:[^:]+:[0-9a-f]{96}$/);
    expect(denials[1]!.tool).toBe(denials[0]!.tool);
  });

  it('IE-7 (gate): a tool the backend serves but the snapshot lacks is refused, even for a "*" role', async () => {
    // The backend has a handler for delete_account; the gate's snapshot does not list it.
    const { gate, backendCall, recorded } = makeGate({ toolNames: ['list_payments', 'create_customer'] });
    const client = await connect(gate, BOB);

    expect(await client.callTool('delete_account')).toEqual(unknownTool('delete_account'));
    expect(await client.callTool('call_tool', { name: 'delete_account' })).toEqual(unknownTool('delete_account'));
    expect(backendCall).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);

    expect(await client.callTool('create_customer')).toEqual(text('ran create_customer'));
  });

  it('IE-7 (gate): the snapshot is a copy; changing the caller\'s set after setup has no effect', async () => {
    const names = new Set(['list_payments']);
    const recorded: Recorded[] = [];
    const built = createBuildBackend([
      makeTool('list_payments', 'List payments', recorded),
      makeTool('delete_account', 'Delete account', recorded),
    ]);
    const engine = new MCPackEngine(built.toolDefinitions, { roles: undefined });
    engines.push(engine);
    const gate = createGate({
      mode: 'enforce',
      engine,
      roles: undefined,
      roleOf: () => undefined,
      backend: built.backend,
      toolNames: names,
      serverInfo: { name: 'gate-test', version: '0.0.0' },
    });
    names.add('delete_account');

    expect(await gate.callTool(BOB, 'delete_account', {}, signal())).toEqual(unknownTool('delete_account'));
    expect(recorded).toEqual([]);
  });
});

// ─── Own-property lookups ───────────────────────────────────────────────────────

describe('gate: Object.prototype member names are names, never inherited members', () => {
  const PROTO_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'prototype'];

  it.each(PROTO_NAMES)('own-properties: "%s" as a tool name gets Unknown tool, directly and through call_tool', async (name) => {
    for (const fixture of [makeGate({ allowAll: true }), makeGate()]) {
      const client = await connect(fixture.gate, BOB);
      const direct = await client.callTool(name);
      const directWire = client.lastResultJson();
      const viaCallTool = await client.callTool('call_tool', { name, arguments: {} });
      expect(direct).toEqual(unknownTool(name));
      expect(viaCallTool).toEqual(direct);
      expect(client.lastResultJson()).toBe(directWire);
      expect(fixture.backendCall).not.toHaveBeenCalled();
    }
  });

  it.each(PROTO_NAMES)('own-properties: a role mapping that answers "%s" grants nothing', async (role) => {
    const { gate, backendCall } = makeGate({ roleOf: () => role });
    const client = await connect(gate, BOB);
    for (const name of ['list_payments', 'delete_account']) {
      expect(await client.callTool(name)).toEqual(unknownTool(name));
    }
    const found = (await client.search({ query: 'payments customer account' })) as { total_available: number };
    expect(found.total_available).toBe(0);
    expect(backendCall).not.toHaveBeenCalled();
  });
});

// ─── IH-5: a call never marks a schema delivered ────────────────────────────────

describe('gate: schema delivery', () => {
  interface SearchResponse {
    tools: Array<{ name: string; loaded?: boolean; schema?: object }>;
    session_handle?: string;
  }

  it('IH-5: with an implicit handle, direct and call_tool calls never mark a schema delivered; a full search does', async () => {
    const { gate, engine } = makeGate();
    const handle = engine.mintSessionHandle(ALICE.quotaKey);
    const client = await connect(gate, ALICE, { implicitHandle: handle });

    expect(await client.callTool('list_payments')).toEqual(text('ran list_payments'));
    expect(await client.callTool('call_tool', { name: 'list_payments', arguments: {} })).toEqual(
      text('ran list_payments'),
    );

    const first = (await client.search({ query: 'payments' })) as SearchResponse;
    expect(first.session_handle).toBe(handle);
    expect(first.tools).toEqual([
      expect.objectContaining({ name: 'list_payments', loaded: false, schema: expect.any(Object) }),
    ]);

    const second = (await client.search({ query: 'payments' })) as SearchResponse;
    expect(second.tools).toEqual([{ name: 'list_payments', loaded: true }]);
  });

  it('IH-5: without a handle, search keeps no state and always returns full schemas', async () => {
    const { gate } = makeGate();
    const client = await connect(gate, ALICE);
    for (let i = 0; i < 2; i++) {
      const response = (await client.search({ query: 'payments' })) as SearchResponse;
      expect(response.session_handle).toBeUndefined();
      expect(response.tools).toEqual([expect.objectContaining({ name: 'list_payments', loaded: false })]);
    }
  });
});

// ─── handler-context: what a handler receives ───────────────────────────────────

describe('gate: what a handler receives', () => {
  it('handler-context: the context has exactly toolName, principal, role and signal, and is frozen', async () => {
    const { gate, recorded } = makeGate();
    const client = await connect(gate, ALICE);
    await client.callTool('list_payments', { customerId: 'c1' });
    await client.callTool('call_tool', { name: 'list_payments', arguments: { customerId: 'c1' } });

    expect(recorded).toHaveLength(2);
    for (const { ctx, args } of recorded) {
      expect(Object.keys(ctx).sort()).toEqual(['principal', 'role', 'signal', 'toolName']);
      expect(ctx.toolName).toBe('list_payments');
      expect(ctx.principal).toBe(ALICE);
      expect(ctx.role).toBe('reader');
      expect(ctx.signal).toBeInstanceOf(AbortSignal);
      expect(Object.isFrozen(ctx)).toBe(true);
      expect(args).toEqual({ customerId: 'c1' });
    }
  });

  it('handler-context: no token, AuthInfo, session ID or request _meta reaches the handler; of the _meta, enforce hands the backend nothing and watch the extension key, never the token (21A-21b)', async () => {
    const canary = newCanary();
    const authInfo: AuthInfo = { token: `token-${canary}`, clientId: `client-${canary}`, scopes: [canary], extra: { canary } };

    // Positive control: the same connection setup does deliver the canary to an SDK handler's context.
    const control = new Server({ name: 'control', version: '0.0.0' }, { capabilities: { tools: {} } });
    let controlCtx: unknown;
    control.setRequestHandler('tools/call', (_request, ctx) => {
      controlCtx = ctx;
      return text('ok');
    });
    const controlClient = await rawConnect(control, authInfo);
    await controlClient.callTool({ name: 'any', arguments: {}, _meta: { canary } });
    expect(deepContains(controlCtx, canary)).toBeDefined();

    for (const mode of ['enforce', 'watch'] as const) {
      const { gate, recorded, backendCall } = makeGate({ mode });
      const client = await rawConnect(gate.newServer(BOB), authInfo);
      await client.callTool({ name: 'list_payments', arguments: { note: 'plain' }, _meta: { canary } });
      await client.callTool({
        name: 'call_tool',
        arguments: { name: 'list_payments', arguments: { note: 'plain' } },
        _meta: { canary },
      });

      // The handler's context has its four keys and nothing of the request (its `_meta` is 21A-22's).
      expect(recorded).toHaveLength(2);
      expect(deepContains(recorded, canary)).toBeUndefined();
      for (const key of ['token', 'authInfo', 'sessionId', '_meta', 'mcpReq', 'http']) {
        expect(deepContains(recorded, key)).toBeUndefined();
      }
      // What the gate hands the backend: enforce drops an extension no rule allows; watch forwards it as sent.
      const forwarded = backendCall.mock.calls.map((call) => call[3]);
      expect(forwarded).toEqual(mode === 'enforce' ? [undefined, undefined] : [{ canary }, { canary }]);
      expect(deepContains(backendCall.mock.calls, `token-${canary}`)).toBeUndefined();
      expect(deepContains(backendCall.mock.calls, `client-${canary}`)).toBeUndefined();
      gate.destroy();
    }
  });

  it('handler-context: arguments reach the handler as a structured clone, never the caller\'s object', async () => {
    const recorded: Recorded[] = [];
    const { gate } = makeGate({
      tools: () => [
        makeTool('list_payments', 'List payments', recorded, (args) => {
          (args.nested as { list: unknown[] }).list.push('added by the handler');
          return 'ok';
        }),
      ],
    });
    for (const viaCallTool of [false, true]) {
      const original: { nested: { list: unknown[] } } = { nested: { list: [1, { deep: 'é' }] } };
      const args = viaCallTool ? { name: 'list_payments', arguments: original } : original;
      await gate.callTool(BOB, viaCallTool ? 'call_tool' : 'list_payments', args, signal());

      const got = recorded.at(-1)!.args as { nested: { list: unknown[] } };
      expect(got).not.toBe(original);
      expect(got.nested).not.toBe(original.nested);
      expect(original.nested.list).toEqual([1, { deep: 'é' }]); // the handler's push did not reach the caller
      original.nested.list.push('added by the caller');
      expect(got.nested.list).toEqual([1, { deep: 'é' }, 'added by the handler']);
    }
  });

  it('handler-context: a "__proto__" or "constructor" key at any depth is refused before any handler runs (D-18-37)', async () => {
    const { gate, recorded } = makeGate();
    for (const json of [
      '{"constructor": "c"}',
      '{"nested": {"__proto__": {"deep": true}}}',
      '{"nested": [{"prototype": 1}]}',
    ]) {
      for (const result of [
        await gate.callTool(BOB, 'list_payments', JSON.parse(json), signal()),
        await gate.callTool(BOB, 'call_tool', { name: 'list_payments', arguments: JSON.parse(json) }, signal()),
      ]) {
        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toMatch(GENERIC);
      }
    }
    // An own top-level "__proto__" is refused here; call_tool drops it, as the SDK does for a direct call.
    const own = await gate.callTool(BOB, 'list_payments', JSON.parse('{"__proto__": {"polluted": true}}'), signal());
    expect((own.content[0] as { text: string }).text).toMatch(GENERIC);
    expect(recorded).toHaveLength(0);
    expect(({} as { polluted?: unknown; deep?: unknown }).polluted).toBeUndefined();
  });

  it('handler-context: a tool without a rulebook entry keeps extra keys unless its schema is closed, and gets its own copy of the arguments as sent (D-18-37, P1-5)', async () => {
    const { gate, recorded } = makeGate();
    const sent = { zeta: 1, alpha: { b: 2, a: 1 }, z: -0, plan_handle: 'pln_x' };
    await gate.callTool(BOB, 'list_payments', sent, signal());
    expect(recorded).toHaveLength(1);
    // Keys in the order sent (P1-5); values as the canonical form gives them (-0 is 0); reserved names stripped.
    expect(JSON.stringify(recorded[0]!.args)).toBe('{"zeta":1,"alpha":{"b":2,"a":1},"z":0}');
    expect(Object.is(recorded[0]!.args.z, 0)).toBe(true);
    expect(recorded[0]!.args).not.toHaveProperty('plan_handle');
    // Plain objects, as a parse of the canonical form made them: a copy, never the caller's object.
    expect(Object.getPrototypeOf(recorded[0]!.args)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(recorded[0]!.args.alpha)).toBe(Object.prototype);
    expect(Object.isFrozen(recorded[0]!.args)).toBe(false);
    expect(recorded[0]!.args.alpha).not.toBe(sent.alpha);
  });

  it('handler-context: no arguments become {}', async () => {
    const { gate, recorded } = makeGate();
    expect(await gate.callTool(BOB, 'list_payments', undefined, signal())).toEqual(text('ran list_payments'));
    expect(recorded[0]!.args).toEqual({});
  });

  it.each([
    ['an array', [1, 2]],
    ['a string', 'x'],
    ['null', null],
    ['a Date', new Date(0)],
    ['a class instance', new (class Point {})()],
    ['an object holding a function', { run: () => 1 }],
  ])('handler-context: arguments that are %s fail without running the handler', async (_label, args) => {
    const { gate, recorded, backendCall, engine } = makeGate();
    const refused = await gate.callTool(BOB, 'list_payments', args, signal());
    expect(refused.isError).toBe(true);
    expect((refused.content[0] as { text: string }).text).toMatch(GENERIC);
    expect(backendCall).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(engine.getAnalytics().calls).toEqual([]);
    // The decision comes first: a hidden tool is refused whatever its arguments.
    expect(await gate.callTool(ALICE, 'delete_account', args, signal())).toEqual(unknownTool('delete_account'));
  });

  it.each([
    ['throws', () => { throw new Error('mapping service down'); }],
    ['returns a non-string', () => 42 as unknown as string],
  ])('handler-context: a role mapping that %s gives no role (fail closed)', async (_label, roleOf) => {
    const { gate, engine, backendCall } = makeGate({ roleOf });
    const client = await connect(gate, BOB);
    expect(await client.callTool('list_payments')).toEqual(unknownTool('list_payments'));
    const found = (await client.search({ query: 'payments customer account' })) as { total_available: number };
    expect(found.total_available).toBe(0);
    expect(backendCall).not.toHaveBeenCalled();
    expect(engine.getAnalytics().denials.map((d) => d.role)).toEqual(['']);
  });

  it('handler-context: without a principal every name is refused, search_tools included, even with allowAll', async () => {
    for (const fixture of [makeGate(), makeGate({ allowAll: true })]) {
      const client = await rawConnect(fixture.gate.newServer(undefined));
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
      expect(await client.callTool({ name: 'list_payments', arguments: {} })).toEqual(unknownTool('list_payments'));
      expect(await client.callTool({ name: 'search_tools', arguments: { query: 'payments' } })).toEqual(
        unknownTool('search_tools'),
      );
      expect(
        await client.callTool({ name: 'call_tool', arguments: { name: 'list_payments', arguments: {} } }),
      ).toEqual(unknownTool('list_payments'));
      expect(fixture.backendCall).not.toHaveBeenCalled();
      // No caller to record, so no denial (19-11).
      expect(fixture.engine.getAnalytics().denials).toEqual([]);
      expect(fixture.engine.getAnalytics().searches).toEqual([]);
    }
  });
});

// ─── backend: results, failures and duplicates ──────────────────────────────────

describe('build backend', () => {
  const FULL: CallToolResult = { content: [{ type: 'text', text: 'already shaped' }], structuredContent: { ok: true } };

  it.each([
    ['a full CallToolResult', FULL, FULL],
    ['a string', 'plain text', text('plain text')],
    ['a plain object', { payments: [{ id: 'p1' }] }, text('{"payments":[{"id":"p1"}]}')],
    ['a number', 5, text('5')],
    ['undefined', undefined, text('')],
    ['null', null, text('')],
  ])('backend: normalizeResult turns %s into a tool result', (_label, value, expected) => {
    expect(normalizeResult(value)).toEqual(expected);
  });

  it('backend: normalizeResult passes a result with a content array through as the same object', () => {
    expect(normalizeResult(FULL)).toBe(FULL);
  });

  it('backend: handler results reach the client normalized, and every completed call is a call event, an isError result included (19-11)', async () => {
    const results: Record<string, unknown> = {
      full: FULL,
      plain: 'plain text',
      object: { payments: [] },
      nothing: undefined,
      clean_error: { content: [{ type: 'text', text: 'validation failed' }], isError: true },
    };
    const { gate, engine } = makeGate({
      allowAll: true,
      tools: (recorded) =>
        Object.entries(results).map(([name, value]) => makeTool(name, `${name} tool`, recorded, () => value)),
    });
    const client = await connect(gate, MALLORY);

    expect(await client.callTool('full')).toEqual(FULL);
    expect(await client.callTool('plain')).toEqual(text('plain text'));
    expect(await client.callTool('object')).toEqual(text('{"payments":[]}'));
    expect(await client.callTool('nothing')).toEqual(text(''));
    expect(await client.callTool('clean_error')).toEqual(results.clean_error);
    expect(engine.getAnalytics().calls.map((c) => c.tool)).toEqual(['full', 'plain', 'object', 'nothing', 'clean_error']);
  });

  it.each([
    ['an Error', new Error('connection refused'), 'Tool "fails" failed: connection refused'],
    ['an Error with an empty message', new Error(''), 'Tool "fails" failed: '],
    ['a string', 'boom', 'Tool "fails" failed: Unknown error'],
    ['null', null, 'Tool "fails" failed: Unknown error'],
    ['an object whose message is not a string', { message: 42 }, 'Tool "fails" failed: Unknown error'],
  ])('backend: a handler that throws %s gives the failure text, and is a completed call (19-11)', async (_label, thrown, message) => {
    const { gate, engine } = makeGate({
      allowAll: true,
      tools: () => [
        {
          name: 'fails',
          inputSchema: { type: 'object' },
          handler: () => {
            throw thrown;
          },
        },
      ],
    });
    const client = await connect(gate, MALLORY);
    const expected = { content: [{ type: 'text', text: message }], isError: true };
    expect(await client.callTool('fails')).toEqual(expected);
    expect(await client.callTool('call_tool', { name: 'fails', arguments: {} })).toEqual(expected);
    expect(toolFailure('fails', thrown)).toEqual(expected);
    expect(engine.getAnalytics().calls.map((c) => c.tool)).toEqual(['fails', 'fails']);
  });

  it('backend: a backend that rejects gives the failure text, and is a completed call (19-11)', async () => {
    const backend: ToolBackend = {
      call: async () => {
        throw new Error('upstream unavailable');
      },
    };
    const { gate, engine } = makeGate({ backend });
    expect(await gate.callTool(BOB, 'list_payments', {}, signal())).toEqual({
      content: [{ type: 'text', text: 'Tool "list_payments" failed: upstream unavailable' }],
      isError: true,
    });
    expect(engine.getAnalytics().calls.map((c) => c.tool)).toEqual(['list_payments']);
  });

  it('backend: duplicate tool names warn once per duplicate and the last definition wins', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recorded: Recorded[] = [];
    const { backend, toolDefinitions } = createBuildBackend([
      makeTool('dupe', 'first definition', recorded, () => 'first'),
      makeTool('other', 'other tool', recorded),
      makeTool('dupe', 'second definition', recorded, () => 'second'),
    ]);

    expect(warn.mock.calls).toEqual([['MCPack: duplicate tool name "dupe" in config.tools. Last definition wins.']]);
    expect(toolDefinitions.map((t) => [t.name, t.description])).toEqual([
      ['dupe', 'second definition'],
      ['other', 'other tool'],
    ]);
    expect(toolDefinitions.some((t) => 'handler' in t)).toBe(false);
    const ctx: GateHandlerContext = { toolName: 'dupe', principal: BOB, role: undefined, signal: signal() };
    expect(await backend.call('dupe', {}, ctx)).toEqual(text('second'));
  });

  it('backend: a tool without a handler function is refused at startup', () => {
    const broken = { name: 'broken', inputSchema: { type: 'object' } } as unknown as BuildToolDefinition;
    expect(() => createBuildBackend([broken])).toThrow('MCPack: tool "broken" has no handler function.');
  });

  it('backend: the build backend rejects a name it has no handler for (wiring guard)', async () => {
    const { backend } = createBuildBackend([makeTool('only', 'only tool', [])]);
    const ctx: GateHandlerContext = { toolName: 'missing', principal: BOB, role: undefined, signal: signal() };
    await expect(backend.call('missing', {}, ctx)).rejects.toThrow('MCPack: no handler for tool "missing".');
  });

  it('backend: a handler is called with this undefined', async () => {
    let seenThis: unknown = 'not called';
    const { backend } = createBuildBackend([
      {
        name: 'probe',
        inputSchema: { type: 'object' },
        handler(this: unknown) {
          seenThis = this;
          return 'ok';
        },
      },
    ]);
    await backend.call('probe', {}, { toolName: 'probe', principal: BOB, role: undefined, signal: signal() });
    expect(seenThis).toBeUndefined();
  });
});

// ─── IE-5 (gate): built once ────────────────────────────────────────────────────

describe('gate: built once, served many times', () => {
  it('IE-5 (gate): one gate creates 100 servers and the index is built once', async () => {
    vi.mocked(buildIndex).mockClear();
    const { gate } = makeGate();
    expect(buildIndex).toHaveBeenCalledTimes(1);

    const servers = Array.from({ length: 100 }, () => gate.newServer(BOB));
    expect(new Set(servers).size).toBe(100);
    for (const server of servers.slice(0, 3)) {
      const client = await rawConnect(server);
      await client.callTool({ name: 'search_tools', arguments: { query: 'payments' } });
      await client.callTool({ name: 'list_payments', arguments: {} });
    }
    expect(buildIndex).toHaveBeenCalledTimes(1);
  });
});

// ─── W5-L1: anything that is not a usable principal is no principal ─────────────

describe('gate: a caller without a usable principal is refused (QA W5-L1)', () => {
  const NOT_PRINCIPALS: Array<[string, unknown]> = [
    ['undefined', undefined],
    ['null (the IdentityResolver refusal value)', null],
    ['a string', 'alice'],
    ['a number', 42],
    ['an array', Object.freeze([])],
    ['a frozen principal without a quotaKey', Object.freeze({ ...BOB, quotaKey: undefined })],
    ['a frozen principal with an empty subject', Object.freeze({ ...BOB, subject: '' })],
    ['a frozen principal of an unknown kind', Object.freeze({ ...BOB, kind: 'admin' })],
    ['a frozen principal whose delegation is not an array', Object.freeze({ ...BOB, delegation: 'none' })],
    ['a frozen object whose fields are only inherited', Object.freeze(Object.create(BOB) as object)],
  ];

  it.each(NOT_PRINCIPALS)('W5-L1: %s gets Unknown tool on every method, directly and through call_tool, even with allowAll', async (_label, caller) => {
    for (const fixture of [makeGate({ allowAll: true }), makeGate()]) {
      const asCaller = caller as Principal | null | undefined;
      expect(await fixture.gate.callTool(asCaller, 'list_payments', {}, signal())).toEqual(unknownTool('list_payments'));
      expect(await fixture.gate.callTool(asCaller, 'call_tool', { name: 'list_payments', arguments: {} }, signal())).toEqual(
        unknownTool('list_payments'),
      );
      expect(await fixture.gate.callTool(asCaller, 'search_tools', { query: 'payments' }, signal())).toEqual(
        unknownTool('search_tools'),
      );
      expect(fixture.backendCall).not.toHaveBeenCalled();
      const analytics = fixture.engine.getAnalytics();
      // No caller to record, so no denial (19-11).
      expect(analytics.denials).toEqual([]);
      expect(analytics.searches).toEqual([]);
    }
  });

  it.each(NOT_PRINCIPALS)('W5-L1: a server from newServer(%s) refuses every call over the wire', async (_label, caller) => {
    const fixture = makeGate({ allowAll: true });
    const client = await rawConnect(fixture.gate.newServer(caller as Principal | null | undefined));
    expect(await client.callTool({ name: 'list_payments', arguments: {} })).toEqual(unknownTool('list_payments'));
    expect(await client.callTool({ name: 'call_tool', arguments: { name: 'list_payments', arguments: {} } })).toEqual(
      unknownTool('list_payments'),
    );
    expect(await client.callTool({ name: 'search_tools', arguments: { query: 'payments' } })).toEqual(
      unknownTool('search_tools'),
    );
    expect(fixture.backendCall).not.toHaveBeenCalled();
  });

  it('W5-L1: a usable principal still works on the same gate (control)', async () => {
    const { gate, recorded } = makeGate({ allowAll: true });
    expect(await gate.callTool(BOB, 'list_payments', {}, signal())).toEqual(text('ran list_payments'));
    expect(recorded[0]!.ctx.principal).toBe(BOB);
  });
});

// ─── W5-L2: a thrown value whose message can't be read ──────────────────────────

describe('build backend: a thrown value whose message cannot be read gives Unknown error (QA W5-L2)', () => {
  const unreadable = (): Array<[string, () => unknown]> => [
    ['an object whose message getter throws', () => Object.defineProperty({}, 'message', { get: () => { throw new Error('GETTER-SECRET'); } })],
    ['a Proxy whose has trap throws', () => new Proxy({}, { has: () => { throw new Error('HAS-SECRET'); } })],
    ['a Proxy whose get trap throws', () => new Proxy({ message: 'x' }, { get: () => { throw new Error('GET-SECRET'); } })],
  ];
  const UNKNOWN = { content: [{ type: 'text', text: 'Tool "fails" failed: Unknown error' }], isError: true };

  it.each(unreadable())('W5-L2: a handler that throws %s gets Unknown error, directly and through call_tool', async (_label, make) => {
    const { gate, engine } = makeGate({
      allowAll: true,
      tools: () => [{ name: 'fails', inputSchema: { type: 'object' }, handler: () => { throw make(); } }],
    });
    const client = await connect(gate, MALLORY);
    expect(await client.callTool('fails')).toEqual(UNKNOWN);
    expect(await client.callTool('call_tool', { name: 'fails', arguments: {} })).toEqual(UNKNOWN);
    expect(toolFailure('fails', make())).toEqual(UNKNOWN);
    // A completed call all the same (19-11).
    expect(engine.getAnalytics().calls.map((c) => c.tool)).toEqual(['fails', 'fails']);
  });

  it.each(unreadable())('W5-L2: a backend that rejects with %s gets Unknown error from the gate', async (_label, make) => {
    const backend: ToolBackend = { call: async () => { throw make(); } };
    const { gate } = makeGate({ backend });
    expect(await gate.callTool(BOB, 'list_payments', {}, signal())).toEqual({
      content: [{ type: 'text', text: 'Tool "list_payments" failed: Unknown error' }],
      isError: true,
    });
  });

  it('W5-L2: a message getter is read once, and a readable string message is still used', async () => {
    let reads = 0;
    const once = Object.defineProperty({}, 'message', { get: () => (++reads === 1 ? 'first read' : 'second read') });
    expect(toolFailure('t', once)).toEqual({ content: [{ type: 'text', text: 'Tool "t" failed: first read' }], isError: true });
    expect(reads).toBe(1);
  });
});

// ─── Review round 1, batch C (R1-C) ─────────────────────────────────────────────

describe('review round 1 (R1-C)', () => {
  it('R1-C-7: the gate hands its clock to the pipeline as config.now, so every stage reads the gate clock', async () => {
    let wall = Date.UTC(2026, 11, 7, 12);
    const store = createMemoryStateStore({ clock: createGateClock({ wall: () => wall }) });
    const built = createBuildBackend([makeTool('list_payments', 'List all payments for a customer', [])]);
    const names = built.toolDefinitions.map((t) => t.name);
    const roles = snapshotRoleConfig(ROLES, names, { mode: 'enforce', allowAll: false });
    const engine = new MCPackEngine(built.toolDefinitions, { roles });
    engines.push(engine);
    const seen: number[] = [];
    vi.mocked(createPipeline).mockClear();
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: ROLE_OF, backend: built.backend, toolNames: new Set(names),
      serverInfo: { name: 'gate-clock', version: '0.0.0' },
      schemas: new Map(built.toolDefinitions.map((t) => [t.name, t.inputSchema])),
      store,
      hooks: { reserve: (call: StagedCall) => (seen.push(call.now), true) },
    });
    expect(createPipeline).toHaveBeenCalledTimes(1);
    const config = vi.mocked(createPipeline).mock.calls[0]![0];
    expect(typeof config.now).toBe('function');
    expect(config.now!()).toBe(wall);
    wall += 5_000;
    expect(config.now!()).toBe(wall);
    // A call reads that clock, never the wall clock of the process. (An operation ID makes this
    // call reach the reservation hook; a call that needs nothing but dispatch never does, P1-5.)
    await gate.callTool(BOB, 'list_payments', {}, signal(), { operationId: 'op-clock' });
    expect(seen).toEqual([wall]);
    gate.destroy();
  });

  it('D-18-51: a store clock without alarm() (one written before D-18-51) still drives the gate, which reports no alarm', async () => {
    let wall = Date.UTC(2026, 11, 8, 12);
    const legacy = { now: () => wall, observe: (_ts: number) => undefined };
    const store = createMemoryStateStore({ clock: legacy as unknown as GateClock });
    const built = createBuildBackend([makeTool('list_payments', 'List all payments for a customer', [])]);
    const names = built.toolDefinitions.map((t) => t.name);
    const roles = snapshotRoleConfig(ROLES, names, { mode: 'enforce', allowAll: false });
    const engine = new MCPackEngine(built.toolDefinitions, { roles });
    engines.push(engine);
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: ROLE_OF, backend: built.backend, toolNames: new Set(names),
      serverInfo: { name: 'gate-clock', version: '0.0.0' },
      schemas: new Map(built.toolDefinitions.map((t) => [t.name, t.inputSchema])),
      store,
    });
    expect(gate.now()).toBe(wall);
    wall -= 60_000;
    expect(gate.now()).toBe(wall);
    expect(gate.clockMetrics()).toEqual({ alarms: 0, active: false, stepMs: 0, largestStepMs: 0, refusals: 0, sweepsPaused: 0, recordsLost: 0 });
    // declare_intent, which the alarm would refuse, answers as it does without one.
    const declared = await gate.callTool(BOB, 'declare_intent', { goal: 'g', tools: ['list_payments'] }, signal());
    expect((declared.content[0] as { text: string }).text).not.toMatch(/CLOCK_UNAVAILABLE/);
    expect(gate.clockMetrics().refusals).toBe(0);
    gate.destroy();
  });
});

// ─── Principals from outside (draft §7; 20-07b) ─────────────────────────────────

describe('gate: a principal handed to createGate goes through the identity check (draft §7)', () => {
  const CREATE_GATE_LINE = "MCPack: a caller of createGate gave a principal over MCPack's identity limits; it was refused.";
  /** The identity-limit lines console.warn printed. */
  const limitLines = (warn: { mock: { calls: unknown[][] } }): unknown[] =>
    warn.mock.calls.map((call) => call[0]).filter((line) => typeof line === 'string' && line.includes('identity limits'));
  const scopes = (n: number): readonly string[] => Object.freeze(Array.from({ length: n }, (_, i) => `scope-${i}`));
  /** Every caller is admin ('*'), whatever its subject: only the identity check can refuse it. */
  const ADMIN = (): string => 'admin';

  it('a principal over the scope limit is refused on every path as an unusable one is, and nothing runs or is recorded; the createGate line is printed once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { gate, engine, backendCall } = makeGate({ roleOf: ADMIN });
    const over = Object.freeze({ ...BOB, scopes: scopes(129) }) as Principal;
    expect(await gate.callTool(over, 'list_payments', {}, signal())).toEqual(unknownTool('list_payments'));
    expect(await gate.callTool(over, 'call_tool', { name: 'list_payments', arguments: {} }, signal())).toEqual(unknownTool('list_payments'));
    expect(await gate.callTool(over, 'search_tools', { query: 'payments' }, signal())).toEqual(unknownTool('search_tools'));
    expect(await gate.callTool(over, 'declare_intent', { goal: 'list payments', tools: ['list_payments'] }, signal())).toEqual(
      unknownTool('declare_intent'),
    );
    await gate.scanRefused(over, 'invisible');
    const client = await rawConnect(gate.newServer(over));
    expect(await client.callTool({ name: 'list_payments', arguments: {} })).toEqual(unknownTool('list_payments'));
    expect(backendCall).not.toHaveBeenCalled();
    expect(engine.getAnalytics().denials).toEqual([]);
    expect(limitLines(warn)).toEqual([CREATE_GATE_LINE]);
    // At the limit, the same principal is served.
    expect(await gate.callTool(Object.freeze({ ...BOB, scopes: scopes(128) }) as Principal, 'list_payments', {}, signal())).toEqual(
      text('ran list_payments'),
    );
  });

  it('carry 14: a lone surrogate in the subject or a scope is refused as an unusable principal, silently', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { gate, backendCall } = makeGate({ roleOf: ADMIN });
    for (const lone of [{ subject: 'bob\uD800' }, { scopes: Object.freeze(['payments', '\uDC00']) }]) {
      const caller = Object.freeze({ ...BOB, ...lone }) as Principal;
      expect(await gate.callTool(caller, 'list_payments', {}, signal())).toEqual(unknownTool('list_payments'));
      expect(await gate.callTool(caller, 'call_tool', { name: 'list_payments', arguments: {} }, signal())).toEqual(unknownTool('list_payments'));
    }
    expect(backendCall).not.toHaveBeenCalled();
    expect(limitLines(warn)).toEqual([]);
  });

  it('a shallow-frozen principal: what a call used doesn\'t change when its scopes array changes later, and the next call is checked again', async () => {
    const { gate, recorded } = makeGate({ roleOf: ADMIN });
    const mutable = ['payments:read'];
    const shallow = Object.freeze({ ...BOB, scopes: mutable }) as Principal;
    expect(await gate.callTool(shallow, 'list_payments', {}, signal())).toEqual(text('ran list_payments'));
    const first = recorded[0]!.ctx.principal;
    expect(first).not.toBe(shallow);
    expect(Object.isFrozen(first.scopes)).toBe(true);
    mutable.push('payments:write');
    expect(first.scopes).toEqual(['payments:read']);
    // The next call copies and checks what the principal holds then.
    expect(await gate.callTool(shallow, 'call_tool', { name: 'list_payments', arguments: {} }, signal())).toEqual(text('ran list_payments'));
    expect(recorded[1]!.ctx.principal.scopes).toEqual(['payments:read', 'payments:write']);
    mutable.push('\uD800');
    expect(await gate.callTool(shallow, 'list_payments', {}, signal())).toEqual(unknownTool('list_payments'));
    expect(recorded).toHaveLength(2);
  });

  it('20-RV-2 (m8): a plain, unfrozen principal within every limit is served as its checked, deep-frozen copy, directly, through call_tool and over newServer; changing it afterwards changes nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { gate, recorded } = makeGate({ roleOf: ADMIN });
    const plain = { ...BOB, scopes: ['payments:read'], delegation: [] } as { -readonly [K in keyof Principal]: Principal[K] };
    expect(Object.isFrozen(plain)).toBe(false);
    expect(await gate.callTool(plain, 'list_payments', {}, signal())).toEqual(text('ran list_payments'));
    expect(await gate.callTool(plain, 'call_tool', { name: 'list_payments', arguments: {} }, signal())).toEqual(text('ran list_payments'));
    const client = await rawConnect(gate.newServer(plain));
    expect(await client.callTool({ name: 'list_payments', arguments: {} })).toEqual(text('ran list_payments'));
    const used = recorded.map(({ ctx }) => ctx.principal);
    expect(used).toHaveLength(3);
    for (const principal of used) {
      expect(principal).not.toBe(plain);
      expect(principal).toEqual({ ...BOB, scopes: ['payments:read'] });
      expect(Object.isFrozen(principal) && Object.isFrozen(principal.scopes)).toBe(true);
    }
    (plain.scopes as string[]).push('payments:write');
    plain.subject = 'mallory';
    for (const principal of used) expect(principal).toEqual({ ...BOB, scopes: ['payments:read'] });
    expect(warn).not.toHaveBeenCalled();
  });

  it('20-RV-2 (m8): a plain, unfrozen principal over a limit is still refused as an unusable one is, and nothing runs', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { gate, backendCall } = makeGate({ roleOf: ADMIN });
    const over = { ...BOB, scopes: Array.from({ length: 129 }, (_, i) => `scope-${i}`) } as Principal;
    expect(await gate.callTool(over, 'list_payments', {}, signal())).toEqual(unknownTool('list_payments'));
    expect(await gate.callTool(over, 'call_tool', { name: 'list_payments', arguments: {} }, signal())).toEqual(unknownTool('list_payments'));
    expect(backendCall).not.toHaveBeenCalled();
  });

  it.each(unreadablePrincipals(BOB))(
    '20-RV-5 (#4): %s is refused at every entry, never thrown: directly, through call_tool, search_tools and declare_intent, over newServer, and on a closing gate',
    async (_label, make) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { gate, engine, backendCall } = makeGate({ roleOf: ADMIN });
      const calls: Array<[string, unknown, string]> = [
        ['list_payments', {}, 'list_payments'],
        ['call_tool', { name: 'list_payments', arguments: {} }, 'list_payments'],
        ['search_tools', { query: 'payments' }, 'search_tools'],
        ['declare_intent', { goal: 'g', tools: ['list_payments'] }, 'declare_intent'],
      ];
      for (const [name, args, denied] of calls) {
        expect(await gate.callTool(make() as Principal, name, args, signal())).toEqual(unknownTool(denied));
      }
      const client = await rawConnect(gate.newServer(make() as Principal));
      expect(await client.callTool({ name: 'list_payments', arguments: {} })).toEqual(unknownTool('list_payments'));
      gate.startClosing();
      const closing = await gate.callTool(make() as Principal, 'list_payments', {}, signal());
      expect(closing.isError).toBe(true);
      expect(backendCall).not.toHaveBeenCalled();
      expect(engine.getAnalytics().denials).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('a principal MCPack made or admitted passes without a copy: the same object reaches the handler context, directly, through call_tool and over newServer', async () => {
    const { gate, recorded } = makeGate({ roleOf: ADMIN });
    const admitted = admitPrincipal(Object.freeze({ ...BOB, subject: 'carol' }))!;
    const made = createStaticPrincipal({ issuer: 'test-issuer', subject: 'dave', tenant: 'corp/t1', userKey: 'dave-key', role: 'admin' });
    for (const principal of [admitted, made]) {
      await gate.callTool(principal, 'list_payments', {}, signal());
      await gate.callTool(principal, 'call_tool', { name: 'list_payments', arguments: {} }, signal());
      const client = await rawConnect(gate.newServer(principal));
      await client.callTool({ name: 'list_payments', arguments: {} });
      for (const { ctx } of recorded.splice(0)) expect(ctx.principal).toBe(principal);
    }
  });
});
