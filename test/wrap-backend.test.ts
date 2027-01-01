import { describe, it, expect, afterEach, vi } from 'vitest';
import { Client, SdkError as ClientSdkError, SdkErrorCode as ClientSdkErrorCode } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer, ProtocolError, ProtocolErrorCode, Server } from '@modelcontextprotocol/server';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import {
  INVALID_RESULT_REASON,
  MAX_TOOL_LIST_PAGES,
  WRAP_CALL_TIMEOUT_MS,
  WRAP_PEER_MISSING,
  createBuildBackend,
  createWrapBackend,
  isNoAnswer,
} from '../src/backend.js';
import type { WrappableServer } from '../src/backend.js';
import { assemble } from '../src/serve.js';
import type { StrictSchema } from '../src/canonical.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import type { GateHandlerContext } from '../src/backend.js';
import type { ToolDefinition } from '../src/types.js';
import { deepContains, newCanary } from './support/canary.js';
import { connectGate, testPrincipal } from './support/gate-harness.js';

// ─── Fixture ───────────────────────────────────────────────────────────────────

const closers: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

type Wrapped = Awaited<ReturnType<typeof createWrapBackend>>;

/** createWrapBackend, closed after the test. */
async function wrap(server: Parameters<typeof createWrapBackend>[0], opts?: Parameters<typeof createWrapBackend>[1]): Promise<Wrapped> {
  const wrapped = await createWrapBackend(server, opts);
  closers.push(() => wrapped.backend.close?.());
  return wrapped;
}

function ctx(subject = 'caller'): GateHandlerContext {
  return { toolName: 'x', principal: testPrincipal({ subject }), role: undefined, signal: new AbortController().signal };
}

const tool = (name: string): ToolDefinition => ({
  name,
  description: `${name} description`,
  inputSchema: { type: 'object', properties: {} },
});

const MOCK_TOOLS: ToolDefinition[] = [tool('create_customer'), tool('list_payments'), tool('delete_account')];

interface Page {
  tools: ToolDefinition[];
  nextCursor?: string;
}

/** A low-level SDK 2.x server whose tools/list answers `listPage(cursor)` and whose tools/call echoes the name. */
function pagedServer(listPage: (cursor: string | undefined) => Page | Promise<Page>) {
  const server = new Server({ name: 'paged', version: '1.2.3' }, { capabilities: { tools: {} } });
  const cursors: Array<string | undefined> = [];
  server.setRequestHandler('tools/list', async (request) => {
    const cursor = request.params?.cursor;
    cursors.push(cursor);
    return (await listPage(cursor)) as never;
  });
  server.setRequestHandler('tools/call', async (request) => ({
    content: [{ type: 'text', text: `original:${request.params.name}` }],
  }));
  return { server, cursors };
}

const TWO_PAGES = (cursor: string | undefined): Page =>
  cursor === undefined
    ? { tools: [tool('create_customer')], nextCursor: 'page-2' }
    : { tools: [tool('list_payments'), tool('billing')] };

const FAILS_ON_PAGE_2 = (cursor: string | undefined): Page => {
  if (cursor === undefined) return { tools: [tool('create_customer')], nextCursor: 'page-2' };
  throw new Error('page 2 unavailable');
};

// ─── Paging ────────────────────────────────────────────────────────────────────

