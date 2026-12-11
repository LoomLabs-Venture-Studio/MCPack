/**
 * The journal soak (plan 19-15; ADR-001 §7 T-S1; FL-2; R-14). Outside vitest.
 *
 *   npx tsx test/harness/journal-soak.ts --quick         100,000 calls (CI: journal-multi)
 *   npx tsx test/harness/journal-soak.ts --full          10,000,000 calls (CI: the weekly soak job)
 *   npx tsx test/harness/journal-soak.ts --calls 250000  any count
 *   npx tsx test/harness/journal-soak.ts --reopen-2gib   T-S1's first half: a journal over 2 GiB reopens
 *
 * **The soak.** One file store, its compaction duty ticked as the duty would
 * be, and 1,000 people calling through 64 concurrent lanes. Each call is a
 * reservation-shaped batch: the person's rolling-cap window (compare-and-set),
 * an operation record (deleted 1,000 calls later, as the sweep deletes an
 * operation with its kept, sealed result) and one evidence record. A drain
 * stand-in acknowledges the evidence every 1,000 calls, and the gate's time
 * moves 36 s per 1,000 calls. A file grows about 1 MiB per 1,000 calls, so
 * it reaches the size rule's 100 MiB after about 100,000 calls, an hour of gate
 * time, when the hourly sealed-data trigger also comes due. The journal's
 * size is read before and after every look of the duty, so its largest is the
 * one just before a compaction. The bound is printed before the run and
 * checked after: the journal file never passes the size rule's own bound at
 * the soak's live state
 * (item 5: the larger of its 100 MiB threshold and twice a snapshot of at most
 * 2 MiB) plus 32 MiB of slack (the snapshot, and the batches the lanes write
 * while a look of the duty and its compaction run); the largest snapshot stays
 * within those 2 MiB; and the process's resident memory grows by at most
 * 256 MiB after the first 10,000 calls. Exit 1 past any of them.
 *
 * **The reopen.** A journal written past 2 GiB (batches of 16 KiB state
 * records, about 4 MiB each) is opened by a fresh store: recovery streams it
 * batch by batch (ADR-001 §4.5), so it opens, and the state it restores is
 * read back. Prints the time and the peak resident memory.
 *
 * Deterministic in outcome (the gate's time is injected); its duration depends
 * on the disk. Removes its directory when done.
 */
import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareRecord } from '../../src/journal/chain.js';
import { createCompactionDuty, JOURNAL_CHAIN_OPTIONS, SIZE_TRIGGER } from '../../src/journal/compaction.js';
import { prepareJournalDir } from '../../src/journal/dir.js';
import type { DutyHandle } from '../../src/journal/duties.js';
import { createFileStateStore, JOURNAL_FILE } from '../../src/journal/file-store.js';
import type { FileStateStore } from '../../src/journal/file-store.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { encodeBatch, encodeRecord } from '../../src/journal/format.js';
import type { LockName, LockProvider } from '../../src/journal/locks.js';
import { recover } from '../../src/journal/recover.js';
import { createGateClock } from '../../src/state/memory-store.js';
import { buildClockEvidence, evidenceKey } from '../../src/state/records.js';
import type { HashSetting } from '../../src/state/store.js';

