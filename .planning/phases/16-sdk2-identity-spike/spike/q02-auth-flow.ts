/**
 * Q2: Under 2026-07-28, how does a verified OAuth bearer token reach the tool handler?
 *
 * Wiring under test (SDK 2.4.0):
 *   node:http -> verifyBearerToken(Authorization, {verifier, expectedResource})
 *             -> req.auth = AuthInfo -> toNodeHandler(createMcpHandler(factory))
 *             -> factory ctx.authInfo, handler ctx.http.authInfo -> Principal
 *
 * All keys and tokens are generated locally in memory (TestIssuer). Writes
 * results/q02-auth-flow.json.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Server, createMcpHandler, verifyBearerToken, bearerAuthChallengeResponse, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { TestIssuer, JwksVerifier } from './src/local-oauth.ts';
import { principalFromAuthInfo } from './src/identity.ts';

const issuer = new TestIssuer();
const verifier = new JwksVerifier({ issuer: issuer.issuer, fetchJwks: async () => issuer.jwks() });
const results: Record<string, unknown>[] = [];
const factoryCalls: { era: string; authInfoClientId: string | null }[] = [];

function factory(fctx: { era: 'legacy' | 'modern'; authInfo?: any }) {
  factoryCalls.push({ era: fctx.era, authInfoClientId: fctx.authInfo?.clientId ?? null });
  const s = new Server({ name: 'q02', version: '0' }, { capabilities: { tools: {} } });
  s.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'whoami', inputSchema: { type: 'object', properties: {} } }] }));
  s.setRequestHandler('tools/call', async (_r, ctx: ServerContext) => {
    const a = ctx.http?.authInfo;
    const p = a ? principalFromAuthInfo(a) : null;
    return { content: [{ type: 'text', text: JSON.stringify({ principal: p && { ...p, scopes: p.scopes }, era: ctx.mcpReq.envelope ? 'modern' : 'legacy' }) }] };
  });
  return s;
}

const handler = createMcpHandler(factory);
const nodeHandler = toNodeHandler(handler);
let resourceUrl!: URL;
let metadataUrl!: string;

const http = createServer(async (req: any, res: any) => {
  try {
    req.auth = await verifyBearerToken(req.headers.authorization, { verifier, expectedResource: resourceUrl, resourceMetadataUrl: metadataUrl });
  } catch (err) {
    const r = bearerAuthChallengeResponse(err, { resourceMetadataUrl: metadataUrl });
    res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
    res.end(await r.text());
    return;
  }
  nodeHandler(req, res);
});
await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
const port = (http.address() as AddressInfo).port;
resourceUrl = new URL(`http://127.0.0.1:${port}/mcp`);
metadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);

const modern = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as any;

async function whoami(name: string, token: string | null, opts: any = modern): Promise<void> {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const client = new Client({ name, version: '1' }, opts);
  try {
    await client.connect(new StreamableHTTPClientTransport(resourceUrl, { requestInit: { headers } }));
    const r: any = await client.callTool({ name: 'whoami', arguments: {} });
    results.push({ case: name, outcome: 'allowed', ...JSON.parse(r.content[0].text) });
    await client.close();
  } catch (e) {
    results.push({ case: name, outcome: 'refused', error: String((e as Error).message).slice(0, 200) });
  }
}

async function rawStatus(name: string, token: string | null): Promise<void> {
  const r = await fetch(resourceUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
  });
  results.push({ case: name, httpStatus: r.status, wwwAuthenticate: r.headers.get('www-authenticate') });
}

const aud = resourceUrl.href;
const alice = issuer.mint({ sub: 'user:alice', client_id: 'agent-A', aud, scope: 'mcp tools', tenant: 't1' });
const bob = issuer.mint({ sub: 'user:bob', client_id: 'agent-B', aud, scope: 'mcp', tenant: 't1' });

// 1-2: two principals on one endpoint, concurrently, both modern era
await Promise.all([whoami('alice via agent-A (modern)', alice), whoami('bob via agent-B (modern)', bob)]);
// 3: delegation chain (RFC 8693 act)
await whoami('delegated: orchestrator acts for alice', issuer.mint({ sub: 'user:alice', client_id: 'agent-A', aud, scope: 'mcp', act: { sub: 'svc:orchestrator', act: { sub: 'svc:planner' } } }));
// 4: same principal after refresh -> same budgetKey, different jti
await whoami('alice refreshed token', issuer.mint({ sub: 'user:alice', client_id: 'agent-A', aud, scope: 'mcp tools', tenant: 't1' }));
// 5: legacy-era client with a token -> authInfo also passes through the stateless fallback
await whoami('alice via legacy-era client', alice, {});
// 5b: SDK 1.27.1 client
{
  const rootRequire = createRequire(new URL('../../../../package.json', import.meta.url));
  const { Client: V1Client } = await import(rootRequire.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { StreamableHTTPClientTransport: V1Http } = await import(rootRequire.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js'));
  const c = new V1Client({ name: 'v1', version: '1' });
  await c.connect(new V1Http(resourceUrl, { requestInit: { headers: { Authorization: `Bearer ${bob}` } } }));
  const r: any = await c.callTool({ name: 'whoami', arguments: {} });
  results.push({ case: 'bob via SDK 1.27.1 client', outcome: 'allowed', ...JSON.parse(r.content[0].text) });
  await c.close();
}
// 6-11: refusals (raw HTTP so the status and challenge are visible)
await rawStatus('no token', null);
await rawStatus('wrong audience', issuer.mint({ sub: 'user:alice', client_id: 'agent-A', aud: 'https://other.example.invalid/mcp' }));
await rawStatus('expired', issuer.mint({ sub: 'user:alice', client_id: 'agent-A', aud }, { ttlSeconds: -120 }));
await rawStatus('alg none', issuer.forge('none', { sub: 'user:alice', aud }));
await rawStatus('alg HS256 confusion', issuer.forge('HS256', { sub: 'user:alice', aud }));
const otherIssuer = new TestIssuer('https://evil.test.invalid');
await rawStatus('token from another issuer', otherIssuer.mint({ sub: 'user:alice', client_id: 'agent-A', aud }));
// 12: key rotation: new kid is fetched on demand; retired kid is refused
const oldKid = issuer.activeKid;
const tokenOld = issuer.mint({ sub: 'user:alice', client_id: 'agent-A', aud });
issuer.rotate();
await whoami('after rotation: token signed with new key', issuer.mint({ sub: 'user:alice', client_id: 'agent-A', aud, scope: 'mcp' }));
issuer.retire(oldKid);
(verifier as any).cache.delete(oldKid); // simulate cache expiry so the retired key is looked up again
await rawStatus('after retirement: token signed with retired key', tokenOld);

const out = { generated_at: new Date().toISOString(), node: process.version, sdk: '2.4.0', jwksFetches: verifier.fetchCount, results, factoryCalls };
writeFileSync(new URL('./results/q02-auth-flow.json', import.meta.url), JSON.stringify(out, null, 2));
for (const r of results) console.log(JSON.stringify({ case: r.case, outcome: r.outcome ?? r.httpStatus, sub: (r as any).principal?.subject, client: (r as any).principal?.clientId, delegation: (r as any).principal?.delegation?.map((d: any) => d.subject), budgetKey: (r as any).principal?.budgetKey, era: (r as any).era, www: (r as any).wwwAuthenticate?.slice(0, 90) }));
console.log('factory calls:', factoryCalls.length, 'eras:', [...new Set(factoryCalls.map((f) => f.era))], 'all with authInfo:', factoryCalls.every((f) => f.authInfoClientId));
await handler.close();
http.close();
process.exit(0);
