---
phase: 18-gate-pipeline-and-declared-plans
plan: 21
status: complete pending the board's merge of PR #3
decisions: [D-18-50, D-18-51, D-18-52]
---
# 18-21 Summary: Phase 18 close-out

**Task 1 (engineer, reviewed by the CTO in one round).** Branch `feature/18-21-close-out`, merged into `feat/18-gate-pipeline` as `0627bc2`.

- **Gate record:** `18-PHASE-GATE.md` maps success criteria 1–6 to passing tests, all 35 requirement IDs to tests or docs, and records the Phase 19 deferrals (H-6, RA-4, AP-10, RA-12(b), FL-3), the ADR-004 change log for Phase 20 (items 1–19) and the ADR-001 RT-20 rewrite (D-18-51), the 18-20 real-client results (RC-1, RC-2, RC-3 PASS; RC-4 WAIVED, D-18-50) and the board-visible items.
- **Judged latency** (Node 22.23.3, idle machine, `--reps 15`, tree `0cfec6e`): with a plan 1.241 ms (N=1) and 15.372 ms (N=32), without a plan 0.730 ms and 0.713 ms; all four PASS against D-18-47 (1.5 / 20 and 1 / 2 ms). Appended to `18-LC-latency.md`.
- **Release guard:** `scripts/release-guard.mjs` runs first in `prepublishOnly` and refuses to publish while `package.json` has `"mcpack": { "enforceReady": false }` (set here; Phase 19 flips it); 13-case test. It can't stop `npm publish --ignore-scripts` (documented).
- **Docs:** README and `docs/docs.md` 2.0 section (status box: in progress, npm serves 1.1.1, enforce mode needs Phase 19), `docs/proxy.md`, CHANGELOG upgrade notes covering every carry item and new export, `CLAUDE.md`, `STATE.md` (every open item grouped by phase), `REQUIREMENTS.md` (Phase 18 met; Phase 17 items its gate records as met), `ROADMAP.md`.
- **Review round 1:** D-18-52 (the store guard also refuses a risk engine on the memory store; startup only), the `TargetRule.each` comment (130), the two-tool wording in two docs pages, ROADMAP and Phase 17 requirement ticks, and the 18-19 verdict check tightened.
- **Gates (CTO re-run, Node 22.23.3):** typecheck, typecheck:test, build, 67 files and 3,080 tests at 99.83% statements, oidc 416 tests at 100%, `npm audit --omit=dev` clean, zero runtime dependencies, `cmp`, `check:invisible`, `ph2-timing` PASS, rc18 self-check 90/90, release guard exits 1.

**Task 2 (CTO).** Private-content check clean; pushed `11b4075`; CI run 48248931513 green on all 10 jobs; MCP-tasks revisit triggers checked (none fired). Board-visible item 3 (`mcpack-approve`) approved by the board on 2026-12-09; items 4–7 and the merge are presented with PR #3.

**Known issue in the plan:** its verify command ends `; test $? -ne 0`, so an earlier failing gate would still exit 0; this run was checked by its output. Future close-out plans use `&& ! node scripts/release-guard.mjs`.
