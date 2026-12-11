/**
 * The `id` echo of an ingress refusal (20-06; draft §6.2, D-20-17).
 *
 * - The 32 signed vectors, byte for byte.
 * - A seeded fuzz of 100,000 inputs (valid requests with random nested content, then
 *   truncations, byte flips, inserted duplicate keys, escapes and bytes, swapped
 *   brackets): the pass never throws, its step count stays
 *   linear in the input, it equals a slow reference written here straight from
 *   the grammar, and on JSON that parses with unique, unescaped top-level keys
 *   it equals rules 4–7 applied to the parsed object.
 * - A 4 MiB input nested 1,000,000 deep, and a guard against recursion.
 *
 * Bytes outside printable ASCII are built from byte values, never written raw.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { decodeUtf8Strict } from '../src/transport/ingress.js';
import { echoRequestId, idEchoSteps } from '../src/transport/id-echo.js';
import { scanRawJson } from '../src/transport/raw-scan.js';

const ascii = (text: string): Buffer => Buffer.from(text, 'latin1');

// ─── The 32 signed vectors (draft §6.2) ────────────────────────────────────────

const DUP = '"p":{"a":1,"a":2}';

/** [number, what it shows, raw message, the `id` in the answer (null: `"id": null`)]. */
const VECTORS: ReadonlyArray<readonly [number, string, Buffer, string | null]> = [
  [1, 'a number id', ascii('{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"a":1,"a":2}}'), '7'],
  [2, 'a string id', ascii('{"jsonrpc":"2.0","id":"req-12","method":"x","params":{"__proto__":1}}'), '"req-12"'],
  [3, 'id 0', ascii('{"id":0,"method":"x","p":{"a":1,"a":1}}'), '0'],
  [4, '15 digits', ascii('{"id":123456789012345,"method":"x","p":{"a":1,"a":1}}'), '123456789012345'],
  [5, 'whitespace around, newlines included', ascii(' \n {"method":"x" , "id" : "abc","p":[{"a":1,"a":2}]} \n '), '"abc"'],
  [6, 'an escaped backslash in a value', ascii('{"a":"\\\\","id":1,"method":"x","p":{"__proto__":1}}'), '1'],
  [7, 'two id members', ascii('{"id":1,"id":2,"method":"x"}'), null],
  [8, 'an escaped key that decodes to id', ascii('{"id":1,"\\u0069d":2,"method":"x"}'), null],
  [9, 'a response', ascii('{"jsonrpc":"2.0","id":5,"result":{"a":1,"a":2}}'), null],
  [10, 'an error member', ascii('{"id":5,"method":"x","error":{"code":1,"code":2}}'), null],
  [11, 'no method', ascii('{"id":5,"params":{"a":1,"a":2}}'), null],
  [12, 'method not a string', ascii(`{"id":5,"method":3,${DUP}}`), null],
  [13, '-0', ascii(`{"id":-0,"method":"x",${DUP}}`), null],
  [14, 'a fraction', ascii(`{"id":1.5,"method":"x",${DUP}}`), null],
  [15, 'an exponent', ascii(`{"id":1e3,"method":"x",${DUP}}`), null],
  [16, 'a bad token', ascii('{"id":12abc,"method":"x","__proto__":1}'), null],
  [17, '16 digits', ascii(`{"id":1234567890123456,"method":"x",${DUP}}`), null],
  [18, 'an escape in the id', ascii(`{"id":"a\\"b","method":"x",${DUP}}`), null],
  [19, '129 bytes', ascii(`{"id":"${'a'.repeat(129)}","method":"x",${DUP}}`), null],
  [20, 'non-ASCII', Buffer.concat([ascii('{"id":"'), Buffer.from([0xc3, 0xbc]), ascii(`","method":"x",${DUP}}`)]), null],
  [21, 'id null', ascii(`{"id":null,"method":"x",${DUP}}`), null],
  [22, 'an object id', ascii(`{"id":{"x":1},"method":"x",${DUP}}`), null],
  [23, 'id only as a value', ascii(`{"a":"id","b":1,"method":"x",${DUP}}`), null],
  [24, 'no closing brace', ascii(`{"id":3,"method":"x",${DUP}`), null],
  [25, 'refused for the duplicate key, then ends inside a string', ascii(`{"id":3,"method":"x",${DUP},"q":"ab`), null],
  [26, 'trailing bytes', ascii(`{"id":3,"method":"x",${DUP}} x`), null],
  [27, 'a trailing comma', ascii(`{"id":3,"method":"x",${DUP},}`), null],
  [28, 'invalid UTF-8 inside a string', Buffer.concat([ascii(`{"id":3,"method":"x",${DUP},"q":"`), Buffer.from([0xff]), ascii('"}')]), '3'],
  [29, 'refused by the scan hook', ascii('{"id":4,"method":"x"}'), '4'],
  [30, 'valid JSON, not JSON-RPC (no method)', ascii('{"id":4}'), null],
  [31, 'two method members', ascii('{"id":1,"method":"x","method":2}'), null],
  [32, 'a { closed by ]', ascii('{"id":1,"method":"x","p":{"a":1,"a":2]}'), '1'],
];

