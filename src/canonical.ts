// ─── Strict arguments and the canonical form (ADR-003 §2, §5a; R-16, R-31) ─────
//
// Exported for the gate pipeline (plan 18-07); nothing calls these yet.

/**
 * The subset of JSON Schema that {@link parseStrict} enforces. Keywords it doesn't
 * know are ignored, never loosened into "anything goes" for a value.
 *
 * @since v2.0 (Phase 18)
 */
export interface StrictSchema {
  readonly type?: string | readonly string[];
  readonly properties?: { readonly [key: string]: StrictSchema };
  readonly required?: readonly string[];
  readonly items?: StrictSchema;
  readonly enum?: readonly unknown[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
}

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

function parseValue(schema: StrictSchema, value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Refusal('too_deep');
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

/**
 * The one canonical serialisation of validated arguments: object keys sorted by
 * UTF-16 code unit, no whitespace, arrays in order. Two argument objects with the same
 * content give the same string whatever their key order.
 *
 * @since v2.0 (Phase 18)
 */
export function canonicalise(args: unknown): string {
  if (Array.isArray(args)) return `[${args.map(canonicalise).join(',')}]`;
  if (isRecord(args)) {
    const keys = Object.keys(args).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalise(args[key])}`).join(',')}}`;
  }
  const text = JSON.stringify(args) as string | undefined;
  if (text === undefined || (typeof args === 'number' && !Number.isFinite(args))) {
    throw new TypeError('MCPack: canonicalise accepts only JSON values.');
  }
  return text;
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
