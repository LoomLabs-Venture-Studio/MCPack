/**
 * The evidence order of runs on approval across two copies (plan 20-08 Task
 * 1; contracts draft §4.1; 19-FORMAT-DRAFT §3.5; B-20-5).
 *
 * Two copies over one journal each approve 20 holds at once. Every run on
 * approval's `authorized` record comes directly after its own hold's
 * `approval` record in `evidenceSeq`, in the same batch, whatever the other
 * copy's batches put around them. The chain and `mcpack journal verify`
 * pass.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyEvidenceChain } from '../../src/evidence/verify.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { MCPACK_EXIT, runMcpackCli } from '../../src/journal/tool.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const HOLDS_PER_COPY = 20;

type Decision = { readonly ok: boolean; readonly status?: string; readonly reason?: string };
type Evidence = { readonly record: Readonly<Record<string, unknown>>; readonly batch: number };

/** `n` refunds held for the finance role through `proc`, on one plan: their hold IDs. */
async function holds(proc: CopyProcess, n: number): Promise<string[]> {
  const declared = await proc.request<{ status: string; plan_handle: string }>('declare', { tool: 'refund', calls: n });
  expect(declared.status).toBe('approved');
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150 + i, plan_handle: declared.plan_handle } });
    const reply = JSON.parse(answer.text) as { status?: string; hold_id?: string };
    expect(reply.status).toBe('held');
    ids.push(reply.hold_id!);
  }
  return ids;
}

describe('the evidence order of runs on approval across copies (20-08)', () => {
  it(
    'EO-4 (two copies): each copy approves 20 holds at once; every authorized record of a run on approval directly follows its own hold\'s approval record, in the same batch; the chain and mcpack journal verify pass',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-eo-'));
      roots.push(root);
      const d = copyDeployment(root, { admission: { openPlans: 32, pendingHolds: 50, perMinute: 6_000, burst: 1_000, deploymentWide: 10_000 } });
      const [a, b] = (await d.startMany(2)) as [CopyProcess, CopyProcess];
      procs.push(a, b);
      const ofA = await holds(a, HOLDS_PER_COPY);
      const ofB = await holds(b, HOLDS_PER_COPY);
      await Promise.all([a.request('catchUp'), b.request('catchUp')]);
      // Each copy approves its own 20 at once, both copies at the same time, by two approvers each.
      const decisions = await Promise.all([
        ...ofA.map((holdId, i) => a.request<Decision>('approve', { holdId, as: i % 2 === 0 ? 'fin1' : 'fin2' })),
        ...ofB.map((holdId, i) => b.request<Decision>('approve', { holdId, as: i % 2 === 0 ? 'fin3' : 'fin4' })),
      ]);
      expect(decisions.map((x) => (x.ok ? x.status : x.reason))).toEqual(Array(2 * HOLDS_PER_COPY).fill('executing'));
      await Promise.all([a.request('runsIdle'), b.request('runsIdle')]);
      await Promise.all([a.request('close'), b.request('close')]);

      const records: Evidence[] = [];
      let batch = 0;
      const report = await inspectJournal(d.journalPath, createFileOps(), {
        onBatch: (found) => {
          for (const r of found.records) if (r.kind === 'evidence') records.push({ record: r.record as unknown as Record<string, unknown>, batch });
          batch += 1;
        },
      });
      expect(report.damage, report.message ?? '').toBeNull();
      const all = new Set([...ofA, ...ofB]);
      let runs = 0;
      records.forEach((entry, i) => {
        if (entry.record['phase'] !== 'authorized' || !all.has(entry.record['holdId'] as string)) return;
        runs += 1;
        const before = records[i - 1]!;
        expect(before.record).toMatchObject({ phase: 'approval', holdId: entry.record['holdId'], outcome: 'allow', rulesFired: ['approval.approved'] });
        expect(entry.record['evidenceSeq']).toBe((before.record['evidenceSeq'] as number) + 1);
        expect(before.batch).toBe(entry.batch);
      });
      expect(runs).toBe(2 * HOLDS_PER_COPY);
      expect(d.effects('refund').filter((l) => l.holdId !== null && all.has(l.holdId))).toHaveLength(2 * HOLDS_PER_COPY);
      const chain = verifyEvidenceChain(
        records.map((r) => r.record),
        { setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } },
      );
      expect(chain).toMatchObject({ ok: true, records: records.length });
      let err = '';
      const code = await runMcpackCli(['journal', 'verify', d.journalDir], { stdout: { write: () => true }, stderr: { write: (t: string) => (err += t) } });
      expect([code, err]).toEqual([MCPACK_EXIT.ok, '']);
    },
    120_000,
  );
});
