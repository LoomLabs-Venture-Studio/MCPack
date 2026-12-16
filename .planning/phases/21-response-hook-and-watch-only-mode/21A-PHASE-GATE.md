# Phase 21A: Phase Gate Record (stub)

**Status:** stub, written by plan 21A-27a. Plan 21A-29 fills the rest: the gate commands, the success criteria and the commit hashes below, from the plans' summaries.

The signed draft (`21A-CONTRACTS-DRAFT.md`) is never edited. This section says where each of its section 8 open items went. Owners are from `21A-PLAN-OUTLINE.md` (section 2, and the coverage table in section 5). Each takes the draft's recommendation; N11 takes option (a).

## Closed in build

| Open item (draft section 8) | Built by | Commits |
|---|---|---|
| 1. The launch chain and its credentials | 21A-13a, 21A-13b | (21A-29) |
| 2. The gate's own privileges | 21A-11 | (21A-29) |
| 4. Privilege rules (`sudo`, `doas`) | 21A-14 | (21A-29) |
| 5. Progress `message` dropped in 2.0 | 21A-22 | (21A-29) |
| 6. Result `_meta` | 21A-24a | (21A-29) |
| 7. `ctx.meta` a frozen copy; `ctx.reportProgress` a no-op once settled | 21A-22 | (21A-29) |
| 8. The watch listener never listens | 21A-20 | (21A-29) |
| 9. Approvals in a watch copy (`'watch_mode'`) | 21A-20 | (21A-29) |
| 12. `mcpack enforce check` | 21A-15 | (21A-29) |
| 13. Skipped cumulative checks | 21A-17a, 21A-17b, 21A-19 | (21A-29) |
| 15. Call-side scores merged by maximum | 21A-06 | (21A-29) |
| 17. Fitting records | 21A-07a | (21A-29) |
| 18. Rules 1, 2, 2a, 10 and 11 in watch | 21A-21a, 21A-21b | (21A-29) |
| 19. Plans in watch | 21A-19 | (21A-29) |
| 20. `ancestor_user` walks the tree | 21A-11 | (21A-29) |
| 23. Static principal over HTTP refused in every mode | 21A-09a | (21A-29) |
| 25. Approvals from another machine through a TLS proxy | 21A-25 (CI job), 21A-27c (docs) | (21A-29) |
| N1. `toolError` in 21A | 21A-05 | (21A-29) |
| N4. The `cut` field | 21A-07a | (21A-29) |
| N5. `toolsCannotActAsGateUser` | 21A-11 (the `declaration` check covers `DECLARATION_NAMES`, `toolsCannotActAsGateUser` among them) | (21A-29) |
| N6. A rule's alternates under an engine's role | 21A-16a | (21A-29) |
| N8. Hold admission's stateless checks in watch | 21A-17a | (21A-29) |
| N9. Quick latency cells; one judged run | each plan's quick gate; 21A-29 (judged gated and durable runs, unconditional by CTO decision) | (21A-29) |
| N10. `SUITE_VERSION` stays 1 | 21A-03 | (21A-29) |
| N11. A deployment with neither rulebook nor risk engine: option (a) | 21A-17a | (21A-29) |
| N12. The generation fence | 21A-04, 21A-08b | (21A-29) |
| N13. The board's runs reach enforce | 21A-28 | (21A-29) |
| N14. No handler timeout in watch | 21A-17a (docs 21A-27c) | (21A-29) |
| N15. Holds and plans from before 21A | 21A-02, 21A-16b | (21A-29) |
| N16. What copies must agree on | 21A-03 | (21A-29) |
| N17. The hold limits | 21A-07b, 21A-16a | (21A-29) |
| N18. Credentials before the pins (order accepted) | 21A-09b, 21A-13b | (21A-29) |
| N19. Node's options by allow-list | 21A-13a | (21A-29) |
| N20. A timed-out authorisation | 21A-08a, 21A-08b | (21A-29) |
| N23. Admission after a switch | 21A-18 | (21A-29) |
| N24. Evidence destinations | 21A-03 | (21A-29) |
| N25. A file sink outside the journal | 21A-12b | (21A-29) |
| Not in 21A (items 10, 11, 14, 16, 21, 22, 24, 28, 30 to 21B; 27 to 2.1) | none | none |
| A-7 (ADR-001 amendments) | 21A-27a | (21A-29) |
