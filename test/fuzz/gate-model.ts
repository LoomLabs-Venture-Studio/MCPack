/**
 * What the gate must decide about one tool call or one plan (22-5), written from the documents and not from `src/`:
 * ADR-003 (§1 the order of the checks, §3 plans, §3a targets, §4 quotas, §5.1 and §5.5 holds, §5a and §6),
 * `docs/contracts.md` (§4, §5), `docs/evidence-rules.md`, the notes on each field of `src/rulebook/types.ts` (types only
 * are imported) and the CHANGELOG's lines on `declare_intent`. The model reads the same rulebook as the gate.
 *
 * A case may leave more than one answer right. Then the model gives them all, and goes on from the one the gate gave:
 * - a use that left its window a moment ago may still count: only stricter than the documents ask. It never counts short;
 * - calls sent together may be judged in any order, and one that failed without effect may give back its use late.
 */
import type { Condition, Rulebook, TargetRule } from '../../src/rulebook/types.js';

export type Args = Readonly<Record<string, unknown>>;
export type Schema = false | {
  readonly type?: string; readonly properties?: Readonly<Record<string, Schema>>; readonly required?: readonly string[]; readonly items?: Schema; readonly anyOf?: readonly Schema[];
  readonly enum?: readonly unknown[]; readonly const?: unknown; readonly pattern?: string; readonly maxLength?: number;
  readonly minimum?: number; readonly maximum?: number; readonly exclusiveMinimum?: number; readonly exclusiveMaximum?: number;
};
/** A caller: `owner` is the person with one client, `person` the person with any. */
export interface Who {
  readonly owner: string;
  readonly person: string;
  readonly role: string;
}
/** What is fixed for a case. */
export interface Setup {
  readonly book: Rulebook;
  readonly schemas: Readonly<Record<string, Schema>>;
  readonly roles: Readonly<Record<string, readonly string[]>>;
  /** Whether the tool fails, which its arguments say. */
  readonly fails: (args: Args) => boolean;
}
/** One use of a tool. `maybe`: given back already, or about to be. */
interface Use {
  readonly by: Who;
  readonly plan?: string;
  readonly tool: string;
  readonly targets: readonly string[];
  readonly measure: number;
  readonly at: number;
  readonly maybe: boolean;
}
interface Plan {
  readonly by: Who;
  readonly handle: string;
  readonly holdId?: string;
  readonly status: 'approved' | 'pending' | 'denied';
  readonly tools: readonly string[];
  /** Per tool. `asked`: the agent named it, so it may be told that it is over; else it is a secret cap. */
  readonly limits: Readonly<Record<string, Readonly<Record<'calls' | 'measure', { readonly most: number | undefined; readonly asked: boolean }>>>>;
  readonly targets: Readonly<Record<string, readonly string[]>>;
  readonly at: number;
  readonly expiresAt: number;
}
export interface Hold {
  readonly by: Who;
  readonly id: string;
  /** The decision that held it, which its `held` record names. */
  readonly decision: string;
  readonly tool: string;
  /** As the agent sent them, `plan_handle` included. */
  readonly sent: Args;
  /** As the tool would get them, which is what its content hash is of (§5.3). */
  readonly args: Args;
  /** Two calls with the same one are the same call. */
  readonly key: string;
  readonly fired: readonly string[];
  readonly at: number;
  readonly expiresAt: number;
  readonly status: 'pending' | 'denied' | 'refused' | 'uncertain' | 'completed';
  /** When its plan ends; 0 without one. */
  readonly planEnds: number;
  /** When it was decided. What the tool answered is kept for a day from then. */
  readonly endedAt?: number;
  readonly result?: string;
  /** Its run was refused for a cap that no answer may tell of. */
  readonly secret?: boolean;
}
export interface State {
  readonly now: number;
  readonly uses: readonly Use[];
  readonly plans: readonly Plan[];
  readonly holds: readonly Hold[];
}
/** What an answer told the agent, for the state after it. */
export interface Told {
  readonly plan_handle?: string;
  readonly hold_id?: string;
  readonly expires_at?: string;
  readonly decision?: string;
}
export interface Outcome {
  /** `held`: the hold's ID, or for a new hold the ones it must not be; `decision`, when only one is right. The whole text; or what the call came to, which `gate.ts` compares with the tool's own list, or with the reply's members. */
  readonly says: RegExp | { readonly ran: Args } | { readonly held: string | readonly string[]; readonly until: number; readonly decision?: string } | { readonly plan: 'approved' | 'held'; readonly echo: Args; readonly until: number };
  /** The one record it leaves. `rules`: it names at least one of these and no other; `all`: each of them. */
  readonly record: { readonly phase: string; readonly rules?: readonly string[]; readonly all?: boolean; readonly measure?: number | undefined } | undefined;
  readonly after: (told: Told) => State;
}

