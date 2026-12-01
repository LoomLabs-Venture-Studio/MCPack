/**
 * Q5 (OAuth token renewal, thresholds §2.4): harness check with the SDK 2.4.0
 * reference client. Not a real-client result.
 *
 * Starts the test server with the local authorization server (--auth local),
 * signs in with authorization code + PKCE (auto-approved local user), calls a
 * tool, waits for the access token to expire, calls again, and scores from
 * the server log: renewal passes if a refresh_token grant follows expiry, the
 * next call succeeds, and there is no second /authorize.
 * Writes results/q05-oauth-renewal.json.
 */
import { spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const TTL = 5;
const port = 3971;
const here = fileURLToPath(new URL('.', import.meta.url));
const runDir = join(here, 'runs', 'q05-oauth-renewal-sdk');
rmSync(runDir, { recursive: true, force: true });
const server = spawn(process.execPath, [join(here, 'src/test-server.ts'), '--transport', 'http', '--port', String(port), '--admin-port', String(port + 1), '--run-dir', runDir, '--auth', 'local', '--access-ttl', String(TTL), '--surface', 'call-tool'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 800));
const url = new URL(`http://127.0.0.1:${port}/mcp`);

// In-memory OAuth client provider; the "browser" follows the auto-approve redirect.
let callback: URLSearchParams | undefined;
const store: Record<string, any> = {};
const provider: any = {
  get redirectUrl() { return 'http://127.0.0.1:65530/callback'; },
  get clientMetadata() { return { client_name: 'phase16-sdk-client', redirect_uris: ['http://127.0.0.1:65530/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }; },
  state: () => 'st_phase16',
  clientInformation: () => store.client,
  saveClientInformation: (c: any) => { store.client = c; },
  tokens: () => store.tokens,
  saveTokens: (t: any) => { store.tokens = t; store.tokenSaves = (store.tokenSaves ?? 0) + 1; },
  saveCodeVerifier: (v: string) => { store.verifier = v; },
  codeVerifier: () => store.verifier,
  redirectToAuthorization: async (authUrl: URL) => {
    const r = await fetch(authUrl, { redirect: 'manual' });
    callback = new URL(r.headers.get('location')!).searchParams;
  },
};
const modern = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as any;
const steps: Record<string, unknown> = {};
let client = new Client({ name: 'phase16-sdk-client', version: '1' }, modern);
let transport = new StreamableHTTPClientTransport(url, { authProvider: provider });
try { await client.connect(transport); steps.firstConnect = 'connected without auth (unexpected)'; }
catch (e) {
  steps.firstConnect = `refused: ${(e as Error).constructor.name}`;
  if (!callback) throw e;
  if (callback.get('state') !== 'st_phase16') throw new Error('state mismatch');
  await transport.finishAuth(callback);
  client = new Client({ name: 'phase16-sdk-client', version: '1' }, modern);
  transport = new StreamableHTTPClientTransport(url, { authProvider: provider });
  await client.connect(transport);
}
const first: any = await client.callTool({ name: 'search_tools', arguments: { query: 'refund' } });
steps.callBeforeExpiry = first.isError ? 'error' : 'ok';
await new Promise((r) => setTimeout(r, (TTL + 3) * 1000));
const second: any = await client.callTool({ name: 'search_tools', arguments: { query: 'invoices' } });
steps.callAfterExpiry = second.isError ? 'error' : 'ok';
await client.close();
server.kill();
await new Promise((r) => setTimeout(r, 300));

const log = readFileSync(join(runDir, 'server.log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const oauth = log.filter((e) => e.event === 'oauth');
const authorizeCount = oauth.filter((e) => e.step === 'authorize').length;
const refreshOk = oauth.filter((e) => e.step === 'token' && e.grant === 'refresh_token' && e.ok).length;
const refusedAfterExpiry = log.filter((e) => e.event === 'auth_refused' && /expired/i.test(e.reason)).length;
const principals = [...new Set(log.filter((e) => e.event === 'request' && e.principal).map((e) => e.principal))];
const result = {
  generated_at: new Date().toISOString(), node: process.version, accessTtlSeconds: TTL, steps,
  oauthEvents: oauth.map((e) => `${e.step}${e.grant ? ':' + e.grant : ''}${e.ok === false ? ':FAILED' : ''}`),
  authorizeCount, refreshGrantsOk: refreshOk, refusalsForExpiredToken: refusedAfterExpiry, principals,
  renewalPass: steps.callAfterExpiry === 'ok' && refreshOk >= 1 && authorizeCount === 1,
};
writeFileSync(join(here, 'results/q05-oauth-renewal-sdk.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 1));
process.exit(0);
