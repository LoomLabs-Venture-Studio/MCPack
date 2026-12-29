/**
 * The drain sends no record the journal may still lose (Phase 22), with served copies as real processes: one stays
 * between its append and its `fsync`, holding the write lock, and the other, which has the drain duty, reads its
 * batch. The sink must not have the batch before that copy flushed the journal itself, without the lock. The random
 * power cuts are in `test/evidence-durability.test.ts`. Runs through `npm run test:multi` (build first).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { completeLines } from '../support/complete-lines.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const run of cleanups.splice(0).reverse()) await run();
});

/** The journal seqs of the records in the default file sink. */
function sent(journalDir: string): number[] {
  const dir = join(journalDir, 'evidence');
  const files = readdirSync(dir).filter((name) => name.startsWith('evidence-'));
  return files.flatMap((name) => completeLines(readFileSync(join(dir, name), 'utf8')).map((line) => (JSON.parse(line) as { seq: number }).seq));
}

async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (const end = performance.now() + 60_000; !(await done()); ) {
    if (performance.now() > end) throw new Error(`still waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

it("another copy's batch goes to the sink only after the drain's copy flushed the journal; the writer is killed before its own fsync", async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-ed-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const d = copyDeployment(root);
  const start = async (): Promise<CopyProcess> => {
    const proc = await d.start();
    cleanups.push(() => proc.kill().catch(() => undefined));
    return proc;
  };
  // The first copy has every duty, the drain's too.
  const drainer = await start();
  const writer = await start();
  const evidence = async (): Promise<number[]> =>
    (await drainer.request<{ kind: string; seq: number }[]>('journal')).filter((r) => r.kind === 'evidence').map((r) => r.seq);
  expect((await writer.request<CallAnswer>('call', { tool: 'note', args: {} })).isError).toBe(false);
  await until(async () => sent(d.journalDir).length === (await evidence()).length, 'the sink has what both copies wrote');

  const appended = writer.request('holdFsync');
  void writer.request('call', { tool: 'note', args: {} }).catch(() => undefined);
  await appended;
  // The writer holds the write lock, so the drainer's next fsync of the journal is its drain's.
  let flushing = false;
  void drainer.request('holdFsync').then(() => (flushing = true), () => undefined);
  const last = (await evidence()).at(-1)!;
  await until(() => flushing || sent(d.journalDir).includes(last), 'the drain flushes the journal, or sends');
  expect({ flushing, sent: sent(d.journalDir).includes(last) }).toEqual({ flushing: true, sent: false });

  expect(await drainer.request('releaseFsync')).toBe(true);
  await until(() => sent(d.journalDir).includes(last), 'the batch is sent once it is flushed');
  await writer.kill();
  expect((await drainer.request<CallAnswer>('call', { tool: 'note', args: {} })).isError).toBe(false);
  await until(async () => sent(d.journalDir).length === (await evidence()).length, 'the sink has all of it, once');
}, 120_000);
