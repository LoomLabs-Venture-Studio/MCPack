/**
 * Sealing at rest (ADR-003 §5.3; ADR-004 `SealedBlob`, decision 9; D-18-20).
 *
 * AES-256-GCM from `node:crypto` under the deployment request key, with a
 * fresh random 96-bit nonce for every seal (never a counter) and associated
 * data, so a blob moved to another hold, or a result passed off as a
 * request, fails to open. Wire form: `aes256gcm:<keyId>:<base64url(nonce ||
 * ciphertext || tag)>`.
 *
 * Seal accounting: one counter per key, held in a store under
 * `seal-counter:<keyId>`. A copy reserves a block of seal numbers by
 * compare-and-set before sealing and never gives unused ones back, so the
 * counter only goes up. A reservation past the limit (2^32 by default) is
 * refused.
 *
 * @since v2.0 (Phase 18)
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { LoadedKeyRing } from '../keys/provider.js';

/** Data sealed at rest naming its method and key (ADR-004 `SealedBlob`). */
export type SealedBlob = `aes256gcm:${string}:${string}`;

/** What a sealed blob holds: a held call's request or its result. */
export type SealPurpose = 'request' | 'result';

/** Nonce length: 96 bits. */
export const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** NIST SP 800-38D bound for random 96-bit nonces: at most 2^32 seals per key. */
export const SEAL_LIMIT = 2 ** 32;

/** Default block of seal numbers one reservation takes. */
export const SEAL_BLOCK = 4096;

/** Thrown when a blob can't be opened: wrong key, wrong associated data, tampered or malformed. */
export class SealOpenError extends Error {
  readonly code = 'request_unreadable';
  constructor() {
    super('MCPack: the sealed data could not be opened.');
  }
}

/** Thrown when no more seals can be reserved under a key. */
export class SealLimitError extends Error {
  readonly code = 'seal_limit';
  constructor(keyId: string) {
    super(`MCPack: the seal limit of request key ${JSON.stringify(keyId)} is reached; rotate the request key.`);
  }
}

/**
 * Associated data for a sealed request or result: the purpose label, the hold
 * ID and the hold's keyed content hash, as canonical JSON.
 *
 * @since v2.0 (Phase 18)
 */
export function sealAd(purpose: SealPurpose, holdId: string, contentHash: string): Uint8Array {
  return Buffer.from(JSON.stringify(['mcpack-seal-v1', purpose, holdId, contentHash]), 'utf8');
}

// ─── Seal counter ───

/**
 * The slice of the `StateStore` a seal counter needs: a versioned read and a
 * compare-and-set write of one integer per key. `expectedVersion` undefined
 * means "the key must not exist yet".
 *
 * @since v2.0 (Phase 18)
 */
export interface SealCounterStore {
  get(key: string): Promise<{ readonly value: number; readonly version: number } | undefined>;
  compareAndSet(key: string, expectedVersion: number | undefined, value: number): Promise<boolean>;
}

/** Store key holding the seal counter of one request key. */
export function sealCounterKey(keyId: string): string {
  return `seal-counter:${keyId}`;
}

/**
 * Seal numbers reserved under one key. `seal` takes one per call.
 *
 * @since v2.0 (Phase 18)
 */
export interface SealBlock {
  readonly keyId: string;
  /** Seals left in this block. */
  readonly remaining: number;
  /** Take one seal; throws `SealLimitError` when the block is empty. */
  take(): void;
}

class Block implements SealBlock {
  constructor(
    readonly keyId: string,
    public remaining: number,
  ) {}
  take(): void {
    if (this.remaining <= 0) throw new SealLimitError(this.keyId);
    this.remaining -= 1;
  }
}

/**
 * Options for {@link SealCounter}.
 *
 * @since v2.0 (Phase 18)
 */
export interface SealCounterOptions {
  /** Seals allowed per key (default 2^32). */
  limit?: number;
  /** Called once per key when the counter passes half the limit. */
  onHalfLimit?: (keyId: string, used: number) => void;
  /** CAS retries before giving up (default 16). */
  maxRetries?: number;
}

