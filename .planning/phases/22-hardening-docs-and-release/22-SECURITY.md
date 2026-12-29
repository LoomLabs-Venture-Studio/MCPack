---
phase: 22
slug: hardening-docs-and-release
status: draft
threats_total: 121
threats_covered: 88
threats_limit: 8
threats_planned: 14
threats_open: 25
created: 2026-12-27
---

# Phase 22: the threat list, Phases 17 to 21B

One row for each threat of the threat model (`16-THREAT-MODEL.md` section 2) and for each new one since: what stops it, the code, and the test or the accepted limit. Checked against `main` at `563672f`; TM-02, TM-03, TM-07, TM-15, TM-31, TM-57, TM-63, TM-107 and TM-116 again at `6cb3d0a`, TM-117 at `6566e70`; TM-214 to TM-216 with 21B PR 12. Phase 21C's rows and the final audit come later (pieces 21 and release step 3 of `22-PLAN.md`).

**Check it:** `node scripts/check-threats.mjs`. It fails when a threat has no row or two, a named test doesn't exist, is skipped or is expected to fail, or a named limit isn't in the public docs. A named test that runs only under a condition (a platform) is listed. With `--release` it also fails while a row is planned or open. It can't tell whether a test proves its row.

## How to read it

- **ID.** TM-01 to TM-73 are the threat model's. TM-101 on are new since. TM-201 to TM-221 are the 21B contracts' section 9, rows 1 to 21.
- **Status.** `covered`: a test fails without the defence. `limit`: accepted, and in the public docs. `planned`: 21B hasn't built it; the row names the planned test. `open`: something is missing, and the row says what. `threats_open` counts planned and open rows.
- **Checked.** `mutation`: a defence of this row was removed in a scratch copy, and tests that passed before failed (93 rows). Where a row has several defences, not each one was removed. `read`: the test's assertions were read, and nothing was removed (9 rows).
- A quoted test name is the start of its title.

## Threat Register

### Identity and the HTTP edge

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-01 | Forged or misdirected token | Algorithm allow-list, signature, issuer, expiry and exactly one audience | `packages/mcpack-oidc/src/jws.ts` | `packages/mcpack-oidc/test/jws.test.ts` › "IV-2: a token whose alg is not allowlisted"; `packages/mcpack-oidc/test/jws.test.ts` › "IV-9: an audience for another endpoint"; `packages/mcpack-oidc/test/jws.test.ts` › "IV-7: exp past by more"; `packages/mcpack-oidc/test/jws.test.ts` › "IV-5: a flipped signature bit" | mutation | covered |
| TM-02 | The caller's token is passed on | The edge replaces it with a fixed marker; handlers and upstreams get no token | `src/transport/auth-info.ts` | `test/http-edge.test.ts` › "auth-info: tokenFreeAuthInfo redacts"; `test/http-edge.test.ts` › "IG-9: in the handler, Authorization is null" | mutation | covered |
| TM-03 | Static principal over HTTP | Refused in every mode | `src/identity/static.ts` | `test/identity-static.test.ts` › "SR-2, SR-3: over HTTP the static principal is refused in every mode" | mutation | covered |
| TM-04 | A token refresh resets quotas | Quota key from issuer, tenant, subject and client only | `src/identity/principal.ts` | `test/identity-http.test.ts` › "SC2: a refreshed token (new jti" | mutation | covered |
| TM-05 | Unknown key IDs force key fetches | One fetch at a time and a minimum interval | `packages/mcpack-oidc/src/jwks.ts` | `packages/mcpack-oidc/test/jwks.test.ts` › "IV-10: a steady stream of unknown kids" | mutation | covered |
| TM-06 | Spoofed or endless delegation chain | Read from the verified token only; more than 8 hops refuse it | `src/identity/principal.ts` | `test/identity-http.test.ts` › "SC2: IV-14: a delegation chain of 9 hops" | mutation | covered |
| TM-07 | Another person's plan, hold or session handle is used | Every lookup checks the owner; a foreign handle reads as unknown | `src/handles.ts`, `src/plans/plan-store.ts`, `src/holds/check-back.ts` | `test/core.test.ts` › "IH-2: another principal's handle gets the same answer"; `test/check-back.test.ts` › "CB-2: a check-back from another principal"; `test/declare-intent.test.ts` › "PH-2: a garbage handle, a compacted plan's handle" | mutation | covered |
| TM-08 | Schema-delivery state shared between clients | No state without a handle | `src/core.ts`, `src/handles.ts` | `test/core.test.ts` › "IH-3: without session_handle or implicitHandle" | mutation | covered |
| TM-09 | DNS rebinding, cross-origin pages | Host and Origin are checked before anything else | `src/transport/http-edge.ts` | `test/http-edge.test.ts` › "IG-4: Host evil.example gets 403"; `test/http-edge.test.ts` › "IG-4: Origin" | mutation | covered |
| TM-58 | Identity taken from handshake data | A source scan refuses any read of clientInfo or session IDs | `src/identity/config.ts` | `test/guards.test.ts` › "IE-2 (scan): no file under src/" | mutation | covered |

