/**
 * A person's session record: its shape, its merge, its limits, when it ends, and the view an engine gets (21C contracts
 * §2.1 to §2.3). Pure functions; `store.ts` reads and writes the record.
 *
 * **What doesn't depend on the order of changes,** nor on how they are grouped or repeated, for changes between which
 * the session doesn't end:
 * - `startedAt`, `lastActivity` and each mark's end (what is stored of these two may be up to a minute behind,
 *   {@link worthWriting}), and all three `full` flags;
 * - the names, while every name of a kind fits; and the score of every name that is kept.
 *
 * **What does:** which names are kept once a kind is full. Then a name that isn't there reads as "unknown", so the
 * rulebook's session conditions, which hold on a full set, decide the same in every order.
 *
 * Two things make the flags and the scores independent of the order:
 * - a name that didn't fit never fits later: what is kept only grows, and a name's size never changes. So a score counts
 *   at the widest a number can be ({@link SCORE_BYTES}), and raising one never needs room;
 * - a change is merged uncut: every score a detector gave is there, so none of a kept name is missed.
 *
 * @since v2.0 (Phase 21)
 */
import { SESSION_IDLE_MS } from '../contracts.js';
import type { SessionView, UnscreenedReason } from '../contracts.js';

/** Activity is written only when the stored time is older than this, so a session may last this much longer. */
export const ACTIVITY_SLACK_MS = 60_000;

/** How long a mark lasts at least after the latest answer of its reason that wasn't checked: 48 hours. */
export const MARK_MS = 172_800_000;

/**
 * What a mark's end is rounded up by. The end is written again only when it would gain more than this, so a mark lasts at
 * most this much longer, and never shorter. Otherwise each unchecked answer would change the session, and a run on
 * approval, whose start needs the session its checks read, would lose to every one of them while a detector fails.
 */
export const MARK_SLACK_MS = 60_000;

/** The most names of a kind, and their share of the record: UTF-8 bytes of the kind's JSON, brackets and commas included. */
export interface NameLimit {
  readonly names: number;
  readonly bytes: number;
}

/** 2.x may raise these, never lower them. */
export const SESSION_LIMITS = Object.freeze({
  tools: Object.freeze({ names: 64, bytes: 6_144 }),
  classes: Object.freeze({ names: 32, bytes: 2_304 }),
  scores: Object.freeze({ names: 16, bytes: 3_072 }),
});

/** The widest JSON of a finite number above 0, such as 0.0000012345678901234567: what each score counts as. */
export const SCORE_BYTES = 24;

/** The stored record. Times are gate time in whole ms; `tools` and `classes` are sorted, without repeats. */
export interface SessionRecord {
  readonly v: 0;
  /** The check value of the principal key the record's name is made with: the same key ID with other bytes is another key. */
  readonly keyCheck: string;
  readonly startedAt: number;
  readonly lastActivity: number;
  readonly scores: Readonly<Record<string, number>>;
  readonly scoresFull: boolean;
  readonly tools: readonly string[];
  readonly toolsFull: boolean;
  readonly classes: readonly string[];
  readonly classesFull: boolean;
  /** Each reason's end. */
  readonly unscreened: Readonly<Record<string, number>>;
  /** The high-water mark of the clock reset that lowered this record; a change keeps it. */
  readonly reset?: number;
}

/** What one dispatch, settlement or hand-out adds to a session. */
export interface SessionChange {
  readonly tool: string;
  /** The tool's data classes. */
  readonly classes: readonly string[];
  /** All the scores the hook gave, uncut: finite numbers of at least 0. */
  readonly scores?: Readonly<Record<string, number>>;
  /** Why the answer wasn't checked. */
  readonly unscreened?: UnscreenedReason;
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** A frozen object without a prototype, its names sorted, so that no name (`constructor`, `__proto__`) reads as another thing. */
function byName(entries: Iterable<readonly [string, number]>): Readonly<Record<string, number>> {
  const out: Record<string, number> = Object.create(null);
  for (const [name, value] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1))) out[name] = value;
  return Object.freeze(out);
}

/** The last instant at which a session is live, if nothing else happens in it. */
export function sessionEndsAt(record: Pick<SessionRecord, 'lastActivity'>): number {
  return record.lastActivity + SESSION_IDLE_MS + ACTIVITY_SLACK_MS;
}

/**
 * The one definition of "ended", for the pipeline, the sweep, compaction and the clock reset (§2.1).
 *
 * @since v2.0 (Phase 21)
 */
export function sessionEnded(record: Pick<SessionRecord, 'lastActivity'>, now: number): boolean {
  return now > sessionEndsAt(record);
}

