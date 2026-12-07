/**
 * Pure helpers for the Stripe MCP harness: which @stripe/mcp version to run,
 * how to score per-query measurements, and how to identify the tool surface a
 * run measured.
 *
 * Kept free of top-level side effects so unit tests can import it (the
 * harness entry point exits early without STRIPE_SECRET_KEY).
 */

import { createHash } from 'node:crypto';
import type { ColdQueryMeasurement } from './session-measure.js';

// ─── @stripe/mcp version pin ─────────────────────────────────────────────────

/**
 * The @stripe/mcp version the harness runs unless STRIPE_MCP_VERSION overrides
 * it. 0.3.1 was the latest release on 2026-03-22, when the v1.0 figure (28
 * tools) was measured; 0.3.2 was published on 2026-03-23.
 *
 * @stripe/mcp is a local stdio proxy to Stripe's hosted MCP server
 * (https://mcp.stripe.com). The pin fixes the proxy code, not the tool list:
 * the hosted server decides which tools exist. Every report therefore records
 * the hosted server's identity and a fingerprint of the tool list, and two
 * runs are comparable only when their fingerprints match.
 */
export const DEFAULT_STRIPE_MCP_VERSION = '0.3.1';

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * The @stripe/mcp version to run: STRIPE_MCP_VERSION if set, else the default.
 * Only an exact version is accepted, so a tag such as "latest" cannot undo the pin.
 */
export function resolveStripeMcpVersion(env: Record<string, string | undefined>): string {
  const requested = env.STRIPE_MCP_VERSION;
  if (requested === undefined || requested === '') return DEFAULT_STRIPE_MCP_VERSION;
  if (!EXACT_VERSION.test(requested)) {
    throw new Error(
      `STRIPE_MCP_VERSION must be an exact version such as 0.3.4, not ${JSON.stringify(requested)}`,
    );
  }
  return requested;
}

// ─── Tool surface fingerprint ────────────────────────────────────────────────

export interface ToolSurface {
  tool_count: number;
  /** Tool names, sorted. */
  tool_names: string[];
  /** SHA-256 of the serialized tools/list payload the vanilla figure is based on. */
  payload_sha256: string;
}

export function toolSurface(tools: ReadonlyArray<{ name: string }>, vanillaPayload: string): ToolSurface {
  return {
    tool_count: tools.length,
    tool_names: tools.map((t) => t.name).sort(),
    payload_sha256: createHash('sha256').update(vanillaPayload).digest('hex'),
  };
}

// ─── Scoring ─────────────────────────────────────────────────────────────────

export interface QueryResult {
  query: string;
  vanilla_tool_count: number;
  mcpack_tool_count: number;
  vanilla_chars: number;
  mcpack_chars: number;
  char_reduction_pct: number;
  estimated_tokens_vanilla: number;
  estimated_tokens_mcpack: number;
  estimated_tokens_saved: number;
}

/** A query for which search_tools returned no tools. Not a saving: excluded from the aggregate. */
export interface MissResult {
  query: string;
  reason: string;
}

export interface AggregateResult {
  queries_measured: number;
  total_vanilla_chars: number;
  total_mcpack_chars: number;
  overall_reduction_pct: number;
  total_estimated_tokens_vanilla: number;
  total_estimated_tokens_mcpack: number;
  total_estimated_tokens_saved: number;
}

export interface ScoredQueries {
  /** Queries that returned at least one tool. */
  queries: QueryResult[];
  /** Queries that returned no tools, listed separately. */
  misses: MissResult[];
  /** Totals over `queries` only; null when every query missed. */
  aggregate: AggregateResult | null;
}

const pct = (part: number, whole: number) => parseFloat(((1 - part / whole) * 100).toFixed(1));

/**
 * Score cold per-query measurements against the vanilla tools/list payload.
 * A query that returned no tools is a search miss, not a 100% saving: it is
 * listed in `misses` and left out of `aggregate`.
 */
export function scoreQueries(
  measurements: readonly ColdQueryMeasurement[],
  vanilla: { toolCount: number; chars: number },
): ScoredQueries {
  const queries: QueryResult[] = [];
  const misses: MissResult[] = [];

  for (const m of measurements) {
    if (m.toolCount === 0) {
      misses.push({
        query: m.query,
        reason: `search_tools returned no tools: nothing in the ${vanilla.toolCount}-tool surface matched the query`,
      });
      continue;
    }
    const tokensVanilla = Math.ceil(vanilla.chars / 4);
    const tokensMcpack = Math.ceil(m.schemaChars / 4);
    queries.push({
      query: m.query,
      vanilla_tool_count: vanilla.toolCount,
      mcpack_tool_count: m.toolCount,
      vanilla_chars: vanilla.chars,
      mcpack_chars: m.schemaChars,
      char_reduction_pct: pct(m.schemaChars, vanilla.chars),
      estimated_tokens_vanilla: tokensVanilla,
      estimated_tokens_mcpack: tokensMcpack,
      estimated_tokens_saved: tokensVanilla - tokensMcpack,
    });
  }

  if (queries.length === 0) return { queries, misses, aggregate: null };

  const sum = (pick: (q: QueryResult) => number) => queries.reduce((s, q) => s + pick(q), 0);
  const totalVanillaChars = sum((q) => q.vanilla_chars);
  const totalMcpackChars = sum((q) => q.mcpack_chars);
  const totalTokensVanilla = sum((q) => q.estimated_tokens_vanilla);
  const totalTokensMcpack = sum((q) => q.estimated_tokens_mcpack);

  return {
    queries,
    misses,
    aggregate: {
      queries_measured: queries.length,
      total_vanilla_chars: totalVanillaChars,
      total_mcpack_chars: totalMcpackChars,
      overall_reduction_pct: pct(totalMcpackChars, totalVanillaChars),
      total_estimated_tokens_vanilla: totalTokensVanilla,
      total_estimated_tokens_mcpack: totalTokensMcpack,
      total_estimated_tokens_saved: totalTokensVanilla - totalTokensMcpack,
    },
  };
}
