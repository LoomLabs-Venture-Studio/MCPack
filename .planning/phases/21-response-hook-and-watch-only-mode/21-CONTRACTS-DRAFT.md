# Phase 21: Contracts draft (D-21-03, plan 21-01)

**Status:** DRAFT for the board, 2026-12-14. Not yet independently reviewed (D-21-21: an independent AI review in an isolated clone, then a fresh Claude reviewer, before sign-off). Written after the board's answers to Q1–Q14 and its "Not covered by the questions" list (`21-CONTEXT.md`, "Board answers (2026-12-13 to 14)"). Where a board answer differs from the earlier recommendation in `21-CONTEXT.md`, the answer is what this draft builds.
**What this is:** every contract change Phase 21 makes before ADR-004 is frozen for 2.0.0:
- the separate-OS-user check, its configuration, report, log lines, metric and writer-record field (§2);
- watch mode: what still blocks, the `wouldBe` field, quotas, D9, duties (§3);
- the caller's and the upstream's `_meta`, which reverses RA-11 (§4);
- the response hook and its projection (§5);
- sessions, reach and data classes (§6);
- cross-tool rules and `FlowDetector` (§7);
- the four invariants (§8);
- `argHash` (§9);
- scores in records, `toolError`, rule IDs, reserved prefixes (§10);
- the freeze, `SUITE_VERSION` 2 and its checks (§11);
- the items no question covered (§12);
- Appendix B additions (§13), the board's live test and the test suites Phase 21 ships (§14), open items (§15).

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
| **[DOCUMENTED]** | Operators see and rely on it (message wording, file names, rule IDs), but software shouldn't parse its wording. A minor release may change it, with a CHANGELOG note |
| **[INTERNAL]** | May change without notice |

### 1.2 The six provisional parts, and where this draft settles each

| v1 §0.4 item | Settled in |
|---|---|
| 1. `evaluateResponse` and `ResponseContext`, the bounded projection, timeout and throw rules, per-principal drift and reach on `CallContext`, data-class labels | §5, §6 |
| 2. Watch-mode evidence: "would have denied", D9's watch `gap` record, quotas in watch | §3 |
| 3. The separate-OS-user check's report: the writer-record field, the metric, the log line | §2.5 |
| 4. The cross-tool-rules adapter's name and shape | §7 |
| 5. The `toolError` flag | §10.2 |
| 6. What `argHash` covers | §9 |

### 1.3 Amendments outside v1 §0.4

v1 §0.4 says Phase 21 may change the six parts "and nothing else". These board answers need more. Each is named here for the board's explicit OK; the sections give the text.

| # | Amendment | Board answer | What it touches | Section |
|---|---|---|---|---|
| A-1 | **Caller and result `_meta`.** The gate forwards some caller `_meta` keys, relays progress, filters result `_meta`, and records what it did in a new optional caller-record field `meta`; a tool rule gains `meta`, the per-tool allow-list; build-mode handlers gain `ctx.meta` and `ctx.reportProgress` | Q7 (reverses RA-11) | v1 §4 (a new §4.5), §9.1 (`CallerEvidenceRecord.meta`, `MetaEvidence`), §12 (the rulebook), `MCPackHandlerContext` (`src/types.ts:416`); ADR-003 §5's RA-11 text and D-18-17; `docs/proxy.md:63`; the example's ledger check | §4 |
| A-2 | **Rulebook additions beyond data-class labels:** session conditions in `denyIf` and `hold.when`, and `flow` rules on the receiving tool | Q9, Q10 | v1 §12 (the rulebook, sealed in the manifest); the policy hash of a rulebook that uses them | §6.6, §7.6 |
| A-3 | **`verifyEvidenceChain` accepts a phase it doesn't know,** and §9.1 gains "readers ignore a phase they don't know" | Q13 | v1 §9.1, §9.7 ([PUBLIC, STABLE] behaviour); `src/evidence/verify.ts:130` | §11.3 |
| A-4 | **`RESERVED_RULE_PREFIXES` gains `flow` and `session`** | Not covered, item 2 | v1 §3.4 (its own rule lets the list change until 2.0.0; named here because an engine or rulebook ID under them becomes malformed) | §10.4 |
| A-5 | **Metrics beyond the check's report:** `wouldDeny` and `wouldHold` in `decisions` and in `plans`, and a `responses` section | Q6, Q8, Q13 | v1 §13.1 (`MCPackMetrics`, `v` stays 1) | §3.9, §5.8 |
| A-6 | **The run on approval re-checks every engine's hold and the current session,** and stage 7 records the union of the holding engines' rule IDs | Q9 | v1 §3.2 ("`hold` must fire exactly the recorded rule IDs") | §6.8 |
| A-7 | **ADR-001 amendments** (Appendix C, not ADR-004): watch mode needs the journal (ADR-001 line 100 allowed the in-memory store for it); a `sudo` or `doas` rule that grants running as any user (`ALL`) is an administrator's right, covered by the declaration, while one that names the gate's user fails (FU-15, the board's note on Q2); the writer record names the reason (T-J4 (i); the board's OK in Q14) | Q2, Q14; D-21-04 (a fallback never loosens admission) | ADR-001 §4.2 line 100, §4.8 step 2 | §2.3, §3.10 |
| A-8 | **The writer record gains `enforcement`.** §0.4 item 3 names "the writer-record field", so this is inside §0.4 for ADR-004; it is listed because the writer record is a signed format of `19-FORMAT-DRAFT.md` §2.3 and is closed (`WRITER_KEYS`, `src/journal/format.ts:338`, `:578`) | Q14 | `19-FORMAT-DRAFT.md` §2.3 | §2.5 |

### 1.4 Configured mode and effective mode

Every section below uses these two words (D-21-04, kept by the board's answers):
- **Configured mode:** `config.mode`, `'enforce'` (the default) or `'watch'`. It governs **admission**: what startup requires (a complete rulebook, keys, a sealed manifest, a journal, no static principal over HTTP). The same configuration is valid in both modes (§3.10).
- **Effective mode:** what this copy **blocks**. `'enforce'` only when the configured mode is `'enforce'` and the separate-OS-user check passed (§2), or the check doesn't apply (a deployment with neither a rulebook nor a risk engine, §2.1). Otherwise `'watch'`.
- **A fallback never loosens admission.** A copy whose check failed starts in watch mode with everything enforce mode would have required.
- **What carries the effective mode:** `CallContext.mode` and `PlanContext.mode` (today hard-coded `'enforce'` at `src/pipeline/stages.ts:761`, `src/approvals/run.ts:375`, `src/plans/plan-store.ts:766`), D9's buffer (`watch`, `src/serve.ts:615`), the writer record's `mode`, `metrics().copy.mode`.
- **What carries the configured mode:** the configuration fingerprint (§12.1), `metrics().copy.enforcement.requested`, the writer record's `enforcement.requested`.
- `resolveGateMode` (`src/identity/config.ts:150-159`) accepts `'watch'`; its refusal text goes.

---

## 2. The separate-OS-user check (Q1, Q2, Q14; v1 §0.4 item 3)

### 2.1 When it runs, and what it decides

- **It runs** at startup, in every mode of serving (build, wrap, proxy), when the configured mode is `'enforce'` and the deployment is gated: it has a rulebook or a risk engine (`gated`, `src/serve.ts:588`).
- **It doesn't run** when the configured mode is `'watch'` (the effective mode is `'watch'`), or for a roles-only deployment, whose blocking is the same in both modes (identity and roles; §3.1). Both report `checked: false`.
- **It decides the effective mode:** `'enforce'` when no check below is `fail`; otherwise `'watch'`, naming the first failed check in the order of §2.3's table. ADR-001 §4.8 step 3.
- **It never refuses startup.** Startup is refused, in either mode, only by what refuses it today: a journal directory, key file or manifest that this user can't use (`src/journal/dir.ts:107-119`, `src/keys/file-provider.ts:58-67`, `src/manifest/manifest.ts:445-460`), and the tamper alarm (ADR-001 §4.8 step 4: a declared checkpoint store that can't be reached or doesn't verify refuses startup in watch mode as in enforce mode; T-J2, T-J4 (v)–(vii)).
- **Statuses.** Each check ends `pass`, `fail`, `declared` or `unreadable`:
  - `pass`: the check saw what it needs to see, and it was right;
  - `fail`: it saw something wrong;
  - `declared`: it saw something only the operator's declaration can answer (an administrator's `sudo` rule, WSL interop);
  - `unreadable`: it couldn't see (a `sudoers` file it can't read, a process table it can't read).
  `declared` and `unreadable` are never shown as `pass`, in the log line, the CLI or the docs. They don't lower the mode on their own: the `declaration` check, which must pass for enforce, is what covers them.

### 2.2 `config.enforce` **[PUBLIC, STABLE]**

A new key of the shared configuration (`MCPackConfig`, `MCPackServerConfig`, `MCPackProxyConfig`; `src/types.ts`). Unknown keys inside it are refused at startup, as everywhere (v1 §12).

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
   * How the launcher starts the gate, compared exactly with what the gate sees.
   * - `command`: `[process.execPath, ...process.execArgv, ...process.argv.slice(1)]`, element by element.
   * - `env`: every name present, and no other; a string must equal the value, `true` accepts any value (for a
   *   secret, whose value never enters the configuration).
   */
  readonly launcher: {
    readonly command: readonly string[];
    readonly env: Readonly<Record<string, string | true>>;
  };
  /**
   * More paths the gate's user must own with no group or other access (docs/enforce-mode.md): configuration
   * files, the launcher's and a relay's configuration, upstream credential files. Absolute; at most 64.
   */
  readonly paths?: readonly string[];
  /**
   * The operator's declaration of what the check can't see. Each statement must be `true`; docs/enforce-mode.md
   * says what each commits to.
   */
  readonly declaration: {
    /** No agent with a shell, nor any code an agent controls, runs as the gate's user. */
    readonly noAgentRunsAsGateUser: true;
    /**
     * No account an agent runs as can become the gate's user or root: no sudo, doas or su rule, no
     * administrator or container-runtime group, no path from another operating system on the same machine
     * (WSL interop). Administrators keep that right; no agent runs as an administrator.
     */
    readonly agentCannotBecomeGateUser: true;
    /** Approvals come from another device, or another account than any agent's. */
    readonly approvalsFromElsewhere: true;
  };
}
```

- **Limits:** `launcher.command` 1–64 elements of at most 4,096 bytes each; `launcher.env` at most 128 names; `paths` at most 64 absolute paths of at most 4,096 bytes; no lone surrogate anywhere. A violation is a startup error (`MCPack: config.enforce…`), in either mode, so a mistyped configuration is fixed, not silently ignored.
- **In the fingerprint** (§12.1): a digest of `config.enforce`, with `true` env entries as `true` and string values as given (they are the operator's fixed, non-secret values).
- **Why the full command line and values** (beyond the board's Q1 answer, which said "argument and environment names"): ADR-001 §4.8 step 2 asks for "exactly the launcher's fixed command line and environment". Comparing `execArgv` catches `--require` and `--import` injection; comparing values catches `NODE_OPTIONS` and `PATH` changes. Open item 1.

### 2.3 The checks

The order is the order of evaluation and of `reason`. **Fixed IDs [PUBLIC, STABLE]**; a later release may add an ID, and readers ignore IDs they don't know.

| ID | What it checks | `pass` | `fail` | `declared` | `unreadable` |
|---|---|---|---|---|---|
| `root` | The process's real, effective and saved user IDs (`process.getuid()`, `process.geteuid()`, `/proc/self/status` `Uid:` on Linux) | None is 0, and all are equal | One is 0, or they differ (a set-user-ID start) | — | — |
| `ancestor_user` | Every ancestor process, from the parent to the top of the tree, PID 1 excluded: its real, effective and saved user IDs | No ancestor has the gate's user ID among them | An ancestor runs as the gate's user: the stdio client is the gate's user (T-J4 (i)), a launcher that doesn't `exec`, an interactive shell of the gate's user | — | An ancestor's IDs can't be read (`hidepid`, a process gone mid-walk) |
| `owner` | The owned set (below): each path's owner; each parent directory's owner | Every path is the gate's user's; every parent directory is root's or the gate's user's | Another owner, a path that is a symbolic link, a path that doesn't exist (except the journal directory before its creation, whose parent is checked) | — | `lstat` failed with `EACCES` |
| `mode` | The same set's permissions | No path has a group or other bit (`mode & 0o077 === 0`); no parent directory is writable by group or others (`mode & 0o022 === 0`) | A path with a group or other bit; a parent writable by group or others (a sticky directory such as `/tmp` included) | — | as `owner` |
| `launcher` | `config.enforce.launcher` against the process (§2.2) | Equal | Any difference; `config.enforce` missing | — | — |
| `sudo` | `/etc/sudoers`, the files its `#includedir` and `@includedir` lines name, `/etc/doas.conf` | Every file readable and parsed, and no rule lets another user run anything as the gate's user except the launcher with no arguments | A rule naming the gate's user, its user ID, or a group the gate's user is the only member of, in its run-as list, for a command other than `launcher.command` with no arguments (T-J6) | A rule whose run-as list is `ALL` (an administrator's right; FU-15) | A file that can't be read, or a line the reader can't classify (an alias it can't resolve, a directive it doesn't know) |
| `wsl` | Whether the system is WSL: `/proc/version` contains `microsoft` (any case), or `/proc/sys/fs/binfmt_misc/` has an entry whose name starts `WSLInterop` (this machine: `WSLInterop-late`) | Not WSL | — | WSL: a process on the Windows side may start a process in the distribution as a chosen user (not verified, §17; §2.9 item 3) | `/proc` can't be read |
| `developer_approver` | `config.developerApprover` | Not configured | Configured: a same-user convenience (TM-64; Q3: "the developer approver means watch mode") | — | — |
| `declaration` | `config.enforce.declaration` | Present, and every statement `true` | Missing, or a statement not `true` | — | — |

**The owned set** (ADR-001 §4.8 (a); T-J5):
- the journal directory (`journal.dir`); its contents are the gate's by its 0700 mode, already required (`src/journal/dir.ts:107-119`);
- the key file, when the key provider is `fileKeyProvider` (with `configKeyProvider`, the keys are in the configuration script, which is in the set below);
- the manifest file (`config.manifest.file`);
- the script node runs, `process.argv[1]`, resolved: the configuration script;
- the approver socket's directory when it isn't inside the journal directory (the long-path case, `src/approver/listener.ts:156-164`);
- every path in `config.enforce.paths`;
- **trusted, not private:** `process.execPath` and its directories: owned by root or the gate's user, not writable by group or others. Node itself decides what the gate does.

**How each path is checked:**
- `realpath` of the parent directory; each component of that real path is checked (owner, then `mode & 0o022`). Symbolic links among the parents (macOS `/var`, `/tmp`) are resolved, and the link sits in a checked directory.
- The leaf is `lstat`ed: not a symbolic link, the gate's user's, no group or other bit.
- **Where MCPack reads the file** (the key file, the manifest), it opens it with `O_NOFOLLOW` and checks the descriptor with `fstat` (owner, mode) before reading, as `fileKeyProvider` already does (`src/keys/file-provider.ts:70-74`). The manifest reader today checks only "is a regular file" (`src/manifest/manifest.ts:452`). A descriptor that fails after the path check passed lowers the effective mode then, with the same IDs (a file changed between the two looks).
- **Supplementary groups** of the gate's process aren't checked (the reconciled proposal listed them; open item 2).

**The `sudo` reader** [INTERNAL code, behaviour as stated]. It classifies, it doesn't emulate `sudo`. Test vectors (gate user `mcpack-gate`, uid 997, launcher `/usr/local/bin/mcpack-gate-launcher`):

| # | Line | Result |
|---|---|---|
| 1 | `%sudo ALL=(ALL:ALL) ALL` | `declared` (administrators) |
| 2 | `alice ALL=(ALL) NOPASSWD: ALL` | `declared` |
| 3 | `agent ALL=(mcpack-gate) NOPASSWD: /usr/local/bin/mcpack-gate-launcher` | `pass` (the launcher, no arguments) |
| 4 | `agent ALL=(mcpack-gate) NOPASSWD: /usr/local/bin/mcpack-gate-launcher *` | `fail` (arguments allowed) |
| 5 | `agent ALL=(mcpack-gate) NOPASSWD: /usr/bin/node` | `fail` |
| 6 | `agent ALL=(#997) ALL` | `fail` |
| 7 | `Runas_Alias GATE = mcpack-gate` then `agent ALL=(GATE) ALL` | `fail` (an alias defined in a file read is resolved) |
| 8 | `agent ALL=(OTHERS) ALL`, `OTHERS` defined nowhere the reader can read | `unreadable` |
| 9 | `Defaults env_reset` | ignored |
| 10 | `permit nopass agent as mcpack-gate cmd /usr/local/bin/mcpack-gate-launcher` (doas) | `pass` |
| 11 | `permit agent as mcpack-gate` (doas, any command) | `fail` |
| 12 | `permit :wheel` (doas, as root) | `declared` |
| 13 | `/etc/sudoers` mode 0440 root (this machine), the gate not root | `unreadable` |

