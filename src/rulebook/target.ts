/**
 * Reading the rulebook's declarative data against a call's arguments: JSON
 * Pointers ({@link ArgPath}), the fixed canonicalisation steps, the canonical
 * target ({@link canonicaliseTarget}), the measure ({@link readMeasure}) and
 * the one {@link evaluateCondition} shared by `denyIf` and `hold.when`.
 *
 * Pure functions with no I/O, so the same inputs always give the same answer
 * (RE-5).
 *
 * @since v2.0 (Phase 18)
 */
import { posix } from 'node:path';
import { canonicalise } from '../canonical.js';
import { CANONICALISE_ORDER } from './types.js';
import type { ArgPath, CanonicaliseStep, NormalisedCondition, NormalisedTarget, NormalisedToolRule } from './types.js';

// ─── Pointers ───────────────────────────────────────────────────────────────────

/**
 * An ArgPath as an RFC 6901 pointer: a bare name `x` becomes `/x` (with `~`
 * and `/` in the name escaped); a pointer is kept as it is.
 *
 * @since v2.0 (Phase 18)
 */
export function toPointer(path: ArgPath): string {
  if (path.startsWith('/')) return path;
  return `/${path.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

/**
 * The reference tokens of a pointer, unescaped. Undefined for a pointer that
 * is malformed (no leading `/`, or a `~` not followed by 0 or 1).
 *
 * @since v2.0 (Phase 18)
 */
export function pointerTokens(pointer: string): string[] | undefined {
  if (!pointer.startsWith('/')) return undefined;
  const tokens = pointer.slice(1).split('/');
  for (const token of tokens) if (/~(?![01])/.test(token)) return undefined;
  return tokens.map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** What a pointer that doesn't resolve reads as. */
export const MISSING: unique symbol = Symbol('mcpack.missing');

/**
 * Resolve a (normalised) pointer in the arguments, own properties only; an
 * array is indexed by a decimal token. {@link MISSING} when any step is absent.
 *
 * @since v2.0 (Phase 18)
 */
export function resolvePointer(args: unknown, pointer: string): unknown {
  const tokens = pointerTokens(pointer);
  if (tokens === undefined) return MISSING;
  let node: unknown = args;
  for (const token of tokens) {
    if (Array.isArray(node)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return MISSING;
      const index = Number(token);
      if (!Object.hasOwn(node, index)) return MISSING;
      node = node[index];
    } else if (typeof node === 'object' && node !== null) {
      if (!Object.hasOwn(node, token)) return MISSING;
      node = (node as Record<string, unknown>)[token];
    } else {
      return MISSING;
    }
  }
  return node === undefined ? MISSING : node;
}

// ─── Canonicalisation ───────────────────────────────────────────────────────────

const STEP_FUNCTIONS: Readonly<Record<CanonicaliseStep, (s: string) => string>> = Object.freeze({
  trim: (s: string) => s.trim(),
  nfkc: (s: string) => s.normalize('NFKC'),
  // Full case folding approximated by upper then lower case ('ß' → 'ss').
  casefold: (s: string) => s.toUpperCase().toLowerCase(),
  digitsOnly: (s: string) => s.replace(/[^0-9]/g, ''),
  // Strip leading zeros from every run of digits; a run of zeros keeps one.
  stripLeadingZeros: (s: string) => s.replace(/(?<![0-9])0+(?=[0-9])/g, ''),
  posixPath: (s: string) => {
    const normal = posix.normalize(s);
    return normal.length > 1 && normal.endsWith('/') ? normal.slice(0, -1) : normal;
  },
});

/**
 * The listed steps in the fixed order trim, nfkc, casefold, digitsOnly,
 * stripLeadingZeros, posixPath, whatever the listed order.
 *
 * @since v2.0 (Phase 18)
 */
export function orderSteps(steps: readonly CanonicaliseStep[]): CanonicaliseStep[] {
  return CANONICALISE_ORDER.filter((step) => steps.includes(step));
}

/**
 * Apply canonicalisation steps to a string, always in the fixed order.
 *
 * @since v2.0 (Phase 18)
 */
export function applySteps(value: string, steps: readonly CanonicaliseStep[]): string {
  let out = value;
  for (const step of orderSteps(steps)) out = STEP_FUNCTIONS[step](out);
  return out;
}

// ─── Regexes ────────────────────────────────────────────────────────────────────

const REGEX_CACHE = new Map<string, RegExp>();

/**
 * The longest string (UTF-8 bytes) a rulebook regex is ever run on (R1-A-6).
 * Rulebook regexes run in V8's backtracking engine on values the caller
 * controls, before the plan check, and a synchronous regex can't be timed
 * out; a longer value fails closed instead: a target is refused, a condition
 * matches.
 *
 * @since v2.0 (Phase 18)
 */
export const MAX_REGEX_INPUT_BYTES = 4096;

/** Whether a string is too long for a rulebook regex (UTF-8 bytes are never fewer than UTF-16 units). */
function tooLongForRegex(s: string): boolean {
  return s.length > MAX_REGEX_INPUT_BYTES || Buffer.byteLength(s, 'utf8') > MAX_REGEX_INPUT_BYTES;
}

/**
 * Compile a rulebook regex (Unicode mode). `full` anchors it to match the
 * whole string. Throws a SyntaxError for a regex that doesn't compile.
 *
 * @since v2.0 (Phase 18)
 */
export function compileRegex(source: string, full = false): RegExp {
  const key = `${full ? 'F' : 'S'}${source}`;
  let re = REGEX_CACHE.get(key);
  if (re === undefined) {
    re = new RegExp(full ? `^(?:${source})$` : source, 'u');
    REGEX_CACHE.set(key, re);
  }
  return re;
}

/**
 * The number of capturing groups in a regex source (which must compile).
 *
 * @since v2.0 (Phase 18)
 */
export function groupCount(source: string): number {
  return (new RegExp(`${source}|`, 'u').exec('') as RegExpExecArray).length - 1;
}

// ─── Targets ────────────────────────────────────────────────────────────────────

/**
 * Why a target was refused. Internal: the caller sees the generic refusal.
 *
 * @since v2.0 (Phase 18)
 */
export type TargetRefusal =
  | 'missing'
  | 'not_scalar'
  | 'not_array'
  | 'empty'
  | 'too_many'
  | 'no_capture'
  | 'pattern'
  | 'parts'
  | 'too_long';

/**
 * Most rolling caps that may name one tool (R1-C-10). Each can add a window
 * group of its own to the tool's operation record, so
 * {@link MAX_TARGET_ELEMENTS} is computed with this many; validation refuses
 * a rulebook with more.
 *
 * @since v2.0 (Phase 18)
 */
export const MAX_ROLLING_CAPS_PER_TOOL = 8;

/**
 * Most elements of an `each` target (R1-A-5): every element is canonicalised
 * and pattern-checked at stage 5, then keyed and read once per window, so a
 * larger array is refused at stage 5 before any of that.
 *
 * It is also the largest count whose operation record fits at stage 9, for
 * any rule (R1-C-10). The record (`[key, record]` as JSON, at most
 * `PERSISTED_LIMITS.recordBytes`, 16,384 bytes) is largest for a tool with a
 * plan, an `approvalThreshold` (one window per target) and
 * {@link MAX_ROLLING_CAPS_PER_TOOL} rolling caps of different widths, a
 * 128-byte name (`toolNameBytes`), 32-character key IDs and 16-digit numbers:
 * 1,119 bytes without windows, 267 for the first target's window group, 99 for
 * each further target (one digest's hex) and 270 for each rolling cap's group.
 * 1,119 + 267 + 99 × 129 + 270 × 8 = 16,317 bytes at 130 targets; 131 would
 * take 16,416.
 *
 * @since v2.0 (Phase 18)
 */
export const MAX_TARGET_ELEMENTS = 130;

/**
 * A canonical target: one key per target (one per element for `each`). A
 * composite target's key is the canonical JSON array of its parts, so
 * `["a,b","c"]` and `["a","b,c"]` never collide (D-18-35); `parts` keeps the
 * parts for display, labelled by argument.
 *
 * @since v2.0 (Phase 18)
 */
export type TargetResult =
  | { readonly ok: true; readonly keys: readonly string[]; readonly parts?: readonly string[] }
  | { readonly ok: false; readonly reason: TargetRefusal };

/** One scalar part, canonicalised: a string, or a finite number as its decimal text. */
function scalarText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/**
 * Canonicalise one single-part value: steps, then capture, then the pattern.
 * Both capture and pattern must match the whole canonical value (R1-A-4): a
 * capture that searched would take `example.com` out of
 * `x1@outside.net, x2@example.com`.
 */
function canonicalPart(
  value: unknown,
  steps: readonly CanonicaliseStep[],
  pattern: string,
  capture: string | undefined,
): string | TargetRefusal {
  const text = scalarText(value);
  if (text === undefined) return 'not_scalar';
  let canonical = applySteps(text, steps);
  if (tooLongForRegex(canonical)) return 'too_long';
  if (capture !== undefined) {
    const m = compileRegex(capture, true).exec(canonical);
    if (m === null || m[1] === undefined) return 'no_capture';
    canonical = m[1];
  }
  return compileRegex(pattern, true).test(canonical) ? canonical : 'pattern';
}

/**
 * The canonical target of a value (ADR-003 §3a, D-18-35): `value` is the
 * argument's value for a single target (an array for `each`), or the list of
 * part values for a composite target (as a plan's `targets` carry it). Steps
 * run in the fixed order, then capture, then the pattern; capture and pattern
 * both match in full. An `each` value must be a non-empty array (R1-A-13) of
 * at most {@link MAX_TARGET_ELEMENTS} elements (R1-A-5).
 *
 * @since v2.0 (Phase 18)
 */
export function canonicaliseTarget(target: NormalisedTarget, value: unknown): TargetResult {
  if (value === MISSING || value === undefined) return { ok: false, reason: 'missing' };
  if (Array.isArray(target.arg)) {
    const patterns = target.pattern as readonly string[];
    if (!Array.isArray(value) || value.length !== patterns.length) return { ok: false, reason: 'parts' };
    const parts: string[] = [];
    for (let i = 0; i < patterns.length; i += 1) {
      const part = canonicalPart(value[i], target.canonicalise, patterns[i]!, undefined);
      if (part === 'not_scalar' || part === 'pattern' || part === 'too_long') return { ok: false, reason: part };
      parts.push(part);
    }
    return { ok: true, keys: [canonicalise(parts)], parts };
  }
  const pattern = target.pattern as string;
  let values: readonly unknown[] = [value];
  if (target.each) {
    if (!Array.isArray(value)) return { ok: false, reason: 'not_array' };
    // An empty array names no target, so it could pass a plan that names targets (R1-A-13).
    if (value.length === 0) return { ok: false, reason: 'empty' };
    if (value.length > MAX_TARGET_ELEMENTS) return { ok: false, reason: 'too_many' };
    values = value;
  }
  const keys: string[] = [];
  for (const element of values) {
    const part = canonicalPart(element, target.canonicalise, pattern, target.capture);
    if (part === 'not_scalar' || part === 'no_capture' || part === 'pattern' || part === 'too_long') {
      return { ok: false, reason: part };
    }
    keys.push(part);
  }
  return { ok: true, keys };
}

/**
 * The canonical target of a call: reads the target argument(s) from the
 * arguments, then {@link canonicaliseTarget}.
 *
 * @since v2.0 (Phase 18)
 */
export function targetOfCall(target: NormalisedTarget, args: unknown): TargetResult {
  if (Array.isArray(target.arg)) {
    const values = (target.arg as readonly string[]).map((pointer) => resolvePointer(args, pointer));
    if (values.includes(MISSING)) return { ok: false, reason: 'missing' };
    return canonicaliseTarget(target, values);
  }
  return canonicaliseTarget(target, resolvePointer(args, target.arg as string));
}

// ─── Variants (D-18-38) ─────────────────────────────────────────────────────────

/**
 * What {@link forwardTarget} decided: the arguments to use from stage 5 on
 * (the canonical target values in place of the ones sent, with
 * `onVariant: 'forward'`), or a refusal.
 *
 * @since v2.0 (Phase 18)
 */
export type VariantResult = { readonly ok: true; readonly args: Record<string, unknown> } | { readonly ok: false };

/** A copy of `node` with the value at `tokens` replaced; objects keep a null prototype. */
function withValueAt(node: unknown, tokens: readonly string[], value: unknown): unknown {
  if (tokens.length === 0) return value;
  const [head, ...rest] = tokens as [string, ...string[]];
  if (Array.isArray(node)) {
    const copy = node.slice();
    copy[Number(head)] = withValueAt(node[Number(head)], rest, value);
    return copy;
  }
  const copy: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, node);
  copy[head] = withValueAt((node as Record<string, unknown>)[head], rest, value);
  return copy;
}

/**
 * Compare each target value as sent with its canonical form: the target's
 * steps only, on the whole value, before any capture (D-18-38). Equal: the
 * arguments are used as they are. Different: the generic refusal, or with
 * `onVariant: 'forward'` the canonical value replaces the one sent, so the
 * tool acts on exactly what the plan, the windows and the conditions saw. A
 * number whose canonical text differs from its text is refused either way.
 * A missing or non-scalar value is left for {@link targetOfCall} to refuse.
 *
 * @since v2.0 (Phase 18)
 */
export function forwardTarget(target: NormalisedTarget, args: Record<string, unknown>): VariantResult {
  let out: Record<string, unknown> = args;
  for (const pointer of targetPointers(target)) {
    const value = resolvePointer(out, pointer);
    // A non-array, empty or over-long each value is left for targetOfCall to refuse, before any canonicalising (R1-A-5).
    if (target.each && (!Array.isArray(value) || value.length === 0 || value.length > MAX_TARGET_ELEMENTS)) continue;
    const elements: readonly unknown[] = target.each ? (value as readonly unknown[]) : [value];
    let changed = false;
    let numberVariant = false;
    const canonical = elements.map((element) => {
      if (typeof element === 'number') {
        numberVariant ||= applySteps(String(element), target.canonicalise) !== String(element);
        return element;
      }
      if (typeof element !== 'string') return element;
      const text = applySteps(element, target.canonicalise);
      changed ||= text !== element;
      return text;
    });
    if (numberVariant) return { ok: false };
    if (!changed) continue;
    if (target.onVariant !== 'forward') return { ok: false };
    out = withValueAt(out, pointerTokens(pointer)!, target.each ? canonical : canonical[0]) as Record<string, unknown>;
  }
  return { ok: true, args: out };
}

// ─── Measures ───────────────────────────────────────────────────────────────────

/** A value's size: `value` a number as is, `length` items or code points, `bytes` UTF-8 size. */
function sizeOf(value: unknown, of: 'value' | 'length' | 'bytes'): number | undefined {
  if (of === 'value') return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  if (of === 'length') {
    if (Array.isArray(value)) return value.length;
    if (typeof value === 'string') return [...value].length;
    return undefined;
  }
  return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : undefined;
}

/**
 * The call's measure, read by the gate from the arguments, never from a
 * self-reported count: 1 for a tool without a measure, undefined when the
 * measure argument is absent or of the wrong kind (the call is refused,
 * D-18-34). A measure is a non-negative safe integer (D-18-39): a negative,
 * fractional or unsafe number is undefined too, so it can never lower a
 * plan's usage, a window or a rolling cap.
 *
 * @since v2.0 (Phase 18)
 */
export function readMeasure(rule: NormalisedToolRule, args: unknown): number | undefined {
  if (rule.measure === undefined) return 1;
  const value = resolvePointer(args, rule.measure.arg);
  if (value === MISSING) return undefined;
  const size = sizeOf(value, rule.measure.of);
  return size !== undefined && Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

// ─── Conditions ─────────────────────────────────────────────────────────────────

/** The pointers a target canonicalises (every part of a composite). */
export function targetPointers(target: NormalisedTarget | undefined): readonly string[] {
  if (target === undefined) return [];
  return Array.isArray(target.arg) ? (target.arg as readonly string[]) : [target.arg as string];
}

/**
 * Whether a scalar has the type its operator compares: a number for `gt` and
 * `lt`, a string for `matches` and `notMatches`, the type of the value (or of
 * one of the listed values) for `eq`, `in` and `notIn`.
 */
function typeFits(condition: NormalisedCondition, value: unknown): boolean {
  const expected = condition.value;
  switch (condition.op) {
    case 'gt':
    case 'lt':
      return typeof value === 'number';
    case 'matches':
    case 'notMatches':
      return typeof value === 'string';
    case 'eq':
      return isPrimitive(value) && typeof value === typeof expected;
    default:
      // in, notIn (exists and notExists are decided before any scalar is tested).
      return isPrimitive(value) && (expected as readonly unknown[]).some((item) => typeof item === typeof value);
  }
}

/**
 * One scalar against one operator. A scalar of the wrong type matches
 * (D-18-40), and so does a string too long for a regex (R1-A-6).
 */
function testScalar(condition: NormalisedCondition, value: unknown): boolean {
  if (!typeFits(condition, value)) return true;
  if ((condition.op === 'matches' || condition.op === 'notMatches') && tooLongForRegex(value as string)) return true;
  const expected = condition.value;
  switch (condition.op) {
    case 'gt':
      return (value as number) > (expected as number);
    case 'lt':
      return (value as number) < (expected as number);
    case 'eq':
      return value === expected;
    case 'in':
      return (expected as readonly unknown[]).includes(value);
    case 'notIn':
      return !(expected as readonly unknown[]).includes(value);
    case 'matches':
      return compileRegex(expected as string).test(value as string);
    case 'notMatches':
      return !compileRegex(expected as string).test(value as string);
    /* v8 ignore next 2 -- exists/notExists are decided before this switch */
    default:
      return false;
  }
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * Evaluate one condition against the arguments (D-18-25, D-18-32, D-18-34,
 * D-18-40). Every condition is a deny or hold condition, so it fails closed:
 *
 * - a missing pointer, or `null`, is absent: every operator is false except
 *   `exists` (false) and `notExists` (true);
 * - an operand of the wrong type for the operator (a number for `matches`, a
 *   string for `gt`, an object for `eq`, no length or bytes for a size)
 *   matches, so it denies or holds and never silently passes;
 * - an argument that is (part of) the tool's target is seen in its canonical
 *   form (the target's steps, before any capture), and any condition may add
 *   its own `canonicalise`;
 * - with `of: 'value'` on an array, the condition holds if ANY element
 *   matches, and an empty array matches; `of: 'length'`/`'bytes'` compare a
 *   size.
 *
 * @since v2.0 (Phase 18)
 */
export function evaluateCondition(
  condition: NormalisedCondition,
  args: unknown,
  target?: NormalisedTarget,
): boolean {
  const raw = resolvePointer(args, condition.arg);
  const absent = raw === MISSING || raw === null;
  if (condition.op === 'exists') return !absent;
  if (condition.op === 'notExists') return absent;
  if (absent) return false;
  const steps = targetPointers(target).includes(condition.arg)
    ? [...target!.canonicalise, ...condition.canonicalise]
    : condition.canonicalise;
  const canon = (value: unknown): unknown =>
    typeof value === 'string' && steps.length > 0 ? applySteps(value, steps) : value;
  const value = Array.isArray(raw) ? raw.map(canon) : canon(raw);
  if (condition.of !== 'value') {
    const size = sizeOf(value, condition.of);
    return size === undefined || testScalar(condition, size);
  }
  if (Array.isArray(value)) return value.length === 0 || value.some((element) => testScalar(condition, element));
  return testScalar(condition, value);
}
