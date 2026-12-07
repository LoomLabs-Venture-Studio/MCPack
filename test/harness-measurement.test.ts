import { describe, it, expect, afterEach } from 'vitest';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { MCPackEngine } from '../src/core.js';
import { measureColdQueries, type ColdQueryMeasurement } from './harness/session-measure.js';
import {
  DEFAULT_STRIPE_MCP_VERSION,
  resolveStripeMcpVersion,
  scoreQueries,
  toolSurface,
} from './harness/measurement.js';

// Covers the Stripe harness measurement rules for v1.1.1: the @stripe/mcp
// pin, the tool-surface fingerprint, and scoring a zero-result query as a
// miss rather than a 100% saving.

describe('resolveStripeMcpVersion', () => {
  it('defaults to 0.3.1, the release current when the v1.0 figure was measured', () => {
    expect(DEFAULT_STRIPE_MCP_VERSION).toBe('0.3.1');
    expect(resolveStripeMcpVersion({})).toBe('0.3.1');
    expect(resolveStripeMcpVersion({ STRIPE_MCP_VERSION: '' })).toBe('0.3.1');
  });

  it.each(['0.3.4', '1.0.0', '1.2.3-beta.1'])('accepts the exact version %s', (v) => {
    expect(resolveStripeMcpVersion({ STRIPE_MCP_VERSION: v })).toBe(v);
  });

  it.each(['latest', '^0.3.1', '0.3', '0.3.1 --api-key=x', 'v0.3.1'])('refuses %j', (v) => {
    expect(() => resolveStripeMcpVersion({ STRIPE_MCP_VERSION: v })).toThrow(
      'STRIPE_MCP_VERSION must be an exact version',
    );
  });
});

describe('toolSurface', () => {
  const tools = [{ name: 'list_invoices' }, { name: 'create_customer' }];

  it('records the count, the sorted names and a SHA-256 of the payload', () => {
    const surface = toolSurface(tools, JSON.stringify(tools));
    expect(surface.tool_count).toBe(2);
    expect(surface.tool_names).toEqual(['create_customer', 'list_invoices']);
    expect(surface.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives the same fingerprint for the same payload and a different one otherwise', () => {
    const a = toolSurface(tools, JSON.stringify(tools));
    const b = toolSurface(tools, JSON.stringify(tools));
    const c = toolSurface(tools, JSON.stringify([...tools, { name: 'create_refund' }]));
    expect(b.payload_sha256).toBe(a.payload_sha256);
    expect(c.payload_sha256).not.toBe(a.payload_sha256);
  });
});

describe('scoreQueries', () => {
  const m = (query: string, toolCount: number, schemaChars: number): ColdQueryMeasurement => ({
    query,
    sessionId: `s-${query}`,
    toolCount,
    schemaChars,
  });

  // Per-query figures from the 2026-12-06 run against the 9-tool surface, which
  // reported 55.0% because "issue refund" (0 tools) was scored as a 100% saving.
  const NINE_TOOL_RUN = [
    m('create a payment', 5, 20440),
    m('manage customers', 2, 4274),
    m('subscription billing', 2, 13484),
    m('issue refund', 0, 2),
    m('list invoices', 5, 19044),
  ];
  const NINE_TOOL_VANILLA = { toolCount: 9, chars: 25441 };

  it('lists a zero-result query as a miss and leaves it out of the aggregate', () => {
    const scored = scoreQueries(NINE_TOOL_RUN, NINE_TOOL_VANILLA);

    expect(scored.misses).toEqual([
      {
        query: 'issue refund',
        reason: 'search_tools returned no tools: nothing in the 9-tool surface matched the query',
      },
    ]);
    expect(scored.queries.map((q) => q.query)).toEqual([
      'create a payment',
      'manage customers',
      'subscription billing',
      'list invoices',
    ]);
    expect(scored.aggregate).toMatchObject({
      queries_measured: 4,
      total_vanilla_chars: 4 * 25441,
      total_mcpack_chars: 20440 + 4274 + 13484 + 19044,
    });
    // Not the 55.0% the miss inflated it to.
    expect(scored.aggregate!.overall_reduction_pct).toBe(
      parseFloat(((1 - 57242 / 101764) * 100).toFixed(1)),
    );
    expect(scored.aggregate!.overall_reduction_pct).toBeLessThan(55);
  });

  it('scores each measured query against the full vanilla payload', () => {
    const [first] = scoreQueries(NINE_TOOL_RUN, NINE_TOOL_VANILLA).queries;
    expect(first).toEqual({
      query: 'create a payment',
      vanilla_tool_count: 9,
      mcpack_tool_count: 5,
      vanilla_chars: 25441,
      mcpack_chars: 20440,
      char_reduction_pct: 19.7,
      estimated_tokens_vanilla: Math.ceil(25441 / 4),
      estimated_tokens_mcpack: Math.ceil(20440 / 4),
      estimated_tokens_saved: Math.ceil(25441 / 4) - Math.ceil(20440 / 4),
    });
  });

  it('has no misses and aggregates every query when all of them return tools', () => {
    const scored = scoreQueries([m('a', 1, 100), m('b', 2, 300)], { toolCount: 4, chars: 1000 });
    expect(scored.misses).toEqual([]);
    expect(scored.aggregate).toMatchObject({
      queries_measured: 2,
      total_vanilla_chars: 2000,
      total_mcpack_chars: 400,
      overall_reduction_pct: 80,
    });
  });

  it('has no aggregate when every query missed', () => {
    const scored = scoreQueries([m('a', 0, 2), m('b', 0, 2)], { toolCount: 4, chars: 1000 });
    expect(scored.queries).toEqual([]);
    expect(scored.misses).toHaveLength(2);
    expect(scored.aggregate).toBeNull();
  });
});

describe('harness measurement end to end with a real engine', () => {
  let engine: MCPackEngine;

  afterEach(() => {
    engine?.destroy();
  });

  const tool = (name: string, description: string): Tool => ({
    name,
    description,
    inputSchema: { type: 'object' as const, properties: { customer_id: { type: 'string' } } },
  });

  it('a query that matches no tool becomes a miss, measured cold', async () => {
    const tools = [tool('create_customer', 'Create a customer'), tool('list_invoices', 'List invoices')];
    engine = new MCPackEngine(tools, {});
    const payload = JSON.stringify(tools);

    const measurements = await measureColdQueries(engine, ['list invoices', 'issue refund'], {
      limit: 5,
      sessionPrefix: 'e2e',
    });
    const scored = scoreQueries(measurements, { toolCount: tools.length, chars: payload.length });

    expect(scored.queries.map((q) => q.query)).toEqual(['list invoices']);
    expect(scored.misses.map((q) => q.query)).toEqual(['issue refund']);
    expect(scored.aggregate!.queries_measured).toBe(1);
  });
});
