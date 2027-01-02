/**
 * Rulebook validation, normalisation and the policy hash
 * (`18-RULEBOOK-DRAFT.md`, signed off 2026-12-07; D-18-23 to D-18-36).
 *
 * {@link normaliseRulebook} refuses at startup, with `MCPack: config.rulebook…`
 * (or `manifest.rulebook…`) naming the path, everything the draft's validation rules 1 to 8 and 10
 * forbid (rule 9, reserved argument names in tool schemas, is plan 18-07's),
 * warns about rule 11, and returns a frozen copy with the defaults filled,
 * bare argument names turned into pointers and `canonicalise` lists in the
 * fixed order. {@link policyHash} hashes that copy.
 *
 * @since v2.0 (Phase 18)
 */
import { createHash } from 'node:crypto';
import { canonicalise, fieldPath, findLoneSurrogate } from '../canonical.js';
import { PERSISTED_LIMITS, RESERVED_RULE_IDS } from '../contracts.js';
import type { GateMode } from '../contracts.js';
import type { Digest } from '../crypto/digest.js';
import { isReservedRuleId } from '../engine/risk-engine.js';
import { isAlwaysStrippedMetaKey, isValidMetaKeySyntax } from '../meta/keys.js';
import { compileMetaChars, META_MAX_BYTES_LIMIT } from '../meta/rule-format.js';
import { describeValue, isPrototypeMemberName } from '../roles.js';
import { fullNameHint } from '../upstream-names.js';
import type { RoleConfig, ToolDefinition } from '../types.js';
import { compileRegex, groupCount, MAX_ROLLING_CAPS_PER_TOOL, orderSteps, pointerTokens, toPointer } from './target.js';
import { CANONICALISE_ORDER, DEFAULT_ADMISSION } from './types.js';
import type {
  AdmissionLimits,
  CanonicaliseStep,
  ConditionOp,
  NormalisedCondition,
  NormalisedPlanCaps,
  NormalisedRulebook,
  NormalisedTarget,
  NormalisedToolRule,
  MetaKeyRule,
  RollingCap,
  SessionCondition,
} from './types.js';

/** Everything validation needs besides the rulebook itself. */
export interface RulebookContext {
  /** The tools the server serves, with their input schemas. */
  readonly tools: readonly ToolDefinition[];
  /** The role snapshot (undefined with `allowAll`: then no role name is known). */
  readonly roles: RoleConfig | undefined;
  readonly mode: GateMode;
  /** Whether deployment keys are configured (`config.keys`). */
  readonly keys: boolean;
  /** Where warnings go; default `console.warn`. */
  readonly warn?: (message: string) => void;
  /**
   * The rulebook's path in refusals: default `config.rulebook`; a manifest's
   * rulebook is `manifest.rulebook` (19-06).
   */
  readonly path?: string;
  /** Proxy mode: the IDs of the servers the tools come from, for a refusal that says which name to write. */
  readonly upstreams?: readonly string[];
  /** Whether the risk engine has `evaluateResponse`; without it an `unscreened` condition draws a warning. */
  readonly responseHook?: boolean;
}

/** Most labels on one tool, and in one rulebook (docs/contracts.md §3.6). */
const MAX_TOOL_DATA_CLASSES = 8;
const MAX_DATA_CLASSES = 32;
const DATA_CLASS = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

/** Most conditions in one `denyIf` or `hold.when` list. */
export const MAX_CONDITIONS = 16;

const OPS: readonly ConditionOp[] = ['gt', 'lt', 'eq', 'in', 'notIn', 'matches', 'notMatches', 'exists', 'notExists'];
const OF = ['value', 'length', 'bytes'] as const;
const SIDE_EFFECTS = ['none', 'retryable', 'once'] as const;
const ON_VARIANT = ['refuse', 'forward'] as const;
/**
 * The most open plans or pending holds one person may be allowed (20-RV-12). A person's admission record lists one
 * entry for each (a plan's keyed digest, about 250 bytes; a hold's instant, 14) and must stay within
 * `PERSISTED_LIMITS.recordBytes`: at 50 of each, with the unused-plan instants a burst can leave, it is about 13.3 KB of
 * the 16 KiB, so the lists the limits don't bound (above-cap, unused) have about 3 KB of room. Plan admission measures the record
 * too, and refuses `record_too_large` past it, never the writer.
 */
export const MAX_ADMISSION_ENTRIES = 50;

const ADMISSION_KEYS = ['openPlans', 'pendingHolds', 'perMinute', 'burst', 'deploymentWide'] as const;

/** A JSON Schema node, as far as validation reads one. */
type SchemaNode = Readonly<Record<string, unknown>>;

// ─── Small readers ──────────────────────────────────────────────────────────────

function fail(path: string, message: string): never {
  throw new Error(`MCPack: ${path} ${message}`);
}

const q = (name: string): string => JSON.stringify(name);
const key = (path: string, name: string): string => `${path}[${q(name)}]`;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Extra explanations for keys the draft removed or never had. */
const KEY_HINTS: Readonly<Record<string, string>> = Object.freeze({
  display:
    'A tool with a target is always shown to the approver in full, so a facts-only display is refused (VW-3).',
  sensitive: '"sensitive" belongs in "target"; a tool without a target cannot be sensitive.',
  effectFreeOnError: 'Use sideEffects: \'none\' | \'retryable\' | \'once\' instead.',
  targetPattern: 'hold.targetPattern was removed; use hold.when conditions instead.',
});

/** An object with only `allowed` keys, read as own properties. */
function readObject(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(value)) fail(path, `must be an object, but it is ${describeValue(value)}.`);
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name)) {
      const hint = Object.hasOwn(KEY_HINTS, name) ? ` ${KEY_HINTS[name]}` : '';
      fail(path, `has the unknown key ${q(name)}; it accepts ${allowed.map(q).join(', ')}.${hint}`);
    }
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const name of allowed) if (Object.hasOwn(value, name)) out[name] = value[name];
  return out;
}

/** A record's own keys, each checked against the Object.prototype names. */
function readRecord(value: unknown, path: string, what: string): Array<[string, unknown]> {
  if (!isPlainObject(value)) fail(path, `must be an object, but it is ${describeValue(value)}.`);
  return Object.keys(value).map((name) => {
    if (isPrototypeMemberName(name)) {
      fail(key(path, name), `is not allowed: ${q(name)} is an Object.prototype member name and cannot be ${what}.`);
    }
    return [name, value[name]];
  });
}

