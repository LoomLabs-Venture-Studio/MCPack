/**
 * LT: latency re-measure of the non-durable decision path on protocol
 * 2026-07-28 (D-17-28), recorded against ADR-002 line 1: MCPack may add at
 * most 1 ms p99 at 1 concurrent call and at most 2 ms at 32, over bare
 * SDK 2.x.
 *
 * Why it exists: the Phase 16 benchmark silently ran SDK 2.x on the
 * 2025-era path (QA F-7). Here every client is pinned to 2026-07-28 and talks
 * Streamable HTTP through `createMcpHandler`'s per-request factory. The
 * negotiated protocol is checked after every connect, and any other era
 * aborts the whole report (LT-3). The harness never connects a client over
 * the SDK's in-memory transport, which cannot offer 2026-07-28. (Wrap mode,
 * W0′ below, uses it inside MCPack between its gate and the wrapped server;
 * that hop is MCPack's own, and the caller's era is asserted as for every run.)
 *
 * Two modes, each in its own process:
 * - Default (`npm run latency`): the judged run. Exactly the sequence 17-15
 *   was accepted on (6ba0129): B1′ and G0′ at L1 and the context cells below.
 *   No wrap-mode server is built in this process: with the wrap cells in the
 *   same process and repetitions, the judged G0′ N=1 p99 rose from
 *   0.65-0.95 ms to 2.32 ms on the same code (GC pressure and code-path
 *   interference from the in-memory transport and the wrapped server).
 * - Wrap (`npm run latency:wrap`, i.e. `--wrap`): reported, not judged. B1′,
 *   B1w′ and W0′ only, in their own process, with their own report
 *   (test/harness/latency-wrap-report.json, gitignored) and no line 1 verdict.
 *
 * Variants (16-THRESHOLDS.md §4, ported):
 * - B1′: bare SDK 2.x. `createMcpHandler(() => new Server(...))` listing
 *   `bench_noop`; no MCPack.
 * - G0′: MCPack. `createMCPackServer` with the 50-tool corpus plus
 *   `bench_noop`, behind MCPack's edge core: Host/Origin, JSON parse, ES256
 *   bearer verification by the OIDC adapter against the identity kit's
 *   issuer (key set fetched once), identity mapping, role mapping, the gate.
 * - W0′ (wrap mode only; reported, not judged): MCPack wrap mode.
 *   `mcpack(server, config)` over an SDK 2.x `Server` that lists the same
 *   50-tool corpus plus `bench_noop` as G0′, behind the same edge, token,
 *   OIDC verifier and role mapping; one in-process proxy hop, a frozen tool
 *   snapshot and a structuredClone of the arguments on every call.
 * - B1w′ (wrap mode only; reported, not judged): W0′'s bare comparison, that
 *   same wrapped server served bare with `createMcpHandler`. It differs from
 *   B1′ only in listing the corpus too, so B1′ is left exactly as it was.
 *
 * Layers and workloads:
 * - L1 (judged): the client's `fetch` goes straight into the handler's fetch
 *   face, in process (no socket). W1 = a direct `tools/call` of `bench_noop`
 *   with the 161-byte W1 arguments, closed loop at N = 1, 8, 32, 128.
 * - W1c (reported, not judged): G0′ with the same call made through
 *   `call_tool`, at N = 1 and 32.
 * - L2 (reported, not judged): the same pair over a loopback `node:http`
 *   server; MCPack through its full Node edge. N = 1 and 32.
 * - Wrap mode (reported, not judged): B1′ (reference), B1w′ and W0′, W1 at
 *   L1, N = 1 and 32, interleaved in that order within each repetition.
 *   Added p99 for wrap = W0′ − B1w′; W0′ − B1′ is reported alongside.
 *
 * Statistics (both modes): 2,000 warm-up and 20,000 measured calls per run;
 * 5 repetitions interleaved across variants; a cell's value is the median of
 * its run p99s; added p99 = G0′ − B1′ at the same N. ES256 verification is
 * timed on its own (p50, p99).
 *
 * Output: default mode writes test/harness/latency-v2-report.json, wrap mode
 * test/harness/latency-wrap-report.json (both gitignored), each with the
 * protocol of every run, machine conditions at start and end, and no
 * absolute paths; each mode removes only its own stale report. The era
 * assertion and the path guard apply to both. `--quick` (1 repetition,
 * N = 1 and 32, short runs) is for smoke runs only, in either mode: the
 * report says `"quick": true` and its numbers do not count (F-15).
 *
 * Usage: npm run latency [-- --quick]
 *        npm run latency:wrap [-- --quick]
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

import { createServer } from 'node:http';
import type { Server as NodeHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, freemem, loadavg, release, totalmem, type as osType } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMCPackServer, mcpack } from '../../src/index.js';
import type { MCPackHttpListener } from '../../src/index.js';
import { createOidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import type { OidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import { startIssuerServer } from '../support/identity-kit.js';
import type { IssuerServer, TestIssuer } from '../support/identity-kit.js';
import { BENCH_TOOL, NOOP_TEXT, W1_ARG_BYTES, buildSyntheticTools, w1Args } from './corpus.js';

// ─── Settings ───────────────────────────────────────────────────────────────

/** The protocol era every run must negotiate; anything else aborts the report. */
const PROTOCOL = '2026-07-28';

