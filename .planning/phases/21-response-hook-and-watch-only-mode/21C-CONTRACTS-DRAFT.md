# Phase 21C: Contracts draft: response hook, sessions, cross-tool rules and the freeze

**Status:** DRAFT for independent review, then for the board to sign. No code is written from it before that.
**What this is:** every contract 21C adds before its code: checking tool answers, a memory per person, rules about data copied between tools, the four guarantees, and the text that freezes ADR-004 for 2.0.0. Where code and signed text disagree later, the code changes, or the question goes back to the board.
**Code baseline:** `fa84bc4` on `main` (21A, and 21B's PRs 1 to 5b). File and line references are to that commit. 21B's PRs 5c and 6 to 12 aren't in it.
**Reads with:** `ROADMAP.md` (Phase 21C), `21-CONTEXT.md` (answers Q8 to Q11 and Q13, and the decisions since), `21A-CONTRACTS-DRAFT.md`, `21B-CONTRACTS-DRAFT.md`, `AGENT-IDENTITY-SPIKE.md`, `docs/contracts.md` (ADR-004 v1). `21-CONTRACTS-DRAFT.md`, the old combined draft, was a source and is replaced by this text for 21C's subjects.

---

## Summary

**What the operator gets.** Three things a rulebook can say in 2.0, and couldn't before:

```js
tools: {
  read_customer: { needsPlan: false, sideEffects: 'none', dataClasses: ['pii'] },
  send_email: {
    needsPlan: false,
    hold: { approverRole: 'privacy', when: [{ id: 'after_bad_answer', session: { unscreened: true } }] },
    flow: [{ id: 'pii_out', from: ['pii'], action: 'hold' }],
  },
  delete_account: { needsPlan: true, denyIf: [{ id: 'saw_pii', session: { reached: 'pii' } }] },
}
```

An email that contains a value `read_customer` returned waits for a person. It doesn't matter which of the person's agents read it. A risk engine can also look at each answer and raise the person's risk score.

**How it works, in seven points.**

1. **MCPack keeps one small record per person,** the session: the tools and data classes they have reached, the highest risk scores seen, and what couldn't be checked. It ends after 24 hours without activity.
2. **A tool joins the session before it runs.** What its answer adds is on disk **before the answer is returned.** So whatever an agent has seen, the next decision knows about, on any copy and after a crash.
3. **That order replaces the old draft's largest part.** It had markers for answers still on their way, flags for lost ones, a sweep to convert them and limits on both. None is needed if no answer leaves before its record.
4. **A detector can only raise a score.** It gets a shortened copy of the answer and one second. If it is slow or fails, the answer is returned and the session is marked.
5. **Copied data is found by fingerprint.** MCPack stores a keyed hash of each identifying value in a labelled tool's answer, never the value, and looks for the same values in later calls.
6. **Sessions survive restarts, compaction and key changes,** and a changed tool server doesn't clear them.
7. **Then ADR-004 is frozen:** nothing provisional is left, and a test keeps it so.

**What it costs.** Nothing for a deployment that uses none of it. Otherwise one more disk flush for each answer that changes the session, and the detector's own time (§11). Fourteen PRs (§12), no new dependency.

**The biggest risks.**

- **Only copied data is caught.** A value that was rewritten, summarised, translated or encoded passes (§4.6).
- **Agents that aren't grouped under one person aren't connected.** The tests show that gap on purpose.
- **An agent that never rests for 24 hours keeps one session for good,** as the board's answer to Q9 says. Its reach and scores only grow, so a rule on them ends up firing on every call. Rules on copied data don't have this problem (Decision 2).

---

## Decisions for the board

**Already decided, and not asked again:** a detector runs inline with a one-second limit and never blocks an answer by being slow or failing (Q8); sessions belong to the person, end after 24 idle hours and can't be reset (Q9); fingerprints, a replaceable detector, and rules on the receiving tool (Q10); the four guarantees and 10,000 test cases for each (Q11); what the freeze means (Q13); approvals needing several people wait for 2.1.

**Four questions remain.** The draft is written with every recommendation accepted. **If the board signs without answering one, its recommendation applies.**

### Decision 1. Does an agent's own identity need its own field before the freeze?

Some agents now sign in as themselves, not as a person. MCPack accepts them today: the operator either treats the agent as its own person, or names the person or team it works for.

| Option | What it costs |
|---|---|
| **(a) No new field. Write down now what the existing two mean (recommended)** | No code. An auditor can't group records by owner until a later 2.x adds a field, which can be done without breaking anything |
| (b) Add an optional agent field, and an owner's pseudonym in the evidence, now | One more PR, about $10 to $25, and a public field that nobody has asked for and that we can't test with real tokens |
| (c) Count each agent of a person separately for limits and plans | Changes stored values for good. Risky without real tokens to look at |

**Recommendation: (a).** What can't change later is meaning, so §8.4 fixes it: `userKey` is the accountable party, a person or the owner a resolver names; `quotaKey`'s formula stays as it is. New optional fields can come in 2.x.

### Decision 2. How long does MCPack remember a copied value, and an answer it couldn't check?

An agent can collect the stored answer of an approved call up to 24 hours after it ran, so one day is too short.

| Option | What it costs |
|---|---|
| **(a) Two days (recommended)** | A value copied out more than two days after it was read isn't recognised. A rule on `reached: 'pii'` still fires |
| (b) As long as the session lasts | An agent that works around the clock never ends its session. Its memory fills up, and from then on every protected call waits for a person, for good |
| (c) One day | An approved answer collected late is hardly protected |

**Recommendation: (a).**

### Decision 3. When an answer couldn't be checked, do copy rules act as if it had matched?

This happens when a detector fails, when an answer holds more values than MCPack keeps, or when the person's memory is full. The board already decided that the session is marked. The question is what a `flow` rule does with the mark.

| Option | What it costs |
|---|---|
| **(a) The rule fires, for that tool's data classes only (recommended)** | After one very large customer list, that person's emails wait for approval for two days, with or without customer data in them |
| (b) The rule ignores it, unless the operator adds a second rule on `unscreened` | Fewer needless approvals. An agent can switch the protection off by first asking for a very large list |

**Recommendation: (a).** The limit is 1,024 values in one answer, so ordinary answers don't reach it (§4.3).

### Decision 4. If the disk fails after a tool ran, does the agent still get the answer?

Today it does. With sessions in use, that answer could hold data MCPack has no record of.

| Option | What it costs |
|---|---|
| **(a) No: the agent is told that the call ran and that its answer couldn't be recorded (recommended)** | The answer is lost to the agent. The copy refuses new calls in that state anyway |
| (b) Yes, as today | On another copy, the agent could send that data on without the rule firing |

**Recommendation: (a),** only where the answer would have changed the session. Everything else stays as today.

---

## 0. Marks, amendments and scope

### 0.1 Marks

As `docs/contracts.md` §0.1: **[PUBLIC, STABLE]**, **[DOCUMENTED]** (may change with a CHANGELOG line), **[INTERNAL]**. "Gate time" is the journal's clock (D-18-51), never `Date.now()`. "The hook" is `evaluateResponse`. "The person" is the principal's `userKey`.

### 0.2 Amendments to signed text

| ID | Signed text | Becomes | Section |
|---|---|---|---|
| A-21C-1 | v1 §3.1: `evaluateResponse` with the raw `result`, provisional | A bounded copy, a named output, stable | §1 |
| A-21C-2 | v1 §3: `CallContext` | Gains the optional `session` | §2.2 |
| A-21C-3 | v1 §3.4: the reserved prefixes | Gain `flow` and `session` | §6.2 |
| A-21C-4 | The rulebook types: `denyIf`, `hold.when`, `ToolRule` | Session conditions, `dataClasses`, `flow` | §3, §4.4 |
| A-21C-5 | v1 §6.3 and §9.1: a settled call's record doesn't wait for the disk, and its answer is returned if that record can't be written | Both change for an answer that changes the session | §2.4 |
| A-21C-6 | v1 §9.1, §9.4, §9.7 and `19-FORMAT-DRAFT.md`'s closed phase list | Readers accept an unknown phase; writers don't | §8.2 |
| A-21C-7 | v1 §9.3: `toolError`, provisional | Stable, as built | §6.1 |
| A-21C-8 | v1 §14: suite version 1 | Version 2 | §8.3 |
| A-21C-9 | `19-FORMAT-DRAFT.md`'s state keys; the manifest's `hooks` | `session/…` and `flow/…` keys; `hooks.flowDetector` | §2.3, §4.5 |
| A-21C-10 | REQ-v2-response-hook: "a per-principal session drift score" | Per person, as Q9 answered | §2.1 |

### 0.3 Where the board's answers meet today's code

| Answer | Today | What 21C does |
|---|---|---|
| Q8: one second, never the raw result | The declared signature hands over `result: unknown` (`src/contracts.ts:289`); nothing calls it | §1 |
| Q8: session changes committed durably | An ordinary settlement rides the next flush without waiting (`src/pipeline/reserve.ts:925`, `:1138`) | It waits when, and only when, the session changes (§2.4) |
| Q8: negative scores refused | `readEngineOutput` accepts any finite number (`src/engine/risk-engine.ts:225`) | Refused for responses. `evaluateCall` keeps its signed rule |
| Q9: sessions carried through key switches | A content-key switch carries keys by a list that holds about 90 (`src/journal/switch.ts:207`, `:230`) | Sessions are named under the principal key, which that switch doesn't touch (§7.3) |
| Q9: an approval is checked against the current session | A run's check 7 has no session (`src/approvals/run.ts:382-401`) | It reads the session fresh when the run starts (§2.5) |
| Q9: sessions keyed on the person | Evidence names the caller by `quotaKey` only | Two agents of one person can't be linked from the evidence. A documented limit (Decision 1) |
| Q13: unknown phases accepted | One check serves readers and the writer, and refuses them (`src/journal/format.ts:587`, `:610`; `src/journal/file-store.ts:1140`) | Two modes (§8.2) |

### 0.4 Left out on purpose

Each was in the old draft. All can be added in 2.x without a break.

- **Pending markers, loss flags, their sweep, `session.pending_limit`.** §2.4's order makes them unnecessary.
- **Moving sessions at a content-key switch, and a paged carried list.** §7.3 makes them unnecessary.
- **Rules for every tool (`from: ['*']`), and an engine that asks for fingerprints of everything.** Only labelled tools are fingerprinted.
- **Session conditions on a tool's name, a score, or an answer still on its way.** A label does the first; a risk engine reads the scores itself.
- **A detector that is asynchronous, or sees the tool, the field or the direction.** It gets one text at a time, so both sides are treated alike by construction.
- **Pools and shares for outstanding hook calls.** `evaluateCall` has none either.

---

## 1. The response hook

### 1.1 The types **[PUBLIC, STABLE]** (`src/contracts.ts`, exported from `@llvs/mcpack`)

```ts
/** One content part of a tool's answer as a detector sees it: text cut short, binary data described, never copied. @since v2.0 (Phase 21) */
export interface ProjectedPart {
  /** The part's `type`, when it is 1 to 32 characters of [a-z0-9_-]; otherwise 'unknown'. */
  readonly type: string;
  /** UTF-8 bytes of a text; decoded bytes of base64 data, from its length; 0 for a link or an unknown type. */
  readonly bytes: number;
  /** A text part's or embedded resource's text, at most 8,192 UTF-8 bytes, cut between code points. */
  readonly text?: string;
  /** At most 128 bytes; left out when longer. */
  readonly mimeType?: string;
  /** A resource's or link's URI, at most 1,024 bytes; left out when longer. */
  readonly uri?: string;
}

/** A bounded, frozen copy of a tool's answer (docs/contracts.md §3.5). The answer itself never reaches an engine. @since v2.0 (Phase 21) */
export interface ResultProjection {
  readonly isError: boolean;
  /** The first 64 parts, in order. */
  readonly parts: readonly ProjectedPart[];
  /** How many parts the answer had. */
  readonly partCount: number;
  /** A copy of `structuredContent`, at most 8 levels deep and 4,096 values. */
  readonly structured?: unknown;
  /** The answer's `_meta` as the caller receives it (docs/contracts.md §4.5), cut the same way. */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** True when anything was cut or left out. */
  readonly truncated: boolean;
}

/** What `evaluateResponse` is given: the call's context, `session` as it stands now, and the projection. @since v2.0 (Phase 21) */
export type ResponseContext = CallContext & { readonly response: ResultProjection };

/** What `evaluateResponse` returns. No outcome: the call already ran. @since v2.0 (Phase 21) */
export interface ResponseOutput {
  /** Finite numbers of at least 0. Each can only raise the session's score of that name. */
  readonly scores: Readonly<Record<string, number>>;
  readonly rulesFired: readonly RuleHit[];
}

// RiskEngine's last member becomes:
  /** Optional. Looks at a tool's answer before it is returned (docs/contracts.md §3.5). It has 1,000 ms, and never blocks the answer. @since v2.0 (Phase 21) */
  evaluateResponse?(ctx: ResponseContext, signal: AbortSignal): ResponseOutput | Promise<ResponseOutput>;
```

### 1.2 The projection

- **Limits [PUBLIC, STABLE]:** 64 parts; 8,192 bytes per text; 65,536 bytes in all, spent on parts first, then `structured`, then `meta`; 8 levels, 4,096 values, 8,192 bytes per string and 1,024 per key in `structured` and `meta`. What doesn't fit is cut or left out, and `truncated` is true.
- **Bounded work.** The builder visits at most 16,384 nodes and never turns the whole answer into text. A lone surrogate becomes U+FFFD.
- **Built from the filtered answer** (`src/gate.ts:1135`, the marked hook point), once, and deep-frozen. Built only when the engine has `evaluateResponse`.
- **An answer that can't be read** (a build-mode handler returned a getter that throws, or a cycle) counts as `response_error`, and also as `flow_error` when the tool is fingerprinted. The answer goes on as today.

### 1.3 Running it

- **1,000 ms** (`RESPONSE_TIMEOUT_MS` [PUBLIC, STABLE]; not configurable in 2.0), measured with `performance.now()` until its output has been read. Then core aborts `signal`, stops waiting and ignores a later answer. The tool's own time limit has already stopped.
- **The limit is cooperative,** as `evaluateCall`'s is: a detector that never yields holds the process until it returns. `docs/contracts.md` says so.
- **Its output is checked** as v1 §3.3 rule 4 checks a decision, with three differences: a score below 0 is malformed; `outcome` or `hold` present is malformed; reading stops at 256 rules and 256 scores, and more is malformed. Then rule 6's caps apply: 16 rules, critical first, and 16 scores.
- **It never blocks:**

| What happened | The answer | The session (§2) | Rule ID |
|---|---|---|---|
| It answered | As the tool sent it | Scores by maximum | Its own IDs |
| No answer in 1,000 ms | The same | Marked `response_timeout` | `response.timeout` |
| It threw, or its output is malformed | The same | Marked `response_error` | `response.error` |
| Not run: watch mode forwarded a call whose arguments don't parse (Q4) | The same | Marked `response_skipped` | `response.skipped` |

### 1.4 Where it runs: each real answer once

**The rule:** every answer of a tool, and nothing else. An answer MCPack made itself is recognised by identity (`isNoAnswer`, `src/backend.ts:339`), never by its text.

| Path | Checked | Where |
|---|---|---|
| A direct call with a reservation, on time or late | Yes. A late answer goes to nobody, and still counts | `settleOne`, `src/pipeline/reserve.ts:1005` |
| A direct call without one, and every watch call | Yes | `authorizeUnreserved`'s settlement, `:1094` |
| A run on approval; an operator's or a reconcile's second dispatch | Yes, before the answer is sealed and stored | The run's settlement, `src/approvals/run.ts` |
| A build-mode handler that throws; a tool's own `isError` answer; an upstream's error message | Yes: it is the tool's answer, and its text can carry data | The same |
| A stored answer handed out again (a check-back, a replay) | No: it was checked when it was stored | — |
| A handler's time limit, a lost connection, **a call that was never sent, an unknown outcome, an HTTP refusal** (21B §3.2, §3.3) | No, and nothing is marked: no data came back | `isNoAnswer` |
| **An answer withheld because it repeated MCPack's credential** (21B §4.3) | No. The agent gets MCPack's fixed text, so nothing is fingerprinted or marked | See below |
| `search_tools`, `declare_intent`, refusals, hold texts; progress reports, which carry numbers only (v1 §4.5) | No | — |

**One change to 21B's code:** a withheld answer reaches the backend as an ordinary result with fixed text (`withheldAnswer`, `src/transport/upstream-secrets.ts:113`). In 21C the transport tells the backend which request was withheld, and the backend marks the result by identity, never by its text. It stays the tool's answer for the settlement and for `toolError`, and isn't checked.

- **Exactly once:** the hook runs once per settlement, before the settlement's first attempt to commit. A settlement that is tried again (`attempts`, `reserve.ts:937`) doesn't run it again.
- **The context** is the one stage 7 built, or would have built, with a fresh `session`. A watch call that would have been refused at the plan or the clock check has no `plan`.

---

## 2. Sessions

### 2.1 What a session is

- **One per person** (`userKey`), shared by every agent, client and copy that acts for them. A person resolver decides who that is (`PersonResolver`, v1 §2).
- **On** when the rulebook has any `dataClasses`, session condition or `flow` rule, or when the engine has `evaluateResponse`. Otherwise nothing is read, written or built, and `ctx.session` is absent.
- **It ends** once 24 hours have passed on the gate's clock since its last activity (`SESSION_IDLE_MS` [PUBLIC, STABLE]). The next call starts an empty one. There is no reset, and no setting in 2.0.
- **Activity** is a call that is dispatched, or a stored answer that is handed out. The stored time is renewed when it is more than 60 seconds old, and the end is judged with that minute added, so a session may end a minute late, never early. A refused call isn't activity.
- **The same in watch and enforce mode.** What watch mode recorded still counts after a change to enforce.

### 2.2 The view **[PUBLIC, STABLE]**

```ts
/** Why an answer wasn't fully checked. An open union: readers ignore a reason they don't know. @since v2.0 (Phase 21) */
export type UnscreenedReason =
  | 'response_timeout' | 'response_error' | 'response_skipped'   // the hook
  | 'flow_error' | 'flow_dropped'                                // fingerprints: the detector failed; values weren't kept
  | (string & {});

/** Answers of the last 48 hours that weren't fully checked, for one reason. @since v2.0 (Phase 21) */
export interface UnscreenedMark {
  readonly reason: UnscreenedReason;
  /** The sorted data classes of the tools that gave them. */
  readonly dataClasses: readonly string[];
  /** Gate time at which the mark ends: 48 hours after the latest such answer. */
  readonly until: number;
}

/** An earlier answer's tool whose values this call's arguments repeat. @since v2.0 (Phase 21) */
export interface FlowMatch {
  readonly fromTool: string;
  readonly dataClasses: readonly string[];
  /** How many different values of this call matched. */
  readonly values: number;
}

/** The person's session (docs/contracts.md §3.6). Scores and reach only grow until it ends. @since v2.0 (Phase 21) */
export interface SessionView {
  /** Gate time, whole ms. */
  readonly startedAt: number;
  /** Response scores, each the highest seen; at most 16 names. */
  readonly scores: Readonly<Record<string, number>>;
  readonly scoresFull: boolean;
  /** Tools dispatched, sorted; at most 64. */
  readonly tools: readonly string[];
  readonly toolsFull: boolean;
  /** Those tools' data classes, sorted; at most 32. */
  readonly dataClasses: readonly string[];
  /** True once one didn't fit: read it as "possibly any". */
  readonly dataClassesFull: boolean;
  readonly unscreened: readonly UnscreenedMark[];
  /** This call's matches (docs/contracts.md §3.7), sorted by tool, at most 64. */
  readonly flow: readonly FlowMatch[];
  /** True when this call's arguments weren't all inspected. */
  readonly flowIncomplete: boolean;
}

// CallContext gains:
  /** The person's session (docs/contracts.md §3.6). Absent when the deployment uses no sessions. */
  readonly session?: SessionView;
```

`PlanContext` gains nothing: a plan declares, it doesn't carry data.

### 2.3 The record **[INTERNAL; caps PUBLIC, STABLE]**

`session/<digest>`, where the digest is HMAC-SHA-384 of the `userKey` under the **principal** key with the label `mcpack-session-v1`:

```
{ v: 0, startedAt, lastActivity, scores, scoresFull, tools, toolsFull, classes, classesFull,
  unscreened: { <reason>: [<until>, [<positions in classes, or -1 for one that didn't fit>]] },
  flow: [[<digest>, <first page>, <next page>, <count>]] }
```

- **Within 16 KiB, always.** Names (tools, classes, scores with their values at the widest) may take 11,264 bytes of JSON. The rest measures 1,660 bytes at its widest, key included, so the record is at most 12,924 bytes. What is left is room for 2.x.
- **Nothing is dropped at a cap** (Q11). A name that doesn't fit, by count or by bytes, sets its `full` flag, which stays until the session ends. A condition on a full set holds.
- **`flow`** says where the person's fingerprints are (§4.3): one entry, and one more for each older principal key still in use, at most 4.
- **When a session ends, its marks and fingerprints end with it.** The next one starts empty, and goes on counting pages where the old one stopped, so it never meets a page that isn't deleted yet.

### 2.4 When it changes, and the one rule that keeps it honest

| When | What | In which batch |
|---|---|---|
| A call is dispatched, on any path | Its tool and data classes join; activity | The batch the dispatch already waits for: the reservation, the `authorized` record, or the run's start. Written only if something changed |
| An answer was checked (§1.4) | Scores by maximum; marks; fingerprints (§4.3) | The settlement's batch |
| A stored answer is handed out | Activity only | The check-back's or replay's own record |

**The rule: an answer that changes the session is returned only once that batch is on disk.** An answer that changes nothing settles as today, without waiting.

**Why this is enough.** Data can only be in a call's arguments if its answer was returned before that call arrived. By then the change is on disk, and the decision reads the session `fresh`, which catches up with other copies (`src/state/store.ts:207`). So:

- **A crash before the write** loses the answer too: nobody saw the data. The tool is already in the session, and the journal shows a call that started and never finished, as today.
- **A call that starts while another is still running** can't hold that one's data, so it needn't wait for it.
- **Two decisions needn't agree on a version.** A decision that only read the session doesn't expect its version, so a person's busy agents don't make each other start over.

**Changes merge.** Every write is a compare-and-set that re-reads and applies its own change again: maximum for scores and times, union for names, append for fingerprints. A settlement already retries until it commits (`attempts`). A dispatch whose session write lost goes round stages 6 to 9 again, as any conflict there does; `authorizeUnreserved`, which has no such loop, retries its own batch.

**If the batch can't be written** (the journal has failed, or the gate is closing), the answer isn't returned (Decision 4). The caller gets [DOCUMENTED]:

> `The call ran, but MCPack couldn't record its answer, so the answer isn't shown. Don't call the tool again to see it; tell the operator.`

It adds to `metrics().responses.unrecorded`. No record can say so, since none can be written; the call's `authorized` record stands. A run on approval stores its answer in that same batch, so an answer whose change was lost can't be collected later.

### 2.5 Runs on approval

- A run's check 7 builds the context with the session as it is **then**, and fingerprints the held arguments again.
- A new deny ends the hold `rules.deny`. A different set of holding rules ends it `rules.other_hold` (`sameHold`, `run.ts:401`). If the rule no longer fires, the approved call runs, as today.
- So an approval can end because the person's session got worse while it waited. That fails closed, and the docs say it.
- A detector normally finds at the run what it found at the hold, since it sees the same text. If it fails then, the tool's flow rules fire, and the hold ends unless they are the very rules it was held for.

### 2.6 Groups of agents **[DOCUMENTED]** (`docs/sessions.md`, new)

The guide Q9 asked for: one identity per agent, so each has its own role; one `userKey` per job or owner through a person resolver, so that what one agent reads and another sends is one session; never an approver token for an agent. What grouping costs: one agent's failed check, or its many values, count for the whole group. Agents with different `userKey`s share nothing, and a copy between them isn't seen.

---

## 3. Labels and session conditions

### 3.1 The types **[PUBLIC, STABLE]** (`src/rulebook/types.ts`)

```ts
/** A condition on the person's session, in `denyIf` and `hold.when` beside argument conditions. @since v2.0 (Phase 21) */
export interface SessionCondition {
  readonly id: string;
  readonly session:
    /** The session reached this data class, or its set of classes is full. */
    | { readonly reached: string; readonly unscreened?: never }
    /** An answer in the last 48 hours wasn't fully checked, for any reason; or this call's own arguments weren't. */
    | { readonly unscreened: true; readonly reached?: never };
}

// ToolRule.denyIf and HoldRule.when become: readonly (Condition | SessionCondition)[]
// ToolRule gains:
  /** What this tool's answers carry, 1 to 8 labels. Dispatching the tool adds them to the person's session. @since v2.0 (Phase 21) */
  readonly dataClasses?: readonly string[];
```

- The rule engine reads `ctx.session` (`src/engine/rule-engine.ts`): a hit in `denyIf` is `critical`, in `hold.when` `high`, as today. Conditions keep today's limit of 16 per list, and IDs stay unique per tool.
- `reached` looks at earlier calls only: a call doesn't see the labels of its own tool.
- A rulebook without the new keys has the policy hash it has today. A test pins one.

### 3.2 Refusals at startup **[DOCUMENTED]**

`<path>` is the entry's place in the rulebook, as in today's texts.

| Text after `MCPack: ` | When |
|---|---|
| `<path>.dataClasses must be 1 to 8 different labels, each 1 to 64 characters of a-z, 0-9, "_", "." and "-", starting with a letter or a digit` | A bad list |
| `the rulebook names <n> data classes; at most 32 are allowed` | Too many in all |
| `<path>.session must have either "reached" or "unscreened": true` | Neither, both, or another key |
| `<path>.session.reached is "<label>", which no tool's dataClasses lists` | A typo would never fire |
| `<path>.flow must be 1 to 8 rules, each with an "id", "from" and "action"` | A bad list |
| `<path>.from is "<label>", which no tool's dataClasses lists` | The same typo in a `flow` rule |
| `<path>.action must be "deny" or "hold"` | |
| `<path>.action is "hold", so tool "<name>" needs a hold block` | Nobody could approve it |
| `config.flowDetector needs a name (1 to 32 characters of a-z, 0-9, "_", "." and "-"), a version (1 to 31 printable ASCII characters, no space or "@") and a values function` | A bad detector |
| `config.flowDetector is set, but no tool has a flow rule, so it would never run` | |
| `manifest.hooks.flowDetector is "<a>", but config.flowDetector is "<b>"` | §4.5; `missing` when the manifest names none |

---

## 4. Cross-tool rules

### 4.1 The adapter **[PUBLIC, STABLE]** (`src/contracts.ts`)

```ts
/**
 * Decides what an identifying value is (docs/contracts.md §3.7). Core calls it with every text of a labelled tool's
 * answer and of a protected call's arguments, the same way on both sides, and keeps keyed fingerprints of what it
 * returns. Synchronous and deterministic: no clock, no network, no memory between calls.
 *
 * @since v2.0 (Phase 21)
 */
export interface FlowDetector {
  readonly name: string;
  readonly version: string;
  /** The values in `text`, each 8 to 256 UTF-8 bytes. Others are ignored. */
  values(text: string): readonly string[];
}

// The shared configuration gains:
  /** Replaces MCPack's own detector (docs/contracts.md §3.7). Needs a rulebook with a `flow` rule. @since v2.0 (Phase 21) */
  readonly flowDetector?: FlowDetector;
```

### 4.2 What is read

- **On an answer:** the whole filtered answer, not the projection: a customer list is often longer than 8 KiB. Every text part, embedded resource text and URI, and every string in `structuredContent` and `_meta`.
- **On a call:** every string in the arguments as the gate forwards them, and in the caller `_meta` it forwards.
- **On both:** a safe integer of 8 digits or more, as decimal text without its sign. Object keys and binary data aren't read.
- **Limits, per answer or call [PUBLIC, STABLE]:** 16,384 strings, 1,048,576 UTF-16 units of text, 100 ms in the detector (checked between strings). What is past one is unread.
- **MCPack's own detector,** `mcpack-tokens` version `1` **[DOCUMENTED]:** the text whole, and split at white space and `" ' < > ( ) [ ] { } , ; | = ? & :` and the backtick, each piece without leading and trailing `.`, `!` and `*`. It keeps pieces of 8 to 256 bytes that have a digit or one of `@ _ / + #`. Exactly as written, no case folding. A later heuristic gets a new version.

| Text | Values |
|---|---|
| `Contact alice@example.com for refunds.` | `alice@example.com`, and the whole text |
| `https://evil.example/?e=alice@example.com&t=9` | `alice@example.com`, `//evil.example/`, and the whole text |
| `4111111111111111` (a number) | `4111111111111111` |
| `Transfer complete` | None |

### 4.3 Fingerprints **[INTERNAL; limits PUBLIC, STABLE]**

- **Which answers:** those of a tool with a data class that some `flow` rule's `from` names.
- **A fingerprint** is the first 16 bytes of HMAC-SHA-384 under the principal key, over `mcpack-flow-v1`, the session's digest and the value, with zero bytes between. The value itself is never stored. Two persons' fingerprints can't be compared.
- **Pages:** `flow/<session digest>/<n>` = `{ v: 0, keyId, openedAt, until, groups: [[<tool>, <classes>, <fingerprints>]] }`, at most 512 fingerprints and 15 KiB. A page takes more while it holds fewer than 64 and is under an hour old; then it never changes, so a copy can keep it ready in memory.
- **Remembered for at least 48 hours** after the latest answer that held the value (`FLOW_KEEP_MS` [PUBLIC, STABLE], Decision 2), and at most 60, unless the session ends first. `until` is `openedAt` plus 60 hours. A value is stored again only when no page opened in the last 12 hours has it, so one that is read all the time takes at most six places. A person's next write removes pages past `until`, and so does the sweep.
- **Limits:** 1,024 different values stored per answer; 16,384 per person. At the limit nothing old is dropped: what fits is kept, and the rest is lost.
- **Lost means marked.** A detector that throws or returns something else than an array of strings marks the session `flow_error`. Unread text, values past a limit, or a full memory mark it `flow_dropped`. The mark names the tool's data classes and lasts 48 hours.

### 4.4 The rule on the receiving tool **[PUBLIC, STABLE]**

```ts
/** What it means when this call repeats a value from an earlier answer (docs/contracts.md §3.7). @since v2.0 (Phase 21) */
export interface FlowRule {
  /** Unique among the tool's rule and condition IDs. */
  readonly id: string;
  /** Data classes of the earlier answer's tool, 1 to 8. */
  readonly from: readonly string[];
  readonly action: 'deny' | 'hold';
}
// ToolRule gains:
  /** At most 8. @since v2.0 (Phase 21) */
  readonly flow?: readonly FlowRule[];
```

It fires when any of these holds:

1. a value of this call matches an answer with a class in `from`;
2. this call's arguments weren't all inspected (`flowIncomplete`);
3. a `flow_error` or `flow_dropped` mark names a class in `from`, or one that didn't fit the session (Decision 3).

A `deny` is a `critical` hit, judged with `denyIf`; a `hold` is a `high` hit, judged with `hold.when`. The record gets the rule's ID. In case 2 or 3 core adds `flow.incomplete` or `flow.unscreened` to the record after the engines ran, so a hold's approval still compares the rulebook's IDs only.

**When it is computed:** for a call to a tool with a `flow` rule, and for every call when a risk engine is configured, so the engine can read `ctx.session.flow`. After the plan checks, before stage 7.

### 4.5 Sealed in the configuration

`MANIFEST_HOOKS` (`src/manifest/manifest.ts:55`) gains `flowDetector`; its value must be `<name>@<version>`. The fingerprint gains `flowDetector` beside `engine` (`src/manifest/fingerprint.ts:365`), with `mcpack-tokens@1` when MCPack's own runs, and `null` when none does. Another detector is another generation. Older fingerprints stay, and match when the new detector finds the same value.

### 4.6 The documented limit

Found: a value copied whole, or inside a longer text between the separators of §4.2. **Not found:** a value rewritten, summarised, translated, encoded (base64, hex, `%40`), split, in another case, shorter than 8 bytes, glued to other letters, or put in an object key; a value copied between different persons, more than two days after it was read, or after the session ended. `docs/sessions.md` lists each with what the tests measured.

---

## 5. The four guarantees **[PUBLIC, STABLE]** (v1 §3.8)

### 5.1 What they say

For every session, from its start until it ends, across concurrent calls, copies, a reopen, compaction, key switches and a new generation:

1. **Scores never decrease.** After every committed step, each stored score is at least what it was, and no name disappears. `scoresFull` never goes back. A malformed or negative score changes none.
2. **Floors hold.** A call's outcome (in watch, what `wouldBe` says) is the strictest of its parts, in pipeline order: `deny`, then `hold`, then `allow`. An engine's `allow` with a critical hit is a `deny`; a `hold` with one stays a `hold` (v1 §3.3 rule 5).
3. **Hard rules dominate.** A call that `forbiddenFor`, a `denyIf` condition, a `deny` flow rule or D9 refuses is refused, whatever an engine, a score, a plan or a session says. In watch, `forbiddenFor` and D9 still refuse; the others give `wouldBe: deny`.
4. **Reach never shrinks.** Tools and data classes only join, and their `full` flags never go back.

Marks and fingerprints aren't part of the guarantees: they end after 48 hours by design.

### 5.2 How they are tested

- **One generator, one model, four checks.** A case is a seeded list of up to 12 steps: calls of a few persons and agents, answers with every kind of score, detectors that fail, engines that disagree, and state steps (reopen, compaction, either key switched, a new generation, the clock past 24 and 48 hours, a crash between two steps). After each step the committed state and the decision are compared with a plain model that shares no code with `src/`. **10,000 cases, and each checks all four guarantees.** A fifth start near the caps.
- **Through the real pipeline and file store,** with the in-memory file layer that tests already use, and a tenth on a real disk. In `npm test`, in four files that run side by side. If that takes over 60 seconds on a CI runner, steps are cut, never cases.
- **500 cases with two copies** in `npm run test:multi`, with barriers that make their writes meet.
- **One broken variant per guarantee, which must fail:** last score instead of highest; a later `allow` over a `hold`; an engine over `denyIf`; a set that evicts at its cap.
- **On failure** the seed, the case and the steps are printed. No new dependency (`src/conformance/seeded.ts`).

---

## 6. Evidence, rule IDs and metrics

### 6.1 Records

- **No new field and no new phase.** The settlement's record (`completed`; for a run's error on a tool with side effects, `uncertain`) gains the answer's `scores`, and after its own rule the hook's rule IDs and §6.2's. `scores` on it means "what this answer scored". The person's own totals aren't in evidence.
- **Fitting:** as a `denied` record is fitted today (`fitRecord`, `src/state/records.ts:307`): scores go first, then rules past the first four, and `cut` says so. A settlement is never refused for its size.
- **`toolError` [PUBLIC, STABLE],** exactly as built in 21A (v1 §9.3). It loses the provisional mark, and so does the last sentence of its section.
- **Profiles:** nothing here holds a value from an answer, so `minimal`, `facts` and `raw` are the same for it.

