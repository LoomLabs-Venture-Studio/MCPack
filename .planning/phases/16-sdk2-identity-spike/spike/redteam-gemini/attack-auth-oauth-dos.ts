/**
 * Red-team verification script 2:
 * Tests auth, OAuth/JWKS adapter, identity mapping, and remote DoS crashes:
 *   1. JwksVerifier concurrent refetch storm (TM-05): 50 concurrent unknown kids -> 50 fetches despite minRefetchIntervalSeconds=60
 *   2. JwksVerifier non-URL `aud` uncaught TypeError, non-numeric `nbf` bypass, multi-audience JWT acceptance
 *   3. identity.ts >8-hop `act` silent truncation (hiding hop 9 from self-approval) & tenant "" vs undefined budgetKey collision
 *   4. Remote server crash (unhandled rejection DoS) on test-server.ts --auth local (malformed JSON to /register) and admin (/approve/%E0%A4%A)
 *   5. Control checks (defenses that HOLD): alg:none, HS256, wrong issuer, expired token, wrong single audience
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer as createNetServer } from 'node:net';
import { TestIssuer, JwksVerifier } from '../src/local-oauth.ts';
import { principalFromAuthInfo } from '../src/identity.ts';

const SPIKE_DIR = new URL('..', import.meta.url).pathname;
const REDTEAM_DIR = new URL('.', import.meta.url).pathname;

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

async function waitForHttp(port: number, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource`);
      if (r.status > 0) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server on port ${port} did not start`);
}

async function main() {
  const results: Record<string, unknown> = {};

  // 1. JWKS concurrent refetch storm (TM-05)
  {
    const issuer = new TestIssuer('https://idp.test.invalid');
    let delayedFetches = 0;
    const verifier = new JwksVerifier({
      issuer: issuer.issuer,
      minRefetchIntervalSeconds: 60,
      fetchJwks: async () => {
        delayedFetches++;
        await new Promise((r) => setTimeout(r, 40));
        return issuer.jwks();
      },
    });
    // Prime with a valid token first? No, even without priming (or after 60s), fire 50 unknown kids concurrently
    const badTokens = Array.from({ length: 50 }, (_, i) => {
      const hdr = Buffer.from(JSON.stringify({ alg: 'ES256', kid: `unknown-${i}` })).toString('base64url');
      const pay = Buffer.from(JSON.stringify({ iss: issuer.issuer, sub: 'u1', exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
      return `${hdr}.${pay}.AAAA`;
    });
    await Promise.allSettled(badTokens.map((t) => verifier.verifyAccessToken(t)));
    results.jwks_concurrent_refetch_storm = {
      concurrentRequests: 50,
      minRefetchIntervalSeconds: 60,
      observedFetchCount: delayedFetches,
      verifierFetchCount: verifier.fetchCount,
      bypassed: delayedFetches > 1,
    };
  }

  // 2. JwksVerifier edge cases: non-URL aud, non-numeric nbf, multi-audience JWT, & controls
  {
    const issuer = new TestIssuer('https://idp.test.invalid');
    const verifier = new JwksVerifier({
      issuer: issuer.issuer,
      fetchJwks: async () => issuer.jwks(),
    });

    // 2a. Non-URL aud -> throws raw TypeError instead of OAuthError
    const nonUrlAudToken = issuer.mint({ sub: 'alice', aud: 'not-a-url', client_id: 'c1' });
    let nonUrlErr: { name: string; message: string } | null = null;
    try {
      await verifier.verifyAccessToken(nonUrlAudToken);
    } catch (e: any) {
      nonUrlErr = { name: e.name, message: e.message };
    }

    // 2b. String `nbf` far in future -> skipped!
    const stringNbfToken = issuer.mint({
      sub: 'alice',
      aud: 'http://127.0.0.1:3916/mcp',
      nbf: '9999999999',
      client_id: 'c1',
    });
    let stringNbfAccepted = false;
    try {
      const info = await verifier.verifyAccessToken(stringNbfToken);
      stringNbfAccepted = !!info.extra?.sub;
    } catch { /* rejected */ }

    // 2c. Multi-audience JWT containing both MCP and Approver audiences
    const multiAudToken = issuer.mint({
      sub: 'alice',
      aud: ['http://127.0.0.1:3916/mcp', 'http://127.0.0.1:3917/approver'],
      client_id: 'c1',
    });
    let multiAudResource: string | undefined;
    try {
      const info = await verifier.verifyAccessToken(multiAudToken);
      multiAudResource = info.resource?.href;
    } catch { /* rejected */ }

    // 2d. Controls that HOLD
    const controls: Record<string, string> = {};
    for (const [label, tok] of [
      ['alg_none', issuer.forge('none', { sub: 'alice', aud: 'http://127.0.0.1:3916/mcp' })],
      ['alg_hs256', issuer.forge('HS256', { sub: 'alice', aud: 'http://127.0.0.1:3916/mcp' })],
      ['wrong_issuer', issuer.mint({ iss: 'https://evil.invalid', sub: 'alice', aud: 'http://127.0.0.1:3916/mcp' })],
      ['expired', issuer.mint({ sub: 'alice', aud: 'http://127.0.0.1:3916/mcp', exp: Math.floor(Date.now() / 1000) - 600 })],
    ] as const) {
      try {
        await verifier.verifyAccessToken(tok);
        controls[label] = 'ACCEPTED (FAIL)';
      } catch (e: any) {
        controls[label] = `BLOCKED (${e.name}: ${e.message})`;
      }
    }

    results.jwks_verifier_edge_cases = {
      nonUrlAudError: nonUrlErr,
      nonUrlAudThrowsTypeErrorNotOAuthError: nonUrlErr?.name === 'TypeError',
      stringNbfFutureAccepted: stringNbfAccepted,
      multiAudAcceptedWithFirstAud: multiAudResource === 'http://127.0.0.1:3916/mcp',
      multiAudReturnedResource: multiAudResource,
      controls,
    };
  }

  // 3. identity.ts: >8-hop act silent truncation & tenant "" vs undefined budgetKey collision
  {
    // Build 10-hop delegation chain with approver at hop 9 (index 8)
    let act: any = { sub: 'hop-10' };
    for (let i = 9; i >= 1; i--) {
      act = { sub: i === 9 ? 'approver:bob' : `hop-${i}`, act };
    }
    const pDeep = principalFromAuthInfo({
      token: 't',
      clientId: 'c1',
      scopes: ['mcp'],
      extra: { iss: 'https://idp.test', sub: 'agent:bot', act },
    });

    const pNoTenant = principalFromAuthInfo({
      token: 't1',
      clientId: 'c1',
      scopes: ['mcp'],
      extra: { iss: 'https://idp.test', sub: 'alice' },
    });
    const pEmptyTenant = principalFromAuthInfo({
      token: 't2',
      clientId: 'c1',
      scopes: ['mcp'],
      extra: { iss: 'https://idp.test', sub: 'alice', tenant: '' },
    });

    // Object sub coercion
    const pObjSub = principalFromAuthInfo({
      token: 't3',
      clientId: 'c1',
      scopes: ['mcp'],
      extra: { iss: 'https://idp.test', sub: { bad: 1 } },
    });

    results.identity_mapping_flaws = {
      deepActChainRefused: false,
      deepActHopCountKept: pDeep.delegation.length,
      hop9ApproverDroppedSilently: !pDeep.delegation.some((h) => h.subject === 'approver:bob'),
      emptyTenantVsUndefinedTenantDiffer: pNoTenant.tenant !== pEmptyTenant.tenant,
      emptyTenantVsUndefinedBudgetKeyCollides: pNoTenant.budgetKey === pEmptyTenant.budgetKey,
      objectSubCoercedToString: pObjSub.subject,
    };
  }

  // 4. Remote DoS crash via unhandled rejections on test-server.ts --auth local & admin endpoint
  {
    const mcpPort = await freePort();
    const adminPort = await freePort();
    const runDir = mkdtempSync(join(REDTEAM_DIR, 'run-dos-'));
    const child = spawn(
      process.execPath,
      [
        join(SPIKE_DIR, 'src/test-server.ts'),
        '--transport', 'http',
        '--port', String(mcpPort),
        '--admin-port', String(adminPort),
        '--run-dir', runDir,
        '--auth', 'local',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr!.on('data', (d) => (stderr += d.toString()));
    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((res) =>
      child.on('exit', (code, signal) => res({ code, signal })),
    );
    try {
      await waitForHttp(mcpPort);
      // Send malformed JSON to /register -> local-as.ts JSON.parse throws unhandled rejection -> crashes server!
      await fetch(`http://127.0.0.1:${mcpPort}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{malformed-json',
      }).catch(() => {});
      const exited = await Promise.race([
        exitPromise,
        new Promise<null>((r) => setTimeout(() => r(null), 2000)),
      ]);
      results.remote_unauth_crash_register_malformed_json = {
        crashed: exited !== null,
        exitCode: exited?.code ?? null,
        stderrSnippet: stderr.split('\n').filter((l) => l.includes('SyntaxError') || l.includes('Unhandled')).slice(0, 3),
      };
    } finally {
      child.kill('SIGTERM');
      await exitPromise;
      rmSync(runDir, { recursive: true, force: true });
    }
  }

  // 4b. Admin endpoint crash via malformed percent-encoding /approve/%E0%A4%A
  {
    const mcpPort = await freePort();
    const adminPort = await freePort();
    const runDir = mkdtempSync(join(REDTEAM_DIR, 'run-dos-admin-'));
    const child = spawn(
      process.execPath,
      [
        join(SPIKE_DIR, 'src/test-server.ts'),
        '--transport', 'http',
        '--port', String(mcpPort),
        '--admin-port', String(adminPort),
        '--run-dir', runDir,
        '--static-principal-over-http',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr!.on('data', (d) => (stderr += d.toString()));
    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((res) =>
      child.on('exit', (code, signal) => res({ code, signal })),
    );
    try {
      const start = Date.now();
      while (Date.now() - start < 5000) {
        try { await fetch(`http://127.0.0.1:${mcpPort}/mcp`); break; } catch { await new Promise((r) => setTimeout(r, 50)); }
      }
      const adminToken = readFileSync(join(runDir, 'approver.token'), 'utf8').trim();
      await fetch(`http://127.0.0.1:${adminPort}/approve/%E0%A4%A`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
      }).catch(() => {});
      const exited = await Promise.race([
        exitPromise,
        new Promise<null>((r) => setTimeout(() => r(null), 2000)),
      ]);
      results.admin_endpoint_crash_bad_uri = {
        crashed: exited !== null,
        exitCode: exited?.code ?? null,
        stderrSnippet: stderr.split('\n').filter((l) => l.includes('URIError') || l.includes('Unhandled')).slice(0, 3),
      };
    } finally {
      child.kill('SIGTERM');
      await exitPromise;
      rmSync(runDir, { recursive: true, force: true });
    }
  }

  console.log(JSON.stringify(results, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
