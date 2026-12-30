# MCPack — Project Context

## What This Is
MCPack is a TypeScript library (`@llvs/mcpack`) that gives MCP servers identity-verified, role-based access to their tools, with lazy, queryable tool discovery. It verifies the caller (a bearer token over HTTP, a configured static principal on stdio), maps the caller to a role, and checks every call against it. Instead of dumping every tool schema on connect, `tools/list` returns `search_tools`, `declare_intent` and `call_tool`; `search_tools` returns only the schemas the caller's role permits, ranked by relevance. With a rulebook (v2.0), every call also goes through one decision pipeline: tools can require a plan the agent declares with `declare_intent`, calls above caps are held for a person, and an approved hold is run by MCPack itself, at most once. Ships in three modes: **wrap** (put MCPack in front of an existing SDK 2.x server in one call), **build** (construct a new server with RBAC built in) and **proxy** (front one stdio MCP server started as a command). v1.0 shipped to npm on 2026-03-23 and v1.1 on 2026-04-27; v2.0 ("Secure MCP Gate": declared plans, a sealed rulebook, evidence records) is in progress on Phases 16 to 22. Phase 17 (SDK 2.x port and identity foundation) merged to `main` on 2026-12-07, Phase 18 (gate pipeline and declared plans) on 2026-12-09 (PR #3), Phase 19 (sealed policy, shared journal and evidence) on 2026-12-11 (PR #4), Phase 20 (adapter conformance and the end-to-end example) on 2026-12-12 (PR #9) and Phase 21A (separate-user enforcement, watch mode and `_meta`) on 2026-12-23 (PR #12). Phase 19 added the durable, hash-chained journal, shared by every copy of a deployment on one machine; evidence records, sinks and checkpoints; the rulebook sealed in a manifest pinned by its hash; and the `mcpack` operator command. A gate with a rulebook or a risk engine runs on that journal. Phase 20 added the conformance suite `@llvs/mcpack/conformance` (checks for a risk engine, an evidence sink and a checkpoint store), the credential-free end-to-end example (`npm run example:e2e`, run in CI) and ADR-004 v1, the adapter contracts, in `docs/contracts.md`. Phase 21A made watch mode the default for a gate (it records what enforce mode would do and blocks nothing on risk) and enforce mode available only through `config.enforce`, where a startup check must show the gate runs as an OS user the agent can't act as (Linux; experimental on WSL; it doesn't start on macOS, issue #13); it also forwards the caller's `_meta` under rules. Phase 21B (remote tool servers over HTTPS) works on `main` since 2026-12-28; its last PR, the tool server as its own OS user, is open. Phase 21C (the response hook and sessions) is being built, not switched on. Nothing 2.0 is released (npm serves 1.1.2, a fix release from the branch `release/1.1.x`): the release guard's second switch stays off until the judged latency runs pass and the board says yes. Token-reduction figures and their dates are in the README; the v1.0 80.7% Stripe figure can't be reproduced (Stripe replaced that tool surface).

**Site:** https://loomlabs-venture-studio.github.io/MCPack/
**Repo:** LoomLabs-Venture-Studio/MCPack
**Revenue:** Pre-revenue OSS library. Monetization potential flagged in PROJECT.md; public-facing assets (README, docs site, landing page) optimized for visual impact.

## Stack
- **Language:** TypeScript (strict, `verbatimModuleSyntax`, `NodeNext` modules, ES2022 target)
- **Runtime:** Node.js >= 22.13 (`.nvmrc` pins 22.13.0), ESM only (`"type": "module"`)
- **Peer dependencies (MCP SDK 2.x):** `@modelcontextprotocol/server ^2.4.0` required; `@modelcontextprotocol/node ^2.1.2` (HTTP serving) and `@modelcontextprotocol/client ^2.4.0` (wrap mode) optional. No runtime dependencies. SDK 1.x is no longer a peer (it stays a dev dependency for cross-version client tests).
- **Sibling packages:** `packages/mcpack-embeddings` (MiniLM `EmbeddingProvider`, published 1.1.0) and `packages/mcpack-oidc` (OIDC/JWKS bearer-token verifier, unreleased, no runtime dependencies)
- **Testing:** Vitest 4.x with v8 coverage (99% statement floor in `vitest.config.ts`); multi-process journal suites in `vitest.multi.config.ts` (`npm run test:multi`, outside coverage); harnesses via `npx tsx` (Stripe token reduction, latency, journal soak, real-client self-checks, surface cost)
- **Docs:** MkDocs Material, deployed to GitHub Pages by `.github/workflows/docs.yml` when a GitHub release is published (or manual dispatch), not on push to `main`
- **CI (`.github/workflows/ci.yml`, PRs and pushes to `main`, 16 jobs):** core on Node 22.13.0 and 22 (`cmp README.md docs/docs.md`, `check:invisible`, typecheck, typecheck:test, build, coverage, zero runtime deps, `npm audit`); `ph2-timing` (PH-2 timing class, with a self-test); `latency` (board method; a gated step, and a durable step through the file store with a reported two-copy cell; blocks only past the runners' ceilings: 50 ms without a plan, 150 ms with one, plus, for the durable step, 2 × the disk's `fsync` p99 during each cell's own runs; that step also fails on more flushes or `fsync`s per call); `journal-multi` (`npm run test:multi` with Docker, a loop-mounted 32 MiB ext4 and the `fsync` EIO shim, then the quick soak); `journal-macos` (exclusion and shared quotas on APFS, `macos-15`); core vs SDK 2.x floor and latest 2.x; SDK 1.x clients (1.0.0 and latest 1.x) vs core; `packages/mcpack-oidc` typecheck, typecheck:test, coverage; `packages/mcpack-embeddings`; `e2e-example` (`ubuntu-24.04` and `macos-15`, Node 22.13.0: builds, runs `npm run example:e2e`, then runs it once for each of 11 `MCPACK_E2E_FAULT` self-test faults, each of which must exit 1 and print its own `FAIL` line and detail); `separate-user` (`ubuntu-24.04`: creates the gate, agent and approver accounts and proves enforce mode's startup check against them, `sudo` and `doas` included); `separate-user-macos-spike` (reported, never blocking). Outside `ci.yml`: `soak.yml` (10 M calls and a 2 GiB reopen; weekly and on dispatch) and `lock-handoff.yml` (T-M9; dispatch only)
- **Package Manager:** npm (package-lock.json committed). `bun` available locally but the project ships via npm.
- **Hosting:** npm registry (`@llvs/mcpack`) + GitHub Pages for docs. No application server — library only.

## Architecture
```
src/
├── index.ts                 # public entry: mcpack(), createMCPackServer(), createMCPackProxy() (all async), public types
├── wrap.ts                  # wrap mode: in-process proxy (SDK client → in-memory transport → user's server)
├── build.ts                 # build mode: validate config, build the tool backend
├── proxy.ts                 # proxy mode: one stdio upstream, PATH plus listed env only (D-18-30)
├── serve.ts                 # shared assembly: config checks, snapshots, manifest seal, store guard, async key load, journal and duties, serveStdio / createHttpListener / createApproverListener
├── backend.ts               # tool backends: build handlers, or a client backend (wrapped server or upstream)
├── gate.ts                  # per-connection SDK Server: tools/list, the single call path, call_tool parity, holds wiring, clock alarm
├── canonical.ts, display.ts # strict argument parsing and canonical form; display escaping, mixed-script flag
├── pipeline/                # the nine-stage decision pipeline, fixed refusals, quotas and reservations, rolling windows
├── rulebook/                # the public rulebook types, validation, policy hash, targets and conditions
├── engine/                  # RiskEngine interface and the rule-only reference engine
├── plans/                   # declare_intent, the plan store, admission limits
├── holds/                   # hold admission, hold store, check-back, the optional MRTR prompt
├── approvals/               # rule AR, ApprovalQueue, run on approval, dead letters, caller status, statements
├── approver/                # approver listener and routes, HoldView, client, approval connector, mcpack-approve CLI
├── events/                  # hold-event outbox delivery, signed webhooks, verifyHoldWebhook
├── state/                   # StateStore contract, in-memory store (tests only in enforce mode) and gate clock, records, the store guard
├── enforce/                 # config.enforce: the separate-user startup check (checks/: launcher, owner, mode, root, sudo, privileges, upstream, wsl, …), sudoers parsing (sudo/), path walks, `mcpack enforce check`
├── meta/                    # `_meta` rules: key classes, per-tool allow-list, progress relay, trace keys, result cleaning, evidence
├── journal/                 # the durable file store: format and hash chains, writer (group commit), OS locks via node:sqlite, catch-up, duties, compaction, recovery, key switches, fsync probe, the mcpack command
├── evidence/                # evidence profile, sinks (fileEvidenceSink, readFileSinkRecords), drain, buffer and D9, checkpoints, verifyEvidenceChain, analytics view
├── manifest/                # the sealed manifest (rulebook, tool pins, hook versions), config fingerprint, `manifest hash`, `check` and `pins`
├── crypto/                  # AES-256-GCM sealing, keyed and salted digests, requestState codec
├── keys/                    # deployment keys: KeyProvider, config and file providers, async load, `keys init`
├── bin/                     # mcpack and mcpack-approve (published as dist/bin)
├── metrics.ts               # handle.metrics(): one copy's counts and timings
├── conformance/             # `@llvs/mcpack/conformance` (subpath export): checkRiskEngine, checkEvidenceSink, checkCheckpointStore, sampleEvidenceRecords; judges adapters with core's own code
├── core.ts                  # MCPackEngine: index, search, session handles, analytics
├── handles.ts               # principal-bound `ses_` session handles (opt-in schema elision)
├── roles.ts                 # role snapshot and v2 role rules ({ inherits, tools }, v1 lists converted)
├── index-builder.ts         # tool → ToolIndexEntry (tokenize + STOP_WORDS)
├── search.ts                # 5-tier weighted keyword scoring
├── semantic-index-builder.ts, hybrid-scoring.ts   # opt-in semantic ranking (v1.1)
├── analytics-store.ts       # in-memory bounded analytics events (v1.1)
├── contracts.ts             # ADR-004 identity contracts (Principal, IdentityResolver, …)
├── types.ts                 # shared and public types
├── identity/                # config snapshot, token → principal, resolver hook, role mapping, static principal, the identity limits and principal check
└── transport/               # HTTP edge, stdio transport, raw-byte scan, ingress checks, auth info, upstream stdio transport

packages/mcpack-embeddings/  # @llvs/mcpack-embeddings
packages/mcpack-oidc/        # @llvs/mcpack-oidc
test/                        # 167 test files, 8,271 tests (2026-12-28, CI on `main` at a144523); multi-copy/ (32 multi-process files), support/ and harness/ (latency, ph2-timing, journal soak, lock handoff, separate-user accounts, the enforce live-run kit, rc18, rc19 and rc21a real-client servers)
scripts/                     # check-invisible-chars.mjs (CI), release-guard.mjs (prepublishOnly)
examples/                    # approval-webhook-connector.ts (typechecked by typecheck:test); e2e/ (credential-free end-to-end example: gate, counting upstream, ledger, run.ts; `npm run example:e2e`)
spec/mcpack-spec-v1.md       # v1 protocol + architecture reference (predates 2.0)
docs/                        # MkDocs site: contracts.md is ADR-004 v1 (adapter contracts) and evidence-rules.md the evidence vocabulary; index.md is the landing page; docs.md is a byte-for-byte copy of README.md (CI runs `cmp`; the docs deploy re-copies it), so README links to repo files are absolute GitHub URLs
.planning/                   # GSD artifacts (phases, plans, ADRs in phases/16-…, state, retro)
```

## Key Patterns
- **Wrap mode is an in-process proxy.** MCPack connects the user's SDK 2.x server to an in-memory transport and calls it through an SDK client. Public SDK interfaces only (no private `_requestHandlers`). The tool list is a startup snapshot: tools registered later are refused, even for `'*'`.
- **Three modes, one assembly.** `wrap.ts`, `build.ts` and `proxy.ts` all go through `assemble` in `serve.ts`: one engine and one role snapshot per process, a fresh SDK `Server` per stdio connection or HTTP request. All return `{ handle, serveStdio, createHttpListener, createApproverListener }`.
- **Verified caller, then role.** HTTP callers present bearer tokens checked by `identity.verifier`; `roleMapping` turns the verified principal into a role. stdio serves a static principal. The token never reaches handlers, wrapped servers or analytics.
- **Default deny.** No `roles` (or `roles: {}`) is refused unless `allowAll: true`; `allowAll` with roles is refused as ambiguous; a caller with no role sees no tools.
- **Standard surface.** `tools/list` returns `search_tools`, `declare_intent` and `call_tool`; `call_tool` goes through the same call path as a direct call.
- **Deliberately opaque denial.** Out-of-role, unknown and late-registered names get `"Unknown tool: {name}"`; restricted tools are invisible, not just blocked.
- **Opt-in schema elision.** `{loaded: true}` references only under a principal-bound `ses_` handle (`session_handle`), or stdio's implicit per-connection session. In-memory only.
- **Fail at startup.** Config is snapshotted and validated once; anything unsafe or unknown throws `MCPack: …` before serving (unknown keys, role overlaps, duplicate tool names, missing handlers).
- **Handlers always receive `MCPackHandlerContext`** `{ toolName, principal, role, signal }` — no session ID, never a token. On MCPack's own runs it adds `idempotencyKey`, and on a run on approval `trigger`, `holdId`, `executionId`, `attempt`, `decisionId` (wrap and proxy: `_meta['mcpack/idempotency-key']`, `_meta['mcpack/execution-id']`).
- **One pipeline (2.0).** Every `tools/call`, direct or via `call_tool`, runs ADR-003 §1's nine stages in order; the first refusal decides. Refusals are fixed texts plus a fresh decision ID; no rule names, values or caps on the wire. `tools/list` is `search_tools`, `declare_intent`, `call_tool`.
- **Watch or enforce (2.0).** Without `config.enforce` a gate runs in watch mode: every call is judged stage by stage, the evidence says what enforce mode would have done (`wouldBe`), and nothing is blocked on risk. Identity, role and malformed-argument refusals still apply, and so does D9 (evidence that can't be written). With `config.enforce`, every startup check in `src/enforce/` must pass or startup is refused; it never falls back to watch. `config.mode` is gone. See `docs/enforce-mode.md` and `docs/watch-mode.md`.
- **`_meta` rules (2.0).** Progress is relayed and trace keys forwarded; other caller keys need a per-tool allow-list in enforce mode and pass through in watch mode; reserved keys are stripped and results cleaned (`src/meta/`).
- **Rulebook (2.0).** Every tool needs an entry, in both modes; measures and targets are read by the gate from the arguments; plan caps are secret. The rulebook is sealed in a manifest (`config.manifest = { file, hash }`) that pins every tool; inline rulebooks are refused outside tests, and a hash mismatch or tool drift stops startup. A rulebook needs `keys`.
- **Holds (2.0).** Held calls are sealed and run by the gate on approval, at most once, after re-checking plan, rules (FU-13: exactly the approved hold) and caller status; the agent's `hold_id` check-back never runs anything; uncertain runs become dead letters only an operator settles. Approvers use their own listener (Unix socket, POSIX) and audience.
- **The journal (2.0).** A gate with a rulebook or a risk engine needs, in both modes, `journal.dir` (a local filesystem; Linux or macOS, Windows through WSL), `keys` and a manifest; the memory store is for MCPack's tests only (`src/state/test-only.ts`). Every copy of a deployment on one machine shares the journal: per batch, a copy takes the OS write lock (`node:sqlite`, held in a worker thread), catches up on the other copies' batches, appends, `fsync`s once for the queued calls and releases.
- **Single-copy duties.** `listener`, `events`, `drain`, `sweep` and `compaction` each run in one copy at a time: a 1 s heartbeat, a 5 s retry, and a paused holder taken over after 15 s of stillness on the steady clock. Each change of holder raises the duty's epoch, and every commit a duty makes expects the epoch record's version (its fence), so a copy that lost the duty can't commit.
- **Evidence before acting (2.0).** A call's `authorized` record is on disk before the tool runs, and a refusal's `denied` record before it is sent; the drain sends records to the sink off the call path. D9: at the buffer limit (256 MiB by default), under 64 MiB free or after a disk failure, calls that would run or be held get the generic refusal; nothing the journal accepted is dropped.
- **Compaction.** The compaction duty compacts when the file reaches 100 MiB and twice its last snapshot (also an hour after deleted sealed data, and daily), keeping both hash chains continuous. `journal.kept` waits for the sink ("evidence first").
- **State and time (2.0).** All state goes through the `StateStore` contract in CAS batches, with evidence and outbox records in the same batch. Gate time is the system clock in whole ms, never below its high-water mark, which the journal restores at startup and shares across copies; more than 5 s behind raises the clock alarm (D-18-51); `mcpack journal clock-reset` recovers from a forward jump.
- **Conformance suite (2.0).** `@llvs/mcpack/conformance` (a subpath export, no runtime dependency, no test runner) checks a risk engine, an evidence sink or a checkpoint store against `docs/contracts.md`. Each check resolves to a `ConformanceReport`; `ok` is true only when every required check ran and passed (a check whose fault hook wasn't given is in `notChecked`). It runs in the caller's process, one check at a time; `SUITE_VERSION` is 1 and `CONTRACTS` is `'adr004-v1'`.
- **`destroy()` (2.0).** `handle.destroy({ timeoutMs? })` returns a promise: new calls get the generic refusal (`gate.closing`) at once, then in order runs are awaited, the final drain and one checkpoint are sent, duties stop, and the journal and backend close, all within `timeoutMs` (5,000 ms by default; 0 to 600,000). It never rejects; await it before the process exits.
- **Identity limits (2.0).** Every principal from outside (resolver, `handle.approvals`, `createGate`, a sealed request read back) is deep-copied, checked against `PERSISTED_LIMITS` (scopes, claims, key bytes, delegation hops) and deep-frozen; one over a limit is refused, never cut (HTTP 401 `invalid_token`). `Principal.budgetKey` is now `quotaKey` (same value; sealed requests that name `budgetKey` still read).
- **Evidence vocabulary (2.0).** `docs/evidence-rules.md` lists every rule ID and fact name MCPack writes; a test reads the source and fails if the page and the code differ. 2.x may add names, never rename or remove one or change its meaning.
- **File sink (2.0).** `fileEvidenceSink` instances over one directory take turns within a process (reading what is held and appending are one turn); across processes it relies on the drain's lock (a cross-process lock is a Phase 22 item). Sink rule 3 (`docs/contracts.md` §9.4) now requires idempotence by `evidenceSeq` against what the storage holds now, across instances open at the same time.
- **Release guard: two switches.** `scripts/release-guard.mjs` runs first in `prepublishOnly` and publishes only when `package.json` has `mcpack.enforceReady` and `mcpack.sameUserCheckReady` both `true`. `enforceReady` is `true` (Phase 19); `sameUserCheckReady` stays `false`: the separate-OS-user check is built (Phase 21A), and the switch waits for the judged latency runs to pass and the board's explicit OK, in its own commit with `test/release-guard.test.ts`. It can't stop `npm publish --ignore-scripts`.

## People
- **Org:** LoomLabs Venture Studio (GitHub: LoomLabs-Venture-Studio)
- **Board:** approves merges, env vars, new deps, schema changes
- Delivered via GSD-driven phases (v1.0: phases 1–5; v1.1: 6–10; v2.0: 16–22). All decisions logged in `.planning/PROJECT.md` "Key Decisions" table; from Phase 17 on, each phase's (D-NN-…) in its `NN-CONTEXT.md`.

## Build Commands
```bash
npm ci                       # install deps (Node 22.13+; `nvm use`)
npm run build                # tsc → dist/
npm run typecheck            # tsc --noEmit
npm run typecheck:test       # tsc -p tsconfig.test.json (typechecks tests)
npm test                     # vitest run --reporter=verbose
npm run test:coverage        # vitest + v8 coverage
npm run test:watch           # vitest watch
npm run test:multi           # multi-process journal suites (test/multi-copy/); build first, the children run dist/
npm run harness              # npx tsx test/harness/stripe-harness.ts (needs STRIPE_SECRET_KEY)
npm run latency              # gate latency harness, build mode (test/harness/latency-v2.ts)
npm run latency:wrap         # same harness, wrap mode
npx tsx test/harness/latency-v2.ts --gated --reps 15   # judged gated run (board method; Node 22.23.3, idle machine)
npx tsx test/harness/latency-v2.ts --durable --quick   # durable path through the file store, quick (never judged)
npx tsx test/harness/latency-v2.ts --durable --reps 15 --limits board   # judged durable run (same conditions, a local disk)
npx tsx test/harness/journal-soak.ts --quick           # 100,000 calls with compaction (CI); --full and --reopen-2gib run in soak.yml
npx tsx test/harness/ph2-timing.ts                     # PH-2 timing class (PASS, LEAK or INVALID)
npx tsx test/harness/rc18-self-check.ts                # Phase 18 real-client test server self-check
npx tsx test/harness/rc19-self-check.ts                # Phase 19 real-client test server self-check (two copies; build first)
npx tsx test/harness/rc21a-self-check.ts               # Phase 21A real-client test server self-check (`_meta`; build first)
npm run check:invisible      # no raw invisible or BiDi characters in tracked sources
npm run example:e2e          # credential-free end-to-end example (plan, hold, approval, one run, evidence verified); build first. MCPACK_E2E_FAULT=<fault> runs a self-test fault
mcpack keys init keys.json   # writes a key file for fileKeyProvider (mode 600), prints its key IDs
mcpack manifest pins --tools tools.json --upstream local   # tool pins for the manifest (proxy: --upstream <id> -- <command>)
npm --prefix packages/mcpack-oidc run typecheck        # also typecheck:test, test, test:coverage
```
No separate lint step — TypeScript `strict` + `verbatimModuleSyntax` is the lint layer.

## Git Rules
- Feature branches from `main`
- One commit per logical change
- Format: `type(scope): description` — scope commonly `(NN-NN)` or `(phase-NN)` for GSD-driven work, or `(harness)`, `(docs)`, etc.
- Draft PRs. Board approval to merge to `main`.
- Never force push `main` or shared branches.

## Known Issues
- Open items and follow-ups live in `.planning/STATE.md` ("Accumulated Context"); read it before starting work.
- **v2.0 in progress.** Phase 17 merged (PR #1, `dfae37b`); Phase 18 merged (PR #3, 2026-12-09; `18-PHASE-GATE.md`); Phase 19 merged (PR #4, `b444e33`, 2026-12-11; `19-PHASE-GATE.md`); Phase 20 merged (PR #9, `18b0466`, 2026-12-12; `20-PHASE-GATE.md`); Phase 21A merged (PR #12, `d19371b`, 2026-12-23; `21A-PHASE-GATE.md`). `main` carries 2.0 code while npm serves 1.1.2 (published 2026-12-28 from `release/1.1.x`, tag `v1.1.2`), and `package.json` on `main` stays at 1.1.1 until the release. Breaking changes and known limits: CHANGELOG "Upgrade notes (2.0.0 in progress)".
- **Phases 21B, 21C and 21D (2026-12-30).** 21B (remote tool servers over HTTPS, and a tool server that runs as its own OS user) is complete. 21C (the response hook, sessions, data labels): PRs 1 to 12 are merged and sessions are switched on (`docs/sessions.md`); PR 13, the freeze of `docs/contracts.md` (ADR-004), is left. It waits for **21D, several tool servers behind one gate**, which the user moved from 2.1 into 2.0 on 2026-12-30: until it is built, a proxy gate takes exactly one server. Its design is signed before any code. Signed contracts: `21B-CONTRACTS-DRAFT.md` (2026-12-26) and `21C-CONTRACTS-DRAFT.md` (2026-12-28; later changes, approved by the user, are dated in the text). Recognising copied data moved to 2.1. Records from before 2026-12-26 say "21B" for both. Carry lists: `21A-PHASE-GATE.md` sections 11 and 12, and `PLAYBOOK.md`.
- **Journal format 3** (#95, 2026-12-30): a content-key change carries up to about 22,000 running limits. No released version is older; stop development copies that write format 1 or 2 first.
- **Before 2.0 is released:** the judged latency runs (gated and durable), then `sameUserCheckReady` with the board's OK.
- **Enforce mode runs on Linux.** It doesn't start on macOS (macOS adds a variable to the environment, which the `launcher` check refuses; issue #13, deferred) and is experimental on WSL. The same-user example and any laptop run are watch mode.
- **One machine.** Every copy of a deployment must run on one machine and share `journal.dir` (D-19-44); copies on several machines would split caps, plans and holds. A cluster mode is the first item after 2.0.
- **Benchmark client.** The latency harness's client sends without a per-request abort signal (`--client-transport harness`, the default; `sdk` for comparison). SDK 2.4 composes `AbortSignal.any` per request, and Node 22's cleanup of those signals stalls the measured process (fixed in Node 24.16+ and 26.1+, not 22.x). Judged figures before `66638ac` used the SDK's transport as it is.
- 18-20 and 19-17 findings: Claude Desktop runs two copies of one stdio server, which now share the journal (RC19-1 and RC19-3 to RC19-6 PASS; RC19-2, Cursor, waived); after an MRTR approval the model never sees the hold.
- **WSL2 clock.** The board's WSL2 machine's wall clock steps back about 2.6 s every 32 s and its clocks run about 7% fast: time-based code and tests must not trust `Date.now()` (D-18-51; duties time stillness on the steady clock), and judged runs there read 7–11% long.
- Judged latency runs use Node 22.23.3 on an idle machine (limits D-18-47: no plan 1 / 2 ms, plan 1.5 / 20 ms at N=1 / 32; durable runs add 2 × `fsync_p99`, D-19-08). The judged durable run passed on 2026-12-10. On 2026-12-12 (Phase 20) the durable cell with a plan at N=32 failed its upper bound (two of 15 repetitions had disk-flush stalls; the point estimate was within the limit); the board accepted the run and moved durable-path performance to a future phase.
- 17-20 findings: (1) clients may skip `tools/list` (cached lists), so nothing may depend on it being called; (2) MRTR approvals are invisible to the model, so MCPack's audit log is the record; (3) Claude Code's MRTR form needs a required boolean toggled before Accept; (4) vague searches ("list available tools") return nothing.
- **Usage.** Engineer agents may run on Sonnet to save usage.
- Docs deploy only on a published GitHub release: publishing 2.0.0 must include one.
- `npm audit --omit=dev` does not cover the SDK peers (they are also dev dependencies).
- Lessons from the retros: check MCP SDK conventions upfront; audit peer deps against actual imports before a release; close each milestone when it ships.

## Environment Variables
Runtime: **none required** by the library itself.
Harness: `STRIPE_SECRET_KEY` (passed through to spawned Stripe MCP process).
Docs deploy: `GITHUB_TOKEN` (provided by GitHub Actions).

Do NOT create, modify, or expose env vars without documenting in the PR and getting board approval.
