/**
 * 22-14: a newer journal format stops a running copy, with real processes
 * (22-PLAN.md section 5, piece 14; docs/journal.md, "A newer version beside
 * an older one").
 *
 * - **A newer copy beside an older one.** The newer copy is this build with
 *   the format raised by one (`newer-build.ts`). The older one stops at its
 *   next unlocked read, says why in one line, and writes nothing; gated calls
 *   are refused until it is stopped.
 * - **No false alarm.** Unlocked reads run in this process as fast as they
 *   can beside a writer process whose batches reach the file in pieces, that
 *   compacts all the time, and that is killed inside a batch.
 *
 * Runs through `npm run test:multi`; its children run `dist/` (build first).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { catchUpFresh, nodeJournalStat } from '../../src/journal/catch-up.js';
import type { CatchUpOptions, JournalCursor } from '../../src/journal/catch-up.js';
import { JournalChain } from '../../src/journal/chain.js';
import { JOURNAL_CHAIN_OPTIONS } from '../../src/journal/compaction.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { HEADER_BYTES } from '../../src/journal/format.js';
import { inspectJournal, newerFormatMessage } from '../../src/journal/recover.js';
import { copyDeployment, CopyProcess, DIST, stopOutsideWriteLock, writtenSince } from '../support/copy-runner.js';
import type { CopyDeployment, StartOptions } from '../support/copy-runner.js';
import { newerBuildDist, NEWER_FORMAT } from '../support/newer-build.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-nf-'));
  roots.push(dir);
  return dir;
}

async function start(d: CopyDeployment, options: StartOptions = {}): Promise<CopyProcess> {
  const proc = await d.start(options);
  procs.push(proc);
  return proc;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `check` until it holds (an outcome, not a time), within `ms` on the steady clock. */
async function until(check: () => boolean, ms = 30_000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error('condition not met in time');
    await sleep(20);
  }
}

/** Each batch's format and writer, whatever its format. */
function batchesOnDisk(path: string): { readonly format: number; readonly writer: number }[] {
  const raw = readFileSync(path);
  const out: { format: number; writer: number }[] = [];
  for (let at = 0; at < raw.length; at += HEADER_BYTES + raw.readUInt32LE(at + 24)) out.push({ format: raw.readUInt16LE(at + 4), writer: raw.readUInt32LE(at + 8) });
  return out;
}

const tip = (copy: CopyProcess): Promise<{ readonly isError: boolean; readonly text: string }> => copy.request('call', { tool: 'tip', args: { amount: 1 } });
const linesWith = (copy: CopyProcess, text: string): string[] => copy.stderr.split('\n').filter((line) => line.includes(text));