// ─── The fixed texts ───────────────────────────────────────────────────────────

const ID = '\\(decision (dec_[A-Za-z0-9_-]{22})\\)';
const text = (words: string, end = ` ${ID}`): RegExp => new RegExp(`^${words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${end}$`);
const GENERIC = text('Refused.');
const PLAN_DENIED = text('Plan denied.');
const PLAN_REQUIRED = text(
  'PLAN_REQUIRED: This tool needs an approved plan before it can run. Call declare_intent with your goal, the tools you will use, and your limits. Then call this tool again and pass the returned plan_handle in the plan_handle argument.',
);
const HINTS = {
  invalid: text('Refused: plan_handle is not valid for this caller. Call declare_intent to get a new plan.'),
  pending: text('Refused: this plan is still waiting for approval.'),
  expired: text('Refused: this plan has expired. Call declare_intent to get a new plan.'),
  notInPlan: text('Refused: this tool or target is not in the plan. Call declare_intent with a plan that includes it.'),
  overLimits: text('Refused: this call would exceed the plan limits.'),
};
export const HELD = (id: string): RegExp => text(
  `HELD: This call needs a person's approval before it runs. Do not call it again to retry. If it is approved, MCPack runs it by itself, never more than once. To get the outcome, call the same tool again with only the hold_id argument set to ${id}. That returns the stored result and never runs the call a second time.`,
);
export const PLAN_HELD = 'This plan is waiting for approval. Calls that pass this plan_handle are refused until a person approves it.';

// ─── Arguments (§5a, evidence-rules "args.*") ──────────────────────────────────

/** Every rule of the schema that `value` breaks. */
function broken(schema: Schema | undefined, value: unknown): string[] {
  if (schema === undefined) return ['unknown_key'];
  if (schema === false) return ['false_schema'];
  if (schema.anyOf !== undefined) return schema.anyOf.some((one) => broken(one, value).length === 0) ? [] : ['wrong_type', ...schema.anyOf.flatMap((one) => broken(one, value))];
  const faults: string[] = [];
  const say = (fault: string, is: boolean): void => void (is && faults.push(fault));
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  say('wrong_type', schema.type !== undefined && schema.type !== kind && !(schema.type === 'integer' && Number.isInteger(value)));
  say('not_in_enum', schema.enum !== undefined && !schema.enum.includes(value));
  say('not_const', schema.const !== undefined && schema.const !== value);
  if (typeof value === 'number') {
    say('not_finite', !Number.isFinite(value));
    say('unsafe_integer', Number.isInteger(value) && !Number.isSafeInteger(value));
    say('out_of_range', value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity) || value <= (schema.exclusiveMinimum ?? -Infinity) || value >= (schema.exclusiveMaximum ?? Infinity));
  }
  if (typeof value === 'string') {
    say('too_long', [...value].length > (schema.maxLength ?? Infinity));
    say('pattern', schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value));
  }
  if (Array.isArray(value)) faults.push(...value.flatMap((one) => (schema.items === undefined ? [] : broken(schema.items, one))));
  if (kind === 'object') {
    const object = value as Args;
    for (const [name, inner] of Object.entries(object)) {
      say('forbidden_key', ['__proto__', 'constructor', 'prototype'].includes(name));
      faults.push(...broken(Object.hasOwn(schema.properties ?? {}, name) ? schema.properties![name] : undefined, inner));
    }
    say('missing_required', (schema.required ?? []).some((name) => !Object.hasOwn(object, name)));
  }
  return faults;
}

