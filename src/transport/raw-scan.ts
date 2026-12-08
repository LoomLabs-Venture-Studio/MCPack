// ─── Raw-byte scan (ADR-003 §5a, R-16, FU-06) ─────────────────────────────────
//
// A streaming tokenizer over the bytes MCPack already read. It builds no objects:
// it tracks only the open containers (at most `maxDepth` of them) and, per open
// object, the set of keys seen so far. Keys are compared after JSON unescaping, so
// `"name"` duplicates `name` and `"__proto__"` is `__proto__`.

/**
 * Why {@link scanRawJson} refused a message. Never shown to the caller: the edge
 * answers one fixed `-32600` body that names no key or value.
 *
 * @since v2.0 (Phase 18)
 */
export type RawScanReason = 'duplicate_key' | 'forbidden_key' | 'too_deep';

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

/** Lenient decoder for key bytes: invalid UTF-8 is refused later by the strict parse. */
const keyDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** One open container: an object keeps its keys, an array keeps `null`. */
interface Frame {
  readonly keys: Set<string> | null;
  expectKey: boolean;
}

/**
 * Scans one JSON message's raw bytes, without building objects, and refuses:
 *
 * - a duplicate key in any object (compared after unescaping);
 * - a key named `__proto__`, `constructor` or `prototype` at any depth;
 * - nesting of objects and arrays deeper than `maxDepth` (default 64).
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
  const stack: Frame[] = [];
  const length = bytes.length;
  let i = 0;
  while (i < length) {
    const byte = bytes[i]!;
    if (byte === QUOTE) {
      // Find the closing quote, noting whether the string has any escape.
      const start = i + 1;
      let j = start;
      let escaped = false;
      while (j < length && bytes[j] !== QUOTE) {
        if (bytes[j] === BACKSLASH) {
          escaped = true;
          j += 2;
        } else {
          j += 1;
        }
      }
      if (j >= length) return { ok: true }; // unterminated: the parser refuses it
      const top = stack[stack.length - 1];
      if (top !== undefined && top.keys !== null && top.expectKey) {
        top.expectKey = false;
        const key = decodeKey(bytes.subarray(start, j), escaped);
        if (key === undefined) return { ok: true }; // bad escape: the parser refuses it
        if (FORBIDDEN_KEYS.has(key)) return { ok: false, reason: 'forbidden_key' };
        if (top.keys.has(key)) return { ok: false, reason: 'duplicate_key' };
        top.keys.add(key);
      }
      i = j + 1;
      continue;
    }
    if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      if (stack.length >= maxDepth) return { ok: false, reason: 'too_deep' };
      stack.push(byte === OPEN_OBJECT ? { keys: new Set(), expectKey: true } : { keys: null, expectKey: false });
    } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
      if (stack.pop() === undefined) return { ok: true }; // unbalanced: the parser refuses it
    } else if (byte === COMMA) {
      const top = stack[stack.length - 1];
      if (top !== undefined && top.keys !== null) top.expectKey = true;
    }
    i += 1;
  }
  return { ok: true };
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
