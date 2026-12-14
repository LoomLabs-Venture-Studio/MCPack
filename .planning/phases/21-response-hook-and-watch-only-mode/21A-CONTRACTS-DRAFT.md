# Phase 21A: Contracts draft (plan 21A-01)

**Status:** DRAFT for the board, 2026-12-14. Written after the board split Phase 21 into 21A and 21B (`21-CONTEXT.md`, "Board decision: the split"). It takes the 21A sections of the combined draft (`21-CONTRACTS-DRAFT.md`, `738343b`) with their types, fields, rule IDs, fixed texts, limits, tests and vectors, and fixes what the third review round found in them (§11.1). The board's answers to Q1–Q7, Q12 and Q14 stand. Where this draft changes the behaviour of an answer or of signed text, §0.4 names it as an amendment.
**What this is:** every contract change 21A makes before its code is written:
- the separate-OS-user check, its launch chain and credential, the startup order, the report, the mode pin and the generation hand-over (§1);
- watch mode without sessions or response screening (§2);
- the caller's and the upstream's `_meta`, with the progress relay (§3);
- calls that two engines hold (§4; multi-step approvals move to 2.1);
- `argHash`, scores in records, exact record fitting, `toolError` and rule IDs (§5);
- Appendix B additions (§6), the tests 21A ships (§7), open items (§8), what the board signs (§9), what isn't verified (§10), and what was carried from the combined draft (§11).

Plans 21A-02 onward build from this text. Where code and this text disagree after sign-off, the code changes, or the question goes back to the board.
**Code baseline:** `plan/21-planning` at `3b7a3b0`, which is `main` at `a58cc87` plus planning files: no file under `src/`, `test/`, `scripts/`, `examples/` or `docs/` differs. File:line references are to that commit. MCP SDK facts are from the installed `@modelcontextprotocol/server`, `client` and `core` 2.4.0 (the peer floor), read in the main checkout's `node_modules`, since the worktree has none.
**Reads with:** `docs/contracts.md` (ADR-004 v1), `21-CONTEXT.md`, `21-RESEARCH.md`, the combined draft, ADR-001 §4.8 and decisions 10 and 11, ADR-003 §1 and §5, `docs/evidence-rules.md`, `docs/journal.md`.

---

## 0. The split, marks and amendments

### 0.1 What 21A settles, and what it leaves

**21A** (this draft): the separate-OS-user check and the trusted launcher; `config.enforce`, `require` included; the mode pin and the generation hand-over; watch mode; `_meta` (Q7) with the progress relay; `argHash` (Q12); exact record fitting, with scores written into the existing records; `toolError` (§5.4 says why it is here); the CI and board runs that unlock `sameUserCheckReady` (Q14).

**21B** (its own draft, review rounds and sign-off): the response hook, sessions, pending markers and loss flags, data classes and reach, cross-tool rules and `FlowDetector`, the four guarantees, and the ADR-004 freeze (unknown phases, `SUITE_VERSION` 2, the `PROVISIONAL`-free test). Watch mode in 21A therefore screens no response and keeps no session state; where a 21A behaviour would need 21B's state, this draft specifies the behaviour without it and names the hook point (§0.5).

**2.1:** multi-step approvals (combined amendment A-18). In 2.0 a call that two engines hold for different approver roles is refused (§4); the single-requirement path stays as it is today.

**v1 §0.4's six provisional parts:**

| v1 §0.4 item | Where |
|---|---|
| 2. Watch-mode evidence: "would have denied", D9's watch `gap` record, quotas in watch | **Settled by 21A** (§2.2, §2.5, §2.7) |
| 3. The separate-OS-user check's report: the writer-record field, the metric, the log line | **Settled by 21A** (§1.6) |
| 6. What `argHash` covers | **Settled by 21A** (§5.1) |
| 1. `evaluateResponse`, `ResponseContext`, the bounded projection, its timeout and throw rules, per-principal drift and reach, data-class labels | **Left for 21B** |
| 4. The cross-tool-rules adapter's name and shape | **Left for 21B** |
| 5. The `toolError` flag | **Left for 21B** as a provisional part. 21A builds the flag in the shape v1 §9.3 already fixes and changes nothing in it (§5.4); 21B's freeze settles it, together with the response hook's fields on the same `completed` record |

"Settled" means the text here is final for 2.0 once signed. Every mark stays as v1 has it until 21B's freeze removes `[PROVISIONAL]`; nothing in 21A is marked `[PROVISIONAL]` that wasn't before.

### 0.2 Marks

The marks of `docs/contracts.md` §0.1, unchanged:

| Mark | Meaning |
|---|---|
| **[PUBLIC, STABLE]** | Part of the 2.0.0 API or a format other software reads. After 2.0.0 it changes only in a major release. A minor release may add optional fields, new union members only where the contract says readers must ignore unknown ones, and new exports |
| **[DOCUMENTED]** | Operators see and rely on it (message wording, file names, rule IDs, heuristics), but software shouldn't parse its wording. A minor release may change it, with a CHANGELOG note |
| **[INTERNAL]** | May change without notice |

**Open and closed unions.** A union this draft marks **open** ends in `(string & {})`, and readers ignore a value they don't know: `WouldBeStage`, the items of `cumulativeSkipped` and of `cut`, the enforcement check IDs in `reason`. Every other union is closed: `GateMode`, `Outcome`, `ApprovalRefusal` (which 21A changes, before the freeze), the record phases.

### 0.3 Configured mode and effective mode

Every section uses these two words (D-21-04, kept by the board's answers):
- **Configured mode:** `config.mode`, `'enforce'` (the default) or `'watch'`. It governs **admission**: what startup requires (a complete rulebook, keys, a sealed manifest, a journal, no static principal over HTTP). One configuration is valid in both modes (§2.9).
- **Effective mode:** what this copy **blocks**. `'enforce'` only when the configured mode is `'enforce'` and the separate-OS-user check passed (§1), or the check doesn't apply (a roles-only deployment, §1.1). Otherwise `'watch'`, unless `config.enforce.require` is `true`: then a failed check refuses startup instead (A-19).
- **One effective mode per deployment and generation** (A-9; §1.7): copies of one generation never mix modes, and a hand-over to a generation of the other mode completes only after every older copy has exited.
- **A fallback never loosens admission.** A copy whose check failed starts in watch mode with everything enforce mode would have required.
- **What carries the effective mode:** `CallContext.mode` and `PlanContext.mode` (today hard-coded `'enforce'` at `src/pipeline/stages.ts:761`, `src/approvals/run.ts:375`, `src/plans/plan-store.ts:766`), D9's buffer (`watch`, `src/serve.ts:615`, today a test seam), the writer record's `mode`, the mode record (§1.7), `metrics().copy.mode`.
- **What carries the configured mode:** the configuration fingerprint (§1.7), `metrics().copy.enforcement.requested`, the writer record's `enforcement.requested`.
- `resolveGateMode` (`src/identity/config.ts:150-159`) accepts `'watch'`; its refusal text goes.

### 0.4 Amendments in 21A, mapped from the combined draft

v1 §0.4 says Phase 21 may change the six parts "and nothing else". These need more, and each is named for the board's explicit OK. The combined draft's numbers are kept, so the board can compare; new ones start at A-21.

| # | Amendment | In the combined draft | In 21A | Section |
|---|---|---|---|---|
| A-1 | **Caller and result `_meta`.** The gate forwards some caller keys, relays progress with its own token, filters result `_meta`, and records what it did in a new optional caller-record field `meta`; a tool rule gains `meta`, the per-tool allow-list; build-mode handlers gain `ctx.meta` and `ctx.reportProgress`. Reverses RA-11 | A-1 | Kept. Its "flow matching reads forwarded values" sentence moves to 21B as a hook point | §3 |
| A-5 | **Metrics:** `wouldDeny` and `wouldHold` in `decisions` and in `plans` | A-5 | Kept; the `responses` section moves to 21B | §2.8 |
| A-7 | **ADR-001 amendments** (Appendix C): watch mode needs the journal (ADR-001 line 100 allowed the in-memory store for it); a `sudo` run-as list of `ALL` or root, or a `doas` rule `as root`, is an administrator's right covered by the declaration (FU-15); the writer record names the reason (the board's OK in Q14) | A-7 | Kept | §1.4, §2.9 |
| A-8 | **The writer record gains `enforcement`.** Inside §0.4 item 3, listed because the writer record is a signed, closed format (`WRITER_KEYS`, `src/journal/format.ts:338-352`, `:578`) | A-8 | Kept | §1.6 |
| A-9 | **One effective mode per deployment and generation.** A copy whose effective mode differs from its generation's refuses to start, in both directions; a solo copy still falls back | A-9 | **Changed:** the mode is reserved under the startup lock before the upstream starts, and pinned with the first writer record after the upstream and tool pins are validated; a hand-over to a generation of the other mode is announced, persisted, and completed only under exclusive presence; the "one quiet second" fence is withdrawn (G-R3-B1, G-R3-M3, C-R3-1) | §1.5, §1.7 |
| A-10 | **A root-controlled launch chain** and a strict reading of `sudo` and `doas` grants | A-10 | **Changed:** the reference launcher reads a gate-readable private credential after replacing its environment, and no secret is in any process's arguments; what macOS (Homebrew's Node) and symbolic-linked package installs need; trusted code on WSL must be on Linux storage (G-R3-B2, C-R3-4) | §1.3, §1.4 |
| A-13 | **Admission beyond watch:** the static principal over HTTP is refused in every mode, gated or not; the sealing check applies in both modes | A-13 | Kept, without `config.flowDetector` (21B) | §2.9 |
| A-14 | **Watch copies and approvals:** `ApprovalRefusal` gains `'watch_mode'`; `listener.whenActive()` rejects at once in a watch copy; an enforce copy refuses the approver socket's temporary-directory fallback | A-14 | Kept | §2.6, §1.9 |
| A-15 | **Result `_meta` loses MCP-reserved keys too**, beyond Q7's "MCPack keys and host-action keys" | A-15 | Kept | §3.7 |
| A-16 | **Journal format additions** | A-16 | **Reduced** to the mode record `mcpack/mode` and watch's own admission keys. The paged carry index, the `session/`, `pending/` and `flow/` keys, `mcpack/watch-loss` and the marker files move to 21B | §1.7, §2.3 |
| A-17 | **Public types** | A-17 | **Split:** `EnforceConfig`, `WouldBeStage`, `MetaEvidence`, `MetaKeyRule` and the new required `MCPackMetrics` members are here; `UnknownPhaseRecord`, `EvidenceWireRecord`, `isKnownEvidenceRecord`, sink input typing, `RiskEngine.flowFingerprints` and the rule that new metrics members are optional from 2.0.0 move to 21B with the freeze | §1.2, §2.2, §3 |
| A-19 | **`config.enforce.require`:** a failed check refuses startup instead of falling back. Off by default | A-19 | Kept | §1.2, §1.6 |
| A-21 | **Two engines holding one call for different approver roles are refused** (`hold.approvers_incompatible`); the approval re-check refuses such a run (`rules.other_hold`). Replaces A-6 and A-18 for 2.0 | New (board, 2026-12-14) | New | §4 |
| A-22 | **The configuration fingerprint leaves out the policy hash, and the generation's pin binds it.** The policy hash depends on the served tools' schemas (§1.5), which a proxy upstream gives only once started; the fingerprint must exist before the journal is opened | New (G-R3-B1) | New | §1.5, §1.7 |
| A-23 | **Exact record fitting:** each record sized by the fields it carries, rule IDs and score names at their real escaping; a new optional caller-record field `cut`; hold admission proves the later records by their own fields | New (G-R3-M2, C-R3-2); combined §10.2 rewritten | New | §5.3 |
| A-24 | **A watch episode of unrecorded dispatches opens with a `gap` record** written before its first unrecorded dispatch, then `gap` records with counts, each under a stable ID | New (C-R3-8); replaces the combined draft's session repairs and marker files | New | §2.7 |

**Moved out of 21A:** A-2, A-3, A-4, A-11, A-12, A-20 to 21B; A-6 and A-18 to 2.1 (A-21 is 2.0's behaviour instead).

### 0.5 Hook points for 21B

21A leaves these places for 21B to fill, and builds nothing of 21B's in them:
1. **The response hook** runs on a call a watch copy forwarded once that call reached stage 7 (§2.1). In 21A no hook runs; a configured engine's `evaluateResponse` is never called, as today.
2. **The result's `_meta`** is filtered at settlement, before anything else reads the result (§3.7). 21B's projection and fingerprints read the filtered result.
3. **Forwarded caller `_meta` values** (§3.2) are the outgoing values 21B's flow extraction reads. In 21A no `_meta` key changes a decision.
4. **Sessions:** the pipeline reads no session in 21A. 21B adds the session read at stage 7 and the pending marker at dispatch; in watch mode, the unrecorded dispatch of §2.7 is where 21B's session repair goes, before the dispatch.
5. **The `completed` record** gains the response hook's scores and rules in 21B; §5.3's fitting order reserves their step.
6. **Rule-ID prefixes:** `response` and `watch` are already reserved (`src/contracts.ts:105`); 21B adds `flow` and `session`.
7. **Unknown phases and the validated reader path** (combined §11.3; C-R3-12) are the freeze's, so 21B's. 21A adds no phase and no reader type.
8. **The conformance suite:** 21A adds no check and keeps `SUITE_VERSION` 1; 21B raises it to 2, and its sample records carry 21A's new fields.

---

## 1. The separate-OS-user check (Q1, Q2, Q14; v1 §0.4 item 3)

### 1.1 When it runs, and what it decides

- **It runs** at startup in every mode of serving (build, wrap, proxy) when the configured mode is `'enforce'` and the deployment is gated: it has a rulebook (inline, or the sealed manifest's) or a risk engine. Gating is known from the pre-flight (§1.5 step 2), before any upstream starts. Today `gated` is computed in `assemble` (`src/serve.ts:588`), after the upstream started.
- **It doesn't run** when the configured mode is `'watch'` (the effective mode is `'watch'`), or for a roles-only deployment, which blocks the same in both modes (identity and roles; §2.1). Both report `checked: false`.
- **It decides the effective mode:** `'enforce'` when no check below is `fail`; otherwise `'watch'`, naming the first failed check in the order of §1.4's table (ADR-001 §4.8 step 3), **unless `config.enforce.require` is `true`,** when a failed check refuses startup instead (A-19; off by default, so Q1's fallback stands).
- **What refuses startup,** in either mode: what refuses it today (a journal directory, key file or manifest this user can't use: `src/journal/dir.ts:107-119`, `src/keys/file-provider.ts:56-74`, `src/manifest/manifest.ts:443-462`; the tamper alarm, ADR-001 §4.8 step 4: a declared checkpoint store that can't be reached or doesn't verify refuses startup in watch mode as in enforce mode; T-J2, T-J4 (v)–(vii)); and, new: a malformed `config.enforce` (§1.2), a failed check under `require: true`, and the mode record (§1.7).
- **Statuses.** Each check ends `pass`, `fail`, `declared` or `unreadable`:
  - `pass`: the check saw what it needs to see, and it was right;
  - `fail`: it saw something wrong, or something it can't judge (a readable `sudoers` line it doesn't understand);
  - `declared`: it saw something only the operator's declaration can answer (an administrator's grant, WSL's Windows side);
  - `unreadable`: it couldn't see (a `sudoers` file or a process table it can't read).

  `declared` and `unreadable` are never shown as `pass`, in the log line, the CLI or the docs. They don't lower the mode on their own: the `declaration` check, which must pass for enforce, is what covers them.