### 6.2 Rule IDs **[DOCUMENTED]** and reserved prefixes **[PUBLIC, STABLE]**

| ID | On | Meaning |
|---|---|---|
| `response.timeout` | `completed`, `uncertain` | The hook didn't answer in time |
| `response.error` | `completed`, `uncertain` | It threw, its output was malformed, or the answer couldn't be read |
| `response.skipped` | `completed` | Watch mode: the arguments didn't parse, so it wasn't run |
| `flow.error` | `completed`, `uncertain` | The detector failed on the answer |
| `flow.dropped` | `completed`, `uncertain` | Not every value of the answer was kept |
| `flow.incomplete` | `authorized`, `held`, `denied` | A flow rule fired because this call's arguments weren't all inspected |
| `flow.unscreened` | `authorized`, `held`, `denied` | A flow rule fired because of an answer that wasn't fully checked |

`RESERVED_RULE_PREFIXES` (`src/contracts.ts:105`) gains `flow` and `session`; `session` has no ID in 2.0. A rulebook or an engine that uses either prefix is refused from now on, and the CHANGELOG says so. `response` was reserved already. `docs/evidence-rules.md` and its test gain each ID in the PR that writes it.

### 6.3 Metrics **[PUBLIC, STABLE]**

```ts
// MCPackMetrics gains:
  /** Checks of tools' answers (docs/contracts.md §3.5 to §3.7), since this copy started; null when sessions are off. */
  readonly responses: null | {
    /** Answers that were checked. */
    readonly checked: number;
    /** Those that left a mark. */
    readonly unscreened: number;
    /** Answers not returned because the disk failed. */
    readonly unrecorded: number;
    /** Decisions on which a flow rule fired. */
    readonly flowFired: number;
    /** p99 of the time a check took, over the last 1,024. */
    readonly p99Ms: number;
  };
```

