# Phase 21C: Contracts draft: response hook, sessions, guarantees and the freeze

**Status:** SIGNED by the board on 2026-12-28 ("sign 21C"), with option (a) in all three decisions. Three independent reviews, a revision, and one independent re-check came first, all by AI models (`21C-REVIEW-RULINGS.md`). A change to this text goes back to the board.
**Amended** 2026-12-28 and 2026-12-29, each approved by the user: corrections in §1.2, §2.2, §2.3, §2.4 and §7.2 where the text said more than is true or contradicted itself; two new rules in §6.3 and §6.4 (a second, earlier clock reset; a session record nobody can read). Each is marked with its date.
**What this is:** every contract 21C adds before its code. Where code and signed text disagree later, the code changes, or the question goes back to the board.
**Code baseline:** `fa84bc4` on `main` (21A, and 21B's PRs 1 to 5b). File and line references are to that commit.
**Reads with:** `ROADMAP.md` (Phase 21C), `21-CONTEXT.md` (answers Q8 to Q11 and Q13), `21A-CONTRACTS-DRAFT.md`, `21B-CONTRACTS-DRAFT.md`, `AGENT-IDENTITY-SPIKE.md`, `docs/contracts.md` (ADR-004 v1, "v1" below).
**Written for Decision 1 (a):** recognising copied values comes in 2.1.

## Summary

**What the operator gets.** A rulebook can say what a tool's answers carry, and act on what a person's agents have already seen:

```js
tools: {
  read_customer: { needsPlan: false, sideEffects: 'none', dataClasses: ['pii'] },
  send_email: {
    needsPlan: false,
    effect: 'sends an email',
    hold: { approverRole: 'privacy', when: [{ id: 'after_pii', session: 'reached', dataClass: 'pii' }] },
  },
  delete_account: { needsPlan: true, denyIf: [{ id: 'after_bad_answer', session: 'unscreened' }] },
}
```

Once any agent of a person has read a customer, that person's emails wait for approval, whichever of their agents sends them. A risk engine with a **detector** can also look at each answer and raise the person's risk score. `unscreened` is about answers the detector couldn't check.

**How it works, in four points.**

1. **MCPack keeps one small record per person,** the session: the tools and data classes they have reached, the highest risk scores seen, and which answers couldn't be checked. It ends after 24 hours without activity.
2. **A tool joins the session before it runs,** and what a check found in its answer is on disk **before anybody gets the answer.** So the next decision knows what an agent has seen, on any copy and after a crash.
3. **A detector can only raise a score.** It gets a shortened copy of the answer and one second. If it is slow or fails, the answer is returned and the session is marked.
4. **Then ADR-004 is frozen:** nothing provisional is left, and a test keeps it so.

**What it costs.** Nothing for a deployment that uses none of it. **Labels and conditions alone add no wait to an answer.** With a detector, each answer waits for one more disk flush and for the detector (§10). Thirteen PRs (§11), no new dependency.

**The biggest risks.**

- **A label is coarse.** After a person's agent has read customer data, every email of that person waits, with or without customer data in it. 2.0 doesn't recognise copied data (Decision 1).
- **Agents that aren't grouped under one person aren't connected.**
- **An agent that never rests for 24 hours keeps one session for good,** as the board's answer to Q9 says. A rule on it ends up firing on every call.
- **With a detector, on a slow or broken disk, an agent may not see an answer,** although the tool ran (Decision 3).

## Decisions for the board

**Answered on 2026-12-28: (a) in all three.** The questions stay here as they were put.

### Decision 1. Recognising copied values ("fingerprints"): in 2.0, or in 2.1?

Today's plan (your answer to Q10) has MCPack remember a scrambled form of each value a tool returned, and look for the same values in later calls. The reviews built that detector as written and ran it on made-up customer records. It stopped harmless calls (today's date, a status word, a query naming the column `customer_id`), and let through phone and card numbers written with spaces, postal addresses and names.

| | (a) In 2.1 (recommended) | (b) In 2.0 |
|---|---|---|
| **What an operator can say** | "After customer data was read, hold this person's emails" | The same, and "hold an email that contains a value from the customer data" |
| **An email that is held** | "Lunch at 12?", sent by any agent of a person whose agent has read a customer | "Write to alice@example.com", after Alice was looked up. Also when it goes to Alice herself, unless the operator makes an exception |
| **An email that isn't held** | The same email from a person whose agents haven't read a customer | "Lunch at 12?". Also "Alice's number is 555 10 01, extension two": reworded data passes |
| **Can an agent get round it?** | Not by rewording. But by acting for another person, after 24 quiet hours, or through a tool the operator didn't label (to read) or gave no rule (to send) | Yes, by rewording, summarising or translating |
| **More money for 2.0** | None | About $80 to $150: a second contract round, then about six PRs |
| **More time for 2.0** | None | About 6 to 18 running hours in three or four more rounds, and one more signature |
| **What is fixed until 3.0** | Labels and conditions | Also how a detector plugs in, before anyone measured it on real answers |

**What (a) gives up:** 2.0 won't detect copied data. Your answer to Q10 and its requirement (`REQ-v2-cross-tool-rules`) move to 2.1. The roadmap asks that agents of one person are caught and that the gap between persons is shown: the label does that.

**Adding fingerprints in 2.1 breaks nothing.** Everything about them is an addition, and a 2.0 rulebook keeps working unchanged. The work costs about the same then, and can be tuned on measured data.

**Recommendation: (a).**

### Decision 2. Does an agent's own identity need its own field before the freeze?

Some agents now sign in as themselves, not as a person. MCPack accepts them today: the operator either treats the agent as its own person, or names the person or team it works for.

| Option | What it costs |
|---|---|
| **(a) No new field. Write down now what the two identity fields we have mean: who is accountable, and which exact caller it was (recommended)** | No code. Two costs. **An auditor can't connect the agents of a group from the evidence alone:** if agent A reads customer data and agent B's email is then held, the two records carry different names. **A group shares its bad luck:** one agent's unchecked answer or high score counts for every agent of that person or team |
| (b) Add an optional agent field, and an owner's pseudonym in the evidence, now | One more PR, about $8 to $20. The auditor's gap closes; the shared bad luck stays. A public field that we can't test with real agent tokens yet |
| (c) Count each agent of a person separately for limits and plans | Changes stored values for good. Risky without real tokens to look at |

**Recommendation: (a).** What can't change later is meaning, so §7.4 fixes it. The new fields of (b) can come in 2.x without a break.

### Decision 3. If the disk can't confirm the record of an answer, does the agent still get the answer?

**This concerns only deployments with a detector,** a risk engine that checks answers. With labels alone, answers are returned as today: that the tool was used is on disk before it runs. (One rare exception: a call that took more than an hour.)

Today the agent gets the answer. With a detector, what it found, a high risk score for example, could then be missing from MCPack's memory.

| | (a) Wait up to 10 seconds, then withhold it (recommended) | (b) Return it anyway, as today |
|---|---|---|
| **The disk is healthy** | Every answer waits for one more disk write: about 4 ms on this project's Mac, up to 210 ms on a busy test machine (§10) | No extra wait |
| **The disk is slow** | The answer arrives late. After 10 seconds the agent is told that the tool ran and that the answer isn't shown | The answer arrives |
| **The disk has failed** | The agent is told the same at once | The answer arrives |
| **A payment went through** | **Its confirmation can be withheld.** The agent is told not to pay again and to ask the operator, who finds the payment in the payment system | The agent sees the confirmation |
| **What the operator sees** | A log line, and two counters: the disk was slow, or it failed | Nothing today; a log line could be added |
| **The risk** | An answer an agent needed is missing | After a crash, or on another copy, a rule on unchecked answers doesn't fire, and the risk engine doesn't see the score it gave. Rules on labels still work |

An approved call's answer is collected later, in both options only once it is on disk.

**Recommendation: (a).** An operator who adds a detector wants its findings to count.

## 0. Marks, amendments and scope

### 0.1 Marks and words

Marks as v1 §0.1: **[PUBLIC, STABLE]**, **[DOCUMENTED]** (may change with a CHANGELOG line), **[INTERNAL]**. "Gate time" is the journal's clock (D-18-51), never `Date.now()`. "The hook" is `evaluateResponse`. "The person" is the principal's `userKey`. "Landed" means on disk (§2.4).

### 0.2 Signed text that changes

