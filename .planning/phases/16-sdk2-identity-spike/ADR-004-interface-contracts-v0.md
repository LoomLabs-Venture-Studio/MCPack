# ADR-004: Interface contracts, v0

**Status:** Proposed. D6 requires the board's **explicit sign-off** on this ADR; the board gave it for `Principal` and `VerifiedToken` on 2026-12-05, and decided every open decision the same day (see Decisions). Revised 2026-12-01 after the QA review (F-1, F-3, F-5, F-6, F-10, F-13, F-14, L-10, L-14). Revised 2026-12-04: hashes name their method (board-approved); switches made one-way and pinned to seq after QA review. Revised 2026-12-05 for the board's decisions that day: `call_tool` in the standard surface (decision 5), several server copies (decisions 8 and 9), run on approval and the agent's check-back (decision 6), and the approver API, hold events and approver attestation (decisions 10–12). The same day's CTO review and QA fix round added the caller-status hook, tenant-scoped approvers, the configuration generation and fingerprint, `CommitBatch.notAfter`, the local Unix-socket channel and the attestation format. The open decisions are listed at the end.
**Date:** 2026-12-01, revised 2026-12-05
**Phase:** 16, SDK 2.x and identity spike
**Depends on:** D6 (approved 2026-11-30), which fixes the public `Principal` type; ADR-001 (state, including several copies); ADR-002 (the standard surface); ADR-003 (plan binding, holds and approvals)
**Threat model:** `16-THREAT-MODEL.md`, written first. This ADR carries R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-11, R-12, R-16, R-17, R-19, R-20, R-22, R-24, R-25, R-26, R-27 and R-28 into types.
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
| `Principal`, `VerifiedToken`, `IdentityResolver`, `RoleMapping`, `CallerStatusCheck` | The verified caller, the authorization contract from token to role (D6), and an optional check that a held call's caller is still active | Core maps the token; adapters verify it (OIDC/JWKS) and may supply the status check |
| `RiskEngine`, `Decision`, `CallContext`, `PlanContext`, `RuleHit` | Scoring adapter interface and the decision type | Core ships a rule-only reference engine; adapters ship real engines |
| `CallToolArguments` | Arguments of `call_tool`, part of the standard surface (ADR-002 §1) | Core |
| `PlanRequest`, `Plan`, `PlanResult`, `Hold`, `HoldStatus`, `HoldRefusal`, `ApprovalGrant`, `HeldResult`, `HoldStatusResult`, `ApprovalQueue` | Plans, holds, single-use approvals, run on approval and the agent's check-back (ADR-003 §5) | Core |
| `HoldStatement`, `HoldView`, `ApprovalDecisionRequest`, `ApprovalDecisionResponse`, `ApprovalRefusal`, `ApprovalEvidence` | The approver API's wire shape and what an approval records (decisions 10 and 12; ADR-003 §5.2) | Core ships the API and a developer command-line approver; the approval screen is built outside MCPack |
| `DeadLetterView`, `DeadLetterAction`, `DeadLetterActionResponse`, `DeadLetterRefusal`, `ExecutionRecord`, `ExecutionErrorClass` | Uncertain runs kept as a dead-letter queue, and the operator actions on them (decision 10; ADR-003 §5.10) | Core ships the API; any re-run queue is built outside MCPack |
| `HoldEvent`, `HoldEventType`, `HoldEventSubscriber` | Hold notifications (decision 11) | Core ships an in-process callback and a signed webhook; subscribers live outside MCPack |
| `EvidenceRecord`, `EvidenceSink` | Evidence record format and sink interface (Phase 19) | Core ships the durable buffer and a reference file sink; adapters ship real sinks |
| `StateStore`, `CommitBatch`, `Versioned`, `RecoveryReport` | Durable state with atomic compare-and-set batches, shared by every copy of a deployment (D8 as revised 2026-12-05, ADR-001 §4.7) | Core ships memory and file stores; an adapter for copies on several machines comes later |
| `HASH_ALGS`, `HashAlg`, `Digest`, `KeyedDigest`, `SealedBlob` | Persisted hashes and sealed data that name their method, and their key if keyed (R-19) | Core |

## Decisions in the contracts

1. **`Principal` is the public identity type** (D6, R-8).
   - It carries issuer, subject, client ID, tenant, the `act` delegation chain, scopes, a stable `budgetKey` and a user-level `userKey`.
   - It never carries the raw token. Extra claims appear only when the deployment allowlists them.
   - MCPack only maps a `VerifiedToken` to a `Principal`. Verification is the adapter's job, and issuing identity is nobody's job inside MCPack.
   - The same `IdentityResolver` verifies callers and approvers. Its `endpoint` input names the listener (the MCP endpoint or the approver API, decision 10), so the resolver checks the audience that belongs to it.
   - **`CallerStatusCheck`** (2026-12-05) is an optional third identity hook. A held call runs on approval without a fresh caller token, so a deployment can supply this check against its identity system. When configured, the run on approval calls it first, with the caller's principal as verified when the hold was created, and fails closed: `false` refuses the run for good (`caller_inactive`); a throw or a timeout refuses that decision (`caller_check_unavailable`) without a grant and leaves the hold pending for a retry, with the failure recorded (ADR-003 §5.4 check 3). When it isn't configured, the residual risk in ADR-003 §5.4 stays, bounded by the hold's expiry.
2. **`VerifiedToken` mirrors the SDK's `AuthInfo`.** An `OAuthTokenVerifier` written for SDK 2.x plugs in unchanged. The issuer, subject, `act` and tenant claims travel in `extra`, as in the spike's `JwksVerifier` (`q02`).
3. **The engine never has the last word on safety.**
   - Core runs hard rules and plan checks before the engine.
   - A `critical` rule never maps to `allow`.
   - If the engine throws or times out, core fails closed (configurable).
   - `evaluateResponse` can only raise scores.
   - `RuleHit.detail` goes to evidence only (R-9).
4. **The wire stays narrow** (R-9).
   - The wire types are `PlanResult`, `HeldResult`, `HoldStatusResult`, the fixed `PLAN_REQUIRED` text, the fixed plan-check recovery hints of ADR-003 §1 (board decision 2026-12-05, under that section's four rules: visible tools only, the caller's own plan only, generic rulebook and engine refusals, fixed text without numbers or identifiers), the fixed hold texts (ADR-003 §5.1, §5.5), and generic refusals carrying a `decisionId`.
   - Role denials stay `Unknown tool: X`, including for the inner name of `call_tool`.
   - Nothing else about rules or scores reaches the caller.
