/**
 * LT: latency re-measure of the non-durable decision path on protocol
 * 2026-07-28 (D-17-28), recorded against ADR-002 line 1: MCPack may add at
 * most 1 ms p99 at 1 concurrent call and at most 2 ms at 32, over bare
 * SDK 2.x.
 *
 * Why it exists: the Phase 16 benchmark silently ran SDK 2.x on the
 * 2025-era path (QA F-7). Here every client is pinned to 2026-07-28 and talks
 * Streamable HTTP through `createMcpHandler`'s per-request factory. The
 * negotiated protocol is checked after every connect, in every run, and any
 * other era aborts the whole report (LT-3). The harness never connects a
 * client over the SDK's in-memory transport, which cannot offer 2026-07-28.
 * (Wrap mode, W0′ below, uses it inside MCPack between its gate and the
 * wrapped server; that hop is MCPack's own, and the caller's era is asserted
 * as for every run.)
 *
 * Method (board, 2026-12-07): process per run, paired, alternating order,
 * 15 repetitions, Hodges–Lehmann estimate with an exact Wilcoxon 95% CI.
 * - Process per run: this file is only the orchestrator. Every measured run
 *   (one variant × N × repetition) is a fresh child process
 *   (`latency-v2-run.ts`, started with this process's Node and tsx loader)
 *   that builds exactly one variant, warms up, measures, asserts the era,
 *   prints one JSON line and exits. No two variants ever share a process.
 *   The orchestrator builds no variant; it holds the identity kit's issuer
 *   (its keys never leave this process), mints each MCPack child's token and
 *   passes the issuer URL; each such child makes its own verifier and warms
 *   its key set once before its run.
 * - Pairing: in each repetition and N, B1′ and G0′ run back to back; even
 *   repetitions run B1′ first, odd ones G0′ first.
 * - Verdict, per judged N (1 and 32; W1, L1): paired differences
 *   d_i = p99(G0′, rep i) − p99(B1′, rep i); the Hodges–Lehmann estimate
 *   (median of the Walsh averages); the distribution-free 95% CI from the
 *   sorted Walsh averages with the exact Wilcoxon signed-rank critical value
 *   (n = 15: T = 25, CI = [W_(26), W_(95)] of 120). PASS only if the CI's
 *   upper bound is within the limit (1 ms at N=1, 2 ms at N=32). The old
 *   statistic, the difference of the medians of run p99s, is reported as
 *   "legacy, not judged". Statistics: test/harness/stats.ts; run order:
 *   test/harness/latency-plan.ts.
 *
 * Two modes, each its own orchestrator:
 * - Default (`npm run latency`): the judged run. B1′ and G0′ at L1 for every
 *   N, plus the context cells. No wrap-mode server is built in any of its
 *   children: wrap cells in the same process once moved the judged G0′ N=1
 *   p99 from 0.65-0.95 ms to 2.32 ms.
 * - Wrap (`npm run latency:wrap`, i.e. `--wrap`): reported, not judged. B1′,
 *   B1w′ and W0′ only, with their own report
 *   (test/harness/latency-wrap-report.json, gitignored) and no line 1 verdict.
 *
 * Variants (16-THRESHOLDS.md §4, ported; built in latency-variants.ts):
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
 * Layers, workloads and repetitions:
 * - L1 (judged at N = 1 and 32): the client's `fetch` goes straight into the
 *   handler's fetch face, in process (no socket). W1 = a direct `tools/call`
 *   of `bench_noop` with the 161-byte W1 arguments, closed loop. 15
 *   repetitions at N = 1 and 32; N = 8 and 128 are context (5 repetitions).
 * - W1c (reported, not judged): G0′ with the same call made through
 *   `call_tool`, at N = 1 and 32; 5 repetitions.
 * - L2 (reported, not judged): the same pair over a loopback `node:http`
 *   server; MCPack through its full Node edge. N = 1 and 32; 5 repetitions.
 * - Context repetitions are spread over the run: they go with repetitions
 *   0, 3, 6, 9 and 12 of the judged cells.
 * - Wrap mode (reported, not judged): B1′ (reference), B1w′ and W0′, W1 at
 *   L1, N = 1 and 32, 15 repetitions; even repetitions run B1′, B1w′, W0′,
 *   odd ones the reverse. HL and CI for W0′ − B1w′ and for W0′ − B1′.
 * - Every run: 2,000 warm-up and 20,000 measured calls. ES256 verification
 *   is timed on its own (p50, p99) in the orchestrator.
 *
 * Output: default mode writes test/harness/latency-v2-report.json, wrap mode
 * test/harness/latency-wrap-report.json (both gitignored), each with the
 * method, the protocol and wall time of every run, machine conditions at
 * start and end (orchestrator) and before every run (child), and no absolute
 * paths. The era assertion and the path guard apply to both. `--quick`
 * (1 repetition, N = 1 and 32, short runs) is for smoke runs only, in either
 * mode: the report says `"quick": true`, its numbers do not count (F-15), and
 * it goes to its own gitignored file (latency-v2-report.quick.json,
 * latency-wrap-report.quick.json), so a smoke run never touches a full
 * report (QA W8-L9). Each of the four mode/length combinations removes only
 * its own stale file.
 *
 * Robustness (QA W8-M1, W8-L6..L8; the measurement itself is unchanged):
 * every child's result is validated (era, planned n, finite positive and
 * non-decreasing percentiles) and rebuilt field by field before use; each
 * child has a kill timeout scaled from its call counts; children get a
 * minimal environment, never the token (that goes over stdin); and the
 * report is refused if it holds any absolute local path pattern. Checks:
 * test/harness/latency-child-check.ts.
 *
 * Gated mode (`--gated`, 18-19, D-18-10; blocking in CI): B1′, G0′ and the
 * plan-gated Gp′ (test/harness/latency-gated.ts, which is also Gp′'s child)
 * at L1, N = 1 and 32, 15 repetitions; even repetitions run B1′, G0′, Gp′,
 * odd ones the reverse. Verdicts by the board method for Gp′ − B1′ and
 * G0′ − B1′ (W1); both block, so a FAIL of either exits 1 (ADR-002
 * decision 6, board 2026-12-08). `--limits board|ci` picks the limits
 * profile (latency-gated.ts: BOARD_LIMITS, CI_LIMITS): `board`, the default,
 * is the judged limits on the board's machine (G0′ 1 ms at N=1 and 2 ms at
 * N=32, Gp′ 1.5 / 20 ms); `ci` is the ceilings on GitHub's runners (G0′
 * 50 ms, Gp′ 150 ms, at both N), which the CI job uses. `--reps N`
 * overrides the repetitions (the CI job and the checkpoint use 15);
 * `--stub-delay-ms N` makes Gp′'s handler block the event loop for N ms per
 * call (`Atomics.wait`, not a timer; see latency-gated.ts), the self-test
 * that must fail. Gated mode writes no report file (no gitignored name is
 * reserved for it): the summary, pairs included, goes to stdout. The
 * default mode's line 1 limits (1 ms at N=1, 2 ms at N=32) are its own
 * constants below, not a profile.
 *
 * Durable mode (`--durable`, 19-16; board Q4 (a), D-19-08; blocking in CI):
 * B1′, G0′d (W1) and Gp′d (Wg), G0′ and Gp′ through the file store
 * (latency-variants.ts, latency-gated.ts), at L1, N = 1 and 32, process per
 * run, alternating order, 15 paired repetitions, full-length runs, by the
 * board method. Each limit is the profile's Phase 18 limit for G0′ or Gp′
 * plus 2 × the session's fsync_p99 (`--limits board`, the default: the
 * judged limits on the board's machine; `ci`: the runners' ceilings). Under
 * `ci` (board, 2026-12-26) F is instead the disk's during each cell's own
 * runs: the median of their p99s of the journal's `fsync` alone (the event
 * loop's idle time while it runs, so MCPack's own work never counts). A cell
 * over its flushes-per-call limit fails too, and the log has a line per cell
 * with every repetition's figures. Otherwise F is
 * the median of two fsync references (fsync-reference.ts, at least 1,000
 * samples each in a full run), one before and one after the session, in the
 * session's directory: a fresh folder under `--dir D` (default the OS temp
 * directory), refused before any run on tmpfs, ramfs, 9p, overlayfs or a
 * network filesystem. Each run has its own journal there, removed after it.
 * Both durable variants block. A quick run (fewer samples, short runs) is
 * never a judged verdict, but a CI bound past a limit still exits 1 (LD-2,
 * LD-4). Reported and never judged (D-19-45; latency-copies.ts): the
 * two-copy cell (2 × N/2 workers on one journal against one copy at N; 1 + 1
 * at N=1) with T-M9's confirmation (p99 lock wait and handoff against
 * ½ fsync_p99, I-worker), and the one-busy-one-idle cell (repetitions 0, 3,
 * 6, 9, 12). After the repetitions, one instrumented run per durable variant
 * and N counts the journal's `stat` calls by caller: 19-08's miss catch-up
 * (reported, never paired). Every run records its clock drift (18-20).
 * The checked cell G0′h (21C contracts §10; latency-checked.ts): G0′d's
 * workload with the tool labelled and an engine whose response hook returns
 * at once, N = 1 and 32, paired with B1′; its limit is G0′d's plus 2 ×
 * fsync_p99. Under `ci` it is reported, never judged, in repetitions 0, 3, 6,
 * 9 and 12; under `board` it runs every repetition and blocks.
 * `--no-copies` skips both copies cells; `--stub-beyond-limit-ms N` makes
 * every journal `fsync` of G0′d wait that run's limit plus N ms (under `ci`,
 * every journal write keeps the main thread busy that long instead; the
 * self-test, LD-4, CTO decision 3: G0′d only; Gp′d runs unstubbed, its stub
 * wiring and verdict path being the same code, checked in process by LD-4;
 * a stub run skips the miss catch-up probe). Durable mode writes no report
 * file: the summary goes to stdout, with the rows for 19-LD-latency.md.
 *
 * Usage: npm run latency [-- --quick]
 *        npm run latency:wrap [-- --quick]
 *        npx tsx test/harness/latency-v2.ts --gated [--quick] [--reps N] [--stub-delay-ms N] [--limits board|ci]
 *        npx tsx test/harness/latency-v2.ts --durable [--quick] [--reps N] [--limits board|ci] [--dir D] [--no-copies] [--stub-beyond-limit-ms N]
 *        (every mode) [--client-transport harness|sdk]
 *
 * The benchmark's client transport (`--client-transport`, every mode; 19-16
 * prep, pending the board): `harness` (the default) is the SDK's client and
 * transport through two public seams that compose no abort signal per
 * request (client-transport.ts); `sdk` is the SDK's as they are (every
 * judged run before). The client stays in the server's process either way.
 * HARNESS-CLIENT-NOSIGNAL.md (phase 19) has the details.
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, release, tmpdir, type as osType } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { flushAndExit } from './flush-exit.js';
import { createOidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import { startIssuerServer } from '../support/identity-kit.js';
import type { IssuerServer, TestIssuer } from '../support/identity-kit.js';
import { W1_ARG_BYTES, w1Args } from './corpus.js';
import {
  DURABLE_LABEL,
  ENDPOINT,
  ENVIRONMENT_EXIT_CODE,
  ERA_EXIT_CODE,
  EraError,
  PROTOCOL,
  TOKEN_TTL_SECONDS,
  keysToText,
  machineConditions,
  needsIdentity,
  noPlanTools,
  percentile,
  r3,
  randomDeploymentKeys,
  runConditions,
  writeBenchManifest,
} from './latency-variants.js';
import type { ChildResult, DurableRunSpec, DurableVariant, RunClock, RunSpec, Variant } from './latency-variants.js';
import { CLIENT_TRANSPORTS, CLIENT_TRANSPORT_NOTE } from './client-transport.js';
import type { ClientTransportKind } from './client-transport.js';
import type { StatProbeResult } from './latency-v2-run.js';
import { judgedPlan, wrapPlan } from './latency-plan.js';
import { childTimeoutMs, containsLocalPath, runLabel, validateChildResult } from './latency-child-check.js';
import { pairedSummary } from './stats.js';
import type { PairedSummary } from './stats.js';
import {
  DEFAULT_LIMITS_PROFILE,
  DURABLE_CONC,
  DURABLE_CI_LIMITS_DECISION,
  DURABLE_LIMITS_DECISION,
  cellLine,
  DURABLE_PROFILE_ABOUT,
  DURABLE_VARIANTS,
  GATED_CONC,
  GATED_VARIANT,
  LIMITS_DECISION,
  LIMITS_PROFILES,
  LIMITS_PROFILE_ABOUT,
  durableCellKey,
  durableJudgeability,
  environmentLine,
  gatedLimit,
  gatedPlan,
  isInvalidCell,
  isLimitsProfile,
  judgeDurable,
  selfTestStubs,
  judgeGated,
  readEnvironmentRefusal,
  stubDelayBeyondLimit,
} from './latency-gated.js';
import type { DurableCell, EnvironmentRefusal, GatedVerdict, JudgedVariant, LimitsProfile } from './latency-gated.js';
import { QUICK_REFERENCE_SAMPLES, REFERENCE_SAMPLES, fsyncReference, sessionFsyncP99 } from './fsync-reference.js';
import type { FsyncReference } from './fsync-reference.js';
import {
  BUSY_IDLE_REPS,
  BUSY_WORKERS,
  OPENER_FULL,
  OPENER_QUICK,
  analyseCopies,
  busyIdleCell,
  checkDurableDirectory,
  durableSessionPlan,
  runCopies,
  twoCopyCell,
  unexplainedRefusals,
} from './latency-copies.js';
import { CHECKED_LABEL, CHECKED_VARIANT, checkedExitCode, checkedVerdict } from './latency-checked.js';
import type { CheckedVariant } from './latency-checked.js';
import type { BusyIdleRun, CopiesAnalysis, CopySpec, TwoCopyCell, TwoCopyRun } from './latency-copies.js';

// ─── Settings ───────────────────────────────────────────────────────────────

const ARGS = process.argv.slice(2);
/** The numeric options: `--reps N` (gated, durable), `--stub-delay-ms N` (gated), `--stub-beyond-limit-ms N` (durable). */
const NUMERIC: Record<string, number> = {};
/** `--limits board|ci` (ADR-002 decision 6; gated and durable mode), if given. */
let limitsArg: LimitsProfile | undefined;
/** Durable mode's `--dir D`: where the session's folder is made (default the OS temp directory). */
let dirArg: string | undefined;
/** `--client-transport harness|sdk` (every mode; 19-16 prep), if given. */
let transportArg: ClientTransportKind | undefined;
for (let i = 0; i < ARGS.length; i++) {
  const arg = ARGS[i]!;
  if (arg === '--reps' || arg === '--stub-delay-ms' || arg === '--stub-beyond-limit-ms') {
    const value = Number(ARGS[++i]);
    if (!Number.isInteger(value) || value < (arg === '--reps' ? 1 : 0)) {
      throw new Error(`latency-v2: ${arg} needs a whole number${arg === '--reps' ? ' of at least 1' : ''}`);
    }
    NUMERIC[arg] = value;
  } else if (arg === '--limits') {
    const value = ARGS[++i] ?? '';
    if (!isLimitsProfile(value)) {
      throw new Error(`latency-v2: --limits needs a profile, one of ${Object.keys(LIMITS_PROFILES).join(', ')}`);
    }
    limitsArg = value;
  } else if (arg === '--client-transport') {
    const value = ARGS[++i] ?? '';
    if (!(CLIENT_TRANSPORTS as readonly string[]).includes(value)) {
      throw new Error(`latency-v2: --client-transport needs one of ${CLIENT_TRANSPORTS.join(', ')}`);
    }
    transportArg = value as ClientTransportKind;
  } else if (arg === '--dir') {
    const value = ARGS[++i] ?? '';
    if (value === '') throw new Error('latency-v2: --dir needs a directory');
    dirArg = value;
  } else if (arg !== '--quick' && arg !== '--wrap' && arg !== '--gated' && arg !== '--durable' && arg !== '--no-copies') {
    throw new Error(
      `latency-v2: unknown argument ${JSON.stringify(arg)}; the options are --quick, --wrap, --gated, --durable, --reps N, ` +
        '--stub-delay-ms N, --limits board|ci, --dir D, --no-copies, --stub-beyond-limit-ms N and --client-transport harness|sdk',
    );
  }
}
const QUICK = ARGS.includes('--quick');
/** Wrap mode: B1′, B1w′ and W0′ only; reported, not judged. */
const WRAP = ARGS.includes('--wrap');
/** Gated mode (18-19): B1′, G0′ and Gp′; the verdicts of Gp′ and G0′ both set the exit code. */
const GATED = ARGS.includes('--gated');
/** Durable mode (19-16): B1′, G0′d and Gp′d through the file store, and the copies cells (reported). */
const DURABLE = ARGS.includes('--durable');
/** Durable mode without the copies cells (`--no-copies`). */
const COPIES = !ARGS.includes('--no-copies');
if ([WRAP, GATED, DURABLE].filter(Boolean).length > 1) throw new Error('latency-v2: --wrap, --gated and --durable are separate modes');
if (!GATED && !DURABLE && (NUMERIC['--reps'] !== undefined || limitsArg !== undefined)) {
  throw new Error('latency-v2: --reps and --limits need --gated or --durable');
}
if (!GATED && NUMERIC['--stub-delay-ms'] !== undefined) throw new Error('latency-v2: --stub-delay-ms needs --gated');
if (!DURABLE && (dirArg !== undefined || !COPIES || NUMERIC['--stub-beyond-limit-ms'] !== undefined)) {
  throw new Error('latency-v2: --dir, --no-copies and --stub-beyond-limit-ms need --durable');
}
const STUB_DELAY_MS = NUMERIC['--stub-delay-ms'] ?? 0;
/** Durable mode's self-test (LD-4): each journal `fsync` of G0′d waits the run's limit plus this many ms; 0 is the real path. */
const STUB_BEYOND_LIMIT_MS = NUMERIC['--stub-beyond-limit-ms'] ?? 0;
/** Gated and durable mode's limits profile: `board` (the default, the judged limits) or `ci` (the runners' ceilings). */
const LIMITS_PROFILE: LimitsProfile = limitsArg ?? DEFAULT_LIMITS_PROFILE;