### Plans and calls

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-10 | A prompt-injected plan | Caps above which a person decides; targets named and checked; 3 above-cap requests a day | `src/plans/plan-store.ts`, `src/plans/admission.ts` | `test/plan-targets.test.ts` › "PT-1: a call on a target outside the plan"; `test/plan-targets.test.ts` › "PT-2: a plan for a sensitive tool"; `test/admission.test.ts` › "DI-5: the fourth above-cap request"; Open: no public page says that an injected call within the caps still runs | mutation | open |
| TM-11 | Splitting an action under the threshold or caps | Cumulative use per person, tool and target; rolling caps per person | `src/pipeline/reserve.ts`, `src/pipeline/stages.ts` | `test/split-action.test.ts` › "SP-1: 4,500 + 4,500"; `test/split-action.test.ts` › "SP-2: the same across two plans"; `test/reservation.test.ts` › "QU-2: plans each under the cap" | mutation | covered |
| TM-12 | A plan is widened or bound implicitly | Each gated call names its plan; the plan must list the tool | `src/pipeline/stages.ts`, `src/plans/plan-store.ts` | `test/declare-intent.test.ts` › "PH-2: a non-string plan_handle"; `test/declare-intent.test.ts` › "a held plan answers" | mutation | covered |
| TM-13 | A plan handle leaks from storage | Stored only as a keyed hash; useless to another principal | `src/plans/plan-store.ts` | Open: no test looks for a raw plan handle in the journal or the evidence; storing it raw broke only size and key-timing tests | mutation | open |
| TM-14 | Parallel calls each pass the budget check | Compare-and-set on the versions read | `src/state/memory-store.ts`, `src/journal/file-store.ts` | `test/reservation.test.ts` › "two concurrent calls with one new operation ID"; `test/support/store-contract.ts` › "SS-1: a commit whose expected version" | mutation | covered |
| TM-15 | A restart refills budgets or revives approvals | Everything is journaled and recovered before the first call | `src/journal/recover.ts`, `src/journal/file-store.ts` | `test/multi-copy/restart.multi.ts` › "T-R1 (= H-6): approve, the call runs"; `test/multi-copy/restart.multi.ts` › "T-R2: open and uncertain reservations" | mutation | covered |
| TM-16 | An uncertain run is refunded | It stays charged until an operator settles it | `src/approvals/run.ts` | `test/run-on-approval.test.ts` › "RA-2: an upstream timeout" | mutation | covered |
| TM-17 | Argument smuggling | Raw-byte scan before parsing; strict arguments against the schema | `src/transport/raw-scan.ts`, `src/pipeline/stages.ts` | `test/raw-scan.test.ts` › "RS-2: prototype keys are refused"; `test/pipeline.test.ts` › "R1-A-12: strict parsing enforces" | mutation | covered |
| TM-18 | The policy changes under an open plan | A plan keeps its policy hash; another hash ends it | `src/plans/plan-store.ts` | `test/declare-intent.test.ts` › "a held plan answers" | mutation | covered |
| TM-19 | Refusals reveal hidden tools, handles or caps | Generic texts; fixed hints about the caller's own plan | `src/plans/plan-store.ts` | `test/declare-intent.test.ts` › "TM-19: naming %s gets the generic"; `test/plan-targets.test.ts` › "PT-3: over 300 random plans"; Open: no public page says that three above-cap requests a day can still narrow a secret cap | mutation | open |
| TM-20 | Reserved arguments collide or reach the tool | Stripped before forwarding; a tool that declares one stops startup | `src/canonical.ts`, `src/gate.ts` | `test/canonical.test.ts` › "CB-6 (strip): plan_handle and hold_id"; `test/proxy.test.ts` › "a refusal after the upstream started (%s)" | mutation | covered |
| TM-21 | `call_tool` as a bypass or an oracle | The same call path and the same `Unknown tool` answer | `src/gate.ts`, `src/pipeline/stages.ts` | `test/call-tool.test.ts` › "CT-1: a role-visible tool runs"; `test/call-tool.test.ts` › "CT-3: the reserved name" | mutation | covered |
| TM-72 | Expiry and time run out of step | `notAfter` is checked under the write lock; gate time never goes back | `src/journal/writer.ts`, `src/plans/plan-store.ts` | `test/file-store.test.ts` › "refuses at append a batch whose notAfter"; `test/reservation.test.ts` › "T-T1 (in-memory)" | mutation | covered |
| TM-73 | A role grants more than it says | Tools and inherited roles are separate; overlaps, prototype names and empty roles stop startup | `src/roles.ts` | `test/build.test.ts` › "RR-1: a v2 tools entry that names a role"; `test/build.test.ts` › "RR-3: omitting roles is refused" | mutation | covered |

