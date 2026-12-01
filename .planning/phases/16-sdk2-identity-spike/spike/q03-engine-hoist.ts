/**
 * Q3: How do we build the engine once when createMcpHandler builds a new
 * server per request?
 *
 * Runs the unmodified v1.1 engine (repo root dist/core.js; run `npm run build`
 * at the repo root first) inside SDK 2.4.0 servers and compares:
 *   A. engine hoisted: built once, captured by the per-request factory
 *   B. engine inside the factory: rebuilt for every HTTP request
 * with a simulated 1,210 ms semantic index build (the measured MiniLM figure
 * from the stateless assessment) to show the cost, plus the keyword-only build.
 *
 * Also reproduces the v1.1 session bug on SDK 2: on 2026-07-28 two different
 * clients share one '__stdio__' bucket, so client B is told {loaded:true}.
 *
 * Writes results/q03-engine-hoist.json.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { buildSyntheticTools, summarize } from './src/corpus.ts';

const { MCPackEngine } = await import(new URL('../../../../dist/core.js', import.meta.url).href);

const tools = buildSyntheticTools(50);
const SIMULATED_SEMANTIC_BUILD_MS = 1210;
const slowProvider = async (texts: string[]) => {
  await new Promise((r) => setTimeout(r, SIMULATED_SEMANTIC_BUILD_MS));
  return texts.map((t) => Array.from({ length: 8 }, (_, i) => ((t.charCodeAt(i % t.length) % 13) + 1) / 13));
};

function serverFor(engine: any): Server {
  const s = new Server({ name: 'q03', version: '0' }, { capabilities: { tools: {} } });
  s.setRequestHandler('tools/list', async () => engine.handleToolsList());
  s.setRequestHandler('tools/call', async (req: any, ctx: ServerContext) => {
    if (req.params.name === 'search_tools') return engine.handleSearchTools(req.params.arguments ?? {}, ctx.sessionId);
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  return s;
}

async function serve(factory: () => Server | Promise<Server>) {
  const handler = createMcpHandler(factory);
  const http = createServer(toNodeHandler(handler));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const url = new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`);
  return { url, close: async () => { await handler.close(); http.close(); } };
}

const modern = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as any;

async function timedSearches(url: URL, n: number, label: string) {
  const client = new Client({ name: label, version: '1' }, modern);
  await client.connect(new StreamableHTTPClientTransport(url));
  const samples: number[] = [];
  let last: any;
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    last = await client.callTool({ name: 'search_tools', arguments: { query: 'refund a payment', limit: 3 } });
    samples.push(performance.now() - t0);
  }
  await client.close();
  return { samples, last: JSON.parse(last.content[0].text) };
}

const results: Record<string, unknown> = {};

// Keyword-only engine construction cost (v1.1, 50 tools)
{
  const s: number[] = [];
  for (let i = 0; i < 200; i++) { const t0 = performance.now(); const e = new MCPackEngine(tools, {}); s.push(performance.now() - t0); e.destroy(); }
  results.keywordEngineBuildMs = summarize(s.slice(20));
}

// Factory cost alone with a hoisted engine (Server + 2 handlers per request)
{
  const engine = new MCPackEngine(tools, {});
  const s: number[] = [];
  for (let i = 0; i < 2000; i++) { const t0 = performance.now(); serverFor(engine); s.push(performance.now() - t0); }
  results.perRequestFactoryCostMs_hoisted = summarize(s.slice(200));
  engine.destroy();
}

// A. hoisted engine with a (simulated) slow semantic build: build happens once, in the background
{
  let factoryCalls = 0;
  const engine = new MCPackEngine(tools, { embeddings: { provider: slowProvider } });
  const srv = await serve(() => { factoryCalls++; return serverFor(engine); });
  const r = await timedSearches(srv.url, 20, 'hoisted');
  results.A_hoisted = { factoryCalls, searchLatencyMs: summarize(r.samples), note: 'engine built once; the semantic build runs in the background and never blocks a request' };
  await srv.close();
  engine.destroy();
}

// B. engine built inside the factory: every request pays construction; a semantic build never completes in time
{
  let factoryCalls = 0;
  const srv = await serve(() => {
    factoryCalls++;
    const engine = new MCPackEngine(tools, { embeddings: { provider: slowProvider } });
    return serverFor(engine);
  });
  const r = await timedSearches(srv.url, 20, 'in-factory');
  results.B_inFactory = { factoryCalls, searchLatencyMs: summarize(r.samples), note: 'each request builds a fresh engine: per-engine state (sessions, analytics) is lost and the semantic index is never ready, so ranking silently stays keyword-only' };
  await srv.close();
}

// B2. in-factory engine that *awaits* its semantic build before serving (the only way to get hybrid ranking per request)
{
  const srv = await serve(async () => {
    const engine = new MCPackEngine(tools, { embeddings: { provider: slowProvider } });
    await engine['indexBuildPromise'];
    return serverFor(engine);
  });
  const r = await timedSearches(srv.url, 5, 'in-factory-await');
  results.B2_inFactoryAwaitingBuild = { searchLatencyMs: summarize(r.samples) };
  await srv.close();
}

// Session bug reproduction on SDK 2: two different clients, one engine, 2026-07-28
{
  const engine = new MCPackEngine(tools, {});
  const srv = await serve(() => serverFor(engine));
  const a = await timedSearches(srv.url, 1, 'client-A');
  const b = await timedSearches(srv.url, 1, 'client-B');
  results.sessionBugOnSdk2 = {
    clientA_firstResult: a.last.tools[0],
    clientB_firstResult: b.last.tools[0],
    clientA_session_id: a.last.session_id,
    clientB_session_id: b.last.session_id,
    reproduced: b.last.tools[0]?.loaded === true && !('schema' in b.last.tools[0]),
  };
  await srv.close();
  engine.destroy();
}

writeFileSync(new URL('./results/q03-engine-hoist.json', import.meta.url), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, sdk: '2.4.0', engine: 'v1.1 dist/core.js', ...results }, null, 2));
console.log(JSON.stringify(results, null, 1));
process.exit(0);