/** A list, read slot by slot as own properties. */
function readList(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, `must be an array, but it is ${describeValue(value)}.`);
  return Array.from({ length: value.length }, (_, i) => (Object.hasOwn(value, i) ? value[i] : undefined));
}

function readString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(path, `must be a non-empty string, but it is ${describeValue(value)}.`);
  }
  return value;
}

function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, `must be true or false, but it is ${describeValue(value)}.`);
  return value;
}

/** A safe integer ≥ `min`, and ≤ `max` when given (negative, non-integer and unsafe numbers are refused, rule 8). */
function readInt(value: unknown, path: string, min = 0, max?: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max === undefined ? `a safe integer of at least ${min}` : `an integer from ${min} to ${max}`;
    fail(path, `must be ${range}, but it is ${describeValue(value)}.`);
  }
  return value;
}

/** The largest delay `setTimeout` honours; above it the timer fires at once (R1-A-8). */
export const MAX_HANDLER_TIMEOUT_MS = 2 ** 31 - 1;

function readEnum<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail(path, `must be one of ${allowed.map(q).join(', ')}, but it is ${describeValue(value)}.`);
  }
  return value as T;
}

/**
 * An ID: non-empty, at most 64 bytes, not an Object.prototype name, and not
 * one of MCPack's own rule IDs (ADR-004 v1, risk engine rule 8; 20-05a):
 * a condition ID fires as a rule ID, and a rolling cap ID is held to the
 * same rule so every rulebook ID follows one.
 */
function readId(value: unknown, path: string): string {
  const id = readString(value, path);
  if (isPrototypeMemberName(id)) fail(path, `is ${q(id)}, an Object.prototype member name; rename it.`);
  const bytes = Buffer.byteLength(id, 'utf8');
  if (bytes > PERSISTED_LIMITS.ruleIdBytes) {
    fail(path, `is ${bytes} bytes long; IDs are at most ${PERSISTED_LIMITS.ruleIdBytes} bytes (UTF-8).`);
  }
  if (isReservedRuleId(id)) {
    const rename = 'rename it, for example under a prefix of your own.';
    if ((RESERVED_RULE_IDS as readonly string[]).includes(id)) fail(path, `is ${q(id)}, which is a rule ID MCPack reserves; ${rename}`);
    const dot = id.indexOf('.');
    if (dot === -1) fail(path, `is ${q(id)}, which is MCPack's reserved prefix ${q(id)}; ${rename}`);
    fail(path, `is ${q(id)}, which is under MCPack's reserved prefix ${q(id.slice(0, dot + 1))}; ${rename}`);
  }
  return id;
}

function compiles(source: unknown, path: string): string {
  const text = readString(source, path);
  try {
    compileRegex(text);
  } catch (error: unknown) {
    fail(path, `is not a valid regular expression: ${(error as Error).message}`);
  }
  return text;
}

function readSteps(value: unknown, path: string): CanonicaliseStep[] {
  const list = readList(value, path);
  const seen = new Set<string>();
  list.forEach((step, i) => {
    readEnum(step, `${path}[${i}]`, CANONICALISE_ORDER);
    if (seen.has(step as string)) fail(`${path}[${i}]`, `repeats the step ${q(step as string)}.`);
    seen.add(step as string);
  });
  return orderSteps(list as CanonicaliseStep[]);
}

/** Freeze a null-prototype record without its undefined values (canonical JSON has none). */
function rec<T>(entries: Record<string, unknown>): T {
  const out: Record<string, unknown> = Object.create(null);
  for (const name of Object.keys(entries).sort()) if (entries[name] !== undefined) out[name] = entries[name];
  return Object.freeze(out) as T;
}

// ─── Schemas ────────────────────────────────────────────────────────────────────

/**
 * The JSON types a schema node allows: its `type`, or for `anyOf`/`oneOf` the
 * union of every branch's types (D-18-40). Undefined when unknown (no type,
 * or a branch without one).
 */
function schemaTypes(node: SchemaNode | undefined, depth = 0): readonly string[] | undefined {
  const type = node?.type;
  if (typeof type === 'string') return [type];
  if (Array.isArray(type)) return type.filter((t): t is string => typeof t === 'string');
  const branches = node?.anyOf ?? node?.oneOf;
  if (!Array.isArray(branches) || branches.length === 0 || depth >= 64) return undefined;
  const union = new Set<string>();
  for (const branch of branches) {
    const types = isPlainObject(branch) ? schemaTypes(branch, depth + 1) : undefined;
    if (types === undefined) return undefined;
    for (const t of types) union.add(t);
  }
  return [...union];
}

function hasType(node: SchemaNode | undefined, ...wanted: string[]): boolean | undefined {
  const types = schemaTypes(node);
  return types === undefined ? undefined : wanted.some((t) => types.includes(t));
}

function childSchema(node: SchemaNode, token: string): SchemaNode | undefined {
  const properties = node.properties;
  if (isPlainObject(properties) && Object.hasOwn(properties, token) && isPlainObject(properties[token])) {
    return properties[token] as SchemaNode;
  }
  if (/^(0|[1-9][0-9]*)$/.test(token) && isPlainObject(node.items)) return node.items as SchemaNode;
  return undefined;
}

/** The schema of an ArgPath, refusing one that doesn't resolve (rule 3); with whether every step is required. */
function resolveSchema(
  def: ToolDefinition,
  raw: unknown,
  path: string,
): { pointer: string; node: SchemaNode; required: boolean } {
  const name = readString(raw, path);
  const pointer = toPointer(name);
  const tokens = pointerTokens(pointer);
  if (tokens === undefined) fail(path, `is ${q(name)}, which is not a valid JSON Pointer.`);
  let node: SchemaNode = def.inputSchema;
  let required = true;
  for (const token of tokens) {
    const next = childSchema(node, token);
    if (next === undefined) {
      fail(path, `is ${q(name)}, which does not resolve in the inputSchema of tool ${q(def.name)}.`);
    }
    if (node.items !== next) {
      const req = node.required;
      if (!Array.isArray(req) || !req.includes(token)) required = false;
    }
    node = next;
  }
  return { pointer, node, required };
}

/** True when a schema has a string with no maxLength anywhere inside it. */
function hasUnboundedString(node: unknown, depth = 0): boolean {
  if (!isPlainObject(node) || depth > 64) return false;
  if (hasType(node, 'string') === true && typeof node.maxLength !== 'number') return true;
  const properties = isPlainObject(node.properties) ? Object.values(node.properties) : [];
  return [...properties, node.items].some((child) => hasUnboundedString(child, depth + 1));
}

