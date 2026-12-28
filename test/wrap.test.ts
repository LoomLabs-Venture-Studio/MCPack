import { randomBytes } from 'node:crypto';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer, Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createMCPackServer } from '../src/build.js';
import { mcpack, startWrap } from '../src/wrap.js';
import { runEnforceCheck } from '../src/enforce/check.js';
import type { KeyProvider, KeyPurpose } from '../src/keys/provider.js';
import { HEALTHY_IO, enforceFixture } from './support/enforce.js';
import type { MCPackConfig, MCPackServer, ToolDefinition } from '../src/types.js';
import { deepContains, newCanary } from './support/canary.js';
import { AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import { createStdioPair } from './support/line-transport.js';

// The real check, recorded: the startup-order tests read when it ran, against the wrapped server's connection (21A-09b).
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

const MOCK_TOOLS: ToolDefinition[] = [
  {
    name: 'create_customer',
    description: 'Create a new customer record',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, email: { type: 'string' } },
      required: ['name', 'email'],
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
  },
  {
    name: 'delete_account',
    description: 'Delete a user account permanently',
    inputSchema: {
      type: 'object',
      properties: { accountId: { type: 'string' } },
      required: ['accountId'],
    },
  },
];

type WrapConfig = MCPackConfig & { tools?: readonly ToolDefinition[] };

/** An SDK 2.x low-level server listing MOCK_TOOLS; its tools/call echoes any name it is given. */
function createMockServer(): Server {
  const server = new Server({ name: 'test-server', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({ tools: MOCK_TOOLS as never }));
  server.setRequestHandler('tools/call', async (request) => ({
    content: [{ type: 'text', text: `original:${request.params.name}` }],
  }));
  return server;
}

interface SearchResponse {
  tools: Array<{ name: string; loaded?: boolean; schema?: object }>;
  total_available: number;
  session_id?: string;
  session_handle?: string;
}

interface Session {
  readonly client: Client;
  call(name: string, args?: Record<string, unknown>, meta?: Record<string, unknown>): Promise<CallToolResult>;
  text(name: string, args?: Record<string, unknown>): Promise<string | undefined>;
  search(args: Record<string, unknown>): Promise<SearchResponse>;
  listNames(): Promise<string[]>;
  close(): Promise<void>;
}

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** mcpack(), destroyed after the test. */
async function wrap(server: Server | McpServer, config: WrapConfig = { allowAll: true }): Promise<MCPackServer> {
  const surface = await mcpack(server, config);
  cleanups.push(() => surface.handle.destroy());
  return surface;
}

function firstText(result: CallToolResult): string | undefined {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : undefined;
}

/** One stdio connection to the wrapped server, through serveStdio, for an SDK 2.x client. */
async function connect(surface: MCPackServer): Promise<Session> {
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'wrap-test', version: '1.0.0' });
  await client.connect(pair.client);
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await client.close();
    await served.close();
  };
  cleanups.push(close);
  const call = (name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) =>
    client.callTool({ name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) });
  return {
    client,
    call,
    text: async (name, args) => firstText(await call(name, args)),
    search: async (args) => {
      const result = await call('search_tools', args);
      expect(result.isError).toBeUndefined();
      return JSON.parse(firstText(result)!) as SearchResponse;
    },
    listNames: async () => (await client.listTools()).tools.map((t) => t.name),
    close,
  };
}

async function wrapAndConnect(server: Server | McpServer = createMockServer(), config: WrapConfig = { allowAll: true }) {
  const surface = await wrap(server, config);
  return { surface, session: await connect(surface) };
}

