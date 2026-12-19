/**
 * Board decision 5 (2026-12-19; `21-CONTEXT.md`, "Board decisions at close-out"): a watch copy's `authorized` and
 * `completed` records name the plan the call presented and would have used, exactly as an enforce copy's records do for
 * the same call; enforce's records are unchanged.
 *
 * Enforce's rule, mirrored: a record names the plan stage 6 found usable, set on the staged call once the plan check
 * and the rolling caps have passed (`src/pipeline/stages.ts`). So a call stage 7 holds names it, and a call a rolling
 * cap refuses doesn't (its `denied` record is built from the call before the plan is attached).
 *
 * One script runs through a watch gate and an enforce gate, each over its own real file store; per call, the plan IDs
 * on watch's records must be the ones on enforce's. Both journals' chains verify, and `mcpack journal verify` passes.
 */
import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { GateMode } from '../src/contracts.js';
import type { Rulebook } from '../src/rulebook/types.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { ALICE, RULEBOOK, json, journalEvidence, journalHome, key, ring, startGate } from './support/journal-gate.js';
import type { GateKeys, JournalGate } from './support/journal-gate.js';

const roots: string[] = [];
const open: JournalGate[] = [];
afterEach(async () => {
  for (const g of open.splice(0)) await g.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** The shared rulebook, with a rolling cap on refunds (50,000 cents a day) so a cap can refuse after the plan check. */
const PLAN_RULEBOOK: Rulebook = {
  ...RULEBOOK,
  rollingCaps: [...(RULEBOOK.rollingCaps ?? []), { id: 'refunds-day', tools: ['issue_refund'], windowSeconds: 86_400, measure: 50_000 }],
} as Rulebook;

/** Each call of the script, by the key its records are found under (the refund's target, or the tool). */
const CALLS = ['inv-1', 'inv-2', 'inv-3', 'inv-4', 'inv-5', 'inv-6', 'note'] as const;

/** Run the script in one mode; every caller record after the gate stops, with the chain and `journal verify` checked. */
async function script(mode: GateMode): Promise<{ readonly plans: readonly string[]; readonly byCall: Readonly<Record<string, [string, string | null][]>> }> {
  const home = await journalHome('mcpack-watch-plan-');
  roots.push(home.root);
  const keys: GateKeys = { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) };
  const g = await startGate(home, { keys, rulebook: PLAN_RULEBOOK, mode });
  open.push(g);

  const plan = await g.planHandle();
  const narrow = json(await g.call(ALICE, 'declare_intent', { goal: 'one invoice', tools: ['issue_refund'], targets: { issue_refund: ['inv-1'] } }));
  expect(narrow.status).toBe('approved');
  const refund = (invoice_id: string, amount: number, extra: Record<string, unknown> = {}) => g.call(ALICE, 'issue_refund', { invoice_id, amount, ...extra });
  // inv-1: within everything. inv-2: over the 10,000-cent threshold (stage 7 holds). inv-3: over the rolling cap.
  await refund('inv-1', 100, { plan_handle: plan });
  await refund('inv-2', 25_000, { plan_handle: plan });
  await refund('inv-3', 60_000, { plan_handle: plan });
  // inv-4: no plan. inv-5: a handle no plan has. inv-6: a plan that names only inv-1.
  await refund('inv-4', 100);
  await refund('inv-5', 100, { plan_handle: 'no-such-plan' });
  await refund('inv-6', 100, { plan_handle: narrow.plan_handle });
  // A tool that needs no plan, called with a handle: no plan check runs.
  await g.call(ALICE, 'note', { text: 'n', plan_handle: plan });

  await g.settled();
  open.splice(open.indexOf(g), 1);
  await g.close();
  const found = await journalEvidence(home, keys);
  expect(found.chain.ok, JSON.stringify(found.chain)).toBe(true);
  expect(found.verifyExit, found.verifyErr).toBe(0);
  const records = found.records.map((r) => r.record as unknown as CallerEvidenceRecord).filter((r) => 'principalKey' in r);
  const plans = records.filter((r) => r.phase === 'plan').map((r) => r.planId!);
  const byCall: Record<string, [string, string | null][]> = {};
  for (const r of records) {
    if (r.phase === 'plan') continue;
    const target = (r.facts as { target?: unknown } | null)?.target;
    const at = typeof target === 'string' ? target : r.tool!;
    (byCall[at] ??= []).push([r.phase, r.planId]);
  }
  return { plans, byCall };
}

/** Plan IDs by their order of declaration (`P1`, `P2`), so two runs compare. */
const named = (run: Awaited<ReturnType<typeof script>>): Record<string, [string, string | null][]> =>
  Object.fromEntries(
    Object.entries(run.byCall).map(([call, rows]) => [call, rows.map(([phase, id]): [string, string | null] => [phase, id === null ? null : `P${run.plans.indexOf(id) + 1}`])]),
  );

describe('watch records name the plan (board decision 5, 2026-12-19), through real gates over the file store', () => {
  it('per call, watch\'s authorized and completed records name the plan enforce\'s records name; enforce\'s are unchanged; both chains verify', async () => {
    const watch = await script('watch');
    const enforce = await script('enforce');
    expect(watch.plans).toHaveLength(2);
    expect(enforce.plans).toHaveLength(2);
    for (const id of [...watch.plans, ...enforce.plans]) expect(id).toMatch(/^plan_[A-Za-z0-9_-]{22}$/);

    // Enforce, as before this change: its records name the plan stage 6 found usable, and nothing else does.
    expect(named(enforce)).toEqual({
      'inv-1': [['authorized', 'P1'], ['completed', 'P1']],
      'inv-2': [['held', 'P1']],
      'inv-3': [['denied', null]],
      'inv-4': [['denied', null]],
      'inv-5': [['denied', null]],
      'inv-6': [['denied', null]],
      note: [['authorized', null], ['completed', null]],
    });
    // Watch forwards every call, and its two records name what enforce's records name for that call.
    expect(named(watch)).toEqual({
      'inv-1': [['authorized', 'P1'], ['completed', 'P1']],
      'inv-2': [['authorized', 'P1'], ['completed', 'P1']],
      'inv-3': [['authorized', null], ['completed', null]],
      'inv-4': [['authorized', null], ['completed', null]],
      'inv-5': [['authorized', null], ['completed', null]],
      'inv-6': [['authorized', null], ['completed', null]],
      note: [['authorized', null], ['completed', null]],
    });
    const plansOf = (run: Awaited<ReturnType<typeof script>>, call: string): (string | null)[] => [...new Set(named(run)[call]!.map(([, id]) => id))];
    for (const call of CALLS) expect(plansOf(watch, call), call).toEqual(plansOf(enforce, call));
  });
});
