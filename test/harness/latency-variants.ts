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
 * 19-16 adds the durable no-plan variant G0′d (G0′ with a journal: every
 * call's evidence goes through the file store before dispatch) and the
 * pieces every durable deployment shares (its manifest, keys and journal
 * seams). Their modules (`serve`, `backend`, the manifest, `fileops`) are the
 * ones `createMCPackServer` already loads, so the ungated children load
 * nothing new.
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

import { createServer } from 'node:http';
import type { Server as NodeHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { freemem, loadavg, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import type { Client } from '@modelcontextprotocol/client';
import { connectBenchClient } from './client-transport.js';
import type { ClientTransportKind } from './client-transport.js';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMCPackServer, mcpack } from '../../src/index.js';
import type { MCPackHttpListener } from '../../src/index.js';
import { assemble, servingSurface, startAssembled } from '../../src/serve.js';
import { assembleEnforcing } from '../support/enforce.js';
import type { JournalIo } from '../../src/serve.js';
import { createBuildBackend } from '../../src/backend.js';
import type { BuildToolDefinition } from '../../src/backend.js';
import { loadManifest, manifestToolEntry } from '../../src/manifest/manifest.js';
import { nodeRawFs } from '../../src/journal/fileops.js';
import { SNAPSHOT_TEMP_FILE } from '../../src/journal/compaction.js';
import { JOURNAL_FILE } from '../../src/journal/file-store.js';
import type { RawFs } from '../../src/journal/fileops.js';
import type { DeploymentKeysConfig, KeyPurpose } from '../../src/keys/provider.js';
import type { MCPackMetrics } from '../../src/metrics.js';
import type { ManifestConfig } from '../../src/types.js';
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
  // 19-16 prep: the selected benchmark client transport (client-transport.ts); the SDK's requests either way.
  const client = await connectBenchClient(url, { name: 'latency-v2', protocol: PROTOCOL, ...opts });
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

// ─── Durable variants (19-16; Q4 (a), D-19-08) ──────────────────────────────

/** The durable variants: G0′ and Gp′ with a journal (`config.journal`), so every decision goes through the file store. */
export type DurableVariant = 'G0d' | 'Gpd';
/** How the report names them. */
export const DURABLE_LABEL: Readonly<Record<DurableVariant, string>> = Object.freeze({ G0d: 'G0′d', Gpd: 'Gp′d' });
/** The journal's folder in a run's directory; the manifest is `manifest.json` beside it. */
export const JOURNAL_DIR_NAME = 'journal';
export const MANIFEST_FILE_NAME = 'manifest.json';

/** `metrics().journal` of a durable run, or null without a journal. */
export type JournalSnapshot = MCPackMetrics['journal'];

/** A harness over a journal: its metrics are read outside the measured loop. */
export interface DurableHarness extends Harness {
  journalMetrics(): JournalSnapshot;
  /** The copy's writer number (`metrics().copy.writer`): two copies on one journal get two. */
  writer(): number | null;
}

/** Fresh random deployment keys, never written anywhere (copies of one deployment share one set). */
export function randomDeploymentKeys(): DeploymentKeysConfig {
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  return { request: k('req-1'), requestState: k('rs-1'), content: k('ct-1'), webhook: k('wh-1'), principal: k('pr-1') };
}

/** Deployment keys as base64url text, to hand to a copy over stdin (never argv, env or the report). */
export type DeploymentKeysText = Readonly<Record<KeyPurpose, { readonly id: string; readonly key: string }>>;

export function keysToText(keys: DeploymentKeysConfig): DeploymentKeysText {
  const one = (purpose: KeyPurpose) => {
    const active = keys[purpose].active;
    return { id: active.id, key: Buffer.from(active.key).toString('base64url') };
  };
  return { request: one('request'), requestState: one('requestState'), content: one('content'), webhook: one('webhook'), principal: one('principal') };
}

export function keysFromText(text: DeploymentKeysText): DeploymentKeysConfig {
  const one = (purpose: KeyPurpose) => ({ active: { id: text[purpose].id, key: Buffer.from(text[purpose].key, 'base64url') } });
  return { request: one('request'), requestState: one('requestState'), content: one('content'), webhook: one('webhook'), principal: one('principal') };
}

/**
 * Writes a deployment's manifest (19-06; 19-FORMAT-DRAFT §5) into `dir` and
 * returns its `config.manifest`: every tool pinned under `local` (build
 * mode), evidence profile `facts`, no code hooks, and the rulebook (`null`
 * when there is none: the manifest requires the key).
 */
export function writeBenchManifest(
  dir: string,
  deploymentId: string,
  tools: readonly BuildToolDefinition[],
  rulebook: Readonly<Record<string, unknown>> | null,
): ManifestConfig {
  const file = join(dir, MANIFEST_FILE_NAME);
  const manifest = {
    mcpackManifest: 1,
    deployment: { id: deploymentId, generation: 1 },
    evidence: { profile: 'facts' },
    rulebook,
    tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
  };
  writeFileSync(file, JSON.stringify(manifest), { mode: 0o600 });
  return { file, hash: loadManifest(file).hash };
}

/** True for each path the journal's file is opened under: a compaction writes the new one under a temporary name, then renames it. */
function journalPaths(journalPath: string): (path: string) => boolean {
  const compacting = join(dirname(journalPath), SNAPSHOT_TEMP_FILE);
  return (path) => path === journalPath || path === compacting;
}

/**
 * LD-4's stub: a `RawFs` whose `fsync` of the journal file `journalPath`
 * resolves `delayMs` (rounded up to a whole ms) after the real one. Every
 * durable commit waits for that `fsync`, so every call waits at least that
 * long: a slower disk, not a blocked event loop. Other `fsync`s (the startup
 * probe's file, the directory) are not delayed. With `realFsync: false` (LD-4
 * in process, a stubbed journal) no `fsync` touches the disk at all.
 */
export function slowFsyncRawFs(delayMs: number, journalPath: string, opts: { readonly realFsync?: boolean } = {}): RawFs {
  if (!(Number.isFinite(delayMs) && delayMs > 0)) throw new Error(`latency-v2: the fsync stub needs a delay above 0 ms, got ${delayMs}`);
  const wait = Math.ceil(delayMs);
  const real = opts.realFsync !== false;
  const journalFds = new Set<number>();
  const isJournal = journalPaths(journalPath);
  return {
    ...nodeRawFs,
    open: async (path: string, flags: Parameters<RawFs['open']>[1], mode?: number) => {
      const fd = await nodeRawFs.open(path, flags, mode);
      if (isJournal(path)) journalFds.add(fd);
      return fd;
    },
    close: async (fd: number) => {
      journalFds.delete(fd);
      await nodeRawFs.close(fd);
    },
    fsync: async (fd: number) => {
      if (real) await nodeRawFs.fsync(fd);
      if (journalFds.has(fd)) await new Promise<void>((done) => setTimeout(done, wait));
    },
  };
}

/**
 * The disk's own time (the `ci` allowance): each `fsync` of the journal file
 * is given to `record` as the ms the event loop sat idle while it ran. Time the
 * main thread spends in JavaScript is never counted, so slower MCPack code
 * can't widen its limit; a loop busy during an `fsync` only lowers the figure.
 * Known and accepted: all time inside `nodeRawFs.fsync` counts as disk, so other
 * file work queued in the thread pool can widen the figure.
 * Wrap it around the stubs, so a slow disk they imitate counts as disk.
 */
export function timedFsyncRawFs(inner: RawFs, journalPath: string, record: (ms: number) => void): RawFs {
  const journalFds = new Set<number>();
  const isJournal = journalPaths(journalPath);
  return {
    ...inner,
    open: async (path: string, flags: Parameters<RawFs['open']>[1], mode?: number) => {
      const fd = await inner.open(path, flags, mode);
      if (isJournal(path)) journalFds.add(fd);
      return fd;
    },
    close: async (fd: number) => {
      journalFds.delete(fd);
      await inner.close(fd);
    },
    fsync: async (fd: number) => {
      const before = performance.eventLoopUtilization();
      await inner.fsync(fd);
      if (journalFds.has(fd)) record(performance.eventLoopUtilization(before).idle);
    },
  };
}

/**
 * The `ci` self-test's stub: each write to the journal file first keeps the
 * main thread busy for `delayMs`, as slower MCPack code under the write lock
 * would. The `fsync` is untouched.
 */
export function slowWriteRawFs(delayMs: number, journalPath: string, inner: RawFs = nodeRawFs): RawFs {
  if (!(Number.isFinite(delayMs) && delayMs > 0)) throw new Error(`latency-v2: the write stub needs a delay above 0 ms, got ${delayMs}`);
  const journalFds = new Set<number>();
  const isJournal = journalPaths(journalPath);
  return {
    ...inner,
    open: async (path: string, flags: Parameters<RawFs['open']>[1], mode?: number) => {
      const fd = await inner.open(path, flags, mode);
      if (isJournal(path)) journalFds.add(fd);
      return fd;
    },
    close: async (fd: number) => {
      journalFds.delete(fd);
      await inner.close(fd);
    },
    write: (fd, buffer, offset, length, position) => {
      if (journalFds.has(fd)) {
        const until = performance.now() + delayMs;
        while (performance.now() < until);
      }
      return inner.write(fd, buffer, offset, length, position);
    },
  };
}

/**
 * A durable run's disk figures from its timed journal `fsync`s. No margin: in one copy with no refusal every
 * counted flush ends in an `fsync` of the journal, so fewer timed than flushes means the timing missed the file.
 */
export function diskFsyncFigures(samples: readonly number[], flushes: number): { readonly p99Ms: number; readonly fsyncs: number } {
  if (samples.length === 0 || samples.length < flushes) {
    throw new Error(`latency-v2-run: timed ${samples.length} journal fsyncs for ${flushes} flushes`);
  }
  return { p99Ms: Math.round(percentile(samples, 99) * 10_000) / 10_000, fsyncs: samples.length };
}

/** Where one durable deployment keeps its journal, and the seams a run may set. */
export interface DurableSetup {
  /** The run's directory (absolute; never reported): the journal is its `journal` folder. */
  readonly dir: string;
  /** LD-4 only: each journal `fsync` waits this many ms more ({@link slowFsyncRawFs}). 0 or absent: the real path. */
  readonly fsyncStubMs?: number;
  /** The `ci` self-test only: each journal write keeps the main thread busy this long ({@link slowWriteRawFs}). */
  readonly writeStubMs?: number;
  /** The `ci` profile only: each journal `fsync`'s time on the disk ({@link timedFsyncRawFs}). */
  readonly onDiskFsync?: (ms: number) => void;
  /** Each flush's moments (`JournalIo.flushStamps`): the copies cells only, never a judged run. */
  readonly flushStamps?: (waitStart: number, acquired: number, released: number) => void;
  /** Shared by copies of one deployment; default fresh random keys. */
  readonly keys?: DeploymentKeysConfig;
  /** Shared by copies of one deployment; default a manifest written into `dir`. */
  readonly manifest?: ManifestConfig;
  /** LD-4 in process only: the stub replaces the real `fsync` instead of following it, and tmpfs is accepted. */
  readonly stubbedJournal?: boolean;
}

/** The durable part of a deployment's config (journal, manifest, keys) and its journal seams, undefined when none is set. */
export function durableDeployment(
  setup: DurableSetup,
  deploymentId: string,
  tools: readonly BuildToolDefinition[],
  rulebook: Readonly<Record<string, unknown>> | null,
): {
  readonly config: { readonly journal: { readonly dir: string }; readonly manifest: ManifestConfig; readonly keys: DeploymentKeysConfig };
  readonly journalIo: JournalIo | undefined;
} {
  const manifest = setup.manifest ?? writeBenchManifest(setup.dir, deploymentId, tools, rulebook);
  const stub = setup.fsyncStubMs ?? 0;
  const stubbed = setup.stubbedJournal === true;
  const journalFile = join(setup.dir, JOURNAL_DIR_NAME, JOURNAL_FILE);
  let raw: RawFs | undefined = stub > 0 ? slowFsyncRawFs(stub, journalFile, { realFsync: !stubbed }) : undefined;
  if ((setup.writeStubMs ?? 0) > 0) raw = slowWriteRawFs(setup.writeStubMs!, journalFile, raw);
  if (setup.onDiskFsync !== undefined) raw = timedFsyncRawFs(raw ?? nodeRawFs, journalFile, setup.onDiskFsync);
  const io: JournalIo = {
    ...(raw === undefined ? {} : { raw }),
    ...(stubbed ? { allowTmpfsForTests: true } : {}),
    ...(setup.flushStamps === undefined ? {} : { flushStamps: setup.flushStamps }),
  };
  return {
    config: { journal: { dir: join(setup.dir, JOURNAL_DIR_NAME) }, manifest, keys: setup.keys ?? randomDeploymentKeys() },
    journalIo: Object.keys(io).length === 0 ? undefined : io,
  };
}

/** G0′d's tools: G0′'s 50-tool corpus plus `bench_noop`, every handler the no-op. */
export function noPlanTools(): BuildToolDefinition[] {
  return [...CORPUS, BENCH_TOOL].map((tool) => ({ ...tool, handler: async () => NOOP_TEXT })) as unknown as BuildToolDefinition[];
}

/**
 * G0′d: G0′ (build mode, the same corpus, edge, token, OIDC verifier and role
 * mapping) with a journal, its manifest and keys, through
 * `createMCPackServer`'s own path (assemble, startAssembled, servingSurface)
 * so the LD-4 stub and the copies' flush stamps can be set. No rulebook: a
 * role-only deployment with a journal keeps evidence (D-19-04), so each W1
 * call's `authorized` record is durable before dispatch and its `completed`
 * record rides a later flush. In process (L1), direct `tools/call`.
 */
export async function makeDurableNoPlan(identity: IdentitySetup, setup: DurableSetup): Promise<DurableHarness> {
  const tools = noPlanTools();
  const durable = durableDeployment(setup, 'latency-g0d', tools, null);
  const assembled = assembleEnforcing(
    {
      roles: { bench: '*' },
      identity: {
        issuers: [{ issuer: identity.issuerUrl, namespace: 'bench', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
        resources: { mcp: ENDPOINT },
        verifier: identity.verifier,
      },
      roleMapping: [{ when: { subject: 'user-1' }, role: 'bench' }],
      ...durable.config,
    },
    {
      ...createBuildBackend(tools),
      serverInfo: { name: 'g0d-mcpack', version: '2.0.0' },
      ...(durable.journalIo === undefined ? {} : { journalIo: durable.journalIo }),
    },
  );
  const started = await startAssembled(assembled);
  const mcpack = servingSurface(started);
  let listener: MCPackHttpListener | undefined;
  try {
    listener = await mcpack.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    const { client, protocol } = await connectClient(new URL(ENDPOINT), { face: listener.fetch, token: identity.token });
    const opened = listener;
    return {
      protocol,
      call: (i) => client.callTool({ name: BENCH_TOOL.name, arguments: w1Args(i) }) as Promise<CallResult>,
      journalMetrics: () => mcpack.handle.metrics().journal,
      writer: () => mcpack.handle.metrics().copy.writer,
      close: async () => {
        await client.close();
        await opened.close();
        mcpack.handle.destroy();
        await started.journal?.close();
      },
    };
  } catch (error: unknown) {
    await listener?.close().catch(() => undefined);
    mcpack.handle.destroy();
    await started.journal?.close().catch(() => undefined);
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
  /** 19-16: also report {@link RunClock} (durable mode sets it; the other modes' children are unchanged). */
  clock?: boolean;
  /** 19-16 prep: the benchmark's client transport (client-transport.ts); absent: `harness`. */
  clientTransport?: ClientTransportKind;
}

/**
 * Wall clock against the monotonic clock over a run, read just before and
 * just after the closed loop (outside it): the WSL2 drift of 18-20, recorded
 * per run (19-16's measurement rule). ppm = (mono − wall) / wall × 10⁶.
 */
export interface RunClock {
  readonly wallMs: number;
  readonly monoMs: number;
  readonly ppm: number;
}

/** Starts a {@link RunClock} reading; call the result once the run is over. */
export function startRunClock(): () => RunClock {
  const wall0 = Date.now();
  const mono0 = performance.now();
  return () => {
    const wallMs = Date.now() - wall0;
    const monoMs = performance.now() - mono0;
    return { wallMs, monoMs: r3(monoMs), ppm: wallMs > 0 ? Math.round(((monoMs - wallMs) / wallMs) * 1e6) : 0 };
  };
}

/**
 * One durable run (19-16), as the orchestrator sends it to `latency-v2-run.ts`:
 * G0′d (W1) or Gp′d (Wg) at L1, with its directory and the run's seams.
 */
export interface DurableRunSpec {
  readonly workload: 'W1' | 'Wg';
  readonly layer: 'L1';
  readonly variant: DurableVariant | 'G0h';
  readonly conc: number;
  readonly rep: number;
  readonly warm: number;
  readonly measured: number;
  readonly identity: { readonly issuerUrl: string; readonly token: string };
  readonly durable: {
    /** The run's own directory (absolute; never reported). */
    readonly dir: string;
    /** LD-4's stub: ms added to every journal `fsync` (0: the real path). */
    readonly fsyncStubMs: number;
    /** The `ci` self-test's stub: ms every journal write keeps the main thread busy (absent: none). */
    readonly writeStubMs?: number;
    /** The `ci` profile: time each journal `fsync` on the disk (absent: not timed). */
    readonly timeDisk?: boolean;
    /** The miss catch-up probe (reported, never paired): count and time the journal's `stat` calls by caller. */
    readonly statProbe: boolean;
  };
  /** 19-16 prep: the benchmark's client transport (client-transport.ts); absent: `harness`. */
  readonly clientTransport?: ClientTransportKind;
}

/** What a child prints as its one stdout line. */
export interface ChildResult extends RunKey, LoopResult {
  protocol: string;
  /** Machine conditions taken just before the run (not timed). */
  conditions: RunConditions;
  /** Key set fetches by this child's verifier (MCPack variants), or null. */
  jwksFetches: number | null;
  /** 19-16 prep: the run's event-loop delay maximum, or null without a sample ({@link startLoopDelay}); reported, never judged. */
  eldMaxMs?: number | null;
}

/** The event-loop delay monitor's resolution (ms). */
export const LOOP_DELAY_RESOLUTION_MS = 10;

/**
 * Starts Node's event-loop delay monitor (`monitorEventLoopDelay`) for one
 * run; call the result once the run's loop is over to read its maximum, in
 * ms (19-16 prep, the independent review's item 4: reported, never judged).
 * The monitor ticks every 10 ms; a reading is the time between two ticks,
 * so an event loop that never stalls reads about 10 to 12 ms and a stall of
 * S ms reads about S + 10. The first tick only sets the reference, so the
 * monitor starts before the run's warm-up, which then covers it. The same
 * monitor runs in every run's process, B1′ and every variant alike.
 *
 * null: the monitor took no sample, because the run never returned to the
 * event loop. At L1 every call of B1′, G0′ and Gp′ completes within
 * microtasks, so no timer (and nothing else that needs the event loop) runs
 * until the loop is over. Runs that wait on I/O (G0′d, Gp′d: fsync) turn the
 * event loop, and those are the runs whose stalls the monitor exists to show.
 */
export function startLoopDelay(): () => number | null {
  const histogram = monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS });
  histogram.enable();
  return () => {
    histogram.disable();
    return histogram.count > 0 ? r3(histogram.max / 1e6) : null;
  };
}

/** The exit code a child uses for an era failure, so the parent aborts with EraError. */
export const ERA_EXIT_CODE = 3;

/**
 * 19-16 (CTO decision, Option B): the exit code of a durable child whose call
 * the gate refused for a durable wait past the timeout (D9 `slow`,
 * `journal.durable_timeout`), confirmed by the journal's own counter. The
 * orchestrator marks that run's cell "invalid: environment" and finishes the
 * session; it exits with this code when that is the only problem.
 */
export const ENVIRONMENT_EXIT_CODE = 4;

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
