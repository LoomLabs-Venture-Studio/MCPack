/**
 * A caller record's `meta` (contracts draft 3.5; docs/contracts.md §4.5): what the gate saw of a request's `_meta` and
 * what it forwarded, built from the classifier's answer (`classify`, src/meta/classify.ts) for one record.
 *
 * - `received` and `wouldDrop` are the classifier's sorted names, at most 16 each; `truncated` says either list was
 *   longer. `dropped` is its count. `hash` is the keyed hash (content key, label `mcpack-meta-v1`) of the canonical JSON
 *   of the keys forwarded, null when none were.
 * - Under the `raw` profile only, `values` and `redacted` describe the forwarded keys' values. Caller values never sit
 *   where a gate tag sits: `values` holds scalars only, by name, as forwarded; an object or an array, a value under a
 *   credential-like name, and a scalar whose entry would pass 256 bytes go to `redacted` as the gate's own
 *   `TruncatedFact` of the value's canonical JSON (so a caller object shaped like one is a hash of itself there). Each
 *   part is at most 768 bytes of JSON, filled in sorted name order and stopped at the first entry that would pass it:
 *   what a part keeps is a prefix of its names, and an omission is reported (`omitted`) for the record's `cut`.
 *
 * The evidence profile (`withEvidenceProfile`, src/evidence/profile.ts) is still applied as every record is committed:
 * writers build `values` and `redacted` only under `raw`, to skip work the profile would discard.
 *
 * @since v2.0 (Phase 21)
 */
import { canonicalise } from '../canonical.js';
import type { KeyedDigest, MetaEvidence, TruncatedFact } from '../contracts.js';
import { keyedDigest } from '../crypto/digest.js';
import type { LoadedKeyRing } from '../keys/provider.js';

/** The `meta` field's own caps (contracts draft 3.5, "Caps, each its own"); its values are part of the contract. */
export const META_EVIDENCE_LIMITS = Object.freeze({
  /** Names in `received`, and in `wouldDrop`, each. */
  names: 16,
  /** Bytes of JSON of `values`, and of `redacted`, each measured as its own object. */
  partBytes: 768,
  /** A scalar whose `"name":value` entry is longer than this goes to `redacted`. */
  scalarEntryBytes: 256,
});

/** The hash label of the forwarded keys' canonical JSON. */
const META_LABEL = 'mcpack-meta-v1';

/**
 * The label of a `TruncatedFact`'s hash: the facts' own (`truncatedFact`, src/approver/hold-view.ts), so every gate tag
 * of a value has one form. A test holds the two equal.
 */
const FACT_LABEL = 'mcpack-fact-v1';

/** The words that make a name credential-like, lowercased (contracts draft 3.5). */
export const CREDENTIAL_NAME_PARTS: readonly string[] = Object.freeze([
  'auth', 'token', 'secret', 'passw', 'cookie', 'credential', 'session', 'signature', 'apikey', 'api-key', 'api_key',
]);

/**
 * Whether a `_meta` key's name looks like a credential's: lowercased, it contains one of {@link CREDENTIAL_NAME_PARTS}.
 * Such a key's value is never written in clear, only as a `TruncatedFact` under `raw`.
 *
 * @since v2.0 (Phase 21)
 */
export function isCredentialLikeMetaName(name: string): boolean {
  const lower = name.toLowerCase();
  return CREDENTIAL_NAME_PARTS.some((part) => lower.includes(part));
}

/** What the builder reads of the gate's judgement of a request's `_meta` (a `CallerMeta` fits). */
export interface MetaJudgement {
  /** The caller keys forwarded, in the order sent; empty on a decision that forwards nothing. */
  readonly forwarded: Readonly<Record<string, unknown>>;
  /** Every received name among the first 32 that passes the key syntax, sorted, uncapped. */
  readonly received: readonly string[];
  readonly dropped: number;
  /** Watch only: the forwarded names enforce mode would have dropped, sorted, uncapped. */
  readonly wouldDrop: readonly string[];
}

/** A record's `meta`, and whether `values` or `redacted` omitted an entry (the record's `cut` then includes `'meta'`). */
export interface BuiltMetaEvidence {
  readonly meta: MetaEvidence;
  readonly omitted: boolean;
}

type Scalar = string | number | boolean | null;

