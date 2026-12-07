/**
 * FU-05 surface-cost harness: the token cost of the two candidate default
 * tool surfaces (17-RESEARCH Q9, 17-PATTERNS item 32).
 *
 * - (a) `tools/list` of the `call_tool`-only surface (`search_tools` +
 *   `call_tool`), exactly as the gate sends it;
 * - (b) (a) plus every tool the caller's role can see, with full schemas;
 * - (c) (b) with names and descriptions only (deferred-loading clients);
 * - (d) per-task discovery on the `call_tool` surface: the 10-query cold
 *   aggregate of `search_tools` at detail `names`, `descriptions` and `full`
 *   (no session handle, so every query is cold);
 * - (e) break-even: how many `search_tools` calls listing must save before
 *   its extra `tools/list` cost, (b) − (a) or (c) − (a), is repaid.
 *
 * Everything runs through the real gate in-process: `assemble` builds the
 * same gate build mode serves, and `connectGate` connects an SDK 2.x client
 * to it, so (a) and (d) are the payloads a client receives. (b) and (c) are
 * not served by the gate (listing is not implemented); they are the (a)
 * payload with the role-visible tools appended in the gate's own wire form
 * (`toSdkTools`). The role-visible set is read from the gate: a tool is
 * visible when a direct call through the gate is not refused.
 *
 * Corpora: the 50-tool synthetic corpus always; the 28-tool Stripe corpus
 * only when `STRIPE_SECRET_KEY` is set (read live from the Stripe MCP, never
 * written to the report or the repository).
 *
 * The estimate is characters of serialised JSON divided by 4 (the v1.1
 * harness method); it is not a tokenizer count.
 *
 * Usage: npx tsx test/harness/surface-cost.ts
 *        STRIPE_SECRET_KEY=sk_test_xxx npx tsx test/harness/surface-cost.ts
 *
 * @since v2.0 (Phase 17)
 */

import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Tool } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../../src/backend.js';
import type { BuildToolDefinition } from '../../src/backend.js';
import type { Principal } from '../../src/contracts.js';
import { toSdkTools } from '../../src/gate.js';
import { assemble } from '../../src/serve.js';
import type { MCPackConfig, RoleConfig, ToolDefinition } from '../../src/types.js';
import { connectGate } from '../support/gate-harness.js';
import { buildSyntheticTools } from './corpus.js';
import { resolveStripeMcpVersion } from './measurement.js';

// ─── Constants ───────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPORT_NAME = 'surface-cost-report.json';
const REPORT_PATH = join(__dirname, REPORT_NAME);

/** The search limit every discovery query uses (the engine default, as in the v1.1 harnesses). */
const LIMIT = 5;

const DETAILS = ['names', 'descriptions', 'full'] as const;
type Detail = (typeof DETAILS)[number];

/** The 10-query set of `test/harness/perf-bench.ts` (lines 136–147), copied so both measure the same tasks. */
const QUERIES: readonly string[] = [
  'create a new customer record',
  'list recent invoices',
  'cancel a subscription for a buyer',
  'issue a refund on a recent payment',
  'find products with a given price',
  'set up recurring billing',
  'show all coupons',
  'create a payment intent for a charge',
  'list all webhooks configured',
  'retrieve a single invoice by id',
];

const DISCLAIMER_NOTE =
  'Numbers are character counts of serialized JSON payloads, not actual LLM tokens. Estimated tokens use a chars/4 approximation.';

const METHOD =
  'All payloads come from the real gate in-process (assemble + connectGate, SDK 2.x client over InMemoryTransport). ' +
  '(a) is the tools/list result JSON exactly as the gate sent it. (b) and (c) are (a) with the role-visible tools ' +
  'appended in the gate wire form (toSdkTools): full definitions for (b), {name, description} for (c); the ' +
  'role-visible set is every tool whose direct call through the gate is not refused. (d) runs each query once ' +
  `with no session handle (cold), limit ${LIMIT}, at each detail level; per call it counts the search_tools ` +
  'arguments JSON (what the model writes) plus the result text (what the model reads). (e) is ' +
  'ceil(((b) - (a)) / mean per-call cost at that detail level), and the same for (c). A query that returns no ' +
  'tools is a miss; it still costs a call and is counted.';

