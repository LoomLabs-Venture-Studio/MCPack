/**
 * The verified-signature cache (plan 17-15): remembers only that a token's
 * signature verified under one exact key object, so a repeated token skips
 * the public-key operation. Nothing else is cached: every request still
 * parses the token, fetches its key through the key set cache (which refuses
 * keys past their maximum age) and re-runs every header and claim check.
 *
 * - Entries are keyed by HMAC-SHA256 of the exact compact token, under a
 *   32-byte key drawn per cache instance; the token itself is never stored.
 * - An entry names the `KeyObject` that verified the signature. A hit needs
 *   that very object to be the key the key set serves for the token now, so a
 *   rotated, removed or refetched key never serves a hit.
 * - An entry expires at the earlier of the token's `exp` and its insertion
 *   time plus `maxTtlMs`.
 * - At most `maxEntries` entries. When an insert finds it full, the oldest
 *   insertions are evicted first, in a batch of 1/16 of `maxEntries` (at
 *   least one) walked with a single iterator, so eviction costs the same at
 *   any cap (QA-1715-M1).
 * - `clear()` empties it; the verifier calls it whenever a key set is fetched.
 *
 * Only tokens that passed every check are added; there is no negative cache.
 * @since v2.0 (Phase 17)
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/**
 * Accepted ranges of the cache options (inclusive). The caps bound memory
 * (an entry is about 130 bytes, so 65,536 entries is about 8 MiB) and how
 * long a verified signature is trusted without recomputing it (one hour).
 * @since v2.0 (Phase 17)
 */
export const SIGNATURE_CACHE_BOUNDS = Object.freeze({
  maxEntries: Object.freeze({ fallback: 1_024, min: 1, max: 65_536 }),
  maxTtlMs: Object.freeze({ fallback: 300_000, min: 1_000, max: 3_600_000 }),
});

interface Entry {
  /** The key object that verified the signature. */
  readonly key: KeyObject;
  /** Milliseconds since the epoch; the entry serves no hit from this time on. */
  readonly expiresAtMs: number;
}

/** @since v2.0 (Phase 17) */
export class SignatureCache {
  readonly #hmacKey: Buffer = randomBytes(32);
  readonly #entries = new Map<string, Entry>();
  readonly #maxEntries: number;
  readonly #maxTtlMs: number;
  /** How many of the oldest entries one eviction drops: 1/16 of the cap, at least one. */
  readonly #evictBatch: number;

  constructor(opts: { readonly maxEntries: number; readonly maxTtlMs: number }) {
    const { maxEntries, maxTtlMs } = SIGNATURE_CACHE_BOUNDS;
    if (!Number.isSafeInteger(opts.maxEntries) || opts.maxEntries < maxEntries.min || opts.maxEntries > maxEntries.max) {
      throw new Error(`MCPack: SignatureCache maxEntries must be an integer from ${maxEntries.min} to ${maxEntries.max}.`);
    }
    if (!Number.isSafeInteger(opts.maxTtlMs) || opts.maxTtlMs < maxTtlMs.min || opts.maxTtlMs > maxTtlMs.max) {
      throw new Error(`MCPack: SignatureCache maxTtlMs must be an integer from ${maxTtlMs.min} to ${maxTtlMs.max}.`);
    }
    this.#maxEntries = opts.maxEntries;
    this.#maxTtlMs = opts.maxTtlMs;
    this.#evictBatch = Math.max(1, Math.floor(opts.maxEntries / 16));
  }

  /** The entry key for `token`: HMAC-SHA256 of its exact UTF-8 bytes, base64url. */
  digest(token: string): string {
    return createHmac('sha256', this.#hmacKey).update(token, 'utf8').digest('base64url');
  }

  /**
   * Whether `digest` names a signature verified under exactly `key` whose
   * entry has not expired at `nowMs`. An expired entry, or one for another key,
   * is dropped and is not a hit.
   */
  hit(digest: string, key: KeyObject, nowMs: number): boolean {
    const entry = this.#entries.get(digest);
    if (entry === undefined) return false;
    if (entry.key === key && nowMs < entry.expiresAtMs) return true;
    this.#entries.delete(digest);
    return false;
  }

  /**
   * Remember that `digest`'s signature verified under `key`, until the earlier
   * of `tokenExpMs` and `nowMs + maxTtlMs`. Nothing is added when that time has
   * already passed. When the cache is full, first evicts the oldest entries
   * in one batch (see the class notes).
   */
  add(digest: string, key: KeyObject, tokenExpMs: number, nowMs: number): void {
    const expiresAtMs = Math.min(tokenExpMs, nowMs + this.#maxTtlMs);
    if (!(nowMs < expiresAtMs)) return;
    this.#entries.delete(digest);
    if (this.#entries.size >= this.#maxEntries) this.#evictOldest();
    this.#entries.set(digest, { key, expiresAtMs });
  }

  /**
   * Drop the oldest `#evictBatch` entries with one iterator. A Map keeps a
   * deleted entry as a hole until it rebuilds its table, and every new
   * iterator walks past those holes; evicting one entry per insert, each with
   * a new iterator, made the cost grow with the cap (QA-1715-M1). One
   * iterator per batch walks the holes once per 1/16 of the cap instead.
   * Deleting the entry an iterator has just returned is safe in a Map.
   */
  #evictOldest(): void {
    let left = this.#evictBatch;
    for (const oldest of this.#entries.keys()) {
      this.#entries.delete(oldest);
      if (--left === 0) break;
    }
  }

  /** Forget every entry. */
  clear(): void {
    this.#entries.clear();
  }

  /** The number of entries held. */
  get size(): number {
    return this.#entries.size;
  }

  /** The entry keys in insertion order (digests only; for tests and diagnostics). */
  digests(): string[] {
    return [...this.#entries.keys()];
  }
}