const ARGS = process.argv.slice(2);
for (const arg of ARGS) {
  if (arg !== '--quick' && arg !== '--wrap') {
    throw new Error(`latency-v2: unknown argument ${JSON.stringify(arg)}; the only options are --quick and --wrap`);
  }
}
const QUICK = ARGS.includes('--quick');
/** Wrap mode: B1′, B1w′ and W0′ only, in this process; reported, not judged. */
const WRAP = ARGS.includes('--wrap');
const REPS = QUICK ? 1 : 5;
const CONC = QUICK ? [1, 32] : [1, 8, 32, 128];
/** Concurrencies of the context cells (W1c, L2); the two judged ones. */
const CONTEXT_CONC = [1, 32];
/** Concurrencies of wrap mode, in full and quick runs alike. */
const WRAP_CONC = [1, 32];
const WARM = QUICK ? 200 : 2000;
const MEASURED = QUICK ? 1000 : 20000;
const ES256_SAMPLES = QUICK ? 1000 : 5000;

/** The MCP endpoint: the resource the tokens name, and the in-process request URL. */
const ENDPOINT = 'http://127.0.0.1/mcp';
const TOKEN_TTL_SECONDS = 3600;
const LIMIT_N1_MS = 1;
const LIMIT_N32_MS = 2;

const REPORT_URL = new URL('./latency-v2-report.json', import.meta.url);
const WRAP_REPORT_URL = new URL('./latency-wrap-report.json', import.meta.url);
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIB = 1024 * 1024;

// ─── Helpers ────────────────────────────────────────────────────────────────

const r3 = (x: number): number => Math.round(x * 1000) / 1000;

/** Floor-index percentile, as in perf-bench and the Phase 16 spike. */
function percentile(samples: readonly number[], pct: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((pct / 100) * sorted.length))]!;
}

const median = (xs: readonly number[]): number => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/**
 * Never write an absolute local path into the results (QA L-9, from the
 * Phase 16 bench's `describeScratch`). Inside the repo, record the path
 * relative to the repo root; outside it, record nothing about the path.
 */
function describePath(path: string): string {
  const rel = relative(REPO_ROOT, resolve(path));
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  return '(outside the repo; path not recorded)';
}

/** A version from a package.json inside the repo's dependency tree. */
function packageVersion(relativeToRepo: string): string {
  const pkg = JSON.parse(readFileSync(new URL(`../../${relativeToRepo}`, import.meta.url), 'utf8')) as { version?: unknown };
  return typeof pkg.version === 'string' ? pkg.version : 'unknown';
}

/** Swap in use, from the OS; never fails the run. */
function swapUsage(): { totalMiB: number; usedMiB: number } | 'unavailable' {
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' });
      const total = /total = ([\d.]+)M/.exec(out);
      const used = /used = ([\d.]+)M/.exec(out);
      if (total && used) return { totalMiB: Math.round(Number(total[1])), usedMiB: Math.round(Number(used[1])) };
    }
    if (process.platform === 'linux') {
      const info = readFileSync('/proc/meminfo', 'utf8');
      const total = /SwapTotal:\s+(\d+) kB/.exec(info);
      const free = /SwapFree:\s+(\d+) kB/.exec(info);
      if (total && free) {
        return { totalMiB: Math.round(Number(total[1]) / 1024), usedMiB: Math.round((Number(total[1]) - Number(free[1])) / 1024) };
      }
    }
  } catch {
    // reported as unavailable
  }
  return 'unavailable';
}