5. **Reserved names** (R-7).
   - Tools: `search_tools`, `declare_intent`, `call_tool`. These three are the standard surface that `tools/list` returns to every caller (board decision 2026-12-05; ADR-002 §1).
   - `call_tool`'s arguments are `CallToolArguments`. Its inner name gets the same role check as a direct call; a hidden, unknown or reserved inner name gets `Unknown tool: <name>`, the same text and result shape as a direct call (R-11).
   - Arguments: `plan_handle`, `hold_id`. A call that carries `hold_id` is a check-back and never runs anything (ADR-003 §5.5).
   - A tool schema that declares a reserved argument stops startup. The gate strips reserved arguments before forwarding.
   - **Forbidden argument keys** (`FORBIDDEN_ARG_KEYS`: `__proto__`, `constructor`, `prototype`) are rejected outright, on top of the own-property schema check and null-prototype parsing (R-16). The prototype's `k in props` check (`gate.ts:264`) accepted inherited names (QA F-10).
   - **Persisted limits** (`PERSISTED_LIMITS`): tool names 128 bytes, goal 500 characters, 16 KiB per record, 4 MiB per batch (ADR-001 §4.6, QA F-6); a held call's request and result 8 KiB each before sealing (ADR-003 §5.3, §5.4); facts 1 KiB serialized, with an over-long value stored as a keyed hash plus its length (`TruncatedFact`), as for tool names, and bound by its keyed hash in a hold statement; an approver attestation 4 KiB (decision 12); fired rules and scores 16 each, IDs and keys 64 bytes; delegation chains 8 hops with subjects of 256 bytes; role names 64 bytes (ADR-001 §4.6). The gate reports metrics for the caps, with counts of shortened facts and `record_too_large` refusals, the record-size distribution, and a warning as sizes approach the caps (board decision 2026-12-05; ADR-001 §4.6).
6. **Holds and approvals bind to content** (R-6), **and an approved call runs at most once, started by the gate; an `uncertain` run is settled by an operator** (board decision 2026-12-05; ADR-003 §5 and decision 10).
   - `Hold.contentHash` is a **keyed hash (HMAC with the deployment key)** of the canonical `{tool, args}` with reserved arguments removed, written as a `KeyedDigest` (decision 9). v0 originally said plain SHA-256; QA brute-forced an unkeyed hold hash back to invoice and amount in about 52 ms (F-13).
   - `Hold.planId` is the plan the hold belongs to. The run on approval re-checks that plan and charges only it; nothing the agent sends picks the plan or starts the run (ADR-003 §5.4, F-5).
   - `Hold.approverRole` is set when the hold is created. A call that would have no approver role is denied, not held.
   - **The stored request.** The canonical request a hold will run is stored as a `SealedBlob` (AES-256-GCM under the deployment request key, `aes256gcm:<keyId>:…`), bound to the hold by its associated data, checked against `contentHash` before use, and deleted when the hold is final. A stored result is sealed the same way and kept for the result retention period (ADR-003 §5.3–§5.5). Where they live in the `StateStore` is internal to core.
   - **`HoldStatus`** follows ADR-003 §5: a hold leaves `pending` only once, by CAS, which is what makes the run happen at most once across copies. `HoldRefusal` names why an approved call didn't run, including `caller_inactive` from the optional caller-status hook (decision 1).
   - Hold expiry is capped at the plan's expiry.
   - **`ApprovalGrant`** is bound to approver, principal, hold, keyed content hash, plan and policy. It is recorded and used up in the same batch that starts the run or refuses it, so it has no separate expiry and can't be used again, across restarts and copies.
   - **`HeldResult` and `HoldStatusResult`** are what the agent sees: held, or approved and running, with `expires_at`; then the stored result, or a fixed status text. A check-back never runs anything.
   - **Dead letters** (board decision 2026-12-05; ADR-003 §5.10). An `uncertain` hold is kept as a dead letter: its sealed request stays until an operator settles it or the dead-letter retention ends (default 7 days). Every run is an `ExecutionRecord` in `Hold.executions`, with its own reservation. Operators settle a dead letter as done or not done, or re-dispatch it, each an explicit, single decision; nothing re-runs it automatically. `HoldStatus` gains `not_done`. `ApprovalEvidence` also records these actions.
   - **Idempotency key** (board decision 2026-12-05; ADR-003 §5.4). Every run of a hold carries the same key, derived from the hold ID (`mcpack-idk1-…`), never stored and the same across switches: in the build-mode handler context, and in the forwarded request's `_meta` (`mcpack/idempotency-key`, `mcpack/execution-id`) in wrap and proxy mode. `DeadLetterView.idempotencyKey` shows it. MCPack never puts it in, or otherwise invents, upstream arguments.
   - `ApprovalQueue` stays the in-process approval contract, on the MCPack handle and never exposed over MCP, like `getAnalytics` in v1.1. It now takes the verified approver `Principal`, and the gate checks the approver rule (ADR-003 §5.2) and builds the `ApprovalGrant` itself. The approver API (decision 10) is a thin HTTP adapter over it.
7. **Evidence** (R-10).
   - Records carry keyed argument hashes, and raw arguments only by opt-in.
   - `principalKey` is pseudonymous: a keyed hash, not the raw subject (QA L-14).
   - The chain links each record to the previous one (`prev` and `hash`).
   - Records distinguish `authorized` from `completed` and `uncertain`, and `gap` records carry a lower-bound count (D9). An `expired` record notes a hold that nobody decided in time.
   - `approval` records, and the `authorized` record of a call run on approval, carry `ApprovalEvidence`: the approver's pseudonymous key, role and kind, the statement digest, whether it was a self-approval the rulebook allowed, and the opaque attestation unchanged (decisions 10 and 12). Refused approval attempts are recorded too.
   - Sinks acknowledge by sequence number and must be idempotent, because a replay after a crash can resend acknowledged records.
   - `checkpoint` is optional on the sink, and the docs must say that tamper evidence exists only if the checkpoint store is one the operator can't rewrite.
