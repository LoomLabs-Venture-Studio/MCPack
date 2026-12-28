import { describe, it, expect, afterEach, vi } from 'vitest';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { MCPackEngine, SEARCH_ARGS_ERROR } from '../src/core.js';
import type {
  SearchToolResponse,
  ToolCallResult,
  MCPackConfig,
  SearchContext,
  EmbeddingProvider,
} from '../src/types.js';

function makeTool(
  name: string,
  description: string,
  properties?: Record<string, object>,
): Tool {
  return {
    name,
    description,
    inputSchema: {
      type: 'object' as const,
      properties: properties ?? { id: { type: 'string' } },
    },
  };
}

const testTools: Tool[] = [
  makeTool('create_customer', 'Create a new customer record', { name: { type: 'string' }, email: { type: 'string' } }),
  makeTool('list_payments', 'List all payment transactions', { customer_id: { type: 'string' }, limit: { type: 'number' } }),
  makeTool('refund_charge', 'Refund a specific charge', { charge_id: { type: 'string' }, amount: { type: 'number' } }),
  makeTool('get_balance', 'Get account balance information', { account_id: { type: 'string' } }),
  makeTool('create_subscription', 'Create a recurring subscription for a customer', { customer_id: { type: 'string' }, plan_id: { type: 'string' } }),
];

// ─── v2 search path: searchTools(args, ctx) ─────────────────────────────────

const OWNER_A = 'tenant-1/client-a';
const OWNER_B = 'tenant-1/client-b';
const CTX_A: SearchContext = { role: undefined, owner: OWNER_A };
const CTX_B: SearchContext = { role: undefined, owner: OWNER_B };
const HANDLE_SHAPE = /^ses_[A-Za-z0-9_-]{32}$/;

/** The no-vectors path answers synchronously; fail loudly if it doesn't. */
function sync(result: ToolCallResult | Promise<ToolCallResult>): ToolCallResult {
  if (result instanceof Promise) throw new Error('expected a synchronous search_tools result');
  return result;
}

/** A successful v2 response, parsed. */
function parseV2(result: ToolCallResult | Promise<ToolCallResult>): SearchToolResponse {
  const done = sync(result);
  expect(done.isError).toBeUndefined();
  return JSON.parse(done.content[0]!.text) as SearchToolResponse;
}

/** The raw JSON text of a successful v2 response. */
function textOf(result: ToolCallResult | Promise<ToolCallResult>): string {
  const done = sync(result);
  expect(done.isError).toBeUndefined();
  return done.content[0]!.text;
}

const ARGS_ERROR_RESULT: ToolCallResult = { content: [{ type: 'text', text: SEARCH_ARGS_ERROR }], isError: true };

const VIEWER_ROLES: MCPackConfig = {
  roles: {
    viewer: ['get_balance', 'list_payments'],
    admin: '*',
  },
};
const VIEWER_A: SearchContext = { role: 'viewer', owner: OWNER_A };