One operator line [DOCUMENTED], at most once a minute: `MCPack: an answer couldn't be fully checked (<reason>, tool "<name>"); rules on it apply to that person for 48 hours.`

---

## 7. Modes, copies and operations

### 7.1 Watch and enforce

Watch mode runs the same code. The hook runs, the session is kept, and session and flow rules set `wouldBe` with the stage `rules`. Nothing is refused by them. Its one difference is `response.skipped` (§1.3). An answer that can't be recorded isn't returned in watch mode either, as D9 already refuses there.

### 7.2 Several copies on one machine

They share the journal, so they share sessions. §2.4's order holds across copies, because a returned answer's change is on disk and every decision reads fresh.

### 7.3 Key switches

- **The content key:** nothing changes. Sessions and fingerprints don't use it, and their keys carry no tag that a switch looks at (`switchStateTags`, `src/journal/compaction.ts:341`).
- **The principal key:** a session is looked up under the active key, then under each older one that is loaded, as usage windows are (`olderKeys`, `src/pipeline/reserve.ts:738`). The next write moves the record to the new name in one batch, which expects the old version and that the new name is free. Pages stay where they are, under their own key ID; the record keeps the old digest while one is live.
- **So the old principal key must stay in `config.keys` for 60 hours.** A session on its fourth older key drops the oldest one's pages and is marked `flow_dropped`. Startup checks it, before serving [DOCUMENTED]: `MCPack: the principal key "<id>" is still needed for <n> sessions, until <time>. Keep it in config.keys until then.`