const at = (args: Args, pointer: string): unknown => pointer.slice(1).split('/').reduce<unknown>((value, name) => (typeof value === 'object' && value !== null && Object.hasOwn(value, name) ? (value as Args)[name] : undefined), args);
const STEPS: Readonly<Record<string, (s: string) => string>> = {
  trim: (s) => s.trim(),
  nfkc: (s) => s.normalize('NFKC'),
  // Folding, not lower case: the long s and the sharp s fold too.
  casefold: (s) => [...s].map((c) => c.toUpperCase().toLowerCase()).join(''),
  digitsOnly: (s) => s.replace(/[^0-9]/g, ''),
  stripLeadingZeros: (s) => s.replace(/(?<![0-9])0+(?=[0-9])/g, ''),
};
/** The declared steps, always in this order. */
const canonical = (value: string, steps: readonly string[] = []): string => Object.keys(STEPS).filter((step) => steps.includes(step)).reduce((s, step) => STEPS[step]!(s), value);
const whole = (pattern: string, value: string): RegExpExecArray | null => new RegExp(`^(?:${pattern})$`, 'u').exec(value);

/** One target value, or the values of a composite one: its canonical form, and what is compared and counted. */
function oneTarget(rule: TargetRule, value: unknown): { readonly form: unknown; readonly key: string } | { readonly fault: string; readonly form?: unknown } {
  const parts = [value].flat();
  const patterns = [rule.pattern].flat();
  if (parts.length !== patterns.length) return { fault: 'target.parts' };
  const forms = parts.map((part) => (typeof part === 'string' ? canonical(part, rule.canonicalise) : part));
  const form = Array.isArray(rule.arg) ? forms : forms[0];
  if (parts.some((part) => part === undefined)) return { fault: 'target.missing', form };
  if (!forms.every((one) => typeof one === 'string')) return { fault: 'target.not_scalar', form };
  const keys = rule.capture === undefined ? forms : [whole(rule.capture, forms[0]!)?.[1] ?? ''];
  if (keys.includes('') && rule.capture !== undefined) return { fault: 'target.no_capture', form };
  if (!keys.every((key, n) => whole(patterns[n]!, key))) return { fault: 'target.pattern', form };
  return { form, key: Array.isArray(rule.arg) ? JSON.stringify(keys) : keys[0]! };
}

interface Read {
  readonly targets: readonly string[];
  readonly measure: number | undefined;
  /** What the tool gets, and what the conditions see. */
  readonly args: Args;
}
/** The target and the measure of a call whose arguments fit the schema (§3a; D-18-34, D-18-38, D-18-39). */
function readCall(book: Rulebook, tool: string, given: Args): Read | { readonly faults: string[] } {
  const { target: rule, measure: how } = book.tools[tool]!;
  const faults: string[] = [];
  let args = given;
  let targets: string[] = [''];
  if (rule !== undefined) {
    const paths = [rule.arg].flat() as string[];
    const value = Array.isArray(rule.arg) ? [paths.map((path) => at(given, path))] : rule.each === true ? at(given, paths[0]!) : [at(given, paths[0]!)];
    if (!Array.isArray(value)) return { faults: ['target.missing', 'target.not_array'] };
    const all = value.map((one) => oneTarget(rule, one));
    if (all.length === 0) faults.push('target.empty');
    if (all.length > 130) faults.push('target.too_many');
    for (const one of all) if ('fault' in one) faults.push(one.fault);
    targets = all.filter((one) => 'key' in one).map(({ key }) => key);
    const forms = all.map((one, n) => one.form ?? value[n]);
    if (JSON.stringify(forms) !== JSON.stringify(value)) {
      if (rule.onVariant !== 'forward') faults.push('target.variant');
      // Every target here is at the top level.
      args = Object.assign({ ...given }, ...paths.map((path, n) => ({ [path.slice(1)]: Array.isArray(rule.arg) ? (forms[0] as unknown[])[n] : rule.each === true ? forms : forms[0] })));
    }
  }
  const found = how === undefined ? undefined : at(given, how.arg);
  const measure = how?.of === 'length' ? (found as unknown[] | undefined)?.length : (found as number | undefined);
  if (how !== undefined && measure === undefined) faults.push('measure.missing');
  if (measure !== undefined && !(Number.isSafeInteger(measure) && measure >= 0)) faults.push('measure.invalid');
  return faults.length > 0 ? { faults } : { args, targets, measure };
}

