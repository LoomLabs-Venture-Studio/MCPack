/**
 * The checkpoint-store checks of the conformance suite (contracts draft
 * §2.3, §2.4, §3.3, §3.4): C1–C6, R1–R4, X1–X4 and V1–V2.
 *
 * They judge with core's own code (D-20-05): sample checkpoints are built
 * with core's `checkpointDigest`, the answer each append should get comes
 * from core's `appendVerdict` over the suite's own view of the chain, and
 * what `latest` returns is judged by `checkpointProblem` and canonical JSON.
 *
 * - Each check runs on fresh storage, named `<check>-<8 random hex digits>`,
 *   for deployment `conformance-a` (and `conformance-b` where a check needs
 *   two). V2 and R3 first append A's first checkpoint, so a local store has
 *   learned A.
 * - Every call gets a signal that aborts at core's own deadline for a store
 *   call (`CHECKPOINT_READ_TIMEOUT_MS`, 10 s), and is judged as core judges
 *   it: no answer by then is a failed call. Where a check needs an answer,
 *   that fails the check. Where it needs the store to reject what it was
 *   given (an aborted signal, wrong credentials, a refused checkpoint: X3,
 *   R4, R3 local, V1, V2), the store must reject with an `Error` by then:
 *   it holds what it must refuse. Only a store that is down (X1, X2) may
 *   answer by not answering, since core fails closed on that. So a store
 *   that never answers costs about one deadline per check: about 2.5
 *   minutes in all.
 * - Before a check reads the history (`latest`) after an append it gave up
 *   on, it waits up to one more deadline for that append to settle, so a
 *   store that commits it just after its deadline shows it (X2, X3, X4, R3,
 *   V1, V2). A store that answers late costs that much more per check.
 * - The C and X checks recognise a checkpoint by its deployment, `seq` and
 *   `head`; R1, and C4 for its lower `ts`, judge that `latest` is
 *   canonically what was appended, so each kind of fault fails its own check.
 * - C6 and X4 apply by `location`, and R4 to a remote store unless
 *   `wrongCredentials` is null. A required check whose hook wasn't given is
 *   in `notChecked`: X1 and X2 without `fault`, a local store's X4 without
 *   `fault.tearNextAppend`, and a remote store's R4 without
 *   `wrongCredentials` (it applies, so `ok` can't be true without it).
 * - Messages are fixed texts with case names and counts. They never quote a
 *   checkpoint, an error or anything a store or hook returned.
 * - `CheckpointStore` has no `close()` in v1, so the suite never calls one.
 *
 * What it can't prove (§3.6): every instance runs in the caller's process,
 * so a race between processes (two gates on one remote store) is out of its
 * reach; and it checks read-back from a fresh instance, not durability
 * across a power loss.
 *
 * @since v2.0 (Phase 20)
 */
import { randomBytes } from 'node:crypto';
import { canonicalise } from '../canonical.js';
import { HASH_ALGS } from '../crypto/digest.js';
import type { Digest } from '../crypto/digest.js';
import { appendVerdict, CHECKPOINT_READ_TIMEOUT_MS, checkpointDigest, checkpointProblem } from '../evidence/checkpoint.js';
import type { Checkpoint, CheckpointStore } from '../evidence/sink.js';
import { HEX_LENGTH } from '../journal/format.js';
import type { HashSetting } from '../state/store.js';
import { labelOption, readOptionsRecord, seedOption } from './contexts.js';
import { POLICY_HASH, SETTING, T0 } from './records.js';
import { runChecks } from './report.js';
import type { CheckOutcome, CheckSpec, ConformanceProperty, ConformanceReport } from './report.js';
import { seeded } from './seeded.js';
import type { Seeded } from './seeded.js';

// ── Options (draft §3.3) ─────────────────────────────────────────────────────

/**
 * Storage and the deployment the suite names (deployment:
 * `[A-Za-z0-9._-]{1,64}`). The same `storage` must reach the same data,
 * through a new instance each call. A local store may ignore `deployment`:
 * it learns its deployment from its first append.
 *
 * @since v2.0 (Phase 20)
 */
export interface StorePlace {
  readonly storage: string;
  readonly deployment: string;
}

/**
 * Opens a checkpoint store for the place named. The suite calls it once for
 * each instance it needs, sometimes twice with the same place (R2, C6, X4).
 *
 * @since v2.0 (Phase 20)
 */
export type StoreOpener = (place: StorePlace) => CheckpointStore | Promise<CheckpointStore>;

/**
 * `checkCheckpointStore`'s options (docs/contracts.md §14.3).
 *
 * @since v2.0 (Phase 20)
 */
export interface CheckpointStoreCheckOptions {
  /** Needed by X1 and X2; tearNextAppend by X4 (local stores). Missing, those checks don't run and ok is false. */
  readonly fault?: (place: StorePlace) => { down(): void | Promise<void>; up(): void | Promise<void>; tearNextAppend?(): void | Promise<void> };
  /** R4 (remote stores): a store for `place` opened with wrong credentials; null states the store has no credentials. */
  readonly wrongCredentials?: ((place: StorePlace) => CheckpointStore | Promise<CheckpointStore>) | null;
  readonly seed?: number;
  readonly label?: string;
}

type StoreFault = ReturnType<NonNullable<CheckpointStoreCheckOptions['fault']>>;

/** The deployments the suite names. */
const A = 'conformance-a';
const B = 'conformance-b';
/** C5 and C6: rounds of two concurrent appends. */
const ROUNDS = 32;
/** C1's second setting: a store must digest the latest with its own setting.alg. */
const SHA512: HashSetting = Object.freeze({ alg: 'sha512', contentKeyId: 'c1', principalKeyId: 'p1' });

const NOT_A_STORE = "the opener returned something that is not a CheckpointStore (with location 'local' or 'remote')";
const NO_FAULT = 'not run: options.fault was not given (a hook that takes the storage down and up)';
const NO_TEAR = 'not run: options.fault with tearNextAppend was not given (a hook that makes the next append stop partway, as a crash would)';
const NO_CREDENTIALS = 'not run: options.wrongCredentials was not given (a store opened with wrong credentials, or null when the store has none)';
const ONE_APPENDER = "doesn't apply to a local store, which has one appender (docs/contracts.md §9.5 rule 6)";
const ATOMIC_REMOTE = "doesn't apply to a remote store: its append is one request, which the service makes atomic or not (docs/contracts.md §14.4)";
const LOCAL_NO_CREDENTIALS = "doesn't apply to a local store, which has no credentials";
const DECLARED_NO_CREDENTIALS = "doesn't apply: options.wrongCredentials is null (the store has no credentials)";
const MUST_REJECT_MALFORMED = 'a malformed checkpoint must be rejected with an Error, never ok or conflict';
/** V1: a number from here on is looked for in a refusal; a smaller one may be a fixed text's own. */
const QUOTED_NUMBER_MIN = 100_000;
/** V1: how many hex digits in a row of a value a refusal must not hold. */
const QUOTED_HEX_RUN = 12;
const PASS: CheckOutcome = { status: 'pass' };

