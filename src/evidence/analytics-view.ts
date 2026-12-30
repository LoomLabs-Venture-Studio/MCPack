/**
 * The analytics view (D-19-33; REQ-v2-analytics-view; board Q6a): v1.1's
 * `call` and `denial` events, read from evidence records instead of written
 * beside them. Searches and misses are not decisions, so they have no
 * record: they stay in the engine's in-memory `AnalyticsStore`, and query
 * text never reaches evidence.
 *
 * **Where the records come from.** {@link AnalyticsView.observe} wraps the
 * gate's one store (every module that writes evidence commits through it), so
 * the view takes the records this copy commits, once the store reports the
 * commit succeeded. {@link AnalyticsView.applyJournal} takes the records this
 * copy reads from the journal that another copy wrote, as catch-up applies
 * them. Both feed one bounded list, so calls and denials cover every copy
 * the view has heard from. Nothing is persisted for the view: it starts
 * empty with the process, like v1.1's events.
 *
 * **The mapping** (19-RESEARCH §8):
 * - a `completed` caller record with outcome `allow` is a `call`, whatever
 *   the tool answered: evidence keeps no result status, so a handler that
 *   threw or answered `isError` made a completed call (v1.1 counted only
 *   results without `isError`);
 * - a `denied` caller record is a `denial`, with the tool as recorded: a name
 *   outside the gate's snapshot (or over 128 bytes) is its keyed hash
 *   `hmac-sha384:<content key ID>:<hex>`, never the name;
 * - three `denied` records are not a refused use of a tool, and are left
 *   out: a check-back (`hold.check_back`, a question about a held call;
 *   nothing ran), a malformed `call_tool` (`call_tool.shape`, no tool named)
 *   and a raw-scan refusal (`tool: null`, refused before it parsed);
 * - a `completed` record of a call that was never sent (`call.not_sent`:
 *   proxy mode, or a run whose start was recorded too late) is left out too:
 *   the tool server never saw it;
 * - nothing else is an event: `authorized`, `held`, `uncertain`, `expired`,
 *   `approval` and `dead_letter` records (an approval attempt on an unknown
 *   hold records `tool: ''` there), `plan` records (a refused
 *   `declare_intent` is a `plan` record with outcome `deny`), `completed`
 *   records with outcome `deny` (a failed side-effect-free call, an approved
 *   run refused at run time, an operator release) and gate records;
 * - `role` is the caller's role as recorded, `''` for none (v1.1's
 *   `role ?? ''`); `ts` is the record's gate time.
 *
 * An event copies only `tool`, `role` and `ts`: never the pseudonym, the
 * argument hash, facts, arguments, or decision, plan or hold IDs.
 *
 * **Cost.** On a commit the view looks at the batch's evidence keys (a
 * prefix test and a few field reads per record) and, for a batch with an
 * event, attaches one reaction to the commit's own promise; the caller still
 * awaits the store's promise. No I/O, no decoding, no record of its own.
 *
 * **Without evidence** (board Q1 (b), D-19-04): a role-only deployment (no
 * journal, no rulebook, no risk engine) builds no records, so the gate tells
 * the view what each decision's record would have said instead
 * ({@link AnalyticsView.note}), at the same decision points. The mapping is
 * the same function either way ({@link usageEventOfFields}), so
 * `getAnalytics()` answers the same with or without evidence.
 *
 * @since v2.0 (Phase 19)
 */
import type { JournalRecord } from '../journal/format.js';
import { EVIDENCE_PREFIX } from '../state/records.js';
import type { CallerEvidencePhase, CommitBatch, CommitOptions, EvidenceRecord, Outcome, StateStore } from '../state/store.js';
import type { AnalyticsEvent } from '../types.js';

/** The view keeps the last 10,000 calls and denials, as v1.1's store kept 10,000 events. @since v2.0 (Phase 19) */
export const ANALYTICS_VIEW_MAX_EVENTS = 10_000;

/** A `call` or `denial` event. @since v2.0 (Phase 19) */
export type UsageEvent = Extract<AnalyticsEvent, { type: 'call' | 'denial' }>;

/** `denied` records that refuse no use of a tool (module comment). */
const NOT_A_TOOL_DENIAL: ReadonlySet<string> = new Set(['hold.check_back', 'call_tool.shape']);

/**
 * What the mapping reads of a caller record: its phase, outcome, tool as
 * recorded (a `ToolRef`'s `tool`, or null for a tool-less refusal), role,
 * gate time and rules fired.
 *
 * @since v2.0 (Phase 19)
 */
export interface UsageFields {
  readonly phase: CallerEvidencePhase;
  readonly outcome: Outcome;
  readonly tool: string | null;
  readonly role: string | null;
  readonly ts: number;
  readonly rulesFired: readonly string[];
}

/**
 * The event a caller record with these fields is, if any (module comment,
 * "The mapping"). {@link usageEventOf} reads a record through it, and a
 * deployment without evidence passes the fields its record would have had.
 *
 * @since v2.0 (Phase 19)
 */
export function usageEventOfFields(fields: UsageFields): UsageEvent | undefined {
  const { tool } = fields;
  if (typeof tool !== 'string') return undefined;
  if (fields.phase === 'completed') {
    if (fields.rulesFired.includes('call.not_sent')) return undefined;
    return fields.outcome === 'allow' ? { type: 'call', tool, role: fields.role ?? '', ts: fields.ts } : undefined;
  }
  if (fields.phase !== 'denied') return undefined;
  for (const rule of fields.rulesFired) if (NOT_A_TOOL_DENIAL.has(rule)) return undefined;
  return { type: 'denial', tool, role: fields.role ?? '', ts: fields.ts };
}

