/**
 * Hold-event delivery: the single delivery duty (ADR-004 decision 11;
 * ADR-001 §4.7 item 8; D-18-05, D-18-08).
 *
 * Every hold event is written to the state store's outbox (`outbox/<eventId>`)
 * in the same batch as the change it reports (`withRecords`), so an event
 * exists exactly when the change does. This duty reads the outbox and hands
 * each event to every {@link HoldEventSubscriber} whose scope covers the hold:
 *
 * - **Order.** Events go out in `seq` order: the store version of the batch
 *   that wrote them (one store-wide counter, one step per batch). The stored
 *   event's `seq` is the placeholder 0 until Phase 19's journal assigns it at
 *   write time; the delivered event carries the version. Events of one batch
 *   share a `seq` and are ordered by event ID; a delivery never splits them.
 * - **Only from the disk.** On the journal an event goes out once its batch is
 *   on disk, whichever copy wrote it: a copy's batch can be read before its
 *   `fsync`, and a power cut then undoes what it reports. The duty flushes it
 *   if it must ({@link HoldEventTail.untilOnDisk}); an event that can't be
 *   flushed in time waits for a later poll, with those after it.
 * - **Scope** (red team RT-25). The tenant and roles of an event are read from
 *   its hold record, with the filter the approver API applies (rule AR rules 2
 *   and 3): the hold's tenant, and for a call hold its approver role and
 *   `alsoApprovedBy`, for a plan hold every role in `approverRoles` (D-18-42).
 *   For a dead letter the roles that act on the tool's dead letters are
 *   added (`deadLetterRoles`): its dead-letter role, and its override role
 *   when it has one (18-12 review round 1).
 *   An event whose hold has no tenant, or whose record is gone or past its
 *   tombstone, reaches no subscriber, and no subscriber's `missed` count
 *   changes. The tenant is never copied into the outbox: outbox entries
 *   outlive the hold record, and past the tombstone the store keeps nothing of
 *   the caller (18-11 R1-1).
 * - **Isolation.** Each subscriber has its own cursor, queue, retry loop and
 *   bounded backlog. One delivery is in flight per subscriber, abandoned
 *   after `deliveryTimeoutMs` (its signal aborts) and retried with
 *   exponential backoff, so a slow or failing subscriber delays only itself.
 * - **Bounded backlog.** When a subscriber's queue is full, its oldest
 *   undelivered events are dropped and counted in `missed`, which its next
 *   delivery carries. That delivery is sent at the next retry even when no new
 *   event arrives in its scope.
 * - **At least once.** A subscriber's acknowledged position is stored under
 *   `outbox-cursor/<name>`; a new duty resumes after it. A subscriber with no
 *   stored position starts at the beginning of the outbox. A retry, a restart
 *   or another copy taking the duty can deliver an event again with the same
 *   `eventId`; subscribers deduplicate by it.
 * - **Passing over.** A position also moves past events outside a
 *   subscriber's scope, without a delivery, so that a subscriber with no holds
 *   of its own doesn't hold them in the outbox for ever. It moves only while
 *   the subscriber has nothing queued or in flight (a `missed` count waits
 *   with queued events), to
 *   the last event read (on disk): at most one commit per subscriber per read.
 *
 * Events carry no authority (TM-65): nothing here changes hold state.
 *
 * **Reading** (D-19-23; plan 19-12). On the journal, the duty tails it: each
 * poll catches up on other copies' batches and reads only the records after
 * its position (`readAfter`), never the whole outbox, across restarts too
 * (the position is the lowest acknowledged one). On a store without a tail
 * (the in-memory store of a deployment without a journal) each poll scans
 * `outbox/` and keeps the entries past what it has read, as in Phase 18.
 *
 * **One copy at a time** (ADR-001 §4.7 item 8). With a journal, delivery is a
 * single duty (`src/journal/duties.ts`): the copy that holds it delivers;
 * when it loses the duty the delivery is suspended, and taken up again from
 * the stored positions when it holds it again. Its position commits carry
 * the duty's fence, so a copy that lost the duty can't move a position.
 *
 * **Pruning** is compaction's (19-15): {@link outboxRetention} gives the
 * lowest position the configured subscribers acknowledged; positions of
 * subscribers no longer configured are ignored.
 *
 * @since v2.0 (Phase 18)
 */