// ─── Roles ──────────────────────────────────────────────────────────────────────

interface Ctx {
  readonly roles: RoleConfig | undefined;
  readonly warn: (message: string) => void;
  /** Holdable tools with a string argument without maxLength: one warning names them all. */
  readonly unbounded: string[];
  /** The rulebook's own path: `config.rulebook`, or `manifest.rulebook` (19-06). */
  readonly path: string;
  readonly responseHook: boolean;
  /** Proxy mode: the end of a refusal of a name that no tool has, when a tool has it after its server's ID. */
  readonly nameHint: (name: string) => string;
}

/** A role reference: a defined role (rule 2); a tenant-qualified name is cross-tenant (rule 7, AP-15). */
function readRole(value: unknown, path: string, ctx: Ctx): string {
  const role = readString(value, path);
  if (isPrototypeMemberName(role)) fail(path, `is ${q(role)}, an Object.prototype member name, not a role.`);
  if (ctx.roles === undefined || !Object.hasOwn(ctx.roles, role)) {
    if (role.includes('/')) {
      fail(
        path,
        `names ${q(role)}, a role in another tenant. Cross-tenant approver roles are out of scope for v2.0 (AP-15).`,
      );
    }
    fail(path, `names ${q(role)}, which is not a role in config.roles.`);
  }
  return role;
}

/** The roles a role entry inherits: `{ inherits }`, or the role names in a v1 list. */
function parentsOf(roles: RoleConfig, name: string): readonly string[] {
  const entry: unknown = roles[name];
  const list: unknown = Array.isArray(entry) ? entry : isPlainObject(entry) ? entry.inherits : undefined;
  if (!Array.isArray(list)) return [];
  return list.filter((parent): parent is string => typeof parent === 'string' && Object.hasOwn(roles, parent));
}

/**
 * Every other role that inherits, directly or not, from one of `listed`,
 * sorted (R1-A-9). Cycles are walked once.
 */
function inheritorsOf(listed: readonly string[], roles: RoleConfig | undefined): string[] {
  if (roles === undefined) return [];
  const forbidden = new Set(listed);
  const inherits = (name: string, seen: Set<string>): boolean =>
    parentsOf(roles, name).some((parent) => {
      if (forbidden.has(parent)) return true;
      if (seen.has(parent)) return false;
      seen.add(parent);
      return inherits(parent, seen);
    });
  return Object.keys(roles)
    .filter((name) => !forbidden.has(name) && inherits(name, new Set([name])))
    .sort();
}

function readRoles(value: unknown, path: string, ctx: Ctx): string[] {
  const list = readList(value, path).map((role, i) => readRole(role, `${path}[${i}]`, ctx));
  const dup = list.find((role, i) => list.indexOf(role) !== i);
  if (dup !== undefined) fail(path, `names ${q(dup)} more than once.`);
  return list;
}

// ─── Conditions ─────────────────────────────────────────────────────────────────

const TYPE_NAME: Readonly<Record<string, readonly string[]>> = Object.freeze({
  boolean: ['boolean'],
  string: ['string'],
  number: ['number', 'integer'],
});

function readCondition(
  raw: unknown,
  path: string,
  def: ToolDefinition,
  target: NormalisedTarget | undefined,
  ctx: Ctx,
): NormalisedCondition {
  const c = readObject(raw, path, ['id', 'arg', 'of', 'op', 'value', 'canonicalise']);
  const id = readId(c.id, `${path}.id`);
  const { pointer, node } = resolveSchema(def, c.arg, `${path}.arg`);
  const of = c.of === undefined ? 'value' : readEnum(c.of, `${path}.of`, OF);
  const op = readEnum(c.op, `${path}.op`, OPS);
  const steps = c.canonicalise === undefined ? [] : readSteps(c.canonicalise, `${path}.canonicalise`);

  if (of === 'length' && hasType(node, 'array', 'string') === false) {
    fail(`${path}.of`, `is 'length', but ${pointer} is neither an array nor a string.`);
  }
  if (of === 'bytes' && hasType(node, 'string') === false) {
    fail(`${path}.of`, `is 'bytes', but ${pointer} is not a string.`);
  }

  // The value must fit the operator (rule 6).
  const value = c.value;
  const vpath = `${path}.value`;
  let normalValue: NormalisedCondition['value'];
  if (op === 'exists' || op === 'notExists') {
    if (value !== undefined) fail(vpath, `must be absent for op ${q(op)}.`);
  } else if (op === 'in' || op === 'notIn') {
    const list = readList(value, vpath);
    if (list.length === 0) fail(vpath, `must be a non-empty list for op ${q(op)}.`);
    list.forEach((item, i) => {
      if (typeof item !== 'string' && !(typeof item === 'number' && Number.isFinite(item))) {
        fail(`${vpath}[${i}]`, `must be a string or a finite number, but it is ${describeValue(item)}.`);
      }
    });
    normalValue = Object.freeze(list as (string | number)[]);
  } else if (op === 'gt' || op === 'lt') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail(vpath, `must be a finite number for op ${q(op)}, but it is ${describeValue(value)}.`);
    }
    normalValue = value;
  } else if (op === 'eq') {
    if (typeof value !== 'string' && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) {
      fail(vpath, `must be a string, a finite number or a boolean for op 'eq', but it is ${describeValue(value)}.`);
    }
    normalValue = value;
  } else {
    normalValue = compiles(value, vpath);
  }

  // The value must fit the argument's type (rule 3). A size is a number.
  const values: readonly unknown[] = Array.isArray(normalValue) ? normalValue : normalValue === undefined ? [] : [normalValue];
  const element = hasType(node, 'array') === true && isPlainObject(node.items) ? (node.items as SchemaNode) : node;
  const argTypes = of === 'value' ? schemaTypes(element) : ['number'];
  if (argTypes !== undefined) {
    const fits = (t: string): boolean => (TYPE_NAME[t] ?? []).some((name) => argTypes.includes(name));
    if (op === 'matches' || op === 'notMatches') {
      if (!fits('string')) fail(vpath, `is a regular expression, but ${pointer} is not a string here.`);
    } else if (op === 'gt' || op === 'lt') {
      if (!fits('number')) fail(vpath, `is a number, but ${pointer} is not a number here.`);
    } else {
      for (const v of values) {
        if (!fits(typeof v)) fail(vpath, `is ${describeValue(v)}, which does not fit the type of ${pointer}.`);
      }
    }
  }

  // Rule 11: a condition on a canonicalised target argument sees the canonical value.
  if (
    (op === 'eq' || op === 'in' || op === 'matches') &&
    target !== undefined &&
    target.canonicalise.length > 0 &&
    (Array.isArray(target.arg) ? (target.arg as readonly string[]) : [target.arg as string]).includes(pointer)
  ) {
    ctx.warn(
      `MCPack: ${path} (${q(id)}) compares ${pointer}, which the target canonicalises ` +
        `(${target.canonicalise.join(', ')}); it sees the canonical value, not the value as sent.`,
    );
  }

  return rec<NormalisedCondition>({ id, arg: pointer, of, op, value: normalValue, canonicalise: Object.freeze(steps) });
}

