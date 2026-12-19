/**
 * The startup switch of hash method or key (ADR-004 decision 9; ADR-001
 * §4.7 item 10; red team RT-16, RT-17, RT-22; board Q5 (a), Q6b (a); R-19;
 * D-19-28; plan 19-15).
 *
 * A copy whose configured setting (method, content key ID, principal key ID)
 * differs from the journal's switches at startup, alone:
 * 1. **Alone** ({@link takePresenceForSwitch}): it asks for the presence lock
 *    exclusively, never upgrading a shared one, retrying with jitter until a
 *    deadline. On every busy retry it re-reads the journal's setting from
 *    complete batches (RT-17): once it equals its own, another copy switched,
 *    and it starts normally. Past the deadline it refuses (§11.1).
 * 2. **Closing** ({@link runStartupSwitch}), only when the method or the
 *    content key changes: every live hold and plan made under the old setting
 *    is closed in bounded batches ({@link CLOSE_BATCH_ITEMS}; RT-22). A
 *    pending call hold becomes `closed` and its sealed request is deleted;
 *    an executing one becomes `uncertain` (its call may have run) as the
 *    sweep's `copy_died` makes it, with the error class `switch`, its
 *    `uncertain` record and `hold.uncertain` event in the same batch
 *    (20-FIX-1; {@link runCloser}); a pending plan hold `expired`; a plan
 *    `closed`. A stopped switch is continued by the next start, and closing
 *    an item twice is a no-op: only live items are closed.
 * 3. **Announcing**, in one batch under the old setting: the `carried` list
 *    (dead letters and uncertain tombstones, by hold key, RT-16; and for a
 *    content-key change, every running usage window, rolling cap and
 *    admission counter, by state key, Q5 (a)), the retired key IDs, and the
 *    `switch` checkpoint.
 * 4. The caller then appends the announcement to the checkpoint store and
 *    waits for the acknowledgement, and only then writes this copy's `writer`
 *    record and serves (19-13 carry).
 *
 * A principal-key change alone closes nothing and lists nothing: stored
 * pseudonyms stay verifiable under the retired principal key, which stays
 * loaded verify-only (ADR-004 decision 9, QA LOW-7; CP-6).
 *
 * Switches are one-way: a weaker method or a retired key ID refuses startup
 * (the file store's `switchRefusal`; CP-4).
 *
 * @since v2.0 (Phase 19)
 */
import { randomBytes } from 'node:crypto';
import { canonicalise } from '../canonical.js';
import type { Principal } from '../contracts.js';
import { open, sealAd } from '../crypto/seal.js';
import type { SealedBlob } from '../crypto/seal.js';
import { createHoldStore, DEAD_LETTER_RETENTION_MS, holdKeyOf, requestKeyOf, storedPrincipalFields } from '../holds/hold-store.js';
import type { CallHoldRecord, HoldStore } from '../holds/hold-store.js';
import { legacyDecisionId, legacyHoldParts, legacyPlanHoldParts, legacyPlanParts } from '../holds/legacy.js';
import type { LegacyParts } from '../holds/legacy.js';
import { retiredRing } from '../keys/provider.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import { principalDigest } from '../plans/plan-store.js';
import type { PlanHoldRecord, PlanRecord } from '../plans/plan-store.js';
import { withRecords } from '../state/records.js';
import type { HashSetting, StateStore, Versioned } from '../state/store.js';
import { CARRIED_KEY, evidenceTagMismatch, sameSetting, zeroDigest } from './chain.js';
import { stateFits } from './compaction.js';
import type { FileStateStore } from './file-store.js';
import { SWITCH_NEEDS_ALONE } from './file-store.js';
import type { FileOps } from './fileops.js';
import { MAX_FRAME_BYTES, MAX_SEQ, RECORD_VERSION } from './format.js';
import type { LockProvider } from './locks.js';
import { inspectJournal } from './recover.js';

/** Items one closing batch closes at most (RT-22): far inside the 4 MiB batch with 16 KiB records. @since v2.0 (Phase 19) */
export const CLOSE_BATCH_ITEMS = 128;