const METHOD = 'process-per-run, paired, alternating order, 15 reps, HL + exact Wilcoxon 95% CI (board 2026-12-07)';
/** The benchmark's client transport in every run (19-16 prep): `harness` unless `--client-transport sdk`. */
const CLIENT_TRANSPORT: ClientTransportKind = transportArg ?? 'harness';
const CLIENT_TRANSPORT_SESSION = { kind: CLIENT_TRANSPORT, note: CLIENT_TRANSPORT_NOTE[CLIENT_TRANSPORT] };
/** Repetitions of the judged cells (and of wrap mode). */
const REPS = NUMERIC['--reps'] ?? (QUICK ? 1 : 15);
/** Repetitions of the context cells, to bound the run time. */
const CONTEXT_REPS = QUICK ? 1 : 5;
const CONC = QUICK ? [1, 32] : [1, 8, 32, 128];
/** The judged concurrencies (W1, L1). */
const JUDGED_CONC = [1, 32];
/** Concurrencies of the context cells (W1c, L2). */
const CONTEXT_CONC = [1, 32];
/** Concurrencies of wrap mode, in full and quick runs alike. */
const WRAP_CONC = [1, 32];
const WARM = QUICK ? 200 : 2000;
const MEASURED = QUICK ? 1000 : 20000;
const ES256_SAMPLES = QUICK ? 1000 : 5000;
const ALPHA = 0.05;

const LIMIT_N1_MS = 1;
const LIMIT_N32_MS = 2;
const LIMITS: Readonly<Record<number, number>> = { 1: LIMIT_N1_MS, 32: LIMIT_N32_MS };