/**
 * Whether a rulebook puts sessions in use (21C contracts §2.1): a tool with data classes, or a session condition.
 *
 * @since v2.0 (Phase 21)
 */
export function rulebookUsesSessions(rulebook: NormalisedRulebook | undefined): boolean {
  return Object.values(rulebook?.tools ?? {}).some(
    (rule) => rule.dataClasses !== undefined || [...rule.denyIf, ...(rule.hold?.when ?? [])].some((condition) => 'session' in condition),
  );
}

/** A condition on the person's session: an object with a `session` key (Phase 21C). */
function readSessionCondition(raw: Record<string, unknown>, path: string, ctx: Ctx): SessionCondition {
  const session = raw.session;
  if (session !== 'reached' && session !== 'unscreened') fail(`${path}.session`, 'must be "reached" or "unscreened"');
  const wanted = session === 'reached' ? ['id', 'session', 'dataClass'] : ['id', 'session'];
  const names = Object.keys(raw);
  if (names.length !== wanted.length || !wanted.every((name) => names.includes(name))) {
    fail(path, `must have exactly the keys ${session === 'reached' ? 'id, session and dataClass' : 'id and session'}`);
  }
  const id = readId(raw.id, `${path}.id`);
  // That a tool lists the label is checked once every tool is read.
  if (session === 'reached') return rec<SessionCondition>({ id, session, dataClass: readString(raw.dataClass, `${path}.dataClass`) });
  if (!ctx.responseHook) {
    ctx.warn(`MCPack: warning: ${path} can't fire for new answers: the risk engine has no evaluateResponse.`);
  }
  return rec<SessionCondition>({ id, session });
}

function readConditions(
  raw: unknown,
  path: string,
  def: ToolDefinition,
  target: NormalisedTarget | undefined,
  ctx: Ctx,
): (NormalisedCondition | SessionCondition)[] {
  const list = readList(raw, path);
  if (list.length > MAX_CONDITIONS) fail(path, `has ${list.length} conditions; at most ${MAX_CONDITIONS} are allowed.`);
  return list.map((c, i) =>
    isPlainObject(c) && Object.hasOwn(c, 'session')
      ? readSessionCondition(c, `${path}[${i}]`, ctx)
      : readCondition(c, `${path}[${i}]`, def, target, ctx),
  );
}

/** A tool's labels: sorted, so their order never changes the policy hash. */
function readDataClasses(value: unknown, path: string): readonly string[] {
  // The length is checked before the list is read.
  const list = Array.isArray(value) && value.length <= MAX_TOOL_DATA_CLASSES ? readList(value, path) : [];
  if (
    list.length === 0 ||
    !list.every((label) => typeof label === 'string' && DATA_CLASS.test(label)) ||
    new Set(list).size !== list.length
  ) {
    fail(
      path,
      `must be 1 to ${MAX_TOOL_DATA_CLASSES} different labels, each 1 to 64 characters of a-z, 0-9, "_", "." and "-", ` +
        'starting with a letter or a digit',
    );
  }
  return Object.freeze((list as string[]).sort());
}

/** The rulebook's labels as a whole: not too many, and every `reached` condition names one of them. */
function checkDataClasses(tools: Readonly<Record<string, NormalisedToolRule>>, path: string): void {
  const classes = new Set(Object.values(tools).flatMap((rule) => rule.dataClasses ?? []));
  if (classes.size > MAX_DATA_CLASSES) {
    throw new Error(`MCPack: the rulebook names ${classes.size} data classes; at most ${MAX_DATA_CLASSES} are allowed`);
  }
  for (const [name, rule] of Object.entries(tools)) {
    const at = key(`${path}.tools`, name);
    checkReached(rule.hold?.when ?? [], `${at}.hold.when`, classes);
    checkReached(rule.denyIf, `${at}.denyIf`, classes);
  }
}

function checkReached(conditions: readonly (NormalisedCondition | SessionCondition)[], path: string, classes: ReadonlySet<string>): void {
  conditions.forEach((c, i) => {
    if ('session' in c && c.session === 'reached' && !classes.has(c.dataClass)) {
      fail(`${path}[${i}].dataClass`, `is ${q(c.dataClass)}, which no tool's dataClasses lists`);
    }
  });
}

// ─── Tool rules ─────────────────────────────────────────────────────────────────

const TOOL_KEYS = [
  'needsPlan',
  'effect',
  'measure',
  'target',
  'hold',
  'forbiddenFor',
  'denyIf',
  'sideEffects',
  'deadLetter',
  'handlerTimeoutMs',
  'meta',
  'dataClasses',
];

/** Most `meta` rules on one tool (contracts draft §3.3). */
export const MAX_META_RULES = 16;
const META_TYPES = ['string', 'integer', 'number', 'boolean'] as const;
/** Keys that have a rule of their own and never take an allow-list entry (draft §3.2 rules 5 to 8). */
const META_OWN_KEYS = ['progresstoken', 'traceparent', 'tracestate', 'baggage'];

