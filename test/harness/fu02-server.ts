/**
 * The board's FU-02 server: OAuth token renewal on real clients against
 * Phase 17's own HTTP endpoint (plan 17-16 task 3; D-17-30; safeguards from
 * D-17-39 item 6). The board runs it by hand in plan 17-20.
 *
 * Run (one command, local):
 *   npx tsx test/harness/fu02-server.ts
 * then point the client at the printed MCP URL, for example:
 *   claude mcp add --transport http mcpack-fu02 http://127.0.0.1:3916/mcp
 *
 * It starts MCPack's real HTTP endpoint (createMCPackServer + the OIDC
 * adapter) with two no-op tools, and a separate local test authorization
 * server on its own port. Sign in once; after the access token expires
 * (default 120 s), use the client again: renewal passes if the call succeeds
 * after a refresh grant, with no second authorize. One JSON line per
 * authorization server event goes to stderr for scoring; no token, code or
 * passphrase is ever logged.
 *
 * Options:
 *   --access-ttl <s>             access token lifetime in seconds (default 120)
 *   --mcp-port <n>               MCP port (default 3916; 0 picks a free one)
 *   --as-port <n>                authorization server port (default 3917; 0 picks a free one)
 *   --host <h>                   listening host (default 127.0.0.1)
 *   --mcp-public-url <url>       public https URL of the MCP endpoint (behind a proxy)
 *   --as-public-url <url>        public https origin of the authorization server
 *   --role all|as|mcp            run both halves (default), or one, for a two-service deployment
 *   --passphrase <p>             one-time passphrase on the sign-in page; required with a
 *                                public URL, and generated and printed if omitted
 *   --max-lifetime-minutes <m>   the process exits after this long (default 30; 0 exits at once)
 *   --self-test                  run one SDK-client renewal against itself on loopback, exit 0 or 1
 *
 * Safeguards: no-op tools only; a public URL always needs a passphrase, which
 * works once; the process stops itself after its lifetime; the logs carry no
 * token values. Keys are generated in memory per run; nothing is a real
 * credential.
 *
 * @since v2.0 (Phase 17)
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { OAuthClientProvider } from '@modelcontextprotocol/client';
import { createOidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import { createMCPackServer } from '../../src/index.js';
import type { MCPackHttpListener } from '../../src/index.js';
import { startLocalAuthServer } from './local-as-server.js';
import type { LocalAuthServer } from './local-as-server.js';

// ─── Options ───────────────────────────────────────────────────────────────────

type Role = 'all' | 'as' | 'mcp';

interface Settings {
  accessTtl: number;
  mcpPort: number;
  asPort: number;
  host: string;
  mcpPublicUrl: string | undefined;
  asPublicUrl: string | undefined;
  role: Role;
  passphrase: string | undefined;
  passphraseGenerated: boolean;
  maxLifetimeMinutes: number;
  selfTest: boolean;
}

class UsageError extends Error {}

function nonNegativeInteger(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new UsageError(`--${name} must be a whole number, got ${JSON.stringify(value)}`);
  return Number(value);
}

function publicUrl(name: string, value: string | undefined, originOnly: boolean): string | undefined {
  if (value === undefined) return undefined;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url === undefined || url.protocol !== 'https:' || url.search !== '' || url.hash !== '' || url.username !== '') {
    throw new UsageError(`--${name} must be an https URL without query, fragment or credentials, got ${JSON.stringify(value)}`);
  }
  if (originOnly && url.pathname !== '/') throw new UsageError(`--${name} must be an origin (no path), such as https://as.example.com`);
  return originOnly ? url.origin : url.href;
}

function readSettings(argv: readonly string[]): Settings {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      'access-ttl': { type: 'string' },
      'mcp-port': { type: 'string' },
      'as-port': { type: 'string' },
      host: { type: 'string' },
      'mcp-public-url': { type: 'string' },
      'as-public-url': { type: 'string' },
      role: { type: 'string' },
      passphrase: { type: 'string' },
      'max-lifetime-minutes': { type: 'string' },
      'self-test': { type: 'boolean' },
    },
  });
  const role = (values.role ?? 'all') as Role;
  if (!['all', 'as', 'mcp'].includes(role)) throw new UsageError(`--role must be all, as or mcp, got ${JSON.stringify(values.role)}`);
  const accessTtl = nonNegativeInteger('access-ttl', values['access-ttl'], 120);
  if (accessTtl === 0) throw new UsageError('--access-ttl must be at least 1');
  const mcpPublicUrl = publicUrl('mcp-public-url', values['mcp-public-url'], false);
  const asPublicUrl = publicUrl('as-public-url', values['as-public-url'], true);
  const selfTest = values['self-test'] === true;
  if (selfTest && (mcpPublicUrl !== undefined || asPublicUrl !== undefined || role !== 'all')) {
    throw new UsageError('--self-test runs on loopback only: leave out the public URLs and --role');
  }
  if (role === 'as' && mcpPublicUrl === undefined) throw new UsageError('--role as needs --mcp-public-url (the audience of its tokens)');
  if (role === 'mcp' && asPublicUrl === undefined) throw new UsageError('--role mcp needs --as-public-url (the issuer it trusts)');
  if (values.passphrase !== undefined && values.passphrase.length < 8) throw new UsageError('--passphrase must be at least 8 characters');
  const isPublic = mcpPublicUrl !== undefined || asPublicUrl !== undefined;
  const generated = isPublic && values.passphrase === undefined;
  return {
    accessTtl,
    mcpPort: nonNegativeInteger('mcp-port', values['mcp-port'], 3916),
    asPort: nonNegativeInteger('as-port', values['as-port'], 3917),
    host: values.host ?? '127.0.0.1',
    mcpPublicUrl,
    asPublicUrl,
    role,
    passphrase: generated ? randomBytes(12).toString('base64url') : values.passphrase,
    passphraseGenerated: generated,
    maxLifetimeMinutes: nonNegativeInteger('max-lifetime-minutes', values['max-lifetime-minutes'], 30),
    selfTest,
  };
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

/** One JSON line on stderr: authorization server events and lifecycle notes. Never a token. */
function logLine(event: Record<string, unknown>): void {
  process.stderr.write(`${JSON.stringify({ source: 'fu02', ...event })}\n`);
}

