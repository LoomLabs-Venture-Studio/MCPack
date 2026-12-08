# Phase 18: `rulebook` config

**Status:** SIGNED OFF (board, 2026-12-07), with **board-approved genericity additions (2026-12-07)** from the genericity review (gaps G1–G11). The five sign-off decisions are D-18-23 to D-18-27; the additions are D-18-29; the second plan check's clarifications are CTO decisions D-18-32 to D-18-36 in `18-CONTEXT.md`. Plan 18-04 is the recorded checkpoint.

## What it is

`rulebook` is a key in the MCPack config (build, wrap and proxy modes). It says, per tool, what needs a plan, what gets held, who approves and what limits apply. It is for any tool from any product: databases, email, deploys, source control, files, calendars, payments. Roles stay in `roles`; the rulebook refers to role names. Everything is declarative data (pointers and regexes included), so it is hashed now and sealed in Phase 19. Content-driven risk (SQL text, shell commands, message bodies) belongs in a `RiskEngine`: a regex `denyIf` is a speed bump, not a parser.

A **measure** is what a tool's size is counted in: rows, recipients, MB, USD cents. One measure per tool. **The gate reads it from the arguments** (a value, an array's length, or a string's byte size), never from a count the agent reports about itself. Durations are seconds.

## Type

```ts
/** RFC 6901 JSON Pointer into the canonical arguments, e.g. '/to', '/fields/email'. A bare name 'x' means '/x'. */
export type ArgPath = string;

type CanonicaliseStep = 'trim' | 'nfkc' | 'casefold' | 'digitsOnly' | 'stripLeadingZeros' | 'posixPath';

/**
 * Shared by denyIf and hold.when. On an array pointer with of:'value', the condition holds if ANY element matches.
 * An argument that is (part of) the tool's target is seen in its CANONICAL form (D-18-32).
 * A missing pointer makes every operator false except 'exists' (false) and 'notExists' (true) (D-18-34).
 */
export interface Condition {
  readonly id: string;                                   // ≤ 64 bytes, unique per tool
  readonly arg: ArgPath;
  readonly of?: 'value' | 'length' | 'bytes';           // length: array items / string code points; default value
  readonly op: 'gt' | 'lt' | 'eq' | 'in' | 'notIn' | 'matches' | 'notMatches' | 'exists' | 'notExists';
  readonly value?: number | string | boolean | readonly (number | string)[];   // absent only for exists/notExists
  readonly canonicalise?: readonly CanonicaliseStep[];   // for a non-target argument; same fixed order
}

export interface Rulebook {
  readonly version: 1;
  /** In enforce mode EVERY tool must have an entry; `{ needsPlan: false }` for harmless tools. */
  readonly tools: Readonly<Record<string, ToolRule>>;
  /**
   * Automatic-approval caps for plans: '*' is the default table, other keys are role names. Secret.
   * A role table overrides '*' per tool; a tool missing from the role table falls back to '*';
   * a tool in neither is always plan-held (D-18-33).
   */
  readonly planCaps: Readonly<Record<string, PlanCaps>>;
  /** Who approves a plan hold for a tool without its own `hold` block. Required. Per-role override in PlanCaps. */
  readonly planApproverRole: string;
  readonly rollingCaps?: readonly RollingCap[];
  readonly admission?: AdmissionLimits & { readonly perRole?: Readonly<Record<string, Partial<AdmissionLimits>>> };
}

export interface ToolRule {
  readonly needsPlan: boolean;
  readonly effect?: string;                              // fixed approver label, e.g. "deploy"
  /** A call whose measure argument is absent is refused (generic refusal, D-18-34). */
  readonly measure?: { readonly arg: ArgPath; readonly of?: 'value' | 'length' | 'bytes'; readonly unit: string };
  readonly target?: {
    /** A list is a composite target: stored and hashed as a canonical JSON array of parts; shown labelled per part (`repo: x`, `branch: y`). */
    readonly arg: ArgPath | readonly ArgPath[];
    readonly each?: boolean;                             // arg is an array: every element is a target (not with a composite)
    /** Steps always run in the fixed order trim, nfkc, casefold, digitsOnly, stripLeadingZeros, posixPath, whatever the listed order. Per part for a composite. */
    readonly canonicalise: readonly CanonicaliseStep[];
    readonly capture?: string;                           // regex with exactly one group, applied after canonicalise; must match the whole value, like pattern (R1-A-4; not with a composite)
    readonly pattern: string | readonly string[];        // full match; a list (one per part) exactly when arg is a list
    readonly sensitive?: boolean;                        // plans naming this tool must name targets
    /**
     * A raw value that differs from its canonical form (D-18-38, board 2026-12-07):
     * 'refuse' (default) gives the generic refusal, so the gate checks exactly what the tool gets;
     * 'forward' sends the canonical value to the tool instead (for example emails, paths).
     * With `capture`, the comparison is on the whole value before capture.
     */
    readonly onVariant?: 'refuse' | 'forward';
  };
  readonly hold?: {
    /** Hold when the measure (or 1 per call without one), alone or plus this person's usage in the window, exceeds it. 0 = always hold. Optional. */
    readonly approvalThreshold?: number;
    readonly windowSeconds?: number;                     // default 86400
    readonly when?: readonly Condition[];                // any match holds (OR with the threshold); at most 16
    readonly approverRole: string;
    readonly alsoApprovedBy?: readonly string[];
  };
  readonly forbiddenFor?: readonly string[];             // static hard rule (stage 4)
  readonly denyIf?: readonly Condition[];                // argument hard rules (stage 7), generic refusal; at most 16
  /** 'none' = a read: an error or timeout is `failed`, never a dead letter. 'retryable' = safe to re-dispatch. Default 'once'. */
  readonly sideEffects?: 'none' | 'retryable' | 'once';
  readonly deadLetter?: { readonly role: string; readonly overrideRole?: string; readonly retentionDays?: number };
  readonly handlerTimeoutMs?: number;                    // default 30000
}

export interface PlanCaps {
  readonly tools: Readonly<Record<string, { readonly calls: number; readonly measure?: number }>>;  // unlisted tool: always held
  readonly maxExpiresInSeconds: number;
  readonly aboveCapPerDay?: number;                      // default 3 (FU-16)
  readonly planApproverRole?: string;                    // overrides the top-level planApproverRole for this role
}

export interface RollingCap {
  readonly id: string;
  readonly tools: readonly string[];                     // with `measure`, all must share one unit
  readonly windowSeconds: number;
  readonly calls?: number;
  readonly measure?: number;
  readonly roles?: readonly string[];
}

export interface AdmissionLimits {
  readonly openPlans: number; readonly pendingHolds: number; readonly perMinute: number;
  readonly burst: number; readonly deploymentWide: number;          // 32, 32, 60, 20, 10000
}
```