/** The `meta` allow-list (draft §3.3): each rule checked at startup, naming the tool and the key. */
function readMeta(raw: unknown, path: string): readonly MetaKeyRule[] | undefined {
  const list = readList(raw, path);
  if (list.length > MAX_META_RULES) fail(path, `has ${list.length} rules; at most ${MAX_META_RULES} are allowed.`);
  const seen = new Set<string>();
  const rules = list.map((item, i) => {
    const rpath = `${path}[${i}]`;
    const m = readObject(item, rpath, ['key', 'type', 'chars', 'maxBytes', 'minimum', 'maximum']);
    const name = readString(m.key, `${rpath}.key`);
    const at = `${rpath} (key ${q(name)})`;
    if (!isValidMetaKeySyntax(name)) {
      fail(`${rpath}.key`, `is ${q(name)}; a key is 1 to 64 bytes of ASCII letters, digits and . _ / -.`);
    }
    if (isAlwaysStrippedMetaKey(name)) {
      fail(`${rpath}.key`, `is ${q(name)}, which MCPack always strips (the mcpack family and the MCP-reserved prefixes); it can't be allowed.`);
    }
    if (META_OWN_KEYS.includes(name.toLowerCase())) {
      fail(`${rpath}.key`, `is ${q(name)}, which has a rule of its own (in any case) and can't be listed; only an extension key can.`);
    }
    if (seen.has(name)) fail(`${rpath}.key`, `repeats the key ${q(name)}; a tool lists each key once.`);
    seen.add(name);
    const type = readEnum(m.type, `${rpath}.type`, META_TYPES);
    if (m.chars !== undefined) {
      if (type !== 'string') fail(`${rpath}.chars`, `is only for type "string", but ${q(name)} is ${q(type)}.`);
      if (typeof m.chars !== 'string') fail(`${rpath}.chars`, `must be a string, but it is ${describeValue(m.chars)}.`);
      const compiled = compileMetaChars(m.chars);
      if (typeof compiled === 'string') fail(`${rpath}.chars`, `(key ${q(name)}) ${compiled}`);
    }
    if (m.maxBytes !== undefined) {
      if (type !== 'string') fail(`${rpath}.maxBytes`, `is only for type "string", but ${q(name)} is ${q(type)}.`);
      readInt(m.maxBytes, `${rpath}.maxBytes`, 1, META_MAX_BYTES_LIMIT);
    }
    for (const bound of ['minimum', 'maximum'] as const) {
      if (m[bound] === undefined) continue;
      if (type !== 'integer' && type !== 'number') fail(`${rpath}.${bound}`, `is only for type "integer" or "number", but ${q(name)} is ${q(type)}.`);
      if (typeof m[bound] !== 'number' || !Number.isFinite(m[bound])) {
        fail(`${rpath}.${bound}`, `must be a finite number, but it is ${describeValue(m[bound])}.`);
      }
    }
    if (m.minimum !== undefined && m.maximum !== undefined && (m.minimum as number) > (m.maximum as number)) {
      fail(at, `has a minimum above its maximum (${m.minimum as number} > ${m.maximum as number}).`);
    }
    return rec<MetaKeyRule>({ key: name, type, chars: m.chars, maxBytes: m.maxBytes, minimum: m.minimum, maximum: m.maximum });
  });
  // An empty list is no list: the rule hashes as one without `meta`.
  return rules.length === 0 ? undefined : Object.freeze(rules);
}

function readTarget(raw: unknown, path: string, def: ToolDefinition): NormalisedTarget {
  const t = readObject(raw, path, ['arg', 'each', 'canonicalise', 'capture', 'pattern', 'sensitive', 'onVariant']);
  const canonicalise = Object.freeze(readSteps(t.canonicalise, `${path}.canonicalise`));
  const sensitive = t.sensitive === undefined ? false : readBoolean(t.sensitive, `${path}.sensitive`);
  const onVariant = t.onVariant === undefined ? 'refuse' : readEnum(t.onVariant, `${path}.onVariant`, ON_VARIANT);
  const each = t.each === undefined ? false : readBoolean(t.each, `${path}.each`);
  const scalar = (node: SchemaNode, at: string, pointer: string): void => {
    if (hasType(node, 'string', 'number', 'integer') === false) {
      fail(at, `is ${pointer}, which is not a string or a number, so it cannot be a target.`);
    }
  };

  if (Array.isArray(t.arg)) {
    // Composite target (D-18-35).
    const args = readList(t.arg, `${path}.arg`);
    if (args.length === 0) fail(`${path}.arg`, 'must name at least one argument.');
    if (each) fail(`${path}.each`, 'is not allowed on a composite target (a list arg).');
    if (t.capture !== undefined) fail(`${path}.capture`, 'is not allowed on a composite target (a list arg).');
    if (!Array.isArray(t.pattern)) {
      fail(`${path}.pattern`, `must be a list of ${args.length} patterns, one per part, for a composite target.`);
    }
    const patterns = readList(t.pattern, `${path}.pattern`);
    if (patterns.length !== args.length) {
      fail(`${path}.pattern`, `has ${patterns.length} patterns, but arg names ${args.length} parts; give one per part.`);
    }
    const pointers = args.map((a, i) => {
      const at = `${path}.arg[${i}]`;
      const { pointer, node } = resolveSchema(def, a, at);
      scalar(node, at, pointer);
      return pointer;
    });
    const dup = pointers.find((p, i) => pointers.indexOf(p) !== i);
    if (dup !== undefined) fail(`${path}.arg`, `names ${dup} more than once.`);
    return rec<NormalisedTarget>({
      arg: Object.freeze(pointers),
      each,
      canonicalise,
      pattern: Object.freeze(patterns.map((p, i) => compiles(p, `${path}.pattern[${i}]`))),
      sensitive,
      onVariant,
    });
  }

  const { pointer, node } = resolveSchema(def, t.arg, `${path}.arg`);
  if (each) {
    if (hasType(node, 'array') !== true) fail(`${path}.each`, `is true, but ${pointer} is not an array in the schema.`);
    if (isPlainObject(node.items)) scalar(node.items as SchemaNode, `${path}.arg`, `${pointer}'s item`);
  } else {
    scalar(node, `${path}.arg`, pointer);
  }
  if (Array.isArray(t.pattern)) fail(`${path}.pattern`, 'must be a single pattern when arg names one argument.');
  const pattern = compiles(t.pattern, `${path}.pattern`);
  let capture: string | undefined;
  if (t.capture !== undefined) {
    capture = compiles(t.capture, `${path}.capture`);
    const groups = groupCount(capture);
    if (groups !== 1) fail(`${path}.capture`, `must have exactly one group, but it has ${groups}.`);
  }
  return rec<NormalisedTarget>({ arg: pointer, each, canonicalise, capture, pattern, sensitive, onVariant });
}

