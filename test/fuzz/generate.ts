/**
 * Seeded input for the fuzzers (22-4): random numbers, JSON messages with hostile twists, and byte changes.
 *
 * A case is made from its seed, target and number alone, so one case can be made again without the ones before it.
 * Messages start valid. A twist then breaks one rule of the raw scan on purpose (a repeated or forbidden member name,
 * depth, an unpaired surrogate), or comes as close to it as a legal message can. {@link mutate} changes bytes blindly.
 *
 * Later targets use the same parts: {@link jsonObject} and {@link message} for tool arguments and plans, {@link render}
 * and {@link twist} for a remote server's JSON, {@link mutate} and {@link cuts} for event streams and journal files.
 */

/** mulberry32, as the other seeded tests use, started from a hash of `path`. */
export class Random {
  private state = 0x811c9dc5;

  constructor(...path: readonly (string | number)[]) {
    for (const byte of Buffer.from(path.join(':'))) this.state = Math.imul(this.state ^ byte, 0x01000193) >>> 0;
  }

  /** A number from 0 up to, not including, 1. */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** A whole number from 0 up to, not including, `n`. */
  int(n: number): number {
    return Math.floor(this.next() * n);
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }

  /** `min` to `max` items made by `make`. */
  list<T>(min: number, max: number, make: () => T): T[] {
    return Array.from({ length: min + this.int(max - min + 1) }, make);
  }
}

// ─── JSON as a tree of raw tokens ──────────────────────────────────────────────

/** A JSON value whose strings, names and numbers are raw text, so a name can repeat and an escape can be broken. */
export type Json = string | { items: Json[] } | { members: [name: string, value: Json][] };

const isObject = (node: Json): node is { members: [string, Json][] } => typeof node !== 'string' && 'members' in node;
const quote = (text: string): string => `"${text}"`;

const NAMES = ['a', 'b', 'c', 'id', 'method', 'name', 'amount', 'result', 'error', 'params', 'proto', '__proto', 'Constructor', '\u00e9', '\u4e2d', '', '\\n', '\\u0061', '\\"'];
const TEXTS = ['', 'x', 'id', 'a b', '\\\\', '\\"', '\\u0000', '\\/', '{', '}]', ',', ':', '\u00fc', '\u4e2d\u6587', '\ud83d\ude00', '\\ud83d\\ude00', '\\\\ud800', '__proto__'];
const NUMBERS = ['0', '-0', '1', '-7', '1.5', '1e3', '1E400', '9007199254740993', '123456789012345678901234567890', '0.1', '-1e-7'];
const FORBIDDEN = ['__proto__', 'constructor', 'prototype', '\\u005f_proto__', 'c\\u006fnstructor', 'prototyp\\u0065'];
const LONE = ['\\ud800', '\\udc00', 'x\\uDBFFx', '\\ud83d\\u0041', '\\ud83d\\ue000', '\\udbff\\udbff', '\\ud83d\\\\', '\\ude00\\ud83d', '\\udc00\\udc00', '\\ud83d\\ud83d\\ude00'];

export function json(r: Random, depth = 0): Json {
  const kind = r.int(depth > 4 ? 3 : 5);
  if (kind === 0) return r.pick(NUMBERS);
  if (kind === 1) return r.pick(['true', 'false', 'null']);
  if (kind === 2) return quote(r.list(0, 3, () => r.pick(TEXTS)).join(''));
  return kind === 3 ? { items: r.list(0, 3, () => json(r, depth + 1)) } : jsonObject(r, depth);
}

/** An object whose member names differ, also after unescaping. */
export function jsonObject(r: Random, depth = 0): { members: [string, Json][] } {
  const names = new Map(r.list(0, 4, () => r.pick(NAMES)).map((name) => [JSON.parse(quote(name)) as string, name]));
  return { members: [...names.values()].map((name) => [quote(name), json(r, depth + 1)]) };
}

/** The JSON text of a tree, with whitespace here and there. */
export function render(r: Random, node: Json): string {
  const ws = (): string => (r.chance(0.94) ? '' : r.pick([' ', '\t', '\r', '\n', '  ']));
  const write = (value: Json): string => {
    if (typeof value === 'string') return ws() + value + ws();
    if ('items' in value) return `${ws()}[${value.items.map(write).join(',') || ws()}]${ws()}`;
    return `${ws()}{${value.members.map(([name, v]) => `${ws()}${name}${ws()}:${write(v)}`).join(',') || ws()}}${ws()}`;
  };
  return write(node);
}

const IDS = ['0', '7', '-42', '123456789012345', '"req-12"', '"a b"', quote('~'.repeat(128))];
const ODD_IDS = ['1234567890123456', '-0', '01', '1.5', '1e3', 'null', 'true', '""', quote('z'.repeat(129)), '"a\\"b"', '"\\u0061"', '"\u00fc"', '{"x":1}', '[1]'];

