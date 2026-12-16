import { randomBytes } from 'node:crypto';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import { assemble } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import type { MCPackHandle } from '../src/types.js';
import { connectGate } from './support/gate-harness.js';
import type { GateClient } from './support/gate-harness.js';
import { Client } from '@modelcontextprotocol/client';
import { createMCPackServer, startBuild } from '../src/build.js';
import { runEnforceCheck } from '../src/enforce/check.js';
import type { KeyProvider, KeyPurpose } from '../src/keys/provider.js';
import { HEALTHY_IO, enforceFixture } from './support/enforce.js';
import type { MCPackHandlerContext, MCPackServer, MCPackServerConfig, MCPackToolDefinition } from '../src/types.js';
import { createStdioPair } from './support/line-transport.js';

// The real check, recorded: the startup-order tests read when it ran (21A-09b).
const checkProbe = vi.hoisted(() => ({ onCheck: undefined as undefined | (() => void) }));
vi.mock('../src/enforce/check.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/enforce/check.js')>();
  return {
    ...actual,
    runEnforceCheck: vi.fn((...args: Parameters<typeof actual.runEnforceCheck>) => {
      checkProbe.onCheck?.();
      return actual.runEnforceCheck(...args);
    }),
  };
});

// ─── Test Helpers ──────────────────────────────────────────────────────────────


/** The parsed `search_tools` response. */
interface SearchResponse {
  tools: Array<{ name: string; loaded?: boolean; schema?: object; description?: string }>;
  total_available: number;
  showing: number;
  session_id?: string;
  session_handle?: string;
}

const MOCK_TOOLS: MCPackToolDefinition[] = [
  {
    name: 'create_customer',
    description: 'Create a new customer record',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, email: { type: 'string' } },
      required: ['name', 'email'],
    },
    handler: async (args) => {
      return `created:${args.name}`;
    },
  },
  {
    name: 'list_payments',
    description: 'List all payments for a customer',
    inputSchema: {
      type: 'object',
      properties: { customerId: { type: 'string' } },
      required: ['customerId'],
    },
    handler: async (args) => {
      return { payments: [{ id: 'p1', amount: 100 }], customerId: args.customerId };
    },
  },
  {
    name: 'delete_account',
    description: 'Delete a user account permanently',
    inputSchema: {
      type: 'object',
      properties: { accountId: { type: 'string' } },
      required: ['accountId'],
    },
    handler: async () => {
      return { content: [{ type: 'text', text: 'deleted' }] };
    },
  },
];

function makeConfig(overrides: Partial<MCPackServerConfig> = {}): MCPackServerConfig {
  return {
    name: 'test-server',
    version: '1.0.0',
    tools: MOCK_TOOLS,
    ...overrides,
  };
}

interface TestServer {
  readonly handle: MCPackHandle;
  readonly assembled: Assembled;
  /** A client connected as the stdio principal; with `implicitSession`, over a pinned session handle as stdio has. */
  connect(opts?: { implicitSession?: boolean }): Promise<GateClient>;
}

const servers: TestServer[] = [];
const clients: GateClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) server.handle.destroy();
  vi.restoreAllMocks();
});

/** Build mode on the v2 assembly, as createMCPackServer builds it. */
function createServer(config: MCPackServerConfig): TestServer {
  const { backend, toolDefinitions } = createBuildBackend(config.tools);
  const assembled = assemble(config, {
    backend,
    toolDefinitions,
    serverInfo: { name: config.name, version: config.version },
  });
  const server: TestServer = {
    handle: assembled.handle,
    assembled,
    async connect(opts = {}) {
      const principal = assembled.stdioPrincipal;
      if (principal === undefined) throw new Error('test: this configuration has no stdio principal');
      const implicitHandle =
        opts.implicitSession === true ? assembled.engine.mintSessionHandle(principal.quotaKey, { pinned: true }) : undefined;
      const client = await connectGate(assembled.gate, principal, { implicitHandle });
      clients.push(client);
      return client;
    },
  };
  servers.push(server);
  return server;
}