/** Whether a condition holds (the notes on `Condition`): a missing argument, a wrong type and an empty list each have their rule. */
function holds(condition: Condition, args: Args): boolean {
  const { op, value: want } = condition;
  let value = at(args, condition.arg);
  if (value === undefined || value === null) return op === 'notExists';
  if (op === 'exists' || op === 'notExists') return op === 'exists';
  if (condition.of === 'length') value = Array.isArray(value) ? value.length : typeof value === 'string' ? [...value].length : undefined;
  if (condition.of === 'bytes') value = typeof value === 'string' ? Buffer.byteLength(value) : undefined;
  const one = (raw: unknown): boolean => {
    const got = typeof raw === 'string' ? canonical(raw, condition.canonicalise) : raw;
    if (op === 'gt' || op === 'lt') return typeof got !== 'number' || (op === 'gt' ? got > (want as number) : got < (want as number));
    if (op === 'matches' || op === 'notMatches') return typeof got !== 'string' || new RegExp(want as string, 'u').test(got) === (op === 'matches');
    return [want].flat().includes(got as string) === (op !== 'notIn');
  };
  return Array.isArray(value) ? value.length === 0 || value.some(one) : one(value);
}

// ─── Quotas (§3a, §4) ──────────────────────────────────────────────────────────

/** Yes, no, or either (undefined). */
type Maybe = boolean | undefined;
const either = (all: readonly Maybe[]): Maybe => (all.includes(true) ? true : all.includes(undefined) ? undefined : false);

/** Whether `more` on top of the uses in the window passes `most`. A use counts for its whole window, and at most a twentieth longer. */
function passes(s: State, seconds: number, most: number, more: number, count: (use: Use, high: boolean) => number): Maybe {
  let [low, high] = [more, more];
  for (const use of s.uses) {
    const age = s.now - use.at;
    if (age < seconds * 1_000 && !use.maybe) low += count(use, false);
    if (age <= seconds * 1_050) high += count(use, true);
  }
  return low > most ? true : high > most ? undefined : false;
}

// ─── A call ────────────────────────────────────────────────────────────────────

/** What the stages before a hold's admission say of a call: refused, to be held, or free to run. */
type Verdict = { readonly deny: RegExp; readonly rules: readonly string[] } | { readonly hold: readonly string[] } | { readonly run: true };

