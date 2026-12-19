# 21A-27b summary: the contracts page and Appendix B

Branch `plan/21a-27b-contracts-doc`, from `c1e5c28`. Gates on Node 22.23.3.

## Board checkpoint

Did not fire. Every Appendix B item could be written on the page without changing a signed contract. Nothing needed a code change. One stale comment is left for the gate (below, S1).

## Commits

| Commit | What |
|---|---|
| `f3bca19` | test: vectors S, A and L rebuilt at their legal maxima (1,024-byte facts, a 27-character plan ID) |
| `12b0c55` | docs: Appendix B takes B-21A-1 to B-21A-37, the measured vector figures and the draft's off arithmetic (B.3, B.4) |
| `b6d10c1` | docs: the page states `_meta`, fitting, `argHash`, `toolError`, `destination`, D9 and metrics as built |
| `f640e73` | docs: the page adds holds from two engines, watch mode, the enforce check and the mode across copies |
| `8ded0e1` | test: `test/contracts-doc.test.ts` (93 tests) |
| `5d387bf` | docs: page status marks, the stricter-than-draft list (B.5) and the CHANGELOG line |

## The B-21A checklist

Each row is in `ADR-004-v1-HISTORY.md` Appendix B (B.3) and in `test/contracts-doc.test.ts`'s table, with the anchor below; the test fails when the row, the anchor or (where the page states it) the page phrase goes missing. Operator-level items (27c) and internal ones are in the history only.