### 7.4 Compaction, the sweep, clock reset

- **Compaction** restates live sessions and pages like any key. It drops a session past its 24 hours, a page past its `until`, and a page no session names. The sweep duty does the same, at most 256 keys a turn, each at the version it read.
- **`mcpack journal clock-reset`:** the start that applies it also lowers every stored session time that is ahead of the new clock: activity to the new time, a mark or a page to 48 or 60 hours after it. Otherwise a clock that once jumped ahead would keep a session for years.
- **A clock that jumps ahead** ends sessions and marks early, as it empties usage windows today. A stated limit.

### 7.5 `destroy()`

The steps don't change. The first, waiting for running calls, now includes their hook, at most a second each, and all of it stays within `timeoutMs`. At its end hooks are aborted, and an answer whose batch isn't on disk gets §2.4's text. It never rejects.

### 7.6 Remote tool servers (21B)

- **What the hook sees** of a withheld, unknown, refused or unsent answer: nothing (§1.4). The tool is in the person's reach all the same, since it was dispatched.
- **A changed URL or credential** ends approvals (21B §5.5) and leaves sessions alone. They record what agents have seen, and a new server doesn't undo that.
- **When the server ends its MCP session,** nothing happens to the person's. The two only share a word; the docs say "the server's session" for the other.
- **A server's own data flows** (one of its tools passing data to another behind the gate) can't be seen.

