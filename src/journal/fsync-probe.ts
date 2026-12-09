/**
 * The startup fsync probe (R-29; ADR-002 §3 "Startup measurement and storage
 * guidance"; D-19-12; 19-FORMAT-DRAFT §1, §6.1, §8, §11.2; plan 19-03).
 *
 * Before serving, the gate measures `fsync` where the journal lives: on
 * `fsync-probe.tmp` in the journal directory, it appends a 4 KiB block and
 * times the `fsync` that follows, at most 64 times or for 500 ms, whichever
 * comes first (at least once), then deletes the file. Each block is fresh
 * random bytes, so a filesystem that compresses or skips zero blocks can't
 * make the flush look cheaper than a journal batch's.
 *
 * It reports p50, p99 and max (nearest rank) and the sample count, and the
 * budget the latency formula gives on this storage, 1 ms + 2 × p99 (ADR-002
 * §3). Above `journal.fsyncBudgetCeilingMs` it logs the §11.2 warning once;
 * it never refuses to start. `journal.fsyncProbe: 'off'` skips the probe,
 * and so the warning.
 *
 * Milliseconds carry three decimals (§8). The writes go through the given
 * {@link FileOps}, so a write or `fsync` error here fails it like any other.
 *
 * @since v2.0 (Phase 19)
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { FileOps } from './fileops.js';

/** @since v2.0 (Phase 19) */
export const FSYNC_PROBE_FILE = 'fsync-probe.tmp';
/** At most this many samples (§6.1). @since v2.0 (Phase 19) */
export const FSYNC_PROBE_MAX_SAMPLES = 64;
/** For at most this long, in ms (§6.1). @since v2.0 (Phase 19) */
export const FSYNC_PROBE_MAX_MS = 500;
/** `journal.fsyncBudgetCeilingMs`'s default (§6.1). @since v2.0 (Phase 19) */
export const DEFAULT_FSYNC_BUDGET_CEILING_MS = 25;

const BLOCK_BYTES = 4096;

/**
 * What the probe measured: `handle.metrics().journal.fsyncProbe` (§8).
 *
 * @since v2.0 (Phase 19)
 */
export interface FsyncProbeResult {
  readonly samples: number;
  readonly p50Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  /** 1 ms + 2 × `p99Ms` (ADR-002 §3). */
  readonly budgetMs: number;
  readonly ceilingMs: number;
  /** `budgetMs` > `ceilingMs`: the warning was logged. */
  readonly overCeiling: boolean;
}

/** @since v2.0 (Phase 19) */
export interface FsyncProbeOptions {
  readonly fileOps: FileOps;
  /** `journal.fsyncProbe`; default `'startup'`. */
  readonly mode?: 'startup' | 'off';
  /** `journal.fsyncBudgetCeilingMs`; default 25. */
  readonly ceilingMs?: number;
  /** A millisecond clock; default `performance.now`. Tests inject one. */
  readonly now?: () => number;
  /** Where the warning goes; default `console.warn`. */
  readonly warn?: (message: string) => void;
}

const round3 = (ms: number): number => Math.round(ms * 1000) / 1000;

/** Nearest-rank percentile of ascending `sorted` (not empty). */
function percentile(sorted: readonly number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
}

/** The §11.2 warning. */
export function fsyncBudgetWarning(result: FsyncProbeResult): string {
  const samples = `${result.samples} ${result.samples === 1 ? 'sample' : 'samples'}`;
  return (
    `MCPack: warning: fsync p99 in the journal directory is ${result.p99Ms.toFixed(1)} ms (${samples}), ` +
    `so the latency budget here is ${result.budgetMs.toFixed(1)} ms, above the ${result.ceilingMs} ms ceiling. ` +
    'See docs/journal.md (storage).'
  );
}

async function sample(ops: FileOps, fd: number, now: () => number): Promise<number[]> {
  const times: number[] = [];
  const start = now();
  let position = 0;
  while (times.length < FSYNC_PROBE_MAX_SAMPLES && now() - start < FSYNC_PROBE_MAX_MS) {
    await ops.appendAt(fd, randomBytes(BLOCK_BYTES), position);
    position += BLOCK_BYTES;
    const before = now();
    await ops.fsync(fd);
    times.push(now() - before);
  }
  return times;
}

/**
 * Runs the probe in the (prepared) journal directory `dir`, or returns `null`
 * with `mode: 'off'`.
 *
 * @since v2.0 (Phase 19)
 */
export async function probeFsync(dir: string, options: FsyncProbeOptions): Promise<FsyncProbeResult | null> {
  if (options.mode === 'off') return null;
  const ops = options.fileOps;
  const now = options.now ?? (() => performance.now());
  const ceilingMs = options.ceilingMs ?? DEFAULT_FSYNC_BUDGET_CEILING_MS;
  const path = join(dir, FSYNC_PROBE_FILE);

  // 'w' truncates a file a crash left behind during an earlier probe.
  const fd = await ops.open(path, 'w', 0o600);
  let times: number[] = [];
  let failure: { readonly err: unknown } | null = null;
  try {
    times = await sample(ops, fd, now);
  } catch (err) {
    failure = { err };
  }
  try {
    await ops.close(fd);
    // Another copy starting at the same moment probes the same scratch file, and may remove it first (19-08).
    await ops.unlink(path).catch((err: unknown) => {
      if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
    });
  } catch (err) {
    // The probe's own error, if any, is the one to report.
    failure ??= { err };
  }
  if (failure !== null) throw failure.err;

  const sorted = [...times].sort((a, b) => a - b);
  const p99Ms = round3(percentile(sorted, 0.99));
  const budgetMs = round3(1 + 2 * p99Ms);
  const result: FsyncProbeResult = Object.freeze({
    samples: sorted.length,
    p50Ms: round3(percentile(sorted, 0.5)),
    p99Ms,
    maxMs: round3(sorted[sorted.length - 1]!),
    budgetMs,
    ceilingMs,
    overCeiling: budgetMs > ceilingMs,
  });
  if (result.overCeiling) (options.warn ?? ((message: string) => console.warn(message)))(fsyncBudgetWarning(result));
  return result;
}
