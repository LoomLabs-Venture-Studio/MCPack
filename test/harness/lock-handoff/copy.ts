/**
 * T-M9 (plan 19-01): one process of a run. It is either one copy of the
 * deployment or, for variant II, the gate (19-TM9-lock-handoff.md §3–§6).
 *
 * The orchestrator (run.ts) starts it, sends the spec as the first stdin
 * line, then drives it with commands, one per line:
 * - `warm`: start the load. The copy answers `warmed` once its warm-up calls
 *   are done.
 * - `measure`: start recording. It answers `measured` once its measured calls
 *   are done. It keeps calling, unmeasured, until `stop`, so the load holds
 *   for every other copy's measured calls.
 * - `stop`: stop calling, let in-flight calls finish, write the result file
 *   and answer `done`.
 * Events go to stdout, one JSON object per line; nothing else is printed
 * there.
 *
 * A copy:
 * - opens the shared journal and its write lock (the variant's strategy, or
 *   none for B);
 * - makes W1 calls through the shared writer: at L1 through an SDK 2.x client
 *   and server over the in-memory transport, at the commit-loop layer
 *   directly;
 * - in variant II, sends them instead to the gate over the Unix socket.
 *
 * Load: `closedWorkers` closed-loop workers, plus, for WB, an open-loop
 * caller that starts a call every 100 ms on a fixed schedule.
 *
 * Every flush that becomes ready after `measure` is logged with its four
 * monotonic times (writer.ts FlushStat). Lock wait is acquired − ready: it is
 * measured from flush-ready, never from a call's start (TM9-3).
 *
 * @since v2.0 (Phase 19, plan 19-01)
 */

import { openSync, constants as fsc, writeFileSync } from 'node:fs';
import { cpuUsage, hrtime } from 'node:process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { BENCH_TOOL, NOOP_TEXT, w1Args } from '../corpus.js';
import { CallSite, JournalWriter } from './writer.js';
import type { FlushStat, W1Args, WdMode } from './writer.js';
import { createStrategy, lifetimeLock, noLock } from './strategies.js';
import type { LockStrategy, StrategyId } from './strategies.js';
import { RelayClient, SocketTransport, connectSocket, listenGate, serveCommitLoop } from './relay.js';

export type Variant = 'B' | StrategyId | 'II';
export type Layer = 'L1' | 'loop';
export type Workload = 'WU1' | 'WU2' | 'WA' | 'WB' | 'WC' | 'WD' | 'WD-d';

/** WB's open-loop caller. */
export interface OpenerSpec {
  readonly warm: number;
  readonly target: number;
  readonly intervalMs: number;
}

/** What the orchestrator sends a child. Paths are absolute and never reach the report. */
export interface ProcessSpec {
  readonly role: 'copy' | 'gate';
  /** The copy's index in the run (0-based); -1 for the gate. */
  readonly index: number;
  readonly variant: Variant;
  readonly layer: Layer;
  readonly workload: Workload;
  readonly closedWorkers: number;
  readonly closedWarm: number;
  /** Measured closed-loop calls; null records every call in the window and sets no target (WB's copy A). */
  readonly closedTarget: number | null;
  readonly opener: OpenerSpec | null;
  readonly wd: WdMode | null;
  /** I-spin's spin budget, the session's fsync_p50 in ns, as a decimal string. */
  readonly spinNs: string;
  readonly writerNumber: number;
  readonly paths: {
    readonly journal: string;
    readonly lock: string;
    readonly bell: string;
    readonly socket: string;
    readonly result: string;
  };
}

/** Floor-index percentiles of one sample set, in µs (as in latency-variants.ts). */
export interface Summary {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly p999: number;
  readonly max: number;
  readonly mean: number;
}

/** Flush times as ns offsets from `base` (a decimal monotonic-clock reading). */
export interface FlushLog {
  readonly base: string;
  readonly ready: number[];
  readonly acquired: number[];
  readonly releasing: number[];
  readonly released: number[];
  readonly attempts: number[];
  readonly records: number[];
  readonly bytes: number[];
  readonly caughtUp: number[];
  readonly refused: number[];
}

