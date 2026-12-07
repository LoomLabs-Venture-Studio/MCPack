/**
 * Stripe MCP Integration Harness
 *
 * Connects to the Stripe MCP server through a pinned @stripe/mcp proxy,
 * retrieves all tool schemas (vanilla), runs the representative queries
 * through MCPack's engine (one fresh session per query, so each query is
 * measured cold), and produces a JSON report + console summary showing the
 * character count and estimated token reduction.
 *
 * A query that returns no tools is a search miss, not a saving: it is listed
 * under `misses` and excluded from the aggregate.
 *
 * Usage: STRIPE_SECRET_KEY=sk_test_xxx npm run harness
 *        STRIPE_MCP_VERSION=0.3.4 STRIPE_SECRET_KEY=sk_test_xxx npm run harness
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { MCPackEngine } from '../../src/core.js';
import { measureColdQueries } from './session-measure.js';
import {
  resolveStripeMcpVersion,
  scoreQueries,
  toolSurface,
  type ScoredQueries,
  type ToolSurface,
} from './measurement.js';
// Phase 10 (additive — Plan 10-01): hybrid measurement uses the adapter via
// dynamic import inside measureHybrid() to keep the keyword-only path
// runnable when the adapter or @huggingface/transformers is not installed
// in the local environment (e.g. a worktree without `npm install` in
// packages/mcpack-embeddings/). Gate 1 + Gate 3 REVISED —
// DEC-v11-10-05 excludes test/harness/ from the adapter-isolation grep.
import { writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── Interfaces ──────────────────────────────────────────────────────────────

interface HarnessReport {
  generated_at: string;
  /** What was measured: which proxy, which hosted server, which tool surface, and how. */
  measurement: {
    stripe_mcp_package: string;
    stripe_mcp_server: { name: string; version: string } | null;
    tool_surface: ToolSurface;
    method: string;
  };
  stripe_tool_count: number;
  queries: ScoredQueries['queries'];
  misses: ScoredQueries['misses'];
  aggregate: ScoredQueries['aggregate'];
  hybrid_status: 'measured' | 'skipped';
  /** Why the hybrid block is missing, when hybrid_status is 'skipped'. */
  hybrid_skipped_reason?: string;
  // Phase 10 (additive — Plan 10-01): hybrid measurement block, present only
  // when hybrid_status is 'measured'.
  hybrid?: ScoredQueries & { index_build_ms: number };
  note: string;
}

// ─── API Key Check (D-10) ────────────────────────────────────────────────────

const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_API_KEY;

if (!STRIPE_KEY) {
  console.log('STRIPE_SECRET_KEY not set. Skipping Stripe MCP harness.');
  console.log('Set STRIPE_SECRET_KEY to run: STRIPE_SECRET_KEY=sk_test_xxx npm run harness');
  process.exit(0);
}

// ─── Constants ───────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPORT_PATH = join(__dirname, 'report.json');

const LIMIT = 5;

const METHOD =
  `Each query runs through MCPackEngine.handleSearchTools in its own fresh session (cold), limit ${LIMIT}. ` +
  'Vanilla = the full serialized tools/list payload; MCPack = the serialized schemas search_tools returned. ' +
  'Queries that return no tools are misses and are excluded from the aggregate.';

const DISCLAIMER_NOTE =
  'Numbers are character counts of serialized JSON payloads, not actual LLM tokens. Estimated tokens use a chars/4 approximation. ' +
  'Figures are comparable across runs only when measurement.tool_surface.payload_sha256 matches.';

// Queries spanning 5 different Stripe API domains (D-09)
const queries = [
  'create a payment',
  'manage customers',
  'subscription billing',
  'issue refund',
  'list invoices',
];

// ─── Console output ──────────────────────────────────────────────────────────

function printScored(label: string, scored: ScoredQueries): void {
  for (const r of scored.queries) {
    console.log(`${label}Query: "${r.query}"`);
    console.log(`  Tools: ${r.vanilla_tool_count} vanilla -> ${r.mcpack_tool_count} MCPack`);
    console.log(`  Chars: ${r.vanilla_chars} -> ${r.mcpack_chars} (${r.char_reduction_pct}% reduction)`);
    console.log(`  Est. tokens: ${r.estimated_tokens_vanilla} -> ${r.estimated_tokens_mcpack} (saved ~${r.estimated_tokens_saved})\n`);
  }
  for (const m of scored.misses) {
    console.log(`${label}MISS: "${m.query}" (${m.reason}); excluded from the aggregate\n`);
  }
  const a = scored.aggregate;
  const total = scored.queries.length + scored.misses.length;
  if (!a) {
    console.log(`No aggregate: all ${total} queries missed.\n`);
    return;
  }
  console.log(`Queries measured: ${a.queries_measured} of ${total} (${scored.misses.length} missed)`);
  console.log(`Total chars: ${a.total_vanilla_chars} -> ${a.total_mcpack_chars}`);
  console.log(`Overall reduction: ${a.overall_reduction_pct}%`);
  console.log(`Total est. tokens saved: ${a.total_estimated_tokens_saved}\n`);
}

// ─── Phase 10 (Plan 10-01): hybrid measurement helper ──────────────────────

/**
 * Run the same `queries` against an MCPackEngine with hybrid ranking enabled,
 * one fresh session per query. Throws on adapter/MiniLM failure; the caller
 * records the hybrid block as skipped.
 */