**`declare_intent` on the wire (G1):** limits are per tool, never shared across tools with different units:
`limits?: { [tool]: { max_calls?: number; max_measure?: number } }`. In `targets`, a composite target's value is a `string[]` (one per part), never a joined string. `PlanView.limits/used` and the approved `PlanResult` are per tool too. (ADR-004 change, logged for Phase 20.)

**Cumulative usage window (G8):** keyed by (person, tool, canonical target); one entry per element for an `each` target; (person, tool) for a tool without a target.

**Size limits (G10):** a held call's canonical request must fit 8 KiB (`heldRequestBytes`); a larger one is denied, not held (evidence fact `hold.request_too_large`). A held call's result over 8 KiB (`heldResultBytes`) is truncated for the check-back. A configurable limit comes with the Phase 19 journal. Validation warns when a holdable tool has an unbounded string argument.

## Example: one server, several kinds of tool

```ts
rulebook: {
  version: 1,
  tools: {
    search_docs: { needsPlan: false },
    export_customers: {                                  // a read that must be approved
      needsPlan: true, effect: 'export data', sideEffects: 'none',
      hold: { approvalThreshold: 0, approverRole: 'data-owner' },   // threshold 0 = always hold
    },
    delete_rows: {
      needsPlan: true, effect: 'delete rows',
      measure: { arg: '/limit', unit: 'rows' },
      target: { arg: '/table', canonicalise: ['trim', 'casefold'], pattern: '^[a-z_][a-z0-9_]{0,62}$', sensitive: true },
      hold: { approvalThreshold: 1_000, when: [{ id: 'rows.no_where', arg: '/where', op: 'notExists' },
                     { id: 'rows.empty_where', arg: '/where', op: 'matches', value: '^\\s*$' }],
              approverRole: 'data-owner' },
      denyIf: [{ id: 'rows.system_table', arg: '/table', op: 'matches', value: '^(pg_|sys_)' }],
      deadLetter: { role: 'dba' },
    },
    send_email: {
      needsPlan: true, effect: 'send email',
      measure: { arg: '/to', of: 'length', unit: 'recipients' },          // counted by the gate
      target: { arg: '/to', each: true, canonicalise: ['trim', 'nfkc', 'casefold'],
                capture: '[a-z0-9._%+-]*@([a-z0-9.-]+)', pattern: '^[a-z0-9.-]{1,253}$',
                onVariant: 'forward' },   // target = recipient domain (whole-value capture, R1-A-4); `Bob@Example.com` is sent as `bob@example.com` (D-18-38)
      hold: { approvalThreshold: 50, when: [{ id: 'email.external', arg: '/to', op: 'notMatches', value: '@example\\.com$' }],
              approverRole: 'comms-lead' },
      denyIf: [{ id: 'email.too_many', arg: '/to', of: 'length', op: 'gt', value: 500 }],
    },
    push: {
      needsPlan: true, effect: 'git push',
      target: { arg: ['/repo', '/branch'], canonicalise: ['trim', 'casefold'], pattern: ['^[a-z0-9._-]+/[a-z0-9._-]+$', '^[a-z0-9._/-]+$'] },
      hold: { when: [{ id: 'push.force', arg: '/force', op: 'eq', value: true },
                     { id: 'push.main', arg: '/branch', op: 'in', value: ['main', 'master'] }],   // sees the canonical branch: ' MAIN' holds
              approverRole: 'maintainer' },
      sideEffects: 'retryable',
    },
    deploy_service: {
      needsPlan: true, effect: 'deploy',                                     // calls only
      target: { arg: ['/service', '/env'], canonicalise: ['trim', 'casefold'], pattern: ['^[a-z0-9-]+$', '^(dev|staging|prod)$'], sensitive: true },
      hold: { when: [{ id: 'deploy.prod', arg: '/env', op: 'eq', value: 'prod' }], approverRole: 'release-manager' },   // 'Prod' holds too
      denyIf: [{ id: 'deploy.foreign_image', arg: '/image', op: 'notMatches', value: '^registry\\.internal/' }],
      forbiddenFor: ['support-bot'],
      deadLetter: { role: 'sre', overrideRole: 'release-manager' },
    },
    delete_path: {
      needsPlan: true, effect: 'delete files',
      target: { arg: '/path', canonicalise: ['trim', 'posixPath'], pattern: '^/workspace/.+' },
      hold: { when: [{ id: 'path.recursive', arg: '/recursive', op: 'eq', value: true }], approverRole: 'maintainer' },
    },
    write_file: {                                        // no hold block: plan holds go to planApproverRole
      needsPlan: true, effect: 'write file',
      measure: { arg: '/content', of: 'bytes', unit: 'bytes' },
      target: { arg: '/path', canonicalise: ['trim', 'posixPath'], pattern: '^/workspace/.+' },
    },
    update_contact: {
      needsPlan: true, effect: 'update contact',
      target: { arg: '/id', canonicalise: ['trim'], pattern: '^c_[0-9a-z]{6,32}$' },
      hold: { when: [{ id: 'contact.owner', arg: '/fields/owner', op: 'exists' }], approverRole: 'sales-ops' },
    },
    issue_credit: {                                                          // the one money example
      needsPlan: true, effect: 'credit',
      measure: { arg: '/amount_cents', unit: 'USD cents' },
      target: { arg: '/account_id', canonicalise: ['trim', 'casefold'], pattern: '^acct_[a-z0-9]{8,32}$', sensitive: true },
      hold: { approvalThreshold: 50_000, approverRole: 'finance-approver' },
      deadLetter: { role: 'finance-ops' },
    },
  },
  planApproverRole: 'platform-lead',
  planCaps: {
    '*':         { tools: { delete_rows: { calls: 5, measure: 500 }, send_email: { calls: 3, measure: 20 },
                            push: { calls: 5 }, deploy_service: { calls: 2 }, write_file: { calls: 50, measure: 5_000_000 } },
                   maxExpiresInSeconds: 3600 },
    'ops-agent': { tools: { deploy_service: { calls: 10 }, delete_rows: { calls: 20, measure: 5_000 } },
                   maxExpiresInSeconds: 14_400, aboveCapPerDay: 10, planApproverRole: 'ops-lead' },   // other tools fall back to '*'
  },
  rollingCaps: [
    { id: 'email.daily', tools: ['send_email'], windowSeconds: 86_400, measure: 2_000 },
    { id: 'deploys.hourly', tools: ['deploy_service'], windowSeconds: 3_600, calls: 6 },
  ],
}
```

