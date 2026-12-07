import { describe, it, expect, afterEach } from 'vitest';
import type { Tool } from '@modelcontextprotocol/server';
import { MCPackEngine } from '../src/core.js';
import type { SearchContext, SearchToolResponse, ToolCallResult } from '../src/types.js';
import { measureColdQueries, COLD_QUERY_OWNER } from './harness/session-measure.js';

// Covers the Stripe harness methodology (v1.1.1 H1): every query must be
// measured cold, so schema elision ({loaded: true}) from an earlier query
// never reduces a later query's character count. On the v2 search path cold
// means "no session handle passed" (D-17-24).

function makeTool(name: string, description: string): Tool {
  return {
    name,
    description,
    inputSchema: {
      type: 'object' as const,
      properties: { customer_id: { type: 'string' }, amount: { type: 'number' } },
    },
  };
}

const tools: Tool[] = [
  makeTool('create_customer', 'Create a new customer record'),
  makeTool('list_customers', 'List customers'),
  makeTool('create_payment_intent', 'Create a payment for a customer'),
  makeTool('create_refund', 'Issue a refund for a payment'),
  makeTool('list_invoices', 'List invoices for a customer'),
];

// Overlapping queries: both match the customer tools.
const overlapping = ['create customer', 'list customers'];

const CTX: SearchContext = { role: undefined, owner: 'test-owner' };

/** The no-vectors path answers synchronously; fail loudly if it doesn't. */
function parse(result: ToolCallResult | Promise<ToolCallResult>): SearchToolResponse {
  if (result instanceof Promise) throw new Error('expected a synchronous search_tools result');
  return JSON.parse(result.content[0]!.text) as SearchToolResponse;
}

describe('Stripe harness cold measurement', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  it('control: a shared session handle elides schemas delivered by an earlier query', () => {
    engine = new MCPackEngine(tools, {});
    const handle = engine.mintSessionHandle(CTX.owner);
    const first = parse(engine.searchTools({ query: overlapping[0], limit: 5, session_handle: handle }, CTX));
    const second = parse(engine.searchTools({ query: overlapping[1], limit: 5, session_handle: handle }, CTX));

    const firstNames = new Set(first.tools.map((t) => t.name));
    const carriedOver = second.tools.filter((t) => firstNames.has(t.name));
    expect(carriedOver.length).toBeGreaterThan(0);
    for (const t of carriedOver) {
      expect(t.loaded).toBe(true);
      expect(t).not.toHaveProperty('schema');
    }
  });

  it('measures every query with no session handle, so no schema is elided and no state is created', async () => {
    engine = new MCPackEngine(tools, {});
    const results = await measureColdQueries(engine, overlapping, { limit: 5 });

    expect(results.map((r) => r.query)).toEqual(overlapping);
    expect(engine.stats().sessions).toBe(0);

    // Each query's char count equals what a brand-new engine reports for it alone.
    for (const r of results) {
      const fresh = new MCPackEngine(tools, {});
      const alone = parse(fresh.searchTools({ query: r.query, limit: 5 }, CTX));
      fresh.destroy();
      expect(alone.tools.every((t) => t.schema !== undefined)).toBe(true);
      expect(r.toolCount).toBe(alone.tools.length);
      expect(r.schemaChars).toBe(JSON.stringify(alone.tools.map((t) => t.schema)).length);
    }
  });

  it('passes no session handle and no implicit handle, and runs as the given role', async () => {
    const calls: Array<{ args: unknown; ctx: SearchContext }> = [];
    const recorder = {
      searchTools: (args: unknown, ctx: SearchContext): ToolCallResult => {
        calls.push({ args, ctx });
        return { content: [{ type: 'text', text: JSON.stringify({ tools: [] }) }] };
      },
    };
    await measureColdQueries(recorder, ['create customer'], { limit: 3, role: 'viewer' });
    expect(calls).toEqual([
      { args: { query: 'create customer', limit: 3 }, ctx: { role: 'viewer', owner: COLD_QUERY_OWNER } },
    ]);
  });

  it('the role option filters what is measured', async () => {
    engine = new MCPackEngine(tools, { roles: { viewer: ['list_customers', 'list_invoices'] } });
    const [viewer] = await measureColdQueries(engine, ['customer'], { limit: 5, role: 'viewer' });
    const [unmapped] = await measureColdQueries(engine, ['customer'], { limit: 5 });
    expect(viewer.toolCount).toBe(2);
    expect(unmapped.toolCount).toBe(0);
  });

  it('measures cold on the hybrid path too, where searchTools answers with a Promise', async () => {
    const provider = async (texts: string[]) =>
      texts.map((t) => Array.from({ length: 8 }, (_, i) => ((t.length * 31 + i * 17) % 1000) / 1000));
    engine = new MCPackEngine(tools, { embeddings: { provider } });
    await (engine as unknown as { indexBuildPromise: Promise<void> }).indexBuildPromise;
    expect(engine.hasVectors()).toBe(true);
    expect(engine.searchTools({ query: 'customer', limit: 1 }, CTX)).toBeInstanceOf(Promise);

    const results = await measureColdQueries(engine, overlapping, { limit: 5 });
    expect(results.map((r) => r.query)).toEqual(overlapping);
    for (const r of results) {
      expect(r.toolCount).toBeGreaterThan(0);
      expect(r.schemaChars).toBeGreaterThan(2);
    }
    expect(engine.stats().sessions).toBe(0);
  });

  it('repeating the same query yields identical cold measurements', async () => {
    engine = new MCPackEngine(tools, {});
    const [a, b] = await measureColdQueries(engine, ['create customer', 'create customer'], {
      limit: 5,
    });

    expect(a.toolCount).toBeGreaterThan(0);
    expect(a.schemaChars).toBeGreaterThan(2); // more than an empty '[]'
    expect(b.toolCount).toBe(a.toolCount);
    expect(b.schemaChars).toBe(a.schemaChars);
  });

  it('throws when a result arrives without a schema (session state carried over)', async () => {
    const stub = {
      searchTools: (): ToolCallResult => ({
        content: [{ type: 'text', text: JSON.stringify({ tools: [{ name: 'create_customer', loaded: true }] }) }],
      }),
    };
    await expect(measureColdQueries(stub, ['create customer'], { limit: 5 })).rejects.toThrow(
      /session state carried over/,
    );
  });

  it('throws when search_tools returns an error', async () => {
    engine = new MCPackEngine(tools, {});
    await expect(measureColdQueries(engine, [''], { limit: 5 })).rejects.toThrow(
      /search_tools failed/,
    );
  });
});