// ─── Report types ────────────────────────────────────────────────────────────

interface Size {
  chars: number;
  est_tokens: number;
}

interface DiscoveryAtDetail {
  /** Sum over the queries of arguments chars + result text chars. */
  total: Size;
  /** Mean per search_tools call. */
  per_call: Size;
  /** Tools returned per query, in query order. */
  results_per_query: number[];
  misses: number;
}

interface RoleReport {
  role: string;
  visible_tool_count: number;
  /** (a) */
  call_tool_only_list: Size;
  /** (b) */
  listed_full_list: Size;
  /** (c) */
  listed_names_descriptions_list: Size;
  /** (b) − (a) and (c) − (a) */
  listing_extra: { full: Size; names_descriptions: Size };
  /** (d) */
  discovery: Record<Detail, DiscoveryAtDetail>;
  /** (e): search_tools calls listing must save to repay its extra tools/list cost. */
  break_even_calls: {
    full_listing: Record<Detail, number>;
    names_descriptions_listing: Record<Detail, number>;
  };
}

interface CorpusReport {
  tool_count: number;
  roles_definition: string;
  roles: Record<string, RoleReport>;
}

interface SurfaceCostReport {
  generated_at: string;
  estimate: 'chars/4';
  method: string;
  queries: readonly string[];
  limit: number;
  corpora: { synthetic50: CorpusReport; stripe?: CorpusReport & { stripe_mcp_package: string } };
  stripe_status: 'measured' | 'skipped';
  stripe_skipped_reason?: string;
  note: string;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function size(chars: number): Size {
  return { chars, est_tokens: Math.ceil(chars / 4) };
}

function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  if (first?.type !== 'text' || typeof first.text !== 'string') throw new Error('search_tools returned no text block');
  return first.text;
}

/** Build-mode tools with a no-op handler each: the harness measures payloads, not tools. */
function withNoopHandlers(tools: readonly Tool[]): BuildToolDefinition[] {
  return tools.map((tool) => ({ ...(tool as ToolDefinition), handler: () => 'ok' }));
}

// ─── Measurement ─────────────────────────────────────────────────────────────