## Validation (startup refuses, with a message naming the path)

1. Unknown keys anywhere; `version` other than 1; any `Object.prototype` name as a tool, role or rule ID.
2. A rule for a tool that doesn't exist; a role name not in `roles`.
3. An `ArgPath` that doesn't resolve in the tool's `inputSchema`; `each` on a non-array; `of: 'length'` on a non-array, non-string; `of: 'bytes'` on a non-string; a condition value whose type doesn't fit the argument's schema type (`eq true` on a string, `matches` on a number).
4. `hold` without `effect`, or with neither `approvalThreshold` nor `when`; a target that can't be shown in full (VW-3).
5. A `pattern`, `capture` or `matches`/`notMatches` value that fails to compile; `capture` without exactly one group; `canonicalise` with duplicates or an unknown step; `sensitive` without `target`; a composite target whose `pattern` isn't a list of the same length (a single string with a list `arg` is refused); `capture` or `each` on a composite target.
6. A `Condition` whose `value` type doesn't fit its `op` (`exists`/`notExists` take none; `in`/`notIn` take a list; `gt`/`lt` a number); more than 16 conditions in `denyIf` or `when`; IDs over 64 bytes or repeated.
7. An approver, dead-letter or override role that is cross-tenant or unknown (AP-15); `deadLetter` on a `sideEffects: 'none'` tool.
8. No `planApproverRole` (a plan hold would have no approver); `planCaps` naming a tool with `needsPlan: false`, a tool forbidden to that role, or `measure` for a tool without one; a rolling cap mixing units; negative, non-integer or unsafe numbers.
9. A user tool schema declaring `plan_handle` or `hold_id` (implemented in 18-07).
10. In enforce mode: any tool without an entry; no keys; the in-memory store outside tests.
11. Warnings (not refusals): a holdable tool with an unbounded string argument (8 KiB held-request limit); a measure argument that isn't `required` in the schema (a call without it is refused); an `eq`/`in`/`matches` condition on an argument a target canonicalises (it sees the canonical value).