/** A JSON-RPC message, most often a call of the tool `probe`; sometimes a response, a notification or not JSON-RPC at all. */
export function message(r: Random): Json {
  const params = { members: [['"name"', '"probe"'], ['"arguments"', jsonObject(r)]] as [string, Json][] };
  const call: [string, Json][] = [['"jsonrpc"', '"2.0"'], ['"id"', r.pick(r.chance(0.7) ? IDS : ODD_IDS)], ['"method"', '"tools/call"'], ['"params"', params]];
  const kind = r.int(20);
  if (kind === 0) return json(r);
  if (kind === 1) return { items: r.list(0, 2, () => ({ members: call })) };
  if (kind === 2) call[0]![1] = r.pick(['"1.0"', '2.0', 'null']);
  if (kind === 3) call.splice(1, 1); // a notification
  if (kind === 4) call.splice(2, 2, [r.pick(['"result"', '"error"']), json(r)]);
  if (kind === 5) call[2]![1] = r.pick(['"ping"', '"initialize"', '"no/such"', '5', '""']);
  if (kind === 6) call.push([r.pick(['"result"', '"extra"', '"\\u0069"']), json(r)]);
  if (kind === 7) call[3]![1] = json(r);
  for (let at = call.length - 1; at > 0; at -= 1) {
    const other = r.chance(0.7) ? at : r.int(at + 1);
    [call[at], call[other]] = [call[other]!, call[at]!];
  }
  return { members: call };
}

/** Every object and array of the tree, outermost first, with its depth. */
function containers(node: Json, depth = 1): { node: Exclude<Json, string>; depth: number }[] {
  if (typeof node === 'string') return [];
  const inner = isObject(node) ? node.members.map(([, value]) => value) : node.items;
  return [{ node, depth }, ...inner.flatMap((value) => containers(value, depth + 1))];
}

/** Changes one place of the tree: breaks one rule of the raw scan, or comes close to it. */
export function twist(r: Random, root: Json): void {
  const all = containers(root);
  if (all.length === 0) return;
  const { node, depth } = r.pick(all);
  const put = (name: string, value: Json): void => {
    if (isObject(node)) node.members.splice(r.int(node.members.length + 1), 0, [name, value]);
    else node.items.splice(r.int(node.items.length + 1), 0, value);
  };
  /** A name already there, now and then with its first letter escaped. */
  const again = (): string => {
    const name = isObject(node) && node.members.length > 0 ? r.pick(node.members)[0] : '"a"';
    return r.chance(0.3) && /^"[a-z]/.test(name) ? `"\\u00${name.charCodeAt(1).toString(16)}${name.slice(2)}` : name;
  };
  switch (r.int(6)) {
    case 0:
      return put(again(), json(r, 4));
    case 1:
      return put(quote(r.pick(FORBIDDEN)), json(r, 4));
    case 2: {
      // The deepest legal nesting is 64: one more is refused, one less isn't.
      const levels = 64 - depth + r.pick([-1, 0, 0, 1, 1, 40]);
      return put('"deep"', r.chance(0.5) ? '['.repeat(levels) + ']'.repeat(levels) : `${'{"a":'.repeat(levels)}1${'}'.repeat(levels)}`);
    }
    case 3:
      return r.chance(0.7) ? put('"s"', quote(r.pick(LONE))) : put(quote(r.pick(LONE)), '1');
    default: {
      // Around 16 names, the scan changes how it keeps them; then perhaps one of them again.
      for (let n = r.list(12, 20, () => 0).length; n > 0; n -= 1) put(quote(`k${n}`), '0');
      if (r.chance(0.2)) put('"\\u006bey"', '0');
      if (r.chance(0.6)) put(again(), '1');
    }
  }
}

// ─── Bytes ─────────────────────────────────────────────────────────────────────

const STRUCTURAL = [...Buffer.from('{}[]",:\\ \n\r0-/.')].concat(0x00, 0x7f, 0xff);
const BROKEN = [[0xff], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xe2, 0x82], [0xf4, 0x90, 0x80, 0x80], [0xef, 0xbb, 0xbf], [0x80]];

/** One blind change: a cut, a flip, bytes put in, taken out or repeated, broken UTF-8, or a byte-order mark in front. */
export function mutate(r: Random, input: Buffer): Buffer {
  const at = r.int(input.length + 1);
  const to = Math.min(input.length, at + 1 + r.int(12));
  const [before, part, after] = [input.subarray(0, at), input.subarray(at, to), input.subarray(to)];
  switch (r.int(7)) {
    case 0:
      return before;
    case 1:
      return Buffer.concat([before, Buffer.from([r.chance(0.7) ? r.pick(STRUCTURAL) : r.int(256)]), input.subarray(at + 1)]);
    case 2:
      return Buffer.concat([before, Buffer.from([r.pick(STRUCTURAL)]), part, after]);
    case 3:
      return Buffer.concat([before, after]);
    case 4:
      return Buffer.concat([before, part, part, after]);
    case 5:
      return Buffer.concat([before, Buffer.from(r.pick(BROKEN)), part, after]);
    default:
      return Buffer.concat([Buffer.from(BROKEN[5]!), input]);
  }
}

/** Where a write of `length` bytes is split: mostly nowhere, else at a few places. */
export function cuts(r: Random, length: number): number[] {
  if (r.chance(0.5)) return [];
  return [...new Set(r.list(1, 5, () => r.int(length + 1)))].sort((a, b) => a - b);
}

/** `bytes` split at `at` (see {@link cuts}). */
export function split(bytes: Buffer, at: readonly number[]): Buffer[] {
  return [0, ...at].map((from, n) => bytes.subarray(from, at[n] ?? bytes.length));
}

/** One message as sent: most are valid, a third carries a twist or two, a fifth has bytes changed. As latin1, one character per byte. */
export function messageBytes(r: Random): string {
  const root = message(r);
  for (let n = r.pick([0, 0, 0, 1, 1, 2]); n > 0; n -= 1) twist(r, root);
  let bytes = Buffer.from(render(r, root));
  for (let n = r.pick([0, 0, 0, 0, 1, 2]); n > 0; n -= 1) bytes = mutate(r, bytes);
  return bytes.toString('latin1');
}
