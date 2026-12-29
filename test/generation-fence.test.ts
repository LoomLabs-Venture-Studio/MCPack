/**
 * The generation fence through the gate (21A-04; draft 1.7 parts 2 and 3, A-9
 * with R2, R3 and R5; B-21A-20 and B-21A-37): an approver's decision, a
 * dead-letter action and a token-taking plan refusal queued by a copy that
 * then learns of a newer generation are refused (`superseded`), in either
 * form of the newer generation's writer record, and what a refusal only
 * records is still written. The store-level cases are in `catch-up.test.ts`.
 *
 * Two copies, in process, over one journal: the gate's copy (generation 1)
 * has its write lock held back so its batch waits; a bare store of
 * generation 2 then writes, and the lock is let go.
 */
import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestKeyOf, holdKeyOf } from '../src/holds/hold-store.js';
import { WRITERS_KEY } from '../src/journal/compaction.js';
import { createFileStateStore } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import type { LockName, LockProvider } from '../src/journal/locks.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { HashSetting } from '../src/state/store.js';
import { textOf } from './support/counting-upstream.js';
import { ALICE, BOB, journalEvidence, journalHome, json, key, lockTable, ring, startGate } from './support/journal-gate.js';
import type { GateKeys, JournalGate, JournalHome } from './support/journal-gate.js';

const homes: JournalHome[] = [];
const open: { close(): Promise<unknown> }[] = [];

afterEach(async () => {
  for (const one of open.splice(0).reverse()) await one.close().catch(() => undefined);
  for (const home of homes.splice(0)) await rm(home.root, { recursive: true, force: true });
});

type Form = 'writer' | 'mcpack/writers';
const FORMS: readonly Form[] = ['writer', 'mcpack/writers'];
const FINGERPRINT_2 = `sha384:${'2'.repeat(96)}` as const;

/** A lock provider whose write lock can be held back, counting the tries it made meanwhile. */
function pausable(inner: LockProvider) {
  const p = {
    paused: false,
    tries: 0,
    tryExclusive(name: LockName) {
      if (name === 'write' && p.paused) {
        p.tries += 1;
        return false;
      }
      return inner.tryExclusive(name);
    },
    tryShared: (name: LockName) => inner.tryShared(name),
    release: (name: LockName) => inner.release(name),
    held: (name: LockName) => inner.held(name),
    close: () => inner.close(),
  };
  return p;
}

interface Pair {
  readonly home: JournalHome;
  readonly keys: GateKeys;
  readonly g: JournalGate;
  readonly locks: ReturnType<typeof pausable>;
  /** The newer generation writes in `form`, as a started copy or as a compaction's restated record. */
  newer(form: Form): Promise<void>;
  /** Runs `act` with the gate copy's write lock held back until its flush waits, writes the newer generation, lets the lock go. */
  superseding<T>(form: Form, act: () => Promise<T>): Promise<T>;
}

async function pair(): Promise<Pair> {
  const home = await journalHome('mcpack-gf-');
  homes.push(home);
  const keys: GateKeys = { content: ring(key('ct-1')), principal: ring(key('pr-1')), request: ring(key('req-1')) };
  const table = lockTable();
  const locks = pausable(table.provider());
  const g = await startGate(home, { keys, store: { locks: locks as unknown as LockProvider } });
  open.push({ close: () => g.close() });
  const setting: HashSetting = { alg: 'sha384', contentKeyId: keys.content.active.id, principalKeyId: keys.principal.active.id };
  const clock = createGateClock({ wall: () => home.clock.t });
  const start = async (generation: number | null): Promise<FileStateStore> => {
    const store = createFileStateStore({
      durableWaitTimeoutMs: 30_000,
      dir: home.dir,
      fileOps: createFileOps(),
      locks: table.provider(),
      clock,
      setting,
      identity: { generation, fingerprint: generation === 2 ? FINGERPRINT_2 : `sha384:${'1'.repeat(96)}`, manifest: null, mode: 'enforce' },
      policyHash: `sha384:${'0'.repeat(96)}`,
      idleFlushMs: 1,
    });
    open.push(store);
    await store.open();
    return store;
  };
  const newer = async (form: Form): Promise<void> => {
    if (form === 'writer') {
      await start(2);
      return;
    }
    const restater = await start(null);
    expect(await restater.commit({ put: { [WRITERS_KEY]: { v: 0, maxWriter: 40, generation: 2, fingerprint: FINGERPRINT_2 } } })).toEqual({ ok: true });
  };
  return {
    home,
    keys,
    g,
    locks,
    newer,
    async superseding(form, act) {
      locks.paused = true;
      locks.tries = 0;
      const pending = act();
      // The decision's flush passed its unlocked catch-up and waits for the lock.
      await vi.waitFor(() => expect(locks.tries).toBeGreaterThan(0));
      await newer(form);
      locks.paused = false;
      return pending;
    },
  };
}

