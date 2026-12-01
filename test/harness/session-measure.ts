/**
 * Cold-session measurement helper for the Stripe MCP harness.
 *
 * The engine delivers each schema once per session; later results for the
 * same tool in the same session come back as `{ loaded: true }` with no
 * schema. A token-reduction measurement that reuses one session across
 * queries therefore under-counts every query after the first. This helper
 * runs each query in its own fresh session so every query is measured cold.
 *
 * Kept free of top-level side effects so unit tests can import it (the
 * harness entry point exits early without STRIPE_SECRET_KEY).
 */

import type { MCPackEngine } from '../../src/core.js';

export interface ColdQueryMeasurement {
  query: string;
  /** Session id used for this query; unique per query. */
  sessionId: string;
  /** Number of results returned by search_tools. */
  toolCount: number;
  /** Character count of the serialized schemas returned for this query. */
  schemaChars: number;
}

export interface ColdQueryOptions {
  limit: number;
  /** Prefix for the per-query session ids, e.g. 'harness-hybrid'. */
  sessionPrefix: string;
}

/** Session id for the query at `index`. Distinct for every index. */
export function coldSessionId(prefix: string, index: number): string {
  return `${prefix}-q${index}`;
}

/**
 * Run `queries` through `engine.handleSearchTools`, one fresh session per
 * query. Throws if search_tools returns an error, or if any result arrives
 * without a schema (that would mean session state carried over).
 */
export async function measureColdQueries(
  engine: Pick<MCPackEngine, 'handleSearchTools'>,
  queries: readonly string[],
  opts: ColdQueryOptions,
): Promise<ColdQueryMeasurement[]> {
  const measurements: ColdQueryMeasurement[] = [];

  for (const [index, query] of queries.entries()) {
    const sessionId = coldSessionId(opts.sessionPrefix, index);
    const callResult = await Promise.resolve(
      engine.handleSearchTools({ query, limit: opts.limit }, sessionId),
    );
    if (callResult.isError) {
      throw new Error(
        `search_tools failed for "${query}": ${callResult.content[0]?.text ?? '(no content)'}`,
      );
    }

    const parsed = JSON.parse(callResult.content[0]?.text ?? '{}') as {
      tools: Array<{ name: string; loaded: boolean; schema?: object }>;
    };
    const elided = parsed.tools.filter((r) => r.schema === undefined);
    if (elided.length > 0) {
      throw new Error(
        `cold-session measurement for "${query}" returned ${elided.length} result(s) without a schema; session state carried over`,
      );
    }

    const schemas = parsed.tools.map((r) => r.schema);
    measurements.push({
      query,
      sessionId,
      toolCount: parsed.tools.length,
      schemaChars: JSON.stringify(schemas).length,
    });
  }

  return measurements;
}