/** What a child writes to its result file at `stop`. */
export interface ProcessResult {
  readonly role: 'copy' | 'gate';
  readonly index: number;
  /** Every target met before `stop`. */
  readonly complete: boolean;
  readonly calls: { readonly warm: number; readonly total: number };
  /** Closed-loop calls: the measured samples (µs) when there is a target, else only the window's summary. */
  readonly closed: { readonly samples: number[] | null; readonly summary: Summary | null };
  readonly open: { readonly samples: number[] | null; readonly summary: Summary | null };
  readonly flushes: FlushLog;
  /** WD: compare-and-set conflicts and reruns. */
  readonly conflicts: number;
  readonly reruns: number;
  readonly cpu: { readonly userMs: number; readonly systemMs: number; readonly wallMs: number };
  /** Wall clock against the monotonic clock over the measured window. */
  readonly drift: { readonly wallMs: number; readonly monoMs: number; readonly ppm: number };
  readonly busyTimeoutMs: number | null;
}

/** A per-call request timeout far beyond the 300 s run deadline, so the SDK never times a call out. */
const CALL_TIMEOUT_MS = 900_000;

/** How long `stop` waits for in-flight calls, then for the writer to drain (the orchestrator kills at 60 s). */
const STOP_SETTLE_MS = 25_000;