### Holds and approvals

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-30 | Self-approval through forged `inputResponses` | They are never read; only the approver API decides | `src/holds/mrtr.ts` | `test/mrtr.test.ts` › "MR-3 (%s): a forged" | read | covered |
| TM-31 | An approval is used twice | Only a pending hold can be approved. The batch that starts the run expects the hold's version and no earlier grant, and either alone stops a second one. The store checks this when it writes; with several copies, again under the write lock, after reading what the other copies wrote. A re-dispatch expects the hold's version and its action log's. A restart reads the decided hold back | `src/approvals/rule-ar.ts`, `src/approvals/run.ts`, `src/approvals/queue.ts`, `src/approvals/dead-letter.ts`, `src/journal/file-store.ts` | `test/run-on-approval.test.ts` › "RA-1: two approvers at once, with 100"; `test/run-on-approval.test.ts` › "RA-1: the hold's version and its grant stop"; `test/run-on-approval.test.ts` › "RA-1: a denial that lands while"; `test/multi-copy/approvals.multi.ts` › "RA-1 (cross-copy): one hold approved through two copies"; `test/dead-letter.test.ts` › "RD-7: an action carrying arguments"; `test/multi-copy/approvals.multi.ts` › "RD-7 (two copies): two operators"; `test/multi-copy/restart.multi.ts` › "T-R1 (= H-6): approve, the call runs" | mutation | covered |
| TM-32 | Approve one call, run another | The decision names the statement; the stored request must match its hash | `src/approvals/rule-ar.ts`, `src/approvals/run.ts` | `test/approval.test.ts` › "AP-9: a decision with an out-of-date"; `test/run-on-approval.test.ts` › "check 2: a stored request that opens" | mutation | covered |
| TM-33 | Forged or foreign `requestState` | MAC over the principal's key | `src/crypto/request-state.ts` | `test/check-back.test.ts` › "CB-5: a requestState is bound" | mutation | covered |
| TM-34 | Weak approver identity | Own audience; the hold's role, without inheritance | `src/approvals/rule-ar.ts`, `src/identity/config.ts` | `test/approval.test.ts` › "AP-2: an approver with another role" | mutation | covered |
| TM-35 | The approver is misled by what is shown | Target in full, invisible characters as escapes, the goal labelled as the agent's | `src/display.ts`, `src/approver/hold-view.ts` | `test/hold-view.test.ts` › "VW-1: BiDi and C1 characters" | mutation | covered |
| TM-36 | Flooding holds and plans | Limits per person and per deployment; decisions go first | `src/plans/admission.ts`, `src/holds/admit.ts` | `test/admission.test.ts` › "FL-1: one person's flood"; `test/admission.test.ts` › "FL-2: the deployment-wide bound" | mutation | covered |
| TM-37 | The client gives up before a person decides | The hold outlives the request; the agent checks back | `src/holds/check-back.ts` | `test/check-back.test.ts` › "CB-1: pending gives HeldResult again" | read | covered |
| TM-38 | A held call runs outside its plan | The run repeats every plan check on the hold's own plan | `src/approvals/run.ts` | `test/run-on-approval.test.ts` › "H-4: an approval after a policy change"; `test/check-back.test.ts` › "H-2: a check-back with a missing" | mutation | covered |
| TM-59 | A sealed request is read, moved or kept too long | AES-256-GCM bound to purpose, hold and hash; a seal limit per key | `src/crypto/seal.ts` | `test/seal.test.ts` › "RA-7: a sealed request moved" | mutation | covered |
| TM-60 | A run on approval after the rules, policy or caller changed | All re-checked before the run; the caller-status hook fails closed | `src/approvals/run.ts` | `test/approval.test.ts` › "AP-14: the caller-status hook says inactive"; `test/run-on-approval.test.ts` › "H-9: the hook throws"; `test/run-on-approval.test.ts` › "H-12: the rules changed while pending"; Limit: `docs/approvals.md` › "Without the hook, an approved call runs without asking." | mutation | covered |
| TM-61 | A check-back runs the call or reads another's result | It only reads; owner, tool and arguments must match | `src/holds/check-back.ts` | `test/check-back.test.ts` › "CB-2: a check-back from another principal"; `test/check-back.test.ts` › "H-7: a check-back with modified" | mutation | covered |
| TM-62 | The approver API is reached or its socket taken | Own listener and audience; the client checks the socket's owner and directory mode first | `src/approver/client.ts`, `src/approver/listener.ts` | `test/cli-approve.test.ts` › "CLI-1: a 0755 directory"; Open: no public page says that over loopback TCP another local process can take the port and collect approver tokens | mutation | open |
| TM-63 | Self-approval, or an approver of another tenant | Person, subject, client and every delegation hop compared; tenants must be equal | `src/approvals/rule-ar.ts` | `test/approval.test.ts` › "AP-3: approver and caller are the same"; `test/approval.test.ts` › "AP-4: the same person through another"; `test/approval.test.ts` › "AP-5: through the gate, a delegation overlap"; `test/approval.test.ts` › "AP-5: the approver in the caller's delegation chain"; `test/approval.test.ts` › "AP-15: an approver with the right role"; `test/approval.test.ts` › "AP-16: two OAuth clients of one person" | mutation | covered |
| TM-64 | An agent that runs as the gate's user | Enforce mode needs a separate OS user (TM-140 to TM-149) | `src/enforce/check.ts`, `src/serve.ts` | `test/enforce-config.test.ts` › "the public entry points never enforce"; Limit: `docs/watch-mode.md` › "A same-user agent can bypass any gate." | mutation | covered |
| TM-65 | Forged, replayed or misdirected hold events | Scope by tenant and role; signature and time window | `src/events/delivery.ts`, `src/events/verify.ts` | `test/hold-events.test.ts` › "EV-1: on a real gate, subscribers"; `test/hold-events.test.ts` › "EV-2: a captured webhook delivery" | mutation | covered |
| TM-66 | Lost hold events | An outbox in the same batch; `missed` is counted and put back | `src/events/delivery.ts` | `test/hold-events.test.ts` › "EV-1: one subscriber stalled"; `test/hold-events.test.ts` › "EV-1: a failed delivery puts" | mutation | covered |
| TM-67 | A hostile approver attestation | base64url only, at most 4 KiB, refused and never cut | `src/approvals/rule-ar.ts` | `test/approval.test.ts` › "AP-1: an attestation with other characters"; Limit: `docs/approvals.md` › "recorded unchanged in the approval's evidence and never verified by MCPack" | mutation | covered |
| TM-68 | Running a dead letter again spends twice | Each run is charged; at most 8; an override needs its role and a reason | `src/approvals/dead-letter.ts` | `test/dead-letter.test.ts` › "RD-14: a hold re-dispatched until"; `test/dead-letter.test.ts` › "RD-15: settle as not done without proofRef"; Open: no public page says that a tool server that ignores the idempotency key can apply the call twice | mutation | open |
| TM-69 | A dead letter is run with another request, or twice | Only the stored request; the action names the latest run and statement | `src/approvals/dead-letter.ts` | `test/dead-letter.test.ts` › "RD-7: an action carrying arguments" | mutation | covered |
| TM-70 | The dead-letter view reaches the wrong reader | Own role and tenant; anyone else reads `not_found` | `src/approvals/dead-letter.ts`, `src/approvals/rule-ar.ts` | `test/dead-letter.test.ts` › "RD-2: an approver without the dead-letter role" | mutation | covered |
| TM-71 | Idempotency-key poisoning | A random key, sealed; caller-sent `mcpack/` keys are removed | `src/holds/admit.ts`, `src/meta/keys.ts` | `test/dead-letter.test.ts` › "RD-11 (RT-11): across 10,000 holds"; `test/proxy.test.ts` › "RA-11 (proxy): the upstream receives exactly" | mutation | covered |