| Item | Page section | Grep proof (anchor in code or docs) |
|---|---|---|
| B-21A-1 | §13.4 | `src/enforce/report.ts` "doesn't fall back to watch mode" |
| B-21A-2 | §13.4 | `src/enforce/config.ts` "config.mode is gone in 2.0" |
| B-21A-3 | §13.4 | `src/types.ts` `readonly launcher: {` |
| B-21A-4 | §13.4 (`developer_approver`) | `src/enforce/checks/developer-approver.ts` "same-user convenience" |
| B-21A-5 | §13.4 (writer record), §6.4 (format 2) | `src/journal/format.ts` `WRITER_KEYS_V0` |
| B-21A-6 | §13.5 | `src/manifest/fingerprint.ts` `fingerprint: 2,` |
| B-21A-7 | operator-level (27c) | `src/proxy.ts` "after the check and before the upstream starts" |
| B-21A-8 | §4.5 (progress relay) | `src/meta/relay.ts` `RELAY_LIMITS` |
| B-21A-9 | §4.5 (a result's _meta) | `src/meta/result.ts` `HOST_ACTION_META_NAMES` |
| B-21A-10 | §9.1 | `src/holds/hold-store.ts` `fittingArgHash` |
| B-21A-11 | §6.4 | `src/holds/admit.ts` `hold.approvers_incompatible` |
| B-21A-12 | §9.8 | `src/evidence/buffer.ts` `evidence_unavailable:` |
| B-21A-13 | §7.2 | `src/approvals/rule-ar.ts` `| 'watch_mode'` |
| B-21A-14 | §13.1 | `src/metrics.ts` `readonly wouldHold: number` |
| B-21A-15 | operator-level (27c) | `src/identity/static.ts` "never run over HTTP, in any mode" |
| B-21A-16 | operator-level (27c) | `src/approver/listener.ts` `APPROVER_SOCKET_UNDER_TMPDIR` |
| B-21A-17 | §9.8 | `src/journal/format.ts` `['torn_tail', 'accepted_truncation']` |
| B-21A-18 | §9.9, evidence-rules.md | `src/plans/plan-store.ts` `plan.engine_deny` |
| B-21A-19 | operator-level (27c) | `src/proxy.ts` `secretFiles` |
| B-21A-20 | §13.5 part 2 | `src/evidence/buffer.ts` `isFencedBatch` |
| B-21A-21 | §2.4 | `src/state/records.ts` `export function fitRecord` |
| B-21A-22 | operator-level (27c) | `examples/e2e/run.ts` `watch` |
| B-21A-23 | §2.4 (hold limits) | `src/serve.ts` "1 to 64 UTF-8 bytes" |
| B-21A-24 | §9.10 | `src/pipeline/stages.ts` `parseSent` |
| B-21A-25 | operator-level (27c) | `src/enforce/checks/upstream.ts` `upstreamCode` |
| B-21A-26 | operator-level (27c) | `src/enforce/node-options.ts` |
| B-21A-27 | operator-level (27c) | `src/enforce/sudo/defaults.ts` `env_keep` |
| B-21A-28 | §2.4, §6.4 | `src/holds/admit.ts` `hold.too_many_rules` |
| B-21A-29 | §6.4 | `src/holds/hold-store.ts` `hold.legacy` |
| B-21A-30 | §13.5 | `src/manifest/fingerprint.ts` `durableWaitTimeoutMs` |
| B-21A-31 | internal (HISTORY only) | `src/holds/admit.ts` `carriedAdmission` |
| B-21A-32 | internal (HISTORY only) | `src/serve.ts` `snapshotForStartup` |
| B-21A-33 | §9.8 | `src/pipeline/refusals.ts` `UNAVAILABLE_TEXT` |
| B-21A-34 | internal (HISTORY only; journal.md) | `src/journal/switch.ts` "the content-key switch would carry" |
| B-21A-35 | §9.4 (destination) | `src/evidence/sink.ts` `readDestination` |
| B-21A-36 | operator-level (27c) | `src/evidence/file-sink.ts` "group or others" |
| B-21A-37 | §13.5 part 3 | `src/evidence/buffer.ts` `isFencedBatch` |

Page sections added or rewritten: §0.3, §0.4, §1 (three rows), §2.3, §2.4 (fitting and hold limits), §4.5 (new), §6.4 (new), §7.2, §9.1 (`argHash` table), §9.2, §9.3, §9.4, §9.8, §9.9, §9.10 (new), §13.1 (a `copy` and counts members block), §13.2 (two lines), §13.4 (new), §13.5 (new), §14.1 and §3.4 (one sentence each).

## Stricter than the draft (the page describes the code)

Listed in full, with file cites, as B.5 of the history (18 items). The main ones for the gate:

- the `sudo` reader (`src/enforce/sudo/defaults.ts`, `sudoers.ts`): `env_check`, `env_file`, `runchroot`, CRLF, "can't be judged" refusals;
- `privileges` reads the saved group ID and a list of runtime groups (`src/enforce/checks/privileges.ts`);
- an enforce copy refuses any approver socket under the temporary directory (`src/approver/listener.ts`, `src/enforce/socket.ts`);
- the strict native-form test and the wider refused list (`src/enforce/binary.ts`, `refused-names.ts`);
- `declaredPrograms`' detail is printed nowhere in 2.0 (`src/enforce/checks/upstream.ts`);
- secret files refused for non-UTF-8 and read errors (`src/proxy.ts`);
- a journal with an `'unrecorded'` gap no longer opens (`src/journal/format.ts` `GAP_CAUSES`);
- **S1:** the `PERSISTED_LIMITS` doc comment in `src/contracts.ts` still says a call whose worst-case `authorized` record wouldn't fit is denied at hold time. Admission now measures exact sizes. The comment is in a block the page compares word for word, so fixing it is a `src/` edit; I left it.

## Failure-mode demonstration

1. The page loses `developer_approver` from the checks paragraph of §13.4: `AssertionError: the page lost developer_approver: expected -1 to be greater than -1` (the test "the eleven check IDs, in the order the check runs them"; 92 passed, 1 failed). Reverted.
2. `src/enforce/check.ts` renames `wsl` to `wsl2`: `AssertionError: the page lost wsl2` (same test; 92 passed, 1 failed). Reverted.

Both runs were on a clean tree; the final run is 93 passed.

## Figures

CTO notes taken in: R1 and R2 15,913 and R3 8,500 (27 bytes under the draft; 07b). Measured by 21A-23 and put in B.4: A 8,747 (draft 8,812), L 14,146 (14,528), S 4,156 / 4,139 / 4,131 (4,139 / 4,122 / 4,117), H1 6,226, H3 14,279, H5 14,356, H2 12,063 and M 3,911 as drafted, HS 14,822 to 16,756 (four alternates fit, five refuse), E 11,223, D 4,960, W 18,594 / 16,452 / 11,505, W-raw 31,349 / 9,849, P 1,230 record bytes spare. The `gap` record lost `gapCount` with the cause `'unrecorded'`, recorded in B.4. §2.3's prose now says an ordinary principal holds up to the 8 KiB bound and a principal over 2,048 bytes is refused `hold.request_too_large`. S, A and L are rebuilt at their legal maxima in `test/evidence-records.test.ts` and asserted at the figures above.

## Test files outside `files_modified`

- `test/evidence-records.test.ts` (S, A, L rebuilt at their maxima; the CTO's note).
- `test/contracts-doc.test.ts` is new and in the plan.
- `docs/evidence-rules.md` needed no change: `test/evidence-vocabulary.test.ts` passes on the final tree in both directions.

## Gates

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` (after staging) | 868 files clean |
| `npm run test:coverage` | 142 files, 6,911 tests pass; statements 99.39% |
| `cmp README.md docs/docs.md` | identical (neither edited) |
| private-terms grep on every changed file | 0 |
