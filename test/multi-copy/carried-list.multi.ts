/**
 * A content-key change with a list far over the old limit of one record (journal format 3), in real processes: 2,000
 * windows of other people, `tip`'s rolling cap (7 an hour, 5 used before the change) and a dead letter. The same list in
 * one process, up to about 22,000 names: `test/carried-long.test.ts`.
 *
 * - **`SIGKILL` at each change to the disk** that the switch's start makes, and then that a compaction makes, writes cut
 *   in half: the next start with either key does what docs/journal.md says, the cap has exactly 2 calls left, every
 *   window is still there and `mcpack journal verify` passes.
 * - **Two copies**: both call while one compacts, and count the same limit.
 * - **A clock reset** (`mcpack journal clock-reset`) after a jump, taken up by two copies at once.
 * - **The build of `main` before format 3**: it refuses a format 3 journal and writes nothing, at startup and beside a new
 *   copy; the new build takes over a journal it wrote, its `v: 0` list included, and changes the key again.
 *
 * Runs through `npm run test:multi`; its children run `dist/` (build first).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HashSetting } from '../../src/state/store.js';
import { CARRIED_KEY } from '../../src/journal/chain.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { HEADER_BYTES, MAX_FRAME_BYTES } from '../../src/journal/format.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { readJournalSetting } from '../../src/journal/switch.js';
import { MCPACK_EXIT, runMcpackCli } from '../../src/journal/tool.js';
import { copyDeployment, journalVerify, stopOutsideWriteLock, writtenSince } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyOptions, CopyProcess, CopyTweak, StartOptions } from '../support/copy-runner.js';
import { priorBuildDist } from '../support/prior-build.js';

/** `main` before format 3: it writes format 2 and reads formats 1 and 2. */
const FORMAT_2_COMMIT = '78aaa795';
const NAMES = 2_000;
const TIP_CAP = 7;
const USED = 5;

const roots: string[] = [];
const procs: CopyProcess[] = [];
afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function deployment(options: CopyOptions = {}): CopyDeployment {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-cl-'));
  roots.push(root);
  return copyDeployment(root, { compactionTimers: false, tipCap: TIP_CAP, handlerTimeoutMs: 300, durableWaitTimeoutMs: 30_000, ...options });
}
async function start(d: CopyDeployment, options: StartOptions = {}): Promise<CopyProcess> {
  const proc = await d.start(options);
  procs.push(proc);
  return proc;
}
/** A copy with this content key active and the ones before it retired. Keys are in the fingerprint: another generation. */
const using = (contentKey: 'c1' | 'c2' | 'c3', generation: number, tweak: CopyTweak = {}): StartOptions => ({
  generation,
  tweak: { ...tweak, ...(contentKey === 'c1' ? {} : { contentKey }) },
});

interface Compacted {
  readonly done: boolean;
  readonly changes: readonly string[];
}
type Entry = readonly [string, Record<string, unknown>];
const scan = (copy: CopyProcess, prefix: string): Promise<Entry[]> => copy.request<Entry[]>('scan', { prefix });
const tip = async (copy: CopyProcess): Promise<boolean> => !(await copy.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError;
const itemsOf = async (copy: CopyProcess): Promise<Record<string, HashSetting>> =>
  (await scan(copy, CARRIED_KEY))[0]?.[1]['items'] as Record<string, HashSetting> ?? {};

/** Uses the limits up to a point under the copy's key: 5 of 7 tips, 2,000 windows and one dead letter. */
async function use(copy: CopyProcess, names = NAMES): Promise<void> {
  for (let i = 0; i < USED; i += 1) expect(await tip(copy)).toBe(true);
  await copy.request('windows', { n: names });
  const plan = await copy.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 5 });
  const held = JSON.parse((await copy.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150, plan_handle: plan.plan_handle } })).text) as { hold_id: string };
  await copy.request('arm', { point: 'hang' });
  expect(await copy.request('approve', { holdId: held.hold_id, as: 'fin1' })).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(await copy.request('hold', { holdId: held.hold_id })).toMatchObject({ status: 'uncertain' }), { timeout: 30_000, interval: 50 });
  await copy.request('arm', {});
}

