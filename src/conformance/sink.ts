/**
 * The evidence-sink checks of the conformance suite (contracts draft §2.2,
 * §3.3, §3.4): I1–I6, O1–O4, S1–S3, B1 and B2.
 *
 * They judge with core's own code (D-20-05): the records come from core's
 * journal chain (`sampleEvidenceRecords`' generator), read-back order is
 * judged by `verifyEvidenceChain`, records are compared in core's canonical
 * JSON, and B1 runs core's real drain and buffer over an in-memory journal
 * stand-in.
 *
 * - Each check opens fresh storage, named `<check>-<8 random hex digits>`,
 *   and the suite calls `close()` on every sink it opened. I4 opens four
 *   instances over one storage, two of them open at once; I6 opens two.
 * - Where §3.4 says "raw answer", the sink's own `ackedThroughSeq` is
 *   judged, before core would clamp it.
 * - Each write's signal aborts past `sinkTimeoutMs`, as the drain's does
 *   (S1 and S2 abort theirs sooner), so a sink that waits on its storage
 *   until the signal aborts is judged as core would run it.
 * - Every call to the sink or a hook is bounded: three times `sinkTimeoutMs`.
 *   One that doesn't settle is a stall. The check that met it stops and is
 *   `skip`, the later checks are `skip` too, and B2 fails: a stalled sink
 *   costs one bound, not one per check.
 * - Messages are fixed texts with counts, indexes and evidenceSeqs. They
 *   never quote a record, an error, or anything a sink or hook returned but
 *   a whole number.
 *
 * What it can't prove (§3.6):
 * - ordering and "held once" are only as strong as the author's `readBack`;
 * - every instance runs in the caller's process, so a race between processes
 *   is out of its reach;
 * - it checks read-back after a reopen, not durability across a power loss:
 *   it can't prove a sink syncs before acknowledging.
 *
 * @since v2.0 (Phase 20)
 */
import { randomBytes } from 'node:crypto';
import { canonicalise } from '../canonical.js';
import type { EvidenceWireRecord } from '../contracts.js';
import { DRAIN_BATCH_BYTES } from '../evidence/drain.js';
import { DEFAULT_BUFFER_LIMIT_BYTES, DEFAULT_SINK_TIMEOUT_MS, readEvidenceConfig } from '../evidence/sink.js';
import type { EvidenceSink } from '../evidence/sink.js';
import { verifyEvidenceChain } from '../evidence/verify.js';
import type { EvidenceRecord } from '../state/store.js';
import { integerOption, labelOption, readOptionsRecord, seedOption } from './contexts.js';
import { chainSample, SETTING, withProbePhase } from './records.js';
import { roundMs, runChecks } from './report.js';
import type { CheckOutcome, CheckSpec, ConformanceProperty, ConformanceReport } from './report.js';
import { startStandInDrain } from './stand-in.js';

// ── Options (draft §3.3) ─────────────────────────────────────────────────────

/**
 * Storage the suite names (`[a-z0-9-]{1,32}`). The same `storage` must reach
 * the same data, through a new instance each call.
 *
 * @since v2.0 (Phase 20)
 */
export interface SinkPlace {
  readonly storage: string;
}

/**
 * Opens a sink over the storage named. The suite calls it once for each
 * instance it needs, sometimes twice with the same `storage` (I4).
 *
 * @since v2.0 (Phase 20)
 */
export type SinkOpener = (place: SinkPlace) => EvidenceSink | Promise<EvidenceSink>;

/**
 * `checkEvidenceSink`'s options (docs/contracts.md §14.3).
 *
 * @since v2.0 (Phase 20)
 */
export interface EvidenceSinkCheckOptions {
  /** Required: what the storage holds, in its order. */
  readonly readBack: (place: SinkPlace) => Promise<readonly unknown[]>;
  /** Make the storage fail and recover. Needed by S3 (else ok is false); B1 then also runs with its first two writes failing. */
  readonly fault?: (place: SinkPlace) => { down(): void | Promise<void>; up(): void | Promise<void> };
  /** B1; default 3 MiB (above two batches); 2 MiB–512 MiB. */
  readonly backlogBytes?: number;
  /** B2's bound; default 10,000, as core's; 100–600,000. */
  readonly sinkTimeoutMs?: number;
  readonly seed?: number;
  readonly label?: string;
}

type SinkFault = ReturnType<NonNullable<EvidenceSinkCheckOptions['fault']>>;

const MIB = 1_048_576;
const DEFAULT_BACKLOG_BYTES = 3 * MIB;
/** How many records I1–I5, O1–O3 and S1–S3 write. */
const RECORDS = 24;
/** O1–O3 write in batches of this many. */
const BATCH = 5;
/** O4's records: its probes are those at evidenceSeq 10, 20, 30 and 40. */
const UNKNOWN_RECORDS = 44;
/** Where O4's batches end, so that a probe is last (10), first (20), in the middle (30) and alone (40) in its batch. */
const UNKNOWN_BATCH_ENDS: readonly number[] = [5, 10, 15, 19, 24, 27, 32, 37, 39, 40, UNKNOWN_RECORDS];
/** O1–O3's batch ends. */
const BATCH_ENDS: readonly number[] = Array.from({ length: Math.ceil(RECORDS / BATCH) }, (_, b) => Math.min(RECORDS, (b + 1) * BATCH));
/** I5's writes, as evidenceSeq ranges: new, overlapping, stale, new. */
const I5_WRITES: readonly (readonly [number, number])[] = [[1, 4], [3, 9], [1, 2], [10, 16]];
/** O2: how far ts goes back at the middle record. */
const STEP_BACK_MS = 60_000;
/** How often B1 looks at the acknowledgement. */
const POLL_MS = 10;
/** B1: how long past a stall's bound the acknowledgement may stand still. */
const STILL_MARGIN_MS = 1_000;

const OPENER_THREW = 'the opener threw or rejected';
const NOT_A_SINK = 'the opener returned something that is not an EvidenceSink';
const NO_FAULT = 'not run: options.fault was not given (a hook that takes the storage down and up)';
const SLOWER = 'A slower sink never drains, and D9 would refuse gated calls';
const NAME_REFUSED = "the sink's name isn't a string of 1 to 128 characters: core refuses such a sink as config.evidence.sink at startup";