describe('MCPackEngine v2 search path (ported v1.1 cases)', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  it('constructor builds index from tool definitions and starts with no session handles', () => {
    engine = new MCPackEngine(testTools, {});
    const stats = engine.stats();
    expect(stats.tools).toBe(5);
    expect(stats.sessions).toBe(0);
  });

  it('searchToolDefinition is the v2 search_tools definition: query or tools, detail, session_handle, nothing else', () => {
    engine = new MCPackEngine(testTools, { index: { maxResults: 3 } });
    const def = engine.searchToolDefinition;
    expect(def.name).toBe('search_tools');
    expect(def.description).toBe(
      'Search available tools by capability. Returns matching tool schemas ranked by relevance. Call this to discover what tools are available before attempting any operation. Pass query, or tools to re-fetch full schemas.',
    );
    const schema = def.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: unknown;
      additionalProperties?: unknown;
    };
    expect(schema.type).toBe('object');
    expect(schema.properties).toHaveProperty('query');
    expect(schema.properties).toHaveProperty('limit');
    expect(Object.keys(schema.properties)).toEqual(['query', 'limit', 'detail', 'session_handle', 'tools']);
    expect(schema.properties.query).toMatchObject({ type: 'string', minLength: 1, maxLength: 1024 });
    expect(schema.properties.detail).toMatchObject({ type: 'string', enum: ['names', 'descriptions', 'full'] });
    expect(schema.properties.session_handle).toMatchObject({ type: 'string' });
    expect(schema.properties.tools).toMatchObject({ type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 });
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toBeUndefined();
  });

  it('searchToolDefinition is frozen all the way down', () => {
    engine = new MCPackEngine(testTools, {});
    const def = engine.searchToolDefinition;
    const schema = def.inputSchema as unknown as { properties: Record<string, { enum?: string[] }> };
    expect(Object.isFrozen(def)).toBe(true);
    expect(Object.isFrozen(def.inputSchema)).toBe(true);
    expect(Object.isFrozen(schema.properties)).toBe(true);
    expect(Object.isFrozen(schema.properties.detail)).toBe(true);
    expect(Object.isFrozen(schema.properties.detail!.enum)).toBe(true);
  });

  it('searchTools() with valid query returns SearchToolResponse with ranked results', () => {
    engine = new MCPackEngine(testTools, {});
    const result = sync(engine.searchTools({ query: 'customer' }, CTX_A));
    expect(result.isError).toBeUndefined();
    const response = parseV2(result);
    expect(response.tools.length).toBeGreaterThan(0);
    expect(response.total_available).toBe(5);
    expect(response.showing).toBeGreaterThan(0);
    // v2: no handle was asked for, so the response names none (v1.1: session_id was always set).
    expect(response.session_handle).toBeUndefined();
    expect('session_id' in response).toBe(false);
    const names = response.tools.map(t => t.name);
    expect(names).toContain('create_customer');
  });

  it('with a session handle, marks new tools as loaded:false with schema, then loaded:true with no schema on second call', () => {
    engine = new MCPackEngine(testTools, {});

    // First call - tools should be loaded:false with schema
    const first = parseV2(engine.searchTools({ query: 'customer', session_handle: 'new' }, CTX_A));
    const handle = first.session_handle!;
    const customerResult = first.tools.find(t => t.name === 'create_customer');
    expect(customerResult).toBeDefined();
    expect(customerResult!.loaded).toBe(false);
    expect(customerResult!.schema).toBeDefined();

    // Second call - same tools should be loaded:true without schema
    const second = parseV2(engine.searchTools({ query: 'customer', session_handle: handle }, CTX_A));
    const customerAgain = second.tools.find(t => t.name === 'create_customer');
    expect(customerAgain).toBeDefined();
    expect(customerAgain!.loaded).toBe(true);
    expect(customerAgain!.schema).toBeUndefined();
  });

  it('searchTools() with missing query returns the fixed arguments error', () => {
    engine = new MCPackEngine(testTools, {});
    const result = sync(engine.searchTools({}, CTX_A));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(SEARCH_ARGS_ERROR);
  });

  it('searchTools() with non-string query returns the fixed arguments error', () => {
    engine = new MCPackEngine(testTools, {});
    const result = sync(engine.searchTools({ query: 123 }, CTX_A));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(SEARCH_ARGS_ERROR);
  });

  it('searchTools() with limit param caps at config.index.maxResults', () => {
    engine = new MCPackEngine(testTools, { index: { maxResults: 2 } });
    const result = parseV2(engine.searchTools({ query: 'customer', limit: 10 }, CTX_A));
    expect(result.showing).toBeLessThanOrEqual(2);
  });

  it('searchTools() with roles configured filters results to the tools of ctx.role', () => {
    engine = new MCPackEngine(testTools, { roles: { viewer: ['get_balance', 'list_payments'] } });
    const result = parseV2(engine.searchTools({ query: 'customer payment balance', limit: 10 }, VIEWER_A));
    const names = result.tools.map(t => t.name);
    // Only allowed tools should appear
    expect(names.every(n => ['get_balance', 'list_payments'].includes(n))).toBe(true);
    expect(result.total_available).toBe(2);
  });

  it('searchTools() with no roles config returns all matching tools', () => {
    engine = new MCPackEngine(testTools, {});
    const result = parseV2(engine.searchTools({ query: 'customer payment balance', limit: 10 }, CTX_A));
    expect(result.total_available).toBe(5);
  });

  it('destroy() clears the session handles', () => {
    engine = new MCPackEngine(testTools, {});
    // Create a session handle
    engine.searchTools({ query: 'customer', session_handle: 'new' }, CTX_A);
    expect(engine.stats().sessions).toBe(1);
    engine.destroy();
    expect(engine.stats().sessions).toBe(0);
  });

  it('stats() returns { sessions: number, tools: number }, counting live session handles', () => {
    engine = new MCPackEngine(testTools, {});
    const stats = engine.stats();
    expect(stats).toEqual({ sessions: 0, tools: 5 });
    // Create session handles
    engine.searchTools({ query: 'customer', session_handle: 'new' }, CTX_A);
    engine.searchTools({ query: 'payment', session_handle: 'new' }, CTX_B);
    expect(engine.stats().sessions).toBe(2);
    expect(engine.stats().tools).toBe(5);
  });

  it('stats().sessions counts live session handles, implicit ones included, and nothing else', () => {
    engine = new MCPackEngine(testTools, {});
    engine.searchTools({ query: 'customer', session_handle: 'new' }, CTX_A);
    engine.searchTools({ query: 'customer' }, CTX_B); // no handle: no state
    engine.mintSessionHandle(OWNER_B, { pinned: true });
    expect(engine.stats().sessions).toBe(2);
    engine.destroy();
    expect(engine.stats().sessions).toBe(0);
  });
});

describe('MCPackEngine v2 search_tools limit is clamped to [1, maxResults]', () => {
  const manyTools: Tool[] = Array.from({ length: 20 }, (_, i) =>
    makeTool(`invoice_tool_${i}`, 'Invoice tool'),
  );

  function showing(limit: unknown, config: MCPackConfig = {}): number {
    const engine = new MCPackEngine(manyTools, config);
    try {
      const args = limit === undefined ? { query: 'invoice' } : { query: 'invoice', limit };
      return parseV2(engine.searchTools(args, CTX_A)).showing;
    } finally {
      engine.destroy();
    }
  }

  // v1.1 treated NaN and '7' as "not given"; v2 refuses both (IH-8 below).
  it.each([
    ['-1', -1, 1],
    ['-5', -5, 1],
    ['-Infinity', -Infinity, 1],
    ['0', 0, 1],
    ['0.5', 0.5, 1],
    ['2.7', 2.7, 2],
    ['3', 3, 3],
    ['1000', 1000, 10],
    ['Infinity', Infinity, 10],
    ['not given', undefined, 5],
  ])('limit %s is clamped', (_label, limit, expected) => {
    expect(showing(limit)).toBe(expected);
  });

  it('a negative limit never returns more than maxResults', () => {
    expect(showing(-1, { index: { maxResults: 3 } })).toBe(1);
    expect(showing(100, { index: { maxResults: 3 } })).toBe(3);
  });
});