describe('22-14: a newer copy started beside an older one', () => {
  for (const how of ['writes', 'compacts'] as const) {
    it(`the newer copy ${how}: the older one stops at its next unlocked read${how === 'writes' ? '' : ', asked by nobody'}, in one line, and writes nothing; once it is stopped the newer one serves`, async () => {
      const dir = root();
      const d = copyDeployment(dir, { compactionTimers: false, tipCap: 100 });
      const old = await start(d);
      expect(await tip(old)).toMatchObject({ isError: false });
      // Idle first: what the call left to write (its completion, the drain's position) would meet the newer batch under the lock.
      for (let size = 0, still = 0; still < 20; await sleep(100)) {
        const now = statSync(d.journalPath).size;
        still = now === size ? still + 1 : 0;
        size = now;
      }
      // Paused, so that everything the newer copy does here comes before the older one's next read.
      await stopOutsideWriteLock(old, d);
      // Started with `dist` the newer copy runs in watch mode, another configuration: generation 2.
      const newer = await start(d, { dist: newerBuildDist(dir), generation: 2 });
      expect(await tip(newer)).toMatchObject({ isError: false });
      if (how === 'compacts') expect(await newer.request('compact')).toMatchObject({ done: true });
      expect(batchesOnDisk(d.journalPath).at(-1)!.format).toBe(NEWER_FORMAT);

      old.signal('SIGCONT');
      if (how === 'writes') {
        // One unlocked read, and it has stopped.
        await old.request('catchUp');
        expect(await old.request('journalMetrics')).toMatchObject({ state: 'failed' });
      }
      // Asked nothing, its own timers read the journal.
      await until(() => linesWith(old, 'stopped writing the journal').length > 0);
      const stopLine =
        `MCPack: this copy (writer ${old.writer}, pid ${old.pid}) stopped writing the journal and refuses gated calls until it restarts: ` +
        newerFormatMessage(NEWER_FORMAT).replace(/^MCPack: /, '');
      expect(linesWith(old, 'stopped writing the journal')).toEqual([stopLine]);
      expect(await old.request('journalMetrics')).toMatchObject({ state: 'failed' });

      // Its gated calls are refused, its upstream sees none of them, and what it had read is still there.
      const bytes = readFileSync(d.journalPath);
      const effects = d.effects('tip').length;
      expect(await tip(old)).toMatchObject({ isError: true, text: expect.stringMatching(/^Refused\. \(decision dec_/) });
      expect(((await old.request('scan', { prefix: '' })) as unknown[]).length).toBeGreaterThan(0);
      // It keeps the write lock (docs/journal.md): the newer copy's gated calls are refused too, for as long as it lives.
      expect(await tip(newer)).toMatchObject({ isError: true });
      expect(d.effects('tip')).toHaveLength(effects);
      // Past the next round of duty retries (5 s): nothing more is said of the journal, and no duty is reported lost.
      await sleep(5_500);
      expect(linesWith(old, 'stopped writing the journal')).toEqual([stopLine]);
      expect(linesWith(old, 'duty')).toEqual([]);
      expect(writtenSince(d.journalPath, bytes).filter((b) => b.writer !== newer.writer || b.format !== NEWER_FORMAT)).toEqual([]);

      // The operator stops the older copy: the newer one serves again. An older one can't start any more.
      await old.kill();
      expect(await tip(newer)).toMatchObject({ isError: false });
      await expect(d.start()).rejects.toThrow(newerFormatMessage(NEWER_FORMAT));
      const batches = batchesOnDisk(d.journalPath);
      const first = batches.findIndex((b) => b.format === NEWER_FORMAT);
      expect(batches.slice(first).filter((b) => b.writer === old.writer || b.format !== NEWER_FORMAT)).toEqual([]);
    });
  }
});

/**
 * A process that writes through the file store without a pause: batches of
 * 1 to 20 records of 4 KiB, a compaction after every 10th. Each batch reaches
 * the file in pieces (short writes, a turn of the event loop between them):
 * part of the header, the rest of it, half the payload, the rest. For every
 * other batch the file has its final length first, the missing bytes NUL.
 * `die` kills it with half a batch in the file.
 */
const WRITER = String.raw`
import { createInterface } from 'node:readline';
const [dist, dir] = process.argv.slice(2);
const load = (path) => import(new URL(path, dist).href);
const { openJournalLocks } = await load('journal/locks.js');
const { prepareJournalDir } = await load('journal/dir.js');
const { createFileOps, nodeRawFs } = await load('journal/fileops.js');
const { createFileStateStore } = await load('journal/file-store.js');
let dying = false;
let compacting = false;
let piece = 0;
let longer = false;
const raw = Object.freeze({
  ...nodeRawFs,
  write: async (fd, buffer, offset, length, position) => {
    // offset is where this batch's next byte is: 0 starts a batch.
    if (offset === 0) {
      piece = 0;
      // Every other batch: its whole length shows first, as NUL bytes.
      longer = !longer;
      if (longer) await nodeRawFs.ftruncate(fd, position + length);
    }
    const size = [10, 34, Math.ceil(length / 2), length][Math.min(piece, 3)];
    const written = await nodeRawFs.write(fd, buffer, offset, Math.min(size, length), position);
    piece += 1;
    // In the journal, never in a snapshot being written beside it.
    if (dying && !compacting && piece === 3) process.kill(process.pid, 'SIGKILL');
    await new Promise((resolve) => setImmediate(resolve));
    return written;
  },
});
const root = await prepareJournalDir(dir, { fileOps: createFileOps() });
const locks = await openJournalLocks(root, { probe: async () => 'blocked' });
const store = createFileStateStore({
  durableWaitTimeoutMs: 30_000,
  dir: root, fileOps: createFileOps(raw), locks, policyHash: 'sha384:' + 'b'.repeat(96),
  setting: { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'k1' },
  identity: { generation: null, fingerprint: 'sha384:' + 'f'.repeat(96), manifest: null, mode: 'enforce' },
});
await store.open();
// The sink is told to have everything, so no kept file holds the next compaction back.
await store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1e9 } } });
createInterface({ input: process.stdin }).on('line', () => { dying = true; });
process.stdout.write(JSON.stringify({ ready: true, writer: store.writerNumber, pid: process.pid }) + '\n');
for (let n = 1; ; n += 1) {
  const put = Object.fromEntries(Array.from({ length: 1 + (n % 20) }, (_, i) => ['w/' + ((n * 7 + i) % 60), String(n).padEnd(4096, 'x')]));
  const written = await store.commit({ put });
  if (!written.ok) throw new Error(JSON.stringify(written));
  if (n % 10 === 0) {
    compacting = true;
    const out = await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
    compacting = false;
    if (!out.done) throw new Error(JSON.stringify(out));
  }
}
`;

describe('22-14: no false alarm beside a real writer', () => {
  it("batches seen half-written, a compaction's new file under the read, and the torn tail of a killed writer stop no unlocked read", async () => {
    const dir = root();
    const script = join(dir, 'writer.mjs');
    writeFileSync(script, WRITER);
    const journalDir = join(dir, 'journal');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, pathToFileURL(DIST).href, journalDir], { stdio: ['pipe', 'pipe', 'pipe'] });
    const writer = await CopyProcess.attach(child);
    procs.push(writer);
    let exited = false;
    void writer.exited.then(() => (exited = true));

    const path = join(journalDir, 'journal');
    const fileOps = createFileOps();
    const seen = { batches: 0, replaced: 0, partial: 0 };
    let size = 0;
    const options: CatchUpOptions = {
      path,
      fileOps,
      chainOptions: JOURNAL_CHAIN_OPTIONS,
      stat: (p) => {
        const s = nodeJournalStat(p);
        size = s.size;
        return s;
      },
      onBatch: () => void (seen.batches += 1),
      onReplaced: () => void (seen.replaced += 1),
    };
    const fd = await fileOps.open(path, 'r+');
    const { dev, ino } = await fileOps.stat(path);
    const cursor: JournalCursor = { fd, identity: { dev, ino }, offset: 0, chain: JournalChain.empty(JOURNAL_CHAIN_OPTIONS) };
    /** One unlocked read, as a running copy makes it; it throws when it would stop the copy. */
    const read = async (): Promise<void> => {
      await catchUpFresh(cursor, options);
      if (cursor.offset < size) seen.partial += 1;
    };
    // Until each case was met often enough (outcomes, bounded by the test's time limit).
    while (seen.batches < 300 || seen.replaced < 8 || seen.partial < 50) {
      if (exited) throw new Error(`the writer stopped: ${writer.stderr}`);
      await read();
    }
    // Killed with half a batch in the file: reads go on, up to the last whole batch.
    child.stdin.write('die\n');
    while (!exited) await read();
    expect(await writer.exited).toMatchObject({ signal: 'SIGKILL' });
    for (let i = 0; i < 5; i += 1) await read();
    const report = await inspectJournal(path, fileOps, { chainOptions: JOURNAL_CHAIN_OPTIONS });
    expect(report.damage).toBeNull();
    expect(report.tornTail).toEqual({ offset: cursor.offset, bytes: size - cursor.offset });
    expect(cursor.chain.headSeq).toBe(report.headSeq);
    await fileOps.close(cursor.fd);
  });
});
