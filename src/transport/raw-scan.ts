// ─── Raw-byte scan (ADR-003 §5a, R-16, FU-06) ─────────────────────────────────
//
// A streaming tokenizer over the bytes MCPack already read. It builds no objects:
// it tracks only the open containers (at most `maxDepth` of them) and, per open
// object, the keys seen so far. Keys are compared after JSON unescaping, so
// `"name"` duplicates `name` and `"__proto__"` is `__proto__`.
//
// Most keys are plain ASCII with no escape: their bytes are their characters, so
// they are compared as bytes where they lie, with no decode and no set (P1-8). An
// object switches to a set of decoded keys only when it has a key with an escape
// or a byte outside ASCII (decoded as before) or more than LINEAR_KEYS keys, so
// the cost stays linear in the keys.

/**
 * Why {@link scanRawJson} refused a message. Never shown to the caller: the edge
 * answers one fixed `-32600` body that names no key or value.
 *
 * @since v2.0 (Phase 18)
 */
export type RawScanReason = 'duplicate_key' | 'forbidden_key' | 'too_deep' | 'lone_surrogate';

/**
 * Outcome of {@link scanRawJson}.
 *
 * @since v2.0 (Phase 18)
 */
export type RawScanResult = { ok: true } | { ok: false; reason: RawScanReason };

/**
 * Options for {@link scanRawJson}.
 *
 * @since v2.0 (Phase 18)
 */
export interface RawScanOptions {
  /** Deepest nesting of objects and arrays accepted. Default {@link DEFAULT_MAX_DEPTH}. */
  readonly maxDepth?: number;
}

/**
 * Default nesting limit: 64 levels (ADR-003 §5a).
 *
 * @since v2.0 (Phase 18)
 */
export const DEFAULT_MAX_DEPTH = 64;

/** Key names refused anywhere in a message (ADR-003 §5a). */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const COMMA = 0x2c;
const LOWER_U = 0x75;

/** Lenient decoder for key bytes: invalid UTF-8 is refused later by the strict parse. */
const keyDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** The forbidden keys as bytes, for plain ASCII keys compared where they lie. */
const FORBIDDEN_BYTES: readonly Uint8Array[] = [...FORBIDDEN_KEYS].map((key) => Buffer.from(key, 'latin1'));

/** Most keys of one object compared byte by byte; past it, the object keeps a set of decoded keys. */
const LINEAR_KEYS = 16;

/** Whether `bytes[aStart, aEnd)` and `bytes[bStart, bEnd)` hold the same bytes. */
function sameBytes(bytes: Uint8Array, aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  const n = aEnd - aStart;
  if (n !== bEnd - bStart) return false;
  for (let k = 0; k < n; k += 1) if (bytes[aStart + k] !== bytes[bStart + k]) return false;
  return true;
}

/** Whether the plain ASCII key `bytes[start, end)` is a forbidden key. */
function isForbiddenAscii(bytes: Uint8Array, start: number, end: number): boolean {
  for (const name of FORBIDDEN_BYTES) {
    if (name.length !== end - start) continue;
    let k = 0;
    while (k < name.length && bytes[start + k] === name[k]) k += 1;
    if (k === name.length) return true;
  }
  return false;
}

/**
 * Scans one JSON message's raw bytes, without building objects, and refuses:
 *
 * - a duplicate key in any object (compared after unescaping);
 * - a key named `__proto__`, `constructor` or `prototype` at any depth;
 * - nesting of objects and arrays deeper than `maxDepth` (default 64);
 * - a lone (unpaired) UTF-16 surrogate escape in any string, keys included: a high
 *   one not followed at once by an escaped low one, or a low one alone. Canonical JSON
 *   (RFC 8785 §3.2.2.2) refuses one, so evidence of the request couldn't be written.
 *
 * Bytes that aren't well-formed JSON are not this scan's concern: it returns
 * `{ ok: true }` for them as soon as it notices, and the strict UTF-8 and JSON parse
 * that follows refuses them with its own error. Any input that `JSON.parse` accepts is
 * tokenized exactly. The loop is iterative, so deep input can't exhaust the stack.
 *
 * @since v2.0 (Phase 18)
 */