/** The first content block's text. */
function text(result: CallToolResult): string | undefined {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : undefined;
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('createMCPackServer() build mode', () => {
  it('the assembly returns a handle with destroy(), stats() and getAnalytics()', () => {
    const result = createServer(makeConfig({ allowAll: true }));

    expect(result.handle).toBeDefined();
    expect(typeof result.handle.destroy).toBe('function');
    expect(typeof result.handle.stats).toBe('function');
    expect(typeof result.handle.getAnalytics).toBe('function');
  });

  it('tools/list returns exactly search_tools and call_tool', async () => {
    const client = await createServer(makeConfig({ allowAll: true })).connect();

    const tools = await client.listTools();

    expect(tools.map((t) => t.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    expect(tools[0]!.inputSchema.properties).toHaveProperty('query');
  });

  it('tools/call with search_tools returns search results; a session handle appears only with a session', async () => {
    const result = createServer(makeConfig({ allowAll: true }));

    const response = (await (await result.connect()).search({ query: 'customer' })) as SearchResponse;
    expect(response.tools).toBeDefined();
    expect(response.total_available).toBeGreaterThan(0);
    expect(response.session_id).toBeUndefined();
    expect(response.session_handle).toBeUndefined();

    const withSession = await result.connect({ implicitSession: true });
    const first = (await withSession.search({ query: 'customer' })) as SearchResponse;
    const second = (await withSession.search({ query: 'customer' })) as SearchResponse;
    expect(first.session_handle).toMatch(/^ses_/);
    expect(second.session_handle).toBe(first.session_handle);
  });

  it('tools/call routes to correct handler by tool name', async () => {
    const client = await createServer(makeConfig({ allowAll: true })).connect();

    const callResult = await client.callTool('create_customer', { name: 'Alice', email: 'a@example.com' });

    expect(callResult.isError).toBeUndefined();
    expect(text(callResult)).toBe('created:Alice');
  });

  it('handler receives MCPackHandlerContext with toolName, principal, role and signal', async () => {
    let capturedCtx: MCPackHandlerContext | undefined;
    const tools: MCPackToolDefinition[] = [
      {
        name: 'ctx_tool',
        description: 'Tool to capture context',
        inputSchema: { type: 'object', properties: {} },
        handler: async (_args, ctx) => {
          capturedCtx = ctx;
          return 'ok';
        },
      },
    ];

    const client = await createServer(makeConfig({ tools, defaultRole: 'admin', allowAll: true })).connect();
    await client.callTool('ctx_tool', {});

    expect(capturedCtx).toBeDefined();
    expect(Object.keys(capturedCtx!).sort()).toEqual(['principal', 'role', 'signal', 'toolName']);
    expect(capturedCtx!.toolName).toBe('ctx_tool');
    expect(capturedCtx!.principal).toMatchObject({ kind: 'static', issuer: 'static', subject: 'stdio', tenant: 'local' });
    expect(capturedCtx!.role).toBe('admin');
    expect(capturedCtx!.signal).toBeInstanceOf(AbortSignal);
  });

  it('string return from handler becomes text content', async () => {
    const client = await createServer(makeConfig({ allowAll: true })).connect();

    const callResult = await client.callTool('create_customer', { name: 'Bob' });

    expect(callResult.content[0]!.type).toBe('text');
    expect(text(callResult)).toBe('created:Bob');
  });

  it('object return from handler becomes JSON.stringify text content', async () => {
    const client = await createServer(makeConfig({ allowAll: true })).connect();

    const callResult = await client.callTool('list_payments', { customerId: 'c1' });

    expect(callResult.content[0]!.type).toBe('text');
    const parsed = JSON.parse(text(callResult)!);
    expect(parsed.payments).toBeDefined();
    expect(parsed.customerId).toBe('c1');
  });

  it('ToolCallResult-shaped return passes through as-is', async () => {
    const client = await createServer(makeConfig({ allowAll: true })).connect();

    const callResult = await client.callTool('delete_account', { accountId: '123' });

    expect(text(callResult)).toBe('deleted');
  });

  it('null/undefined return from handler becomes empty text content', async () => {
    const tools: MCPackToolDefinition[] = [
      {
        name: 'null_tool',
        description: 'Returns null',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => null,
      },
    ];

    const client = await createServer(makeConfig({ tools, allowAll: true })).connect();
    const callResult = await client.callTool('null_tool', {});

    expect(text(callResult)).toBe('');
  });

  it('unknown tool returns isError true with "Unknown tool: {name}"', async () => {
    const client = await createServer(makeConfig({ allowAll: true })).connect();

    const callResult = await client.callTool('nonexistent_tool', {});

    expect(callResult.isError).toBe(true);
    expect(text(callResult)).toBe('Unknown tool: nonexistent_tool');
  });

  it('handler throwing returns isError true with Tool failed message', async () => {
    const tools: MCPackToolDefinition[] = [
      {
        name: 'error_tool',
        description: 'Throws error',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => {
          throw new Error('connection refused');
        },
      },
    ];

    const client = await createServer(makeConfig({ tools, allowAll: true })).connect();
    const callResult = await client.callTool('error_tool', {});

    expect(callResult.isError).toBe(true);
    expect(text(callResult)).toBe('Tool "error_tool" failed: connection refused');
  });

  it('duplicate tool names are refused at setup, before the embedding provider is called', async () => {
    const provider = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));

    const tools: MCPackToolDefinition[] = [
      {
        name: 'dupe_tool',
        description: 'First definition',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => 'first',
      },
      {
        name: 'dupe_tool',
        description: 'Second definition',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => 'second',
      },
    ];

    await expect(createMCPackServer(makeConfig({ tools, allowAll: true, embeddings: { provider } }))).rejects.toThrow(
      'MCPack: tool name "dupe_tool" appears more than once. Tool names must be unique.',
    );
    expect(provider).not.toHaveBeenCalled();
  });

  it('empty config.tools throws Error', () => {
    expect(() => createServer(makeConfig({ tools: [] }))).toThrow('MCPack: config.tools is empty');
  });

  it('missing config.name throws Error', () => {
    expect(() => createServer(makeConfig({ name: '' }))).toThrow('MCPack: config.name is required');
  });

  it('missing config.version throws Error', () => {
    expect(() => createServer(makeConfig({ version: '' }))).toThrow('MCPack: config.version is required');
  });

  it('role check blocks disallowed tools', async () => {
    const client = await createServer(
      makeConfig({
        defaultRole: 'reader',
        roles: { reader: ['list_payments'] },
      }),
    ).connect();

    const callResult = await client.callTool('delete_account', { accountId: '123' });

    expect(callResult.isError).toBe(true);
    expect(text(callResult)).toBe('Unknown tool: delete_account');
  });

  it('IH-5: a successful tools/call does not mark a tool as loaded; only a search that delivers its schema does', async () => {
    const client = await createServer(makeConfig({ allowAll: true })).connect({ implicitSession: true });

    // Call the tool directly first: on v2 a call never marks a schema delivered (D-17-24).
    await client.callTool('create_customer', { name: 'Alice' });

    const first = (await client.search({ query: 'customer' })) as SearchResponse;
    const firstEntry = first.tools.find((t) => t.name === 'create_customer');
    expect(firstEntry?.loaded).toBe(false);
    expect(firstEntry?.schema).toBeDefined();

    // Search again -- the search above delivered the schema, so it is now marked as loaded
    const searchResult = (await client.search({ query: 'customer' })) as SearchResponse;
    const customerTool = searchResult.tools.find((t) => t.name === 'create_customer');
    expect(customerTool?.loaded).toBe(true);
  });

  it('stats() returns correct session and tool counts', async () => {
    const result = createServer(makeConfig({ allowAll: true }));

    expect(result.handle.stats().tools).toBe(3);
    expect(result.handle.stats().sessions).toBe(0);

    // A search without a session keeps no state; one that asks for a session creates one
    const client = await result.connect();
    await client.search({ query: 'customer' });
    expect(result.handle.stats().sessions).toBe(0);
    await client.search({ query: 'customer', session_handle: 'new' });

    expect(result.handle.stats().sessions).toBe(1);
  });

  it('destroy() cleans up session registry', async () => {
    const result = createServer(makeConfig({ allowAll: true }));

    await (await result.connect()).search({ query: 'customer', session_handle: 'new' });

    expect(result.handle.stats().sessions).toBe(1);
    result.handle.destroy();
    expect(result.handle.stats().sessions).toBe(0);
  });

  it('a defaultRole that is not defined in roles config is refused at setup', () => {
    expect(() =>
      createServer(
        makeConfig({
          defaultRole: 'nonexistent',
          roles: { admin: '*' },
        }),
      ),
    ).toThrow(`MCPack: the static principal's role "nonexistent" is not defined in config.roles.`);
  });

  it('the handler context has no session ID; the caller is the stdio static principal', async () => {
    let capturedCtx: MCPackHandlerContext | undefined;
    const tools: MCPackToolDefinition[] = [
      {
        name: 'sid_tool',
        description: 'Captures session ID',
        inputSchema: { type: 'object', properties: {} },
        handler: async (_args, ctx) => {
          capturedCtx = ctx;
          return 'ok';
        },
      },
    ];

    const client = await createServer(makeConfig({ tools, allowAll: true })).connect({ implicitSession: true });
    await client.callTool('sid_tool', {});

    expect(capturedCtx).not.toHaveProperty('sessionId');
    expect(capturedCtx!.principal).toMatchObject({ kind: 'static', subject: 'stdio' });
  });
});

// ─── Role configuration hardening (1.1.1) ──────────────────────────────────────

describe('W7-L1: createMCPackServer() refuses a malformed config with MCPack: messages', () => {
  it('W7-L1 (build): createMCPackServer(null) is refused', async () => {
    await expect(createMCPackServer(null as never)).rejects.toThrow('MCPack: config must be an object, but it is null.');
  });

  it('W7-L1 (build): a tool whose name is not a string is refused', async () => {
    const tools = [{ name: 5, inputSchema: { type: 'object' }, handler: () => 'x' }] as never;
    await expect(createMCPackServer(makeConfig({ tools, allowAll: true }))).rejects.toThrow(
      'MCPack: config.tools[0].name must be a string, but it is number 5.',
    );
  });

  it('W7-L1 (build): tools that are not an array are refused', async () => {
    await expect(createMCPackServer(makeConfig({ tools: 'abc' as never, allowAll: true }))).rejects.toThrow(
      'MCPack: config.tools must be an array of tool definitions, but it is the string "abc".',
    );
  });
});

describe('W8-L5: createMCPackServer() snapshots its config before checking it', () => {
  /** A config whose `key` getter throws. */
  function throwingKey(key: string): MCPackServerConfig {
    const config: Record<string, unknown> = { name: 'test-server', version: '1.0.0', tools: MOCK_TOOLS, allowAll: true };
    delete config[key];
    Object.defineProperty(config, key, {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    return config as unknown as MCPackServerConfig;
  }

  it.each(['tools', 'name', 'roles', 'allowAll'])('W8-L5 (build): a config.%s getter that throws is refused with an MCPack: message', async (key) => {
    let caught: unknown;
    try {
      await createMCPackServer(throwingKey(key));
    } catch (error: unknown) {
      caught = error;
    }
    expect((caught as Error).message).toBe(`MCPack: config.${key} could not be read.`);
    // The raw error is kept as the cause, never as the message.
    expect(((caught as Error).cause as Error).message).toBe('boom');
  });

  it("W8-L5 (build): a tool's name getter that throws is refused with an MCPack: message", async () => {
    const tool = { ...MOCK_TOOLS[0]! };
    Object.defineProperty(tool, 'name', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    await expect(createMCPackServer(makeConfig({ tools: [tool], allowAll: true }))).rejects.toThrow(
      'MCPack: config.tools[0].name could not be read.',
    );
  });

  it('W8-L5 (build): a config Proxy whose ownKeys trap throws is refused with an MCPack: message', async () => {
    const config = new Proxy(makeConfig({ allowAll: true }), {
      ownKeys() {
        throw new Error('boom');
      },
    });
    await expect(createMCPackServer(config)).rejects.toThrow('MCPack: config could not be read.');
  });

  it('W8-L5 (build): a tools Proxy whose own-key check throws is refused with an MCPack: message', async () => {
    const tools = new Proxy([...MOCK_TOOLS], {
      getOwnPropertyDescriptor() {
        throw new Error('boom');
      },
    });
    await expect(createMCPackServer(makeConfig({ tools, allowAll: true }))).rejects.toThrow('MCPack: config.tools[0] could not be read.');
  });

  it('W8-L5 (build): non-array tools whose length getter throws are refused as not an array', async () => {
    const tools = {
      get length(): number {
        throw new Error('boom');
      },
    };
    await expect(createMCPackServer(makeConfig({ tools: tools as never, allowAll: true }))).rejects.toThrow(
      'MCPack: config.tools must be an array of tool definitions, but it is an object.',
    );
  });

  it("W8-L5 (build): a tool's name getter is read once, so the check and the setup see the same value", async () => {
    let reads = 0;
    const tool = { ...MOCK_TOOLS[0]! };
    Object.defineProperty(tool, 'name', {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? 'create_customer' : 5;
      },
    });
    const surface = await createMCPackServer(makeConfig({ tools: [tool, MOCK_TOOLS[1]!], allowAll: true }));
    servers.push({ handle: surface.handle } as TestServer);
    expect(reads).toBe(1);
    expect(surface.handle.stats().tools).toBe(2);
  });

  it('W8-L5 (build): each top-level key is read once', async () => {
    const reads: Record<string, number> = {};
    const config: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(makeConfig({ allowAll: true }))) {
      Object.defineProperty(config, key, {
        enumerable: true,
        get() {
          reads[key] = (reads[key] ?? 0) + 1;
          return value;
        },
      });
    }
    const surface = await createMCPackServer(config as unknown as MCPackServerConfig);
    servers.push({ handle: surface.handle } as TestServer);
    expect(reads).toEqual({ name: 1, version: 1, tools: 1, allowAll: 1 });
  });

  it('W8-L5 (build): inherited tools are not read, as in wrap mode', async () => {
    const config = Object.assign(Object.create({ tools: MOCK_TOOLS }) as MCPackServerConfig, {
      name: 'test-server',
      version: '1.0.0',
      allowAll: true,
    });
    await expect(createMCPackServer(config)).rejects.toThrow('MCPack: config.tools is empty. Provide at least one tool definition.');
  });

  it('W8-L5 (build): an inherited allowAll is not read', async () => {
    const config = Object.assign(Object.create({ allowAll: true }) as MCPackServerConfig, {
      name: 'test-server',
      version: '1.0.0',
      tools: MOCK_TOOLS,
    });
    await expect(createMCPackServer(config)).rejects.toThrow('MCPack: config.roles is missing, so no caller could see any tool.');
  });

  it('W8-L5 (build): a polluted Object.prototype.tools is not served', async () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.tools = MOCK_TOOLS;
    try {
      const config = { name: 'test-server', version: '1.0.0', allowAll: true } as unknown as MCPackServerConfig;
      await expect(createMCPackServer(config)).rejects.toThrow('MCPack: config.tools is empty. Provide at least one tool definition.');
    } finally {
      delete proto.tools;
    }
  });

  it('W8-L5 (build): a tool whose handler is a prototype method still runs (compatibility)', async () => {
    // `implements` checks the class against the public type. ToolDefinition has
    // a string index signature, which a class only satisfies by declaring one.
    class EchoTool implements MCPackToolDefinition {
      readonly [key: string]: unknown;
      readonly name = 'echo';
      readonly description = 'Echo a note';
      readonly inputSchema = { type: 'object' as const, properties: { note: { type: 'string' } } };
      handler(args: Record<string, unknown>): string {
        return `echo:${String(args.note)}`;
      }
    }
    const surface = await createMCPackServer(makeConfig({ tools: [new EchoTool()], allowAll: true }));
    servers.push({ handle: surface.handle } as TestServer);
    const pair = createStdioPair();
    const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'build-test', version: '1.0.0' });
    await client.connect(pair.client);
    try {
      const result = (await client.callTool({ name: 'echo', arguments: { note: 'hi' } })) as CallToolResult;
      expect(result.content).toEqual([{ type: 'text', text: 'echo:hi' }]);
    } finally {
      await client.close();
      await served.close();
    }
  });
});

