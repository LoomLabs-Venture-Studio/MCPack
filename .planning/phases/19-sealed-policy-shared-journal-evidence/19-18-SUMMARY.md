---
phase: 19-sealed-policy-shared-journal-evidence
plan: 18
status: complete; Phase 19 merged to main 2026-12-11 (PR #4, b444e33) at the board's "merge"; CI green on main; the 10 M soak passed
requirements: []
---

# 19-18 Summary: closing Phase 19 (Task 1)

Branch `plan/19-18-closeout`, cut from `feat/19-sealed-journal` at `aa8714a`, Node 22.23.3. Not pushed. **Task 1 is done** (merged into `feat/19-sealed-journal` at `c0b9feb`). **Task 2's release-guard work is done** (below); the PR, CI and the board's merge approval remain.

**What Task 1 did:**
- wrote [19-PHASE-GATE.md](19-PHASE-GATE.md): SC1–SC5, the 19 requirements, every Phase 19 T-* test with its result, Phase 18's deferrals closed, D-19-36's evidence, the real-client run, the ADR change log for Phase 20 (renumbered), the board-visible items, a **Board review list**, where each CTO carry item landed, and the Phase 20 carry list;
- brought the docs up to Phase 19: `docs/journal.md`, `docs/evidence.md`, `docs/manifest.md`, `docs/approvals.md`, the README summary (with `docs/docs.md` its byte-for-byte copy), and `docs/analytics.md` and `docs/proxy.md` where they were stale;
- wrote the CHANGELOG's Phase 19 upgrade notes, known limits and setup errors;
- ticked the 19 requirements in `REQUIREMENTS.md` and plans 19-01 to 19-17 in `ROADMAP.md`;
- fixed the release guard's exit (the code carry item), keeping `enforceReady: false`.

**Nothing in `src/` changed.** The judged durable run was not rerun: it passed on the board's machine on 2026-12-10 at `66638ac` and is cited.

## Commits

| Commit | Change |
|---|---|
| `a9df37f` | chore: the release guard sets `process.exitCode` instead of calling `process.exit` |
| `98e7538` | docs: `journal.md`: several copies on one machine (D-19-44), how they share the journal, the single duties and their timings (a paused holder within about 20 s; about 15 to 16 s since the duty review, below), the generation drain (exit 75), the stopped-writing line, the two-copy cost as measured, stopping a copy, Windows through WSL |
| `afcbd9b` | docs: `evidence.md`: which deployments keep evidence, what a record holds, the three profiles, the record conventions, the 20 s takeover (15 to 16 s since the duty review), the sink trailing after the last copy stops, `checkpoints.jsonl`'s growth |
| `91a3cc4` | docs: `manifest.md` cleanup now that the `mcpack` bin ships; the escaped-duplicate example restored; `mkdocs.yml` nav gains the manifest, journal and evidence pages |
| `36a8418` | docs: `approvals.md`: examples with a manifest and a journal, `--journal` in the CLI examples, the 20 s takeover (15 to 16 s since the duty review) |
| `8d88471` | docs: `analytics.md` (roles-only analytics without a journal) and `proxy.md` (a rulebook needs a manifest and a journal) |
| `a87d2e5` | docs: `journal.md`: the WSL path advice |
| `21b8226` | docs: the README's 2.0 summary and example (rulebook sealed in a manifest, a journal), `docs/docs.md` copied |
| `163df6d` | docs: the CHANGELOG's Phase 19 notes |
| `51e185c` | docs: `journal.md`: the hash method can't be configured in 2.0 |
| `446453c` | docs: `19-LD-latency.md`'s judged-run heading, as 19-18's verify reads it |
| `1da7af3` | docs: `REQUIREMENTS.md` and `ROADMAP.md` ticks |
| `bb02086` | docs: `19-PHASE-GATE.md` |
| `ef8f157` | docs: `journal.md`'s two-copy table labels |
| (next) | docs: the CHANGELOG's FL-3 ratio after the final chain |
| (last) | docs: this summary, and the final chain's results in the phase-gate record |

## Gates

**The final chain**, one `&&` chain on Node 22.23.3, started at `bb02086`, **exit 0**. Its steps, in order:
1. **The plan's Task 1 verify, whole:**
   - typecheck, typecheck:test, build;
   - `test:coverage`: 96 files, 4,089 tests, statements 99.49% (14,643 / 14,717);
   - `test:multi`: 13 files, 45 passed, 1 skipped (T-D1's full volume, which only CI mounts). FL-3 loaded p99 16.04 ms with one copy and 16.97 ms with two;
   - the oidc package: 5 files, 421 tests, statements 100% (601 / 601);
   - `npm audit --omit=dev`: 0 vulnerabilities; zero runtime dependencies;
   - `cmp README.md docs/docs.md`; `check:invisible` (567 files clean);
   - the phase gate's SC1–SC5 and 58 IDs; the judged rows PASS for G0′d and Gp′d at N=1 and N=32;
   - `! node scripts/release-guard.mjs`: the guard still refuses.
2. `cmp README.md docs/docs.md` and `npm run check:invisible` again.
3. `rc18-self-check`: 90 passed, 0 failed.
4. `rc19-self-check`: 83 passed, 0 failed.
5. `latency-v2.ts --gated --quick`: exit 0, not judged.

**After the last commits** (docs and planning only), at the branch head: `cmp`, `check:invisible`, the verify's greps and `! node scripts/release-guard.mjs` again, and the privacy checks: the private-terms grep over `git ls-files` (0), over every commit message since `aa8714a` (0), and no absolute local paths, home directories or tool folders in added lines (0).

## Decisions recorded (2026-12-10)

- **The benchmark client** (board decision): an in-process client that sends without a per-request abort signal, removing an SDK 2.4.0 / Node 22 `AbortSignal.any` cleanup artifact; an independent AI review (Gemini) confirmed the cause and judged it "adopt with changes"; the changes were applied. The draft SDK issue in `HARNESS-CLIENT-NOSIGNAL.md` is **not filed**: board review list, item 7.
- **Compaction's size trigger** (board decision): 100 MiB and twice the last snapshot (`COMPACTION-TRIGGER.md`); "100mb" read as 100 MiB, for the board to confirm (item 5).
- **The low-disk compaction warning:** a documented message, in the CHANGELOG's known limits and `docs/journal.md`, and on the board list (item 10).
- **One compaction's lock hold grows with the live state** (about 5.9 ms plus 10.7 ms per MiB of window records; the 2 s durable wait near 186 MiB on a fast CPU): Phase 20 carry, incremental compaction.
- **The journal's encoding CPU** (about 7 ms at N=32 on a zero-cost disk): a Phase 20/22 optimisation target.

These are recorded in the phase-gate record (board review list, Phase 20 carry list, ADR items 132–135). They aren't added to `19-CONTEXT.md`'s decision table, which isn't in this plan's files; the CTO may number them there.

## Deviations

1. **`19-LD-latency.md`'s heading renamed** to "Judged run: the board's run on its machine (2026-12-10)": the plan's verify reads from `## Judged run`, and the record said "The board's judged run". Rows unchanged.
2. **Files outside the plan's list:** `mkdocs.yml` (nav), `docs/proxy.md`, `docs/analytics.md`. `REQUIREMENTS.md`'s Phase 18 rows now read Complete (PR #3 merged on 2026-12-09).
3. **The release guard's test file is unchanged**; the CTO's brief allowed at most the script. Its 13 tests pass.
4. **Not changed, carried to Phase 20:** the stale `AnalyticsEvent` comment in `src/types.ts` (Task 1 changes nothing in `src/`).

## ADR change-log entries (D-19-37: no ADR edited)

- **The renumbering** of the collisions: 19-10's 44–49 are 99–104, 19-11's 53–57 are 105–109, 19-14's 81–86 are 110–115; the unnumbered entries of 19-01, 19-05, 19-06, 19-16 and the fixes are 116–131.
- **132.** ADR-001 §4.7 terms (D-19-44): copies of one deployment share one machine in 2.0, stated in the docs; copies on several machines are the first item after 2.0.
- **133.** ADR-002 §3 method: the benchmark's client sends without a per-request abort signal (board decision 2026-12-10).
- **134.** ADR-001 §4.6: one compaction's lock hold grows with the live state; incremental compaction in Phase 20; the low-disk skip warns.
- **135.** ADR-002 §3: on a fast disk the journal's encoding CPU dominates (about 7 ms at N=32); an optimisation target.

## Task 2: the release guard, as the board decided (2026-12-10)

**The decision (item 9): two switches.** `package.json` has `"mcpack": { "enforceReady": true, "sameUserCheckReady": false }`; the guard publishes only when both are exactly `true`. `enforceReady` rests on D-19-36's evidence, all passing, with the judged durable run; `sameUserCheckReady` was pre-approved on 2026-12-09, and Phase 21 sets it, with the board's OK, once its separate-OS-user start-up check (ADR-001 decision 11) is built and tested. Recorded in `19-PHASE-GATE.md` ("Release guard decision"), with a Phase 21 carry list, and in `ROADMAP.md`'s Phase 21 entry.

**Commits** (after merging `feat/19-sealed-journal` at `c0b9feb` with `--no-ff`, `bd74edd`):

| Commit | Change |
|---|---|
| `62a8a7a` | chore: the guard needs both switches; each refusal names the switch and what it waits for; a missing or non-boolean switch is refused; only own properties count; the "No build before Phase 19 can enforce" text is gone; still `process.exitCode`, never `process.exit` |
| `e395997` | chore: `package.json`: `enforceReady` true, `sameUserCheckReady` false (after the guard, so no commit on the branch has a `package.json` the guard would let through) |
| `5c7a36d` | chore: `test/release-guard.test.ts`, 50 tests: every combination of the two switches (36), what each refusal names, a `__proto__` key, the fail-closed shapes, the repository refused naming Phase 21, and no `process.exit` (the source, and an `--import` spy on every run). A trailing `process.exit` fails 49 of them; a guard ignoring `sameUserCheckReady` fails 40 |
| `bc7f258` | docs: `19-PHASE-GATE.md`: "Release guard decision", the Phase 21 carry list, item 9 and review item 1 decided |
| `c13cce5` | docs: the CHANGELOG's release-guard bullet (two switches) |
| `a420a7a` | docs: the landing page: `tools/list` returns `search_tools`, `declare_intent` and `call_tool`; "Wrap, Proxy or Build"; the hero's proof strip says 3 tools |
| `24dc849` | docs: `ROADMAP.md`: Phase 21 carries setting `sameUserCheckReady` |
| (this) | docs: this summary |

**The guard's refusal for the repository** (exit 1, one line on stderr):

```
MCPack release guard: publishing is refused. mcpack.sameUserCheckReady is false: Phase 21's separate-OS-user start-up check doesn't exist yet (ADR-001 decision 11), so a build could enforce where the agent can act as the gate's OS user. Phase 21 sets it to true, with the board's OK, once that check is built and tested.
```

**Gates (Node 22.23.3, one `&&` chain at `24dc849`, exit 0):**
- the plan's Task 2 verify, except `gh pr checks`: `enforceReady` is `true`; `test/release-guard.test.ts` 50 of 50; "Release guard decision" and "CI run" in the phase-gate record. `gh pr checks` can't pass yet: no PR exists for the unpushed branch ("no pull requests found for branch");
- typecheck, `typecheck:test`, build;
- `test:coverage`: 96 files, 4,126 tests, statements 99.49% (14,643 / 14,717);
- `cmp README.md docs/docs.md`; `check:invisible`, 568 files clean;
- `node scripts/release-guard.mjs` exits 1 and names Phase 21;
- after the last commit: the private-terms grep over tracked files and over every commit message since `c0b9feb` (0 and 0), and no absolute local paths in added lines (0).

**Not changed, for the CTO:** `CLAUDE.md` still says the guard blocks publishing "until Phase 19 sets `mcpack.enforceReady: true`", and `STATE.md` still lists setting `enforceReady` as to do; `STATE.md` is updated with the merge.

**Remaining for Task 2:** the CTO's private-content check, the push and a draft PR; watching every CI job (`journal-multi`, `journal-macos` and `latency` among them), separating expected red from unexpected red, and recording the run in the phase-gate record; the board's merge approval; `STATE.md`, ROADMAP's 19-18 tick and Phase 19's line.

## Docs pass for the duty review (19-FIX-duties), 2026-12-10

After Task 2, the board had the duty mechanism reviewed independently (Gemini 4 Neon, a fresh Claude reviewer, and Codex, which OpenAI's safety filter stopped three times after it confirmed I-1, I-2, I-5, I-6 and I-7). The board approved fixing everything in Phase 19; engineers A to D did, merged into `feat/19-sealed-journal` at `0a5710d`. This pass merges that (`--no-ff`) and brings the docs and the record up to it. Nothing in `src/` or `test/` changed here.

| Commit | Change |
|---|---|
| `7268bd2` | merge: `feat/19-sealed-journal` at `0a5710d` |
| `b7ad56e` | `docs/journal.md`: single duties (a paused holder taken over about 15 to 16 s after its last beat, on the steady clock; a just-started copy waits 15 s; the freed-lock watch; the takeover, lost, gave-up and heartbeat lines; the sweep's stop and `holds.sweeps`), the kept file's deletion and its warning, the restart behind two compactions, the messages table |
| `7047cfe` | `docs/evidence.md`: configured file sinks, stale drain holders and remote checkpoints, the startup extend, the 15 to 16 s takeover |
| `f108031` | `docs/approvals.md`: the 15 to 16 s takeover, two copies binding at once, TCP `port: 0` |
| `cf5fa23` | CHANGELOG: the duty review's behaviour changes and operator lines in the upgrade notes; known limits |
| `b2ae6f0` | `19-PHASE-GATE.md`: "Duty review (19-FIX-duties)"; the board's answers (item 8's six security fixes, items 4, 5 and 7); item 14; ADR items 136 to 139; Phase 20 carry items 19 to 26 |
| (this) | this section |

Every "about 20 s" takeover statement this plan wrote now gives the new figure; the record keeps the old one only beside the new. The README needed no change. Gate for this pass, at the branch head: `cmp README.md docs/docs.md`, `npm run check:invisible`, and the privacy greps over tracked files and over commit messages since `0a5710d` (0 and 0); no local paths in added lines. No tests were run here: the CTO runs the full gate on `0a5710d`.

## Docs follow-up: NEW-1, DU-6 and CL-1 (2026-12-11)

`feat/19-sealed-journal` at `0ebab35` brought C's CL-1 test fix, A's DU-6 fix (a retry waits for a running beat; a killed holder's duty moves in 5.03 to 5.04 s again) and NEW-1 (a holder's fence follows its restated record after another copy's compaction; a warning once per claim), found by the Claude reviewer's re-test.

| Commit | Change |
|---|---|
| `aed3e14` | merge: `feat/19-sealed-journal` at `0ebab35` (`--no-ff`) |
| `762aa7c` | `docs/journal.md`: NEW-1's behaviour, the fence-refused warning (single duties and the messages table, noted as inferred), A's sentence on the narrow startup overlap (I-9's own write, the re-test's NEW-3) |
| `1fa2655` | CHANGELOG: the warning among the operator lines, NEW-1's behaviour; known limits: the warning is inferred, the narrow startup overlap, the resumed copy's overlap (about 0.1 s measured since DU-6) |
| `c829807` | `19-PHASE-GATE.md`: NEW-1, the DU-6 regression and CL-1 in the findings table; the Claude re-test's verdicts; a placeholder for Gemini's re-test; Phase 20 carry items 27 and 28 |
| (this) | this section |

Gate, at the branch head: `cmp README.md docs/docs.md`, `npm run check:invisible`, and the privacy greps over tracked files and over commit messages since `0ebab35` (0 and 0); no local paths in added lines. No tests run here.

## Docs fix: the fence warning's wording (2026-12-11)

`feat/19-sealed-journal` at `6e8c19d` (`4289f83`, `--no-ff`) brought A's rewording (`29a4478`): `MCPack: warning: the <duty> duty's fence went stale while this copy held it (epoch <n>): its epoch record was restated under a new version, as another copy's compaction does, so commits made with the old fence may have been refused. The fence is renewed; this is logged once while this copy holds the duty.` The line is inferred from fences handed out, and the sweep's timer and the compaction check hand fences out routinely just to check the duty is still held. So `docs/journal.md` (single duties, the messages table) and the CHANGELOG's known limit now say the copy logs when it had handed out fences since its last look, and that the line can appear without any refusal; the phase-gate record's NEW-1 row quotes the new text. No old copy of the text was left in the record or this summary. Gate: `cmp README.md docs/docs.md`, `check:invisible`, and the privacy greps over tracked files and commit messages since `4289f83` (0 and 0).

## Last record update before the board: both re-tests (2026-12-11)

After merging `feat/19-sealed-journal` at `0dfa40c` (`e4a2e0e`, `--no-ff`; no content change), the phase-gate record's duty review section has both re-test verdicts: the Claude reviewer's NEW-1 re-check (NEW-1 closed; epoch plus writer can't let a copy that lost a duty keep committing; safe to merge) and Gemini's stage-3 re-test of the final code (`0dfa40c`: every issue closed, N-2 deferred, the departures sound, safe to merge, with its key numbers). Board review item 14 is ready for the decision: accept F-1 and the duty fixes as built, with both reviewers' "safe to merge". Gemini's four non-blocking follow-ups (R-1 to R-4) are on the Phase 20 carry list. Gate: `cmp README.md docs/docs.md`, `check:invisible`, and the privacy greps over tracked files and commit messages since `e4a2e0e` (0 and 0). No tests run here.

## Task 2: the board's checkpoint is done (2026-12-10 and 2026-12-11)

After merging `feat/19-sealed-journal` at `14c9389` (D's evidence-sink test fix: the I-5 and T3d tests wait for the evidence they count, since a call's `completed` record is written after it answers; a test race found by CI, not a product problem), the board's decisions are recorded:
- `19-PHASE-GATE.md`: a "Board decisions (2026-12-10 and 2026-12-11)" section, and every review-list item marked decided. Item 4, "evidence first", accepted, with "carry unconfirmed evidence forward at compaction" as Phase 20 carry item 30, alongside the evidence-ledger sink work; item 13's soak dispatch folded into carry item 16.
- `STATE.md`: Phase 19 complete pending the board's merge approval; the decisions; Phase 20 next, with its carry list.
- `ROADMAP.md`: 19-18 ticked, complete except the merge approval; the progress row 18 of 18.

**Remaining: the board's merge approval**, requested next, after the final CI run, which the CTO records in the phase-gate record. Gate for this update: `cmp README.md docs/docs.md`, `check:invisible`, and the privacy greps over tracked files and commit messages since `e4f280b` (0 and 0).

## Task 2 done: the merge (2026-12-11)

The PR's final commit (36e27c3) passed all 12 CI jobs, and the board said "merge". Phase 19 was squash-merged to `main` as b444e33 (PR #4). CLAUDE.md was refreshed in PR #6 (824d5eb), and `main` passed all 12 CI jobs. `soak.yml` was dispatched once on `main` and passed (T-S1; numbers in `19-PHASE-GATE.md`). STATE.md, ROADMAP.md and PLAYBOOK.md now show Phase 19 merged and Phase 20 next.