describe('the id echo: the 32 signed vectors (draft §6.2)', () => {
  it('the table is complete and built byte for byte', () => {
    expect(VECTORS.map(([n]) => n)).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
    // Vector 5: a leading and a trailing newline around the message.
    const five = VECTORS[4]![2];
    expect([...five.subarray(0, 3)]).toEqual([0x20, 0x0a, 0x20]);
    expect([...five.subarray(five.length - 3)]).toEqual([0x20, 0x0a, 0x20]);
    // Vector 6: the value is a quote, two backslashes, a quote.
    expect(VECTORS[5]![2].includes(Buffer.from([0x22, 0x5c, 0x5c, 0x22]))).toBe(true);
    // Vector 8: the six raw bytes \u0069 in the key, not a decoded "id".
    expect(VECTORS[7]![2].includes(Buffer.from([0x22, 0x5c, 0x75, 0x30, 0x30, 0x36, 0x39, 0x64, 0x22]))).toBe(true);
    // Vector 19: exactly 129 bytes of a between the quotes.
    expect(/"id":"(a+)"/.exec(VECTORS[18]![2].toString('latin1'))![1]).toHaveLength(129);
    // Vector 20: the UTF-8 bytes of u with diaeresis. Vector 28: the raw byte 0xFF.
    expect(VECTORS[19]![2].includes(Buffer.from([0xc3, 0xbc]))).toBe(true);
    expect(VECTORS[27]![2].includes(0xff)).toBe(true);
  });

  it.each(VECTORS)('vector %i (%s)', (_n, _what, raw, expected) => {
    expect(echoRequestId(raw)).toBe(expected);
  });

  it('every vector but 29 (the hook) and 30 (not JSON-RPC) is refused by the raw scan', () => {
    for (const [n, , raw] of VECTORS) {
      expect(scanRawJson(raw).ok, `vector ${n}`).toBe(n === 29 || n === 30);
    }
  });

  it('vector 25: the same message without the duplicate key ends in a string the raw scan lets through (to the parser)', () => {
    expect(scanRawJson(ascii('{"id":3,"method":"x","p":"ab')).ok).toBe(true);
    expect(scanRawJson(VECTORS[24]![2])).toEqual({ ok: false, reason: 'duplicate_key' });
  });

  it('vectors 8, 31 and 32 are refused for their duplicate keys', () => {
    for (const n of [8, 31, 32]) expect(scanRawJson(VECTORS[n - 1]![2])).toEqual({ ok: false, reason: 'duplicate_key' });
  });

  it('the echo is exactly the matched bytes: the answer embeds it as the JSON value', () => {
    for (const [, , raw, expected] of VECTORS) {
      if (expected === null) continue;
      expect(raw.includes(ascii(`${expected}`))).toBe(true);
      expect(() => JSON.parse(expected)).not.toThrow();
    }
  });

  it('a few edges of the grammar: the empty object, a key with no colon, a value that is not a value, an empty input', () => {
    for (const text of ['', '   ', '{}', '{ }', '[]', '{"id"}', '{"id":}', '{"id":1,"method":"x"', '{"id":1,"method":"x"}}', '{"id":1,"method":"x"} ,']) {
      expect(echoRequestId(ascii(text)), text).toBeNull();
    }
    expect(echoRequestId(ascii('{"id":1,"method":"x","p":tru}'))).toBe('1'); // any token is a value; only the id's is checked
    expect(echoRequestId(ascii('{"id":"x","method":""}'))).toBe('"x"');
    expect(echoRequestId(ascii('{"id":"","method":"x"}'))).toBeNull();
    expect(echoRequestId(ascii(`{"id":"${'~'.repeat(128)}","method":"x"}`))).toBe(`"${'~'.repeat(128)}"`);
    expect(echoRequestId(ascii('{"id":-123,"method":"x"}'))).toBe('-123');
    expect(echoRequestId(ascii('{"id":-,"method":"x"}'))).toBeNull();
    expect(echoRequestId(ascii('{"id":01,"method":"x"}'))).toBeNull();
    expect(echoRequestId(ascii('{"id":+1,"method":"x"}'))).toBeNull();
    // A control byte in a string id.
    expect(echoRequestId(Buffer.concat([ascii('{"id":"'), Buffer.from([0x1f]), ascii('","method":"x"}')]))).toBeNull();
  });
});

