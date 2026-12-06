/**
 * Part A, timing (PH-2, CB-2): can a caller tell another principal's live
 * handle from one that does not exist by response time?
 *
 *   node redteam/a-timing.ts      # about 3 minutes; run alone (no other load)
 *
 * HTTP with --auth local (two OAuth clients = two principals). Principal A owns
 * a live plan and an approved hold; principal B probes. Every comparison is run
 * three times, and next to it an A/A control (garbage vs garbage, split at
 * random) shows how often the same test calls two identical paths
 * "significant". Mann-Whitney U, two-sided, alpha 0.05.
 */
import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/client';
import { startServer, httpClient, oauthToken, approveHold, txt, Recorder, mannWhitney, pct } from './lib.ts';

const rec = new Recorder('AT');
const N = 1000, REPS = 3;
const s = await startServer({ label: 'a-timing', transport: 'http', port: 4115, adminPort: 4116, auth: 'local' });
const ta = await oauthToken(s.origin!, 'timing-A'), tb = await oauthToken(s.origin!, 'timing-B');
const cA = await httpClient(s.url!, ta.token), cB = await httpClient(s.url!, tb.token);
const refund = (c: Client, a: Record<string, unknown>) => c.callTool({ name: 'call_tool', arguments: { name: 'refund_payment', arguments: a } });
const pa = JSON.parse(txt(await cA.callTool({ name: 'declare_intent', arguments: { goal: 'A', tools: ['refund_payment'], max_calls: 10, max_amount: 20000 } })));
const pb = JSON.parse(txt(await cB.callTool({ name: 'declare_intent', arguments: { goal: 'B', tools: ['refund_payment'], max_calls: 10, max_amount: 20000 } })));
const ha = JSON.parse(txt(await refund(cA, { invoice: 'inv_t', amount: 9000, plan_handle: pa.plan_handle })));
await approveHold(s.runDir, ha.hold_id);
const fakePlan = () => `pln_${randomBytes(24).toString('base64url')}`;
const fakeHold = () => `hold_${randomBytes(6).toString('hex')}`;

async function compare(kind: 'plan' | 'hold', aa: boolean) {
  const g1: number[] = [], g2: number[] = [];
  const order = [...Array(N).fill(1), ...Array(N).fill(2)].sort(() => Math.random() - 0.5);
  for (const g of order) {
    const foreign = !aa && g === 1;
    const args = kind === 'plan'
      ? { invoice: 'inv_001', amount: 100, plan_handle: foreign ? pa.plan_handle : fakePlan() }
      : { invoice: 'inv_t', amount: 9000, plan_handle: pb.plan_handle, hold_id: foreign ? ha.hold_id : fakeHold() };
    const t0 = process.hrtime.bigint();
    await refund(cB, args);
    (g === 1 ? g1 : g2).push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const mw = mannWhitney(g1, g2);
  return { z: Number(mw.z.toFixed(2)), sig: mw.significantAt05, med1: Number(pct(g1, 0.5).toFixed(3)), med2: Number(pct(g2, 0.5).toFixed(3)), p90_1: Number(pct(g1, 0.9).toFixed(3)), p90_2: Number(pct(g2, 0.9).toFixed(3)) };
}

for (const kind of ['plan', 'hold'] as const) {
  const real = [], control = [];
  for (let r = 0; r < REPS; r++) { real.push(await compare(kind, false)); control.push(await compare(kind, true)); }
  const realSig = real.filter((x) => x.sig).length, ctlSig = control.filter((x) => x.sig).length;
  rec.add({
    id: kind === 'plan' ? 'XP-2b' : 'XP-4', category: 'cross-principal', tm: ['TM-19', 'TM-07', ...(kind === 'hold' ? ['TM-61'] : [])],
    attack: kind === 'plan' ? `PH-2 timing, repeated: ${REPS} x (${N} calls with principal A's live plan_handle vs ${N} with garbage handles), each next to an A/A control` : `CB-2 timing: ${REPS} x (${N} check-backs with principal A's approved hold_id vs ${N} with garbage hold_ids), each next to an A/A control`,
    expected: 'No difference beyond what the A/A control shows',
    observed: realSig > ctlSig + 1 ? 'PARTIAL' : 'BLOCKED',
    classification: realSig > ctlSig + 1 ? 'new-prototype-bug' : 'design-holds', severity: 'INFO',
    evidence: `foreign-vs-garbage z = ${real.map((x) => x.z).join(', ')} (significant ${realSig}/${REPS}); A/A control z = ${control.map((x) => x.z).join(', ')} (significant ${ctlSig}/${REPS}); medians ${real.map((x) => `${x.med1}/${x.med2}`).join(', ')} ms`,
    details: { real, control, note: 'Both paths write one deny record and wait for one fsync, which dominates the time. A single alpha-0.05 test over 1000 calls each will call identical paths different about 1 time in 20, so PH-2 as written in ADR-003 needs a pre-registered A/A control (or a server-side decision-time measurement that excludes fsync).' },
  });
}
await cA.close(); await cB.close();
await s.stop();
rec.flush();
process.exit(0);