const MiB = 1024 * 1024;
const SETTING: HashSetting = { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' };
const POLICY = `sha384:${'4b'.repeat(48)}` as const;
const PEOPLE = 1_000;
const LANES = 64;
/**
 * The soak's live state, at most: PEOPLE rolling-cap windows and about 1,000 + LANES operation records, each under
 * 512 bytes in the journal (about 1 MiB together), with room to spare. Checked after the run.
 */
const LIVE_STATE_BOUND = 2 * MiB;
/** The snapshot, and the batches the lanes write while a look of the duty and its compaction run (they don't wait). */
const SLACK = 32 * MiB;
/** The size rule's own bound at that live state (item 5): the larger of its threshold and twice the snapshot, plus the slack. */
const JOURNAL_BOUND = Math.max(SIZE_TRIGGER.atBytes, SIZE_TRIGGER.snapshotFactor * LIVE_STATE_BOUND) + SLACK;
const RSS_GROWTH_BOUND = 256 * MiB;

function locks(): LockProvider {
  const held = new Map<LockName, 'shared' | 'exclusive'>();
  return {
    tryExclusive: (name: LockName) => (held.has(name) ? false : (held.set(name, 'exclusive'), true)),
    tryShared: (name: LockName) => (held.get(name) === 'exclusive' ? false : (held.set(name, 'shared'), true)),
    release: (name: LockName) => void held.delete(name),
    held: (name: LockName) => held.get(name) ?? null,
    close: () => held.clear(),
  } as unknown as LockProvider;
}

function storeOver(dir: string, clock: { t: number }): FileStateStore {
  return createFileStateStore({
    dir,
    fileOps: createFileOps(),
    locks: locks(),
    clock: createGateClock({ wall: () => clock.t }),
    setting: SETTING,
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: POLICY,
    idleFlushMs: 1,
    durableWaitTimeoutMs: 60_000,
    log: () => undefined,
  });
}

const mib = (bytes: number): string => `${(bytes / MiB).toFixed(1)} MiB`;

async function soak(calls: number): Promise<boolean> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-soak-'));
  try {
    const dir = await prepareJournalDir(join(root, 'journal'), { fileOps: createFileOps() });
    const clock = { t: Date.UTC(2026, 11, 9, 12) };
    const store = storeOver(dir, clock);
    await store.open();
    const duty = createCompactionDuty({ store, deployment: 'soak', subscribers: () => [], gateNow: () => store.clock.now(), policyHash: POLICY, timers: false });
    duty.start({ fence: () => ({}) } as unknown as DutyHandle);
    console.log(`journal soak: ${calls.toLocaleString('en')} calls, ${PEOPLE} people, ${LANES} lanes`);
    console.log(
      `bound, stated before the run: journal file at most ${mib(JOURNAL_BOUND)} (the size rule at a live state of at most ` +
        `${mib(LIVE_STATE_BOUND)}: the larger of ${mib(SIZE_TRIGGER.atBytes)} and ${SIZE_TRIGGER.snapshotFactor} times the snapshot, plus ` +
        `${mib(SLACK)}); resident memory at most ${mib(RSS_GROWTH_BOUND)} above its level after 10,000 calls`,
    );

    const versions = new Map<string, number>();
    let next = 0;
    let done = 0;
    let maxJournal = 0;
    let maxSnapshot = 0;
    let baseline: number | null = null;
    let maxRss = 0;
    let readSeq = 0;
    const started = performance.now();
    const call = async (i: number): Promise<void> => {
      const person = i % PEOPLE;
      const window = `rolling/hmac-sha384:c1:${person.toString(16).padStart(96, '0')}`;
      const bucket = Math.floor(clock.t / 60_000) * 60_000;
      const evidence = buildClockEvidence({ clock: { event: 'raised', wall: clock.t, highWater: clock.t + 6_000, stepMs: 6_000 }, policyHash: POLICY });
      const put: Record<string, unknown> = {
        [window]: { v: 1, buckets: [[bucket, 1 + (i % 5), i % 997]], windowSeconds: 3_600 },
        [`op/${i}`]: { v: 1, status: 'completed', result: { ct: randomBytes(96).toString('base64url') } },
        [evidenceKey(evidence)]: evidence,
      };
      if (i >= 1_000) put[`op/${i - 1_000}`] = null;
      for (;;) {
        const result = await store.commit({ expect: { [window]: versions.get(window) ?? 0 }, put });
        if (result.ok) break;
        if (!result.conflict.startsWith('version:')) throw new Error(`commit refused: ${result.conflict}`);
        versions.set(window, (await store.get(window))?.version ?? 0);
      }
      versions.set(window, (await store.get(window))!.version);
    };
    const lane = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= calls) return;
        await call(i);
        done += 1;
        if (done % 1_000 === 0) await everyThousand(done);
      }
    };
    let housekeeping: Promise<void> = Promise.resolve();
    const everyThousand = (at: number): Promise<void> => {
      housekeeping = housekeeping.then(async () => {
        clock.t += 36_000;
        // The drain stand-in: the sink acknowledges everything written so far.
        let last: { evidenceSeq: number; seq: number } | null = null;
        for (;;) {
          const page = await store.readAfter(readSeq, { limit: 4_096 });
          if (page.length === 0) break;
          for (const r of page) {
            readSeq = r.kind === 'evidence' ? r.record.seq : r.seq;
            if (r.kind === 'evidence') last = { evidenceSeq: r.record.evidenceSeq, seq: r.record.seq };
          }
        }
        if (last !== null) {
          const current = await store.get('mcpack/sink');
          await store.commit({ expect: { 'mcpack/sink': current?.version ?? 0 }, put: { 'mcpack/sink': { v: 0, ...last } } });
        }
        // The largest the file gets is just before a look of the duty compacts it, so it is read before the look too.
        maxJournal = Math.max(maxJournal, statSync(join(dir, JOURNAL_FILE)).size);
        await duty.tick();
        maxJournal = Math.max(maxJournal, statSync(join(dir, JOURNAL_FILE)).size);
        maxSnapshot = Math.max(maxSnapshot, store.compactionStatus().snapshotBytes);
        const rss = process.memoryUsage().rss;
        if (at >= 10_000) {
          baseline ??= rss;
          maxRss = Math.max(maxRss, rss);
        }
        if (at % 100_000 === 0) {
          console.log(`  ${at.toLocaleString('en')} calls: journal ${mib(statSync(join(dir, JOURNAL_FILE)).size)}, compactions ${store.journalMetrics().compactions}, rss ${mib(rss)}`);
        }
      });
      return housekeeping;
    };
    await Promise.all(Array.from({ length: LANES }, lane));
    await housekeeping;
    const metrics = store.journalMetrics();
    const seconds = (performance.now() - started) / 1000;
    await store.close();
    const growth = baseline === null ? 0 : maxRss - baseline;
    console.log(
      `done: ${calls.toLocaleString('en')} calls in ${seconds.toFixed(1)} s; ${metrics.compactions} compactions; ` +
        `largest journal ${mib(maxJournal)} (bound ${mib(JOURNAL_BOUND)}); largest snapshot ${mib(maxSnapshot)} (bound ${mib(LIVE_STATE_BOUND)}); ` +
        `resident memory growth ${mib(growth)} (bound ${mib(RSS_GROWTH_BOUND)})`,
    );
    const ok = maxJournal <= JOURNAL_BOUND && maxSnapshot <= LIVE_STATE_BOUND && growth <= RSS_GROWTH_BOUND && metrics.compactions > 0;
    console.log(`T-S1 (soak, ${calls.toLocaleString('en')} calls): ${ok ? 'PASS' : 'FAIL'}`);
    return ok;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function reopen2GiB(): Promise<boolean> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-soak-2g-'));
  try {
    const dir = await prepareJournalDir(join(root, 'journal'), { fileOps: createFileOps() });
    const clock = { t: Date.UTC(2026, 11, 9, 12) };
    const first = storeOver(dir, clock);
    await first.open();
    await first.close();
    const fileOps = createFileOps();
    const path = join(dir, JOURNAL_FILE);
    let { chain, bytes } = await recover(path, fileOps, { chainOptions: JOURNAL_CHAIN_OPTIONS });
    const fd = await fileOps.open(path, 'r+');
    const target = 2 * 1024 * MiB + 64 * MiB;
    const blob = 'x'.repeat(15_800);
    let n = 0;
    console.log(`writing a journal past ${mib(target)} ...`);
    const writeStart = performance.now();
    while (bytes < target) {
      const prepared = Array.from({ length: 250 }, () => prepareRecord({ kind: 'state', key: `blob/${n++ % 100}`, value: blob }, 'sha384'));
      const sealed = chain.seal(prepared, { time: clock.t, writer: 2 });
      const frames = sealed.records.map((r) => encodeRecord(r));
      const batch = encodeBatch({ writer: 2, firstSeq: chain.headSeq + 1, time: clock.t, frames });
      await fileOps.appendAt(fd, batch, bytes);
      bytes += batch.length;
      chain = sealed.next;
    }
    await fileOps.fsync(fd);
    await fileOps.close(fd);
    const size = statSync(path).size;
    console.log(`written: ${mib(size)} in ${((performance.now() - writeStart) / 1000).toFixed(1)} s, ${chain.headSeq.toLocaleString('en')} records`);
    const rssBefore = process.memoryUsage().rss;
    let peak = rssBefore;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 50);
    const openStart = performance.now();
    const store = storeOver(dir, clock);
    const report = await store.open();
    clearInterval(sampler);
    const value = (await store.get<string>('blob/42'))?.value;
    const seconds = (performance.now() - openStart) / 1000;
    await store.close();
    const ok = size > 2 * 1024 * MiB && value === blob && report.records > 0;
    console.log(
      `reopened: ${mib(size)} in ${seconds.toFixed(1)} s, head seq ${store.headSeq.toLocaleString('en')}; ` +
        `peak resident memory ${mib(peak)} (${mib(peak - rssBefore)} above before the open); state read back: ${value === blob ? 'yes' : 'no'}`,
    );
    console.log(`T-S1 (a journal over 2 GiB reopens): ${ok ? 'PASS' : 'FAIL'}`);
    return ok;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const countAt = args.indexOf('--calls');
const run = args.includes('--reopen-2gib')
  ? reopen2GiB()
  : soak(args.includes('--full') ? 10_000_000 : countAt >= 0 ? Number(args[countAt + 1]) : 100_000);
run.then(
  (ok) => process.exit(ok ? 0 : 1),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