import { PERSISTED_LIMITS } from '../contracts.js';
import { alternatesOf } from '../holds/hold-store.js';
import type { CallHoldRecord } from '../holds/hold-store.js';
import { refusedOnFence } from '../journal/duties.js';
import type { JournalRecord } from '../journal/format.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import { holdKeyOf } from '../plans/plan-store.js';
import type { PlanHoldRecord } from '../plans/plan-store.js';
import { OUTBOX_PREFIX } from '../state/records.js';
import type { HoldEvent, HoldEventType, HoldStatus, StateStore } from '../state/store.js';

// ─── The ADR-004 contract ───────────────────────────────────────────────────────

/**
 * Receives hold events from the deployment's single delivery duty. Scoped and isolated (red team RT-25): it gets only
 * events for holds in its scope, through its own cursor and bounded backlog, so a slow subscriber delays only itself.
 * Must deduplicate by eventId. Core ships an in-process callback and a signed webhook.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldEventSubscriber {
  readonly name: string;
  /** The tenant, and the approver or dead-letter roles, whose holds it hears about: the filter the approver API applies to lists (ADR-004 decision 10). */
  readonly scope: { readonly tenant: string; readonly roles: readonly string[] };
  /** `missed`: events in its scope dropped from its own backlog since its last delivery; it should then list holds to resynchronise. A delivery may carry no events, only a `missed` count. */
  deliver(delivery: { readonly events: readonly HoldEvent[]; readonly missed: number }, signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
}

// ─── Options and status ─────────────────────────────────────────────────────────

/**
 * @since v2.0 (Phase 18)
 */
export interface HoldEventDeliveryOptions {
  /** The content key ring: an event's hold record is found under its keyed hold ID. */
  readonly contentKey: () => LoadedKeyRing;
  /** The gate clock, in milliseconds: a hold past its tombstone is out of every scope. */
  readonly now: () => number;
  /**
   * The roles that act on a tool's dead letters, added to a dead letter's
   * roles: the rulebook's `deadLetter.role`, plus `deadLetter.overrideRole`
   * when set (`deadLetterRolesOf` in `src/approvals/dead-letter.ts`); none for
   * a tool without `deadLetter`.
   */
  readonly deadLetterRoles?: (tool: string) => readonly string[];
  /**
   * A tool's rule, as far as the hold's alternates need it (`rulebook.tools[tool]`): a `v: 1` hold's `alsoApprovedBy`
   * counts in its audience only when the hold's role is the rule's own `hold.approverRole`, as for the roles that may
   * decide it (`alternatesOf`, contracts draft 4, N6). A `v: 2` hold stores them already filtered. Without it a `v: 1`
   * hold has no alternates.
   */
  readonly ruleOf?: (tool: string) => { readonly hold?: { readonly approverRole: string } } | undefined;
  /** Outbox read interval. Default 1,000 ms. */
  readonly pollIntervalMs?: number;
  /** First retry delay after a failed delivery, doubled per failure up to `retryMaxMs`. Default 1,000 ms. */
  readonly retryInitialMs?: number;
  /** Longest retry delay. Default 60,000 ms. */
  readonly retryMaxMs?: number;
  /** A delivery not settled by then is aborted and counts as failed. Default 30,000 ms. */
  readonly deliveryTimeoutMs?: number;
  /** Most undelivered events kept per subscriber; older ones are dropped into `missed`. Default 1,000. */
  readonly backlog?: number;
  /** Most events per delivery (one batch's events are never split). Default 100. */
  readonly maxBatch?: number;
  /**
   * The journal's tail (plan 19-12; D-19-23): each poll catches up, then
   * reads only the records after its position. Without it, each poll scans
   * `outbox/` (the in-memory store).
   */
  readonly tail?: HoldEventTail;
  /**
   * The delivery duty's fence (plan 19-12): added to every position's
   * compare-and-set; null when this copy doesn't hold the duty, and then no
   * position is stored.
   */
  readonly fence?: () => Readonly<Record<string, number>> | null;
  /**
   * Told when a position's commit is refused on the fence's key (carry 27,
   * D-20-18; `DutyHandle.fenceRefused`): the duty re-reads its epoch record
   * at once, so the next attempt carries a renewed fence.
   */
  readonly fenceRefused?: (fence: Readonly<Record<string, number>>) => void;
}

