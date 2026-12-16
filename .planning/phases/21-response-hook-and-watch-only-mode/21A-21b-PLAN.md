---
phase: 21-response-hook-and-watch-only-mode
plan: 21b
type: execute
wave: 4
depends_on: ["21A-21a", "21A-17a"]
files_modified:
  - src/gate.ts
  - src/backend.ts
  - src/pipeline/stages.ts
  - src/pipeline/reserve.ts
  - src/holds/admit.ts
  - src/wrap.ts
  - src/proxy.ts
  - src/build.ts
  - src/types.ts
  - test/meta-wire.test.ts
  - test/call-tool.test.ts
  - test/gate.test.ts
  - test/proxy.test.ts
  - test/wrap-backend.test.ts
  - test/eras.test.ts
  - test/passthrough.test.ts
autonomous: true
board_checkpoint: "Stop if an agent-supplied `mcpack/operation-id`, idempotency key or execution ID can reach the upstream or set a context field (RA-11's own test must still hold), or if SDK 2.5.0 differs from 2.4.0 on a fact the draft rests on and the design changes."
requirements:
  []
must_haves:
  truths:
    - "The wire handler passes the request's `_meta` as the SDK hands it (`ctx.mcpReq._meta`; its envelope keys already lifted) to `callTool` as a new internal option `callerMeta`; the internal operation ID becomes its own option `operationId`, which only MCPack's code and tests set; nothing read from `callerMeta` can set an operation ID, an idempotency key or an execution ID"
    - "`call_tool`'s outer `_meta` is the inner call's, judged by the resolved inner tool's rule"
    - "The outgoing `_meta` is built fresh as a plain object: the caller keys that pass, then MCPack's own keys (`mcpack/idempotency-key`, `mcpack/execution-id`) last, so a caller key can never set one; a held call forwards nothing and never replays the caller's `_meta`; a run on approval and a re-dispatch send only MCPack's two keys"
    - "No `_meta` key changes a decision in 21A: `_meta` is in neither the argument hash, the content hash, the hold dedupe key nor the reconcile comparison"
---
<objective>
Where the caller's `_meta` enters and what the upstream receives (§3.1, §3.6, §3.2's last bullets; A-1; reverses RA-11; MT-2, MT-8, MT-9; B-21A-8).

