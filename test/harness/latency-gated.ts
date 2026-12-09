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
 * @since v2.0 (Phase 18, plan 18-19)
 */

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { assemble, servingSurface, startAssembled } from '../../src/serve.js';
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
  ERA_EXIT_CODE,
  EraError,
  PROTOCOL,
  closedLoop,
  runConditions,
} from './latency-variants.js';
import type { ChildResult, Harness, IdentitySetup, RunConditions } from './latency-variants.js';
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
  const client = new Client({ name: 'latency-gated', version: '0' }, { versionNegotiation: { mode: { pin: PROTOCOL } } });
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    fetch: (u: string | URL, init?: RequestInit) => face(new Request(u, init)),
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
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
  const assembled = assemble(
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
    const declared = await client.callTool({ name: 'declare_intent', arguments: gatedPlanRequest(opts.totalCalls) });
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
    const handle = planHandle;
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

// ─── The child: one Gp′ run per process ─────────────────────────────────────

/** What the orchestrator sends a Gp′ child on stdin. */
export interface GatedRunSpec extends GatedRunKey {
  readonly warm: number;
  readonly measured: number;
  readonly stubDelayMs: number;
  readonly identity: { readonly issuerUrl: string; readonly token: string };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function runGatedChild(): Promise<ChildResult> {
  const spec = JSON.parse(await readStdin()) as GatedRunSpec;
  if (spec.variant !== GATED_VARIANT) throw new Error(`latency-gated: this child runs ${GATED_VARIANT} only, not ${spec.variant}`);
  const verifier = await createOidcVerifier({
    issuers: [{ issuer: spec.identity.issuerUrl, audiences: [ENDPOINT] }],
    allowInsecureLocalhost: true,
    maxKeyAgeMs: 86_400_000,
  });
  await verifier.verifyAccessToken(spec.identity.token);
  const identity: IdentitySetup = { issuerUrl: spec.identity.issuerUrl, verifier, token: spec.identity.token };
  const harness = await makeGated(identity, { totalCalls: spec.warm + spec.measured, stubDelayMs: spec.stubDelayMs });
  try {
    const conditions: RunConditions = runConditions();
    const result = await closedLoop((i) => harness.call(i), spec.conc, spec.warm, spec.measured);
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