| ID | Signed text | Becomes | Section |
|---|---|---|---|
| A-21C-1 | v1 §3.1 and §0.4 item 1: `evaluateResponse` with the raw `result`, provisional | A bounded copy, a named output, stable | §1 |
| A-21C-2 | v1 §3.1 `CallContext`; v1 §3.4's reserved prefixes | Gain the optional `session`, and the prefix `session` | §2.2, §5.2 |
| A-21C-3 | v1 §3.3 rule 11: the engine runs only for a call that passed the plan checks | True of `evaluateCall`. The hook runs on every answer that §1.4 names | §1.4 |
| A-21C-4 | The board's answer to Q8: "each real result screened exactly once on every path" | Each real answer **that somebody can receive.** Checking one that goes to nobody could only mark a session for data no agent has | §1.4 |
| A-21C-5 | The rulebook types `ToolRule` and `HoldRule` | Labels and session conditions | §3 |
| A-21C-6 | v1 §15.1 step 3 and the code: a direct call's `completed` record rides the next flush, and its answer doesn't wait for it | It waits when the engine has the hook, and when it came more than an hour after its dispatch. Otherwise nothing changes | §2.4 |
| A-21C-7 | 21A §2.1, stage 3: a check-back is read-only. Its `denied` record is best effort (`commitDenied`, `src/state/records.ts:359`) | A stored answer is handed out only after its record landed. Every other check-back stays as it is | §2.4 |
| A-21C-8 | 21A §2.1: a watch call takes no person's turn (D-18-46) | True of the reservation queue. A batch that writes a session takes a turn in watch mode too. After 64 lost tries a watch call is refused `quota.contention` | §2.4 |
| A-21C-9 | 21A §5.2's hook point: the hook's scores are merged with the call's | A `completed` record's scores are the answer's own | §5.1 |
| A-21C-10 | 21B §4.3: a withheld answer reaches the backend as an ordinary result | It arrives as a marked error; what the agent sees doesn't change | §1.4 |
| A-21C-11 | v1 §9.1, §9.4, §9.7 and `19-FORMAT-DRAFT.md`'s closed list of phases | Readers accept an unknown phase; writers don't | §7.2 |
| A-21C-12 | v1 §9.3 and §0.4 item 3: `toolError`, provisional | Stable, as built | §5.1 |
| A-21C-13 | v1 §9.10: watch mode "screens no response and keeps no session" | It does both | §6.1 |
| A-21C-14 | v1 §13.1: the metrics | Gain `responses` | §5.3 |
| A-21C-15 | v1 §14.1 to §14.4: suite version 1, its checks and options | Version 2 | §7.3 |
| A-21C-16 | v1 §15.1 step 2: which work `destroy()` waits for | Until each settlement has ended, the hook included | §6.5 |
| A-21C-17 | `19-FORMAT-DRAFT.md`'s state keys; `docs/journal.md`: retired principal keys, recovering from a clock jump | `session/…` keys; one older principal key; the reset also lowers sessions and stored answers, call holds gain an optional `reset`, and the hold sweep at the old mark leaves a hold with it alone | §2.3, §6.3, §6.4 |
| A-21C-18 | v1 §2.1 and §2.2: `userKey` and `quotaKey` | Their meaning is fixed | §7.4 |
| A-21C-19 | REQ-v2-response-hook: "a per-principal session drift score" | Per person, as Q9 answered | §2.1 |
| A-21C-20 | The board's answer to Q10, REQ-v2-cross-tool-rules, v1 §0.4 item 2 and §17: cross-tool rules on copied values | Move to 2.1, if Decision 1 is (a) | §13 |

**A deployment that uses none of this** keeps its policy hash and its configuration fingerprint. The fingerprint gains no member. SC-1 pins both.

### 0.3 What 21B's PR 5c gives, and what 21C adds

PR 5c isn't in 21B's signed plan. The lead added it; its criteria are in `PLAYBOOK.md` (Sprint 6). It makes a settlement that timed out and then loses try again until it is written, makes `destroy()` wait for that, and stops a check-back from handing out an answer that isn't on disk. 21C adds the session, the 10 seconds and the result type.

## 1. The response hook

### 1.1 The types **[PUBLIC, STABLE]** (`src/contracts.ts`, exported from `@llvs/mcpack`)

```ts
/** One content part of a tool's answer as a detector sees it: text cut short, binary data described, never copied. @since v2.0 (Phase 21) */
export interface ProjectedPart {
  /** The part's `type`, when it is a short word of [a-z0-9_-] (docs/contracts.md §3.5); otherwise 'unknown'. */
  readonly type: string;
  /** UTF-8 bytes of the whole text; the size of base64 data (docs/contracts.md §3.5); 0 for a link or an unknown type. */
  readonly bytes: number;
  /** A text part's or embedded resource's text, cut between code points when long (docs/contracts.md §3.5). */
  readonly text?: string;
  /** Left out when too long (docs/contracts.md §3.5). */
  readonly mimeType?: string;
  /** A resource's or link's URI; left out when too long (docs/contracts.md §3.5). */
  readonly uri?: string;
}

/** A bounded, frozen copy of a tool's answer (docs/contracts.md §3.5). The answer itself never reaches an engine. @since v2.0 (Phase 21) */
export interface ResultProjection {
  readonly isError: boolean;
  /** The first parts, in order (docs/contracts.md §3.5). */
  readonly parts: readonly ProjectedPart[];
  /** How many parts the answer had. */
  readonly partCount: number;
  /** A copy of `structuredContent`, cut (docs/contracts.md §3.5). */
  readonly structured?: unknown;
  /** The answer's `_meta` as the caller receives it (docs/contracts.md §4.5), cut the same way. */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** True when anything was cut or left out. */
  readonly truncated: boolean;
}

/** What `evaluateResponse` is given: the call's context, `session` as it stands now, this call's tool and data classes included, and the projection. @since v2.0 (Phase 21) */
export type ResponseContext = CallContext & { readonly response: ResultProjection };

/** What `evaluateResponse` returns. No outcome: the call already ran. @since v2.0 (Phase 21) */
export interface ResponseOutput {
  /** Finite numbers of at least 0. Each can only raise the session's score of that name. Names are fixed words, never taken from the answer. */
  readonly scores: Readonly<Record<string, number>>;
  /** Rule IDs are fixed words too. */
  readonly rulesFired: readonly RuleHit[];
}

/** How long the hook has, in ms. @since v2.0 (Phase 21) */
export const RESPONSE_TIMEOUT_MS = 1_000;

// RiskEngine's last member becomes:
  /** Optional. Looks at a tool's answer before it is returned (docs/contracts.md §3.5). It has RESPONSE_TIMEOUT_MS, and never blocks the answer. @since v2.0 (Phase 21) */
  evaluateResponse?(ctx: ResponseContext, signal: AbortSignal): ResponseOutput | Promise<ResponseOutput>;
```

**At startup** `readRiskEngine` (`src/serve.ts`) copies `evaluateResponse` into the frozen engine, as it does `evaluatePlan`. Today it drops it. Anything but a function there is refused with today's text, which gains "and, when given, an evaluateResponse function". An engine that gains the hook needs a new `version`, as for any change of behaviour.

### 1.2 One copy, and the projection

**The copy.** When the engine has the hook, MCPack takes one plain copy of the answer after its `_meta` was filtered (`toBackend`, `src/gate.ts`): what `JSON.parse(JSON.stringify(answer))` gives. That copy is what is checked, stored and returned, so a handler can't change an answer after its check. MCPack's own marks on the result (`isNoAnswer` and the others) move to the copy.

**An answer that can't be copied** (a cycle, a getter that throws, a `BigInt`) is marked `response_error` and goes on as today, unchecked. It has no JSON form, so normally it can't be sent either.

**The projection** is built from the copy, once, and deep-frozen. The order, what is counted and how a cut is made are **[PUBLIC, STABLE]**. The numbers are **[DOCUMENTED]**: 2.x may raise them, never lower them.

- **Order:** the first 64 parts of `content`, then `structuredContent`, then `_meta`. A part's `type` is kept when it has 1 to 32 characters, a `mimeType` up to 128 bytes, a `uri` up to 1,024.
- **The budget is 65,536 bytes in all.** Counted: the UTF-8 bytes of every text, `mimeType`, `uri`, key and string kept, and 8 for every number, boolean, `null`, object and array. When it is spent, nothing more is added.
- **Text** is cut to 8,192 bytes, or to what is left of the budget, between code points. A lone surrogate becomes U+FFFD first.
- **In `structured` and `meta`:** at most 8 levels and 4,096 values together; a string is cut at 8,192 bytes; a member whose key is over 1,024 bytes is left out; a value past the 8th level is left out with its key. Members and items come in their own order, so a cut array or object is a prefix. Objects have no prototype.
- **Bounded:** after the copy, the builder counts before it visits. It never reads a part, member or item past a limit. JavaScript collects an object's keys once when a loop over them starts, which costs less than the copy did (corrected 2026-12-28).
- **Base64 size:** `floor(length × 3 / 4)`, less one for each `=` among the last two characters. Exact for well-formed data without white space, an estimate otherwise.
- **Anything cut or left out sets `truncated`.** It isn't a mark on the session: the engine sees it and decides.

### 1.3 Running it

- **`RESPONSE_TIMEOUT_MS`** is measured on the steady clock until the output has been read and checked. Then core aborts `signal` and ignores a later answer. Not configurable in 2.0.
- **The limit is cooperative,** here and wherever this text says "one second": detector code runs in the gate's process, and code that never yields holds the whole gate, its timers and its shutdown, until it returns. v1 §3.3 and §3.5 say so, for `evaluateCall` too.
- **Its output is checked** as v1 §3.3 rule 4 checks a decision, with three differences: a score below 0 is malformed; `outcome` or `hold` present is malformed; more than 256 rules or 256 scores is malformed (**[DOCUMENTED]** numbers, as in §1.2).
- **A hit's `severity`** is checked and has no effect: the call already ran.
- **It never blocks:**

