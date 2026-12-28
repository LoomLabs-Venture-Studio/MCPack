import { describe, it, expect, afterEach, vi } from 'vitest';
import v8 from 'node:v8';
import vm from 'node:vm';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { createMCPackServer } from '../src/build.js';
import { mcpack } from '../src/wrap.js';
import { AnalyticsStore } from '../src/analytics-store.js';
import type { MCPackServerConfig, MCPackHandle, ToolCallResult } from '../src/types.js';

// Limits on caller-supplied text, and the unknown-config-key warning (1.1.2).

const TOOL = {
  name: 'get_deals',
  description: 'List deals',
  inputSchema: { type: 'object' as const, properties: {} },
};
const TOO_LONG = 'search_tools: "query" must be at most 1024 characters';

const handles: MCPackHandle[] = [];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.destroy();
  vi.restoreAllMocks();
});

function callTool(server: Server, name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  const handler = (server as any)._requestHandlers.get('tools/call');
  return handler(
    { method: 'tools/call', params: { name, arguments: args } },
    { signal: new AbortController().signal, requestId: 1 },
  );
}

const vectors = async (texts: string[]) => texts.map(() => [1, 0]);

function build(extra: Record<string, unknown> = {}) {
  const made = createMCPackServer({
    name: 's',
    version: '1',
    tools: [{ ...TOOL, handler: async () => 'ok' }],
    ...extra,
  } as MCPackServerConfig);
  handles.push(made.handle);
  return made;
}

async function wrap(config: Record<string, unknown> = {}) {
  const server = new Server({ name: 'u', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [TOOL] }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }));
  const handle = await mcpack(server, config as never);
  handles.push(handle);
  return { server, handle };
}

describe.each([
  ['build', 'keyword', async (config: Record<string, unknown>) => build(config)],
  ['wrap', 'keyword', wrap],
  ['build', 'semantic', async (config: Record<string, unknown>) => build(config)],
  ['wrap', 'semantic', wrap],
])('search_tools query limit (%s mode, %s search)', (_mode, search, make) => {
  async function setup() {
    const provider = vi.fn(vectors);
    const made = await make(search === 'semantic' ? { embeddings: { provider } } : {});
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the semantic index finish
    provider.mockClear();
    return { ...made, provider };
  }

  it('answers a query of 1,024 characters', async () => {
    const { server, provider } = await setup();
    const result = await callTool(server, 'search_tools', { query: 'deals'.padEnd(1024, ' ') });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text).showing).toBe(search === 'keyword' ? 1 : 0);
    expect(provider).toHaveBeenCalledTimes(search === 'semantic' ? 1 : 0);
  });

  it('refuses 1,025 characters before doing anything with the text', async () => {
    const { server, handle, provider } = await setup();
    const lower = vi.spyOn(String.prototype, 'toLowerCase');
    const query = 'q'.repeat(1025);
    const result = await callTool(server, 'search_tools', { query });
    expect(result).toEqual({ content: [{ type: 'text', text: TOO_LONG }], isError: true });
    expect(lower.mock.contexts).not.toContain(query);
    expect(provider).not.toHaveBeenCalled();
    expect(handle.stats().sessions).toBe(0);
    expect(handle.getAnalytics().searches).toEqual([]);
  });
});

describe('analytics field limits', () => {
  const stored = (event: 'call' | 'denial' | 'search' | 'miss', value: string): string => {
    const store = new AnalyticsStore();
    store.record(
      event === 'call' || event === 'denial'
        ? { type: event, tool: value, role: 'r', ts: 1 }
        : event === 'search'
          ? { type: event, query: value, role: 'r', tools: ['a'], ts: 1 }
          : { type: event, query: value, role: 'r', ts: 1 },
    );
    const snapshot = store.snapshot(undefined, []);
    return (
      snapshot.calls[0]?.tool ??
      snapshot.denials[0]?.tool ??
      snapshot.searches[0]?.query ??
      snapshot.misses[0]!.query
    );
  };

  it.each([
    ['call', 256],
    ['denial', 256],
    ['search', 1024],
    ['miss', 1024],
  ] as const)('keeps at most the limit of a %s event', (type, max) => {
    expect(stored(type, 'x'.repeat(max))).toBe('x'.repeat(max));
    expect(stored(type, 'x'.repeat(max + 1))).toBe('x'.repeat(max));
    // A pair across the cut is dropped whole; a pair ending at it stays.
    expect(stored(type, 'x'.repeat(max - 1) + '\u{1f600}')).toBe('x'.repeat(max - 1));
    expect(stored(type, 'x'.repeat(max - 2) + '\u{1f600}y')).toBe('x'.repeat(max - 2) + '\u{1f600}');
    // A lone surrogate is not a pair: it is kept as sent.
    expect(stored(type, 'x'.repeat(max - 1) + '\ud800y')).toBe('x'.repeat(max - 1) + '\ud800');
  });

  it('does not keep the long original in memory', () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const heap = () => {
      gc();
      gc();
      return process.memoryUsage().heapUsed / 1048576;
    };
    const store = new AnalyticsStore();
    const before = heap();
    for (let i = 0; i < 100; i++) {
      store.record({ type: 'denial', tool: String(i).padEnd(1_000_000, 'x'), role: 'r', ts: 1 });
    }
    // Kept whole, or as views of the originals, these would hold about 95 MB.
    expect(heap() - before).toBeLessThan(30);
    expect(store.snapshot(undefined, []).denials).toHaveLength(100);
  });
});

describe('unknown configuration keys', () => {
  const open = ' config.roles is not set, so every caller sees every tool.';
  const one = 'MCPack: config has the unknown key "role", which MCPack ignores.';

  describe.each([
    ['build', async (config: Record<string, unknown>) => build(config)],
    ['wrap', wrap],
  ])('%s mode', (_mode, make) => {
    it('warns once, names the key, and says so when roles is absent', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await make({ role: { a: '*' }, defaultRole: 'a' });
      expect(warn.mock.calls).toEqual([[one + open]]);
    });

    it('does not claim every tool is visible when roles is set', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await make({ role: 1, roles: { a: '*' }, defaultRole: 'a' });
      expect(warn.mock.calls).toEqual([[one]]);
    });

    it('names several keys in one warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await make({ Roles: {}, resolveRole: () => 'a' });
      expect(warn.mock.calls).toEqual([
        ['MCPack: config has the unknown keys "Roles", "resolveRole", which MCPack ignores.' + open],
      ]);
    });

    it('is silent for every known key', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await make({
        roles: { a: '*' },
        defaultRole: 'a',
        index: { maxResults: 3 },
        session: { ttl: 1000 },
        embeddings: { provider: vectors },
      });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('wrap mode knows its tools fallback', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await wrap({ tools: [TOOL] });
    expect(warn).not.toHaveBeenCalled();
  });
});
