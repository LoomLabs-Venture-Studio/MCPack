---
phase: 20-adapter-conformance-and-e2e-example
plan: 07b
type: execute
wave: 2
depends_on: [20-07a]
files_modified:
  - src/identity/resolver.ts
  - src/gate.ts
  - src/approvals/queue.ts
  - src/approvals/dead-letter.ts
  - src/approver/listener.ts
  - src/events/verify.ts
  - CHANGELOG.md
  - test/identity-limits.test.ts
  - test/gate.test.ts
  - test/approval.test.ts
  - test/dead-letter.test.ts
  - test/approver-api.test.ts
  - test/hold-events.test.ts
autonomous: true
board_checkpoint: "Stop if a signed refusal behaviour, operator line, the removal-floor rule or the pruning rule (draft §7, §7.1) would change; if verifyHoldWebhook's signature would need to change; or if CI's latency job on PR #9 misses a CI ceiling after the merge."
requirements: []
must_haves:
  truths:
    - "Every entry point for a principal from outside (createGate, handle.approvals, the approver endpoint) uses 20-07a's check and only the returned copy"
    - "After entry, isUsablePrincipal means 'made or admitted by MCPack' (the WeakSet), so a principal that skipped the check is never used"
    - "A principal over a limit is refused as an unusable principal is today, never cut down; the createGate and handle.approvals operator lines are printed once per process per source"
    - "verifyHoldWebhook refuses as stale a delivery whose until is at or below the highest until it has removed from that seen map, kept in a WeakMap keyed by the map (§7.1, B-20-8)"
---

<objective>
The second half of the outline's 20-07: the remaining entry points for principals from outside, and the webhook verifier's replay memory after a backward clock step (carry 7).

Builds from the signed draft (f011bf3):
- §7, "Principals from outside", for `createGate`, `handle.approvals` and the approver endpoint;
- §7's refusal table rows for `handle.approvals` and `createGate`, and the second operator line for those two sources;
- §7.1, the removal floor and the pruning rule;
- B-20-4 (the rest) and B-20-8.

It also closes carry 14's "`isUsablePrincipal` checking lone surrogates for principals handed to `createGate` directly".
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§7, §7.1, §10 B-20-4 and B-20-8)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-07a-SUMMARY.md (the `admitPrincipal` API)

Line references are to `feat/20-conformance-e2e` at 576920b.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-07b): ...` / `test(20-07b): ...`.

**Timeouts.** Only a test whose subject is a timeout gets a short timeout. Webhook tests step the receiver's clock through `options.now`; none sleeps, and none reads `Date.now()`.

**Test first.** Write each refusal and replay test first, and commit it failing.

**Latency (call path).** `callTool` now admits its principal at entry. A principal MCPack made takes the `WeakSet` path, which is one lookup. Engineers don't run the latency harness locally. The gate is CI's `latency` job on PR #9 after the merge, both steps. `ph2-timing` must stay PASS.

**Merge order.** Rebase on 20-07a. `src/gate.ts`: after 20-05a and 20-06, before 20-10 and 20-14a.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The other entry points</name>
  <files>src/identity/resolver.ts, src/gate.ts, src/approvals/queue.ts, src/approvals/dead-letter.ts, src/approver/listener.ts, CHANGELOG.md, test/identity-limits.test.ts, test/gate.test.ts, test/approval.test.ts, test/dead-letter.test.ts, test/approver-api.test.ts</files>
  <read_first>
    - Draft §7: "Principals from outside", "The cache", the refusal table, "Operator lines"
    - `src/gate.ts`: the entry points that take a principal: `callTool` (:1140; its check at :1152), `declareIntent` (:1136), `call_tool` (:1167), `scanRefused` (:1315, as 20-06 changed it). `listTools()` takes no principal (`:352`, `:611`).
    - `src/approvals/queue.ts:339`, `:591`, `:711`, `:724`; `src/approvals/dead-letter.ts:521`, `:530`, `:625`, `:725`; `src/approvals/rule-ar.ts:218`
    - `src/approver/listener.ts:468-478` (the developer approver and the resolver's result)
    - `src/identity/resolver.ts:215-231` (`isUsablePrincipal`)
  </read_first>
  <action>
    1. **Admit at entry.** Where a principal enters from outside, call 20-07a's `admitPrincipal` once and use only its result:
       - `createGate`'s public methods that take a principal (`callTool`, `declareIntent`, `scanRefused`);
       - `handle.approvals`' methods (`list`, `get`, `decide`, `deadLetters`, `deadLetter`, `act`);
       - the approver listener's `authenticate` result.

       A refused principal is treated exactly as an unusable one is today:
       - `createGate` refuses the call;
       - `list` and `deadLetters` return nothing, and `get` and `deadLetter` return `undefined`;
       - `decide` and `act` are refused;
       - the approver endpoint answers its 401 `invalid_token` (`routes.ts:121`).
    2. **After entry.** `isUsablePrincipal` returns true only for a principal in 20-07a's `WeakSet`. The internal checks that follow (`rule-ar.ts:218`, `queue.ts:339`, `dead-letter.ts:625`) then can't accept an object that skipped the check. Keep its exported name and signature. It is internal, not in `src/index.ts`.
    3. **Operator lines.** The second signed line, once per process for each source:
       - `MCPack: a caller of handle.approvals gave a principal over MCPack's identity limits; it was refused.`
       - `MCPack: a caller of createGate gave a principal over MCPack's identity limits; it was refused.`

       A principal that is unusable for another reason (wrong `kind`, a missing field) prints nothing, as today.
    4. **CHANGELOG:** complete B-20-4 for these entry points.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/identity-limits.test.ts test/gate.test.ts test/approval.test.ts test/dead-letter.test.ts test/approver-api.test.ts test/identity-approver.test.ts test/call-tool.test.ts test/declare-intent.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - New tests, each failing on 576920b:
      - `createGate`'s `callTool` with a principal of 129 scopes is refused, and the line is printed once over three calls;
      - `createGate` with a lone surrogate in `subject` is refused (carry 14);
      - each `handle.approvals` method answers as for an unusable principal when given an over-limit approver or operator, and the line is printed once;
      - a resolver at the approver endpoint returning an over-limit principal gets 401 `invalid_token`;
      - a shallow-frozen principal whose `scopes` array is changed after a call doesn't change what the next call records.
    - A principal MCPack made passes without a copy: the same object reaches the handler context.
    - The existing gate, approval and dead-letter suites pass unchanged.
  </acceptance_criteria>
  <done>No principal from outside reaches the gate or the approvals without the §7 check.</done>