function readToolRule(name: string, raw: unknown, path: string, def: ToolDefinition, ctx: Ctx): NormalisedToolRule {
  const r = readObject(raw, path, TOOL_KEYS);
  const needsPlan = readBoolean(r.needsPlan, `${path}.needsPlan`);
  const effect = r.effect === undefined ? undefined : readString(r.effect, `${path}.effect`);

  let measure: NormalisedToolRule['measure'];
  if (r.measure !== undefined) {
    const mpath = `${path}.measure`;
    const m = readObject(r.measure, mpath, ['arg', 'of', 'unit']);
    const { pointer, node, required } = resolveSchema(def, m.arg, `${mpath}.arg`);
    const of = m.of === undefined ? 'value' : readEnum(m.of, `${mpath}.of`, OF);
    const wanted = of === 'value' ? ['number', 'integer'] : of === 'length' ? ['array', 'string'] : ['string'];
    if (hasType(node, ...wanted) === false) {
      fail(`${mpath}.of`, `is ${q(of)}, but ${pointer} is not ${wanted.join(' or ')} in the schema.`);
    }
    const unit = readString(m.unit, `${mpath}.unit`);
    if (!required) {
      ctx.warn(
        `MCPack: ${mpath}.arg ${pointer} is not required in the inputSchema of tool ${q(name)}; ` +
          'a call without it is refused.',
      );
    }
    // D-18-39: a measure is a non-negative safe integer; say so when the schema lets a negative one through.
    const atLeastZero = (bound: unknown): boolean => typeof bound === 'number' && bound >= 0;
    if (of === 'value' && !atLeastZero(node.minimum) && !atLeastZero(node.exclusiveMinimum)) {
      ctx.warn(
        `MCPack: ${mpath}.arg ${pointer} has no minimum of 0 or more in the inputSchema of tool ${q(name)}; ` +
          'a call with a negative measure is refused.',
      );
    }
    measure = rec({ arg: pointer, of, unit });
  }

  const target = r.target === undefined ? undefined : readTarget(r.target, `${path}.target`, def);

  let hold: NormalisedToolRule['hold'];
  if (r.hold !== undefined) {
    const hpath = `${path}.hold`;
    const h = readObject(r.hold, hpath, ['approvalThreshold', 'windowSeconds', 'when', 'approverRole', 'alsoApprovedBy']);
    if (effect === undefined) fail(path, 'has a hold but no effect; the approver needs the effect label.');
    if (h.approvalThreshold === undefined && h.when === undefined) {
      fail(hpath, 'needs an approvalThreshold, a when list, or both.');
    }
    hold = rec({
      approvalThreshold:
        h.approvalThreshold === undefined ? undefined : readInt(h.approvalThreshold, `${hpath}.approvalThreshold`),
      windowSeconds: h.windowSeconds === undefined ? 86_400 : readInt(h.windowSeconds, `${hpath}.windowSeconds`, 1),
      when: Object.freeze(h.when === undefined ? [] : readConditions(h.when, `${hpath}.when`, def, target, ctx)),
      approverRole: readRole(h.approverRole, `${hpath}.approverRole`, ctx),
      alsoApprovedBy: Object.freeze(
        h.alsoApprovedBy === undefined ? [] : readRoles(h.alsoApprovedBy, `${hpath}.alsoApprovedBy`, ctx),
      ),
    });
    if (hasUnboundedString(def.inputSchema)) ctx.unbounded.push(name);
  }

  // A role that inherits a forbidden role is forbidden too (R1-A-9): the listed roles, then their inheritors.
  const listed = r.forbiddenFor === undefined ? [] : readRoles(r.forbiddenFor, `${path}.forbiddenFor`, ctx);
  const forbiddenFor = Object.freeze([...listed, ...inheritorsOf(listed, ctx.roles)]);
  const denyIf = Object.freeze(r.denyIf === undefined ? [] : readConditions(r.denyIf, `${path}.denyIf`, def, target, ctx));
  const ids = [...(hold?.when ?? []), ...denyIf].map((c) => c.id);
  const dupId = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dupId !== undefined) fail(path, `uses the condition ID ${q(dupId)} more than once; IDs are unique per tool.`);

  const sideEffects = r.sideEffects === undefined ? 'once' : readEnum(r.sideEffects, `${path}.sideEffects`, SIDE_EFFECTS);

  let deadLetter: NormalisedToolRule['deadLetter'];
  if (r.deadLetter !== undefined) {
    const dpath = `${path}.deadLetter`;
    if (sideEffects === 'none') {
      fail(dpath, "is not allowed on a tool with sideEffects: 'none'; its failures never become dead letters.");
    }
    const d = readObject(r.deadLetter, dpath, ['role', 'overrideRole', 'retentionDays']);
    const role = readRole(d.role, `${dpath}.role`, ctx);
    const overrideRole = d.overrideRole === undefined ? undefined : readRole(d.overrideRole, `${dpath}.overrideRole`, ctx);
    // Overrides happen under a dedicated override role (ADR-003 board decision 15): never the dead-letter role itself.
    if (overrideRole === role) {
      fail(`${dpath}.overrideRole`, `is ${q(role)}, the same role as deadLetter.role; overrides need a dedicated role (ADR-003 decision 15).`);
    }
    deadLetter = rec({
      role,
      overrideRole,
      retentionDays: d.retentionDays === undefined ? undefined : readInt(d.retentionDays, `${dpath}.retentionDays`, 1),
    });
  }

  const handlerTimeoutMs =
    r.handlerTimeoutMs === undefined
      ? 30_000
      : readInt(r.handlerTimeoutMs, `${path}.handlerTimeoutMs`, 1, MAX_HANDLER_TIMEOUT_MS);

  const meta = r.meta === undefined ? undefined : readMeta(r.meta, `${path}.meta`);
  const dataClasses = r.dataClasses === undefined ? undefined : readDataClasses(r.dataClasses, `${path}.dataClasses`);

  return rec<NormalisedToolRule>({
    needsPlan,
    effect,
    measure,
    target,
    hold,
    forbiddenFor,
    denyIf,
    sideEffects,
    deadLetter,
    handlerTimeoutMs,
    meta,
    dataClasses,
  });
}

// ─── Caps and admission ─────────────────────────────────────────────────────────