/** 5000 → "5,000", without the locale. */
const grouped = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

// ── The run ──────────────────────────────────────────────────────────────────

/** Timings of B1's writes, for B2. */
interface Timed {
  readonly started: number;
  /** How long the sink took to settle; undefined while it hasn't. */
  ms: number | undefined;
  /** When the drain aborted it before it settled (its timeout, or the end of B1). */
  abortedAt: number | undefined;
  /** Aborted before it settled while B1 still ran: only the drain's timeout does that. */
  timedOut: boolean;
}

interface Suite {
  readonly open: SinkOpener;
  readonly readBack: EvidenceSinkCheckOptions['readBack'];
  readonly fault: EvidenceSinkCheckOptions['fault'];
  readonly sinkTimeoutMs: number;
  /** The bound on every call: three times sinkTimeoutMs. */
  readonly patienceMs: number;
  readonly backlogBytes: number;
  readonly seed: number;
  /** What didn't settle in time, once something hasn't. */
  stall: string | undefined;
  /** The first sink's name. */
  name: string | undefined;
  /** B1's writes, timed (the two failing first writes left out). */
  timing: { readonly writes: Timed[]; readonly records: number; readonly bytes: number; drained: boolean } | undefined;
}

/** Thrown inside a check when a call didn't settle in time (`suite.stall` says what). */
class Stalled extends Error {}

type Settled<T> = { readonly state: 'value'; readonly value: T } | { readonly state: 'threw' } | { readonly state: 'late' };

/**
 * Call `call` now (synchronously) and wait at most the suite's bound for it.
 * Past the bound, `suite.stall` names `what`. Never throws.
 */
async function settle<T>(suite: Suite, what: string, call: () => T | PromiseLike<T>): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => resolve({ state: 'late' }), suite.patienceMs);
  });
  let answered: Promise<Settled<T>>;
  try {
    answered = Promise.resolve(call()).then(
      (value): Settled<T> => ({ state: 'value', value }),
      (): Settled<T> => ({ state: 'threw' }),
    );
  } catch {
    answered = Promise.resolve({ state: 'threw' });
  }
  try {
    const settled = await Promise.race([answered, late]);
    if (settled.state === 'late') suite.stall ??= `${what} didn't settle within ${grouped(suite.patienceMs)} ms`;
    return settled;
  } finally {
    clearTimeout(timer);
  }
}

type Written = { readonly threw: true } | { readonly threw: false; readonly answer: number | undefined };

/** The sink's raw answer: its `ackedThroughSeq` when that is a whole number. */
function answerOf(value: unknown): number | undefined {
  try {
    const answer: unknown = (value as { ackedThroughSeq?: unknown }).ackedThroughSeq;
    return typeof answer === 'number' && Number.isSafeInteger(answer) ? answer : undefined;
  } catch {
    return undefined;
  }
}

function isSink(value: unknown): value is EvidenceSink {
  try {
    return typeof value === 'object' && value !== null && typeof (value as EvidenceSink).write === 'function' && typeof (value as EvidenceSink).close === 'function';
  } catch {
    return false;
  }
}

function nameOf(sink: EvidenceSink): string {
  try {
    const name: unknown = sink.name;
    if (typeof name === 'string') return name;
  } catch {
    // Unreadable: as not a string.
  }
  return 'a sink whose name is not a string';
}

/** Whether core's startup check (`readEvidenceConfig`) takes a sink with `sink`'s name as `config.evidence.sink`. */
function nameTaken(sink: EvidenceSink): boolean {
  try {
    const name: unknown = sink.name;
    readEvidenceConfig({ sink: { name, destination: 'conformance:name-check', write: () => Promise.reject(new Error('unused')), close: () => Promise.resolve() } }, true);
    return true;
  } catch {
    return false;
  }
}

function hasDownUp(value: unknown): value is SinkFault {
  try {
    return typeof value === 'object' && value !== null && typeof (value as SinkFault).down === 'function' && typeof (value as SinkFault).up === 'function';
  } catch {
    return false;
  }
}

/** One check's storage, and the sinks it opened. */
class CheckRun {
  readonly place: SinkPlace;
  readonly #opened: { readonly sink: EvidenceSink; closed: boolean }[] = [];

  constructor(
    readonly suite: Suite,
    id: string,
  ) {
    this.place = Object.freeze({ storage: `${id.toLowerCase()}-${randomBytes(4).toString('hex')}` });
  }

  /** A bounded call; one that doesn't settle stops the check. */
  async call<T>(what: string, fn: () => T | PromiseLike<T>): Promise<{ readonly threw: true } | { readonly threw: false; readonly value: T }> {
    const settled = await settle(this.suite, what, fn);
    if (settled.state === 'late') throw new Stalled();
    return settled.state === 'threw' ? { threw: true } : { threw: false, value: settled.value };
  }

  /** A new instance over this check's storage, or why there is none. */
  async open(): Promise<EvidenceSink | string> {
    const opened = await this.call('the opener', () => this.suite.open(this.place));
    if (opened.threw) return OPENER_THREW;
    const sink = opened.value;
    if (!isSink(sink)) return NOT_A_SINK;
    this.#opened.push({ sink, closed: false });
    this.suite.name ??= nameOf(sink);
    return sink;
  }

  /** Close one instance (its rejection is not judged). Each check closes an instance once. */
  async close(sink: EvidenceSink): Promise<void> {
    this.#opened.find((e) => e.sink === sink)!.closed = true;
    await this.call('close', () => sink.close());
  }

  /** Close every instance still open; never throws. After a stall, close is called but not waited for. */
  async closeAll(): Promise<void> {
    for (const entry of this.#opened) {
      if (entry.closed) continue;
      entry.closed = true;
      if (this.suite.stall !== undefined) {
        void Promise.resolve()
          .then(() => entry.sink.close())
          .catch(() => undefined);
        continue;
      }
      await settle(this.suite, 'close', () => entry.sink.close());
    }
  }

