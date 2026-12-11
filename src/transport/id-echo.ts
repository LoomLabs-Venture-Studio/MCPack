// ─── The `id` echo of an ingress refusal (20-06; D-20-17, draft §6.2) ─────────
//
// A refused message is never parsed. Its JSON-RPC `id` is read from the raw bytes
// by one top-level-only pass: nested values are skipped by a depth counter, with
// strings honoured, so the pass has no recursion, decodes nothing and is linear in
// the message, which is already within the byte limit. It runs once, and only on a
// refusal whose answer may carry the `id` (the raw scan's four reasons, the scan
// hook, and valid JSON that isn't JSON-RPC). Anything outside the grammar below,
// or outside rules 1 to 7, gives `null`.
//
//   message   = *ws "{" *ws [ member *( *ws "," *ws member ) ] *ws "}" *ws EOF
//   member    = key *ws ":" *ws value
//   key       = DQUOTE *key-char DQUOTE          ; a key containing "\" gives null
//   value     = string / nested / token
//   string    = DQUOTE *( "\" any-byte / any byte except DQUOTE and "\" ) DQUOTE
//   nested    = "{" ... "}" / "[" ... "]"        ; by depth, strings honoured; must close
//   token     = 1*( ALPHA / DIGIT / "+" / "-" / "." )
//   ws        = %x20 / %x09 / %x0A / %x0D
//
// 1. No escape in a top-level key. 2. After a value, only whitespace, then "," or
// "}"; no trailing comma. 3. Complete input. 4. Exactly one `method` member, whose
// value is a string, and no `result` or `error` member. 5. Exactly one `id`
// member. 6. The `id` value is `0|-?[1-9][0-9]{0,14}`, or a string of 1 to 128
// bytes, each 0x20 to 0x7E except DQUOTE and "\". 7. The answer carries exactly
// the matched bytes.
//
// Bracket types aren't matched: "{" may close with "]". The message was already
// refused, and the `id` echoed is the top-level one its sender wrote.

const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const PLUS = 0x2b;
const COMMA = 0x2c;
const MINUS = 0x2d;
const DOT = 0x2e;
const ZERO = 0x30;
const ONE = 0x31;
const NINE = 0x39;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const BACKSLASH = 0x5c;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const TILDE = 0x7e;

/** The longest string `id` echoed, in bytes between the quotes. */
const MAX_STRING_ID_BYTES = 128;
/** The most digits of a number `id` echoed: 15, so it is a safe integer. */
const MAX_NUMBER_ID_DIGITS = 15;

/** What a top-level key names, for rules 4 and 5. */
const OTHER = 0;
const ID = 1;
const METHOD = 2;
const RESPONSE = 3;

/** Steps the last pass took: one per byte examined, plus one per member. */
let steps = 0;

/**
 * The steps the last {@link echoRequestId} call took: one per byte examined,
 * plus one per top-level member. Tests check it stays linear in the input.
 *
 * @internal Exposed for tests.
 */
export function idEchoSteps(): number {
  return steps;
}

function isWhitespace(byte: number): boolean {
  return byte === SPACE || byte === TAB || byte === LINE_FEED || byte === CARRIAGE_RETURN;
}

function isDigit(byte: number): boolean {
  return byte >= ZERO && byte <= NINE;
}

function isTokenByte(byte: number): boolean {
  return (
    isDigit(byte) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    byte === PLUS ||
    byte === MINUS ||
    byte === DOT
  );
}

/** The first index at or after `at` that holds no whitespace. */
function afterWhitespace(bytes: Uint8Array, at: number): number {
  let i = at;
  while (i < bytes.length && isWhitespace(bytes[i]!)) {
    steps += 1;
    i += 1;
  }
  return i;
}

/** The index just past the string whose opening quote is at `at`, or -1 if it never closes. */
function afterString(bytes: Uint8Array, at: number): number {
  let i = at + 1;
  while (i < bytes.length) {
    steps += 1;
    const byte = bytes[i]!;
    if (byte === QUOTE) return i + 1;
    i += byte === BACKSLASH ? 2 : 1;
  }
  return -1;
}

/**
 * The index just past the nested value that opens at `at`, or -1 if it never
 * closes. By depth alone, with strings honoured: no recursion, and bracket
 * types aren't matched.
 */
