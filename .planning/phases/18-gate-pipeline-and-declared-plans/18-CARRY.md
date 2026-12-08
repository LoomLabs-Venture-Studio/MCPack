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
- 18-21: tighten 18-19's verify grep (18-19 deviation 5); the 2.0 upgrade notes list every item above marked "upgrade note".
- Board, later (from 18-11): ADR-003 §5.2 rule 4 lets the rulebook allow self-approval for a role. 18-11 implements it only as an internal, default-off gate option (`selfApprovalRoles`); the signed-off rulebook has no field. Exposing it loosens security: board decision first.
- Phase 19: plan records (`plan/`) are never deleted (since 18-08); compaction must cover them. Plan holds are swept since 18-11 review round 1.
- Nits (18-11): front-of-line runs (`enter(person, { front: true })`) are LIFO among themselves; the sweep's `copy_died` and a live copy's timeout write can both settle one execution as uncertain (two `hold.uncertain` events).
- Phase 19 (from 18-14): the delivery duty scans the whole outbox every poll (no read-after-version in `StateStore`) and the outbox is never pruned, so cost grows with history; also duty locks across copies, the journal assigning `seq`, and webhook key IDs in the configuration fingerprint. Events read after their hold's tombstone reach no one (counted `unscoped`).
- Board, later (from 18-12): 18-12 enforces the narrow form of "a dedicated override role" (decision 15): a tool's `deadLetter.overrideRole` may not equal its own `deadLetter.role`. Ask the board whether it must also differ from every approver role and every other tool's dead-letter role.
- 18-21 upgrade notes (from 18-12): handler context and wrap `_meta` unchanged by dead letters; new public types `DeadLetterView`, `DeadLetterAction`, `DeadLetterActionResponse`, `DeadLetterRefusal`, `ExecutionRecord`, `ExecutionErrorClass`, `ProofVerifier`, `Requester`; startup refuses `deadLetter.overrideRole` equal to `deadLetter.role`.
- Phase 19 (from 18-12): RD-10's restart, `kill -9`, compaction and key-switch forms and the two-copy forms of RD-*; `deadLetters()` scans every `hold/` key per page.
- 18-21 docs (from 18-13, 18-15): `docs/approvals.md` (18-15) covers the approver API, config, HoldView, dead letters, hold events and connectors; 18-21 adds the README/`docs/docs.md` summary and links, and the 2.0 upgrade notes.
- Later option (from 18-13): direct TLS on the approver listener (ADR-004 allows "directly or through a proxy"; Phase 18 ships proxy-only).
- Board, later (from 18-15): operator metrics are internal (`gate.holdMetrics()`, `planMetrics()`, `holdEventMetrics()`); a public `handle.metrics()` is an API decision for the board.
- 18-21 (from 18-15): the board-visible list's item 4 (new public exports) must list every addition from 18-11 to 18-18 summaries (e.g. `ApprovalQueue`, `HoldView`, dead-letter types, `verifyHoldWebhook`, `createApproverClient`, `runApprovalConnector`, `ApprovalConnector`, `ApproverClientError`), and item 6 (outbound webhooks) is switched on by `config.holdEvents.webhooks`.
- Nit (from 18-15): 18-14's internal `webhookSubscriber` default name still includes the URL path; serve passes an origin-only default. Align when next touched.
- Phase 20 (from 18-17): MRTR's 2025-stdio guard reads the SDK's deprecated `Server.getNegotiatedProtocolVersion()` (public in 2.4; MR-4 fails if it goes). Record the negotiated version in MCPack's own transports instead.
- 18-21 upgrade notes / docs (from 18-17): `config.holdPrompt: 'none' | 'mrtr'` (default `'none'`); the MRTR form (one optional `continue` boolean, default true); a retry is a check-back and never approves; its state lasts as long as the hold (≤ 24 h); after the hold expires, the retry answers unknown hold while an explicit `hold_id` check-back says `expired` until cleanup. CI now runs `npm run check:invisible`.
- 18-21 (from 18-16): README and `docs/docs.md` mention `mcpack-approve` and link to `docs/approvals.md#the-developer-cli-mcpack-approve`; the 2.0 upgrade notes list the new `bin`; board-visible item 3 (the bin) is presented with T-18-16-01 / TM-64. `runApproveCli` stays internal (CTO, 18-16 review).
- Nit (from 18-16): `readPrivateTokenFile`'s error texts still say "the developer approver's token file" when the CLI reads a verified approver token; add a label argument when next touched.
- Later option (from 18-16): `--attestation` on `mcpack-approve approve`/`deny` (the decision route accepts one).
