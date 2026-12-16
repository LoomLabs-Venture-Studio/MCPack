# ADR-004 v1, Appendix C: amendments to ADR-001, ADR-002 and ADR-003

**Plan:** 20-15a (D-20-11, D-20-14). **Date:** 2026-12-11.

ADR-004 v1 (20-15b) stays about the adapter contracts. The other changes Phases 17 to 19 made to the Phase 16 ADRs are recorded in each ADR's "Revision (Phase 20)" section:
- `../16-sdk2-identity-spike/ADR-001-session-identity-and-state.md` (with RT-20's gate-time rule rewritten for D-18-51 in §4.4, T-T1 and T-T2);
- `../16-sdk2-identity-spike/ADR-002-sdk-target-modes-latency.md`;
- `../16-sdk2-identity-spike/ADR-003-plan-binding.md`.

This appendix lists each amendment by change-log item: items 1–19 are in `18-CONTEXT.md`, items 20–139 in `19-PHASE-GATE.md` ("ADR change log for Phase 20"). Items 1–19 were logged as ADR-004 type changes (D-18-14), so those placed here also have a type side, which Appendix A records. Merged items follow D-20-14. The revisions record what was built and decided; they decide nothing.

## C.1 Change-log items placed in ADR-001, ADR-002 and ADR-003

| Item | ADR and section | The change | Full text |
|---|---|---|---|
| 1 | ADR-002 §1 | `declare_intent` listed and reachable through `call_tool`, an exception to CT-3; `notifications/tools/list_changed` | D-18-01; `18-CONTEXT.md` |
| 2 | ADR-003 §5.9 | `holdPrompt: 'none' \| 'mrtr'`; the MRTR form's one optional boolean | D-18-02, D-18-06 |
| 3 | ADR-001 §5 | `KeyProvider`, `KeyRing`, `KeyPurpose` and the `keys` configuration (merged with 23 and 120) | D-18-03 |
| 6 | ADR-002 §2 | Proxy mode: exactly one stdio upstream, `upstreams: [{ id, … }]` (merged with 17) | D-18-09 |
| 12 | ADR-003 §3 | Plan limits per tool: `PlanRequest.limits` replaces `max_calls` and `max_amount` (also ADR-004's plan types) | G1; D-18-29 |
| 13 | ADR-003 §3a | Composite and per-element targets; counters per element; `CallContext.target` an array | G3, G5; D-18-35 |
| 14 | ADR-003 §3a | A tool without a target keeps its window per person and tool | G8 |
| 15 | ADR-003 §5.4, §5.10 | Failure handling reads `sideEffects`; `'none'` never makes a dead letter | G11 |
| 16 | ADR-003 §3a, §4, §5a | The vocabulary (budget → quota, amount → measure) and the field renames; `budgetKey` → `quotaKey` is built in 20-14 | D-18-31; `20-CONTRACTS-DRAFT.md` §8.1 |
| 17 | ADR-002 §2 | The upstream gets `PATH` plus only the listed variable names (merged with 6) | D-18-30 |
| 18 | ADR-003 §3a | Canonical values in conditions, `notExists`, absent pointers, `planApproverRole`, per-part patterns | D-18-32 to D-18-35 |
| 19 | ADR-001 §4.4; ADR-003 §1 | Gate time (merged with 30, 43, 110–115): RT-20 rewritten; stage 6's `CLOCK_UNAVAILABLE` | D-18-51 |
| 20 | ADR-001 §4.1 | Store contract additions; versions are journal seqs; `StateStore` stays internal | D-19-16, D-19-17; draft §8.2 |
| 23 | ADR-001 §5 | The fifth key purpose, `principal` (merged with 3 and 120) | D-19-29 |
| 24 | ADR-001 §4.7 item 10 | `journal`, `evidence` and `manifest` configuration; the deployment ID and generation in the manifest; code-hook versions | D-19-03, D-19-07 |
| 25 | ADR-001 §4.7 item 8 | The approver listener under duties: standby, `active`, a default socket per deployment (merged with 83 and 139 (b); also ADR-004 decision 10) | D-19-22 |
| 27 | ADR-001 §4.4 | Journal format v1: the 44-byte header, frame limits, RFC 8785 JSON, CRC-32, the two-level record hash | D-19-03; 19-03, 19-04; `19-FORMAT-DRAFT.md` §2 |
| 28 | ADR-002 §3, §4 | Durable limits: each Phase 18 limit plus 2 × fsync_p99 | D-19-08 |
| 30 | ADR-001 §4.4 | Gate time across copies: header times, copies within 5 s, forward-step recovery (merged with 19) | D-19-18, D-19-19 |
| 31 | ADR-001 §4.4 | A person's turn ends at enqueue (logged as §4.7 item 8) | D-19-09; 19-07 |
| 33 | ADR-001 §4.4 | Any write, directory-`fsync` or `ftruncate` error enters the failed state | 19-03 |
| 34 | ADR-001 §4.3 | The SQLite calls and the self-check | 19-03 |
| 35 | ADR-001 §4.3 | Filesystem checks: what is refused, warned or not detected | D-19-13; 19-03 |
| 36 | ADR-002 §3 | The startup probe's parameters | D-19-12; 19-03 |
| 40 | ADR-001 §4.5 | The torn tail: stricter conditions, the 4 MiB bound and its errata, the CRLF residual | 19-04; `19-PHASE-GATE.md` review item 10 |
| 41 | ADR-001 §4.5 | The refusal message, the discard list and digest, the commands' real names | 19-04 |
| 42 | ADR-001 §4.4 | One canonical JSON function and its refusals (amended by 20-03) | 19-04; D-20-16; `20-03-SUMMARY.md` |
| 43 | ADR-001 §4.4 | A lower header time only in a clock-reset batch and the next (merged with 19) | 19-04 |
| 44 | ADR-001 §4.4 | One ordered queue per copy as built | 19-07 |
| 45 | ADR-001 §4.1 | Two-phase commit, provisional versions, conflict codes | 19-07 |
| 46 | ADR-001 §4.4 | `notAfter` checked when queued and at append | 19-07 |
| 47 | ADR-001 §4.2 | Evidence and outbox puts become journal records, indexed in the state view | D-19-15; 19-07 |
| 48 | ADR-001 §4.5 | The double-fault window closes at the next start | 19-07 |
| 49 | ADR-001 §4.7 item 10 | At startup, the latest `writer` record at the highest generation | 19-07 |
| 50 | ADR-001 §4.7 item 7; ADR-002 §3 | The durable-wait timeout: 2 s by default, configurable; late landings settled `uncertain` | D-19-11; 19-07 |
| 51 | ADR-001 §4.2 | A journal needs the manifest and keys; native Windows refused; the roles-only notice | D-19-14; 19-07 |
| 55 | ADR-001 §4.6 | The reserved space, and what an ordinary batch is | D-19-25; 19-09 |
| 63 | ADR-001 §4.5 | The checkpoint comparison: read before the lock, compare inside open, extend after | 19-13 |
| 64 | ADR-001 §4.4 | Checkpoints anchor both chains: routine and shutdown checkpoints | D-19-26; 19-13 |
| 65 | ADR-001 §4.5 | An empty declared store and the one-time confirmation (with 20-04's fix) | 19-13; `20-04-SUMMARY.md` |
| 69 | ADR-001 §4.5 | `mcpack journal verify --checkpoints` | 19-13 |
| 71 | ADR-001 §4.5 | The checkpoint messages; the "behind the checkpoint store" refusal reworded | 19-13 |
| 72 | ADR-001 §4.7 item 2 | Catch-up under the lock; fresh reads; a missing read catches up | 19-08 |
| 73 | ADR-001 §4.4 | The lock released right after `fsync` | 19-08 |
| 74 | ADR-001 §4.7 item 2 | The cross-copy cascade (`conflicts.crossCopy`) | 19-08 |
| 75 | ADR-001 §4.5 | The failed state from catch-up; the copy keeps the lock | 19-08 |
| 76 | ADR-001 §4.3 | I-worker; the 0.2 ms fairness window; a lone copy never yields | D-19-45; 19-08 |
| 77 | ADR-001 §4.7 item 10 | A superseded copy drains: exit code 75, `journal.superseded` | 19-08 |
| 78 | ADR-002 §3 | Concurrent startup probes share `fsync-probe.tmp` | 19-08 |
| 79 | ADR-001 §4.5 | A copy taking the lock writes a lost torn-tail `gap` | 19-08 |
| 80 | ADR-001 §4.7, §7 T-M9 | MC-5 judged by WB's rules | 19-08 |
| 81 | ADR-001 §4.7 item 8 | Duties as built; its "about 20 s" is superseded by 136 | D-19-21; 19-12 |
| 83 | ADR-001 §4.7 item 8 | The listener: health request, rename into place, `mcpack-approve --journal` (merged with 25 and 139 (b); also ADR-004 decision 10) | 19-12 |
| 85 | ADR-001 §4.7 item 2 | Authority reads catch up first; a superseded copy refuses them | 19-12 |
| 86 | ADR-003 §5.8 | FL-3's 2× line replaced by a human-scale limit, with the ratio reported | D-19-46 |
| 88 | ADR-001 §4.6 | Compaction as built: drop rules, its state records, its files | 19-15 |
| 89 | ADR-001 §4.6 | The kept file waits for the sink ("evidence first", board 2026-12-11); the `alarm_gap` stretch | 19-15; `19-PHASE-GATE.md` board decision 4 |
| 90 | ADR-001 §4.5 | The kept file compared by rebuilding the snapshot (with 20-04's fix) | 19-15; `20-04-SUMMARY.md` |
| 91 | ADR-001 §4.7 item 9 | A reloading copy refuses a replacement that doesn't continue what it read | 19-15 |
| 92 | ADR-001 §4.7 item 10 | The startup switch: `SwitchNeededError`, exclusive presence | 19-15 |
| 94 | ADR-001 §4.4 | 2.0 writes SHA-384 only; other methods are read only | 19-15; draft §8.3 |
| 95 | ADR-001 §4.6 | The near-cap warning | 19-15 |
| 96 | ADR-001 §4.6 | Compaction drafts before the write lock (option B) | 19-15 |
| 97 | ADR-001 §4.6 | Operation records deleted at settlement; expired and orphaned records dropped | 19-15 |
| 98 | ADR-001 §4.6 | The size trigger: 100 MiB and twice the last snapshot | Board decision 2026-12-10; 19-15 |
| 99 | ADR-001 §4.5 | `mcpack journal verify`, `restore` and `accept-truncation`: names, options, exit codes 0–4 | 19-10 (its 44) |
| 100 | ADR-001 §4.5 | Accepting a truncation: the `gap` written at the cut point first; `--after-seq 0` refused | 19-10 (its 45) |
| 101 | ADR-001 §4.5 | Restoring a backup: verify, keep the old journal by a hard link, rename | 19-10 (its 46) |
| 102 | ADR-001 §4.5 | `journal verify --json`; an incomplete last batch isn't damage | 19-10 (its 47) |
| 104 | ADR-001 §4.3 | Writer 0 reserved for offline tools | 19-10 (its 49) |
| 110 | ADR-001 §4.4 | Gate time across copies: header times, 5 s, backward steps only (merged with 19) | 19-14 (its 81) |
| 111 | ADR-001 §4.4 | The reset (FU-07) through the journal (merged with 19) | D-19-19; 19-14 (its 82) |
| 112 | ADR-001 §4.4 | The reset's `clock` record: `wall` never before the request (merged with 19) | 19-14 (its 83) |
| 113 | ADR-001 §4.4 | The alarm record's retry with the next batch (merged with 19) | D-19-18; 19-14 (its 84) |
| 114 | ADR-001 §4.4, §4.5 | `clock-reset`'s refusals and writer 0 (merged with 19) | 19-14 (its 85) |
| 115 | ADR-001 §4.4, §4.5 | The reset's limit, and its startup refusal (merged with 19) | 19-14 (its 86) |
| 116 | ADR-001 §4.7 item 11, §7 T-M9 | T-M9 measures the handoff delay | D-19-43; 19-01 |
| 117 | ADR-001 §4.3 | No `SETLK_TIMEOUT` in Node's SQLite | 19-01 |
| 118 | ADR-001 §4.7, §8 decision 5 | Option (i) with I-worker, chosen under Q10; option (ii) not built | D-19-45; 19-01 |
| 120 | ADR-001 §5 | Pseudonyms and keys under the principal key; a switch recomputes them (merged with 3 and 23) | 19-05 (b) |
| 122 | ADR-001 §4.6 | Facts on records that aren't holds are bounded, never refused | 19-05 (d) |
| 124 | ADR-001 §4.7 item 10 | The fingerprint's inputs; the route keyed under the content key | 19-06 |
| 126 | ADR-002 §3 | CI's fsync_p99 from two 1,000-sample references; full-length cells; quick runs never judged | 19-16 |
| 127 | ADR-002 §3 | The two-copy cell, reported and not judged | D-19-45; 19-16 |
| 129 | ADR-001 §4.2 | Roles-only deployments build and write no evidence | D-19-04; 19-FIX-noplan-latency |
| 130 | ADR-001 §1 | The OIDC adapter's key-set age and its clock | 19-FIX-iv14 |
| 131 | ADR-001 §1 | Lone surrogates refused at the edge, in principals and role mapping; by field path at startup (amended by 20-03) | 19-FIX-surrogates, 19-FIX-identity-surrogates; `20-03-SUMMARY.md` |
| 132 | ADR-001 §4.7 (terms) | One machine in 2.0; cluster mode first after 2.0 | D-19-44; 19-18 |
| 133 | ADR-002 §3 | The benchmark client sends without a per-request abort signal | Board decision 2026-12-10; 19-18 |
| 134 | ADR-001 §4.6 | Compaction's lock hold grows with the live state; the low-disk warning | 19-18 |
| 135 | ADR-002 §3 | The journal's encoding CPU dominates on a fast disk | 19-18 |
| 136 | ADR-001 §4.7 item 8 | Duties fixed: stillness on the steady clock, takeover about 15 to 16 s, fences follow restatements | 19-FIX-duties A to D |
| 137 | ADR-001 §4.6 | Only the compaction the record names deletes the kept file, under the lock | 19-FIX-duties B |
| 138 | ADR-003 §5.10 | An execution marked `uncertain` once; the sweep's commits fenced; its stop waits | 19-FIX-duties C |
| 139 (b) | ADR-001 §4.7 item 8 | The listener reads its inode before the rename; a fixed TCP port with several copies (merged with 25 and 83; also ADR-004 decision 10) | 19-FIX-duties |

## C.2 Amendments outside the numbered log

| ADR and section | The change | Source |
|---|---|---|
| ADR-001 §1 to §3 | The OIDC adapter package and its hardening; the static principal; `ses_` handles; elision opt-in | D-17-13, D-17-38, D-17-18, D-17-23, D-17-24 |
| ADR-001 §4.2 | The store guard: enforce mode with a rulebook or a risk engine refuses the memory store outside tests | D-18-07, D-18-36, D-18-52 |
| ADR-001 §4.4, §7 | RT-20's rule, T-T1 and T-T2 rewritten for D-18-51; the monotonic carry kept only as history | D-18-51; D-20-11 |
| ADR-001 §4.5, §4.6 | A checkpoint at the replaced head anchors the kept file; the last known anchor (`mcpack/anchor`); the confirmation written by the drain holder | 20-04 (CTO decision 3); `20-04-SUMMARY.md` |
| ADR-001 §4.6 | Carry 30's design (unacknowledged evidence restated at compaction), built after 2.0 with carry 1; its open questions | Board answer Q7 (`20-CONTEXT.md`); `19-PHASE-GATE.md` carry 30 |
| ADR-001 §4.7 item 8 | A refused fence re-read at once; epoch and writer compared everywhere; the sweep stop's bound | D-20-18; `20-02-SUMMARY.md` |
| ADR-001 §4.8 | Not built; Phase 21. The release guard's `sameUserCheckReady` stays `false` until then | Board decision 2026-12-10 (`19-PHASE-GATE.md`, "Release guard decision") |
| ADR-001 §7 | The other rows' status is as of 2026-12-05; the Phase 19 gate records each test | `19-PHASE-GATE.md` |
| ADR-001, Alternatives | SQLite as the whole store: not adopted | D-19-38 |
| ADR-002 §1 | SDK 2.x peers and Node floor; both eras; the HTTP hand-off; MCPack's stdio transport; `call_tool` gated like a direct call; FU-05; FU-01; RC-4 waived | D-17-07, D-17-04, D-17-34, D-17-35, D-17-09, D-17-32, D-17-29, D-18-50 |
| ADR-002 §2 | The engine once per process; build mode first; wrap mode as an in-process proxy; late tools refused; one machine | D-17-05, D-17-06, D-17-36, D-19-44 |
| ADR-002 §3 | Line 1 re-measured (run 6, PASS); judged-run conditions; group commit as built | D-17-28; D-18-47, D-19-42; D-19-10 |
| ADR-003 §1 | Pipeline precedence, handles, reserved arguments, a rulebook entry for every tool; `quotaKey` in plan check 1 | D-18-15, D-18-16, D-18-17, D-18-23; draft §8.1 |
| ADR-003 §3 | Admission defaults, plan caps per role, secret caps, several approver roles, pending-hold counts | D-18-18, D-18-24, D-18-33, D-18-41, D-18-42, D-18-49 |
| ADR-003 §3a | Target variants, measures as safe integers, conditions fail closed, at most 130 elements | D-18-38, D-18-39, D-18-40, D-18-45 |
| ADR-003 §4 | The per-person turn; stored results only for MCPack's own runs | D-18-46, D-19-09; D-18-44 |
| ADR-003 §5.1 to §5.4 | The run on approval and its checks; sealing; the strict fired-rule re-check | D-18-19, D-18-20, D-18-12 |
| ADR-003 §5.2 | Self-approval refused in 2.0; `selfApproval` always `false`; the field stays | `20-CONTRACTS-DRAFT.md` §8.4 (board Q4e) |
| ADR-003 §5a | Argument parsing by tool: always-on rules for every tool, full strict parsing for a tool with a rulebook entry (added by 20-15b) | D-18-37 (`18-07-SUMMARY.md`, `18-CARRY.md`) |
| ADR-003 §5.10 | Late results after `uncertain` or a settlement: signed, built in 20-08, recorded in ADR-004 v1 | `20-CONTRACTS-DRAFT.md` §4.3 (board Q5c) |
| ADR-003, not in 2.0 | Plan revoke named for 2.1 | `20-CONTRACTS-DRAFT.md` §8.5 (board Q4f); carry 6 |

## C.3 Items that went to ADR-004 v1 instead

For 20-15b's Appendix A, which gives each its disposition. **Went to ADR-004 v1 instead:** 4, 5, 7, 8, 9 (superseded by 20), 10, 11 (superseded: never shipped), 21, 22, 26, 29, 32, 37, 38, 39, 52, 53, 54, 56, 57, 58, 59, 60, 61, 62, 66, 67, 68, 70, 82, 84, 87, 93, 103, 105, 106, 107, 108, 109, 119, 121, 123, 125, 128 and 139 (a).

## C.4 Phase 21A

**Plan:** 21A-27a. **Date:** 2026-12-16. Source: `../21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md` (signed 2026-12-16), §0.4 row A-7 and S1. Each amended ADR gets a "Revision (Phase 21A)" section, as in Phase 20. These revisions record; they decide nothing.

| Item | ADR and section | The change | Source |
|---|---|---|---|
| A-7 (a) | ADR-001 §4.2 | The in-memory store is for tests only; watch mode needs the journal (the one in-place edit, line 100) | Draft §0.4 A-7, §2.9 |
| A-7 (b) | ADR-001 §4.8 (a) | A `sudo` run-as list of `ALL` or root, or a `doas` rule `as root`, is an administrator's right the declaration covers (FU-15) | Draft §0.4 A-7, §1.4 |
| A-7 (c) | ADR-001 §4.7 item 10 | The writer record carries the check's report (`enforcement: { checked, failed }`) | Draft §0.4 A-7, §1.6 (Q14) |
| S1 | ADR-001 §4.8, T-J4 (i) and (iv), §8 decision 11, the RT-01 note (Revision 2026-12-05) | Watch mode is a choice, never a fallback: `config.enforce` given and a failed check refuses startup. The "watches but doesn't enforce" bullet, T-J4 (iv), decision 11 and the RT-01 note got inline notes (CTO decision (a), extended) | Draft §0.3 (S1); CTO decision (a), `21A-PLAN-CHECK.md` |
