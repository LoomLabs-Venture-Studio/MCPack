/**
 * The model of the four guarantees (21C contracts §4): it reads the journal's file itself and says where what happened
 * breaks one. **It shares no code with `src/`** (`test/guarantees-1.test.ts` asserts it): the file's format, a session's
 * name, its end, its limits and the rules are written here again, from the signed text.
 *
 * Judged after the case, at each step's own place in the file. A place is a file, for the journal is replaced by a
 * compaction, and how many of its bytes an `fsync` had covered then: what a crash at that moment would have left.
 *
 * **Allowances.** Each stated limit has a name in {@link ALLOWANCES} and is counted each time it excuses something.
 */
import { createHmac } from 'node:crypto';
import { crc32 } from 'node:zlib';

// ── What the deployment's rules say ──
type Condition =
  | { readonly id: string; readonly arg: string; readonly op: 'eq'; readonly value: string }
  | { readonly id: string; readonly session: 'reached'; readonly dataClass: string }
  | { readonly id: string; readonly session: 'unscreened' };
interface Tool {
  readonly classes: readonly string[];
  readonly forbidden?: readonly string[];
  readonly denyIf: readonly Condition[];
  readonly holdIf: readonly Condition[];
  readonly sideEffects: 'none' | 'once';
}
const asked: Condition = { id: 'asked', arg: '/q', op: 'eq', value: 'hold' };
const reached = (dataClass: string): Condition => ({ id: `after-${dataClass}`, session: 'reached', dataClass });
const unscreened: Condition = { id: 'unsure', session: 'unscreened' };
export const TOOLS: Readonly<Record<string, Tool>> = {
  read_crm: { classes: ['customer'], denyIf: [], holdIf: [asked], sideEffects: 'none' },
  read_mail: { classes: ['mail', 'personal'], denyIf: [], holdIf: [], sideEffects: 'none' },
  audit: { classes: ['log'], forbidden: ['guest'], denyIf: [{ id: 'never', arg: '/q', op: 'eq', value: 'never' }], holdIf: [asked], sideEffects: 'none' },
  pay: { classes: ['money'], denyIf: [], holdIf: [asked, reached('money')], sideEffects: 'once' },
  send: { classes: [], denyIf: [], holdIf: [asked, reached('customer')], sideEffects: 'once' },
  wipe: { classes: [], denyIf: [unscreened], holdIf: [asked], sideEffects: 'once' },
  post: { classes: ['press'], denyIf: [reached('log')], holdIf: [asked, unscreened], sideEffects: 'once' },
};
/** The second configuration labels two tools anew, adds a rule, and takes a tool from a role. */
export const toolsOf = (config: number): Readonly<Record<string, Tool>> => config === 1 ? TOOLS : {
  ...TOOLS,
  read_mail: { ...TOOLS['read_mail']!, classes: ['mail', 'secret'] },
  send: { ...TOOLS['send']!, classes: ['sent'], denyIf: [reached('secret')] },
  post: { ...TOOLS['post']!, forbidden: ['agent'] },
};

// ── What happened (`guarantees-run.ts` notes it) ──
export interface Place {
  readonly file: number;
  readonly flushed: number;
  readonly size: number;
}
interface Noted {
  readonly step: number;
  readonly at: Place;
  readonly now: number;
}
type Why = 'begin' | 'compact' | 'crash' | 'reopen' | 'configure' | 'content key' | 'principal key' | 'clock reset' | 'sweep';
type Event = Noted &
  (
    | { readonly kind: 'ask'; readonly n: number; readonly who: number; readonly role: string; readonly tool: string; readonly args: Readonly<Record<string, unknown>>; readonly config: number; readonly of?: number }
    | { readonly kind: 'reply'; readonly n: number; readonly text: string }
    | { readonly kind: 'start'; readonly n: number; readonly run: number; readonly tool: string; readonly how: 'call' | 'run' }
    | { readonly kind: 'gave'; readonly run: number }
    | { readonly kind: 'asked'; readonly run: number }
    | { readonly kind: 'detected'; readonly run: number }
    | { readonly kind: 'decide'; readonly n: number; readonly of: number; readonly action: 'approve' | 'deny' | 'again' }
    | { readonly kind: 'decided'; readonly n: number; readonly of: number; readonly result: { readonly ok: boolean; readonly status?: string; readonly reason?: string; readonly refusal?: string } }
    | { readonly kind: 'limit'; readonly limit: string }
    | { readonly kind: 'clock'; readonly ms: number }
    | { readonly kind: 'moving'; readonly why: Why; readonly underWay?: number }
    | { readonly kind: 'moved'; readonly why: Why; readonly refused?: boolean }
    | { readonly kind: 'd9'; readonly on: boolean }
    | { readonly kind: 'threw'; readonly error: string }
    | { readonly kind: 'quiet' }
    /** A batch that had read a session lost to another that wrote it first. */
    | { readonly kind: 'lost' }
  );
export interface Happened {
  readonly events: Event[];
  /** The bytes of each file the journal was, in order. */
  readonly files: Buffer[];
  /** Each person's `userKey`. */
  readonly persons: string[];
  readonly principalKeys: { readonly id: string; readonly key: Uint8Array }[];
}

