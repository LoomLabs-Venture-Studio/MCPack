/**
 * Every finished call gets its final record (22-15), across real processes and
 * `kill -9`: a success's `completed` record is queued when its caller is
 * answered and rides the copy's next flush, so another copy may compact the
 * journal, or a newer configuration replace the copy, in between.
 *
 * To make that moment certain, a copy is stopped (`SIGSTOP`) with the record
 * queued: a lock helper holds the write lock while the tool answers. In every
 * test each call runs at most once, its usage is charged exactly once, and the
 * evidence chain verifies. Within one process: `test/settlement.test.ts` and
 * `test/destroy.test.ts` ("the generation drain"). Children run the built
 * package (`dist/`): `npm run build` first.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { verifyEvidenceChain } from '../../src/evidence/verify.js';
import type { OperationRecord } from '../../src/pipeline/reserve.js';
import type { WindowRecord } from '../../src/pipeline/rolling.js';
import { SUPERSEDED_EXIT_CODE } from '../../src/serve.js';
import type { CallerEvidenceRecord, HashSetting } from '../../src/state/store.js';
import { completeLines } from '../support/complete-lines.js';
import { copyDeployment, journalVerify, stopOutsideWriteLock } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyOptions, CopyProcess } from '../support/copy-runner.js';

const procs: CopyProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const WAIT = { timeout: 30_000, interval: 50 };

function deployment(options: CopyOptions = {}): CopyDeployment {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-fr-'));
  roots.push(root);
  return copyDeployment(root, { tipCap: 1_000_000, ...options });
}

async function start(d: CopyDeployment, generation = 1): Promise<CopyProcess> {
  const copy = await d.start({ generation });
  procs.push(copy);
  return copy;
}

/** Every evidence record the file sink received, in order. */
function sent(d: CopyDeployment): CallerEvidenceRecord[] {
  const dir = join(d.journalDir, 'evidence');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith('evidence-') && name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) => completeLines(readFileSync(join(dir, name), 'utf8')).map((line) => JSON.parse(line) as CallerEvidenceRecord));
}

/** The calls of `tip` not settled, as `copy` reads them from the journal: each one's status. */
const open = async (copy: CopyProcess): Promise<string[]> => (await copy.request<[string, OperationRecord][]>('scan', { prefix: 'op/' })).map(([, op]) => op.status);
/** The calls of `tip` its rolling cap counts. */
const charged = async (copy: CopyProcess): Promise<number> =>
  (await copy.request<[string, WindowRecord][]>('scan', { prefix: 'rolling/' })).reduce((sum, [, w]) => sum + w.buckets.reduce((n, [, calls]) => n + calls, 0), 0);

/** A call of `tip` in `copy`, answered as a success, its record queued; the copy is stopped before it can be written. */
async function stoppedWithRecordQueued(d: CopyDeployment, copy: CopyProcess): Promise<void> {
  const seen = d.upstream().filter((line) => line.kind === 'seen').length;
  await copy.request('arm', { point: 'late' });
  const answer = copy.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } });
  await vi.waitFor(() => expect(d.upstream().filter((line) => line.kind === 'seen')).toHaveLength(seen + 1), WAIT);
  await stopOutsideWriteLock(copy, d, async () => {
    expect(await copy.request<boolean>('release')).toBe(true);
    expect(await answer).toEqual({ isError: false, text: 'done tip' });
  });
}

interface Compacted {
  readonly done: boolean;
  readonly changes: readonly string[];
}

/** Compacts in `copy` once no kept file of an earlier compaction waits for the sink. */
async function compact(copy: CopyProcess): Promise<void> {
  await vi.waitFor(async () => expect(await copy.request<Compacted>('compact', { checkpoints: true })).toMatchObject({ done: true }), WAIT);
}

/**
 * Of `calls` calls of `tip`: each ran once and is charged once, no operation is open, the sink has one final record of
 * each, and the journal's and the sink's chains verify. `copy` is left running.
 */
async function allFinal(d: CopyDeployment, copy: CopyProcess, calls: number, rule = 'quota.completed'): Promise<void> {
  await vi.waitFor(async () => expect(await open(copy)).toEqual([]), WAIT);
  expect(d.effects('tip')).toHaveLength(calls);
  expect(await charged(copy)).toBe(calls);
  const finals = (): CallerEvidenceRecord[] => sent(d).filter((r) => r.phase === 'completed' || r.phase === 'uncertain');
  await vi.waitFor(() => expect(finals()).toHaveLength(calls), WAIT);
  expect(finals().every((r) => r.rulesFired[0] === rule)).toBe(true);
  expect(new Set(finals().map((r) => r.decisionId)).size).toBe(calls);
  await verified(d);
}

async function verified(d: CopyDeployment): Promise<void> {
  const records = sent(d);
  const setting = (records[0] as unknown as { nextHash: HashSetting }).nextHash;
  expect(verifyEvidenceChain(records as never, { setting })).toMatchObject({ ok: true, records: records.length });
  expect((await journalVerify(d.journalDir)).code).toBe(0);
}