</task>

<task type="auto">
  <name>Task 2: The webhook verifier's removal floor (carry 7)</name>
  <files>src/events/verify.ts, CHANGELOG.md, test/hold-events.test.ts</files>
  <read_first>
    - Draft §7.1 in full
    - `src/events/verify.ts:58-65` (the `seen` docs: what a receiver may delete) and `:136-190` (steps 1–6; staleness at :162, removal at :175, the replay check at :176)
  </read_first>
  <action>
    1. Keep one number per `seen` map: the highest `until` of any entry the verifier removed. Keep it in a module `WeakMap` keyed by the caller's map. No new entry appears in `seen`.
    2. After step 5's removal, refuse as `stale` a delivery whose own `until`, `(timestamp + toleranceSeconds) × 1000`, is at or below that floor. Entries are still removed on the receiver's clock now.
    3. Extend the `seen` doc comment with the signed pruning rule: a receiver may delete event-ID entries (as today's advice says), and must never delete signature entries, for example with a size cap, because the floor learns only of entries the verifier removed.
    4. **CHANGELOG:** B-20-8.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/hold-events.test.ts test/hold-events-served.test.ts && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - New tests, each failing on 576920b:
      - a delivery accepted, its entry removed after the tolerance, then the clock stepped back 2.6 s and the same delivery replayed: refused `stale`;
      - the same with a 15 s step;
      - with a steady clock, a sequence of good deliveries is all accepted (nothing extra refused);
      - after a forward jump, a newer good delivery is accepted;
      - a delivery with a bad signature doesn't move the floor (a later good delivery whose `until` is above the true floor is accepted);
      - a new map starts with no floor.
    - The signature of `verifyHoldWebhook` and its result type are unchanged; `test/types.test.ts` passes.
    - `npm run test:coverage` ≥ 99% statements.
  </acceptance_criteria>
  <done>A backward clock step can't reopen a replay window.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-07b-01 | Tampering | A caller of `createGate` or `handle.approvals` passes a principal that changes after the check | mitigate | Admitted copy only; `isUsablePrincipal` means admitted (Task 1) |
| T-20-07b-02 | Elevation | An approver principal over the limits is accepted for `decide` | mitigate | Refused as unusable (Task 1) |
| T-20-07b-03 | Spoofing | A replayed webhook delivery accepted after the receiver's clock steps back | mitigate | The removal floor (Task 2) |
| T-20-07b-04 | Denial of service | Unsigned requests raise the floor and refuse good deliveries | mitigate | Only a delivery past the signature and staleness checks reaches the removal step |
</threat_model>

<success_criteria>
Carry 7 and the rest of carry 14 closed. B-20-4 is complete and B-20-8 is in the CHANGELOG.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-07b-SUMMARY.md`.
</output>