describe('createMCPackServer() role configuration hardening', () => {
  async function searchAll(client: GateClient): Promise<SearchResponse> {
    return (await client.search({ query: 'customer payments account', limit: 10 })) as SearchResponse;
  }

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'RR-2: defaultRole "%s", the name of an Object.prototype member, is refused at setup',
    (name) => {
      expect(() => createServer(makeConfig({ defaultRole: name, roles: { admin: '*' } }))).toThrow(
        `MCPack: config.defaultRole is ${JSON.stringify(name)}, the name of an Object.prototype member, which MCPack refuses as a role name.`,
      );
    },
  );

  it('a 3,000-level inheritance chain resolves inside the async request handlers (QA L-1)', async () => {
    // r0 inherits r1, … down to r2999, the only role that grants list_payments.
    const roles: Record<string, string[]> = {};
    for (let i = 0; i < 3_000; i++) roles[`r${i}`] = i + 1 < 3_000 ? [`r${i + 1}`] : ['list_payments'];
    const client = await createServer(makeConfig({ defaultRole: 'r0', roles })).connect();

    const found = await searchAll(client);
    expect(found.tools.map((t) => t.name)).toEqual(['list_payments']);

    const allowed = await client.callTool('list_payments', { customerId: 'c1' });
    expect(allowed.isError).toBeUndefined();
    const blocked = await client.callTool('delete_account', { accountId: '1' });
    expect(text(blocked)).toBe('Unknown tool: delete_account');
  });

  it('RR-2: a tool named like an Object.prototype member is refused at startup, even when a role lists it', () => {
    const tools: MCPackToolDefinition[] = [
      ...MOCK_TOOLS,
      {
        name: 'toString',
        description: 'Render a record as text',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => 'rendered',
      },
    ];

    expect(() =>
      createServer(makeConfig({ tools, defaultRole: 'reader', roles: { reader: ['toString'] } })),
    ).toThrow(
      'MCPack: "toString" is used as a tool name, but it is the name of an Object.prototype member, ' +
        'which MCPack refuses. Rename the tool.',
    );
  });
});

