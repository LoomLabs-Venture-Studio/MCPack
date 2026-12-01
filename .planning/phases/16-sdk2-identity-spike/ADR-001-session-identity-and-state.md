# ADR-001: Session identity and state

**Status:** Proposed (the board accepts)
**Date:** 2026-12-01
**Phase:** 16, SDK 2.x and identity spike
**Depends on:** D6 (MCPack verifies callers, never issues identity) and D8 (one process, `StateStore`, durable file store), both approved 2026-11-30
**Threat model:** `16-THREAT-MODEL.md`, requirements R-1, R-2, R-3, R-8
**Evidence:** `16-SPIKE-REPORT.md`, questions 1, 2, 3, 9 and 10; `spike/results/q01-*.json`, `q02-*`, `q03-*`, `q09-*`, `q10-durability.json`

## Context

1. **There is no per-connection identifier on 2026-07-28.** On SDK 2.4.0, `ctx.sessionId` is `undefined` for 2026-07-28 requests over Streamable HTTP and over stdio, and no `Mcp-Session-Id` header arrives. Two different clients look the same to a handler, apart from the self-reported `clientInfo`. Only the 2025-era sessionful transport has a session ID, and a 2026-07-28 client can't connect to that transport at all (`q01-session-id.json`).
2. **v1.1's session bug reproduces on SDK 2.** With the v1.1 engine behind `createMcpHandler`, two 2026-07-28 clients both land in the `'__stdio__'` bucket, and client B gets `{name, loaded: true}` with no schema (`q03` `sessionBugOnSdk2.reproduced: true`).
3. **A verified token does reach the handler.** `verifyBearerToken` / `requireBearerAuth` → `req.auth` → `toNodeHandler(createMcpHandler(factory))` puts `AuthInfo` in both the factory context (`authInfo`) and the handler context (`ctx.http.authInfo`). This works for 2026-07-28 and 2025-era clients alike, including SDK 1.27.1 (`q02`). The SDK never verifies the token itself; `authInfo` is passed through as given.
4. **State that limits spending must survive a restart (D8),** and parallel calls must not race past a limit (`q09`, `q07`).

## Decision

### 1. Identity comes from the verified token, never from the transport

- Over HTTP, the caller is a `Principal` built from a **verified** `AuthInfo` (ADR-004 defines the type). Token verification is a pluggable `OAuthTokenVerifier`: the OIDC/JWKS adapter, outside core. Core ships only the mapping from `AuthInfo` to `Principal` and a static resolver.
- Over stdio, the caller is a configured static principal. One client per process makes this correct for stdio.
- The static resolver **refuses to start over HTTP** unless explicitly enabled, and enforce mode over HTTP refuses it outright (TM-03).
- **Budget identity** (`budgetKey`) is built from issuer, tenant, subject and client ID. It never includes `jti` or `exp`, so a token refresh keeps the same budgets (`q02`, "alice refreshed token"). Per-principal rolling caps can also be keyed at user level (issuer plus subject), so moving to a new client ID doesn't reset them (TM-04).
- MCPack never issues tokens, stores credentials or keeps an agent registry (D6).

### 2. No protocol sessions. Per-caller state uses server-minted handles bound to the principal (SEP-2567)

| Handle | Prefix | Purpose | Store | Lifetime |
|---|---|---|---|---|
| Session handle | `ses_` | Optional schema-delivery state for `search_tools` (`{loaded: true}` elision) | in-memory map with TTL; losing it only means schemas are sent again | sliding TTL, default 2 h (v1.1 value) |
| Plan handle | `pln_` | Binds a call to an approved plan (ADR-003) | `StateStore`, durable | plan expiry, at most 1 h by default |
| Hold ID | `hold_` | Identifies a held call or plan awaiting approval (ADR-003) | `StateStore`, durable | set by the server, default 24 h |

Rules for every handle:
- At least 128 bits of entropy from a CSPRNG. The prototype uses 192 bits (`randomBytes(24)`).
- Stored as a SHA-256 hash (plan and session handles) or as an opaque ID that is useless on its own (hold IDs). Never written raw to evidence.
- **Checked against the caller's principal on every call** (SEP-2567: "validate `(handle, auth_context)`"). A handle presented by another principal gets the same generic refusal as an unknown handle (`q09`, `q04`).
- Passed as ordinary tool arguments, which work in both protocol eras (`smoke-gate.json`).

