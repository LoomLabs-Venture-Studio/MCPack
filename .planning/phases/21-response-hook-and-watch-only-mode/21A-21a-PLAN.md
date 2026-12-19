---
phase: 21-response-hook-and-watch-only-mode
plan: 21a
type: execute
wave: 4
depends_on: []
files_modified:
  - src/meta/classify.ts
  - src/meta/trace.ts
  - src/meta/rule-format.ts
  - src/contracts.ts
  - src/rulebook/types.ts
  - src/rulebook/validate.ts
  - src/index.ts
  - test/meta-classify.test.ts
  - test/meta-trace.test.ts
  - test/meta-rulebook.test.ts
  - test/rulebook.test.ts
  - docs/contracts.md
autonomous: true
board_checkpoint: "Stop if a rule of section 3.2 can't be applied to the keys the SDK hands the gate without changing the rule (the counts are over the keys the gate sees), or if a rulebook without `meta` changes its policy hash."
requirements:
  []
must_haves:
  truths:
    - "One pure classifier judges each received key once, in §3.2's order, the first rule that applies deciding: count (first 32 keys), syntax (1-64 bytes of ASCII `[A-Za-z0-9._/-]`), value (2a), MCPack's family (stripped), MCP-reserved (stripped), `progressToken` (never forwarded as sent), `traceparent`, `tracestate`, `baggage` (dropped in enforce, forwarded and `wouldDrop` in watch), any other key (an extension, forwarded in enforce only when the tool's rule lists it), the trace dependency, then the 8 KiB size fit; it returns the forwarded part, `received`, `dropped`, `wouldDrop` for both modes"
    - "`META_LIMITS` (32 keys, 64-byte names, 8 KiB forwarded part, 256-byte progress token) is a constant in `src/contracts.ts`, not exported from the package"
    - "`ToolRule.meta?: readonly MetaKeyRule[]` (at most 16; `key`, `type`, `chars`, `maxBytes`, `minimum`, `maximum`) is validated at startup, sealed with the rulebook, and a rulebook without `meta` hashes as before; a value's format is checked in one linear pass, never by a regular expression"
