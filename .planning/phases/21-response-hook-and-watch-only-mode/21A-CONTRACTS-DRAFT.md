# Phase 21A: Contracts draft (plan 21A-01)

**Status:** DRAFT for the board, revised 2026-12-15 after review round 2 (§13), on the CTO's decisions on its findings; before that, 2026-12-14 after review round 1 (§12) and the board's two simplifications for 21A (`21-CONTEXT.md`, "Board decision: two simplifications for 21A"; **S1** and **S2** below). It takes the 21A sections of the combined draft (`21-CONTRACTS-DRAFT.md`, `738343b`), first written as `cd8b3ec`, revised as `bf1f21e`. The board's answers to Q1–Q7, Q12 and Q14 stand, as S1 and S2 amend them. Where this draft changes the behaviour of an answer or of signed text, §0.4 names it as an amendment. One review round remains, the third and last for 21A.
**What this is:** every contract change 21A makes before its code is written:
- the separate-OS-user check, the launch chain and its credentials, the startup order, the report, and the mode across copies and generations (§1);
- watch mode without sessions or response screening (§2);
- the caller's and the upstream's `_meta`, with the progress relay (§3);
- calls and plans that two sources hold for different approver roles (§4; multi-step approvals move to 2.1);
- `argHash`, scores in records, exact record fitting, `toolError` and rule IDs (§5);
- Appendix B additions (§6), the tests 21A ships (§7), open items (§8), what the board signs (§9), what isn't verified (§10), what was carried from the combined draft (§11), and the responses to review rounds 1 (§12) and 2 (§13).

Plans 21A-02 onward build from this text. Where code and this text disagree after sign-off, the code changes, or the question goes back to the board.
**Code baseline:** `plan/21-planning` at `bf1f21e`, which is `main` at `a58cc87` plus planning files: no file under `src/`, `test/`, `scripts/`, `examples/` or `docs/`, nor `package.json`, differs (`git diff dc2d4a9 bf1f21e` is empty for them, as is `git diff 3b7a3b0 dc2d4a9`). File:line references are to that code. MCP SDK facts are from the installed `@modelcontextprotocol/server`, `client` and `core` 2.4.0 (the peer floor), read in the main checkout's `node_modules`, since the worktree has none. §5.3's record sizes were measured with the real builders, compiled from that code (§10).
**Reads with:** `docs/contracts.md` (ADR-004 v1), `21-CONTEXT.md`, `21-RESEARCH.md`, the combined draft, ADR-001 §4.8 and decisions 10 and 11, ADR-003 §1 and §5, `docs/evidence-rules.md`, `docs/journal.md`.

---

## 0. The split, marks and amendments

### 0.1 What 21A settles, and what it leaves

**21A** (this draft): the separate-OS-user check and the trusted launch chain; `config.enforce`; the mode as a configuration choice; watch mode; `_meta` (Q7) with the progress relay; `argHash` (Q12); exact record fitting, with scores written into the existing records; `toolError` (§5.4 says why it is here); the CI and board runs that unlock `sameUserCheckReady` (Q14).

**21B** (its own draft, review rounds and sign-off): the response hook, sessions, pending markers and loss flags, data classes and reach, cross-tool rules and `FlowDetector`, the four guarantees, and the ADR-004 freeze (unknown phases, `SUITE_VERSION` 2, the `PROVISIONAL`-free test). Watch mode in 21A screens no response and keeps no session state; where a 21A behaviour would need 21B's state, this draft specifies it without that state and names the hook point (§0.5).

**2.1:** multi-step approvals (combined amendment A-18). In 2.0 a call two engines hold for different approver roles is refused, and so is a plan its caps and its engine hold for different roles (§4).

**v1 §0.4's six provisional parts:**

| v1 §0.4 item | Where |
|---|---|
| 2. Watch-mode evidence: "would have denied", D9's watch `gap` record, quotas in watch | **Settled by 21A** (§2.2, §2.5, §2.7). D9 refuses in watch mode (S2), so there is no watch `gap` record |
| 3. The separate-OS-user check's report: the writer-record field, the metric, the log line | **Settled by 21A** (§1.6) |
| 6. What `argHash` covers | **Settled by 21A** (§5.1) |
| 1. `evaluateResponse`, `ResponseContext`, the bounded projection, its timeout and throw rules, per-principal drift and reach, data-class labels | **Left for 21B** |
| 4. The cross-tool-rules adapter's name and shape | **Left for 21B** |
| 5. The `toolError` flag | **Left for 21B** as a provisional part. 21A builds the flag in the shape v1 §9.3 already fixes (§5.4); 21B's freeze settles it, with the response hook's fields on the same `completed` record |

"Settled" means the text here is final for 2.0 once signed. Every mark stays as v1 has it until 21B's freeze removes `[PROVISIONAL]`; nothing in 21A is marked `[PROVISIONAL]` that wasn't before.

### 0.2 Marks