/** Each mode and length has its own report file, so a quick run never touches a full report (QA W8-L9). */
const REPORT_URL = new URL(QUICK ? './latency-v2-report.quick.json' : './latency-v2-report.json', import.meta.url);
const WRAP_REPORT_URL = new URL(QUICK ? './latency-wrap-report.quick.json' : './latency-wrap-report.json', import.meta.url);
const CHILD_PATH = fileURLToPath(new URL('./latency-v2-run.ts', import.meta.url));
const GATED_CHILD_PATH = fileURLToPath(new URL('./latency-gated.ts', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const NOT_JUDGED = '(reported, not judged)';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** The repo's legacy median (upper middle), as the accepted 17-15 harness used for cells. */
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

/** The report as JSON, or a throw if it would contain an absolute local path (both modes). */
function guardedReportText(out: unknown): string {
  const text = JSON.stringify(out, null, 2);
  if (containsLocalPath(text, REPO_ROOT)) {
    throw new Error('latency-v2: the report would contain an absolute local path; not written');
  }
  return text;
}

/** A durable run's name in the log. */
const labelOf = (variant: 'B1' | DurableVariant | CheckedVariant): string =>
  variant === 'B1' ? 'B1′' : variant === CHECKED_VARIANT ? CHECKED_LABEL : DURABLE_LABEL[variant];

// ─── Children ───────────────────────────────────────────────────────────────

/** This process's Node flags: the tsx loader the children need to run TypeScript. */
function loaderArgs(): string[] {
  if (!process.execArgv.some((arg) => arg.includes('tsx'))) {
    throw new Error('latency-v2: run through tsx (npm run latency), so each run can be spawned with the same toolchain');
  }
  return [...process.execArgv];
}

/**
 * The environment a child gets (QA W8-L7): only what Node and the tsx loader
 * need, never the parent's whole environment (which may hold unrelated
 * secrets). The token is never in env or argv; it goes over stdin.
 */
const CHILD_ENV_KEYS = ['PATH', 'HOME', 'NODE_OPTIONS', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot'] as const;

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** A durable run the gate refused for a durable wait past the timeout, confirmed by its journal (19-16, Option B). */
class EnvironmentRefusalError extends Error {
  constructor(readonly refusal: EnvironmentRefusal) {
    super('environment refusal');
  }
}

interface RunRecord extends ChildResult {
  /** Position in the session's run order (0-based). */
  seq: number;
  /** Wall time of the child process, spawn to exit (not part of the measurement). */
  processWallMs: number;
}

/**
 * Spawns one child for one run and returns its validated result; any failure
 * (exit code, era, timeout, unparseable or invalid output) aborts the report.
 * Durable mode (19-16) may give a longer kill timeout, and reads the fields
 * the validated record leaves out (drift, journal metrics) from `raw`, with
 * its own checks.
 */
async function runChild(
  spec: RunSpec,
  seq: number,
  execArgv: readonly string[],
  childPath = CHILD_PATH,
  options: { readonly timeoutMs?: number; readonly raw?: (parsed: unknown) => void; readonly environment?: boolean } = {},
): Promise<RunRecord> {
  const label = runLabel(spec);
  const timeoutMs = options.timeoutMs ?? childTimeoutMs(spec.warm, spec.measured);
  const t0 = performance.now();
  const child = spawn(process.execPath, [...execArgv, childPath], {
    cwd: REPO_ROOT,
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    out += chunk;
  });
  // QA W8-L6: a hung child is killed and the report aborted, instead of stalling forever.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, timeoutMs);
  const exited = new Promise<number | null>((done, fail) => {
    child.on('error', fail);
    child.on('close', (code) => done(code));
  });
  // 19-16 prep: every run's child uses the session's client transport.
  child.stdin.end(JSON.stringify({ ...spec, clientTransport: CLIENT_TRANSPORT }));
  let code: number | null;
  try {
    code = await exited;
  } finally {
    clearTimeout(timer);
  }
  const processWallMs = Math.round(performance.now() - t0);
  if (timedOut) throw new Error(`latency-v2: the child for ${label} did not finish within ${timeoutMs} ms; killed, aborting the whole report`);
  if (code === ERA_EXIT_CODE) throw new EraError(`latency-v2: ${label} negotiated another era than ${PROTOCOL}; aborting the whole report (F-7)`);
  // 19-16 (Option B): a durable child's refusal its journal confirms is the environment's, reported, not a crash.
  if (code === ENVIRONMENT_EXIT_CODE && options.environment === true) {
    let report: unknown;
    try {
      report = (JSON.parse(out.trim().split('\n').at(-1) ?? '') as { environment?: unknown }).environment;
    } catch {
      throw new Error(`latency-v2: the child for ${label} exited with ${code} without its refusal report; aborting the whole report`);
    }
    throw new EnvironmentRefusalError(readEnvironmentRefusal(report));
  }
  if (code !== 0) throw new Error(`latency-v2: the child for ${label} exited with ${String(code)}`);
  const line = out.trim().split('\n').at(-1) ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(`latency-v2: the child for ${label} printed no JSON result; aborting the whole report`);
  }
  // QA W8-M1 / W8-L8: validated, then copied field by field; nothing else from the child reaches the report.
  const r = validateChildResult(parsed, spec, PROTOCOL);
  options.raw?.(parsed);
  return {
    workload: r.workload,
    layer: r.layer,
    variant: r.variant,
    conc: r.conc,
    rep: r.rep,
    protocol: r.protocol,
    n: r.n,
    p50: r.p50,
    p95: r.p95,
    p99: r.p99,
    p999: r.p999,
    max: r.max,
    throughputPerSec: r.throughputPerSec,
    conditions: r.conditions,
    jwksFetches: r.jwksFetches,
    // 19-16 prep: reported only; no verdict reads it.
    ...(r.eldMaxMs === undefined ? {} : { eldMaxMs: r.eldMaxMs }),
    seq,
    processWallMs,
  };
}

/** A run's event-loop delay maximum for its progress line (19-16 prep; reported, never judged). */
const eldNote = (r: { readonly eldMaxMs?: number | null }): string =>
  r.eldMaxMs === undefined ? '' : r.eldMaxMs === null ? ', event-loop delay: no sample (the run never yielded)' : `, event-loop delay max ${r.eldMaxMs} ms`;

// ─── Statistics over runs ───────────────────────────────────────────────────

type Cell = Record<string, unknown> & { p99Median: number; p99Min: number; p99Max: number };

const cellKey = (w: string, l: string, v: string, c: number): string => `${w}/${l}/${v}@${c}`;

/** Cells: per workload/layer/variant/N, the median, min and max of run p99s (legacy statistic). */
function buildCells(runs: readonly RunRecord[]): Record<string, Cell> {
  const cells: Record<string, Cell> = {};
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
  return cells;
}

/**
 * The paired comparison of `treatment` over `baseline` (same workload, layer
 * and N), repetition by repetition: each pair, d_i, the Hodges–Lehmann
 * estimate, the exact 95% CI, and the legacy statistic. With a limit, also
 * the verdict (PASS only if the CI's upper bound is within it).
 */
function paired(
  runs: readonly RunRecord[],
  where: { workload: 'W1'; layer: 'L1' | 'L2'; conc: number },
  baseline: Variant,
  treatment: Variant,
  limit?: number,
) {
  const pick = (variant: Variant): RunRecord[] =>
    runs
      .filter((r) => r.workload === where.workload && r.layer === where.layer && r.conc === where.conc && r.variant === variant)
      .sort((a, b) => a.rep - b.rep);
  const base = pick(baseline);
  const treat = pick(treatment);
  if (base.length === 0 || base.length !== treat.length || base.some((r, i) => r.rep !== treat[i]!.rep)) {
    throw new Error(`latency-v2: ${baseline} and ${treatment} at ${where.layer} N=${where.conc} are not paired by repetition`);
  }
  // A judged comparison must have every planned repetition (QA W8-M1).
  if (limit !== undefined && base.length !== REPS) {
    throw new Error(`latency-v2: ${baseline} and ${treatment} at ${where.layer} N=${where.conc} have ${base.length} pairs, expected ${REPS}`);
  }
  const s = pairedSummary(
    base.map((r) => r.p99),
    treat.map((r) => r.p99),
    limit ?? Number.POSITIVE_INFINITY,
    ALPHA,
  );
  const ciBound = (x: number | null): number | null => (x === null ? null : r3(x));
  return {
    n: s.n,
    pairs: base.map((b, i) => {
      const t = treat[i]!;
      return {
        rep: b.rep,
        first: b.seq < t.seq ? baseline : treatment,
        [`${baseline}_p99`]: b.p99,
        [`${treatment}_p99`]: t.p99,
        d: r3(s.differences[i]!),
      };
    }),
    differences: s.differences.map(r3),
    hodgesLehmannMs: r3(s.hodgesLehmann),
    ci95: {
      lower: ciBound(s.ci.lower),
      upper: ciBound(s.ci.upper),
      bounded: s.ci.bounded,
      criticalT: s.ci.criticalT,
      walshCount: s.ci.walshCount,
      lowerIndex: s.ci.lowerIndex,
      upperIndex: s.ci.upperIndex,
    },
    legacy: {
      note: 'legacy, not judged: median of run p99s, treatment minus baseline',
      addedP99Ms: r3(median(treat.map((r) => r.p99)) - median(base.map((r) => r.p99))),
    },
    ...(limit === undefined ? {} : { limitMs: limit, pass: s.pass }),
  };
}

type Paired = ReturnType<typeof paired>;

const ciText = (p: Paired): string =>
  p.ci95.bounded ? `95% CI ${String(p.ci95.lower)}–${String(p.ci95.upper)}` : `95% CI unbounded at n=${p.n}`;

// ─── Session ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // A stale report must never pass for this run's: remove it first (each mode and length only its own file).
  const execArgv = loaderArgs();
  if (GATED) {
    process.exitCode = await gatedMain(execArgv);
    return;
  }
  if (DURABLE) {
    process.exitCode = await durableMain(execArgv);
    return;
  }
  const reportUrl = WRAP ? WRAP_REPORT_URL : REPORT_URL;
  rmSync(reportUrl, { force: true });

  const w1Bytes = Buffer.byteLength(JSON.stringify(w1Args(1)));
  if (w1Bytes !== W1_ARG_BYTES) throw new Error(`latency-v2: w1Args(1) is ${w1Bytes} bytes, expected ${W1_ARG_BYTES}`);
  const lastIndex = WARM + MEASURED - 1;
  const contextConc = CONTEXT_CONC.filter((c) => CONC.includes(c));
  const plan = WRAP
    ? wrapPlan({ reps: REPS, conc: WRAP_CONC })
    : judgedPlan({ reps: REPS, contextReps: CONTEXT_REPS, conc: CONC, judgedConc: JUDGED_CONC, contextConc });

  const session = {
    startedAt: new Date().toISOString(),
    protocolRequired: PROTOCOL,
    quick: QUICK,
    method: METHOD,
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
    clientTransport: CLIENT_TRANSPORT_SESSION,
    w1ArgBytes: { atIndex1: w1Bytes, max: Buffer.byteLength(JSON.stringify(w1Args(lastIndex))) },
    reps: REPS,
    ...(WRAP ? {} : { contextReps: CONTEXT_REPS }),
    conc: WRAP ? WRAP_CONC : CONC,
    ...(WRAP ? {} : { judgedConc: JUDGED_CONC, contextConc }),
    warm: WARM,
    measured: MEASURED,
    plannedRuns: plan.length,
    processPerRun: 'each run is its own child process (latency-v2-run.ts), spawned with this process’s Node and tsx loader',
    report: describePath(fileURLToPath(reportUrl)),
    ...(WRAP ? { mode: `wrap ${NOT_JUDGED}` } : {}),
  };
  console.error('session', session);

  let issuers: IssuerServer | undefined;
  try {
    issuers = await startIssuerServer();
    const issuer: TestIssuer = issuers.addIssuer('bench');
    const verifier = await createOidcVerifier({
      issuers: [{ issuer: issuer.issuer, audiences: [ENDPOINT] }],
      allowInsecureLocalhost: true,
      maxKeyAgeMs: 86_400_000,
    });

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

    // Process per run, in plan order.
    const runs: RunRecord[] = [];
    const tRuns = performance.now();
    for (const [seq, key] of plan.entries()) {
      const spec: RunSpec = {
        ...key,
        warm: WARM,
        measured: MEASURED,
        // A fresh token per MCPack child (same claims, audience and lifetime as before), minted here with the issuer's keys.
        ...(needsIdentity(key.variant)
          ? { identity: { issuerUrl: issuer.issuer, token: issuer.mint({}, { aud: ENDPOINT, ttlSeconds: TOKEN_TTL_SECONDS }) } }
          : {}),
      };
      const run = await runChild(spec, seq, execArgv);
      runs.push(run);
      console.error(
        `[${seq + 1}/${plan.length}] rep ${run.rep} N=${run.conc} ${run.workload}/${run.layer}/${run.variant}: ` +
          `p50 ${run.p50} p99 ${run.p99} ms, ${run.throughputPerSec}/s [${run.protocol}] (process ${run.processWallMs} ms)` +
          eldNote(run) +
          (WRAP ? ` ${NOT_JUDGED}` : ''),
      );
    }
    const runsWallMs = Math.round(performance.now() - tRuns);

    // LT-3: every run on the target era, or no report at all.
    if (!runs.every((run) => run.protocol === PROTOCOL)) {
      throw new EraError(`latency-v2: a run negotiated another era than ${PROTOCOL}; aborting the whole report (F-7)`);
    }

    const cells = buildCells(runs);
    const cellsText = Object.fromEntries(
      Object.entries(cells).map(([k, c]) => [k, `${c.p99Median} [${String(c.p99Min)}-${String(c.p99Max)}]`]),
    );
    const sessionAtEnd = {
      ...session,
      finishedAt: new Date().toISOString(),
      machineAtEnd: machineConditions(),
      runsWallMs,
      conditionsAcrossRuns: {
        minFreeMemMiB: Math.min(...runs.map((r) => r.conditions.freeMemMiB)),
        maxSwapUsedMiB: runs.some((r) => r.conditions.swapUsedMiB === null)
          ? null
          : Math.max(...runs.map((r) => r.conditions.swapUsedMiB ?? 0)),
        maxLoadAvg1m: Math.max(...runs.map((r) => r.conditions.loadAvg1m)),
      },
      jwksFetches: {
        orchestrator: verifier.fetchCounts().jwks,
        maxPerChild: Math.max(0, ...runs.map((r) => r.jwksFetches ?? 0)),
      },
    };

    if (WRAP) {
      // ── Wrap mode: reported, not judged; no line 1 verdict here ──
      const vsB1w = Object.fromEntries(WRAP_CONC.map((c) => [c, paired(runs, { workload: 'W1', layer: 'L1', conc: c }, 'B1w', 'W0')]));
      const vsB1 = Object.fromEntries(WRAP_CONC.map((c) => [c, paired(runs, { workload: 'W1', layer: 'L1', conc: c }, 'B1', 'W0')]));
      const note =
        `${NOT_JUDGED}: wrap mode (W0′) is not part of the ADR-002 line 1 verdict, which only ` +
        '`npm run latency` computes, from B1′ and G0′';
      const wrapOut = {
        quick: QUICK,
        mode: 'wrap',
        judged: false,
        note,
        method: METHOD,
        ...(QUICK ? { quickNote: 'quick run: smoke test only (F-15)' } : {}),
        variants: {
          B1: `B1′ ${NOT_JUDGED} here: bare SDK 2.x, createMcpHandler(() => new Server(...)) listing bench_noop; the reference for W0′ − B1′`,
          B1w: `B1w′ ${NOT_JUDGED}: the server W0′ wraps (SDK 2.x Server listing the 50-tool corpus + bench_noop) served bare by createMcpHandler; W0′'s bare comparison`,
          W0: `W0′ ${NOT_JUDGED}: MCPack wrap mode, mcpack(server, config) over B1w′'s server, behind the same edge, token, OIDC verifier and role mapping as G0′`,
        },
        layers: { L1: 'in process: the client fetch goes straight into the fetch face' },
        workloads: { W1: `direct tools/call of bench_noop, ${W1_ARG_BYTES}-byte arguments, ~50-byte text result` },
        session: sessionAtEnd,
        es256VerifyMs,
        cells,
        wrap: { note, W0_minus_B1w: vsB1w, W0_minus_B1: vsB1 },
        runs,
      };
      writeFileSync(WRAP_REPORT_URL, guardedReportText(wrapOut));
      const wrapLine = (label: string, byConc: Record<string, Paired>): string =>
        `${label}: ` +
        WRAP_CONC.map((c) => `N=${c}: HL ${byConc[c]!.hodgesLehmannMs} ms (${ciText(byConc[c]!)})`).join('; ');
      console.log(
        JSON.stringify(
          {
            quick: QUICK,
            mode: `wrap ${NOT_JUDGED}`,
            method: METHOD,
            protocol: PROTOCOL,
            es256VerifyMs,
            cells: cellsText,
            wrap:
              `${NOT_JUDGED} ` +
              wrapLine('W0′ − B1w′ p99', vsB1w) +
              '; ' +
              wrapLine('W0′ − B1′ p99', vsB1) +
              (QUICK ? ' (quick run: smoke only)' : ''),
            runsWallMs,
          },
          null,
          1,
        ),
      );
      console.log(`client transport: ${CLIENT_TRANSPORT}`);
      console.log(`Report written to ${session.report}`);
      return;
    }

    // ── The ADR-002 line 1 verdict (W1, L1, N = 1 and 32) ──
    const judged = Object.fromEntries(
      JUDGED_CONC.map((c) => [c, paired(runs, { workload: 'W1', layer: 'L1', conc: c }, 'B1', 'G0', LIMITS[c]!)]),
    );
    const n1 = judged[1]!;
    const n32 = judged[32]!;
    const legacyAdded = (workload: 'W1' | 'W1c', layer: 'L1' | 'L2', c: number): number =>
      r3(cells[cellKey(workload, layer, 'G0', c)]!.p99Median - cells[cellKey('W1', layer, 'B1', c)]!.p99Median);
    const acceptance = {
      rule:
        'ADR-002 line 1 (16-THRESHOLDS.md §4.6 line 1): G0′ − B1′ p99 ≤ 1 ms at N=1 and ≤ 2 ms at N=32, W1, L1; ' +
        'PASS only if the upper bound of the 95% CI of the Hodges–Lehmann paired difference is within the limit',
      method: METHOD,
      counts: !QUICK,
      ...(QUICK ? { note: 'quick run: smoke test only; its numbers do not count for acceptance (F-15)' } : {}),
      line1_nonDurable: {
        N1: n1,
        N32: n32,
        pass: n1.pass === true && n32.pass === true,
      },
      legacy: {
        note: 'legacy, not judged: the accepted 17-15 statistic, median of run p99s, G0′ − B1′',
        addedP99ByConc: Object.fromEntries(CONC.map((c) => [c, legacyAdded('W1', 'L1', c)])),
      },
      context: {
        note: 'reported, not judged',
        W1_L1_pairedByConc: Object.fromEntries(
          CONC.filter((c) => !JUDGED_CONC.includes(c)).map((c) => [c, paired(runs, { workload: 'W1', layer: 'L1', conc: c }, 'B1', 'G0')]),
        ),
        W1c_viaCallTool_addedP99ByConc: Object.fromEntries(contextConc.map((c) => [c, legacyAdded('W1c', 'L1', c)])),
        L2_loopbackHttp_pairedByConc: Object.fromEntries(
          contextConc.map((c) => [c, paired(runs, { workload: 'W1', layer: 'L2', conc: c }, 'B1', 'G0')]),
        ),
      },
    };

    const out = {
      quick: QUICK,
      method: METHOD,
      variants: {
        B1: "B1′: bare SDK 2.x, createMcpHandler(() => new Server(...)) listing bench_noop",
        G0: 'G0′: MCPack createMCPackServer (50-tool corpus + bench_noop) behind its edge: ES256 verification, identity, role mapping, gate',
      },
      layers: {
        L1: 'in process: the client fetch goes straight into the fetch face (judged at N=1 and 32)',
        L2: 'loopback node:http server; MCPack through its full Node edge (context)',
      },
      workloads: {
        W1: `direct tools/call of bench_noop, ${W1_ARG_BYTES}-byte arguments, ~50-byte text result`,
        W1c: 'the same call through call_tool (context)',
      },
      session: sessionAtEnd,
      es256VerifyMs,
      cells,
      acceptance,
      runs,
    };
    writeFileSync(REPORT_URL, guardedReportText(out));

    const verdict = (c: number, p: Paired): string =>
      `N=${c}: added p99 = ${p.hodgesLehmannMs} ms (${ciText(p)}; limit ${String(p.limitMs)} ms) ${p.pass ? 'PASS' : 'FAIL'}`;
    console.log(
      JSON.stringify(
        {
          quick: QUICK,
          method: METHOD,
          protocol: PROTOCOL,
          es256VerifyMs,
          cells: cellsText,
          line1: `${verdict(1, n1)}; ${verdict(32, n32)}` + (QUICK ? ' (quick run: does not count)' : ''),
          legacy: `legacy, not judged: median-of-p99 added: N=1: ${n1.legacy.addedP99Ms} ms; N=32: ${n32.legacy.addedP99Ms} ms`,
          runsWallMs,
        },
        null,
        1,
      ),
    );
    console.log(`client transport: ${CLIENT_TRANSPORT}`);
    console.log(`Report written to ${session.report}`);
  } finally {
    await issuers?.close();
  }
}

// ─── Gated mode (18-19) ─────────────────────────────────────────────────────

/** Gated mode: B1′, G0′, Gp′ by the board method; returns the exit code (1 when a verdict of Gp′ or G0′ fails). */
async function gatedMain(execArgv: readonly string[]): Promise<number> {
  const plan = gatedPlan({ reps: REPS, conc: GATED_CONC });
  const session = {
    startedAt: new Date().toISOString(),
    mode: 'gated',
    protocolRequired: PROTOCOL,
    quick: QUICK,
    method: METHOD,
    limitsProfile: LIMITS_PROFILE,
    node: process.version,
    os: `${osType()} ${release()}`,
    arch: arch(),
    cpu: { model: cpus()[0]?.model ?? 'unknown', logicalCores: cpus().length },
    mcpack: packageVersion('package.json'),
    machineAtStart: machineConditions(),
    clientTransport: CLIENT_TRANSPORT_SESSION,
    reps: REPS,
    conc: GATED_CONC,
    warm: WARM,
    measured: MEASURED,
    stubDelayMs: STUB_DELAY_MS,
    plannedRuns: plan.length,
  };
  console.error('session', session);

  let issuers: IssuerServer | undefined;
  try {
    issuers = await startIssuerServer();
    const issuer: TestIssuer = issuers.addIssuer('bench');
    const runs: RunRecord[] = [];
    const tRuns = performance.now();
    for (const [seq, key] of plan.entries()) {
      const identity =
        key.variant === 'B1' ? {} : { identity: { issuerUrl: issuer.issuer, token: issuer.mint({}, { aud: ENDPOINT, ttlSeconds: TOKEN_TTL_SECONDS }) } };
      const gated = key.variant === GATED_VARIANT;
      // The gated key names a variant and workload the ungated types do not list; the child check compares them as given.
      const spec = { ...key, warm: WARM, measured: MEASURED, ...identity, ...(gated ? { stubDelayMs: STUB_DELAY_MS } : {}) } as unknown as RunSpec;
      const run = await runChild(spec, seq, execArgv, gated ? GATED_CHILD_PATH : CHILD_PATH);
      runs.push(run);
      console.error(
        `[${seq + 1}/${plan.length}] rep ${run.rep} N=${run.conc} ${run.workload}/${run.layer}/${run.variant}: ` +
          `p50 ${run.p50} p99 ${run.p99} ms, ${run.throughputPerSec}/s [${run.protocol}] (process ${run.processWallMs} ms)` + eldNote(run),
      );
    }
    if (!runs.every((run) => run.protocol === PROTOCOL)) {
      throw new EraError(`latency-v2: a run negotiated another era than ${PROTOCOL}; aborting the whole report (F-7)`);
    }
    const p99s = (variant: string, conc: number): number[] => {
      const rs = runs.filter((r) => (r.variant as string) === variant && r.conc === conc).sort((a, b) => a.rep - b.rep);
      if (rs.length !== REPS || rs.some((r, i) => r.rep !== i)) {
        throw new Error(`latency-v2: ${variant} at N=${conc} has ${rs.length} runs, expected ${REPS} paired by repetition`);
      }
      return rs.map((r) => r.p99);
    };
    const describe = (v: GatedVerdict) => ({
      n: v.summary.n,
      differences: v.summary.differences.map(r3),
      hodgesLehmannMs: r3(v.summary.hodgesLehmann),
      ci95: v.summary.ci.bounded ? { lower: r3(v.summary.ci.lower!), upper: r3(v.summary.ci.upper!) } : 'unbounded at this n',
      limitMs: v.limitMs,
      blocking: true,
      verdict: !v.judged && QUICK ? 'not judged (quick run, CI unbounded)' : v.pass ? 'PASS' : 'FAIL',
    });
    // Gp′ and G0′ both block (ADR-002 decision 6), each against its own limit in the chosen profile.
    const judgement = judgeGated(LIMITS_PROFILE, p99s, QUICK);
    const gatedVerdicts = judgement.verdicts[GATED_VARIANT];
    const ungatedVerdicts = judgement.verdicts.G0;
    const limitsMs = (variant: JudgedVariant) => Object.fromEntries(GATED_CONC.map((c) => [`N=${c}`, gatedLimit(LIMITS_PROFILE, variant, c)]));
    const cells = Object.fromEntries(
      ['B1', 'G0', GATED_VARIANT].flatMap((v) =>
        GATED_CONC.map((c) => {
          const xs = p99s(v, c);
          return [`${v}@${c}`, { p99Median: median(xs), p99Min: Math.min(...xs), p99Max: Math.max(...xs) }];
        }),
      ),
    );
    const exitCode = judgement.exitCode;
    const out = {
      quick: QUICK,
      mode: 'gated',
      method: METHOD,
      protocol: PROTOCOL,
      rule:
        'PASS only if the upper bound of the exact Wilcoxon 95% CI of the Hodges–Lehmann paired p99 difference ' +
        `(variant − B1′, W1/Wg, L1) is within the ${LIMITS_PROFILE} limit for that variant and N; ` +
        'Gp′ and G0′ both block (a FAIL of either exits 1)',
      limits: {
        profile: LIMITS_PROFILE,
        about: LIMITS_PROFILE_ABOUT[LIMITS_PROFILE],
        decision: LIMITS_DECISION,
        Gp_ms: limitsMs(GATED_VARIANT),
        G0_ms: limitsMs('G0'),
        blocking: ['Gp′', 'G0′'],
      },
      ...(QUICK ? { note: 'quick run: smoke test only; its numbers do not count (F-15)' } : {}),
      session: { ...session, finishedAt: new Date().toISOString(), machineAtEnd: machineConditions(), runsWallMs: Math.round(performance.now() - tRuns) },
      cells,
      gated_Gp_minus_B1: Object.fromEntries(gatedVerdicts.map((v) => [`N=${v.conc}`, describe(v)])),
      ungated_W1_G0_minus_B1: Object.fromEntries(ungatedVerdicts.map((v) => [`N=${v.conc}`, describe(v)])),
      exitCode,
    };
    console.log(guardedReportText(out));
    const line = (label: string, vs: readonly GatedVerdict[]): string =>
      `${label}: ` +
      vs
        .map((v) => {
          const d = describe(v);
          const ci = typeof d.ci95 === 'string' ? d.ci95 : `95% CI ${d.ci95.lower}–${d.ci95.upper}`;
          return `N=${v.conc}: HL ${d.hodgesLehmannMs} ms (${ci}; limit ${v.limitMs} ms) ${d.verdict}`;
        })
        .join('; ');
    console.log(`client transport: ${CLIENT_TRANSPORT}`);
    console.log(line(`gated Gp′ − B1′ (blocking, ${LIMITS_PROFILE} limits)`, gatedVerdicts));
    console.log(line(`ungated W1 G0′ − B1′ (blocking, ${LIMITS_PROFILE} limits)`, ungatedVerdicts));
    return exitCode;
  } finally {
    await issuers?.close();
  }
}

// ─── Durable mode (19-16) ───────────────────────────────────────────────────

/** The board method's Node (18-LC, D-18-47): a judged board run uses it; others say so in the report. */
const BOARD_NODE = 'v22.23.3';

/** What the report keeps of a durable run's `metrics().journal` (read after the loop). */
interface JournalSummary {
  readonly flushes: number;
  readonly flushP99Ms: number;
  readonly lockWaitP99Ms: number;
  readonly durableWaitP99Ms: number;
  readonly durableTimeouts: number;
  readonly conflicts: { readonly version: number; readonly crossCopy: number };
  readonly probeFsyncP99Ms: number | null;
}

/** A durable session's run (B1′, G0′d or Gp′d), rebuilt from validated fields only. */
interface DurableRun {
  readonly seq: number;
  readonly rep: number;
  readonly variant: 'B1' | DurableVariant | CheckedVariant;
  readonly workload: string;
  readonly conc: number;
  readonly p50: number;
  readonly p99: number;
  readonly p999: number;
  readonly max: number;
  readonly throughputPerSec: number;
  readonly processWallMs: number;
  readonly loadAvg1m: number;
  /** 19-16 prep: the run's event-loop delay maximum (ms); reported, never judged. */
  readonly eldMaxMs: number | null;
  readonly driftPpm: number;
  readonly fsyncStubMs: number;
  /** `ci` only: the write stub (self-test) and the run's disk fsync p99. */
  readonly writeStubMs?: number;
  readonly diskFsyncP99Ms?: number;
  /** `ci` only: the run's timed journal `fsync`s per call. */
  readonly fsyncsPerCall?: number;
  readonly journal: JournalSummary | null;
  readonly flushesPerCall: number | null;
}

const isRecordValue = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function finite(x: unknown, what: string): number {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(`latency-v2: ${what} is ${JSON.stringify(x) ?? String(x)}, not a finite number; aborting the whole report`);
  return x;
}

/** A child's clock drift, checked and rebuilt. */
function readDrift(raw: unknown, label: string): RunClock {
  if (!isRecordValue(raw)) throw new Error(`latency-v2: ${label} reported no clock drift; aborting the whole report`);
  return { wallMs: finite(raw.wallMs, `${label} drift.wallMs`), monoMs: finite(raw.monoMs, `${label} drift.monoMs`), ppm: finite(raw.ppm, `${label} drift.ppm`) };
}

/** A child's `metrics().journal`, checked and rebuilt; a journal not in state `ok` aborts the report. */
function readJournal(raw: unknown, label: string): JournalSummary {
  if (!isRecordValue(raw)) throw new Error(`latency-v2: ${label} reported no journal metrics; aborting the whole report`);
  if (raw.state !== 'ok') throw new Error(`latency-v2: ${label}'s journal is ${JSON.stringify(raw.state)}, not "ok"; aborting the whole report`);
  const conflicts = isRecordValue(raw.conflicts) ? raw.conflicts : {};
  return {
    flushes: finite(raw.flushes, `${label} journal.flushes`),
    flushP99Ms: finite(raw.flushP99Ms, `${label} journal.flushP99Ms`),
    lockWaitP99Ms: finite(raw.lockWaitP99Ms, `${label} journal.lockWaitP99Ms`),
    durableWaitP99Ms: finite(raw.durableWaitP99Ms, `${label} journal.durableWaitP99Ms`),
    durableTimeouts: finite(raw.durableTimeouts, `${label} journal.durableTimeouts`),
    conflicts: { version: finite(conflicts.version, `${label} journal.conflicts.version`), crossCopy: finite(conflicts.crossCopy, `${label} journal.conflicts.crossCopy`) },
    probeFsyncP99Ms: isRecordValue(raw.fsyncProbe) ? finite(raw.fsyncProbe.p99Ms, `${label} journal.fsyncProbe.p99Ms`) : null,
  };
}

/** The miss catch-up probe's result, checked and rebuilt. */
function readStatProbe(raw: unknown, label: string): StatProbeResult {
  if (!isRecordValue(raw) || !isRecordValue(raw.journalStats) || !isRecordValue(raw.statUs)) {
    throw new Error(`latency-v2: ${label} sent no stat probe result; aborting the whole report`);
  }
  const s = raw.journalStats;
  const t = raw.statUs;
  return {
    calls: finite(raw.calls, `${label} statProbe.calls`),
    flushes: finite(raw.flushes, `${label} statProbe.flushes`),
    journalStats: {
      get: finite(s.get, `${label} statProbe.get`),
      scan: finite(s.scan, `${label} statProbe.scan`),
      beforeLock: finite(s.beforeLock, `${label} statProbe.beforeLock`),
      locked: finite(s.locked, `${label} statProbe.locked`),
      other: finite(s.other, `${label} statProbe.other`),
    },
    quarantineStats: finite(raw.quarantineStats, `${label} statProbe.quarantineStats`),
    statUs: {
      n: finite(t.n, `${label} statUs.n`),
      p50: finite(t.p50, `${label} statUs.p50`),
      p99: finite(t.p99, `${label} statUs.p99`),
      max: finite(t.max, `${label} statUs.max`),
      mean: finite(t.mean, `${label} statUs.mean`),
    },
    missStatsPerCall: finite(raw.missStatsPerCall, `${label} missStatsPerCall`),
    missStatUsPerCall: finite(raw.missStatUsPerCall, `${label} missStatUsPerCall`),
    flushStatsPerFlush: finite(raw.flushStatsPerFlush, `${label} flushStatsPerFlush`),
  };
}

const hlCi = (s: PairedSummary | null): string =>
  s === null
    ? 'none'
    : `${r3(s.hodgesLehmann)} [${s.ci.bounded ? `${r3(s.ci.lower!)}, ${r3(s.ci.upper!)}` : `unbounded at n=${s.n}`}]`;

const medianOrNull = (xs: readonly number[]): number | null => (xs.length === 0 ? null : r3(median(xs)));

/**
 * Durable mode: B1′, G0′d and Gp′d by the board method against the durable
 * limits (Q4 (a)), plus the copies cells (reported) and the miss catch-up
 * probe; returns the exit code (1 when a durable verdict fails or a full run
 * can't be judged).
 */
async function durableMain(execArgv: readonly string[]): Promise<number> {
  const parent = resolve(dirArg ?? tmpdir());
  // LD-2: refused before any run (the parent, then the session's own folder).
  await checkDurableDirectory(parent);
  const sessionDir = mkdtempSync(join(parent, 'mcpack-ld-'));
  let issuers: IssuerServer | undefined;
  try {
    const directory = await checkDurableDirectory(sessionDir);
    const samples = QUICK ? QUICK_REFERENCE_SAMPLES : REFERENCE_SAMPLES;
    const opener = QUICK ? OPENER_QUICK : OPENER_FULL;
    // 21C: the checked cell runs every repetition when it is judged (`board`), and as the copies cells' repetitions under `ci`.
    const everyRep = Array.from({ length: REPS }, (_, i) => i);
    const checkedReps = LIMITS_PROFILE === 'ci' ? BUSY_IDLE_REPS.filter((r) => r < REPS) : everyRep;
    const plan = durableSessionPlan({ reps: REPS, conc: DURABLE_CONC, copies: COPIES, checkedReps });
    // The miss catch-up probe is a measurement: a self-test run with the stub skips it.
    const probeRuns = STUB_BEYOND_LIMIT_MS > 0 ? 0 : DURABLE_VARIANTS.length * DURABLE_CONC.length;
    const session = {
      startedAt: new Date().toISOString(),
      mode: 'durable',
      protocolRequired: PROTOCOL,
      quick: QUICK,
      method: METHOD,
      limitsProfile: LIMITS_PROFILE,
      node: process.version,
      os: `${osType()} ${release()}`,
      arch: arch(),
      cpu: { model: cpus()[0]?.model ?? 'unknown', logicalCores: cpus().length },
      mcpack: packageVersion('package.json'),
      machineAtStart: machineConditions(),
      clientTransport: CLIENT_TRANSPORT_SESSION,
      reps: REPS,
      conc: DURABLE_CONC,
      warm: WARM,
      measured: MEASURED,
      copies: COPIES
        ? {
            twoCopy: 'two copies of one G0′d deployment on one journal, N/2 closed-loop workers each (1 + 1 at N=1), every repetition',
            oneBusyOneIdle: { reps: BUSY_IDLE_REPS.filter((r) => r < REPS), busyWorkers: BUSY_WORKERS, opener },
          }
        : 'skipped (--no-copies)',
      checkedAnswers: {
        workload: 'G0′d’s with bench_noop labelled and an engine whose response hook returns at once; all calls are one person’s, so their turns at the session are in the figure',
        reps: checkedReps,
        judged: LIMITS_PROFILE === 'ci' ? 'no: reported' : 'yes: G0′d’s limit plus 2 × fsync_p99',
      },
      fsyncReferenceSamples: samples,
      directory: { filesystem: directory.name, statfsType: directory.type, path: 'not recorded' },
      ...(STUB_BEYOND_LIMIT_MS > 0
        ? {
            stubBeyondLimitMs: STUB_BEYOND_LIMIT_MS,
            stubNote: `self-test (LD-4): every journal ${LIMITS_PROFILE === 'ci' ? 'write of G0′d keeps the main thread busy' : 'fsync of G0′d waits'} its run’s limit plus this (Gp′d runs unstubbed); not a measurement of MCPack`,
          }
        : {}),
      plannedRuns: plan.length + probeRuns,
      ...(LIMITS_PROFILE === 'board' && !QUICK && process.version !== BOARD_NODE
        ? { nodeNote: `the board method runs Node ${BOARD_NODE}; this run used ${process.version}` }
        : {}),
    };
    console.error('session', session);
    const before: FsyncReference = await fsyncReference(sessionDir, samples);
    console.error('fsync reference before the session (ms)', before);

    issuers = await startIssuerServer();
    const issuer: TestIssuer = issuers.addIssuer('bench');
    const identityFor = (): { issuerUrl: string; token: string } => ({
      issuerUrl: issuer.issuer,
      token: issuer.mint({}, { aud: ENDPOINT, ttlSeconds: TOKEN_TTL_SECONDS }),
    });
    // LD-4 stubs G0′d only (CTO decision 3): Gp′d's stub wiring (durableDeployment) and verdict path are the same code.
    const stubFor = (variant: DurableVariant, conc: number): number =>
      STUB_BEYOND_LIMIT_MS > 0 && variant === 'G0d' ? r3(stubDelayBeyondLimit(LIMITS_PROFILE, variant, conc, before.p99Ms, STUB_BEYOND_LIMIT_MS)) : 0;
    // A hung child's allowance grows with the disk: up to four fsyncs and the stub per call, beyond the usual one.
    const durableTimeoutMs = (stubMs: number): number => childTimeoutMs(WARM, MEASURED) + Math.ceil((WARM + MEASURED) * (stubMs + 4 * before.p99Ms));
    const copiesTimeoutMs = durableTimeoutMs(0) + (opener.warm + opener.target) * opener.intervalMs;

    const runs: DurableRun[] = [];
    const probes: { variant: DurableVariant; conc: number; p99: number; probe: StatProbeResult }[] = [];
    /** Option B (19-16): refused durable runs, by cell; and refused probe runs (reported). */
    type Refused = { seq: number; rep: number; variant: DurableVariant; conc: number; refusal: EnvironmentRefusal };
    const checkedRefusals: (Omit<Refused, 'variant'> & { variant: CheckedVariant })[] = [];
    const refusals: Refused[] = [];
    const probeRefusals: Refused[] = [];
    /** One single-copy run: B1′, or G0′d, Gp′d or G0′h over a journal in its own folder (removed after). */
    const single = async (
      key: { readonly variant: 'B1' | DurableVariant | CheckedVariant; readonly conc: number; readonly rep: number },
      seq: number,
      statProbe: boolean,
    ): Promise<{ run: DurableRun; probe: StatProbeResult | null } | { run: null; refusal: EnvironmentRefusal }> => {
      const loadAvg1m = runConditions().loadAvg1m;
      let raw: unknown;
      const keep = { raw: (parsed: unknown) => (raw = parsed) };
      if (key.variant === 'B1') {
        const spec: RunSpec = { workload: 'W1', layer: 'L1', variant: 'B1', conc: key.conc, rep: key.rep, warm: WARM, measured: MEASURED, clock: true };
        const r = await runChild(spec, seq, execArgv, CHILD_PATH, keep);
        const drift = readDrift((raw as Record<string, unknown>).drift, runLabel(spec));
        return { run: { ...pick(r, seq, loadAvg1m), variant: 'B1', driftPpm: drift.ppm, fsyncStubMs: 0, journal: null, flushesPerCall: null }, probe: null };
      }
      const runDir = join(sessionDir, `run-${seq}`);
      mkdirSync(runDir, { mode: 0o700 });
      try {
        const stubMs = statProbe || key.variant === CHECKED_VARIANT ? 0 : stubFor(key.variant, key.conc);
        const ci = LIMITS_PROFILE === 'ci';
        const { fsyncStubMs, writeStubMs } = selfTestStubs(LIMITS_PROFILE, stubMs);
        const spec: DurableRunSpec = {
          workload: key.variant === 'Gpd' ? 'Wg' : 'W1',
          layer: 'L1',
          variant: key.variant,
          conc: key.conc,
          rep: key.rep,
          warm: WARM,
          measured: MEASURED,
          identity: identityFor(),
          durable: { dir: runDir, fsyncStubMs, statProbe, ...(ci ? { timeDisk: true } : {}), ...(writeStubMs === undefined ? {} : { writeStubMs }) },
        };
        const asRun = spec as unknown as RunSpec;
        let r: RunRecord;
        try {
          r = await runChild(asRun, seq, execArgv, CHILD_PATH, { ...keep, timeoutMs: durableTimeoutMs(stubMs), environment: true });
        } catch (error: unknown) {
          if (error instanceof EnvironmentRefusalError) return { run: null, refusal: error.refusal };
          throw error;
        }
        const label = runLabel(asRun);
        const fields = raw as Record<string, unknown>;
        const journal = readJournal(fields.journal, label);
        const drift = readDrift(fields.drift, label);
        return {
          run: {
            ...pick(r, seq, loadAvg1m),
            variant: key.variant,
            driftPpm: drift.ppm,
            fsyncStubMs,
            ...(writeStubMs === undefined ? {} : { writeStubMs }),
            ...(ci
              ? {
                  diskFsyncP99Ms: finite(fields.diskFsyncP99Ms, `${label} diskFsyncP99Ms`),
                  fsyncsPerCall: r3(finite(fields.diskFsyncs, `${label} diskFsyncs`) / (WARM + MEASURED)),
                }
              : {}),
            journal,
            flushesPerCall: r3(journal.flushes / (WARM + MEASURED)),
          },
          probe: statProbe ? readStatProbe(fields.statProbe, label) : null,
        };
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    };

    const twoCopyRuns: (TwoCopyRun & { seq: number; processWallMs: number; loadAvg1m: number })[] = [];
    const busyIdleRuns: (BusyIdleRun & { seq: number; processWallMs: number; loadAvg1m: number })[] = [];
    /** One run with copies: every copy a process on one journal in the run's folder (removed after). */
    const withCopies = async (specs: (runDir: string, manifest: CopySpec['manifest'], keys: CopySpec['keys']) => CopySpec[], seq: number, label: string, idle?: number) => {
      const runDir = join(sessionDir, `run-${seq}`);
      mkdirSync(runDir, { mode: 0o700 });
      try {
        const manifest = writeBenchManifest(runDir, 'latency-g0d', noPlanTools(), null);
        const keys = keysToText(randomDeploymentKeys());
        const t0 = performance.now();
        const placed = specs(runDir, manifest, keys).map((spec) => ({ ...spec, clientTransport: CLIENT_TRANSPORT }));
        const results = await runCopies({ execArgv, env: childEnv(), cwd: REPO_ROOT, specs: placed, phaseTimeoutMs: copiesTimeoutMs, label });
        const processWallMs = Math.round(performance.now() - t0);
        for (const r of results) readJournal(r.journal, `${label} copy ${r.index}`);
        // Refusals the journal's durable-wait timeouts explain are part of the reported cost (D-19-11); any other is an error.
        const unexplained = unexplainedRefusals(results);
        if (unexplained.length > 0) throw new Error(`latency-v2: ${label}: ${unexplained.join('; ')}; aborting the whole report`);
        const analysis = await analyseCopies(results, idle);
        if (results.length > 1 && new Set(analysis.writers).size !== results.length) {
          throw new Error(`latency-v2: ${label}: the copies opened writers ${analysis.writers.join(', ')}, not one each on one journal; aborting the whole report`);
        }
        return { analysis, processWallMs };
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    };

    const tRuns = performance.now();
    const total = plan.length + probeRuns;
    for (const [seq, step] of plan.entries()) {
      const tag = `[${seq + 1}/${total}] rep ${step.rep}`;
      if (step.kind === 'single' || step.kind === 'checked') {
        const outcome = await single(step, seq, false);
        if (outcome.run === null) {
          // Option B: the cell is invalid: environment; the session goes on.
          const variant = step.variant as DurableVariant | CheckedVariant;
          const refused = { seq, rep: step.rep, conc: step.conc, refusal: outcome.refusal };
          if (variant === CHECKED_VARIANT) checkedRefusals.push({ ...refused, variant });
          else refusals.push({ ...refused, variant });
          console.error(`${tag} ${environmentLine(`${labelOf(variant)} N=${step.conc}`, step.rep, outcome.refusal)}`);
          continue;
        }
        const run = outcome.run;
        runs.push(run);
        console.error(
          `${tag} N=${run.conc} ${run.workload}/L1/${labelOf(run.variant)}: p50 ${run.p50} p99 ${run.p99} ms, ` +
            `${run.throughputPerSec}/s (process ${run.processWallMs} ms)` +
            (run.journal === null ? '' : `, ${run.flushesPerCall} flushes a call${run.fsyncsPerCall === undefined ? '' : `, ${run.fsyncsPerCall} fsyncs a call`}, flush p99 ${run.journal.flushP99Ms} ms`) +
            eldNote(run) +
            (run.diskFsyncP99Ms === undefined ? '' : `, disk fsync p99 ${run.diskFsyncP99Ms} ms`) +
            (run.fsyncStubMs > 0 ? ` [stub ${run.fsyncStubMs} ms per fsync]` : '') +
            (run.writeStubMs === undefined ? '' : ` [stub ${run.writeStubMs} ms per write]`),
        );
        continue;
      }
      const loadAvg1m = runConditions().loadAvg1m;
      if (step.kind === 'two-copy') {
        const each = step.conc === 1 ? 1 : step.conc / 2;
        const label = `two-copy N=${step.conc} rep ${step.rep}`;
        const { analysis, processWallMs } = await withCopies(
          (dir, manifest, keys) =>
            [0, 1].map((index) => ({ index, dir, manifest, keys, identity: identityFor(), closedWorkers: each, closedWarm: WARM, closedTarget: MEASURED / 2, opener: null })),
          seq,
          label,
        );
        twoCopyRuns.push({ rep: step.rep, conc: step.conc, analysis, seq, processWallMs, loadAvg1m });
        console.error(
          `${tag} ${label} (reported): pooled p99 ${analysis.e2e?.p99} ms; lock wait p99 ${analysis.lockWait?.p99} ms, ` +
            `handoff p99 ${analysis.handoff?.p99 ?? 'none'} ms, hold p99 ${analysis.hold?.p99} ms; writers ${analysis.writers.join(', ')}` +
            `; ${analysis.refused} calls refused (durable-wait timeout, ${analysis.durableTimeouts} in the journals) (${processWallMs} ms)`,
        );
      } else {
        const label = `one-busy-one-idle ${step.form} rep ${step.rep}`;
        const { analysis, processWallMs } = await withCopies(
          (dir, manifest, keys) =>
            step.form === 'one-copy'
              ? [{ index: 0, dir, manifest, keys, identity: identityFor(), closedWorkers: BUSY_WORKERS, closedWarm: WARM, closedTarget: null, opener }]
              : [
                  { index: 0, dir, manifest, keys, identity: identityFor(), closedWorkers: BUSY_WORKERS, closedWarm: WARM, closedTarget: null, opener: null },
                  { index: 1, dir, manifest, keys, identity: identityFor(), closedWorkers: 0, closedWarm: 0, closedTarget: null, opener },
                ],
          seq,
          label,
          step.form === 'two-copies' ? 1 : undefined,
        );
        busyIdleRuns.push({ rep: step.rep, form: step.form, analysis, seq, processWallMs, loadAvg1m });
        console.error(
          `${tag} ${label} (reported): 100 ms caller p99 ${analysis.open?.p99} ms, longest ${analysis.longestOpenMs} ms; ` +
            `lock wait p99 ${analysis.lockWait?.p99} ms, overtakes p99 ${analysis.overtakes?.p99 ?? 'none'}; hold p99 ${analysis.hold?.p99} ms` +
            `; ${analysis.refused} calls refused (durable-wait timeout, ${analysis.durableTimeouts} in the journals) (${processWallMs} ms)`,
        );
      }
    }
    // 19-08's miss catch-up: one instrumented run per durable variant and N, after the repetitions (reported, never paired).
    for (const variant of probeRuns === 0 ? [] : DURABLE_VARIANTS) {
      for (const conc of DURABLE_CONC) {
        const seq = plan.length + probes.length;
        const outcome = await single({ variant, conc, rep: 0 }, seq, true);
        if (outcome.run === null) {
          // A reported run: its refusal is recorded and changes no exit code.
          probeRefusals.push({ seq, rep: 0, variant, conc, refusal: outcome.refusal });
          console.error(`[${seq + 1}/${total}] miss catch-up probe (reported) ${environmentLine(`${DURABLE_LABEL[variant]} N=${conc}`, 0, outcome.refusal)}`);
          continue;
        }
        const probe = outcome.probe!;
        probes.push({ variant, conc, p99: outcome.run.p99, probe });
        console.error(
          `[${seq + 1}/${total}] miss catch-up probe ${DURABLE_LABEL[variant]} N=${conc} (reported): ${probe.missStatsPerCall} get-stats a call, ` +
            `stat p50 ${probe.statUs.p50} µs, p99 ${probe.statUs.p99} µs; ${probe.flushStatsPerFlush} stats a flush`,
        );
      }
    }
    const runsWallMs = Math.round(performance.now() - tRuns);
    const after: FsyncReference = await fsyncReference(sessionDir, samples);
    console.error('fsync reference after the session (ms)', after);

    // ── Verdicts (both durable variants block) ──
    const fsyncP99Ms = sessionFsyncP99([before, after]);
    const judgeability = durableJudgeability({ quick: QUICK, references: [before, after] });
    const p99s = (variant: 'B1' | DurableVariant, conc: number): number[] => {
      const rs = runs.filter((r) => r.variant === variant && r.conc === conc).sort((a, b) => a.rep - b.rep);
      if (rs.length !== REPS || rs.some((r, i) => r.rep !== i)) {
        throw new Error(`latency-v2: ${variant} at N=${conc} has ${rs.length} runs, expected ${REPS} paired by repetition`);
      }
      return rs.map((r) => r.p99);
    };
    const invalid = new Map<string, string>();
    for (const r of refusals) {
      const key = durableCellKey(r.variant, r.conc);
      const line = environmentLine(`${DURABLE_LABEL[r.variant]} N=${r.conc}`, r.rep, r.refusal);
      invalid.set(key, invalid.has(key) ? `${invalid.get(key)!}; ${line}` : line);
    }
    const runsOf = (variant: 'B1' | DurableVariant, conc: number) => runs.filter((r) => r.variant === variant && r.conc === conc).sort((a, b) => a.rep - b.rep);
    const judgement = judgeDurable(LIMITS_PROFILE, fsyncP99Ms, p99s, judgeability, QUICK, invalid, runsOf);
    const ciProfile = LIMITS_PROFILE === 'ci';
    const cellOfVerdict = (variant: DurableVariant, conc: number): DurableCell => judgement.verdicts[variant].find((v) => v.conc === conc)!;
    const twoCopy: TwoCopyCell[] = COPIES
      ? DURABLE_CONC.map((conc) =>
          twoCopyCell({
            conc,
            runs: twoCopyRuns,
            oneCopy: invalid.has(durableCellKey('G0d', conc)) ? null : p99s('G0d', conc),
            b1: p99s('B1', conc),
            fsyncP99Ms,
            oneCopyLineMs: cellOfVerdict('G0d', conc).limitMs,
            reps: REPS,
          }),
        )
      : [];
    const busyIdle = busyIdleRuns.length > 0 ? busyIdleCell(busyIdleRuns) : null;
    // 21C: the checked cell, per N against the same repetitions of B1′. Judged under `board` only.
    const checked = DURABLE_CONC.map((conc) => {
      const own = runs.filter((r) => r.variant === CHECKED_VARIANT && r.conc === conc).sort((a, b) => a.rep - b.rep);
      const refused = checkedRefusals.filter((r) => r.conc === conc);
      const base = p99s('B1', conc);
      const complete = own.length === checkedReps.length;
      if (!complete && refused.length === 0) throw new Error(`latency-v2: ${CHECKED_LABEL} at N=${conc} has ${own.length} runs, expected ${checkedReps.length}`);
      const verdict = complete ? checkedVerdict(LIMITS_PROFILE, conc, fsyncP99Ms, checkedReps.map((r) => base[r]!), own.map((r) => r.p99), judgeability) : null;
      return { conc, runs: own, verdict, refused };
    });
    const exitCode = checkedExitCode(
      LIMITS_PROFILE,
      judgement.exitCode,
      checked.flatMap((c) => (c.verdict === null ? [] : [c.verdict])),
      checkedRefusals.length > 0,
      ENVIRONMENT_EXIT_CODE,
    );
    const checkedLine = (c: (typeof checked)[number]): string => {
      const all = (of: (r: DurableRun) => number | null | undefined) => c.runs.map((r) => String(of(r))).join(' ');
      const v = c.verdict;
      const hl = v === null ? 'no figure' : `HL ${r3(v.summary.hodgesLehmann)} ms (${v.summary.ci.bounded ? `95% CI ${r3(v.summary.ci.lower!)}–${r3(v.summary.ci.upper!)}` : `95% CI unbounded at n=${v.summary.n}`})`;
      const judged =
        LIMITS_PROFILE === 'ci'
          ? 'reported, not judged'
          : c.refused.length > 0
            ? 'invalid: environment'
            : `limit ${r3(v!.limitMs)} ms, ${v!.status}`;
      return (
        `checked answers ${CHECKED_LABEL} N=${c.conc} − B1′: ${hl}; ${judged}; reps ${all((r) => r.rep)} | p99 ${all((r) => r.p99)} | ` +
        `flushes a call ${all((r) => r.flushesPerCall)}${c.runs.some((r) => r.fsyncsPerCall !== undefined) ? ` | fsyncs a call ${all((r) => r.fsyncsPerCall)}` : ''}`
      );
    };

    const describe = (v: DurableCell) =>
      isInvalidCell(v)
        ? { verdict: v.status, limitMs: r3(v.limitMs), phase18LimitMs: v.baseLimitMs, fsyncP99Ms: v.fsyncP99Ms, blocking: true, note: v.note }
        : {
      n: v.summary.n,
      differences: v.summary.differences.map(r3),
      hodgesLehmannMs: r3(v.summary.hodgesLehmann),
      ci95: v.summary.ci.bounded ? { lower: r3(v.summary.ci.lower!), upper: r3(v.summary.ci.upper!) } : 'unbounded at this n',
      limitMs: r3(v.limitMs),
      phase18LimitMs: v.baseLimitMs,
      fsyncP99Ms: v.fsyncP99Ms,
      blocking: true,
      verdict: v.status,
      ...(v.flushesPerCall === undefined ? {} : { flushesPerCall: v.flushesPerCall, fsyncsPerCall: v.fsyncsPerCall, flushesPerCallLimit: v.flushesLimit }),
      ...(v.note === null ? {} : { note: v.note }),
          };
    const describeCopies = (c: TwoCopyCell) => ({
      note: 'reported, not judged (D-19-45)',
      reps: c.reps,
      pairs: c.pairs,
      twoCopies_minus_oneCopy:
        c.vsOneCopy === null
          ? 'not computed: the one-copy G0′d cell is invalid: environment'
          : { hodgesLehmannMs: r3(c.vsOneCopy.hodgesLehmann), ci95: hlCi(c.vsOneCopy) },
      twoCopies_minus_B1: { hodgesLehmannMs: r3(c.vsB1.hodgesLehmann), ci95: hlCi(c.vsB1), oneCopyLineMs: r3(c.oneCopyLineMs), withinOneCopyLine: c.withinOneCopyLine },
      tm9: {
        waitStrategy: 'I-worker (the file store’s default write lock, src/journal/wait.ts; D-19-45)',
        lineMs: r3(fsyncP99Ms / 2),
        lockWaitP99: { hl_ci: hlCi(c.lockWait.lockWait), withinHalfF: c.lockWait.lockWait?.ci.bounded ? c.lockWait.pass : null },
        handoffP99: { hl_ci: hlCi(c.handoff.handoff), withinHalfF: c.handoff.handoff?.ci.bounded ? c.handoff.pass : null },
      },
      holdP50Ms: c.holdP50Ms,
      holdP99Ms: c.holdP99Ms,
      crossCopyConflicts: c.crossCopyConflicts,
      refusedCalls: c.refusedCalls,
    });
    const oneCopyFlushP99 = medianOrNull(runs.filter((r) => r.variant === 'G0d' && r.conc === 32 && r.journal !== null).map((r) => r.journal!.flushP99Ms));
    const n32 = twoCopy.find((c) => c.conc === 32);
    const busyHoldP99 = busyIdle === null ? null : medianOrNull(busyIdle.pairs.flatMap((p) => (p.holderHoldP99Ms === null ? [] : [p.holderHoldP99Ms])));
    const ratio = (x: number | null | undefined): number | null => (x == null ? null : r3(x / fsyncP99Ms));
    const holder = {
      note:
        "19-08's carry (CTO review 2, item 5): append, fsync and release in the worker. A hold is the catch-up under the lock, the append and fsync; " +
        'past fsync_p99, the rest is the copy’s event loop (every await in the hold waits behind its JavaScript), which the idea would take off the hold',
      fsyncP99Ms,
      oneCopyN32FlushP99Ms: oneCopyFlushP99,
      twoCopyN32HoldP99Ms: n32?.holdP99Ms ?? null,
      twoCopyN32HoldOverF: ratio(n32?.holdP99Ms),
      busyHolderHoldP99Ms: busyHoldP99,
      busyHolderHoldOverF: ratio(busyHoldP99),
    };
    // Every run that finished, an invalid cell's too (its data is kept, never judged).
    const cellOf = (variant: 'B1' | DurableVariant, conc: number) => {
      const xs = runs.filter((r) => r.variant === variant && r.conc === conc).map((r) => r.p99);
      const key = variant === 'B1' ? undefined : durableCellKey(variant, conc);
      if (xs.length === 0) return { runs: 0, ...(key !== undefined && invalid.has(key) ? { status: 'invalid: environment' } : {}) };
      return {
        runs: xs.length,
        p99Median: r3(median(xs)),
        p99Min: Math.min(...xs),
        p99Max: Math.max(...xs),
        ...(key !== undefined && invalid.has(key) ? { status: 'invalid: environment' } : {}),
      };
    };
    const cells = Object.fromEntries([
      ...(['B1', ...DURABLE_VARIANTS] as const).flatMap((v) => DURABLE_CONC.map((c) => [`${v}@${c}`, cellOf(v, c)] as const)),
      ...twoCopy.map((c) => [`two-copy@${c.conc}`, { pooledP99Median: r3(median(c.pairs.map((p) => p.twoCopyP99))) }] as const),
    ]);
    const limitsMs = (variant: DurableVariant) => Object.fromEntries(judgement.verdicts[variant].map((v) => [`N=${v.conc}`, r3(v.limitMs)]));
    const allowance = ciProfile ? 'the disk’s fsync p99 during the cell’s own runs' : 'the session\'s fsync_p99';
    const out = {
      quick: QUICK,
      mode: 'durable',
      method: METHOD,
      protocol: PROTOCOL,
      rule:
        'PASS only if the upper bound of the exact Wilcoxon 95% CI of the Hodges–Lehmann paired p99 difference (variant − B1′, W1/Wg, L1) ' +
        `is within the ${LIMITS_PROFILE} durable limit: the Phase 18 limit of G0′ (for G0′d) or Gp′ (for Gp′d) at that N plus 2 × ${allowance}; ` +
        (ciProfile ? 'in a judged run a cell over its limit of flushes or journal fsyncs per call fails too; ' : '') +
        'G0′d and Gp′d both block (a FAIL of either exits 1). The copies cells are reported, never judged (D-19-45)',
      limits: {
        profile: LIMITS_PROFILE,
        about: DURABLE_PROFILE_ABOUT[LIMITS_PROFILE],
        decision: ciProfile ? `${DURABLE_LIMITS_DECISION}; ${DURABLE_CI_LIMITS_DECISION}` : DURABLE_LIMITS_DECISION,
        fsyncP99Ms,
        G0d_ms: limitsMs('G0d'),
        Gpd_ms: limitsMs('Gpd'),
        blocking: ['G0′d', 'Gp′d'],
      },
      judged: judgeability.judged,
      ...(judgeability.judged ? {} : { notJudgedBecause: judgeability.reasons }),
      fsync: { before, after, sessionP99Ms: fsyncP99Ms, rule: 'the median of the references’ p99s, one before and one after the session (ADR-002 §3, T-M9 §7)' },
      session: { ...session, finishedAt: new Date().toISOString(), machineAtEnd: machineConditions(), runsWallMs },
      cells,
      durable_G0d_minus_B1: Object.fromEntries(judgement.verdicts.G0d.map((v) => [`N=${v.conc}`, describe(v)])),
      durable_Gpd_minus_B1: Object.fromEntries(judgement.verdicts.Gpd.map((v) => [`N=${v.conc}`, describe(v)])),
      checked_G0h_minus_B1: Object.fromEntries(
        checked.map((c) => [
          `N=${c.conc}`,
          c.verdict === null || c.refused.length > 0
            ? { verdict: 'invalid: environment' }
            : { ...describe(c.verdict), blocking: LIMITS_PROFILE !== 'ci', verdict: LIMITS_PROFILE === 'ci' ? 'reported, not judged' : c.verdict.status },
        ]),
      ),
      copies: COPIES
        ? {
            note: 'reported, not judged (D-19-45)',
            twoCopy: Object.fromEntries(twoCopy.map((c) => [`N=${c.conc}`, describeCopies(c)])),
            oneBusyOneIdle: busyIdle,
            holder,
            runs: [
              ...twoCopyRuns.map(({ rep, conc, seq, processWallMs, loadAvg1m, analysis }) => ({ cell: 'two-copy', rep, conc, seq, processWallMs, loadAvg1m, ...analysis })),
              ...busyIdleRuns.map(({ rep, form, seq, processWallMs, loadAvg1m, analysis }) => ({ cell: 'one-busy-one-idle', form, rep, seq, processWallMs, loadAvg1m, ...analysis })),
            ],
          }
        : 'skipped (--no-copies)',
      environment: {
        note: 'Option B (19-16, CTO): a durable run the gate refused for a durable wait past the timeout, confirmed by its journal, makes its cell invalid: environment, never PASS',
        invalidCells: [...invalid.keys()],
        refusedRuns: refusals.map(({ seq, rep, variant, conc, refusal }) => ({ seq, rep, variant: DURABLE_LABEL[variant], conc, ...refusal })),
        refusedProbeRuns: probeRefusals.map(({ seq, variant, conc, refusal }) => ({ seq, variant: DURABLE_LABEL[variant], conc, ...refusal })),
      },
      missCatchUp: {
        note: "reported, never paired: 19-08's miss catch-up (a store read that misses catches up first: one synchronous stat when nothing is new), counted by caller in an instrumented run",
        runs: probes.map(({ variant, conc, p99, probe }) => ({ variant: DURABLE_LABEL[variant], conc, instrumentedP99Ms: p99, ...probe })),
      },
      runs,
      exitCode,
    };
    console.log(guardedReportText(out));

    // ── Rows for 19-LD-latency.md ──
    const rows: string[] = [
      '| Variant | Profile | N | F (ms) | Limit (ms) | HL (ms) | 95% CI (ms) | Verdict |',
      '|---|---|---|---|---|---|---|---|',
      ...DURABLE_VARIANTS.flatMap((variant) =>
        judgement.verdicts[variant].map((v) => {
          if (isInvalidCell(v)) {
            const why = v.note.replaceAll('invalid: environment: ', '');
            return `| ${DURABLE_LABEL[variant]} | ${LIMITS_PROFILE} | N=${v.conc} | ${v.fsyncP99Ms} | ${r3(v.limitMs)} | none | none | invalid: environment (${why}) |`;
          }
          const ci = v.summary.ci.bounded ? `${r3(v.summary.ci.lower!)}–${r3(v.summary.ci.upper!)}` : `unbounded (n=${v.summary.n})`;
          const verdict = v.status === 'not judged' ? `not judged: ${v.note ?? ''}` : v.status;
          return `| ${DURABLE_LABEL[variant]} | ${LIMITS_PROFILE} | N=${v.conc} | ${v.fsyncP99Ms} | ${r3(v.limitMs)} | ${r3(v.summary.hodgesLehmann)} | ${ci} | ${verdict} |`;
        }),
      ),
    ];
    if (COPIES) {
      rows.push(
        '',
        '| Cell | Profile | N | F (ms) | One-copy line (ms) | Two copies − B1′, HL [95% CI] (ms) | Two copies − one copy, HL [95% CI] (ms) | Lock wait p99, HL [95% CI] (ms) | Handoff p99, HL [95% CI] (ms) | ½F (ms) | Hold p50 / p99 (ms) | Refused calls | Status |',
        '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
        ...twoCopy.map((c) => {
          const within = c.withinOneCopyLine === null ? 'CI unbounded' : c.withinOneCopyLine ? 'within the one-copy line' : 'over the one-copy line';
          return (
            `| two-copy | ${LIMITS_PROFILE} | N=${c.conc} | ${fsyncP99Ms} | ${r3(c.oneCopyLineMs)} | ${hlCi(c.vsB1)} | ${hlCi(c.vsOneCopy)} | ` +
            `${hlCi(c.lockWait.lockWait)} | ${hlCi(c.handoff.handoff)} | ${r3(fsyncP99Ms / 2)} | ${c.holdP50Ms} / ${c.holdP99Ms} | ${c.refusedCalls} | reported (D-19-45): ${within} |`
          );
        }),
      );
      if (busyIdle !== null) {
        rows.push(
          '',
          '| Cell | Profile | Rep | One copy: 100 ms caller p99 (ms) | Idle copy: p99 (ms) | Added (ms) | Idle lock wait p50 / p99 (ms) | Overtakes p99 / max | Longest idle call (ms) | Holder’s hold p50 / p99 (ms) | Refused calls | Status |',
          '|---|---|---|---|---|---|---|---|---|---|---|---|',
          ...busyIdle.pairs.map(
            (p) =>
              `| one-busy-one-idle | ${LIMITS_PROFILE} | ${p.rep} | ${p.oneCopyP99} | ${p.idleCopyP99} | ${p.addedMs} | ${p.idleLockWaitP50Ms} / ${p.idleLockWaitP99Ms} | ` +
              `${p.overtakesP99} / ${p.overtakesMax} | ${p.longestIdleCallMs} | ${p.holderHoldP50Ms} / ${p.holderHoldP99Ms} | ${p.refused} | reported (D-19-45) |`,
          ),
        );
      }
    }
    console.log(rows.join('\n'));

    // ── Summary lines ──
    const verdictLine = (variant: DurableVariant, vs: readonly DurableCell[]): string =>
      `durable ${DURABLE_LABEL[variant]} − B1′ (blocking, ${LIMITS_PROFILE} limits + 2 × ${ciProfile ? 'each cell’s disk fsync p99' : `fsync_p99 ${fsyncP99Ms} ms`}): ` +
      vs
        .map((v) => {
          if (isInvalidCell(v)) return `N=${v.conc}: invalid: environment (limit ${r3(v.limitMs)} ms)`;
          const ci = v.summary.ci.bounded ? `95% CI ${r3(v.summary.ci.lower!)}–${r3(v.summary.ci.upper!)}` : `95% CI unbounded at n=${v.summary.n}`;
          const flushes = v.flushesPerCall === undefined ? '' : `; ${v.flushesPerCall} flushes and ${v.fsyncsPerCall} fsyncs a call, limit ${v.flushesLimit}`;
          return `N=${v.conc}: HL ${r3(v.summary.hodgesLehmann)} ms (${ci}; limit ${r3(v.limitMs)} ms${flushes}) ${v.status}`;
        })
        .join('; ');
    console.log(`client transport: ${CLIENT_TRANSPORT}`);
    console.log(verdictLine('G0d', judgement.verdicts.G0d));
    console.log(verdictLine('Gpd', judgement.verdicts.Gpd));
    for (const c of checked) console.log(checkedLine(c));
    for (const r of checkedRefusals) console.log(environmentLine(`${CHECKED_LABEL} N=${r.conc}`, r.rep, r.refusal));
    for (const variant of ciProfile ? DURABLE_VARIANTS : []) {
      for (const v of judgement.verdicts[variant]) {
        const baseline = new Map(runsOf('B1', v.conc).map((r) => [r.rep, r.p99]));
        const reps = runsOf(variant, v.conc).map((r) => ({ ...r, baselineP99: baseline.get(r.rep)!, flushP99Ms: r.journal!.flushP99Ms }));
        console.log(cellLine(`${DURABLE_LABEL[variant]} N=${v.conc}`, r3(v.limitMs), reps));
      }
    }
    // Option B: one line per refused judged run; a FAIL elsewhere still exits 1, invalid cells alone exit ENVIRONMENT_EXIT_CODE.
    for (const r of refusals) console.log(environmentLine(`${DURABLE_LABEL[r.variant]} N=${r.conc}`, r.rep, r.refusal));
    if (!judgeability.judged) console.log(`not judged: ${judgeability.reasons.join('; ')}`);
    if (COPIES) {
      console.log(
        'two-copy (reported, not judged; D-19-45): ' +
          twoCopy
            .map(
              (c) =>
                `N=${c.conc}: two copies − one copy HL ${hlCi(c.vsOneCopy)} ms; two copies − B1′ HL ${hlCi(c.vsB1)} ms against the one-copy line ` +
                `${r3(c.oneCopyLineMs)} ms (${c.withinOneCopyLine === null ? 'CI unbounded' : c.withinOneCopyLine ? 'within' : 'over'}); writers per run 2; ` +
                `${c.refusedCalls} calls refused (durable-wait timeout)`,
            )
            .join('; '),
      );
      console.log(
        `T-M9 (CI confirmation, reported; wait strategy I-worker, line ½ fsync_p99 = ${r3(fsyncP99Ms / 2)} ms): ` +
          twoCopy
            .map(
              (c) =>
                `N=${c.conc}: lock-wait p99 HL ${hlCi(c.lockWait.lockWait)} ms (${c.lockWait.lockWait?.ci.bounded ? (c.lockWait.pass ? 'within' : 'over') : 'CI unbounded'}); ` +
                `handoff p99 HL ${hlCi(c.handoff.handoff)} ms (${c.handoff.handoff?.ci.bounded ? (c.handoff.pass ? 'within' : 'over') : 'CI unbounded'})`,
            )
            .join('; '),
      );
      if (busyIdle !== null) {
        console.log(
          `one-busy-one-idle (reported, not judged; D-19-45): idle copy's added p99 HL ${busyIdle.addedHodgesLehmannMs} ms over ${busyIdle.pairs.length} repetition(s); ` +
            `starved by WB's rules (p99 overtakes > 1 or a call over 2,000 ms): ${busyIdle.starved ? 'yes' : 'no'}; ` +
            `${busyIdle.pairs.reduce((sum, p) => sum + p.refused, 0)} idle calls refused (durable-wait timeout); ` +
            `holder's hold p99 median ${busyHoldP99} ms against fsync_p99 ${fsyncP99Ms} ms`,
        );
      }
      console.log(
        `holder (19-08's worker-side fsync idea; reported): two-copy N=32 hold p99 ${holder.twoCopyN32HoldP99Ms} ms ` +
          `(${holder.twoCopyN32HoldOverF} × fsync_p99); one-copy G0′d N=32 flush p99 ${holder.oneCopyN32FlushP99Ms} ms`,
      );
    }
    console.log(
      'miss catch-up (reported, instrumented, never paired): ' +
        probes
          .map(
            ({ variant, conc, probe }) =>
              `${DURABLE_LABEL[variant]} N=${conc}: ${probe.missStatsPerCall} get-stats a call (about ${probe.missStatUsPerCall} µs a call), ` +
              `stat p50 ${probe.statUs.p50} / p99 ${probe.statUs.p99} µs, ${probe.flushStatsPerFlush} stats a flush`,
          )
          .join('; '),
    );
    if (QUICK) console.log('quick run: smoke test only; its numbers do not count (F-15)');
    return exitCode;
  } finally {
    await issuers?.close();
    rmSync(sessionDir, { recursive: true, force: true });
  }
}

/** A validated run's fields for the durable report. */
function pick(r: RunRecord, seq: number, loadAvg1m: number) {
  return {
    seq,
    rep: r.rep,
    workload: r.workload as string,
    conc: r.conc,
    p50: r.p50,
    p99: r.p99,
    p999: r.p999,
    max: r.max,
    throughputPerSec: r.throughputPerSec,
    processWallMs: r.processWallMs,
    loadAvg1m,
    eldMaxMs: r.eldMaxMs ?? null,
  };
}

main().then(
  () => flushAndExit(Number(process.exitCode ?? 0)),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    flushAndExit(1);
  },
);