---
<objective>
The `_meta` rules as a pure module and the rulebook's per-tool allow-list (§3.2, §3.3, `META_LIMITS`; A-1's rulebook part; B-21A-8's rules). New files and the rulebook only: the plumbing is 21A-21b's. This plan has no dependency and may start with wave 4.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-21a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-21a-meta-rules` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/rulebook/types.ts (:79-99 `ToolRule`), `src/rulebook/validate.ts` (the normaliser; the policy hash digests its normalised form: :838-840), `src/rulebook/target.ts` (:114-122 today's 4 KiB input bound), `src/canonical.ts` (:455-468 `stripMcpackMeta`; :305-307 infinity refused), `src/transport/raw-scan.ts` (:86-99 doesn't refuse `1e999`)
Draft §3.2's table (all eleven rules, in both modes) and its bullets, §3.3 in full (type text, startup check, "Values", "Sealed", "In watch"), §3.10's MT-1, MT-3 and MT-4.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The classifier and the trace grammar</name>
  <files>src/meta/classify.ts, src/meta/trace.ts, src/contracts.ts, test/meta-classify.test.ts, test/meta-trace.test.ts</files>
  <read_first>
    - Draft §3.2 row by row; rule 6 and 7's grammar (`traceparent` version `00` exact 55 bytes, versions `01` to `fe` forward-compatible up to 512, `ff` invalid; `tracestate` at most 512 bytes, 32 members, each key grammar, no key twice)
  </read_first>
  <action>
    1. `classify(received, rule, mode)` returns `{ forwarded, received, dropped, wouldDrop }` with the semantics of the must_have and §3.2's table for both modes; the key order is the parsed object's own-key order; the copy is a null-prototype object; the keys counted are those the gate sees (the SDK has lifted its envelope keys). A `_meta` that isn't a plain object is none. A value MCPack can't put in canonical JSON (an infinity at any depth; from an in-process caller a lone surrogate or a non-JSON value) is dropped (2a).
    2. Rules 6 and 7 in `trace.ts`, validators only, no regular expression with nested quantifiers.
    3. Watch differs only in what it forwards: rules 6, 7, 9 forward as sent with `wouldDrop` when enforce would drop; rule 8 forwards with `wouldDrop`; rules 1 to 4, 10, 11 and 5 behave as in enforce.
    4. `META_LIMITS` in `src/contracts.ts`, with a comment that its values are part of the contract and that it isn't exported.
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
    - `classify` takes a fourth input, `progressSlot: boolean` (true when 21A-22 took a relay slot for this call's token): rule 5's valid token with a slot is relayed and not in `dropped`; one with no slot, a 257-byte token, a non-integer, or a negative or unsafe integer is in `dropped`; never in `forwarded`, in either mode (plan check M19). 21A-21b passes `false` until 21A-22 wires the real value.
    - Rule 4's list of SDK-reserved names is §3.2's, written from the SDK 2.4.0 facts of the draft; 21A-21b's Task 0 re-checks it against the installed SDK and stops 21A-21b (and reopens this plan) if a name differs (plan check M20).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/meta-classify.test.ts test/meta-trace.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - MT-1: each lookalike class (confusables, zero-width, full-width `／`, `MCPack/`, `io.mcpack/`, `mcpack.dev/`, `mcpack-idempotency-key`, no `/`), every SDK 2.4.0 reserved key, rule 2a with a nested infinite number, the 32-key cut, a `_meta` that isn't an object: each in both modes.
    - MT-3: valid `00`; `01` with a suffix; upper-case hex; all-zero IDs; `ff`; 54 and 56 bytes; 33 members; a repeated member; 513 bytes; a `tracestate` whose parent the size fit dropped.
    - A seeded property test (10,000 cases) that the forwarded part never contains a key rules 1 to 4 strip.
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
    - Rule 5 cases in both modes: a valid string token with and without a slot; a 256-byte and a 257-byte token; a safe and an unsafe integer; a float; each asserted for `forwarded`, `dropped` (plan check M19).
    - Open question to the CTO, not decided here (plan check, For the CTO): rule 10 in watch, when `traceparent` is invalid and `tracestate` is valid (rule 7 forwards as sent; rule 10 says dropped without a forwarded `traceparent`). Until the CTO answers, the classifier follows rule 7's column (forward as sent, `wouldDrop` when enforce would drop) and the test for this one case is skipped with that note.
  </acceptance_criteria>
  <done>One function decides which caller keys pass, in either mode.</done>
</task>

<task type="auto">
  <name>Task 2: The rulebook's `meta` allow-list</name>
  <files>src/rulebook/types.ts, src/rulebook/validate.ts, src/meta/rule-format.ts, src/index.ts, test/meta-rulebook.test.ts, test/rulebook.test.ts</files>
  <read_first>
    - Draft §3.3's type text, "A format of bounded cost", "The startup check", "Values", "Sealed"
  </read_first>
  <action>
    Add `MetaKeyRule` and `ToolRule.meta` as the draft's text (export `MetaKeyRule`). Validate at startup, naming the tool and the key: unique keys; the key's syntax; not a key §4.5 always strips, nor `progressToken`, `traceparent`, `tracestate` or `baggage`; `chars` well-formed (ASCII 0x20-0x7E, ranges ascending) and only with `'string'`; `maxBytes` 1-1,024; bounds finite, `minimum <= maximum`, only with numbers; at most 16 rules. A value's format check (`rule-format.ts`) is one linear pass; JSON scalars only; a string with a lone surrogate fails. The normaliser leaves an absent `meta` out so an existing rulebook's policy hash is unchanged.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/meta-rulebook.test.ts test/rulebook.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - MT-4: each format rule passing and failing; each malformed rule a startup error (`baggage` and the trace keys refused); `chars` linear on a 1,024-byte value (a timing-independent step-count assertion); a rulebook without `meta` has the same policy hash as before (a fixture's hash pinned).
    - `meta` is sealed in the manifest: a change of `meta` changes the policy hash.
  </acceptance_criteria>
  <done>A tool's allow-list is validated, sealed and cheap to apply.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-21a-01 | Spoofing | A lookalike of a stripped key (Unicode, case, a nested prefix) reaches the upstream | mitigate | ASCII-only syntax first; family and reserved prefixes matched by label |
| T-21A-21a-02 | Denial of service | A rulebook pattern backtracks on a hostile value | mitigate | No regular expressions: one linear pass |
</threat_model>

<success_criteria>
The classifier and the allow-list exist, tested alone; nothing is wired to the wire yet.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-21a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

## CTO decision after the plan check (2026-12-16)

Rules 7 and 10 don't conflict in watch (`21A-PLAN-CHECK.md`, CTO decision (b)): an invalid `traceparent` is forwarded as sent under rule 6, so a valid `tracestate` is forwarded as sent too, both marked `wouldDrop`. Un-skip the test with that expectation.