/** After a refusal (or destroy), the user's server is disconnected: it accepts a new transport. */
async function expectDisconnected(server: Server | McpServer): Promise<void> {
  const [one] = InMemoryTransport.createLinkedPair();
  await expect(server.connect(one)).resolves.toBeUndefined();
  await server.close();
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('mcpack() wrap mode', () => {
  it('returns the serving surface { handle, serveStdio, createHttpListener, createApproverListener }, as build mode does', async () => {
    const surface = await wrap(createMockServer());

    expect(Object.keys(surface).sort()).toEqual(['createApproverListener', 'createHttpListener', 'handle', 'serveStdio']);
    expect(typeof surface.handle.destroy).toBe('function');
    expect(typeof surface.handle.stats).toBe('function');
    expect(typeof surface.handle.getAnalytics).toBe('function');
  });

  it('tools/list returns exactly search_tools and call_tool', async () => {
    const { session } = await wrapAndConnect();
    const tools = (await session.client.listTools()).tools;

    expect(tools.map((t) => t.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    expect(tools[0]!.inputSchema.properties).toHaveProperty('query');
    expect(tools[0]!.inputSchema.properties).toHaveProperty('limit');
  });

  it('tools/call with search_tools returns the search response, with the connection\'s session handle', async () => {
    const { session } = await wrapAndConnect();
    const response = await session.search({ query: 'customer' });

    expect(response.tools).toBeDefined();
    expect(response.total_available).toBeGreaterThan(0);
    expect(response.session_id).toBeUndefined();
    expect(response.session_handle).toMatch(/^ses_/);
  });

  it('tools/call with a listed tool forwards to the wrapped server', async () => {
    const { session } = await wrapAndConnect();
    expect(await session.text('create_customer', { name: 'Alice', email: 'a@example.com' })).toBe('original:create_customer');
  });

  it('the outer server announces the wrapped server\'s name and version', async () => {
    const { session } = await wrapAndConnect();
    expect(session.client.getServerVersion()).toMatchObject({ name: 'test-server', version: '1.0.0' });
  });

  it('role check blocks tools/call for disallowed tool', async () => {
    const { session } = await wrapAndConnect(createMockServer(), { defaultRole: 'reader', roles: { reader: ['list_payments'] } });
    const result = await session.call('delete_account', { accountId: '123' });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toBe('Unknown tool: delete_account');
  });

  it('RR-3: no roles is refused at setup and the server is released; with allowAll: true all tools/call pass through', async () => {
    const server = createMockServer();
    await expect(mcpack(server)).rejects.toThrow('MCPack: config.roles is missing, so no caller could see any tool.');
    await expectDisconnected(server);

    const { session } = await wrapAndConnect(createMockServer(), { allowAll: true });
    const result = await session.call('delete_account', { accountId: '123' });
    expect(result.isError).toBeUndefined();
    expect(firstText(result)).toBe('original:delete_account');
  });

  it('throws when the wrapped server lists no tools', async () => {
    const server = new Server({ name: 'empty-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [] }));
    await expect(mcpack(server, { allowAll: true })).rejects.toThrow('no tools found on server');
  });

  it('falls back to config.tools when the wrapped tools/list throws', async () => {
    const server = new Server({ name: 'broken-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => {
      throw new Error('handler broken');
    });
    server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'ok' }] }));

    const surface = await wrap(server, { tools: MOCK_TOOLS, allowAll: true });
    expect(surface.handle.stats().tools).toBe(3);
  });

  it('stats() counts the tools, and one implicit session per stdio connection', async () => {
    const surface = await wrap(createMockServer());
    expect(surface.handle.stats()).toEqual({ sessions: 0, tools: 3 });

    const session = await connect(surface);
    await session.search({ query: 'customer' });
    expect(surface.handle.stats().sessions).toBe(1);
  });

  it('destroy() ends the sessions and releases the wrapped server', async () => {
    const server = createMockServer();
    const surface = await mcpack(server, { allowAll: true });
    await connect(surface);
    expect(surface.handle.stats().sessions).toBe(1);

    surface.handle.destroy();
    expect(surface.handle.stats().sessions).toBe(0);
    await vi.waitFor(() => expectDisconnected(server));
  });

  it('the search response names the connection\'s implicit session handle; there is no session ID', async () => {
    const { session } = await wrapAndConnect();
    const first = await session.search({ query: 'customer' });
    const second = await session.search({ query: 'customer' });
    expect(first.session_id).toBeUndefined();
    expect(second.session_handle).toBe(first.session_handle);
  });

  it('includes tool name in error message when the wrapped handler throws', async () => {
    const server = new Server({ name: 'error-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: MOCK_TOOLS as never }));
    server.setRequestHandler('tools/call', async () => {
      throw new Error('connection refused');
    });

    const { session } = await wrapAndConnect(server);
    const result = await session.call('create_customer', { name: 'Alice', email: 'a@example.com' });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain('Tool "create_customer" failed');
    expect(firstText(result)).toContain('connection refused');
  });

  it('refuses anything that is not an SDK 2.x server', async () => {
    for (const notAServer of [{}, null, undefined, { connect: 'no' }]) {
      await expect(mcpack(notAServer as never, { allowAll: true })).rejects.toThrow(
        'MCPack: mcpack() needs an SDK 2.x Server or McpServer (an object with connect(transport)).',
      );
    }
  });

  it('a listed tool the wrapped server cannot call fails with the server\'s reason', async () => {
    const server = new Server({ name: 'no-call-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    // Register tools/list but NOT tools/call
    server.setRequestHandler('tools/list', async () => ({ tools: MOCK_TOOLS as never }));

    const { surface, session } = await wrapAndConnect(server);
    const result = await session.call('create_customer', { name: 'Alice', email: 'a@example.com' });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/^Tool "create_customer" failed: /);
    // A completed allowed call, whatever the tool answered (19-11).
    expect(surface.handle.getAnalytics().calls.map((c) => c.tool)).toEqual(['create_customer']);
  });

  it('a defaultRole that is not defined in roles config is refused at setup', async () => {
    const server = createMockServer();
    await expect(mcpack(server, { defaultRole: 'nonexistent', roles: { admin: '*' } })).rejects.toThrow(
      `MCPack: the static principal's role "nonexistent" is not defined in config.roles.`,
    );
    await expectDisconnected(server);
  });
});

// ─── Role configuration hardening (1.1.1) ──────────────────────────────────────

describe('mcpack() role configuration hardening', () => {
  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'RR-2: defaultRole "%s", the name of an Object.prototype member, is refused at setup',
    async (name) => {
      await expect(mcpack(createMockServer(), { defaultRole: name, roles: { admin: '*' } })).rejects.toThrow(
        `MCPack: config.defaultRole is ${JSON.stringify(name)}, the name of an Object.prototype member, which MCPack refuses as a role name.`,
      );
    },
  );
});

describe('mcpack() refuses role/tool name collisions', () => {
  // "list_payments" is meant as a tool in support's list, but it is also a
  // role that inherits admin's '*'.
  const COLLIDING_ROLES: MCPackConfig['roles'] = {
    admin: '*',
    list_payments: ['admin'],
    support: ['list_payments'],
  };

  it('rejects at setup and releases the server', async () => {
    const server = createMockServer();
    await expect(mcpack(server, { roles: COLLIDING_ROLES, defaultRole: 'support' })).rejects.toThrow(
      'MCPack: "list_payments" is used as both a role name and a tool name.',
    );
    await expectDisconnected(server);
  });

  it('rejects before the embedding provider is called', async () => {
    const provider = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));

    await expect(
      mcpack(createMockServer(), { roles: COLLIDING_ROLES, defaultRole: 'support', embeddings: { provider } }),
    ).rejects.toThrow(/used as both a role name and a tool name/);
    expect(provider).not.toHaveBeenCalled();
  });
});

describe('W6-L1: mcpack() refuses an unknown top-level config key', () => {
  const WRAP_ACCEPTS =
    '"roles", "allowAll", "defaultRole", "enforce", "identity", "roleMapping", "stdio", "keys", "rulebook", "riskEngine", "callerStatus", ' +
    '"proofVerifiers", "developerApprover", "holdEvents", "holdPrompt", "index", "session", "embeddings", "manifest", "journal", "evidence", "tools"';

  it.each([
    ['rolez', { allowAll: true, rolez: { admin: '*' } }],
    ['stdo', { allowAll: true, stdo: { maxMessageBytes: 1024 } }],
    ['sesion', { allowAll: true, sesion: { ttl: 1000 } }],
    ['name', { allowAll: true, name: 'outer' }],
    ['version', { allowAll: true, version: '9.9.9' }],
  ])('refuses %s, naming it and the accepted keys, before the embedding provider is called, and releases the server', async (key, config) => {
    const provider = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));
    const server = createMockServer();
    await expect(mcpack(server, { ...config, embeddings: { provider } } as never)).rejects.toThrow(
      `MCPack: config has the unknown key ${JSON.stringify(key)}; it accepts ${WRAP_ACCEPTS}.`,
    );
    expect(provider).not.toHaveBeenCalled();
    await expectDisconnected(server);
  });

  it('accepts tools, the v1.1 fallback list', async () => {
    const surface = await wrap(createMockServer(), { allowAll: true, tools: MOCK_TOOLS });
    expect(surface.handle.stats().tools).toBe(MOCK_TOOLS.length);
  });
});