/** 10000 → "10,000", without the locale. */
const grouped = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// ── Sample checkpoints ───────────────────────────────────────────────────────

/**
 * Seeded checkpoints for one deployment and setting. Each successor's `seq`
 * is at least 100 higher and its `evidenceSeq` 2 to 9 higher, so a
 * successor's `evidenceSeq` stays below its predecessor's `seq` (C1's
 * "seq isn't greater" and "seq is lower" cases are well-formed); `ts` only
 * rises.
 */
class Builder {
  constructor(
    private readonly r: Seeded,
    readonly deployment: string,
    readonly setting: HashSetting = SETTING,
  ) {}

  digest(): Digest {
    const hex = Buffer.from(this.r.bytes(HEX_LENGTH[this.setting.alg] / 2)).toString('hex');
    return `${this.setting.alg}:${hex}` as Digest;
  }

  /** The checkpoint after `prev` (the chain's first when null); `over` changes fields. */
  make(prev: Checkpoint | null, over: Partial<Record<keyof Checkpoint, unknown>> = {}): Checkpoint {
    return Object.freeze({
      v: 0,
      deployment: this.deployment,
      seq: (prev?.seq ?? 0) + 100 + this.r.int(900),
      head: this.digest(),
      evidenceSeq: (prev?.evidenceSeq ?? 0) + 2 + this.r.int(8),
      evidenceHead: this.digest(),
      policyHash: POLICY_HASH,
      setting: this.setting,
      ts: (prev?.ts ?? T0) + 1 + this.r.int(5_000),
      prev: prev === null ? null : checkpointDigest(prev),
      ...over,
    }) as Checkpoint;
  }
}

const changed = (cp: Checkpoint, over: Partial<Record<keyof Checkpoint, unknown>>): Checkpoint => Object.freeze({ ...cp, ...over }) as Checkpoint;

/** `cp` with its keys, and its setting's, in reverse order: canonically (RFC 8785) the same checkpoint, not by JSON.stringify. */
const reordered = (cp: Checkpoint): Checkpoint =>
  Object.freeze(
    Object.fromEntries(
      Object.entries({ ...cp, setting: Object.freeze(Object.fromEntries(Object.entries(cp.setting).reverse())) }).reverse(),
    ),
  ) as unknown as Checkpoint;

// ── The run ──────────────────────────────────────────────────────────────────

interface Suite {
  readonly open: StoreOpener;
  readonly fault: CheckpointStoreCheckOptions['fault'];
  /** Undefined: not given; null: the store has none. */
  readonly wrongCredentials: CheckpointStoreCheckOptions['wrongCredentials'];
  readonly seed: number;
  /** Core's deadline for a store call (tests shorten it). */
  readonly deadlineMs: number;
  /** The first store's location, for the subject. */
  location: 'local' | 'remote' | undefined;
}

/** Ends a check with its failure: the message is one of this file's fixed texts. */
class Stop extends Error {}

/** A call's outcome; a late one carries the call, which may still settle. */
type Settled<T> =
  | { readonly state: 'value'; readonly value: T }
  | { readonly state: 'threw'; readonly error: unknown }
  | { readonly state: 'late'; readonly call: Promise<unknown> };

/**
 * Call `call` (on the next microtask, as core does) with `signal`, or with a
 * signal that aborts at the deadline; give up at the deadline. Never throws.
 */
async function settle<T>(deadlineMs: number, call: (signal: AbortSignal) => T | PromiseLike<T>, signal?: AbortSignal): Promise<Settled<T>> {
  const own = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answered = Promise.resolve()
    .then(() => call(signal ?? own.signal))
    .then(
      (value): Settled<T> => ({ state: 'value', value }),
      (error: unknown): Settled<T> => ({ state: 'threw', error }),
    );
  const late = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => {
      own.abort(new Error('MCPack: the conformance suite gave up on this call at its deadline, as core does.'));
      resolve({ state: 'late', call: answered });
    }, deadlineMs);
  });
  try {
    return await Promise.race([answered, late]);
  } finally {
    clearTimeout(timer);
  }
}

type AppendAnswer = 'ok' | 'conflict' | 'rejected' | 'late' | 'other';
interface Appended {
  readonly answer: AppendAnswer;
  /** The rejection, when it rejected. */
  readonly error?: unknown;
}
type Latest =
  | { readonly kind: 'null' | 'late' }
  | { readonly kind: 'rejected'; readonly error: unknown }
  | { readonly kind: 'value'; readonly value: unknown };

/** As core reads an append's answer (`appendWithin`): `ok: true`, or `ok: false` with reason `'conflict'`; else a failure. */
function appendAnswer(value: unknown): AppendAnswer {
  try {
    const answer = value as { readonly ok?: unknown; readonly reason?: unknown } | null | undefined;
    if (answer?.ok === true) return 'ok';
    if (answer?.ok === false && answer.reason === 'conflict') return 'conflict';
  } catch {
    // A getter that throws: neither.
  }
  return 'other';
}

function isStore(value: unknown): value is CheckpointStore {
  try {
    const store = value as CheckpointStore;
    return (
      typeof value === 'object' &&
      value !== null &&
      typeof store.append === 'function' &&
      typeof store.latest === 'function' &&
      (store.location === 'local' || store.location === 'remote')
    );
  } catch {
    return false;
  }
}

function hasDownUp(value: unknown): value is StoreFault {
  try {
    return typeof value === 'object' && value !== null && typeof (value as StoreFault).down === 'function' && typeof (value as StoreFault).up === 'function';
  } catch {
    return false;
  }
}

/** `value` is `cp`, by deployment, seq and head (the C and X checks; R1 judges the rest). */
function recognised(value: unknown, cp: Checkpoint): boolean {
  try {
    const v = value as Record<string, unknown>;
    return typeof value === 'object' && value !== null && v['deployment'] === cp.deployment && v['seq'] === cp.seq && v['head'] === cp.head;
  } catch {
    return false;
  }
}

/** checkpointProblem's fixed text, or one of its own when the value can't even be read. */
function problemOf(value: unknown): string | null {
  try {
    return checkpointProblem(value);
  } catch {
    return 'it could not be read';
  }
}

