/**
 * Compaction after a change of key: everything still stored is restated or
 * dropped by a rule the module comment of `compaction.ts` states, whatever
 * key it was written under, and the journal then verifies, restarts and goes
 * on deciding, running, settling and counting.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { holdKeyOf } from '../src/holds/hold-store.js';
import { CARRIED_KEY } from '../src/journal/chain.js';
import { buildSnapshot, carriedIds, JOURNAL_CHAIN_OPTIONS, sealSnapshot } from '../src/journal/compaction.js';
import type { CompactOutcome, SnapshotParams } from '../src/journal/compaction.js';
import { JOURNAL_FILE } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import { MAX_FRAME_BYTES } from '../src/journal/format.js';
import { inspectJournal } from '../src/journal/recover.js';
import { runMcpackCli } from '../src/journal/tool.js';
import type { HashSetting } from '../src/state/store.js';
import { faultFs, sysError } from './support/fault-fs.js';
import { ALICE, BOB, journalHome, json, key as newKey, LEAD, lockTable, OPS, person, ring, RULEBOOK, startGate, T0 } from './support/journal-gate.js';
import type { GateKeys, JournalGate, JournalHome, Json } from './support/journal-gate.js';

const homes: JournalHome[] = [];
afterAll(async () => {
  for (const h of homes) await rm(h.root, { recursive: true, force: true });
});
async function home(): Promise<JournalHome> {
  const h = await journalHome('mcpack-ck-');
  homes.push(h);
  return h;
}

const HOUR = 3_600_000;
const HEX = 'a'.repeat(96);
const D = `sha384:${HEX}` as const;
const keyed = (id: string, fill = 'a'): string => `hmac-sha384:${id}:${fill.repeat(96)}`;
const under = (contentKeyId: string): HashSetting => ({ alg: 'sha384', contentKeyId, principalKeyId: 'p1' });
const KEYS = new Map(['c', 'p', 'r'].flatMap((of) => [1, 2, 3, 4, 5].map((n) => [`${of}${n}`, newKey(`${of}${n}`)] as const)));
const key = (id: string) => KEYS.get(id as `${string}${number}`)!;
const keysOf = (content: readonly string[], principal: readonly string[] = ['p1'], request: readonly string[] = ['r1']): GateKeys => {
  const of = (ids: readonly string[]) => ring(key(ids[0]!), ids.slice(1).map(key));
  return { content: of(content), principal: of(principal), request: of(request) };
};

/** The state and the hold events the journal file holds, read as `journal verify` reads it. */
async function disk(h: JournalHome): Promise<{ state: Map<string, Json>; events: Json[] }> {
  const state = new Map<string, Json>();
  const events: Json[] = [];
  const report = await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps(), {
    chainOptions: JOURNAL_CHAIN_OPTIONS,
    onBatch: (batch) => {
      for (const record of batch.records) {
        if (record.kind === 'event') {
          const { seq: _, ...event } = record.event as unknown as Json;
          events.push(event);
        } else if (record.kind === 'state') {
          if (record.value === null) state.delete(record.key);
          else state.set(record.key, record.value as Json);
        }
      }
    },
  });
  expect(report.damage).toBeNull();
  return { state, events };
}
/** What the gate keeps, without the records each start, duty or compaction writes about itself. */
const kept = (state: ReadonlyMap<string, Json>): [string, Json][] => [...state].filter(([at]) => !at.startsWith('mcpack/')).sort(([a], [b]) => (a < b ? -1 : 1));

async function verifies(h: JournalHome): Promise<void> {
  let out = '';
  const io = { stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (out += text) } };
  expect([await runMcpackCli(['journal', 'verify', h.dir], io), out]).toEqual([0, expect.any(String)]);
}

/** Compacts with every evidence record acknowledged, so no kept file waits. */
async function compact(g: JournalGate): Promise<CompactOutcome> {
  expect(await g.store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000, seq: 1_000_000 } } })).toEqual({ ok: true });
  return g.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
}