describe('createMCPackServer() refuses role/tool name collisions', () => {
  const billingTool: MCPackToolDefinition = {
    name: 'billing',
    description: 'Show the billing summary',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => 'billing summary',
  };

  it('throws at setup for the red-team configuration', () => {
    expect(() =>
      createServer(
        makeConfig({
          tools: [...MOCK_TOOLS, billingTool],
          roles: { admin: '*', billing: ['admin'], support: ['billing', 'list_payments'] },
          defaultRole: 'support',
        }),
      ),
    ).toThrow('MCPack: "billing" is used as both a role name and a tool name.');
  });

  it('throws before the embedding provider is called', () => {
    const provider = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));

    expect(() =>
      createServer(
        makeConfig({
          tools: [...MOCK_TOOLS, billingTool],
          roles: { billing: ['list_payments'] },
          embeddings: { provider },
        }),
      ),
    ).toThrow(/used as both a role name and a tool name/);
    expect(provider).not.toHaveBeenCalled();
  });
});

describe('createMCPackServer() refuses an empty roles object', () => {
  it('throws at setup', () => {
    expect(() => createServer(makeConfig({ roles: {} }))).toThrow('MCPack: config.roles is empty');
  });

  it('throws before the embedding provider is called', () => {
    const provider = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));

    expect(() => createServer(makeConfig({ roles: {}, defaultRole: 'admin', embeddings: { provider } }))).toThrow(
      'MCPack: config.roles is empty',
    );
    expect(provider).not.toHaveBeenCalled();
  });

  it('RR-3: omitting roles is refused at startup; with allowAll: true it runs without RBAC', async () => {
    expect(() => createServer(makeConfig())).toThrow('MCPack: config.roles is missing, so no caller could see any tool.');

    const client = await createServer(makeConfig({ allowAll: true })).connect();
    const callResult = await client.callTool('delete_account', {});
    expect(text(callResult)).toBe('deleted');
  });
});