### 1.2 `config.enforce` **[PUBLIC, STABLE]** (A-10, A-19)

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
    /** The launcher's absolute path: a root-owned executable that a sudo or doas grant names (§1.4). Required unless a system service manager starts the gate directly. */
    readonly wrapper?: string;
    /** The system service manager's unit file or property list that starts the gate or the launcher, when one does: absolute, root-owned. */
    readonly serviceFile?: string;
    /** The working directory the launch chain sets: absolute. */
    readonly cwd: string;
    /**
     * `[process.execPath, ...process.execArgv, ...process.argv.slice(1)]`, element by element: Node's absolute path
     * as `process.execPath` reports it (resolved), then its flags, then the script's absolute path, then its arguments.
     */
    readonly command: readonly string[];
    /** Every environment variable, and no other. A string must equal the value; `true` accepts any value, and only for a name in `secretNames`. */
    readonly env: Readonly<Record<string, string | true>>;
    /**
     * Inert values the launch chain supplies and the configuration can't fix: a credential for the upstream, a service
     * manager's per-start variable. Never a name that changes what Node or the gate loads (docs/contracts.md §13.4).
     */
    readonly secretNames?: readonly string[];
  };
  /**
   * More paths the gate's user must own with no group or other access (docs/enforce-mode.md): configuration files
   * the gate reads, a credential file the launcher reads, a relay's configuration. Absolute; at most 64. The launch
   * chain's own files are root's, in the trusted set, not here.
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
    /**
     * No tool the gate serves lets an agent read or change the gate's files, or run code, as the gate's user: a proxy
     * upstream runs as the gate's user, and so does a build-mode handler, so one that acts on this machine's files or
     * runs commands for an agent runs as another user, or isn't served (docs/enforce-mode.md).
     */
    readonly toolsCannotActAsGateUser: true;
    /** Approvals come from another device, or another account than any agent's. */
    readonly approvalsFromElsewhere: true;
    /** WSL only, and required there: every Windows account that can start processes in this distribution is trusted; no agent runs on the Windows side with access to it. */
    readonly windowsSideTrusted?: true;
  };
}
```

- **`command`:** element 0 is `process.execPath`, absolute and resolved (Node reports the executable's real path, so a `/usr/bin/node` that is a link to `/usr/bin/nodejs` is given as the target); Node's flags follow; the script, absolute; then the script's arguments. Compared element by element.
- **Bounds:** `command` 1–64 elements of 1–4,096 bytes; `env` at most 64 names matching `[A-Za-z_][A-Za-z0-9_]{0,127}`, string values at most 4,096 bytes, 64 KiB in all; `secretNames` at most 16 names of `env`'s syntax; `paths` at most 64 absolute paths of at most 4,096 bytes; `cwd`, `wrapper` and `serviceFile` absolute, at most 4,096 bytes; no lone surrogate, no NUL. A violation is a startup error (`MCPack: config.enforce…`) in either mode.
- **Names that change what Node or the gate loads** [DOCUMENTED; the list only grows]: any name starting `NODE_`, `LD_`, `DYLD_` or `npm_`, and `PATH`, `HOME`, `TMPDIR`, `ENV`, `BASH_ENV`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `OPENSSL_CONF`, `OPENSSL_MODULES`. They are never in `secretNames`: absent, or fixed.
- **`require: true`** (A-19): recommended for production, where a fallback would forward calls on real credentials unguarded; off by default, so a misconfigured laptop or test still starts, in watch.
- **`toolsCannotActAsGateUser`** is new in this draft (§8 item N5). In proxy mode the upstream is the gate's child and runs as the gate's user (`createProxyBackend`, `src/proxy.ts:241-256`), with the gate's file permissions: a filesystem or shell tool served through the gate could otherwise reach the journal and the key file on an agent's request, inside the rules the rulebook allows.
- **In the fingerprint** (§1.7): a digest of `config.enforce`, with `true` entries as `true` and string values as given. No secret is in the configuration, so none is in the fingerprint.

### 1.3 The launch chain, the credential, and the reference launchers (A-10; G-R3-B2, C-R3-4)

**The launch chain is root's.** `launcher.wrapper`, `launcher.serviceFile`, Node (`process.execPath`), the script (`process.argv[1]`, resolved) and the code it loads are the **trusted set** (§1.4): owned by root, not writable by group or others, under directories the same. The gate's own files (the journal, the key file's directory, the manifest, `paths`) are the **private set**. A unit file or property list owned by the gate would let the gate's user change how it is started, and a service manager refuses non-root property lists anyway.

**The credential** the upstream needs never passes through the caller, the configuration or a process's arguments. Two deliveries are supported:
1. **A gate-readable private credential file:** owned by the gate's user, mode 0600, in a directory of the gate's user's with mode 0700, outside the code tree, listed in `config.enforce.paths` (so the private-set checks cover it). The launcher reads it **after** it has replaced the environment.
2. **Service-manager delivery:** a system service manager that reads a root-only file as root and hands it to the service, such as systemd's `LoadCredential=` (the source root:root 0600; the service reads `$CREDENTIALS_DIRECTORY/<name>`). The same two-stage start as below reads it. Not tried here (§10).

A root-owned credential file that the launcher reads under `sudo` or `doas` is **not** supported: both run the launcher as the gate's user (`-u mcpack-gate`), so the read fails with `EACCES` (the combined draft's launcher did this).

**The reference launcher** for `sudo` and `doas` [the docs' text; DOCUMENTED]. `/usr/local/sbin/mcpack-gate-launcher`, root:root, mode 0755, in a root-owned directory:

```sh
#!/bin/sh
# Run by sudo or doas as mcpack-gate, with no arguments. Root-owned; so is everything it runs.
[ "$#" -eq 0 ] || exit 64
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME=/srv/mcpack-gate /bin/sh -c '
umask 077
cd /srv/mcpack-gate || exit 1
UPSTREAM_TOKEN=$(/bin/cat /srv/mcpack-gate/private/upstream-token) || exit 1
export UPSTREAM_TOKEN
exec /usr/bin/env -u OLDPWD -u PWD -u SHLVL /usr/bin/node /opt/mcpack-gate/gate.mjs'
```

- **A trusted environment first:** `env -i` drops whatever `sudo` or `doas` passed before any shell of the gate's reads a variable; the inner shell starts from `PATH` and `HOME` alone.
- **The credential:** read by `cat`, whose only argument is the path; held in a shell variable; exported. It is in no process's argument list (`/proc/<pid>/cmdline` is readable by other users; a process's environment is not).
- **The shell's own variables:** after `cd`, `dash` and `bash` export `PWD` and `OLDPWD` (the caller's directory, which varies), and `bash` adds `SHLVL`; the final `env -u` removes them. Tested on this machine (its Linux distribution under WSL2, with `dash` and `bash` as the shell, run from another directory with extra variables set): Node's environment was exactly `PATH`, `HOME` and `UPSTREAM_TOKEN`, its working directory the fixed one, and a call with an argument exited 64. Not tried under `sudo` itself, or on macOS (§10).
- **The matching configuration:**

  ```js
  enforce: {
    require: true,
    launcher: {
      wrapper: '/usr/local/sbin/mcpack-gate-launcher',
      cwd: '/srv/mcpack-gate',
      command: ['/usr/bin/node', '/opt/mcpack-gate/gate.mjs'],
      env: { PATH: '/usr/bin:/bin', HOME: '/srv/mcpack-gate', UPSTREAM_TOKEN: true },
      secretNames: ['UPSTREAM_TOKEN'],
    },
    paths: ['/srv/mcpack-gate/private/upstream-token', '/srv/mcpack-gate/gate.config.json'],
    declaration: { noAgentRunsAsGateUser: true, agentCannotBecomeGateUser: true, startedOnlyThroughLauncher: true,
                   toolsCannotActAsGateUser: true, approvalsFromElsewhere: true },
  }
  ```

- **The grant** (one line in a root-owned file under `/etc/sudoers.d`): `mcpack-agent ALL=(mcpack-gate) NOPASSWD: /usr/local/sbin/mcpack-gate-launcher ""`. The stdio client starts `sudo -n -u mcpack-gate /usr/local/sbin/mcpack-gate-launcher`. `doas`: `permit nopass mcpack-agent as mcpack-gate cmd /usr/local/sbin/mcpack-gate-launcher args`.
- **The layout:** the code (`/opt/mcpack-gate`, its `node_modules` included) is root's; the working directory and the private files (`/srv/mcpack-gate`: the journal, the manifest, the key file, `private/`) are the gate's user's, outside the code tree.
- **A system service** (an HTTP gate) runs the same two-stage start from a root-owned unit or property list with the gate's user set in it; `docs/enforce-mode.md` gives a systemd unit (with `LoadCredential=`) and a launchd property list.

**What enforce mode needs on macOS** [docs requirement; buildable]:
- **Node root-owned.** Homebrew's Node fails `owner`: Homebrew's prefix and its files belong to the administrator who installed it, who can write them, so a process of that account could change the gate's Node. Install Node for the gate from the official release archive, unpacked by root into a root-owned directory: `sudo mkdir -p /opt/mcpack-gate/node && sudo tar -xzf node-v22.<n>-darwin-arm64.tar.gz -C /opt/mcpack-gate/node --strip-components 1 && sudo chown -R root:wheel /opt/mcpack-gate/node && sudo chmod -R go-w /opt/mcpack-gate/node`; then `command[0]` is `/opt/mcpack-gate/node/bin/node`.
- **The code root-owned:** install it (as any user), then `sudo chown -R root:wheel /opt/mcpack-gate/app && sudo chmod -R go-w /opt/mcpack-gate/app`.
- **The launcher's directory:** root-owned, such as `/opt/mcpack-gate/bin`. `/usr/local` is not one on a Mac where Homebrew lives under `/usr/local` (its directories there belong to the administrator).
- **The private files** under a root-owned parent (`/Library/Application Support/MCPackGate`, or `/var/mcpack-gate`; `/var` is a root-owned link to `/private/var`, which the path check allows).
- **Then** `mcpack enforce check --wrapper … --script … --path …`, run as the gate's user, before the first start (§1.8).

**Package-manager installs** [docs requirement]:
- **npm:** `npm ci --omit=dev` into the code directory, then the ownership change above.
- **pnpm:** its `node_modules/.pnpm` layout uses symbolic links inside the code tree, which the walk follows when they resolve inside the trusted roots (§1.4); install with `--package-import-method=copy`, so no file is a hard link into a store another user owns (changing a hard link's owner would change the store's file, and a link back to the store would fail `owner`).
- **Yarn Plug'n'Play** is not supported in enforce mode in 2.0: there is no `node_modules` tree to walk, and its loader is a preload. Use `nodeLinker: node-modules`.
- **A link leading outside the trusted roots** (a global store, a home directory) fails `owner`, naming the link.

**On WSL** the trusted set, like the private set, must be on the distribution's own Linux file system: code under `/mnt/c` (a `drvfs` or `9p` mount) reports owners and modes Linux doesn't enforce (C-R3-4).

### 1.4 The checks

The order is the order of evaluation and of `reason`. **Fixed IDs [PUBLIC, STABLE]**, an open set: a later release may add one, and readers ignore IDs they don't know.

| ID | What it checks | `pass` | `fail` | `declared` | `unreadable` |
|---|---|---|---|---|---|
| `root` | The process's real, effective, saved and file-system user IDs: `process.getuid()`, `process.geteuid()`, and the four fields of `/proc/self/status` `Uid:` on Linux; on macOS the saved ID from `/bin/ps -o svuid= -p <pid>` (an absolute path, an argument array, never a shell) | None is 0, and all are equal | One is 0; they differ (a set-user-ID start); one can't be read (fail closed) | — | — |
| `privileges` | The gate's groups as the system resolves them (`process.getgroups()` named through NSS on Linux, `/usr/bin/id -Gn` on macOS, argument arrays) and, on Linux, `CapEff:` in `/proc/self/status` | No administrator group (`root`, `sudo`, `wheel`, `admin`), no group of a container runtime or virtual-machine manager (the list in `docs/enforce-mode.md`; [DOCUMENTED], it only grows), no effective capability | One of those groups; a non-zero `CapEff` | — | The groups or `/proc/self/status` can't be read |
| `ancestor_user` | Every ancestor process, from the parent to the top of the tree (PID 1, or the PID namespace's PID 1, excluded): its real, effective and saved user IDs | No ancestor has the gate's user ID among them | An ancestor runs as the gate's user: a stdio client of the gate's user (T-J4 (i)), a launcher that doesn't `exec`, a shell or user-level service manager of the gate's user; a process that vanished mid-walk three walks running | — | Ancestors' IDs can't be read (`hidepid`) |
| `owner` | The private and trusted sets: owners of each path, of each component of the path as given and as resolved; on WSL, the file system each path of either set lives on | Private paths are the gate's user's, under components that are root's or the gate's user's; trusted paths, and every component above them, are root's; no private path inside the code tree; on WSL, every path of both sets on the distribution's own (Linux) file system | Another owner; a private leaf that is a symbolic link; a link in the code tree leading outside the trusted roots; a missing path (except the journal directory before its creation, whose parent is checked); on WSL, a path of either set on Windows storage (a `9p` or `drvfs` mount in `/proc/self/mountinfo`) | — | `lstat` failed with `EACCES` |
| `mode` | The same sets' permissions, and on macOS their ACLs (`/bin/ls -lde`), the key file's included | Private paths have no group or other bit (`mode & 0o077 === 0`; on Linux this also masks every named ACL entry); trusted paths and every directory component aren't writable by group or others (`mode & 0o022 === 0`); no macOS ACL **allow** entry grants another user or group anything on a private path, or a write on a trusted one (**deny** entries, such as the system's own `group:everyone deny delete`, are ignored) | A group or other bit on a private path; a component or trusted path writable by group or others (a sticky directory such as `/tmp` included); such an ACL allow entry | — | as `owner`; ACLs that can't be listed |
| `launcher` | `config.enforce.launcher` against the process (§1.2): `process.cwd()`, the command line, the environment | Equal | Any difference; a `true` value for a name not in `secretNames`; `config.enforce` missing | — | — |
| `sudo` | `/etc/sudoers`, the files its `@include`, `#include`, `@includedir` and `#includedir` lines name, `/etc/doas.conf`: effective grants, after aliases, group membership (NSS) and the `Defaults` that apply (global, user-, run-as-, host- and command-scoped) | Every file readable and judged, and no grant lets another user run anything as the gate's user except `launcher.wrapper` with no arguments and no caller environment that changes what Node or the gate loads | A grant to run as the gate's user, its user ID, or a group it belongs to (`(:group)`), for anything else; a launcher grant that allows arguments (no `""`; `doas` without bare `args`), passes the caller's environment (`SETENV`, `doas` `keepenv` or `setenv`), or to which a `Defaults` applies `!env_reset`, `setenv`, or `env_keep` of a loader name (§1.2's list); a `doas` rule with no target; a readable line the reader can't judge | A grant whose run-as list is `ALL` or root, explicit or by default (`agent ALL=ALL`), or a `doas` rule `as root`: an administrator's right (FU-15) | A file that can't be read |
| `wsl` | `/proc/sys/kernel/osrelease` contains `WSL` (any case; this machine: `6.6.87.2-…-WSL2`), or `/proc/sys/fs/binfmt_misc/` has an entry starting `WSLInterop` | Not WSL | WSL, and `declaration.windowsSideTrusted` not `true` | WSL with `windowsSideTrusted: true`: a Windows-side process may start a process in the distribution as a chosen user, so the trusted Windows accounts are the operator's word (§1.11 item 3) | `/proc` can't be read |
| `developer_approver` | `config.developerApprover` | Not configured | Configured: a same-user convenience (TM-64; Q3: "the developer approver means watch mode") | — | — |
| `declaration` | `config.enforce.declaration` | Present, every required statement `true` | Missing, or a statement not `true` | — | — |

