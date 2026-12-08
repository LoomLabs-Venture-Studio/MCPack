# Phase 18: `rulebook` config

**Status:** SIGNED OFF (board, 2026-12-07). Drafted by the CTO; the board's five decisions are below and recorded as D-18-23 to D-18-27 in `18-CONTEXT.md`. Plan 18-04 is the recorded checkpoint.

## What it is

`rulebook` is a new key in the MCPack config (build, wrap and proxy modes). It says, per tool, what needs a plan, what gets held, who approves, and what limits apply. It is for any tool from any product: databases, email, deploys, files, payments. Roles (`roles`, the v2 `inherits`/`tools` format) stay where they are; the rulebook refers to role names but doesn't define them. Everything is declarative data, so it can be hashed now and sealed in Phase 19. Code-level policy goes in a `RiskEngine`.

A **measure** is what a tool's size is counted in: rows, recipients, GB, USD cents. One measure per tool, as a non-negative integer; the unit is a free label shown to approvers. Durations are seconds.

## Type

```ts
export interface Rulebook {
  readonly version: 1;
  /** Per tool. In enforce mode EVERY tool must have an entry; `{ needsPlan: false }` for harmless tools. */
  readonly tools: Readonly<Record<string, ToolRule>>;
  /** Automatic-approval caps for plans: '*' is the default table, other keys are role names. Secret: never on the wire. */
  readonly planCaps: Readonly<Record<string, PlanCaps>>;
  /** Per-person rolling caps across all plans and OAuth clients. */
  readonly rollingCaps?: readonly RollingCap[];
  /** Admission limits (ADR-003 §3). Omitted fields use the ADR defaults. */
  readonly admission?: AdmissionLimits & { readonly perRole?: Readonly<Record<string, Partial<AdmissionLimits>>> };
}

export interface ToolRule {
  readonly needsPlan: boolean;
  /** Fixed label the approver sees, e.g. "delete rows", "deploy". Required if the tool can be held. */
  readonly effect?: string;
  /** What the call's size is counted in. `unit` is a free label: 'rows', 'recipients', 'GB', 'USD cents'. */
  readonly measure?: { readonly arg: string; readonly unit: string };
  readonly target?: {
    readonly arg: string;
    /** Applied in this fixed order when listed (ADR-003 §3a). */
    readonly canonicalise: readonly ('trim' | 'nfkc' | 'casefold' | 'digitsOnly' | 'stripLeadingZeros')[];
    /** Full-match pattern for the canonical value. */
    readonly pattern: string;
    /** Plans naming this tool must name targets. */
    readonly sensitive?: boolean;
  };
  readonly hold?: {
    /**
     * One threshold. Hold when the call's measure, alone or plus this person's charge on the same target
     * in the window, exceeds it. 0 holds every call. For a tool without a measure each call counts 1.
     */
    readonly approvalThreshold: number;
    readonly windowSeconds?: number;            // default 86400
    /** Hold only calls on targets matching this pattern (e.g. production). Omitted: every target. */
    readonly targetPattern?: string;
    readonly approverRole: string;
    readonly alsoApprovedBy?: readonly string[]; // extra roles that may approve (rule AR 3)
  };
  /** Static hard rule (stage 4): these roles may never call it, plan or not. */
  readonly forbiddenFor?: readonly string[];
  /** Argument-dependent hard rules (stage 7, before the engine). Each refuses generically. */
  readonly denyIf?: readonly { readonly id: string; readonly arg: string; readonly op: 'gt' | 'lt' | 'eq' | 'in' | 'matches'; readonly value: number | string | readonly (number | string)[] }[];
  /** An upstream error means nothing happened (RA-3): failed, not uncertain. */
  readonly effectFreeOnError?: boolean;
  readonly deadLetter?: { readonly role: string; readonly overrideRole?: string; readonly retentionDays?: number }; // default 7
  readonly handlerTimeoutMs?: number;            // default 30000
}

export interface PlanCaps {
  /** Per tool, the most a plan may ask for and still be approved by rule. A tool not listed is always held. */
  readonly tools: Readonly<Record<string, { readonly calls: number; readonly measure?: number }>>;
  readonly maxExpiresInSeconds: number;
  readonly aboveCapPerDay?: number;              // default 3 (FU-16)
}

export interface RollingCap {
  readonly id: string;
  readonly tools: readonly string[];             // all must share one measure unit if `measure` is set
  readonly windowSeconds: number;
  readonly calls?: number;
  readonly measure?: number;
  readonly roles?: readonly string[];            // default: every role
}

export interface AdmissionLimits {
  readonly openPlans: number;          // 32
  readonly pendingHolds: number;       // 32
  readonly perMinute: number;          // 60
  readonly burst: number;              // 20
  readonly deploymentWide: number;     // 10000
}
```

`declare_intent`'s wire arguments follow ADR-004 `PlanRequest` until the Phase 20 revision (its `max_amount` carries the tool's measure; rename logged in the ADR-004 change log).

## Example: one server, several kinds of tool

