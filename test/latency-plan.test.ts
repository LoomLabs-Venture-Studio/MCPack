import { describe, expect, it } from 'vitest';
import { carriesContext, judgedPlan, pairInOrder, wrapPlan } from './harness/latency-plan.js';
import type { RunKey } from './harness/latency-variants.js';

const FULL = { reps: 15, contextReps: 5, conc: [1, 8, 32, 128], judgedConc: [1, 32], contextConc: [1, 32] };
const QUICK = { reps: 1, contextReps: 1, conc: [1, 32], judgedConc: [1, 32], contextConc: [1, 32] };
const label = (r: RunKey): string => `${r.workload}/${r.layer}/${r.variant}@${r.conc}#${r.rep}`;
const count = (plan: readonly RunKey[], f: (r: RunKey) => boolean): number => plan.filter(f).length;

describe('pairInOrder', () => {
  it('runs a first on even repetitions and b first on odd ones', () => {
    const key = { workload: 'W1', layer: 'L1', conc: 1 } as const;
    expect(pairInOrder({ ...key, rep: 0 }, 'B1', 'G0').map((r) => r.variant)).toEqual(['B1', 'G0']);
    expect(pairInOrder({ ...key, rep: 1 }, 'B1', 'G0').map((r) => r.variant)).toEqual(['G0', 'B1']);
  });
});

describe('judgedPlan (full)', () => {
  const plan = judgedPlan(FULL);

  it('has 15 B1′ and 15 G0′ runs at each judged N (W1, L1)', () => {
    for (const conc of [1, 32]) {
      for (const variant of ['B1', 'G0'] as const) {
        expect(count(plan, (r) => r.workload === 'W1' && r.layer === 'L1' && r.variant === variant && r.conc === conc)).toBe(15);
      }
    }
  });

  it('has 5 repetitions of every context cell', () => {
    for (const conc of [8, 128]) {
      expect(count(plan, (r) => r.layer === 'L1' && r.variant === 'B1' && r.conc === conc)).toBe(5);
      expect(count(plan, (r) => r.layer === 'L1' && r.variant === 'G0' && r.conc === conc)).toBe(5);
    }
    for (const conc of [1, 32]) {
      expect(count(plan, (r) => r.workload === 'W1c' && r.conc === conc)).toBe(5);
      expect(count(plan, (r) => r.layer === 'L2' && r.variant === 'B1' && r.conc === conc)).toBe(5);
      expect(count(plan, (r) => r.layer === 'L2' && r.variant === 'G0' && r.conc === conc)).toBe(5);
    }
  });

  it('spreads context repetitions over repetitions 0, 3, 6, 9 and 12', () => {
    const reps = [...new Set(plan.filter((r) => r.layer === 'L2').map((r) => r.rep))];
    expect(reps).toEqual([0, 3, 6, 9, 12]);
    expect(carriesContext(15, 5)).toBe(false);
  });

  it('runs every judged pair back to back, B1′ first on even repetitions and G0′ first on odd ones', () => {
    for (let i = 0; i < plan.length; i++) {
      const r = plan[i]!;
      if (r.workload !== 'W1' || r.layer !== 'L1' || ![1, 32].includes(r.conc)) continue;
      const first = r.rep % 2 === 0 ? 'B1' : 'G0';
      if (r.variant !== first) continue;
      const next = plan[i + 1]!;
      expect(label(next)).toBe(label({ ...r, variant: first === 'B1' ? 'G0' : 'B1' }));
    }
  });

  it('never plans a wrap variant', () => {
    expect(count(plan, (r) => r.variant === 'B1w' || r.variant === 'W0')).toBe(0);
  });

  it('has 110 runs in all', () => {
    expect(plan).toHaveLength(110);
  });
});

describe('judgedPlan (quick)', () => {
  it('is one repetition of the accepted per-N order', () => {
    expect(judgedPlan(QUICK).map(label)).toEqual([
      'W1/L1/B1@1#0',
      'W1/L1/G0@1#0',
      'W1c/L1/G0@1#0',
      'W1/L2/B1@1#0',
      'W1/L2/G0@1#0',
      'W1/L1/B1@32#0',
      'W1/L1/G0@32#0',
      'W1c/L1/G0@32#0',
      'W1/L2/B1@32#0',
      'W1/L2/G0@32#0',
    ]);
  });
});

describe('wrapPlan', () => {
  it('runs B1′, B1w′, W0′ on even repetitions and the reverse on odd ones', () => {
    const plan = wrapPlan({ reps: 2, conc: [1] });
    expect(plan.map(label)).toEqual([
      'W1/L1/B1@1#0',
      'W1/L1/B1w@1#0',
      'W1/L1/W0@1#0',
      'W1/L1/W0@1#1',
      'W1/L1/B1w@1#1',
      'W1/L1/B1@1#1',
    ]);
  });

  it('has 15 runs of each variant at N = 1 and 32 in a full run', () => {
    const plan = wrapPlan({ reps: 15, conc: [1, 32] });
    expect(plan).toHaveLength(90);
    for (const conc of [1, 32]) {
      for (const variant of ['B1', 'B1w', 'W0'] as const) {
        expect(count(plan, (r) => r.variant === variant && r.conc === conc)).toBe(15);
      }
    }
  });
});
