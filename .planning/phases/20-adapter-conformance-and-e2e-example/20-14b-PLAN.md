---
phase: 20-adapter-conformance-and-e2e-example
plan: 14b
type: execute
wave: 4
depends_on: [20-14a]
files_modified:
  - src/contracts.ts
  - src/state/store.ts
  - src/crypto/digest.ts
  - src/engine/risk-engine.ts
  - src/evidence/sink.ts
  - src/holds/hold-store.ts
  - src/approvals/dead-letter.ts
  - src/approvals/rule-ar.ts
  - src/types.ts
  - src/index.ts
  - test/contracts.test.ts
  - test/types.test.ts
autonomous: true
board_checkpoint: "Stop if moving a type would change its shape, a public export's name, or any emitted JavaScript other than import paths; or if a [PUBLIC, STABLE] type in the signed draft can't be placed in src/contracts.ts."
requirements:
  - REQ-v2-adr004-v1
must_haves:
  truths:
    - "The [PUBLIC, STABLE] adapter types of draft §2 and the public evidence and hash types they use are declared once, in src/contracts.ts; their old modules re-export them, so no import elsewhere has to change (S1)"
    - "The duplicates are gone: HashAlg, Digest and KeyedDigest once; Outcome once; the stored execution type no longer shares the public ExecutionRecord's name"
    - "src/index.ts exports the same names with the same shapes; the built .d.ts of every public type is unchanged apart from where it is declared"
    - "Stale comments are fixed: RESERVED_ARGS (contracts.ts:92), PERSISTED_LIMITS' engine sentence (rule 6 truncation), AnalyticsEvent (carry 12), the self-approval wording (§8.4)"
---

<objective>
S1, the contract move: one place for the types adapter authors implement, so ADR-004 v1's code block (20-15b) can be checked against one file. Builds the signed draft (f011bf3) §1.2 ("`src/contracts.ts` stays the source of truth for the types"), §2 (the types each section names), §8.3 (`HashAlg` keeps three methods for reading) and §8.4 (the code comments); carry 12's `AnalyticsEvent` comment.

The outline's 20-14 is split here and in 20-14a (the rename).

**Size.** Ten source files, beyond the usual count. Most changes are moves and re-exports with no behaviour; the build's emitted JavaScript must not change apart from import paths.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§1.2, §2.1–§2.4, §4, §8.3, §8.4)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-RESEARCH.md (§4.3 "Code facts", S1 in §5)

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `refactor(20-14b): ...`.

**Timeouts.** No timing tests here.

**Test first.** Before moving anything, save the built `dist/**/*.d.ts` of the public entry and `dist/**/*.js` (`npm run build`, copy them aside outside the repo). After the move, diff: only declaration sites and import paths may differ.

**Latency.** No behaviour changes. CI's `latency` job on PR #9 runs as for every merge.