/** Canonical JSON, or undefined when there is none. */
function canonical(value: unknown): string | undefined {
  try {
    return canonicalise(value, { undefinedMembers: 'omit' });
  } catch {
    return undefined;
  }
}

/** Both are the same value in canonical JSON; a value without a canonical form equals nothing. */
function sameCanonical(x: unknown, y: unknown): boolean {
  const cx = canonical(x);
  return cx !== undefined && cx === canonical(y);
}

/** Two answers of `latest` are the same: both null, both refused, or canonically the same value. */
function sameLatest(x: Latest, y: Latest): boolean {
  if (x.kind !== y.kind) return false;
  return x.kind !== 'value' || sameCanonical(x.value, (y as { readonly value: unknown }).value);
}

/** A rejection's message, to search for what it must not quote; '' when there is none. */
function textOf(error: unknown): string {
  try {
    if (typeof error === 'string') return error;
    const message = (error as { readonly message?: unknown } | null | undefined)?.message;
    return typeof message === 'string' ? message : '';
  } catch {
    return '';
  }
}

/** One check's storage, and the calls it makes. */
class CheckRun {
  readonly storage: string;
  readonly late: string;
  /** Appends the check gave up on at the deadline, which may still settle. */
  readonly #abandoned: Promise<unknown>[] = [];

  constructor(
    readonly suite: Suite,
    id: string,
  ) {
    this.storage = `${id.toLowerCase()}-${randomBytes(4).toString('hex')}`;
    this.late = `nothing within ${grouped(suite.deadlineMs)} ms`;
  }

  place(deployment: string): StorePlace {
    return Object.freeze({ storage: this.storage, deployment });
  }

  /** A store from `opener` for this storage, or the check stops. */
  async openWith(opener: StoreOpener, deployment: string, what: string, notAStore: string): Promise<CheckpointStore> {
    const place = this.place(deployment);
    const opened = await settle(this.suite.deadlineMs, () => opener(place));
    if (opened.state === 'late') throw new Stop(`${what} didn't answer within ${grouped(this.suite.deadlineMs)} ms`);
    if (opened.state === 'threw') throw new Stop(`${what} threw or rejected`);
    if (!isStore(opened.value)) throw new Stop(notAStore);
    return opened.value;
  }

  /** A new instance over this storage for `deployment`. */
  async open(deployment = A): Promise<CheckpointStore> {
    const store = await this.openWith(this.suite.open, deployment, 'the opener', NOT_A_STORE);
    this.suite.location ??= store.location;
    return store;
  }

  /**
   * Waits, up to one more deadline, for the appends this check gave up on to
   * settle, so a store that commits one just after its deadline shows it in
   * the history read next. One that settles later is out of reach.
   */
  async #quiet(): Promise<void> {
    if (this.#abandoned.length === 0) return;
    const calls = this.#abandoned.splice(0);
    await settle(this.suite.deadlineMs, () => Promise.allSettled(calls));
  }

  /** The store's latest, read after any append the check gave up on settled (see #quiet). */
  async latest(store: CheckpointStore, signal?: AbortSignal): Promise<Latest> {
    await this.#quiet();
    const read = await settle(this.suite.deadlineMs, (s) => store.latest(s), signal);
    if (read.state === 'late') return { kind: 'late' };
    if (read.state === 'threw') return { kind: 'rejected', error: read.error };
    return read.value === null ? { kind: 'null' } : { kind: 'value', value: read.value };
  }

  async append(store: CheckpointStore, cp: Checkpoint, signal?: AbortSignal): Promise<Appended> {
    const written = await settle(this.suite.deadlineMs, (s) => store.append(cp, s), signal);
    if (written.state === 'late') {
      this.#abandoned.push(written.call);
      return { answer: 'late' };
    }
    if (written.state === 'threw') return { answer: 'rejected', error: written.error };
    return { answer: appendAnswer(written.value) };
  }

  /**
   * What a call answered, in words, when it isn't the refusal rules 4 and 5
   * ask for (docs/contracts.md §9.5): a rejection with an `Error`, within the
   * deadline. Undefined when it is one. No answer by the deadline is no
   * refusal here: a store has the signal or the checkpoint it must refuse.
   */
  unrefused(written: Appended): string | undefined {
    if (written.answer !== 'rejected') return this.said(written.answer);
    return written.error instanceof Error ? undefined : 'a rejection that is not an Error';
  }

  /** The same for what `latest` answered. */
  unrefusedLatest(latest: Latest, known: readonly (readonly [string, Checkpoint])[] = []): string | undefined {
    if (latest.kind !== 'rejected') return this.read(latest, known);
    return latest.error instanceof Error ? undefined : 'a rejection that is not an Error';
  }

  /** Append `cp`, which must be acknowledged, or the check stops. */
  async mustAppend(store: CheckpointStore, cp: Checkpoint, label: string): Promise<void> {
    const { answer } = await this.append(store, cp);
    if (answer !== 'ok') throw new Stop(`${label} answered ${this.said(answer)}, not ok`);
  }

  /** An append's answer, in words. */
  said(answer: AppendAnswer): string {
    switch (answer) {
      case 'ok':
      case 'conflict':
        return answer;
      case 'rejected':
        return 'a rejection';
      case 'late':
        return this.late;
      case 'other':
        return 'something that is neither ok nor conflict';
    }
  }

  /** What `latest` answered, in words; a checkpoint the check knows is named. */
  read(latest: Latest, known: readonly (readonly [string, Checkpoint])[]): string {
    switch (latest.kind) {
      case 'null':
        return 'null';
      case 'rejected':
        return 'a rejection';
      case 'late':
        return this.late;
      case 'value': {
        const found = known.find(([, cp]) => recognised(latest.value, cp));
        if (found !== undefined) return found[0];
        return problemOf(latest.value) === null ? 'another checkpoint' : 'a value that is not a checkpoint';
      }
    }
  }

  /** `latest` must be `cp`, or the check stops with `message(what it was)`. */
  async expectLatest(store: CheckpointStore, cp: Checkpoint, known: readonly (readonly [string, Checkpoint])[], message: (read: string) => string): Promise<void> {
    const latest = await this.latest(store);
    if (latest.kind !== 'value' || !recognised(latest.value, cp)) throw new Stop(message(this.read(latest, known)));
  }

  /** A hook call (no signal), which must settle without error. */
  async hook(what: string, call: () => unknown): Promise<void> {
    const settled = await settle(this.suite.deadlineMs, call);
    if (settled.state === 'late') throw new Stop(`${what} didn't answer within ${grouped(this.suite.deadlineMs)} ms`);
    if (settled.state === 'threw') throw new Stop(`${what} threw or rejected`);
  }