/**
 * The event an evidence record is, if any (module comment, "The mapping").
 *
 * @since v2.0 (Phase 19)
 */
export function usageEventOf(record: EvidenceRecord): UsageEvent | undefined {
  // A gate record names no caller and no tool.
  if (!('principalKey' in record)) return undefined;
  return usageEventOfFields(record);
}

/**
 * Calls and denials from evidence records, bounded.
 *
 * @since v2.0 (Phase 19)
 */
export interface AnalyticsView {
  /**
   * `store`, except that the events of the evidence records a batch writes
   * join the view once the commit succeeds: when its promise resolves `ok`,
   * or, for a durable batch that missed its durable wait, when it lands
   * later (`onLate`). A refused, failed or rejected commit adds nothing. A
   * `durable: false` batch joins it when it is queued; one that then loses
   * and is made again (its committer listens for `onLost`) counts once.
   * The returned store keeps the original's gate clock.
   */
  observe(store: StateStore): StateStore;
  /** Records another copy wrote, as this copy reads them from the journal (catch-up); records of other kinds are skipped. */
  applyJournal(records: Iterable<JournalRecord>): void;
  /**
   * A decision of a deployment without evidence (D-19-04): the fields its
   * caller record would have had. The event, if any, joins the view at once,
   * as a record's would once committed.
   */
  note(fields: UsageFields): void;
  /** The events, oldest first (a fresh array). */
  events(): UsageEvent[];
  /** How many events the view holds. */
  readonly size: number;
  /** Forget every event. */
  clear(): void;
}

/**
 * A view keeping the last `maxEvents` events (default 10,000; a
 * non-positive or fractional bound clamps as `AnalyticsStore`'s does).
 * Adding an event is O(1): a full view overwrites its oldest slot.
 *
 * @since v2.0 (Phase 19)
 */
export function createAnalyticsView(maxEvents: number = ANALYTICS_VIEW_MAX_EVENTS): AnalyticsView {
  const max = Math.max(1, Math.floor(maxEvents));
  let ring: UsageEvent[] = [];
  /** Once full, the oldest event's slot. */
  let oldest = 0;

  const add = (event: UsageEvent): void => {
    if (ring.length < max) {
      ring.push(event);
      return;
    }
    ring[oldest] = event;
    oldest = (oldest + 1) % max;
  };

  /** Records counted while they were only queued, whose batch then lost: made again, each counts no second time (22-15). */
  const counted = new Set<string>();

  /** The events of a batch's evidence records, each with its record's key, or undefined when it has none. */
  const eventsOf = (batch: CommitBatch): { readonly key: string; readonly event: UsageEvent }[] | undefined => {
    let found: { readonly key: string; readonly event: UsageEvent }[] | undefined;
    for (const key of Object.keys(batch.put)) {
      if (!key.startsWith(EVIDENCE_PREFIX)) continue;
      const record = batch.put[key];
      if (record === null || typeof record !== 'object') continue;
      const event = usageEventOf(record as EvidenceRecord);
      if (event !== undefined) (found ??= []).push({ key, event });
    }
    return found;
  };

  const observe = (store: StateStore): StateStore => {
    const commit: StateStore['commit'] = (batch, opts) => {
      const found = eventsOf(batch);
      if (found === undefined) return store.commit(batch, opts);
      // Once, whichever way the batch is known to have landed.
      let ended = false;
      const land = (): void => {
        if (ended) return;
        ended = true;
        for (const { key, event } of found) if (!counted.delete(key)) add(event);
      };
      const lose = (conflict: string): void => {
        if (ended) for (const { key } of found) counted.add(key);
        ended = true;
        opts?.onLost?.(conflict);
      };
      const options: CommitOptions | undefined =
        opts?.durable === false
          ? opts.onLost === undefined ? opts : { ...opts, onLost: lose }
          : {
              ...opts,
              onLate: () => {
                land();
                opts?.onLate?.();
              },
            };
      const committed = store.commit(batch, options);
      // Registered before the caller's own reaction, so the events are in the view when it resumes.
      committed.then(
        (result) => {
          if (result.ok) land();
        },
        () => undefined,
      );
      return committed;
    };
    const observed: StateStore = {
      durability: store.durability,
      sharing: store.sharing,
      open: () => store.open(),
      get: (key, opts) => store.get(key, opts),
      getMany: (keys, opts) => store.getMany(keys, opts),
      commit,
      scan: (prefix, opts) => store.scan(prefix, opts),
      close: () => store.close(),
    };
    const clock: unknown = (store as { readonly clock?: unknown }).clock;
    return clock === undefined ? observed : Object.assign(observed, { clock });
  };

  return {
    observe,
    applyJournal(records) {
      for (const record of records) {
        if (record.kind !== 'evidence') continue;
        const event = usageEventOf(record.record as unknown as EvidenceRecord);
        if (event !== undefined) add(event);
      }
    },
    note(fields) {
      const event = usageEventOfFields(fields);
      if (event !== undefined) add(event);
    },
    events: () => (oldest === 0 ? ring.slice() : ring.slice(oldest).concat(ring.slice(0, oldest))),
    get size() {
      return ring.length;
    },
    clear() {
      ring = [];
      oldest = 0;
      counted.clear();
    },
  };
}
