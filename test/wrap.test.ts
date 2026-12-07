import { describe, it, expect, afterEach, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { mcpack } from '../src/wrap.js';
import type { MCPackHandle, MCPackConfig } from '../src/types.js';

// ─── Test Helpers ──────────────────────────────────────────────────────────────

const MOCK_TOOLS: Tool[] = [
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

function createMockServer(): Server {
  const server = new Server(
    { name: 'test-server', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: MOCK_TOOLS };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    return {
      content: [{ type: 'text', text: `original:${request.params.name}` }],
    };
  });

  return server;
}

function makeExtra(sessionId?: string) {
  return {
    signal: new AbortController().signal,
    requestId: 1,
    ...(sessionId !== undefined ? { sessionId } : {}),
    sendNotification: async () => {},
    sendRequest: async () => {
      throw new Error('not available');
    },
  };
}

type RawHandler = (request: any, extra: any) => Promise<any>;

function getHandler(server: Server, method: string): RawHandler {
  const handler = (server as any)._requestHandlers?.get(method);
  if (!handler) throw new Error(`No handler for ${method}`);
  return handler;
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('mcpack() wrap mode', () => {
  let handle: MCPackHandle | undefined;

  afterEach(() => {
    handle?.destroy();
    handle = undefined;
  });

  it('returns MCPackHandle with destroy() and stats() methods', async () => {
    const server = createMockServer();
    handle = await mcpack(server);

    expect(typeof handle.destroy).toBe('function');
    expect(typeof handle.stats).toBe('function');
  });

  it('tools/list returns exactly one tool named search_tools', async () => {
    const server = createMockServer();
    handle = await mcpack(server);

    const listHandler = getHandler(server, 'tools/list');
    const result = await listHandler(
      { method: 'tools/list', params: {} },
      makeExtra(),
    );

    expect(result.tools).toHaveLength(1);
    expect(result.tools[0].name).toBe('search_tools');
    expect(result.tools[0].inputSchema.properties).toHaveProperty('query');
    expect(result.tools[0].inputSchema.properties).toHaveProperty('limit');
  });

  it('tools/call with search_tools invokes engine and returns SearchToolResponse JSON', async () => {
    const server = createMockServer();
    handle = await mcpack(server);

    const callHandler = getHandler(server, 'tools/call');
    const result = await callHandler(
      {
        method: 'tools/call',
        params: { name: 'search_tools', arguments: { query: 'customer' } },
      },
      makeExtra('session-1'),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const response = JSON.parse(result.content[0].text);
    expect(response.tools).toBeDefined();
    expect(response.total_available).toBeGreaterThan(0);
    expect(response.session_id).toBe('session-1');
  });

  it('tools/call with non-search_tools forwards to original handler', async () => {
    const server = createMockServer();
    handle = await mcpack(server);

    const callHandler = getHandler(server, 'tools/call');
    const result = await callHandler(
      {
        method: 'tools/call',
        params: { name: 'create_customer', arguments: { name: 'Alice', email: 'a@b.com' } },
      },
      makeExtra('session-1'),
    );

    expect(result.content[0].text).toBe('original:create_customer');
  });

  it('role check blocks tools/call for disallowed tool', async () => {
    const server = createMockServer();
    const config: MCPackConfig = {
      defaultRole: 'reader',
      roles: { reader: ['list_payments'] },
    };
    handle = await mcpack(server, config);

    const callHandler = getHandler(server, 'tools/call');
    const result = await callHandler(
      {
        method: 'tools/call',
        params: { name: 'delete_account', arguments: { accountId: '123' } },
      },
      makeExtra('session-1'),
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Unknown tool: delete_account');
  });

  it('all tools/call pass through when no roles configured', async () => {
    const server = createMockServer();
    handle = await mcpack(server); // no roles in config

    const callHandler = getHandler(server, 'tools/call');
    const result = await callHandler(
      {
        method: 'tools/call',
        params: { name: 'delete_account', arguments: { accountId: '123' } },
      },
      makeExtra('session-1'),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe('original:delete_account');
  });

  it('throws when original tools/list returns empty array', async () => {
    const server = new Server(
      { name: 'empty-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return { tools: [] };
    });
    server.setRequestHandler(CallToolRequestSchema, async () => {
      return { content: [{ type: 'text', text: 'ok' }] };
    });

    await expect(mcpack(server)).rejects.toThrow('no tools found on server');
  });

  it('falls back to config.tools when original tools/list throws', async () => {
    const server = new Server(
      { name: 'broken-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    // Register a tools/list handler that throws
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      throw new Error('handler broken');
    });
    server.setRequestHandler(CallToolRequestSchema, async () => {
      return { content: [{ type: 'text', text: 'ok' }] };
    });

    handle = await mcpack(server, { tools: MOCK_TOOLS } as any);

    const stats = handle.stats();
    expect(stats.tools).toBe(3);
  });

  it('stats() returns correct session and tool counts', async () => {
    const server = createMockServer();
    handle = await mcpack(server);

    const stats = handle.stats();
    expect(stats.tools).toBe(3);
    expect(stats.sessions).toBe(0);

    // Trigger a search to create a session
    const callHandler = getHandler(server, 'tools/call');
    await callHandler(
      {
        method: 'tools/call',
        params: { name: 'search_tools', arguments: { query: 'customer' } },
      },
      makeExtra('new-session'),
    );

    const updatedStats = handle.stats();
    expect(updatedStats.sessions).toBe(1);
  });

  it('destroy() cleans up session registry', async () => {
    const server = createMockServer();
    handle = await mcpack(server);

    // Create a session
    const callHandler = getHandler(server, 'tools/call');
    await callHandler(
      {
        method: 'tools/call',
        params: { name: 'search_tools', arguments: { query: 'customer' } },
      },
      makeExtra('session-cleanup'),
    );

    expect(handle.stats().sessions).toBe(1);
    handle.destroy();
    expect(handle.stats().sessions).toBe(0);
    handle = undefined; // already destroyed
  });

  it('session ID falls back to STDIO_SESSION_ID when absent from extra', async () => {
    const server = createMockServer();
    handle = await mcpack(server);

    const callHandler = getHandler(server, 'tools/call');
    // No sessionId in extra
    const result = await callHandler(
      {
        method: 'tools/call',
        params: { name: 'search_tools', arguments: { query: 'customer' } },
      },
      makeExtra(), // no sessionId
    );

    const response = JSON.parse(result.content[0].text);
    expect(response.session_id).toBe('__stdio__');
  });

  it('includes tool name in error message when original handler throws', async () => {
    const server = new Server(
      { name: 'error-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return { tools: MOCK_TOOLS };
    });
    server.setRequestHandler(CallToolRequestSchema, async () => {
      throw new Error('connection refused');
    });

    handle = await mcpack(server);
    const callHandler = getHandler(server, 'tools/call');
    const result = await callHandler(
      {
        method: 'tools/call',
        params: { name: 'create_customer', arguments: { name: 'Alice', email: 'a@b.com' } },
      },
      makeExtra('session-1'),
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Tool "create_customer" failed');
    expect(result.content[0].text).toContain('connection refused');
  });

  it('throws when server has no _requestHandlers', async () => {
    const fakeServer = {} as any;
    await expect(mcpack(fakeServer)).rejects.toThrow(
      'server._requestHandlers not found',
    );
  });

  it('returns Unknown tool error when no original call handler exists', async () => {
    const server = new Server(
      { name: 'no-call-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    // Register tools/list but NOT tools/call
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return { tools: MOCK_TOOLS };
    });

    handle = await mcpack(server);
    const callHandler = getHandler(server, 'tools/call');
    const result = await callHandler(
      {
        method: 'tools/call',
        params: { name: 'create_customer', arguments: { name: 'Alice', email: 'a@b.com' } },
      },
      makeExtra('session-1'),
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Unknown tool: create_customer');
  });

  it('warns when defaultRole is not defined in roles config', async () => {
    const server = createMockServer();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    handle = await mcpack(server, {
      defaultRole: 'nonexistent',
      roles: { admin: '*' },
    });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('defaultRole "nonexistent" is not defined in roles config'),
    );
    warnSpy.mockRestore();
  });
});

// ─── Role configuration hardening (1.1.1) ──────────────────────────────────────

describe('mcpack() role configuration hardening', () => {
  let handle: MCPackHandle | undefined;

  afterEach(() => {
    handle?.destroy();
    handle = undefined;
    vi.restoreAllMocks();
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'defaultRole "%s" that is not an own role warns, sees no tools and does not crash',
    async (name) => {
      const server = createMockServer();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      handle = await mcpack(server, { defaultRole: name, roles: { admin: '*' } });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`defaultRole "${name}" is not defined in roles config`),
      );

      const callHandler = getHandler(server, 'tools/call');
      const search = await callHandler(
        {
          method: 'tools/call',
          params: { name: 'search_tools', arguments: { query: 'customer payments account', limit: 10 } },
        },
        makeExtra('session-1'),
      );
      const parsed = JSON.parse(search.content[0].text);
      expect(parsed.tools).toEqual([]);
      expect(parsed.total_available).toBe(0);

      const callResult = await callHandler(
        { method: 'tools/call', params: { name: 'list_payments', arguments: {} } },
        makeExtra('session-1'),
      );
      expect(callResult.isError).toBe(true);
      expect(callResult.content[0].text).toBe('Unknown tool: list_payments');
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

  it('rejects at setup and leaves the server handlers untouched', async () => {
    const server = createMockServer();
    const originalList = getHandler(server, 'tools/list');
    const originalCall = getHandler(server, 'tools/call');

    await expect(
      mcpack(server, { roles: COLLIDING_ROLES, defaultRole: 'support' }),
    ).rejects.toThrow('MCPack: "list_payments" is used as both a role name and a tool name.');

    expect(getHandler(server, 'tools/list')).toBe(originalList);
    expect(getHandler(server, 'tools/call')).toBe(originalCall);
  });

  it('rejects before the embedding provider is called', async () => {
    const server = createMockServer();
    const provider = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));

    await expect(
      mcpack(server, { roles: COLLIDING_ROLES, defaultRole: 'support', embeddings: { provider } }),
    ).rejects.toThrow(/used as both a role name and a tool name/);
    expect(provider).not.toHaveBeenCalled();
  });
});

describe('mcpack() refuses an empty roles object', () => {
  it('rejects at setup and leaves the server handlers untouched', async () => {
    const server = createMockServer();
    const originalList = getHandler(server, 'tools/list');
    const originalCall = getHandler(server, 'tools/call');

    await expect(mcpack(server, { roles: {} })).rejects.toThrow('MCPack: config.roles is empty');

    expect(getHandler(server, 'tools/list')).toBe(originalList);
    expect(getHandler(server, 'tools/call')).toBe(originalCall);
  });
});

describe('mcpack() ignores config changes after setup', () => {
  let handle: MCPackHandle | undefined;

  afterEach(() => {
    handle?.destroy();
    handle = undefined;
  });

  async function visibleAndCallable(server: Server) {
    const callHandler = getHandler(server, 'tools/call');
    const search = await callHandler(
      {
        method: 'tools/call',
        params: { name: 'search_tools', arguments: { query: 'customer payments account delete', limit: 10 } },
      },
      makeExtra('session-1'),
    );
    const parsed = JSON.parse(search.content[0].text);
    const call = await callHandler(
      { method: 'tools/call', params: { name: 'delete_account', arguments: {} } },
      makeExtra('session-1'),
    );
    return {
      totalAvailable: parsed.total_available as number,
      found: (parsed.tools as Array<{ name: string }>).map((t) => t.name),
      deleteCall: call.content[0].text as string,
    };
  }

  it('adding a role after setup does not bring back a role/tool collision', async () => {
    const server = createMockServer();
    const config: MCPackConfig = {
      roles: { admin: '*', support: ['list_payments'] },
      defaultRole: 'support',
    };
    handle = await mcpack(server, config);

    // A role named like the tool support lists would make support inherit admin's '*'.
    config.roles!.list_payments = ['admin'];

    const seen = await visibleAndCallable(server);
    expect(seen.totalAvailable).toBe(1);
    expect(seen.found).toEqual(['list_payments']);
    expect(seen.deleteCall).toBe('Unknown tool: delete_account');
    expect(handle.getAnalytics().summary.byRole.support.deadTools).toEqual(['list_payments']);
  });

  it('pushing into a list shared by two roles after setup has no effect', async () => {
    const server = createMockServer();
    const shared = ['list_payments'];
    const config: MCPackConfig = { roles: { support: shared, viewer: shared }, defaultRole: 'support' };
    handle = await mcpack(server, config);

    shared.push('delete_account');

    const seen = await visibleAndCallable(server);
    expect(seen.totalAvailable).toBe(1);
    expect(seen.deleteCall).toBe('Unknown tool: delete_account');
  });

  it('reassigning config.roles or config.defaultRole after setup has no effect', async () => {
    const server = createMockServer();
    const config: MCPackConfig = {
      roles: { admin: '*', support: ['list_payments'] },
      defaultRole: 'support',
    };
    handle = await mcpack(server, config);

    config.roles = { support: '*' };
    config.defaultRole = 'admin';

    const seen = await visibleAndCallable(server);
    expect(seen.totalAvailable).toBe(1);
    expect(seen.deleteCall).toBe('Unknown tool: delete_account');
  });
});

describe('mcpack() refuses a roles value that is not an object', () => {
  it.each([null, false, 0, ''])('rejects at setup for roles = %j and leaves handlers untouched', async (value) => {
    const server = createMockServer();
    const originalCall = getHandler(server, 'tools/call');

    await expect(mcpack(server, { roles: value as any })).rejects.toThrow(
      'MCPack: config.roles must be an object of role definitions',
    );
    expect(getHandler(server, 'tools/call')).toBe(originalCall);
  });
});

describe("mcpack() refuses a role value that is not '*' or a list", () => {
  it('rejects at setup for a string role value', async () => {
    const server = createMockServer();
    await expect(
      mcpack(server, { roles: { viewer: 'so', s: '*' } as any, defaultRole: 'viewer' }),
    ).rejects.toThrow(`MCPack: role "viewer" must be '*' or an array of tool and role names, but it is the string "so".`);
  });
});

// ─── tools/list pagination at setup, and role-named tools at call time ───────

describe('mcpack() reads every tools/list page at setup', () => {
  let handle: MCPackHandle | undefined;

  afterEach(() => {
    handle?.destroy();
    handle = undefined;
  });

  type Page = { tools: Tool[]; nextCursor?: string };

  function createPagedServer(listPage: (cursor: string | undefined) => Page | Promise<Page>) {
    const server = new Server(
      { name: 'paged-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    const listSpy = vi.fn(async (request: any) => listPage(request.params?.cursor));
    server.setRequestHandler(ListToolsRequestSchema, listSpy);
    server.setRequestHandler(CallToolRequestSchema, async (request) => ({
      content: [{ type: 'text', text: `original:${request.params.name}` }],
    }));
    return { server, listSpy };
  }

  const tool = (name: string): Tool => ({
    name,
    description: `${name} description`,
    inputSchema: { type: 'object', properties: {} },
  });

  const TWO_PAGES = (cursor: string | undefined): Page =>
    cursor === undefined
      ? { tools: [tool('create_customer')], nextCursor: 'page-2' }
      : { tools: [tool('list_payments'), tool('billing')] };

  it('follows nextCursor so tools on later pages are indexed', async () => {
    const { server, listSpy } = createPagedServer(TWO_PAGES);

    handle = await mcpack(server);

    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(listSpy.mock.calls[1][0].params).toEqual({ cursor: 'page-2' });
    expect(handle.stats().tools).toBe(3);
  });

  it('checks role/tool name overlap against tools on later pages', async () => {
    const { server } = createPagedServer(TWO_PAGES);

    await expect(
      mcpack(server, { roles: { admin: '*', billing: ['admin'], support: ['billing'] }, defaultRole: 'support' }),
    ).rejects.toThrow('MCPack: "billing" is used as both a role name and a tool name.');
  });

  it('stops when a server ignoring the cursor repeats it, without duplicating tools', async () => {
    const { server, listSpy } = createPagedServer(() => ({ tools: MOCK_TOOLS, nextCursor: 'again' }));

    handle = await mcpack(server);

    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(handle.stats().tools).toBe(MOCK_TOOLS.length);
  });

  it('stops after 1000 pages for a server that never stops paginating', async () => {
    let n = 0;
    const { server, listSpy } = createPagedServer(() => {
      n += 1;
      return { tools: [tool(`tool_${n}`)], nextCursor: `cursor-${n}` };
    });

    handle = await mcpack(server);

    expect(listSpy).toHaveBeenCalledTimes(1000);
    expect(handle.stats().tools).toBe(1000);
  });

  const FAILS_ON_PAGE_2 = (cursor: string | undefined): Page => {
    if (cursor === undefined) return { tools: [tool('create_customer')], nextCursor: 'page-2' };
    throw new Error('page 2 unavailable');
  };

  it('N1: a failing later page rejects with a page-specific error, not "no tools found"', async () => {
    const { server } = createPagedServer(FAILS_ON_PAGE_2);
    const originalCall = getHandler(server, 'tools/call');

    await expect(mcpack(server)).rejects.toThrow('MCPack: tools/list page 2 failed: page 2 unavailable');
    expect(getHandler(server, 'tools/call')).toBe(originalCall);
  });

  it('N1: the error names the failing page and keeps the original error as its cause', async () => {
    const original = new Error('cursor expired');
    const { server } = createPagedServer((cursor) => {
      if (cursor === undefined) return { tools: [tool('a')], nextCursor: 'p2' };
      if (cursor === 'p2') return { tools: [tool('b')], nextCursor: 'p3' };
      throw original;
    });

    const err = await mcpack(server).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toBe('MCPack: tools/list page 3 failed: cursor expired');
    expect(err?.cause).toBe(original);
  });

  it('N1: a later page that returns something unreadable also counts as failed', async () => {
    const { server } = createPagedServer((cursor) =>
      cursor === undefined
        ? { tools: [tool('a')], nextCursor: 'p2' }
        : ({ tools: 42 } as unknown as Page),
    );

    await expect(mcpack(server)).rejects.toThrow(/^MCPack: tools\/list page 2 failed: /);
  });

  it('N2: config.tools does not replace the server list when a later page fails', async () => {
    const { server } = createPagedServer(FAILS_ON_PAGE_2);

    await expect(mcpack(server, { tools: MOCK_TOOLS } as MCPackConfig)).rejects.toThrow(
      'MCPack: tools/list page 2 failed: page 2 unavailable',
    );
  });

  it('config.tools is still used when page 1 fails', async () => {
    const { server } = createPagedServer(() => {
      throw new Error('list unavailable');
    });

    handle = await mcpack(server, { tools: MOCK_TOOLS } as MCPackConfig);
    expect(handle.stats().tools).toBe(MOCK_TOOLS.length);
  });

  it('without config.tools, a failing page 1 still reports that no tools were found', async () => {
    const { server } = createPagedServer(() => {
      throw new Error('list unavailable');
    });

    await expect(mcpack(server)).rejects.toThrow('MCPack: no tools found on server');
  });

  it('config.tools is still used when the server lists no tools on any page', async () => {
    const { server, listSpy } = createPagedServer((cursor) =>
      cursor === undefined ? { tools: [], nextCursor: 'p2' } : { tools: [] },
    );

    handle = await mcpack(server, { tools: MOCK_TOOLS } as MCPackConfig);
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(handle.stats().tools).toBe(MOCK_TOOLS.length);
  });
});

describe('mcpack() denies a tool named like a role at call time', () => {
  let handle: MCPackHandle | undefined;

  afterEach(() => {
    handle?.destroy();
    handle = undefined;
  });

  it('a tool the server serves but did not list at setup is denied if a role has its name', async () => {
    // The mock server forwards any name, including "billing", which it never listed.
    const server = createMockServer();
    handle = await mcpack(server, {
      roles: { admin: '*', billing: ['list_payments'] },
      defaultRole: 'admin',
    });

    const callHandler = getHandler(server, 'tools/call');
    const denied = await callHandler(
      { method: 'tools/call', params: { name: 'billing', arguments: {} } },
      makeExtra('session-1'),
    );
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toBe('Unknown tool: billing');
    expect(handle.getAnalytics().denials.map((d) => d.tool)).toEqual(['billing']);

    const allowed = await callHandler(
      { method: 'tools/call', params: { name: 'delete_account', arguments: {} } },
      makeExtra('session-1'),
    );
    expect(allowed.content[0].text).toBe('original:delete_account');
  });
});

describe('mcpack() warns about near role/tool name matches', () => {
  it('warns at setup and still wraps the server', async () => {
    const server = createMockServer();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const handle = await mcpack(server, {
      roles: { DELETE_ACCOUNT: ['list_payments'] },
      defaultRole: 'DELETE_ACCOUNT',
    });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('role "DELETE_ACCOUNT" and tool "delete_account" differ only in letter case'),
    );
    handle.destroy();
    warnSpy.mockRestore();
  });
});

describe('mcpack() keeps a role meaning a role when a same-named tool appears after setup', () => {
  it("{ ops: '*', viewer: ['read', 'ops'] }: a later tool named ops is never callable; viewer keeps ops's '*'", async () => {
    // The mock server forwards any name, so it "serves" ops without listing it at setup.
    const server = createMockServer();
    const handle = await mcpack(server, {
      roles: { ops: '*', viewer: ['read', 'ops'] },
      defaultRole: 'viewer',
    });
    const callHandler = getHandler(server, 'tools/call');

    const opsCall = await callHandler(
      { method: 'tools/call', params: { name: 'ops', arguments: {} } },
      makeExtra('session-1'),
    );
    expect(opsCall.content[0].text).toBe('Unknown tool: ops');

    const viaRole = await callHandler(
      { method: 'tools/call', params: { name: 'delete_account', arguments: {} } },
      makeExtra('session-1'),
    );
    expect(viaRole.content[0].text).toBe('original:delete_account');

    const search = await callHandler(
      { method: 'tools/call', params: { name: 'search_tools', arguments: { query: 'customer payments account' } } },
      makeExtra('session-1'),
    );
    expect(JSON.parse(search.content[0].text).total_available).toBe(MOCK_TOOLS.length);
    handle.destroy();
  });
});
