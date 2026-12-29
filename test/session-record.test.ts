/**
 * The session record (21C contracts §2.1 to §2.3, §6.3): SS-1, SS-2 and the part of SS-3 that needs no gate. Its merge
 * in random orders, its limits, its end, reading one back, its names, one read of both names, and that nothing in a
 * served gate uses it yet.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { PERSISTED_LIMITS, SESSION_IDLE_MS } from '../src/contracts.js';
import type { RiskEngine, SessionView } from '../src/contracts.js';
import { verifyKeyedDigest } from '../src/crypto/digest.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { assemble, journalSlotStore, startAssembled } from '../src/serve.js';
import type { JournalSlot } from '../src/serve.js';
import { createAnalyticsView } from '../src/evidence/analytics-view.js';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { withEvidenceProfile } from '../src/evidence/profile.js';
import { changingBatches } from '../src/gate.js';
import { emptySession, lowerSession, MARK_MS, MARK_SLACK_MS, mergeSession, parseSession, SCORE_BYTES, SESSION_LIMITS, sessionEnded, sessionView, worthWriting } from '../src/session/record.js';
import type { SessionChange, SessionRecord } from '../src/session/record.js';
import { joinSession, readSession, SESSION_PREFIX, sessionNames } from '../src/session/store.js';
import type { SessionNames, SessionRead } from '../src/session/store.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { mapEvidence, recordBytesOf, withoutEvidence, withUpstreamEvidence } from '../src/state/records.js';
import type { StateStore } from '../src/state/store.js';
import type { MCPackConfig } from '../src/types.js';
import { assembleEnforcing } from './support/enforce.js';
import { ALICE, BOB, journalHome, key, person, ring, startGate, T0 } from './support/journal-gate.js';
import type { GateKeys, JournalHome } from './support/journal-gate.js';

const HOUR = 3_600_000;
const CHECK = 'A'.repeat(22);
const { tools: TOOLS, classes: CLASSES, scores: SCORES } = SESSION_LIMITS;
/** 17 digits after five zeros: no finite number above 0 has a longer JSON form. */
const WIDEST = 0.0000012345678901234567;

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
const stored = (record: SessionRecord): SessionRecord => JSON.parse(JSON.stringify(record)) as SessionRecord;
const join1 = (change: Partial<SessionChange>): SessionChange => ({ tool: 't', classes: [], ...change });
const run = (changes: readonly (Partial<SessionChange> & { readonly at?: number })[], from = emptySession(CHECK, T0)): SessionRecord =>
  changes.reduce<SessionRecord>((record, { at = T0, ...change }) => mergeSession(record, join1(change), at), from);
/** `n` different names, their lengths as equal as can be, which take `each` bytes beside their letters and `bytes` in all. */
const namesOf = (n: number, bytes: number, each: number, mark = 'n'): string[] =>
  Array.from({ length: n }, (_, i) => `${mark}${String(i).padStart(2, '0')}`.padEnd(Math.floor(bytes / n) - each + (i < bytes % n ? 1 : 0), 'x'));
/** Names whose JSON array is `bytes` long. */
const listOf = (n: number, bytes: number, mark?: string): string[] => namesOf(n, bytes - 1, 3, mark);
const scoresOf = (names: readonly string[], score: number): Record<string, number> => Object.fromEntries(names.map((name) => [name, score]));

const homes: JournalHome[] = [];
afterAll(async () => {
  for (const home of homes) await rm(home.root, { recursive: true, force: true });
});
async function newHome(): Promise<JournalHome> {
  const home = await journalHome('mcpack-sr-');
  homes.push(home);
  return home;
}