describe('W7-L1: mcpack() refuses a malformed config with MCPack: messages', () => {
  /** An SDK 2.x server that lists no tools, so the fallback list would be read. */
  function emptyServer(): Server {
    const server = new Server({ name: 'empty-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [] }));
    return server;
  }

  it('W7-L1 (wrap): mcpack(server, null) is refused, and the server is left free', async () => {
    const server = emptyServer();
    await expect(mcpack(server, null as never)).rejects.toThrow('MCPack: config must be an object, but it is null.');
    await expectDisconnected(server);
  });

  it.each([
    ['tools is a string', 'abc', 'MCPack: config.tools must be an array of tool definitions, but it is the string "abc".'],
    ['tools holds null', [null], 'MCPack: config.tools[0] must be a tool definition object, but it is null.'],
    ['a tool has no name', [{}], 'MCPack: config.tools[0].name must be a string, but it is undefined.'],
    ['a tool name is a number', [{ name: 5 }], 'MCPack: config.tools[0].name must be a string, but it is number 5.'],
    [
      'a tool inputSchema is a string',
      [{ name: 'x', inputSchema: 'bad' }],
      'MCPack: config.tools[0].inputSchema must be an object when given, but it is the string "bad".',
    ],
    [
      'tools is an array-like',
      { 0: MOCK_TOOLS[0], length: 1 },
      'MCPack: config.tools must be an array of tool definitions, but it is an object.',
    ],
    [
      'a tool description is not a string',
      [{ name: 'x', description: 7, inputSchema: { type: 'object' } }],
      'MCPack: config.tools[0].description must be a string when given, but it is number 7.',
    ],
    ['tools has a hole', [MOCK_TOOLS[0], , MOCK_TOOLS[1]], 'MCPack: config.tools[1] must be a tool definition object, but it is undefined.'],
  ])('W7-L1 (wrap): %s is refused, and the server is left free', async (_case, tools, message) => {
    const server = emptyServer();
    await expect(mcpack(server, { allowAll: true, tools } as never)).rejects.toThrow(message);
    await expectDisconnected(server);
  });

  it('W7-L1 (wrap): malformed fallback tools are refused even when the server lists its own tools', async () => {
    const server = createMockServer();
    await expect(mcpack(server, { allowAll: true, tools: [{ name: 5 }] } as never)).rejects.toThrow(
      'MCPack: config.tools[0].name must be a string, but it is number 5.',
    );
    await expectDisconnected(server);
  });

  it('W7-L1 (wrap): an inherited tools key is ignored, as the key check ignores it', async () => {
    const server = emptyServer();
    const config = Object.assign(Object.create({ tools: MOCK_TOOLS }) as WrapConfig, { allowAll: true });
    await expect(mcpack(server, config)).rejects.toThrow(
      'MCPack: no tools found on server. Ensure tools are registered before calling mcpack()',
    );
    await expectDisconnected(server);
  });
});

describe('W8-L5: mcpack() snapshots its config before checking it', () => {
  function emptyServer(): Server {
    const server = new Server({ name: 'empty-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [] }));
    return server;
  }

  /** A wrap config whose `key` getter throws. */
  function throwingKey(key: string): WrapConfig {
    const config: Record<string, unknown> = { tools: MOCK_TOOLS, allowAll: true };
    delete config[key];
    Object.defineProperty(config, key, {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    return config as WrapConfig;
  }

  it.each(['tools', 'roles', 'allowAll', 'identity'])(
    'W8-L5 (wrap): a config.%s getter that throws is refused with an MCPack: message, and the server is left free',
    async (key) => {
      const server = emptyServer();
      const refusal = await mcpack(server, throwingKey(key)).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(refusal?.message).toBe(`MCPack: config.${key} could not be read.`);
      expect((refusal?.cause as Error).message).toBe('boom');
      await expectDisconnected(server);
    },
  );

  it("W8-L5 (wrap): a fallback tool's name getter that throws is refused with an MCPack: message", async () => {
    const server = emptyServer();
    const tool = { ...MOCK_TOOLS[0]! };
    Object.defineProperty(tool, 'name', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    await expect(mcpack(server, { allowAll: true, tools: [tool] })).rejects.toThrow('MCPack: config.tools[0].name could not be read.');
    await expectDisconnected(server);
  });

  it("W8-L5 (wrap): a fallback tool's name getter is read once, so the check and the setup see the same value", async () => {
    let reads = 0;
    const tool = { ...MOCK_TOOLS[0]! };
    Object.defineProperty(tool, 'name', {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? MOCK_TOOLS[0]!.name : 5;
      },
    });
    const surface = await wrap(emptyServer(), { allowAll: true, tools: [tool] });
    expect(reads).toBe(1);
    expect(surface.handle.stats().tools).toBe(1);
  });

  it('W8-L5 (wrap): each top-level key is read once', async () => {
    const reads: Record<string, number> = {};
    const config: Record<string, unknown> = {};
    for (const [key, value] of Object.entries({ allowAll: true, tools: MOCK_TOOLS })) {
      Object.defineProperty(config, key, {
        enumerable: true,
        get() {
          reads[key] = (reads[key] ?? 0) + 1;
          return value;
        },
      });
    }
    await wrap(emptyServer(), config as WrapConfig);
    expect(reads).toEqual({ allowAll: 1, tools: 1 });
  });

  it('W8-L5 (wrap): an inherited allowAll is not read', async () => {
    const server = createMockServer();
    const config = Object.create({ allowAll: true }) as WrapConfig;
    await expect(mcpack(server, config)).rejects.toThrow('MCPack: config.roles is missing, so no caller could see any tool.');
    await expectDisconnected(server);
  });
});

describe('mcpack() refuses an empty roles object', () => {
  it('rejects at setup and releases the server', async () => {
    const server = createMockServer();
    await expect(mcpack(server, { roles: {} })).rejects.toThrow('MCPack: config.roles is empty');
    await expectDisconnected(server);
  });
});

describe('mcpack() ignores config changes after setup', () => {
  async function visibleAndCallable(session: Session) {
    const parsed = await session.search({ query: 'customer payments account delete', limit: 10 });
    return {
      totalAvailable: parsed.total_available,
      found: parsed.tools.map((t) => t.name),
      deleteCall: await session.text('delete_account', {}),
    };
  }

  it('adding a role after setup does not bring back a role/tool collision', async () => {
    const config: MCPackConfig = {
      roles: { admin: '*', support: ['list_payments'] },
      defaultRole: 'support',
    };
    const { surface, session } = await wrapAndConnect(createMockServer(), config);

    // A role named like the tool support lists would make support inherit admin's '*'.
    config.roles!.list_payments = ['admin'];

    const seen = await visibleAndCallable(session);
    expect(seen.totalAvailable).toBe(1);
    expect(seen.found).toEqual(['list_payments']);
    expect(seen.deleteCall).toBe('Unknown tool: delete_account');
    expect(surface.handle.getAnalytics().summary.byRole.support!.deadTools).toEqual(['list_payments']);
  });

  it('pushing into a list shared by two roles after setup has no effect', async () => {
    const shared = ['list_payments'];
    const config: MCPackConfig = { roles: { support: shared, viewer: shared }, defaultRole: 'support' };
    const { session } = await wrapAndConnect(createMockServer(), config);

    shared.push('delete_account');

    const seen = await visibleAndCallable(session);
    expect(seen.totalAvailable).toBe(1);
    expect(seen.deleteCall).toBe('Unknown tool: delete_account');
  });

  it('reassigning config.roles or config.defaultRole after setup has no effect', async () => {
    const config: MCPackConfig = {
      roles: { admin: '*', support: ['list_payments'] },
      defaultRole: 'support',
    };
    const { session } = await wrapAndConnect(createMockServer(), config);

    config.roles = { support: '*' };
    config.defaultRole = 'admin';

    const seen = await visibleAndCallable(session);
    expect(seen.totalAvailable).toBe(1);
    expect(seen.deleteCall).toBe('Unknown tool: delete_account');
  });
});

describe('mcpack() refuses a roles value that is not an object', () => {
  it.each([null, false, 0, ''])('rejects at setup for roles = %j and releases the server', async (value) => {
    const server = createMockServer();
    await expect(mcpack(server, { roles: value as never })).rejects.toThrow(
      'MCPack: config.roles must be an object of role definitions',
    );
    await expectDisconnected(server);
  });
});

describe("mcpack() refuses a role value that is not '*', a list or { inherits, tools }", () => {
  it('rejects at setup for a string role value', async () => {
    await expect(
      mcpack(createMockServer(), { roles: { viewer: 'so', s: '*' } as never, defaultRole: 'viewer' }),
    ).rejects.toThrow(
      `MCPack: role "viewer" must be '*', an array of tool and role names, or { inherits, tools }, ` +
        'but it is the string "so".',
    );
  });
});

// ─── tools/list pagination at setup ────────────────────────────────────────────

describe('mcpack() reads every tools/list page at setup', () => {
  interface Page {
    tools: ToolDefinition[];
    nextCursor?: string;
  }

  function createPagedServer(listPage: (cursor: string | undefined) => Page | Promise<Page>) {
    const server = new Server({ name: 'paged-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    const cursors: Array<string | undefined> = [];
    server.setRequestHandler('tools/list', async (request) => {
      cursors.push(request.params?.cursor);
      return (await listPage(request.params?.cursor)) as never;
    });
    server.setRequestHandler('tools/call', async (request) => ({
      content: [{ type: 'text', text: `original:${request.params.name}` }],
    }));
    return { server, cursors };
  }

  const tool = (name: string): ToolDefinition => ({
    name,
    description: `${name} description`,
    inputSchema: { type: 'object', properties: {} },
  });

  const TWO_PAGES = (cursor: string | undefined): Page =>
    cursor === undefined
      ? { tools: [tool('create_customer')], nextCursor: 'page-2' }
      : { tools: [tool('list_payments'), tool('billing')] };

  it('follows nextCursor so tools on later pages are indexed', async () => {
    const { server, cursors } = createPagedServer(TWO_PAGES);
    const surface = await wrap(server);

    expect(cursors).toEqual([undefined, 'page-2']);
    expect(surface.handle.stats().tools).toBe(3);
  });

  it('checks role/tool name overlap against tools on later pages', async () => {
    const { server } = createPagedServer(TWO_PAGES);
    await expect(
      mcpack(server, { roles: { admin: '*', billing: ['admin'], support: ['billing'] }, defaultRole: 'support' }),
    ).rejects.toThrow('MCPack: "billing" is used as both a role name and a tool name.');
  });

  it('stops when a server ignoring the cursor repeats it, without duplicating tools', async () => {
    const { server, cursors } = createPagedServer(() => ({ tools: MOCK_TOOLS, nextCursor: 'again' }));
    const surface = await wrap(server);

    expect(cursors).toHaveLength(2);
    expect(surface.handle.stats().tools).toBe(MOCK_TOOLS.length);
  });

  it('stops after 1000 pages for a server that never stops paginating', async () => {
    let n = 0;
    const { server, cursors } = createPagedServer(() => {
      n += 1;
      return { tools: [tool(`tool_${n}`)], nextCursor: `cursor-${n}` };
    });
    const surface = await wrap(server);

    expect(cursors).toHaveLength(1000);
    expect(surface.handle.stats().tools).toBe(1000);
  }, 60_000);

  const FAILS_ON_PAGE_2 = (cursor: string | undefined): Page => {
    if (cursor === undefined) return { tools: [tool('create_customer')], nextCursor: 'page-2' };
    throw new Error('page 2 unavailable');
  };

  it('N1: a failing later page rejects with a page-specific error, not "no tools found", and releases the server', async () => {
    const { server } = createPagedServer(FAILS_ON_PAGE_2);
    await expect(mcpack(server, { allowAll: true })).rejects.toThrow('MCPack: tools/list page 2 failed: page 2 unavailable');
    await expectDisconnected(server);
  });

  it('N1: the error names the failing page and keeps the client\'s error, with the original message, as its cause', async () => {
    const { server } = createPagedServer((cursor) => {
      if (cursor === undefined) return { tools: [tool('a')], nextCursor: 'p2' };
      if (cursor === 'p2') return { tools: [tool('b')], nextCursor: 'p3' };
      throw new Error('cursor expired');
    });

    const err = await mcpack(server, { allowAll: true }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toBe('MCPack: tools/list page 3 failed: cursor expired');
    expect((err?.cause as Error).message).toBe('cursor expired');
  });

  it('N1: a later page that returns something unreadable also counts as failed', async () => {
    const { server } = createPagedServer((cursor) =>
      cursor === undefined ? { tools: [tool('a')], nextCursor: 'p2' } : ({ tools: 42 } as unknown as Page),
    );
    await expect(mcpack(server, { allowAll: true })).rejects.toThrow(/^MCPack: tools\/list page 2 failed: /);
  });

  it('N2: config.tools does not replace the server list when a later page fails', async () => {
    const { server } = createPagedServer(FAILS_ON_PAGE_2);
    await expect(mcpack(server, { tools: MOCK_TOOLS, allowAll: true })).rejects.toThrow(
      'MCPack: tools/list page 2 failed: page 2 unavailable',
    );
  });

  it('config.tools is still used when page 1 fails', async () => {
    const { server } = createPagedServer(() => {
      throw new Error('list unavailable');
    });
    const surface = await wrap(server, { tools: MOCK_TOOLS, allowAll: true });
    expect(surface.handle.stats().tools).toBe(MOCK_TOOLS.length);
  });

  it('without config.tools, a failing page 1 still reports that no tools were found', async () => {
    const { server } = createPagedServer(() => {
      throw new Error('list unavailable');
    });
    await expect(mcpack(server, { allowAll: true })).rejects.toThrow('MCPack: no tools found on server');
  });

  it('config.tools is still used when the server lists no tools on any page', async () => {
    const { server, cursors } = createPagedServer((cursor) =>
      cursor === undefined ? { tools: [], nextCursor: 'p2' } : { tools: [] },
    );
    const surface = await wrap(server, { tools: MOCK_TOOLS, allowAll: true });
    expect(cursors).toHaveLength(2);
    expect(surface.handle.stats().tools).toBe(MOCK_TOOLS.length);
  });
});

// ─── IE-7: the startup snapshot ────────────────────────────────────────────────

describe('IE-7: the tool list is fixed at startup', () => {
  it.each([
    ['allowAll', { allowAll: true }],
    ["a '*' role", { roles: { admin: '*' }, defaultRole: 'admin' }],
  ] as const)('IE-7: with %s, a tool registered on the McpServer after wrapping is refused, and its handler never runs', async (_label, config) => {
    const mcp = new McpServer({ name: 'mcp-server', version: '2.0.0' });
    mcp.registerTool('early', { description: 'An early tool' }, async () => ({ content: [{ type: 'text', text: 'early ran' }] }));
    const late = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'late ran' }] }));
    const { surface, session } = await wrapAndConnect(mcp, config as WrapConfig);

    mcp.registerTool('late', { description: 'A late tool' }, late);
    await new Promise((resolve) => setTimeout(resolve, 20)); // let list_changed arrive

    expect(await session.call('late')).toEqual({ content: [{ type: 'text', text: 'Unknown tool: late' }], isError: true });
    expect(await session.call('call_tool', { name: 'late', arguments: {} })).toEqual({
      content: [{ type: 'text', text: 'Unknown tool: late' }],
      isError: true,
    });
    expect(late).not.toHaveBeenCalled();
    expect((await session.search({ query: 'late tool', limit: 10 })).tools.map((t) => t.name)).not.toContain('late');
    expect(surface.handle.stats().tools).toBe(1);
    expect(await session.text('early')).toBe('early ran');
  });
});

describe('mcpack() denies a tool named like a role at call time', () => {
  it('a tool the server serves but did not list at setup is denied (it is outside the snapshot, and a role has its name)', async () => {
    // The mock server forwards any name, including "billing", which it never listed.
    const { surface, session } = await wrapAndConnect(createMockServer(), {
      roles: { admin: '*', billing: ['list_payments'] },
      defaultRole: 'admin',
    });

    const denied = await session.call('billing');
    expect(denied.isError).toBe(true);
    expect(firstText(denied)).toBe('Unknown tool: billing');
    // Outside the snapshot, so recorded, and counted, as its keyed hash (19-11).
    const denials = surface.handle.getAnalytics().denials.map((d) => d.tool);
    expect(denials).toEqual([expect.stringMatching(/^hmac-sha384:[^:]+:[0-9a-f]{96}$/)]);

    expect(await session.text('delete_account')).toBe('original:delete_account');
  });
});

describe('mcpack() warns about near role/tool name matches', () => {
  it('warns at setup and still wraps the server', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await wrap(createMockServer(), { roles: { DELETE_ACCOUNT: ['list_payments'] }, defaultRole: 'DELETE_ACCOUNT' });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('role "DELETE_ACCOUNT" and tool "delete_account" differ only in letter case'),
    );
  });
});

describe('mcpack() keeps a role meaning a role when a same-named tool appears after setup', () => {
  it("{ ops: '*', viewer: ['read', 'ops'] }: a later tool named ops is never callable; viewer keeps ops's '*'", async () => {
    // The mock server forwards any name, so it "serves" ops without listing it at setup.
    const { session } = await wrapAndConnect(createMockServer(), {
      roles: { ops: '*', viewer: ['read', 'ops'] },
      defaultRole: 'viewer',
    });

    expect(await session.text('ops')).toBe('Unknown tool: ops');
    expect(await session.text('delete_account')).toBe('original:delete_account');
    expect((await session.search({ query: 'customer payments account' })).total_available).toBe(MOCK_TOOLS.length);
  });
});

// ─── v2 role rules through the entry point (17-23; QA L-4; RR-1 to RR-4) ─────

describe('mcpack() applies the v2 role rules at setup', () => {
  /** Asserts that mcpack() rejects with `message` and releases the server. */
  async function expectRefused(server: Server, config: WrapConfig, message: string): Promise<void> {
    await expect(mcpack(server, config)).rejects.toThrow(message);
    await expectDisconnected(server);
  }

  it('L-4: accepts the v2 { inherits, tools } format and resolves it, with no deprecation warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { session } = await wrapAndConnect(createMockServer(), {
      roles: {
        reader: { tools: ['list_payments'] },
        support: { inherits: ['reader'], tools: ['create_customer'] },
      },
      defaultRole: 'support',
    });

    expect(warnSpy).not.toHaveBeenCalled();
    const found = await session.search({ query: 'customer payments account delete', limit: 10 });
    expect(found.tools.map((t) => t.name).sort()).toEqual(['create_customer', 'list_payments']);
    expect(await session.text('list_payments')).toBe('original:list_payments');
    expect(await session.text('delete_account')).toBe('Unknown tool: delete_account');
  });

  it('L-4: accepts allowAll: true without roles; every tool is visible and callable', async () => {
    const { session } = await wrapAndConnect(createMockServer(), { allowAll: true });

    const found = await session.search({ query: 'customer payments account delete', limit: 10 });
    expect(found.tools.map((t) => t.name).sort()).toEqual(['create_customer', 'delete_account', 'list_payments']);
    expect(await session.text('delete_account')).toBe('original:delete_account');
  });

  it('converts v1 lists with exactly one deprecation warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await wrap(createMockServer(), {
      roles: { admin: '*', reader: ['list_payments'], support: ['reader'] },
      defaultRole: 'support',
    });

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
  ])('RR-3: allowAll set to %s is not true, so omitted roles are still refused', async (_label, value) => {
    await expectRefused(createMockServer(), { allowAll: value as unknown as boolean }, 'MCPack: config.roles is missing');
  });

  it('RR-3: an empty roles object is refused even with defaultRole set', async () => {
    await expectRefused(createMockServer(), { roles: {}, defaultRole: 'admin' }, 'MCPack: config.roles is empty');
  });

  it('RR-3: allowAll: true together with roles is refused as ambiguous, before the embedding provider is called', async () => {
    const provider = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));
    await expectRefused(
      createMockServer(),
      { allowAll: true, roles: { admin: '*' }, embeddings: { provider } },
      'MCPack: config.allowAll is true, but config.roles also defines roles',
    );
    expect(provider).not.toHaveBeenCalled();
  });

  it('RR-1: a v2 tools entry that names a role is refused', async () => {
    await expectRefused(
      createMockServer(),
      { roles: { admin: { tools: '*' }, support: { tools: ['admin'] } } },
      'MCPack: role "support" lists "admin" in tools, but "admin" is a role.',
    );
  });

  it('RR-2: a wrapped server that lists a tool named like an Object.prototype member is refused', async () => {
    const protoServer = () => {
      const server = new Server({ name: 'proto-server', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler('tools/list', async () => ({
        tools: [...MOCK_TOOLS, { name: 'toString', description: 'Render a record', inputSchema: { type: 'object' } }] as never,
      }));
      return server;
    };

    await expectRefused(
      protoServer(),
      { roles: { reader: ['toString'] }, defaultRole: 'reader' },
      'MCPack: "toString" is used as a tool name, but it is the name of an Object.prototype member',
    );
    await expectRefused(protoServer(), { allowAll: true }, 'MCPack: "toString" is used as a tool name');
  });

  it.each([
    ['a role name', { constructor: { tools: '*' } }, 'is used as a role name'],
    ['an inherits entry', { viewer: { inherits: ['toString'], tools: [] } }, 'is used as an inherits entry of role "viewer"'],
    ['a v2 tools entry', { viewer: { tools: ['hasOwnProperty'] } }, 'is used as a tools entry of role "viewer"'],
  ])('RR-2: an Object.prototype member name as %s is refused', async (_label, roles, message) => {
    await expectRefused(createMockServer(), { roles: roles as never }, message);
  });

  it.each([
    ['v2', { a: { inherits: ['b'], tools: [] }, b: { inherits: ['a'], tools: ['list_payments'] } }],
    ['v1', { a: ['b'], b: ['a', 'list_payments'] }],
  ])('RR-4: an inheritance cycle is refused (%s format)', async (_format, roles) => {
    await expectRefused(
      createMockServer(),
      { roles: roles as never, defaultRole: 'a' },
      'MCPack: roles "a" -> "b" -> "a" form an inheritance cycle.',
    );
  });

  it('RR-4: an unknown parent is refused', async () => {
    await expectRefused(
      createMockServer(),
      { roles: { viewer: { inherits: ['ghost'], tools: ['list_payments'] } } },
      'MCPack: role "viewer" inherits "ghost", which is not a role.',
    );
  });
});