describe('MCPackEngine v2: role, ranking and analytics', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  it('the role comes from ctx.role, never config.defaultRole', () => {
    engine = new MCPackEngine(testTools, { ...VIEWER_ROLES, defaultRole: 'admin' });
    const viewer = parseV2(engine.searchTools({ query: 'customer payment balance', limit: 10 }, VIEWER_A));
    expect(viewer.tools.map(t => t.name).sort()).toEqual(['get_balance', 'list_payments']);
    expect(viewer.total_available).toBe(2);

    const unmapped = parseV2(engine.searchTools({ query: 'customer payment balance', limit: 10 }, CTX_A));
    expect(unmapped.tools).toEqual([]);
    expect(unmapped.total_available).toBe(0);
  });

  // Recorded from the v1.1 search path (with defaultRole 'viewer')
  // before 17-14 removed it; the v2 path matched it exactly until then.
  const V11_RANKING: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['customer', ['list_payments']],
    ['payment', ['list_payments']],
    ['refund charge', []],
    ['balance', ['get_balance']],
    ['subscription customer', ['list_payments']],
    ['zzz nothing', []],
  ];

  it('ranking, role filtering and analytics events match the recorded v1.1 results', () => {
    engine = new MCPackEngine(testTools, VIEWER_ROLES);
    const expectedSearches: Array<{ query: string; role: string; tools: readonly string[] }> = [];
    const expectedMisses: Array<{ query: string; role: string }> = [];
    for (const [query, names] of V11_RANKING) {
      for (const limit of [1, 3, 10]) {
        const after = parseV2(engine.searchTools({ query, limit }, VIEWER_A));
        expect(after.tools.map(t => t.name)).toEqual(names);
        expect(after.tools).toEqual(names.map(name => ({ name, loaded: false, schema: testTools.find(t => t.name === name) })));
        expect(after.total_available).toBe(2);
        expect(after.showing).toBe(names.length);
        expectedSearches.push({ query, role: 'viewer', tools: names });
        if (names.length === 0) expectedMisses.push({ query, role: 'viewer' });
      }
    }
    const snapshot = engine.getAnalytics();
    expect(snapshot.searches.map(({ query, role, tools }) => ({ query, role, tools }))).toEqual(expectedSearches);
    expect(snapshot.misses.map(({ query, role }) => ({ query, role }))).toEqual(expectedMisses);
    expect(expectedMisses).toHaveLength(6);
  });

  it('a search records one search event (and a miss when nothing matches) with the ctx role', () => {
    engine = new MCPackEngine(testTools, VIEWER_ROLES);
    engine.searchTools({ query: 'balance' }, VIEWER_A);
    engine.searchTools({ query: 'zzz nothing', detail: 'names' }, VIEWER_A);
    const snapshot = engine.getAnalytics();
    expect(snapshot.searches.map(({ query, role, tools }) => ({ query, role, tools }))).toEqual([
      { query: 'balance', role: 'viewer', tools: ['get_balance'] },
      { query: 'zzz nothing', role: 'viewer', tools: [] },
    ]);
    expect(snapshot.misses.map(({ query, role }) => ({ query, role }))).toEqual([{ query: 'zzz nothing', role: 'viewer' }]);
  });

  it('uses hybrid ranking when vectors are available: a Promise with the recorded v1.1 order, and elision still applies', async () => {
    const provider: EmbeddingProvider = async (texts) =>
      texts.map((t) => {
        let hash = 0;
        for (let i = 0; i < t.length; i++) hash = (hash * 31 + t.charCodeAt(i)) | 0;
        return Array.from({ length: 8 }, (_, i) => ((hash + i * 17) % 1000) / 1000);
      });
    engine = new MCPackEngine(testTools, { embeddings: { provider } });
    await (engine as unknown as { indexBuildPromise: Promise<void> }).indexBuildPromise;
    expect(engine.hasVectors()).toBe(true);

    const pending = engine.searchTools({ query: 'create customer', limit: 3, session_handle: 'new' }, CTX_A);
    expect(pending).toBeInstanceOf(Promise);
    const first = JSON.parse((await pending).content[0]!.text) as SearchToolResponse;
    // Recorded from the v1.1 path before 17-14 removed it.
    expect(first.tools.map(t => t.name)).toEqual(['create_customer', 'create_subscription', 'get_balance']);
    expect(first.tools.every(t => t.loaded === false && t.schema !== undefined)).toBe(true);

    const again = JSON.parse(
      (await engine.searchTools({ query: 'create customer', limit: 3, session_handle: first.session_handle }, CTX_A))
        .content[0]!.text,
    ) as SearchToolResponse;
    expect(again.session_handle).toBe(first.session_handle);
    expect(again.tools.every(t => t.loaded === true && t.schema === undefined)).toBe(true);
  });
});