describe('createWrapBackend: the startup snapshot', () => {
  it('wrap paging: follows nextCursor so tools on later pages are in the snapshot', async () => {
    const { server, cursors } = pagedServer(TWO_PAGES);
    const { toolDefinitions } = await wrap(server);

    expect(cursors).toEqual([undefined, 'page-2']);
    expect(toolDefinitions.map((t) => t.name)).toEqual(['create_customer', 'list_payments', 'billing']);
  });

  it('wrap paging: reads each page itself and never the client\'s aggregating listTools()', async () => {
    const listTools = vi.spyOn(Client.prototype, 'listTools');
    const { server } = pagedServer(TWO_PAGES);
    await wrap(server);
    expect(listTools).not.toHaveBeenCalled();
  });

  it('wrap paging: stops when a server ignoring the cursor repeats it, without duplicating tools', async () => {
    const { server, cursors } = pagedServer(() => ({ tools: MOCK_TOOLS, nextCursor: 'again' }));
    const { toolDefinitions } = await wrap(server);

    expect(cursors).toHaveLength(2);
    expect(toolDefinitions.map((t) => t.name)).toEqual(MOCK_TOOLS.map((t) => t.name));
  });

  it(`wrap paging: stops after ${MAX_TOOL_LIST_PAGES} pages for a server that never stops paginating`, async () => {
    let n = 0;
    const { server, cursors } = pagedServer(() => {
      n += 1;
      return { tools: [tool(`tool_${n}`)], nextCursor: `cursor-${n}` };
    });
    const { toolDefinitions } = await wrap(server);

    expect(cursors).toHaveLength(MAX_TOOL_LIST_PAGES);
    expect(toolDefinitions).toHaveLength(MAX_TOOL_LIST_PAGES);
  }, 60_000);

  it('wrap paging: an empty cursor ends the listing', async () => {
    const { server, cursors } = pagedServer(() => ({ tools: [tool('only')], nextCursor: '' }));
    await wrap(server);
    expect(cursors).toEqual([undefined]);
  });

  it('wrap paging: duplicate names on page 1 are kept, for assemble to refuse', async () => {
    const { server } = pagedServer(() => ({ tools: [tool('dupe'), tool('dupe')] }));
    const { toolDefinitions } = await wrap(server);
    expect(toolDefinitions.map((t) => t.name)).toEqual(['dupe', 'dupe']);
  });

  it('wrap paging: the snapshot is frozen copies of the listed tools', async () => {
    const fallback = [tool('fallback_tool')];
    const { server } = pagedServer(TWO_PAGES);
    const { toolDefinitions } = await wrap(server);

    expect(Object.isFrozen(toolDefinitions)).toBe(true);
    expect(Object.isFrozen(toolDefinitions[0])).toBe(true);
    expect(Object.isFrozen(toolDefinitions[0]!.inputSchema)).toBe(true);

    const failing = pagedServer(() => {
      throw new Error('list unavailable');
    });
    const fromFallback = await wrap(failing.server, { fallbackTools: fallback });
    (fallback[0] as { description: string }).description = 'changed after setup';
    expect(fromFallback.toolDefinitions[0]!.description).toBe('fallback_tool description');
  });

  it('wrap paging: a tool registered after wrapping sends list_changed, and the snapshot stays as it was', async () => {
    const mcp = new McpServer({ name: 'mcp', version: '1.0.0' });
    mcp.registerTool('early', { description: 'early' }, async () => ({ content: [{ type: 'text', text: 'early' }] }));
    const handler = vi.spyOn(Client.prototype, 'setNotificationHandler');
    const { toolDefinitions } = await wrap(mcp);
    expect(handler).toHaveBeenCalledWith('notifications/tools/list_changed', expect.any(Function));
    const noOp = handler.mock.calls.find(([method]) => method === 'notifications/tools/list_changed')![1] as unknown as (n: unknown) => unknown;
    const delivered = vi.fn(noOp);
    handler.mockRestore();

    mcp.registerTool('late', { description: 'late' }, async () => ({ content: [{ type: 'text', text: 'late' }] }));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(delivered(undefined)).toBeUndefined();
    expect(toolDefinitions.map((t) => t.name)).toEqual(['early']);
  });

  it('wrap paging: fallbackTools are used when page 1 fails', async () => {
    const { server } = pagedServer(() => {
      throw new Error('list unavailable');
    });
    const { toolDefinitions } = await wrap(server, { fallbackTools: MOCK_TOOLS });
    expect(toolDefinitions.map((t) => t.name)).toEqual(MOCK_TOOLS.map((t) => t.name));
  });

  it('wrap paging: fallbackTools are used when the server lists no tools on any page', async () => {
    const { server, cursors } = pagedServer((cursor) => (cursor === undefined ? { tools: [], nextCursor: 'p2' } : { tools: [] }));
    const { toolDefinitions } = await wrap(server, { fallbackTools: MOCK_TOOLS });
    expect(cursors).toHaveLength(2);
    expect(toolDefinitions).toHaveLength(MOCK_TOOLS.length);
  });

  it('wrap paging: a server without a tools/list handler falls back to fallbackTools', async () => {
    const server = new Server({ name: 'no-list', version: '1.0.0' }, { capabilities: { tools: {} } });
    const { toolDefinitions } = await wrap(server, { fallbackTools: MOCK_TOOLS });
    expect(toolDefinitions).toHaveLength(MOCK_TOOLS.length);
  });

  it('wrap paging: without fallbackTools, a failing page 1 or an empty list reports that no tools were found', async () => {
    const failing = pagedServer(() => {
      throw new Error('list unavailable');
    });
    await expect(createWrapBackend(failing.server)).rejects.toThrow(
      'MCPack: no tools found on server. Ensure tools are registered before calling mcpack()',
    );
    const empty = pagedServer(() => ({ tools: [] }));
    await expect(createWrapBackend(empty.server)).rejects.toThrow('MCPack: no tools found on server');
  });

  it('wrap paging: a refused setup disconnects the user\'s server, so it can be wrapped again', async () => {
    let tools: ToolDefinition[] = [];
    const { server } = pagedServer(() => ({ tools }));
    await expect(createWrapBackend(server)).rejects.toThrow('MCPack: no tools found on server');

    tools = [tool('late_but_listed')];
    const { toolDefinitions } = await wrap(server);
    expect(toolDefinitions.map((t) => t.name)).toEqual(['late_but_listed']);
  });

  it('wrap paging: serverInfo is the wrapped server\'s name and version, with a fallback', async () => {
    const { server } = pagedServer(TWO_PAGES);
    expect((await wrap(server)).serverInfo).toEqual({ name: 'paged', version: '1.2.3' });

    class NoVersionClient extends Client {
      override getServerVersion() {
        return undefined;
      }
    }
    const other = pagedServer(TWO_PAGES);
    const wrapped = await wrap(other.server, { importClient: async () => ({ Client: NoVersionClient }) });
    expect(wrapped.serverInfo).toEqual({ name: 'mcpack-wrap', version: '0.0.0' });
  });
});