**Merge order.** The last code plan. Rebase on 20-14a.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The move and the duplicates</name>
  <files>src/contracts.ts, src/state/store.ts, src/crypto/digest.ts, src/engine/risk-engine.ts, src/evidence/sink.ts, src/holds/hold-store.ts, src/approvals/dead-letter.ts, src/index.ts, test/contracts.test.ts, test/types.test.ts</files>
  <read_first>
    - Draft §2.1 ("The types are unchanged from the code (`src/engine/risk-engine.ts:21-145`): `Outcome`, `Severity`, `RuleHit`, `Limits`, `Decision`, `PlanView`, `CallContext`, `PlanRequest`, `PlanContext` and `RiskEngine`"), §2.2 (`EvidenceSink`, `src/evidence/sink.ts:101-106`), §2.3 (`CheckpointStore`, `:67-78`), §2.4 (`Checkpoint`, `:41-56`), §4 (the evidence records)
    - `src/state/store.ts:16-250` (hash types, `HashSetting`, the evidence union), `src/crypto/digest.ts:20-27`
    - `src/approvals/dead-letter.ts:75`, `:102-120` and `src/holds/hold-store.ts:236-250` (the two `ExecutionRecord`s)
    - `test/contracts.test.ts` (it allows only exported types and `as const` constants, and no other statement, in `src/contracts.ts`)
  </read_first>
  <action>
    1. Move into `src/contracts.ts`, word for word with their JSDoc: the §2.1 engine types; `EvidenceSink`, `CheckpointStore`, `Checkpoint`; and the public types they use: `HASH_ALGS` (an `as const` constant), `HashAlg`, `Digest`, `KeyedDigest`, `HashSetting`, and the evidence union with its member types (everything `src/index.ts` exports from `store.ts`). `src/contracts.ts` keeps no imports and no runtime logic, as its test requires.
    2. The old modules keep their exports as `export type { … } from '../contracts.js'` (and `export { HASH_ALGS }`), so other files' imports don't change.
    3. **Duplicates.** `HashAlg`, `Digest` and `KeyedDigest` once (`digest.ts` and `store.ts` re-export); `Outcome` once. The two `ExecutionRecord`s have different shapes: the public one (`dead-letter.ts`, exported from `src/index.ts`) keeps the name; the stored one in `hold-store.ts` is renamed (for example `StoredExecution`, the name `dead-letter.ts:75` already uses for it).
    4. **The test.** Every moved declaration joins `PHASE_20_PENDING` (20-05a's map) with a check that it is exported, a type or `as const` constant, and declared nowhere else in `src/` (parse `src/**/*.ts` for a declaration of the same name). 20-15b replaces the map with the word-for-word check against `docs/contracts.md`.
    5. `test/types.test.ts`: a type-level test that each public name from `src/index.ts` is the same type as before the move (assignability both ways for a few shapes).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/contracts.test.ts test/types.test.ts && npm run test:coverage</automated>
  </verify>
  <acceptance_criteria>
    - The diff of `dist/` against the saved copy shows only moved declarations and import paths.
    - `grep -rn "export type HashAlg\|export type Outcome\|export interface ExecutionRecord" src` shows one declaration each (re-exports aside).
    - The full suite passes; coverage ≥ 99% statements.
  </acceptance_criteria>
  <done>The adapter contract has one source file.</done>
</task>

<task type="auto">
  <name>Task 2: The stale comments</name>
  <files>src/contracts.ts, src/types.ts, src/approvals/rule-ar.ts, src/state/store.ts, test/contracts.test.ts</files>
  <read_first>
    - Draft §8.4 (the new wording), §2.1 rule 6 (truncation, not an engine error)
    - `src/contracts.ts:92` (names `RESERVED_ARGS`; the constant is `RESERVED_ARGUMENTS`, `src/canonical.ts:84`), `:95-101` (PERSISTED_LIMITS' comment: "Engine output over the rule or score caps is an engine error")
    - `src/types.ts:660-680` (`AnalyticsEvent`'s comment, carry 12)
    - `src/approvals/rule-ar.ts:178`, `:227`, `:260`; the `selfApproval` comment (now in `src/contracts.ts`, from `store.ts:89`)
  </read_first>
  <action>
    1. `RESERVED_TOOLS`' comment names `RESERVED_ARGUMENTS` and where it lives.
    2. `PERSISTED_LIMITS`' comment: engine output over the rule or score caps is cut to the caps, critical rules kept, with one operator line per engine version (§2.1 rule 6); and the identity limits 20-07a added are named.
    3. `AnalyticsEvent`'s comment says what the events are now (read from evidence records when there is a journal, as `docs/analytics.md:169` says), replacing the stale text.
    4. **§8.4.** Remove "the rulebook allowed" from the `selfApproval` comment and from `rule-ar.ts:178`, `:227` and `:260`. The new wording: "`selfApproval` is always `false` in 2.0. Self-approval is refused (ADR-003 §5.2); the field stays so a later release can record an allowed one." `selfApprovalRoles` stays internal; say in its comment that it is off by default and not configurable.
    5. Each changed `src/contracts.ts` declaration is in `PHASE_20_PENDING`.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npx vitest run test/contracts.test.ts && ! grep -rn "rulebook allow" src && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - No comment in `src/` says the rulebook allows self-approval, names `RESERVED_ARGS`, or calls engine output over the caps an error.
  </acceptance_criteria>
  <done>The comments say what the code does.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-14b-01 | Tampering | A moved type changes shape silently, breaking adapters | mitigate | The `dist/` diff and the type-level test |
| T-20-14b-02 | Repudiation | Comments promise self-approval the code refuses | mitigate | §8.4's wording |
</threat_model>

<success_criteria>
S1 is built; `src/contracts.ts` is the one source for ADR-004 v1's code block (20-15b).
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-14b-SUMMARY.md`, with the list of moved declarations.
</output>