async function measureRole(tools: readonly Tool[], roles: RoleConfig, role: string): Promise<RoleReport> {
  const { backend, toolDefinitions } = createBuildBackend(withNoopHandlers(tools));
  const config: MCPackConfig = { roles, defaultRole: role };
  const assembled = assemble(config, {
    backend,
    toolDefinitions,
    serverInfo: { name: 'surface-cost', version: '0.0.0' },
  });
  const principal: Principal | undefined = assembled.runtime.staticPrincipal;
  if (principal === undefined) throw new Error('no static principal for the role');
  const client = await connectGate(assembled.gate, principal);
  try {
    // (a): the call_tool-only tools/list, as sent.
    const listed = await client.listTools();
    const listJson = client.lastResultJson();
    if (listJson === undefined) throw new Error('no tools/list result captured');
    const names = listed.map((t) => t.name).join(',');
    if (names !== 'search_tools,call_tool') throw new Error(`unexpected default surface: ${names}`);

    // The role-visible set, from the gate itself: a direct call that is not refused.
    const visible: ToolDefinition[] = [];
    for (const def of toolDefinitions) {
      const result = await client.callTool(def.name, {});
      const refused = result.isError === true && textOf(result) === `Unknown tool: ${def.name}`;
      if (!refused) visible.push(def);
    }

    const base = JSON.parse(listJson) as { tools: unknown[] };
    const listedFull = JSON.stringify({ ...base, tools: [...base.tools, ...toSdkTools(visible)] });
    const listedLight = JSON.stringify({
      ...base,
      tools: [...base.tools, ...visible.map((t) => ({ name: t.name, description: t.description }))],
    });

    // (d): cold discovery per detail level.
    const discovery = {} as Record<Detail, DiscoveryAtDetail>;
    for (const detail of DETAILS) {
      let total = 0;
      let misses = 0;
      const resultsPerQuery: number[] = [];
      for (const query of QUERIES) {
        const args = { query, limit: LIMIT, detail };
        const result = await client.callTool('search_tools', args);
        if (result.isError === true) throw new Error(`search_tools failed for "${query}": ${textOf(result)}`);
        const text = textOf(result);
        const parsed = JSON.parse(text) as { tools: Array<{ name: string; schema?: unknown; loaded?: boolean }> };
        if (detail === 'full' && parsed.tools.some((t) => t.schema === undefined)) {
          throw new Error(`cold query "${query}" returned a result without a schema; state carried over`);
        }
        resultsPerQuery.push(parsed.tools.length);
        if (parsed.tools.length === 0) misses++;
        total += JSON.stringify(args).length + text.length;
      }
      discovery[detail] = {
        total: size(total),
        per_call: size(Math.round(total / QUERIES.length)),
        results_per_query: resultsPerQuery,
        misses,
      };
    }

    const a = listJson.length;
    const extraFull = listedFull.length - a;
    const extraLight = listedLight.length - a;
    const breakEven = (extra: number) =>
      Object.fromEntries(
        DETAILS.map((d) => [d, Math.ceil(extra / (discovery[d].total.chars / QUERIES.length))]),
      ) as Record<Detail, number>;

    return {
      role,
      visible_tool_count: visible.length,
      call_tool_only_list: size(a),
      listed_full_list: size(listedFull.length),
      listed_names_descriptions_list: size(listedLight.length),
      listing_extra: { full: size(extraFull), names_descriptions: size(extraLight) },
      discovery,
      break_even_calls: { full_listing: breakEven(extraFull), names_descriptions_listing: breakEven(extraLight) },
    };
  } finally {
    await client.close();
    assembled.handle.destroy();
  }
}

async function measureCorpus(tools: readonly Tool[], roles: RoleConfig, rolesDefinition: string): Promise<CorpusReport> {
  const out: Record<string, RoleReport> = {};
  for (const role of Object.keys(roles)) out[role] = await measureRole(tools, roles, role);
  return { tool_count: tools.length, roles_definition: rolesDefinition, roles: out };
}

// ─── Corpora and roles ───────────────────────────────────────────────────────

/** Synthetic roles: all tools; a support role (8 tools); a billing role (half the resources, 26 tools). */
function syntheticRoles(tools: readonly Tool[]): { roles: RoleConfig; definition: string } {
  const has = (resources: readonly string[]) =>
    tools.map((t) => t.name).filter((n) => resources.some((r) => n.endsWith(`_${r}`)));
  const narrow = has(['customer', 'invoice', 'refund', 'payment']);
  const mid = has([
    'customer', 'invoice', 'subscription', 'payment', 'product', 'price', 'refund',
    'coupon', 'transfer', 'payout', 'charge', 'dispute', 'session',
  ]);
  return {
    roles: { all: { tools: '*' }, narrow: { tools: narrow }, mid: { tools: mid } },
    definition:
      "all: '*'; narrow: create_/list_ of customer, invoice, refund, payment; " +
      'mid: create_/list_ of the first 13 corpus resources (customer to session)',
  };
}

/** Stripe roles: tool names are not known in advance, so by list order: the first 7, and the first half. */
function stripeRoles(tools: readonly Tool[]): { roles: RoleConfig; definition: string } {
  const names = tools.map((t) => t.name);
  return {
    roles: {
      all: { tools: '*' },
      narrow: { tools: names.slice(0, Math.min(7, names.length)) },
      mid: { tools: names.slice(0, Math.ceil(names.length / 2)) },
    },
    definition: "all: '*'; narrow: the first 7 tools in list order; mid: the first half in list order",
  };
}

