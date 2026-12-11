---
phase: 20-adapter-conformance-and-e2e-example
plan: 15a
status: complete
board_checkpoint: not triggered (no revision changes a board decision; carry 30 is built after 2.0, so 2.0 needs no format change)
---
# 20-15a Summary: ADR-001, ADR-002 and ADR-003 revised for Phases 17 to 19 (D-20-11, D-20-14; carry 30's design, Q7)

ADR-001, ADR-002 and ADR-003 each end with one "Revision (Phase 20)" section. Each records what Phases 17 to 19 built and decided that changes the ADR, by change-log item and source, with code references checked at `576920b`. ADR-001's gate-time rule (RT-20) is rewritten for D-18-51 in its three places, and the monotonic carry stays only as history ("replaced by D-18-51"). ADR-001's revision also holds carry 30's design, marked as built after 2.0 with carry 1, and its open questions. Appendix C lists every amendment by item, and names the items that went to ADR-004 v1 instead. Docs only: no source, test or user doc changed.

**Commits** (`plan/20-15a-adr-revisions`, from `feat/20-conformance-e2e` at `576920b`; not pushed, not merged):

| Commit | Change |
|---|---|
| `1004cdf` | docs(20-15a): ADR-001 revision (Phase 20); RT-20 rewritten for D-18-51 |
| `55cbc3a` | docs(20-15a): ADR-002 revision (Phase 20) |
| `89bafaa` | docs(20-15a): ADR-003 revision (Phase 20) |
| `8ea0eeb` | docs(20-15a): ADR-004 v1 Appendix C, the ADR-001/002/003 amendments |
| this summary | docs(20-15a): summary |

## Task 1: the three revision sections, and RT-20

**RT-20, rewritten for D-18-51** in `ADR-001-session-identity-and-state.md`:
- §4.4's "The gate's time" (was `:186`): the system clock in whole milliseconds, never below the high-water mark; within 5 s the time holds at the mark; more than 5 s behind raises the clock alarm and refuses approval decisions, dead-letter actions, plan-gated calls and `declare_intent`; header times across copies, the mark restored from the journal, copies within 5 s (D-19-18); `mcpack journal clock-reset` for a forward step (D-19-19); no monotonic term.
- The T-T1 and T-T2 rows (were `:431-432`): T-T2 now says a forward step isn't detected and `clock-reset` recovers from it, and that a step over 5 s raises the alarm. Both rows' status reads "Built (19-14) … PASS at the Phase 19 gate".
- The RT-20 summary (was `:526`) keeps its text and adds the history: replaced by D-18-51 on 2026-12-09.

**Items per ADR** (each section ends with its "Items taken" line):

| ADR | Items | Outside the numbered log |
|---|---|---|
| ADR-001 | 76: 3, 19, 20, 23, 24, 25, 27, 30, 31, 33–35, 40–51, 55, 63–65, 69, 71–77, 79–81, 83, 85, 88–92, 94–102, 104, 110–118, 120, 122, 124, 129–132, 134, 136, 137, 139 (b) | Phase 17 identity (D-17-13, -18, -23, -24, -38); the store guard; 20-02's and 20-04's amendments; carry 30; §4.8 and the release guard; D-19-38 |
| ADR-002 | 11: 1, 6, 17, 28, 36, 50, 78, 126, 127, 133, 135 | The SDK 2.x port and modes (D-17-04 to D-17-07, D-17-09, D-17-28, -29, -32, -34 to -36; D-18-50; D-19-10, D-19-42, D-19-44) |
| ADR-003 | 10: 2, 12, 13, 14, 15, 16, 18, 19, 86, 138 | The binding as built (D-18-12 to D-18-49); self-approval (draft §8.4); plan revoke for 2.1 (draft §8.5); late results (draft §4.3, built in 20-08) |

The exact lists are each ADR's "Items taken" line and Appendix C's table. Items 19 (ADR-001 and ADR-003) and 50 (ADR-001 and ADR-002) are in two ADRs. 20-03's amendments to items 42 and 131 and 20-04's ADR-001 entries are folded in (20-04's CTO decision 3).

**Carry 30's design** (ADR-001's revision): at compaction the snapshot restates the evidence after the sink's position, so the drain reads it from the journal and the kept file waits only for the checkpoint store, where §8 decision 9 applies. Built after 2.0 with carry 1 (Q7); nothing ships in 2.0.0. Nine open questions are listed, not answered: the signed formats, the evidence chain, the sink's acknowledgements, compaction's lock hold, disk space, the D9 buffer, the checkpoint store and the anchor, the `raw` profile, and other readers.