/** How long a copy needing a switch waits for the other copies to stop (§11.1), and its retry step. @since v2.0 (Phase 19) */
export const SWITCH_PRESENCE_WAIT_MS = 10_000;
export const SWITCH_RETRY_MS = 100;

/**
 * The journal's active setting, read from its complete batches without a
 * lock (ADR-001 §4.7 item 10, RT-17), or null for an empty journal.
 *
 * @since v2.0 (Phase 19)
 */
export async function readJournalSetting(journalPath: string, fileOps: FileOps): Promise<HashSetting | null> {
  let report;
  try {
    report = await inspectJournal(journalPath, fileOps);
  } catch {
    return null;
  }
  // A newer MCPack's journal is refused, never read as the setting of what came before (21A, §4).
  if (report.damage?.kind === 'newer_format') throw new Error(report.message!);
  return report.setting;
}

/** Options of {@link takePresenceForSwitch}. @since v2.0 (Phase 19) */
export interface SwitchPresenceOptions {
  /** This copy's configured setting. */
  readonly setting: HashSetting;
  /** Re-reads the journal's setting (default: {@link readJournalSetting}). */
  readonly readSetting: () => Promise<HashSetting | null>;
  readonly waitMs?: number;
  readonly stepMs?: number;
  /** Sleeps; default `setTimeout` (tests). */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Jitter in [0, 1); default `Math.random`. */
  readonly random?: () => number;
}

/**
 * The presence lock for a switch (module comment, step 1): `'exclusive'`,
 * held exclusively, or `'switched'`, another copy switched to this copy's
 * setting meanwhile (nothing held; the caller takes it shared and opens
 * normally). Throws §11.1's refusal past the deadline.
 *
 * @since v2.0 (Phase 19)
 */
export async function takePresenceForSwitch(locks: LockProvider, options: SwitchPresenceOptions): Promise<'exclusive' | 'switched'> {
  const waitMs = options.waitMs ?? SWITCH_PRESENCE_WAIT_MS;
  const step = options.stepMs ?? SWITCH_RETRY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  let waited = 0;
  for (;;) {
    if (locks.tryExclusive('presence')) return 'exclusive';
    // RT-17: on every busy retry, read the journal's setting again; another copy may have switched.
    const now = await options.readSetting();
    if (now !== null && sameSetting(now, options.setting)) return 'switched';
    if (waited >= waitMs) throw new Error(SWITCH_NEEDS_ALONE);
    const pause = Math.round(step * (0.5 + random()));
    await sleep(pause);
    waited += pause;
  }
}

/** What {@link runStartupSwitch} did. @since v2.0 (Phase 19) */
export interface SwitchReport {
  readonly from: HashSetting;
  readonly to: HashSetting;
  /** Items closed: holds and plans, and the batches that closed them. */
  readonly closed: number;
  readonly closingBatches: number;
  /** Items newly on the carried list. */
  readonly carried: number;
  /** Holds whose pseudonym a principal-key change recomputed, and those it couldn't (no sealed request left). */
  readonly recomputed?: number;
  readonly notRecomputed?: number;
  /**
   * Running calls closed without their `uncertain` record and event (20-FIX-1; {@link runCloser}): no keys, a hold
   * ID that doesn't open, the old content key not loaded, or a record that wouldn't fit the old setting. They are
   * closed all the same, as before.
   */
  readonly unrecorded?: number;
  /**
   * Holds and plans written before 21A (`v: 1`) closed without their `hold.legacy` or `plan.legacy` record (21A-16b;
   * {@link legacyCloser}): the same causes as `unrecorded`. Closed all the same.
   */
  readonly legacyUnrecorded?: number;
}