/** Free memory, swap in use and load average now: what each run records, outside its measured loop. */
function runConditions(): { freeMemMiB: number; swapUsedMiB: number | null; loadAvg1m: number } {
  const swap = swapUsage();
  return {
    freeMemMiB: Math.round(freemem() / MIB),
    swapUsedMiB: swap === 'unavailable' ? null : swap.usedMiB,
    loadAvg1m: Math.round(loadavg()[0]! * 100) / 100,
  };
}

/** Free memory, swap in use and load average, recorded at the start and end of a session. */
function machineConditions(): Record<string, unknown> {
  return {
    at: new Date().toISOString(),
    freeMemMiB: Math.round(freemem() / MIB),
    totalMemMiB: Math.round(totalmem() / MIB),
    swap: swapUsage(),
    loadAvg1m5m15m: loadavg().map((x) => Math.round(x * 100) / 100),
  };
}

// ─── Harnesses ──────────────────────────────────────────────────────────────

interface CallResult {
  readonly isError?: unknown;
}

interface Harness {
  /** The negotiated protocol, checked to be PROTOCOL. */
  readonly protocol: string;
  call(i: number): Promise<CallResult>;
  close(): Promise<void>;
}

/** Thrown when a client negotiates any era but PROTOCOL; aborts the report. */
class EraError extends Error {}

/**
 * An SDK 2.x client pinned to 2026-07-28 over Streamable HTTP. With `face`,
 * every request goes in process into that fetch face (L1); without it, over
 * the network to `url` (L2).
 */
async function connectClient(
  url: URL,
  opts: { readonly face?: (request: Request) => Promise<Response>; readonly token?: string },
): Promise<{ client: Client; protocol: string }> {
  const client = new Client({ name: 'latency-v2', version: '0' }, { versionNegotiation: { mode: { pin: PROTOCOL } } });
  const face = opts.face;
  const transport = new StreamableHTTPClientTransport(url, {
    ...(face === undefined ? {} : { fetch: (u: string | URL, init?: RequestInit) => face(new Request(u, init)) }),
    ...(opts.token === undefined ? {} : { requestInit: { headers: { authorization: `Bearer ${opts.token}` } } }),
  });
  await client.connect(transport);
  const protocol = client.getNegotiatedProtocolVersion() ?? '(none)';
  if (protocol !== PROTOCOL) {
    await client.close().catch(() => undefined);
    throw new EraError(`latency-v2: the client negotiated ${protocol}, not ${PROTOCOL}; aborting the whole report (F-7)`);
  }
  return { client, protocol };
}