8. **`StateStore` is asynchronous**, unlike the spike's synchronous `get`, so a shared-store adapter fits the same contract.
   - `commit` is an atomic compare-and-set batch that resolves once durable. With `durable: false` (post-dispatch records only), the batch is queued in order and becomes durable with the next batch.
   - **Several copies of a deployment share one store** (board decision 2026-12-05; ADR-001 §4.7). Each `commit` takes the OS write lock for that batch, catches up on other copies' batches, and checks `expect` against that head. `get` may be one catch-up behind; `get(key, {fresh: true})` catches up first. A stale read can only make a later `commit` conflict.
   - `open` takes the shared presence lock (or, when a hash-method switch is needed, only the exclusive one, never upgrading from shared; ADR-001 §4.7 item 10), then the write lock to recover: it validates the journal, repairs only a defined torn tail (quarantined, reported in `tornTailBytes` and `quarantineFile`) and rejects every other kind of damage (ADR-001 §4.5, F-3). It writes this copy's `writer` record (`RecoveryReport.epoch` is the writer number, which replaced the pid-based `lockTakenOverFromStalePid`, QA F-1; `RecoveryReport.configGeneration` and `configFingerprint` are the operator-set configuration generation and the fingerprint the record carries, QA M4 and NEW-M2) and releases the write lock. It refuses to open with a generation lower than the journal's highest, or with the same generation and a different fingerprint (ADR-001 §4.7 item 10).
   - A short write or an `fsync` error puts the copy's store in a failed state in which every commit rejects (F-2).
   - `CommitBatch.notAfter` makes the store refuse a batch whose time has passed when it is appended under the write lock. The run on approval uses it to re-check expiry at commit time (ADR-003 §5.4, QA M2).
   - `sharing` says which copies may share a store, replacing `shared: boolean`: `'process'` for the memory store (one copy; enforce mode uses it only in tests), `'host'` for the file store (every copy on one machine with a local filesystem), `'cluster'` for a later shared-store adapter across machines.
9. **Hashes name their method** (R-19, board-approved 2026-12-04).
   - **Format.** Every persisted hash is a string that names the method that produced it. A later switch to a stronger hash then needs no record-format change and no migration.
     - Unkeyed (`Digest`): `<alg>:<hex>`, for example `sha384:9f2c…`. The chain's `prev` and `hash`, the checkpoint `head` and every `policyHash` use it.
     - Keyed (`KeyedDigest`, an HMAC with a deployment key): `hmac-<alg>:<keyId>:<hex>`, for example `hmac-sha384:k2:51ab…`. The evidence `principalKey` uses the principal key. `argHash`, both `contentHash` fields, plan-handle hashes and hashed tool names use the content key (ADR-001 §5).
     - `alg` is one of `sha256`, `sha384` or `sha512` (`HASH_ALGS`). Hex is lowercase. `keyId` names the key and must match `[A-Za-z0-9_-]{1,32}`, checked at runtime. It is never the key, and it is never derived from the key.
     - A plan is stored under the state key `plan:${KeyedDigest}`, the keyed hash of its handle (ADR-001 §2).
     - An over-long or unknown tool name is stored in `EvidenceRecord.tool` as a keyed hash under the content key, with the name's byte length in `toolBytes` (ADR-001 §4.6). A reader tells a hashed tool name from a real one only by the presence of `toolBytes`, never by the name's text, because tool names may contain colons.
   - **The method name is part of the hashed bytes.** A record's own `hash` covers every tagged string in the record, and `prev` carries its own tag. So a label can't be swapped without breaking the chain.
   - **One active setting at a time.** The deployment has exactly one *active* method, with one content key and one principal key, used for every new hash. Older methods and keys are *verify-only*. They are accepted only to verify records up to and including the checkpoint that switched away from them, and in the `prev` of the record right after that checkpoint. A verify-only tag on any later record is rejected.
   - **The method for each seq is computed, not read from the tag.** It comes from the `nextHash` of the deployment's first record, or of the restatement that opens a compaction snapshot, plus each later `nextHash` checkpoint. A verifier rejects any record whose tags don't match the method computed for its seq. The only exception is `prev`, which carries the previous record's tag.
   - **How a switch is recorded.** A `checkpoint` record announces the switch in its `nextHash` field (method, content key ID and principal key ID), and the sink's `checkpoint` call carries the same field, so the outside store records the switch too. The announcing checkpoint is hashed under the **old** method. The next record's `prev` is that hash, still carrying the old tag, and that record's own `hash` uses the new method.
   - **Switches happen only at startup, and count only once the sink has acknowledged them.**
     - The gate starts with the new configuration and runs the startup switch batch in this order:
       1. Write the closing records, if any (see below), hashed under the old method.
       2. Write the announcing checkpoint, also under the old method.
       3. Send the checkpoint to the sink and wait for the acknowledgement.
       4. Serve calls.
     - Nothing is written between the checkpoint and the acknowledgement. The acknowledgement puts the switch in the store the operator can't rewrite.
     - If the acknowledgement never comes, the gate doesn't start. It fails closed, as it does when the local head is behind the sink's last checkpoint (ADR-001 §4.5).
     - An announcement the sink hasn't acknowledged is re-sent at every start. Until it is acknowledged, the configuration can't name any other target, because that would be a downgrade or a different switch. The operator has to fix the sink.
     - A verifier given the sink's checkpoints trusts their `nextHash` history over the local journal's.
     - **With several copies** (ADR-001 §4.7 item 10), the switching copy must be alone: it takes the presence lock exclusively, or refuses to start while other copies run. So nothing is written between the checkpoint and the acknowledgement. A running copy that finds a `nextHash` different from its own setting stops writing and exits; a copy started later with the old setting refuses to start.
   - **A sink without `checkpoint` can still switch.** The switch takes effect locally at startup, and the gate logs a startup warning that the switch isn't anchored outside. Without checkpoints there is no tamper evidence anyway (decision 7). The one-way rule still applies.
   - **Switches are one-way.** `nextHash` may name only the same or a stronger method (`sha256` → `sha384` → `sha512`), with any key change allowed. A retired key ID is never reused or made active again. The gate refuses to start with a configuration that would move to a weaker method.
   - **Key rotation follows the same rules.** A key change is a switch, and retired keys are verify-only.
   - **Items made under the old method or content key are closed at the switch, so no old tag appears after it.**
     - Only when the method or the content key changes: in step 1 of the startup switch batch, the gate closes every live hold and plan made under the old method or content key. A pending hold becomes `closed` and its stored request is deleted. A hold found `executing` becomes `uncertain`, not `closed`, because its call may have run (ADR-003 §5.4). Such a hold, and any earlier dead letter, can still be read and settled after the switch but not re-dispatched, because re-dispatch re-checks the content hash under the old key (ADR-003 §5.10). A change to the principal key alone closes nothing. The closing records refer to the closed items **by ID only** and carry no old hashes.
     - The closing record for a plan is filed under the plan's ID, not under its `plan:` key. The old `plan:${KeyedDigest}` entry is left in place but can't be reached, because lookups use only the active method and key. The next compaction drops it.
     - Closed items must be redone. A plan closed this way gets the normal "declare a new plan" refusal. Plan handles are looked up only under the active method and key. Nothing is re-hashed.
     - The next compaction drops the closed items and never rewrites them (ADR-001 §4.6). Grants tied to those holds are dropped too: a closed hold can't run, so there is nothing to replay.
   - **Fail closed.** The gate and any verifier reject a hash whose method or key is neither active nor verify-only for its seq. They never fall back to another method or key, and they never treat two hashes with different methods as equal.
   - **Start of the chain.** An all-zero `prev` is allowed only on the deployment's very first record: the method name, a colon, then zeros as long as that method's hex output (96 zeros for `sha384`, 64 for `sha256`, 128 for `sha512`). That first record is a `checkpoint` whose `nextHash` states the starting setting. After compaction (ADR-001 §4.6), the snapshot's first record links to the head of the journal it replaces, not to zero.
   - **Compaction restates the active setting.** The first record of every compaction snapshot is a `checkpoint` record whose `nextHash` restates the active setting (method, content key ID and principal key ID). It is a restatement, not a switch, and the one-way rule allows it because nothing changes. The method for every record after it is computed from that restatement.
   - **Every setting goes to the sink, and startup compares them.**
     - The first checkpoint, every switch announcement and every compaction restatement are all sent to the sink as checkpoints. With a checkpoint-capable sink, the sink therefore always holds at least one setting.
     - At startup, the gate first re-sends any checkpoint carrying `nextHash` that the sink hasn't acknowledged (a first checkpoint, an announcement or a restatement) and waits for the acknowledgement. Only then does it compare the latest `nextHash` in the local journal with the latest `nextHash` the sink has acknowledged. If the re-send fails or the two differ, the gate refuses to start.
     - This applies only when the sink keeps checkpoints. Without one, decision 7's limit applies.
   - **Default method: SHA-384** (HMAC-SHA-384 for keyed hashes). SHA-384 meets the US government's post-quantum guidance for hashes (CNSA 2.0). The difference from SHA-256 is negligible at these record sizes (16 KiB or less), whether or not the CPU has SHA-256 instructions. Nothing is built yet, so changing the default now is free. A deployment may still choose SHA-256 and switch up later.
   - `EvidenceRecord.v` stays `0`, because the format changes before anyone has built against it.
