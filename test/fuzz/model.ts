/**
 * What the front door must answer to one message (22-4), worked out apart from `src/`: the message is split into JSON
 * tokens by one regular expression, and `JSON.parse` is the judge of what is JSON. The signed texts come from
 * `test/support/ingress-answers.ts`. Only the JSON-RPC shape is judged by the SDK's own function, as in `src/`.
 */
import { isUtf8 } from 'node:buffer';
import { parseJSONRPCMessage } from '@modelcontextprotocol/server';
import type { RawScanReason } from '../../src/transport/raw-scan.js';
import { BATCH_ANSWER, PARSE_ERROR_ANSWER, anyScanRefusal, notJsonRpcAnswer, scanRefusal } from '../support/ingress-answers.js';

/** A broken rule. The campaign turns it, and anything else thrown, into a finding. `rule` is fixed text: it holds no input. */
export class Finding extends Error {
  constructor(
    readonly rule: string,
    detail?: unknown,
  ) {
    super(detail === undefined ? rule : `${rule}: ${JSON.stringify(detail)?.slice(0, 2_000)}`);
  }
}

export function check(ok: boolean, what: string, detail?: unknown): asserts ok {
  if (!ok) throw new Finding(what, detail);
}

/** The message a transport delivers, or the one answer that refuses it. */
export type Verdict = { readonly deliver: unknown } | { readonly refuse: RegExp };

const TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/gs;
const NUMBER_ID = /^(?:0|-?[1-9][0-9]{0,14})$/;
const STRING_ID = /^"[\x20\x21\x23-\x5b\x5d-\x7e]{1,128}"$/;

/** Reads JSON that `JSON.parse` takes: the first rule of the raw scan it breaks, and the members of its top level. */
function read(text: string): { broken?: RawScanReason; members: [name: string, value: string][] } {
  const tokens = text.match(TOKEN) ?? [];
  const open: Set<string>[] = [];
  const members: [string, string][] = [];
  let broken: RawScanReason | undefined;
  for (const [at, token] of tokens.entries()) {
    if (token === '{' || token === '[') {
      if (open.length === 64) broken ??= 'too_deep';
      open.push(new Set());
    } else if (token === '}' || token === ']') {
      open.pop();
    } else if (token.startsWith('"')) {
      const value = JSON.parse(token) as string;
      if (/\p{Surrogate}/u.test(value)) broken ??= 'lone_surrogate';
      if (tokens[at + 1] !== ':') continue;
      if (['__proto__', 'constructor', 'prototype'].includes(value)) broken ??= 'forbidden_key';
      const names = open.at(-1)!;
      if (names.has(value)) broken ??= 'duplicate_key';
      names.add(value);
      if (open.length === 1) members.push([token, tokens[at + 2]!]);
    }
  }
  return { broken, members };
}

/** The value of a body that is UTF-8, JSON and breaks no rule of the raw scan; undefined for any other. */
export function plainJson(bytes: Buffer): unknown {
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    return isUtf8(bytes) && read(bytes.toString('utf8')).broken === undefined ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The `id` a refusal of this message repeats, by the signed rules 1 and 4 to 7 (draft 6.2); null for none. */
function echoed(members: readonly [string, string][]): string | null {
  const values = (name: string): string[] => members.filter(([key]) => key === `"${name}"`).map(([, value]) => value);
  const [ids, methods] = [values('id'), values('method')];
  if (members.some(([key]) => key.includes('\\')) || values('result').length + values('error').length > 0) return null;
  if (ids.length !== 1 || methods.length !== 1 || !methods[0]!.startsWith('"')) return null;
  return NUMBER_ID.test(ids[0]!) || STRING_ID.test(ids[0]!) ? ids[0]! : null;
}

/** The whole of `text` and nothing else. */
export const exactly = (text: string): RegExp => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
const oneOf = (...patterns: readonly RegExp[]): RegExp => new RegExp(patterns.map((p) => `(?:${p.source})`).join('|'));

/** The verdict on one message that isn't empty and is within the limit. `hook`: whether the test's scan hook refuses it. */
export function judge(bytes: Buffer, hook: boolean): Verdict {
  let value: unknown;
  const text = bytes.toString('utf8');
  try {
    if (!isUtf8(bytes)) throw new SyntaxError();
    value = JSON.parse(text);
  } catch {
    // Not JSON. The scan may meet a broken rule before the bad byte; then the answer may repeat an `id` that is there.
    const ids = [...bytes.toString('latin1').matchAll(/"id"\s*:\s*(-?[0-9]+|"[^"\\]*")/g)].map((m) => m[1]!);
    const allowed = [null, ...ids.filter((id) => NUMBER_ID.test(id) || STRING_ID.test(id))];
    const refused = oneOf(...allowed.map((id) => (hook ? anyScanRefusal(id) : scanRefusalOnly(id))));
    return { refuse: hook ? refused : oneOf(refused, exactly(PARSE_ERROR_ANSWER)) };
  }
  const { broken, members } = read(text);
  const top = typeof value === 'object' && value !== null && !Array.isArray(value) ? members : [];
  if (broken !== undefined || hook) return { refuse: scanRefusal(broken ?? 'hook', echoed(top)) };
  if (Array.isArray(value)) return { refuse: exactly(BATCH_ANSWER) };
  try {
    return { deliver: parseJSONRPCMessage(value) };
  } catch {
    return { refuse: exactly(notJsonRpcAnswer(echoed(top))) };
  }
}

const REASONS: readonly RawScanReason[] = ['duplicate_key', 'forbidden_key', 'too_deep', 'lone_surrogate'];
const scanRefusalOnly = (id: string | null): RegExp => oneOf(...REASONS.map((reason) => scanRefusal(reason, id)));
