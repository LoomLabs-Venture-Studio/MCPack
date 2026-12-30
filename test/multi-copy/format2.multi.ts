/**
 * 21A-02 (21A-CONTRACTS-DRAFT §4, "Journal format 2: no pre-21A copy writes
 * after the pass"; B-21A-5; MODE's "a pre-21A copy over format 2"): a copy
 * built from Phase 20's `main` (a58cc87, `test/support/prior-build.ts`) runs
 * against a journal this checkout wrote.
 *
 * - **At startup** it refuses, naming format 2, with the file untouched: no
 *   truncation is offered when the first batch is format 2, and when format 2
 *   follows format 1 the truncation it offers has an empty discard list (it
 *   would cut every 21A batch: never accept it).
 * - **Paused** while a 21A copy starts and writes (and, in a second run,
 *   compacts) and then resumed, it fails at its first write and writes nothing
 *   after a format-2 batch; the upstream never sees its call. It is paused
 *   only while a lock helper holds the journal's write lock
 *   (`stopOutsideWriteLock`, 21A-fix6), so it never keeps that lock while
 *   paused, and before the 21A copy starts, so it can't meet format 2 first.
 *
 * Needs the commit in the checkout (CI: `fetch-depth: 0`): missing locally the
 * tests skip, under `CI` they fail. Runs through `npm run test:multi`; its
 * children run `dist/` (build first).
 */
import { readFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import { decodeHeader, HEADER_BYTES } from '../../src/journal/format.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { copyDeployment, stopOutsideWriteLock, writtenSince } from '../support/copy-runner.js';
import type { CopyDeployment, CopyProcess, StartOptions } from '../support/copy-runner.js';
import { PHASE_20_COMMIT, priorBuildDist, PRIOR_BUILD_MISSING } from '../support/prior-build.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) {
    proc.signal('SIGCONT');
    await proc.kill().catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-f2-'));
  roots.push(dir);
  return dir;
}

let prior: string | null = null;
// The first run builds a58cc87 (a tsc run), reused afterwards.
beforeAll(() => {
  prior = priorBuildDist();
}, 240_000);

async function start(d: CopyDeployment, options: StartOptions = {}): Promise<CopyProcess> {
  const proc = await d.start(options);
  procs.push(proc);
  return proc;
}

/** Each batch's header format, writer and first seq, from the bytes on disk. */
function batchesOnDisk(path: string): { readonly format: number; readonly writer: number; readonly firstSeq: number }[] {
  const raw = readFileSync(path);
  const out: { format: number; writer: number; firstSeq: number }[] = [];
  for (let at = 0; at < raw.length; ) {
    const decoded = decodeHeader(raw.subarray(at, at + HEADER_BYTES));
    if (!decoded.ok) throw new Error(`the journal has an undecodable header at byte ${at}`);
    out.push({ format: raw.readUInt16LE(at + 4), writer: decoded.header.writer, firstSeq: decoded.header.firstSeq });
    at += HEADER_BYTES + decoded.header.payloadBytes;
  }
  return out;
}

const tip = (copy: CopyProcess): Promise<{ readonly isError: boolean; readonly text: string }> => copy.request('call', { tool: 'tip', args: { amount: 1 } });

/** Calls through `copy` until `n` batches have been added to the journal. */
async function writeSome(d: CopyDeployment, copy: CopyProcess, calls = 4): Promise<void> {
  for (let i = 0; i < calls; i += 1) expect(await tip(copy)).toMatchObject({ isError: false });
  expect(batchesOnDisk(d.journalPath).length).toBeGreaterThan(1);
}

describe('21A-02: the pre-21A build helper', () => {
  it('a missing commit fails under CI and is a skip (null) elsewhere', () => {
    const missing = { commit: '0123456789abcdef0123456789abcdef01234567', cache: root() };
    expect(() => priorBuildDist({ ...missing, env: { CI: 'true' } })).toThrow(`prior-build: ${PRIOR_BUILD_MISSING(missing.commit)}`);
    expect(() => priorBuildDist({ ...missing, env: { CI: '1' } })).toThrow(/fetch-depth: 0/);
    expect(priorBuildDist({ ...missing, env: {} })).toBeNull();
    expect(priorBuildDist({ ...missing, env: { CI: '' } })).toBeNull();
    expect(priorBuildDist({ ...missing, env: { CI: 'false' } })).toBeNull();
  });

  it('builds the commit once and reuses it: a dist/ whose serve.js loads', async (ctx) => {
    if (prior === null) return ctx.skip();
    expect(prior.startsWith('file://')).toBe(true);
    expect(prior.endsWith('/dist/')).toBe(true);
    expect(priorBuildDist()).toBe(prior);
    const serve = (await import(new URL('serve.js', prior).href)) as { assemble?: unknown };
    expect(typeof serve.assemble).toBe('function');
  });
});