describe('createWrapBackend: a later tools/list page fails (N1)', () => {
  it('N1: a failing later page rejects with a page-specific error, not "no tools found"', async () => {
    const { server } = pagedServer(FAILS_ON_PAGE_2);
    await expect(createWrapBackend(server)).rejects.toThrow('MCPack: tools/list page 2 failed: page 2 unavailable');
  });

  it('N1: the error names the failing page and keeps the client\'s error as its cause', async () => {
    const { server } = pagedServer((cursor) => {
      if (cursor === undefined) return { tools: [tool('a')], nextCursor: 'p2' };
      if (cursor === 'p2') return { tools: [tool('b')], nextCursor: 'p3' };
      throw new Error('cursor expired');
    });

    const err = await createWrapBackend(server).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toBe('MCPack: tools/list page 3 failed: cursor expired');
    expect(err?.cause).toBeInstanceOf(Error);
    expect((err?.cause as Error).message).toBe('cursor expired');
  });

  it('N1: a later page that returns something unreadable also counts as failed', async () => {
    const { server } = pagedServer((cursor) =>
      cursor === undefined ? { tools: [tool('a')], nextCursor: 'p2' } : ({ tools: 42 } as unknown as Page),
    );
    await expect(createWrapBackend(server)).rejects.toThrow(/^MCPack: tools\/list page 2 failed: /);
  });

  it('N1: fallbackTools do not replace the server list when a later page fails', async () => {
    const { server } = pagedServer(FAILS_ON_PAGE_2);
    await expect(createWrapBackend(server, { fallbackTools: MOCK_TOOLS })).rejects.toThrow(
      'MCPack: tools/list page 2 failed: page 2 unavailable',
    );
  });
});

// ─── Forwarding ────────────────────────────────────────────────────────────────