  /** The fault hooks for this storage. */
  faultHooks(): StoreFault {
    let hooks: unknown;
    try {
      hooks = this.suite.fault!(this.place(A));
    } catch {
      throw new Stop('the fault hook threw');
    }
    if (!hasDownUp(hooks)) throw new Stop('the fault hook returned no { down, up }');
    return hooks;
  }

  /** `body` with the storage down; it is brought up after (best effort when the check already stopped). */
  async whileDown(hooks: StoreFault, body: () => Promise<void>): Promise<void> {
    let isUp = false;
    try {
      await this.hook("fault's down()", () => hooks.down());
      await body();
      isUp = true;
      await this.hook("fault's up()", () => hooks.up());
    } finally {
      if (!isUp) await settle(this.suite.deadlineMs, () => hooks.up());
    }
  }
}

/** A check body on fresh storage; a Stop is its failure. */
function guarded(suite: Suite, id: string, body: (run: CheckRun) => Promise<CheckOutcome | undefined>): () => Promise<CheckOutcome> {
  return async () => {
    try {
      return (await body(new CheckRun(suite, id))) ?? PASS;
    } catch (error: unknown) {
      if (error instanceof Stop) return { status: 'fail', message: error.message };
      throw error;
    }
  };
}

// ── Compare-and-append (C1–C6) ───────────────────────────────────────────────

/**
 * CK-4's cases (test/checkpoints.test.ts), named, with four more: a
 * successor whose `seq` is lower (not only equal); the second checkpoint
 * again with its keys in another order (equal canonically, as rule 2 judges,
 * not by JSON.stringify); the first checkpoint sent again after the second
 * (only the latest is acknowledged again, not every checkpoint the store
 * holds); and, last, a successor of the second whose `evidenceSeq` is equal
 * to the second's (rule 2 takes it: no evidence record since, only state
 * records). `first` and `second` are a chain's first two.
 */
function caseTable(b: Builder, first: Checkpoint, second: Checkpoint): readonly (readonly [string, Checkpoint])[] {
  const other = b.digest();
  return [
    ['a first checkpoint that names a predecessor', changed(first, { prev: other })],
    ['the first checkpoint', first],
    ['the first checkpoint again', first],
    ["a successor whose seq isn't greater", changed(second, { seq: first.seq })],
    ['a successor whose seq is lower', changed(second, { seq: first.seq - 1 })],
    ['a successor whose evidenceSeq is lower', changed(second, { evidenceSeq: first.evidenceSeq - 1 })],
    ['a successor whose prev is null', changed(second, { prev: null })],
    ['a successor whose prev names another checkpoint', changed(second, { prev: other })],
    ['the first checkpoint with another ts', changed(first, { ts: first.ts + 4 })],
    ['the second checkpoint', second],
    ['the second checkpoint again', second],
    ['the second checkpoint again, its keys in another order', reordered(second)],
    ['the first checkpoint again, after the second', first],
    ['a successor whose evidenceSeq is equal', changed(b.make(second), { evidenceSeq: second.evidenceSeq })],
  ];
}

/**
 * C1: the case table, with a sha384 setting, a sha512 one, and a chain that
 * switches from sha384 to sha512 at its second checkpoint (whose `prev` is
 * the first's digest in the first's own method), each on its own storage.
 */
async function compareAndAppend(suite: Suite): Promise<CheckOutcome> {
  const r = seeded(suite.seed);
  for (const [setting, after, prefix] of [
    [SETTING, SETTING, ''],
    [SHA512, SHA512, 'with a sha512 setting, '],
    [SETTING, SHA512, 'with a switch from sha384 to sha512, '],
  ] as const) {
    const run = new CheckRun(suite, 'C1');
    const store = await run.open();
    const first = new Builder(r, A, setting).make(null);
    const b = new Builder(r, A, after);
    const second = b.make(first);
    const known = [['the first checkpoint', first], ['the second checkpoint', second]] as const;
    const fresh = await run.latest(store);
    if (fresh.kind !== 'null') throw new Stop(`${prefix}latest on fresh storage answered ${run.read(fresh, known)}, not null`);
    const cases = caseTable(b, first, second);
    let top: Checkpoint | null = null;
    for (const [i, [name, cp]] of cases.entries()) {
      const verdict = appendVerdict(top, cp);
      const expected = verdict === 'conflict' ? 'conflict' : 'ok';
      const { answer } = await run.append(store, cp);
      if (answer !== expected) throw new Stop(`${prefix}case ${i + 1} of ${cases.length} (${name}) answered ${run.said(answer)}, not ${expected}`);
      if (verdict === 'append') top = cp;
    }
    const last = [...known, ['the last checkpoint appended', top!]] as const;
    await run.expectLatest(store, top!, last, (read) => `${prefix}latest answered ${read}, not the last checkpoint appended`);
  }
  return PASS;
}

/**
 * C2: the case table in order; after every conflict, latest is what it was
 * before the append. C1 judges the answers: once a case that must conflict
 * answers ok, the store's chain may no longer be the one C2 builds, so C2
 * judges no further.
 */
async function unchangedByConflict(run: CheckRun): Promise<undefined> {
  const store = await run.open();
  const b = new Builder(seeded(run.suite.seed), A);
  const first = b.make(null);
  const second = b.make(first);
  const cases = caseTable(b, first, second);
  const known = [['the first checkpoint', first], ['the second checkpoint', second]] as const;
  // Through the last case that must conflict: the cases after it can't change what C2 judges (C1 judges them).
  let through = 0;
  let view: Checkpoint | null = null;
  for (const [i, [, cp]] of cases.entries()) {
    const verdict = appendVerdict(view, cp);
    if (verdict === 'conflict') through = i;
    if (verdict === 'append') view = cp;
  }
  let top: Checkpoint | null = null;
  for (const [i, [name, cp]] of cases.entries()) {
    if (i > through) break;
    const verdict = appendVerdict(top, cp);
    if (verdict === 'append') {
      await run.mustAppend(store, cp, name);
      top = cp;
      continue;
    }
    if (verdict === 'equal') {
      await run.append(store, cp);
      continue;
    }
    const before = await run.latest(store);
    const { answer } = await run.append(store, cp);
    if (answer === 'ok') return undefined;
    if (answer !== 'conflict') continue;
    const after = await run.latest(store);
    if (!sameLatest(before, after)) {
      throw new Stop(`after case ${i + 1} of ${cases.length} (${name}) answered conflict, latest answered ${run.read(after, known)}, not ${run.read(before, known)}`);
    }
  }
  return undefined;
}

