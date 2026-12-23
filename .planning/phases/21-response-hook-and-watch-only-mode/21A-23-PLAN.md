---
phase: 21-response-hook-and-watch-only-mode
plan: 23
type: execute
wave: 4
depends_on: ["21A-07b", "21A-21b", "21A-22", "21A-17b"]
files_modified:
  - src/contracts.ts
  - src/evidence/profile.ts
  - src/state/records.ts
  - src/journal/chain.ts
  - src/journal/file-store.ts
  - src/gate.ts
  - src/pipeline/reserve.ts
  - src/holds/admit.ts
  - test/meta-evidence.test.ts
  - test/evidence-profile.test.ts
  - test/evidence-records.test.ts
  - test/holds.test.ts
  - test/journal-format.test.ts
  - docs/contracts.md
autonomous: true
board_checkpoint: "Stop if a record kind outside section 3.5's list needs `meta`, or if H4's line or W's figures move once `meta` is in the records (report the measured figures)."
requirements:
  []
must_haves:
  truths:
    - "`CallerEvidenceRecord.meta?: MetaEvidence` exists with the draft's shape (`received` at most 16 sorted, `dropped`, `wouldDrop`, `hash` keyed under label `mcpack-meta-v1` or null, `values` and `redacted` under `raw` only, `truncated`); it is on a live call's `authorized` record (direct, `call_tool`, watch), the `held` record (`hash` null, every key counted dropped) and a `denied` record from stage 2 on; never on a raw-scan refusal, the gate's `tool.unknown` and `call_tool.shape` records, `completed`, `uncertain`, a run's or re-dispatch's records, `plan`, `approval`, `dead_letter` or gate records"
    - "Per profile, enforced in `withEvidenceProfile`: `minimal` drops `meta`; `facts` (default) keeps `received`, `dropped`, `wouldDrop`, `hash`, `truncated` and removes `values` and `redacted`; `raw` keeps all"
    - "`values` holds scalars only; anything else, and any value under a credential-like name, goes whole to `redacted` as a `TruncatedFact`; `values` and `redacted` each at most 768 bytes of JSON, filled in sorted name order, stopping at the first entry that would pass; anything omitted adds `'meta'` to `cut`; a scalar whose entry would pass 256 bytes goes to `redacted`; `meta` at its caps is 3,911 bytes, within `PERSISTED_LIMITS.metaEvidenceBytes` (4,096)"
    - "`evidenceTags` adds `meta.hash` and each `redacted` hash under the content key, nothing from `values`; a malformed gate tag is a writer bug refused at commit; readers ignore the field until they use it"