### Evidence and durable state

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-40 | A decision takes effect without its record | All bytes written and flushed before the call runs | `src/journal/fileops.ts`, `src/journal/writer.ts` | `test/journal-io.test.ts` › "IO-1: a short write of 3 bytes"; Finished calls: TM-115 | mutation | covered |
| TM-41 | Torn writes and corruption | Only a defined torn tail is cut; anything else stops startup | `src/journal/recover.ts` | `test/cli-mcpack.test.ts` › "T-C5: a byte flipped mid-file"; Compaction snapshots: TM-116 | mutation | covered |
| TM-42 | The operator rewrites or rolls back the journal | Hash chains; startup compares with the checkpoint store | `src/evidence/checkpoint.ts` | `test/checkpoints.test.ts` › "T-C4 (a): a backup restored after"; `test/checkpoints.test.ts` › "T-C4 (b): a consistent rewrite"; Limit: `docs/evidence.md` › "Records after the latest acknowledged checkpoint aren't anchored yet" | mutation | covered |
| TM-43 | Personal data in evidence | Three profiles; `minimal` holds no facts and no arguments | `src/evidence/profile.ts` | `test/evidence-profile.test.ts` › "EVD-7: under minimal there are no facts" | mutation | covered |
| TM-44 | Guessing arguments from a hash | Keyed hashes; the statement's digest is salted, and the salt is deleted | `src/holds/admit.ts` | `test/approval.test.ts` › "the persisted statement digest is the one" | mutation | covered |
| TM-45 | A full buffer or a failed disk | New calls are refused; nothing accepted is dropped | `src/evidence/buffer.ts` | `test/d9.test.ts` › "D9-1: with the sink down"; `test/d9.test.ts` › "D9-2 (disk nearly full)"; `test/d9.test.ts` › "D9-2 (journal failed)" | mutation | covered |
| TM-46 | Two writers at once | An OS lock per batch; network filesystems refused | `src/journal/locks.ts`, `src/journal/fs-check.ts` | `test/journal-locks.test.ts` › "LK-1: an exclusive lock refuses"; `test/journal-io.test.ts` › "IO-4: a 9p filesystem"; Docker Desktop: TM-118 | mutation | covered |
| TM-47 | Flushes that are false or too slow | A startup probe that warns; storage guidance | `src/journal/fsync-probe.ts` | `test/journal-io.test.ts` › "IO-6: at most 500 ms; above the ceiling"; Limit: `docs/journal.md` › "the durable-wait timeout turns a stall into refusals, not hung calls" | mutation | covered |
| TM-48 | Keys stored beside the data, or readable | Keys come from the deployment; a readable key file is refused | `src/keys/file-provider.ts` | `test/keys.test.ts` › "KP-2: key file with group or world bits" | mutation | covered |
| TM-49 | Callers grow the journal past its limits | Names, records and batches are capped | `src/state/records.ts`, `src/journal/file-store.ts` | `test/evidence-records.test.ts` › "T-S2: an over-long or unknown tool name"; `test/support/store-contract.ts` › "SS-6: a record" | mutation | covered |
| TM-54 | A weaker or retired hash method comes back | Switches are one-way; a retired key ID is refused | `src/journal/switch.ts`, `src/journal/file-store.ts` | `test/switch.test.ts` › "CP-4: a switch to a weaker method" | mutation | covered |
| TM-55 | Copies split or lose state | One journal; every batch checks the versions it read | `src/journal/file-store.ts` | `test/support/store-contract.ts` › "SS-1: a commit whose expected version" | mutation | covered |
| TM-56 | A copy decides under an old configuration | A lower generation, or the same with another fingerprint, is refused; older copies stop | `src/journal/file-store.ts` | `test/file-store.test.ts` › "T-M10: a lower generation"; `test/generation-fence.test.ts` › "is refused superseded" | mutation | covered |
| TM-57 | A stuck copy holds the write lock | Nothing takes the lock over. The others' wait is bounded and their calls are refused, and the system frees the lock when the process ends | `src/journal/wait.ts`, `src/journal/file-store.ts` | `test/multi-copy/faults.multi.ts` › "T-M7: SIGSTOP the write-lock holder"; Limit: `docs/journal.md` › "A copy that is paused or stuck while it holds the write lock stops the whole deployment." | mutation | limit |