/** B1′'s server: the bare SDK floor, one no-op tool, no MCPack. */
function bareServer(): Server {
  const server = new Server({ name: 'b1-bare-sdk', version: '0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: [BENCH_TOOL] }));
  server.setRequestHandler('tools/call', () => ({ content: [{ type: 'text', text: NOOP_TEXT }] }));
  return server;
}

async function listen(server: NodeHttpServer): Promise<URL> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
}

async function stopServer(server: NodeHttpServer): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

/** B1′: bare `createMcpHandler`, in process (L1) or over loopback HTTP (L2). */
async function makeBare(layer: 'L1' | 'L2'): Promise<Harness> {
  const handler = createMcpHandler(() => bareServer());
  let http: NodeHttpServer | undefined;
  let url = new URL(ENDPOINT);
  if (layer === 'L2') {
    const node = toNodeHandler(handler);
    http = createServer((req, res) => void node(req, res));
    url = await listen(http);
  }
  const { client, protocol } = await connectClient(url, layer === 'L1' ? { face: (request) => handler.fetch(request) } : {});
  return {
    protocol,
    call: (i) => client.callTool({ name: BENCH_TOOL.name, arguments: w1Args(i) }) as Promise<CallResult>,
    close: async () => {
      await client.close();
      if (http) await stopServer(http);
      await handler.close?.();
    },
  };
}

/** What every MCPack harness shares: the issuer, its warm verifier. */
interface IdentitySetup {
  readonly issuer: TestIssuer;
  readonly verifier: OidcVerifier;
}

const CORPUS = buildSyntheticTools(50);

/** G0′: MCPack build mode behind its edge, in process (L1) or over its Node edge (L2). */
async function makeMCPack(layer: 'L1' | 'L2', identity: IdentitySetup, via: 'direct' | 'call_tool'): Promise<Harness> {
  const tools = [...CORPUS, BENCH_TOOL].map((tool) => ({ ...tool, handler: async () => NOOP_TEXT }));
  const mcpack = createMCPackServer({
    name: 'g0-mcpack',
    version: '2.0.0',
    tools,
    roles: { bench: '*' },
    identity: {
      issuers: [{ issuer: identity.issuer.issuer, namespace: 'bench', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
      resources: { mcp: ENDPOINT },
      verifier: identity.verifier,
    },
    roleMapping: [{ when: { subject: 'user-1' }, role: 'bench' }],
  });
  let listener: MCPackHttpListener | undefined;
  try {
    listener = await mcpack.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    const face = listener.fetch;
    const url = layer === 'L2' ? await listen(listener.server) : new URL(ENDPOINT);
    const token = identity.issuer.mint({}, { aud: ENDPOINT, ttlSeconds: TOKEN_TTL_SECONDS });
    const { client, protocol } = await connectClient(url, layer === 'L1' ? { face, token } : { token });
    const call =
      via === 'direct'
        ? (i: number) => client.callTool({ name: BENCH_TOOL.name, arguments: w1Args(i) }) as Promise<CallResult>
        : (i: number) =>
            client.callTool({ name: 'call_tool', arguments: { name: BENCH_TOOL.name, arguments: w1Args(i) } }) as Promise<CallResult>;
    const opened = listener;
    return {
      protocol,
      call,
      close: async () => {
        await client.close();
        await opened.close();
        mcpack.handle.destroy();
      },
    };
  } catch (error: unknown) {
    await listener?.close().catch(() => undefined);
    mcpack.handle.destroy();
    throw error;
  }
}

// ─── Wrap-mode harnesses (only `--wrap` builds these; reported, not judged) ──

/**
 * The server W0′ wraps and B1w′ serves bare: an SDK 2.x `Server` listing the
 * 50-tool corpus plus `bench_noop`, as G0′ does, and answering every call
 * with the no-op text, as B1′ does.
 */
function wrappableServer(): Server {
  const server = new Server({ name: 'w0-wrapped', version: '0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: [...CORPUS, BENCH_TOOL] }));
  server.setRequestHandler('tools/call', () => ({ content: [{ type: 'text', text: NOOP_TEXT }] }));
  return server;
}

/**
 * B1w′: `wrappableServer()` served bare by `createMcpHandler`, in process
 * (L1). As `makeBare('L1')`, which stays exactly as the judged run had it.
 */
async function makeBareWrappable(): Promise<Harness> {
  const handler = createMcpHandler(() => wrappableServer());
  const { client, protocol } = await connectClient(new URL(ENDPOINT), { face: (request) => handler.fetch(request) });
  return {
    protocol,
    call: (i) => client.callTool({ name: BENCH_TOOL.name, arguments: w1Args(i) }) as Promise<CallResult>,
    close: async () => {
      await client.close();
      await handler.close?.();
    },
  };
}

/**
 * W0′: MCPack wrap mode over `wrappableServer()`, in process (L1), behind the
 * same edge, token, OIDC verifier and role mapping as G0′.
 */
async function makeWrap(identity: IdentitySetup): Promise<Harness> {
  const wrapped = await mcpack(wrappableServer(), {
    roles: { bench: '*' },
    identity: {
      issuers: [{ issuer: identity.issuer.issuer, namespace: 'bench', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
      resources: { mcp: ENDPOINT },
      verifier: identity.verifier,
    },
    roleMapping: [{ when: { subject: 'user-1' }, role: 'bench' }],
  });
  let listener: MCPackHttpListener | undefined;
  try {
    listener = await wrapped.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    const token = identity.issuer.mint({}, { aud: ENDPOINT, ttlSeconds: TOKEN_TTL_SECONDS });
    const { client, protocol } = await connectClient(new URL(ENDPOINT), { face: listener.fetch, token });
    const opened = listener;
    return {
      protocol,
      call: (i) => client.callTool({ name: BENCH_TOOL.name, arguments: w1Args(i) }) as Promise<CallResult>,
      close: async () => {
        await client.close();
        await opened.close();
        wrapped.handle.destroy();
      },
    };
  } catch (error: unknown) {
    await listener?.close().catch(() => undefined);
    wrapped.handle.destroy();
    throw error;
  }
}

const NOT_JUDGED = '(reported, not judged)';

// ─── Closed-loop runner (Phase 16 spike, unchanged method) ──────────────────

async function closedLoop(call: Harness['call'], conc: number, warm: number, measured: number) {
  const total = warm + measured;
  const samples: number[] = [];
  let next = 0;
  const t0 = performance.now();
  let tMeasureStart = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= total) return;
      if (i === warm) tMeasureStart = performance.now();
      const s = performance.now();
      const r = await call(i);
      if (r?.isError) throw new Error(`latency-v2: call ${i} failed: ${JSON.stringify(r).slice(0, 200)}`);
      if (i >= warm) samples.push(performance.now() - s);
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  const wall = performance.now() - (tMeasureStart || t0);
  return {
    n: samples.length,
    p50: r3(percentile(samples, 50)),
    p95: r3(percentile(samples, 95)),
    p99: r3(percentile(samples, 99)),
    p999: r3(percentile(samples, 99.9)),
    max: r3(Math.max(...samples)),
    throughputPerSec: Math.round(samples.length / (wall / 1000)),
  };
}

// ─── Reports ────────────────────────────────────────────────────────────────

/** The report as JSON, or a throw if it would contain an absolute local path (both modes). */
function guardedReportText(out: unknown): string {
  const text = JSON.stringify(out, null, 2);
  if (text.includes(REPO_ROOT) || /\/(Users|home)\//.test(text)) {
    throw new Error('latency-v2: the report would contain an absolute local path; not written');
  }
  return text;
}

// ─── Session ────────────────────────────────────────────────────────────────

interface RunRecord {
  workload: 'W1' | 'W1c';
  layer: 'L1' | 'L2';
  variant: 'B1' | 'G0' | 'B1w' | 'W0';
  conc: number;
  rep: number;
  protocol: string;
  n: number;
  p50: number;
  p95: number;
  p99: number;
  p999: number;
  max: number;
  throughputPerSec: number;
  /** Machine conditions taken just before the run (not timed). */
  conditions: { freeMemMiB: number; swapUsedMiB: number | null; loadAvg1m: number };
}

async function main(): Promise<void> {
  // A stale report must never pass for this run's: remove it first (each mode only its own).
  const reportUrl = WRAP ? WRAP_REPORT_URL : REPORT_URL;
  rmSync(reportUrl, { force: true });

  const w1Bytes = Buffer.byteLength(JSON.stringify(w1Args(1)));
  if (w1Bytes !== W1_ARG_BYTES) throw new Error(`latency-v2: w1Args(1) is ${w1Bytes} bytes, expected ${W1_ARG_BYTES}`);
  const lastIndex = WARM + MEASURED - 1;

  const session = {
    startedAt: new Date().toISOString(),
    protocolRequired: PROTOCOL,
    quick: QUICK,
    node: process.version,
    v8: process.versions.v8,
    libuv: process.versions.uv,
    os: `${osType()} ${release()}`,
    arch: arch(),
    cpu: { model: cpus()[0]?.model ?? 'unknown', logicalCores: cpus().length },
    sdk: {
      server: packageVersion('node_modules/@modelcontextprotocol/server/package.json'),
      client: packageVersion('node_modules/@modelcontextprotocol/client/package.json'),
      node: packageVersion('node_modules/@modelcontextprotocol/node/package.json'),
    },
    mcpack: packageVersion('package.json'),
    mcpackOidc: packageVersion('packages/mcpack-oidc/package.json'),
    machineAtStart: machineConditions(),
    w1ArgBytes: { atIndex1: w1Bytes, max: Buffer.byteLength(JSON.stringify(w1Args(lastIndex))) },
    reps: REPS,
    conc: WRAP ? WRAP_CONC : CONC,
    contextConc: CONTEXT_CONC.filter((c) => CONC.includes(c)),
    warm: WARM,
    measured: MEASURED,
    report: describePath(fileURLToPath(reportUrl)),
    ...(WRAP ? { mode: `wrap ${NOT_JUDGED}` } : {}),
  };
  console.error('session', session);

  let issuers: IssuerServer | undefined;
  try {
    issuers = await startIssuerServer();
    const issuer = issuers.addIssuer('bench');
    const verifier = await createOidcVerifier({
      issuers: [{ issuer: issuer.issuer, audiences: [ENDPOINT] }],
      allowInsecureLocalhost: true,
      // One key set fetch for the whole session: no refetch inside a measured run.
      maxKeyAgeMs: 86_400_000,
    });
    const identity: IdentitySetup = { issuer, verifier };

    // ES256 verification cost on its own (identity at the edge), after the key set is warm.
    const probeToken = issuer.mint({}, { aud: ENDPOINT, ttlSeconds: TOKEN_TTL_SECONDS });
    await verifier.verifyAccessToken(probeToken);
    const verifyTimes: number[] = [];
    for (let i = 0; i < ES256_SAMPLES; i++) {
      const t0 = performance.now();
      await verifier.verifyAccessToken(probeToken);
      verifyTimes.push(performance.now() - t0);
    }
    const es256VerifyMs = { n: ES256_SAMPLES, p50: r3(percentile(verifyTimes, 50)), p99: r3(percentile(verifyTimes, 99)) };
    console.error('ES256 verify ms', es256VerifyMs);

    const runs: RunRecord[] = [];
    const measure = async (
      key: Pick<RunRecord, 'workload' | 'layer' | 'variant' | 'conc' | 'rep'>,
      build: () => Promise<Harness>,
    ): Promise<void> => {
      const harness = await build();
      try {
        const conditions = runConditions();
        const result = await closedLoop((i) => harness.call(i), key.conc, WARM, MEASURED);
        runs.push({ ...key, protocol: harness.protocol, ...result, conditions });
        console.error(
          `rep ${key.rep} N=${key.conc} ${key.workload}/${key.layer}/${key.variant}: ` +
            `p50 ${result.p50} p99 ${result.p99} ms, ${result.throughputPerSec}/s [${harness.protocol}]` +
            (WRAP ? ` ${NOT_JUDGED}` : ''),
        );
      } finally {
        await harness.close();
      }
    };

    // Interleaved: each repetition walks every concurrency, and every variant within it.
    if (WRAP) {
      // Wrap mode (reported, not judged): B1′ as the reference, then B1w′ and W0′.
      for (let rep = 0; rep < REPS; rep++) {
        for (const conc of WRAP_CONC) {
          await measure({ workload: 'W1', layer: 'L1', variant: 'B1', conc, rep }, () => makeBare('L1'));
          await measure({ workload: 'W1', layer: 'L1', variant: 'B1w', conc, rep }, () => makeBareWrappable());
          await measure({ workload: 'W1', layer: 'L1', variant: 'W0', conc, rep }, () => makeWrap(identity));
        }
      }
    } else {
      for (let rep = 0; rep < REPS; rep++) {
        for (const conc of CONC) {
          await measure({ workload: 'W1', layer: 'L1', variant: 'B1', conc, rep }, () => makeBare('L1'));
          await measure({ workload: 'W1', layer: 'L1', variant: 'G0', conc, rep }, () => makeMCPack('L1', identity, 'direct'));
          if (CONTEXT_CONC.includes(conc)) {
            await measure({ workload: 'W1c', layer: 'L1', variant: 'G0', conc, rep }, () =>
              makeMCPack('L1', identity, 'call_tool'),
            );
            await measure({ workload: 'W1', layer: 'L2', variant: 'B1', conc, rep }, () => makeBare('L2'));
            await measure({ workload: 'W1', layer: 'L2', variant: 'G0', conc, rep }, () => makeMCPack('L2', identity, 'direct'));
          }
        }
      }
    }

    // LT-3: every run on the target era, or no report at all.
    if (!runs.every((run) => run.protocol === PROTOCOL)) {
      throw new EraError(`latency-v2: a run negotiated another era than ${PROTOCOL}; aborting the whole report (F-7)`);
    }

    // ── Cells and the ADR-002 line 1 verdict ──
    const cellKey = (w: string, l: string, v: string, c: number): string => `${w}/${l}/${v}@${c}`;
    const cells: Record<string, Record<string, unknown> & { p99Median: number }> = {};
    for (const run of runs) {
      const key = cellKey(run.workload, run.layer, run.variant, run.conc);
      if (cells[key]) continue;
      const rs = runs.filter(
        (r) => r.workload === run.workload && r.layer === run.layer && r.variant === run.variant && r.conc === run.conc,
      );
      const p99s = rs.map((r) => r.p99);
      cells[key] = {
        workload: run.workload,
        layer: run.layer,
        variant: run.variant,
        conc: run.conc,
        reps: rs.length,
        p99Median: median(p99s),
        p99Min: Math.min(...p99s),
        p99Max: Math.max(...p99s),
        p50Median: median(rs.map((r) => r.p50)),
        throughputMedian: median(rs.map((r) => r.throughputPerSec)),
      };
    }
    const cell = (w: string, l: string, v: string, c: number) => {
      const found = cells[cellKey(w, l, v, c)];
      if (!found) throw new Error(`latency-v2: missing cell ${cellKey(w, l, v, c)}`);
      return found;
    };

    const conditionsAcrossRuns = () => ({
      minFreeMemMiB: Math.min(...runs.map((r) => r.conditions.freeMemMiB)),
      maxSwapUsedMiB: runs.some((r) => r.conditions.swapUsedMiB === null)
        ? null
        : Math.max(...runs.map((r) => r.conditions.swapUsedMiB ?? 0)),
      maxLoadAvg1m: Math.max(...runs.map((r) => r.conditions.loadAvg1m)),
    });

    if (WRAP) {
      // ── Wrap mode: reported, not judged; no line 1 verdict here ──
      /** Wrap mode's added p99 at L1, W1: W0′ minus `bare` at the same N. */
      const addedWrap = (bare: 'B1w' | 'B1', c: number): number =>
        r3(cell('W1', 'L1', 'W0', c).p99Median - cell('W1', 'L1', bare, c).p99Median);
      const wrap = {
        note:
          `${NOT_JUDGED}: wrap mode (W0′) is not part of the ADR-002 line 1 verdict, which only ` +
          '`npm run latency` computes, from B1′ and G0′ in its own process',
        ...(QUICK ? { quickNote: 'quick run: smoke test only (F-15)' } : {}),
        W0_minus_B1w_addedP99ByConc: Object.fromEntries(WRAP_CONC.map((c) => [c, addedWrap('B1w', c)])),
        W0_minus_B1_addedP99ByConc: Object.fromEntries(WRAP_CONC.map((c) => [c, addedWrap('B1', c)])),
      };
      const wrapOut = {
        quick: QUICK,
        mode: 'wrap',
        judged: false,
        note: wrap.note,
        variants: {
          B1: `B1′ ${NOT_JUDGED} here: bare SDK 2.x, createMcpHandler(() => new Server(...)) listing bench_noop; the reference for W0′ − B1′`,
          B1w: `B1w′ ${NOT_JUDGED}: the server W0′ wraps (SDK 2.x Server listing the 50-tool corpus + bench_noop) served bare by createMcpHandler; W0′'s bare comparison`,
          W0: `W0′ ${NOT_JUDGED}: MCPack wrap mode, mcpack(server, config) over B1w′'s server, behind the same edge, token, OIDC verifier and role mapping as G0′`,
        },
        layers: { L1: 'in process: the client fetch goes straight into the fetch face' },
        workloads: { W1: `direct tools/call of bench_noop, ${W1_ARG_BYTES}-byte arguments, ~50-byte text result` },
        session: {
          ...session,
          finishedAt: new Date().toISOString(),
          machineAtEnd: machineConditions(),
          conditionsAcrossRuns: conditionsAcrossRuns(),
          jwksFetches: verifier.fetchCounts().jwks,
        },
        es256VerifyMs,
        cells,
        wrap,
        runs,
      };
      writeFileSync(WRAP_REPORT_URL, guardedReportText(wrapOut));
      console.log(
        JSON.stringify(
          {
            quick: QUICK,
            mode: `wrap ${NOT_JUDGED}`,
            protocol: PROTOCOL,
            es256VerifyMs,
            cells: Object.fromEntries(
              Object.entries(cells).map(([k, c]) => [k, `${c.p99Median} [${String(c.p99Min)}-${String(c.p99Max)}]`]),
            ),
            wrap:
              `${NOT_JUDGED} W0′ − B1w′ p99: ` +
              WRAP_CONC.map((c) => `N=${c}: ${addedWrap('B1w', c)} ms`).join('; ') +
              '; W0′ − B1′ p99: ' +
              WRAP_CONC.map((c) => `N=${c}: ${addedWrap('B1', c)} ms`).join('; ') +
              (QUICK ? ' (quick run: smoke only)' : ''),
          },
          null,
          1,
        ),
      );
      console.log(`Report written to ${session.report}`);
      return;
    }

    const added = (workload: 'W1' | 'W1c', layer: 'L1' | 'L2', c: number): number =>
      r3(cell(workload, layer, 'G0', c).p99Median - cell('W1', layer, 'B1', c).p99Median);
    const addedN1 = added('W1', 'L1', 1);
    const addedN32 = added('W1', 'L1', 32);
    const acceptance = {
      rule: 'ADR-002 line 1 (16-THRESHOLDS.md §4.6 line 1): G0′ − B1′ p99 ≤ 1 ms at N=1 and ≤ 2 ms at N=32, W1, L1',
      counts: !QUICK,
      ...(QUICK ? { note: 'quick run: smoke test only; its numbers do not count for acceptance (F-15)' } : {}),
      line1_nonDurable: {
        addedP99AtN1: addedN1,
        limitN1: LIMIT_N1_MS,
        passN1: addedN1 <= LIMIT_N1_MS,
        addedP99AtN32: addedN32,
        limitN32: LIMIT_N32_MS,
        passN32: addedN32 <= LIMIT_N32_MS,
        pass: addedN1 <= LIMIT_N1_MS && addedN32 <= LIMIT_N32_MS,
      },
      addedP99ByConc: Object.fromEntries(CONC.map((c) => [c, added('W1', 'L1', c)])),
      context: {
        note: 'reported, not judged',
        W1c_viaCallTool_addedP99ByConc: Object.fromEntries(session.contextConc.map((c) => [c, added('W1c', 'L1', c)])),
        L2_loopbackHttp_addedP99ByConc: Object.fromEntries(session.contextConc.map((c) => [c, added('W1', 'L2', c)])),
      },
    };

    const out = {
      quick: QUICK,
      variants: {
        B1: "B1′: bare SDK 2.x, createMcpHandler(() => new Server(...)) listing bench_noop",
        G0: 'G0′: MCPack createMCPackServer (50-tool corpus + bench_noop) behind its edge: ES256 verification, identity, role mapping, gate',
      },
      layers: {
        L1: 'in process: the client fetch goes straight into the fetch face (judged)',
        L2: 'loopback node:http server; MCPack through its full Node edge (context)',
      },
      workloads: {
        W1: `direct tools/call of bench_noop, ${W1_ARG_BYTES}-byte arguments, ~50-byte text result`,
        W1c: 'the same call through call_tool (context)',
      },
      session: {
        ...session,
        finishedAt: new Date().toISOString(),
        machineAtEnd: machineConditions(),
        conditionsAcrossRuns: conditionsAcrossRuns(),
        jwksFetches: verifier.fetchCounts().jwks,
      },
      es256VerifyMs,
      cells,
      acceptance,
      runs,
    };

    writeFileSync(REPORT_URL, guardedReportText(out));
    const line = acceptance.line1_nonDurable;
    console.log(
      JSON.stringify(
        {
          quick: QUICK,
          protocol: PROTOCOL,
          es256VerifyMs,
          cells: Object.fromEntries(
            Object.entries(cells).map(([k, c]) => [k, `${c.p99Median} [${String(c.p99Min)}-${String(c.p99Max)}]`]),
          ),
          line1: `N=1: added p99 = ${line.addedP99AtN1} ms (limit ${LIMIT_N1_MS} ms) ${line.passN1 ? 'PASS' : 'FAIL'}; ` +
            `N=32: added p99 = ${line.addedP99AtN32} ms (limit ${LIMIT_N32_MS} ms) ${line.passN32 ? 'PASS' : 'FAIL'}` +
            (QUICK ? ' (quick run: does not count)' : ''),
        },
        null,
        1,
      ),
    );
    console.log(`Report written to ${session.report}`);
  } finally {
    await issuers?.close();
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