/** Declares a plan above the caps: its hold's ID, or undefined once the day's limit is reached. */
const aboveCap = async (g: JournalGate): Promise<string | undefined> => {
  const reply = await g.call(ALICE, 'declare_intent', { goal: 'more', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 50 } } });
  return reply.isError === true ? undefined : (json(reply)['hold_id'] as string);
};

describe('compaction after a content-key change', () => {
  it.each([['kept', ['c2', 'c1']], ['dropped', ['c2']]])('a plan hold approved before it (the old key %s) no longer stops compaction: it goes with its request and grants, as a denied one does, and the journal verifies and restarts', async (_, content) => {
    const h = await home();
    let g = await startGate(h, { keys: keysOf(['c1']) });
    const ids = [(await aboveCap(g))!, (await aboveCap(g))!];
    expect(await g.decide(BOB, ids[0]!)).toEqual({ ok: true, status: 'approved' });
    expect(await g.decide(BOB, ids[1]!, 'deny')).toEqual({ ok: true, status: 'denied' });
    await g.close();
    g = await startGate(h, { keys: keysOf(content) });
    const old = ids.map((id) => holdKeyOf(ring(key('c1')), id).slice('hold/'.length));
    const names = async (): Promise<string[]> => [...(await disk(h)).state.keys()].filter((at) => at.startsWith('plan/') || old.some((d) => at.includes(d)));
    expect((await names()).length).toBeGreaterThanOrEqual(4);
    expect(await compact(g)).toMatchObject({ done: true });
    expect(await names()).toEqual([]);
    await g.close();
    await verifies(h);
    g = await startGate(h, { keys: keysOf(content) });
    expect((await g.call(ALICE, 'issue_refund', { invoice_id: 'inv-1', amount: 5, plan_handle: await g.planHandle() })).isError).not.toBe(true);
    await g.close();
  });

  it('a snapshot of several batches lists what a switch carried in its first batch, so a dead letter and a running cap survive it, and a restart', async () => {
    const h = await home();
    let g = await startGate(h, { keys: keysOf(['c1']) });
    expect((await g.call(ALICE, 'deploy', { service: 'api' })).isError).not.toBe(true);
    const letter = await g.deadLetter();
    await g.close();
    g = await startGate(h, { keys: keysOf(['c2', 'c1']) });
    // Over 4 MiB of state in key order before the carried list, as many held calls' sealed requests are.
    for (let i = 0; i < 6; i += 1) {
      const put = Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`hold-request/${i}-${n}`, { pad: 'x'.repeat(14_000) }]));
      expect(await g.store.commit({ put })).toEqual({ ok: true });
    }
    const before = await disk(h);
    expect(await compact(g)).toMatchObject({ done: true });
    const after = await disk(h);
    expect(after.state.get(CARRIED_KEY)).toEqual(before.state.get(CARRIED_KEY));
    // The one plan is closed, and stays for its dead letter.
    expect(kept(after.state)).toEqual(kept(before.state));
    await g.close();
    await verifies(h);
    g = await startGate(h, { keys: keysOf(['c2', 'c1']) });
    expect(await g.act(OPS, letter, { action: 'settle_done', resultRef: 'ref-1' } as never, ring(key('c1')))).toMatchObject({ ok: true });
    for (let i = 0; i < 4; i += 1) expect((await g.call(ALICE, 'deploy', { service: 'api' })).isError).not.toBe(true);
    expect((await g.call(ALICE, 'deploy', { service: 'api' })).isError).toBe(true);
    await g.close();
  });
});

