# Phase 18: `rulebook` config — draft for board sign-off

**Status:** DRAFT (CTO, 2026-12-07). Plan 18-04 records the board's answer. No plan that implements or depends on this shape (18-06 onward) runs before sign-off (D-18-04).

## What it is

`rulebook` is a new key in the existing MCPack config (build, wrap and proxy modes). It says, per tool, what needs a plan, what gets held, who approves, and what limits apply. Roles (`roles`, the v2 `inherits`/`tools` format from Phase 17) stay where they are; the rulebook refers to role names but does not define them. Everything is declarative data so it can be hashed now and sealed in Phase 19. Code-level policy goes through a `RiskEngine`, not the rulebook.

Amounts are integers in minor units (cents). Durations are seconds.

## Type

```ts
export interface Rulebook {
  readonly version: 1;
  /** Per tool. A tool with no entry needs no plan and is never held (role checks still apply). */
  readonly tools: Readonly<Record<string, ToolRule>>;
  /** Automatic-approval caps for plans, per role; '*' is the default. Secret: never on the wire. */
  readonly planCaps: Readonly<Record<string, PlanCaps>>;
  /** Per-person rolling caps across all plans and OAuth clients. */
  readonly rollingCaps?: readonly RollingCap[];
  /** Admission limits (ADR-003 §3). Omitted fields use the ADR defaults. */
  readonly admission?: AdmissionLimits & { readonly perRole?: Readonly<Record<string, Partial<AdmissionLimits>>> };
}

export interface ToolRule {
  readonly needsPlan: boolean;
  /** Fixed label the approver sees, e.g. "refund". Required if the tool can be held. */
  readonly effect?: string;
  readonly amount?: { readonly arg: string; readonly unit: string };   // unit is a label, e.g. "USD cents"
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
    /** Hold when the call's amount, alone or plus this person's charge on the same target in the window, exceeds this. */
    readonly approvalThreshold: number;
    readonly windowSeconds?: number;            // default 86400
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
  readonly tools: Readonly<Record<string, { readonly calls: number; readonly amount?: number }>>;
  readonly maxExpiresInSeconds: number;
  readonly aboveCapPerDay?: number;              // default 3 (FU-16)
}

export interface RollingCap {
  readonly id: string;
  readonly tools: readonly string[];
  readonly windowSeconds: number;
  readonly calls?: number;
  readonly amount?: number;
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

## Example: a payments server

```ts
rulebook: {
  version: 1,
  tools: {
    list_invoices:  { needsPlan: false },
    create_refund: {
      needsPlan: true,
      effect: 'refund',
      amount: { arg: 'amount', unit: 'USD cents' },
      target: { arg: 'invoice_id', canonicalise: ['trim', 'nfkc', 'casefold', 'stripLeadingZeros'],
                pattern: '^inv-[0-9]{1,12}$', sensitive: true },
      hold: { approvalThreshold: 50_000, approverRole: 'finance-approver', alsoApprovedBy: ['finance-lead'] },
      forbiddenFor: ['readonly-agent'],
      denyIf: [{ id: 'refund.too_large', arg: 'amount', op: 'gt', value: 500_000 }],
      deadLetter: { role: 'finance-ops', overrideRole: 'finance-lead' },
    },
    create_payout: {
      needsPlan: true,
      effect: 'payout',
      amount: { arg: 'amount', unit: 'USD cents' },
      target: { arg: 'destination', canonicalise: ['trim', 'casefold'], pattern: '^acct_[a-z0-9]{8,32}$', sensitive: true },
      hold: { approvalThreshold: 0, approverRole: 'finance-lead' },   // every payout is held
      deadLetter: { role: 'finance-ops' },
    },
    send_receipt: { needsPlan: true, effect: 'email', effectFreeOnError: true },
  },
  planCaps: {
    '*':           { tools: { create_refund: { calls: 5, amount: 20_000 }, send_receipt: { calls: 20 } }, maxExpiresInSeconds: 3600 },
    'support-bot': { tools: { create_refund: { calls: 20, amount: 100_000 }, send_receipt: { calls: 100 } },
                     maxExpiresInSeconds: 14_400, aboveCapPerDay: 10 },
  },
  rollingCaps: [
    { id: 'refunds.daily', tools: ['create_refund'], windowSeconds: 86_400, amount: 250_000, calls: 50 },
  ],
  admission: { perRole: { 'batch-runner': { openPlans: 128, perMinute: 240 } } },
}
```

## Validation (startup refuses, with a message naming the path)

1. Unknown keys anywhere; `version` other than 1; any `Object.prototype` name as a tool, role or rule ID (own-property, null-prototype maps).
2. A tool rule for a tool that does not exist, or a role name not in `roles`.
3. `hold` without `effect`, without `amount`, or (for a tool with a target) a target that can't be shown in full (VW-3).
4. `target.pattern` that fails to compile, or `canonicalise` with duplicates or an unknown step; `sensitive` without `target`.
5. An approver, dead-letter or override role that is cross-tenant or unknown (AP-15).
6. `planCaps` naming a tool whose rule has `needsPlan: false`, or a tool forbidden to that role; negative or non-integer numbers anywhere; numbers above `Number.MAX_SAFE_INTEGER`.
7. A user tool schema that declares `plan_handle` or `hold_id` (ADR-003 §2).
8. `denyIf.id` longer than 64 bytes or repeated; more than 16 rules per tool.
9. In enforce mode with any `needsPlan` tool: no keys configured, or the in-memory store outside tests (D-18-07).

## Hashing now, sealing later

- **Phase 18:** after validation the rulebook is normalised (defaults filled in, keys sorted, arrays kept in order) and serialised as canonical JSON. `policyHash = sha384:<base64url>` over those bytes (`Digest`, ADR-004 dec. 9). Every plan, hold and evidence record carries it; a change invalidates plans (`policy_changed`) and pending holds re-check (`rules_changed`).
- **Phase 19:** the same canonical bytes are written to the deployment manifest and loaded by hash; a mismatch refuses startup. The shape does not change.

## Questions for the board

1. **Caps per role with a `'*'` default** (as above), or one global cap table with per-role overrides only for `aboveCapPerDay` and admission?
2. **Declarative hard rules only.** `forbiddenFor` and `denyIf` with five operators, nothing code-valued, so the rulebook stays hashable; anything richer goes in a `RiskEngine`. Accept?
3. **One approval threshold per tool** covers both the single call and the cumulative same-target sum (ADR-003 §3a reads this way). Do you want two separate numbers instead?
4. **Amounts in one unit per tool** (integer minor units with a label). Multi-currency tools are out of v2.0 scope; accept?
5. **Tools with no rulebook entry need no plan and are never held.** The alternative is to require an entry for every tool in enforce mode (safer, more config). Which default?
