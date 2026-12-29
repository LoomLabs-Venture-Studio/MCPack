# Phase 21C: rulings on the draft's first review round (2026-12-27)

Three independent reviews of `21C-CONTRACTS-DRAFT.md` at `f198878`: Opus ("sign after fixes", 23 findings, with probes on today's store and gate), Codex ("rework", 42, reading only) and Gemini ("rework", 23, reading only). None saw another's findings, or the lead's. Letters: O (S, M and minor numbers), C, G, L (the lead). "Checked" means the lead confirmed it in the code; "probed" means O ran it. The rest rests on the reviewers' evidence, which the reviser re-checks before relying on it.

**Overall.** The approach stands: an answer's effect on the session is on disk before the answer is returned, so no markers for answers under way are needed. All three say so. As written it has holes, each found by at least two reviewers. The draft isn't ready to sign.

**About half of the findings belong to one part, the fingerprints of copied values** (§4). They are in Part B.

## Part A. The hook, sessions, guarantees and freeze: change the draft

**The order (§2.4)**

1. **Every checked answer waits for its own durable batch, whether or not it changes the session** (O-S1 probed, C1, C2, L1 checked: `readState` shows queued writes before durable ones). Drop the question "did it change?". The batch expects the version of each session record it relied on. With no session in use, nothing changes from today.
2. **A dispatch that relies on a queued session change expects its version** (O-S2, probed: a call ran and its class never joined). Versions already on disk needn't be expected. Say why reading before the engine runs is safe for a direct call: its arguments were fixed before any later answer was returned.
3. **A run on approval always expects the session version that its check 7 read** (C7; the board's answer to Q9 says "the current session version"). On a conflict the check runs again.
4. **A stored answer is handed out only after a durable batch that expects the hold's version** (O-S3 probed with EIO and with a stall, C3, G2). If that batch fails, the caller gets today's "approved and running" text and can ask again. This changes `commitDenied`'s best effort on this one path: list it in §0.2.
5. **One result type for settlements: landed, lost, failed, not known yet.** Only "landed" releases an answer (C8, C9, G3). Name every place that answers earlier today: `reserve.ts:925`, `:928`, `:1138`, and `run.ts`, which ignores its settlement's result.
6. **Slow isn't failed** (O-M2 probed, C8, G5). On `durable_timeout`, keep waiting for the same batch up to a stated bound (propose 10 s), and return the answer if it lands. After that, or on failure, withhold it, with a text that doesn't claim the record is lost, and that differs for tools with `sideEffects: 'none'` (O-m13). A stored answer whose batch lands later can be collected. The metric tells the two apart. A dispatch batch that times out and lands later only adds reach: state it.
7. **Session writes take turns within a copy, by person** (O-m10 probed: 203 tries against 32; C19, G4), with the turns that settlements already use and a fixed order of keys. Give the bound and the outcome for calls outside a reservation and for watch.

**The life of a session (§2.1, §2.3, §7)**

8. **A settlement and a hand-out are activity, and both join the tool and its classes to the session as it is then,** creating one if the old one ended (O-M1, C4, C5, G1). State the invariant and test it: a session outlives every stored answer it covers, including one stored again after a contradicted settlement.
9. **Only an answer that somebody can receive is checked:** returned to the caller, or stored for collection. A direct call's late answer goes to nobody, so it changes nothing (C21, G3). This narrows the board's answer to Q8 ("each real result … on every path"): list it in §0.2 with the reason.
10. **An operation-ID replay and a reconcile can't be reached from outside in 2.0** (O-m4, C31, G12). Take them out of the tables, say so, and add a test that no public path reaches them. If one becomes reachable, it goes through check 7 and the same order.
11. **A lookup that finds neither the new nor the old name looks at the new one again** (C6), or an equivalent that the reviser proves. At most **one** older principal key (O): startup refuses a second rotation while sessions still need the first. Names are tagged digests with their key ID (O-m3, C12), and startup checks the key's bytes as well as its ID, as holds do. The time an old key must stay follows from the sessions that still use it, not from a fixed 60 hours.
12. **Clock reset:** first end what had ended at the old high-water mark, then lower every stored time, `startedAt` included, in the way plans and holds already do it (C14, G10).
13. **Compaction, the sweep and the pipeline use one definition of "ended"** (G13). Say plainly that a session ends 24 hours, and up to one more minute, after its last activity (C20). The sweep deletes in batches (G19).
14. **Shutdown:** the wait is step 2 and has half of `timeoutMs` (checked). A call counts as in flight until its settlement has landed; today it stops counting when the tool answers (G14, checked: `serve.ts:894`). A detector that never yields can hold the process: say so wherever the second is promised (C22).

**Scores, view and hook (§1, §2.2)**

15. **Raise the names already kept before admitting new ones; don't store zeros; any valid score that isn't kept sets `scoresFull`** (C16, G13). Say what each `full` flag means for a reader.
16. **Limits on names:** tools, classes and scores each get their own share of the record, so that long tool names can't crowd out classes or scores; say in which order names join at a limit (G23). `SessionCondition` keeps a form that 2.x can extend (G22), and `unscreened` speaks of earlier answers only (O-m5).
17. **Marks:** drop the data classes from `UnscreenedMark`; without fingerprints nothing reads them. Reason and end time stay. A separate end per reason. Optional members can come in 2.x (C23, C25).
18. **One plain copy of the answer** is taken when a check is on, and is what is checked, stored and returned (C11). Say what happens to a value that can't be copied.
19. **Define the projection exactly:** what the 64 KiB counts, base64 sizes, omitted keys, bounded visiting before anything is enumerated (C17, C26, G16). A cut projection isn't a mark; the engine sees `truncated`.
20. **Watch mode:** keep 21A's signed rule: the hook runs for a call that reached stage 7. Every earlier exit is `response_skipped` (C26, C27). It joins reach all the same.
21. **The start-up copy of the engine must carry `evaluateResponse`** (C26; checked: `readRiskEngine`, `src/serve.ts`, drops it today).
22. **Withheld answers are recognised by a mark made in the transport and passed out of band** (C41, G16): `onWithheld` has no request ID today. Say how it survives the SDK's client.
23. **Core's rule IDs go before the engine's,** so the 16-ID limit can't cut them (O-m2, C29, G15).
24. **Metrics:** define each counter once per answer or decision, never per attempt; drop `p99Ms` (C35, G16).

**Guarantees and tests (§5, §9)**

25. **Guarantee 2** gets its exception (the hold a person approved doesn't hold its own run). **Guarantee 4** gets its missing half: every tool that was dispatched is in the reach before it runs (O-M5, C31). Guarantee 1 says that a higher score of a kept name is kept.
26. **The generator overlaps calls** and has approvals and check-backs among its steps. **SS-4 stops the store** before the queue, before the append, between append and `fsync`, and after it, for two equal answers, a dispatch relying on a batch that loses, and a check-back; with EIO and with a stall (O-M5, C32, G23). The oracle reads the file, not the store.

**The freeze (§8)**

27. **Unknown phases:** readers check the base fields and the chains only, not the tags of other fields (C33, G9; checked: `chain.ts`, `evidenceTagMismatch` runs on every evidence record). Say what `verifyEvidenceChain` can't see. `isKnownEvidenceRecord` expects a record that was verified; `sampleEvidenceRecords` gets an overload (C34, O-m9).
28. **Identity (§8.4):** plans are shared only when the whole quota key matches; what `userKey` holds for each kind of caller; what happens when a resolver starts to answer differently (C36). Decision 1 states two costs: an auditor can't link agent A's read to agent B's hold from the evidence alone, and one agent's bad answer counts for the whole group (G17).
29. **§0.2 lists every signed passage that changes** (C37, G20 name them). The previous fingerprint and policy hash stay the same for a deployment that uses none of this.

**Plan, limits and text**

30. **Build plan:** sessions are switched on only when direct calls, runs on approval and check-backs are all in (O-m12, C39). PR 5 needs the open snapshot repair. "21B's PR 5c" exists only in `PLAYBOOK.md`: say what it is. The files each PR touches, completed (G18). A PR over 1,000 lines is split.
31. **Latency:** correct what one flush costs and when, with the figures under load that 21A recorded; bound the memory over all persons (C38, O-m11, G22). Measuring before the signature isn't required: the new cell is judged at the close.
32. **Privacy:** a detector's score and rule names are fixed words, never taken from the answer (C30).
33. **Examples run as tests** (C28, G6; checked: a hold needs an `effect`, and `approvalThreshold` or `when`). References corrected (C41, G21).
34. **The board's decisions rewritten** (C42), Decision 4 after rulings 4 to 6: what the agent sees, what an operator sees, and that a payment's confirmation can be withheld.

**After the first round (the lead, on the revised draft `e0e979c`)**

35. **An answer waits for the disk only when there is something about it to record.** Without fingerprints, a deployment that has labels and session conditions but no hook learns nothing from an answer: the tool and its classes joined before it ran, and that batch is on disk. Waiting again would double the disk time of an agent that works in sequence, for nothing.
    - **Engine without the hook:** a direct call's settlement stays today's code: no session part, no wait, nothing withheld. This isn't the "did it change?" question of ruling 1: it depends on the configuration only.
    - **One exception, by elapsed time alone:** an answer that comes more than one hour after its dispatch joins again and waits. Otherwise a very long call could hand over data shortly before its session ends. The draft says which clock measures the hour.
    - **Engine with the hook:** as before, for every answer that is checked, and for `response_skipped`.
    - **Runs on approval** join in the settlement's batch, which is durable already. **Hand-outs** stay as they are.
    - Decision 3 then concerns only deployments with a detector, and says so first.

## Part B. Fingerprints of copied values: the board decides whether they are in 2.0

**What the reviews showed.** MCPack's own detector, built as written and run on synthetic customer records (O-S4, probed): it holds harmless calls (a database query naming the column `customer_id`, today's date, a status word), and misses a phone or card number written with spaces, postal addresses and names. Three reviewers found this independently (C24, C25, G7). An ordinary list of 113 customers reaches the limit per answer; with a `deny` rule, that refuses the person's calls for 48 hours with no way to lift it, and an outsider's support ticket can cause it (O-M3, C25, G8). An email to the very customer who was looked up is held, and the approver isn't told why (O-M4). The storage has faults of its own: C10, C12 to C15, C17, C18, O-M6, O-m6 to O-m8, G4, G10, G11, G15, G19.

**The lead's recommendation: move them to 2.1.** What 2.0 keeps: labels, `reached` and `unscreened`, per person, across agents and copies. Agent A reads `pii`; agent B's email waits for a person. That is coarser: it also holds B's harmless emails. But it can't be got round by rewording, and it claims nothing it can't do. Everything about fingerprints is an addition, so 2.1 can bring them without a break, with a detector tuned on measured data. Frozen now, a weak detector contract stays until 3.0.

**It changes the scope:** the board's answer to Q10 and REQ-v2-cross-tool-rules move to 2.1 (C40, G18). ROADMAP's second criterion is then met by `reached`: grouped agents are caught, the ungrouped gap is shown. The draft must say so in these words, and not claim that copied data is detected.

**If the board keeps them in 2.0,** all of the findings above are accepted, and the draft needs: values read from JSON text, never its keys; numbers compared by their digits; a tighter rule for what counts; measured counts of needless holds and misses shown to the board before merge; provenance kept per class; pages that never change once written, named by session; a mark alone never denies; an exception list for fields; the reason shown to the approver; a detector that stays internal in 2.0 (G); and PRs 9 and 10 split.

**In the draft now:** write it without fingerprints. The question goes first in the board's list, with (b) "keep them in 2.0", what it adds, and its cost.

## Not taken

- **Measure everything before signing** (C38): the order is a rule about correctness, and its cost is judged at the close.
- **G11's "24 hours"** and **G16's fifth point:** the draft says 60 hours, and does add the detector to the fingerprint.
- **G9's claim that existing sinks stop compiling:** O compiled object, class and arrow forms against the wider type. Keep the claim, with a type test.
- **A new state for conservative protection across every change of labels** (C15): a label counts from the generation that has it. A stated limit.
- **A pool for hook calls that never end** (C17): as for `evaluateCall`, a stated limit.

## The re-check (2026-12-27)

An independent Opus reviewer read the draft at `65cf92b` and ran probes on the baseline code. **Verdict: "sign after these edits".** No serious finding, and no hole in ruling 35. Its 13 text edits are all accepted and applied:

1. **Clock reset:** the stamp is the old high-water mark, on sessions and on holds; the hold sweep at that mark leaves a stamped hold alone; times move to the request's time.
2. **Numbers nobody measured** are [DOCUMENTED]: 2.x may raise them, never lower them. The hook's one second and the session's 24 hours stay [PUBLIC, STABLE].
3. **Decision 3** names the everyday cost of (a), and describes (b) as it is.
4. **Decision 1** says that a tool without a label or a rule is a way round.
5. **Two records of one person** can't exist. A read that finds two refuses the call: the journal is damaged.
6. **"Failed" isn't "never written":** after a failed flush, a restart may still find the batch, whole.
7. **"Lost"** covers state keys only. A conflict on an evidence or outbox key has failed, as today.
8. **A direct call whose operation record is gone** still settles, and gets its answer.
9. **An earlier run's answer,** once the call was run again, isn't checked.
10. **A hit's severity** has no effect in the response hook.
11. **A watch call** can be refused `quota.contention`: listed in §0.2.
12. **Two types:** what `session` holds in `ResponseContext`; a third overload of `sampleEvidenceRecords`.
13. **Tests, plan and wording:** a tool's start is judged too (§4.2); the store wrappers in PR 3; Decision 2 names the two fields' meanings.

**Added while applying 1:** the reset lowers every stored answer before any session. In a small model the other order let an answer outlive its session, when a start stopped in between and `clock-reset` was run again hours later.
