/**
 * 19-16: the durable session's run order, and its two cells with copies,
 * both reported and never judged (D-19-45: single-copy limits are unchanged;
 * the cost with two busy copies is measured and documented).
 *
 * - **two-copy** (T-M9's WA, under the real write path): two copies of one
 *   G0′d deployment on one journal, each with half of N's closed-loop
 *   workers (16 + 16 at N=32; 1 + 1 at N=1), against the one-copy G0′d run
 *   of the same N and repetition. Reported: the pooled p99's added cost over
 *   one copy and over B1′ (the latter beside the one-copy N line, ADR-002 §3:
 *   the budget allows one other busy copy), and T-M9's confirmation under
 *   the wait strategy 19-01 chose (I-worker, D-19-45): the p99 lock wait
 *   (v1's quantity) and the p99 handoff delay (v2's) against ½ fsync_p99.
 * - **one-busy-one-idle** (T-M9's WB, MC-5's form): one copy with 32 busy
 *   workers and one call every 100 ms beside them, against two copies, one
 *   with the 32 workers and one with only the 100 ms caller. Reported: the
 *   idle copy's added p99, its lock wait and overtakes (WB's starvation
 *   rules: p99 overtakes ≤ 1, no call over 2,000 ms) and the busy holder's
 *   hold. In repetitions 0, 3, 6, 9 and 12 only, as the other context cells:
 *   each run lasts its 300 calls at 100 ms.
 *
 * Every copy is its own process: this file run as a child (never by hand),
 * driven over stdin like 19-01's copies. The first line is the copy's spec
 * (its run directory, the shared manifest and deployment keys, the token);
 * then `warm`, `measure` and `stop`, each answered on stdout (`warmed`,
 * `measured`, `done` with the result). A copy keeps calling after its own
 * measured calls until `stop`, so the load holds for the other copy's.
 * Copies are G0′d (`latency-variants.ts`) with the flush stamps of
 * `JournalIo.flushStamps` and nothing else changed: each flush's moments are
 * recorded on the system-wide monotonic clock (`process.hrtime`), so two
 * processes' flushes compare directly (the wall clock drifts on WSL2,
 * D-18-51).
 *
 * Lock wait = acquired − ready (ready: the flush's catch-up done, before the
 * fairness yield and the lock); hold = released − acquired (the catch-up
 * under the lock, the append and `fsync`); handoff delays and overtakes are
 * 19-01's registered definitions (`lock-handoff/run.ts`).
 *
 * @since v2.0 (Phase 19, plan 19-16)
 */

import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createOidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import { ENDPOINT, PROTOCOL, keysFromText, makeDurableNoPlan, percentile, r3, startRunClock } from './latency-variants.js';
import type { DeploymentKeysText, DurableHarness, DurableVariant, JournalSnapshot, RunClock } from './latency-variants.js';
import type { ManifestConfig } from '../../src/types.js';
import { selectClientTransport } from './client-transport.js';
import type { ClientTransportKind } from './client-transport.js';
import { hodgesLehmann, pairedSummary } from './stats.js';
import type { PairedSummary } from './stats.js';
import { LONGEST_CALL_MS, OVERTAKE_LINE, judgeHandoff, judgeWA } from './lock-handoff/rule.js';
import type { HandoffVerdict, WaVerdict } from './lock-handoff/rule.js';

// ─── Cells and run order ────────────────────────────────────────────────────

/** The repetitions that carry the one-busy-one-idle cell (as the default mode's context cells and T-M9's reported cells). */
export const BUSY_IDLE_REPS: readonly number[] = Object.freeze([0, 3, 6, 9, 12]);
/** The busy copy's closed-loop workers (WB). */
export const BUSY_WORKERS = 32;

/** The 100 ms caller (T-M9's registered WB counts, 19-TM9-lock-handoff.md §5). */
export interface OpenerSpec {
  readonly warm: number;
  readonly target: number;
  readonly intervalMs: number;
}
export const OPENER_FULL: OpenerSpec = Object.freeze({ warm: 20, target: 300, intervalMs: 100 });
export const OPENER_QUICK: OpenerSpec = Object.freeze({ warm: 3, target: 20, intervalMs: 100 });

