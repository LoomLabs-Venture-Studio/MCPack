# Phase 21: Contracts draft (D-21-03, plan 21-01)

**Status:** DRAFT for the board, revised twice on 2026-12-14 after two rounds of independent review (D-21-21). Two reviews of the first draft (`05e77dd`) and of the first revision (`01e72f9`) withheld sign-off; this second revision builds the CTO's decisions on the second round's findings, and §18 answers every finding of both rounds. Written from the board's answers to Q1–Q14 and its "Not covered by the questions" list (`21-CONTEXT.md`, "Board answers (2026-12-13 to 14)"); where a board answer differs from the earlier recommendation in `21-CONTEXT.md`, the answer is what this draft builds. Where this revision changes a board answer's behaviour, §1.3 names it as an amendment for the board.
**What this is:** every contract change Phase 21 makes before ADR-004 is frozen for 2.0.0:
- the separate-OS-user check: its configuration, the root-controlled launch chain, its report, log lines, metric, writer-record field, the per-generation mode pin and the handover fence (§2);
- watch mode: what still blocks, the `wouldBe` field, plans, quotas, D9, duties (§3);
- the caller's and the upstream's `_meta`, which reverses RA-11 (§4);
- the response hook, its projection and its cooperative deadline (§5);
- sessions, reach, data classes, pending screens and loss flags, and required approvals for multi-engine holds (§6);
- cross-tool rules and `FlowDetector` (§7);
- the four guarantees (§8);
- `argHash` (§9);
- scores, record fitting, `toolError`, rule IDs, reserved prefixes (§10);
- the freeze, `SUITE_VERSION` 2 and its checks (§11);
- the items no question covered (§12);
- Appendix B additions (§13), the board's live test and the test suites Phase 21 ships (§14), open items (§15), the review response (§18).

Plans 21-02 to 21-15 build from this text. Where code and this text disagree after sign-off, the code changes, or the question goes back to the board.
**Code baseline:** `plan/21-planning` at `ed3dd72`, which is `main` at `a58cc87` plus the Phase 21 planning files; no file under `src/` differs. File:line references are to that commit. The MCP SDK facts are from the installed `@modelcontextprotocol/server`, `client` and `core` 2.4.0 (the peer floor, `package.json:52-54`), read in the main checkout's `node_modules`, since the worktree has none.
**Reads with:** `docs/contracts.md` (ADR-004 v1; §0.4 lists the six provisional parts), `21-CONTEXT.md`, `21-RESEARCH.md`, ADR-001 §4.8 and decisions 10 and 11, ADR-003 §1 and §5, `docs/evidence-rules.md`, the signed `20-CONTRACTS-DRAFT.md` (whose form this follows).

---

## 1. Scope, marks and amendments

### 1.1 Marks

The marks of `docs/contracts.md` §0.1, unchanged, except that **[PROVISIONAL]** disappears at the freeze (§11):

| Mark | Meaning |
|---|---|
| **[PUBLIC, STABLE]** | Part of the 2.0.0 API or a format other software reads. After 2.0.0 it changes only in a major release. A minor release may add optional fields, new union members only where the contract says readers must ignore unknown ones, and new exports |
| **[DOCUMENTED]** | Operators see and rely on it (message wording, file names, rule IDs, heuristics), but software shouldn't parse its wording or depend on its exact output. A minor release may change it, with a CHANGELOG note |
| **[INTERNAL]** | May change without notice |

**Open and closed unions** (a 2.x rule, §11.4): a union this draft marks **open** ends in `(string & {})`, and readers ignore a value they don't know: `WouldBeStage`, `UnscreenedReason`, `cumulativeSkipped`'s items, the enforcement check IDs in `reason`, `ConformanceProperty`, `ConformanceReport.kind`. Every other union is closed (`GateMode`, `Outcome`, `ApprovalRefusal`, the known record phases).

### 1.2 The six provisional parts, and where this draft settles each

| v1 §0.4 item | Settled in |
|---|---|
| 1. `evaluateResponse` and `ResponseContext`, the bounded projection, timeout and throw rules, per-principal drift and reach on `CallContext`, data-class labels | §5, §6 |
| 2. Watch-mode evidence: "would have denied", D9's watch `gap` record, quotas in watch | §3 |
| 3. The separate-OS-user check's report: the writer-record field, the metric, the log line | §2.5 |
| 4. The cross-tool-rules adapter's name and shape | §7 |
| 5. The `toolError` flag | §10.3 |
| 6. What `argHash` covers | §9 |

### 1.3 Amendments outside v1 §0.4

v1 §0.4 says Phase 21 may change the six parts "and nothing else". These need more. Each is named here for the board's explicit OK; the sections give the text. A-9 to A-17 came with the first revision; A-18 to A-20 are new in this one, and A-6, A-9, A-10, A-12, A-16 and A-17 changed.

| # | Amendment | From | What it touches | Section |
|---|---|---|---|---|
| A-1 | **Caller and result `_meta`.** The gate forwards some caller `_meta` keys, relays progress, filters result `_meta`, and records what it did in a new optional caller-record field `meta`; a tool rule gains `meta`, the per-tool allow-list; build-mode handlers gain `ctx.meta` and `ctx.reportProgress` | Q7 (reverses RA-11) | v1 §4 (a new §4.5), §9.1 (`CallerEvidenceRecord.meta`, `MetaEvidence`), §12 (the rulebook), `MCPackHandlerContext` (`src/types.ts:416`); ADR-003 §5's RA-11 text and D-18-17; `docs/proxy.md:63`; the example's ledger check | §4 |
| A-2 | **Rulebook additions beyond data-class labels:** session conditions in `denyIf` and `hold.when`, `flow` rules on the receiving tool | Q9, Q10 | v1 §12 (the rulebook, sealed in the manifest); the policy hash of a rulebook that uses them | §6.6, §7.6 |
| A-3 | **Unknown phases:** `verifyEvidenceChain` and the journal's reader accept a record of a phase they don't know; §9.1 gains "readers ignore a phase they don't know"; a typed wire-reader record for them | Q13 | v1 §9.1, §9.7 ([PUBLIC, STABLE] behaviour); `src/evidence/verify.ts:130`; `src/journal/format.ts:538` | §11.3 |
| A-4 | **`RESERVED_RULE_PREFIXES` gains `flow` and `session`** | Not covered, item 2 | v1 §3.4 (its own rule lets the list change until 2.0.0; named because an engine or rulebook ID under them becomes malformed) | §10.5 |
| A-5 | **Metrics beyond the check's report:** `wouldDeny` and `wouldHold` in `decisions` and in `plans`, and a `responses` section | Q6, Q8, Q13 | v1 §13.1 (`MCPackMetrics`, `v` stays 1) | §3.9, §5.8 |
| A-6 | **Multi-engine holds bind every engine's complete obligation:** the re-check compares the complete engine-qualified obligations (rules, role, alternates) by digest and reads the current session; each obligation is a required approval (A-18) | Q9 | v1 §3.2 ("`hold` must fire exactly the recorded rule IDs and approver role") | §6.8 |
| A-7 | **ADR-001 amendments** (Appendix C, not ADR-004): watch mode needs the journal (ADR-001 line 100 allowed the in-memory store for it); a `sudo` rule whose run-as list is `ALL`, or a `doas` rule `as root`, is an administrator's right covered by the declaration (FU-15, the board's note on Q2); the writer record names the reason (T-J4 (i); the board's OK in Q14) | Q2, Q14; D-21-04 | ADR-001 §4.2 line 100, §4.8 step 2 | §2.3, §3.10 |
| A-8 | **The writer record gains `enforcement`.** §0.4 item 3 names "the writer-record field", so this is inside §0.4 for ADR-004; it is listed because the writer record is a signed, closed format (`19-FORMAT-DRAFT.md` §2.3; `WRITER_KEYS`, `src/journal/format.ts:338-352`, `:578`) | Q14 | `19-FORMAT-DRAFT.md` §2.3 | §2.5 |
| A-9 | **One effective mode per deployment and generation,** pinned in the journal by the first copy that opens the generation. A copy whose effective mode differs **refuses to start**, in both directions. A solo copy still falls back to watch. The pin is written with the writer record, checked before a key switch can run and before the upstream starts; an older generation's batches are fenced after a newer writer record. This changes Q1's behaviour for deployments of several copies: a copy that would have fallen back beside enforce copies now stops | Q1 (changed for several copies); not covered, item 1 | ADR-001 §4.8 step 3; `19-FORMAT-DRAFT.md` (a new state key) | §2.6, §12.1 |
| A-10 | **A root-controlled launch chain and a strict reading of privilege rules.** The launcher, a system unit or property list, the script and every file it loads are root's, and fix the working directory, the environment and the command line **before Node starts**; the in-process comparison confirms it, and can't replace it, because a preload runs before it. A `sudo` grant passes only with an explicit empty argument string and no `SETENV`, and with no `Defaults` keeping a loader name; a `doas` grant only with bare `args` and no `keepenv` or `setenv`; a `doas` rule without a target, and a readable line the reader can't judge, fail | Q1, Q14 (T-J6) | ADR-001 §4.8 (a) and step 2 | §2.2, §2.3 |
| A-11 | **The response hook's and the flow extractor's 1 s deadline is cooperative.** A synchronous adapter can't be pre-empted, as `evaluateCall` can't today; core bounds what it hands over and reads back, and the work it keeps outstanding, but doesn't isolate execution in 2.0 | Q8 | v1 §3.2 (the engine's time limit, now stated for all three hooks) | §5.3 |
| A-12 | **Pending screens and loss flags are conservative.** A screen still on its way makes the person's flow-protected receivers act as if the call's classes had matched while its execution can still settle; a result lost to screening (a crash mid-call, a lost settlement, an overflow, a failed extractor) leaves a loss flag that does the same **for 24 hours after it was set, absolute.** At most 64 markers per person; enforce refuses past them (`session.pending_limit`). The cost: after a lost screen, that person's flow-protected calls are held or denied for up to a day | Q8, Q9, Q10 | v1 §3.6–§3.7 (new) | §6.3, §7.6 |
| A-13 | **Admission beyond watch:** the static principal over HTTP is refused in every mode, gated or not; `config.flowDetector` needs a gated deployment and a manifest naming exactly its `name@version`; the sealing check (`assertSealed`) applies in both modes | D-21-04 | v1 §12; `src/identity/static.ts:105-117`, `src/serve.ts:958-968` | §3.10, §7.8 |
| A-14 | **Watch copies and approvals:** `ApprovalRefusal` gains `'watch_mode'`; `listener.whenActive()` rejects at once in a watch copy; in an enforce copy the approver socket's temporary-directory fallback is refused | Q3 | v1 §6 (`ApprovalRefusal`, a closed [PUBLIC, STABLE] union), §7.2 | §3.6, §2.8 |
| A-15 | **Result `_meta` loses MCP-reserved keys too.** Q7 said "minus MCPack keys and host-action keys"; this also removes the upstream hop's MCP-reserved keys (`io.modelcontextprotocol/*`, `mcp/*`), which belong to that hop | Q7 (widened) | v1 §4.5 (new) | §4.7 |
| A-16 | **Journal format additions:** the mode pin (`mcpack/mode`); the carry index of a key switch paged and versioned (`mcpack/carried` `{ v: 1, epoch, pages }` and `mcpack/carried/<n>`, today one record in one frame); the `session/`, `pending/` and `flow/` state keys; watch's actual and simulated admission keys; `mcpack/watch-loss`; the marker files `<journal.dir>/unrecorded/<writer>` | Not covered, items 1, 6 | `19-FORMAT-DRAFT.md` §2.3 and §5 (state keys); `src/journal/file-store.ts:1989` | §2.6, §3.3, §3.7, §6.5 |
| A-17 | **Public types:** `UnknownPhaseRecord`, `EvidenceWireRecord` and the guard `isKnownEvidenceRecord`; sink input (`EvidenceSink.write`) and probe output typed as wire records; `WouldBeStage` a string union; `RiskEngine.flowFingerprints?`; new required `MCPackMetrics` members, which break code that constructs `MCPackMetrics` objects (fixtures); from 2.0.0, new members are optional | Q13 | v1 §0.2, §9.1, §9.4, §3.1, §13.1 | §11.3, §11.4 |
| A-18 | **Call holds with several required approvals:** one `ApprovalRequirement` per engine obligation, met by its role or its alternates; per-requirement grants; the run started by the final grant only; `HoldStatement.approvals`, `HoldView.approvals` and `decisions`, a call hold event's `approverRoles`; `approval.approved_partly` and `approval.already_decided` widened to call holds | Q9 | v1 §6 (approvals), §7 (`HoldView`, `HoldStatement`), §8 (hold events), signed in Phase 18 | §6.8 |
| A-19 | **`config.enforce.require`:** a deployment may make a failed separate-OS-user check refuse startup instead of falling back to watch. Off by default, so Q1's fallback stands; recommended for production | Q1 (an opt-in beside it) | ADR-001 §4.8 step 3 | §2.2, §2.5 |
| A-20 | **Retired content keys are required while live state needs them:** startup refuses when a retired key that a live session record or flow page still needs isn't loaded | Not covered, item 6 | v1 §10 (key switches); `docs/journal.md` "Switching keys" | §6.5 |

### 1.4 Configured mode and effective mode

Every section below uses these two words (D-21-04, kept by the board's answers):
- **Configured mode:** `config.mode`, `'enforce'` (the default) or `'watch'`. It governs **admission**: what startup requires (a complete rulebook, keys, a sealed manifest, a journal, no static principal over HTTP). The same configuration is valid in both modes (§3.10).
- **Effective mode:** what this copy **blocks**. `'enforce'` only when the configured mode is `'enforce'` and the separate-OS-user check passed (§2), or the check doesn't apply (a roles-only deployment, §2.1). Otherwise `'watch'`, unless `config.enforce.require` is set, when a failed check refuses startup instead (A-19).
- **One effective mode per generation** (A-9): the first copy that opens a generation's journal pins its effective mode; a later copy of that generation whose effective mode differs refuses to start (§2.6). So watch and enforce never share a generation's plans, admission capacity or sessions' decisions.
- **A fallback never loosens admission.** A copy whose check failed starts in watch mode with everything enforce mode would have required.
- **What carries the effective mode:** `CallContext.mode` and `PlanContext.mode` (today hard-coded `'enforce'` at `src/pipeline/stages.ts:761`, `src/approvals/run.ts:375`, `src/plans/plan-store.ts:766`), D9's buffer (`watch`, `src/serve.ts:615`), the writer record's `mode`, the mode pin, `metrics().copy.mode`.
- **What carries the configured mode:** the configuration fingerprint (§12.1), `metrics().copy.enforcement.requested`, the writer record's `enforcement.requested`.
- `resolveGateMode` (`src/identity/config.ts:150-159`) accepts `'watch'`; its refusal text goes.

---

## 2. The separate-OS-user check (Q1, Q2, Q14; v1 §0.4 item 3)

### 2.1 When it runs, and what it decides

- **It runs** at startup, in every mode of serving (build, wrap, proxy), when the configured mode is `'enforce'` and the deployment is gated: it has a rulebook (inline, or the sealed manifest's) or a risk engine. Gating is known only once the manifest is read, so the manifest is read first (§2.4). Today `gated` is computed in `assemble` (`src/serve.ts:582-588`).
- **It doesn't run** when the configured mode is `'watch'` (the effective mode is `'watch'`), or for a roles-only deployment, whose blocking is the same in both modes (identity and roles; §3.1). Both report `checked: false`.
- **It decides the effective mode:** `'enforce'` when no check below is `fail`; otherwise `'watch'`, naming the first failed check in the order of §2.3's table (ADR-001 §4.8 step 3), **unless `config.enforce.require` is `true`**, which makes a failed check refuse startup instead (§2.2; A-19; off by default, so Q1's fallback stands).
- **What refuses startup,** in either mode: what refuses it today (a journal directory, key file or manifest this user can't use, `src/journal/dir.ts:107-119`, `src/keys/file-provider.ts:58-74`, `src/manifest/manifest.ts:445-460`; the tamper alarm, ADR-001 §4.8 step 4: a declared checkpoint store that can't be reached or doesn't verify refuses startup in watch mode as in enforce mode; T-J2, T-J4 (v)–(vii)); and, new: a malformed `config.enforce` (§2.2), a failed check under `require: true`, the mode pin (§2.6), and a content key a live session still needs (§6.5).
- **Statuses.** Each check ends `pass`, `fail`, `declared` or `unreadable`:
  - `pass`: the check saw what it needs to see, and it was right;
  - `fail`: it saw something wrong, or something it can't judge (a readable `sudoers` line it doesn't understand);
  - `declared`: it saw something only the operator's declaration can answer (an administrator's grant, WSL's Windows side);
  - `unreadable`: it couldn't see (a `sudoers` file it can't read, a process table it can't read).
  `declared` and `unreadable` are never shown as `pass`, in the log line, the CLI or the docs. They don't lower the mode on their own: the `declaration` check, which must pass for enforce, is what covers them.

### 2.2 `config.enforce` and the root-controlled launch chain **[PUBLIC, STABLE]** (A-10, A-19)

A new key of the shared configuration (`MCPackConfig`, `MCPackServerConfig`, `MCPackProxyConfig`; `src/types.ts`; exported from `@llvs/mcpack`). Unknown keys inside it are refused at startup, as everywhere (v1 §12).

```ts
/**
 * The separate-OS-user check's configuration (docs/contracts.md §13.4; ADR-001 §4.8). Checked whenever it is given;
 * used when config.mode is 'enforce' (the default) and the deployment has a rulebook or a risk engine. Without it,
 * such a deployment starts in watch mode, its `launcher` and `declaration` checks failing.
 *
 * @since v2.0 (Phase 21)
 */
export interface EnforceConfig {
  /**
   * true: a failed check refuses startup instead of falling back to watch mode. Default false (ADR-001's fallback).
   * Recommended for every deployment whose upstream acts on real systems with real credentials.
   */
  readonly require?: boolean;
  /**
   * How the gate is started. The guarantee is the root-controlled launch chain's: root-owned files that fix the
   * working directory, the environment and the command line before Node runs anything. The gate compares what it
   * sees with these fields to confirm it; that comparison can't replace the chain, because a preload
   * (`--require`, `--import`, NODE_OPTIONS) would run before it.
   */
  readonly launcher: {
    /**
     * The launcher's absolute path: a root-owned executable that a sudo or doas grant names (§2.3). Required unless
     * a system service manager starts the gate directly.
     */
    readonly wrapper?: string;
    /** The system service manager's unit file or property list that starts the gate or the launcher, when one does: absolute, root-owned. */
    readonly serviceFile?: string;
    /** The working directory the launch chain sets: absolute. */
    readonly cwd: string;
    /**
     * `[process.execPath, ...process.execArgv, ...process.argv.slice(1)]`, element by element: Node's absolute path
     * first, then its flags, then the script's absolute path, then the script's arguments.
     */
    readonly command: readonly string[];
    /**
     * Every environment variable, and no other. A string must equal the value; `true` accepts any value, and only for
     * a name in `secretNames`.
     */
    readonly env: Readonly<Record<string, string | true>>;
    /**
     * The inert secrets the launch chain supplies (tokens, passwords for the upstream): names whose value never enters
     * the configuration. Never a name that changes what Node or the gate loads (docs/contracts.md §13.4).
     */
    readonly secretNames?: readonly string[];
  };
  /**
   * More paths the gate's user must own with no group or other access (docs/enforce-mode.md): configuration files
   * the gate reads, a relay's configuration, upstream credential files. Absolute; at most 64. The launch chain's
   * files are root's, in the trusted set, not here.
   */
  readonly paths?: readonly string[];
  /** The operator's declaration of what the check can't see. Each statement must be `true`; docs/enforce-mode.md says what each commits to. */
  readonly declaration: {
    /** No agent with a shell, nor any code an agent controls, runs as the gate's user. */
    readonly noAgentRunsAsGateUser: true;
    /**
     * No account an agent runs as can become the gate's user or root: no sudo, doas or su grant beyond the launcher
     * with no arguments, no administrator or container-runtime group. Administrators keep that right; no agent runs as
     * an administrator.
     */
    readonly agentCannotBecomeGateUser: true;
    /** The gate is started only through the launch chain in `launcher`. */
    readonly startedOnlyThroughLauncher: true;
    /** Approvals come from another device, or another account than any agent's. */
    readonly approvalsFromElsewhere: true;
    /**
     * WSL only, and required there: every Windows account that can start processes in this distribution is trusted;
     * no agent runs on the Windows side with access to it.
     */
    readonly windowsSideTrusted?: true;
  };
}
```

- **The launch chain is root's** (CTO decision; A-10): `launcher.wrapper`, `launcher.serviceFile`, the script (`process.argv[1]`) and the code it loads are in the **trusted set** (§2.3): owned by root, not writable by group or others, under directories the same. The gate's own files (the journal, the key file, the manifest, `paths`) are in the **private set**. A unit file or property list owned by the gate would let the gate's user change how it is started, and a service manager refuses non-root property lists anyway.
- **`command`:** element 0 is `process.execPath`, absolute; Node's flags follow; the script, absolute, follows them; then the script's arguments. The comparison is element by element.
- **Bounds:** `command` 1–64 elements of 1–4,096 bytes; `env` at most 64 names matching `[A-Za-z_][A-Za-z0-9_]{0,127}`, string values at most 4,096 bytes, 64 KiB in all; `secretNames` at most 16 names of `env`'s syntax; `paths` at most 64 absolute paths of at most 4,096 bytes; `cwd`, `wrapper` and `serviceFile` absolute, at most 4,096 bytes; no lone surrogate, no NUL. A violation is a startup error (`MCPack: config.enforce…`) in either mode.
- **Names that change what Node or the gate loads** [DOCUMENTED; the list only grows]: any name starting `NODE_`, `LD_`, `DYLD_` or `npm_`, and `PATH`, `HOME`, `TMPDIR`, `ENV`, `BASH_ENV`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `OPENSSL_CONF`, `OPENSSL_MODULES`. They are never in `secretNames`: absent, or fixed.
- **The reference launcher** (`docs/enforce-mode.md`; root:root, mode 0755, in a root-owned directory). It supplies secrets itself, from a root-owned file readable only by root (mode 0600), so no secret passes through the caller:

  ```sh
  #!/bin/sh
  cd /srv/mcpack-gate || exit 1
  UPSTREAM_TOKEN=$(cat /etc/mcpack-gate/upstream-token) || exit 1
  exec /usr/bin/env -i PATH=/usr/bin:/bin HOME=/srv/mcpack-gate UPSTREAM_TOKEN="$UPSTREAM_TOKEN" /usr/bin/node /opt/mcpack-gate/gate.mjs
  ```

  The code (`/opt/mcpack-gate`, its `node_modules` included) is root's; the working directory and the private files (`/srv/mcpack-gate`: the journal, the manifest, the key file) are the gate's user's, outside the code tree. Whatever starts it, the caller's arguments and variables never reach Node. A service manager's unit does the same with its own directives (`docs/enforce-mode.md` gives a systemd unit and a launchd property list).
- **`require: true`** (A-19): recommended for production, where a fallback would forward calls on real credentials unguarded; off by default, so a misconfigured laptop or test still starts, in watch. §15 item 26.
- **In the fingerprint** (§12.1): a digest of `config.enforce`, with `true` entries as `true` and string values as given.

### 2.3 The checks

The order is the order of evaluation and of `reason`. **Fixed IDs [PUBLIC, STABLE]**, an open set: a later release may add one, and readers ignore IDs they don't know.

| ID | What it checks | `pass` | `fail` | `declared` | `unreadable` |
|---|---|---|---|---|---|
| `root` | The process's real, effective, saved and file-system user IDs: `process.getuid()`, `process.geteuid()`, and the four fields of `/proc/self/status` `Uid:` on Linux; on macOS the saved ID from `/bin/ps -o svuid= -p <pid>` (an absolute path, an argument array, never a shell) | None is 0, and all are equal | One is 0; they differ (a set-user-ID start); or one can't be read (fail closed) | — | — |
| `privileges` | The gate's own groups and capabilities: its groups as the system resolves them (`process.getgroups()` named through NSS on Linux, `/usr/bin/id -Gn` on macOS, both with argument arrays) and, on Linux, `CapEff:` in `/proc/self/status` | No administrator group (`root`, `sudo`, `wheel`, `admin`) and no group of a container runtime or virtual-machine manager (the list in `docs/enforce-mode.md`; [DOCUMENTED], it only grows), no effective capability | One of those groups; a non-zero `CapEff` | — | The groups or `/proc/self/status` can't be read |
| `ancestor_user` | Every ancestor process, from the parent to the top of the tree (PID 1, or the PID namespace's PID 1, excluded): its real, effective and saved user IDs | No ancestor has the gate's user ID among them | An ancestor runs as the gate's user: the stdio client is the gate's user (T-J4 (i)), a launcher that doesn't `exec`, a shell or user-level service manager of the gate's user; a process that vanished mid-walk three walks running | — | Ancestors' IDs can't be read (`hidepid`) |
| `owner` | The private and trusted sets (below): owners of each path, of each component of the path as given and as resolved; on WSL, the file system each private path lives on | Private paths are the gate's user's, under components that are root's or the gate's user's; trusted paths, and every component above them, are root's; no private path inside the code tree; on WSL, every private path on the distribution's own (Linux) file system | Another owner; a private leaf that is a symbolic link; a missing path (except the journal directory before its creation, whose parent is checked); on WSL, a private path on Windows storage (a `9p` or `drvfs` mount in `/proc/self/mountinfo`) | — | `lstat` failed with `EACCES` |
| `mode` | The same sets' permissions, and on macOS their ACLs (`/bin/ls -lde`), the key file's included | Private paths have no group or other bit (`mode & 0o077 === 0`; on Linux this also masks every named ACL entry); trusted paths and every directory component aren't writable by group or others (`mode & 0o022 === 0`); no macOS ACL **allow** entry grants another user or group anything on a private path, or a write on a trusted one (**deny** entries, such as the system's own `group:everyone deny delete`, are ignored) | A group or other bit on a private path; a component or trusted path writable by group or others (a sticky directory such as `/tmp` included); such a macOS ACL allow entry | — | as `owner`; macOS ACLs that can't be listed |
| `launcher` | `config.enforce.launcher` against the process (§2.2): `process.cwd()`, the command line, the environment | Equal | Any difference; a `true` value for a name not in `secretNames`; `config.enforce` missing | — | — |
| `sudo` | `/etc/sudoers`, the files its `@include`, `#include`, `@includedir` and `#includedir` lines name, `/etc/doas.conf`: effective grants, after aliases, group membership (through NSS) and the `Defaults` that apply to them (global, user-, run-as-, host- and command-scoped) | Every file readable and judged, and no grant lets another user run anything as the gate's user except `launcher.wrapper` with no arguments and no environment of the caller's that changes what Node or the gate loads | A grant to run as the gate's user, its user ID, or a group the gate's user belongs to (`(:group)`), for anything else; a launcher grant that allows arguments (no `""`; `doas` without bare `args`), sets the caller's environment (`SETENV`, `doas` `keepenv` or `setenv`), or to which a `Defaults` applies `!env_reset`, `setenv`, or `env_keep` of a loader name (§2.2's list); a `doas` rule with no target; a readable line the reader can't judge | A grant whose run-as list is `ALL` or root, explicit or by default (`agent ALL=ALL`), or a `doas` rule `as root`: an administrator's right (FU-15) | A file that can't be read |
| `wsl` | Whether the system is WSL: `/proc/sys/kernel/osrelease` contains `WSL` (any case; this machine: `6.6.87.2-…-WSL2`), or `/proc/sys/fs/binfmt_misc/` has an entry whose name starts `WSLInterop` (this machine: `WSLInterop-late`) | Not WSL | WSL, and `declaration.windowsSideTrusted` not `true` | WSL, and `windowsSideTrusted: true`: a process on the Windows side may start a process in the distribution as a chosen user, so the trusted Windows accounts are the operator's word (not verified, §17; §2.9 item 3) | `/proc` can't be read |
| `developer_approver` | `config.developerApprover` | Not configured | Configured: a same-user convenience (TM-64; Q3: "the developer approver means watch mode") | — | — |
| `declaration` | `config.enforce.declaration` | Present, every required statement `true` | Missing, or a statement not `true` | — | — |