/** Whether `p` settles within `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((done) => {
    timer = setTimeout(() => done(false), ms);
  });
  try {
    return await Promise.race([p.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const r3 = (x: number): number => Math.round(x * 1000) / 1000;

/** Floor-index percentile of sorted data (latency-variants.ts `percentile`). */
function at(sorted: Float64Array, q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

export function summarize(samples: ArrayLike<number>): Summary | null {
  if (samples.length === 0) return null;
  const sorted = Float64Array.from(samples).sort();
  let sum = 0;
  for (const x of sorted) sum += x;
  return {
    n: sorted.length,
    p50: r3(at(sorted, 0.5)),
    p95: r3(at(sorted, 0.95)),
    p99: r3(at(sorted, 0.99)),
    p999: r3(at(sorted, 0.999)),
    max: r3(sorted[sorted.length - 1]!),
    mean: r3(sum / sorted.length),
  };
}

/** A growable array of doubles, for windows of hundreds of thousands of calls. */
class Samples {
  private data = new Float64Array(4096);
  length = 0;

  push(x: number): void {
    if (this.length === this.data.length) {
      const bigger = new Float64Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    this.data[this.length++] = x;
  }

  view(): Float64Array {
    return this.data.subarray(0, this.length);
  }
}

class FlushRecorder {
  private base: bigint | null = null;
  readonly log: Omit<FlushLog, 'base'> = {
    ready: [],
    acquired: [],
    releasing: [],
    released: [],
    attempts: [],
    records: [],
    bytes: [],
    caughtUp: [],
    refused: [],
  };

  start(base: bigint): void {
    this.base = base;
  }

  record(s: FlushStat, stopped: boolean): void {
    const base = this.base;
    if (base === null || stopped || s.ready < base) return;
    const l = this.log;
    l.ready.push(Number(s.ready - base));
    l.acquired.push(Number(s.acquired - base));
    l.releasing.push(Number(s.releasing - base));
    l.released.push(Number(s.released - base));
    l.attempts.push(s.attempts);
    l.records.push(s.records);
    l.bytes.push(s.bytes);
    l.caughtUp.push(s.caughtUpBytes);
    l.refused.push(s.refused);
  }

  result(): FlushLog {
    return { base: String(this.base ?? 0n), ...this.log };
  }
}

function emit(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function fatal(err: unknown): never {
  emit({ ev: 'error', message: err instanceof Error ? err.message : String(err) });
  process.exit(1);
}

function openJournal(path: string): number {
  return openSync(path, fsc.O_RDWR | fsc.O_CREAT, 0o600);
}

/** W1's SDK server: `tools/call` runs the call site, then returns the no-op text. */
function w1Server(site: CallSite): Server {
  const server = new Server({ name: 'tm9', version: '0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: [BENCH_TOOL] }));
  server.setRequestHandler('tools/call', async (request) => {
    await site.call(request.params.arguments as unknown as W1Args);
    return { content: [{ type: 'text' as const, text: NOOP_TEXT }] };
  });
  return server;
}

async function connectClient(transport: SocketTransport | InMemoryTransport): Promise<(args: W1Args) => Promise<void>> {
  const client = new Client({ name: 'tm9', version: '0' });
  await client.connect(transport);
  return async (args) => {
    const result = await client.callTool({ name: BENCH_TOOL.name, arguments: { ...args } }, { timeout: CALL_TIMEOUT_MS });
    if (result.isError) throw new Error(`tools/call failed: ${JSON.stringify(result.content)}`);
  };
}

interface Running {
  warm(): void;
  measure(): void;
  stop(): Promise<ProcessResult>;
}

/** Builds the writer, its lock and the call site, on the shared journal. */
async function localWriter(spec: ProcessSpec, lock: LockStrategy, recorder: FlushRecorder, isStopped: () => boolean) {
  const writer = new JournalWriter({
    fd: openJournal(spec.paths.journal),
    lock,
    writerNumber: spec.writerNumber,
    trackKeys: spec.wd !== null,
    onFlush: (s) => recorder.record(s, isStopped()),
    onError: fatal,
  });
  const site = new CallSite(writer, spec.wd, fatal);
  return { writer, site };
}

async function lockFor(spec: ProcessSpec): Promise<LockStrategy> {
  if (spec.variant === 'B') return noLock();
  if (spec.variant === 'II') throw new Error('a relay has no lock of its own');
  return createStrategy(spec.variant, { lockPath: spec.paths.lock, bellPath: spec.paths.bell, spinNs: BigInt(spec.spinNs) });
}

/** Variant II's gate: the lifetime lock, the one writer, and the socket. */
async function startGate(spec: ProcessSpec): Promise<Running> {
  const recorder = new FlushRecorder();
  let stopped = false;
  const lock = await lifetimeLock(spec.paths.lock);
  const { writer, site } = await localWriter(spec, lock, recorder, () => stopped);
  const sockets = new Set<import('node:net').Socket>();
  const server = await listenGate(spec.paths.socket, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    if (spec.layer === 'loop') serveCommitLoop(socket, (args) => site.call(args));
    else w1Server(site).connect(new SocketTransport(socket)).catch(fatal);
  });
  let cpu0 = cpuUsage();
  let wall0 = Date.now();
  let mono0 = hrtime.bigint();
  return {
    warm: () => undefined,
    measure: () => {
      cpu0 = cpuUsage();
      wall0 = Date.now();
      mono0 = hrtime.bigint();
      recorder.start(mono0);
    },
    stop: async () => {
      stopped = true;
      const cpu = cpuUsage(cpu0);
      const wallMs = Date.now() - wall0;
      const monoMs = Number(hrtime.bigint() - mono0) / 1e6;
      server.close();
      for (const s of sockets) s.destroy();
      await writer.drain();
      const busyTimeoutMs = lock.busyTimeoutMs();
      await lock.close();
      return {
        role: 'gate',
        index: -1,
        complete: true,
        calls: { warm: 0, total: 0 },
        closed: { samples: null, summary: null },
        open: { samples: null, summary: null },
        flushes: recorder.result(),
        conflicts: site.conflicts,
        reruns: 0,
        cpu: { userMs: r3(cpu.user / 1000), systemMs: r3(cpu.system / 1000), wallMs },
        drift: { wallMs, monoMs: r3(monoMs), ppm: wallMs > 0 ? r3(((monoMs - wallMs) / wallMs) * 1e6) : 0 },
        busyTimeoutMs,
      };
    },
  };
}

/** One copy: its writer (or its relay), the load, and the measurements. */
async function startCopy(spec: ProcessSpec): Promise<Running> {
  const recorder = new FlushRecorder();
  let stopped = false;
  let lock: LockStrategy | null = null;
  let site: CallSite | null = null;
  let writer: JournalWriter | null = null;
  let invoke: (args: W1Args) => Promise<void>;
  let relay: RelayClient | null = null;

  if (spec.variant === 'II') {
    const socket = await connectSocket(spec.paths.socket);
    if (spec.layer === 'loop') {
      relay = new RelayClient(socket);
      const r = relay;
      invoke = (args) => r.call(args);
    } else {
      invoke = await connectClient(new SocketTransport(socket));
    }
  } else {
    lock = await lockFor(spec);
    ({ writer, site } = await localWriter(spec, lock, recorder, () => stopped));
    const s = site;
    if (spec.layer === 'loop') {
      invoke = async (args) => {
        await s.call(args);
      };
    } else {
      const server = w1Server(s);
      const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
      await server.connect(serverEnd);
      invoke = await connectClient(clientEnd);
    }
  }

  // ── The load ──
  let phase: 'idle' | 'warm' | 'measure' = 'idle';
  let running = false;
  let nextCall = 1;
  let total = 0;
  let warmClosed = 0;
  let warmOpen = 0;
  const closed = new Samples();
  let openStarted = 0;
  const open = new Samples();
  let warmedSent = false;
  let measuredSent = false;
  let complete = false;
  const inFlight = new Set<Promise<void>>();
  let reruns = 0;
  let cpu0 = cpuUsage();
  let wall0 = 0;
  let mono0 = 0n;

  const targetsMet = (): boolean =>
    (spec.closedTarget === null || closed.length >= spec.closedTarget) && (spec.opener === null || open.length >= spec.opener.target);

  const check = (): void => {
    if (!warmedSent && (spec.closedWorkers === 0 || warmClosed >= spec.closedWarm) && (spec.opener === null || warmOpen >= spec.opener.warm)) {
      warmedSent = true;
      emit({ ev: 'warmed' });
    }
    if (phase === 'measure' && !measuredSent && targetsMet()) {
      measuredSent = true;
      complete = true;
      emit({ ev: 'measured' });
    }
  };

  const one = (i: number): Promise<number> => {
    const args = w1Args(i);
    const t0 = hrtime.bigint();
    const p = invoke(args).then(() => Number(hrtime.bigint() - t0) / 1000);
    return p;
  };

  const track = (p: Promise<void>): void => {
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  };

  const worker = async (): Promise<void> => {
    while (running) {
      const measured = phase === 'measure';
      const us = await one(nextCall++);
      total++;
      if (!measured) warmClosed++;
      else if (spec.closedTarget === null || closed.length < spec.closedTarget) closed.push(r3(us));
      check();
    }
  };

  const startOpener = (o: OpenerSpec): void => {
    const t0 = performance.now();
    let k = 0;
    const tick = (): void => {
      if (!running) return;
      const slot = phase === 'measure' && openStarted < o.target ? openStarted++ : -1;
      const p = one(nextCall++).then((us) => {
        total++;
        if (slot < 0) warmOpen++;
        else open.push(r3(us));
        check();
      });
      track(p.catch(fatal));
      k++;
      setTimeout(tick, Math.max(0, t0 + k * o.intervalMs - performance.now()));
    };
    tick();
  };

  return {
    warm: () => {
      phase = 'warm';
      running = true;
      for (let w = 0; w < spec.closedWorkers; w++) track(worker().catch(fatal));
      if (spec.opener) startOpener(spec.opener);
      check();
    },
    measure: () => {
      cpu0 = cpuUsage();
      wall0 = Date.now();
      mono0 = hrtime.bigint();
      recorder.start(mono0);
      phase = 'measure';
      check();
    },
    stop: async () => {
      const cpu = cpuUsage(cpu0);
      const wallMs = Date.now() - wall0;
      const monoMs = Number(hrtime.bigint() - mono0) / 1e6;
      running = false;
      stopped = true;
      // A starving copy may still wait for the lock: give in-flight calls and
      // the drain a bounded time. If they don't settle, leave the lock to the
      // process's exit (the kernel releases it) rather than committing under
      // a writer that is mid-flush.
      const settled = await within(Promise.allSettled([...inFlight]), STOP_SETTLE_MS);
      const drained = settled && writer ? await within(writer.drain(), STOP_SETTLE_MS) : settled;
      relay?.close();
      const busyTimeoutMs = lock ? lock.busyTimeoutMs() : null;
      if (lock && drained) await lock.close();
      if (site) reruns = site.conflicts;
      const withTarget = spec.closedTarget !== null;
      return {
        role: 'copy',
        index: spec.index,
        complete,
        calls: { warm: warmClosed + warmOpen, total },
        closed: {
          samples: withTarget ? Array.from(closed.view()) : null,
          summary: summarize(closed.view()),
        },
        open: { samples: spec.opener ? Array.from(open.view()) : null, summary: summarize(open.view()) },
        flushes: recorder.result(),
        conflicts: site?.conflicts ?? 0,
        reruns,
        cpu: { userMs: r3(cpu.user / 1000), systemMs: r3(cpu.system / 1000), wallMs },
        drift: { wallMs, monoMs: r3(monoMs), ppm: wallMs > 0 ? r3(((monoMs - wallMs) / wallMs) * 1e6) : 0 },
        busyTimeoutMs,
      };
    },
  };
}

async function main(): Promise<void> {
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  const first = await lines.next();
  if (first.done) fatal(new Error('no spec on stdin'));
  const spec = JSON.parse(first.value as string) as ProcessSpec;
  const proc = spec.role === 'gate' ? await startGate(spec) : await startCopy(spec);
  emit({ ev: 'ready' });
  for await (const line of lines) {
    const cmd = (JSON.parse(line) as { cmd: string }).cmd;
    if (cmd === 'warm') proc.warm();
    else if (cmd === 'measure') proc.measure();
    else if (cmd === 'stop') {
      const result = await proc.stop();
      writeFileSync(spec.paths.result, JSON.stringify(result));
      emit({ ev: 'done' });
      break;
    }
  }
  process.exit(0);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) main().catch(fatal);