### Protocol and clients

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-50 | Older clients avoid the protections | Every mechanism uses ordinary arguments and tokens | `src/gate.ts` | `test/eras.test.ts` › "IE-1: over %s with an %s client" | read | covered |
| TM-51 | Every tool has to be listed for some clients | `call_tool` is part of the standard surface | `src/gate.ts` | `test/analytics-integration.test.ts` › "Pr6: tools/list returns exactly" | read | covered |
| TM-52 | A sandbox or a direct connection goes round the gate | Nothing: only calls through the gate are covered | - | Open: no public page says it (Phase 22 plan, piece 19) | - | open |
| TM-53 | Instructions hidden in a tool's answer | The response hook | - | Open: Phase 21C builds it | - | open |

### New since the model: Phases 17 to 20

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-101 | The rulebook is changed without a review | Startup compares the manifest with a pinned hash | `src/manifest/manifest.ts` | `test/manifest.test.ts` › "SL-2: a manifest whose hash differs" | mutation | covered |
| TM-102 | A tool changes its schema or description before a start | The manifest pins every tool; a difference stops startup | `src/manifest/manifest.ts` | `test/manifest.test.ts` › "SL-3 (build mode): %s refuses startup" | mutation | covered |
| TM-103 | An engine writes MCPack's own rule IDs | Reserved names are refused | `src/engine/risk-engine.ts` | `test/risk-engine.test.ts` › "EC-1: a rule ID under a reserved prefix" | mutation | covered |
| TM-106 | Oversized or changing identities | Copied, checked against fixed limits and frozen | `src/identity/limits.ts` | `test/identity-limits.test.ts` › "changing every level of an unfrozen input" | mutation | covered |
| TM-107 | An approval slips in during shutdown | A closing copy answers every decision with `journal_unavailable` | `src/gate.ts`, `src/serve.ts` | `test/destroy.test.ts` › "approvals: decide and act answer journal_unavailable" | mutation | covered |
| TM-108 | A copy that lost a duty keeps committing | Each commit expects the duty's epoch record | `src/journal/duties.ts`, `src/journal/file-store.ts` | `test/duties.test.ts` › "carry 28 (20-10): the compaction duty reports" | mutation | covered |
| TM-109 | Records dropped or changed in the sink | The evidence chain is checked record by record | `src/evidence/verify.ts` | `test/journal-format.test.ts` › "detects a deleted, reordered or edited record" | mutation | covered |
| TM-110 | The gate's environment leaks to a stdio server | PATH and the listed variables only | `src/transport/upstream-stdio.ts` | `test/proxy.test.ts` › "PX-3: the child's environment is exactly" | read | covered |
| TM-113 | A content-key change resets running limits | The counters are carried to the new key | `src/journal/switch.ts` | `test/switch.test.ts` › "CP-5: after a content-key switch at noon" | read | covered |
| TM-114 | A copy misses what a newer MCPack wrote | Startup and locked reads refuse a newer format | `src/journal/recover.ts`, `src/journal/catch-up.ts` | `test/cli-mcpack.test.ts` › "21A-02: a journal of a newer format"; Open: a running copy's unlocked read stops silently and answers from old state (Phase 22 plan, piece 14) | mutation | open |
| TM-115 | A finished call's record is lost | - | `src/pipeline/reserve.ts`, `src/serve.ts` | Open: it is lost if another copy compacts just before the flush, and a copy being replaced doesn't wait for it (piece 15) | - | open |
| TM-116 | A damaged compaction snapshot is accepted | A snapshot must be whole up to the last seq it names, or it is damage that stops every reader; only an accepted truncation passes it | `src/journal/chain.ts`, `src/journal/recover.ts`, `src/journal/catch-up.ts` | `test/journal-snapshot.test.ts` › "its compaction record in batch"; `test/journal-snapshot.test.ts` › "its last batch with a byte flipped"; `test/journal-snapshot.test.ts` › "a batch another copy wrote behind it" | mutation | covered |
| TM-117 | A settlement is lost to a slow disk or lock | One held up past the durable wait goes on without its caller: if its batch loses to another copy's, it is made again, once. What is left, at a shutdown, keeps usage reserved, never given back twice | `src/pipeline/reserve.ts` | `test/settlement.test.ts` › "a late reservation's uncertain record is itself held up"; `test/settlement.test.ts` › "two copies that hold each other up in turn"; Limit: `CHANGELOG.md` › "A few settlements can stay reserved when a copy shuts down" | mutation | limit |
| TM-118 | Docker Desktop's shared folders pass the filesystem check | - | `src/journal/fs-check.ts` | Open: locks there got stuck (piece 7) | - | open |
| TM-119 | 2.0 is published before enforce mode is proven | A release switch only the board sets | `scripts/release-guard.mjs` | `test/release-guard.test.ts` › "the repository itself is refused until Phase 21" | mutation | covered |
| TM-120 | Evidence files are moved while MCPack runs | - | `src/evidence/file-sink.ts` | Limit: `docs/enforce-mode.md` › "the sink doesn't notice a replaced file and keeps appending to the old one" | - | limit |