/**
 * What the delivery reads of the journal (plan 19-12).
 *
 * @since v2.0 (Phase 19)
 */
export interface HoldEventTail {
  /** Catch up on other copies' batches. */
  catchUp(): Promise<void>;
  /** Durable records after `seq`, in order, at most `limit`. */
  readAfter(seq: number, opts?: { readonly limit?: number }): Promise<readonly JournalRecord[]>;
  /** Whether the record at `seq`, once read, is on disk: flushes it if that isn't known, and is false when that takes too long. */
  untilOnDisk(seq: number): Promise<boolean>;
}

/**
 * One subscriber's state, for metrics and tests.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldEventSubscriberStatus {
  readonly name: string;
  /** Events waiting, not counting a delivery in flight. */
  readonly queued: number;
  /** Events dropped since the last delivery that carried a `missed` count. */
  readonly missed: number;
  /** The position: acknowledged, or passed over because out of scope. */
  readonly ackedThroughSeq: number;
  readonly delivering: boolean;
  readonly delivered: number;
  readonly failures: number;
}

/**
 * @since v2.0 (Phase 18)
 */
export interface HoldEventDeliveryStatus {
  /** The highest outbox `seq` read. */
  readonly readThroughSeq: number;
  /** Events no subscriber's scope can cover: the hold has no tenant, or its record is gone or past its tombstone. */
  readonly unscoped: number;
  /** Outbox entries that are not hold events. */
  readonly malformed: number;
  /** Outbox reads that failed (retried at the next poll). */
  readonly readFailures: number;
  /** Acknowledged or passed-over positions that could not be stored (tried again later). */
  readonly cursorFailures: number;
  readonly subscribers: readonly HoldEventSubscriberStatus[];
}

/**
 * The delivery duty of one copy.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldEventDelivery {
  /** Load the acknowledged positions, read the outbox once and keep reading every `pollIntervalMs`. */
  start(): Promise<void>;
  /** Read the outbox now (after any read in progress) and hand new events to the subscribers. */
  poll(): Promise<void>;
  /** Stop for good: timers cleared, deliveries in flight aborted; resolves once positions being stored are written. */
  stop(): Promise<void>;
  /**
   * Pause (the copy lost the delivery duty, plan 19-12): timers cleared,
   * deliveries in flight aborted, queues dropped, positions being stored
   * awaited. A later {@link HoldEventDelivery.start} loads the stored
   * positions again and goes on from there. Counters are kept.
   */
  suspend(): Promise<void>;
  status(): HoldEventDeliveryStatus;
}

// ─── Constants ──────────────────────────────────────────────────────────────────

/** Key prefix of the stored acknowledged positions. */
export const CURSOR_PREFIX = 'outbox-cursor/';

export const HOLD_EVENT_DEFAULTS = Object.freeze({
  pollIntervalMs: 1_000,
  retryInitialMs: 1_000,
  retryMaxMs: 60_000,
  deliveryTimeoutMs: 30_000,
  backlog: 1_000,
  maxBatch: 100,
});

/** Every `HoldEventType` (ADR-004 decision 11). */
export const HOLD_EVENT_TYPES: ReadonlySet<HoldEventType> = new Set<HoldEventType>([
  'hold.created',
  'hold.decided',
  'hold.completed',
  'hold.uncertain',
  'hold.expired',
]);

/** Every `HoldStatus`. */
const HOLD_STATUSES: ReadonlySet<HoldStatus> = new Set<HoldStatus>([
  'pending',
  'approved',
  'executing',
  'completed',
  'failed',
  'uncertain',
  'not_done',
  'refused',
  'denied',
  'expired',
  'closed',
]);

/** Subscriber names, role names and event IDs: at most this many UTF-16 units. */
const NAME_MAX = 128;
/** The longest canonical tenant (D-17-16): a 32-byte namespace, `/` and a label, in UTF-8 bytes. */
const TENANT_BYTES = 32 + 1 + PERSISTED_LIMITS.subjectBytes;
/** Tries to store an acknowledged position against concurrent writers. */
const CURSOR_ATTEMPTS = 4;
/** Journal records per tail read. */
const TAIL_PAGE = 1_024;

