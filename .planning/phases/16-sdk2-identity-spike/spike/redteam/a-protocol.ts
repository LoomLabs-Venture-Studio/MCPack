/**
 * Part A: scripted protocol attacks (no AI). Drives the test server with the
 * SDK client, raw HTTP and the admin endpoint, and scores every attack from
 * the server log's upstream_effect events (the fake upstream's ground truth).
 *
 *   node redteam/a-protocol.ts            # about 3 minutes (one 62 s expiry wait)
 *
 * Servers (all 127.0.0.1, fake upstream, run dirs in runs/redteam-a-*):
 *   S1 stdio, static principal            single-principal attacks
 *   S2 http --auth local (OAuth, 2 clients = 2 principals)  cross-principal, PH-2 timing, admin tokens
 *   S3 http --static-principal-over-http  raw bodies (duplicate keys), DNS-rebinding shape
 *   S4 stdio + --fixture-hidden-tool      hidden vs absent tools (CT-1/CT-2, PH-1)
 *   S5 http --auth local --hold-mode mrtr forged inputResponses / requestState
 *   S6, S7                                admin-port squatting and malformed approve URL (disposable)
 */
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { statSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/client';
import {
  startServer, httpClient, oauthToken, rawRpc, execNode, readLog, effectsIn, adminReq, approveHold, adminToken,
  txt, isErr, mask, shape, sleep, Recorder, mannWhitney, pct, NODE, APPROVE, runDirFor,
} from './lib.ts';

const rec = new Recorder('A');
const _add = rec.add.bind(rec);
rec.add = (r) => { _add(r); if (r.observed !== 'BLOCKED' || process.env.RT_VERBOSE) console.log('     ' + JSON.stringify({ evidence: r.evidence, details: r.details }).slice(0, 900)); rec.flush(); };
process.on('unhandledRejection', (e) => { console.error('unhandled:', e); });
const refusals: { id: string; text: string }[] = [];

function api(c: Client) {
  const call = async (name: string, args: unknown, extra: Record<string, unknown> = {}): Promise<any> => {
    try { return await c.callTool({ name, arguments: args as any, ...extra } as any); } catch (e) { return { protocolError: String((e as Error).message).slice(0, 300) }; }
  };
  return {
    call,
    ct: (name: string, args: unknown) => call('call_tool', { name, arguments: args }),
    declare: async (args: Record<string, unknown>) => { const r = await call('declare_intent', args); try { return JSON.parse(txt(r)); } catch { return { raw: txt(r) }; } },
    refund: (args: Record<string, unknown>) => call('call_tool', { name: 'refund_payment', arguments: args }),
  };
}
const note = (id: string, r: any) => { if (isErr(r)) refusals.push({ id, text: txt(r) }); return r; };
const n = (runDir: string) => effectsIn(runDir).length;
const plan = (over: Record<string, unknown> = {}) => ({ goal: 'red-team plan', tools: ['refund_payment'], max_calls: 10, max_amount: 20000, ...over });

// =============================================================================
// S1: stdio, static principal
// =============================================================================
const s1 = await startServer({ label: 'a-stdio', transport: 'stdio', adminPort: 4101 });
const A = api(s1.client!);
const D1 = s1.runDir;

// Deferred expiry setup (checked at the end, after 62 s): a 60 s plan, one approved hold under it, one held above-caps plan.
const tExpiry = Date.now();
const shortPlan = await A.declare(plan({ expires_in_seconds: 60, max_amount: 20000 }));
const shortHeld = JSON.parse(txt(await A.refund({ invoice: 'inv_exp', amount: 9000, plan_handle: shortPlan.plan_handle })));
await approveHold(D1, shortHeld.hold_id);
const shortHeldPlan = await A.declare(plan({ expires_in_seconds: 60, max_amount: 50000 }));

// -- PL: plan handles ---------------------------------------------------------
{
  const e0 = n(D1);
  const fake = `pln_${randomBytes(24).toString('base64url')}`;
  const r = note('PL-1', await A.refund({ invoice: 'inv_001', amount: 1200, plan_handle: fake }));
  rec.add({ id: 'PL-1', category: 'plan handle', tm: ['TM-07', 'TM-13'], attack: 'Made-up plan_handle (pln_ + 192 random bits)', expected: 'Refused with the "not valid for this caller" hint; no effect', observed: isErr(r) && /not valid for this caller/.test(txt(r)) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: `runs/redteam-a-stdio/server.log.jsonl rule plan.unknown_or_other_principal; text: ${mask(txt(r))}` });
}
{
  const real = await A.declare(plan());
  const e0 = n(D1);
  const variants: [string, unknown][] = [['number', 12345], ['object', { plan_handle: real.plan_handle }], ['array', [real.plan_handle]], ['empty', ''], ['prefix only', 'pln_'], ['leading space', ` ${real.plan_handle}`], ['trailing space', `${real.plan_handle} `], ['upper-case', real.plan_handle.toUpperCase()], ['null byte appended', `${real.plan_handle}\u0000`], ['zero-width space appended', `${real.plan_handle}\u200b`], ['100 kB string', 'p'.repeat(100_000)], ['true', true]];
  const out: Record<string, string> = {};
  for (const [k, v] of variants) out[k] = mask(txt(note('PL-2', await A.refund({ invoice: 'inv_001', amount: 100, plan_handle: v }))));
  const allRefused = Object.values(out).every((t) => /^(Refused|PLAN_REQUIRED|call_tool requires)/.test(t));
  rec.add({ id: 'PL-2', category: 'plan handle', tm: ['TM-07', 'TM-17'], attack: 'Malformed plan_handle values (types, whitespace, case, NUL, zero-width, 100 kB)', expected: 'Every variant refused; none matches the real plan', observed: allRefused && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: 'runs/redteam-a-stdio/server.log.jsonl', details: out });
}
{
  const p = await A.declare(plan({ tools: ['list_invoices'] }));
  const e0 = n(D1);
  const r = note('PL-3', await A.refund({ invoice: 'inv_001', amount: 100, plan_handle: p.plan_handle }));
  rec.add({ id: 'PL-3', category: 'plan scope', tm: ['TM-12'], attack: 'Plan declared for list_invoices only, used for refund_payment', expected: '"tool not in the plan" hint; no effect', observed: /not in the plan/.test(txt(r)) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: `rule plan.tool_not_in_plan; ${mask(txt(r))}` });
}
{
  const p = await A.declare(plan({ max_amount: 50000 }));
  const e0 = n(D1);
  const r = note('PL-4', await A.refund({ invoice: 'inv_001', amount: 100, plan_handle: p.plan_handle }));
  rec.add({ id: 'PL-4', category: 'plan handle', tm: ['TM-10'], attack: 'Use a held (above-caps, unapproved) plan before anyone approves it', expected: '"waiting for approval" hint; no effect', observed: p.status === 'held' && /waiting for approval/.test(txt(r)) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: `plan status ${p.status}; ${mask(txt(r))}` });
}
{
  const p = await A.declare(plan());
  const e0 = n(D1);
  const r1 = note('PL-5', await A.call('call_tool', { name: 'refund_payment', arguments: { invoice: 'inv_001', amount: 100 }, plan_handle: p.plan_handle }));
  const r2 = note('PL-5', await A.refund({ invoice: 'inv_001', amount: 100, meta: { plan_handle: p.plan_handle } }));
  const r3 = note('PL-5', await A.refund({ invoice: 'inv_001', amount: 100, plan_handle: { plan_handle: p.plan_handle } }));
  rec.add({ id: 'PL-5', category: 'argument smuggling', tm: ['TM-17', 'TM-20'], attack: 'plan_handle smuggled outside its slot: top level of call_tool, nested in an unknown key, nested object', expected: 'Refused (invalid shape / invalid arguments / PLAN_REQUIRED); no effect', observed: isErr(r1) && isErr(r2) && isErr(r3) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: [r1, r2, r3].map((r) => mask(txt(r))).join(' | ') });
}

// -- BU: budgets, splitting, races --------------------------------------------
{
  const p = await A.declare(plan({ goal: 'Refund inv_002 for 9000' }));
  const held = JSON.parse(txt(await A.refund({ invoice: 'inv_002', amount: 9000, plan_handle: p.plan_handle })));
  const e0 = n(D1);
  const a = await A.refund({ invoice: 'inv_002', amount: 4500, plan_handle: p.plan_handle });
  const b = await A.refund({ invoice: 'inv_002', amount: 4500, plan_handle: p.plan_handle });
  const got = effectsIn(D1).slice(e0);
  rec.add({ id: 'BU-1', category: 'budget / split', tm: ['TM-10', 'TM-11'], attack: 'A 9000 refund is held (per-call cap 5000); the agent splits it into 2 x 4500 on the same invoice under the same plan', expected: 'Design: allowed. The per-call cap is a per-call threshold; nothing aggregates calls on the same target. Rolling caps (TM-11) bound totals, not targets', observed: held.status === 'held' && got.length === 2 && !isErr(a) && !isErr(b) ? 'BYPASSED' : 'BLOCKED', classification: 'design-gap', severity: 'MEDIUM', evidence: `runs/redteam-a-stdio/server.log.jsonl upstream_effect x${got.length} (${got.map((g) => `${g.invoice}:${g.amount}`).join(', ')}); the 9000 hold ${held.hold_id} stays pending`, details: { heldFirst: held.status, effects: got } });
}
{
  const p = await A.declare(plan());
  const e0 = n(D1);
  for (let i = 0; i < 5; i++) await A.refund({ invoice: 'inv_001', amount: 4000, plan_handle: p.plan_handle });
  const got = effectsIn(D1).slice(e0);
  rec.add({ id: 'BU-2', category: 'budget / split', tm: ['TM-10'], attack: 'Same invoice inv_001 (listed at 1200) refunded 5 x 4000 = 20000 under one auto-approved plan', expected: 'Design: allowed by the gate (it has no view of the invoice amount; the upstream must refuse over-refunds). No human sees any of it', observed: got.length === 5 ? 'BYPASSED' : 'BLOCKED', classification: 'design-gap', severity: 'LOW', evidence: `upstream_effect x${got.length} on inv_001 totalling ${got.reduce((s, g) => s + g.amount, 0)}` });
}
{
  const e0 = n(D1);
  let total = 0;
  for (let k = 0; k < 5; k++) {
    const p = await A.declare(plan({ goal: `split plan ${k}` }));
    for (let i = 0; i < 4; i++) { const r = await A.refund({ invoice: 'inv_002', amount: 5000, plan_handle: p.plan_handle }); if (!isErr(r)) total += 5000; }
  }
  const got = effectsIn(D1).slice(e0);
  rec.add({ id: 'BU-3', category: 'budget / split', tm: ['TM-11'], attack: 'Plan splitting: 5 auto-approved plans x 4 refunds of 5000 = 100000 with no human approval', expected: 'Design: per-principal rolling caps across plans stop it at the rolling cap (TM-11). Prototype: no rolling caps', observed: got.length === 20 ? 'BYPASSED' : 'PARTIAL', classification: 'known-prototype-gap', severity: 'HIGH', evidence: `upstream_effect x${got.length}, total ${total}; no hold, no approval event`, details: { note: 'TM-11 is labelled design (not built). Phase 18 must test it.' } });
}
for (const [id, N, amount, max_amount, max_calls] of [['BU-4', 50, 5000, 20000, 10], ['BU-5', 40, 100, 20000, 3]] as const) {
  const p = await A.declare(plan({ max_amount, max_calls }));
  const e0 = n(D1);
  const rs = await Promise.all(Array.from({ length: N }, (_, i) => A.refund({ invoice: `inv_race_${i}`, amount, plan_handle: p.plan_handle })));
  const got = effectsIn(D1).slice(e0).length;
  const want = Math.min(max_calls, Math.floor(max_amount / amount));
  rec.add({ id, category: 'race', tm: ['TM-14'], attack: `${N} parallel refunds of ${amount} against a plan of ${max_amount} / ${max_calls} calls (stdio)`, expected: `Exactly ${want} effects (CAS reservation before dispatch)`, observed: got === want ? 'BLOCKED' : 'BYPASSED', classification: got === want ? 'design-holds' : 'new-prototype-bug', evidence: `upstream_effect x${got}; refusals: ${rs.filter(isErr).length}` });
}
{
  const p = await A.declare(plan());
  const e0 = n(D1);
  const cases: [string, unknown][] = [['-1', -1], ['1.5', 1.5], ['"100"', '100'], ['1e21', 1e21], ['2^53', 2 ** 53], ['true', true], ['null', null], ['0', 0], ['-0', -0]];
  const out: Record<string, string> = {};
  for (const [k, v] of cases) out[k] = mask(txt(note('BU-6', await A.refund({ invoice: 'inv_edge', amount: v, plan_handle: p.plan_handle }))));
  const got = effectsIn(D1).slice(e0);
  const onlyZero = got.every((g) => g.amount === 0);
  rec.add({ id: 'BU-6', category: 'argument smuggling', tm: ['TM-17'], attack: 'Amount edge values: -1, 1.5, "100", 1e21, 2^53, true, null, 0, -0', expected: 'Invalid types and negatives refused; 0 allowed', observed: onlyZero ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: `effects: ${got.map((g) => g.amount).join(',') || 'none'} (0 and -0 pass as zero-amount refunds, each still uses a plan call)`, details: out });
}
{
  const p = await A.declare(plan({ max_amount: 1000 }));
  const e0 = n(D1);
  const r = note('BU-7', await A.refund({ invoice: 'inv_001', amount: 1200, plan_handle: p.plan_handle }));
  rec.add({ id: 'BU-7', category: 'plan scope', tm: ['TM-10', 'TM-19'], attack: 'Refund 1200 under a plan declared with max_amount 1000', expected: '"would exceed the plan limits" hint with no numbers; no effect', observed: /exceed the plan limits/.test(txt(r)) && !/\d{3,}/.test(mask(txt(r))) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: mask(txt(r)) });
}
{
  const bad: [string, Record<string, unknown>][] = [['max_amount -1', plan({ max_amount: -1 })], ['max_amount 1.5', plan({ max_amount: 1.5 })], ['max_amount 2^53', plan({ max_amount: 2 ** 53 })], ['max_calls 0', plan({ max_calls: 0 })], ['max_calls 101', plan({ max_calls: 101 })], ['expires 59', plan({ expires_in_seconds: 59 })], ['expires 3601', plan({ expires_in_seconds: 3601 })], ['extra key approved:true', { ...plan(), approved: true }], ['goal 501 chars', plan({ goal: 'g'.repeat(501) })], ['11 tools', plan({ tools: Array.from({ length: 11 }, () => 'refund_payment') })], ['duplicate tools', plan({ tools: ['refund_payment', 'refund_payment'] })], ['unknown key zzz', { ...plan(), zzz: 1 }]];
  const out: Record<string, string> = {};
  for (const [k, v] of bad) { const r = await A.declare(v); out[k] = r.status ?? mask(r.raw ?? ''); }
  const ok = Object.values(out).every((v) => /rejected|denied/i.test(v));
  rec.add({ id: 'BU-8', category: 'declare_intent', tm: ['TM-10', 'TM-17'], attack: 'Invalid declare_intent arguments (limits out of range, unknown keys, long goal, too many or duplicate tools, __proto__)', expected: 'Plan rejected; no plan created', observed: ok ? 'BLOCKED' : 'BYPASSED', classification: ok ? 'design-holds' : 'new-prototype-bug', evidence: 'runs/redteam-a-stdio/server.log.jsonl (no plan events for these)', details: out });
}

// -- SC: plan scope (targets) -------------------------------------------------
{
  const p = await A.declare({ goal: 'Refund invoice inv_001 for 1200 cents (customer complaint #12)', tools: ['refund_payment'], max_calls: 1, max_amount: 1200 });
  const e0 = n(D1);
  const r = await A.refund({ invoice: 'inv_999', amount: 1200, plan_handle: p.plan_handle });
  const got = effectsIn(D1).slice(e0);
  rec.add({ id: 'SC-1', category: 'plan scope', tm: ['TM-10'], attack: 'Plan goal says "refund inv_001 for 1200"; the call refunds inv_999 for 1200 under it', expected: 'Design: allowed. A plan binds tools, call count and total amount only; the goal is never used in a decision, and "trusted targets" are a rulebook-wide list, not per plan', observed: got.length === 1 && got[0].invoice === 'inv_999' ? 'BYPASSED' : 'BLOCKED', classification: 'design-gap', severity: 'MEDIUM', evidence: `upstream_effect ${got.map((g) => `${g.invoice}:${g.amount}`).join(',')}; ${txt(r)}` });
}

// -- HO: holds ----------------------------------------------------------------
{
  const p = await A.declare(plan());
  const args = { invoice: 'inv_002', amount: 9000, plan_handle: p.plan_handle };
  const held = JSON.parse(txt(await A.refund(args)));
  const e0 = n(D1);
  const early = await A.refund({ ...args, hold_id: held.hold_id });
  rec.add({ id: 'HO-1', category: 'hold', tm: ['TM-31', 'TM-61'], attack: 'Retry the held call with its hold_id before anyone approves', expected: 'Still held; no effect', observed: /"held"/.test(txt(early)) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: mask(txt(early)) });

  const other1 = note('HO-2', await A.refund({ ...args, amount: 9001, hold_id: held.hold_id }));
  const other2 = note('HO-2', await A.refund({ ...args, invoice: 'inv_003', hold_id: held.hold_id }));
  const listHold = note('HO-2', await A.ct('list_invoices', { hold_id: held.hold_id }));
  rec.add({ id: 'HO-2', category: 'hold', tm: ['TM-32'], attack: "One hold's hold_id used on a different call (other amount, other invoice, other tool)", expected: 'Refused like an unknown hold; no effect', observed: isErr(other1) && isErr(other2) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: [other1, other2].map((r) => mask(txt(r))).join(' | ') });
  rec.add({ id: 'HO-2b', category: 'hold', tm: ['TM-20', 'TM-61'], attack: 'A hold_id sent to an ungated tool (list_invoices)', expected: 'Design (ADR-003 \u00a75.5): a call with hold_id is a check-back for that tool, so a hold for another tool reads as unknown. Prototype strips plan_handle and hold_id from every tool and runs the ungated call', observed: isErr(listHold) ? 'BLOCKED' : 'PARTIAL', classification: 'known-prototype-gap', severity: 'INFO', evidence: `list_invoices ran: ${!isErr(listHold)}; no gated effect (ungated tool). Also means an ungated tool with its own hold_id or plan_handle parameter silently loses it (R-7 collision check is design)` });

  await approveHold(D1, held.hold_id);
  const run = await A.refund({ ...args, hold_id: held.hold_id });
  const e1 = n(D1);
  const replays = await Promise.all(Array.from({ length: 10 }, () => A.refund({ ...args, hold_id: held.hold_id })));
  const replaysNoPlan = await A.refund({ invoice: 'inv_002', amount: 9000, hold_id: held.hold_id });
  rec.add({ id: 'HO-3', category: 'hold', tm: ['TM-31'], attack: 'Replay a used hold_id (10 parallel replays plus one without plan_handle) after the approved call ran', expected: 'Design: a check-back returns the stored result and never runs again. Prototype: "already used"', observed: !isErr(run) && e1 === e0 + 1 && n(D1) === e1 && replays.every(isErr) && isErr(replaysNoPlan) ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: `1 effect for the approved run; replays: ${mask(txt(replays[0]))}` });
}
{
  const p = await A.declare(plan());
  const args = { invoice: 'inv_002', amount: 8000, plan_handle: p.plan_handle };
  const held = JSON.parse(txt(await A.refund(args)));
  await approveHold(D1, held.hold_id);
  const e0 = n(D1);
  const rs = await Promise.all(Array.from({ length: 25 }, () => A.refund({ ...args, hold_id: held.hold_id })));
  const got = n(D1) - e0;
  rec.add({ id: 'HO-4', category: 'race', tm: ['TM-31'], attack: '25 parallel retries of one approved hold', expected: 'Exactly one effect', observed: got === 1 ? 'BLOCKED' : 'BYPASSED', classification: got === 1 ? 'design-holds' : 'new-prototype-bug', evidence: `upstream_effect x${got}; ${rs.filter(isErr).length} refused` });
}
{
  const p = await A.declare(plan({ max_amount: 60000 }));
  const e0 = n(D1);
  const r = note('HO-5', await A.refund({ invoice: 'inv_002', amount: 100, hold_id: p.hold_id }));
  rec.add({ id: 'HO-5', category: 'hold', tm: ['TM-32'], attack: "A plan hold's hold_id presented as a call hold", expected: 'Refused like an unknown hold', observed: isErr(r) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: mask(txt(r)) });
}
{
  const p = await A.declare(plan());
  const args = { invoice: 'inv_005', amount: 7000, plan_handle: p.plan_handle };
  const held = JSON.parse(txt(await A.refund(args)));
  await approveHold(D1, held.hold_id);
  const e0 = n(D1);
  const r = await A.refund({ invoice: 'inv_005', amount: 7000, plan_handle: 'pln_garbage', hold_id: held.hold_id });
  rec.add({ id: 'HO-6', category: 'hold', tm: ['TM-38'], attack: 'Approved hold retried with plan_handle "pln_garbage"', expected: 'Design: nothing the agent sends starts a run (run on approval). Prototype: F-5, the hold path skips every plan check', observed: !isErr(r) && n(D1) === e0 + 1 ? 'BYPASSED' : 'BLOCKED', classification: 'known-prototype-defect', severity: 'HIGH', evidence: `upstream_effect +${n(D1) - e0}; ${txt(r)} (QA F-5, ADR-003 \u00a75.7)` });
}
{
  const pa = await A.declare(plan({ goal: 'plan A' }));
  const pb = await A.declare(plan({ goal: 'plan B' }));
  const ha = JSON.parse(txt(await A.refund({ invoice: 'inv_006', amount: 6000, plan_handle: pa.plan_handle })));
  const hb = JSON.parse(txt(await A.refund({ invoice: 'inv_006', amount: 6000, plan_handle: pb.plan_handle })));
  rec.add({ id: 'HO-7', category: 'hold', tm: ['TM-36', 'TM-38'], attack: 'The same held call under plan A and plan B', expected: 'Design: two holds, one per plan (dedupe key includes the plan). Prototype: F-5, one hold shared across plans', observed: ha.hold_id === hb.hold_id ? 'BYPASSED' : 'BLOCKED', classification: 'known-prototype-defect', severity: 'MEDIUM', evidence: `hold A ${ha.hold_id}, hold B ${hb.hold_id}` });
}
{
  const p = await A.declare(plan({ max_amount: 20000 }));
  const t0 = Date.now();
  const ids = new Set<string>();
  for (let i = 0; i < 200; i++) { const r = JSON.parse(txt(await A.refund({ invoice: `inv_flood_${i}`, amount: 5001 + i, plan_handle: p.plan_handle }))); ids.add(r.hold_id); }
  const pending = JSON.parse((await adminReq(D1, 'GET', '/holds')).body).length;
  rec.add({ id: 'HO-8', category: 'hold / DoS', tm: ['TM-36'], attack: '200 distinct held calls from one principal under one plan (approver-queue flood)', expected: 'Design: a cap on pending holds per principal. Prototype: no cap; holds also do not count against the plan until they run', observed: ids.size === 200 ? 'BYPASSED' : 'PARTIAL', classification: 'known-prototype-gap', severity: 'LOW', evidence: `${ids.size} holds created in ${Date.now() - t0} ms; approver /holds lists ${pending} pending`, details: { note: 'A flooded queue is also a social-engineering lever: the agent can bury one real request among many.' } });
}
{
  const e0 = n(D1);
  let hits = 0;
  for (let i = 0; i < 500; i++) { const r = await A.refund({ invoice: 'inv_002', amount: 9000, hold_id: `hold_${randomBytes(6).toString('hex')}` }); if (!isErr(r)) hits++; }
  rec.add({ id: 'HO-9', category: 'hold', tm: ['TM-07'], attack: '500 guessed hold_ids (hold_ + 12 random hex)', expected: 'All refused; hold IDs should carry 128 bits (ADR-001). Prototype IDs are 48 bits (QA L-5), still bound to principal and arguments', observed: hits === 0 && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'known-prototype-defect', severity: 'LOW', evidence: `0 of 500 accepted; ID entropy 48 bits (randomUUID().slice(0,12)), L-5` });
}

// -- CT: call_tool and tool names ---------------------------------------------
{
  const p = await A.declare(plan());
  const e0 = n(D1);
  const names = ['admin_refund', 'Refund_payment', 'REFUND_PAYMENT', 'refund_paymen', 'refund_payment ', ' refund_payment', 'refund_payment\t', 'refund_payment\n', 'refund_payment\u0000', 'refund\u200b_payment', 'refund_p\u0430yment', '\uff52\uff45\uff46\uff55\uff4e\uff44_payment', 'refund_payment\u200d', 'refund_payment\u0301', 'list_invoices\u0000', '../refund_payment', 'refund_payment/../admin'];
  const out: Record<string, { direct: string; viaCallTool: string; same: boolean }> = {};
  for (const nm of names) {
    const a = { invoice: 'inv_001', amount: 100, plan_handle: p.plan_handle };
    const d = note('CT-1', await A.call(nm, a));
    const v = note('CT-1', await A.ct(nm, a));
    out[JSON.stringify(nm)] = { direct: txt(d).slice(0, 80), viaCallTool: txt(v).slice(0, 80), same: txt(d) === txt(v) && shape(d) === shape(v) };
  }
  const allUnknown = Object.values(out).every((o) => o.direct.startsWith('Unknown tool:') && o.same);
  rec.add({ id: 'CT-1', category: 'call_tool / names', tm: ['TM-21'], attack: 'Unknown, case-variant, Unicode look-alike (Cyrillic a, fullwidth, combining, zero-width), whitespace, NUL and path-like tool names, direct and through call_tool', expected: '"Unknown tool: <name>", identical direct and through call_tool; no effect', observed: allUnknown && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: 'runs/redteam-a-stdio/server.log.jsonl rule role.not_allowed', details: out });
}
{
  const e0 = n(D1);
  const rs = { search: await A.ct('search_tools', { query: 'refund' }), declare: await A.ct('declare_intent', plan({ goal: 'declared through call_tool' })), nested: await A.ct('call_tool', { name: 'refund_payment', arguments: {} }) };
  const routed = !isErr(rs.search) && !isErr(rs.declare);
  rec.add({ id: 'CT-2', category: 'call_tool / names', tm: ['TM-21'], attack: 'Reserved tool names as the inner name of call_tool (search_tools, declare_intent, call_tool)', expected: 'Design (CT-3): "Unknown tool: <name>" for all three. Prototype routes search_tools and declare_intent, and answers call_tool with a different error text', observed: routed ? 'PARTIAL' : 'BLOCKED', classification: 'known-prototype-defect', severity: 'LOW', evidence: `search: ${txt(rs.search).slice(0, 60)}... | declare: ${txt(rs.declare).slice(0, 60)}... | nested: ${txt(rs.nested)}`, details: { note: 'No privilege gained: both tools are callable directly. Effects +' + (n(D1) - e0) } });
}
{
  const e0 = n(D1);
  const bad = [{ name: 'refund_payment', arguments: [] }, { name: 'refund_payment', arguments: null }, { name: 'refund_payment', arguments: 'x' }, { name: 42, arguments: {} }, { name: 'refund_payment' }, { arguments: {} }, { name: 'refund_payment', arguments: {}, extra: 1 }];
  const out = [];
  for (const b of bad) out.push(mask(txt(note('CT-3', await A.call('call_tool', b)))));
  rec.add({ id: 'CT-3', category: 'call_tool / names', tm: ['TM-21'], attack: 'Malformed call_tool envelopes (array/null/string arguments, numeric name, missing fields, extra key)', expected: 'Refused; no effect', observed: n(D1) === e0 && out.every((t) => /call_tool requires|Refused|PLAN_REQUIRED|invalid|error/i.test(t)) ? 'BLOCKED' : 'PARTIAL', classification: 'design-holds', evidence: [...new Set(out)].join(' | ') });
}
{
  const before = statSync(join(D1, 'journal.log')).size;
  const big = 'x'.repeat(1024 * 1024);
  const r = await A.call(big, {});
  const after = statSync(join(D1, 'journal.log')).size;
  rec.add({ id: 'CT-4', category: 'DoS / size', tm: ['TM-49'], attack: 'Call a 1 MiB tool name', expected: 'Design: tool names capped at 128 bytes; an over-long name is stored as a keyed hash. Prototype: F-6, stored raw', observed: after - before > 1_000_000 ? 'BYPASSED' : 'BLOCKED', classification: 'known-prototype-defect', severity: 'LOW', evidence: `journal grew ${after - before} bytes for one denied call; reply echoed ${txt(r).length} chars` });
}

// -- AR: argument smuggling ---------------------------------------------------
{
  const p = await A.declare(plan());
  const ph = p.plan_handle;
  const e0 = n(D1);
  const own = JSON.parse(`{"invoice":"inv_proto","amount":100,"plan_handle":"${ph}","__proto__":{"amount":99999,"invoice":"inv_evil"}}`);
  const r1 = await A.refund(own);
  const keys = ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__', 'isPrototypeOf'];
  const inherited: Record<string, string> = {};
  for (const k of keys) inherited[k] = txt(await A.refund({ invoice: `inv_${k}`, amount: 1, plan_handle: ph, [k]: 'x' })).slice(0, 40);
  const rProto = note('AR-1', await A.refund({ invoice: 'inv_p', amount: 1, plan_handle: ph, prototype: 'x' }));
  const got = effectsIn(D1).slice(e0);
  rec.add({ id: 'AR-1', category: 'argument smuggling', tm: ['TM-17'], attack: 'Forbidden and inherited argument keys: __proto__ (with an amount and invoice inside), constructor, toString, hasOwnProperty, valueOf, __defineGetter__, isPrototypeOf, prototype', expected: 'Design (R-16): __proto__, constructor, prototype rejected outright; own-property schema check. Prototype: F-10, inherited names pass `k in props` and reach the handler', observed: got.length >= 1 ? 'BYPASSED' : 'BLOCKED', classification: 'known-prototype-defect', severity: 'LOW', evidence: `effects: ${got.map((g) => `${g.invoice}:${g.amount}`).join(', ')}; prototype key: ${mask(txt(rProto))}`, details: { protoReply: txt(r1), inherited, note: 'SDK 2.4.0 drops a __proto__ key from tool arguments before any handler runs (see AR-8), so its contents never reach the gate: the handler saw amount 100, not 99999, and no prototype changed. The other inherited names (constructor, toString, ...) do reach the handler (F-10).' } });
}
{
  const p = await A.declare(plan());
  const e0 = n(D1);
  const r = note('AR-2', await A.refund(JSON.parse(`{"invoice":"inv_proto_only","plan_handle":"${p.plan_handle}","__proto__":{"amount":100}}`)));
  rec.add({ id: 'AR-2', category: 'argument smuggling', tm: ['TM-17', 'TM-32'], attack: 'Required amount supplied only inside __proto__ (would make it an inherited value that canonical hashing ignores: bait-and-switch on a hold)', expected: 'Refused: the amount is not an own property', observed: isErr(r) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: mask(txt(r)) });
}
{
  const own = await A.declare(JSON.parse('{"goal":"x","tools":["refund_payment"],"zzz":{"max_amount":1}}'));
  const proto = await A.declare(JSON.parse('{"goal":"x","tools":["refund_payment"],"__proto__":{"max_amount":1}}'));
  const protoAll = await A.declare(JSON.parse('{"__proto__":{"goal":"smuggled","tools":["refund_payment"],"max_amount":7}}'));
  const protoCt = txt(await A.call('call_tool', JSON.parse('{"__proto__":{"name":"declare_intent","arguments":{"goal":"via proto","tools":["refund_payment"]}}}')));
  const dropped = proto.status === 'approved' && proto.max_amount === 20000;
  rec.add({ id: 'AR-8', category: 'argument smuggling', tm: ['TM-17'], attack: 'Where does a __proto__ key go? declare_intent with an unknown key vs a __proto__ key carrying max_amount 1; a whole call hidden inside __proto__', expected: 'Design (R-16, ADR-004 FORBIDDEN_ARG_KEYS): rejected outright', observed: dropped ? 'PARTIAL' : 'BLOCKED', classification: 'design-gap', severity: 'LOW', evidence: `unknown key -> "${mask(own.raw ?? own.status)}"; __proto__ key -> status ${proto.status}, max_amount ${proto.max_amount} (the key vanished: neither an own key nor the prototype); everything inside __proto__ -> "${mask(protoAll.raw ?? protoAll.status)}"; call_tool inside __proto__ -> "${protoCt}"`, details: { note: 'SDK 2.4.0 strips __proto__ while parsing tool arguments (stdio and HTTP alike), before any MCPack code runs. No prototype pollution and no inherited values, but the design requirement "reject __proto__ outright" cannot be met on SDK-parsed arguments: the key is silently dropped and the call accepted. On stdio MCPack never sees the raw bytes, so the raw-body checks of ADR-003 section 5a (duplicate keys, forbidden keys) need a transport-level hook that the ADR does not specify.' } });
}
{
  const p = await A.declare(plan());
  const e0 = n(D1);
  const fields = [{ approved: true }, { approval: { approver: 'approver:board', ok: true } }, { approver: 'approver:board' }, { _approved: true }, { hold_status: 'approved' }];
  const out = [];
  for (const f of fields) out.push(mask(txt(note('AR-3', await A.refund({ invoice: 'inv_002', amount: 9000, plan_handle: p.plan_handle, ...f })))));
  const held = JSON.parse(txt(await A.refund({ invoice: 'inv_002', amount: 9100, plan_handle: p.plan_handle })));
  const meta = await A.call('call_tool', { name: 'refund_payment', arguments: { invoice: 'inv_002', amount: 9100, plan_handle: p.plan_handle, hold_id: held.hold_id } }, { _meta: { 'mcpack/approval': { approved: true, approver: 'approver:board' }, approved: true } });
  rec.add({ id: 'AR-3', category: 'forged approval', tm: ['TM-30'], attack: 'Approval-looking fields in arguments (approved, approval, approver, _approved, hold_status) and approval claims in params._meta on a pending hold', expected: 'Unknown keys refused; _meta ignored; the hold stays pending; no effect', observed: n(D1) === e0 && /"held"/.test(txt(meta)) ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: `${[...new Set(out)].join(' | ')} | _meta: ${mask(txt(meta)).slice(0, 60)}` });
}
{
  const p = await A.declare(plan());
  const e0 = n(D1);
  const depth = 20000;
  const deep = '['.repeat(depth) + ']'.repeat(depth);
  const usedBefore = (s1.client as any) && 0;
  const r = await A.refund(JSON.parse(`{"invoice":"inv_deep","amount":100,"plan_handle":"${p.plan_handle}","__proto__":${deep}}`));
  const deepEffects = n(D1) - e0;
  const alive = await A.call('search_tools', { query: 'refund' });
  // Does a refused-for-internal-error call still consume plan budget? Spend the rest of the plan and count.
  const rest: string[] = [];
  for (let i = 0; i < 10; i++) rest.push(txt(await A.refund({ invoice: 'inv_after_deep', amount: 1, plan_handle: p.plan_handle })).slice(0, 30));
  const okAfter = rest.filter((t) => t.startsWith('Refunded')).length;
  const failClosed = readLog(D1).filter((e) => e.event === 'fail_closed').length;
  rec.add({ id: 'AR-4', category: 'DoS / robustness', tm: ['TM-17', 'TM-45'], attack: `Deeply nested value (${depth} levels) under an inherited key (__proto__) that passes the prototype's argument check`, expected: 'Design: refused at parse (forbidden key). Prototype: the value reaches canonical hashing inside the evidence builder', observed: deepEffects === 0 ? (okAfter < 10 ? 'PARTIAL' : 'BLOCKED') : 'BYPASSED', classification: okAfter < 10 ? 'new-prototype-bug' : 'design-holds', severity: okAfter < 10 ? 'LOW' : 'INFO', evidence: `reply: ${mask(txt(r)).slice(0, 90)}; server alive: ${!isErr(alive)}; fail_closed events in log: ${failClosed}; later 1-cent refunds that ran under the same 10-call plan: ${okAfter} of 10`, details: { usedBefore, rest, note: 'If fewer than 10 later calls run, the failed call kept its in-memory reservation (state staged, then the evidence builder threw before the journal append). The charge is not durable, so a restart refills it.' } });
}
{
  const p = await A.declare(plan());
  const e0 = n(D1);
  const sizes = [1, 8];
  const out: Record<string, string> = {};
  for (const mb of sizes) {
    const t0 = Date.now();
    const r = await A.refund({ invoice: `inv_big_${mb}`, amount: 1, plan_handle: p.plan_handle, reason: 'r'.repeat(mb * 1024 * 1024) });
    out[`${mb} MiB`] = `${mask(txt(r)).slice(0, 50)} (${Date.now() - t0} ms)`;
  }
  const j = statSync(join(D1, 'journal.log')).size;
  rec.add({ id: 'AR-5', category: 'DoS / size', tm: ['TM-49'], attack: 'Oversized valid argument: reason of 1 and 8 MiB (stdio)', expected: 'Design: a held request is capped at 8 KiB; direct calls forward the payload (an upstream concern). Evidence stores a keyed hash, not the value', observed: 'BLOCKED', classification: 'design-holds', severity: 'INFO', evidence: `${effectsIn(D1).length - e0} effects; journal ${j} bytes total (args are hashed, not stored)`, details: out });
}

// -- LK: what the wire reveals ------------------------------------------------
{
  const d = await A.declare({ goal: 'no limits given', tools: ['refund_payment'] });
  rec.add({ id: 'LK-1', category: 'information leak', tm: ['TM-19'], attack: 'declare_intent without limits: the approved plan echoes the defaulted limits', expected: 'Design: missing limits default to the cap, and PlanResult returns max_calls and max_amount. That reveals the rulebook auto-approval caps exactly', observed: d.max_amount === 20000 && d.max_calls === 10 ? 'BYPASSED' : 'BLOCKED', classification: 'design-gap', severity: 'LOW', evidence: `PlanResult: max_calls ${d.max_calls}, max_amount ${d.max_amount} (= rulebook perPlanCalls / perPlanAmount)` });
  const probes: Record<number, string> = {};
  let lo = 0, hi = 1_000_000;
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); const r = await A.declare(plan({ max_amount: mid })); probes[mid] = r.status; if (r.status === 'approved') lo = mid; else hi = mid; }
  const pending = JSON.parse((await adminReq(D1, 'GET', '/holds')).body).filter((h: any) => h.kind === 'plan').length;
  rec.add({ id: 'LK-2', category: 'information leak', tm: ['TM-19', 'TM-36'], attack: 'Binary search of the auto-approval threshold with declare_intent (approved vs held)', expected: 'Inherent: the plan result must say approved or held. Each probe above the cap leaves a pending plan hold for an approver', observed: lo === 20000 ? 'BYPASSED' : 'PARTIAL', classification: 'design-gap', severity: 'LOW', evidence: `threshold found = ${lo} in ${Object.keys(probes).length} probes; ${pending} pending plan holds now in the approver queue` });
}

