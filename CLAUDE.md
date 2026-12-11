# MCPack — Project Context

## What This Is
MCPack is a TypeScript library (`@llvs/mcpack`) that gives MCP servers identity-verified, role-based access to their tools, with lazy, queryable tool discovery. It verifies the caller (a bearer token over HTTP, a configured static principal on stdio), maps the caller to a role, and checks every call against it. Instead of dumping every tool schema on connect, `tools/list` returns `search_tools`, `declare_intent` and `call_tool`; `search_tools` returns only the schemas the caller's role permits, ranked by relevance. With a rulebook (v2.0), every call also goes through one decision pipeline: tools can require a plan the agent declares with `declare_intent`, calls above caps are held for a person, and an approved hold is run by MCPack itself, at most once. Ships in three modes: **wrap** (put MCPack in front of an existing SDK 2.x server in one call), **build** (construct a new server with RBAC built in) and **proxy** (front one stdio MCP server started as a command). v1.0 shipped to npm on 2026-03-23 and v1.1 on 2026-04-27; v2.0 ("Secure MCP Gate": declared plans, a sealed rulebook, evidence records) is in progress on Phases 16 to 22. Phase 17 (SDK 2.x port and identity foundation) merged to `main` on 2026-12-07, Phase 18 (gate pipeline and declared plans) on 2026-12-09 (PR #3) and Phase 19 (sealed policy, shared journal and evidence) on 2026-12-11 (PR #4). Phase 19 added the durable, hash-chained journal, shared by every copy of a deployment on one machine; evidence records, sinks and checkpoints; the rulebook sealed in a manifest pinned by its hash; and the `mcpack` operator command. Enforce mode with a rulebook or a risk engine now runs on that journal. Nothing 2.0 is released (npm still serves 1.1.1): the release guard's second switch blocks publishing until Phase 21. Token-reduction figures and their dates are in the README; the v1.0 80.7% Stripe figure can't be reproduced (Stripe replaced that tool surface).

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
- **CI (`.github/workflows/ci.yml`, PRs and pushes to `main`, 12 jobs):** core on Node 22.13.0 and 22 (`cmp README.md docs/docs.md`, `check:invisible`, typecheck, typecheck:test, build, coverage, zero runtime deps, `npm audit`); `ph2-timing` (PH-2 timing class, with a self-test); `latency` (board method; a gated step, and a durable step through the file store with a reported two-copy cell; blocks only past the runners' ceilings: 50 ms without a plan, 150 ms with one, plus 2 × the runner's `fsync_p99` for the durable step); `journal-multi` (`npm run test:multi` with Docker, a loop-mounted 32 MiB ext4 and the `fsync` EIO shim, then the quick soak); `journal-macos` (exclusion and shared quotas on APFS, `macos-15`); core vs SDK 2.x floor and latest 2.x; SDK 1.x clients (1.0.0 and latest 1.x) vs core; `packages/mcpack-oidc` typecheck, typecheck:test, coverage; `packages/mcpack-embeddings`. Outside `ci.yml`: `soak.yml` (10 M calls and a 2 GiB reopen; weekly and on dispatch) and `lock-handoff.yml` (T-M9; dispatch only)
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
├── journal/                 # the durable file store: format and hash chains, writer (group commit), OS locks via node:sqlite, catch-up, duties, compaction, recovery, key switches, fsync probe, the mcpack command
├── evidence/                # evidence profile, sinks (fileEvidenceSink), drain, buffer and D9, checkpoints, verifyEvidenceChain, analytics view
├── manifest/                # the sealed manifest (rulebook, tool pins, hook versions), config fingerprint, `manifest hash` and `check`
├── crypto/                  # AES-256-GCM sealing, keyed and salted digests, requestState codec
├── keys/                    # deployment keys: KeyProvider, config and file providers, async load
├── bin/                     # mcpack and mcpack-approve (published as dist/bin)
├── metrics.ts               # handle.metrics(): one copy's counts and timings
├── core.ts                  # MCPackEngine: index, search, session handles, analytics
├── handles.ts               # principal-bound `ses_` session handles (opt-in schema elision)
├── roles.ts                 # role snapshot and v2 role rules ({ inherits, tools }, v1 lists converted)
├── index-builder.ts         # tool → ToolIndexEntry (tokenize + STOP_WORDS)
├── search.ts                # 5-tier weighted keyword scoring
├── semantic-index-builder.ts, hybrid-scoring.ts   # opt-in semantic ranking (v1.1)
├── analytics-store.ts       # in-memory bounded analytics events (v1.1)
├── contracts.ts             # ADR-004 identity contracts (Principal, IdentityResolver, …)
├── types.ts                 # shared and public types
├── identity/                # config snapshot, token → principal, resolver hook, role mapping, static principal
└── transport/               # HTTP edge, stdio transport, raw-byte scan, ingress checks, auth info, upstream stdio transport