describe('createMCPackServer() ignores config changes after setup', () => {
  async function visibleAndCallable(client: GateClient) {
    const parsed = (await client.search({ query: 'customer payments account delete', limit: 10 })) as SearchResponse;
    const call = await client.callTool('delete_account', {});
    return {
      totalAvailable: parsed.total_available,
      found: parsed.tools.map((t) => t.name),
      deleteCall: text(call),
    };
  }

  it('adding a role after setup does not bring back a role/tool collision', async () => {
    const config = makeConfig({
      roles: { admin: '*', support: ['list_payments'] },
      defaultRole: 'support',
    });
    const result = createServer(config);

    // A role named like the tool support lists would make support inherit admin's '*'.
    config.roles!.list_payments = ['admin'];

    const seen = await visibleAndCallable(await result.connect());
    expect(seen.totalAvailable).toBe(1);
    expect(seen.found).toEqual(['list_payments']);
    expect(seen.deleteCall).toBe('Unknown tool: delete_account');
    expect(result.handle.getAnalytics().summary.byRole.support!.deadTools).toEqual(['list_payments']);
  });

  it('pushing into a list shared by two roles after setup has no effect', async () => {
    const shared = ['list_payments'];
    const config = makeConfig({ roles: { support: shared, viewer: shared }, defaultRole: 'support' });
    const result = createServer(config);

    shared.push('delete_account');

    const seen = await visibleAndCallable(await result.connect());
    expect(seen.totalAvailable).toBe(1);
    expect(seen.deleteCall).toBe('Unknown tool: delete_account');
  });

  it('reassigning config.roles or config.defaultRole after setup has no effect', async () => {
    const config = makeConfig({
      roles: { admin: '*', support: ['list_payments'] },
      defaultRole: 'support',
    });
    const result = createServer(config);

    config.roles = { support: '*' };
    config.defaultRole = 'admin';

    const seen = await visibleAndCallable(await result.connect());
    expect(seen.totalAvailable).toBe(1);
    expect(seen.deleteCall).toBe('Unknown tool: delete_account');
  });
});

describe('createMCPackServer() refuses a roles value that is not an object', () => {
  it.each([null, false, 0, ''])('throws at setup for roles = %j', (value) => {
    expect(() => createServer(makeConfig({ roles: value as never }))).toThrow(
      'MCPack: config.roles must be an object of role definitions',
    );
  });

  it('RR-3: an explicit roles: undefined is refused at startup; with allowAll: true it runs without RBAC', async () => {
    expect(() => createServer(makeConfig({ roles: undefined }))).toThrow(
      'MCPack: config.roles is missing, so no caller could see any tool.',
    );

    const client = await createServer(makeConfig({ roles: undefined, allowAll: true })).connect();
    const callResult = await client.callTool('delete_account', {});
    expect(text(callResult)).toBe('deleted');
  });
});

describe("createMCPackServer() refuses a role value that is not '*', a list or { inherits, tools }", () => {
  it('throws at setup for a string role value', () => {
    expect(() =>
      createServer(makeConfig({ roles: { viewer: 'so', s: '*' } as never, defaultRole: 'viewer' })),
    ).toThrow(
      `MCPack: role "viewer" must be '*', an array of tool and role names, or { inherits, tools }, ` +
        'but it is the string "so".',
    );
  });
});

describe('createMCPackServer() warns about near role/tool name matches', () => {
  it('warns at setup and still creates the server', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    createServer(makeConfig({ roles: { List_Payments: ['create_customer'] }, defaultRole: 'List_Payments' }));

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('role "List_Payments" and tool "list_payments" differ only in letter case'),
    );
  });
});

// ─── v2 role rules through the entry point (17-23; QA L-4; RR-1 to RR-4) ─────

