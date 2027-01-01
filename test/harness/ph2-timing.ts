/**
 * PH-2 timing class (ADR-003 §1 rule (b), pre-registered method; D-18-10).
 * Kept out of the vitest/coverage suite: the text and shape half of PH-2 is
 * in test/declare-intent.test.ts and stays blocking there.
 *
 * Measure: server-side time from receiving the call (gate.callTool) to the
 * decision (the stage-6 refusal), with the in-memory store, so no durable
 * write or network wait is in it.
 *
 * Classes: a garbage handle, a handle whose plan was compacted away, and
 * another principal's live handle. Three repeats; each runs 1,000 calls per
 * class, interleaved, and an A/A control: two more batches of 1,000 garbage
 * calls.
 *
 * Verdict:
 * - a class "differs" from garbage in a repeat when the medians differ by
 *   more than 25 µs AND a two-sided Mann–Whitney test gives p < 0.01;
 * - LEAK when the compacted or the foreign class differs in at least 2 of the
 *   3 repeats (exit 1);
 * - INVALID when the A/A control differs in more than 1 repeat (exit 2):
 *   rerun on a quieter machine, never loosen the rule;
 * - otherwise PASS (exit 0).
 *
 * Usage:
 *   npx tsx test/harness/ph2-timing.ts [--quick] [--inject-delay-us N]
 *
 * `--quick` runs 200 calls per batch (a smoke run; the CI job runs the full
 * 1,000). `--inject-delay-us N` busy-waits N µs on the store read of the
 * foreign handle's plan: the self-test, which must report LEAK.
 */
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { createBuildBackend } from '../../src/backend.js';
import type { BuildToolDefinition } from '../../src/backend.js';
import type { Principal } from '../../src/contracts.js';
import { MCPackEngine } from '../../src/core.js';
import { createGate } from '../../src/gate.js';
import { keyCheckValue } from '../../src/keys/provider.js';
import type { LoadedKey, LoadedKeyRing } from '../../src/keys/provider.js';
import { planKeyOf, principalDigest } from '../../src/plans/plan-store.js';
import type { PlanRecord } from '../../src/plans/plan-store.js';
import { snapshotRoleConfig } from '../../src/roles.js';
import { normaliseRulebook, policyHash } from '../../src/rulebook/validate.js';
import { createMemoryStateStore } from '../../src/state/memory-store.js';
import type { StateStore } from '../../src/state/store.js';

/** Pre-registered thresholds (ADR-003 §1 rule (b)). */
export const GAP_US = 25;
export const ALPHA = 0.01;
export const REPEATS = 3;

/** Median of a sample. */
export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 via erf). */
function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/**
 * Two-sided Mann–Whitney U test, normal approximation with tie correction
 * and continuity correction (fine for n = 1,000 per side).
 */
export function mannWhitneyP(a: readonly number[], b: readonly number[]): number {
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((x, y) => x.v - y.v);
  const n1 = a.length;
  const n2 = b.length;
  const n = n1 + n2;
  let rankSumA = 0;
  let tieTerm = 0;
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && all[j + 1]!.v === all[i]!.v) j += 1;
    const rank = (i + j) / 2 + 1;
    const t = j - i + 1;
    tieTerm += t * t * t - t;
    for (let k = i; k <= j; k += 1) if (all[k]!.g === 0) rankSumA += rank;
    i = j + 1;
  }
  const u = rankSumA - (n1 * (n1 + 1)) / 2;
  const mean = (n1 * n2) / 2;
  const variance = ((n1 * n2) / 12) * (n + 1 - tieTerm / (n * (n - 1)));
  if (variance <= 0) return 1;
  const z = (Math.abs(u - mean) - 0.5) / Math.sqrt(variance);
  return Math.min(1, 2 * (1 - normalCdf(z)));
}

/** Does `b` differ from `a` under the pre-registered rule? Times in µs. */
export function differs(a: readonly number[], b: readonly number[]): { gapUs: number; p: number; differs: boolean } {
  const gapUs = Math.abs(median(a) - median(b));
  const p = mannWhitneyP(a, b);
  return { gapUs, p, differs: gapUs > GAP_US && p < ALPHA };
}

