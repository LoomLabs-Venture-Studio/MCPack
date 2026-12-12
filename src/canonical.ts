// ─── Strict arguments and the canonical form (ADR-003 §2, §5a; R-16, R-31) ─────
//
// Exported for the gate pipeline (plan 18-07); nothing calls these yet.

/**
 * The subset of JSON Schema that {@link parseStrict} enforces: `type`,
 * `properties`, `required`, `items`, `enum`, `const`, the four numeric
 * bounds, `pattern`, `maxLength` (in code points), `anyOf` and `oneOf`, and
 * the boolean sub-schemas `true` (anything) and `false` (nothing) (D-18-40).
 * Keywords it doesn't know are ignored, never loosened into "anything goes"
 * for a value.
 *
 * @since v2.0 (Phase 18)
 */
export interface StrictSchema {
  readonly type?: string | readonly string[];
  readonly properties?: { readonly [key: string]: StrictSchemaNode };
  readonly required?: readonly string[];
  readonly items?: StrictSchemaNode;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  /** An ECMAScript regex the string must match somewhere (JSON Schema search semantics). */
  readonly pattern?: string;
  /** Most code points in a string. */
  readonly maxLength?: number;
  /** The value must be accepted by at least one branch (as well as by the rest of this schema). */
  readonly anyOf?: readonly StrictSchemaNode[];
  /** The value must be accepted by exactly one branch (as well as by the rest of this schema). */
  readonly oneOf?: readonly StrictSchemaNode[];
}

/**
 * A sub-schema: an object, or the boolean schemas `true` (accepts anything)
 * and `false` (accepts nothing).
 *
 * @since v2.0 (Phase 18)
 */
export type StrictSchemaNode = StrictSchema | boolean;

/**
 * Why {@link parseStrict} refused arguments. Internal: the caller sees one generic
 * refusal that names no key or value.
 *
 * @since v2.0 (Phase 18)
 */
export type StrictReason =
  | 'not_object'
  | 'unknown_key'
  | 'forbidden_key'
  | 'missing_required'
  | 'wrong_type'
  | 'not_finite'
  | 'unsafe_integer'
  | 'out_of_range'
  | 'not_in_enum'
  | 'not_const'
  | 'pattern'
  | 'too_long'
  | 'false_schema'
  | 'too_deep';

/**
 * Outcome of {@link parseStrict}: on success, a deep copy built from null-prototype
 * objects.
 *
 * @since v2.0 (Phase 18)
 */
export type StrictResult = { ok: true; args: Record<string, unknown> } | { ok: false; reason: StrictReason };

/** Same limit as the raw scan (ADR-003 §5a). */
const MAX_DEPTH = 64;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * The argument names the gate reserves on every tool (ADR-003 §2, D-18-17).
 *
 * @since v2.0 (Phase 18)
 */
export const RESERVED_ARGUMENTS: readonly string[] = Object.freeze(['plan_handle', 'hold_id']);

/** Caller `_meta` keys under this prefix are MCPack's own and never pass through (RA-11). */
const MCPACK_META_PREFIX = 'mcpack/';

const JSON_KINDS: ReadonlySet<string> = new Set(['null', 'boolean', 'string', 'integer', 'number', 'array', 'object']);

class Refusal {
  constructor(readonly reason: StrictReason) {}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Validates call arguments against a tool's input schema and copies them into
 * null-prototype objects.
 *
 * - Keys are checked with `Object.hasOwn` against `schema.properties`, so inherited
 *   names (`constructor`, `toString`, …) are unknown keys; `__proto__`, `constructor`
 *   and `prototype` are refused outright. Unknown keys are refused at every object
 *   level that declares `properties`.
 * - Types are strict: `"100"` is not a number, `1.5` is not an integer, `NaN` and
 *   infinities are refused, and so is any integral number outside the safe-integer
 *   range. `minimum`/`maximum` and their exclusive forms refuse negatives (or anything
 *   else) where the schema forbids them. `enum` compares with `Object.is` for
 *   primitives.
 * - `const` compares canonical JSON; `pattern` must match a string; `maxLength`
 *   counts code points; a `false` sub-schema refuses any value; `anyOf` needs one
 *   branch and `oneOf` exactly one branch to accept the value (D-18-40).
 * - Nesting deeper than 64 levels is refused.
 *
 * Reserved arguments are not schema properties: strip them first ({@link stripReserved}).
 *
 * @since v2.0 (Phase 18)
 */
export function parseStrict(schema: StrictSchema, raw: unknown): StrictResult {
  if (!isRecord(raw)) return { ok: false, reason: 'not_object' };
  try {
    return { ok: true, args: parseValue(schema, raw, 1) as Record<string, unknown> };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, reason: error.reason };
    throw error;
  }
}