/** The evidence records of the journal, by phase, for a decision ID or hold. */
async function phases(p: Pair, match: (record: Record<string, unknown>) => boolean): Promise<string[]> {
  await p.g.store.catchUp();
  const { records } = await journalEvidence(p.home, p.keys);
  return records.filter((r) => match(r.record)).map((r) => `${String(r.record['phase'])}:${String(r.record['outcome'])}`);
}

describe('an approver decision queued before the copy learnt of the newer generation (B-21A-37)', () => {
  it.each(FORMS)("a denial of a call hold is refused: the hold stays pending and its sealed request is kept (%s)", async (form) => {
    const p = await pair();
    const holdId = await p.g.held('issue_refund', { invoice_id: 'inv-7', amount: 20_000, plan_handle: await p.g.planHandle() });
    const request = requestKeyOf(holdKeyOf(p.keys.content, holdId));
    expect(await p.g.store.get(request, { fresh: true })).toBeDefined();
    const before = (await p.g.record(holdId))!;

    // 21A-08b: a fenced decision answers journal_unavailable (it was an exception in 21A-04).
    expect(await p.superseding(form, () => p.g.decide(BOB, holdId, 'deny'))).toEqual({ ok: false, reason: 'journal_unavailable' });

    const after = (await p.g.record(holdId))!;
    expect(after.status).toBe('pending');
    expect(after).toEqual(before);
    expect(await p.g.store.get(request, { fresh: true })).toBeDefined();
    expect(await phases(p, (r) => r['holdId'] === holdId)).toEqual(['held:hold']);
  });

  it.each(FORMS)('a denial of a plan hold is refused: the hold and its pending plan stay as they were (%s)', async (form) => {
    const p = await pair();
    const reply = json(await p.g.gate.callTool(ALICE, 'declare_intent', { goal: 'a big job', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 50 } } }, new AbortController().signal));
    expect(reply.status).toBe('held');
    const holdId = reply.hold_id as string;
    const before = await p.g.store.get(holdKeyOf(p.keys.content, holdId), { fresh: true });
    expect(before).toBeDefined();
    const statementDigest = (before!.value as { statementDigest: `sha384:${string}` }).statementDigest;

    expect(await p.superseding(form, () => p.g.gate.approvals.decide(BOB, holdId, { decision: 'deny', statementDigest }))).toEqual({
      ok: false,
      reason: 'journal_unavailable',
    });

    expect(await p.g.store.get(holdKeyOf(p.keys.content, holdId), { fresh: true })).toEqual(before);
  });

  it('a decision the rules refuse writes only its record, which a superseded copy still writes', async () => {
    const p = await pair();
    const holdId = await p.g.held('issue_refund', { invoice_id: 'inv-7', amount: 20_000, plan_handle: await p.g.planHandle() });
    const stale = `sha384:${'0'.repeat(96)}` as const;
    const answer = await p.superseding('writer', () => p.g.decide(BOB, holdId, 'approve', { statementDigest: stale }));
    expect(answer).toMatchObject({ ok: false, reason: 'stale_statement' });
    expect((await p.g.record(holdId))!.status).toBe('pending');
    expect(await phases(p, (r) => r['holdId'] === holdId)).toEqual(['held:hold', 'approval:deny']);
  });

  it('what a run leaves behind (completed, uncertain) is still written by a superseded copy', async () => {
    const p = await pair();
    const holdId = await p.g.held('issue_refund', { invoice_id: 'inv-7', amount: 20_000, plan_handle: await p.g.planHandle() });
    p.g.hang('issue_refund');
    expect(await p.g.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    // The copy learns of the newer generation while its run is out; the run's outcome is written.
    await p.newer('writer');
    await p.g.store.catchUp();
    expect(p.g.store.supersededBy).toBe(2);
    p.g.release();
    await p.g.settled();
    expect(await vi.waitFor(async () => (await p.g.record(holdId))!.status, { timeout: 5_000 })).toBe('completed');
    expect(await phases(p, (r) => r['holdId'] === holdId)).toContain('completed:allow');
  });
});

