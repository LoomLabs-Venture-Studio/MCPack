/**
 * 18-19: the plan-gated latency workload (LC-1), its verdict (LC-2) and the
 * self-test that a slow gated path fails the harness (LC-3). No latency
 * number is asserted here: the judged run is `latency-v2.ts --gated`.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { startIssuerServer } from './support/identity-kit.js';
import type { IssuerServer } from './support/identity-kit.js';
import { BENCH_TOOL, w1Args } from './harness/corpus.js';
import { ENDPOINT } from './harness/latency-variants.js';
import {
  BOARD_LIMITS,
  CI_LIMITS,
  DEFAULT_LIMITS_PROFILE,
  GATED_VARIANT,
  GATED_WORKLOAD,
  LIMITS_PROFILES,
  gatedArgs,
  gatedExitCode,
  gatedLimit,
  gatedPlan,
  gatedPlanRequest,
  gatedRulebook,
  gatedVerdict,
  isLimitsProfile,
  judgeGated,
  makeGated,
} from './harness/latency-gated.js';
import type { GatedModeVariant } from './harness/latency-gated.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

describe('LC-1: the gated workload', () => {
  let issuers: IssuerServer;
  beforeAll(async () => {
    issuers = await startIssuerServer();
  });
  afterAll(async () => {
    await issuers.close();
  });

  it('LC-1: bench_noop needs a plan with a measure, target, hold, denyIf and rolling cap; every other tool is harmless', () => {
    const rb = gatedRulebook();
    const rule = rb.tools[BENCH_TOOL.name]!;
    expect(rule).toMatchObject({ needsPlan: true, measure: { arg: '/amount' }, target: { arg: '/currency' } });
    expect(rule.hold?.approvalThreshold).toBeGreaterThan(0);
    expect(rule.denyIf).toHaveLength(1);
    expect(rb.rollingCaps?.[0]?.tools).toEqual([BENCH_TOOL.name]);
    const others = Object.entries(rb.tools).filter(([name]) => name !== BENCH_TOOL.name);
    expect(others).toHaveLength(50);
    expect(others.every(([, r]) => r.needsPlan === false)).toBe(true);
    expect(gatedPlanRequest(22_000)).toMatchObject({ tools: [BENCH_TOOL.name], limits: { [BENCH_TOOL.name]: { max_calls: 22_000 } } });
    expect(gatedArgs(1, 'pln_x')).toEqual({ ...w1Args(1), plan_handle: 'pln_x' });
  });

  it('LC-1: the plan is declared once and every call reserves on the in-memory store', async () => {
    const issuer = issuers.addIssuer('lc1');
    const verifier = await createOidcVerifier({ issuers: [{ issuer: issuer.issuer, audiences: [ENDPOINT] }], allowInsecureLocalhost: true });
    const token = issuer.mint({}, { aud: ENDPOINT, ttlSeconds: 600 });
    const harness = await makeGated({ issuerUrl: issuer.issuer, verifier, token }, { totalCalls: 10 });
    try {
      expect(harness.protocol).toBe('2026-07-28');
      expect(harness.planHandle).toMatch(/^pln_/);
      for (let i = 0; i < 5; i++) expect((await harness.call(i)).isError).toBeFalsy();
      const counts: Record<string, number> = {};
      for await (const [key] of harness.store.scan('')) {
        const kind = key.split('/')[0]!;
        counts[kind] = (counts[kind] ?? 0) + 1;
      }
      expect(counts.plan).toBe(1);
      // 19-15: a settled call named by its decision ID leaves no operation record (deleted in its settlement's batch).
      expect(counts.op).toBeUndefined();
      expect(counts.usage).toBe(1);
      expect(counts.rolling).toBe(1);
      // Past the plan's max_calls the call is refused, so the plan really gates.
      for (let i = 5; i < 10; i++) await harness.call(i);
      expect((await harness.call(10)).isError).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('LC-1: run order is B1′, G0′, Gp′ on even repetitions and the reverse on odd ones', () => {
    const plan = gatedPlan({ reps: 15, conc: [1, 32] });
    expect(plan).toHaveLength(15 * 2 * 3);
    expect(plan.slice(0, 3).map((r) => r.variant)).toEqual(['B1', 'G0', GATED_VARIANT]);
    expect(plan.slice(6, 9).map((r) => r.variant)).toEqual([GATED_VARIANT, 'G0', 'B1']);
    expect(plan.every((r) => r.layer === 'L1' && (r.variant === GATED_VARIANT) === (r.workload === GATED_WORKLOAD))).toBe(true);
    for (const conc of [1, 32]) {
      for (const variant of ['B1', 'G0', GATED_VARIANT]) {
        expect(plan.filter((r) => r.conc === conc && r.variant === variant).map((r) => r.rep)).toEqual([...Array(15).keys()]);
      }
    }
  });
});

describe('LC-2: the verdict', () => {
  const base = Array.from({ length: 15 }, () => 1);

  it('LC-2: the verdict uses the CI upper bound, not the Hodges–Lehmann estimate', () => {
    // Most differences small, a few large: HL under 1 ms, CI upper bound over it.
    const treat = [...Array.from({ length: 13 }, (_, i) => 0.1 + i * 0.01), 10, 10].map((d) => 1 + d);
    const v = gatedVerdict(1, base, treat, 1);
    expect(v.limitMs).toBe(1);
    expect(v.summary.hodgesLehmann).toBeLessThanOrEqual(1);
    expect(v.summary.ci.upper!).toBeGreaterThan(1);
    expect(v.pass).toBe(false);
    expect(gatedExitCode([v], false)).toBe(1);

    const ok = gatedVerdict(1, base, base.map((b, i) => b + 0.1 + i * 0.01), 1);
    expect(ok.pass).toBe(true);
    expect(ok.summary.ci.upper!).toBeLessThanOrEqual(1);
    expect(gatedExitCode([ok], false)).toBe(0);
    // The limit is the one given: 2 ms here.
    expect(gatedVerdict(32, base, base.map((b) => b + 1.5), 2).pass).toBe(true);
    expect(gatedVerdict(32, base, base.map((b) => b + 2.5), 2).pass).toBe(false);
  });

  it('LC-2: an unbounded CI fails a full run and is not judged in a quick one', () => {
    const one = gatedVerdict(1, [1], [1.1], 1);
    expect(one.judged).toBe(false);
    expect(gatedExitCode([one], false)).toBe(1);
    expect(gatedExitCode([one], true)).toBe(0);
    const slow = gatedVerdict(1, [1, 1, 1, 1, 1, 1], [5, 5, 5, 5, 5, 5], 1);
    expect(slow.judged).toBe(true);
    expect(gatedExitCode([slow], true)).toBe(1);
  });
});

describe('LC-4: limits profiles (ADR-002 decision 6, board 2026-12-08)', () => {
  it('LC-4: the profiles hold exactly the board’s numbers, and board is the default', () => {
    // Board machine, judged (D-18-47): no plan 1 / 2 ms, plan 1.5 / 20 ms.
    expect(BOARD_LIMITS).toStrictEqual({ G0: { 1: 1, 32: 2 }, [GATED_VARIANT]: { 1: 1.5, 32: 20 } });
    // GitHub's runners, ceilings (D-18-48): no plan 50 ms, plan 150 ms, at both N.
    expect(CI_LIMITS).toStrictEqual({ G0: { 1: 50, 32: 50 }, [GATED_VARIANT]: { 1: 150, 32: 150 } });
    expect(LIMITS_PROFILES).toStrictEqual({ board: BOARD_LIMITS, ci: CI_LIMITS });
    expect(DEFAULT_LIMITS_PROFILE).toBe('board');
    // Frozen all the way down, so nothing at run time can loosen them.
    for (const table of Object.values(LIMITS_PROFILES)) {
      expect(Object.isFrozen(table)).toBe(true);
      for (const byConc of Object.values(table)) expect(Object.isFrozen(byConc)).toBe(true);
    }
    expect(Object.isFrozen(LIMITS_PROFILES)).toBe(true);
    expect(gatedLimit('board', GATED_VARIANT, 32)).toBe(20);
    expect(gatedLimit('ci', 'G0', 1)).toBe(50);
    expect(() => gatedLimit('board', 'G0', 8)).toThrow(/no limit for G0 at N=8/);
    expect(['board', 'ci'].every(isLimitsProfile)).toBe(true);
    expect(['', 'Board', 'toString', '__proto__'].some(isLimitsProfile)).toBe(false);
  });

  /** Run p99s by repetition: B1′ at 1 ms, each other variant at 1 ms plus its added ms at that N. */
  const runsWith =
    (added: Readonly<Record<'G0' | typeof GATED_VARIANT, Readonly<Record<number, number>>>>) =>
    (variant: GatedModeVariant, conc: number): number[] =>
      Array.from({ length: 15 }, (_, i) => 1 + (variant === 'B1' ? 0 : added[variant][conc]!) + i * 0.001);

  it('LC-4: a G0′ failure alone makes the exit code non-zero (both variants block)', () => {
    // Gp′ well within its board limits (1.5 / 20 ms); G0′ 1.2 ms over B1′ at N=1, past its 1 ms.
    const g0Fails = runsWith({ G0: { 1: 1.2, 32: 0.5 }, [GATED_VARIANT]: { 1: 0.5, 32: 5 } });
    const board = judgeGated('board', g0Fails, false);
    expect(board.verdicts[GATED_VARIANT].map((v) => [v.conc, v.limitMs, v.pass])).toEqual([
      [1, 1.5, true],
      [32, 20, true],
    ]);
    expect(board.verdicts.G0.map((v) => [v.conc, v.limitMs, v.pass])).toEqual([
      [1, 1, false],
      [32, 2, true],
    ]);
    expect(board.exitCode).toBe(1);
    // The same runs pass under the CI ceilings; and with G0′ within its limit the board profile passes.
    expect(judgeGated('ci', g0Fails, false).exitCode).toBe(0);
    expect(judgeGated('board', runsWith({ G0: { 1: 0.5, 32: 0.5 }, [GATED_VARIANT]: { 1: 0.5, 32: 5 } }), false).exitCode).toBe(0);
    // Past the CI ceiling, G0′ alone fails the CI profile too; so does Gp′ alone.
    expect(judgeGated('ci', runsWith({ G0: { 1: 0.5, 32: 60 }, [GATED_VARIANT]: { 1: 0.5, 32: 5 } }), false).exitCode).toBe(1);
    expect(judgeGated('ci', runsWith({ G0: { 1: 0.5, 32: 0.5 }, [GATED_VARIANT]: { 1: 160, 32: 5 } }), false).exitCode).toBe(1);
  });
});