### 3. `{loaded: true}` schema elision becomes opt-in

- By default, `search_tools` returns full schemas. There is no hidden per-connection state.
- A caller that passes a session handle gets elision for that handle only. A schema counts as delivered only when `search_tools` actually returned it to that handle. A direct call no longer marks a schema as loaded (this fixes `build.ts:179`).
- On stdio, an implicit single session may be kept (v1.1 behavior), because there is exactly one client per process.
- `search_tools` gains detail levels (names only, names with descriptions, full schemas) and a way to fetch one schema again explicitly (Phase 17).

### 4. `StateStore` (D8)

- **Interface:** `get` and an atomic **compare-and-set batch** (`commit`) that resolves only after the batch is durable. ADR-004 gives the TypeScript contract. Budgets, reservations, holds, approvals and rolling-cap counters are all written through CAS batches, so a shared-store adapter can implement the same contract later.
- **In-memory store:** tests and stdio only. Enforce mode over HTTP refuses to start with it.
- **File store:**
  - An append-only journal. Each record is a JSON line with a CRC32 (`spike/src/journal.ts`).
  - **Group commit:** one `fsync` covers every record appended while the previous `fsync` was in flight, with no added batching delay.
  - Node's `fs.fsync` is used. On macOS it issues `F_FULLFSYNC`, measured at 3.0 ms p50 against 0.04 ms for plain `fsync(2)` (`spike/bench/fsync-raw.c`, `spike/bench/fsync-node.ts`).
- **One journal for state and evidence.** The state store and the evidence buffer share one file, so the reservation and the "authorized" evidence record for a call become durable with a single `fsync`. ADR-002 records the latency evidence for this choice.
- **Single-writer lock.** An `O_EXCL` lock file holding the owner's pid is taken before recovery. A live owner means refuse; a dead owner means take over. Tested: refused while the writer was alive, taken over after `kill -9` (`q10-durability`). Supported on local filesystems only.
- **Recovery before accepting calls:**
  - Replay the journal into the in-memory view.
  - Truncate a torn tail.
  - **Refuse to start on corruption in the middle of the file.** The prototype currently truncates there; Phase 19 must change this (TM-41).
  - Reservations that have no commit record stay charged as uncertain (TM-16). Tested: after `kill -9` with 416 effects reported, recovery showed 416 used calls, 16 of them uncommitted and still charged.
- **Compaction** (snapshot plus truncate) is required before GA and is Phase 19 work. The spike didn't build it.

### 5. Keys

- The `requestState` HMAC key for MRTR may be per-process, because v2.0 runs one process (D8) and holds are durable through `hold_id`, not `requestState`.
- The argument-hash key comes from deployment configuration and is never written to the journal (TM-48).

## Alternatives considered

| Alternative | Why not |
|---|---|
| Keep keying state on the transport session ID | It no longer exists on 2026-07-28 (`q01`). Falling back to `'__stdio__'` is the bug (`q03`). |
| Use `requestState` as the session (the SDK migration guide suggests it for v1 session state) | `requestState` only lives across retries of one request, round-trips through the client and has a 10-minute default TTL. Cross-call state needs handles (SEP-2567). |
| Key state on self-reported `clientInfo` | Self-reported and not authenticated, and it collides across instances of the same client. |
| One implicit plan or session per principal | Breaks when one principal runs several jobs at once (`q09`). ADR-003 covers this. |
| Keep reservations in memory only | A restart refills every allowance (D8). |

## Consequences

- Phase 17 replaces `session.ts` keying with principal-bound handles and adds the `resolveIdentity` hook at the transport boundary.
- Phase 17's acceptance test 2 ("a handle minted for A is rejected when B presents it") is already shown in the prototype.
- Phase 18 and 19 build on the journal design. The two gaps they must close are mid-file corruption stopping startup, and compaction.
- MCPack 2.0 requires Node 20 or later, because SDK 2.x declares `engines.node >= 20`. ADR-002 covers this.
