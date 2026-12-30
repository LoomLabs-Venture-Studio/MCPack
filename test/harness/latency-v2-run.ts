/**
 * One measured latency run in its own process, spawned by `latency-v2.ts`
 * (never run by hand). It reads one `RunSpec` as JSON on stdin, builds
 * exactly that one variant, runs the closed loop (warm-up, then measured
 * calls), asserts the era, prints one `ChildResult` JSON line on stdout and
 * exits. No other variant is ever built in this process.
 *
 * MCPack variants get the parent's issuer URL and a token the parent minted;
 * the child makes its own OIDC verifier against that issuer and warms its
 * key set once before the run, so no key set fetch falls inside the loop.
 *
 * 19-16 (durable mode): a spec with `durable` builds G0′d or Gp′d over a
 * journal in the run's own directory. The result adds the run's clock drift
 * and `metrics().journal`, both read outside the measured loop. With
 * `durable.statProbe` (the miss catch-up probe, reported and never paired),
 * the journal's synchronous `stat` calls during the measured calls are
 * counted and timed by caller; that run's latency is not used. A spec with
 * `clock: true` (durable mode's B1′) adds the drift only. Without either, the
 * child does exactly what it did before.
 *
 * Exit codes: 0 done, 1 any failure, ERA_EXIT_CODE an era failure.
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { JOURNAL_FILE } from '../../src/journal/file-store.js';
import { createOidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import {
  ENDPOINT,
  ENVIRONMENT_EXIT_CODE,
  ERA_EXIT_CODE,
  EraError,
  JOURNAL_DIR_NAME,
  PROTOCOL,
  buildVariant,
  closedLoop,
  diskFsyncFigures,
  makeDurableNoPlan,
  needsIdentity,
  percentile,
  r3,
  runConditions,
  startLoopDelay,
  startRunClock,
} from './latency-variants.js';
import type { ChildResult, DurableHarness, DurableRunSpec, IdentitySetup, JournalSnapshot, LoopResult, RunClock, RunSpec } from './latency-variants.js';
import type { EnvironmentRefusal, FailedRunJournal } from './latency-gated.js';
import { selectClientTransport } from './client-transport.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function makeVerifier(identity: { issuerUrl: string; token: string }): Promise<IdentitySetup> {
  const verifier = await createOidcVerifier({
    issuers: [{ issuer: identity.issuerUrl, audiences: [ENDPOINT] }],
    allowInsecureLocalhost: true,
    // One key set fetch for the whole run: no refetch inside the measured loop.
    maxKeyAgeMs: 86_400_000,
  });
  await verifier.verifyAccessToken(identity.token);
  return { issuerUrl: identity.issuerUrl, verifier, token: identity.token };
}

async function runOne(spec: RunSpec): Promise<ChildResult & { drift?: RunClock }> {
  let identity: IdentitySetup | undefined;
  if (needsIdentity(spec.variant)) {
    if (!spec.identity) throw new Error(`latency-v2-run: variant ${spec.variant} sent without an identity`);
    identity = await makeVerifier(spec.identity);
  }

  const harness = await buildVariant(spec, identity);
  try {
    if (harness.protocol !== PROTOCOL) {
      throw new EraError(`latency-v2-run: negotiated ${harness.protocol}, not ${PROTOCOL}; aborting the whole report (F-7)`);
    }
    const loopDelay = startLoopDelay();
    const conditions = runConditions();
    const clock = spec.clock === true ? startRunClock() : undefined;
    const result = await closedLoop((i) => harness.call(i), spec.conc, spec.warm, spec.measured);
    const drift = clock?.();
    const eldMaxMs = loopDelay();
    return {
      workload: spec.workload,
      layer: spec.layer,
      variant: spec.variant,
      conc: spec.conc,
      rep: spec.rep,
      protocol: harness.protocol,
      ...result,
      conditions,
      jwksFetches: identity ? identity.verifier.fetchCounts().jwks : null,
      eldMaxMs,
      ...(drift === undefined ? {} : { drift }),
    };
  } finally {
    await harness.close();
  }
}

// ─── The miss catch-up probe (19-16; 19-08's carry) ─────────────────────────

/** Who called the journal's `stat`, from the stack (catch-up.ts, file-store.ts). */
export type StatCaller = 'get' | 'scan' | 'beforeLock' | 'locked' | 'other';

