/**
 * 21A-18: a snapshot a Phase 20 build wrote. Startup rebuilds it, with the
 * carried admission record kept: the new rule drops nothing from a pre-21A
 * snapshot. The build is Phase 20's `main` (a58cc87, `test/support/prior-build.ts`),
 * so this lives in the multi-copy suite, the only one whose CI job fetches full
 * history; missing locally the test skips, under `CI` it fails.
 */
import { existsSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readStartupAnchor, appendVerdict } from '../../src/evidence/checkpoint.js';
import type { Checkpoint, CheckpointStore } from '../../src/evidence/sink.js';
import { createCompactionDuty, COMPACTION_INTERVAL_MS, COMPACTION_KEY, KEPT_FILE } from '../../src/journal/compaction.js';
import type { DutyHandle } from '../../src/journal/duties.js';
import { createFileStateStore, JOURNAL_FILE } from '../../src/journal/file-store.js';
import type { FileStateStore } from '../../src/journal/file-store.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { runStartupSwitch } from '../../src/journal/switch.js';
import { createGateClock } from '../../src/state/memory-store.js';
import type { HashSetting } from '../../src/state/store.js';
import { journalHome, memoryLocks, T0 } from '../support/journal-gate.js';
import type { JournalHome } from '../support/journal-gate.js';
import { priorBuildDist } from '../support/prior-build.js';

let dist: string | null = null;
// The first run builds a58cc87 (a tsc run), reused afterwards.
beforeAll(() => {
  dist = priorBuildDist();
}, 240_000);

const homes: JournalHome[] = [];
afterAll(async () => {
  for (const home of homes) await rm(home.root, { recursive: true, force: true });
});

async function home(): Promise<JournalHome> {
  const h = await journalHome('mcpack-cp15-');
  homes.push(h);
  return h;
}