/** What must be true after every start: the windows, the dead letter, and `left` more calls of `tip`, no fewer and no more. */
async function counts(copy: CopyProcess, left = TIP_CAP - USED, names = NAMES): Promise<void> {
  expect((await scan(copy, 'usage/')).filter(([key]) => /:0{80}/.test(key))).toHaveLength(names);
  expect((await scan(copy, 'hold/')).map(([, hold]) => hold['status'])).toEqual(['uncertain']);
  for (let i = 0; i < left; i += 1) expect(await tip(copy)).toBe(true);
  expect(await tip(copy)).toBe(false);
}
/** Every running limit under a retired key is on the list, by name. */
async function allListed(copy: CopyProcess, active: string): Promise<void> {
  const items = await itemsOf(copy);
  const old = (await Promise.all(['usage/', 'rolling/', 'hold/'].map((prefix) => scan(copy, prefix)))).flat().filter(([key]) => !key.includes(`:${active}:`));
  expect(old.length).toBeGreaterThan(NAMES);
  expect(old.filter(([key]) => !Object.hasOwn(items, key)).map(([key]) => key)).toEqual([]);
}
async function verifies(d: CopyDeployment): Promise<void> {
  const verified = await journalVerify(d.journalDir);
  expect([verified.code, verified.stderr]).toEqual([0, '']);
}

/** Each batch's format, and the longest record it holds. */
function batchesOnDisk(path: string): { readonly format: number; readonly longest: number }[] {
  const raw = readFileSync(path);
  const out: { format: number; longest: number }[] = [];
  for (let at = 0; at < raw.length; ) {
    const end = at + HEADER_BYTES + raw.readUInt32LE(at + 24);
    let longest = 0;
    for (let f = at + HEADER_BYTES; f < end; f += 4 + raw.readUInt32LE(f)) longest = Math.max(longest, raw.readUInt32LE(f));
    out.push({ format: raw.readUInt16LE(at + 4), longest });
    at = end;
  }
  return out;
}

/** The journal directory as it is now, to go back to: the files with their modes, which a start checks. */
function saved(d: CopyDeployment, name: string): () => void {
  const copy = (from: string, to: string): void => {
    rmSync(to, { recursive: true, force: true });
    execFileSync('cp', ['-Rp', from, to]);
  };
  const kept = join(d.root, name);
  copy(d.journalDir, kept);
  return () => copy(kept, d.journalDir);
}

describe('killed at each step, with a list twenty times the old limit', () => {
  it('SIGKILL at each change to the disk of the key change: the new key goes on with it, the old key works until the change is announced and is refused after, and no limit is given back', async () => {
    const d = deployment();
    const old = await start(d);
    await use(old);
    await old.close();
    const before = saved(d, 'before');
    const seen = { torn: 0, open: 0, closed: 0, announced: 0 };
    let died = true;
    for (let dieAt = 1; died; dieAt += 1) {
      before();
      const copy = await start(d, using('c2', 2, { dieAt })).catch((error: Error) => error);
      died = copy instanceof Error;
      if (copy instanceof Error) expect(copy.message).toMatch(/\(SIGKILL\)$/);
      else await copy.close();
      const bytes = readFileSync(d.journalPath);
      const left = await inspectJournal(d.journalPath, createFileOps());
      expect(left.damage).toBeNull();
      if ((left.tornTail?.bytes ?? 0) > MAX_FRAME_BYTES) seen.torn += 1;
      const announced = (await readJournalSetting(d.journalPath, createFileOps()))?.contentKeyId === 'c2';
      seen[announced ? 'announced' : 'open'] += 1;
      const crashed = saved(d, 'crashed');

      const next = await start(d, using('c2', 2));
      await allListed(next, 'c2');
      await counts(next);
      await next.close();
      await verifies(d);

      crashed();
      if (announced) {
        await expect(start(d, using('c1', 3))).rejects.toThrow(/active content key "c1" was retired by an earlier switch/);
        // It wrote nothing; at most it cut off the half batch that the kill left.
        expect(readFileSync(d.journalPath).equals(bytes.subarray(0, left.tornTail?.offset))).toBe(true);
      } else {
        const back = await start(d, using('c1', 3));
        // Its plan is still open, or stays closed once the change's first batch closed it.
        if ((await scan(back, 'plan/')).every(([, plan]) => plan['status'] === 'closed')) seen.closed += 1;
        await counts(back);
        await back.close();
        await verifies(d);
      }
    }
    // Every case was met: before the announcement, in the middle of the long record's batch, and after it.
    expect(seen.torn).toBeGreaterThan(0);
    expect(seen.closed).toBeGreaterThan(0);
    expect(seen.open).toBeGreaterThan(seen.closed);
    expect(seen.announced).toBeGreaterThan(1);
  }, 600_000);

  it('SIGKILL at each change to the disk of a compaction that restates the list: the next start has every limit and name, whichever file is left', async () => {
    const d = deployment();
    const old = await start(d);
    await use(old);
    await old.close();
    await (await start(d, using('c2', 2))).close();
    const before = saved(d, 'before');
    const seen = { old: 0, new: 0 };
    let done: Compacted | undefined;
    for (let killAt = 1; done === undefined; killAt += 1) {
      before();
      const from = readFileSync(d.journalPath).subarray(0, HEADER_BYTES);
      const copy = await start(d, using('c2', 2));
      done = await copy.request<Compacted>('compact', { killAt, torn: true, checkpoints: true }).catch((error: Error) => {
        expect(error.message).toContain('SIGKILL');
        return undefined;
      });
      if (done !== undefined) expect(done.done).toBe(true);
      await copy.kill();
      seen[readFileSync(d.journalPath).subarray(0, HEADER_BYTES).equals(from) ? 'old' : 'new'] += 1;
      const next = await start(d, using('c2', 2));
      await allListed(next, 'c2');
      await counts(next);
      await next.close();
      await verifies(d);
    }
    expect(done.changes).toEqual(expect.arrayContaining(['write', 'fsync', 'link', 'rename']));
    expect(seen.old).toBeGreaterThan(3);
    expect(seen.new).toBeGreaterThan(1);
  }, 600_000);
});