const isScalar = (value: unknown): value is Scalar =>
  value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/** The UTF-8 bytes of `"name":value` as `JSON.stringify` writes it, escaping included (how the record is measured). */
const entryBytes = (name: string, value: unknown): number =>
  Buffer.byteLength(JSON.stringify(name), 'utf8') + 1 + Buffer.byteLength(JSON.stringify(value), 'utf8');

/** One part, `values` or `redacted`: entries added in the order given while its JSON object stays within 768 bytes. */
class Part<T> {
  readonly entries: Record<string, T> = {};
  #bytes = 2; // `{}`
  #count = 0;
  #full = false;
  omitted = false;

  /** Adds `name`, unless an earlier entry already filled the part or this one would pass it: then it is omitted. */
  add(name: string, value: () => T): void {
    if (this.#full) {
      this.omitted = true;
      return;
    }
    const made = value();
    const next = this.#bytes + entryBytes(name, made) + (this.#count > 0 ? 1 : 0);
    if (next > META_EVIDENCE_LIMITS.partBytes) {
      // The first entry that would pass the limit stops the part: what it keeps is a prefix of its names.
      this.#full = true;
      this.omitted = true;
      return;
    }
    Object.defineProperty(this.entries, name, { value: made, enumerable: true, writable: false, configurable: false });
    this.#bytes = next;
    this.#count += 1;
  }

  get empty(): boolean {
    return this.#count === 0;
  }
}

/**
 * The gate's `TruncatedFact` of a value's canonical JSON: its keyed hash under the content key and its UTF-8 length.
 *
 * @since v2.0 (Phase 21)
 */
export function metaValueTag(ring: LoadedKeyRing, value: unknown): TruncatedFact {
  const text = canonicalise(value);
  return Object.freeze({
    truncated: true as const,
    hash: keyedDigest(ring, FACT_LABEL, Buffer.from(text, 'utf8')),
    bytes: Buffer.byteLength(text, 'utf8'),
  });
}

/**
 * The keyed hash of the forwarded caller keys' canonical JSON (content key, label `mcpack-meta-v1`), or null when none
 * were forwarded.
 *
 * @since v2.0 (Phase 21)
 */
export function forwardedMetaHash(ring: LoadedKeyRing, forwarded: Readonly<Record<string, unknown>>): KeyedDigest | null {
  if (Object.keys(forwarded).length === 0) return null;
  return keyedDigest(ring, META_LABEL, Buffer.from(canonicalise(forwarded), 'utf8'));
}

/**
 * A record's `meta` from the gate's judgement (contracts draft 3.5): see the module comment. `raw` builds `values` and
 * `redacted`; the profile removes them from every other record anyway.
 *
 * @since v2.0 (Phase 21)
 */
export function metaEvidenceOf(judged: MetaJudgement, ring: LoadedKeyRing, raw: boolean): BuiltMetaEvidence {
  const { names } = META_EVIDENCE_LIMITS;
  const truncated = judged.received.length > names || judged.wouldDrop.length > names;
  const forwardedNames = Object.keys(judged.forwarded);
  let values: Part<Scalar> | undefined;
  let redacted: Part<TruncatedFact> | undefined;
  if (raw && forwardedNames.length > 0) {
    values = new Part<Scalar>();
    redacted = new Part<TruncatedFact>();
    for (const name of [...forwardedNames].sort()) {
      const value = judged.forwarded[name];
      if (isScalar(value) && !isCredentialLikeMetaName(name) && entryBytes(name, value) <= META_EVIDENCE_LIMITS.scalarEntryBytes) {
        values.add(name, () => value);
      } else {
        redacted.add(name, () => metaValueTag(ring, value));
      }
    }
  }
  const meta: MetaEvidence = Object.freeze({
    received: Object.freeze(judged.received.slice(0, names)),
    dropped: judged.dropped,
    ...(judged.wouldDrop.length === 0 ? {} : { wouldDrop: Object.freeze(judged.wouldDrop.slice(0, names)) }),
    hash: forwardedMetaHash(ring, judged.forwarded),
    ...(values === undefined || values.empty ? {} : { values: Object.freeze(values.entries) }),
    ...(redacted === undefined || redacted.empty ? {} : { redacted: Object.freeze(redacted.entries) }),
    ...(truncated ? { truncated: true as const } : {}),
  });
  return { meta, omitted: (values?.omitted ?? false) || (redacted?.omitted ?? false) };
}
