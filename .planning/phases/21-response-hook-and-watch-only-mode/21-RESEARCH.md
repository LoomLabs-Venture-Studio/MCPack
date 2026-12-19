# Phase 21: Research (response hook, watch-only mode, the separate-OS-user check, the ADR-004 freeze)

**Date:** 2026-12-13
**Code read at:** `main` a58cc87 (Phase 20 merged, PR #9 18b0466; docs PR #10).
**Reads with:** `21-CONTEXT.md` (decisions D-21-nn, board questions Qn).
**Method:** one read-only research pass over ROADMAP and REQUIREMENTS, `20-PHASE-GATE.md`, `docs/contracts.md`, ADR-001 to ADR-004, STATE.md, `MCP-TASKS-FOR-HOLDS.md` and the code, to be checked by the CTO. File and line references are to a58cc87. Where a claim could not be verified here it says so (section 13).

---

## 0. Summary

- **Most of the plumbing for watch mode already exists, and almost none of the rest.** `GateMode = 'enforce' | 'watch'` is in the contract (`src/contracts.ts:81`), `CallContext.mode` and `PlanContext.mode` exist (`:238`, `:265`), and D9 has an internal watch branch that dispatches unrecorded and writes one `gap` record (`src/evidence/buffer.ts:40-44, 333-344, 375-410`). But `resolveGateMode` refuses `'watch'` (`src/identity/config.ts:150-158`), the three places that build a context hard-code `'enforce'` (`src/pipeline/stages.ts:761`, `src/approvals/run.ts:375`, `src/plans/plan-store.ts:766`), and no code reads the OS user of anything but the process itself.
- **Three things the carry list does not say, found in the code.**
  1. **`scores` are never written to evidence.** `CallerEvidenceRecord.scores?` exists (`src/contracts.ts:423`), but no call site passes it: stage 7 keeps only `decision.rulesFired` ids (`src/pipeline/stages.ts:768`), `PipelineOutcome` carries no scores, and the `held` record writes `engine` but not `scores` (`src/holds/admit.ts:570`). The built-in rule engine returns `scores: {}` (`src/engine/rule-engine.ts:76`). So "scores and records everything" and "scores never decrease" have nothing to stand on until the scores are wired through.
  2. **Watch mode can't be byte-identical to a gate-off run with today's forwarding.** For a tool with a rulebook entry the gate forwards the canonical form of the arguments, not the bytes sent (`src/gate.ts:1046`: `JSON.parse(call.canonicalArgs)` unless `argsAsSent`), and it never forwards the caller's `_meta` (RA-11; `src/backend.ts:24-30`, `src/proxy.ts:323-326`). Both must change in watch mode, and the second reverses a signed-off rule unless the board scopes "byte-identical" (Q7).
  3. **The approver socket can't be reached by another account.** It lives in `<journal.dir>/approver/` (`src/approver/listener.ts:159-182`), and the listener refuses any directory with group or other access (`:6-12`), so with a separate gate user only that user can connect. FU-14's "group-accessible socket for a dedicated approver account" is not available today; TCP on loopback behind a TLS proxy with verified tokens is (`:33-37`).
- **The separate-OS-user check can't be a complete proof, and the docs must say so.** A non-root gate user can't read `/etc/sudoers` (mode 0440, root; checked on this machine), so the check's "no rule lets another user become the gate user" falls to the operator's declaration (ADR-001 section 4.8 step 2 allows it). On WSL a Windows-side process may run as any distro user; not verified here (section 13).
- **A same-user run can no longer enforce.** After Phase 21, the example, the CI example job and any developer's laptop run in watch mode unless the gate runs as another user. CI needs a real second user to prove enforce (the runner's own `sudo` rule is the FU-15 case). Public API has no override, by ADR-001 decision 11. This is Q2.
- **Phase 21 is mostly new code on the per-call path**, so it needs a judged latency run at close (as Phase 20's D-20-20 did), and Phase 22's items 2 and 3 (encoding CPU, priority lane) are triggered only if that run shows the margin eroded (Phase 22 list, item 14).
- **About 14 plans, five waves**, in section 10. Size: about 30 to 40 engineer-days. The largest are watch mode (L), the response hook with session state (L), and the enforce check with its CI proof (M to L).

---

## 1. Boundary

**Phase 21 owns** (ROADMAP Phase 21; REQ-v2-response-hook, REQ-v2-watch-mode, REQ-v2-cross-tool-rules, REQ-v2-invariant-properties, REQ-v2-adr004-freeze; R-34, FU-14, FU-15):
1. Watch-only mode, run end to end by the example with a full evidence trail and zero calls blocked on risk (SC1).
2. The four invariant property tests (SC2).
3. The separate-OS-user start-up check, with its fallback to watch mode, its log line, metric and writer record, and the docs for the approval channel and the `sudo` condition (SC3).
4. The response hook, the per-principal session score, reach, data-class labels, and the cross-tool-rules mechanism.
5. ADR-004 final for 2.0.0 (SC4).
6. The eight items of `20-PHASE-GATE.md` "Phase 21 carry list", placed in section 9. After the check is built and tested: `sameUserCheckReady` becomes `true`, with the board's OK, with `test/release-guard.test.ts` changed in the same commit.

**Phase 21 leaves** (Phase 22 list in `20-PHASE-GATE.md`, and "After 2.0"): hardening and the issuer startup check, W7-L1 raw `TypeError`s, the vague-search fallback, the cross-process lock for the file sink, the torn-tail bound, `policyHash` from `manifest check --json`; the migration guide, the 2.0.0 release and the docs deploy; durable-path performance (a future phase, board 2026-12-12); and after 2.0 incremental compaction, carry 30, a configurable hash method, plan revoke, cluster mode, direct TLS and named pipes. The frozen evidence-vocabulary fixture (`test/fixtures/evidence-vocabulary-2.0.0.json`) is written at the release, not here (`docs/contracts.md` section 9.9).

---

## 2. The separate-OS-user check (R-34, ADR-001 decision 11, T-J2, T-J4 to T-J6; FU-14, FU-15)

### 2.1 What ADR-001 says to build

ADR-001 section 4.8 (lines 353-390) and decisions 10 and 11 (`:475-476`):
- **Protection (a), required for enforce:** a separate OS user that no shell-capable agent runs as and that the agent's user can't become; it owns the journal directory, locks, heartbeat files, keys and approver socket; every configuration file (rulebook, role and identity configuration, generation, evidence profile, launcher and relay configuration); and the upstream credentials. No `sudo` or `doas` rule lets another user run anything as the gate user except the launcher, which takes no arguments, configuration or environment from its caller (fixed command line, cleared environment, built-in configuration path). Approvals come from another device or account.
- **The start-up check** (step 2): not root; not the user of the process that started it when that is an MCP client over stdio; every owned path belongs to the gate user with no group or other access (T-J5); started with exactly the launcher's fixed command line and environment (T-J6); and, where it can read `sudo` and `doas` configuration, no rule lets another user become the gate user except the launcher. What it can't see, the operator's declaration covers, "and the docs say what that declaration commits to".
- **Fallback** (step 3 and the paragraph before): watch mode, naming the failed check; "an error-level log line at startup and every hour, a metric, and the mode in its `writer` record". A checkpoint store doesn't change that.
- **The tamper alarm** (step 4) is independent of mode: a declared store that can't be read or doesn't verify refuses startup in both modes.
- **Tests:** T-J2 (a rewritten journal is refused with a declared store, in watch mode too), T-J4 (i) to (vii), T-J5, T-J6 (`ADR-001:425-430`). T-J1 and T-J3 passed in Phase 19 (`19-PHASE-GATE.md:127-129`).

### 2.2 What the code already does

| Piece | Today | Where |
|---|---|---|
| Journal directory | must be a real directory (no symlink), owned by the process's own user, mode exactly 0700; created 0700 | `src/journal/dir.ts:60-77, 109-119` |
| Key file | regular file, no symlink, no group or other bits, owned by the process's own user | `src/keys/file-provider.ts:57-66` |
| Developer approver's token file | same rules, owned by the process's user | `src/approver/listener.ts:358-370` |
| Manifest file | read through an `fstat` that checks only "is a regular file"; **no owner or mode check** | `src/manifest/manifest.ts:452`; `src/manifest/cli.ts:100` |
| Approver socket directory | 0700, own user; group or other access refused; socket 0600 | `src/approver/listener.ts:6-12` |
| Native Windows | refused (`process.getuid` missing) | `src/journal/dir.ts:75-76`; `src/serve.ts:592-594` |
| Root, parent or ancestor user, launcher argv or env, sudo or doas | **nothing** (`grep` for `geteuid`, `ppid`, `sudo`, `doas` in `src/` finds no use) | -- |
| Mode in the writer record | `mode: string`, set from `assembled.mode`, which is always `'enforce'` | `src/journal/format.ts:168`; `src/journal/file-store.ts:1549`; `src/serve.ts:1815` |
| Configuration fingerprint | has no mode input, so a restart in another mode is not a configuration switch | `src/manifest/fingerprint.ts:237` (no `mode` in the file) |
| Start-up order | keys, fingerprint, `openJournal`, `applyClockReset`, `startEvidence`, hold events, duties | `src/serve.ts:2203-2290` |

So the existing checks prove "these files are mine and private", not "my user is not the agent's". The new check adds the second half, and extends the owned-set check to files the gate does not own-check today (manifest, configuration files, upstream credential files).

### 2.3 Where the check runs, and what it decides

`assemble` (`src/serve.ts:570-600`) resolves the mode synchronously and decides things from it (rulebook completeness `src/rulebook/validate.ts:792-803`, static principal over HTTP `src/identity/static.ts:112`, whether a journal is required `serve.ts:588`). The check reads the file system and the process table, so it is asynchronous and belongs in `startAssembled`, before `openJournal` (so the writer record is written with the effective mode, and nothing is served first).

Two modes must be kept apart:
- **Configured mode** (`config.mode`: `'enforce'` default, or `'watch'`): governs what is *admitted*: the rulebook must be complete, keys present, no static principal over HTTP. A fallback must never loosen admission. (Proposed D-21-04.)
- **Effective mode**: governs what is *blocked*. `'enforce'` only when configured so and the check passed; `'watch'` when configured so or when the check failed.

Configured `'watch'` skips the check but still records the mode and, for D9, takes the watch branch (`serve.ts:615`).

### 2.4 The checks, platform by platform

| Check | Linux | macOS | WSL |
|---|---|---|---|
| Not root | `process.geteuid() !== 0` | same | same |
| No same-user ancestor (stdio) | walk `PPid` up from `/proc/<pid>/status` (the `Uid:` line is readable by the same user; confirmed here); refuse if any ancestor has the gate's uid | `ps -o ppid=,uid= -p <pid>` up the chain (no `/proc`) | as Linux |
| Owned set | `lstat` each path: owner = gate uid; `mode & 0o077 === 0`; directories 0700 | same | as Linux, on the distro's own file system (not `/mnt/c`; `journal.md` already requires a local file system) |
| Launcher | compare `process.argv.slice(2)` and `Object.keys(process.env)` with the declared fixed set | same | same |
| `sudo` or `doas` | read `/etc/sudoers`, `/etc/sudoers.d/*`, `/etc/doas.conf` if readable; a non-root gate user can't read `sudoers` (0440, root:root; verified here), so this normally reports "unreadable" and the declaration covers | `/etc/sudoers` likewise | as Linux, plus the interop caveat below |
| Agent's user "can't become" the gate's | not provable from inside the gate: only declared | declared | declared; a Windows-side agent may reach any distro user (13) |

Two ancestor-walk subtleties to settle in the draft: a launcher reached through `sudo -u gate` has `sudo` (root) as parent and the agent's shell as grandparent, so the walk must go to the root of the tree, not stop at the parent; and a gate started by a service manager has an ancestor chain of the manager only, which passes.

**Result type** (proposed, `src/enforce/`): `{ requested, effective, checks: [{ id, status: 'pass'|'fail'|'declared'|'unreadable', detail }], reason: string | null }`. Fixed `id`s (`root`, `ancestor_user`, `owner`, `mode`, `launcher`, `sudo`, `declaration`) so the log, the metric and the tests name the same thing.

### 2.5 What "falls back to watch" records

| Where | Content | Format change |
|---|---|---|
| Log | one `error`-level line at start and one every hour, naming the first failed check; stderr, never stdout (stdio's stdout is the protocol) | none; operator line is [DOCUMENTED] |
| Metric | `copy.mode` (`'enforce'|'watch'`) and `copy.enforcement` `{ requested, reason }`; section `copy` exists (`src/metrics.ts:36`); `v` stays 1, the field is additive | additive; but D-19-30 freezes `metrics()` with ADR-004, so this lands before the freeze |
| Writer record | the existing `mode` field takes `'watch'` (`format.ts:168`). **No new field**: the reason lives in the log and metric, so the signed writer record format doesn't change | none |

Cost of no reason in the writer record: an auditor reading only the journal sees `mode: 'watch'` but not why. The reason is operational, not evidence; a record field would be a signed-format change (standing stop list). Q1's recommendation keeps it out.

### 2.6 Approvals from another device or account (FU-14) and the `sudo` condition (FU-15)

- **What works today:** verified approver tokens (the identity hook with the approver audience, `src/approver/listener.ts:51-56`) over TCP on loopback, behind a TLS-terminating proxy, `allowedHosts` naming the public host (`:33-37`). The approver then needs no access to the gate's user at all. This is the channel for "another device".
- **What does not work:** another account on the same machine through the Unix socket. The socket is under the journal directory (0700, gate user) and a group-accessible directory is refused. Options: (a) docs only, point "another account" at the TCP and proxy route; (b) a `socketGroup` option: directory 0750 and socket 0660 owned by the gate user and a named group, the approver account in that group (Node can't check the connecting user, so the group is the access control; TM-62 squatting stays as today). Small code, one more security-sensitive surface; (c) native TLS (out of scope, after 2.0).
- **The developer approver** reads a token file owned by the gate user (`listener.ts:363-370`), so under a separate user only the gate user could use it: it is a same-user convenience (TM-64) and should be refused or warned about when the effective mode is `enforce` (proposed: warn in the check's output as `declared` item; not a startup refusal, since it harms nobody but the deployment's own approvals).
- **FU-15's text:** "the startup `sudo` check refuses most developer machines; the docs must say the agent's account must not be able to run commands as other users." The check as drafted does not refuse on `sudo` (it can't read the rules); the docs say what the declaration commits to: no `sudo`, `doas`, `su`, container-group (`docker`) or `wsl.exe -u` path from the agent's account to the gate user. The `docker` group is root-equivalent on a Linux host; this machine's user is in it and in `sudo` (checked with `id`).
- **A dry-run command** `mcpack enforce check` (proposed, optional) prints the report without starting a gate, so the docs can say "run this as the gate user first". Additive CLI (a new [PUBLIC, STABLE] command).

### 2.7 Proof in CI and what unlocks `sameUserCheckReady`

- Unit level: injectable seams (like `journalIo` and `evidenceIo`, `src/serve.ts:569-575`) for uid, ancestor chain, `lstat`, argv/env and sudoers reading, so every check has pass and fail cases without a second user (T-J4 (i)-(iv), T-J5, T-J6).
- Real level: a CI job that creates a user, installs the files owned by it, and starts the gate as that user from a client running as the runner's user (T-J4 (ii)); the same files with the gate run as the runner's own user must give watch (T-J4 (i)). The runner has a passwordless `sudo`; the gate user can't see it, so the check passes only through the declaration, which is exactly FU-15's case and is worth a test of its own. Linux job; macOS (`macos-15`) if user creation there is workable (`sysadminctl`; not tried).
- The example: `examples/e2e` runs against a real gate user in that job (enforce), and in watch mode as the same user (SC1). The existing `e2e-example` job (`ubuntu-24.04`, `macos-15`) then runs the watch variant and the enforce variant under the second user, or the second is its own job.
- `sameUserCheckReady`: `package.json:28-31`; `scripts/release-guard.mjs:44-53`; `test/release-guard.test.ts:188-195` asserts the repository is refused with `sameUserCheckReady` false and expects exactly `{ enforceReady: true, sameUserCheckReady: false }`. The flip is one commit: `package.json`, that test's expectation, and the guard's two message strings if they still say "doesn't exist yet". Q14.

---

## 3. Watch-only mode (REQ-v2-watch-mode, SC1)

### 3.1 The requirement, taken apart

"Scores and records everything and blocks nothing on risk; identity and role checks still apply; the call forwarded upstream is byte-identical to a run with the gate off" (REQUIREMENTS:84). SC1 adds: full evidence trail, zero calls blocked on risk, role-denied calls still denied, and the forwarded-bytes check "tested separately from the watch-mode verdicts".

### 3.2 The pipeline today, stage by stage, and what watch does

| Stage | Today (`src/pipeline/stages.ts`) | In watch mode (proposed) |
|---|---|---|
| 1 raw scan, identity | ingress and gate; transport edge | **Enforced.** Not risk; unparseable or oversized input can't be scored |
| 2 role | `role.not_visible` -> `Unknown tool` (`:603-605`) | **Enforced** (SC1: role-denied still denied) |
| 3 `hold_id` | check-back (`:608-617`) | No holds exist in watch mode: unknown-hold answer; no new hold is ever made |
| 4 static hard rules `forbiddenFor` | `rules.forbidden` (`:620-623`) | Q4: it is keyed to roles, so **enforced** (proposed); the alternative counts it as would-deny |
| 5 arguments | always-on checks (`parseSent`), strict parse for rulebook tools (`:643-660`) | Always-on checks (prototype keys, unknown keys where the schema says so) **enforced**: a malformed call is not a risk question. Strict type and `required` failures become would-deny and the call is forwarded as sent (Q4) |
| 6 plan checks | `plan.required` and friends (`:716`) | would-deny, forwarded |
| 7 hard rules and engines | `deny` refuses (`:768-770`); `hold` goes to stage 8 | would-deny or would-hold; forwarded |
| 8 hold admission | `admitHold` | **Not run.** Nothing is held |
| 9 reservation | quotas reserved, then dispatch | **Not run**; dispatch through the unreserved path (below) |
| D9 | `hooks.journal` (`:326-341`); `watch` flag already supported (`:643`, `:793`, `:797`) | public: `evidenceIo.watch` (`serve.ts:615`) becomes `effective === 'watch'` |

`declare_intent` in watch mode: approved and recorded, with `watch.would_hold` when the plan is above the automatic-approval caps; no plan hold is created and no approver is asked. The approver listener refuses to start in watch mode with a fixed text (there is nothing to approve); this removes a route an attacker on a same-user machine could probe, and is not a risk to enforce deployments.

### 3.3 Forwarding byte for byte

Two facts make the present forwarding unfit for the SC1 check:
1. **Canonical arguments.** `toBackend` sends `JSON.parse(call.canonicalArgs)` unless `call.argsAsSent` (`src/gate.ts:1042-1047`). `argsAsSent` is set only by the fast path for a tool with no rulebook entry, no engine and no operation ID (`stages.ts:626-647`, P1-5). Canonical form sorts keys and normalises targets (`onVariant: 'forward'`), so bytes differ. In watch mode every call takes the as-sent path.
2. **`_meta`.** `backend.call` builds `_meta` only from MCPack's own keys (`src/backend.ts:593-603`), and the gate never forwards the caller's (`backend.ts:24-30`, RA-11; `src/gate.ts:359-361`). A gate-off client sends its own `_meta` (for example a progress token). So "byte-identical" holds for requests with no `_meta`; for those with one, watch mode would have to forward the caller's `_meta` minus `mcpack/*`. That reverses RA-11 for watch and widens what reaches an upstream; Q7.

Everything else the SDK adds is the same on both sides (JSON-RPC `id` differs per run, so the comparison is on `params`, as the counting upstream's ledger records it: `examples/e2e/counting-upstream.mjs:103-117`).

Dispatch path: the existing `authorizeUnreserved` (`src/pipeline/reserve.ts:902-922`) is the model: an `authorized` record durable before the call, a `completed` record after it (`durable: false`), no reservation, no operation ID, hence no idempotency key and no `_meta` (`src/gate.ts:1100-1107`: `named` is false). Watch mode sends every tool down it. A direct call with no operation ID already has no MCPack `_meta` (`gate.ts:1099-1108`).

### 3.4 How the byte-identity test runs

Two tests, separate as SC1 asks:
- **Bytes (T-W-bytes).** The example's agent script runs twice against the counting upstream: once directly (gate off), once through a watch gate. The ledger lines (`tool`, `arguments`, `_meta` as `JSON.stringify` strings, in order) must be equal line by line, ignoring `n` and timing. Plus a seeded differential test over generated arguments (key orders, nested arrays, non-ASCII, large integers, `-0`) through the gate and directly into an in-process echo upstream, comparing `JSON.stringify(params)`. The `argsAsSent` path round-trips through `JSON.parse` once, which is idempotent for JSON that a client produced; raw bytes with duplicate keys or `NaN` are refused by the raw scan, in both modes, and are out of this check.
- **Verdicts (T-W-verdicts).** A scripted set of calls that enforce would refuse (no plan, above a cap, a `denyIf` hit, a hold) must all be forwarded and each leave an `authorized` record carrying the `watch.would_*` marker; role-denied calls get `Unknown tool` and a `denied` record. Counted blocked-on-risk is zero.

### 3.5 Quotas in watch mode

| Option | What it means | Consequence |
|---|---|---|
| **(a) Not charged** | no reservation, no counters; cap rules are evaluated against usage as stored (zero in a deployment that never enforced) | cheap, uses `authorizeUnreserved`; a switch to enforce starts clean; **cumulative** rules (rolling caps, a plan's `max_calls`, `usedInWindow` thresholds) never fire in watch, so evidence under-reports them |
| (b) Charged after the answer, no reservation | a post-hoc usage write in the `completed` batch | would-deny covers cumulative caps; needs a watch-only charge path that never touches the reservation machinery (`src/pipeline/reserve.ts` is 1,215 lines); switching to enforce starts with real usage, which may surprise |
| (c) Shadow counters in separate keys | a parallel ledger | most faithful, most code, and a second kind of state to compact |

**Recommendation: (a) for 2.0**, said plainly in the docs and in `would_deny` evidence (`watch.cumulative_not_evaluated` is not needed: the limit is a documented property), and (b) as an additive 2.1 item. Q5.

### 3.6 How "would have denied" appears in evidence

| Option | Shape | Format change | Consequence |
|---|---|---|---|
| **(a) Marker rule IDs** | `authorized` record, `outcome: 'allow'` (what happened), `rulesFired` holds the rule IDs that would have fired plus `watch.would_deny` or `watch.would_hold` | none; rule IDs are [DOCUMENTED] and add-only; `watch` is already a reserved prefix (`src/contracts.ts:105`) | a reader greps a documented ID; mixing real and hypothetical IDs is told apart by the marker |
| (b) An optional field | `wouldBe?: { outcome: 'deny' | 'hold'; stage: number }` on caller records | additive, but [PUBLIC, STABLE] for good | typed, machine-readable; one more field every sink and the suite must carry |
| (c) A new phase | `phase: 'would_deny'` | new union member; needs a "readers ignore unknown phases" statement | clearest in a query; changes the phase list the vocabulary, analytics and suite read |

**Recommendation: (a)**, with (b) available later as an additive field. It needs no format change before the freeze. The refusal's real stage and rule IDs are kept in `rulesFired`. Q6. D9's `gap` record keeps its shape (`cause: 'unrecorded'`, `gapCount`; `src/evidence/buffer.ts:385-396`); nothing in it needs to change, which closes provisional item 2's second bullet unless the board wants it otherwise.

### 3.7 Smaller points

- **Writer record and metrics** say `watch`; the hourly log line applies only to a *fallback*, not to a configured `'watch'`, which logs once at start.
- **`MCPackMetrics.decisions`** gains `wouldDeny` and `wouldHold` counters (additive, before the freeze).
- **Analytics** (`src/analytics-store.ts`): a forwarded would-deny counts as allowed; the counters above carry the rest.
- **The conformance suite's contexts** already take `mode` (`src/conformance/contexts.ts:76, 92`); watch-mode checks are new (section 8).
- **Search and the tool list** are unchanged: `tools/list` is still `search_tools`, `declare_intent`, `call_tool`.

---

## 4. The response hook, session state, reach and data classes (REQ-v2-response-hook, provisional item 1)

### 4.1 Today

`RiskEngine.evaluateResponse?(ctx: CallContext & { result: unknown }, signal)` is declared and marked provisional (`src/contracts.ts:283-291`; `docs/contracts.md` section 3.1). Nothing calls it: `runEngine` runs only `evaluateCall` and `evaluatePlan` (`src/engine/risk-engine.ts:337-369`). There is no session state, no reach, no drift, no data class (`grep` for `drift`, `reach`, `dataClass` in `src/` finds none outside comments).

### 4.2 The contract (proposed)

```ts
export interface ResultProjection {
  readonly isError: boolean;
  readonly parts: readonly { readonly type: string; readonly bytes: number; readonly text?: string; readonly mimeType?: string }[];
  readonly structured?: unknown;      // depth- and size-bounded copy of structuredContent
  readonly truncated: boolean;
  readonly totalBytes: number;
}
export type ResponseContext = CallContext & { readonly response: ResultProjection };
evaluateResponse?(ctx: ResponseContext, signal: AbortSignal): ResponseOutput | Promise<ResponseOutput>;
// ResponseOutput = { scores, rulesFired }  (as today)
```

- **The raw `result: unknown` goes away.** An engine adapter may call an outside service, and a tool result may hold personal data: the contract hands out a bounded projection, never the object. Text parts are cut at a per-part and a total byte cap (proposed 8 KiB and 64 KiB; the held-result kept size is 8 KiB, `src/pipeline/reserve.ts:104`); binary parts give type, MIME type and size only; `structured` is a JSON copy cut at depth 8 and the total cap. Built only when an engine has `evaluateResponse` or a rulebook uses data classes, so no cost otherwise.
- **Raise-only.** Core owns the session state and applies `max(stored, returned)` per score name; an engine can't lower anything by returning less, and a negative or `NaN` value is malformed (`readEngineOutput`'s existing scores rule, `risk-engine.ts:222-228`, reused). An engine never holds state between calls (`docs/contracts.md` section 3.3 rule 1 stays true): the state is core's and arrives in `ctx.session`.
- **Output check:** the same check as `evaluateCall`'s, minus `outcome` and `hold` (a response can't allow, deny or hold; the call already ran). Rule IDs under reserved prefixes are malformed (`response` stays core's, so the check's own IDs are `response.error`, `response.timeout`).
- **Where it runs and what the caller waits for** (Q8):

| Option | Shape | Evidence | Consequence |
|---|---|---|---|
| **(a) Inline, same bound as calls (5 s)** | after the tool answers, before the result is returned, in the `completed` batch | scores and rule IDs ride the `completed` record; no new phase | the next call always sees the new score; a slow detector slows every call; a hung detector adds 5 s |
| (b) Inline, a short fixed bound (1 s) | as (a) | as (a) | bounded cost; a detector that needs seconds always times out |
| (c) Off the call path | the result returns first; a later batch lands the score | needs its own record, so a new `response` phase | no added latency; the next call must wait for the pending evaluation or race it; a new phase must join the frozen union |

**Recommendation: (a)**, and add to section 9.1 now the rule "readers ignore a phase they don't know", so (c) can arrive in 2.x without a major release. The runner is `runEngine`'s sibling (same timer, abort and output check), so timeouts, throws and malformed output are `response.timeout` and `response.error`.
- **Failure is not silence.** A failed hook doesn't block (the call ran) and doesn't change scores, but core adds `response.unscreened` (a count, raise-only) to the session, so a rule or an engine can hold later calls of a session whose responses weren't screened. Without it a detector outage would quietly switch screening off.
- **Where it runs:** every path that returns a tool result: a direct call (`src/gate.ts:1099-1127`, `reserve.ts:845-866`), a run on approval (`src/approvals/run.ts:466-480`) and a dead letter's re-dispatch. A check-back that returns a stored result doesn't run it again.
- **Latency and the durable path:** one more `get` of the session key in stage 6's usage read when the hook or data classes are in use (`UsageRead`, `stages.ts:220-236`), and one more key in the `completed` batch only when a score rises. Both are zero when nothing uses them. The judged run decides (D-21-20).

### 4.3 Session state, drift and reach

- **What:** one record per principal, `session/<keyed digest of the quota key>`, in the `StateStore` (so it is journaled, shared by copies, restored at startup, carried by compaction as any live key is; ADR-001 section 4.6 step 1 lists what the snapshot keeps; a new key class is added there). Fields: `drift` (name to number, at most 16 names as `scores` are, `PERSISTED_LIMITS.scores`), `reach` (tools touched, at most 64 names of at most 128 bytes; data classes, at most 32 labels of at most 64 bytes), `unscreened`, `startedAt`, `touchedAt`, `version`.
- **Reads:** `CallContext.session` (optional; absent when nothing uses it): `{ drift, reach: { tools, dataClasses }, unscreened }`.
- **Writes:** a call's allow adds its tool and the tool's data classes to `reach`; a response adds its scores (max) and, for the response's own data classes, nothing more. One CAS batch with the call's other state and records. The write happens only when something changes (reach grows, a score rises), so a repeat call costs a read.
- **A run on approval** re-evaluates with the session as it is now (`src/approvals/run.ts:370-381`). Because drift only rises, the re-evaluation can only get stricter: a hold can turn into a deny or into another hold (ending as `rules.other_hold`). The alternative, a snapshot taken when the hold was made, keeps approvals valid but lets an approved action run on a session that has since gone bad. Proposed: current session (fail closed), documented.
- **End of a session:** a record with no activity for a window ends (default 24 hours of inactivity, `sessionIdleHours`), and the next call starts a fresh one. "Never shrinks" holds inside a session's life; an operator reset is not planned (it would be a way to lower a score; an expired record is the only decrease). Q9.
- **Size and cardinality:** bounded as above; the number of principals is the same as quota records'.

### 4.4 Data-class labels

- **Where:** on a tool rule, `dataClasses?: string[]` (at most 8 labels of at most 64 bytes, `[a-z0-9_.-]`), meaning "what this tool's results carry". Added to `ToolRule` and `NormalisedToolRule` (`src/rulebook/types.ts:79-100, 214-230`), validated in `src/rulebook/validate.ts`, pinned in the manifest as part of the rulebook, hence in the policy hash. Existing rulebooks with no label hash as before only if the normaliser omits the absent field; the plan's first test pins that.
- **Use:** reach (above) and the cross-tool rule (section 5). A rulebook condition that reads the session (for example `{ id, session: { reached: 'pii' } }`, usable in `denyIf` and `hold.when`) lets the built-in rule engine act on reach without an outside engine. Without it the hook, drift and reach serve only configured engines. Q9.

---

## 5. Cross-tool rules (REQ-v2-cross-tool-rules, provisional item 4)

"A mechanism for rules about data copied from one tool's result into another tool's arguments; specific detectors are adapters." Nothing exists; the name, shape and the split between mechanism and adapter are the open items.

**Mechanism in core (proposed):** when a result passes the response hook, core records keyed digests (content key) of its leaf values, with the producing tool and its data classes, in the principal's session: strings of 8 bytes or more and integers of 8 digits or more, at most 256 digests per result and 2,048 per session, oldest first out (bounded, never raw values, and a rotation loses recall, never safety). At each call core hashes the arguments' leaves the same way and sets `ctx.session.flow`: for each earlier result whose leaves appear in this call's arguments, `{ fromTool, classes, matches }`. That is exact-match copying, which is what "copied from one result into another's arguments" says; paraphrase and transformation (an encoded copy) are for detectors.

**Adapter:** an object that decides what to extract and how to compare.

| Option | Name and shape | Consequence |
|---|---|---|
| **(a) Core mechanism plus a pluggable extractor** | `FlowDetector { name, version, extract(ctx: ResponseContext, signal): readonly string[] }`, which replaces the default leaf extractor (for example email addresses, account numbers, file paths); core stores digests of what it returns | small surface; detectors are simple and deterministic; the decision stays with the engine or a rulebook rule reading `ctx.session.flow` |
| (b) A full adapter | `CrossToolDetector { name, version, observe(response), check(call) -> { scores, rulesFired } }` | most flexible (a detector keeps its own memory); the detector holds state, which breaks the engine determinism rule for runs on approval, and the conformance suite can't test it without knowing its state |
| (c) Rulebook rule only | `flow: { from: 'pii', to: ['send_email'], action: 'hold' }` on the receiving tool; no adapter in 2.0 | smallest; no extension point, so REQ's "detectors are adapters" is met only in 2.x |

**Recommendation: (a)**, named **`FlowDetector`**, with the rulebook rule of (c) as its first user (`flow` on the receiving tool, using data classes). It keeps state in core, so engines and detectors stay deterministic and the suite can check an extractor the way it checks an engine (seeded results in, same digests out). Q10. It is provisional item 4 and must be final before the freeze.

---

## 6. The four invariants (REQ-v2-invariant-properties, SC2)

Definitions the earlier documents leave open (no text defines "floors" or "reach"; `grep` finds only the requirement's sentence), proposed for the draft:

| Invariant | Definition | What a test drives |
|---|---|---|
| **Scores never decrease** | for every principal and score name, the stored value after any step is at least the value before it, until the session ends | random sequences of response outputs, including values lower than stored, negative, `NaN`, huge, throws, timeouts and the order of two concurrent responses; through the store and after a reopen |
| **Floors hold** | the call's final outcome is never milder than any single component's: `deny` > `hold` > `allow` across the rulebook's engine, every configured engine, hard rules and the session's raised score; an engine's `allow`, however many scores it returns, can't undo another's `hold` or `deny` (`stages.ts:768-770` already takes the strictest; the property pins it) | random rulebooks and engine outputs; in watch mode the would-be outcome obeys the same order and the forwarded call is never refused |
| **Hard rules dominate** | `forbiddenFor`, `denyIf`, `critical` rule hits and the D9 refusal win over any engine output, any score, any plan or session state, in enforce; in watch the same rules produce `watch.would_deny` and `forbiddenFor` still denies | random calls with a hard rule matching plus arbitrary other state |
| **Reach never shrinks** | tools and data classes touched only grow within a session: across calls, responses, a store reopen, a compaction, a key switch's state carry-over and another copy's catch-up; never by an expiry inside the window | random call and response sequences with reopen and compaction steps |

**Method without `fast-check`** (it isn't a dependency and a new dependency needs the board): the seeded generator `seeded()` in `src/conformance/seeded.ts:36-60` (mulberry32; one seed, one sequence on every platform) already exists and Phase 20 used it for RE-5 and the suite. Tests in `test/` import it (they can reach `src/`); each property runs at least 10,000 seeded cases in `npm test` (about 100,000 in a nightly run), prints its seed on failure, and replays one seed from an environment-free argument in the test file. No shrinking; the failing case is a seed and a step index. Each invariant also gets a negative control: a deliberately broken implementation (a lowering merge, a milder-wins merge) the same test must fail, so a vacuous property can't pass. Q11 asks the board to confirm the definitions.

---

## 7. `argHash` (carry 2; provisional item 6)

Today (`docs/contracts.md` section 9.1, "What `argHash` covers"): a direct call's `authorized`, `completed`, `uncertain` and the pipeline's `denied` records carry the **argument hash** (canonical arguments alone; `callArgHash`, `src/pipeline/reserve.ts:368`). A call hold's `held`, `approval`, `completed`, `uncertain`, `expired` and `dead_letter` records, and the `denied` at hold admission, carry the **content hash** (tool name and canonical arguments; `contentHashOf`, `src/holds/hold-store.ts:141`; `src/holds/admit.ts:382`; `fittingArgHash`, `hold-store.ts:838, 1010`). The run's own `authorized` record carries the argument hash because it is reserved as a direct call is (`reserve.ts:904, 944, 1089`). `HoldStatement.contentHash` equals the held record's `argHash`.

| Option | Change | Touches | Consequence |
|---|---|---|---|
| **(A) Content hash for every record of a held call, run included** | the run's and a re-dispatch's `authorized`, `completed`, `uncertain` take the hold's content hash | `src/approvals/run.ts` (it already reads `record.contentHash`, `:265-271`) and the reserve path's evidence calls for a run (`reserve.ts:944, 1089-1186`); the operation record's own `argHash`, used for reconcile, stays internal | the auditor ties a run to its hold by `argHash` and by `holdId`; `statement.contentHash == held.argHash == run.argHash`; smallest change |
| (B) Argument hash everywhere, content hash as a second field | hold records carry the call's argument hash; the hold's content hash moves to an optional `contentHash` field | admit, hold-store, the approver views, the statement tie, the docs | one meaning for `argHash` across the journal; breaks the "statement equals held record's `argHash`" equality; more edits |
| (C) Keep two forms | nothing | the docs (already written) | an auditor links by `holdId`; no code risk; the example's auditor can't assert `run.argHash === held.argHash` |

**Recommendation: (A).** Nothing is released, so no stored value has to be migrated; a journal made on a development branch can be left to `mcpack journal verify`, which doesn't read `argHash`. The example's auditor gains `run.argHash === held.argHash`. §0.4 item 6 already lets Phase 21 make this change. Q12.

---

## 8. What "ADR-004 frozen for 2.0.0" means, and the suite's version

- **Status line.** `docs/contracts.md` section 0 "Status" changes from "Accepted ... Phase 21 may change only the parts marked [PROVISIONAL]" to "Frozen for 2.0.0". Every **[PROVISIONAL]** mark (sections 0.1 table, 0.4, 3.1, 9.3, and the `evaluateResponse` comment in `src/contracts.ts:283`) becomes [PUBLIC, STABLE] or [DOCUMENTED] as its item decides. A test fails if the page or `src/contracts.ts` still contains the word `PROVISIONAL` (the same file pair `test/contracts.test.ts` already holds word for word).
- **Meaning.** From the Phase 21 merge: no change to a [PUBLIC, STABLE] item without a recorded board decision (an erratum in the history file); from 2.0.0: the 2.x rule of section 0.2 (add optional, never rename or remove). The evidence vocabulary's frozen list is written at the release (section 9.9, `test/evidence-vocabulary.test.ts` asserts the version is below 2.0.0 until then).
- **Also frozen with it:** `MCPackMetrics` (D-19-30; section 13.1), so `copy.mode`, `copy.enforcement` and the watch counters must be in before the merge; the CLI's new command and exit codes (section 13.3); and the new config key for the enforcement declaration.
- **Version names.** `contracts: 'adr004-v1'` stays: it names the contract's revision, and v1 is what freezes (`CONTRACTS`, `src/conformance/report.ts:17`). `SUITE_VERSION` goes from `1` to `2` (`:15`), because checks are added (the response hook, watch records, the flow extractor, the unknown-phase rule). Both are typed `number` and `string`, so typed callers don't break (`docs/contracts.md` section 14.1). A report records which suite and which contract it ran, so an adapter can say "passes suite 2 of adr004-v1".
- **Open point for the freeze:** adding "readers ignore a phase they don't know" to section 9.1, so a later `response` phase (Q8 (c)) is a minor addition. Q13.

---

## 9. The carry list (`20-PHASE-GATE.md` "Phase 21 carry list", eight items)

| # | Item | Placed |
|---|---|---|
| 1 | Set `sameUserCheckReady` to `true` after the check is built and tested, with the board's OK; change `test/release-guard.test.ts` in the same commit | Plan 21-15, last. Evidence that unlocks it: Q14 |
| 2 | The `argHash` decision | Q12; plan 21-09 |
| 3 | The provisional parts of section 0.4 (hook and context, watch-mode evidence, the check's report, the cross-tool adapter) | Q1 to Q3 and plan 21-03 (the check's report); Q4 to Q7 and plan 21-05 (watch); Q8, Q9 and plans 21-06, 21-07 (hook, context, labels); Q10 and plan 21-08 (cross-tool). All settled in `21-CONTRACTS-DRAFT.md` (plan 21-01) before code |
| 4 | The `toolError: true` flag on `completed` | Plan 21-04 (S): set when `result.isError === true` on a `completed` record: `reserve.ts:845-849` (`failed` and `completed`), the unreserved path `:918`, the run `src/approvals/run.ts:466-480` (`hold.failed`). Not on `uncertain` (the rule `hold.tool_error` says it) |
| 5 | Raise `SUITE_VERSION` and add checks | Plan 21-11; Q13 |
| 6 | Rule IDs for the reserved prefixes `response` and `watch` | Plan 21-04 names the first IDs with each plan's own; the vocabulary test (`test/evidence-vocabulary.test.ts`) and the catalogue (`docs/evidence-rules.md`) are updated by the plan that writes the ID. Proposed set: `response.error`, `response.timeout`, `response.unscreened`, `watch.would_deny`, `watch.would_hold`; `call`, `mcpack`, `run`, `schema`, `tool` still have none and stay reserved |
| 7 | Freeze ADR-004 | Plan 21-14; Q13 |
| 8 | MRTR revisit trigger (20-06): revisit when an `@modelcontextprotocol/*` 2.x release adds another protocol revision | Check at the start and at the close. As of 2026-12-13 `npm view @modelcontextprotocol/server version` prints 2.5.0, the version of Phase 20's close; whether 2.5.0 adds a revision beyond 2026-07-28 isn't verified here. Also the MCP-tasks check (`MCP-TASKS-FOR-HOLDS.md`, "Checks at phase close"): due at Phase 21's close |

**The Phase 22 list stays out** (section 1). Two items of it interact with Phase 21 and are worth a line in the plans: item 14 (encoding CPU, priority lane) is triggered by this phase's latency result; item 5 (`policyHash` from `manifest check --json`) would let the new example's auditor bind records to the manifest.

---

## 10. Plan outline (draft)

**Sizes:** S about 1 engineer-day, M 2-3, L 4-6. A plan has 3 to 8 files. `src/serve.ts` (2,841 lines) and `src/pipeline/stages.ts` are edited by several plans, so those merge in the order below. Phase branch `feat/21-response-watch`; plan branches `plan/21-NN-<slug>` merged into it without asking; the phase PR's merge into `main` stops for the board (D-21-01).

| Wave | Plans | Gate to the next wave |
|---|---|---|
| **1** | 21-01 (board) contracts draft and sign-off (CTO, after the answers); 21-02 mode plumbing; 21-04 scores into evidence, `toolError`, first rule IDs; 21-09 `argHash` | 21-01 signed |
| **2** | 21-03 the enforcement check (M-L); 21-05 watch mode in the pipeline (L); 21-06 session state, reach and data-class labels (M-L) | merged |
| **3** | 21-07 the response hook (L); then 21-08 cross-tool mechanism and `FlowDetector` (M-L) | merged |
| **4** | 21-10 the invariant property tests (M); 21-11 conformance suite v2 (M); 21-12 the watch example and the separate-user CI job (M) | merged |
| **5** | 21-13 docs (M); 21-14 the freeze (S-M); 21-15 (board) close-out, latency run, release switch | board checkpoint and merge approval |

**21-01 (board) Contracts draft** (CTO; S-M). `21-CONTRACTS-DRAFT.md` from the board's answers: `ResultProjection`, `ResponseContext`, `ResponseOutput`, `CallContext.session`, the bounds; the watch evidence form and rule IDs; the `config.enforce` key and the check's report; the metric and writer-record fields; `FlowDetector`; the `argHash` rule; the suite's added checks; the status text of the freeze. Like 20-01: independent review before sign-off.

**21-02 Mode plumbing** (M). Configured versus effective mode (D-21-04). *Files:* `src/identity/config.ts`, `src/identity/static.ts`, `src/identity/resolver.ts`, `src/serve.ts`, `src/types.ts`, `src/pipeline/stages.ts`, `src/approvals/run.ts`, `src/plans/plan-store.ts`, `src/metrics.ts`; tests (`test/identity-*.test.ts`, `test/serve.test.ts`, `test/metrics.test.ts`). *Acceptance:* `mode: 'watch'` accepted; the three context sites pass the effective mode; admission rules use the configured mode; `copy.mode` reported; the D9 buffer takes `watch` from the effective mode; no behavior change in enforce; the old refusal text is gone from the CHANGELOG's notes.

**21-03 The enforcement check** (M-L). `src/enforce/` (report type, the checks, Linux and macOS process readers, an injectable environment), the start-up call in `startAssembled` before `openJournal`, the log line and its hourly repeat, the metric, the `config.enforce` key, the manifest and configuration files' owner and mode checks, `mcpack enforce check`. *Files:* `src/enforce/*.ts` (3-4), `src/serve.ts`, `src/bin` or `src/journal/tool.ts`, `src/manifest/manifest.ts`; tests T-J4 (i)-(vii), T-J5, T-J6, T-J2 in watch mode. *Acceptance:* each check has a pass and a fail case through seams; a failed check starts in watch with the named reason; configured `'watch'` skips it; T-J2: a rewritten journal with a declared store refuses startup in watch mode too. Board stop: a new public config key and CLI command (D-21-05).

**21-04 Scores into evidence, `toolError`, first rule IDs** (S-M). Pass `decision.scores` through `PipelineOutcome` into `authorized`, `denied` and `held` records (`src/pipeline/stages.ts`, `src/holds/admit.ts`, `src/gate.ts`, `src/state/records.ts`); `toolError: true` on `completed`; catalogue and vocabulary entries. *Files:* about 6 src files, `docs/evidence-rules.md`, `test/evidence-records.test.ts`, `test/evidence-vocabulary.test.ts`. *Acceptance:* a configured engine's scores appear in the record, capped as `PERSISTED_LIMITS.scores`; `toolError` only on `completed` with `isError`; readers of the journal verifier and sink are unchanged.

**21-05 Watch mode in the pipeline** (L). Shadow evaluation, forward as sent, no `_meta`, the unreserved dispatch for every tool, marker rule IDs, `declare_intent` in watch, the approver listener refusal, D9 public. *Files:* `src/pipeline/stages.ts`, `src/gate.ts`, `src/pipeline/reserve.ts`, `src/plans/declare.ts`, `src/serve.ts`, `src/approver/listener.ts`; tests T-W-bytes (in-process echo upstream), T-W-verdicts. *Acceptance:* zero calls blocked on risk over the scripted set and 10,000 seeded calls; role-denied still denied; the ledger comparison equal.

**21-06 Session state, reach, data classes** (M-L). The session record, `CallContext.session`, labels in the rulebook (types, validate, manifest pins, policy hash unchanged for unlabelled rulebooks), the rulebook session condition, ADR-001's snapshot list. *Files:* `src/state/records.ts` (or a new `src/session/`), `src/rulebook/{types,validate}.ts`, `src/engine/rule-engine.ts`, `src/pipeline/stages.ts`, `src/journal/compaction.ts` (carry the key class), `test/rulebook.test.ts`, `test/compaction.test.ts`. *Acceptance:* reach and drift survive reopen, compaction and another copy's catch-up; an unlabelled rulebook's `policyHash` is byte-identical to before; the latency gated cell reports the extra read.

**21-07 The response hook** (L). `ResultProjection`, `runResponseEngine`, the output check, the merge, the call sites (direct, run on approval, re-dispatch), `response.*` rule IDs. *Files:* `src/contracts.ts`, `src/engine/risk-engine.ts`, `src/gate.ts`, `src/pipeline/reserve.ts`, `src/approvals/run.ts`, `docs/contracts.md`; tests (timeouts, throws, malformed output, bounds). *Acceptance:* a throwing or slow hook never blocks the result and adds `response.unscreened`; the raw result never reaches an engine; zero cost with no hook.

**21-08 Cross-tool mechanism and `FlowDetector`** (M-L). Digest ledger in the session, `ctx.session.flow`, the `flow` rulebook rule, the extractor interface. *Files:* `src/session/flow.ts`, `src/rulebook/*`, `src/engine/rule-engine.ts`, `src/contracts.ts`, `docs/contracts.md`; tests. *Acceptance:* an exact copy of a result value into another tool's arguments is found and held in enforce, recorded in watch; no raw value is stored.

**21-09 `argHash`** (S-M). Option (A) of section 7. *Files:* `src/approvals/run.ts`, `src/pipeline/reserve.ts`, `docs/contracts.md`, `docs/evidence.md`, `examples/e2e/run.ts` (auditor), `test/run-on-approval.test.ts`. *Acceptance:* every record of a held call, run included, has the hold's content hash; reconcile unchanged.

**21-10 Invariant property tests** (M). Section 6. *Files:* `test/invariants-scores.test.ts`, `-floors`, `-hard-rules`, `-reach` (or one file), a small shared harness. *Acceptance:* 10,000 seeded cases each; negative controls fail.

**21-11 Conformance suite v2** (M). `SUITE_VERSION` 2; checks for `evaluateResponse` (determinism over seeded projections, output check, bounds, timeout) and for watch-mode records (marker IDs, no blocked outcome, `authorized` order); the flow extractor's determinism. *Files:* `src/conformance/{engine,report,contexts,seeded}.ts`, `docs/contracts.md` section 14, `test/conformance*.test.ts`.

**21-12 The watch example and the separate-user CI job** (M). `examples/e2e` gains `--mode watch`; a ledger comparison against a gate-off run; a CI job that creates a gate user and runs the enforce flow through it (T-J4 (ii)), and the same files as the runner's own user giving watch (T-J4 (i)). *Files:* `examples/e2e/{run,gate,ledger}.ts`, `.github/workflows/ci.yml`, `test/e2e-*.test.ts`.

**21-13 Docs** (M). `docs/enforce-mode.md` (the separate user, Linux, macOS, WSL, the declaration, the `sudo` condition, approvals from another device or account), `docs/watch-mode.md`, the response hook and session state in `docs/evidence.md` and `docs/contracts.md`, README and `docs/docs.md` (`cmp` stays equal), CHANGELOG.

**21-14 The freeze** (S-M). Status text, remove `PROVISIONAL`, the unknown-phase sentence, the test, `docs/contracts.md` section 0.

**21-15 (board) Close-out** (M). Local gate, mirror of every CI job (the standing rule), the judged latency run on the board machine (Node 22.23.3, idle), MCP-tasks and MRTR checks, the board's OK to set `sameUserCheckReady`, `package.json` and `test/release-guard.test.ts` in one commit, the phase gate record.

---

## 11. Order and dependencies

0. Board answers (`21-CONTEXT.md`), then 21-01.
1. 21-02 first among the code plans (every other plan reads the effective mode); 21-04 and 21-09 are independent of it.
2. 21-03 needs 21-02; 21-05 needs 21-02 and 21-04; 21-06 needs 21-04.
3. 21-07 needs 21-06 (session) and 21-04; 21-08 needs 21-07.
4. 21-10 needs 21-05, 21-06, 21-07; 21-11 needs 21-05 and 21-07; 21-12 needs 21-03 and 21-05.
5. 21-13 and 21-14 last; 21-15 closes.
6. `src/serve.ts` merge order: 21-02, 21-03, 21-05, 21-06.

---

## 12. Risks

- **Latency on the durable path.** Reads and writes per call (session key, scores in records, the response batch). Mitigation: zero cost when unused; a judged gated and durable run at close; Phase 22 items 2 and 3 as the answer if the margin erodes (the N=1 margin was already thin: 0.952 ms against 1 ms, STATE.md).
- **Contracts change once more.** Mitigation: the draft is signed first (21-01) and independently reviewed; the freeze test.
- **Every same-user run becomes watch.** Tests, the example, CI, and developers' laptops. Mitigation: seams for unit tests; a real second user in CI; docs that lead with watch mode as the laptop mode (Q2).
- **A check that proves less than it claims.** Mitigation: the declaration is named in the report as `declared`, never `pass`; the docs say what it commits to; the log line says which checks passed, which were declared.
- **The `_meta` decision (Q7)** reverses RA-11 if answered (b).
- **Watch under-reports cumulative caps (Q5 (a)).** Mitigation: said in the docs and the evidence docs.
- **Detector privacy.** A response detector sees bounded result text. Mitigation: the projection, the caps, no raw `result`, and docs for adapter authors.
- **Session record growth and contention.** Mitigation: the bounds in 4.3; writes only on change; per-person turns (D-18-46) already serialize one person's calls.
- **Time on WSL2.** Session expiry and the hourly log use the steady or the gate clock, never `Date.now` alone (D-18-51; the board's machine steps back about 2.6 s every 32 s).

---

## 13. Not verified

- **WSL interop.** That a Windows-side process can run `wsl.exe -u <distro user>` without a password is from general knowledge; `wsl.exe` isn't on this machine's PATH (interop is enabled in `/etc/wsl.conf`). To check on the board's machine before the docs claim it.
- **macOS.** The process readers (`ps`), `sysadminctl` user creation in `macos-15`, and `sudoers` readability there are not tried.
- **Container groups.** That membership of the `docker` group is root-equivalent is general knowledge; this machine's user is in that group (checked with `id`), which is why the declaration lists it.
- **SDK 2.5.0** protocol revisions (carry 8): the version number was read, the release's content was not.
- **Latency cost** of the session read and the response batch: not measured; the plan 21-06 and 21-07 acceptance include a quick latency cell, the judged run decides.
- **Whether a CI runner lets a job create a user** and run a process as it with the runner's passwordless `sudo` (Linux certainly; macOS likely): a spike in 21-12 settles it, and Q2 doesn't depend on the answer.
- **The `docs.md` `cmp` and the nav** for new docs pages: follow Phase 20's pattern, not re-read here.