/** Stages 4 to 7 and the room in the quotas, for a call the caller may see and that is no check-back. */
export function judge(s: State, { book, schemas }: Setup, who: Who, tool: string, sent: Args): { readonly verdicts: readonly Verdict[]; readonly read?: Read; readonly plan?: Plan; readonly full?: Maybe } {
  const rule = book.tools[tool]!;
  const verdicts: Verdict[] = [];
  const only = (deny: RegExp, ...rules: string[]) => ({ verdicts: [...verdicts, { deny, rules }] });
  if (rule.forbiddenFor?.includes(who.role)) return only(GENERIC, 'rules.forbidden');
  const { plan_handle: handle, ...own } = sent;
  const faults = broken(schemas[tool], own);
  if (faults.length > 0) return only(GENERIC, ...faults.map((fault) => `args.${fault}`));
  const read = readCall(book, tool, own);
  if ('faults' in read) return only(GENERIC, ...read.faults);
  const amount = read.measure ?? 0;

  let plan: Plan | undefined;
  if (rule.needsPlan) {
    if (!Object.hasOwn(sent, 'plan_handle')) return only(PLAN_REQUIRED, 'plan.required');
    plan = s.plans.find((one) => one.handle === handle);
    if (typeof handle !== 'string') return only(HINTS.invalid, 'plan.handle_not_string');
    if (plan === undefined) return only(HINTS.invalid, 'plan.unknown');
    if (plan.by.owner !== who.owner || (plan.status === 'denied' && s.now < plan.expiresAt)) return only(HINTS.invalid, 'plan.other_principal_or_closed');
    if (s.now >= plan.expiresAt) {
      const late = only(HINTS.expired, 'plan.expired');
      return plan.status === 'pending' ? { verdicts: [...late.verdicts, { deny: HINTS.pending, rules: ['plan.pending'] }] } : late;
    }
    if (plan.status === 'pending') return only(HINTS.pending, 'plan.pending');
    if (!plan.tools.includes(tool)) return only(HINTS.notInPlan, 'plan.tool_not_in_plan');
    const named = plan.targets[tool];
    if (named !== undefined && !read.targets.every((target) => named.includes(target))) return only(HINTS.notInPlan, 'plan.target_not_in_plan');
    for (const asked of [true, false]) {
      const over = either((['calls', 'measure'] as const).map((unit) => {
        const { most, asked: was } = plan!.limits[tool]![unit];
        if (was !== asked) return false;
        // A tool without a cap has a default that no document names.
        if (most === undefined) return undefined;
        return passes(s, Infinity, most, unit === 'calls' ? 1 : amount, (use) => (use.plan === handle && use.tool === tool ? (unit === 'calls' ? 1 : use.measure) : 0));
      }));
      // Over both kinds of limit, either may be told: what the agent asked for is no secret.
      if (over !== false) verdicts.push(asked ? { deny: HINTS.overLimits, rules: ['plan.over_limits'] } : { deny: GENERIC, rules: ['plan.over_cap_limit'] });
      if (over === true && !asked) return { verdicts };
      if (over === true) {
        const cap = plan.limits[tool]!;
        return cap.calls.asked && cap.measure.asked ? { verdicts } : { verdicts: [...verdicts, { deny: GENERIC, rules: ['plan.over_cap_limit'] }] };
      }
    }
  }
  const caps = (book.rollingCaps ?? []).filter((cap) => cap.tools.includes(tool) && (cap.roles === undefined || cap.roles.includes(who.role)));
  const full = either(caps.flatMap((cap) => (['calls', 'measure'] as const).map((unit) =>
    cap[unit] === undefined ? false : passes(s, cap.windowSeconds, cap[unit], unit === 'calls' ? 1 : amount, (use) => (use.by.person === who.person && cap.tools.includes(use.tool) ? (unit === 'calls' ? 1 : use.measure) : 0)),
  )));
  if (full !== false) verdicts.push({ deny: GENERIC, rules: ['quota.rolling_cap'] });
  if (full === true && rule.needsPlan) return { verdicts };

  // For a tool without a plan §1 has the caps' room looked at only when it is reserved, so a rule may speak first.
  const fired = (all: readonly unknown[] = []): string[] => (all as Condition[]).filter((condition) => holds(condition, read.args)).map(({ id }) => id);
  const denied = fired(rule.denyIf);
  if (denied.length > 0) return only(GENERIC, ...denied);
  const held = fired(rule.hold?.when);
  const threshold = rule.hold?.approvalThreshold;
  const big = threshold === undefined ? false : threshold === 0 ? true : either(read.targets.map((target) =>
    passes(s, rule.hold!.windowSeconds ?? 86_400, threshold, read.measure ?? 1, (use, high) => {
      const times = use.by.person === who.person && use.tool === tool ? use.targets.filter((one) => one === target).length : 0;
      return (high ? times : Math.min(times, 1)) * use.measure;
    }),
  ));
  if (big !== false) verdicts.push({ hold: [...held, 'hold.threshold'] });
  if (big !== true && held.length > 0) verdicts.push({ hold: held });
  if (big !== true && held.length === 0 && full !== true) verdicts.push({ run: true });
  return { verdicts, read, full, ...(plan === undefined ? {} : { plan }) };
}

/** The state after a run: what it used stays used, unless a tool without side effects failed (§4; `quota.failed`). */
export function used(s: State, { book, fails }: Setup, who: Who, tool: string, read: Read, plan: string | undefined): State {
  const back = book.tools[tool]!.sideEffects === 'none' && fails(read.args);
  return { ...s, uses: [...s.uses, { by: who, ...(plan === undefined ? {} : { plan }), tool, targets: read.targets, measure: read.measure ?? 1, at: s.now, maybe: back }] };
}
/** Once nothing runs, what was given back is given back. */
export const settled = (s: State): State => ({ ...s, uses: s.uses.filter((use) => !use.maybe) });

/** A person's holds that count: until they are approved, else to their end, denied or not (D-18-49), and a plan's for 15 minutes at least (§3). */
function waiting(s: State, who: Who): number {
  const calls = s.holds.filter((hold) => ['pending', 'denied'].includes(hold.status) && s.now < hold.expiresAt);
  const plans = s.plans.filter((plan) => plan.holdId !== undefined && plan.status !== 'approved' && s.now < Math.max(plan.expiresAt, plan.at + 900_000));
  return [...calls, ...plans].filter(({ by }) => by.person === who.person).length;
}

