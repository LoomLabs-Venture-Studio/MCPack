import { describe, it, expect, afterEach } from 'vitest';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { MCPackEngine } from '../src/core.js';
import type { SearchToolResponse, ToolCallResult } from '../src/types.js';
import { measureColdQueries, coldSessionId } from './harness/session-measure.js';

// Covers the Stripe harness methodology (v1.1.1 H1): every query must be
// measured in a fresh session so schema elision ({loaded: true}) from an
// earlier query never reduces a later query's character count.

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

function parse(result: ToolCallResult): SearchToolResponse {
  return JSON.parse(result.content[0].text) as SearchToolResponse;
}

describe('Stripe harness cold-session measurement', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  it('control: a shared session elides schemas delivered by an earlier query', () => {
    engine = new MCPackEngine(tools, {});
    const first = parse(engine.handleSearchTools({ query: overlapping[0], limit: 5 }, 'shared') as ToolCallResult);
    const second = parse(engine.handleSearchTools({ query: overlapping[1], limit: 5 }, 'shared') as ToolCallResult);

    const firstNames = new Set(first.tools.map((t) => t.name));
    const carriedOver = second.tools.filter((t) => firstNames.has(t.name));
    expect(carriedOver.length).toBeGreaterThan(0);
    for (const t of carriedOver) {
      expect(t.loaded).toBe(true);
      expect(t).not.toHaveProperty('schema');
    }
  });

  it('measures every query in its own session, so no schema is elided', async () => {
    engine = new MCPackEngine(tools, {});
    const results = await measureColdQueries(engine, overlapping, { limit: 5, sessionPrefix: 'h' });

    expect(results.map((r) => r.sessionId)).toEqual([coldSessionId('h', 0), coldSessionId('h', 1)]);
    expect(new Set(results.map((r) => r.sessionId)).size).toBe(overlapping.length);
    expect(engine.stats().sessions).toBe(overlapping.length);

    // Each query's char count equals what a brand-new engine reports for it alone.
    for (const r of results) {
      const fresh = new MCPackEngine(tools, {});
      const alone = parse(fresh.handleSearchTools({ query: r.query, limit: 5 }, 'solo') as ToolCallResult);
      fresh.destroy();
      expect(alone.tools.every((t) => t.schema !== undefined)).toBe(true);
      expect(r.toolCount).toBe(alone.tools.length);
      expect(r.schemaChars).toBe(JSON.stringify(alone.tools.map((t) => t.schema)).length);
    }
  });

  it('repeating the same query yields identical cold measurements', async () => {
    engine = new MCPackEngine(tools, {});
    const [a, b] = await measureColdQueries(engine, ['create customer', 'create customer'], {
      limit: 5,
      sessionPrefix: 'repeat',
    });

    expect(a.toolCount).toBeGreaterThan(0);
    expect(a.schemaChars).toBeGreaterThan(2); // more than an empty '[]'
    expect(b.toolCount).toBe(a.toolCount);
    expect(b.schemaChars).toBe(a.schemaChars);
  });

  it('throws when a result arrives without a schema (session state carried over)', async () => {
    const stub = {
      handleSearchTools: (): ToolCallResult => ({
        content: [{ type: 'text', text: JSON.stringify({ tools: [{ name: 'create_customer', loaded: true }] }) }],
      }),
    };
    await expect(measureColdQueries(stub, ['create customer'], { limit: 5, sessionPrefix: 'x' })).rejects.toThrow(
      /session state carried over/,
    );
  });

  it('throws when search_tools returns an error', async () => {
    engine = new MCPackEngine(tools, {});
    await expect(measureColdQueries(engine, [''], { limit: 5, sessionPrefix: 'err' })).rejects.toThrow(
      /search_tools failed/,
    );
  });
});