The worst result across lines and files wins: `fail` over `unreadable` over `declared` over `pass`.

**Platforms:**

| Check | Linux | macOS | WSL |
|---|---|---|---|
| `root` | `getuid`, `geteuid`, `/proc/self/status` | `getuid`, `geteuid`; saved ID through `ps -o svuid= -p <pid>` | as Linux |
| `ancestor_user` | `/proc/<pid>/status` (`PPid:`, `Uid:` real, effective, saved, fs; world-readable without `hidepid`) | `ps -o ppid=,uid=,ruid=,svuid= -p <pid>` up the chain, with an argument array, never a shell (not tried on macOS, §17) | as Linux, inside the distribution |
| `owner`, `mode` | `lstat`, `fstat`, `realpath` | same; the journal must be on a local volume (`docs/journal.md`) | as Linux, on the distribution's own file system, never `/mnt/c` |
| `launcher` | `process.execPath`, `execArgv`, `argv`, `env` | same | same |
| `sudo` | `/etc/sudoers`, `/etc/sudoers.d/*`, `/etc/doas.conf` | `/etc/sudoers` (0440 root:wheel by default) | as Linux |
| `wsl` | `pass` | `pass` | `declared` |
| Native Windows | refused already (`src/journal/dir.ts:73-77`, `src/serve.ts:592-594`) | — | — |

### 2.4 Startup order (not covered, item 4)