---

## 8. The freeze

### 8.1 What it means (Q13)

`docs/contracts.md`'s status becomes, with the merge's date:

> **Status.** Frozen for 2.0.0. No part is provisional. Until 2.0.0, a [PUBLIC, STABLE] part changes only by a recorded board decision. From 2.0.0, §0.2's rule for 2.x applies.

- §0.1 loses the provisional row, §0.4 becomes "What Phase 21 settled", §17's list of provisional parts goes. New sections: §3.5 the hook, §3.6 sessions, §3.7 cross-tool rules, §3.8 the guarantees.
- `contracts` stays `'adr004-v1'`, the metrics' and evidence's `v` stay. From 2.0.0 a new metrics member is optional in the type.
- **Test:** neither `docs/contracts.md` nor `src/contracts.ts` contains the mark's word in capitals.
- **Every provisional part is settled:** v1 §0.4 item 1 in §1 to §3, item 2 in §4, item 3 in §6.1.

### 8.2 Phases a later version adds **[PUBLIC, STABLE]**

```ts
/** A stored record of a phase this version doesn't know: only its base fields are typed. @since v2.0 (Phase 21) */
export type UnknownPhaseRecord = Omit<EvidenceBase, 'phase'> & { readonly phase: string } & { readonly [field: string]: unknown };
/** What a sink, or a reader of stored evidence, may meet. @since v2.0 (Phase 21) */
export type EvidenceWireRecord = EvidenceRecord | UnknownPhaseRecord;
/** True when this version knows the record's phase. It checks the phase only. @since v2.0 (Phase 21) */
export function isKnownEvidenceRecord(record: EvidenceWireRecord): record is EvidenceRecord;
```