| What happened | The answer | The session | Rule ID |
|---|---|---|---|
| It answered | As the tool sent it | Scores by maximum | Its own IDs |
| No answer in time | The same | Marked `response_timeout` | `response.timeout` |
| It threw, its output is malformed, or the answer couldn't be copied | The same | Marked `response_error` | `response.error` |
| Not run: watch mode forwarded a call that enforce would have stopped before stage 7 | The same | Marked `response_skipped` | `response.skipped` |

### 1.4 Which answers it checks

**The rule:** every answer of a tool that somebody can receive, once. An answer MCPack made itself is recognised by identity (`isNoAnswer`, `src/backend.ts`), never by its text.

| Answer | Checked |
|---|---|
| A direct call's, returned to the caller, in enforce or watch mode | Yes |
| A run on approval's, or an operator's run again, when it will be stored for collection: a success (for a tool with side effects also a late one), or an error of a tool with `sideEffects: 'none'` | Yes, before it is sealed |
| Of these: a build-mode handler that throws, a tool's own `isError` answer, an upstream's error message | Yes. It is the tool's, and can carry data |
| A direct call's answer after its time limit | No. It goes to nobody |
| A run's answer that is never handed out: an error of a tool with side effects (the hold is `uncertain`), a late one of a tool with `sideEffects: 'none'` (its run already failed), any answer of an earlier run once the call was run again, or any after an operator settled the run as done | No |
| A stored answer handed out | No. It was checked before it was stored |
| A time limit, a lost connection, a call never sent, an unknown outcome, an HTTP refusal (21B §3.2, §3.3) | No, and nothing is marked: no data came back |
| An answer withheld because it repeated MCPack's credential (21B §4.3) | No, and nothing is marked: the agent gets MCPack's fixed text |
| `search_tools`, `declare_intent`, refusals, hold texts; progress reports, which carry numbers only (v1 §4.5; RH-5 keeps it so) | No |

- **Once:** the hook runs before the settlement's first try to commit, never on a later try.
- **Its context** is the frozen context stage 7 built for this call, with `session` read again, `fresh`, when the answer came. A run on approval gives its check 7's.
- **Watch mode:** the hook runs for a call that reached stage 7 (21A's signed rule). Every earlier exit that watch forwards (arguments that don't parse, a plan or clock check that failed) is `response_skipped`.
- **An operation-ID replay and a reconcile** (`hooks.reconcile`, `src/pipeline/stages.ts:1039`) can't be reached from outside in 2.0: only MCPack's own code can name an operation ID (`src/gate.ts:1199`). SS-10 keeps it so. A version that opens one sends it through check 7 and §2.4.

**How a withheld answer is recognised.** Today the transport hands the SDK's client an ordinary result with fixed text, and calls `onWithheld` without saying which request it was (`src/transport/upstream-http.ts:327`). In 21C it answers that request with a JSON-RPC error whose `data` is an object that only MCPack holds. The client rejects the call with an error that carries the same object. The backend compares it by identity, which nothing from the wire can match, then builds 21B's fixed text and `isError` and marks the result. The settlement and `toolError` stay as 21B has them.

## 2. Sessions

### 2.1 What a session is

- **One per person** (`userKey`), shared by every agent, client and copy that acts for them. A person resolver decides who that is (`PersonResolver`, v1 §2).
- **In use** when the rulebook has any `dataClasses` or session condition, or when the engine has `evaluateResponse`. Otherwise nothing is read, written or built, and `ctx.session` is absent.
- **It ends 24 hours, and up to one more minute, after its last activity** on the gate's clock (`SESSION_IDLE_MS` [PUBLIC, STABLE]). The minute is there because activity is only written when the stored time is more than 60 seconds old. The next activity starts an empty session. There is no reset, and no setting in 2.0.
- **Activity** is a tool's dispatch, a settlement with a session part (§2.4), and the hand-out of a stored answer. Each **joins** the tool and its data classes to the session as it is at that moment, and starts a new one if the old one ended. A refused call isn't activity.
- **Nobody gets an answer while the session lacks its tool** (or its `full` flag). The tool joined before it ran. If the answer comes within the hour, the session has at least 23 more hours, because its end counts from the call. If it comes later, the tool joins again first. So 24 quiet hours count from the last call, not always from its answer.
- **A session outlives every stored answer it covers.** An answer can be collected for 24 hours from the settlement that stored it, and that settlement joins at the same instant, with or without the hook. The same holds for an answer stored again after a contradicted settlement, and after a clock reset (§6.4).
- **One definition of "ended",** one function, used by the pipeline, the sweep, compaction and the clock reset: `now - lastActivity > SESSION_IDLE_MS + 60,000`.
- **The same in watch and enforce mode.** What watch mode recorded still counts after a change to enforce.

### 2.2 The view **[PUBLIC, STABLE]**

```ts
/** How long a session lasts without activity, in ms. @since v2.0 (Phase 21) */
export const SESSION_IDLE_MS = 86_400_000;

/** Why an earlier answer wasn't checked. An open union: readers ignore a reason they don't know. @since v2.0 (Phase 21) */
export type UnscreenedReason = 'response_timeout' | 'response_error' | 'response_skipped' | (string & {});

/** Answers that weren't checked, for one reason. @since v2.0 (Phase 21) */
export interface UnscreenedMark {
  readonly reason: UnscreenedReason;
  /** Gate time at which this mark ends (docs/contracts.md §3.6). Each reason has its own. */
  readonly until: number;
}

/** The person's session (docs/contracts.md §3.6). Scores and reach only grow until it ends. @since v2.0 (Phase 21) */
export interface SessionView {
  /** Gate time, whole ms. */
  readonly startedAt: number;
  /** Response scores above 0, each the highest seen; a limited number of names (docs/contracts.md §3.6). */
  readonly scores: Readonly<Record<string, number>>;
  /** True once a score above 0 didn't fit: read a missing name as "unknown", not as 0. */
  readonly scoresFull: boolean;
  /** Tools dispatched, sorted; a limited number (docs/contracts.md §3.6). */
  readonly tools: readonly string[];
  /** True once one didn't fit: read a missing tool as "unknown". */
  readonly toolsFull: boolean;
  /** Those tools' data classes, sorted; a limited number (docs/contracts.md §3.6). */
  readonly dataClasses: readonly string[];
  /** True once one didn't fit: read a missing class as "possibly reached". */
  readonly dataClassesFull: boolean;
  /** Marks that haven't ended, sorted by reason. Earlier answers only, never this call. */
  readonly unscreened: readonly UnscreenedMark[];
}

// CallContext gains:
  /** The person's session (docs/contracts.md §3.6), without this call. Absent when the deployment uses no sessions. */
  readonly session?: SessionView;
```