The marks of `docs/contracts.md` §0.1, unchanged: **[PUBLIC, STABLE]** (the 2.0.0 API or a format other software reads; after 2.0.0 it changes only in a major release, a minor one adding optional fields, union members only where readers must ignore unknown ones, and exports); **[DOCUMENTED]** (operators rely on it, software shouldn't parse its wording; a minor release may change it with a CHANGELOG note); **[INTERNAL]** (may change without notice).

**Open and closed unions.** A union this draft marks **open** ends in `(string & {})`, and readers ignore a value they don't know: `WouldBeStage`, the items of `cumulativeSkipped` and of `cut`, the check IDs in `enforcement.failed`. Every other union is closed: `GateMode`, `Outcome`, `ApprovalRefusal` (which 21A changes, before the freeze), the record phases.

### 0.3 The mode is a configuration choice (S1)

The board's decision (2026-12-14) replaces the combined draft's configured and effective modes:
- **`config.enforce` given: enforce mode.** The separate-OS-user check (§1) runs at startup and must pass; otherwise startup is refused with a fixed text naming every check that failed (§1.6). MCPack never falls back to watch mode.
- **`config.enforce` not given: watch mode.** For a gated deployment (a rulebook, a manifest or a risk engine in the configuration) the check still runs, as a report: the startup line, `metrics().copy.enforcement` and the writer record say which checks failed, so the operator sees why enforce isn't available (§1.6).
- **One rule for every deployment.** A deployment with neither rulebook nor risk engine blocks the same in both modes (identity and roles, §2.1); it differs only in what it forwards (§2.4, §3.2). Whether it follows this rule is a board choice (§8 N11; recommendation: yes).
- **`config.mode` is removed** (A-25). Today it accepts only `'enforce'` (`resolveGateMode`, `src/identity/config.ts:150-159`, called at `src/serve.ts:578` and `src/identity/static.ts:92`; the key, `src/types.ts:49-54`). A configuration that names it is refused [DOCUMENTED]: `MCPack: config.mode is gone in 2.0: give config.enforce to enforce; without it, MCPack runs in watch mode. See docs/enforce-mode.md.`
- **Admission is the same in both modes** (A-7, A-13; §2.9): one configuration starts in either mode, given or without `config.enforce`.
- **Every copy reads the same configuration,** so copies of one generation share the mode. A change of mode is an ordinary configuration change: the mode is in the configuration fingerprint, and a new generation supersedes the old one under today's rules, with the generation fence (§1.7, A-9).
- **What carries the mode:** `CallContext.mode` and `PlanContext.mode` (today hard-coded `'enforce'` at `src/pipeline/stages.ts:761`, `src/approvals/run.ts:375`, `src/plans/plan-store.ts:766`), the writer record's `mode` (`src/journal/file-store.ts:1549`), `metrics().copy.mode`, and the fingerprint.

**S2, D9 refuses in watch too:** evidence before acting holds in both modes (§2.7).

### 0.4 Amendments in 21A

v1 §0.4 says Phase 21 may change the six parts "and nothing else". These need more, and each is named for the board's explicit OK. The combined draft's numbers are kept; new ones start at A-21. S1 and S2 are the board's own decisions; A-25 is what S1 takes out of signed text. The third column says what changed after round 1 (`cd8b3ec` to `bf1f21e`) and, marked **R2**, after round 2.

| # | Amendment | Changed since `cd8b3ec` | Section |
|---|---|---|---|
| A-1 | **Caller and result `_meta`:** some caller keys forwarded, progress relayed with MCPack's own token, result `_meta` filtered on every path, a new optional caller-record field `meta`, a per-tool allow-list `meta`, `ctx.meta` and `ctx.reportProgress` in build mode. Reverses RA-11 | Counts over the keys the SDK hands the gate; values MCPack can't canonicalise dropped; filtering in `toBackend`. **R2:** `meta.values` and `meta.redacted` each have their own byte limit, filled in name order, an omission marked `cut`; a relay slot is released on every exit before dispatch | §3 |
| A-5 | **Metrics:** `wouldDeny` and `wouldHold` in `decisions` and `plans` | — | §2.8 |
| A-7 | **ADR-001 amendments** (Appendix C): watch mode needs the journal (ADR-001 line 100 allowed the in-memory store for it); a `sudo` run-as list of `ALL` or root, or a `doas` rule `as root`, is an administrator's right the declaration covers (FU-15); the writer record carries the check's report (the board's OK in Q14) | — | §1.4, §1.6, §2.9 |
| A-8 | **The writer record gains `enforcement` `{ checked, failed }`.** Inside §0.4 item 3; listed because the record is signed and closed (`WRITER_KEYS`, `src/journal/format.ts:338-352`) | The failed check IDs, not a requested mode and a reason | §1.6 |
| A-9 | **The mode is the configuration's:** in the fingerprint, so copies of one generation share it; the generation fence | No pin, reservation, lease, hand-over or mode record (S1). **R2:** supersession on either form of a writer record (a `writer` record or a compaction's restated `mcpack/writers`), checked after every catch-up; queued ordinary batches fenced under the write lock; every committer maps the fence and D9's causes (plans, holds, runs on approval included) | §1.7, §2.7 |
| A-10 | **A root-controlled launch chain;** a strict reading of `sudo` and `doas` grants | The launcher holds no secret; the gate reads a proxy upstream's credentials with the key file's checks (`secretFiles`); the upstream's executable and code trusted (`upstreamCode`); `wrapper` required; code-loading Node flags refused. **R2:** an enforce proxy deployment needs a verifiable launch (`upstreamCode` required; a Node or a native form, a new check `upstream`); Node options from an allow-list, for the gate and a Node upstream alike; the upstream's library folders in its code tree; `PATH` and `HOME` launch-sensitive again; a link judged by its owner and its parent, not its own mode bits; missing policy files read as absent | §1.2–§1.4 |
| A-13 | **Admission beyond watch:** the static principal over HTTP refused in every mode; the sealing check in both modes | — | §2.9 |
| A-14 | **Watch copies and approvals:** `ApprovalRefusal` gains `'watch_mode'`; `whenActive()` rejects at once in watch; an enforce copy refuses the approver socket's temporary-directory fallback | The approver API's ordinary refusal body | §1.9, §2.6 |
| A-15 | **Result `_meta` loses MCP-reserved keys too,** beyond Q7's list | — | §3.7 |
| A-16 | **Journal format:** watch's plan-admission keys under `admission/watch/` | Reduced: no mode record, no simulated keys | §2.3 |
| A-17 | **Public types:** `EnforceConfig`, `WouldBeStage`, `MetaEvidence`, `MetaKeyRule`, `upstreams[].secretFiles`, the new required `MCPackMetrics` members; `config.mode` and `metrics().evidence.unrecorded` removed. The freeze's types are 21B's | Updated. **R2:** `PERSISTED_LIMITS.heldPrincipalBytes` | §1.2, §1.3, §2.2, §2.7, §3, §5.3 |
| A-21 | **Two sources holding for different approver roles are refused** (`hold.approvers_incompatible`, `plan.approvers_incompatible`); FU-13 compares every holder's rules; a rule's alternates approve only under its own role. Replaces A-6 and A-18 for 2.0 | Plans, the union and the alternates added. **R2:** each holder's rule set compared on its own, empty sets included, through one stored digest; hold and plan records versioned | §4 |
| A-23 | **Exact record fitting:** each record sized by its own fields at their real escaping; the new field `cut`; hold admission proves the later records by their fields | Fitting stops at the first fit; plan refusals fitted; engine names and execution IDs bounded; `worstHold` with the stored fields. **R2:** the vectors rebuilt with the real builders and the seal's length; the engine's identity frozen at startup; watch's `'record'` prediction made on the record enforce would write; `rulesFired` past 16 marked `cut` | §5.3 |
| A-25 | **`config.mode` is removed;** `config.enforce` declares enforce (S1) | New | §0.3 |
| A-26 | **Holds and plans written before 21A are ended at the first 21A start:** a pending or approved call hold expires with `hold.legacy`, a live plan or pending plan hold ends with `plan.legacy`, each with its evidence record; a `v: 1` hold read later grants its rule's alternates only under the rule's own role | **R2,** new | §4 |
| A-27 | **Copies of one generation must also agree on** each proxy secret file's content (a keyed digest), the evidence sink's name and directory, the checkpoint store's location and the effective D9 limits: all in the fingerprint | **R2,** new | §1.7 |
| A-28 | **One liveness rule for admission records,** shared by the content-key switch and compaction, rate debt included; compaction drops an old-key admission record the carried list doesn't name; plan admission counts carried counters, as hold admission does. Changes Phase 19's switch and compaction | **R2,** new | §2.3 |
| A-29 | **Hold limits:** at most 16 rule IDs across every holder (`hold.too_many_rules`); a hold's principal at most 2,048 bytes of JSON (`hold.request_too_large`); each held tool's largest stored hold checked at startup | **R2,** new | §5.3 |

**Withdrawn:** A-19 (`config.enforce.require`: under S1, refusing on a failed check is the only behaviour); A-22 (the fingerprint keeps the policy hash: nothing needs the journal before the upstream, §1.5); A-24 (watch's unrecorded dispatches and their `gap` records: S2). **Moved out of 21A:** A-2, A-3, A-4, A-11, A-12, A-20 to 21B; A-6 and A-18 to 2.1 (A-21 is 2.0's behaviour instead).

### 0.5 Hook points for 21B

21A leaves these places for 21B to fill, and builds nothing of 21B's in them:
1. **The response hook** runs on a call a watch copy forwarded once that call reached stage 7 (§2.1). In 21A no hook runs; a configured engine's `evaluateResponse` is never called, as today.
2. **The result's `_meta`** is filtered in `toBackend`, before anything else reads the result (§3.7). 21B's projection and fingerprints read the filtered result.
3. **Forwarded caller `_meta` values** (§3.2) are the outgoing values 21B's flow extraction reads. In 21A no `_meta` key changes a decision.
4. **Sessions:** the pipeline reads no session in 21A. 21B adds the session read at stage 7 and the pending marker at dispatch.
5. **The `completed` record** gains the response hook's scores and rules in 21B; §5.3's fitting order reserves their step.
6. **Rule-ID prefixes:** `response` and `watch` are already reserved (`src/contracts.ts:105`); 21B adds `flow` and `session`.
7. **Unknown phases and the validated reader path** (combined §11.3; C-R3-12) are the freeze's, so 21B's. 21A adds no phase and no reader type.
8. **The conformance suite:** 21A adds no check and keeps `SUITE_VERSION` 1; 21B raises it to 2, and its sample records carry 21A's new fields.

---

## 1. The separate-OS-user check (Q1, Q2, Q14; v1 §0.4 item 3)

### 1.1 When it runs, and what it decides

- **It runs** at startup in every mode of serving, right after the configuration snapshot and before anything starts or any credential is read (§1.5), when `config.enforce` is given or the configuration names a rulebook, a manifest or a risk engine. It reads only the configuration's own fields, as the snapshot normalised them once (§1.5 step 1), and the filesystem, so it needs no tool definitions (today `gated` is computed in `assemble`, `src/serve.ts:588`, after a proxy upstream started). Otherwise it doesn't run: `checked: false`.
- **In enforce mode** startup goes on only when no check is `fail`; otherwise it is refused, naming every failed check (§1.6). **In watch mode** its results are the report and nothing else.
- **Also refused at startup, in both modes:** what is refused today (a journal directory, key file or manifest this user can't use: `src/journal/dir.ts:107-119`, `src/keys/file-provider.ts:55-77`, `src/manifest/manifest.ts:443-462`; the tamper alarm, ADR-001 §4.8 step 4; T-J2, T-J4 (v)–(vii)); and, new, `config.mode` (§0.3), a malformed `config.enforce` (§1.2), a proxy upstream's secret file that fails its checks or a `secretFiles` name on the launch-sensitive list (§1.3), and a held tool whose largest stored hold can't fit (§5.3).
- **Statuses:** `pass` (it saw what it needs, and it was right); `fail` (something wrong; something it can't judge, such as a readable `sudoers` line it doesn't understand; or, for all but two checks, something it couldn't see); `declared` (only the operator's declaration answers it: an administrator's grant, WSL's Windows side); `unreadable` (it couldn't see), **only** for `sudo` (the gate's user usually can't read `/etc/sudoers`, mode 0440 root) and `ancestor_user` (`/proc` mounted `hidepid`), each covered by a named statement (`agentCannotBecomeGateUser`, `noAgentRunsAsGateUser`). Every other check fails closed (G21A-4, C21A-6). `declared` and `unreadable` are never shown as `pass`, and don't refuse on their own: `declaration`, which must pass, covers them. **Absent isn't unreadable** (G21A-R2-7): a file that may legitimately not exist and doesn't (`ENOENT` on `/etc/doas.conf`, `/etc/nsswitch.conf`, `/etc/sudoers`, an `@includedir` directory; §1.4) is read as absent; only `EACCES` or `EPERM` on a file that exists is `unreadable`.

### 1.2 `config.enforce` **[PUBLIC, STABLE]** (A-10)

A new key of the shared configuration (`MCPackConfig`, `MCPackServerConfig`, `MCPackProxyConfig`; `src/types.ts`; exported from `@llvs/mcpack`). Unknown keys inside it are refused at startup, as everywhere (v1 §12).

```ts
/**
 * Enforce mode and the separate-OS-user check's configuration (docs/contracts.md §13.4; ADR-001 §4.8). Given: MCPack
 * enforces, and refuses to start when a check fails; it never falls back to watch mode. Not given: watch mode.
 *
 * @since v2.0 (Phase 21)
 */
export interface EnforceConfig {
  /** How the gate is started: a root-controlled chain fixes the working directory, environment and command line before Node runs; the gate compares what it sees with these fields. */
  readonly launcher: {
    /** The launcher: absolute, root-owned; replaces the environment and execs Node (§1.3). A sudo or doas grant names it; a service file starts it. */
    readonly wrapper: string;
    /** The root-owned unit file or property list that starts the launcher, when a system service manager does. */
    readonly serviceFile?: string;
    /** The working directory the launcher sets. */
    readonly cwd: string;
    /** `[process.execPath, ...process.execArgv, ...process.argv.slice(1)]`, element by element. */
    readonly command: readonly string[];
    /** Every environment variable the launcher sets, and no other, with its exact value; `PATH` and `HOME` required. */
    readonly env: Readonly<Record<string, string>>;
  };
  /** More paths the gate's user must own with no group or other access (configuration files, a relay's). At most 64. */
  readonly paths?: readonly string[];
  /** Proxy mode, and required there: the root-owned files and directories the upstream runs as code, walked as code trees (§1.3, §1.4). 1–16. */
  readonly upstreamCode?: readonly string[];
  /** What the check can't see, in the operator's words; every statement `true` (docs/enforce-mode.md says what each commits to). */
  readonly declaration: {
    /** No agent with a shell, nor code an agent controls, runs as the gate's user. */
    readonly noAgentRunsAsGateUser: true;
    /** No account an agent runs as can become the gate's user or root: no grant beyond the launcher with no arguments, no administrator or container-runtime group, and on WSL no Windows account an agent uses. */
    readonly agentCannotBecomeGateUser: true;
    /** The gate is started only through `launcher`. */
    readonly startedOnlyThroughLauncher: true;
    /** No tool the gate serves lets an agent read or change the gate's files, or run code, as the gate's user (a proxy upstream and a build-mode handler run as that user). */
    readonly toolsCannotActAsGateUser: true;
    /** Approvals come from another device, or an account no agent uses. */
    readonly approvalsFromElsewhere: true;
    /** WSL only, and required there: every Windows account that can start processes in this distribution is trusted. */
    readonly windowsSideTrusted?: true;
  };
}
```

- **`command`:** element 0 is `process.execPath`, absolute and resolved (a `/usr/bin/node` link to `/usr/bin/nodejs` is given as the target); then Node's options, the script's absolute path and its arguments. **Node's options come from an allow-list** [DOCUMENTED; the list only grows], the same for the gate and for a Node upstream (§1.3): `--enable-source-maps`, `--no-warnings`, `--no-deprecation`, `--trace-warnings`, `--trace-uncaught`, `--disable-warning=<code>`, `--max-old-space-size=<n>`, `--max-semi-space-size=<n>`, `--stack-size=<n>`, `--unhandled-rejections=<mode>`, `--title=<text>`, and `--`, which ends them. Any other option is refused at startup, in either spelling (`--x v`, `--x=v`) and as a short flag. Round 1's deny list (G21A-7) named the loaders, evaluation, environment files and debuggers; the allow-list refuses those and what the list missed (C21A-R2-2, G21A-R2-2): `--test` and `--run`, which run code found from the working directory or a `package.json` script, `--openssl-config`, which loads an OpenSSL configuration that can load modules, `--snapshot-blob` and `--experimental-sea-config`. A script element that isn't absolute is refused. At startup `process.argv[1]` must name a regular file (`-e`, `-p` and the REPL have none), else `launcher` fails.
- **`env`** is compared exactly with `process.env`. Each `PATH` entry is an absolute directory in the trusted set, since a proxy upstream and its children search it.
- **Launch-sensitive names** [DOCUMENTED; the list only grows]: `PATH` and `HOME`; any name starting `NODE_`, `LD_`, `DYLD_`, `npm_` or `BASH_FUNC_`; and `TMPDIR`, `ENV`, `BASH_ENV`, `IFS`, `CDPATH`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `GCONV_PATH`, `LOCPATH`, `NLSPATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `OPENSSL_CONF`, `OPENSSL_MODULES` (G21A-7). Never kept by a grant (§1.4: `env_keep`, `setenv`, `keepenv`) and never named by `secretFiles` (§1.3); in `launcher.env` only `PATH` and `HOME`, which it requires; in `upstreams[].env` only `HOME` (§1.3). Round 1 took `PATH` and `HOME` off the list so that `launcher.env` could require them, which let a grant keep the caller's `PATH` or `HOME` and a secret file set either for the upstream (G21A-R2-1); they are back, with those two exemptions only.
- **Bounds:** `command` 1–64 elements of 1–4,096 bytes; `env` at most 64 names of `[A-Za-z_][A-Za-z0-9_]{0,127}`, values at most 4,096 bytes, 64 KiB in all; every path absolute, at most 4,096 bytes; no lone surrogate, no NUL. A violation is a startup error (`MCPack: config.enforce…`) in both modes. No secret is in `config.enforce`, so none is in the fingerprint's digest of it (§1.7).
- **`toolsCannotActAsGateUser`** (N5): a proxy upstream is the gate's child and runs as its user (`createProxyBackend`, `src/proxy.ts:241-256`), so a filesystem or shell tool served through the gate could otherwise reach the journal and the key file within the rulebook's rules.

### 1.3 The launch chain and its credentials (A-10; G-R3-B2, C-R3-4, C21A-5)

**The trusted set is root's** (§1.4): `launcher.wrapper`, `launcher.serviceFile`, Node, the script and the code it loads, the `PATH` directories and, in proxy mode, the upstream's executable and `upstreamCode`. A unit file or property list the gate's user owned would let it change how it is started (a system service manager refuses non-root property lists anyway). **The launcher holds no secret:** it replaces the environment, fixes the working directory and the umask, and execs Node; no credential passes through the caller, the configuration, a process's arguments or a shell.

**The reference launcher** [DOCUMENTED], `/usr/local/sbin/mcpack-gate-launcher`, root:root, mode 0755, in a root-owned directory:

```sh
#!/bin/sh
# Run as mcpack-gate, with no arguments, by sudo or doas, or by a system service manager. Root-owned; so is everything it runs.
[ "$#" -eq 0 ] || exit 64
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME=/srv/mcpack-gate /bin/sh -c '
umask 077
cd /srv/mcpack-gate || exit 1
exec /usr/bin/env -u OLDPWD -u PWD -u SHLVL /usr/bin/node /opt/mcpack-gate/gate.mjs'
```

- `env -i` drops whatever `sudo`, `doas` or a service manager passed, before any shell of the gate's reads a variable; the final `env -u` removes the `PWD`, `OLDPWD` and `SHLVL` that `dash` and `bash` export after `cd`. **Tested on this machine** (its Linux distribution under WSL2, with `dash` and with `bash`, run from another directory with `FOO`, `NODE_OPTIONS`, `BASH_ENV` and `IFS` set): Node's environment was exactly `HOME` and `PATH`, its working directory the fixed one, and a call with an argument exited 64. Not tried under `sudo` itself, or on macOS (§10).
- **The grant** (one line in a root-owned file under `/etc/sudoers.d`): `mcpack-agent ALL=(mcpack-gate) NOPASSWD: /usr/local/sbin/mcpack-gate-launcher ""`; the stdio client starts `sudo -n -u mcpack-gate /usr/local/sbin/mcpack-gate-launcher`. `doas`: `permit nopass mcpack-agent as mcpack-gate cmd /usr/local/sbin/mcpack-gate-launcher args`. An HTTP gate starts the same launcher from a root-owned systemd unit or launchd property list that sets the gate's user (`docs/enforce-mode.md`).
- **The layout:** the code (`/opt/mcpack-gate`, its `node_modules` included) is root's; the working directory and the private files (`/srv/mcpack-gate`: the journal, the manifest, the key file, `private/`) are the gate's user's, outside the code tree.

**A proxy upstream's credentials: `upstreams[].secretFiles`** **[PUBLIC, STABLE]** (A-10; C21A-5). The gate reads them itself, with the key file's checks, and gives them to the upstream only:

```ts
// ProxyUpstreamConfig (src/types.ts; read by readUpstreams, src/proxy.ts:115) gains:
  /**
   * Variables the upstream receives whose values MCPack reads from files (docs/proxy.md): name → absolute path. Each
   * file is read once, at startup, after the separate-OS-user check and before the upstream starts, with the key file's
   * checks: not a symbolic link, opened with O_NOFOLLOW, its descriptor a regular file owned by this user with no group
   * or other access; at most 4,096 bytes of UTF-8 without NUL; one trailing "\n" or "\r\n" removed, any other line break
   * refused. The value goes into the upstream's environment only, never MCPack's own. At most 16; names as `env`'s,
   * in neither `env` nor docs/enforce-mode.md's launch-sensitive list (`PATH` and `HOME` among them), in every mode.
   *
   * @since v2.0 (Phase 21)
   */
  readonly secretFiles?: Readonly<Record<string, string>>;
```

- **The descriptor check is the key provider's** (`checkStats` and `readKeyFile`, `src/keys/file-provider.ts:55-77`: `lstat`, then `open` with `O_RDONLY | O_NOFOLLOW`, then the same checks on the open descriptor's `fstat` before reading), in both modes. In enforce mode each file and its directories are also in the private set, so their parents are checked first (§1.4).
- **A failure refuses startup** [DOCUMENTED]: `MCPack: upstream "<id>": secret file for <NAME> (<path>) <reason>; see docs/proxy.md.`, with `<reason>` the key file's (a symbolic link; not a regular file; mode `<octal>`; not owned by the user running MCPack), or `is over 4,096 bytes` or `holds a NUL or a line break`. A name on the launch-sensitive list is refused before any file is read: `MCPack: upstream "<id>": secretFiles can't set <NAME>, a launch-sensitive variable; see docs/enforce-mode.md.`
- **Today** an upstream's variables are copied by name from MCPack's own environment (`upstreamEnv`, `src/proxy.ts:183-193`, used at `:253`; names checked at `:157-163`), `PATH` always first (`:188`). Under the reference launcher that environment is `PATH` and `HOME`, so a credential reaches a proxy upstream only through `secretFiles`. Secret values are added after `upstreamEnv`'s, and no secret can name `PATH`, so none overrides the implicit `PATH` (G21A-R2-1).
- **In the fingerprint** (A-27; C21A-R2-5): the route (`routeConfig` and `routeRef`, `src/manifest/fingerprint.ts:175-195`, held as a keyed digest at `:220`) gains, per secret file, its name, its path and a keyed digest of its bytes (the content key, label `mcpack-secret-file-v1`), never the value. The bytes are kept in memory from the read (§1.5 step 3) until the keys load and the fingerprint is made (step 4), then dropped. Copies of one generation given different credentials are refused (§1.7); a rotated credential is a new generation.
- **Build and wrap mode** run the operator's own code in the gate's process, which reads its own credentials; `docs/enforce-mode.md` says to read them as `secretFiles` does, from a file listed in `config.enforce.paths`.
- **Not in the 2.0 contract:** service-manager delivery (systemd's `LoadCredential=`), whose files are unverified against the key file's checks (§10); and a root-owned credential read under `sudo` or `doas`, which can't work, since both run the launcher as the gate's user.

**The matching configuration** (a proxy gate):

```js
enforce: {
  launcher: {
    wrapper: '/usr/local/sbin/mcpack-gate-launcher',
    cwd: '/srv/mcpack-gate',
    command: ['/usr/bin/node', '/opt/mcpack-gate/gate.mjs'],
    env: { PATH: '/usr/bin:/bin', HOME: '/srv/mcpack-gate' },
  },
  paths: ['/srv/mcpack-gate/gate.config.json'],
  upstreamCode: ['/opt/mcpack-upstream'],
  declaration: { noAgentRunsAsGateUser: true, agentCannotBecomeGateUser: true, startedOnlyThroughLauncher: true,
                 toolsCannotActAsGateUser: true, approvalsFromElsewhere: true },
},
upstreams: [{ id: 'files', transport: 'stdio', command: '/usr/bin/node', args: ['/opt/mcpack-upstream/server.js'],
              secretFiles: { UPSTREAM_TOKEN: '/srv/mcpack-gate/private/upstream-token' } }],
```

**A proxy upstream's launch chain** (C21A-5; round 2: C21A-R2-2, G21A-R2-1, G21A-R2-2) **[PUBLIC, STABLE behaviour; the lists DOCUMENTED]**. In enforce mode a proxy deployment needs a launch MCPack can verify. The check `upstream` (§1.4) judges each upstream before it starts:
- **`config.enforce.upstreamCode` is required** in a proxy deployment; without it `upstream` fails.
- **The working directory** is the upstream's `cwd` when given (absolute, in the trusted or the private set), else the gate's own, which `launcher` checked is `launcher.cwd` (spawn inherits it, `src/transport/upstream-stdio.ts:170-176`). Every operand below is resolved against it, then through its links, before it is judged. A working directory isn't code for either form, so it may be private.
- **The Node form:** `command` is `process.execPath` or another file named `node` in the trusted set. Its options, up to the first argument that isn't one, are §1.2's allow-list, so no option can attach code (`--import=/home/agent/x.mjs`, `--require=…`, `--env-file=…`) and no evaluation, REPL or runner (`-e`, `-p`, `-i`, `--test`, `--run`) is accepted. The first argument after them is the entry point; resolved, it must be a regular file inside an `upstreamCode` root. A relative entry point (`server.js`, `../../home/agent/server.js`) is judged where it resolves, so one that lands in the gate's private working directory or outside the roots fails.
- **The native form:** `command` is a regular file inside an `upstreamCode` root that starts with an ELF or Mach-O header, and whose name isn't on `docs/enforce-mode.md`'s list of interpreters and launchers (shells such as `sh`, `bash`, `dash`, `zsh`; `env`; other languages' interpreters such as `python*`, `ruby`, `perl`, `php`, `java`; other JavaScript runtimes; package runners such as `npm`, `npx`, `pnpm`, `yarn`, `uv`, `uvx`, `pipx`; container runtimes' clients; it only grows). A script (`#!`) isn't native: its interpreter would load it.
- **Anything else is an unsupported loader** in enforce mode in 2.0 and fails `upstream`, naming the upstream: an interpreter whose option grammar and library search MCPack doesn't model (Python, a shell, `npx`, `uvx`, a container runtime). It runs in watch mode, which reports the failure.
- **Root-controlled code only, never the private set:** the executable, the entry point and every code tree are the trusted set's (§1.4). **The upstream's library folders** join its code trees: for the Node form, every existing `node_modules` in the entry point's directory and in each ancestor up to `/` (so an agent-writable `/opt/node_modules` fails for `/opt/mcpack-upstream/server.js`), and, when the upstream gets a `HOME`, the CommonJS global folders under it (`$HOME/.node_modules`, `$HOME/.node_libraries`) when present; its Node's `<prefix>/lib/node` is already the gate's (§1.4).
- **The program's own arguments** (after the entry point, or every argument of the native form): one that resolves to an existing path must lie in the trusted set, `upstreamCode` or the private set (a data file), never another user's. MCPack can't tell whether a program runs a path it is given; a program that loads code named by its arguments must be given that code inside `upstreamCode`, and `docs/proxy.md` says so.
- **The environment:** `PATH` (MCPack's own, which `launcher` verified), the names `upstreams[].env` copies, of which only `HOME` may be launch-sensitive (its value is the launcher's, also verified), and `secretFiles`, which can't name a launch-sensitive variable (§1.2), so nothing replaces the implicit `PATH` (`src/proxy.ts:188`).
- **The tool pins** check what the upstream says, not what runs; this check covers what runs.

**Declined: holding the upstream's credentials back until the pins and the generation are checked** (C21A-R2-2's last part). The upstream starts with its secret files' values (§1.5 step 3), before the manifest's tool pins are compared and before the journal's generation check refuses a superseded or mismatched copy (step 4). That order stays. The pins can only be checked against the upstream's own `tools/list`, so the upstream has to run first, with the environment it needs to answer. What runs is fixed before it starts: in enforce mode its launch is the verifiable form above, its code root-controlled and walked; listing tools acts on nothing; and a copy that fails the pins or the generation check stops the upstream and refuses before serving anything (`src/proxy.ts:350-351`). A watch copy runs no such check on what runs, so **`docs/watch-mode.md` and `docs/enforce-mode.md` say: rehearse with separate accounts and credentials** (a test account at the upstream's service, its own secret files), never the production ones (§1.7).

**Installs** [docs requirements; buildable]:
- **macOS:** Homebrew's Node fails `owner` (Homebrew's prefix belongs to the administrator who installed it, who can write it): install Node for the gate from the official release archive, unpacked by root into a root-owned directory (`sudo tar -xzf node-v22.<n>-darwin-arm64.tar.gz -C /opt/mcpack-gate/node --strip-components 1`, then `chown -R root:wheel` and `chmod -R go-w`), so `command[0]` is `/opt/mcpack-gate/node/bin/node`; the code likewise; the launcher in a root-owned directory such as `/opt/mcpack-gate/bin` (not `/usr/local` where Homebrew lives there); the private files under a root-owned parent (`/var/mcpack-gate`: `/var` is a root-owned link to `/private/var`, which the path check allows); then `mcpack enforce check` as the gate's user (§1.8).
- **npm:** `npm ci --omit=dev`, then the ownership change. **pnpm:** install with `--package-import-method=copy`, so no file is a hard link into a store another user owns; its `node_modules/.pnpm` links resolve inside the tree. **Yarn Plug'n'Play:** not supported in enforce mode in 2.0 (no `node_modules` tree to walk, and its loader is a preload); use `nodeLinker: node-modules`. A link leading out of the trusted roots fails `owner`, naming it.
- **WSL:** both sets on the distribution's own Linux file system: code under `/mnt/c` (a `drvfs` or `9p` mount) reports owners and modes Linux doesn't enforce (C-R3-4).

### 1.4 The checks

The order is the order of evaluation and of `enforcement.failed`. **Fixed IDs [PUBLIC, STABLE]**, an open set (readers ignore IDs they don't know). Commands run by absolute path with argument arrays, never a shell.

| ID | What it reads | `pass` | `fail` | `declared` / `unreadable` |
|---|---|---|---|---|
| `root` | Real, effective, saved and file-system user IDs: `getuid`, `geteuid`, `/proc/self/status` `Uid:`; on macOS `/bin/ps -o svuid= -p <pid>` | None is 0, all equal | One is 0; they differ (a set-user-ID start); one unreadable | — |
| `privileges` | Group names (`/usr/bin/id -Gn`: NSS, or directory services on macOS); group IDs (`getgid`, `getegid`, `getgroups`, which may omit the primary group); on Linux `CapEff:`, `CapPrm:`, `CapAmb:` | No administrator group (`root`, `sudo`, `wheel`, `admin`, or ID 0), no container-runtime or virtual-machine-manager group (`docs/enforce-mode.md`'s list, [DOCUMENTED], it only grows), all three capability sets zero | Such a group; a non-zero set (a permitted set can restore effective privileges); any of them unreadable | — |
| `ancestor_user` | Each ancestor's real, effective and saved user IDs, from the parent to the top (PID 1 or the namespace's excluded): `/proc/<pid>/status`; on macOS `/bin/ps -o ppid=,uid=,ruid=,svuid= -p <pid>` | No ancestor has the gate's user ID | One does: a stdio client of the gate's user (T-J4 (i)), a launcher that doesn't `exec`, the gate user's shell or user-level service manager; a process vanishing mid-walk three walks running | `unreadable`: IDs hidden (`hidepid`, under which the gate user's own processes stay visible); covered by `noAgentRunsAsGateUser` |
| `owner` | Owners of the private and trusted sets' paths and of every component, as given and through every link hop; on WSL each path's file system (`/proc/self/mountinfo`) | Private paths the gate user's, under components root's or the gate user's; trusted paths and every component above them root's; no private path in a code tree; on WSL both sets on Linux storage | Another owner; a private leaf that is a link; a code-tree link leading out of the trusted roots; a missing path (but the journal directory before creation, whose parent is checked); Windows storage (`9p`, `drvfs`) on WSL; a path, a code-tree listing or `mountinfo` unreadable | — |
| `mode` | The same sets' permissions; macOS ACLs (`/bin/ls -lde`), components included. **A symbolic link's own mode bits aren't judged** (C21A-R2-6): Linux shows every link as 0777 and ignores it (here `/bin` and `/lib` are root's 0777 links to `usr/bin` and `usr/lib`); who can change a link is decided by its owner (`owner`) and its parent directory's permissions, both checked, and its target is checked as a path of its own | Private paths `mode & 0o077 === 0` (on Linux this also masks named ACL entries); trusted paths and every component that isn't a link `mode & 0o022 === 0`; no macOS ACL **allow** entry giving another user or group anything on a private path, or a write-class right (`write`, `append`, `writeattr`, `writeextattr`, `writesecurity`, `chown`, `delete`, `add_file`, `add_subdirectory`, `delete_child`) on a trusted path or any component (deny entries, such as the system's `group:everyone deny delete`, ignored) | Any of those; a world-writable component, sticky (`/tmp`) included; ACLs that can't be listed; a path that can't be examined | — |
| `launcher` | `process.cwd()`, the command line, `process.env`, `process.argv[1]`, against §1.2 | Equal; `argv[1]` an absolute path of a regular file; every Node option on the allow-list | Any difference; an option not on the allow-list; `config.enforce` not given (the watch report says so) | — |
| `upstream` | Each proxy upstream's `command`, `args`, `cwd`, `env` names and `secretFiles` names; the first bytes of a native `command`; `config.enforce.upstreamCode` (§1.3) | Not a proxy deployment; or every upstream in the Node or the native form, its entry point or executable inside an `upstreamCode` root, its arguments' paths in the sets, its environment names allowed | `upstreamCode` not given in a proxy deployment; an unsupported loader; an option not on the allow-list; an entry point or executable outside the roots, a relative one included; an argument's path another user's; `upstreams[].env` naming a launch-sensitive variable other than `HOME`; a command that can't be read | — |
| `sudo` | `/etc/sudoers` and the files its `@include`, `#include`, `@includedir`, `#includedir` lines name, `/etc/doas.conf`, `/etc/nsswitch.conf`: effective grants after aliases, NSS groups, every applicable `Defaults` (global, user-, run-as-, host-, command-scoped) and `runas_default`. A missing `/etc/sudoers`, `/etc/doas.conf` or `@includedir` directory is absent (no grant); a missing `/etc/nsswitch.conf` means `files` (G21A-R2-7) | Every file judged; no grant lets another user run anything as the gate's user but `launcher.wrapper` with no arguments and no caller environment holding a launch-sensitive name (`PATH` and `HOME` included) | A grant to the gate's user, its ID or a group of its (`(:group)`) for anything else; a launcher grant allowing arguments (no `""`; `doas` without bare `args`) or the caller's environment (`SETENV`, `keepenv`, `setenv`, or a `Defaults` `!env_reset`, `setenv`, or `env_keep` naming or globbing a launch-sensitive name: `PATH`, `HOME`, `NODE_*`, `*`); an omitted run-as list where `runas_default` names a user other than root; a `doas` rule with no target; an `@include` or `#include` naming a file that doesn't exist; a readable line it can't judge | `declared`: a run-as list `ALL` or root, explicit or by default, or `doas` `as root`: an administrator's right (FU-15). `unreadable`: a file that exists and can't be read (`EACCES`, `EPERM`; the gate usually can't read `/etc/sudoers`, mode 0440 root), or a `sudoers:` source other than `files`; covered by `agentCannotBecomeGateUser` |
| `wsl` | `osrelease` or `/proc/version` containing `WSL` or `microsoft` (any case; here `6.6.87.2-…-WSL2`), a `/proc/sys/fs/binfmt_misc/` entry starting `WSLInterop` (here `WSLInterop-late`), or `/run/WSL` | Not WSL | WSL without `windowsSideTrusted`; `/proc` unreadable | `declared`: WSL with `windowsSideTrusted` (a Windows process may start one here as any user; §1.11 item 3) |
| `developer_approver` | `config.developerApprover` | Not set | Set: a same-user convenience (TM-64; Q3: "the developer approver means watch mode") | — |
| `declaration` | `config.enforce.declaration` | Every required statement `true` | Not given, or a statement not `true` | — |

macOS has no capability sets and is `pass` for `wsl`; native Windows is refused already (`src/journal/dir.ts:73-77`, `src/serve.ts:592-594`). A kernel that hides WSL's marks isn't detected; `agentCannotBecomeGateUser` names the Windows host, so the declaration covers it (C21A-6). A gate reparented to PID 1 (or a subreaper) shows no starter, and one in a PID namespace sees only that namespace; the declaration covers both. The board's WSL and macOS runs stay the acceptance on those platforms (§1.11).

**The private set** (the gate user's, no group or other access; ADR-001 §4.8 (a); T-J5): the journal directory (0700) and every existing entry, recursively, of it and of each of its subdirectories (`JOURNAL_SUBDIRS`: `quarantine`, `locks`, `duties`, `evidence`, `approver`; `src/journal/dir.ts:31`): no links, files without group or other bits, directories 0700 (G21A-7); `fileKeyProvider`'s key-file directories (core records the provider's internal path in a `WeakMap` when it is made; the key file itself stays the provider's to check, as today, `src/keys/file-provider.ts:55-77`, with its macOS ACLs checked by `mode`); the manifest; each proxy upstream's `secretFiles` and their directories; `config.enforce.paths`.

**The trusted set** (root's, not writable by group or others, under directories the same): `process.execPath`; `launcher.wrapper` and `serviceFile`; each `PATH` directory; each proxy upstream's `command`; and the **code trees**, walked in full: the script's directory; every existing `node_modules` in the script's directory and each of its ancestors up to `/`, and likewise from MCPack's package directory (found from `import.meta.url`); CommonJS's global folders (`$HOME/.node_modules`, `$HOME/.node_libraries`, `<prefix>/lib/node`) when present; each `upstreamCode` root, and each proxy upstream's library folders (§1.3). A link is followed only into the trusted roots; a directory that can't be listed fails; at most 100,000 entries in all.

**Each path:** every component as given is `lstat`ed; a link component must be root's (or, among private parents, the gate user's), its parent directory is judged as a component (no group or other write for the trusted set), its own mode bits are ignored (C21A-R2-6), and it is followed one hop at a time (`readlink`, at most 40 hops), each hop's target checked the same way, so an intermediate link's target is checked too (C21A-6); so the reference launcher's `/bin/sh` and its `PATH=/usr/bin:/bin` pass through `/bin`, a root-owned 0777 link in the root-owned `/`, and macOS's `/var` and `/tmp` pass the same way. A private leaf still isn't a link. **A file MCPack reads** is opened `O_NOFOLLOW` and its descriptor checked by `fstat` before reading, as `fileKeyProvider` does (`src/keys/file-provider.ts:69-77`): the key file and secret files in both modes, the manifest in enforce mode (today it checks only "a regular file", `src/manifest/manifest.ts:452`); a failure refuses startup naming `owner` or `mode`.

**The `sudo` and `doas` reader** [code INTERNAL, behaviour as stated] resolves user, run-as, host and command aliases from the files read, matches `%group` and `(:group)` through NSS, follows includes and evaluates every applicable `Defaults`. It judges grants **for the gate's user**: the user running the gate, or the one `mcpack enforce check --gate-user` names (§1.8), never the user running the reader. **Order isn't modelled** (C21A-7): both tools let the last match decide, and a negation (`!cmd`) or a later `doas` `deny` can narrow a grant; the reader judges each grant as if nothing later removed it, so a superseded grant still fails: write a policy that needs no later exception. Vector 24 is such a deliberate difference from the tool's own verdict (its last match refuses; the reader fails), which the CI comparison asserts apart from the agreements (§1.11). Vectors (gate user `mcpack-gate`, uid 997, group `mcpack-gate`; `<L>` is `launcher.wrapper`, `/usr/local/sbin/mcpack-gate-launcher`; rows 14–19, 24 and 29 are `doas.conf`, the rest `sudoers`):

| # | Line | Result |
|---|---|---|
| 1 | `%sudo ALL=(ALL:ALL) ALL` | `declared` (administrators) |
| 2 | `alice ALL=(ALL) NOPASSWD: ALL` | `declared` |
| 3 | `agent ALL=(mcpack-gate) NOPASSWD: <L> ""` | `pass`: an explicit empty argument string |
| 4 | `agent ALL=(mcpack-gate) NOPASSWD: <L>` | `fail`: any arguments allowed |
| 5 | `agent ALL=(mcpack-gate) NOPASSWD:SETENV: <L> ""` | `fail`: the caller's environment passes |
| 6 | `agent ALL=(mcpack-gate) NOPASSWD: /usr/bin/node` | `fail` |
| 7 | `agent ALL=(#997) ALL` | `fail` |
| 8 | `agent ALL=(:mcpack-gate) ALL` | `fail`: a run-as group of the gate's user |
| 9 | `Runas_Alias GATE = mcpack-gate`, then `agent ALL=(GATE) ALL` | `fail` (the alias resolved) |
| 10 | `agent ALL=(OTHERS) ALL`, `OTHERS` defined in no file read | `fail`: readable, and it can't be judged |
| 11 | `Defaults env_reset`; `Defaults env_keep += "LANG LANGUAGE LC_*"` (a common default) | ignored: nothing launch-sensitive kept |
| 12 | `Defaults:agent !env_reset`; `Defaults env_keep += "NODE_OPTIONS"`; `Defaults!<L> setenv` | `fail` |
| 13 | `#includedir /etc/sudoers.d`, one file in it unreadable | `unreadable` |
| 14 | `permit nopass agent as mcpack-gate cmd <L> args` | `pass`: bare `args` allows no argument |
| 15 | `permit nopass agent as mcpack-gate cmd <L>` | `fail`: any arguments allowed |
| 16 | `permit keepenv agent as mcpack-gate cmd <L> args`, or `permit setenv { NODE_OPTIONS } agent as mcpack-gate cmd <L> args` | `fail` |
| 17 | `permit agent as mcpack-gate` (any command) | `fail` |
| 18 | `permit :wheel` (no target: every user) | `fail` |
| 19 | `permit :wheel as root` | `declared` |
| 20 | `/etc/sudoers` mode 0440 root (this machine), the gate not root | `unreadable` |
| 21 | `agent ALL=ALL` (no run-as list, no `runas_default`: root) | `declared` |
| 22 | `Defaults runas_default=mcpack-gate`, then `agent ALL=ALL` | `fail`: the omitted list resolves to the gate's user |
| 23 | `Defaults env_keep += "NODE_*"`, or `Defaults env_keep += "*"` | `fail`: the glob matches a launch-sensitive name |
| 24 | `permit nopass agent as mcpack-gate`, then `deny agent as mcpack-gate` | `fail`: a later exception isn't modelled |
| 25 | `agent ALL=(mcpack-gate) ALL, !/bin/sh` | `fail`: nor is a negation |
| 26 | `/etc/nsswitch.conf`: `sudoers: files sss` | `unreadable` |
| 27 | `Defaults env_keep += "PATH"`, or `Defaults env_keep += "HOME"` | `fail`: a launch-sensitive name kept (G21A-R2-1) |
| 28 | No `/etc/nsswitch.conf` (macOS; a minimal Linux), no `/etc/doas.conf` | Absent: `files` for `sudoers`, no `doas` grant; the rest judged as usual (G21A-R2-7) |
| 29 | `permit setenv { PATH } agent as mcpack-gate cmd <L> args` | `fail` |

The worst result across lines and files wins: `fail` over `unreadable` over `declared` over `pass`.

### 1.5 Startup order (not covered, item 4)

**Today:** proxy mode snapshots the configuration and checks its keys (`src/proxy.ts:335-336`), reads the upstream (`:337`), starts it (`:338`) and assembles (`:340`); wrap mode snapshots (`src/wrap.ts:68`), connects the wrapped server (`:71`) and assembles (`:74`); build mode snapshots (`src/build.ts:47`) and assembles (`:68`). `assemble` checks the options (`src/serve.ts:577`), seals the manifest (`:580-582`), computes `gated` (`:588`) and validates the rulebook against the served tools, whose normalised form the policy hash digests (`src/rulebook/validate.ts:247`, `:838-840`). `startAssembled` then loads the keys (`src/serve.ts:2217`), computes the fingerprint (`:2225`) and opens the journal (`:2238`), whose startup batch commits the writer record (`src/journal/file-store.ts:1540-1552`).

**With S1 nothing is pinned, so nothing needs the journal before the upstream:** the policy hash is made before the fingerprint and the journal, the fingerprint keeps it (A-22 withdrawn), and the writer record is written after the upstream passed the pins, all as today. **Today's order is right, with one insertion:** the check runs before anything starts or any credential is read, because a proxy upstream runs as the gate's user with its credentials, and the key file and secret files are credentials.

1. The configuration snapshot and its unknown-key check: proxy as today (`src/proxy.ts:335-337`); build and wrap move theirs (`readOptions`, `src/serve.ts:577`) ahead of the backend. **The snapshot becomes deep and is made once** (C21A-R2-12): today it copies only the top-level keys (`snapshotConfig`, `src/backend.ts:110-131`: "Nested values are not copied here"), and `config.journal` is read in `assemble` (`src/serve.ts:587`), after a wrapped server connected (`src/wrap.ts:71`), so a getter or a mutation during the backend's start could give the check one `journal.dir` and the opening another. From 21A every nested data value MCPack reads (`journal`, `keys` given as fields, `manifest`, `enforce`, `upstreams`, `evidence`'s own fields, `developerApprover`, a `rulebook` given inline) is copied here, each own key read once, into frozen null-prototype objects; an object with behaviour (a key provider, a sink, a checkpoint store, a risk engine, a verifier, a resolver, hooks) is kept by reference, and the fields MCPack takes from it (`name`, `version`, `checkpoints.location`, a `fileKeyProvider`'s path, the file sink's directory) are read once here and frozen. The check, the opening of the journal, keys and manifest, the fingerprint and serving read only these values. The role, identity and tool snapshots keep their own copies, as today.
2. **The check** (§1.1). In enforce mode a failure refuses startup here, with nothing started and no credential read.
3. Proxy: the secret files are read (§1.3), then the upstream starts with them, in enforce mode in its verified form. Wrap: the server connects. Build: nothing. The upstream gets its credentials before step 4's pin and generation checks, which need it running (§1.3, "Declined").
4. `assemble` and `startAssembled`, as today: the manifest read with §1.4's descriptor checks in enforce mode; keys; fingerprint; the journal's generation and fingerprint checks (`src/journal/file-store.ts:1588-1594`) and the writer record; the legacy pass (§4, A-26); evidence, hold events, duties. A refusal stops what step 3 started, as today (`src/proxy.ts:350-351`, `src/wrap.ts:76-78`).
5. The startup line (§1.6). Files created after the check (a missing journal directory, lock and heartbeat files, the approver socket) are this user's, 0700 or 0600, under checked directories.

### 1.6 The report: log lines, metric, writer record

**Enforce mode, startup line [DOCUMENTED],** stderr, never stdout (stdio's stdout is the protocol), once per copy:

```
MCPack: enforce mode: the separate-OS-user check passed: root pass; privileges pass; ancestor_user pass; owner pass (12 paths); mode pass; launcher pass; upstream pass; sudo unreadable (config.enforce.declaration covers it); wsl pass; developer_approver pass; declaration pass. Tamper alarm: remote.
```

`Tamper alarm:` is `remote`, `local (not off-machine)` or `none` (T-J4 (iv), (vi)): a local store never counts (ADR-001 §4.8 (b)), and no store changes the mode.

**Enforce mode, a failed check [DOCUMENTED]:** startup is refused with every failed check, in table order:

```
MCPack: config.enforce is given, but the separate-OS-user check failed: <id> (<detail>); <id> (<detail>). MCPack doesn't fall back to watch mode: fix these, or remove config.enforce to run in watch mode. See docs/enforce-mode.md.
```

**Watch mode, startup line [DOCUMENTED],** once, when the check ran (a gated deployment):

```
MCPack: watch mode (config.enforce isn't given): this copy records what enforce mode would do and blocks nothing on risk. The separate-OS-user check as enforce mode would run it: root pass; …; ancestor_user fail (<detail>); …; launcher fail (config.enforce isn't given); declaration fail (config.enforce isn't given). Tamper alarm: none. See docs/enforce-mode.md.
```

There is no hourly line: no copy falls back, so there is nothing to keep warning about. A deployment the check didn't run for logs no mode line.

`<detail>` is fixed text per check, operator paths display-escaped, no secret and no environment value:

| ID | `<detail>` |
|---|---|
| `root` | `the gate runs as root` / `the gate's real, effective, saved and file-system users differ` / `the gate's user IDs can't be read` |
| `privileges` | `the gate's user is in group "<group>"` / `the gate has capabilities (<set>)` / `the gate's groups can't be read` / `/proc/self/status can't be read` |
| `ancestor_user` | `process <pid> ("<name>"), an ancestor, runs as the gate's user <uid>; start the gate through the launcher, which must exec Node` |
| `owner` | `<path> belongs to user <uid>, not <expected owner>` / `<path> is a symbolic link` / `<component> belongs to user <uid>` / `<link> in the code tree leads outside it` / `<path> is on Windows storage` / `<path> can't be examined (<code>)` / `the code trees have more than 100,000 entries` |
| `mode` | `<path> has mode <octal>; it must have no group or other access` / `<component> is writable by group or others` / `<path> has an ACL entry allowing another user or group` / `the ACLs of <path> can't be listed` |
| `launcher` | `config.enforce isn't given` / `the working directory isn't config.enforce.launcher.cwd` / `the command line differs from config.enforce.launcher.command at element <n>` / `Node option <option> isn't on the allow-list` / `the environment has <n> names config.enforce.launcher.env doesn't list` / `…lacks <n> it lists` / `…has <n> values that differ` / `the script isn't an absolute path of a regular file` |
| `upstream` | `config.enforce.upstreamCode isn't given; a proxy deployment needs it in enforce mode` / `upstream "<id>" runs <command>, which isn't Node or a native executable inside config.enforce.upstreamCode` / `upstream "<id>": Node option <option> isn't on the allow-list` / `upstream "<id>": its entry point <path> isn't inside config.enforce.upstreamCode` / `upstream "<id>": its argument <path> belongs to user <uid>` / `upstream "<id>": env names <NAME>, a launch-sensitive variable` / `upstream "<id>": <path> can't be examined (<code>)` |
| `sudo` | `<file>:<line> lets another user run something other than the launcher with no arguments as the gate's user` / `<file>:<line> can't be judged` / `<file>:<line> includes <path>, which doesn't exist` |
| `wsl` | `this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true` / `/proc can't be read` |
| `developer_approver` | `config.developerApprover is set; the developer approver is a same-user convenience` |
| `declaration` | `config.enforce isn't given` / `not every statement of config.enforce.declaration is true` |

**The metric [PUBLIC, STABLE]** (`MCPackMetrics.copy`, `src/metrics.ts:34`; `v` stays 1):

```ts
readonly copy: {
  readonly writer: number | null;
  readonly generation: number | null;
  readonly startedAt: number;
  /** 'enforce' when config.enforce is given, else 'watch' (docs/contracts.md §13.4). */
  readonly mode: GateMode;
  readonly enforcement: {
    /** Whether the separate-OS-user check ran: false for a deployment with neither config.enforce nor a rulebook, manifest or risk engine. */
    readonly checked: boolean;
    /** Every check that failed, by ID, in docs/contracts.md §13.4's order; empty in enforce mode. An open set: readers ignore IDs they don't know. */
    readonly failed: readonly string[];
  };
};
```

**The writer record [signed journal format; A-8].** `WriterRecord` (`src/journal/format.ts:154-174`) keeps `mode` and gains `enforcement`:

```ts
/** 'enforce' when config.enforce was given, else 'watch'. */
readonly mode: 'enforce' | 'watch';
/** The separate-OS-user check as this copy ran it: as metrics().copy.enforcement. */
readonly enforcement: { readonly checked: boolean; readonly failed: readonly string[] };
```

- **The shape check** (`checkWriter`, `src/journal/format.ts:393-411`; today `mode` is any string, `:407`) accepts exactly the new keys or exactly the old ones (`WRITER_KEYS_V0`, a writer record written on unreleased `main` before Phase 21, whose `mode` was always `'enforce'`; `journal verify` prints its report as `not recorded`), and refuses an inconsistent report:
  - `mode` is `'enforce'` or `'watch'`;
  - `failed` holds at most 16 IDs, each 1–64 bytes of `[a-z_]`, no repeats;
  - `mode: 'enforce'` needs `checked: true` and `failed: []`.
- A journal written by 21A can't be read by earlier code from `main` (the record is closed; B-21A-5).
- `failed` holds IDs only, never a path or detail: the log line has those.

### 1.7 The mode across copies and generations (A-9)

- **The fingerprint** (`fingerprintInput`, `src/manifest/fingerprint.ts:205-227`) becomes `fingerprint: 2` and gains `mode` and `enforce` (the SHA-384 hex of `config.enforce`'s canonical JSON, or null); its route gains the secret files' names, paths and keyed digests of their bytes (§1.3); the policy hash stays.
- **Copies must also agree on evidence and D9** (A-27; C21A-R2-5). Copies of one generation share one sink cursor and one checkpoint chain, so `fingerprint: 2` gains `evidence`: the sink's `name` (`EvidenceSink.name`, `src/contracts.ts:541-547`) and, for MCPack's own `fileEvidenceSink`, its resolved directory; the checkpoint store's `location` (`CheckpointStore.location`, `:507-519`) or null; the effective D9 limits, `bufferLimitBytes` (`src/serve.ts:611`) and the free-space reserve. It replaces today's `checkpointStore` member, which is always null: neither caller passes `checkpointLocation` (`src/serve.ts:702-705`, `:2225`; `src/manifest/fingerprint.ts:237-242`). An adapter's `name` must therefore name its destination (a bucket, a URL's host), which `docs/contracts.md` §9.4 says from 21A. Today two copies of one generation can serve different upstream accounts after a secret file is replaced in place, and run with different buffer limits or checkpoint destinations, unnoticed.
- **Two copies of one generation in different modes:** the second is refused by today's check (`sameGenerationRefusal`, `src/journal/file-store.ts:1593`). **A new generation of the other mode** supersedes the older copies as any new generation does: each learns of its writer record at its next catch-up (`noteWriterRecord`, `:1276-1286`), drains (`startDrain`, `src/serve.ts:1740-1765`) and exits 75 once its dispatched calls settle (`:1751`).
- **The generation fence** (the combined draft's R5, kept; C21A-8; round 2: C21A-R2-1, G21A-R2-3) **[PUBLIC, STABLE behaviour]**. Three parts:
  1. **Supersession on either form of a writer record.** A copy learns of a newer generation from a `writer` record (`noteWriterRecord`, `src/journal/file-store.ts:1276-1286`, called for that record kind only, `:1308`) or from the `mcpack/writers` record a compaction writes in place of every earlier `writer` record (`src/journal/compaction.ts:536`; `WRITERS_KEY`, `:175`), which catch-up applies to the tally (`writers.restated`, `src/journal/file-store.ts:937-939`; `WritersTally`, `src/journal/compaction.ts:269-314`) and which supersedes nothing today. So a watch copy paused while an enforce copy of a higher generation starts and compacts resumes, catches up past the snapshot, and keeps authorising. From 21A, after every catch-up (the unlocked catch-up a read makes and the writer's, under the lock, `beforeWrite`, `src/journal/file-store.ts:1413-1448`), the copy compares the tally's highest generation (`writers.generation`, the value the startup check reads, `:1590`) with its own; a higher one supersedes it (`supersededBy`, `onSuperseded`, `:1283-1285`), whichever record raised it.
  2. **Queued ordinary batches are fenced under the lock.** Today a batch queued before its copy learnt of a newer generation is still written after the newer writer record: the drain refuses only later commits (`src/serve.ts:1656-1658`), and the writer takes its queue after catching up (`src/journal/writer.ts:528-535`). From 21A, once the catch-up under the lock has superseded the copy, every queued ordinary batch (`isOrdinaryBatch`, `src/evidence/buffer.ts:124-133`, judged when the batch is queued) fails with the conflict `superseded`, as an expired one fails with `notAfter` (`src/journal/writer.ts:589-592`); `completed`, `uncertain`, refusal and gate records are still written. Every call's `authorized` record is durable before it runs (S2), so **no call an older generation authorises is ordered after the newer generation's writer record, in either of its forms:** from there a change of mode applies to every new call. Calls authorised before it may still be running; their copy waits for them.
  3. **Every committer maps the fence and D9's causes** (G21A-R2-3): §2.7's table.
- **No handler timeout in watch** (N14): every watch call takes the unreserved path (`authorizeUnreserved`, `src/pipeline/reserve.ts:902-924`, `timeoutMs: undefined`), and wrap and proxy's client allows `2_147_483_647` ms (`WRAP_CALL_TIMEOUT_MS`, `src/backend.ts:436`), as a gate-off run has no timeout; so a superseded watch copy exits only when its calls settle.
- **Rehearsals:** a watch rehearsal forwards every call, so rehearse a protected deployment as its own deployment (`deployment.id`, journal, keys), **with its own accounts and credentials** (a test account at the upstream's service, its own secret files; C21A-R2-2), or as a watch generation before the enforce one, never beside it. **From watch to enforce:** give `config.enforce`, raise the manifest's generation (`docs/journal.md`, "Configuration generations"), start.

### 1.8 `mcpack enforce check` **[PUBLIC, STABLE]** exit codes; output [DOCUMENTED]

```
mcpack enforce check [--gate-user <name|uid>] [--policy-root <dir>] [--journal <dir>] [--keys <file>] [--manifest <file>] [--wrapper <file>] [--service-file <file>] [--script <file>] [--upstream-code <p>]... [--path <p>]... [--json]
```

- **A dry run of the file and account checks** for one gate user, meant to be run before the first start: `root`, `privileges`, `owner`, `mode`, `sudo` (judged against `--wrapper`), `wsl`, over the paths given (`--wrapper`, `--service-file`, `--script` with its code tree and `--upstream-code` roots in the trusted set; the rest private).
- **Which user it judges** (C21A-R2-7): without `--gate-user`, the user running it, which must not be root (`root` fails). With `--gate-user`, that user, whoever runs the command: `root` judges that user's ID, `privileges` its groups (`/usr/bin/id -Gn <user>`, and its numeric IDs), `owner` and `mode` against its ID, `sudo` the grants that let another user run as it. Run as root, it can read `sudoers` (mode 0440 root); the capability sets belong to a process, so with `--gate-user` they are `not run here`. Running it as root no longer changes the user being judged.
- **`--policy-root <dir>`:** reads `sudoers`, its includes (re-rooted under `<dir>`), `doas.conf` and `nsswitch.conf` from `<dir>/etc/` instead of `/etc/`, to audit a staged policy, and for the CI comparison's isolated inputs (§1.11).
- **It can't run** `ancestor_user`, `launcher`, `upstream`, `developer_approver` or `declaration`: they are about the gate's own process and configuration. It prints them as `not run here`, a CLI-only word that never appears in the gate's report.
- **Exit codes** (v1 §13.3's shared set): 0 no check it ran is `fail`; 1 a check failed (an unreadable path, listing or ACL included, §1.1); 2 usage error; 4 I/O error other than a permission refusal. **Exit 0 still lists** every `unreadable`, `declared` and `not run here` item, each on its own line, so a clean exit never reads as "everything verified".
- `--json`: `{ "checks": [{ "id", "status", "detail" }] }`, [DOCUMENTED] in 2.0 (a stable machine interface is deferred, `21-CONTEXT.md` "Deferred Ideas").
- **`mcpack journal verify`** gains, additively: one `writer:` line per writer record in the file (`writer 3, generation 7, mode watch, failed ancestor_user launcher declaration`; `report not recorded` for an old one), and a `writers` key in `--json`. No command prints writer records today (`docs/journal.md`, "`journal verify`").

### 1.9 Approvals from another device or account (Q3; FU-14)

- **The channel:** verified approver tokens (the approver audience, `src/approver/listener.ts:51-56`). A connector beside MCPack (`runApprovalConnector`, `src/approver/connector.ts`) runs as the gate's user on the journal directory's **Unix socket**, checking before each request that it is its own user's, not a link, in a 0700 directory of its own (v1 §7.1), which authenticates the listener before a token is sent. **From another machine:** a TLS-terminating proxy run as the gate's user with **the same socket** as its backend, never a loopback port, so across a restart or a listener failover nothing else can take the backend (TM-62). The listener's loopback TCP mode (`src/approver/listener.ts:612-624`) stays for tests and same-user development; `docs/enforce-mode.md` says a real token never goes to a loopback port.
- **The temporary-directory fallback is refused in enforce mode** (A-14): past 103 bytes the socket falls back to `<tmpdir>/mcpack-<uid>/<deployment.id>.sock` (`src/approver/listener.ts:151-166`), under a world-writable parent; an enforce copy refuses it [DOCUMENTED]: `MCPack: the approver socket would be under a temporary directory; give createApproverListener({ socketPath }) a path under a directory the enforce check accepts, or shorten journal.dir.` A given `socketPath`'s directory is held to the private set's rules.
- **The developer approver is refused in enforce mode** (`developer_approver`, §1.4).
- **A guide and an end-to-end test from a separate account** (§1.11): an approval from a third account through the TLS proxy and the socket; a caller's MCP token and a self-approval refused (AP-6); a listener failover between two copies (the socket replaced by rename, `src/approver/listener.ts:19-30`) never sends a token to anything but the gate.

### 1.10 Internal test seams [INTERNAL]

As `journalIo` and `evidenceIo` (`src/serve.ts:569-572`), an `enforceIo` seam on the check's input, for tests only, replaces each operating-system read: the user IDs, the groups and their IDs, the capability sets, the ancestors, `lstat`, `readlink`, directory listings, macOS ACLs (none, deny only, allowing another a write-class right, allowing another anything, unreadable), mount types, the process's working directory, command line, environment and whether its script is a regular file, text files (`sudoers` and its includes, `doas.conf`, `nsswitch.conf`, `/proc` files), NSS group members and another user's groups (`--gate-user`), and the first bytes of a proxy upstream's command. Each can answer `'unreadable'`, `'missing'` or `'vanished'` where §1.4 distinguishes them.

No public option enforces as the same user (Q2 (a)): no override, no environment variable, no test-only public flag. MCPack's own tests reach enforce mode through this seam. The example and every same-user run are watch mode, and say so (Q2).

### 1.11 Tests, the CI job, and what unlocks `sameUserCheckReady` (Q14)

**Through the seams (EN):** every row and status of §1.4's table, `unreadable` only for `sudo` and `ancestor_user` and every other check failing when it can't see; vectors 1–26; both sets, every link hop (an intermediate link whose target another user owns), each journal subdirectory's entries, the code-tree roots up to `/`, links in and out of the trusted roots, an unlistable directory, the entry limit; the `upstream` check: `upstreamCode` missing, each form, each refused loader and option (`--import=…`, `--require=…`, `--env-file=…`, `--test`, `--run`, `--openssl-config`), a relative entry point resolved against the upstream's `cwd` and against the gate's, an entry point in the private set, a library folder `/opt/node_modules` an agent can write above an `upstreamCode` root, an argument another user owns, `upstreams[].env` naming `NODE_OPTIONS`; the `PATH` directories; a root-owned 0777 link component (`/bin`) passing, a link another user owns and a link in a group-writable parent failing; WSL marks and storage; macOS ACLs on paths and on components; the Node allow-list for the gate; `ENOENT` on `doas.conf`, `nsswitch.conf` and an `@includedir` read as absent, on an `@include` failing, `EACCES` on an existing file `unreadable`; vectors 27–29; `--gate-user` run as root judging the named user; the order of `failed`; the three lines; the metric; the writer record (old and new, each inconsistent report refused); `config.mode` refused; `mcpack enforce check`'s exit codes and its unverified items on exit 0; `journal verify`'s `writer:` lines.

**The launcher and `secretFiles` (LA):** run by the CI job as another user, and through the seams: Node's environment is exactly `PATH` and `HOME`; an argument exits 64; §1.3's configuration passes `launcher`. The secret is in the upstream's environment, not in MCPack's `process.env`, and in no process's arguments (the job reads `/proc/<pid>/cmdline` of every process the launch made); a symbolic link, mode 0644, another owner, an over-long file and an inner line break each refuse startup with their text; `secretFiles` naming `PATH`, `HOME` or `NODE_OPTIONS` refused in both modes before any file is read; in enforce mode, a secret file whose directory others can write fails `owner` before the file is opened.

**The mode across copies and the startup order (MODE):** a failed enforce check starts no upstream and opens no key or secret file (a counting upstream: zero starts); two copies of one generation, one given `config.enforce`: the second refused; a new generation of the other mode supersedes, both directions; the generation fence: an older copy's `authorized` batch queued before it learnt of the newer generation is refused `journal.superseded`, and the counting upstream sees no such call; **across a compaction** (C21A-R2-1): a watch copy paused, an enforce copy of a higher generation started, the journal compacted (its `writer` records replaced by `mcpack/writers`), the watch copy resumed: its queued and its new ordinary batches are refused `journal.superseded`, it drains, and the counting upstream sees none of its calls; the fingerprint's form 2; **mismatched copies** (C21A-R2-5): two copies of one generation differing only in a secret file's bytes (same path), in the sink's name or directory, in the checkpoint store's location, or in `bufferLimitBytes`: the second refused by the same-generation check; a getter on `config.journal.dir` that answers differently on its second read changes nothing (C21A-R2-12).

**The ADR-001 tests:**

| Test | How |
|---|---|
| T-J2 | A rewritten journal with a declared remote store (`location: 'remote'`): startup refused in both modes |
| T-J4 (i) | The CI job: the gate started by a client of its own user, over a private fixture of that user's: with `config.enforce`, refused naming `ancestor_user`; without it, watch, the report in the line, the metric and the writer record |
| T-J4 (ii) | The CI job: gate user `mcpack-gate`, unprivileged agent `mcpack-agent`, private files the gate user's, code and launch chain root's, the reference launcher started through §1.3's grant: enforce |
| T-J4 (iii) | A service account started by the system service manager from a root-owned unit (a transient service where the runner allows it; else the seams and the board's runs): enforce |
| T-J4 (iv) | A verified remote store and the same user, without `config.enforce`: watch, `Tamper alarm: remote` |
| T-J4 (v), (vii) | A declared store unreachable or failing the comparison; a store with no checkpoint over a journal with records, until `enableCheckpointsAtSeq`: refused in both modes |
| T-J4 (vi) | The reference file sink's store: `Tamper alarm: local (not off-machine)`, the mode unchanged |
| T-J5 | With `config.enforce`: the manifest, a `paths` entry, a secret file's or the key file's directory with another owner or group or other access; a launch-chain or code file not root's or writable by others; a component writable by others: refused, the path named. The key file itself refuses in both modes, as today |
| T-J6 | An argument or variable outside the launcher's set (`--require`, `NODE_OPTIONS`); a grant naming the gate's user for another command, or the launcher with arguments or the caller's environment (through the seams: the gate's user can't read `sudoers` on the runner): refused, the check named |

**The CI job** (`separate-user`, Linux, a new job in `.github/workflows/ci.yml`): creates `mcpack-gate`, `mcpack-agent` and `mcpack-approver`; installs the example's code, Node's link target and the launcher root-owned; places the private files and the upstream's secret file (`mcpack-gate`, 0600, in a 0700 directory); adds §1.3's one grant; runs the example's agent as `mcpack-agent`. The runner's own passwordless `sudo` is an administrator's right (FU-15; the board's note on Q2) and the agent never runs as the runner, so the declaration is true. The enforce example's approver uses a verified token for `mcpack-approver` through the TLS proxy and the socket. **The privilege readers against the real tools** (C21A-7; C21A-R2-7): for each vector the harness builds an isolated policy (a fresh `/etc/sudoers` holding only the vector, or a `doas.conf` holding only it, OpenDoas installed for the job; the system's own files restored after) and gives MCPack the same files (`--policy-root`), judging `mcpack-gate` by `--gate-user`; each native query runs for or as its subject: `sudo -n -l -U mcpack-agent` as root, listing what the agent may run as `mcpack-gate`, and `doas -C <file> <command>` run as `mcpack-agent`, the user whose rule it reports. Agreements are asserted vector by vector; the deliberate difference (vector 24: the tool's last match refuses, MCPack fails) is asserted apart, in that direction, and any other difference fails the job. macOS user creation in CI is a spike in the CI plan; the board's macOS run covers macOS either way.

**The example says what it runs in** (Q2): `npm run example:e2e` prints `watch mode: this run's agent and gate share a user, so the gate records and blocks nothing on risk (docs/enforce-mode.md)` first, and its watch run is ready when `metrics().copy.mode` is `'watch'` instead of awaiting `whenActive()` (`examples/e2e/gate.ts:169-175`), which rejects in watch (§2.6). Its enforce flow runs in the CI job.

**What the board sees before `sameUserCheckReady` becomes `true`** (Q14, carry 1), separate from the live test after the phases (§7.2), the platform runs judged apart from the seams:
1. The `separate-user` CI job green, with an unprivileged agent account.
2. T-J2, T-J4 (i)–(vii), T-J5 and T-J6 passing.
3. **Before `docs/enforce-mode.md` claims anything for WSL:** whether a Windows-side process can start a process in the distribution as a chosen Linux user without a password (`wsl.exe -u <user>`). Until then the guide says "unverified", and WSL needs `windowsSideTrusted`.
4. **One board run on its WSL machine and one on macOS,** each following `docs/enforce-mode.md` from a clean account (on macOS with a root-owned Node), `mcpack enforce check` run, the gate started by the agent's account through the grant. **Each must reach a copy serving in enforce mode** (C21A-7, N13), and captures the startup line, `metrics().copy`, the writer record (`mcpack journal verify`) and the launcher's environment check.
5. Then, only on the board's explicit acceptance, one commit in 21A's last plan: `package.json:30-33` (`sameUserCheckReady: true`), `test/release-guard.test.ts:188-196`, and the guard's texts (`scripts/release-guard.mjs:48-56`, which say the check "doesn't exist yet"). **The switch certifies the separate-OS-user check only** (G21A-13): with both switches `true` the guard can't tell 21A from 2.0.0. Publishing stays behind the board's publish checkpoint, which the guard names as the control (`scripts/release-guard.mjs:29-31`), and Phase 22's release; npm also refuses to publish `package.json`'s 1.1.1 again.

---

## 2. Watch mode (Q4, Q5, Q6; v1 §0.4 item 2)

21A's watch mode screens no response and keeps no session. Where 21B adds those, §0.5 names the place.

### 2.1 What still blocks, stage by stage (Q4, S2)

A watch copy runs ADR-003 §1's stages. What enforce mode would refuse on risk, it records and forwards.

| Stage | Enforce | Watch |
|---|---|---|
| Before the stages: a closing copy (`gate.closing`, v1 §15.1), or a superseded one (its commits refused, `src/serve.ts:1658`, §1.7; its check-backs and searches, `src/gate.ts:911-917`, `:1287`) | Refused | **Refused**, the same answer |
| 1 Raw scan, identity, transport limits (byte limit, `Host`, `Origin`, batch) | Refused | **Refused** |
| 2 Role visibility (`role.not_visible`, `src/pipeline/stages.ts:603-605`) | `Unknown tool` | **The same** |
| 3 `hold_id` check-back (`:608-617`) | Answered | **The same**: read-only, nothing runs. A watch generation makes no holds |
| 4 `forbiddenFor` (`rules.forbidden`, `:620-622`) | Refused | **Refused** (a role rule, SC1) |
| 5 Always-on argument checks: `parseLoose`'s `args.not_object`, `args.forbidden_key`, `args.too_deep`, `args.not_finite`, `args.wrong_type` (a non-JSON value), and `args.unknown_key` where the schema sets `additionalProperties: false` (`:925-976`) | Refused | **Refused**, always before the strict parse, so nothing malformed is forwarded |
| 5 Strict parse of a rulebook tool's arguments (`parseStrict`), `target.*`, `measure.*` (`:651-670`) | Refused | `wouldBe: { outcome: 'deny', stage: 'arguments' }`; stages 6 and 7 skipped (§2.4) |
| 6 The clock alarm (`clock.unavailable`, `:678-682`) | Refused | `wouldBe` deny, `'clock'` |
| 6 Plan checks (`plan.*`, `:711-728`), and a plan a watch copy approved that enforce would have held or denied (§2.3) | Refused, with the plan hint | `wouldBe` deny, `'plan'`; `plan.pending` for a would-be held plan, `plan.unknown` for a would-be denied one (enforce would have no plan) |
| 6 or 9 Rolling caps (`quota.rolling_cap`, `:732-734`) | Refused | Evaluated for this call alone (§2.5); `wouldBe` deny, `'rolling_cap'` |
| 7 The rule engine (`denyIf`, `hold.when`, the threshold), then the configured engine (`:743-770`) | `deny` refuses; `hold` goes to stage 8 | `wouldBe` deny or hold, `'rules'` or `'engine'`, whichever gave the strictest outcome (deny over hold) |
| 8 Hold admission | Held, or refused | **Not run:** nothing is held. Its checks that need no stored state give `wouldBe` deny, `'hold'`: `hold.no_approver`, `hold.approvers_incompatible` (§4), `hold.too_many_rules` (§5.3), `hold.request_too_large` (the held-request bound and the principal cap), `hold.facts_unshowable`, and `record_too_large` for a sealed request or a `held` record §5.3 can't fit, each computed without sealing or storing (C21A-R2-8). The stored hold needs no check here: startup proved it fits (§5.3). Its admission limits and the store aren't evaluated: such a call is `wouldBe` hold |
| 9 Reservation, then dispatch | Reserved | **Not run:** every tool takes the unreserved path (`authorizeUnreserved`, `src/pipeline/reserve.ts:902-924`): an `authorized` record durable before dispatch, a `completed` record after, no reservation, no operation ID, so no idempotency key, none of MCPack's `_meta` keys (`src/gate.ts:1104-1113`), no reconcile (only MCPack sets an operation ID, §3.1) and no handler timeout (§1.7) |
| The record | `record_too_large` refuses (§5.3) | Only for a call no earlier stage would refuse or hold: `wouldBe` deny, `'record'`, when enforce's fitting (steps 1–5) couldn't fit the `authorized` record enforce would write, built from enforce's own fields and none of watch's (§5.3; C21A-R2-8, G21A-R2-6); the watch record is fitted and the call forwarded |
| D9 | Refused | **Refused,** the same answer (S2, §2.7) |

- **Evaluation order is enforce's:** the first stage that would refuse decides `wouldBe`, and no later stage is evaluated (ADR-003 §1; PH-3: no engine runs for a call without a usable plan). At stage 7 a `deny` stops the loop and a `hold` doesn't (`stages.ts:769-770`).
- **An engine's verdict is its answer when told `mode: 'watch'`** (`CallContext.mode`, `src/contracts.ts:238`): an engine that branches on the mode makes the prediction its own (C21A-13).
- **Never refused on risk:** only the rows marked **Refused**. Every forwarded call carries its arguments as sent (§2.4; G21A-11). Watch takes no person's turn (D-18-46), so no `quota.queue_full`. **Hook point (21B):** the response hook on a forwarded call that reached stage 7.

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
  | 'arguments' | 'clock' | 'plan' | 'rolling_cap' | 'rules' | 'engine' | 'hold' | 'record'   // calls
  | 'plan_targets' | 'plan_caps' | 'plan_engine'                                               // declare_intent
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
   * call or plan alone, because watch mode charges no quota and simulates no admission. Sorted; absent when none
   * applied. An open set of values: readers ignore one they don't know.
   *
   * @since v2.0 (Phase 21)
   */
  readonly cumulativeSkipped?: readonly ('approval_window' | 'plan_usage' | 'rolling_cap' | 'plan_admission' | (string & {}))[];
```

- **Stages are names, not numbers,** so a later release can move or split a stage (ADR-003's numbers stay the docs' way to explain them).
- **On which records:** `wouldBe` on a watch call's `authorized` record and on a watch `plan` record of an approved `declare_intent`, never elsewhere and never in enforce mode. `cumulativeSkipped` on the same records: on `authorized`, the checks of §2.5 the call reached (none for a call refused, or would-refused, before stage 6); on a watch `plan` record, always `plan_admission` (§2.3).
- **One decision record per call** (Q6), then its completion record: `outcome: 'allow'` says what happened, `wouldBe` what enforce would have done. No second record, no new phase, no `watch.*` rule ID.
- **`rulesFired`** holds what enforce would record: the refusing stage's rule, or every engine's hits. The verdict can't be lost to the 16-rule cap (`src/state/records.ts:99-100`): it is in `wouldBe`, fitting keeps the deciding rule first, and a list cut at 16 says so (`cut: ['rulesFired']`, §5.3).
- **The strictest outcome wins:** a rule-engine `hold` and a configured engine's `deny` give `{ outcome: 'deny', stage: 'engine' }`. Readers ignore both fields until they use them; a sink stores them as given (v1 §9.4 rule 4).

### 2.3 Plans in watch mode

`declare_intent` in a watch copy creates the plan as enforce would, except that what enforce would hold or deny on risk is approved with `wouldBe`. No plan hold is made and no approver is asked.

| Order | Rules | In watch |
|---|---|---|
| 0 D9 and a superseded copy, before anything is read (new: `declare_intent` asks the pipeline's journal question as a call does, `PipelineHooks.journal`, `src/serve.ts:779-782`; today it doesn't, `src/gate.ts:1264-1267`) | `evidence.buffer_full`, `journal.disk_low`, `journal.failed`, `journal.superseded` | Refused, in both modes; no creation-rate token taken (today a refused declaration takes one, `src/plans/plan-store.ts:714-722`), counted in `plans.refusals` under its rule (G21A-R2-3) |
| 1 The clock alarm, before the request is parsed (`src/plans/plan-store.ts:732-738`) | `clock.unavailable` | Refused |
| 2 The request | `plan.invalid_request` (`:745`) | Refused |
| 3 Every tool's refusing checks (`:601-622`): visibility and `forbiddenFor`, measures and targets | `plan.tool_not_visible`, `plan.tool_forbidden`, `plan.no_measure`, `plan.no_target`, `plan.target_shape`, `plan.target_pattern` | Refused. **In watch the loop runs over every tool before anything is recorded as would-be:** today it returns at the first failing check, `plan.sensitive_without_targets` included (`:626-628`), which in watch would skip later tools' refusing checks |
| 4 Sensitive targets | `plan.sensitive_without_targets` | `wouldBe` deny, `'plan_targets'` |
| 5 Caps | `plan.above_cap`, `plan.no_cap`, `plan.no_measure_cap` (a hold) | `wouldBe` hold, `'plan_caps'` |
| 6 The engine (`:750-779`) | `plan.engine_deny`, `plan.no_approver`, `plan.approvers_incompatible` (§4); an engine `hold` | `wouldBe` deny or hold, `'plan_engine'`; an engine deny overrides a caps hold |
| 7 Admission, over watch's own records | `plan.deployment_limit`, `plan.rate_limit`, `plan.open_limit`, `plan.above_cap_limit`, `plan.pending_hold_limit` | Refused, judged by `admit` (`src/plans/admission.ts:231-272`) against `admission/watch/user/<person digest>` and `admission/watch/deployment`, where a watch plan weighs 1 and holds nothing; a refusal takes a creation-rate token as in enforce (`plan-store.ts:925`). These bound what watch stores; they don't predict enforce's admission, which `cumulativeSkipped: ['plan_admission']` says |
| 8 The record and the store | `record_too_large`, `plan.seal_limit`, `plan.store_contention`, `plan.store_refused`; at the commit, D9's causes, `journal.durable_timeout` and `journal.superseded` (§2.7), where today every failure but `record_too_large` is `plan.store_refused` (`src/plans/plan-store.ts:974-984`) | Refused, as in enforce (§5.3 on plan records) |

- **The engine's rule IDs are kept** on a `plan` record whose engine denied, in both modes; today `plan.engine_deny` drops them (`:769-771`), against Q6's "the triggering rule IDs kept".
- **Watch's admission records** (A-16) never take enforce's capacity (`admission/deployment`, `src/plans/plan-store.ts:100`). Being under `admission/`, they follow enforce's per-person records through a content-key switch and compaction (C21A-11), by the rule below. The combined draft's simulated admission is withdrawn (C21A-13).
- **One liveness rule for admission records** (A-28; G21A-R2-4, C21A-R2-4). Today the switch carries an old-key admission record while any of its four lists is non-empty (`windowLive`, `src/journal/switch.ts:170-180`, used at `:360`), ignoring the creation-rate bucket, while compaction drops only window records whose buckets are all spent (`windowSpent`, `src/journal/compaction.ts:436-442`, used at `:484`), which is never true of an admission record (`{ open, holds, rate, aboveCap, unused }`, `src/plans/admission.ts:77-90`). So a first refused declaration, which takes a token and lists nothing (`src/plans/plan-store.ts:714-722`), leaves a record the switch doesn't carry and compaction keeps; compaction then restates it with its old-key tag (`src/journal/compaction.ts:341-349`), which sealing the snapshot refuses (`#settleDeferred`, `src/journal/chain.ts:750-757`). From 21A [INTERNAL, behaviour as stated]:
  - **`admissionLive(record, now, slowest)`** in `src/plans/admission.ts`, the only rule: live while, at `now`, `pruneUser` (`:149-168`) with every plan taken as unused leaves any of `open`, `holds`, `aboveCap` or `unused` non-empty, **or its creation-rate bucket isn't full** (`rate.tokens` at least 0, and `tokensAt`, `:184-188`, under `slowest` below `slowest.burst`). `slowest` is the sealed rulebook's slowest refill over every role (the smallest `perMinute`, the largest `burst`; a `perMinute` of 0 never refills, so its debt stays live). The same in every copy of a generation.
  - **The switch** carries an old-key admission record exactly when it is live (replacing `windowLive`'s admission branch, `src/journal/switch.ts:178-179`).
  - **Compaction** drops an old-key admission record when the carried list doesn't name it, since nothing reads it (`carriedAdmission` reads carried keys only, `src/holds/admit.ts:276-287`), or when it is no longer live; bucket records keep today's rule, which already mirrors the switch's.
  - **Plan admission counts carried counters,** as hold admission does (`carriedAdmission` and `mergeAdmission`, `src/holds/admit.ts:443-447`): today `declare_intent` reads only the active key's record (`src/plans/plan-store.ts:896-899`), so a person's open plans and rate debt vanish at a content-key switch. Both take the key prefix (`admission/user/` or `admission/watch/user/`), where today `userAdmissionKeyOf` and `admissionKeyOfPerson` (`src/plans/plan-store.ts:365-378`) know only `admission/user/`.
  - **Tested** (RC): a refused declaration, then a content-key switch, then compaction, then a reopen: the snapshot seals, the reopened journal verifies, and the person's next declaration is judged with the carried debt; the same for a watch record; a carried record dropped once no longer live.
- **The disposition is stored** [INTERNAL]: plan records written by 21A are `v: 2` (§4); a watch plan record carries `watch: { wouldBe: 'deny' | 'hold' | null }`, which a watch copy's stage 6 reads (§2.1). A call without a usable plan is still forwarded, with `wouldBe` deny `'plan'`.
- **`plan.watch_only`, enforce mode only** (G21A-6). Still needed: plans outlive generations and bind only to the policy hash (`plan.policy_changed`, `src/plans/plan-store.ts:554`), which the mode doesn't change, so an enforce generation would otherwise accept a plan no person approved. The plan check (`check`, `:542-560`, used by stage 6, `src/pipeline/stages.ts:720`, and the run's re-check, `src/approvals/run.ts:342`) refuses a plan whose record has `watch`, right after the policy check, with the hint `expired`, as `plan.policy_changed`: the agent declares again. The reconcile's own plan check (`src/pipeline/reserve.ts:1120-1125`) refuses it the same. The same place refuses a `v: 1` plan the legacy pass missed, `plan.legacy` with the hint `expired` (§4).

### 2.4 What a watch call forwards, and a strict-parse failure (Q4)

- **The always-on checks first** (§2.1): a call they refuse is refused.
- **Every forwarded call carries the arguments as sent:** the copy the always-on checks made (`parseSent(schema, raw, true)`, as the P1-5 path does today, `stages.ts:634-640`, `:940-942`), reserved arguments (`plan_handle`, `hold_id`) removed, keys in the parsed object's order (§3.9). Stage 7 and `argHash` read the canonical form, as in enforce. **A request that omits `arguments`** is forwarded without them by wrap and proxy mode (today the pipeline substitutes `{}`, `src/pipeline/stages.ts:625`, and the client backend always sends `arguments`, `src/backend.ts:601`; both change in watch mode); a build-mode handler still receives `{}` (C21A-16).
- **A strict-parse failure** is forwarded as sent and recorded: `authorized` with `wouldBe: { outcome: 'deny', stage: 'arguments' }` and the failed rule (`args.<reason>`, `target.<reason>`, `measure.missing` or `measure.invalid`). Its `argHash` is the argument hash of the canonical form of the copy forwarded (§5.1). Stages 6 and 7 are skipped (no strictly validated arguments to give an engine; v1 §3.1 says `CallContext.args` is "already strictly validated").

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
| `listener` | **Not taken.** `createApproverListener()` resolves a listener that never binds, so one script serves a deployment in either mode; `active` stays false; **`whenActive()` rejects at once** with `Error("MCPack: this deployment runs in watch mode (config.enforce isn't given), so its approver listener never listens.")`. One operator line [DOCUMENTED]: `MCPack: watch mode: the approver listener doesn't listen; a watch copy approves nothing.` |
| `handle.approvals` | `decide` and `act` answer `{ ok: false, reason: 'watch_mode' }` before reading or writing. **`'watch_mode'` is a new `ApprovalRefusal` member** (`src/approvals/rule-ar.ts:70-89`; so of `DeadLetterRefusal`, `src/approvals/dead-letter.ts:196`): "this deployment runs in watch mode; nothing is approved here". The approver API answers it as every refusal but `journal_unavailable`: `REFUSAL_STATUS` gains `watch_mode: 409`, and the body is `{"ok":false,"reason":"watch_mode"}` (`refusalAnswer`, `src/approver/routes.ts:69-87`, `:220-223`; G21A-12). `list`, `get`, `deadLetters` and `deadLetter` answer as in enforce |
| The clock alarm (D-18-51) | Raised, cleared, recorded (`clock` records) and logged as in enforce; sweeps pause as in enforce. A call enforce would refuse `clock.unavailable` is forwarded with `wouldBe` deny `'clock'`; `metrics().clock.refusals` and `decisions.refusedClock` don't count it. A plan is refused (§2.3) |

### 2.7 D9 in both modes (S2; Q11's D9 part as amended; not covered, item 7)

**D9 refuses in watch mode as in enforce** (S2, amending Q4's list and Q11's "D9 in watch writes a gap record"): when evidence can't be recorded (the buffer at its limit, low disk, a journal failure), a call that would run and a plan that would be approved get the generic refusal under the cause's rule. Evidence before acting holds in both modes; nothing is dispatched unrecorded.

**Deleted** (G21A-5 and C21A-4 dissolve with them): D9's internal watch branch (D-19-25): the buffer's `watch` option, go-ahead and `gap` writer (`src/evidence/buffer.ts:40-44`, `:148-149`, `:188`, `:220`, `:333-345`, `:375-408`), the pipeline's unrecorded dispatches (`src/pipeline/stages.ts:641-643`, `:793`, `:797`), the `evidenceIo.watch` seam (`src/serve.ts:273-274`, `:615`) and the draining hook's `watch: false` (`:782`); the `gap` cause `'unrecorded'` (`src/contracts.ts:447`, `:452`; `src/journal/format.ts:97`; `docs/contracts.md:975-980`); `metrics().evidence.unrecorded` (`src/metrics.ts:113`); `d9AlertLine`'s watch wording (`src/evidence/buffer.ts:108-110`). `evidence.gapRecords` stays: it also counts a repaired torn tail's `gap` record (`:432-434`).

**At every commit that lets something run or holds it** (G21A-R2-3, C21A-R2-1), after the question passed (D9 or supersession can start in between). The buffer's refusal names its cause in its conflict, `evidence_unavailable:<cause>` with `<cause>` one of `buffer`, `disk`, `failed` [INTERNAL] (today the bare `evidence_unavailable`, `src/evidence/buffer.ts:113`, `:353-358`), so the rule is the cause as it stood at the refusal. A draining copy's commit answers `superseded` (today `EVIDENCE_UNAVAILABLE`, `src/serve.ts:1658`), as the writer's fence does (§1.7). Both modes:

| The commit's answer | A call's `authorized` record (stage 9's `reserveRefusal`, `src/pipeline/reserve.ts:452-459`; the unreserved path, `:911-913`) | A plan (`src/plans/plan-store.ts:974-984`) | A call hold (`src/holds/admit.ts:585-590`) | An approver's decision or action, its run on approval, a re-dispatch (`handle.approvals` through `guardApprovals`; the run's reservation, `src/approvals/run.ts:428-442`) |
|---|---|---|---|---|
| `evidence_unavailable:<cause>` | Refused with the cause's rule (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`), counted in `refusedD9`. **Today `quota.store_refused`** (`D9_RULES` maps only `durable_timeout` and `journal_failed`, `:422-425`) | The same rules; today `plan.store_refused` | The same rules; today `hold.store_refused` | `journal_unavailable` (HTTP 503 with its fixed body), as today through `guardApprovals` (`src/evidence/buffer.ts:452-465`) |
| `journal_failed` | `journal.failed`, counted in `refusedD9` | `journal.failed` | `journal.failed` | `journal_unavailable` |
| `durable_timeout` | `journal.durable_timeout` (today) | `journal.durable_timeout` | `journal.durable_timeout` | `journal_unavailable`; a start batch that lands late leaves an executing hold with nothing running, which the sweep marks `uncertain` at its deadline as it does a dead copy's (`src/holds/hold-store.ts:1176-1191`), for an operator to settle |
| `superseded` | `journal.superseded` (the draining hook, `src/serve.ts:782`; the fence, §1.7) | `journal.superseded` | `journal.superseded` | `journal_unavailable`. **Today an exception:** `reserveRefusal` has no such case, `run.ts:441` throws, `guardApprovals` rethrows when no D9 cause stands (`buffer.ts:461-462`), the approver API answers 503 `{"error":"unavailable"}` (`src/approver/routes.ts:214-216`) and `handle.approvals` rejects |
| `record_too_large` | Enforce: `record_too_large`. Watch: not reached, since the record is fitted first (§5.3) | `record_too_large` (today) | `record_too_large` (today) | `record_too_large` (today, `run.ts:440`) |

- **`declare_intent` asks first,** as a call does (§2.3 row 0): under D9 or once superseded it is refused before anything is read, and takes no token.
- **Authorisation is permission, not dispatch** (C21A-R2-10) [PUBLIC, STABLE]. A commit that timed out isn't cancelled (`src/journal/file-store.ts:1173-1182`) and may land afterwards (`onLate`, `:1036-1038`), so a call refused `journal.durable_timeout` can have an `authorized` record written after its `denied` record. An `authorized` record says the gate was permitted to run the call, not that it ran: a call is dispatched only once its commit resolved `ok`. The `denied` record carries the call's decision ID (`recordDenied`, `src/gate.ts:1254`), the `authorized` record's own, so a reader pairs them by `decisionId`: a `denied` record for the decision means it never ran, and no `completed` record follows. `docs/contracts.md` §9 says so.
- **One dispatch at most,** and none without its durable `authorized` record; a test drives each row in every column and counts deliveries. **A late success:** the test makes a timed-out `authorized` batch land after the refusal and asserts zero deliveries, the `authorized` and `denied` records sharing one `decisionId`, and no `completed` record.
- **A `completed` record** is never refused by D9 (`completed` and `uncertain` aren't ordinary, `buffer.ts:116`); a journal failure loses it as a crash would.

### 2.8 Analytics and metrics in watch

- **Analytics** (`src/evidence/analytics-view.ts`): a forwarded call is a `call` event (its `completed` record, outcome `allow`), whatever `wouldBe` says; refusals are `denial` events.
- **`metrics().decisions`:** `allowed` counts forwarded calls; `denied` counts refusals; `held` stays 0 in watch.
- **`wouldDeny` and `wouldHold` [PUBLIC, STABLE]** (A-5; required members, B-21A-14):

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

  Both are 0 in an enforce copy. `v` stays 1. `evidence.unrecorded` is removed (§2.7).

### 2.9 Admission in watch, and a journal with enforce usage (Q5; A-7, A-13)

- **Watch admits what enforce admits** (A-7): a gated deployment needs `journal.dir`, `keys`, a sealed manifest and a complete rulebook, so one configuration runs in both modes and the watch trail is durable. `gated` (`src/serve.ts:588`), `assertStoreAllowed` (`src/state/test-only.ts:48`), `assertSealed` (`src/serve.ts:958-968`) and the completeness check (`src/rulebook/validate.ts:792-803`), today enforce's, apply in both modes. ADR-001 line 100's "for tests, and watch mode" for the in-memory store becomes "for tests only".
- **The role rules are the same:** `snapshotRoleConfig` takes the mode but already gives every mode enforce's rules (`src/roles.ts:16-19`, `:160`; called at `src/serve.ts:640`); default deny stays.
- **The static principal over HTTP is refused in every mode, gated or not** (A-13), as enforce refuses it today (`src/identity/static.ts:105-117`); `identity.allowStaticOverHttp: true` no longer opens it. The developer approver's HTTP refusal already ignores the mode (`src/serve.ts:1152-1157`).
- **A deployment with neither rulebook nor risk engine** runs without a journal in either mode, as today (D-19-04).
- **Over a journal an enforce generation used** (§1.7): usage windows, rolling caps and plan counters are neither read for watch's decisions nor changed, and expire with their windows; a live enforce plan is checked as enforce checks it, its `used` read as zero (§2.5); pending holds expire at their deadline (no listener runs in watch); dead letters wait for an operator, and a watch copy refuses their actions (`'watch_mode'`), so settle them before switching.

---

## 3. `_meta` (Q7; amendments A-1 and A-15, reversing RA-11)

**Today** the gate never forwards the caller's `_meta` (RA-11; D-18-17): the wire handler doesn't pass it to `callTool` (`src/gate.ts:1370-1377`), and the backends send only MCPack's two keys (`src/backend.ts:24-38`, `:589-605`; `docs/proxy.md:63`). `stripMcpackMeta` (`src/canonical.ts:455-468`) exists, but nothing in `src/` calls it. Results pass back unchanged, `_meta` included (`checkedResult`, `src/backend.ts:295-297`). **From Phase 21** this section is the rule, in a new v1 §4.5. RA-11's own test (an agent's `mcpack/` keys never reach the upstream, ADR-003 line 315) still holds. Both round-3 reviews signed this section, and both round-1 reviews signed it with changes, which are in it.

### 3.1 Where the caller's `_meta` enters [INTERNAL plumbing, behaviour as stated]

- **What the gate sees:** the request's `_meta` as the SDK hands it to the handler (`ctx.mcpReq._meta`, `@modelcontextprotocol/server` 2.4.0, `dist/src-DdvbAHrR.mjs:6526`). The SDK has already lifted the envelope keys `protocolVersion`, `clientInfo`, `clientCapabilities` and `logLevel` (each under `io.modelcontextprotocol/`) out of it (`liftWireOnlyMaterial` and `RESERVED_ENVELOPE_META_KEYS`, `:6077-6082`, `:6100-6126`), and has validated the request against its wire schema (`:6863-6869`), so from the wire a `_meta` that isn't an object never reaches the gate. Every count below (`received`, `dropped`) is over the keys the gate sees (C21A-12). A `_meta` that isn't a plain object is treated as none.
- **The wire handler** passes it to `callTool` as a new internal option, `callerMeta`.
- **The internal operation ID is separate.** Today `callTool` reads `mcpack/operation-id` from `opts.meta` (`src/gate.ts:1280-1283`, `OPERATION_META_KEY` `:637`). It becomes its own internal option, `operationId?: string`, which only MCPack's code and tests set. Nothing read from `callerMeta` can set an operation ID, an idempotency key or an execution ID.
- **`call_tool`:** the outer request's `_meta` is the inner call's, judged by the resolved inner tool's rule.
- **The copy:** its own enumerable keys, in the parsed object's own-key order (integer-like keys first, ascending, then the rest as sent: how every JavaScript object, the SDK's included, orders them), into a null-prototype object. The raw scan has already refused duplicate keys, `__proto__`, `constructor`, `prototype`, lone surrogate escapes and depth over 64 in the whole message (stage 1).
- **The outgoing `_meta`** is built fresh, as a plain object: the caller keys that pass §3.2, then MCPack's own keys (`mcpack/idempotency-key`, `mcpack/execution-id`) last, so a caller key can never set one.

### 3.2 Which keys pass **[PUBLIC, STABLE]** behaviour

Each received key is judged once, in this order; the first rule that applies decides. Rule 11 then fits what is left.

| # | Rule | Enforce | Watch |
|---|---|---|---|
| 1 | **Count:** past the first 32 keys, in order (§3.1). `received` lists only those 32 | Dropped | Dropped |
| 2 | **Syntax:** not 1–64 bytes of ASCII `[A-Za-z0-9._/-]`. This removes every Unicode lookalike, zero-width and full-width form of a name below | Dropped | Dropped |
| 2a | **Value:** a value MCPack can't put in canonical JSON: a number that parsed to an infinity (`1e999`, which the raw scan doesn't refuse, `src/transport/raw-scan.ts:86-99`, and the canonicaliser does, `src/canonical.ts:305-307`), at any depth; or, from an in-process caller, a lone surrogate or a non-JSON value (C21A-15, G21A-13) | Dropped | Dropped |
| 3 | **MCPack's family:** the name, lowercased, starts with `mcpack`, or a dot-separated label of its prefix is `mcpack` (`io.mcpack/x`, `mcpack.dev/x`). The prefix is the part before the first `/`; a name with no `/` is all prefix | Stripped | Stripped |
| 4 | **MCP-reserved:** a label of the prefix, lowercased, is `mcp` or `modelcontextprotocol` (`io.modelcontextprotocol/*`, `mcp/*`, `api.mcp.example/*`). The SDK 2.4.0 packages use `io.modelcontextprotocol/` `protocolVersion`, `clientInfo`, `clientCapabilities`, `logLevel` (lifted before the gate, §3.1), `related-task`, `serverInfo`, `subscriptionId` and `skills`; each hop sets its own. Wider than the specification's reserved-prefix rule on purpose | Stripped | Stripped |
| 5 | **`progressToken`:** never forwarded as sent; the gate relays progress with its own token (§3.4). A string of 1–256 UTF-8 bytes, or a safe integer, that gets a relay slot is relayed and not counted as dropped; any other value, or one that gets no slot, isn't relayed and is counted | Relayed | Relayed |
| 6 | **`traceparent`:** version `00`: exactly `00-` + 32 lowercase hex digits, not all zero + `-` + 16 lowercase hex digits, not all zero + `-` + 2 lowercase hex digits (55 bytes). Versions `01` to `fe`: the same first 55 bytes, then nothing or `-` and more, at most 512 bytes (forward-compatible, as the Trace Context recommendation asks). `ff`, upper case, anything else: invalid | Forwarded when valid, as sent; else dropped | Forwarded as sent; `wouldDrop` when invalid |
| 7 | **`tracestate`:** a string of at most 512 bytes, at most 32 comma-separated members, each `key=value` by the Trace Context grammar (a key `[a-z][a-z0-9_*/-]{0,255}` or `[a-z0-9][a-z0-9_*/-]{0,240}@[a-z][a-z0-9_*/-]{0,13}`; a value of 1–256 printable ASCII characters other than `,` and `=`, not ending in a space), spaces and tabs allowed around commas, **no key twice** | Forwarded when valid, else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 8 | **`baggage`** (Q7: "baggage dropped") | **Dropped**, always; no allow-list can name it | Forwarded as sent; `wouldDrop` |
| 9 | **Any other key** (an extension) | Forwarded only when the resolved tool's rule lists it in `meta` and its value passes the key's format; else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 10 | **Trace dependency:** `tracestate` goes only with a forwarded `traceparent`, judged again after rule 11 | Dropped without it | Dropped without it |
| 11 | **Size, after classification:** the keys rules 5–10 would forward are added in order while the canonical JSON of the forwarded caller part stays within 8 KiB; one that would pass it is dropped (and then rule 10 again) | Dropped | Dropped |

- **No `_meta` key changes a decision in 21A:** the pipeline's rules read only arguments (v1 §3.1). `_meta` is in neither the argument hash, the hold's content hash, the hold dedupe key (`src/holds/admit.ts:419-420`) nor the reconcile comparison (`src/pipeline/reserve.ts:1096`). `docs/contracts.md` says so, and that a key which changes what a tool does belongs in its arguments. **Hook point (21B):** the forwarded values are outgoing values for cross-tool rules.
- **A deployment without a rulebook** has no allow-list: rules 6 and 7 are all that is forwarded in enforce.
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

- **When:** a dispatched live call, direct or through `call_tool`, whose request carries a relayable `progressToken` (rule 5), in either mode.
- **Its own token per call:** wrap and proxy mode pass `onprogress` to the inner client's `callTool`, whose SDK sends the inner request's message ID as the token (`@modelcontextprotocol/client` 2.4.0, `dist/src-CeKsbNLO.mjs:6188-6194`); the caller's token never reaches the upstream, and two callers on one upstream connection can't collide.
- **Scoped to the request:** each relay is a closure over that request's `ctx.mcpReq.notify` (`@modelcontextprotocol/server` 2.4.0, `dist/src-DdvbAHrR.mjs:6521-6540`) and the caller's token, unchanged in type and value (a string stays a string; 0 stays 0); no table maps tokens across requests, connections or copies.
- **The slot first, released on every exit before dispatch:** the call's relay slot (the limits below) is taken before its `authorized` record is built, so `meta.dropped` counts a token that got none (C21A-12). The relay's lifetime starts at dispatch, so a call that never gets there releases its slot on the way out (C21A-R2-13): a refusal at its commit (D9, `journal.superseded`, `journal.durable_timeout`, `record_too_large`; §2.7), an abort or cancellation before dispatch, a throw. Otherwise sixteen failed commits of one principal would leave it no slot. A test makes sixteen of a principal's calls fail at their commit under D9, clears D9, and its next call relays.
- **One active token per stdio connection:** a second live call with a token still relaying on that connection isn't relayed. Over HTTP each request has its own server instance (`src/serve.ts:2767-2768`) and its notifications go on its own response, so the rule has nothing to judge.
- **Lifetime:** from dispatch until the call settles (result, abort, the caller's cancellation, the connection's close); then the closure is released, queued sends discarded, later notifications dropped.
- **Bounds,** per copy: per notification, `progress` and `total` finite, at least 0, `progress` increasing, **`message` dropped in 2.0** (upstream text no screen has read) and the notification's `_meta` dropped; per call, 10 a second (a burst of 10), 1,000 in all, 32 queued (newer ones dropped); per principal (`quotaKey`) in this copy, 16 calls relaying at once (a seventeenth gets no slot) and 50 notifications a second; a failed send (a closed stream; a client that took a plain JSON response) dropped quietly.
- **A known limit:** a shared upstream sees every inner token on its connection, so a misbehaving one can send numbers for another of its calls; the relay carries numbers only, and the docs say to put upstreams of different trust behind different gates.
- **Not relayed:** runs on approval and re-dispatches (no live request, `src/types.ts:406-412`), held calls, check-backs, refusals. Build mode: `ctx.reportProgress` (§3.8). No evidence per notification.

### 3.5 Evidence: `CallerEvidenceRecord.meta` **[PUBLIC, STABLE]** (A-1)

```ts
/**
 * What a caller record says about the request's `_meta` (docs/contracts.md §4.5), as the evidence profile allows:
 * absent under 'minimal', and when the request had no `_meta` or an empty one.
 *
 * @since v2.0 (Phase 21)
 */
export interface MetaEvidence {
  /** The names received among the first 32 that pass docs/contracts.md §4.5's key syntax, sorted, at most 16. Emptied, never removed, to fit the record (`cut`). */
  readonly received: readonly string[];
  /** Received keys the gate didn't forward: past the count, invalid, stripped, not allowed, over the size, a progress token it couldn't relay, or on a decision that forwards nothing (a hold, a refusal). A relayed progress token isn't counted. */
  readonly dropped: number;
  /** Watch mode: names the gate forwarded that enforce mode would have dropped, sorted, at most 16. */
  readonly wouldDrop?: readonly string[];
  /** Keyed hash (content key, label `mcpack-meta-v1`) of the canonical JSON of the caller keys the gate forwarded; null when it forwarded none. */
  readonly hash: KeyedDigest | null;
  /** 'raw' profile only: the forwarded keys whose values are scalars, by name, as forwarded; never a credential-like name's. At most 768 bytes of JSON, in name order; the rest omitted, marked by `cut` (docs/contracts.md §4.5). */
  readonly values?: Readonly<Record<string, string | number | boolean | null>>;
  /** 'raw' profile only: the forwarded keys whose value is an object or an array, whose name looks like a credential, or whose scalar entry would pass 256 bytes: the gate's own TruncatedFact of the value's canonical JSON. At most 768 bytes of JSON, in name order; the rest omitted, marked by `cut` (docs/contracts.md §4.5). */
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

- **Caller values never sit where a gate tag sits:** `values` holds scalars only; anything else, and any value under a credential-like name (lowercased, containing `auth`, `token`, `secret`, `passw`, `cookie`, `credential`, `session`, `signature`, `apikey`, `api-key` or `api_key`), goes to `redacted` whole, as a `TruncatedFact` the gate made (`{ truncated: true, hash, bytes }`, the content key; v1 §9.1). A caller object shaped like one lands there as a hash of itself.
- **Where:** a live call's `authorized` record (direct, `call_tool`, watch); the `held` record (`hash` null, every key counted in `dropped`: nothing is forwarded, §3.6); a `denied` record from stage 2 on (`hash` null). **Never** on a raw-scan refusal, the gate's `tool.unknown` and `call_tool.shape` records (`src/gate.ts:1231-1233`, `:1298-1303`; G21A-13), `completed`, `uncertain`, a run's or re-dispatch's records, `plan`, `approval`, `dead_letter` or gate records. §5.3's size proof relies on this list.
- **Caps, each its own** (C21A-R2-11): `received` and `wouldDrop` 16 names each; `values` at most 768 bytes and `redacted` at most 768 bytes, each measured as its own JSON object, so `redacted` holds at most three tags under 64-byte names (a `TruncatedFact` is 182 bytes of JSON, 249 with its name); a scalar whose entry would be over 256 bytes goes to `redacted` as a tag. Each part is filled in sorted name order and stops at the first entry that would pass its limit, so what it keeps is a prefix of that order; anything omitted makes the record's `cut` include `'meta'`. At its caps `meta` is 3,911 bytes (§5.3's measurement: two lists of sixteen 64-byte names, 1,084 bytes each, a 150-byte `hash`, both parts full), within `metaEvidenceBytes: 4096`, a new `PERSISTED_LIMITS` key the writer checks as a guard. Round 1 bounded `values` and `redacted` together and said nothing of what to omit; 32 forwarded empty objects in a watch call would give 32 tags, about 8 KB.
- **Tag checks:** `evidenceTags` (`src/journal/chain.ts:262-285`) adds `meta.hash` and each `redacted` hash under the content key, nothing from `values` (R-19); a malformed gate tag is a writer bug, refused at commit (`src/journal/file-store.ts:1121`). Readers ignore the field until they use it.

### 3.6 Held calls never replay the caller's `_meta`

The sealed request holds the tool, the arguments, the principal and MCPack's own material, never `_meta`. A run on approval and a re-dispatch send only `mcpack/idempotency-key` and `mcpack/execution-id` (`src/backend.ts:589-605`): no caller key, no trace key, no progress relay. Unchanged from today, now stated.

### 3.7 The result's `_meta` **[PUBLIC, STABLE]** behaviour (A-15)

- **What passes back:** the upstream's (or handler's) result `_meta`, in both modes, minus:
  - keys that fail §3.2's syntax, so a lookalike of a removed key can't pass;
  - MCPack's family (rule 3);
  - MCP-reserved keys (rule 4): the upstream hop's own `io.modelcontextprotocol/serverInfo`, `related-task` and the rest; the SDK sets the outer hop's own. Q7 named only MCPack's keys and host-action keys, so this is A-15;
  - **host-action keys:** a key whose last `/`-separated segment, lowercased, is `www_authenticate` or `www-authenticate`, a bare `www_authenticate` included. Some hosts start an authorization flow on `mcp/www_authenticate` (which rule 4 also removes). The list is [DOCUMENTED] and only grows.
- **Where in the result:** the result's own `_meta`, each content part's `_meta`, and each embedded resource's `_meta` (`part.resource._meta`). `structuredContent` is the tool's data and is untouched.
- **Where in the code** (G21A-9): in `toBackend` (`src/gate.ts:1042-1052`), which every backend call passes (`backend.call`, `:1047`; from the live dispatch, `:1105`, and the run on approval, `:1144`), so a call dispatched without a settler (a deployment without evidence, `src/pipeline/stages.ts:586-588`) is filtered too; then again **at delivery** of a kept result (a reconcile's, a held call's sealed result for its check-back), so a result kept before Phase 21, unfiltered, is filtered when returned. In all three modes. **Hook point (21B):** the response hook's projection and the fingerprints read the filtered result.
- **Provenance first.** Whether a result is MCPack's own no-answer failure (`isNoAnswer`, `src/backend.ts:247-273`) is read from the original object before it is filtered, since the mark is kept by object identity; a result with nothing to remove is returned as the same object. A tool's text that looks like a gate failure is still the tool's answer.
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
- **`params.arguments`:** `JSON.stringify` equal, key order included, absence included (the ledger records `arguments ?? null`, `:112`; §2.4), when the request carries no reserved argument (`plan_handle`, `hold_id`), which the gate removes. The SDK on each side parses what it receives, so the comparison is of parsed JSON: `-0` and `0`, integers past 2^53, integer-like keys (ordered first on both sides) and escape spelling come out the same.
- **`params._meta`:** equal **after removing**, on both sides, `progressToken` (the gate relays with its own, §3.4), the keys rules 1–4 drop or strip (2a included), the keys rules 10 and 11 drop (the trace dependency and the 8 KiB fit), and the SDK's own per-request envelope keys (`io.modelcontextprotocol/*`, which each hop's SDK sets, apart from any a caller sent, which rule 4 strips).
- **Not covered:** the JSON-RPC `id`, whitespace and the wire's escape spelling, the transport's framing, and anything the upstream's SDK adds.

**The tests,** kept apart from the verdict tests (SC1):
- **WT-bytes (the example):** the agent script runs twice against the counting upstream, directly and through a watch gate (proxy, stdio), every request carrying an extension key, a valid `traceparent` and `tracestate`, and `baggage`, each value unique to its request (so a key the SDK also sets is told apart by value); one request also carries reserved keys (`mcpack/execution-id`, `io.modelcontextprotocol/related-task`), one 40 keys, one a `1e999` extension value, one no `arguments`. The ledgers match line by line in the scope above; the reserved, many-key and infinite-value requests show the documented difference only.
- **WT-ordered:** arguments whose canonical order differs from the order sent (nesting, integer-like keys, a target `onVariant: 'forward'` would canonicalise): equal in watch, canonical in enforce, so the test tells the paths apart.
- **WT-seeded:** 10,000 seeded calls (`seeded()`, `src/conformance/seeded.ts:33`) through wrap and build mode into an echo upstream and handler (key orders, nesting, text outside the BMP, large integers, `_meta`), compared in the same scope with and without the gate.

### 3.10 Tests (MT)

| ID | Asserts |
|---|---|
| MT-1 | Every rule of §3.2 in both modes: each lookalike class (confusables, zero-width, full-width `／`, `MCPack/`, `io.mcpack/`, `mcpack.dev/`, `mcpack-idempotency-key`, no `/`), every SDK 2.4.0 reserved key, rule 2a with a nested infinite number; the 32-key cut, counted after the envelope lift; a `_meta` that isn't an object |
| MT-2 | An agent's `mcpack/operation-id`, `idempotency-key` and `execution-id` reach no upstream, set no context field, start no reconcile (RA-11 unchanged) |
| MT-3 | `traceparent` and `tracestate`: valid `00`; `01` with a suffix; upper-case hex; all-zero IDs; `ff`; 54 and 56 bytes; 33 members; a repeated member; 513 bytes; a state whose parent the size fit dropped |
| MT-4 | The allow-list: each format rule passing and failing; each malformed rule a startup error (`baggage` and the trace keys refused); `chars` linear on 1,024 bytes; no `meta`, same policy hash |
| MT-5 | The relay: two callers with one token on one proxy upstream each get only their own progress; type and value kept (string, 0); a 257-byte token and a non-integer not relayed and counted; a seventeenth call of one principal gets no slot and its record counts the token; one token per stdio connection; independent HTTP requests relayed; dropped after settlement, abort and cancellation with sends queued; the per-call, per-principal and queue limits with a slow consumer; none for a run or a held call; `message` dropped; a slot released after a refusal at the commit, an abort before dispatch and a throw, and sixteen D9 refusals of one principal leaving its next call a slot |
| MT-6 | Per profile, enforced at commit; `values` scalars only, objects and credential-like names in `redacted`; a value shaped like a `TruncatedFact` commits and verifies; `evidenceTags` covers `meta.hash` and `redacted`; no `meta` on any record §3.5 excludes; `values` and `redacted` at their own caps, filled in name order, 32 forwarded objects keeping three tags with `cut: ['meta']`, a 300-byte scalar going to `redacted` |
| MT-7 | Result `_meta`: each removed class in the result's, a part's and an embedded resource's `_meta`; a bare `www_authenticate`; a deployment without evidence, a run, kept and check-back results (one kept before the change) all filtered; nothing to remove returns the same object; a tool text equal to a gate failure's is the tool's; three modes |
| MT-8 | A run's upstream request has only MCPack's two keys |
| MT-9 | Both protocol eras over stdio, and HTTP; direct and `call_tool` |
| MT-10 | `ctx.meta` deep and frozen; `ctx.reportProgress` inert after settlement or abort |

The board's live test of this design, after the phases: §7.2.

---

## 4. Two sources holding for different approver roles (A-21; A-18 moved to 2.1)

**Today** stage 7 keeps the first holder's decision (`held ??= decision`, `src/pipeline/stages.ts:770`); hold admission takes its role, else the rule's (`src/holds/admit.ts:395-397`), stores its rule IDs as `holdRules` (`:423`), and stores the rule's `alsoApprovedBy` whatever the role (`:512`), which the approver check accepts beside the role (`src/approvals/queue.ts:261`). The run's re-check (FU-13) compares the first holder's rules and role only (`src/approvals/run.ts:378-393`). A plan's engine hold is ignored when the caps already hold (`!held`, `src/plans/plan-store.ts:772-778`).

**In 2.0** [PUBLIC, STABLE behaviour; the rule IDs DOCUMENTED]:
- **Each holding engine's role** is its `hold.approverRole`, else the tool rule's, as today.
- **At hold admission** (stage 8), before anything is stored: a holder with no role where the rule names none is refused `hold.no_approver` (today the first holder only, `admit.ts:397`); two holders whose roles differ are refused **`hold.approvers_incompatible`** (new; `denied`: "two engines would hold the call for different approver roles; MCPack 2.0 asks one"; `rulesFired` that rule, then every engine's hits in firing order; `argHash` the content hash, §5.1); **the same role from every holder** gives one hold and one approval. **Its rules:** the `held` record's `rulesFired` is the union of every holder's rule IDs, in firing order without repeats, so a second holder's reasons are part of what the approver answered (G21A-8, C21A-9); **a union of more than 16 is refused `hold.too_many_rules`** (A-29; G21A-R2-5): two engines can fire 16 each (`src/engine/risk-engine.ts:264-269`, `src/engine/rule-engine.ts:77`), and the record builder would cut the list at 16 without saying so (`src/state/records.ts:99-100`).
- **Alternates only under the rule's own role** (N6): the hold keeps the rule's `alsoApprovedBy` only when its role is the rule's `hold.approverRole`; an engine-chosen role approves alone.
- **Each holder's rules, compared on their own** (C21A-R2-3). A union can't tell holders apart, and rule IDs need be unique only within one tool's rulebook entry (`src/rulebook/validate.ts:582-584`), never across the rulebook and an engine: when the rulebook holds on `A` and the engine's reasons change from `B` to `A` and `B`, both unions are `{A, B}` and the engine's new reason passes FU-13 unseen. So the stored hold keeps, in place of `holdRules`, **`holdRulesDigest`**: the digest, in the active hash method, of the canonical JSON of one member per engine that ran at stage 7, `"rules"` for the built-in rule engine and `"engine"` for `config.riskEngine`, each the sorted, distinct IDs it held for, **`[]` when it ran and didn't hold**. One digest is 103 bytes, where 32 worst-escaped IDs took 12,365 and kept the stored hold from fitting (§5.3, HS). Compaction tags it as it tags `statementDigest` (`src/journal/compaction.ts:338`), so a later change of hash method reads it by the method it names.
- **At the re-check** (`run.ts:362-394`; FU-13 today at `:386-393`), on every engine's fresh output: differing holder roles end the hold `rules.other_hold`; when any engine holds, the digest of the fresh per-engine sets, computed the same way in the method the stored digest names, must equal `holdRulesDigest`, and the role the stored one, else `rules.other_hold`; so an engine that didn't hold at admission and holds now, an engine whose reasons changed, and a removed or added engine all end the hold. When no engine holds, the run goes on, as today (the rules relaxed). Nothing runs on `rules.other_hold`.
- **Plans** (C21A-9): when the caps hold a plan and the engine holds it naming role X, it is held once only when the caps' approver roles are exactly `[X]`; otherwise refused **`plan.approvers_incompatible`** (new; a `plan` record with outcome `deny`, the engine's rule IDs kept). An engine hold naming no role defers to the caps' roles; without a caps hold, today's rule stands (`plan-store.ts:774-777`). The caps' own roles across several tools (`:651-653`) are unchanged in 2.0.
- **Records are versioned** (C21A-R2-3): call holds, plan holds and plans written by 21A are `v: 2` (today all `v: 1`: `CallHoldRecord`, `src/holds/hold-store.ts:288-289`; `PlanRecord` and `PlanHoldRecord`, `src/plans/plan-store.ts:114-115`, `:153-154`). A `v: 2` call hold has `holdRulesDigest` and an `alsoApprovedBy` already filtered by the rule above; a `v: 2` plan or plan hold was judged with the engine's hold counted beside the caps' (above), where a `v: 1` one may have dropped it (`!held`, `src/plans/plan-store.ts:772-778`).
- **Holds and plans written before 21A are ended at the first 21A start** (A-26; C21A-R2-3). `main` is unreleased, so these exist only in development journals, and a `v: 1` record can't say how many engines held it, whether its alternates applied to an engine's role, or whether a plan's engine obligation was counted. After its writer record is committed (§1.5 step 4), before serving, a 21A copy scans `hold/` and `plan/` and, one compare-and-set batch per record: a `v: 1` call hold `pending` or `approved` expires as the sweep expires one (`expireParts`, `src/holds/hold-store.ts:1028-1045`: its `expired` record, its sealed request deleted, a `hold.expired` event) with the rule **`hold.legacy`** in place of `hold.expired`; a `v: 1` plan hold `pending` expires the same way with **`plan.legacy`**; a `v: 1` plan `pending` or `approved` is closed with a `plan` record (outcome `deny`, rule `plan.legacy`, its plan ID). Holds already `executing` or `uncertain` are left to settle, since a run may have happened; other statuses are final. A pre-21A copy can't write after a 21A writer record (B-21A-5), so nothing older follows the pass; every 21A copy runs it, and the compare-and-set makes it happen once. Both rule IDs are [DOCUMENTED]. A pre-21A plan the pass missed would still be refused at use (`plan.legacy`, hint `expired`, beside `plan.watch_only` in the plan check, §2.3).
- **Any `v: 1` call hold read after the pass** grants its rule's alternates only under the rule's own role: rule AR's roles (`src/approvals/queue.ts:257-264`, today `[approverRole, ...alsoApprovedBy]` at `:261`), which decide who may decide a pending hold and who may see one at all (rule AR rule 3, `src/approvals/rule-ar.ts:18-22`), include `alsoApprovedBy` only when `approverRole` is the tool rule's `hold.approverRole`. So a `v: 1` hold still pending for any reason can't be approved by an alternate for an engine's role, and an executing or uncertain one isn't shown to one. Its run, if one ever reaches FU-13, ends `rules.other_hold`, as having no digest. (Dead-letter actions take the tool's dead-letter roles, `src/approvals/dead-letter.ts:398-428`, not these.)
- **In watch:** a call is `wouldBe` deny `'hold'`, `hold.approvers_incompatible` first (§2.1); a plan `wouldBe` deny `'plan_engine'` (§2.3).
- **2.1** adds required approvals per obligation (the combined draft's A-6 and A-18, with both round-3 reviews' findings); `HoldStatement`, `HoldView` and the hold events change only then, by optional fields.
- **Tests (AP):** same role (held, `rulesFired` the union, one approval runs it); different roles (refused, the record's rules and `argHash`); no role anywhere (`hold.no_approver`); a union of 17 refused `hold.too_many_rules`, 16 held; after approval, the second engine's role changed, or its rules (`rules.other_hold`, nothing runs); **the colliding IDs:** the rulebook holds on `A`, the engine's reasons change from `B` to `A` and `B` (`rules.other_hold`); an engine that allowed at admission and holds at the run (`rules.other_hold`); the configured engine removed from the configuration (`rules.other_hold`); nothing holding at the run (it runs); an engine-chosen role refusing the rule's alternate, the rule's own role accepting it; **the legacy pass:** a `v: 1` pending hold expired with `hold.legacy`, its event and record, a `v: 1` plan closed and a plan hold expired with `plan.legacy`, an executing `v: 1` hold left alone, two copies starting at once ending each record once; a `v: 1` hold's alternates refused for an engine's role; a plan held by caps for R and by the engine for X (refused) or R (held once); watch; a single engine's path as today.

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

- **Two hashes in the reserve path, named apart:** for a run, `reserve` keeps the operation's argument hash (`opArgHash`), which the operation record stores, the reconcile compares (`reserve.ts:1096`) and the sealed result binds (`sealAd('result', opKey, argHash)`, `:518`, `:527`), and writes `evidenceArgHash`, the hold's content hash through `fittingArgHash`, into the `authorized` record only. Its settlement records go through `evidenceFor`, as today.
- **`fittingArgHash` is given the method:** today it tests the prefix `hmac-sha384:<key ID>:` (`hold-store.ts:227-229`); the key ring has no method field (`LoadedKeyRing`, `src/keys/provider.ts:137-142`; `keyedDigest` takes the algorithm from its caller, `src/crypto/digest.ts:49-55`), so the caller passes the active hash setting's algorithm, and the prefix is `hmac-<alg>:<key ID>:`.
- **So** `HoldStatement.contentHash === held.argHash ===` the run's `authorized.argHash` `===` its `completed.argHash`, under one content key; the example's auditor asserts it (today its check leaves the run out, `examples/e2e/run.ts:679`).
- **Across a content-key switch** (only dead letters outlive one, v1 §10), a re-dispatch's records carry `null` where the hash was made under the earlier key, and link by `holdId`. A cross-key test covers a re-dispatch before and after the switch and a late result after it.
- **v1 §9.1's table** "What `argHash` covers" is rewritten (a direct call's argument hash; a held call's content hash on every record; the plan form), its "two values" paragraph goes, and the `CallerEvidenceRecord.argHash` comment (`src/contracts.ts:416`) names the forms. **No migration:** nothing is released, and `mcpack journal verify` reads no `argHash` value.

### 5.2 Scores in records (not covered, item 3) **[PUBLIC, STABLE]**

- **On `authorized` (a direct call, through stage 9 or the unreserved path; a watch call), `held`, and a `denied` record refused at stage 7:** `scores` is the merge of the stage-7 engines' scores, **by maximum per name, the first 16 names in sorted order** (v1 §3.3 rule 6's order). Today no record carries scores: stage 7 keeps rule IDs only (`src/pipeline/stages.ts:768`), and the `held` record writes `engine` but no `scores` (`src/holds/admit.ts:558-572`). The built-in rule engine returns none (`src/engine/rule-engine.ts:76`).
- **Not on** a run's or re-dispatch's records (their decision is the approval; the hold's scores are on its `held` record), nor on settlement records. **Hook point (21B):** the response hook's scores on `completed`, and their merge with the call's.
- **Absent when empty.** Never on a refusal before stage 7.
- **Values:** any finite number, as v1 accepts from an engine today (`src/engine/risk-engine.ts:222-226`); 21B's rule refusing negative scores is the response hook's.

### 5.3 Fitting records into 16 KiB **[PUBLIC, STABLE]** behaviour (A-23, A-29; G-R3-M2, C-R3-2, G21A-10, C21A-10, C21A-14; round 2: C21A-R2-8, C21A-R2-9, C21A-R2-11, G21A-R2-5, G21A-R2-6)

**Measured as committed:** the UTF-8 of `JSON.stringify([key, value])`, escaping included (`recordBytesOf`, `src/state/records.ts:157-159`; the writer's `recordBytes`, `src/journal/file-store.ts:646-648`, `:1089-1090`), with the builder's chain placeholders (`src/state/records.ts:79`), after the commit's `upstream` stamp and evidence profile (`mapEvidence`, `:215`; `withEvidenceProfile`, `src/evidence/profile.ts:100-109`), which the fitting code applies itself before measuring. **The limit is 16,384 bytes, inclusive** (`PERSISTED_LIMITS.recordBytes`): 16,384 is written, 16,385 isn't; no headroom.

**Each record is sized by the fields it carries** beyond the common and caller fields (`principalKey`, `role`, the tool, `argHash`, `outcome`, `planId`, `holdId`, `policyHash`, `facts`, `upstream`). No builder sets `delegation` (the type allows it, `src/contracts.ts:415`), so none is budgeted.

| Record | Carries | Bounded by |
|---|---|---|
| A direct call's `authorized` (enforce) | one MCPack rule or none, `scores`, `meta`, `args` under `raw` | Measured at its decision; steps 1–5 |
| A watch call's `authorized` | up to 16 would-be rules, `scores`, `meta` with `wouldDrop`, `wouldBe`, `cumulativeSkipped`, `args` | Steps 1–7; its core always fits (W) |
| `held` | every holder's rules (at most 16 in all, A-29), `scores`, `meta` (`hash` null), `engine`, `args` | Measured at admission; steps 1–5 |
| `denied` | the refusing rule and the hits beside it, `scores` (stage 7), `meta`, `args` | Steps 1–7; its core always fits (D) |
| A run's or re-dispatch's `authorized` | `['hold.run']`, `approval`, `args`; no `scores`, `meta` or `engine` (`src/pipeline/reserve.ts:1018-1034`) | Proven at admission (R) |
| `approval` | its rule, `approval`, the hold's facts; no `args` (`src/approvals/queue.ts:283-310`) | Its fields (A) |
| `completed`, `uncertain`, `expired` | one or two rules, the facts, `toolError` on `completed` (`evidenceFor`, `src/holds/hold-store.ts:820-845`; `reserve.ts:905-909`) | Its fields (S) |
| `dead_letter`, accepted or refused | its rules, the operator's `approval` (`evidenceOf`, `src/approvals/dead-letter.ts:601-614`), an accepted override's reason | Its fields (L), once `executionId` is bounded |
| An approved or held plan's `plan` record | the plan's fields; `wouldBe` and `cumulativeSkipped` in watch | Measured; **never cut;** refused `record_too_large` in both modes (`src/plans/plan-store.ts:823-826`) |
| A refused plan's record; an unused burst's alert | the plan's fields and the rule | Fitted without `args`, with `cut: ['args']` (`:711-713`, `:819-822`; the admission refusal at `:926`, written whole today whatever its size, fitted the same) |

**Bounded at their source** (G21A-10, C21A-10, C21A-R2-9): `config.riskEngine.name` and `version`, 1–64 UTF-8 bytes without a lone surrogate, else a startup error, **read once at startup and frozen:** today `readRiskEngine` checks only that they are strings (`src/serve.ts:1179-1195`), and every decision reads them from the engine object again (`sanitise`, `src/engine/risk-engine.ts:286`), so a getter could put a name the checks never saw into a `held` record (`src/holds/admit.ts:570`). From 21A the frozen copy is what decisions, records and the fingerprint use. A dead-letter action's `executionId`, 1–64 bytes of `[A-Za-z0-9_-]` (MCPack mints `exe_` and 22 base64url characters, `src/approvals/run.ts:318`), else the action's shape error (HTTP 400) before anything is read or recorded (today any string, `src/approvals/dead-letter.ts:330`, which a refused action writes into its record, `:601-635`).

**Escaping at the fields' real bounds:** a rule ID, score name, engine name or version: 1–64 UTF-8 bytes (`idOk`, `src/engine/risk-engine.ts:141-151`; score names at `:222`), a C0 control character 6 JSON bytes (`\u0001`), so 386 with quotes; a role: 64 bytes of any characters (`refuseBadRoleName`, `src/roles.ts:243-253`), 386; a tool in clear: 128 bytes (`toolRefOf`, `src/state/records.ts:69-77`), 770, a longer one its keyed hash; `facts`: 1,024 bytes of JSON (`bytesOf`, `src/holds/admit.ts:138`); an override's reason: 500 characters, display-escaped (`src/approvals/dead-letter.ts:345-348`; `escapeForDisplay`, `src/display.ts:38-40`), up to 10 JSON bytes each (`\\u{e01ef}`); an attestation: 4,096 base64url bytes (`src/contracts.ts:334`); `meta` names and execution IDs: ASCII; a score value: up to 25 bytes (`-0.0000012345678901234567`); a keyed digest: 141 bytes (`hmac-sha384` with a 32-character key ID, 2.0's only method, `src/serve.ts:1791`; a later method re-runs these vectors); a tenant: 289 bytes (`PERSISTED_LIMITS.tenantBytes`, `src/identity/limits.ts:253`), 1,736 at worst escaping.

**The fitting order, stopping at the first step after which the record fits** (C21A-10): 1. `meta.values` and `meta.redacted` (`raw` only); 2. `meta.wouldDrop` (watch only); 3. `meta.received`, emptied to `[]` (the field is required); 4. `scores` past the first 4 names in sorted order; 5. the rest of `scores`; 6. `args` (a `denied` or watch `authorized` record only); 7. `rulesFired` past its first 4 (the same two only). The step for the response hook's fields on `completed` is 21B's (§0.5). Each measurement includes the `cut` marker the step adds (`,"cut":["meta"]` is 15 bytes; all four values 44).

**Never cut:** the record's own fields, `wouldBe`, `cumulativeSkipped`, `toolError`, `meta.dropped`, `meta.hash`, `facts`, and **the deciding rules:** before step 7, `rulesFired` puts the rule that decided first (the refusing stage's rule, the winning engine's first critical hit, `hold.approvers_incompatible`, `hold.too_many_rules`), then the other critical hits in firing order, then the rest; step 7 keeps the first 4 of that order (v1 §3.3 rule 6 already orders one engine's hits critical first). **Past 16 rules** (two engines' hits on a `denied` or a watch `authorized` record) the builder keeps the first 16 of that order and, from 21A, sets `cut: ['rulesFired']`, where today it cuts without a mark (`buildCallerEvidence`, `src/state/records.ts:99-100`); a `held` record can't get there (A-29).

**Enforce `authorized` and `held`:** steps 1–5 only, so an audited call keeps its arguments and its deciding rules, or doesn't run: still too large, it is refused `record_too_large` at its decision, as today (`src/evidence/profile.ts:26-31`; `src/holds/admit.ts:590`), and its `denied` record is written, fitted.

**Watch's `'record'` prediction** (C21A-R2-8, G21A-R2-6). Made only for a call no earlier stage would refuse or hold (§2.1: enforce would never have built the record otherwise), and only on **the record enforce would write**, built from enforce's own fields: its rule (`quota.reserved` for a rulebook tool, whose `authorized` record also names the plan, `src/pipeline/reserve.ts:999-1016`; none for a tool without an entry, which takes the unreserved path, `:902-913`, `:940`), its arguments as enforce parses them, its `meta` as enforce judges the keys (no `wouldDrop`; `hash`, `values` and `redacted` over enforce's forwarded set), the scores, and **no watch-only field** (`wouldBe`, `cumulativeSkipped`: 135 bytes at their largest, measured). Steps 1–5 failing to fit it give `wouldBe: { outcome: 'deny', stage: 'record' }`. The watch record (its own fields: arguments as sent, every watch field) is then fitted by steps 1–7 and the call forwarded. A watch copy makes stage 8's size checks the same way, on the hold enforce would make, without sealing or storing (§2.1).

**The `cut` field** [PUBLIC, STABLE] (A-23):

```ts
// CallerEvidenceRecord gains:
  /**
   * The fields this record lost to a byte limit, sorted: the record's (docs/contracts.md §2.4) or `meta`'s own
   * (docs/contracts.md §4.5). 'args', 'meta' (any of its names or values), 'rulesFired' (past the first 4 to fit the
   * record, or past 16), 'scores' (some or all). Absent when nothing was cut. An open set: readers ignore a value they
   * don't know.
   *
   * @since v2.0 (Phase 21)
   */
  readonly cut?: readonly ('args' | 'meta' | 'rulesFired' | 'scores' | (string & {}))[];
```

Today's silent cuts set `cut` from 21A: `['args']` on a `denied` record re-committed without its arguments (`commitDenied`, `src/state/records.ts:194-203`), a refused plan's record and an unused burst's alert (`src/plans/plan-store.ts:711-713`, `:819-822`); `['rulesFired']` on a record whose rules the builder cut at 16.

**Hold limits** (A-29) **[PUBLIC, STABLE behaviour; the texts DOCUMENTED]**:
1. **At most 16 rule IDs across every holder** (G21A-R2-5): §4's union past 16 is refused `hold.too_many_rules` (new; a `denied` record, that rule first, the content hash as `argHash`) before anything is sealed or stored. In watch, `wouldBe` deny `'hold'`.
2. **The stored hold keeps a digest of the holders' rules,** not their IDs (§4, `holdRulesDigest`). The IDs are on the `held` record.
3. **A hold's principal is at most 2,048 bytes of JSON** (`PERSISTED_LIMITS.heldPrincipalBytes`, new), else `hold.request_too_large`, with its fact, before sealing. The sealed request holds the whole principal beside the tool and arguments (`StoredRequest`, `src/holds/hold-store.ts:346-366`; built at `src/holds/admit.ts:464-478`), and the identity limits admit a principal of 48,671 bytes of JSON in ASCII and 266,751 at worst escaping (vector P), where the sealed request's record can hold 12,107 bytes of plaintext in all. Today the sealed request's own check (`admit.ts:528-531`) is the only bound, refusing `record_too_large` when principal and arguments together pass it, so whether a call can be held depends on who sends it. From 21A the bound is one an operator can read, and every call within the held-request bound can be held for any principal within the cap; a hold whose principal is over 2,048 bytes is refused even with small arguments, which today might be admitted (B-21A-28).
4. **Each held tool's largest stored hold is checked at startup.** For every tool whose rule can hold (a `hold` in its rule; every tool when a risk engine is configured), `worstHold` (`src/holds/admit.ts:237-262`) with 21A's stored fields: the tool's own name; the longest configured role's JSON as `callerRole`, `approverRole` and `decided.approverRole`; the rule's alternates; `facts` at 1,024 bytes; the principal-derived fields at the identity limits (in `callerKeys`, `src/holds/hold-store.ts:187-200`: `client`, nine `alone` and eight hop digests with their `subjectOnly`; a 289-byte tenant). A tool whose largest stored hold is over 16,384 bytes refuses startup [DOCUMENTED]: `MCPack: config.rulebook.tools["<tool>"]: a hold of this tool might not fit the journal's record limit (<n> bytes at its largest); shorten its role names or list fewer alsoApprovedBy roles.` At admission `worstHold` then never refuses; it stays as a guard. With every role a worst-escaped 64-byte name and the tool 128 control characters, up to 4 alternates fit (HS).

**At hold admission** (replacing `worstAuthorized`'s budget, `src/holds/admit.ts:197-230`, which counts 16 rule IDs, 16 scores, an engine and delegation hops no run's `authorized` record carries, and with real escaping would refuse every hold, C-R3-2), a call hold is admitted only when, in this order:
1. its holders' union is at most 16 rules (A-29);
2. its tool and arguments are within the held-request bound, as today (`admit.ts:399-402`), and its principal within 2,048 bytes (A-29);
3. its sealed request fits, as today (`admit.ts:528-531`); within those two bounds it always does (P), so the check stays as a guard;
4. its `held` record fits, measured as built and fitted by steps 1–5; else it is refused `record_too_large`;
5. its run's `authorized` record fits at its largest: the tool, the arguments under `raw`, the facts, `['hold.run']`, the hold's ID, the longest configured `upstream`, and the largest `ApprovalEvidence` (`'redispatch'` with both execution IDs, the configured role with the longest JSON form as the approver's, two digests, a 4,096-byte attestation). Within the held-request bound it always does (R); it stays as a guard against a later change;
6. its stored hold fits at its largest: proven at startup (limit 4), so a guard.
- **The binding limit** is measured by the RC tests through sealing and the real admission; the "about 7,302 bytes of arguments" in `docs/contracts.md:231-234` predates this proof and is rewritten from them.
- **The other records of a held call** (`approval`, `completed`, `uncertain`, `expired`, `dead_letter`) carry only its tool, digests and facts, so the vectors bound them, each pinned by a test, so a change that grows one fails before an admitted hold's later record can become unwritable. A plan hold proves its records as today (`plan-store.ts:808-826`), its sealed request included (`:885-893`).

**Vectors** [the method and figures are for the board; the RC tests are the proof]. Measured with the real builders, compiled from the code at `bf1f21e`: `buildCallerEvidence`, `recordBytesOf` and `evidenceKey` (`src/state/records.ts:92-102`, `:140-159`), `canonicalise` for the held-request bound, and the seal's own length (`aes256gcm:<key ID>:` and the base64url of nonce, ciphertext and tag, `src/crypto/seal.ts:257-262`: ciphertext as long as plaintext). 21A's new fields (`scores` on `held`, `meta`, `wouldBe`, `cumulativeSkipped`, `cut`, `holdRulesDigest`) are added as their layouts say. Worst escaping in every free-text field: rule IDs, score names, the role and engine strings 64 control characters (386 bytes of JSON each), the tool 128 (770), score values 25 bytes, `facts` 1,024 bytes, a 64-character `upstream`, 141-byte keyed digests. Round 1's H2 kept the tool, the role and the engine strings ASCII (its 16,446 bytes are reproduced exactly that way) and left out the `cut` marker; these replace its figures.

| # | Record | Bytes | Result |
|---|---|---|---|
| R1 | A run's `authorized`, `raw`, arguments at the held-request bound, tool `x`, the largest approval (a re-dispatch's two 64-byte execution IDs, a worst-escaped approver role, a 4,096-byte attestation) | 15,940 | fits |
| R2 | The same with a tool of 128 control characters (the tool and the arguments share the bound) | 15,940 | fits |
| R3 | A run's `authorized`, `facts`, that tool | 8,527 | fits |
| A | `approval`, a 4,096-byte attestation, worst escaping | 8,812 | fits |
| L | `dead_letter` of an accepted override: 500 characters each escaped to 10 bytes, a 256-byte proof reference, an attestation. A refused action's record carries a subset (no reason), its execution ID now at most 64 bytes | 14,528 | fits |
| S | `completed` (with `toolError`), `uncertain`, `expired`, two worst-escaped rules | 4,139; 4,122; 4,117 | fit |
| H1 | `held`, `facts`, ASCII: 16 rule IDs and 16 score names of 64 bytes, role and engine strings of 64, a 128-byte tool, `meta` with 16 names | 6,246 | fits |
| H2 | `held`, `facts`, worst escaping everywhere, 16 rules (split any way between two holders), 16 scores, `meta` with 16 names | 18,046; 16,990 after step 3, with the `cut` marker; 12,063 after step 4 | fits, `cut: ['meta', 'scores']`, 4 scores kept |
| H3 | `held`, `raw` at the held-request bound, ASCII throughout, tool `x` | 14,299 | fits |
| H4 | `held`, `raw` at the held-request bound, worst escaping everywhere else | 25,459; 17,813 after steps 1–5 | refused `record_too_large`: fails closed, nothing held. Its line: arguments of at most 6,743 bytes of JSON (6,763 of canonical tool and arguments) |
| H5 | `held`, `raw` at the bound, ASCII rule IDs, worst escaping everywhere else | 20,359; 19,303 after step 3; 14,376 after step 4 | fits, `cut: ['meta', 'scores']`, 4 scores kept |
| P | The sealed request: a 16,384-byte record with its 154-byte key (`hold-request/` and a keyed digest) and a 32-character key ID | 12,107 bytes of plaintext at most; at the held-request bound with tool `x` and a worst-escaped role, 9,197 without the principal, so 2,912 for it; a principal at the identity limits (`src/identity/limits.ts:126-283`: 2,048-byte issuer and keys, 8 hops, 4,096 bytes of scopes, 64 claims of 256-byte names and values): 48,671 (ASCII), 266,751 (worst escaping); a plain one (64-byte issuer, subject and keys, 8 scopes): 634 | the 2,048-byte cap fits with 864 to spare |
| HS | The stored hold at its largest (`worstHold`, `v: 2`): worst-escaped roles, a 128-control-character tool, a worst-escaped 289-byte tenant, eight delegation hops (`callerKeys` 4,409 bytes), eight executions (3,601) | 14,837 with no alternates; 15,223, 15,610, 15,997 and 16,384 with 1 to 4 worst-escaped alternates; 16,771 with 5 | fits up to 4 (16,384 is written); 5 refuses startup for that tool. For reference, `v: 1` with its IDs: 20,899 with 16 worst-escaped IDs (6,173 bytes of them), 27,091 with 32 |
| E | A direct enforce `authorized`, `facts`, `quota.reserved`, 16 worst-escaped scores, `meta` | 11,206 | fits |
| W | A watch `authorized`, `facts`, 16 worst-escaped rules and scores, full `meta`, `wouldBe`, all four `cumulativeSkipped` values | 18,557; 16,415 after step 3; 11,488 after step 4 | fits, `cut: ['meta', 'scores']` |
| W-raw | The same, `raw`, a 12,000-byte argument | 29,806; 21,074 after step 5; 9,065 after step 6 | fits, `cut: ['args', 'meta', 'scores']` |
| D | A `denied` record's core: 4 worst-escaped rules, `meta` names emptied, all four `cut` values | 4,963 | fits: a `denied` record is always written |
| M | `meta` at its caps under `raw`: 16 + 16 names, `dropped`, `hash`, `values` and `redacted` full | 3,911 | within `metaEvidenceBytes` (4,096) |

- **So a legal held call fits:** with its tool and arguments within the held-request bound, its principal within 2,048 bytes and at most 16 rules, a hold whose `held` record fits after steps 1–5 is admitted with every later record (P, R, A, L, S; HS by the startup check). Escape-heavy names cost the `held` record its `meta` names and its scores past 4 (H2, H5), never the hold; only `raw` arguments past H4's line with worst-escaped names are refused, at admission, before anything is stored.

**Tests (RC):** for the records that can reach the limit (an enforce or watch `authorized`, `held`, `denied`, a `plan` record), records at 16,383, 16,384 and 16,385 bytes as the writer measures them, built with legal escaped fields, the profile and stamp applied: 16,384 written, 16,385 refused or cut as the table says, fitting stopping at the first step that fits, `cut` exact, its marker counted; an enforce `raw` call one byte over refused, its `args` in no record; a watch call one byte over the fit of enforce's own record carrying `wouldBe` `'record'`, and one whose watch-only fields alone would push it over carrying none; an oversized refused plan (an admission refusal included) still recorded with `cut: ['args']`; every vector rebuilt through the real admission and sealing, two holders and the largest principal the cap allows included; a held call at H4's line admitted through the real `admitHold` with all its later records written; a principal of 2,049 bytes refused `hold.request_too_large`; 17 rules refused `hold.too_many_rules`; HS's tool with 4 alternates starting, with 5 refused at startup; a decisive critical hit fired fifth, kept; 17 rules on a `denied` record cut to 16 with `cut: ['rulesFired']`; a risk engine whose `name` getter changes after startup leaving every record with the frozen name; `meta` at its caps and 32 forwarded objects (three tags kept, in name order, `cut: ['meta']`). Records that can't reach the limit (settlements, `approval`, `dead_letter`) are pinned at their attainable maxima (S, A, L; C21A-14).

### 5.4 The `toolError` flag (v1 §0.4 item 5; carry 4): built here, settled in 21B

**Decision: built in 21A, with the records.** Why:
- It reads nothing the response hook makes: it is set from the settlement's own result (`isError`) and MCPack's no-answer provenance (`isNoAnswer`, by object identity, `src/backend.ts:247-273`), both at hand where `completed` is written today.
- 21A already changes every settlement path's record for exact fitting (§5.3), so the flag lands in the same plans and tests, once.
- Watch's trail is 21A's: a forwarded call whose tool failed is visible on its `completed` record.
- **The cost:** v1 §9.3 says "Phase 21 adds it together with the response hook's fields, so `completed` changes once". With the split, `completed` changes twice on unreleased `main` (this flag in 21A, the hook's fields in 21B). Nothing is released, and readers ignore fields they don't know (v1 §0.2), so no reader breaks; §9.3's sentence is rewritten. The flag stays marked [PROVISIONAL] until 21B's freeze settles it (§0.1).

**The shape, v1 §9.3's, unchanged:** `toolError?: true` on `completed` records only, when **the tool's own result** had `isError: true`:
- the reserved settlement (`src/pipeline/reserve.ts:841-855`): `completed` with `allow` for a tool with side effects, with `deny` (`quota.failed`) for one without;
- a direct call's late completion (`quota.completed_late`, `:821-836`), when the late result was an error (G21A-11);
- the unreserved path (`:916-918`), every watch call included;
- a run on approval of a `sideEffects: 'none'` tool that failed (`hold.failed`; `src/approvals/run.ts:472-487`);
- v1 §6.3 (b)'s after-settled `completed` records of a run, when the result was an error.

**By origin, not by text:** a failure MCPack made itself (`isNoAnswer`) never sets it, whatever its text; a build-mode handler's own throw and an upstream's `isError` result do, being the tool's answer (v1 §6.3). Never `false`; never on `uncertain` (the rule `hold.tool_error` says it there). **Analytics:** a `completed` record with outcome `allow` is a `call` event whatever `toolError` says, as v1.1 and Phase 19 decided (`src/evidence/analytics-view.ts:18-21`), late tool errors included; documented in `docs/analytics.md` (not covered, item 7).

### 5.5 New and changed rule IDs **[DOCUMENTED]** (carry 6)

| ID | Phases | Meaning |
|---|---|---|
| `hold.approvers_incompatible` | `denied` | New. Two engines would hold the call for different approver roles; MCPack 2.0 asks one (§4) |
| `plan.approvers_incompatible` | `plan` (deny) | New. The caps and the engine would hold the plan for different approver roles (§4) |
| `plan.watch_only` | `denied`; `completed`, `dead_letter` (deny) | New. An enforce copy refused a plan declared in watch mode (a run on approval or a retry included; §2.3) |
| `hold.too_many_rules` | `denied` | New. The holders' rules together are more than 16 (§4, §5.3) |
| `hold.legacy` | `expired` | New. A call hold written before 21A, ended at the first 21A start (§4, A-26) |
| `plan.legacy` | `expired`, `plan` (deny); `denied` | New. A plan or plan hold written before 21A, ended at the first 21A start; a call naming such a plan (§4, A-26) |
| `evidence.buffer_full`, `journal.disk_low`, `journal.failed` | `denied`; `plan` (deny) | Existing; now also on a refusal at the commit of a call's `authorized` record, a plan or a call hold when D9 began after the question, in place of `quota.store_refused`, `plan.store_refused` and `hold.store_refused`, in both modes; and on `declare_intent` under D9 (§2.3, §2.7) |
| `journal.durable_timeout` | `denied`; `plan` (deny) | Existing; now also on a plan or a call hold whose commit timed out, in place of `plan.store_refused` and `hold.store_refused` (§2.7) |
| `journal.superseded` | `denied`; `plan` (deny) | Existing; now also on a batch queued before its copy learnt of a newer generation, in either form of its writer record (§1.7), and on a plan or call hold refused for it (§2.7) |

- **No `watch.*` ID** (Q6). `response` and `watch` stay reserved (`src/contracts.ts:105`); 21B adds `flow` and `session`.
- `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` gain each change in the plan that first writes it.

---

## 6. Appendix B additions: breaking changes on unreleased `main` in 21A

For Phase 22's migration guide, after B-20-1 to B-20-21 (`ADR-004-v1-HISTORY.md`, Appendix B). They replace the combined draft's B-21-1 to B-21-27 and `cd8b3ec`'s list; 21B numbers its own. None affects 1.1.x users beyond the CHANGELOG's "Upgrade notes (2.0.0 in progress)". The 21A plan outline assigns each to a plan.

| # | Change | Who notices | From |
|---|---|---|---|
| B-21A-1 | **A gated deployment runs in watch mode unless `config.enforce` is given; with it, the check must pass or startup is refused** (§0.3): every same-user run is watch (laptops, the example, CI, tests through the public API; MCPack's own tests reach enforce through the seam) | Every deployment that enforced as the agent's user | B-21-1, changed (S1) |
| B-21A-2 | **`config.mode` is removed,** refused with a fixed text (A-25) | Configurations and tests that set `mode` | New (S1) |
| B-21A-3 | **`config.enforce` is needed to enforce:** `launcher` (`wrapper` required, `env` exact) and the declaration | Deployments meant to enforce | B-21-2, changed |
| B-21A-4 | **The developer approver refuses an enforce start** | stdio deployments with `config.developerApprover` | B-21-3, changed (S1) |
| B-21A-5 | **The writer record gains `enforcement`,** and `mode` is `'enforce'` or `'watch'`; a 21A journal can't be opened by earlier `main` code | Older `main` builds | B-21-4, changed |
| B-21A-6 | **`fingerprint: 2`:** the mode, `config.enforce`, the secret files' names and paths; a development deployment from Phase 20's `main` needs a new generation | Development deployments | B-21-5, changed |
| B-21A-7 | **The check runs before a proxy upstream starts, a wrapped server connects, or a key or secret file is read;** build and wrap check unknown keys before the backend | Tests that relied on the old order | New |
| B-21A-8 | **Caller `_meta` reaches upstreams** (RA-11 reversed), and progress is relayed with MCPack's own token | Upstreams that assumed none; the example's ledger in watch | B-21-7 |
| B-21A-9 | **Result `_meta` is filtered on every path** (MCPack's family, MCP-reserved and host-action keys) | Clients reading an upstream's `io.modelcontextprotocol/*` or `mcp/*` result keys | B-21-8 |
| B-21A-10 | **A run's `authorized` record carries the hold's content hash** as `argHash` | Readers comparing it with a direct call's | B-21-9 |
| B-21A-11 | **Two sources holding for different roles are refused** (`hold.approvers_incompatible`, `plan.approvers_incompatible`); FU-13 compares each holder's rules on their own, an engine newly holding included; alternates approve only under the rule's own role | Deployments with a rulebook and an engine that both hold; users of alternates for an engine-chosen role | Replaces B-21-10, B-21-23 |
| B-21A-12 | **A D9 refusal at a commit records its cause's rule:** a call's `authorized` commit (counted in `refusedD9`; it was `quota.store_refused`), a plan's (it was `plan.store_refused`) and a call hold's (it was `hold.store_refused`); `declare_intent` asks D9 first and takes no token when refused; a superseded run on approval answers `journal_unavailable` (it was an exception, HTTP 503 `unavailable`) | Operators counting the `store_refused` rules; callers of `handle.approvals` | B-21-13, widened |
| B-21A-13 | **In watch, the listener never listens, `whenActive()` rejects, and `decide` and `act` answer `'watch_mode'`** (HTTP 409, `{"ok":false,"reason":"watch_mode"}`) | Scripts awaiting a listener; exhaustive switches over `ApprovalRefusal` | B-21-14 |
| B-21A-14 | **`MCPackMetrics` gains required members** (`copy.mode`, `copy.enforcement`, `decisions` and `plans` `wouldDeny` and `wouldHold`) **and loses `evidence.unrecorded`** | Code that builds or reads `MCPackMetrics` (fixtures) | B-21-16, changed |
| B-21A-15 | **The static principal over HTTP is refused in every mode** | Deployments that planned it for watch | B-21-18 |
| B-21A-16 | **An enforce copy refuses the approver socket's temporary-directory fallback** | Long `journal.dir` paths | B-21-20 |
| B-21A-17 | **D9 refuses in watch; its internal watch branch and the `gap` cause `'unrecorded'` are gone** (a journal holding one, which only the test seam wrote, no longer opens) | Tests using `evidenceIo.watch` | New (S2) |
| B-21A-18 | **A `plan` record whose engine denied keeps the engine's rule IDs** | Readers expecting one rule | B-21-21 |
| B-21A-19 | **The launch chain must be root's, and a proxy upstream's credentials come from `secretFiles`:** a unit its own user owns, a user-level service manager, Homebrew's Node, links out of a code tree, code on Windows storage under WSL, an untrusted upstream executable or code, or a code-loading Node flag refuses an enforce start | User-level services; Homebrew Node; pnpm with store hard links; proxies passing credentials by environment | B-21-24, widened |
| B-21A-20 | **A superseded copy's queued batch is refused** `journal.superseded` (the fence); it was written. A copy is superseded by a newer generation in either form of its writer record, a compaction's `mcpack/writers` included | Tests relying on the overlap | New |
| B-21A-21 | **Hold admission sizes later records by their own fields:** some calls `worstAuthorized` refused are held, some with escape-heavy roles `worstHold` admitted are refused; fitted records say `cut` (refused plans and alerts included) | Long delegation chains; evidence readers | New |
| B-21A-22 | **The example runs in watch mode** and says so; its ledger check changes there; its watch run doesn't await a listener | Readers of the walkthrough | B-21-15 |
| B-21A-23 | **`config.riskEngine.name` and `version` are 1–64 bytes; a dead-letter action's `executionId` is 1–64 bytes of `[A-Za-z0-9_-]`** | Long engine names; other execution IDs | New |
| B-21A-24 | **A watch call forwards its arguments as sent,** an omitted `arguments` kept omitted (wrap, proxy) | Upstreams relying on canonical arguments or `{}` in watch | New |
| B-21A-25 | **An enforce proxy deployment needs a verifiable launch:** `config.enforce.upstreamCode`, and a Node or native upstream inside it (relative entry points resolved, library folders walked); interpreters such as Python, shells, `npx` and container runtimes are refused in enforce mode | Proxies of non-Node upstreams that meant to enforce | New (round 2) |
| B-21A-26 | **Node's options come from an allow-list,** for the gate's own `command` and a Node upstream's | Gates or upstreams started with other Node options | New (round 2) |
| B-21A-27 | **`PATH` and `HOME` are launch-sensitive:** no grant may keep them, no `secretFiles` entry may name them, and `upstreams[].env` may name only `HOME` of the list | Grants with `env_keep += "PATH"` or `"HOME"`; proxies listing launch-sensitive names | New (round 2) |
| B-21A-28 | **Hold limits:** at most 16 rule IDs across holders (`hold.too_many_rules`); a hold's principal at most 2,048 bytes of JSON (`hold.request_too_large`), where a larger one with small arguments could be held before; a held tool whose largest stored hold can't fit refuses startup; the stored hold keeps a digest of its holders' rules (`v: 2`) | Deployments with large principals, long role names or many alternates, and two engines firing many rules | New (round 2) |
| B-21A-29 | **Holds and plans written before 21A are ended at the first 21A start** (`hold.legacy`, `plan.legacy`) | Development journals with pending holds or live plans | New (round 2) |
| B-21A-30 | **The fingerprint covers each secret file's content, the sink's name and directory, the checkpoint store's location and the effective D9 limits:** copies of one generation must agree; a rotated upstream credential needs a new generation | Operators rotating credentials in place; copies configured differently | New (round 2) |
| B-21A-31 | **Old-key admission records:** compaction drops one the carried list doesn't name or that is no longer live; rate debt is carried; `declare_intent` counts carried counters after a content-key switch | Journals compacted after a key switch (today's snapshot refuses such a record's tag) | New (round 2) |
| B-21A-32 | **The configuration's nested values are read once, at startup** (deep snapshot) | Configurations with getters or proxies in nested values | New (round 2) |

**Additive, not breaking:** `config.enforce`, `upstreams[].secretFiles`, the rulebook's `meta`; `EnforceConfig`, `WouldBeStage`, `MetaEvidence`, `MetaKeyRule`, `MCPackHandlerContext.meta` and `reportProgress`; `wouldBe`, `cumulativeSkipped`, `toolError`, `meta`, `cut` (including `meta`'s own caps and `rulesFired` past 16), and `scores` on §5.2's records; §5.5's rule IDs; the check ID `upstream`; `mcpack enforce check` with `--gate-user` and `--policy-root`, and `journal verify`'s `writer:` lines; `PERSISTED_LIMITS.metaEvidenceBytes` and `heldPrincipalBytes`, `META_LIMITS`; the reading of a timed-out `authorized` record beside its `denied` record (§2.7).

---

## 7. The tests 21A ships

### 7.1 The test families

| Family | What | Section |
|---|---|---|
| EN, LA, MODE, T-J | The check (the `upstream` check, link components and absent policy files included), the launcher and `secretFiles`, the mode across copies and the startup order (the fence across a compaction, mismatched copies, the deep snapshot), the ADR-001 tests, the CI job (real `sudo` and `doas` on isolated inputs for a named gate user, the deliberate difference asserted apart) and the board's runs, each reaching enforce | §1.11 |
| WT | WT-bytes, WT-ordered, WT-seeded (§3.9). **WT-verdicts:** a scripted call per stage enforce would refuse (`'arguments'`, `'clock'`, `'plan'` with would-be held and denied plans, `'rolling_cap'`, `'rules'`, `'engine'`, `'hold'`, `'record'`) forwarded with its `wouldBe`, rules and `cumulativeSkipped`; an engine branching on `mode`; every **Refused** row of §2.1 refused; zero calls blocked on risk over the script and 10,000 seeded calls; arguments as sent, omission kept; plans by §2.3's table, watch's admission records carried and compacted as enforce's; §2.9 over an enforce generation's state; §2.6's duties, listener and `'watch_mode'` answer; `plan.watch_only` dispatching nothing on a direct call, a run and a reconcile retry; stage 8's size checks (`hold.too_many_rules`, the principal cap, the sealed request, the `held` record) predicted without sealing or storing; `'record'` predicted on enforce's own record only, never after an earlier would-be | §2, §3.9 |
| D9 | Each row and column of §2.7's table in both modes (a call, a plan, a call hold, a run on approval): at most one dispatch, none without its durable `authorized` record, the cause captured, `refusedD9` counted for calls; `declare_intent` under D9 taking no token; a late `authorized` after a timeout with zero deliveries | §2.7 |
| MT | `_meta`, the relay slot released before dispatch, `meta`'s own caps | §3.4, §3.5, §3.10 |
| AP | Two sources holding for different roles, each holder's rules in FU-13 (colliding IDs, an engine newly holding), the 16-rule cap, alternates, the legacy pass | §4 |
| RC | Fitting at the limit for the records that reach it; the vectors through the real admission and sealing; `cut`, its marker counted; the hold limits and the startup check of the stored hold; watch's prediction on enforce's own record; the source bounds and the frozen engine identity; admission records through refusal, switch, compaction and reopen (§2.3); `argHash` (cross-key, `fittingArgHash` per hash setting, the auditor's run check); merged scores; `toolError` on its five paths, never on `uncertain` | §2.3, §5 |
| Latency | A quick cell in the `_meta` and records plans | §8 N9 |

The MRTR and MCP-tasks checks run at 21A's start and close (D-21-23).

### 7.2 The live test after the phases: what 21A leaves (Q7; `STATE.md`, "LIVE TEST AFTER THE PHASES")

- **When:** once the 2.0 phases are finished, before the release, separate from Q14's acceptance (§1.11), which gates `sameUserCheckReady`. 21A leaves the `_meta` part's runbook (`docs/live-test.md`, the steps and what to capture) and its test servers in `test/harness/`, with self-checks, as Phases 18 and 19 did; 21B adds the cross-agent part.
- **Each check is paired with a gate-off control:** the same client and request, straight to the same test upstream.
- **The `_meta` design** with real clients (Claude Code, Claude Desktop and at least one other), through a proxy gate, in enforce (a separate gate user) and in watch:
  1. a long call's progress shows in the client;
  2. a `traceparent` the client sends arrives at the upstream;
  3. an extension key is dropped in enforce unless allow-listed, and passes and is recorded (`wouldDrop`) in watch;
  4. an agent's `mcpack/…` and `io.modelcontextprotocol/…` keys never arrive; the test upstream logs every `_meta` key with its value, and the agent's values are unique per request, so the client SDK's own envelope keys are told apart from the agent's (C21A-12);
  5. a result carrying `mcp/www_authenticate` arrives without it, shown by the client-side harness's log against the control;
  6. a held call's run carries none of the caller's keys.
- **The record:** client versions, each step's result, the control's, and the evidence records produced. A failure goes to the board before the release.

---

## 8. Open items for the board

Items keep the combined draft's numbers where they stay in 21A; new items are N1 onward. **(decided)** means the CTO decided on the reviews and only the board's OK is asked. Items changed after round 2 say **R2**; the CTO decided each on the round-2 findings (§13). Withdrawn since `cd8b3ec`: 3 (one mode per generation: S1; the fence is N12), 26 (`require`: S1), 29 (unrecorded watch dispatches: S2), N2 (A-22), N3 (the waits), N7 (watch admission across a switch: handled as enforce's, §2.3).

**Changed after round 1:**
1. **The launch chain and its credentials** (§1.2, §1.3; A-10) **(decided; R2).** **Recommendation:** the reference launcher replaces the environment and execs Node, holding no secret; `launcher.wrapper` required; Node's options from an allow-list, for the gate and a Node upstream; a proxy upstream's credentials read by the gate with the key file's descriptor checks (`upstreams[].secretFiles`, new public API) and given to the upstream only; in enforce mode a proxy deployment's launch verifiable (`config.enforce.upstreamCode` required; a Node or a native form; every code operand resolved against the actual working directory and root's, never the private set; the upstream's library folders walked; other loaders refused); `PATH` and `HOME` launch-sensitive, so no grant keeps them and no secret sets them; Node and the code root-owned (on macOS from the official archive); links only within the trusted roots, judged by owner and parent; both sets on Linux storage under WSL. The upstream still gets its credentials before the pins and the generation are checked (declined; N18).
2. **The gate's own privileges** (§1.4). **Recommendation:** fail on an administrator or container-runtime group (`id -Gn`, and group ID 0 among the numeric IDs), on any effective, permitted or ambient capability, and when any of them can't be read.
4. **Privilege rules** (§1.4) **(decided; R2).** **Recommendation:** `""` and no `SETENV` for `sudo`, bare `args` and no `keepenv` or `setenv` for `doas`; every applicable `Defaults`, `runas_default` included; `env_keep` fails for a launch-sensitive name (`PATH` and `HOME` included) or a glob matching one; later exceptions not modelled (a superseded grant fails); a non-`files` `sudoers` source `unreadable`; a missing policy file absent, not `unreadable`; an administrator's `ALL` or root `declared`; grants judged for a named gate user (`--gate-user`); verdicts checked against real `sudo` and `doas` in CI on isolated inputs, the deliberate difference (vector 24) asserted apart.
6. **Result `_meta`** (§3.7; A-15). **Recommendation:** filter the result's, parts' and embedded resources' `_meta`, MCP-reserved keys included, in `toBackend` (every path) and again at delivery.
9. **Approvals in a watch copy** (§2.6; A-14) **(decided).** **Recommendation:** `'watch_mode'`, answered with the API's ordinary refusal body at HTTP 409.
13. **Skipped cumulative checks** (§2.2). **Recommendation:** the open `cumulativeSkipped` field, also on a watch `plan` record (`plan_admission`).
17. **Fitting records** (§5.3; A-23, A-29) **(decided; R2).** **Recommendation:** exact measurement after the profile and stamp, 16,384 inclusive; each record sized by its own fields at real escaping, the `cut` marker counted; fitting stops at the first fit; enforce `authorized` and `held` lose only `meta` details and scores; admitted plans never cut, refused plans and alerts fitted with `cut`; engine names and execution IDs bounded at their source, the engine's identity frozen at startup; where a field can't fit, a lower cap instead of a claim: 16 rules per hold, a 2,048-byte principal per hold, a digest of the holders' rules in the stored hold, each held tool's largest stored hold proven at startup; `meta`'s parts each capped; the vectors, rebuilt with the real builders, as tests through real admission and sealing.
19. **Plans in watch** (§2.3; A-28) **(R2).** **Recommendation:** watch's admission over its own records only, marked as skipped for enforce's; the would-be disposition stored and read by later watch calls; `plan.watch_only` in enforce only; one liveness rule for admission records in the switch and compaction, rate debt included, and carried counters counted by plan admission, in both modes.
- **N1. `toolError` in 21A** (§5.4). **Recommendation:** build it here, a direct call's late completion included; settle its mark in 21B's freeze.
- **N4. The `cut` field** (§5.3) **(R2).** **Recommendation:** add it, today's silent `args` cuts included, `rulesFired` past 16 and `meta`'s own caps marked too; `meta.received` emptied, never removed.
- **N6. A rule's alternates under an engine's role** (§4) **(decided; both reviews; R2).** **Recommendation:** store `alsoApprovedBy` only when the hold's role is the rule's own; a `v: 1` hold read after the legacy pass grants them under the same condition.
- **N8. Hold admission's stateless checks in watch** (§2.1) **(R2).** **Recommendation:** `hold.no_approver`, `hold.approvers_incompatible`, `hold.too_many_rules`, `hold.request_too_large` (the principal cap included), `hold.facts_unshowable`, and the sealed request's and the `held` record's sizes as `wouldBe` deny `'hold'`, computed without sealing; the stored hold proven at startup; the rest `wouldBe` hold.

**Unchanged from `cd8b3ec`; both reviews recommended adopting:** 5 (progress `message` dropped in 2.0, revisited after the live test); 7 (`ctx.meta` a deep frozen copy, `ctx.reportProgress` a no-op once settled); 8 (the watch listener resolves and never listens, `whenActive()` rejects at once); 12 (`mcpack enforce check` as a dry run listing every unverified item; from round 2 it names the gate user it judges, `--gate-user`); 15 (call-side scores merged by maximum per name, the first 16 names sorted); 18 (rules 1, 2, 2a, 10 and 11 in watch too, the byte-identity claim scoped to match); 20 (`ancestor_user` walks the whole tree, its limits stated); 23 (static over HTTP refused in every mode); 25 (approvals from another machine through a TLS proxy to the Unix socket); N5 (`toolsCannotActAsGateUser`); N9 (quick latency cells, one judged run at 21B's close unless a 21A cell is within 20% of a limit); N10 (`SUITE_VERSION` 1 through 21A).

**New:**
- **N11. A deployment without a rulebook or risk engine** (§0.3) **(board choice).** Its modes block the same and differ only in what is forwarded: in watch, arguments as sent and every caller `_meta` key not always stripped; in enforce, canonical arguments and valid trace keys only. **(a), recommended, and both round-2 reviews agree:** the same rule as every deployment: watch unless it gives `config.enforce`; no mode line, no check. It keeps no journal (D-19-04), so D9 and the generation fence don't apply to it in either mode (`records`, `src/pipeline/reserve.ts:940`). **(b):** it always forwards as enforce does, without the check, reporting `copy.mode: 'enforce'` with `checked: false`: one more rule, and an "enforce" label no check backs.
- **N12. The generation fence** (§1.7, §2.7; A-9) **(decided; R2).** **Recommendation:** keep it, safe across compaction: supersession on either form of a writer record, checked after every catch-up; queued ordinary batches fenced under the lock; every committer (calls, plans, holds, runs on approval) mapping the fence and D9's causes; so a change of mode applies to every call authorised after the newer generation's writer record (B-21A-20).
- **N13. The board's runs reach enforce** (§1.11) **(decided).** **Recommendation:** each run must end with a copy serving in enforce mode.
- **N14. No handler timeout in watch** (§1.7) **(decided).** **Recommendation:** document it: watch forwards as a gate-off run does, so a superseded watch copy exits when its calls settle; enforce's timeouts would change results.

**New after round 2** (each **(decided)**):
- **N15. Holds and plans from before 21A** (§4; A-26). **Recommendation:** end every `v: 1` pending or approved call hold (`hold.legacy`) and every `v: 1` live plan and pending plan hold (`plan.legacy`) at the first 21A start, each with its evidence record; version 21A's records `v: 2`; compare each holder's rule set through one digest.
- **N16. What copies must agree on** (§1.7; A-27). **Recommendation:** the fingerprint covers each secret file's content (a keyed digest), the sink's name and directory, the checkpoint store's location and the effective D9 limits. The cost: rotating an upstream credential is a new generation, and an adapter's `name` must name its destination.
- **N17. The hold limits** (§5.3; A-29). **Recommendation:** 16 rules per hold, a 2,048-byte principal per hold (measured: 2,912 bytes fit beside a call at the held-request bound), and each held tool's largest stored hold proven at startup (up to 4 worst-escaped alternates fit).
- **N18. Credentials before the pins** (§1.3, "Declined"). **Recommendation:** accept the order: the upstream must run to answer `tools/list`, in enforce mode its launch is verified and root-controlled before it starts, listing tools acts on nothing, and a copy that fails the pins or the generation check stops it before serving; watch rehearsals use separate accounts and credentials (docs).
- **N19. Node's options by allow-list** (§1.2). **Recommendation:** one allow-list for the gate's own `command` and a Node upstream's, replacing round 1's deny list, which missed `--test`, `--run`, `--openssl-config` and the snapshot options.
- **N20. A timed-out authorisation** (§2.7). **Recommendation:** document an `authorized` record as permission, paired with a `denied` record by `decisionId` when its commit timed out; nothing is dispatched without a commit that resolved `ok`.

**Combined items not in 21A:** 10, 11, 14, 16, 21, 22, 24, 28, 30 go to 21B; 27 (required approvals) to 2.1, with §4 as 2.0's behaviour.

**For the board's attention** (changing something signed): RA-11 reversed (A-1); `config.mode` removed (A-25); a writer-record field and watch's admission keys (A-8, A-16); watch needs a journal (A-7); Q1's fallback gone (S1); Q4's and Q11's D9 wording changed (S2); Phase 19's switch and compaction rules for admission records (A-28); Phase 18's hold and plan records versioned, and pre-21A ones ended (A-26); new hold limits (A-29); more in the fingerprint (A-27).

---

## 9. What the board signs in 21A-01

1. **The separate-OS-user check** (§1): `config.enforce` and the five-statement declaration; the launch chain, `upstreams[].secretFiles`, the verifiable proxy launch (`upstreamCode` required, the `upstream` check), the Node option allow-list and the reference launcher; what macOS and package-manager installs need; the checks, statuses (`unreadable` only for `sudo` and `ancestor_user`; absent files absent) and vectors; the startup order, the deep snapshot, and the declined holding back of credentials (N18); the lines, the metric and the writer record's field; the fingerprint (secret files, the sink, the checkpoint location and D9 limits included) and the generation fence across compaction; the CLI with `--gate-user` and `--policy-root`; the approval channel; the seams; the tests, the CI job and the evidence that unlocks `sameUserCheckReady`. With **amendments A-8, A-9, A-10, A-25 and A-27**, and the board's own S1.
2. **Watch mode** (§2): what still blocks, `wouldBe` and `cumulativeSkipped`, plans, quotas, duties and approvals, D9 in both modes at every committer, an `authorized` record as permission, admission and its records' liveness. With **amendments A-5, A-7, A-13, A-14, A-16 and A-28**, and the board's own S2.
3. **`_meta`** (§3), with **amendments A-1 and A-15**.
4. **Two sources holding for different approver roles** (§4): each holder's rules compared on their own, versioned records, the legacy pass. With **amendments A-21 and A-26**, and multi-step approvals moved to 2.1.
5. **Records** (§5): `argHash`, scores, exact fitting with `cut`, the rebuilt vectors, the hold limits, `toolError` built here, rule IDs. With **amendments A-17 (21A's part), A-23 and A-29**.
6. **Appendix B** (§6), **the tests** (§7), **the open items** (§8), N11 among them, and **the review responses** (§12, §13), the declined part of C21A-R2-2 among them.

*Format: 21A-01 records the sign-off by changing this file's status to SIGNED OFF with the date and any changes, as 20-01 did.*

---

## 10. Not verified here

- **WSL interop:** whether a Windows-side process can start a process in the distribution as a chosen user without a password (§1.11 item 3). Verified here: this machine's kernel release (`6.6.87.2-…-WSL2`), `/proc/version` naming `microsoft` and `WSL`, the `WSLInterop-late` entry and `/run/WSL`; not that every WSL2 release has these marks.
- **The reference launcher under real `sudo` and `doas`:** the pattern was run directly here (§1.3; `sudo` 1.9.15p5 installed, not run; no `doas`). The CI job and the board's runs test it for real.
- **macOS:** the `svuid` keyword, `/bin/ls -lde`'s ACL output and right names, `/usr/bin/id -Gn` with directory services, `sudoers` there, a launchd property list's ownership rule, CI user creation (`sysadminctl`), Homebrew's prefix owners, the Node archive's layout, a resolved `process.execPath`. Verified on this Linux machine: `/etc/sudoers` 0440 root, `/usr/bin/id`, and the `CapPrm:` and `CapAmb:` fields.
- **systemd's `LoadCredential=`** against the key file's checks; outside the contract until then.
- **Package managers:** pnpm's `--package-import-method=copy` keeping every link inside, and Yarn Plug'n'Play's loader in `execArgv`.
- **`sudo` and `doas` semantics** the vectors rest on (`""`, `SETENV`, bare `args`, `keepenv`, `setenv`, a rule with no target, `runas_default`, `env_keep` globs, last-match order, command-scoped `Defaults`, locale `env_keep`), and `doas -C <file>` with a command reporting the invoking user's verdict: from the reviews and the manual pages they cite; the CI job checks both tools.
- **Linux ACLs:** a mode with no group bits masking every named entry is the POSIX rule, not tested here.
- **The host-action key** `mcp/www_authenticate`: its meaning is the reviews', not the SDK 2.4.0's or the specification's; §3.7 removes it either way. **Trace Context's** forward-compatibility rule and the specification's reserved-prefix wording weren't re-read.
- **SDK 2.5.0:** the facts here are 2.4.0's; the envelope lift, `onprogress` and `ctx.mcpReq.notify` are rechecked when the `_meta` plan starts.
- **The record vectors** (§5.3) were measured here with the real builders and `recordBytesOf`, compiled from the code at `bf1f21e` into a scratch directory (no file in the repository changed), and the sealed request's size with the seal's own length formula rather than a sealing call. 21A's new fields are layouts, not code yet; the RC tests rebuild every vector through the real admission and sealing. The worst principal was built at the identity limits as `src/identity/limits.ts` states them (scopes filled to 4,096 bytes, 64 claims), not taken from a real identity provider; neither was the 634-byte plain principal, so whether 2,048 bytes suits every provider's tokens is unmeasured.
- **Node's option names** on the allow-list and in the examples (`--test`, `--run`, `--openssl-config`, `--snapshot-blob`, `--experimental-sea-config`, `--max-semi-space-size`, `--stack-size`) were checked on the Node here (24.13), not on 22.13; the allow-list plan checks them on the floor.
- **The native form's tests:** reading an ELF or Mach-O header to tell a native executable from a script, and the interpreter list's completeness, are design, not tried.
- **Links on macOS:** whether a symbolic link's own mode bits matter to anything there (Linux ignores them; `lchmod` exists on macOS). §1.4 ignores them on both; a link's owner and parent decide.
- **`sudo` with a missing `@include` file,** and `sudo -l -U` against a temporary `/etc/sudoers`: from the manual pages, not run; the reader fails closed on the former, and the CI job's isolated inputs test the latter.
- **The legacy pass** (§4) against a development journal written by `main` before 21A: specified from the record types, not run.
- **Costs not measured:** 21A's per-call work (N9); the check at startup (a walk of up to 100,000 entries, in watch mode too, for the report); the legacy pass's scan of `hold/` and `plan/`; and the deep snapshot.
- **A transient system service** on the CI runner for T-J4 (iii): a spike in the CI plan.

---

## 11. Carried from the combined draft

**The third review round** (`G-R3-` the first review's, `C-R3-` the second's, as in the combined draft's §18):
- **Fixed here:** G-R3-B2 and C-R3-4 (the launcher and its credential: §1.3's launcher and `secretFiles`; WSL storage for both sets; the grant in the CI job and the board's runs); G-R3-M2 (each record sized by its own fields, §3.5, §5.3); C-R3-2 (fields at their real escaping, the run's `authorized` proven by its fields, `worstHold` with the stored fields, §5.3).
- **Dissolved by S1 or S2:** G-R3-B1 (nothing is pinned, the journal opens after the policy hash, §1.5); G-R3-M3 and C-R3-1 (no hand-over; the fence orders every new call after the newer writer record, §1.7); C-R3-8's gap part (no watch `gap` record, §2.7).
- **Moved to 21B:** G-R3-M1, C-R3-3 (watch's admission records are carried as enforce's, §2.3), C-R3-5, C-R3-7, C-R3-8's loss state, C-R3-9, C-R3-10, C-R3-11, C-R3-12. **To 2.1:** G-R3-B3, C-R3-6 (with §4 and N6 in 2.0). **Done:** both reviews' scope rows (the split, §0.1).

**Earlier rounds:** every row of the combined draft's §18 whose subject is in 21A is carried in the section its subject belongs to: the grant and effective grants (G-B2, C-2: §1.2, §1.4); `_meta` (G-B3, C-8, G-M4, C-9, G-m3: §3); the approver socket and channel (G-M1, C-7, C-R2-8: §1.9); T-J5, `O_NOFOLLOW`, the saved ID, path components, ACLs, the code tree, NSS groups, WSL (G-M2, G-n1, C-3, C-R2-3, G-R2-M2: §1.3, §1.4); watch's early stops, plans, stages, `'watch_mode'`, `'rolling_cap'` (G-M5, G-M6, C-15, G-M8, G-R2-m2, C-13, C-R2-5: §2); `argHash` and the writer record's old form (G-m2, G-m4, C-R2-12, C-14: §5.1, §1.6); fitting (C-12, G-R2-M4, C-R2-9: §5.3); named tests and the rest of C-17 (G-m1, C-18, C-17: §7, §0.4, §6); `env_keep` of locale names (G-R2-n1: vector 11). **Dissolved by S1:** G-B6, C-1, G-R2-M3, C-R2-1 (no fallback, no pin). The other rows are 21B's or 2.1's, as the combined draft's §18 lists.

**Found in writing these drafts, named by neither review** (each checked in the code): no evidence record carries `delegation`, which `worstAuthorized` budgets (`src/holds/admit.ts:205`), and a run's `authorized` record carries no scores, no engine and one rule (`src/pipeline/reserve.ts:1018-1034`); a proxy upstream runs as the gate's user (`src/proxy.ts:241-256`; N5); shells export `PWD`, `OLDPWD` and `SHLVL` (§1.3); a superseded copy's queued batch is written after the newer writer record (`src/journal/writer.ts:528-535`; the fence); the role rules already take the mode (`src/roles.ts:16-19`); plans bind to the policy hash, not the mode (`src/plans/plan-store.ts:554`), and the reconcile checks a plan inline (`src/pipeline/reserve.ts:1120-1125`); the SDK lifts four envelope keys before the handler (§3.1). **In round 2's revision:** round 1's deny list of Node options missed `--test`, `--run`, `--openssl-config` and the snapshot options (§1.2); a hold's sealed request carries the whole principal and had no bound on it but the record limit (§5.3); round 1's H2 kept its tool, role and engine strings ASCII (§5.3).

---

## 12. Review response (21A round 1)

Two independent reviews of `cd8b3ec`: `G21A-n` is the first review's finding Fn, `C21A-n` the second's finding n. Verdicts: **dissolved** (by S1 or S2), **adopted**, **adopted with change**, **declined**. Both reviews' open-item recommendations match §8, N6 included (both asked for the one-line fix, now decided).

| ID | Finding | Verdict | Reason, and where |
|---|---|---|---|
| G21A-1 | Step 5 writes policy-hash-bearing records and runs the switch before the policy hash, engine and gate exist | **Dissolved** (S1) | The journal opens where it does today, after `assemble` made the policy hash; only the check moves earlier (§1.5) |
| G21A-2 | No re-check at activation of a higher pin or of the writers' fingerprint | **Dissolved** (S1) | No pin or activation; today's generation and fingerprint checks precede the writer record (§1.7) |
| G21A-3 | A lock-order deadlock in R2; presence starvation in a hand-over | **Dissolved** (S1) | No reservation, hand-over or exclusive-presence wait |
| G21A-4 | `unreadable` fails open for `owner`, `mode`, `privileges`, `wsl` | **Adopted** | `unreadable` only for `sudo` and `ancestor_user`, each under a named statement; every other check fails when it can't see; the CLI exits 1 (§1.1, §1.4, §1.8) |
| G21A-5 | Gap dedupe and a timed-out batch's late failure don't work on the file store | **Dissolved** (S2) | No unrecorded dispatch or watch `gap` record; a durable-wait timeout refuses in both modes (§2.7) |
| G21A-6 | `plan.watch_only` in watch blocks every plan-needing call | **Adopted** | Enforce only; still needed (plans outlive generations and bind only to the policy hash); watch reads the stored disposition instead (§2.1, §2.3) |
| G21A-7 | Optional launch-chain files; `runas_default`, `env_keep` globs, shell variables; primary group, `CapPrm`, `CapAmb`; journal subdirectories; component ACLs, `argv[1]`, `node_modules` roots | **Adopted** | `wrapper` required; vectors 22–23, the wider launch-sensitive list; `id -Gn`, group IDs, three capability sets; every `JOURNAL_SUBDIRS` entry; component ACL rights, `argv[1]` a regular file, code-loading flags refused, roots up to `/` (§1.2, §1.4) |
| G21A-8 | FU-13 misses a second same-role engine's rules; alternates approve an engine's role | **Adopted** | `holdRules` is every holder's rules, compared as a set; alternates only under the rule's role (§4) |
| G21A-9 | Result `_meta` unfiltered on dispatches without a settler | **Adopted** | Filtered in `toBackend`, on every backend call, provenance read first; again at delivery (§3.7) |
| G21A-10 | Plan refusal cuts contradict "never cut"; the admission refusal unfitted; engine name and version unbounded | **Adopted** | Admitted plans never cut; refused plans and alerts fitted with `cut`, the admission refusal included; engine names 1–64 bytes (§5.3) |
| G21A-11 | "As sent" only on strict-parse failure; `quota.completed_late` missing from `toolError` | **Adopted** | Every forwarded watch call as sent (§2.4); the late completion is `toolError`'s fifth path (§5.4) |
| G21A-12 | The `'watch_mode'` HTTP body differs from the route's | **Adopted** | `watch_mode: 409` with the ordinary body (§2.6) |
| G21A-13 | `meta` on `tool.unknown` and `call_tool.shape`; non-canonical in-process values; the switch unlocks the guard before 21B | **Adopted with change** | No `meta` there (§3.5); rule 2a (§3.2); the switch stays in 21A as Q14 decided, stated as certifying the check only, publishing behind the board's checkpoint and Phase 22 (§1.11) |
| C21A-1 | Pre-activation records need a policy identity | **Dissolved** (S1) | As G21A-1 |
| C21A-2 | A newer reservation can replace an announcement; no announced floor | **Dissolved** (S1) | No reservation or announcement; floors are today's writer records |
| C21A-3 | Two joiners can allocate one writer number before activation | **Dissolved** (S1) | Writers allocated at the journal's opening, as today |
| C21A-4 | A queued gap retry can land twice; late failures unresolved; a crash after a timed-out dispatch | **Dissolved** (S2) | Nothing is dispatched after a timed-out authorisation (§2.7) |
| C21A-5 | The credential opened before its path is checked; the proxy executable and scripts untrusted; optional launch-chain files; systemd's credentials after `env -i` | **Adopted with change** | The gate, not the launcher, reads a proxy upstream's credentials with the key provider's descriptor checks, parents in the private set (`secretFiles`); the upstream's command, `cwd`, path arguments and `upstreamCode` trusted; `wrapper` required; service-manager delivery left out as unverified (§1.3, §10) |
| C21A-6 | Unreadable ACLs, ownership, privileges allow enforce; link hops skipped; `CapPrm`; WSL marks a custom kernel hides | **Adopted with change** | Fail closed; every hop checked; `CapPrm` and `CapAmb`; wider WSL marks, and a hidden WSL covered by `agentCannotBecomeGateUser`, which names the Windows host, instead of a new statement (§1.2, §1.4) |
| C21A-7 | `runas_default`; last-match order; policy sources; real tools in CI; enforce in the board's runs | **Adopted** | Vectors 21–22, 24–26; order not modelled, so a superseded grant fails, naming the line; a non-`files` source `unreadable`; CI compares with real `sudo` and `doas`; each board run must reach enforce (§1.4, §1.11; N13) |
| C21A-8 | An old watch copy dispatches after the announcement; no handler timeout in watch; pre-21 copies miss announcements | **Dissolved** (S1), two parts kept | No announcement. Kept: the fence, which with S2 orders every new call after the newer writer record (§1.7, N12); the missing timeout, documented (N14) |
| C21A-9 | Alternates authorise an engine's role; a second holder's reasons evade FU-13; a plan's engine role ignored under a caps hold | **Adopted** | As G21A-8; pre-21A two-holder holds end `rules.other_hold`; `plan.approvers_incompatible` (§4) |
| C21A-10 | Engine identification and a refused action's execution ID unbounded; `worstHold` budgets ASCII roles; H4 and the 7,302-byte figure; H2 keeps its scores | **Adopted** | Source bounds; `worstHold` with the stored fields and the longest configured role; the limit measured through real admission, the figure rewritten; fitting stops at the first fit, so H2 keeps its scores (§5.3) |
| C21A-11 | Compaction restates old-key watch admission records | **Adopted with change** | Watch's per-person records sit under `admission/`, so the switch carries them and compaction tags and drops them as enforce's; no special case (§2.3) |
| C21A-12 | Counts over the SDK's post-envelope input; distinguishable control values; relay limits per copy; HTTP scope; the slot before the record | **Adopted** | §3.1, §3.4, §3.9, §7.2; MT-5 adds cancellation with queued sends |
| C21A-13 | The simulation misses pending plans and refusal charges; a watch record fits where enforce refuses; predictions depend on the mode | **Adopted with change** | The simulation withdrawn (watch's admission bounds its own storage, marked `plan_admission`); the disposition stored; `wouldBe` `'record'`; predictions are the engine's answer under `mode: 'watch'` (§2.1, §2.3, §5.3) |
| C21A-14 | Raw plan denials already cut arguments; boundary tests unreachable for settlements | **Adopted** | As G21A-10; boundary tests only where the limit is reachable, the rest at their maxima (§5.3) |
| C21A-15 | An extension value parsing to infinity breaks the fit and the hash | **Adopted** | Rule 2a, both modes, any depth (§3.2) |
| C21A-16 | Omitted arguments become `{}` | **Adopted** | Kept omitted in watch by wrap and proxy; a build handler still gets `{}` (§2.4, §3.9) |

**Counts:** 29 findings. **Dissolved 9:** G21A-1, -2, -3, -5; C21A-1, -2, -3, -4, -8 (the last with two parts kept). **Adopted 15:** G21A-4, -6, -7, -8, -9, -10, -11, -12; C21A-7, -9, -10, -12, -14, -15, -16. **Adopted with change 5:** G21A-13, C21A-5, -6, -11, -13. **Declined:** none.

---

## 13. Review response (21A round 2)

Two independent reviews of `bf1f21e`: `G21A-R2-n` is the first review's finding R2-Fn (no blocker, four majors, three minors), `C21A-R2-n` the second's finding n (four blockers, nine majors). The CTO decided each finding on 2026-12-15; this revision carries the decisions. Verdicts: **adopted**, **adopted with change** (the finding's problem is fixed, differently or further than it proposed), **declined**.

| ID | Finding | Verdict | Reason, and where |
|---|---|---|---|
| G21A-R2-1 | Dropping `PATH` and `HOME` from the launch-sensitive list lets a grant keep them and a secret file set them | **Adopted** | Both back on the list, exempt only in `launcher.env` (and `HOME` in `upstreams[].env`, whose value the launcher fixed); vectors 27 and 29 (§1.2, §1.3, §1.4) |
| G21A-R2-2 | The upstream check misses relative and flag-attached paths, allows private-set code, skips `upstreamCode`'s ancestor `node_modules` | **Adopted with change** | Further than refusing the listed flags: an allow-list of Node options (the gate's too), a required verifiable form (Node or native), the entry point resolved against the actual working directory, code never in the private set, the library folders walked up from the entry point and under the upstream's `HOME`; the new check `upstream` (§1.2, §1.3, §1.4) |
| G21A-R2-3 | `declare_intent`, hold admission, the draining store and the run's reservation don't honour D9 and the fence | **Adopted** | Every committer maps D9's causes, `durable_timeout` and `superseded`; `declare_intent` asks first and takes no token; a superseded run answers `journal_unavailable` (§2.3, §2.7). One correction: the run's exception reaches the approver API as HTTP 503 `{"error":"unavailable"}` (`src/approver/routes.ts:214-216`), not 500. A plan's D9 refusal is counted in `plans.refusals` under its rule; `decisions.refusedD9` stays a count of calls |
| G21A-R2-4 | Compaction never drops retired admission records | **Adopted with change** | One liveness rule for the switch and compaction (the four lists and rate debt), compaction dropping uncarried old-key records, plan admission reading carried counters; §2.3 says what plan admission reads (§2.3, A-28) |
| G21A-R2-5 | 32 `holdRules` cut silently to 16 in `held.rulesFired` | **Adopted with change** | The cap rather than a cut: a hold's union past 16 is refused `hold.too_many_rules`, so `held.rulesFired` is always the whole union; the stored hold keeps a digest instead of the IDs; `rulesFired` past 16 elsewhere is marked `cut` (§4, §5.3) |
| G21A-R2-6 | Watch's `'record'` test counts watch-only fields | **Adopted** | The test runs on the record enforce would write, from its own fields, none of watch's (135 bytes measured) (§2.1, §5.3) |
| G21A-R2-7 | `ENOENT` on `doas.conf` and `nsswitch.conf` reads as `unreadable` | **Adopted** | Absent files are absent (`files` without `nsswitch.conf`); only `EACCES` or `EPERM` on an existing file is `unreadable`; a missing `@include` fails closed; vector 28 (§1.1, §1.4) |
| C21A-R2-1 | The fence misses a writer record compaction restated as `mcpack/writers` | **Adopted** | Supersession on either form, the tally's maximum compared after every catch-up, queued ordinary batches fenced under the lock; the pause, start, compact, resume test (§1.7, §1.11) |
| C21A-R2-2 | Upstream code coverage incomplete; private paths as scripts; secrets reach the child before the pins and generation checks; rehearsal credentials | **Adopted with change; one part declined** | Adopted: `upstreamCode` required for an enforce proxy, a verifiable launch form, every code operand resolved against the actual working directory, root-controlled code only, unsupported loaders refused, the upstream's library folders checked, `PATH` reserved against secrets, rehearsals on separate accounts and credentials (§1.2, §1.3, §1.7). **Declined: holding credentials back until the pins and the generation are checked.** The pins can only be compared with the upstream's own `tools/list`, so it must run first with what it needs; in enforce mode what runs is verified and root-controlled before it starts, listing tools acts on nothing, and a copy that fails either check stops it and refuses before serving (§1.3 "Declined", §1.5; N18) |
| C21A-R2-3 | Unions hide a holder's new reason; IDs collide across engines; legacy holds and plans ambiguous; old holds still take alternates for an engine's role | **Adopted with change** | Each holder's set compared, empty sets included, through one stored digest (one digest fits where the IDs didn't, §5.3 HS); hold and plan records `v: 2`; pre-21A pending holds and live plans ended at the first 21A start with `hold.legacy` and `plan.legacy` and their records; a `v: 1` hold's alternates only under the rule's role (§4, A-26) |
| C21A-R2-4 | Rate-only admission records break compaction after a rotation | **Adopted** | As G21A-R2-4, with the refusal, switch, compaction and reopen test (§2.3) |
| C21A-R2-5 | Equal fingerprints over different credentials, sinks, checkpoint destinations and D9 limits | **Adopted** | The fingerprint covers each secret file's keyed digest, the sink's name and directory, the checkpoint store's location (today never passed) and the effective D9 limits; mismatched-copy tests (§1.3, §1.7, A-27) |
| C21A-R2-6 | Judging a link's own mode rejects the reference `PATH` (`/bin`, a 0777 link) | **Adopted** | A link's mode bits ignored; its owner, its parent's permissions and its target judged; private leaf links still refused (§1.4) |
| C21A-R2-7 | The CLI run as root judges root; vector 24 disagrees by design | **Adopted** | `--gate-user` names the user judged, `--policy-root` gives isolated inputs; each native query runs for or as its subject; vector 24 asserted apart from the agreements (§1.4, §1.8, §1.11) |
| C21A-R2-8 | Watch's prediction counts its own fields and misses enforce's; stage 8's sizes left out | **Adopted** | The `'record'` prediction on enforce's own record, only when no earlier stage would decide; stage 8's sealed request, rule cap, principal cap and `held` record computed without sealing; the stored hold proven at startup (§2.1, §5.3) |
| C21A-R2-9 | The admission size claim fails at worst escaping; H2 without the `cut` marker; the engine reread after startup | **Adopted with change** | The vectors rebuilt with the real builders and the seal's length, with worst principals, two holders, escaped IDs and the marker; where a field couldn't fit, a lower cap instead of the claim: 16 rules, a 2,048-byte principal, a digest in the stored hold, each held tool's stored hold proven at startup; the engine's identity frozen. H2 corrected: with every field at its worst (round 1 kept the tool, role and engine strings ASCII) it keeps 4 scores, not all, which supersedes §12's C21A-10 row on that point (§5.3, A-29) |
| C21A-R2-10 | A timed-out `authorized` record can land beside its `denied` record; plan commits lose D9 causes | **Adopted** | An `authorized` record is permission; dispatch only after a commit resolved `ok`; the pair correlated by `decisionId`; a late-success test with zero deliveries; plans keep the causes (§2.3, §2.7) |
| C21A-R2-11 | Raw `_meta` tags can exceed both caps | **Adopted** | `values` and `redacted` each 768 bytes, filled in name order, omissions marked `cut`; `meta` at its caps measured at 3,911 bytes (§3.5, §5.3 M) |
| C21A-R2-12 | A shallow snapshot lets a getter redirect `journal.dir` after the check | **Adopted** | One deep, frozen normalisation at step 1, used by the check, the opening and the fingerprint (§1.5) |
| C21A-R2-13 | Relay slots leak when a commit fails before dispatch | **Adopted** | Released on every exit before dispatch; the sixteen-refusals test (§3.4) |

**Round-1 rows the reviews found partly fixed** are closed by the findings above: G21A-7 (G21A-R2-1); G21A-8 and C21A-9 (G21A-R2-5, C21A-R2-3); G21A-10 and C21A-10 (C21A-R2-9); C21A-5 (C21A-R2-2, G21A-R2-1, G21A-R2-2); C21A-7 (C21A-R2-7); C21A-8's fence (G21A-R2-3, C21A-R2-1); C21A-11 (G21A-R2-4, C21A-R2-4); C21A-13 (C21A-R2-8, G21A-R2-6). Every other round-1 row both reviews found fixed or dissolved.

**Open items:** both reviews' recommendations match §8. N11: both choose (a), which stays the recommendation, with the second review's note that D9 and the fence apply only to deployments with a journal. The second review's other conditions are in: the account checked (item 12, `--gate-user`), `meta`'s limits (N4), legacy holds (N6, N15), all stateless sizing (N8), compaction-safe fencing (N12), and its Appendix B notes (B-21A-29, B-21A-30); its other items (2, 5 to 9, 13, 15, 18, 20, 23, 25, N1, N5, N9, N10, N13, N14) match §8 as written.

**Counts:** 20 findings. **Adopted 14:** G21A-R2-1, -3, -6, -7; C21A-R2-1, -4, -5, -6, -7, -8, -10, -11, -12, -13. **Adopted with change 6:** G21A-R2-2, -4, -5; C21A-R2-2 (one part declined), -3, -9. **Declined:** one part of C21A-R2-2 (credentials before the pins and the generation check), for the reason in its row.
