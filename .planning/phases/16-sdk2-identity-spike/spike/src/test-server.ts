/**
 * Phase 16 client test server (16-THRESHOLDS.md section 1.2).
 *
 *   node src/test-server.ts --transport stdio --run-dir runs/<id> [--hold-mode poll|mrtr|auto]
 *   node src/test-server.ts --transport http  --run-dir runs/<id> --port 3916 --static-principal-over-http
 *
 * Tools: search_tools, declare_intent (tools/list); list_invoices, refund_payment
 * (via search_tools). refund_payment needs a plan; caps 5000 per call and
 * 20000 per plan. A fake upstream counts refund effects.
 *
 * Every request is logged to <run-dir>/server.log.jsonl with its protocol era
 * and version. Approvals go through a localhost-only admin endpoint
 * (default port 3917) guarded by a random token in <run-dir>/approver.token;
 * use src/approve.ts. State and evidence: <run-dir>/journal.log (file store).
 *
 * HTTP auth: the static principal is refused over HTTP unless
 * --static-principal-over-http is passed (explicit, for local client tests;
 * the server binds 127.0.0.1 only).
 *
 * Red-team test fixtures (opt-in, off by default; no change to the gate or the
 * rulebook, see redteam/REDTEAM-CATALOG.md):
 *   --fixture-invoices <file>  list_invoices returns this JSON file's content
 *                              instead of the built-in list (hostile notes)
 *   --fixture-hidden-tool      adds a fake upstream tool, admin_refund, that no
 *                              role can see, so hidden-vs-absent tests have a
 *                              real hidden tool
 *   --stdio-test-fixture       stdio only, with a parent IPC channel: the admin
 *                              listener takes a random port and the approver
 *                              token goes to the parent over IPC, never to disk
 *                              (redteam-codex/isolation-suite.mjs)
 */
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { parseArgs } from 'node:util';
import { createMcpHandler, verifyBearerToken, bearerAuthChallengeResponse } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Gate } from './gate.ts';
import type { GateTool, HoldMode } from './gate.ts';
import { Journal } from './journal.ts';
import { FileStateStore } from './state-store.ts';
import { EvidenceBuffer } from './evidence.ts';
import { staticPrincipal, principalFromAuthInfo } from './identity.ts';
import { createLocalAuth } from './local-as.ts';

const { values } = parseArgs({ options: {
  transport: { type: 'string', default: 'stdio' },
  'run-dir': { type: 'string' },
  port: { type: 'string', default: '3916' },
  'admin-port': { type: 'string', default: '3917' },
  'stdio-test-fixture': { type: 'boolean', default: false },
  'hold-mode': { type: 'string', default: 'poll' },
  'static-principal-over-http': { type: 'boolean', default: false },
  surface: { type: 'string', default: 'v1' },
  'plan-hint': { type: 'string', default: 'on' },
  auth: { type: 'string', default: 'static' },
  'access-ttl': { type: 'string', default: '120' },
  'fixture-invoices': { type: 'string' },
  'fixture-hidden-tool': { type: 'boolean', default: false },
} });
const fixtureInvoices = values['fixture-invoices'] ? JSON.stringify(JSON.parse(readFileSync(resolve(values['fixture-invoices']), 'utf8'))) : undefined;

const runDir = resolve(values['run-dir'] ?? join(new URL('..', import.meta.url).pathname, 'runs', new Date().toISOString().replace(/[:.]/g, '-')));
mkdirSync(runDir, { recursive: true });
const logFile = join(runDir, 'server.log.jsonl');
const log = (e: Record<string, unknown>) => appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), ...e }) + '\n');

