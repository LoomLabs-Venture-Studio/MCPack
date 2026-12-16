---
phase: 21-response-hook-and-watch-only-mode
plan: 24a
type: execute
wave: 4
depends_on: ["21A-21b", "21A-22"]
files_modified:
  - src/meta/result.ts
  - src/gate.ts
  - src/backend.ts
  - src/pipeline/reserve.ts
  - src/holds/check-back.ts
  - test/meta-result.test.ts
  - test/no-evidence.test.ts
  - test/run-on-approval.test.ts
  - test/check-back.test.ts
autonomous: true
board_checkpoint: "Stop if filtering must change `isNoAnswer`'s provenance (kept by object identity) or `structuredContent` (the tool's data, untouched)."
requirements:
  []
must_haves:
  truths:
    - "A result's `_meta` loses: keys failing §3.2's syntax; MCPack's family; MCP-reserved keys (A-15); host-action keys (a last `/`-segment, lowercased, of `www_authenticate` or `www-authenticate`, a bare one included); in the result's own `_meta`, each content part's `_meta` and each embedded resource's `_meta` (`part.resource._meta`); `structuredContent` is untouched"
    - "The filter is in `toBackend`, which every backend call passes (live dispatch, run on approval), and again at delivery of a kept result (a reconcile's, a held call's sealed result for its check-back), in all three modes, so a result kept before Phase 21 is filtered when returned; a deployment without evidence (no settler) is filtered too"
    - "Provenance first: whether a result is MCPack's own no-answer failure is read from the original object before it is filtered; a result with nothing to remove is returned as the same object; a tool's text that looks like a gate failure is still the tool's answer; MCPack adds nothing to a result's `_meta` and records nothing about it"
---
<objective>
The result's `_meta` (§3.7; A-15; MT-7; B-21A-9). The list of host-action keys is [DOCUMENTED] and only grows.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-24a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-24a-meta-result` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/gate.ts (:1042-1052 `toBackend`, :1047 `backend.call`, :1105 live dispatch, :1144 run on approval), `src/backend.ts` (:247-273 `isNoAnswer`, :295-297 `checkedResult`), `src/holds/check-back.ts`, `src/pipeline/reserve.ts` (the reconcile's kept result), `src/pipeline/stages.ts` (:586-588 no settler)
Draft §3.7, §3.10's MT-7, the SDK facts confirmed in 21A-21b task 0 (the keys the SDK sets on each hop).
</context>

<tasks>

<task type="auto">
  <name>Task 1: The filter</name>
  <files>src/meta/result.ts, src/backend.ts, test/meta-result.test.ts</files>
  <read_first>
    - Draft §3.7's first three bullets (what passes back, where in the result)
  </read_first>
  <action>
    `filterResultMeta(result)` returns the same object when nothing needs removing, else a shallow copy with only the affected `_meta` objects replaced (the original is never mutated: it may be a kept sealed result). The `isNoAnswer` mark is kept by object identity, so provenance is read from the original before filtering and re-applied to a filtered copy of a MCPack-made failure (which has no `_meta` to filter in practice: test it).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/meta-result.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - MT-7 (unit): each removed class (syntax lookalikes, MCPack's family, MCP-reserved, host-action: `mcp/www_authenticate`, a bare `www_authenticate`, `x/WWW-Authenticate`) in the result's, a part's and an embedded resource's `_meta`; nothing to remove returns the same object (identity); `structuredContent` untouched; the input is never mutated.
    - A tool text equal to a gate failure's text is still the tool's answer.
  </acceptance_criteria>
  <done>A pure filter with the draft's lists, safe on kept results.</done>
</task>

<task type="auto">
  <name>Task 2: On every path</name>
  <files>src/gate.ts, src/pipeline/reserve.ts, src/holds/check-back.ts, test/no-evidence.test.ts, test/run-on-approval.test.ts, test/check-back.test.ts, test/meta-result.test.ts</files>
  <read_first>
    - Draft §3.7 "Where in the code" (G21A-9)
  </read_first>
  <action>
    Call the filter in `toBackend` (so the live dispatch and the run on approval are covered) and again where a kept result is delivered: a reconcile's result and a held call's sealed result at its check-back. Filtering at delivery means a result sealed before this change, unfiltered, is filtered when returned. Hook point for 21B in a comment: the response hook's projection and fingerprints read the filtered result.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/no-evidence.test.ts test/run-on-approval.test.ts test/check-back.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - MT-7 (integration): a deployment without evidence, a run, a kept (reconcile) result, a check-back result and one sealed before the change (a fixture) are all filtered; the three modes (build, wrap, proxy).
    - Nothing in the journal records the result's `_meta`.
  </acceptance_criteria>
  <done>No host-action key reaches a client by any path.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-24a-01 | Elevation | An upstream's result starts an authorization flow in the client (`mcp/www_authenticate`) | mitigate | Host-action keys and MCP-reserved keys removed on every path |
| T-21A-24a-02 | Spoofing | A lookalike key reaches the client past the filter | mitigate | Syntax rule first (ASCII only) |
| T-21A-24a-03 | Info disclosure | A tool puts anything in its text | accept | The filter stops a host's action on a key, not what a tool says (stated) |
</threat_model>

<success_criteria>
§3.7 is built on every path with MT-7.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-24a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