// ─── A slow reference, straight from the grammar ───────────────────────────────

const NUMBER_ID = /^(?:0|-?[1-9][0-9]{0,14})$/;
const STRING_ID = /^"[\x20\x21\x23-\x5b\x5d-\x7e]{1,128}"$/;

interface Reference {
  /** The answer: the matched `id` bytes, or null. */
  readonly answer: string | null;
  /** The raw top-level keys, when the input matched the grammar (rules 1, 4–7 aside). */
  readonly keys?: readonly string[];
}

/**
 * The grammar of §6.2 as a recursive-descent reader over a latin1 view of the
 * bytes (one character per byte), with sticky regular expressions for the
 * leaves. Deliberately written apart from the pass: different structure,
 * different leaf matching, recursion for nested values.
 */
function reference(bytes: Uint8Array): Reference {
  const s = Buffer.from(bytes).toString('latin1');
  let pos = 0;
  const WS = /[ \t\n\r]*/y;
  const STRING = /"(?:\\[\s\S]|[^"\\])*"/y;
  const TOKEN = /[A-Za-z0-9+\-.]+/y;
  const KEY = /"[^"\\]*"|"(?:\\[\s\S]|[^"\\])*"/y;
  const take = (re: RegExp): string | undefined => {
    re.lastIndex = pos;
    const m = re.exec(s);
    if (m === null) return undefined;
    pos += m[0].length;
    return m[0];
  };
  const ws = (): void => void take(WS);
  const nested = (): boolean => {
    pos += 1; // the opening bracket, either kind
    for (;;) {
      if (pos >= s.length) return false;
      const c = s[pos]!;
      if (c === '"') {
        if (take(STRING) === undefined) return false;
      } else if (c === '{' || c === '[') {
        if (!nested()) return false;
      } else if (c === '}' || c === ']') {
        pos += 1;
        return true;
      } else {
        pos += 1;
      }
    }
  };
  const value = (): string | undefined => {
    const start = pos;
    const c = s[pos];
    if (c === '"') return take(STRING);
    if (c === '{' || c === '[') return nested() ? s.slice(start, pos) : undefined;
    return take(TOKEN);
  };

  ws();
  if (s[pos] !== '{') return { answer: null };
  pos += 1;
  ws();
  const members: Array<{ key: string; raw: string }> = [];
  if (s[pos] === '}') {
    pos += 1;
  } else {
    for (;;) {
      const key = take(KEY);
      if (key === undefined) return { answer: null };
      ws();
      if (s[pos] !== ':') return { answer: null };
      pos += 1;
      ws();
      const raw = value();
      if (raw === undefined) return { answer: null };
      members.push({ key: key.slice(1, -1), raw });
      ws();
      if (s[pos] === ',') {
        pos += 1;
        ws();
        continue;
      }
      if (s[pos] === '}') {
        pos += 1;
        break;
      }
      return { answer: null };
    }
  }
  ws();
  if (pos !== s.length) return { answer: null };
  const keys = members.map((m) => m.key);
  const named = (name: string) => members.filter((m) => m.key === name);
  const method = named('method');
  const id = named('id');
  const ok =
    keys.every((k) => !k.includes('\\')) && // rule 1
    named('result').length === 0 && named('error').length === 0 && // rule 4
    method.length === 1 && method[0]!.raw.startsWith('"') && // rule 4
    id.length === 1 && // rule 5
    (NUMBER_ID.test(id[0]!.raw) || STRING_ID.test(id[0]!.raw)); // rule 6
  return { answer: ok ? id[0]!.raw : null, keys };
}

/** Rules 4–7 on a parsed object, with the raw source text of its top-level `id` value. */
function rulesOnParsed(object: Record<string, unknown>, idSource: string | undefined): string | null {
  const has = (key: string): boolean => Object.hasOwn(object, key);
  if (has('result') || has('error')) return null;
  if (!has('method') || typeof object.method !== 'string') return null;
  if (!has('id') || idSource === undefined) return null;
  if (typeof object.id === 'number') return NUMBER_ID.test(idSource) ? idSource : null;
  if (typeof object.id === 'string') return STRING_ID.test(idSource) ? idSource : null;
  return null;
}

type Reviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;

/** JSON.parse with the source text of each primitive (ES2025 JSON.parse source text access, in Node 22). */
function parseWithIdSource(text: string): { value: unknown; idSource: string | undefined } {
  const seen: Array<{ holder: unknown; source: string | undefined }> = [];
  const reviver: Reviver = function (this: unknown, key, value, context) {
    if (key === 'id') seen.push({ holder: this, source: context?.source });
    return value;
  };
  const value = (JSON.parse as (text: string, reviver: Reviver) => unknown)(text, reviver);
  return { value, idSource: seen.find((s) => s.holder === value)?.source };
}

// ─── The fuzz ──────────────────────────────────────────────────────────────────

/** mulberry32: a small seeded generator. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fuzzInputs(seed: number, count: number): Generator<Buffer> {
  const random = generator(seed);
  const int = (n: number): number => Math.floor(random() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const ws = (): string => (random() < 0.8 ? '' : pick([' ', '\n', '\t', '\r\n', '  ']));

  const STRING_PARTS = ['a', 'b', 'id', 'method', ' ', '-', '_', '\\"', '\\\\', '\\n', '\\u0069', '\\ud83d\\ude00', '\u00e9', '\u4e2d', '{', '}', '[', ']', ',', ':'];
  const str = (): string => {
    let out = '"';
    for (let k = int(6); k > 0; k--) out += pick(STRING_PARTS);
    return out + '"';
  };
  const value = (depth: number): string => {
    const r = random();
    if (r < 0.25) return str();
    if (r < 0.45) return pick(['0', '1', '-5', '42', '1.5', '1e3', '-0', 'true', 'false', 'null']);
    if (depth > 6 || r < 0.6) return str();
    if (r < 0.8) {
      const items = Array.from({ length: int(4) }, () => value(depth + 1));
      return `[${ws()}${items.join(`${ws()},${ws()}`)}${ws()}]`;
    }
    const members = Array.from({ length: int(4) }, () => `${pick(['"a"', '"b"', '"id"', '"method"', '"__proto__"', '"a"'])}${ws()}:${ws()}${value(depth + 1)}`);
    return `{${ws()}${members.join(`${ws()},${ws()}`)}${ws()}}`;
  };
  const VALID_IDS = ['0', '7', '-42', '123456789012345', '"req-12"', '"a b"', `"${'z'.repeat(128)}"`];
  const id = (): string =>
    random() < 0.5 ? pick(VALID_IDS) : pick([
      String(int(1000)),
      '0',
      `-${1 + int(99)}`,
      '123456789012345',
      '1234567890123456',
      '-0',
      '1.5',
      '1e3',
      '12abc',
      '"req-12"',
      '""',
      `"${'a'.repeat(120 + int(12))}"`,
      '"a\\"b"',
      '"\u00fc"',
      'null',
      'true',
      '{"x":1}',
      '[1]',
    ]);
  const request = (): string => {
    const members: string[] = [];
    if (random() < 0.7) members.push('"jsonrpc":"2.0"');
    for (let k = random() < 0.9 ? 1 : random() < 0.5 ? 0 : 2; k > 0; k--) members.push(`"id":${id()}`);
    for (let k = random() < 0.85 ? 1 : random() < 0.5 ? 0 : 2; k > 0; k--) members.push(`"method":${random() < 0.9 ? str() : value(1)}`);
    if (random() < 0.8) members.push(`"params":${value(1)}`);
    if (random() < 0.1) members.push(`"${pick(['result', 'error'])}":${value(1)}`);
    for (let k = int(3); k > 0; k--) members.push(`${str()}:${value(1)}`);
    for (let k = members.length - 1; k > 0; k--) {
      const j = int(k + 1);
      [members[k], members[j]] = [members[j]!, members[k]!];
    }
    return `${ws()}{${ws()}${members.map((m) => m.replace(':', `${ws()}:${ws()}`)).join(`${ws()},${ws()}`)}${ws()}}${ws()}`;
  };

  const STRUCTURAL = [0x7b, 0x7d, 0x5b, 0x5d, 0x22, 0x2c, 0x3a, 0x5c, 0x20, 0x0a, 0x30, 0x2d, 0xff, 0x00];
  const mutate = (input: Buffer): Buffer => {
    switch (int(6)) {
      case 0: // truncation
        return input.subarray(0, int(input.length + 1));
      case 1: {
        // a byte flip
        const out = Buffer.from(input);
        if (out.length > 0) out[int(out.length)] = random() < 0.6 ? pick(STRUCTURAL) : int(256);
        return out;
      }
      case 2: {
        // an inserted duplicate key, right after the first brace
        const at = input.indexOf(0x7b);
        if (at < 0) return input;
        const extra = ascii(pick(['"id":5,', '"method":"y",', '"id":"dup",', '"result":1,', '"a":1,"a":2,']));
        return Buffer.concat([input.subarray(0, at + 1), extra, input.subarray(at + 1)]);
      }
      case 3: {
        // an inserted escape: a key byte written as \u00XX, or a stray backslash
        const text = input.toString('latin1');
        const keys = [...text.matchAll(/"([a-z])/g)];
        if (keys.length === 0) return input;
        const m = pick(keys);
        const escaped = random() < 0.5 ? `\\u00${m[1]!.charCodeAt(0).toString(16)}` : `\\${m[1]}`;
        return ascii(text.slice(0, m.index! + 1) + escaped + text.slice(m.index! + 2));
      }
      case 4: {
        // an inserted byte: a trailing comma before the last brace, or a structural byte anywhere
        const last = input.lastIndexOf(0x7d);
        const at = random() < 0.5 && last >= 0 ? last : int(input.length + 1);
        const byte = random() < 0.5 ? 0x2c : pick(STRUCTURAL);
        return Buffer.concat([input.subarray(0, at), Buffer.from([byte]), input.subarray(at)]);
      }
      default: {
        // swapped brackets
        const out = Buffer.from(input);
        const SWAP: Record<number, number> = { 0x7b: 0x5b, 0x5b: 0x7b, 0x7d: 0x5d, 0x5d: 0x7d };
        const at = [...out.keys()].filter((k) => SWAP[out[k]!] !== undefined);
        if (at.length > 0) {
          const k = pick(at);
          out[k] = SWAP[out[k]!]!;
        }
        return out;
      }
    }
  };

  return (function* () {
    for (let n = 0; n < count; n++) {
      let input = Buffer.from(request(), 'utf8');
      for (let m = random() < 0.35 ? 0 : 1 + int(3); m > 0; m--) input = mutate(input);
      yield input;
    }
  })();
}

/** Steps allowed for an input of `length` bytes: a fixed multiple of the length. */
const stepBound = (length: number): number => 3 * (length + 64);

describe('the id echo: a seeded fuzz against the reference (100,000 inputs)', () => {
  const SEED = 0x20_06_2026;
  const COUNT = 100_000;

  it(
    'never throws; linear steps; equals the reference; equals rules 4–7 on parsed JSON with unique, unescaped top-level keys; refused and accepted inputs alike',
    () => {
      let index = 0;
      let current: Buffer = Buffer.alloc(0);
      const tally = { refused: 0, accepted: 0, parsedChecks: 0, echoed: 0 };
      try {
        for (const input of fuzzInputs(SEED, COUNT)) {
          current = input;
          const scanned = scanRawJson(input);
          if (scanned.ok) tally.accepted++;
          else tally.refused++;

          const answer = echoRequestId(input);
          expect(idEchoSteps()).toBeLessThanOrEqual(stepBound(input.length));
          const expected = reference(input);
          expect(answer).toBe(expected.answer);
          if (answer !== null) tally.echoed++;

          const text = decodeUtf8Strict(input);
          if (text !== undefined) {
            let parsed: { value: unknown; idSource: string | undefined } | undefined;
            try {
              parsed = parseWithIdSource(text);
            } catch {
              parsed = undefined;
            }
            const object = parsed?.value;
            const keys = expected.keys;
            if (
              parsed !== undefined &&
              typeof object === 'object' &&
              object !== null &&
              !Array.isArray(object) &&
              keys !== undefined &&
              keys.every((k) => !k.includes('\\')) &&
              new Set(keys).size === keys.length
            ) {
              tally.parsedChecks++;
              expect(answer).toBe(rulesOnParsed(object as Record<string, unknown>, parsed.idSource));
            }
          }
          index++;
        }
      } catch (error) {
        throw new Error(
          `id echo fuzz failed: seed ${SEED}, case ${index}, input (base64) ${current.toString('base64')}: ${(error as Error).message}`,
        );
      }
      expect(index).toBe(COUNT);
      // Both sides of the scan, JSON-valid inputs and echoes are all well represented.
      expect(tally.refused).toBeGreaterThan(COUNT / 10);
      expect(tally.accepted).toBeGreaterThan(COUNT / 10);
      expect(tally.parsedChecks).toBeGreaterThan(COUNT / 10);
      expect(tally.echoed).toBeGreaterThan(COUNT / 20);
    },
    300_000,
  );
});

// ─── Depth, and no recursion ───────────────────────────────────────────────────

describe('the id echo: deep input and no recursion', () => {
  it('a 4 MiB message nested 1,000,000 deep is answered without a stack overflow, in linear steps', () => {
    const DEPTH = 1_000_000;
    const TOTAL = 4 * 1024 * 1024;
    const head = ascii('{"id":1,"method":"x","p":');
    const tail = ascii(',"q":"');
    const end = ascii('"}');
    const fill = TOTAL - head.length - 2 * DEPTH - tail.length - end.length;
    const input = Buffer.concat([head, Buffer.alloc(DEPTH, 0x5b), Buffer.alloc(DEPTH, 0x5d), tail, Buffer.alloc(fill, 0x61), end]);
    expect(input.length).toBe(TOTAL);
    expect(echoRequestId(input)).toBe('1');
    expect(idEchoSteps()).toBeLessThanOrEqual(stepBound(input.length));
    // Unclosed at that depth: null, still without recursion.
    expect(echoRequestId(input.subarray(0, head.length + DEPTH))).toBeNull();
  });

  it('the pass has no recursion: no function in id-echo.ts calls itself', () => {
    const source = readFileSync(new URL('../src/transport/id-echo.ts', import.meta.url), 'utf8');
    const declarations = [...source.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)];
    expect(declarations.length).toBeGreaterThan(0);
    declarations.forEach((declaration, k) => {
      const name = declaration[1]!;
      const from = declaration.index! + declaration[0].length;
      const to = k + 1 < declarations.length ? declarations[k + 1]!.index! : source.length;
      const body = source.slice(from, to);
      expect(new RegExp(`(?<![\\w$.])${name.replace('$', '\\$')}\\s*\\(`).test(body), `${name} calls itself`).toBe(false);
    });
    // No arrow functions or function expressions to hide a self-call in.
    expect(source).not.toMatch(/=>/);
  });
});