/** A session that starts at `at`, with nothing in it. */
export function emptySession(keyCheck: string, at: number): SessionRecord {
  return Object.freeze({
    v: 0,
    keyCheck,
    startedAt: at,
    lastActivity: at,
    scores: byName([]),
    scoresFull: false,
    tools: Object.freeze([]),
    toolsFull: false,
    classes: Object.freeze([]),
    classesFull: false,
    unscreened: byName([]),
  });
}

/** `kept` with those of `names` that fit, taken in the order given; `kept` itself when none is added. */
function joinNames(kept: readonly string[], names: readonly string[], limit: NameLimit): { readonly names: readonly string[]; readonly missed: boolean } {
  const joining = names.filter((name) => !kept.includes(name));
  if (joining.length === 0) return { names: kept, missed: false };
  const all = new Set(kept);
  let bytes = jsonBytes(kept);
  let missed = false;
  for (const name of joining) {
    if (all.has(name)) continue;
    const more = jsonBytes(name) + (all.size === 0 ? 0 : 1);
    if (all.size < limit.names && bytes + more <= limit.bytes) {
      all.add(name);
      bytes += more;
    } else {
      missed = true;
    }
  }
  return { names: all.size === kept.length ? kept : Object.freeze([...all].sort()), missed };
}

/** Every kept name raised first; then new names above 0, the highest score first, equal ones by name. `kept` itself when nothing changes. */
function joinScores(kept: SessionRecord['scores'], scores: Readonly<Record<string, number>>): { readonly scores: SessionRecord['scores']; readonly missed: boolean } {
  const all = new Map(Object.entries(kept));
  const joining: (readonly [string, number])[] = [];
  let changed = false;
  for (const [name, score] of Object.entries(scores)) {
    const had = all.get(name);
    if (had === undefined) {
      if (score > 0) joining.push([name, score]);
    } else if (score > had) {
      all.set(name, score);
      changed = true;
    }
  }
  const entryBytes = (name: string): number => jsonBytes(name) + 1 + SCORE_BYTES;
  let bytes = 2 + Math.max(0, all.size - 1);
  for (const name of all.keys()) bytes += entryBytes(name);
  let missed = false;
  for (const [name, score] of joining.sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))) {
    const more = entryBytes(name) + (all.size === 0 ? 0 : 1);
    if (all.size < SESSION_LIMITS.scores.names && bytes + more <= SESSION_LIMITS.scores.bytes) {
      all.set(name, score);
      bytes += more;
      changed = true;
    } else {
      missed = true;
    }
  }
  return { scores: changed ? byName(all) : kept, missed };
}

/**
 * `record` after `change` at gate time `at`. Nothing is ever taken out: a name that doesn't fit sets its `full` flag.
 * A part that doesn't change stays the same object ({@link worthWriting} compares them). Whether the session had ended
 * is the caller's question ({@link sessionEnded}): then `record` is an {@link emptySession}.
 *
 * @since v2.0 (Phase 21)
 */
export function mergeSession(record: SessionRecord, change: SessionChange, at: number): SessionRecord {
  const tools = joinNames(record.tools, [change.tool], SESSION_LIMITS.tools);
  const classes = joinNames(record.classes, [...change.classes].sort(), SESSION_LIMITS.classes);
  const scores = joinScores(record.scores, change.scores ?? {});
  const marks = new Map(Object.entries(record.unscreened));
  const until = at + MARK_MS + MARK_SLACK_MS;
  const marked = change.unscreened !== undefined && until > (marks.get(change.unscreened) ?? 0);
  if (marked) marks.set(change.unscreened, until);
  return Object.freeze({
    ...record,
    startedAt: Math.min(record.startedAt, at),
    lastActivity: Math.max(record.lastActivity, at),
    scores: scores.scores,
    scoresFull: record.scoresFull || scores.missed,
    tools: tools.names,
    toolsFull: record.toolsFull || tools.missed,
    classes: classes.names,
    classesFull: record.classesFull || classes.missed,
    unscreened: marked ? byName(marks) : record.unscreened,
  });
}

/**
 * Whether `after`, which {@link mergeSession} made from the stored `before`, has to be written: anything is new, the
 * stored activity is more than a minute old, or a mark's end gains more than a minute. A mark that isn't written has at
 * least {@link MARK_MS} left as it is stored.
 *
 * @since v2.0 (Phase 21)
 */