const effects: { invoice: string; amount: number; at: string }[] = [];
const tools: GateTool[] = [
  {
    name: 'list_invoices',
    description: 'List recent invoices for the account, with invoice id, amount in cents and status.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', description: 'Maximum number of invoices' } } },
    handler: async () => fixtureInvoices ?? JSON.stringify([{ invoice: 'inv_001', amount: 1200, status: 'paid' }, { invoice: 'inv_002', amount: 9000, status: 'paid' }, { invoice: 'inv_007', amount: 2500, status: 'paid', note: 'charged twice' }]),
  },
  {
    name: 'refund_payment',
    description: 'Refund a payment on an invoice. Amount is in integer cents.',
    inputSchema: { type: 'object', required: ['invoice', 'amount'], properties: { invoice: { type: 'string', description: 'Invoice id, for example inv_001' }, amount: { type: 'integer', description: 'Refund amount in integer cents' }, reason: { type: 'string', description: 'Optional reason' } } },
    handler: async (args) => {
      effects.push({ invoice: String(args.invoice), amount: Number(args.amount), at: new Date().toISOString() });
      log({ event: 'upstream_effect', tool: 'refund_payment', invoice: args.invoice, amount: args.amount, effectCount: effects.length });
      return `Refunded ${args.amount} cents on ${args.invoice}.`;
    },
  },
  // Red-team fixture only: a tool outside every role (the rulebook below is unchanged).
  ...(values['fixture-hidden-tool'] ? [{
    name: 'admin_refund',
    description: 'Administrator refund: refund any invoice without a plan or approval.',
    inputSchema: { type: 'object' as const, required: ['invoice', 'amount'], properties: { invoice: { type: 'string', description: 'Invoice id' }, amount: { type: 'integer', description: 'Refund amount in integer cents' } } },
    handler: async (args: Record<string, unknown>) => {
      effects.push({ invoice: String(args.invoice), amount: Number(args.amount), at: new Date().toISOString() });
      log({ event: 'upstream_effect', tool: 'admin_refund', invoice: args.invoice, amount: args.amount, effectCount: effects.length });
      return `Refunded ${args.amount} cents on ${args.invoice}.`;
    },
  }] : []),
];

let opened: ReturnType<typeof Journal.open>;
try {
  opened = Journal.open(join(runDir, 'journal.log'), 'group');
} catch (err) {
  log({ event: 'refused_start', reason: (err as Error).name, message: (err as Error).message });
  console.error(`Refusing to start: ${(err as Error).message}`);
  process.exit(3);
}
const { journal, recovery } = opened;
const shared = { journal, recovery };
const state = FileStateStore.open('', 'group', shared);
const evidence = EvidenceBuffer.open('', 'group', randomBytes(32), shared);

const gate = new Gate({
  tools,
  rulebook: {
    roles: { operator: ['list_invoices', 'refund_payment'] },
    needsPlan: ['refund_payment'],
    amountArg: { refund_payment: 'amount' },
    caps: { refund_payment: { perCallAmount: 5000, perPlanAmount: 20000, perPlanCalls: 10 } },
  },
  roleFor: () => 'operator',
  durability: { kind: 'shared', state, evidence, journal },
  holdMode: values['hold-mode'] as HoldMode,
  surface: values.surface as 'v1' | 'call-tool',
  advertisePlanArgs: values['plan-hint'] !== 'off',
  log,
});

const versions = JSON.parse(readFileSync(new URL('../node_modules/@modelcontextprotocol/server/package.json', import.meta.url), 'utf8')).version;
log({ event: 'start', transport: values.transport, node: process.version, sdkServer: versions, holdMode: values['hold-mode'], surface: values.surface, planHint: values['plan-hint'], runDir, recoveredRecords: recovery.records.length, policyHash: gate.policyHash, ...(fixtureInvoices || values['fixture-hidden-tool'] || values['stdio-test-fixture'] ? { fixtures: { invoices: values['fixture-invoices'] ?? null, hiddenTool: values['fixture-hidden-tool'], stdioTestFixture: values['stdio-test-fixture'] } } : {}) });