describe('MCPackEngine v2: IH-2 a foreign handle is answered like an unknown one', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  it('IH-2: another principal\'s handle gets the same answer as an unknown handle and as "new", byte for byte apart from the fresh handle', () => {
    engine = new MCPackEngine(testTools, {});
    const ownersHandle = parseV2(engine.searchTools({ query: 'customer', session_handle: 'new' }, CTX_A)).session_handle!;

    const viaForeign = textOf(engine.searchTools({ query: 'customer', session_handle: ownersHandle }, CTX_B));
    const viaUnknown = textOf(
      engine.searchTools({ query: 'customer', session_handle: 'ses_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }, CTX_B),
    );
    const viaNew = textOf(engine.searchTools({ query: 'customer', session_handle: 'new' }, CTX_B));

    const fresh = [viaForeign, viaUnknown, viaNew].map(t => (JSON.parse(t) as SearchToolResponse).session_handle!);
    for (const handle of fresh) expect(handle).toMatch(HANDLE_SHAPE);
    expect(new Set([ownersHandle, ...fresh]).size).toBe(4);

    const masked = [viaForeign, viaUnknown, viaNew].map((t, i) => t.replace(fresh[i]!, 'ses_HANDLE'));
    expect(masked[0]).toBe(masked[1]);
    expect(masked[1]).toBe(masked[2]);
    const response = JSON.parse(masked[0]!) as SearchToolResponse;
    expect(response.tools.every(t => t.loaded === false && t.schema !== undefined)).toBe(true);
  });

  it('IH-2: using another principal\'s handle leaves the owner\'s delivered set untouched', () => {
    engine = new MCPackEngine(testTools, {});
    const handle = parseV2(engine.searchTools({ query: 'balance', session_handle: 'new' }, CTX_A)).session_handle!;

    // B replays A's handle with another query; B gets a fresh handle, A's set gains nothing.
    const replay = parseV2(engine.searchTools({ query: 'customer', session_handle: handle }, CTX_B));
    expect(replay.session_handle).not.toBe(handle);

    const customer = parseV2(engine.searchTools({ query: 'customer', session_handle: handle }, CTX_A));
    expect(customer.session_handle).toBe(handle);
    expect(customer.tools.length).toBeGreaterThan(0);
    expect(customer.tools.every(t => t.loaded === false && t.schema !== undefined)).toBe(true);

    const balance = parseV2(engine.searchTools({ query: 'balance', session_handle: handle }, CTX_A));
    expect(balance.tools).toEqual([{ name: 'get_balance', loaded: true }]);
  });

  it.each([
    ['an empty string', ''],
    ['a string without the ses_ prefix', 'abc'],
    ['a pln_ handle shape', 'pln_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
    ['__proto__', '__proto__'],
    ['constructor', 'constructor'],
    ['toString', 'toString'],
  ])('IH-2: session_handle that is %s is an unknown handle: full schemas and a fresh handle', (_label, value) => {
    engine = new MCPackEngine(testTools, {});
    const response = parseV2(engine.searchTools({ query: 'customer', session_handle: value }, CTX_A));
    expect(response.session_handle).toMatch(HANDLE_SHAPE);
    expect(response.tools.every(t => t.loaded === false && t.schema !== undefined)).toBe(true);
    expect(engine.stats().sessions).toBe(1);
  });
});

describe('MCPackEngine v2: IH-3 no handle, no state', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  it('IH-3: without session_handle or implicitHandle every result has its schema on every call, and no state is created', () => {
    engine = new MCPackEngine(testTools, {});
    for (let i = 0; i < 3; i++) {
      const text = textOf(engine.searchTools({ query: 'customer' }, CTX_A));
      const response = JSON.parse(text) as SearchToolResponse;
      expect(response.tools.length).toBeGreaterThan(0);
      expect(response.tools.every(t => t.loaded === false && t.schema !== undefined)).toBe(true);
      expect('session_handle' in response).toBe(false);
      expect('session_id' in response).toBe(false);
      expect(engine.stats().sessions).toBe(0);
    }
  });

  it('IH-3: lighter detail levels and re-fetches without a handle create no state either', () => {
    engine = new MCPackEngine(testTools, {});
    engine.searchTools({ query: 'customer', detail: 'names' }, CTX_A);
    engine.searchTools({ query: 'customer', detail: 'descriptions' }, CTX_A);
    const refetch = parseV2(engine.searchTools({ tools: ['create_customer'] }, CTX_A));
    expect('session_handle' in refetch).toBe(false);
    expect(engine.stats().sessions).toBe(0);
  });

  it('IH-3: a call without a handle after a handled one still gets full schemas', () => {
    engine = new MCPackEngine(testTools, {});
    engine.searchTools({ query: 'customer', session_handle: 'new' }, CTX_A);
    const plain = parseV2(engine.searchTools({ query: 'customer' }, CTX_A));
    expect(plain.tools.every(t => t.loaded === false && t.schema !== undefined)).toBe(true);
  });
});

describe('MCPackEngine v2: IH-4 elision for that handle only', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
    vi.useRealTimers();
  });

  it('IH-4: session_handle "new" mints a ses_ handle; repeating the query with it returns {loaded: true}', () => {
    engine = new MCPackEngine(testTools, {});
    const first = parseV2(engine.searchTools({ query: 'refund charge', session_handle: 'new' }, CTX_A));
    expect(first.session_handle).toMatch(HANDLE_SHAPE);
    expect(first.tools).toEqual([
      { name: 'refund_charge', loaded: false, schema: testTools[2] },
    ]);
    const second = parseV2(engine.searchTools({ query: 'refund charge', session_handle: first.session_handle }, CTX_A));
    expect(second.session_handle).toBe(first.session_handle);
    expect(second.tools).toEqual([{ name: 'refund_charge', loaded: true }]);
  });

  it('IH-4: two clients of one principal each get the schemas delivered (a second handle of the same owner still gets them)', () => {
    engine = new MCPackEngine(testTools, {});
    const clientOne = parseV2(engine.searchTools({ query: 'customer', session_handle: 'new' }, CTX_A));
    const clientTwo = parseV2(engine.searchTools({ query: 'customer', session_handle: 'new' }, CTX_A));
    expect(clientTwo.session_handle).not.toBe(clientOne.session_handle);
    expect(clientTwo.tools).toEqual(clientOne.tools);
    expect(clientTwo.tools.every(t => t.loaded === false && t.schema !== undefined)).toBe(true);

    const oneAgain = parseV2(engine.searchTools({ query: 'customer', session_handle: clientOne.session_handle }, CTX_A));
    expect(oneAgain.tools.every(t => t.loaded === true)).toBe(true);
    const twoAgain = parseV2(engine.searchTools({ query: 'customer', session_handle: clientTwo.session_handle }, CTX_A));
    expect(twoAgain.tools.every(t => t.loaded === true)).toBe(true);
  });

  it('IH-4: implicitHandle behaves like a passed handle when the caller passes none', () => {
    engine = new MCPackEngine(testTools, {});
    const implicit = engine.mintSessionHandle(OWNER_A, { pinned: true });
    const ctx: SearchContext = { role: undefined, owner: OWNER_A, implicitHandle: implicit };

    const first = parseV2(engine.searchTools({ query: 'balance' }, ctx));
    expect(first.session_handle).toBe(implicit);
    expect(first.tools).toEqual([{ name: 'get_balance', loaded: false, schema: testTools[3] }]);
    const second = parseV2(engine.searchTools({ query: 'balance' }, ctx));
    expect(second.tools).toEqual([{ name: 'get_balance', loaded: true }]);

    // A passed handle wins over the implicit one.
    const explicit = parseV2(engine.searchTools({ query: 'balance', session_handle: 'new' }, ctx));
    expect(explicit.session_handle).not.toBe(implicit);
    expect(explicit.tools).toEqual([{ name: 'get_balance', loaded: false, schema: testTools[3] }]);
  });

  it('IH-4: an implicit handle another principal holds is refused like any foreign handle', () => {
    engine = new MCPackEngine(testTools, {});
    const implicit = engine.mintSessionHandle(OWNER_A, { pinned: true });
    engine.searchTools({ query: 'balance' }, { role: undefined, owner: OWNER_A, implicitHandle: implicit });
    const other = parseV2(engine.searchTools({ query: 'balance' }, { role: undefined, owner: OWNER_B, implicitHandle: implicit }));
    expect(other.session_handle).not.toBe(implicit);
    expect(other.tools).toEqual([{ name: 'get_balance', loaded: false, schema: testTools[3] }]);
  });

  it('IH-4: the pinned implicit handle outlives an idle period longer than the TTL; an unpinned one expires', () => {
    vi.useFakeTimers();
    engine = new MCPackEngine(testTools, { session: { ttl: 1000 } });
    const implicit = engine.mintSessionHandle(OWNER_A, { pinned: true });
    const ctx: SearchContext = { role: undefined, owner: OWNER_A, implicitHandle: implicit };
    engine.searchTools({ query: 'balance' }, ctx);
    const unpinned = parseV2(engine.searchTools({ query: 'balance', session_handle: 'new' }, CTX_A)).session_handle!;

    vi.advanceTimersByTime(20 * 60 * 1000); // past the TTL and past one sweep

    expect(parseV2(engine.searchTools({ query: 'balance' }, ctx)).tools).toEqual([{ name: 'get_balance', loaded: true }]);
    const expired = parseV2(engine.searchTools({ query: 'balance', session_handle: unpinned }, CTX_A));
    expect(expired.session_handle).not.toBe(unpinned);
    expect(expired.tools).toEqual([{ name: 'get_balance', loaded: false, schema: testTools[3] }]);
  });

  it('IH-4: session.ttl sets the session-handle TTL (sliding)', () => {
    vi.useFakeTimers();
    engine = new MCPackEngine(testTools, { session: { ttl: 1000 } });
    const handle = parseV2(engine.searchTools({ query: 'balance', session_handle: 'new' }, CTX_A)).session_handle!;
    vi.advanceTimersByTime(900);
    expect(parseV2(engine.searchTools({ query: 'balance', session_handle: handle }, CTX_A)).session_handle).toBe(handle);
    vi.advanceTimersByTime(900);
    expect(parseV2(engine.searchTools({ query: 'balance', session_handle: handle }, CTX_A)).session_handle).toBe(handle);
    vi.advanceTimersByTime(1001);
    expect(parseV2(engine.searchTools({ query: 'balance', session_handle: handle }, CTX_A)).session_handle).not.toBe(handle);
  });

  it('IH-4: mintSessionHandle binds a ses_ handle to its owner; releaseSessionHandle ends it', () => {
    engine = new MCPackEngine(testTools, {});
    const handle = engine.mintSessionHandle(OWNER_A);
    expect(handle).toMatch(HANDLE_SHAPE);
    expect(engine.stats().sessions).toBe(1);
    expect(parseV2(engine.searchTools({ query: 'balance', session_handle: handle }, CTX_A)).session_handle).toBe(handle);

    engine.releaseSessionHandle(handle);
    expect(engine.stats().sessions).toBe(0);
    const after = parseV2(engine.searchTools({ query: 'balance', session_handle: handle }, CTX_A));
    expect(after.session_handle).not.toBe(handle);
    expect(engine.stats().sessions).toBe(1);
    engine.releaseSessionHandle('ses_unknown');
    expect(engine.stats().sessions).toBe(1);
  });

  it('IH-4: a released implicit handle is answered like an unknown one', () => {
    engine = new MCPackEngine(testTools, {});
    const implicit = engine.mintSessionHandle(OWNER_A, { pinned: true });
    engine.releaseSessionHandle(implicit);
    expect(engine.stats().sessions).toBe(0);
    const response = parseV2(engine.searchTools({ query: 'balance' }, { role: undefined, owner: OWNER_A, implicitHandle: implicit }));
    expect(response.session_handle).not.toBe(implicit);
    expect(response.session_handle).toMatch(HANDLE_SHAPE);
  });

  it('IH-4: minting for an empty owner is refused', () => {
    engine = new MCPackEngine(testTools, {});
    expect(() => engine.mintSessionHandle('')).toThrow('MCPack: handle owner must be a non-empty string');
  });

  it('IH-4: a session.ttl the handle store refuses fails engine construction (fail closed)', () => {
    for (const ttl of [0, -1, NaN, Infinity]) {
      expect(() => new MCPackEngine(testTools, { session: { ttl } })).toThrow(
        'MCPack: config.session.ttl must be a positive finite number of milliseconds',
      );
    }
  });
});