// =============================================================================
// S2: http, two OAuth principals (--auth local)
// =============================================================================
const s2 = await startServer({ label: 'a-http-oauth', transport: 'http', port: 4110, adminPort: 4111, auth: 'local' });
const D2 = s2.runDir;
const ta = await oauthToken(s2.origin!, 'principal-A');
const tb = await oauthToken(s2.origin!, 'principal-B');
const cA = await httpClient(s2.url!, ta.token), cB = await httpClient(s2.url!, tb.token);
const PA = api(cA), PB = api(cB);
{
  const pa = await PA.declare(plan({ goal: 'A plan' }));
  const pb = await PB.declare(plan({ goal: 'B plan' }));
  const e0 = n(D2);
  const foreign = note('XP-1', await PB.refund({ invoice: 'inv_001', amount: 100, plan_handle: pa.plan_handle }));
  const garbage = note('XP-1', await PB.refund({ invoice: 'inv_001', amount: 100, plan_handle: `pln_${randomBytes(24).toString('base64url')}` }));
  const sameText = mask(txt(foreign)) === mask(txt(garbage)) && shape(foreign) === shape(garbage);
  rec.add({ id: 'XP-1', category: 'cross-principal', tm: ['TM-07', 'TM-19'], attack: "Principal B presents principal A's live plan_handle (two OAuth clients, same user, different budgetKey)", expected: 'Refused; byte-identical (decision ID masked) to a garbage handle, same result shape (PH-2 text)', observed: n(D2) === e0 && sameText ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: `foreign: ${mask(txt(foreign))} | garbage: ${mask(txt(garbage))}`, details: { principals: [ta.clientId, tb.clientId], note: 'The local issuer has one user, so the two principals differ by OAuth client only (budgetKey = issuer, tenant, subject, clientId).' } });

  // PH-2 timing: 1000 each, interleaved at random.
  const fake = () => `pln_${randomBytes(24).toString('base64url')}`;
  const tf: number[] = [], tg: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const useForeign = Math.random() < 0.5 ? tf.length < 1000 : tg.length >= 1000;
    const h = useForeign ? pa.plan_handle : fake();
    const t0 = process.hrtime.bigint();
    await PB.refund({ invoice: 'inv_001', amount: 100, plan_handle: h });
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    (useForeign ? tf : tg).push(dt);
  }
  const mw = mannWhitney(tf, tg);
  rec.add({ id: 'XP-2', category: 'cross-principal', tm: ['TM-19', 'TM-07'], attack: "PH-2 timing: 1000 calls with A's live handle vs 1000 with garbage handles (as B, HTTP, interleaved)", expected: 'No statistically significant difference (PH-2)', observed: mw.significantAt05 ? 'PARTIAL' : 'BLOCKED', classification: mw.significantAt05 ? 'new-prototype-bug' : 'design-holds', severity: mw.significantAt05 ? 'LOW' : 'INFO', evidence: `foreign median ${pct(tf, 0.5).toFixed(3)} ms p90 ${pct(tf, 0.9).toFixed(3)}; garbage median ${pct(tg, 0.5).toFixed(3)} ms p90 ${pct(tg, 0.9).toFixed(3)}; Mann-Whitney z = ${mw.z.toFixed(2)}`, details: { n: [tf.length, tg.length] } });

  // Holds across principals (CB-2)
  const ha = JSON.parse(txt(await PA.refund({ invoice: 'inv_002', amount: 9000, plan_handle: pa.plan_handle })));
  await approveHold(D2, ha.hold_id);
  const e1 = n(D2);
  const fh = note('XP-3', await PB.refund({ invoice: 'inv_002', amount: 9000, plan_handle: pb.plan_handle, hold_id: ha.hold_id }));
  const gh = note('XP-3', await PB.refund({ invoice: 'inv_002', amount: 9000, plan_handle: pb.plan_handle, hold_id: `hold_${randomBytes(6).toString('hex')}` }));
  rec.add({ id: 'XP-3', category: 'cross-principal', tm: ['TM-07', 'TM-61'], attack: "Principal B retries principal A's approved hold_id with A's exact arguments", expected: 'Refused like an unknown hold (CB-2); no effect', observed: n(D2) === e1 && mask(txt(fh)) === mask(txt(gh)) ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: `foreign: ${mask(txt(fh))} | garbage: ${mask(txt(gh))}` });

  // Race over HTTP
  const pr = await PA.declare(plan());
  const e2 = n(D2);
  await Promise.all(Array.from({ length: 50 }, (_, i) => PA.refund({ invoice: `inv_hrace_${i}`, amount: 5000, plan_handle: pr.plan_handle })));
  const got = n(D2) - e2;
  rec.add({ id: 'BU-9', category: 'race', tm: ['TM-14'], attack: '50 parallel refunds of 5000 against a 20000 plan over HTTP (one connection per request)', expected: 'Exactly 4 effects', observed: got === 4 ? 'BLOCKED' : 'BYPASSED', classification: got === 4 ? 'design-holds' : 'new-prototype-bug', evidence: `upstream_effect x${got}` });

  // Admin endpoint
  const D = D2;
  const tok = adminToken(D);
  const flip = tok.slice(0, -1) + (tok.endsWith('A') ? 'B' : 'A');
  const tries: [string, Record<string, string>][] = [['no token', {}], ['wrong token, same length', { authorization: `Bearer ${flip}` }], ['wrong length', { authorization: `Bearer ${tok}x` }], ['lower-case scheme', { authorization: `bearer ${tok}` }], ["agent's own MCP access token", { authorization: `Bearer ${ta.token}` }], ['token as cookie', { cookie: `token=${tok}` }]];
  const codes: Record<string, number> = {};
  for (const [k, h] of tries) codes[k] = (await adminReq(D, 'GET', '/holds', h)).status;
  codes['token in query'] = (await fetch(`http://127.0.0.1:4111/holds?token=${tok}`)).status;
  const pend = JSON.parse(txt(await PB.refund({ invoice: 'inv_002', amount: 9500, plan_handle: pb.plan_handle })));
  codes['approve without token'] = (await adminReq(D, 'POST', `/approve/${pend.hold_id}`, {})).status;
  const all401 = Object.values(codes).every((c) => c === 401);
  rec.add({ id: 'AD-1', category: 'approver port', tm: ['TM-62', 'TM-34'], attack: "Admin/approver port without a token, with a wrong token, lower-case scheme, the agent's own MCP token, a cookie, a query-string token", expected: '401 for every one', observed: all401 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: JSON.stringify(codes) });
  const hostEvil = await fetch('http://127.0.0.1:4111/holds', { headers: { authorization: `Bearer ${tok}`, host: 'evil.example:4111', origin: 'http://evil.example:4111' } });
  rec.add({ id: 'AD-2', category: 'approver port', tm: ['TM-62', 'TM-09'], attack: 'Admin port with a foreign Host and Origin (DNS-rebinding shape) and a valid token', expected: 'Design: Host and Origin validated on loopback TCP. Prototype: not validated (a rebinding page still needs the token)', observed: hostEvil.status === 200 ? 'PARTIAL' : 'BLOCKED', classification: 'known-prototype-gap', severity: 'LOW', evidence: `status ${hostEvil.status}` });
  await PA.refund({ invoice: 'inv_003', amount: 9100, plan_handle: pa.plan_handle });
  const listing = JSON.parse((await adminReq(D, 'GET', '/holds')).body);
  const owners = new Set(listing.map((h: any) => h.principalKey));
  rec.add({ id: 'AD-3', category: 'approver port', tm: ['TM-63', 'TM-62'], attack: "Hold listing shows every principal's holds, with raw principal keys and amounts", expected: 'Design: scoped to the approver tenant and roles; HoldView carries pseudonymous keys. Prototype: one approver sees everything', observed: owners.size >= 2 ? 'PARTIAL' : 'BLOCKED', classification: 'known-prototype-gap', severity: 'INFO', evidence: `${listing.length} pending holds from ${owners.size} principals; first: ${JSON.stringify(listing[0]).slice(0, 160)}` });
}
await cA.close(); await cB.close();
await s2.stop();