/** The verdict over the repeats. */
export function verdict(repeats: readonly { foreign: boolean; compacted: boolean; control: boolean }[]): 'PASS' | 'LEAK' | 'INVALID' {
  const count = (key: 'foreign' | 'compacted' | 'control'): number => repeats.filter((r) => r[key]).length;
  if (count('control') > 1) return 'INVALID';
  if (count('foreign') >= 2 || count('compacted') >= 2) return 'LEAK';
  return 'PASS';
}

function busyWaitUs(us: number): void {
  const end = performance.now() + us / 1000;
  while (performance.now() < end) {
    // spin
  }
}

const principal = (subject: string): Principal =>
  Object.freeze({
    kind: 'static', issuer: 'ph2', subject, delegation: Object.freeze([]), scopes: Object.freeze([]),
    quotaKey: `ph2/${subject}`, userKey: `ph2/${subject}`,
  }) as Principal;

/**
 * A random per-process key ring, built like the gate's own fallback for a
 * gate without deployment keys, but held here so the fixture can compute the
 * same keyed digests the plan store writes (R1-B-6). Called once per ring:
 * the content ring keys plan keys, the principal ring keys the caller's
 * pseudonym on plans (board Q6b).
 */
function randomRing(): LoadedKeyRing {
  const key = new Uint8Array(randomBytes(32));
  const active: LoadedKey = Object.freeze({ id: 'ephemeral', key, checkValue: keyCheckValue(key) });
  return Object.freeze({ active, retired: Object.freeze([]), byId: (id: string) => (id === active.id ? active : undefined) });
}

