# Phase 18: carry-forward items

Items for later plans and phases, collected from reviews and engineer reports. An item is removed when it lands.

## Open
- Phase 19: `denied` evidence record for raw-scan-refused tools/call messages (deferred by CTO in 18-07; needs transport callback + placeholder principal).
- Phase 20 ADR revision: move HashAlg/Digest/KeyedDigest/SealedBlob (src/crypto) and the store types (src/state/store.ts) into contracts.ts; see the 18-02, 18-03 and 18-05 SUMMARY change logs.
- D-18-37 (CTO): full strict arg parsing for rulebook tools; no-rulebook tools follow their own schema for unknown keys (additionalProperties:false only); proto keys always refused. Mention in 2.0 upgrade notes.
- 18-11 (CTO review of 18-10): 18-11 checks statementDigest under rule AR, but HoldStatement was deferred "to 18-12/18-13", and 18-13 runs after 18-11. So 18-11 must OWN the HoldStatement type and the statementDigest computation (a pure function of the hold record plus the displayed request), and 18-13's approver view must render from that same statement. Tell the 18-11 engineer.
- 18-11: D-18-42, a plan hold covering tools with different approver roles needs an approval from every distinct role (AND).
- 18-11: a pending hold stays counted in the user's pendingHolds until its expiry, even when it's approved or denied early (admitCallHold filters by time). Decide whether 18-11 trims the entry on decision; over-counting is safe but may lock out heavy users.
- 18-21 upgrade notes: CHANGELOG handler context gains optional idempotencyKey (wrap: _meta 'mcpack/idempotency-key'); onVariant default refuse; D-18-37; MAX_TARGET_ELEMENTS 130 and at most 8 rolling caps per tool; role cap tables inherit aboveCapPerDay from '*'.
- Known limit: a tool name over 128 bytes with a max-size each call fails closed at stage 9 (quota.store_refused); MCP recommends names of 1-128 chars. Consider a startup warning in 18-21.
- Gate with neither rulebook nor risk engine has no sweep; nothing sets the internal operation ID there today. Revisit when something does.
- Reconcile (operation-ID retry) stays outside the per-person queue; under heavy concurrency it can lose its 16 attempts. Revisit when something sets MCPack's operation ID (18-11+).
- dispatchReserved: a dispatch that throws synchronously leaves the abort listener on the caller's signal (once-listener, GC'd with the signal). Nit.
- Memory store sweep scans and sorts every key each 60 s; long-lived processes on the memory store stall. Phase 19 file store / compaction.
- Upgrade note: tools without a rule get arguments in the order sent (P1-5).
- 18-17: `requestState` callers pass the gate clock (R1-B-7).
- 18-21: tighten 18-19's verify grep (18-19 deviation 5); the 2.0 upgrade notes list every item above marked "upgrade note".