### New since the model: watch mode (21A)

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-130 | Watch mode is taken for protection | The docs say what it is | `src/serve.ts` | Limit: `docs/watch-mode.md` › "A same-user agent can bypass any gate." | - | limit |
| TM-131 | Watch mode skips what must always be checked | Its own path keeps role, shape and size checks and records what enforce would do | `src/pipeline/stages.ts` | `test/watch-bytes.test.ts` › "the ledgers match line by line" | mutation | covered |
| TM-132 | A watch copy approves a hold | Every decision answers `watch_mode` | `src/serve.ts` | `test/watch-duties.test.ts` › "WD-3: a call hold and a plan hold" | mutation | covered |
| TM-133 | Enforce mode accepts a plan nobody approved | Plans a watch copy approved are refused, retries included | `src/plans/plan-store.ts`, `src/pipeline/reserve.ts` | `test/watch-plans.test.ts` › "a plan a watch copy approved is refused"; `test/reservation.test.ts` › "21A-19: a retry whose plan carries watch" | mutation | covered |

### New since the model: the separate OS user (21A)

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-140 | The gate runs as root or in a privileged group | Checks `root` and `privileges` | `src/enforce/checks/root.ts`, `src/enforce/checks/privileges.ts` | `test/enforce-accounts.test.ts` › "fails on each administrator group" | mutation | covered |
| TM-141 | The agent starts the gate as the gate's user | Checks `ancestor_user` and `declaration` | `src/enforce/checks/ancestor-user.ts`, `src/enforce/checks/declaration.ts` | `test/enforce-accounts.test.ts` › "any one of an ancestor's real"; Limit: `docs/enforce-mode.md` › "**Declared is the operator's word.**" | mutation | covered |
| TM-142 | The agent changes code, launcher, manifest or journal | Checks `owner` and `mode` on every part of every path | `src/enforce/walk.ts` | `test/enforce-paths.test.ts` › "EN-12a-3: T-J5, the private set"; `test/enforce-paths.test.ts` › "EN-12a-4: T-J5, the trusted set" | mutation | covered |
| TM-143 | Code enters through Node options, the environment or the working directory | Check `launcher` | `src/enforce/checks/launcher.ts` | `test/enforce-launcher.test.ts` › "launcher.env naming a launch-sensitive"; `test/enforce-launcher.test.ts` › "a different working directory fails" | mutation | covered |
| TM-144 | A sudo or doas grant beyond the launcher | Check `sudo`; what it can't judge fails | `src/enforce/sudo/judge.ts` | `test/enforce-sudo.test.ts` › "EN-14a: vectors 1 to 29" | mutation | covered |
| TM-145 | The tool server's command runs the agent's code | Check `upstream`: known programs only | `src/enforce/checks/upstream.ts` | `test/enforce-upstream.test.ts` › "config.enforce.upstreamCode not given fails" | mutation | covered |
| TM-146 | A developer approver on the same machine | Check `developer_approver` | `src/enforce/checks/developer-approver.ts` | `test/enforce-accounts.test.ts` › "developer_approver: set (any value" | mutation | covered |
| TM-147 | A failed check doesn't stop the start | Startup throws, and nothing public reaches the test seam | `src/serve.ts` | `test/enforce-config.test.ts` › "the public entry points never enforce" | mutation | covered |
| TM-148 | The machine lies to the check | - | `src/enforce/check.ts` | Limit: `docs/enforce-mode.md` › "**The gate user's account is the boundary.**" | - | limit |
| TM-149 | A stdio server acts before the pins are judged | - | `src/proxy.ts` | Limit: `docs/enforce-mode.md` › "An upstream whose start or discovery acts on something outside itself" | - | limit |

