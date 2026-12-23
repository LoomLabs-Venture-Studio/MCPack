/**
 * The two W3C Trace Context keys a caller's `_meta` may carry (contracts draft §3.2 rules 6 and 7): validators only,
 * each one pass over a bounded string, no regular expression.
 *
 * @since v2.0 (Phase 21)
 */

/** `traceparent`'s fixed prefix is 55 bytes: `vv-` 32 hex `-` 16 hex `-ff`. */
const TRACEPARENT_LENGTH = 55;
/** The longest `traceparent` of a version after `00` (forward-compatible, as the Trace Context recommendation asks). */
const TRACEPARENT_MAX_BYTES = 512;
const TRACESTATE_MAX_BYTES = 512;
const TRACESTATE_MAX_MEMBERS = 32;

function isLowerHex(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66);
}

/** `count` lowercase hex digits from `at`, not all zero when `notZero`. */
function hexRun(text: string, at: number, count: number, notZero: boolean): boolean {
  let nonZero = false;
  for (let i = at; i < at + count; i += 1) {
    const code = text.charCodeAt(i);
    if (!isLowerHex(code)) return false;
    if (code !== 0x30) nonZero = true;
  }
  return !notZero || nonZero;
}

/**
 * Rule 6. Version `00`: exactly `00-` + 32 lowercase hex digits (not all zero) + `-` + 16 lowercase hex digits (not all
 * zero) + `-` + 2 lowercase hex digits, 55 bytes. Versions `01` to `fe`: the same first 55 bytes, then nothing or `-` and
 * more, at most 512 bytes. `ff`, upper case, anything else is invalid.
 */
export function isValidTraceparent(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  // UTF-16 length never exceeds the byte length: past the byte limit in units is past it in bytes.
  if (value.length < TRACEPARENT_LENGTH || value.length > TRACEPARENT_MAX_BYTES) return false;
  if (!hexRun(value, 0, 2, false)) return false;
  const version = value.slice(0, 2);
  if (version === 'ff') return false;
  if (value[2] !== '-' || value[35] !== '-' || value[52] !== '-') return false;
  if (!hexRun(value, 3, 32, true) || !hexRun(value, 36, 16, true) || !hexRun(value, 53, 2, false)) return false;
  if (version === '00') return value.length === TRACEPARENT_LENGTH;
  if (value.length === TRACEPARENT_LENGTH) return true;
  // A longer value is all ASCII only if every unit is; one pass, and the suffix is anything after the dash.
  if (value[TRACEPARENT_LENGTH] !== '-') return false;
  for (let i = TRACEPARENT_LENGTH; i < value.length; i += 1) if (value.charCodeAt(i) > 127) return false;
  return true;
}

function isKeyChar(code: number): boolean {
  // [a-z0-9_*/-]
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x5f || code === 0x2a || code === 0x2f || code === 0x2d;
}

const isLower = (code: number): boolean => code >= 0x61 && code <= 0x7a;
const isDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;

/** `text.slice(from, to)` is a first character of `first`'s class, then 0 to `rest` characters of the key class. */
function keyPart(text: string, from: number, to: number, firstOk: (code: number) => boolean, maxRest: number): boolean {
  const length = to - from;
  if (length < 1 || length > maxRest + 1) return false;
  if (!firstOk(text.charCodeAt(from))) return false;
  for (let i = from + 1; i < to; i += 1) if (!isKeyChar(text.charCodeAt(i))) return false;
  return true;
}

/** A tracestate key: `[a-z][a-z0-9_*\/-]{0,255}` or `[a-z0-9][a-z0-9_*\/-]{0,240}@[a-z][a-z0-9_*\/-]{0,13}`. */
function isTracestateKey(key: string): boolean {
  const at = key.indexOf('@');
  if (at === -1) return keyPart(key, 0, key.length, isLower, 255);
  return (
    keyPart(key, 0, at, (code) => isLower(code) || isDigit(code), 240) && keyPart(key, at + 1, key.length, isLower, 13)
  );
}

/** A tracestate value: 1–256 printable ASCII characters other than `,` and `=`, not ending in a space. */
function isTracestateValue(text: string, from: number): boolean {
  const length = text.length - from;
  if (length < 1 || length > 256) return false;
  for (let i = from; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e || code === 0x2c || code === 0x3d) return false;
  }
  return text.charCodeAt(text.length - 1) !== 0x20;
}

/**
 * Rule 7: a string of at most 512 bytes, at most 32 comma-separated members, each `key=value` by the Trace Context
 * grammar, spaces and tabs allowed around commas, no key twice. An empty member is invalid.
 */
export function isValidTracestate(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > TRACESTATE_MAX_BYTES) return false;
  const seen = new Set<string>();
  let start = 0;
  let members = 0;
  for (;;) {
    const comma = value.indexOf(',', start);
    const end = comma === -1 ? value.length : comma;
    let from = start;
    let to = end;
    while (from < to && (value.charCodeAt(from) === 0x20 || value.charCodeAt(from) === 0x09)) from += 1;
    while (to > from && (value.charCodeAt(to - 1) === 0x20 || value.charCodeAt(to - 1) === 0x09)) to -= 1;
    members += 1;
    if (members > TRACESTATE_MAX_MEMBERS) return false;
    const member = value.slice(from, to);
    const equals = member.indexOf('=');
    if (equals === -1) return false;
    const key = member.slice(0, equals);
    if (!isTracestateKey(key) || !isTracestateValue(member, equals + 1)) return false;
    if (seen.has(key)) return false;
    seen.add(key);
    if (comma === -1) break;
    start = comma + 1;
  }
  // Every accepted character was ASCII (a key is lowercase ASCII, a value printable ASCII), so units are bytes.
  return true;
}