function readPlanCaps(
  role: string,
  raw: unknown,
  path: string,
  tools: Readonly<Record<string, NormalisedToolRule>>,
  ctx: Ctx,
): NormalisedPlanCaps {
  const c = readObject(raw, path, ['tools', 'maxExpiresInSeconds', 'aboveCapPerDay', 'planApproverRole']);
  const capTools: Record<string, { calls: number; measure?: number }> = Object.create(null);
  for (const [tool, value] of readRecord(c.tools, `${path}.tools`, 'a tool name')) {
    const tpath = key(`${path}.tools`, tool);
    if (!Object.hasOwn(tools, tool)) fail(tpath, `names ${q(tool)}, which has no entry in ${ctx.path}.tools${ctx.nameHint(tool)}.`);
    const rule = tools[tool]!;
    if (!rule.needsPlan) fail(tpath, `names ${q(tool)}, which has needsPlan: false, so no plan ever names it.`);
    if (role !== '*' && rule.forbiddenFor.includes(role)) {
      fail(tpath, `names ${q(tool)}, which is forbidden to role ${q(role)}.`);
    }
    const t = readObject(value, tpath, ['calls', 'measure']);
    if (t.measure !== undefined && rule.measure === undefined) {
      fail(`${tpath}.measure`, `is set, but tool ${q(tool)} has no measure.`);
    }
    // R1-B-9: a missing measure cap means "always held", never an unlimited measure; say so at load (R1-C-9).
    if (t.measure === undefined && rule.measure !== undefined) {
      ctx.warn(
        `MCPack: ${tpath} has no measure, but tool ${q(tool)} has one; ` +
          'every plan naming it under this table is always held for approval (plan.no_measure_cap).',
      );
    }
    capTools[tool] = rec({
      calls: readInt(t.calls, `${tpath}.calls`),
      measure: t.measure === undefined ? undefined : readInt(t.measure, `${tpath}.measure`),
    });
  }
  return rec<NormalisedPlanCaps>({
    tools: Object.freeze(capTools),
    maxExpiresInSeconds: readInt(c.maxExpiresInSeconds, `${path}.maxExpiresInSeconds`, 1),
    // A role table that omits it stays unset, so limitsFor falls back to '*' (R1-B-8, R1-C-2); '*' itself
    // defaults to 3, so writing that default explicitly leaves the policy hash unchanged.
    aboveCapPerDay:
      c.aboveCapPerDay !== undefined ? readInt(c.aboveCapPerDay, `${path}.aboveCapPerDay`) : role === '*' ? 3 : undefined,
    planApproverRole:
      c.planApproverRole === undefined ? undefined : readRole(c.planApproverRole, `${path}.planApproverRole`, ctx),
  });
}

function readRollingCaps(
  raw: unknown,
  path: string,
  tools: Readonly<Record<string, NormalisedToolRule>>,
  ctx: Ctx,
): RollingCap[] {
  const seen = new Set<string>();
  // Each cap naming a tool adds a window to its operation record, which must fit (R1-C-10).
  const perTool = new Map<string, number>();
  return readList(raw, path).map((item, i) => {
    const cpath = `${path}[${i}]`;
    const c = readObject(item, cpath, ['id', 'tools', 'windowSeconds', 'calls', 'measure', 'roles']);
    const id = readId(c.id, `${cpath}.id`);
    if (seen.has(id)) fail(`${cpath}.id`, `repeats the rolling cap ID ${q(id)}.`);
    seen.add(id);
    const capTools = readList(c.tools, `${cpath}.tools`);
    if (capTools.length === 0) fail(`${cpath}.tools`, 'must name at least one tool.');
    capTools.forEach((tool, j) => {
      const tpath = `${cpath}.tools[${j}]`;
      readString(tool, tpath);
      if (!Object.hasOwn(tools, tool as string)) {
        fail(tpath, `names ${q(tool as string)}, which has no entry in ${ctx.path}.tools${ctx.nameHint(tool as string)}.`);
      }
      if (capTools.indexOf(tool) !== j) fail(tpath, `repeats ${q(tool as string)}.`);
      const count = (perTool.get(tool as string) ?? 0) + 1;
      if (count > MAX_ROLLING_CAPS_PER_TOOL) {
        fail(tpath, `names ${q(tool as string)} in a rolling cap again; at most ${MAX_ROLLING_CAPS_PER_TOOL} rolling caps may name one tool.`);
      }
      perTool.set(tool as string, count);
    });
    const measure = c.measure === undefined ? undefined : readInt(c.measure, `${cpath}.measure`);
    if (measure !== undefined) {
      const units = new Set<string>();
      for (const tool of capTools as string[]) {
        const unit = tools[tool]!.measure?.unit;
        if (unit === undefined) fail(`${cpath}.measure`, `is set, but tool ${q(tool)} has no measure.`);
        units.add(unit);
      }
      if (units.size > 1) fail(`${cpath}.tools`, `mixes measure units (${[...units].map(q).join(', ')}).`);
    }
    return rec<RollingCap>({
      id,
      tools: Object.freeze(capTools as string[]),
      windowSeconds: readInt(c.windowSeconds, `${cpath}.windowSeconds`, 1),
      calls: c.calls === undefined ? undefined : readInt(c.calls, `${cpath}.calls`),
      measure,
      roles: c.roles === undefined ? undefined : Object.freeze(readRoles(c.roles, `${cpath}.roles`, ctx)),
    });
  });
}

/** The settings that bound the entries of a person's admission record. */
const ENTRY_LIMITED: ReadonlySet<string> = new Set(['openPlans', 'pendingHolds']);

/** An admission setting: a safe integer, and for the entry-limited ones at most {@link MAX_ADMISSION_ENTRIES}. */
function readEntries(value: unknown, path: string, name: string): number {
  const n = readInt(value, path);
  if (ENTRY_LIMITED.has(name) && n > MAX_ADMISSION_ENTRIES) {
    fail(path, `must be an integer from 0 to ${MAX_ADMISSION_ENTRIES}, but it is ${describeValue(n)}. A person's admission record lists each open plan and pending hold and must fit the ${PERSISTED_LIMITS.recordBytes}-byte record limit.`);
  }
  return n;
}

function readAdmission(raw: unknown, path: string, ctx: Ctx): NormalisedRulebook['admission'] {
  if (raw === undefined) return rec({ ...DEFAULT_ADMISSION, perRole: Object.freeze(Object.create(null)) });
  const a = readObject(raw, path, [...ADMISSION_KEYS, 'perRole']);
  const limits: Record<string, number> = Object.create(null);
  for (const name of ADMISSION_KEYS) limits[name] = readEntries(a[name], `${path}.${name}`, name);
  const perRole: Record<string, Partial<AdmissionLimits>> = Object.create(null);
  if (a.perRole !== undefined) {
    for (const [role, value] of readRecord(a.perRole, `${path}.perRole`, 'a role name')) {
      const rpath = key(`${path}.perRole`, role);
      readRole(role, rpath, ctx);
      const p = readObject(value, rpath, ADMISSION_KEYS);
      const out: Record<string, number> = {};
      for (const name of ADMISSION_KEYS) {
        if (p[name] !== undefined) out[name] = readEntries(p[name], `${rpath}.${name}`, name);
      }
      perRole[role] = rec(out);
    }
  }
  return rec({ ...limits, perRole: Object.freeze(perRole) });
}