describe('createMCPackServer() applies the v2 role rules at startup', () => {
  async function searchNames(client: GateClient): Promise<string[]> {
    const response = (await client.search({ query: 'customer payments account delete', limit: 10 })) as SearchResponse;
    return response.tools.map((t) => t.name).sort();
  }

  async function call(client: GateClient, name: string, args: Record<string, unknown> = {}): Promise<string | undefined> {
    return text(await client.callTool(name, args));
  }

  it('L-4: accepts the v2 { inherits, tools } format and resolves it, with no deprecation warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const client = await createServer(
      makeConfig({
        roles: {
          reader: { tools: ['list_payments'] },
          support: { inherits: ['reader'], tools: ['create_customer'] },
        },
        defaultRole: 'support',
      }),
    ).connect();

    expect(warnSpy).not.toHaveBeenCalled();
    expect(await searchNames(client)).toEqual(['create_customer', 'list_payments']);
    expect(await call(client, 'create_customer', { name: 'Alice' })).toBe('created:Alice');
    expect(await call(client, 'delete_account')).toBe('Unknown tool: delete_account');
  });

  it('L-4: accepts allowAll: true without roles; every tool is visible and callable', async () => {
    const client = await createServer(makeConfig({ allowAll: true })).connect();

    expect(await searchNames(client)).toEqual(['create_customer', 'delete_account', 'list_payments']);
    expect(await call(client, 'delete_account')).toBe('deleted');
  });

  it('converts v1 lists with exactly one deprecation warning', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    createServer(
      makeConfig({ roles: { admin: '*', reader: ['list_payments'], support: ['reader'] }, defaultRole: 'support' }),
    );

    const deprecations = warnSpy.mock.calls.filter(([message]) => String(message).includes('v1 list format'));
    expect(deprecations).toEqual([
      [
        'MCPack: 2 role(s) use the v1 list format; write { inherits, tools } instead. ' +
          'v1 lists are converted at startup.',
      ],
    ]);
  });

  it.each([
    ['the string "true"', 'true'],
    ['1', 1],
    ['an object', {}],
  ])('RR-3: allowAll set to %s is not true, so omitted roles are still refused', (_label, value) => {
    expect(() => createServer(makeConfig({ allowAll: value as unknown as boolean }))).toThrow(
      'MCPack: config.roles is missing',
    );
  });

  it('RR-3: allowAll: true together with roles is refused as ambiguous, before the embedding provider is called', () => {
    const provider = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));

    expect(() =>
      createServer(makeConfig({ allowAll: true, roles: { admin: '*' }, embeddings: { provider } })),
    ).toThrow('MCPack: config.allowAll is true, but config.roles also defines roles');
    expect(provider).not.toHaveBeenCalled();
  });

  it('RR-1: a v2 tools entry that names a role is refused', () => {
    expect(() =>
      createServer(makeConfig({ roles: { admin: { tools: '*' }, support: { tools: ['admin'] } } })),
    ).toThrow('MCPack: role "support" lists "admin" in tools, but "admin" is a role.');
  });

  it.each([
    ['omitted', undefined],
    ['{}', {}],
  ])('RR-2: allowAll: true with roles %s still refuses a tool named like an Object.prototype member', (_label, roles) => {
    const tools: MCPackToolDefinition[] = [
      ...MOCK_TOOLS,
      { name: '__proto__', description: 'Odd name', inputSchema: { type: 'object', properties: {} }, handler: async () => 'x' },
    ];
    expect(() => createServer(makeConfig({ tools, roles, allowAll: true }))).toThrow(
      'MCPack: "__proto__" is used as a tool name, but it is the name of an Object.prototype member',
    );
  });

  it.each([
    ['a role name', { constructor: { tools: '*' } }, 'is used as a role name'],
    ['an inherits entry', { viewer: { inherits: ['toString'], tools: [] } }, 'is used as an inherits entry of role "viewer"'],
    ['a v2 tools entry', { viewer: { tools: ['hasOwnProperty'] } }, 'is used as a tools entry of role "viewer"'],
  ])('RR-2: an Object.prototype member name as %s is refused', (_label, roles, message) => {
    expect(() => createServer(makeConfig({ roles: roles as never }))).toThrow(message);
  });

  it.each([
    ['v2', { a: { inherits: ['b'], tools: [] }, b: { inherits: ['a'], tools: ['list_payments'] } }],
    ['v1', { a: ['b'], b: ['a', 'list_payments'] }],
  ])('RR-4: an inheritance cycle is refused (%s format)', (_format, roles) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => createServer(makeConfig({ roles: roles as never, defaultRole: 'a' }))).toThrow(
      'MCPack: roles "a" -> "b" -> "a" form an inheritance cycle.',
    );
  });

  it('RR-4: an unknown parent is refused', () => {
    expect(() =>
      createServer(makeConfig({ roles: { viewer: { inherits: ['ghost'], tools: ['list_payments'] } } })),
    ).toThrow('MCPack: role "viewer" inherits "ghost", which is not a role.');
  });
});


// ─── createMCPackServer on SDK 2.x (17-13) ──────────────────────────────────────

describe('createMCPackServer() on SDK 2.x', () => {
  it('returns exactly { handle, serveStdio, createHttpListener, createApproverListener }; there is no single server any more', async () => {
    const result = await createMCPackServer(makeConfig({ allowAll: true }));
    servers.push({ handle: result.handle } as TestServer);

    expect(Object.keys(result).sort()).toEqual(['createApproverListener', 'createHttpListener', 'handle', 'serveStdio']);
    expect(result).not.toHaveProperty('server');
    expect(typeof result.serveStdio).toBe('function');
    expect(typeof result.createHttpListener).toBe('function');
    expect(Object.isFrozen(result)).toBe(true);
  });

  it.each([
    ['config.name', { name: '' }, 'MCPack: config.name is required'],
    ['config.version', { version: '' }, 'MCPack: config.version is required'],
    ['config.tools', { tools: [] }, 'MCPack: config.tools is empty. Provide at least one tool definition.'],
  ])('refuses a missing %s with the v1.1.1 text', async (_label, patch, message) => {
    await expect(createMCPackServer(makeConfig({ allowAll: true, ...patch }))).rejects.toThrow(message);
  });

  it('a handler typed with the public MCPackHandlerContext gets toolName, principal, role and signal over stdio, and no sessionId', async () => {
    const seen: MCPackHandlerContext[] = [];
    const tools: MCPackToolDefinition[] = [
      {
        name: 'ctx_tool',
        description: 'Tool to capture context',
        inputSchema: { type: 'object', properties: {} },
        handler: (_args, ctx: MCPackHandlerContext) => {
          seen.push(ctx);
          return 'ok';
        },
      },
    ];
    const result = await createMCPackServer(makeConfig({ tools, roles: { admin: '*' }, defaultRole: 'admin' }));
    servers.push({ handle: result.handle } as TestServer);
    const pair = createStdioPair();
    const served = await result.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'build-test', version: '1.0.0' });
    await client.connect(pair.client);
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
      await client.callTool({ name: 'ctx_tool', arguments: {} });
      await client.callTool({ name: 'call_tool', arguments: { name: 'ctx_tool', arguments: {} } });
    } finally {
      await client.close();
      await served.close();
    }

    expect(seen).toHaveLength(2);
    for (const ctx of seen) {
      expect(Object.keys(ctx).sort()).toEqual(['principal', 'role', 'signal', 'toolName']);
      expect(ctx).not.toHaveProperty('sessionId');
      expect(ctx.toolName).toBe('ctx_tool');
      expect(ctx.principal).toMatchObject({ kind: 'static', subject: 'stdio' });
      expect(ctx.role).toBe('admin');
      expect(ctx.signal).toBeInstanceOf(AbortSignal);
    }
  });
});