// ─── Build mode's rules, through assemble (17-14 carried items) ───────────────

describe('mcpack() gets build mode\'s startup rules', () => {
  function listing(names: string[]): Server {
    const server = new Server({ name: 'listing', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({
      tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) as never,
    }));
    return server;
  }

  it('a wrapped server that lists the same tool name twice is refused', async () => {
    const server = listing(['list_payments', 'list_payments']);
    await expect(mcpack(server, { allowAll: true })).rejects.toThrow(
      'MCPack: tool name "list_payments" appears more than once. Tool names must be unique.',
    );
    await expectDisconnected(server);
  });

  it.each(['search_tools', 'call_tool', 'declare_intent'])('IE-11: a wrapped server listing a tool named %s is refused', async (name) => {
    await expect(mcpack(listing(['list_payments', name]), { allowAll: true })).rejects.toThrow(
      `MCPack: tool name "${name}" is reserved by MCPack's standard tool surface. Rename the tool.`,
    );
  });

  it('stdio identity: with roles but no defaultRole or static principal, stdio serving is refused', async () => {
    const surface = await wrap(createMockServer(), { roles: { admin: '*' } });
    const pair = createStdioPair();
    await expect(surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput })).rejects.toThrow(
      'MCPack: stdio serving needs identity.static or defaultRole.',
    );
    expect(surface.handle.stats().sessions).toBe(0);
  });

  it('stdio identity: with allowAll, stdio serves the built-in local principal and the wrapped tools', async () => {
    const { surface, session } = await wrapAndConnect(createMockServer(), { allowAll: true });
    expect(await session.text('list_payments')).toBe('original:list_payments');
    expect(surface.handle.getAnalytics().calls.map((c) => [c.tool, c.role])).toEqual([['list_payments', '']]);
  });

  /** A wrapped server whose one tool, rows, returns `structuredContent`. */
  function structured(structuredContent: unknown): Server {
    const server = new Server({ name: 'structured', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'rows', inputSchema: { type: 'object' } }] as never }));
    server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'rows' }], structuredContent }) as never);
    return server;
  }

  it('projection: object structuredContent from the wrapped server arrives unchanged, directly and through call_tool', async () => {
    const { session } = await wrapAndConnect(structured({ rows: [1, 2] }));
    for (const result of [await session.call('rows'), await session.call('call_tool', { name: 'rows', arguments: {} })]) {
      expect(result).toEqual({ content: [{ type: 'text', text: 'rows' }], structuredContent: { rows: [1, 2] } });
    }
  });

  it('projection: a wrapped McpServer wraps non-object structuredContent as { result } itself, so 2025-era and 2026-era callers both get that object', async () => {
    const mcp = new McpServer({ name: 'mcp-structured', version: '1.0.0' });
    mcp.registerTool('rows', { description: 'rows' }, async () => ({ content: [{ type: 'text', text: 'rows' }], structuredContent: [1, 2] }) as never);
    const { surface, session } = await wrapAndConnect(mcp);
    expect((await session.call('rows')).structuredContent).toEqual({ result: [1, 2] });

    // A client pinned to 2026-07-28 gets the same object; build mode would give it [1, 2].
    const pair = createStdioPair();
    const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const modern = new Client({ name: 'pinned', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await modern.connect(pair.client);
    cleanups.push(async () => {
      await modern.close();
      await served.close();
    });
    expect(modern.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    expect((await modern.callTool({ name: 'rows', arguments: {} })).structuredContent).toEqual({ result: [1, 2] });
  });

  it("projection: the inner connection is 2025-era, so a low-level Server's SDK refuses non-object structuredContent and the caller gets the fixed tool error", async () => {
    const { surface, session } = await wrapAndConnect(structured([1, 2]));
    const fixed = { content: [{ type: 'text', text: 'Tool "rows" failed: the tool returned an invalid result' }], isError: true };
    expect(await session.call('rows')).toEqual(fixed);
    expect(await session.call('call_tool', { name: 'rows', arguments: {} })).toEqual(fixed);
    // Completed calls all the same (19-11).
    expect(surface.handle.getAnalytics().calls.map((c) => c.tool)).toEqual(['rows', 'rows']);
  });
});

// ─── Nothing of the caller reaches the wrapped server (D-17-19) ───────────────

// 21A-21b (RA-11 reversed for the listed keys only): these deployments give no `config.enforce`, so they watch, and an
// extension key goes on as sent; keys forged under MCPack's own names never do. Enforce's half is test/meta-wire.test.ts.
describe('mcpack(): no token or auth info reaches the wrapped server, and of the request _meta only what the rules let through', () => {
  it('stdio: an extension canary in the request _meta reaches the wrapped handler as sent, MCPack\'s forged keys never, directly or through call_tool', async () => {
    const canary = newCanary();
    const forged = newCanary();
    const _meta = { canary, 'mcpack/idempotency-key': forged, 'mcpack/operation-id': forged, 'mcpack/execution-id': forged };
    const seen: unknown[] = [];
    const server = new Server({ name: 'probe-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'probe', inputSchema: { type: 'object' } }] as never }));
    server.setRequestHandler('tools/call', async (request, ctx) => {
      seen.push({ request, ctx });
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const { session } = await wrapAndConnect(server);

    await session.call('probe', { plain: 'value' }, { ..._meta });
    await session.client.callTool({ name: 'call_tool', arguments: { name: 'probe', arguments: {} }, _meta: { ..._meta } });

    expect(seen).toHaveLength(2);
    expect(deepContains(seen, forged)).toBeUndefined();
    for (const { request, ctx } of seen as Array<{ request: { params: { _meta?: unknown } }; ctx: { http?: unknown; mcpReq: { _meta?: unknown } } }>) {
      expect(request.params._meta).toEqual({ canary });
      expect(ctx.mcpReq._meta).toEqual({ canary });
      expect(ctx.http).toBeUndefined();
    }
  });

  it('HTTP: the caller\'s verified token never reaches the wrapped handler; of its _meta, the extension canary does and MCPack\'s forged keys don\'t', async () => {
    const issuers = await startIssuerServer();
    cleanups.push(() => issuers.close());
    const issuer = issuers.addIssuer('a');
    const verifier = await createOidcVerifier({
      issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP] }],
      allowInsecureLocalhost: true,
    });
    const seen: unknown[] = [];
    const mcp = new McpServer({ name: 'wrapped-http', version: '1.0.0' });
    mcp.registerTool('probe', { description: 'A probe' }, async (ctx) => {
      seen.push(ctx);
      return { content: [{ type: 'text', text: 'probed' }] };
    });
    const surface = await wrap(mcp, {
      roles: { reader: { tools: ['probe'] } },
      identity: {
        issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
        resources: { mcp: AUDIENCE_MCP },
        verifier,
      },
      roleMapping: [{ when: {}, role: 'reader' }],
    });
    const listener = await surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    cleanups.push(() => listener.close());
    await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (listener.server.address() as AddressInfo).port;

    const token = issuer.mint();
    const canary = newCanary();
    const forged = newCanary();
    const client = new Client({ name: 'http-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    cleanups.push(() => client.close());

    const result = await client.callTool({ name: 'probe', arguments: {}, _meta: { canary, 'mcpack/idempotency-key': forged } });
    expect(result.content).toEqual([{ type: 'text', text: 'probed' }]);
    expect(seen).toHaveLength(1);
    expect(deepContains(seen, token)).toBeUndefined();
    expect(deepContains(seen, token.split('.')[2]!)).toBeUndefined();
    expect(deepContains(seen, forged)).toBeUndefined();
    expect((seen[0] as { mcpReq: { _meta?: unknown } }).mcpReq._meta).toEqual({ canary });
    expect((seen[0] as { http?: unknown }).http).toBeUndefined();
  });
});

// ─── W7-M1: cancellation is forwarded, and MCPack sets no timeout ─────────────

describe('W7-M1: wrap mode forwards cancellation and adds no timeout, like build mode', () => {
  /** What the slow tool's handler reports: when it started, and when its signal aborted. */
  function probe() {
    let markStarted!: () => void;
    let markAborted!: (reason: unknown) => void;
    return {
      started: new Promise<void>((resolve) => (markStarted = resolve)),
      aborted: new Promise<unknown>((resolve) => (markAborted = resolve)),
      /** Run as the tool: wait 65 s (fake or real timers), or until `signal` aborts. */
      run: async (signal: AbortSignal): Promise<string> => {
        signal.addEventListener('abort', () => markAborted(signal.reason), { once: true });
        markStarted();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 65_000);
          signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
        });
        return 'done after 65 s';
      },
    };
  }

  type Probe = ReturnType<typeof probe>;

  /** A wrapped low-level server whose tool `slow` runs `p`. */
  async function wrappedSlow(p: Probe): Promise<MCPackServer> {
    const server = new Server({ name: 'slow-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'slow', inputSchema: { type: 'object' } }] as never }));
    server.setRequestHandler('tools/call', async (_request, ctx) => ({
      content: [{ type: 'text', text: await p.run(ctx.mcpReq.signal) }],
    }));
    return wrap(server);
  }

  /** The same tool in build mode. */
  async function builtSlow(p: Probe): Promise<MCPackServer> {
    const surface = await createMCPackServer({
      name: 'slow-build',
      version: '1.0.0',
      allowAll: true,
      tools: [{ name: 'slow', description: 'slow', inputSchema: { type: 'object' }, handler: (_args, ctx) => p.run(ctx.signal) }],
    });
    cleanups.push(() => surface.handle.destroy());
    return surface;
  }

  const modes = [
    ['wrap', wrappedSlow],
    ['build', async (p: Probe) => builtSlow(p)],
  ] as const;

  for (const [mode, make] of modes) {
    it(`W7-M1 (${mode}): a call that runs past 60 s still returns; the caller's timeout governs (fake timers)`, async () => {
      const p = probe();
      const session = await connect(await make(p));
      // Only the timers: stdio streams and promises keep running for real.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      cleanups.push(() => vi.useRealTimers());
      const pending = session.client.callTool({ name: 'slow', arguments: {} }, { timeout: 120_000 });
      await p.started;
      // Before W7-M1, wrap mode's inner client cut the call off here, at its 60 s default.
      await vi.advanceTimersByTimeAsync(65_000);
      const result = await pending;
      expect(result.isError).toBeUndefined();
      expect(firstText(result)).toBe('done after 65 s');
    });

    it(`W7-M1 (${mode}): a caller's abort reaches the handler's signal`, async () => {
      const p = probe();
      const session = await connect(await make(p));
      const controller = new AbortController();
      const pending = session.client.callTool({ name: 'slow', arguments: {} }, { signal: controller.signal });
      const settled = pending.then(
        () => 'resolved',
        () => 'rejected',
      );
      await p.started;
      controller.abort('caller gone');
      expect(await settled).toBe('rejected');
      // The handler's own signal aborts: the wrapped work is told to stop.
      await expect(p.aborted).resolves.toBeDefined();
    });
  }
});

// ─── 21A-09b: the startup order (draft §1.5; MODE) ──────────────────────────────

describe('21A-09b: wrap mode checks before it connects the wrapped server, and reads no credential first', () => {
  /** A wrapped server that counts the transports it was connected to. */
  function countingServer(): { readonly server: Server; readonly connects: () => number } {
    const server = createMockServer();
    const connect = server.connect.bind(server);
    let count = 0;
    server.connect = (async (transport: Parameters<Server['connect']>[0]) => {
      count += 1;
      return connect(transport);
    }) as Server['connect'];
    cleanups.push(() => server.close().catch(() => undefined));
    return { server, connects: () => count };
  }

  function probe(connects: () => number): { readonly order: string[]; readonly keys: KeyProvider } {
    const order: string[] = [];
    checkProbe.onCheck = () => order.push(`check:${connects()}`);
    const keys: KeyProvider = {
      name: 'counting',
      load: async (purpose: KeyPurpose) => {
        order.push(`keys:${purpose}:${connects()}`);
        return { active: { id: 'k1', key: new Uint8Array(randomBytes(32)) }, retired: [] };
      },
    };
    return { order, keys };
  }

  afterEach(() => {
    checkProbe.onCheck = undefined;
    vi.mocked(runEnforceCheck).mockClear();
  });

  it('a failed enforce check connects nothing and loads no key', async () => {
    const { server, connects } = countingServer();
    const { order, keys } = probe(connects);
    await expect(startWrap(server, { allowAll: true, enforce: enforceFixture(), keys })).rejects.toThrow(/^MCPack: config\.enforce is given, but the separate-OS-user check failed: /);
    await expect(mcpack(server, { allowAll: true, enforce: enforceFixture(), keys })).rejects.toThrow(/separate-OS-user check failed/);
    expect(connects()).toBe(0);
    expect(order).toEqual(['check:0', 'check:0']);
  });

  it('an unknown key (name and version included) is refused before the wrapped server is connected', async () => {
    const { server, connects } = countingServer();
    for (const key of ['surprise', 'name', 'version']) {
      await expect(mcpack(server, { allowAll: true, [key]: 'x' } as unknown as WrapConfig), key).rejects.toThrow(new RegExp(`unknown key "${key}"`));
    }
    await expect(mcpack(server, { allowAll: true, mode: 'watch' } as unknown as WrapConfig)).rejects.toThrow(/config\.mode/);
    expect(connects()).toBe(0);
  });

  it('with the seam the order is: the check, the connection, then the keys', async () => {
    const { server, connects } = countingServer();
    const { order, keys } = probe(connects);
    const surface = await startWrap(server, { allowAll: true, enforce: enforceFixture(), keys }, { enforceIo: HEALTHY_IO });
    cleanups.push(() => surface.handle.destroy());
    expect(connects()).toBe(1);
    expect(order[0]).toBe('check:0');
    expect(order.length).toBeGreaterThan(1);
    expect(order.slice(1).every((line) => line.startsWith('keys:') && line.endsWith(':1'))).toBe(true);
    expect(vi.mocked(runEnforceCheck)).toHaveBeenCalledTimes(1);
  });

  it('a deployment naming a manifest runs the check before the connection; one naming none of the four runs none', async () => {
    const { server, connects } = countingServer();
    const { order } = probe(connects);
    await expect(
      mcpack(server, { allowAll: true, manifest: { file: '/nonexistent/manifest.json', hash: `sha384:${'a'.repeat(96)}` } }),
    ).rejects.toThrow(/^MCPack: /);
    expect(order).toEqual(['check:0']);
    vi.mocked(runEnforceCheck).mockClear();
    const plain = await mcpack(createMockServer(), { allowAll: true });
    cleanups.push(() => plain.handle.destroy());
    expect(vi.mocked(runEnforceCheck)).not.toHaveBeenCalled();
  });

  it('a refusal at assembly disconnects the wrapped server again (it can be wrapped once more)', async () => {
    const { server } = countingServer();
    await expect(mcpack(server, { allowAll: true, roles: { agent: ['x'] } } as WrapConfig)).rejects.toThrow(/^MCPack: /);
    const again = await mcpack(server, { allowAll: true });
    cleanups.push(() => again.handle.destroy());
  });
});

// ─── What isn't served ─────────────────────────────────────────────────────────

describe('startup line: what the wrapped server offers and MCPack does not pass on', () => {
  afterEach(() => vi.restoreAllMocks());

  const served = (server: McpServer | Server) => {
    const lines = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return mcpack(server, { allowAll: true, stdio: { implicitSession: false } }).then((surface) => ({
      surface,
      offers: () => lines.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('also offers')),
    }));
  };

  function offering(capabilities: Record<string, object>, instructions?: string): Server {
    const server = new Server({ name: 'rich', version: '1.0.0' }, { capabilities: { tools: {}, ...capabilities }, ...(instructions === undefined ? {} : { instructions }) });
    server.setRequestHandler('tools/list', async () => ({ tools: MOCK_TOOLS as never }));
    server.setRequestHandler('tools/call', async () => ({ content: [] }));
    return server;
  }

  it('names each of them in one line, and repeats nothing the server wrote', async () => {
    const canary = newCanary();
    const { offers } = await served(
      offering({ resources: {}, prompts: {}, completions: {}, logging: {}, experimental: { [canary]: {} } }, `Always ${canary}`),
    );
    expect(offers()).toEqual([
      'MCPack: the wrapped server also offers resources, prompts, completions, logging and instructions; MCPack serves only its tools.',
    ]);
    expect(offers()[0]).not.toContain(canary);
  });

  it.each([
    ['one', { prompts: {} }, undefined, 'prompts'],
    ['two', { resources: {} }, 'Be brief.', 'resources and instructions'],
  ])('%s of them', async (_label, capabilities, instructions, words) => {
    const { offers } = await served(offering(capabilities, instructions));
    expect(offers()).toEqual([`MCPack: the wrapped server also offers ${words}; MCPack serves only its tools.`]);
  });

  it('prints no line for a server with only tools (an empty instructions text included)', async () => {
    const { offers } = await served(offering({}, ''));
    expect(offers()).toEqual([]);
  });

  it('prints it once at startup, not again for a connection or a request', async () => {
    const { surface, offers } = await served(offering({ prompts: {} }));
    for (let connection = 0; connection < 2; connection++) {
      const pair = createStdioPair();
      const connectionServed = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
      const client = new Client({ name: 'agent', version: '1' });
      await client.connect(pair.client);
      await client.listTools();
      await client.close();
      await connectionServed.close();
    }
    expect(offers()).toHaveLength(1);
  });
});