// ── The journal's file (19-FORMAT-DRAFT §2) ──
interface Batch {
  readonly end: number;
  readonly time: number;
  readonly records: readonly Record<string, unknown>[];
}
/** Every whole batch, up to the first bytes that aren't one. */
export function readJournal(bytes: Buffer): Batch[] {
  const out: Batch[] = [];
  for (let at = 0; at + 44 <= bytes.length && bytes.toString('latin1', at, at + 4) === 'MCJ1'; ) {
    const end = at + 44 + bytes.readUInt32LE(at + 24);
    if (end > bytes.length || crc32(bytes.subarray(at, at + 40)) !== bytes.readUInt32LE(at + 40) || crc32(bytes.subarray(at + 44, end)) !== bytes.readUInt32LE(at + 36)) break;
    const records: Record<string, unknown>[] = [];
    for (let frame = at + 44; frame < end; frame += 4 + bytes.readUInt32LE(frame)) records.push(JSON.parse(bytes.toString('utf8', frame + 4, frame + 4 + bytes.readUInt32LE(frame))));
    out.push({ end, time: Number(bytes.readBigUInt64LE(at + 28)), records });
    at = end;
  }
  return out;
}
/** `session/` and the HMAC of the person under the principal key (§2.3); the label goes first, with its length. */
export function sessionKey({ id, key }: Happened['principalKeys'][number], person: string): string {
  const label = Buffer.from('mcpack-session-v1');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(label.length);
  return `session/hmac-sha384:${id}:${createHmac('sha384', key).update(Buffer.concat([length, label, Buffer.from(person)])).digest('hex')}`;
}

// ── A session (§2.1 to §2.3) ──
interface Session {
  readonly startedAt: number;
  readonly lastActivity: number;
  readonly scores: Readonly<Record<string, number>>;
  readonly scoresFull: boolean;
  readonly tools: readonly string[];
  readonly toolsFull: boolean;
  readonly classes: readonly string[];
  readonly classesFull: boolean;
  readonly unscreened: Readonly<Record<string, number>>;
  readonly reset?: number;
}
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The most names of a kind and the bytes of their JSON. A score counts as the widest number, 24 characters. */
export const LIMITS = { tools: { names: 64, bytes: 6_144 }, classes: { names: 32, bytes: 2_304 }, scores: { names: 16, bytes: 3_072 } } as const;
type Kind = keyof typeof LIMITS;
const KINDS = ['tools', 'classes', 'scores'] as const;
const namesOf = (session: Session | undefined, kind: Kind): readonly string[] => session === undefined ? [] : kind === 'scores' ? Object.keys(session.scores) : session[kind];
/** Whether one more name would have had room. A set only grows, so a name that had none before has none now. */
function hasRoom(session: Session, kind: Kind, name: string): boolean {
  const names = [...namesOf(session, kind), name];
  const extra = kind === 'scores' ? 25 : 0;
  const bytes = 2 + names.length - 1 + names.reduce((sum, each) => sum + Buffer.byteLength(JSON.stringify(each)) + extra, 0);
  return names.length <= LIMITS[kind].names && bytes <= LIMITS[kind].bytes;
}
const ended = ({ lastActivity }: Session, now: number): boolean => now > lastActivity + DAY + MINUTE;

export const ALLOWANCES = {
  'a name under a full flag': '§2.3',
  'a dispatch that landed after its call was refused': '§2.4',
  'judged before a call at the same moment joined': 'contracts §3.6',
  "a run again that its own earlier run's class stops": 'contracts §3.6',
  'the clock jumped: the session ended while an answer or a start waited': '§6.4',
  'the clock jumped by more than a day during a check-back: old scores gone': '§6.4',
  "MCPack's own stored text joined at its hand-out": '§2.4, and the ruling on it',
} as const;
export type Allowance = keyof typeof ALLOWANCES;

export interface Verdict {
  /** `IV-<guarantee>: step <n>: what is wrong`. */
  readonly wrong: string[];
  readonly counts: Map<string, number>;
}
/** What the case was, as far as the model needs it. */
export interface Setting {
  readonly mode: 'enforce' | 'watch';
  readonly engine: 'hook' | 'plain' | 'none';
}
const last = <T>(all: readonly T[], test: (one: T) => boolean): T | undefined => all.filter(test).at(-1);
type Of<K extends Event['kind']> = Extract<Event, { kind: K }>;
interface Point {
  readonly file: number;
  readonly end: number;
  /** Its place among the file's records. */
  readonly seq: number;
  readonly time: number;
  readonly session: Session | undefined;
  readonly records: Batch['records'];
}
interface Judged {
  readonly outcome: 'allow' | 'hold' | 'deny';
  /** The rules that hold it. */
  readonly holds: string;
  /** Refused by a hard rule, not by the engine. */
  readonly hard: boolean;
}