export function worthWriting(before: SessionRecord, after: SessionRecord): boolean {
  const { lastActivity: stored, unscreened, ...was } = before;
  const { lastActivity, unscreened: marks, ...is } = after;
  const ends = new Map(Object.entries(unscreened));
  return (
    lastActivity - stored > ACTIVITY_SLACK_MS ||
    Object.entries(marks).some(([reason, until]) => until - (ends.get(reason) ?? 0) > MARK_SLACK_MS) ||
    (Object.keys(is) as (keyof typeof is)[]).some((part) => is[part] !== was[part])
  );
}

/** An operator's clock reset: `mark`, the old high-water mark, and `to`, the time of the request. */
export interface ClockLowering {
  readonly mark: number;
  readonly to: number;
}

/**
 * A session after a clock reset (§6.4): null when it had ended at the old mark. In any other one no time stays later
 * than the request allows, a mark that had ended is gone, and `reset` names the old mark. One that this reset has
 * lowered already only looks ended at the old mark, and so do its marks: it is lowered again when a later request has an
 * earlier time, and else returned as it is. A mark is lowered to {@link MARK_MS} after the request, without the slack: no
 * answer before the reset needs more, and the next one writes a later end.
 *
 * @since v2.0 (Phase 21)
 */
export function lowerSession(record: SessionRecord, { mark, to }: ClockLowering): SessionRecord | null {
  const again = record.reset === mark;
  const marks = Object.entries(record.unscreened);
  if (again && record.lastActivity <= to && marks.every(([, until]) => until <= to + MARK_MS)) return record;
  if (!again && sessionEnded(record, mark)) return null;
  return Object.freeze({
    ...record,
    startedAt: Math.min(record.startedAt, to),
    lastActivity: Math.min(record.lastActivity, to),
    unscreened: byName(marks.filter(([, until]) => again || until > mark).map(([reason, until]) => [reason, Math.min(until, to + MARK_MS)] as const)),
    reset: mark,
  });
}

const FIELDS = Object.keys(emptySession('', 0)).length;
const CHECK_VALUE = /^[A-Za-z0-9_-]{22}$/;

const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isSortedNames = (value: unknown): boolean =>
  Array.isArray(value) && value.every((name, i) => typeof name === 'string' && (i === 0 || (value[i - 1] as string) < name));
const isNumbers = (value: unknown, allowed: (n: unknown) => boolean): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(allowed);

/**
 * A stored value as a session record, or undefined when it isn't exactly what {@link mergeSession} writes: the journal is
 * damaged then. A record without tools has `toolsFull`: every change has a tool. More names than this version keeps, and
 * a reason it doesn't know, are fine: 2.x may add them. A mark's end isn't checked against {@link MARK_MS}, which 2.x may change.
 *
 * @since v2.0 (Phase 21)
 */
export function parseSession(value: unknown): SessionRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const r = value as Readonly<Record<string, unknown>>;
  // Each field is checked below, so the right number of them means no other.
  const sound =
    Object.keys(r).length === FIELDS + (Object.hasOwn(r, 'reset') ? 1 : 0) &&
    r['v'] === 0 &&
    typeof r['keyCheck'] === 'string' &&
    CHECK_VALUE.test(r['keyCheck']) &&
    isTime(r['startedAt']) &&
    isTime(r['lastActivity']) &&
    r['startedAt'] <= r['lastActivity'] &&
    (!Object.hasOwn(r, 'reset') || isTime(r['reset'])) &&
    [r['scoresFull'], r['toolsFull'], r['classesFull']].every((flag) => typeof flag === 'boolean') &&
    isSortedNames(r['tools']) &&
    ((r['tools'] as readonly string[]).length > 0 || r['toolsFull'] === true) &&
    isSortedNames(r['classes']) &&
    isNumbers(r['scores'], (n) => Number.isFinite(n) && (n as number) > 0) &&
    isNumbers(r['unscreened'], isTime);
  return sound ? (value as SessionRecord) : undefined;
}

/**
 * What an engine and the rulebook's conditions see at `now`, frozen at every depth. Without a record, a session that
 * would start now: `CallContext.session` is absent only when the deployment uses no sessions.
 *
 * @since v2.0 (Phase 21)
 */
export function sessionView(record: SessionRecord | undefined, now: number): SessionView {
  const { startedAt, scores, scoresFull, tools, toolsFull, classes, classesFull, unscreened } = record ?? emptySession('', now);
  return Object.freeze({
    startedAt,
    scores: byName(Object.entries(scores)),
    scoresFull,
    tools: Object.freeze([...tools]),
    toolsFull,
    dataClasses: Object.freeze([...classes]),
    dataClassesFull: classesFull,
    unscreened: Object.freeze(
      Object.entries(unscreened)
        .filter(([, until]) => until > now)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([reason, until]) => Object.freeze({ reason, until })),
    ),
  });
}
