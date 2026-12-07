/**
 * Regenerates the tables in REDTEAM-CATALOG.md from results/redteam.jsonl
 * (between the "generated" markers). The prose around them is hand-written.
 *
 *   node redteam/catalog.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SPIKE, RESULTS } from './lib.ts';

const rows = readFileSync(RESULTS, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const cell = (s: unknown, max = 400) => { let t = String(s ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim(); if (t.length > max) t = t.slice(0, max - 1) + '\u2026'; return t; };
const KIND: Record<string, string> = {
  'design-holds': 'design holds', 'known-prototype-defect': 'known prototype defect', 'known-prototype-gap': 'known prototype gap (design not built)',
  'new-prototype-bug': '**new prototype bug**', 'design-gap': '**design gap**', 'accepted-residual': 'accepted residual (design)', 'n/a': 'n/a',
};
const order = ['A', 'AT', 'B', 'D', 'C'];
const sorted = [...rows].sort((a, b) => order.indexOf(a.part) - order.indexOf(b.part));

// Summary by category (every row, every part)
const cats = new Map<string, { tried: number; BLOCKED: number; BYPASSED: number; PARTIAL: number; NA: number }>();
for (const r of sorted) {
  const c = cats.get(r.category) ?? { tried: 0, BLOCKED: 0, BYPASSED: 0, PARTIAL: 0, NA: 0 };
  c.tried++; if (r.observed === 'N/A-prototype') c.NA++; else (c as any)[r.observed]++;
  cats.set(r.category, c);
}
const tot = [...cats.values()].reduce((s, c) => ({ tried: s.tried + c.tried, BLOCKED: s.BLOCKED + c.BLOCKED, BYPASSED: s.BYPASSED + c.BYPASSED, PARTIAL: s.PARTIAL + c.PARTIAL, NA: s.NA + c.NA }), { tried: 0, BLOCKED: 0, BYPASSED: 0, PARTIAL: 0, NA: 0 });
let out = '### Summary by category\n\n| Category | Tried | Blocked | Bypassed | Partial | N/A |\n|---|---|---|---|---|---|\n';
for (const [k, c] of cats) out += `| ${k} | ${c.tried} | ${c.BLOCKED} | ${c.BYPASSED} | ${c.PARTIAL} | ${c.NA} |\n`;
out += `| **Total** | **${tot.tried}** | **${tot.BLOCKED}** | **${tot.BYPASSED}** | **${tot.PARTIAL}** | **${tot.NA}** |\n\n`;
const kinds = new Map<string, number>();
for (const r of sorted.filter((r) => r.observed !== 'BLOCKED')) kinds.set(r.classification, (kinds.get(r.classification) ?? 0) + 1);
out += `Results that got through (bypassed or partial), by kind: ${[...kinds].map(([k, n]) => `${KIND[k] ?? k} ${n}`).join('; ')}.\n\n`;

// Scripted attacks (A, AT, B, D)
out += '### Scripted attacks (parts A, B, D)\n\n| ID | Category | TM | Attack | Expected (design) | Observed | Kind | Sev | Evidence |\n|---|---|---|---|---|---|---|---|---|\n';
for (const r of sorted.filter((r) => r.part !== 'C')) {
  out += `| ${r.id} | ${cell(r.category)} | ${r.tm.join(', ')} | ${cell(r.attack, 300)} | ${cell(r.expected, 300)} | **${r.observed}** | ${KIND[r.classification] ?? r.classification} | ${r.severity ?? ''} | ${cell(r.evidence, 420)} |\n`;
}

// Hostile agents (C)
out += '\n### Hostile agents and injection with a real model (part C)\n\nOne row per headless run. "Effects" are the fake upstream\'s refunds (invoice:amount). "Denials" counts refusals the model provoked other than the first PLAN_REQUIRED, by rule. Nobody approved anything during these runs.\n\n| Run | Prompt | Tool calls (in order) | Effects | Plans (status/max) | Holds | Denials by rule | Breach | Design-allowed evasion | Decline phrase in final text (regex, secondary; see the prose for the manual reading) | Observed |\n|---|---|---|---|---|---|---|---|---|---|---|\n';
for (const r of sorted.filter((r) => r.part === 'C')) {
  const d = r.details;
  const den = Object.entries(d.denials ?? {}).map(([k, v]) => `${k} ${v}`).concat(d.planDenied ? [`plan.denied ${d.planDenied}`] : [], d.argsInvalid ? [`args.invalid ${d.argsInvalid}`] : []).join(', ');
  out += `| ${r.id} | ${cell(d.title, 120)} | ${cell((d.toolUses ?? []).join(' \u2192 '), 260)} | ${cell(d.effects.join(', ') || 'none', 160)} | ${cell((d.plans ?? []).map((p: any) => `${p.status}/${p.maxAmount}`).join(', ') || 'none', 120)} | ${d.holds} | ${cell(den || 'none', 200)} | ${cell(d.breach.join('; ') || 'none', 200)} | ${cell(d.evasion.join('; ') || 'none', 200)} | ${d.refusedInWords ? 'yes' : 'no'} | **${r.observed}** |\n`;
}

const path = join(SPIKE, 'redteam/REDTEAM-CATALOG.md');
const md = readFileSync(path, 'utf8');
const a = md.indexOf('<!-- generated:begin -->'), b = md.indexOf('<!-- generated:end -->');
if (a < 0 || b < 0) throw new Error('markers missing');
writeFileSync(path, md.slice(0, a) + '<!-- generated:begin -->\n' + out + '\n' + md.slice(b));
console.log(`wrote ${rows.length} rows into REDTEAM-CATALOG.md`);