/**
 * What the probe saw over the measured calls: the journal file's
 * synchronous `stat`s by caller, the quarantine folder's, and the time each
 * `stat` took (µs). `get` is a store read that missed (or a fresh read): 19-08's
 * miss catch-up, one `stat` when nothing is new. `beforeLock` and `locked` are
 * each flush's catch-ups before and under the write lock.
 */
export interface StatProbeResult {
  readonly calls: number;
  readonly flushes: number;
  readonly journalStats: Readonly<Record<StatCaller, number>>;
  readonly quarantineStats: number;
  readonly statUs: { readonly n: number; readonly p50: number; readonly p99: number; readonly max: number; readonly mean: number };
  /** `get` stats per measured call, and their mean cost per call (µs). */
  readonly missStatsPerCall: number;
  readonly missStatUsPerCall: number;
  /** `beforeLock` + `locked` stats per flush. */
  readonly flushStatsPerFlush: number;
}

/** Classifies one `stat` by the functions on its stack. */
function statCaller(stack: string): StatCaller {
  if (/\bcatchUpLocked\b/.test(stack)) return 'locked';
  if (/\bbeforeLock\b/.test(stack)) return 'beforeLock';
  if (/\bat (?:async )?Object\.get \(/.test(stack)) return 'get';
  if (/\bat (?:async )?Object\.scan \(/.test(stack)) return 'scan';
  return 'other';
}

/**
 * Wraps `fs.statSync` (and the ESM bindings `catch-up.ts` and
 * `file-store.ts` import, through `syncBuiltinESMExports`) to count and time
 * the stats of `journalDir`'s journal file and quarantine folder while
 * `start()`ed. Other paths pass through untouched. The stack capture is
 * outside the timed `stat`, but it slows the run, so the probe's latency is
 * never used.
 */
function installStatProbe(journalDir: string): {
  start(): void;
  stop(): void;
  result(calls: number, flushes: number): StatProbeResult;
} {
  const fs = createRequire(import.meta.url)('node:fs') as { statSync: (...args: unknown[]) => unknown };
  const real = fs.statSync;
  const journalFile = join(journalDir, JOURNAL_FILE);
  const quarantine = join(journalDir, 'quarantine');
  const counts: Record<StatCaller, number> = { get: 0, scan: 0, beforeLock: 0, locked: 0, other: 0 };
  let quarantineStats = 0;
  const times: number[] = [];
  let on = false;
  fs.statSync = function probedStatSync(...args: unknown[]): unknown {
    const path = args[0];
    if (!on || (path !== journalFile && path !== quarantine)) return real(...args);
    const t0 = process.hrtime.bigint();
    const out = real(...args);
    const us = Number(process.hrtime.bigint() - t0) / 1000;
    if (path === quarantine) {
      quarantineStats++;
    } else {
      times.push(us);
      counts[statCaller(new Error().stack ?? '')]++;
    }
    return out;
  };
  syncBuiltinESMExports();
  return {
    start: () => {
      on = true;
    },
    stop: () => {
      on = false;
    },
    result: (calls, flushes) => {
      const mean = times.length === 0 ? 0 : times.reduce((s, x) => s + x, 0) / times.length;
      return {
        calls,
        flushes,
        journalStats: { ...counts },
        quarantineStats,
        statUs: {
          n: times.length,
          p50: r3(percentile(times, 50)),
          p99: r3(percentile(times, 99)),
          max: r3(times.length === 0 ? 0 : Math.max(...times)),
          mean: r3(mean),
        },
        missStatsPerCall: calls === 0 ? 0 : r3(counts.get / calls),
        missStatUsPerCall: calls === 0 ? 0 : r3((counts.get / calls) * mean),
        flushStatsPerFlush: flushes === 0 ? 0 : r3((counts.beforeLock + counts.locked) / flushes),
      };
    },
  };
}

// ─── A durable run (19-16) ──────────────────────────────────────────────────

export interface DurableChildResult extends ChildResult {
  readonly drift: RunClock;
  readonly journal: JournalSnapshot;
  readonly statProbe?: StatProbeResult;
  /** With `timeDisk`: the p99 of the run's journal `fsync`s on the disk (warm-up included). */
  readonly diskFsyncP99Ms?: number;
  /** With `timeDisk`: how many journal `fsync`s were timed. */
  readonly diskFsyncs?: number;
}

/**
 * A durable run the gate refused for a durable wait past the timeout, which
 * its journal's own counter confirms (19-16, CTO decision: Option B). The
 * child reports it and exits with ENVIRONMENT_EXIT_CODE.
 */
class EnvironmentRefused extends Error {
  constructor(readonly refusal: EnvironmentRefusal) {
    super('environment: a durable wait past the timeout');
  }
}

async function runDurable(spec: DurableRunSpec): Promise<DurableChildResult> {
  const identity = await makeVerifier(spec.identity);
  const probe = spec.durable.statProbe ? installStatProbe(join(spec.durable.dir, JOURNAL_DIR_NAME)) : undefined;
  // The longest flush and lock wait, for a failed run's report (19-16, CTO decision 3): two comparisons a flush.
  const longest = { flushMs: 0, lockWaitMs: 0 };
  const flushStamps = (waitStart: number, acquired: number, released: number): void => {
    if (released - acquired > longest.flushMs) longest.flushMs = released - acquired;
    if (acquired - waitStart > longest.lockWaitMs) longest.lockWaitMs = acquired - waitStart;
  };
  const diskMs: number[] = [];
  const setup = {
    dir: spec.durable.dir,
    flushStamps,
    ...(spec.durable.fsyncStubMs > 0 ? { fsyncStubMs: spec.durable.fsyncStubMs } : {}),
    ...(spec.durable.writeStubMs === undefined ? {} : { writeStubMs: spec.durable.writeStubMs }),
    ...(spec.durable.timeDisk === true ? { onDiskFsync: (ms: number) => void diskMs.push(ms) } : {}),
  };
  let harness: DurableHarness;
  if (spec.variant === 'G0d') {
    if (spec.workload !== 'W1') throw new Error('latency-v2-run: G0′d runs W1 only');
    harness = await makeDurableNoPlan(identity, setup);
  } else if (spec.variant === 'G0h') {
    if (spec.workload !== 'W1') throw new Error('latency-v2-run: G0′h runs W1 only');
    // Only its own runs load the checked module.
    const { makeCheckedDurable } = await import('./latency-checked.js');
    harness = await makeCheckedDurable(identity, setup, spec.warm);
  } else {
    if (spec.workload !== 'Wg') throw new Error('latency-v2-run: Gp′d runs Wg only');
    // Only durable runs load the gated module, so the other modes' children are unchanged.
    const { makeGatedDurable } = await import('./latency-gated.js');
    harness = await makeGatedDurable(identity, { totalCalls: spec.warm + spec.measured, durable: setup });
  }
  // The first call the gate refused, and how long it took.
  let refused: { readonly call: number; readonly ms: number } | undefined;
  const call = async (i: number): Promise<{ isError?: unknown }> => {
    const t0 = performance.now();
    const result = await harness.call(i);
    if (result?.isError && refused === undefined) refused = { call: i, ms: performance.now() - t0 };
    return result;
  };
  let closed = false;
  try {
    if (harness.protocol !== PROTOCOL) {
      throw new EraError(`latency-v2-run: negotiated ${harness.protocol}, not ${PROTOCOL}; aborting the whole report (F-7)`);
    }
    const loopDelay = startLoopDelay();
    const conditions = runConditions();
    const clock = startRunClock();
    let result: LoopResult;
    let statProbe: StatProbeResult | undefined;
    if (probe === undefined) {
      result = await closedLoop(call, spec.conc, spec.warm, spec.measured);
    } else {
      // The warm-up, then the measured calls with the probe on (call numbers continue, so each is a new call).
      await closedLoop(call, spec.conc, spec.warm, 0);
      const flushes0 = harness.journalMetrics()?.flushes ?? 0;
      probe.start();
      result = await closedLoop((i) => call(spec.warm + i), spec.conc, 0, spec.measured);
      probe.stop();
      statProbe = probe.result(spec.measured, (harness.journalMetrics()?.flushes ?? 0) - flushes0);
    }
    const drift = clock();
    // G0′h: the run fails unless it measured checked answers.
    (harness as { verify?: (calls: number) => void }).verify?.(spec.warm + spec.measured);
    const eldMaxMs = loopDelay();
    const journal = harness.journalMetrics();
    const disk = spec.durable.timeDisk === true ? diskFsyncFigures(diskMs, journal?.flushes ?? 0) : undefined;
    return {
      workload: spec.workload as ChildResult['workload'],
      layer: spec.layer,
      variant: spec.variant as unknown as ChildResult['variant'],
      conc: spec.conc,
      rep: spec.rep,
      protocol: harness.protocol,
      ...result,
      conditions,
      jwksFetches: identity.verifier.fetchCounts().jwks,
      eldMaxMs,
      drift,
      journal,
      ...(disk === undefined ? {} : { diskFsyncP99Ms: disk.p99Ms, diskFsyncs: disk.fsyncs }),
      ...(statProbe === undefined ? {} : { statProbe }),
    };
  } catch (error: unknown) {
    if (error instanceof EraError) throw error;
    // A failed run prints its journal (CTO decision 3). Closing first lets a stalled flush land, within the
    // journal's own close timeout, so the longest flush counts it.
    const before = harness.journalMetrics();
    await harness.close().catch(() => undefined);
    closed = true;
    const journal: FailedRunJournal = {
      flushes: before?.flushes ?? 0,
      flushP99Ms: before?.flushP99Ms ?? 0,
      flushMaxMs: r3(longest.flushMs),
      lockWaitMaxMs: r3(longest.lockWaitMs),
      durableWaitP99Ms: before?.durableWaitP99Ms ?? 0,
      durableTimeouts: before?.durableTimeouts ?? 0,
    };
    process.stderr.write(
      `latency-v2-run: ${spec.variant} N=${spec.conc} rep ${spec.rep} failed; journal ${JSON.stringify(journal)}` +
        `${refused === undefined ? '' : `; first refused call ${refused.call} after ${r3(refused.ms)} ms`}\n`,
    );
    // Only a refusal the journal counts as a durable-wait timeout is the environment's; anything else is an error.
    if (refused !== undefined && journal.durableTimeouts > 0) {
      throw new EnvironmentRefused({ refusedCall: refused.call, refusedAfterMs: r3(refused.ms), journal });
    }
    throw error;
  } finally {
    if (!closed) await harness.close();
  }
}

async function main(): Promise<ChildResult> {
  const spec = JSON.parse(await readStdin()) as RunSpec | DurableRunSpec;
  selectClientTransport(spec.clientTransport);
  return 'durable' in spec ? runDurable(spec) : runOne(spec);
}

main().then(
  (result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
  },
  (error: unknown) => {
    if (error instanceof EnvironmentRefused) {
      process.stdout.write(`${JSON.stringify({ environment: error.refusal })}\n`, () => process.exit(ENVIRONMENT_EXIT_CODE));
      return;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`, () =>
      process.exit(error instanceof EraError ? ERA_EXIT_CODE : 1),
    );
  },
);
