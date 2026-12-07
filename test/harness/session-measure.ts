/**
 * Cold measurement helper for the Stripe MCP harness.
 *
 * Under a session handle the engine delivers each schema once; later results
 * for the same tool under that handle come back as `{ loaded: true }` with no
 * schema. A token-reduction measurement that reused one handle across queries
 * would therefore under-count every query after the first. This helper passes
 * no handle, so every query is measured cold: without a handle the v2 search
 * path returns full schemas and keeps no per-caller state (D-17-24).
 *
 * Kept free of top-level side effects so unit tests can import it (the
 * harness entry point exits early without STRIPE_SECRET_KEY).
 */

import type { MCPackEngine } from '../../src/core.js';

export interface ColdQueryMeasurement {
  query: string;
  /** Number of results returned by search_tools. */
  toolCount: number;
  /** Character count of the serialized schemas returned for this query. */
  schemaChars: number;
}

export interface ColdQueryOptions {
  limit: number;
  /** The role the queries run as. Leave it out when the engine has no roles configured. */
  role?: string;
}

/** The owner (budget key) cold queries run as. No handle is passed, so it never holds state. */
export const COLD_QUERY_OWNER = 'harness-cold';

/**
 * Run `queries` through `engine.searchTools` with no session handle, so each
 * one is measured cold. Throws if search_tools returns an error, or if any
 * result arrives without a schema (that would mean schema-delivery state
 * carried over).
 */
export async function measureColdQueries(
  engine: Pick<MCPackEngine, 'searchTools'>,
  queries: readonly string[],
  opts: ColdQueryOptions,
): Promise<ColdQueryMeasurement[]> {
  const measurements: ColdQueryMeasurement[] = [];

  for (const query of queries) {
    const callResult = await Promise.resolve(
      engine.searchTools({ query, limit: opts.limit }, { role: opts.role, owner: COLD_QUERY_OWNER }),
    );
    if (callResult.isError) {
      throw new Error(
        `search_tools failed for "${query}": ${callResult.content[0]?.text ?? '(no content)'}`,
      );
    }

    const parsed = JSON.parse(callResult.content[0]?.text ?? '{}') as {
      tools: Array<{ name: string; loaded?: boolean; schema?: object }>;
    };
    const elided = parsed.tools.filter((r) => r.schema === undefined);
    if (elided.length > 0) {
      throw new Error(
        `cold measurement for "${query}" returned ${elided.length} result(s) without a schema; session state carried over`,
      );
    }

    const schemas = parsed.tools.map((r) => r.schema);
    measurements.push({
      query,
      toolCount: parsed.tools.length,
      schemaChars: JSON.stringify(schemas).length,
    });
  }

  return measurements;
}