describe('such a compaction, interrupted or beside a second copy', () => {
  /** A dead letter, an approved plan hold and a running cap under c1, served again under c2. */
  async function changed(options: Partial<Parameters<typeof startGate>[1]> = {}): Promise<{ h: JournalHome; g: JournalGate; letter: string; planHold: string }> {
    const h = await home();
    const first = await startGate(h, { keys: keysOf(['c1']) });
    const id = (await aboveCap(first))!;
    expect(await first.decide(BOB, id)).toMatchObject({ ok: true });
    await first.call(ALICE, 'deploy', { service: 'api' });
    const letter = await first.deadLetter();
    await first.close();
    return { h, g: await startGate(h, { keys: keysOf(['c2', 'c1']), ...options }), letter, planHold: holdKeyOf(ring(key('c1')), id) };
  }

  it.each([['write', false], ['fsync', false], ['link', false], ['rename', false], ['fsync', true]] as const)('stopped at its %s (the snapshot already in place: %s): the next start has the whole old state or the whole new one, and compacts', async (op, replaced) => {
    const fault = faultFs();
    let [armed, renamed] = [false, false];
    fault.before('rename', () => void (renamed = armed));
    fault.before(op, () => {
      if (armed && renamed === (replaced || op === 'rename')) throw sysError('EIO', op);
    });
    const { h, g, letter, planHold } = await changed({ store: { fileOps: createFileOps(fault.raw) } });
    const before = kept((await disk(h)).state);
    expect(await g.store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000, seq: 1_000_000 } } })).toEqual({ ok: true });
    armed = true;
    await expect(g.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).rejects.toThrow('EIO');
    await g.crash().catch(() => undefined);
    const again = await startGate(h, { keys: keysOf(['c2', 'c1']) });
    const found = kept((await disk(h)).state);
    expect(found.some(([at]) => at === planHold)).toBe(!replaced);
    if (!replaced) expect(found).toEqual(before);
    expect(await compact(again)).toMatchObject({ done: true });
    expect((await disk(h)).state.has(planHold)).toBe(false);
    expect(await again.act(OPS, letter, { action: 'settle_done', resultRef: 'ref-1' } as never, ring(key('c1')))).toMatchObject({ ok: true });
    await again.close();
    await verifies(h);
  });

  it('a second copy writing meanwhile loses nothing, follows the new file, and both count and settle on', async () => {
    const table = lockTable();
    const { h, g, letter, planHold } = await changed({ store: { locks: table.provider() } });
    const other = await startGate(h, { keys: keysOf(['c2', 'c1']), store: { locks: table.provider() } });
    const handle = await other.planHandle();
    const [waiting, compacted, deployed] = await Promise.all([
      other.held('issue_refund', { invoice_id: 'inv-5', amount: 15_000, plan_handle: handle }),
      compact(g),
      other.call(ALICE, 'deploy', { service: 'api' }),
    ]);
    expect([compacted.done, deployed.isError === true]).toEqual([true, false]);
    for (const copy of [g, other]) expect(await copy.store.get(planHold, { fresh: true })).toBeUndefined();
    expect(await g.decide(BOB, waiting)).toEqual({ ok: true, status: 'executing' });
    await g.settled();
    expect((await other.record(waiting))!.status).toBe('completed');
    // Two of the day's five deploys are used, one of them under the old key.
    for (const copy of [g, other, g]) expect((await copy.call(ALICE, 'deploy', { service: 'api' })).isError).not.toBe(true);
    for (const copy of [g, other]) expect((await copy.call(ALICE, 'deploy', { service: 'api' })).isError).toBe(true);
    expect(await other.act(OPS, letter, { action: 'settle_done', resultRef: 'ref-1' } as never, ring(key('c1')))).toMatchObject({ ok: true });
    expect(await compact(other)).toMatchObject({ done: true });
    await g.close();
    await other.close();
    await verifies(h);
  });
});