async function freePort(host: string): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, host, () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function urlHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

interface Running {
  mcpUrl: string | undefined;
  as: LocalAuthServer | undefined;
  asIssuer: string;
  close(): Promise<void>;
}

/** The MCP endpoint, trusting `asIssuer` for tokens whose audience is `mcpUrl`. */
async function startMcp(settings: Settings, mcpUrl: string, port: number, asIssuer: string): Promise<MCPackHttpListener> {
  const verifier = await createOidcVerifier({
    issuers: [{ issuer: asIssuer, audiences: [mcpUrl] }],
    allowInsecureLocalhost: asIssuer.startsWith('http://'),
  });
  const noop = (name: string, what: string) => ({
    name,
    description: `Search test ${what} (FU-02 test tool; returns fixed text and does nothing)`,
    inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } } },
    handler: () => `No ${what} found. (FU-02 test tool: it returns fixed text and does nothing.)`,
  });
  const server = await createMCPackServer({
    name: 'mcpack-fu02',
    version: '1.0.0',
    tools: [noop('fu02_search_invoices', 'invoices'), noop('fu02_search_refunds', 'refunds')],
    roles: { tester: { tools: ['fu02_search_invoices', 'fu02_search_refunds'] } },
    roleMapping: [{ when: { issuer: asIssuer }, role: 'tester' }],
    identity: {
      issuers: [{ issuer: asIssuer, namespace: 'fu02', tenant: 'single', person: { claim: 'oid' } }],
      resources: { mcp: mcpUrl },
      verifier,
    },
  });
  const listener = await server.createHttpListener();
  await new Promise<void>((resolve, reject) => {
    listener.server.once('error', reject);
    listener.server.listen(port, settings.host, () => resolve());
  });
  return listener;
}