describe('SS-2: the limits', () => {
  it('tools: 64 fit; the 65th sets the flag and pushes nothing out, a known one sets nothing', () => {
    const names = Array.from({ length: 64 }, (_, i) => `tool_${i}`);
    const at = run(names.map((tool) => ({ tool })));
    expect([at.tools, at.toolsFull]).toEqual([[...names].sort(), false]);
    expect(mergeSession(at, join1({ tool: 'tool_7' }), T0)).toEqual(at);
    const over = mergeSession(at, join1({ tool: 'one_more' }), T0);
    expect(over).toEqual({ ...at, toolsFull: true });
    expect(mergeSession(over, join1({ tool: 'tool_7' }), T0).toolsFull).toBe(true);
  });

  it('tools: 6,144 bytes of JSON fit, one more does not; a shorter name still joins after one that did not fit', () => {
    for (const [bytes, full] of [[6_143, false], [6_144, false], [6_145, true]] as const) {
      const names = listOf(50, bytes);
      expect(jsonBytes(names)).toBe(bytes);
      const record = run(names.map((tool) => ({ tool })));
      expect([record.toolsFull, record.tools.length]).toEqual([full, full ? 49 : 50]);
      expect(jsonBytes(record.tools)).toBeLessThanOrEqual(TOOLS.bytes);
    }
    const almost = run(listOf(50, 6_100).map((tool) => ({ tool })));
    const late = run([{ tool: 'y'.repeat(100) }, { tool: 'z' }], almost);
    expect([late.toolsFull, late.tools.includes('z'), late.tools.length]).toEqual([true, true, 51]);
  });

  it('data classes: 32 labels of 64 characters fit in 2,145 bytes; the 33rd, or a byte over 2,304, sets the flag', () => {
    const labels = Array.from({ length: 32 }, (_, i) => `label_${String(i).padStart(2, '0')}`.padEnd(64, 'x'));
    expect(jsonBytes(labels)).toBe(2_145);
    const at = run([{ classes: labels }]);
    expect([at.classes, at.classesFull]).toEqual([labels, false]);
    expect(mergeSession(at, join1({ classes: ['z', labels[3]!] }), T0)).toEqual({ ...at, classesFull: true, tools: at.tools });
    for (const [bytes, full] of [[2_303, false], [2_304, false], [2_305, true]] as const) {
      const record = run([{ classes: listOf(20, bytes) }]);
      expect([record.classesFull, record.classes.length]).toEqual([full, full ? 19 : 20]);
    }
    // One that doesn't fit keeps no shorter one out.
    const later = run([{ classes: ['y'.repeat(100), 'z'] }], run([{ classes: listOf(20, 2_250) }]));
    expect([later.classesFull, later.classes.length, later.classes.at(-1)]).toEqual([true, 21, 'z']);
    // In sorted order when not all fit.
    const some = run([{ classes: [...labels.slice(1), 'zz', 'aa'] }]);
    expect(some.classes).toEqual(['aa', ...labels.slice(1)]);
    expect(some.classesFull).toBe(true);
  });

  it('scores: 16 fit, and 3,072 bytes with each number at its widest; more sets the flag', () => {
    const names = Array.from({ length: 16 }, (_, i) => `s${i}`);
    const at = run([{ scores: scoresOf(names, 1) }]);
    expect([Object.keys(at.scores).length, at.scoresFull]).toEqual([16, false]);
    expect(run([{ scores: { extra: 9 } }], at)).toEqual({ ...at, scoresFull: true });
    expect(jsonBytes(WIDEST)).toBe(SCORE_BYTES);
    for (const [bytes, full] of [[3_071, false], [3_072, false], [3_073, true]] as const) {
      const wide = scoresOf(namesOf(10, bytes - 1, 28), WIDEST);
      expect(jsonBytes(wide)).toBe(bytes);
      const record = run([{ scores: wide }]);
      expect([record.scoresFull, Object.keys(record.scores).length]).toEqual([full, full ? 9 : 10]);
    }
  });

  it('scores: every kept name is raised first, whatever its new width, then new ones join, the highest first, equal ones by name', () => {
    // The share is full, and its numbers are one digit wide: a raise needs no room.
    const names = namesOf(10, SCORES.bytes - 1, 28);
    const raised = run([{ scores: scoresOf(names, 1e-6) }, { scores: { ...scoresOf(names, WIDEST), new_one: 5 } }]);
    expect(Object.values(raised.scores)).toEqual(names.map(() => WIDEST));
    expect([raised.scoresFull, jsonBytes(raised.scores)]).toEqual([true, SCORES.bytes]);
    // A kept score's rise survives 16 new, higher ones.
    const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`n${String(i).padStart(2, '0')}`, 100 + (i % 3)]));
    const after = run([{ scores: { kept: 1 } }, { scores: { ...sixteen, kept: 2 } }]);
    expect(after.scores['kept']).toBe(2);
    expect(after.scoresFull).toBe(true);
    const left = Object.keys(sixteen).filter((name) => !Object.hasOwn(after.scores, name));
    // The one left out is the last by name of the lowest.
    expect(left).toEqual(['n15']);
    expect(run([{ scores: { a: 3 } }, { scores: { a: 2 } }]).scores['a']).toBe(3);
  });

  it('a score of 0 is not stored and sets no flag, also when the scores are full', () => {
    const full = run([{ scores: { ...scoresOf(Array.from({ length: 16 }, (_, i) => `s${i}`), 1), zero: 0 } }]);
    expect([full.scoresFull, Object.hasOwn(full.scores, 'zero')]).toEqual([false, false]);
    expect(run([{ scores: { zero: 0, minus: -0 } }], full)).toEqual(full);
  });

  it('long tool names never push out a class or a score', () => {
    const tools = Array.from({ length: 70 }, (_, i) => ({ tool: `${i}`.padEnd(128, '\u0001') }));
    const record = run([...tools, { classes: ['pii'], scores: { risk: 1 } }]);
    expect(record.toolsFull).toBe(true);
    expect([record.classes, record.classesFull, { ...record.scores }, record.scoresFull]).toEqual([['pii'], false, { risk: 1 }, false]);
  });

  it('the widest record has every share full, and takes at most 12,044 bytes with its key', () => {
    const at = Number.MAX_SAFE_INTEGER - MARK_MS - MARK_SLACK_MS;
    const principal = ring(key('k'.repeat(32)));
    const { active } = sessionNames(principal, 'person');
    const wide = run(
      [
        ...listOf(TOOLS.names, TOOLS.bytes).map((tool) => ({ tool, at })),
        { tool: listOf(TOOLS.names, TOOLS.bytes)[0]!, classes: listOf(CLASSES.names, CLASSES.bytes), scores: scoresOf(namesOf(SCORES.names, SCORES.bytes - 1, 28), WIDEST), at },
        ...['response_timeout', 'response_error', 'response_skipped'].map((unscreened) => ({ tool: listOf(TOOLS.names, TOOLS.bytes)[0]!, unscreened, at })),
      ],
      { ...emptySession(active.keyCheck, at), reset: Number.MAX_SAFE_INTEGER },
    );
    expect([jsonBytes(wide.tools), jsonBytes(wide.classes), jsonBytes(wide.scores)]).toEqual([TOOLS.bytes, CLASSES.bytes, SCORES.bytes]);
    expect([wide.toolsFull, wide.classesFull, wide.scoresFull]).toEqual([false, false, false]);
    expect(parseSession(stored(wide))).toEqual(wide);
    const bytes = recordBytesOf(active.key, wide);
    expect(bytes - TOOLS.bytes - CLASSES.bytes - SCORES.bytes).toBeLessThanOrEqual(524);
    expect(bytes).toBeLessThanOrEqual(12_044);
    expect(bytes).toBeLessThan(PERSISTED_LIMITS.recordBytes);
  });
});