const SETTING: HashSetting = Object.freeze({ alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' });
const POLICY = `sha384:${'4b'.repeat(48)}` as const;
const tag = (id = 'k1', fill = '7e') => `hmac-sha384:${id}:${fill.repeat(48)}`;
const DEPLOYMENT = 'cp15';


/** A store over `h`, with its own in-process locks and the home's clock. */
function storeOf(h: JournalHome, extra: Partial<Parameters<typeof createFileStateStore>[0]> = {}): FileStateStore {
  return createFileStateStore({
    durableWaitTimeoutMs: 30_000,
    dir: h.dir,
    fileOps: createFileOps(),
    locks: memoryLocks(),
    clock: createGateClock({ wall: () => h.clock.t }),
    setting: SETTING,
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: POLICY,
    idleFlushMs: 1,
    log: (line) => h.logs.push(line),
    ...extra,
  });
}


/** A reference checkpoint store (compare-and-append, as 19-13's): `down` makes it unreachable. */
function checkpointStore(): CheckpointStore & { held: Checkpoint[]; down: boolean } {
  const s = {
    location: 'remote' as const,
    destination: 'test:compaction',
    held: [] as Checkpoint[],
    down: false,
    async latest() {
      if (s.down) throw new Error('down');
      return s.held[s.held.length - 1] ?? null;
    },
    async append(cp: Checkpoint) {
      if (s.down) throw new Error('down');
      const verdict = appendVerdict(s.held[s.held.length - 1] ?? null, cp);
      if (verdict === 'append') s.held.push(cp);
      return verdict === 'conflict' ? ({ ok: false, conflict: true } as never) : ({ ok: true } as never);
    },
  };
  return s;
}


/** The sink acknowledged every evidence record (19-09's position), as the drain would record it. */
async function sinkAcked(store: FileStateStore): Promise<void> {
  // A durable commit first: whatever is queued before it (a settlement's durable: false records) reaches the disk.
  expect(await store.commit({ put: { 'test/flushed': Date.now() } })).toEqual({ ok: true });
  const records = await store.readAfter(0, { limit: 1_000_000 });
  let evidenceSeq = 0;
  let seq = 0;
  for (const r of records) {
    if (r.kind === 'evidence') {
      evidenceSeq = r.record.evidenceSeq;
      seq = r.record.seq;
    }
  }
  const current = await store.get('mcpack/sink');
  expect(await store.commit({ expect: { 'mcpack/sink': current?.version ?? 0 }, put: { 'mcpack/sink': { v: 0, evidenceSeq, seq } } })).toEqual({ ok: true });
}


const handle = (): DutyHandle => ({ fence: () => ({}) }) as unknown as DutyHandle;

const keptPath = (h: JournalHome) => join(h.dir, KEPT_FILE);

/** A day passed, so the daily trigger is due. */
const dayLater = (h: JournalHome) => {
  h.clock.t += COMPACTION_INTERVAL_MS;
};


describe('21A-18: a snapshot a Phase 20 build wrote', () => {
  it('startup rebuilds it, with the carried admission record kept: the new rule drops nothing from a pre-21A snapshot', async (ctx) => {
    if (dist === null) return ctx.skip();
    const prior = {
      store: (await import(`${dist}journal/file-store.js`)) as { createFileStateStore: typeof createFileStateStore },
      ops: (await import(`${dist}journal/fileops.js`)) as { createFileOps: typeof createFileOps },
      clock: (await import(`${dist}state/memory-store.js`)) as { createGateClock: typeof createGateClock },
      sw: (await import(`${dist}journal/switch.js`)) as { runStartupSwitch: typeof runStartupSwitch },
      compaction: (await import(`${dist}journal/compaction.js`)) as { createCompactionDuty: typeof createCompactionDuty },
    };
    const h = await home();
    const cps = checkpointStore();
    const open = (setting: HashSetting, anchor?: Awaited<ReturnType<typeof readStartupAnchor>>) =>
      prior.store.createFileStateStore({
        durableWaitTimeoutMs: 30_000,
        dir: h.dir,
        fileOps: prior.ops.createFileOps(),
        locks: memoryLocks(),
        clock: prior.clock.createGateClock({ wall: () => h.clock.t }),
        setting,
        identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
        policyHash: POLICY,
        idleFlushMs: 1,
        log: (line) => h.logs.push(line),
        ...(anchor === undefined ? {} : { startupCheck: anchor }),
      });
    const anchor = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const first = open(SETTING, anchor);
    await first.open();
    await anchor.extend({ commit: (put) => first.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
    const named = `admission/user/${tag('k1', 'c3')}`;
    expect(await first.commit({ put: { [named]: { open: [], holds: [T0 + 3_600_000], rate: { tokens: 1, at: T0 }, aboveCap: [], unused: [] }, 'admission/deployment': { buckets: {} } } })).toEqual({ ok: true });
    await first.close();
    const next: HashSetting = { ...SETTING, contentKeyId: 'k2' };
    const sw = open(next);
    await sw.open({ switching: true });
    expect(await prior.sw.runStartupSwitch(sw, { now: () => T0 })).toMatchObject({ carried: 1 });
    await sw.writeWriterRecord();
    await sinkAcked(sw as never);
    dayLater(h);
    const duty = prior.compaction.createCompactionDuty({
      store: sw,
      checkpoints: cps,
      deployment: DEPLOYMENT,
      subscribers: () => [],
      gateNow: () => sw.clock.now(),
      policyHash: POLICY,
      timers: false,
      log: (line: string) => h.logs.push(line),
    } as never);
    duty.start(handle());
    await duty.tick();
    await sw.close();
    expect(existsSync(keptPath(h))).toBe(true);
    // This build reads it: checkBeforeJournal rebuilds the snapshot under today's rule and finds the same records.
    const anchor2 = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const again = storeOf(h, { setting: next, startupCheck: anchor2 });
    await again.open();
    expect((await again.get(named))?.value).toMatchObject({ holds: [T0 + 3_600_000] });
    // Its kept file waits for the sink here too. Settled, then left behind by a crash before the deletion, it is known
    // for the file that snapshot replaced, and the next start deletes it without a word.
    expect(existsSync(keptPath(h))).toBe(true);
    const kept = readFileSync(keptPath(h));
    const record = (await again.get<object>(COMPACTION_KEY))!;
    expect(await again.commit({ put: { [COMPACTION_KEY]: { ...record.value, kept: null } } })).toEqual({ ok: true });
    await again.close();
    expect(readFileSync(keptPath(h)).equals(kept)).toBe(true);
    const last = storeOf(h, { setting: next });
    await last.open();
    await last.close();
    expect(existsSync(keptPath(h))).toBe(false);
    expect(h.logs).toEqual([]);
  });
});