async function start(settings: Settings): Promise<Running> {
  const mcpPort = settings.role === 'as' ? 0 : settings.mcpPort === 0 ? await freePort(settings.host) : settings.mcpPort;
  const mcpUrl = settings.mcpPublicUrl ?? `http://${urlHost(settings.host)}:${mcpPort}/mcp`;
  let as: LocalAuthServer | undefined;
  if (settings.role !== 'mcp') {
    as = await startLocalAuthServer({
      audience: mcpUrl,
      accessTtlSeconds: settings.accessTtl,
      ...(settings.passphrase === undefined ? {} : { passphrase: settings.passphrase }),
      port: settings.asPort,
      host: settings.host,
      ...(settings.asPublicUrl === undefined ? {} : { publicOrigin: settings.asPublicUrl }),
      log: logLine,
    });
  }
  const asIssuer = as?.issuer ?? (settings.asPublicUrl as string);
  let listener: MCPackHttpListener | undefined;
  try {
    if (settings.role !== 'as') listener = await startMcp(settings, mcpUrl, mcpPort, asIssuer);
  } catch (error) {
    await as?.close();
    throw error;
  }
  return {
    mcpUrl: settings.role === 'as' ? undefined : mcpUrl,
    as,
    asIssuer,
    close: async () => {
      await listener?.close();
      await as?.close();
    },
  };
}

function printInstructions(settings: Settings, running: Running, stopsAt: Date): void {
  const lines = [
    '',
    'MCPack FU-02 test server (no-op test tools only; keys are generated in memory; nothing here is a real credential)',
    `  It stops by itself at ${stopsAt.toISOString()} (in ${settings.maxLifetimeMinutes} min). Press Ctrl+C to stop earlier.`,
  ];
  if (running.mcpUrl !== undefined) {
    lines.push(
      `  MCP endpoint (point the client here): ${running.mcpUrl}`,
      `  Claude Code:     claude mcp add --transport http mcpack-fu02 ${running.mcpUrl}`,
      `  Claude Desktop:  add a custom connector with the URL ${running.mcpUrl}`,
    );
  }
  lines.push(`  Authorization server: ${running.asIssuer}`);
  if (running.as === undefined) lines.push('  (this process runs the MCP endpoint only; the authorization server runs elsewhere)');
  if (settings.passphrase !== undefined && running.as !== undefined) {
    lines.push(
      `  Passphrase for the sign-in page (works once${settings.passphraseGenerated ? ', generated for this run' : ''}): ${settings.passphrase}`,
    );
  } else if (running.as !== undefined) {
    lines.push('  Sign-in is approved automatically (local run, no passphrase).');
  }
  if (settings.role === 'all' && (settings.mcpPublicUrl === undefined) !== (settings.asPublicUrl === undefined)) {
    lines.push('  Warning: only one of --mcp-public-url and --as-public-url is set, so a remote client cannot reach both halves.');
  }
  lines.push(
    `  Access tokens last ${settings.accessTtl} s. Sign in once, use a tool, wait until the token has expired, then use a tool again.`,
    '  Renewal passes if that call succeeds after a refresh_token grant with no second authorize (JSON lines on stderr).',
    '',
  );
  process.stdout.write(`${lines.join('\n')}\n`);
}

// ─── Self-test ─────────────────────────────────────────────────────────────────

/** An in-memory OAuth client provider whose "browser" follows the authorization redirect itself. */
function memoryProvider(): { provider: OAuthClientProvider; callback(): URLSearchParams | undefined } {
  const redirectUrl = 'http://127.0.0.1:65530/callback';
  const store: { client?: unknown; tokens?: unknown; verifier?: string; discovery?: unknown; callback?: URLSearchParams } = {};
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return redirectUrl;
    },
    get clientMetadata() {
      return {
        client_name: 'fu02-self-test',
        redirect_uris: [redirectUrl],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      };
    },
    state: () => 'st_fu02_self_test',
    clientInformation: () => store.client as never,
    saveClientInformation: (client) => {
      store.client = client;
    },
    tokens: () => store.tokens as never,
    saveTokens: (tokens) => {
      store.tokens = tokens;
    },
    saveCodeVerifier: (verifier) => {
      store.verifier = verifier;
    },
    codeVerifier: () => store.verifier ?? '',
    // Kept so the SDK can check that the callback comes from the authorization server it discovered (SEP-2352).
    saveDiscoveryState: (state) => {
      store.discovery = state;
    },
    discoveryState: () => store.discovery as never,
    redirectToAuthorization: async (authorizationUrl) => {
      const response = await fetch(authorizationUrl, { redirect: 'manual' });
      store.callback = new URL(response.headers.get('location') ?? '').searchParams;
    },
  };
  return { provider, callback: () => store.callback };
}