/** C3: a checkpoint extending an older one than the latest conflicts. */
async function forkConflicts(run: CheckRun): Promise<undefined> {
  const store = await run.open();
  const b = new Builder(seeded(run.suite.seed), A);
  const chain: Checkpoint[] = [];
  for (let i = 0; i < 3; i += 1) {
    chain.push(b.make(chain[i - 1] ?? null));
    await run.mustAppend(store, chain[i]!, `the chain's checkpoint ${i + 1} of 3`);
  }
  for (const k of [1, 2]) {
    // Above the latest in seq and evidenceSeq, so only prev makes it a fork.
    const fork = changed(b.make(chain[2]!), { prev: checkpointDigest(chain[k - 1]!) });
    const { answer } = await run.append(store, fork);
    if (answer !== 'conflict') throw new Stop(`a fork extending checkpoint ${k} of 3 answered ${run.said(answer)}, not conflict`);
  }
  return undefined;
}

/** C4: `ts` isn't part of the rule: a lower one that extends the latest is accepted. */
async function lowerTs(run: CheckRun): Promise<undefined> {
  const store = await run.open();
  const b = new Builder(seeded(run.suite.seed), A);
  const first = b.make(null);
  await run.mustAppend(store, first, 'the first checkpoint');
  const earlier = changed(b.make(first), { ts: first.ts - 1 });
  const { answer } = await run.append(store, earlier);
  if (answer !== 'ok') throw new Stop(`a checkpoint extending the latest with a lower ts answered ${run.said(answer)}, not ok: ts is not part of the rule`);
  const known = [['the first checkpoint', first], ['the checkpoint with the lower ts', earlier]] as const;
  await run.expectLatest(store, earlier, known, (read) => `latest answered ${read}, not the checkpoint with the lower ts`);
  const latest = await run.latest(store);
  if (latest.kind === 'value' && !sameCanonical(latest.value, earlier)) {
    throw new Stop('latest is the checkpoint with the lower ts, but not canonically what was appended: a store returns exactly what it acknowledged');
  }
  return undefined;
}

/** C5 (one instance) and C6 (two over one storage): rounds of two concurrent appends extending the latest, exactly one ok. */
async function concurrentRounds(run: CheckRun, instances: 1 | 2): Promise<CheckOutcome | undefined> {
  const one = await run.open();
  if (instances === 2 && one.location === 'local') return { status: 'skip', message: ONE_APPENDER };
  const two = instances === 2 ? await run.open() : one;
  const b = new Builder(seeded(run.suite.seed), A);
  let top = b.make(null);
  await run.mustAppend(one, top, 'the first checkpoint');
  for (let round = 1; round <= ROUNDS; round += 1) {
    // The same seq, so whichever is judged second no longer extends the latest.
    const x = b.make(top);
    const y = changed(x, { head: b.digest() });
    // Both are sent before either is awaited: x first in odd rounds, y first in even ones.
    let px: Promise<Appended>;
    let py: Promise<Appended>;
    if (round % 2 === 1) {
      px = run.append(one, x);
      py = run.append(two, y);
    } else {
      py = run.append(two, y);
      px = run.append(one, x);
    }
    const [ax, ay] = [(await px).answer, (await py).answer];
    const odd = [ax, ay].find((a) => a !== 'ok' && a !== 'conflict');
    if (odd !== undefined) throw new Stop(`round ${round} of ${ROUNDS}: an append answered ${run.said(odd)}`);
    if (ax === ay) throw new Stop(`round ${round} of ${ROUNDS}: both appends answered ${ax}`);
    top = ax === 'ok' ? x : y;
  }
  await run.expectLatest(one, top, [['the last checkpoint acknowledged', top]], (read) => `after ${ROUNDS} rounds, latest answered ${read}, not the last checkpoint acknowledged`);
  return undefined;
}

// ── Read-back and isolation (R1–R4) ──────────────────────────────────────────

/** R1: latest is canonically the last appended, and passes checkpointProblem. */
async function readBack(run: CheckRun): Promise<undefined> {
  const store = await run.open();
  const b = new Builder(seeded(run.suite.seed), A);
  const first = b.make(null);
  const second = b.make(first);
  await run.mustAppend(store, first, 'the first checkpoint');
  await run.mustAppend(store, second, 'the second checkpoint');
  const latest = await run.latest(store);
  if (latest.kind !== 'value') throw new Stop(`latest answered ${run.read(latest, [])} after two appends were acknowledged`);
  const problem = problemOf(latest.value);
  if (problem !== null) throw new Stop(`latest fails checkpointProblem: ${problem}`);
  if (!sameCanonical(latest.value, second)) throw new Stop('latest is not canonically equal to the last checkpoint appended');
  return undefined;
}

/** R2: a fresh instance's latest is the same. */
async function freshInstance(run: CheckRun): Promise<undefined> {
  const store = await run.open();
  const b = new Builder(seeded(run.suite.seed), A);
  const first = b.make(null);
  const second = b.make(first);
  await run.mustAppend(store, first, 'the first checkpoint');
  await run.mustAppend(store, second, 'the second checkpoint');
  const known = [['the first checkpoint', first], ['the second checkpoint', second]] as const;
  const mine = await run.latest(store);
  if (mine.kind !== 'value') throw new Stop(`the first instance's latest answered ${run.read(mine, known)}`);
  const fresh = await run.latest(await run.open());
  if (fresh.kind !== 'value') throw new Stop(`a fresh instance's latest answered ${run.read(fresh, known)}, not what the first instance's did`);
  if (!sameCanonical(fresh.value, mine.value)) throw new Stop("a fresh instance's latest is not canonically equal to the first instance's");
  return undefined;
}

/** R3: remote, deployments A and B on one storage each see only their own; local, B's append on A's storage rejects. */
async function isolation(run: CheckRun): Promise<undefined> {
  const r = seeded(run.suite.seed);
  const a = new Builder(r, A);
  const b = new Builder(r, B);
  const a1 = a.make(null);
  const a2 = a.make(a1);
  const b1 = b.make(null);
  const known = [["A's first checkpoint", a1], ["A's second checkpoint", a2], ["B's first checkpoint", b1]] as const;
  const forA = await run.open(A);
  await run.mustAppend(forA, a1, "A's first checkpoint");
  const forB = await run.open(B);
  if (forA.location === 'local') {
    const what = run.unrefused(await run.append(forB, b1));
    if (what !== undefined) {
      throw new Stop(`an append for deployment B on A's storage answered ${what}: a local store holds one deployment and must reject it with an Error`);
    }
    await run.expectLatest(forA, a1, known, (read) => `latest answered ${read}, not A's first checkpoint`);
    return undefined;
  }
  const seen = await run.latest(forB);
  if (seen.kind !== 'null') throw new Stop(`deployment B's latest answered ${run.read(seen, known)} while only A had appended, not null`);
  await run.mustAppend(forB, b1, "B's first checkpoint");
  await run.mustAppend(forA, a2, "A's second checkpoint");
  await run.expectLatest(forA, a2, known, (read) => `A's latest answered ${read}, not A's second checkpoint`);
  await run.expectLatest(forB, b1, known, (read) => `B's latest answered ${read}, not B's first checkpoint`);
  return undefined;
}