export function judge(happened: Happened, { mode, engine }: Setting): Verdict {
  const { events, persons, principalKeys } = happened;
  const wrong: string[] = [];
  const counts = new Map<string, number>();
  const count = (what: string): void => void counts.set(what, (counts.get(what) ?? 0) + 1);
  const allow = (what: Allowance): void => count(`allowance: ${what}`);
  const say = (guarantee: 1 | 2 | 3 | 4, step: number, what: string): void => void wrong.push(`IV-${guarantee}: step ${step}: ${what}`);

  // ── Every state of each person's session, file by file ──
  const nameOf = new Map(persons.flatMap((person, who) => principalKeys.map((key) => [sessionKey(key, person), who] as const)));
  const files = happened.files.map(readJournal);
  /** By person: the points at which the record was written, in the order of the files. */
  const history: Point[][] = persons.map(() => []);
  const evidence: { readonly file: number; readonly batch: Batch; readonly seq: number; readonly record: Record<string, unknown> }[] = [];
  const seenEvidence = new Set<string>();
  for (const [file, batches] of files.entries()) {
    const live = persons.map(() => new Map<string, Session>());
    let seq = 0;
    for (const batch of batches) {
      for (const record of batch.records) {
        seq += 1;
        if (record['kind'] === 'evidence') {
          const at = `${(record['record'] as { decisionId?: string }).decisionId}/${(record['record'] as { phase?: string }).phase}`;
          if (!seenEvidence.has(at)) evidence.push({ file, batch, seq, record: record['record'] as Record<string, unknown> });
          seenEvidence.add(at);
        }
        const key = String(record['key']);
        if (record['kind'] !== 'state' || !key.startsWith('session/')) continue;
        const who = nameOf.get(key);
        if (who === undefined) { say(4, -1, `a session under a name nobody has: ${key}`); continue; }
        const session = (record['value'] ?? undefined) as Session | undefined;
        const names = live[who]!;
        const was = names.get(key);
        if (session === undefined) names.delete(key);
        else names.set(key, session);
        const point = { file, end: batch.end, seq, time: batch.time, session, records: batch.records };
        // A deletion under an older key's name: the session moved in the same batch, or that one had ended and the person has another.
        const moved = session === undefined && batch.records.some((other) => other['value'] != null && other['key'] !== key && nameOf.get(String(other['key'])) === who);
        if (session !== undefined || (!moved && names.size === 0)) history[who]!.push(point);
        else if (!moved && was !== undefined && !ended(was, batch.time)) say(4, -1, `person ${who}'s live session was deleted under an older name`);
      }
      for (const [who, names] of live.entries()) if ([...names.values()].filter((session) => !ended(session, batch.time)).length > 1) say(4, -1, `person ${who} has two live sessions`);
    }
  }
  /** The person's points in one file, up to a number of its bytes. */
  const upTo = (who: number, file: number, bytes: number): Point[] => history[who]!.filter((point) => point.file === file && point.end <= bytes);
  const stateAt = (who: number, { file, flushed }: Place): Session | undefined => upTo(who, file, flushed).at(-1)?.session;
  /** The person's sessions from the beginning of the file at one event to what was flushed at another. */
  const during = (who: number, from: Event, to: Event): Session[] =>
    history[who]!.flatMap(({ file, end, session }) => (session !== undefined && file >= from.at.file && (file < to.at.file || (file === to.at.file && end <= to.at.flushed)) ? [session] : []));

  // ── The calls and the runs ──
  const of = <K extends Event['kind']>(kind: K): Of<K>[] => events.filter((event): event is Of<K> => event.kind === kind);
  const asks = new Map(of('ask').map((ask) => [ask.n, ask]));
  const replies = new Map(of('reply').map((reply) => [reply.n, reply]));
  const starts = of('start');
  const run = new Map(starts.map((start) => [start.run, start]));
  const indexOf = new Map(events.map((event, i) => [event, i]));
  const between = <K extends Event['kind']>(kind: K, from: Event, to: Event | undefined): Of<K>[] => {
    const last = to === undefined ? events.length : indexOf.get(to)!;
    return events.slice(indexOf.get(from)! + 1, last).filter((event): event is Of<K> => event.kind === kind);
  };
  /** D9 was on from one event to another: whatever was dispatched in between, it had to refuse. */
  const d9During = (from: Event, to: Event): boolean => last(of('d9'), (event) => indexOf.get(event)! < indexOf.get(from)!)?.on === true && between('d9', from, to).length === 0;
  const configAt = (event: Event): number => 1 + (events.slice(0, indexOf.get(event)!).filter((e) => e.kind === 'moved' && e.why === 'configure').length % 2);

  /** The person's states up to the one before a dispatch's own join. The join comes first in its commit, then its evidence: that of its hold, too. */
  const beforeDispatch = (who: number, { file, batch, seq, record }: (typeof evidence)[number]): Point[] => {
    const points = history[who]!.filter((point) => point.file === file && point.seq < seq);
    const own = points.at(-1);
    const joined = own !== undefined && own.records === batch.records && !evidence.some((other) => other.file === file && other.seq > own.seq && other.seq < seq && (record['holdId'] == null || other.record['holdId'] !== record['holdId']));
    return joined ? points.slice(0, -1) : points;
  };

  /** What the detector found in a run's answer, from the call's own script; undefined when nobody asked it. */
  const foundIn = (number: number): { readonly scores: Readonly<Record<string, number>>; readonly mark?: string } | undefined => {
    const start = run.get(number)!;
    const question = of('asked').find((event) => event.run === number);
    if (question === undefined) return mode === 'watch' ? { scores: {}, mark: 'response_skipped' } : undefined;
    const answer = of('detected').find((event) => event.run === number);
    if (answer === undefined || between('limit', question, answer).some(({ limit }) => limit === 'detector')) return { scores: {}, mark: 'response_timeout' };
    const script = String(asks.get(start.n)!.args['d'] ?? '{}');
    if (script === 'throws') return { scores: {}, mark: 'response_error' };
    const given = Object.entries(JSON.parse(script) as Record<string, number | string>);
    // One bad score makes the whole output malformed: none of it counts.
    return given.every(([, score]) => typeof score === 'number' && score >= 0) ? { scores: Object.fromEntries(given as [string, number][]) } : { scores: {}, mark: 'response_error' };
  };

  // ── The rules (§3.1, §4.1), on one state at one time ──
  const judgeCall = (ask: Of<'ask'>, config: number, stored: Session | undefined, now: number): Judged => {
    const session = stored === undefined || ended(stored, now) ? undefined : stored;
    const rule = toolsOf(config)[ask.tool]!;
    const hits = (condition: Condition): boolean =>
      'arg' in condition ? ask.args[condition.arg.slice(1)] === condition.value
      : condition.session === 'reached' ? session !== undefined && (session.classesFull || session.classes.includes(condition.dataClass))
      : Object.values(session?.unscreened ?? {}).some((until) => until > now);
    const says = engine === 'none' ? 'allow' : String(ask.args['e'] ?? 'allow');
    const hard = rule.forbidden?.includes(ask.role) === true || rule.denyIf.some(hits);
    const holds = [...rule.holdIf.filter(hits).map(({ id }) => id), ...(says.startsWith('hold') ? [says] : [])].sort().join();
    // An allow with a critical hit is a deny, and so is an engine that throws; a hold with one stays a hold.
    const denied = hard || ['deny', 'allow!', 'throws'].includes(says);
    return { outcome: denied ? 'deny' : holds === '' ? 'allow' : 'hold', holds, hard };
  };
  /** Every state a decision between two events may have seen: what was on disk at the first, and all that came until all was quiet after the second. */
  const window = (who: number, from: Event, to: Event | undefined): (Session | undefined)[] => {
    const rest = events.slice(to === undefined ? events.length : indexOf.get(to)!).find((event) => event.kind === 'quiet' || event.kind === 'moving') ?? events.at(-1)!;
    const later = history[who]!.filter(({ file, end }) => (file > from.at.file || (file === from.at.file && end > from.at.flushed)) && (file < rest.at.file || (file === rest.at.file && end <= rest.at.size)));
    return [stateAt(who, from.at), ...later.map(({ session }) => session)];
  };

  // ── Guarantees 1 and 4: from each state to the next ──
  const given = persons.map((_, who) => {
    const all = new Map<string, Set<number>>();
    for (const { run: number } of of('asked')) if (asks.get(run.get(number)!.n)!.who === who) for (const [name, score] of Object.entries(foundIn(number)!.scores)) (all.get(name) ?? all.set(name, new Set()).get(name)!).add(score);
    return all;
  });
  /** What the case began with. */
  const first = events.find((event) => event.kind === 'moved');
  const begun = persons.map((_, who) => (first === undefined ? undefined : stateAt(who, first.at)));
  const grows = (who: number, before: Session | undefined, after: Session | undefined, time: number, step: number): void => {
    if (before === undefined) return;
    if (after === undefined || after.startedAt > before.startedAt) {
      const at = after?.startedAt ?? time;
      if (!ended(before, at) || (after === undefined && before.reset === at)) say(4, step, `person ${who}'s session was ${after === undefined ? 'deleted' : 'begun anew'} ${(at - before.lastActivity) / HOUR} hours after its last activity`);
      return;
    }
    for (const kind of KINDS) {
      const guarantee = kind === 'scores' ? 1 : 4;
      const lost = namesOf(before, kind).filter((name) => !namesOf(after, kind).includes(name));
      if (lost.length > 0) say(guarantee, step, `person ${who} lost ${kind} ${lost.join()}`);
      if (before[`${kind}Full`] && !after[`${kind}Full`]) say(guarantee, step, `person ${who}'s ${kind}Full went back`);
    }
    for (const [name, score] of Object.entries(before.scores)) if ((after.scores[name] ?? score) < score) say(1, step, `person ${who}'s score ${name} fell from ${score} to ${after.scores[name]}`);
    if (after.lastActivity < before.lastActivity && after.reset === before.reset && after.reset === undefined) say(4, step, `person ${who}'s last activity went back`);
  };
  const moves = of('moved');
  for (const [who, points] of history.entries()) {
    let before: Session | undefined;
    let file = 0;
    /** What each file began with. */
    let began: Session | undefined;
    for (const [i, point] of points.entries()) {
      const step = moves.find(({ at }) => at.file > point.file || (at.file === point.file && at.size >= point.end))?.step ?? -1;
      if (point.file !== file) {
        // A crash leaves a copy of the old file; a compaction begins with what was live.
        const move = moves.find(({ at }) => at.file === point.file);
        // One that was left out has ended: checked below.
        if (move?.why === 'crash') before = began;
        else if (move !== undefined && stateAt(who, move.at) === undefined) before = undefined;
        file = point.file;
        began = before;
      }
      grows(who, before, point.session, point.time, step);
      if (i > 0 || point.file > 0) {
        const about = point.records.flatMap(({ kind, record }) => (kind === 'evidence' ? [record as Record<string, unknown>] : []));
        const isNew = (kind: Kind): string[] => namesOf(point.session, kind).filter((name) => !namesOf(before === undefined || ended(before, point.session!.startedAt) ? undefined : before, kind).includes(name));
        const joined = about.filter(({ tool }) => tool !== undefined).map(({ tool }) => String(tool)).concat(begun[who]?.tools ?? []);
        const classes = joined.flatMap((tool) => [...(toolsOf(1)[tool]?.classes ?? []), ...(toolsOf(2)[tool]?.classes ?? [])]).concat(begun[who]?.classes ?? []);
        const odd = [...isNew('tools').filter((name) => !joined.includes(name)), ...isNew('classes').filter((name) => !classes.includes(name))];
        if (odd.length > 0) say(4, step, `${odd.join()} joined person ${who}'s session with no dispatch, answer or hand-out of it`);
        for (const [name, score] of Object.entries(point.session?.scores ?? {})) if (before?.scores[name] !== score && begun[who]?.scores[name] !== score && !(given[who]!.get(name)?.has(score) ?? false)) say(1, step, `person ${who}'s score ${name} became ${score}, which no valid answer of the detector gave`);
      }
      before = point.session;
    }
  }
  // What a compaction, a start or a sweep left out isn't in the file: compared at the first place after it.
  for (const moved of moves) {
    const from = last(events.slice(0, indexOf.get(moved)!), (event) => event.kind === 'moving' || event.kind === 'quiet');
    if (from === undefined) continue;
    for (const who of persons.keys()) {
      const before = stateAt(who, moved.why === 'crash' ? from.at : { ...from.at, flushed: from.at.size });
      if (before !== undefined && !ended(before, from.now) && ended(before, from.now + HOUR)) count(`last hour of a session: ${moved.why}`);
      grows(who, before, stateAt(who, moved.at), Math.max(from.now, moved.now), moved.step);
    }
  }

  /** The names of `need` that are neither in the session nor excused by the flag of what didn't fit. */
  interface Need {
    readonly tools: readonly string[];
    readonly classes: readonly string[];
    readonly scores?: Readonly<Record<string, number>>;
    readonly mark?: { readonly reason: string; readonly until: number } | undefined;
  }
  const lacks = (session: Session | undefined, need: Need, excused: (kind: Kind) => void = () => undefined): { readonly guarantee: 1 | 4; readonly what: string }[] => {
    if (session === undefined) return [{ guarantee: 4, what: 'the person has no session' }];
    const above = Object.entries(need.scores ?? {}).filter(([, score]) => score > 0);
    const out: { guarantee: 1 | 4; what: string }[] = [];
    for (const kind of KINDS) {
      for (const name of kind === 'scores' ? above.map(([each]) => each) : need[kind]) {
        if (namesOf(session, kind).includes(name)) continue;
        if (session[`${kind}Full`] && !hasRoom(session, kind, name)) excused(kind);
        else out.push({ guarantee: kind === 'scores' ? 1 : 4, what: `${name} isn't in ${kind}, ${session[`${kind}Full`] ? 'though it had room' : 'and no flag says so'}` });
      }
    }
    for (const [name, score] of above) if ((session.scores[name] ?? score) < score) out.push({ guarantee: 1, what: `score ${name} is ${session.scores[name]}, not ${score}` });
    if (need.mark !== undefined && (session.unscreened[need.mark.reason] ?? 0) < need.mark.until) out.push({ guarantee: 1, what: `no mark ${need.mark.reason}` });
    return out;
  };
  /**
   * What the file had flushed at a start or an answer covers it: the person's session has what it needs. `since` is when
   * the wait for the disk can have begun: activity then is at most `within` and a minute old. If that session has ended
   * by now, with or without a new one after it, only the clock did it while the wait lasted: a stated limit. A compaction
   * since then has left it out of the new file: it is looked for in the one before, too.
   */
  const covered = (who: number, event: Event, since: Event, within: number, need: Need, missing: (what: string, guarantee: 1 | 4) => void): void => {
    const recent = (session: Session): boolean => session.lastActivity + within + MINUTE >= since.now;
    const now = stateAt(who, event.at);
    const lacking = lacks(now, need, (kind) => {
      allow('a name under a full flag');
      count(`no room for one of ${kind}: by ${namesOf(now, kind).length < LIMITS[kind].names ? 'bytes' : 'number'}`);
    });
    if (lacking.length === 0 && recent(now!) && !ended(now!, event.now)) return;
    if (during(who, since, event).some((session) => ended(session, event.now) && recent(session) && lacks(session, need).length === 0)) return allow('the clock jumped: the session ended while an answer or a start waited');
    if (lacking.length === 0) missing(`the session's last activity is ${(since.now - now!.lastActivity) / HOUR} hours old`, 4);
    for (const { guarantee, what } of lacking) missing(what, guarantee);
  };

  /** The approval, or the operator's run again, under way at a start or at a time in the file. */
  const approvalOf = (n: number, at: Event | undefined): Event | undefined => of('decide').find((event) => {
    const end = of('decided').find((decided) => decided.n === event.n);
    return event.of === n && event.action !== 'deny' && at !== undefined && indexOf.get(event)! < indexOf.get(at)! && (end === undefined || indexOf.get(end)! > indexOf.get(at)!);
  });

  // ── Guarantee 4, and 3 for a run that D9 refuses: each start ──
  const authorized = evidence.filter(({ record }) => record['phase'] === 'authorized');
  const heldRules = new Map(evidence.filter(({ record }) => record['phase'] === 'held').map(({ record }) => [Number((record['args'] as { n?: number })?.n), record]));
  for (const start of starts) {
    const ask = asks.get(start.n)!;
    const missing = (what: string, guarantee: 1 | 4): void => say(guarantee, start.step, `${start.tool} started (call ${start.n}): ${what}`);
    const asker = start.how === 'call' ? ask : approvalOf(start.n, start)!;
    count(start.how === 'call' ? 'tool started by a call' : 'tool started by an approval');
    if (start.how === 'run' && d9During(asker, start)) say(3, start.step, `the run of call ${ask.n} (${ask.tool}) started, though D9 refuses it`);
    covered(ask.who, start, asker, 0, { tools: [start.tool], classes: toolsOf(configAt(start))[start.tool]!.classes }, missing);
  }
  // A dispatch in the file whose tool never ran.
  for (const { record, file, batch } of authorized) {
    const n = Number((record['args'] as { n?: number })?.n);
    const ask = asks.get(n);
    if (ask === undefined || record['holdId'] != null || starts.some((start) => start.n === n && start.how === 'call')) continue;
    const reply = replies.get(n);
    const late = between('limit', ask, reply).some(({ limit }) => limit === 'durable');
    const crashed = reply === undefined && events.some((event) => event.kind === 'moving' && event.why === 'crash' && indexOf.get(event)! > indexOf.get(ask)!);
    if (!late && !crashed) say(4, ask.step, `call ${n} was authorized in file ${file} at ${batch.end}, and never ran`);
    else allow('a dispatch that landed after its call was refused');
  }

  // ── Guarantees 1 and 4: each answer somebody got ──
  for (const reply of replies.values()) {
    const ask = asks.get(reply.n)!;
    const number = Number(/^data (\d+)/.exec(reply.text)?.[1] ?? 0);
    const back = ask.of !== undefined;
    if (number === 0) {
      if (back && /^(Failed: the tool did not answer|Not run)/.test(reply.text)) allow("MCPack's own stored text joined at its hand-out");
      continue;
    }
    count(back ? 'stored answer handed out' : 'answer of a call');
    const start = run.get(number)!;
    const gave = of('gave').find((event) => event.run === number)!;
    const missing = (what: string, guarantee: 1 | 4): void => say(guarantee, reply.step, `answer ${number} of ${start.tool} (call ${reply.n}) was given: ${what}`);
    const need: Need = { tools: [start.tool], classes: toolsOf(configAt(back ? reply : start))[start.tool]!.classes };
    const found = engine === 'hook' ? foundIn(number) : { scores: {} };
    if (found === undefined) missing('the detector was never asked', 1);
    // Since when the answer can have waited: the check-back, or the end of its check. A detector may end long after its time,
    // so that is its end or its time limit, whichever came first.
    const question = of('asked').find((event) => event.run === number);
    const checked = question && events.slice(indexOf.get(question)!, indexOf.get(reply)!).find((event) => (event.kind === 'detected' && event.run === number) || (event.kind === 'limit' && event.limit === 'detector'));
    const since = back ? ask : checked ?? gave;
    // A mark lasts 48 hours from its answer, or from the time that a clock reset went back to (§6.4): an answer handed out
    // later may have none.
    const until = Math.min(gave.now, ...between('moved', gave, reply).filter(({ why }) => why === 'clock reset').map(({ now }) => now)) + 2 * DAY;
    const all: Need = { ...need, scores: found?.scores ?? {}, mark: found?.mark === undefined || until <= reply.now ? undefined : { reason: found.mark, until } };
    const state = stateAt(ask.who, reply.at);
    // The old session, which had what the check found, ended while the check-back was under way: the new one has the tool alone.
    const old = last(during(ask.who, ask, reply), ({ startedAt }) => startedAt < (state?.startedAt ?? 0));
    const hadIt = old !== undefined && !ended(old, ask.now) && lacks(old, all).length === 0;
    if (back && reply.now - ask.now > DAY && state !== undefined && state.startedAt > ask.now && lacks(state, all).length > 0 && lacks(state, need).length === 0 && hadIt) {
      allow('the clock jumped by more than a day during a check-back: old scores gone');
      continue;
    }
    covered(ask.who, reply, since, back ? 0 : HOUR, all, missing);
  }

  // ── Guarantees 2 and 3: each call's outcome ──
  /** Why MCPack refused a call, as its record says. A hold that had ended before its record was written isn't told. */
  const ruleOf = (reply: Of<'reply'> | undefined): string =>
    String(evidence.find(({ record }) => record['phase'] === 'denied' && reply?.text.includes(String(record['decisionId'])))?.record['rulesFired']);
  for (const ask of asks.values()) {
    if (ask.of !== undefined) continue;
    const reply = replies.get(ask.n);
    const start = starts.find((event) => event.n === ask.n && event.how === 'call');
    const until = start ?? reply;
    if (until === undefined) continue;
    // What a call that ran may have been judged on ends before its own join; else it ends when all was quiet.
    const batch = start === undefined ? undefined : authorized.find(({ record: r }) => r['holdId'] == null && (r['args'] as { n?: number })?.n === ask.n);
    const own = batch === undefined ? undefined : beforeDispatch(ask.who, batch);
    const states = own === undefined ? window(ask.who, ask, until)
      : [stateAt(ask.who, ask.at), ...own.filter(({ file, end }) => file > ask.at.file || end > ask.at.flushed).map(({ session }) => session)];
    const possible = states.flatMap((state) => [ask.now, until.now].map((now) => judgeCall(ask, ask.config, state, now)));
    const can = (outcome: Judged['outcome']): boolean => possible.some((judged) => judged.outcome === outcome);
    const forbidden = toolsOf(ask.config)[ask.tool]!.forbidden?.includes(ask.role) === true;
    const refusedBy = forbidden ? 'forbiddenFor' : d9During(ask, until) ? 'D9' : undefined;
    const kind = start !== undefined ? 'allow' : /"status":\s*"held"/.test(reply!.text) ? 'hold' : 'deny';
    if (start !== undefined && refusedBy !== undefined) { say(3, start.step, `call ${ask.n} of ${ask.tool} ran, though ${refusedBy} refuses it`); continue; }
    let said: Judged['outcome'] = kind;
    if (mode === 'watch') {
      const record = batch?.record;
      if (kind === 'hold') say(2, reply!.step, `call ${ask.n} was held in watch mode`);
      if (start === undefined || record === undefined) said = 'deny';
      else said = (record['wouldBe'] as { outcome: 'hold' | 'deny' } | undefined)?.outcome ?? 'allow';
    }
    count(`decided: ${said}`);
    // Refused although its parts let it run or hold it: only for a reason of its own, which makes nothing less strict.
    const excused = refusedBy !== undefined || between('limit', ask, until).some(({ limit }) => limit === 'durable') || between('d9', ask, until).length > 0 || (can('hold') && ruleOf(reply) === 'hold.store_refused' && until.now > ask.now);
    if (can(said)) {
      if (own !== undefined && !possible.slice(-2).some((judged) => judged.outcome === said)) allow('judged before a call at the same moment joined');
      if (mode === 'watch' && start === undefined && !excused) say(2, ask.step, `call ${ask.n} was refused in watch mode`);
      continue;
    }
    if (said === 'deny' && start === undefined && excused) continue;
    const must = possible[0]!;
    say(must.outcome === 'deny' && must.hard ? 3 : 2, until.step, `call ${ask.n} of ${ask.tool} is "${said}", and its parts say "${must.outcome}" (${JSON.stringify(ask.args)}; ${ruleOf(reply)})`);
  }

  // ── Guarantees 2 and 3: each run on approval, on the very state before its batch ──
  const approvedBy = (n: number): string => ((heldRules.get(n)?.['rulesFired'] as readonly string[] | undefined) ?? []).join();
  for (const dispatch of authorized) {
    const { record, file, batch } = dispatch;
    if (record['holdId'] == null) continue;
    const ask = asks.get(Number((record['args'] as { n?: number })?.n))!;
    // The start of this very batch: the first with it flushed.
    const start = starts.find((event) => event.n === ask.n && event.how === 'run' && event.at.file === file && event.at.flushed >= batch.end);
    const step = start?.step ?? ask.step;
    const asker = approvalOf(ask.n, start) ?? ask;
    const before = beforeDispatch(ask.who, dispatch).at(-1)?.session;
    const judged = [batch.time, asker.now].map((now) => judgeCall(ask, configAt(asker), before, now));
    count('run judged on the state before its batch');
    if (judged.every(({ outcome }) => outcome === 'deny')) say(judged[0]!.hard ? 3 : 2, step, `the run of call ${ask.n} (${ask.tool}) started, and its parts say "deny"`);
    else if (!judged.some(({ outcome, holds }) => outcome === 'allow' || (outcome === 'hold' && holds === judgedHolds(ask, approvedBy(ask.n))))) say(2, step, `the run of call ${ask.n} (${ask.tool}) started, held by ${judged[0]!.holds}, and the person approved ${approvedBy(ask.n)}`);
  }
  function judgedHolds(ask: Of<'ask'>, fired: string): string {
    const says = String(ask.args['e'] ?? 'allow');
    return [...fired.split(',').filter((id) => id !== '' && !id.startsWith('e.')), ...(engine !== 'none' && says.startsWith('hold') ? [says] : [])].sort().join();
  }
  for (const decided of of('decided')) {
    const asker = of('decide').find((event) => event.n === decided.n)!;
    if (decided.result.status !== 'refused' && decided.result.refusal !== 'rules_changed') continue;
    // Asked again, an ended approval answers what ended it.
    if (of('decided').some((other) => other.of === decided.of && other.result.status === 'refused' && other.n < decided.n)) continue;
    const ask = asks.get(decided.of)!;
    const possible = window(ask.who, asker, decided).flatMap((state) => [asker.now, decided.now].map((now) => ({ state, judged: judgeCall(ask, configAt(asker), state, now) })));
    const right = possible.filter(({ judged: { outcome, holds } }) => outcome === 'deny' || (outcome === 'hold' && holds !== judgedHolds(ask, approvedBy(ask.n))));
    count('approval ended by the rules');
    if (right.length === 0 && decided.result.refusal === 'rules_changed') say(2, decided.step, `the approval of call ${ask.n} ended by the rules, and none had changed`);
    const own = toolsOf(configAt(asker))[ask.tool]!.classes;
    if (asker.action === 'again' && right.length > 0 && right.every(({ state }) => judgeCall(ask, configAt(asker), { ...state!, classes: state!.classes.filter((name) => !own.includes(name)) }, asker.now).outcome !== 'deny')) allow("a run again that its own earlier run's class stops");
  }
  for (const event of of('threw')) say(4, event.step, event.error);
  for (const { run: number } of of('asked')) {
    const script = String(asks.get(run.get(number)!.n)!.args['d'] ?? '{}');
    const found = foundIn(number)!;
    if (Object.values(found.scores).filter((score) => score > 0).length > LIMITS.scores.names) count('step: detector finds more scores than a session keeps');
    count(`step: detector finds ${found.mark === 'response_timeout' ? 'too late' : script === 'throws' ? 'throws' : script.includes('NaN') ? 'a score that is no number' : script.includes(':-') ? 'a negative score' : Object.values(found.scores).some((score) => score > 0) ? 'scores' : 'nothing'}`);
  }
  overlaps(happened, count);
  return { wrong, counts };
}