/** Sign in once, call, wait past the token lifetime, call again; pass if renewed without a second authorize. */
async function selfTest(settings: Settings, running: Running): Promise<boolean> {
  const url = new URL(running.mcpUrl as string);
  const { provider, callback } = memoryProvider();
  let client = new Client({ name: 'fu02-self-test', version: '1.0.0' });
  let transport = new StreamableHTTPClientTransport(url, { authProvider: provider });
  try {
    await client.connect(transport);
  } catch {
    // Expected: 401, then the provider runs the authorization.
  }
  const params = callback();
  if (params === undefined || params.get('state') !== 'st_fu02_self_test') return false;
  await transport.finishAuth(params);
  client = new Client({ name: 'fu02-self-test', version: '1.0.0' });
  transport = new StreamableHTTPClientTransport(url, { authProvider: provider });
  await client.connect(transport);
  try {
    const first = await client.callTool({ name: 'fu02_search_invoices', arguments: { query: 'x' } });
    await new Promise((resolve) => setTimeout(resolve, settings.accessTtl * 1000 + 1_500));
    const second = await client.callTool({ name: 'fu02_search_refunds', arguments: { query: 'y' } });
    const counts = running.as!.counts();
    const pass = !first.isError && !second.isError && counts.authorize === 1 && counts.tokenCode === 1 && counts.tokenRefresh >= 1;
    process.stdout.write(`${JSON.stringify({ selfTest: pass ? 'pass' : 'fail', accessTtlSeconds: settings.accessTtl, ...counts })}\n`);
    return pass;
  } finally {
    await client.close().catch(() => undefined);
  }
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  let settings: Settings;
  try {
    settings = readSettings(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`fu02-server: ${(error as Error).message}\n`);
    return 2;
  }
  if (settings.selfTest) settings = { ...settings, mcpPort: 0, asPort: 0 };
  const running = await start(settings);
  const lifetimeMs = settings.maxLifetimeMinutes * 60_000;
  const stopsAt = new Date(Date.now() + lifetimeMs);
  logLine({ event: 'start', role: settings.role, accessTtlSeconds: settings.accessTtl, stopsAt: stopsAt.toISOString(), passphrase: settings.passphrase !== undefined });

  let finished: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => (finished = resolve));
  const stop = async (code: number, reason: string): Promise<void> => {
    logLine({ event: 'stop', reason });
    await running.close().catch(() => undefined);
    finished(code);
  };
  const lifetime = setTimeout(() => void stop(settings.selfTest ? 1 : 0, 'max lifetime reached'), lifetimeMs);
  process.once('SIGINT', () => void stop(0, 'SIGINT'));
  process.once('SIGTERM', () => void stop(0, 'SIGTERM'));

  if (settings.selfTest) {
    const pass = await selfTest(settings, running).catch((error: unknown) => {
      logLine({ event: 'self-test error', name: (error as Error)?.name ?? 'Error' });
      return false;
    });
    clearTimeout(lifetime);
    await stop(pass ? 0 : 1, pass ? 'self-test passed' : 'self-test failed');
  } else {
    printInstructions(settings, running, stopsAt);
  }
  return done;
}

process.exitCode = await main().catch((error: unknown) => {
  process.stderr.write(`fu02-server: could not start: ${(error as Error)?.message ?? String(error)}\n`);
  return 2;
});
process.exit();