export type SingleVariant = 'B1' | DurableVariant;
export interface SingleStep {
  readonly kind: 'single';
  readonly workload: 'W1' | 'Wg';
  readonly layer: 'L1';
  readonly variant: SingleVariant;
  readonly conc: number;
  readonly rep: number;
}
export interface TwoCopyStep {
  readonly kind: 'two-copy';
  readonly conc: number;
  readonly rep: number;
}
export interface BusyIdleStep {
  readonly kind: 'one-busy-one-idle';
  readonly form: 'one-copy' | 'two-copies';
  readonly rep: number;
}
/** 21C: one run of the checked cell, G0′h (latency-checked.ts). */
export interface CheckedStep {
  readonly kind: 'checked';
  readonly workload: 'W1';
  readonly layer: 'L1';
  readonly variant: 'G0h';
  readonly conc: number;
  readonly rep: number;
}
export type DurableStep = SingleStep | TwoCopyStep | BusyIdleStep | CheckedStep;

/**
 * Every run of a durable session, in order. Per repetition and N: B1′, G0′d,
 * Gp′d and the two-copy cell on even repetitions, the reverse on odd ones,
 * so each pair alternates its order. Then, in {@link BUSY_IDLE_REPS}, the
 * one-busy-one-idle cell: one copy, then two, on even repetitions, the
 * reverse on odd ones. Without `copies`, only B1′, G0′d and Gp′d.
 * In the repetitions of `checkedReps` (21C), the checked cell G0′h ends each
 * row (and so starts it on odd ones); the others keep their order.
 */
export function durableSessionPlan(opts: {
  readonly reps: number;
  readonly conc: readonly number[];
  readonly copies: boolean;
  readonly checkedReps?: readonly number[];
}): DurableStep[] {
  const plan: DurableStep[] = [];
  for (let rep = 0; rep < opts.reps; rep++) {
    const even = rep % 2 === 0;
    for (const conc of opts.conc) {
      const row: DurableStep[] = (['B1', 'G0d', 'Gpd'] as const).map((variant) => ({
        kind: 'single' as const,
        workload: variant === 'Gpd' ? ('Wg' as const) : ('W1' as const),
        layer: 'L1' as const,
        variant,
        conc,
        rep,
      }));
      if (opts.copies) row.push({ kind: 'two-copy', conc, rep });
      if (opts.checkedReps?.includes(rep)) row.push({ kind: 'checked', workload: 'W1', layer: 'L1', variant: 'G0h', conc, rep });
      plan.push(...(even ? row : row.reverse()));
    }
    if (opts.copies && BUSY_IDLE_REPS.includes(rep)) {
      const forms = (['one-copy', 'two-copies'] as const).map((form) => ({ kind: 'one-busy-one-idle' as const, form, rep }));
      plan.push(...(even ? forms : forms.reverse()));
    }
  }
  return plan;
}

// ─── One copy (the child) ───────────────────────────────────────────────────

/** What the orchestrator sends a copy as its first stdin line. Paths, keys and the token never reach the report. */
export interface CopySpec {
  readonly index: number;
  /** The run's directory, shared by its copies: the journal is its `journal` folder. */
  readonly dir: string;
  readonly manifest: ManifestConfig;
  readonly keys: DeploymentKeysText;
  readonly identity: { readonly issuerUrl: string; readonly token: string };
  readonly closedWorkers: number;
  readonly closedWarm: number;
  /** Measured closed-loop calls; null records the whole window and keeps only its summary (the busy copy). */
  readonly closedTarget: number | null;
  readonly opener: OpenerSpec | null;
  /** 19-16 prep: the benchmark's client transport (client-transport.ts); absent: `harness`. */
  readonly clientTransport?: ClientTransportKind;
}

/** Floor-index percentiles in ms. */
export interface MsSummary {
  readonly n: number;
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
}

export function summarizeMs(values: readonly number[]): MsSummary | null {
  if (values.length === 0) return null;
  let max = -Infinity;
  for (const v of values) if (v > max) max = v;
  return { n: values.length, p50: r3(percentile(values, 50)), p99: r3(percentile(values, 99)), max: r3(max) };
}

/** A copy's flushes that became ready after `measure` and before `stop`, as ns offsets from `base` (a `process.hrtime` reading). */
export interface CopyFlushes {
  readonly base: string;
  readonly ready: readonly number[];
  readonly acquired: readonly number[];
  readonly released: readonly number[];
}