describe('several copies, a clock reset and the build before, with such a list', () => {
  it('two copies call while each compacts in turn: both follow the new file with the whole list, and count one limit', async () => {
    // With the compaction duty, which deletes the kept file once the sink has its evidence; it compacts nothing this small by itself.
    const d = deployment({ compactionTimers: true });
    const old = await start(d);
    await use(old);
    await old.close();
    const [a, b] = [await start(d, using('c2', 2)), await start(d, using('c2', 2))];
    for (const [compacts, calls] of [[a, b], [b, a]] as const) {
      // The compaction waits, its draft made, until the other copy has written more: that goes into the new file too.
      const done = compacts.request<Compacted>('compact', { waitRecords: 6 });
      expect(await tip(calls)).toBe(true);
      let over = false;
      void done.catch(() => undefined).then(() => (over = true));
      while (!over) expect(await calls.request<CallAnswer>('call', { tool: 'note', args: {} })).toMatchObject({ isError: false });
      expect(await done).toMatchObject({ done: true });
      for (const copy of [a, b]) await allListed(copy, 'c2');
      await vi.waitFor(async () => expect(await a.request('metrics')).toMatchObject({ keptFile: false }), { timeout: 30_000, interval: 50 });
    }
    for (const copy of [a, b]) await counts(copy, 0);
    expect(d.effects('tip')).toHaveLength(TIP_CAP);
    for (const copy of [a, b]) await copy.close();
    await verifies(d);
  }, 240_000);

  it('a clock that jumped ahead is reset: two copies starting at once keep the list, and what was used before, during and after the jump is one limit', async () => {
    const d = deployment();
    const old = await start(d);
    await use(old);
    await old.close();
    const ahead = await start(d, { ...using('c2', 2), wallOffsetMs: 1_800_000 });
    expect(await tip(ahead)).toBe(true);
    const listed = await itemsOf(ahead);
    await ahead.close();
    let said = '';
    const io = { stdout: { write: (text: string) => (said += text) }, stderr: { write: (text: string) => (said += text) } };
    expect([await runMcpackCli(['journal', 'clock-reset', d.journalDir, '--yes'], io), said]).toEqual([MCPACK_EXIT.ok, expect.stringContaining('Recorded: a clock reset request')]);
    const [a, b] = await d.startMany(2, using('c2', 2));
    procs.push(a!, b!);
    for (const copy of [a!, b!]) expect(Math.abs((await copy.request<{ now: number }>('clock')).now - Date.now())).toBeLessThan(600_000);
    expect(await itemsOf(b!)).toEqual(listed);
    expect(await tip(a!)).toBe(true);
    for (const copy of [a!, b!]) await counts(copy, 0);
    expect(await b!.request('compact')).toMatchObject({ done: true });
    for (const copy of [a!, b!]) {
      await allListed(copy, 'c2');
      await counts(copy, 0);
      await copy.close();
    }
    await verifies(d);
  }, 240_000);

  describe('the build of main before format 3', () => {
    let prior: string | null = null;
    // The first run builds the commit (a tsc run); later ones reuse it.
    beforeAll(() => {
      prior = priorBuildDist({ commit: FORMAT_2_COMMIT });
    }, 240_000);
    const older = (contentKey: 'c1' | 'c2', generation: number): StartOptions => ({ ...using(contentKey, generation, { mode: 'enforce' }), dist: prior! });
    const newer = 'the journal was written by a newer version of MCPack (format 3); this version reads formats 1 and 2. Upgrade this copy or stop it.';

    it('it refuses a journal with a long list, and writes nothing', async (ctx) => {
      if (prior === null) return ctx.skip();
      const d = deployment();
      const old = await start(d);
      await use(old);
      await old.close();
      await (await start(d, using('c2', 2))).close();
      expect(batchesOnDisk(d.journalPath).some((b) => b.format === 3 && b.longest > MAX_FRAME_BYTES)).toBe(true);
      const bytes = readFileSync(d.journalPath);
      await expect(start(d, older('c2', 2))).rejects.toThrow(newer);
      await expect(start(d, older('c1', 3))).rejects.toThrow(newer);
      expect(readFileSync(d.journalPath).equals(bytes)).toBe(true);
    }, 120_000);

    it('its journal, a list of an earlier change included, is taken over; it stops beside the new copy at its next read and writes nothing; the next change makes one long list of both', async (ctx) => {
      if (prior === null) return ctx.skip();
      const d = deployment();
      const first = await start(d, older('c1', 1));
      await use(first, 60);
      await first.close();
      const old = await start(d, older('c2', 2));
      const short = await itemsOf(old);
      expect(Object.keys(short).length).toBeGreaterThan(60);
      expect(new Set(batchesOnDisk(d.journalPath).map((b) => b.format))).toEqual(new Set([2]));

      // Paused outside the write lock, so that everything the new copy writes comes before its next read.
      await stopOutsideWriteLock(old, d);
      // The next generation: the older build's configuration fingerprint isn't this one's (21D), so the same generation
      // is refused. The older copy must still stop at the format, before it learns that it was superseded.
      const next = await start(d, using('c2', 3));
      expect(await tip(next)).toBe(true);
      expect(await itemsOf(next)).toEqual(short);
      const bytes = readFileSync(d.journalPath);
      old.signal('SIGCONT');
      await old.request('catchUp').catch(() => undefined);
      await vi.waitFor(async () => expect(await old.request('journalMetrics')).toMatchObject({ state: 'failed' }), { timeout: 30_000, interval: 50 });
      expect(old.stderr).toContain(newer);
      expect(await tip(old)).toBe(false);
      expect(d.effects('tip')).toHaveLength(USED + 1);
      await old.kill();
      expect(writtenSince(d.journalPath, bytes).filter((b) => b.writer !== next.writer || b.format !== 3)).toEqual([]);
      expect((await inspectJournal(d.journalPath, createFileOps())).damage).toBeNull();
      const formats = batchesOnDisk(d.journalPath).map((b) => b.format).join('');
      expect(formats).toMatch(/^2+3+$/);

      await next.request('windows', { n: NAMES, from: 1_000 });
      await next.close();
      const third = await start(d, using('c3', 4));
      const items = await itemsOf(third);
      expect(Object.keys(items).length).toBeGreaterThan(NAMES + 60);
      for (const [name, setting] of Object.entries(short)) expect(items[name]).toEqual(setting);
      await allListed(third, 'c3');
      await counts(third, 1, NAMES + 60);
      expect(await third.request('compact')).toMatchObject({ done: true });
      await third.close();
      await verifies(d);
    }, 240_000);
  });
});