/** Whether a count between `low` and `high` has reached `most`. */
const reached = ([low, high]: readonly [number, number], most: number): Maybe => (low >= most ? true : high >= most ? undefined : false);

/** JSON with sorted names. */
export const plain = (value: unknown): string => JSON.stringify(value, (_, inner: unknown) => (typeof inner === 'object' && inner !== null && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner)) ?? '';

export function expectedCall(s: State, setup: Setup, who: Who, tool: string, sent: Args): Outcome[] {
  const stays = (): State => s;
  const { book, roles } = setup;
  if (!roles[who.role]!.includes(tool)) return [{ says: text(`Unknown tool: ${tool}`, ''), record: { phase: 'denied', rules: [Object.hasOwn(book.tools, tool) ? 'role.not_visible' : 'tool.unknown'] }, after: stays }];
  if (Object.hasOwn(sent, 'hold_id')) return checkBack(s, who, tool, sent);
  const { verdicts, read, plan } = judge(s, setup, who, tool, sent);
  return verdicts.flatMap((verdict): Outcome[] => {
    if ('deny' in verdict) return [{ says: verdict.deny, record: { phase: 'denied', rules: verdict.rules }, after: stays }];
    if ('run' in verdict) return [{ says: { ran: read!.args }, record: { phase: 'authorized', rules: ['quota.reserved'], measure: read!.measure }, after: () => used(s, setup, who, tool, read!, plan?.handle) }];
    const record = { phase: 'held', rules: verdict.hold, all: true };
    const until = Math.min(s.now + 86_400_000, plan?.expiresAt ?? Infinity);
    // Of one plan, with the arguments as the tool would get them; elsewhere a handle counts for nothing (§2).
    const key = plain([plan?.handle, read!.args]);
    // The same call while its hold waits gets the same hold (§5.1) and that hold's decision: nothing new is held or recorded.
    const twin = s.holds.find((hold) => hold.by.owner === who.owner && hold.tool === tool && hold.status === 'pending' && s.now < hold.expiresAt && hold.key === key);
    const full: Outcome[] = waiting(s, who) >= book.admission!.pendingHolds ? [{ says: GENERIC, record: { phase: 'denied', rules: ['hold.pending_hold_limit'] }, after: stays }] : [];
    // Sent together with the one that was held, it may meet the full count before it sees that hold.
    if (twin !== undefined) return [{ says: { held: twin.id, until: twin.expiresAt, decision: twin.decision }, record: undefined, after: stays }, ...(twin.at === s.now ? full : [])];
    if (full.length > 0) return full;
    const hold = (told: Told): State => ({ ...s, holds: [...s.holds, { by: who, id: told.hold_id!, decision: told.decision!, tool, sent, args: read!.args, key, fired: verdict.hold, at: s.now, planEnds: plan?.expiresAt ?? 0, expiresAt: Date.parse(told.expires_at!), status: 'pending' }] });
    return [{ says: { held: s.holds.map(({ id }) => id), until }, record, after: hold }];
  });
}

/** A call with `hold_id` (§5.5): it reads, and never runs. Arguments sent with it, save `plan_handle`, must be the hold's. */
function checkBack(s: State, who: Who, tool: string, { hold_id: id, plan_handle: _, ...rest }: Args): Outcome[] {
  const mine = (one: Hold): boolean => one.id === id && one.by.owner === who.owner && one.tool === tool;
  const hold = s.holds.find((one) => mine(one) && (Object.keys(rest).length === 0 || plain(rest) === plain(one.args)));
  const status = (name: string, words: string): RegExp => new RegExp(`^\\{"status":"${name}","hold_id":"${hold?.id}","decision":"(dec_[A-Za-z0-9_-]{22})","message":"${words}[^"]*\\(decision \\1\\)"\\}$`);
  const answer = (says: Outcome['says']): Outcome => ({ says, record: { phase: 'denied', rules: ['hold.check_back'] }, after: () => s });
  if (hold === undefined) return [answer(GENERIC)];
  // The hold itself goes a day after its end and its plan's, whichever is later; from then on it may be unknown.
  const gone = hold.status !== 'uncertain' && s.now >= Math.max(hold.endedAt ?? hold.expiresAt, hold.planEnds) + 86_400_000 ? [answer(GENERIC)] : [];
  if (hold.status === 'pending') return s.now < hold.expiresAt ? [answer({ held: hold.id, until: hold.expiresAt })] : [answer(status('expired', 'This hold has expired and the call did not run\\.')), ...gone];
  if (hold.status === 'denied') return [answer(status('denied', 'This call was not approved\\. It did not run\\.')), ...gone];
  // A refused run gives a plan hint, the changed rules or the generic text. Over a secret cap it is always the generic one.
  if (hold.status === 'refused') return [answer(GENERIC), ...(hold.secret === true ? [] : [answer(status('refused', '(?:Refused|The rules changed after this call was approved, so it did not run\\.)'))])];
  if (hold.status === 'completed' && s.now - hold.endedAt! >= 86_400_000) return [answer(status('completed', '')), ...gone];
  return [answer(hold.status === 'uncertain' ? status('uncertain', '') : new RegExp(`^${hold.result}$`))];
}