/** R4: wrong credentials make both calls reject, never null, and the refused append leaves the history unchanged (remote stores). */
async function wrongCredentials(run: CheckRun): Promise<CheckOutcome | undefined> {
  const store = await run.open();
  if (store.location === 'local') return { status: 'skip', message: LOCAL_NO_CREDENTIALS };
  const opener = run.suite.wrongCredentials;
  if (opener === null) return { status: 'skip', message: DECLARED_NO_CREDENTIALS };
  if (opener === undefined) return { status: 'not_checked', reason: NO_CREDENTIALS };
  const wrong = await run.openWith(opener, A, 'options.wrongCredentials', 'options.wrongCredentials returned something that is not a CheckpointStore');
  const first = new Builder(seeded(run.suite.seed), A).make(null);
  const known = [['the checkpoint sent with wrong credentials', first]] as const;
  // What the store holds, read with the right credentials, before and after the refused append.
  const before = await run.latest(store);
  const latest = await run.latest(wrong);
  if (latest.kind === 'null') throw new Stop('with wrong credentials, latest answered null: it must reject, never answer null');
  const read = run.unrefusedLatest(latest);
  if (read !== undefined) throw new Stop(`with wrong credentials, latest answered ${read}: it must reject with an Error`);
  const what = run.unrefused(await run.append(wrong, first));
  if (what !== undefined) throw new Stop(`with wrong credentials, append answered ${what}: it must reject with an Error`);
  const after = await run.latest(store);
  if (!sameLatest(before, after)) {
    throw new Stop(`after an append with wrong credentials was refused, latest answered ${run.read(after, known)}, not ${run.read(before, known)}: the history changed`);
  }
  return undefined;
}

// ── Failing closed (X1–X4) ───────────────────────────────────────────────────

/** X1: while down, latest rejects, never null. */
async function unreadableRejects(run: CheckRun): Promise<CheckOutcome | undefined> {
  if (run.suite.fault === undefined) return { status: 'not_checked', reason: NO_FAULT };
  const store = await run.open();
  const first = new Builder(seeded(run.suite.seed), A).make(null);
  await run.mustAppend(store, first, 'the first checkpoint');
  const hooks = run.faultHooks();
  await run.whileDown(hooks, async () => {
    const latest = await run.latest(store);
    if (latest.kind === 'null') throw new Stop("latest answered null while the storage was down: a store that can't read must reject, never answer null");
    if (latest.kind === 'value') throw new Stop(`latest answered ${run.read(latest, [['the first checkpoint', first]])} while the storage was down: it must reject`);
  });
  return undefined;
}

/** X2: while down, append rejects, never ok; after up(), the history is unchanged. */
async function failedAppendRejects(run: CheckRun): Promise<CheckOutcome | undefined> {
  if (run.suite.fault === undefined) return { status: 'not_checked', reason: NO_FAULT };
  const store = await run.open();
  const b = new Builder(seeded(run.suite.seed), A);
  const first = b.make(null);
  const second = b.make(first);
  await run.mustAppend(store, first, 'the first checkpoint');
  const hooks = run.faultHooks();
  await run.whileDown(hooks, async () => {
    const { answer } = await run.append(store, second);
    if (answer !== 'rejected' && answer !== 'late') throw new Stop(`an append answered ${run.said(answer)} while the storage was down: it must reject`);
  });
  const known = [['the first checkpoint', first], ['the second checkpoint', second]] as const;
  await run.expectLatest(store, first, known, (read) => `after up(), latest answered ${read}, not the checkpoint held before: the history changed`);
  return undefined;
}

/** X3: an already-aborted signal makes both calls reject, the history unchanged. */
async function abortedRejects(run: CheckRun): Promise<undefined> {
  const store = await run.open();
  const b = new Builder(seeded(run.suite.seed), A);
  const first = b.make(null);
  const second = b.make(first);
  await run.mustAppend(store, first, 'the first checkpoint');
  const known = [['the first checkpoint', first], ['the second checkpoint', second]] as const;
  const aborted = new AbortController();
  aborted.abort(new Error('MCPack: the conformance suite aborted this signal before the call.'));
  const read = run.unrefusedLatest(await run.latest(store, aborted.signal), known);
  if (read !== undefined) throw new Stop(`under an already-aborted signal, latest answered ${read}: it must reject with an Error`);
  const what = run.unrefused(await run.append(store, second, aborted.signal));
  if (what !== undefined) throw new Stop(`under an already-aborted signal, append answered ${what}: it must reject with an Error`);
  await run.expectLatest(store, first, known, (read) => `afterwards latest answered ${read}, not the checkpoint held before: the history changed`);
  return undefined;
}

/** X4 (local): a torn append is never returned, and the next append is judged against the last whole checkpoint. */
async function tornNeverReturned(run: CheckRun): Promise<CheckOutcome | undefined> {
  const store = await run.open();
  if (store.location === 'remote') return { status: 'skip', message: ATOMIC_REMOTE };
  if (run.suite.fault === undefined) return { status: 'not_checked', reason: NO_TEAR };
  const b = new Builder(seeded(run.suite.seed), A);
  const first = b.make(null);
  const torn = b.make(first);
  const next = changed(torn, { head: b.digest() });
  await run.mustAppend(store, first, 'the first checkpoint');
  const hooks = run.faultHooks();
  if (typeof hooks.tearNextAppend !== 'function') return { status: 'not_checked', reason: NO_TEAR };
  await run.hook("fault's tearNextAppend()", () => hooks.tearNextAppend!());
  const { answer } = await run.append(store, torn);
  if (answer !== 'rejected' && answer !== 'late') throw new Stop(`the torn append answered ${run.said(answer)}: an append that stopped partway must reject (docs/contracts.md §9.5 rule 4)`);
  // The instance that tore it, and a fresh one, as after a crash (docs/contracts.md §14.3, StoreOpener).
  for (const [whose, instance] of [['', store], ["a fresh instance's ", await run.open()]] as const) {
    const latest = await run.latest(instance);
    if (latest.kind === 'value' && recognised(latest.value, torn)) throw new Stop(`after the torn append, ${whose}latest returned the torn checkpoint`);
    if (latest.kind !== 'value' || !recognised(latest.value, first)) {
      throw new Stop(`after the torn append, ${whose}latest answered ${run.read(latest, [['the first checkpoint', first]])}, not the last whole checkpoint`);
    }
  }
  const again = await run.append(store, next);
  if (again.answer !== 'ok') throw new Stop(`the next append answered ${run.said(again.answer)}, not ok: it was not judged against the last whole checkpoint`);
  const known = [['the first checkpoint', first], ['the next checkpoint', next]] as const;
  await run.expectLatest(store, next, known, (read) => `latest answered ${read}, not the next checkpoint`);
  return undefined;
}

