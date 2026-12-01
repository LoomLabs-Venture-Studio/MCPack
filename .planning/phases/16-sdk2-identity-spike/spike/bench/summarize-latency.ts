/**
 * Turns results/q10-latency.json into markdown tables and applies the
 * pre-registered acceptance lines and budget rule (16-THRESHOLDS.md §4.6).
 *
 *   node bench/summarize-latency.ts > results/q10-latency-summary.md
 *
 * Budget rule: two terms. CPU term (ms) = G0's added p99 vs B1 at N=32, plus
 * the ES256 verification p99 (identity at the HTTP edge), x1.5, rounded up to
 * 0.5 ms, never looser than 2 ms. Durable term (fsync units) = (best of G2/G2s
 * added p99 at N=32 - G0 added p99 at N=32) / fsync_p99, x1.5, rounded up to
 * 0.25, never looser than 2.0 (+2 ms is already in the CPU ceiling).
 */
import { readFileSync } from 'node:fs';

const r = JSON.parse(readFileSync(new URL('../results/q10-latency.json', import.meta.url), 'utf8'));
const cells = r.cells as Record<string, any>;
const conc: number[] = r.session.conc;
const variants = ['B0', 'B1', 'G0', 'G1', 'G2', 'G2s', 'G2s-lazy'].filter((v) => cells[`${v}@${conc[0]}`]);
const f3 = (x: number) => (Math.round(x * 1000) / 1000).toFixed(3);
const fsync = r.fsyncReference.medianP99Ms as number;
const added = (v: string, c: number) => cells[`${v}@${c}`].p99Median - cells[`B1@${c}`].p99Median;
const ceilTo = (x: number, step: number) => Math.ceil(x / step - 1e-9) * step;

const out: string[] = [];
out.push(`Session: ${r.session.startedAt} → ${r.session.finishedAt}, Node ${r.session.node}, libuv ${r.session.libuv}, ${r.session.reps} reps, N ∈ {${conc.join(', ')}}, warm-up ${r.session.warm}, measured ${r.session.measured} (fsync cells ${r.session.measuredFsync}), W1 argument size ${r.session.w1ArgBytes} bytes, free space at start ${(r.session.freeBytesAtStart / 2 ** 30).toFixed(1)} GiB.`);
out.push('');
out.push(`Reference fsync (Node async \`fs.fsync\`, single writer, 1,000 iterations per rep): p99 per rep at start ${r.fsyncReference.p99StartMs.map(f3).join(', ')} ms; at end ${r.fsyncReference.p99EndMs.map(f3).join(', ')} ms; **median ${f3(fsync)} ms**.`);
out.push('');
out.push(`ES256 token verification (identity at the HTTP edge): p50 ${f3(r.es256VerifyMs.p50)} ms, p99 ${f3(r.es256VerifyMs.p99)} ms.`);
out.push('');
out.push('**W1 p99 in ms (median of the per-run p99s, [min–max] across reps)**');
out.push('');
out.push(`| Variant | ${conc.map((c) => `N=${c}`).join(' | ')} |`);
out.push(`|---|${conc.map(() => '---').join('|')}|`);
for (const v of variants) out.push(`| ${v} | ${conc.map((c) => { const x = cells[`${v}@${c}`]; return `${f3(x.p99Median)} [${f3(x.p99Min)}–${f3(x.p99Max)}]`; }).join(' | ')} |`);
out.push('');
out.push('**W1 p50 in ms and throughput (calls/s), medians**');
out.push('');
out.push(`| Variant | ${conc.map((c) => `N=${c} p50 / thr`).join(' | ')} |`);
out.push(`|---|${conc.map(() => '---').join('|')}|`);
for (const v of variants) out.push(`| ${v} | ${conc.map((c) => { const x = cells[`${v}@${c}`]; return `${f3(x.p50Median)} / ${x.throughputMedian}`; }).join(' | ')} |`);
out.push('');
out.push('**Added p99 against B1 (bare SDK 2.4.0), ms**');
out.push('');
out.push(`| Variant | ${conc.map((c) => `N=${c}`).join(' | ')} |`);
out.push(`|---|${conc.map(() => '---').join('|')}|`);
for (const v of variants.filter((v) => v !== 'B1')) out.push(`| ${v} | ${conc.map((c) => f3(added(v, c))).join(' | ')} |`);
const rpf = variants.filter((v) => cells[`${v}@${conc[0]}`].recordsPerFsyncMedian !== undefined);
if (rpf.length) {
  out.push('');
  out.push('**Records per fsync (group-commit batch size), median**');
  out.push('');
  out.push(`| Variant | ${conc.map((c) => `N=${c}`).join(' | ')} |`);
  out.push(`|---|${conc.map(() => '---').join('|')}|`);
  for (const v of rpf) out.push(`| ${v} | ${conc.map((c) => cells[`${v}@${c}`].recordsPerFsyncMedian).join(' | ')} |`);
}
const w2 = (r.runs as any[]).filter((x) => x.workload === 'W2');
if (w2.length) {
  out.push('');
  out.push(`W2 (search_tools, N=1, context only): ${w2.map((x) => `${x.variant} p50 ${f3(x.p50)} / p99 ${f3(x.p99)} ms`).join('; ')}.`);
}

