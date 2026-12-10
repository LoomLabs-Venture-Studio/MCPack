/**
 * The storage's fsync reference (16-THRESHOLDS §4.4; ADR-002 §3 step 3;
 * 19-TM9-lock-handoff.md §7): one writer, a scratch file in the directory
 * under test, and per sample an 800-byte positional append followed by
 * Node's asynchronous `fs.fsync` (the call the gate uses), timed around
 * `fs.fsync` alone. 50 warm-up samples are discarded, then at least 1,000
 * are measured.
 *
 * `fsync_p99` from it is the unit of the durable latency budget and the line
 * T-M9 judges the lock wait against (half of it).
 *
 * Used by the lock-handoff orchestrator (test/harness/lock-handoff/run.ts),
 * by the durable latency session (`latency-v2.ts --durable`, 19-16: one
 * reference before and one after the session, in the session's directory;
 * F is the median of their p99s, as ADR-002 §3 and T-M9 took it), and on its
 * own:
 *   npx tsx test/harness/fsync-reference.ts [--dir D] [--samples N]
 * which prints one JSON line (no path).
 *
 * @since v2.0 (Phase 19, plan 19-01)
 */

import { closeSync, constants as fsc, fsync, mkdtempSync, openSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REFERENCE_SAMPLES = 1000;
/** A quick (smoke) run's reference: too few samples for a judged verdict (ADR-002 §3: at least 1,000). */
export const QUICK_REFERENCE_SAMPLES = 200;
export const REFERENCE_WARMUP = 50;
/** One W1 durable pair: the 200-byte reservation and the 600-byte authorized record. */
export const REFERENCE_RECORD_BYTES = 800;

export interface FsyncReference {
  readonly n: number;
  readonly p50Ms: number;
  readonly p99Ms: number;
  readonly p999Ms: number;
  readonly maxMs: number;
  readonly at: string;
}

const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;

/** Floor-index percentile of sorted data (as latency-variants.ts). */
const pick = (sorted: Float64Array, q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;

/** Measures the fsync reference in `dir`; the scratch file is removed afterwards. */
export async function fsyncReference(dir: string, samples = REFERENCE_SAMPLES, warmup = REFERENCE_WARMUP): Promise<FsyncReference> {
  if (!Number.isInteger(samples) || samples < 1) throw new Error(`fsync-reference: samples must be a whole number of at least 1, got ${samples}`);
  const path = join(dir, `fsync-reference-${process.pid}.tmp`);
  const fd = openSync(path, fsc.O_RDWR | fsc.O_CREAT | fsc.O_EXCL, 0o600);
  const record = Buffer.alloc(REFERENCE_RECORD_BYTES, 0x78);
  const times = new Float64Array(samples);
  try {
    let pos = 0;
    for (let i = 0; i < warmup + samples; i++) {
      let off = 0;
      while (off < record.length) off += writeSync(fd, record, off, record.length - off, pos + off);
      pos += record.length;
      const t0 = process.hrtime.bigint();
      await new Promise<void>((done, fail) => fsync(fd, (err) => (err ? fail(err) : done())));
      const ns = process.hrtime.bigint() - t0;
      if (i >= warmup) times[i - warmup] = Number(ns) / 1e6;
    }
  } finally {
    closeSync(fd);
    unlinkSync(path);
  }
  times.sort();
  return {
    n: samples,
    p50Ms: r4(pick(times, 0.5)),
    p99Ms: r4(pick(times, 0.99)),
    p999Ms: r4(pick(times, 0.999)),
    maxMs: r4(times[times.length - 1]!),
    at: new Date().toISOString(),
  };
}

/**
 * A session's F (19-16): the median of its references' p99s, the mean of the
 * middle two for an even count (as ADR-002 §3's "median of 10 measurements
 * taken before and after the session" and T-M9's §7). Throws without a
 * reference or on a p99 that is not a finite number above 0.
 */
export function sessionFsyncP99(references: readonly Pick<FsyncReference, 'p99Ms'>[]): number {
  if (references.length === 0) throw new Error('fsync-reference: a session needs at least one reference');
  const p99s = references.map((r) => r.p99Ms);
  if (p99s.some((x) => typeof x !== 'number' || !Number.isFinite(x) || x <= 0)) {
    throw new Error(`fsync-reference: a reference p99 is not a finite number above 0 (${p99s.join(', ')})`);
  }
  const sorted = [...p99s].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return r4(sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let dir: string | null = null;
  let samples = REFERENCE_SAMPLES;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dir') dir = args[++i] ?? null;
    else if (args[i] === '--samples') samples = Number(args[++i]);
    else throw new Error(`fsync-reference: unknown argument ${JSON.stringify(args[i])}; the options are --dir D and --samples N`);
  }
  const scratch = mkdtempSync(join(dir ?? tmpdir(), 'mcpack-fsync-'));
  try {
    console.log(JSON.stringify(await fsyncReference(scratch, samples)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