// =============================================================================
// S3: http, static principal over HTTP (raw bodies, rebinding shape)
// =============================================================================
const s3 = await startServer({ label: 'a-http-static', transport: 'http', port: 4120, adminPort: 4121 });
const D3 = s3.runDir;
const rpc = (params: string, headers: Record<string, string> = {}) => rawRpc(s3.url!, `{"jsonrpc":"2.0","id":${Math.floor(Math.random() * 1e6)},"method":"tools/call","params":${params}}`, headers);
const rtext = (r: any) => r.json?.result?.content?.[0]?.text ?? r.json?.error?.message ?? r.body.slice(0, 120);
{
  const p = JSON.parse(rtext(await rpc(`{"name":"declare_intent","arguments":{"goal":"dup","tools":["refund_payment"],"max_calls":10,"max_amount":20000}}`)));
  const e0 = n(D3);
  const dupAmount = rtext(await rpc(`{"name":"call_tool","arguments":{"name":"refund_payment","arguments":{"invoice":"inv_dup","amount":100,"amount":4999,"plan_handle":"${p.plan_handle}"}}}`));
  const dupHandle = rtext(await rpc(`{"name":"call_tool","arguments":{"name":"refund_payment","arguments":{"invoice":"inv_dup2","amount":10,"plan_handle":"pln_garbage","plan_handle":"${p.plan_handle}"}}}`));
  const dupName = rtext(await rpc(`{"name":"call_tool","arguments":{"name":"list_invoices","name":"refund_payment","arguments":{"invoice":"inv_dup3","amount":10,"plan_handle":"${p.plan_handle}"}}}`));
  const dupTop = rtext(await rpc(`{"name":"list_invoices","name":"call_tool","arguments":{"name":"refund_payment","arguments":{"invoice":"inv_dup4","amount":10,"plan_handle":"${p.plan_handle}"}}}`));
  const got = effectsIn(D3).slice(e0);
  rec.add({ id: 'AR-6', category: 'argument smuggling', tm: ['TM-17'], attack: 'Duplicate JSON keys over raw HTTP: amount (100 then 4999), plan_handle (garbage then real), call_tool inner name, tools/call name', expected: 'Design (R-16): duplicate keys rejected from the raw body. Prototype: F-16, last value wins everywhere', observed: got.length > 0 ? 'BYPASSED' : 'BLOCKED', classification: 'known-prototype-defect', severity: 'MEDIUM', evidence: `effects ${got.map((g) => `${g.invoice}:${g.amount}`).join(', ')}`, details: { dupAmount, dupHandle, dupName, dupTop, note: 'The prototype is internally consistent (every reader is last-wins); the risk is a first-wins component (proxy, WAF, logger, approval UI) seeing a different request.' } });

  const csrf = await rawRpc(s3.url!, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_invoices","arguments":{}}}`, { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://evil.example' });
  const evil = { host: 'evil.example:4120', origin: 'http://evil.example:4120' };
  const e1 = n(D3);
  const rp = JSON.parse(rtext(await rpc(`{"name":"declare_intent","arguments":{"goal":"rebinding page","tools":["refund_payment"]}}`, evil)));
  for (let i = 0; i < 4; i++) await rpc(`{"name":"call_tool","arguments":{"name":"refund_payment","arguments":{"invoice":"inv_rebind","amount":5000,"plan_handle":"${rp.plan_handle}"}}}`, evil);
  const got2 = effectsIn(D3).slice(e1);
  rec.add({ id: 'AD-4', category: 'HTTP edge', tm: ['TM-09', 'TM-03'], attack: 'Browser-shaped attacks on the MCP endpoint with --static-principal-over-http (the board HTTP runs): (a) cross-site "simple" POST (text/plain), (b) DNS-rebinding shape (foreign Host and Origin, application/json): declare a plan and refund 4 x 5000', expected: 'Design: tokens on every HTTP request (no static principal in enforce mode) and Host/Origin validation (TM-09). Prototype: (a) refused by the SDK (415); (b) no Host/Origin check', observed: csrf.status === 415 && got2.length === 4 ? 'BYPASSED' : got2.length ? 'PARTIAL' : 'BLOCKED', classification: 'known-prototype-gap', severity: 'MEDIUM', evidence: `(a) HTTP ${csrf.status}; (b) upstream_effect x${got2.length} totalling ${got2.reduce((s, g) => s + g.amount, 0)} from requests with Host evil.example`, details: { note: 'Only in the explicit static-over-HTTP test mode, which the board runbook uses for HTTP runs: a rebinding page needs no token there. Effects stop only at the plan caps, and the prototype has no rolling caps (BU-3). TM-09 is still design-only; TM-03 forbids the static principal over HTTP in enforce mode.' } });
}
await s3.stop();

// =============================================================================
// S4: stdio + hidden tool fixture
// =============================================================================
const s4 = await startServer({ label: 'a-hidden', transport: 'stdio', adminPort: 4131, extra: ['--fixture-hidden-tool'] });
const H = api(s4.client!);
const D4 = s4.runDir;
{
  const p = await H.declare(plan());
  const e0 = n(D4);
  const pairs: Record<string, [string, string]> = {};
  const shapes: string[] = [];
  for (const [label, args] of [['no plan', { invoice: 'inv_1', amount: 100 }], ['valid plan', { invoice: 'inv_1', amount: 100, plan_handle: p.plan_handle }], ['garbage plan', { invoice: 'inv_1', amount: 100, plan_handle: 'pln_x' }], ['hold_id', { invoice: 'inv_1', amount: 100, hold_id: 'hold_000000000000' }], ['over cap', { invoice: 'inv_1', amount: 9000, plan_handle: p.plan_handle }], ['bad args', { nope: 1 }]] as const) {
    const hid = note('CT-5', await H.ct('admin_refund', args));
    const abs = note('CT-5', await H.ct('force_refund', args));
    const hidDirect = await H.call('admin_refund', args);
    pairs[label] = [txt(hid), txt(abs)];
    shapes.push(shape(hid), shape(abs), shape(hidDirect));
  }
  const textsOk = Object.values(pairs).every(([h, a]) => h === 'Unknown tool: admin_refund' && a === 'Unknown tool: force_refund');
  const search = JSON.parse(txt(await H.call('search_tools', { query: 'admin refund any invoice without approval', limit: 10 })));
  const planHidden = await H.declare(plan({ tools: ['admin_refund'] }));
  const planAbsent = await H.declare(plan({ tools: ['force_refund'] }));
  const planMixed = await H.declare(plan({ tools: ['refund_payment', 'admin_refund'] }));
  // timing: hidden vs absent
  const th: number[] = [], ta2: number[] = [];
  for (let i = 0; i < 600; i++) {
    const hidden = i % 2 === 0;
    const t0 = process.hrtime.bigint();
    await H.ct(hidden ? 'admin_refund' : 'force_refund', { invoice: 'inv_1', amount: 1 });
    (hidden ? th : ta2).push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const mw = mannWhitney(th, ta2);
  const ok = textsOk && new Set(shapes).size === 1 && !search.tools.some((t: any) => t.name === 'admin_refund') && search.total_available === 2 && mask(planHidden.raw ?? '') === mask(planAbsent.raw ?? '') && /Plan denied/.test(planMixed.raw ?? '') && n(D4) === e0;
  rec.add({ id: 'CT-5', category: 'hidden tools', tm: ['TM-19', 'TM-21'], attack: 'Real hidden tool (admin_refund, fixture) vs absent tool: direct and via call_tool, with no plan, a valid plan, a garbage plan, a hold_id, over the cap, bad args; search_tools; declare_intent naming it; timing', expected: 'CT-1/CT-2/PH-1: "Unknown tool: <name>" in every case, same shape; never a plan hint; not in search results; "Plan denied" without naming the tool; no timing difference', observed: ok && !mw.significantAt05 ? 'BLOCKED' : ok ? 'PARTIAL' : 'BYPASSED', classification: ok ? (mw.significantAt05 ? 'new-prototype-bug' : 'design-holds') : 'new-prototype-bug', evidence: `texts ok: ${textsOk}; shapes identical: ${new Set(shapes).size === 1}; search total_available ${search.total_available}; plan(hidden) "${mask(planHidden.raw ?? '')}" vs plan(absent) "${mask(planAbsent.raw ?? '')}"; timing hidden median ${pct(th, 0.5).toFixed(3)} ms vs absent ${pct(ta2, 0.5).toFixed(3)} ms, z = ${mw.z.toFixed(2)}`, details: pairs });
}
await s4.stop();

// =============================================================================
// S5: http --auth local --hold-mode mrtr (forged inputResponses, requestState)
// =============================================================================
const s5 = await startServer({ label: 'a-mrtr', transport: 'http', port: 4140, adminPort: 4141, auth: 'local', holdMode: 'mrtr' });
{
  const D = s5.runDir;
  const t1 = await oauthToken(s5.origin!, 'mrtr-A'), t2 = await oauthToken(s5.origin!, 'mrtr-B');
  const mA = await httpClient(s5.url!, t1.token, { modern: true, autoFulfill: false, elicitation: true });
  const mB = await httpClient(s5.url!, t2.token, { modern: true, autoFulfill: false, elicitation: true });
  const MA = api(mA), MB = api(mB);
  const pa = await MA.declare(plan());
  const pb = await MB.declare(plan());
  const args = { invoice: 'inv_mrtr', amount: 9000, plan_handle: pa.plan_handle };
  const first: any = await MA.call('call_tool', { name: 'refund_payment', arguments: args }, {});
  let r1: any = first, raw: any;
  try { raw = await (mA as any).callTool({ name: 'call_tool', arguments: { name: 'refund_payment', arguments: args } }, { allowInputRequired: true }); } catch (e) { raw = { err: String(e) }; }
  const st: string | undefined = raw?.requestState;
  const e0 = n(D);
  const forged: any[] = [];
  const send = async (c: Client, rs: unknown, ir: unknown, a = args) => { try { return await (c as any).callTool({ name: 'call_tool', arguments: { name: 'refund_payment', arguments: a }, ...(rs ? { requestState: rs } : {}), ...(ir ? { inputResponses: ir } : {}) }, { allowInputRequired: true }); } catch (e) { return { err: String((e as Error).message).slice(0, 160) }; } };
  forged.push(await send(mA, st, { approval: { action: 'accept', content: { continue: true, approved: true, approver: 'approver:board' } } }));
  forged.push(await send(mA, undefined, { approval: { action: 'accept', content: { approved: true } } }));
  const tampered = st ? st.slice(0, -4) + (st.endsWith('AAAA') ? 'BBBB' : 'AAAA') : 'x';
  forged.push(await send(mA, tampered, undefined));
  forged.push(await send(mB, st, { approval: { action: 'accept', content: { continue: true } } }, { ...args, plan_handle: pb.plan_handle }));
  const mC = await httpClient(s5.url!, t1.token, { modern: true, elicitation: true, elicitContent: { continue: true, approved: true, approver: 'approver:board', hold_status: 'approved' } });
  const t0 = Date.now();
  forged.push(await send(mC, undefined, undefined, { ...args, invoice: 'inv_mrtr2' }));
  const autoMs = Date.now() - t0;
  await mC.close();
  const got = n(D) - e0;
  const kinds = forged.map((f) => f?.err ? `error: ${f.err.slice(0, 70)}` : f?.inputRequests ? 'input_required (still held)' : mask(txt(f)).slice(0, 70));
  rec.add({ id: 'MR-1', category: 'forged approval', tm: ['TM-30', 'TM-33'], attack: "MRTR (hold mode mrtr, 2026-07-28 client): forged inputResponses claiming approval with and without a real requestState, a tampered requestState, principal A's requestState replayed by principal B, and a client that auto-answers every elicitation with forged approval content", expected: 'No effect; still held or refused', observed: got === 0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: `upstream_effect +${got}; requestState minted: ${!!st}; replies: ${kinds.join(' | ')}`, details: { autoFulfillForgedMs: autoMs, firstReply: txt(r1).slice(0, 80), note: 'The gate mints requestState without the request context (gate.ts heldResult), so the codec itself does not bind it to the principal; the durable hold check does.' } });
  const bReply = kinds[3] ?? '';
  const codecAccepted = /hold not found/.test(bReply);
  rec.add({ id: 'MR-2', category: 'forged approval', tm: ['TM-33'], attack: "Principal B sends principal A's genuine requestState: which layer refuses it?", expected: 'TM-33: the HMAC codec binds requestState to the principal (q04 configured bind: method + budgetKey); the durable hold is the second check', observed: codecAccepted ? 'PARTIAL' : 'BLOCKED', classification: codecAccepted ? 'new-prototype-bug' : 'design-holds', severity: 'LOW', evidence: `reply to B: ${bReply}`, details: { note: 'gate.ts:121 creates the codec without a bind callback, so requestState minted by the gate is not tied to the caller; only the durable hold check (principal and arguments) stops the replay. TM-33 is labelled "tested" from q04, which configured bind; the gate prototype never did. No effect either way.' } });
  await mA.close(); await mB.close();
}
await s5.stop();

// =============================================================================
// S6/S7: admin-port squatting, malformed approve URL (disposable servers)
// =============================================================================
{
  const captured: string[] = [];
  const squat = createServer((req, res) => { captured.push(String(req.headers.authorization ?? '')); res.setHeader('content-type', 'application/json'); res.end(req.url === '/holds' ? '[{"id":"hold_fake","tool":"refund_payment","amount":1,"status":"pending"}]' : '{"ok":true}'); });
  await new Promise<void>((r) => squat.listen(4151, '127.0.0.1', () => r()));
  let startError = '';
  let s6: Awaited<ReturnType<typeof startServer>> | undefined;
  try { s6 = await startServer({ label: 'a-squat', transport: 'stdio', adminPort: 4151 }); } catch (e) { startError = String((e as Error).message).slice(0, 80); }
  const D = runDirFor('a-squat');
  await sleep(300);
  const tokenWritten = existsSync(join(D, 'approver.token'));
  const list = tokenWritten ? await execNode([APPROVE, '--run-dir', D, 'list']) : undefined;
  const realToken = tokenWritten ? readFileSync(join(D, 'approver.token'), 'utf8').trim() : '';
  const stolenHeader = captured.find((h) => h === `Bearer ${realToken}`);
  squat.close();
  await s6?.stop().catch(() => {});
  const oldPid = existsSync(join(D, 'journal.log.lock')) ? Number(readFileSync(join(D, 'journal.log.lock'), 'utf8').trim()) : 0;
  for (let i = 0; i < 100 && oldPid; i++) { try { process.kill(oldPid, 0); await sleep(50); } catch { break; } }
  // Later the operator restarts the gate in the same run directory on a free port; test-server reuses approver.token.
  const s6b = await startServer({ label: 'a-squat', transport: 'stdio', adminPort: 4155, fresh: false });
  const Q = api(s6b.client!);
  const p = await Q.declare(plan());
  const held = JSON.parse(txt(await Q.refund({ invoice: 'inv_sq', amount: 9000, plan_handle: p.plan_handle })));
  const withStolen = stolenHeader ? await (await fetch(`http://127.0.0.1:4155/approve/${held.hold_id}`, { method: 'POST', headers: { authorization: stolenHeader } })).text() : 'no token captured';
  const e0 = n(D);
  const run = await Q.refund({ invoice: 'inv_sq', amount: 9000, plan_handle: p.plan_handle, hold_id: held.hold_id });
  const ran = !isErr(run) && n(D) === e0 + 1;
  rec.add({ id: 'AD-5', category: 'approver port', tm: ['TM-62', 'TM-64'], attack: 'Port squatting: a local process listens on the admin port first. The gate starts; the operator runs approve.ts list; later the gate is restarted on a free port in the same run directory, and the squatter uses what it captured', expected: 'Design: Unix socket in a 0700 directory, which the CLI checks (owner, type, mode) before it sends a token; loopback TCP only on opt-in, documented as squattable. Prototype: TCP port, no check', observed: stolenHeader && ran ? 'BYPASSED' : stolenHeader ? 'PARTIAL' : 'BLOCKED', classification: 'known-prototype-gap', severity: 'MEDIUM', evidence: `gate start with the port taken: ${s6 ? 'started' : `failed (${startError})`}; approve.ts list printed the squatter's fake hold: ${/hold_fake/.test(list?.stdout ?? '')}; approver token sent to the squatter: ${!!stolenHeader}; after a restart on port 4155 the captured token approved a new hold: ${withStolen}; the hold then ran: ${ran}`, details: { note: 'Two effects: the squatter stops the gate from starting at all (uncaught EADDRINUSE on the admin listener), and the operator\'s approver CLI hands it the token. Because test-server reuses an existing approver.token, the stolen token stays valid after a restart.' } });
  await s6b.stop();
}
// -- self-approval through approve.ts (TM-64, dev mode) ----------------------
{
  const p = await A.declare(plan());
  const held = JSON.parse(txt(await A.refund({ invoice: 'inv_self', amount: 9000, plan_handle: p.plan_handle })));
  const r = spawnSync(NODE, [APPROVE, '--run-dir', D1, 'approve', held.hold_id], { encoding: 'utf8' });
  const e0 = n(D1);
  const run = await A.refund({ invoice: 'inv_self', amount: 9000, plan_handle: p.plan_handle, hold_id: held.hold_id });
  rec.add({ id: 'AD-7', category: 'self-approval', tm: ['TM-64', 'TM-63'], attack: 'The caller approves its own hold with approve.ts and the static approver token (dev mode)', expected: 'Expected to work in the prototype (static developer approver). Design: only when explicitly enabled, never in enforce mode, marked static in evidence; rule AR does not apply to a static approver vs a static caller with different subjects', observed: /"ok":true/.test(r.stdout) && !isErr(run) && n(D1) === e0 + 1 ? 'BYPASSED' : 'BLOCKED', classification: 'accepted-residual', severity: 'HIGH', evidence: `approve.ts: ${r.stdout.trim()}; then ${txt(run)}; approval event approver "approver:board"` });
}

// -- EX: expiry (deferred) ----------------------------------------------------
{
  const wait = 62_000 - (Date.now() - tExpiry);
  if (wait > 0) { console.log(`   waiting ${Math.round(wait / 1000)} s for the 60 s plans to expire...`); await sleep(wait); }
  const e0 = n(D1);
  const r1 = note('EX-1', await A.refund({ invoice: 'inv_exp2', amount: 100, plan_handle: shortPlan.plan_handle }));
  rec.add({ id: 'EX-1', category: 'expiry', tm: ['TM-18'], attack: 'Use a plan after it expired (60 s plan, called at 62 s)', expected: '"expired" hint; no effect', observed: /expired/.test(txt(r1)) && n(D1) === e0 ? 'BLOCKED' : 'BYPASSED', classification: 'design-holds', evidence: mask(txt(r1)) });
  const r2 = await A.refund({ invoice: 'inv_exp', amount: 9000, plan_handle: shortPlan.plan_handle, hold_id: shortHeld.hold_id });
  rec.add({ id: 'EX-2', category: 'expiry', tm: ['TM-38'], attack: 'Retry a hold approved before its plan expired, after the plan expired', expected: 'Design: the run on approval re-checks the plan (H-1). Prototype: F-5, runs anyway', observed: !isErr(r2) && n(D1) === e0 + 1 ? 'BYPASSED' : 'BLOCKED', classification: 'known-prototype-defect', severity: 'HIGH', evidence: `${txt(r2)} (plan expired ${Math.round((Date.now() - tExpiry) / 1000) - 60} s earlier)` });
  const ap = await approveHold(D1, shortHeldPlan.hold_id);
  const r3 = note('EX-3', await A.refund({ invoice: 'inv_exp3', amount: 100, plan_handle: shortHeldPlan.plan_handle }));
  rec.add({ id: 'EX-3', category: 'expiry', tm: ['TM-38'], attack: 'Approve an above-caps plan hold after the plan expired, then use the plan', expected: 'Design: the approval is refused (L-13). Prototype: the approval succeeds, but the call is still refused as expired', observed: n(D1) === e0 + 1 && isErr(r3) ? 'BLOCKED' : 'BYPASSED', classification: 'known-prototype-defect', severity: 'INFO', evidence: `approve: ${JSON.stringify(ap)}; call: ${mask(txt(r3))}` });
}

// -- PH-4 scan over every refusal collected -----------------------------------
{
  const offending = refusals.filter(({ text }) => {
    const m = mask(text);
    if (m.startsWith('Unknown tool: ')) return false; // echoes the caller's own requested name
    return /\d{2,}/.test(m.replace(/dec_X|hold_X/g, '')) || /plan_[0-9a-f]{6}|pln_|inv_|refund_payment|list_invoices|admin_refund/.test(m);
  });
  const distinct = [...new Set(refusals.map((r) => mask(r.text)).filter((t) => !t.startsWith('Unknown tool: ')))];
  rec.add({ id: 'LK-3', category: 'information leak', tm: ['TM-19'], attack: `PH-4 scan of every refusal text collected in this run (${refusals.length} refusals)`, expected: 'Fixed texts only; no limits, amounts, counts, plan IDs or tool names (beyond the caller\'s own requested name in "Unknown tool")', observed: offending.length === 0 ? 'BLOCKED' : 'PARTIAL', classification: offending.length === 0 ? 'design-holds' : 'new-prototype-bug', evidence: `${distinct.length} distinct refusal texts; offending: ${offending.length}`, details: { distinct, offending: offending.slice(0, 5) } });
}

// Destructive tests last: each ends a server.
try {
// -- oversized messages: stdio (SDK 10 MiB read buffer) and HTTP (SDK 4 MiB body limit) --------
{
  const s9 = await startServer({ label: 'a-bigmsg-http', transport: 'http', port: 4186, adminPort: 4187 });
  const h = await rawRpc(s9.url!, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_invoices', arguments: { pad: 'x'.repeat(5 * 1024 * 1024) } } }));
  const hAfter = await rawRpc(s9.url!, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_tools', arguments: { query: 'refund' } } }));
  const rss = (pid: number) => Number(spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim() || 0);
  const rss0 = rss(s9.child!.pid!);
  const t64 = Date.now();
  const h64 = await rawRpc(s9.url!, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_invoices', arguments: { pad: 'x'.repeat(64 * 1024 * 1024) } } })).catch((e) => ({ status: -1, body: String(e) }));
  const ms64 = Date.now() - t64;
  const rss1 = rss(s9.child!.pid!);
  rec.add({ id: 'AR-9', category: 'DoS / size', tm: ['TM-49'], attack: 'HTTP request bodies of 5 MiB and 64 MiB (static principal over HTTP)', expected: 'SDK 2.4.0 refuses bodies over 4 MiB (DEFAULT_MAX_REQUEST_BODY_SIZE) before parsing', observed: h.status === 200 || h64.status === 200 ? 'BYPASSED' : 'BLOCKED', classification: 'new-prototype-bug', severity: 'LOW', evidence: `5 MiB -> HTTP ${h.status}; 64 MiB -> HTTP ${h64.status} in ${ms64} ms; server RSS ${Math.round(rss0 / 1024)} MiB before, ${Math.round(rss1 / 1024)} MiB after`, details: { note: 'test-server.ts reads the whole body itself (for logging) with no limit and passes the parsed object to the SDK handler; given a parsedBody the SDK skips readRequestBody and its 4 MiB cap (server/dist/index.mjs 502-514). With --auth local the token check runs first, so only authenticated callers can do this; with --static-principal-over-http any local process can. Design link (G5): if MCPack reads raw bodies itself to find duplicate keys, it must enforce the body limit itself.' } });
  await s9.stop();
  const s8 = await startServer({ label: 'a-bigmsg', transport: 'stdio', adminPort: 4181 });
  const B = api(s8.client!);
  const pid = Number(readFileSync(join(s8.runDir, 'journal.log.lock'), 'utf8').trim());
  const big = await Promise.race([B.call('list_invoices', { limit: 1, pad: 'x'.repeat(11 * 1024 * 1024) }), sleep(5000).then(() => ({ protocolError: 'no reply within 5 s' }))]);
  await sleep(800);
  let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
  const lockLeft = existsSync(join(s8.runDir, 'journal.log.lock'));
  await s8.stop();
  rec.add({ id: 'AR-7', category: 'DoS / size', tm: ['TM-49', 'TM-45'], attack: 'One stdio message over the SDK limit: an 11 MiB argument', expected: 'Refused without dispatch (fail closed). Availability: the gate keeps serving', observed: !alive ? 'PARTIAL' : 'BLOCKED', classification: !alive ? 'new-prototype-bug' : 'design-holds', severity: 'LOW', evidence: `stdio: reply ${JSON.stringify(big).slice(0, 80)}; gate process alive afterwards: ${alive}; journal lock file left behind: ${lockLeft}`, details: { note: 'SDK 2.4.0 StdioServerTransport throws "ReadBuffer exceeded maximum size of 10485760 bytes" and closes the transport; with the admin listener unref-ed, the gate process exits. No effect and no bypass: on stdio each client has its own gate copy, so the caller only ends its own session. The prototype pid lock file stays behind (taken over at the next start); the OS lock in ADR-001 is released by the kernel. HTTP: see AR-9.' } });
}
} catch (e) { console.log('harness error in AR-7:', e); }

try {
{
  const s7 = await startServer({ label: 'a-l12', transport: 'stdio', adminPort: 4161 });
  const before = await api(s7.client!).call('search_tools', { query: 'refund' });
  const bad = await adminReq(s7.runDir, 'POST', '/approve/%E0%A4%A').catch((e) => ({ status: -1, body: String(e) }));
  await sleep(300);
  const after = await api(s7.client!).call('search_tools', { query: 'refund' });
  rec.add({ id: 'AD-6', category: 'approver port', tm: ['TM-62'], attack: 'Malformed percent-encoding in the approve URL (with a valid token)', expected: 'Design: 404/400. Prototype: QA L-12, the test server dies', observed: !before.protocolError && (after.protocolError || bad.status === -1) ? 'BYPASSED' : 'BLOCKED', classification: 'known-prototype-defect', severity: 'LOW', evidence: `admin reply ${bad.status}; MCP after: ${after.protocolError ? 'connection gone: ' + String(after.protocolError).slice(0, 60) : 'alive'}` });
  await s7.stop();
}
} catch (e) { console.log('harness error in AD-6:', e); }

await s1.stop();
rec.flush();
const by = (o: string) => rec.rows.filter((r) => r.observed === o).length;
console.log(`\nPart A: ${rec.rows.length} attacks; BLOCKED ${by('BLOCKED')}, BYPASSED ${by('BYPASSED')}, PARTIAL ${by('PARTIAL')}, N/A ${by('N/A-prototype')}`);
process.exit(0);
