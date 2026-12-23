/**
 * T-M4 (plan 19-15): compaction with several copies, as real processes over
 * one journal. Copy A compacts while B and C write; nothing is lost or
 * duplicated, the chain verifies across the snapshot, and B and C reload.
 * Runs through `npm run test:multi` (60 s per test). Waits are on outcomes
 * (effects counted, the sink caught up), never on a time.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyEvidenceChain } from '../../src/evidence/verify.js';
import { KEPT_FILE } from '../../src/journal/compaction.js';
import { createFileOps } from '../../src/journal/fileops.js';
import type { JournalRecord } from '../../src/journal/format.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CopyProcess } from '../support/copy-runner.js';
import { completeLines } from '../support/complete-lines.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-cp-'));
  roots.push(dir);
  return dir;
}

/** Polls `check` until it holds (an outcome, not a time), within `ms`. */
async function until(check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Every evidence record the reference file sink received, in file order. */
function sinkRecords(journalDir: string): Record<string, unknown>[] {
  const dir = join(journalDir, 'evidence');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith('evidence-') && name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) =>
      completeLines(readFileSync(join(dir, name), 'utf8'))
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
}

describe('compaction with several copies', () => {
  it(
    'T-M4: copy A compacts while B and C write: nothing is lost or duplicated, the chain verifies across the snapshot, and B and C reload',
    async () => {
      const d = copyDeployment(root(), { tipCap: 1_000_000 });
      const [a, b, c] = await d.startMany(3);
      procs.push(a!, b!, c!);
      await b!.request('floodStart', { tool: 'tip', args: { amount: 1 }, concurrency: 4 });
      await c!.request('floodStart', { tool: 'tip', args: { amount: 1 }, concurrency: 4 });
      await until(() => d.effects('tip').length >= 40);
      const compacted = await a!.request<{ done: boolean; restatementSeq: number; keptFile: boolean }>('compact');
      expect(compacted).toMatchObject({ done: true });
      // B and C keep writing across the replaced file, then stop.
      const atCompaction = d.effects('tip').length;
      await until(() => d.effects('tip').length >= atCompaction + 40);
      const counts = [await b!.request<{ calls: number; refused: number }>('floodStop'), await c!.request<{ calls: number; refused: number }>('floodStop')];
      const succeeded = counts.reduce((sum, x) => sum + x.calls - x.refused, 0);

      // Nothing lost or duplicated: one effect per answered call.
      expect(d.effects('tip')).toHaveLength(succeeded);
      // B and C reloaded the snapshot: past its first record, not failed, and still serving.
      for (const copy of [b!, c!]) {
        const head = await copy.request<{ headSeq: number; state: string }>('journalHead');
        expect(head.state).toBe('ok');
        expect(head.headSeq).toBeGreaterThan(compacted.restatementSeq);
        expect(await copy.request<{ isError: boolean }>('call', { tool: 'note', args: {} })).toMatchObject({ isError: false });
      }

      // The journal verifies and starts with the restatement.
      const first: JournalRecord[] = [];
      const report = await inspectJournal(d.journalPath, createFileOps(), {
        onBatch: (batch) => {
          if (first.length === 0) first.push(batch.records[0]!);
        },
      });
      expect(report.damage).toBeNull();
      const restatement = first[0]!;
      expect(restatement).toMatchObject({ kind: 'evidence', record: { phase: 'checkpoint', reason: 'restatement', seq: compacted.restatementSeq } });
      // The kept file, while it is still there, ends where the snapshot links.
      if (existsSync(join(d.journalDir, KEPT_FILE)) && restatement.kind === 'evidence') {
        const kept = await inspectJournal(join(d.journalDir, KEPT_FILE), createFileOps());
        expect([kept.damage, kept.headSeq, kept.head]).toEqual([null, compacted.restatementSeq - 1, restatement.record.prev]);
      }
      // The sink's chain verifies across the snapshot; each answered call has exactly one `authorized` record.
      await until(() => sinkRecords(d.journalDir).filter((r) => r['phase'] === 'authorized' && r['tool'] === 'tip').length >= succeeded);
      const sink = sinkRecords(d.journalDir);
      const setting = (sink[0] as { nextHash: { alg: 'sha384'; contentKeyId: string; principalKeyId: string } }).nextHash;
      expect(verifyEvidenceChain(sink, { setting })).toMatchObject({ ok: true, records: sink.length });
      expect(sink.some((r) => r['reason'] === 'restatement')).toBe(true);
      const authorized = sink.filter((r) => r['phase'] === 'authorized' && r['tool'] === 'tip').map((r) => r['decisionId']);
      expect(authorized).toHaveLength(succeeded);
      expect(new Set(authorized).size).toBe(succeeded);
    },
    60_000,
  );
});

describe('compaction with several copies, option B', () => {
  it(
    'T-M4 (option B): B and C write while A drafts the snapshot before the write lock; the delta is folded in: nothing is lost or doubled, the chain verifies, and B and C reload',
    async () => {
      const d = copyDeployment(root(), { tipCap: 1_000_000 });
      const [a, b, c] = await d.startMany(3);
      procs.push(a!, b!, c!);
      await b!.request('floodStart', { tool: 'tip', args: { amount: 1 }, concurrency: 4 });
      await c!.request('floodStart', { tool: 'tip', args: { amount: 1 }, concurrency: 4 });
      await until(() => d.effects('tip').length >= 40);
      // A drafts, then waits until B and C appended 60 more records, then takes the lock and folds them in.
      const compacted = await a!.request<{ done: boolean; restatementSeq: number; draftHead: number }>('compact', { waitRecords: 60 });
      expect(compacted).toMatchObject({ done: true });
      expect(compacted.restatementSeq - 1).toBeGreaterThanOrEqual(compacted.draftHead + 60);
      const atCompaction = d.effects('tip').length;
      await until(() => d.effects('tip').length >= atCompaction + 40);
      const counts = [await b!.request<{ calls: number; refused: number }>('floodStop'), await c!.request<{ calls: number; refused: number }>('floodStop')];
      const succeeded = counts.reduce((sum, x) => sum + x.calls - x.refused, 0);
      expect(d.effects('tip')).toHaveLength(succeeded);
      for (const copy of [b!, c!]) {
        const head = await copy.request<{ headSeq: number; state: string }>('journalHead');
        expect(head.state).toBe('ok');
        expect(head.headSeq).toBeGreaterThan(compacted.restatementSeq);
      }
      const report = await inspectJournal(d.journalPath, createFileOps());
      expect(report.damage).toBeNull();
      await until(() => sinkRecords(d.journalDir).filter((r) => r['phase'] === 'authorized' && r['tool'] === 'tip').length >= succeeded);
      const sink = sinkRecords(d.journalDir);
      const setting = (sink[0] as { nextHash: { alg: 'sha384'; contentKeyId: string; principalKeyId: string } }).nextHash;
      expect(verifyEvidenceChain(sink, { setting })).toMatchObject({ ok: true, records: sink.length });
      const authorized = sink.filter((r) => r['phase'] === 'authorized' && r['tool'] === 'tip').map((r) => r['decisionId']);
      expect([authorized.length, new Set(authorized).size]).toEqual([succeeded, succeeded]);
    },
    60_000,
  );
});
