/**
 * The latency harness's variants, closed-loop runner and machine readings,
 * shared by the orchestrator (`latency-v2.ts`) and the one-run child
 * (`latency-v2-run.ts`). Only the child builds a variant: one per process.
 *
 * Variant construction is unchanged from the accepted 17-15 harness; the one
 * difference is that the bearer token is minted by the orchestrator, which
 * holds the issuer's keys, and handed to the child (same claims, audience
 * and lifetime as before).
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

import { createServer } from 'node:http';
import type { Server as NodeHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { freemem, loadavg, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMCPackServer, mcpack } from '../../src/index.js';
import type { MCPackHttpListener } from '../../src/index.js';
import type { OidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import { BENCH_TOOL, NOOP_TEXT, buildSyntheticTools, w1Args } from './corpus.js';

// ─── Settings shared by parent and child ────────────────────────────────────

/** The protocol era every run must negotiate; anything else aborts the report. */
export const PROTOCOL = '2026-07-28';
/** The MCP endpoint: the resource the tokens name, and the in-process request URL. */
export const ENDPOINT = 'http://127.0.0.1/mcp';
export const TOKEN_TTL_SECONDS = 3600;
const MIB = 1024 * 1024;

// ─── Helpers ────────────────────────────────────────────────────────────────

export const r3 = (x: number): number => Math.round(x * 1000) / 1000;

/** Floor-index percentile, as in perf-bench and the Phase 16 spike. */
export function percentile(samples: readonly number[], pct: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((pct / 100) * sorted.length))]!;
}

/** Swap in use, from the OS; never fails the run. */
export function swapUsage(): { totalMiB: number; usedMiB: number } | 'unavailable' {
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

export interface RunConditions {
  freeMemMiB: number;
  swapUsedMiB: number | null;
  loadAvg1m: number;
}

/** Free memory, swap in use and load average now: what each run records, outside its measured loop. */
export function runConditions(): RunConditions {
  const swap = swapUsage();
  return {
    freeMemMiB: Math.round(freemem() / MIB),
    swapUsedMiB: swap === 'unavailable' ? null : swap.usedMiB,
    loadAvg1m: Math.round(loadavg()[0]! * 100) / 100,
  };
}

/** Free memory, swap in use and load average, recorded at the start and end of a session. */
export function machineConditions(): Record<string, unknown> {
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

export interface Harness {
  /** The negotiated protocol, checked to be PROTOCOL. */
  readonly protocol: string;
  call(i: number): Promise<CallResult>;
  close(): Promise<void>;
}

/** Thrown when a client negotiates any era but PROTOCOL; aborts the report. */
export class EraError extends Error {}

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
export async function makeBare(layer: 'L1' | 'L2'): Promise<Harness> {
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

/** What every MCPack harness shares: the issuer's URL, a warm verifier, and a bearer token minted by the parent. */
export interface IdentitySetup {
  readonly issuerUrl: string;
  readonly verifier: OidcVerifier;
  readonly token: string;
}

const CORPUS = buildSyntheticTools(50);

/** G0′: MCPack build mode behind its edge, in process (L1) or over its Node edge (L2). */
export async function makeMCPack(layer: 'L1' | 'L2', identity: IdentitySetup, via: 'direct' | 'call_tool'): Promise<Harness> {
  const tools = [...CORPUS, BENCH_TOOL].map((tool) => ({ ...tool, handler: async () => NOOP_TEXT }));
  const mcpack = await createMCPackServer({
    name: 'g0-mcpack',
    version: '2.0.0',
    tools,
    roles: { bench: '*' },
    identity: {
      issuers: [{ issuer: identity.issuerUrl, namespace: 'bench', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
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
    const token = identity.token;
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

// ─── Wrap-mode harnesses (only `--wrap` runs these; reported, not judged) ───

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

/** B1w′: `wrappableServer()` served bare by `createMcpHandler`, in process (L1), as `makeBare('L1')`. */
export async function makeBareWrappable(): Promise<Harness> {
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
export async function makeWrap(identity: IdentitySetup): Promise<Harness> {
  const wrapped = await mcpack(wrappableServer(), {
    roles: { bench: '*' },
    identity: {
      issuers: [{ issuer: identity.issuerUrl, namespace: 'bench', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
      resources: { mcp: ENDPOINT },
      verifier: identity.verifier,
    },
    roleMapping: [{ when: { subject: 'user-1' }, role: 'bench' }],
  });
  let listener: MCPackHttpListener | undefined;
  try {
    listener = await wrapped.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    const { client, protocol } = await connectClient(new URL(ENDPOINT), { face: listener.fetch, token: identity.token });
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

// ─── Closed-loop runner (Phase 16 spike, unchanged method) ──────────────────

export interface LoopResult {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  p999: number;
  max: number;
  throughputPerSec: number;
}

export async function closedLoop(call: Harness['call'], conc: number, warm: number, measured: number): Promise<LoopResult> {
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

// ─── One run: the parent's request to a child, and the child's answer ───────

export type Variant = 'B1' | 'G0' | 'B1w' | 'W0';

export interface RunKey {
  workload: 'W1' | 'W1c';
  layer: 'L1' | 'L2';
  variant: Variant;
  conc: number;
  rep: number;
}

/** What the parent sends a child on stdin: one run, and the identity it needs (MCPack variants only). */
export interface RunSpec extends RunKey {
  warm: number;
  measured: number;
  identity?: { issuerUrl: string; token: string };
}

/** What a child prints as its one stdout line. */
export interface ChildResult extends RunKey, LoopResult {
  protocol: string;
  /** Machine conditions taken just before the run (not timed). */
  conditions: RunConditions;
  /** Key set fetches by this child's verifier (MCPack variants), or null. */
  jwksFetches: number | null;
}

/** The exit code a child uses for an era failure, so the parent aborts with EraError. */
export const ERA_EXIT_CODE = 3;

/** Whether a variant runs behind MCPack's edge and so needs the identity. */
export const needsIdentity = (variant: Variant): boolean => variant === 'G0' || variant === 'W0';

/** Builds the one variant a spec names. */
export function buildVariant(spec: RunSpec, identity: IdentitySetup | undefined): Promise<Harness> {
  const need = (): IdentitySetup => {
    if (!identity) throw new Error(`latency-v2: variant ${spec.variant} needs the identity`);
    return identity;
  };
  switch (spec.variant) {
    case 'B1':
      if (spec.workload !== 'W1') throw new Error('latency-v2: B1′ runs W1 only');
      return makeBare(spec.layer);
    case 'G0':
      return makeMCPack(spec.layer, need(), spec.workload === 'W1c' ? 'call_tool' : 'direct');
    case 'B1w':
      if (spec.workload !== 'W1' || spec.layer !== 'L1') throw new Error('latency-v2: B1w′ runs W1 at L1 only');
      return makeBareWrappable();
    case 'W0':
      if (spec.workload !== 'W1' || spec.layer !== 'L1') throw new Error('latency-v2: W0′ runs W1 at L1 only');
      return makeWrap(need());
  }
}