/** A journal record's seq, whatever its kind. */
function seqOfRecord(record: JournalRecord): number {
  return record.kind === 'evidence' ? record.record.seq : record.seq;
}

// ─── Events ─────────────────────────────────────────────────────────────────────

const isText = (value: unknown, max = NAME_MAX): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;

/**
 * A hold event read from the outbox or a webhook body, rebuilt with only the
 * ADR-004 fields (plus a plan hold's `approverRoles`, D-18-42) and frozen;
 * undefined if it isn't one. `seq` replaces the stored one when given.
 *
 * @internal
 */
export function parseHoldEvent(value: unknown, seq?: number): HoldEvent | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const at = v['at'];
  const eventSeq = seq ?? v['seq'];
  if (
    v['v'] !== 0 ||
    !isText(v['eventId']) ||
    !HOLD_EVENT_TYPES.has(v['type'] as HoldEventType) ||
    !isText(v['holdId']) ||
    (v['kind'] !== 'call' && v['kind'] !== 'plan') ||
    !HOLD_STATUSES.has(v['status'] as HoldStatus) ||
    !isText(v['approverRole']) ||
    !Number.isSafeInteger(eventSeq) ||
    (eventSeq as number) < 0 ||
    typeof at !== 'number' ||
    !Number.isFinite(at)
  ) {
    return undefined;
  }
  const roles = v['approverRoles'];
  if (roles !== undefined && (!Array.isArray(roles) || !roles.every((r) => isText(r)))) return undefined;
  return Object.freeze({
    v: 0 as const,
    eventId: v['eventId'] as string,
    type: v['type'] as HoldEventType,
    holdId: v['holdId'] as string,
    kind: v['kind'] as 'call' | 'plan',
    status: v['status'] as HoldStatus,
    approverRole: v['approverRole'] as string,
    seq: eventSeq as number,
    at,
    ...(roles === undefined ? {} : { approverRoles: Object.freeze([...(roles as string[])]) }),
  });
}

// ─── Subscribers ────────────────────────────────────────────────────────────────

/**
 * A subscriber scope, checked and copied: a tenant and at least one role.
 *
 * @internal
 */
export function checkScope(scope: unknown, where: string): HoldEventSubscriber['scope'] {
  if (typeof scope !== 'object' || scope === null) {
    throw new Error(`MCPack: ${where}.scope must be an object { tenant, roles }.`);
  }
  const { tenant, roles } = scope as Record<string, unknown>;
  if (typeof tenant !== 'string' || tenant === '' || Buffer.byteLength(tenant, 'utf8') > TENANT_BYTES) {
    throw new Error(`MCPack: ${where}.scope.tenant must be a canonical tenant (a non-empty string of at most ${TENANT_BYTES} bytes).`);
  }
  if (!Array.isArray(roles) || roles.length === 0 || !roles.every((r) => isText(r))) {
    throw new Error(`MCPack: ${where}.scope.roles must be a non-empty array of role names.`);
  }
  return Object.freeze({ tenant, roles: Object.freeze([...(roles as string[])]) });
}

/** The subscribers, each with its checked, frozen scope (what the duty filters on, whatever the object does later). */
function checkSubscribers(
  subscribers: unknown,
): readonly { readonly subscriber: HoldEventSubscriber; readonly scope: HoldEventSubscriber['scope'] }[] {
  if (!Array.isArray(subscribers) || subscribers.length === 0) {
    throw new Error('MCPack: hold-event delivery needs a non-empty array of subscribers.');
  }
  const names = new Set<string>();
  return subscribers.map((s: unknown, i) => {
    const where = `hold-event subscriber ${i}`;
    if (typeof s !== 'object' || s === null) throw new Error(`MCPack: ${where} must be an object { name, scope, deliver }.`);
    const sub = s as HoldEventSubscriber;
    if (!isText(sub.name)) throw new Error(`MCPack: ${where}.name must be a non-empty string of at most ${NAME_MAX} characters.`);
    if (names.has(sub.name)) throw new Error(`MCPack: two hold-event subscribers are named ${JSON.stringify(sub.name)}.`);
    names.add(sub.name);
    const scope = checkScope(sub.scope, where);
    if (typeof sub.deliver !== 'function') throw new Error(`MCPack: ${where}.deliver must be a function.`);
    return { subscriber: sub, scope };
  });
}