export function scanRawJson(bytes: Uint8Array, opts?: RawScanOptions): RawScanResult {
  const maxDepth = opts?.maxDepth ?? DEFAULT_MAX_DEPTH;
  // The open containers, innermost last: an object's entry is where its keys start in
  // `spans`, an array's is -1.
  const open: number[] = [];
  // The plain ASCII keys of the open objects, as [start, end) byte offsets, innermost last.
  const spans: number[] = [];
  // By depth, the decoded keys of an open object that keeps a set; made only when one needs it.
  let sets: (Set<string> | undefined)[] | undefined;
  // Whether the innermost container is an object waiting for a key (after `{` or `,`); each
  // outer container's own flag waits in `outer` until its inner one closes.
  let expectKey = false;
  const outer: boolean[] = [];
  const length = bytes.length;
  let i = 0;
  while (i < length) {
    const byte = bytes[i]!;
    if (byte === QUOTE) {
      // Find the closing quote, noting whether the string has an escape or a byte outside ASCII.
      const start = i + 1;
      let j = start;
      let escaped = false;
      let ascii = true;
      while (j < length && bytes[j] !== QUOTE) {
        const b = bytes[j]!;
        if (b === BACKSLASH) {
          escaped = true;
          const unit = bytes[j + 1] === LOWER_U ? hexUnit(bytes, j + 2) : -1;
          if (unit >= 0xd800 && unit <= 0xdfff && j + 6 < length) {
            // A high surrogate must be followed at once by an escaped low one (a pair); anything else is lone.
            const escapeFollows = unit <= 0xdbff && bytes[j + 6] === BACKSLASH && bytes[j + 7] === LOWER_U;
            const low = escapeFollows ? hexUnit(bytes, j + 8) : -1;
            if (low >= 0xdc00 && low <= 0xdfff) {
              j += 12;
              continue;
            }
            // Unless a bad escape follows: the parser refuses that, as it does an unterminated string.
            if (!escapeFollows || low >= 0) return { ok: false, reason: 'lone_surrogate' };
          }
          j += 2;
        } else {
          if (b >= 0x80) ascii = false;
          j += 1;
        }
      }
      if (j >= length) return { ok: true }; // unterminated: the parser refuses it
      if (expectKey) {
        expectKey = false;
        const depth = open.length - 1;
        const base = open[depth]!;
        let set = sets?.[depth];
        let key: string | undefined;
        if (escaped || !ascii) {
          key = decodeKey(bytes.subarray(start, j), escaped);
          if (key === undefined) return { ok: true }; // bad escape: the parser refuses it
          if (FORBIDDEN_KEYS.has(key)) return { ok: false, reason: 'forbidden_key' };
        } else {
          if (isForbiddenAscii(bytes, start, j)) return { ok: false, reason: 'forbidden_key' };
          if (set === undefined && spans.length - base < 2 * LINEAR_KEYS) {
            for (let k = base; k < spans.length; k += 2) {
              if (sameBytes(bytes, spans[k]!, spans[k + 1]!, start, j)) return { ok: false, reason: 'duplicate_key' };
            }
            spans.push(start, j);
            i = j + 1;
            continue;
          }
          key = keyDecoder.decode(bytes.subarray(start, j));
        }
        if (set === undefined) {
          // This object's keys so far, decoded once, from here on in a set.
          set = new Set();
          for (let k = base; k < spans.length; k += 2) set.add(keyDecoder.decode(bytes.subarray(spans[k]!, spans[k + 1]!)));
          spans.length = base;
          (sets ??= [])[depth] = set;
        }
        if (set.has(key)) return { ok: false, reason: 'duplicate_key' };
        set.add(key);
      }
      i = j + 1;
      continue;
    }
    if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      if (open.length >= maxDepth) return { ok: false, reason: 'too_deep' };
      const object = byte === OPEN_OBJECT;
      open.push(object ? spans.length : -1);
      outer.push(expectKey);
      expectKey = object;
    } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
      const base = open.pop();
      if (base === undefined) return { ok: true }; // unbalanced: the parser refuses it
      if (base >= 0) {
        spans.length = base;
        if (sets !== undefined) sets[open.length] = undefined;
      }
      expectKey = outer.pop()!;
    } else if (byte === COMMA) {
      if (open.length > 0 && open[open.length - 1]! >= 0) expectKey = true;
    }
    i += 1;
  }
  return { ok: true };
}

/** The code unit of the four hex digits at `bytes[at, at + 4)`, or -1 if they aren't four hex digits. */
function hexUnit(bytes: Uint8Array, at: number): number {
  let unit = 0;
  for (let k = at; k < at + 4; k += 1) {
    const b = bytes[k];
    const digit =
      b === undefined ? -1 : b >= 0x30 && b <= 0x39 ? b - 0x30 : b >= 0x61 && b <= 0x66 ? b - 0x57 : b >= 0x41 && b <= 0x46 ? b - 0x37 : -1;
    if (digit < 0) return -1;
    unit = unit * 16 + digit;
  }
  return unit;
}

/** A key's text after JSON unescaping, or `undefined` if an escape is malformed. */
function decodeKey(raw: Uint8Array, escaped: boolean): string | undefined {
  const text = keyDecoder.decode(raw);
  if (!escaped) return text;
  try {
    return JSON.parse(`"${text}"`) as string;
  } catch {
    return undefined;
  }
}