/** How often each kind of step and each kind of overlap occurred. */
function overlaps({ events }: Happened, count: (what: string) => void): void {
  const asks = new Map(events.flatMap((event) => (event.kind === 'ask' ? [[event.n, event] as const] : [])));
  type Open = { readonly n: number; readonly who: number; readonly what: 'call' | 'check-back' | 'approval'; tool: boolean };
  const open = new Map<number, Open>();
  /** Runs on approval, from their approval to the end of their answer's settlement. */
  const runs = new Map<number, Open>();
  const meet = (one: Open): void => {
    for (const other of [...open.values(), ...runs.values()]) if (other.who === one.who && other.n !== one.n) count(`overlap: ${[one.what, other.what].sort().join(' and ')}`);
  };
  let d9 = false;
  for (const event of events) {
    if (event.kind === 'ask') {
      const one: Open = { n: event.n, who: event.who, what: event.of === undefined ? 'call' : 'check-back', tool: false };
      count(`step: ${one.what}`);
      if (event.args['e'] !== undefined) count(`step: engine says ${String(event.args['e'])}`);
      if (event.role === 'guest') count('step: call of the second agent');
      meet(one);
      open.set(event.n, one);
    } else if (event.kind === 'decide') {
      const one: Open = { n: event.n, who: asks.get(event.of)!.who, what: 'approval', tool: false };
      count(`step: ${event.action}`);
      if (event.action !== 'deny') meet(one);
      if (event.action !== 'deny' && d9) count(`step: ${event.action} while D9 is on`);
      open.set(event.n, one);
    } else if (event.kind === 'reply' || event.kind === 'decided') open.delete(event.n);
    else if (event.kind === 'start' && event.how === 'run') runs.set(event.run, { n: -event.run, who: asks.get(event.n)!.who, what: 'approval', tool: true });
    else if (event.kind === 'gave') runs.delete(event.run);
    else if (event.kind === 'clock') {
      count(`step: clock ${event.ms > 2 * DAY ? 'past 48 hours' : event.ms > DAY ? 'past 24 hours' : event.ms > HOUR ? 'past 1 hour' : 'a little'}`);
      if (open.size + runs.size > 0) count('overlap: clock and a call or a run');
    } else if (event.kind === 'moving') {
      if (event.why === 'compact' && open.size + runs.size > 0) count('overlap: compaction and a call or a run');
      if (event.why === 'crash' && (event.underWay ?? 0) > 0) count('overlap: crash and a call or a run');
      if (event.why === 'crash') { open.clear(); runs.clear(); }
    } else if (event.kind === 'moved' && event.why !== 'begin') count(`step: ${event.why}${event.refused === true ? ', refused at first' : ''}`);
    else if (event.kind === 'limit') {
      count(`step: time out, ${event.limit}`);
      if (event.limit === 'durable' && [...open.values()].some(({ what }) => what === 'check-back')) count('step: time out, durable, of a check-back');
    } else if (event.kind === 'd9') {
      count('step: d9');
      d9 = event.on;
    }
    else if (event.kind === 'lost') count('overlap: a write lost to another of the same session');
    else if (event.kind === 'quiet') runs.clear();
  }
}