/** Read the Stripe MCP tool list with the SDK 1.x stdio client, as stripe-harness.ts does. */
async function readStripeTools(key: string): Promise<{ tools: Tool[]; pkg: string }> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const pkg = `@stripe/mcp@${resolveStripeMcpVersion(process.env)}`;
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['-y', pkg],
    env: { ...process.env, STRIPE_SECRET_KEY: key } as Record<string, string>,
  });
  const client = new Client({ name: 'mcpack-surface-cost', version: '0.1.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    return { tools: tools as Tool[], pkg };
  } finally {
    await client.close().catch(() => undefined);
  }
}

// ─── Console output ──────────────────────────────────────────────────────────

function printCorpus(label: string, corpus: CorpusReport): void {
  console.log(`=== ${label} (${corpus.tool_count} tools) ===`);
  for (const r of Object.values(corpus.roles)) {
    console.log(`role ${r.role}: ${r.visible_tool_count} visible tools`);
    console.log(`  (a) call_tool-only tools/list: ${r.call_tool_only_list.chars} chars (~${r.call_tool_only_list.est_tokens} tok)`);
    console.log(`  (b) + visible, full schemas:   ${r.listed_full_list.chars} chars (~${r.listed_full_list.est_tokens} tok)`);
    console.log(`  (c) + visible, names+desc:     ${r.listed_names_descriptions_list.chars} chars (~${r.listed_names_descriptions_list.est_tokens} tok)`);
    for (const d of DETAILS) {
      const x = r.discovery[d];
      console.log(
        `  (d) ${d.padEnd(12)} 10-query total ${x.total.chars} chars (~${x.total.est_tokens} tok), per call ~${x.per_call.est_tokens} tok, misses ${x.misses}`,
      );
    }
    console.log(
      `  (e) break-even calls, full listing: names ${r.break_even_calls.full_listing.names}, descriptions ${r.break_even_calls.full_listing.descriptions}, full ${r.break_even_calls.full_listing.full}`,
    );
    console.log(
      `      break-even calls, names+desc listing: names ${r.break_even_calls.names_descriptions_listing.names}, descriptions ${r.break_even_calls.names_descriptions_listing.descriptions}, full ${r.break_even_calls.names_descriptions_listing.full}`,
    );
  }
  console.log('');
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const synthetic = buildSyntheticTools(50);
  const sRoles = syntheticRoles(synthetic);
  const synthetic50 = await measureCorpus(synthetic, sRoles.roles, sRoles.definition);
  printCorpus('Synthetic corpus', synthetic50);

  const report: SurfaceCostReport = {
    generated_at: new Date().toISOString(),
    estimate: 'chars/4',
    method: METHOD,
    queries: QUERIES,
    limit: LIMIT,
    corpora: { synthetic50 },
    stripe_status: 'skipped',
    note: DISCLAIMER_NOTE,
  };

  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    console.log('Stripe corpus skipped: STRIPE_SECRET_KEY not set');
    report.stripe_skipped_reason = 'STRIPE_SECRET_KEY not set';
  } else {
    const { tools, pkg } = await readStripeTools(key);
    const r = stripeRoles(tools);
    const stripe = await measureCorpus(tools, r.roles, r.definition);
    printCorpus('Stripe corpus', stripe);
    report.corpora.stripe = { ...stripe, stripe_mcp_package: pkg };
    report.stripe_status = 'measured';
  }

  console.log(`Note: ${DISCLAIMER_NOTE}`);
  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
  console.log(`Report written to test/harness/${REPORT_NAME}`);
}

main().catch((err: unknown) => {
  console.error('Surface-cost harness failed:', err);
  process.exit(1);
});