const PATTERN_CACHE = new Map<string, RegExp | null>();

/** A schema `pattern`, compiled once: Unicode mode, else plain; null when it doesn't compile either way. */
function schemaPattern(source: string): RegExp | null {
  let re = PATTERN_CACHE.get(source);
  if (re === undefined) {
    re = null;
    for (const flags of ['u', '']) {
      try {
        re = new RegExp(source, flags);
        break;
      } catch {
        // Try the next flags; a pattern that never compiles refuses every value (fails closed).
      }
    }
    PATTERN_CACHE.set(source, re);
  }
  return re;
}

/** Whether a string has more than `max` code points, without building an array of them. */
function longerThan(value: string, max: number): boolean {
  if (value.length <= max) return false;
  let count = 0;
  for (const _ of value) {
    count += 1;
    if (count > max) return true;
  }
  return false;
}

/** Whether two JSON values have the same canonical form. */
function sameJson(a: unknown, b: unknown): boolean {
  try {
    return canonicalise(a) === canonicalise(b);
  } catch {
    return false;
  }
}

/** How many branches accept the value (stops at `stopAt`). A branch's refusal is not an error. */
function acceptingBranches(branches: readonly StrictSchemaNode[], value: unknown, depth: number, stopAt: number): number {
  let accepted = 0;
  for (const branch of branches) {
    try {
      parseValue(branch, value, depth);
      accepted += 1;
      if (accepted >= stopAt) break;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
    }
  }
  return accepted;
}

function typesOf(schema: StrictSchema): readonly string[] | undefined {
  if (schema.type === undefined) return undefined;
  return typeof schema.type === 'string' ? [schema.type] : schema.type;
}

function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function parseValue(node: StrictSchemaNode, value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Refusal('too_deep');
  if (node === false) throw new Refusal('false_schema');
  const schema: StrictSchema = node === true ? {} : node;
  const kind = kindOf(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Refusal('not_finite');
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Refusal('unsafe_integer');
  }
  const types = typesOf(schema);
  if (types !== undefined) {
    const matches = types.includes(kind) || (kind === 'integer' && types.includes('number'));
    if (!matches) throw new Refusal('wrong_type');
  }
  // undefined, functions, symbols and bigints are not JSON values.
  if (!JSON_KINDS.has(kind)) throw new Refusal('wrong_type');
  if (schema.enum !== undefined && !schema.enum.some((option) => Object.is(option, value))) {
    throw new Refusal('not_in_enum');
  }
  if (Object.hasOwn(schema, 'const') && !sameJson(schema.const, value)) throw new Refusal('not_const');
  // anyOf / oneOf only decide whether the value is accepted; the copy comes from the rest of this schema.
  if (schema.anyOf !== undefined && acceptingBranches(schema.anyOf, value, depth, 1) === 0) {
    throw new Refusal('wrong_type');
  }
  if (schema.oneOf !== undefined && acceptingBranches(schema.oneOf, value, depth, 2) !== 1) {
    throw new Refusal('wrong_type');
  }
  if (typeof value === 'string') {
    if (schema.maxLength !== undefined && longerThan(value, schema.maxLength)) throw new Refusal('too_long');
    if (schema.pattern !== undefined && schemaPattern(schema.pattern)?.test(value) !== true) throw new Refusal('pattern');
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) throw new Refusal('out_of_range');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Refusal('out_of_range');
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) throw new Refusal('out_of_range');
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) throw new Refusal('out_of_range');
    return value;
  }
  if (Array.isArray(value)) {
    const items = schema.items ?? {};
    return value.map((item) => parseValue(items, item, depth + 1));
  }
  if (isRecord(value)) return parseObject(schema, value, depth);
  return value;
}

