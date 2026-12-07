/**
 * Q1: Does SDK v2's ServerContext keep any per-connection identifier?
 *
 * For each transport and protocol era, a tools/call handler records what it
 * can see about the caller: ctx.sessionId, the per-request envelope, the
 * HTTP request headers, and authInfo. Writes results/q01-session-id.json.
 *
 * Run: node q01-session-id.ts   (Node >= 22.18, from this folder)
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const observations: Record<string, unknown>[] = [];

function makeServer(label: string): Server {
  const server = new Server({ name: 'q01-probe', version: '0.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({
    tools: [{ name: 'whoami', description: 'probe', inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler('tools/call', async (_req, ctx: ServerContext) => {
    const headers: Record<string, string> = {};
    ctx.http?.req?.headers.forEach((v, k) => { headers[k] = k === 'authorization' ? '<redacted>' : v; });
    const obs = {
      label,
      sessionId: ctx.sessionId ?? null,
      envelope: ctx.mcpReq.envelope ?? null,
      metaKeys: Object.keys(ctx.mcpReq._meta ?? {}),
      httpAuthInfo: ctx.http?.authInfo ? 'present' : null,
      httpHeaderNames: Object.keys(headers).sort(),
      mcpSessionIdHeader: headers['mcp-session-id'] ?? null,
      mcpProtocolVersionHeader: headers['mcp-protocol-version'] ?? null,
    };
    if (label !== 'stdio-child') observations.push(obs);
    return { content: [{ type: 'text', text: JSON.stringify(obs) }] };
  });
  return server;
}

async function listen(handler: (req: any, res: any) => void): Promise<{ url: URL; close: () => Promise<void> }> {
  const http = createServer(handler);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as AddressInfo).port;
  return { url: new URL(`http://127.0.0.1:${port}/mcp`), close: () => new Promise((r) => http.close(() => r())) };
}

async function callOnce(scenario: string, client: Client, transport: any): Promise<void> {
  await client.connect(transport);
  const res: any = await client.callTool({ name: 'whoami', arguments: {} });
  const seen = JSON.parse(res.content[0].text);
  observations.push({ scenario, clientNegotiatedVersion: client.getNegotiatedProtocolVersion?.() ?? (client as any).protocolVersion ?? null, ...seen });
  await client.close();
}

// ── stdio child mode: this same file is re-run as the stdio server ──────────
if (process.argv[2] === '--stdio-child') {
  const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
  await serveStdio(() => makeServer('stdio-child'));
} else {
  const modern = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as any;
  const auto = { versionNegotiation: { mode: 'auto' } } as any;

  // 1-3: createMcpHandler (per-request factory; default legacy: 'stateless')
  {
    const handler = createMcpHandler(() => makeServer('createMcpHandler'));
    const srv = await listen(toNodeHandler(handler));
    await callOnce('http/createMcpHandler/modern-pinned (client A)', new Client({ name: 'client-A', version: '1' }, modern), new StreamableHTTPClientTransport(srv.url));
    await callOnce('http/createMcpHandler/modern-pinned (client B)', new Client({ name: 'client-B', version: '1' }, modern), new StreamableHTTPClientTransport(srv.url));
    await callOnce('http/createMcpHandler/auto-negotiation', new Client({ name: 'client-auto', version: '1' }, auto), new StreamableHTTPClientTransport(srv.url));
    await callOnce('http/createMcpHandler/sdk2-client-default (legacy era)', new Client({ name: 'client-legacy', version: '1' }), new StreamableHTTPClientTransport(srv.url));

    // SDK 1.x client (a real 2025-era client) from the repo root's node_modules
    const rootRequire = createRequire(new URL('../../../../package.json', import.meta.url));
    const v1ClientPath = rootRequire.resolve('@modelcontextprotocol/sdk/client/index.js');
    const v1HttpPath = rootRequire.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const { Client: V1Client } = await import(v1ClientPath);
    const { StreamableHTTPClientTransport: V1Http } = await import(v1HttpPath);
    await callOnce('http/createMcpHandler/sdk1.27.1-client (legacy era)', new V1Client({ name: 'v1-client', version: '1' }), new V1Http(srv.url));
    await handler.close();
    await srv.close();
  }

  // 4: legacy sessionful transport (2025 idiom): one server per session
  {
    const transports = new Map<string, NodeStreamableHTTPServerTransport>();
    const srv = await listen(async (req: any, res: any) => {
      const sid = req.headers['mcp-session-id'] as string | undefined;
      let t = sid ? transports.get(sid) : undefined;
      if (!t) {
        t = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id: string) => { transports.set(id, t!); },
        } as any);
        await makeServer('legacy-sessionful').connect(t);
      }
      await t.handleRequest(req, res);
    });
    await callOnce('http/legacy-sessionful/sdk2-client-default (legacy era)', new Client({ name: 'client-legacy-sf', version: '1' }), new StreamableHTTPClientTransport(srv.url));
    let modernResult: string;
    try {
      await callOnce('http/legacy-sessionful/modern-pinned', new Client({ name: 'client-modern-sf', version: '1' }, modern), new StreamableHTTPClientTransport(srv.url));
      modernResult = 'served';
    } catch (e) {
      modernResult = `rejected: ${(e as Error).message.slice(0, 160)}`;
    }
    observations.push({ scenario: 'http/legacy-sessionful/modern-pinned outcome', outcome: modernResult });
    for (const t of transports.values()) await t.close();
    await srv.close();
  }

  // 5-6: stdio via serveStdio (child process running this file)
  {
    const self = fileURLToPath(import.meta.url);
    const params = { command: process.execPath, args: [self, '--stdio-child'] };
    await callOnce('stdio/serveStdio/modern-pinned', new Client({ name: 'client-stdio-modern', version: '1' }, modern), new StdioClientTransport(params));
    await callOnce('stdio/serveStdio/sdk2-client-default (legacy era)', new Client({ name: 'client-stdio-legacy', version: '1' }), new StdioClientTransport(params));
  }

  const out = observations.filter((o) => 'scenario' in o);
  const summary = out.filter((o) => 'sessionId' in o).map((o: any) => ({
    scenario: o.scenario,
    era: o.envelope ? 'modern' : 'legacy',
    protocolVersion: o.envelope?.['io.modelcontextprotocol/protocolVersion'] ?? o.mcpProtocolVersionHeader ?? null,
    sessionId: o.sessionId,
    mcpSessionIdHeader: o.mcpSessionIdHeader,
  }));
  const file = new URL('./results/q01-session-id.json', import.meta.url);
  writeFileSync(file, JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, sdk: '2.4.0', summary, raw: out }, null, 2));
  console.table(summary);
  process.exit(0);
}
