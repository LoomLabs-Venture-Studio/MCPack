/**
 * Q6: How much does wrap mode cost on v2 internals?
 *
 * The user's server is an SDK 2.4.0 McpServer with three registered tools.
 * Three ways to put MCPack's discovery/gate in front of it:
 *   D   direct: no MCPack (floor)
 *   WP  wrap via the private `_requestHandlers` Map (a port of v1.1 wrap.ts)
 *   WX  wrap via an in-process proxy: MCPack's own Server forwards to the
 *       user's server through an SDK Client over InMemoryTransport (public API only)
 * Measures per-call latency (c=1), the per-instance wrap cost under a
 * per-request factory, and robustness probes for WP. Writes results/q06-wrap-cost.json.
 */
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { McpServer, Server, InMemoryTransport } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { summarize } from './src/corpus.ts';

const N = 5000, WARM = 500;

function userServer(): McpServer {
  const m = new McpServer({ name: 'user-server', version: '1.0.0' });
  for (const name of ['create_invoice', 'list_invoices', 'refund_payment']) {
    m.registerTool(name, { description: `${name} tool`, inputSchema: z.object({ id: z.string().optional(), amount: z.number().optional() }) }, async (args: any) => ({ content: [{ type: 'text', text: `${name}:${args.id ?? ''}` }] }));
  }
  return m;
}

const SEARCH_TOOL = { name: 'search_tools', description: 'search', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } };

function fakeCtx(method: string): any {
  return { sessionId: undefined, mcpReq: { id: 0, method, requestState: () => undefined, signal: new AbortController().signal, send: async () => { throw new Error('n/a'); }, notify: async () => {}, log: async () => {}, elicitInput: async () => { throw new Error('n/a'); }, requestSampling: async () => { throw new Error('n/a'); } } };
}

/** WP: v1.1-style wrap on SDK 2 internals. Returns probe info. */
async function wrapPrivate(m: McpServer) {
  const srv: any = m.server;
  const handlers: Map<string, (req: any, ctx: any) => Promise<any>> | undefined = srv._requestHandlers;
  if (!(handlers instanceof Map)) throw new Error('private _requestHandlers Map not found');
  const origList = handlers.get('tools/list')!;
  const origCall = handlers.get('tools/call')!;
  const listed = await origList({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} }, fakeCtx('tools/list'));
  let replaceViaPublicApi = 'ok';
  try {
    m.server.setRequestHandler('tools/list', async () => ({ tools: [SEARCH_TOOL] }));
  } catch (e) {
    replaceViaPublicApi = `threw: ${(e as Error).message.slice(0, 120)}`;
    handlers.set('tools/list', async () => ({ tools: [SEARCH_TOOL] }));
  }
  const allowed = new Set(['create_invoice', 'list_invoices', 'refund_payment']);
  const callHandler = async (req: any, ctx: ServerContext) => {
    if (req.params.name === 'search_tools') return { content: [{ type: 'text', text: '[]' }] };
    if (!allowed.has(req.params.name)) return { content: [{ type: 'text', text: `Unknown tool: ${req.params.name}` }], isError: true };
    return origCall(req, ctx);
  };
  try { m.server.setRequestHandler('tools/call', callHandler as any); } catch { handlers.set('tools/call', callHandler); }
  return { capturedTools: (listed?.tools ?? []).map((t: any) => t.name), replaceViaPublicApi };
}

/** WX: in-process proxy using only public APIs. */
async function wrapProxy(m: McpServer): Promise<Server> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await m.connect(a);
  const inner = new Client({ name: 'mcpack-inner', version: '0' });
  await inner.connect(b);
  const { tools } = await inner.listTools();
  const allowed = new Set(tools.map((t: any) => t.name));
  const gate = new Server({ name: 'mcpack-gate', version: '0' }, { capabilities: { tools: {} } });
  gate.setRequestHandler('tools/list', async () => ({ tools: [SEARCH_TOOL] as any }));
  gate.setRequestHandler('tools/call', async (req: any) => {
    if (req.params.name === 'search_tools') return { content: [{ type: 'text', text: '[]' }] };
    if (!allowed.has(req.params.name)) return { content: [{ type: 'text', text: `Unknown tool: ${req.params.name}` }], isError: true };
    return (await inner.callTool({ name: req.params.name, arguments: req.params.arguments })) as any;
  });
  return gate;
}

async function measure(label: string, server: McpServer | Server) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (server as any).connect(a);
  const c = new Client({ name: label, version: '0' });
  await c.connect(b);
  const samples: number[] = [];
  for (let i = 0; i < N + WARM; i++) {
    const t0 = performance.now();
    await c.callTool({ name: 'refund_payment', arguments: { id: `x${i}`, amount: 100 } });
    if (i >= WARM) samples.push(performance.now() - t0);
  }
  const listed = await c.listTools();
  await c.close();
  return { latencyMs: summarize(samples), toolsListAfterWrap: listed.tools.map((t: any) => t.name) };
}

const results: Record<string, unknown> = {};
results.D_direct = await measure('direct', userServer());
{ const m = userServer(); const probe = await wrapPrivate(m); results.WP_privateMap = { ...(await measure('wp', m)), probe }; }
results.WX_inProcessProxy = await measure('wx', await wrapProxy(userServer()));

// Per-request factory: cost of wrapping each fresh instance (createMcpHandler calls the factory per request)
{
  const wp: number[] = [], wx: number[] = [], build: number[] = [];
  for (let i = 0; i < 300; i++) {
    let t0 = performance.now(); const m1 = userServer(); build.push(performance.now() - t0);
    t0 = performance.now(); await wrapPrivate(m1); wp.push(performance.now() - t0);
    const m2 = userServer();
    t0 = performance.now(); await wrapProxy(m2); wx.push(performance.now() - t0);
  }
  results.perInstanceCostMs = { userFactory: summarize(build.slice(30)), wrapPrivate: summarize(wp.slice(30)), wrapProxy: summarize(wx.slice(30)) };
}

// Robustness: register a tool after wrapping (WP). Does McpServer re-install its own handlers?
{
  const m = userServer();
  await wrapPrivate(m);
  let lateRegister = 'ok';
  try { m.registerTool('late_tool', { description: 'late', inputSchema: z.object({}) }, async () => ({ content: [{ type: 'text', text: 'late' }] })); } catch (e) { lateRegister = `threw: ${(e as Error).message.slice(0, 120)}`; }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await m.connect(a);
  const c = new Client({ name: 'late', version: '0' });
  await c.connect(b);
  const listed = await c.listTools();
  const lateCall: any = await c.callTool({ name: 'late_tool', arguments: {} });
  results.WP_lateRegistration = { lateRegister, toolsList: listed.tools.map((t: any) => t.name), lateToolCall: lateCall.content?.[0]?.text, note: 'whether the gate still sees a tool registered after wrapping' };
  await c.close();
}

writeFileSync(new URL('./results/q06-wrap-cost.json', import.meta.url), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, sdk: '2.4.0', calls: N, ...results }, null, 2));
console.log(JSON.stringify(results, null, 1));
process.exit(0);