describe('MCPackEngine v2: IH-5 only full detail or a re-fetch marks a schema delivered', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  it('IH-5: detail names or descriptions under a handle marks nothing delivered', () => {
    engine = new MCPackEngine(testTools, {});
    const handle = parseV2(engine.searchTools({ query: 'customer', detail: 'names', session_handle: 'new' }, CTX_A)).session_handle!;
    engine.searchTools({ query: 'customer', detail: 'descriptions', session_handle: handle }, CTX_A);

    const full = parseV2(engine.searchTools({ query: 'customer', session_handle: handle }, CTX_A));
    expect(full.tools.length).toBeGreaterThan(0);
    expect(full.tools.every(t => t.loaded === false && t.schema !== undefined)).toBe(true);
    const again = parseV2(engine.searchTools({ query: 'customer', detail: 'full', session_handle: handle }, CTX_A));
    expect(again.tools.every(t => t.loaded === true && t.schema === undefined)).toBe(true);
  });

  it('IH-5: a tools re-fetch under a handle marks those schemas delivered', () => {
    engine = new MCPackEngine(testTools, {});
    const handle = parseV2(engine.searchTools({ tools: ['create_customer'], session_handle: 'new' }, CTX_A)).session_handle!;
    const response = parseV2(engine.searchTools({ query: 'customer', session_handle: handle }, CTX_A));
    const byName = new Map(response.tools.map(t => [t.name, t]));
    expect(byName.get('create_customer')).toEqual({ name: 'create_customer', loaded: true });
    expect(byName.get('create_subscription')).toMatchObject({ loaded: false });
  });

});

