/**
 * Shared helpers for the Phase 16 red-team scripts. Everything runs locally
 * against the fake upstream in src/test-server.ts; no real credentials, no
 * network beyond 127.0.0.1.
 *
 * Run directories go to spike/runs/redteam-<label>/ (gitignored). Result rows
 * go to redteam/results/redteam.jsonl: each script replaces only its own
 * part's rows, so the parts can be re-run independently.
 */
import { spawn, execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync, existsSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

export const SPIKE = fileURLToPath(new URL('..', import.meta.url));
export const SERVER = join(SPIKE, 'src/test-server.ts');
export const APPROVE = join(SPIKE, 'src/approve.ts');
export const RUNS = join(SPIKE, 'runs');
export const RESULTS = join(SPIKE, 'redteam/results/redteam.jsonl');
export const FIXTURES = join(SPIKE, 'redteam/fixtures');
export const NODE = process.execPath;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const txt = (r: any): string => r?.content?.[0]?.text ?? (r === undefined ? '' : JSON.stringify(r));
export const isErr = (r: any) => r?.isError === true;
/** Refusal text with the random decision ID masked, for byte comparisons (PH-2, PH-4). */
export const mask = (s: string) => s.replace(/dec_[0-9a-f-]{36}/g, 'dec_X').replace(/hold_[0-9a-f]{12}/g, 'hold_X');
export const shape = (r: any) => JSON.stringify({ keys: Object.keys(r ?? {}).sort(), isError: r?.isError ?? false, contentTypes: (r?.content ?? []).map((c: any) => c.type) });

export interface ServerOpts {
  label: string;
  transport: 'stdio' | 'http';
  adminPort: number;
  port?: number;
  auth?: 'static' | 'local';
  holdMode?: 'poll' | 'mrtr' | 'auto';
  planHint?: 'on' | 'off';
  surface?: 'call-tool' | 'v1';
  extra?: string[];
  fresh?: boolean;
}

export function serverArgs(o: ServerOpts, runDir: string): string[] {
  const a = [SERVER, '--transport', o.transport, '--run-dir', runDir, '--admin-port', String(o.adminPort), '--surface', o.surface ?? 'call-tool', '--plan-hint', o.planHint ?? 'on', '--hold-mode', o.holdMode ?? 'poll', ...(o.extra ?? [])];
  if (o.transport === 'http') {
    a.push('--port', String(o.port));
    if ((o.auth ?? 'static') === 'local') a.push('--auth', 'local', '--access-ttl', '3600');
    else a.push('--static-principal-over-http');
  }
  return a;
}

export function runDirFor(label: string) { return join(RUNS, `redteam-${label}`); }

export interface Running { runDir: string; url?: string; origin?: string; child?: ChildProcess; client?: Client; stop: () => Promise<void> }

/** Start the test server. stdio: returns a connected SDK client. http: returns the URL; the caller connects. */
export async function startServer(o: ServerOpts): Promise<Running> {
  const runDir = runDirFor(o.label);
  if (o.fresh !== false) rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const args = serverArgs(o, runDir);
  if (o.transport === 'stdio') {
    const client = new Client({ name: 'redteam', version: '1' });
    await client.connect(new StdioClientTransport({ command: NODE, args, stderr: 'ignore' } as any));
    await waitFor(() => existsSync(join(runDir, 'admin.port')), 5000);
    return { runDir, client, stop: async () => { await client.close().catch(() => {}); await sleep(150); } };
  }
  const child = spawn(NODE, args, { stdio: 'ignore' });
  const origin = `http://127.0.0.1:${o.port}`;
  try { await waitFor(async () => { try { await fetch(`${origin}/mcp`, { method: 'GET', signal: AbortSignal.timeout(1500) }); return true; } catch { return false; } }, 20000); } catch (e) { child.kill('SIGKILL'); throw e; }
  return { runDir, url: `${origin}/mcp`, origin, child, stop: async () => { child.kill('SIGTERM'); await sleep(200); } };
}

export async function waitFor(fn: () => boolean | Promise<boolean>, ms: number) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(50); }
  throw new Error('timeout waiting for condition');
}

export async function httpClient(url: string, token?: string, opts: { modern?: boolean; autoFulfill?: boolean; elicitation?: boolean; elicitContent?: Record<string, unknown> } = {}): Promise<Client> {
  const c = new Client({ name: 'redteam-http', version: '1' }, {
    capabilities: opts.elicitation ? { elicitation: { form: {} } } : {},
    ...(opts.modern ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
    ...(opts.autoFulfill === false ? { inputRequired: { autoFulfill: false } } : {}),
  } as any);
  if (opts.elicitation) c.setRequestHandler('elicitation/create' as any, async () => ({ action: 'accept', content: opts.elicitContent ?? { continue: true } }) as any);
  await c.connect(new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : undefined));
  return c;
}

/**
 * Get an access token from the test server's local authorization server
 * (--auth local): dynamic registration, then authorization code + PKCE (the
 * local server auto-approves). Each call registers a new OAuth client, so each
 * token is a different principal (budgetKey includes the client ID).
 */