10. **Approver API** (board decision 2026-12-05; ADR-003 §5.2). The approval screen is built outside MCPack. MCPack ships the doorway such a screen calls, hold events (decision 11) and a developer command-line approver.
    - **Separate from the agent-facing MCP endpoint, and never an MCP tool.** It has its own listener; it is never a path on the MCP endpoint's listener (QA L12). It speaks HTTP and accepts only `Authorization: Bearer` tokens, never cookies.
      - **Local, by default: a Unix domain socket** (QA M5) in a directory with mode 0700, owned by the deployment's OS user. On Windows, a named pipe whose access list admits only that user. Node can't check a connecting process's user, so the directory permissions decide who can connect. Before it sends a token, the developer command-line approver checks the socket: owned by its own user, a socket and not a symlink, in a directory with mode 0700 owned by that user. Otherwise it refuses to connect.
      - **TCP on loopback** only when the deployment opts in. Host and Origin are validated there (TM-09). A loopback port can be taken first by any local process, which the docs say (TM-62).
      - **Anything else** needs TLS, directly or through a proxy, and explicit configuration.
    - **Authentication through the same identity hook as callers.** `IdentityResolver` with `endpoint: 'approver'`, and the same `OAuthTokenVerifier` checking the approver API's own resource (RFC 8707 audience). A caller's token for the MCP endpoint is therefore refused here (TM-62). The approver's `Principal` and `RoleMapping` give the role that rule AR checks.
    - **Wire (v0), JSON:**

      | Request | Answer |
      |---|---|
      | `GET /v0/holds?status=pending&cursor=…&limit=…` | `{ holds: HoldView[], next?: string }`, with only the holds in the approver's tenant that the approver's roles may decide (ADR-003 §5.2 rules 2–3) |
      | `GET /v0/holds/{holdId}` | `HoldView`, or 404, also for a hold in another tenant or outside the approver's roles |
      | `POST /v0/holds/{holdId}/decision`, body `ApprovalDecisionRequest` | `ApprovalDecisionResponse` |
      | `GET /v0/dead-letters?cursor=…&limit=…` | `{ items: DeadLetterView[], next?: string }`: uncertain holds in the operator's tenant that the operator's dead-letter role may act on (ADR-003 §5.10) |
      | `GET /v0/dead-letters/{holdId}` | `DeadLetterView`, or 404 |
      | `POST /v0/dead-letters/{holdId}/action`, body `DeadLetterAction` | `DeadLetterActionResponse` |

      HTTP status: 401 for a missing or bad token; 404 `not_found`; 403 `self_approval`; 409 `already_decided`, `stale_statement` or `stale_execution`; 410 `expired` or `request_deleted`; 413 `attestation_too_large` or `record_too_large`; 503 `request_key_unavailable` or `caller_check_unavailable` (retry later; the hold stays pending); 400 `attestation_invalid`; otherwise 200, including an approval whose run was refused at the checks (`status: 'refused'` with the reason). The `decision` answer comes once the decision is durable and the run has started or been refused; the run's outcome arrives through `GET` and events. The same holds for a dead-letter `action`. The dead-letter view, with the canonical request, the caller's principal and the execution history, is served only to the dead-letter role, and only in the operator's tenant.
    - **What an approver sees (`HoldView`).** The gate-computed facts; the exact canonical request that will run, unless the deployment chooses to show facts only; the plan's limits and usage; who asked, as verified when the hold was created; and the `HoldStatement` with its digest, which is what an approver may sign. The agent's own words (the plan goal) appear only in a separate field labelled as the agent's, never as a fact (TM-35).
    - **What the statement digest covers** (QA L7). Everything shown that can't change while the hold is pending: tool, content hash, plan, policy, tenant, approver role, facts (a truncated fact by its keyed hash) and expiry, and, when the request is displayed, `requestDigest`, the digest of the displayed canonical request. So an approval is bound to the request the approver actually saw.
    - **`requestDigest` is salted** (QA NEW-M1, F-13). An unkeyed digest of the request inside the persisted `statementDigest` would let low-entropy arguments be guessed from the journal, as F-13 showed for unkeyed hold hashes. So its input is `{salt, request}`, where the salt is at least 128 random bits from a CSPRNG, made per hold. `HoldView.requestSalt` shows the salt, so approvers and verifiers can recompute the digest. The salt is persisted only inside the sealed request, so it is deleted with it; after that the journal holds nothing that a guess at the arguments can be checked against. ADR-003 test RA-9 scans the journal bytes for this. The plan's current usage and the agent's own words are shown but not covered: usage changes as the plan is used, and the agent's words are untrusted context, not part of what is approved.
    - **Several copies.** The listener is a single duty: the copy holding its duty lock binds the socket or port, and the others retry (ADR-001 §4.7). On a Unix socket, the copy taking the duty removes a leftover socket file only after a connection to it fails, and only inside the 0700 directory. Every copy shares the holds, so the copy serving the API sees all of them, and the run can start in any copy. In a stdio deployment the API is up only while the client runs a copy (threat model §4).
    - **Developer command-line approver.** It ships with MCPack and calls this API like any external service. With a verified token it is an ordinary approver. For local development it can use a static approver principal with a local token file (mode 0600). That is accepted only over the local socket (or opt-in loopback TCP) and only when the deployment explicitly enables it; never for an HTTP deployment in enforce mode. Approvals made that way are marked `approverKind: 'static'` in evidence. An agent that can run commands as the same OS user can read that token file, and the same holds for any approver credential kept on that machine (TM-64).