describe('the snapshot, rule by rule', () => {
  const at = T0;
  const params = (setting: HashSetting): SnapshotParams => ({
    head: { seq: 10, hash: D, evidenceSeq: 5, evidenceHash: D }, setting, at, policyHash: D, decisionId: 'cp_x', eventsFloor: 0, kept: null,
  });
  const build = (state: readonly (readonly [string, unknown])[], carried: Record<string, HashSetting>) =>
    buildSnapshot({ state: new Map([...state, [CARRIED_KEY, { v: 0, items: carried }]]), events: [], writers: { v: 0, maxWriter: 1, generation: null, fingerprint: null } }, params(under('c3')));
  const seal = (records: Parameters<typeof sealSnapshot>[0]) => sealSnapshot(records, params(under('c3')).head, under('c3'), at, 1);
  /** What becomes of one record: 'kept', 'dropped', or the refusal. */
  const outcome = (name: string, value: unknown, carriedUnder?: string): string => {
    const snapshot = build([[name, value]], carriedUnder === undefined ? {} : { [name]: under(carriedUnder) });
    try {
      seal(snapshot.records);
    } catch (error: unknown) {
      return (error as Error).message.includes("that the hash setting for its seq doesn't allow") ? 'refused' : String(error);
    }
    return snapshot.records.some((r) => r.kind === 'state' && r.key === name) ? 'kept' : 'dropped';
  };
  const hold = (kind: 'call' | 'plan', status: string, id: string) => ({ kind, status, contentHash: keyed(id), statementDigest: D, planId: null, executions: [] });

  it.each([
    ['call', 'pending', 'refused'], ['call', 'approved', 'refused'], ['call', 'executing', 'refused'], ['call', 'uncertain', 'refused'],
    ...['completed', 'failed', 'not_done', 'refused', 'denied', 'expired', 'closed'].map((status) => ['call', status, 'dropped']),
    ['plan', 'pending', 'refused'], ...['approved', 'denied', 'expired'].map((status) => ['plan', status, 'dropped']),
  ] as ['call' | 'plan', string, string][])('a %s hold, %s: under the active key or carried from one or two keys ago it is kept, under an old key and not carried it is %s', (kind, status, old) => {
    expect(outcome('hold/x', hold(kind, status, 'c3'))).toBe('kept');
    for (const id of ['c1', 'c2']) {
      expect(outcome('hold/x', hold(kind, status, id), id)).toBe('kept');
      expect(outcome('hold/x', hold(kind, status, id))).toBe(old);
    }
    // Listed under another key than its own: not excused.
    expect(outcome('hold/x', hold(kind, status, 'c1'), 'c2')).toBe('refused');
  });

  it.each(['rolling/', 'usage/', 'admission/user/', 'admission/watch/user/'])('%s records: running ones are kept under the active key or carried, and otherwise refused (a window) or dropped (an admission record nothing reads)', (prefix) => {
    const admission = prefix.startsWith('admission/');
    const running = admission ? { open: [at + HOUR], holds: [], aboveCap: [], unused: [] } : { windowSeconds: 3600, buckets: [[at - 1000, 1, 0]] };
    expect(outcome(`${prefix}${keyed('c3')}`, running)).toBe('kept');
    for (const id of ['c1', 'c2']) {
      expect(outcome(`${prefix}${keyed(id)}`, running, id)).toBe('kept');
      expect(outcome(`${prefix}${keyed(id)}`, running)).toBe(admission ? 'dropped' : 'refused');
      if (!admission) expect(outcome(`${prefix}${keyed(id)}`, { windowSeconds: 60, buckets: [[at - HOUR, 1, 0]] }, id)).toBe('dropped');
    }
  });

  it('the carried list keeps its place in key order while it falls in the first batch, and otherwise comes right after the restatement; an empty list never moves', () => {
    const order = (records: ReturnType<typeof seal>['batches'][number]['records']) => records.flatMap((r) => (r.kind === 'state' ? [r.key] : []));
    const sorted = (names: readonly string[]) => [...names].sort();
    const requests = (n: number): [string, unknown][] => Array.from({ length: n }, (_, i) => [`hold-request/${String(i).padStart(4, '0')}`, 'x'.repeat(14_000)]);
    const letter: [string, unknown] = ['hold/x', hold('call', 'uncertain', 'c1')];
    const small = seal(build([letter, ...requests(10)], { 'hold/x': under('c1') }).records).batches;
    expect([small.length, order(small[0]!.records)]).toEqual([1, sorted(order(small[0]!.records))]);
    const large = seal(build([letter, ...requests(600)], { 'hold/x': under('c1') }).records).batches;
    const all = large.flatMap((b) => order(b.records));
    expect(large.length).toBeGreaterThan(2);
    expect([all[0], all.slice(1)]).toEqual([CARRIED_KEY, sorted(all.slice(1))]);
    const empty = seal(build(requests(600), {}).records).batches.flatMap((b) => order(b.records));
    expect(empty).toEqual(sorted(empty));
  });
});