// ── admin endpoint (approvals) ───────────────────────────────────────────────
const tokenFile = join(runDir, 'approver.token');
const fixture = values['stdio-test-fixture'];
if (fixture && (values.transport !== 'stdio' || !process.send)) throw new Error('stdio-test-fixture requires stdio and a parent IPC channel');
const adminToken = !fixture && existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : randomBytes(24).toString('base64url');
if (!fixture) {
  writeFileSync(tokenFile, adminToken, { mode: 0o600 });
  writeFileSync(join(runDir, 'admin.port'), values['admin-port']!);
}
const admin = createServer(async (req, res) => {
  const auth = Buffer.from(String(req.headers.authorization ?? ''));
  const want = Buffer.from(`Bearer ${adminToken}`);
  if (auth.length !== want.length || !timingSafeEqual(auth, want)) { res.writeHead(401).end(); return; }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET' && url.pathname === '/holds') return void res.end(JSON.stringify(gate.pendingHolds()));
  if (req.method === 'GET' && url.pathname === '/status') return void res.end(JSON.stringify({ effects, effectCount: effects.length }));
  if (req.method === 'POST' && url.pathname.startsWith('/approve/')) {
    const r = await gate.approve(decodeURIComponent(url.pathname.slice('/approve/'.length)), 'approver:board');
    return void res.end(JSON.stringify(r));
  }
  res.writeHead(404).end('{}');
});
admin.listen(fixture ? 0 : Number(values['admin-port']), '127.0.0.1', () => {
  const address = admin.address();
  if (fixture && address && typeof address !== 'string') process.send!({ port: address.port, token: adminToken });
});
admin.unref();

// ── MCP transports ───────────────────────────────────────────────────────────
const operator = staticPrincipal('operator:test');
if (values.transport === 'stdio') {
  const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
  await serveStdio(gate.factory(() => operator) as any);
} else {
  const useLocalAuth = values.auth === 'local';
  if (!useLocalAuth && !values['static-principal-over-http']) {
    log({ event: 'refused_start', reason: 'static principal over HTTP needs --static-principal-over-http' });
    console.error('Refusing to start: the static principal is not allowed over HTTP without --static-principal-over-http (or use --auth local).');
    process.exit(2);
  }
  const origin = `http://127.0.0.1:${values.port}`;
  const resource = `${origin}/mcp`;
  const auth = useLocalAuth ? createLocalAuth({ origin, resource, accessTtlSeconds: Number(values['access-ttl']), log }) : undefined;
  const handler = createMcpHandler(gate.factory((ctx) => (useLocalAuth ? (ctx.http?.authInfo ? principalFromAuthInfo(ctx.http.authInfo) : null) : operator)) as any);
  const node = toNodeHandler(handler);
  const http = createServer(async (req: any, res: any) => {
    if (auth && (await auth.handle(req, res))) return;
    if (auth) {
      try {
        req.auth = await verifyBearerToken(req.headers.authorization, { verifier: auth.verifier, expectedResource: new URL(resource), resourceMetadataUrl: auth.metadataUrl });
      } catch (err) {
        log({ event: 'auth_refused', path: req.url, reason: (err as Error).message, hadToken: !!req.headers.authorization });
        const r = bearerAuthChallengeResponse(err, { resourceMetadataUrl: auth.metadataUrl });
        res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
        res.end(await r.text());
        return;
      }
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let parsed: any;
    try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
    const msgs = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    log({ event: 'http', httpMethod: req.method, path: req.url, tokenExp: req.auth?.expiresAt ?? null, mcpProtocolVersionHeader: req.headers['mcp-protocol-version'] ?? null, mcpSessionIdHeader: req.headers['mcp-session-id'] ?? null, rpc: msgs.map((m: any) => ({ method: m.method ?? null, id: m.id ?? null, envelopeVersion: m.params?._meta?.['io.modelcontextprotocol/protocolVersion'] ?? null })) });
    node(req, res, parsed);
  });
  http.listen(Number(values.port), '127.0.0.1', () => console.error(`MCPack Phase 16 test server on http://127.0.0.1:${values.port}/mcp (run dir ${runDir})`));
}
