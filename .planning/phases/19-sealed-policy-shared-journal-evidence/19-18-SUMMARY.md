---
phase: 19-sealed-policy-shared-journal-evidence
plan: 18
status: Task 1 complete; Task 2 waits for the board (item 9, the release guard; then push, PR, CI, STATE.md)
requirements: []
---

# 19-18 Summary: closing Phase 19 (Task 1)

Branch `plan/19-18-closeout`, cut from `feat/19-sealed-journal` at `aa8714a`, Node 22.23.3. Not pushed, not merged. **Task 1 is done; Task 2 waits for the board.**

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
| `98e7538` | docs: `journal.md`: several copies on one machine (D-19-44), how they share the journal, the single duties and their timings (a paused holder within about 20 s), the generation drain (exit 75), the stopped-writing line, the two-copy cost as measured, stopping a copy, Windows through WSL |
| `afcbd9b` | docs: `evidence.md`: which deployments keep evidence, what a record holds, the three profiles, the record conventions, the 20 s takeover, the sink trailing after the last copy stops, `checkpoints.jsonl`'s growth |
| `91a3cc4` | docs: `manifest.md` cleanup now that the `mcpack` bin ships; the escaped-duplicate example restored; `mkdocs.yml` nav gains the manifest, journal and evidence pages |
| `36a8418` | docs: `approvals.md`: examples with a manifest and a journal, `--journal` in the CLI examples, the 20 s takeover |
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

**After the last commits** (docs and planning only), at the branch head: `cmp`, `check:invisible`, the verify's greps and `! node scripts/release-guard.mjs` again, and the privacy checks: the private-terms grep over `git ls-files` (0), over every commit message since `aa8714a` (0), and no `/Users/`, `/home/`, `/mnt/c/`, `/private/tmp`, `.nvm/versions` or `.claude/` in added lines (0).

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

## Task 2: waiting for the board

The board's checkpoint uses the phase-gate record's **Board review list**. After the board answers:
1. **Item 9:** set `package.json` `mcpack.enforceReady` to `true`, and `"sameUserCheckReady": false` if decided; change `scripts/release-guard.mjs` (it requires both) and `test/release-guard.test.ts` so the repository's own `package.json` passes or refuses exactly as decided; a "no `process.exit`" test can join it.
2. Write "Release guard decision" in `19-PHASE-GATE.md`; update the CHANGELOG's "Release guard" bullet (it says `enforceReady` is `false` today) and, if needed, the README's status line.
3. The CTO's private-content check, push, a draft PR; the executor watches every CI job (`journal-multi`, `journal-macos`, `latency` among them), separates expected red from unexpected red and records the run here.
4. The board approves the merge; `STATE.md`; ROADMAP's 19-18 tick and Phase 19's line.