---
<objective>
Evidence `meta` (§3.5; A-1; MT-6; fitting steps 1 to 3 of §5.3 become live; B-21A-8's evidence half). The fitting machinery exists (21A-07a); this plan gives it the fields it was built for and re-checks the vectors with `meta` in them.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-23): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-23-meta-evidence` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/evidence/profile.ts (:100-109 `withEvidenceProfile`), `src/state/records.ts` (:92-102), `src/journal/chain.ts` (:262-285 `evidenceTags`), `src/journal/file-store.ts` (:1121 tag check at commit), `src/gate.ts` (:1231-1233, :1298-1303 the records `meta` never goes on), `src/pipeline/reserve.ts`, `src/holds/admit.ts`, `src/contracts.ts` (`TruncatedFact`, `PERSISTED_LIMITS`)
Draft §3.5 in full, §5.3's fitting steps 1 to 3, vectors M, H1-H5 and W with `meta`, §3.10's MT-6.
</context>

<tasks>

<task type="auto">
  <name>Task 1: Building `meta` and the profiles</name>
  <files>src/contracts.ts, src/evidence/profile.ts, src/state/records.ts, src/gate.ts, src/pipeline/reserve.ts, src/holds/admit.ts, test/meta-evidence.test.ts, test/evidence-profile.test.ts</files>
  <read_first>
    - Draft §3.5's type text, the per-profile table and the bullets "Caller values never sit where a gate tag sits", "Where", "Caps, each its own"
  </read_first>
  <action>
    1. Add `MetaEvidence` and `meta` to the contracts (the draft's doc text; export `MetaEvidence`) and `PERSISTED_LIMITS.metaEvidenceBytes` (4,096; the writer checks it as a guard).
    2. Build the evidence from the classifier's result (21A-21a/21b): the keyed hash (content key, label `mcpack-meta-v1`) of the canonical JSON of the caller keys forwarded; `values` and `redacted` as the must_haves say (a credential-like name: lowercased, containing `auth`, `token`, `secret`, `passw`, `cookie`, `credential`, `session`, `signature`, `apikey`, `api-key` or `api_key`); a caller object shaped like a `TruncatedFact` lands in `redacted` as a hash of itself, never as a gate tag.
    3. `withEvidenceProfile` applies the profile table in the one place every record is committed.
    4. Put `meta` only where the "Where" bullet lists, and nowhere on the records it names as excluded.
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
    - Add `meta` (`hash`, `values`, `redacted` over enforce's forwarded set, no `wouldDrop`) to the record watch predicts at stage `'record'` (21A-17b built the prediction without it) (plan check m20).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/meta-evidence.test.ts test/evidence-profile.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - MT-6: per profile, enforced at commit; `values` scalars only, objects and credential-like names in `redacted`; a value shaped like a `TruncatedFact` commits and verifies; no `meta` on any record §3.5 excludes (a test per excluded record).
    - `wouldDrop` in watch (sorted, at most 16, `truncated` set when more than 16 names were received or would be dropped); `dropped` counts a relayed progress token as not dropped and one without a slot as dropped.
    - `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0 and the summary records the with-plan and without-plan p50 and p99 against D-18-47's limits (the margins 21A-29 collects for N9; plan check m26).
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
    - A watch call one byte over enforce's fit because of `meta` carries `wouldBe` `'record'`; one over only because of watch-only fields carries none (plan check m20).
  </acceptance_criteria>
  <done>A record says what `_meta` the gate saw and forwarded, within the profile.</done>
</task>

<task type="auto">
  <name>Task 2: Caps, fitting, tags, and the vectors with `meta`</name>
  <files>src/state/records.ts, src/journal/chain.ts, src/journal/file-store.ts, test/meta-evidence.test.ts, test/evidence-records.test.ts, test/holds.test.ts, test/journal-format.test.ts</files>
  <read_first>
    - Draft §3.5's "Caps, each its own" and "Tag checks"; §5.3's steps 1 to 3 and vectors H2, H4, H5, W, W-raw, M
  </read_first>
  <action>
    1. `values` and `redacted` capped and filled as the must_haves say; `received` and `wouldDrop` 16 names each; at its caps `meta` is 3,911 bytes (vector M).
    2. Steps 1 to 3 of 21A-07a's fitting act on `meta` (`values` and `redacted`, then `wouldDrop`, then `received` emptied to `[]` with `truncated` kept, 17 bytes when set); the `cut` marker includes `'meta'` for any omission.
    3. `evidenceTags` covers `meta.hash` and `redacted` hashes; commit refuses a malformed gate tag.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/meta-evidence.test.ts test/evidence-records.test.ts test/holds.test.ts test/journal-format.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - `meta` at its caps (vector M) and 32 forwarded empty objects (three tags kept, in name order, `cut: ['meta']`); a 300-byte scalar going to `redacted`.
    - Vectors rebuilt through the real builders now that `meta` exists: H2 (18,046; 16,990 after step 3; 12,063 after step 4: `cut: ['meta', 'scores']`, 4 scores kept), H5, W (`cut: ['meta', 'scores']`) and W-raw (`['args', 'meta', 'scores']`); H4's boundaries (6,743 with 16 names, 6,726 with 17, 6,725 with 100) re-asserted through the real `admitHold` with `meta.truncated` set and kept.
    - `evidenceTags` over a record with `meta` and with a `redacted` tag verifies through `mcpack journal verify`.
    - Because this plan changes what is written on the durable path, `npx tsx test/harness/latency-v2.ts --durable --quick` is also run and its figures recorded in the summary (plan check m26).
    - Vectors H1 (6,246), E (11,206) and D (4,963) are rebuilt with `meta` and match the draft; H4's three boundaries (6,743 / 16 names, 6,726 / 17, 6,725 / 100) each admit with every later record written, and one byte more each is refused `record_too_large` (plan check M15, M16).
    - A two-copy journal holding `meta` and `redacted` tags verifies (`evidenceTags`; plan check m19).
  </acceptance_criteria>
  <done>`meta` fits, is capped part by part and verifies with the chain.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-23-01 | Info disclosure | A caller's credential-bearing `_meta` value written into evidence | mitigate | Under `facts` no values; under `raw` credential-like names and non-scalars are hashed whole |
| T-21A-23-02 | Tampering | A caller object forged as a gate's `TruncatedFact` tag | mitigate | Caller values never sit where a gate tag sits; the forged shape is hashed |
| T-21A-23-03 | Denial of service | `meta` makes a legal call unrecordable | mitigate | Fitting steps 1-3 cut `meta` first, `dropped` and `hash` never cut |
</threat_model>

<success_criteria>
§3.5 is built and the vectors that had to wait for `meta` are rebuilt.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-23-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16 (from 21A-21a's review): `classifyMeta` returns `received` and `wouldDrop` uncapped. The evidence builder in this plan caps each at 16 entries and sets `truncated` when it cuts (§3.5).
</cto_notes>

<cto_notes>
- CTO, 2026-12-16 (from 21A-17b's review): vector W without `meta` measures 16,063 bytes and fits uncut, so the plan's "cut: ['scores']" for W only holds once this plan adds the `meta` field; assert W (and W-raw) here, with `meta`, at the draft's figures.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-21b's review): in watch a caller's extension `_meta` keys reach the upstream as sent, values included (credentials too, by the byte-identity design). So the `meta` field this plan adds to records carries key names only, never a value; assert it with a credential-shaped value built at run time that appears in no record, in either mode. Also delete `stripMcpackMeta` in `src/canonical.ts` (unused since 21A-21b; its comment is stale).
</cto_notes>