// ── Validation (V1–V2) ───────────────────────────────────────────────────────

/**
 * V1's malformed checkpoints: one for each refusal of `checkpointProblem`, in
 * its order (the ten fields twice: one missing, one extra). Each is `next`
 * with one thing broken, so a store that skips the check and judges by the
 * chain rule alone answers ok; only the array and the malformed `prev`, which
 * can't name the latest, would conflict. Where the field is text, it carries
 * `sentinel`.
 */
function malformedCases(r: Seeded, next: Checkpoint, sentinel: string): readonly (readonly [string, unknown])[] {
  const { ts: _ts, ...withoutTs } = next;
  return [
    ['an array, not an object', Object.freeze([next])],
    ['a missing field', Object.freeze(withoutTs)],
    ['an extra field', changed(next, { [`x-${sentinel}` as keyof Checkpoint]: sentinel })],
    ['v: 1', changed(next, { v: 1 })],
    ['a deployment that is not a deployment ID', changed(next, { deployment: `${next.deployment}/${sentinel}` })],
    ['a seq that is not a whole number', changed(next, { seq: next.seq + 0.5 })],
    ['evidenceSeq above seq', changed(next, { evidenceSeq: next.seq + 1 })],
    ['a head that is not a digest', changed(next, { head: `sha384:${sentinel}` })],
    ['an evidenceHead whose hex is too short', changed(next, { evidenceHead: next.evidenceHead.slice(0, -2) })],
    ['a policyHash that is not a sha384 digest', changed(next, { policyHash: `sha512:${Buffer.from(r.bytes(HEX_LENGTH.sha512 / 2)).toString('hex')}` })],
    ['a setting with an unknown hash method', changed(next, { setting: Object.freeze({ ...next.setting, alg: 'sha1' }) })],
    ['a negative ts', changed(next, { ts: -next.ts })],
    ['a prev that is neither null nor a digest', changed(next, { prev: next.prev!.slice(0, -1) })],
  ];
}

/**
 * What a refusal of `value` must not quote (V1): every field value in it, at
 * any depth, as text, and every run of {@link QUOTED_HEX_RUN} hex digits in
 * one. Left out, since a fixed text may hold them by chance: a hash method's
 * name, and numbers below {@link QUOTED_NUMBER_MIN} (`v`; V1 makes every
 * other number of its checkpoints larger).
 */
function quotable(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (typeof value === 'string') {
    if ((HASH_ALGS as readonly string[]).includes(value)) return out;
    out.add(value);
    for (const [hex] of value.matchAll(/[0-9a-f]{12,}/g)) {
      for (let i = 0; i + QUOTED_HEX_RUN <= hex.length; i += 1) out.add(hex.slice(i, i + QUOTED_HEX_RUN));
    }
  } else if (typeof value === 'number') {
    const whole = Math.trunc(Math.abs(value));
    if (whole >= QUOTED_NUMBER_MIN) out.add(String(Math.abs(value))).add(String(whole));
  } else if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value)) quotable(inner, out);
  }
  return out;
}

/** V1: a checkpoint failing checkpointProblem is rejected, never ok or conflict, quoting none of it; the history unchanged. */
async function malformedRejected(run: CheckRun): Promise<undefined> {
  const store = await run.open();
  const r = seeded(run.suite.seed);
  // Values a fixed text can't hold by chance: key IDs of their own, and every number but v from 100,000.
  const keyId = (prefix: string): string => `${prefix}-${Buffer.from(r.bytes(6)).toString('hex')}`;
  const b = new Builder(r, A, Object.freeze({ alg: 'sha384', contentKeyId: keyId('c'), principalKeyId: keyId('p') }));
  const first = b.make(null, { seq: 10 * QUOTED_NUMBER_MIN + r.int(90 * QUOTED_NUMBER_MIN), evidenceSeq: QUOTED_NUMBER_MIN + r.int(9 * QUOTED_NUMBER_MIN) });
  const next = b.make(first);
  const sentinel = `sentinel-${randomBytes(6).toString('hex')}`;
  /** The refusal of `cp` (rule 5), or the check stops: a rejection with an Error that quotes no value of `cp`. */
  const mustRefuse = async (cp: unknown, label: string, quoted: string): Promise<void> => {
    const written = await run.append(store, cp as Checkpoint);
    const what = run.unrefused(written);
    if (what !== undefined) throw new Stop(`${label} answered ${what}: ${MUST_REJECT_MALFORMED}`);
    const text = textOf(written.error);
    for (const q of quotable(cp)) {
      if (text.includes(q)) throw new Stop(`the rejection of ${quoted} quotes the checkpoint`);
    }
  };
  // The shape check runs before any read (rule 5), so an empty store refuses a malformed first checkpoint too.
  const badFirst = changed(first, { [`x-${sentinel}` as keyof Checkpoint]: sentinel });
  await mustRefuse(badFirst, 'on an empty store, a first checkpoint with an extra field', 'the first checkpoint with an extra field, on an empty store,');
  const empty = await run.latest(store);
  if (empty.kind !== 'null') throw new Stop(`after the refusal on an empty store, latest answered ${run.read(empty, [['the first checkpoint', first]])}, not null: the history changed`);
  await run.mustAppend(store, first, 'the first checkpoint');
  const cases = malformedCases(r, next, sentinel);
  for (const [i, [name, cp]] of cases.entries()) {
    await mustRefuse(cp, `case ${i + 1} of ${cases.length} (${name})`, `case ${i + 1} of ${cases.length} (${name})`);
  }
  await run.expectLatest(store, first, [['the first checkpoint', first]], (read) => `after the refusals, latest answered ${read}, not the checkpoint held before: the history changed`);
  return undefined;
}

/**
 * V2: an instance serving A rejects a well-formed checkpoint for B with an
 * Error that quotes none of it (as V1 judges quoting); both chains are
 * unchanged.
 */