describe('21A-02: a copy built from Phase 20 over a 21A journal (§4, B-21A-5)', () => {
  it(`startup: a journal whose first batch is format 3 is refused naming format 3, no truncation offered, the file untouched (${PHASE_20_COMMIT})`, async (ctx) => {
    if (prior === null) return ctx.skip();
    const d = copyDeployment(root());
    const a = await start(d);
    await writeSome(d, a);
    await a.close();
    const before = { bytes: readFileSync(d.journalPath), mtime: statSync(d.journalPath).mtimeMs };
    expect(batchesOnDisk(d.journalPath).every((b) => b.format === 3)).toBe(true);
    const error = await d.start({ dist: prior }).then(
      () => null,
      (e: unknown) => String((e as Error).message),
    );
    expect(error).not.toBeNull();
    expect(error).toContain('the journal is damaged');
    expect(error).toMatch(/has format 3, which this version doesn't read/);
    expect(error).toContain("Option 2, accepting a truncation, isn't available: the first batch is damaged");
    expect(error).not.toContain('accept-truncation');
    expect(readFileSync(d.journalPath)).toEqual(before.bytes);
    expect(statSync(d.journalPath).mtimeMs).toBe(before.mtime);
  });

  it('startup: format 3 after format-1 batches is refused too, and its truncation has an empty discard list: it would cut every 21A batch, so it is never accepted', async (ctx) => {
    if (prior === null) return ctx.skip();
    const d = copyDeployment(root());
    const old = await start(d, { dist: prior });
    await writeSome(d, old, 2);
    await old.close();
    expect(batchesOnDisk(d.journalPath).every((b) => b.format === 1)).toBe(true);
    // A Phase 20 copy's fingerprint is `fingerprint: 1` (21A-03): the 21A copy is another configuration, generation 2.
    const a = await start(d, { generation: 2 });
    await writeSome(d, a, 2);
    await a.close();
    const formats = batchesOnDisk(d.journalPath).map((b) => b.format);
    expect(formats[0]).toBe(1);
    expect(formats.at(-1)).toBe(3);
    expect(formats.join('')).toMatch(/^1+3+$/);
    const before = readFileSync(d.journalPath);
    const error = await d.start({ dist: prior }).then(
      () => null,
      (e: unknown) => String((e as Error).message),
    );
    expect(error).toMatch(/has format 3, which this version doesn't read/);
    expect(error).toContain('discards no acknowledged batches:');
    expect(readFileSync(d.journalPath)).toEqual(before);
    // The 21A copy still reads the journal that has both formats.
    const again = await start(d, { generation: 2 });
    expect(await tip(again)).toMatchObject({ isError: false });
    expect((await inspectJournal(d.journalPath, createFileOps())).damage).toBeNull();
  });

  for (const how of ['writes', 'compacts'] as const) {
    it(`paused while a 21A copy ${how}, then resumed: it fails at its first write and writes nothing after a format-3 batch; its call never reaches the upstream`, async (ctx) => {
      if (prior === null) return ctx.skip();
      const d = copyDeployment(root(), { compactionTimers: false });
      const old = await start(d, { dist: prior });
      await writeSome(d, old, 2);
      // Stopped before the 21A copy starts, which writes format 3 at once. The older copy writes on its own about a second
      // after a call (the drain's position): between that start and the stop, that would be its first write, it would keep
      // the write lock (below), and the stop would wait for that lock for ever.
      await stopOutsideWriteLock(old, d);
      // A Phase 20 copy's fingerprint is `fingerprint: 1` (21A-03): the 21A copy is generation 2.
      const a = await start(d, { generation: 2 });
      for (let i = 0; i < 3; i += 1) expect(await tip(a)).toMatchObject({ isError: false });
      if (how === 'compacts') expect(await a.request('compact')).toMatchObject({ done: true });
      expect(await tip(a)).toMatchObject({ isError: false });
      const formatsBefore = batchesOnDisk(d.journalPath).map((b) => b.format);
      expect(formatsBefore.at(-1)).toBe(3);
      if (how === 'compacts') expect(new Set(formatsBefore)).toEqual(new Set([3]));
      const bytesBefore = readFileSync(d.journalPath);
      const effectsBefore = d.effects('tip').filter((line) => line.pid === old.pid).length;
      old.signal('SIGCONT');
      const answer = await tip(old);
      expect(answer.isError).toBe(true);
      expect(await old.request<{ state: string }>('journalMetrics')).toMatchObject({ state: 'failed' });
      expect(old.stderr).toMatch(/format 3, which this version doesn't read/);
      // Nothing was written by the old copy after a format-3 batch: the journal still begins with the bytes it was, what
      // follows is the 21A copy's own, and no batch of the old writer is there.
      expect(writtenSince(d.journalPath, bytesBefore).filter((b) => b.writer !== a.writer || b.format !== 3)).toEqual([]);
      const after = batchesOnDisk(d.journalPath);
      const firstNew = after.findIndex((b) => b.format === 3);
      expect(after.slice(firstNew).filter((b) => b.writer === old.writer || b.format !== 3)).toEqual([]);
      expect(d.effects('tip').filter((line) => line.pid === old.pid)).toHaveLength(effectsBefore);
      // The failed copy keeps the write lock until it exits (Phase 19's fail-closed rule), so a 21A copy waits on it: stop it,
      // as the upgrade notes say, and the 21A copy serves again over a journal that verifies.
      await old.kill();
      expect(await tip(a)).toMatchObject({ isError: false });
      expect((await inspectJournal(d.journalPath, createFileOps())).damage).toBeNull();
    });
  }
});
