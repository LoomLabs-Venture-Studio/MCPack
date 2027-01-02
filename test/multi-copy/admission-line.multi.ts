/**
 * New holds of many people on copies in processes of their own, on one journal directory. Every hold changes the
 * deployment-wide admission record, so the copies' batches make each other stale: none may be refused for that, also not
 * those of a quiet copy beside one that never rests.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

const procs: CopyProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function start(n: number): Promise<CopyProcess[]> {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-al-'));
  roots.push(root);
  const d = copyDeployment(root, {
    labels: true, compactionTimers: false, durableWaitTimeoutMs: 20_000, admission: { openPlans: 50, pendingHolds: 50, perMinute: 600, burst: 50, deploymentWide: 1_000_000 },
  });
  const copies = await d.startMany(n);
  procs.push(...copies);
  return copies;
}

let people = 0;
const holds = new Set<string>();
/** A held read by a new person and an agent of theirs (an agent's identical call gets the hold it has): `held`, or the answer. */
const hold = async (copy: CopyProcess): Promise<string> => {
  people += 1;
  const { text } = await copy.request<CallAnswer>('callFor', { agent: `agent-${people}`, userKey: `person-${people}`, tool: 'read_customer', args: { q: 'hold' } });
  if (!text.startsWith('{')) return text;
  const { status, hold_id } = JSON.parse(text) as { status: string; hold_id: string };
  holds.add(hold_id);
  return status;
};

it('3 copies, 90 people at the same moment, 3 times: every call is held', async () => {
  const copies = await start(3);
  for (let round = 0; round < 3; round += 1) {
    const answers = await Promise.all(Array.from({ length: 90 }, (_, i) => hold(copies[i % 3]!)));
    expect(answers.filter((status) => status !== 'held')).toEqual([]);
  }
  expect(holds.size).toBe(people);
}, 120_000);

it('a quiet copy beside one that never rests: every call is held after a few tries', async () => {
  const [busy, quiet] = (await start(2)) as [CopyProcess, CopyProcess];
  await busy.request('floodStart', { tool: 'read_customer', args: { q: 'hold' }, concurrency: 200, people: 'busy' });
  await expect.poll(() => busy.request<number>('floodCount'), { timeout: 60_000 }).toBeGreaterThan(1_000);
  const before = await busy.request<number>('floodCount');
  for (let i = 0; i < 10; i += 1) expect(await hold(quiet)).toBe('held');
  const after = await busy.request<number>('floodCount');
  const { conflicts } = await quiet.request<{ conflicts: { crossCopy: number } }>('journalMetrics');
  // The other copy went on meanwhile, and its batches made those of this one stale twice a hold at most.
  expect(after - before).toBeGreaterThan(200);
  expect(conflicts.crossCopy).toBeLessThanOrEqual(20);
  expect(await busy.request('floodStop')).toMatchObject({ refused: 0 });
}, 60_000);