/** How many tools the one warning names. */
const UNBOUNDED_NAMED = 5;

function unboundedWarning(names: readonly string[]): string {
  const more = names.length - UNBOUNDED_NAMED;
  const which =
    names.length === 1
      ? `tool ${q(names[0])} can be held and has`
      : `${names.length} tools can be held and have`;
  const list =
    names.length === 1
      ? ''
      : `: ${names.slice(0, UNBOUNDED_NAMED).map((name) => q(name)).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  return (
    `MCPack: ${which} a string argument without maxLength${list}; a held call's ` +
    `canonical request must fit ${PERSISTED_LIMITS.heldRequestBytes} bytes, and a larger one is denied.`
  );
}

// ─── Public API ─────────────────────────────────────────────────────────────────

/**
 * Validate a rulebook against the server's tools and roles and return its
 * normalised, frozen form. Every refusal throws `MCPack: config.rulebook…`
 * naming the path; warnings (rule 11) go to `context.warn`.
 *
 * @since v2.0 (Phase 18)
 */
export function normaliseRulebook(raw: unknown, context: RulebookContext): NormalisedRulebook {
  const path = context.path ?? 'config.rulebook';
  const defs = new Map(context.tools.map((def) => [def.name, def]));
  const ctx: Ctx = {
    roles: context.roles,
    warn: context.warn ?? ((message) => console.warn(message)),
    unbounded: [],
    path,
    responseHook: context.responseHook === true,
    nameHint: (name) => fullNameHint(name, context.upstreams ?? [], defs),
  };
  const top = readObject(raw, path, ['version', 'tools', 'planCaps', 'planApproverRole', 'rollingCaps', 'admission']);
  // Canonical JSON refuses a lone surrogate, so the policy hash would: name the field, never the string (D-20-16).
  const lone = findLoneSurrogate(top);
  if (lone !== undefined) {
    fail(
      fieldPath(path, lone.path),
      `has ${lone.inName ? 'a key' : 'a string'} with a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.`,
    );
  }
  if (top.version !== 1) fail(`${path}.version`, `must be 1, but it is ${describeValue(top.version)}.`);

  const tools: Record<string, NormalisedToolRule> = Object.create(null);
  for (const [name, value] of readRecord(top.tools, `${path}.tools`, 'a tool name')) {
    const tpath = key(`${path}.tools`, name);
    const def = defs.get(name);
    if (def === undefined) fail(tpath, `is a rule for ${q(name)}, which is not a tool this server serves${ctx.nameHint(name)}.`);
    tools[name] = readToolRule(name, value, tpath, def, ctx);
  }
  Object.freeze(tools);
  checkDataClasses(tools, path);
  if (ctx.unbounded.length > 0) ctx.warn(unboundedWarning(ctx.unbounded));

  if (context.mode === 'enforce') {
    const missing = context.tools.map((def) => def.name).filter((name) => !Object.hasOwn(tools, name));
    if (missing.length > 0) {
      fail(
        `${path}.tools`,
        `has no entry for ${missing.map(q).join(', ')}. Every tool needs one, in watch and enforce mode; ` +
          'use { needsPlan: false } for a harmless tool.',
      );
    }
    if (!context.keys) {
      fail(path, 'is set, but config.keys is missing; plans and holds need the deployment keys, in watch and enforce mode.');
    }
  }

  if (top.planApproverRole === undefined) {
    fail(`${path}.planApproverRole`, 'is missing; a plan hold for a tool without its own hold would have no approver.');
  }
  const planApproverRole = readRole(top.planApproverRole, `${path}.planApproverRole`, ctx);

  const planCaps: Record<string, NormalisedPlanCaps> = Object.create(null);
  for (const [role, value] of readRecord(top.planCaps, `${path}.planCaps`, 'a role name')) {
    const cpath = key(`${path}.planCaps`, role);
    if (role !== '*') readRole(role, cpath, ctx);
    planCaps[role] = readPlanCaps(role, value, cpath, tools, ctx);
  }

  return rec<NormalisedRulebook>({
    version: 1,
    tools,
    planCaps: Object.freeze(planCaps),
    planApproverRole,
    rollingCaps: Object.freeze(
      top.rollingCaps === undefined ? [] : readRollingCaps(top.rollingCaps, `${path}.rollingCaps`, tools, ctx),
    ),
    admission: readAdmission(top.admission, `${path}.admission`, ctx),
  });
}

/**
 * The policy hash (19-FORMAT-DRAFT §7; ADR-004 decision 9): `sha384:` and the
 * lowercase hex of SHA-384 over the canonical JSON of the normalised
 * rulebook. Stable under key order; any value change changes it. A deployment
 * with a risk engine and no rulebook hashes `null`.
 *
 * @since v2.0 (Phase 18); lowercase hex and `null` since Phase 19 (D-19-05), base64url before
 */
export function policyHash(rulebook: NormalisedRulebook | null): Digest {
  return `sha384:${createHash('sha384').update(canonicalise(rulebook), 'utf8').digest('hex')}`;
}

/**
 * Whether a hold or plan was made under another rulebook than the one `inForce`. The one comparison: a run on approval and
 * a plan's use refuse such an item, and a start counts those that wait (`src/holds/legacy.ts`).
 *
 * @since v2.0 (Phase 21)
 */
export const underAnotherRulebook = (item: { readonly policyHash: Digest }, inForce: Digest): boolean => item.policyHash !== inForce;

/**
 * The plan-cap entry for a tool and role (D-18-33): the role's table if it
 * lists the tool, else `'*'`'s, else undefined (always plan-held).
 *
 * @since v2.0 (Phase 18)
 */
export function planCapFor(
  rulebook: NormalisedRulebook,
  role: string | undefined,
  tool: string,
): { readonly calls: number; readonly measure?: number } | undefined {
  const tables = [role !== undefined && role !== '*' ? rulebook.planCaps[role] : undefined, rulebook.planCaps['*']];
  for (const table of tables) {
    if (table !== undefined && Object.hasOwn(table.tools, tool)) return table.tools[tool];
  }
  return undefined;
}

/**
 * Who approves a plan hold for a role (D-18-33): the role table's
 * `planApproverRole`, else the top-level one.
 *
 * @since v2.0 (Phase 18)
 */
export function planApproverFor(rulebook: NormalisedRulebook, role: string | undefined): string {
  const table = role !== undefined && Object.hasOwn(rulebook.planCaps, role) ? rulebook.planCaps[role] : undefined;
  return table?.planApproverRole ?? rulebook.planApproverRole;
}