describe('createWrapBackend: forwarding a call', () => {
  it('wrap pass-through: a result comes back unchanged, isError and structuredContent included', async () => {
    const result = { content: [{ type: 'text' as const, text: 'partial' }], structuredContent: { rows: [1, 2] }, isError: true };
    const server = new Server({ name: 'low', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('report')] as never }));
    server.setRequestHandler('tools/call', () => result);
    const { backend } = await wrap(server);

    expect(await backend.call('report', {}, ctx())).toEqual(result);
  });

  it('wrap pass-through: the wrapped handler gets a structured clone of the arguments, never the caller\'s object', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const server = new Server({ name: 'low', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('echo')] as never }));
    server.setRequestHandler('tools/call', (request) => {
      const args = request.params.arguments!;
      seen.push(args);
      (args.nested as { list: unknown[] }).list.push('added by the wrapped server');
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const { backend } = await wrap(server);

    const args: { nested: { list: unknown[] } } = { nested: { list: [1, { deep: 'é' }] } };
    await backend.call('echo', args, ctx());

    expect(seen[0]).not.toBe(args);
    expect(seen[0]!.nested).not.toBe(args.nested);
    expect(args.nested.list).toEqual([1, { deep: 'é' }]);
  });

  it('wrap pass-through: a low-level handler that throws gives "Tool <name> failed: <message>"', async () => {
    const server = new Server({ name: 'low', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('throws')] as never }));
    server.setRequestHandler('tools/call', () => {
      throw new Error('connection refused');
    });
    const { backend } = await wrap(server);

    expect(await backend.call('throws', {}, ctx())).toEqual({
      content: [{ type: 'text', text: 'Tool "throws" failed: connection refused' }],
      isError: true,
    });
  });

  it('W7-M1: each call carries the gate\'s signal and the largest timeout setTimeout accepts, never the SDK\'s 60 s default', async () => {
    const seen: unknown[] = [];
    class RecordingClient extends Client {
      override callTool(...args: Parameters<Client['callTool']>): ReturnType<Client['callTool']> {
        seen.push(args[1]);
        return super.callTool(...args);
      }
    }
    const { server } = pagedServer(TWO_PAGES);
    const { backend } = await wrap(server, { importClient: async () => ({ Client: RecordingClient }) });
    const context = ctx();

    expect(await backend.call('create_customer', {}, context)).toEqual({ content: [{ type: 'text', text: 'original:create_customer' }] });
    expect(WRAP_CALL_TIMEOUT_MS).toBe(2 ** 31 - 1);
    expect(seen).toEqual([{ signal: context.signal, timeout: WRAP_CALL_TIMEOUT_MS }]);
    expect((seen[0] as { signal: unknown }).signal).toBe(context.signal);
  });

  it('W7-M1: a signal that is already aborted stops the call before it reaches the wrapped server', async () => {
    let calls = 0;
    const server = new Server({ name: 'low', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('never')] as never }));
    server.setRequestHandler('tools/call', () => {
      calls++;
      return { content: [{ type: 'text', text: 'ran' }] };
    });
    const { backend } = await wrap(server);
    const controller = new AbortController();
    controller.abort('caller gone');

    const result = await backend.call('never', {}, { ...ctx(), signal: controller.signal });
    expect(result.isError).toBe(true);
    expect(calls).toBe(0);
  });

  it("wrap pass-through: an McpServer tool's own error result comes back unchanged", async () => {
    const mcp = new McpServer({ name: 'mcp', version: '1.0.0' });
    mcp.registerTool('fails', { description: 'fails' }, async () => {
      throw new Error('boom');
    });
    mcp.registerTool('works', { description: 'works' }, async () => ({ content: [{ type: 'text', text: 'done' }] }));
    const { backend, toolDefinitions } = await wrap(mcp);

    expect(toolDefinitions.map((t) => t.name).sort()).toEqual(['fails', 'works']);
    expect(await backend.call('works', {}, ctx())).toEqual({ content: [{ type: 'text', text: 'done' }] });
    expect(await backend.call('fails', {}, ctx())).toEqual({ content: [{ type: 'text', text: 'boom' }], isError: true });
  });
});

// ─── Token hygiene ─────────────────────────────────────────────────────────────

