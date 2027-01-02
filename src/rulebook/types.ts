/**
 * The public `rulebook` config (signed off by the board 2026-12-07, with the
 * genericity additions D-18-29 and the CTO clarifications D-18-32 to D-18-36;
 * `18-RULEBOOK-DRAFT.md`). It says, per tool, what needs a plan, what gets
 * held, who approves and what limits apply. Everything is declarative data, so
 * it is hashed ({@link policyHash}) and, from Phase 19, sealed.
 *
 * @since v2.0 (Phase 18)
 */

/**
 * RFC 6901 JSON Pointer into the canonical arguments, e.g. '/to', '/fields/email'.
 * A bare name 'x' means '/x'.
 *
 * @since v2.0 (Phase 18)
 */
export type ArgPath = string;

/**
 * One canonicalisation step. Steps always run in the fixed order trim, nfkc,
 * casefold, digitsOnly, stripLeadingZeros, posixPath, whatever the listed order.
 *
 * @since v2.0 (Phase 18)
 */
export type CanonicaliseStep = 'trim' | 'nfkc' | 'casefold' | 'digitsOnly' | 'stripLeadingZeros' | 'posixPath';

/** The operators a {@link Condition} may use. */
export type ConditionOp = 'gt' | 'lt' | 'eq' | 'in' | 'notIn' | 'matches' | 'notMatches' | 'exists' | 'notExists';

/**
 * Shared by denyIf and hold.when. On an array pointer with of:'value', the condition holds if ANY element matches.
 * An argument that is (part of) the tool's target is seen in its CANONICAL form (D-18-32).
 * A missing pointer makes every operator false except 'exists' (false) and 'notExists' (true) (D-18-34).
 * Conditions fail closed (D-18-40): `null` counts as missing; an operand of the wrong type for the operator
 * matches; any-element matching over an empty array matches. A regex never runs on a string over 4 KiB
 * (UTF-8): `matches`/`notMatches` on one matches (R1-A-6).
 *
 * @since v2.0 (Phase 18)
 */
export interface Condition {
  /** At most 64 bytes, unique per tool. */
  readonly id: string;
  readonly arg: ArgPath;
  /** length: array items / string code points; bytes: a string's UTF-8 size; default value. */
  readonly of?: 'value' | 'length' | 'bytes';
  readonly op: ConditionOp;
  /** Absent only for exists/notExists. */
  readonly value?: number | string | boolean | readonly (number | string)[];
  /** For a non-target argument; same fixed order. */
  readonly canonicalise?: readonly CanonicaliseStep[];
}

/**
 * A condition on the person's session, in `denyIf` and `hold.when` beside argument conditions. `session` names its kind,
 * and later versions may add kinds. @since v2.0 (Phase 21)
 */
export type SessionCondition =
  /** An earlier call reached this data class, or the session's set of classes is full. */
  | { readonly id: string; readonly session: 'reached'; readonly dataClass: string }
  /** An earlier answer wasn't checked, for any reason, and its mark hasn't ended. */
  | { readonly id: string; readonly session: 'unscreened' };

/**
 * The rulebook.
 *
 * @since v2.0 (Phase 18)
 */
export interface Rulebook {
  readonly version: 1;
  /** In enforce mode EVERY tool must have an entry; `{ needsPlan: false }` for harmless tools. */
  readonly tools: Readonly<Record<string, ToolRule>>;
  /**
   * Automatic-approval caps for plans: '*' is the default table, other keys are role names. No answer names one, but
   * approved versus held says which side of it a request was on (docs/limits.md).
   * A role table overrides '*' per tool; a tool missing from the role table falls back to '*';
   * a tool in neither is always plan-held (D-18-33).
   */
  readonly planCaps: Readonly<Record<string, PlanCaps>>;
  /** Who approves a plan hold for a tool without its own `hold` block. Required. Per-role override in PlanCaps. */
  readonly planApproverRole: string;
  readonly rollingCaps?: readonly RollingCap[];
  readonly admission?: AdmissionLimits & { readonly perRole?: Readonly<Record<string, Partial<AdmissionLimits>>> };
}

/**
 * One tool's rules.
 *
 * @since v2.0 (Phase 18)
 */