### New since the model: `_meta` and progress (21A)

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-160 | A caller's `_meta` changes what a tool does | Only listed keys with allowed values pass | `src/meta/classify.ts` | `test/meta-classify.test.ts` › "judges the first 32 keys" | mutation | covered |
| TM-161 | A result's `_meta` starts a sign-in in the client | Host-action and reserved keys are removed at every level | `src/meta/result.ts` | `test/meta-result.test.ts` › "%s keys are removed from the result" | mutation | covered |
| TM-162 | Progress floods the caller or the gate | Limits per call and per person | `src/meta/relay.ts` | `test/meta-relay.test.ts` › "per principal: a 17th call relaying"; `test/meta-relay.test.ts` › "per call: the 1,001st notification" | mutation | covered |
| TM-163 | A shared server sends progress for another call | Numbers only | `src/meta/relay.ts` | Limit: `docs/contracts.md` › "a shared upstream sees every inner token on its connection" | - | limit |
| TM-164 | Secrets in `_meta` reach the evidence | Credential-like names and long values are stored as hashes | `src/meta/evidence.ts` | `test/meta-evidence.test.ts` › "values holds scalars as forwarded" | read | covered |
| TM-165 | A held call replays the caller's `_meta` | A run sends only MCPack's two keys | `src/backend.ts` | `test/proxy.test.ts` › "RA-11 (proxy): on a run on approval" | read | covered |

### New since the model: remote tool servers (21B, section 9 of its contracts)