11. **Hold events** (board decision 2026-12-05).
    - **Types:** `hold.created`; `hold.decided` (approved or denied, or a dead letter re-dispatched, status `executing`); `hold.completed` (completed, failed or refused, or a dead letter settled as done or not done); `hold.uncertain` (the latest run's outcome is unknown and the hold is now a dead letter; board decision 2026-12-05); `hold.expired` (expired or closed). `hold.uncertain`, like every event, carries no request body.
    - **Notification only.** An event carries no authority. No MCPack endpoint accepts an event, and nothing in MCPack changes state because of one. Approving still takes an authenticated decision through the approver API (TM-65).
    - **Minimal payload (`HoldEvent`):** event ID, type, hold ID, kind, status, approver role, journal sequence number, time, and a `missed` count after an overflow. No arguments, facts, identities or results; a subscriber that needs them asks the approver API with its own token.
    - **At-least-once delivery.** Each event is written to an outbox in the same batch as the state change it reports, so an event exists exactly when the change is durable. The single delivery duty (ADR-001 §4.7) sends events to each configured `HoldEventSubscriber` in `seq` order, retries with backoff, and records each subscriber's acknowledged position. A retry or a takeover by another copy can deliver an event again with the same `eventId`; subscribers deduplicate by it.
    - **Signed webhook deliveries.** The webhook signs each delivery with an HMAC under a deployment webhook key, with a key ID (ADR-001 §5), so a receiver can reject forgeries. Since an event can't approve anything, a forged one could at most prompt a screen to refresh.
    - **Bounded outbox.** When it is full, the oldest undelivered events are dropped, and the next delivered event carries `missed`; the subscriber then lists holds to resynchronise (TM-66). The approver API is always the source of truth.
12. **Approver attestation** (board decision 2026-12-05).
    - `ApprovalDecisionRequest.attestation` is optional and opaque: for example, the approver's own signature over the `HoldStatement`.
    - **Format and size** (QA L4). Base64url only (`[A-Za-z0-9_-]`, no padding), so its JSON form needs no escaping and can't carry control characters into logs. At most `PERSISTED_LIMITS.attestationBytes` (4 KiB), measured as the UTF-8 bytes of the serialized value. Other characters are refused (`attestation_invalid`), and a larger one is refused (`attestation_too_large`). It is never cut.
    - **It fits every record that carries it** (revised in the second QA round, LOW-4). The attestation sits in three records: the `ApprovalGrant` (state), the `approval` evidence record, and the `authorized` evidence record of the run. A dead-letter action carries it the same way, in its `dead_letter` record and, for a re-dispatch, in the `authorized` record of the new run; the 256-byte result reference fits the same budget. Every other field of those records is capped (ADR-001 §4.6): facts 1 KiB, fired rules and scores 16 each with 64-byte IDs and keys, delegation chains of 8 hops with 256-byte subjects, role names 64 bytes, tool names 128 bytes. Without raw arguments in evidence (the default), the largest record therefore stays under about 11 KiB. With raw arguments opted in (up to 8 KiB), it can exceed 16 KiB, so the guarantee comes from a check **when the hold is created**: the gate computes the size of the `authorized` record the run would write, with a maximum-size attestation and approver fields, and denies the call instead of holding it if that wouldn't fit (`record_too_large`). At decision time every record is still measured before queuing; one that would exceed the limit refuses the decision with `record_too_large`, never `attestation_too_large`, and is never truncated.
    - MCPack never parses or verifies it. It copies it unchanged into the `ApprovalGrant` and into `EvidenceRecord.approval` (`ApprovalEvidence`), next to the `statementDigest` the approver reviewed, so a verifier outside MCPack can check it later. The evidence chain covers it. Persisting `statementDigest` reveals nothing about the arguments, because its only argument-derived input is the salted `requestDigest`.
    - It is never sent to the agent, and it plays no part in the gate's decision.
    - The docs say that MCPack doesn't vouch for it, and that whatever the approval service puts in it lands in evidence as it is, without pseudonymisation (TM-67).

## Contracts (v0)

```ts
/**
 * MCPack v2 interface contracts, v0 (ADR-004). Types plus a few constants (hash methods, reserved names and limits); no other runtime code.
 * Expected to change once in Phase 20, frozen after Phase 21.
 * Threat model requirements: R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-11, R-12, R-16, R-17, R-19, R-20, R-22, R-24, R-25, R-26, R-27, R-28 (16-THREAT-MODEL.md).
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
 * The nonce is a fresh random 96 bits from a CSPRNG, never a counter; at most 2^32 seals per key. The associated data
 * is a purpose label ('request' | 'result'), the hold ID and the content hash. `keyId` follows the KeyedDigest rule.
 * The type checks only the method prefix.
 */
export type SealedBlob = `aes256gcm:${string}:${string}`;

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
  readonly tenant?: string;
  readonly delegation: readonly DelegationHop[];
  readonly scopes: readonly string[];
  /** Stable across token refresh: issuer, tenant, subject, clientId. Plans and plan budgets key on this. */
  readonly budgetKey: string;
  /** Issuer + subject. Per-principal rolling caps can key on this so a new clientId does not reset them. */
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
 * the agent-facing MCP endpoint or the approver API (ADR-004 decision 10); the token's audience must be that
 * endpoint's, so a caller's MCP token is refused at the approver API. The static resolver refuses HTTP unless
 * explicitly enabled, and refuses the approver API unless the developer approver is explicitly enabled.
 */
export type IdentityResolver = (input: {
  readonly transport: 'stdio' | 'http';
  readonly endpoint: 'mcp' | 'approver';
  readonly token?: VerifiedToken;
}) => Principal | null | Promise<Principal | null>;

/** Authorization contract: verified principal -> role. Configured, not coded, in the default implementation. */
export type RoleMapping = (principal: Principal) => string | undefined;

/**
 * Optional caller-status hook (ADR-003 §5.4 check 3). A held call runs on approval without a fresh caller token, so a
 * deployment can configure this to ask its identity system whether the caller is still active. The gate calls it before
 * running a held call, with the principal as verified when the hold was created (never the approver), outside the write
 * lock. `false` refuses the run for good ('caller_inactive'). A throw, or no answer before `signal` aborts at the configured
 * timeout (default 5 s), refuses that decision ('caller_check_unavailable') with no grant, and the hold stays pending for a
 * retry (fail closed). One answer is reused for up to 30 s across conflict retries of the same decision. Recorded as
 * evidence either way. Not called on the direct call path, where the token is verified.
 */
export type CallerStatusCheck = (principal: Principal, signal: AbortSignal) => Promise<boolean>;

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
 * Scoring adapter. Core runs hard rules and plan checks first, calls the
 * engine, then maps the result to an outcome. Core enforces the invariants:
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

/** Facts the gate computed, at most PERSISTED_LIMITS.factsBytes serialized. Values that would exceed it become TruncatedFact, longest first; a HoldStatement then binds the keyed hash. */
export type Facts = Readonly<Record<string, string | number | boolean | TruncatedFact>>;

/** Arguments of the `declare_intent` tool. Unknown keys are rejected. */
export interface PlanRequest {
  readonly goal: string;
  readonly tools: readonly string[];
  readonly max_calls?: number;
  readonly max_amount?: number;
  readonly expires_in_seconds?: number;
}

export type PlanStatus = 'pending' | 'approved' | 'closed';

export interface Plan {
  readonly id: string;
  readonly principalKey: string;
  readonly tools: readonly string[];
  readonly limits: Required<Limits>;
  readonly used: Required<Limits>;
  readonly status: PlanStatus;
  readonly policyHash: Digest;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Untrusted. Shown to approvers labelled as the agent's own words. Never used in a decision. */
  readonly goal: string;
  readonly holdId?: string;
}

/** What `declare_intent` returns on the wire. */
export type PlanResult =
  | { readonly status: 'approved'; readonly plan_handle: string; readonly tools: readonly string[]; readonly max_calls: number; readonly max_amount: number; readonly expires_at: string }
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

/** Why a run's outcome is unknown. Coarse on purpose, never upstream text: the handler timed out, the reply was lost, the executing copy died, or a hash-method switch found it running. */
export type ExecutionErrorClass = 'handler_timeout' | 'lost_reply' | 'copy_died' | 'switch';

/** One run of a call hold: the first run on approval (attempt 1) or an operator's re-dispatch (ADR-003 §5.4, §5.10). Each has its own budget reservation. */
export interface ExecutionRecord {
  readonly id: string;
  readonly attempt: number;
  readonly startedAt: number;
  /** Past this with no outcome recorded, the execution becomes 'uncertain'. */
  readonly deadline: number;
  readonly outcome: 'running' | 'completed' | 'failed' | 'uncertain' | 'settled_done' | 'settled_not_done';
  /** Present when the outcome is or was 'uncertain'. */
  readonly errorClass?: ExecutionErrorClass;
  readonly finishedAt?: number;
}

/** Why an approved call did not run (ADR-003 §5.4). */
export type HoldRefusal = 'request_unreadable' | 'caller_inactive' | 'plan_expired' | 'policy_changed' | 'tool_not_available' | 'over_limits';

export interface Hold {
  readonly id: string;
  readonly kind: 'call' | 'plan';
  readonly principalKey: string;
  readonly tool: string;
  /** Keyed hash, with the deployment key, of the canonical {tool, args} (reserved arguments stripped). Keyed, so low-entropy arguments can't be recovered from the journal (QA F-13). */
  readonly contentHash: KeyedDigest;
  /** The plan this hold belongs to. The run on approval re-checks this plan and charges it only; nothing the agent sends picks the plan (ADR-003 §5.4, QA F-5). */
  readonly planId: string;
  readonly status: HoldStatus;
  readonly policyHash: Digest;
  /** Role whose members may approve (ADR-003 §5.2): Decision.hold.approverRole, else the rulebook default. With neither, the call is denied instead of held. */
  readonly approverRole: string;
  /** The caller's tenant, as verified when the hold was created. An approver must be in the same tenant; v2.0 serves one company per deployment, and cross-tenant approver roles are out of scope (ADR-003 §5.2 rule 2). */
  readonly tenant?: string;
  readonly createdAt: number;
  /** Set by the server and never later than the plan's expiry. */
  readonly expiresAt: number;
  /** Facts the gate computed for the approver (amount, target, limits). Never the agent's description. */
  readonly facts: Facts;
  /** Every run of a call hold, oldest first; the hold's status follows the last one (ADR-003 §5.10). */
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
  /** Pseudonymous: keyed hash (principal key) of the approver's user key, never the raw subject. */
  readonly approverKey: KeyedDigest;
  readonly approverRole: string;
  /** 'static' only for the developer approver, where the deployment explicitly enabled it (ADR-004 decision 10). */
  readonly approverKind: 'verified' | 'static';
  /** True only when the rulebook allowed self-approval for this approver role and approver and caller overlapped. */
  readonly selfApproval: boolean;
  /** Digest of the HoldStatement the approver reviewed and may have signed. Safe to persist: its only argument-derived input is the salted requestDigest (QA F-13). */
  readonly statementDigest: Digest;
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

/**
 * What an approver reviews and may sign. `statementDigest` is the Digest, in the active method, of its RFC 8785
 * canonical JSON. It covers everything shown that can't change while the hold is pending. Only gate-computed values;
 * the agent's own words and the plan's changing usage are shown in HoldView but not covered.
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
  /** The caller's tenant; null when the caller has none. */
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
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** One hold as an approver sees it. Lists show only holds in the approver's tenant that the approver's roles may decide (ADR-003 §5.2 rules 2–3). */
export interface HoldView {
  readonly statement: HoldStatement;
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** Who asked, as verified when the hold was created. Present while the hold is pending. Raw identity; the raw-data retention setting applies. */
  readonly requester?: { readonly kind: 'verified' | 'static'; readonly issuer: string; readonly subject: string; readonly clientId?: string; readonly delegation: readonly DelegationHop[] };
  /** Exactly what will run: canonical arguments, reserved arguments removed. Present only while the hold is pending, and absent when the deployment shows facts only. For a dead letter, only DeadLetterView shows it, to the dead-letter role. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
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

/** Why a decision was not recorded. A hold outside the approver's tenant or roles reads as 'not_found'. 'request_key_unavailable': this copy lacks the key the request was sealed under. 'caller_check_unavailable': the caller-status hook failed or timed out (ADR-003 §5.4). In both, no grant is recorded and the hold stays pending. 'record_too_large': a record the decision would write exceeds recordBytes; the hold-time check makes this a defensive refusal only (ADR-004 decision 12). */
export type ApprovalRefusal = 'not_found' | 'self_approval' | 'already_decided' | 'stale_statement' | 'expired' | 'attestation_invalid' | 'attestation_too_large' | 'record_too_large' | 'request_key_unavailable' | 'caller_check_unavailable';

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
  readonly statement: HoldStatement;
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** The caller's principal and role as verified when the hold was created. Never a token. */
  readonly caller: Principal;
  readonly role: string | undefined;
  readonly plan: PlanView;
  /** The canonical request the hold runs and its digest salt. Absent once the dead-letter retention has ended. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
  readonly requestSalt?: string;
  readonly executions: readonly ExecutionRecord[];
  readonly deadLetterUntil: number;
  /** The same on every run of the hold (`mcpack-idk1-` + base64url SHA-256 of a fixed label and the hold ID); computed, never stored. Runs carry it in the handler context or the forwarded request's `_meta`, never in arguments (ADR-003 §5.4). */
  readonly idempotencyKey: string;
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
  /** As in ApprovalDecisionRequest. */
  readonly attestation?: string;
}

/** Why a dead-letter action was not recorded. 'stale_execution': it names an execution that is not the one it may act on. 'request_deleted': a re-dispatch after the dead-letter retention ended. */
export type DeadLetterRefusal = ApprovalRefusal | 'stale_execution' | 'request_deleted';

/** `ok: true` means the action was recorded. A re-dispatch reports the new execution, or `refusal` if a check failed; the hold then stays 'uncertain'. */
export type DeadLetterActionResponse =
  | { readonly ok: true; readonly status: HoldStatus; readonly newExecutionId?: string; readonly refusal?: HoldRefusal }
  | { readonly ok: false; readonly reason: DeadLetterRefusal };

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
  /** Earlier events dropped because the outbox overflowed; the subscriber should list holds to resynchronise. */
  readonly missed?: number;
}

/** Receives hold events from the deployment's single delivery duty. Must deduplicate by eventId. Core ships an in-process callback and a signed webhook. */
export interface HoldEventSubscriber {
  readonly name: string;
  deliver(events: readonly HoldEvent[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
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

/** Reserved names. `RESERVED_TOOLS` is the standard surface every caller sees in tools/list. A tool schema that declares a reserved argument name stops startup. */
export const RESERVED_TOOLS = ['search_tools', 'declare_intent', 'call_tool'] as const;
export const RESERVED_ARGS = ['plan_handle', 'hold_id'] as const;
/** Argument keys rejected outright, on top of the own-property schema check and null-prototype parsing (QA F-10). */
export const FORBIDDEN_ARG_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
/**
 * Caps on what the gate persists (ADR-001 §4.6, QA F-6). A held call's request and result are capped before sealing
 * (ADR-003 §5.3, §5.4): a larger request is denied, not held; a larger result is stored cut short and marked truncated.
 * Over-long fact values become TruncatedFact. Engine output over the rule or score caps is an engine error (fail closed);
 * a deeper delegation chain or a longer subject refuses the token; a longer role name is a configuration error.
 * A call whose worst-case 'authorized' record wouldn't fit recordBytes is denied at hold time (ADR-004 decision 12).
 */
export const PERSISTED_LIMITS = { toolNameBytes: 128, goalChars: 500, recordBytes: 16 * 1024, batchBytes: 4 * 1024 * 1024, heldRequestBytes: 8 * 1024, heldResultBytes: 8 * 1024, attestationBytes: 4 * 1024, resultRefBytes: 256, factsBytes: 1024, rulesFired: 16, ruleIdBytes: 64, scores: 16, delegationHops: 8, subjectBytes: 256, roleBytes: 64 } as const;

// ── Evidence (Phase 19) ──────────────────────────────────────────────────────

export type EvidencePhase = 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'expired' | 'plan' | 'approval' | 'dead_letter' | 'gap' | 'checkpoint';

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
  /** Raw arguments, only when the deployment opted in. */
  readonly args?: unknown;
  readonly outcome: Outcome;
  readonly rulesFired: readonly string[];
  readonly scores?: Readonly<Record<string, number>>;
  readonly planId: string | null;
  readonly holdId: string | null;
  readonly policyHash: Digest;
  readonly engine?: { readonly name: string; readonly version: string };
  /** Configured minimal facts (for example amount and the limit it was checked against). */
  readonly facts: Facts | null;
  /** For 'gap' records: a lower bound on unrecorded decisions (D9). */
  readonly gapCount?: number;
  /** On 'approval' and 'dead_letter' records, and on the 'authorized' record of a call run on approval or re-dispatched: who decided, and the opaque attestation unchanged (ADR-004 decisions 10 and 12). */
  readonly approval?: ApprovalEvidence;
  /** Only on a 'checkpoint' record: the deployment's first record (the starting setting), a switch announcement, or the first record of a compaction snapshot (a restatement of the active setting). All three are sent to the sink; at startup the latest local `nextHash` must equal the latest one the sink acknowledged, when the sink keeps checkpoints (ADR-004 decision 9). Switches happen only at startup: the gate serves no call until the sink acknowledges this checkpoint, or, if the sink has no `checkpoint`, logs that the switch isn't anchored outside. `alg` may only stay the same or get stronger. Each key ID must match [A-Za-z0-9_-]{1,32}, checked at runtime. Phase 19 turns this into a discriminated union. */
  readonly nextHash?: { readonly alg: HashAlg; readonly contentKeyId: string; readonly principalKeyId: string };
  /** The previous record's `hash`, method name included; after a switch it still carries the old tag. Only the deployment's very first record has an all-zero `prev`: the method name, a colon, then zeros as long as its hex output (96 for sha384). A snapshot's first record links to the head of the journal it replaces. */
  readonly prev: Digest;
  /** Covers every field above, method names included, so a method name can't be swapped without breaking the chain. */
  readonly hash: Digest;
}

/**
 * Where records end up. Core's durable local buffer writes and fsyncs each
 * record before its decision takes effect; sinks drain the buffer
 * asynchronously and acknowledge. A sink must tolerate replays of records it
 * already acknowledged (idempotent by seq).
 */
export interface EvidenceSink {
  readonly name: string;
  write(batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  /** Checkpoints are where tamper evidence comes from: the store must be one the operator can't rewrite. `nextHash` is as on `EvidenceRecord`; at startup the gate serves no call until this call resolves for a switch announcement. Each key ID must match [A-Za-z0-9_-]{1,32}, checked at runtime. */
  checkpoint?(cp: { readonly seq: number; readonly head: Digest; readonly policyHash: Digest; readonly ts: number; readonly nextHash?: { readonly alg: HashAlg; readonly contentKeyId: string; readonly principalKeyId: string } }, signal: AbortSignal): Promise<void>;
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
  /** If set, the store refuses the batch (conflict 'notAfter') when its clock is past this time as the batch is appended under the write lock. Same clock and units as the records' `expiresAt`. Re-checks expiry at commit time (ADR-003 §5.4). */
  readonly notAfter?: number;
}

export type CommitResult = { readonly ok: true } | { readonly ok: false; readonly conflict: string };

export interface RecoveryReport {
  readonly records: number;
  /** This copy's writer number, one more than the highest `writer` record in the journal, recorded when it opened (ADR-001 §4.3). Every batch it writes carries it. Diagnostic only: with several copies writer numbers interleave; sequence continuity and the chain detect an unserialised writer. */
  readonly epoch: number;
  /** Operator-set configuration generation, which only goes up, recorded in this copy's `writer` record. Lower than the journal's highest: `open` refuses. Higher: older copies drain their in-flight runs on approval and exit (ADR-001 §4.7 item 10). */
  readonly configGeneration: number;
  /** Fingerprint of this copy's configuration (generation, policy hash, hash method and key IDs, request-key IDs, requestState and webhook key IDs, approver rules), recorded in its `writer` record. The same generation with a different fingerprint: `open` refuses and evicts no one. */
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

- **Configuration shape** (rulebook format, caps, trusted targets, sealing). This belongs to Phase 19's sealed-rulebook work.
- **Rolling-cap counter layout.** It is internal to core and lives behind `StateStore` keys.
- **Proxy-mode upstream configuration** (`upstreams: [...]`). It is config, not an adapter interface (Phase 18).
- **Response detector interfaces** beyond the `evaluateResponse` placeholder (Phase 21).
- **The approval screen.** Built outside MCPack; it calls the approver API (decision 10).
- **The build-mode handler context** (`MCPackHandlerContext` in v1.1), including what a run on approval passes and withholds, and the `idempotencyKey`, `executionId` and `attempt` it carries on every run of a hold (ADR-003 §5.4). Phase 18 fixes the shape; the `_meta` key names for wrap and proxy mode are fixed with it.
- **Webhook wire details** (header names, signature encoding, retry schedule). Phase 18 fixes them.
- **Where stored requests, results and the event outbox live** in the `StateStore`. Internal to core, like the rolling-cap counters.

## Consequences

- Phase 17 implements `Principal`, `IdentityResolver` and `RoleMapping`, and the OIDC adapter targets `VerifiedToken`.
- Phase 18 implements the decision pipeline against `RiskEngine` and the plan and hold types, run on approval and the check-back (ADR-003 §5), the approver API with the approver rule, hold events, the attestation field and the developer command-line approver (decisions 10–12).
- Phase 19 implements `EvidenceRecord`, the buffer and `EvidenceSink`, and changes the file store's handling of mid-file corruption to match `StateStore.open`. It builds the file store for several copies (ADR-001 §4.7).
- Phase 19 turns `toolBytes` (present only with a hashed `tool`) and `nextHash` (only on `checkpoint` records) into discriminated unions.
- Phase 20 revises this ADR once (to v1). Phase 21 freezes it.

## Decisions (board, 2026-12-05)

The board went through every open decision of this ADR on 2026-12-05. "Board" means the board decided; "CTO default accepted" means the board accepted the CTO's default. **No decision in this ADR is still open.** D6's explicit sign-off on `Principal` and `VerifiedToken` is decision 1 below; accepting the ADR as a whole is a separate step (A4).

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