export interface ToolRule {
  readonly needsPlan: boolean;
  /** Fixed approver label, e.g. "deploy". */
  readonly effect?: string;
  /** Read by the gate from the arguments. A call whose measure argument is absent is refused (generic refusal, D-18-34). */
  readonly measure?: { readonly arg: ArgPath; readonly of?: 'value' | 'length' | 'bytes'; readonly unit: string };
  readonly target?: TargetRule;
  readonly hold?: HoldRule;
  /**
   * Static hard rule (stage 4). Applies to each listed role and to every role that inherits from one,
   * directly or not (R1-A-9); the normalised list names them all.
   */
  readonly forbiddenFor?: readonly string[];
  /** Argument hard rules (stage 7), generic refusal; at most 16. */
  readonly denyIf?: readonly (Condition | SessionCondition)[];
  /** What this tool's answers carry: labels (docs/contracts.md §3.6). Dispatching the tool adds them to the person's session. @since v2.0 (Phase 21) */
  readonly dataClasses?: readonly string[];
  /** 'none' = a read: an error or timeout is `failed`, never a dead letter. 'retryable' = safe to re-dispatch. Default 'once'. */
  readonly sideEffects?: 'none' | 'retryable' | 'once';
  readonly deadLetter?: { readonly role: string; readonly overrideRole?: string; readonly retentionDays?: number };
  /** Default 30000; from 1 to 2^31 − 1 (2147483647), the most `setTimeout` honours. */
  readonly handlerTimeoutMs?: number;
  /** Caller `_meta` keys this tool's upstream receives in enforce mode, at most 16 (docs/contracts.md §4.5). */
  readonly meta?: readonly MetaKeyRule[];
}

/**
 * A caller `_meta` key this tool's upstream receives in enforce mode, and the format its value must have
 * (docs/contracts.md §4.5). A value that fails the format is dropped, and the call goes on. Only a hint that
 * doesn't change what the tool does belongs here: anything that does belongs in the arguments.
 *
 * @since v2.0 (Phase 21)
 */
export interface MetaKeyRule {
  /** The key as sent: 1–64 bytes of [A-Za-z0-9._/-]; not one docs/contracts.md §4.5 always strips, nor `progressToken`, `traceparent`, `tracestate` or `baggage`. */
  readonly key: string;
  readonly type: 'string' | 'integer' | 'number' | 'boolean';
  /**
   * 'string': the characters a value may hold, as single ASCII characters and ranges ('a-z0-9._-'), checked in one
   * linear pass, never a regular expression; default: printable ASCII (0x20–0x7E).
   */
  readonly chars?: string;
  /** 'string': the most UTF-8 bytes; default 256, at most 1,024. */
  readonly maxBytes?: number;
  /** 'integer' and 'number': inclusive bounds; an integer must also be a safe integer. */
  readonly minimum?: number;
  readonly maximum?: number;
}

/**
 * What a tool acts on (ADR-003 §3a, D-18-29, D-18-35).
 *
 * @since v2.0 (Phase 18)
 */
export interface TargetRule {
  /** A list is a composite target: stored and hashed as a canonical JSON array of parts; shown labelled per part (`repo: x`, `branch: y`). */
  readonly arg: ArgPath | readonly ArgPath[];
  /** arg is an array: every element is a target (not with a composite). An empty array, or one of more than 130 elements (`MAX_TARGET_ELEMENTS`), is refused (R1-A-13, R1-A-5, R1-C-10). */
  readonly each?: boolean;
  /** Steps always run in the fixed order trim, nfkc, casefold, digitsOnly, stripLeadingZeros, posixPath, whatever the listed order. Per part for a composite. */
  readonly canonicalise: readonly CanonicaliseStep[];
  /**
   * Regex with exactly one group, applied after canonicalise (not with a composite). Like `pattern`, it must
   * match the whole canonical value (R1-A-4), e.g. `[a-z0-9._%+-]*@([a-z0-9.-]+)` for an email's domain
   * (which also accepts a plan target written `@example.com`).
   */
  readonly capture?: string;
  /** Full match; a list (one per part) exactly when arg is a list. A canonical value over 4 KiB (UTF-8) is refused (R1-A-6). */
  readonly pattern: string | readonly string[];
  /** Plans naming this tool must name targets. */
  readonly sensitive?: boolean;
  /**
   * When a target value as sent differs from its canonical form (D-18-38): 'refuse' (the default) gives the
   * generic refusal; 'forward' sends the canonical value to the tool instead (for example emails, paths).
   * With `capture`, the comparison is on the whole value before capture. A number whose canonical text
   * differs from its text is refused either way.
   */
  readonly onVariant?: 'refuse' | 'forward';
}

/**
 * When a call is held, and who approves it.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldRule {
  /** Hold when the measure (or 1 per call without one), alone or plus this person's usage in the window, exceeds it. 0 = always hold. Optional. */
  readonly approvalThreshold?: number;
  /** Default 86400. */
  readonly windowSeconds?: number;
  /** Any match holds (OR with the threshold); at most 16. */
  readonly when?: readonly (Condition | SessionCondition)[];
  readonly approverRole: string;
  readonly alsoApprovedBy?: readonly string[];
}

