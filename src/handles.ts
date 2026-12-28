import { randomBytes } from 'node:crypto';

// ─── Constants ──────────────────────────────────────────────────────────────

/**
 * Prefix of session handles (`ses_…`), the optional schema-delivery state of
 * `search_tools` (ADR-001 §2, D-17-23).
 *
 * @since v2.0 (Phase 17)
 */
export const SESSION_HANDLE_PREFIX = 'ses_';

const DEFAULT_TTL_MS = 7_200_000; // 2 hours
const DEFAULT_MAX_PER_OWNER = 64;
const DEFAULT_MAX_TOTAL = 100_000;
const DEFAULT_SWEEP_INTERVAL_MS = 900_000; // 15 minutes
/** The largest delay `setInterval` accepts; a larger one fires after 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** Three or four lower-case letters and an underscore: `ses_`, `pln_`, `hold_`. */
const PREFIX_PATTERN = /^[a-z]{3,4}_$/;

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * Options for {@link HandleStore}.
 *
 * @since v2.0 (Phase 17)
 */
export interface HandleStoreOptions {
  /** Handle prefix: three or four lower-case letters and `_` (`'ses_'`; `'pln_'` and `'hold_'` in Phase 18). */
  readonly prefix: string;
  /** Sliding idle lifetime of an unpinned handle in milliseconds. Default 7,200,000 (2 hours). */
  readonly ttlMs?: number;
  /** Live unpinned handles one owner may hold; minting one more evicts the owner's least recently used. Default 64. */
  readonly maxPerOwner?: number;
  /** Unpinned handles the whole store may hold; minting one more evicts the least recently used of any owner. Default 100,000. */
  readonly maxTotal?: number;
  /** Clock in milliseconds. Default `Date.now`. Tests inject their own. */
  readonly now?: () => number;
  /** Interval of the sweep that deletes expired handles, in milliseconds. Default 900,000 (15 minutes). The timer is unref'd. */
  readonly sweepIntervalMs?: number;
}

interface HandleRecord<T> {
  readonly handle: string;
  readonly owner: string;
  readonly value: T;
  lastActive: number;
  /** Neighbours in the store-wide recency list of unpinned handles; unset for pinned ones. */
  older: HandleRecord<T> | undefined;
  newer: HandleRecord<T> | undefined;
}

// ─── HandleStore ────────────────────────────────────────────────────────────

/**
 * In-memory store of server-minted handles, each bound to the principal that
 * minted it (D-17-23, R-1: no state keyed by transport session).
 *
 * - A handle is the prefix plus 24 bytes from `node:crypto` in base64url:
 *   192 random bits, 32 characters.
 * - Every lookup names the caller's owner (the principal's quota key). An
 *   unknown handle, an expired handle, a non-string and another owner's
 *   handle all answer `undefined`, and a lookup by another owner changes
 *   nothing: no TTL refresh, no recency change, no deletion (IH-2).
 * - Unpinned handles have a sliding idle TTL, expire lazily on their owner's
 *   lookup and are deleted by a periodic sweep whose timer is unref'd.
 * - Each owner holds at most `maxPerOwner` unpinned handles (default 64), and
 *   the store at most `maxTotal` (default 100,000). Minting past the owner's
 *   cap evicts that owner's least recently used handle; minting past the
 *   total evicts the least recently used unpinned handle of any owner. Both
 *   are O(1). The store-wide order is a doubly linked list, not a Map:
 *   V8 leaves deleted Map entries as holes until it rehashes, so taking the
 *   first key of a large Map whose front keeps being deleted is not O(1). Each
 *   owner's order is a recency-ordered Map of at most `maxPerOwner` entries.
 *   Losing a session handle only means schemas are sent again.
 * - A pinned handle (stdio's implicit per-connection session, D-17-39 item 5)
 *   is exempt from idle expiry, the sweep and both caps, and ends only
 *   through {@link HandleStore.delete}. Only server code mints pinned handles.
 *
 * Phase 18 reuses this store for plan (`pln_`) and hold (`hold_`) handles.
 * Handles are kept as opaque IDs that are useless without their principal;
 * keyed hashes at rest arrive with the deployment keys in Phase 19.
 *
 * @since v2.0 (Phase 17)
 */