1. **The configuration snapshot and key check** (synchronous, as today: `src/proxy.ts:335-337`, `src/build.ts:68`, `src/wrap.ts:74`).
2. **The check** (asynchronous, new), before anything starts: **before the proxy upstream starts** (today `createProxyBackend` runs at `src/proxy.ts:338`, before `assemble`), before the wrapped server is connected, before `assemble` reads the manifest, before the key load. It reads metadata only: `lstat`, `realpath`, `fstat` on descriptors it opens and closes, `/proc`, `sudoers`. Its report passes into `assemble` with the snapshot.
3. The proxy upstream starts (proxy mode); the wrapped server connects (wrap mode).
4. `assemble` (synchronous): the manifest read through `O_NOFOLLOW` and `fstat` (§2.3). A failure there lowers the effective mode.
5. `startAssembled`: the key load (the key file's descriptor checks, as today), the fingerprint, `openJournal` (the writer record carries the effective mode and `enforcement`), the clock reset, evidence, hold events, duties (`src/serve.ts:2203-2290`).
6. **The startup lines** (§2.5), once the copy is ready to serve; the hourly timer starts.
- **Files created after the check** (the journal directory when missing, its lock and heartbeat files, the approver socket) are created by this user, 0700 or 0600, under checked directories.
- **The keyless early return** (`src/serve.ts:2214`): a deployment without keys has no rulebook and no journal (assembly refuses one without the other), so it is ungated and the check doesn't run. It still reports `copy.mode` and `copy.enforcement` (§2.5).

### 2.5 The report: log lines, metric, writer record

**The startup line [DOCUMENTED],** stderr, never stdout (stdio's stdout is the protocol), once per copy when the check ran:

```
MCPack: enforce check: root pass; ancestor_user pass; owner pass (8 paths); mode pass; launcher pass; sudo unreadable (the declaration covers it); wsl pass; developer_approver pass; declaration pass. Tamper alarm: remote. This copy enforces.
```

`Tamper alarm:` is `remote`, `local (not off-machine)` or `none` (T-J4 (iv), (vi)): a local store never counts (ADR-001 §4.8 (b)), and no store changes the mode.

**The fallback line [DOCUMENTED],** `error` level, stderr, at startup and then every hour while the copy runs:

```
MCPack: error: enforce mode was requested, but this copy runs in WATCH MODE and blocks nothing on risk: the separate-OS-user check "<id>" failed (<detail>). See docs/enforce-mode.md.
```

`<detail>` is fixed text per check, with operator paths display-escaped and no secret:

| ID | `<detail>` |
|---|---|
| `root` | `the gate runs as root` / `the gate's real and effective users differ` |
| `ancestor_user` | `process <pid> ("<name>"), an ancestor, runs as the gate's user <uid>; start the gate through the launcher, which must exec it` |
| `owner` | `<path> belongs to user <uid>, not <gate uid>` / `<path> is a symbolic link` / `<parent> belongs to user <uid>` |
| `mode` | `<path> has mode <octal>; it must have no group or other access` / `<parent> is writable by group or others` |
| `launcher` | `the command line differs from config.enforce.launcher.command at element <n>` / `the environment has <n> names config.enforce.launcher.env doesn't list` / `…lacks <n> it lists` / `…has <n> values that differ` (never a value) |
| `sudo` | `<file>:<line> lets another user run something other than the launcher as the gate's user` |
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
    /** The first check that failed, by ID (docs/contracts.md §13.4); null when none failed or it didn't run. Readers ignore IDs they don't know. */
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

- `WRITER_KEYS` (`format.ts:338`) gains `enforcement`; the record stays closed (`format.ts:578`). A journal written by Phase 21 can't be read by Phase 20 code (B-21-4).
- `reason` is an ID only, never a path or detail: the log line has those.
- `mcpack journal verify` and recovery accept the new shape; a writer record without `enforcement` (written on unreleased `main` before Phase 21) is read as `{ requested: mode, checked: false, reason: null }`.

### 2.6 `mcpack enforce check` **[PUBLIC, STABLE]** exit codes; output [DOCUMENTED]

```
mcpack enforce check [--journal <dir>] [--keys <file>] [--manifest <file>] [--path <p>]... [--json]
```

- **A dry run of the file and account checks,** run as the user who runs it, meant to be run as the gate's user before the first start: `root`, `owner`, `mode`, `sudo`, `wsl`, over the paths given.
- **It can't run** `ancestor_user`, `launcher`, `developer_approver` or `declaration`: they are about the gate's own process and configuration. It prints them as `not run here`, a CLI-only word that never appears in the gate's report.
- **Exit codes** (v1 §13.3's shared set): 0 no check it ran is `fail`; 1 a check failed; 2 usage error; 4 I/O error other than a permission refusal (which is `unreadable`).
- `--json`: `{ "checks": [{ "id", "status", "detail" }] }`, [DOCUMENTED] in 2.0 (a stable machine interface is deferred, `21-CONTEXT.md` "Deferred Ideas").

### 2.7 Internal test seams [INTERNAL]

As `journalIo` and `evidenceIo` (`src/serve.ts:569-572`), an `enforceIo` seam on `assemble`'s input, for tests only:

```ts
interface EnforceIo {
  readonly ids?: () => { readonly uid: number; readonly euid: number; readonly suid: number };
  readonly ancestors?: () => Promise<readonly { readonly pid: number; readonly name: string; readonly uids: readonly number[] } [] | 'unreadable'>;
  readonly lstat?: (path: string) => Promise<{ uid: number; mode: number; kind: 'file' | 'dir' | 'link' | 'other' } | 'missing' | 'unreadable'>;
  readonly realpath?: (path: string) => Promise<string>;
  readonly process?: () => { readonly command: readonly string[]; readonly env: Readonly<Record<string, string>> };
  readonly readText?: (path: string) => Promise<string | 'unreadable'>;   // sudoers, doas.conf, /proc/version
  readonly listDir?: (path: string) => Promise<readonly string[] | 'unreadable'>;
  readonly timerMs?: number;   // the fallback line's interval (default 3,600,000)
}
```

No public option enforces as the same user (Q2 (a)): there is no override, no environment variable and no test-only public flag. The example and every same-user run are watch mode, and say so (Q2).

### 2.8 Approvals from another device or account (Q3; FU-14) — docs only

- **The channel:** verified approver tokens (the approver audience, `src/approver/listener.ts:51-56`) on the approver API's local port (TCP on 127.0.0.1), with a TLS-terminating proxy only when an approver reaches it from another machine (`allowedHosts` naming the public host, `listener.ts:33-37`). No group-accessible socket (Q3 (b) deferred).
- **Chat tools** reach it through a connector bot (`runApprovalConnector`, `src/approver/connector.ts`), ideally run beside MCPack as the gate's user, so the port stays on 127.0.0.1.
- **The developer approver means watch mode** (`developer_approver` check, §2.3).
- **Boot order** (TM-62, port squatting): start the gate's approver listener before any agent runs (a service started at boot), and have the connector verify it reached the gate (a `GET /v0/holds` with its token). `docs/enforce-mode.md` gives the steps.
- **A guide and an end-to-end test from a separate account:** the CI job of §2.9 runs an approval from a third account (`mcpack-approver`) through the local port with a verified approver token; a caller's MCP token and a self-approval are refused there (AP-6).

### 2.9 Tests, the CI job, and what unlocks `sameUserCheckReady` (Q14)

**Unit tests through the seams (EN):** every row of §2.3's table, each status of each check; the `sudo` vectors 1–13; the order of `reason`; the startup line, the fallback line and its hourly repeat on a fake timer, stopped by `destroy()`; the metric; the writer record; the keyless early return; a descriptor check that lowers the mode after the path check passed.

**The ADR-001 tests:**

| Test | How |
|---|---|
| T-J2 | A rewritten journal with a declared remote store (a test store, `location: 'remote'`): startup refuses in configured watch, in a fallback to watch, and in enforce |
| T-J4 (i) | The CI job: the gate started by a client of its own user, over a private fixture of that user's (so it reaches startup): watch, `reason: 'ancestor_user'`; the log line, metric and writer record captured |
| T-J4 (ii) | The CI job: gate user `mcpack-gate`, unprivileged agent user `mcpack-agent`; files owned by the gate user; the launcher started through a `sudo` rule naming only it: enforce |
| T-J4 (iii) | The gate as a service account started by the service manager (a transient system service where the runner allows it; else through the seams, and in the board's runs): enforce |
| T-J4 (iv) | A verified remote store and the same user: watch; `Tamper alarm: remote` |
| T-J4 (v) | A declared store unreachable, or failing the comparison: startup refused in all three modes (configured watch, fallback, enforce) |
| T-J4 (vi) | The reference file sink's store: `Tamper alarm: local (not off-machine)`; the mode unchanged by it |
| T-J4 (vii) | A store with no checkpoint and a journal with records: refused until `enableCheckpointsAtSeq`, in all three modes |
| T-J5 | A configuration file, the manifest, the key file or a `paths` entry owned by another user or with group or other access, and a parent directory writable by others: watch, the path named |
| T-J6 | An argument or variable outside the launcher's set (`--require`, `NODE_OPTIONS`); a `sudo` rule naming the gate's user for another command (through the seams: the gate user can't read `sudoers` on the runner): watch, the reason named |

**The CI job** (`separate-user`, Linux): creates `mcpack-gate`, `mcpack-agent` and `mcpack-approver`; installs the example's files owned by `mcpack-gate` (0600, 0700); installs a root-owned launcher that `exec`s node with a cleared environment; adds one `sudoers` rule, `mcpack-agent ALL=(mcpack-gate) NOPASSWD: <launcher>`; runs the example's agent as `mcpack-agent`. The runner's own passwordless `sudo` is an administrator's right (FU-15; the board's note on Q2), and the agent never runs as the runner, so the declaration is true. macOS (`sysadminctl`) is a spike in 21-12; the board's macOS run covers it either way.

**The example says what it runs in** (Q2): `npm run example:e2e` prints `watch mode: this run's agent and gate share a user, so the gate records and blocks nothing on risk (docs/enforce-mode.md)` before its checks, and its enforce flow runs in the CI job above.

**What the board sees before `sameUserCheckReady` becomes `true`** (Q14, carry 1):
1. The `separate-user` CI job green, with an unprivileged agent account.
2. T-J2, T-J4 (i)–(vii), T-J5 and T-J6 passing.
3. **An early check, before `docs/enforce-mode.md` claims anything for WSL:** whether a Windows-side process can start a process in the distribution as a chosen Linux user without a password (`wsl.exe -u <user>`). Until it is done, the `wsl` check reports `declared` and the guide says "unverified".
4. One run by the board on its WSL machine and one on macOS, each following `docs/enforce-mode.md`, each capturing: the requested and effective mode, the reason, the startup line or fallback line, `metrics().copy`, and the writer record. No command prints writer records today (`docs/journal.md:468-495`), so `mcpack journal verify` gains them, additively: one `writer:` line per writer record in the file (`writer 3, generation 7, mode watch, requested enforce, reason ancestor_user`), and a `writers` array in `--json` (`{ writer, generation, mode, enforcement, ts }` each).
5. Then, only on the board's explicit acceptance, one commit in 21-15: `package.json:30-33` (`sameUserCheckReady: true`), `test/release-guard.test.ts:188-196` (the repository's expectation), and the guard's `sameUserCheckReady` texts (`scripts/release-guard.mjs:49-56`), which say the check "doesn't exist yet".

---

## 3. Watch mode (Q4, Q5, Q6; v1 §0.4 item 2)

### 3.1 What still blocks, stage by stage (Q4)

A copy whose effective mode is `'watch'` runs ADR-003 §1's stages. What enforce mode would refuse on risk, it records and forwards.

| Stage | Enforce | Watch |
|---|---|---|
| 1 Raw scan, identity, transport limits (byte limit, `Host`, `Origin`, batch) | Refused | **Refused**, the same answer |
| 2 Role visibility (`role.not_visible`, `stages.ts:603-605`) | `Unknown tool` | **The same** |
| 3 `hold_id` check-back (`:608-617`) | Answered | **The same**: read-only, nothing runs. A deployment only ever in watch has no holds |
| 4 `forbiddenFor` (`rules.forbidden`, `:620-623`) | Refused | **Refused** (a role rule, SC1) |
| 5 Always-on argument checks: `parseLoose`'s `args.not_object`, `args.forbidden_key`, `args.too_deep`, `args.not_finite`, `args.wrong_type` (a non-JSON value), and `args.unknown_key` where the schema sets `additionalProperties: false` (`stages.ts:925-976`) | Refused | **Refused** |
| 5 Strict parse of a rulebook tool's arguments (`parseStrict`: `required`, types, enums, patterns, lengths, unknown keys of an open schema), `target.*`, `measure.*` (`:651-675`) | Refused | **`wouldBe` deny at stage 5**; forwarded as sent; stages 6 and 7 and the response hook skipped (§3.4) |
| 6 The clock alarm (`clock.unavailable`, `:678-682`) | Refused | `wouldBe` deny at stage 6 |
| 6 Plan checks (`plan.*`, `:711-728`) | Refused, with the plan hint | `wouldBe` deny at stage 6 |
| 6 or 9 Rolling caps (`quota.rolling_cap`, `:732-734`) | Refused | Evaluated for this call alone (§3.5); `wouldBe` deny at the same stage |
| 7 The rule engine, then the configured engine (`:743-770`) | `deny` refuses; `hold` goes to stage 8 | `wouldBe` deny or hold at stage 7 |
| 8 Hold admission | Held | **Not run**: nothing is held |
| 9 Reservation, then dispatch | Reserved | **Not run**: every tool goes through the unreserved path (`authorizeUnreserved`, `src/pipeline/reserve.ts:902-924`): an `authorized` record durable before dispatch, a `completed` record after, no reservation, no handler timeout, no operation ID, so no idempotency key and none of MCPack's `_meta` keys (`src/gate.ts:1104`) |
| D9 | Refused | Dispatched unrecorded, counted in a `gap` record (§3.7) |

- **Evaluation order is enforce's.** The first stage that would refuse decides `wouldBe`, and no later stage is evaluated, as in enforce (ADR-003 §1; PH-3: an engine is never evaluated for a call without a usable plan). At stage 7 a `deny` stops the loop and a `hold` doesn't, as today (`stages.ts:769-770`).
- **Never refused on risk.** The forwarded call is refused only by the rows marked **Refused**, by D9 never, and by its own record's size only when it can't fit even without arguments (§3.7).
- **Watch takes no person's turn** (D-18-46): there is nothing to reserve, so no `quota.queue_full` and no `quota.contention`.
- **Configured watch and a fallback** behave the same here.

### 3.2 `wouldBe` and `cumulativeSkipped` **[PUBLIC, STABLE]** (Q6, Q5)

Two optional fields on `CallerEvidenceRecord` (`src/contracts.ts:409-433`):

```ts
  /**
   * Watch mode only (docs/contracts.md §9.10): what enforce mode would have done with this call or plan, when it
   * would have denied or held it. `stage` is ADR-003 §1's stage (5, 6, 7 or 9) on an `authorized` record, and the
   * plan step of §9.10's table (1–7) on a `plan` record. Absent when enforce mode would have allowed it.
   *
   * @since v2.0 (Phase 21)
   */
  readonly wouldBe?: { readonly outcome: 'deny' | 'hold'; readonly stage: number };
  /**
   * Watch mode only (docs/contracts.md §9.10): enforce mode's cumulative checks that this decision evaluated for this
   * call alone, because watch mode charges no quota. Sorted; absent when none applied.
   *
   * @since v2.0 (Phase 21)
   */
  readonly cumulativeSkipped?: readonly ('approval_window' | 'plan_usage' | 'rolling_cap')[];
```

- **On which records:**
  - `wouldBe`: the `authorized` record of a call a watch copy forwarded, and a watch copy's `plan` record of an approved `declare_intent`. Never on `completed`, `denied` or any other record; never in enforce mode.
  - `cumulativeSkipped`: `authorized` records only.
- **One record per call** (the board's Q6 answer). The `authorized` record says what happened (`outcome: 'allow'`) and what enforce would have done (`wouldBe`). No second record, no new phase, and no marker rule IDs: core writes no `watch.*` rule ID (§10.3).
- **`rulesFired`** holds the rules that fired, as enforce would record them: the refusing stage's rule (`plan.required`, `args.missing_required`, `clock.unavailable`), or every engine's hits.
- **The 16-rule cap** (`src/state/records.ts:99-100`) can't hide the verdict: it is in `wouldBe`, not in `rulesFired`. The first 16 rules are kept in firing order, as today. One engine's own output was already cut critical-first (v1 §3.3 rule 6); across the rule engine and a configured engine, `buildCallerEvidence` keeps the first 16 as fired.
- **The strictest outcome wins** (§8): a stage-7 `hold` from the rule engine and a `deny` from the configured engine give `{ outcome: 'deny', stage: 7 }`.
- **Readers** ignore both fields until they use them. A sink stores them as given (v1 §9.4 rule 4).

### 3.3 Plans in watch mode

`declare_intent` in a watch copy creates the plan as enforce would, except that what enforce would hold or deny on risk is approved with `wouldBe`. No plan hold is made and no approver is asked. The **plan steps**, numbered for `wouldBe.stage` [PUBLIC, STABLE] (the order of `src/plans/plan-store.ts:603-860` and `src/plans/admission.ts:241-255`):

| Step | Rules | In watch |
|---|---|---|
| 1 Request | `plan.invalid_request` | Refused |
| 2 Tools | `plan.tool_not_visible`, `plan.tool_forbidden` | Refused (roles) |
| 3 Measures and targets | `plan.no_measure`, `plan.no_target`, `plan.target_shape`, `plan.target_pattern` | Refused: the plan itself would be malformed against the rulebook |
| 3 | `plan.sensitive_without_targets` | `wouldBe` deny, step 3 |
| 4 Caps | `plan.above_cap`, `plan.no_cap`, `plan.no_measure_cap` (a hold) | `wouldBe` hold, step 4 |
| 5 Engine | `plan.engine_deny`, `plan.no_approver`; an engine `hold` | `wouldBe` deny or hold, step 5 |
| 6 Admission | `plan.above_cap_limit`, `plan.pending_hold_limit` | `wouldBe` deny, step 6 |
| 6 Admission bounds | `plan.deployment_limit`, `plan.rate_limit`, `plan.open_limit` | Refused: they bound stored state |
| 7 Store | `plan.seal_limit`, `plan.store_contention`, `plan.store_refused` | Refused, as in enforce |

- **A refused plan blocks no tool call in watch:** a call without a usable plan is forwarded with `wouldBe: { outcome: 'deny', stage: 6 }` (`plan.required` and the other plan rules).
- **Plan admission limits in watch** (Q5): plans declared in a watch copy count toward the person's open plans and creation rate, and the deployment's live plans, like any plan, until they expire, a switch to enforce included.
- **A plan declared in watch never works in enforce.** Its internal plan record is marked `watch: true` [INTERNAL]. An enforce copy's plan check refuses it with the hint an unknown handle gets, rule `plan.watch_only` (new, §10.3). This fences watch-approved plans across restarts and between copies (§12.1).

### 3.4 A strict-parse failure in watch (Q4)

- **Forwarded as sent:** the arguments the always-on checks copied (`parseSent(schema, raw, true)`, `stages.ts:950-952`), reserved arguments (`plan_handle`, `hold_id`) removed, keys in the order sent.
- **Recorded:** `authorized` with `wouldBe: { outcome: 'deny', stage: 5 }` and the failed rule (`args.<reason>`, `target.<reason>`, `measure.missing` or `measure.invalid`). `argHash` is the argument hash of the canonical form of that copy (§9).
- **Skipped:** stages 6 and 7 (no strictly validated arguments to give an engine; v1 §3.1 says `CallContext.args` is "already strictly validated"), and the response hook. The result is fingerprinted for cross-tool rules all the same (§7: core's work, not an engine's).
- **The session** gains the tool and its data classes in reach (the call ran) and one `response_skipped` (§6.2). The `completed` record carries the rule `response.skipped` (§10.3).

### 3.5 Quotas in watch: not charged (Q5)

- **Nothing is charged or reserved** in 2.0: no usage window, rolling cap, plan counter or operation record changes (documented in `docs/watch-mode.md`). Charging after the answer is a 2.1 item (Q5 (b)).
- **Single-call thresholds are still evaluated.** Every cumulative check is evaluated as if the stored usage were zero, so the current call alone can still trip it:

  | Check | Enforce | Watch | `cumulativeSkipped` |
  |---|---|---|---|
  | `hold.approvalThreshold` 0 (always hold) | hold | `wouldBe` hold | — (no window to skip) |
  | `hold.approvalThreshold` > 0 | `measure + used > threshold` | `measure > threshold` | `approval_window` |
  | Rolling caps applying to the tool and role | the measure plus the window's usage against the cap | the measure alone against the cap | `rolling_cap` |
  | A plan's limits (`max_calls`, `max_measure`, and those taken from caps) | the plan's `used` plus this call | this call alone | `plan_usage` |

- **What an engine sees in watch:** `usedInWindow` 0, each `target[].usedInWindow` 0 (the keyed target hashes as in enforce), `plan.used` zeros, `remaining` from the limits alone. An engine with its own cumulative logic sees no usage either.
- **An absent `wouldBe` is never a tested cumulative pass:** `cumulativeSkipped` says which parts weren't evaluated.

### 3.6 Duties, the approver listener and the clock alarm in watch (not covered, item 5)

| What | In a watch copy |
|---|---|
| `drain`, `compaction` | Run as in enforce: the trail must reach the sink, and the journal still grows |
| `sweep`, `events` | Run as in enforce: plans expire, sessions expire (§6.4), and in a deployment with enforce copies their holds still need the sweep and their events delivering. A deployment only ever in watch has no holds, so these find little to do |
| `listener` | **Not taken.** `createApproverListener()` resolves a listener that never binds: `active` stays false, `whenActive()` waits until `close()`, which rejects it as today. It logs once: `MCPack: this copy runs in watch mode, so its approver listener doesn't listen: nothing is approved by a watch copy.` It doesn't reject: a fallback must not turn into a crash of a script that awaits the listener |
| `handle.approvals` | `decide` and `act` answer `{ ok: false, reason: 'journal_unavailable' }` before reading or writing, as a draining copy does (`src/serve.ts:1550`); the hold stays pending for an enforce copy. `list`, `get`, `deadLetters` and `deadLetter` answer as in enforce. No new `ApprovalRefusal` member (open item 9) |
| The clock alarm (D-18-51) | Raised, cleared, recorded (`clock` records) and logged as in enforce; sweeps pause as in enforce. A call enforce would refuse `clock.unavailable` is forwarded with `wouldBe: { outcome: 'deny', stage: 6 }`; `metrics().clock.refusals` and `decisions.refusedClock` don't count it |
| The fallback line | Hourly, as §2.5 |

### 3.7 D9 in watch, and D9 at dispatch (Q11; not covered, item 7)

**Before dispatch** (the pipeline's question, `hooks.journal`, `stages.ts:642`, `:777`, `:792`): `watch: true` is the effective mode (`src/serve.ts:615` reads `evidenceIo.watch` today). The call is dispatched with nothing recorded and counted; one `gap` record (`cause: 'unrecorded'`, `gapCount`) is written once ordinary batches can be written again (`src/evidence/buffer.ts:375-410`). **The `gap` record keeps its shape** (v1 §9.1): §0.4 item 2's second bullet closes with no change.

**At the commit of the `authorized` record,** after the question passed (D9 can start in between):

| The commit's answer | Enforce | Watch |
|---|---|---|
| `evidence_unavailable` (D9 refused the batch; `buffer.ts:113`, `:357`) | Refused with the cause's rule (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`), counted in `refusedD9`. **Today it is `quota.store_refused`** (`D9_RULES` maps only `durable_timeout` and `journal_failed`, `src/pipeline/reserve.ts:422-425`, `:912`): fixed | Dispatched unrecorded, counted in the next `gap` record |
| `journal_failed` | Refused `journal.failed`, counted in `refusedD9` | Dispatched unrecorded, counted |
| `durable_timeout` | Refused `journal.durable_timeout` (today) | Dispatched; **not** counted: the batch is queued and lands, or the journal fails, so counting it could over-count a lower bound |
| `record_too_large` | Refused `record_too_large` | Written again without `args` and without `meta.values` (as `commitDenied` does for refusals, `src/state/records.ts:194-203`); refused only if it still doesn't fit |
| A version conflict past 16 attempts (the session record, §6.5) | Refused `quota.contention` | Dispatched unrecorded, counted |

- **One dispatch.** Every row dispatches the tool at most once; a test drives each row and counts deliveries.
- **The `completed` record** after an unrecorded dispatch isn't written: there is no `authorized` record to follow. A `completed` record that D9 refuses after a recorded dispatch is lost, as after a crash; the `gap` count is of decisions, not outcomes.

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
  // … approved, held, unusedBursts, refusals (src/metrics.ts:43-48) …
  /** Watch mode: plans approved that enforce mode would have denied, and would have held. */
  readonly wouldDeny: number;
  readonly wouldHold: number;
};
```

Both are 0 in an enforce copy. `v` stays 1.

### 3.10 Admission in watch, and a journal with enforce usage (Q5; A-7)

- **Configured watch admits what configured enforce admits:** a gated deployment needs `journal.dir`, `keys` and a sealed manifest; its rulebook must have an entry for every tool; no static principal over HTTP; no developer approver over HTTP. So one configuration runs in both modes, and the watch trail is durable. `gated` (`src/serve.ts:588`), `assertStoreAllowed` (`src/state/test-only.ts:48`), the rulebook's completeness (`src/rulebook/validate.ts:792-803`) and `src/identity/static.ts:112` change from `mode === 'enforce'` to "gated, in either mode" (the developer approver's HTTP refusal, `src/serve.ts:1152-1157`, already ignores the mode). **ADR-001 amendment** (A-7): ADR-001 line 100 allows the in-memory store "for tests, and watch mode"; from Phase 21 it is for tests only.
- **A roles-only deployment** (no rulebook, no engine) runs without a journal in either mode, as today (D-19-04), and blocks the same in both.
- **Over a journal with enforce usage** (a deployment switched from enforce to watch, by a new generation, or a fallback copy beside enforce copies):
  - stored usage windows, rolling caps and plan counters are neither read for watch's decisions nor changed; they expire with their windows, and an enforce copy later finds them as it left them;
  - an enforce plan used in watch is checked as enforce checks it, its `used` read as zero (§3.5);
  - pending holds stay pending; with no enforce copy left, no listener runs, and they expire at their deadline. Dead letters wait for an operator, and a watch copy refuses their actions (§3.6): settle them before switching, or from an enforce copy;
  - sessions carry on (§6): what watch learned stays for enforce within the session's life.

---

## 4. `_meta` (Q7; amendment A-1, reversing RA-11)

**Today** the gate never forwards the caller's `_meta` (RA-11; D-18-17): the wire handler doesn't pass it to `callTool` (`src/gate.ts:1370-1377`), and the backends send only MCPack's two keys (`src/backend.ts:24-38`, `:593-603`; `src/proxy.ts:323-326`; `docs/proxy.md:63`). `stripMcpackMeta` (`src/canonical.ts:455-468`) exists but nothing in `src/` calls it. Results pass back unchanged, `_meta` included (`checkedResult`, `src/backend.ts:295-297`). **From Phase 21** this section is the rule, in a new v1 §4.5. RA-11's own test (an agent's `mcpack/` keys never reach the upstream, ADR-003 line 315) still holds.

### 4.1 Where the caller's `_meta` enters [INTERNAL plumbing, behaviour as stated]

- **The wire handler** passes the request's `_meta` (`ctx.mcpReq._meta`) to `callTool` as a new internal option, `callerMeta`.
- **The internal operation ID is separate.** Today `callTool` reads `mcpack/operation-id` from `opts.meta` (`src/gate.ts:1280-1283`, `OPERATION_META_KEY` `:637`). It becomes its own internal option, `operationId?: string`, which only MCPack's code and tests set. Nothing read from `callerMeta` can set an operation ID, an idempotency key or an execution ID.
- **`call_tool`:** the outer request's `_meta` is the inner call's, judged by the resolved inner tool's rule.
- **The copy.** A `_meta` that isn't a plain object counts as none (one `dropped`). Otherwise its own enumerable keys are copied, in the order sent, into a null-prototype object; the raw scan has already refused duplicate keys, `__proto__`, `constructor`, `prototype` and depth over 64 in the whole message (stage 1).
- **The outgoing `_meta`** is built fresh, as a plain object: the caller keys that pass §4.2, then MCPack's own keys (`mcpack/idempotency-key`, `mcpack/execution-id`) last, so a caller key can never set one.

### 4.2 Which keys pass **[PUBLIC, STABLE]** behaviour

Each received key is judged once, in this order. The first rule that applies decides.

| # | Rule | Enforce | Watch |
|---|---|---|---|
| 1 | **Count:** past the first 32 keys, in the order sent | Dropped | Dropped |
| 2 | **Syntax:** not 1–64 bytes of ASCII `[A-Za-z0-9._/-]`. This removes every Unicode lookalike, zero-width and full-width form of a name below | Dropped | Dropped |
| 3 | **MCPack's family:** the name, lowercased, starts with `mcpack`, or a dot-separated label of its prefix (the part before the first `/`) is `mcpack` (`io.mcpack/x`, `mcpack.dev/x`) | Stripped | Stripped |
| 4 | **MCP-reserved:** a label of the prefix, lowercased, is `mcp` or `modelcontextprotocol` (`io.modelcontextprotocol/*`, `mcp/*`, `api.mcp.example/*`). The SDK 2.4.0 defines `io.modelcontextprotocol/` `protocolVersion`, `clientInfo`, `clientCapabilities`, `logLevel`, `related-task`, `serverInfo`, `subscriptionId` and `skills` (`@modelcontextprotocol/core` 2.4.0); each hop sets its own. Wider than the specification's reserved-prefix rule on purpose | Stripped | Stripped |
| 5 | **`progressToken`:** never forwarded as sent; the gate relays progress with its own token (§4.4). Not counted as dropped | Relayed | Relayed |
| 6 | **`traceparent`:** exactly `00-` + 32 lowercase hex digits, not all zero + `-` + 16 lowercase hex digits, not all zero + `-` + 2 lowercase hex digits (55 bytes) | Forwarded when valid, else dropped | Forwarded as sent; `wouldDrop` when invalid |
| 7 | **`tracestate`:** only beside a valid `traceparent`; a string of at most 512 bytes, at most 32 comma-separated members, each `key=value` by the Trace Context grammar (a key `[a-z][a-z0-9_*/-]{0,255}` or `[a-z0-9][a-z0-9_*/-]{0,240}@[a-z][a-z0-9_*/-]{0,13}`; a value of 1–256 printable ASCII characters other than `,` and `=`, not ending in a space), spaces and tabs allowed around commas | Forwarded when valid, else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 8 | **`baggage`** | Dropped, unless the tool's `meta` allow-list names it (§4.3) | Forwarded as sent; `wouldDrop` unless allowed |
| 9 | **Any other key** (an extension) | Forwarded only when the resolved tool's rule lists it in `meta` and its value passes the key's format; else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 10 | **Size:** keys that rules 6–9 would forward are added in the order sent while the canonical JSON of the forwarded caller part stays within 8 KiB; one that would pass it is dropped | Dropped | Dropped |

- **No `_meta` key changes a decision.** The pipeline reads only arguments (v1 §3.1). `_meta` is in neither the argument hash, the hold's content hash, the hold dedupe key (`src/holds/admit.ts:419-420`) nor the reconcile comparison (`src/pipeline/reserve.ts:1096`). `docs/contracts.md` says so, and that a key which changes what a tool does belongs in its arguments.
- **A roles-only deployment** has no rulebook, so no allow-list: rules 6 and 7 are all that is forwarded in enforce.
- **Limits** (not persisted; in a new constant `META_LIMITS` in `src/contracts.ts`, not exported): 32 keys, 64-byte names, 8 KiB forwarded.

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
  /** The key as sent: 1–64 bytes of [A-Za-z0-9._/-]; not one docs/contracts.md §4.5 always strips, nor `progressToken`, `traceparent` or `tracestate`. */
  readonly key: string;
  readonly type: 'string' | 'integer' | 'number' | 'boolean';
  /** 'string': a full-match pattern, under the rules of a target pattern (it never runs on more than 4 KiB). */
  readonly pattern?: string;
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

- **The format check** is at startup: unique keys; the key's syntax; not reserved; `pattern` compiles and only with `'string'`; `maxBytes` 1–1,024; bounds finite, `minimum ≤ maximum`, only with numbers. A violation is a startup error naming the tool and the key.
- **Values:** JSON scalars only in 2.0 (a closed object type may come in a minor release). A string value with a lone surrogate fails.
- **Sealed** with the rulebook in the manifest, so in the policy hash. A rulebook without `meta` hashes as before: the normaliser leaves the absent field out (tested, §6.6).
- **In watch,** the allow-list decides only what is recorded as `wouldDrop`.

### 4.4 The progress relay **[PUBLIC, STABLE]** behaviour

- **When:** a live call, direct or through `call_tool`, that is dispatched, whose request `_meta.progressToken` is a string or an integer, in either mode.
- **Its own token per call.** Wrap and proxy mode pass `onprogress` to the inner client's `callTool`; the SDK client then sends its own token, the inner request's message ID (`@modelcontextprotocol/client` 2.4.0, `dist/src-CeKsbNLO.mjs:6188-6194`). The caller's token never reaches the upstream, and two callers on one shared upstream connection can't collide on a token.
- **Mapped back.** Each relay is a closure over the originating request's own `ctx.mcpReq.notify` (`@modelcontextprotocol/server` 2.4.0, `dist/src-DdvbAHrR.mjs:6521-6540`, sent with `relatedRequestId`) and the caller's token, unchanged in type and value (a string stays a string; 0 stays 0). No table maps tokens across requests, connections or copies.
- **Lifetime:** from dispatch until the call settles (its result, the handler timeout, an abort, the caller's cancellation, the connection's close). Then the closure is released, and later notifications are dropped. A late result relays nothing.
- **Bounds:** `progress` and `total` finite and at least 0, `progress` above the last relayed value; at most 10 a second (a burst of 10) and 1,000 per call. **`message` is dropped in 2.0:** it is upstream text no response hook screened (open item 5). The notification's own `_meta` is dropped. A send that fails (a closed stream; an HTTP client that took a plain JSON response, with no event stream to carry it) is dropped quietly.
- **Not relayed:** runs on approval and re-dispatches (no live request, `src/types.ts:406-412`), held calls, check-backs, refused calls.
- **Build mode:** `ctx.reportProgress` (§4.8).
- **No evidence** per notification.

### 4.5 Evidence: `CallerEvidenceRecord.meta` **[PUBLIC, STABLE]** (A-1)

```ts
/**
 * What a caller record says about the request's `_meta` (docs/contracts.md §4.5), as the evidence profile allows:
 * absent under 'minimal', and when the request had no `_meta` or an empty one.
 *
 * @since v2.0 (Phase 21)
 */
export interface MetaEvidence {
  /** The names received that pass docs/contracts.md §4.5's key syntax, sorted, at most 16; `truncated` when there were more. */
  readonly received: readonly string[];
  /** Received keys the gate didn't forward: past the count, invalid, stripped, not allowed, over the size, or on a decision that forwards nothing (a hold, a refusal). A relayed progress token isn't counted. */
  readonly dropped: number;
  /** Watch mode: names the gate forwarded that enforce mode would have dropped, sorted, at most 16. */
  readonly wouldDrop?: readonly string[];
  /** Keyed hash (content key, label `mcpack-meta-v1`) of the canonical JSON of the caller keys the gate forwarded; null when it forwarded none. */
  readonly hash: KeyedDigest | null;
  /** 'raw' profile only: the forwarded values (docs/contracts.md §4.5): a name that looks like a credential gives its value's TruncatedFact; at most 1 KiB as canonical JSON. */
  readonly values?: Readonly<Record<string, unknown>>;
  /** True when `received`, `wouldDrop` or `values` was cut to fit. */
  readonly truncated?: true;
}

// CallerEvidenceRecord gains:
  /** The request's `_meta` as the gate judged it (docs/contracts.md §4.5): on `authorized`, `held` and `denied` records of a parsed request. */
  readonly meta?: MetaEvidence;
```

**Per profile** (the board's Q7 answer):

| Profile | `meta` |
|---|---|
| `minimal` | Absent |
| `facts` (default) | `received`, `dropped`, `wouldDrop` (watch), `hash` |
| `raw` | The same, plus `values` |

- **Where:** the `authorized` record of a live call (direct, `call_tool`, watch); the `held` record (`hash` null, every received key counted in `dropped`: a hold forwards nothing, and its run never does, §4.6); a `denied` record whose request was parsed (stage 2 on; `hash` null). Never on a raw-scan refusal (`tool: null`), `completed`, `uncertain`, a run's records, `plan` records, `approval` or gate records.
- **Credentials under `raw`:** a forwarded key whose lowercased name contains `auth`, `token`, `secret`, `passw`, `cookie`, `credential`, `session`, `signature`, `apikey`, `api-key` or `api_key` has its value replaced by its `TruncatedFact` (`{ truncated: true, hash, bytes }`, the content key; v1 §9.1).
- **Caps within the 16 KiB record:** the field is at most 4 KiB as the writer measures it (`metaEvidenceBytes: 4096`, a new `PERSISTED_LIMITS` key): `received` at most 16 names of 64 bytes (about 1,100 bytes as JSON), `wouldDrop` the same, `hash` about 120 bytes, `values` at most 1 KiB. Fitting order: `values` first (the largest values become `TruncatedFact`s, then the field is left out), then `wouldDrop` and `received` are cut from the end; each cut sets `truncated`. The worst `authorized` record under `facts` is about 13.5 KiB with the field at its cap and the longest delegation chain (§10.1); under `raw`, the arguments take the rest, and a watch record that still doesn't fit is written without `args` and `values` (§3.7).
- **Hold admission** also measures the `held` record with its `meta`, beside the worst `authorized` record and the hold record it measures today (`src/holds/admit.ts:409-412`, `:528`), so the writer never refuses it.
- **Tag checks.** `evidenceTags` (`src/journal/chain.ts:262-285`) adds `meta.hash` and every `TruncatedFact` hash in `meta.values` under the content key, so a key or hash switch is checked on them as on `argHash` (R-19).
- **Readers** ignore the field until they use it.

### 4.6 Held calls never replay the caller's `_meta`

The sealed request holds the tool, the arguments, the principal and MCPack's own material, never `_meta`. A run on approval and a re-dispatch send only `mcpack/idempotency-key` and `mcpack/execution-id` (`src/backend.ts:593-603`): no caller key, no trace key, no progress relay. Unchanged from today, now stated.

### 4.7 The result's `_meta` **[PUBLIC, STABLE]** behaviour

- **What passes back:** the upstream's (or handler's) result `_meta`, in both modes, minus:
  - keys that fail §4.2's syntax (so a lookalike of a removed key can't pass);
  - MCPack's family (rule 3);
  - MCP-reserved keys (rule 4): the upstream hop's own `io.modelcontextprotocol/serverInfo`, `related-task` and the rest; the SDK sets the outer hop's own;
  - **host-action keys:** a key whose last `/`-separated segment, lowercased, is `www_authenticate` or `www-authenticate`. Some hosts start an authorization flow on `mcp/www_authenticate` (which rule 4 also removes); this covers the forms outside `mcp/`. The list is [DOCUMENTED] and only grows.
- **Where:** the result's own `_meta` and each content part's `_meta` (an embedded resource's included). `structuredContent` is the tool's data and is untouched.
- **When:** once, as the call settles, before the result is kept (a reconcile's kept result, a held call's sealed result for its check-back), projected for the response hook (§5.2) or answered. In all three modes.
- **MCPack adds nothing** to a result's `_meta`, and records nothing about it.
- **Not a screen:** a tool can still put any value in its text. Removing a key stops only a host's action on it.

### 4.8 Build mode **[PUBLIC, STABLE]** (A-1)

`MCPackHandlerContext` (`src/types.ts:416-463`) gains two optional members; its comment's "gets no `_meta` of the original request" stays true for runs on approval.

```ts
  /**
   * The caller's `_meta` keys this call passes on (docs/contracts.md §4.5): in enforce mode the valid trace keys and
   * the tool's allow-list; in watch mode every key the gate doesn't always strip. Frozen; absent when there are none,
   * and on a run on approval.
   *
   * @since v2.0 (Phase 21)
   */
  readonly meta?: Readonly<Record<string, unknown>>;
  /**
   * Present on a live call whose caller asked for progress: tells the caller (docs/contracts.md §4.5). A value that
   * isn't finite, is negative or doesn't increase is dropped, as is a call past the rate limit. Never throws.
   *
   * @since v2.0 (Phase 21)
   */
  readonly reportProgress?: (progress: number, total?: number) => void;
```

### 4.9 What "byte-identical to a gate-off run" covers (SC1; Q7)

**The claim:** for a request a watch copy forwards, the upstream receives what it would have received from the same client with the gate off, compared at the upstream as the counting upstream's ledger records `params` (`examples/e2e/counting-upstream.mjs:103-117`), in this exact scope:
- **`params.name`:** equal.
- **`params.arguments`:** `JSON.stringify` equal, key order included, when the request carries no reserved argument (`plan_handle`, `hold_id`), which the gate removes. The SDK on each side parses what it receives, so the comparison is of parsed JSON: `-0` and `0`, integers past 2^53 and escape spelling come out the same on both sides.
- **`params._meta`:** equal **after removing**, on both sides, `progressToken` (the gate relays with its own, §4.4) and the keys rules 1–4 drop or strip (the count, the syntax, MCPack's family, MCP-reserved keys, which include the SDK's own per-request envelope keys on the 2026-07-28 era).
- **Not covered:** the JSON-RPC `id`, whitespace and the wire's escape spelling, the transport's framing, and anything the upstream's SDK adds.

**The tests,** kept apart from the verdict tests (SC1):
- **WT-bytes (the example):** the example's agent script runs twice against the counting upstream, once directly and once through a watch gate (proxy mode, stdio), with every request carrying a `_meta` of an extension key, a valid `traceparent` and `tracestate`, and `baggage`; and one request also carrying reserved keys (`mcpack/execution-id`, `io.modelcontextprotocol/related-task`). The ledgers are compared line by line in the scope above; the reserved-key request shows the documented difference and nothing else.
- **WT-ordered:** arguments whose canonical order differs from the order sent (nested objects, a target that `onVariant: 'forward'` would canonicalise): equal in watch, and different in enforce (canonical), so the test can tell the two paths apart.
- **WT-seeded:** 10,000 seeded calls (`seeded()`, `src/conformance/seeded.ts:33`) through wrap mode and build mode into an echo upstream and an echo handler, with generated key orders, nesting, text outside the BMP, large integers and `_meta`; compared in the same scope, with the gate and without it.
- **The verdict tests** (WT-verdicts) are §14.2's.

### 4.10 Tests (MT)

| ID | Asserts |
|---|---|
| MT-1 | Every rule of §4.2's table, in both modes, including each lookalike class (Unicode confusables, zero-width, full-width `／`, upper case `MCPack/`, `io.mcpack/`, `mcpack.dev/`, `mcpack-idempotency-key`) and every SDK 2.4.0 reserved key |
| MT-2 | An agent's `mcpack/operation-id`, `mcpack/idempotency-key` and `mcpack/execution-id` reach no upstream, set no handler-context field, and start no reconcile (RA-11 unchanged; `callerMeta` is never read for an operation ID) |
| MT-3 | `traceparent` and `tracestate` vectors (valid; uppercase hex; all-zero IDs; version `ff`; 54 and 56 bytes; 33 members; a 513-byte state; a state without a valid parent) |
| MT-4 | The allow-list: forwarded when the value passes, dropped when it fails each format rule, a startup error for each malformed rule; an unlabelled rulebook's policy hash unchanged |
| MT-5 | The progress relay: two callers with the same token on one proxy upstream each get only their own call's progress; type and value kept (string, 0); dropped after settlement, abort and cancellation; the rate and count limits; no relay for a run on approval or a held call; `message` dropped |
| MT-6 | Evidence per profile; the 4 KiB fitting and `truncated`; credential redaction under `raw`; `evidenceTags` covers `meta.hash`; a held record near the 16 KiB limit with `meta` admitted or refused at admission, never at the writer |
| MT-7 | Result `_meta`: each removed class, in the result's own `_meta` and a content part's; kept results and check-back results filtered; build, wrap and proxy |
| MT-8 | Held calls: the run's upstream request has only MCPack's two keys, whatever the held request carried |
| MT-9 | Both protocol eras over stdio, and HTTP; direct and `call_tool` |

The board's live test of this design, after the phases: §14.1.

---

## 5. The response hook (Q8; v1 §0.4 item 1)

**Today:** `evaluateResponse?(ctx: CallContext & { readonly result: unknown }, signal)` is declared and marked provisional (`src/contracts.ts:282-288`); nothing calls it (`runEngine` runs `evaluateCall` and `evaluatePlan` only, `src/engine/risk-engine.ts:337-369`).

### 5.1 The types **[PUBLIC, STABLE]** (in `src/contracts.ts`; v1 §3.5)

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
  /** Its size in bytes: text as UTF-8; base64 data (an image, audio, an embedded blob) as decoded bytes; 0 for a link or an unknown type. */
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
  /** True when anything was cut or left out. */
  readonly truncated: boolean;
  /** Every part's `bytes`, past the 64th included, plus the UTF-8 bytes of `structuredContent` as JSON. */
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

// RiskEngine (src/contracts.ts:277-289), its last member replaced:
  /**
   * Optional. Screens a tool's result after the tool answered (docs/contracts.md §3.5): at most 1,000 ms, never
   * blocking the result; its scores raise the session's drift and never lower it.
   *
   * @since v2.0 (Phase 21)
   */
  evaluateResponse?(ctx: ResponseContext, signal: AbortSignal): ResponseOutput | Promise<ResponseOutput>;
```

**What changes from the provisional signature:** the raw `result: unknown` goes; the context gains `response` (the projection) and, through `CallContext.session` (§6.1), the session; the output type is named. A detector may call an outside service, and a result may hold personal data: the contract hands out a bounded copy only.

### 5.2 The projection's caps **[PUBLIC, STABLE]**

The caps are in a new constant `RESPONSE_LIMITS` in `src/contracts.ts` (not exported, like `PERSISTED_LIMITS`; its values are part of the contract):

| Limit | Value | Over it |
|---|---|---|
| Parts | 64 | Later parts are counted in `partCount` and `totalBytes`, not projected |
| Text per part | 8,192 UTF-8 bytes | Cut at a code point (a surrogate pair stays whole); `truncated` |
| URI | 1,024 bytes | Left out; `truncated` |
| MIME type | 128 bytes | Left out |
| Structured depth | 8 | A value deeper is left out; `truncated` |
| Structured values | 4,096 visited (objects, arrays and scalars) | The rest left out; `truncated` |
| Structured strings, keys | 8,192 and 1,024 bytes | A string cut; a key left out with its value |
| Total | 65,536 bytes: projected texts, URIs, and the JSON of `structured` and `meta` | Parts in order, then `structured`, then `meta`; what doesn't fit is left out; `truncated` |

- **Lone surrogates** in any string become U+FFFD, so detectors and canonical JSON never see one.
- **Built once per result,** deep-frozen, shared by the response hook and the flow extractor (§7), after the result's `_meta` is filtered (§4.7).
- **Built only when needed:** the configured risk engine has `evaluateResponse`, or fingerprints are on (§7.4). Otherwise it costs nothing.
- **A synchronous detector can't be interrupted** by the timer (§5.3); the caps bound its input, and the 64 KiB is the most it ever reads.

### 5.3 The runner, its bound and its failures

`runResponseEngine`, the sibling of `runEngine` (`src/engine/risk-engine.ts:337-369`): the same timer, abort and read-once output check.

- **Bound: 1,000 ms** (`RESPONSE_TIMEOUT_MS`; not configurable in 2.0). At the limit core aborts `signal` and ignores any later answer.
- **Well-formed output** (read once, as v1 §3.3 rule 4):
  - `scores`: an object of finite numbers **at least 0**, keyed by strings of 1–64 UTF-8 bytes with no lone surrogate. A negative score is malformed (`readEngineOutput` accepts any finite number today, `risk-engine.ts:225`; for `evaluateCall` that stays so, v1 §3.3 rule 4 being unchanged);
  - `rulesFired`: as rule 4 (IDs not reserved, severity, `detail` at most 1,024 bytes);
  - `outcome` and `hold` absent: present, the output is malformed. Other members are ignored.
- **Caps:** as rule 6: the first 16 rules (critical first), the first 16 scores in sorted key order, and the same truncation line.
- **Failure never blocks:**

  | What happened | The result | Scores | The session (§6.2) | The record's rule |
  |---|---|---|---|---|
  | Timed out | Returned as the tool sent it | None applied | `response_timeout` + 1 | `response.timeout` |
  | Threw, rejected, malformed | The same | None applied | `response_error` + 1 | `response.error` |
  | Skipped (a watch call that failed strict parsing, §3.4) | The same | — | `response_skipped` + 1 | `response.skipped` |

- **`detail`** is dropped, as for `evaluateCall` (v1 §3.3 rule 9).
- **The result is never changed or held back** by the hook.

### 5.4 Where it runs: each real result once (Q8)

| Path | Screened | Where (today's code) |
|---|---|---|
| A direct call through the unreserved path (no rulebook entry; every call in watch) | Yes | `authorizeUnreserved`'s settlement, `src/pipeline/reserve.ts:916-922` |
| A direct reserved call answered on time | Yes | `settleOne`, `reserve.ts:841-855` |
| A direct reserved call answered after its handler timeout (`late`) | Yes; the caller already had the uncertain answer | `reserve.ts:822-835` |
| A run on approval, and a dead letter's re-dispatch | Yes | `src/approvals/run.ts:458-482` |
| A tool result after `uncertain` or after an operator's settlement (v1 §6.3) | Yes, once: each execution gets one result | `src/holds/hold-store.ts:826-908` |
| A build-mode handler's own throw | Yes: it is the tool's answer, `isError` | `src/backend.ts:381-400` |
| A reconcile's replay of a kept result (`quota.reconciled`) | **No**: not a new result | `src/pipeline/stages.ts:591-593` |
| A check-back answered with a stored result | **No** | stage 3 |
| MCPack's own no-answer failures (`isNoAnswer`), its fixed texts (`QUOTA_TEXTS`), refusals | **No**: not results, and never counted as unscreened | `src/backend.ts:247-273` |

- **Exactly once:** screening runs at the one settlement of each dispatch (`settleOne` is serialised per call, `reserve.ts:884-890`; a late result settles once; §6.3's late results once per execution). A test counts `evaluateResponse` calls per real result on every path: one.
- **The context:** the call's own stage-7 context (for a run, its check-7 context, `run.ts:364-377`), with `session` read fresh when the result is screened. A late result is screened in the process that dispatched it, with the context kept beside the dispatch.

### 5.5 Evidence of a screened result

- **The record that settles the result** (`completed`; for a run's tool error on a tool with side effects, `uncertain`) carries:
  - `scores`: the response's, after the check and caps (§5.3);
  - the response's rule IDs, after the settlement's own (`quota.completed`, `hold.completed`, …), then `response.*` and `flow.*` (§10.3); the record keeps the first 16;
  - `toolError: true` on `completed` when `isError` was true (§10.2).
- **No new phase:** the response rides the settlement's record (Q8 (a)'s evidence form, with the board's 1 s bound).

### 5.6 Session changes are durable, and merge

- The response's session changes (§6: scores by maximum, unscreened counts, fingerprints) **ride the settlement's batch, which is then durable** (today the unreserved `completed` is written with `durable: false`, `reserve.ts:918`, and the reserved settlement passes `durable` false to `update`, `reserve.ts:700`, `:834`, `:851`). The result is returned once that batch is on disk.
- **A version conflict** on the session record (another response, another copy) re-reads it and merges (§6.5), within the settlement's existing compare-and-set attempts.
- **A batch that can't be written** (D9, contention past the attempts): the result is returned all the same, the change is lost, `metrics().responses.sessionCommitFailures` counts it, and an operator line [DOCUMENTED] at most once a minute says `MCPack: a session change couldn't be written (<cause>); the tool's result was returned, and the change was lost.`
- **A late result binds to its own session:** its changes apply only to the session the call was decided in (the same `startedAt`); if that session has ended (§6.4), they are dropped, and the record still carries the scores and rules.

### 5.7 Cost

- **Nothing configured** (no `evaluateResponse`, no fingerprints): no projection, no session read, no durable settlement. Zero.
- **Configured:** a projection (bounded), the hook (at most 1 s, concurrently with the extractor), one durable batch per call that changed a session. The judged latency run at close (D-21-20) measures it; Phase 22's items 2 and 3 are the answer if the margin erodes.

### 5.8 The `responses` metric **[PUBLIC, STABLE]** (A-5)

```ts
/** The response hook and cross-tool fingerprints (docs/contracts.md §3.5–§3.7); null when neither is configured. Counts since this copy started. */
readonly responses: null | {
  /** Results screened: given to evaluateResponse or fingerprinted. */
  readonly screened: number;
  /** Results that added to a session's unscreened counts. */
  readonly unscreened: number;
  /** The hook's and the extractor's time per result, together; p99 over the last 1,024. */
  readonly screenP99Ms: number;
  /** Session changes that couldn't be written (§5.6). */
  readonly sessionCommitFailures: number;
  /** Calls whose outgoing values matched an earlier result's fingerprints (§7.5). */
  readonly flowMatches: number;
};
```

### 5.9 Tests (RH)

| ID | Asserts |
|---|---|
| RH-1 | The projection's every cap: 65 parts, an 8,193-byte text, a pair straddling the cut, lone surrogates, base64 sizes with and without padding, a resource, a resource link, an unknown type, depth 9, 4,097 values, a 64 KiB total crossed mid-part; `truncated` and `totalBytes` |
| RH-2 | The raw result never reaches an engine: the context has `response` and no `result`; the projection is frozen |
| RH-3 | A hook that sleeps 2 s, throws, rejects, returns a negative, `NaN` or infinite score, an `outcome`, a reserved rule ID: the result returns unchanged within about 1 s plus the batch, the record has `response.timeout` or `response.error`, the session one count more |
| RH-4 | Exactly once on each row of §5.4, including the "No" rows |
| RH-5 | Scores only raise drift: lower and absent names leave it; a crash after the result returned keeps the change (durable) |
| RH-6 | Zero cost: with nothing configured, no projection is built and no session key is read (a counting store) |
| RH-7 | A late result after its session ended changes nothing in the new session |

---

## 6. Sessions, reach and data classes (Q9; v1 §0.4 item 1)

**Today** there is no session state, reach, drift or data class (`21-RESEARCH.md` §4.1).

### 6.1 `CallContext.session` **[PUBLIC, STABLE]** (in `src/contracts.ts`; v1 §3.6)

```ts
/**
 * Why a result in a session wasn't fully screened (docs/contracts.md §3.6). Counts only rise within a session.
 *
 * @since v2.0 (Phase 21)
 */
export type UnscreenedReason =
  | 'response_timeout'   // evaluateResponse didn't answer within 1,000 ms
  | 'response_error'     // it threw, rejected or returned malformed output
  | 'response_skipped'   // watch mode: the call's arguments failed strict parsing, so there was no context to give it
  | 'flow_error'         // the flow extractor threw, rejected, timed out or returned malformed output
  | 'flow_dropped'       // fingerprints were dropped: the projection was cut, a result gave more than 256 values, or their key is gone
  | 'flow_full';         // the session's fingerprint ledger is full: later fingerprints are dropped

/**
 * Earlier results whose fingerprints this call's outgoing values match (docs/contracts.md §3.7), one entry per
 * producing tool.
 *
 * @since v2.0 (Phase 21)
 */
export interface FlowMatch {
  readonly fromTool: string;
  /** The producing tool's data classes when its result was fingerprinted. */
  readonly classes: readonly string[];
  /** How many of this call's outgoing values matched that tool's fingerprints. */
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
  /** True once a score name couldn't be added (16 names, or the record's size). */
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
  /** This call's matches; empty when it matched nothing or fingerprints are off. At most 64 entries. */
  readonly flow: readonly FlowMatch[];
  /** When the session started, gate time in whole ms. */
  readonly startedAt: number;
}

// CallContext (src/contracts.ts:224-240) gains:
  /** The caller's session (docs/contracts.md §3.6); absent when nothing in the deployment uses sessions. */
  readonly session?: SessionView;
```

- **Sessions are on** when the rulebook uses `dataClasses`, a session condition or a `flow` rule; the configured risk engine has `evaluateResponse`; or `config.flowDetector` is set (§7). Otherwise `session` is absent, and nothing is read or written: zero cost.
- **Keyed on `userKey`, the person** (Q9; v1 §2: "a new clientId resets nothing"): the state key is `session/<person digest>`, the digest the admission records already use (`userAdmissionKeyOf`, `src/plans/plan-store.ts:365-378`), under the content key.
- **The view** is built from the record read for this call (`fresh`), and `flow` from this call's outgoing values (§7.5). It is deep-frozen, as the whole context.
- `PlanContext` gains no session in 2.0: a plan is a declaration, not data flow.

### 6.2 The record, its caps and the sticky full flags [record INTERNAL; caps PUBLIC, STABLE]

The stored record (`session/<person digest>`, [INTERNAL]):

```
{ v: 0, startedAt, touchedAt,
  drift: { <name>: <number ≥ 0> },  driftFull,
  tools: [<name>],                   toolsFull,
  classes: [<label>],                classesFull,
  unscreened: { <reason>: <count> },
  ledger: { pages: 0–8, fingerprints: 0–4096, keyIds: [<content key ID>] } }
```

- **Caps:** drift uses `PERSISTED_LIMITS.scores` (16); `PERSISTED_LIMITS` gains `sessionTools: 64`, `sessionDataClasses: 32`, `dataClassBytes: 64`, `toolDataClasses: 8`, `flowFingerprints: 4096`, `sessionRecordBytes: 15360` and `metaEvidenceBytes: 4096` (§4.5).
- **One record, within 16 KiB:** the worst case is about 12.6 KiB: 16 scores (about 1,470 bytes), 64 tool names of 128 bytes (8,384), 32 labels of 64 bytes (2,144), six counts (about 180), the rest (about 250), the key (about 145). Names whose JSON escaping makes them longer are covered by a byte cap: **nothing is added that would take the record, as the writer measures it, past 15 KiB**.
- **Nothing is evicted at a cap** (Q11): a name that doesn't fit, by count or by bytes, isn't added, and the set's full flag becomes `true` and stays so until the session ends. A full set only tightens: a session condition on it holds (§6.7), and an engine should read a full flag as "possibly anything".
- **Negative scores are refused** (§5.3), so a stored score is at least 0 and only rises.
- **The fingerprint ledger** is paged in other keys (§7.4); the session record counts its pages.

### 6.3 When a session changes

| Event | Change | Batch |
|---|---|---|
| A call dispatched: stage 9's reservation; the unreserved path's `authorized` commit (every watch call, and an enforce call of a tool without a rulebook entry); a run on approval's start batch | The tool and its data classes join reach; `touchedAt` moves to now if it is more than 1 hour old | That batch, which already expects the version read for stage 7 (§6.5) |
| A result screened (§5.4) | Drift by maximum; unscreened counts; fingerprints | The settlement's batch, then durable (§5.6) |
| A call-side extraction failure (§7.3) | `flow_error` + 1 | The call's decision batch |

- **Written only when something changes.** A repeat call of a reached tool costs a read; activity still moves `touchedAt`, at most once an hour, so a busy session never expires (Q9: "activity persisted").
- **A refusal doesn't touch the session:** nothing reached the tool.

### 6.4 The end of a session: 24 hours idle, no reset

- A session whose `touchedAt` is 24 hours (86,400,000 ms) or more behind the gate's time has **ended**. The next call reads it as empty and the next write starts a fresh one (`startedAt` now; the version keeps rising).
- **Gate time** (whole ms, never below the high-water mark, shared by copies; D-18-51), never `Date.now()`: the board's WSL2 clock steps back about 2.6 s every 32 s.
- **The sweep** deletes ended sessions and their ledger pages, a bounded number per sweep.
- **Not configurable in 2.0**, and **no operator reset** (Q9): a reset would be a way to lower a score. The end of a session is the only way it shrinks.

### 6.5 Concurrent updates, key switches, compaction (not covered, item 6)

- **Merging.** Every session write is a compare-and-set on the record's version. On a conflict the writer re-reads (`fresh`) and applies its own change again: scores by maximum, sets by union (within the caps; a name that no longer fits sets the flag), counts by adding its own increment, `touchedAt` by maximum, fingerprints appended to the last page. The response hook runs outside the person's turn (D-18-46), so this is what keeps two responses from losing each other's change.
- **Decisions on a fresh session.** When sessions are on, stage 9's batch (on the unreserved path, the `authorized` batch) expects the version read for stage 7, so a call decided on a session that changed meanwhile runs stages 6 to 9 again (`MAX_RESERVE_ATTEMPTS`, `stages.ts:830`), as any reservation conflict does.
- **Key switches.** `session/` and `flow/` keys name a keyed digest, so they join the carried state of a content-key switch (`src/journal/switch.ts:357-364`, beside `rolling/`, `usage/`, `admission/`) and the state-tag prefixes (`WINDOW_PREFIXES`, `src/journal/compaction.ts:318`); reads go through the older keys, as usage reads do (`olderKeys`, `src/pipeline/reserve.ts:660-669`). Fingerprints: §7.4.
- **Compaction, reopen and catch-up** keep sessions as they keep any live key: the snapshot restates them, recovery restores them, and another copy's writes arrive by catch-up.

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
    /** True when a result in the session went unscreened: 'response' (response_*), 'flow' (flow_*), or 'any'. */
    | { readonly unscreened: 'any' | 'response' | 'flow' };
}

// ToolRule.denyIf and HoldRule.when become:
  readonly denyIf?: readonly (Condition | SessionCondition)[];
  readonly when?: readonly (Condition | SessionCondition)[];
```

- **Startup checks:** `reached` names a label some tool rule declares (a typo would never fire); `reachedTool` names a served tool; IDs unique per tool and under v1 §3.4's reserved-prefix rule; at most 16 conditions per list, as today.
- **The built-in rule engine** evaluates them from `ctx.session`: a `denyIf` hit is `critical`, a `hold.when` hit `high`, as for argument conditions (`src/engine/rule-engine.ts:91-101`). Deterministic: the context is the only input.
- **Sealed** with the rulebook; a rulebook without them hashes as before.

### 6.8 The approval re-check (Q9; A-6)

- **The current session, with its version.** A run on approval's check 7 (`src/approvals/run.ts:364-394`) reads the session fresh and builds `session` (flow matches included) from it; the start batch expects that version and writes the run's reach. A version conflict runs the checks again, through the start batch's existing retry.
- **Every holding engine.** Today stage 7 keeps the first engine's hold (`held ??= decision`, `src/pipeline/stages.ts:770`; `run.ts:384`), and FU-13 compares only that engine's rules with the recorded ones (`run.ts:386-393`). From Phase 21:
  - stage 7's hold is the **union** of the rule IDs of every engine that held, in firing order, with the approver role of the first that held; `holdRules` (`src/holds/admit.ts:423`) records that union;
  - the re-check compares the same union and role with the recorded hold. A second engine that now holds for a new reason ends the hold `rules.other_hold`.
- **Stricter only.** Drift and reach only rise, so a re-check can only get stricter: an approved hold can end `rules.deny` or `rules.other_hold` because the session went bad after it was held. This fails closed and is documented (Q9 (a), not (c)).
- **A session that ended** while the hold waited (24 hours idle) is re-checked fresh: §6.4's one way a session shrinks.

### 6.9 Swarms and person resolvers (Q9) — docs

`docs/sessions.md` (new) says, for deployments where several agents work together:
- **One verified identity per agent,** so each agent has its own role (role mapping reads the principal, its `clientId` included).
- **Sessions and per-person caps key on `userKey`.** Give the agents of one job, or of one owner, the same `userKey` with a person resolver (`PersonResolver`, v1 §2; the issuer's configured person claim), so what one agent read and another sends out is one session.
- **Agents with different `userKey`s are different sessions:** a copy between them isn't seen. That is the gap the cross-agent tests show (§7.10, XA-3).
- **Never give an agent an approver token** (the approver audience, v1 §7).
- **On stdio,** a copy serves one static principal, so everything over one connection is one session.

### 6.10 Tests (SS)

| ID | Asserts |
|---|---|
| SS-1 | Keyed on `userKey`: two clients (two `quotaKey`s) of one person share a session; two persons don't |
| SS-2 | Each cap, by count and by bytes, sets its flag; nothing evicted; the flag stays; a session condition on a full set holds |
| SS-3 | 24 hours idle ends a session, measured on the gate clock (a seam steps `Date.now` back and forward); `touchedAt` refreshed hourly keeps a busy one; no API resets one |
| SS-4 | Two copies (`test:multi`), concurrent responses and calls of one person: no change lost (an independent model) |
| SS-5 | Reopen, compaction, and a content-key switch keep sessions and pages; another copy's catch-up sees them |
| SS-6 | The approval re-check: a session gone bad after the hold ends it `rules.deny` or `rules.other_hold`; a second engine's new hold ends it; a version conflict re-checks |
| SS-7 | An unlabelled rulebook's policy hash is byte-identical to Phase 20's; each new rulebook field changes it |
| SS-8 | Session conditions in `denyIf` and `hold.when`, each kind, each startup error |

---

## 7. Cross-tool rules and `FlowDetector` (Q10; v1 §0.4 item 4)

"A mechanism for rules about data copied from one tool's result into another tool's arguments; specific detectors are adapters" (REQ-v2-cross-tool-rules). Core keeps keyed fingerprints of result values per session; a `FlowDetector` decides what a value is, the same way on both sides; rules on the receiving tool decide what a match means.

### 7.1 The adapter **[PUBLIC, STABLE]** (in `src/contracts.ts`; v1 §3.7)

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
  /** 1–64 bytes; with `version`, in the configuration fingerprint and the manifest's hook versions. */
  readonly name: string;
  readonly version: string;
  /** The values in `input`: each a string of 8–1,024 UTF-8 bytes with no lone surrogate. At most 1,000 ms. */
  extract(input: FlowInput, signal: AbortSignal): readonly string[] | Promise<readonly string[]>;
}
```

- **Configured** as `config.flowDetector` [PUBLIC, STABLE] (a new key of the shared configuration). Without one, core's default extractor (§7.2) runs whenever fingerprints are on.
- **Fingerprints are on** when the rulebook has a `flow` rule, or `config.flowDetector` is set.
- **Its rules,** as an engine's (v1 §3.3 rules 1–3): deterministic, the input read-only and deep-frozen, no wall clock, no state between calls that changes an answer.

### 7.2 The default extractor (`mcpack-tokens`, version `1`) **[PUBLIC, STABLE]** behaviour

- **Strings it reads:** result side, each projected text and URI, and every string in `structured` and `meta`; call side, every string in the arguments and the forwarded `_meta` values. **Numbers:** a safe integer of 8 digits or more, as its decimal text.
- **Values:** each string, whole, and each token of it: the string split at white space and at `"` `'` `` ` `` `<` `>` `(` `)` `[` `]` `{` `}` `,` `;` `|`, each token then without leading and trailing `.` `:` `!` `?`.
- **Kept** when 8–256 UTF-8 bytes long **and** holding an ASCII digit or one of `@` `_` `/` `:` `=` `+` `#`: identifiers, addresses, keys and links, not plain words. Exactly as written: no case folding, no normalisation.
- **Vectors:**

  | Input | Values |
  |---|---|
  | `Contact alice@example.com for refunds.` | `alice@example.com`; the whole string (it has `@`) |
  | structured `{ "iban": "DE89370400440532013000" }` | `DE89370400440532013000` |
  | structured `{ "card": 4111111111111111 }` | `4111111111111111` |
  | `Transfer complete` | none (no digit or mark) |
  | `id=7` | none (under 8 bytes) |
  | `https://files.example/r/8842?x=1` | the URL (one token) |

### 7.3 Symmetric extraction, its bound and its failures

- **The same function on both sides** (Q10): the detector's `extract` (or the default) on a result's projection, and on a call's outgoing arguments plus forwarded `_meta`. So a value isolated in a result's text is found inside a longer argument string too (the default's tokens; a detector's own rule).
- **Bound:** 1,000 ms each, as the response hook (§5.3), with the same abort; result side concurrently with the hook.
- **Output check:** an array of strings of 8–1,024 UTF-8 bytes with no lone surrogate; the first 256 distinct are kept. Anything else is malformed.
- **Failures:**

  | What | Result side | Call side |
  |---|---|---|
  | Timeout, throw, reject, malformed | No fingerprints from this result; `flow_error` + 1; rule `flow.error` on the settling record | No matches for this call (`session.flow` empty), and `flow_error` + 1 visible to this very call's stage 7, so `{ session: { unscreened: 'flow' } }` acts on it; rule `flow.error` on the decision record |
  | More than 256 values | The first 256 kept; `flow_dropped` + 1; rule `flow.dropped` | The first 256 matched; nothing marked (the call's own values) |
  | A projection cut (`truncated`) | Values beyond the cut never seen: `flow_dropped` + 1; rule `flow.dropped` | — |

### 7.4 Fingerprints and the paged ledger [ledger INTERNAL; bounds PUBLIC, STABLE]

- **A fingerprint** is the first 16 bytes of HMAC-SHA384 under the content key, over the label `mcpack-flow-v1`, a zero byte, and the value's UTF-8, in base64url (22 characters). Never a raw value; domain-separated from every other keyed hash.
- **Where:** pages `flow/<person digest>/<n>`, `n` from 0 to 7, beside the session record: `{ v: 0, keyId, groups: [{ tool, classes, fps: [<22 characters>] }] }`, one group per fingerprinted result, each page at most 15 KiB as the writer measures it (about 500 fingerprints with their groups).
- **Bounds:** 256 fingerprints per result; 4,096 per session (`flowFingerprints`); 8 pages.
- **Appending:** a result's fingerprints go to the last page, or a new one; in the settlement's batch (§5.6), with the session record's `ledger` count updated in the same batch, so the record's version covers the pages too (§6.8's re-check).
- **Full:** once 4,096 fingerprints or 8 pages are used, later fingerprints are dropped, `flow_full` is counted once per dropped result, and nothing is evicted: older evidence of reach stays matchable.
- **Key switches:** each page names its content key ID. Matching fingerprints a call's values under every key ID the ledger holds that is still loaded. Pages under a key no longer loaded are dropped at the next write, counted as `flow_dropped`.
- **Ended sessions:** the sweep deletes their pages (§6.4).

### 7.5 Matches: `ctx.session.flow`

- **When:** sessions are on, and the call's tool has a `flow` rule or a configured risk engine will read the context.
- **How:** the call's outgoing values (§7.3), fingerprinted, looked up in the person's pages; grouped by producing tool: `{ fromTool, classes, matches }` (§6.1), at most 64, sorted by `fromTool`.
- **In time for stage 7,** after the plan checks (an engine never sees a call without a usable plan, ADR-003 §1 (c)).
- **In watch:** the same, with the arguments as sent; a strict-parse failure skips stage 7, so nothing is matched (§3.4).

### 7.6 The `flow` rule on the receiving tool **[PUBLIC, STABLE]** (A-2)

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
  /** Cross-tool rules on this tool as the receiver, at most 8 (docs/contracts.md §3.7). */
  readonly flow?: readonly FlowRule[];
```

- **Fires** when a `FlowMatch` of this call has a class in `from`, or any match for `['*']`.
- **The built-in rule engine** evaluates it: `deny` rules with `denyIf`, `hold` rules with `hold.when`. Its ID is the rule ID recorded.
- **Startup checks:** labels declared somewhere; `hold` needs the tool's `hold` block; IDs as above.
- **Sealed** with the rulebook; a rulebook without `flow` hashes as before.
- **The first user** of the mechanism (Q10): `send_email` with `flow: [{ id: 'pii_out', from: ['pii'], action: 'hold' }]` holds a send that copies a value a `pii` tool returned.

### 7.7 Unscreened on loss (Q10)

Every way fingerprints are lost marks the session (§6.1): `flow_error`, `flow_dropped`, `flow_full`. A rulebook acts on them with `{ session: { unscreened: 'flow' } }`; an engine reads `session.unscreened`. Without such a rule, the loss is recorded (the rule IDs, the counts, `metrics().responses.unscreened`) and blocks nothing.

### 7.8 Sealed in the configuration (Q10)

- `MANIFEST_HOOKS` (`src/manifest/manifest.ts:52`) gains `flowDetector`: a configured detector is code, so the manifest must name its version (`checkHookVersions`, `:762-771`).
- The configuration fingerprint gains `flowDetector: { name, version } | null` beside `engine` (`src/manifest/fingerprint.ts:225`); the default extractor counts as `{ name: 'mcpack-tokens', version: '1' }` when fingerprints are on. So copies with different detectors can't share a journal at one generation, and a detector change is a configuration change.

### 7.9 The documented limit

Fingerprints find **copied or embedded** values: a value a result held, sent whole or inside a longer string. They don't find a value that was **rewritten, summarised, translated or encoded** (base64, hex, URL encoding), split across arguments, reordered, shortened below 8 bytes, or, with the default extractor, changed in case. They don't link **different persons** (different `userKey`s), or a value past a session's end, and values past the projection's 64 KiB are lost (`flow_dropped`). A detector may normalise on both sides to widen recall; paraphrase is beyond any fingerprint. `docs/sessions.md` says so, and the cross-agent tests measure it (§7.10, XA-10).

### 7.10 The cross-agent data-flow tests (XA), shipped in Phase 21 (Q9, Q10)

The board requires dedicated tests where agent A reads sensitive data and agent B sends it out. They run in `npm test` (one process, two principals) and `npm run test:multi` (two copies), each in enforce and in watch:

| ID | Scenario | Expected |
|---|---|---|
| XA-1 | A (`clientId` a) reads `read_customer` (`dataClasses: ['pii']`), whose result holds `alice@example.com`; B (`clientId` b, the same person through a person resolver) calls `send_email` with it as `to` | Enforce: held (`pii_out`); watch: `wouldBe: { outcome: 'hold', stage: 7 }` |
| XA-2 | The same value embedded in B's `body` text | The same |
| XA-3 | A and B as **different persons** (no resolver grouping) | **Not caught**: no match; the test asserts the gap the docs state |
| XA-4 | B sends the value base64-encoded, upper-cased, split in two, and paraphrased | Not caught; each recorded as such (the limit) |
| XA-5 | `send_email` with `hold.when: [{ id: 'after_pii', session: { reached: 'pii' } }]`, after A's read | Held (grouped); not (ungrouped) |
| XA-6 | A's read with a detector that throws; B's send with `{ session: { unscreened: 'flow' } }` | Held |
| XA-7 | A on copy 1, B on copy 2, one journal (`test:multi`) | Caught |
| XA-8 | Between A's read and B's send: a restart, a compaction, a content-key switch | Caught |
| XA-9 | B puts the value in an allow-listed `_meta` key instead of an argument | Caught (outgoing `_meta` is extracted); a key not allow-listed is dropped in enforce and caught in watch |
| XA-10 | A measurement over seeded variants of each transform class of §7.9 | A table of found and missed per class, printed by the test and copied into `docs/sessions.md`; the test fails if a class documented as found is missed |

The board's live repeat with real clients and agents, after the phases: §14.1.

---

## 8. The four guarantees (Q11 (b)) **[PUBLIC, STABLE]**, v1 §3.8

### 8.1 Definitions

1. **Scores never decrease.** For every session (one `userKey`, from its start to its end, §6.4) and every score name: after every step that commits (a result screened on any copy, a call, a reopen, a compaction, a content-key switch, another copy's catch-up), the stored value is at least what it was, and a name once stored stays. `driftFull` goes from false to true and never back. A response with a negative, non-finite or malformed score changes no score (it adds `response_error`). Only the session's end resets them.
2. **Floors hold.** For every call, the outcome (enforce) or the would-be outcome (watch) is the strictest of its components **in pipeline order**, `deny` over `hold` over `allow`:
   - a stage that refuses is a `deny` (its answer may be the plan hint);
   - at stage 7, each engine's component is its decision after v1 §3.3 rule 5: an `allow` with a critical hit is a `deny`; a `hold` with a critical hit stays a `hold`;
   - the rulebook's argument and session conditions and `flow` rules are the rule engine's hits.
   No component's `allow`, and no score however high or low, makes the outcome milder than another component's `hold` or `deny`. In watch, the forwarded call is refused only by §3.1's **Refused** rows.
3. **Hard rules dominate.** In enforce, a call that `forbiddenFor`, a `denyIf` condition (argument or session), a `deny` flow rule, a critical engine hit or D9 refuses is refused, whatever any engine returns and whatever the scores, plan or session. In watch, `forbiddenFor` still refuses; the others give `wouldBe.outcome: 'deny'`, and D9 dispatches unrecorded and writes a `gap` record (§3.7).
4. **Reach never shrinks.** For every session, `reach.tools` and `reach.dataClasses` only gain members, and their full flags only go from false to true, across calls, responses, a reopen, a compaction, a content-key switch, another copy's catch-up and concurrent copies, until the session ends (24 hours idle). The unscreened counts and the fingerprint ledger only grow the same way.

There is no cap at which anything is evicted (16 scores, 64 tools, 32 classes, 4,096 fingerprints): the full flags only tighten (§6.2).

### 8.2 The method

- **Generators:** `seeded()` (`src/conformance/seeded.ts:33`; one seed gives one sequence on every platform). No `fast-check`, no new dependency.
- **A case** is a seeded sequence of up to 50 steps: calls (tools, arguments, principals of a few persons, some sharing a `userKey`); responses (scores below, at and above the stored ones, negative, `NaN`, huge; throws; timeouts); engine outputs (each outcome, with and without critical hits, 0–20 rules, 0–20 scores); and state steps: a reopen, a compaction, a content-key switch, gate-clock steps across the 24-hour boundary.
- **10,000 cases per guarantee in `npm test`,** through the real code paths: the pipeline, the response runner, the file store over a temporary journal. **Concurrent copies** (two processes over one journal) run in `npm run test:multi`, 500 cases per guarantee, since each case starts processes (open item 10). If a guarantee takes over 60 s in `npm test`, the plan shortens cases before it lowers the count.
- **An independent model:** a plain in-memory model of §8.1, written in the test and sharing no code with `src/`; after each step, the committed state and each decision are compared with it.
- **A negative control per guarantee,** run by the same test, which must fail: a merge that keeps the last score instead of the maximum; a floor where a later `allow` overrides a `hold`; an engine result that wins over `denyIf`; a reach update that evicts at its cap. A control that passes makes the guarantee's test fail as vacuous.
- **On failure:** the seed, the case and step index, and a compact trace of the steps are printed; a constant in the test file replays one seed (no environment variable).

---

## 9. `argHash` (Q12 (A); v1 §0.4 item 6)

**The rule [PUBLIC, STABLE]:** one form per held call. Every record of a held call carries the hold's content hash, the run's included.

| Records | `argHash` |
|---|---|
| A direct call's `authorized`, `completed`, `uncertain`; a pipeline `denied` once the arguments parsed; a watch call's `authorized` and `completed` (over the canonical form of the copy it forwarded) | **The argument hash** (canonical arguments alone; `callArgHash`, `src/pipeline/reserve.ts:368-370`): unchanged |
| A call hold's `held`; its `approval` records; the `denied` record of a call refused at hold admission | **The content hash** (the tool's name and the canonical arguments; `contentHashOf`, `src/holds/hold-store.ts:141-143`): unchanged |
| **A run on approval's `authorized`, `completed` and `uncertain`; a dead letter's re-dispatch's; the late records of v1 §6.3** | **The hold's content hash, through `fittingArgHash`** (`hold-store.ts:227-229`): the hash when the active content key made it, else `null`. **Changed:** today the run's records carry the argument hash (`reserve.ts:944`) |
| A hold's `expired` and `dead_letter` records | The content hash through `fittingArgHash`: unchanged (`hold-store.ts:838`, `:1010`; `src/approvals/dead-letter.ts:589`) |
| `plan` records; a plan hold's `approval` and `expired` | The plan's request hash: unchanged |
| A check-back's `denied` (`hold.check_back`) | `null` (no staged call, `src/gate.ts:1025`): unchanged |

- **So** `HoldStatement.contentHash === held.argHash === the run's authorized.argHash === its completed.argHash`, under one content key. **The example's auditor** (`examples/e2e/run.ts`) asserts that the run's `argHash` equals the held one.
- **Across a content-key switch** (only dead letters outlive one, v1 §10): a re-dispatch after the switch carries `null`, and records link by `holdId`. **A cross-key test:** a dead letter re-dispatched before the switch carries the content hash; one re-dispatched after carries `null` and the same `holdId`; late results likewise.
- **Internal and unchanged:** the operation record's `argHash` (the argument hash), which the reconcile compares (`reserve.ts:1096`) and the sealed result binds (`sealAd('result', opKey, argHash)`, `reserve.ts:518`, `:527`).
- **v1 §9.1's table** "What `argHash` covers" is rewritten: two forms for calls (a direct call's argument hash; a held call's content hash, on every one of its records) and the plan form; the paragraph "So one held call's records carry two values" goes. The `CallerEvidenceRecord.argHash` comment (`src/contracts.ts:416`) names the forms.
- **No migration:** nothing is released; a development journal's old values stay as written (`mcpack journal verify` reads no `argHash` value).

---

## 10. Scores, `toolError`, rule IDs and reserved prefixes

### 10.1 Scores in records (not covered, item 3) **[PUBLIC, STABLE]**

- **`authorized`, `held`, and a `denied` record refused at stage 7:** `scores` is the merge of the stage-7 engines' scores, **by maximum per name, the first 16 names in sorted order** (v1 §3.3 rule 6's order). Today no record carries scores: stage 7 keeps rule IDs only (`src/pipeline/stages.ts:768`), and the `held` record writes `engine` but no `scores` (`src/holds/admit.ts:558-572`). The built-in rule engine returns none (`src/engine/rule-engine.ts:76`).
- **`completed`** (and a run's `uncertain` for a tool error): the response's scores (§5.5). The field means "the scores this decision or response produced"; the session's drift isn't written into records.
- **Absent when empty.** Never on a refusal before stage 7.
- **Size:** the worst `authorized` record already budgets 16 scores (`worstAuthorized`, `src/holds/admit.ts:198-231`). With Phase 21's fields, the worst direct-call `authorized` record under `facts` is about 13.5 KiB: about 1.6 KiB of base fields, 4.2 KiB for 8 delegation hops, 1.1 KiB of rules, 1.4 KiB of scores, 1 KiB of facts, 4 KiB of `meta`, and `wouldBe` and `cumulativeSkipped`. Under `raw`, the arguments take what is left, as today.
- **Merged scores** across the rule engine, the configured engine and the response hook: decisions by maximum (above); the session's drift by maximum (§6.5).

### 10.2 The `toolError` flag **[PUBLIC, STABLE]** (v1 §0.4 item 5; carry 4)

v1 §9.3's shape, unchanged, built in 21-04 and now marked [PUBLIC, STABLE]: `toolError?: true` on `completed` records only, when the tool's result had `isError: true`:
- the reserved settlement (`src/pipeline/reserve.ts:841-855`): `completed` with `allow` for a tool with side effects, with `deny` (`quota.failed`) for one without;
- the unreserved path (`:916-918`), every watch call included;
- a run on approval of a `sideEffects: 'none'` tool that failed (`hold.failed`; `src/approvals/run.ts:472-482`);
- v1 §6.3 (b)'s after-settled `completed` records, when the result was an error.

Never `false`; never on `uncertain` (the rule `hold.tool_error` says it there). **Analytics:** a `completed` record with outcome `allow` is a `call` event whatever `toolError` says, as v1.1 and Phase 19 decided (`src/evidence/analytics-view.ts:18-22`); documented in `docs/analytics.md` (not covered, item 7).

### 10.3 New rule IDs **[DOCUMENTED]** (carry 6)

| ID | Phases | Meaning |
|---|---|---|
| `response.timeout` | `completed`, `uncertain` | The response hook didn't answer within 1,000 ms; the result was returned unscreened |
| `response.error` | `completed`, `uncertain` | It threw, rejected or returned malformed output (a negative score among them) |
| `response.skipped` | `completed` | Watch mode: the call's arguments failed strict parsing, so the hook wasn't run |
| `flow.error` | `completed`, `uncertain`; `authorized`, `denied`, `held` | The flow extractor failed on the result, or on the call's outgoing values |
| `flow.dropped` | `completed`, `uncertain` | Some of this result's fingerprints were dropped: more than 256 values, or a cut projection |
| `flow.full` | `completed`, `uncertain` | The session's fingerprint ledger was full: this result's fingerprints were dropped |
| `plan.watch_only` | `denied` | An enforce copy refused a plan declared in watch mode |

- **No `watch.*` ID** (Q6). `session` has none in 2.0.
- **Rulebook IDs** (session conditions, `flow` rules, `meta` has none) and engine IDs are deployment text, outside the catalogue (v1 §9.9).
- `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` gain each ID in the plan that first writes it.

### 10.4 `flow` and `session` reserved (not covered, item 2; A-4)

`RESERVED_RULE_PREFIXES` (`src/contracts.ts:105`) gains `flow` and `session`, in order:

```ts
export const RESERVED_RULE_PREFIXES = Object.freeze(['approval', 'args', 'call', 'call_tool', 'caller', 'clock', 'dead_letter', 'engine', 'evidence', 'flow', 'gate', 'hold', 'journal', 'mcpack', 'measure', 'plan', 'quota', 'raw_scan', 'response', 'role', 'rules', 'run', 'schema', 'session', 'settlement', 'target', 'tool', 'watch'] as const);
```

- An engine's rule ID `flow` or `flow.…`, `session` or `session.…` becomes malformed (`engine.error`), and a rulebook ID under them a startup error (B-21-12). The CHANGELOG names both prefixes.
- v1 §3.4's note becomes: core writes `response.*` and `flow.*`; `watch` and `session` are reserved, with no ID in 2.0.

---

## 11. The freeze (Q13)

### 11.1 What "frozen for 2.0.0" means

**v1 §0's status, from the Phase 21 merge into `main`:**

> **Status.** Frozen for 2.0.0 (the board, <date of the Phase 21 merge>): every part is [PUBLIC, STABLE], [DOCUMENTED] or [INTERNAL], and none is provisional. Until 2.0.0, a [PUBLIC, STABLE] part changes only by a recorded board decision, written as an erratum in the history file. From 2.0.0, the 2.x rule of §0.2 applies.

- **§0.1** loses the [PROVISIONAL] row; **§0.4** becomes "What Phase 21 settled", pointing at the history and this draft; **§3.1**'s heading loses "`evaluateResponse` [PROVISIONAL]"; **§9.3** becomes [PUBLIC, STABLE]; **§16** loses its last bullet; **§17** gains Phase 21's decisions.
- **New v1 sections:** §3.5 the response hook; §3.6 sessions, reach and data classes; §3.7 cross-tool rules; §3.8 the four guarantees; §4.5 request and result `_meta`; §9.10 watch mode in evidence; §12.1 configured and effective modes (with `config.mode`, `config.enforce`, `config.flowDetector`); §13.4 the separate-OS-user check. `src/contracts.ts` gains every type of this draft marked for it, word for word with `docs/contracts.md` (`test/contracts.test.ts`).
- **Versions:** `contracts: 'adr004-v1'` stays (it names the revision that freezes; `CONTRACTS`, `src/conformance/report.ts:17`). `MCPackMetrics.v` stays 1; evidence `v: 0`; approver routes `/v0/`.

### 11.2 `SUITE_VERSION` 2 and its checks **[PUBLIC, STABLE]**

`SUITE_VERSION` becomes 2 (`src/conformance/report.ts:15`; typed `number`, so typed callers don't break; v1 §14.1). **Additions:**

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
  /** Add records of a phase no MCPack version writes ('conformance_probe'), with only the EvidenceBase fields, as O4 uses. */
  readonly probePhase?: boolean;
// ConformanceReport.kind gains 'flow_detector'; ConformanceProperty gains 'symmetry'.
```

**New checks** (required unless marked advisory):

| ID | Property | Asserts |
|---|---|---|
| RD1 | determinism | Each response context, `repeats` times and once as an unfrozen clone: the same `{ scores, rulesFired }`; the clone unchanged |
| RD2 | determinism | Changing only `decisionId` changes nothing |
| RD3 | determinism | Shuffled, 8 at a time: the same per context |
| RF1 | fail_closed | Raw output well-formed by §5.3 (scores finite and at least 0, no `outcome` or `hold`, rule 4's IDs and caps); through the response runner, nothing becomes `response.error` or `response.timeout` |
| RF2 | fail_closed | Every call settles within 1,000 ms; p50 and p99 advisory |
| RF4 *(advisory)* | fail_closed | Called with an aborted signal, settles within 100 ms |
| RF5 *(advisory)* | fail_closed | At most 16 rules and 16 scores |
| FD1 | determinism | Each input, `repeats` times and once as an unfrozen clone: the same values in the same order; the clone unchanged |
| FD2 | determinism | Shuffled, 8 at a time: the same per input (no hidden state) |
| FS1 | symmetry | Every value extracted from a `result` input is extracted from a `call` input whose one argument is that value |
| FS2 *(advisory)* | symmetry | …and from one where it sits inside a longer string, between spaces |
| FF1 | fail_closed | Output well-formed (§7.3): strings of 8–1,024 bytes, no lone surrogate, an array |
| FF2 | fail_closed | Every call settles within 1,000 ms |
| FF4 *(advisory)* | fail_closed | Called with an aborted signal, settles within 100 ms |
| O4 | record_ordering | Records of a phase the sink doesn't know (`probePhase`) are stored and read back unchanged, once each, in order, and pass `verifyEvidenceChain` |

- RD and RF checks **don't apply** (`skip`) to an engine without `evaluateResponse`: an adapter written for suite 1 still reports `ok`.
- `sampleEvidenceRecords` now produces Phase 21's fields too (`wouldBe`, `cumulativeSkipped`, `toolError`, `meta`, `scores`), so O1–O3 carry them.
- **MCPack's own tests** (CF): suite 2 run **against the packaged exports** (`npm pack`, installed in a temporary directory, imported as `@llvs/mcpack/conformance`); **an older adapter without the optional hooks** (an engine with no `evaluateResponse`, a sink and store written for suite 1) reports `ok: true` under suite 2; the references (the rule engine, the file sink and store, the default extractor through `checkFlowDetector`) pass with an empty `notChecked`.

### 11.3 Unknown phases (A-3)

- **v1 §9.1 gains:** "Readers ignore a record whose phase they don't know, beyond its `EvidenceBase` fields. A minor release may add a phase; `CALLER_PHASES`, `GATE_PHASES` and `EvidencePhase` gain it then." So a later `response` phase (Q8 (c)) is a minor addition. The type isn't widened in 2.0.0 (open item 11).
- **`verifyEvidenceChain`** accepts, from 2.0.0, a record whose `phase` is a string of 1–32 bytes of `[a-z_]` that isn't one of the 13: it checks the `EvidenceBase` fields, recomputes the hash over the whole record, checks both chains, and checks the tags of any caller field it knows (`evidenceTags`); it doesn't require a known phase's own fields. Today `checkRecordShape` refuses an unknown phase (`src/journal/format.ts:538`, called at `src/evidence/verify.ts:130`).
- **The journal's own reader** (recovery, catch-up, `mcpack journal verify`) accepts an evidence record of an unknown phase the same way, so a later copy's new phase doesn't put an earlier copy in the failed state. State records stay closed (open item 11).
- **A sink** must store such a record as given (v1 §9.4 rule 4 gains "or a phase it doesn't know"); suite 2's O4 checks it. The analytics view ignores it.

### 11.4 What is pinned with it (Q13)

- **`metrics()`**, with Phase 21's additions: `copy.mode`, `copy.enforcement`, `decisions.wouldDeny` and `wouldHold`, `plans.wouldDeny` and `wouldHold`, `responses`.
- **Configuration:** `config.mode` (`'watch'` accepted), `config.enforce`, `config.flowDetector`, and the rulebook's `dataClasses`, `meta`, `flow` and session conditions.
- **CLI:** `mcpack enforce check` and its exit codes; `mcpack journal verify`'s `writer:` lines and `writers` key (output [DOCUMENTED]).
- **Behaviour:** §4.2's key rules, §4.7's result rules, §5.2's caps, §6.2's caps, §7.2's default extractor.

### 11.5 The `PROVISIONAL`-free test

`test/contracts.test.ts` gains a case: neither `docs/contracts.md` nor `src/contracts.ts` contains `PROVISIONAL` (the mark, in capitals). It runs in 21-14 and from then on.

### 11.6 Not here

- **The 2.0.0 evidence-vocabulary fixture** (`test/fixtures/evidence-vocabulary-2.0.0.json`) is written at the release (Phase 22; v1 §9.9).
- **The contract's name** stays `adr004-v1` (Q13 (c) not taken).

---

## 12. The items no question covered

| # | Item | Where |
|---|---|---|
| 1 | `mode` in the configuration fingerprint; an enforce copy and a fallen-back watch copy on one journal | §12.1 |
| 2 | Reserve `flow` and `session` | §10.4 |
| 3 | Bounded scores in `authorized`, `denied` and `held`; merged across engines and the response hook | §10.1, §5.5 |
| 4 | Startup order; parent directories | §2.4, §2.3 |
| 5 | Watch runtime: duties, the hourly line's timer, the clock alarm | §3.6, §2.5 |
| 6 | Concurrent session updates merged by compare-and-set | §6.5 |
| 7 | D9 at dispatch; `toolError` in analytics | §3.7, §10.2 |

### 12.1 The fingerprint and mixed modes

- **The configured mode joins the fingerprint** (`fingerprintInput`, `src/manifest/fingerprint.ts:205-227`), with a digest of `config.enforce` and the flow detector (§7.8). Copies of one generation therefore share a configured mode, and **changing `config.mode` is a configuration change: a new generation**, as for any other (`docs/journal.md` "Configuration generations").
- **The effective mode doesn't.** The journal keeps the highest generation's fingerprint (`mcpack/writers`, restated by compaction) and refuses another at that generation (`src/journal/file-store.ts:1588-1594`). An effective mode there would turn every fallback into a refusal to start, and pin a deployment's mode to its first copy's.
- **So an enforce copy and a fallen-back watch copy may share a journal,** and:
  - each copy's writer record states its own mode and `enforcement` (§2.5);
  - a watch copy charges nothing (§3.5), holds nothing, takes no listener duty and decides no approval (§3.6);
  - plans a watch copy approves never work in an enforce copy (`plan.watch_only`, §3.3);
  - the fallback is loud (an error line every hour, the metric) and is the operator's to fix.
- **The alternative** (open item 3): a fallen-back copy refuses to start while an enforce copy of the same generation is live. It keeps a deployment's mode uniform, at the cost of turning a fallback into a refusal for that copy.

---

## 13. Appendix B: breaking changes on unreleased `main` in this draft

For Phase 22's migration guide, after B-20-1 to B-20-21 (`ADR-004-v1-HISTORY.md`, Appendix B). None affects 1.1.x users beyond the CHANGELOG's "Upgrade notes (2.0.0 in progress)". Plan numbers follow `21-RESEARCH.md` §10; the plan outline fixes them.

| # | Change | Who notices | Plan |
|---|---|---|---|
| B-21-1 | **A gated deployment configured for enforce runs in watch mode unless the separate-OS-user check passes** (§2): every run where the agent and the gate share a user (laptops, the example, CI, tests through the public API), a launcher that doesn't `exec` the gate, a gate started from a shell of its own user, and files (the manifest, the configuration script, the key file, the `paths`) that aren't private to the gate's user or sit under a directory others can write | Every deployment that enforced as the agent's user; operators with symbolic-linked or group-readable configuration | 21-03 |
| B-21-2 | **`config.enforce` is needed to enforce:** without it the `declaration` and `launcher` checks fail, and the copy runs in watch | Every deployment meant to enforce | 21-03 |
| B-21-3 | **The developer approver makes an enforce deployment fall back to watch** (`developer_approver`) | stdio deployments with `config.developerApprover` | 21-03 |
| B-21-4 | **The writer record gains `enforcement`,** and its `mode` is the effective mode. The record is closed, so a journal written by Phase 21 can't be opened by earlier code from `main` | Anyone opening a Phase 21 journal with an older `main` build | 21-03 |
| B-21-5 | **The configuration fingerprint gains the configured mode, `config.enforce` and the flow detector:** a development deployment upgraded from Phase 20's `main` needs a new generation, or its copies refuse to start at the old one | Development deployments on `main` | 21-02, 21-03, 21-08 |
| B-21-6 | **`evaluateResponse`'s signature:** `ctx.result` (the raw result) becomes `ctx.response` (the projection); a 1,000 ms bound; negative scores, `outcome` and `hold` in its output are malformed | Engines that implemented the provisional hook | 21-07 |
| B-21-7 | **Caller `_meta` reaches upstreams:** valid `traceparent` and `tracestate` in both modes, allow-listed keys in enforce, every key not always stripped in watch; progress is relayed with MCPack's own token (RA-11 reversed) | Upstreams that assumed no caller `_meta`; the example's ledger check in watch | The `_meta` plan (21-05, or its own plan: the outline decides) |
| B-21-8 | **Result `_meta` is filtered:** MCPack's family, MCP-reserved keys and host-action keys are removed from a result's and its content parts' `_meta`, in every mode (results passed unchanged) | Clients that read an upstream's `io.modelcontextprotocol/*` or `mcp/*` result keys | The `_meta` plan |
| B-21-9 | **A held call's run records carry the hold's content hash** as `argHash`; they carried the argument hash | Evidence readers that compared a run's `argHash` with a direct call's | 21-09 |
| B-21-10 | **Stage 7's hold is the union of every holding engine's rule IDs, and the approval re-check reads the current session:** an approval may now end `rules.other_hold` or `rules.deny` where it ran before | Deployments with a rulebook and a risk engine that both hold; approvers of sessions that went bad | 21-06, 21-07 |
| B-21-11 | **`verifyEvidenceChain` and the journal's reader accept a record of an unknown phase;** they refused it | Tools that used the refusal to detect a foreign record | 21-14 |
| B-21-12 | **`flow` and `session` are reserved rule-ID prefixes** | Engines and rulebooks with IDs under them | 21-08 |
| B-21-13 | **A D9 refusal at the `authorized` commit records its cause's rule** (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`) and counts in `refusedD9`; it was `quota.store_refused` | Operators counting `quota.store_refused` | 21-05 |
| B-21-14 | **In a watch copy, `createApproverListener()` resolves a listener that never listens, and `handle.approvals.decide` and `act` answer `journal_unavailable`** | Scripts that start a listener in a copy that fell back; operators deciding through a watch copy | 21-05 |
| B-21-15 | **The example runs in watch mode** and says so; in watch, its agent's own `_meta` key passes through (and is recorded), so its ledger check changes there | Readers of the walkthrough | 21-12 |

**Additive, not breaking:**
- configuration: `config.mode: 'watch'`, `config.enforce`, `config.flowDetector`; the rulebook's `dataClasses`, `meta`, `flow` and session conditions (an unlabelled rulebook's policy hash unchanged);
- types: `ResultProjection`, `ProjectedPart`, `ResponseContext`, `ResponseOutput`, `SessionView`, `FlowMatch`, `UnscreenedReason`, `FlowDetector`, `FlowInput`, `MetaEvidence`, `MetaKeyRule`, `SessionCondition`, `FlowRule`, `EnforceConfig`; `CallContext.session`; `MCPackHandlerContext.meta` and `reportProgress`;
- evidence: `wouldBe`, `cumulativeSkipped`, `toolError`, `meta` and `scores` on caller records; the rule IDs of §10.3;
- `metrics()`: `copy.mode`, `copy.enforcement`, `decisions.wouldDeny` and `wouldHold`, `plans.wouldDeny` and `wouldHold`, `responses`;
- the CLI: `mcpack enforce check`; `journal verify`'s writer lines;
- the suite: `SUITE_VERSION` 2, `checkFlowDetector`, `responseContext`, the new options and checks;
- `PERSISTED_LIMITS`' new keys, `RESPONSE_LIMITS`, `META_LIMITS`, `MANIFEST_HOOKS`' `flowDetector`.

---

## 14. The board's live test, and the tests Phase 21 ships

### 14.1 The live test after the phases (Q7, Q9; `STATE.md`, "LIVE TEST AFTER THE PHASES")

- **When:** once the 2.0 phases are finished, before the release. It isn't a Phase 21 exit criterion; Phase 21 leaves what it needs: a runbook (`docs/live-test.md`, the steps and what to capture) and test servers in `test/harness/` with self-checks, as Phases 18 and 19 did for their real-client runs.
- **(a) The `_meta` design** with real clients (Claude Code, Claude Desktop and at least one other), through a proxy gate, in enforce (a separate gate user) and in watch:
  1. a long call's progress shows in the client;
  2. a `traceparent` the client sends arrives at the upstream;
  3. an extension key is dropped in enforce unless allow-listed, and passes and is recorded (`wouldDrop`) in watch;
  4. an agent's `mcpack/…` and `io.modelcontextprotocol/…` keys never arrive;
  5. a result carrying `mcp/www_authenticate` starts no flow in the client;
  6. a held call's run carries none of the caller's keys.
- **(b) The cross-agent data-flow scenarios** with real agents: XA-1, XA-2, XA-3, XA-5 and XA-4's transforms (§7.10), with the agents grouped by a person resolver and not, in both modes.
- **The record:** a live-test record with the client versions, each step's result and the evidence records it produced. A failure goes to the board before the release.

### 14.2 The test families

| Family | What | Section |
|---|---|---|
| EN | The separate-OS-user check through its seams; the log lines, the timer, the metric, the writer record | §2.9 |
| T-J | T-J2, T-J4 (i)–(vii), T-J5, T-J6; the `separate-user` CI job | §2.9 |
| WT | WT-bytes, WT-ordered, WT-seeded (§4.9). **WT-verdicts:** a scripted call for each stage enforce would refuse (5 strict, 6 plan and clock, 6 or 9 rolling, 7 deny and hold, 7 a flow and a session rule) is forwarded with its `wouldBe`, rules and `cumulativeSkipped`; role and `forbiddenFor` refusals and always-on failures are refused; zero calls blocked on risk over the script and 10,000 seeded calls; plans by §3.3's table; each D9 row of §3.7 with one dispatch; duties and the listener (§3.6) | §3, §4.9 |
| MT | `_meta` | §4.10 |
| RH | The response hook | §5.9 |
| SS | Sessions | §6.10 |
| XA | Cross-agent data flow | §7.10 |
| IV | The four guarantees, each with its negative control | §8 |
| CF | Suite 2: its new checks, the packaged exports, an older adapter | §11.2 |
| Latency | A quick cell in the session and response plans; the judged gated and durable runs at close on the board's machine (Node 22.23.3, idle; D-21-20) | — |

The MRTR and MCP-tasks checks run at Phase 21's start and close (D-21-23).

---

## 15. Open items for the board

Each is a choice the board's answers didn't settle. The draft is written with the recommendation.

1. **The launcher check's scope** (§2.2). The board's Q1 answer said "argument and environment names". **Recommendation:** the full command line (`execPath`, `execArgv`, the script and its arguments) and, per variable, a fixed value or `true` for a secret, as ADR-001 §4.8's "exactly the launcher's fixed command line and environment" reads. It catches `--require`, `NODE_OPTIONS` and `PATH` changes; secrets never enter the configuration.
2. **Supplementary groups** of the gate's process (the reconciled proposal listed them). **Recommendation:** not checked. A group the gate belongs to doesn't let the agent become the gate; the owned set has no group access anyway. The docs say the gate's user should be in no administrator or container-runtime group.
3. **An enforce copy and a fallen-back watch copy on one journal** (§12.1). **Recommendation:** allowed, with the fences (no charges, no holds, no listener, no approvals, `plan.watch_only`) and the loud fallback. The alternative, refusing a fallback copy beside a live enforce copy, turns a fallback into a refusal for that copy.
4. **`sudo` rules** (§2.3). **Recommendation:** a run-as list of `ALL` is an administrator's right, `declared` and covered by the declaration (FU-15, the board's note on Q2); a rule naming the gate's user for anything but the launcher with no arguments fails (T-J6). Otherwise every machine with a readable `sudoers` and any administrator would run in watch.
5. **Progress `message`** (§4.4). **Recommendation:** dropped in 2.0, since it is upstream text no response hook screened; revisit after the live test.
6. **The result `_meta` filter's reach** (§4.7). **Recommendation:** also each content part's `_meta`, and keys failing the request syntax removed too, so lookalikes of removed keys can't pass.
7. **Build mode** (§4.8). **Recommendation:** `ctx.meta` and `ctx.reportProgress` for build-mode handlers, so the three modes behave alike.
8. **The approver listener in a watch copy** (§3.6). **Recommendation:** `createApproverListener()` resolves a listener that never listens, with one operator line, rather than rejecting: a fallback must not become a crash of a script that awaits it.
9. **Approvals in a watch copy** (§3.6). **Recommendation:** `decide` and `act` answer the existing `journal_unavailable` ("retry later; the hold stays pending"), with no new `ApprovalRefusal` member before the freeze.
10. **The guarantees' concurrency dimension** (§8.2). **Recommendation:** 10,000 cases per guarantee in `npm test` (one process, real store, reopen, compaction, switch); 500 per guarantee with two processes in `npm run test:multi`, since each case starts processes.
11. **Unknown phases** (§11.3). **Recommendation:** the rule text, the verifier and the journal's reader accept them from 2.0.0; the TypeScript union isn't widened with `(string & {})` in 2.0.0 (it would weaken narrowing on `phase` for every reader); a minor release adds its phase to the union, which §0.1 allows once §9.1 says readers ignore unknown phases.
12. **`mcpack enforce check`** (§2.6). **Recommendation:** ship it as a dry run of the file and account checks, `--json` [DOCUMENTED] in 2.0, so the docs can say "run this as the gate's user first".
13. **The skipped-check marking** (§3.2). Q5 asks for skipped cumulative checks to be marked; Q6 ruled out marker rule IDs. **Recommendation:** a typed field, `cumulativeSkipped`, beside `wouldBe`.
14. **The default extractor's filter** (§7.2). **Recommendation:** keep tokens of 8–256 bytes with a digit or one of `@ _ / : = + #`, so plain words don't match across tools; XA-10 measures what it finds and misses.
15. **The order of merged scores** (§10.1). **Recommendation:** by maximum per name, the first 16 names in sorted order, as v1 §3.3 rule 6 caps one engine's.
16. **The session's idle time** (§6.4). **Recommendation:** 24 hours, not configurable in 2.0 (a minor release may add an option).
17. **A watch call whose `authorized` record is too large** (§3.7). **Recommendation:** written again without `args` and `meta.values`, as refusals are; refused only if it still doesn't fit.
18. **Key limits in watch** (§4.2 rules 1, 2 and 10). Watch passes keys through, but the count, the ASCII syntax and the size still drop keys there. **Recommendation:** yes: otherwise a lookalike of `mcpack/` or `io.modelcontextprotocol/` could pass in watch, and the evidence would be unbounded. The byte-identity claim is scoped to match (§4.9).
19. **`baggage`** (§4.2 rule 8). The board said "baggage dropped". **Recommendation:** dropped in enforce unless a tool's allow-list names it, so a tool that needs it can opt in; passed and recorded as `wouldDrop` in watch, like any key enforce would drop.
20. **Plans in watch** (§3.3). **Recommendation:** a malformed plan and the bounds on stored state (`plan.deployment_limit`, `plan.rate_limit`, `plan.open_limit`) still refuse in watch; outcomes on risk become `wouldBe`. A refused plan blocks no tool call in watch.
21. **`ancestor_user` walks the whole tree** (§2.3). Any ancestor running as the gate's user fails the check: a launcher that doesn't `exec` the gate, a user-level service manager of the gate's own user, a shell of the gate's user. **Recommendation:** yes; the docs name the supported starters (a system service manager, `sudo` or `doas` through the launcher, a relay to a gate already running).

**For the board's attention** (decided by the board's answers, but changing something signed):
- **RA-11 is reversed** (A-1): the caller's `_meta` reaches upstreams under §4.2's rules. Its test (no `mcpack/` key reaches an upstream) still holds.
- **The writer record gains a field** (A-8): a signed, closed journal format changes; the board's OK is in its Q14 answer.
- **Watch needs a journal** (A-7): ADR-001 line 100 allowed the in-memory store for watch mode.
- **The approval re-check gets stricter** (A-6): every holding engine's rules, and the current session.

---

## 16. What the board signs in 21-01

1. **The separate-OS-user check** (§2): `config.enforce`, the checks and their IDs, the statuses, the startup order, the lines, the metric, the writer record's field, the CLI, the seams, the tests and CI job, and the evidence that unlocks `sameUserCheckReady`.
2. **Watch mode** (§3): what still blocks, `wouldBe` and `cumulativeSkipped`, plans in watch, quotas, D9, duties, admission.
3. **`_meta`** (§4) and **amendment A-1**.
4. **The response hook** (§5), **sessions** (§6) and **cross-tool rules** (§7), with **amendments A-2 and A-6**.
5. **The four guarantees** and their method (§8).
6. **`argHash`** (§9), **scores, `toolError`, rule IDs, reserved prefixes** (§10) and **amendment A-4**.
7. **The freeze** (§11), with **amendments A-3 and A-5**.
8. **The uncovered items** (§12), **Appendix B** (§13), **the live test and the test families** (§14).
9. **Amendments A-7 and A-8,** and **open items 1–21**.

*Format: 21-01 records the sign-off by changing this file's status to SIGNED OFF with the date and any changes, as 20-01 did.*

---

## 17. Not verified here

- **WSL interop:** whether a Windows-side process can start a process in the distribution as a chosen user without a password. §2.9 item 3 is the board's early check; until then the `wsl` check is `declared` and the guide says "unverified". Verified here: this machine's marker is `/proc/sys/fs/binfmt_misc/WSLInterop-late` and `/proc/version` names `microsoft`.
- **macOS:** the `ps` columns for saved and real user IDs, `sudoers`' mode, and user creation in CI (`sysadminctl`) are not tried. Verified here: `/etc/sudoers` is mode 0440, owned by root, on this Linux machine.
- **The host-action key** `mcp/www_authenticate`: its meaning comes from the independent reviews, not from the MCP SDK 2.4.0 (which defines no such key) or the specification. §4.7's rule removes it either way, under rule 4 and the host-action rule.
- **The specification's reserved-prefix wording** wasn't re-read; §4.2's rule 4 is wider than either reading.
- **SDK 2.5.0** (the latest on 2026-12-13, D-21-23): the facts here are SDK 2.4.0's, the peer floor. The relay's `onprogress` and `ctx.mcpReq.notify` are rechecked against the version installed when 21-05 starts.
- **The latency cost** of sessions, the projection and the durable settlement: not measured; the plans' quick cells and the judged run decide (D-21-20).
- **Whether the CI runner can start a transient system service** for T-J4 (iii): a spike in 21-12; the seams and the board's runs cover it otherwise.

---

## 18. Review response

To be written after the independent reviews (D-21-21), as `20-CONTRACTS-DRAFT.md` §13 was.
