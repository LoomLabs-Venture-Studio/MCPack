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
 *    an executing one becomes `uncertain` (its call may have run); a pending
 *    plan hold `expired`; a plan `closed`. A stopped switch is continued by
 *    the next start, and closing an item twice is a no-op: only live items are
 *    closed.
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
import type { Principal } from '../contracts.js';
import { open, sealAd } from '../crypto/seal.js';
import type { SealedBlob } from '../crypto/seal.js';
import { DEAD_LETTER_RETENTION_MS, requestKeyOf, storedPrincipalFields } from '../holds/hold-store.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import { principalDigest } from '../plans/plan-store.js';
import type { HashSetting, Versioned } from '../state/store.js';
import { CARRIED_KEY, sameSetting } from './chain.js';
import { stateFits } from './compaction.js';
import type { FileStateStore } from './file-store.js';
import { SWITCH_NEEDS_ALONE } from './file-store.js';
import type { FileOps } from './fileops.js';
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
  try {
    return (await inspectJournal(journalPath, fileOps)).setting;
  } catch {
    return null;
  }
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

/** A change one closing batch makes. */
interface Closing {
  readonly key: string;
  readonly version: number;
  readonly put: Readonly<Record<string, unknown>>;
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
  const current = (await store.get(CARRIED_KEY))?.value;
  const carried: Record<string, HashSetting> =
    isObject(current) && isObject(current['items']) ? { ...(current['items'] as Record<string, HashSetting>) } : {};

  if (closesItems) {
    const closings: Closing[] = [];
    for (const [key, entry] of await scan('hold/')) {
      const hold = entry.value;
      if (!isObject(hold) || stateFits(key, hold, to) || Object.hasOwn(carried, key)) continue;
      const status = hold['status'];
      if (hold['kind'] === 'plan') {
        if (status === 'pending') closings.push({ key, version: entry.version, put: { [key]: { ...hold, status: 'expired' } } });
      } else if (status === 'pending' || status === 'approved') {
        const put: Record<string, unknown> = { [key]: { ...hold, status: 'closed', finishedAt: now }, [requestKeyOf(key)]: null };
        const dedupeKey = hold['dedupeKey'];
        if (typeof dedupeKey === 'string') put[dedupeKey] = null;
        closings.push({ key, version: entry.version, put });
      } else if (status === 'executing') {
        // Its call may have run: a dead letter, carried, never closed (ADR-003 §5.4, §5.10).
        closings.push({ key, version: entry.version, put: { [key]: { ...hold, status: 'uncertain', deadLetterUntil: now + DEAD_LETTER_RETENTION_MS } } });
      }
    }
    for (const [key, entry] of await scan('plan/')) {
      const plan = entry.value;
      if (!isObject(plan) || plan['status'] === 'closed') continue;
      closings.push({ key, version: entry.version, put: { [key]: { ...plan, status: 'closed' } } });
    }
    // Bounded batches (RT-22), each a compare-and-set on what it closes.
    for (let i = 0; i < closings.length; i += items) {
      await options.beforeClosingBatch?.(closingBatches);
      const part = closings.slice(i, i + items);
      const expect: Record<string, number> = {};
      const put: Record<string, unknown> = {};
      for (const c of part) {
        expect[c.key] = c.version;
        Object.assign(put, c.put);
      }
      const result = await store.commit({ expect, put });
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
  return { from, to, closed, closingBatches, carried: listed, recomputed, notRecomputed };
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