it('another process compacts, killed before each of its changes to the disk in turn, then not killed: the queued record is written once, on whichever file is left', async () => {
  const d = deployment();
  const copy = await start(d);
  let calls = 0;
  let replaced = 0;
  let finished: Compacted | undefined;
  for (let killAt = 1; finished === undefined; killAt += 1) {
    const other = await start(d);
    await stoppedWithRecordQueued(d, copy);
    calls += 1;
    const from = readFileSync(d.journalPath).subarray(0, 64).toString('hex');
    finished = await other.request<Compacted>('compact', { killAt, checkpoints: true }).catch((error: Error) => {
      expect(error.message).toContain('SIGKILL');
      return undefined;
    });
    if (readFileSync(d.journalPath).subarray(0, 64).toString('hex') !== from) replaced += 1;
    copy.signal('SIGCONT');
    await vi.waitFor(async () => expect(await open(copy)).toEqual([]), WAIT);
    if (finished === undefined) expect((await other.exited).signal).toBe('SIGKILL');
    else expect(finished).toMatchObject({ done: true });
    // The kept file, if there is one, is settled once the sink has everything in it: the next compaction needs that.
    await vi.waitFor(async () => expect((await copy.request<{ keptFile: boolean }>('metrics')).keptFile).toBe(false), WAIT);
  }
  // Every step was one to die before: the snapshot's writes and fsync, the kept link, the rename and the directory's.
  expect(finished.changes).toEqual(expect.arrayContaining(['write', 'fsync', 'link', 'rename']));
  expect(calls).toBeGreaterThan(finished.changes.length);
  expect(replaced).toBeGreaterThan(1);
  expect((await copy.request<{ conflicts: { crossCopy: number } }>('metrics')).conflicts.crossCopy).toBeGreaterThanOrEqual(replaced);
  await allFinal(d, copy, calls);
}, 240_000);

it('the copy with the queued record is killed after the compaction: as after any crash, the call stays reserved and charged once, and nothing runs it again', async () => {
  const d = deployment();
  const copy = await start(d);
  const other = await start(d);
  await stoppedWithRecordQueued(d, copy);
  await compact(other);
  await copy.kill();
  expect(await open(other)).toEqual(['reserved']);
  expect(await other.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).toMatchObject({ isError: false });
  await vi.waitFor(async () => expect(await open(other)).toEqual(['reserved']), WAIT);
  expect(await charged(other)).toBe(2);
  expect(d.effects('tip')).toHaveLength(2);
  await vi.waitFor(() => expect(sent(d).filter((r) => r.phase === 'completed')).toHaveLength(1), WAIT);
  await verified(d);
}, 120_000);

it('a newer configuration replaces the copy, and compacts: the queued record is written on the new file before the copy exits', async () => {
  const d = deployment();
  const old = await start(d);
  await stoppedWithRecordQueued(d, old);
  const next = await start(d, 2);
  await compact(next);
  old.signal('SIGCONT');
  expect((await old.exited).code).toBe(SUPERSEDED_EXIT_CODE);
  expect(await open(next)).toEqual([]);
  await allFinal(d, next, 1);
}, 120_000);

it('a newer configuration replaces a copy whose tool never answers: once its timeout is recorded the copy exits within its bound', async () => {
  const d = deployment({ handlerTimeoutMs: 500 });
  const old = await start(d);
  await old.request('arm', { point: 'hang' });
  expect((await old.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).text).toMatch(/^Outcome unknown/);
  const next = await start(d, 2);
  const from = performance.now();
  expect((await old.exited).code).toBe(SUPERSEDED_EXIT_CODE);
  // 5 s and the durable wait (2 s), then the close; room for a slow runner.
  expect(performance.now() - from).toBeLessThan(7_000 + 15_000);
  expect(await open(next)).toEqual(['uncertain']);
  expect(await charged(next)).toBe(1);
  expect(d.effects('tip')).toHaveLength(0);
  await vi.waitFor(() => expect(sent(d).filter((r) => r.phase === 'uncertain').map((r) => r.rulesFired[0])).toEqual(['quota.uncertain_timeout']), WAIT);
  await verified(d);
}, 120_000);

it('destroy() is called with the record still queued on the replaced file: it is written before the journal closes, within timeoutMs', async () => {
  const d = deployment();
  const copy = await start(d);
  const other = await start(d);
  await stoppedWithRecordQueued(d, copy);
  await compact(other);
  const destroyed = copy.request<number>('destroy', { timeoutMs: 5_000 });
  copy.signal('SIGCONT');
  expect(await destroyed).toBeLessThan(5_000 + 2_000);
  expect(await open(other)).toEqual([]);
  await allFinal(d, other, 1);
}, 120_000);

it('two processes answer calls while a third compacts, five times: every answered call has its one final record', async () => {
  const d = deployment();
  const [other, ...busy] = [await start(d), await start(d), await start(d)];
  await Promise.all(busy.map((copy) => copy.request('floodStart', { tool: 'tip', args: { amount: 1 }, concurrency: 4 })));
  for (let i = 0; i < 5; i += 1) {
    const before = d.effects('tip').length;
    await vi.waitFor(() => expect(d.effects('tip').length).toBeGreaterThan(before + 20), WAIT);
    await compact(other!);
  }
  const floods = await Promise.all(busy.map((copy) => copy.request<{ calls: number; refused: number }>('floodStop')));
  await allFinal(d, other!, floods.reduce((sum, f) => sum + f.calls - f.refused, 0));
}, 120_000);