function parseObject(schema: StrictSchema, value: Record<string, unknown>, depth: number): Record<string, unknown> {
  const properties = schema.properties;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Refusal('forbidden_key');
    const sub = properties === undefined ? {} : Object.hasOwn(properties, key) ? properties[key]! : undefined;
    if (sub === undefined) throw new Refusal('unknown_key');
    out[key] = parseValue(sub, value[key], depth + 1);
  }
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(out, key)) throw new Refusal('missing_required');
  }
  return out;
}

// ─── Canonical JSON: RFC 8785 (JCS), the one canonicaliser (D-20-16) ───────────

/** A lone UTF-16 surrogate: with the `u` flag, a valid pair is one code point and doesn't match. */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * Whether `value` holds a lone (unpaired) UTF-16 surrogate, which canonical JSON
 * (RFC 8785 §3.2.2.2) refuses. A valid pair, such as an emoji, is not one.
 * {@link canonicalise} and the identity layer's checks share it.
 *
 * @since v2.0 (Phase 19)
 */
export function hasLoneSurrogate(value: string): boolean {
  return LONE_SURROGATE.test(value);
}

/**
 * Options of {@link canonicalise}.
 *
 * @since v2.0 (Phase 20)
 */
export interface CanonicalOptions {
  /**
   * An object member whose value is `undefined`: `'refuse'` (the default) or
   * `'omit'`, which leaves the member out as `JSON.stringify` does. A value
   * without such a member has the same canonical form either way. The journal
   * omits them (its records carry optional fields as `undefined`); every other
   * caller refuses them.
   */
  readonly undefinedMembers?: 'refuse' | 'omit';
}

/** Fixed texts: a refusal never carries the input, which may be a caller's. */
function refuse(what: string): never {
  throw new TypeError(`MCPack: canonical JSON (RFC 8785) refuses ${what}.`);
}

/** A string's JSON text; a lone surrogate is refused, never escaped (RFC 8785 §3.2.2.2). */
function canonicalString(value: string): string {
  if (LONE_SURROGATE.test(value)) refuse('a string with a lone (unpaired) UTF-16 surrogate');
  return JSON.stringify(value);
}

function canonicalValue(value: unknown, omit: boolean): string {
  switch (typeof value) {
    case 'string':
      return canonicalString(value);
    case 'number':
      // §3.2.2.3: ECMAScript's Number serialisation; NaN and the infinities MUST stop it.
      if (!Number.isFinite(value)) refuse('a non-finite number');
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'object': {
      if (value === null) return 'null';
      if (Array.isArray(value)) {
        const parts: string[] = [];
        // An index loop, so a hole is seen and refused, never skipped.
        for (let i = 0; i < value.length; i += 1) {
          const item: unknown = value[i];
          if (item === undefined && !(i in value)) refuse('an array with a hole');
          parts.push(canonicalValue(item, omit));
        }
        return `[${parts.join(',')}]`;
      }
      // Plain data only: a class instance, a Date, a Map or a boxed primitive has no one JSON form.
      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) refuse('an object that is not plain JSON data');
      const record = value as Record<string, unknown>;
      const parts: string[] = [];
      // Default sort: UTF-16 code units, as §3.2.3 requires.
      for (const key of Object.keys(record).sort()) {
        // The name first: a lone surrogate in it is refused even when the member is left out.
        const name = canonicalString(key);
        const member = record[key];
        if (member === undefined) {
          if (omit) continue;
          refuse('an object member whose value is undefined');
        }
        parts.push(`${name}:${canonicalValue(member, omit)}`);
      }
      return `{${parts.join(',')}}`;
    }
    default:
      // undefined (outside an object member), functions, symbols and bigints are not JSON values.
      return refuse(`a value of type ${typeof value}`);
  }
}