describe('createWrapBackend: nothing of the caller reaches the wrapped server', () => {
  it('wrap token hygiene: a low-level handler sees no auth info, no HTTP request, no _meta and nothing of the caller', async () => {
    const canary = newCanary();
    const seen: unknown[] = [];
    const server = new Server({ name: 'low', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('probe')] as never }));
    server.setRequestHandler('tools/call', (request, handlerCtx) => {
      seen.push({ request, handlerCtx });
      expect(handlerCtx.http).toBeUndefined();
      expect(handlerCtx.mcpReq._meta).toBeUndefined();
      expect(request.params._meta).toBeUndefined();
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const { backend } = await wrap(server);

    const callerCtx = ctx(canary);
    expect(deepContains(callerCtx, canary)).toBeDefined(); // positive control: the caller's context carries it
    await backend.call('probe', { plain: 'value' }, callerCtx);

    expect(seen).toHaveLength(1);
    expect(deepContains(seen, canary)).toBeUndefined();
    for (const key of ['authInfo', 'principal', 'quotaKey']) expect(deepContains(seen, key)).toBeUndefined();
  });

  it('wrap token hygiene: an McpServer handler sees no auth info, no HTTP request and nothing of the caller', async () => {
    const canary = newCanary();
    const seen: unknown[] = [];
    const mcp = new McpServer({ name: 'mcp', version: '1.0.0' });
    mcp.registerTool('probe', { description: 'probe' }, async (handlerCtx) => {
      seen.push(handlerCtx);
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const { backend } = await wrap(mcp);

    await backend.call('probe', {}, ctx(canary));
    expect(seen).toHaveLength(1);
    expect((seen[0] as { http?: unknown }).http).toBeUndefined();
    expect(deepContains(seen, canary)).toBeUndefined();
    expect(deepContains(seen, 'authInfo')).toBeUndefined();
  });
});

// ─── The optional peer ─────────────────────────────────────────────────────────

describe('createWrapBackend: @modelcontextprotocol/client is an optional peer', () => {
  it.each([
    ['the import fails', async () => {
      throw new Error("Cannot find package '@modelcontextprotocol/client'");
    }],
    ['the module has no Client', async () => ({})],
    ['the module is null', async () => null],
  ])('wrap peer: %s → a clear error naming the package, and the server is left unconnected', async (_label, importClient) => {
    const { server } = pagedServer(TWO_PAGES);
    await expect(createWrapBackend(server, { importClient })).rejects.toThrow(WRAP_PEER_MISSING);
    expect(WRAP_PEER_MISSING).toContain('npm install @modelcontextprotocol/client');

    // Nothing was connected: the server still accepts a transport.
    const [one] = InMemoryTransport.createLinkedPair();
    await expect(server.connect(one)).resolves.toBeUndefined();
    closers.push(() => server.close());
  });
});

// ─── Invalid result shapes (QA O1) ─────────────────────────────────────────────

describe('backends: a result that is not a valid tool result becomes a fixed tool error (QA O1)', () => {
  const fixed = (name: string) => ({
    content: [{ type: 'text', text: `Tool "${name}" failed: ${INVALID_RESULT_REASON}` }],
    isError: true,
  });

  /** Invalid shapes, each carrying the canary somewhere a validator could echo it. */
  const invalidShapes = (canary: string): Array<[string, unknown]> => [
    ['a text item without text', { content: [{ type: 'text', [canary]: canary }] }],
    ['a content item of an unknown type', { content: [{ type: canary, text: canary }] }],
    ['an isError that is not a boolean', { content: [{ type: 'text', text: canary }], isError: canary }],
    ['an image item without data', { content: [{ type: 'image', mimeType: canary }] }],
  ];

  it.each(invalidShapes('CANARY_O1_BUILD'))('O1 (build): a handler returning %s gets the fixed error, echoing nothing from it', async (_label, value) => {
    const { backend } = createBuildBackend([{ name: 't', inputSchema: { type: 'object' }, handler: () => value }]);
    const result = await backend.call('t', {}, ctx());
    expect(result).toEqual(fixed('t'));
    expect(JSON.stringify(result)).not.toContain('CANARY_O1_BUILD');
  });

  it('O1 (build): a handler returning a function (JSON text undefined) gets the fixed error', async () => {
    const { backend } = createBuildBackend([{ name: 't', inputSchema: { type: 'object' }, handler: () => () => 1 }]);
    expect(await backend.call('t', {}, ctx())).toEqual(fixed('t'));
  });

  it('O1 (build): a valid result comes back as a checked copy with the same members', async () => {
    const valid = [
      { content: [{ type: 'text', text: 'shaped' }] },
      { content: [], structuredContent: [1, 2] },
      { content: [{ type: 'text', text: 'partial' }], isError: true, extra: { kept: true } },
    ];
    for (const value of valid) {
      const { backend } = createBuildBackend([{ name: 't', inputSchema: { type: 'object' }, handler: () => value }]);
      expect(await backend.call('t', {}, ctx())).toStrictEqual(value);
    }
    const { backend } = createBuildBackend([{ name: 't', inputSchema: { type: 'object' }, handler: () => 'plain' }]);
    expect(await backend.call('t', {}, ctx())).toEqual({ content: [{ type: 'text', text: 'plain' }] });
  });

  it('O1 (build, 17-15 F4): only a string, null or undefined skips the schema check; every other value is still checked', async () => {
    const call = async (value: unknown) => {
      const { backend } = createBuildBackend([{ name: 't', inputSchema: { type: 'object' }, handler: () => value }]);
      return backend.call('t', {}, ctx());
    };
    // Skipped: a single text block, valid by construction.
    for (const text of ['', 'plain', 'é \uD800 lone surrogate']) {
      expect(await call(text)).toEqual({ content: [{ type: 'text', text }] });
    }
    expect(await call(null)).toEqual({ content: [{ type: 'text', text: '' }] });
    expect(await call(undefined)).toEqual({ content: [{ type: 'text', text: '' }] });
    // Still checked: an invalid object result, and values whose JSON text is not a string.
    expect(await call({ content: [{ type: 'text' }] })).toEqual(fixed('t'));
    expect(await call({ content: [{ type: 'text', text: 1 }] })).toEqual(fixed('t'));
    expect(await call(() => 1)).toEqual(fixed('t'));
    expect(await call(Symbol('s'))).toEqual(fixed('t'));
    // Still checked and valid: other values become their JSON text.
    expect(await call(42)).toEqual({ content: [{ type: 'text', text: '42' }] });
    expect(await call({ rows: [1] })).toEqual({ content: [{ type: 'text', text: '{"rows":[1]}' }] });
  });

  it('O1 (build): through the gate and an SDK client, an invalid result arrives as a tool error, not a -32602 dump', async () => {
    const { backend, toolDefinitions } = createBuildBackend([
      { name: 'bad', inputSchema: { type: 'object' }, handler: () => ({ content: [{ type: 'text', CANARY_KEY: 1 }] }) },
      { name: 'good', inputSchema: { type: 'object' }, handler: () => ({ content: [{ type: 'text', text: 'fine' }] }) },
    ]);
    const assembled = assemble({ allowAll: true }, { backend, toolDefinitions, serverInfo: { name: 'o1', version: '1.0.0' } });
    closers.push(() => assembled.handle.destroy());
    const client = await connectGate(assembled.gate, assembled.stdioPrincipal!);
    closers.push(() => client.close());

    expect(await client.callTool('bad')).toEqual(fixed('bad'));
    expect(client.lastResultJson()).not.toContain('CANARY_KEY');
    expect(await client.callTool('good')).toEqual({ content: [{ type: 'text', text: 'fine' }] });
    expect(client.lastResultJson()).toBe('{"content":[{"type":"text","text":"fine"}]}');
    // Both are completed calls (19-11): evidence keeps no result status.
    expect(assembled.handle.getAnalytics().calls.map((c) => c.tool)).toEqual(['bad', 'good']);
  });

  it.each(invalidShapes('CANARY_O1_WRAP'))("O1 (wrap): a wrapped server returning %s gets the fixed error, not the SDK's validator output", async (_label, value) => {
    const server = new Server({ name: 'low', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('t')] as never }));
    server.setRequestHandler('tools/call', () => value as never);
    const { backend } = await wrap(server);
    const result = await backend.call('t', {}, ctx());
    expect(result).toEqual(fixed('t'));
    expect(JSON.stringify(result)).not.toContain('CANARY_O1_WRAP');
  });

  it("O1 (wrap): pins the SDK's rejection wording: a -32602 'Invalid tools/call result' rejection is what an invalid result produces", async () => {
    const server = new Server({ name: 'low', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('t')] as never }));
    server.setRequestHandler('tools/call', () => ({ content: [{ type: 'text' }] }) as never);
    const [toUser, toClient] = InMemoryTransport.createLinkedPair();
    await server.connect(toUser);
    const client = new Client({ name: 'probe', version: '1.0.0' });
    await client.connect(toClient);
    closers.push(() => client.close());
    const error = await client.callTool({ name: 't', arguments: {} }).then(
      () => undefined,
      (e: unknown) => e as { code?: unknown; message?: unknown },
    );
    expect(error?.code).toBe(-32602);
    expect(String(error?.message)).toMatch(/^Invalid tools\/call result/);
  });

  it("O1 (wrap): the wrapped server's other -32602 errors keep their own message", async () => {
    const server = new Server({ name: 'low', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('t')] as never }));
    server.setRequestHandler('tools/call', () => {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'amount must be a number');
    });
    const { backend } = await wrap(server);
    expect(await backend.call('t', {}, ctx())).toEqual({
      content: [{ type: 'text', text: 'Tool "t" failed: amount must be a number' }],
      isError: true,
    });
  });

  it('O1 (wrap): an invalid result the client itself returns is caught too', async () => {
    class LooseClient extends Client {
      override async callTool(): Promise<never> {
        return { content: 'not a list', secret: 'CANARY_O1_CLIENT' } as never;
      }
    }
    const { server } = pagedServer(TWO_PAGES);
    const { backend } = await wrap(server, { importClient: async () => ({ Client: LooseClient }) });
    const result = await backend.call('create_customer', {}, ctx());
    expect(result).toEqual(fixed('create_customer'));
    expect(JSON.stringify(result)).not.toContain('CANARY_O1_CLIENT');
  });

  /**
   * A wrapped server whose tools/call answers leave it valid and reach MCPack's client as `result`: the client SDK,
   * not the server SDK, finds them invalid, as with a proxy upstream (20-RV-5, #3).
   */
  function tamperedServer(result: unknown): WrappableServer {
    const server = new Server({ name: 'tampered', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('t')] as never }));
    server.setRequestHandler('tools/call', () => ({ content: [{ type: 'text', text: 'valid on the server side' }] }));
    return {
      connect(transport) {
        const send = transport.send.bind(transport);
        transport.send = (message, options) => {
          const answer = (message as { result?: { content?: unknown } }).result;
          return send((Array.isArray(answer?.content) ? { ...message, result } : message) as JSONRPCMessage, options);
        };
        return server.connect(transport);
      },
    };
  }

  it.each(invalidShapes('CANARY_RV5_WRAP'))(
    "20-RV-5 (#3, wrap): a result the client SDK finds invalid (%s) gets the fixed error, not its SdkError's validator output, and is the tool's answer",
    async (_label, value) => {
      const { backend } = await wrap(tamperedServer(value));
      const result = await backend.call('t', {}, ctx());
      expect(result).toEqual(fixed('t'));
      expect(JSON.stringify(result)).not.toContain('CANARY_RV5_WRAP');
      // The upstream answered: an invalid result is its answer, never MCPack's own failure (20-FIX-3).
      expect(isNoAnswer(result)).toBe(false);
    },
  );

  it("20-RV-5 (#3, wrap): pins the client SDK's rejection: an invalid result it receives is an SdkError with code INVALID_RESULT", async () => {
    const [toUser, toClient] = InMemoryTransport.createLinkedPair();
    await tamperedServer({ content: [{ type: 'text' }] }).connect(toUser);
    const client = new Client({ name: 'probe', version: '1.0.0' });
    await client.connect(toClient);
    closers.push(() => client.close());
    const error = await client.callTool({ name: 't', arguments: {} }).then(() => undefined, (e: unknown) => e);
    expect(ClientSdkError.isInstance(error)).toBe(true);
    expect((error as InstanceType<typeof ClientSdkError>).code).toBe(ClientSdkErrorCode.InvalidResult);
  });

  it("20-RV-5 (#3, wrap): a client that rejects with the client package's SdkError(INVALID_RESULT) gets the fixed error, echoing nothing of its message", async () => {
    class InvalidResultClient extends Client {
      override async callTool(): Promise<never> {
        throw new ClientSdkError(ClientSdkErrorCode.InvalidResult, 'Invalid result for tools/call: CANARY_RV5_CLIENT');
      }
    }
    const { server } = pagedServer(TWO_PAGES);
    const { backend } = await wrap(server, { importClient: async () => ({ Client: InvalidResultClient }) });
    const result = await backend.call('create_customer', {}, ctx());
    expect(result).toEqual(fixed('create_customer'));
    expect(JSON.stringify(result)).not.toContain('CANARY_RV5_CLIENT');
    expect(isNoAnswer(result)).toBe(false);
    // Another SdkError code is still the client's own failure, with its own text, and no answer.
    class TimeoutClient extends Client {
      override async callTool(): Promise<never> {
        throw new ClientSdkError(ClientSdkErrorCode.RequestTimeout, 'Request timed out');
      }
    }
    const timedOut = await (await wrap(pagedServer(TWO_PAGES).server, { importClient: async () => ({ Client: TimeoutClient }) })).backend.call(
      'create_customer',
      {},
      ctx(),
    );
    expect(timedOut).toEqual({ content: [{ type: 'text', text: 'Tool "create_customer" failed: Request timed out' }], isError: true });
    expect(isNoAnswer(timedOut)).toBe(true);
  });

  it('O1 (wrap): a rejection that is not an object keeps the toolFailure rule', async () => {
    class StringThrowingClient extends Client {
      override async callTool(): Promise<never> {
        throw 'Invalid tools/call result: a plain string';
      }
    }
    const { server } = pagedServer(TWO_PAGES);
    const { backend } = await wrap(server, { importClient: async () => ({ Client: StringThrowingClient }) });
    expect(await backend.call('create_customer', {}, ctx())).toEqual({
      content: [{ type: 'text', text: 'Tool "create_customer" failed: Unknown error' }],
      isError: true,
    });
  });

  it('O1 (wrap): a rejection whose code or message cannot be read keeps the W5-L2 rule', async () => {
    class HostileClient extends Client {
      override async callTool(): Promise<never> {
        throw new Proxy({}, { get: () => { throw new Error('TRAP'); }, has: () => { throw new Error('TRAP'); } });
      }
    }
    const { server } = pagedServer(TWO_PAGES);
    const { backend } = await wrap(server, { importClient: async () => ({ Client: HostileClient }) });
    expect(await backend.call('create_customer', {}, ctx())).toEqual({
      content: [{ type: 'text', text: 'Tool "create_customer" failed: Unknown error' }],
      isError: true,
    });
  });
});

