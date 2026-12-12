# ADR-004: Interface contracts, v0

> **Superseded by ADR-004 v1** (Phase 20, written from the contracts draft the board signed on 2026-12-11): `docs/contracts.md` ([Adapter contracts](../../../docs/contracts.md)). This file stays as the record of v0. Its history and change-log disposition are in `.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-HISTORY.md`. Since then, only the self-approval wording here changed (contracts draft §8.4).

**Status:** Accepted (board, 2026-12-05). D6 required the board's explicit sign-off on this ADR: the board gave it for `Principal` and `VerifiedToken`, and then accepted the ADR as a whole, on 2026-12-05. The full decision history is in this file: the Decisions section lists every decision, all decided.
**History:** Revised 2026-12-01 after the QA review (F-1, F-3, F-5, F-6, F-10, F-13, F-14, L-10, L-14). Revised 2026-12-04: hashes name their method (board-approved); switches made one-way and pinned to seq after QA review. Revised 2026-12-05 for the board's decisions that day: `call_tool` in the standard surface (decision 5), several server copies (decisions 8 and 9), run on approval and the agent's check-back (decision 6), and the approver API, hold events and approver attestation (decisions 10–12). The same day's CTO review and QA fix round added the caller-status hook, tenant-scoped approvers, the configuration generation and fingerprint, `CommitBatch.notAfter`, the local Unix-socket channel and the attestation format. Revised again in the red-team fix round of 2026-12-05 (A4.2; `spike/redteam/CONSOLIDATED-FINDINGS.md`): each change names its RT item. The decisions, all decided, are listed at the end.
**Date:** 2026-12-01, revised 2026-12-05
**Phase:** 16, SDK 2.x and identity spike
**Depends on:** D6 (approved 2026-11-30), which fixes the public `Principal` type; ADR-001 (state, including several copies); ADR-002 (the standard surface); ADR-003 (plan binding, holds and approvals)
**Threat model:** `16-THREAT-MODEL.md`, written first. This ADR carries R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-11, R-12, R-16, R-17, R-19, R-20, R-22, R-24, R-25, R-26, R-27, R-28, R-30, R-31, R-33, R-34 and R-35 into types.
**Change policy:** v0 is expected to change **once**, in Phase 20, based on Phases 17–19. It is frozen after Phase 21, once the last hook (responses) is in. Adapter authors can build against v0 now.
**Compile check:** the code block below is identical to `spike/src/contracts-v0.ts`. That file passes `tsc --strict` in the spike package (`npm run typecheck`), and `spike/check-contracts.ts` verifies the two match.
**What the compile check does not show (QA L-10):**
- `npm run typecheck` covers only the contracts file.
- The contracts are type-checked but **not exercised.** The prototype uses other shapes: a synchronous `get`, `Hold.argsHash`, an approver string, no stored request, and execution on the agent's retry instead of on approval.
- The prototype still writes untagged hashes: bare base64url values with no method or key name, and a literal `genesis` as the first `prev`. Nothing exercises the format in decision 9.
- The rest of the prototype has strict-mode type errors.
- Phase 17 is the first code written against these contracts.

## What the contracts cover

| Contract | Purpose | Implemented by |
|---|---|---|
| `Principal`, `VerifiedToken`, `IdentityResolver`, `PersonResolver`, `RoleMapping`, `CallerStatusCheck` | The verified caller, the authorization contract from token to role (D6), and an optional check that a held call's caller is still active | Core maps the token; adapters verify it (OIDC/JWKS) and may supply the status check |
| `RiskEngine`, `Decision`, `CallContext`, `PlanContext`, `RuleHit` | Scoring adapter interface and the decision type | Core ships a rule-only reference engine; adapters ship real engines |
| `CallToolArguments` | Arguments of `call_tool`, part of the standard surface (ADR-002 §1) | Core |
| `PlanRequest`, `Plan`, `PlanResult`, `Hold`, `HoldStatus`, `HoldRefusal`, `ApprovalGrant`, `HeldResult`, `HoldStatusResult`, `ApprovalQueue` | Plans, holds, single-use approvals, run on approval and the agent's check-back (ADR-003 §5) | Core |
| `HoldStatement`, `Requester`, `HoldView`, `ApprovalDecisionRequest`, `ApprovalDecisionResponse`, `ApprovalRefusal`, `ApprovalEvidence`, `SignedAction` | The approver API's wire shape and what an approval records (decisions 10 and 12; ADR-003 §5.2) | Core ships the API and a developer command-line approver; the approval screen is built outside MCPack |
| `DeadLetterView`, `DeadLetterAction`, `DeadLetterActionResponse`, `DeadLetterRefusal`, `ExecutionRecord`, `ExecutionErrorClass`, `ProofVerifier` | Uncertain runs kept as a dead-letter queue, and the operator actions on them (decision 10; ADR-003 §5.10) | Core ships the API; any re-run queue is built outside MCPack |
| `HoldEvent`, `HoldEventType`, `HoldEventSubscriber` | Hold notifications (decision 11) | Core ships an in-process callback and a signed webhook; subscribers live outside MCPack |
| `EvidenceRecord`, `EvidenceSink`, `Checkpoint`, `CheckpointStore` | Evidence record format, sink interface, and the checkpoint store the gate reads back at startup (Phase 19; red team RT-02) | Core ships the durable buffer, a reference file sink and an in-memory reference checkpoint store for tests; adapters ship real sinks and stores |
| `StateStore`, `CommitBatch`, `Versioned`, `RecoveryReport` | Durable state with atomic compare-and-set batches, shared by every copy of a deployment (D8 as revised 2026-12-05, ADR-001 §4.7) | Core ships memory and file stores; an adapter for copies on several machines comes later |
| `HASH_ALGS`, `HashAlg`, `Digest`, `KeyedDigest`, `SealedBlob`, `HashSetting` | Persisted hashes and sealed data that name their method, and their key if keyed (R-19) | Core |

## Decisions in the contracts

1. **`Principal` is the public identity type** (D6, R-8).
   - It carries issuer, subject, client ID, tenant, the `act` delegation chain, scopes, a stable `budgetKey` and a person-level `userKey`, built from the stable person claim the deployment configures per issuer, or from a `PersonResolver` hook (board decision on red team RT-03; ADR-001 §1).
   - It never carries the raw token. Extra claims appear only when the deployment allowlists them.
   - MCPack only maps a `VerifiedToken` to a `Principal`. Verification is the adapter's job, and issuing identity is nobody's job inside MCPack.
   - The same `IdentityResolver` verifies callers and approvers. Its `endpoint` input names the listener (the MCP endpoint or the approver API, decision 10), so the resolver checks the audience that belongs to it.
   - **`CallerStatusCheck`** (2026-12-05) is an optional third identity hook. A held call runs on approval without a fresh caller token, so a deployment can supply this check against its identity system. When configured, the run on approval calls it first, with the caller's principal as verified when the hold was created and, since the board's decision on red team RT-14, the tool and the stored role, so it answers whether the caller is still entitled to this tool; it fails closed: `false` refuses the run for good (`caller_inactive`); a throw or a timeout refuses that decision (`caller_check_unavailable`) without a grant and leaves the hold pending for a retry, with the failure recorded (ADR-003 §5.4 check 3). When it isn't configured, the residual risk in ADR-003 §5.4 stays, bounded by the hold's expiry.
2. **`VerifiedToken` mirrors the SDK's `AuthInfo`.** An `OAuthTokenVerifier` written for SDK 2.x plugs in unchanged. The issuer, subject, `act` and tenant claims travel in `extra`, as in the spike's `JwksVerifier` (`q02`).
3. **The engine never has the last word on safety.**
   - Core runs the role check, static hard rules and plan checks before the engine, and argument-dependent hard rules just before it. The engine is never called for a call that an earlier stage refused, so a caller without a usable plan never gets an answer that depends on it (ADR-003 §1 precedence table; red team RT-07).
   - A `critical` rule never maps to `allow`.
   - If the engine throws or times out, core fails closed (configurable).
   - `evaluateResponse` can only raise scores.
   - `RuleHit.detail` goes to evidence only (R-9).
4. **The wire stays narrow** (R-9).
   - The automatic-approval caps never reach the wire: `PlanResult` echoes only the limits the agent requested (board decision on red team RT-08; ADR-003 §3).
   - The wire types are `PlanResult`, `HeldResult`, `HoldStatusResult`, the fixed `PLAN_REQUIRED` text, the fixed plan-check recovery hints of ADR-003 §1 (board decision 2026-12-05, under that section's four rules: visible tools only, the caller's own plan only, generic rulebook and engine refusals, fixed text without numbers or identifiers), the fixed hold texts (ADR-003 §5.1, §5.5), and generic refusals carrying a `decisionId`.
   - Role denials stay `Unknown tool: X`, including for the inner name of `call_tool`.
   - Nothing else about rules or scores reaches the caller.