packages/mcpack-embeddings/  # @llvs/mcpack-embeddings
packages/mcpack-oidc/        # @llvs/mcpack-oidc
test/                        # 96 test files, 4,192 tests (2026-12-11, full gate before the Phase 19 merge); multi-copy/ (17 multi-process files), support/ and harness/ (latency, ph2-timing, journal soak, lock handoff, rc18 and rc19 real-client servers)
scripts/                     # check-invisible-chars.mjs (CI), release-guard.mjs (prepublishOnly)
examples/                    # approval-webhook-connector.ts (typechecked by typecheck:test)
spec/mcpack-spec-v1.md       # v1 protocol + architecture reference (predates 2.0)
docs/                        # MkDocs site: index.md is the landing page; docs.md is a byte-for-byte copy of README.md (CI runs `cmp`; the docs deploy re-copies it), so README links to repo files are absolute GitHub URLs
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
- **Rulebook (2.0).** In enforce mode every tool needs an entry; measures and targets are read by the gate from the arguments; plan caps are secret. The rulebook is sealed in a manifest (`config.manifest = { file, hash }`) that pins every tool; inline rulebooks are refused outside tests, and a hash mismatch or tool drift stops startup. A rulebook needs `keys`.
- **Holds (2.0).** Held calls are sealed and run by the gate on approval, at most once, after re-checking plan, rules (FU-13: exactly the approved hold) and caller status; the agent's `hold_id` check-back never runs anything; uncertain runs become dead letters only an operator settles. Approvers use their own listener (Unix socket, POSIX) and audience.
- **The journal (2.0).** Enforce mode with a rulebook or a risk engine needs `journal.dir` (a local filesystem; Linux or macOS, Windows through WSL), `keys` and a manifest; the memory store is for MCPack's tests only (`src/state/test-only.ts`). Every copy of a deployment on one machine shares the journal: per batch, a copy takes the OS write lock (`node:sqlite`, held in a worker thread), catches up on the other copies' batches, appends, `fsync`s once for the queued calls and releases.
- **Single-copy duties.** `listener`, `events`, `drain`, `sweep` and `compaction` each run in one copy at a time: a 1 s heartbeat, a 5 s retry, and a paused holder taken over after 15 s of stillness on the steady clock. Each change of holder raises the duty's epoch, and every commit a duty makes expects the epoch record's version (its fence), so a copy that lost the duty can't commit.
- **Evidence before acting (2.0).** A call's `authorized` record is on disk before the tool runs, and a refusal's `denied` record before it is sent; the drain sends records to the sink off the call path. D9: at the buffer limit (256 MiB by default), under 64 MiB free or after a disk failure, calls that would run or be held get the generic refusal; nothing the journal accepted is dropped.
- **Compaction.** The compaction duty compacts when the file reaches 100 MiB and twice its last snapshot (also an hour after deleted sealed data, and daily), keeping both hash chains continuous. `journal.kept` waits for the sink ("evidence first").
- **State and time (2.0).** All state goes through the `StateStore` contract in CAS batches, with evidence and outbox records in the same batch. Gate time is the system clock in whole ms, never below its high-water mark, which the journal restores at startup and shares across copies; more than 5 s behind raises the clock alarm (D-18-51); `mcpack journal clock-reset` recovers from a forward jump.
- **Release guard: two switches.** `scripts/release-guard.mjs` runs first in `prepublishOnly` and publishes only when `package.json` has `mcpack.enforceReady` and `mcpack.sameUserCheckReady` both `true`. `enforceReady` is `true` (Phase 19); `sameUserCheckReady` stays `false` until Phase 21's separate-OS-user check, set with the board's OK. It can't stop `npm publish --ignore-scripts`.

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
npm run check:invisible      # no raw invisible or BiDi characters in tracked sources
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
- **v2.0 in progress.** Phase 17 merged (PR #1, `dfae37b`); Phase 18 merged (PR #3, 2026-12-09; `18-PHASE-GATE.md`); Phase 19 merged (PR #4, `b444e33`, 2026-12-11; `19-PHASE-GATE.md`). `main` carries 2.0 code while npm serves 1.1.1, and `package.json` stays at 1.1.1 until the release. Breaking changes and known limits: CHANGELOG "Upgrade notes (2.0.0 in progress)".
- **Next: Phase 20** (adapter conformance and the end-to-end example; ADR-004 revised to v1), not yet planned. Its carry list is in `19-PHASE-GATE.md` ("Phase 20 carry list", items 1–30), followed by Phase 21's (setting `sameUserCheckReady`).
- **One machine.** Every copy of a deployment must run on one machine and share `journal.dir` (D-19-44); copies on several machines would split caps, plans and holds. A cluster mode is the first item after 2.0.
- **Benchmark client.** The latency harness's client sends without a per-request abort signal (`--client-transport harness`, the default; `sdk` for comparison). SDK 2.4 composes `AbortSignal.any` per request, and Node 22's cleanup of those signals stalls the measured process (fixed in Node 24.16+ and 26.1+, not 22.x). Judged figures before `66638ac` used the SDK's transport as it is.
- 18-20 and 19-17 findings: Claude Desktop runs two copies of one stdio server, which now share the journal (RC19-1 and RC19-3 to RC19-6 PASS; RC19-2, Cursor, waived); after an MRTR approval the model never sees the hold.
- **WSL2 clock.** The board's WSL2 machine's wall clock steps back about 2.6 s every 32 s and its clocks run about 7% fast: time-based code and tests must not trust `Date.now()` (D-18-51; duties time stillness on the steady clock), and judged runs there read 7–11% long.
- Judged latency runs use Node 22.23.3 on an idle machine (limits D-18-47: no plan 1 / 2 ms, plan 1.5 / 20 ms at N=1 / 32; durable runs add 2 × `fsync_p99`, D-19-08). The judged durable run passed on 2026-12-10.
- 17-20 findings: (1) clients may skip `tools/list` (cached lists), so nothing may depend on it being called; (2) MRTR approvals are invisible to the model, so MCPack's audit log is the record; (3) Claude Code's MRTR form needs a required boolean toggled before Accept; (4) vague searches ("list available tools") return nothing.
- Docs deploy only on a published GitHub release: publishing 2.0.0 must include one.
- `npm audit --omit=dev` does not cover the SDK peers (they are also dev dependencies).
- Lessons from the retros: check MCP SDK conventions upfront; audit peer deps against actual imports before a release; close each milestone when it ships.

## Environment Variables
Runtime: **none required** by the library itself.
Harness: `STRIPE_SECRET_KEY` (passed through to spawned Stripe MCP process).
Docs deploy: `GITHUB_TOKEN` (provided by GitHub Actions).

Do NOT create, modify, or expose env vars without documenting in the PR and getting board approval.