// ─── MT-10 (21A-22): ctx.meta and ctx.reportProgress in build mode (draft 3.8) ──

describe('MT-10: a build handler\'s ctx.meta and ctx.reportProgress', () => {
  const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

  /** One tool whose handler runs `body` with its context, served over stdio to an SDK 2.x client. */
  async function connectTool(body: (ctx: MCPackHandlerContext) => void | Promise<void>): Promise<{
    client: Client;
    contexts: MCPackHandlerContext[];
    close: () => Promise<void>;
  }> {
    const contexts: MCPackHandlerContext[] = [];
    const tools: MCPackToolDefinition[] = [
      {
        name: 'ctx_tool',
        description: 'Tool to capture context',
        inputSchema: { type: 'object', properties: {} },
        handler: async (_args, ctx: MCPackHandlerContext) => {
          contexts.push(ctx);
          await body(ctx);
          return 'ok';
        },
      },
    ];
    const result = await createMCPackServer(makeConfig({ tools, roles: { admin: '*' }, defaultRole: 'admin' }));
    const pair = createStdioPair();
    const served = await result.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'build-test', version: '1.0.0' });
    await client.connect(pair.client);
    return {
      client,
      contexts,
      close: async () => {
        await client.close();
        await served.close();
        await result.handle.destroy();
      },
    };
  }

  it('ctx.meta is a deep, frozen copy of the keys passed on, direct and through call_tool; absent when there are none', async () => {
    const t = await connectTool(() => undefined);
    try {
      const sent = { 'example.com/run': { nested: { list: [1, { deep: 'x' }] } }, traceparent: TRACEPARENT, 'mcpack/idempotency-key': 'forged' };
      await t.client.callTool({ name: 'ctx_tool', arguments: {}, _meta: sent });
      await t.client.callTool({ name: 'call_tool', arguments: { name: 'ctx_tool', arguments: {} }, _meta: sent });
      await t.client.callTool({ name: 'ctx_tool', arguments: {} });
      await t.client.callTool({ name: 'ctx_tool', arguments: {}, _meta: { 'mcpack/idempotency-key': 'forged', baggage: 'x=1' } });
      expect(t.contexts).toHaveLength(4);
      // Watch passes every key the gate doesn't always strip; MCPack's family never.
      const passed = { 'example.com/run': { nested: { list: [1, { deep: 'x' }] } }, traceparent: TRACEPARENT };
      for (const ctx of t.contexts.slice(0, 2)) {
        expect({ ...ctx.meta }).toEqual(passed);
        const meta = ctx.meta as Record<string, { nested: { list: Array<number | { deep: string }> } }>;
        // Frozen all the way down: a write throws (a module is strict), and so does a delete or a push.
        expect(Object.isFrozen(meta)).toBe(true);
        expect(() => void ((meta as Record<string, unknown>)['traceparent'] = 'x')).toThrow(TypeError);
        expect(() => void ((meta as Record<string, unknown>)['added'] = 1)).toThrow(TypeError);
        expect(() => delete (meta as Record<string, unknown>)['traceparent']).toThrow(TypeError);
        const inner = meta['example.com/run']!;
        expect(Object.isFrozen(inner)).toBe(true);
        expect(Object.isFrozen(inner.nested)).toBe(true);
        expect(Object.isFrozen(inner.nested.list)).toBe(true);
        expect(Object.isFrozen(inner.nested.list[1])).toBe(true);
        expect(() => inner.nested.list.push(2)).toThrow(TypeError);
        expect(() => void ((inner.nested.list[1] as { deep: string }).deep = 'y')).toThrow(TypeError);
      }
      // The two calls got two copies: nothing is shared between them.
      expect(t.contexts[0]!.meta).not.toBe(t.contexts[1]!.meta);
      // No key passed on (none sent; only MCPack's family and nothing else): no `meta`.
      expect(Object.keys(t.contexts[2]!)).not.toContain('meta');
      expect({ ...t.contexts[3]!.meta }).toEqual({ baggage: 'x=1' });
      expect(Object.keys(t.contexts[2]!).sort()).toEqual(['principal', 'role', 'signal', 'toolName']);
    } finally {
      await t.close();
    }
  });

  it('ctx.reportProgress is present only when the caller asked, and tells the caller the numbers', async () => {
    const t = await connectTool((ctx) => {
      ctx.reportProgress?.(1, 4);
      ctx.reportProgress?.(2);
    });
    try {
      await t.client.callTool({ name: 'ctx_tool', arguments: {} });
      const seen: unknown[] = [];
      await t.client.callTool({ name: 'ctx_tool', arguments: {} }, { onprogress: (p) => seen.push(p) });
      expect(t.contexts[0]!.reportProgress).toBeUndefined();
      expect(t.contexts[1]!.reportProgress).toBeTypeOf('function');
      expect(seen).toEqual([{ progress: 1, total: 4 }, { progress: 2 }]);
    } finally {
      await t.close();
    }
  });

  it('a report that is NaN, negative, infinite, lower, equal or has a bad total sends nothing and never throws', async () => {
    const t = await connectTool((ctx) => {
      const report = ctx.reportProgress!;
      for (const bad of [Number.NaN, -1, Infinity, -Infinity, '3' as unknown as number, null as unknown as number]) expect(() => report(bad, 5)).not.toThrow();
      for (const total of [-1, Infinity, Number.NaN, '5' as unknown as number, null as unknown as number]) expect(() => report(1, total)).not.toThrow();
      report(2, 10);
      expect(() => report(1)).not.toThrow();
      expect(() => report(2)).not.toThrow();
      report(3);
    });
    try {
      const seen: unknown[] = [];
      await t.client.callTool({ name: 'ctx_tool', arguments: {} }, { onprogress: (p) => seen.push(p) });
      expect(seen).toEqual([{ progress: 2, total: 10 }, { progress: 3 }]);
    } finally {
      await t.close();
    }
  });

  it('a call past the relay\'s limits sends only what it allows: 10 in one burst', async () => {
    const t = await connectTool((ctx) => {
      for (let i = 1; i <= 25; i += 1) ctx.reportProgress!(i);
    });
    try {
      const seen: Array<{ progress: number }> = [];
      await t.client.callTool({ name: 'ctx_tool', arguments: {} }, { onprogress: (p) => seen.push(p as { progress: number }) });
      expect(seen.map((p) => p.progress)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    } finally {
      await t.close();
    }
  });

  it('after the call settles, a report sends nothing and does not throw', async () => {
    const t = await connectTool(() => undefined);
    try {
      const seen: unknown[] = [];
      await t.client.callTool({ name: 'ctx_tool', arguments: {} }, { onprogress: (p) => seen.push(p) });
      const ctx = t.contexts[0]!;
      expect(() => ctx.reportProgress!(5, 6)).not.toThrow();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(seen).toEqual([]);
    } finally {
      await t.close();
    }
  });
});