**First step (draft §10):** re-read the SDK facts the section rests on against the installed `@modelcontextprotocol/server` and `client` at the version the lockfile pins (2.4.0 at the draft; 2.5.0 is the latest on 2026-12-13): the envelope lift (`liftWireOnlyMaterial`, `RESERVED_ENVELOPE_META_KEYS`), `ctx.mcpReq._meta` and `ctx.mcpReq.notify`, the client's `onprogress` token. If a fact differs, report it before building.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-21b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-21b-meta-wire` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/gate.ts (:637 `OPERATION_META_KEY`, :1042-1052 `toBackend`, :1104-1113, :1280-1283 reads `mcpack/operation-id` from `opts.meta`, :1370-1377 the wire handler doesn't pass `_meta`), `src/backend.ts` (:24-38, :589-605 MCPack's two keys, :295-297), `src/canonical.ts` (:455-468 `stripMcpackMeta`, called by nothing), `src/holds/admit.ts` (:419-420 dedupe key), `src/pipeline/reserve.ts` (:1096)
Draft §3.1, §3.2's bullets after the table, §3.6, §3.10's MT-1 (wire), MT-2, MT-8, MT-9; `docs/proxy.md:63` (21A-27c rewrites it).
</context>

<tasks>

<task type="auto">
  <name>Task 0: SDK re-check</name>
  <files>.planning/phases/21-response-hook-and-watch-only-mode/21A-21b-SUMMARY.md (created here with its '## SDK facts' table; the rest of the summary is written at the end)</files>
  <read_first>
    - Draft §3.1's SDK facts and §10 ("SDK 2.5.0")
  </read_first>
  <action>
    Read the installed SDK packages' sources for each cited fact and list file and line in the summary's '## SDK facts' table, created in this task. The facts are the draft's section 3.1, 3.4 and 3.2 rule 4 (plan check M20): the envelope-key lift and its list, the `_meta` wire-schema validation (so a non-object `_meta` never reaches the gate), `onprogress` and the inner request's message ID as the token, `ctx.mcpReq.notify` and that a failed send on a closed or plain-JSON response is quiet, and the keys the SDK sets on each hop (`related-task`, `serverInfo`, `subscriptionId`, `skills`) which 21A-24a cites. If the lockfile still pins 2.4.0, also read 2.5.0's published `dist` (a scratch `npm pack`, outside the repo) and note differences. No code changes in this task.
  </action>
  <verify>
    <automated>grep -q "^## SDK facts" .planning/phases/21-response-hook-and-watch-only-mode/21A-21b-SUMMARY.md</automated>
  </verify>
  <acceptance_criteria>
    - The summary lists each fact with its location and whether 2.5.0 differs; a difference that changes a rule stops the plan.
  </acceptance_criteria>
  <done>The facts the section rests on are confirmed at the version in use.</done>
</task>

<task type="auto">
  <name>Task 1: Into the gate, and the operation ID's own option</name>
  <files>src/gate.ts, src/pipeline/stages.ts, src/types.ts, test/meta-wire.test.ts, test/gate.test.ts, test/call-tool.test.ts</files>
  <read_first>
    - Draft §3.1 bullets 2 to 5
  </read_first>
  <action>
    1. The wire handler passes `ctx.mcpReq._meta` as `callerMeta` (a plain object; anything else is none). `callTool` reads the operation ID from a new internal `operationId` option only, never from `callerMeta` or `meta`.
    2. Classify at the point the tool resolves (for `call_tool`, the inner tool) with 21A-21a's classifier, in the call's mode, with the tool's `meta` rule; keep the results (forwarded part, counts, `wouldDrop`) in the call's pipeline state for the evidence plan (21A-23) and the dispatch.
    3. A decision that forwards nothing (a hold, a refusal) drops every received key and counts them (`dropped` counts every received key on a hold).
    - Rewrite the RA-11 and IE-8 tests that assert the opposite of this plan: `test/proxy.test.ts` (about :576-609, 'none of the caller's `_meta`'), `test/wrap-backend.test.ts` (:363-372), `test/gate.test.ts` (:374-400) and `test/passthrough.test.ts` IE-8 ('a canary ... reaches neither the build handler nor the wrapped server'). Enforce keeps forged `mcpack/*` keys and a bearer-token-like value out; in watch only the always-stripped keys stay out and an extension canary is forwarded; the bearer token from `Authorization` never appears in `_meta`, `ctx.meta` or at the upstream (plan check M18). `docs/proxy.md:63` is 21A-27c's.
    - List only the files that change: `src/backend.ts` (the outgoing `_meta`), and `src/wrap.ts`, `src/proxy.ts`, `src/build.ts` only where they must pass the option through (nothing else changes there); the reconcile, dedupe and hashes already ignore `_meta` and need no edit (plan check n1).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/meta-wire.test.ts test/gate.test.ts test/call-tool.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - MT-2: an agent's `mcpack/operation-id`, `mcpack/idempotency-key` and `mcpack/execution-id` (and spellings the syntax rule removes) reach no upstream, set no context field, start no reconcile.
    - A request's `_meta` reaches the classifier once, in both direct and `call_tool` forms, judged by the inner tool's rule.
    - `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0 and the summary records the with-plan and without-plan p50 and p99 against D-18-47's limits (the margins 21A-29 collects for N9; plan check m26).
    - RA-11's old test blocks are replaced by tests of the new rule; MT-1 over the wire: a real SDK client sending 31 caller keys plus the four `io.modelcontextprotocol/` envelope keys has all 31 classified (none dropped for count), and with 33 caller keys the 33rd is dropped; a deployment with no rulebook in enforce forwards only a valid `traceparent` and `tracestate` (plan check m21).
  </acceptance_criteria>
  <done>The gate knows the caller's keys and can't be made to treat one as its own.</done>
</task>

<task type="auto">
  <name>Task 2: What the upstream receives</name>
  <files>src/backend.ts, src/pipeline/reserve.ts, src/holds/admit.ts, src/wrap.ts, src/proxy.ts, src/build.ts, test/meta-wire.test.ts, test/proxy.test.ts, test/wrap-backend.test.ts, test/eras.test.ts</files>
  <read_first>
    - Draft §3.1 "The outgoing `_meta`", §3.6; `src/backend.ts:589-605` (today only MCPack's two keys)
  </read_first>
  <action>
    The client backend builds the outgoing `_meta` fresh: forwarded caller keys, then MCPack's own two keys last. Held calls never replay: the sealed request holds the tool, the arguments, the principal and MCPack's own material; a run and a re-dispatch send only `mcpack/idempotency-key` and `mcpack/execution-id`, no caller key, no trace key, no relay. Build mode receives the forwarded keys through the handler context in 21A-22. The reconcile, the dedupe and the hashes ignore `_meta`.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/meta-wire.test.ts test/proxy.test.ts test/wrap-backend.test.ts test/eras.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick && npm run example:e2e</automated>
  </verify>
  <acceptance_criteria>
    - MT-8: a run's upstream request has only MCPack's two keys; MT-9: both protocol eras over stdio and over HTTP, direct and through `call_tool`.
    - Enforce forwards a valid `traceparent` and `tracestate` and the allow-listed extension keys that pass their format; drops the rest; watch forwards every key not always stripped; `baggage` dropped in enforce, forwarded in watch.
    - Two calls differing only in `_meta` have one argument hash, one content hash and one hold dedupe key.
    - `npm run example:e2e` passes.
  </acceptance_criteria>
  <done>The upstream sees exactly the keys the rules let through, and MCPack's own last.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-21b-01 | Spoofing | An agent sets an operation ID or idempotency key to trigger a reconcile or replay | mitigate | `operationId` is its own option; caller keys never read for it; MCPack's keys written last |
| T-21A-21b-02 | Elevation | A caller key changes what a tool does | mitigate | Extensions need an allow-list entry; no `_meta` key reaches a decision; docs say to put such keys in arguments |
| T-21A-21b-03 | Info disclosure | A held call replays a caller's trace or token keys at approval time | mitigate | Sealed request holds no `_meta` |
</threat_model>

<success_criteria>
RA-11 is reversed for the listed keys only, and its own test still holds.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-21b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
