/**
 * The expiry sweep during a duty overlap, across real copies (19-FIX-duties
 * I-2; the duty review's T3a).
 *
 * Two processes open one journal. Copy A holds the sweep duty; it is
 * `SIGSTOP`'d, copy B takes the duty over, and A is resumed before it
 * notices: both believe they hold it. A is stopped right after its own
 * write, so only while a lock helper holds the journal's write lock
 * (`stopOutsideWriteLock`, 21A-fix10): stopped before its lock worker has
 * carried out the flush's release, A would keep the lock, and B's takeover
 * would wait on it. An executing hold's run is past its
 * deadline (its copy died), and both sweep:
 * - the new holder first, then the old one, whose view still has the
 *   execution running (T3a's order);
 * - the old holder first, its fence stale, then the new one.
 * Either way the execution is marked uncertain once: one `uncertain`
 * evidence record and one `hold.uncertain` event in the journal. And an
 * expired plan is closed once, by the new holder alone.
 *
 * Each process runs the built package (`dist/`: `npm run build` first): the
 * file store, the hold store and the duties, with shortened duty timings
 * (heartbeat 100 ms, liveness 600 ms). A's retry interval is longer than the
 * test, so it learns of the takeover only from a commit refused on its
 * fence. Each sweep carries its copy's sweep fence, as the gate's does; the
 * test says when each copy sweeps. The processes are driven through
 * `startLockHelper`'s plumbing with this file's own script.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { DIST, startLockHelper, stopOutsideWriteLock } from '../support/copy-runner.js';
import type { CopyProcess } from '../support/copy-runner.js';

const SWEEPER = String.raw`
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const load = (path) => import(new URL(path, cfg.dist).href);
const { prepareJournalDir } = await load('journal/dir.js');
const { openJournalLocks } = await load('journal/locks.js');
const { createFileOps } = await load('journal/fileops.js');
const { createFileStateStore } = await load('journal/file-store.js');
const { createDuties } = await load('journal/duties.js');
const { createHoldStore, holdKeyOf } = await load('holds/hold-store.js');
const { validateRing } = await load('keys/provider.js');
const { sweepPlans } = await load('plans/over-time.js');

const fileOps = createFileOps();
const dir = await prepareJournalDir(cfg.journalDir, { fileOps });
const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
const POLICY = 'sha384:' + 'b'.repeat(96);
const store = createFileStateStore({
  dir, fileOps, locks, policyHash: POLICY, durableWaitTimeoutMs: 10000,
  setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
  identity: { generation: 1, fingerprint: 'sha384:' + '1'.repeat(96), manifest: 'sha384:' + 'e'.repeat(96), mode: 'enforce' },
});
await store.open();
const ring = (id, purpose) => validateRing({ active: { id, key: Buffer.from(cfg.keys[id], 'base64url') }, retired: [] }, purpose, 'test');
const content = ring('c1', 'content');
const holds = createHoldStore({ store, contentKey: () => content, principalKey: () => ring('p1', 'principal'), requestKey: () => ring('r1', 'request'), now: () => Date.now() });
const duties = createDuties({
  journalDir: dir, locks, store, writer: () => store.writerNumber, gateNow: () => Date.now(), log: () => undefined,
  heartbeatMs: 100, livenessMs: 600, retryMs: cfg.retryMs,
});
// The gate's sweep duty: the gate sweeps on its timer; here the test says when.
const duty = duties.register('sweep', { start: () => undefined, stop: () => undefined });
await duties.start();

const ops = {
  duty: async () => ({ held: duty.held, epoch: duty.epoch, lockHeld: duty.lockHeld }),
  // An executing hold whose run is past its deadline: the copy that ran it died.
  seed: async ({ name }) => {
    const holdId = 'hold_' + name;
    const key = holdKeyOf(content, holdId);
    const contentHash = 'hmac-sha384:c1:' + 'a'.repeat(96);
    const now = Date.now();
    const record = {
      v: 1, kind: 'call', status: 'executing', tool: 'refund', approverRole: 'finance', alsoApprovedBy: [], tenant: 'local',
      principalKey: 'hmac-sha384:p1:' + 'c'.repeat(96), userKey: 'hmac-sha384:p1:' + 'd'.repeat(96), callerKeys: [], callerRole: 'agent',
      contentHash, statementDigest: 'sha384:' + 'e'.repeat(96), dedupeKey: 'hold-dedupe/' + name, planId: null, planExpiresAt: null,
      policyHash: POLICY, holdRules: ['refund.large'], facts: null, createdAt: now - 120000, expiresAt: now + 3600000,
      sealedId: await holds.sealRequest('id:' + key, contentHash, Buffer.from(holdId, 'utf8')),
      sealKeyId: 'r1', sealKeyCheck: ring('r1', 'request').active.checkValue, resultSeals: 1,
      executions: [{ id: 'exe_' + name, attempt: 1, startedAt: now - 60000, reservedAt: now - 60000, deadline: now - 10000, outcome: 'running', opKey: 'op/' + name }],
    };
    const done = await store.commit({ expect: { [key]: 0 }, put: { [key]: record } });
    if (!done.ok) throw new Error('seed: ' + done.conflict);
    return holdId;
  },
  // One sweep with this copy's fence, as the gate's timer runs it in the duty's holder.
  sweep: () => holds.sweep({ fence: () => duty.fence() }),
  seedPlan: () => store.commit({ expect: { 'plan/ended': 0 }, put: { 'plan/ended': { v: 2, id: 'plan_ended', status: 'approved', expiresAt: Date.now() - 1 } } }),
  sweepPlans: async () => {
    await sweepPlans(store, { now: Date.now(), fence: () => duty.fence() });
    return (await store.get('plan/ended', { fresh: true })).value.status;
  },
};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, op, ...args } = JSON.parse(line);
  try {
    send({ id, ok: true, value: (await ops[op](args)) ?? null });
  } catch (error) {
    send({ id, ok: false, error: String(error?.message ?? error) });
  }
});
send({ ready: true, writer: store.writerNumber, pid: process.pid });
`;

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) {
    proc.signal('SIGCONT');
    await proc.kill().catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Duty {
  readonly held: boolean;
  readonly epoch: number;
  readonly lockHeld: boolean;
}

interface Report {
  readonly uncertain: number;
  readonly errors: number;
}

/** A journal directory, its keys, and a way to start a sweeper on it. */
function deployment(): { readonly root: string; readonly journalDir: string; start(retryMs: number): Promise<CopyProcess> } {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-sw-'));
  roots.push(root);
  const script = join(root, 'sweeper.mjs');
  writeFileSync(script, SWEEPER);
  const journalDir = join(root, 'journal');
  const keys = Object.fromEntries(['c1', 'p1', 'r1'].map((id) => [id, randomBytes(32).toString('base64url')]));
  let n = 0;
  return {
    root,
    journalDir,
    async start(retryMs) {
      n += 1;
      const config = join(root, `sweeper-${n}.json`);
      writeFileSync(config, JSON.stringify({ dist: pathToFileURL(DIST).href, journalDir, keys, retryMs }));
      const proc = await startLockHelper(root, () => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, config], { stdio: ['pipe', 'pipe', 'pipe'] }));
      procs.push(proc);
      return proc;
    },
  };
}

