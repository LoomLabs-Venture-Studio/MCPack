/**
 * The latency harness's run order (board, 2026-12-07): which runs, in which
 * order, each to be its own process. Pure; `latency-v2.ts` executes it.
 *
 * - Judged mode: per repetition, per N, B1′ and G0′ back to back, B1′ first
 *   on even repetitions and G0′ first on odd ones. Context repetitions
 *   (N = 8 and 128 at L1, W1c, L2) ride on repetitions 0, 3, 6, ... until
 *   `contextReps` of them are placed, so they spread over the session.
 * - Wrap mode: per repetition, per N, B1′, B1w′, W0′ on even repetitions and
 *   the reverse on odd ones, so both W0′ pairs alternate their order.
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

import type { RunKey, Variant } from './latency-variants.js';

/** Two variants back to back: `a` first on even repetitions, `b` first on odd ones. */
export function pairInOrder(key: Omit<RunKey, 'variant'>, a: Variant, b: Variant): RunKey[] {
  const order = key.rep % 2 === 0 ? [a, b] : [b, a];
  return order.map((variant) => ({ ...key, variant }));
}

export interface JudgedPlanOptions {
  readonly reps: number;
  readonly contextReps: number;
  readonly conc: readonly number[];
  readonly judgedConc: readonly number[];
  readonly contextConc: readonly number[];
}

/** Whether judged repetition `rep` also carries a context repetition. */
export function carriesContext(rep: number, contextReps: number): boolean {
  return rep % 3 === 0 && rep / 3 < contextReps;
}

/** Every run of the default (judged) mode, in order. */
export function judgedPlan(opts: JudgedPlanOptions): RunKey[] {
  const plan: RunKey[] = [];
  for (let rep = 0; rep < opts.reps; rep++) {
    const context = carriesContext(rep, opts.contextReps);
    for (const conc of opts.conc) {
      if (opts.judgedConc.includes(conc) || context) {
        plan.push(...pairInOrder({ workload: 'W1', layer: 'L1', conc, rep }, 'B1', 'G0'));
      }
      if (opts.contextConc.includes(conc) && context) {
        plan.push({ workload: 'W1c', layer: 'L1', variant: 'G0', conc, rep });
        plan.push(...pairInOrder({ workload: 'W1', layer: 'L2', conc, rep }, 'B1', 'G0'));
      }
    }
  }
  return plan;
}

/** Every run of wrap mode, in order: B1′, B1w′, W0′ on even repetitions, the reverse on odd ones. */
export function wrapPlan(opts: { readonly reps: number; readonly conc: readonly number[] }): RunKey[] {
  const plan: RunKey[] = [];
  for (let rep = 0; rep < opts.reps; rep++) {
    for (const conc of opts.conc) {
      const order: Variant[] = rep % 2 === 0 ? ['B1', 'B1w', 'W0'] : ['W0', 'B1w', 'B1'];
      for (const variant of order) plan.push({ workload: 'W1', layer: 'L1', variant, conc, rep });
    }
  }
  return plan;
}