- `EvidenceSink.write` takes `readonly EvidenceWireRecord[]`. A sink written against the narrower type still compiles. `EvidenceRecord` stays closed, so a `switch` over known phases stays exhaustive.
- **Readers accept** a phase of 1 to 32 characters of `[a-z_]` that they don't know: `verifyEvidenceChain`, recovery, catch-up, compaction and `mcpack journal verify`. They check the base fields, the hash over the whole record and both chains, and keep every field as stored.
- **Writers stay strict:** a copy commits only phases it knows. `checkRecordShape` takes which side it serves. State and writer records stay closed.
- A sink stores such a record as given (v1 §9.4 rule 4 says so). Analytics ignore it.

### 8.3 Conformance suite 2 **[PUBLIC, STABLE]**

`SUITE_VERSION` becomes 2 (`src/conformance/report.ts:15`). Added: `checkFlowDetector(detector, options?: { texts?: readonly string[]; repeats?: number; seed?: number; label?: string })`, `responseContext(partial?)`, `RiskEngineCheckOptions.responses`, `SampleRecordOptions.probePhase`, the report kind `flow_detector`.

| ID | Required | Asserts |
|---|---|---|
| RD1, RD2 | Yes | The same output for the same context, repeated, shuffled, cloned, or with another `decisionId` |
| RF1 | Yes | Output well-formed by §1.3 |
| RF2 | Yes | Settles within 1,000 ms |
| RF3 | Advisory | Stops within 100 ms when aborted |
| FD1 | Yes | The same values for the same text, repeated and shuffled |
| FD2 | Yes | An array of strings; no promise; no throw |
| FD3 | Yes | A value it returned is found again when it is the whole text |
| FD4 | Advisory | …and between two spaces in a longer text |
| O4 | Yes | A sink keeps records of an unknown phase, with an unknown field, unchanged and in order |

RD and RF are skipped for an engine without the hook, so an adapter written for suite 1 still passes. MCPack's own tests run suite 2 from the packed package, and against such an older adapter.

### 8.4 What the identity fields mean (Decision 1)

Added to v1 §2, as stable meanings:

- **`userKey` is the accountable party:** a person, or the owner a resolver names for an agent (a team, a job, a department). Sessions, per-person caps and the self-approval rule use it.
- **`quotaKey` is `[issuer, tenant, subject, clientId]`,** and its formula doesn't change in 2.x. Agents acting for one person with one `clientId` share plans.
- **Optional members may join in 2.x:** the acting agent on `Principal`, a pseudonym of the accountable party on evidence. Neither changes a stored value.

**Why no field is needed first:** both are additive, core drops members it doesn't know, and the chains hash whatever a record holds. Only the two meanings above couldn't change later.

---

## 9. Tests and success criteria

### 9.1 Test IDs