/**
 * One seal counter per key over a `SealCounterStore`.
 *
 * @since v2.0 (Phase 18)
 */
export class SealCounter {
  private readonly limit: number;
  private readonly maxRetries: number;
  private readonly warned = new Set<string>();

  constructor(
    private readonly store: SealCounterStore,
    private readonly options: SealCounterOptions = {},
  ) {
    this.limit = options.limit ?? SEAL_LIMIT;
    this.maxRetries = options.maxRetries ?? 16;
    if (!Number.isSafeInteger(this.limit) || this.limit < 1) throw new Error('MCPack: the seal limit must be a positive integer.');
  }

  /**
   * Reserve `count` seals under `keyId` (default {@link SEAL_BLOCK}). All or
   * nothing: if they can't all be reserved, throws `SealLimitError` and
   * reserves none.
   */
  async reserve(keyId: string, count: number = SEAL_BLOCK): Promise<SealBlock> {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('MCPack: a seal reservation must be a positive integer.');
    const key = sealCounterKey(keyId);
    for (let i = 0; i < this.maxRetries; i++) {
      const cur = await this.store.get(key);
      const used = cur?.value ?? 0;
      if (used + count > this.limit) throw new SealLimitError(keyId);
      if (await this.store.compareAndSet(key, cur?.version, used + count)) {
        if (used + count >= this.limit / 2 && !this.warned.has(keyId)) {
          this.warned.add(keyId);
          this.options.onHalfLimit?.(keyId, used + count);
        }
        return new Block(keyId, count);
      }
    }
    throw new Error('MCPack: the seal counter is contended; try again.');
  }
}

/**
 * An in-memory `SealCounterStore`, for tests and the in-memory state store.
 *
 * @since v2.0 (Phase 18)
 */
export function memorySealCounterStore(): SealCounterStore & { readonly size: number } {
  const m = new Map<string, { value: number; version: number }>();
  return {
    get size() {
      return m.size;
    },
    get: async (key) => m.get(key),
    compareAndSet: async (key, expectedVersion, value) => {
      const cur = m.get(key);
      if (cur?.version !== expectedVersion) return false;
      m.set(key, { value, version: (cur?.version ?? 0) + 1 });
      return true;
    },
  };
}

// ─── Seal and open ───

/**
 * Seal `plaintext` under the ring's active key with associated data `ad`,
 * taking one seal from `block`, which must be reserved under that key.
 *
 * @since v2.0 (Phase 18)
 */
export function seal(ring: LoadedKeyRing, plaintext: Uint8Array, ad: Uint8Array, block: SealBlock): SealedBlob {
  const { id, key } = ring.active;
  if (block.keyId !== id) {
    throw new Error(`MCPack: the seal block is for key ${JSON.stringify(block.keyId)}, not the active key ${JSON.stringify(id)}.`);
  }
  block.take();
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(ad);
  const body = Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return `aes256gcm:${id}:${body.toString('base64url')}`;
}

/**
 * Open a sealed blob under whichever key of the ring it names (active or
 * retired). Any failure throws `SealOpenError` without saying why.
 *
 * @since v2.0 (Phase 18)
 */
export function open(ring: LoadedKeyRing, blob: string, ad: Uint8Array): Uint8Array {
  const m = /^aes256gcm:([A-Za-z0-9_-]{1,32}):([A-Za-z0-9_-]+)$/.exec(blob);
  const key = m === null ? undefined : ring.byId(m[1] as string);
  if (m === null || key === undefined) throw new SealOpenError();
  const body = Buffer.from(m[2] as string, 'base64url');
  if (body.length < NONCE_BYTES + TAG_BYTES) throw new SealOpenError();
  try {
    const decipher = createDecipheriv('aes-256-gcm', key.key, body.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(ad);
    decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
    return new Uint8Array(Buffer.concat([decipher.update(body.subarray(NONCE_BYTES, body.length - TAG_BYTES)), decipher.final()]));
  } catch {
    throw new SealOpenError();
  }
}