- **The view is frozen at every depth.** `PlanContext` gains nothing: a plan is judged by its caps, and its calls meet the session.
- **A mark lasts 48 hours, and up to one more minute,** from the latest such answer, or until the session ends, if that is sooner **[DOCUMENTED]** (corrected 2026-12-29; the minute, approved by the user the same day, is there because a mark's end is written again only when it would gain more than 60 seconds), not as long as the session: an hour's fault in a detector would otherwise stay for good with an agent that never rests. An approved answer can be collected for half of that.

### 2.3 The record **[INTERNAL; the numbers of names DOCUMENTED: 2.x may raise them, never lower them]**

The key is `session/<name>`. The name is the tagged digest of the `userKey` under the **principal** key, with the label `mcpack-session-v1`: `hmac-sha384:<key ID>:<hex>`, as `op/` keys are.

```
{ v: 0, keyCheck, startedAt, lastActivity, scores, scoresFull, tools, toolsFull, classes, classesFull,
  unscreened: { <reason>: <until> }, reset? }
```

`keyCheck` is the key's check value, as holds keep it: the same ID with other bytes is another key. `reset` is explained in §6.4.

**Every change is a merge:** times, marks, flags and kept scores don't depend on its order; which names are kept once a kind is full does (corrected 2026-12-29). It takes the later time for `lastActivity` and each mark's end, the earlier for `startedAt`, the higher score, the union of names. A `full` flag never goes back.

**Limits.** Each kind of name has its own share of the record, so long tool names can't push out classes or scores:

| Names | At most | Share, in bytes of JSON | Which join first when not all fit |
|---|---|---|---|
| Tools | 64 | 6,144 | One at a time, as dispatched |
| Data classes | 32 | 2,304: 32 labels of 64 characters fit (2,145) | In sorted order |
| Scores | 16 | 3,072 | See below |

With at most 524 bytes for the rest, the key included, a record is at most 12,044 bytes, under the journal's 16,384. Nothing is ever dropped (Q11): a name that doesn't fit sets its `full` flag.

**Scores** come from the hook's whole valid output, before anything is cut for the record (§5.1). First every name already kept is raised. Then new names above 0 join, the highest score first, equal ones by name. A 0 isn't stored and never sets a flag. Any valid score above 0 that isn't kept sets `scoresFull`.

### 2.4 The order: on disk before anybody gets it

**The rule. Nobody gets an answer before what MCPack must remember about it is on disk.** A settlement that has something to remember has a **session part**: the join, the scores and the marks. Then the answer waits for that batch to land, whether or not it changes the session, and the batch expects the version of each session record it read. Which settlements have one:

| Settlement of | Session part |
|---|---|
| A direct call, engine **with** the hook | Always, for every answer §1.4 checks and for `response_skipped` |
| A direct call, engine **without** the hook, or no engine | Only when the answer comes **more than one hour after its dispatch.** Otherwise it is today's settlement: nothing read, no wait, nothing withheld |
| A run on approval whose answer will be stored | Always. Its batch is durable already, and nobody waits for it |

This depends on the configuration and on elapsed time only; nothing is compared to decide it. **The hour** is `REJOIN_AFTER_MS` = 3,600,000 **[INTERNAL]**, in gate time from the `now` that the call's join used, because gate time is what ends a session. A system clock that steps ahead, or a machine that slept, makes the answer late, and the tool joins again. One that steps back makes gate time stand still, for the hour and for the session alike. A clock reset can't fall inside a call, since it needs every copy stopped; a gate time earlier than the dispatch's counts as late all the same.

#### Words

- **The session's versions:** those of the person's record under the active principal key and, when startup found live sessions under an older key, under that key (§6.3). An absent record has version 0.
- **One read:** both names are read at one instant, after one catch-up with the other copies. The store gains `getMany(keys, { fresh })` **[INTERNAL]** for it, which doesn't give way between the keys. For each key it also says whether what it returned, an absence included, is **queued**: written by this copy and not on disk yet.
- **How a batch ends.** Every settlement, dispatch and hand-out returns one type **[INTERNAL]**. **Only "landed" releases an answer that waits, or starts a tool.**

| Result | Means | From the store |
|---|---|---|
| **landed** | On disk, with everything it relied on | `ok` |
| **lost** | Another batch changed something it expected. Nothing of it was written | `version:<key>` of a state key, `cross_copy` |
| **failed** | This copy won't write it | The journal failed or closed; the evidence buffer or the disk is full (D9); `superseded`, `notAfter`, `record_invalid`, `record_too_large`, `batch_too_large`; `version:evidence/…` and `version:outbox/…`, as today; an error thrown while building it |
| **not known yet** | The wait is over and the batch is still queued. It may still land | `durable_timeout` |

#### Before a tool runs

The join is in the batch the dispatch already waits for, and only when it changes the record.

| Path | The batch expects, beside what it does today | Lost | Failed | Not known yet |
|---|---|---|---|---|
| **A direct call with a reservation** (stage 9) | The session's versions, when it writes the record **or when what it read was queued** | Stages 6 to 9 again, at most 64 times, then `quota.contention`, as today | Refused with today's rule | Refused `journal.durable_timeout`, as today |
| **A direct call without one, and every watch call** (`authorizeUnreserved`) | The same | Read, join and try again, without judging the call again; at most 64 times, then refused `quota.contention`, in watch mode too | The same | The same |
| **A run on approval, and an operator's run again** | **Always** the session's versions that its check 7 read | All checks again from check 1, within today's 128 attempts; then today's "try again" to the approver, and the hold stays pending | `journal_unavailable`, as today; nothing runs | The same. If the batch lands after all, the sweep makes the hold `uncertain` at its deadline, as today |

A dispatch batch that lands after its call was refused adds a tool that never ran. That only makes the rules stricter: a stated limit. **The other way round** (clarified 2026-12-30, approved by the user): a call can be refused, or marked in watch mode, on another call's join that is still queued and then never lands, and it isn't judged again. That is only ever stricter too.

#### Before somebody gets an answer

| Path | What is on disk first | The batch expects | Lost | Failed | Not known yet |
|---|---|---|---|---|---|
| **A direct call's answer, with a session part,** enforce or watch | The `completed` record, the operation if there is one, the session part | The operation's version, as today, and **always** the session's | Read, merge and try again until the 10 seconds are over | The fixed text below, at once | The fixed text, when the 10 seconds are over. The settlement goes on without the caller |
| **A direct call's answer, without one** | Its tool's join, since the dispatch | As today | Today | Today | Today |
| **A run's answer, to be stored** | The same as the first row, with the hold and the sealed answer | The operation's and the hold's versions, as today, and always the session's | Read, merge and try again, with no limit. If the hold has changed so that the answer isn't stored any more, the session part is left out | Not handed out by this copy. After a failed flush a restart may still find it, with its session part; otherwise the hold becomes `uncertain` at its deadline, as today | Nobody waits. It can be collected once it lands |
| **A stored answer handed out:** a check-back, a prompt's retry (`src/gate.ts:1514`) | The check-back's `denied` record and the join, in one batch | **Always** the version of the hold it was read from. The session's as a dispatch does | Read the hold again and start over, at most 64 times, then as "failed" | Today's "approved and running" text. The caller can ask again | The same text, after the store's own wait (`durableWaitTimeoutMs`, 2 s) |
| **MCPack's own text, or an answer nobody can receive** (§1.4) | As today; the session isn't touched | Today | Today | Today | Today |

- **A stored text counts as a stored answer, whoever wrote it** (clarified 2026-12-30, approved by the user). When a run's stored result is a text of MCPack's own (`Not run: …`, `Failed: the tool did not answer. …`), handing it out joins the tool to the session, as the hand-out row says: the hold doesn't record whose text it is. The last row is about MCPack's other texts. This is only ever stricter.
- **A direct call whose operation record is gone** settles without it: its `completed` record and its session part.
- **The hold is read first, then its stored answer.** Both change in one batch, so expecting the hold's version also covers the answer.
- **The person of a hand-out is the caller as the resolver names them now.** If the resolver has come to answer differently since the run, the tool and its classes join the new person's session; the scores and marks stay with the old one.
- **Every other check-back** (a status, a refusal, a hold still pending) is answered as today, and its record stays best effort.
- **Without sessions in use,** the hand-out row holds without its join (21B's PR 5c). Every other row is today's code.

#### The wait and its texts

`ANSWER_WAIT_MS` = 10,000 **[DOCUMENTED]**, on the steady clock, from the settlement's first try and over all of them. These batches take no time limit from the store: the caller stops waiting, the batch doesn't. Afterwards the settlement goes on until it lands, fails, or the gate closes (then at most 16 more tries, as today), so a slow disk loses no record.

The caller then gets a fixed text **[DOCUMENTED]** with `isError: true`. It doesn't say that the record is lost.

> `The call ran, but MCPack couldn't confirm that its answer was recorded, so the answer isn't shown. Don't call the tool again: what it does may already be done. Ask the operator. (decision <id>)`

For a tool with `sideEffects: 'none'`, from the second sentence on (corrected 2026-12-29): `This tool changes nothing, so you can call it again later. (decision <id>)`

#### Turns

- Within a copy, a batch that writes a session or expects its version **takes a turn, by person:** a join before a tool runs, a settlement with a session part, a hand-out. Read, merge and queue happen in the turn, never the wait for the disk. A settlement without a session part takes none.
- It is the mechanism settlements already use (`createTurns`, `src/pipeline/reserve.ts:515`). A settlement names all its keys at once (the session, its plan, its windows) and takes them in one step, so two can't wait for each other. A call that also needs the reservation queue takes that first; a settlement never takes it.
- A run on approval takes the turn for its start batch only, not while its engine runs. After four lost tries, each further one waits a random time of up to 50 ms, as settlements do today.

#### Why this is enough

1. **Data can only be in a call's arguments if its answer was returned before that call arrived.** By then its tool's join, and what a check found, had landed. The decision reads the session after catching up, so it sees both, on any copy.
2. **A batch lands only with everything before it.** On one copy, a batch that fails takes with it every queued one that relied on it. Between copies, the write lock is released only after a successful flush, and a copy whose flush failed keeps it until it closes (`src/journal/writer.ts:660`, `:688`). Whoever writes next flushes the whole file, those bytes included. So neither a queued change nor one that another copy has written but not flushed can vouch for an answer or a dispatch.
3. **A direct call may decide on a session read before its engine ran.** Its arguments were fixed when it arrived, so no answer returned later can be in them. That is why it needn't expect a version that is already on disk, and why a person's busy agents don't make each other start over.
4. **A run on approval is different.** The board asked for the current session (Q9), so it always expects what its check 7 read.
5. **A crash before a batch lands** loses an answer that nobody has seen, or one without a session part, whose tool had joined.

**Limit:** as for every record in the journal, a disk that loses bytes it has confirmed.

#### Where today's code answers earlier

For a settlement with a session part these change, in PR 7 or 9. In `src/pipeline/reserve.ts`: `rides` (`:925`), `onQueued` (`:928`), the unreserved settlement (`:1138`), `update` and `settleOperation`, which swallow a failure (`:838`, `:1461`), and `settleOne`, which returns the answer whatever `update` said (`:1039`). In `src/approvals/run.ts`: `:518` ignores its settlement's result.

### 2.5 Runs on approval

- A run's check 7 builds the context with the session as it is **then**.
- A new deny ends the hold `rules.deny`. A different set of holding rules ends it `rules.other_hold` (`sameHold`, `src/approvals/run.ts:401`). If no rule holds any more, the approved call runs, as today.
- So an approval can end because the person's session got worse while it waited. The docs say it.

### 2.6 Groups of agents **[DOCUMENTED]** (`docs/sessions.md`, new)

The guide Q9 asked for: one identity per agent, so each has its own role; one `userKey` per job or owner through a person resolver, so that what one agent reads and another sends is one session; never an approver token for an agent. What grouping costs: one agent's unchecked answer or high score counts for the whole group. Agents with different `userKey`s share nothing.

## 3. Labels and session conditions

### 3.1 The types **[PUBLIC, STABLE]** (`src/rulebook/types.ts`)

```ts
/**
 * A condition on the person's session, in `denyIf` and `hold.when` beside argument conditions. `session` names its kind,
 * and later versions may add kinds. @since v2.0 (Phase 21)
 */
export type SessionCondition =
  /** An earlier call reached this data class, or the session's set of classes is full. */
  | { readonly id: string; readonly session: 'reached'; readonly dataClass: string }
  /** An earlier answer wasn't checked, for any reason, and its mark hasn't ended. */
  | { readonly id: string; readonly session: 'unscreened' };

// ToolRule.denyIf and HoldRule.when become: readonly (Condition | SessionCondition)[]
// ToolRule gains:
  /** What this tool's answers carry: labels (docs/contracts.md §3.6). Dispatching the tool adds them to the person's session. @since v2.0 (Phase 21) */
  readonly dataClasses?: readonly string[];
```

- The rule engine reads `ctx.session` (`src/engine/rule-engine.ts`): a hit in `denyIf` is `critical`, in `hold.when` `high`, as today. Conditions keep today's limit of 16 per list, and IDs stay unique per tool.
- **Both look at earlier calls only.** A call doesn't see its own tool's labels or its own answer. An operator's run again is a later run, so it sees what the call's own earlier run added (clarified 2026-12-30, approved by the user).
- **A hold still needs an `effect`,** and an `approvalThreshold` or a `when` (`src/rulebook/validate.ts`). A session condition in `when` is enough.
- **A label counts from the configuration that has it,** and so does a hook. Labelling a tool today says nothing about its answers from yesterday, or from a copy still finishing under the old configuration. A stated limit.
- `dataClasses` is sorted and without repeats in the normalised rulebook, and absent when not given. So a rulebook without the new keys has the policy hash it has today.

### 3.2 Refusals at startup **[DOCUMENTED]**

`<path>` is the entry's place in the rulebook, as in today's texts. 2.x may raise the numbers here, never lower them.

| Text after `MCPack: ` | When |
|---|---|
| `<path>.dataClasses must be 1 to 8 different labels, each 1 to 64 characters of a-z, 0-9, "_", "." and "-", starting with a letter or a digit` | A bad list |
| `the rulebook names <n> data classes; at most 32 are allowed` | Too many in all |
| `<path>.session must be "reached" or "unscreened"` | Another kind |
| `<path> must have exactly the keys id, session and dataClass` (for `unscreened`: `id and session`) | A key missing or too many, an argument condition's keys included |
| `<path>.dataClass is "<label>", which no tool's dataClasses lists` | A typo would never fire |

A warning, not a refusal, since marks may still stand from before: `MCPack: warning: <path> can't fire for new answers: the risk engine has no evaluateResponse.` For an `unscreened` condition without the hook.

## 4. The four guarantees **[PUBLIC, STABLE]** (v1 §3.7)

### 4.1 What they say

For every session, from its start until it ends, across concurrent calls, copies, a reopen, compaction, key switches and a new configuration:

1. **Scores never decrease.** After every landed step each kept score is at least what it was, and no name disappears. **A higher valid score of a kept name is kept.** A valid score above 0 that isn't kept sets `scoresFull`, which never goes back. A malformed or negative score changes none.
2. **Floors hold.** A call's outcome (in watch, what `wouldBe` says) is the strictest of its parts, in pipeline order: `deny`, then `hold`, then `allow`. An engine's `allow` with a critical hit is a `deny`; a `hold` with one stays a `hold` (v1 §3.3 rule 5). **One exception:** the very hold that a person approved doesn't hold its own run. Any other hold, and any deny, still stops it.
3. **Hard rules dominate.** A call that `forbiddenFor`, a `denyIf` condition or D9 refuses isn't dispatched, whatever an engine, a score, a plan or a session says. In watch, `forbiddenFor` and D9 still refuse; `denyIf` gives `wouldBe: deny`.
4. **Reach never shrinks, and is complete.** Every tool that was dispatched is in its person's reach before it runs, with its data classes, or the matching `full` flag is set. Tools and classes only join, and their flags never go back.

Marks aren't part of the guarantees: they end.

### 4.2 How they are tested

- **One generator, one model, four checks.** A case is a seeded list of up to 12 steps: calls of a few persons and agents, **some of them overlapping**; **approvals, denials and check-backs**; answers with every kind of score; detectors that fail; engines that disagree; and state steps (reopen, compaction, either key switched, a new configuration, the clock past 1, 24 and 48 hours, a clock reset, a crash). After each step the state and the decision are compared with a model that shares no code with `src/`.
- **The model reads the journal's file,** not the store. Each returned answer and each start of a tool is an event: at that instant the tool's join, and for an answer what a check found, must be in the file's flushed part. A third of the cases run without the hook.
- **10,000 cases, and each checks all four guarantees.** A fifth start near the limits. The run counts how often each kind of step and each kind of overlap occurred, and fails below 200 of any.
- **Through the real pipeline and file store,** on real files in a temporary directory, with locks in memory. In `npm test`, in four files that run side by side. Over 60 seconds on a CI runner, steps are cut, never cases or the minimum counts.
- **500 cases with two copies** in `npm run test:multi`, with writes made to meet.
- **Broken variants, each of which must fail:** the last score instead of the highest; a kept score's rise lost at the limit; a later `allow` over a `hold`; an engine over `denyIf`; a set that evicts at its limit; a dispatch that doesn't join; **with the hook,** an answer that "changes nothing" returned without waiting; **without it,** an answer after 90 minutes that doesn't join again.
- **On failure** the seed, the case and the steps are printed. No new dependency (`src/conformance/seeded.ts`).

## 5. Evidence, rule IDs and metrics

### 5.1 Records

- **No new field and no new phase.** The `completed` record of a checked answer gains the answer's `scores`, and rule IDs in this order: the settlement's own, then `response.*`, then the hook's. So the limit of 16 cuts the hook's last IDs, never core's. `scores` on it means "what this answer scored", the 16 highest, equal ones by name; the person's own totals aren't in evidence.
- **Fitting:** as a `denied` record is fitted today (`fitRecord`, `src/state/records.ts:307`): scores go first, then rules past the first four, and `cut` says so. A settlement is never refused for its size.
- **`toolError` [PUBLIC, STABLE],** exactly as built in 21A (v1 §9.3). It loses the provisional mark, and so does the last sentence of its section.
- **Privacy.** MCPack writes nothing from an answer into evidence. A detector's score names and rule IDs are written, so they must be fixed words, never taken from the answer. RF4 tests it. The journal does hold sealed copies of approved calls' answers, as today.

### 5.2 Rule IDs **[DOCUMENTED]** and the reserved prefix **[PUBLIC, STABLE]**

| ID | On | Meaning |
|---|---|---|
| `response.timeout` | `completed` | The hook didn't answer in time |
| `response.error` | `completed` | It threw, its output was malformed, or the answer couldn't be copied |
| `response.skipped` | `completed` | Watch mode: enforce would have stopped the call before stage 7, so the hook wasn't run |

`RESERVED_RULE_PREFIXES` (`src/contracts.ts`) gains `session`, which has no ID in 2.0. A rulebook or an engine that uses it is refused from now on, and the CHANGELOG says so. `response` is reserved already.

### 5.3 Metrics **[PUBLIC, STABLE]**

```ts
// MCPackMetrics gains:
  /** Tools' answers and sessions (docs/contracts.md §3.5, §3.6), since this copy started; null when sessions aren't in use. */
  readonly responses: null | {
    /** Answers the hook checked in time, with well-formed output. */
    readonly checked: number;
    /** Answers that left a mark on the session. */
    readonly unscreened: number;
    /** Answers not shown to the caller because their record failed. */
    readonly withheldFailed: number;
    /** Answers not shown to the caller because their record wasn't on disk when the wait ended. It may have landed later. */
    readonly withheldSlow: number;
  };
```

- **Each counts answers, once each,** however often the settlement is tried. `checked` and `unscreened` are counted when the check ends, the other two when the caller gets §2.4's text. Without the hook the first two stay 0, and the others can only count an answer that took over an hour. A check-back that is asked to come again counts nowhere.
- **Operator lines** [DOCUMENTED], each at most once a minute, the tool's name escaped:
  - `MCPack: an answer couldn't be checked (<reason>, tool "<name>"); rules on unscreened answers apply to that person for up to 48 hours.`
  - `MCPack: an answer was withheld (<the journal failed | not on disk after 10 seconds>, tool "<name>", decision <id>).`

## 6. Modes, copies and operations

### 6.1 Watch and enforce

Watch mode runs the same code. The hook runs, the session is kept, and session conditions set `wouldBe` with the stage `rules`; they refuse nothing. An answer that waits (§2.4) and whose record doesn't land isn't returned in watch mode either.

### 6.2 Several copies on one machine

They share the journal, so they share sessions.

### 6.3 Key switches

- **The content key:** nothing changes. Sessions don't use it, and `session/…` keys carry no tag that a switch looks at (`switchStateTags`, `src/journal/compaction.ts:341`).
- **The principal key:** a session is read under the active key and, when startup found live sessions under an older one, under that key too (§2.4, "one read"). The next write puts it under the active name and deletes the older one, in one batch that expects both versions.
- **Both names never have a record at once.** A principal-key switch needs every other copy stopped, and the move is one batch that expects both versions. Should a read ever find two live records, the journal is damaged: the call is refused `quota.store_refused`, in watch mode too, and a batch that needs the session has "failed" (§2.4).
- **At most one older principal key.** Startup checks every live session, before it serves and before it writes a key switch [DOCUMENTED]:

| Text after `MCPack: ` | When |
|---|---|
| `<n> sessions still need the principal key "<id>", until <time>. Keep it in config.keys until then.` | Its key isn't loaded, or the loaded one has other bytes (`keyCheck`) |
| `the principal key can't change again yet: <n> sessions still use "<id>", from before the last change, until <time>.` | Live sessions would need two older keys |

- **`<time>`** is when the last of those sessions ends. It doesn't move while the operator waits: any new activity moves a session to the active key. It is at most 24 hours and a minute after the last copy with the old configuration stopped.
- **A session record that isn't one MCPack writes** (damaged, or edited by hand) refuses its person's calls (added 2026-12-29). When it hasn't changed for 24 hours and a minute, the sweep deletes it, as it does an ended session; a compaction before then keeps it. The operator gets a line, without a name. At startup it counts as a live session of its principal key when that key is loaded; otherwise the line says how many such records there are. (Corrected 2026-12-30 to what the user approved and #71 built.)

### 6.4 Compaction, the sweep, clock reset

- **Compaction** restates live sessions like any key, and drops an ended one.
- **The sweep duty** deletes ended sessions, up to 1,024 a turn, in batches of 64, each session at the version it read. A batch that loses is tried again one session at a time, so a session that has just been renewed stays.
- **`mcpack journal clock-reset`:** the start that applies it (`applyClockReset`, `src/serve.ts`) handles sessions with plans and holds, in batches that expect the request's version:
  1. **A session that had ended at the old high-water mark** is deleted, and a mark that had ended there is dropped.
  2. **A stored answer** that could be collected for more than 24 hours after the request's time (`requestedAt`) can be collected until then, and its hold gets `reset`: the old high-water mark. Otherwise the answer would outlive its session.
  3. **In every other session** `startedAt` and `lastActivity` become the request's time when they are later, and a mark's end becomes 48 hours after it when it is later than that. The record gets the same `reset`.
- **Every answer is lowered before any session.** So a start that stops in between, with `clock-reset` run again hours later, never leaves an answer that outlives its session.
- **A session or a hold whose `reset` is the old high-water mark is left alone,** by these steps and by the hold sweep at that mark (`Gate.expireAtMark`). So a start that stopped half way, a second copy, or `clock-reset` run again before a start has finished never takes what was just lowered for something that had ended.
- **But a later request with an earlier time still lowers** (added 2026-12-29). A stamped answer that could still be collected for more than 24 hours after the request's time is lowered again, and so are a stamped session's times and marks. Otherwise an answer could outlive its session after two resets.
- **A clock that jumps ahead** ends sessions and marks early, as it empties usage windows today. A stated limit.

### 6.5 `destroy()`

- **Waiting for work in flight is step 2** (v1 §15.1), and has half of `timeoutMs`: 2.5 seconds by default, none at 0. A call counts as in flight through its hook, and until a settlement with a session part has landed or failed. One without is written in step 3, as today. A superseded copy waits the same way; today its count ends when the tool answers (`src/serve.ts:894`, `:2045`).
- **At the end of step 2** a hook that still runs is aborted, and its answer is marked `response_timeout`. Settlements that are queued by then go to disk in step 3.
- **An answer that still waits when the journal closes** becomes §2.4's text, as long as the caller's connection is open.
- It never rejects. A detector that never yields can hold it past `timeoutMs` (§1.3).

### 6.6 Remote tool servers (21B)

- **A withheld, unknown, refused or unsent answer** isn't checked (§1.4), but the tool has joined the session: it was dispatched.
- **A changed URL or credential** ends approvals (21B §5.5) and leaves sessions alone.
- **The server's MCP session** and the person's only share a word.

### 6.7 Memory

A session is part of the journal's live state, which every copy keeps in memory: about 0.5 KB for a person with a few tools, at most about 12 KB. A thousand people active within 24 hours, each at every limit, are 12 MB per copy. Nothing else is kept per person.

## 7. The freeze

### 7.1 What it means (Q13)

`docs/contracts.md`'s status becomes, with the merge's date:

> **Status.** Frozen for 2.0.0. No part is provisional. Until 2.0.0, a [PUBLIC, STABLE] part changes only by a recorded board decision. From 2.0.0, §0.2's rule for 2.x applies.

- §0.1 loses the provisional row, §0.4 becomes "What Phase 21 settled", §17's list of provisional parts goes. New sections: §3.5 the hook, §3.6 sessions, §3.7 the guarantees.
- `contracts` stays `'adr004-v1'`, the metrics' and evidence's `v` stay. From 2.0.0 a new metrics member is optional in the type.
- **Test:** neither `docs/contracts.md` nor `src/contracts.ts` contains the mark's word in capitals.
- **Every provisional part is settled:** v1 §0.4 item 1 in §1 to §3; item 2, the cross-tool adapter, isn't part of 2.0; item 3 in §5.1.

### 7.2 Phases a later version adds **[PUBLIC, STABLE]**

```ts
/** A stored record of a phase this version doesn't know: only its base fields are typed. @since v2.0 (Phase 21) */
export type UnknownPhaseRecord = Omit<EvidenceBase, 'phase'> & { readonly phase: string } & { readonly [field: string]: unknown };
/** What a sink, or a reader of stored evidence, may meet. @since v2.0 (Phase 21) */
export type EvidenceWireRecord = EvidenceRecord | UnknownPhaseRecord;
/**
 * True when this version knows the record's phase. It looks at the phase only: give it a record that a sink received or
 * that `verifyEvidenceChain` accepted. Comparing `record.phase` yourself doesn't narrow the type. @since v2.0 (Phase 21)
 */
export function isKnownEvidenceRecord(record: EvidenceWireRecord): record is EvidenceRecord;
```

- `EvidenceSink.write` takes `readonly EvidenceWireRecord[]`. A sink that states its batch as `readonly EvidenceRecord[]` still compiles (CF-2); one that leaves the type out and passes the batch on as `EvidenceRecord[]` needs the wider type (corrected 2026-12-28). At run time it must expect a phase it doesn't know. `EvidenceRecord` stays closed, so a `switch` over known phases stays exhaustive.
- **Readers accept** a phase of 1 to 32 characters of `[a-z_]` that they don't know: `verifyEvidenceChain`, recovery, catch-up, compaction, the drain and `mcpack journal verify`. They check its base fields (`v`, `seq`, `evidenceSeq`, `prev`, `evidencePrev`, `hash`, `ts`, `decisionId`, `policyHash`), the hash over the whole record and both chains, keep every field as stored, and act on none.
- **They don't check the tags of its other fields.** Today `evidenceTagMismatch` (`src/journal/chain.ts`) runs on every evidence record, and would refuse a later phase with an `approval` or `facts` of its own. A known phase is checked as today.
- **What `verifyEvidenceChain` can't see,** and the docs say: whether an unknown phase's own fields make sense or were made with the right key; and, as today, the state and event records between two evidence records.
- **Writers stay strict:** a copy commits only phases it knows. `checkRecordShape` (`src/journal/format.ts`) takes which side it serves. State and writer records stay closed.
- A sink stores such a record as given (v1 §9.4 rule 4). Analytics ignore it.

### 7.3 Conformance suite 2 **[PUBLIC, STABLE]** (`@llvs/mcpack/conformance`)

`SUITE_VERSION` becomes 2 (`src/conformance/report.ts:15`).

```ts
/** A valid ResponseContext with fixed defaults; `partial` replaces members, as `callContext` does. @since v2.0 (Phase 21) */
export function responseContext(partial?: Partial<ResponseContext>): ResponseContext;

// RiskEngineCheckOptions gains:
  /** RD and RF; default 200 generated (seeded), when the engine has evaluateResponse. */
  readonly responses?: readonly ResponseContext[];

// SampleRecordOptions gains:
  /** Make every tenth record one of a phase no MCPack version uses, `conformance_probe`, inside both chains, as O4 uses. */
  readonly probePhase?: boolean;

/** With `probePhase: true` the records may be of an unknown phase. @since v2.0 (Phase 21) */
export function sampleEvidenceRecords(count: number, options: SampleRecordOptions & { readonly probePhase: true }): { readonly records: readonly EvidenceWireRecord[]; readonly setting: HashSetting };
export function sampleEvidenceRecords(count: number, options?: SampleRecordOptions & { readonly probePhase?: false }): { readonly records: readonly EvidenceRecord[]; readonly setting: HashSetting };
export function sampleEvidenceRecords(count: number, options?: SampleRecordOptions): { readonly records: readonly EvidenceWireRecord[]; readonly setting: HashSetting };
```

| ID | Required | Asserts |
|---|---|---|
| RD1 | Yes | The same output for the same context, repeated and shuffled |
| RD2 | Yes | …and cloned, or with another `decisionId` |
| RF1 | Yes | Output well-formed by §1.3 |
| RF2 | Yes | Settles within `RESPONSE_TIMEOUT_MS` |
| RF3 | Advisory | Stops within 100 ms when aborted |
| RF4 | Yes | No score name or rule ID contains a marker word that the answer contained |
| O4 | Yes | A sink keeps records of an unknown phase, with an unknown field, unchanged and in order |

No check asserts a [DOCUMENTED] number; RF2 uses the exported constant. RD and RF are skipped for an engine without the hook, so an engine written for suite 1 still passes. A sink written for suite 1 passes only if it stores a phase it doesn't know. The suite chains its probe records itself; the journal's writer stays strict.

### 7.4 What the identity fields mean (Decision 2)

Added to v1 §2, as stable meanings:

- **`userKey` is the accountable party.** What it holds:

| Caller | `userKey` |
|---|---|
| A bearer token | The issuer, and the person that `config.identity` picks: the subject, a claim, or what a person resolver returns (a person, or the owner of an agent: a team, a job, a department). The tenant isn't in it, so one issuer's names must differ between tenants. Equal names under two issuers are two parties |
| A static principal (stdio) | What the configuration gives it |

  Sessions and per-person caps use it, and the self-approval rule uses it with other fields.
- **`quotaKey` is `[issuer, tenant, subject, clientId]`,** and its formula doesn't change in 2.x. **Agents share a plan only when all four match.** Two agents of one person with different subjects share a session, never a plan.
- **A resolver must keep giving the same answer for the same caller.** If it starts to answer differently, the caller has another session, and the old one ends by itself. A held call runs, and is judged, under the person stored with it; a stored answer joins the session of the person who collects it (§2.4).
- **Optional members may join in 2.x:** the acting agent on `Principal`, a pseudonym of the accountable party on evidence. Neither changes a stored value.

## 8. Tests and success criteria

### 8.1 Test IDs

| ID | Asserts |
|---|---|
| RP-1 | §1.2: every limit at, under and over it; the budget's count; cuts between code points; base64 sizes |
| RP-2 | No engine sees the raw answer; the projection is frozen; changing an answer after returning it, a getter or a `toJSON` doesn't change what is stored or returned; an answer that can't be copied is returned and marked |
| RH-1 | A hook that is slow, throws, returns a bad score, an `outcome`, a reserved ID or 257 rules: the answer is unchanged, the mark and rule ID are right; core's IDs survive 16 of the hook's |
| RH-2 | Exactly one run on each "Yes" row of §1.4 and none on each "No" row, over stdio, build, wrap and an HTTP upstream; a server that sends 21B's withheld text itself doesn't skip the check |
| RH-3 | A synchronous hook that takes three seconds delays the call by three and counts as a timeout; an engine given with the hook keeps it after startup |
| RH-4 | Not in use means off: no copy, no projection, no session read or write (a counting store). **Labels without a hook: the same number of flushes as before,** and no answer waits |
| RH-5 | A progress report's `message` never reaches the caller |
| SS-1 | Two agents of one person share a session; two persons don't |
| SS-2 | Each limit sets its flag, by count and by share; long tool names never push out a class or a score; the widest record fits; a 0 isn't stored; a kept score's rise survives 16 new names |
| SS-3 | The end at 24 hours and a minute, with activity on each kind of event; a refusal, and an answer within the hour without the hook, aren't activity; a session outlives each stored answer, one stored again after a contradicted settlement included. **The hour,** without the hook: at 59 and 61 minutes, past the session's end, and with the clock stepped ahead and back |
| SS-4 | **The order,** with the store stopped before the queue, before the append, between append and flush, and after it, each with a disk error and with a stall, for: two equal checked answers on one copy and on two; a dispatch that relies on a queued batch that then loses; a check-back during the run's settlement; without the hook, an answer whose tool's join another copy has only written. The file is the judge |
| SS-5 | The wait, with the hook: a record that lands after 3 seconds, after 11 (withheld, and it still lands), and never; both texts; each counter once. The same for an answer after an hour without the hook. An approved call's answer can be collected once it lands |
| SS-6 | A re-check on approval: worse session, other rule, rule gone; a session that changes between check 7 and the start makes the run check again |
| SS-7 | Reopen, compaction, both key switches, a move during a read, two live records of one person refuse the call, both startup refusals, other bytes under a key's ID, the sweep's batches |
| SS-8 | Two copies (`test:multi`): changes that meet are all kept; a copy decides on what another just returned |
| SS-9 | Clock reset: what had ended stays ended, everything else is lowered, a kept answer never outlives its session, and a crash after each batch changes nothing: with a jump of more than 24 hours, and with `clock-reset` run again after a start that stopped half way; a stored answer that was live survives too |
| SS-10 | No public path can name an operation ID, so none reaches a replay or a reconcile |
| SS-11 | Turns: 128 checked answers of one person at once land in 128 tries on one copy, and all land on two; without the hook their settlements take no turn; the 65th try of a dispatch is `quota.contention`, in watch too |
| SS-12 | `destroy()` waits for a running hook and its settlement, and gives §2.4's text when it can't land; `timeoutMs` 0 |
| SC-1 | Labels and conditions: each startup refusal's text, at and over each number; both conditions in both lists; a full set holds; the old policy hash and fingerprint; **every example in the docs passes the validator** |
| XA-1 | **Agent A reads, agent B sends, one person,** without a hook: held in enforce, `wouldBe` in watch. B's harmless email is held too, and the test says so |
| XA-2 | The same with two persons: **not caught.** The test asserts the gap |
| XA-3 | XA-1 across two copies, a restart, a compaction, a key switch, and through an approved read whose answer is collected 23 hours later |
| IV-1 to IV-4 | The four guarantees (§4.2), each with its broken variants |
| UP-1 | An unknown phase, with its own `approval` and `facts` fields, through a sink, compaction, another copy, the drain and `verify`, byte for byte; a changed byte is refused; the writer refuses one; a malformed known phase is still refused |
| CF-1 | Suite 2 from the packed package, on the references, on an older engine, and on an older sink that must fail O4 |
| CF-2 | Type tests: the three forms of an older sink; the three forms of `sampleEvidenceRecords` |
| FZ-1 | The mark is gone (§7.1); every new type is exported and matches the page; no [DOCUMENTED] number stands in a type's comment |

### 8.2 Success criteria

| ROADMAP | Proven by |
|---|---|
| 1. Property tests pass for the four guarantees | IV-1 to IV-4 |
| 2. Grouped agents are caught, the ungrouped gap is shown and documented | XA-1 to XA-3 and `docs/sessions.md`: caught by what they have **reached.** 2.0 doesn't detect copied data, and nothing says that it does |
| 3. ADR-004 is final for 2.0.0 | FZ-1, CF-1, CF-2, UP-1 |

`docs/live-test.md` gets its cross-agent part, for the board's test with real clients before the release.

## 9. Threats

| # | Threat | Answer |
|---|---|---|
| 1 | A tool's answer attacks the detector (size, depth, odd text) | Limits on work, not only on output (§1.2); a frozen copy. **Limit:** one that never yields stops the gate (§1.3) |
| 2 | An agent makes the check fail on purpose | The mark stands for 48 hours, and `unscreened` acts on it |
| 3 | An agent uses another agent, client or copy to send | One session per person, read fresh. **Limit:** different persons |
| 4 | An agent waits | Reach lasts as long as the session. **Limit:** after 24 hours without a call by the person, nothing is left |
| 5 | An outsider writes text into a labelled answer to get an agent stopped | The label fires on the tool, not on the text, so the text adds nothing. **Limit:** text that raises a detector's score or makes it fail counts for the whole group |
| 6 | A detector sends answers to an outside service, or puts them into names | It gets the bounded copy only, and names must be fixed words (§5.1). What it does with the copy is the operator's choice |

## 10. Latency

| Step | Cost per call | Basis |
|---|---|---|
| Not in use | None: one check of a flag | RH-4 |
| Reading the session | Under 0.05 ms | Estimate |
| **Labels and conditions, no hook** | **No more flushes than today** | RH-4 |
| With the hook: the copy and the projection | Under 0.5 ms, growing with the answer | Estimate |
| With the hook: its own time | At most 1,000 ms | Limit |
| **With the hook: one more flush for every checked answer** | See below | Measured |

**What that flush costs.** Today a direct call waits for the disk once, before the tool runs. With the hook it waits twice. Calls that finish together share a flush; an agent that calls one tool after another shares with nobody, so its time at the disk doubles. Compaction holds the write lock, and a waiting answer waits for it too.

| Disk | One flush | From |
|---|---|---|
| This project's Mac, idle | 4.0 ms, p99 8.3 | A throwaway script |
| CI's runners, idle | p99 of 1.5 to 1.9 ms | `21A-PHASE-GATE.md`, the probe before the run |
| CI's runners **under load** | **p99 of 52 ms in one run, 93 to 210 ms in another** | The same, during the run |

- **The signed limits stay** for deployments without sessions, and hold for labels without a hook. The existing judged cells must not move.
- **One new judged cell:** a labelled tool and an engine whose hook returns at once, N = 1 and 32. Its limit is today's durable limit plus 2 × `fsync_p99` for the second flush. It is reported in CI and judged once, at the close.

## 11. Build plan

Thirteen PRs, each with its docs and CHANGELOG lines. Sizes are estimates of source and tests; one that passes 1,000 lines is split. **Nothing is switched on early:** until PR 9 the public entry refuses a rulebook with a new key, with today's "unknown key" text, and ignores an engine's hook as today. PR 9 switches sessions on, when direct calls, runs on approval and check-backs all have them. Earlier PRs reach their code through an internal option.

| PR | What | Files | Tests | Size | Needs | Model |
|---|---|---|---|---|---|---|
| **1. Shared types** | Every type of §1 and §2, the prefix, the constants, v1 §3.5 and §3.6 | `src/contracts.ts`, `src/index.ts`, `docs/contracts.md` | Part of FZ-1 | 350 | The signature | Sonnet |
| **2. Copy, projection and runner** | Pure functions; the startup copy keeps the hook | `src/engine/projection.ts`, `src/engine/response.ts` (new), `src/engine/risk-engine.ts`, `readRiskEngine` in `src/serve.ts` | RP-1, RP-2, RH-1, RH-3 | 850 | 1 | Opus |
| **3. The session record** | Merge, limits, view, names, "ended", `getMany` | `src/session/` (new), `src/state/store.ts`, `src/state/memory-store.ts`, `src/journal/file-store.ts`; the store wrappers in `src/state/records.ts`, `src/gate.ts` (`changingBatches`) and `src/evidence/analytics-view.ts` | SS-1, SS-2, part of SS-3 | 850 | 1 | Opus |
| **4. Labels and conditions** | Rulebook types, checks, the rule engine | `src/rulebook/`, `src/engine/rule-engine.ts` | SC-1 | 550 | 1 | Sonnet |
| **5. Unknown phases** | Readers and writers apart, wire types | `src/contracts.ts`, `src/journal/format.ts`, `chain.ts`, `file-store.ts`, `src/evidence/verify.ts`, `drain.ts` | UP-1, CF-2 | 750 | The snapshot repair | Opus |
| **6. Sessions over time** | Compaction, sweep, clock reset with the stamp on sessions and holds, the hold sweep at the old mark, the key check | `src/journal/compaction.ts`, `src/holds/hold-store.ts`, `src/gate.ts`, `src/serve.ts`, `docs/journal.md` | SS-7, SS-9 | 850 | 3; the snapshot repair | Opus |
| **7. The order for direct calls** | The result type, join, the hour, turns, the 10 seconds, the texts | `src/pipeline/reserve.ts`, `src/pipeline/stages.ts`, `src/state/store.ts`, `src/journal/file-store.ts` | SS-4 and SS-5 (direct calls), SS-10, SS-11 | 950 | 3; 21B's 5c | Opus |
| **8. The hook on direct calls** | The copy in place, watch, withheld answers, records, metrics, `destroy()` | `src/gate.ts`, `src/backend.ts`, `src/transport/upstream-http.ts`, `src/transport/upstream-secrets.ts`, `src/metrics.ts`, `src/serve.ts`, `docs/evidence-rules.md` | RH-2 (direct calls), RH-4, RH-5, SS-12 | 850 | 2, 7; 21B's 6 | Opus |
| **9. Runs and check-backs; switched on** | Check 7, the start, the run's settlement, the hand-out | `src/approvals/run.ts`, `src/approvals/dead-letter.ts`, `src/holds/check-back.ts`, `src/holds/hold-store.ts`, `src/gate.ts`, `src/serve.ts` | The rest of RH-2, SS-3, SS-4 and SS-5; SS-6, XA-1, XA-2 | 900 | 4, 6, 8 | Opus |
| **10. Suite 2** | New checks, packed-package test | `src/conformance/` | CF-1 | 600 | 2, 5 | Sonnet |
| **11. The four guarantees** | Generator, model, broken variants, both forms | `test/` only | IV-1 to IV-4 | 950 | 9 | Opus |
| **12. Copies, docs and latency** | Two-copy tests, `docs/sessions.md`, the live-test part, the new cell | `test/multi-copy/`, `test/harness/`, `docs/` | SS-8, XA-3 | 800 | 9 | Sonnet |
| **13. The freeze** | §7.1 and §7.4's text, the marks removed | `docs/contracts.md`, `src/contracts.ts` | The rest of FZ-1 | 250 | All | Sonnet |

**What it waits for outside 21C:** 21B's PR 5c (§0.3) and PR 6 (the backend over HTTP); and the snapshot repair, a PR of its own: damage to the last batch of a large compaction snapshot is accepted today (`PLAYBOOK.md`, "Carried from QA").

**Rounds,** side by side: (1) 1, 5. (2) 2, 3, 4. (3) 6, 7, 10. (4) 8. (5) 9. (6) 11, 12. (7) 13.

- **Files that meet:** `src/serve.ts` (2, 6, 8, 9, and 21B's PRs 6 to 9) and `file-store.ts` (3, 5, 7): small changes, merged one at a time.
- **Models:** Opus for state, order, concurrency and untrusted input; Sonnet where the text gives the checks. PR 4 gets an Opus QA pass too.
- **Cost, at API prices, with QA and fixes,** from 21B's PRs: an Opus one came to $8 to $20 (two that merged together: $36), a Sonnet one to $4 to $13. Eight Opus and five Sonnet PRs: **$84 to $225.** An estimate, not a limit.
- **Time:** the longest chain is seven PRs (1, 3, 7, 8, 9, 11, 13). At 21B's pace of 1 to 3.5 running hours a PR that is 7 to 25 running hours, without the wait for signatures, 5c and 21B's PR 6.
- **If Decision 1 is (b),** about six PRs join after a second contract round: the detector and its measured counts, the stored values, the rules, the wiring, what the approver sees, and tests. Four Opus and two Sonnet: $40 to $106, and about $40 for the contract round.

## 12. What was checked, and what wasn't

- **On today's file store, gate and SDK client,** with stand-in session records and two copies in one process: equal answers wait, on one copy and on two, and none is released when the first one's flush fails; a dispatch that relied on a queued join loses with it; two separate reads of the two names can miss a session, one read can't; a check-back during a failed or stalled flush says "approved and running"; 128 settlements take 128 tries with turns, 875 without; the withheld answer's mark survives the client and can't be forged.
- **As small models,** 200,000 seeded cases each: a session outlives its stored answers, through clock resets, starts that stop half way and `clock-reset` run again; an answer never reaches anybody whose session lacks its tool, with the hour in gate time. On the steady clock it does, when the system clock steps ahead.
- **Compiled:** every type here. **Today's validator** accepts the summary's example with `dataClasses` left out and argument conditions in place of the session conditions, which are new syntax.
- **Not tested:** any code of 21C, since none exists; power loss, a real disk fault, Linux, copies in separate processes; the time 10,000 cases take; the second flush with 32 calls at once; how often a real disk passes 10 seconds; any real agent token.

## 13. Later

**Recognising copied values** (Decision 1 (a)) is planned for 2.1, with its own contract and signature: keyed fingerprints of values from labelled answers, looked for in later calls' arguments, and a rule on the receiving tool. First a detector is measured on realistic answers: how many harmless calls it stops, and how many copies it misses.

Others, not promised: conditions on scores or tool names; the reason for a hold shown to the approver; an owner's pseudonym in evidence; an asynchronous `response` phase; configurable times; detectors in a process of their own.

## 14. What the board signs

1. Decisions 1 to 3, and the twenty changes to signed text in §0.2.
2. The hook: its types, its one second, and which answers it checks (§1). 2.x may raise the other numbers of §1 to §3, never lower them.
3. Sessions: the record and its limits, when one ends, and that a mark lasts 48 hours (§2.1 to §2.3).
4. The order: which settlements have a session part, the hour, the two tables, the 10 seconds and the texts (§2.4).
5. The rulebook's labels and conditions (§3), and the four guarantees and their tests (§4).
6. Rule IDs, metrics and operator lines (§5).
7. At most one older principal key, the clock reset, `destroy()` (§6).
8. The freeze, unknown phases, suite 2, and what the identity fields mean (§7).
9. The limits stated in §2.1, §2.4, §3.1, §6.4 and §9, and that detector code runs inside the gate (§1.3).
10. The new latency cell (§10) and the build plan (§11).