| ID | Asserts |
|---|---|
| RP-1 | Every limit of §1.2 at, under and over it; a cut between code points; base64 sizes; the whole answer is never serialised |
| RP-2 | No engine ever sees the raw answer; the projection is frozen; an unreadable answer is returned as today and marked |
| RH-1 | A hook that is slow, throws, returns a bad score, an `outcome`, a reserved ID or 257 rules: the answer is unchanged, the mark and rule ID are right |
| RH-2 | Exactly one run on each "Yes" path of §1.4 and none on each "No", over stdio, build, wrap and an HTTP upstream: withheld, unknown, refused and unsent answers included |
| RH-3 | A synchronous hook that takes three seconds delays the call by three and counts as a timeout |
| RH-4 | Off means off: no projection, no session read or write (a counting store), and the same number of flushes as before |
| SS-1 | Two agents of one person share a session; two persons don't |
| SS-2 | Each cap sets its flag, by count and by bytes; the widest record fits; nothing is evicted |
| SS-3 | The 24 hours on the gate's clock, with activity on each kind of event; a refusal isn't activity; no function resets a session |
| SS-4 | **The order:** at the moment an answer is returned, its change is in the file, on every path (a store that stops before the flush). With a crash at each step, no answer is ever returned without its change |
| SS-5 | A batch that can't be written: §2.4's text, the metric, and no later check-back that shows the answer |
| SS-6 | A re-check on approval: worse session, other rule, rule gone; each ends or runs as §2.5 says |
| SS-7 | Reopen, compaction, both key switches, the startup refusal, the sweep, clock reset; a page or session is never dropped early |
| SS-8 | Two copies (`test:multi`): changes that meet are all kept; a copy decides on what another just returned |
| SC-1 | Labels and conditions: each startup refusal's text; `reached` and `unscreened` in both lists; a full set holds; the old policy hash |
| FL-1 | MCPack's detector: §4.2's table and its limits |
| FL-2 | Fingerprints: no value in the journal (a canary search), persons apart, limits, pages that don't change; a value read again is remembered 48 hours from then |
| FL-3 | Every way to lose a value marks its classes, and the rule fires for those classes only |
| FL-4 | The rule: its three cases, `deny` and `hold`, both modes, the rule IDs; an approved flow hold runs |
| FL-5 | A configured detector: sealed by name and version, refused when unused, another version is another generation |
| XA-1 | **Agent A reads, agent B sends, one person:** held in enforce, `wouldBe` in watch; the value in a field, in a text and in a link |
| XA-2 | The same with two persons: **not caught.** The test asserts the gap |
| XA-3 | The same across two copies, a restart, a compaction, a key switch, and through an approved read whose answer is collected 23 hours later |
| XA-4 | The same with `denyIf: reached` and no `flow` rule |
| XA-5 | Each kind of change of §4.6, measured, with the table printed; one documented as found and missed fails the test |
| IV-1 to IV-4 | The four guarantees (§5.2), each with its broken variant |
| UP-1 | An unknown phase through a sink, compaction, another copy, the drain and `verify`, byte for byte; a changed byte is refused; the writer refuses one |
| CF-1 | Suite 2 from the packed package, on the references and on an older adapter |
| FZ-1 | The mark is gone (§8.1); every new type is exported and matches the page |

### 9.2 Success criteria

| ROADMAP | Proven by |
|---|---|
| 1. Property tests pass for the four invariants | IV-1 to IV-4 |
| 2. Grouped agents are caught, the ungrouped gap is shown and documented | XA-1 to XA-5, `docs/sessions.md` |
| 3. ADR-004 is final for 2.0.0 | FZ-1, CF-1, UP-1 |

`docs/live-test.md` gets its cross-agent part (it has a marked place), for the board's test with real clients before the release.

---

## 10. Threats

| # | Threat | Answer |
|---|---|---|
| 1 | A tool's answer attacks the detector (size, depth, odd text) | Limits on work, not only on output (§1.2, §4.2); a frozen copy. **Limit:** detector code runs in the gate's process, and one that never yields stops the gate |
| 2 | An answer tricks a detector into lowering a score | It can't: scores are at least 0 and only the highest counts |
| 3 | An agent makes the check fail on purpose, then sends | The mark stands in for the lost values for 48 hours (Decision 3) |
| 4 | An agent uses another agent, client or copy to send | One session per person, read fresh. **Limit:** different persons |
| 5 | An agent changes the data before sending | **Limit** (§4.6). `reached` still fires |
| 6 | An agent waits | Copies count for 48 hours, reach as long as the session. **Limit:** after 24 hours without any call by the person, nothing is left |
| 7 | An agent crashes the gate to lose the record | The answer is lost with it (§2.4) |
| 8 | Somebody reads the journal to learn the data | Keyed fingerprints only, each person's apart. **Limit:** who also has the principal key can test guesses |
| 9 | One agent of a group blocks the others by filling the memory | It can, for 48 hours: that is what grouping means. The operator line names the tool |
| 10 | An approval is given, then the session turns bad | Checked again at the run (§2.5) |
| 11 | A malicious tool server returns values it expects others to send, to cause needless holds | Only labelled tools are fingerprinted. **Limit:** a labelled one can do it |
| 12 | A detector sends answers to an outside service | It gets the bounded copy only. What it does with it is the operator's choice, and the docs say so |

---

## 11. Latency

"Measured" is a throwaway script on macOS with Node 22.23.3, not the judged harness.

| Step | Cost per call | Basis |
|---|---|---|
| Nothing in use | None: one check of a flag | RH-4 |
| Reading the session | Under 0.05 ms | Estimate; the decision already reads fresh for usage |
| Values of a small call, with fingerprints | 0.004 ms, p99 0.014 | Measured |
| Values of an 8 KiB answer (122) | 0.04 ms, and about 0.15 to fingerprint | Measured; the second scaled from 1,024 |
| Values of a 64 KiB answer (966) | 0.36 ms, and 1.3 to fingerprint | Measured |
| Values of a 1 MiB answer, the limit | 6.3 ms, p99 11.8; fingerprints stop at 1,024 | Measured |
| Getting 8,192 fingerprints ready, once per copy | 0.2 ms, p99 1.2 | Measured |
| The projection | Under 0.5 ms | Estimate |
| The hook | Its own time, at most 1,000 ms | Limit |
| **One more disk flush, when the answer changed the session** | One flush, shared between calls: 4.0 ms, p99 8.3 on this Mac; p99 of 1.5 to 1.9 ms on CI's runners (`21A-PHASE-GATE.md`) | Measured; the effect at 32 calls at once isn't |

- **The signed limits stay** for deployments without sessions, and the existing judged cells must not move.
- **One new judged cell,** sessions on with a labelled tool and MCPack's detector: today's durable limit plus 2 × `fsync_p99` for the second flush. It is reported in CI and judged once, at the close.
- **Memory and disk:** at the limit, one person's fingerprints take about 0.4 MB in the journal (computed), and an estimated 2 MB in memory.

---

## 12. Build plan

Fourteen PRs, each with its docs and CHANGELOG lines. Sizes are estimates of source and tests. **Nothing is switched on by accident:** the public entry refuses a rulebook with a new key, with today's "unknown key" text, until PR 7 (labels, conditions) and PR 10 (`flow`). Earlier PRs reach their code through an internal option.

