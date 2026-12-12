/**
 * Keyed and salted digests (ADR-004 decision 9; ADR-003 §5.3, R-19).
 *
 * Every digest names its method, and a keyed digest also names its key, so a
 * stored hash can be checked after a method or key switch:
 * - `KeyedDigest`: `hmac-<alg>:<keyId>:<lowercase hex>`, an HMAC under a
 *   deployment key (the content key for argument, content and handle hashes).
 * - `Digest`: `<alg>:<lowercase hex>`, unkeyed. `saltedDigest` prefixes a
 *   fresh 128-bit salt so equal inputs give unequal digests.
 *
 * The types are ADR-004's `HashAlg`, `Digest` and `KeyedDigest`, declared
 * with `HASH_ALGS` in `contracts.ts` (20-14b) and re-exported here.
 *
 * @since v2.0 (Phase 18)
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Digest, HashAlg, KeyedDigest } from '../contracts.js';
import type { LoadedKeyRing } from '../keys/provider.js';

export { HASH_ALGS } from '../contracts.js';
export type { HashAlg, Digest, KeyedDigest } from '../contracts.js';

/** Default hash method (ADR-004 decision 9). */
export const DEFAULT_HASH_ALG: HashAlg = 'sha384';

/** Salt length for `saltedDigest`: 128 bits. */
export const SALT_BYTES = 16;

/**
 * Length-prefixed domain label, so two labels can never produce the same
 * HMAC input for different data.
 */
function labelled(label: string, bytes: Uint8Array): Buffer {
  const l = Buffer.from(label, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(l.length);
  return Buffer.concat([len, l, bytes]);
}

function hmacHex(key: Uint8Array, alg: HashAlg, label: string, bytes: Uint8Array): string {
  return createHmac(alg, key).update(labelled(label, bytes)).digest('hex');
}

/**
 * HMAC of `bytes` under the ring's active key, domain-separated by `label`.
 *
 * @since v2.0 (Phase 18)
 */
export function keyedDigest(
  ring: LoadedKeyRing,
  label: string,
  bytes: Uint8Array,
  alg: HashAlg = DEFAULT_HASH_ALG,
): KeyedDigest {
  return `hmac-${alg}:${ring.active.id}:${hmacHex(ring.active.key, alg, label, bytes)}`;
}

/**
 * Check a keyed digest against `bytes`, under whichever key of the ring it
 * names (active or retired). Unknown method or key: false.
 *
 * @since v2.0 (Phase 18)
 */
export function verifyKeyedDigest(ring: LoadedKeyRing, label: string, bytes: Uint8Array, digest: string): boolean {
  const m = /^hmac-(sha256|sha384|sha512):([A-Za-z0-9_-]{1,32}):([0-9a-f]+)$/.exec(digest);
  if (m === null) return false;
  const key = ring.byId(m[2] as string);
  if (key === undefined) return false;
  const want = Buffer.from(hmacHex(key.key, m[1] as HashAlg, label, bytes), 'hex');
  const got = Buffer.from(m[3] as string, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * An unkeyed digest over a fresh 128-bit salt and `bytes`. Returns the salt
 * (base64url) with the digest, so the holder can recompute it.
 *
 * @since v2.0 (Phase 18)
 */
export function saltedDigest(
  bytes: Uint8Array,
  salt: Uint8Array = randomBytes(SALT_BYTES),
  alg: HashAlg = DEFAULT_HASH_ALG,
): { readonly salt: string; readonly digest: Digest } {
  if (salt.length !== SALT_BYTES) throw new Error(`MCPack: a digest salt must be ${SALT_BYTES} bytes.`);
  const digest = createHash(alg).update(salt).update(bytes).digest('hex');
  return Object.freeze({ salt: Buffer.from(salt).toString('base64url'), digest: `${alg}:${digest}` as Digest });
}