/** Mulberry32: the same cases each run. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};

describe('the merge, in any order', () => {
  type At = SessionChange & { readonly at: number };

  it('gives the same times, marks, flags and scores for the same changes, repeated or split up; and the same names while all fit', () => {
    const next = random(21);
    const int = (n: number): number => Math.floor(next() * n);
    const shuffled = <T>(list: readonly T[]): T[] => list.map((item) => [next(), item] as const).sort(([a], [b]) => a - b).map(([, item]) => item);
    const seen = { full: 0, fits: 0, differ: 0 };
    for (let i = 0; i < 600; i += 1) {
      const long = [3, 40, 400][int(3)]!;
      const pool = (n: number): string[] => ['__proto__', 'constructor', '10', '2', ...Array.from({ length: n }, (_, j) => `${j}${'\u0001é"a'[int(4)]!.repeat(int(long))}`)];
      const [tools, classes, scores] = [pool([4, 70][int(2)]!), pool([4, 40][int(2)]!), pool([4, 20][int(2)]!)];
      const some = (names: readonly string[], n: number): string[] => Array.from({ length: int(n) }, () => names[int(names.length)]!);
      const changes: At[] = Array.from({ length: 1 + int([5, 80][int(2)]!) }, () => ({
        at: T0 + int(20 * HOUR),
        tool: tools[int(tools.length)]!,
        classes: some(classes, 5),
        scores: Object.fromEntries(some(scores, 12).map((name) => [name, [0, 1, next() * 1e-5, next() * 100, Number.MAX_VALUE][int(5)]!])),
        ...(int(3) === 0 ? { unscreened: ['response_error', 'response_timeout'][int(2)]! } : {}),
      }));
      // What the text says, without the code.
      const highest = new Map<string, number>();
      const marks = new Map<string, number>();
      for (const change of changes) {
        for (const [name, score] of Object.entries(change.scores!)) if (score > (highest.get(name) ?? 0)) highest.set(name, score);
        if (change.unscreened !== undefined) marks.set(change.unscreened, Math.max(marks.get(change.unscreened) ?? 0, change.at + 48 * HOUR + 60_000));
      }
      const overs = (names: Iterable<string>, limit: { names: number; bytes: number }): boolean => {
        const all = [...new Set(names)];
        return all.length > limit.names || jsonBytes(all) > limit.bytes;
      };
      const want = {
        startedAt: Math.min(...changes.map((c) => c.at)),
        lastActivity: Math.max(...changes.map((c) => c.at)),
        toolsFull: overs(changes.map((c) => c.tool), TOOLS),
        classesFull: overs(changes.flatMap((c) => c.classes), CLASSES),
        scoresFull: highest.size > SCORES.names || jsonBytes(scoresOf([...highest.keys()], WIDEST)) > SCORES.bytes,
        unscreened: Object.fromEntries(marks),
      };
      const halves = (c: At): At[] => {
        const all = Object.entries(c.scores!);
        const cut = int(all.length + 1);
        const { unscreened, ...rest } = c;
        return [{ ...rest, classes: c.classes.slice(1), scores: Object.fromEntries(all.slice(0, cut)) }, { ...c, classes: c.classes.slice(0, 1), scores: Object.fromEntries(all.slice(cut)) }];
      };
      const orders = [changes, shuffled(changes), shuffled([...changes, ...changes]), shuffled(changes.flatMap(halves))];
      const records = orders.map((order) => run(order, emptySession(CHECK, order[0]!.at)));
      for (const record of records) {
        expect(record).toMatchObject(want);
        for (const [name, score] of Object.entries(record.scores)) expect(score).toBe(highest.get(name));
        expect(parseSession(stored(record))).toBeDefined();
        expect(run([...changes, ...changes], record)).toEqual(record);
        expect(overs(record.tools, TOOLS) || overs(record.classes, CLASSES) || jsonBytes(record.scores) > SCORES.bytes).toBe(false);
      }
      const same = records.every((record) => JSON.stringify(record) === JSON.stringify(records[0]));
      if (want.toolsFull || want.classesFull || want.scoresFull) {
        seen.full += 1;
        if (!same) seen.differ += 1;
      } else {
        seen.fits += 1;
        expect(same).toBe(true);
        expect([records[0]!.tools.length, records[0]!.classes.length, Object.keys(records[0]!.scores).length]).toEqual([
          new Set(changes.map((c) => c.tool)).size,
          new Set(changes.flatMap((c) => c.classes)).size,
          highest.size,
        ]);
      }
    }
    // Both kinds of case ran; which names stay in a full set depends on the order, and is all that does.
    expect(Math.min(seen.full, seen.fits, seen.differ)).toBeGreaterThan(50);
  });
});

describe('SS-3 without a gate: when a session ends', () => {
  it('24 hours and a minute after the stored activity, not a millisecond before', () => {
    const last = { lastActivity: T0 };
    const limit = SESSION_IDLE_MS + 60_000;
    expect([limit - 1, limit, limit + 1, -HOUR].map((after) => sessionEnded(last, T0 + after))).toEqual([false, false, true, false]);
  });

  it('activity alone is written once the stored time is more than a minute old; anything new is written at once', () => {
    const before = run([{ classes: ['pii'], scores: { risk: 2 }, unscreened: 'response_error' }]);
    const again = (change: Partial<SessionChange>, at: number, from = before) => worthWriting(from, mergeSession(from, join1(change), at));
    expect([0, 59_999, 60_000, 60_001].map((after) => again({ classes: ['pii'], scores: { risk: 1 } }, T0 + after))).toEqual([false, false, false, true]);
    const news: Partial<SessionChange>[] = [{ tool: 'other' }, { classes: ['card'] }, { scores: { risk: 3 } }, { scores: { more: 1 } }, { unscreened: 'response_timeout' }];
    expect(news.map((change) => again(change, T0))).toEqual(news.map(() => true));
    // A later answer of the same reason moves its mark's end only when that gains more than a minute.
    const old = run([{ at: T0 + 10 * 60_000 }], before);
    expect([0, 1, 60_000, 60_001].map((after) => again({ unscreened: 'response_error' }, T0 + after, old))).toEqual([false, false, false, true]);
    // An earlier start, and a flag alone.
    expect(again({}, T0 - 1)).toBe(true);
    const full = run(Array.from({ length: 64 }, (_, i) => ({ tool: `tool_${i}` })));
    expect(again({ tool: 'one_more' }, T0, full)).toBe(true);
  });

  it('outlives an answer that can be collected for 24 hours from any activity, whichever of them were written', () => {
    let now = T0;
    let record = emptySession(CHECK, now);
    for (const gap of [1, 30_000, 29_999, 60_000, 60_001, 59_999, 5, 20 * HOUR, 24 * HOUR, 60_000, SESSION_IDLE_MS]) {
      now += gap;
      expect(sessionEnded(record, now)).toBe(false);
      const merged = mergeSession(record, join1({}), now);
      if (worthWriting(record, merged)) record = merged;
      expect(sessionEnded(record, now + SESSION_IDLE_MS)).toBe(false);
    }
  });

  it('a mark ends 48 hours and a minute after the answer that wrote it, each reason by itself', () => {
    const record = run([{ unscreened: 'response_error' }, { unscreened: 'response_timeout', at: T0 + HOUR }, { unscreened: 'response_error', at: T0 - HOUR }]);
    const reasons = (at: number) => sessionView(record, at).unscreened;
    const day2 = 48 * HOUR + 60_000;
    const [error, timeout] = [{ reason: 'response_error', until: T0 + day2 }, { reason: 'response_timeout', until: T0 + HOUR + day2 }];
    expect(reasons(T0)).toEqual([error, timeout]);
    expect(reasons(T0 + day2 - 1)).toEqual([error, timeout]);
    expect(reasons(T0 + day2)).toEqual([timeout]);
    expect(reasons(T0 + HOUR + day2)).toEqual([]);
  });

  it('a mark, after a clock reset too, lasts at least 48 hours from the latest unchecked answer', () => {
    // Lowered to 48 hours after the request: an answer at that very time needs no more, the next one does.
    const before = run([{ unscreened: 'response_error', at: T0 + 5 * HOUR }]);
    const lowered = lowerSession(before, { mark: T0 + 6 * HOUR, to: T0 })!;
    expect({ ...lowered.unscreened }).toEqual({ response_error: T0 + 48 * HOUR });
    const next = (at: number) => worthWriting(lowered, mergeSession(lowered, join1({ unscreened: 'response_error' }), at));
    expect([next(T0), next(T0 + 1)]).toEqual([false, true]);
  });
});

describe('the view', () => {
  const frozen = (value: unknown): boolean => typeof value !== 'object' || value === null || (Object.isFrozen(value) && Object.values(value).every(frozen));

  it('holds what the record has, sorted and frozen at every depth, and changes nothing in it', () => {
    const record = stored(run([{ tool: 'b', classes: ['z', 'a'], scores: { risk: 2 }, unscreened: 'response_timeout' }, { tool: 'a', unscreened: 'response_error' }]));
    const view = sessionView(record, T0);
    expect(view).toEqual({
      startedAt: T0,
      scores: { risk: 2 },
      scoresFull: false,
      tools: ['a', 'b'],
      toolsFull: false,
      dataClasses: ['a', 'z'],
      dataClassesFull: false,
      unscreened: ['response_error', 'response_timeout'].map((reason) => ({ reason, until: T0 + 48 * HOUR + 60_000 })),
    } satisfies SessionView);
    expect(frozen(view)).toBe(true);
    expect(Object.isFrozen(record.tools)).toBe(false);
    const marks = Object.fromEntries(Object.entries(record.unscreened).reverse());
    expect(sessionView({ ...record, unscreened: marks }, T0).unscreened).toEqual(view.unscreened);
    // A name nobody scored is missing, whatever an ordinary object would answer.
    expect(view.scores['constructor']).toBeUndefined();
    const flags = sessionView({ ...record, scoresFull: true, toolsFull: true, classesFull: true }, T0);
    expect([flags.scoresFull, flags.toolsFull, flags.dataClassesFull]).toEqual([true, true, true]);
  });

  it('without a session is an empty one that would start now', () => {
    const view = sessionView(undefined, T0);
    expect(view).toEqual({ startedAt: T0, scores: {}, scoresFull: false, tools: [], toolsFull: false, dataClasses: [], dataClassesFull: false, unscreened: [] });
    expect(frozen(view)).toBe(true);
  });
});

describe('reading a record back', () => {
  const good = stored(run([{ classes: ['a', 'b'], scores: { risk: 1 }, unscreened: 'response_error' }]));

  it('takes what the merge writes, a reset stamp, more names than this version keeps, and a reason it does not know', () => {
    for (const record of [good, { ...good, reset: T0 }, { ...good, tools: Array.from({ length: 90 }, (_, i) => `${100 + i}`) }, { ...good, unscreened: { response_later: T0 } }, { ...good, tools: [], toolsFull: true }]) {
      expect(parseSession(record)).toBe(record);
    }
    // A change keeps all of it.
    const kept = mergeSession({ ...good, reset: 5, unscreened: { response_later: T0 } }, join1({}), T0);
    expect([kept.reset, { ...kept.unscreened }]).toEqual([5, { response_later: T0 }]);
  });

  const { toolsFull: _gone, ...short } = good;
  it.each<[string, unknown]>([
    ['nothing', null],
    ['a string', 'session'],
    ['a list', [good]],
    ['a field missing', short],
    ['a field too many', { ...good, more: 1 }],
    ['a field too many in place of another', { ...short, more: 1 }],
    ['another version', { ...good, v: 1 }],
    ['no check value', { ...good, keyCheck: 'short' }],
    ['a start after the last activity', { ...good, startedAt: good.lastActivity + 1 }],
    ['a negative time', { ...good, startedAt: -1 }],
    ['half a millisecond', { ...good, lastActivity: good.lastActivity + 0.5 }],
    ['a time past the safe integers', { ...good, lastActivity: 2 ** 53 }],
    ['a time that is a string', { ...good, lastActivity: `${T0}` }],
    ['a reset that is no time', { ...good, reset: null }],
    ['a flag that is a number', { ...good, scoresFull: 0 }],
    ['tools out of order', { ...good, tools: ['b', 'a'] }],
    ['a class twice', { ...good, classes: ['a', 'a'] }],
    ['no tool and no tool that did not fit', { ...good, tools: [] }],
    ['a tool that is no string', { ...good, tools: [1] }],
    ['classes that are no list', { ...good, classes: { 0: 'a' } }],
    ['a score of 0', { ...good, scores: { risk: 0 } }],
    ['a score below 0', { ...good, scores: { risk: -1 } }],
    ['a score that is no number', { ...good, scores: { risk: '1' } }],
    ['a list of scores', { ...good, scores: [1] }],
    ['a mark without an end', { ...good, unscreened: { response_error: null } }],
  ])('refuses %s', (_what, value) => {
    expect(parseSession(value)).toBeUndefined();
  });
});

describe('the names, and one read of them', () => {
  const [p1, p2] = [key('p1'), key('p2')];
  const later = ring(p2, [p1]);
  const clock = (at: number) => ({ now: () => at });
  const change = (more: Partial<SessionChange> = {}): SessionChange => ({ tool: 'read_customer', classes: ['pii'], ...more });
  const read = async (store: StateStore, names: SessionNames, at = T0): Promise<SessionRead> => {
    const found = await readSession(store, names, clock(at));
    if (found.kind !== 'read') throw new Error(found.problem);
    return found;
  };
  const write = async (store: StateStore, names: SessionNames, more: Partial<SessionChange> = {}, at = T0): Promise<void> => {
    const found = await read(store, names, at);
    expect(await store.commit({ expect: found.versions, put: joinSession(found, change(more)).put })).toEqual({ ok: true });
  };

  it('are tagged digests under the principal key, one per person and key', () => {
    const { active, older } = sessionNames(later, ALICE.userKey, 'p1');
    expect(active.key).toMatch(/^session\/hmac-sha384:p2:[0-9a-f]{96}$/);
    expect(older!.key).toMatch(/^session\/hmac-sha384:p1:[0-9a-f]{96}$/);
    expect([active.keyCheck, older!.keyCheck]).toEqual([p2.checkValue, p1.checkValue]);
    expect(older).toEqual(sessionNames(ring(p1), ALICE.userKey).active);
    // The signed label.
    expect(verifyKeyedDigest(later, 'mcpack-session-v1', Buffer.from(ALICE.userKey), active.key.slice(SESSION_PREFIX.length))).toBe(true);
    expect(sessionNames(later, ALICE.userKey)).toEqual({ active });
    expect(sessionNames(later, BOB.userKey).active.key).not.toBe(active.key);
    for (const wrong of ['p2', 'p3']) expect(() => sessionNames(later, ALICE.userKey, wrong)).toThrow(`MCPack: internal: "${wrong}" isn't a retired principal key.`);
  });

  it('SS-1: two agents of one person share a session, two persons do not', async () => {
    const store = createMemoryStateStore();
    const principal = ring(p1);
    const agent = (clientId: string, of: string) => person(of, { clientId, quotaKey: `${of}|${clientId}` });
    const [reader, sender, other] = [agent('reader', 'ann'), agent('sender', 'ann'), agent('sender', 'ben')];
    expect(reader.quotaKey).not.toBe(sender.quotaKey);
    await write(store, sessionNames(principal, reader.userKey), { scores: { risk: 3 } });
    const seen = await read(store, sessionNames(principal, sender.userKey));
    expect(sessionView(seen.record, seen.now)).toMatchObject({ tools: ['read_customer'], dataClasses: ['pii'], scores: { risk: 3 } });
    const none = await read(store, sessionNames(principal, other.userKey));
    expect([none.record, Object.values(none.versions)]).toEqual([undefined, [0]]);
  });

  it('an ended session is none; the next activity starts an empty one over it, and a change that adds nothing puts nothing', async () => {
    const store = createMemoryStateStore();
    const names = sessionNames(ring(p1), ALICE.userKey);
    await write(store, names, { unscreened: 'response_error' });
    const soon = await read(store, names, T0 + 60_000);
    expect(joinSession(soon, change())).toEqual({ record: { ...soon.record, lastActivity: T0 + 60_000 }, put: {} });
    const end = T0 + SESSION_IDLE_MS + 60_000;
    expect((await read(store, names, end)).record).toBeDefined();
    const ended = await read(store, names, end + 1);
    expect([ended.record, ended.versions[names.active.key]]).toEqual([undefined, 1]);
    await write(store, names, { tool: 'send_email', classes: [] }, end + 1);
    expect((await read(store, names, end + 1)).record).toEqual({ ...emptySession(p1.checkValue, end + 1), tools: ['send_email'] });
  });

  it('two copies whose unchecked answers meet agree on one mark, which ends 48 hours after the latest of them, and at most a minute later', async () => {
    const names = sessionNames(ring(p1), ALICE.userKey);
    const next = random(89);
    const seen = { wrote: 0, kept: 0, lost: 0 };
    for (let i = 0; i < 100; i += 1) {
      const store = createMemoryStateStore();
      let now = T0;
      for (let j = 0; j < 20; j += 1) {
        // Each copy reads at its own time, before either of them writes.
        const reads: SessionRead[] = [];
        for (let copy = 0; copy < 2; copy += 1) reads.push(await read(store, names, (now += [0, 1, 20_000, 59_999, 60_000, 60_001, HOUR][Math.floor(next() * 7)]!)));
        for (let found of next() < 0.5 ? reads : reads.reverse()) {
          for (;;) {
            const { put } = joinSession(found, change({ unscreened: 'response_error' }));
            if ((await store.commit({ expect: found.versions, put })).ok) {
              seen[Object.keys(put).length === 0 ? 'kept' : 'wrote'] += 1;
              break;
            }
            seen.lost += 1;
            found = await read(store, names, now);
          }
        }
        const { until } = sessionView((await read(store, names, now)).record, now).unscreened[0]!;
        expect(until - now).toBeGreaterThanOrEqual(48 * HOUR);
        expect(until - now).toBeLessThanOrEqual(48 * HOUR + 60_000);
      }
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(200);
  });

  it('takes its time after the read, so a session that ends while it is read has ended', async () => {
    const store = createMemoryStateStore();
    const names = sessionNames(ring(p1), ALICE.userKey);
    await write(store, names);
    const end = T0 + SESSION_IDLE_MS + 60_000;
    let at = end;
    const slow: Pick<StateStore, 'getMany'> = {
      getMany: async (keys, opts) => {
        const found = await store.getMany(keys, opts);
        at = end + 1;
        return found;
      },
    };
    expect(await readSession(slow, names, { now: () => at })).toMatchObject({ now: end + 1, record: undefined });
  });

  it('a session that starts after one ended under the older key deletes it', async () => {
    const store = createMemoryStateStore();
    const names = sessionNames(later, ALICE.userKey, 'p1');
    await write(store, sessionNames(ring(p1), ALICE.userKey));
    const ended = await read(store, names, T0 + 30 * HOUR);
    expect(ended.record).toBeUndefined();
    expect(joinSession(ended, change()).put).toMatchObject({ [names.older!.key]: null });
  });

  it('after a change of the principal key: read under the older name, moved by the next write in one batch', async () => {
    const store = createMemoryStateStore();
    const names = sessionNames(later, ALICE.userKey, 'p1');
    await write(store, sessionNames(ring(p1), ALICE.userKey));
    const asked = vi.fn(store.getMany);
    const found = await read({ ...store, getMany: asked }, names);
    // Both names in one read, after a catch-up.
    expect(asked.mock.calls).toEqual([[[names.active.key, names.older!.key], { fresh: true }]]);
    expect(found.record).toMatchObject({ keyCheck: p1.checkValue, classes: ['pii'] });
    expect(found.versions).toEqual({ [names.active.key]: 0, [names.older!.key]: 1 });
    // Nothing new: it stays where it is.
    expect(joinSession(found, change()).put).toEqual({});
    const moved = joinSession(found, change({ tool: 'send_email' }));
    expect(moved.put).toEqual({ [names.active.key]: { ...found.record, keyCheck: p2.checkValue, tools: ['read_customer', 'send_email'] }, [names.older!.key]: null });
    // Another batch changed the older record meanwhile: nothing moves.
    await write(store, sessionNames(ring(p1), ALICE.userKey), { classes: ['card'] });
    expect(await store.commit({ expect: found.versions, put: moved.put })).toEqual({ ok: false, conflict: `version:${names.older!.key}` });
    await write(store, names, { tool: 'send_email' });
    const after = await read(store, names);
    expect(after.record).toMatchObject({ keyCheck: p2.checkValue, classes: ['card', 'pii'], tools: ['read_customer', 'send_email'] });
    expect(after.versions[names.older!.key]).toBe(0);
    // Nothing is deleted that isn't there.
    expect(Object.keys(joinSession(after, change({ tool: 'x' })).put)).toEqual([names.active.key]);
  });

  it('damage is said, not read around: another shape, another key, two live sessions', async () => {
    const names = sessionNames(later, ALICE.userKey, 'p1');
    const [active, older] = [run([{}], emptySession(p2.checkValue, T0)), run([{}], emptySession(p1.checkValue, T0))];
    const found = async (put: Record<string, unknown>, at = T0) => {
      const store = createMemoryStateStore();
      await store.commit({ put });
      const result = await readSession(store, names, clock(at));
      return result.kind === 'damaged' ? result.problem : result.record;
    };
    expect(await found({ [names.active.key]: { ...active, v: 1 } })).toBe('not_a_session');
    expect(await found({ [names.older!.key]: 'x' })).toBe('not_a_session');
    expect(await found({ [names.active.key]: older })).toBe('other_key');
    expect(await found({ [names.older!.key]: active })).toBe('other_key');
    expect(await found({ [names.active.key]: active, [names.older!.key]: older })).toBe('two_sessions');
    // An ended record with the wrong check value is damage too.
    expect(await found({ [names.active.key]: older }, T0 + 30 * HOUR)).toBe('other_key');
    // One of them ended: the live one counts, and a write deletes the other.
    const late = { ...active, startedAt: T0 + 30 * HOUR, lastActivity: T0 + 30 * HOUR };
    expect(await found({ [names.active.key]: late, [names.older!.key]: older }, T0 + 30 * HOUR)).toEqual(late);
  });

  it('every wrapper of the store hands getMany on, options and all', async () => {
    const answer = [{ version: 7, value: 1, queued: true }];
    const asked: unknown[] = [];
    const inner = { ...createMemoryStateStore(), getMany: async (...how: unknown[]) => (asked.push(how), answer) } as StateStore;
    const slot = { store: inner } as unknown as JournalSlot;
    const wrapped: StateStore[] = [
      mapEvidence(inner, (record) => record),
      withoutEvidence(inner),
      withUpstreamEvidence(inner, () => undefined),
      withEvidenceProfile(inner, 'minimal'),
      changingBatches(inner, (batch) => batch),
      createAnalyticsView().observe(inner),
      journalSlotStore(slot, createGateClock(), new EvidenceBuffer({ limitBytes: 1 << 30 })),
    ];
    for (const store of wrapped) expect(await store.getMany(['a', 'b'], { fresh: true })).toBe(answer);
    expect(asked).toEqual(wrapped.map(() => [['a', 'b'], { fresh: true }]));
  });

  it('on the journal: a queued session is said to be queued, odd names survive a compaction and a restart, and no file or line names the person', async () => {
    const home = await newHome();
    const keys: GateKeys = { content: ring(key('c1')), principal: ring(p1), request: ring(key('r1')) };
    const start = () => startGate(home, { keys });
    const names = sessionNames(keys.principal, ALICE.userKey);
    let g = await start();
    const first = await read(g.store, names);
    const scores = { ['__proto__']: 1, constructor: 2, '10': 3, '\u0001"é': 4 };
    const landed = g.store.commit({ expect: first.versions, put: joinSession(first, change({ scores })).put });
    const queued = await read(g.store, names);
    expect([first.queued, queued.queued]).toEqual([false, true]);
    expect(await landed).toEqual({ ok: true });
    expect((await read(g.store, names)).queued).toBe(false);
    expect(await g.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    await g.close();
    g = await start();
    const back = await read(g.store, names);
    expect(Object.entries(back.record!.scores).sort()).toEqual(Object.entries(scores).sort());
    await write(g.store, names, { tool: 'send_email', scores });
    const damaged = joinSession(back, change({ tool: 'x' })).record;
    await g.store.commit({ put: { [names.active.key]: { ...damaged, v: 9 } } });
    const told = await readSession(g.store, names, clock(T0));
    await g.close();
    const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));
    const written = files(home.root).map((file) => readFileSync(file, 'latin1')).join('\n') + home.logs.join('\n') + JSON.stringify(told);
    expect(written).toContain(names.active.key);
    for (const form of [ALICE.userKey, ...(['base64', 'base64url', 'hex'] as const).map((as) => Buffer.from(ALICE.userKey).toString(as).replace(/=+$/, ''))]) expect(written).not.toContain(form);
  });
});

describe('not in use', () => {
  /** An engine without an opinion and without the hook. */
  const engine: RiskEngine = {
    name: 'hooked',
    version: '1',
    evaluateCall: ({ decisionId, policyHash }) => ({ decisionId, policyHash, engine: { name: 'hooked', version: '1' }, outcome: 'allow', scores: {}, rulesFired: [] }),
  };
  const TOOL: BuildToolDefinition = { name: 'read_customer', description: 'Reads a customer', inputSchema: { type: 'object', properties: {} }, handler: async () => 'Ann' };
  const rulebook = { version: 1, planApproverRole: 'agent', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3_600 } }, tools: { read_customer: { needsPlan: false, sideEffects: 'none' } } };

  // Neither a rulebook without labels and session conditions nor an engine without the hook puts sessions in use.
  it.each([
    ['enforce', false],
    ['enforce', true],
    ['watch', false],
    ['watch', true],
  ] as const)('a served gate reads and writes no session: %s, with an engine: %s', { timeout: 30_000 }, async (mode, withEngine) => {
    const { root } = await newHome();
    const file = join(root, 'manifest.json');
    writeFileSync(file, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'no-session', generation: 1 }, hooks: withEngine ? { riskEngine: '1' } : {}, rulebook, tools: [manifestToolEntry(TOOL, 'local')] }), { mode: 0o600 });
    const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
    const config: MCPackConfig = {
      roles: { agent: { tools: '*' } },
      defaultRole: 'agent',
      keys: { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') },
      manifest: { file, hash: loadManifest(file).hash },
      journal: { dir: join(root, 'served'), fsyncProbe: 'off' },
      ...(withEngine ? { riskEngine: engine } : {}),
    };
    const input = { ...createBuildBackend([TOOL]), serverInfo: { name: 'no-session', version: '1' }, journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const }, evidenceIo: { log: () => undefined } };
    const started = await startAssembled(mode === 'enforce' ? assembleEnforcing(config, input) : assemble(config, input));
    try {
      const store = started.journal!.store()!;
      const reads = [vi.spyOn(store, 'getMany'), vi.spyOn(store, 'get')];
      for (let i = 0; i < 3; i += 1) {
        const answer = await started.gate.callTool(started.stdioPrincipal, 'read_customer', {}, new AbortController().signal);
        expect(answer).toEqual({ content: [{ type: 'text', text: 'Ann' }] });
      }
      await store.flush();
      const all: string[] = [];
      for await (const [at] of store.scan('')) all.push(at);
      expect(all.some((at) => at.startsWith('evidence/'))).toBe(true);
      expect([...all, ...reads.flatMap((spy) => spy.mock.calls.flatMap(([at]) => at))].filter((at) => at.startsWith(SESSION_PREFIX))).toEqual([]);
    } finally {
      await started.handle.destroy();
    }
    expect(readFileSync(join(root, 'served', 'journal'), 'latin1')).not.toContain(SESSION_PREFIX);
  });
});