describe("a call queued before the copy learnt of the newer generation (21A-08a; draft 2.7's table)", () => {
  /** The rules of the journal's `denied` records. */
  const deniedRules = async (p: Pair): Promise<string[]> => {
    await p.g.store.catchUp();
    const { records } = await journalEvidence(p.home, p.keys);
    return records.filter((r) => r.record['phase'] === 'denied').map((r) => String((r.record['rulesFired'] as string[])[0]));
  };

  it.each(FORMS)("is refused journal.superseded, with its `denied` record; the upstream never sees it, and a later call of the copy is refused too (%s)", async (form) => {
    const p = await pair();
    expect(textOf(await p.g.call(ALICE, 'note', { text: 'before' }))).toBe('done note');
    expect(p.g.calls).toHaveLength(1);
    const answer = await p.superseding(form, () => p.g.call(ALICE, 'note', { text: 'queued' }));
    expect(answer.isError).toBe(true);
    expect(textOf(answer)).toMatch(/^Refused\. \(decision dec_/);
    expect(await deniedRules(p)).toEqual(['journal.superseded']);
    // Only the call before it: the queued batch was never written, so its tool never ran, and no `authorized` record exists for it.
    expect(p.g.calls).toHaveLength(1);
    expect(await phases(p, (r) => r['tool'] === 'note')).toEqual(['authorized:allow', 'completed:allow', 'denied:deny']);
  });

  it('a call with a rolling cap (a reservation, not an empty batch) is refused the same way and charges nothing', async () => {
    const p = await pair();
    const answer = await p.superseding('writer', () => p.g.call(ALICE, 'deploy', { service: 'api' }));
    expect(answer.isError).toBe(true);
    expect(await deniedRules(p)).toEqual(['journal.superseded']);
    expect(p.g.calls).toEqual([]);
    expect(await phases(p, (r) => r['tool'] === 'deploy')).toEqual(['denied:deny']);
  });
});

describe('a plan refusal that takes a creation-rate token (R5)', () => {
  const refused = async (p: Pair, who = ALICE) =>
    p.g.gate.callTool(who, 'declare_intent', { goal: 'nope', tools: ['no_such_tool'] }, new AbortController().signal);
  const admissionOf = async (p: Pair) => {
    await p.g.store.catchUp();
    const found: [string, unknown][] = [];
    for await (const [k, v] of p.g.store.scan('admission/')) { if (k !== 'admission/deployment') found.push([k, v.version]); };
    return found;
  };

  it.each(FORMS)('is refused superseded: neither the token nor the refusal reaches the journal, and the caller still gets the fixed refusal (%s)', async (form) => {
    const p = await pair();
    const before = await admissionOf(p);
    const answer = await p.superseding(form, () => p.g.gate.callTool(ALICE, 'declare_intent', { goal: 'nope', tools: ['no_such_tool'] }, new AbortController().signal));
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.content)).toMatch(/Plan denied\. \(decision dec_/);
    expect(await admissionOf(p)).toEqual(before);
    expect(await phases(p, (r) => r['phase'] === 'plan')).toEqual([]);
  });

  it('a refusal that takes no token (the bucket is empty) is still written', async () => {
    const p = await pair();
    // Burst 20: twenty refusals empty the bucket (no time passes on this clock).
    for (let i = 0; i < 20; i += 1) await refused(p);
    const emptied = await admissionOf(p);
    expect(emptied).toHaveLength(1);
    const written = (await phases(p, (r) => r['phase'] === 'plan')).length;
    expect(written).toBe(20);
    await p.superseding('writer', () => refused(p));
    expect(await admissionOf(p)).toEqual(emptied);
    expect(await phases(p, (r) => r['phase'] === 'plan')).toHaveLength(21);
  });

  it('a copy that is not superseded writes the token and the refusal, as before', async () => {
    const p = await pair();
    await refused(p);
    expect(await admissionOf(p)).toHaveLength(1);
    expect(await phases(p, (r) => r['phase'] === 'plan')).toEqual(['plan:deny']);
  });
});