/** Copies A (the sweep duty's holder, which won't notice losing it) and B, overlapping: both hold the duty. */
async function overlap(): Promise<{ readonly journalDir: string; readonly a: CopyProcess; readonly b: CopyProcess }> {
  const d = deployment();
  const a = await d.start(600_000);
  expect(await a.request<Duty>('duty')).toMatchObject({ held: true, epoch: 1, lockHeld: true });
  const b = await d.start(150);
  expect((await b.request<Duty>('duty')).held).toBe(false);
  await a.request('seed', { name: 'died' });
  // A pauses; B takes the duty over (no lock: A still holds it), and A resumes holding it too. Not while A's lock
  // worker still holds the write lock its seed's flush asked it to release (21A-fix10).
  await stopOutsideWriteLock(a, d);
  await vi.waitFor(async () => expect(await b.request<Duty>('duty')).toMatchObject({ held: true, epoch: 2, lockHeld: false }), { timeout: 15_000, interval: 100 });
  a.signal('SIGCONT');
  expect(await a.request<Duty>('duty')).toMatchObject({ held: true, epoch: 1 });
  return { journalDir: d.journalDir, a, b };
}

/** How often the journal writes the plan, its first time included. */
async function planWrites(journalDir: string): Promise<number> {
  let writes = 0;
  await inspectJournal(join(journalDir, 'journal'), createFileOps(), {
    onBatch: ({ records }) => void (writes += records.filter((r) => r.kind === 'state' && r.key === 'plan/ended').length),
  });
  return writes;
}

/** The journal's `uncertain` evidence records and `hold.uncertain` events. */
async function uncertainRecords(journalDir: string): Promise<{ readonly evidence: number; readonly events: string[] }> {
  let evidence = 0;
  const events: string[] = [];
  await inspectJournal(join(journalDir, 'journal'), createFileOps(), {
    onBatch: ({ records }) => {
      for (const r of records) {
        if (r.kind === 'evidence' && r.record.phase === 'uncertain') evidence += 1;
        if (r.kind !== 'event') continue;
        const event = r.event as { readonly seq: number; readonly type?: string; readonly eventId?: string };
        if (event.type === 'hold.uncertain') events.push(String(event.eventId));
      }
    },
  });
  return { evidence, events };
}

describe('the expiry sweep during a duty overlap (I-2)', () => {
  it('T3a: the new holder marks the dead copy\'s execution uncertain; the old holder, its view still running, marks nothing', async () => {
    const { journalDir, a, b } = await overlap();
    expect(await b.request<Report>('sweep')).toMatchObject({ uncertain: 1, errors: 0 });
    expect(await a.request<Report>('sweep')).toMatchObject({ uncertain: 0, errors: 0 });
    const found = await uncertainRecords(journalDir);
    expect(found.evidence).toBe(1);
    expect(found.events).toHaveLength(1);
  });

  it('the old holder sweeps first: its stale fence refuses the commit; the new holder marks it once', async () => {
    const { journalDir, a, b } = await overlap();
    expect(await a.request<Report>('sweep')).toMatchObject({ uncertain: 0, errors: 0 });
    expect(await b.request<Report>('sweep')).toMatchObject({ uncertain: 1, errors: 0 });
    expect(await a.request<Report>('sweep')).toMatchObject({ uncertain: 0, errors: 0 });
    const found = await uncertainRecords(journalDir);
    expect(found.evidence).toBe(1);
    expect(found.events).toHaveLength(1);
  });

  it('an expired plan: the old holder\'s stale fence refuses to close it; the new holder closes it, once', async () => {
    const { journalDir, a, b } = await overlap();
    expect(await b.request('seedPlan')).toEqual({ ok: true });
    expect(await a.request('sweepPlans')).toBe('approved');
    expect(await b.request('sweepPlans')).toBe('closed');
    expect(await a.request('sweepPlans')).toBe('closed');
    expect(await b.request('sweepPlans')).toBe('closed');
    expect(await planWrites(journalDir)).toBe(2);
  });
});
