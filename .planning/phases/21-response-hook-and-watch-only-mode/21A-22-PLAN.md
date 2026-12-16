---
phase: 21-response-hook-and-watch-only-mode
plan: 22
type: execute
wave: 4
depends_on: ["21A-21b", "21A-08b"]
files_modified:
  - src/meta/relay.ts
  - src/gate.ts
  - src/backend.ts
  - src/build.ts
  - src/serve.ts
  - src/types.ts
  - src/index.ts
  - src/contracts.ts
  - test/meta-relay.test.ts
  - test/build.test.ts
  - test/handler-timeout.test.ts
  - test/stdio-edge.test.ts
  - test/http-edge.test.ts
  - docs/contracts.md
  - test/eras.test.ts
autonomous: true
board_checkpoint: "Stop if a relay needs a table that maps tokens across requests, connections or copies (the draft: none), or if `message` or a notification's `_meta` must be relayed (dropped in 2.0, revisited after the live test)."
requirements:
  []
must_haves:
  truths:
    - "A dispatched live call, direct or through `call_tool`, whose request carries a relayable `progressToken` (a string of 1-256 UTF-8 bytes or a safe integer that got a relay slot) is relayed with MCPack's own token: wrap and proxy pass `onprogress` to the inner client's `callTool`; the caller's token never reaches the upstream; each relay is a closure over that request's `ctx.mcpReq.notify` and the caller's token unchanged in type and value"
    - "The relay slot is taken before the `authorized` record is built, so `meta.dropped` counts a token that got none, and released on every exit before dispatch (a refusal at the commit, an abort or cancellation before dispatch, a throw); the relay's lifetime starts at dispatch and ends when the call settles"
    - "Bounds per copy: per notification `progress` and `total` finite, at least 0, `progress` increasing, `message` and the notification's `_meta` dropped; per call 10 a second (burst 10), 1,000 in all, 32 queued (newer dropped); per principal (`quotaKey`) 16 calls relaying at once and 50 notifications a second; one active token per stdio connection; a failed send dropped quietly"
    - "Not relayed: runs on approval, re-dispatches, held calls, check-backs, refusals; build mode gets `ctx.meta` (a deep, frozen copy of the keys passed on; absent when none or on a run) and `ctx.reportProgress(progress, total?)` (inert once settled or aborted, never throws)"
---
<objective>
The progress relay and build mode's handler context (§3.4, §3.8; A-1; MT-5, MT-10; B-21A-8's progress half).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-22): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-22-progress-relay` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/gate.ts (the dispatch; the wire handler), `src/backend.ts` (:589-605 the client backend's call; `WRAP_CALL_TIMEOUT_MS` :436), `src/build.ts`, `src/types.ts` (:406-412 a run has no live request, :416-463 `MCPackHandlerContext`), `src/serve.ts` (:2767-2768 one `Server` per HTTP request)
Draft §3.4 in full, §3.8's type text, §3.10's MT-5 and MT-10, the SDK facts confirmed in 21A-21b task 0 (`onprogress`, `ctx.mcpReq.notify`).
</context>

<tasks>

<task type="auto">
  <name>Task 1: The relay</name>
  <files>src/meta/relay.ts, src/gate.ts, src/backend.ts, src/serve.ts, test/meta-relay.test.ts, test/stdio-edge.test.ts, test/http-edge.test.ts</files>
  <read_first>
    - Draft §3.4's bullets in order ("Scoped to the request", "The slot first, released on every exit before dispatch", "One active token per stdio connection", "Lifetime", "Bounds", "A known limit")
  </read_first>
  <action>
    `relay.ts` holds the limits and the per-copy tables (per-principal slots and rate, keyed by `quotaKey`; per-connection active token for stdio). Take the slot first; release it in a `finally` on every path that doesn't reach dispatch; start the closure at dispatch; end it at settlement, abort, the caller's cancellation or connection close (queued sends discarded, later notifications dropped). Use time from `performance.now()`-style steady clocks for the rates, never wall time. The relay sends nothing for `message`.
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/meta-relay.test.ts test/stdio-edge.test.ts test/http-edge.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - MT-5: two callers with one token on one proxy upstream each get only their own progress; type and value kept (a string, 0); a 257-byte token and a non-integer not relayed and counted; a seventeenth call of one principal gets no slot and its record counts the token (the record is 21A-23's: here the slot result is asserted); one token per stdio connection; independent HTTP requests relayed; dropped after settlement, abort and cancellation with sends queued; the per-call, per-principal and queue limits with a slow consumer; none for a run or a held call; `message` dropped.
    - A slot is released after a refusal at the commit, an abort before dispatch and a throw; sixteen D9 refusals of one principal leave its next call a slot (D9 is built in 21A-08a).
    - All timing assertions use steady-clock sources and fake timers, not `Date.now()`.
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
    - With fake timers: 11 notifications in one tick send 10; the 1,001st is dropped; the 33rd queued is dropped; a principal's 17th concurrent call gets no slot and its 51st notification in a second is dropped. An upstream notification with `progress` -1, `Infinity` or lower than the last, or carrying `message` or its own `_meta`, sends nothing or only `progress` and `total`. The same relay runs through `call_tool` and under both protocol eras (`test/eras.test.ts`, added to the files); a check-back and a refusal relay nothing. The slot the relay takes is wired into 21A-21a's `progressSlot`, and the `dropped` count for a token that got none is asserted for 21A-23 (plan check M19, m22).
  </acceptance_criteria>
  <done>Progress reaches the caller with MCPack's token, within bounds, and never outlives its call.</done>
</task>

<task type="auto">
  <name>Task 2: `ctx.meta` and `ctx.reportProgress` in build mode</name>
  <files>src/build.ts, src/types.ts, src/index.ts, src/contracts.ts, test/build.test.ts, test/handler-timeout.test.ts</files>
  <read_first>
    - Draft §3.8's type text
  </read_first>
  <action>
    Add the two optional members to `MCPackHandlerContext` with the draft's doc text (its comment's "gets no `_meta` of the original request" stays true for runs on approval). `meta` is a deep, frozen copy of the keys the call passes on (in enforce the valid trace keys and the tool's allow-list; in watch every key not always stripped); `reportProgress` drops a value that isn't finite, is negative or doesn't increase, a call past the relay's limits, and everything after settlement or abort; it never throws.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/build.test.ts test/handler-timeout.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - MT-10: `ctx.meta` deep and frozen (an attempted write throws in strict mode or is ignored, a nested write likewise); absent with none and on a run on approval; `ctx.reportProgress` inert after settlement or abort.
    - A handler calling `reportProgress` with `NaN`, `-1`, a lower value and past the limits sends nothing and doesn't throw.
  </acceptance_criteria>
  <done>A build-mode handler sees the passed keys and can report progress within the same bounds.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-22-01 | Info disclosure | One caller sees another's progress through a shared upstream connection | mitigate | MCPack's own token per call; closures per request; no cross-request table |
| T-21A-22-02 | Denial of service | A caller floods notifications or holds slots | mitigate | Per-call, per-principal and queue limits; slots released on every pre-dispatch exit |
| T-21A-22-03 | Spoofing | A misbehaving shared upstream sends numbers for another of its calls | accept | The relay carries numbers only; docs say to put upstreams of different trust behind different gates |
</threat_model>

<success_criteria>
§3.4 and §3.8 are built with MT-5 and MT-10.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-22-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