// ─── 21A-09b: the startup order (draft §1.5; MODE) ──────────────────────────────

describe('21A-09b: build mode refuses an unknown key and runs the check before it reads the tools or loads a key', () => {
  const started: MCPackServer[] = [];
  /** A tool list that counts every read of a tool's name (the first thing the tool snapshot reads). */
  function countingTools(): { readonly tools: MCPackToolDefinition[]; readonly reads: () => number } {
    let reads = 0;
    const tool = {
      get name(): string {
        reads += 1;
        return 'ping';
      },
      description: 'Ping',
      inputSchema: { type: 'object' as const },
      handler: () => 'pong',
    };
    return { tools: [tool as unknown as MCPackToolDefinition], reads: () => reads };
  }

  afterEach(() => {
    for (const surface of started.splice(0)) surface.handle.destroy();
    checkProbe.onCheck = undefined;
    vi.mocked(runEnforceCheck).mockClear();
  });

  it('an unknown key is refused before any tool is read', async () => {
    const { tools, reads } = countingTools();
    await expect(createMCPackServer({ name: 'n', version: '1', allowAll: true, tools, surprise: 1 } as unknown as MCPackServerConfig)).rejects.toThrow(
      /unknown key "surprise"/,
    );
    await expect(createMCPackServer({ name: 'n', version: '1', allowAll: true, tools, mode: 'enforce' } as unknown as MCPackServerConfig)).rejects.toThrow(
      /config\.mode/,
    );
    expect(reads()).toBe(0);
  });

  it('a failed enforce check reads no tool and loads no key', async () => {
    const { tools, reads } = countingTools();
    const loads: KeyPurpose[] = [];
    const keys: KeyProvider = {
      name: 'counting',
      load: async (purpose) => {
        loads.push(purpose);
        return { active: { id: 'k1', key: new Uint8Array(randomBytes(32)) }, retired: [] };
      },
    };
    await expect(startBuild({ name: 'n', version: '1', allowAll: true, enforce: enforceFixture(), keys, tools })).rejects.toThrow(
      /^MCPack: config\.enforce is given, but the separate-OS-user check failed: /,
    );
    expect(reads()).toBe(0);
    expect(loads).toEqual([]);
  });

  it('with the seam the order is: the check, the tools, then the keys', async () => {
    const { tools, reads } = countingTools();
    const order: string[] = [];
    checkProbe.onCheck = () => order.push(`check:${reads()}`);
    const keys: KeyProvider = {
      name: 'counting',
      load: async (purpose) => {
        order.push(`keys:${purpose}:${reads() > 0 ? 'tools-read' : 'tools-unread'}`);
        return { active: { id: 'k1', key: new Uint8Array(randomBytes(32)) }, retired: [] };
      },
    };
    const surface = await startBuild({ name: 'n', version: '1', allowAll: true, enforce: enforceFixture(), keys, tools }, { enforceIo: HEALTHY_IO });
    started.push(surface);
    expect(order[0]).toBe('check:0');
    expect(order.slice(1).every((line) => line.endsWith(':tools-read'))).toBe(true);
    expect(order.length).toBeGreaterThan(1);
    expect(vi.mocked(runEnforceCheck)).toHaveBeenCalledTimes(1);
  });

  it('a deployment naming none of the four runs no check; the public entry point still fails closed on config.enforce', async () => {
    const { tools } = countingTools();
    const plain = await createMCPackServer({ name: 'n', version: '1', allowAll: true, tools });
    started.push(plain);
    expect(vi.mocked(runEnforceCheck)).not.toHaveBeenCalled();
    await expect(createMCPackServer({ name: 'n', version: '1', allowAll: true, enforce: enforceFixture(), tools })).rejects.toThrow(
      /separate-OS-user check failed/,
    );
  });
});