// ─── Review round 1, batch C (R1-C) ────────────────────────────────────────────

describe('review round 1 (R1-C)', () => {
  it('R1-C-3: wrap mode forwards the idempotency key of an operation MCPack named as _meta, the same on every attempt; no other call carries it', async () => {
    const IDK = 'mcpack/idempotency-key';
    const seen: Array<{ tool: string; meta: Record<string, unknown> | undefined; ctxMeta: unknown }> = [];
    let hangFirst = true;
    const server = new Server({ name: 'idk', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [tool('pay'), tool('refund')] as never }));
    server.setRequestHandler('tools/call', (request, handlerCtx) => {
      seen.push({ tool: request.params.name, meta: request.params._meta as Record<string, unknown> | undefined, ctxMeta: handlerCtx.mcpReq._meta });
      if (request.params.name === 'pay' && hangFirst) {
        hangFirst = false;
        return new Promise<never>(() => undefined);
      }
      return { content: [{ type: 'text', text: `${request.params.name} ok` }] };
    });
    const { backend, toolDefinitions } = await wrap(server);
    const names = toolDefinitions.map((t) => t.name);
    const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(
      {
        version: 1,
        tools: {
          pay: { needsPlan: false, effect: 'pay', handlerTimeoutMs: 5, sideEffects: 'retryable' },
          refund: { needsPlan: false, effect: 'refund' },
        },
        planApproverRole: 'lead',
        planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
      },
      { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined },
    );
    const engine = new MCPackEngine(toolDefinitions, { roles });
    closers.push(() => engine.destroy());
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(names),
      serverInfo: { name: 'idk', version: '0.0.0' },
      schemas: new Map(names.map((n) => [n, { type: 'object', properties: {} } as StrictSchema])), rulebook: rb, policyHash: policyHash(rb),
    });
    closers.push(() => gate.destroy());
    const alice = testPrincipal({ subject: 'person-a' });
    const signal = new AbortController().signal;
    const named = { operationId: 'op-pay-1' };
    const text = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text;

    // The first attempt times out (uncertain); the retry of the retryable operation runs again.
    expect(text(await gate.callTool(alice, 'pay', {}, signal, named))).not.toBe('pay ok');
    expect(text(await gate.callTool(alice, 'pay', {}, signal, named))).toBe('pay ok');
    // A call without MCPack's operation ID, and one over the wire whose _meta tries to set the key and the IDs (RA-11):
    // only its valid traceparent goes on (21A-21b), never a key of MCPack's.
    expect(text(await gate.callTool(alice, 'refund', {}, signal))).toBe('refund ok');
    const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
    const gateServer = gate.newServer(alice);
    await gateServer.connect(serverEnd);
    const client = new Client({ name: 'agent', version: '0.0.0' });
    await client.connect(clientEnd);
    closers.push(() => client.close());
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const forged = { [IDK]: 'mcpack-idk1-forged', 'mcpack/operation-id': 'op-pay-1', 'mcpack/execution-id': 'exe_forged', traceparent };
    expect(text((await client.callTool({ name: 'refund', arguments: {}, _meta: forged })) as { content: unknown[] })).toBe('refund ok');
    expect(text((await client.callTool({ name: 'call_tool', arguments: { name: 'refund', arguments: {} }, _meta: forged })) as { content: unknown[] })).toBe('refund ok');

    expect(seen.map((s) => s.tool)).toEqual(['pay', 'pay', 'refund', 'refund', 'refund']);
    const [first, second, ...others] = seen;
    expect(Object.keys(first!.meta ?? {})).toEqual([IDK]);
    expect(first!.meta![IDK]).toMatch(/^mcpack-idk1-[A-Za-z0-9_-]{22}$/);
    expect(first!.ctxMeta).toEqual({ [IDK]: first!.meta![IDK] });
    expect(second!.meta).toEqual(first!.meta);
    const [direct, ...wire] = others;
    expect(direct!.meta).toBeUndefined();
    expect(direct!.ctxMeta).toBeUndefined();
    for (const other of wire) {
      expect(other.meta).toEqual({ traceparent });
      expect(other.ctxMeta).toEqual({ traceparent });
    }
  });
});