function afterNested(bytes: Uint8Array, at: number): number {
  let depth = 0;
  let i = at;
  while (i < bytes.length) {
    steps += 1;
    const byte = bytes[i]!;
    if (byte === QUOTE) {
      i = afterString(bytes, i);
      if (i < 0) return -1;
      continue;
    }
    if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      depth += 1;
    } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** The index just past the token that starts at `at`. */
function afterToken(bytes: Uint8Array, at: number): number {
  let i = at;
  while (i < bytes.length && isTokenByte(bytes[i]!)) {
    steps += 1;
    i += 1;
  }
  return i;
}

/** Whether `bytes[start, end)` holds exactly the ASCII bytes of `name`. */
function keyEquals(bytes: Uint8Array, start: number, end: number, name: string): boolean {
  if (end - start !== name.length) return false;
  for (let k = 0; k < name.length; k += 1) if (bytes[start + k] !== name.charCodeAt(k)) return false;
  return true;
}

/** What the raw key `bytes[start, end)` names. */
function keyKind(bytes: Uint8Array, start: number, end: number): number {
  if (keyEquals(bytes, start, end, 'id')) return ID;
  if (keyEquals(bytes, start, end, 'method')) return METHOD;
  if (keyEquals(bytes, start, end, 'result') || keyEquals(bytes, start, end, 'error')) return RESPONSE;
  return OTHER;
}

/** Rule 6: whether the raw value `bytes[start, end)` is an `id` that may be echoed. */
function echoable(bytes: Uint8Array, start: number, end: number): boolean {
  if (bytes[start] === QUOTE) {
    // A string: its closing quote is at end - 1.
    const length = end - start - 2;
    if (length < 1 || length > MAX_STRING_ID_BYTES) return false;
    for (let k = start + 1; k < end - 1; k += 1) {
      steps += 1;
      const byte = bytes[k]!;
      if (byte < SPACE || byte > TILDE || byte === QUOTE || byte === BACKSLASH) return false;
    }
    return true;
  }
  // A number: 0, or an optional minus, a digit 1 to 9 and at most 14 more digits.
  if (end - start === 1 && bytes[start] === ZERO) return true;
  const first = bytes[start] === MINUS ? start + 1 : start;
  const digits = end - first;
  if (digits < 1 || digits > MAX_NUMBER_ID_DIGITS) return false;
  if (bytes[first]! < ONE || bytes[first]! > NINE) return false;
  for (let k = first + 1; k < end; k += 1) {
    steps += 1;
    if (!isDigit(bytes[k]!)) return false;
  }
  return true;
}

/**
 * The JSON-RPC `id` of a refused message, read from its raw bytes by the
 * top-level-only pass of draft §6.2: the exact bytes of the `id` value as text
 * (`7`, `"req-12"`), or `null` when the bytes are outside the grammar or the
 * rules (a response, a duplicate or escaped key, a value that isn't a safe
 * integer or a short printable-ASCII string, an incomplete message). Never
 * throws; one linear pass with no recursion and no decoding.
 *
 * @since v2.0 (Phase 20)
 */
export function echoRequestId(bytes: Uint8Array): string | null {
  steps = 0;
  const length = bytes.length;
  let i = afterWhitespace(bytes, 0);
  if (bytes[i] !== OPEN_OBJECT) return null;
  i = afterWhitespace(bytes, i + 1);
  let ids = 0;
  let methods = 0;
  let methodIsString = false;
  let idStart = 0;
  let idEnd = 0;
  if (bytes[i] === CLOSE_OBJECT) return null; // {}: no method, no id
  for (;;) {
    steps += 1;
    // The key: raw bytes up to the next quote; any escape gives null (rule 1).
    if (bytes[i] !== QUOTE) return null;
    const keyStart = i + 1;
    let keyEnd = keyStart;
    while (keyEnd < length && bytes[keyEnd] !== QUOTE) {
      steps += 1;
      if (bytes[keyEnd] === BACKSLASH) return null;
      keyEnd += 1;
    }
    if (keyEnd >= length) return null;
    i = afterWhitespace(bytes, keyEnd + 1);
    if (bytes[i] !== COLON) return null;
    i = afterWhitespace(bytes, i + 1);
    // The value.
    const valueStart = i;
    const first = i < length ? bytes[i]! : -1;
    if (first === QUOTE) i = afterString(bytes, i);
    else if (first === OPEN_OBJECT || first === OPEN_ARRAY) i = afterNested(bytes, i);
    else if (first >= 0 && isTokenByte(first)) i = afterToken(bytes, i);
    else return null;
    if (i < 0) return null;
    const kind = keyKind(bytes, keyStart, keyEnd);
    if (kind === RESPONSE) return null; // rule 4
    if (kind === ID) {
      ids += 1;
      if (ids > 1) return null; // rule 5
      idStart = valueStart;
      idEnd = i;
    } else if (kind === METHOD) {
      methods += 1;
      if (methods > 1) return null; // rule 4
      methodIsString = first === QUOTE;
    }
    // Rule 2: whitespace, then "," and another member, or the closing "}".
    i = afterWhitespace(bytes, i);
    if (bytes[i] === COMMA) {
      i = afterWhitespace(bytes, i + 1);
      continue;
    }
    if (bytes[i] !== CLOSE_OBJECT) return null;
    i += 1;
    break;
  }
  // Rule 3: only whitespace to the end.
  if (afterWhitespace(bytes, i) !== length) return null;
  if (methods !== 1 || !methodIsString || ids !== 1 || !echoable(bytes, idStart, idEnd)) return null;
  return Buffer.from(bytes.buffer, bytes.byteOffset + idStart, idEnd - idStart).toString('latin1');
}