function positive(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`MCPack: hold-event delivery ${name} must be a positive integer, but it is ${String(value)}.`);
  }
  return value;
}

// ─── The duty ───────────────────────────────────────────────────────────────────

interface Queued {
  readonly seq: number;
  readonly event: HoldEvent;
}

interface Lane {
  readonly subscriber: HoldEventSubscriber;
  readonly tenant: string;
  readonly roles: ReadonlySet<string>;
  readonly cursorKey: string;
  /** Events at or below this were acknowledged before this duty started. */
  from: number;
  acked: number;
  /** The position known to be in the store. */
  stored: number;
  queue: Queued[];
  missed: number;
  busy: boolean;
  failuresInARow: number;
  retry: ReturnType<typeof setTimeout> | undefined;
  controller: AbortController | undefined;
  saving: Promise<void>;
  delivered: number;
  failures: number;
}

type HoldView = Partial<Pick<CallHoldRecord, 'v' | 'alsoApprovedBy' | 'deadLetterUntil'>> &
  Partial<Pick<PlanHoldRecord, 'approverRoles'>> & {
    readonly kind: 'call' | 'plan';
    readonly tool: string;
    readonly approverRole: string;
    readonly tenant?: string;
    readonly tombstoneUntil?: number;
  };

interface Audience {
  readonly tenant: string;
  readonly roles: ReadonlySet<string>;
}

/**
 * The delivery duty over a store's outbox. Nothing runs until `start()` (or
 * `poll()`); `stop()` ends it.
 *
 * @since v2.0 (Phase 18)
 */