async function otherDeploymentRejected(run: CheckRun): Promise<undefined> {
  const r = seeded(run.suite.seed);
  // Key IDs of their own, so V1's test for quoting holds (a fixed text can't hold them by chance).
  const keyId = (prefix: string): string => `${prefix}-${Buffer.from(r.bytes(6)).toString('hex')}`;
  const setting: HashSetting = Object.freeze({ alg: 'sha384', contentKeyId: keyId('c'), principalKeyId: keyId('p') });
  const a = new Builder(r, A, setting);
  const b = new Builder(r, B, setting);
  const a1 = a.make(null);
  const cases = [
    ["B's first checkpoint", b.make(null)],
    ["one extending A's latest", b.make(a1)],
  ] as const;
  const known = [["A's first checkpoint", a1], ...cases] as const;
  const forA = await run.open(A);
  await run.mustAppend(forA, a1, "A's first checkpoint");
  const forB = forA.location === 'remote' ? await run.open(B) : undefined;
  const before = forB === undefined ? undefined : await run.latest(forB);
  for (const [name, cp] of cases) {
    const written = await run.append(forA, cp);
    const what = run.unrefused(written);
    if (what !== undefined) {
      throw new Stop(`a well-formed checkpoint for deployment B (${name}), sent to the instance serving A, answered ${what}: it must be rejected with an Error`);
    }
    const text = textOf(written.error);
    for (const q of quotable(cp)) {
      if (text.includes(q)) throw new Stop(`the rejection of a checkpoint for deployment B (${name}) quotes the checkpoint`);
    }
  }
  await run.expectLatest(forA, a1, known, (read) => `A's latest answered ${read}, not A's first checkpoint: A's chain changed`);
  if (forB !== undefined && before !== undefined) {
    const after = await run.latest(forB);
    if (!sameLatest(before, after)) {
      throw new Stop(`B's latest changed: it answered ${run.read(before, known)} before the refused appends, and ${run.read(after, known)} after`);
    }
  }
  return undefined;
}

// ── The entry ────────────────────────────────────────────────────────────────

function spec(id: string, property: ConformanceProperty, run: () => Promise<CheckOutcome>): CheckSpec {
  return { id, property, level: 'required', run };
}

/**
 * Checks a checkpoint store against ADR-004 v1 (docs/contracts.md §9.5, §14.4):
 * C1–C6, R1–R4, X1–X4 and V1–V2, each on fresh storage the suite names.
 * Never throws for the store's faults; throws `MCPack: …` for options it
 * can't use. Every call is judged as core judges it, with core's 10 s
 * deadline, so a store that never answers takes about 2.5 minutes to report.
 * A correct store that never answers while it is down (X1, X2) costs one
 * more 10 s deadline in each check that gives up on an append, because the
 * check waits for that append to settle before it reads `latest`.
 *
 * @since v2.0 (Phase 20)
 */
export function checkCheckpointStore(open: StoreOpener, options?: CheckpointStoreCheckOptions): Promise<ConformanceReport> {
  return runStoreChecks(open, options, CHECKPOINT_READ_TIMEOUT_MS);
}

/**
 * The same checks with another deadline for each call: MCPack's own tests,
 * so a store that never answers costs milliseconds, not core's 10 s. Not
 * exported from `@llvs/mcpack/conformance`.
 *
 * @internal
 */
export function checkCheckpointStoreWithin(deadlineMs: number, open: StoreOpener, options?: CheckpointStoreCheckOptions): Promise<ConformanceReport> {
  return runStoreChecks(open, options, deadlineMs);
}

async function runStoreChecks(open: StoreOpener, options: CheckpointStoreCheckOptions | undefined, deadlineMs: number): Promise<ConformanceReport> {
  if (typeof open !== 'function') throw new TypeError('MCPack: checkCheckpointStore needs an opener: a function from { storage, deployment } to a CheckpointStore.');
  const o = readOptionsRecord(options, 'checkCheckpointStore', ['fault', 'wrongCredentials', 'seed', 'label']);
  if (o.fault !== undefined && typeof o.fault !== 'function') {
    throw new TypeError('MCPack: options.fault must be a function from { storage, deployment } to { down, up, tearNextAppend? }.');
  }
  if (o.wrongCredentials !== undefined && o.wrongCredentials !== null && typeof o.wrongCredentials !== 'function') {
    throw new TypeError('MCPack: options.wrongCredentials must be a function from { storage, deployment } to a CheckpointStore, or null.');
  }
  const seed = seedOption(o.seed);
  const label = labelOption(o.label);
  const suite: Suite = {
    open,
    fault: o.fault as CheckpointStoreCheckOptions['fault'],
    wrongCredentials: o.wrongCredentials as CheckpointStoreCheckOptions['wrongCredentials'],
    seed,
    deadlineMs,
    location: undefined,
  };
  const checks: CheckSpec[] = [
    spec('C1', 'compare_and_append', guarded(suite, 'C1', () => compareAndAppend(suite))),
    spec('C2', 'compare_and_append', guarded(suite, 'C2', unchangedByConflict)),
    spec('C3', 'compare_and_append', guarded(suite, 'C3', forkConflicts)),
    spec('C4', 'compare_and_append', guarded(suite, 'C4', lowerTs)),
    spec('C5', 'compare_and_append', guarded(suite, 'C5', (run) => concurrentRounds(run, 1))),
    spec('C6', 'compare_and_append', guarded(suite, 'C6', (run) => concurrentRounds(run, 2))),
    spec('R1', 'read_back', guarded(suite, 'R1', readBack)),
    spec('R2', 'read_back', guarded(suite, 'R2', freshInstance)),
    spec('R3', 'isolation', guarded(suite, 'R3', isolation)),
    spec('R4', 'read_back', guarded(suite, 'R4', wrongCredentials)),
    spec('X1', 'fail_closed', guarded(suite, 'X1', unreadableRejects)),
    spec('X2', 'fail_closed', guarded(suite, 'X2', failedAppendRejects)),
    spec('X3', 'fail_closed', guarded(suite, 'X3', abortedRejects)),
    spec('X4', 'fail_closed', guarded(suite, 'X4', tornNeverReturned)),
    spec('V1', 'validation', guarded(suite, 'V1', malformedRejected)),
    spec('V2', 'validation', guarded(suite, 'V2', otherDeploymentRejected)),
  ];
  const report = await runChecks('checkpoint_store', '', checks);
  const subject = label ?? (suite.location === undefined ? 'a checkpoint store that could not be opened' : `${suite.location} checkpoint store`);
  return Object.freeze({ ...report, subject });
}