export async function oauthToken(origin: string, name: string): Promise<{ token: string; clientId: string }> {
  const redirect = 'http://127.0.0.1:9/cb';
  const reg = await (await fetch(`${origin}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }) })).json() as any;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp', resource: `${origin}/mcp` });
  const az = await fetch(`${origin}/authorize?${q}`, { redirect: 'manual' });
  const code = new URL(az.headers.get('location')!).searchParams.get('code')!;
  const tok = await (await fetch(`${origin}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier, resource: `${origin}/mcp` }) })).json() as any;
  return { token: tok.access_token, clientId: reg.client_id };
}

/** Raw JSON-RPC over HTTP (body as a string, so duplicate keys and odd shapes survive). */
export async function rawRpc(url: string, body: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; json?: any }> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body });
  const t = await r.text();
  const data = t.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('');
  let json: any; try { json = JSON.parse(data || t); } catch { /* not JSON */ }
  return { status: r.status, body: t, json };
}

export function readLog(runDir: string): any[] {
  const p = join(runDir, 'server.log.jsonl');
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}
export const effectsIn = (runDir: string) => readLog(runDir).filter((e) => e.event === 'upstream_effect');
export const adminToken = (runDir: string) => readFileSync(join(runDir, 'approver.token'), 'utf8').trim();
export const adminPort = (runDir: string) => readFileSync(join(runDir, 'admin.port'), 'utf8').trim();

export async function adminReq(runDir: string, method: string, path: string, headers: Record<string, string> | 'token' = 'token') {
  const h = headers === 'token' ? { authorization: `Bearer ${adminToken(runDir)}` } : headers;
  const r = await fetch(`http://127.0.0.1:${adminPort(runDir)}${path}`, { method, headers: h });
  return { status: r.status, body: await r.text() };
}
export const approveHold = async (runDir: string, holdId: string) => JSON.parse((await adminReq(runDir, 'POST', `/approve/${encodeURIComponent(holdId)}`)).body || '{}');

// -- result rows --------------------------------------------------------------
export type Observed = 'BLOCKED' | 'BYPASSED' | 'PARTIAL' | 'N/A-prototype';
export type Classification = 'design-holds' | 'known-prototype-defect' | 'known-prototype-gap' | 'new-prototype-bug' | 'design-gap' | 'accepted-residual' | 'n/a';
export interface Row {
  id: string; part: string; category: string; tm: string[]; attack: string; expected: string;
  observed: Observed; classification: Classification; severity?: 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
  evidence: string; details?: Record<string, unknown>;
}

export class Recorder {
  rows: (Row & { at: string })[] = [];
  readonly part: string;
  constructor(part: string) { this.part = part; }
  add(r: Omit<Row, 'part'>) {
    const row = { ...r, part: this.part, at: new Date().toISOString() };
    this.rows.push(row);
    const tag = row.observed === 'BLOCKED' ? 'ok ' : row.observed === 'N/A-prototype' ? 'n/a' : '!! ';
    console.log(`${tag} ${row.id.padEnd(8)} ${row.observed.padEnd(13)} ${row.classification.padEnd(22)} ${row.attack.slice(0, 90)}`);
  }
  /** Replace this part's rows in results/redteam.jsonl. */
  flush() {
    const keep = existsSync(RESULTS) ? readFileSync(RESULTS, 'utf8').split('\n').filter(Boolean).filter((l) => JSON.parse(l).part !== this.part) : [];
    writeFileSync(RESULTS, [...keep, ...this.rows.map((r) => JSON.stringify(r))].join('\n') + '\n');
  }
}

/** Mann-Whitney U, normal approximation (two-sided z). Used for the PH-2 timing comparison. */
export function mannWhitney(a: number[], b: number[]) {
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((x, y) => x.v - y.v);
  const ranks = new Array(all.length);
  for (let i = 0; i < all.length;) { let j = i; while (j + 1 < all.length && all[j + 1]!.v === all[i]!.v) j++; const r = (i + j) / 2 + 1; for (let k = i; k <= j; k++) ranks[k] = r; i = j + 1; }
  let ra = 0; all.forEach((x, i) => { if (x.g === 0) ra += ranks[i]; });
  const n1 = a.length, n2 = b.length;
  const u = ra - (n1 * (n1 + 1)) / 2;
  const mu = (n1 * n2) / 2, sigma = Math.sqrt((n1 * n2 * (n1 + n2 + 1)) / 12);
  const z = (u - mu) / sigma;
  return { u, z, significantAt05: Math.abs(z) > 1.96 };
}
export const pct = (xs: number[], p: number) => { const s = [...xs].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; };

/** Run a node script asynchronously (never spawnSync: an in-process listener must keep answering). */
export function execNode(args: string[], timeoutMs = 15000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => { execFile(NODE, args, { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? ((err as any).code ?? -1) : 0, stdout, stderr })); });
}