/** What an approval of a waiting hold must lead to: a run, none, or either; and the state after a run. */
export function onApproval(s: State, setup: Setup, hold: Hold): { readonly runs: Maybe; readonly secret: boolean; readonly args?: Args; readonly after: () => State } {
  const { verdicts, read, plan, full } = judge(s, setup, hold.by, hold.tool, hold.sent);
  // It runs only as approved: still held by the same rules, or by none any more, since an `allow` passes (§5.4 check 7).
  const good = verdicts.map((verdict) => ('deny' in verdict ? false : 'run' in verdict ? true : plain([...verdict.hold].sort()) === plain([...hold.fired].sort())));
  // And never past a cap (check 6).
  const runs = full === true ? false : good.every((one) => one === true) ? true : good.every((one) => one === false) ? false : undefined;
  const secret = full === true || verdicts.every((verdict) => 'deny' in verdict && verdict.rules.every((rule) => ['quota.rolling_cap', 'plan.over_cap_limit'].includes(rule)));
  return { runs, secret, ...(read === undefined ? {} : { args: read.args }), after: () => used(s, setup, hold.by, hold.tool, read!, plan?.handle) };
}

// ─── A plan (§3; CHANGELOG, "declare_intent") ──────────────────────────────────

/** The bounds are those of the schema that `tools/list` shows for `declare_intent`. */
const count = (value: unknown, least: number, most = 1_000_000_000): boolean => Number.isSafeInteger(value) && (value as number) >= least && (value as number) <= most;
const object = (value: unknown): value is Args => typeof value === 'object' && value !== null && !Array.isArray(value);