export class HandleStore<T> {
  private readonly prefix: string;
  private readonly ttlMs: number;
  private readonly maxPerOwner: number;
  private readonly maxTotal: number;
  private readonly now: () => number;
  private readonly timer: NodeJS.Timeout;
  /** Pinned records by handle. Never evicted, never expired. */
  private readonly pinnedRecords = new Map<string, HandleRecord<T>>();
  /** Unpinned records by handle (lookup only; the order lives in the linked list). */
  private readonly unpinned = new Map<string, HandleRecord<T>>();
  /** Ends of the store-wide recency list of unpinned records: the global eviction order. */
  private oldest: HandleRecord<T> | undefined = undefined;
  private newest: HandleRecord<T> | undefined = undefined;
  /** Each owner's unpinned handles, least recently used first (the per-owner eviction order). */
  private readonly unpinnedByOwner = new Map<string, Map<string, HandleRecord<T>>>();

  constructor(opts: HandleStoreOptions) {
    const prefix = opts.prefix;
    if (typeof prefix !== 'string' || !PREFIX_PATTERN.test(prefix)) {
      throw new Error('MCPack: handle prefix must be 3 or 4 lower-case letters followed by "_"');
    }
    const ttlMs = opts.ttlMs === undefined ? DEFAULT_TTL_MS : opts.ttlMs;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('MCPack: config.session.ttl must be a positive finite number of milliseconds');
    }
    const maxPerOwner = opts.maxPerOwner === undefined ? DEFAULT_MAX_PER_OWNER : opts.maxPerOwner;
    if (!Number.isInteger(maxPerOwner) || maxPerOwner <= 0) {
      throw new Error('MCPack: handle maxPerOwner must be a positive integer');
    }
    const maxTotal = opts.maxTotal === undefined ? DEFAULT_MAX_TOTAL : opts.maxTotal;
    if (!Number.isInteger(maxTotal) || maxTotal <= 0) {
      throw new Error('MCPack: handle maxTotal must be a positive integer');
    }
    const sweepIntervalMs =
      opts.sweepIntervalMs === undefined ? DEFAULT_SWEEP_INTERVAL_MS : opts.sweepIntervalMs;
    if (!Number.isInteger(sweepIntervalMs) || sweepIntervalMs <= 0 || sweepIntervalMs > MAX_TIMER_DELAY_MS) {
      throw new Error(`MCPack: handle sweepIntervalMs must be a positive integer of at most ${MAX_TIMER_DELAY_MS}`);
    }
    const now = opts.now === undefined ? Date.now : opts.now;
    if (typeof now !== 'function') {
      throw new Error('MCPack: handle now must be a function');
    }
    this.prefix = prefix;
    this.ttlMs = ttlMs;
    this.maxPerOwner = maxPerOwner;
    this.maxTotal = maxTotal;
    this.now = now;
    this.timer = setInterval(() => this.sweep(), sweepIntervalMs);
    this.timer.unref(); // never keep the process alive
  }

  /**
   * Mint a new handle for `owner` holding `value`. An unpinned handle beyond
   * the owner's cap evicts that owner's least recently used unpinned handle;
   * beyond the store's total, the least recently used unpinned handle of any
   * owner. Pinned handles count toward neither cap.
   *
   * @throws when `owner` is not a non-empty string (a programming error).
   */
  mint(owner: string, value: T, opts?: { readonly pinned?: boolean }): string {
    if (typeof owner !== 'string' || owner === '') {
      throw new Error('MCPack: handle owner must be a non-empty string');
    }
    let handle: string;
    do {
      handle = `${this.prefix}${randomBytes(24).toString('base64url')}`;
    } while (this.pinnedRecords.has(handle) || this.unpinned.has(handle));

    const record: HandleRecord<T> = { handle, owner, value, lastActive: this.now(), older: undefined, newer: undefined };
    if (opts?.pinned === true) {
      this.pinnedRecords.set(handle, record);
      return handle;
    }
    // The first entry of an owner's Map is that owner's least recently used
    // handle (get() moves a used handle to the end); the list's oldest record
    // is the store's.
    const owned = this.unpinnedByOwner.get(owner);
    if (owned !== undefined && owned.size >= this.maxPerOwner) {
      this.removeUnpinned(owned.values().next().value as HandleRecord<T>);
    }
    if (this.unpinned.size >= this.maxTotal) {
      this.removeUnpinned(this.oldest!);
    }
    this.unpinned.set(handle, record);
    this.appendNewest(record);
    const ownedNow = this.unpinnedByOwner.get(owner);
    if (ownedNow === undefined) {
      this.unpinnedByOwner.set(owner, new Map([[handle, record]]));
    } else {
      ownedNow.set(handle, record);
    }
    return handle;
  }

  /**
   * The value of `handle` when `owner` minted it and it is live, else
   * `undefined`. Unknown, expired, foreign and non-string handles answer the
   * same; only the owner's own lookup refreshes the TTL or deletes an
   * expired record.
   */
  get(handle: unknown, owner: string): T | undefined {
    if (typeof handle !== 'string') return undefined;
    const pinned = this.pinnedRecords.get(handle);
    if (pinned !== undefined) return pinned.owner === owner ? pinned.value : undefined;

    const record = this.unpinned.get(handle);
    if (record === undefined || record.owner !== owner) return undefined;
    const now = this.now();
    if (now - record.lastActive > this.ttlMs) {
      this.removeUnpinned(record);
      return undefined;
    }
    record.lastActive = now;
    this.unlink(record);
    this.appendNewest(record);
    const owned = this.unpinnedByOwner.get(owner)!;
    owned.delete(handle);
    owned.set(handle, record);
    return record.value;
  }

  /** Delete `handle`, pinned or not. Unknown handles are ignored. */
  delete(handle: string): void {
    if (this.pinnedRecords.delete(handle)) return;
    const record = this.unpinned.get(handle);
    if (record !== undefined) this.removeUnpinned(record);
  }

  /** Stop the sweep timer and delete every record. For shutdown and tests. */
  destroy(): void {
    clearInterval(this.timer);
    this.pinnedRecords.clear();
    this.unpinned.clear();
    this.unpinnedByOwner.clear();
    this.oldest = undefined;
    this.newest = undefined;
  }

  /** The number of live handles: pinned ones plus unpinned ones within their TTL. O(n); for stats only. */
  get size(): number {
    const now = this.now();
    let live = this.pinnedRecords.size;
    for (const record of this.unpinned.values()) {
      if (now - record.lastActive <= this.ttlMs) live++;
    }
    return live;
  }

  /** Delete every expired unpinned record. Run by the interval timer. */
  private sweep(): void {
    const now = this.now();
    for (const record of this.unpinned.values()) {
      if (now - record.lastActive > this.ttlMs) this.removeUnpinned(record);
    }
  }

  /** Remove an unpinned record from the lookup Map, the recency list and its owner's Map. */
  private removeUnpinned(record: HandleRecord<T>): void {
    this.unpinned.delete(record.handle);
    this.unlink(record);
    const owned = this.unpinnedByOwner.get(record.owner)!;
    owned.delete(record.handle);
    if (owned.size === 0) this.unpinnedByOwner.delete(record.owner);
  }

  /** Put a record at the newest end of the store-wide recency list. */
  private appendNewest(record: HandleRecord<T>): void {
    record.older = this.newest;
    record.newer = undefined;
    if (this.newest === undefined) this.oldest = record;
    else this.newest.newer = record;
    this.newest = record;
  }

  /** Take a record out of the store-wide recency list. */
  private unlink(record: HandleRecord<T>): void {
    if (record.older === undefined) this.oldest = record.newer;
    else record.older.newer = record.newer;
    if (record.newer === undefined) this.newest = record.older;
    else record.newer.older = record.older;
    record.older = undefined;
    record.newer = undefined;
  }
}