## Task 2: Appendix C

`ADR-004-v1-APPENDIX-C.md`: C.1, one row per item placed in ADR-001/002/003 (95 rows; item 139 split into (a) and (b)); C.2, the amendments outside the numbered log (20 rows); C.3, the closing line with the 45 items that went to ADR-004 v1 instead: 4, 5, 7, 8, 9, 10, 11, 21, 22, 26, 29, 32, 37, 38, 39, 52, 53, 54, 56–62, 66, 67, 68, 70, 82, 84, 87, 93, 103, 105–109, 119, 121, 123, 125, 128 and 139 (a). 95 + 45 = 140 = items 1–139 with 139 counted twice.

**The count** (a Node script, run on the committed tree):

```
C.1 rows: 95; C.3 items: 45; ADR "Items taken": 95
items 1-139 missing: none
in both C.1 and C.3 (whole items): none
C.1 rows not in any ADR's "Items taken": none
"Items taken" not in C.1: none
```

It reads C.1's first column, C.3's closing line (parenthetical notes such as "superseded by 20" excluded) and the three "Items taken" lines, and exits 1 on any gap, overlap or mismatch.

## Gates

Node 22.23.3, 2026-12-11, on the committed tree:

| Step | Result |
|---|---|
| The plan's verify: `grep -c "Revision (Phase 20)" …ADR-00[123]-*.md && ! grep -n "monotonic time elapsed" …ADR-001… && node scripts/check-invisible-chars.mjs` | Exit 0. Each ADR counts 1 (the heading is the only literal match); no "monotonic time elapsed"; 587 files clean |
| `grep -i -F -f ~/mcpack-local/private-terms.txt` on the four changed files | Prints nothing |
| `grep -c -i -f ~/mcpack-local/private-terms.txt`, per file | 0, 0, 0, 0 |
| `cmp README.md docs/docs.md` | Not needed: neither touched |
| Test suites, latency harness | Not run (docs only; the CTO said not to run the latency harness) |

## Choices and findings for the CTO

1. **The torn-tail bound differs between the code and the errata.** The code allows exactly 4 MiB (`src/journal/recover.ts:62`, `:592`, `TORN_TAIL_MAX_BYTES = MAX_PAYLOAD_BYTES`). The board accepted an errata reading the signed "4 MiB" as one maximum batch, 44 bytes more (`19-PHASE-GATE.md` review item 10; 19-04 deviation 3 asked to keep 4 MiB or use 4 MiB + 44). ADR-001's revision records both and decides nothing. If the errata means "+44", the code is 44 bytes stricter (it refuses where it could repair); that is a code question for the board or a later plan.
2. **Item 31's label.** The change log says "ADR-001 §4.7 item 8" (the duties), but D-19-09 (the person's turn ends at enqueue) changes §4.4's queue. Placed in §4.4, with the label noted.
3. **`quotaKey` isn't built at `576920b`** (`src/contracts.ts:30` still says `budgetKey`; draft §8.1, 20-14). ADR-003's revision says so; 20-15b should check after 20-14.
4. **ADR-003 §5.2's self-approval exception and its Decisions line** ("refused unless the rulebook allows it") are superseded for 2.0 by draft §8.4, signed 2026-12-11. The revision records the signed wording; the body text is kept, as with every other revision.
5. **D-19-27's 64 MiB trigger** (proposed) was replaced by the board's 100 MiB and twice the snapshot (item 98). Recorded as such.
6. **"Evidence first" and §8 decision 9** are two board decisions that act together: the kept file waits for the sink first, and then the deadline wins over the checkpoint store. ADR-001's revision records both; no conflict found.
7. **Beyond the plan's list, in the same files:** each ADR's History and Date lines name the Phase 20 revision; the T-T1 and T-T2 status cells changed with the rows; the other §7 rows keep their 2026-12-05 status, and the revision points to `19-PHASE-GATE.md` for the current one.
8. **The "unclear" items** of research §4.3: 47 placed in ADR-001 §4.2 (as built, D-19-15); 128 left to ADR-004 v1.
9. **Items 1–19 have a type side** (they were logged as ADR-004 changes, D-18-14). The 12 of them placed here (1, 2, 3, 6 and 12–19) are also for Appendix A.