5. **Reserved names** (R-7).
   - Tools: `search_tools`, `declare_intent`, `call_tool`. These three are the standard surface that `tools/list` returns to every caller (board decision 2026-12-05; ADR-002 §1).
   - `call_tool`'s arguments are `CallToolArguments`. Its inner name gets the same role check as a direct call; a hidden, unknown or reserved inner name gets `Unknown tool: <name>`, the same text and result shape as a direct call (R-11).
   - Arguments: `plan_handle`, `hold_id`, reserved on every tool, gated or not (ADR-003 §2; red team RT-28). A call that carries `hold_id` is a check-back and never runs anything (ADR-003 §5.5).
   - A tool schema that declares a reserved argument stops startup. The gate strips reserved arguments before forwarding.
   - **Forbidden argument keys** (`FORBIDDEN_ARG_KEYS`: `__proto__`, `constructor`, `prototype`) are rejected outright, at any depth, by a scan of the raw bytes before the SDK parses the message, on top of the own-property schema check and null-prototype parsing (R-16; ADR-003 §5a, red team RT-18: the SDK's parser drops `__proto__` silently). The prototype's `k in props` check (`gate.ts:264`) accepted inherited names (QA F-10).
   - **Persisted limits** (`PERSISTED_LIMITS`): tool names 128 bytes, goal 500 characters, 16 KiB per record, 4 MiB per batch (ADR-001 §4.6, QA F-6); a held call's request and result 8 KiB each before sealing (ADR-003 §5.3, §5.4); facts 1 KiB serialized, with an over-long value stored as a keyed hash plus its length (`TruncatedFact`), as for tool names, and bound by its keyed hash in a hold statement, but only a value longer than its truncated form and never a mandatory fact such as the target (board decision on red team RT-10); an approver attestation 4 KiB (decision 12); at most 8 executions per hold (`attempts`; red team RT-22, ADR-003 §5.10); plan targets 10 per tool, 128 bytes each (`planTargets`, `targetBytes`; board decision on red team RT-05, ADR-003 §3a); fired rules and scores 16 each, IDs and keys 64 bytes; delegation chains 8 hops with subjects of 256 bytes; role names 64 bytes (ADR-001 §4.6). The gate reports metrics for the caps, with counts of shortened facts and `record_too_large` refusals, the record-size distribution, and a warning as sizes approach the caps (board decision 2026-12-05; ADR-001 §4.6).
6. **Holds and approvals bind to content** (R-6), **and an approved call runs at most once, started by the gate; an `uncertain` run is settled by an operator** (board decision 2026-12-05; ADR-003 §5 and decision 10).
   - `Hold.contentHash` is a **keyed hash (HMAC with the deployment key)** of the canonical `{tool, args}` with reserved arguments removed, written as a `KeyedDigest` (decision 9). v0 originally said plain SHA-256; QA brute-forced an unkeyed hold hash back to invoice and amount in about 52 ms (F-13).
   - `Hold.planId` is the plan the hold belongs to. The run on approval re-checks that plan and charges only it; nothing the agent sends picks the plan or starts the run (ADR-003 §5.4, F-5).
   - `Hold.approverRole` is set when the hold is created. A call that would have no approver role is denied, not held.
   - **The stored request.** The canonical request a hold will run is stored as a `SealedBlob` (AES-256-GCM under the deployment request key, `aes256gcm:<keyId>:…`), bound to the hold by its associated data, checked against `contentHash` before use, and deleted when the hold is final. A stored result is sealed the same way and kept for the result retention period (ADR-003 §5.3–§5.5). Where they live in the `StateStore` is internal to core.
   - **`HoldStatus`** follows ADR-003 §5: a hold leaves `pending` only once, by CAS, which is what makes the run happen at most once across copies. `HoldRefusal` names why an approved call didn't run, including `caller_inactive` from the optional caller-status hook (decision 1).
   - Hold expiry is capped at the plan's expiry.
   - **`ApprovalGrant`** is bound to approver, principal, hold, keyed content hash, plan and policy. It is recorded and used up in the same batch that starts the run or refuses it, so it has no separate expiry and can't be used again, across restarts and copies.
   - **`HeldResult` and `HoldStatusResult`** are what the agent sees: held, or approved and running, with `expires_at`; then the stored result, or a fixed status text. A check-back never runs anything.
   - **Dead letters** (board decision 2026-12-05; ADR-003 §5.10). An `uncertain` hold is kept as a dead letter: its sealed request stays until an operator settles it or the dead-letter retention ends (default 7 days). Every run is an `ExecutionRecord` in `Hold.executions`, with its own reservation. Operators settle a dead letter as done or not done, or re-dispatch it, each an explicit, single decision; nothing re-runs it automatically. Settling as not done without a `proofRef` that the tool's `ProofVerifier` confirms is an override: only the override role, only with a written `reason`, recorded as such (board decision on red team RT-13; QA NEW-M5). `HoldStatus` gains `not_done`. `ApprovalEvidence` also records these actions.
   - **Idempotency key** (board decision 2026-12-05; ADR-003 §5.4; revised for red team RT-11). Every run of a hold carries the same key: 128 random bits made when the hold is created (`mcpack-idk2-…`), kept inside the sealed request and the same across switches, and never shown to the agent, in events or in evidence. (The earlier key was derived from the hold ID, which the agent knows.) It travels in the build-mode handler context, and in the forwarded request's `_meta` (`mcpack/idempotency-key`, `mcpack/execution-id`) in wrap and proxy mode. `DeadLetterView.idempotencyKey` shows it. The `mcpack/` prefix of `_meta` is MCPack's: caller-sent `mcpack/*` keys are removed from every forwarded call, in every mode. MCPack never puts the key in, or otherwise invents, upstream arguments.
   - `ApprovalQueue` stays the in-process approval contract, on the MCPack handle and never exposed over MCP, like `getAnalytics` in v1.1. It now takes the verified approver `Principal`, and the gate checks the approver rule (ADR-003 §5.2) and builds the `ApprovalGrant` itself. The approver API (decision 10) is a thin HTTP adapter over it.
7. **Evidence** (R-10).
   - Records carry keyed argument hashes, and raw arguments only by opt-in.
   - **Evidence profiles: what a record may disclose** (red team RT-26). ADR-003's RA-9 demanded that no raw argument value stay in the journal, while evidence `facts` keep the amount and the target. The deployment's evidence profile now declares what evidence may hold in clear:
     - **`minimal`:** keyed hashes only. `facts` is null and `args` absent, so nothing derived from the arguments appears unkeyed.
     - **`facts`** (the default; board decision 14): the facts the rulebook declares for the tool, computed by the gate (for example the amount and the limit it was checked against), in clear; `args` absent.
     - **`raw`:** the declared facts and the raw arguments (`args`), an explicit opt-in per deployment (board decision 14). The docs set out its consequences next to the setting: a stolen journal or sink reveals request content; records are larger, so `record_too_large` refusals at hold time are more likely (decision 12); and personal data in the arguments stays until the retention deadline.

     The profile covers evidence only; what an approver is shown is decision 10's business. It is part of the configuration fingerprint (ADR-001 §4.7 item 10), so copies can't write under different profiles. RA-9's byte scan runs per profile.
   - `principalKey` is pseudonymous: a keyed hash, not the raw subject (QA L-14).
   - The chain links each record to the previous one (`prev` and `hash`).
   - Records distinguish `authorized` from `completed` and `uncertain`, and `gap` records carry a lower-bound count (D9). An `expired` record notes a hold that nobody decided in time.
   - `approval` records, and the `authorized` record of a call run on approval, carry `ApprovalEvidence`: the approver's pseudonymous key, role and kind, the statement digest, `selfApproval` (always `false` in 2.0: self-approval is refused, ADR-003 §5.2; the field stays so a later release can record an allowed one), and the opaque attestation unchanged (decisions 10 and 12). Refused approval attempts are recorded too.
   - Sinks acknowledge by sequence number and must be idempotent, because a replay after a crash can resend acknowledged records.
   - **An evidence-only chain** (red team RT-02). Every evidence record also carries `evidenceSeq` and `evidencePrev`: a contiguous chain over evidence records alone. The sink never sees state records, so without it the sink couldn't verify what it holds, and a dropped evidence record would go unnoticed there (ADR-001 §4.4).
   - **Checkpoints are optional on the sink (`checkpoints`), and count only with read-back** (red team RT-02). A sink that keeps checkpoints offers a `CheckpointStore`: a compare-and-append that accepts a checkpoint only when it extends the store's latest for this deployment, and an authenticated read of that latest, scoped to the deployment. At startup the gate reads the latest **before** it re-sends anything and refuses a journal that is behind it or diverges from it (ADR-001 §4.5). A store that can only append blindly doesn't count as keeping checkpoints. A store whose `location` is `remote` is the optional off-machine tamper alarm of ADR-001 §4.8; it is never a basis for enforce mode, which requires a separate OS user for the gate (ADR-001 decisions 10 and 11, board decisions on red team RT-01). The docs must say that tamper evidence exists only with such a store, only if it is one the operator can't rewrite, and that records after the latest acknowledged checkpoint stay unanchored until the next one.
8. **`StateStore` is asynchronous**, unlike the spike's synchronous `get`, so a shared-store adapter fits the same contract.
   - `commit` is an atomic compare-and-set batch that resolves once durable. With `durable: false` (post-dispatch records only), the batch is queued in order and becomes durable with the next batch.
   - **Several copies of a deployment share one store** (board decision 2026-12-05; ADR-001 §4.7). Each `commit` takes the OS write lock for that batch, catches up on other copies' batches, and checks `expect` against that head. `get` may be one catch-up behind; `get(key, {fresh: true})` catches up first. A stale read can only make a later `commit` conflict.
   - `open` takes the shared presence lock (or, when a hash-method switch is needed, only the exclusive one, never upgrading from shared; ADR-001 §4.7 item 10), then the write lock to recover: it validates the journal, repairs only a defined torn tail (quarantined, reported in `tornTailBytes` and `quarantineFile`) and rejects every other kind of damage (ADR-001 §4.5, F-3). It writes this copy's `writer` record (`RecoveryReport.epoch` is the writer number, which replaced the pid-based `lockTakenOverFromStalePid`, QA F-1; `RecoveryReport.configGeneration` and `configFingerprint` are the operator-set configuration generation and the fingerprint the record carries, QA M4 and NEW-M2) and releases the write lock. It refuses to open with a generation lower than the journal's highest, or with the same generation and a different fingerprint (ADR-001 §4.7 item 10).
   - A short write or an `fsync` error puts the copy's store in a failed state in which every commit rejects (F-2).
   - `CommitBatch.notAfter` makes the store refuse a batch whose time has passed when it is appended under the write lock. The run on approval uses it to re-check expiry at commit time (ADR-003 §5.4, QA M2), and so does every other batch that reserves budget, starts a run or activates a plan: a direct call's reservation and a plan hold's approval included (red team RT-20; ADR-003 §4). Time is the gate's time, which never goes backwards (ADR-001 §4.4).
   - `sharing` says which copies may share a store, replacing `shared: boolean`: `'process'` for the memory store (one copy; enforce mode uses it only in tests), `'host'` for the file store (every copy on one machine with a local filesystem), `'cluster'` for a later shared-store adapter across machines.
9. **Hashes name their method** (R-19, board-approved 2026-12-04).
   - **Format.** Every persisted hash is a string that names the method that produced it. A later switch to a stronger hash then needs no record-format change and no migration.
     - Unkeyed (`Digest`): `<alg>:<hex>`, for example `sha384:9f2c…`. The chain's `prev` and `hash`, the checkpoint `head` and every `policyHash` use it.
     - Keyed (`KeyedDigest`, an HMAC with a deployment key): `hmac-<alg>:<keyId>:<hex>`, for example `hmac-sha384:k2:51ab…`. The evidence `principalKey` uses the principal key. `argHash`, both `contentHash` fields, plan-handle hashes and hashed tool names use the content key (ADR-001 §5).
     - `alg` is one of `sha256`, `sha384` or `sha512` (`HASH_ALGS`). Hex is lowercase. `keyId` names the key and must match `[A-Za-z0-9_-]{1,32}`, checked at runtime. It is never the key, and it is never derived from the key.
     - A plan is stored under the state key `plan:${KeyedDigest}`, the keyed hash of its handle (ADR-001 §2).
     - An over-long or unknown tool name is stored in `EvidenceRecord.tool` as a keyed hash under the content key, with the name's byte length in `toolBytes` (ADR-001 §4.6). A reader tells a hashed tool name from a real one only by the presence of `toolBytes`, never by the name's text, because tool names may contain colons.
   - **The method name is part of the hashed bytes.** A record's own `hash` covers every tagged string in the record, and `prev` carries its own tag. So a label can't be swapped without breaking the chain.
   - **One active setting at a time.** The deployment has exactly one *active* method, with one content key and one principal key, used for every new hash. Older methods and keys are *verify-only*. They are accepted only to verify records up to and including the checkpoint that switched away from them, and in the `prev` of the record right after that checkpoint. A verify-only tag on any later record is rejected, with one listed exception: dead letters carried across a switch (below; red team RT-16).
   - **The method for each seq is computed, not read from the tag.** It comes from the `nextHash` of the deployment's first record, or of the restatement that opens a compaction snapshot, plus each later `nextHash` checkpoint. A verifier rejects any record whose tags don't match the method computed for its seq. The only exceptions are `prev` and `evidencePrev`, which carry the previous record's tag.
   - **How a switch is recorded.** A `checkpoint` record announces the switch in its `nextHash` field (a `HashSetting`: method, content key ID and principal key ID), and the `Checkpoint` appended to the checkpoint store carries the same setting, so the outside store records the switch too. The announcing checkpoint is hashed under the **old** method. The next record's `prev` (and the next evidence record's `evidencePrev`) is that hash, still carrying the old tag, and that record's own `hash` uses the new method.
   - **Switches happen only at startup, and count only once the sink has acknowledged them.**
     - The gate starts with the new configuration and runs the startup switch batch in this order:
       1. Write the closing records, if any (see below), hashed under the old method, in as many batches as the batch limit needs (red team RT-22, below).
       2. Write the announcing checkpoint, also under the old method.
       3. Append the checkpoint to the checkpoint store, after the startup comparison with the store's latest checkpoint (ADR-001 §4.5), and wait for the acknowledgement.
       4. Serve calls.
     - Nothing is written between the checkpoint and the acknowledgement. The acknowledgement puts the switch in the store the operator can't rewrite.
     - If the acknowledgement never comes, the gate doesn't start. It fails closed, as it does when the local journal is behind, or diverges from, the store's latest checkpoint (ADR-001 §4.5).
     - An announcement the sink hasn't acknowledged is re-sent at every start. Until it is acknowledged, the configuration can't name any other target, because that would be a downgrade or a different switch. The operator has to fix the sink.
     - A verifier given the store's checkpoints trusts their `setting` history over the local journal's.
     - **With several copies** (ADR-001 §4.7 item 10), the switching copy must be alone: it takes the presence lock exclusively, or refuses to start while other copies run. So nothing is written between the checkpoint and the acknowledgement. A running copy that finds a `nextHash` different from its own setting stops writing and exits; a copy started later with the old setting refuses to start.
   - **A sink without `checkpoints` can still switch.** The switch takes effect locally at startup, and the gate logs a startup warning that the switch isn't anchored outside. Without checkpoints there is no tamper evidence anyway (decision 7). The one-way rule still applies.
   - **Switches are one-way.** `nextHash` may name only the same or a stronger method (`sha256` → `sha384` → `sha512`), with any key change allowed. A retired key ID is never reused or made active again. The gate refuses to start with a configuration that would move to a weaker method.
   - **Key rotation follows the same rules.** A key change is a switch, and retired keys are verify-only.
   - **Items made under the old method or content key are closed at the switch, so no old tag appears after it.**
     - Only when the method or the content key changes: in step 1 of the startup switch batch, the gate closes every live hold and plan made under the old method or content key. A pending hold becomes `closed` and its stored request is deleted. A hold found `executing` becomes `uncertain`, not `closed`, because its call may have run (ADR-003 §5.4). Such a hold, and any earlier dead letter, can still be read and settled after the switch but not re-dispatched, because re-dispatch re-checks the content hash under the old key (ADR-003 §5.10). A change to the principal key alone closes nothing. The closing records refer to the closed items **by ID only** and carry no old hashes.
     - The closing record for a plan is filed under the plan's ID, not under its `plan:` key. The old `plan:${KeyedDigest}` entry is left in place but can't be reached, because lookups use only the active method and key. The next compaction drops it.
     - **In bounded batches** (red team RT-22). Closing every live item in one batch could exceed the 4 MiB batch limit, so step 1 writes the closing records in as many batches as needed, each within the limit, while the copy holds the presence lock exclusively; the announcing checkpoint follows the last. If the copy stops partway, the next start still needs the switch, since no announcement was written: it finds what is still open under the old setting and continues. Closing an item twice is a no-op. If the operator starts the old configuration again instead, the items already closed stay closed, which costs availability, not safety.
     - Closed items must be redone. A plan closed this way gets the normal "declare a new plan" refusal. Plan handles are looked up only under the active method and key. Nothing is re-hashed.
     - The next compaction drops the closed items and never rewrites them (ADR-001 §4.6). Grants tied to those holds are dropped too: a closed hold can't run, so there is nothing to replay.
   - **Dead letters carried across a switch keep their old tags, and only they may** (red team RT-16). A dead letter, or an `uncertain` tombstone, made before a switch survives it so that an operator can still settle it (ADR-003 §5.10). Its hold record keeps the hashes made under the old method or key: `contentHash`, `policyHash`, the keyed hashes of truncated facts, and (since QA LOW-7) its persisted `statementDigest` and `callerKeys`. They can't be rewritten once the sealed request is gone, and dropping them would cut the dead letter off from its evidence. Without an exception, the first settlement or compaction after the switch writes those tags into a later record, and the next startup rejects its own journal. So:
     - Step 1 of the startup switch batch also writes a `carried` record that lists, by hold ID only, every dead letter and uncertain tombstone surviving the switch, with the setting each was made under.
     - In a hold record whose ID is on that list, those fields may carry the listed setting's tags. Nowhere else: no other field, no other record, never a new hold. Everything else in the record, its own `hash` included, uses the method computed for its seq.
     - A `HoldStatement` built from such a hold contains those values, but its digest is in the active method, so the `dead_letter` record of a settlement carries no old tag.
     - The list is live state: compaction restates it in the snapshot and drops a hold from it once the hold leaves the state view. A listing anywhere other than a switch batch or a snapshot's restatement of one is rejected.
     - Such a hold still can't be re-dispatched: its plan was closed at the switch, and re-dispatch re-checks the content hash.
     - **A principal-key change** (QA LOW-7), which closes nothing, recomputes in the switch batch the `callerKeys` of every hold whose sealed request still exists, from the caller in it; only tombstones past their retention go on the `carried` list. The retired principal key stays available, verify-only, until no listed hold needs it for the self-action check; if it is gone, an action on such a hold is refused (fail closed).
     - Alternatives considered: refusing a switch while dead letters are unsettled would block an urgent key rotation for up to the 7-day dead-letter retention; closing dead letters at the switch would take away the settlement the board decided they keep.
   - **Fail closed.** The gate and any verifier reject a hash whose method or key is neither active nor verify-only for its seq (or, in a carried dead letter's listed fields, its listed setting). They never fall back to another method or key, and they never treat two hashes with different methods as equal.
   - **Start of the chain.** An all-zero `prev` is allowed only on the deployment's very first record: the method name, a colon, then zeros as long as that method's hex output (96 zeros for `sha384`, 64 for `sha256`, 128 for `sha512`). That first record is a `checkpoint` whose `nextHash` states the starting setting. After compaction (ADR-001 §4.6), the snapshot's first record links to the head of the journal it replaces, not to zero.
   - **Compaction restates the active setting.** The first record of every compaction snapshot is a `checkpoint` record whose `nextHash` restates the active setting (method, content key ID and principal key ID). It is a restatement, not a switch, and the one-way rule allows it because nothing changes. The method for every record after it is computed from that restatement.
   - **Every setting goes to the checkpoint store, and startup compares before it re-sends** (revised for red team RT-02).
     - The first checkpoint, every switch announcement and every compaction restatement are appended to the store, as are the routine head checkpoints of ADR-001 §4.4. Every `Checkpoint` carries the setting for the records after it, so the store's latest always names the current setting.
     - At startup the gate first reads the store's latest checkpoint and verifies the local journal against it: not behind it on either chain, the same hash at its `seq` and its `evidenceSeq`, and the same setting computed for its `seq` (ADR-001 §4.5). Only then does it re-send any checkpoint the store hasn't acknowledged (a first checkpoint, an announcement or a restatement), as a compare-and-append on that latest, and wait for the acknowledgement. If the read, the comparison or the re-send fails, the gate refuses to start. Until the red-team round the re-send came first; that let an older, internally valid journal re-anchor itself.
     - This applies only when the sink keeps checkpoints. Without one, decision 7's limit applies.
   - **Default method: SHA-384** (HMAC-SHA-384 for keyed hashes). SHA-384 meets the US government's post-quantum guidance for hashes (CNSA 2.0). The difference from SHA-256 is negligible at these record sizes (16 KiB or less), whether or not the CPU has SHA-256 instructions. Nothing is built yet, so changing the default now is free. A deployment may still choose SHA-256 and switch up later.
   - `EvidenceRecord.v` stays `0`, because the format changes before anyone has built against it.
10. **Approver API** (board decision 2026-12-05; ADR-003 §5.2). The approval screen is built outside MCPack. MCPack ships the doorway such a screen calls, hold events (decision 11) and a developer command-line approver.
    - **Separate from the agent-facing MCP endpoint, and never an MCP tool.** It has its own listener; it is never a path on the MCP endpoint's listener (QA L12). It speaks HTTP and accepts only `Authorization: Bearer` tokens, never cookies.
      - **Local, by default: a Unix domain socket** (QA M5) in a directory with mode 0700, owned by the deployment's OS user. On Windows, a named pipe whose access list admits only that user. Node can't check a connecting process's user, so the directory permissions decide who can connect. Before it sends a token, the developer command-line approver checks the socket: owned by its own user, a socket and not a symlink, in a directory with mode 0700 owned by that user. Otherwise it refuses to connect.
      - **TCP on loopback** only when the deployment opts in. Host and Origin are validated there (TM-09). A loopback port can be taken first by any local process, which the docs say (TM-62).
      - **Anything else** needs TLS, directly or through a proxy, and explicit configuration.
    - **Authentication through the same identity hook as callers.** `IdentityResolver` with `endpoint: 'approver'`, and the same `OAuthTokenVerifier` checking the approver API's own resource (RFC 8707 audience). A caller's token for the MCP endpoint is therefore refused here (TM-62). A token must carry **exactly one audience**, the endpoint's own: a token whose `aud` lists several values is refused at both endpoints even when one of them matches, so one token can't serve both the agent and the approver API (red team RT-19; the prototype's verifier took the first entry). The approver's `Principal` and `RoleMapping` give the role that rule AR checks.
    - **Wire (v0), JSON:**

      | Request | Answer |
      |---|---|
      | `GET /v0/holds?status=pending&cursor=…&limit=…` | `{ holds: HoldView[], next?: string }`, with only the holds in the approver's tenant that the approver's roles may decide (ADR-003 §5.2 rules 2–3) |
      | `GET /v0/holds/{holdId}` | `HoldView`, or 404, also for a hold in another tenant or outside the approver's roles |
      | `POST /v0/holds/{holdId}/decision`, body `ApprovalDecisionRequest` | `ApprovalDecisionResponse` |
      | `GET /v0/dead-letters?cursor=…&limit=…` | `{ items: DeadLetterView[], next?: string }`: uncertain holds in the operator's tenant that the operator's dead-letter role may act on (ADR-003 §5.10) |
      | `GET /v0/dead-letters/{holdId}` | `DeadLetterView`, or 404 |
      | `POST /v0/dead-letters/{holdId}/action`, body `DeadLetterAction` | `DeadLetterActionResponse` |

      HTTP status: 401 for a missing or bad token; 404 `not_found`; 403 `self_approval` or `override_required`; 409 `already_decided`, `stale_statement`, `stale_execution` or `attempt_limit`; 410 `expired` or `request_deleted`; 413 `attestation_too_large` or `record_too_large`; 503 `request_key_unavailable`, `caller_check_unavailable` or `engine_unavailable` (retry later; the hold stays pending); 400 `attestation_invalid`; otherwise 200, including an approval whose run was refused at the checks (`status: 'refused'` with the reason). The `decision` answer comes once the decision is durable and the run has started or been refused; the run's outcome arrives through `GET` and events. The same holds for a dead-letter `action`. The dead-letter view, with the canonical request, the caller's identity and the execution history, is served only to the dead-letter role, and only in the operator's tenant.
    - **What an approver sees (`HoldView`).** The gate-computed facts; the exact canonical request that will run, unless the deployment chooses to show facts only; the plan's limits and usage; who asked, as verified when the hold was created; and the `HoldStatement` with its digest, which is what an approver may sign. The agent's own words (the plan goal) appear only in a separate field labelled as the agent's, never as a fact (TM-35).
    - **For a tool with a target, the target is always shown in full** (board decision 2026-12-05, red team RT-10). Facts-only display, and a long target turned into a keyed hash, hid the decisive fact; control and BiDi characters in agent text, arguments and facts could spoof an approval screen; and the truncation rule could make facts bigger. Now:
      - **Mandatory facts.** For every holdable tool the rulebook declares what an approver must see: the target (its target argument, ADR-003 §3a), the amount with its unit, and the effect, a fixed label from the rulebook such as "refund". The gate computes them; the target fact shows the canonical target (ADR-003 §3a), and the request shows what was actually sent.
      - **The target in full.** For a tool with a target argument the view always includes the request, and the target fact is never truncated or replaced by a hash. A deployment can't choose facts-only display for such a tool; startup refuses a configuration that does. A call whose mandatory facts can't all be shown in full is denied, not held (evidence rule `hold.facts_unshowable`).
      - **Invisible characters made visible.** In every string the view shows (facts, the agent's statement, the requester's fields and `requestDisplay`), C0 and C1 control characters, BiDi controls and other invisible format characters are written as visible `\u{…}` escapes. Facts are computed in that form, so the statement digest covers what is shown. `request` stays exact, for recomputing `requestDigest`; `requestDisplay` is the same request as JSON text with those escapes, and the docs tell approval screens to render `requestDisplay`, never `request`.
      - **Truncation only shrinks** (ADR-001 §4.6). Only fact values longer than their truncated form are replaced, longest first, and never a mandatory fact. If the facts still don't fit, the call is denied, not held.
      - **Required tests (Phase 18):** **VW-1** a long target, and two targets that differ only by an invisible character, are shown in full and distinguishably; BiDi and C1 characters in the arguments, the goal and the facts appear as escapes in every display field; a goal that disagrees with the amount leaves the facts showing the real amount, with the goal labelled as the agent's. **VW-2** property test: truncation never makes the facts bigger, the result is at most 1 KiB or the call is denied, and a mandatory fact is never truncated. **VW-3** a configuration with facts-only display for a tool with a target is refused at startup; a call whose target can't be shown in full is denied, not held.
    - **What the statement digest covers** (QA L7). Everything shown that can't change while the hold is pending: tool, content hash, plan, policy, tenant, approver role, facts (a truncated fact by its keyed hash) and expiry, and, when the request is displayed, `requestDigest`, the digest of the displayed canonical request. So an approval is bound to the request the approver actually saw. It also covers **who asked**, through the salted `requesterDigest`, and **the plan's scope** (`planScope`: tools, limits and expiry), both of which `HoldView` shows (red team RT-09; until then the statement left them out, although this paragraph said everything shown was covered). For a plan hold, `planScope` is what approving grants.
    - **`requestDigest` is salted** (QA NEW-M1, F-13). An unkeyed digest of the request inside the persisted `statementDigest` would let low-entropy arguments be guessed from the journal, as F-13 showed for unkeyed hold hashes. So its input is `{salt, request}`, where the salt is at least 128 random bits from a CSPRNG, made per hold. `HoldView.requestSalt` shows the salt, so approvers and verifiers can recompute the digest. The salt is persisted only inside the sealed request, so it is deleted with it; after that the journal holds nothing that a guess at the arguments can be checked against. ADR-003 test RA-9 scans the journal bytes for this. `requesterDigest` is salted the same way, with its own per-hold salt (`HoldView.requesterSalt`), kept in the sealed request and deleted with it, because raw identities are as guessable as low-entropy arguments. The plan's current usage and the agent's own words are shown but not covered: usage changes as the plan is used, and the agent's words are untrusted context, not part of what is approved.
    - **Several copies.** The listener is a single duty: the copy holding its duty lock binds the socket or port, and the others retry (ADR-001 §4.7). On a Unix socket, the copy taking the duty removes a leftover socket file only after a connection to it fails, and only inside the 0700 directory. Every copy shares the holds, so the copy serving the API sees all of them, and the run can start in any copy. In a stdio deployment the API is up only while the client runs a copy (threat model §4).
    - **Developer command-line approver.** It ships with MCPack and calls this API like any external service. With a verified token it is an ordinary approver. For local development it can use a static approver principal with a local token file (mode 0600). That is accepted only over the local socket (or opt-in loopback TCP) and only when the deployment explicitly enables it; never for an HTTP deployment in enforce mode. Approvals made that way are marked `approverKind: 'static'` in evidence. An agent that can run commands as the same OS user can read that token file, and the same holds for any approver credential kept on that machine (TM-64).
11. **Hold events** (board decision 2026-12-05).
    - **Types:** `hold.created`; `hold.decided` (approved or denied, or a dead letter re-dispatched, status `executing`); `hold.completed` (completed, failed or refused, or a dead letter settled as done or not done); `hold.uncertain` (the latest run's outcome is unknown and the hold is now a dead letter; board decision 2026-12-05); `hold.expired` (expired or closed). `hold.uncertain`, like every event, carries no request body.
    - **Notification only.** An event carries no authority. No MCPack endpoint accepts an event, and nothing in MCPack changes state because of one. Approving still takes an authenticated decision through the approver API (TM-65).
    - **Minimal payload (`HoldEvent`):** event ID, type, hold ID, kind, status, approver role, journal sequence number and time. No arguments, facts, identities or results; a subscriber that needs them asks the approver API with its own token. An overflow count travels with the delivery, not the event, because it differs per subscriber (below).
    - **At-least-once delivery.** Each event is written to an outbox in the same batch as the state change it reports, so an event exists exactly when the change is durable. The single delivery duty (ADR-001 §4.7) sends events to each configured `HoldEventSubscriber` in `seq` order, retries with backoff, and records each subscriber's acknowledged position. A retry or a takeover by another copy can deliver an event again with the same `eventId`; subscribers deduplicate by it.
    - **Scoped and isolated subscribers** (red team RT-25). Each subscriber is configured with a scope: a tenant and the approver or dead-letter roles whose holds it hears about, the same filter the approver API applies to lists. Events for other holds never reach it, because even hold IDs, timing and status tell a subscriber about approval activity it has no part in. Each subscriber has its own cursor, retry loop and bounded backlog, so a slow or failing subscriber delays only itself.
    - **Signed webhook deliveries.** The webhook signs each delivery with an HMAC under a deployment webhook key, with a key ID (ADR-001 §5), so a receiver can reject forgeries. The signature covers `<timestamp>.<body>`, with the timestamp in seconds sent beside it; a receiver rejects a delivery whose timestamp is more than 5 minutes (configurable) from its own clock, and deduplicates by event ID within that window, so a captured delivery can't be replayed later (red team RT-25). Since an event can't approve anything, a forged one could at most prompt a screen to refresh.
    - **Bounded backlogs.** When a subscriber's backlog is full, its oldest undelivered events are dropped for that subscriber alone, and its next delivery carries `missed`. If no new event in its scope arrives, the duty still sends it a delivery with no events and the `missed` count within the retry interval, so a loss is reported even in silence. The subscriber then lists holds to resynchronise (TM-66). The approver API is always the source of truth.
    - **Required tests (Phase 18):** **EV-1** (red team RT-25) two subscribers with different scopes each receive only events for holds in their own tenant and roles; one stalled for ten minutes delays nothing for the other; after the stalled one's backlog overflows, its next delivery reports `missed`, also when no new event arrives in its scope. **EV-2** (red team RT-25) a captured webhook delivery replayed after the tolerance is rejected by the reference receiver, and one with a changed timestamp fails the signature.
12. **Approver attestation** (board decision 2026-12-05).
    - `ApprovalDecisionRequest.attestation` is optional and opaque: for example, the approver's own signature over the `HoldStatement`.
    - **Format and size** (QA L4). Base64url only (`[A-Za-z0-9_-]`, no padding), so its JSON form needs no escaping and can't carry control characters into logs. At most `PERSISTED_LIMITS.attestationBytes` (4 KiB), measured as the UTF-8 bytes of the serialized value. Other characters are refused (`attestation_invalid`), and a larger one is refused (`attestation_too_large`). It is never cut.
    - **It fits every record that carries it** (revised in the second QA round, LOW-4). The attestation sits in three records: the `ApprovalGrant` (state), the `approval` evidence record, and the `authorized` evidence record of the run. A dead-letter action carries it the same way, in its `dead_letter` record and, for a re-dispatch, in the `authorized` record of the new run; the 256-byte result reference fits the same budget, and so do a proof reference and an override's reason of at most 500 characters (red team RT-13). Every other field of those records is capped (ADR-001 §4.6): facts 1 KiB, fired rules and scores 16 each with 64-byte IDs and keys, delegation chains of 8 hops with 256-byte subjects, role names 64 bytes, tool names 128 bytes. Without raw arguments in evidence (the default), the largest record therefore stays under about 11 KiB. With raw arguments opted in (up to 8 KiB), it can exceed 16 KiB, so the guarantee comes from a check **when the hold is created**: the gate computes the size of the `authorized` record the run would write, with a maximum-size attestation and approver fields, and denies the call instead of holding it if that wouldn't fit (`record_too_large`). At decision time every record is still measured before queuing; one that would exceed the limit refuses the decision with `record_too_large`, never `attestation_too_large`, and is never truncated.
    - MCPack never parses or verifies it. It copies it unchanged into the `ApprovalGrant` and into `EvidenceRecord.approval` (`ApprovalEvidence`), next to the `statementDigest` the approver reviewed, so a verifier outside MCPack can check it later. The evidence chain covers it. Persisting `statementDigest` reveals nothing about the arguments, because its only argument-derived input is the salted `requestDigest`.
    - **Binding the decision itself** (red team RT-09). A signature over the `HoldStatement` proves which statement was signed, but the same statement goes with an approval and a denial, and with every dead-letter action on every execution. So the gate builds a `SignedAction` from each decision or action (resource, hold ID, statement digest, the action, for a dead-letter action the execution ID and result reference, and the hold's expiry or dead-letter deadline) and records its digest as `ApprovalEvidence.actionDigest`. An approval service that wants proof of intent has its approvers sign that `SignedAction`; a verifier outside MCPack checks the attestation against the recorded `actionDigest`, so a signature verifies for exactly one decision. MCPack still never parses or verifies the attestation, as this decision was accepted; a mode in which it did would change that decision and is not proposed. The docs say an approval screen should show an opaque attestation as unverified.
    - It is never sent to the agent, and it plays no part in the gate's decision.
    - The docs say that MCPack doesn't vouch for it, and that whatever the approval service puts in it lands in evidence as it is, without pseudonymisation (TM-67).
13. **Role resolution in the v2 rulebook** (board decision 2026-12-05, red team RT-06). v1.1's role resolution, which the prototype reuses, treats any name in a role's list that matches a role as inheritance. So a tool named like a role grants that whole role, `*` included; a role or tool named like an `Object.prototype` member (`constructor`, `toString`) crashes resolution; and an empty `roles` allows every tool. **This also affects the published v1.1 package.** The v2 rulebook:
    - **Separates inheritance from tools.** A role entry has `inherits` (role names) and `tools` (tool names or `*`), never one mixed list.
    - **Looks names up as own properties only,** in null-prototype maps, so no inherited name means anything.
    - **Refuses at startup:** a name used both as a role and as a tool; a role or tool named like any `Object.prototype` member (`__proto__`, `constructor`, `prototype`, `toString` and the rest); an `inherits` entry naming an unknown role; an inheritance cycle.
    - **In enforce mode, refuses an empty `roles`** unless the rulebook says explicitly that every caller may see every tool (`allowAll: true`), which the configuration fingerprint then covers.
    - **v1.1.x is patched now**, as v1.1.1 on its maintenance branch, with its own fix; it changes behaviour for any configuration that relied on a name collision, and its release notes say so (ADR-002 §1).
    - **Required tests (Phase 17):** **RR-1** a tool named like a role grants nothing beyond itself, and a configuration where the names overlap is refused at startup. **RR-2** every `Object.prototype` member name, as a role, a tool and an `inherits` entry, is refused at startup and never crashes resolution. **RR-3** an empty `roles` in enforce mode is refused, and accepted with `allowAll: true`. **RR-4** an inheritance cycle and an unknown parent are refused.

## Contracts (v0)

```ts
/**
 * MCPack v2 interface contracts, v0 (ADR-004). Types plus a few constants (hash methods, reserved names and limits); no other runtime code.
 * Expected to change once in Phase 20, frozen after Phase 21.
 * Threat model requirements: R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-11, R-12, R-16, R-17, R-19, R-20, R-22, R-24, R-25, R-26, R-27, R-28, R-30, R-31, R-33, R-34, R-35 (16-THREAT-MODEL.md).
 */

// ── Hashes and sealed data (R-19: every persisted hash names its method) ─────

/** Hash methods, weakest first. A switch may only stay on the same method or move to a stronger one (ADR-004 decision 9). Default sha384; sha256 can still be chosen. */
export const HASH_ALGS = ['sha256', 'sha384', 'sha512'] as const;
export type HashAlg = typeof HASH_ALGS[number];

/**
 * Unkeyed hash that names its method: `<alg>:<lowercase hex>`, for example `sha384:9f2c…`.
 * Used for chain links, checkpoint heads and policy hashes. The type checks only the method prefix.
 */
export type Digest = `${HashAlg}:${string}`;

/**
 * Keyed hash (HMAC with a deployment key) that names its method and key: `hmac-<alg>:<keyId>:<lowercase hex>`,
 * for example `hmac-sha384:k2:51ab…`. `keyId` matches [A-Za-z0-9_-]{1,32} and names the key; it is never the key
 * or derived from it. The type checks only the method prefix.
 */
export type KeyedDigest = `hmac-${HashAlg}:${string}:${string}`;

/**
 * Data sealed at rest that names its method and key: `aes256gcm:<keyId>:<base64url of nonce, ciphertext and tag>`.
 * Used for a held call's stored request and its stored result (ADR-003 §5.3), under the deployment request key.
 * The nonce is a fresh random 96 bits from a CSPRNG, never a counter; at most 2^32 seals per key, on one counter per key, reserved before sealing. The associated data
 * is a purpose label ('request' | 'result'), the hold ID and the content hash. `keyId` follows the KeyedDigest rule.
 * The type checks only the method prefix.
 */
export type SealedBlob = `aes256gcm:${string}:${string}`;

/** A hash setting: the method, and the content and principal key IDs, used for every new hash (ADR-004 decision 9). Each key ID matches [A-Za-z0-9_-]{1,32}, checked at runtime. */
export interface HashSetting {
  readonly alg: HashAlg;
  readonly contentKeyId: string;
  readonly principalKeyId: string;
}

// ── Identity (D6: MCPack verifies callers, never issues identity) ────────────

/** One hop of an RFC 8693 `act` delegation chain, nearest actor first. */
export interface DelegationHop {
  readonly subject: string;
  readonly issuer?: string;
}

/** The verified caller. Built from a verified token (HTTP) or configured (stdio, tests). */
export interface Principal {
  readonly kind: 'verified' | 'static';
  readonly issuer: string;
  /** Token subject: the user, or the service for client-credentials tokens. */
  readonly subject: string;
  /** OAuth client the token was issued to (the agent or client application). */
  readonly clientId?: string;
  /** Canonical tenant: the issuer's configured tenant namespace, alone or as `<namespace>/<tenant claim>`; never a raw label compared across issuers (ADR-003 §5.2 rule 2). */
  readonly tenant?: string;
  readonly delegation: readonly DelegationHop[];
  readonly scopes: readonly string[];
  /** Stable across token refresh: issuer, tenant, subject, clientId. Plans and plan budgets key on this. */
  readonly budgetKey: string;
  /**
   * The person key (board decision on red team RT-03): issuer + the stable person claim the deployment configures for that
   * issuer (for example Entra `oid`), or a PersonResolver's answer. Never a pairwise or per-app `sub` alone. Rule AR's
   * self-approval check and per-person rolling caps and admission limits key on it, so a new clientId resets nothing.
   */
  readonly userKey: string;
  /** Seconds since epoch. */
  readonly tokenExpiresAt?: number;
  /** Extra claims the deployment allowlisted for role mapping. Never the raw token. */
  readonly claims?: Readonly<Record<string, string | number | boolean>>;
}

/** What a token verifier hands to MCPack. Same shape as the SDK's AuthInfo; `extra` carries iss/sub/act/tenant. */
export interface VerifiedToken {
  readonly token: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly expiresAt?: number;
  readonly resource?: URL;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/**
 * Transport-boundary hook, for callers and approvers alike. Return null to refuse. `endpoint` names the listener:
 * the agent-facing MCP endpoint or the approver API (ADR-004 decision 10); the token must carry exactly one audience,
 * and it must be that endpoint's, so a caller's MCP token, or one valid for both, is refused at the approver API. The static resolver refuses HTTP unless
 * explicitly enabled, and refuses the approver API unless the developer approver is explicitly enabled.
 */
export type IdentityResolver = (input: {
  readonly transport: 'stdio' | 'http';
  readonly endpoint: 'mcp' | 'approver';
  readonly token?: VerifiedToken;
}) => Principal | null | Promise<Principal | null>;

/**
 * Optional hook (board decision on red team RT-03): the stable person identifier for a verified token when no single claim
 * gives it, for example from a directory lookup. Undefined refuses the token in enforce mode. Carries a version string in
 * the configuration fingerprint (ADR-001 §4.7 item 10).
 */
export type PersonResolver = (token: VerifiedToken, issuer: string) => string | undefined | Promise<string | undefined>;

/** Authorization contract: verified principal -> role. Configured, not coded, in the default implementation. */
export type RoleMapping = (principal: Principal) => string | undefined;

/**
 * Optional caller-status hook (ADR-003 §5.4 check 3). A held call runs on approval without a fresh caller token, so a
 * deployment can configure this to ask its identity system whether the caller is still active and still entitled to this tool
 * (board decision on red team RT-14: it receives the tool and the stored role). The gate calls it before
 * running a held call, with the principal as verified when the hold was created (never the approver), outside the write
 * lock. `false` refuses the run for good ('caller_inactive'). A throw, or no answer before `signal` aborts at the configured
 * timeout (default 5 s), refuses that decision ('caller_check_unavailable') with no grant, and the hold stays pending for a
 * retry (fail closed). One answer is reused for up to 30 s across conflict retries of the same decision. Recorded as
 * evidence either way. Not called on the direct call path, where the token is verified.
 */
export type CallerStatusCheck = (principal: Principal, call: { readonly tool: string; readonly role: string | undefined }, signal: AbortSignal) => Promise<boolean>;

// ── Decisions ────────────────────────────────────────────────────────────────

export type Outcome = 'allow' | 'deny' | 'hold';
export type Severity = 'low' | 'medium' | 'high' | 'critical';
export type GateMode = 'enforce' | 'watch';

/** A rule that fired. `detail` is written to evidence only, never to the wire. */
export interface RuleHit {
  readonly id: string;
  readonly severity?: Severity;
  readonly detail?: string;
}

/** Integer limits. `amount` is in integer minor units. */
export interface Limits {
  readonly calls?: number;
  readonly amount?: number;
}

export interface Decision {
  readonly outcome: Outcome;
  readonly decisionId: string;
  readonly policyHash: Digest;
  readonly engine: { readonly name: string; readonly version: string };
  readonly scores: Readonly<Record<string, number>>;
  readonly rulesFired: readonly RuleHit[];
  /** Present when outcome is 'hold'. */
  readonly hold?: { readonly reason: string; readonly approverRole?: string };
}

/** Read-only view of the plan a call runs under. */
export interface PlanView {
  readonly id: string;
  readonly tools: readonly string[];
  readonly limits: Required<Limits>;
  readonly used: Required<Limits>;
  readonly targets: Readonly<Record<string, readonly string[]>>;
  readonly expiresAt: number;
}

/** Everything an engine may look at for one tools/call. Arguments are already strictly validated and canonical: own schema keys only, null-prototype objects, no forbidden or duplicate keys. */
export interface CallContext {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: { readonly name: string; readonly sensitive: boolean; readonly needsPlan: boolean };
  readonly args: Readonly<Record<string, unknown>>;
  readonly canonicalArgs: string;
  readonly plan?: PlanView;
  readonly remaining?: { readonly plan?: Limits; readonly principal?: Limits };
  /** For a tool whose rulebook entry names a target argument: the canonical target as a keyed hash, and the amount already charged to it, for this person and tool, in the threshold window (ADR-003 §3a). */
  readonly target?: { readonly hash: KeyedDigest; readonly chargedInWindow: number };
  readonly policyHash: Digest;
  readonly mode: GateMode;
  readonly now: number;
}

export interface PlanContext {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly request: PlanRequest;
  /** Automatic-approval caps from the rulebook for the requested tools. */
  readonly caps: Required<Limits>;
  readonly policyHash: Digest;
  readonly mode: GateMode;
  readonly now: number;
}

/**
 * Scoring adapter. Core runs the role check, static hard rules, plan checks
 * and argument-dependent hard rules first (ADR-003 §1), calls the engine only
 * for a call that passed them, then maps the result to an outcome. Core enforces the invariants:
 * a 'critical' rule never maps to allow; engine error or timeout fails
 * closed (configurable); the engine can't widen what hard rules or the plan deny.
 * Must be deterministic for identical inputs (Phase 18 property test).
 */
export interface RiskEngine {
  readonly name: string;
  readonly version: string;
  evaluateCall(ctx: CallContext, signal: AbortSignal): Decision | Promise<Decision>;
  evaluatePlan?(ctx: PlanContext, signal: AbortSignal): Decision | Promise<Decision>;
  /** Phase 21 (v0 placeholder, expected to change): response detectors may only raise a score. */
  evaluateResponse?(ctx: CallContext & { readonly result: unknown }, signal: AbortSignal): { readonly scores: Readonly<Record<string, number>>; readonly rulesFired: readonly RuleHit[] } | Promise<{ readonly scores: Readonly<Record<string, number>>; readonly rulesFired: readonly RuleHit[] }>;
}

// ── Plans, holds and approvals (ADR-003) ─────────────────────────────────────

/** A fact value too long to keep the facts under PERSISTED_LIMITS.factsBytes: stored as a keyed hash (content key) of the value plus its UTF-8 byte length, the same way as an over-long tool name (ADR-001 §4.6). */
export interface TruncatedFact {
  readonly truncated: true;
  readonly hash: KeyedDigest;
  readonly bytes: number;
}

/** Facts the gate computed, at most PERSISTED_LIMITS.factsBytes serialized, with control, BiDi and invisible format characters escaped. Only values longer than their TruncatedFact form are replaced, longest first, never a mandatory fact such as the target; if they still don't fit, the call is denied, not held. A HoldStatement binds a truncated fact by its keyed hash. */
export type Facts = Readonly<Record<string, string | number | boolean | TruncatedFact>>;

/** Arguments of the `declare_intent` tool. Unknown keys are rejected. */
export interface PlanRequest {
  readonly goal: string;
  readonly tools: readonly string[];
  readonly max_calls?: number;
  readonly max_amount?: number;
  readonly expires_in_seconds?: number;
  /** Per tool, the target values the plan may act on (ADR-003 §3a; board decision on red team RT-05). Required for tools the rulebook marks sensitive. At most PERSISTED_LIMITS.planTargets per tool, each at most targetBytes. Canonicalised by the rulebook's rule for the tool's target argument before they are stored or compared. */
  readonly targets?: Readonly<Record<string, readonly string[]>>;
}

export type PlanStatus = 'pending' | 'approved' | 'closed';

export interface Plan {
  readonly id: string;
  readonly principalKey: string;
  readonly tools: readonly string[];
  readonly limits: Required<Limits>;
  readonly used: Required<Limits>;
  /** Per tool, the canonical targets the plan may act on; a tool absent here isn't narrowed by target. Kept in clear, like the goal, for approvers (ADR-003 §3a). */
  readonly targets: Readonly<Record<string, readonly string[]>>;
  readonly status: PlanStatus;
  readonly policyHash: Digest;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Untrusted. Shown to approvers labelled as the agent's own words. Never used in a decision. */
  readonly goal: string;
  readonly holdId?: string;
}

/** What `declare_intent` returns on the wire. The automatic-approval caps are secret (ADR-003 §3; board decision on red team RT-08): an approved plan echoes only the limits and targets the agent requested, never a cap value. */
export type PlanResult =
  | { readonly status: 'approved'; readonly plan_handle: string; readonly tools: readonly string[]; readonly max_calls?: number; readonly max_amount?: number; readonly targets?: Readonly<Record<string, readonly string[]>>; readonly expires_at: string }
  | { readonly status: 'held'; readonly plan_handle: string; readonly hold_id: string; readonly message: string }
  | { readonly status: 'denied'; readonly decision: string };

/**
 * A hold leaves 'pending' only once, by CAS (ADR-003 §5), so a call hold runs at most once automatically. 'approved' is
 * used by plan holds only. A call hold runs on approval: pending -> executing -> completed | failed | uncertain, or
 * pending -> refused | denied | expired | closed. An 'uncertain' hold is a dead letter (ADR-003 §5.10): it changes only
 * through a late result of its latest execution, or an explicit operator action: settle as done (-> completed), settle
 * as not done (-> not_done), or re-dispatch (-> executing, under a new execution). Nothing re-runs it automatically.
 */
export type HoldStatus = 'pending' | 'approved' | 'executing' | 'completed' | 'failed' | 'uncertain' | 'not_done' | 'refused' | 'denied' | 'expired' | 'closed';

/** Why a run's outcome is unknown. Coarse on purpose, never upstream text: the handler timed out, the reply was lost, the executing copy died, a hash-method switch found it running, or a tool whose errors the rulebook doesn't declare effect-free returned an error (ADR-003 §5.4). */
export type ExecutionErrorClass = 'handler_timeout' | 'lost_reply' | 'copy_died' | 'switch' | 'tool_error';

/** One run of a call hold: the first run on approval (attempt 1) or an operator's re-dispatch (ADR-003 §5.4, §5.10). Each has its own budget reservation. */
export interface ExecutionRecord {
  readonly id: string;
  readonly attempt: number;
  readonly startedAt: number;
  /** When its reservation was charged: the rolling-cap windows it counts in, and the only ones a release or re-charge of it touches (red team RT-13). */
  readonly chargedAt: number;
  /** Past this with no outcome recorded, the execution becomes 'uncertain'. */
  readonly deadline: number;
  readonly outcome: 'running' | 'completed' | 'failed' | 'uncertain' | 'settled_done' | 'settled_not_done';
  /** Present when the outcome is or was 'uncertain'. */
  readonly errorClass?: ExecutionErrorClass;
  readonly finishedAt?: number;
}

/** Why an approved call did not run (ADR-003 §5.4). 'rules_changed': the current rules or the engine now say no, or now hold the call for other rules or another approver role (check 7; board decision on red team RT-14, QA NEW-M6); the agent and the approver are told. A caller-status hook that says no gives 'caller_inactive'. */
export type HoldRefusal = 'request_unreadable' | 'caller_inactive' | 'plan_expired' | 'policy_changed' | 'tool_not_available' | 'over_limits' | 'rules_changed';

export interface Hold {
  readonly id: string;
  readonly kind: 'call' | 'plan';
  readonly principalKey: string;
  readonly tool: string;
  /** Keyed hash, with the deployment key, of the canonical {tool, args} (reserved arguments stripped). Keyed, so low-entropy arguments can't be recovered from the journal (QA F-13). A dead letter carried across a hash or key switch keeps the tag it was made under, as do its policyHash and truncated facts (ADR-004 decision 9). */
  readonly contentHash: KeyedDigest;
  /** The plan this hold belongs to. The run on approval re-checks this plan and charges it only; nothing the agent sends picks the plan (ADR-003 §5.4, QA F-5). */
  readonly planId: string;
  readonly status: HoldStatus;
  readonly policyHash: Digest;
  /** Role whose members may approve (ADR-003 §5.2): Decision.hold.approverRole, else the rulebook default. With neither, the call is denied instead of held. */
  readonly approverRole: string;
  /** Digest of the hold's HoldStatement, persisted at creation so the hold can be settled after its sealed request is deleted (ADR-003 §5.10; QA LOW-7). */
  readonly statementDigest: Digest;
  /**
   * Keyed hashes (principal key) of the caller's identifiers, persisted so the self-approval and self-action checks still
   * work after the sealed request is deleted (ADR-003 §5.2 rule 4, §5.10; QA LOW-7): the person key, own issuer and sub,
   * client ID, and each delegation hop as issuer and subject, plus the subject alone for a hop without an issuer.
   */
  readonly callerKeys: { readonly person: KeyedDigest; readonly subject: KeyedDigest; readonly client?: KeyedDigest; readonly hops: readonly { readonly hop: KeyedDigest; readonly subjectOnly?: KeyedDigest }[] };
  /** The rule IDs that fired for the decision that held the call (hard rules and engine alike). A run-time re-check `hold` passes only with exactly these rules and approverRole (ADR-003 §5.4 check 7; QA NEW-M6). */
  readonly holdRules: readonly string[];
  /** The caller's canonical tenant (namespace-qualified), as verified when the hold was created. An approver must be in the same tenant; v2.0 serves one company per deployment, and cross-tenant approver roles are out of scope (ADR-003 §5.2 rule 2). */
  readonly tenant?: string;
  readonly createdAt: number;
  /** Set by the server and never later than the plan's expiry. */
  readonly expiresAt: number;
  /** Facts the gate computed for the approver (amount, target, limits). Never the agent's description. */
  readonly facts: Facts;
  /** Every run of a call hold, oldest first, at most PERSISTED_LIMITS.attempts; the hold's status follows the last one (ADR-003 §5.10). */
  readonly executions?: readonly ExecutionRecord[];
  /** While the hold is a dead letter: when its sealed request is deleted if no operator settles it (dead-letter retention, default 7 days). */
  readonly deadLetterUntil?: number;
  /** Present when status is 'refused'. */
  readonly refusal?: HoldRefusal;
  /** When the hold reached a final status. A stored result is kept for the result retention period after this; the hold then stays as a minimal tombstone until the later of that and its plan's expiry plus a margin (ADR-003 §5.5). */
  readonly finishedAt?: number;
}

/**
 * What the gate records about an approver's decision (ADR-003 §5.2), or an operator's dead-letter action (ADR-003 §5.10;
 * the approver fields then name the operator and the dead-letter role). Carried into the 'approval' or 'dead_letter'
 * evidence record and the 'authorized' record of the run it starts.
 */
export interface ApprovalEvidence {
  readonly decision: 'approve' | 'deny' | 'settle_done' | 'settle_not_done' | 'redispatch';
  /** Dead-letter actions only: the execution acted on, and for a re-dispatch the new execution it started. */
  readonly executionId?: string;
  readonly newExecutionId?: string;
  /** 'settle_done' only: an opaque reference from the operator, for example an upstream transaction ID; [A-Za-z0-9._:/-], at most PERSISTED_LIMITS.resultRefBytes. Never verified. */
  readonly resultRef?: string;
  /** 'settle_not_done' only: the operator's reference to upstream proof that the attempt had no effect; same format as resultRef. */
  readonly proofRef?: string;
  /** 'settle_not_done' with a proofRef: whether the tool's ProofVerifier confirmed it (QA NEW-M5). Only a confirmed proofRef counts as proof. */
  readonly proofVerified?: boolean;
  /** True for 'settle_not_done' without a confirmed proofRef: an override by the rulebook's override role, with `reason` (ADR-003 §5.10; board decision on red team RT-13). */
  readonly override?: boolean;
  /** The operator's written reason for an override, at most PERSISTED_LIMITS.overrideReasonChars, invisible characters escaped. */
  readonly reason?: string;
  /** Pseudonymous: keyed hash (principal key) of the approver's user key, never the raw subject. */
  readonly approverKey: KeyedDigest;
  readonly approverRole: string;
  /** 'static' only for the developer approver, where the deployment explicitly enabled it (ADR-004 decision 10). */
  readonly approverKind: 'verified' | 'static';
  /** `selfApproval` is always `false` in 2.0. Self-approval is refused (ADR-003 §5.2); the field stays so a later release can record an allowed one. */
  readonly selfApproval: boolean;
  /** Digest of the HoldStatement the approver reviewed and may have signed. Safe to persist: its only argument-derived input is the salted requestDigest (QA F-13). */
  readonly statementDigest: Digest;
  /** Digest, in the active method, of the RFC 8785 canonical JSON of the SignedAction the gate built from this decision or action. An attestation that signs it binds exactly this decision (ADR-004 decision 12). */
  readonly actionDigest: Digest;
  /** Opaque, copied unchanged from the decision; never parsed or verified by MCPack; base64url only, at most PERSISTED_LIMITS.attestationBytes UTF-8 bytes (ADR-004 decision 12). */
  readonly attestation?: string;
}

/** Single-use grant, recorded and used up in the one batch that starts the held call or refuses it (ADR-003 §5.4); for a plan hold, it approves the plan. Bound to approver, principal, hold, keyed content hash, plan and policy. Can't be used again, across restarts and copies. The gate builds it; callers of ApprovalQueue never do. */
export interface ApprovalGrant extends ApprovalEvidence {
  readonly holdId: string;
  readonly principalKey: string;
  readonly contentHash: KeyedDigest;
  readonly planId: string;
  readonly policyHash: Digest;
  readonly grantedAt: number;
}

/** What a held call returns on the wire, and what a check-back returns while the hold is pending or running (ADR-003 §5.1, §5.5). `message` is a fixed text: held, or approved and running. */
export interface HeldResult {
  readonly status: 'held';
  readonly hold_id: string;
  readonly decision: string;
  readonly message: string;
  /** ISO 8601: when the hold expires if nobody decides it. */
  readonly expires_at: string;
}

/**
 * What a check-back returns when there is no stored result to return (ADR-003 §5.5). A completed or failed hold
 * returns the stored upstream result itself until the result retention period ends; after that, this with
 * 'completed' or 'failed', from the hold's tombstone. `message` is a fixed text per status. A check-back never runs anything.
 */
export interface HoldStatusResult {
  readonly status: 'completed' | 'failed' | 'uncertain' | 'not_done' | 'refused' | 'denied' | 'expired' | 'closed';
  readonly hold_id: string;
  readonly decision: string;
  readonly message: string;
}

// ── Approver API (wire v0, ADR-004 decision 10; the approval screen is built outside MCPack) ──

/** Who asked, as verified when the hold was created. Raw identity; the raw-data retention setting applies. */
export interface Requester {
  readonly kind: 'verified' | 'static';
  readonly issuer: string;
  readonly subject: string;
  readonly clientId?: string;
  readonly delegation: readonly DelegationHop[];
}

/**
 * What an approver reviews and may sign. `statementDigest` is the Digest, in the active method, of its RFC 8785
 * canonical JSON. It covers everything shown that can't change while the hold is pending, including who asked and
 * the plan's scope. Only gate-computed values; the agent's own words and the plan's changing usage are shown in
 * HoldView but not covered.
 */
export interface HoldStatement {
  readonly v: 0;
  /** The approver API's resource identifier (its token audience), which names the deployment. */
  readonly resource: string;
  readonly holdId: string;
  readonly kind: 'call' | 'plan';
  readonly tool: string;
  readonly contentHash: KeyedDigest;
  readonly planId: string;
  readonly policyHash: Digest;
  readonly approverRole: string;
  /** The caller's canonical tenant (ADR-003 §5.2 rule 2); null when the caller has none, and then no approver matches the hold. */
  readonly tenant: string | null;
  /** Computed by the gate (amount, target, limits). Never the agent's description. A truncated fact is bound by its keyed hash. */
  readonly facts: Facts;
  /**
   * Present exactly when the request is shown, so the statement digest covers the request the approver saw. The Digest,
   * in the active method, of the RFC 8785 canonical JSON of `{ salt: HoldView.requestSalt, request: HoldView.request }`.
   * The salt is random per hold and kept only inside the sealed request, so once that is deleted, nothing in the journal
   * lets low-entropy arguments be guessed from this digest or from the persisted statementDigest (QA F-13).
   */
  readonly requestDigest?: Digest;
  /**
   * Binds who asked (red team RT-09). The Digest, in the active method, of the RFC 8785 canonical JSON of
   * `{ salt: HoldView.requesterSalt, requester: HoldView.requester }`. Salted for the same reason as `requestDigest`:
   * raw identities are guessable, and the salt is kept only inside the sealed request and deleted with it.
   */
  readonly requesterDigest: Digest;
  /** The scope of the hold's plan, which can't change while the hold is pending (red team RT-09). For a plan hold, this is what approving grants. */
  readonly planScope: { readonly tools: readonly string[]; readonly limits: Required<Limits>; readonly targets: Readonly<Record<string, readonly string[]>>; readonly expiresAt: number };
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** One hold as an approver sees it. Lists show only holds in the approver's tenant that the approver's roles may decide (ADR-003 §5.2 rules 2–3). */
export interface HoldView {
  readonly statement: HoldStatement;
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** Who asked, as verified when the hold was created. Present while the hold is pending. Raw identity; the raw-data retention setting applies. */
  readonly requester?: Requester;
  /** Base64url of at least 128 random bits from a CSPRNG, made when the hold is created. Present with `requester`, so approvers and verifiers can recompute `statement.requesterDigest`. Persisted only inside the sealed request, and deleted with it. */
  readonly requesterSalt?: string;
  /** Exactly what will run: canonical arguments, reserved arguments removed. Present only while the hold is pending, and absent when the deployment shows facts only, which it can't for a tool with a target (ADR-004 decision 10). For a dead letter, only DeadLetterView shows it, to the dead-letter role. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
  /** Present with `request`: the same request as JSON text with every control, BiDi and invisible format character written as a visible escape. What an approval screen renders; `request` is for recomputing `requestDigest`. */
  readonly requestDisplay?: string;
  /** Base64url of at least 128 random bits from a CSPRNG, made when the hold is created. Present with `request`, so approvers and verifiers can recompute `statement.requestDigest`. Persisted only inside the sealed request, and deleted with it. */
  readonly requestSalt?: string;
  readonly plan: PlanView;
  /** The agent's own words (the plan goal). Untrusted: shown labelled as the agent's, never as a fact, never used in a decision. */
  readonly agentStatement?: string;
  /** True when this approver would be refused as a self-approval (ADR-003 §5.2). */
  readonly selfApproval: boolean;
  readonly decided?: { readonly decision: 'approve' | 'deny'; readonly approverRole: string; readonly at: number };
  readonly refusal?: HoldRefusal;
}

export interface ApprovalDecisionRequest {
  readonly decision: 'approve' | 'deny';
  /** Must equal the hold's current statementDigest: the approver decides on what they reviewed. */
  readonly statementDigest: Digest;
  /** Opaque, for example the approver's own signature over the HoldStatement. Base64url only ([A-Za-z0-9_-], no padding) and at most PERSISTED_LIMITS.attestationBytes UTF-8 bytes; anything else is refused, never cut. Copied unchanged into evidence; never parsed or verified by MCPack (decision 12). */
  readonly attestation?: string;
}

/**
 * What an approval service signs when it wants proof of the decision itself, not only of the statement (red team
 * RT-09; ADR-004 decision 12). The gate builds the same object from each decision or dead-letter action and records
 * its digest as ApprovalEvidence.actionDigest, so a signature over it verifies for exactly one decision. MCPack never
 * verifies the signature.
 */
export interface SignedAction {
  readonly v: 0;
  /** HoldStatement.resource: the approver API's resource identifier, which names the deployment. */
  readonly resource: string;
  readonly holdId: string;
  readonly statementDigest: Digest;
  readonly action: 'approve' | 'deny' | 'settle_done' | 'settle_not_done' | 'redispatch';
  /** Dead-letter actions only: the execution acted on. */
  readonly executionId?: string;
  /** 'settle_done' only: as in DeadLetterAction. */
  readonly resultRef?: string;
  /** The hold's expiresAt for 'approve' and 'deny'; its deadLetterUntil for a dead-letter action. */
  readonly notAfter: number;
}

/** Why a decision was not recorded. A hold outside the approver's tenant or roles reads as 'not_found'. 'request_key_unavailable': this copy lacks the key the request was sealed under. 'caller_check_unavailable': the caller-status hook failed or timed out; 'engine_unavailable': the engine's re-evaluation at run time failed or timed out (ADR-003 §5.4). In these, no grant is recorded and the hold stays pending. 'record_too_large': a record the decision would write exceeds recordBytes; the hold-time check makes this a defensive refusal only (ADR-004 decision 12). */
export type ApprovalRefusal = 'not_found' | 'self_approval' | 'already_decided' | 'stale_statement' | 'expired' | 'attestation_invalid' | 'attestation_too_large' | 'record_too_large' | 'request_key_unavailable' | 'caller_check_unavailable' | 'engine_unavailable';

/** `ok: true` means the decision was recorded. After an approval, `status` is 'executing', or 'refused' with `refusal` if a check at run time failed (ADR-003 §5.4), or 'approved' for a plan hold. */
export type ApprovalDecisionResponse =
  | { readonly ok: true; readonly status: HoldStatus; readonly refusal?: HoldRefusal }
  | { readonly ok: false; readonly reason: ApprovalRefusal };

// ── Dead letters (uncertain runs, ADR-003 §5.10; wire v0, ADR-004 decision 10) ──

/**
 * One dead letter as an operator with the dead-letter role sees it: everything an external queue needs to re-run it.
 * Served only to that role, in the operator's tenant. Never in events.
 */
export interface DeadLetterView {
  /** Absent once the dead-letter retention has ended, when it can no longer be rebuilt; `statementDigest` is still there. */
  readonly statement?: HoldStatement;
  /** Persisted on the hold (Hold.statementDigest), so an action can carry it after the retention ends (QA LOW-7). */
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** Who asked and their role, as verified when the hold was created: the Requester fields only, never the whole Principal or a token. Absent once the dead-letter retention has ended (QA LOW-7). */
  readonly caller?: Requester;
  readonly role?: string;
  readonly plan: PlanView;
  /** The canonical request the hold runs and its digest salt. Absent once the dead-letter retention has ended. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
  readonly requestSalt?: string;
  /** With `caller`, recomputes `statement.requesterDigest`. Absent once the dead-letter retention has ended. */
  readonly requesterSalt?: string;
  readonly executions: readonly ExecutionRecord[];
  readonly deadLetterUntil: number;
  /** The same on every run of the hold: `mcpack-idk2-` + base64url of 128 random bits made when the hold was created, kept inside the sealed request (ADR-003 §5.4). Never shown to the agent, in events or in evidence; only here. Absent once the dead-letter retention has ended, with the request. Runs carry it in the handler context or the forwarded request's `_meta`, never in arguments. */
  readonly idempotencyKey?: string;
}

/**
 * An operator's action on a dead letter (ADR-003 §5.10). Unknown keys are rejected: an action never carries a
 * request or arguments; a re-dispatch runs only the stored, sealed request. `executionId` names the execution acted
 * on; a re-dispatch must name the latest one, which must be 'uncertain'.
 */
export interface DeadLetterAction {
  readonly action: 'settle_done' | 'settle_not_done' | 'redispatch';
  readonly executionId: string;
  /** Must equal the hold's current statementDigest. */
  readonly statementDigest: Digest;
  /** 'settle_done' only. See ApprovalEvidence.resultRef. */
  readonly resultRef?: string;
  /** 'settle_not_done' only: upstream proof the attempt had no effect. It counts only if the tool's ProofVerifier confirms it; otherwise the action is an override, and the operator needs the override role and a `reason` (QA NEW-M5). */
  readonly proofRef?: string;
  /** Required for an override; at most PERSISTED_LIMITS.overrideReasonChars. */
  readonly reason?: string;
  /** As in ApprovalDecisionRequest. */
  readonly attestation?: string;
}

/** Why a dead-letter action was not recorded. 'stale_execution': it names an execution that is not the one it may act on. 'request_deleted': a re-dispatch after the dead-letter retention ended. 'attempt_limit': a re-dispatch when the hold already has PERSISTED_LIMITS.attempts executions. 'override_required': a settle as not done without proofRef, by an operator without the override role or without a valid reason. */
export type DeadLetterRefusal = ApprovalRefusal | 'stale_execution' | 'request_deleted' | 'attempt_limit' | 'override_required';

/** `ok: true` means the action was recorded. A re-dispatch reports the new execution, or `refusal` if a check failed; the hold then stays 'uncertain'. */
export type DeadLetterActionResponse =
  | { readonly ok: true; readonly status: HoldStatus; readonly newExecutionId?: string; readonly refusal?: HoldRefusal }
  | { readonly ok: false; readonly reason: DeadLetterRefusal };

/**
 * Optional, per tool (ADR-003 §5.10; QA NEW-M5): confirms that an operator's proofRef shows a run had no effect upstream,
 * for example by looking up the run's idempotency key at the upstream. Only `true` counts as proof; `false`, a throw, or no
 * answer before `signal` aborts (default 5 s) leaves settling as not done an override. Called outside the write lock.
 */
export type ProofVerifier = (input: { readonly tool: string; readonly proofRef: string; readonly idempotencyKey: string; readonly executionId: string }, signal: AbortSignal) => Promise<boolean>;

/**
 * In-process approval and dead-letter contract on the MCPack handle, never exposed over MCP. The approver API
 * (decision 10) and any embedding application are thin adapters over it. `approver` and `operator` are verified
 * Principals from the IdentityResolver with endpoint 'approver'; the gate checks rule AR (ADR-003 §5.2), with the
 * dead-letter role for dead-letter calls, and builds the grant or action record itself.
 */
export interface ApprovalQueue {
  list(approver: Principal, filter?: { readonly status?: HoldStatus; readonly cursor?: string; readonly limit?: number }): Promise<{ readonly holds: readonly HoldView[]; readonly next?: string }>;
  get(approver: Principal, holdId: string): Promise<HoldView | undefined>;
  decide(approver: Principal, holdId: string, request: ApprovalDecisionRequest): Promise<ApprovalDecisionResponse>;
  deadLetters(operator: Principal, filter?: { readonly cursor?: string; readonly limit?: number }): Promise<{ readonly items: readonly DeadLetterView[]; readonly next?: string }>;
  deadLetter(operator: Principal, holdId: string): Promise<DeadLetterView | undefined>;
  act(operator: Principal, holdId: string, action: DeadLetterAction): Promise<DeadLetterActionResponse>;
}

// ── Hold events (notification only, ADR-004 decision 11) ────────────────────

export type HoldEventType = 'hold.created' | 'hold.decided' | 'hold.completed' | 'hold.uncertain' | 'hold.expired';

/**
 * A notification. It carries no authority: nothing in MCPack accepts an event or changes state because of one.
 * Minimal on purpose: no arguments, facts, identities or results; a subscriber that needs them asks the approver API.
 * Delivered at least once, in `seq` order; `eventId` is stable across redeliveries.
 */
export interface HoldEvent {
  readonly v: 0;
  readonly eventId: string;
  readonly type: HoldEventType;
  readonly holdId: string;
  readonly kind: 'call' | 'plan';
  readonly status: HoldStatus;
  readonly approverRole: string;
  /** Journal sequence number of the state change the event reports. */
  readonly seq: number;
  readonly at: number;
}

/**
 * Receives hold events from the deployment's single delivery duty. Scoped and isolated (red team RT-25): it gets only
 * events for holds in its scope, through its own cursor and bounded backlog, so a slow subscriber delays only itself.
 * Must deduplicate by eventId. Core ships an in-process callback and a signed webhook.
 */
export interface HoldEventSubscriber {
  readonly name: string;
  /** The tenant, and the approver or dead-letter roles, whose holds it hears about: the filter the approver API applies to lists (ADR-004 decision 10). */
  readonly scope: { readonly tenant: string; readonly roles: readonly string[] };
  /** `missed`: events in its scope dropped from its own backlog since its last delivery; it should then list holds to resynchronise. A delivery may carry no events, only a `missed` count. */
  deliver(delivery: { readonly events: readonly HoldEvent[]; readonly missed: number }, signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
}

/**
 * Arguments of the `call_tool` tool (standard surface, ADR-002 §1). Unknown keys are rejected.
 * The inner call runs through the same pipeline as a direct tools/call of `name`. A `name` the
 * caller's role can't see, an unknown name, or a reserved tool name gets `Unknown tool: <name>`,
 * the same text and result shape as a direct call. Reserved arguments go inside `arguments`.
 */
export interface CallToolArguments {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** Reserved names. `RESERVED_TOOLS` is the standard surface every caller sees in tools/list. `RESERVED_ARGS` are reserved on every tool, gated or not; a tool schema that declares one stops startup (ADR-003 §2). */
export const RESERVED_TOOLS = ['search_tools', 'declare_intent', 'call_tool'] as const;
export const RESERVED_ARGS = ['plan_handle', 'hold_id'] as const;
/** Keys rejected outright, at any depth, by MCPack's scan of the raw message before the SDK parses it (ADR-003 §5a), on top of the own-property schema check and null-prototype parsing (QA F-10). */
export const FORBIDDEN_ARG_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
/**
 * Caps on what the gate persists (ADR-001 §4.6, QA F-6). A held call's request and result are capped before sealing
 * (ADR-003 §5.3, §5.4): a larger request is denied, not held; a larger result is stored cut short and marked truncated.
 * Over-long fact values become TruncatedFact. Engine output over the rule or score caps is an engine error (fail closed);
 * a deeper delegation chain or a longer subject refuses the token; a longer role name is a configuration error.
 * A call whose worst-case 'authorized' record wouldn't fit recordBytes is denied at hold time (ADR-004 decision 12).
 */
export const PERSISTED_LIMITS = { toolNameBytes: 128, goalChars: 500, recordBytes: 16 * 1024, batchBytes: 4 * 1024 * 1024, heldRequestBytes: 8 * 1024, heldResultBytes: 8 * 1024, attestationBytes: 4 * 1024, resultRefBytes: 256, factsBytes: 1024, attempts: 8, planTargets: 10, targetBytes: 128, overrideReasonChars: 500, rulesFired: 16, ruleIdBytes: 64, scores: 16, delegationHops: 8, subjectBytes: 256, roleBytes: 64 } as const;

// ── Evidence (Phase 19) ──────────────────────────────────────────────────────

export type EvidencePhase = 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'expired' | 'plan' | 'approval' | 'dead_letter' | 'gap' | 'alarm_gap' | 'checkpoint';

export interface EvidenceRecord {
  readonly v: 0;
  readonly seq: number;
  readonly ts: number;
  readonly phase: EvidencePhase;
  readonly decisionId: string;
  /** Pseudonymous: a keyed hash of the principal's budget key, not the raw subject (QA L-14). */
  readonly principalKey: KeyedDigest;
  readonly delegation?: readonly string[];
  readonly tool: string;
  /** Byte length of the original name. Present only when `tool` holds a keyed hash (content key) of an over-long or unknown name instead of the name (ADR-001 §4.6). A reader tells a hashed tool name from a real one only by the presence of `toolBytes`, never by the name's text, because tool names may contain colons. Phase 19 turns this into a discriminated union. */
  readonly toolBytes?: number;
  /** Keyed hash of the canonical arguments with the deployment key. Null when there are no arguments. */
  readonly argHash: KeyedDigest | null;
  /** Raw arguments, only under the 'raw' evidence profile (ADR-004 decision 7). */
  readonly args?: unknown;
  readonly outcome: Outcome;
  readonly rulesFired: readonly string[];
  readonly scores?: Readonly<Record<string, number>>;
  readonly planId: string | null;
  readonly holdId: string | null;
  readonly policyHash: Digest;
  readonly engine?: { readonly name: string; readonly version: string };
  /** The facts the deployment's evidence profile discloses (ADR-004 decision 7): null under 'minimal'; the rulebook's declared facts under 'facts' and 'raw', for example the amount and the limit it was checked against. */
  readonly facts: Facts | null;
  /** For 'gap' records: a lower bound on unrecorded decisions (D9). */
  readonly gapCount?: number;
  /** For 'alarm_gap' records: the stretch of journal history the tamper alarm can no longer verify, because compaction's kept file was deleted on schedule while the checkpoint store was unreachable (ADR-001 §4.6, board decision 9). */
  readonly unverifiable?: { readonly fromSeq: number; readonly throughSeq: number };
  /** On 'approval' and 'dead_letter' records, and on the 'authorized' record of a call run on approval or re-dispatched: who decided, and the opaque attestation unchanged (ADR-004 decisions 10 and 12). */
  readonly approval?: ApprovalEvidence;
  /** Only on a 'checkpoint' record: the deployment's first record (the starting setting), a switch announcement, or the first record of a compaction snapshot (a restatement of the active setting). Each is appended to the checkpoint store as a Checkpoint whose `setting` is this value; at startup the gate first verifies the journal against the store's latest checkpoint, then re-sends what the store hasn't acknowledged (ADR-001 §4.5; ADR-004 decision 9). Switches happen only at startup: the gate serves no call until the store acknowledges this checkpoint, or, if the sink has no `checkpoints`, logs that the switch isn't anchored outside. `alg` may only stay the same or get stronger. Phase 19 turns this into a discriminated union. */
  readonly nextHash?: HashSetting;
  /** The previous record's `hash`, method name included; after a switch it still carries the old tag. Only the deployment's very first record has an all-zero `prev`: the method name, a colon, then zeros as long as its hex output (96 for sha384). A snapshot's first record links to the head of the journal it replaces. */
  readonly prev: Digest;
  /** Evidence-only chain (ADR-001 §4.4): this record's position among evidence records alone, contiguous and never restarted, not even by compaction. */
  readonly evidenceSeq: number;
  /** The `hash` of the previous evidence record, method name included; after a switch it still carries the old tag, as `prev` does. The sink receives only evidence records, so this is the chain it can verify by itself. All-zero only on the deployment's very first record, as for `prev`. */
  readonly evidencePrev: Digest;
  /** Covers every field above, both links and method names included, so a method name can't be swapped without breaking either chain. */
  readonly hash: Digest;
}

/**
 * One checkpoint in the checkpoint store (ADR-001 §4.5, ADR-004 decision 7). The store keeps one chain of checkpoints
 * per deployment: each names the one before it, so the gate can extend the chain only from the latest, which it reads
 * and verifies its journal against at startup before it appends anything.
 */
export interface Checkpoint {
  readonly v: 0;
  /** Deployment ID from configuration. The store keeps one chain per deployment and answers reads only for it. */
  readonly deployment: string;
  /** Journal chain: the sequence number of the last record covered, and that record's `hash`. */
  readonly seq: number;
  readonly head: Digest;
  /** Evidence-only chain: the `evidenceSeq` of the last evidence record covered, and that record's `hash`. */
  readonly evidenceSeq: number;
  readonly evidenceHead: Digest;
  readonly policyHash: Digest;
  /** The setting for every record after `seq`: the new one on a switch announcement, otherwise the active one. Never weaker than the previous checkpoint's (decision 9). */
  readonly setting: HashSetting;
  readonly ts: number;
  /** Digest of the RFC 8785 canonical JSON of the checkpoint this one extends, in the method that checkpoint's `setting` names; null only on the deployment's first checkpoint. */
  readonly prev: Digest | null;
}

/**
 * Where tamper evidence comes from: a store the operator can't rewrite (decision 7). Both calls are authenticated with
 * the sink adapter's own credentials and scoped to one deployment. A store that can only append blindly doesn't qualify.
 */
export interface CheckpointStore {
  /** Where the store keeps checkpoints, as its adapter is configured. Only 'remote' counts as the off-machine tamper alarm (ADR-001 §4.8), which is never a basis for enforce mode; the reference file sink is 'local'. */
  readonly location: 'local' | 'remote';
  /**
   * Compare-and-append. The store accepts `cp` only if `cp.prev` is the digest of its latest checkpoint for the
   * deployment (null when it has none), `cp.seq` is greater than that checkpoint's and `cp.evidenceSeq` no smaller;
   * a `cp` equal to its latest is acknowledged again. Otherwise it answers 'conflict' and keeps its history unchanged.
   * Resolving `ok: true` is the acknowledgement.
   */
  append(cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }>;
  /** The latest checkpoint the store acknowledged for this deployment, or null. The gate reads it at startup before it appends anything (ADR-001 §4.5). */
  latest(signal: AbortSignal): Promise<Checkpoint | null>;
}

/**
 * Where records end up. Core's durable local buffer writes and fsyncs each
 * record before its decision takes effect; sinks drain the buffer
 * asynchronously and acknowledge. A sink must tolerate replays of records it
 * already acknowledged (idempotent by seq). It can verify the evidence-only
 * chain (`evidenceSeq`, `evidencePrev`) of what it holds by itself.
 */
export interface EvidenceSink {
  readonly name: string;
  write(batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  /** Present only when the sink keeps checkpoints (decision 7). Without it there is no tamper evidence, and a switch isn't anchored outside. */
  readonly checkpoints?: CheckpointStore;
  close(): Promise<void>;
}

// ── State (D8, ADR-001) ──────────────────────────────────────────────────────

export interface Versioned<T> {
  readonly version: number;
  readonly value: T;
}

export interface CommitBatch {
  /** key -> expected version (0 means the key must not exist). */
  readonly expect?: Readonly<Record<string, number>>;
  /** key -> new value, or null to delete. */
  readonly put: Readonly<Record<string, unknown | null>>;
  /** If set, the store refuses the batch (conflict 'notAfter') when the gate's time is at or past this as the batch is appended under the write lock. The gate's time never goes backwards: the larger of the system clock and the highest record timestamp read, plus monotonic time since (ADR-001 §4.4). Same units as the records' `expiresAt`. Every batch that reserves budget, starts a run or activates a plan carries it (ADR-003 §4, §5.4). */
  readonly notAfter?: number;
}

export type CommitResult = { readonly ok: true } | { readonly ok: false; readonly conflict: string };

export interface RecoveryReport {
  readonly records: number;
  /** This copy's writer number, one more than the highest `writer` record in the journal, recorded when it opened (ADR-001 §4.3). Every batch it writes carries it. Diagnostic only: with several copies writer numbers interleave; sequence continuity and the chain detect an unserialised writer. */
  readonly epoch: number;
  /** Operator-set configuration generation, which only goes up, recorded in this copy's `writer` record. Lower than the journal's highest: `open` refuses. Higher: older copies drain their in-flight runs on approval and exit (ADR-001 §4.7 item 10). */
  readonly configGeneration: number;
  /** Fingerprint of this copy's configuration (generation, policy hash, hash method and key IDs with a key check value per key, request-key IDs, requestState and webhook key IDs, approver rules, and digests of the role mapping, identity configuration and upstream routes; ADR-001 §4.7 item 10), recorded in its `writer` record. The same generation with a different fingerprint: `open` refuses and evicts no one. */
  readonly configFingerprint: Digest;
  /** Bytes of a defined torn tail that were quarantined and truncated; 0 if none. A gap record is written when this is non-zero. */
  readonly tornTailBytes: number;
  /** Where the quarantined bytes were copied, relative to the journal directory. */
  readonly quarantineFile?: string;
}

/**
 * Plans, holds, approvals, reservations and rolling-cap counters, shared by
 * every copy of a deployment (ADR-001 §4.7). `commit` is an atomic
 * compare-and-set batch: it takes the OS write lock for the batch, catches up
 * on other copies' batches, checks `expect` against that head, and resolves
 * only once the batch is durable (unless `durable: false`, used for
 * post-dispatch records, which are queued in order and become durable with
 * the copy's next batch). `open` takes the shared presence lock, then the
 * write lock to recover before the gate accepts calls. It repairs only a
 * defined torn tail and rejects every other kind of damage (ADR-001 §4.5). A
 * short write or an fsync error puts the copy's store in a failed state in
 * which every commit rejects. Enforce mode refuses a store whose sharing is
 * 'process', except in tests.
 */
export interface StateStore {
  readonly durability: 'memory' | 'durable';
  /** Which copies of a deployment may share this store. 'process': one copy only (memory store). 'host': every copy on one machine with a local filesystem (file store). 'cluster': copies on several machines (a later shared-store adapter). */
  readonly sharing: 'process' | 'host' | 'cluster';
  open(): Promise<RecoveryReport>;
  /** May be one catch-up behind other copies; `fresh` catches up first. A stale read can only make a later commit conflict. */
  get<T>(key: string, opts?: { readonly fresh?: boolean }): Promise<Versioned<T> | undefined>;
  commit(batch: CommitBatch, opts?: { readonly durable?: boolean }): Promise<CommitResult>;
  scan(prefix: string, opts?: { readonly limit?: number }): AsyncIterable<readonly [string, Versioned<unknown>]>;
  close(): Promise<void>;
}
```

## What is deliberately not in v0

- **Configuration shape** (rulebook format, caps, target and amount arguments, approval thresholds and windows, sealing). This belongs to Phase 19's sealed-rulebook work.
- **Rolling-cap counter layout.** It is internal to core and lives behind `StateStore` keys.
- **Proxy-mode upstream configuration** (`upstreams: [...]`). It is config, not an adapter interface (Phase 18).
- **Response detector interfaces** beyond the `evaluateResponse` placeholder (Phase 21).
- **The approval screen.** Built outside MCPack; it calls the approver API (decision 10).
- **The build-mode handler context** (`MCPackHandlerContext` in v1.1), including what a run on approval passes and withholds, and the `idempotencyKey`, `executionId` and `attempt` it carries on every run of a hold (ADR-003 §5.4). Phase 18 fixes the shape; the `_meta` key names for wrap and proxy mode are fixed with it.
- **Webhook wire details** (header names, signature encoding, retry schedule). Phase 18 fixes them; what the signature covers and the replay tolerance are fixed in decision 11.
- **Where stored requests, results and the event outbox live** in the `StateStore`. Internal to core, like the rolling-cap counters.

## Consequences

- Phase 17 implements `Principal`, `IdentityResolver` and `RoleMapping`, and the OIDC adapter targets `VerifiedToken`.
- Phase 18 implements the decision pipeline against `RiskEngine` and the plan and hold types, run on approval and the check-back (ADR-003 §5), the approver API with the approver rule, hold events, the attestation field and the developer command-line approver (decisions 10–12).
- Phase 19 implements `EvidenceRecord`, the buffer and `EvidenceSink`, and changes the file store's handling of mid-file corruption to match `StateStore.open`. It builds the file store for several copies (ADR-001 §4.7).
- Phase 19 turns `toolBytes` (present only with a hashed `tool`) and `nextHash` (only on `checkpoint` records) into discriminated unions.
- Phase 20 revises this ADR once (to v1). Phase 21 freezes it.

## Decisions (board, 2026-12-05)

The board went through every open decision of this ADR on 2026-12-05. "Board" means the board decided; "CTO default accepted" means the board accepted the CTO's default. **No decision from that review is still open.** The red-team fix round added the decisions listed after item 13, all decided by the board on 2026-12-05. D6's explicit sign-off on `Principal` and `VerifiedToken` is decision 1 below; the board accepted the ADR as a whole on 2026-12-05 (A4).

**Decided earlier the same day, and written into this ADR:**
- `call_tool` is part of the standard surface (decision 5).
- Several copies of a deployment share one store (decision 8; the design in ADR-001 §4.7 was confirmed the same day).
- An approved hold runs on approval, at most once; the agent checks back (decision 6; ADR-003 §5).
- At most once automatically; uncertain runs are kept as a dead-letter queue; re-runs only by explicit operator action (decision 6 and decision 10; ADR-003 §5.10).
- MCPack ships an approver API, hold events that are notification only, and an optional opaque approver attestation; the approval screen is built outside MCPack (decisions 10–12).
- The hold's approver role is enforced, with no self-approval by default (ADR-003 §5.2).

**The former open decisions:**

1. **D6 sign-off on `Principal` and `VerifiedToken`. Decided 2026-12-05 (board): signed off as written.** MCPack maps a verified token to a principal and never issues identity.
2. **Wire refusal set. Decided 2026-12-05 (board): accepted as written** (decision 4), with the plan recovery hints under ADR-003 §1's four rules (that ADR's decision 1).
3. **Reserved and forbidden names. Decided 2026-12-05 (board): accepted as written.** Arguments `plan_handle` and `hold_id`; forbidden keys `__proto__`, `constructor` and `prototype`; reserved tools `search_tools`, `declare_intent` and `call_tool` as the standard surface.
4. **Durable-state contract. Decided 2026-12-05 (board): accepted as written** (decision 8): `StateStore` shared by every copy of a deployment (`sharing`, `get(…, {fresh})`), `open` with the presence and write locks and refusal on non-tail damage, tied to ADR-001's decisions 1 and 5.
5. **Keyed content hashes and pseudonymous principal keys at rest. Decided 2026-12-05 (board): accepted as written.**
6. **Default hash method SHA-384. Decided 2026-12-05 (board): accepted as written** (decision 9); SHA-256 may still be chosen as the starting method.
7. **Approver API wire v0, including the dead-letter endpoints. Decided 2026-12-05 (board): accepted as written** (decision 10): its own listener and token audience, the hold and dead-letter requests, lists and lookups scoped to the approver's tenant, dead-letter actions under the approver rules, and `hold.uncertain` events with no request body.
8. **Developer approver with a static principal. Decided 2026-12-05 (board): accepted as written** (decision 10): over the local channel only, only when explicitly enabled, never for an HTTP deployment in enforce mode. On a machine where the agent runs commands as the same user it gives no protection against the agent approving its own holds, and neither does any other approver credential kept there (TM-64).
9. **Size caps. Decided 2026-12-05 (board): accepted with a change** (decisions 5 and 12): attestation 4 KiB; held request and result 8 KiB each; facts 1 KiB, with over-long values stored as keyed hashes (CTO default accepted); fired rules and scores 16 each, IDs and keys 64 bytes; delegation 8 hops, subjects 256 bytes; role names 64 bytes; a call whose worst-case record wouldn't fit denied at hold time; results kept 24 h. **Added:** operational metrics, with counts of shortened facts and `record_too_large` refusals, the record-size distribution, and a warning as sizes approach the caps (ADR-001 §4.6).
10. **`StateStore.sharing` replaces `shared`. Decided 2026-12-05 (board): accepted as written** (decision 8).
11. **Optional `CallerStatusCheck`. Decided 2026-12-05 (CTO default accepted)** (decision 1): fail closed when configured: `false` is final (`caller_inactive`); an error or timeout (default 5 s) refuses that decision (`caller_check_unavailable`) and leaves the hold pending; an answer is reused for up to 30 s across conflict retries. When not configured, the documented residual risk remains (ADR-003 decision 6).
12. **Local approver channel: a Unix socket by default. Decided 2026-12-05 (board): accepted as written** (decision 10): a socket in a 0700 directory (a named pipe on Windows), checked by the command-line approver before it sends a token; TCP on loopback only on opt-in.
13. **Dead-letter wire v0. Decided 2026-12-05 (board): accepted as written,** as part of item 7.

**Added by the red-team fix round (2026-12-05, A4.2):**

14. **Default evidence profile. Decided 2026-12-05 (board): `facts`** (red team RT-26, decision 7). The rulebook's declared facts, such as the amount and the target, are in clear in evidence, which is what makes it useful for audit without the deployment's keys. `raw` is an explicit opt-in per deployment, documented with its consequences: a stolen journal reveals request content, records grow so `record_too_large` is more likely, and personal data stays until the retention deadline. The alternative, `minimal` by default, would have meant an auditor needs the content key to check any amount or target.
15. **Role resolution. Decided 2026-12-05 (board)** (red team RT-06, decision 13). Patch v1.1.x now, as v1.1.1 (a separate code fix on the v1.1.1 branch). In v2: `inherits` separate from `tools`, own-property lookups only, role/tool name overlaps and prototype names refused at startup, and in enforce mode an empty `roles` refused without an explicit allow-all. Tests RR-1 to RR-4.
16. **What the approver sees for a tool with a target. Decided 2026-12-05 (board)** (red team RT-10, decision 10). The view always shows the target in full: no facts-only view and no truncated or hashed target for such a tool. Unicode control and BiDi characters are made visible. The truncation rule only shrinks the facts. Tests VW-1 to VW-3.