describe('MCPackEngine v2: IH-7 detail levels and explicit re-fetch', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  it('IH-7: detail names returns { name } only', () => {
    engine = new MCPackEngine(testTools, {});
    const response = parseV2(engine.searchTools({ query: 'customer', detail: 'names' }, CTX_A));
    expect(response.tools.length).toBeGreaterThan(0);
    for (const t of response.tools) expect(Object.keys(t)).toEqual(['name']);
  });

  it('IH-7: detail descriptions returns { name, description }; a tool without a description gets ""', () => {
    const bare: Tool = { name: 'bare_customer_tool', inputSchema: { type: 'object' } };
    engine = new MCPackEngine([...testTools, bare], {});
    const response = parseV2(engine.searchTools({ query: 'customer', detail: 'descriptions', limit: 10 }, CTX_A));
    const byName = new Map(response.tools.map(t => [t.name, t]));
    expect(byName.get('create_customer')).toEqual({ name: 'create_customer', description: 'Create a new customer record' });
    expect(byName.get('bare_customer_tool')).toEqual({ name: 'bare_customer_tool', description: '' });
    for (const t of response.tools) expect(Object.keys(t)).toEqual(['name', 'description']);
  });

  it('IH-7: detail full is the default and returns loaded and schema', () => {
    engine = new MCPackEngine(testTools, {});
    const byDefault = textOf(engine.searchTools({ query: 'customer' }, CTX_A));
    const explicit = textOf(engine.searchTools({ query: 'customer', detail: 'full' }, CTX_A));
    expect(explicit).toBe(byDefault);
    const response = JSON.parse(byDefault) as SearchToolResponse;
    const customer = response.tools.find(t => t.name === 'create_customer')!;
    expect(customer).toEqual({ name: 'create_customer', loaded: false, schema: testTools[0] });
  });

  it('IH-7: every detail level ranks the same tools in the same order, with the same totals', () => {
    engine = new MCPackEngine(testTools, VIEWER_ROLES);
    const ctx: SearchContext = { role: 'admin', owner: OWNER_A };
    const levels = ['names', 'descriptions', 'full'].map(detail =>
      parseV2(engine.searchTools({ query: 'customer payment', limit: 4, detail }, ctx)),
    );
    expect(levels[1]!.tools.map(t => t.name)).toEqual(levels[0]!.tools.map(t => t.name));
    expect(levels[2]!.tools.map(t => t.name)).toEqual(levels[0]!.tools.map(t => t.name));
    for (const level of levels) {
      expect(level.total_available).toBe(5);
      expect(level.showing).toBe(level.tools.length);
    }
  });

  it('IH-7: tools: [visible, hidden, unknown] returns full schemas for the role-visible names only', () => {
    engine = new MCPackEngine(testTools, VIEWER_ROLES);
    const response = parseV2(engine.searchTools({ tools: ['get_balance', 'create_customer', 'nope'] }, VIEWER_A));
    expect(response.tools).toEqual([{ name: 'get_balance', loaded: false, schema: testTools[3] }]);
    expect(response.total_available).toBe(2);
    expect(response.showing).toBe(1);
  });

  it('IH-7: the answer for a hidden name equals the answer for an unknown name, with and without a handle', () => {
    engine = new MCPackEngine(testTools, VIEWER_ROLES);
    const hidden = textOf(engine.searchTools({ tools: ['create_customer'] }, VIEWER_A));
    const unknown = textOf(engine.searchTools({ tools: ['no_such_tool'] }, VIEWER_A));
    expect(hidden).toBe(unknown);
    expect(JSON.parse(hidden)).toEqual({ tools: [], total_available: 2, showing: 0 });

    const mixedHidden = textOf(engine.searchTools({ tools: ['list_payments', 'refund_charge'] }, VIEWER_A));
    const mixedUnknown = textOf(engine.searchTools({ tools: ['list_payments', 'no_such_tool'] }, VIEWER_A));
    expect(mixedHidden).toBe(mixedUnknown);

    const handle = parseV2(engine.searchTools({ query: 'balance', session_handle: 'new' }, VIEWER_A)).session_handle!;
    const withHandleHidden = textOf(engine.searchTools({ tools: ['create_customer'], session_handle: handle }, VIEWER_A));
    const withHandleUnknown = textOf(engine.searchTools({ tools: ['no_such_tool'], session_handle: handle }, VIEWER_A));
    expect(withHandleHidden).toBe(withHandleUnknown);

    // Neither records an analytics event that could tell them apart.
    const snapshot = engine.getAnalytics();
    expect(snapshot.searches).toHaveLength(1);
    expect(snapshot.denials).toEqual([]);
    expect(snapshot.misses).toEqual([]);
  });

  it('IH-7: a hidden name does not become visible through a handle that delivered it to another role', () => {
    engine = new MCPackEngine(testTools, VIEWER_ROLES);
    const admin: SearchContext = { role: 'admin', owner: OWNER_A };
    const handle = parseV2(engine.searchTools({ tools: ['create_customer'], session_handle: 'new' }, admin)).session_handle!;
    const asViewer = textOf(engine.searchTools({ tools: ['create_customer'], session_handle: handle }, VIEWER_A));
    expect((JSON.parse(asViewer) as SearchToolResponse).tools).toEqual([]);
  });

  it('IH-7: Object.prototype names in tools are unknown names', () => {
    engine = new MCPackEngine(testTools, VIEWER_ROLES);
    const response = parseV2(
      engine.searchTools({ tools: ['__proto__', 'constructor', 'toString', 'hasOwnProperty'] }, VIEWER_A),
    );
    expect(response.tools).toEqual([]);
  });

  it('IH-7: an unmapped caller gets nothing from a re-fetch, exactly as for unknown names', () => {
    engine = new MCPackEngine(testTools, VIEWER_ROLES);
    const unmapped = textOf(engine.searchTools({ tools: ['get_balance'] }, CTX_A));
    expect(JSON.parse(unmapped)).toEqual({ tools: [], total_available: 0, showing: 0 });
  });

  it('IH-7: a re-fetch keeps the order asked and drops duplicates', () => {
    engine = new MCPackEngine(testTools, {});
    const response = parseV2(
      engine.searchTools({ tools: ['refund_charge', 'create_customer', 'refund_charge'] }, CTX_A),
    );
    expect(response.tools.map(t => t.name)).toEqual(['refund_charge', 'create_customer']);
    expect(response.showing).toBe(2);
  });

  it('IH-7: a re-fetch returns the full schema even when it was already delivered under the handle', () => {
    engine = new MCPackEngine(testTools, {});
    const handle = parseV2(engine.searchTools({ query: 'refund charge', session_handle: 'new' }, CTX_A)).session_handle!;
    expect(parseV2(engine.searchTools({ query: 'refund charge', session_handle: handle }, CTX_A)).tools).toEqual([
      { name: 'refund_charge', loaded: true },
    ]);
    const refetch = parseV2(engine.searchTools({ tools: ['refund_charge'], session_handle: handle }, CTX_A));
    expect(refetch.session_handle).toBe(handle);
    expect(refetch.tools).toEqual([{ name: 'refund_charge', loaded: false, schema: testTools[2] }]);
  });

  it('IH-7: with duplicate tool names in the index, a re-fetch returns the first definition once', () => {
    const second = makeTool('get_balance', 'Second definition');
    engine = new MCPackEngine([...testTools, second], {});
    const response = parseV2(engine.searchTools({ tools: ['get_balance'] }, CTX_A));
    expect(response.tools).toEqual([{ name: 'get_balance', loaded: false, schema: testTools[3] }]);
  });
});