export function expectedPlan(s: State, { book, roles }: Setup, who: Who, asked: Args): Outcome[] {
  // Left out, the time is one hour: what the replies of approved plans say.
  const { goal, tools, limits = {}, targets = {}, expires_in_seconds: seconds = 3_600 } = asked;
  const deny = (rules: readonly string[]): Outcome => ({ says: PLAN_DENIED, record: { phase: 'plan', rules }, after: () => s });
  const names = tools as readonly string[];
  const shaped =
    Object.keys(asked).every((name) => ['goal', 'tools', 'limits', 'targets', 'expires_in_seconds'].includes(name)) &&
    typeof goal === 'string' && [...goal].length <= 500 &&
    Array.isArray(tools) && tools.length >= 1 && tools.length <= 10 && tools.every((name) => typeof name === 'string') && new Set(tools).size === tools.length &&
    count(seconds, 1, 604_800) &&
    object(limits) && Object.values(limits).every((one) => object(one) && Object.entries(one).every(([name, value]) => (name === 'max_calls' && count(value, 1)) || (name === 'max_measure' && count(value, 0)))) &&
    object(targets) && Object.values(targets).every((list) => Array.isArray(list) && list.length >= 1 && list.length <= 10);
  if (!shaped) return [deny(['plan.invalid_request'])];
  const faults = new Set<string>();
  const stored: Record<string, string[]> = {};
  for (const name of names) {
    const rule = book.tools[name];
    if (rule === undefined || !roles[who.role]!.includes(name)) faults.add('plan.tool_not_visible');
    else if (rule.forbiddenFor?.includes(who.role)) faults.add('plan.tool_forbidden');
    else if (rule.target?.sensitive === true && !Object.hasOwn(targets, name)) faults.add('plan.sensitive_without_targets');
  }
  for (const [name, list] of Object.entries(targets) as [string, unknown[]][]) {
    const rule = book.tools[name]?.target;
    if (rule === undefined) faults.add('plan.no_target');
    for (const one of list) {
      // An empty one is no target at all, or one that no pattern takes.
      if (one === '') faults.add('plan.invalid_request');
      if (rule === undefined) continue;
      if (Array.isArray(one) !== Array.isArray(rule.arg)) faults.add('plan.target_shape');
      const read = oneTarget(rule, one);
      if ('fault' in read) faults.add('plan.target_pattern');
      else (stored[name] ??= []).push(read.key);
    }
  }
  const wants = limits as Readonly<Record<string, { readonly max_calls?: number; readonly max_measure?: number }>>;
  for (const [name, one] of Object.entries(wants)) if (one.max_measure !== undefined && book.tools[name]?.measure === undefined) faults.add('plan.no_measure');
  if (faults.size > 0) return [deny([...faults])];

  const capOf = (name: string) => book.planCaps[who.role]?.tools[name] ?? book.planCaps['*']!.tools[name];
  // A tool that needs a plan and has no cap must say how many calls: approving it would set no limit.
  if (names.some((name) => book.tools[name]!.needsPlan && capOf(name) === undefined && wants[name]?.max_calls === undefined)) return [deny(['plan.no_limit'])];
  const above = names.filter((name) => book.tools[name]!.needsPlan).flatMap((name) => {
    const cap = capOf(name);
    if (cap === undefined) return ['plan.no_cap'];
    const over = (wants[name]?.max_calls ?? 0) > cap.calls || (wants[name]?.max_measure ?? 0) > (cap.measure ?? Infinity) || (seconds as number) > book.planCaps['*']!.maxExpiresInSeconds;
    return over ? ['plan.above_cap'] : [];
  });
  const mine = s.plans.filter((plan) => plan.by.person === who.person);
  // A plan counts while it is pending or approved. One that was denied may count until its end, as its hold does: only stricter.
  const live = mine.filter((plan) => s.now < plan.expiresAt);
  const open = reached([live.filter((plan) => plan.status !== 'denied').length, live.length], book.admission!.openPlans);
  const day = (longest: number): number => mine.filter((plan) => plan.holdId !== undefined && s.now - plan.at < longest).length;
  const reasons: [Maybe, string][] = [[open, 'plan.open_limit']];
  if (above.length > 0) reasons.push([reached([day(86_400_000), day(90_720_000)], book.planCaps['*']!.aboveCapPerDay!), 'plan.above_cap_limit'], [waiting(s, who) >= book.admission!.pendingHolds, 'plan.pending_hold_limit']);
  const until = s.now + (seconds as number) * 1_000;
  const refuse = either(reasons.map(([is]) => is));
  const made = (told: Told): State => ({
    ...s,
    plans: [...s.plans, {
      by: who, handle: told.plan_handle!, ...(told.hold_id === undefined ? {} : { holdId: told.hold_id }), status: told.hold_id === undefined ? 'approved' : 'pending', tools: names, targets: stored, at: s.now,
      expiresAt: until,
      limits: Object.fromEntries(names.map((name) => [name, {
        calls: { most: wants[name]?.max_calls ?? capOf(name)?.calls, asked: wants[name]?.max_calls !== undefined },
        measure: { most: wants[name]?.max_measure ?? capOf(name)?.measure ?? (book.tools[name]!.measure === undefined ? Infinity : undefined), asked: wants[name]?.max_measure !== undefined },
      }])),
    }],
  });
  const echo = { tools, ...(asked.limits === undefined ? {} : { limits }), ...(asked.targets === undefined ? {} : { targets }) };
  return [
    ...(refuse === false ? [] : [deny(reasons.filter(([is]) => is !== false).map(([, name]) => name))]),
    ...(refuse === true ? [] : [{ says: { plan: above.length > 0 ? 'held' as const : 'approved' as const, echo, until }, record: { phase: 'plan', ...(above.length > 0 ? { rules: above, all: true } : {}) }, after: made }]),
  ];
}