## Hashing now, sealing later

- **Phase 18:** normalise (defaults filled, bare names turned into pointers, `canonicalise` lists put in the fixed order, keys sorted, other arrays in order), serialise as canonical JSON, `policyHash = sha384:<base64url>`. A change invalidates plans (`policy_changed`) and pending holds re-check (`rules_changed`).
- **Phase 19:** the same bytes go into the deployment manifest and load by hash; a mismatch refuses startup.

## Board decisions (2026-12-07)

1. **Every tool needs an entry in enforce mode;** `{ needsPlan: false }` for harmless tools. (D-18-23)
2. **Plan caps:** a default `'*'` table plus optional per-role tables. (D-18-24)
3. **Declarative hard rules only** (`forbiddenFor`, `denyIf`; the operator set is in `Condition`); anything richer in a `RiskEngine`. (D-18-25)
4. **One approval threshold per tool,** for the single call or the cumulative usage in the window. (D-18-26)
5. **Generic, not payments:** `measure` (`{ arg, of?, unit }`), one per tool. (D-18-27)

**Board-approved additions (genericity review, 2026-12-07; D-18-29):** per-tool plan limits on the wire (G1); `ArgPath` pointers and `measure.of` value/length/bytes (G2); `target.each` (G3); `target.capture` (G4); composite `target.arg` with a per-part `pattern` list (G5, D-18-35); shared `Condition` for `denyIf` and `hold.when`, `hold.targetPattern` removed, `approvalThreshold` optional (G6); boolean values, `notIn`/`notMatches`/`exists`, any-element match (G7); usage window without a target (G8); `posixPath` step (G9); documented 8 KiB held-request limit and held-result truncation (G10); `sideEffects` replacing `effectFreeOnError` (G11). Deferred: several measures per call (G12), measures known only after the run (G14). RiskEngine/docs: content-driven risk (G13), irreversible effects whose upstream ignores the idempotency key (G15).

**CTO decisions after the second plan check (2026-12-07; D-18-32 to D-18-36):** conditions see canonical target values and may declare `canonicalise` (D-18-32); role cap tables fall back to `'*'` per tool and `planApproverRole` is required (D-18-33); absent pointers and `notExists`, missing measure refused (D-18-34); composite targets with per-part patterns, stored as JSON arrays, shown labelled (D-18-35); the in-memory guard is "enforce + rulebook + memory store" (D-18-36).