```ts
rulebook: {
  version: 1,
  tools: {
    search_docs: { needsPlan: false },                       // harmless read tool
    delete_rows: {
      needsPlan: true,
      effect: 'delete rows',
      measure: { arg: 'limit', unit: 'rows' },
      target: { arg: 'table', canonicalise: ['trim', 'casefold'], pattern: '^[a-z_][a-z0-9_]{0,62}$', sensitive: true },
      hold: { approvalThreshold: 1_000, approverRole: 'data-owner' },
      denyIf: [{ id: 'rows.system_table', arg: 'table', op: 'matches', value: '^(pg_|sys_)' }],
      deadLetter: { role: 'dba' },
    },
    send_email: {
      needsPlan: true,
      effect: 'send email',
      measure: { arg: 'recipient_count', unit: 'recipients' },
      target: { arg: 'domain', canonicalise: ['trim', 'nfkc', 'casefold'], pattern: '^[a-z0-9.-]{1,253}$' },
      hold: { approvalThreshold: 200, approverRole: 'comms-lead' },
      effectFreeOnError: true,
    },
    deploy_service: {
      needsPlan: true,
      effect: 'deploy',                                      // calls only, no measure
      target: { arg: 'service', canonicalise: ['trim', 'casefold'], pattern: '^[a-z0-9-]+/(dev|staging|prod)$', sensitive: true },
      hold: { approvalThreshold: 0, targetPattern: '/prod$', approverRole: 'release-manager' },
      forbiddenFor: ['support-bot'],
      deadLetter: { role: 'sre', overrideRole: 'release-manager' },
    },
    write_file: {
      needsPlan: true,
      effect: 'write file',
      measure: { arg: 'size_mb', unit: 'MB' },
      target: { arg: 'path', canonicalise: ['trim'], pattern: '^/workspace/[^\\0]{1,240}$' },
    },
    issue_credit: {                                          // the one money example
      needsPlan: true,
      effect: 'credit',
      measure: { arg: 'amount_cents', unit: 'USD cents' },
      target: { arg: 'account_id', canonicalise: ['trim', 'casefold'], pattern: '^acct_[a-z0-9]{8,32}$', sensitive: true },
      hold: { approvalThreshold: 50_000, approverRole: 'finance-approver' },
      deadLetter: { role: 'finance-ops' },
    },
  },
  planCaps: {
    '*':          { tools: { delete_rows: { calls: 5, measure: 500 }, send_email: { calls: 3, measure: 100 },
                             deploy_service: { calls: 2 }, write_file: { calls: 50, measure: 200 } },
                    maxExpiresInSeconds: 3600 },
    'ops-agent':  { tools: { deploy_service: { calls: 10 }, delete_rows: { calls: 20, measure: 5_000 } },
                    maxExpiresInSeconds: 14_400, aboveCapPerDay: 10 },
  },
  rollingCaps: [
    { id: 'email.daily', tools: ['send_email'], windowSeconds: 86_400, measure: 2_000 },
    { id: 'deploys.hourly', tools: ['deploy_service'], windowSeconds: 3_600, calls: 6 },
  ],
  admission: { perRole: { 'batch-runner': { openPlans: 128, perMinute: 240 } } },
}
```

## Validation (startup refuses, with a message naming the path)

1. Unknown keys anywhere; `version` other than 1; any `Object.prototype` name as a tool, role or rule ID (own-property, null-prototype maps).
2. A rule for a tool that doesn't exist, or a role name not in `roles`.
3. `hold` without `effect`; `hold` on a tool with a target that can't be shown in full (VW-3).
4. `target.pattern` or `hold.targetPattern` that fails to compile; `canonicalise` with duplicates or an unknown step; `sensitive` without `target`.
5. An approver, dead-letter or override role that is cross-tenant or unknown (AP-15).
6. `planCaps` naming a tool with `needsPlan: false`, a tool forbidden to that role, or `measure` for a tool without one; a rolling cap with `measure` over tools of different units; negative, non-integer or unsafe numbers.
7. A user tool schema that declares `plan_handle` or `hold_id` (ADR-003 §2; implemented in 18-07).
8. `denyIf.id` longer than 64 bytes or repeated; more than 16 rules per tool.
9. In enforce mode: any tool without an entry (D-18-23); no keys configured; the in-memory store outside tests (D-18-07).

## Hashing now, sealing later

- **Phase 18:** after validation the rulebook is normalised (defaults filled in, keys sorted, arrays kept in order) and serialised as canonical JSON. `policyHash = sha384:<base64url>` over those bytes (`Digest`, ADR-004 dec. 9). Plans, holds and evidence records carry it; a change invalidates plans (`policy_changed`) and pending holds re-check (`rules_changed`).
- **Phase 19:** the same canonical bytes go into the deployment manifest and are loaded by hash; a mismatch refuses startup. The shape doesn't change.

## Board decisions (2026-12-07)

1. **Every tool needs an entry in enforce mode.** Startup refuses otherwise (fail closed); `{ needsPlan: false }` is the one-line entry for harmless tools. (D-18-23)
2. **Plan caps:** a default `'*'` table plus optional per-role tables, as drafted. (D-18-24)
3. **Hard rules are declarative only:** `forbiddenFor` and `denyIf` with five operators. Anything richer goes in a `RiskEngine`. (D-18-25)
4. **One approval threshold per tool,** applied to the single call or to the same-target cumulative sum in the window. (D-18-26)
5. **Generic, not payments.** `amount` is renamed `measure` everywhere (`{ arg, unit }`, unit a free label); plan and rolling caps use `calls` and optional `measure`; one measure per tool (multi-unit tools are out of v2.0). The example covers several kinds of tool with at most one money example. (D-18-27)