async function measureHybrid(
  tools: Tool[],
  vanillaChars: number,
): Promise<NonNullable<HarnessReport['hybrid']>> {
  console.log('--- Hybrid measurement (MiniLM) ---');
  console.log('Loading MiniLM provider (first run downloads ~90MB)...');
  // Dynamic import — keeps the keyword path runnable even when the adapter or
  // @huggingface/transformers is absent from the local env.
  type AdapterModule = {
    createMiniLMProvider: (opts?: { model?: string; cacheDir?: string }) => Promise<
      (texts: string[]) => Promise<number[][]>
    >;
  };
  const adapter: AdapterModule = await import('../../packages/mcpack-embeddings/src/index.js');
  const provider = await adapter.createMiniLMProvider();

  const buildStart = Date.now();
  const engine = new MCPackEngine(tools, { embeddings: { provider } });

  // Wait for hasVectors() — internal API accessed via narrow type cast for
  // offline measurement (harness convention).
  const hasVectors = () =>
    (engine as unknown as { hasVectors(): boolean }).hasVectors();
  const buildTimeoutMs = 300_000;
  const pollStart = Date.now();
  while (!hasVectors()) {
    if (Date.now() - pollStart > buildTimeoutMs) {
      throw new Error(`Hybrid index build did not complete within ${buildTimeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const indexBuildMs = Date.now() - buildStart;
  console.log(`Hybrid index built in ${indexBuildMs}ms\n`);

  try {
    const measurements = await measureColdQueries(engine, queries, {
      limit: LIMIT,
      sessionPrefix: 'harness-hybrid',
    });
    const scored = scoreQueries(measurements, { toolCount: tools.length, chars: vanillaChars });
    printScored('Hybrid ', scored);
    return { ...scored, index_build_ms: indexBuildMs };
  } finally {
    engine.destroy();
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const stripeMcpVersion = resolveStripeMcpVersion(process.env);
  const stripeMcpPackage = `@stripe/mcp@${stripeMcpVersion}`;

  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['-y', stripeMcpPackage],
    env: { ...process.env, STRIPE_SECRET_KEY: STRIPE_KEY! },
  });
  const client = new Client({ name: 'mcpack-harness', version: '0.1.0' });

  // Safety net for cleanup (Pitfall 1)
  let closed = false;
  const cleanup = () => {
    if (!closed) {
      closed = true;
      client.close().catch(() => {});
    }
  };
  process.on('exit', cleanup);

  try {
    // Connect and get vanilla tools
    await client.connect(transport);
    const { tools } = await client.listTools();
    const server = client.getServerVersion();

    const vanillaPayload = JSON.stringify(tools);
    const vanillaChars = vanillaPayload.length;
    const surface = toolSurface(tools, vanillaPayload);

    console.log('=== MCPack Token Reduction Report ===\n');
    console.log(`Stripe MCP proxy: ${stripeMcpPackage}`);
    console.log(`Stripe MCP server: ${server ? `${server.name} ${server.version}` : 'unknown'}`);
    console.log(`Stripe MCP tools discovered: ${tools.length}`);
    console.log(`Tool surface sha256: ${surface.payload_sha256}\n`);

    // Keyword measurement: the engine without embeddings, one fresh session per query.
    const keywordEngine = new MCPackEngine(tools as Tool[], {});
    let keyword: ScoredQueries;
    try {
      const measurements = await measureColdQueries(keywordEngine, queries, {
        limit: LIMIT,
        sessionPrefix: 'harness-keyword',
      });
      keyword = scoreQueries(measurements, { toolCount: tools.length, chars: vanillaChars });
    } finally {
      keywordEngine.destroy();
    }

    console.log('--- Keyword measurement ---');
    printScored('', keyword);
    console.log(`Note: ${DISCLAIMER_NOTE}\n`);

    // ─── Phase 10 (Plan 10-01): hybrid measurement block ──────────────────
    let hybridBlock: HarnessReport['hybrid'] = undefined;
    let hybridSkippedReason: string | undefined;
    try {
      hybridBlock = await measureHybrid(tools as Tool[], vanillaChars);
    } catch (err: unknown) {
      hybridSkippedReason = err instanceof Error ? err.message : String(err);
      console.log(`Hybrid measurement SKIPPED: ${hybridSkippedReason}`);
      if (/Cannot find (package|module)/.test(hybridSkippedReason)) {
        console.log(
          'The hybrid block needs the optional adapter\'s dependencies: ' +
            '(cd packages/mcpack-embeddings && npm install --no-package-lock --legacy-peer-deps)',
        );
      }
      console.log('The report has no hybrid block (hybrid_status: "skipped").\n');
    }

    // Build and write report (D-11, D-12, D-16, D-17 + Phase 10 additive hybrid block)
    const report: HarnessReport = {
      generated_at: new Date().toISOString(),
      measurement: {
        stripe_mcp_package: stripeMcpPackage,
        stripe_mcp_server: server ? { name: server.name, version: server.version } : null,
        tool_surface: surface,
        method: METHOD,
      },
      stripe_tool_count: tools.length,
      queries: keyword.queries,
      misses: keyword.misses,
      aggregate: keyword.aggregate,
      hybrid_status: hybridBlock ? 'measured' : 'skipped',
      ...(hybridSkippedReason ? { hybrid_skipped_reason: hybridSkippedReason } : {}),
      ...(hybridBlock ? { hybrid: hybridBlock } : {}),
      note: DISCLAIMER_NOTE,
    };

    await writeFile(REPORT_PATH, JSON.stringify(report, null, 2), 'utf-8');
    console.log(`Report written to ${REPORT_PATH}`);
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error('Harness failed:', err);
  process.exit(1);
});