// Acceptance (pre-registered) and budget
const g0n1 = added('G0', 1), g0n32 = added('G0', 32);
const best = added('G2', 32) <= added('G2s', 32) ? 'G2' : 'G2s';
const dur32 = added(best, 32);
const line1 = g0n1 <= 1 && g0n32 <= 2;
const line2Limit = 2 * fsync + 2;
const line2 = dur32 <= line2Limit;
const cpuTerm = Math.min(Math.max(ceilTo((Math.max(g0n32, 0) + r.es256VerifyMs.p99) * 1.5, 0.5), 0.5), 2);
const durUnits = Math.min(ceilTo(Math.max(dur32 - g0n32, 0) / fsync * 1.5, 0.25), 2);
out.push('');
out.push('**Pre-registered acceptance (§4.6)**');
out.push('');
out.push(`| Line | Measured | Limit | Result |`);
out.push(`|---|---|---|---|`);
out.push(`| 1. Non-durable path (G0 vs B1), N=1 | ${f3(g0n1)} ms | ≤ 1 ms | ${g0n1 <= 1 ? 'PASS' : 'MISS'} |`);
out.push(`| 1. Non-durable path (G0 vs B1), N=32 | ${f3(g0n32)} ms | ≤ 2 ms | ${g0n32 <= 2 ? 'PASS' : 'MISS'} |`);
out.push(`| 2. Durable path (best of G2/G2s = ${best}), N=32 | ${f3(dur32)} ms | ≤ 2 × ${f3(fsync)} + 2 = ${f3(line2Limit)} ms | ${line2 ? 'PASS' : 'MISS'} |`);
out.push('');
out.push(`Line 1 overall: ${line1 ? 'PASS' : 'MISS'}. Line 2: ${line2 ? 'PASS' : 'MISS'}.`);
out.push('');
out.push('**Budget derived by the pre-registered rule**');
out.push('');
out.push(`- CPU term: (G0 added p99 at N=32 = ${f3(g0n32)} ms + ES256 p99 ${f3(r.es256VerifyMs.p99)} ms) × 1.5, rounded up to 0.5 ms, capped at 2 ms → **${cpuTerm} ms**`);
out.push(`- Durable term: (${best} added p99 at N=32 − G0 added p99 at N=32 = ${f3(dur32 - g0n32)} ms) / fsync_p99 ${f3(fsync)} ms × 1.5, rounded up to 0.25, capped at 2.0 → **${durUnits} × fsync_p99**`);
out.push(`- **Budget: added p99 ≤ ${cpuTerm} ms + ${durUnits} × fsync_p99** (on this machine: ${f3(cpuTerm + durUnits * fsync)} ms)`);
if (cells['G2s-lazy@32']) {
  out.push('');
  out.push(`Supplementary (not pre-registered): G2s-lazy added p99: ${conc.map((c) => `N=${c} ${f3(added('G2s-lazy', c))} ms`).join(', ')}.`);
}
console.log(out.join('\n'));