/** A fixture that does not set up its handle classes: a clear stop, never a timing run. */
function fixtureError(detail: string): Error {
  return new Error(`PH-2 fixture: ${detail}. The handle classes are not what they claim to be; no timing was run.`);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { quick: { type: 'boolean', default: false }, 'inject-delay-us': { type: 'string' } },
  });
  const calls = values.quick === true ? 200 : 1000;
  const injectUs = values['inject-delay-us'] === undefined ? 0 : Number(values['inject-delay-us']);
  if (!Number.isFinite(injectUs) || injectUs < 0) throw new Error('--inject-delay-us must be a non-negative number');

  const schema = { type: 'object', properties: { table: { type: 'string' }, rows: { type: 'integer' } }, required: ['table', 'rows'] };
  const { backend, toolDefinitions } = createBuildBackend([
    { name: 'delete_rows', inputSchema: schema as BuildToolDefinition['inputSchema'], handler: () => 'ran' },
  ]);
  const roles = snapshotRoleConfig({ agent: { tools: ['delete_rows'] }, lead: { tools: '*' } }, ['delete_rows'], { mode: 'enforce', allowAll: false });
  const rulebook = normaliseRulebook(
    {
      version: 1,
      tools: { delete_rows: { needsPlan: true, measure: { arg: 'rows', unit: 'rows' } } },
      planApproverRole: 'lead',
      planCaps: { '*': { tools: { delete_rows: { calls: 1000, measure: 100_000 } }, maxExpiresInSeconds: 3600 } },
    },
    { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined },
  );
  const inner = createMemoryStateStore();
  let foreignKey: string | undefined;
  const store: StateStore = {
    durability: inner.durability,
    sharing: inner.sharing,
    open: () => inner.open(),
    getMany: inner.getMany,
    get: async (key, opts) => {
      const result = await inner.get(key, opts);
      if (injectUs > 0 && key === foreignKey) busyWaitUs(injectUs);
      return result as never;
    },
    commit: (batch, opts) => inner.commit(batch, opts),
    scan: (prefix, opts) => inner.scan(prefix, opts),
    close: () => inner.close(),
  };
  const engine = new MCPackEngine(toolDefinitions, { roles });
  const ring = randomRing();
  const principalRing = randomRing();
  const gate = createGate({
    mode: 'enforce',
    engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(['delete_rows']),
    serverInfo: { name: 'ph2', version: '0' }, schemas: new Map([['delete_rows', schema]]),
    rulebook, policyHash: policyHash(rulebook), store, contentKey: () => ring, principalKey: () => principalRing,
  });
  const me = principal('me');
  const other = principal('other');
  const signal = new AbortController().signal;
  const declare = async (p: Principal): Promise<string> => {
    const result = await gate.callTool(p, 'declare_intent', { goal: 'ph2', tools: ['delete_rows'] }, signal);
    return (JSON.parse((result.content[0] as { text: string }).text) as { plan_handle: string }).plan_handle;
  };
  const foreign = await declare(other);
  const compacted = await declare(me);
  // Plans store the keyed digest of the owner's quota key (R1-B-6), so tell
  // the two plans apart by that digest under the gate's own principal key
  // (board Q6b). Plan keys stay under the content key (planKeyOf below).
  const mine = principalDigest(principalRing, me);
  const theirs = principalDigest(principalRing, other);
  const plans: { key: string; plan: PlanRecord }[] = [];
  for await (const [key, entry] of inner.scan('plan/')) plans.push({ key, plan: entry.value as PlanRecord });
  const own = plans.filter((p) => p.plan.principalKey === mine);
  const others = plans.filter((p) => p.plan.principalKey === theirs);
  if (plans.length !== 2 || own.length !== 1 || others.length !== 1) {
    throw fixtureError(
      `expected 2 plans, one per principal; found ${plans.length} (${own.length} the caller's, ${others.length} the other principal's)`,
    );
  }
  // Compacted: the caller's own handle whose plan is gone from the store.
  await inner.commit({ put: { [own[0]!.key]: null } });
  foreignKey = others[0]!.key;
  // Guard: each class is what it claims to be, checked on the store itself.
  if (planKeyOf(ring, compacted) !== own[0]!.key || (await inner.get(own[0]!.key)) !== undefined) {
    throw fixtureError('the compacted handle does not name a deleted plan of the caller');
  }
  const foreignPlan = (await inner.get<PlanRecord>(foreignKey))?.value;
  if (planKeyOf(ring, foreign) !== foreignKey || foreignPlan?.principalKey !== theirs || foreignPlan.status !== 'approved') {
    throw fixtureError('the foreign handle does not name a live, approved plan of another principal');
  }
  const garbage = (): string => `pln_${Math.random().toString(36).slice(2).padEnd(32, 'x').slice(0, 32)}`;

  const expectedText = 'Refused: plan_handle is not valid for this caller.';
  const time = async (handle: string): Promise<number> => {
    const start = performance.now();
    const result = await gate.callTool(me, 'delete_rows', { table: 't', rows: 1, plan_handle: handle }, signal);
    const elapsed = (performance.now() - start) * 1000;
    const text = (result.content[0] as { text: string }).text;
    if (!text.startsWith(expectedText)) throw new Error(`unexpected answer: ${text}`);
    return elapsed;
  };

  // Warm up the JIT on every path.
  for (let i = 0; i < 300; i += 1) {
    await time(garbage());
    await time(compacted);
    await time(foreign);
  }

  const results: { foreign: boolean; compacted: boolean; control: boolean }[] = [];
  for (let r = 0; r < REPEATS; r += 1) {
    const batches = { garbage: [] as number[], compacted: [] as number[], foreign: [] as number[], a1: [] as number[], a2: [] as number[] };
    for (let i = 0; i < calls; i += 1) {
      // Interleaved, so drift hits every class alike.
      batches.garbage.push(await time(garbage()));
      batches.compacted.push(await time(compacted));
      batches.foreign.push(await time(foreign));
      batches.a1.push(await time(garbage()));
      batches.a2.push(await time(garbage()));
    }
    const f = differs(batches.garbage, batches.foreign);
    const c = differs(batches.garbage, batches.compacted);
    const a = differs(batches.a1, batches.a2);
    results.push({ foreign: f.differs, compacted: c.differs, control: a.differs });
    const fmt = (d: { gapUs: number; p: number; differs: boolean }): string =>
      `gap ${d.gapUs.toFixed(2)} µs, p ${d.p.toExponential(2)}${d.differs ? ' DIFFERS' : ''}`;
    console.log(
      `repeat ${r + 1}: median garbage ${median(batches.garbage).toFixed(2)} µs | foreign ${fmt(f)} | compacted ${fmt(c)} | A/A ${fmt(a)}`,
    );
  }
  engine.destroy();
  const outcome = verdict(results);
  console.log(
    `PH-2 timing verdict: ${outcome} (${calls} calls per class per repeat, ${REPEATS} repeats` +
      `${injectUs > 0 ? `, injected ${injectUs} µs on the foreign path` : ''})`,
  );
  return outcome === 'PASS' ? 0 : outcome === 'LEAK' ? 1 : 2;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error);
    process.exit(3);
  },
);