**The private set** (owned by the gate's user, no group or other access; ADR-001 §4.8 (a); T-J5):
- the journal directory (`journal.dir`, mode 0700) and **every existing entry** of it and of its `duties/`, `approver/` and `unrecorded/` subdirectories (the journal file, lock and heartbeat files, the approver socket, §3.7's marker files): not symbolic links, the gate's user's, files with no group or other bit, directories 0700;
- the key file's **directories**, when the key provider is `fileKeyProvider`: the provider keeps its path internal, so core records it in an internal `WeakMap` when the provider is made (`src/keys/file-provider.ts:35-52`). The key file itself stays the provider's to check, and a bad owner or mode refuses startup as today (`:58-74`); its macOS ACLs are checked by `mode` beside that;
- the manifest file (`config.manifest.file`);
- every path in `config.enforce.paths`.

**The trusted set** (owned by root, not writable by group or others, under directories the same): `process.execPath`; `launcher.wrapper`; `launcher.serviceFile`; the script (`process.argv[1]`, resolved); and **the code tree it loads:** the script's directory and the `node_modules` directories Node resolves the gate's imports from (MCPack's package among them, found from `import.meta.url`), walked in full, every file and directory root's and not writable by group or others, no symbolic link leading out of the tree, at most 100,000 entries (more fails the check). The walk confirms at startup what the launch chain relied on; the launch chain starts Node only on root-owned code (`docs/enforce-mode.md` says to install it so).

**How each path is checked:**
- Each component of the path **as given** is `lstat`ed; a component that is a symbolic link must itself be root's (or, in the private set's parents, the gate's user's), in a checked directory. Then each component of the path **as resolved** (`realpath`) is checked. Symbolic links among the parents (macOS `/var`, `/tmp`) are allowed this way.
- A private leaf is `lstat`ed: not a symbolic link.
- **Where MCPack reads the file** (the manifest; the key file through its provider), it opens it with `O_NOFOLLOW` and checks the descriptor with `fstat` (owner, mode) before reading, as `fileKeyProvider` already does (`src/keys/file-provider.ts:70-74`). The manifest reader today checks only "is a regular file" (`src/manifest/manifest.ts:452`). For the manifest, `O_NOFOLLOW` and the descriptor check apply only while the configured mode is `'enforce'`: a symbolic-linked manifest (`ELOOP`) is then read without it, and the copy runs in watch, `reason: 'owner'` (or refuses under `require`); a configured-watch deployment reads it as today.
- **The gate's own privileges** are the `privileges` check: a gate that could become root, or reach the container runtime, makes any lapse elsewhere worse (both reviews; open item 2).

**The `sudo` and `doas` reader** [code INTERNAL, behaviour as stated]. It judges effective grants: user, run-as, host and command aliases defined in the files read are resolved; group lists (`%group`, `(:group)`) are matched through NSS; included files are followed; every `Defaults` that applies to a grant (global, `Defaults:user`, `Defaults>runas`, `Defaults@host`, `Defaults!command`) is evaluated for it. Test vectors (gate user `mcpack-gate`, uid 997, in group `mcpack-gate`; `launcher.wrapper` `/usr/local/sbin/mcpack-gate-launcher`):

| # | Line | Result |
|---|---|---|
| 1 | `%sudo ALL=(ALL:ALL) ALL` | `declared` (administrators) |
| 2 | `alice ALL=(ALL) NOPASSWD: ALL` | `declared` |
| 3 | `agent ALL=(mcpack-gate) NOPASSWD: /usr/local/sbin/mcpack-gate-launcher ""` | `pass`: the launcher, with an explicit empty argument string |
| 4 | `agent ALL=(mcpack-gate) NOPASSWD: /usr/local/sbin/mcpack-gate-launcher` | `fail`: no `""`, so any arguments are allowed |
| 5 | `agent ALL=(mcpack-gate) NOPASSWD:SETENV: /usr/local/sbin/mcpack-gate-launcher ""` | `fail`: `SETENV` passes the caller's environment |
| 6 | `agent ALL=(mcpack-gate) NOPASSWD: /usr/bin/node` | `fail` |
| 7 | `agent ALL=(#997) ALL` | `fail` |
| 8 | `agent ALL=(:mcpack-gate) ALL` | `fail`: a run-as group the gate's user belongs to |
| 9 | `Runas_Alias GATE = mcpack-gate` then `agent ALL=(GATE) ALL` | `fail` (the alias resolved) |
| 10 | `agent ALL=(OTHERS) ALL`, `OTHERS` defined in no file read | `fail`: readable, and the reader can't judge it |
| 11 | `Defaults env_reset`; `Defaults env_keep += "LANG LANGUAGE LC_*"` (a common distribution default) | ignored: no loader name kept |
| 12 | `Defaults:agent !env_reset`; `Defaults env_keep += "NODE_OPTIONS"`; `Defaults!/usr/local/sbin/mcpack-gate-launcher setenv` | `fail` |
| 13 | `#includedir /etc/sudoers.d`, one file in it unreadable | `unreadable` |
| 14 | `permit nopass agent as mcpack-gate cmd /usr/local/sbin/mcpack-gate-launcher args` (doas) | `pass`: bare `args` allows no argument |
| 15 | `permit nopass agent as mcpack-gate cmd /usr/local/sbin/mcpack-gate-launcher` (doas) | `fail`: no `args`, so any arguments are allowed |
| 16 | `permit keepenv agent as mcpack-gate cmd /usr/local/sbin/mcpack-gate-launcher args`, or `permit setenv { NODE_OPTIONS } agent as mcpack-gate cmd … args` (doas) | `fail` |
| 17 | `permit agent as mcpack-gate` (doas, any command) | `fail` |
| 18 | `permit :wheel` (doas, no target: every user) | `fail` |
| 19 | `permit :wheel as root` (doas) | `declared` |
| 20 | `/etc/sudoers` mode 0440 root (this machine), the gate not root | `unreadable` |
| 21 | `agent ALL=ALL` (no run-as list: root by default) | `declared` |

The worst result across lines and files wins: `fail` over `unreadable` over `declared` over `pass`.

**Platforms:**

| Check | Linux | macOS | WSL |
|---|---|---|---|
| `root` | `getuid`, `geteuid`, `/proc/self/status` | `getuid`, `geteuid`; `/bin/ps -o svuid=` | as Linux |
| `privileges` | `process.getgroups()`, names through NSS (`getent group`), `/proc/self/status` `CapEff:` | `/usr/bin/id -Gn` (no capabilities) | as Linux |
| `ancestor_user` | `/proc/<pid>/status` (`PPid:`, `Uid:`; world-readable without `hidepid`) | `/bin/ps -o ppid=,uid=,ruid=,svuid= -p <pid>` up the chain (not tried on macOS, §17) | as Linux, inside the distribution |
| `owner`, `mode` | `lstat`, `fstat`, `realpath` | the same, and `/bin/ls -lde` for ACLs (not tried, §17); the journal on a local volume (`docs/journal.md`) | as Linux; private paths on the distribution's own file system, never `/mnt/c` (`/proc/self/mountinfo`) |
| `launcher` | `process.cwd()`, `execPath`, `execArgv`, `argv`, `env` | the same | the same |
| `sudo` | `/etc/sudoers`, its includes, `/etc/doas.conf`, NSS groups | `/etc/sudoers` (0440 root:wheel by default), `/usr/bin/id` | as Linux |
| `wsl` | `pass` | `pass` | `declared` with `windowsSideTrusted`, else `fail` |
| Native Windows | refused already (`src/journal/dir.ts:73-77`, `src/serve.ts:592-594`) | — | — |

**Known limits** (`docs/enforce-mode.md`): a gate whose parent exited before the check was reparented to PID 1 (or a subreaper) and shows no starter; a gate in a PID namespace sees only that namespace's ancestors. The declaration covers both. The board's own runs on WSL and macOS (§2.9 item 4) stay the acceptance for those platforms; seams don't replace them.

### 2.4 Startup order (not covered, item 4)

The effective mode is decided and authorised **before any upstream starts:**

1. **The configuration snapshot and its unknown-key check,** in all three modes, before anything else (`src/proxy.ts:335-337`; build and wrap mode move theirs ahead of the steps below, `src/build.ts:68`, `src/wrap.ts:74`).
2. **The manifest pre-flight:** the manifest is read and sealed (its hash checked) through its descriptor (§2.3), so gating is known.
3. **The check** (asynchronous, new), when configured enforce and gated: metadata only (`lstat`, `realpath`, `fstat` on descriptors it opens and closes, `/proc`, `/bin/ps`, `/bin/ls`, `/usr/bin/id`, `sudoers`, NSS). Under `require: true` a failed check stops here.
4. **The key load and the journal's open** (moved ahead of the upstream for this): the keys (the key file's descriptor checks, as today; a bad key file refuses startup), the fingerprint, then `openJournal`: recovery, the generation and fingerprint checks, **the mode pin** (§2.6) and the writer record, under the startup lock. A copy refused here has started nothing.
5. **The proxy upstream starts** (proxy mode; today it starts first, `src/proxy.ts:338`), or the wrapped server connects (wrap mode). The manifest's tool pins are checked against the tools it lists, as today; a drift refusal closes the journal and the upstream.
6. `assemble` (synchronous), given the sealed manifest, the report and the open journal; then the rest of `startAssembled`: the clock reset, evidence, hold events, duties (`src/serve.ts:2203-2290`).
7. **The startup lines** (§2.5), once the copy is ready to serve; the hourly timer starts.
- **Files created after the check** (the journal directory when missing, its lock and heartbeat files, the approver socket) are created by this user, 0700 or 0600, under checked directories.
- **The keyless early return** (`src/serve.ts:2214`): a deployment without keys has no rulebook and no journal, so it is ungated and the check doesn't run. It still reports `copy.mode` and `copy.enforcement` (§2.5).

### 2.5 The report: log lines, metric, writer record

**The startup line [DOCUMENTED],** stderr, never stdout (stdio's stdout is the protocol), once per copy when the check ran:

```
MCPack: enforce check: root pass; privileges pass; ancestor_user pass; owner pass (11 paths); mode pass; launcher pass; sudo unreadable (the declaration covers it); wsl pass; developer_approver pass; declaration pass. Tamper alarm: remote. This copy enforces.
```

`Tamper alarm:` is `remote`, `local (not off-machine)` or `none` (T-J4 (iv), (vi)): a local store never counts (ADR-001 §4.8 (b)), and no store changes the mode.

**The fallback line [DOCUMENTED],** `error` level, stderr, at startup and then every hour while the copy runs:

```
MCPack: error: enforce mode was requested, but this copy runs in WATCH MODE and blocks nothing on risk: the separate-OS-user check "<id>" failed (<detail>). See docs/enforce-mode.md.
```

**Under `require: true`** the same `<id>` and `<detail>` refuse startup instead [DOCUMENTED]: `MCPack: enforce mode is required (config.enforce.require), but the separate-OS-user check "<id>" failed (<detail>). See docs/enforce-mode.md.`

`<detail>` is fixed text per check, operator paths display-escaped, no secret and no environment value:

| ID | `<detail>` |
|---|---|
| `root` | `the gate runs as root` / `the gate's real, effective, saved and file-system users differ` / `the gate's saved user can't be read` |
| `privileges` | `the gate's user is in group "<group>"` / `the gate has effective capabilities` |
| `ancestor_user` | `process <pid> ("<name>"), an ancestor, runs as the gate's user <uid>; start the gate through the launcher, which must exec Node` |
| `owner` | `<path> belongs to user <uid>, not <expected owner>` / `<path> is a symbolic link` / `<component> belongs to user <uid>` / `<path> is on Windows storage` / `the code tree under <dir> has more than 100,000 entries` |
| `mode` | `<path> has mode <octal>; it must have no group or other access` / `<component> is writable by group or others` / `<path> has an ACL entry allowing another user or group` |
| `launcher` | `the working directory isn't config.enforce.launcher.cwd` / `the command line differs from config.enforce.launcher.command at element <n>` / `the environment has <n> names config.enforce.launcher.env doesn't list` / `…lacks <n> it lists` / `…has <n> values that differ` / `<name> may take any value but isn't in config.enforce.launcher.secretNames` |
| `sudo` | `<file>:<line> lets another user run something other than the launcher with no arguments as the gate's user` / `<file>:<line> can't be judged` |
| `wsl` | `this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true` |
| `developer_approver` | `config.developerApprover is set; the developer approver is a same-user convenience` |
| `declaration` | `config.enforce.declaration is missing or not every statement is true` |

- **The hourly timer** runs on Node's monotonic timers (never `Date.now`; D-18-51, WSL2's clock steps), is `unref()`ed, and stops in `destroy()` step 1 (v1 §15.1).
- **Configured watch** logs once at startup, never hourly:

  ```
  MCPack: watch mode (config.mode): this copy records what enforce mode would do and blocks nothing on risk.
  ```

**The metric [PUBLIC, STABLE]** (`MCPackMetrics.copy`, `src/metrics.ts:34`; `v` stays 1):

```ts
readonly copy: {
  readonly writer: number | null;
  readonly generation: number | null;
  readonly startedAt: number;
  /** What this copy blocks (docs/contracts.md §13.4): 'watch' when configured so, or when the separate-OS-user check failed. */
  readonly mode: GateMode;
  readonly enforcement: {
    /** config.mode. */
    readonly requested: GateMode;
    /** Whether the separate-OS-user check ran: false for configured watch and for a deployment with neither rulebook nor risk engine. */
    readonly checked: boolean;
    /** The first check that failed, by ID (docs/contracts.md §13.4); null when none failed or it didn't run. An open set: readers ignore IDs they don't know. */
    readonly reason: string | null;
  };
};
```

**The writer record [signed journal format; A-8].** `WriterRecord` (`src/journal/format.ts:154-174`) keeps `mode` and gains `enforcement`:

```ts
/** The copy's effective mode: what it blocks. */
readonly mode: 'enforce' | 'watch';
/** The separate-OS-user check as this copy ran it: as metrics().copy.enforcement. */
readonly enforcement: { readonly requested: 'enforce' | 'watch'; readonly checked: boolean; readonly reason: string | null };
```

- **The shape check** (`format.ts:577-581`, `checkWriter` `:393-411`) accepts exactly the new keys (`WRITER_KEYS`) or exactly the old ones (`WRITER_KEYS_V0`, a writer record written on unreleased `main` before Phase 21, read as `{ requested: mode, checked: false, reason: null }`), and refuses an inconsistent report:
  - `mode` is `'enforce'` or `'watch'`; `reason` is null or 1–64 bytes of `[a-z_]`;
  - `requested: 'watch'` needs `mode: 'watch'`, `checked: false` and `reason: null`;
  - `mode: 'enforce'` needs `requested: 'enforce'` and `reason: null`;
  - `requested: 'enforce'` with `mode: 'watch'` needs `checked: true` and a `reason`: only a failed check makes it (a roles-only deployment requesting enforce runs in enforce, §2.1).
- A journal written by Phase 21 can't be read by earlier code from `main` (the record is closed; B-21-4).
- `reason` is an ID only, never a path or detail: the log line has those.

### 2.6 One effective mode per generation (A-9; not covered, item 1)

- **The pin** [journal format; A-16]: a state key `mcpack/mode`, `{ v: 0, generation, mode, writer, ts }`. A journal always has a manifest (`JOURNAL_NEEDS_MANIFEST`, `src/serve.ts:1506-1508`), so `generation` is never null.
- **Written with the writer record, in one batch,** under the startup write lock, when the key is absent or names an older generation:
  - **on a normal startup,** in the startup batch that carries the writer record (`src/journal/file-store.ts:1672-1680`);
  - **on a startup that switches keys or the hash method,** where the writer record is deferred to `writeWriterRecord()` after the switch is announced (`:1676`, `:1998-2003`): the pin goes in that same deferred batch.
- **Checked before anything else acts on the journal:** right after the generation and fingerprint checks (`:1588-1594`) and **before the switch path** (`SwitchNeededError`, `:1596`), so a copy of the wrong mode never runs a switch. A recovered pin for the copy's generation is never re-elected.
- **Simultaneous first opens** are serialised by the startup lock: the second to take it finds the first's pin.
- **A later copy of that generation** whose effective mode differs refuses to start, before it serves anything and before its upstream starts (§2.4 step 4), in both directions [DOCUMENTED text]:

  ```
  MCPack: generation <g> of this deployment runs in <pinned> mode (pinned by writer <n>), but this copy would run in <mine> mode (<the failed check's ID, or "config.mode">); copies of one generation never mix modes. Start it as the first copy was started, or start a new generation. See docs/enforce-mode.md.
  ```

- **A solo copy still falls back to watch,** as Q1 says: it is the first, so it pins `watch`. A deployment whose upstream acts on production systems sets `config.enforce.require: true` (A-19), so its first copy refuses rather than pinning watch.
- **Getting back to enforce** after a fallback pinned `watch`: fix the cause and start a new generation (the manifest's `generation`, as for any configuration change; `docs/journal.md` "Configuration generations"). The pin is never cleared in place.
- **Handover between generations is fenced.** A copy of an older generation learns it was superseded when it next catches up (`docs/journal.md` "A newer configuration"); until then it could still decide. From Phase 21:
  - **an ordinary batch** whose own catch-up, under the write lock, finds a writer record of a newer generation is refused (`journal.superseded`), so no decision of an older generation commits after a newer generation's writer record, whatever its mode;
  - **an unrecorded watch dispatch** (D9, §3.7) is allowed only while the copy has caught up within the last second and found no newer generation; a copy that can't catch up (the journal failed) refuses instead;
  - **a new generation whose pinned mode differs from the previous generation's** serves its first call only once the journal shows no batch of an older generation for one second after its own writer record, so in-flight older dispatches settle first (a run on approval still in flight becomes, as today, a dead letter of its generation if its copy exits).
- **Compaction restates the pin,** as it restates `mcpack/writers`.
- **Consequences:** within a generation, watch and enforce never share plans, admission capacity or the decisions made on sessions. Plans that outlive their generation are fenced by `plan.watch_only` (§3.3). Watch plans also use admission records of their own (§3.3).
- **Tests:** both directions; both startup orders; two copies started at once; a deferred switch startup; a torn startup batch; a copy killed after the batch's `fsync` and before serving; a restart after compaction; an older-generation batch refused after a newer writer record; an unrecorded watch dispatch refused once superseded.

### 2.7 `mcpack enforce check` **[PUBLIC, STABLE]** exit codes; output [DOCUMENTED]

```
mcpack enforce check [--journal <dir>] [--keys <file>] [--manifest <file>] [--wrapper <file>] [--service-file <file>] [--script <file>] [--path <p>]... [--json]
```

- **A dry run of the file and account checks,** run as the user who runs it, meant to be run as the gate's user before the first start: `root`, `privileges`, `owner`, `mode`, `sudo` (judged against `--wrapper`), `wsl`, over the paths given (`--wrapper`, `--service-file` and `--script` with its code tree in the trusted set; the rest private).
- **It can't run** `ancestor_user`, `launcher`, `developer_approver` or `declaration`: they are about the gate's own process and configuration. It prints them as `not run here`, a CLI-only word that never appears in the gate's report.
- **Exit codes** (v1 §13.3's shared set): 0 no check it ran is `fail`; 1 a check failed; 2 usage error; 4 I/O error other than a permission refusal (which is `unreadable`). **Exit 0 still lists** every `unreadable`, `declared` and `not run here` item, each on its own line, so a clean exit never reads as "everything verified".
- `--json`: `{ "checks": [{ "id", "status", "detail" }] }`, [DOCUMENTED] in 2.0 (a stable machine interface is deferred, `21-CONTEXT.md` "Deferred Ideas").

### 2.8 Approvals from another device or account (Q3; FU-14) — docs, and two code changes

- **The channel:** verified approver tokens (the approver audience, `src/approver/listener.ts:51-56`) to the approver listener.
- **A connector beside MCPack** (a chat tool's bot; `runApprovalConnector`, `src/approver/connector.ts`) runs as the gate's user and uses the **Unix socket** in the journal directory. The client checks, before each request, that the socket is its own user's, not a symbolic link, in a mode-700 directory of its own (v1 §7.1): that authenticates the listener before any token is sent.
- **From another machine,** the documented setup is a TLS-terminating proxy, run as the gate's user, whose backend is **the same Unix socket,** not a loopback port: the socket's directory is the gate's alone (mode 0700), so across a restart or a listener-duty failover nothing else can take the backend (TM-62), and the proxy can't hand an approver's token to an impostor. The proxy's certificate authenticates it to the approver (the board's "a TLS proxy only when reached from another machine").
- **The listener's TCP mode** (loopback, `src/approver/listener.ts:612-624`, `:798-808`) stays for tests and same-user development only; `docs/enforce-mode.md` says a real approver token never goes to a loopback port, which any local process can take first, also after a restart. The first draft's "verify with a `GET` and its token" advice is withdrawn: that request already sends the token.
- **The temporary-directory fallback is refused in enforce** (A-14): when `<journal.dir>/approver/approver.sock` would be over 103 bytes, the listener falls back to `<tmpdir>/mcpack-<uid>/<deployment.id>.sock` (`src/approver/listener.ts:151-166`), under a world-writable parent the check rejects. In an enforce copy, `createApproverListener()` refuses that fallback [DOCUMENTED text]: `MCPack: the approver socket would be under a temporary directory; give createApproverListener({ socketPath }) a path under a directory the enforce check accepts, or shorten journal.dir.` A given `socketPath`'s directory is held to §2.3's private-set rules there.
- **The developer approver means watch mode** (`developer_approver`, §2.3).
- **A guide and an end-to-end test from a separate account:** the CI job of §2.9 runs an approval from a third account through the TLS proxy and the socket with a verified approver token; a caller's MCP token and a self-approval are refused there (AP-6); a listener-duty failover between two copies (the socket replaced by rename, `src/approver/listener.ts:19-30`) never makes the proxy or the client send a token to anything but the gate; a process that tries to take the backend during a restart receives no credential.

### 2.9 Tests, the CI job, and what unlocks `sameUserCheckReady` (Q14)

**Unit tests through the seams (EN):** every row of §2.3's table and each status of each check; the `sudo` vectors 1–21; the private and trusted sets, path components as given and resolved, journal entries, the code-tree walk and its entry limit, WSL storage; macOS ACL allow and deny entries; `ELOOP` on a manifest; the order of `reason`; the startup, fallback, `require` and pin texts; the hourly repeat on a fake timer, stopped by `destroy()`; the metric; the writer record (old and new, each inconsistent report refused); the pin's tests (§2.6); the keyless early return; a descriptor check that lowers the mode after the path check passed; `mcpack enforce check`'s exit codes and its listing of unverified items on exit 0.

**The ADR-001 tests:**

| Test | How |
|---|---|
| T-J2 | A rewritten journal with a declared remote store (a test store, `location: 'remote'`): startup refuses in configured watch, in a fallback to watch, and in enforce |
| T-J4 (i) | The CI job: the gate started by a client of its own user, over a private fixture of that user's (so it reaches startup): watch, `reason: 'ancestor_user'`; the log line, metric and writer record captured; with `require: true`, startup refused |
| T-J4 (ii) | The CI job: gate user `mcpack-gate`, unprivileged agent user `mcpack-agent`; private files owned by the gate user, code and launch chain owned by root; the reference launcher started through the grant below: enforce |
| T-J4 (iii) | The gate as a service account started by the system service manager from a root-owned unit (a transient system service where the runner allows it; else through the seams, and in the board's runs): enforce |
| T-J4 (iv) | A verified remote store and the same user: watch; `Tamper alarm: remote` |
| T-J4 (v) | A declared store unreachable, or failing the comparison: startup refused in all three modes (configured watch, fallback, enforce) |
| T-J4 (vi) | The reference file sink's store: `Tamper alarm: local (not off-machine)`; the mode unchanged by it |
| T-J4 (vii) | A store with no checkpoint and a journal with records: refused until `enableCheckpointsAtSeq`, in all three modes |
| T-J5 | The manifest, a `paths` entry or the key file's directory owned by another user or with group or other access; a launch-chain file or code file not root's, or writable by others; a directory component writable by others: watch, the path named. **The key file itself** with a bad owner or mode refuses startup, as `fileKeyProvider` does today |
| T-J6 | An argument or variable outside the launcher's set (`--require`, `NODE_OPTIONS`); a `sudo` or `doas` grant naming the gate's user for another command, or the launcher with arguments or the caller's environment (through the seams: the gate's user can't read `sudoers` on the runner): watch, the reason named |

**The CI job** (`separate-user`, Linux): creates `mcpack-gate`, `mcpack-agent` and `mcpack-approver`; installs the example's code and the reference launcher root-owned (the launcher at `/usr/local/sbin/mcpack-gate-launcher`) and its private files owned by `mcpack-gate` (0600, 0700); adds one grant, `mcpack-agent ALL=(mcpack-gate) NOPASSWD: /usr/local/sbin/mcpack-gate-launcher ""`; runs the example's agent as `mcpack-agent`. The runner's own passwordless `sudo` is an administrator's right (FU-15; the board's note on Q2), and the agent never runs as the runner, so the declaration is true. The enforce example's approver uses a verified approver token for `mcpack-approver`, through the TLS proxy and the socket, not the developer approver (whose presence would mean watch). macOS (`sysadminctl`) is a spike in 21-12; the board's macOS run covers it either way.

**The example says what it runs in** (Q2): `npm run example:e2e` prints `watch mode: this run's agent and gate share a user, so the gate records and blocks nothing on risk (docs/enforce-mode.md)` before its checks. Its watch run has its own ready condition: `metrics().copy.mode` is `'watch'`, so it doesn't wait for an approver listener (today the example waits for `whenActive()`, `examples/e2e/gate.ts:169-175`, which rejects in watch, §3.6). Its enforce flow runs in the CI job above.

**What the board sees before `sameUserCheckReady` becomes `true`** (Q14, carry 1). This acceptance is separate from the live test after the phases (§14.1), and the platform runs are judged separately from the seam tests:
1. The `separate-user` CI job green, with an unprivileged agent account.
2. T-J2, T-J4 (i)–(vii), T-J5 and T-J6 passing.
3. **An early check, before `docs/enforce-mode.md` claims anything for WSL:** whether a Windows-side process can start a process in the distribution as a chosen Linux user without a password (`wsl.exe -u <user>`). Until it is done, the guide says "unverified" and WSL needs `windowsSideTrusted`.
4. One run by the board on its WSL machine and one on macOS, each following `docs/enforce-mode.md`, each capturing: the requested and effective mode, the reason, the startup or fallback line, `metrics().copy`, the writer record and the pin. No command prints writer records today (`docs/journal.md:468-495`), so `mcpack journal verify` gains them, additively: one `writer:` line per writer record in the file (`writer 3, generation 7, mode watch, requested enforce, reason ancestor_user`), one `mode:` line for the pin, and `writers` and `mode` keys in `--json`.
5. Then, only on the board's explicit acceptance, one commit in 21-15: `package.json:30-33` (`sameUserCheckReady: true`), `test/release-guard.test.ts:188-196` (the repository's expectation), and the guard's `sameUserCheckReady` texts (`scripts/release-guard.mjs:49-56`), which say the check "doesn't exist yet".

### 2.10 Internal test seams [INTERNAL]

As `journalIo` and `evidenceIo` (`src/serve.ts:569-572`), an `enforceIo` seam on the pre-flight's input, for tests only:

```ts
interface EnforceIo {
  readonly ids?: () => { readonly uid: number; readonly euid: number; readonly suid: number | 'unreadable'; readonly fsuid: number | 'unreadable' };
  readonly privileges?: () => { readonly groups: readonly string[] | 'unreadable'; readonly capEff: bigint | 'unreadable' | 'none' };
  readonly ancestors?: () => Promise<readonly { readonly pid: number; readonly name: string; readonly uids: readonly number[] }[] | 'unreadable' | 'vanished'>;
  readonly lstat?: (path: string) => Promise<{ uid: number; mode: number; kind: 'file' | 'dir' | 'link' | 'socket' | 'other' } | 'missing' | 'unreadable'>;
  readonly realpath?: (path: string) => Promise<string>;
  readonly listDir?: (path: string) => Promise<readonly string[] | 'unreadable'>;
  readonly acl?: (path: string) => Promise<'none' | 'deny_only' | 'allows_other' | 'unreadable'>;   // macOS
  readonly mountType?: (path: string) => Promise<string | 'unreadable'>;                              // WSL storage
  readonly process?: () => { readonly cwd: string; readonly command: readonly string[]; readonly env: Readonly<Record<string, string>> };
  readonly readText?: (path: string) => Promise<string | 'unreadable'>;   // sudoers and its includes, doas.conf, /proc/sys/kernel/osrelease
  readonly groupMembers?: (group: string) => Promise<readonly string[] | 'unreadable'>;   // NSS
  readonly timerMs?: number;   // the fallback line's interval (default 3,600,000)
}
```

No public option enforces as the same user (Q2 (a)): no override, no environment variable, no test-only public flag. `require` only makes a failed check refuse; it never makes one pass. The example and every same-user run are watch mode, and say so (Q2).

---

## 3. Watch mode (Q4, Q5, Q6; v1 §0.4 item 2)

### 3.1 What still blocks, stage by stage (Q4)

A copy whose effective mode is `'watch'` runs ADR-003 §1's stages. What enforce mode would refuse on risk, it records and forwards.

| Stage | Enforce | Watch |
|---|---|---|
| Before the stages: a closing copy (`gate.closing`, v1 §15.1), or a superseded one (a newer generation took the deployment: its commits are refused, `src/serve.ts:1656-1658`, and its check-backs and searches, `src/gate.ts:911-917`, `:1287`) | Refused | **Refused**, the same answer. A superseded copy's refused commit looks like D9's (`evidence_unavailable`); the watch branch of §3.7 never dispatches for it |
| 1 Raw scan, identity, transport limits (byte limit, `Host`, `Origin`, batch) | Refused | **Refused**, the same answer |
| 2 Role visibility (`role.not_visible`, `stages.ts:603-605`) | `Unknown tool` | **The same** |
| 3 `hold_id` check-back (`:608-617`) | Answered | **The same**: read-only, nothing runs. A watch generation makes no holds |
| 4 `forbiddenFor` (`rules.forbidden`, `:620-623`) | Refused | **Refused** (a role rule, SC1) |
| 5 Always-on argument checks: `parseLoose`'s `args.not_object`, `args.forbidden_key`, `args.too_deep`, `args.not_finite`, `args.wrong_type` (a non-JSON value), and `args.unknown_key` where the schema sets `additionalProperties: false` (`stages.ts:925-976`) | Refused | **Refused**, and always run before the strict parse, so nothing malformed is forwarded |
| 5 Strict parse of a rulebook tool's arguments (`parseStrict`: `required`, types, enums, patterns, lengths, unknown keys of an open schema), `target.*`, `measure.*` (`:651-675`) | Refused | `wouldBe: { outcome: 'deny', stage: 'arguments' }`; forwarded as sent (§3.4) |
| 6 The clock alarm (`clock.unavailable`, `:678-682`) | Refused | `wouldBe` deny, `'clock'` |
| 6 Plan checks (`plan.*`, `:711-728`), `plan.watch_only` included | Refused, with the plan hint | `wouldBe` deny, `'plan'` |
| 6 or 9 Rolling caps (`quota.rolling_cap`, `:732-734`) | Refused | Evaluated for this call alone (§3.5); `wouldBe` deny, `'rolling_cap'` |
| 7 The rule engine (`denyIf`, `hold.when`, the threshold, session conditions, `flow` rules), then the configured engine (`:743-770`) | `deny` refuses; `hold` goes to stage 8 | `wouldBe` deny or hold, `'rules'` or `'engine'`, whichever gave the strictest outcome (§8) |
| 8 Hold admission | Held | **Not run**: nothing is held |
| 9 Reservation, then dispatch | Reserved | **Not run**: every tool goes through the unreserved path (`authorizeUnreserved`, `src/pipeline/reserve.ts:902-924`): an `authorized` record durable before dispatch, a `completed` record after, no reservation, no operation ID, so no idempotency key and none of MCPack's `_meta` keys (`src/gate.ts:1104`) |
| Before dispatch, sessions on: the pending bound (64 per person, 16 per caller on a copy; §6.3) | Refused `session.pending_limit` | Forwarded with no marker; its dispatch batch counts `screen_lost` and sets the loss flag for its classes |
| D9 | Refused | Dispatched unrecorded, counted in a `gap` record (§3.7) |

- **Evaluation order is enforce's.** The first stage that would refuse decides `wouldBe`, and no later stage is evaluated, as in enforce (ADR-003 §1; PH-3: an engine is never evaluated for a call without a usable plan). At stage 7 a `deny` stops the loop and a `hold` doesn't, as today (`stages.ts:769-770`).
- **The response hook** runs on a forwarded call only when its context exists, that is, when the call got to stage 7. A call whose `wouldBe` stage is `'arguments'`, `'clock'`, `'plan'` or `'rolling_cap'` (all before stage 7, `stages.ts:651-734`) isn't given to the hook (PH-3 again), and its session gains `response_skipped` (§5.3). Its result is fingerprinted all the same (§7: core's work, not an engine's).
- **Never refused on risk.** A forwarded call is refused only by the rows marked **Refused**, by D9 never, and by its own record's size only when it can't fit even without arguments (§3.7).
- **Watch takes no person's turn** (D-18-46): there is nothing to reserve, so no `quota.queue_full`.
- **Configured watch and a fallback** behave the same here.

### 3.2 `wouldBe` and `cumulativeSkipped` **[PUBLIC, STABLE]** (Q6, Q5)

Two optional fields on `CallerEvidenceRecord` (`src/contracts.ts:409-433`), and the stage type:

```ts
/**
 * Where enforce mode would have refused or held a call or plan (docs/contracts.md §9.10). An open union: readers
 * ignore a value they don't know.
 *
 * @since v2.0 (Phase 21)
 */
export type WouldBeStage =
  | 'arguments' | 'clock' | 'plan' | 'rolling_cap' | 'rules' | 'engine'          // calls
  | 'plan_targets' | 'plan_caps' | 'plan_engine' | 'plan_admission'              // declare_intent
  | (string & {});

// CallerEvidenceRecord gains:
  /**
   * Watch mode only (docs/contracts.md §9.10): what enforce mode would have done with this call or plan, when it
   * would have denied or held it. Absent when enforce mode would have allowed it.
   *
   * @since v2.0 (Phase 21)
   */
  readonly wouldBe?: { readonly outcome: 'deny' | 'hold'; readonly stage: WouldBeStage };
  /**
   * Watch mode only (docs/contracts.md §9.10): enforce mode's cumulative checks that this decision evaluated for this
   * call alone, because watch mode charges no quota. Sorted; absent when none applied. An open set of values: readers
   * ignore one they don't know.
   *
   * @since v2.0 (Phase 21)
   */
  readonly cumulativeSkipped?: readonly ('approval_window' | 'plan_usage' | 'rolling_cap' | (string & {}))[];
```

- **Stages are names, not numbers,** so a later release can move or split a stage without breaking a reader (ADR-003's numbers stay the docs' way to explain them).
- **On which records:**
  - `wouldBe`: the `authorized` record of a call a watch copy forwarded, and a watch copy's `plan` record of an approved `declare_intent`. Never on `completed`, `denied` or any other record; never in enforce mode. A D9 gap has no `wouldBe` anywhere: its decisions have no record (§3.7).
  - `cumulativeSkipped`: `authorized` records only, listing the checks that applied to the call (§3.5) and that it reached: a call refused, or would-refused, before stage 6 lists none.
- **One decision record per call** (the board's Q6 answer), followed by its completion record (`completed`, as for any call). The `authorized` record says what happened (`outcome: 'allow'`) and what enforce would have done (`wouldBe`). No second decision record, no new phase, and no marker rule IDs: core writes no `watch.*` rule ID (§10.4).
- **`rulesFired`** holds the rules that fired, as enforce would record them: the refusing stage's rule (`plan.required`, `args.missing_required`, `clock.unavailable`), or every engine's hits. Under the 16-rule cap (`src/state/records.ts:99-100`) the verdict can't be lost: it is in `wouldBe`, and the record's fitting keeps the rule that decided it first (§10.2).
- **The strictest outcome wins** (§8): a stage-7 `hold` from the rule engine and a `deny` from the configured engine give `{ outcome: 'deny', stage: 'engine' }`.
- **Readers** ignore both fields until they use them. A sink stores them as given (v1 §9.4 rule 4).

### 3.3 Plans in watch mode

`declare_intent` in a watch copy creates the plan as enforce would, except that what enforce would hold or deny on risk is approved with `wouldBe`. No plan hold is made and no approver is asked.

| Order | Rules | In watch |
|---|---|---|
| 1 The clock alarm, before the request is parsed (`src/plans/plan-store.ts:732-738`) | `clock.unavailable` | Refused |
| 2 The request | `plan.invalid_request` (`:745`) | Refused |
| 3 Every tool's refusing checks (`:601-622`): visibility and `forbiddenFor`, measures and targets | `plan.tool_not_visible`, `plan.tool_forbidden`, `plan.no_measure`, `plan.no_target`, `plan.target_shape`, `plan.target_pattern` | Refused. **In watch the loop runs over every tool before anything is recorded as would-be:** today it returns at the first failing check, `plan.sensitive_without_targets` included (`:626-628`), which in watch would skip later tools' refusing checks |
| 4 Sensitive targets | `plan.sensitive_without_targets` | `wouldBe` deny, `'plan_targets'` |
| 5 Caps | `plan.above_cap`, `plan.no_cap`, `plan.no_measure_cap` (a hold) | `wouldBe` hold, `'plan_caps'` |
| 6 The engine (`:750-779`) | `plan.engine_deny`, `plan.no_approver`; an engine `hold` | `wouldBe` deny or hold, `'plan_engine'`; an engine deny overrides a caps hold (deny over hold) |
| 7 Simulated admission: what enforce's admission would have said | `plan.deployment_limit`, `plan.above_cap_limit`, `plan.pending_hold_limit` | `wouldBe` deny, `'plan_admission'`, judged by `admit` (`src/plans/admission.ts:231-272`) against **simulated** records (`admission/watch-sim/…`), where a plan enforce would have held weighs 2 deployment-wide, counts as a pending hold until its expiry or the minimum hold lifetime (`PLAN_HOLD_MIN_COUNT_MS`), whichever is later, and, when it is above a cap (`plan.above_cap`), counts in the day's above-cap window, exactly as enforce counts them (`:240-258`) |
| 8 Actual admission (bounds on stored state) | `plan.deployment_limit`, `plan.rate_limit`, `plan.open_limit` | Refused, judged against **actual** records (`admission/watch/…`), where a watch plan weighs 1 and holds nothing, since nothing is held |
| 9 The record and the store | `record_too_large` (`:823-825`), `plan.seal_limit`, `plan.store_contention`, `plan.store_refused` | Refused, as in enforce |

- **The engine's rule IDs are kept** on a `plan` record whose engine denied, in both modes. Today `plan.engine_deny` drops them (`:769-771`: the hits are pushed, then `deny` records only its own rule), against Q6's "the triggering rule IDs kept".
- **Watch admission records of their own,** two sets (A-16): the actual (`admission/watch/user/<person digest>`, `admission/watch/deployment`), which bound what watch stores, and the simulated (`admission/watch-sim/user/<person digest>`, `admission/watch-sim/deployment`), which say what enforce would have refused, so a simulated hold never takes actual storage and actual storage never hides a would-be refusal (the second review's finding 5). Watch plans never take enforce's capacity, in a generation or across one (the board's Q5: "plan admission limits in watch documented"). Both sets expire as enforce's do and are carried by key switches as admission lists are (`windowLive`).
- **Actual admission refuses whatever the simulation said;** the simulated records count a plan only when enforce would have admitted it (as held or approved), since enforce would have stored nothing else.
- **A refused plan blocks no tool call in watch:** a call without a usable plan is forwarded with `wouldBe: { outcome: 'deny', stage: 'plan' }`.
- **A plan declared in watch never works in enforce.** Its internal plan record is marked `watch: true` [INTERNAL]. Every enforce path that uses a plan refuses it, **after** the principal check (a foreign handle still gets the unknown-handle answer first, PH-2), with the hint an unknown handle gets and the rule `plan.watch_only` (§10.4): stage 6's plan check, the run on approval's plan re-check (`src/approvals/run.ts`), and a reconcile retry's plan check (`src/pipeline/reserve.ts:1117-1125`).

### 3.4 A strict-parse failure in watch (Q4)

- **The always-on checks first** (§3.1): a call they refuse is refused.
- **Forwarded as sent:** the copy the always-on checks made (`parseSent(schema, raw, true)`, `stages.ts:950-952`), reserved arguments (`plan_handle`, `hold_id`) removed, keys in the parsed object's order (§4.9).
- **Recorded:** `authorized` with `wouldBe: { outcome: 'deny', stage: 'arguments' }` and the failed rule (`args.<reason>`, `target.<reason>`, `measure.missing` or `measure.invalid`). `argHash` is the argument hash of the canonical form of that copy (§9).
- **Skipped:** stages 6 and 7 (no strictly validated arguments to give an engine; v1 §3.1 says `CallContext.args` is "already strictly validated"), and the response hook.
- **The session** gains the tool and its data classes in reach (the call ran), one `response_skipped`, and the result's fingerprints (§6.3). The `completed` record carries the rule `response.skipped` (§10.4).

### 3.5 Quotas in watch: not charged (Q5)

- **Nothing is charged or reserved** in 2.0: no usage window, rolling cap, plan counter or operation record changes (documented in `docs/watch-mode.md`). Charging after the answer is a 2.1 item (Q5 (b)).
- **Single-call thresholds are still evaluated.** Every cumulative check is evaluated as if the stored usage were zero, so the current call alone can still trip it:

  | Check | Enforce | Watch | `cumulativeSkipped` |
  |---|---|---|---|
  | `hold.approvalThreshold` 0 (always hold) | hold | `wouldBe` hold | — (no window to skip) |
  | `hold.approvalThreshold` > 0 | `measure + used > threshold` | `measure > threshold` | `approval_window` |
  | Rolling caps applying to the tool and role | the measure plus the window's usage against the cap | the measure alone against the cap | `rolling_cap` |
  | A plan's limits (`max_calls`, `max_measure`, and those taken from caps) | the plan's `used` plus this call | this call alone | `plan_usage` |

- **What an engine sees in watch:** `usedInWindow` 0, each `target[].usedInWindow` 0 (the keyed target hashes as in enforce), `plan.used` zeros, `remaining` from the limits alone.
- **An absent `wouldBe` is never a tested cumulative pass:** `cumulativeSkipped` says which parts weren't evaluated.

### 3.6 Duties, the approver listener, approvals and the clock alarm in watch (not covered, item 5; A-14)

| What | In a watch copy |
|---|---|
| `drain`, `compaction` | Run as in enforce: the trail must reach the sink, and the journal still grows |
| `sweep`, `events` | Run as in enforce: plans and sessions expire (§6.4), and holds left by an earlier enforce generation still expire and have their events delivered |
| `listener` | **Not taken.** `createApproverListener()` resolves a listener that never binds (a fallback must not crash a script that only creates one); `active` stays false; **`whenActive()` rejects at once** with `Error('MCPack: this copy runs in watch mode, so its approver listener never listens.')`, so a script that waits for readiness learns why instead of waiting forever. One operator line [DOCUMENTED]: `MCPack: this copy runs in watch mode, so its approver listener doesn't listen: a watch copy approves nothing.` |
| `handle.approvals` | `decide` and `act` answer `{ ok: false, reason: 'watch_mode' }` before reading or writing. **`'watch_mode'` is a new `ApprovalRefusal` member** (`src/approvals/rule-ar.ts:70-89`): "this copy runs in watch mode; approve from a copy of an enforce generation". The approver API answers HTTP 409 `{"error":"watch_mode"}`. `list`, `get`, `deadLetters` and `deadLetter` answer as in enforce |
| The clock alarm (D-18-51) | Raised, cleared, recorded (`clock` records) and logged as in enforce; sweeps pause as in enforce. A call enforce would refuse `clock.unavailable` is forwarded with `wouldBe` deny `'clock'`; `metrics().clock.refusals` and `decisions.refusedClock` don't count it. A plan is refused (§3.3) |
| The fallback line | Hourly, as §2.5 |

### 3.7 D9 in watch, and D9 at dispatch (Q11; not covered, item 7)

**Before dispatch** (the pipeline's question, `hooks.journal`, `stages.ts:642`, `:777`, `:792`): `watch: true` is the effective mode (`src/serve.ts:615` reads `evidenceIo.watch` today). The call is dispatched with nothing recorded and counted; one `gap` record (`cause: 'unrecorded'`, `gapCount`) is written once ordinary batches can be written again (`src/evidence/buffer.ts:375-410`). **The `gap` record keeps its shape** (v1 §9.1): §0.4 item 2's second bullet closes with no change. **`gapCount` is a lower bound:** the count is held in memory (`buffer.ts:333-345`), so a copy that stops before it writes the record loses it.

**At the commit of the `authorized` record,** after the question passed (D9 can start in between). The commit's cause is captured when it is refused:

| The commit's answer | Enforce | Watch |
|---|---|---|
| `evidence_unavailable` (D9 refused the batch; `buffer.ts:113`, `:357`) | Refused with the cause's rule as it stood at the refusal (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`), counted in `refusedD9`. **Today it is `quota.store_refused`** (`D9_RULES` maps only `durable_timeout` and `journal_failed`, `src/pipeline/reserve.ts:422-425`, `:912`): fixed | Dispatched unrecorded, counted in the next `gap` record; a superseded copy refuses instead (§3.1) |
| `journal_failed` | Refused `journal.failed`, counted in `refusedD9` | Dispatched unrecorded, counted |
| `durable_timeout` | Refused `journal.durable_timeout` (today) | Dispatched once. The batch stays queued and may still land, or fail later (a version conflict found when it is written, `src/journal/file-store.ts:1238-1246`; D9; the journal failing). **Its ultimate outcome is tracked by decision ID:** the copy holds the call's `completed` record until then; if the `authorized` batch lands, the `completed` follows it; if it fails, the `completed` is dropped and the dispatch is counted, once, in the next `gap` record. No `completed` record is ever written without its `authorized` |
| `record_too_large` | Refused `record_too_large` | Fitted again as §10.2 fits a watch record; refused only if it still doesn't fit |
| A version conflict on the session record (§6.5) | Stage 9's reservation runs stages 6 to 9 again, up to 64 attempts (`MAX_RESERVE_ATTEMPTS`, `stages.ts:830`), then `quota.contention` | The `authorized` commit gains its own compare-and-set loop (today it has none, `reserve.ts:902-913`): up to 16 attempts (`SETTLE_ATTEMPTS`, `reserve.ts:110`), then dispatched unrecorded, counted |

- **One dispatch.** Every row dispatches the tool at most once; a test drives each row and counts deliveries.
- **An unrecorded dispatch** has no `authorized` or `completed` record and isn't given to the response hook. So that it can't leave a session falsely clean, **the person's session is repaired before the dispatch, durably,** whenever the journal can take a state-only batch: the tool and its classes join reach, `screen_lost` + 1 and the loss flag for its classes (§6.3). A state-only batch passes D9 (`isOrdinaryBatch`, `src/evidence/buffer.ts:124-133`), so this covers `evidence_unavailable` (a full buffer, low disk) and a session conflict. Each repair names the session incarnation the decision read (or, when the person had none, the one current at the repair if it started after the decision), and is dropped if that incarnation has ended. When several persons' repairs are pending, they are written in batches of at most 4 MiB.
- **When nothing can be written** (`journal_failed`; a repair that timed out), the copy keeps the repairs in memory (at most 1,024 persons; past that the rest are named only by the marker below), writes them as soon as a batch can be written, and first creates, with `O_EXCL` and `fsync`, a marker file `<journal.dir>/unrecorded/<writer>` (mode 0600, A-16) recording the gate time the episode began. The file is removed once every repair is durable. **At the next startup** of any copy, a marker file left behind (its copy stopped first) becomes a deployment-wide state key `mcpack/watch-loss` = `{ v: 0, until: <its time + 24 hours>, writers: [<n>] }` before anything is served: until then, every session reads as having `screen_lost` and a running `flowLost.unknown` flag, so every flow-protected call is held or denied, **also in a later enforce generation** (the second review's finding 5). If the marker file can't be created either, the copy logs, once per episode [DOCUMENTED]: `MCPack: error: a watch-mode call was forwarded while nothing could be written, and this copy couldn't note it; if this copy stops before the journal recovers, sessions may look clean.` `docs/watch-mode.md` states that limit.
- **A `completed` record that D9 refuses** after a recorded dispatch is lost, as after a crash; its pending marker stays, then becomes a loss flag (§6.3), so the session stays conservative.

### 3.8 Analytics and metrics in watch

- **Analytics** (`src/evidence/analytics-view.ts`): a forwarded call is a `call` event (its `completed` record, outcome `allow`), whatever `wouldBe` says; role and `forbiddenFor` refusals are `denial` events.
- **`metrics().decisions`:** `allowed` counts forwarded calls; `denied` counts refusals; `held` stays 0 in watch.

### 3.9 Metrics: `wouldDeny` and `wouldHold` **[PUBLIC, STABLE]** (A-5)

```ts
readonly decisions: {
  // … allowed, denied, held, refusedD9, refusedClock (src/metrics.ts:35-41) …
  /** Watch mode: calls forwarded that enforce mode would have denied, and would have held. Count since this copy started. */
  readonly wouldDeny: number;
  readonly wouldHold: number;
};
readonly plans: {
  // … approved, held, unusedBursts, refusals (src/metrics.ts:42-48) …
  /** Watch mode: plans approved that enforce mode would have denied, and would have held. */
  readonly wouldDeny: number;
  readonly wouldHold: number;
};
```

Both are 0 in an enforce copy. `v` stays 1. They are required members of the type (B-21-16).

### 3.10 Admission in watch, and a journal with enforce usage (Q5; A-7, A-13)

- **Configured watch admits what configured enforce admits:** a gated deployment needs `journal.dir`, `keys` and a sealed manifest, and its rulebook an entry for every tool. So one configuration runs in both modes, and the watch trail is durable. `gated` (`src/serve.ts:588`), `assertStoreAllowed` (`src/state/test-only.ts:48`), the sealing check (`assertSealed`, `src/serve.ts:958-968`, today enforce only) and the rulebook's completeness (`src/rulebook/validate.ts:792-803`) apply in both modes. **ADR-001 amendment** (A-7): ADR-001 line 100 allows the in-memory store "for tests, and watch mode"; from Phase 21 it is for tests only.
- **The static principal over HTTP is refused in every mode, gated or not** (A-13), as enforce refuses it today (`src/identity/static.ts:105-117`); `identity.allowStaticOverHttp: true` no longer opens it in 2.0. The developer approver's HTTP refusal already ignores the mode (`src/serve.ts:1152-1157`).
- **`config.flowDetector` needs a gated deployment** (a rulebook or a risk engine, so a journal, keys and a manifest; A-13, §7.8): a detector turns sessions on, and sessions need the journal.
- **A roles-only deployment** (no rulebook, no engine, no detector) runs without a journal in either mode, as today (D-19-04), and blocks the same in both.
- **Over a journal an earlier enforce generation used** (a deployment switched to watch by a new generation; within one generation the pin forbids mixing, §2.6):
  - stored usage windows, rolling caps and plan counters are neither read for watch's decisions nor changed; they expire with their windows, and a later enforce generation finds them as they were left;
  - an enforce plan still alive is checked as enforce checks it, its `used` read as zero (§3.5);
  - pending holds stay pending; no listener runs in watch, so they expire at their deadline. Dead letters wait for an operator, and a watch copy refuses their actions (`'watch_mode'`): settle them before switching;
  - sessions carry on (§6): what an earlier generation learned stays within the session's life.

---

## 4. `_meta` (Q7; amendments A-1 and A-15, reversing RA-11)

**Today** the gate never forwards the caller's `_meta` (RA-11; D-18-17): the wire handler doesn't pass it to `callTool` (`src/gate.ts:1370-1377`), and the backends send only MCPack's two keys (`src/backend.ts:24-38`, `:589-605`; `src/proxy.ts:323-326`; `docs/proxy.md:63`). `stripMcpackMeta` (`src/canonical.ts:455-468`) exists but nothing in `src/` calls it. Results pass back unchanged, `_meta` included (`checkedResult`, `src/backend.ts:295-297`). **From Phase 21** this section is the rule, in a new v1 §4.5. RA-11's own test (an agent's `mcpack/` keys never reach the upstream, ADR-003 line 315) still holds.

### 4.1 Where the caller's `_meta` enters [INTERNAL plumbing, behaviour as stated]

- **The wire handler** passes the request's `_meta` (`ctx.mcpReq._meta`) to `callTool` as a new internal option, `callerMeta`.
- **The internal operation ID is separate.** Today `callTool` reads `mcpack/operation-id` from `opts.meta` (`src/gate.ts:1280-1283`, `OPERATION_META_KEY` `:637`). It becomes its own internal option, `operationId?: string`, which only MCPack's code and tests set. Nothing read from `callerMeta` can set an operation ID, an idempotency key or an execution ID.
- **`call_tool`:** the outer request's `_meta` is the inner call's, judged by the resolved inner tool's rule.
- **The copy.** A `_meta` that isn't a plain object counts as none: its record is `{ received: [], dropped: 1, hash: null }` (§4.5). Otherwise its own enumerable keys are copied, in the parsed object's own-key order (integer-like keys first, ascending, then the rest as sent: how every JavaScript object, the SDK's included, orders them), into a null-prototype object. The raw scan has already refused duplicate keys, `__proto__`, `constructor`, `prototype` and depth over 64 in the whole message (stage 1).
- **The outgoing `_meta`** is built fresh, as a plain object: the caller keys that pass §4.2, then MCPack's own keys (`mcpack/idempotency-key`, `mcpack/execution-id`) last, so a caller key can never set one.

### 4.2 Which keys pass **[PUBLIC, STABLE]** behaviour

Each received key is judged once, in this order; the first rule that applies decides. Rule 11 then fits what is left.

| # | Rule | Enforce | Watch |
|---|---|---|---|
| 1 | **Count:** past the first 32 keys, in order (§4.1). `received` lists only those 32 | Dropped | Dropped |
| 2 | **Syntax:** not 1–64 bytes of ASCII `[A-Za-z0-9._/-]`. This removes every Unicode lookalike, zero-width and full-width form of a name below | Dropped | Dropped |
| 3 | **MCPack's family:** the name, lowercased, starts with `mcpack`, or a dot-separated label of its prefix is `mcpack` (`io.mcpack/x`, `mcpack.dev/x`). The prefix is the part before the first `/`; a name with no `/` is all prefix | Stripped | Stripped |
| 4 | **MCP-reserved:** a label of the prefix, lowercased, is `mcp` or `modelcontextprotocol` (`io.modelcontextprotocol/*`, `mcp/*`, `api.mcp.example/*`). The SDK 2.4.0 defines `io.modelcontextprotocol/` `protocolVersion`, `clientInfo`, `clientCapabilities`, `logLevel`, `related-task`, `serverInfo`, `subscriptionId` and `skills` (`@modelcontextprotocol/core` 2.4.0); each hop sets its own. Wider than the specification's reserved-prefix rule on purpose | Stripped | Stripped |
| 5 | **`progressToken`:** never forwarded as sent; the gate relays progress with its own token (§4.4). A string of 1–256 UTF-8 bytes with no lone surrogate, or a safe integer, is relayed and not counted as dropped; any other value isn't relayed and is counted | Relayed | Relayed |
| 6 | **`traceparent`:** version `00`: exactly `00-` + 32 lowercase hex digits, not all zero + `-` + 16 lowercase hex digits, not all zero + `-` + 2 lowercase hex digits (55 bytes). Versions `01` to `fe`: the same first 55 bytes, then nothing or `-` and more, at most 512 bytes (forward-compatible, as the Trace Context recommendation asks). `ff`, upper case, anything else: invalid | Forwarded when valid, as sent; else dropped | Forwarded as sent; `wouldDrop` when invalid |
| 7 | **`tracestate`:** a string of at most 512 bytes, at most 32 comma-separated members, each `key=value` by the Trace Context grammar (a key `[a-z][a-z0-9_*/-]{0,255}` or `[a-z0-9][a-z0-9_*/-]{0,240}@[a-z][a-z0-9_*/-]{0,13}`; a value of 1–256 printable ASCII characters other than `,` and `=`, not ending in a space), spaces and tabs allowed around commas, **no key twice** | Forwarded when valid, else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 8 | **`baggage`** (Q7: "baggage dropped") | **Dropped**, always; no allow-list can name it | Forwarded as sent; `wouldDrop` |
| 9 | **Any other key** (an extension) | Forwarded only when the resolved tool's rule lists it in `meta` and its value passes the key's format; else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 10 | **Trace dependency:** `tracestate` goes only with a forwarded `traceparent`, judged again after rule 11 | Dropped without it | Dropped without it |
| 11 | **Size, after classification:** the keys rules 5–10 would forward are added in order while the canonical JSON of the forwarded caller part stays within 8 KiB; one that would pass it is dropped (and then rule 10 again) | Dropped | Dropped |

- **No `_meta` key changes a decision, except through flow matching:** the pipeline's rules read only arguments (v1 §3.1), and the forwarded `_meta` values count as outgoing values for cross-tool rules (§7.3). `_meta` is in neither the argument hash, the hold's content hash, the hold dedupe key (`src/holds/admit.ts:419-420`) nor the reconcile comparison (`src/pipeline/reserve.ts:1096`). `docs/contracts.md` says so, and that a key which changes what a tool does belongs in its arguments.
- **A roles-only deployment** has no rulebook, so no allow-list: rules 6 and 7 are all that is forwarded in enforce.
- **Limits** (in a new constant `META_LIMITS` in `src/contracts.ts`, not exported; part of the contract): 32 keys, 64-byte names, an 8 KiB forwarded part, a 256-byte progress token.

### 4.3 The per-tool allow-list in the rulebook **[PUBLIC, STABLE]** (A-1, A-2)

```ts
/**
 * A caller `_meta` key this tool's upstream receives in enforce mode, and the format its value must have
 * (docs/contracts.md §4.5). A value that fails the format is dropped, and the call goes on. Only a hint that
 * doesn't change what the tool does belongs here: anything that does belongs in the arguments.
 *
 * @since v2.0 (Phase 21)
 */
export interface MetaKeyRule {
  /** The key as sent: 1–64 bytes of [A-Za-z0-9._/-]; not one docs/contracts.md §4.5 always strips, nor `progressToken`, `traceparent`, `tracestate` or `baggage`. */
  readonly key: string;
  readonly type: 'string' | 'integer' | 'number' | 'boolean';
  /**
   * 'string': the characters a value may hold, as single ASCII characters and ranges ('a-z0-9._-'), checked in one
   * linear pass, never a regular expression; default: printable ASCII (0x20–0x7E).
   */
  readonly chars?: string;
  /** 'string': the most UTF-8 bytes; default 256, at most 1,024. */
  readonly maxBytes?: number;
  /** 'integer' and 'number': inclusive bounds; an integer must also be a safe integer. */
  readonly minimum?: number;
  readonly maximum?: number;
}

// ToolRule (src/rulebook/types.ts:79-99) gains:
  /** Caller `_meta` keys this tool's upstream receives in enforce mode, at most 16 (docs/contracts.md §4.5). */
  readonly meta?: readonly MetaKeyRule[];
```

- **A format of bounded cost.** No regular expression: a rulebook regex runs in a backtracking engine, where even a short input can take exponential time (today's 4 KiB input bound, `src/rulebook/target.ts:114-122`, bounds length, not steps). `chars` and `maxBytes` are checked in one pass.
- **The startup check:** unique keys; the key's syntax; not reserved or excluded; `chars` well-formed (ASCII 0x20–0x7E, ranges ascending) and only with `'string'`; `maxBytes` 1–1,024; bounds finite, `minimum ≤ maximum`, only with numbers. A violation is a startup error naming the tool and the key.
- **Values:** JSON scalars only in 2.0 (a closed object type may come in a minor release). A string value with a lone surrogate fails.
- **Sealed** with the rulebook in the manifest, so in the policy hash. A rulebook without `meta` hashes as before: the normaliser leaves the absent field out (tested, §6.6).
- **In watch,** the allow-list decides only what is recorded as `wouldDrop`.

### 4.4 The progress relay **[PUBLIC, STABLE]** behaviour

- **When:** a live call, direct or through `call_tool`, that is dispatched, whose request carries a relayable `progressToken` (rule 5), in either mode.
- **Its own token per call.** Wrap and proxy mode pass `onprogress` to the inner client's `callTool`; the SDK client then sends its own token, the inner request's message ID (`@modelcontextprotocol/client` 2.4.0, `dist/src-CeKsbNLO.mjs:6188-6194`). The caller's token never reaches the upstream, and two callers on one shared upstream connection can't collide on a token.
- **Scoped to the originating request.** Each relay is a closure over that request's own `ctx.mcpReq.notify` (`@modelcontextprotocol/server` 2.4.0, `dist/src-DdvbAHrR.mjs:6521-6540`, sent with `relatedRequestId`) and the caller's token, unchanged in type and value (a string stays a string; 0 stays 0). No table maps tokens across requests, connections or copies; a reconnected client that reuses a request ID gets nothing of the old request's relay.
- **One active token per connection:** a second live call on one connection with the same token as a call still relaying isn't relayed.
- **Lifetime:** from dispatch until the call settles (its result, the handler timeout, an abort, the caller's cancellation, the connection's close). Then the closure is released, and later notifications are dropped. A late result relays nothing.
- **Bounds:**
  - per notification: `progress` and `total` finite and at least 0, `progress` above the last relayed value; **`message` dropped in 2.0** (it is upstream text no response hook screened); the notification's own `_meta` dropped;
  - per call: at most 10 a second (a burst of 10), 1,000 in all, 32 sends queued (past that, new ones are dropped while the call goes on);
  - per principal (`quotaKey`), across its calls: at most 16 calls relaying at once (a seventeenth isn't relayed), 50 notifications a second;
  - a send that fails (a closed stream; an HTTP client that took a plain JSON response, with no event stream) is dropped quietly; a slow consumer only fills its call's queue.
- **A known limit:** a shared upstream sees every inner token on its connection, so a misbehaving upstream can send progress numbers for another of its live calls. The relay carries numbers only, and the docs say to put upstreams of different trust behind different gates.
- **Not relayed:** runs on approval and re-dispatches (no live request, `src/types.ts:406-412`), held calls, check-backs, refused calls.
- **Build mode:** `ctx.reportProgress` (§4.8). **No evidence** per notification.

### 4.5 Evidence: `CallerEvidenceRecord.meta` **[PUBLIC, STABLE]** (A-1)

```ts
/**
 * What a caller record says about the request's `_meta` (docs/contracts.md §4.5), as the evidence profile allows:
 * absent under 'minimal', and when the request had no `_meta` or an empty one.
 *
 * @since v2.0 (Phase 21)
 */
export interface MetaEvidence {
  /** The names received among the first 32 that pass docs/contracts.md §4.5's key syntax, sorted, at most 16; `truncated` when there were more. */
  readonly received: readonly string[];
  /** Received keys the gate didn't forward: past the count, invalid, stripped, not allowed, over the size, a progress token it couldn't relay, or on a decision that forwards nothing (a hold, a refusal). A relayed progress token isn't counted. */
  readonly dropped: number;
  /** Watch mode: names the gate forwarded that enforce mode would have dropped, sorted, at most 16. */
  readonly wouldDrop?: readonly string[];
  /** Keyed hash (content key, label `mcpack-meta-v1`) of the canonical JSON of the caller keys the gate forwarded; null when it forwarded none. */
  readonly hash: KeyedDigest | null;
  /** 'raw' profile only: the forwarded keys whose values are scalars, by name, as forwarded; never a credential-like name's. */
  readonly values?: Readonly<Record<string, string | number | boolean | null>>;
  /** 'raw' profile only: the forwarded keys whose value is an object or an array, or whose name looks like a credential: the gate's own TruncatedFact of the value's canonical JSON (docs/contracts.md §4.5). */
  readonly redacted?: Readonly<Record<string, TruncatedFact>>;
  /** True when `received`, `wouldDrop`, `values` or `redacted` was cut to fit. */
  readonly truncated?: true;
}

// CallerEvidenceRecord gains:
  /** The request's `_meta` as the gate judged it (docs/contracts.md §4.5): on `authorized`, `held` and `denied` records of a parsed request. */
  readonly meta?: MetaEvidence;
```

**Per profile** (the board's Q7 answer), enforced in one place, `withEvidenceProfile` (`src/evidence/profile.ts:100-109`), as every record is committed:

| Profile | `meta` |
|---|---|
| `minimal` | Absent |
| `facts` (default) | `received`, `dropped`, `wouldDrop` (watch), `hash`; `values` and `redacted` removed |
| `raw` | The same, plus `values` and `redacted` |

- **Caller values never sit where a gate tag sits.** `values` holds scalars only; anything else, and any value under a name that looks like a credential, goes to `redacted` as a `TruncatedFact` the gate made (`{ truncated: true, hash, bytes }`, the content key; v1 §9.1). A caller object shaped like a `TruncatedFact` therefore lands in `redacted` as a hash of itself: it can't be taken for a gate hash or make a record fail the tag check.
- **Credential-like names** (lowercased, containing `auth`, `token`, `secret`, `passw`, `cookie`, `credential`, `session`, `signature`, `apikey`, `api-key` or `api_key`): redacted at the top level; nothing nested is kept in clear, because objects and arrays are redacted whole.
- **Where:** the `authorized` record of a live call (direct, `call_tool`, watch); the `held` record (`hash` null, every received key counted in `dropped`: a hold forwards nothing, and its run never does, §4.6); a `denied` record whose request was parsed (stage 2 on; `hash` null). Never on a raw-scan refusal (`tool: null`), `completed`, `uncertain`, a run's records, `plan` records, `approval` or gate records.
- **Caps:** the field is at most 4 KiB as the writer measures it (`metaEvidenceBytes: 4096`, a new `PERSISTED_LIMITS` key), escaping included: `received` and `wouldDrop` at most 16 names each, `hash` about 120 bytes, `values` and `redacted` together at most 1 KiB. The whole record is fitted as §10.2 says.
- **Tag checks.** `evidenceTags` (`src/journal/chain.ts:262-285`) adds `meta.hash` and each `meta.redacted` hash under the content key, and nothing from `meta.values`, so a key or hash switch is checked on the gate's own tags only (R-19). A record carrying a malformed gate tag is a writer bug and is refused at commit (`src/journal/file-store.ts:1121`), never a caller's doing.
- **Readers** ignore the field until they use it.

### 4.6 Held calls never replay the caller's `_meta`

The sealed request holds the tool, the arguments, the principal and MCPack's own material, never `_meta`. A run on approval and a re-dispatch send only `mcpack/idempotency-key` and `mcpack/execution-id` (`src/backend.ts:589-605`): no caller key, no trace key, no progress relay. Unchanged from today, now stated.

### 4.7 The result's `_meta` **[PUBLIC, STABLE]** behaviour (A-15)

- **What passes back:** the upstream's (or handler's) result `_meta`, in both modes, minus:
  - keys that fail §4.2's syntax, so a lookalike of a removed key can't pass;
  - MCPack's family (rule 3);
  - MCP-reserved keys (rule 4): the upstream hop's own `io.modelcontextprotocol/serverInfo`, `related-task` and the rest; the SDK sets the outer hop's own. Q7 named only MCPack's keys and host-action keys, so this is A-15;
  - **host-action keys:** a key whose last `/`-separated segment, lowercased, is `www_authenticate` or `www-authenticate`, a bare `www_authenticate` included. Some hosts start an authorization flow on `mcp/www_authenticate` (which rule 4 also removes). The list is [DOCUMENTED] and only grows.
- **Where:** the result's own `_meta`, each content part's `_meta`, and each embedded resource's `_meta` (`part.resource._meta`). `structuredContent` is the tool's data and is untouched.
- **When:** at settlement, before the result is kept (a reconcile's kept result, a held call's sealed result for its check-back), projected for the response hook (§5.2) or answered; and **again at delivery**, so a result kept before Phase 21, unfiltered, is filtered when a reconcile or a check-back returns it. In all three modes.
- **Provenance first.** Whether a result is MCPack's own no-answer failure (`isNoAnswer`, `src/backend.ts:247-273`) is read from the original object before it is filtered or copied, since the mark is kept by object identity; a tool's text that looks like a gate failure is still the tool's answer.
- **MCPack adds nothing** to a result's `_meta`, and records nothing about it.
- **Not a screen:** a tool can still put any value in its text. Removing a key stops only a host's action on it.

### 4.8 Build mode **[PUBLIC, STABLE]** (A-1)

`MCPackHandlerContext` (`src/types.ts:416-463`) gains two optional members; its comment's "gets no `_meta` of the original request" stays true for runs on approval.

```ts
  /**
   * The caller's `_meta` keys this call passes on (docs/contracts.md §4.5): in enforce mode the valid trace keys and
   * the tool's allow-list; in watch mode every key the gate doesn't always strip. A deep, frozen copy; absent when
   * there are none, and on a run on approval.
   *
   * @since v2.0 (Phase 21)
   */
  readonly meta?: Readonly<Record<string, unknown>>;
  /**
   * Present on a live call whose caller asked for progress: tells the caller (docs/contracts.md §4.5). A value that
   * isn't finite, is negative or doesn't increase is dropped, as is a call past the relay's limits, and any call once
   * the request has settled or aborted. Never throws.
   *
   * @since v2.0 (Phase 21)
   */
  readonly reportProgress?: (progress: number, total?: number) => void;
```

### 4.9 What "byte-identical to a gate-off run" covers (SC1; Q7)

**The claim:** for a request a watch copy forwards, the upstream receives what it would have received from the same client with the gate off, compared at the upstream as the counting upstream's ledger records `params` (`examples/e2e/counting-upstream.mjs:103-117`), in this exact scope:
- **`params.name`:** equal.
- **`params.arguments`:** `JSON.stringify` equal, key order included, when the request carries no reserved argument (`plan_handle`, `hold_id`), which the gate removes. The SDK on each side parses what it receives, so the comparison is of parsed JSON: `-0` and `0`, integers past 2^53, integer-like keys (ordered first on both sides) and escape spelling come out the same.
- **`params._meta`:** equal **after removing**, on both sides, `progressToken` (the gate relays with its own, §4.4), the keys rules 1–4 drop or strip, and the keys rules 10 and 11 drop (the trace dependency and the 8 KiB fit), and the SDK's own per-request envelope keys (`io.modelcontextprotocol/*`, which each hop's SDK sets on the 2026-07-28 era, apart from any a caller sent, which rule 4 strips).
- **Not covered:** the JSON-RPC `id`, whitespace and the wire's escape spelling, the transport's framing, and anything the upstream's SDK adds.

**The tests,** kept apart from the verdict tests (SC1):
- **WT-bytes (the example):** the example's agent script runs twice against the counting upstream, once directly and once through a watch gate (proxy mode, stdio), with every request carrying a `_meta` of an extension key, a valid `traceparent` and `tracestate`, and `baggage`; and one request also carrying reserved keys (`mcpack/execution-id`, `io.modelcontextprotocol/related-task`) and one with 40 keys. The ledgers are compared line by line in the scope above; the reserved-key and many-key requests show the documented difference and nothing else.
- **WT-ordered:** arguments whose canonical order differs from the order sent (nested objects, integer-like keys, a target that `onVariant: 'forward'` would canonicalise): equal in watch, and different in enforce (canonical), so the test can tell the two paths apart.
- **WT-seeded:** 10,000 seeded calls (`seeded()`, `src/conformance/seeded.ts:33`) through wrap mode and build mode into an echo upstream and an echo handler, with generated key orders, nesting, text outside the BMP, large integers and `_meta`; compared in the same scope, with the gate and without it.
- **The verdict tests** (WT-verdicts) are §14.2's.

### 4.10 Tests (MT)

| ID | Asserts |
|---|---|
| MT-1 | Every rule of §4.2's table, in both modes, including each lookalike class (Unicode confusables, zero-width, full-width `／`, upper case `MCPack/`, `io.mcpack/`, `mcpack.dev/`, `mcpack-idempotency-key`, a name with no `/`) and every SDK 2.4.0 reserved key; the 32-key cut and `received`'s view of it; a `_meta` that isn't an object |
| MT-2 | An agent's `mcpack/operation-id`, `mcpack/idempotency-key` and `mcpack/execution-id` reach no upstream, set no handler-context field, and start no reconcile (RA-11 unchanged; `callerMeta` is never read for an operation ID) |
| MT-3 | `traceparent` and `tracestate` vectors: valid `00`; a valid `01` with a suffix; upper-case hex; all-zero IDs; version `ff`; 54 and 56 bytes for `00`; 33 members; a repeated member; a 513-byte state; a state whose parent was dropped by the size fit |
| MT-4 | The allow-list: forwarded when the value passes, dropped when it fails each format rule, a startup error for each malformed rule (`baggage` and the trace keys refused as keys); `chars` checked linearly on a 1,024-byte value; an unlabelled rulebook's policy hash unchanged |
| MT-5 | The progress relay: two callers with the same token on one proxy upstream each get only their own call's progress; type and value kept (string, 0); a 257-byte token and a non-integer number not relayed and counted; one active token per connection; dropped after settlement, abort and cancellation; per-call, per-principal and queue limits, with a slow consumer; a reconnect reusing a request ID; no relay for a run on approval or a held call; `message` dropped |
| MT-6 | Evidence per profile, enforced at commit; `values` scalars only, objects and credential-like names in `redacted`; a caller value shaped like a `TruncatedFact` commits and verifies; `evidenceTags` covers `meta.hash` and `redacted`; the fitting of §10.2 |
| MT-7 | Result `_meta`: each removed class, in the result's, a content part's and an embedded resource's `_meta`; a bare `www_authenticate`; kept and check-back results filtered at delivery, an unfiltered result kept before the change included; a tool text equal to a gate failure's is screened as the tool's; build, wrap and proxy |
| MT-8 | Held calls: the run's upstream request has only MCPack's two keys, whatever the held request carried |
| MT-9 | Both protocol eras over stdio, and HTTP; direct and `call_tool` |
| MT-10 | Build mode: `ctx.meta` is a deep frozen copy; `ctx.reportProgress` after settlement or abort does nothing |

The board's live test of this design, after the phases: §14.1.

---

## 5. The response hook (Q8; v1 §0.4 item 1; A-11)

**Today:** `evaluateResponse?(ctx: CallContext & { readonly result: unknown }, signal)` is declared and marked provisional (`src/contracts.ts:282-288`); nothing calls it (`runEngine` runs `evaluateCall` and `evaluatePlan` only, `src/engine/risk-engine.ts:337-369`).

### 5.1 The types **[PUBLIC, STABLE]** (in `src/contracts.ts`, exported from `@llvs/mcpack`; v1 §3.5)

```ts
/**
 * One content part of a tool result as a response detector sees it (docs/contracts.md §3.5): text cut short,
 * binary data described, never copied.
 *
 * @since v2.0 (Phase 21)
 */
export interface ProjectedPart {
  /** The part's `type` ('text', 'image', 'audio', 'resource', 'resource_link', …) when it is 1–32 bytes of [a-z0-9_-]; otherwise 'unknown'. */
  readonly type: string;
  /** Its size in bytes: text as UTF-8; base64 data (an image, audio, an embedded blob) as decoded bytes, from its length: ⌊3n/4⌋ minus its '=' padding; 0 for a link or an unknown type. A text past the code-unit budget counts its length in code units, a lower bound, and sets `truncated`. */
  readonly bytes: number;
  /** A text part's text, or an embedded resource's text: at most 8,192 UTF-8 bytes, cut at a code point, lone surrogates replaced by U+FFFD. Absent for other parts, and once the projection's 64 KiB are spent. */
  readonly text?: string;
  /** As sent, when a string of at most 128 bytes. */
  readonly mimeType?: string;
  /** A resource's or resource link's URI, when a string of at most 1,024 UTF-8 bytes. */
  readonly uri?: string;
  /** True when `text` or `uri` was cut or left out. */
  readonly truncated?: true;
}

/**
 * A bounded, read-only copy of a tool result for response detectors (docs/contracts.md §3.5). The raw result never
 * reaches an engine.
 *
 * @since v2.0 (Phase 21)
 */
export interface ResultProjection {
  /** The result's `isError`; false when absent. */
  readonly isError: boolean;
  /** The first 64 content parts, in order. */
  readonly parts: readonly ProjectedPart[];
  /** How many content parts the result had. */
  readonly partCount: number;
  /** A JSON copy of `structuredContent`, cut at depth 8, 4,096 values and 8,192-byte strings, within the 64 KiB. Absent when the result has none, or none of it fits. */
  readonly structured?: unknown;
  /** The result's `_meta` as the caller receives it (docs/contracts.md §4.5), cut the same way. */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** True when anything was cut or left out, or the walk's budget ran out. */
  readonly truncated: boolean;
  /** The parts' `bytes` and the UTF-8 bytes of `structuredContent` as JSON, counted within the walk's budgets: exact when `truncated` is false, a lower bound when it is true. */
  readonly totalBytes: number;
}

/**
 * What a response detector sees: the call's context, its `session` as it stands when the response is screened, and
 * the projection.
 *
 * @since v2.0 (Phase 21)
 */
export type ResponseContext = CallContext & { readonly response: ResultProjection };

/**
 * What `evaluateResponse` returns: scores that may only raise the caller's session drift, and the rules that fired.
 * No outcome: the call already ran.
 *
 * @since v2.0 (Phase 21)
 */
export interface ResponseOutput {
  readonly scores: Readonly<Record<string, number>>;
  readonly rulesFired: readonly RuleHit[];
}

// RiskEngine (src/contracts.ts:277-289), its last member replaced, and one optional member added (§7.4):
  /**
   * Optional. Screens a tool's result after the tool answered (docs/contracts.md §3.5): a cooperative 1,000 ms
   * deadline, never blocking the result; its scores raise the session's drift and never lower it.
   *
   * @since v2.0 (Phase 21)
   */
  evaluateResponse?(ctx: ResponseContext, signal: AbortSignal): ResponseOutput | Promise<ResponseOutput>;
  /** Optional. 'all': fingerprint every tool's results, so `ctx.session.flow` covers them all (docs/contracts.md §3.7). @since v2.0 (Phase 21) */
  readonly flowFingerprints?: 'all';
```

**What changes from the provisional signature:** the raw `result: unknown` goes; the context gains `response` (the projection) and, through `CallContext.session` (§6.1), the session; the output type is named. A detector may call an outside service, and a result may hold personal data: the contract hands out a bounded copy only.

### 5.2 The projection's caps, and how it is built **[PUBLIC, STABLE]**

The caps are in a new constant `RESPONSE_LIMITS` in `src/contracts.ts` (not exported, like `PERSISTED_LIMITS`; its values are part of the contract):

| Limit | Value | Over it |
|---|---|---|
| The walk | 16,384 nodes visited over the whole result (parts, their fields, `structuredContent`, `_meta`) | The rest is neither copied nor counted; `truncated` |
| Code units scanned | 4,194,304 UTF-16 code units read over the whole result, to copy strings and to measure their UTF-8 size | A string past it is measured by its length in code units (a lower bound of its UTF-8 bytes) and not copied; `truncated` |
| Parts | 64 projected | Later parts are counted in `partCount`, and in `totalBytes` within the walk |
| Text per part | 8,192 UTF-8 bytes | Cut at a code point (a surrogate pair stays whole); `truncated` |
| URI | 1,024 bytes | Left out; `truncated` |
| MIME type | 128 bytes | Left out |
| Structured depth | 8 | A value deeper is left out; `truncated` |
| Structured values | 4,096 visited (objects, arrays and scalars) | The rest left out; `truncated` |
| Structured strings, keys | 8,192 and 1,024 bytes | A string cut; a key left out with its value |
| Projected content | 65,536 bytes: projected texts, URIs, and the JSON of `structured` and `meta` | Parts in order, then `structured`, then `meta`; what doesn't fit is left out; `truncated` |

- **Bounded work, not only bounded output.** The builder never serialises the whole result: sizes come from string lengths (text as UTF-8, base64 by ⌊3n/4⌋ minus padding), and the walk stops at its node budget and its code-unit budget, so one enormous string costs at most the code-unit budget to measure (the second review's finding 10). Each visited object's own keys are listed once, so enumeration is bounded by the result's own size, which the transport already parsed (wrap, proxy) or the handler built (build mode); the walk visits at most its budget of them. **The 64 KiB bound is the projection's content;** the context also holds the call's own fields (arguments, principal, plan view, session view).
- **Lone surrogates** in any string become U+FFFD, so detectors and canonical JSON never see one.
- **Built once per result,** deep-frozen, shared by the response hook and the flow extractor (§7), after the result's `_meta` is filtered (§4.7) and after its no-answer provenance is read (§4.7).
- **A projection that can't be built** (a build-mode handler's result whose getter throws, a cycle): no projection, no hook, no fingerprints; the session gains `response_error` and `flow_error` (§6.1), and the loss flag for a fingerprinted tool's classes; **the result is returned as §4.7 filtered it,** never unfiltered. A `_meta` object the filter itself can't read (a getter that throws) is removed from what is returned.
- **Built only when needed:** the configured risk engine has `evaluateResponse`, or this tool's results are fingerprinted (§7.4).

### 5.3 The runner: a cooperative deadline, bounded reading, bounded outstanding work (A-11)

`runResponseEngine`, the sibling of `runEngine` (`src/engine/risk-engine.ts:337-369`): the same timer, abort and read-once output check.

- **Deadline: 1,000 ms** (`RESPONSE_TIMEOUT_MS`; not configurable in 2.0). At the limit core aborts `signal`, stops waiting, and ignores any later answer. **The deadline is cooperative** (A-11, for the board): JavaScript can't pre-empt a synchronous adapter, or a getter on its output, so one that never yields holds the event loop until it returns. That is today's `evaluateCall` behaviour too (`risk-engine.ts:348-363`). Core bounds what it hands over (§5.2) and what it reads back (below); 2.0 doesn't isolate adapters in another thread or process. **An answer is ignored when more than 1,000 ms have passed since the call, measured with `performance.now()` after its output is read and validated** (a getter on the output counts), even when the timer couldn't fire first (a synchronous adapter's answer settles before the timer's turn).
- **Bounded reading.** The output is read once, as v1 §3.3 rule 4, and reading stops at 256 rule hits and 256 score keys: more is malformed.
- **Well-formed output:**
  - `scores`: an object of finite numbers **at least 0**, keyed by strings of 1–64 UTF-8 bytes with no lone surrogate. A negative score is malformed (Q8, Q11). `readEngineOutput` accepts any finite number today (`risk-engine.ts:225`), and for `evaluateCall` that stays so: v1 §3.3 rule 4 is unchanged, and a call's scores never raise drift;
  - `rulesFired`: as rule 4 (IDs not reserved, severity, `detail` at most 1,024 bytes);
  - `outcome` and `hold` absent: present, the output is malformed. Other members are ignored.
- **Caps:** as rule 6: the first 16 rules (critical first), the first 16 scores in sorted key order, and the same truncation line. A score cut by this cap sets the session's `driftFull` (§6.2), as a name refused at the session's cap does.
- **Outstanding work, shared fairly:** three pools per copy, each of 64 in flight, those that timed out included until they settle: response evaluations, result-side extractions, call-side extractions. **Each principal (`quotaKey`) may hold at most 8 of each pool.** A result whose principal holds 8, or that finds its pool full, isn't given to the hook (`response_timeout`) or the extractor (`flow_error`, and the loss flag); a call whose principal holds 8 call-side extractions, or finds that pool full, gets `flowIncomplete`. Results never take the call-side pool, so one caller's slow results can't make another person's receivers incomplete (the second review's finding 10).
- **Failure never blocks:**

  | What happened | The result | Scores | The session (§6.1) | The record's rule |
  |---|---|---|---|---|
  | Timed out, or no capacity (its pool or its principal's share) | Returned as the tool sent it, after §4.7 | None applied | `response_timeout` + 1 | `response.timeout` |
  | Threw, rejected, malformed | The same | None applied | `response_error` + 1 | `response.error` |
  | No projection (§5.2) | As §4.7 filtered it | — | `response_error` + 1, `flow_error` + 1, the loss flag | `response.error` |
  | Skipped (a watch call that stopped before stage 7, §3.1) | The same | — | `response_skipped` + 1 | `response.skipped` |

- **`detail`** is dropped, as for `evaluateCall` (v1 §3.3 rule 9).
- **The result is never changed or held back** by the hook.

### 5.4 Where it runs: each real result once (Q8)

| Path | Screened | Where (today's code) |
|---|---|---|
| A direct call through the unreserved path (no rulebook entry; every call in watch) | Yes | `authorizeUnreserved`'s settlement, `src/pipeline/reserve.ts:916-922` |
| A direct reserved call answered on time | Yes | `settleOne`, `reserve.ts:841-855` |
| A direct reserved call answered after its handler timeout (`late`; build mode only, v1 §6.3) | Yes; the caller already had the uncertain answer | `reserve.ts:822-835` |
| A reconcile's re-dispatch of an uncertain retryable operation | Yes, with a context built from its staged call (stage 7's fields, `session` read fresh) after the reconcile's own policy and plan re-check, `plan.watch_only` included, and the session check of §6.3 | `reserve.ts:1110-1160` |
| A run on approval, and a dead letter's re-dispatch | Yes | `src/approvals/run.ts:458-482` |
| A tool result after `uncertain` or after an operator's settlement (v1 §6.3) | Yes, once: each execution gets one result | `src/holds/hold-store.ts:826-908` |
| A build-mode handler's own throw | Yes: it is the tool's answer, `isError` | `src/backend.ts:381-400` |
| A watch call that stopped before stage 7 | **No** hook (`response_skipped`); fingerprinted | §3.1 |
| A reconcile's replay of a kept result (`quota.reconciled`) | **No** hook: not a new result. Its tool's reach and its fingerprints are added to the receiving session, durably, before it is returned (§6.3) | `src/pipeline/stages.ts:591-593` |
| A check-back answered with a stored result | **No** hook; the same as a replay (§6.3) | stage 3 |
| MCPack's own no-answer failures (`isNoAnswer`, read by identity, §4.7), its fixed texts (`QUOTA_TEXTS`), refusals | **No**: not results, and never counted as unscreened | `src/backend.ts:247-273` |

- **Exactly once:** screening runs at the one settlement of each execution (`settleOne` is serialised per call, `reserve.ts:884-890`; a late result settles once; a re-dispatch is its own execution), and that execution's pending marker (§6.3) is resolved there, once. A test counts `evaluateResponse` calls per real result on every path: one.
- **The context:** the call's own stage-7 context (for a run, its check-7 context, `run.ts:364-377`; for a reconcile's re-dispatch, rebuilt as above), with `session` read fresh when the result is screened. A late result is screened in the process that dispatched it, with the context kept beside the dispatch.

### 5.5 Evidence of a screened result

- **The completion record** (`completed`; for a run's tool error on a tool with side effects, `uncertain`) carries:
  - `scores`: the response's, after the check and caps (§5.3);
  - the response's rule IDs, after the settlement's own (`quota.completed`, `hold.completed`, …), then `response.*` and `flow.*` (§10.4); fitted as §10.2 says;
  - `toolError: true` on `completed` when the tool's own result had `isError` (§10.3).
- **No new phase:** the response rides the completion record (Q8 (a)'s evidence form, with the board's 1 s bound).

### 5.6 Session changes are durable, idempotent and bound to their session

- **The response's session changes** (§6: drift by maximum, unscreened counts, fingerprints, the pending marker resolved) **ride the settlement's batch, which is then durable** (today the unreserved `completed` is written with `durable: false`, `reserve.ts:918`, and the reserved settlement passes `durable` false to `update`, `reserve.ts:700`, `:834`, `:851`). The result is returned once that batch is on disk.
- **Idempotent.** The batch deletes the execution's pending key (`pending/<sessionId>/<dispatch ID>`, §6.3) when present, and only then changes counts (the pending counts fall, unscreened counts rise). A batch that finds the key gone (a retried write after an uncertain commit, or a late result whose marker the sweep already converted to a loss flag) applies only what is idempotent: drift by maximum, reach by union, fingerprints deduplicated, flags by maximum. So nothing is counted twice, and a result that reached the caller is still fingerprinted. Neither the tool nor the hook runs again. A dispatch with no marker (labels alone) changes only `lastActivity`, by maximum.
- **A version conflict** on the session record (another response, another copy) re-reads it and merges (§6.5), within the settlement's compare-and-set attempts (16, `SETTLE_ATTEMPTS`, `reserve.ts:110`).
- **A batch that can't be written** (D9, contention past the attempts): the result is returned all the same, and the change isn't made. **The pending marker stays,** then becomes a loss flag (§6.3): a lost screen never leaves the session clean. `metrics().responses.sessionCommitFailures` counts it, and an operator line [DOCUMENTED] at most once a minute says `MCPack: a session change couldn't be written (<cause>); the tool's result was returned, and the session keeps the call pending until it is marked lost.`
- **Bound to its own session.** The changes apply only to the session incarnation the call was dispatched in (its `sessionId`, §6.2). If that session has ended (§6.4), they are dropped, its pending key with it; the record still carries the scores and rules.

### 5.7 Cost

- **Sessions off** (no `evaluateResponse`, no detector, no `flow` rule, no data-class label, no session condition): no projection, no session read, no pending marker, no durable settlement. Zero. **Labels alone turn sessions on** (§6.1).
- **On:** a session read per call and its write in the call's own batch (reach, activity, the pending marker), a projection (bounded), the hook (a cooperative second, concurrently with the extractor), one durable settlement per dispatched call. The judged latency run at close (D-21-20) measures it; Phase 22's items 2 and 3 are the answer if the margin erodes.

### 5.8 The `responses` metric **[PUBLIC, STABLE]** (A-5)

```ts
/** The response hook and cross-tool fingerprints (docs/contracts.md §3.5–§3.7); null when sessions are off. Counts since this copy started. */
readonly responses: null | {
  /** Results screened: given to evaluateResponse or fingerprinted. */
  readonly screened: number;
  /** Results that added to a session's unscreened counts. */
  readonly unscreened: number;
  /** The hook's and the extractor's time per result, together; p99 over the last 1,024. */
  readonly screenP99Ms: number;
  /** Session changes that couldn't be written (§5.6). */
  readonly sessionCommitFailures: number;
  /** Calls whose flow rules fired: a match, a pending flow screen, a loss flag or an incomplete inspection (§7.6). */
  readonly flowMatches: number;
};
```

### 5.9 Tests (RH)

| ID | Asserts |
|---|---|
| RH-1 | The projection's every cap: 65 parts, an 8,193-byte text, a pair straddling the cut, lone surrogates, base64 sizes with and without padding, a resource, a resource link, an unknown type, depth 9, 4,097 values, a 64 KiB total crossed mid-part, a 16,385-node walk, **one 64 MiB string** (measured within the code-unit budget, its size a lower bound); `truncated`; `totalBytes` exact below the budgets and a lower bound past them; no full serialisation (a spy on `JSON.stringify` of the result) |
| RH-2 | The raw result never reaches an engine: the context has `response` and no `result`; the projection is frozen; a projection that can't be built returns the **filtered** result (a removed `mcp/www_authenticate` stays removed) |
| RH-3 | A hook that sleeps 2 s, throws, rejects, returns a negative, `NaN` or infinite score, an `outcome`, a reserved rule ID, 257 hits, or an output whose getter takes 2 s: the result returns unchanged within about 1 s plus the batch (the getter's case: when it returns), the record has `response.timeout` or `response.error`, the session one count more; 65 slow hooks outstanding: the 65th result counts `response_timeout`; **one principal's 9th outstanding** result counts `response_timeout` while another principal's is screened; a person's slow results never make another person's call `flowIncomplete` |
| RH-4 | Exactly once on each row of §5.4, the "No" rows and the reconcile's re-dispatch included |
| RH-5 | Scores only raise drift: lower and absent names leave it; 17 scores set `driftFull`; a crash after the result returned keeps the change (durable); a crash before it keeps the pending marker |
| RH-6 | Zero cost: with sessions off, no projection is built and no session key is read (a counting store); with only a data-class label, the session is read and written |
| RH-7 | A late result after its session ended changes nothing in the new session; an idempotent retry after an uncertain commit applies once |
| RH-8 | A synchronous hook that loops for 3 s delays the call by 3 s and is recorded `response.timeout` (the cooperative deadline, as documented) |
| RH-9 | A settlement batch refused by D9, and one past its compare-and-set attempts: the result is returned, `metrics().responses.sessionCommitFailures` counts each, the operator line is logged at most once a minute (a fake timer), and the marker becomes a loss flag once a state-only batch can be written |

---

## 6. Sessions, reach, data classes and pending screens (Q9; v1 §0.4 item 1; A-12)

**Today** there is no session state, reach, drift or data class (`21-RESEARCH.md` §4.1).

### 6.1 `CallContext.session` **[PUBLIC, STABLE]** (in `src/contracts.ts`, exported from `@llvs/mcpack`; v1 §3.6)

```ts
/**
 * Why a result in a session wasn't fully screened (docs/contracts.md §3.6). Counts only rise within a session.
 * An open union: readers ignore a reason they don't know.
 *
 * @since v2.0 (Phase 21)
 */
export type UnscreenedReason =
  | 'response_timeout'   // evaluateResponse didn't answer in time, or no capacity was free (§5.3)
  | 'response_error'     // it threw, rejected or returned malformed output, or there was no projection to give it
  | 'response_skipped'   // watch mode: the call stopped before stage 7, so there was no context to give it
  | 'flow_error'         // the flow extractor failed on a result, or there was no projection to give it
  | 'flow_dropped'       // some of a result's values weren't fingerprinted: a cut projection, more than 256 values, strings left unread
  | 'flow_full'          // the session's fingerprint ledger was full: a result's fingerprints were dropped
  | 'screen_lost'        // a result that may have reached the caller was never screened: a copy that died, a settlement that couldn't be written, an unrecorded dispatch
  | (string & {});

/**
 * Earlier results whose fingerprints this call's outgoing values match (docs/contracts.md §3.7), one entry per
 * producing tool.
 *
 * @since v2.0 (Phase 21)
 */
export interface FlowMatch {
  readonly fromTool: string;
  /** The sorted union of the producing tool's data classes over its matched results. */
  readonly classes: readonly string[];
  /** How many distinct outgoing values of this call matched that tool's fingerprints. */
  readonly matches: number;
}

/**
 * The caller's session as core keeps it (docs/contracts.md §3.6): per person (`userKey`), raised only, ended by
 * 24 hours without activity. A full set counts as holding everything; its flag never clears within the session.
 *
 * @since v2.0 (Phase 21)
 */
export interface SessionView {
  /** Response scores by name, each the highest seen in the session; at most 16 names. */
  readonly drift: Readonly<Record<string, number>>;
  /** True once a score name couldn't be kept (16 names, the record's size, or the response runner's cap). */
  readonly driftFull: boolean;
  readonly reach: {
    /** Tools the session called, sorted; at most 64. */
    readonly tools: readonly string[];
    readonly toolsFull: boolean;
    /** The data classes of those tools, sorted; at most 32. */
    readonly dataClasses: readonly string[];
    readonly dataClassesFull: boolean;
  };
  readonly unscreened: Readonly<Partial<Record<UnscreenedReason, number>>>;
  /** Calls dispatched in this session whose results will be screened and aren't yet (docs/contracts.md §3.6). */
  readonly pending: {
    /** All of them: at most 64 from callers' calls, and the person's runs on approval and re-dispatches beside them (§6.3). */
    readonly total: number;
    /** Those whose result goes to evaluateResponse. */
    readonly response: number;
    /** Those whose result will be fingerprinted: by data class; all of them; and those of a class the session's set couldn't hold, which may carry any class. */
    readonly flow: Readonly<Record<string, number>>;
    readonly flowAll: number;
    readonly flowUnknown: number;
  };
  /**
   * Results that would have been fingerprinted and weren't (a crash, a lost settlement, an overflow, a failed
   * extractor, a full ledger): for each data class, the gate time at which its flag ends, 24 hours after it was last
   * set. Absent classes have no flag. `all` and `unknown` as in `pending`; null when unset.
   */
  readonly flowLost: {
    readonly flow: Readonly<Record<string, number>>;
    readonly all: number | null;
    readonly unknown: number | null;
  };
  /** This call's matches, at most 64 entries, sorted by `fromTool`; `flowClasses` is complete. */
  readonly flow: readonly FlowMatch[];
  /** The sorted union of every matched producer's classes: what cross-tool rules are judged on. */
  readonly flowClasses: readonly string[];
  /** True when this call's outgoing values weren't all inspected: more than 4,096 strings, the extractor failed or had no capacity, or a page couldn't be read. */
  readonly flowIncomplete: boolean;
  /** When the session started, gate time in whole ms. */
  readonly startedAt: number;
}

// CallContext (src/contracts.ts:224-240) gains:
  /** The caller's session (docs/contracts.md §3.6); absent when nothing in the deployment uses sessions. */
  readonly session?: SessionView;
```

- **Sessions are on** when the rulebook uses `dataClasses`, a session condition or a `flow` rule; the configured risk engine has `evaluateResponse` or declares `flowFingerprints: 'all'`; or `config.flowDetector` is set (which needs a gated deployment, §3.10). Otherwise `session` is absent, and nothing is read or written: zero cost. **Labels alone turn sessions on.**
- **Keyed on `userKey`, the person** (Q9; v1 §2: "a new clientId resets nothing"): the record is `session/<person digest>`, the digest the admission records already use (`userAdmissionKeyOf`, `src/plans/plan-store.ts:365-378`), under the content key.
- **The view** is built from the record read for this call (`fresh`), its pending markers and its flow pages (one consistent read at one version, §6.5), and `flow` from this call's outgoing values (§7.5). It is deep-frozen, as the whole context. `flowLost` lists only flags still running at the decision's gate time.
- **Call scores never raise drift:** only a response's do (§5.3).
- `PlanContext` gains no session in 2.0: a plan is a declaration, not data flow.

### 6.2 The record, its caps and the sticky full flags [record INTERNAL; caps PUBLIC, STABLE]

The stored record (`session/<person digest>`, [INTERNAL]; A-16). Per-class counters and flags are arrays aligned with `classes`, so a label is stored once:

```
{ v: 0, sessionId, startedAt, lastActivity,
  drift: { <name>: <number ≥ 0> },   driftFull,
  tools: [<name>],                    toolsFull,
  classes: [<label>],                 classesFull,
  unscreened: { <reason>: <count ≤ 999,999,999> },
  pending:  { total, response, flowAll, flowUnknown, flow: [<count per class>] },
  flowLost: { all: <until | null>, unknown: <until | null>, flow: [<until | null per class>] },
  ledger:   { pages: 0–8, fingerprints: 0–4096, sets: [[<key ID>, <detector name>, <detector version>]] (at most 8) } }
```

- **`sessionId`:** 16 random bytes in base64url, new for each session (each incarnation, §6.4). The session's other keys are named by it: pending markers `pending/<sessionId>/<dispatch ID>` (§6.3) and flow pages `flow/<sessionId>/<n>` (§7.4). They hold no keyed digest in their names, so a key switch never renames or re-tags them.
- **Caps:** drift uses `PERSISTED_LIMITS.scores` (16); `PERSISTED_LIMITS` gains `sessionTools: 64`, `sessionDataClasses: 32`, `dataClassBytes: 64`, `toolDataClasses: 8`, `flowFingerprints: 4096`, `sessionPending: 64`, `sessionRecordBytes: 14336` and `metaEvidenceBytes: 4096` (§4.5). Counts saturate at 999,999,999.
- **One record, within 16 KiB, proven at its widest.** A drift name, a tool or a class is added only while the record, as the writer measures it (`[key, value]` as UTF-8 JSON, escaping included) and **with every drift value counted at its widest** (23 bytes, `1.7976931348623157e+308`), stays within **14,336 bytes** (`sessionRecordBytes`). Everything else in the record has a fixed widest form: every unscreened count at 9 digits (they saturate), every pending count at 3, every time at 16, `pending.flow` and `flowLost.flow` at 32 entries, `ledger.sets` at 8 of the longest. Measured with the longest session key (an HMAC-SHA-512 digest under a 32-character key ID, 181 bytes), that fixed part is **2,295 bytes at its widest and 562 at its narrowest**, so it can grow by at most 1,733 bytes after the last name was added: **the record never passes 14,336 + 1,733 = 16,069 bytes**, under 16,384. Plain names never reach the line: 64 tool names of 128 ASCII bytes, 32 labels of 64 and 16 score names of 64, with the fixed part at its widest, measure 14,276 bytes. Names that escape long reach it sooner and set the flag. (The first revision kept 1 KiB for the fixed part, which a `pending` keyed by label alone exceeded: 2,248 bytes.)
- **Nothing is evicted at a cap** (Q11): a name that doesn't fit, by count or by bytes, isn't added, and the set's full flag becomes `true` and stays so until the session ends. A full set only tightens: a session condition on it holds (§6.7), and an engine should read a full flag as "possibly anything". A tool's class the full `classes` set can't hold counts in `pending.flowUnknown` and `flowLost.unknown`, which every `flow` rule reads (§7.6).
- **Negative scores are refused** (§5.3), so a stored score is at least 0 and only rises.

### 6.3 When a session changes; pending markers and loss flags (A-12)

| Event | Change | Batch |
|---|---|---|
| A call dispatched: stage 9's reservation; the unreserved path's `authorized` commit (every watch call, and an enforce call of a tool without a rulebook entry); a run on approval's start batch; a reconcile's re-dispatch (after its fresh session check, below) | The tool and its classes join reach; `lastActivity` is now; when its result will be screened (the risk engine has `evaluateResponse`, or the tool's results are fingerprinted, §7.4), **a pending marker** for this dispatch, and the record's `pending` counts rise | That batch, which the dispatch waits for |
| The result screened (§5.4), on time or late, on any path | The marker deleted (expected present) and the counts fall; drift by maximum; unscreened counts; fingerprints; loss flags for what the screen lost (§7.3); `lastActivity` | The settlement's batch, durable (§5.6) |
| The dispatch settles **definitively without a screened result** (below) | The marker becomes a **loss flag**: deleted, its counts fall, `screen_lost` + 1, and, when its result would have been fingerprinted, `flowLost` set for its classes to the gate time plus 24 hours; `lastActivity` at least that gate time | The settlement's batch, or the sweep's (`copy_died`), or the dispatching copy's repair (below) |
| A stored result delivered: a check-back's sealed result; a reconcile's replay of a kept result (`quota.reconciled`) | The tool and its classes join reach **of the session receiving it**; the result is fingerprinted (no hook runs); `lastActivity` | **One durable batch before the result is returned**, with the check-back's `denied` record (today committed on its own, `commitDenied`, `src/state/records.ts:194-203`) or the replay's record; compare-and-set, 16 attempts (`SETTLE_ATTEMPTS`). If the extractor fails, the batch sets the loss flag instead. **If the batch can't be written, the result isn't returned:** the caller gets the generic refusal with the batch's rule (D9's cause, or `quota.contention`), and can ask again |
| A refusal (any stage) | **Nothing**: nothing reached a tool, and a call-side extraction failure is this decision's own (§7.3) | — |

**The marker** (`pending/<sessionId>/<dispatch ID>`; [INTERNAL]; A-16) = `{ v: 0, tool, classes: [<positions in the record's classes, or -1 for one it couldn't hold>], screens: { response: boolean, flow: boolean }, since, deadline, writer }`. The dispatch ID is the decision ID of a direct call, and the execution ID of a run's attempt or a reconcile's re-dispatch: **one marker per screened execution.** `response` is true when the result goes to `evaluateResponse`; `flow` when it will be fingerprinted; counts rise and fall per kind (`pending.response`; `pending.flow` per class, `flowAll`, `flowUnknown`), so a slow unlabelled tool never counts as a pending flow screen. `deadline` is the gate time after which the sweep may take the dispatch for lost: the execution's own deadline (the dispatch plus the tool's `handlerTimeoutMs`, `src/rulebook/types.ts:98`; the unreserved path has none, `src/pipeline/reserve.ts:916`, so the default, 30,000 ms, `src/rulebook/validate.ts:609-611`) **plus 15 minutes** for a late result (`PENDING_GRACE_MS` [PUBLIC, STABLE]). The journal can't tell whether a copy is still alive (its locks say only that some copy is, `src/journal/locks.ts:1-8`), so the deadline is what bounds a marker. `writer` is the dispatching copy's writer number.

**What settles a dispatch definitively** (only these resolve a marker):
- **a result screened,** on time or late (build mode's late result, v1 §6.3; a run's result);
- **a settlement that delivers nothing and after which no result can come:** MCPack's own no-answer failure, a refusal before the request was sent, a wrap or proxy request abandoned at its timeout (the SDK client discards a later answer): **the marker is deleted with no flag**, since no data reached the caller;
- **a build-mode handler that timed out** is `uncertain`, and its marker **stays**: its late result may still come and is screened then (v1 §6.3 (b)). It settles when that result comes, at the marker's `deadline` (the sweep, below), or when an operator settles the execution;
- **the sweep, past a marker's `deadline`,** with no settlement written (the dispatching copy died, its settlement batch was lost, or the call is still running past every timeout): the sweep converts the marker to a loss flag in the batch that writes its `copy_died` record for runs (`src/holds/hold-store.ts:1177-1191`), or in a batch of its own for direct calls; each conversion expects the marker present and the session's `sessionId`. A result that comes after its marker was converted still adds what is idempotent (§5.6);
- **an operator's settlement** of a run's `uncertain` execution, or of a dead letter: a loss flag, since its result may have reached nobody screened.

**A settlement batch that can't be written** (D9, contention past its attempts): the result is returned all the same (§5.6); the dispatching copy keeps the conversion in memory and writes it, as a state-only batch, as soon as one can be written (a state-only batch passes D9: `isOrdinaryBatch`, `src/evidence/buffer.ts:124-133`); if the copy stops first, the sweep converts the marker past its deadline. Either way the marker stands until then, and the loss flag after it: **a lost screen never leaves a session clean.**

**`onLate`:** a direct call's reservation batch that lands after its durable wait timed out (`src/pipeline/reserve.ts:1045-1062`) was never dispatched; the same late batch that marks its operation `uncertain` deletes its marker and lowers the counts, with no flag.

**A re-dispatch** (a reconcile's retry of an uncertain retryable operation, `reserve.ts:1110-1160`, or a dead letter's) reads the session fresh and runs the session conditions and `flow` rules of stage 7 on it before dispatching: a `deny` refuses the retry with the rule; a `hold` refuses it `rules.other_hold` (a retry can't make a hold). It writes its own marker in its dispatch batch. The earlier execution's marker stays until that execution settles definitively.

**Loss flags** are the durable, conservative remainder of a lost screen (CTO decision 2; open item 22):
- set per class to **24 hours after the gate time they were set**, absolute, whatever the session's activity; set again, a flag runs to the later end; `flowLost.all` and `flowLost.unknown` likewise;
- read as matches: every `flow` rule whose `from` meets a flagged class fires, `from: ['*']` on any flag, and every rule on `unknown` (§7.6 case 4, rule `flow.lost`); `{ session: { unscreened: 'flow' } }` holds while one runs (§6.7);
- **so a person's flow-protected calls stay held or denied for at most 24 hours after a lost screen,** however busy the person or the group stays. A marker of a dispatch still running blocks only while it runs, up to its `deadline` and the sweep's margin;
- the end of a session (24 hours idle, §6.4) ends its flags with it; a conversion counts as activity, so a session never ends before a flag set in it.

**Bounds, before dispatch:**
- **per session** (the person or the group): at most 64 outstanding markers (`PERSISTED_LIMITS.sessionPending`), counted in the record's `pending.total` and fenced by its version (§6.5);
- **per caller** (`quotaKey`) on one copy: at most 16 outstanding markers, counted in memory, like the relay's per-principal caps (§4.4). A caller that spreads its calls over several copies is bounded by 16 per copy within the session's 64;
- **past a bound:** in enforce, the call is refused with the fixed rule `session.pending_limit` (§10.4) before dispatch; in watch, it is forwarded with no marker, and its dispatch batch counts `screen_lost` and sets the loss flag for its classes at once, so the session can't look clean;
- **runs on approval and re-dispatches** count toward the bounds but are never refused by them: an approved call runs. The person's pending holds are bounded by plan and hold admission, so `pending.total` stays within 3 digits.

**A deployment with labels alone** (no `evaluateResponse`, no fingerprinted tool) writes no marker: a dispatch adds reach and `lastActivity`, and its settlement updates `lastActivity` by maximum in the settlement's batch, an idempotent change with nothing to resolve.

**Activity is exact:** `lastActivity` moves on every dispatch, settlement, conversion and delivery, in a batch written anyway. **Written only when sessions are on;** a refusal writes nothing to the session.

### 6.4 The end of a session: 24 hours idle, no reset

- A session whose `lastActivity` is 24 hours (86,400,000 ms) or more behind the gate's time has **ended**. The next read sees it as empty; the next write starts a new incarnation (a new `sessionId`, `startedAt` now), replacing the record by compare-and-set on the version it read.
- **Gate time** (whole ms, never below the high-water mark, shared by copies; D-18-51), never `Date.now()`: the board's WSL2 clock steps back about 2.6 s every 32 s. A clock reset (`mcpack journal clock-reset`) can only lengthen a session, never end one early.
- **The sweep** deletes an ended session's record, its pending markers and its pages, a bounded number per sweep, each delete expecting the version it read and the `sessionId` it saw, so a sweep never deletes a newer incarnation.
- **Not configurable in 2.0**, and **no operator reset** (Q9): a reset would be a way to lower a score. The end of a session is the only way it shrinks; a loss flag's own end is the only way a flag goes before it.

### 6.5 Concurrent updates, consistent reads, key switches, compaction (not covered, item 6; A-16, A-20)

- **Merging.** Every session write is a compare-and-set on the record's version. On a conflict the writer re-reads (`fresh`) and applies its own change again: scores by maximum, sets by union (within the caps; a name that no longer fits sets the flag), counts by its own increment or decrement, flags and `lastActivity` by maximum, fingerprints appended (§7.4). A change carrying another `sessionId` than the record's (the session ended meanwhile) is dropped (§5.6). The response hook runs outside the person's turn (D-18-46), so this is what keeps two responses from losing each other's change.
- **Decisions on a consistent, fresh session.** A decision reads the record, its pending markers and its pages at one version; every batch the decision commits (stage 9's reservation; the unreserved `authorized` batch; hold admission's batch; a run's start batch; a delivery's batch) expects that version, also when it writes nothing to the session. A conflict decides again on a fresh read: stage 9 runs stages 6 to 9 again (`MAX_RESERVE_ATTEMPTS`, 64, `stages.ts:830`), and memoised records are rebuilt, since today the `authorized` record is built once per call (`onceFor`, `src/pipeline/reserve.ts:998-1001`) and would otherwise carry the first attempt's view.
- **Key switches.** Today a content-key switch carries a key only when `windowLive` says it holds something (`src/journal/switch.ts:170-180`: usage buckets and admission lists only), and its tag parser reads the keyed digest from the key's name to its end (`src/journal/compaction.ts:341-349`). From Phase 21:
  - `windowLive` treats a `session/` record as live while `lastActivity` is within 24 hours, and its markers and pages as live with it;
  - the tag parser reads `session/<digest>` only; `pending/` and `flow/` keys are named by `sessionId` and carry no tag;
  - **migration:** the first write to a session after the switch moves it from `session/<old digest>` to `session/<new digest>` in one batch that expects the old key's version and the new key's absence (version 0), its `sessionId` unchanged; reads go through the older keys until then, as usage reads do (`olderKeys`, `src/pipeline/reserve.ts:660-669`). Every live session is migrated or ended within 24 hours of a switch: a session written after the switch is migrated by that write, and one not written ends 24 hours after its last activity, which came before the switch.
- **Retired keys stay while something live needs them** (A-20; open item 24). A content key must stay in `config.keys`:
  - **for lookup,** while a live `session/` record is tagged with it (at most 24 hours after the switch, above);
  - **for fingerprints,** while a live page holds fingerprints made under it (`ledger.sets`), which is until that session ends: a busy session's pages stay matchable for as long as it lives.
  Startup refuses, before serving, when a key that live state needs isn't loaded [DOCUMENTED text]: `MCPack: the retired content key "<id>" is still needed by <n> live sessions (the last until gate time <t>); keep it in config.keys until then. See docs/journal.md "Switching keys".` (`mcpack journal verify` prints the same `needed key:` line.) This replaces the first revision's "loaded at least 24 hours", which hid a busy session's pages, and an unmigrated session's counts, when the key went early.
- **The carry index is paged and versioned** (A-16). Today every carried key goes into one `mcpack/carried` record (`src/journal/switch.ts:288-290`, `:396`; `src/journal/file-store.ts:1989`) in one frame of at most 17,408 bytes (`MAX_FRAME_BYTES`, `src/journal/format.ts:55`), and the chain replaces its carried list with each write of it (`#applyCarried`, `src/journal/chain.ts:873-896`). From Phase 21:
  - the switch **stages** pages `mcpack/carried/<n>` = `{ v: 1, epoch, items }`, each at most 16 KiB as the writer measures it, in batches of at most 4 MiB (`MAX_PAYLOAD_BYTES`, `format.ts:49`), before its announcement; `epoch` is the switch's own random ID;
  - the announcement batch **publishes** the index `mcpack/carried` = `{ v: 1, epoch, pages: <count> }` atomically with the switch, and deletes pages of a higher number left by an earlier, larger switch;
  - readers, the chain included, take the pages `0` to `count - 1` whose `epoch` equals the index's, and ignore any other (a stale page of a switch that never announced, a page beyond the count); the chain keeps the items per page and their union, instead of one list;
  - an index of the old form (`{ v: 0, items }`, unreleased `main`) is read as one page.
- **Compaction, reopen and catch-up** keep sessions, markers and pages as they keep any live key: the snapshot restates them, recovery restores them, and another copy's writes arrive by catch-up. **Compaction drops** a `pending/<sessionId>/…` or `flow/<sessionId>/…` key whose session record is gone or names another `sessionId`, as it drops the grants of dropped holds (`src/journal/compaction.ts:492-497`); an ended session's record goes as an expired window key does (`:484`).

### 6.6 Data-class labels **[PUBLIC, STABLE]** (v1 §0.4 item 1)

```ts
// ToolRule (src/rulebook/types.ts:79-99) gains:
  /**
   * What this tool's results carry (docs/contracts.md §3.6): calling it adds them to the caller's session reach, and
   * cross-tool rules name them. At most 8 labels, each 1–64 bytes of [a-z0-9_.-] starting with a letter or digit, unique.
   *
   * @since v2.0 (Phase 21)
   */
  readonly dataClasses?: readonly string[];
```

- **Normalised** sorted; **absent stays absent**, so a rulebook without labels, `meta`, `flow` or session conditions has **the same policy hash as before** (21-06's first test pins one).
- **Sealed** in the manifest with the rulebook (`policyHash`).

### 6.7 Session conditions **[PUBLIC, STABLE]** (A-2)

```ts
/**
 * A condition on the caller's session (docs/contracts.md §3.6), in `denyIf` and `hold.when` beside argument
 * conditions, with the same `id` rules. A full set counts as holding everything, so a condition on it only tightens.
 *
 * @since v2.0 (Phase 21)
 */
export interface SessionCondition {
  readonly id: string;
  readonly session:
    /** True when the session reached this data class, or its data-class set is full. */
    | { readonly reached: string }
    /** True when the session called this tool, or its tool set is full. */
    | { readonly reachedTool: string }
    /**
     * True when a result in the session was lost to screening: 'response' (a response_* count, or screen_lost),
     * 'flow' (a flow_* count, screen_lost, a loss flag still running, or this call's own flowIncomplete), 'any'
     * (either).
     */
    | { readonly unscreened: 'any' | 'response' | 'flow' }
    /**
     * True while a result in the session is still to be screened: 'response' (a pending response screen), 'flow'
     * (a pending flow screen), 'any' (either). Concurrent calls of the person count: a rule with it holds while any
     * is in flight.
     */
    | { readonly pending: 'any' | 'response' | 'flow' };
}

// ToolRule.denyIf and HoldRule.when become:
  readonly denyIf?: readonly (Condition | SessionCondition)[];
  readonly when?: readonly (Condition | SessionCondition)[];
```

- **Lost and pending are apart** (the first revision let any pending marker satisfy `unscreened`, so two concurrent calls tripped a deny): `unscreened` is about results that will never be screened; `pending` is about results still on their way, which a rulebook chooses to wait for or not.
- **Startup checks:** `reached` names a label some tool rule declares (a typo would never fire); `reachedTool` names a served tool; IDs unique per tool and under v1 §3.4's reserved-prefix rule; at most 16 conditions per list, as today.
- **The built-in rule engine** evaluates them from `ctx.session`: a `denyIf` hit is `critical`, a `hold.when` hit `high`, as for argument conditions (`src/engine/rule-engine.ts:91-101`). Deterministic: the context is the only input.
- **Sealed** with the rulebook; a rulebook without them hashes as before.

### 6.8 Multi-engine holds, required approvals and the approval re-check (Q9; A-6, A-18)

**Today** stage 7 keeps the first engine's hold (`held ??= decision`, `src/pipeline/stages.ts:770`; `run.ts:384`), the built-in engine cuts its own hits at 16 (`src/engine/rule-engine.ts:77`), `holdRules` records that one decision's IDs (`src/holds/admit.ts:423`), and FU-13 compares only them and one role (`run.ts:386-393`). A call hold has one approver role and **alternates**: `alsoApprovedBy` are roles that may approve instead (`src/approvals/rule-ar.ts:18-20`); the hold keeps one decision (`decided?`, `src/holds/hold-store.ts:315`; `src/approvals/queue.ts:261-265`), and the first approval by any of those roles writes the grant `grantKeyOf(key, 0)` and starts the run (`queue.ts:430-460`). Plan holds already need several roles: `approverRoles`, a `decisions` list, one grant per role by compare-and-set, `approval.approved_partly` until the last, a deny by any role ends the hold (`queue.ts:498-575`). **The first revision put a second engine's role into `alsoApprovedBy`, which would have let either role approve alone** (round 2). **From Phase 21:**

**Obligations.** Each engine that holds contributes one obligation: `{ engine: '<name>@<version>', rules: <its complete hit IDs, sorted, deduplicated>, role, alternates }`, taken from its complete output before any cap (the built-in engine's full hit list; a configured engine's output as `readEngineOutput` read it, before `sanitise`'s cut, `risk-engine.ts:260-270`). `role` is the engine's `hold.approverRole`, else the rule's `hold.approverRole` (as today, `src/holds/admit.ts:396`); `alternates` is the rule's `hold.alsoApprovedBy` when `role` is the rule's own approver role, and empty otherwise. The hold binds the sorted obligations by a digest, `obligationsDigest` (SHA-384 of their canonical JSON), stored on the hold [INTERNAL].

**Required approvals [PUBLIC, STABLE] (A-18).** The hold needs one approval per distinct obligation, each satisfiable by its role or one of its alternates:

```ts
/**
 * One approval a held call needs (docs/contracts.md §6): one per engine that held it, met by an approver of `role`
 * or of one of `alternates`.
 *
 * @since v2.0 (Phase 21)
 */
export interface ApprovalRequirement {
  /** The holding engine, `name@version` (the rulebook's built-in engine: `mcpack-rules@1`). */
  readonly engine: string;
  readonly role: string;
  /** Roles that may approve instead (the rule's alsoApprovedBy); sorted; may be empty. */
  readonly alternates: readonly string[];
}

// HoldStatement (src/approvals/statement.ts:87-113) gains, for a call hold:
  /** Every approval the call needs, in engine order; present exactly when there is more than one (docs/contracts.md §6). */
  readonly approvals?: readonly ApprovalRequirement[];

// HoldView (src/approver/hold-view.ts:71-107) gains:
  /** A call hold that needs several approvals: each, and whether an approval has met it. */
  readonly approvals?: readonly (ApprovalRequirement & { readonly met: boolean })[];
  /** Every recorded decision, in order; `decided` stays the latest. */
  readonly decisions?: readonly { readonly decision: 'approve' | 'deny'; readonly approverRole: string; readonly at: number }[];
```

- **Bound into the statement:** a call hold with more than one requirement carries `approvals` in its `HoldStatement`, so the digest every approver signs (`statementDigest`) covers them. A hold with one requirement keeps today's statement byte for byte (its `approverRole`; its alternates are the rule's, sealed in the policy hash).
- **A hold event** of a call hold with several requirements carries `approverRoles`, every requirement's role and alternates, distinct, as a plan hold's event does (`PlanHoldEvent`, `src/plans/plan-store.ts:226-233`).
- **Stored** on `CallHoldRecord` [INTERNAL]: `requirements` (the list), `decisions: RecordedDecision[]` (in place of `decided`), `obligationsDigest`. Identical requirements (the same role and alternates) are merged; more than 8 is refused at admission with the fixed rule `hold.approvers_incompatible`; an engine that holds with no role where the rulebook names none is `hold.no_approver`, as today (`admit.ts:397`).

**Deciding** (`handle.approvals.decide`, the approver API; mirroring plan holds):
- **Who may decide:** an approver whose role meets at least one requirement still unmet. An approver whose role meets only met requirements, or who (by `approverKey`) already decided this hold, is refused `approval.already_decided`; one whose role meets none is refused as today (rule AR 3, read as `not_found`: `src/approvals/rule-ar.ts:18-22`). Self-approval rules apply per decision, as today.
- **An approval** meets every unmet requirement its role satisfies. It writes one grant per requirement it meets, `grantKeyOf(holdKey, i)` with `i` the requirement's index, each expected absent, and appends to `decisions`, in one batch that expects the hold's version. A non-final approval records `approval` with the rule `approval.approved_partly`, as plan holds do (`docs/evidence-rules.md:162`; its meaning widens to call holds, §10.4); the hold stays `pending`.
- **The final approval** (the one whose batch leaves no requirement unmet) records the approval and **starts the run, exactly once**: two approvers deciding at once both expect the same hold version, so one batch commits and the other re-reads, finds its requirement met or not, and decides again. Only the batch that meets the last requirement starts the run. The run's `authorized` record carries the final approver's `ApprovalEvidence`; earlier approvers have their own `approval` records, linked by `holdId`.
- **A deny** by any approver allowed to decide ends the hold `denied`, as for plan holds.
- **Grants survive** a retry, a reopen, a compaction and a takeover: they are kept with the hold, and dropped only with it (`compaction.ts:492-497`). A retry of the run (v1 §6.3) never asks for approvals again.
- **Holds without the new fields** (written by unreleased `main` before Phase 21): read as one requirement `{ engine: <the hold's engine, or the rulebook's>, role: approverRole, alternates: alsoApprovedBy }` and `decisions` as `[decided]` when set; their grant is index 0, as today. Their re-check has no `obligationsDigest`, so it passes only when exactly one engine holds, that engine's role is the hold's `approverRole`, and its first 16 rule IDs, capped as at admission, are the hold's `holdRules`; otherwise `rules.other_hold`.

**`holdRules`, capped the same way twice.** The `held` record's `rulesFired` and the stored `holdRules` are the first 16 IDs of the obligations' rules in firing order, deduplicated, capped identically at admission and at the re-check; the re-check never compares the capped list, it compares the digest.

**The re-check** (a run's check 7, `run.ts:364-394`) reads the session fresh with its version (§6.5), recomputes the obligations and compares their digest with the hold's: a different set of engines, rules, roles or alternates, including a role-only change and a change past hit 16, ends the hold `rules.other_hold`; a deny ends it `rules.deny`. The start batch expects the session version read.
- **A flow extractor that fails during the re-check** leaves the hold pending with `approval.engine_unavailable` (as an engine failure does, `run.ts:382`), since the failure may pass; more than 4,096 outgoing strings on a flow-protected receiver is the conservative outcome of §7.6.
- **Stricter only.** Drift, reach and flags only rise within a session, so a re-check can only get stricter while it lasts: an approved hold can end because the session went bad after it was held. This fails closed and is documented (Q9 (a), not (c)).
- **A session that ended** while the hold waited (24 hours idle) is re-checked fresh: §6.4's one way a session shrinks.
- **`admitHold`** receives the merged decision (the obligations, the stage-7 scores merged by §10.1, the first holding engine's `engine`), so the `held` record and the stored hold agree.
- **Sized at admission:** `worstHold` (`admit.ts:237`) includes the actual `requirements` and 8 decisions at their largest, beside its 8 executions; the later records of §10.2 are proven to fit there too.

### 6.9 Swarms and person resolvers (Q9) — docs

`docs/sessions.md` (new) says, for deployments where several agents work together:
- **One verified identity per agent,** so each agent has its own role (role mapping reads the principal, its `clientId` included).
- **Sessions and per-person caps key on `userKey`.** Give the agents of one job, or of one owner, the same `userKey` with a person resolver (`PersonResolver`, v1 §2; the issuer's configured person claim), so what one agent read and another sends out is one session.
- **Agents with different `userKey`s are different sessions:** a copy between them isn't seen, and their fingerprints can't even be compared, since each session's are keyed by its own `sessionId` (§7.4). That is the gap the cross-agent tests show (§7.10, XA-3).
- **One member's lost screen holds the group's flow-protected calls for up to 24 hours,** and one member's calls in flight count as pending for the group: that is what grouping means. The per-caller bound (§6.3) keeps one member from taking the group's 64 markers on one copy.
- **Never give an agent an approver token** (the approver audience, v1 §7).
- **On stdio,** a copy serves one static principal, so everything over one connection is one session.
- **One noisy agent of a group** can fill the group's ledger (`flow_full`, and loss flags for what it then drops); label only the tools whose data matters, since only labelled tools that a `flow` rule reads are fingerprinted (§7.4).

### 6.10 Tests (SS)

| ID | Asserts |
|---|---|
| SS-1 | Keyed on `userKey`: two clients (two `quotaKey`s) of one person share a session; two persons don't |
| SS-2 | Each cap, by count and by bytes (escaped names included), sets its flag; nothing evicted; the flag stays; a session condition on a full set holds. **At the line:** a record grown to 14,336 bytes with escaped names, then every count, time, drift value, array and ledger set widened to its largest, under the longest session key, measures at most 16,384 bytes (computed: 16,069); a class past the full set counts in `flowUnknown` |
| SS-3 | 24 hours idle ends a session, measured on the gate clock (a seam steps `Date.now` back and forward, and a clock reset); `lastActivity` moves on every activity, so a busy session never ends; the sweep never deletes a newer incarnation; no API resets one |
| SS-4 | Two copies (`test:multi`), concurrent responses and calls of one person, with barriers forcing the overlap: no change lost (an independent model); a decision that read a stale version decides again |
| SS-5 | Reopen, compaction, and a content-key switch keep sessions, markers and pages; `windowLive` carries them; migration expects both key versions; the carry index staged over several batches past 4 MiB (a deployment with 5,000 live sessions), published with the switch, a stale page of an unannounced switch ignored, a smaller later switch deleting higher pages, the old index form read; another copy's catch-up sees them; startup refused when a retired key a live page needs is missing, and the same line from `journal verify` |
| SS-6 | Required approvals: two engines holding with roles A and B; **A alone, and B alone, never start the run** (`approval.approved_partly`); A then B starts it once; the same approver twice, and a second approver of an already met role, refused `approval.already_decided`; an approver whose role meets both requirements at once starts it; **A and B deciding concurrently** (barriers) start it exactly once; a deny after a partial approval ends it; grants kept through a retry, a reopen and a compaction; nine distinct requirements refused `hold.approvers_incompatible`; a hold of the old form (one decision, no digest) approved and re-checked as stated; the statement digest covers `approvals`; the hold event lists `approverRoles` |
| SS-7 | The re-check: a session gone bad after the hold ends it `rules.deny` or `rules.other_hold`; a second engine's new hold, a role-only change, an alternates change and a change at hit 17 each end it; a version conflict re-checks; an extractor failure leaves it pending |
| SS-8 | An unlabelled rulebook's policy hash is byte-identical to Phase 20's; each new rulebook field changes it; session conditions in `denyIf` and `hold.when`, each kind, each startup error; `unscreened` holds on a loss and never on a call merely in flight; `pending` holds on one in flight, per kind (a slow unlabelled tool counts for `response` only when the hook screens it, and never for `flow`) |
| SS-9 | Markers: written at dispatch, one per execution; resolved once at settlement (an idempotent retry after an uncertain commit); **kept across a build-mode handler timeout and resolved by the late result**; deleted with no flag on a no-answer and a wrap or proxy timeout; converted to a loss flag by the sweep after a copy killed mid-call (and with a run's `copy_died`), by the dispatching copy after a settlement D9 refused, and by an operator's settlement; deleted by `onLate` for a reservation that landed after its timeout; a call still running past its deadline converted, and its later result still fingerprinted, with no count changed twice; a re-dispatch re-checks the session and writes its own marker |
| SS-10 | Loss flags: set for the lost result's classes, read as matches by `flow` rules (`flow.lost`), ended exactly 24 hours after they were set on the gate clock **while the person keeps calling** (no indefinite hold), extended by a later loss; the session's end ends them |
| SS-11 | Delivery: a check-back's stored result and a reconcile's replay add reach and fingerprints to the receiving session, durably, **before** the result is returned; a D9 refusal of that batch refuses the delivery and keeps the stored result; a delivery at a 24-hour boundary goes to the new incarnation |
| SS-12 | Bounds: the 65th outstanding marker of a person refused `session.pending_limit` in enforce, forwarded with `screen_lost` and a loss flag in watch; a 17th of one caller on one copy likewise; one caller's 16 leave room for another's |
| SS-13 | Compaction drops a session's orphaned markers and pages, never a live session's |

---

## 7. Cross-tool rules and `FlowDetector` (Q10; v1 §0.4 item 4)

"A mechanism for rules about data copied from one tool's result into another tool's arguments; specific detectors are adapters" (REQ-v2-cross-tool-rules). Core keeps keyed fingerprints of result values per session; a `FlowDetector` decides what a value is, the same way on both sides; rules on the receiving tool decide what a match means.

### 7.1 The adapter **[PUBLIC, STABLE]** (in `src/contracts.ts`, exported from `@llvs/mcpack`; v1 §3.7)

```ts
/**
 * What a flow detector extracts values from (docs/contracts.md §3.7): a result's projection, or a call's outgoing
 * arguments and the caller `_meta` keys the gate forwards with them.
 *
 * @since v2.0 (Phase 21)
 */
export type FlowInput =
  | { readonly kind: 'result'; readonly tool: string; readonly response: ResultProjection }
  | {
      readonly kind: 'call';
      readonly tool: string;
      /** The arguments as the gate forwards them: canonical in enforce mode, as sent in watch mode. */
      readonly args: Readonly<Record<string, unknown>>;
      /** The caller `_meta` keys forwarded with them (docs/contracts.md §4.5); empty when none. */
      readonly meta: Readonly<Record<string, unknown>>;
    };

/**
 * Cross-tool adapter (docs/contracts.md §3.7): finds the values that identify data (an email address, an account
 * number, a key) in a result and in a call, with the same function on both sides. Core keeps keyed fingerprints of
 * what it returns for results and matches what it returns for calls; the detector keeps no state. Deterministic,
 * as an engine must be.
 *
 * @since v2.0 (Phase 21)
 */
export interface FlowDetector {
  /** 1–32 bytes of [a-z0-9_.-], starting with a letter or digit. */
  readonly name: string;
  /** 1–31 bytes of printable ASCII other than space and '@'. `name@version` must equal the manifest's `hooks.flowDetector`. */
  readonly version: string;
  /** The values in `input`: each a string of 8–1,024 UTF-8 bytes with no lone surrogate. A cooperative 1,000 ms deadline (docs/contracts.md §3.5). */
  extract(input: FlowInput, signal: AbortSignal): readonly string[] | Promise<readonly string[]>;
}
```

- **Its identity is a pair.** Neither part may contain `@`, so `name@version` (at most 64 bytes, the manifest's limit for a hook version, `src/manifest/manifest.ts:107`, `:383-391`) splits at its only `@`. Records, pages and the fingerprint store the pair, never the joined string. (The first revision allowed 64 bytes each, and an `@` in either part.)
- **Configured** as `config.flowDetector` [PUBLIC, STABLE] (a new key of the shared configuration; a gated deployment only, §3.10). Without one, core's default extractor (§7.2) runs whenever fingerprints are on.
- **Fingerprints are on** when the rulebook has a `flow` rule, `config.flowDetector` is set, or the configured risk engine declares `flowFingerprints: 'all'` (which alone turns extraction on, with the default extractor when no detector is configured).
- **Its rules,** as an engine's (v1 §3.3 rules 1–3): deterministic, the input read-only and deep-frozen, no wall clock, no state between calls that changes an answer. The runner is the response hook's (§5.3): the cooperative deadline, late answers ignored by `performance.now()` measured after the output is validated, bounded reading (at most 4,096 strings read), and the fair capacity of §5.3: call-side extractions have their own pool, so results can't use up the capacity another person's receiver needs.

### 7.2 The default extractor, `mcpack-tokens` version `1` **[DOCUMENTED]**, versioned

A heuristic, so [DOCUMENTED], not [PUBLIC, STABLE]: a later release may change it **only under a new version** (`mcpack-tokens@2`), which, being in the fingerprint (§7.8), is a configuration change.

- **Strings it reads:** result side, each projected text and URI, and every string in `structured` and `meta`; call side, every string in the arguments and the forwarded `_meta` values. Object keys aren't read (§7.9). **Numbers:** a safe integer whose absolute value has 8 digits or more, as the decimal text of that absolute value, so `-12345678` and `12345678` give the same value.
- **Values:** each string whole, and each token of it. Tokens: the string split at white space and at `"` `'` `` ` `` `<` `>` `(` `)` `[` `]` `{` `}` `,` `;` `|` `=` `?` `&` `:`; each token then without leading and trailing `.` `!` `*`.
- **Kept** when 8–256 UTF-8 bytes long **and** holding an ASCII digit or one of `@` `_` `/` `+` `#`: identifiers, addresses, keys and paths, not plain words. Exactly as written: no case folding, no normalisation.
- **Distinct values in first-seen order;** at most 4,096 strings returned (§7.3).
- **Vectors:**

  | Input | Values |
  |---|---|
  | `Contact alice@example.com for refunds.` | `alice@example.com`; the whole string (it has `@`) |
  | `mailto:alice@example.com` | `alice@example.com`; the whole string |
  | `https://evil.example/?e=alice@example.com&t=9` | `//evil.example/`; `alice@example.com`; the whole string |
  | structured `{ "iban": "DE89370400440532013000" }` | `DE89370400440532013000` |
  | structured `{ "card": 4111111111111111 }` | `4111111111111111` |
  | structured `{ "n": -12345678 }` | `12345678` |
  | `Transfer complete` | none (no digit or mark) |
  | `id=7` | none (under 8 bytes) |
  | `xalice@example.comx` | `xalice@example.comx` only: an embedded value with no delimiter isn't separated (§7.9) |

### 7.3 Symmetric extraction, its bound and its failures (Q10)

- **The same function on both sides:** the detector's `extract` (or the default) on a result's projection, and on a call's outgoing arguments plus forwarded `_meta`. So a value isolated in a result's text is found inside a longer argument string too, at a delimiter.
- **Reading stops at 4,096 strings,** on both sides, counted as read, not as distinct: a 4,097th string is never read, and **a string left unread makes the extraction incomplete** even when every string read was a duplicate.
- **Result side:** at most 256 distinct values per result are fingerprinted.
- **Call side:** the distinct values among at most 4,096 strings are inspected (in memory, against at most 4,096 fingerprints per key set, so the cost is bounded).
- **Failures and losses, by side.** A result-side loss sets the **loss flag** for the producing tool's classes (§6.3), so the values it lost act as matches for 24 hours (CTO decision 9; the second review's finding 6): protection doesn't depend on a separate `unscreened` rule.

  | What | Result side (persisted, §6.1) | Call side (this decision only) |
  |---|---|---|
  | Timeout, throw, reject, malformed, no capacity | No fingerprints from this result; `flow_error` + 1; loss flag; rule `flow.error` on the completion record | `flowIncomplete: true`; rule `flow.incomplete` on the decision record; the conservative outcome of §7.6 on a flow-protected receiver |
  | More than 256 distinct values, or a string left unread | The first 256 kept; `flow_dropped` + 1; loss flag; rule `flow.dropped` | `flowIncomplete: true`; `flow.incomplete`; conservative |
  | A cut projection (`truncated`) | Values beyond the cut never seen: `flow_dropped` + 1; loss flag; `flow.dropped` | — |
  | The ledger full (§7.4) | What fits is kept; `flow_full` + 1; loss flag; `flow.full` | — |
  | A page that can't be read (a key no longer loaded: refused at startup, §6.5) | — | `flowIncomplete: true` |

- **Call-side losses don't persist** (a refusal writes nothing to the session, §6.3): they are about this call's own values, and this decision sees them, in `flowIncomplete` and in `{ session: { unscreened: 'flow' } }` (§6.7).

### 7.4 Fingerprints and the paged ledger [ledger INTERNAL; bounds PUBLIC, STABLE] (A-16)

- **Which results are fingerprinted:** a tool's results only when its data classes meet some `flow` rule's `from`, or some `flow` rule has `from: ['*']`, or the configured risk engine declares `flowFingerprints: 'all'` (§5.1). One noisy unlabelled tool therefore can't fill a ledger that protects `pii`.
- **A fingerprint** is the first 16 bytes of HMAC-SHA384 under the content key, over the label `mcpack-flow-v1`, a zero byte, the session's `sessionId`, a zero byte, and the value's UTF-8, in base64url (22 characters). Never a raw value; domain-separated from every other keyed hash; **scoped to one session**, so fingerprints of two persons, or of two incarnations of one, can't be compared even by someone holding the journal. It doesn't depend on the detector: a value a later detector version extracts matches what an earlier one recorded.
- **Where:** pages `flow/<sessionId>/<n>`, `n` from 0 to 7, each `{ v: 0, fragments: [{ tool, classes, keyId, detector: [<name>, <version>], fps: [<22 characters>] }] }`, at most 15 KiB as the writer measures it.
- **One logical group per `(tool, classes, keyId, detector)`,** stored as fragments that may sit on several pages: a result's fingerprints fill the last page's remaining space, then continue on a new page, so **one result can span pages.** The record's `ledger.sets` lists the `(keyId, detector)` pairs in use, at most 8.
- **Deduplicated under every key:** an incoming value is fingerprinted under each key ID of `ledger.sets` still loaded (all are, §6.5); if any of those fingerprints is already in a fragment of its group under that key, the value isn't added again.
- **Bounds:** 256 fingerprints per result; 4,096 per session (`flowFingerprints`); 8 pages; 8 sets. Whichever binds first is "full".
- **Full:** later fingerprints are dropped: what fits of a result's is written, the rest dropped, `flow_full` counted once per result that lost any, and the loss flag set for its classes. Nothing is evicted: older fingerprints stay matchable.
- **Appending** goes in the settlement's batch (§5.6), with the session record's `ledger` updated in the same batch, so the record's version covers the pages too (§6.5, §6.8).
- **Matching** fingerprints a call's values under every key ID of `ledger.sets` and compares them with every fragment under that key, **whatever its detector version.** Pages are never deleted while their session lives: not at a detector change (a new generation), and not at a key switch, since a retired key stays loaded while a page needs it (§6.5). So the ledger only grows within a session (§8.1).
- **Ended sessions:** the sweep deletes their pages (§6.4); compaction drops orphaned ones (§6.5).

### 7.5 Matches: `ctx.session.flow`, `flowClasses`, `flowIncomplete`

- **When:** sessions are on, and the call's tool has a `flow` rule or a configured risk engine will read the context.
- **How:** the call's outgoing values (§7.3), fingerprinted, looked up in the person's pages read at the decision's version (§6.5). **Every matching producer is found first:** `flowClasses` is the complete union of their classes, and the rules are judged on it. Only then is the display cut: `flow` lists at most 64 producers, sorted by `fromTool`, each with `classes` the sorted union over its matched results and `matches` the count of distinct outgoing values that matched it.
- **In time for stage 7,** after the plan checks (an engine never sees a call without a usable plan, ADR-003 §1 (c)).
- **In watch:** the same, with the arguments as sent; a call that stops before stage 7 matches nothing (§3.1).

### 7.6 The `flow` rule on the receiving tool **[PUBLIC, STABLE]** (A-2, A-12)

```ts
/**
 * A cross-tool rule on the receiving tool (docs/contracts.md §3.7): what it means when this call's outgoing values
 * match fingerprints of an earlier result in the caller's session.
 *
 * @since v2.0 (Phase 21)
 */
export interface FlowRule {
  /** 1–64 bytes; unique among the tool's condition and flow rule IDs; under docs/contracts.md §3.4's reserved-prefix rule. */
  readonly id: string;
  /** The producing tool's data classes it applies to (1–8 labels a tool rule declares), or ['*'] for any fingerprinted result. */
  readonly from: readonly string[];
  /** 'deny' refuses (a critical hit); 'hold' holds for the tool's approver (a high hit), so the tool needs a `hold` block. */
  readonly action: 'deny' | 'hold';
}

// ToolRule gains:
  /** Cross-tool rules on this tool as the receiver, at most 8 (docs/contracts.md §3.7). A tool with one is "flow-protected". */
  readonly flow?: readonly FlowRule[];
```

- **Fires** when any of:
  1. `flowClasses` holds a class in `from`, or, for `['*']`, there is any match;
  2. **a pending flow screen** (§6.3) counts a class in `from` (`pending.flow`), or, for `['*']`, any (`pending.flowAll > 0`); or `pending.flowUnknown > 0`, for every rule: its result could carry the class;
  3. **the call's inspection is incomplete** (`flowIncomplete`): every `flow` rule of the tool fires, the conservative outcome (Q10's "unscreened when … extraction fails", applied to this decision);
  4. **a loss flag runs** (§6.3) for a class in `from` (`flowLost.flow`), or, for `['*']`, any; or `flowLost.unknown`, for every rule: a lost result could have carried it.
- **The built-in rule engine** evaluates it: `deny` rules with `denyIf`, `hold` rules with `hold.when`. Its ID is the rule ID recorded, beside `flow.pending`, `flow.incomplete` or `flow.lost` (§10.4) when case 2, 3 or 4 made it fire.
- **Startup checks:** labels declared somewhere; `hold` needs the tool's `hold` block; IDs as above.
- **Sealed** with the rulebook; a rulebook without `flow` hashes as before.
- **The first user** of the mechanism (Q10): `send_email` with `flow: [{ id: 'pii_out', from: ['pii'], action: 'hold' }]` holds a send that copies a value a `pii` tool returned, one sent while a `pii` read is still pending, and one sent within 24 hours of a `pii` result lost to screening.

### 7.7 Unscreened on loss (Q10)

Every way a fingerprinted result's values are lost sets the session's loss flag for its classes (§6.3, §7.3), which fires `flow` rules for 24 hours, and counts its reason (`flow_error`, `flow_dropped`, `flow_full`, `screen_lost`). A rulebook can also act on the counts for the whole session with `{ session: { unscreened: 'flow' } }`; an engine reads `session.unscreened`, `session.pending` and `session.flowLost`. A call-side loss acts on the call itself (§7.6 case 3).

### 7.8 Sealed in the configuration (Q10; A-13)

- **Bound by name and version.** `MANIFEST_HOOKS` (`src/manifest/manifest.ts:52`) gains `flowDetector`. A configured detector is code, so the manifest must name it, and the value must equal the detector's `<name>@<version>` exactly (§7.1's syntax, so the split is unambiguous); a difference is a startup error. (The existing check for code hooks verifies only that a version is present, `checkHookVersions`, `:762-771`; the risk engine's own name and version stay checked through the fingerprint, as today.)
- **The configuration fingerprint** gains `flowDetector: [<name>, <version>] | null` beside `engine` (`src/manifest/fingerprint.ts:225`); the default extractor counts as `['mcpack-tokens', '1']` when fingerprints are on. A detector change is a configuration change: a new generation.
- **Gated only:** `config.flowDetector` without a rulebook or a risk engine is a startup error (§3.10).

### 7.9 The documented limit

Fingerprints find **copied or embedded** values: a value a result held, sent whole or inside a longer string at a delimiter. They don't find a value that was **rewritten, summarised, translated or encoded** (base64, hex, URL encoding), split across arguments, reordered, shortened below 8 bytes, embedded with no delimiter, or, with the default extractor, changed in case. They don't read **object keys**, content parts' `_meta`, or text past the projection's cut (that loss sets the loss flag instead). They don't link **different persons** (different `userKey`s), or a value past a session's end. A detector may normalise on both sides to widen recall; paraphrase is beyond any fingerprint. `docs/sessions.md` says so, and the cross-agent tests measure it (§7.10, XA-10).

### 7.10 The cross-agent data-flow tests (XA), shipped in Phase 21 (Q9, Q10)

The board requires dedicated tests where agent A reads sensitive data and agent B sends it out. They run in `npm test` (one process, two principals) and `npm run test:multi` (two copies of one generation), each in enforce and in watch:

| ID | Scenario | Expected |
|---|---|---|
| XA-1 | A (`clientId` a) reads `read_customer` (`dataClasses: ['pii']`), whose result holds `alice@example.com`; B (`clientId` b, the same person through a person resolver) calls `send_email` with it as `to` | Enforce: held (`pii_out`); watch: `wouldBe: { outcome: 'hold', stage: 'rules' }` |
| XA-2 | The same value embedded in B's `body` text, in a URL query (`?e=…`) and after `mailto:` | The same |
| XA-3 | A and B as **different persons** (no resolver grouping) | **Not caught**: no match; the test asserts the gap the docs state |
| XA-4 | B sends the value base64-encoded, upper-cased, split in two, paraphrased, and embedded with no delimiter | Not caught; each recorded as such (the limit) |
| XA-5 | `send_email` with `hold.when: [{ id: 'after_pii', session: { reached: 'pii' } }]`, after A's read | Held (grouped); not (ungrouped) |
| XA-6 | A's read with a detector that throws; B's send | Held by the loss flag (`flow.lost`), with or without an `unscreened` rule; free once the flag ends 24 hours later |
| XA-7 | A on copy 1, B on copy 2, one journal (`test:multi`) | Caught |
| XA-8 | Between A's read and B's send: a restart, a compaction, a content-key switch, a detector version change (a new generation) | Caught |
| XA-9 | B puts the value in an allow-listed `_meta` key instead of an argument | Caught (outgoing `_meta` is extracted); a key not allow-listed is dropped in enforce and caught in watch |
| XA-10 | A measurement over seeded variants of each transform class of §7.9 | A table of found and missed per class, printed by the test and copied into `docs/sessions.md`; the test fails if a class documented as found is missed |
| XA-11 | A noisy unlabelled tool of the same person returns 16 × 256 identifiers before A's read | Not fingerprinted: B's send is still caught; with `from: ['*']`, the ledger fills, `flow_full` is counted and the loss flag holds B's send |
| XA-12 | B's call carries 4,095 decoy tokens and then the value (4,096 strings); then 4,096 decoys and the value | 4,096: caught by the match, at the inclusive limit; 4,097: `flowIncomplete`, held as the conservative outcome; and 4,096 copies of one decoy followed by the value: the value unread, `flowIncomplete` |
| XA-13 | A's read still running (a slow tool) when B sends; and A's copy killed mid-call | Held while pending (`flow.pending`); after the kill, held by the loss flag the sweep sets, for 24 hours from the conversion, however busy A and B stay |
| XA-14 | A partial result, and a full ledger | The fingerprints that fit match; the rest counted `flow_full`, and the loss flag holds a send of one of them |
| XA-15 | Two persons with the same value | Their fingerprints differ (scoped to `sessionId`) |
| XA-16 | A held `pii` read of A's approved and run; A's session ends (24 hours idle); A checks back and gets the stored result, then B sends it | The check-back adds reach and fingerprints to the new session before returning: the send is caught |
| XA-17 | A's result holds 300 identifiers; B sends the 290th | Not fingerprinted (past 256): `flow_dropped`, and the loss flag holds the send |
| XA-18 | A's read; B sends while A's settlement batch is refused by D9 | The result returns to A; the marker stays, then becomes a loss flag: B's send held throughout |

The board's live repeat with real clients and agents, after the phases: §14.1.

---

## 8. The four guarantees (Q11 (b)) **[PUBLIC, STABLE]**, v1 §3.8

### 8.1 Definitions

1. **Scores never decrease.** For every session (one `userKey`, one incarnation, from its start to its end, §6.4) and every score name: after every step that commits (a result screened on any copy, a call, a reopen, a compaction, a content-key switch, another copy's catch-up), the stored value is at least what it was, and a name once stored stays. `driftFull` goes from false to true and never back. A response with a negative, non-finite or malformed score changes no score (it adds `response_error`). Call scores never raise drift. Only the session's end resets them.
2. **Floors hold.** For every call, the outcome (enforce) or the would-be outcome (watch) is the strictest of its components **in pipeline order**, `deny` over `hold` over `allow`:
   - a stage that refuses is a `deny` (its answer may be the plan hint);
   - at stage 7, each engine's component is its decision after v1 §3.3 rule 5: an `allow` with a critical hit is a `deny`; a `hold` with a critical hit stays a `hold`;
   - the rulebook's argument and session conditions and `flow` rules (with their pending and incomplete cases, §7.6) are the rule engine's hits.
   No component's `allow`, and no score however high or low, makes the outcome milder than another component's `hold` or `deny`. In watch, the forwarded call is refused only by §3.1's **Refused** rows.
3. **Hard rules dominate.** In enforce, a call that `forbiddenFor`, a `denyIf` condition (argument or session), a `deny` flow rule, an engine's critical hit on an `allow` or a `deny`, or D9 refuses is refused, whatever any other engine returns and whatever the scores, plan or session. (A `hold` with a critical hit stays a hold, by rule 5.) In watch, `forbiddenFor` still refuses; the others give `wouldBe.outcome: 'deny'`, except D9, which dispatches unrecorded and leaves no `wouldBe` record, only the `gap` record's count (§3.7).
4. **Reach never shrinks.** For every session, `reach.tools` and `reach.dataClasses` only gain members, and their full flags only go from false to true, across calls, responses, check-back and replay deliveries, a reopen, a compaction, a content-key switch, a detector change (a new generation), another copy's catch-up and concurrent copies, until the session ends (24 hours idle). The unscreened counts and the fingerprint ledger only grow the same way: no page is deleted while its session lives, and a retired key stays loaded while a page needs it (§6.5, §7.4). **A pending marker goes only when its own execution settles definitively** (it stays across an `uncertain` settlement that a late result can follow), and then either its result was screened or a loss flag takes its place; **a loss flag ends only 24 hours after it was last set,** or with the session.

There is no cap at which anything is evicted (16 scores, 64 tools, 32 classes, 4,096 fingerprints): the full flags only tighten (§6.2).

### 8.2 The method

- **Generators:** `seeded()` (`src/conformance/seeded.ts:33`; one seed gives one sequence on every platform). No `fast-check`, no new dependency.
- **A case** is a seeded sequence of up to 50 steps: calls (tools, arguments, principals of a few persons, some sharing a `userKey`); responses (scores below, at and above the stored ones, negative, `NaN`, huge; throws; timeouts); engine outputs (each outcome, with and without critical hits, 0–20 rules, 0–20 scores, two engines holding with different roles); and state steps: a reopen, a compaction, a content-key switch with key retirement, a detector change, gate-clock steps across the 24-hour boundary, a crash after an uncertain commit, a crash mid-call (the sweep's conversion), a build-mode timeout followed by its late result.
- **Near the caps:** a fifth of the cases start from a seeded session already at 60 tools, 30 classes, 15 scores and 4,000 fingerprints, so 50 steps can cross every cap and the eviction control can fail.
- **10,000 cases per guarantee in `npm test`,** through the real code paths: the pipeline, the response runner, the file store. The bulk runs over the file store with an in-memory `FileOps` seam (as `journalIo`, `src/serve.ts:569-570`); a seeded tenth of them over a real temporary journal on disk. **Concurrent copies** (two processes over one journal) run in `npm run test:multi`, 500 cases per guarantee, with worker processes reused across cases and barriers that force two copies' operations to overlap on one person.
- **An independent model:** a plain in-memory model of §8.1 (max, union, strictest-wins, the pending rule, loss flags and their 24-hour end, key retention), written in the test and sharing no code with `src/`; after each step, the committed state and each decision are compared with it.
- **A negative control per guarantee,** run by the same test, which must fail: a merge that keeps the last score instead of the maximum; a floor where a later `allow` overrides a `hold`; an engine result that wins over `denyIf`; a reach update that evicts at its cap; a settlement that clears another execution's pending marker, a timeout that deletes its own before a late result, a loss flag that a later activity clears. A control that passes makes the guarantee's test fail as vacuous.
- **On failure:** the seed, the case and step index, and a compact trace of the steps are printed; a constant in the test file replays one seed (no environment variable).

---

## 9. `argHash` (Q12 (A); v1 §0.4 item 6)

**The rule [PUBLIC, STABLE]:** one form per held call. Every record of a held call carries the hold's content hash, the run's `authorized` record included.

| Records | `argHash` |
|---|---|
| A direct call's `authorized`, `completed`, `uncertain`; a pipeline `denied` once the arguments parsed; a watch call's `authorized` and `completed` (over the canonical form of the copy it forwarded) | **The argument hash** (canonical arguments alone; `callArgHash`, `src/pipeline/reserve.ts:368-370`): unchanged |
| A call hold's `held`; its `approval` records; the `denied` record of a call refused at hold admission | **The content hash** (the tool's name and the canonical arguments; `contentHashOf`, `src/holds/hold-store.ts:141-143`): unchanged |
| **A run on approval's `authorized`; a dead letter's re-dispatch's `authorized`** | **The hold's content hash, through `fittingArgHash`:** the hash when the active content key made it, else `null`. **The only change:** today they carry the argument hash, because a run is reserved as a direct call is (`reserve.ts:944`, `argHashOf`) |
| A run's and a re-dispatch's `completed` and `uncertain`, the late records of v1 §6.3, a hold's `expired` and `dead_letter` | The content hash through `fittingArgHash`: **already so today** (`evidenceFor`, `hold-store.ts:820-838`; `:1010`; `src/approvals/dead-letter.ts:589`) |
| `plan` records; a plan hold's `approval` and `expired` | The plan's request hash: unchanged |
| A check-back's `denied` (`hold.check_back`) | `null` (no staged call, `src/gate.ts:1025`): unchanged |

- **Two hashes in the reserve path, named apart.** For a run, `reserve` keeps computing the operation's argument hash (`opArgHash`), which the operation record stores, the reconcile compares (`reserve.ts:1096`) and the sealed result binds (`sealAd('result', opKey, argHash)`, `reserve.ts:518`, `:527`); and it writes `evidenceArgHash`, the hold's content hash through `fittingArgHash`, into the `authorized` record only (`reserve.ts:944`). The settler that `reserve` hands back keeps `opArgHash` (`reserve.ts:1079`), and a run's own settlement writes its records through `evidenceFor` (`hold-store.ts:820-838`).
- **`fittingArgHash` is given the method,** not a fixed one: today it tests the prefix `hmac-sha384:<key ID>:` (`hold-store.ts:227-229`), which a later method would miss. The key ring has no method field (`LoadedKeyRing`, `src/keys/provider.ts:137-142`; `keyedDigest` takes the algorithm from its caller, `src/crypto/digest.ts:49-55`), so the caller passes the journal's active hash setting's algorithm beside the active key ID, and the prefix is `hmac-<alg>:<key ID>:`.
- **So** `HoldStatement.contentHash === held.argHash === the run's authorized.argHash === its completed.argHash`, under one content key. **The example's auditor** asserts it: today its check lists the approval, completion and refusal records and leaves the run out (`examples/e2e/run.ts:679`); the run is added.
- **Across a content-key switch** (only dead letters outlive one, v1 §10): a re-dispatch after the switch carries `null` on every record whose hash was made under the earlier key, and records link by `holdId`. **A cross-key test:** a dead letter re-dispatched before the switch carries the content hash; one re-dispatched after carries `null` and the same `holdId`; a late result after the switch likewise.
- **v1 §9.1's table** "What `argHash` covers" is rewritten: two forms for calls (a direct call's argument hash; a held call's content hash, on every one of its records) and the plan form; the paragraph "So one held call's records carry two values" goes. The `CallerEvidenceRecord.argHash` comment (`src/contracts.ts:416`) names the forms.
- **No migration:** nothing is released; a development journal's old values stay as written (`mcpack journal verify` reads no `argHash` value).

---

## 10. Scores, record fitting, `toolError`, rule IDs and reserved prefixes

### 10.1 Scores in records (not covered, item 3) **[PUBLIC, STABLE]**

- **`authorized`, `held`, and a `denied` record refused at stage 7:** `scores` is the merge of the stage-7 engines' scores, **by maximum per name, the first 16 names in sorted order** (v1 §3.3 rule 6's order). Today no record carries scores: stage 7 keeps rule IDs only (`src/pipeline/stages.ts:768`), and the `held` record writes `engine` but no `scores` (`src/holds/admit.ts:558-572`). The built-in rule engine returns none (`src/engine/rule-engine.ts:76`).
- **The completion record** (`completed`; a run's `uncertain` for a tool error): the response's scores (§5.5). The field means "the scores this decision or response produced"; the session's drift isn't written into records.
- **Absent when empty.** Never on a refusal before stage 7.
- **Merged scores** across the rule engine, the configured engine and the response hook: decisions by maximum (above); the session's drift by maximum (§6.5).

### 10.2 Fitting records into 16 KiB **[PUBLIC, STABLE]** behaviour

- **Measured exactly, as committed.** A record is measured as the writer measures it: the UTF-8 of `JSON.stringify([key, value])`, escaping included (`recordBytesOf`, `src/state/records.ts:157-159`; the writer's own `recordBytes`, `src/journal/file-store.ts:646-648`, `:1089-1090`), **after** the changes the commit makes to it, the `upstream` stamp and the evidence profile (`mapEvidence`, `src/state/records.ts:215`; `withEvidenceProfile`, `src/evidence/profile.ts:100-109`). The fitting code applies both itself before measuring, so what it measures is what the writer gets. **The limit is 16,384 bytes, inclusive** (`PERSISTED_LIMITS.recordBytes`): a record of 16,384 bytes is written, one of 16,385 is not. No headroom is subtracted (the first revision's 256 bytes made the real line 16,128, which its own test contradicted).
- **Escaping counts.** An estimate of unescaped bytes is not the measure: eight delegation hops of 256-byte issuers and subjects stored as JSON strings (`src/holds/admit.ts:205`; `src/identity/limits.ts:197-208`), each escaped once more inside the record, can by themselves pass 16 KiB when their characters escape long.
- **Which records may be cut, and which are refused:**

  | Record | Too large |
  |---|---|
  | **Enforce `authorized` and `held`** | **Never cut.** The call is refused `record_too_large` at its decision (in enforce, as today: `src/evidence/profile.ts:30-31`, `src/plans/plan-store.ts:817-825`). Under the `raw` profile its `args` are never left out: an audited call keeps its arguments, or doesn't run |
  | Enforce `plan` | Refused `record_too_large`, as today (`plan-store.ts:823-825`) |
  | `denied` (both modes); a plan's `unused_burst` alert | Cut in the fixed order below (today `args` only: `commitDenied`, `src/state/records.ts:194-203`; `plan-store.ts:819-822`); if its core still doesn't fit, written as the minimal refusal |
  | Watch `authorized` and `plan` | Cut in the fixed order below (watch never blocks on a record's size); refused `record_too_large` only if the core doesn't fit (§3.7) |
  | Settlement records (`completed`, `uncertain`, the late records of v1 §6.3, `expired`, `dead_letter`) | Cut in the fixed order below; if still too large, written as the **minimal settlement**: the record's own fields (the same caller fields as the call's admitted `authorized` record), the settlement's own rule alone, no optional field. It is never larger than the `authorized` record admitted for the same call, so it always fits: a settlement is never refused |

- **The fitting order is fixed:** (1) `meta.values` and `meta.redacted`; (2) `meta.wouldDrop`; (3) `meta.received`; (4) `args` (under `raw`; only in the records the table lets be cut); (5) `scores` past the first 4; (6) `rulesFired` past the first 4. Each cut sets the field's `truncated` where it has one.
- **What is never cut:** the record's own fields, `wouldBe`, `cumulativeSkipped`, `toolError`, and the **deciding rules.** Before step 6, `rulesFired` is ordered with the rule that decided the outcome first (the refusing stage's rule, the first critical hit of the engine whose outcome won, or the settlement's own rule), then the other critical hits in firing order, then the rest; step 6 keeps the first 4 of that order, so a decisive critical hit is kept wherever it fired. (v1 §3.3 rule 6 already orders one engine's hits critical first.)
- **At hold admission, every later record is proven to fit** (today `worstAuthorized`, `src/holds/admit.ts:198-231`, and `worstHold`, `:237`, cover part of this). A call hold is admitted only when each of these, built at its largest and measured as above, fits:
  - the `held` record as written;
  - the run's `authorized` record: the call's own caller fields, `args` under `raw`, the longest `upstream` value the configuration allows, 16 rules, 16 scores, `meta` at its limit, the largest `ApprovalEvidence` (a 4 KiB attestation, the longest approver role and key);
  - each `approval` record, at the same sizes;
  - the stored hold (`worstHold`): its `requirements`, 8 decisions and 8 executions at their largest (§6.8);
  - the minimal settlements of the run (`completed`, `uncertain`, `expired`, `dead_letter`), which follow from the `authorized` record.
  A plan hold proves its `plan`, `approval` and `expired` records the same way.
- **The limits' room** for `args` under `raw` shrinks by what `meta` and `scores` take; `docs/contracts.md` §2.3's measured figures ("a held request of up to 7,302 bytes") are re-measured with Phase 21's fields and restated.
- **Tests:** for each phase that grows, records at 16,383, 16,384 and 16,385 bytes as the writer measures them, built with legal escaped fields (control characters in delegation subjects, quotes in rule IDs and score keys) and with the profile and `upstream` stamp applied: 16,384 written, 16,385 refused or cut exactly as the table says; an enforce `raw` call one byte over, refused with its `args` intact in no record; a held call admitted at the line whose later `approval`, `authorized` and minimal settlement records are written; a decisive critical hit fired fifth, kept after step 6.

### 10.3 The `toolError` flag **[PUBLIC, STABLE]** (v1 §0.4 item 5; carry 4)

v1 §9.3's shape, unchanged, built in 21-04 and now marked [PUBLIC, STABLE]: `toolError?: true` on `completed` records only, when **the tool's own result** had `isError: true`:
- the reserved settlement (`src/pipeline/reserve.ts:841-855`): `completed` with `allow` for a tool with side effects, with `deny` (`quota.failed`) for one without;
- the unreserved path (`:916-918`), every watch call included;
- a run on approval of a `sideEffects: 'none'` tool that failed (`hold.failed`; `src/approvals/run.ts:472-482`);
- v1 §6.3 (b)'s after-settled `completed` records, when the result was an error.

**By origin, not by text:** a failure MCPack made itself (`isNoAnswer`, by object identity, `src/backend.ts:247-273`) never sets it, whatever its text; a build-mode handler's own throw and an upstream's `isError` result do, being the tool's answer (v1 §6.3). Never `false`; never on `uncertain` (the rule `hold.tool_error` says it there). **Analytics:** a `completed` record with outcome `allow` is a `call` event whatever `toolError` says, as v1.1 and Phase 19 decided (`src/evidence/analytics-view.ts:18-22`), late tool errors included; documented in `docs/analytics.md` (not covered, item 7).

### 10.4 New rule IDs **[DOCUMENTED]** (carry 6)

| ID | Phases | Meaning |
|---|---|---|
| `response.timeout` | `completed`, `uncertain` | The response hook didn't answer within 1,000 ms, or had no capacity free (§5.3); the result was returned unscreened |
| `response.error` | `completed`, `uncertain` | It threw, rejected or returned malformed output (a negative score among them), or the result couldn't be projected |
| `response.skipped` | `completed` | Watch mode: the call stopped before stage 7, so the hook wasn't run |
| `flow.error` | `completed`, `uncertain` | The flow extractor failed on the result, had no capacity, or the result couldn't be projected; the loss flag was set |
| `flow.dropped` | `completed`, `uncertain` | Some of this result's values weren't fingerprinted: more than 256, a string left unread, or a cut projection; the loss flag was set |
| `flow.full` | `completed`, `uncertain` | The session's fingerprint ledger was full: some of this result's fingerprints were dropped; the loss flag was set |
| `flow.incomplete` | `authorized`, `denied`, `held` | This call's outgoing values weren't all inspected (more than 4,096 strings, the extractor failed or had no capacity), so its tool's flow rules fired |
| `flow.pending` | `authorized`, `denied`, `held` | A flow rule fired because a call of the person's whose result could carry a matching class was still to be screened |
| `flow.lost` | `authorized`, `denied`, `held` | A flow rule fired because a result of the person's that could carry a matching class was lost to screening within the last 24 hours (a loss flag, §6.3) |
| `session.pending_limit` | `denied` | Enforce mode: the person already had 64 calls, or the caller 16 on this copy, whose results were still to be screened (§6.3) |
| `hold.approvers_incompatible` | `denied` | The engines that held the call need more than 8 distinct approvals (§6.8) |
| `plan.watch_only` | `denied`; `completed`, `dead_letter` (deny) | An enforce copy refused a plan declared in watch mode (a run on approval or a retry included) |

- **No `watch.*` ID** (Q6). `session` has one, `session.pending_limit`.
- **Widened meaning** of two existing IDs (`docs/evidence-rules.md:160-162`): `approval.approved_partly` covers a call hold with several required approvals, one met and others not (§6.8); `approval.already_decided` covers an approver who already decided a call hold, or whose role meets only requirements already met.
- **Rulebook IDs** (session conditions, `flow` rules) and engine IDs are deployment text, outside the catalogue (v1 §9.9).
- `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` gain each ID in the plan that first writes it.

### 10.5 `flow` and `session` reserved (not covered, item 2; A-4)

`RESERVED_RULE_PREFIXES` (`src/contracts.ts:105`) gains `flow` and `session`, in order:

```ts
export const RESERVED_RULE_PREFIXES = Object.freeze(['approval', 'args', 'call', 'call_tool', 'caller', 'clock', 'dead_letter', 'engine', 'evidence', 'flow', 'gate', 'hold', 'journal', 'mcpack', 'measure', 'plan', 'quota', 'raw_scan', 'response', 'role', 'rules', 'run', 'schema', 'session', 'settlement', 'target', 'tool', 'watch'] as const);
```

- An engine's rule ID `flow` or `flow.…`, `session` or `session.…` becomes malformed (`engine.error`), and a rulebook ID under them a startup error (B-21-12). The CHANGELOG names both prefixes.
- v1 §3.4's note becomes: core writes `response.*`, `flow.*` and `session.pending_limit`; `watch` is reserved, with no ID in 2.0.

---

## 11. The freeze (Q13)

### 11.1 What "frozen for 2.0.0" means

**v1 §0's status, from the Phase 21 merge into `main`:**

> **Status.** Frozen for 2.0.0 (the board, <date of the Phase 21 merge>): every part is [PUBLIC, STABLE], [DOCUMENTED] or [INTERNAL], and none is provisional. Until 2.0.0, a [PUBLIC, STABLE] part changes only by a recorded board decision, written as an erratum in the history file. From 2.0.0, the 2.x rule of §0.2 applies.

- **§0.1** loses the [PROVISIONAL] row and gains the open-and-closed-unions rule (§1.1); **§0.4** becomes "What Phase 21 settled", pointing at the history and this draft; **§3.1**'s heading loses "`evaluateResponse` [PROVISIONAL]"; **§9.3** becomes [PUBLIC, STABLE]; **§16** loses its last bullet; **§17** gains Phase 21's decisions.
- **New v1 sections:** §3.5 the response hook; §3.6 sessions, reach, data classes and pending screens; §3.7 cross-tool rules; §3.8 the four guarantees; §4.5 request and result `_meta`; §9.10 watch mode in evidence; §12.1 configured and effective modes, the mode pin (with `config.mode`, `config.enforce`, `config.flowDetector`); §13.4 the separate-OS-user check. `src/contracts.ts` gains every type of this draft marked for it, word for word with `docs/contracts.md` (`test/contracts.test.ts`).
- **Versions:** `contracts: 'adr004-v1'` stays (it names the revision that freezes; `CONTRACTS`, `src/conformance/report.ts:17`). `MCPackMetrics.v` stays 1; evidence `v: 0`; approver routes `/v0/`.

### 11.2 `SUITE_VERSION` 2 and its checks **[PUBLIC, STABLE]**

`SUITE_VERSION` becomes 2 (`src/conformance/report.ts:15`; typed `number`, so typed callers don't break; v1 §14.1). **Additions** (exported from `@llvs/mcpack/conformance`):

```ts
/** Check a flow detector (docs/contracts.md §3.7, §14.4). @since v2.0 (Phase 21) */
export function checkFlowDetector(detector: FlowDetector, options?: FlowDetectorCheckOptions): Promise<ConformanceReport>;
/** A valid, deep-frozen ResponseContext with defaults for every field not given. @since v2.0 (Phase 21) */
export function responseContext(partial?: Partial<ResponseContext>): ResponseContext;

export interface FlowDetectorCheckOptions {
  readonly inputs?: readonly FlowInput[];   // default: 200 generated (seeded), results and calls
  readonly repeats?: number;                // FD1; default 5, 2–100
  readonly seed?: number;
  readonly label?: string;
}
// RiskEngineCheckOptions gains:
  readonly responses?: readonly ResponseContext[];   // default: 200 generated when the engine has evaluateResponse
// SampleRecordOptions gains:
  /** Add records of a phase no MCPack version writes ('conformance_probe'), with the EvidenceBase fields and one unknown field, as O4 uses; the records are then EvidenceWireRecord (§11.3). */
  readonly probePhase?: boolean;
// ConformanceReport.kind gains 'flow_detector'; ConformanceProperty gains 'symmetry'.
```

**New checks** (required unless marked advisory):

| ID | Property | Asserts |
|---|---|---|
| RD1 | determinism | Each response context, `repeats` times and once as an unfrozen clone: the same `{ scores, rulesFired }`; the clone unchanged |
| RD2 | determinism | Changing only `decisionId` changes nothing |
| RD3 | determinism | Shuffled, 8 at a time: the same per context |
| RF1 | fail_closed | Raw output well-formed by §5.3 (scores finite and at least 0, no `outcome` or `hold`, rule 4's IDs and caps, at most 256 hits and score keys); through the response runner, nothing becomes `response.error` or `response.timeout` |
| RF2 | fail_closed | Every call settles within 1,000 ms, by `performance.now()`; p50 and p99 advisory |
| RF4 *(advisory)* | fail_closed | Called with an aborted signal, settles within 100 ms |
| RF5 *(advisory)* | fail_closed | At most 16 rules and 16 scores |
| FD1 | determinism | Each input, `repeats` times and once as an unfrozen clone: the same values in the same order; the clone unchanged |
| FD2 | determinism | Shuffled, 8 at a time: the same per input (no hidden state) |
| FS1 | symmetry | Every value extracted from a `result` input is extracted from a `call` input whose one argument is that value |
| FS2 *(advisory)* | symmetry | …and from one where it sits inside a longer string, between spaces |
| FF1 | fail_closed | Output well-formed (§7.3): an array of at most 4,096 strings of 8–1,024 bytes, no lone surrogate |
| FF2 | fail_closed | Every call settles within 1,000 ms, by `performance.now()` |
| FF4 *(advisory)* | fail_closed | Called with an aborted signal, settles within 100 ms |
| O4 | record_ordering | Records of a phase the sink doesn't know (`probePhase`), with an unknown field, are stored and read back unchanged, once each, in order, and pass `verifyEvidenceChain`; the same records with one byte changed fail it |

- RD and RF checks **don't apply** (`skip`) to an engine without `evaluateResponse`: an adapter written for suite 1 still reports `ok`.
- `sampleEvidenceRecords` now produces Phase 21's fields too (`wouldBe`, `cumulativeSkipped`, `toolError`, `meta` with `values` and `redacted`, `scores`), so O1–O3 carry them.
- **MCPack's own tests** (CF): suite 2 run **against the packaged exports** (`npm pack`, installed in a temporary directory, imported as `@llvs/mcpack/conformance`), and the packaged type declarations compiled by a consumer fixture that imports every new public type from its documented path; **an older adapter without the optional hooks** (an engine with no `evaluateResponse`, a sink and store written for suite 1) reports `ok: true` under suite 2; the references (the rule engine, the file sink and store, `mcpack-tokens@1` through `checkFlowDetector`) pass with an empty `notChecked`.

### 11.3 Unknown phases (A-3, A-17)

- **v1 §9.1 gains:** "Readers ignore a record whose phase they don't know, beyond its `EvidenceBase` fields. A minor release may add a phase; `CALLER_PHASES`, `GATE_PHASES` and `EvidencePhase` gain it then." So a later `response` phase (Q8 (c)) is a minor addition.
- **The known records stay a closed union** (`EvidenceRecord`), so code that has narrowed a record to `EvidenceRecord` keeps an exhaustive `switch` over `phase`. **Wherever stored or delivered records arrive, the type says that a later phase may too**, and a guard narrows:

  ```ts
  /**
   * A stored evidence record of a phase this version doesn't know (docs/contracts.md §9.1): its EvidenceBase fields,
   * typed; every other field opaque. Readers ignore it beyond those fields.
   *
   * @since v2.0 (Phase 21)
   */
  export type UnknownPhaseRecord = Omit<EvidenceBase, 'phase'> & { readonly phase: string } & { readonly [field: string]: unknown };

  /** What a sink or a reader of stored evidence may meet: a record it knows, or one of a later phase. @since v2.0 (Phase 21) */
  export type EvidenceWireRecord = EvidenceRecord | UnknownPhaseRecord;

  /**
   * True when `record` is of a phase this version knows (`CALLER_PHASES` or `GATE_PHASES`), so it can be read as an
   * EvidenceRecord. Checks the phase only: the record's shape is what `verifyEvidenceChain` checks.
   *
   * @since v2.0 (Phase 21)
   */
  export function isKnownEvidenceRecord(record: EvidenceWireRecord): record is EvidenceRecord;
  ```

  A `switch (r.phase)` on an `EvidenceWireRecord` doesn't narrow (`UnknownPhaseRecord['phase']` is `string`), so readers call `isKnownEvidenceRecord` first (the first review's round-2 finding m1).
- **Sink input is typed as wire records:** `EvidenceSink.write(records: readonly EvidenceWireRecord[], …)` (today `readonly EvidenceRecord[]`, `src/contracts.ts:543`). A sink written for 2.0 then compiles knowing a later phase may arrive; one written against the narrower type still compiles (a method's parameter is checked bivariantly), and suite 2's O4 checks that it stores such a record as given (B-21-25).
- **`sampleEvidenceRecords` with `probePhase: true`** returns `EvidenceWireRecord[]` (an overload; without it, `EvidenceRecord[]` as today, `src/conformance/records.ts:300`).
- **File reads stay untrusted until validated:** `readFileSinkRecords` keeps returning `readonly unknown[]` (`src/evidence/file-sink-reader.ts:65`); a reader validates with `verifyEvidenceChain`, then narrows with `isKnownEvidenceRecord`.
- **`verifyEvidenceChain`** accepts, from 2.0.0, a record whose `phase` is a string of 1–32 bytes of `[a-z_]` that isn't one of the 13: it checks the `EvidenceBase` fields, recomputes the hash over the whole record, checks the evidence chain (`evidenceSeq`, `evidencePrev`, `src/evidence/verify.ts:145-151`) and the journal `seq` order, and checks the tags of any caller field it knows (`evidenceTags`); it doesn't require a known phase's own fields. **A known phase's shape checks stay strict.** Today `checkRecordShape` refuses an unknown phase (`src/journal/format.ts:538`, `:561`, called at `src/evidence/verify.ts:130`). (The evidence chain alone can't check the state records between two evidence records; the journal's own reader does, below.)
- **The tolerant reader and the writer's check are kept apart.** `checkRecordShape` serves both sides today: the writer, validating a record it is about to commit (`src/journal/file-store.ts:1119-1121`) and the records it appends (`src/journal/chain.ts:694`), and the readers, decoding a frame (`decodeRecord`, `src/journal/format.ts:602-623`, called at `chain.ts:646`) and verifying evidence (`verify.ts:130`). From Phase 21 it takes the mode explicitly: **the writer stays strict** (a copy writes only phases it knows; an unknown phase in its own batch is `record_invalid`, as today), and the readers accept an unknown phase as above.
- **The journal's own reader** (recovery, catch-up, compaction's snapshot, `mcpack journal verify`) accepts an evidence record of an unknown phase the same way, inside the full journal chain, so a later copy's new phase doesn't put an earlier copy in the failed state. State and writer records stay closed.
- **Opaque fields are kept:** the hash covers the whole record; compaction's snapshot, the drain and a sink carry it as stored, every field included.
- **A sink** must store such a record as given (v1 §9.4 rule 4 gains "or a phase it doesn't know"); suite 2's O4 checks it. The analytics view ignores it.
- **Tests:** an opaque record with extra fields through a sink, a compaction, another copy's catch-up, the drain and `journal verify`, kept byte for byte, and a tampered one rejected in each; the writer refusing an unknown phase in its own batch; `isKnownEvidenceRecord` on each of the 13 phases and on an unknown one; a consumer fixture whose exhaustive `switch` compiles after the guard.

### 11.4 What is pinned with it (Q13), and the 2.x rules for it

- **`metrics()`**, with Phase 21's additions: `copy.mode`, `copy.enforcement`, `decisions.wouldDeny` and `wouldHold`, `plans.wouldDeny` and `wouldHold`, `responses`. They are required members of `MCPackMetrics` (B-21-16). **From 2.0.0, new members are optional** in the type, so code that builds an `MCPackMetrics` (a test fixture) never breaks on a minor release.
- **Configuration:** `config.mode` (`'watch'` accepted), `config.enforce` (with `require`), `config.flowDetector`, and the rulebook's `dataClasses`, `meta`, `flow` and session conditions.
- **Approvals:** `ApprovalRequirement`, `HoldStatement.approvals`, `HoldView.approvals` and `decisions`, a call hold event's `approverRoles` (§6.8).
- **CLI:** `mcpack enforce check` and its exit codes; `mcpack journal verify`'s `writer:`, `mode:` and `needed key:` lines and `writers`, `mode` and `neededKeys` keys (output [DOCUMENTED]).
- **Behaviour:** §4.2's key rules, §4.7's result rules, §5.2's caps, §6.2's caps, §7.4's bounds; the default extractor is [DOCUMENTED] and versioned (§7.2).
- **Import paths:** every new type and function above is exported from `@llvs/mcpack`, except the suite's (`@llvs/mcpack/conformance`); `PERSISTED_LIMITS`, `RESPONSE_LIMITS` and `META_LIMITS` stay unexported, their values part of the contract.
- **Unions:** the open ones of §1.1 may gain members in a minor release; the closed ones only in a major one, except the known record phases, which §11.3 lets grow.

### 11.5 The `PROVISIONAL`-free test

`test/contracts.test.ts` gains a case: neither `docs/contracts.md` nor `src/contracts.ts` contains `PROVISIONAL` (the mark, in capitals). It runs in 21-14 and from then on.

### 11.6 Not here

- **The 2.0.0 evidence-vocabulary fixture** (`test/fixtures/evidence-vocabulary-2.0.0.json`) is written at the release (Phase 22; v1 §9.9).
- **The contract's name** stays `adr004-v1` (Q13 (c) not taken).

---

## 12. The items no question covered

| # | Item | Where |
|---|---|---|
| 1 | `mode` in the configuration fingerprint; an enforce copy and a fallen-back watch copy on one journal | §12.1, §2.6 |
| 2 | Reserve `flow` and `session` | §10.5 |
| 3 | Bounded scores in `authorized`, `denied` and `held`; merged across engines and the response hook | §10.1, §5.5 |
| 4 | Startup order; parent directories | §2.4, §2.3 |
| 5 | Watch runtime: duties, the hourly line's timer, the clock alarm | §3.6, §2.5 |
| 6 | Concurrent session updates merged by compare-and-set | §6.5 |
| 7 | D9 at dispatch; `toolError` in analytics | §3.7, §10.3 |

### 12.1 The fingerprint and mixed modes (A-9)

- **The configured mode joins the fingerprint** (`fingerprintInput`, `src/manifest/fingerprint.ts:205-227`), with a digest of `config.enforce` and the flow detector (§7.8). Copies of one generation therefore share a configured mode, and **changing `config.mode` is a configuration change: a new generation**, as for any other (`docs/journal.md` "Configuration generations").
- **The effective mode is pinned per generation** (§2.6), not put in the fingerprint: the journal keeps the highest generation's fingerprint and refuses another at that generation (`src/journal/file-store.ts:1588-1594`), and an effective mode there would refuse a solo fallback too, which Q1 says falls back. The pin refuses only a copy that would mix modes within a generation; `config.enforce.require` (A-19) makes a deployment refuse the fallback itself.
- **Why not let them mix** (the first draft did): a caller reaching a fallen-back copy gets the protected upstream action at once, and nothing an enforce copy checks later can undo it; watch plans would take enforce's deployment-wide admission slots (`src/plans/plan-store.ts:100`, `admission/deployment`) and watch's decisions would read and change the same people's sessions. Both reviews asked for one mode; the CTO chose the pin.
- **Rehearsals:** a watch rehearsal of a protected deployment runs as its own deployment (its own `deployment.id`, journal, keys and, where the upstream acts on real systems, test credentials and upstream), or as a configured-watch generation before the enforce one, never beside it. `docs/watch-mode.md` says so.
- **Handover between generations of different modes** is fenced (§2.6): an older generation's batch never commits after a newer generation's writer record, and a new generation of another mode serves only once the older one's dispatches have settled.

---

## 13. Appendix B: breaking changes on unreleased `main` in this draft

For Phase 22's migration guide, after B-20-1 to B-20-21 (`ADR-004-v1-HISTORY.md`, Appendix B). None affects 1.1.x users beyond the CHANGELOG's "Upgrade notes (2.0.0 in progress)". Plan numbers follow `21-RESEARCH.md` §10; the plan outline fixes them.

| # | Change | Who notices | Plan |
|---|---|---|---|
| B-21-1 | **A gated deployment configured for enforce runs in watch mode unless the separate-OS-user check passes** (§2): every run where the agent and the gate share a user (laptops, the example, CI, tests through the public API); a gate not started through a root-owned launcher that `exec`s Node; a gate started from a shell or user-level service manager of its own user; a gate in an administrator or container-runtime group; configuration (the manifest, `paths`, the key file's directories) that isn't private to the gate's user, sits under a directory others can write, or is a symbolic link; a launch chain or code (Node, the launcher, a unit or property list, the script and every file it loads) that isn't root's or is writable by others | Every deployment that enforced as the agent's user; operators with symbolic-linked or group-readable configuration, or code installed under a writable directory | 21-03 |
| B-21-2 | **`config.enforce` is needed to enforce:** `launcher` (`wrapper`, `serviceFile`, `cwd`, `command`, `env`, `secretNames`) and a four-statement `declaration` (five on WSL); without it the `launcher` and `declaration` checks fail, and the copy runs in watch, or, with `require: true`, refuses to start | Every deployment meant to enforce | 21-03 |
| B-21-3 | **The developer approver makes an enforce deployment fall back to watch** (`developer_approver`) | stdio deployments with `config.developerApprover` | 21-03 |
| B-21-4 | **The writer record gains `enforcement`,** and its `mode` is the effective mode. The record is closed, so a journal written by Phase 21 can't be opened by earlier code from `main` | Anyone opening a Phase 21 journal with an older `main` build | 21-03 |
| B-21-5 | **The configuration fingerprint gains the configured mode, `config.enforce` and the flow detector:** a development deployment upgraded from Phase 20's `main` needs a new generation, or its copies refuse to start at the old one | Development deployments on `main` | 21-02, 21-03, 21-08 |
| B-21-6 | **`evaluateResponse`'s signature:** `ctx.result` (the raw result) becomes `ctx.response` (the projection); a cooperative 1,000 ms deadline; negative scores, `outcome` and `hold` in its output, and more than 256 hits or score keys, are malformed | Engines that implemented the provisional hook | 21-07 |
| B-21-7 | **Caller `_meta` reaches upstreams:** valid `traceparent` and `tracestate` in both modes, allow-listed keys in enforce, every key not always stripped in watch; progress is relayed with MCPack's own token (RA-11 reversed) | Upstreams that assumed no caller `_meta`; the example's ledger check in watch | The `_meta` plan (21-05, or its own plan: the outline decides) |
| B-21-8 | **Result `_meta` is filtered:** MCPack's family, MCP-reserved keys and host-action keys are removed from a result's, its content parts' and its embedded resources' `_meta`, in every mode, at settlement and again at delivery (results passed unchanged) | Clients that read an upstream's `io.modelcontextprotocol/*` or `mcp/*` result keys | The `_meta` plan |
| B-21-9 | **A held call's run `authorized` record carries the hold's content hash** as `argHash`; it carried the argument hash | Evidence readers that compared a run's `authorized` `argHash` with a direct call's | 21-09 |
| B-21-10 | **Multi-engine holds:** a call held by several engines needs one approval per engine's requirement (its role or alternates), and runs only on the last; more than 8 requirements is refused `hold.approvers_incompatible`; the approval re-check compares every engine's complete obligation and reads the current session, so an approval may now end `rules.other_hold` or `rules.deny` where it ran before | Deployments with a rulebook and a risk engine that both hold; approvers of sessions that went bad | 21-06, 21-07 |
| B-21-11 | **`verifyEvidenceChain` and the journal's reader accept a record of an unknown phase;** they refused it | Tools that used the refusal to detect a foreign record | 21-14 |
| B-21-12 | **`flow` and `session` are reserved rule-ID prefixes** | Engines and rulebooks with IDs under them | 21-08 |
| B-21-13 | **A D9 refusal at the `authorized` commit records its cause's rule** (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`) and counts in `refusedD9`; it was `quota.store_refused` | Operators counting `quota.store_refused` | 21-05 |
| B-21-14 | **In a watch copy, `createApproverListener()` resolves a listener that never listens, `whenActive()` rejects at once, and `handle.approvals.decide` and `act` answer `'watch_mode'`,** a new `ApprovalRefusal` member (HTTP 409) | Scripts that await a listener in a copy that fell back; code that switches exhaustively over `ApprovalRefusal` | 21-05 |
| B-21-15 | **The example runs in watch mode** and says so; in watch, its agent's own `_meta` key passes through (and is recorded), so its ledger check changes there; its watch run doesn't wait for a listener | Readers of the walkthrough | 21-12 |
| B-21-16 | **`MCPackMetrics` gains required members** (`copy.mode`, `copy.enforcement`, `decisions.wouldDeny`, `wouldHold`, `plans.wouldDeny`, `wouldHold`, `responses`) | Code that constructs `MCPackMetrics` objects (test fixtures) | 21-02, 21-05, 21-07 |
| B-21-17 | **Copies of one generation never mix effective modes:** a copy whose effective mode differs from the one the generation's first copy pinned refuses to start (§2.6) | Deployments of several copies where one would fall back; operators who restart a fixed deployment at the same generation after a fallback (a new generation is needed) | 21-03 |
| B-21-18 | **The static principal over HTTP is refused in every mode,** gated or not; `identity.allowStaticOverHttp: true` no longer opens it | Deployments that planned to use it in watch | 21-02 |
| B-21-19 | **`config.flowDetector` needs a gated deployment,** and the manifest's `hooks.flowDetector` must equal the detector's `name@version` | Configurations with a detector and no rulebook or engine | 21-08 |
| B-21-20 | **In an enforce copy, the approver socket's temporary-directory fallback is refused** | Deployments with a long `journal.dir` path that relied on the fallback | 21-03 |
| B-21-21 | **A `plan` record whose engine denied keeps the engine's rule IDs** beside `plan.engine_deny` | Evidence readers that expected one rule | 21-05 |
| B-21-22 | **A content-key switch writes its carry index in pages** (`mcpack/carried/<n>`, staged, then published by a versioned index with the switch): a journal switched by Phase 21 can't be read by earlier code from `main`; the old index form is still read | Anyone opening such a journal with an older build | 21-06 |
| B-21-23 | **Call holds of several approvals** (§6.8): the stored call hold gains `requirements`, `decisions` (in place of `decided`, which old holds still have and are read with) and `obligationsDigest`; `HoldStatement` gains `approvals` and `HoldView` gains `approvals` and `decisions` when there are several; such a hold's event carries `approverRoles`; `approval.approved_partly` and `approval.already_decided` apply to call holds; **the first approval of a multi-engine hold no longer starts its run.** A pending hold written before Phase 21 is read as one requirement | Approver screens and connectors that treat one approval as running a call hold, or read `decided` as the only decision | 21-06, 21-07 |
| B-21-24 | **The launch chain must be root's** (§2.2): a gate started from a unit or property list its own user owns, or by a user-level service manager, fails `owner` or `ancestor_user`; operators move it to a root-owned system unit (or property list) or the reference launcher. `docs/enforce-mode.md` gives the migration | Operators who run the gate as a user-level service | 21-03 |
| B-21-25 | **Sink input is typed as wire records:** `EvidenceSink.write` receives `readonly EvidenceWireRecord[]`; `sampleEvidenceRecords({ probePhase: true })` returns `EvidenceWireRecord[]` (§11.3) | Sink adapters' authors (an adapter typed against `EvidenceRecord[]` still compiles); code that passes `probePhase` | 21-14 |
| B-21-26 | **Startup refuses when a retired content key that live sessions still need is missing** (§6.5); the first revision's "24 hours after a switch" no longer suffices for a busy session | Operators who rotate content keys with sessions on | 21-06 |
| B-21-27 | **A check-back or a reconcile's replay that delivers a stored result is refused when its session batch can't be written** (D9, contention past its attempts), with sessions on; the stored result stays for a later request (§6.3) | Agents checking back during D9 | 21-06 |

**Additive, not breaking:**
- configuration: `config.mode: 'watch'`, `config.enforce` (and `require`), `config.flowDetector`; the rulebook's `dataClasses`, `meta`, `flow` and session conditions, `pending` among them (an unlabelled rulebook's policy hash unchanged);
- types: `ResultProjection`, `ProjectedPart`, `ResponseContext`, `ResponseOutput`, `SessionView`, `FlowMatch`, `UnscreenedReason`, `WouldBeStage`, `FlowDetector`, `FlowInput`, `MetaEvidence`, `MetaKeyRule`, `SessionCondition`, `FlowRule`, `EnforceConfig`, `UnknownPhaseRecord`, `EvidenceWireRecord`, `ApprovalRequirement`; `isKnownEvidenceRecord`; `CallContext.session`; `RiskEngine.flowFingerprints`; `MCPackHandlerContext.meta` and `reportProgress`;
- evidence: `wouldBe`, `cumulativeSkipped`, `toolError`, `meta` and `scores` on caller records; the rule IDs of §10.4;
- the CLI: `mcpack enforce check`; `journal verify`'s writer, mode and needed-key lines;
- the suite: `SUITE_VERSION` 2, `checkFlowDetector`, `responseContext`, the new options and checks;
- `PERSISTED_LIMITS`' new keys, `RESPONSE_LIMITS`, `META_LIMITS`, `MANIFEST_HOOKS`' `flowDetector`.

---

## 14. The board's live test, and the tests Phase 21 ships

### 14.1 The live test after the phases (Q7, Q9; `STATE.md`, "LIVE TEST AFTER THE PHASES")

- **When:** once the 2.0 phases are finished, before the release. It is **separate from Q14's acceptance** (§2.9), which comes at Phase 21's close and gates `sameUserCheckReady`; the live test gates the release. Phase 21 leaves what it needs: a runbook (`docs/live-test.md`, the steps and what to capture) and test servers in `test/harness/` with self-checks, as Phases 18 and 19 did for their real-client runs.
- **Each check is paired with a gate-off control:** the same client, the same request, straight to the same test upstream, so a difference shows what the gate did, not what the client does.
- **(a) The `_meta` design** with real clients (Claude Code, Claude Desktop and at least one other), through a proxy gate, in enforce (a separate gate user) and in watch:
  1. a long call's progress shows in the client;
  2. a `traceparent` the client sends arrives at the upstream;
  3. an extension key is dropped in enforce unless allow-listed, and passes and is recorded (`wouldDrop`) in watch;
  4. an agent's `mcpack/…` and `io.modelcontextprotocol/…` keys never arrive. The test upstream logs every `_meta` key with its source, so the client SDK's own per-request envelope keys are told apart from keys the agent put in;
  5. a result carrying `mcp/www_authenticate` arrives without it: shown by the client-side harness's log of the result it received, against the gate-off control where the key arrives. A client that starts no authorization flow on that key can't show the filtering itself;
  6. a held call's run carries none of the caller's keys.
- **(b) The cross-agent data-flow scenarios** with real agents: XA-1, XA-2, XA-3, XA-5, XA-13 and XA-4's transforms (§7.10), with the agents grouped by a person resolver and not, in both modes.
- **The record:** a live-test record with the client versions, each step's result, the control's, and the evidence records produced. A failure goes to the board before the release.

### 14.2 The test families

| Family | What | Section |
|---|---|---|
| EN | The separate-OS-user check through its seams; the launch chain and the code-tree walk; the `sudo` and `doas` vectors 1–21; macOS ACL allow and deny entries; WSL storage; the lines, the timer, the metric, the writer record (old and new, each inconsistent report, an enforce-to-watch report without `checked` and a reason refused); `require: true` refusing; the mode pin (both directions, both startup orders, two copies started at once, a deferred switch startup, a torn batch, death after `fsync`, a restart after compaction, the pin checked before a switch runs); the handover fence (an older generation's batch after a newer writer record; an unrecorded watch dispatch once superseded); the upstream never started by a copy that refuses; `mcpack enforce check`'s exit codes and listing; `journal verify`'s writer, mode and needed-key output | §2.6, §2.9 |
| T-J | T-J2, T-J4 (i)–(vii), T-J5, T-J6; the `separate-user` CI job; the board's WSL and macOS runs, judged apart from the seams | §2.9 |
| WT | WT-bytes, WT-ordered, WT-seeded (§4.9). **WT-verdicts:** a scripted call for each stage enforce would refuse (`'arguments'`, `'clock'`, `'plan'`, `'rolling_cap'`, `'rules'` and `'engine'`, a flow and a session rule, `plan.watch_only`) is forwarded with its `wouldBe`, rules and `cumulativeSkipped`; role, `forbiddenFor`, closing and superseded refusals and always-on failures are refused; zero calls blocked on risk over the script and 10,000 seeded calls; plans by §3.3's table (the loop over every tool, the engine's rules kept, watch's own admission records); watch over an earlier enforce generation's usage, plans and holds (§3.10); each D9 row of §3.7 with one dispatch, the cause captured, `refusedD9` counted; a timed-out `authorized` batch that lands (its `completed` follows) and one that later fails on a version conflict (counted once in the gap, no `completed` written); the repairs written before dispatch, in batches within 4 MiB for 1,024 persons, each bound to its incarnation; a copy killed with repairs in memory leaving its marker file, and the next startup's `mcpack/watch-loss` holding flow-protected calls for 24 hours, also in a following enforce generation; simulated and actual admission apart (a would-be held plan weighing 2 and counted for the minimum hold lifetime in the simulation only); **an enforce copy refusing a watch plan with `plan.watch_only` dispatches nothing** (a counting upstream: zero), on a direct call, a run on approval and a reconcile retry; duties, the listener (`whenActive` rejects) and `'watch_mode'` (§3.6) | §3, §4.9 |
| MT | `_meta` | §4.10 |
| RH | The response hook; its budgets and fair capacity; settlement failures counted and logged (RH-9) | §5.9 |
| SS | Sessions, pending markers and loss flags (crash mid-call, build-mode timeout and late result, sweep conversion, `onLate`, D9-refused settlement), deliveries, bounds, required approvals (either signer alone, duplicate and concurrent final votes, old holds), key retention and the versioned carry index | §6.10 |
| XA | Cross-agent data flow | §7.10 |
| IV | The four guarantees, each with its negative control, near-cap starts and forced overlaps | §8 |
| RC | Record fitting at 16,383, 16,384 and 16,385 bytes for each growing phase, after the profile and the `upstream` stamp; an enforce `raw` record refused, never cut; the minimal settlement; a held call admitted at the line whose later `approval`, `authorized` and settlement records are written; a decisive critical hit kept (§10.2); `toolError` on each of its four paths and never on `uncertain`; analytics on a late tool error (§10.3); stage-7 scores merged (§10.1); the cross-key `argHash` test, `fittingArgHash` under each hash setting, and the example auditor's run check (§9) | §9, §10 |
| CF | Suite 2: its new checks, the packaged exports and declarations, an older adapter; unknown phases through a sink, a compaction, a catch-up, the drain and `journal verify`, kept byte for byte, with tamper rejection; the writer refusing an unknown phase; `isKnownEvidenceRecord` | §11.2, §11.3 |
| Approval paths | A run on approval, a dead letter's re-dispatch and an approval after the session ended or the plan expired, each with sessions on: the marker per execution, the re-check on the fresh session, expiry of the hold while approvals are partial (no run, grants dropped with the hold) | §6.3, §6.8 |
| Expiry and key loss | Sessions ended at exactly 24 hours idle on the gate clock with markers, flags and pages; loss flags ended at exactly 24 hours while active; a retired key removed while a live page needs it (startup refused, the `needed key` line); a key removed after the last referencing session ended (accepted) | §6.4, §6.5 |
| Latency | A quick cell in the session and response plans; the judged gated and durable runs at close on the board's machine (Node 22.23.3, idle; D-21-20) | — |

The MRTR and MCP-tasks checks run at Phase 21's start and close (D-21-23).

---

## 15. Open items for the board

The draft is written with each recommendation. Items marked **(decided)** follow the CTO's decisions on the reviews and need only the board's OK; the rest are choices the board's answers didn't settle. Items 26–30 are new in this revision.

1. **The launch chain** (§2.2; A-10) **(decided).** **Recommendation:** a root-controlled launch chain (the launcher, or a system unit or property list, the script and every file it loads) in a root-owned trusted set; the command line as `execPath`, Node's flags, the script, its arguments; every environment value fixed except the inert secrets `secretNames` lists, never a name that changes what Node loads; the in-process comparison as a confirmation, since a preload runs before it. Both reviews.
2. **The gate's own privileges** (§2.3). **Recommendation:** a `privileges` check that fails on an administrator or container-runtime group (resolved through NSS on Linux, `/usr/bin/id -Gn` on macOS) or an effective capability.
3. **Mixed modes** (§2.6; A-9) **(decided).** **Recommendation:** one effective mode per generation, pinned with the writer record in one batch (also on a startup that switches keys), checked before a switch can run and before the upstream starts; a differing copy refuses to start; an older generation's batches fenced after a newer writer record, and a new generation of another mode serving only once the old dispatches settled.
4. **Privilege rules** (§2.3; A-10) **(decided).** **Recommendation:** a `sudo` grant passes only with `""` and no `SETENV`, a `doas` grant only with bare `args` and no `keepenv` or `setenv`; every `Defaults` that applies to a grant is evaluated, command-scoped ones included, and `env_keep` fails only for a name that changes what Node loads, so the common locale default passes; a `doas` rule without a target and a readable line the reader can't judge fail; an administrator's run-as `ALL` or root, explicit or by default, is `declared`.
5. **Progress `message`** (§4.4). **Recommendation:** dropped in 2.0; revisit after the live test. Both reviews agree.
6. **Result `_meta`** (§4.7; A-15). **Recommendation:** filter the result's, each content part's and each embedded resource's `_meta`, MCP-reserved keys included (wider than Q7), at settlement and again at delivery.
7. **Build mode** (§4.8). **Recommendation:** `ctx.meta` (a deep frozen copy) and `ctx.reportProgress` (a no-op once the request settles).
8. **The listener in a watch copy** (§3.6). **Recommendation:** it resolves and never listens; `whenActive()` rejects at once, so a script learns the copy's state before waiting.
9. **Approvals in a watch copy** (§3.6; A-14) **(decided).** **Recommendation:** a new `'watch_mode'` refusal, since retrying a watch copy can't succeed. Both reviews.
10. **The guarantees' tests** (§8.2). **Recommendation:** 10,000 cases per guarantee in `npm test` (an in-memory `FileOps` seam for the bulk, a tenth on disk, near-cap starts), and 500 per guarantee with two processes and forced overlaps in `npm run test:multi`.
11. **Unknown phases** (§11.3; A-3, A-17) **(decided).** **Recommendation:** the known records stay a closed union; `UnknownPhaseRecord`, `EvidenceWireRecord` and the guard `isKnownEvidenceRecord`; sink input and probe output typed as wire records; file reads untrusted until verified; the readers tolerant, the writer strict.
12. **`mcpack enforce check`** (§2.7). **Recommendation:** ship it as a dry run of the file and account checks, with `--wrapper`, `--service-file` and `--script`, listing every unverified item even on exit 0.
13. **Skipped cumulative checks** (§3.2). **Recommendation:** the typed, open `cumulativeSkipped` field, listing only checks that applied and were reached.
14. **The default extractor** (§7.2). **Recommendation:** `mcpack-tokens@1`, [DOCUMENTED] and versioned, splitting also on `=`, `?`, `&` and `:`; a later heuristic is a new version; a detector's identity a pair with no `@` in either part.
15. **Merged scores** (§10.1). **Recommendation:** by maximum per name, the first 16 names in sorted order, as v1 §3.3 rule 6 caps one engine's.
16. **The session's idle time** (§6.4). **Recommendation:** 24 hours from the exact last activity, not configurable in 2.0.
17. **Fitting records** (§10.2) **(decided).** **Recommendation:** measure the exact UTF-8 `[key, value]` after the profile and the `upstream` stamp, against 16,384 inclusive; never cut an enforce `authorized` or `held` record (under `raw`, its `args` stay or the call is refused); cut only `denied`, watch and settlement records, in the fixed order, keeping the deciding rules; a minimal settlement that always fits; at hold admission, prove every later record fits.
18. **Key limits in watch** (§4.2 rules 1, 2, 10 and 11). **Recommendation:** applied in watch too, and the byte-identity claim scoped to match (§4.9).
19. **Plans in watch** (§3.3). **Recommendation:** refuse malformed plans, the clock alarm and the bounds on stored state; record risk outcomes as `wouldBe`; actual and simulated admission records apart, the simulation weighing held plans, the minimum hold lifetime and the above-cap window as enforce does.
20. **`ancestor_user`** (§2.3). **Recommendation:** walk the whole tree; state the PID-namespace and reparented-orphan limits; a vanished ancestor three walks running fails.
21. **The cooperative deadline** (§5.3; A-11) **(decided; the board's OK asked).** **Recommendation:** accept it for 2.0, with the bounded input (nodes and code units), bounded reading, lateness measured after the output is validated, and fair capacity: three pools of 64, at most 8 per principal in each, call-side extraction apart from results; isolation in another thread or process is after 2.0.
22. **Pending screens and loss flags** (§6.3; A-12) **(decided; the board's OK asked).** **Recommendation:** one marker per screened execution, kept until that execution settles definitively (across an `uncertain` that a late result can follow); a settlement without a screen, the sweep's `copy_died` included, turns it into a durable loss flag for its classes that **expires 24 hours after it was set, absolute, whatever the activity.** The cost the board accepts: after a crash mid-call, or any result lost to screening, that person's (or group's) flow-protected calls are held or denied for up to 24 hours, never longer; a call still in flight blocks them only while it runs.
23. **The static principal over HTTP** (§3.10; A-13). **Recommendation:** refused in every mode, gated or not, which also retires `allowStaticOverHttp`'s effect in 2.0.
24. **Retired content keys** (§6.5; A-20) **(decided).** **Recommendation:** a retired content key stays required while a live session record or page needs it; startup refuses with the key and the time it can go, and `journal verify` prints the same.
25. **Approvals from another machine** (§2.8) **(decided).** **Recommendation:** the TLS-terminating proxy, run as the gate's user, routes to the protected Unix socket, never a loopback port; the listener's TCP mode is for tests and same-user development only; a backend takeover test.
26. **`config.enforce.require`** (§2.2; A-19) **(decided; the board's option).** **Recommendation:** add it, **off by default** (Q1's fallback stands for laptops and tests), and **recommended for production**: with it, a copy whose check fails refuses to start instead of forwarding calls on real credentials in watch.
27. **Required approvals for multi-engine holds** (§6.8; A-6, A-18) **(decided).** **Recommendation:** one requirement per engine obligation, met by its role or its alternates (the rule's `alsoApprovedBy`, unchanged in meaning); an approval meets every unmet requirement its role satisfies; one decision per approver; per-requirement grants by compare-and-set; the run started once, by the final grant; any deny ends the hold; grants kept through retries; holds of the old form read as one requirement.
28. **Pending versus lost in session conditions** (§6.7). **Recommendation:** `unscreened` holds only for results lost to screening; a new `pending` condition holds while results are still on their way, so a rulebook chooses whether to wait for calls in flight (the first revision's `unscreened` held on any call in flight).
29. **Watch dispatches that nothing could record** (§3.7). **Recommendation:** repair the person's session before dispatch whenever a state-only batch can be written; otherwise a marker file, and at the next startup a deployment-wide loss state for 24 hours, under which every flow-protected call is held or denied, in watch and in a following enforce generation. The cost: one watch copy dying during a journal failure holds every person's flow-protected calls for up to a day.
30. **Bounds on pending markers** (§6.3). **Recommendation:** 64 per person or group, durable and fenced; 16 per caller on one copy, in memory; past them, enforce refuses `session.pending_limit` and watch forwards with a loss flag.
- **`baggage`** is no longer an item: it stays dropped in enforce, as Q7 says, and can't be allow-listed; allowing it would need a new board decision.

**For the board's attention** (decided by the board's answers, but changing something signed):
- **RA-11 is reversed** (A-1): the caller's `_meta` reaches upstreams under §4.2's rules. Its test (no `mcpack/` key reaches an upstream) still holds.
- **The writer record gains a field** (A-8), and the journal gains the mode pin, a versioned, paged carry index, the session keys, the watch-loss key and marker files (A-16): signed, closed journal formats change.
- **Watch needs a journal** (A-7): ADR-001 line 100 allowed the in-memory store for watch mode.
- **Q1's fallback changes for several copies** (A-9), and a deployment may refuse it altogether (A-19).
- **Call holds change shape** (A-18): `HoldStatement`, `HoldView` and hold events, signed in Phase 18, gain fields for several approvals.

---

## 16. What the board signs in 21-01

1. **The separate-OS-user check** (§2): `config.enforce`, its `require` option and the root-controlled launch chain, the checks and their IDs, the statuses, the privilege-rule reading, the startup order, the lines, the metric, the writer record's field, the mode pin, the handover fence, the CLI, the approval channel, the seams, the tests and CI job, and the evidence that unlocks `sameUserCheckReady`; with **amendment A-19**.
2. **Watch mode** (§3): what still blocks, `wouldBe` and `cumulativeSkipped`, plans in watch, quotas, D9, duties, approvals, admission.
3. **`_meta`** (§4), with **amendments A-1 and A-15**.
4. **The response hook** (§5), **sessions, pending screens and loss flags** (§6), **required approvals** (§6.8) and **cross-tool rules** (§7), with **amendments A-2, A-6, A-11, A-12, A-18 and A-20**.
5. **The four guarantees** and their method (§8).
6. **`argHash`** (§9), **scores, record fitting, `toolError`, rule IDs, reserved prefixes** (§10), and **amendment A-4**.
7. **The freeze** (§11), with **amendments A-3, A-5 and A-17**.
8. **The uncovered items** (§12) and **amendment A-9**; **Appendix B** (§13); **the live test and the test families** (§14).
9. **Amendments A-7, A-8, A-10, A-13, A-14 and A-16,** and **open items 1–30**.

*Format: 21-01 records the sign-off by changing this file's status to SIGNED OFF with the date and any changes, as 20-01 did.*

---

## 17. Not verified here

- **WSL interop:** whether a Windows-side process can start a process in the distribution as a chosen user without a password. §2.9 item 3 is the board's early check; until then the `wsl` check is `declared` and the guide says "unverified". Verified here: this machine's markers are `/proc/sys/fs/binfmt_misc/WSLInterop-late` and a kernel release ending `-WSL2`.
- **macOS:** the `ps` keyword for the saved user ID (`svuid`; the second review cites the platform's `ps` source for it), `/bin/ls -lde`'s ACL output and its `deny` entries on system directories, `/usr/bin/id -Gn` for directory-service groups, `sudoers`' mode, a launchd property list's ownership rule, and user creation in CI (`sysadminctl`) are not tried. Verified here: `/etc/sudoers` is mode 0440, owned by root, on this Linux machine.
- **`sudo` and `doas` semantics** the vectors rest on (an explicit `""` allows no arguments, `SETENV`, `doas`'s bare `args`, `keepenv`, `setenv`, a rule with no target meaning every user, a run-as list left out meaning root, command-scoped `Defaults`, and the common distribution default `env_keep` of locale names): taken from the reviews and the manual pages they cite, not run against real `sudo` or `doas` here. The reader's tests use these vectors; 21-03 checks them against both programs on a CI runner.
- **Linux ACLs:** that a mode with no group bits masks every named ACL entry is the POSIX ACL rule, not tested here.
- **The host-action key** `mcp/www_authenticate`: its meaning comes from the independent reviews, not from the MCP SDK 2.4.0 (which defines no such key) or the specification. §4.7's rules remove it either way.
- **The Trace Context forward-compatibility rule** for `traceparent` versions above `00`, and the specification's reserved-prefix wording, weren't re-read; §4.2's rules are as stated.
- **SDK 2.5.0** (the latest on 2026-12-13, D-21-23): the facts here are SDK 2.4.0's, the peer floor. The relay's `onprogress` and `ctx.mcpReq.notify` are rechecked against the version installed when the `_meta` plan starts.
- **The latency cost** of sessions (a session read and write per gated call, the pending marker, the durable settlement), the projection and fingerprints: not measured; the plans' quick cells and the judged run decide (D-21-20).
- **Whether the CI runner can start a transient system service** for T-J4 (iii): a spike in 21-12; the seams and the board's runs cover it otherwise.
- **The wrap and proxy clients' handling of a response after a timeout:** §6.3 deletes a marker with no flag when a wrap or proxy request is abandoned at its timeout, on the reading that the SDK client discards a later answer to a cancelled request. That reading is the SDK 2.4.0 client's design as the earlier phases used it; 21-06 adds a test that a late upstream answer never reaches the caller before relying on it, and otherwise converts the marker to a loss flag.
- **The session record's sizes** (§6.2: 2,295 and 562 bytes for the fixed part, 14,276 for plain names at their limits) were computed here with a script over the record's stated layout, not with the code that will write it; SS-2 measures the real one.
- **The code-tree walk's cost** (§2.3, up to 100,000 entries at startup) is not measured.

---

## 18. Review response

Two independent reviewers read the draft against the code (D-21-21), twice: the first draft (`05e77dd`, round 1, §18.1–§18.4) and the first revision (`01e72f9`, round 2, §18.5–§18.9):
- `G-` rows are the first review's findings (round 1: B-1 to B-6, M-1 to M-8, m-1 to m-4, n-1; round 2: `G-R2-` B1, B2, M1 to M4, m1, m2, n1);
- `C-` rows are the second review's (round 1: 1 to 18; round 2: `C-R2-` 1 to 12).

Round 1: neither signed off. The CTO decided where they conflicted or needed a call (one effective mode per generation; the launcher; the cooperative deadline; pending screens; flow; multi-engine holds; sessions under key switches; record fitting; `_meta` in evidence; `'watch_mode'`; unknown phases; `baggage`), and asked for every other fix both raised, the stricter where they differed. Every code claim a finding rests on was checked; the reason cites where.

Verdicts:
- **Adopted:** the finding is taken as proposed.
- **Adopted with change:** the problem is fixed, by a different or partial means.
- **Declined:** not taken.

### 18.1 The first review

| ID | Finding | Verdict | Reason | Where |
|---|---|---|---|---|
| G-B1 | Call-side values past 256 are dropped silently, so 256 decoys hide a copied value | Adopted | The call side inspects 4,096 values; past that, or on any extractor failure, `flowIncomplete` is visible to this decision and a flow-protected receiver gets the conservative outcome (CTO decision 5) | §7.3, §7.6, XA-12 |
| G-B2 | `sudo` and `doas` vectors 3 and 10 allow arguments; `SETENV`, `keepenv`, `setenv` unchecked; `launcher.command` can't name the wrapper | Adopted | `launcher.wrapper`; `sudo` passes only with `""` and no `SETENV`, `doas` only with bare `args` and no `keepenv` or `setenv`; the first draft's vectors 3, 10 and 12 fixed (now 3, 14 and 18–19, with new vectors for each case) and the CI grant (CTO decision 2) | §2.2, §2.3, §2.9 |
| G-B3 | Watch forwards objects into `meta.values`, which `evidenceTags` would read as gate tags and the commit would refuse (`src/journal/file-store.ts:1121`); nested credentials escape redaction | Adopted | `values` holds scalars only; objects, arrays and credential-like names go to `redacted` as gate-made `TruncatedFact`s; only `meta.hash` and `redacted` are tags; profiles enforced in `withEvidenceProfile` (CTO decision 9) | §4.5 |
| G-B4 | A content-key switch breaks `session/` and `flow/`: the tag parser takes the page suffix (`src/journal/compaction.ts:341-349`), `windowLive` drops them (`src/journal/switch.ts:170-180`), pages collide across keys, an unloaded key can't be located | Adopted | Markers and pages keyed by `sessionId`; `windowLive` and the parser fixed; the session key moved on its first write after a switch; retired keys loaded 24 hours; a missing key marked `flow_dropped` before the first decision (CTO decision 7) | §6.2, §6.5, §7.4 |
| G-B5 | The merge takes the first holder's approver role and can exceed 16 `holdRules` | Adopted with change | *(Round 2 found this fix wrong: `alsoApprovedBy` are alternates, so the first revision let either role approve alone; G-R2-B1 replaces it.)* Every distinct role approves (through `alsoApprovedBy`, `src/approvals/queue.ts:261`), more than 8 refused `hold.approvers_incompatible`; obligations bound by digest before any cap; `holdRules` capped identically at admission and re-check; `admitHold` gets the merged scores and engine (CTO decision 6). Not taken: refusing every role conflict | §6.8 |
| G-B6 | A fallen-back copy beside enforce copies bypasses rules and takes their plan slots (`src/plans/admission.ts:241`) | Adopted with change | One effective mode per generation, pinned by the first copy under the startup lock; a differing copy refuses to start in both directions (CTO decision 1; A-9), rather than a check of live copies' heartbeats | §2.6, §12.1 |
| G-M1 | The long-path approver socket's `/tmp` fallback fails the check by construction (`src/approver/listener.ts:151-166`) | Adopted with change | The fallback is refused in an enforce copy, with a fixed text naming `socketPath` (A-14); the `approver/` directory is checked as part of the journal directory. Not taken: checking the socket only when a Unix listener is configured, since the listener is created after startup | §2.3, §2.8 |
| G-M2 | T-J5 promises watch for a bad key file that `fileKeyProvider` refuses; `O_NOFOLLOW` would refuse symlinked manifests in watch; gating unknown before the manifest; no error path for `root` | Adopted | T-J5 aligned (the key file refuses; its directories and other paths fall back); the provider's path tracked in a `WeakMap` (`src/keys/file-provider.ts:35-52`); `O_NOFOLLOW` only in configured enforce, `ELOOP` lowering to watch; a manifest pre-flight before the check; an unreadable saved ID fails; `/bin/ps` by absolute path | §2.1, §2.3, §2.4, §2.9 |
| G-M3 | Fingerprinting unlabelled tools lets one noisy tool blind or lock out a person; one group per result bloats pages; URLs and `mailto:` evade the tokens | Adopted | Only tools whose classes a `flow` rule reads are fingerprinted, unless `from: ['*']` or `flowFingerprints: 'all'`; groups merged and deduplicated; splits on `=`, `?`, `&`, `:`; `mcpack-tokens@1` [DOCUMENTED] and versioned (CTO decision 5) | §7.2, §7.4, XA-11 |
| G-M4 | An unbounded `progressToken` amplifies; invalid tokens unaccounted; `reportProgress` after settlement | Adopted | Tokens of 1–256 bytes or safe integers; others counted, not relayed; `reportProgress` a no-op once settled (CTO decision 9) | §4.2, §4.4, §4.8 |
| G-M5 | Watch calls that stop at stage 6, and D9's unrecorded dispatches, have no hook context; 16 versus 64 attempts | Adopted | Calls stopping before stage 7 skip the hook (`response_skipped`) and are still fingerprinted; unrecorded dispatches mark their persons `screen_lost`; 64 reservation attempts (`stages.ts:830`), 16 for the `authorized` loop and settlements (`reserve.ts:110`) | §3.1, §3.7, §5.3 |
| G-M6 | Watch misses `assertSealed`; static over HTTP loosened for ungated enforce; a standalone detector skips sealing; `declare_intent` edge cases | Adopted | The sealing check in both modes (`src/serve.ts:958-968`); static over HTTP refused in every mode; a detector needs gating; the plan clock refused; the tool loop completed; the engine's rules kept on `plan.engine_deny` (`src/plans/plan-store.ts:769-771`); watch's own admission records | §3.3, §3.10, §7.8 |
| G-M7 | Persisting call-side `flow_error` contradicts "a refusal doesn't touch the session"; an extractor failure in the re-check is unspecified; Guarantee 3 contradicts rule 5 on critical holds | Adopted | Call-side losses are this decision's only; a re-check extractor failure leaves the hold pending (`approval.engine_unavailable`); Guarantee 3 names a critical hit on an `allow` or a `deny` | §6.3, §6.8, §8.1 |
| G-M8 | Stability liabilities: a closed `EvidencePhase`; numeric stages; closed `UnscreenedReason` and `cumulativeSkipped`; a full stringify for `totalBytes`; `journal_unavailable` in watch; `traceparent` pinned to `00` | Adopted with change | Stages are a string union; `UnscreenedReason` and `cumulativeSkipped` open; `totalBytes` bounded by the walk (a lower bound past it), base64 by length; `'watch_mode'`; `traceparent` `01`–`fe` forward-compatible. Not taken: widening `EvidencePhase` with `(string & {})`; the known records stay closed and `UnknownPhaseRecord` and `EvidenceWireRecord` serve the reader boundary (CTO decision 11) | §3.2, §5.1, §6.1, §11.3 |
| G-m1 | Twelve promises without a named test | Adopted | Each is named in §14.2 or its section's table: `plan.watch_only`, watch over enforce usage, `reportProgress`, `sessionCommitFailures`, an unloaded key, call-side errors, the cross-key late result, merged scores, `toolError`'s paths, the journal reader's unknown phases, `execPath`, mixed modes across copies | §14.2 |
| G-m2 | `sessionRecordBytes`' headroom unstated; one `argHash` in `reserve.ts` for two uses; `fittingArgHash` hard-codes `hmac-sha384:` (`src/holds/hold-store.ts:228`) | Adopted | The 15 KiB line, with 1 KiB kept for counts, `pending` and `ledger`; `opArgHash` and `evidenceArgHash` named apart; `fittingArgHash` uses the ring's method | §6.2, §9 |
| G-m3 | Five ambiguities in §4 and §7 | Adopted | A name with no `/` is all prefix; a non-object `_meta`'s record; the size rule in the byte-parity scope; negative integers by absolute value; `FlowMatch.classes` and `matches` defined | §4.1, §4.2, §4.9, §6.1, §7.2 |
| G-m4 | The writer record's compatibility; 10,000 cases on a real disk | Adopted | `WRITER_KEYS_V0` and consistency rules (`src/journal/format.ts:393-411`, `:577-581`); an in-memory `FileOps` seam for the bulk, a tenth on disk, reused workers in `test:multi` | §2.5, §8.2 |
| G-n1 | The fourth UID; result `_meta` locations; the `baggage` departure from Q7; less `args` room under `raw` | Adopted with change | `fsuid` checked; `part._meta`, `part.resource._meta` and a bare `www_authenticate` named; the `args` room restated (§10.2). The `baggage` note is moot: it is no longer allow-listable (CTO decision 12) | §2.3, §4.7, §10.2 |

### 18.2 The second review

| ID | Finding | Verdict | Reason | Where |
|---|---|---|---|---|
| C-1 | A fallback copy acts on the protected upstream at once; watch takes enforce's admission slots (`src/plans/plan-store.ts:100`) and changes grouped sessions | Adopted with change | One effective mode per generation, pinned under the startup lock (CTO decision 1); watch's own admission records; `plan.watch_only` on every enforce path, after the principal check; closing and superseded refusals kept in watch (a superseded copy's refused commit, `src/serve.ts:1656-1658`, is never taken for D9); rehearsals as separate deployments. Not taken: "a fallback starting first must never select watch": a solo first copy still falls back, as Q1 says, and pins watch for its generation | §2.6, §3.1, §3.3, §12.1 |
| C-2 | Both "no arguments" vectors allow arguments; `doas` without a target permits all users; the launcher's path isn't the Node argv; effective grants; validation must precede Node | Adopted | As G-B2, plus aliases, run-as groups, includes and `Defaults` that keep the environment; a readable line the reader can't judge fails; `true` only for inert secrets; the trusted launcher fixes everything before Node starts, and the in-process check confirms it (CTO decision 2) | §2.2, §2.3 |
| C-3 | Resolved-path checks skip intermediate links; locks and sockets unchecked; ACLs; code; descriptors; T-J5; gating from the manifest (`src/serve.ts:582-588`); IDs, PID namespaces, vanished parents; WSL | Adopted | Components checked as given and as resolved; the journal's entries; macOS ACLs; the trusted set (Node, the script's directory, MCPack's package); descriptor checks; T-J5 aligned; the manifest pre-flight; saved IDs, PID namespaces and vanished parents stated; the declaration covers WSL's Windows-side accounts | §2.3, §2.4, §2.9 |
| C-4 | A lost fingerprint, score or count leaves the next decision falsely clean; a local metric protects no other copy | Adopted | A pending marker committed with the dispatch, resolved with the settlement, conservative until the session ends; idempotent retries without rerunning the tool or hook; consistent reads fenced by version, also for decisions that write nothing; memoised records rebuilt (`src/pipeline/reserve.ts:998-1001`); an ended session's change never applied to its successor (CTO decision 4; A-12) | §5.6, §6.3, §6.5 |
| C-5 | Call-side overflow; a deny rule lets an extractor failure through; a 64-producer view hides a class; cheap ledger exhaustion | Adopted | `flowIncomplete` and the conservative outcome; `flowClasses` complete before the display is cut; merged, deduplicated groups; only flow-read tools fingerprinted; tests of partial results, a full group and two persons (CTO decision 5) | §6.1, §7.3–§7.6, XA-12, XA-14, XA-15 |
| C-6 | A union under the first role authorises another engine's need; duplicates, empty lists and truncation hide a changed obligation (`src/approvals/run.ts:378-393`, `src/engine/rule-engine.ts:77`) | Adopted | Engine-qualified obligations from complete outputs, bound by digest; every distinct role; `hold.approvers_incompatible`; tests of a role-only change and a change at hit 17 (CTO decision 6) | §6.8, SS-7 |
| C-7 | A bearer-authenticated `GET` authenticates whoever owns the port, and sends the token first; boot order is lost on restart | Adopted | A connector beside MCPack uses the Unix socket, whose ownership check authenticates the listener before any token; the TCP port carries real tokens only behind a supervised binding or a verified TLS server; the `GET` advice withdrawn; a failover test | §2.8 |
| C-8 | Watch objects can pass for gate hashes; nested credentials; old kept results; the size fit before classification; key order; trace dependency; duplicate members; invalid tokens; flow does read `_meta` | Adopted | `values` and `redacted` apart; profiles enforced centrally; results filtered again at delivery; rule 11 after classification and in the byte-parity scope; the parsed object's own-key order; rule 10; duplicate `tracestate` keys invalid; progress tokens bounded; the "no `_meta` key changes a decision" statement corrected for flow | §4.1, §4.2, §4.5, §4.7, §4.9 |
| C-9 | Relay work unbounded across a shared upstream (`src/backend.ts:589-605`) | Adopted | Token length; per-principal calls and rate; a per-call queue; one active token per connection; delivery scoped to the request, reconnects included; the misbehaving-upstream limit stated | §4.4, MT-5 |
| C-10 | A timer can't pre-empt synchronous code (`src/engine/risk-engine.ts:348-363`); exact sizes traverse the raw result; the 64 KiB claim; projection failures; no-answer provenance (`src/backend.ts:247-296`); the reconcile's retry (`src/pipeline/reserve.ts:1110-1160`) and watch's early stops skip stage 7; labels enable reads | Adopted with change | The cooperative deadline stated and put to the board (A-11; CTO decision 3), with a bounded walk, bounded reading, 64 outstanding and lateness measured by `performance.now()`; projection failures; provenance read first; the reconcile's re-dispatch screened with a rebuilt context; watch's early stops skip the hook; RH-6 corrected. Not taken: isolating adapters for a hard deadline in 2.0 | §5.2–§5.4, §5.7 |
| C-11 | Hourly touches end sessions early; no incarnation fence; `windowLive` and the tag parser; every carried key in one 17,408-byte frame (`src/journal/file-store.ts:1989`, `src/journal/format.ts:55`); key pinning; detector versions; partly filled pages | Adopted | Exact `lastActivity`; `sessionId` incarnations fencing the sweep and late results; `windowLive` and the parser fixed; the carry index paged (A-16); retired keys loaded 24 hours; pages per key and detector version; remaining space filled first (CTO decision 7) | §6.2–§6.5, §7.4 |
| C-12 | The 13.5 KiB estimate ignores escaping; delegation hops can pass 16 KiB (`src/identity/limits.ts:197-208`, `src/holds/admit.ts:205`) | Adopted | The final serialised record measured at admission and at commit, 256 bytes of headroom, a fixed fitting order keeping the deciding rule, tests at 16,383, 16,384 and 16,385 bytes and a later approval; `driftFull` on the runner's cap (CTO decision 8) | §10.2, §5.3 |
| C-13 | Watch plans: the loop, a cap hold versus an engine deny, simulated admission, the clock before parsing (`src/plans/plan-store.ts:601`, `:732`, `:771`; `src/plans/admission.ts:240-255`); loose before strict; attempts; the D9 cause; a timed-out authorisation; the gap's lower bound (`src/evidence/buffer.ts:333-357`); IV's wording | Adopted | All as listed | §3.1, §3.3, §3.7, §8.1 |
| C-14 | Only the run's authorisation needs the hash change (`hold-store.ts:838`); unknown phases can't inhabit the sink type (`src/contracts.ts:379`, `:543`) and the evidence chain can't check state links (`src/evidence/verify.ts:145-151`); more amendments; old fixtures; watch readiness (`examples/e2e/gate.ts:139`, `:169-175`); Q14 versus the live test; controls; OAuth proof; envelope keys | Adopted | §9 corrected; the reader-boundary types and the journal reader's role stated; A-9 to A-17 named; old writer records and journals tested; the example's watch readiness and verified enforce credentials; acceptance kept apart from the live test; paired gate-off controls; harness logs of received `_meta` and its source; the auditor's run check (`examples/e2e/run.ts:679`) | §2.9, §9, §11.3, §14.1 |
| C-15 | A standalone detector makes durable sessions while counting as roles-only; the hook check verifies a version's presence only (`src/manifest/manifest.ts:762-770`); static over HTTP for roles-only (`src/identity/static.ts:105-115`) | Adopted | A detector needs a gated deployment; `hooks.flowDetector` must equal `name@version`; static over HTTP refused in every mode (A-13) | §3.10, §7.8 |
| C-16 | Whether call-side errors taint a group; when refusals write; value order; deduplication; partial writes; what isn't found; HMAC scope; a check-back at 24 hours | Adopted | Call-side errors don't persist and refusals write nothing; first-seen order; group deduplication; partial writes counted `flow_full`; the limit extended (keys, part `_meta`, delimiter-free embedding); fingerprints scoped to `sessionId`; a check-back delivery adds reach and fingerprints | §6.3, §7.2–§7.4, §7.9, XA-16 |
| C-17 | A backtracking pattern in the allow-list (`src/rulebook/target.ts:114-139`); the long-socket fallback; A-7 and A-8 to approve; legacy writer defaults; required metrics members break fixtures; import paths; 2.x rules | Adopted | `chars` checked in one pass, no regular expression; the fallback refused in enforce; A-7 and A-8 listed; the writer record's consistency rules; B-21-16 and the optional-members rule from 2.0.0; import paths and union rules pinned | §4.3, §2.8, §2.5, §11.4 |
| C-18 | A decision record versus its completion; negative scores and finite call scores (`src/engine/risk-engine.ts:225`); call scores and drift; named tests (CLI codes, late tool errors, D9 metrics, writer output); 50 steps can't reach 64 tools; barriers; a crash after an uncertain commit; platform evidence apart from seams | Adopted | All as listed | §3.2, §5.3, §8.2, §14.2 |

**Totals:** 37 findings: **30 adopted, 7 adopted with change, 0 declined.** Inside "adopted with change", these parts were not taken:
- G-B5's refusal of every role conflict (every distinct role approves instead; more than 8 is refused);
- G-B6's check of live copies' heartbeats, and C-1's "a fallback starting first must never select watch" (the per-generation pin instead; a solo first copy still falls back, as Q1 says);
- G-M1's check of the socket only when a Unix listener is configured (the fallback is refused instead);
- G-M8's widened `EvidencePhase` (reader-boundary types instead);
- G-n1's `baggage` note (moot: `baggage` is no longer allow-listable);
- C-10's isolated execution for a hard deadline (a cooperative deadline, put to the board).

### 18.3 The reviewers' recommendations on the open items

Both reviewers answered the first draft's open items 1–21. Taken, with the changes their findings asked for, except: the first review's item 19 (allow-listing `baggage` with the board's OK), declined, since `baggage` stays dropped as Q7 says (CTO decision 12); its item 11 (widen `EvidencePhase`), declined for the reader-boundary types (CTO decision 11). Both reviews' items 3 (no mixed modes), 9 (a distinct watch refusal) and 2 (check the gate's privileged groups and capabilities, the new `privileges` check) changed the draft's recommendation; the second review's item 6 (explicit approval for stripping result MCP namespaces) is amendment A-15, and its item 8 (make watch status observable before readiness) is `whenActive()`'s rejection.

### 18.4 Found in this revision, named by neither review (each checked in the code)

- **A superseded copy's refused commit looks like D9's** (`evidence_unavailable`, `src/serve.ts:1656-1658`), so the watch branch must never dispatch for it (§3.1, §3.7).
- **A synchronous adapter's answer beats the timer** to the race (`risk-engine.ts:348-363`: the result settles before the timer's turn), so lateness is measured with `performance.now()` (§5.3).
- **The example's gate awaits `whenActive()`** (`examples/e2e/gate.ts:169-175`), so its watch run needs its own ready condition (§2.9).
- **A run's `completed` and `uncertain` records already carry the content hash** through `evidenceFor` (`src/holds/hold-store.ts:820-838`); only the run's `authorized` changes (§9).
- **Plan holds already list several roles** (`approverRoles`, `src/approvals/statement.ts:100-101`). *(Round 1 also read call holds' `alsoApprovedBy`, `src/approvals/queue.ts:261`, as several required roles; it lists alternates, and round 2 corrected §6.8.)*
- **A check-back that delivers a stored result** after its session ended would leave the new session without the data's reach; it now adds reach and fingerprints (§6.3, XA-16).

### 18.5 Round 2: the first review

The first review signed §4, §5, §8, §9 and §14, signed the rest with changes, and rejected §6. The CTO's ten decisions on round 2 are built here; where a fix touched a board answer, the answer was kept.

| ID | Finding | Verdict | Reason | Where |
|---|---|---|---|---|
| G-R2-B1 | §6.8 read `alsoApprovedBy` as "all must approve"; it is alternates (`src/approvals/rule-ar.ts:18-20`), a call hold keeps one decision (`src/holds/hold-store.ts:315`), and the first approval runs it (`src/approvals/queue.ts:430-460`), so a second engine's role could be bypassed | Adopted | One `ApprovalRequirement` per engine obligation, met by its role or alternates (`alsoApprovedBy` keeps its meaning); `decisions` and per-requirement grants `grantKeyOf(key, i)` by compare-and-set, as plan holds do (`queue.ts:498-575`); `approval.approved_partly` until the last; the run started once, by the final grant, carrying the completing approver's `ApprovalEvidence`; any deny ends it; `HoldStatement.approvals`, `HoldView.approvals` and `decisions`, events with `approverRoles`; `worstHold` sized with 8 decisions; old holds as one requirement (CTO decision 1; A-18) | §6.8, §10.2, SS-6, B-21-23 |
| G-R2-B2 | `sessionRecordBytes` left 1 KiB, which a `pending` keyed by 32 labels of 64 bytes alone exceeds | Adopted | Per-class counters and flags stored as arrays aligned with `classes` (positions, not labels); the fixed part measured at its widest (2,295 bytes with the longest session key) and at its narrowest (562); `sessionRecordBytes` lowered to 14,336 with drift values counted at their widest, so the record never passes 16,069 bytes; SS-2 widens a record at the line and measures it (CTO decision 3) | §6.2, SS-2 |
| G-R2-M1 | Pending markers lock an active person out forever; `onLate` leaks a marker; an unlabelled slow tool trips `unscreened: 'flow'`; a check-back's session write is best effort | Adopted | Markers stand only while their execution can still settle; a definitive settlement without a screen turns them into loss flags that end 24 hours after they were set, whatever the activity; the sweep converts a dead copy's; `onLate` deletes the marker; pending kept per kind (`response`, `flow` per class), and `unscreened` no longer holds on a call in flight, which the new `pending` condition covers; deliveries commit durably with compare-and-set before returning (CTO decision 2) | §6.3, §6.7, SS-9 to SS-12 |
| G-R2-M2 | A unit file in the private set always fails; `command[1]` isn't the script when Node has flags; macOS groups aren't in `/etc/group`; system `deny` ACL entries fail the check | Adopted | `launcher.serviceFile` in the root-owned trusted set; `command` is `execPath`, Node's flags, the script; groups through NSS and `/usr/bin/id -Gn`; only ACL `allow` entries count (CTO decision 4) | §2.2, §2.3 |
| G-R2-M3 | The pin on a startup key switch; `#applyCarried` replaces the carried list (`src/journal/chain.ts:873-896`); orphaned `pending/` and `flow/` keys after compaction drops a session | Adopted | The pin written with the writer record in `writeWriterRecord()`'s deferred batch and checked before `SwitchNeededError` (`src/journal/file-store.ts:1596`, `:1998-2003`); the chain keeps carried items per page, under a versioned index that deletes stale higher pages; compaction drops orphans as it drops grants (`src/journal/compaction.ts:492-497`) (CTO decisions 5, 9) | §2.6, §6.5 |
| G-R2-M4 | The 256-byte headroom contradicts the 16,384-byte test; `args` cut from enforce `raw` records | Adopted | Measured after the `upstream` stamp and the profile, 16,384 inclusive, no headroom; enforce `authorized` and `held` never cut, refused `record_too_large` instead (`src/evidence/profile.ts:27-31`); `worstAuthorized` gains the longest `upstream` (CTO decision 6) | §10.2 |
| G-R2-m1 | `switch (r.phase)` on `EvidenceWireRecord` doesn't narrow | Adopted | `isKnownEvidenceRecord`, exported (CTO decision 7) | §11.3 |
| G-R2-m2 | `'rolling_cap'` missing from the hook's skip list (`src/pipeline/stages.ts:732-734`); the cross-page ledger wording | Adopted with change | `'rolling_cap'` added. The ledger was redesigned rather than reworded: one logical group per `(tool, classes, keyId, detector)` in fragments that span pages, deduplicated under every key, matched across detector versions (the second review's finding 6) | §3.1, §7.4 |
| G-R2-n1 | A common distribution default, `env_keep` of locale names, fails vector 12 wherever `sudoers` is readable | Adopted | `env_keep` fails only for a name that changes what Node loads; vector 11 is the locale default, which passes; vector 12 keeps the failing cases | §2.3 |

**Totals:** 9 findings: **8 adopted, 1 adopted with change, 0 declined.** Not taken from G-R2-m2: the reworded per-page rule, since the fragments replace it.

### 18.6 Round 2: the second review

The second review rejected §2, §6, §7 and §12, and signed the rest with changes.

| ID | Finding | Verdict | Reason | Where |
|---|---|---|---|---|
| C-R2-1 | A fallback can win with production credentials; supersession is learnt only at catch-up; a queued authorisation can outlive its generation; the pin's ordering; null generations | Adopted with change | The mode decided and pinned before the upstream starts; the pin committed with the writer record on normal and deferred switch startups, checked before the switch path, never re-elected; an older generation's batch fenced after a newer writer record; a new generation of another mode serving only after the old dispatches settle; tests of torn batches, death after `fsync` and a compacted restart; the null generation dropped (`src/serve.ts:1506-1508`). Changed: Q1's solo fallback stays the default, and `config.enforce.require: true` (A-19) is the opt-in that refuses it, recommended for production (CTO decision 5) | §2.1, §2.4, §2.6, §12.1 |
| C-R2-2 | `alsoApprovedBy` are alternates; the run starts on the first approval; one decision stored | Adopted | As G-R2-B1, with migration of pending holds without the new fields and the tests asked for: either signer alone, duplicate votes, concurrent final votes (CTO decision 1) | §6.8, SS-6 |
| C-R2-3 | Matching process fields can't authenticate the starter; imports under a root-owned directory can be writable; a gate-owned service unit; effective policy | Adopted | A root-controlled launch chain and the whole code tree it loads in the trusted set, walked at startup; secrets supplied by the launcher; absolute Node and script paths with flags between; an explicit inert-secret allow-list; groups through NSS and the directory service (`/usr/bin/id -Gn`); command-scoped `Defaults`; explicit and default root grants `declared`; `svuid` on macOS; ACL allow versus deny, the key file's ACLs included; WSL's private paths on Linux storage and its Windows accounts declared; the board's native runs kept (CTO decision 4) | §2.2, §2.3, §2.9 |
| C-R2-4 | A timeout's marker deleted before a late result; label-only sessions; redispatch; late delivery's incarnation; replays; one group member blocking peers; unbounded markers; bytes for class counts | Adopted with change | One marker per screened execution until definitive settlement, kept across a build-mode timeout; a settlement path without a marker for labels alone; a re-dispatch re-checks the session and writes its own marker; deliveries bound to the receiving incarnation and durable before returning; loss flags end 24 hours after they were set, so no member blocks peers indefinitely; 64 markers per person or group, fenced; per-class counters by position. Changed: the per-caller bound (16) is per copy, in memory, not durable (CTO decision 2) | §6.2, §6.3 |
| C-R2-5 | A timed-out write can later lose a conflict; queue order can't guarantee the pair; gap repairs past 4 MiB; a lost in-memory list; simulated admission | Adopted with change | Ultimate outcomes tracked by decision ID, the `completed` held until the `authorized` lands, a failure counted once; repairs written before dispatch whenever a state-only batch can be, in batches within 4 MiB, bound to their incarnation; simulated admission records apart from actual ones, weighing held plans, the minimum hold lifetime and the above-cap window (`src/plans/admission.ts:240-258`). Changed: a lost in-memory list is carried as a deployment-wide 24-hour loss state from a marker file, since which persons it named is what was lost | §3.3, §3.7 |
| C-R2-6 | Result overflow loses protection; unread tails; the current loss on a refusal; page fragments; duplicates under each key; a producer spanning pages; `'all'` alone; the detector's identity | Adopted | Every result-side loss sets the loss flag for the producer's classes, read as matches; a string left unread is incomplete; `unscreened: 'flow'` sees this call's `flowIncomplete`; fragments per `(tool, classes, keyId, detector)`; deduplication under each key; results span pages; `flowFingerprints: 'all'` turns extraction on alone; the detector a `[name, version]` pair with no `@` (`src/manifest/manifest.ts:107`) (CTO decision 9) | §7.1, §7.3, §7.4, §7.6, §7.8 |
| C-R2-7 | Busy sessions outlive 24 hours; early key removal; page deletion against IV's promise; durable loss state; migration fencing; staged, versioned carry | Adopted | Lookup keys needed at most 24 hours after a switch (shown in §6.5), fingerprint keys while a live page needs them, startup refused otherwise; no page deleted while its session lives (fingerprints don't depend on the detector); loss flags defined and read as matches; migration expects both key versions; carry pages staged within 4 MiB, published by a versioned index, stale pages ignored, the old index read (`src/journal/switch.ts:288-290`, `:396`) (CTO decision 9; A-20) | §6.5, §7.4, §8.1 |
| C-R2-8 | A loopback backend behind the TLS proxy can be claimed during a restart | Adopted | The documented proxy routes to the protected Unix socket; TCP mode for tests and same-user development; a takeover test (CTO decision 8) | §2.8 |
| C-R2-9 | The fitting threshold versus the writer; future records at hold admission; a minimal settlement; a decisive critical hit past the first four | Adopted | Exact measurement after the profile and stamp against 16,384 inclusive; admission proves the held record, the run's `authorized`, the approvals, the stored hold and the settlements; a minimal settlement that always fits; the deciding rules ordered first and kept (CTO decision 6) | §10.2 |
| C-R2-10 | One enormous string scanned in full; enumeration; lower bounds; lateness after validation; one caller exhausting the 64 slots; a projection failure returning the unfiltered result | Adopted with change | A code-unit budget with lower bounds past it; lateness measured after the output is read and validated; three pools of 64 with 8 per principal, call-side extraction apart; a failed projection returns the filtered result. Changed: enumeration is bounded by the result's own size and the node budget, not budgeted separately, since JavaScript lists an object's keys at once | §5.2, §5.3 |
| C-R2-11 | A plain string phase overlaps the known ones; sinks compiled against the closed type; the shared shape check (`src/journal/file-store.ts:1121`); file reads trusted too early | Adopted | Sink input and probe output typed as wire records; `isKnownEvidenceRecord`; opaque fields kept through hashing, compaction and the drain; the writer strict and the readers tolerant, by an explicit mode; `readFileSinkRecords` stays `unknown[]` (CTO decision 7) | §11.3 |
| C-R2-12 | Enforce-to-watch writer records without `checked` and a reason; `fittingArgHash` needs the active algorithm | Adopted | Both required for a fallback; the caller passes the journal's active algorithm, since the ring has none (`src/keys/provider.ts:137-142`, `src/crypto/digest.ts:49-55`) | §2.5, §9 |

**Totals:** 12 findings: **8 adopted, 4 adopted with change, 0 declined.** Inside "adopted with change", these parts were not taken:
- C-R2-1's solo fallback reserved for watch-capable endpoints by default (an opt-in `require` instead, keeping Q1);
- C-R2-4's durable per-caller bound (per copy, in memory);
- C-R2-5's per-person carry of a lost in-memory list (deployment-wide instead);
- C-R2-10's separate enumeration budget (bounded by the result's size).

**Round 2 in all:** 21 findings: **16 adopted, 5 adopted with change, 0 declined.**

### 18.7 Round 2: round-1 findings either review called partly fixed

| Round-1 finding | Called | Closed by | Where |
|---|---|---|---|
| G-B1, C-5 (flow overflow, display) | Partly fixed | Loss flags on result-side losses; unread tails; fragments across pages (C-R2-6) | §7.3, §7.4 |
| G-B4, C-11 (key switches) | Partly fixed | The orphan drop, per-page carried tracking and a versioned index; keys retained by live reference (G-R2-M3, C-R2-7) | §6.5 |
| G-B5, C-6 (multi-engine holds) | Not fixed | Required approvals (G-R2-B1, C-R2-2) | §6.8 |
| G-B6, C-1 (mixed modes) | Partly fixed | The pin's ordering with switches, the fence, `require` (G-R2-M3, C-R2-1) | §2.6 |
| C-2, C-3 (launcher, files) | Partly fixed | The root-controlled launch chain and the code tree (C-R2-3) | §2.2, §2.3 |
| C-4, C-16 (pending, delivery) | Partly fixed | Markers per execution, loss flags, durable deliveries (C-R2-4, G-R2-M1) | §6.3 |
| C-7 (approver channel) | Partly fixed | The TLS proxy to the Unix socket (C-R2-8) | §2.8 |
| G-M3 (ledger) | Partly fixed (second review) | Fragments and deduplication under each key (C-R2-6) | §7.4 |
| G-M5, G-M6, C-13 (watch D9, admission) | Partly fixed | `'rolling_cap'`; outcome tracking; simulated admission (G-R2-m2, C-R2-5) | §3.1, §3.3, §3.7 |
| G-M8, C-10, C-14, C-17 (projection, reader types, writer) | Partly fixed | Budgets and fairness; wire types and the guard; the writer's consistency (C-R2-10 to C-R2-12, G-R2-m1) | §5.2, §5.3, §11.3, §2.5 |
| C-12, G-m2 (fitting, headroom, ring method) | Partly fixed | Exact fitting; the session record by positions; the algorithm passed in (G-R2-B2, G-R2-M4, C-R2-9, C-R2-12) | §6.2, §9, §10.2 |
| C-15 (detector identity) | Partly fixed | The `[name, version]` pair (C-R2-6) | §7.1, §7.8 |
| G-m1 (a commit-failure metric and log test) | Partly fixed (second review) | RH-9 | §5.9 |
| G-m4 (writer consistency) | Partly fixed (second review) | `checked: true` and a reason on a fallback (C-R2-12) | §2.5 |

### 18.8 Round 2: the reviewers' recommendations on the open items

Both reviewers answered open items 1–25 again. Every recommendation is taken, with the changes their findings asked for: items 1–4 (the launch chain, groups through NSS and `id -Gn`, an authorised mode and a fenced handover, effective-policy checks with the narrowed `env_keep`), 11 (wire types and the guard), 17 (exact measurement, enforce `raw` never cut), 19 (actual and simulated admission apart), 21 (cooperative timing with the projection's budgets and fair capacity), 22 (bounded markers and execution-specific settlement, and the fixes for lockout, `onLate`, the per-kind split and durable check-backs), 24 (keys by live reference) and 25 (the private socket behind the proxy). One part is taken differently: the second review's finding 1, read with its item 3, would reserve the solo fallback for watch-capable endpoints; the default stays Q1's fallback, and `config.enforce.require` (new item 26) is the opt-in.

### 18.9 Found in the second revision, named by neither review (each checked in the code)

- **D9 lets state-only and settlement batches through** (`isOrdinaryBatch`, `src/evidence/buffer.ts:124-133`), so a watch copy can repair a person's session before an unrecorded dispatch in most D9 causes, and a copy can convert a marker after its settlement batch was refused (§3.7, §6.3).
- **Fingerprints don't depend on the detector,** so pages recorded under an older detector version stay matchable, and none need deleting at a detector change (§7.4, §8.1).
- **Every live session is migrated or ended within 24 hours of a key switch:** its first write after the switch migrates it, and a session not written ends 24 hours after an activity that came before the switch. So lookup keys are needed at most a day, while fingerprint keys are needed as long as a page holds their fingerprints (§6.5).
- **`checkRecordShape` serves the writer and the readers** (`src/journal/file-store.ts:1121`, `src/journal/chain.ts:694`; `src/journal/format.ts:623`, `src/evidence/verify.ts:130`), so tolerating unknown phases needs an explicit mode, or the writer would accept them too (§11.3).
- **`readFileSinkRecords` already returns `unknown[]`** (`src/evidence/file-sink-reader.ts:65`); the first revision would have narrowed it (§11.3).
- **A held plan weighs 2 deployment-wide and counts at least 15 minutes** (`PLAN_HOLD_MIN_COUNT_MS`, `src/plans/admission.ts:35`, `:240-258`), which the simulated admission reproduces (§3.3).
- **An engine's hold role falls back to the rule's** (`src/holds/admit.ts:396`), so the rule's `alsoApprovedBy` are the alternates of the obligation whose role is the rule's own, and of no other (§6.8).
- **The rule engine's identity** is `mcpack-rules@1` (`RULE_ENGINE`, `src/engine/rule-engine.ts:15`), which names its requirements (§6.8).
