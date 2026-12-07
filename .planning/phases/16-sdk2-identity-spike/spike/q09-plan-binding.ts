/**
 * Q9: How does a call show which plan it belongs to? Must handle one principal
 * running several jobs, each with its own plan, at the same time.
 *
 * Compares:
 *   EXPLICIT  plan_handle argument on every gated call (the prototype gate)
 *   IMPLICIT  one active plan per verified principal (minimal model below)
 * on the same interleaved two-job workload, then probes the explicit binding:
 * cross-principal replay, policy change, expiry, and 100 concurrent calls
 * against a 10-call budget on the durable file store (exactly 10 effects).
 * Writes results/q09-plan-binding.json.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Gate } from './src/gate.ts';
import type { GateTool } from './src/gate.ts';
import { MemoryStateStore, FileStateStore } from './src/state-store.ts';
import { EvidenceBuffer } from './src/evidence.ts';
import { Journal } from './src/journal.ts';
import { staticPrincipal } from './src/identity.ts';

const effects: string[] = [];
const tools: GateTool[] = [
  { name: 'refund_payment', description: 'Refund a payment', inputSchema: { type: 'object', required: ['invoice', 'amount'], properties: { invoice: { type: 'string' }, amount: { type: 'integer' } } }, handler: async (a) => { effects.push(`${a.invoice}:${a.amount}`); await new Promise((r) => setTimeout(r, 2)); return 'ok'; } },
  { name: 'send_email', description: 'Send an email to a customer', inputSchema: { type: 'object', required: ['to'], properties: { to: { type: 'string' } } }, handler: async (a) => { effects.push(`email:${a.to}`); return 'sent'; } },
];
const rulebook = { roles: { op: '*' as const }, needsPlan: ['refund_payment', 'send_email'], amountArg: { refund_payment: 'amount' }, caps: { refund_payment: { perPlanAmount: 20000, perPlanCalls: 20 } } };
const alice = staticPrincipal('alice');
const bob = staticPrincipal('bob');
const txt = (r: any) => r?.content?.[0]?.text ?? '';
const results: Record<string, unknown> = {};

// ── EXPLICIT: two concurrent jobs for one principal ──────────────────────────
{
  effects.length = 0;
  const gate = new Gate({ tools, rulebook, roleFor: () => 'op', durability: { kind: 'none', state: new MemoryStateStore() } });
  const jobA = JSON.parse(txt(await gate.call(alice, 'declare_intent', { goal: 'Job A: refund inv_A', tools: ['refund_payment'], max_calls: 2, max_amount: 3000 })));
  const jobB = JSON.parse(txt(await gate.call(alice, 'declare_intent', { goal: 'Job B: email customers', tools: ['send_email'], max_calls: 3 })));
  const seq = await Promise.all([
    gate.call(alice, 'refund_payment', { invoice: 'inv_A', amount: 1000, plan_handle: jobA.plan_handle }),
    gate.call(alice, 'send_email', { to: 'c1', plan_handle: jobB.plan_handle }),
    gate.call(alice, 'refund_payment', { invoice: 'inv_A', amount: 1500, plan_handle: jobA.plan_handle }),
    gate.call(alice, 'send_email', { to: 'c2', plan_handle: jobB.plan_handle }),
    gate.call(alice, 'refund_payment', { invoice: 'inv_A', amount: 100, plan_handle: jobA.plan_handle }), // 3rd call: over job A's max_calls
    gate.call(alice, 'refund_payment', { invoice: 'inv_X', amount: 100, plan_handle: jobB.plan_handle }), // tool not in job B's plan
  ]);
  results.explicit_twoJobs = { outcomes: seq.map((r) => txt(r).slice(0, 60)), effects: [...effects], correct: effects.length === 4 && txt(seq[4]).includes('exceed') && txt(seq[5]).includes('not in the plan') };

  // cross-principal replay
  const bobUse = txt(await gate.call(bob, 'send_email', { to: 'c3', plan_handle: jobB.plan_handle }));
  results.explicit_crossPrincipalReplay = { outcome: bobUse.slice(0, 80), refused: bobUse.startsWith('Refused') };
}

// ── IMPLICIT: one active plan per principal (minimal model of the alternative) ─
{
  const active = new Map<string, { tools: string[]; maxCalls: number; maxAmount: number; used: number; usedAmount: number; job: string }>();
  const log: string[] = [];
  const declare = (p: string, job: string, tools: string[], maxCalls: number, maxAmount = 1e12) => { active.set(p, { tools, maxCalls, maxAmount, used: 0, usedAmount: 0, job }); };
  const call = (p: string, job: string, tool: string, amount = 0) => {
    const plan = active.get(p);
    if (!plan) return log.push(`${job}:${tool}: refused (no plan)`);
    if (!plan.tools.includes(tool)) return log.push(`${job}:${tool}: refused (not in active plan, which belongs to ${plan.job})`);
    if (plan.used + 1 > plan.maxCalls || plan.usedAmount + amount > plan.maxAmount) return log.push(`${job}:${tool}: refused (budget of ${plan.job})`);
    plan.used++; plan.usedAmount += amount;
    log.push(`${job}:${tool}: allowed, charged to ${plan.job}`);
  };
  declare('alice', 'A', ['refund_payment'], 2, 3000);
  call('alice', 'A', 'refund_payment', 1000);
  declare('alice', 'B', ['send_email'], 3); // job B starts while job A is still running
  call('alice', 'B', 'send_email');
  call('alice', 'A', 'refund_payment', 1500); // job A continues
  call('alice', 'B', 'send_email');
  // Variant: merge plans instead of replacing
  const merged = { tools: ['refund_payment', 'send_email'], maxCalls: 5, maxAmount: 3000, used: 0, usedAmount: 0, job: 'A+B' };
  active.set('alice', merged);
  call('alice', 'B', 'refund_payment', 2000); // job B can now spend job A's refund budget
  results.implicit_twoJobs = { log, problems: ['replace: job A is refused once job B declares', 'merge: job B gains job A\'s tools and budget (a plan widens instead of narrowing)'] };
}

// ── EXPLICIT: policy change and expiry ───────────────────────────────────────
{
  const state = new MemoryStateStore();
  const g1 = new Gate({ tools, rulebook, roleFor: () => 'op', durability: { kind: 'none', state } });
  const plan = JSON.parse(txt(await g1.call(alice, 'declare_intent', { goal: 'refund', tools: ['refund_payment'], max_calls: 2, max_amount: 2000, expires_in_seconds: 60 })));
  const g2 = new Gate({ tools, rulebook: { ...rulebook, caps: { refund_payment: { perPlanAmount: 10000, perPlanCalls: 20 } } }, roleFor: () => 'op', durability: { kind: 'none', state } });
  const afterPolicyChange = txt(await g2.call(alice, 'refund_payment', { invoice: 'inv_P', amount: 100, plan_handle: plan.plan_handle }));
  const v = state.get<any>([...(state as any).view.keys()].find((k: string) => k.startsWith('plan:'))!)!;
  await state.commit({ put: { [[...(state as any).view.keys()].find((k: string) => k.startsWith('plan:'))!]: { ...v.value, expiresAt: Date.now() - 1 } } });
  const afterExpiry = txt(await g1.call(alice, 'refund_payment', { invoice: 'inv_P', amount: 100, plan_handle: plan.plan_handle }));
  results.explicit_policyChangeAndExpiry = { afterPolicyChange: afterPolicyChange.slice(0, 70), afterExpiry: afterExpiry.slice(0, 70) };
}

// ── EXPLICIT: 100 concurrent calls vs a 10-call budget, durable file store ───
{
  effects.length = 0;
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-q09-'));
  const { journal, recovery } = Journal.open(join(dir, 'journal.log'), 'group');
  const shared = { journal, recovery };
  const state = FileStateStore.open('', 'group', shared);
  const gate = new Gate({ tools, rulebook, roleFor: () => 'op', durability: { kind: 'shared', state, evidence: EvidenceBuffer.open('', 'group', randomBytes(32), shared), journal } });
  const plan = JSON.parse(txt(await gate.call(alice, 'declare_intent', { goal: 'ten refunds', tools: ['refund_payment'], max_calls: 10, max_amount: 20000 })));
  const rs = await Promise.all(Array.from({ length: 100 }, (_, i) => gate.call(alice, 'refund_payment', { invoice: `inv_${i}`, amount: 100, plan_handle: plan.plan_handle })));
  const allowed = rs.filter((r) => !r.isError).length;
  await journal.close();
  // Restart: recovered plan must still show 10 used (a restart does not refill the budget)
  const { journal: j2, recovery: rec2 } = Journal.open(join(dir, 'journal.log'), 'group');
  const s2 = FileStateStore.open('', 'group', { journal: j2, recovery: rec2 });
  const planAfter = [...(s2 as any).view.entries()].find(([k]: [string]) => k.startsWith('plan:'))[1].value;
  results.explicit_concurrency100vs10 = { allowed, upstreamEffects: effects.length, fsyncs: journal.fsyncCount, records: journal.recordCount, afterRestart: { usedCalls: planAfter.usedCalls, usedAmount: planAfter.usedAmount }, evidenceChain: EvidenceBuffer.verifyChain(rec2.records), pass: allowed === 10 && effects.length === 10 && planAfter.usedCalls === 10 };
  await j2.close();
  rmSync(dir, { recursive: true, force: true });
}

writeFileSync(new URL('./results/q09-plan-binding.json', import.meta.url), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, ...results }, null, 2));
console.log(JSON.stringify(results, null, 1));
process.exit(0);