**The private set** (owned by the gate's user, no group or other access; ADR-001 §4.8 (a); T-J5):
- the journal directory (`journal.dir`, mode 0700) and **every existing entry** of it and of its `duties/` and `approver/` subdirectories (the journal file, lock and heartbeat files, the approver socket): not symbolic links, the gate's user's, files with no group or other bit, directories 0700;
- the key file's **directories**, when the key provider is `fileKeyProvider`: the provider keeps its path internal, so core records it in an internal `WeakMap` when the provider is made. The key file itself stays the provider's to check: a bad owner or mode refuses startup as today (`src/keys/file-provider.ts:56-74`); its macOS ACLs are checked by `mode` beside that;
- the manifest file (`config.manifest.file`);
- every path in `config.enforce.paths`, the launcher's credential file among them.

**The trusted set** (owned by root, not writable by group or others, under directories the same): `process.execPath`; `launcher.wrapper`; `launcher.serviceFile`; the script (`process.argv[1]`, resolved); and **the code tree it loads:** the script's directory and the `node_modules` directories Node resolves the gate's imports from (MCPack's package among them, found from `import.meta.url`), walked in full: every file and directory root's and not writable by group or others; a symbolic link followed only when it resolves inside these trusted roots; at most 100,000 entries (more fails the check). The walk confirms at startup what the launch chain relied on.

**How each path is checked:**
- Each component of the path **as given** is `lstat`ed; a component that is a symbolic link must itself be root's (or, among the private set's parents, the gate's user's), in a checked directory. Then each component of the path **as resolved** (`realpath`) is checked. Links among the parents (macOS `/var`, `/tmp`) are allowed this way.
- A private leaf is `lstat`ed: not a symbolic link.
- **Where MCPack reads the file** (the manifest; the key file through its provider), it opens it with `O_NOFOLLOW` and checks the descriptor with `fstat` (owner, mode) before reading, as `fileKeyProvider` already does (`src/keys/file-provider.ts:69-74`). The manifest reader today checks only "is a regular file" (`src/manifest/manifest.ts:452`). For the manifest, `O_NOFOLLOW` and the descriptor check apply only while the configured mode is `'enforce'`: a symbolic-linked manifest (`ELOOP`) is then read without them, and the copy runs in watch, `reason: 'owner'` (or refuses under `require`); a configured-watch deployment reads it as today.

**The `sudo` and `doas` reader** [code INTERNAL, behaviour as stated]. It judges effective grants: user, run-as, host and command aliases defined in the files read are resolved; group lists (`%group`, `(:group)`) are matched through NSS; included files are followed; every `Defaults` that applies to a grant is evaluated for it. Test vectors (gate user `mcpack-gate`, uid 997, in group `mcpack-gate`; `launcher.wrapper` `/usr/local/sbin/mcpack-gate-launcher`):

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
| 15 | `permit nopass agent as mcpack-gate cmd /usr/local/sbin/mcpack-gate-launcher` (doas) | `fail`: any arguments are allowed |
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
| `privileges` | `process.getgroups()`, names through NSS, `CapEff:` | `/usr/bin/id -Gn` (no capabilities) | as Linux |
| `ancestor_user` | `/proc/<pid>/status` (`PPid:`, `Uid:`) | `/bin/ps -o ppid=,uid=,ruid=,svuid= -p <pid>` up the chain | as Linux, inside the distribution |
| `owner`, `mode` | `lstat`, `fstat`, `realpath` | the same, and `/bin/ls -lde` for ACLs | as Linux; both sets on the distribution's own file system (`/proc/self/mountinfo`) |
| `launcher` | `process.cwd()`, `execPath`, `execArgv`, `argv`, `env` | the same | the same |
| `sudo` | `/etc/sudoers`, its includes, `/etc/doas.conf`, NSS | `/etc/sudoers`, `/usr/bin/id` | as Linux |
| `wsl` | `pass` | `pass` | `declared` with `windowsSideTrusted`, else `fail` |
| Native Windows | refused already (`src/journal/dir.ts:73-77`, `src/serve.ts:592-594`) | — | — |

**Known limits** (`docs/enforce-mode.md`): a gate whose parent exited before the check was reparented to PID 1 (or a subreaper) and shows no starter; a gate in a PID namespace sees only that namespace's ancestors. The declaration covers both. The board's runs on WSL and macOS (§1.11) stay the acceptance for those platforms; seams don't replace them.

### 1.5 Startup order (G-R3-B1, C-R3-1; not covered, item 4)

**Today:** proxy mode starts its upstream first (`src/proxy.ts:338`) and wrap mode connects the wrapped server first (`src/wrap.ts:71`); then `assemble` validates the configuration against the served tools (`src/serve.ts:577-706`); only then does `startAssembled` load the keys, compute the fingerprint and open the journal (`:2217-2238`), whose startup batch commits the writer record (`src/journal/file-store.ts:1667-1702`). The combined draft moved the journal ahead of the upstream, but the fingerprint and the policy hash are made from what `assemble` builds, and its writer record was committed before the upstream could fail.

**What the policy hash depends on.** The normalised rulebook holds each measure's, target's and condition's argument as a JSON pointer resolved through the tool's `inputSchema` (`resolveSchema`, `src/rulebook/validate.ts:247`, used at `:356`, `:484`, `:500`, `:527`), and the policy hash is the digest of that form (`:838-840`). A proxy upstream gives its schemas only once it is running. The manifest pins each tool's schema by digest (`src/manifest/manifest.ts:125`), and the served tools must match the pins exactly, both ways (`checkToolSurface`, `:719-753`). So the policy hash is fixed by the sealed manifest once the tools pass that check, but it can't be computed before the upstream starts. The fingerprint leaves it out and the pin binds it (A-22; §1.7).

**The order, in all three modes:**
1. **The configuration snapshot and its unknown-key check,** before anything else (`src/proxy.ts:335-336` already; build and wrap mode move theirs, `readOptions` at `src/serve.ts:577`, ahead of the backend).
2. **The pre-flight** (synchronous; no tool definitions): the configured mode; the manifest, read (with §1.4's descriptor checks in configured enforce) and sealed (`src/serve.ts:579-582`); the journal and evidence configuration; `gated`; the store guard and the sealing check, in both modes (§2.9); keys required; the identity snapshot and the static principal's rules; the role snapshot against the tool names the manifest pins for this deployment's upstream (`'local'`, `'wrap'`, or the proxy upstream's ID); **the rulebook's shape pass:** everything `normaliseRulebook` checks except what resolves through a schema (tool names, roles, approvers, caps, admission, dead letters); the developer approver; hold events; the risk engine's shape; hook versions (`checkHookVersions`); `config.enforce`. Everything the fingerprint reads is known now (`fingerprintInput`, `src/manifest/fingerprint.ts:205-227`, without `policyHash`).
   - **Build mode:** the tools are local, so the pre-flight also checks them against the pins.
   - **Without a manifest** (a roles-only deployment, which has no journal; a test with an injected store): no pins and no journal step, so the order stays as today's.
3. **The separate-OS-user check** (asynchronous, metadata only), when configured enforce and gated. Under `require: true` a failed check stops here.
4. **The keys** (moved from `startAssembled`, `src/serve.ts:2217`; the key file's descriptor checks as today), then **the fingerprint**, from the pre-flight and the keys.
5. **The journal's checks and the reservation** (`openJournal`'s first part): the filesystem check, the directory, the lock files, the shared presence lock, the lock self-check, the `fsync` probe, the checkpoint store's anchor; then `open`: recovery, the generation and fingerprint checks (`src/journal/file-store.ts:1588-1594`), **the mode record's checks** (§1.7 R1), the switch path (`:1596-1602`; exclusive presence, closings, the announcement, which fixes the mode, R6); and, under the startup lock, **the reservation** (R2), in one batch with the first checkpoint and a `gap` record when those are due (today's startup batch, `:1667-1702`, without the writer record). Then the anchor's extension (ADR-001 §4.5 step 3, `src/serve.ts:1872`), now before the writer record on every startup, as on a switch startup today. **A copy refused here has started nothing.**
6. **The upstream starts** (proxy mode, `createProxyBackend`), or the wrapped server connects (wrap mode, `createWrapBackend`), and its tools are listed. Build mode: nothing.
7. **The tool-dependent assembly** (`assemble`'s remainder): the served tools against the pins (drift refuses), the rulebook resolved through the served schemas, **the policy hash**, the engine and the gate.
8. **Activation** (§1.7 R3–R5): under the startup lock, the writer record and the pin, with the policy hash, in one batch; for a hand-over to the other mode, first the announcement and exclusive presence.
   - **A refusal in steps 6–8** withdraws this copy's reservation (best effort), closes the journal and stops the upstream, in that order.
9. **The rest of `startAssembled`** as today (`src/serve.ts:2240-2291`): the clock reset, evidence, hold events, duties.
10. **The startup lines** (§1.6), once the copy is ready to serve; the hourly timer starts.
- **Files created after the check** (the journal directory when missing, its lock and heartbeat files, the approver socket) are created by this user, 0700 or 0600, under checked directories.
- **The keyless early return** (`src/serve.ts:2214`): a deployment without keys has no rulebook and no journal, so it is ungated and the check doesn't run. It still reports `copy.mode` and `copy.enforcement`.

### 1.6 The report: log lines, metric, writer record

**The startup line [DOCUMENTED],** stderr, never stdout (stdio's stdout is the protocol), once per copy when the check ran:

```
MCPack: enforce check: root pass; privileges pass; ancestor_user pass; owner pass (12 paths); mode pass; launcher pass; sudo unreadable (the declaration covers it); wsl pass; developer_approver pass; declaration pass. Tamper alarm: remote. This copy enforces.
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
| `owner` | `<path> belongs to user <uid>, not <expected owner>` / `<path> is a symbolic link` / `<component> belongs to user <uid>` / `<link> in the code tree leads outside it` / `<path> is on Windows storage` / `the code tree under <dir> has more than 100,000 entries` |
| `mode` | `<path> has mode <octal>; it must have no group or other access` / `<component> is writable by group or others` / `<path> has an ACL entry allowing another user or group` |
| `launcher` | `the working directory isn't config.enforce.launcher.cwd` / `the command line differs from config.enforce.launcher.command at element <n>` / `the environment has <n> names config.enforce.launcher.env doesn't list` / `…lacks <n> it lists` / `…has <n> values that differ` / `<name> may take any value but isn't in config.enforce.launcher.secretNames` |
| `sudo` | `<file>:<line> lets another user run something other than the launcher with no arguments as the gate's user` / `<file>:<line> can't be judged` |
| `wsl` | `this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true` |
| `developer_approver` | `config.developerApprover is set; the developer approver is a same-user convenience` |
| `declaration` | `config.enforce.declaration is missing or not every statement is true` |

- **The hourly timer** runs on Node's monotonic timers (never `Date.now`; D-18-51, WSL2's clock steps), is `unref()`ed, and stops in `destroy()` step 1 (v1 §15.1).
- **Configured watch** logs once at startup, never hourly: `MCPack: watch mode (config.mode): this copy records what enforce mode would do and blocks nothing on risk.`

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

- **The shape check** (`format.ts:578`, `checkWriter` `:393-411`) accepts exactly the new keys (`WRITER_KEYS`) or exactly the old ones (`WRITER_KEYS_V0`, a writer record written on unreleased `main` before Phase 21, read as `{ requested: mode, checked: false, reason: null }`), and refuses an inconsistent report:
  - `mode` is `'enforce'` or `'watch'`; `reason` is null or 1–64 bytes of `[a-z_]`;
  - `requested: 'watch'` needs `mode: 'watch'`, `checked: false` and `reason: null`;
  - `mode: 'enforce'` needs `requested: 'enforce'` and `reason: null`;
  - `requested: 'enforce'` with `mode: 'watch'` needs `checked: true` and a `reason`: only a failed check makes it.
- A journal written by 21A can't be read by earlier code from `main` (the record is closed; B-21A-4).
- `reason` is an ID only, never a path or detail: the log line has those.

### 1.7 One effective mode per generation: the reservation, the pin and the hand-over (A-9, A-22; G-R3-B1, G-R3-M3, C-R3-1)

**The mode record** [journal format; A-16]: one state key, `mcpack/mode`, written only under the startup lock (the journal's write lock, `lockForStartup`, `src/journal/file-store.ts:1492-1495`) by compare-and-set on its version, and restated by compaction as `mcpack/writers` is:

```ts
// [journal format] The value of the state key mcpack/mode.
interface ModeRecord {
  readonly v: 0;
  /** The highest generation that has activated: its effective mode, and the policy hash its copies decide under. */
  readonly pinned: {
    readonly generation: number; readonly mode: 'enforce' | 'watch'; readonly policyHash: Digest;
    readonly writer: number; readonly at: number;
  } | null;
  /** A newer generation on its way: reserved before its first copy's upstream started, or announced once it can't go back. */
  readonly next: {
    readonly generation: number; readonly mode: 'enforce' | 'watch'; readonly writer: number;
    readonly state: 'reserved' | 'announced';
    /** 'reserved' only: the gate time the reservation lapses. null when announced. */
    readonly until: number | null;
    readonly at: number;
  } | null;
}
```

`next.generation` is always above `pinned.generation`. A journal always has a manifest (`JOURNAL_NEEDS_MANIFEST`, `src/serve.ts:1507`), so a generation is never null. A journal written before Phase 21 has no record: its highest generation counts as pinned `'enforce'`, the only mode `resolveGateMode` allowed (`src/identity/config.ts:150-159`), and as no 21A copy shares its fingerprint (B-21A-5), only its mode is ever read.

Gate times are the gate clock's (shared across copies, never below its high-water mark), never `Date.now`. For a copy of generation `g` whose effective mode is `m`:

- **R1, the checks** (step 5, read-only, after the generation and fingerprint checks and before the switch path; and again at activation). Refused, in this order:
  - (a) `pinned.generation` is `g` and `pinned.mode` isn't `m`;
  - (b) `next` is `'announced'` for a generation above `g`: as a lower generation, with today's refusal (`lowerGenerationRefusal`, `src/journal/file-store.ts:1592`) naming that generation;
  - (c) `next` is `'announced'` for `g` with another mode;
  - (d) `next` is `'reserved'` for `g` with another mode, and its `until` hasn't passed.
- **R2, the reservation** (step 5, under the startup lock, once R1 passes, when `pinned.generation` isn't `g`): `next` becomes `{ g, m, writer: this copy's, 'reserved', until: now + 120,000 ms }` [the lease: DOCUMENTED, `MODE_RESERVATION_MS`] when `next` is absent, a lapsed reservation, a reservation of a lower generation, or a reservation of `(g, m)`. An announcement of `(g, m)` stays as it is (R4 resumes it). When `next` is a live reservation of a higher generation, this copy writes none and goes on as it would without one. When `next` announces a lower generation, this copy first waits for exclusive presence as R4 step 2 does; holding it, the announcement is stale (its copies are gone) and is replaced. **A refusal in steps 6–8** deletes this copy's own reservation under the startup lock, best effort; otherwise the lease ends it. **So a copy whose upstream fails, or whose tools drifted, never pins a mode** (G-R3-B1).
- **R3, activation** (step 8, under the startup lock, after catching up): R1 again, then:
  - `pinned.generation` is `g`: its `policyHash` must equal this copy's, or startup is refused (a copy of another MCPack version that normalises differently, or a rulebook resolved against other tools, can't decide beside it). This copy writes its writer record alone.
  - **The first activation of `g`,** when the previous generation's mode (`pinned.mode` for a lower `pinned.generation`; `'enforce'` for a journal from before Phase 21) is `m`, or there is no previous generation: one batch: the writer record, `pinned = { g, m, policyHash, writer, at }`, and `next` cleared when it named `g`. Older copies learn of it at their next catch-up and drain, as today (`docs/journal.md` "A newer configuration"), fenced by R5.
  - **The first activation of `g` when the previous generation's mode isn't `m`:** R4.
  - A copy of `g` whose reservation lapsed and was taken by a copy of the other mode is refused by R1 here, and stops its upstream (fail closed).
- **R4, a hand-over to the other mode** (C-R3-1; replaces the combined draft's one quiet second, G-R3-M3):
  1. **Announce** (skipped when `next` already announces `(g, m)`: after a crash, or on a key-switch startup, R6): under the startup lock, `next` becomes `{ g, m, writer, 'announced', until: null }`. From this record on, older copies are superseded exactly as by a newer writer record (`onSuperseded`, `src/journal/file-store.ts:1276-1286`, now also on an announcement): each drains (`startDrain`, `src/serve.ts:1740-1765`): no new gated call (`journal.superseded`), its dispatched calls and runs on approval finish, its journal flushes, it exits with code 75. An older copy that starts is refused (R1 (b)). An announcement is never withdrawn: to leave a hand-over unfinished, start a newer generation (R2's last case).
  2. **Wait for every other copy to exit:** release the shared presence lock and take it exclusively, retrying as a key switch does (`takePresenceForSwitch`, `src/journal/switch.ts:103`), for up to 60,000 ms [DOCUMENTED, `HANDOVER_WAIT_MS`]; on each busy retry the mode record is read again, and once `pinned` names `(g, m)`, another copy of `g` completed the hand-over: take presence shared and activate as R3's first case. Every running copy holds `presence` shared (`takePresence`, `src/serve.ts:1724-1728`), so holding it exclusively means every older copy has exited: its dispatched calls have settled (the drain waits for every backend call, recorded or not: each is counted, `src/serve.ts:736`, and the drain waits for the count to reach 0, `:1751`), its queued batches have been written or refused (`destroy` closes the journal last), and no unrecorded watch dispatch (§2.7) is in flight.
  3. **Activate:** with exclusive presence, under the startup lock: the writer record, `pinned = { g, m, policyHash, … }` and `next` cleared, in one batch; then presence goes back to shared, and the copy serves.
  - **Past the wait,** startup is refused with the hand-over text; the announcement stays durable, so the older copies keep draining, and the next start of a copy of `g` in mode `m` continues from step 2.
  - **The cost** [documented]: from the announcement until activation no copy serves gated calls: older copies refuse them (`journal.superseded`), and the new generation doesn't serve yet. It lasts until every older copy has finished its calls in flight, bounded by their handler timeouts (30 s by default).
- **R5, the fence for ordinary batches** (every hand-over, same mode or not): a batch that lets a call run or holds it (`isOrdinaryBatch`, `src/evidence/buffer.ts:124-133`) is refused with `journal.superseded` once the writer's catch-up under the write lock (`beforeWrite`, `src/journal/file-store.ts:1414-1449`) has found a newer generation's writer record or announcement. Today such a batch, queued before its copy learnt of the newer generation, is still written after it: the drain refuses only later commits (`src/serve.ts:1658`), and the writer takes its queue after catching up (`src/journal/writer.ts:528-535`). The refusal is never read as D9 in watch (the draining hook answers `watch: false`, `src/serve.ts:782`). A watch copy dispatching unrecorded (§2.7) catches up at most once a second before such a dispatch, so it learns of an announcement within about a second though it writes nothing.
- **R6, key-switch startups:** the switch path holds exclusive presence (`src/serve.ts:1837-1847`) and defers the writer record (`src/journal/file-store.ts:1676`, `:1998-2003`). Its announcement batch (`announceSwitch`, `:1980-1996`) also writes `next = { g, m, 'announced' }`: the switch can't be undone, so the intended generation and mode survive a crash between the announcement and activation (C-R3-1). Activation (step 8, after the upstream) writes the writer record and the pin as the deferred batch, then exclusive presence becomes shared (`src/serve.ts:1890-1894`). The copy keeps exclusive presence while its upstream starts; another copy starting meanwhile waits for shared presence for 10 s and is refused (`PRESENCE_BUSY`, `src/serve.ts:1515`), as during a switch today.

**The races,** each decided under the startup lock by R1's re-check:
- two first copies of `g` in one mode: both reserve; the first to activate pins; the other writes its writer record alone;
- two first copies of `g` in different modes: the later is refused by R1 (d) before its upstream starts; if the earlier's lease had lapsed, the later reserves, and the earlier is refused at activation;
- a copy of `g+1` while `g`'s hand-over waits: it waits for exclusive presence before reserving; whichever activates first is pinned, and the other re-checks: a `g` copy finding `g+1` announced is refused (R1 (b)); a `g+1` copy finding `g` pinned takes `g`'s mode as the previous one.

**The texts** [DOCUMENTED]:
- **(a), (c):** `MCPack: generation <g> of this deployment runs in <pinned> mode (<pinned by writer <n> | announced by writer <n>>), but this copy would run in <mine> mode (<the failed check's ID, or "config.mode">); copies of one generation never mix modes. Start it as the first copy was started, or start a new generation. See docs/enforce-mode.md.`
- **(d):** `MCPack: a copy of generation <g> (writer <n>) is starting in <other> mode, and this copy would run in <mine> mode; copies of one generation never mix modes. Start it as that copy was started, or start a new generation. See docs/enforce-mode.md.`
- **The policy hash:** `MCPack: generation <g> decides under policy <pinned>, but this copy's rulebook, resolved against the tools it serves, hashes to <mine>; every copy of a generation runs the same MCPack version and rulebook. Start a new generation. See docs/journal.md.`
- **The hand-over:** `MCPack: generation <g> is taking this deployment over in <m> mode from generation <p> (<p's mode> mode), and older copies are still finishing their calls; this copy stopped waiting after 60 s. Start it again: the older copies exit by themselves when their calls in flight settle, or stop them. See docs/enforce-mode.md.`

**The fingerprint** (A-22; B-21A-5): `fingerprintInput` becomes `fingerprint: 2`, leaves out `policyHash` (`src/manifest/fingerprint.ts:212-214`), and gains `mode` (the configured mode) and `enforce` (§1.2's digest).
- **The configured mode is fingerprinted,** so copies of one generation share it, and changing `config.mode` is a configuration change: a new generation, as for any other (`docs/journal.md` "Configuration generations").
- **The effective mode is pinned, not fingerprinted:** the journal refuses another fingerprint at the highest generation (`src/journal/file-store.ts:1593`), so an effective mode there would refuse a solo fallback too, which Q1 says falls back.
- **The policy hash is pinned, not fingerprinted:** it can only be computed after the upstream (§1.5); the pin compares it at activation, which keeps today's protection against two copies of one generation deciding under different policies.

**Why one mode** (both earlier reviews asked for it; the CTO chose the pin): a caller reaching a fallen-back copy gets the protected upstream action at once, and nothing an enforce copy checks later undoes it; watch plans would take enforce's deployment-wide admission slots (`admission/deployment`, `src/plans/plan-store.ts:100`). **Rehearsals:** a watch rehearsal of a protected deployment runs as its own deployment (its own `deployment.id`, journal, keys and, where the upstream acts on real systems, test credentials), or as a configured-watch generation before the enforce one, never beside it.

**Getting back to enforce** after a fallback pinned `'watch'`: fix the cause and start a new generation (a mode change, so through R4). The pin is never cleared in place.

### 1.8 `mcpack enforce check` **[PUBLIC, STABLE]** exit codes; output [DOCUMENTED]

```
mcpack enforce check [--journal <dir>] [--keys <file>] [--manifest <file>] [--wrapper <file>] [--service-file <file>] [--script <file>] [--path <p>]... [--json]
```

- **A dry run of the file and account checks,** run as the user who runs it, meant to be run as the gate's user before the first start: `root`, `privileges`, `owner`, `mode`, `sudo` (judged against `--wrapper`), `wsl`, over the paths given (`--wrapper`, `--service-file`, and `--script` with its code tree, in the trusted set; the rest private).
- **It can't run** `ancestor_user`, `launcher`, `developer_approver` or `declaration`: they are about the gate's own process and configuration. It prints them as `not run here`, a CLI-only word that never appears in the gate's report.
- **Exit codes** (v1 §13.3's shared set): 0 no check it ran is `fail`; 1 a check failed; 2 usage error; 4 I/O error other than a permission refusal (which is `unreadable`). **Exit 0 still lists** every `unreadable`, `declared` and `not run here` item, each on its own line, so a clean exit never reads as "everything verified".
- `--json`: `{ "checks": [{ "id", "status", "detail" }] }`, [DOCUMENTED] in 2.0 (a stable machine interface is deferred, `21-CONTEXT.md` "Deferred Ideas").
- **`mcpack journal verify`** gains, additively: one `writer:` line per writer record in the file (`writer 3, generation 7, mode watch, requested enforce, reason ancestor_user`), one `mode:` line for the mode record (`mode: generation 7 pinned watch (writer 3); next: generation 8 enforce announced (writer 5)`), and `writers` and `mode` keys in `--json`. No command prints writer records today (`docs/journal.md`, "`journal verify`").

### 1.9 Approvals from another device or account (Q3; FU-14)

- **The channel:** verified approver tokens (the approver audience, `src/approver/listener.ts:51-56`) to the approver listener.
- **A connector beside MCPack** (a chat tool's bot; `runApprovalConnector`, `src/approver/connector.ts`) runs as the gate's user and uses the **Unix socket** in the journal directory. The client checks, before each request, that the socket is its own user's, not a symbolic link, in a mode-0700 directory of its own (v1 §7.1): that authenticates the listener before any token is sent.
- **From another machine,** a TLS-terminating proxy, run as the gate's user, whose backend is **the same Unix socket,** never a loopback port: the socket's directory is the gate's alone, so across a restart or a listener-duty failover nothing else can take the backend (TM-62), and the proxy can't hand an approver's token to an impostor. The proxy's certificate authenticates it to the approver.
- **The listener's TCP mode** (loopback, `src/approver/listener.ts:612-624`) stays for tests and same-user development; `docs/enforce-mode.md` says a real approver token never goes to a loopback port, which any local process can take first, also after a restart.
- **The temporary-directory fallback is refused in enforce** (A-14): when `<journal.dir>/approver/approver.sock` would be over 103 bytes, the listener falls back to `<tmpdir>/mcpack-<uid>/<deployment.id>.sock` (`src/approver/listener.ts:151-166`), under a world-writable parent the check rejects. An enforce copy's `createApproverListener()` refuses it [DOCUMENTED]: `MCPack: the approver socket would be under a temporary directory; give createApproverListener({ socketPath }) a path under a directory the enforce check accepts, or shorten journal.dir.` A given `socketPath`'s directory is held to the private set's rules there.
- **The developer approver means watch mode** (`developer_approver`, §1.4).
- **A guide and an end-to-end test from a separate account** (§1.11's CI job): an approval from a third account through the TLS proxy and the socket with a verified approver token; a caller's MCP token and a self-approval refused (AP-6); a listener-duty failover between two copies (the socket replaced by rename, `src/approver/listener.ts:19-30`) never makes the proxy or the client send a token to anything but the gate; a process that tries to take the backend during a restart receives no credential.

### 1.10 Internal test seams [INTERNAL]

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

The mode record's waits take the journal's existing seams (`journalIo.switchWaitMs` and its sleep), and two new ones: `reservationMs` and `handoverWaitMs`. No public option enforces as the same user (Q2 (a)): no override, no environment variable, no test-only public flag. `require` only makes a failed check refuse; it never makes one pass. The example and every same-user run are watch mode, and say so (Q2).

### 1.11 Tests, the CI job, and what unlocks `sameUserCheckReady` (Q14)

**Unit tests through the seams (EN):** every row of §1.4's table and each status of each check; the `sudo` and `doas` vectors 1–21; the private and trusted sets; path components as given and resolved; journal entries; the code-tree walk, a link inside the trusted roots followed and one leading out refused, and the entry limit; WSL storage for a private and for a trusted path; macOS ACL allow and deny entries; `ELOOP` on a manifest; the order of `reason`; the startup, fallback, `require`, mode-record and hand-over texts; the hourly repeat on a fake timer, stopped by `destroy()`; the metric; the writer record (old and new; each inconsistent report refused); the keyless early return; a descriptor check that lowers the mode after the path check passed; `mcpack enforce check`'s exit codes and its listing of unverified items on exit 0; `journal verify`'s `writer:` and `mode:` lines.

**The launcher (LA):** the reference launcher run by a test as another user (the CI job) and through the seams: Node's environment is exactly `PATH`, `HOME` and the token; no process's arguments contain the token (the CI job reads `/proc/<pid>/cmdline` of every process the launch made); an argument exits 64; a root-owned credential file is unreadable to it (the documented failure); the configuration of §1.3 passes `launcher` as it starts.

**The startup order and the mode record (PIN):** a refused journal step starts no upstream (a counting upstream: zero starts); a failed upstream start and a tool drift each leave no writer record and no pin, and withdraw the reservation; a reservation's lease lapsing, then taken by the other mode, refusing the first copy at activation; a live reservation of the other mode refusing a second copy before its upstream starts; two copies started at once in each mode; the policy-hash comparison at activation; a hand-over in both directions, with a call in flight in an older copy (a handler held for 5 s): the new generation serves only after that call settled and its copy exited, and the older copy's queued batch after the announcement is refused (`journal.superseded`); a watch copy in D9 dispatching unrecorded learns of an announcement within a second; the hand-over wait timing out and a second start completing it; a crash after the announcement (the next start continues it; a copy of the other mode is refused); a key-switch startup (the announcement fixes the mode; a crash before activation keeps it); a torn startup batch; a copy killed after the reservation's `fsync`; compaction restating the record; a journal from before Phase 21 read as pinned `'enforce'`.

**The ADR-001 tests:**

| Test | How |
|---|---|
| T-J2 | A rewritten journal with a declared remote store (a test store, `location: 'remote'`): startup refuses in configured watch, in a fallback to watch, and in enforce |
| T-J4 (i) | The CI job: the gate started by a client of its own user, over a private fixture of that user's (so it reaches startup): watch, `reason: 'ancestor_user'`; the log line, metric and writer record captured; with `require: true`, startup refused |
| T-J4 (ii) | The CI job: gate user `mcpack-gate`, unprivileged agent user `mcpack-agent`; private files owned by the gate user, code and launch chain owned by root; the reference launcher started through the grant of §1.3: enforce |
| T-J4 (iii) | The gate as a service account started by the system service manager from a root-owned unit (a transient system service where the runner allows it; else through the seams, and in the board's runs): enforce |
| T-J4 (iv) | A verified remote store and the same user: watch; `Tamper alarm: remote` |
| T-J4 (v) | A declared store unreachable, or failing the comparison: startup refused in all three modes (configured watch, fallback, enforce) |
| T-J4 (vi) | The reference file sink's store: `Tamper alarm: local (not off-machine)`; the mode unchanged |
| T-J4 (vii) | A store with no checkpoint and a journal with records: refused until `enableCheckpointsAtSeq`, in all three modes |
| T-J5 | The manifest, a `paths` entry (the credential file included) or the key file's directory owned by another user or with group or other access; a launch-chain or code file not root's, or writable by others; a directory component writable by others: watch, the path named. **The key file itself** with a bad owner or mode refuses startup, as `fileKeyProvider` does today |
| T-J6 | An argument or variable outside the launcher's set (`--require`, `NODE_OPTIONS`); a `sudo` or `doas` grant naming the gate's user for another command, or the launcher with arguments or the caller's environment (through the seams: the gate's user can't read `sudoers` on the runner): watch, the reason named |

**The CI job** (`separate-user`, Linux; a new job in `.github/workflows/ci.yml`): creates `mcpack-gate`, `mcpack-agent` and `mcpack-approver`; installs the example's code, Node's link target and the reference launcher root-owned; puts the private files and the credential file (`/srv/mcpack-gate/private/upstream-token`, `mcpack-gate`, 0600, in a 0700 directory) in place; adds the one grant of §1.3; runs the example's agent as `mcpack-agent`. The runner's own passwordless `sudo` is an administrator's right (FU-15; the board's note on Q2), and the agent never runs as the runner, so the declaration is true. The enforce example's approver uses a verified approver token for `mcpack-approver`, through the TLS proxy and the socket, not the developer approver. macOS user creation in CI is a spike in the CI plan; the board's macOS run covers macOS either way.

**The example says what it runs in** (Q2): `npm run example:e2e` prints `watch mode: this run's agent and gate share a user, so the gate records and blocks nothing on risk (docs/enforce-mode.md)` before its checks. Its watch run has its own ready condition: `metrics().copy.mode` is `'watch'`, so it doesn't wait for an approver listener (today the example waits for `whenActive()`, `examples/e2e/gate.ts:169-175`, which rejects in watch, §2.6). Its enforce flow runs in the CI job.

**What the board sees before `sameUserCheckReady` becomes `true`** (Q14, carry 1). This acceptance is separate from the live test after the phases (§7.2), and the platform runs are judged separately from the seam tests:
1. The `separate-user` CI job green, with an unprivileged agent account.
2. T-J2, T-J4 (i)–(vii), T-J5 and T-J6 passing.
3. **An early check, before `docs/enforce-mode.md` claims anything for WSL:** whether a Windows-side process can start a process in the distribution as a chosen Linux user without a password (`wsl.exe -u <user>`). Until it is done, the guide says "unverified", and WSL needs `windowsSideTrusted`.
4. **One run by the board on its WSL machine and one on macOS,** each following `docs/enforce-mode.md` from a clean account: the gate user created, the launcher and grant installed (on macOS, with a root-owned Node as §1.3 says), `mcpack enforce check` run, then the gate started by the agent's account through the grant (C-R3-4: the grant verified on all three platforms, Linux being the CI job). Each run captures: the requested and effective mode, the reason, the startup or fallback line, `metrics().copy`, the writer record and the mode record (`mcpack journal verify`), and the launcher's environment check.
5. Then, only on the board's explicit acceptance, one commit in 21A's last plan: `package.json:30-33` (`sameUserCheckReady: true`), `test/release-guard.test.ts:188-196` (the repository's expectation), and the guard's `sameUserCheckReady` texts (`scripts/release-guard.mjs:48-56`), which say the check "doesn't exist yet".

---

## 2. Watch mode (Q4, Q5, Q6; v1 §0.4 item 2)

21A's watch mode screens no response and keeps no session. Where 21B adds those, §0.5 names the place.

### 2.1 What still blocks, stage by stage (Q4)

A copy whose effective mode is `'watch'` runs ADR-003 §1's stages. What enforce mode would refuse on risk, it records and forwards.

| Stage | Enforce | Watch |
|---|---|---|
| Before the stages: a closing copy (`gate.closing`, v1 §15.1), or a superseded one (its commits refused, `src/serve.ts:1658`; its check-backs and searches, `src/gate.ts:911-917`, `:1287`) | Refused | **Refused**, the same answer. A superseded copy's refused commit looks like D9's (`evidence_unavailable`), but the draining hook answers `watch: false` (`src/serve.ts:782`), so the watch branch never dispatches for it |
| 1 Raw scan, identity, transport limits (byte limit, `Host`, `Origin`, batch) | Refused | **Refused**, the same answer |
| 2 Role visibility (`role.not_visible`, `src/pipeline/stages.ts:603-605`) | `Unknown tool` | **The same** |
| 3 `hold_id` check-back (`:608-617`) | Answered | **The same**: read-only, nothing runs. A watch generation makes no holds |
| 4 `forbiddenFor` (`rules.forbidden`, `:620-623`) | Refused | **Refused** (a role rule, SC1) |
| 5 Always-on argument checks: `parseLoose`'s `args.not_object`, `args.forbidden_key`, `args.too_deep`, `args.not_finite`, `args.wrong_type` (a non-JSON value), and `args.unknown_key` where the schema sets `additionalProperties: false` (`:925-976`) | Refused | **Refused**, always before the strict parse, so nothing malformed is forwarded |
| 5 Strict parse of a rulebook tool's arguments (`parseStrict`: `required`, types, enums, patterns, lengths, unknown keys of an open schema), `target.*`, `measure.*` (`:651-675`) | Refused | `wouldBe: { outcome: 'deny', stage: 'arguments' }`; forwarded as sent (§2.4) |
| 6 The clock alarm (`clock.unavailable`, `:678-682`) | Refused | `wouldBe` deny, `'clock'` |
| 6 Plan checks (`plan.*`, `:711-728`), `plan.watch_only` included | Refused, with the plan hint | `wouldBe` deny, `'plan'` |
| 6 or 9 Rolling caps (`quota.rolling_cap`, `:732-734`) | Refused | Evaluated for this call alone (§2.5); `wouldBe` deny, `'rolling_cap'` |
| 7 The rule engine (`denyIf`, `hold.when`, the threshold), then the configured engine (`:743-770`) | `deny` refuses; `hold` goes to stage 8 | `wouldBe` deny or hold, `'rules'` or `'engine'`, whichever gave the strictest outcome (deny over hold) |
| 8 Hold admission | Held, or refused | **Not run:** nothing is held. Its checks that need no stored state are evaluated: `hold.no_approver`, `hold.approvers_incompatible` (§4), `hold.request_too_large`, `hold.facts_unshowable` give `wouldBe` deny, `'hold'`. Its admission limits and the store aren't: such a call is `wouldBe` hold |
| 9 Reservation, then dispatch | Reserved | **Not run:** every tool goes through the unreserved path (`authorizeUnreserved`, `src/pipeline/reserve.ts:902-924`): an `authorized` record durable before dispatch, a `completed` record after, no reservation, no operation ID, so no idempotency key and none of MCPack's `_meta` keys (`src/gate.ts:1104`) |
| D9 | Refused | Dispatched unrecorded, under an opening `gap` record (§2.7) |

- **Evaluation order is enforce's.** The first stage that would refuse decides `wouldBe`, and no later stage is evaluated, as in enforce (ADR-003 §1; PH-3: an engine is never evaluated for a call without a usable plan). At stage 7 a `deny` stops the loop and a `hold` doesn't, as today (`stages.ts:769-770`).
- **Never refused on risk.** A forwarded call is refused only by the rows marked **Refused**, never by D9, and never by its own record's size (§5.3: a watch record's core always fits).
- **Watch takes no person's turn** (D-18-46): there is nothing to reserve, so no `quota.queue_full`.
- **Configured watch and a fallback** behave the same here.
- **Hook point (21B):** the response hook runs on a forwarded call that reached stage 7; in 21A none runs.

### 2.2 `wouldBe` and `cumulativeSkipped` **[PUBLIC, STABLE]** (Q6, Q5)

Two optional fields on `CallerEvidenceRecord` (`src/contracts.ts:409-433`), and the stage type:

```ts
/**
 * Where enforce mode would have refused or held a call or plan (docs/contracts.md §9.10). An open union: readers
 * ignore a value they don't know.
 *
 * @since v2.0 (Phase 21)
 */
export type WouldBeStage =
  | 'arguments' | 'clock' | 'plan' | 'rolling_cap' | 'rules' | 'engine' | 'hold'   // calls
  | 'plan_targets' | 'plan_caps' | 'plan_engine' | 'plan_admission'                // declare_intent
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
- **On which records:** `wouldBe` on the `authorized` record of a call a watch copy forwarded, and on a watch copy's `plan` record of an approved `declare_intent`; never on `completed`, `denied` or any other record; never in enforce mode. `cumulativeSkipped` on `authorized` records only, listing the checks that applied to the call (§2.5) and that it reached: a call refused, or would-refused, before stage 6 lists none. A D9 gap has neither: its decisions have no record (§2.7).
- **One decision record per call** (the board's Q6 answer), followed by its completion record. The `authorized` record says what happened (`outcome: 'allow'`) and what enforce would have done (`wouldBe`). No second decision record, no new phase, no marker rule IDs: core writes no `watch.*` rule ID.
- **`rulesFired`** holds the rules that fired, as enforce would record them: the refusing stage's rule (`plan.required`, `args.missing_required`, `clock.unavailable`), or every engine's hits. Under the 16-rule cap (`src/state/records.ts:99-100`) the verdict can't be lost: it is in `wouldBe`, and fitting keeps the deciding rule first (§5.3).
- **The strictest outcome wins:** a stage-7 `hold` from the rule engine and a `deny` from the configured engine give `{ outcome: 'deny', stage: 'engine' }`.
- **Readers** ignore both fields until they use them. A sink stores them as given (v1 §9.4 rule 4).

### 2.3 Plans in watch mode

`declare_intent` in a watch copy creates the plan as enforce would, except that what enforce would hold or deny on risk is approved with `wouldBe`. No plan hold is made and no approver is asked.

| Order | Rules | In watch |
|---|---|---|
| 1 The clock alarm, before the request is parsed (`src/plans/plan-store.ts:732-738`) | `clock.unavailable` | Refused |
| 2 The request | `plan.invalid_request` (`:745`) | Refused |
| 3 Every tool's refusing checks (`:601-622`): visibility and `forbiddenFor`, measures and targets | `plan.tool_not_visible`, `plan.tool_forbidden`, `plan.no_measure`, `plan.no_target`, `plan.target_shape`, `plan.target_pattern` | Refused. **In watch the loop runs over every tool before anything is recorded as would-be:** today it returns at the first failing check, `plan.sensitive_without_targets` included (`:626-628`), which in watch would skip later tools' refusing checks |
| 4 Sensitive targets | `plan.sensitive_without_targets` | `wouldBe` deny, `'plan_targets'` |
| 5 Caps | `plan.above_cap`, `plan.no_cap`, `plan.no_measure_cap` (a hold) | `wouldBe` hold, `'plan_caps'` |
| 6 The engine (`:750-779`) | `plan.engine_deny`, `plan.no_approver`; an engine `hold` | `wouldBe` deny or hold, `'plan_engine'`; an engine deny overrides a caps hold |
| 7 Simulated admission: what enforce's admission would have said | `plan.deployment_limit`, `plan.above_cap_limit`, `plan.pending_hold_limit` | `wouldBe` deny, `'plan_admission'`, judged by `admit` (`src/plans/admission.ts:231-272`) against **simulated** records (`admission/watch-sim/…`), where a plan enforce would have held weighs 2 deployment-wide, counts as a pending hold until its expiry or the minimum hold lifetime (`PLAN_HOLD_MIN_COUNT_MS`, 15 minutes, `:35`), whichever is later, and, when above a cap, counts in the day's above-cap window, exactly as enforce counts them (`:240-258`) |
| 8 Actual admission (bounds on stored state) | `plan.deployment_limit`, `plan.rate_limit`, `plan.open_limit` | Refused, judged against **actual** records (`admission/watch/…`), where a watch plan weighs 1 and holds nothing |
| 9 The record and the store | `record_too_large` (`:811-826`), `plan.seal_limit`, `plan.store_contention`, `plan.store_refused` | Refused, as in enforce. Plan records are never cut, in either mode |

- **The engine's rule IDs are kept** on a `plan` record whose engine denied, in both modes. Today `plan.engine_deny` drops them (`:769-771`: the hits are pushed, then `deny` records only its own rule), against Q6's "the triggering rule IDs kept".
- **Watch's own admission records** (A-16): the actual (`admission/watch/user/<person digest>`, `admission/watch/deployment`), which bound what watch stores, and the simulated (`admission/watch-sim/user/<person digest>`, `admission/watch-sim/deployment`), which say what enforce would have refused. So a simulated hold never takes actual storage, and actual storage never hides a would-be refusal. Watch plans never take enforce's capacity (`admission/deployment`, `src/plans/plan-store.ts:100`), in a generation or across one. Actual admission refuses whatever the simulation said; the simulation counts a plan only when enforce would have admitted it.
- **A content-key switch doesn't carry** watch's per-person admission records (§8 item N7): its carried list is one state record today (`mcpack/carried`, `announceSwitch`, `src/journal/file-store.ts:1980-1996`), which 21A doesn't grow. The deployment-wide records aren't keyed by person, so they survive the switch and keep bounding watch's storage.
- **A refused plan blocks no tool call in watch:** a call without a usable plan is forwarded with `wouldBe: { outcome: 'deny', stage: 'plan' }`.
- **A plan declared in watch never works in enforce.** Its internal plan record is marked `watch: true` [INTERNAL]. Every enforce path that uses a plan refuses it, **after** the principal check (a foreign handle still gets the unknown-handle answer first, PH-2), with the hint an unknown handle gets and the rule `plan.watch_only` (§5.5): stage 6's plan check, the run on approval's plan re-check (`src/approvals/run.ts`), and a reconcile retry's plan check (`src/pipeline/reserve.ts:1117-1125`).

### 2.4 A strict-parse failure in watch (Q4)

- **The always-on checks first** (§2.1): a call they refuse is refused.
- **Forwarded as sent:** the copy the always-on checks made (`parseSent(schema, raw, true)`, as the P1-5 path does today, `stages.ts:635`, `:940-942`), reserved arguments (`plan_handle`, `hold_id`) removed, keys in the parsed object's order (§3.9).
- **Recorded:** `authorized` with `wouldBe: { outcome: 'deny', stage: 'arguments' }` and the failed rule (`args.<reason>`, `target.<reason>`, `measure.missing` or `measure.invalid`). `argHash` is the argument hash of the canonical form of that copy (§5.1).
- **Skipped:** stages 6 and 7 (no strictly validated arguments to give an engine; v1 §3.1 says `CallContext.args` is "already strictly validated").

### 2.5 Quotas in watch: not charged (Q5)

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

### 2.6 Duties, the approver listener, approvals and the clock alarm in watch (not covered, item 5; A-14)

| What | In a watch copy |
|---|---|
| `drain`, `compaction` | Run as in enforce: the trail must reach the sink, and the journal still grows |
| `sweep`, `events` | Run as in enforce: plans expire, and holds left by an earlier enforce generation still expire and have their events delivered |
| `listener` | **Not taken.** `createApproverListener()` resolves a listener that never binds (a fallback must not crash a script that only creates one); `active` stays false; **`whenActive()` rejects at once** with `Error('MCPack: this copy runs in watch mode, so its approver listener never listens.')`, so a script that waits for readiness learns why. One operator line [DOCUMENTED]: `MCPack: this copy runs in watch mode, so its approver listener doesn't listen: a watch copy approves nothing.` |
| `handle.approvals` | `decide` and `act` answer `{ ok: false, reason: 'watch_mode' }` before reading or writing. **`'watch_mode'` is a new `ApprovalRefusal` member** (`src/approvals/rule-ar.ts:70-89`): "this copy runs in watch mode; approve from a copy of an enforce generation". The approver API answers HTTP 409 `{"error":"watch_mode"}`. `list`, `get`, `deadLetters` and `deadLetter` answer as in enforce |
| The clock alarm (D-18-51) | Raised, cleared, recorded (`clock` records) and logged as in enforce; sweeps pause as in enforce. A call enforce would refuse `clock.unavailable` is forwarded with `wouldBe` deny `'clock'`; `metrics().clock.refusals` and `decisions.refusedClock` don't count it. A plan is refused (§2.3) |
| The fallback line | Hourly, as §1.6 |

### 2.7 D9 in watch, and D9 at dispatch (Q11's D9 part; not covered, item 7; A-24; C-R3-8)

**Before dispatch** (the pipeline's question, `hooks.journal`, `stages.ts:641-642`, `:777`, `:792`): `watch: true` comes from the effective mode (`src/serve.ts:615` reads `evidenceIo.watch` today, a test seam). The call is dispatched with nothing recorded, and counted.

**How an unrecorded dispatch is reported** (no 21B mechanism):
- **The opening `gap` record** (A-24): before the first unrecorded dispatch of an episode (the first since the copy started, or since a `gap` record that ended an episode), the copy commits, durably, a `gap` record with `cause: 'unrecorded'` and `gapCount: 0`: "unrecorded dispatches start here". It is a gate record with no outcome, so D9 lets it through (`isOrdinaryBatch`, `src/evidence/buffer.ts:124-133`), and under the `buffer` and `disk` causes it is written. Calls that arrive while it is being written wait for it, at most the durable-wait timeout, then dispatch. Watch never blocks on D9: if it can't be written (the journal failed, or its wait timed out), the copy dispatches anyway and logs once per episode [DOCUMENTED]: `MCPack: error: watch mode forwarded calls that couldn't be recorded, and the journal couldn't note it either; if this copy stops before the journal recovers, its count of them is lost.`
- **Counting `gap` records:** while the episode lasts, every 60 s on the steady clock, and once D9 ends, a `gap` record with the count since the last one (`gapCount` at least 1). The episode ends with the record written after D9 ended.
- **Stable IDs, and the ultimate outcome awaited:** each `gap` record is built once, with its decision ID (`gap_…`) and its count frozen, and committed with its evidence key expected absent (`withRecords`, `src/state/records.ts:168-190`). A retry commits the same record again: a version conflict on its key means an earlier attempt landed, which counts as written. A durable-wait timeout is waited out (`onLate`, `src/state/store.ts:139-140`) or retried with the same record, never under a new ID. Dispatches after the freeze go to the next record. Today `writeGap` makes a new ID on every attempt (`src/evidence/buffer.ts:392`) and, after a timeout, retries the same count under a new one, so a late landing and the retry would both count.
- **`gapCount` is a lower bound:** a copy that stops loses its count since its last `gap` record; the opening record still says the episode began. `metrics().evidence.unrecorded` counts this copy's unrecorded dispatches and `gapRecords` its `gap` records (`src/metrics.ts:112-113`); the D9 alert line says `calls continue unrecorded` (`d9AlertLine`, `src/evidence/buffer.ts:108-110`).
- **The `gap` record keeps its shape** (v1 §9.1): §0.4 item 2's second bullet closes with no change of shape. `gapCount: 0` is a new value (B-21A-17).
- **A superseded copy** refuses instead (§1.7 R5), and a watch copy dispatching unrecorded catches up at most once a second before such a dispatch.
- **Hook point (21B):** a session repair goes here, before the dispatch.

**At the commit of the `authorized` record,** after the question passed (D9 can start in between). The commit's cause is captured when it is refused:

| The commit's answer | Enforce | Watch |
|---|---|---|
| `evidence_unavailable` (D9 refused the batch; `buffer.ts:113`, `:357`) | Refused with the cause's rule as it stood at the refusal (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`), counted in `refusedD9`. **Today it is `quota.store_refused`** (`D9_RULES` maps only `durable_timeout` and `journal_failed`, `src/pipeline/reserve.ts:422-425`, `:912`): fixed | Dispatched unrecorded, as above; a superseded copy refuses instead |
| `journal_failed` | Refused `journal.failed`, counted in `refusedD9` | Dispatched unrecorded |
| `durable_timeout` | Refused `journal.durable_timeout` (today) | Dispatched once. The batch stays queued and may still land, or fail later. **Its ultimate outcome is tracked by decision ID:** the copy holds the call's `completed` record until then; if the `authorized` batch lands (`onLate`), the `completed` follows; if it fails, the `completed` is dropped and the dispatch counted, once, in a `gap` record (the episode's next one, or one written for it alone when no episode is open). No `completed` record is ever written without its `authorized` |
| `record_too_large` | Refused `record_too_large` | Not reached: a watch `authorized` record is fitted before it is committed (§5.3) |

- **One dispatch.** Every row dispatches the tool at most once; a test drives each row and counts deliveries.
- **A `completed` record** is never refused by D9 (`completed` and `uncertain` aren't ordinary, `buffer.ts:116`); a journal failure loses it as a crash would.

### 2.8 Analytics and metrics in watch

- **Analytics** (`src/evidence/analytics-view.ts`): a forwarded call is a `call` event (its `completed` record, outcome `allow`), whatever `wouldBe` says; role and `forbiddenFor` refusals are `denial` events.
- **`metrics().decisions`:** `allowed` counts forwarded calls; `denied` counts refusals; `held` stays 0 in watch.
- **`wouldDeny` and `wouldHold` [PUBLIC, STABLE]** (A-5; required members, B-21A-13):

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

  Both are 0 in an enforce copy. `v` stays 1.

### 2.9 Admission in watch, and a journal with enforce usage (Q5; A-7, A-13)

- **Configured watch admits what configured enforce admits:** a gated deployment needs `journal.dir`, `keys` and a sealed manifest, and its rulebook an entry for every tool. So one configuration runs in both modes, and the watch trail is durable. `gated` (`src/serve.ts:588`, today enforce only), `assertStoreAllowed` (`src/state/test-only.ts:48`), the sealing check (`assertSealed`, `src/serve.ts:958-968`, today enforce only) and the rulebook's completeness (`src/rulebook/validate.ts:792-803`) apply in both modes. **ADR-001 amendment** (A-7): ADR-001 line 100 allows the in-memory store "for tests, and watch mode"; from Phase 21 it is for tests only.
- **The static principal over HTTP is refused in every mode, gated or not** (A-13), as enforce refuses it today (`src/identity/static.ts:105-117`); `identity.allowStaticOverHttp: true` no longer opens it in 2.0. The developer approver's HTTP refusal already ignores the mode (`src/serve.ts:1152-1157`).
- **A roles-only deployment** (no rulebook, no engine) runs without a journal in either mode, as today (D-19-04), and blocks the same in both.
- **Over a journal an earlier enforce generation used** (a deployment switched to watch by a new generation, through §1.7 R4):
  - stored usage windows, rolling caps and plan counters are neither read for watch's decisions nor changed; they expire with their windows, and a later enforce generation finds them as they were left;
  - an enforce plan still alive is checked as enforce checks it, its `used` read as zero (§2.5);
  - pending holds stay pending; no listener runs in watch, so they expire at their deadline. Dead letters wait for an operator, and a watch copy refuses their actions (`'watch_mode'`): settle them before switching.

---

## 3. `_meta` (Q7; amendments A-1 and A-15, reversing RA-11)

**Today** the gate never forwards the caller's `_meta` (RA-11; D-18-17): the wire handler doesn't pass it to `callTool` (`src/gate.ts:1370-1377`), and the backends send only MCPack's two keys (`src/backend.ts:24-38`, `:589-605`; `docs/proxy.md:63`). `stripMcpackMeta` (`src/canonical.ts:455-468`) exists, but nothing in `src/` calls it. Results pass back unchanged, `_meta` included (`checkedResult`, `src/backend.ts:295-297`). **From Phase 21** this section is the rule, in a new v1 §4.5. RA-11's own test (an agent's `mcpack/` keys never reach the upstream, ADR-003 line 315) still holds. Both round-3 reviews signed this section; it is carried as signed, with its 21B references turned into hook points.

### 3.1 Where the caller's `_meta` enters [INTERNAL plumbing, behaviour as stated]

- **The wire handler** passes the request's `_meta` (`ctx.mcpReq._meta`, `@modelcontextprotocol/server` 2.4.0, `dist/src-DdvbAHrR.mjs:6526`) to `callTool` as a new internal option, `callerMeta`.
- **The internal operation ID is separate.** Today `callTool` reads `mcpack/operation-id` from `opts.meta` (`src/gate.ts:1280-1283`, `OPERATION_META_KEY` `:637`). It becomes its own internal option, `operationId?: string`, which only MCPack's code and tests set. Nothing read from `callerMeta` can set an operation ID, an idempotency key or an execution ID.
- **`call_tool`:** the outer request's `_meta` is the inner call's, judged by the resolved inner tool's rule.
- **The copy.** A `_meta` that isn't a plain object counts as none: its record is `{ received: [], dropped: 1, hash: null }` (§3.5). Otherwise its own enumerable keys are copied, in the parsed object's own-key order (integer-like keys first, ascending, then the rest as sent: how every JavaScript object, the SDK's included, orders them), into a null-prototype object. The raw scan has already refused duplicate keys, `__proto__`, `constructor`, `prototype` and depth over 64 in the whole message (stage 1).
- **The outgoing `_meta`** is built fresh, as a plain object: the caller keys that pass §3.2, then MCPack's own keys (`mcpack/idempotency-key`, `mcpack/execution-id`) last, so a caller key can never set one.

### 3.2 Which keys pass **[PUBLIC, STABLE]** behaviour

Each received key is judged once, in this order; the first rule that applies decides. Rule 11 then fits what is left.

| # | Rule | Enforce | Watch |
|---|---|---|---|
| 1 | **Count:** past the first 32 keys, in order (§3.1). `received` lists only those 32 | Dropped | Dropped |
| 2 | **Syntax:** not 1–64 bytes of ASCII `[A-Za-z0-9._/-]`. This removes every Unicode lookalike, zero-width and full-width form of a name below | Dropped | Dropped |
| 3 | **MCPack's family:** the name, lowercased, starts with `mcpack`, or a dot-separated label of its prefix is `mcpack` (`io.mcpack/x`, `mcpack.dev/x`). The prefix is the part before the first `/`; a name with no `/` is all prefix | Stripped | Stripped |
| 4 | **MCP-reserved:** a label of the prefix, lowercased, is `mcp` or `modelcontextprotocol` (`io.modelcontextprotocol/*`, `mcp/*`, `api.mcp.example/*`). The SDK 2.4.0 packages use `io.modelcontextprotocol/` `protocolVersion`, `clientInfo`, `clientCapabilities`, `logLevel`, `related-task`, `serverInfo`, `subscriptionId` and `skills`; each hop sets its own. Wider than the specification's reserved-prefix rule on purpose | Stripped | Stripped |
| 5 | **`progressToken`:** never forwarded as sent; the gate relays progress with its own token (§3.4). A string of 1–256 UTF-8 bytes with no lone surrogate, or a safe integer, is relayed and not counted as dropped; any other value isn't relayed and is counted | Relayed | Relayed |
| 6 | **`traceparent`:** version `00`: exactly `00-` + 32 lowercase hex digits, not all zero + `-` + 16 lowercase hex digits, not all zero + `-` + 2 lowercase hex digits (55 bytes). Versions `01` to `fe`: the same first 55 bytes, then nothing or `-` and more, at most 512 bytes (forward-compatible, as the Trace Context recommendation asks). `ff`, upper case, anything else: invalid | Forwarded when valid, as sent; else dropped | Forwarded as sent; `wouldDrop` when invalid |
| 7 | **`tracestate`:** a string of at most 512 bytes, at most 32 comma-separated members, each `key=value` by the Trace Context grammar (a key `[a-z][a-z0-9_*/-]{0,255}` or `[a-z0-9][a-z0-9_*/-]{0,240}@[a-z][a-z0-9_*/-]{0,13}`; a value of 1–256 printable ASCII characters other than `,` and `=`, not ending in a space), spaces and tabs allowed around commas, **no key twice** | Forwarded when valid, else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 8 | **`baggage`** (Q7: "baggage dropped") | **Dropped**, always; no allow-list can name it | Forwarded as sent; `wouldDrop` |
| 9 | **Any other key** (an extension) | Forwarded only when the resolved tool's rule lists it in `meta` and its value passes the key's format; else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 10 | **Trace dependency:** `tracestate` goes only with a forwarded `traceparent`, judged again after rule 11 | Dropped without it | Dropped without it |
| 11 | **Size, after classification:** the keys rules 5–10 would forward are added in order while the canonical JSON of the forwarded caller part stays within 8 KiB; one that would pass it is dropped (and then rule 10 again) | Dropped | Dropped |

- **No `_meta` key changes a decision in 21A:** the pipeline's rules read only arguments (v1 §3.1). `_meta` is in neither the argument hash, the hold's content hash, the hold dedupe key (`src/holds/admit.ts:419-420`) nor the reconcile comparison (`src/pipeline/reserve.ts:1096`). `docs/contracts.md` says so, and that a key which changes what a tool does belongs in its arguments. **Hook point (21B):** the forwarded values are outgoing values for cross-tool rules.
- **A roles-only deployment** has no rulebook, so no allow-list: rules 6 and 7 are all that is forwarded in enforce.
- **Limits** (a new constant `META_LIMITS` in `src/contracts.ts`, not exported; its values part of the contract): 32 keys, 64-byte names, an 8 KiB forwarded part, a 256-byte progress token.

### 3.3 The per-tool allow-list in the rulebook **[PUBLIC, STABLE]** (A-1)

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

- **A format of bounded cost.** No regular expression: a rulebook regex runs in a backtracking engine, where a short input can take exponential time (today's 4 KiB input bound, `src/rulebook/target.ts:114-122`, bounds length, not steps). `chars` and `maxBytes` are checked in one pass.
- **The startup check:** unique keys; the key's syntax; not reserved or excluded; `chars` well-formed (ASCII 0x20–0x7E, ranges ascending) and only with `'string'`; `maxBytes` 1–1,024; bounds finite, `minimum ≤ maximum`, only with numbers. A violation is a startup error naming the tool and the key.
- **Values:** JSON scalars only in 2.0 (a closed object type may come in a minor release). A string value with a lone surrogate fails.
- **Sealed** with the rulebook in the manifest, so in the policy hash. A rulebook without `meta` hashes as before: the normaliser leaves the absent field out (MT-4).
- **In watch,** the allow-list decides only what is recorded as `wouldDrop`.

### 3.4 The progress relay **[PUBLIC, STABLE]** behaviour

- **When:** a live call, direct or through `call_tool`, that is dispatched, whose request carries a relayable `progressToken` (rule 5), in either mode.
- **Its own token per call.** Wrap and proxy mode pass `onprogress` to the inner client's `callTool`; the SDK client then sends its own token, the inner request's message ID (`@modelcontextprotocol/client` 2.4.0, `dist/src-CeKsbNLO.mjs:6188-6194`). The caller's token never reaches the upstream, and two callers on one shared upstream connection can't collide on a token.
- **Scoped to the originating request.** Each relay is a closure over that request's own `ctx.mcpReq.notify` (`@modelcontextprotocol/server` 2.4.0, `dist/src-DdvbAHrR.mjs:6521-6540`) and the caller's token, unchanged in type and value (a string stays a string; 0 stays 0). No table maps tokens across requests, connections or copies; a reconnected client that reuses a request ID gets nothing of the old request's relay.
- **One active token per connection:** a second live call on one connection with the same token as a call still relaying isn't relayed.
- **Lifetime:** from dispatch until the call settles (its result, the handler timeout, an abort, the caller's cancellation, the connection's close). Then the closure is released, and later notifications are dropped.
- **Bounds:**
  - per notification: `progress` and `total` finite and at least 0, `progress` above the last relayed value; **`message` dropped in 2.0** (upstream text no screen has read); the notification's own `_meta` dropped;
  - per call: at most 10 a second (a burst of 10), 1,000 in all, 32 sends queued (past that, new ones are dropped while the call goes on);
  - per principal (`quotaKey`), across its calls: at most 16 calls relaying at once (a seventeenth isn't relayed), 50 notifications a second;
  - a send that fails (a closed stream; an HTTP client that took a plain JSON response) is dropped quietly; a slow consumer only fills its call's queue.
- **A known limit:** a shared upstream sees every inner token on its connection, so a misbehaving upstream can send progress numbers for another of its live calls. The relay carries numbers only, and the docs say to put upstreams of different trust behind different gates.
- **Not relayed:** runs on approval and re-dispatches (no live request, `src/types.ts:406-412`), held calls, check-backs, refused calls.
- **Build mode:** `ctx.reportProgress` (§3.8). **No evidence** per notification.

### 3.5 Evidence: `CallerEvidenceRecord.meta` **[PUBLIC, STABLE]** (A-1)

```ts
/**
 * What a caller record says about the request's `_meta` (docs/contracts.md §4.5), as the evidence profile allows:
 * absent under 'minimal', and when the request had no `_meta` or an empty one.
 *
 * @since v2.0 (Phase 21)
 */
export interface MetaEvidence {
  /** The names received among the first 32 that pass docs/contracts.md §4.5's key syntax, sorted, at most 16. */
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
  /** True when more than 16 names were received, or would be dropped. A cut to fit the record is the record's `cut` (docs/contracts.md §9.1). */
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
| `facts` (default) | `received`, `dropped`, `wouldDrop` (watch), `hash`, `truncated`; `values` and `redacted` removed |
| `raw` | The same, plus `values` and `redacted` |

- **Caller values never sit where a gate tag sits.** `values` holds scalars only; anything else, and any value under a name that looks like a credential, goes to `redacted` as a `TruncatedFact` the gate made (`{ truncated: true, hash, bytes }`, the content key; v1 §9.1). A caller object shaped like a `TruncatedFact` therefore lands in `redacted` as a hash of itself: it can't be taken for a gate hash or make a record fail the tag check.
- **Credential-like names** (lowercased, containing `auth`, `token`, `secret`, `passw`, `cookie`, `credential`, `session`, `signature`, `apikey`, `api-key` or `api_key`): redacted at the top level; nothing nested is kept in clear, because objects and arrays are redacted whole.
- **Where:** the `authorized` record of a live call (direct, `call_tool`, watch); the `held` record (`hash` null, every received key counted in `dropped`: a hold forwards nothing, and its run never does, §3.6); a `denied` record whose request was parsed (stage 2 on; `hash` null). **Never** on a raw-scan refusal (`tool: null`), `completed`, `uncertain`, a run's or re-dispatch's records, `plan` records, `approval`, `dead_letter` or gate records. §5.3's size proof relies on this list (G-R3-M2).
- **Caps:** the field is at most 4 KiB as the writer measures it (`metaEvidenceBytes: 4096`, a new `PERSISTED_LIMITS` key), escaping included: `received` and `wouldDrop` at most 16 names each (ASCII by rule 2, so nothing escapes), `hash` about 120 bytes, `values` and `redacted` together at most 1 KiB. The whole record is fitted as §5.3 says.
- **Tag checks.** `evidenceTags` (`src/journal/chain.ts:262-285`) adds `meta.hash` and each `meta.redacted` hash under the content key, and nothing from `meta.values`, so a key or hash switch is checked on the gate's own tags only (R-19). A record carrying a malformed gate tag is a writer bug, refused at commit (`src/journal/file-store.ts:1121`), never a caller's doing.
- **Readers** ignore the field until they use it.

### 3.6 Held calls never replay the caller's `_meta`

The sealed request holds the tool, the arguments, the principal and MCPack's own material, never `_meta`. A run on approval and a re-dispatch send only `mcpack/idempotency-key` and `mcpack/execution-id` (`src/backend.ts:589-605`): no caller key, no trace key, no progress relay. Unchanged from today, now stated.

### 3.7 The result's `_meta` **[PUBLIC, STABLE]** behaviour (A-15)

- **What passes back:** the upstream's (or handler's) result `_meta`, in both modes, minus:
  - keys that fail §3.2's syntax, so a lookalike of a removed key can't pass;
  - MCPack's family (rule 3);
  - MCP-reserved keys (rule 4): the upstream hop's own `io.modelcontextprotocol/serverInfo`, `related-task` and the rest; the SDK sets the outer hop's own. Q7 named only MCPack's keys and host-action keys, so this is A-15;
  - **host-action keys:** a key whose last `/`-separated segment, lowercased, is `www_authenticate` or `www-authenticate`, a bare `www_authenticate` included. Some hosts start an authorization flow on `mcp/www_authenticate` (which rule 4 also removes). The list is [DOCUMENTED] and only grows.
- **Where:** the result's own `_meta`, each content part's `_meta`, and each embedded resource's `_meta` (`part.resource._meta`). `structuredContent` is the tool's data and is untouched.
- **When:** at settlement, before the result is kept (a reconcile's kept result, a held call's sealed result for its check-back) or answered; and **again at delivery,** so a result kept before Phase 21, unfiltered, is filtered when a reconcile or a check-back returns it. In all three modes. **Hook point (21B):** the response hook's projection and the fingerprints read the filtered result.
- **Provenance first.** Whether a result is MCPack's own no-answer failure (`isNoAnswer`, `src/backend.ts:247-273`) is read from the original object before it is filtered or copied, since the mark is kept by object identity; a tool's text that looks like a gate failure is still the tool's answer.
- **MCPack adds nothing** to a result's `_meta`, and records nothing about it.
- **Not a screen:** a tool can still put any value in its text. Removing a key stops only a host's action on it.

### 3.8 Build mode **[PUBLIC, STABLE]** (A-1)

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

### 3.9 What "byte-identical to a gate-off run" covers (SC1; Q7)

**The claim:** for a request a watch copy forwards, the upstream receives what it would have received from the same client with the gate off, compared at the upstream as the counting upstream's ledger records `params` (`examples/e2e/counting-upstream.mjs:103-117`), in this exact scope:
- **`params.name`:** equal.
- **`params.arguments`:** `JSON.stringify` equal, key order included, when the request carries no reserved argument (`plan_handle`, `hold_id`), which the gate removes. The SDK on each side parses what it receives, so the comparison is of parsed JSON: `-0` and `0`, integers past 2^53, integer-like keys (ordered first on both sides) and escape spelling come out the same.
- **`params._meta`:** equal **after removing**, on both sides, `progressToken` (the gate relays with its own, §3.4), the keys rules 1–4 drop or strip, the keys rules 10 and 11 drop (the trace dependency and the 8 KiB fit), and the SDK's own per-request envelope keys (`io.modelcontextprotocol/*`, which each hop's SDK sets on the 2026-07-28 era, apart from any a caller sent, which rule 4 strips).
- **Not covered:** the JSON-RPC `id`, whitespace and the wire's escape spelling, the transport's framing, and anything the upstream's SDK adds.

**The tests,** kept apart from the verdict tests (SC1):
- **WT-bytes (the example):** the example's agent script runs twice against the counting upstream, once directly and once through a watch gate (proxy mode, stdio), with every request carrying a `_meta` of an extension key, a valid `traceparent` and `tracestate`, and `baggage`; one request also carries reserved keys (`mcpack/execution-id`, `io.modelcontextprotocol/related-task`) and one has 40 keys. The ledgers are compared line by line in the scope above; the reserved-key and many-key requests show the documented difference and nothing else.
- **WT-ordered:** arguments whose canonical order differs from the order sent (nested objects, integer-like keys, a target that `onVariant: 'forward'` would canonicalise): equal in watch, and different in enforce (canonical), so the test can tell the two paths apart.
- **WT-seeded:** 10,000 seeded calls (`seeded()`, `src/conformance/seeded.ts:33`) through wrap mode and build mode into an echo upstream and an echo handler, with generated key orders, nesting, text outside the BMP, large integers and `_meta`; compared in the same scope, with the gate and without it.

### 3.10 Tests (MT)

| ID | Asserts |
|---|---|
| MT-1 | Every rule of §3.2's table, in both modes, including each lookalike class (Unicode confusables, zero-width, full-width `／`, upper-case `MCPack/`, `io.mcpack/`, `mcpack.dev/`, `mcpack-idempotency-key`, a name with no `/`) and every SDK 2.4.0 reserved key; the 32-key cut and `received`'s view of it; a `_meta` that isn't an object |
| MT-2 | An agent's `mcpack/operation-id`, `mcpack/idempotency-key` and `mcpack/execution-id` reach no upstream, set no handler-context field, and start no reconcile (RA-11 unchanged; `callerMeta` is never read for an operation ID) |
| MT-3 | `traceparent` and `tracestate` vectors: valid `00`; a valid `01` with a suffix; upper-case hex; all-zero IDs; version `ff`; 54 and 56 bytes for `00`; 33 members; a repeated member; a 513-byte state; a state whose parent was dropped by the size fit |
| MT-4 | The allow-list: forwarded when the value passes, dropped when it fails each format rule, a startup error for each malformed rule (`baggage` and the trace keys refused as keys); `chars` checked linearly on a 1,024-byte value; a rulebook without `meta` keeps its policy hash |
| MT-5 | The progress relay: two callers with the same token on one proxy upstream each get only their own call's progress; type and value kept (string, 0); a 257-byte token and a non-integer number not relayed and counted; one active token per connection; dropped after settlement, abort and cancellation; per-call, per-principal and queue limits, with a slow consumer; a reconnect reusing a request ID; no relay for a run on approval or a held call; `message` dropped |
| MT-6 | Evidence per profile, enforced at commit; `values` scalars only, objects and credential-like names in `redacted`; a caller value shaped like a `TruncatedFact` commits and verifies; `evidenceTags` covers `meta.hash` and `redacted`; no `meta` on any record §3.5 excludes |
| MT-7 | Result `_meta`: each removed class, in the result's, a content part's and an embedded resource's `_meta`; a bare `www_authenticate`; kept and check-back results filtered at delivery, an unfiltered result kept before the change included; a tool text equal to a gate failure's is the tool's; build, wrap and proxy |
| MT-8 | Held calls: the run's upstream request has only MCPack's two keys, whatever the held request carried |
| MT-9 | Both protocol eras over stdio, and HTTP; direct and `call_tool` |
| MT-10 | Build mode: `ctx.meta` is a deep frozen copy; `ctx.reportProgress` after settlement or abort does nothing |

The board's live test of this design, after the phases: §7.2.

---

## 4. Two engines holding one call (A-21; A-18 moved to 2.1)

**Today** stage 7 runs the rule engine, then the configured engine, and keeps the first holder's decision (`held ??= decision`, `src/pipeline/stages.ts:770`); hold admission takes that decision's role, else the rule's (`src/holds/admit.ts:395-397`), and records that decision's rule IDs as `holdRules` (`:423`). A second engine that holds for another approver role is ignored, and so are its reasons. The run's re-check (FU-13) compares the first holder's rules and role only (`src/approvals/run.ts:384-393`).

**In 2.0** [PUBLIC, STABLE behaviour; the rule ID DOCUMENTED]:
- **Each holding engine's approver role** is its `hold.approverRole`, else the tool rule's `hold.approverRole`, as today.
- **At hold admission** (stage 8), before anything is stored, in this order:
  - a holding engine with no role, where the rule names none: refused `hold.no_approver`, as today for the first holder (`admit.ts:397`), now for every holder;
  - two holding engines whose roles differ: refused **`hold.approvers_incompatible`** (new; `denied`): "two engines would hold the call for different approver roles; MCPack 2.0 asks one". The `denied` record's `rulesFired` is `hold.approvers_incompatible`, then every engine's hits in firing order (§5.3 keeps the first first); its `argHash` is the content hash, as for every refusal at hold admission (§5.1).
  - **The same role from both:** one hold, one approval, as today: the stored hold keeps the role, the first holder's `holdRules`, and the rule's `alsoApprovedBy` (`admit.ts:512`). Nothing new is stored.
- **At the re-check** (a run's check 7, `run.ts:362-394`): the same comparison on the engines' fresh output: two holders with different roles end the hold `rules.other_hold`, as a different role from one engine does today.
- **In watch:** `wouldBe: { outcome: 'deny', stage: 'hold' }`, `hold.approvers_incompatible` first in `rulesFired` (§2.1, row 8).
- **2.1** adds required approvals for such calls (one per engine's obligation; the combined draft's A-6 and A-18, with both round-3 reviews' findings: retries, merged requirements, notifications, grant sweeping, migration). `HoldStatement`, `HoldView` and the hold events change only then, by optional fields, so 2.1 breaks nothing.
- **Tests (AP):** the rule engine and a configured engine holding with the same role (held, one approval runs it); with different roles (refused, the record's rules and `argHash`); a configured engine holding with no role and no rule role (`hold.no_approver`); the re-check with the second engine's role changed after approval (`rules.other_hold`, nothing runs); the same in watch (`wouldBe` deny `'hold'`); a single engine's path byte for byte as today (the existing approval tests unchanged).

---

## 5. Records: `argHash`, scores, exact fitting, `toolError`, rule IDs

### 5.1 `argHash` (Q12 (A); v1 §0.4 item 6) **[PUBLIC, STABLE]**

**The rule:** one form per held call. Every record of a held call carries the hold's content hash, the run's `authorized` record included.

| Records | `argHash` |
|---|---|
| A direct call's `authorized`, `completed`, `uncertain`; a pipeline `denied` once the arguments parsed (`src/gate.ts:1025`); a watch call's `authorized` and `completed` (over the canonical form of the copy it forwarded) | **The argument hash** (canonical arguments alone; `callArgHash`, `src/pipeline/reserve.ts:368-370`): unchanged |
| A call hold's `held`; its `approval` records; the `denied` record of a call refused at hold admission (`hold.approvers_incompatible` included) | **The content hash** (the tool's name and the canonical arguments; `contentHashOf`, `src/holds/hold-store.ts:141-143`): unchanged |
| **A run on approval's `authorized`; a dead letter's re-dispatch's `authorized`** | **The hold's content hash, through `fittingArgHash`:** the hash when the active content key made it, else `null`. **The only change:** today they carry the argument hash, because a run is reserved as a direct call is (`argHashOf`, `reserve.ts:494`, used at `:944`) |
| A run's and a re-dispatch's `completed` and `uncertain`, the late records of v1 §6.3, a hold's `expired` and `dead_letter` | The content hash through `fittingArgHash`: **already so today** (`evidenceFor`, `hold-store.ts:820-845`; `src/approvals/dead-letter.ts:589`) |
| `plan` records; a plan hold's `approval` and `expired` | The plan's request hash: unchanged |
| A check-back's `denied` (`hold.check_back`) | `null` (no staged call, `src/gate.ts:1025`): unchanged |

- **Two hashes in the reserve path, named apart.** For a run, `reserve` keeps computing the operation's argument hash (`opArgHash`), which the operation record stores, the reconcile compares (`reserve.ts:1096`) and the sealed result binds (`sealAd('result', opKey, argHash)`, `:518`, `:527`); it writes `evidenceArgHash`, the hold's content hash through `fittingArgHash`, into the `authorized` record only. A run's own settlement writes its records through `evidenceFor`, as today.
- **`fittingArgHash` is given the method,** not a fixed one: today it tests the prefix `hmac-sha384:<key ID>:` (`hold-store.ts:227-229`), which a later method would miss. The key ring has no method field (`LoadedKeyRing`, `src/keys/provider.ts:137-142`; `keyedDigest` takes the algorithm from its caller, `src/crypto/digest.ts:49-55`), so the caller passes the journal's active hash setting's algorithm beside the active key ID, and the prefix is `hmac-<alg>:<key ID>:`.
- **So** `HoldStatement.contentHash === held.argHash === the run's authorized.argHash === its completed.argHash`, under one content key. **The example's auditor** asserts it: today its check lists the approval, completion and refusal records and leaves the run out (`examples/e2e/run.ts:679`); the run is added.
- **Across a content-key switch** (only dead letters outlive one, v1 §10): a re-dispatch after the switch carries `null` on every record whose hash was made under the earlier key, and records link by `holdId`. **A cross-key test:** a dead letter re-dispatched before the switch carries the content hash; one re-dispatched after carries `null` and the same `holdId`; a late result after the switch likewise.
- **v1 §9.1's table** "What `argHash` covers" is rewritten: two forms for calls (a direct call's argument hash; a held call's content hash, on every one of its records) and the plan form; the paragraph "So one held call's records carry two values" goes. The `CallerEvidenceRecord.argHash` comment (`src/contracts.ts:416`) names the forms.
- **No migration:** nothing is released; a development journal's old values stay as written (`mcpack journal verify` reads no `argHash` value).

### 5.2 Scores in records (not covered, item 3) **[PUBLIC, STABLE]**

- **On `authorized` (a direct call, through stage 9 or the unreserved path; a watch call), `held`, and a `denied` record refused at stage 7:** `scores` is the merge of the stage-7 engines' scores, **by maximum per name, the first 16 names in sorted order** (v1 §3.3 rule 6's order). Today no record carries scores: stage 7 keeps rule IDs only (`src/pipeline/stages.ts:768`), and the `held` record writes `engine` but no `scores` (`src/holds/admit.ts:558-572`). The built-in rule engine returns none (`src/engine/rule-engine.ts:76`).
- **Not on** a run's or re-dispatch's records (their decision is the approval; the hold's scores are on its `held` record), nor on settlement records. **Hook point (21B):** the response hook's scores on `completed`, and their merge with the call's.
- **Absent when empty.** Never on a refusal before stage 7.
- **Values:** any finite number, as v1 accepts from an engine today (`src/engine/risk-engine.ts:222-226`); 21B's rule refusing negative scores is the response hook's.

### 5.3 Fitting records into 16 KiB **[PUBLIC, STABLE]** behaviour (A-23; G-R3-M2, C-R3-2)

**Measured exactly, as committed.** A record is measured as the writer measures it: the UTF-8 of `JSON.stringify([key, value])`, escaping included (`recordBytesOf`, `src/state/records.ts:157-159`; the writer's `recordBytes`, `src/journal/file-store.ts:646-648`, `:1089-1090`), with the chain placeholders the builder sets (`src/state/records.ts:79`), and **after** the changes the commit makes: the `upstream` stamp and the evidence profile (`mapEvidence`, `src/state/records.ts:215`; `withEvidenceProfile`, `src/evidence/profile.ts:100-109`). The fitting code applies both itself before measuring, so what it measures is what the writer gets. **The limit is 16,384 bytes, inclusive** (`PERSISTED_LIMITS.recordBytes`): 16,384 is written, 16,385 is not. No headroom is subtracted.

**Each record is sized by the fields it carries.** In 21A:

| Record | What it carries beyond the common fields and the caller's (`principalKey`, `role`, the tool, `argHash`, `outcome`, `planId`, `holdId`, `policyHash`, `facts`, `upstream`) | How its size is bounded |
|---|---|---|
| A direct call's `authorized` (enforce) | `rulesFired` (one MCPack rule, `quota.reserved`, or none), `scores`, `meta`, `args` under `raw` | Measured exactly at its decision; fitted by steps 1–5 |
| A watch call's `authorized` | the would-be `rulesFired` (up to 16 engine hits), `scores`, `meta` with `wouldDrop`, `wouldBe`, `cumulativeSkipped`, `args` under `raw` | Fitted by steps 1–7; its core always fits (vector W) |
| `held` | the first holder's `rulesFired` (up to 16), `scores`, `meta` (`hash` null), `engine`, `args` under `raw` | Measured exactly at admission; fitted by steps 1–5 |
| `denied` | the refusing rule and the hits beside it, `scores` (stage 7), `meta`, `args` under `raw` | Fitted by steps 1–7; its core always fits (vector D) |
| A run's or re-dispatch's `authorized` | `rulesFired: ['hold.run']`, `approval`, `args` under `raw`; **no `scores`, `meta` or `engine`** (`src/pipeline/reserve.ts:1018-1034`) | Proven at hold admission (below; vectors R) |
| `approval` | MCPack's own rule, `approval`, the hold's facts; no `args` (`src/approvals/queue.ts:283-310`) | Bounded by its fields (vector A) |
| `completed`, `uncertain`, `expired` | MCPack's own rule or two, the facts, `toolError` on `completed` (`evidenceFor`, `src/holds/hold-store.ts:820-845`; `reserve.ts:905-909`) | Bounded by its fields (vector S) |
| `dead_letter` | MCPack's own rules, the operator's `approval` (an override's reason included) (`src/approvals/dead-letter.ts:578-596`) | Bounded by its fields (vector L) |
| `plan` | the plan's own fields, `wouldBe` in watch | Measured exactly; never cut; refused `record_too_large`, in both modes (`src/plans/plan-store.ts:811-826`) |

No record carries `delegation` (the type allows it, `src/contracts.ts:415`, but no builder sets it), so none is budgeted.

**Escaping counts, at the fields' real bounds:**
- a rule ID or a score name is any string of 1–64 UTF-8 bytes without a lone surrogate (`idOk`, `src/engine/risk-engine.ts:141-151`; score names at `:222`): a C0 control character is 1 byte of UTF-8 and 6 of JSON (`\u0001`), so one ID can take 386 bytes with its quotes;
- a role name: at most 64 bytes, any characters (`refuseBadRoleName`, `src/roles.ts:243-253`): 386;
- a tool name in clear: at most 128 bytes (`toolRefOf`, `src/state/records.ts:69-77`): 770; a longer one is its keyed hash;
- `facts`: at most 1,024 bytes of JSON (`bytesOf`, `src/holds/admit.ts:138`; the profile bounds every other record's);
- an override's reason: at most 500 characters, display-escaped (`src/approvals/dead-letter.ts:345-348`; `escapeForDisplay`, `src/display.ts:38-40`): up to 10 JSON bytes a character (`\\u{e01ef}`);
- an attestation: base64url, at most 4,096 bytes (`src/contracts.ts:334`), so nothing escapes;
- `meta`'s names: ASCII by §3.2 rule 2, so nothing escapes;
- a score value: up to 25 bytes (`-0.0000012345678901234567`);
- keyed digests: `hmac-sha384` with a 32-character key ID, 141 bytes: 2.0's only method (`src/serve.ts:1791`); a later method re-runs these vectors.

**The fitting order is fixed:**
1. `meta.values` and `meta.redacted` (`raw` only);
2. `meta.wouldDrop` (watch only);
3. `meta.received`;
4. `scores` past the first 4 names in sorted order;
5. the rest of `scores`;
6. `args` (only in a `denied` or a watch `authorized` record);
7. `rulesFired` past its first 4 (only in a `denied` or a watch `authorized` record).

The step for the response hook's fields on `completed` is 21B's (§0.5).

**What is never cut:** the record's own fields, `wouldBe`, `cumulativeSkipped`, `toolError`, `meta.dropped` and `meta.hash`, `facts`, and **the deciding rules.** Before step 7, `rulesFired` is ordered with the rule that decided the outcome first (the refusing stage's rule, the first critical hit of the engine whose outcome won, `hold.approvers_incompatible`), then the other critical hits in firing order, then the rest; step 7 keeps the first 4 of that order, so a decisive critical hit is kept wherever it fired. (v1 §3.3 rule 6 already orders one engine's hits critical first.)

**Enforce `authorized` and `held`:** steps 1–5 only. `args` and `rulesFired` are never cut there: an audited call keeps its arguments and every rule that decided it, or doesn't run. Still too large: the call is refused `record_too_large` at its decision, as today (the writer refuses the `authorized` batch, `src/evidence/profile.ts:26-31`; a `held` record, `src/holds/admit.ts:590`), and its `denied` record is written, fitted.

**The `cut` field** [PUBLIC, STABLE] (A-23), so a reader can tell a fitted record from a whole one:

```ts
// CallerEvidenceRecord gains:
  /**
   * The fields this record lost to fit the record limit (docs/contracts.md §2.4), sorted: 'args', 'meta' (any of its
   * names or values), 'rulesFired' (past the first 4), 'scores' (some or all). Absent when nothing was cut. An open set:
   * readers ignore a value they don't know.
   *
   * @since v2.0 (Phase 21)
   */
  readonly cut?: readonly ('args' | 'meta' | 'rulesFired' | 'scores' | (string & {}))[];
```

Today's silent cut, a `denied` record re-committed without its arguments (`commitDenied`, `src/state/records.ts:194-203`), and an unused burst's alert without them (`src/plans/plan-store.ts:819-822`), now set `cut: ['args']`.

**At hold admission** (replaces `worstAuthorized`'s budget, `src/holds/admit.ts:193-231`, which counts 16 rule IDs, 16 scores, an engine and the call's delegation hops that no run's `authorized` record carries; with real escaping it would refuse every hold, C-R3-2). A call hold is admitted only when:
1. its sealed request fits, as today (`admit.ts:528-529`); in practice this is the binding limit (`docs/contracts.md:234`: about 7,302 bytes of arguments with an ordinary principal);
2. its `held` record fits, measured exactly as built, fitted by steps 1–5; otherwise it is refused `record_too_large`;
3. its run's `authorized` record fits at its largest for this call: the call's tool and, under `raw`, its arguments; its facts; `rulesFired: ['hold.run']`; the hold's ID; the longest `upstream` the configuration allows; and the largest `ApprovalEvidence` a run's or re-dispatch's record can carry (`'redispatch'` with both execution IDs, a 64-byte approver role at worst escaping, two digests, a 4,096-byte attestation). By vectors R it never refuses a call the held-request bound admits; the check stays as a guard against a later change;
4. the stored hold at its largest (`worstHold`, `admit.ts:237-262`), as today.
- **The other records of a held call** (`approval`, `completed`, `uncertain`, `expired`, `dead_letter`) carry nothing from the call but its tool, digests and facts, so their bound is the vectors' below; a unit test pins each one, so a change that grows them fails before it can make an admitted hold's later record unwritable.
- A plan hold proves its `plan`, `approval` and `expired` records as today (`plan-store.ts:811-826`).

**Vectors** (computed here by a script over the layouts above, measured as the writer measures, with the chain placeholders, the 64-character `upstream` and worst escaping in every free-text field; the RC tests rebuild each with the real builders):

| # | Record | Bytes | Result |
|---|---|---|---|
| R1 | A run's `authorized`, `raw`, arguments at the 8,192-byte held-request bound, tool `x` | 15,865 | fits |
| R2 | The same with a tool name of 128 control characters (the tool and the arguments share the held-request bound) | 15,865 | fits |
| R3 | A run's `authorized`, `facts`, the 128-control-character tool | 8,452 | fits |
| A | `approval`, a 4 KiB attestation, worst escaping | 8,365 | fits |
| L | `dead_letter` of an override: 500 characters each escaped to 10 bytes, a 256-byte proof reference | 13,776 | fits |
| S | `completed` (with `toolError`), `uncertain`, `expired`, worst escaping | 3,420; 3,403; 3,395 | fit |
| H1 | `held`, `facts`, 16 ASCII rule IDs and 16 ASCII score names of 64 bytes, `meta` with 16 names | 6,246 | fits |
| H2 | `held`, `facts`, rule IDs and score names at worst escaping | 16,446 before fitting; 9,760 after steps 1–5 even with the tool and role at worst escaping | fits, `cut: ['meta', 'scores']` |
| H3 | `held`, `raw` at the held-request bound, ASCII throughout | 14,299 | fits |
| H4 | `held`, `raw` at the held-request bound, rule IDs at worst escaping | 24,499 before; 16,853 after steps 1–5 | refused `record_too_large`: fails closed, nothing is held. Its line: arguments of at most 7,703 bytes |
| H5 | `held`, `raw` at the held-request bound, ASCII rule IDs, after steps 1–5 | 11,753 | fits |
| E | A direct enforce `authorized`, `facts`, 16 scores at worst escaping, `meta` | 11,206 | fits |
| W | A watch `authorized`, `facts`, worst-escaped rules and scores, full `meta` | 18,565 before; its core 5,229 | fits after fitting |
| D | A `denied` record's core: 4 worst-escaped rules, `meta` reduced | 4,963 | fits: a `denied` record is always written |

**So a legal held call fits:** every held call within the held-request bound whose engines' rule IDs don't escape is admitted with all its later records (H1, H3, H5 with R, A, L, S); escaping-heavy score names cost the `held` record its scores (H2), never the hold; only under `raw`, with arguments near the bound and rule IDs at worst escaping, is the call refused (H4), at admission, before anything is stored.

**Tests (RC):** for each phase that grows, records at 16,383, 16,384 and 16,385 bytes as the writer measures them, built with legal escaped fields (control characters in rule IDs, score names, roles and tool names), the profile and the `upstream` stamp applied: 16,384 written, 16,385 refused or cut exactly as the table says, `cut` set to exactly what was cut; an enforce `raw` call one byte over refused, its `args` in no record; every vector above rebuilt with the real builders; a held call admitted at H4's line whose later `approval`, run `authorized` and settlement records are written; a decisive critical hit fired fifth, kept after step 7; the pinned bounds of `approval` and the settlements.

### 5.4 The `toolError` flag (v1 §0.4 item 5; carry 4): built here, settled in 21B

**Decision: built in 21A, with the records.** Why:
- It reads nothing the response hook makes: it is set from the settlement's own result (`isError`) and MCPack's no-answer provenance (`isNoAnswer`, by object identity, `src/backend.ts:247-273`), both at hand where `completed` is written today.
- 21A already changes every settlement path's record for exact fitting (§5.3), so the flag lands in the same plans and tests, once.
- Watch's trail is 21A's: a forwarded call whose tool failed is visible on its `completed` record.
- **The cost:** v1 §9.3 says "Phase 21 adds it together with the response hook's fields, so `completed` changes once". With the split, `completed` changes twice on unreleased `main` (this flag in 21A, the hook's fields in 21B). Nothing is released, and readers ignore fields they don't know (v1 §0.2), so no reader breaks; §9.3's sentence is rewritten. The flag stays marked [PROVISIONAL] until 21B's freeze settles it (§0.1).

**The shape, v1 §9.3's, unchanged:** `toolError?: true` on `completed` records only, when **the tool's own result** had `isError: true`:
- the reserved settlement (`src/pipeline/reserve.ts:841-855`): `completed` with `allow` for a tool with side effects, with `deny` (`quota.failed`) for one without;
- the unreserved path (`:916-918`), every watch call included;
- a run on approval of a `sideEffects: 'none'` tool that failed (`hold.failed`; `src/approvals/run.ts:472-487`);
- v1 §6.3 (b)'s after-settled `completed` records, when the result was an error.

**By origin, not by text:** a failure MCPack made itself (`isNoAnswer`) never sets it, whatever its text; a build-mode handler's own throw and an upstream's `isError` result do, being the tool's answer (v1 §6.3). Never `false`; never on `uncertain` (the rule `hold.tool_error` says it there). **Analytics:** a `completed` record with outcome `allow` is a `call` event whatever `toolError` says, as v1.1 and Phase 19 decided (`src/evidence/analytics-view.ts:18-21`), late tool errors included; documented in `docs/analytics.md` (not covered, item 7).

### 5.5 New and changed rule IDs **[DOCUMENTED]** (carry 6)

| ID | Phases | Meaning |
|---|---|---|
| `hold.approvers_incompatible` | `denied` | New. Two engines would hold the call for different approver roles; MCPack 2.0 asks one (§4) |
| `plan.watch_only` | `denied`; `completed`, `dead_letter` (deny) | New. An enforce copy refused a plan declared in watch mode (a run on approval or a retry included) |
| `evidence.buffer_full`, `journal.disk_low`, `journal.failed` | `denied` | Existing; now also on a refusal at the `authorized` commit when D9 began after the pipeline's question, in place of `quota.store_refused` (§2.7) |
| `journal.superseded` | `denied` | Existing; now also on a batch queued before its copy learnt of a newer generation (§1.7 R5) |

- **No `watch.*` ID** (Q6). `response` and `watch` stay reserved (`src/contracts.ts:105`); 21B adds `flow` and `session`.
- `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` gain each change in the plan that first writes it.

---

## 6. Appendix B additions: breaking changes on unreleased `main` in 21A

For Phase 22's migration guide, after B-20-1 to B-20-21 (`ADR-004-v1-HISTORY.md`, Appendix B). They replace the combined draft's B-21-1 to B-21-27; 21B numbers its own. None affects 1.1.x users beyond the CHANGELOG's "Upgrade notes (2.0.0 in progress)". The 21A plan outline assigns each to a plan.

| # | Change | Who notices | From |
|---|---|---|---|
| B-21A-1 | **A gated deployment configured for enforce runs in watch mode unless the separate-OS-user check passes** (§1): every run where the agent and the gate share a user (laptops, the example, CI, tests through the public API); a gate not started through a root-owned launch chain that `exec`s Node; a gate in an administrator or container-runtime group; private files that aren't the gate's user's alone, or are symbolic links; code or launch-chain files that aren't root's, or are writable by others | Every deployment that enforced as the agent's user | B-21-1 |
| B-21A-2 | **`config.enforce` is needed to enforce:** `launcher` and a five-statement `declaration` (six on WSL); without it the `launcher` and `declaration` checks fail, and the copy runs in watch, or, with `require: true`, refuses to start | Every deployment meant to enforce | B-21-2 |
| B-21A-3 | **The developer approver makes an enforce deployment fall back to watch** | stdio deployments with `config.developerApprover` | B-21-3 |
| B-21A-4 | **The writer record gains `enforcement`,** and its `mode` is the effective mode. The record is closed, so a journal written by 21A can't be opened by earlier code from `main` | Anyone opening a 21A journal with an older `main` build | B-21-4 |
| B-21A-5 | **The configuration fingerprint is `fingerprint: 2`:** it gains the configured mode and `config.enforce`, and loses the policy hash, which the mode record's pin binds instead (A-22). A development deployment upgraded from Phase 20's `main` needs a new generation | Development deployments on `main` | B-21-5, changed |
| B-21A-6 | **The startup order:** the keys load and the journal opens before a proxy upstream starts or a wrapped server connects; a copy refused there starts nothing, and one whose upstream fails leaves no writer record; the checkpoint anchor is extended before the writer record on every startup | Tests and tools that relied on the old order; operators reading startup errors | New |
| B-21A-7 | **Caller `_meta` reaches upstreams:** valid `traceparent` and `tracestate` in both modes, allow-listed keys in enforce, every key not always stripped in watch; progress relayed with MCPack's own token (RA-11 reversed) | Upstreams that assumed no caller `_meta`; the example's ledger check in watch | B-21-7 |
| B-21A-8 | **Result `_meta` is filtered:** MCPack's family, MCP-reserved keys and host-action keys are removed from a result's, its content parts' and its embedded resources' `_meta`, at settlement and again at delivery | Clients that read an upstream's `io.modelcontextprotocol/*` or `mcp/*` result keys | B-21-8 |
| B-21A-9 | **A held call's run `authorized` record carries the hold's content hash** as `argHash`; it carried the argument hash | Evidence readers that compared a run's `authorized` `argHash` with a direct call's | B-21-9 |
| B-21A-10 | **A call two engines hold for different approver roles is refused** `hold.approvers_incompatible`, and a run whose re-check finds that is ended `rules.other_hold`; it was held for the first holder's role alone | Deployments with a rulebook and a risk engine that both hold | Replaces B-21-10, B-21-23 |
| B-21A-11 | **A D9 refusal at the `authorized` commit records its cause's rule** (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`) and counts in `refusedD9`; it was `quota.store_refused` | Operators counting `quota.store_refused` | B-21-13 |
| B-21A-12 | **In a watch copy, `createApproverListener()` resolves a listener that never listens, `whenActive()` rejects at once, and `handle.approvals.decide` and `act` answer `'watch_mode'`,** a new `ApprovalRefusal` member (HTTP 409) | Scripts that await a listener in a copy that fell back; code that switches exhaustively over `ApprovalRefusal` | B-21-14 |
| B-21A-13 | **`MCPackMetrics` gains required members:** `copy.mode`, `copy.enforcement`, `decisions.wouldDeny`, `decisions.wouldHold`, `plans.wouldDeny`, `plans.wouldHold` | Code that constructs `MCPackMetrics` objects (test fixtures) | B-21-16, without `responses` |
| B-21A-14 | **Copies of one generation never mix effective modes,** and a generation of the other mode serves only after every older copy has exited (§1.7): a copy that would mix refuses to start; during a hand-over between modes no copy serves gated calls | Deployments of several copies where one would fall back; operators changing mode between generations | B-21-17, changed |
| B-21A-15 | **The static principal over HTTP is refused in every mode,** gated or not; `identity.allowStaticOverHttp: true` no longer opens it | Deployments that planned to use it in watch | B-21-18 |
| B-21A-16 | **In an enforce copy, the approver socket's temporary-directory fallback is refused** | Deployments with a long `journal.dir` path that relied on the fallback | B-21-20 |
| B-21A-17 | **Watch's unrecorded episodes:** a `gap` record with `gapCount: 0` opens each, before its first unrecorded dispatch; counting `gap` records follow every 60 s and at its end, under stable IDs | Readers of `gap` records that assumed one per episode, or a count above 0 | New |
| B-21A-18 | **A `plan` record whose engine denied keeps the engine's rule IDs** beside `plan.engine_deny` | Evidence readers that expected one rule | B-21-21 |
| B-21A-19 | **The launch chain must be root's, and the credential reaches the gate by a private file or the service manager** (§1.3): a gate started from a unit or property list its own user owns, a user-level service manager, Homebrew's Node, a code tree with links leading out of it, or code on Windows storage under WSL, fails `owner` or `ancestor_user`; a root-only credential file read under `sudo` can't work | Operators of a user-level service; macOS installs with Homebrew's Node; pnpm installs with hard links into a store | B-21-24, widened |
| B-21A-20 | **A superseded copy's batch queued before it learnt of the newer generation is refused** `journal.superseded`; it was written | Nobody, unless a test relied on the overlap | New |
| B-21A-21 | **Hold admission sizes the later records by their own fields** (§5.3): some calls `worstAuthorized` refused are now held; a `held` record may lose `meta` details and `scores` to fit (`cut`); a `denied` record that loses its arguments says so (`cut: ['args']`) | Callers with long delegation chains (now admitted); evidence readers | New |
| B-21A-22 | **The example runs in watch mode** and says so; in watch, its agent's own `_meta` key passes through and is recorded, so its ledger check changes there; its watch run doesn't wait for a listener | Readers of the walkthrough | B-21-15 |

**Additive, not breaking:** configuration: `config.mode: 'watch'`, `config.enforce`, the rulebook's `meta`; types: `EnforceConfig`, `WouldBeStage`, `MetaEvidence`, `MetaKeyRule`, `MCPackHandlerContext.meta` and `reportProgress`; evidence: `wouldBe`, `cumulativeSkipped`, `toolError`, `meta`, `cut`, and `scores` on the records of §5.2; the rule IDs of §5.5; the CLI: `mcpack enforce check`, `journal verify`'s `writer:` and `mode:` lines; `PERSISTED_LIMITS.metaEvidenceBytes`, `META_LIMITS`.

---

## 7. The tests 21A ships

### 7.1 The test families

| Family | What | Section |
|---|---|---|
| EN | The check through its seams: every row and status; the `sudo` and `doas` vectors 1–21; the private and trusted sets, links in the code tree, WSL storage of both sets, macOS ACLs; the lines, the timer, the metric, the writer record (old and new, each inconsistent report refused); `require: true` refusing; `mcpack enforce check` and `journal verify` | §1.4, §1.6, §1.8, §1.11 |
| LA | The reference launcher: the exact environment, no token in any process's arguments, an argument refused, a root-only credential unreadable, `launcher` passing with §1.3's configuration | §1.3, §1.11 |
| PIN | The startup order and the mode record: nothing started on a refused journal step; no pin from a failed upstream or a drift; leases, both modes started at once; the policy hash at activation; hand-overs in both directions with a call in flight, the queued batch refused, the wait timing out and resuming, a crash after the announcement, a key-switch startup, a torn batch, compaction, a pre-21 journal | §1.5, §1.7, §1.11 |
| T-J | T-J2, T-J4 (i)–(vii), T-J5, T-J6; the `separate-user` CI job; the board's WSL and macOS runs, judged apart from the seams | §1.11 |
| WT | WT-bytes, WT-ordered, WT-seeded (§3.9). **WT-verdicts:** a scripted call for each stage enforce would refuse (`'arguments'`, `'clock'`, `'plan'`, `'rolling_cap'`, `'rules'`, `'engine'`, `'hold'`, `plan.watch_only`) forwarded with its `wouldBe`, rules and `cumulativeSkipped`; role, `forbiddenFor`, closing and superseded refusals and always-on failures refused; zero calls blocked on risk over the script and 10,000 seeded calls; plans by §2.3's table (the loop over every tool, the engine's rules kept, actual and simulated admission apart, a would-be held plan weighing 2 and counted for 15 minutes in the simulation only); watch over an earlier enforce generation's usage, plans and holds (§2.9); duties, the listener (`whenActive` rejects) and `'watch_mode'` (§2.6); an enforce copy refusing a watch plan with `plan.watch_only` dispatching nothing (a counting upstream: zero) on a direct call, a run on approval and a reconcile retry | §2, §3.9 |
| D9 | Each row of §2.7's table with one dispatch, the cause captured and `refusedD9` counted; the opening `gap` record before the first unrecorded dispatch, under the `buffer` and `disk` causes, and the once-per-episode line when it can't be written; counting records every 60 s on a fake steady clock; a gap write whose durable wait timed out, landing late and retried with the same ID: counted once; a timed-out `authorized` batch that lands (its `completed` follows) and one that fails (counted once in a gap, no `completed`) | §2.7 |
| MT | `_meta` | §3.10 |
| AP | Two engines holding one call | §4 |
| RC | Record fitting at 16,383, 16,384 and 16,385 bytes; the vectors; `cut`; the admission proof; `argHash` (the cross-key test, `fittingArgHash` under each hash setting, the example auditor's run check); scores merged; `toolError` on each of its four paths and never on `uncertain`; analytics on a late tool error | §5 |
| Latency | A quick latency cell in the `_meta` and records plans (the per-call work 21A adds: scores and `meta` in records, the relay) | §8 N9 |

The MRTR and MCP-tasks checks run at 21A's start and close (D-21-23).

### 7.2 The live test after the phases: what 21A leaves (Q7; `STATE.md`, "LIVE TEST AFTER THE PHASES")

- **When:** once the 2.0 phases are finished, before the release, separate from Q14's acceptance (§1.11), which gates `sameUserCheckReady`. 21A leaves the `_meta` part's runbook (`docs/live-test.md`, the steps and what to capture) and its test servers in `test/harness/`, with self-checks, as Phases 18 and 19 did; 21B adds the cross-agent part.
- **Each check is paired with a gate-off control:** the same client and request, straight to the same test upstream.
- **The `_meta` design** with real clients (Claude Code, Claude Desktop and at least one other), through a proxy gate, in enforce (a separate gate user) and in watch:
  1. a long call's progress shows in the client;
  2. a `traceparent` the client sends arrives at the upstream;
  3. an extension key is dropped in enforce unless allow-listed, and passes and is recorded (`wouldDrop`) in watch;
  4. an agent's `mcpack/…` and `io.modelcontextprotocol/…` keys never arrive; the test upstream logs every `_meta` key with its source, so the client SDK's own envelope keys are told apart from the agent's;
  5. a result carrying `mcp/www_authenticate` arrives without it, shown by the client-side harness's log against the control;
  6. a held call's run carries none of the caller's keys.
- **The record:** client versions, each step's result, the control's, and the evidence records produced. A failure goes to the board before the release.

---

## 8. Open items for the board

Items keep the combined draft's numbers where they stay in 21A; new items are N1–N10. **(decided)** means the CTO decided on the reviews and only the board's OK is asked.

1. **The launch chain** (§1.3; A-10) **(decided, changed).** **Recommendation:** a root-controlled chain whose reference launcher replaces the environment first, reads a gate-readable private credential (or the service manager delivers one), keeps the token out of every process's arguments, and removes the shell's own variables before exec'ing Node; Node and the code root-owned on every platform (on macOS from the official archive, not Homebrew); links in the code tree only within the trusted roots; both sets on Linux storage under WSL.
2. **The gate's own privileges** (§1.4). **Recommendation:** fail on an administrator or container-runtime group, or an effective capability.
3. **One mode per generation** (§1.7; A-9) **(decided, changed).** **Recommendation:** reserve before the upstream; pin with the first writer record after validation, with the policy hash; a hand-over between modes announced, persisted, and completed under exclusive presence; queued older batches fenced.
4. **Privilege rules** (§1.4) **(decided).** **Recommendation:** as combined item 4: `""` and no `SETENV` for `sudo`, bare `args` and no `keepenv` or `setenv` for `doas`; every applicable `Defaults` evaluated; `env_keep` fails only for a loader name; an administrator's `ALL` or root `declared`.
5. **Progress `message`** (§3.4). **Recommendation:** dropped in 2.0; revisit after the live test.
6. **Result `_meta`** (§3.7; A-15). **Recommendation:** filter the result's, content parts' and embedded resources' `_meta`, MCP-reserved keys included, at settlement and again at delivery.
7. **Build mode** (§3.8). **Recommendation:** `ctx.meta` (a deep frozen copy) and `ctx.reportProgress` (a no-op once settled).
8. **The listener in a watch copy** (§2.6). **Recommendation:** it resolves and never listens; `whenActive()` rejects at once.
9. **Approvals in a watch copy** (§2.6; A-14) **(decided).** **Recommendation:** the new `'watch_mode'` refusal.
12. **`mcpack enforce check`** (§1.8). **Recommendation:** ship it as a dry run listing every unverified item even on exit 0.
13. **Skipped cumulative checks** (§2.2). **Recommendation:** the typed, open `cumulativeSkipped` field.
15. **Merged scores** (§5.2). **Recommendation:** the call side here: by maximum per name, the first 16 names sorted; the response side is 21B's.
17. **Fitting records** (§5.3; A-23) **(decided, changed).** **Recommendation:** exact measurement after the profile and stamp, 16,384 inclusive; each record sized by its own fields, escaping at the fields' real bounds; enforce `authorized` and `held` lose only `meta` details and scores, never `args` or rules; the run's `authorized` proven at admission by its real fields; the vectors as tests.
18. **Key limits in watch** (§3.2). **Recommendation:** rules 1, 2, 10 and 11 apply in watch too, and the byte-identity claim is scoped to match (§3.9).
19. **Plans in watch** (§2.3). **Recommendation:** as §2.3, with actual and simulated admission apart.
20. **`ancestor_user`** (§1.4). **Recommendation:** walk the whole tree; state the PID-namespace and reparented-orphan limits.
23. **The static principal over HTTP** (§2.9; A-13). **Recommendation:** refused in every mode.
25. **Approvals from another machine** (§1.9) **(decided).** **Recommendation:** the TLS proxy to the protected Unix socket, never a loopback port.
26. **`config.enforce.require`** (§1.2; A-19) **(decided; the board's option).** **Recommendation:** off by default, recommended for production.
29. **Watch dispatches nothing could record** (§2.7; A-24) **(changed: no sessions).** **Recommendation:** the opening `gap` record before the first unrecorded dispatch, counting records under stable IDs, the once-per-episode line when nothing can be written; the session repair is 21B's.
- **N1. `toolError` in 21A** (§5.4). **Recommendation:** build it here, with the records; settle its mark in 21B's freeze. The alternative is to leave it wholly to 21B, as v1 §9.3's "changes once" sentence assumed.
- **N2. The fingerprint without the policy hash** (§1.5, §1.7; A-22). **Recommendation:** accept it, with the pin binding the policy hash at activation. The alternative, the manifest carrying the policy hash, changes the sealed manifest's format and the `mcpack manifest` commands.
- **N3. The waits** (§1.7). **Recommendation:** a 120 s reservation lease and a 60 s hand-over wait, both [DOCUMENTED] constants, not configuration; accept that a hand-over between modes stops gated calls until every older copy has finished its calls in flight.
- **N4. The `cut` field** (§5.3; A-23). **Recommendation:** add it, so a fitted record can be told from a whole one, today's silent `args` cut on `denied` records included.
- **N5. `toolsCannotActAsGateUser`** (§1.2). **Recommendation:** add the statement: a proxy upstream and a build-mode handler run as the gate's user, so a tool that acts on the machine for an agent could otherwise reach the journal and the keys within the rules. Neither review named it.
- **N6. A rule's alternates under an engine's role** (§4). Today a hold whose role a configured engine chose still stores the rule's `alsoApprovedBy` as alternates (`src/holds/admit.ts:512`), so the rule's alternates may approve a hold the engine sent to another role. **Recommendation:** keep today's behaviour in 2.0, as the board's split asked ("the single-requirement path stays as it is today"), document it, and change it with 2.1's approvals; or, the board's choice, store the alternates only when the hold's role is the rule's own, a one-line change with a B entry.
- **N7. Watch's per-person admission across a content-key switch** (§2.3). **Recommendation:** not carried in 2.0, since the carried list is one record today; the deployment-wide records still bound watch's storage. The paged carry index is 21B's.
- **N8. Hold admission's stateless checks in watch** (§2.1, §4). **Recommendation:** evaluate `hold.no_approver`, `hold.approvers_incompatible`, `hold.request_too_large` and `hold.facts_unshowable` in watch as `wouldBe` deny `'hold'`; record the rest as `wouldBe` hold.
- **N9. The judged latency run** (D-21-20). **Recommendation:** quick cells in 21A's plans, and one judged run at 21B's close covering both parts, unless a 21A quick cell shows a gated p99 within 20% of a limit, which triggers a judged run at 21A's close.
- **N10. The conformance suite** (§0.5). **Recommendation:** `SUITE_VERSION` stays 1 through 21A; 21B raises it once, with its checks and samples carrying 21A's fields.

**Combined items not in 21A:** 10, 11, 14, 16, 21, 22, 24, 28, 30 go to 21B; 27 (required approvals) goes to 2.1, and §4 is 2.0's behaviour.

**For the board's attention** (decided by its answers, but changing something signed): RA-11 is reversed (A-1); the writer record gains a field, and the journal a mode record and watch admission keys (A-8, A-16); watch needs a journal (A-7); Q1's fallback changes for several copies and for hand-overs between modes, and a deployment may refuse it altogether (A-9, A-19).

---

## 9. What the board signs in 21A-01

1. **The separate-OS-user check** (§1): `config.enforce` with `require` and the five-statement declaration; the launch chain, the credential delivery and the reference launcher; what macOS and package-manager installs need; the checks, statuses and vectors; the startup order; the lines, the metric and the writer record's field; the mode record (reservation, pin, hand-over, fence); the CLI; the approval channel; the seams; the tests, the CI job and the evidence that unlocks `sameUserCheckReady`. With **amendments A-9, A-10, A-19 and A-22**.
2. **Watch mode** (§2): what still blocks, `wouldBe` and `cumulativeSkipped`, plans, quotas, duties and approvals, D9 and unrecorded episodes, admission. With **amendments A-5, A-7, A-13, A-14, A-16 and A-24**.
3. **`_meta`** (§3), with **amendments A-1 and A-15**.
4. **Two engines holding one call** (§4), with **amendment A-21**, and multi-step approvals moved to 2.1.
5. **Records** (§5): `argHash`, scores, exact fitting with `cut`, `toolError` built here, rule IDs. With **amendments A-8, A-17 (21A's part) and A-23**.
6. **Appendix B** (§6), **the tests** (§7) and **the open items** (§8).

*Format: 21A-01 records the sign-off by changing this file's status to SIGNED OFF with the date and any changes, as 20-01 did.*

---

## 10. Not verified here

- **WSL interop:** whether a Windows-side process can start a process in the distribution as a chosen user without a password. §1.11 item 3 is the board's early check; until then `wsl` is `declared` and the guide says "unverified". Verified here: this machine's kernel release (`6.6.87.2-…-WSL2`).
- **The reference launcher under real `sudo` and `doas`:** tested here only as the shell pattern, run directly on this machine (its Linux distribution under WSL2; `dash` and `bash`; `sudo` 1.9.15p5 installed, not run, and no `doas`). The CI job (LA) and the board's runs test it for real.
- **macOS:** the `ps` keyword for the saved user ID (`svuid`), `/bin/ls -lde`'s ACL output and its `deny` entries, `/usr/bin/id -Gn` for directory-service groups, `sudoers`' mode and `""` semantics there, a launchd property list's ownership rule, user creation in CI (`sysadminctl`), who owns Homebrew's prefix on each chip family and `/usr/local`, the official Node archive's layout, and whether `process.execPath` is a resolved path there. Verified here: `/etc/sudoers` is mode 0440, owned by root, on this Linux machine.
- **systemd's `LoadCredential=`:** the credential directory's owner and mode as the gate's user sees them, and the systemd version that the docs' unit needs.
- **Package managers:** that pnpm's `--package-import-method=copy` layout keeps every link inside the project, and how Yarn Plug'n'Play's loader appears in `execArgv`.
- **`sudo` and `doas` semantics** the vectors rest on (an explicit `""` allows no arguments, `SETENV`, `doas`'s bare `args`, `keepenv`, `setenv`, a rule with no target meaning every user, a run-as list left out meaning root, command-scoped `Defaults`, the distribution default `env_keep` of locale names): taken from the reviews and the manual pages they cite, not run against real `sudo` or `doas`; the CI job checks them against both.
- **Linux ACLs:** that a mode with no group bits masks every named ACL entry is the POSIX rule, not tested here.
- **The host-action key** `mcp/www_authenticate`: its meaning comes from the reviews, not the SDK 2.4.0 (which defines no such key) or the specification. §3.7 removes it either way.
- **The Trace Context forward-compatibility rule** for `traceparent` versions above `00`, and the specification's reserved-prefix wording, weren't re-read.
- **SDK 2.5.0** (the latest on 2026-12-13): the facts here are 2.4.0's. The relay's `onprogress` and `ctx.mcpReq.notify` are rechecked against the installed version when the `_meta` plan starts.
- **The record vectors** (§5.3) were computed by a script over the records' stated layouts and the builders' field lists read here, not by the code that will write them; the RC tests rebuild them with the real builders.
- **An upstream's startup time:** MCPack sets no timeout of its own on the upstream's `initialize` (`src/proxy.ts:220-224`), so the 120 s lease may lapse for a slow upstream; that only risks a refusal at activation (fail closed), never a mixed generation.
- **The latency cost** of 21A's per-call work (scores and `meta` in records, the relay): not measured; the quick cells decide (N9).
- **Whether the CI runner can start a transient system service** for T-J4 (iii): a spike in the CI plan; the seams and the board's runs cover it otherwise.
- **The code-tree walk's cost** at startup (up to 100,000 entries) is not measured.

---

## 11. Carried from the combined draft

### 11.1 The third review round's findings

`G-R3-` rows are the first review's round-3 findings, `C-R3-` rows the second review's, as `G-` and `C-` were in the combined draft's §18.

| ID | Finding | Where it went | How |
|---|---|---|---|
| G-R3-B1 | The fingerprint and policy hash can't exist before the upstream as ordered; a failed startup pins the mode | **Fixed here** | The pre-flight without tool schemas; the fingerprint without the policy hash, the pin binding it (A-22); read-only checks, a reservation before the upstream, the writer record and pin only after validation (§1.5, §1.7 R1–R3) |
| G-R3-B2 | The reference launcher can't read a root-only credential under `sudo` or `doas`; Homebrew's Node and symbolic-linked installs fail the walk | **Fixed here** | A gate-readable private credential read after `env -i`, or service-manager delivery; macOS and package-manager requirements, buildable (§1.3) |
| G-R3-B3 | A-18's required approvals break `'repeat'` retries and contradict `ApprovalRequirement.engine` | **Moved to 2.1** | 2.0 refuses differing roles (§4, A-21); the single-requirement path, its `'repeat'` included, is unchanged |
| G-R3-M1 | `screen_lost` in `unscreened` outlives the 24-hour flag and mixes response and flow losses | **Moved to 21B** | Sessions |
| G-R3-M2 | Phantom `meta` in the run's and approvals' size proof | **Fixed here** | Each record sized by its own fields; no `meta` on runs, re-dispatches, approvals or settlements (§3.5, §5.3) |
| G-R3-M3 | One quiet second doesn't wait for older dispatches | **Fixed here** | The announced hand-over under exclusive presence (§1.7 R4) |
| G-R3 scope | Split the phase; defer A-18 | **Done** (the board, 2026-12-14) | §0.1 |
| C-R3-1 | The hand-over: dispatches outlast a quiet second; a writer before validation supersedes a healthy generation; no reservation; the intended mode lost in a crash between the switch announcement and the deferred writer | **Fixed here** | R2 before the upstream; R3 after validation; R4 with exclusive presence, covering queued batches and D9's unrecorded dispatches; R6 fixing the mode in the switch announcement; R5's fence (§1.7) |
| C-R3-2 | The admission proof rules out every hold: rule IDs and score names escape sixfold | **Fixed here** | Fields at their real escaping, each record sized by what it carries, the run's `authorized` proven by its real fields, settlements bounded with their action evidence; vectors (§5.3) |
| C-R3-3 | The paged carry publication overwrites the active index's pages | **Moved to 21B** | The paged carry index goes with sessions; 21A doesn't grow the carried list (§2.3, N7) |
| C-R3-4 | The launcher can't read its credential, puts the token in arguments; WSL's trusted code; the grant on all three platforms | **Fixed here** | §1.3's launcher (tested as a pattern); WSL storage for both sets (§1.4); the grant in the CI job and the board's WSL and macOS runs (§1.11 item 4) |
| C-R3-5 | A full default extraction can look complete | **Moved to 21B** | `FlowDetector` |
| C-R3-6 | The approval lifecycle of required approvals | **Moved to 2.1** | §4; N6 records the one part that is today's behaviour (alternates under an engine's role) |
| C-R3-7 | Marker deadlines and capacity | **Moved to 21B** | Pending markers |
| C-R3-8 | Watch loss can expire early or count twice; gap writes need stable IDs | **Fixed here** for gaps; **moved to 21B** for the loss state | Stable IDs, outcomes awaited, the opening record (§2.7, A-24); the 24-hour loss state and 1,024-person list are sessions' |
| C-R3-9 | A sweep can't re-key an absent caller | **Moved to 21B** | Key rotation of sessions |
| C-R3-10 | Detector upgrades | **Moved to 21B** | `FlowDetector` |
| C-R3-11 | The projection's enumeration | **Moved to 21B** | The response hook |
| C-R3-12 | The public guard can't validate file input | **Moved to 21B** | The unknown-phase reader types go with the freeze; 21A adds none (§0.5 item 7) |
| C-R3 scope | Split A-18 into its own phase; refuse differing roles meanwhile | **Done** | §0.1, §4 |

### 11.2 Earlier rounds' rows that apply to 21A

Every row of the combined draft's §18 whose subject is in 21A, with where 21A carries it. The rest (G-B1, G-B4, G-M3, G-M7, C-4, C-5, C-10, C-11, C-16, G-R2-B2, G-R2-M1, G-R2-m1, C-R2-4, C-R2-6, C-R2-7, C-R2-10, C-R2-11) are 21B's; G-B5, C-6, G-R2-B1 and C-R2-2 (multi-engine approvals) are 2.1's, with §4 in 2.0.

| Row | Subject | In 21A |
|---|---|---|
| G-B2, C-2 | The launcher's grant: `""`, `SETENV`, `keepenv`, `setenv`, `launcher.wrapper`, effective grants | §1.2, §1.4 vectors |
| G-B3, C-8 | `meta.values` as gate tags; nested credentials; key order; the trace dependency; duplicate members; progress tokens | §3.1, §3.2, §3.5 |
| G-B6, C-1 | A fallback beside enforce copies | §1.7 (A-9) |
| G-M1 | The approver socket's temporary-directory fallback | §1.9 |
| G-M2 | T-J5 and the key file; `O_NOFOLLOW` on the manifest; gating before the manifest; the saved ID | §1.4, §1.5, §1.11 |
| G-M4, C-9 | Progress tokens bounded; the relay's per-call and per-principal limits; `reportProgress` after settlement | §3.2, §3.4, §3.8 |
| G-M5 | Watch's early stops; 64 and 16 attempts | §2.1; the hook's part is 21B's |
| G-M6, C-15 | The sealing check in both modes; static over HTTP; `declare_intent` in watch | §2.3, §2.9; the detector's part is 21B's |
| G-M8 | Stages as names; open `cumulativeSkipped`; `'watch_mode'`; `traceparent` versions | §2.2, §2.6, §3.2; `EvidencePhase` is 21B's |
| G-m1, C-18 | Named tests | §7 |
| G-m2, C-R2-12 | `opArgHash` and `evidenceArgHash`; `fittingArgHash` given the method | §5.1 |
| G-m3 | `_meta` ambiguities | §3.1, §3.2, §3.9 |
| G-m4, C-R2-12 | The writer record's old form and consistency | §1.6 |
| G-n1 | `fsuid`; result `_meta` locations; less `args` room | §1.4, §3.7, §5.3 |
| C-3, C-R2-3, G-R2-M2 | Path components; journal entries; ACLs; the code tree; descriptors; NSS groups and `id -Gn`; `svuid`; WSL | §1.3, §1.4 |
| C-7, C-R2-8 | The approver channel; the TLS proxy to the socket | §1.9 |
| C-12, G-R2-M4, C-R2-9 | Record fitting | §5.3 (rewritten for C-R3-2) |
| C-13, C-R2-5 | Watch plans; simulated admission; D9 causes; a timed-out authorisation | §2.3, §2.7; the lost in-memory list is 21B's |
| C-14 | `argHash`; the example's watch readiness; acceptance apart from the live test | §5.1, §1.11, §7.2; the reader types are 21B's |
| C-17 | `chars` without regular expressions; A-7 and A-8; metrics members; import paths | §3.3, §0.4, §2.8, §6 |
| G-R2-M3 | The pin on a switch startup | §1.7 R6; the carried pages are 21B's |
| G-R2-m2 | `'rolling_cap'` before stage 7 | §2.1 |
| G-R2-n1 | `env_keep` of locale names | §1.4 vector 11 |
| C-R2-1 | A fallback with production credentials; supersession; null generations | §1.2 (`require`), §1.7 |
| Combined §18.4 and §18.9 | A superseded copy's commit looks like D9's; the example awaits `whenActive()`; a run's `completed` already has the content hash; state-only batches pass D9; a held plan weighs 2 for 15 minutes; an engine's role falls back to the rule's | §2.1, §1.11, §5.1, §2.7, §2.3, §4 |

### 11.3 Found in this draft, named by neither review (each checked in the code)

- **The policy hash depends on the served schemas** (`src/rulebook/validate.ts:247`, `:527`, `:838-840`), so it can't precede a proxy upstream; hence A-22.
- **No evidence record carries `delegation`,** though `worstAuthorized` budgets the call's hops (`src/holds/admit.ts:205`; the builders, `src/pipeline/reserve.ts:567-583`, `src/gate.ts:1018-1032`, `src/holds/admit.ts:558-572`, set none); and **a run's `authorized` record carries no scores, no engine and one rule** (`reserve.ts:1018-1034`), so today's admission budget over-counts.
- **A proxy upstream runs as the gate's user** (`src/proxy.ts:241-256`), so a tool that acts on the machine could reach the gate's files: the new declaration statement (N5).
- **Shells export `PWD` and `OLDPWD` after `cd`, and `bash` `SHLVL`,** which would fail the launcher's exact environment; tested, and the reference launcher removes them.
- **`writeGap` mints a new ID on every attempt** (`src/evidence/buffer.ts:392`), so a late landing and a retry would both count (C-R3-8's gap part).
- **A queued batch of a superseded copy is written after the newer writer record** (`src/journal/writer.ts:528-535`; the drain's refusal covers only later commits, `src/serve.ts:1658`): R5.
- **A rule's alternates are stored under an engine's role** (`src/holds/admit.ts:512`): N6.
- **`process.execPath` is a resolved path,** so `command[0]` names a link's target.
- **The combined draft's `parseSent` reference** (`stages.ts:950-952`) pointed at another function's lines; the call is at `stages.ts:635`, the function at `:940-942`.