/** Options of {@link runStartupSwitch}. @since v2.0 (Phase 19) */
export interface StartupSwitchOptions {
  /** The gate's time. */
  readonly now: () => number;
  /**
   * The configured keys (19-15): with them, a principal-key change recomputes
   * each hold's pseudonym from the caller in its sealed request (ADR-004
   * decision 9, QA LOW-7), so evidence about it carries the new key's tag. A
   * hold whose request is gone keeps the old one (`notRecomputed`).
   */
  readonly keys?: { readonly content: LoadedKeyRing; readonly principal: LoadedKeyRing; readonly request: LoadedKeyRing };
  /** Internal (tests, T-S3): runs before each closing batch, numbered from 0; a throw stops the switch there. */
  readonly beforeClosingBatch?: (index: number) => void | Promise<void>;
  readonly batchItems?: number;
  /**
   * The store the closing batches commit through (20-FIX-1). `serve.ts` gives the gate's (its upstream stamp and
   * D9) with the evidence profile applied, so a closed run's `uncertain` record discloses what the sweep's would
   * (19-05's one enforcement point). Default: the file store itself (tests).
   */
  readonly records?: StateStore;
  /** A tool's dead-letter retention in ms (the rulebook's, `deadLetterRetentionMs`); default 7 days. */
  readonly deadLetterMs?: (tool: string) => number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Usage windows and rolling caps (buckets, `windowSeconds`) still holding something at `now`. */
function windowLive(value: unknown, now: number): boolean {
  if (!isObject(value)) return false;
  if (Array.isArray(value['buckets'])) {
    const seconds = value['windowSeconds'];
    if (typeof seconds !== 'number' || seconds <= 0) return true;
    const width = Math.max(1000, Math.ceil((seconds * 1000) / 64));
    return (value['buckets'] as unknown[]).some((b) => Array.isArray(b) && typeof b[0] === 'number' && b[0] + width > now - seconds * 1000);
  }
  // An admission counter: live while it lists anything (open plans, holds, above-cap or unused instants).
  return ['open', 'holds', 'aboveCap', 'unused'].some((name) => Array.isArray(value[name]) && (value[name] as unknown[]).length > 0);
}

/**
 * The bytes of the `mcpack/carried` record's frame for `items`, as the writer would encode it at the largest sequence
 * number (`encodeRecord`: the canonical JSON of the record with its chain fields, here a state record's `seq`, `prev` and
 * `hash` at their longest under `alg`).
 */
export function carriedFrameBytes(items: Readonly<Record<string, HashSetting>>, alg: HashSetting['alg']): number {
  const digest = zeroDigest(alg);
  const record = { v: RECORD_VERSION, kind: 'state', key: CARRIED_KEY, value: { v: 0, items }, seq: MAX_SEQ, prev: digest, hash: digest };
  return Buffer.byteLength(canonicalise(record, { undefinedMembers: 'omit' }), 'utf8');
}

/** The text of a switch refused because its carried list doesn't fit one journal record (21A-18; A-28, round 4). */
export function carriedTooLargeMessage(count: number, bytes: number): string {
  return (
    `MCPack: the content-key switch would carry ${count} items made under the current key, more than one journal record holds ` +
    `(${bytes.toLocaleString('en-US')} bytes; the limit is ${MAX_FRAME_BYTES.toLocaleString('en-US')}). The switch changed nothing. ` +
    'Keep the current content key; a later release lifts this limit. See docs/journal.md ("Switching keys or the hash method").'
  );
}

/** A change one closing batch makes. */
interface Closing {
  readonly key: string;
  readonly version: number;
  readonly put: Readonly<Record<string, unknown>>;
}

/**
 * One item's part of a closing batch: the versions it expects and what it puts, and its `weight`, its share of the
 * batch's item budget. A recorded run writes two records of up to 16 KiB (the hold and its evidence record), so it
 * weighs 2, and a batch stays within RT-22's bound of {@link CLOSE_BATCH_ITEMS} records of 16 KiB.
 */
interface ClosingChange {
  readonly expect: Readonly<Record<string, number>>;
  readonly put: Readonly<Record<string, unknown>>;
  readonly weight: number;
}

const closingChange = (key: string, version: number, put: Readonly<Record<string, unknown>>): ClosingChange => ({ expect: { [key]: version }, put, weight: 1 });

/**
 * A hold store under the setting still active at the switch (the old content key, active or retired; the configured
 * principal and request keys), committing through `store`; undefined without keys or when the old content key isn't loaded.
 */
function oldHolds(
  from: HashSetting,
  now: number,
  store: StateStore,
  options: StartupSwitchOptions,
): { readonly holds: HoldStore; readonly content: LoadedKeyRing } | undefined {
  const keys = options.keys;
  const content = keys === undefined ? undefined : keys.content.active.id === from.contentKeyId ? keys.content : retiredRing(keys.content, from.contentKeyId);
  if (keys === undefined || content === undefined) return undefined;
  const holds = createHoldStore({
    store,
    contentKey: () => content,
    principalKey: () => keys.principal,
    requestKey: () => keys.request,
    now: () => now,
    ...(options.deadLetterMs === undefined ? {} : { deadLetterMs: options.deadLetterMs }),
  });
  return { holds, content };
}

/**
 * Closing a running call with its record (20-FIX-1): the hold store's settlement of its latest execution as
 * `uncertain` with the error class `switch`, the sweep's `copy_died` path (ADR-003 §5.4, §5.10): the execution and
 * the hold `uncertain`, a dead letter for its tool's retention, its sealed request kept, and one `uncertain` record
 * (`hold.uncertain`, `hold.switch`) and one `hold.uncertain` event in the same batch ("evidence before acting";
 * 19-FORMAT-DRAFT §3.5). The batch is written under the old setting, still the journal's: the hold is read under
 * the old content key and its record tagged with it, as a `copy_died` record before the switch would be.
 *
 * Gives undefined when the record can't be made: no keys, the old content key not loaded, a hold ID that doesn't
 * open (or names another hold), an execution that isn't running, or a record that wouldn't fit the old setting.
 * The caller then closes the hold without it ({@link SwitchReport.unrecorded}).
 */
function runCloser(
  from: HashSetting,
  now: number,
  store: StateStore,
  options: StartupSwitchOptions,
): (key: string, hold: Readonly<Record<string, unknown>>) => Promise<ClosingChange | undefined> {
  const old = oldHolds(from, now, store, options);
  if (old === undefined) return async () => undefined;
  const { holds, content } = old;
  return async (key, hold) => {
    try {
      const record = hold as unknown as CallHoldRecord;
      const holdId = holds.holdIdOf(key, record);
      const latest = record.executions.at(-1);
      if (latest === undefined || holdKeyOf(content, holdId) !== key) return undefined;
      const parts = await holds.executionParts({
        holdId,
        executionId: latest.id,
        outcome: 'uncertain',
        errorClass: 'switch',
        decisionId: `swt_${randomBytes(16).toString('base64url')}`,
        late: false,
        now,
      });
      if (parts === undefined || parts.evidence.some((r) => evidenceTagMismatch(r as unknown as Readonly<Record<string, unknown>>, from) !== null)) {
        return undefined;
      }
      const batch = withRecords({ expect: parts.expect, put: parts.put }, parts);
      return { expect: batch.expect ?? {}, put: batch.put, weight: 2 };
    } catch {
      return undefined;
    }
  };
}

/**
 * Ending a `v: 1` item with the legacy pass's own parts (contracts draft 4, "Inside a content-key switch"; A-26): the
 * `expired` record with `hold.legacy` or `plan.legacy` and its `hold.expired` event, or the `plan` record with
 * `plan.legacy`, built under the setting still active here, as {@link runCloser} builds a closed run's record. Each
 * gives undefined when the record can't be made (no keys, the old content key not loaded, a hold ID that doesn't open
 * or names another hold, a record that wouldn't fit the old setting); the caller then closes the item as before and
 * counts it in {@link SwitchReport.legacyUnrecorded}.
 */
function legacyCloser(
  from: HashSetting,
  now: number,
  store: StateStore,
  options: StartupSwitchOptions,
): {
  readonly hold: (key: string, version: number, hold: Readonly<Record<string, unknown>>) => Promise<ClosingChange | undefined>;
  readonly planHold: (key: string, version: number, hold: Readonly<Record<string, unknown>>) => Promise<ClosingChange | undefined>;
  readonly plan: (key: string, version: number, plan: Readonly<Record<string, unknown>>) => Promise<ClosingChange | undefined>;
} {
  const old = oldHolds(from, now, store, options);
  /** The parts as a closing change, or undefined when a record wouldn't fit the old setting. */
  const change = (parts: LegacyParts): ClosingChange | undefined => {
    if (parts.evidence.some((r) => evidenceTagMismatch(r as unknown as Readonly<Record<string, unknown>>, from) !== null)) return undefined;
    const batch = withRecords({ expect: parts.expect, put: parts.put }, { evidence: parts.evidence, events: parts.events });
    return { expect: batch.expect ?? {}, put: batch.put, weight: 2 };
  };
  /** Whether the record's hold ID opens and names this key (as {@link runCloser} checks it). */
  const named = (key: string, record: { readonly sealedId?: SealedBlob; readonly contentHash: string }): boolean =>
    old !== undefined && holdKeyOf(old.content, old.holds.holdIdOf(key, record)) === key;
  const attempt = async (build: () => Promise<LegacyParts> | LegacyParts): Promise<ClosingChange | undefined> => {
    try {
      return change(await build());
    } catch {
      return undefined;
    }
  };
  return {
    hold: async (key, version, value) => {
      const record = value as unknown as CallHoldRecord;
      if (old === undefined) return undefined;
      return attempt(async () => {
        if (!named(key, record)) throw new Error('hold ID');
        return legacyHoldParts(old.holds, store, key, version, record, now, legacyDecisionId());
      });
    },
    planHold: async (key, version, value) => {
      const record = value as unknown as PlanHoldRecord;
      if (old === undefined) return undefined;
      return attempt(() => {
        if (!named(key, record)) throw new Error('hold ID');
        return legacyPlanHoldParts(old.holds, key, version, record, now, legacyDecisionId());
      });
    },
    plan: async (key, version, value) => attempt(() => legacyPlanParts(key, version, value as unknown as PlanRecord, now, legacyDecisionId())),
  };
}

/** A running call closed without its record: the hold `uncertain`, a dead letter until `deadLetterUntil`, and its latest execution too while it is running. */
function uncertainRun(hold: Readonly<Record<string, unknown>>, deadLetterUntil: number): Record<string, unknown> {
  const executions = Array.isArray(hold['executions']) ? (hold['executions'] as unknown[]) : [];
  const latest = executions.at(-1);
  const marked = isObject(latest) && latest['outcome'] === 'running' ? { executions: [...executions.slice(0, -1), { ...latest, outcome: 'uncertain', errorClass: 'switch' }] } : {};
  return { ...hold, ...marked, status: 'uncertain', deadLetterUntil };
}

/**
 * Steps 2 and 3 of the switch (module comment) on a store opened with
 * `switching`. The caller holds the presence lock exclusively.
 *
 * @since v2.0 (Phase 19)
 */
export async function runStartupSwitch(store: FileStateStore, options: StartupSwitchOptions): Promise<SwitchReport> {
  if (!store.switchPending) throw new Error('MCPack: internal: no startup switch is pending.');
  const from = store.activeSetting;
  const to = store.configuredSetting;
  const scan = async (prefix: string): Promise<(readonly [string, Versioned<unknown>])[]> => {
    const out: (readonly [string, Versioned<unknown>])[] = [];
    for await (const entry of store.scan(prefix)) out.push(entry);
    return out;
  };
  const now = options.now();
  const items = options.batchItems ?? CLOSE_BATCH_ITEMS;
  // Only a method or content-key change closes and carries (a principal-key change alone doesn't).
  const closesItems = to.alg !== from.alg || to.contentKeyId !== from.contentKeyId;
  let closed = 0;
  let closingBatches = 0;
  let listed = 0;
  let unrecorded = 0;
  let legacyUnrecorded = 0;
  const current = (await store.get(CARRIED_KEY))?.value;
  const carried: Record<string, HashSetting> =
    isObject(current) && isObject(current['items']) ? { ...(current['items'] as Record<string, HashSetting>) } : {};

  if (closesItems) {
    const commitTo = options.records ?? store;
    // The carried list this switch will write, measured before the first closing batch (21A-18): a list one record can't
    // hold stops the start with nothing closed, where the encoder would throw at every start after the closing batches
    // had closed the old key's holds and plans. The closing batches change no record the list names but a running
    // call's hold, which becomes a dead letter (`uncertain`), so it is counted as one now.
    const holdEntries = await scan('hold/');
    const willCarry: Record<string, HashSetting> = { ...carried };
    for (const [key, entry] of holdEntries) {
      const hold = entry.value;
      if (!isObject(hold) || stateFits(key, hold, to) || Object.hasOwn(willCarry, key)) continue;
      if (hold['status'] === 'uncertain' || (hold['status'] === 'executing' && hold['kind'] !== 'plan')) willCarry[key] = from;
    }
    if (to.contentKeyId !== from.contentKeyId) {
      for (const prefix of ['rolling/', 'usage/', 'admission/']) {
        for (const [key, entry] of await scan(prefix)) {
          if (stateFits(key, entry.value, to) || Object.hasOwn(willCarry, key) || !windowLive(entry.value, now)) continue;
          willCarry[key] = from;
        }
      }
    }
    const frameBytes = carriedFrameBytes(willCarry, from.alg);
    if (frameBytes > MAX_FRAME_BYTES) throw new Error(carriedTooLargeMessage(Object.keys(willCarry).length, frameBytes));
    const closeRun = runCloser(from, now, commitTo, options);
    const endLegacy = legacyCloser(from, now, commitTo, options);
    const closings: ClosingChange[] = [];
    for (const [key, entry] of holdEntries) {
      const hold = entry.value;
      if (!isObject(hold) || stateFits(key, hold, to) || Object.hasOwn(carried, key)) continue;
      const status = hold['status'];
      if (hold['kind'] === 'plan') {
        if (status === 'pending') {
          // A `v: 1` plan hold ends with the pass's own record (21A-16b); one that can't be recorded closes as before.
          const recorded = hold['v'] === 1 ? await endLegacy.planHold(key, entry.version, hold) : undefined;
          if (hold['v'] === 1 && recorded === undefined) legacyUnrecorded += 1;
          closings.push(recorded ?? closingChange(key, entry.version, { [key]: { ...hold, status: 'expired' } }));
        }
      } else if (status === 'pending' || status === 'approved') {
        const recorded = hold['v'] === 1 ? await endLegacy.hold(key, entry.version, hold) : undefined;
        if (recorded !== undefined) {
          closings.push(recorded);
          continue;
        }
        if (hold['v'] === 1) legacyUnrecorded += 1;
        const put: Record<string, unknown> = { [key]: { ...hold, status: 'closed', finishedAt: now }, [requestKeyOf(key)]: null };
        const dedupeKey = hold['dedupeKey'];
        if (typeof dedupeKey === 'string') put[dedupeKey] = null;
        closings.push(closingChange(key, entry.version, put));
      } else if (status === 'executing') {
        // Its call may have run: a dead letter, carried, never closed (ADR-003 §5.4, §5.10), with its record (20-FIX-1).
        const recorded = await closeRun(key, hold);
        if (recorded === undefined) {
          unrecorded += 1;
          const tool = hold['tool'];
          const keep = (typeof tool === 'string' ? options.deadLetterMs?.(tool) : undefined) ?? DEAD_LETTER_RETENTION_MS;
          closings.push(closingChange(key, entry.version, { [key]: uncertainRun(hold, now + keep) }));
        } else {
          closings.push(recorded);
        }
      }
    }
    for (const [key, entry] of await scan('plan/')) {
      const plan = entry.value;
      if (!isObject(plan) || plan['status'] === 'closed') continue;
      const recorded = plan['v'] === 1 ? await endLegacy.plan(key, entry.version, plan) : undefined;
      if (plan['v'] === 1 && recorded === undefined) legacyUnrecorded += 1;
      closings.push(recorded ?? closingChange(key, entry.version, { [key]: { ...plan, status: 'closed' } }));
    }
    // Bounded batches (RT-22), each a compare-and-set on what it closes, by weight (ClosingChange).
    const batches: ClosingChange[][] = [];
    let room = 0;
    for (const c of closings) {
      if (c.weight > room) {
        batches.push([]);
        room = items;
      }
      batches[batches.length - 1]!.push(c);
      room -= c.weight;
    }
    for (const part of batches) {
      await options.beforeClosingBatch?.(closingBatches);
      const expect: Record<string, number> = {};
      const put: Record<string, unknown> = {};
      for (const c of part) {
        Object.assign(expect, c.expect);
        Object.assign(put, c.put);
      }
      const result = await commitTo.commit({ expect, put });
      if (!result.ok) throw new Error(`MCPack: the switch couldn't close the old holds and plans (${result.conflict}); start again.`);
      closed += part.length;
      closingBatches += 1;
    }

    // The carried list (RT-16; Q5 (a)): dead letters and uncertain tombstones, then running windows and counters.
    for (const [key, entry] of await scan('hold/')) {
      const hold = entry.value;
      if (!isObject(hold) || hold['status'] !== 'uncertain' || stateFits(key, hold, to) || Object.hasOwn(carried, key)) continue;
      carried[key] = from;
      listed += 1;
    }
    if (to.contentKeyId !== from.contentKeyId) {
      for (const prefix of ['rolling/', 'usage/', 'admission/']) {
        for (const [key, entry] of await scan(prefix)) {
          if (stateFits(key, entry.value, to) || Object.hasOwn(carried, key) || !windowLive(entry.value, now)) continue;
          carried[key] = from;
          listed += 1;
        }
      }
    }
  }
  // A principal-key change (QA LOW-7): each hold's pseudonym recomputed from the caller its sealed request names.
  let recomputed = 0;
  let notRecomputed = 0;
  if (to.principalKeyId !== from.principalKeyId && options.keys !== undefined) {
    const { principal, request } = options.keys;
    const writes: Closing[] = [];
    for (const [key, entry] of await scan('hold/')) {
      const hold = entry.value as Record<string, unknown>;
      if (!isObject(hold) || typeof hold['principalKey'] !== 'string' || hold['principalKey'].startsWith(`hmac-sha384:${to.principalKeyId}:`)) continue;
      const caller = await callerOf(store, request, key, hold);
      if (caller === undefined) {
        notRecomputed += 1;
        continue;
      }
      writes.push({ key, version: entry.version, put: { [key]: { ...hold, principalKey: principalDigest(principal, caller) } } });
    }
    for (let i = 0; i < writes.length; i += items) {
      const part = writes.slice(i, i + items);
      const expect: Record<string, number> = {};
      const put: Record<string, unknown> = {};
      for (const w of part) {
        expect[w.key] = w.version;
        Object.assign(put, w.put);
      }
      const result = await store.commit({ expect, put });
      if (!result.ok) throw new Error(`MCPack: the switch couldn't recompute the holds' pseudonyms (${result.conflict}); start again.`);
      recomputed += part.length;
    }
  }
  await store.announceSwitch({ carried: closesItems ? sortedRecord(carried) : null });
  return { from, to, closed, closingBatches, carried: listed, recomputed, notRecomputed, unrecorded, legacyUnrecorded };
}

/**
 * The quota key of the caller a hold's sealed request names, read as
 * `storedPrincipalFields` says (a request sealed before the rename names it
 * `budgetKey`; draft §8.1), or undefined when the request is gone or doesn't
 * open. Only the key, to recompute the pseudonym: nothing runs, so the
 * principal isn't put through draft §7's check.
 */
async function callerOf(store: FileStateStore, request: LoadedKeyRing, key: string, hold: Record<string, unknown>): Promise<Pick<Principal, 'quotaKey'> | undefined> {
  try {
    const contentHash = String(hold['contentHash']);
    // The hold ID is sealed with the hold's key as associated data (hold-store's holdIdOf).
    const holdId = Buffer.from(open(request, hold['sealedId'] as SealedBlob, sealAd('request', `id:${key}`, contentHash))).toString('utf8');
    const sealed = (await store.get<SealedBlob>(requestKeyOf(key)))?.value;
    if (sealed === undefined) return undefined;
    const stored = JSON.parse(Buffer.from(open(request, sealed, sealAd('request', holdId, contentHash))).toString('utf8')) as { principal?: unknown };
    const principal = storedPrincipalFields(stored.principal);
    return isObject(principal) && typeof principal['quotaKey'] === 'string' ? { quotaKey: principal['quotaKey'] } : undefined;
  } catch {
    return undefined;
  }
}

function sortedRecord(items: Record<string, HashSetting>): Record<string, HashSetting> {
  const out: Record<string, HashSetting> = {};
  for (const key of Object.keys(items).sort()) out[key] = items[key]!;
  return out;
}
