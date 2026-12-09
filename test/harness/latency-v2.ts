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
 * Usage: npm run latency [-- --quick]
 *        npm run latency:wrap [-- --quick]
 *        npx tsx test/harness/latency-v2.ts --gated [--quick] [--reps N] [--stub-delay-ms N] [--limits board|ci]
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

import { spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, release, type as osType } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createOidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import { startIssuerServer } from '../support/identity-kit.js';
import type { IssuerServer, TestIssuer } from '../support/identity-kit.js';
import { W1_ARG_BYTES, w1Args } from './corpus.js';
import {
  ENDPOINT,
  ERA_EXIT_CODE,
  EraError,
  PROTOCOL,
  TOKEN_TTL_SECONDS,
  machineConditions,
  needsIdentity,
  percentile,
  r3,
} from './latency-variants.js';
import type { ChildResult, RunSpec, Variant } from './latency-variants.js';
import { judgedPlan, wrapPlan } from './latency-plan.js';
import { childTimeoutMs, containsLocalPath, runLabel, validateChildResult } from './latency-child-check.js';
import { pairedSummary } from './stats.js';
import {
  DEFAULT_LIMITS_PROFILE,
  GATED_CONC,
  GATED_VARIANT,
  LIMITS_DECISION,
  LIMITS_PROFILES,
  LIMITS_PROFILE_ABOUT,
  gatedLimit,
  gatedPlan,
  isLimitsProfile,
  judgeGated,
} from './latency-gated.js';
import type { GatedVerdict, JudgedVariant, LimitsProfile } from './latency-gated.js';

// ─── Settings ───────────────────────────────────────────────────────────────

const ARGS = process.argv.slice(2);
/** Gated mode's numeric options, `--reps N` and `--stub-delay-ms N`. */
const NUMERIC: Record<string, number> = {};
/** Gated mode's `--limits board|ci` (ADR-002 decision 6), if given. */
let limitsArg: LimitsProfile | undefined;
for (let i = 0; i < ARGS.length; i++) {
  const arg = ARGS[i]!;
  if (arg === '--reps' || arg === '--stub-delay-ms') {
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
  } else if (arg !== '--quick' && arg !== '--wrap' && arg !== '--gated') {
    throw new Error(
      `latency-v2: unknown argument ${JSON.stringify(arg)}; the options are --quick, --wrap, --gated, --reps N, --stub-delay-ms N and --limits board|ci`,
    );
  }
}
const QUICK = ARGS.includes('--quick');
/** Wrap mode: B1′, B1w′ and W0′ only; reported, not judged. */
const WRAP = ARGS.includes('--wrap');
/** Gated mode (18-19): B1′, G0′ and Gp′; the verdicts of Gp′ and G0′ both set the exit code. */
const GATED = ARGS.includes('--gated');
if (WRAP && GATED) throw new Error('latency-v2: --wrap and --gated are separate modes');
if (!GATED && (Object.keys(NUMERIC).length > 0 || limitsArg !== undefined)) {
  throw new Error('latency-v2: --reps, --stub-delay-ms and --limits need --gated');
}
const STUB_DELAY_MS = NUMERIC['--stub-delay-ms'] ?? 0;
/** Gated mode's limits profile: `board` (the default, the judged limits) or `ci` (the runners' ceilings). */
const LIMITS_PROFILE: LimitsProfile = limitsArg ?? DEFAULT_LIMITS_PROFILE;

const METHOD = 'process-per-run, paired, alternating order, 15 reps, HL + exact Wilcoxon 95% CI (board 2026-12-07)';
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

interface RunRecord extends ChildResult {
  /** Position in the session's run order (0-based). */
  seq: number;
  /** Wall time of the child process, spawn to exit (not part of the measurement). */
  processWallMs: number;
}

/**
 * Spawns one child for one run and returns its validated result; any failure
 * (exit code, era, timeout, unparseable or invalid output) aborts the report.
 */
async function runChild(spec: RunSpec, seq: number, execArgv: readonly string[], childPath = CHILD_PATH): Promise<RunRecord> {
  const label = runLabel(spec);
  const timeoutMs = childTimeoutMs(spec.warm, spec.measured);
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
  child.stdin.end(JSON.stringify(spec));
  let code: number | null;
  try {
    code = await exited;
  } finally {
    clearTimeout(timer);
  }
  const processWallMs = Math.round(performance.now() - t0);
  if (timedOut) throw new Error(`latency-v2: the child for ${label} did not finish within ${timeoutMs} ms; killed, aborting the whole report`);
  if (code === ERA_EXIT_CODE) throw new EraError(`latency-v2: ${label} negotiated another era than ${PROTOCOL}; aborting the whole report (F-7)`);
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
    seq,
    processWallMs,
  };
}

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
          `p50 ${run.p50} p99 ${run.p99} ms, ${run.throughputPerSec}/s [${run.protocol}] (process ${run.processWallMs} ms)`,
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
    console.log(line(`gated Gp′ − B1′ (blocking, ${LIMITS_PROFILE} limits)`, gatedVerdicts));
    console.log(line(`ungated W1 G0′ − B1′ (blocking, ${LIMITS_PROFILE} limits)`, ungatedVerdicts));
    return exitCode;
  } finally {
    await issuers?.close();
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