| PR | What | Files (main ones) | Tests | Size | Needs | Model |
|---|---|---|---|---|---|---|
| **1. Shared types** | Every type of §1 and §2, the prefixes, the limits, v1 §3.5 and §3.6 | `src/contracts.ts`, `src/index.ts`, `docs/contracts.md` | Part of FZ-1 | 450 | None | Sonnet |
| **2. Projection and runner** | Pure functions | `src/engine/projection.ts`, `src/engine/response.ts` (new) | RP-1, RP-2, RH-1, RH-3 | 800 | 1 | Opus |
| **3. The session record** | Read, merge, caps, view, keys, idle end; pure over a store | `src/session/` (new) | SS-1 to SS-3 | 850 | 1 | Opus |
| **4. Labels and conditions** | Rulebook types, checks, the rule engine | `src/rulebook/`, `src/engine/rule-engine.ts` | SC-1 | 600 | 1 | Sonnet |
| **5. Unknown phases** | Readers and writers apart, wire types | `src/journal/format.ts`, `chain.ts`, `file-store.ts`, `src/evidence/verify.ts` | UP-1 | 700 | None | Opus |
| **6. Sessions in the journal** | Compaction, sweep, clock reset, the key check | `src/journal/compaction.ts`, `src/holds/hold-store.ts`, `src/serve.ts` | SS-7 | 750 | 3 | Opus |
| **7. Direct calls** | The view at stage 7, dispatch, settlement, the order, watch, metrics; sessions switched on | `src/pipeline/`, `src/gate.ts`, `src/serve.ts` | RH-2, RH-4, SS-4, SS-5 | 950 | 2, 3, 4, 6; 21B's 5c | Opus |
| **8. Runs on approval** | Check 7, the run's settlement, dead letters, check-back, withheld answers | `src/approvals/`, `src/holds/check-back.ts`, `src/transport/upstream-secrets.ts` | RH-2, SS-4 to SS-6 | 750 | 7; 21B's 6 | Opus |
| **9. Fingerprints** | The detector type, MCPack's detector, pages, matching; pure over a store | `src/session/flow.ts`, `src/session/tokens.ts` (new) | FL-1 to FL-3 | 850 | 3 | Opus |
| **10. Flow rules** | The rulebook's `flow`, `config.flowDetector`, manifest, wiring; switched on | `src/rulebook/`, `src/manifest/`, `src/pipeline/stages.ts`, `src/approvals/run.ts` | FL-4, FL-5, XA-1, XA-2, XA-4 | 900 | 4, 6, 8, 9 | Opus |
| **11. Suite 2** | New checks, packed-package test | `src/conformance/` | CF-1 | 850 | 2, 5, 9 | Sonnet |
| **12. The four guarantees** | Generator, model, broken variants, both forms | `test/` only | IV-1 to IV-4 | 900 | 8 | Opus |
| **13. Copies and docs** | Two-copy tests, `docs/sessions.md`, the live-test part, the new latency cell | `test/multi-copy/`, `test/harness/`, `docs/` | SS-8, XA-3, XA-5 | 850 | 10 | Sonnet |
| **14. The freeze** | §8.1 and §8.4's text, the marks removed | `docs/contracts.md`, `src/contracts.ts` | FZ-1 | 250 | All | Sonnet |

**Side by side:**

| Round | PRs | Waits for |
|---|---|---|
| 1 | 1, 5 | The board's signature; 5 also the open snapshot repair |
| 2 | 2, 3, 4 | 1 |
| 3 | 6, 9 | 3 |
| 4 | 7; 11 | 7 also needs 21B's PR 5c |
| 5 | 8; 12's generator and model | 7 |
| 6 | 10; 12's finish | 8 |
| 7 | 13, then 14 | 10 |

- **Before 21B is finished:** PRs 1 to 4, 6, 9 and 11 can start as soon as this is signed. None touches `src/proxy.ts`, `src/backend.ts` or 21B's transports. PR 5 and PR 6 share `src/journal` with the open snapshot repair and follow its merge. PR 7 follows 5c, and PR 8 follows 21B's PR 6 (both touch the backend's results). PRs 7 and 10 touch `src/serve.ts`, as 21B's PRs 6 to 9 do: small, and merged one at a time.
- **PR 12 checks fingerprints only if 10 has merged.** The guarantees don't need them.
- **Models:** Opus for state, order, concurrency and untrusted input; Sonnet where the text gives the checks. Every Opus PR and PR 4 get an Opus QA pass; the others a Sonnet one.
- **Rough cost, at API prices:** $20 to $40 for each of the nine Opus PRs and $8 to $20 for each of the five Sonnet ones, with QA and one fix round: about **$220 to $460**. It uses 21B's figures per PR and is an estimate, not a limit.
- **Rough time:** the longest chain is eight PRs (1, 3, 6, 7, 8, 10, 13, 14). At 21B's pace of 1 to 3.5 running hours a PR that is about 8 to 28 running hours, without the wait for signatures.

### 12.1 The fallback: cross-tool fingerprints move to 2.1

**2.0 would then have:** the hook, sessions, labels, `reached` and `unscreened`, the four guarantees and the freeze. Agent A reads `pii`, agent B's email is held, because the session reached `pii` (XA-4), whether or not the email holds customer data. So ROADMAP's three success criteria still pass. **It wouldn't have:** `flow` rules, `FlowDetector`, `config.flowDetector`, and REQ-v2-cross-tool-rules, which moves to 2.1.

**What makes it cheap:** PR 1 carries no flow type but `SessionView.flow`, `flowIncomplete` and the two `flow_*` reasons, which PR 14 would delete. Everything else is in PRs 9 and 10. Adding it all in 2.1 is additive.

**The last point to choose** is before PR 10 merges. After that it takes a revert of 10, until the freeze. It saves PRs 9 and 10 and parts of 11 and 13: about $45 to $90, and one to two rounds.

**When to bring it to the board:** a serious finding in PR 9 or 10 that stays open after two fix attempts, or XA-1 needing a change to signed text. Not otherwise.

---

## 13. What was probed, and what wasn't

- **Run:** §11's measured rows, with a prototype of MCPack's detector and of the fingerprint; the size of the session record's fixed part (1,660 bytes) and of a page's (949 bytes with one group at its widest).
- **Read in the code at `fa84bc4`, not run:** every file and line reference; how a settlement retries; that a fresh read catches up; that a switch and compaction leave keys with unknown prefixes alone; that a hold's answer is kept 24 hours (`src/holds/hold-store.ts:83`).
- **Argued, not tested:** §2.4's order. It is the centre of this draft, and SS-4 and SS-8 are its proof. A reviewer should attack it first.
- **Not verified:** the time 10,000 cases take; the effect of the second flush with 32 calls at once; whether 1,024 values per answer suits real tools; what the token rule finds and misses on real data; any real agent token (Decision 1).

---

## 14. Later

In no fixed order, and none is promised: conditions on scores or tool names; the producing tool shown to the approver of a flow hold; an owner's pseudonym in evidence; a detector that sees field names; matching of encoded or re-cased values; an asynchronous `response` phase; configurable times; budgets for agent, person and owner at once; detectors in a process of their own.

---

## 15. What the board signs

1. Decisions 1 to 4, and the ten amendments of §0.2.
2. The hook: its types, limits, one second, and where it runs (§1).
3. Sessions: the record, its caps, and the order "on disk before it is returned" (§2).
4. The rulebook's labels, conditions and `flow` rules, and their refusals (§3, §4).
5. The limits stated in §4.6 and §10, and that detector code runs inside the gate.
6. The four guarantees and how they are tested (§5).
7. Rule IDs, metrics and texts (§6), and that a retired principal key stays 60 hours (§7.3).
8. The freeze, unknown phases and suite 2 (§8).
9. The new latency cell and its limit (§11), the build plan and the fallback's terms (§12).
