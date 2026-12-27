/**
 * 18-19 (D-18-10): the plan-gated latency workload, its run order and its
 * verdict, plus the one-run child that builds it. The orchestrator is
 * `latency-v2.ts --gated`; this file is also that mode's child for the
 * gated variant (run with this process's Node and tsx loader, one run per
 * process, never by hand).
 *
 * - Gp′ (judged, blocking): MCPack build mode behind the same edge, token,
 *   OIDC verifier and role mapping as G0′, the same 50-tool corpus plus
 *   `bench_noop`, but with an enforce-mode rulebook in which `bench_noop`
 *   needs a plan. The plan is declared once per run (through
 *   `declare_intent`, before the warm-up); every measured call carries its
 *   `plan_handle`, so each call goes through the plan lookup (stage 6), the
 *   rule engine (stage 7: a measure, a target, a hold threshold, a denyIf
 *   condition) and a reservation (stage 9: one CAS batch on the in-memory
 *   store with the plan's usage, the cumulative window, a rolling cap, the
 *   operation record and the `authorized` evidence record) before dispatch.
 *   The store is the test-only memory store, the only memory store enforce
 *   mode accepts (D-18-36). Workload `Wg`: W1's arguments plus `plan_handle`.
 * - B1′ and G0′ as in `latency-v2.ts`, run by `latency-v2-run.ts`.
 *
 * Order: per repetition and N, B1′, G0′, Gp′ on even repetitions, the
 * reverse on odd ones, so both pairs against B1′ alternate their order.
 * Verdict (board method, 17-LT-latency.md): paired p99 differences against
 * B1′, Hodges–Lehmann estimate, exact Wilcoxon 95% CI; PASS only if the CI's
 * upper bound is within the limit. The limits come from a profile
 * (`--limits`, ADR-002 decision 6, board 2026-12-08): `board`, the default
 * and the judged limits, G0′ 1 ms at N=1 and 2 ms at N=32, Gp′ 1.5 / 20 ms;
 * `ci`, the ceilings on GitHub's runners, G0′ 50 ms and Gp′ 150 ms at both
 * N. Gp′ − B1′ (Wg) and G0′ − B1′ (W1) both block: the harness exits
 * non-zero when any verdict of either fails. A quick run with too few
 * repetitions for a bounded CI is not judged and does not fail the exit
 * code. `stubDelayMs` (`--stub-delay-ms`) makes Gp′'s handler block the
 * event loop that long per call: the self-test (LC-3).
 *
 * 19-16 (durable mode, `latency-v2.ts --durable`): Gp′d is Gp′ with a journal
 * instead of the test store (its rulebook sealed in the deployment's
 * manifest, as enforce mode requires outside tests), so every reservation is
 * a durable commit through the file store. Its limits follow board Q4 (a)
 * (D-19-08): each Phase 18 limit of this file's profiles plus 2 × the
 * session's fsync_p99 ({@link durableLimit}); the profiles themselves are
 * unchanged. Under `ci` (board, 2026-12-26) the F of a cell is the disk's
 * p99 during that cell's own runs, `fsync` time only ({@link cellDiskP99}),
 * and flushes and journal `fsync`s per call have a limit
 * ({@link CI_FLUSHES_PER_CALL}). A durable verdict counts only from a full run with at least
 * 1,000 fsync samples per reference ({@link durableJudgeability}, LD-2).
 *
 * @since v2.0 (Phase 18, plan 18-19)
 */

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { Client } from '@modelcontextprotocol/client';
import { connectBenchClient, selectClientTransport } from './client-transport.js';
import type { ClientTransportKind } from './client-transport.js';
import { assemble, servingSurface, startAssembled } from '../../src/serve.js';
import { assembleEnforcing } from '../support/enforce.js';
import { createBuildBackend } from '../../src/backend.js';
import type { BuildToolDefinition } from '../../src/backend.js';
import { createTestMemoryStateStore } from '../../src/state/test-only.js';
import type { MemoryStateStore } from '../../src/state/memory-store.js';
import type { MCPackHttpListener } from '../../src/index.js';
import type { Rulebook } from '../../src/rulebook/types.js';
import type { DeploymentKeysConfig } from '../../src/keys/provider.js';
import { createOidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import { randomBytes } from 'node:crypto';
import { BENCH_TOOL, NOOP_TEXT, buildSyntheticTools, w1Args } from './corpus.js';
import {
  ENDPOINT,
  ENVIRONMENT_EXIT_CODE,
  ERA_EXIT_CODE,
  EraError,
  PROTOCOL,
  closedLoop,
  durableDeployment,
  runConditions,
  startLoopDelay,
} from './latency-variants.js';
import type { ChildResult, DurableHarness, DurableSetup, DurableVariant, Harness, IdentitySetup, RunConditions } from './latency-variants.js';
import { REFERENCE_SAMPLES, sessionFsyncP99 } from './fsync-reference.js';
import { pairedSummary } from './stats.js';
import type { PairedSummary } from './stats.js';

// ─── Names and limits (ADR-002 decision 6) ───────────────────────────────────

/** The gated variant and its workload. */
export const GATED_VARIANT = 'Gp';
export const GATED_WORKLOAD = 'Wg';
export type GatedModeVariant = 'B1' | 'G0' | typeof GATED_VARIANT;
/** The variants judged against B1′ in gated mode; both block. */
export type JudgedVariant = 'G0' | typeof GATED_VARIANT;
export const GATED_CONC: readonly number[] = Object.freeze([1, 32]);

/** One limits profile: per judged variant, per N, the limit in ms on the CI upper bound. */
export type LimitsTable = Readonly<Record<JudgedVariant, Readonly<Record<number, number>>>>;
export type LimitsProfile = 'board' | 'ci';
export const LIMITS_DECISION = 'ADR-002 decision 6 (board, 2026-12-08; D-18-47, D-18-48)';

/**
 * Profile `board` (the default; ADR-002 decision 6, D-18-47): the judged
 * limits, on the board's machine, judged at each phase close and release on
 * Node 22.23.3. Calls without a plan (G0′) 1 ms at N=1 and 2 ms at N=32, as
 * ADR-002 line 1; calls with a plan (Gp′) 1.5 ms at N=1 and 20 ms at N=32.
 * Both block.
 */
export const BOARD_LIMITS: LimitsTable = Object.freeze({
  G0: Object.freeze({ 1: 1, 32: 2 }),
  [GATED_VARIANT]: Object.freeze({ 1: 1.5, 32: 20 }),
});

/**
 * Profile `ci` (ADR-002 decision 6, D-18-48): ceilings on GitHub's CI
 * runners, which measure 1.5 to 5 times the board machine, so CI cannot
 * judge the product limits and blocks only past these. 50 ms without a plan
 * (G0′) and 150 ms with a plan (Gp′), at both N=1 and N=32. Both block.
 */
export const CI_LIMITS: LimitsTable = Object.freeze({
  G0: Object.freeze({ 1: 50, 32: 50 }),
  [GATED_VARIANT]: Object.freeze({ 1: 150, 32: 150 }),
});

/** The limits profiles of `--limits` (ADR-002 decision 6); never loosened without a board decision. */
export const LIMITS_PROFILES: Readonly<Record<LimitsProfile, LimitsTable>> = Object.freeze({ board: BOARD_LIMITS, ci: CI_LIMITS });
export const DEFAULT_LIMITS_PROFILE: LimitsProfile = 'board';
/** What each profile is, for the report. */
export const LIMITS_PROFILE_ABOUT: Readonly<Record<LimitsProfile, string>> = Object.freeze({
  board: "the judged limits, on the board's machine (D-18-47)",
  ci: "ceilings on GitHub's CI runners, not the product limits (D-18-48)",
});

export const isLimitsProfile = (value: string): value is LimitsProfile => Object.hasOwn(LIMITS_PROFILES, value);

/** The limit for one variant and N in a profile; throws if the profile has none. */
export function gatedLimit(profile: LimitsProfile, variant: JudgedVariant, conc: number): number {
  const limit = LIMITS_PROFILES[profile][variant][conc];
  if (limit === undefined) throw new Error(`latency-gated: the ${profile} limits have no limit for ${variant} at N=${conc}`);
  return limit;
}

// ─── The workload ───────────────────────────────────────────────────────────

const CORPUS = buildSyntheticTools(50);

/** Gp′'s rulebook: `bench_noop` needs a plan; every other tool is harmless. */
export function gatedRulebook(): Rulebook {
  const harmless = Object.fromEntries(CORPUS.map((tool) => [tool.name, { needsPlan: false }]));
  return {
    version: 1,
    tools: {
      ...harmless,
      [BENCH_TOOL.name]: {
        needsPlan: true,
        effect: 'record payment note',
        measure: { arg: '/amount', unit: 'cents' },
        target: { arg: '/currency', canonicalise: ['trim', 'casefold'], pattern: '^[a-z]{3}$' },
        // Never reached by the workload, but evaluated on every call (cumulative window kept).
        hold: { approvalThreshold: 1_000_000_000, windowSeconds: 3600, approverRole: 'approver' },
        denyIf: [{ id: 'negative-amount', arg: '/amount', op: 'lt', value: 0 }],
        sideEffects: 'once',
      },
    },
    planApproverRole: 'approver',
    planCaps: {
      '*': { tools: { [BENCH_TOOL.name]: { calls: 1_000_000_000, measure: 1_000_000_000 } }, maxExpiresInSeconds: 86_400 },
    },
    rollingCaps: [{ id: 'bench.hourly', tools: [BENCH_TOOL.name], windowSeconds: 3600, calls: 1_000_000_000 }],
  };
}

/** The `declare_intent` request each Gp′ run makes once: enough calls and measure for the whole run. */
export function gatedPlanRequest(totalCalls: number): Record<string, unknown> {
  return {
    goal: 'latency benchmark: record payment notes',
    tools: [BENCH_TOOL.name],
    limits: { [BENCH_TOOL.name]: { max_calls: totalCalls, max_measure: 1_000_000_000 } },
    targets: { [BENCH_TOOL.name]: ['usd'] },
    expires_in_seconds: 3600,
  };
}

/** Gp′'s call arguments for call `i`: W1's arguments plus the plan handle. */
export function gatedArgs(i: number, planHandle: string): Record<string, unknown> {
  return { ...w1Args(i), plan_handle: planHandle };
}

/** Fresh random deployment keys for one run (never written anywhere). */
function runKeys(): DeploymentKeysConfig {
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  return { request: k('req-1'), requestState: k('rs-1'), content: k('ct-1'), webhook: k('wh-1'), principal: k('pr-1') };
}

/** An SDK 2.x client pinned to 2026-07-28, in process into `face` (L1), with the bearer token. */
async function connectPinned(face: (request: Request) => Promise<Response>, token: string): Promise<{ client: Client; protocol: string }> {
  // 19-16 prep: the selected benchmark client transport (client-transport.ts); the SDK's requests either way.
  const client = await connectBenchClient(new URL(ENDPOINT), { name: 'latency-gated', protocol: PROTOCOL, face, token });
  const protocol = client.getNegotiatedProtocolVersion() ?? '(none)';
  if (protocol !== PROTOCOL) {
    await client.close().catch(() => undefined);
    throw new EraError(`latency-gated: the client negotiated ${protocol}, not ${PROTOCOL}; aborting the whole report (F-7)`);
  }
  return { client, protocol };
}

const textOf = (result: unknown): string => {
  const content = (result as { content?: { type?: string; text?: string }[] }).content ?? [];
  return content.map((c) => c.text ?? '').join('');
};

export interface GatedHarness extends Harness {
  /** The run's store, for tests: holds the plan and every reservation. */
  readonly store: MemoryStateStore;
  readonly planHandle: string;
}

/** Declares the run's plan through `declare_intent` (once, before the warm-up) and returns its handle; throws unless approved. */
async function declarePlan(client: Client, totalCalls: number): Promise<string> {
  const declared = await client.callTool({ name: 'declare_intent', arguments: gatedPlanRequest(totalCalls) });
  let plan: { status?: unknown; plan_handle?: unknown } = {};
  try {
    plan = JSON.parse(textOf(declared)) as typeof plan;
  } catch {
    // refused below
  }
  const planHandle = plan.plan_handle;
  if (declared.isError || plan.status !== 'approved' || typeof planHandle !== 'string') {
    throw new Error(`latency-gated: the plan was not approved: ${textOf(declared).slice(0, 200)}`);
  }
  return planHandle;
}

/**
 * The self-test's stub handler (LC-3): blocks the event loop for `delayMs`
 * per call, in series with everything else on the gated path, as added
 * synchronous work would. Not a timer: while a call sleeps on a timer the
 * loop is idle, V8 runs its young-generation GCs inside the sleep, and the
 * stubbed calls lose the GC pause that sets the N=1 p99, so less than
 * `delayMs` reached the p99 (CI saw 1.2–2.5 ms for 3 ms). `Atomics.wait`
 * runs no JavaScript while it blocks (no allocation, so no GC inside the
 * wait) and never returns early.
 */
function stubHandler(delayMs: number): () => Promise<string> {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  return async () => {
    Atomics.wait(cell, 0, 0, delayMs);
    return NOOP_TEXT;
  };
}

/**
 * Gp′: MCPack build mode with the gated rulebook and the test-only memory
 * store, behind its edge, in process (L1). Declares the plan once.
 */
export async function makeGated(
  identity: IdentitySetup,
  opts: { readonly totalCalls: number; readonly stubDelayMs?: number },
): Promise<GatedHarness> {
  const delay = opts.stubDelayMs ?? 0;
  const handler = delay > 0 ? stubHandler(delay) : async () => NOOP_TEXT;
  const tools = [...CORPUS, BENCH_TOOL].map((tool) => ({ ...tool, handler })) as unknown as BuildToolDefinition[];
  const store = createTestMemoryStateStore();
  // createMCPackServer's own path (assemble, startAssembled, servingSurface) with the test-only store.
  const assembled = assembleEnforcing(
    {
      roles: { bench: '*', approver: '*' },
      identity: {
        issuers: [{ issuer: identity.issuerUrl, namespace: 'bench', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
        resources: { mcp: ENDPOINT },
        verifier: identity.verifier,
      },
      roleMapping: [{ when: { subject: 'user-1' }, role: 'bench' }],
      keys: runKeys(),
      rulebook: gatedRulebook(),
    },
    { ...createBuildBackend(tools), serverInfo: { name: 'gp-mcpack', version: '2.0.0' }, store },
  );
  const mcpack = servingSurface(await startAssembled(assembled));
  let listener: MCPackHttpListener | undefined;
  try {
    listener = await mcpack.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    const { client, protocol } = await connectPinned(listener.fetch, identity.token);
    const handle = await declarePlan(client, opts.totalCalls);
    const opened = listener;
    return {
      protocol,
      store,
      planHandle: handle,
      call: (i) => client.callTool({ name: BENCH_TOOL.name, arguments: gatedArgs(i, handle) }) as Promise<{ isError?: unknown }>,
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

/**
 * Gp′d (19-16): Gp′ through the file store. The same tools, roles, edge,
 * token, OIDC verifier, role mapping and plan, with `config.journal`, a
 * manifest holding {@link gatedRulebook} (enforce mode seals the rulebook
 * outside tests) and fresh deployment keys, instead of the test store. Each
 * call's reservation (plan usage, cumulative window, rolling cap, operation
 * record, `authorized` evidence) is one durable commit before dispatch.
 */
export async function makeGatedDurable(
  identity: IdentitySetup,
  opts: { readonly totalCalls: number; readonly durable: DurableSetup },
): Promise<DurableHarness & { readonly planHandle: string }> {
  const handler = async () => NOOP_TEXT;
  const tools = [...CORPUS, BENCH_TOOL].map((tool) => ({ ...tool, handler })) as unknown as BuildToolDefinition[];
  const durable = durableDeployment(opts.durable, 'latency-gpd', tools, gatedRulebook() as unknown as Readonly<Record<string, unknown>>);
  const assembled = assembleEnforcing(
    {
      roles: { bench: '*', approver: '*' },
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
      serverInfo: { name: 'gpd-mcpack', version: '2.0.0' },
      ...(durable.journalIo === undefined ? {} : { journalIo: durable.journalIo }),
    },
  );
  const started = await startAssembled(assembled);
  const mcpack = servingSurface(started);
  let listener: MCPackHttpListener | undefined;
  try {
    listener = await mcpack.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    const { client, protocol } = await connectPinned(listener.fetch, identity.token);
    const handle = await declarePlan(client, opts.totalCalls);
    const opened = listener;
    return {
      protocol,
      planHandle: handle,
      call: (i) => client.callTool({ name: BENCH_TOOL.name, arguments: gatedArgs(i, handle) }) as Promise<{ isError?: unknown }>,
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

// ─── Run order ──────────────────────────────────────────────────────────────

export interface GatedRunKey {
  readonly workload: 'W1' | typeof GATED_WORKLOAD;
  readonly layer: 'L1';
  readonly variant: GatedModeVariant;
  readonly conc: number;
  readonly rep: number;
}

/** Every run of gated mode, in order: B1′, G0′, Gp′ on even repetitions, the reverse on odd ones. */
export function gatedPlan(opts: { readonly reps: number; readonly conc: readonly number[] }): GatedRunKey[] {
  const plan: GatedRunKey[] = [];
  for (let rep = 0; rep < opts.reps; rep++) {
    for (const conc of opts.conc) {
      const order: GatedModeVariant[] = rep % 2 === 0 ? ['B1', 'G0', GATED_VARIANT] : [GATED_VARIANT, 'G0', 'B1'];
      for (const variant of order) {
        plan.push({ workload: variant === GATED_VARIANT ? GATED_WORKLOAD : 'W1', layer: 'L1', variant, conc, rep });
      }
    }
  }
  return plan;
}

// ─── Verdict ────────────────────────────────────────────────────────────────

export interface GatedVerdict {
  readonly conc: number;
  readonly limitMs: number;
  readonly summary: PairedSummary;
  /** False when the CI cannot be bounded at this n (quick runs only): reported, not judged. */
  readonly judged: boolean;
  readonly pass: boolean;
}

/**
 * The board's verdict for one N: d_i = treatment_i − baseline_i (p99 by
 * repetition); PASS only if the exact 95% CI is bounded and its upper bound
 * is within the limit. The Hodges–Lehmann estimate is reported, never judged.
 */
export function gatedVerdict(conc: number, baselineP99: readonly number[], treatmentP99: readonly number[], limitMs: number): GatedVerdict {
  const summary = pairedSummary(baselineP99, treatmentP99, limitMs, 0.05);
  return { conc, limitMs, summary, judged: summary.ci.bounded, pass: summary.pass };
}

/**
 * The harness's exit code from the gated verdicts: 1 if any judged verdict
 * fails. A full run must be judged at every N (an unbounded CI there is a
 * failure); a quick run whose CI cannot be bounded is not judged.
 */
export function gatedExitCode(verdicts: readonly GatedVerdict[], quick: boolean): 0 | 1 {
  for (const v of verdicts) {
    if (!v.judged && !quick) return 1;
    if (v.judged && !v.pass) return 1;
  }
  return 0;
}

export interface GatedJudgement {
  readonly profile: LimitsProfile;
  /** Per judged variant, one verdict per N of GATED_CONC, against that profile's limits. */
  readonly verdicts: Readonly<Record<JudgedVariant, readonly GatedVerdict[]>>;
  /** From every verdict of both variants: Gp′ and G0′ both block (ADR-002 decision 6). */
  readonly exitCode: 0 | 1;
}

/**
 * Gated mode's verdicts and exit code under one limits profile: Gp′ − B1′
 * and G0′ − B1′ at every N of GATED_CONC, each against its own limit, and an
 * exit code of 1 if any of them fails. `p99s` gives the run p99s of a
 * variant at an N, by repetition.
 */
export function judgeGated(
  profile: LimitsProfile,
  p99s: (variant: GatedModeVariant, conc: number) => readonly number[],
  quick: boolean,
): GatedJudgement {
  const judge = (variant: JudgedVariant): GatedVerdict[] =>
    GATED_CONC.map((c) => gatedVerdict(c, p99s('B1', c), p99s(variant, c), gatedLimit(profile, variant, c)));
  const gated = judge(GATED_VARIANT);
  const ungated = judge('G0');
  return { profile, verdicts: { [GATED_VARIANT]: gated, G0: ungated }, exitCode: gatedExitCode([...gated, ...ungated], quick) };
}

// ─── Durable limits and verdicts (19-16; board Q4 (a), D-19-08) ─────────────

export const DURABLE_VARIANTS: readonly DurableVariant[] = Object.freeze(['G0d', 'Gpd']);
/** The durable concurrencies: the Phase 18 ones. */
export const DURABLE_CONC: readonly number[] = GATED_CONC;
/** The Phase 18 variant whose limit each durable variant carries: G0′d no plan (G0′), Gp′d a plan (Gp′). */
export const DURABLE_BASE: Readonly<Record<DurableVariant, JudgedVariant>> = Object.freeze({ G0d: 'G0', Gpd: GATED_VARIANT });
export const DURABLE_LIMITS_DECISION =
  'board Q4 (a), D-19-08 (2026-12-09): each Phase 18 limit plus 2 × fsync_p99; ADR-002 §3 steps 1–3, decisions 4 and 6; D-18-47, D-18-48';
/** What each profile is in durable mode, for the report. */
export const DURABLE_PROFILE_ABOUT: Readonly<Record<LimitsProfile, string>> = Object.freeze({
  board: "the judged limits on the board's machine (D-18-47) plus 2 × that session's fsync_p99 (Q4 (a))",
  ci: "the ceilings on GitHub's runners (D-18-48) plus 2 × the disk's fsync p99 during each cell's own runs (board, 2026-12-26)",
});
export const DURABLE_CI_LIMITS_DECISION =
  'board, 2026-12-26: under ci only, D-19-08’s 2 × fsync_p99 is the disk’s p99 during the cell’s own runs, and flushes and journal fsyncs per call are limited';
/**
 * The `ci` profile’s limit by N on flushes per call, and on journal `fsync`s per call: 1.5 × what six CI runs record
 * (1.0 at N=1, 0.031–0.032 at N=32), so normal variation passes and a doubling fails.
 */
export const CI_FLUSHES_PER_CALL: Readonly<Record<number, number>> = Object.freeze({ 1: 1.5, 32: 0.046 });

/** What the `ci` profile takes from one repetition of a durable cell. */
export interface DurableRunFigures {
  /** The p99 of the run's journal `fsync`s on the disk (`timedFsyncRawFs`), never the journal's `flushP99Ms`. */
  readonly diskFsyncP99Ms?: number | undefined;
  readonly flushesPerCall: number | null;
  /** The journal's `fsync`s per call: a second one for each flush shows here and not in the flushes. */
  readonly fsyncsPerCall?: number | null | undefined;
}
export type CellRuns = (variant: DurableVariant, conc: number) => readonly DurableRunFigures[];

function cellMedian(values: readonly (number | null | undefined)[], what: string): number {
  if (values.length === 0 || values.some((x) => typeof x !== 'number' || !Number.isFinite(x) || x <= 0)) {
    throw new Error(`latency-gated: ${what} needs a finite number above 0 from every repetition, got [${values.map(String).join(', ')}]`);
  }
  return sessionFsyncP99(values.map((x) => ({ p99Ms: x! })));
}

/** The `--stub-delay-ms` self-test's stubs: under `ci` a slow `fsync` is allowed for, so it slows MCPack's own write. */
export const selfTestStubs = (profile: LimitsProfile, stubMs: number): { readonly fsyncStubMs: number; readonly writeStubMs?: number } =>
  profile === 'ci' ? { fsyncStubMs: 0, ...(stubMs > 0 ? { writeStubMs: stubMs } : {}) } : { fsyncStubMs: stubMs };

/** A cell's disk figure: the median of its repetitions' disk p99s (as the session takes its references'). */
export const cellDiskP99 = (runs: readonly DurableRunFigures[]): number =>
  cellMedian(runs.map((r) => r.diskFsyncP99Ms), 'a cell’s disk fsync p99');
/** ADR-002 §3 step 3: a session's fsync reference needs at least this many samples for a judged verdict (LD-2). */
export const JUDGED_FSYNC_SAMPLES = REFERENCE_SAMPLES;

/**
 * The durable limit (LD-1): the profile's Phase 18 limit for the variant's
 * base at that N, plus 2 × the session's fsync_p99. Throws for an N the
 * profile has no limit for, or an fsync_p99 that is not a finite number
 * above 0.
 */
export function durableLimit(profile: LimitsProfile, variant: DurableVariant, conc: number, fsyncP99Ms: number): number {
  if (typeof fsyncP99Ms !== 'number' || !Number.isFinite(fsyncP99Ms) || fsyncP99Ms <= 0) {
    throw new Error(`latency-gated: a durable limit needs the session's fsync_p99 as a finite number above 0, got ${String(fsyncP99Ms)}`);
  }
  return gatedLimit(profile, DURABLE_BASE[variant], conc) + 2 * fsyncP99Ms;
}

/** Whether a durable session can give a judged verdict, and if not, why (LD-2). */
export interface Judgeability {
  readonly judged: boolean;
  readonly reasons: readonly string[];
}

/**
 * LD-2: a durable session is judged only when it is a full run (not
 * `--quick`, F-15) whose fsync references (before and after the session)
 * each have at least {@link JUDGED_FSYNC_SAMPLES} samples. A directory on
 * tmpfs, 9p, overlayfs or a network filesystem never gets this far: the
 * harness refuses it before any run (`checkDurableDirectory`).
 */
export function durableJudgeability(opts: { readonly quick: boolean; readonly references: readonly { readonly n: number }[] }): Judgeability {
  const reasons: string[] = [];
  if (opts.quick) reasons.push('a quick run (smoke only, F-15)');
  if (opts.references.length < 2) reasons.push(`${opts.references.length} fsync reference(s), not one before and one after the session`);
  const short = opts.references.filter((r) => !(Number.isInteger(r.n) && r.n >= JUDGED_FSYNC_SAMPLES)).map((r) => String(r.n));
  if (short.length > 0) {
    reasons.push(`fsync reference samples ${short.join(', ')} (at least ${JUDGED_FSYNC_SAMPLES} each needed, ADR-002 §3)`);
  }
  return { judged: reasons.length === 0, reasons };
}

export type DurableStatus = 'PASS' | 'FAIL' | 'not judged';

export interface DurableVerdict extends GatedVerdict {
  readonly variant: DurableVariant;
  /** The Phase 18 part of the limit (the profile's), before 2 × fsync_p99. */
  readonly baseLimitMs: number;
  readonly fsyncP99Ms: number;
  readonly status: DurableStatus;
  readonly note: string | null;
  /** `ci` only: the medians of the repetitions' flushes and journal `fsync`s per call, and the limit of each. */
  readonly flushesPerCall?: number;
  readonly fsyncsPerCall?: number;
  readonly flushesLimit?: number;
}

/**
 * One durable verdict (LD-1): `gatedVerdict` (the board method: PASS only if
 * the exact 95% CI is bounded and its upper bound is within the limit)
 * against {@link durableLimit}. Without judgeability the status is
 * "not judged", except that a bounded CI past the limit is still a FAIL: a
 * slow durable path fails even a smoke run (LD-4).
 */
export function durableVerdict(
  profile: LimitsProfile,
  variant: DurableVariant,
  conc: number,
  fsyncP99Ms: number,
  baselineP99: readonly number[],
  treatmentP99: readonly number[],
  judgeability: Judgeability,
): DurableVerdict {
  const base = gatedVerdict(conc, baselineP99, treatmentP99, durableLimit(profile, variant, conc, fsyncP99Ms));
  const bounded = base.summary.ci.bounded;
  let status: DurableStatus;
  let note: string | null = null;
  if (bounded && !base.pass) {
    status = 'FAIL';
    if (!judgeability.judged) note = `not judged (${judgeability.reasons.join('; ')}), but the CI's upper bound is past the limit`;
  } else if (!judgeability.judged) {
    status = 'not judged';
    note = judgeability.reasons.join('; ');
  } else if (!bounded) {
    status = 'FAIL';
    note = `the CI is unbounded at n=${base.summary.n} in a full run`;
  } else {
    status = 'PASS';
  }
  return { ...base, variant, baseLimitMs: gatedLimit(profile, DURABLE_BASE[variant], conc), fsyncP99Ms, status, note };
}

/**
 * The durable exit code: 1 when any verdict is a FAIL (a bounded CI past its
 * limit, in any run; an unbounded CI in a judged run), or when a full run
 * can't be judged. A quick run whose CIs are unbounded or within their
 * limits exits 0 without a judged verdict.
 */
export function durableExitCode(verdicts: readonly DurableVerdict[], judgeability: Judgeability, quick: boolean): 0 | 1 {
  if (verdicts.some((v) => v.status === 'FAIL')) return 1;
  if (!quick && !judgeability.judged) return 1;
  return 0;
}

/**
 * A durable cell with a run the gate refused for a durable wait past the
 * timeout (D9 `slow`), confirmed by the journal's own counter (19-16, CTO
 * decision: Option B). Never PASS, never a latency FAIL: an infrastructure
 * refusal is not a latency sample. The session finishes the other cells.
 */
export interface InvalidCell {
  readonly variant: DurableVariant;
  readonly conc: number;
  readonly limitMs: number;
  readonly baseLimitMs: number;
  readonly fsyncP99Ms: number;
  readonly status: 'invalid: environment';
  readonly note: string;
}

export type DurableCell = DurableVerdict | InvalidCell;

export const isInvalidCell = (cell: DurableCell): cell is InvalidCell => cell.status === 'invalid: environment';

/** The key of a durable cell (variant and N), as {@link judgeDurable}'s `invalid` map uses it. */
export const durableCellKey = (variant: DurableVariant, conc: number): string => `${variant}@${conc}`;

export interface DurableJudgement {
  readonly profile: LimitsProfile;
  readonly fsyncP99Ms: number;
  readonly judgeability: Judgeability;
  /** Per durable variant, one cell per N of {@link DURABLE_CONC}, against B1′: a verdict, or invalid. Both variants block. */
  readonly verdicts: Readonly<Record<DurableVariant, readonly DurableCell[]>>;
  /** 1: a FAIL, or a full run that can't be judged; ENVIRONMENT_EXIT_CODE: invalid cells only; 0: neither. */
  readonly exitCode: 0 | 1 | typeof ENVIRONMENT_EXIT_CODE;
}

/**
 * Durable mode's verdicts and exit code: G0′d − B1′ (W1) and Gp′d − B1′ (Wg)
 * at every N, each against its durable limit. A cell in `invalid` (keyed by
 * {@link durableCellKey}, valued by its reason) is "invalid: environment" and
 * is not judged; `p99s` is not asked for it.
 *
 * Under `board`, F is the session's `fsyncP99Ms` for every cell and `cellRuns`
 * is not read. Under `ci` (board, 2026-12-26) `cellRuns` is required: each
 * cell's F is {@link cellDiskP99} of its own runs, and in a judged run a cell
 * whose flushes or journal `fsync`s per call are over {@link CI_FLUSHES_PER_CALL}
 * is a FAIL. A run that isn't judged only reports them (one short repetition
 * is too noisy to fail on).
 */
export function judgeDurable(
  profile: LimitsProfile,
  fsyncP99Ms: number,
  p99s: (variant: 'B1' | DurableVariant, conc: number) => readonly number[],
  judgeability: Judgeability,
  quick: boolean,
  invalid: ReadonlyMap<string, string> = new Map(),
  cellRuns?: CellRuns,
): DurableJudgement {
  if (profile === 'ci' && cellRuns === undefined) throw new Error('latency-gated: the ci profile needs each cell’s own runs');
  const judge = (variant: DurableVariant): DurableCell[] =>
    DURABLE_CONC.map((c): DurableCell => {
      const note = invalid.get(durableCellKey(variant, c));
      const runs = profile === 'ci' ? cellRuns!(variant, c) : null;
      if (note === undefined) {
        const F = runs === null ? fsyncP99Ms : cellDiskP99(runs);
        const v = durableVerdict(profile, variant, c, F, p99s('B1', c), p99s(variant, c), judgeability);
        if (runs === null) return v;
        const flushesPerCall = cellMedian(runs.map((r) => r.flushesPerCall), 'a cell’s flushes per call');
        const fsyncsPerCall = cellMedian(runs.map((r) => r.fsyncsPerCall), 'a cell’s fsyncs per call');
        const flushesLimit = CI_FLUSHES_PER_CALL[c]!;
        const counted = { ...v, flushesPerCall, fsyncsPerCall, flushesLimit };
        const over = [
          ...(flushesPerCall <= flushesLimit ? [] : [`${flushesPerCall} flushes a call`]),
          ...(fsyncsPerCall <= flushesLimit ? [] : [`${fsyncsPerCall} fsyncs a call`]),
        ];
        if (!judgeability.judged || over.length === 0) return counted;
        const why = `${over.join(' and ')}, over the limit of ${flushesLimit}`;
        return { ...counted, status: 'FAIL', note: v.note === null ? why : `${v.note}; ${why}` };
      }
      // Never judged, so only reported: with no finished run to take the disk from, the session's F.
      const F = runs === null || runs.length === 0 ? fsyncP99Ms : cellDiskP99(runs);
      return {
        variant,
        conc: c,
        limitMs: durableLimit(profile, variant, c, F),
        baseLimitMs: gatedLimit(profile, DURABLE_BASE[variant], c),
        fsyncP99Ms: F,
        status: 'invalid: environment',
        note,
      };
    });
  const verdicts = { G0d: judge('G0d'), Gpd: judge('Gpd') };
  const all = [...verdicts.G0d, ...verdicts.Gpd];
  const judged = all.filter((cell): cell is DurableVerdict => !isInvalidCell(cell));
  const base = durableExitCode(judged, judgeability, quick);
  const exitCode = base !== 0 ? base : judged.length < all.length ? ENVIRONMENT_EXIT_CODE : 0;
  return { profile, fsyncP99Ms, judgeability, verdicts, exitCode };
}

/** One repetition of a durable cell, for {@link cellLine}. */
export interface CellRep extends DurableRunFigures {
  readonly rep: number;
  readonly p99: number;
  readonly baselineP99: number;
  readonly flushP99Ms: number;
}

/** The `ci` log's one line for a cell: every repetition's figures (ms). */
export function cellLine(cell: string, limitMs: number, reps: readonly CellRep[]): string {
  const all = (of: (r: CellRep) => number | null | undefined) => reps.map((r) => String(of(r))).join(' ');
  return (
    `cell ${cell} (limit ${limitMs} ms), reps ${all((r) => r.rep)} | p99 ${all((r) => r.p99)} | B1′ p99 ${all((r) => r.baselineP99)} | ` +
    `disk fsync p99 ${all((r) => r.diskFsyncP99Ms)} | journal flush p99 ${all((r) => r.flushP99Ms)} | flushes a call ${all((r) => r.flushesPerCall)} | ` +
    `fsyncs a call ${all((r) => r.fsyncsPerCall)}`
  );
}

/** A failed durable run's journal, as its child reports it (19-16, CTO decision 3). */
export interface FailedRunJournal {
  readonly flushes: number;
  readonly flushP99Ms: number;
  /** The longest flush (lock taken to released) and lock wait the run saw, from the flush stamps. */
  readonly flushMaxMs: number;
  readonly lockWaitMaxMs: number;
  readonly durableWaitP99Ms: number;
  readonly durableTimeouts: number;
}

/** A durable child's report of a refusal its journal confirms (D9 `slow`): the refused call, its time, the journal. */
export interface EnvironmentRefusal {
  /** The refused call's number in the run (warm-up included), and how long it took. */
  readonly refusedCall: number;
  readonly refusedAfterMs: number;
  readonly journal: FailedRunJournal;
}

const finiteField = (record: Record<string, unknown>, field: string, where: string): number => {
  const value = record[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`latency-gated: ${where}.${field} is ${JSON.stringify(value) ?? String(value)}, not a finite number of at least 0`);
  }
  return value;
};

/**
 * Checks and rebuilds a child's environment refusal (its `environment`
 * member). Throws unless every field is a finite number of at least 0 and the
 * journal counted at least one durable-wait timeout: a refusal the journal
 * doesn't confirm is an error, never "environment".
 */
export function readEnvironmentRefusal(raw: unknown): EnvironmentRefusal {
  const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
  if (!isRecord(raw) || !isRecord(raw.journal)) throw new Error('latency-gated: an environment refusal needs refusedCall, refusedAfterMs and journal');
  const j = raw.journal;
  const journal: FailedRunJournal = {
    flushes: finiteField(j, 'flushes', 'journal'),
    flushP99Ms: finiteField(j, 'flushP99Ms', 'journal'),
    flushMaxMs: finiteField(j, 'flushMaxMs', 'journal'),
    lockWaitMaxMs: finiteField(j, 'lockWaitMaxMs', 'journal'),
    durableWaitP99Ms: finiteField(j, 'durableWaitP99Ms', 'journal'),
    durableTimeouts: finiteField(j, 'durableTimeouts', 'journal'),
  };
  if (journal.durableTimeouts < 1) throw new Error('latency-gated: a refusal the journal does not count as a durable-wait timeout is not an environment refusal');
  return { refusedCall: finiteField(raw, 'refusedCall', 'refusal'), refusedAfterMs: finiteField(raw, 'refusedAfterMs', 'refusal'), journal };
}

/** The one line an environment refusal is reported with. */
export function environmentLine(cell: string, rep: number, r: EnvironmentRefusal): string {
  return (
    `invalid: environment: ${cell} rep ${rep}: call ${r.refusedCall} refused after ${r.refusedAfterMs} ms ` +
    `(durable-wait timeout; the journal counted ${r.journal.durableTimeouts}); flushes ${r.journal.flushes}, ` +
    `flush p99 ${r.journal.flushP99Ms} ms, max ${r.journal.flushMaxMs} ms, lock wait max ${r.journal.lockWaitMaxMs} ms`
  );
}

/**
 * LD-4's stub delay for one durable run: its limit (from the session's first
 * fsync reference) plus `beyondMs`. Every call waits for at least one journal
 * `fsync`, so every call takes longer than the limit plus `beyondMs`.
 */
export function stubDelayBeyondLimit(profile: LimitsProfile, variant: DurableVariant, conc: number, fsyncP99Ms: number, beyondMs: number): number {
  if (!(Number.isFinite(beyondMs) && beyondMs > 0)) throw new Error(`latency-gated: the stub needs a positive number of ms beyond the limit, got ${beyondMs}`);
  return durableLimit(profile, variant, conc, fsyncP99Ms) + beyondMs;
}

// ─── The child: one Gp′ run per process ─────────────────────────────────────

/** What the orchestrator sends a Gp′ child on stdin. */
export interface GatedRunSpec extends GatedRunKey {
  readonly warm: number;
  readonly measured: number;
  readonly stubDelayMs: number;
  readonly identity: { readonly issuerUrl: string; readonly token: string };
  /** 19-16 prep: the benchmark's client transport (client-transport.ts); absent: `harness`. */
  readonly clientTransport?: ClientTransportKind;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function runGatedChild(): Promise<ChildResult> {
  const spec = JSON.parse(await readStdin()) as GatedRunSpec;
  if (spec.variant !== GATED_VARIANT) throw new Error(`latency-gated: this child runs ${GATED_VARIANT} only, not ${spec.variant}`);
  selectClientTransport(spec.clientTransport);
  const verifier = await createOidcVerifier({
    issuers: [{ issuer: spec.identity.issuerUrl, audiences: [ENDPOINT] }],
    allowInsecureLocalhost: true,
    maxKeyAgeMs: 86_400_000,
  });
  await verifier.verifyAccessToken(spec.identity.token);
  const identity: IdentitySetup = { issuerUrl: spec.identity.issuerUrl, verifier, token: spec.identity.token };
  const harness = await makeGated(identity, { totalCalls: spec.warm + spec.measured, stubDelayMs: spec.stubDelayMs });
  try {
    const loopDelay = startLoopDelay();
    const conditions: RunConditions = runConditions();
    const result = await closedLoop((i) => harness.call(i), spec.conc, spec.warm, spec.measured);
    const eldMaxMs = loopDelay();
    return {
      // ChildResult's key types name the ungated variants; the orchestrator validates against the gated key.
      workload: spec.workload as ChildResult['workload'],
      layer: spec.layer,
      variant: spec.variant as unknown as ChildResult['variant'],
      conc: spec.conc,
      rep: spec.rep,
      protocol: harness.protocol,
      ...result,
      conditions,
      jwksFetches: verifier.fetchCounts().jwks,
      eldMaxMs,
    };
  } finally {
    await harness.close();
  }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runGatedChild().then(
    (result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`, () =>
        process.exit(error instanceof EraError ? ERA_EXIT_CODE : 1),
      );
    },
  );
}