/** A small seeded generator (mulberry32), so a failing walk can be run again. */
const seeded = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};

describe('a compaction after each of several key changes', () => {
  /** The keys the stated rules let a compaction drop, worked out here from the state before it. */
  function droppable(state: ReadonlyMap<string, Json>, active: string, now: number): Set<string> {
    const carried = carriedIds(state.get(CARRIED_KEY));
    const gone = new Set<string>();
    const letters = new Set([...state].filter(([at, v]) => at.startsWith('hold/') && v['status'] === 'uncertain').map(([, v]) => v['planId']));
    for (const [at, v] of state) {
      const old = /hmac-sha384:(\w+):/.exec(at)?.[1] !== active && !carried.has(at);
      if (at.startsWith('plan/') && v['status'] === 'closed' && !letters.has(v['id'])) gone.add(at);
      if (at.startsWith('op/') && typeof v['keepUntil'] === 'number' && v['keepUntil'] <= now) gone.add(at);
      if (at.startsWith('admission/user/') && old) gone.add(at);
      if (/^(rolling|usage)\//.test(at) && !at.includes(`:${active}:`)) {
        const seconds = v['windowSeconds'] as number;
        const width = Math.max(1000, Math.ceil((seconds * 1000) / 64));
        if ((v['buckets'] as [number][]).every(([start]) => start + width <= now - seconds * 1000)) gone.add(at);
      }
      if (at.startsWith('hold/') && old && !['pending', 'executing', 'uncertain'].includes(v['status'] as string)) {
        const d = at.slice('hold/'.length);
        for (const own of state.keys()) if (own.includes(d)) gone.add(own);
        for (const e of (v['executions'] ?? []) as { opKey: string }[]) gone.add(e.opKey);
        if (typeof v['dedupeKey'] === 'string') gone.add(v['dedupeKey']);
      }
    }
    return gone;
  }

  it('content, principal and request keys changed in a seeded order, with items of every kind, state and age: nothing stored is lost or altered but by a stated rule, and what is left still works', async () => {
    const seen = { changes: new Set<string>(), restated: new Set<string>(), dropped: new Set<string>(), decided: 0, used: 0, settled: 0, capped: 0 };
    const kindOf = (at: string, v: Json): string => (at.startsWith('hold/') ? `hold/${String(v['kind'])}/${String(v['status'])}` : /^[a-z-]+/.exec(at)![0]);

    const walk = async (seed: number): Promise<void> => {
      const random = seeded(seed);
      const pick = <T,>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
      const h = await home();
      const ids = { content: ['c1'], principal: ['p1'], request: ['r1'] };
      const made = { waiting: [] as string[], letters: [] as { id: string; under: string }[], plan: { handle: '', under: '' } };
      let deploys: number[] = [];
      let later = 0;
      for (let round = 1; round <= 4; round += 1) {
        const [active] = ids.content as [string];
        const keys = (): GateKeys => keysOf(ids.content, ids.principal, ids.request);
        let g = await startGate(h, { keys: keys() });
        if (random() < 0.3) await g.sweep();
        const before = await disk(h);
        const gone = droppable(before.state, active, h.clock.t);
        const label = `walk ${seed}, round ${round}, ${JSON.stringify(ids)}`;
        expect(await compact(g).catch((error: unknown) => String(error)), label).toMatchObject({ done: true });
        const after = await disk(h);
        expect(kept(after.state), label).toEqual(kept(before.state).filter(([at]) => !gone.has(at)));
        expect(after.events, label).toEqual(before.events);
        for (const [at, v] of kept(before.state)) (gone.has(at) ? seen.dropped : seen.restated).add(kindOf(at, v));
        await (random() < 0.5 ? g.close() : g.crash());
        await verifies(h);
        g = await startGate(h, { keys: keys() });
        expect(kept((await disk(h)).state), label).toEqual(kept(after.state));

        // What could be decided, used, settled or counted before still can.
        for (const id of made.waiting.splice(0)) {
          const hold = await g.record(id);
          if (hold?.status !== 'pending' || later > 0) continue;
          expect(await g.decide(BOB, id), label).toEqual({ ok: true, status: 'executing' });
          await g.settled();
          expect((await g.record(id))!.status, label).toBe('completed');
          seen.decided += 1;
        }
        if (made.plan.under === active && later === 0) {
          expect((await g.call(ALICE, 'issue_refund', { invoice_id: 'inv-3', amount: 5, plan_handle: made.plan.handle })).isError, label).not.toBe(true);
          seen.used += 1;
        }
        for (const letter of made.letters.splice(0)) {
          if (!ids.content.includes(letter.under)) continue;
          const at = ring(key(letter.under));
          const hold = (await g.record(letter.id, at)) as CallHoldRecord | undefined;
          if (hold?.status !== 'uncertain') continue;
          expect(await g.act(OPS, letter.id, { action: 'settle_done', resultRef: 'ref-1' } as never, at), label).toMatchObject({ ok: true });
          seen.settled += 1;
        }
        deploys = deploys.filter((t) => h.clock.t - t < 24 * HOUR);
        for (let i = 0; i < 2; i += 1) {
          const ok = (await g.call(ALICE, 'deploy', { service: 'api' })).isError !== true;
          expect(ok, label).toBe(deploys.length < 5);
          if (ok) deploys.push(h.clock.t);
          else seen.capped += 1;
        }

        // New items, some decided, some left as they are.
        made.plan = { handle: await g.planHandle(), under: active };
        const refund = (amount: number): Promise<string> => g.held('issue_refund', { invoice_id: `inv-${amount}`, amount, plan_handle: made.plan.handle });
        for (const act of ['approve', 'deny', undefined] as const) {
          const planHold = await aboveCap(g);
          if (planHold !== undefined && act !== undefined) await g.decide(BOB, planHold, act);
          const call = await refund(10_001 + round * 10 + ['approve', 'deny', undefined].indexOf(act));
          if (act === undefined) made.waiting.push(call);
          else await g.decide(BOB, call, act);
        }
        await g.settled();
        made.letters.push({ id: await g.deadLetter({ invoice_id: `inv-9${round}`, amount: 12_000 }), under: active });
        // A run still going when the copy stops: a key change makes it a dead letter.
        if (random() < 0.5) {
          const running = await refund(11_000 + round);
          await g.decide(BOB, running);
          made.letters.push({ id: running, under: active });
        }
        await g.crash();
        const changed = pick([['content'], ['principal'], ['content'], ['request'], ['content', 'principal'], ['content', 'principal', 'request']] as const);
        const keepOld = !(changed as readonly string[]).includes('content') || random() < 0.7;
        // The counters under a content key that isn't loaded can't be read, so the walk stops expecting them.
        if (!keepOld) deploys = [];
        for (const purpose of changed) ids[purpose] = [`${purpose[0]}${round + 1}`, ...(purpose !== 'content' || keepOld ? ids[purpose] : [])];
        // Never twice at once: the rate limits on holds outlive a key change too.
        later = later === 0 && round > 1 ? pick([2 * HOUR, 60 * HOUR, 9 * 24 * HOUR]) : pick([0, 0, 0, 2 * HOUR, 60 * HOUR]);
        h.clock.t += later;
        seen.changes.add(changed.join('+'));
      }
    };
    await Promise.all(Array.from({ length: 12 }, (_, i) => walk(i + 1)));
    // The walk met what it is about: every change, every state on both sides of a compaction, and work after it.
    expect(seen.changes.size).toBe(5);
    const calls = ['pending', 'executing', 'uncertain', 'completed', 'denied', 'expired'].map((status) => `hold/call/${status}`);
    const plans = ['pending', 'approved', 'denied', 'expired'].map((status) => `hold/plan/${status}`);
    expect([...seen.restated]).toEqual(expect.arrayContaining([...calls, ...plans, 'plan', 'op', 'usage', 'rolling', 'admission', 'hold-dedupe', 'hold-request', 'hold-result', 'hold-grant', 'hold-action', 'seal-counter']));
    expect([...seen.dropped]).toEqual(expect.arrayContaining(['hold/plan/approved', 'hold/plan/denied', 'hold/plan/expired', 'hold/call/completed', 'hold/call/closed', 'plan', 'op', 'usage', 'rolling']));
    expect(Math.min(seen.decided, seen.used, seen.settled, seen.capped)).toBeGreaterThan(0);
  }, 60_000);
});