describe('LC-3: self-test', () => {
  it('LC-3: a stub adding 3 ms per gated call makes the harness exit non-zero under the board limits', () => {
    // Through the pinned tsx (`npx --no-install tsx`), as CI runs the harness.
    // The board profile explicitly (Gp′ 1.5 ms at N=1): the CI ceilings would let a 3 ms stub pass.
    const run = spawnSync(
      'npx',
      ['--no-install', 'tsx', 'test/harness/latency-v2.ts', '--gated', '--quick', '--reps', '6', '--stub-delay-ms', '3', '--limits', 'board'],
      { cwd: ROOT, encoding: 'utf8', timeout: 600_000 },
    );
    expect(run.status, run.stderr.slice(-2000)).toBe(1);
    // 19-16 prep: the harness client transport (the default) still sees the 3 ms stub.
    expect(run.stdout).toMatch(/^client transport: harness$/m);
    const line = run.stdout.split('\n').find((l) => l.startsWith('gated Gp′ − B1′ (blocking, board limits)'));
    expect(line).toMatch(/N=1: HL \d+(\.\d+)? ms \(95% CI [^)]+; limit 1\.5 ms\) FAIL/);
    // The stub blocks the event loop for 3 ms per gated call (Atomics.wait), in
    // series with the gated path and its GC pauses, so each Gp′ run's p99 rises
    // by at least 3 ms over a path that already does more per call than B1′.
    // 2.5 ms leaves room for pairing noise between separate processes.
    // A timer stub could not promise this: GC ran inside its idle sleep, and
    // GitHub's runners measured 1.2–2.5 ms.
    const hl = Number(/N=1: HL ([\d.]+) ms/.exec(line!)![1]);
    expect(hl).toBeGreaterThanOrEqual(2.5);
  }, 600_000);
});