describe('MCPackEngine v2: IH-8 strict search_tools arguments', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  const tooMany = Array.from({ length: 11 }, (_, i) => `tool_${i}`);
  const sparse: string[] = [];
  sparse[1] = 'create_customer';
  const withSymbol = { query: 'customer', [Symbol('extra')]: 1 };
  const withAccessor = Object.defineProperty({}, 'query', { get: () => 'customer', enumerable: true });
  const withHiddenKey = Object.defineProperty({ query: 'customer' }, 'extra', { value: 1, enumerable: false });

  it.each<[string, unknown]>([
    ['an unknown key', { query: 'x', foo: 1 }],
    ['an own __proto__ key', JSON.parse('{"query":"x","__proto__":1}')],
    ['a constructor key', { query: 'x', constructor: 1 }],
    ['a toString key', { query: 'x', toString: 'y' }],
    ['a hasOwnProperty key', { query: 'x', hasOwnProperty: 1 }],
    ['a symbol key', withSymbol],
    ['a non-enumerable extra key', withHiddenKey],
    ['an accessor property', withAccessor],
    ['query a number', { query: 123 }],
    ['query empty', { query: '' }],
    ['query over 1024 characters', { query: 'x'.repeat(1025) }],
    ['query null', { query: null }],
    ['query an array', { query: ['customer'] }],
    ['query an object', { query: {} }],
    ['limit a string', { query: 'x', limit: '7' }],
    ['limit null', { query: 'x', limit: null }],
    ['limit NaN', { query: 'x', limit: NaN }],
    ['limit a boolean', { query: 'x', limit: true }],
    ['detail upper case', { query: 'x', detail: 'NAMES' }],
    ['detail unknown', { query: 'x', detail: 'summary' }],
    ['detail empty', { query: 'x', detail: '' }],
    ['detail a number', { query: 'x', detail: 1 }],
    ['detail null', { query: 'x', detail: null }],
    ['detail toString', { query: 'x', detail: 'toString' }],
    ['detail __proto__', { query: 'x', detail: '__proto__' }],
    ['session_handle a number', { query: 'x', session_handle: 1 }],
    ['session_handle null', { query: 'x', session_handle: null }],
    ['session_handle an object', { query: 'x', session_handle: {} }],
    ['session_handle an array', { query: 'x', session_handle: ['ses_x'] }],
    ['tools a string', { tools: 'create_customer' }],
    ['tools empty', { tools: [] }],
    ['tools with a number', { tools: [1] }],
    ['tools with a non-string among strings', { tools: ['create_customer', 2] }],
    ['tools with null', { tools: [null] }],
    ['tools over maxResults', { tools: tooMany }],
    ['tools array-like', { tools: { 0: 'create_customer', length: 1 } }],
    ['tools sparse', { tools: sparse }],
    ['tools null', { tools: null }],
    ['both query and tools', { query: 'x', tools: ['create_customer'] }],
    ['tools with detail names', { tools: ['create_customer'], detail: 'names' }],
    ['tools with detail descriptions', { tools: ['create_customer'], detail: 'descriptions' }],
    ['neither query nor tools', {}],
    ['only limit', { limit: 3 }],
    ['only session_handle', { session_handle: 'new' }],
    ['undefined', undefined],
    ['null', null],
    ['a string', 'customer'],
    ['a number', 42],
    ['a boolean', true],
    ['an array', ['customer']],
  ])('IH-8: %s gets exactly the fixed arguments error', (_label, args) => {
    engine = new MCPackEngine(testTools, {});
    expect(engine.searchTools(args, CTX_A)).toEqual(ARGS_ERROR_RESULT);
  });

  describe('QA W4-L2: known arguments must be own, enumerable data properties', () => {
    /** `base` with `key` redefined as a non-enumerable data property holding `value`. */
    const hidden = (base: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> =>
      Object.defineProperty({ ...base }, key, { value, enumerable: false, writable: true, configurable: true });

    it.each<[string, Record<string, unknown>]>([
      ['query', hidden({}, 'query', 'customer')],
      ['limit', hidden({ query: 'customer' }, 'limit', 99)],
      ['detail', hidden({ query: 'customer' }, 'detail', 'names')],
      ['session_handle', hidden({ query: 'customer' }, 'session_handle', 'new')],
      ['tools', hidden({}, 'tools', ['create_customer'])],
    ])('W4-L2: a non-enumerable %s is refused with the fixed error', (_name, args) => {
      engine = new MCPackEngine(testTools, {});
      expect(engine.searchTools(args, CTX_A)).toEqual(ARGS_ERROR_RESULT);
    });

    it.each(['query', 'limit', 'detail', 'session_handle', 'tools'])(
      'W4-L2: an accessor for %s is refused without calling it',
      (name) => {
        engine = new MCPackEngine(testTools, {});
        const getter = vi.fn(() => (name === 'tools' ? ['create_customer'] : name === 'limit' ? 3 : 'customer'));
        const base = name === 'query' || name === 'tools' ? {} : { query: 'customer' };
        const args = Object.defineProperty({ ...base }, name, { get: getter, enumerable: true, configurable: true });
        expect(engine.searchTools(args, CTX_A)).toEqual(ARGS_ERROR_RESULT);
        expect(getter).not.toHaveBeenCalled();
      },
    );

    it('W4-L2: the same arguments as ordinary enumerable properties are accepted', () => {
      engine = new MCPackEngine(testTools, {});
      parseV2(engine.searchTools({ query: 'customer', limit: 99, detail: 'names', session_handle: 'new' }, CTX_A));
      parseV2(engine.searchTools({ tools: ['create_customer'] }, CTX_A));
    });
  });

  it('IH-8: a query of exactly 1 and of exactly 1024 characters is accepted', () => {
    engine = new MCPackEngine(testTools, {});
    parseV2(engine.searchTools({ query: 'x' }, CTX_A));
    parseV2(engine.searchTools({ query: 'x'.repeat(1024) }, CTX_A));
  });

  it('IH-8: tools of exactly maxResults names, and tools with detail full, are accepted', () => {
    engine = new MCPackEngine(testTools, { index: { maxResults: 3 } });
    parseV2(engine.searchTools({ tools: ['a', 'b', 'c'] }, CTX_A));
    parseV2(engine.searchTools({ tools: ['create_customer'], detail: 'full', limit: 1 }, CTX_A));
    expect(engine.searchTools({ tools: ['a', 'b', 'c', 'd'] }, CTX_A)).toEqual(ARGS_ERROR_RESULT);
  });

  it('IH-8: limit 0, -3, 2.7 and 1000 clamp to 1, 1, 2 and maxResults', () => {
    const many: Tool[] = Array.from({ length: 20 }, (_, i) => makeTool(`invoice_tool_${i}`, 'Invoice tool'));
    engine = new MCPackEngine(many, { index: { maxResults: 7 } });
    const showing = (limit: number) => parseV2(engine.searchTools({ query: 'invoice', limit }, CTX_A)).showing;
    expect([0, -3, 2.7, 1000].map(showing)).toEqual([1, 1, 2, 7]);
  });

  it('IH-8: the error text is fixed and echoes nothing the caller sent', () => {
    engine = new MCPackEngine(testTools, {});
    const marker = 'CANARY-7f3a';
    for (const args of [
      { query: 'x', [marker]: 1 },
      { query: marker.repeat(200) },
      { query: 'x', detail: marker },
      { query: 'x', session_handle: { marker } },
      { tools: [marker, 1] },
    ]) {
      const result = sync(engine.searchTools(args, CTX_A));
      expect(result.content[0]!.text).toBe(SEARCH_ARGS_ERROR);
      expect(result.content[0]!.text).not.toContain(marker);
    }
    expect(SEARCH_ARGS_ERROR).toBe(
      'search_tools: invalid arguments. Pass "query" (a string of 1 to 1024 characters) or "tools" ' +
        '(a list of tool names whose full schemas to fetch again), not both. Optional: "limit" (a number), ' +
        '"detail" ("names", "descriptions" or "full"; only with "query") and "session_handle" ("new" or a ' +
        'handle from an earlier response). No other arguments are accepted.',
    );
  });

  it('IH-8: refused arguments create no state and record no analytics event', () => {
    engine = new MCPackEngine(testTools, {});
    expect(engine.searchTools({ query: 'customer', session_handle: 'new', foo: 1 }, CTX_A)).toEqual(ARGS_ERROR_RESULT);
    expect(engine.searchTools({ tools: [], session_handle: 'new' }, CTX_A)).toEqual(ARGS_ERROR_RESULT);
    expect(engine.stats().sessions).toBe(0);
    const snapshot = engine.getAnalytics();
    expect(snapshot.searches).toEqual([]);
    expect(snapshot.misses).toEqual([]);
  });

  it('IH-8: inherited properties are not arguments, and a polluted Object.prototype adds none', () => {
    engine = new MCPackEngine(testTools, {});
    expect(engine.searchTools(Object.create({ query: 'customer' }), CTX_A)).toEqual(ARGS_ERROR_RESULT);

    const proto = Object.prototype as Record<string, unknown>;
    proto.tools = ['refund_charge'];
    proto.detail = 'names';
    proto.session_handle = 'new';
    try {
      const response = parseV2(engine.searchTools({ query: 'customer' }, CTX_A));
      expect(response.tools.length).toBeGreaterThan(0);
      expect(response.tools.every(t => t.loaded === false && t.schema !== undefined)).toBe(true);
      expect(Object.hasOwn(response, 'session_handle')).toBe(false);
      expect(engine.stats().sessions).toBe(0);
    } finally {
      delete proto.tools;
      delete proto.detail;
      delete proto.session_handle;
    }
  });

  it('IH-8: a null-prototype arguments object is read like a plain one', () => {
    engine = new MCPackEngine(testTools, {});
    const args = Object.assign(Object.create(null) as Record<string, unknown>, { query: 'customer', detail: 'names' });
    const response = parseV2(engine.searchTools(args, CTX_A));
    expect(response.tools.length).toBeGreaterThan(0);
  });
});