/** What a copy answers `stop` with. */
export interface CopyResult {
  readonly index: number;
  /** The writer number its journal store opened with: two copies on one journal get two. */
  readonly writer: number | null;
  /** Every target met before `stop`. */
  readonly complete: boolean;
  readonly calls: { readonly warm: number; readonly total: number };
  /**
   * Calls the gate refused, counted and kept in the samples (what the caller
   * saw) rather than failing the run: a durable wait past
   * `journal.durableWaitTimeoutMs` (D-19-11) under contention is part of the
   * reported cost. The orchestrator aborts when they exceed the journal's own
   * `durableTimeouts` (any other refusal is an error).
   */
  readonly refused: number;
  /** Measured closed-loop calls (ms): the samples with a target, else null and the window's summary. */
  readonly closed: { readonly samples: readonly number[] | null; readonly summary: MsSummary | null };
  readonly open: { readonly samples: readonly number[] | null; readonly summary: MsSummary | null };
  readonly flushes: CopyFlushes;
  readonly drift: RunClock;
  readonly journal: JournalSnapshot;
}

/** How long `stop` waits for calls in flight before answering anyway. */
const STOP_SETTLE_MS = 25_000;

function emit(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

/**
 * {@link emit}, resolving once the line is handed to the OS. On a pipe a line
 * larger than the pipe's buffer (`done` at full size is about 420 KB) waits
 * partly in this process's write queue, and `process.exit()` drops what is
 * still queued: the orchestrator then sees the copy exit before "done". The
 * single-run children exit from their result's write callback for the same
 * reason.
 */
function emitFlushed(event: Record<string, unknown>): Promise<void> {
  return new Promise((resolve) => process.stdout.write(`${JSON.stringify(event)}\n`, () => resolve()));
}

function fatal(error: unknown): never {
  emit({ ev: 'error', message: error instanceof Error ? error.message : String(error) });
  process.exit(1);
}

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

/** One copy: builds G0′d on the shared journal, then runs the load the orchestrator commands. */
async function runCopyChild(): Promise<void> {
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const first = await lines.next();
  if (first.done === true) throw new Error('latency-copies: no spec on stdin');
  const spec = JSON.parse(first.value) as CopySpec;
  selectClientTransport(spec.clientTransport);

  // Flush stamps, on performance.now (ms); kept only between measure and stop.
  const stamps = { on: false, basePerf: 0, ready: [] as number[], acquired: [] as number[], released: [] as number[] };
  const flushStamps = (waitStart: number, acquired: number, released: number): void => {
    if (!stamps.on || waitStart < stamps.basePerf) return;
    stamps.ready.push(waitStart);
    stamps.acquired.push(acquired);
    stamps.released.push(released);
  };

  const verifier = await createOidcVerifier({
    issuers: [{ issuer: spec.identity.issuerUrl, audiences: [ENDPOINT] }],
    allowInsecureLocalhost: true,
    maxKeyAgeMs: 86_400_000,
  });
  await verifier.verifyAccessToken(spec.identity.token);
  const harness: DurableHarness = await makeDurableNoPlan(
    { issuerUrl: spec.identity.issuerUrl, verifier, token: spec.identity.token },
    { dir: spec.dir, manifest: spec.manifest, keys: keysFromText(spec.keys), flushStamps },
  );
  if (harness.protocol !== PROTOCOL) throw new Error(`latency-copies: negotiated ${harness.protocol}, not ${PROTOCOL} (F-7)`);

  let phase: 'idle' | 'warm' | 'measure' = 'idle';
  let running = false;
  let next = 0;
  let total = 0;
  let warmClosed = 0;
  let warmOpen = 0;
  let openStarted = 0;
  let refused = 0;
  const closed: number[] = [];
  const open: number[] = [];
  let warmedSent = false;
  let measuredSent = false;
  const inFlight = new Set<Promise<unknown>>();
  let baseNs = 0n;
  let clock: (() => RunClock) | undefined;

  const targetsMet = (): boolean =>
    (spec.closedTarget === null || closed.length >= spec.closedTarget) && (spec.opener === null || open.length >= spec.opener.target);
  const check = (): void => {
    if (!warmedSent && (spec.closedWorkers === 0 || warmClosed >= spec.closedWarm) && (spec.opener === null || warmOpen >= spec.opener.warm)) {
      warmedSent = true;
      emit({ ev: 'warmed' });
    }
    if (phase === 'measure' && !measuredSent && targetsMet()) {
      measuredSent = true;
      emit({ ev: 'measured' });
    }
  };
  const one = async (i: number): Promise<number> => {
    const t0 = performance.now();
    const result = await harness.call(i);
    if (result?.isError) refused++;
    return performance.now() - t0;
  };
  const track = (p: Promise<unknown>): void => {
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  };
  const worker = async (): Promise<void> => {
    while (running) {
      const measured = phase === 'measure';
      const ms = await one(next++);
      total++;
      if (!measured) warmClosed++;
      else if (spec.closedTarget === null || closed.length < spec.closedTarget) closed.push(ms);
      check();
    }
  };
  const startOpener = (o: OpenerSpec): void => {
    const t0 = performance.now();
    let k = 0;
    const tick = (): void => {
      if (!running) return;
      const slot = phase === 'measure' && openStarted < o.target ? openStarted++ : -1;
      track(
        one(next++).then((ms) => {
          total++;
          if (slot < 0) warmOpen++;
          else open.push(ms);
          check();
        }, fatal),
      );
      k++;
      setTimeout(tick, Math.max(0, t0 + k * o.intervalMs - performance.now()));
    };
    tick();
  };

  const commands: Record<string, () => Promise<void> | void> = {
    warm: () => {
      phase = 'warm';
      running = true;
      for (let w = 0; w < spec.closedWorkers; w++) track(worker().catch(fatal));
      if (spec.opener !== null) startOpener(spec.opener);
      check();
    },
    measure: () => {
      stamps.basePerf = performance.now();
      baseNs = process.hrtime.bigint();
      clock = startRunClock();
      stamps.on = true;
      phase = 'measure';
      check();
    },
    stop: async () => {
      const drift = clock?.() ?? { wallMs: 0, monoMs: 0, ppm: 0 };
      stamps.on = false;
      running = false;
      await within(Promise.allSettled([...inFlight]), STOP_SETTLE_MS);
      const ns = (xs: readonly number[]): number[] => xs.map((x) => Math.round((x - stamps.basePerf) * 1e6));
      const result: CopyResult = {
        index: spec.index,
        writer: harness.writer(),
        complete: measuredSent,
        calls: { warm: warmClosed + warmOpen, total },
        refused,
        closed: { samples: spec.closedTarget === null ? null : closed.map(r3), summary: summarizeMs(closed) },
        open: { samples: spec.opener === null ? null : open.map(r3), summary: summarizeMs(open) },
        flushes: { base: String(baseNs), ready: ns(stamps.ready), acquired: ns(stamps.acquired), released: ns(stamps.released) },
        drift,
        journal: harness.journalMetrics(),
      };
      // Exit once "done" is handed to the OS (not only queued) and the journal is closed.
      const sent = emitFlushed({ ev: 'done', result });
      await within(Promise.all([sent, harness.close()]), STOP_SETTLE_MS);
      process.exit(0);
    },
  };
  emit({ ev: 'ready', writer: harness.writer() });
  for (;;) {
    const line = await lines.next();
    if (line.done === true) fatal(new Error('latency-copies: stdin closed before stop'));
    const run = commands[line.value.trim()];
    if (run === undefined) fatal(new Error(`latency-copies: unknown command ${JSON.stringify(line.value)}`));
    await run();
  }
}

// ─── Orchestration (the parent's side) ──────────────────────────────────────

/** This file, run as a copy's child process. */
export const COPY_CHILD_PATH = fileURLToPath(import.meta.url);

/** One copy process seen from the orchestrator: events by name, in arrival order. */
class CopyProcess {
  readonly #child: ChildProcessByStdio<Writable, Readable, null>;
  readonly #events: Record<string, unknown>[] = [];
  #wake: (() => void) | undefined;
  #exit: string | undefined;

  constructor(child: ChildProcessByStdio<Writable, Readable, null>) {
    this.#child = child;
    child.stdout.setEncoding('utf8');
    createInterface({ input: child.stdout }).on('line', (line) => {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof event === 'object' && event !== null && typeof (event as { ev?: unknown }).ev === 'string') {
        this.#events.push(event as Record<string, unknown>);
        this.#wake?.();
      }
    });
    child.on('exit', (code, signal) => {
      this.#exit = `exited with ${signal ?? String(code)}`;
      this.#wake?.();
    });
    child.on('error', (error) => {
      this.#exit = `failed to start: ${error.message}`;
      this.#wake?.();
    });
  }

  send(line: string): void {
    this.#child.stdin.write(`${line}\n`);
  }

  /** Waits for the next event named `ev`; rejects on an `error` event, an exit first, or the timeout. */
  async next(ev: string, timeoutMs: number, label: string): Promise<Record<string, unknown>> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const error = this.#events.find((e) => e.ev === 'error');
      if (error !== undefined) throw new Error(`latency-copies: ${label}: ${String(error.message)}`);
      const index = this.#events.findIndex((e) => e.ev === ev);
      if (index >= 0) return this.#events.splice(index, 1)[0]!;
      if (this.#exit !== undefined) throw new Error(`latency-copies: ${label} ${this.#exit} before "${ev}"`);
      const left = deadline - performance.now();
      if (left <= 0) throw new Error(`latency-copies: ${label} did not send "${ev}" within ${timeoutMs} ms`);
      await new Promise<void>((done) => {
        const timer = setTimeout(done, left);
        this.#wake = () => {
          clearTimeout(timer);
          done();
        };
      });
      this.#wake = undefined;
    }
  }

  async exited(): Promise<void> {
    if (this.#exit !== undefined) return;
    await new Promise<void>((done) => this.#child.once('exit', () => done()));
  }

  kill(): void {
    if (this.#exit === undefined) this.#child.kill('SIGKILL');
  }
}

export interface CopiesRunOptions {
  /** The orchestrator's Node flags (the tsx loader) and the minimal child environment. */
  readonly execArgv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly specs: readonly CopySpec[];
  /** Per phase: start, warm-up, measured calls, stop. */
  readonly phaseTimeoutMs: number;
  readonly label: string;
}

/**
 * Starts the copies of one run at once, warms them up together, starts
 * their measurement together, waits until every copy has its measured calls,
 * stops them together and returns their results. Any error, early exit or
 * phase timeout kills every copy and throws: the session aborts.
 */
export async function runCopies(opts: CopiesRunOptions): Promise<CopyResult[]> {
  const copies = opts.specs.map((spec) => {
    const child = spawn(process.execPath, [...opts.execArgv, COPY_CHILD_PATH], { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'inherit'] });
    const proc = new CopyProcess(child);
    proc.send(JSON.stringify(spec));
    return proc;
  });
  const all = async (ev: string): Promise<Record<string, unknown>[]> =>
    Promise.all(copies.map((c, i) => c.next(ev, opts.phaseTimeoutMs, `${opts.label} copy ${i}`)));
  try {
    await all('ready');
    for (const c of copies) c.send('warm');
    await all('warmed');
    for (const c of copies) c.send('measure');
    await all('measured');
    for (const c of copies) c.send('stop');
    const done = await all('done');
    await Promise.all(copies.map((c) => c.exited()));
    return done.map((event) => event.result as CopyResult);
  } catch (error: unknown) {
    for (const c of copies) c.kill();
    throw error;
  }
}

/**
 * The copies whose refused calls the journal's durable-wait timeouts don't
 * explain (D-19-11): an empty list when every refusal is a timeout, the
 * reported cost under contention. Anything else is an error that aborts the
 * session.
 */
export function unexplainedRefusals(results: readonly CopyResult[]): string[] {
  return results
    .filter((r) => r.refused > (r.journal?.durableTimeouts ?? 0))
    .map((r) => `copy ${r.index}: ${r.refused} calls refused, ${r.journal?.durableTimeouts ?? 0} durable-wait timeouts`);
}

// ─── Analysis ───────────────────────────────────────────────────────────────

/** One flush on the run's common clock (ns), as `lock-handoff/run.ts`'s `Flush`. */
interface CommonFlush {
  readonly proc: number;
  readonly ready: number;
  readonly acquired: number;
  readonly releasing: number;
  readonly released: number;
  readonly attempts: number;
}

/** Every copy's flushes on one clock: offsets from the earliest base (the bases are `process.hrtime` readings, system-wide). */
export function commonCopyFlushes(results: readonly CopyResult[]): CommonFlush[] {
  if (results.length === 0) return [];
  const bases = results.map((r) => BigInt(r.flushes.base));
  const min = bases.reduce((a, b) => (b < a ? b : a));
  const out: CommonFlush[] = [];
  results.forEach((r, k) => {
    const shift = Number(bases[k]! - min);
    const f = r.flushes;
    for (let i = 0; i < f.ready.length; i++) {
      const released = f.released[i]! + shift;
      // The product stamps one release moment; `attempts` is unknown and unused by the v2 handoff and overtakes.
      out.push({ proc: r.index, ready: f.ready[i]! + shift, acquired: f.acquired[i]! + shift, releasing: released, released, attempts: 0 });
    }
  });
  return out;
}

export interface CopiesAnalysis {
  readonly copies: number;
  /** Writer numbers: distinct when the copies share one journal. */
  readonly writers: readonly (number | null)[];
  readonly complete: boolean;
  readonly flushes: number;
  /** Pooled measured closed-loop calls (two-copy). */
  readonly e2e: MsSummary | null;
  /** The 100 ms caller's calls (one-busy-one-idle). */
  readonly open: MsSummary | null;
  /** The busy workers' calls in the window (one-busy-one-idle). */
  readonly busy: MsSummary | null;
  /** Lock wait (ms): every flush (two-copy), or the idle copy's (one-busy-one-idle). */
  readonly lockWait: MsSummary | null;
  /** Hold (ms): every flush (two-copy), or the busy copy's (one-busy-one-idle). */
  readonly hold: MsSummary | null;
  /** v2 handoff delays (ms) of the same flushes as `lockWait`. */
  readonly handoff: MsSummary | null;
  /** Overtakes of the same flushes as `lockWait`: p99 (floor index, as T-M9 §8) and max. */
  readonly overtakes: { readonly p99: number; readonly max: number } | null;
  readonly longestOpenMs: number | null;
  readonly crossCopyConflicts: number;
  /** Calls the gate refused (durable-wait timeouts, D-19-11), and the journals' `durableTimeouts`. */
  readonly refused: number;
  readonly durableTimeouts: number;
  readonly driftPpm: readonly number[];
}

/**
 * One run's numbers. `idle` names the copy whose flushes the lock wait,
 * handoff and overtakes are taken from (the 100 ms caller's), and its
 * holder is every other copy; without it, every flush counts for both.
 */
export async function analyseCopies(results: readonly CopyResult[], idle?: number): Promise<CopiesAnalysis> {
  const { handoffDelays, overtakeCounts } = await import('./lock-handoff/run.js');
  const flushes = commonCopyFlushes(results);
  const mine = (f: CommonFlush): boolean => idle === undefined || f.proc === idle;
  const holder = (f: CommonFlush): boolean => idle === undefined || f.proc !== idle;
  const counts = overtakeCounts(flushes);
  const waited = flushes.map((f, i) => ({ f, overtakes: counts[i]! })).filter(({ f }) => mine(f));
  const handoffs = handoffDelays(flushes)
    .filter(({ index }) => mine(flushes[index]!))
    .map(({ ns }) => ns / 1e6);
  const overtakeValues = waited.map((w) => w.overtakes);
  const closed = results.flatMap((r) => r.closed.samples ?? []);
  const opens = results.flatMap((r) => r.open.samples ?? []);
  const busy = results.find((r) => r.closed.samples === null && r.closed.summary !== null);
  return {
    copies: results.length,
    writers: results.map((r) => r.writer),
    complete: results.every((r) => r.complete),
    flushes: flushes.length,
    e2e: summarizeMs(closed),
    open: summarizeMs(opens),
    busy: busy?.closed.summary ?? null,
    lockWait: summarizeMs(waited.map(({ f }) => (f.acquired - f.ready) / 1e6)),
    hold: summarizeMs(flushes.filter(holder).map((f) => (f.released - f.acquired) / 1e6)),
    handoff: summarizeMs(handoffs),
    overtakes: overtakeValues.length === 0 ? null : { p99: percentile(overtakeValues, 99), max: overtakeValues.reduce((m, x) => (x > m ? x : m), 0) },
    longestOpenMs: opens.length === 0 ? null : r3(opens.reduce((m, x) => (x > m ? x : m), 0)),
    crossCopyConflicts: results.reduce((s, r) => s + (r.journal?.conflicts.crossCopy ?? 0), 0),
    refused: results.reduce((s, r) => s + r.refused, 0),
    durableTimeouts: results.reduce((s, r) => s + (r.journal?.durableTimeouts ?? 0), 0),
    driftPpm: results.map((r) => r.drift.ppm),
  };
}

// ─── The cells over a session ───────────────────────────────────────────────

export interface TwoCopyRun {
  readonly rep: number;
  readonly conc: number;
  readonly analysis: CopiesAnalysis;
}

export interface TwoCopyCell {
  readonly conc: number;
  readonly reps: number;
  /** Per repetition: the pooled p99 of the two copies, and the one-copy G0′d (null when that cell is invalid) and B1′ p99s. */
  readonly pairs: readonly { readonly rep: number; readonly twoCopyP99: number; readonly oneCopyP99: number | null; readonly b1P99: number }[];
  /** Two copies − one copy (G0′d), HL and exact 95% CI: the cost of the second busy copy; null when G0′d's cell is invalid: environment. */
  readonly vsOneCopy: PairedSummary | null;
  /** Two copies − B1′ against the one-copy line (G0′d's durable limit at this N): reported, never a gate. */
  readonly vsB1: PairedSummary;
  readonly oneCopyLineMs: number;
  /** Within the one-copy line by the board's rule (reported); null when the CI is unbounded. */
  readonly withinOneCopyLine: boolean | null;
  /** T-M9's confirmation (reported): p99 lock wait (v1) and p99 handoff (v2) against ½ fsync_p99. */
  readonly lockWait: WaVerdict;
  readonly handoff: HandoffVerdict;
  /** The holders' hold (ms): medians of the runs' p50 and p99. */
  readonly holdP50Ms: number | null;
  readonly holdP99Ms: number | null;
  readonly crossCopyConflicts: number;
  /** Calls refused over the session (durable-wait timeouts), all runs. */
  readonly refusedCalls: number;
}

const medianOf = (xs: readonly number[]): number | null => {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return r3(sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
};

/**
 * The two-copy cell at one N over the session (reported, D-19-45). `oneCopy`
 * and `b1` give that N's G0′d and B1′ p99s by repetition.
 */
export function twoCopyCell(opts: {
  readonly conc: number;
  readonly runs: readonly TwoCopyRun[];
  /** G0′d's p99s by repetition, or null when its cell is invalid: environment (19-16, Option B). */
  readonly oneCopy: readonly number[] | null;
  readonly b1: readonly number[];
  readonly fsyncP99Ms: number;
  readonly oneCopyLineMs: number;
  readonly reps: number;
}): TwoCopyCell {
  const runs = [...opts.runs].filter((r) => r.conc === opts.conc).sort((a, b) => a.rep - b.rep);
  if ((opts.oneCopy !== null && runs.length !== opts.oneCopy.length) || runs.length !== opts.b1.length || runs.some((r, i) => r.rep !== i)) {
    throw new Error(`latency-copies: the two-copy cell at N=${opts.conc} is not paired by repetition with G0′d and B1′`);
  }
  const p99 = (r: TwoCopyRun): number => {
    if (r.analysis.e2e === null) throw new Error(`latency-copies: the two-copy run at N=${opts.conc} rep ${r.rep} measured no calls`);
    return r.analysis.e2e.p99;
  };
  const twoCopy = runs.map(p99);
  const vsB1 = pairedSummary(opts.b1, twoCopy, opts.oneCopyLineMs, 0.05);
  const complete = { complete: runs.every((r) => r.analysis.complete), reps: opts.reps };
  return {
    conc: opts.conc,
    reps: runs.length,
    pairs: runs.map((r, i) => ({ rep: r.rep, twoCopyP99: twoCopy[i]!, oneCopyP99: opts.oneCopy === null ? null : opts.oneCopy[i]!, b1P99: opts.b1[i]! })),
    vsOneCopy: opts.oneCopy === null ? null : pairedSummary(opts.oneCopy, twoCopy, Number.POSITIVE_INFINITY, 0.05),
    vsB1,
    oneCopyLineMs: opts.oneCopyLineMs,
    withinOneCopyLine: vsB1.ci.bounded ? vsB1.pass : null,
    lockWait: judgeWA(runs.map((r) => r.analysis.lockWait?.p99 ?? 0), opts.fsyncP99Ms, complete),
    handoff: judgeHandoff(runs.map((r) => r.analysis.handoff?.p99 ?? 0), opts.fsyncP99Ms, complete),
    holdP50Ms: medianOf(runs.flatMap((r) => (r.analysis.hold === null ? [] : [r.analysis.hold.p50]))),
    holdP99Ms: medianOf(runs.flatMap((r) => (r.analysis.hold === null ? [] : [r.analysis.hold.p99]))),
    crossCopyConflicts: runs.reduce((s, r) => s + r.analysis.crossCopyConflicts, 0),
    refusedCalls: runs.reduce((s, r) => s + r.analysis.refused, 0),
  };
}

export interface BusyIdleRun {
  readonly rep: number;
  readonly form: 'one-copy' | 'two-copies';
  readonly analysis: CopiesAnalysis;
}

export interface BusyIdleCell {
  /** Per repetition: the 100 ms caller's p99 beside the busy workers in one copy, and in its own idle copy. */
  readonly pairs: readonly {
    readonly rep: number;
    readonly oneCopyP99: number;
    readonly idleCopyP99: number;
    readonly addedMs: number;
    readonly idleLockWaitP50Ms: number | null;
    readonly idleLockWaitP99Ms: number | null;
    readonly overtakesP99: number | null;
    readonly overtakesMax: number | null;
    readonly longestIdleCallMs: number | null;
    readonly holderHoldP50Ms: number | null;
    readonly holderHoldP99Ms: number | null;
    /** Calls refused in the two-copies run (durable-wait timeouts). */
    readonly refused: number;
  }[];
  /** The idle copy's added p99, Hodges–Lehmann over the repetitions (no CI at 5 repetitions). */
  readonly addedHodgesLehmannMs: number | null;
  /** WB's starvation rules (19-TM9 §9; MC-5), reported: p99 overtakes ≤ 1 and no idle call over 2,000 ms, in every run. */
  readonly starved: boolean;
}

/** The one-busy-one-idle cell over the session (reported, D-19-45). */
export function busyIdleCell(runs: readonly BusyIdleRun[]): BusyIdleCell {
  const reps = [...new Set(runs.map((r) => r.rep))].sort((a, b) => a - b);
  const pairs = reps.map((rep) => {
    const one = runs.find((r) => r.rep === rep && r.form === 'one-copy')?.analysis;
    const two = runs.find((r) => r.rep === rep && r.form === 'two-copies')?.analysis;
    if (one?.open == null || two?.open == null) throw new Error(`latency-copies: the one-busy-one-idle cell is not paired at rep ${rep}`);
    return {
      rep,
      oneCopyP99: one.open.p99,
      idleCopyP99: two.open.p99,
      addedMs: r3(two.open.p99 - one.open.p99),
      idleLockWaitP50Ms: two.lockWait?.p50 ?? null,
      idleLockWaitP99Ms: two.lockWait?.p99 ?? null,
      overtakesP99: two.overtakes?.p99 ?? null,
      overtakesMax: two.overtakes?.max ?? null,
      longestIdleCallMs: two.longestOpenMs,
      holderHoldP50Ms: two.hold?.p50 ?? null,
      holderHoldP99Ms: two.hold?.p99 ?? null,
      refused: two.refused,
    };
  });
  return {
    pairs,
    addedHodgesLehmannMs: pairs.length === 0 ? null : r3(hodgesLehmann(pairs.map((p) => p.addedMs))),
    starved: pairs.some((p) => (p.overtakesP99 ?? 0) > OVERTAKE_LINE || (p.longestIdleCallMs ?? 0) > LONGEST_CALL_MS),
  };
}

// ─── The session directory (LD-2) ───────────────────────────────────────────

/**
 * Refuses a session directory on tmpfs, ramfs, 9p, overlayfs or a network or
 * FUSE filesystem (19-01's `statfs` list, `lock-handoff/run.ts`; Linux only,
 * as there), before any run: such a directory never gives a verdict (LD-2).
 * Returns the filesystem's type and name for the report.
 */
export async function checkDurableDirectory(
  dir: string,
  opts: { readonly platform?: NodeJS.Platform; readonly statfs?: (path: string) => { readonly type: number } } = {},
): Promise<{ readonly type: string; readonly name: string }> {
  const { checkSessionDirectory } = await import('./lock-handoff/run.js');
  try {
    return checkSessionDirectory(dir, opts);
  } catch (error: unknown) {
    const why = (error instanceof Error ? error.message : String(error)).replace(/^lock-handoff: refused: /, '');
    throw new Error(`latency-v2 --durable: refused (LD-2): ${why}`);
  }
}

// ─── Child entry ────────────────────────────────────────────────────────────

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runCopyChild().catch(fatal);