export function createHoldEventDelivery(
  store: StateStore,
  subscribers: readonly HoldEventSubscriber[],
  options: HoldEventDeliveryOptions,
): HoldEventDelivery {
  const subs = checkSubscribers(subscribers);
  if (typeof options?.contentKey !== 'function' || typeof options.now !== 'function') {
    throw new Error('MCPack: hold-event delivery needs the content key ring and the gate clock.');
  }
  const pollIntervalMs = positive(options.pollIntervalMs, HOLD_EVENT_DEFAULTS.pollIntervalMs, 'pollIntervalMs');
  const retryInitialMs = positive(options.retryInitialMs, HOLD_EVENT_DEFAULTS.retryInitialMs, 'retryInitialMs');
  const retryMaxMs = positive(options.retryMaxMs, HOLD_EVENT_DEFAULTS.retryMaxMs, 'retryMaxMs');
  const deliveryTimeoutMs = positive(options.deliveryTimeoutMs, HOLD_EVENT_DEFAULTS.deliveryTimeoutMs, 'deliveryTimeoutMs');
  const backlog = positive(options.backlog, HOLD_EVENT_DEFAULTS.backlog, 'backlog');
  const maxBatch = positive(options.maxBatch, HOLD_EVENT_DEFAULTS.maxBatch, 'maxBatch');
  const tail = options.tail;

  const lanes: Lane[] = subs.map(({ subscriber, scope }) => ({
    subscriber,
    tenant: scope.tenant,
    roles: new Set(scope.roles),
    cursorKey: `${CURSOR_PREFIX}${encodeURIComponent(subscriber.name)}`,
    from: 0,
    acked: 0,
    stored: 0,
    queue: [],
    missed: 0,
    busy: false,
    failuresInARow: 0,
    retry: undefined,
    controller: undefined,
    saving: Promise.resolve(),
    delivered: 0,
    failures: 0,
  }));

  let stopped = false;
  let started = false;
  /** Paused (plan 19-12): this copy lost the delivery duty. A send that finishes then hands nothing on. */
  let suspended = false;
  let readThrough = 0;
  /** The highest `seq` of an event handed to the lanes or found to be in no one's scope. */
  let lastEvent = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let loading: Promise<void> | undefined;
  let reading: Promise<void> = Promise.resolve();
  const counters = { unscoped: 0, malformed: 0, readFailures: 0, cursorFailures: 0 };

  // ── Acknowledged positions ──

  const storedSeq = (value: unknown): number => {
    const seq = (value as { seq?: unknown } | undefined)?.seq;
    return Number.isSafeInteger(seq) && (seq as number) > 0 ? (seq as number) : 0;
  };

  const loadCursors = async (): Promise<void> => {
    for (const lane of lanes) {
      try {
        lane.from = lane.acked = lane.stored = storedSeq((await store.get(lane.cursorKey))?.value);
      } catch {
        // Unreadable: start at the beginning; subscribers deduplicate by event ID.
        counters.readFailures += 1;
      }
    }
    readThrough = Math.min(...lanes.map((l) => l.from));
    lastEvent = 0;
  };

  const persist = async (lane: Lane): Promise<void> => {
    for (let attempt = 0; attempt < CURSOR_ATTEMPTS; attempt += 1) {
      const found = await store.get(lane.cursorKey, { fresh: true });
      const seq = lane.acked;
      if (storedSeq(found?.value) >= seq) {
        lane.stored = storedSeq(found?.value);
        return;
      }
      // The duty's fence (plan 19-12): a copy that lost the duty stores no position.
      const fence = options.fence?.() ?? (options.fence === undefined ? {} : null);
      if (fence === null) throw new Error('not the delivery duty');
      const done = await store.commit({
        expect: { ...fence, [lane.cursorKey]: found?.version ?? 0 },
        put: { [lane.cursorKey]: { v: 1, seq } },
      });
      if (done.ok) {
        lane.stored = seq;
        return;
      }
      if (refusedOnFence(fence, done)) options.fenceRefused?.(fence);
    }
    throw new Error('conflict');
  };

  const saveCursor = (lane: Lane): void => {
    lane.saving = lane.saving
      .then(() => persist(lane))
      .catch(() => {
        counters.cursorFailures += 1;
      });
  };

  // ── Scope ──

  const audienceOf = async (event: HoldEvent): Promise<Audience | undefined> => {
    const found = await store.get<HoldView>(holdKeyOf(options.contentKey(), event.holdId));
    const record = found?.value;
    if (record === undefined || typeof record.tenant !== 'string') return undefined;
    if (record.tombstoneUntil !== undefined && options.now() >= record.tombstoneUntil) return undefined;
    const roles = new Set<string>();
    if (record.kind === 'plan') {
      for (const role of record.approverRoles ?? [record.approverRole]) roles.add(role);
    } else {
      roles.add(record.approverRole);
      for (const role of alternatesOf({ v: record.v ?? 1, approverRole: record.approverRole, alsoApprovedBy: record.alsoApprovedBy ?? [] }, options.ruleOf?.(record.tool))) roles.add(role);
      if (event.status === 'uncertain' || record.deadLetterUntil !== undefined) {
        for (const role of options.deadLetterRoles?.(record.tool) ?? []) roles.add(role);
      }
    }
    return { tenant: record.tenant, roles };
  };

  const covers = (lane: Lane, audience: Audience): boolean => {
    if (lane.tenant !== audience.tenant) return false;
    for (const role of audience.roles) if (lane.roles.has(role)) return true;
    return false;
  };

  // ── Reading the outbox ──

  const read = async (): Promise<void> => {
    if (stopped || suspended) return;
    const fresh: Queued[] = [];
    let top = readThrough;
    let malformed = 0;
    const scoped: [Queued, Audience | undefined][] = [];
    try {
      if (tail !== undefined) {
        // The journal's tail (D-19-23): only what follows the position, never the whole outbox.
        await tail.catchUp();
        for (;;) {
          const records = await tail.readAfter(top, { limit: TAIL_PAGE });
          let waits = false;
          for (const record of records) {
            waits = record.kind === 'event' && !(await tail.untilOnDisk(record.seq));
            if (waits) break;
            top = seqOfRecord(record);
            if (record.kind !== 'event') continue;
            const event = parseHoldEvent(record.event, record.seq);
            if (event === undefined) malformed += 1;
            else fresh.push({ seq: record.seq, event });
          }
          if (waits || records.length < TAIL_PAGE || stopped) break;
        }
      } else {
        for await (const [, entry] of store.scan(OUTBOX_PREFIX)) {
          if (entry.version <= readThrough) continue;
          top = Math.max(top, entry.version);
          const event = parseHoldEvent(entry.value, entry.version);
          if (event === undefined) malformed += 1;
          else fresh.push({ seq: entry.version, event });
        }
      }
      fresh.sort((a, b) => a.seq - b.seq || (a.event.eventId < b.event.eventId ? -1 : 1));
      // Every audience first: a failed read hands nothing out and is read again whole.
      for (const item of fresh) scoped.push([item, await audienceOf(item.event)]);
    } catch {
      counters.readFailures += 1;
      return;
    }
    if (stopped || suspended) return;
    readThrough = top;
    counters.malformed += malformed;
    for (const [item, audience] of scoped) {
      if (audience === undefined) {
        counters.unscoped += 1;
        continue;
      }
      for (const lane of lanes) {
        if (item.seq > lane.from && covers(lane, audience)) enqueue(lane, item);
      }
    }
    lastEvent = Math.max(lastEvent, fresh.at(-1)?.seq ?? 0);
    for (const lane of lanes) {
      pump(lane);
      passOver(lane);
    }
  };

  /**
   * A lane with nothing queued or in flight has nothing of its own up to the last event read: its position
   * moves there, and is stored (again, if an earlier try failed).
   */
  const passOver = (lane: Lane): void => {
    // A `missed` count waiting always has events queued behind it (the backlog keeps at least one).
    if (lane.busy || lane.queue.length > 0) return;
    lane.acked = Math.max(lane.acked, lastEvent);
    if (lane.acked > lane.stored) saveCursor(lane);
  };

  const enqueue = (lane: Lane, item: Queued): void => {
    lane.queue.push(item);
    trim(lane);
  };

  /** Drop the oldest undelivered events past the backlog into `missed`. */
  const trim = (lane: Lane): void => {
    const over = lane.queue.length - backlog;
    if (over > 0) {
      lane.queue.splice(0, over);
      lane.missed += over;
    }
  };

  // ── Delivering ──

  /** Whole batches (one `seq`) up to `maxBatch` events; always at least one batch. */
  const takeChunk = (lane: Lane): Queued[] => {
    let end = 0;
    while (end < lane.queue.length) {
      const seq = lane.queue[end]!.seq;
      let next = end;
      while (next < lane.queue.length && lane.queue[next]!.seq === seq) next += 1;
      if (end > 0 && next > maxBatch) break;
      end = next;
    }
    return lane.queue.splice(0, end);
  };

  const pump = (lane: Lane): void => {
    if (stopped || suspended || lane.busy || lane.retry !== undefined) return;
    if (lane.queue.length === 0 && lane.missed === 0) return;
    void send(lane);
  };

  const backOff = (lane: Lane): void => {
    const delay = Math.min(retryMaxMs, retryInitialMs * 2 ** Math.min(lane.failuresInARow, 30));
    lane.failuresInARow += 1;
    lane.retry = setTimeout(() => {
      lane.retry = undefined;
      pump(lane);
    }, delay);
    lane.retry.unref?.();
  };

  /** Put events back at the front (oldest first) and drop past the backlog. */
  const restore = (lane: Lane, items: readonly Queued[], missed: number): void => {
    lane.queue.unshift(...items);
    lane.missed += missed;
    trim(lane);
  };

  const send = async (lane: Lane): Promise<void> => {
    lane.busy = true;
    const chunk = takeChunk(lane);
    const missed = lane.missed;
    lane.missed = 0;
    const controller = new AbortController();
    lane.controller = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('timeout'));
      }, deliveryTimeoutMs);
      timer.unref?.();
    });
    let acked: number | undefined;
    try {
      const delivery = Object.freeze({ events: Object.freeze(chunk.map((q) => q.event)), missed });
      const answer = await Promise.race([(async () => lane.subscriber.deliver(delivery, controller.signal))(), timedOut]);
      const seq = (answer as { ackedThroughSeq?: unknown } | undefined)?.ackedThroughSeq;
      if (Number.isSafeInteger(seq)) acked = seq as number;
    } catch {
      // A rejection or a timeout: retried below.
    } finally {
      clearTimeout(timer);
      lane.controller = undefined;
      lane.busy = false;
    }
    if (stopped || suspended) return;
    if (acked === undefined) {
      lane.failures += 1;
      restore(lane, chunk, missed);
      backOff(lane);
      return;
    }
    // Acknowledged: never past what this delivery carried.
    const last = chunk.length === 0 ? lane.acked : Math.min(acked, chunk[chunk.length - 1]!.seq);
    const unacked = chunk.filter((q) => q.seq > last);
    lane.delivered += chunk.length - unacked.length;
    if (last > lane.acked) {
      lane.acked = last;
      saveCursor(lane);
    }
    if (unacked.length > 0) {
      lane.failures += 1;
      restore(lane, unacked, 0);
      backOff(lane);
      return;
    }
    lane.failuresInARow = 0;
    pump(lane);
  };

  // ── Lifecycle ──

  const load = (): Promise<void> => (loading ??= loadCursors());

  const poll = async (): Promise<void> => {
    await load();
    reading = reading.then(read);
    return reading;
  };

  const schedule = (): void => {
    if (stopped || suspended) return;
    pollTimer = setTimeout(() => {
      void poll().then(schedule);
    }, pollIntervalMs);
    pollTimer.unref?.();
  };

  /** Timers cleared and deliveries in flight aborted; resolves once positions being stored are written. */
  const halt = async (): Promise<void> => {
    clearTimeout(pollTimer);
    pollTimer = undefined;
    for (const lane of lanes) {
      clearTimeout(lane.retry);
      lane.retry = undefined;
      lane.controller?.abort();
    }
    await Promise.all(lanes.map((l) => l.saving));
  };

  return Object.freeze({
    async start(): Promise<void> {
      if (started || stopped) return;
      started = true;
      suspended = false;
      await poll();
      schedule();
    },
    poll,
    async stop(): Promise<void> {
      stopped = true;
      await halt();
    },
    async suspend(): Promise<void> {
      if (stopped) return;
      suspended = true;
      started = false;
      await halt();
      // A read never rejects: it counts its own failures.
      await reading;
      // The next start reads the stored positions again: what another copy acknowledged meanwhile counts.
      loading = undefined;
      for (const lane of lanes) {
        lane.queue = [];
        lane.missed = 0;
        lane.failuresInARow = 0;
      }
    },
    status(): HoldEventDeliveryStatus {
      return Object.freeze({
        readThroughSeq: readThrough,
        ...counters,
        subscribers: Object.freeze(
          lanes.map((l) =>
            Object.freeze({
              name: l.subscriber.name,
              queued: l.queue.length,
              missed: l.missed,
              ackedThroughSeq: l.acked,
              delivering: l.busy,
              delivered: l.delivered,
              failures: l.failures,
            }),
          ),
        ),
      });
    },
  });
}