| Threat ID | Threat | What stops it | Code | Test, limit or gap | Checked | Status |
|---|---|---|---|---|---|---|
| TM-201 | The network reads or changes calls | TLS 1.2 or later, always verified | `src/transport/upstream-http.ts` | `test/upstream-http.test.ts` › "HU-T1: no variable or Node option" | mutation | covered |
| TM-202 | A variable weakens verification or adds a proxy | Fixed settings and an own agent | `src/transport/upstream-http.ts` | `test/upstream-http.test.ts` › "HU-T1: no variable or Node option"; `test/upstream-http.test.ts` › "HU-T4: with proxy variables set" | mutation | covered |
| TM-203 | A redirect or false address takes the credential | No redirect is followed; no trusted certificate, no request | `src/transport/upstream-http.ts` | `test/upstream-http.test.ts` › "HU-T1: no variable or Node option"; planned 21B PR 6: HU-O1 (a redirect is refused, for each outcome) | mutation | planned |
| TM-204 | A public CA certifies the wrong server | `caFile` narrows the trust | - | the limit reaches the docs with 21B PR 9 (HU-K1) | - | planned |
| TM-205 | A call runs twice | One attempt per call | - | planned 21B PR 6 and 9: HU-O1, HU-O3 | - | planned |
| TM-206 | A call that ran is reported as not sent | One flag, set before the first write; earlier attempts stay uncertain | `src/transport/upstream-http.ts`, `src/pipeline/reserve.ts` | `test/upstream-http.test.ts` › "HU-O5: the flag"; `test/not-sent.test.ts` › "HU-O6: an earlier attempt" | mutation | covered |
| TM-207 | A call waits without end | Silence and size limits | `src/transport/upstream-http.ts` | planned 21B PR 6: HU-O1 | - | planned |
| TM-208 | An approval for one account runs on another | Holds and plans are bound to the server and its secret, ended at startup and checked before a run | `src/approvals/run.ts`, `src/plans/plan-store.ts`, `src/holds/legacy.ts` | `test/upstream-binding.test.ts` › "HU-R1: a start with another tool server"; `test/upstream-binding.test.ts` › "HU-R5: an item with another binding"; Limit: `CHANGELOG.md` › "**MCPack can't see every change of account**"; built for stdio; planned 21B PR 6 for HTTPS: HU-F1 | mutation | planned |
| TM-209 | The credential reaches a log, an error or evidence | Headers are added late | `src/transport/upstream-http.ts` | `test/upstream-http.test.ts` › "HU-T3: under NODE_DEBUG"; planned 21B PR 9: HU-K1 | read | planned |
| TM-210 | The server repeats the credential to the agent | The whole answer is withheld | `src/transport/upstream-secrets.ts` | `test/upstream-wire.test.ts` › "HU-K2: a message that repeats"; planned 21B PR 9: HU-K1, with the limit on encoded forms | mutation | planned |
| TM-211 | The credential is put in the URL | Only https, and common names are refused | `src/http-upstream.ts` | `test/http-upstream-config.test.ts` › "HU-C1: the entry"; the limit on unusual names reaches the docs with 21B PR 9 (HU-K1) | mutation | planned |
| TM-212 | The agent calls the server directly | A login test at startup | - | planned 21B PR 8: HU-E2 | - | planned |
| TM-213 | A name comes to point at this machine | The address is checked on every connection | - | planned 21B PR 8: HU-E3 | - | planned |
| TM-214 | Another local user takes the server's port, or the same port on `::1` | No trusted certificate, so nothing is sent; the documented URL names `127.0.0.1` | `src/transport/upstream-http.ts` | `test/separate-user-harness.test.ts` › "TU-4: the job tries the server and its port as the agent" (the `separate-user` job, with real accounts); `test/separate-user-harness.test.ts` › "the job runs the page's own checks of the service"; `test/upstream-http.test.ts` › "HU-T1: no variable or Node option"; Limit: `docs/enforce-mode.md` › "**Any local user can stop the service**" | mutation | covered |
| TM-215 | A file tool exposes the server's own key and credential | Nothing in MCPack; the docs advise a TLS front under a third account, which no test builds. The gate's keys and journal stay out of reach (TM-216) | - | Limit: `docs/enforce-mode.md` › "**A tool that reads files or runs code for the agent undoes part of it.**" | - | limit |
| TM-216 | A compromised server reads the gate's keys or journal | In the documented deployment it runs as its own user, and the page's commands show that the account, the service and the credential are as documented | `test/harness/separate-user/tool-layout.ts` | `test/separate-user-harness.test.ts` › "TU-1 and TU-2: the job tries the gate's keys, journal and process as the tool server" (the `separate-user` job, with real accounts); `test/separate-user-harness.test.ts` › "the job runs the page's own checks of the service"; Limit: `docs/enforce-mode.md` › "A stdio tool server runs as the gate's own OS user." | mutation | covered |
| TM-217 | A compromised server lies in its results | - | - | Open: as TM-53, and no public page says it | - | open |
| TM-218 | The server changes its tools while the gate runs | Compared at each new session | - | planned 21B PR 7: HU-S2 | - | planned |
| TM-219 | The server exhausts memory or connections | Limits on size, nesting, requests and replies | `src/transport/upstream-messages.ts`, `src/transport/upstream-http.ts` | `test/upstream-wire.test.ts` › "256 levels of nesting"; planned 21B PR 9: the limit of 10 MiB per call in progress (HU-K1) | mutation | planned |
| TM-220 | Two copies use different servers | The fingerprint refuses the second | - | planned 21B PR 6: HU-F1 | - | planned |
| TM-221 | One caller changes the session for another | - | - | the limit reaches the docs with 21B PR 9; planned 21B PR 7: HU-S1 | - | planned |

## Accepted limits

The rows with status `limit`, and the words after "Limit:" in the others. Each is quoted from a public page, and the script checks the quote. The board accepted the threat model's residual risks on 2026-12-05 and the 21B contracts' limits on 2026-12-26.

## Not judged here

- Of the multi-process suites, only the tests named in TM-15, TM-31 and TM-57 were run and broken.
- `mcpack journal clock-reset` and `accept-truncation` used while copies run, and the approval connector example, have no row yet.
- TM-110's test fails on macOS before any change (issue #13's variable), so it was read there; CI runs it on Linux.

## Security Audit Trail

| Audit Date | Threats Total | Closed | Open | Run By |
|---|---|---|---|---|
| 2026-12-27 | 121 | 92 | 29 | Piece 22-10 (an agent; no human read it) |
| 2026-12-28 | 121 | 93 | 28 | QA of piece 22-10 and its fix round (agents; no human read it) |
| 2026-12-28 | 121 | 96 | 25 | TM-214 to TM-216, with 21B PR 12 (an agent; no human read it) |

**Approval:** pending
