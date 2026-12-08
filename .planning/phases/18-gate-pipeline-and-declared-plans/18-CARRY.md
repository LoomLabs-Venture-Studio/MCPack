# Phase 18: carry-forward items

Items for later plans and phases, collected from reviews and engineer reports. An item is removed when it lands.

## Open
- Phase 19: `denied` evidence record for raw-scan-refused tools/call messages (deferred by CTO in 18-07; needs transport callback + placeholder principal).
- Phase 20 ADR revision: move HashAlg/Digest/KeyedDigest/SealedBlob (src/crypto) and the store types (src/state/store.ts) into contracts.ts; see the 18-02, 18-03 and 18-05 SUMMARY change logs.
- D-18-37 (CTO): full strict arg parsing for rulebook tools; no-rulebook tools follow their own schema for unknown keys (additionalProperties:false only); proto keys always refused. Mention in 2.0 upgrade notes.
- 18-21 upgrade notes: CHANGELOG handler context gains optional idempotencyKey (wrap: _meta 'mcpack/idempotency-key'), and on a run on approval `trigger: 'approval'`, `holdId`, `executionId`, `attempt`, `decisionId` (wrap: _meta 'mcpack/execution-id'; 18-11); FU-13: an approved hold whose re-check gives any other hold (other rules or role) is refused as rules_changed; onVariant default refuse; D-18-37; MAX_TARGET_ELEMENTS 130 and at most 8 rolling caps per tool; role cap tables inherit aboveCapPerDay from '*'.
- Known limit: a tool name over 128 bytes with a max-size each call fails closed at stage 9 (quota.store_refused); MCP recommends names of 1-128 chars. Consider a startup warning in 18-21.
- Gate with neither rulebook nor risk engine has no sweep; nothing sets the internal operation ID there today. Revisit when something does.
- Reconcile (operation-ID retry) stays outside the per-person queue; under heavy concurrency it can lose its 16 attempts. Revisit when something sets MCPack's operation ID (18-11+).
- dispatchReserved: a dispatch that throws synchronously leaves the abort listener on the caller's signal (once-listener, GC'd with the signal). Nit.
- Memory store sweep scans and sorts every key each 60 s; long-lived processes on the memory store stall. Phase 19 file store / compaction.
- Upgrade note: tools without a rule get arguments in the order sent (P1-5).
- 18-17: `requestState` callers pass the gate clock (R1-B-7).
- 18-21: tighten 18-19's verify grep (18-19 deviation 5); the 2.0 upgrade notes list every item above marked "upgrade note".
- 18-13 (from 18-11): the approver view renders from `holdStatement()` in `src/approvals/statement.ts` (the single source; the persisted `statementDigest` must match). Wire in `src/serve.ts`: `ApprovalQueue` on the MCPack handle (ADR-004 decision 6; today only `gate.approvals`), `config.callerStatus`, and `identity.resources.approver` (statements name `urn:mcpack:approver` until then). `decide()` throws on a store refusal or after 128 conflicts: the approver API maps that to 503.
- 18-12 (from 18-11): a late result after an operator settles an execution is ignored for now; a run's operation record is kept 7 days, the same as dead-letter retention, so settling a tombstone after that (RD-9) finds nothing to release. Nothing yet deletes a dead letter's sealed request at `deadLetterUntil`.
- Board, later (from 18-11): ADR-003 §5.2 rule 4 lets the rulebook allow self-approval for a role. 18-11 implements it only as an internal, default-off gate option (`selfApprovalRoles`); the signed-off rulebook has no field. Exposing it loosens security: board decision first.
- Phase 19: plan records (`plan/`) are never deleted (since 18-08); compaction must cover them. Plan holds are swept since 18-11 review round 1.
- Nits (18-11): front-of-line runs (`enter(person, { front: true })`) are LIFO among themselves; the sweep's `copy_died` and a live copy's timeout write can both settle one execution as uncertain (two `hold.uncertain` events).