/**
 * What compaction may drop from the outbox (D-19-23; plan 19-12, for 19-15):
 * the lowest position the configured subscribers acknowledged, read from
 * their stored positions (`outbox-cursor/<name>`). A subscriber with no
 * stored position counts as 0; positions of subscribers no longer configured
 * are ignored. Events at or below `ackedThroughSeq` every configured
 * subscriber acknowledged or passed over. Events outside a subscriber's bounded backlog
 * (`backlog` events in its scope after its position) may be dropped too;
 * that needs each event's scope, which compaction reads with the hold
 * records it keeps.
 *
 * @since v2.0 (Phase 19)
 */
export async function outboxRetention(
  store: Pick<StateStore, 'get'>,
  subscriberNames: readonly string[],
): Promise<{ readonly ackedThroughSeq: number; readonly subscribers: Readonly<Record<string, number>> }> {
  const subscribers: Record<string, number> = {};
  for (const name of subscriberNames) {
    const seq = (((await store.get(`${CURSOR_PREFIX}${encodeURIComponent(name)}`))?.value as { seq?: unknown } | undefined)?.seq);
    subscribers[name] = Number.isSafeInteger(seq) && (seq as number) > 0 ? (seq as number) : 0;
  }
  const values = Object.values(subscribers);
  return Object.freeze({ ackedThroughSeq: values.length === 0 ? 0 : Math.min(...values), subscribers: Object.freeze(subscribers) });
}