  /**
   * Write a copy of `records` (a plain array, as the drain sends it) under
   * `signal`; by default one that aborts past sinkTimeoutMs, as the drain's
   * does. The call is made before this returns.
   */
  async write(sink: EvidenceSink, records: readonly EvidenceWireRecord[], signal?: AbortSignal): Promise<Written> {
    const own = new AbortController();
    const timer = setTimeout(() => own.abort(new Error('MCPack: the conformance suite timed this write out, as the drain would.')), this.suite.sinkTimeoutMs);
    try {
      const written = await this.call('a write', () => sink.write(records.slice(), signal ?? own.signal));
      return written.threw ? written : { threw: false, answer: answerOf(written.value) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** What the storage holds, or why it can't be read. */
  async readBack(): Promise<readonly unknown[] | string> {
    const read = await this.call('readBack', () => this.suite.readBack(this.place));
    if (read.threw) return 'readBack rejected';
    if (!Array.isArray(read.value)) return 'readBack did not return an array';
    return Array.from(read.value as readonly unknown[]);
  }

  /** The fault hooks for this storage, or why there are none. */
  faultHooks(): SinkFault | string {
    let hooks: unknown;
    try {
      hooks = this.suite.fault!(this.place);
    } catch {
      return 'the fault hook threw';
    }
    return hasDownUp(hooks) ? hooks : 'the fault hook returned no { down, up }';
  }
}

/** A check body run on fresh storage: closes what it opened, and turns a stall into the fixed skips. */
function guarded(suite: Suite, id: string, body: (run: CheckRun) => Promise<CheckOutcome>): () => Promise<CheckOutcome> {
  return async () => {
    if (suite.stall !== undefined) return { status: 'skip', message: `not run: ${suite.stall} (see B2)` };
    const run = new CheckRun(suite, id);
    let outcome: CheckOutcome | undefined;
    let error: { readonly thrown: unknown } | undefined;
    try {
      outcome = await body(run);
    } catch (thrown: unknown) {
      if (!(thrown instanceof Stalled)) error = { thrown };
    }
    await run.closeAll();
    if (error !== undefined) throw error.thrown;
    if (suite.stall !== undefined) return { status: 'skip', message: `not run to the end: ${suite.stall} (see B2)` };
    return outcome!;
  };
}

// ── Judging ──────────────────────────────────────────────────────────────────

/** How many items failed a test, and the first of them (the lowest), with its note. */
class Tally {
  count = 0;
  first: number | undefined;
  note: string | undefined;

  add(n: number, note?: string): void {
    this.count += 1;
    if (this.first === undefined || n < this.first) {
      this.first = n;
      this.note = note;
    }
  }
}

const failed = (message: string): CheckOutcome => ({ status: 'fail', message });

/** Every message given, joined; undefined for none. */
function joined(...messages: (string | undefined)[]): string | undefined {
  const found = messages.filter((m): m is string => m !== undefined);
  return found.length === 0 ? undefined : found.join('; ');
}

/** Pass, or fail with every message given. */
function verdict(...messages: (string | undefined)[]): CheckOutcome {
  const message = joined(...messages);
  return message === undefined ? { status: 'pass' } : { status: 'fail', message };
}

/** Records evidenceSeq `from` to `to` (the samples' records are 1..n in order). */
const span = (records: readonly EvidenceWireRecord[], from: number, to: number): readonly EvidenceWireRecord[] => records.slice(from - 1, to);

/** A read-back value's evidenceSeq, when it is a record with a whole one. */
function seqOf(item: unknown): number | undefined {
  try {
    if (typeof item !== 'object' || item === null) return undefined;
    const seq: unknown = (item as { evidenceSeq?: unknown }).evidenceSeq;
    return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 1 ? seq : undefined;
  } catch {
    return undefined;
  }
}

/** Core's canonical JSON, or undefined for a value it can't write (never equal to a record's). */
function canonical(value: unknown): string | undefined {
  try {
    return canonicalise(value, { undefinedMembers: 'omit' });
  } catch {
    return undefined;
  }
}

/** The highest evidenceSeq among read-back values; 0 for none. */
const highest = (items: readonly unknown[]): number => items.reduce<number>((top, item) => Math.max(top, seqOf(item) ?? 0), 0);

/** The highest n with evidenceSeq 1..n all among read-back values (what an acknowledgement of n claims); 0 for none. */
function through(items: readonly unknown[]): number {
  const held = new Set<number>();
  for (const item of items) {
    const seq = seqOf(item);
    if (seq !== undefined) held.add(seq);
  }
  let n = 0;
  while (held.has(n + 1)) n += 1;
  return n;
}

/** `<what> answered <n>, not <expected>`, or undefined when it answered `expected`. */
function answered(written: Written, expected: number, what: string): string | undefined {
  if (written.threw) return `${what} rejected`;
  if (written.answer === expected) return undefined;
  const said = written.answer === undefined ? 'without a whole-number ackedThroughSeq' : String(written.answer);
  return `${what} answered ${said}, not ${expected}`;
}

/**
 * Each of `written` (evidenceSeq 1..n) held exactly once, and nothing else;
 * with `compare`, each also canonically equal to what was written (nothing
 * torn or changed). Order is O1's and O2's concern, not this one's.
 */
function heldOnce(items: readonly unknown[], written: readonly EvidenceWireRecord[], compare = false): string | undefined {
  const n = written.length;
  const times = new Map<number, number>();
  let notRecords = 0;
  const never = new Tally();
  const changed = new Tally();
  for (const item of items) {
    const seq = seqOf(item);
    if (seq === undefined) {
      notRecords += 1;
      continue;
    }
    if (seq > n) {
      never.add(seq);
      continue;
    }
    times.set(seq, (times.get(seq) ?? 0) + 1);
    if (compare && canonical(item) !== canonical(written[seq - 1])) changed.add(seq);
  }
  const missing = new Tally();
  const twice = new Tally();
  for (let seq = 1; seq <= n; seq += 1) {
    const held = times.get(seq) ?? 0;
    if (held === 0) missing.add(seq);
    else if (held > 1) twice.add(seq);
  }
  return joined(
    notRecords === 0 ? undefined : `readBack holds ${plural(notRecords, 'value that is not a record', 'values that are not records')}`,
    missing.count === 0 ? undefined : `${missing.count} of ${n} records are missing from readBack; first: evidenceSeq ${missing.first}`,
    twice.count === 0 ? undefined : `${plural(twice.count, 'record is', 'records are')} held more than once; first: evidenceSeq ${twice.first}`,
    never.count === 0 ? undefined : `readBack holds ${plural(never.count, 'record that was', 'records that were')} never written; first: evidenceSeq ${never.first}`,
    changed.count === 0 ? undefined : `${changed.count} of ${n} records were read back changed; first: evidenceSeq ${changed.first}`,
  );
}

/** Exactly evidenceSeq 1..n, in that order. */
function inOrder(items: readonly unknown[], n: number): string | undefined {
  for (let i = 0; i < Math.max(n, items.length); i += 1) {
    const seq = i < items.length ? seqOf(items[i]) : undefined;
    if (seq === i + 1 && i < n) continue;
    const holds = i >= items.length ? 'nothing' : seq === undefined ? 'a value that is not a record' : `evidenceSeq ${seq}`;
    return `readBack is not evidenceSeq 1..${n} in order: index ${i} holds ${holds}`;
  }
  return undefined;
}

/** `verifyEvidenceChain` with the samples' setting; the problem code, never its message (it may quote key IDs). */
function chained(items: readonly unknown[]): string | undefined {
  const verified = verifyEvidenceChain(items, { setting: SETTING });
  return verified.ok ? undefined : `readBack fails verifyEvidenceChain at index ${verified.index} (${verified.problem})`;
}

/**
 * `written` (evidenceSeq 1..n) read back exactly as the sink was given it
 * (docs/contracts.md §9.4 rule 4), after replays and overlaps too: each record
 * once and unchanged, in evidenceSeq order, and passing verifyEvidenceChain.
 * The first of those that fails is reported.
 */
function exactly(items: readonly unknown[], written: readonly EvidenceWireRecord[]): string | undefined {
  return heldOnce(items, written, true) ?? inOrder(items, written.length) ?? chained(items);
}

// ── The checks (draft §3.4) ──────────────────────────────────────────────────

/** I1: the same batch twice; both raw answers are its last evidenceSeq. */
async function sameTwice(run: CheckRun, records: readonly EvidenceWireRecord[]): Promise<CheckOutcome> {
  const sink = await run.open();
  if (typeof sink === 'string') return failed(sink);
  const batch = span(records, 1, 8);
  const first = await run.write(sink, batch);
  const again = await run.write(sink, batch);
  return verdict(answered(first, 8, 'the first write'), answered(again, 8, 'the same batch sent again'));
}

/** I2 (an overlapping batch) and I3 (a stale one): the raw answer is the highest held. */
async function twoWrites(run: CheckRun, records: readonly EvidenceWireRecord[], firstTo: number, second: readonly [number, number], what: string): Promise<CheckOutcome> {
  const sink = await run.open();
  if (typeof sink === 'string') return failed(sink);
  const first = await run.write(sink, span(records, 1, firstTo));
  const next = await run.write(sink, span(records, ...second));
  const top = Math.max(firstTo, second[1]);
  return verdict(answered(first, firstTo, 'the first write'), answered(next, top, what));
}

/**
 * I4's writes by two instances open at once (each copy of a deployment opens
 * its own, and the drain moves between them), one after the other: which
 * instance, the range, and the raw answer, the highest evidenceSeq the storage
 * then holds.
 */
const I4_TOGETHER: readonly (readonly [0 | 1, number, number, number, string])[] = [
  [0, 9, 14, 14, 'the first of two open instances, writing first'],
  [1, 9, 18, 18, 'the second, overlapping it'],
  [0, 13, 20, 20, 'the first again, overlapping what the second wrote'],
  [1, 1, 20, 20, 'the second, replaying everything'],
];

/**
 * I4's writes by the same two instances started at the same moment, as a copy
 * whose write outlives its shutdown's bound runs beside the one that took the
 * drain over (docs/contracts.md §15.1 step 8): both ranges reach past what is
 * held (20), so a sink that reads what it holds and then appends, in two
 * steps, stores 21..24 twice.
 */
const I4_AT_ONCE: readonly (readonly [0 | 1, number, number, number, string])[] = [
  [0, 17, 24, 24, 'the first, started at the same moment as the second'],
  [1, 19, 24, 24, 'the second, started at the same moment as the first'],
];

/** I4's last writes, in turn again: replays of what both hold. */
const I4_AFTER: readonly (readonly [0 | 1, number, number, number, string])[] = [
  [0, 9, 24, 24, 'the first, replaying after the overlap'],
  [1, 21, 24, 24, 'the second, replaying the last batch'],
];

/**
 * I4: a new instance over the same storage answers as I1–I3; so do two
 * instances opened before either writes, with overlapping writes and replays
 * interleaved between them and neither closed in between, and with writes
 * that start at the same moment (`Promise.all`), which a sink that reads what
 * it holds and then appends, in two steps, stores twice. readBack holds each
 * evidenceSeq once, exactly as written and in order, after the first two
 * instances and again at the end.
 */
async function newInstance(run: CheckRun, records: readonly EvidenceWireRecord[]): Promise<CheckOutcome> {
  const a = await run.open();
  if (typeof a === 'string') return failed(a);
  const first = await run.write(a, span(records, 1, 8));
  await run.close(a);
  const b = await run.open();
  if (typeof b === 'string') return failed(b);
  const replay = await run.write(b, span(records, 1, 8));
  const overlap = await run.write(b, span(records, 5, 12));
  const stale = await run.write(b, span(records, 3, 6));
  await run.close(b);
  // Read back here too: a later replay of everything in order can put records a stale batch moved back in place.
  const middle = await run.readBack();
  const together: EvidenceSink[] = [];
  for (let i = 0; i < 2; i += 1) {
    const sink = await run.open();
    if (typeof sink === 'string') return failed(sink);
    together.push(sink);
  }
  const answers: (string | undefined)[] = [];
  const writeBy = (who: 0 | 1, from: number, to: number): Promise<Written> => run.write(together[who]!, span(records, from, to));
  for (const [who, from, to, expected, what] of I4_TOGETHER) answers.push(answered(await writeBy(who, from, to), expected, what));
  const atOnce = await Promise.all(I4_AT_ONCE.map(([who, from, to]) => writeBy(who, from, to)));
  I4_AT_ONCE.forEach(([, , , expected, what], i) => answers.push(answered(atOnce[i]!, expected, what)));
  for (const [who, from, to, expected, what] of I4_AFTER) answers.push(answered(await writeBy(who, from, to), expected, what));
  for (const sink of together) await run.close(sink);
  const back = await run.readBack();
  return verdict(
    answered(first, 8, "the first instance's write"),
    answered(replay, 8, 'on a new instance, the replay'),
    answered(overlap, 12, 'the overlapping batch'),
    answered(stale, 12, 'the stale batch'),
    ...answers,
    // The first read-back that fails is reported.
    (typeof middle === 'string' ? middle : exactly(middle, span(records, 1, 12))) ?? (typeof back === 'string' ? back : exactly(back, span(records, 1, 24))),
  );
}

/**
 * I5: every raw answer is a whole number, and none is above what readBack
 * shows held, read after each write with the instance still open: the highest
 * evidenceSeq held with every one before it, since an acknowledgement of n
 * says 1..n are held (docs/contracts.md §9.4 rules 1 and 2).
 */
async function neverAhead(run: CheckRun, records: readonly EvidenceWireRecord[]): Promise<CheckOutcome> {
  const sink = await run.open();
  if (typeof sink === 'string') return failed(sink);
  const rejected = new Tally();
  const unnumbered = new Tally();
  const above = new Tally();
  let answers = 0;
  for (const [i, [from, to]] of I5_WRITES.entries()) {
    const written = await run.write(sink, span(records, from, to));
    if (written.threw) {
      rejected.add(i + 1);
      continue;
    }
    const back = await run.readBack();
    if (typeof back === 'string') return failed(back);
    answers += 1;
    const shown = through(back);
    // After a rejected write, the next batches skip records it held back, so what is held may have a gap the suite made.
    if (written.answer === undefined) unnumbered.add(i + 1);
    else if (rejected.count === 0 && written.answer > shown) above.add(i + 1, `answered ${written.answer}, readBack held 1..${shown}`);
  }
  return verdict(
    rejected.count === 0 ? undefined : `${rejected.count} of ${I5_WRITES.length} writes rejected; first: write ${rejected.first}`,
    unnumbered.count === 0 ? undefined : `${unnumbered.count} of ${answers} answers had no whole-number ackedThroughSeq; first: write ${unnumbered.first}`,
    above.count === 0
      ? undefined
      : `${above.count} of ${answers} answers were above the highest evidenceSeq readBack held with every one before it; first: write ${above.first} ${above.note}`,
  );
}

/**
 * I6: under numbers the storage holds, another record is refused (docs/contracts.md §9.4 rule 3). The storage holds
 * the first 16 records; `other` has the same numbers in another chain. Through the instance that wrote and through a
 * new one, a batch of `other`'s records, one that starts with true replays and goes on with `other`'s to new numbers,
 * and one of `other`'s wholly below the highest number held, must each reject, and reject again when sent a second
 * time, as the drain sends a rejected batch again (any rejection counts). readBack is then what it was, and the true
 * batch is acknowledged as before, after which readBack is still what it was. Then the true records that follow are
 * written: a rejected batch must have moved nothing, so readBack is exactly all of them.
 */
async function otherRecord(run: CheckRun, records: readonly EvidenceWireRecord[], other: readonly EvidenceWireRecord[]): Promise<CheckOutcome> {
  const writer = await run.open();
  if (typeof writer === 'string') return failed(writer);
  const held = span(records, 1, 16);
  const setup = await run.write(writer, held);
  if (setup.threw) return failed('the first write rejected, before the batches with other records');
  const before = await run.readBack();
  if (typeof before === 'string') return failed(before);
  const was = before.map(canonical);
  /** readBack compared with what it was after the first write. */
  const moved = async (): Promise<string | undefined> => {
    const back = await run.readBack();
    if (typeof back === 'string') return back;
    if (back.length === was.length && back.every((item, i) => canonical(item) === was[i])) return undefined;
    return `readBack changed (${was.length} values before, ${back.length} after): a batch with another record under a held number must store, replace and remove nothing`;
  };
  const added = await run.open();
  if (typeof added === 'string') return failed(added);
  const batches: readonly (readonly [string, readonly EvidenceWireRecord[]])[] = [
    ['other records', span(other, 1, 16)],
    ['true replays, then another record and new numbers', [...span(records, 9, 12), ...span(other, 13, RECORDS)]],
    // As after an accepted truncation or a restored backup: the journal goes on below the highest number held.
    ['other records below the highest number held', span(other, 5, 8)],
  ];
  const resolved: string[] = [];
  for (const [who, sink] of [['the instance that wrote', writer], ['a new instance', added]] as const) {
    for (const [what, batch] of batches) {
      for (const sent of [what, `${what}, sent again`]) {
        if (!(await run.write(sink, batch)).threw) resolved.push(`${sent}, by ${who}`);
      }
    }
  }
  const accepted =
    resolved.length === 0
      ? undefined
      : `${resolved.length} of ${4 * batches.length} writes with another record under a held number resolved (first: ${resolved[0]}): compare each record's hash with the one held under its number, and reject the whole batch when it differs or you can't tell`;
  const changed = await moved();
  if (accepted !== undefined || changed !== undefined) return verdict(accepted, changed);
  const again = answered(await run.write(writer, held), 16, 'after the rejections, the true batch sent again');
  const elsewhere = answered(await run.write(added, held), 16, 'after the rejections, the true batch sent to the new instance');
  const after = await moved();
  if (again !== undefined || elsewhere !== undefined || after !== undefined) return verdict(again, elsewhere, after);
  // A rejected batch moves nothing: the true records that follow are stored, not only acknowledged.
  const next = answered(await run.write(writer, span(records, 17, RECORDS)), RECORDS, 'after the rejections, the true records that follow');
  const back = await run.readBack();
  return verdict(next, typeof back === 'string' ? back : exactly(back, records));
}

/** Write `records` in the batches that end at `ends`, close, and read back. */
async function inBatches(run: CheckRun, records: readonly EvidenceWireRecord[], ends: readonly number[]): Promise<readonly unknown[] | string> {
  const sink = await run.open();
  if (typeof sink === 'string') return sink;
  for (const [b, end] of ends.entries()) {
    const written = await run.write(sink, records.slice(b === 0 ? 0 : ends[b - 1], end));
    if (written.threw) return `batch ${b + 1} of ${ends.length} rejected`;
  }
  await run.close(sink);
  return run.readBack();
}

/** O1 and O2: readBack is 1..n in order, and passes verifyEvidenceChain. */
async function ordered(run: CheckRun, records: readonly EvidenceWireRecord[]): Promise<CheckOutcome> {
  const back = await inBatches(run, records, BATCH_ENDS);
  if (typeof back === 'string') return failed(back);
  return verdict(inOrder(back, records.length) ?? chained(back));
}

/** O3: records with an unknown field come back exactly as written (unchanged, once each, in order), and pass verifyEvidenceChain. */
async function unchanged(run: CheckRun, records: readonly EvidenceWireRecord[], ends: readonly number[] = BATCH_ENDS): Promise<CheckOutcome> {
  const back = await inBatches(run, records, ends);
  if (typeof back === 'string') return failed(back);
  return verdict(exactly(back, records));
}

/** S1: under an already-aborted signal, write rejects, or answers a whole number no higher than what was held before. */
async function abortedRefuses(run: CheckRun, records: readonly EvidenceWireRecord[]): Promise<CheckOutcome> {
  const sink = await run.open();
  if (typeof sink === 'string') return failed(sink);
  const setup = await run.write(sink, span(records, 1, 4));
  if (setup.threw) return failed('the first write rejected, before the aborted one');
  const back = await run.readBack();
  if (typeof back === 'string') return failed(back);
  const before = highest(back);
  const aborted = new AbortController();
  aborted.abort(new Error('MCPack: the conformance suite aborted this write before it started (S1).'));
  const written = await run.write(sink, span(records, 1, 8), aborted.signal);
  if (written.threw) return { status: 'pass' };
  if (written.answer === undefined) {
    return failed('a write under an already-aborted signal resolved without a whole-number ackedThroughSeq: it must reject, or answer no more than the storage held');
  }
  if (written.answer > before) {
    return failed(`a write under an already-aborted signal acknowledged evidenceSeq ${written.answer}; the storage held at most ${before} before it`);
  }
  return { status: 'pass' };
}

/** S2: a write aborted on the next macrotask, then replayed: each record once, nothing torn, in order. */
async function abortedPartway(run: CheckRun, records: readonly EvidenceWireRecord[]): Promise<CheckOutcome> {
  const sink = await run.open();
  if (typeof sink === 'string') return failed(sink);
  const controller = new AbortController();
  const pending = run.write(sink, records, controller.signal);
  setImmediate(() => controller.abort(new Error('MCPack: the conformance suite aborted this write partway (S2).')));
  await pending;
  const replay = await run.write(sink, records);
  if (replay.threw) return failed('the replay rejected');
  await run.close(sink);
  const back = await run.readBack();
  return verdict(typeof back === 'string' ? back : exactly(back, records));
}

/** S3: while the storage is down, write rejects; after up() and a replay, readBack is exactly 1..n. */
async function downRefuses(run: CheckRun, records: readonly EvidenceWireRecord[]): Promise<CheckOutcome> {
  const hooks = run.faultHooks();
  if (typeof hooks === 'string') return failed(hooks);
  const sink = await run.open();
  if (typeof sink === 'string') return failed(sink);
  const setup = await run.write(sink, span(records, 1, 4));
  if (setup.threw) return failed('the first write rejected, before the storage went down');
  const down = await run.call("fault's down()", () => hooks.down());
  if (down.threw) return failed("fault's down() threw or rejected");
  // Only a stall leaves the storage down from here: a hook or sink that hung would hang again.
  const whileDown = await run.write(sink, span(records, 5, 8));
  const acknowledged = whileDown.threw ? undefined : 'a write resolved while the storage was down: it must reject';
  const raised = await run.call("fault's up()", () => hooks.up());
  if (raised.threw) return verdict(acknowledged, "fault's up() threw or rejected");
  const replay = await run.write(sink, span(records, 1, 8));
  if (replay.threw) return verdict(acknowledged, 'the replay after up() rejected');
  await run.close(sink);
  const back = await run.readBack();
  return verdict(acknowledged, typeof back === 'string' ? back : exactly(back, span(records, 1, 8)));
}

/** A sink's write as a promise: a synchronous throw becomes a rejection. */
function callSink(sink: EvidenceSink, batch: readonly EvidenceWireRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }> {
  try {
    return Promise.resolve(sink.write(batch, signal));
  } catch (error: unknown) {
    return Promise.reject(error);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * B1: core's drain and buffer over the stand-in, with a `backlogBytes`
 * backlog; with `fault`, the storage is down for the first two writes. Core's
 * startup check takes the sink (its name), the buffer reaches 0 bytes, the
 * acknowledgement the head, every batch is at most 1 MiB and contiguous, and
 * readBack is exactly 1..head. Its writes (after the storage is up) are timed
 * for B2.
 */
async function drains(run: CheckRun): Promise<CheckOutcome> {
  const { suite } = run;
  let hooks: SinkFault | undefined;
  if (suite.fault !== undefined) {
    const found = run.faultHooks();
    if (typeof found === 'string') return failed(found);
    hooks = found;
  }
  const sample = chainSample({ minBytes: suite.backlogBytes, seed: suite.seed, setting: SETTING, clockStepBackMs: 0, probeField: false });
  const head = sample.records.length;
  const sink = await run.open();
  if (typeof sink === 'string') return failed(sink);
  const named = nameTaken(sink) ? undefined : NAME_REFUSED;
  if (hooks !== undefined) {
    const down = await run.call("fault's down()", () => hooks.down());
    if (down.threw) return failed("fault's down() threw or rejected");
  }
  const timing = { writes: [] as Timed[], records: head, bytes: sample.bytes, drained: false };
  suite.timing = timing;
  const shape = new Tally();
  let writes = 0;
  /** Set before the drain stops: an abort after it is the stop's, not the drain's timeout. */
  let stopping = false;
  let upState: Settled<void>['state'] | undefined;
  let upDone: Promise<unknown> | undefined;
  const bringUp = (): Promise<unknown> =>
    (upDone ??= settle(suite, "fault's up()", () => hooks!.up()).then((settled) => {
      upState = settled.state;
    }));
  const observed: EvidenceSink = {
    name: 'conformance-b1',
    destination: 'conformance:b1',
    write: async (batch, signal) => {
      const n = (writes += 1);
      const contiguous = batch.every((r, i) => r.evidenceSeq === batch[0]!.evidenceSeq + i);
      const bytes = batch.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r), 'utf8'), 0);
      if (!contiguous || bytes > DRAIN_BATCH_BYTES) shape.add(n);
      // The first two writes fail with the storage down. Until up() has finished, a write is refused at once without
      // reaching the sink, so up() is never part of a write the drain times (the drain retries after its backoff).
      if (hooks !== undefined && n > 2 && upState === undefined) throw new Error('MCPack: the conformance suite is bringing the storage up (B1).');
      const failing = hooks !== undefined && n <= 2;
      const timed: Timed | undefined = failing ? undefined : { started: performance.now(), ms: undefined, abortedAt: undefined, timedOut: false };
      if (timed !== undefined) {
        timing.writes.push(timed);
        const aborted = (): void => {
          if (timed.ms === undefined) {
            timed.abortedAt = performance.now();
            timed.timedOut = !stopping;
          }
        };
        signal.addEventListener('abort', aborted, { once: true });
      }
      const answer = callSink(sink, batch, signal);
      const done = (): void => {
        if (timed !== undefined) timed.ms ??= performance.now() - timed.started;
      };
      void answer.then(done, done);
      // The storage comes back up once the second write has settled, or the drain gave up on it.
      if (hooks !== undefined && n === 2) {
        signal.addEventListener('abort', () => void bringUp(), { once: true });
        void answer.then(bringUp, bringUp);
      }
      return answer;
    },
    close: async () => {},
  };
  const drain = await startStandInDrain(sample.journal, observed, suite.sinkTimeoutMs);
  const stillMs = suite.patienceMs + STILL_MARGIN_MS;
  let acked = 0;
  let movedAt = performance.now();
  while (suite.stall === undefined && upState !== 'threw') {
    const now = drain.buffer.ackedEvidenceSeq;
    if (now >= head) break;
    if (now > acked) {
      acked = now;
      movedAt = performance.now();
    } else if (performance.now() - movedAt > stillMs) {
      break;
    }
    await sleep(POLL_MS);
  }
  stopping = true;
  await settle(suite, 'the drain', () => drain.stop());
  // A storage taken down is brought back up, even when the first two writes were the last.
  if (hooks !== undefined && suite.stall === undefined) await bringUp();
  if (suite.stall !== undefined) throw new Stalled();
  await observed.close();
  const final = drain.buffer.ackedEvidenceSeq;
  timing.drained = final >= head;
  const problems: (string | undefined)[] = [named];
  if (upState === 'threw') problems.push("fault's up() threw or rejected");
  else if (final < head) problems.push(`the acknowledgement stopped at evidenceSeq ${final} of ${head}: no progress for ${grouped(stillMs)} ms`);
  if (drain.buffer.bytes !== 0) problems.push(`the buffer still holds ${drain.buffer.bytes} bytes`);
  if (shape.count > 0) problems.push(`${shape.count} of ${writes} batches were over 1 MiB or not contiguous; first: write ${shape.first}`);
  await run.close(sink);
  const back = await run.readBack();
  problems.push(typeof back === 'string' ? back : exactly(back, sample.records));
  return verdict(...problems);
}

/**
 * B2: every timed write of B1 settled within sinkTimeoutMs; one the drain
 * aborted for time counts as late however soon it settled after. Advisory
 * figures, when B1 drained: records per second, and the seconds the 256 MiB
 * default buffer would take to drain at that rate (extrapolated; the suite
 * never writes 256 MiB).
 */
function timely(suite: Suite): CheckOutcome {
  if (suite.stall !== undefined) return failed(`${suite.stall}: a sink that doesn't settle never drains, and D9 would refuse gated calls`);
  const timing = suite.timing;
  if (timing === undefined || timing.writes.length === 0) return { status: 'skip', message: 'not run: B1 made no writes to time' };
  const bound = suite.sinkTimeoutMs;
  const now = performance.now();
  const over = new Tally();
  timing.writes.forEach((w, i) => {
    const ms = w.ms ?? (w.abortedAt ?? now) - w.started;
    if (w.timedOut || ms >= bound) over.add(i + 1);
  });
  let measurements: Record<string, number> | undefined;
  if (timing.drained) {
    const start = timing.writes[0]!.started;
    const end = Math.max(...timing.writes.map((w) => w.started + (w.ms ?? 0)));
    const seconds = Math.max(end - start, 1) / 1000;
    measurements = {
      recordsPerSecond: roundMs(timing.records / seconds),
      drain256MiBSeconds: roundMs(DEFAULT_BUFFER_LIMIT_BYTES / (timing.bytes / seconds)),
    };
  }
  const extra = measurements === undefined ? {} : { measurements };
  if (over.count === 0) return { status: 'pass', ...extra };
  return {
    status: 'fail',
    message: `${over.count} of ${timing.writes.length} writes took longer than sinkTimeoutMs (${grouped(bound)} ms); first: write ${over.first}. ${SLOWER}`,
    ...extra,
  };
}

// ── checkEvidenceSink ────────────────────────────────────────────────────────

const spec = (id: string, property: ConformanceProperty, run: () => CheckOutcome | Promise<CheckOutcome>): CheckSpec => ({ id, property, level: 'required', run });

/**
 * Check an evidence sink against ADR-004 v1 (docs/contracts.md §9.4, §14.4):
 * I1–I6 (idempotent acknowledgements), O1–O4 (record ordering), S1–S3
 * (failing closed) and B1–B2 (draining core's buffer), in that order, each
 * on fresh storage. `open` makes a new instance over the storage named;
 * `options.readBack` reads what a storage holds. Without `options.fault`, S3
 * doesn't run: it is listed in `notChecked`, so `ok` is false (docs/contracts.md §14.2), and B1
 * runs without failing writes.
 *
 * The report's subject is the first sink's `name`, or `options.label`.
 * Invalid options reject with `MCPack: …` before anything is opened. The
 * suite never rejects for the sink's fault: a throw, a hang or a wrong answer
 * is a check's result, and a call that doesn't settle within three times
 * `sinkTimeoutMs` stops the run (see the module comment).
 *
 * What it can't prove (docs/contracts.md §14.6): ordering and "held once" are only as strong as
 * `readBack`; every instance runs in this process, so a race between
 * processes is out of its reach; and it checks read-back after a reopen, not
 * durability across a power loss.
 *
 * @since v2.0 (Phase 20)
 */
export async function checkEvidenceSink(open: SinkOpener, options: EvidenceSinkCheckOptions): Promise<ConformanceReport> {
  if (typeof open !== 'function') throw new TypeError('MCPack: checkEvidenceSink needs an opener: a function from { storage } to an EvidenceSink.');
  const o = readOptionsRecord(options, 'checkEvidenceSink', ['readBack', 'fault', 'backlogBytes', 'sinkTimeoutMs', 'seed', 'label']);
  if (typeof o.readBack !== 'function') {
    throw new TypeError('MCPack: checkEvidenceSink needs options.readBack: a function from { storage } to what that storage holds.');
  }
  if (o.fault !== undefined && typeof o.fault !== 'function') throw new TypeError('MCPack: options.fault must be a function from { storage } to { down, up }.');
  const backlogBytes = integerOption(o.backlogBytes, 'backlogBytes', 2 * MIB, 512 * MIB, DEFAULT_BACKLOG_BYTES);
  const sinkTimeoutMs = integerOption(o.sinkTimeoutMs, 'sinkTimeoutMs', 100, 600_000, DEFAULT_SINK_TIMEOUT_MS);
  const seed = seedOption(o.seed);
  const label = labelOption(o.label);
  const suite: Suite = {
    open,
    readBack: o.readBack as EvidenceSinkCheckOptions['readBack'],
    fault: o.fault as EvidenceSinkCheckOptions['fault'],
    sinkTimeoutMs,
    patienceMs: 3 * sinkTimeoutMs,
    backlogBytes,
    seed,
    stall: undefined,
    name: undefined,
    timing: undefined,
  };
  const sample = (clockStepBackMs: number, probeField: boolean): readonly EvidenceWireRecord[] =>
    chainSample({ count: RECORDS, seed, setting: SETTING, clockStepBackMs, probeField }).records;
  const plain = sample(0, false);
  // I6: the same numbers in another chain (another seed; the first record, a checkpoint, doesn't depend on it).
  const otherSeed = seed === Number.MAX_SAFE_INTEGER ? seed - 1 : seed + 1;
  const other = chainSample({ count: RECORDS, seed: otherSeed, setting: SETTING, clockStepBackMs: 0, probeField: false }).records;
  const stepped = sample(STEP_BACK_MS, false);
  const probed = sample(0, true);
  const unknownPhase = withProbePhase(chainSample({ count: UNKNOWN_RECORDS, seed, setting: SETTING, clockStepBackMs: 0, probeField: true })).records;
  const checks: CheckSpec[] = [
    spec('I1', 'idempotent_ack', guarded(suite, 'I1', (run) => sameTwice(run, plain))),
    spec('I2', 'idempotent_ack', guarded(suite, 'I2', (run) => twoWrites(run, plain, 8, [5, 12], 'the overlapping batch'))),
    spec('I3', 'idempotent_ack', guarded(suite, 'I3', (run) => twoWrites(run, plain, 12, [3, 6], 'the stale batch'))),
    spec('I4', 'idempotent_ack', guarded(suite, 'I4', (run) => newInstance(run, plain))),
    spec('I5', 'idempotent_ack', guarded(suite, 'I5', (run) => neverAhead(run, plain))),
    spec('I6', 'idempotent_ack', guarded(suite, 'I6', (run) => otherRecord(run, plain, other))),
    spec('O1', 'record_ordering', guarded(suite, 'O1', (run) => ordered(run, plain))),
    spec('O2', 'record_ordering', guarded(suite, 'O2', (run) => ordered(run, stepped))),
    spec('O3', 'record_ordering', guarded(suite, 'O3', (run) => unchanged(run, probed))),
    spec('O4', 'record_ordering', guarded(suite, 'O4', (run) => unchanged(run, unknownPhase, UNKNOWN_BATCH_ENDS))),
    spec('S1', 'fail_closed', guarded(suite, 'S1', (run) => abortedRefuses(run, plain))),
    spec('S2', 'fail_closed', guarded(suite, 'S2', (run) => abortedPartway(run, plain))),
    spec('S3', 'fail_closed', () => (suite.fault === undefined ? { status: 'not_checked', reason: NO_FAULT } : guarded(suite, 'S3', (run) => downRefuses(run, plain))())),
    spec('B1', 'buffer_draining', guarded(suite, 'B1', drains)),
    spec('B2', 'buffer_draining', () => timely(suite)),
  ];
  const report = await runChecks('evidence_sink', '', checks);
  return Object.freeze({ ...report, subject: label ?? suite.name ?? 'a sink that could not be opened' });
}