/**
 * A plan-cap table (D-18-24, D-18-33, FU-16).
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanCaps {
  /** Unlisted tool: always held (after the fallback to '*'). */
  readonly tools: Readonly<Record<string, { readonly calls: number; readonly measure?: number }>>;
  readonly maxExpiresInSeconds: number;
  /** Default 3 (FU-16). */
  readonly aboveCapPerDay?: number;
  /** Overrides the top-level planApproverRole for this role. */
  readonly planApproverRole?: string;
}

/**
 * A per-principal rolling cap.
 *
 * @since v2.0 (Phase 18)
 */
export interface RollingCap {
  readonly id: string;
  /** With `measure`, all must share one unit. */
  readonly tools: readonly string[];
  readonly windowSeconds: number;
  readonly calls?: number;
  readonly measure?: number;
  readonly roles?: readonly string[];
}

/**
 * Admission limits (ADR-003 §3; defaults 32, 32, 60, 20, 10000).
 *
 * @since v2.0 (Phase 18)
 */
export interface AdmissionLimits {
  readonly openPlans: number;
  readonly pendingHolds: number;
  readonly perMinute: number;
  readonly burst: number;
  readonly deploymentWide: number;
}

// ─── Normalised form (internal) ─────────────────────────────────────────────────

/** A condition with its defaults filled and its pointer and steps normalised. */
export interface NormalisedCondition {
  readonly id: string;
  readonly arg: ArgPath;
  readonly of: 'value' | 'length' | 'bytes';
  readonly op: ConditionOp;
  readonly value?: number | string | boolean | readonly (number | string)[];
  readonly canonicalise: readonly CanonicaliseStep[];
}

/** A target with its pointers and steps normalised and its defaults filled. */
export interface NormalisedTarget {
  readonly arg: ArgPath | readonly ArgPath[];
  readonly each: boolean;
  readonly canonicalise: readonly CanonicaliseStep[];
  readonly capture?: string;
  readonly pattern: string | readonly string[];
  readonly sensitive: boolean;
  readonly onVariant: 'refuse' | 'forward';
}

export interface NormalisedToolRule {
  readonly needsPlan: boolean;
  readonly effect?: string;
  readonly measure?: { readonly arg: ArgPath; readonly of: 'value' | 'length' | 'bytes'; readonly unit: string };
  readonly target?: NormalisedTarget;
  readonly hold?: {
    readonly approvalThreshold?: number;
    readonly windowSeconds: number;
    readonly when: readonly (NormalisedCondition | SessionCondition)[];
    readonly approverRole: string;
    readonly alsoApprovedBy: readonly string[];
  };
  readonly forbiddenFor: readonly string[];
  readonly denyIf: readonly (NormalisedCondition | SessionCondition)[];
  /** Sorted, without repeats. Absent when the rule has none, so a rulebook without labels hashes as before (21C). */
  readonly dataClasses?: readonly string[];
  readonly sideEffects: 'none' | 'retryable' | 'once';
  readonly deadLetter?: { readonly role: string; readonly overrideRole?: string; readonly retentionDays?: number };
  readonly handlerTimeoutMs: number;
  /** Absent when the rule has none (or an empty list), so a rulebook without `meta` hashes as before (21A-21a). */
  readonly meta?: readonly MetaKeyRule[];
}

export interface NormalisedPlanCaps {
  readonly tools: Readonly<Record<string, { readonly calls: number; readonly measure?: number }>>;
  readonly maxExpiresInSeconds: number;
  /** `'*'`: default 3. A role table that leaves it out has none, and `limitsFor` takes `'*'`'s, else 3 (R1-B-8). */
  readonly aboveCapPerDay?: number;
  readonly planApproverRole?: string;
}

/**
 * The rulebook after validation: defaults filled, bare names turned into
 * pointers, `canonicalise` lists in the fixed order, frozen null-prototype
 * records. What {@link policyHash} hashes.
 */
export interface NormalisedRulebook {
  readonly version: 1;
  readonly tools: Readonly<Record<string, NormalisedToolRule>>;
  readonly planCaps: Readonly<Record<string, NormalisedPlanCaps>>;
  readonly planApproverRole: string;
  readonly rollingCaps: readonly RollingCap[];
  readonly admission: AdmissionLimits & { readonly perRole: Readonly<Record<string, Partial<AdmissionLimits>>> };
}

/** Admission defaults (D-18-18). */
export const DEFAULT_ADMISSION: AdmissionLimits = Object.freeze({
  openPlans: 32,
  pendingHolds: 32,
  perMinute: 60,
  burst: 20,
  deploymentWide: 10_000,
});

/** The fixed canonicalisation order (ADR-003 §3a, D-18-29, D-18-35). */
export const CANONICALISE_ORDER: readonly CanonicaliseStep[] = Object.freeze([
  'trim',
  'nfkc',
  'casefold',
  'digitsOnly',
  'stripLeadingZeros',
  'posixPath',
]);
