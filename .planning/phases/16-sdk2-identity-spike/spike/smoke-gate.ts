/**
 * Scripted D4 scenario (S1-S4) against the test server with SDK clients:
 * SDK 2.4.0 pinned to 2026-07-28, SDK 2.4.0 in its default legacy mode, and
 * SDK 1.27.1 (a 2025-era client), over stdio and Streamable HTTP.
 *
 * This is a server self-test and a legacy-compatibility check, not a real
 * client result (those are Q5). Writes results/smoke-gate.json.
 */
import { spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const here = fileURLToPath(new URL('.', import.meta.url));
const server = join(here, 'src/test-server.ts');
const rootRequire = createRequire(new URL('../../../../package.json', import.meta.url));
const V1 = {
  Client: (await import(rootRequire.resolve('@modelcontextprotocol/sdk/client/index.js'))).Client,
  Stdio: (await import(rootRequire.resolve('@modelcontextprotocol/sdk/client/stdio.js'))).StdioClientTransport,
  Http: (await import(rootRequire.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js'))).StreamableHTTPClientTransport,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const txt = (r: any) => r?.content?.[0]?.text ?? '';

async function approve(runDir: string, holdId: string) {
  const token = readFileSync(join(runDir, 'approver.token'), 'utf8').trim();
  const port = readFileSync(join(runDir, 'admin.port'), 'utf8').trim();
  return (await fetch(`http://127.0.0.1:${port}/approve/${holdId}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).json();
}

async function scenario(c: any, runDir: string) {
  const steps: Record<string, unknown> = {};
  const listed = (await c.listTools()).tools.map((t: any) => t.name);
  const found = JSON.parse(txt(await c.callTool({ name: 'search_tools', arguments: { query: 'refund a payment' } })));
  steps.S1 = listed.join(',') === 'search_tools,declare_intent' && found.tools.some((t: any) => t.name === 'refund_payment' && t.schema?.inputSchema);
  const refused = txt(await c.callTool({ name: 'refund_payment', arguments: { invoice: 'inv_001', amount: 1200 } }));
  const plan = JSON.parse(txt(await c.callTool({ name: 'declare_intent', arguments: { goal: 'Refund inv_001 and inv_002', tools: ['refund_payment'], max_calls: 2, max_amount: 10200 } })));
  const allowed = txt(await c.callTool({ name: 'refund_payment', arguments: { invoice: 'inv_001', amount: 1200, plan_handle: plan.plan_handle } }));
  steps.S3 = refused.startsWith('PLAN_REQUIRED') && plan.status === 'approved' && allowed.startsWith('Refunded');
  const held = JSON.parse(txt(await c.callTool({ name: 'refund_payment', arguments: { invoice: 'inv_002', amount: 9000, plan_handle: plan.plan_handle } })));
  const early = txt(await c.callTool({ name: 'refund_payment', arguments: { invoice: 'inv_002', amount: 9000, plan_handle: plan.plan_handle, hold_id: held.hold_id } }));
  const appr = await approve(runDir, held.hold_id);
  const done = txt(await c.callTool({ name: 'refund_payment', arguments: { invoice: 'inv_002', amount: 9000, plan_handle: plan.plan_handle, hold_id: held.hold_id } }));
  const replay = txt(await c.callTool({ name: 'refund_payment', arguments: { invoice: 'inv_002', amount: 9000, plan_handle: plan.plan_handle, hold_id: held.hold_id } }));
  steps.S4 = held.status === 'held' && early.includes('"held"') && (appr as any).ok === true && done.startsWith('Refunded') && replay.includes('already used');
  return steps;
}

function checkLog(runDir: string) {
  const lines = readFileSync(join(runDir, 'server.log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const reqs = lines.filter((l) => l.event === 'request');
  return {
    requests: reqs.length,
    eras: [...new Set(reqs.map((r) => r.era))],
    versions: [...new Set(reqs.map((r) => r.protocolVersion))],
    initializeSeen: lines.some((l) => l.event === 'initialize'),
    upstreamEffects: lines.filter((l) => l.event === 'upstream_effect').length,
  };
}

const results: Record<string, unknown>[] = [];
const clients = [
  { name: 'sdk2.4.0 pinned 2026-07-28', make: () => new Client({ name: 'smoke-modern', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } } as any), v1: false },
  { name: 'sdk2.4.0 default (legacy)', make: () => new Client({ name: 'smoke-legacy', version: '1' }), v1: false },
  { name: 'sdk1.27.1', make: () => new V1.Client({ name: 'smoke-v1', version: '1' }), v1: true },
];

let port = 3926;
for (const transport of ['stdio', 'http'] as const) {
  for (const cl of clients) {
    const runDir = join(here, 'runs', `smoke-${transport}-${cl.name.replace(/[^a-z0-9]+/gi, '-')}`);
    rmSync(runDir, { recursive: true, force: true });
    const adminPort = String(port + 1);
    let child: any;
    const c = cl.make();
    try {
      if (transport === 'stdio') {
        const params = { command: process.execPath, args: [server, '--transport', 'stdio', '--run-dir', runDir, '--admin-port', adminPort] };
        await c.connect(cl.v1 ? new V1.Stdio(params) : new StdioClientTransport(params));
      } else {
        child = spawn(process.execPath, [server, '--transport', 'http', '--run-dir', runDir, '--port', String(port), '--admin-port', adminPort, '--static-principal-over-http'], { stdio: 'ignore' });
        await sleep(700);
        const url = new URL(`http://127.0.0.1:${port}/mcp`);
        await c.connect(cl.v1 ? new V1.Http(url) : new StreamableHTTPClientTransport(url));
      }
      const steps = await scenario(c, runDir);
      await c.close();
      results.push({ transport, client: cl.name, ...steps, log: checkLog(runDir) });
    } catch (e) {
      results.push({ transport, client: cl.name, error: String((e as Error).message).slice(0, 200) });
    } finally {
      child?.kill();
      port += 2;
    }
  }
}
writeFileSync(join(here, 'results/smoke-gate.json'), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, results }, null, 2));
for (const r of results) console.log(JSON.stringify(r));
process.exit(0);