describe('every cap against a simple model, with a carried list longer than an ordinary record', () => {
  // No plan is needed, so nothing but the caps decides a call. Two people; every limit is a day long.
  const rulebook = {
    ...RULEBOOK,
    tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools['issue_refund'], needsPlan: false, deadLetter: { role: 'ops', overrideRole: 'lead' } }, note: { needsPlan: true } },
    admission: { openPlans: 50, pendingHolds: 50, perMinute: 60, burst: 1_000, deploymentWide: 1_000_000 },
    planCaps: { '*': { tools: { note: { calls: 5 } }, maxExpiresInSeconds: 86_400, aboveCapPerDay: 2 } },
  } as unknown as typeof RULEBOOK;
  const people = [ALICE, person('person-a', { userKey: 'u2', quotaKey: 'u2' })];

  it('key changes, compactions, restarts and settled dead letters in a seeded order: each limit has exactly what the model says is left, never more and never less', async () => {
    const seen = { changes: 0, compactions: 0, last: 0, over: 0, uncertain: 0, done: 0, notDone: 0, longest: 0 };

    const walk = async (seed: number): Promise<void> => {
      const random = seeded(seed);
      const pick = <T,>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
      const h = await home();
      const ids = { content: ['c1'], principal: ['p1'] };
      const start = (): Promise<JournalGate> => startGate(h, { keys: keysOf(ids.content, ids.principal), rulebook });
      /** The model: what each limit was charged, and when. A charge counts for a day. */
      const charges = new Map<string, { at: number; n: number }[]>();
      const used = (limit: string): number => (charges.get(limit) ?? []).filter((c) => h.clock.t - c.at < 24 * HOUR).reduce((sum, c) => sum + c.n, 0);
      const charge = (limit: string, n: number): { at: number; n: number } => {
        const made = { at: h.clock.t, n };
        charges.set(limit, [...(charges.get(limit) ?? []), made]);
        return made;
      };
      const letters: { id: string; under: string; charged: { n: number } }[] = [];
      let filler = 0;
      let g = await start();
      for (let step = 0; step < 90; step += 1) {
        const label = `walk ${seed}, step ${step}, keys ${JSON.stringify(ids)}`;
        const who = pick([0, 1]);
        const caller = people[who]!;
        const roll = random();
        if (roll < 0.45) {
          // The last amount that fits an invoice's window, or one cent more; or some of it.
          const invoice = `inv-${pick([1, 2, 3])}`;
          const limit = `usage ${who} ${invoice}`;
          const left = 10_000 - used(limit);
          const amount = Math.max(0, pick([left, left + 1, Math.floor(left / 3), Math.floor(left / 2)]));
          const reply = await g.call(caller, 'issue_refund', { invoice_id: invoice, amount });
          const text = (reply.content[0] as { text: string }).text;
          if (amount <= left) {
            expect(text, `${label}: ${amount} of ${left} left`).toBe('done issue_refund');
            charge(limit, amount);
            if (amount === left) seen.last += 1;
            continue;
          }
          expect(text, `${label}: ${amount} of ${left} left`).toContain('"status":"held"');
          seen.over += 1;
          const id = (JSON.parse(text) as { hold_id: string }).hold_id;
          const end = pick(['deny', 'run', 'hang', 'leave'] as const);
          if (end === 'leave') continue;
          if (end === 'hang') g.hang('issue_refund');
          expect(await g.decide(BOB, id, end === 'deny' ? 'deny' : 'approve'), label).toMatchObject({ ok: true });
          if (end === 'deny') continue;
          const charged = charge(limit, amount);
          await g.settled();
          if (end === 'run') continue;
          for (let i = 0; i < 400 && (await g.record(id))?.status !== 'uncertain'; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
          expect((await g.record(id))?.status, label).toBe('uncertain');
          letters.push({ id, under: ids.content[0]!, charged });
          seen.uncertain += 1;
          // A stopped copy's run never answers: the next start has a tool that does.
          await g.crash();
          g = await start();
        } else if (roll < 0.6) {
          const limit = `deploys ${who}`;
          const fits = used(limit) < 5;
          expect((await g.call(caller, 'deploy', { service: 'api' })).isError !== true, `${label}: deploy`).toBe(fits);
          if (fits) charge(limit, 1);
          seen[fits ? 'last' : 'over'] += 1;
        } else if (roll < 0.7) {
          const limit = `above cap ${who}`;
          const fits = used(limit) < 2;
          expect((await g.call(caller, 'declare_intent', { goal: 'more', tools: ['note'], limits: { note: { max_calls: 50 } } })).isError !== true, `${label}: above cap`).toBe(fits);
          if (fits) charge(limit, 1);
        } else if (roll < 0.78 && letters.length > 0) {
          const [letter] = letters.splice(Math.floor(random() * letters.length), 1) as [(typeof letters)[number]];
          const at = ring(key(letter.under));
          const done = random() < 0.5;
          const reply = done
            ? await g.act(OPS, letter.id, { action: 'settle_done', resultRef: 'ref-1' } as never, at)
            : await g.act(LEAD, letter.id, { action: 'settle_not_done', reason: 'not applied' } as never, at);
          expect(reply, label).toMatchObject({ ok: true });
          if (!done) letter.charged.n = 0;
          seen[done ? 'done' : 'notDone'] += 1;
        } else if (roll < 0.86) {
          h.clock.t += pick([5, 11, 30]) * HOUR;
        } else {
          // Other people's windows, more than an ordinary record could list; then one of a compaction, a restart, a key change.
          const put = Object.fromEntries(Array.from({ length: 150 }, () => [`usage/hmac-sha384:${ids.content[0]!}:${(filler += 1).toString(16).padStart(96, '0')}`, { v: 1, buckets: [[h.clock.t, 1, 5]], windowSeconds: 86_400 }]));
          expect(await g.store.commit({ put }), label).toEqual({ ok: true });
          const how = pick(['compact', 'key', 'key', 'both'] as const);
          if (how !== 'key') {
            expect(await compact(g), label).toMatchObject({ done: true });
            seen.compactions += 1;
          }
          await (random() < 0.5 ? g.close() : g.crash());
          if (how !== 'compact' && ids.content.length < 5) {
            const next = ids.content.length + 1;
            ids.content.unshift(`c${next}`);
            if (random() < 0.3) ids.principal.unshift(`p${next}`);
            seen.changes += 1;
          }
          g = await start();
          const list = (await g.store.get(CARRIED_KEY))?.value;
          if (list !== undefined) seen.longest = Math.max(seen.longest, JSON.stringify(list).length);
        }
      }
      await g.close();
      await verifies(h);
    };
    await Promise.all(Array.from({ length: 12 }, (_, i) => walk(i + 1)));
    expect(seen.longest).toBeGreaterThan(2 * MAX_FRAME_BYTES);
    expect(Math.min(seen.changes, seen.compactions, seen.last, seen.over, seen.uncertain, seen.done, seen.notDone)).toBeGreaterThan(10);
  }, 120_000);
});