/**
 * The one canonical JSON of MCPack (RFC 8785, JCS; 19-FORMAT-DRAFT §2.4):
 * object members sorted by the UTF-16 code units of their names at every
 * depth, no whitespace, numbers in ECMAScript form, strings escaped as
 * `JSON.stringify` does. Arguments, keyed argument digests, the policy hash,
 * the manifest hash, the configuration fingerprint and the journal's frames
 * and hash chains all use it (D-20-16), so one value has one form everywhere.
 *
 * Refused with a `TypeError` whose fixed text carries none of the input:
 * a string, value or member name, with a lone (unpaired) UTF-16 surrogate
 * (RFC 8785 §3.2.2.2); a non-finite number; an array with a hole; an object
 * that is not plain data (only `Object.prototype` or a null prototype);
 * `undefined`, a function, a symbol or a bigint; and an object member whose
 * value is `undefined`, unless `options.undefinedMembers` is `'omit'`. A
 * rulebook or manifest with a lone surrogate is refused at startup by the
 * field's path, and ingress refuses one in a request before it parses.
 *
 * Its UTF-8 encoding is what is hashed and framed.
 *
 * @since v2.0 (Phase 18); also the journal's, with `{ undefinedMembers: 'omit' }`, since Phase 20
 */
export function canonicalise(value: unknown, options?: CanonicalOptions): string {
  return canonicalValue(value, options?.undefinedMembers === 'omit');
}

/**
 * Where a lone surrogate is (see {@link findLoneSurrogate}): the member names
 * and array indexes from the root; `inName` when it is in a member's name,
 * which the path then leaves out (it ends at the object holding the member).
 *
 * @since v2.0 (Phase 20)
 */
export interface LoneSurrogateAt {
  readonly path: readonly (string | number)[];
  readonly inName: boolean;
}

/**
 * The first lone (unpaired) UTF-16 surrogate in a JSON value, in canonical
 * order (members by name, each name before its value), or undefined. Walks
 * plain objects and arrays only, once each. For startup refusals that name
 * the field (D-20-16): never on a call's path.
 *
 * @since v2.0 (Phase 20)
 */
export function findLoneSurrogate(value: unknown): LoneSurrogateAt | undefined {
  const path: (string | number)[] = [];
  const seen = new Set<object>();
  const walk = (node: unknown): boolean | undefined => {
    if (typeof node === 'string') return LONE_SURROGATE.test(node) ? false : undefined;
    if (typeof node !== 'object' || node === null || seen.has(node)) return undefined;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        path.push(i);
        const found = walk(node[i]);
        if (found !== undefined) return found;
        path.pop();
      }
      return undefined;
    }
    const proto: unknown = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) return undefined;
    for (const key of Object.keys(node).sort()) {
      if (LONE_SURROGATE.test(key)) return true;
      path.push(key);
      const found = walk((node as Record<string, unknown>)[key]);
      if (found !== undefined) return found;
      path.pop();
    }
    return undefined;
  };
  const inName = walk(value);
  return inName === undefined ? undefined : { path: Object.freeze([...path]), inName };
}

/** A member name that reads as itself after a dot. */
const PLAIN_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * A field path for a refusal: `root`, then `.name` for a plain member name,
 * `["name"]` for any other, and `[i]` for an array index; for example
 * `manifest.rulebook.tools.issue_refund.target.pattern`.
 *
 * @since v2.0 (Phase 20)
 */
export function fieldPath(root: string, path: readonly (string | number)[]): string {
  let out = root;
  for (const part of path) {
    out += typeof part === 'number' ? `[${part}]` : PLAIN_NAME.test(part) ? `.${part}` : `[${JSON.stringify(part)}]`;
  }
  return out;
}

/**
 * A null-prototype copy of top-level arguments without the reserved names
 * `plan_handle` and `hold_id` (ADR-003 §2). The caller's object is not changed.
 *
 * @since v2.0 (Phase 18)
 */
export function stripReserved(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(args)) {
    if (!RESERVED_ARGUMENTS.includes(key)) out[key] = args[key];
  }
  return out;
}

/**
 * A null-prototype copy of a caller's `_meta` without any key under `mcpack/`
 * (RA-11, D-18-17). `undefined` stays `undefined`.
 *
 * @since v2.0 (Phase 18)
 */
export function stripMcpackMeta(meta: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(meta)) {
    if (!key.startsWith(MCPACK_META_PREFIX)) out[key] = meta[key];
  }
  return out;
}
