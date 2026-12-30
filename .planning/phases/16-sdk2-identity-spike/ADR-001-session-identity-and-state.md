# ADR-001: Session identity and state

**Status:** Accepted (board, 2026-12-05). The full decision history is in this file: §8 lists every decision, all decided by the board, including those the red-team fix round added (A4.2; `spike/redteam/CONSOLIDATED-FINDINGS.md`), and the Revision sections at the end record each round.
**History:** Revised 2026-12-01 after the QA review, and 2026-12-05 to write in the board's decisions of that day: several server copies of one deployment (which revises D8), identity for 2025-era clients, and the sealed stored requests that run on approval needs. See "Revision" at the end; the open decisions are in §8. Revised in Phase 20 (2026-12-11): the gate-time rule in §4.4 and tests T-T1 and T-T2 now state D-18-51, which replaced red team RT-20's rule, and the Phase 20 revision at the end records what Phases 17 to 19 built and decided.
**Date:** 2026-12-01, revised 2026-12-05 and 2026-12-11
**Phase:** 16, SDK 2.x and identity spike
**Depends on:** D6 (MCPack verifies callers, never issues identity) and D8 (one process, a `StateStore` interface, a durable file store, a single-writer lock, recovery before accepting calls), both approved 2026-11-30. The board revised D8 on 2026-12-05: a deployment must work when the client starts several copies of the server (§4.7).
**Threat model:** `16-THREAT-MODEL.md`, requirements R-1, R-2, R-3, R-8, R-12, R-13, R-14, R-17, R-18, R-19, R-20, R-21, R-23, R-29, R-30, R-32, R-33, R-34.
**Evidence:**
- `16-SPIKE-REPORT.md`, questions 1, 2, 3, 9 and 10
- `spike/results/q01-*`, `q02-*`, `q03-*` and `q09-*`
- `q10-durability.json`
- `q10-lock-probe.json`
- the QA repros (F-1, F-2, F-3, F-6, F-12, F-13)
- the board's client runs, `board-desktop-d4.jsonl`, `board-cursor-d4.jsonl` and `client-first-message.jsonl` (several server copies; 2025-era clients)

**How to read this ADR.** It is a design document. Where the Phase 16 prototype differs from the design, §6 names the defect and §7 lists the test Phases 17–19 must pass. The prototype is not the design.

## Context

1. **There is no per-connection identifier on 2026-07-28.** On SDK 2.4.0, `ctx.sessionId` is `undefined` for 2026-07-28 requests over Streamable HTTP and over stdio. Two different clients look the same apart from the self-reported `clientInfo` (`q01`).
2. **v1.1's session bug reproduces on SDK 2:** two 2026-07-28 clients share `'__stdio__'` (`q03`).
3. **A verified token reaches the handler.** `verifyBearerToken` → `req.auth` → `toNodeHandler(createMcpHandler(factory))` puts `AuthInfo` in the factory and handler contexts. This works for 2026-07-28 and 2025-era clients (`q02`). The SDK never verifies the token itself.
4. **D8:**
   - Budgets, reservations and used approvals must survive a restart.
   - Only one writer may run, including during overlapping rolling deploys.
   - State is recovered before calls are accepted.
5. **The QA review showed that the prototype file store does not meet D8:**
   - its lock admits two writers (F-1)
   - a short write is acknowledged as durable (F-2)
   - mid-file corruption is truncated silently, allowing a double spend and a reused approval (F-3)
   - the file can't be reopened above 2 GiB (F-6)

   This revision specifies the design that does meet D8.
6. **Clients start several copies of a stdio server** (board runs, 2026-12-05). Claude Desktop starts at least two per launch, and with D8's single-writer lock the copy serving chats can be the one refused. The board revised D8 the same day: plans, holds, approvals, budgets, single-use grants, rolling caps and the evidence chain must stay correct and shared across copies of one deployment (§4.7).

## Decision

### 1. Identity comes from the verified token, never from the transport

- **Over HTTP**, the caller is a `Principal` built from a verified `AuthInfo` (ADR-004). Token verification is a pluggable `OAuthTokenVerifier` (an OIDC/JWKS adapter, outside core).
- **Over stdio**, the caller is a configured static principal. The static resolver refuses to start over HTTP unless explicitly enabled, and enforce mode over HTTP refuses it outright (TM-03; design, not yet executed).
- **`budgetKey`** is built from issuer, tenant, subject and client ID, never `jti` or `exp`, so a token refresh keeps the same budgets (`q02`). Per-principal rolling caps can also be keyed at the person level, through `userKey` (TM-04).
- **The person key** (board decision 2026-12-05 on red team RT-03). Some identity providers give the same person a different `sub` in each OAuth client (OIDC Core §8.1 pairwise subjects; Entra ID v2.0 is one), so issuer and subject don't identify a person across apps. The identity configuration therefore names, for each trusted issuer, a **stable person claim** (for example Entra `oid`), or supplies a `PersonResolver` hook. `userKey` is the issuer plus that value. A pairwise or per-app `sub` alone never qualifies: `sub` may be named only for an issuer the operator declares issues public subject identifiers to every client that reaches MCPack, and startup refuses it for an issuer whose discovery document lists only `pairwise`. Enforce mode refuses to start with a trusted issuer that has neither a person claim nor a hook, and a token lacking its issuer's person claim is refused at both endpoints. A static principal's person key comes from configuration. Self-approval (ADR-003 §5.2 rule 4), per-person rolling caps and the admission limits key on it.
- **No identity issuance.** MCPack never issues tokens, stores credentials or keeps an agent registry (D6).
- **One company per deployment in v2.0** (board decision 2026-12-05). Tenant claims are still verified, recorded and used to scope approvers, as canonical tenants qualified by each issuer's configured namespace (ADR-003 §5.2 rule 2; red team RT-24), but serving several companies from one deployment is a future feature.

### 1a. What identity holds for 2025-era clients (2026-12-05)

Claude Desktop and Cursor reach MCPack only through SDK 2.x's 2025-era fallback (ADR-002 §1). Identity is the same in both eras, because it never comes from the protocol handshake:

| | stdio | Streamable HTTP |
|---|---|---|
| Where identity comes from | The configured static principal, as on 2026-07-28 | The bearer token on every HTTP request, verified by the same `OAuthTokenVerifier` and mapped to the same `Principal`. Shown for SDK 2.x clients in legacy mode and SDK 1.27.1 clients (`q02`) |
| Session identifier | None is used. Each copy has its own connection, and copies share state through the journal (§4.7) | None exists: the stateless fallback mints no `Mcp-Session-Id` (`q01`). MCPack never keys identity or state on one |
| `clientInfo` and `initialize` capabilities | Self-reported. Never used for identity | Same |
| Plans, holds, budgets | Ordinary tool arguments bound to the principal, the same in both eras (`smoke-gate.json`; board runs) | Same |

**What is weaker on the 2025-era path, and why it is acceptable:**
1. **No MRTR or elicitation over HTTP.** The stateless fallback can't send requests to the client (`q04` M-A7). Holds use the check-back with `hold_id`, which is the baseline anyway (ADR-003 §5). This is a feature limit, not an identity one.
2. **On stdio, one static principal covers every agent in the client.** Claude Desktop's app-level and agent-pool copies run as the same configured principal, so they share one budget, and MCPack can't tell which of the client's agents made a call. That is equally true on 2026-07-28 stdio. `clientInfo.name` differs per copy, but it is self-reported and never used.
3. **2025-era clients that don't send an RFC 8707 resource indicator** get tokens without MCPack's audience, and the strict verifier refuses them. That is a compatibility limit that fails closed, not a weaker guarantee.
4. **Real clients with tokens are untested on either era.** The board's Desktop run used stdio (static principal), and its Cursor HTTP run used the test server's static principal over HTTP (`--static-principal-over-http`). Token handling on the 2025-era path is shown only with SDK clients (`q02`), and OAuth renewal on real clients wasn't run (report §4).
5. **The sessionful 2025 transport isn't used.** MCPack serves the 2025 era only through the stateless fallback. If a deployment turns on the sessionful transport, its session ID is still never used for identity or state.

So the gate's identity guarantees are the same for 2025-era clients; the gaps are a feature limit (item 1), a stdio property shared with 2026-07-28 (item 2) and a testing gap (item 4). TM-58 records this.

### 2. No protocol sessions. Per-caller state uses server-minted handles bound to the principal (SEP-2567)

| Handle | Prefix | Purpose | Store | Lifetime |
|---|---|---|---|---|
| Session handle | `ses_` | Optional schema-delivery state for `search_tools` | in memory, with a TTL; losing it only means schemas are sent again | sliding TTL, default 2 h |
| Plan handle | `pln_` | Binds a call to an approved plan (ADR-003) | `StateStore`, durable | plan expiry, at most 1 h by default |
| Hold ID | `hold_` | Identifies a held call or plan (ADR-003), and the agent's check-back (ADR-003 §5.5) | `StateStore`, durable | pending: set by the server, never later than the plan's expiry. Once final: with its result for the result retention period, then as a minimal tombstone until the later of that and its plan's expiry plus a margin (ADR-003 §5.5) |

Rules for every handle:
- **At least 128 bits from a CSPRNG.** The prototype's plan handles use 192 bits. Its hold IDs use only about 44 bits (`hold_` plus 11 hex characters of a UUID, QA L-5); that is a prototype defect (§6).
- **Stored as a keyed hash** (HMAC with the deployment key), or as an opaque ID that is useless without the principal. Never written raw to evidence.
- **Checked against the caller's principal on every call** (SEP-2567). Another principal's handle gets the same refusal as an unknown one (`q09`, `q04`).
- **Passed as ordinary tool arguments,** which work in both protocol eras (`smoke-gate.json`).

### 3. `{loaded: true}` schema elision becomes opt-in

- **Default:** full schemas, with no hidden per-connection state.
- **With a session handle:** elision applies for that handle only, and a schema counts as delivered only when `search_tools` returned it. This fixes `build.ts:179`.
- **On stdio:** an implicit single session may stay, because there is one client per process.
- **Detail levels** for `search_tools` and an explicit re-fetch come in Phase 17.

### 4. `StateStore` (D8)

#### 4.1 Interface

- `get`, plus an atomic **compare-and-set batch** (`commit`). ADR-004 gives the contract.
- `commit` resolves once the batch is durable, **unless the caller passes `durable: false`**. That option is used only for post-dispatch records (commit and "completed" evidence). Such records are queued in order and become durable with the next durable batch (§4.4).
- Budgets, reservations, holds, approvals and rolling-cap counters are all written through CAS batches.
- **Several copies of a deployment share one store** (§4.7). `commit` checks its `expect` versions against the journal's head under the write lock, after catching up on other copies' batches. `get` may be one catch-up behind; `get(key, {fresh: true})` catches up first.

#### 4.2 Stores

- **In-memory store:** tests only (revised Phase 21A, A-7: watch mode needs the journal too). **Enforce mode refuses it on every transport** (revised 2026-12-05; previously "tests and stdio only"). A client that starts several stdio copies would give each copy its own budgets and holds, which is option (iii) in §4.7. Decided by the board on 2026-12-05 (§8 decision 6).
- **File store:** an append-only, batch-framed journal holding state and evidence together, shared by every copy of the deployment on one machine (§4.7). One `fsync` per group commit covers the reservation and the "authorized" evidence record for every call in that copy's batch. The journal belongs on local, low-latency storage; the gate measures `fsync` latency at startup and warns above a configured ceiling (ADR-002 §3; board decision 2026-12-05).
  - Node's `fs.fsync` issues `F_FULLFSYNC` on macOS. Raw measurements (`results/fsync-raw.txt`): `F_FULLFSYNC` p50 3.9 ms and p99 6.4 ms, against plain `fsync(2)` at 0.019 ms p50 and 0.040 ms p99, which doesn't flush the drive cache.
  - ADR-002 records why the journal is shared.

#### 4.3 Write lock: an OS advisory lock taken for each write batch (revised 2026-12-05)

**Decision.**
- The file store takes an **OS advisory lock** (POSIX `fcntl` record lock) on a dedicated lock file next to the journal, before recovery and **for each write batch**: catch up, validate, append, `fsync`, release (§4.7).
- The kernel releases it when the process exits for any reason.
- **Until 2026-12-05** this design held the lock for the whole process lifetime, so only one process could write. The board runs showed that clients start several copies of a stdio server, and the board decided that a deployment must work with that (§4.7). The reasons below for an OS lock over a pid file or a lease still hold; only how long the lock is held changed.

**Justification, compared with a lease plus fencing epoch:**
- **Atomic.** The kernel grants the lock in one step. There is no "create the file, then write the pid" window, and no "read, unlink, create" takeover race (F-1: 24 of 40 trials with two writers when a stale lock file existed).
- **Nothing to go stale.** A dead process holds no lock, so no pid or liveness check is needed. That removes both container failure modes:
  - a live owner in another pid namespace looking dead
  - a restarted process that gets the same pid refusing to start forever
- **The same lock for every path.** The lock belongs to the file's inode, so every path that reaches the journal contends for one lock, whether through a symlink or a bind mount.
- **No write-after-expiry window.** A lease can be lost while its holder is paused (a GC pause, `SIGSTOP`, a VM freeze), and the holder can then resume and write; a plain file can't reject a stale epoch at write time. An OS lock can't be lost while the process is alive.

**Fencing, as defense in depth (revised 2026-12-05):**
- Each copy, when it opens, appends a `writer` record (writer number, random writer ID, start time) under the write lock. Every batch header carries the writer number.
- With several copies, writer numbers interleave in normal operation, so they no longer fence; they are for diagnosis. What detects a writer that bypassed the lock (an unsupported network filesystem, a bug) is **sequence continuity and the chain**: every batch is appended after its writer read the head under the lock, so two unserialised writers produce a repeated sequence number or a chain fork, and recovery **refuses to start** (T-L4).
- The earlier rule, "refuse to start if epochs go backwards or interleave", applied to one writer per process lifetime and is withdrawn.

**Mechanism without an npm dependency:**
- Node core exposes no `flock` or `fcntl`. Node's built-in `node:sqlite` does: SQLite's unix VFS takes POSIX `fcntl` locks. An exclusive transaction on the lock database holds an exclusive lock until it ends; an open read transaction holds a shared one. Phase 19 settles the exact SQLite calls for the write lock (exclusive, per batch), the presence lock (shared, for the copy's lifetime) and the duty locks (§4.7).
- It is available without a flag from Node 22.13. On Node 22 it prints an ExperimentalWarning; the newer Node on the test machine loads it without one.
- **Three requirements on the lock files for Phase 19** (red team RT-17; the first was already stated, and the red team reproduced all three failures with `node:sqlite`):
  1. **One opener per lock file, in a dedicated directory.** Lock files live in their own subdirectory of the journal directory, mode 0700. Each is opened by exactly one connection per process, owned by the lock module. Nothing else in MCPack opens, reads, copies or backs up anything in that directory, because a POSIX lock is released when the process closes *any* descriptor of the locked file, silently. Reproduced: an unrelated open and close in the holder's process let another process take the exclusive lock while the holder went on writing.
  2. **A shared lock is a read of a real table.** SQLite takes no shared lock for `SELECT 1` on an empty database file. Reproduced: a switching copy then took the exclusive presence lock while other copies were running. Each lock database is created with a table holding one row, in rollback-journal mode (never WAL, whose locking works differently), and the presence lock is a read transaction that reads that row.
  3. **The switch retry re-reads the journal's setting** on every busy retry (§4.7 item 10).

  At startup the lock module checks itself: a child process confirms that the presence lock it holds blocks an exclusive attempt.
- **No blocking wait.** `node:sqlite` can't block until a lock is free: a busy lock is retried after a sleep, by SQLite's busy handler (steps of 1, 2, 5, 10 ms and up) or by a retry loop as in `q10-lock-probe`. For a lock taken per batch, that sleep is added latency; T-M9 measures it (§4.7).

**Acquisition:**
- Retry with jitter until a deadline, closing the connection between attempts, so a failed attempt doesn't keep a shared lock that blocks the winner.
- At startup, past the deadline, refuse to start. For a write batch, the deadline is the durable-wait timeout (ADR-002 §3, D9): past it, the gated call gets the generic refusal.
- **Rolling deploys** (revised after QA NEW-M2). Copies of the same configuration generation run side by side, one batch at a time, without waiting for each other, so a code-only restart overlaps freely. A configuration change needs a higher generation. The new copies start alongside the old ones, and the old ones then drain their in-flight runs on approval and exit (§4.7 item 10). A copy with a lower generation, or the same generation with a different fingerprint, refuses to start.

**Evidence** (`spike/q10-lock-probe.ts`, `results/q10-lock-probe.json`; 6 processes starting at the same instant, 40 trials each):

| Lock | No lock file | Stale lock or previous holder exited |
|---|---|---|
| Prototype pid file (`journal.ts`) | 5 of 40 trials with more than one writer | 13 of 40 trials with more than one writer |
| OS lock (`node:sqlite`, retry loop) | 0 of 40 trials with more than one writer; 0 with none | 0 of 40 trials with more than one writer; 0 with none |

- Run-to-run variation for the prototype: QA measured 3 of 40 and 24 of 40 on the same race; an earlier run of this probe gave 4 of 40 and 23 of 40.
- An earlier version of the probe made a single attempt with no retry. It never admitted two writers, but left **no** writer in 22 of 40 trials with no lock file and 37–39 of 40 with a stale one. That run is not committed. It is why the acquisition loop with jitter is part of the design.
- A second opener through a symlink, while the lock was held, was refused.
- After `kill -9` of the holder, the next opener acquired the lock at once, with epoch 2.
- These trials measured **exclusive acquisition** with the lock held for the process lifetime. Per-batch use relies on the same exclusion, but how long a waiting copy takes to get the lock, and whether waiting copies are served fairly under load, is **not measured** (T-M9).
- **Not tested:** separate pid namespaces. That needs Linux containers sharing a volume. The lock lives in the shared kernel's inode, so the pid namespace is irrelevant by construction, but Phase 19 must test it (T-L1).

**Network filesystems.**
- The journal directory must be on a local filesystem.
- The store refuses to start when it can detect a network filesystem (NFS, SMB/CIFS, 9p, FUSE network mounts; `statfs` type on Linux).
- Elsewhere this is documented as unsupported.

#### 4.4 Journal write path

- **Framing.** Each group commit writes one **batch** = a header (magic, format version, writer number, first sequence number, record count, payload length, CRC32C of the payload) followed by the records. The writer number is the `epoch` field of `RecoveryReport` (§4.3).
  - Records carry a sequence number.
  - Limits: 16 KiB per record and 4 MiB per batch.
  - A batch is valid only as a whole.
- **All bytes or fail closed (F-2).**
  - An append writes the full batch, retrying a partial write from where it stopped.
  - A zero-byte write, `ENOSPC`, `EFBIG`, `EIO`, or any `fsync` error puts the journal into a **failed state**. Every waiting and later append is rejected, nothing is acknowledged, and the gate refuses gated calls (D9, enforce mode).
  - `fsync` is never retried after it fails.
  - Nothing is acknowledged before all bytes are written **and** `fsync` has returned success.
  - Leaving the failed state means a restart with recovery.
- **One ordered queue per copy.**
  - Records reach the disk in queue order. Sequence numbers and chain hashes are assigned when the batch is written under the write lock, after catch-up: in queue order within a copy, and in lock order across copies (§4.7).
  - **Decisions first** (red team RT-15). A batch that decides (an approver decision, a dead-letter action, the expiry sweep) is written ahead of batches that admit new plans and holds queued before it. Both are CAS batches on their own keys, and sequence numbers are assigned at write time, so the order between them doesn't affect correctness. Across copies, the admission limits (ADR-003 §3) bound how much work can compete with decisions.
  - A post-dispatch record (`durable: false`) is queued in order but doesn't start a flush of its own; the copy's next durable batch or an idle timer flushes it. This is the correct form of the "deferred completion" design in ADR-002. The prototype wrote such records ahead of records already queued, which broke the chain (F-4).
- **The write lock is held through `fsync`.** A copy releases it only after `fsync` returned success, so no copy appends behind bytes whose writer hasn't confirmed them.
- **A copy whose write or `fsync` fails stays alive in the failed state and keeps the write lock** (QA M3). It never acknowledges that batch or any later one, and never releases the lock, so no copy appends behind a batch whose durability is unknown. The other copies' writes wait until the durable-wait timeout and answer with the D9 generic refusal: the deployment fails closed until an operator restarts it. The failing batch N stays at the tail of the file, untouched, and the next startup repairs it like any other tail (§4.5). If the failed copy dies anyway (the client kills it, a crash), the kernel releases the lock. The next writer catches up, and its own `fsync` covers batch N's bytes again: if the device still fails, that `fsync` fails too and that copy enters the failed state in turn; if batch N was lost, the next startup finds the gap and refuses (§4.5).
- **Residual: Linux write-back** (QA second round, LOW-3). After a write-back error, Linux may drop the dirty pages and mark them clean. A later `fsync`, by the next writer or through another descriptor, can then succeed even though batch N's bytes never reached the disk. Batches appended and acknowledged after it then sit behind a hole that shows only at the next startup, which refuses (§4.5). MCPack can't detect this earlier. Recovering means restoring from backup, or accepting a truncation with the offline tool, which can discard acknowledged batches; the tool shows exactly which ones first (§4.5).
- **One hash chain over every record (F-12).** State records and evidence records are both chained, so editing a state record, for example marking a hold approved, breaks verification.
- **A second chain over evidence records alone** (red team RT-02). The sink receives evidence records but never state records, so the main chain's `prev` often points at a record the sink can't see, and it could neither verify what it holds nor notice a dropped record. Each evidence record therefore also carries `evidenceSeq`, contiguous over evidence records only, and `evidencePrev`, the `hash` of the previous evidence record. One `hash` per record covers both links. The sink can verify this chain by itself, so a dropped, reordered or altered evidence record shows there. It runs unbroken across compaction and switches (ADR-004 decision 9).
- **Checkpoints anchor both chains** in the checkpoint store, when the sink keeps one (ADR-004 decision 7): the journal head and its sequence number, the evidence head and its `evidenceSeq`, the policy hash and the hash setting. The evidence drain duty (§4.7 item 8) appends one after each acknowledged evidence batch, at most once per checkpoint interval (default 5 s), and at a clean shutdown. Startup checks the journal against the latest (§4.5).
- **Keyed hashes at rest (F-13).**
  - Every content hash written to the journal (hold content, arguments) is an HMAC with the deployment key. The one unkeyed digest that covers arguments, the approver statement's `requestDigest`, is salted per hold, with the salt kept only inside the sealed request (QA NEW-M1; ADR-004 decision 10; ADR-003 RA-9).
  - Principal keys in evidence records are pseudonymous (keyed). Raw subjects and the agent's goal text are stored only where an approver needs them, and they fall under the raw-data retention setting (L-14).
  - **Raw arguments at rest, sealed (2026-12-05).** To run a held call on approval, the gate stores its canonical request, and later its result, sealed with AES-256-GCM under the request key (§5), and deletes them when they are no longer needed (ADR-003 §5.3). The request of an `uncertain` run is kept longer, as a dead letter, until an operator settles it or the dead-letter retention ends (default 7 days; ADR-003 §5.10). They are the only raw arguments in the journal unless the deployment opts in to raw arguments in evidence.
- **The gate's time** (D-18-51, board 2026-12-09, which replaced red team RT-20's rule; D-19-18, D-19-19). Every expiry check, `CommitBatch.notAfter` included, and every record timestamp use the gate's time.
  - **The rule.** The gate's time is the system clock in whole milliseconds, never below the gate's high-water mark: the highest time the gate has used or read. There is no monotonic term, so a fast monotonic clock can't push it ahead. A backward clock step never un-expires a plan or hold, and timestamps never go backwards in the journal.
  - **Small steps.** While the system clock is at most 5 s behind the mark, the gate's time holds at the mark. Nothing is refused.
  - **The clock alarm.** When the system clock is more than 5 s behind the mark, the gate raises the clock alarm: a log line, a metric and a `clock` evidence record. Until the clock catches up, it refuses approval decisions, dead-letter actions, plan-gated calls and `declare_intent` with a temporary refusal. Holds stay pending, and nothing un-expires. The gate doesn't shut down: the operator decides from the alarm. Steps are detected backward only.
  - **Across copies.** Every batch header carries its writer's gate time. A writer catches up under the write lock before it stamps, so header times never decrease. Recovery and catch-up read every header's time, so the journal restores the mark at startup and shares it across copies. Copies must keep their clocks within 5 s of each other, a documented deployment requirement.
  - **A forward step** ages plans and holds early, which fails closed. The operator recovers with `mcpack journal clock-reset`, run with every copy stopped: it first expires everything already expired at the mark, then records a `clock` reset to the current time.
  - An item is expired from its `expiresAt` on (`now ≥ expiresAt`), and the store refuses a batch when `now ≥ notAfter`.
- **Hashes name their method (R-19).** Chain hashes and keyed hashes use the self-describing format in ADR-004 decision 9 (`<alg>:<hex>` and `hmac-<alg>:<keyId>:<hex>`), with SHA-384 as the default.

#### 4.5 Recovery before accepting calls

- **Streaming read.** The journal is read batch by batch, never with a whole-file read, so files above 2 GiB reopen (F-6).
- **Validation.** Every batch is checked for CRC, sequence continuity, chain continuity and duplicate JSON keys in records. A record with duplicate keys can only come from tampering, and it stops startup.
- **Definition of a torn tail** (F-3). Group commits are serialized: batch N+1 is written only after batch N's `fsync` returned. That holds across copies too, because the write lock is held through `fsync`, and a copy whose `fsync` failed never releases it (§4.4). So a crash or power loss can leave at most **one** incomplete or damaged batch, at the end. The bytes from the first invalid batch to the end of the file are a torn tail only if both of these hold:
  1. no valid batch with a higher sequence number appears anywhere after it, and
  2. their length is at most one maximum batch (4 MiB).

  A NUL-filled final block counts as a torn tail.

  Bytes inside the compaction snapshot the file opens with are never a torn tail: the snapshot is flushed whole before it replaces the journal, so one that isn't whole is damage. (2026-12-27, with the repair the board ordered; PR #34)
- **Repairing a torn tail.**
  1. Copy the discarded bytes to a quarantine file.
  2. Truncate.
  3. Append a `gap` evidence record (bytes discarded, last good sequence number) before accepting calls.

  Verifying the chain therefore shows the discontinuity. A truncated file never verifies as clean.
- **A batch left at the tail by a copy whose `fsync` failed** (§4.4) is handled the same way at the next startup: kept if it is complete and valid (its callers were never answered, so its reservations stay charged as uncertain), repaired if it is torn.
- **With several copies** (§4.7), a copy can die mid-batch while others keep running. The next copy to take the write lock finds the torn batch while catching up and repairs it exactly as above, under the lock. Recovery's other checks also run at that point for the bytes it reads; any damage that isn't a defined torn tail puts that copy in the failed state.
- **Every other kind of damage stops startup.** This includes:
  - an invalid batch followed by a valid later one
  - a tail longer than one batch
  - a non-empty file whose first batch is invalid (for example after a CRLF conversion)
  - a sequence gap
  - a repeated sequence number or a chain fork, which means two writers that weren't serialised (§4.3)
  - a journal behind, or diverging from, the latest checkpoint the checkpoint store acknowledged (below)

  Startup stops with a specific error, and the file is left untouched. The operator restores from backup, or uses an offline tool to accept the truncation, and that tool records the decision as a `gap` record. **Before it accepts a truncation, the tool lists every acknowledged batch it would discard** (QA second round, LOW-3): every complete batch after the damage was acknowledged to its callers, so it lists their sequence range and writer, and the calls, holds, approvals and budget changes they recorded. It proceeds only on the operator's explicit confirmation, and the `gap` record names the discarded range. The QA repro of mid-file corruption must be impossible: it refunded 36,000 against a 20,000 cap and used one approval twice.

  **The refusal message presents both recovery options** (board decision 2026-12-05). Startup still refuses, but it doesn't leave the operator guessing. The message, the same in every copy, contains:
  1. **What is damaged:** the journal file (relative to the journal directory), the byte offset, and the sequence number and writer of the first invalid batch.
  2. **The discard list:** every acknowledged batch that accepting a truncation would discard, with its sequence range and writer, and the calls, holds, approvals and budget changes it recorded, by ID only (no arguments or identities). It also gives a digest of that list.
  3. **Option 1, restore from backup,** with the exact command, for example `mcpack journal restore --journal <dir> --from <backup>`, then a restart.
  4. **Option 2, accept the listed truncation,** with the exact command, for example `mcpack journal accept-truncation --journal <dir> --after-seq <n> --discard-digest <digest>`. The tool quarantines the discarded bytes, truncates, and writes the `gap` record naming the range. If the journal no longer matches the listed digest, it refuses, so the operator can only accept the truncation they were shown.

  Phase 19 fixes the command names. The principle stands: the refusal names the damage, shows what each option costs, and gives a command for each.
- **Checking against the checkpoint store** (red team RT-02; when the sink keeps checkpoints, ADR-004 decision 7). After the local validation above, in this order:
  1. **Read first.** Read the store's latest checkpoint for this deployment (`CheckpointStore.latest`). A read that fails or times out refuses startup. Nothing is re-sent before the comparison: re-sending first would let an older, internally valid journal re-anchor itself.
  2. **Compare.** With L that checkpoint, startup refuses if the journal ends before `L.seq`, or its evidence chain before `L.evidenceSeq` (an acknowledged tail was lost, or an older journal was restored); if the record at `L.seq` has a hash other than `L.head`, or the evidence record at `L.evidenceSeq` one other than `L.evidenceHead` (a rewrite, even one of the same length); or if the setting computed for `L.seq` differs from `L.setting`. If compaction has removed `L.seq` from the journal, the file it replaced, kept beside it (§4.6), must verify from L to the snapshot's link and reproduce the snapshot's state records. If the kept file was deleted on schedule (§4.6 step 4, decision 9), an `alarm_gap` record must name exactly that stretch, and startup goes on with the stretch unverified; otherwise, with the kept file missing or failing to verify, startup refuses.
  3. **Then extend.** Only then does the copy append what the store hasn't acknowledged (a first checkpoint, a switch announcement, a compaction restatement, or its current head), each naming L as its predecessor. The store appends only while L is still its latest; on a conflict the copy reads again and repeats from step 2. So the store holds one chain of checkpoints, each extended from a head a copy verified.

  **What it can't see:** records after the latest acknowledged checkpoint. A rewrite of that tail is undetectable until a checkpoint covers it: at most the checkpoint interval plus the sink's lag (threat model §4, residual 2). The refusal names the comparison that failed; recovery is a restore from backup, or an operator's explicit decision recorded as a `gap` with the offline tool.
- **Uncertain reservations.** Reservations without a commit record stay charged as uncertain (TM-16; `q10-durability`). A reconcile path settles them (ADR-003).

#### 4.6 Size limits and compaction (F-6)

- **Caps on caller-controlled fields.** No persisted field is unbounded.
  - Tool names: 128 bytes. A longer or unknown name is recorded as a keyed hash under the content key (§5) plus its length, never raw.
  - Goal text: 500 characters.
  - Facts: at most 1 KiB serialized (`PERSISTED_LIMITS.factsBytes`). A fact value that would push them over is stored as a keyed hash under the content key plus its byte length, marked truncated (`TruncatedFact`), the same way as an over-long tool name (QA second round, LOW-1; CTO default). Values are replaced longest first until the facts fit, but **only a value longer than its truncated form, and never a mandatory fact such as the target**; if the facts still don't fit, the call is denied, not held (board decision on red team RT-10: replacing a short value with a `TruncatedFact` of about 149 bytes made the facts bigger). A hold statement binds a truncated fact by its keyed hash.
  - Engine output (QA second round, LOW-4): at most 16 fired rule IDs of at most 64 bytes, and at most 16 scores with keys of at most 64 bytes. More is an engine error, which fails closed like an engine throw.
  - Identity: a delegation chain of at most 8 hops, each subject at most 256 bytes; a longer one refuses the token (the depth limit of TM-06). Role names, including `approverRole`, at most 64 bytes; a longer one is a configuration error at startup, and a `RoleMapping` that returns one at run time gives no role.
  - **Operational metrics for the caps** (board decision 2026-12-05). The gate reports counts of shortened facts (`TruncatedFact`), of `record_too_large` refusals (at hold time and at decision time), and the distribution of persisted record sizes. It warns when sizes approach the caps, for example when the p99 record size passes 80% of the record limit, or facts, attestations or held requests often come within 10% of theirs. This shows a deployment drifting toward refusals before callers meet them.
  - Records over 16 KiB are rejected before they are queued. A call whose worst-case `authorized` record wouldn't fit is denied when the hold would be created (`record_too_large`; ADR-004 decision 12).
- **Compaction is required before the first gated release** (previously "before GA"). Periodically, under the write lock, by the copy that holds the compaction duty (§4.7); the other copies notice the replaced file and reload it (§4.7 item 9):
  1. Write a snapshot of the **whole live state view** to a new file, with its own chain head: every key the store holds at that moment, so nothing the gate reads is lost (QA second round, LOW-2). These are named explicitly because each is easy to miss: plans (a plan the expiry sweep closed is dropped unless a dead letter refers to it; red team RT-15); holds that aren't final, including dead letters with their execution history (ADR-003 §5.10), and final holds as minimal tombstones until the tombstone's end (ADR-003 §5.5), so a decided hold stays decided (T-R1); the hold dedupe index entries (ADR-003 §5.1); sealed requests of holds that aren't final; sealed results within their retention; the seal counter of every request key still in use, one per key (ADR-003 §5.3; red team RT-23); open and uncertain reservations; rolling-cap windows; undelivered hold events with each subscriber's acknowledged position and backlog (ADR-004 decision 11); the sink's acknowledged position; and the highest writer number with the highest configuration generation and its fingerprint (§4.3, §4.7 item 10), so neither restarts from zero. Deleted keys (sealed requests, results, ended tombstones) are not carried over, which is what removes their bytes from the disk (ADR-003 §5.3). Holds and plans closed at a switch of method or content key, and the grants tied to those holds, are dropped, never rewritten (ADR-004 decision 9). Dead letters carried across a switch keep their old tags, and the snapshot restates the `carried` list that names them (ADR-004 decision 9; red team RT-16).
  2. `fsync` it. Hard-link the current journal to a **kept** name next to it, then `rename` the snapshot over the journal path, and `fsync` the directory. (A crash between the two leaves both names on the old file; startup removes the extra name.)
  3. Restart the journal from the snapshot. The snapshot's first record is a `checkpoint` whose `nextHash` restates the active method and key IDs: a restatement, not a switch. It links to the head of the journal it replaces, not to zero (`prev`, and `evidencePrev` to the replaced journal's last evidence record), and the method for every record after it is computed from it. The restatement is appended to the checkpoint store, and startup compares with the store as §4.5 says (ADR-004 decision 9).
  4. **Delete the kept file once the store acknowledges the restatement** (red team RT-02). Until then it is what lets a restart verify the snapshot against the latest acknowledged checkpoint, which may predate the snapshot (§4.5 step 2). The snapshot's state records are a deterministic function of the state at the replaced head, so a restart can rebuild them from the kept file and compare. Without a checkpoint-capable sink the kept file is deleted at once. **While the store is unreachable, the raw-data deadline wins** (board decision 9, §8): once the deleted sealed data in the kept file reaches the deadline compaction serves (at least daily; ADR-003 decision 5), the kept file is deleted on schedule. The gate then writes an `alarm_gap` evidence record naming the stretch of history the tamper alarm can no longer verify: from the store's latest acknowledged checkpoint to the head the snapshot replaced. The record reaches the sink like any evidence, so the gap shows in the store's history once the store is back. **Never on a guess** (added 2026-12-28, PR #42): a kept file is deleted only when the two files show that it is the one this compaction replaced and nothing waits for it, or that the journal holds everything in it; any other is renamed by the next compaction, never deleted. Evidence the drain went past without sending it, because the file was away or damaged then, is not sent, whatever the sink acknowledged after it. A kept file that is there but can't be read refuses startup.

  Evidence the sink has acknowledged can be dropped from the local buffer. Committed and reconciled `op:` records are pruned.
- **Space reserved for refusals.** Disk space is reserved for refusal and gap records (D9).

#### 4.7 Several copies of one deployment (2026-12-05; revises D8)

**What changed.** D8 (2026-11-30) said v2.0 runs as one process per deployment, and §4.3 held the journal lock for the process lifetime. The board runs showed that clients start several copies of a stdio server:
- **Claude Desktop 18.35363.2 starts at least two per launch:** an app-level copy (`clientInfo.name` `claude-ai`) and a shared agent-pool copy (`local-agent-mode-<server>`). Regular chats use the pool copy. With the lifetime lock, one copy got `LockHeldError`; in Desktop v1 run 1 that was the pool copy, so the tools were missing from chats (`board-desktop-d4.jsonl`; the server log shows the `claude-ai` copy held the lock).
- **Cursor 3.33.23 did the same:** the protocol probe saw two copies at once (`cursor-vscode` and `Cursor`; `client-first-message.jsonl`), and an unscored attempt at the connect-only check had a second copy refused with `LockHeldError` (raw log, not committed, because run folders hold local approver tokens).

On 2026-12-05 the board decided that a deployment must work when the client starts several copies, and that plans, holds, approvals, budgets, single-use grants, rolling caps and the evidence hash chain stay correct and shared across copies of the same deployment.

**Terms.** A *deployment* is one journal directory, with one rulebook and one set of deployment keys. *Copies* are processes started from the same configuration that open the same journal directory on one machine. Copies on several machines are not covered; they still need a shared-store adapter (v2.x).

**Options evaluated**

| | (i) Shared journal, OS write lock per batch | (ii) Thin relays to one local gate process | (iii) State per copy |
|---|---|---|---|
| How it works | Every copy opens the same journal. Each write batch takes the write lock, catches up on batches other copies wrote, checks its CAS expectations against that head, appends, `fsync`s and releases | The first copy, or a separately started daemon, is the gate and holds the lifetime lock. Later copies pass their stdio traffic to it over a local socket | Each copy has its own journal (the workaround used in the board runs) |
| Budgets, caps, single-use grants | Correct: every CAS is checked under the lock against the latest head | Correct: one process | **Wrong:** each copy has its own allowance, so N copies give N budgets |
| Plans, holds, approvals | Shared | Shared | **Split:** a handle or hold made in one copy is unknown in another, and the approver has to reach the right copy |
| Evidence chain | One chain, in lock order | One chain | N chains with no common order |
| Restart | Unchanged | Unchanged | A copy finds its journal again only if its folder name is stable; client-assigned process IDs aren't, so a restart refills budgets |
| New moving parts | Per-batch locking, catch-up reads, elections for single duties (item 8) | A long-lived process the client doesn't manage: it outlives the client, holds upstream credentials, and needs failover and relay–gate version checks | None |
| When one process dies | Only that copy's in-flight calls are affected | Every client loses its tools until a relay restarts the gate; every in-flight call becomes uncertain | Only that copy |
| Latency | A lock round-trip and a catch-up check per batch (microseconds when uncontended). Under load from two busy copies, a batch may wait for the other copy's `fsync` (item 11) | One socket hop (tens of microseconds); one group-commit queue for every client | Unchanged |
| Security surface | Unchanged: local files | A new local socket. Node core can't check the connecting process's user, so it depends on directory permissions | Unchanged |

**Recommendation: (i).**
- Every copy stays independent and correct on its own, and correctness rests on the CAS contract `StateStore` already has.
- (ii) keeps ADR-001's single-process design intact, but adds a process the client doesn't manage and a new local IPC surface. It is the fallback if T-M9 fails.
- (iii) is rejected: it splits budgets, holds and approvals, and forks the evidence chain.

**Decided by the board on 2026-12-05** (§8 decision 5): (i), with (ii) as the fallback, and T-M9 decides between them, because (i)'s lock-handoff latency through `node:sqlite` hasn't been measured yet.

**How (i) works**

1. **Locks.** All are OS advisory locks through `node:sqlite` (§4.3), each on its own lock file next to the journal.
   - **Write lock:** exclusive, held for one batch: catch up, validate, append, `fsync`, release. Never held across an upstream call, a network wait or a sink acknowledgement.
   - **Presence lock:** shared, held by every copy for its lifetime. Taken exclusively only for a hash-method switch (item 10), so a copy can tell whether it is alone.
   - **Duty locks:** exclusive try-locks, one per single duty (item 8).
   - **Handover lock** (added 2026-12-28, piece 22-23): exclusive for a newer version that takes the journal over (item 13).
2. **Catch-up and stale reads.**
   - Each copy keeps its own in-memory view of state and remembers how far into the journal it has read.
   - Under the write lock it reads any batches other copies appended, validates them as recovery does (CRC, sequence continuity, chain), and applies them before checking its own batch's `expect` versions.
   - `get` may be one catch-up behind other copies. That is safe: every decision that spends or consumes something (reservations, caps, hold transitions, grants) is a CAS batch, so a stale read can only make `commit` fail with a conflict and retry, never lose an update. `get(key, {fresh: true})` catches up first without the write lock; it reads only complete, valid batches and never repairs.
   - **Fresh before reads that carry authority** (red team RT-12). A request that writes catches up under the write lock anyway. A request that only reads doesn't, so before answering an approver API list or lookup, a dead-letter view, a check-back or `search_tools`, a copy catches up as `get(…, {fresh: true})` does, including the journal file's identity (item 9) and the highest configuration generation (item 10). Otherwise a copy that only serves reads would never notice a newer configuration and would keep answering under the old roles.
3. **Sequence numbers and the chain** are assigned when a batch is written under the lock (§4.4), so one chain runs through every copy's records in lock order.
4. **Fencing.** Sequence continuity and the chain detect an unserialised writer; the writer number in each batch is for diagnosis (§4.3).
5. **Recovery.**
   - At startup a copy takes the write lock, validates the whole journal (§4.5), repairs a defined torn tail, writes its `writer` record and releases the lock. Other copies may be running; they wait only for that batch.
   - At most one batch can be torn: the one being written when its writer died. The next copy to take the write lock repairs it during catch-up (§4.5).
   - The startup check against the checkpoint store (§4.5) runs in every copy. A copy whose append conflicts, because another copy appended first, reads the store again and repeats the comparison.
6. **Crash of the lock holder.** The kernel releases the write lock when the process dies. The batch it was writing is either complete and valid, or torn and repaired by the next writer. Its callers were never answered, so nothing was dispatched for it; reservations in a complete batch stay charged as uncertain (TM-16). A copy whose `fsync` fails does not exit: it stays in the failed state and keeps the write lock, so the other copies refuse gated calls after the durable-wait timeout (D9) until a restart, and its batch stays at the tail for normal repair (§4.4, §4.5).
7. **A stalled lock holder** (a GC pause, `SIGSTOP`, a VM freeze) blocks every copy's writes, not only its own. The lock is held only for append and `fsync`, and the durable-wait timeout (ADR-002 §3, D9) turns a long wait into the generic refusal. This is a liveness risk, not a safety one: no copy can write without the lock (TM-57).
8. **Single duties.** Some work must happen once per deployment, not once per copy. Each duty belongs to the copy that holds its duty lock; when that copy exits, another takes the lock and the duty:
   - draining evidence to the sink, recording its acknowledgements, and appending checkpoints (§4.4)
   - delivering hold events (ADR-004 decision 11)
   - the expiry sweep: holds, plans, and held calls whose run passed its deadline (ADR-003 §5)
   - compaction
   - the approver API listener (ADR-004 decision 10), on its Unix socket by default or on a TCP port. A duty lock decides which copy listens; on TCP the bind also fails for a second binder. Other copies retry every few seconds.

   **A paused duty holder is replaced** (red team RT-15). A process paused by a debugger, `SIGSTOP` or a VM freeze keeps its OS locks, so waiting for it to exit could leave a duty, including the approver listener, stuck indefinitely. So the holder touches a heartbeat file per duty every second (liveness only, never `fsync`ed). A copy that finds the heartbeat older than the duty's liveness timeout (default 15 s) while the duty lock is still held takes the duty over: it writes a new duty epoch to the duty's state entry in a CAS batch, runs the duty without the OS lock, and takes the lock once it is free. Whoever takes a duty, by lock or by takeover, writes a new epoch. A holder that resumes catches up before its next duty action (item 2), sees a newer epoch, stops the duty and releases its lock. Every duty is safe to run twice (below), so the overlap does no harm. The approver listener on a Unix socket is taken over by removing the socket file only after a health request to it times out, then binding again; the paused process's listener can no longer be reached by path, and it closes it on resume. On opt-in loopback TCP the paused process keeps the port, so takeover can't happen there, and the docs say so. The write lock is never taken from a live process: that stays a liveness risk (item 7).

   **Duty holders poll** (red team RT-12). A copy that holds a duty catches up at least once per duty retry interval, even with no requests to serve, so a newer generation makes it give up its duties within seconds (item 10).

   A duty run twice by accident does no harm: sink writes and event deliveries are idempotent, a checkpoint append that loses a race conflicts and is retried from a fresh read, and the sweep's changes are CAS batches.
9. **Compaction** (§4.6) runs under the write lock. It writes the snapshot and renames it over the journal path. Every copy, after taking the write lock, compares the journal path's file identity (device and inode) with its open descriptor; if compaction replaced the file, it reopens it and rebuilds its view from the snapshot before writing. Lock files are never replaced, so the locks are unaffected.
10. **Hash-method or key switch, and other configuration changes.** A switch (ADR-004 decision 9) happens only at startup and only when the switching copy is alone:
    - **Lock order** (QA L12). Before taking any presence lock, a starting copy reads the journal's active setting from complete batches, which needs no lock. If its configured setting differs, it asks for the presence lock **exclusively**, retrying with jitter until a deadline, and never takes the shared lock first. If it already holds the shared lock when it finds that it needs a switch, it releases the shared lock first and then asks for the exclusive one. Two copies that each held the shared lock and asked to upgrade would wait on each other forever. If other copies are running, the exclusive lock can't be had, and the copy refuses to start with a message telling the operator to stop them (for a desktop client, restart the client).
    - Holding it, the copy runs the startup switch batch exactly as decision 9 says (closing records, announcing checkpoint, sink acknowledgement, then serving), then releases the exclusive presence lock and takes the shared one. No other copy can write between the checkpoint and the acknowledgement, because no other copy is running.
    - A running copy that finds, while catching up, a `nextHash` different from its own configured setting stops writing (failed state), refuses gated calls and exits. A copy started later with the old configuration refuses to start, because the one-way rule forbids switching back.
    - When a client starts several copies at once after a configuration change, they race for the exclusive presence lock. One switches; the others then find the journal already on their configured setting and start normally. **How they find it** (red team RT-17): on every busy retry for the exclusive lock, a waiting copy re-reads the journal's active setting from complete batches; once it equals the copy's own, another copy has switched, so the copy leaves the loop and starts normally, with the shared lock. Without the re-read, the losing copy retried until its deadline and refused to start, on every key rotation (reproduced with two copies).
    - **Configuration generation and fingerprint** (QA M4, NEW-M2). The operator sets a **configuration generation**, an integer that only goes up: it is raised with every configuration change. Each copy's `writer` record carries the generation and a fingerprint of the configuration: a digest over the generation, the policy hash, the active hash method and key IDs, the request-key IDs, the `requestState` and webhook key IDs, and the approver rules (approver and dead-letter roles, self-approval allowances, the caller-status hook and its timeout). **Since the red-team fix round (RT-12)** it also covers what decides authorisation and where calls go: a digest of the role mapping configuration; of the identity configuration (trusted issuers, audiences, key locations, claim mapping and tenant namespaces); of the upstream routes and the references to their credentials; the deployment ID and the checkpoint store's location; the evidence profile (ADR-004 decision 7, red team RT-26); and a **key check value** for every key ID, a one-way value computed from the key under a fixed label, never the key, so two copies whose key IDs match but whose keys differ get different fingerprints. A role mapping, identity resolver or caller-status hook supplied as code carries a version string, which the fingerprint includes; the operator changes it whenever the code's behaviour changes. `RecoveryReport.configGeneration` and `configFingerprint` report them. The deployment's current configuration is the one with the **highest generation** in the journal, not the one started last. (The earlier rule, "the copy started last wins", let a stale start roll the configuration back and let copies with different configurations evict each other in turn.)
    - **At startup,** under the write lock, a copy compares its generation with the highest in the journal (CTO default accepted by the board on 2026-12-05, §8 decision 7):
      - **Lower:** it refuses to start, so a stale start can't roll the configuration back. Running copies are untouched.
      - **The same, with the same fingerprint:** it starts normally.
      - **The same, with a different fingerprint:** it refuses to start and evicts no one. Two configurations claiming one generation is an operator error; refusing it is what stops copies from flapping. The message tells the operator to raise the generation.
      - **Higher:** it starts, and its `writer` record makes its configuration current.
    - **Older copies drain, then leave.** A running copy that finds a higher generation while catching up at once stops deciding approvals, stops accepting new gated calls (they get the generic refusal) and gives up its duties, releasing its duty locks and the approver listener. It also refuses the reads of item 2 (approver API lists and lookups, dead-letter views, check-backs, `search_tools`), with the generic refusal or a 503 on the approver API, because it would answer them under the old roles (red team RT-12). It finishes what it already started: gated calls in flight, and **runs on approval in flight**, whose outcomes it records as usual. A run still unfinished at its execution deadline becomes `uncertain` as usual. Only then does it exit, because two rulebooks must not decide side by side. The client or a supervisor restarts it with the current configuration.
    - **An unknown request-key ID is not a broken request.** A copy that meets a sealed request under a key ID it doesn't have refuses that decision (`request_key_unavailable`) and leaves the hold `pending`, so a copy with the key can decide it later. `request_unreadable` is final and reserved for a request that fails to open under a key the copy has, or fails the content-hash check (ADR-003 §5.4).
11. **Latency.**
    - Uncontended, a batch adds one lock round-trip and a catch-up check: a `stat`, and a short read if another copy wrote.
    - Under load from two busy copies, a batch can wait for the other copy's in-flight `fsync`. ADR-002's budget (1 ms + 2 × fsync_p99) already allows one such wait. Each further busy copy can add one more. In the observed clients one copy serves the chat and the other is mostly idle.
    - The risk is the wait itself. `node:sqlite` has no blocking lock wait (§4.3), so a waiting copy sleeps and retries, and the sleep can add most of an `fsync` on top. T-M9 measures it. If the wait adds more than half of fsync_p99 at p99, the write lock needs a blocking wait (a native addon, §8 decision 1's alternative), or the board falls back to (ii).
12. **What this changes in ADR-001's single-process assumptions**

| Assumption until 2026-12-05 | Under (i) |
|---|---|
| One writer for the process lifetime (§4.3) | One writer per batch; copies take turns |
| The in-memory view is the truth | Each copy's view is a cache. The journal is the truth, and CAS checks against its head under the lock |
| Recovery runs once, at startup | Also at every lock acquisition, for the bytes other copies added |
| One ordered queue assigns sequence numbers | Each copy queues in order; sequence numbers and chain links are assigned under the lock (§4.4) |
| The fencing epoch detects a second writer | Sequence continuity and the chain do; the writer number is diagnostic (§4.3) |
| Background work runs in the one process | Single duties, held by duty locks (item 8) |
| A per-process `requestState` key is enough (§5) | The key comes from deployment configuration, shared by every copy (§5) |
| Session handles (`ses_`) live in memory | Unchanged, per copy. A copy that doesn't know a handle sends full schemas, the documented fallback (§2) |
| Compaction rewrites the only open file | Copies detect a replaced file and reload (item 9) |
| The in-memory store serves stdio | Not in enforce mode: with several copies it would be option (iii) (§4.2) |

13. **A newer version takes the journal over** (amendment of 2026-12-28, piece 22-23, approved by the user that day). A version that writes a journal format the running copies can't read must be alone when it writes the first batch of it. Until then its only way was the operator, who had to stop every older copy. The `handover` lock says it instead: whoever holds it exclusively is about to write the journal in a way another copy may not be able to read. It is a lock and not a record, because a lock ends with its holder: it can't go stale, get into a snapshot or need a format. Item 6 and the rule that a copy which meets a newer format keeps the write lock are unchanged.
    - **The older copy's side** ships from 2.0 on (`src/journal/handover.ts`).
      - A look takes the lock shared and lets it go at once. *Held* means busy at every try for 500 ms: a moment's busy answer can be a newer copy that finds nothing to take over. The lock's file is put in place whole, because SQLite also answers busy while another process makes a lock's table (seen in 40 of 40 pairs of processes). Where the disk has no hard links, the file is made in place; until it is whole (SQLite's rollback journal lies beside it) a busy answer isn't a hold, however slow the disk. A `handover.lock.<uuid>` that a killed start left is removed by a later one, once the lock's file is there: from then on nobody can put another in its place, so nobody needs it.
      - A running copy looks every 4 s, whatever duties it holds and also in the failed state, never on a call's path. Held: it drains as for a higher generation (item 10), and never goes back. A copy still starting finishes its start first; its first look follows at once. One that switches keys holds `presence` alone meanwhile: it looks again between letting it go and taking it back, and refuses then.
      - A drain, for either reason, finishes everything the gate took before it began, also a call or an approval whose `authorized` record is still on its way to the disk. Until this piece it counted tools already called only, and closed the journal under such a call (3 of 97 rounds of the long run).
      - The answers leave too (QA of #66): the approver's listener stops listening at once but answers what it has begun, and the copy exits only when what was written to stdout and every HTTP response begun are out of the process, or 5 s after a caller stopped reading. It lets its locks go first, so that a caller never keeps the newer version waiting. `destroy()` does the same within its `timeoutMs`.
      - A starting copy looks before it takes the presence lock, and refuses. The offline commands that write do the same.
      - It never takes the lock exclusively.
      - A start, and the offline commands that write, look for a batch of a newer format by reading alone, before they take any lock: the file's first header, then its last 4 MiB and 44 bytes. What a look can't tell is decided under the write lock (added 2026-12-30, approved by the user; built in #87).
    - **The newer version's side** is a set of rules until a version needs it; `test/support/newer-build.ts` is the only code of them.
      1. **Only for a format change.** It takes the lock only when the journal holds no whole batch of its own format. Every older copy leaves for good when it sees the lock, so it is never used for a configuration change, a key switch or an ordinary start. A torn batch of the new format doesn't count: an older copy may have cut it off and gone on.
      2. **`handover` first,** exclusively, tried again with jitter. On every busy try it reads the journal's format again (as RT-17's loop does), since another newer copy may have finished. Once it holds the lock it reads the format once more, and lets go at once if there is nothing left to do.
      3. **Then `presence`,** exclusively and never upgraded from shared, tried again with jitter until a deadline. The deadline is longer than an older copy may need: its look (4.5 s), the longest `handlerTimeoutMs`, 5 s, and four times `durableWaitTimeoutMs` (the `authorized` record, the late answer, the duties, the close); 60 s covers the defaults (47.5 s). QA measured 22.3 s with 4 s and 3 s, where the sum is 25.5 s. A longer `durableWaitTimeoutMs` or `handlerTimeoutMs` needs a longer deadline. A client may give up on a server that takes that long to start; idle older copies leave within 5 s.
      4. **Past the deadline it refuses** and lets both go. It names the processes that still hold `presence`. The journal's `writer` records have no process ID, so it asks the operating system (`/proc/locks` by the file's inode; `lsof` on macOS); the older copy's own lines give its writer number with its pid.
      5. **With both held** it runs the lock self-check, recovers the journal and writes the first batch of the new format, its `writer` record, to the disk.
      6. **From exclusive to shared:** it lets `presence` go and takes it shared, and only then lets `handover` go. An older copy that gets `presence` in between finds a whole batch of the newer format and refuses, and writes nothing.
      7. **A newer copy that lost the race** (a desktop client starts two) finds its own format in the journal and starts normally, but first waits for `handover` to be let go, so that it doesn't take its sibling's hold for a still newer version's.
      8. **Where an older copy finds the new format** (added 2026-12-30, approved by the user). A header of the new format is the file's first, or starts within the file's last 4 MiB and 44 bytes, with the marker and the 44-byte header unchanged. So until its first compaction the newer version writes no batch longer than 4 MiB of payload and reserves no space behind its last batch. Otherwise an older copy still refuses, but takes the write lock to find out, at every start.
    - **2.0's own format 3 was written without this side** (#95; approved by the user, 2026-12-30). No released version has a journal, so nothing released is older than 2.0. Development builds of 2.0 that write format 1 or 2 are stopped first (`docs/journal.md`). The first version that needs this side is the next one that changes the format.
    - **When the newer copy dies on the way,** its locks go with it. Before the first whole batch, older copies can start again and the next newer start begins anew; a torn first batch is cut off by whoever recovers next, or refused by an older copy as a newer format. After it, older copies refuse.
    - **Who can take it:** whoever can write in the journal's directory, the same trust as for the write lock.

**Wrap and build mode.** MCPack's own state is shared across copies. The wrapped or built server's own in-memory state, if it keeps any, is still per copy; MCPack can't share it, and the docs say so.

#### 4.8 Enforce mode requires a separate OS user (board decisions 2026-12-05, red team RT-01)

**The finding.** An agent that can run shell commands as the gate's OS user has operator power over everything the gate keeps on that machine. With one forged journal line, and no credential, the red team approved its own hold and refilled a spent plan (`redteam/d-shell-agent.ts`, D-2). The content and request keys come from configuration that user can read, so it can also rewrite the chain consistently. TM-64 framed the same-user risk as approver credentials only; the journal is the larger lever.

**Decision (board, 2026-12-05; §8 decisions 10 and 11).** **Enforce mode requires protection (a).**
- **(a) A separate OS user.** The gate runs as an OS user that no agent with shell access runs as, and that the agent's user can't become. That user owns, with no group or other access, everything that decides what the gate does (completed after QA, NEW-M1):
  - the journal directory, the lock and heartbeat files, the key material and the approver socket;
  - **the configuration:** the rulebook, the role and identity configuration, the configuration generation, the evidence profile, and the launcher's and relay's own configuration;
  - **the upstream credentials** the gate dispatches with.

  **The agent's user can't become the gate's user.** No `sudo` or `doas` rule lets another user run anything as the gate user except the launcher, and the launcher accepts no arguments, configuration or environment from its caller: it starts the gate with a fixed command line, a cleared environment and a built-in configuration path, so whoever starts it can't change what the gate loads. Over stdio, the client's server entry starts that launcher, or a relay to a gate process already running as the gate user; the client's own user can't be the gate's.

  **Approvals come from another device or another account** than the agent's. An approver credential that the agent's user can read gives the agent approval power whatever user the gate runs as (TM-64).

**(b) Off-machine checkpoints are a tamper alarm, not a basis for enforce mode** (decision 11). The sink may keep checkpoints (`CheckpointStore`) in a store that isn't on this machine, and every startup then verifies the journal against it with the read-back of §4.5. That detects rewrites and rollbacks of the journal after the fact. It doesn't stop an agent that can write as the gate's user (below), so it never makes enforce mode possible on its own. It stays available, and is recommended, as an alarm alongside (a).

**Watch mode is a choice, never a fallback** (revised Phase 21A, S1). A deployment that doesn't give `config.enforce` runs in watch mode. It still refuses what identity, roles and transport limits refuse, and it records and forwards what enforce mode would refuse on risk. For a gated deployment, a startup line, `metrics().copy.enforcement` and the `writer` record say which of (a)'s checks failed. There is no hourly line, because no copy falls back. **A deployment that gives `config.enforce` and fails a check isn't started.** The docs say plainly:
- **On a single-user laptop where the AI agent has a shell, MCPack watches but doesn't enforce,** unless it is set up under a separate OS user as (a) describes (revised Phase 21A (S1): without `config.enforce` it watches; with `config.enforce` and a failed check, startup is refused).
- **A server that runs the gate as its own service user satisfies (a),** as long as no agent with a shell runs as that user, the gate's files are owned by it as above, and approvals come from elsewhere.

**The startup check,** before serving:
1. The configuration says whether it wants enforce mode, and whether it declares a checkpoint store.
2. **(a)'s checks.** The gate checks what it can see: that it doesn't run as root, nor as the user of the process that started it when that is an MCP client over stdio; that every path in (a)'s owned set (journal, locks, keys, socket, every configuration file, the upstream credential files) belongs to its user with no group or other access (T-J5); that it was started with exactly the launcher's fixed command line and environment, with no argument or variable from the caller (T-J6); and, where it can read the `sudo` and `doas` configuration, that no rule lets another user run anything as the gate user except the launcher with no arguments. What it can't see, such as which users run agents or a rule file it can't read, the operator's declaration covers, and the docs say what that declaration commits to.
3. **If (a)'s checks fail and `config.enforce` is given,** startup is refused, naming every check that failed; MCPack never falls back to watch mode (revised Phase 21A, S1). Without `config.enforce`, the gate runs in watch mode and the same report says what failed. A checkpoint store doesn't change either.
4. **The tamper alarm,** when a checkpoint store is declared: the sink must offer `checkpoints`, the store must report a remote location (`CheckpointStore.location`; the reference file sink never qualifies), and the read-back and comparison of §4.5 must succeed. **A declared store that can't be reached or doesn't verify refuses startup altogether,** in watch mode as in enforce mode, as §4.5 says: falling back would let anyone who can block the store silence the alarm. A store with no checkpoint for a journal that has records also refuses startup (the store was reset, or names another deployment), unless the operator confirms, once, that checkpoints are being enabled for an existing journal.

**A batch under one's own writer number** (red team RT-01). Each copy knows which batches it wrote. A copy that finds, while catching up, a batch carrying its own writer number that it didn't write enters the failed state (§4.4): another process is writing in its name.

**Why (b) is only an alarm** (raised while writing decision 10 in; decided by decision 11). Off-machine checkpoints make every rewrite or rollback of history up to the latest acknowledged checkpoint detectable, and startup refuses it (T-J2). On a machine where the agent can act as the gate's user they don't make the gate safe from it:
- A same-user process can append a correctly chained forged batch after the latest checkpoint while copies run. A copy catching up can't tell it from another copy's batch unless it claims that copy's writer number, and the next checkpoint then anchors it. A forged batch under a forged new `writer` record passes.
- The agent can edit the configuration to drop the store. The store and the metrics show that checkpoints stopped, but nothing is blocked.

Every file the gate can read, an agent running as the same user can read too, so only a separate user, protection (a), prevents; the alarm tells you afterwards.

### 5. Keys

- **`requestState` HMAC key** (revised 2026-12-05): comes from deployment configuration, with a key ID, and is shared by every copy. It was per-process while v2.0 ran one process. On stdio a retried MRTR request comes back over the same pipe to the same copy, but over HTTP with several instances it may reach another. A per-process key fails closed, not open: the retry is refused and the agent checks back with `hold_id`, which is durable. So sharing the key is a convenience, not a safety property.
- **Argument and content hashing key, and the pseudonymous-principal key:** these come from deployment configuration and are never written to the journal (TM-48). Plan-handle hashes (§2) and hashed tool names (§4.6) use the content key.
- **Request key** (2026-12-05): an AES-256-GCM key from deployment configuration, with a key ID, never written to the journal (TM-48). It seals held calls' stored requests and results (ADR-003 §5.3). Every seal uses a random 96-bit nonce, never a counter, with a seal limit per key (ADR-003 §5.3). After rotation the old key opens only, until nothing sealed under it remains: every hold sealed under it is final and every result sealed under it has passed its retention. Every dead letter sealed under it must also be settled or past its dead-letter retention (ADR-003 §5.10), so a retired key may live up to 7 days. Then it can be destroyed.
- **Webhook key** (2026-12-05): an HMAC key from deployment configuration, with a key ID, that signs hold-event webhook deliveries (ADR-004 decision 11). Never written to the journal.

### 6. Prototype defects (Phase 16 code is not the design)

| ID | Defect in `spike/src/` | Design section |
|---|---|---|
| F-1 | `journal.ts` pid lock file: create and pid write are two steps; stale takeover is read, unlink, create; pid checked in the caller's own namespace; one lock file per path string | §4.3 |
| F-2 | `journal.ts` never compares bytes written to the batch length, so a short write is acknowledged as durable. The committed "disk failure fails closed" test only sets a flag (`injectFailure`) | §4.4 |
| F-3 | `journal.ts` truncates at the first bad record anywhere in the file, silently, with no quarantine or gap record | §4.5 |
| F-4 | `journal.ts` `appendDeferred` writes deferred records ahead of records already queued | §4.4 (ADR-002) |
| F-6 | `journal.ts` reads the whole file (2 GiB limit); `gate.ts` persists caller-supplied tool names without a bound | §4.5, §4.6 |
| F-12 | `evidence.ts` chains evidence records only; state records are outside the chain | §4.4 |
| F-13 | `gate.ts` hold content hashes are unkeyed SHA-256; goal text is stored raw | §4.4 |
| TM-13 | `gate.ts:215,288` stores and looks up plans under an unkeyed, untagged hash of the handle | §2, §5 (ADR-004 decision 9) |
| L-5 | Hold IDs carry about 44 bits | §2 |
| L-11 | ADR-001 said every commit is durable before it resolves; ADR-004 has `durable: false`. Now consistent (§4.1) | §4.1 |
| Board run | `journal.ts` holds its lock for the process lifetime, so a client's second server copy is refused (`LockHeldError`) and its tools go missing. The §4.3 design as of 2026-12-04 had the same effect | §4.3, §4.7 |

### 7. Tests Phases 17–19 must pass

| Test | What it shows | Status today |
|---|---|---|
| T-L1 **Write-lock exclusion** | N ≥ 6 copies writing batches at the same time: from a clean start, with a previous holder killed by `SIGKILL`, and in two containers with separate pid namespaces sharing a volume. Batches never interleave, sequence numbers stay continuous and the chain verifies, over at least 200 trials each. **Lock pitfalls** (red team RT-17): while the holder's process opens and closes another descriptor of a lock file, a second process still can't take the lock (the lock module refuses that open, and a scan finds no code outside it that touches the lock directory); a presence lock on a newly created lock database blocks an exclusive attempt from another process | Exclusive acquisition shown for the OS lock in `q10-lock-probe` (lifetime mode, one pid namespace); per-batch use and containers not tested |
| T-L2 Same file, different path | Opener through a symlink or bind mount is refused while the lock is held | Shown in `q10-lock-probe` |
| T-L3 No residue | After `kill -9`, or after a failed open, the next process acquires the lock | Shown for `kill -9` in `q10-lock-probe` |
| T-L4 Unserialised writer | A journal with a repeated sequence number or a chain fork stops startup (replaces the epoch-order check, §4.3) | Not built |
| T-D1 **Short write** | Under `RLIMIT_FSIZE` or a full volume: zero effects after the failing write, gated calls refused, and a restart doesn't count unwritten records (QA repro `n5b-shortwrite-gate`) | Fails today (F-2) |
| T-D2 `fsync` failure | Injected at the system-call level, not as a flag: fail closed, no `fsync` retry. **With two copies** (QA M3): the failing copy stays alive in the failed state, keeps the write lock and acknowledges nothing; the other copy's gated calls get the D9 refusal after the durable-wait timeout; after a restart, batch N is kept or repaired as a torn tail and the journal verifies | Not built |
| T-C1 Torn tail | Partial last batch, and a NUL-filled last block: quarantined, a `gap` record written, then startup | Not built |
| T-C2 **Mid-file corruption** | One byte flipped in batch k of n (k < n): startup refused. The QA repro (36,000 over 20,000; one approval used twice) is impossible | Fails today (F-3) |
| T-C3 Whole-file damage | CRLF conversion, or a NUL region followed by valid batches: startup refused | Fails today |
| T-C4 **Rollback and rewrite against the checkpoint store** (rewritten for red team RT-02) | Using only the published sink API, with the reference checkpoint store (compare-and-append, read-back): (a) a backup restored after later checkpoints were acknowledged, an older and internally valid journal: startup refused; (b) a journal rewritten consistently from a seq before the latest checkpoint, same length: refused (same seq, different head); (c) the evidence chain cut short with the state records intact: refused; (d) a crash between compaction's rename and the restatement's acknowledgement: the restart verifies the kept file and re-sends; with the kept file deleted on schedule and an `alarm_gap` record naming exactly the stretch: startup goes on, and the record reaches the store once it's back; with the kept file deleted or altered otherwise, or an `alarm_gap` record naming another stretch: refused; (e) an unacknowledged switch announcement is re-sent only after the comparison, and an append that conflicts because the store moved on makes the copy read again; (f) a store read that fails or times out: refused | Not built |
| T-C6 **The sink verifies its own chain** (red team RT-02) | From the sink's records alone, `evidenceSeq` is contiguous and each `evidencePrev` equals the previous evidence record's hash, across a compaction and a hash-method switch; deleting, reordering or editing any one evidence record at the sink is detected; the latest checkpoint's `evidenceHead` equals the sink's record at its `evidenceSeq` | Not built |
| T-J1 **Forged journal line** (red team RT-01, D-2 replayed against the v2 format) | A state record appended with a valid CRC but no valid chain link, approving a hold or refilling a spent plan: catch-up and recovery refuse it, and nothing runs. Passes in every mode, through F-12's chain | Not built |
| T-J2 **Consistent rewrite caught by the tamper alarm** (red team RT-01) | With an off-machine checkpoint store declared, a journal rewritten with recomputed chain hashes from a seq before the latest acknowledged checkpoint: startup refuses (§4.5), in watch mode as in enforce mode | Not built |
| T-J3 **Batch under one's own writer number** (red team RT-01) | A correctly chained batch appended by another process with a running copy's writer number: that copy enters the failed state. The same with a forged new `writer` record is accepted; the test records this as the residual of §8 decision 11 | Not built |
| T-J4 **Enforce-mode startup check** (red team RT-01; revised for decision 11) | (i) the gate running as the stdio client's user: with `config.enforce`, startup refused naming the failed check; without it, watch mode, with the log line, metric and `writer` record naming the reason (revised Phase 21A, S1); (ii) a separate user with correct ownership and launcher: enforce; (iii) a server with the gate as its own service user (a dedicated service account, files owned by it): enforce; (iv) an off-machine store declared and verified but no separate user: watch mode only when `config.enforce` isn't given, the store counted as an alarm only; given and failing, startup is refused (revised Phase 21A (S1)); (v) a declared store unreachable, or failing the comparison: refuses to start, in either mode; (vi) the reference file sink declared as the store: not accepted as off-machine; (vii) a store with no checkpoint for a journal with records: refuses to start until the operator's one-time confirmation | Not built |
| T-J5 **Configuration owned by another user** (QA NEW-M1) | Under (a), any file of the configuration (rulebook, role or identity configuration, generation, evidence profile, launcher or relay configuration) or an upstream credential file owned by another user, or with group or other access: enforce mode refused, with the path named | Not built |
| T-J6 **Launcher with caller input** (QA NEW-M1) | Under (a), the gate started with an argument or environment variable outside the launcher's fixed set, or by a `sudo` or `doas` rule that lets another user run something other than the launcher as the gate user: enforce mode refused, with the reason named | Not built |
| T-C5 Refusal message | For the damage in T-C2 and T-C3, the startup refusal names the damage, lists the acknowledged batches a truncation would discard (IDs only), and gives the exact command for restoring from backup and for accepting the listed truncation. The accept command refuses if the journal changed since the listing (digest mismatch); after it runs, the `gap` record names the discarded range (board decision 2026-12-05) | Not built |
| T-R1 **Decided holds survive a restart** | Approve (the call runs), restart (cleanly and after `kill -9`), then approve again and check back: nothing runs a second time, and the check-back returns the stored result (ADR-003 H-6). QA found no test of used approvals across a restart (F-8) | No test today |
| T-R2 Budgets survive a restart | Including open and uncertain reservations | Shown (`q09`, `q10-durability`) |
| T-S1 Size | A journal above 2 GiB reopens; with compaction, a 10M-call soak stays bounded | Fails today (F-6) |
| T-S2 Caller-controlled sizes | Oversized tool names and fields are bounded or rejected before persisting. Facts over 1 KiB keep their shorter values and store the longest as `TruncatedFact`, never a value shorter than its truncated form and never a mandatory fact, and a call whose facts still don't fit is denied (red team RT-10); engine output over the rule or score caps fails closed; an over-deep delegation chain refuses the token (QA second round) | Fails today (F-6) |
| T-S3 **Switch larger than a batch** (red team RT-22) | A content-key switch whose closing records exceed one batch: they are written in several batches within the limit; `kill -9` between two of them, restart, and the switch completes; the journal verifies, and no item is closed twice | Not built |
| T-T1 **Expiry at commit** (red team RT-20; D-18-51) | A direct call's reservation is held at the write lock across its plan's expiry instant, with the plan's version unchanged: refused by `notAfter`, nothing dispatched. A call at exactly `expiresAt` counts as expired. The same for a plan hold's approval | Built (19-14): `test/multi-copy/clock.multi.ts`, `test/reservation.test.ts`; PASS at the Phase 19 gate |
| T-T2 **Clock steps** (red team RT-20; D-18-51) | A backward system-clock step of an hour, on one copy and on all copies: expired plans and holds stay expired, no header or record time written after the step is below one written before it, and the step is logged. A step of more than 5 s raises the clock alarm (CL-1 tests it across copies). A forward step isn't detected: it expires plans and holds early, and `mcpack journal clock-reset` recovers from it (`test/clock-reset.test.ts`) | Built (19-14): `test/multi-copy/clock.multi.ts`; PASS at the Phase 19 gate |
| T-K1 Duplicate keys | Duplicate keys in a journal record stop startup; duplicate keys in a request are refused at the edge (ADR-003) | Not built (F-16) |
| T-I1 State tamper | A state record with a valid CRC but altered content fails chain verification | Fails today (F-12) |
| T-M1 **Shared budgets** | 2 and 6 copies of one deployment send concurrent gated calls against one plan with a budget of 10, and against one rolling cap: exactly 10 effects, cap respected, the journal verifies. Includes a run on approval racing a direct call for the plan's last unit on another copy (ADR-003 RA-1) | Not built |
| T-M2 **Shared holds** | A hold created through copy A is approved through the approver API served by copy B and runs once; a check-back through copy A returns the stored result. The same call sent to copies A and B at once creates one hold (the dedupe index entry conflicts in one batch). A check-back through copy B right after copy A created the hold finds it through the fresh read, not "unknown" (QA M1) | Not built |
| T-M3 Torn batch from a dead copy | `kill -9` a copy in the middle of a batch while others keep writing: the next writer quarantines the tail and writes a `gap` record; no other record is lost | Not built |
| T-M4 Compaction with copies | Copy A compacts while B and C write: no record lost or duplicated; the chain verifies across the snapshot; B and C reload | Not built |
| T-M5 Switch and configuration with copies | A hash-method switch with another copy running is refused; with every copy stopped it runs; a running copy that sees the switch stops writing; a copy started afterwards with the old setting refuses to start. Two copies started at once that both need the switch never deadlock on the presence lock (QA L12), and both start: one switches, and the other, re-reading the setting on a busy retry, starts normally (red team RT-17). **Generations** (QA M4, NEW-M2): **upgrade:** a copy with a higher generation starts while an older copy has a run on approval in flight; the older copy stops deciding approvals and taking new gated calls, finishes the run and records its outcome, then exits. **Rollback:** a copy started with a lower generation refuses to start, and the running copies are untouched. **Flapping:** two configurations with the same generation, started alternately, never evict each other: the second refuses to start. A decision on a hold whose request key only the newer copies have is refused with `request_key_unavailable`, and the hold stays `pending` | Not built |
| T-M6 Single duties | Kill each duty holder: another copy takes the duty over within its retry interval; duplicate sink writes and event deliveries are absorbed. **Paused holder** (red team RT-15): `SIGSTOP` each duty holder in turn: another copy takes the duty within the liveness timeout plus one retry interval, including the approver listener on its Unix socket; after `SIGCONT` the old holder gives the duty up at its next catch-up; across the overlap every hold gets one decision, and sink writes and events stay deduplicated | Not built |
| T-M7 Stalled holder | `SIGSTOP` the write-lock holder: the other copies refuse gated calls once the durable-wait timeout passes; `SIGCONT` recovers | Not built |
| T-M8 Real clients | Claude Desktop and Cursor with no per-copy launcher: the tools are present in chats, and one budget covers every copy (the board's D4 scenario again) | Not built |
| T-M9 **Lock-handoff latency** | Two and four busy copies on ADR-002's W1 workload: added p99 against one copy. Passes if the lock wait adds no more than half of fsync_p99 at p99; otherwise §4.7 item 11 applies | Not built |
| T-M10 **Stale configuration on reads** (red team RT-12) | A generation-1 copy holds the approver API duty and makes no writes of its own; a generation-2 copy starts. The generation-1 copy answers no further approver API read, dead-letter view, check-back or `search_tools` under generation 1, gives up the listener within one duty retry interval, and exits after draining. Two copies with the same generation, policy hash and key IDs but a different role mapping (then, separately, a different identity configuration, a different upstream route, a code hook with a different version string, and a different key behind one key ID): the second refuses to start, before it serves any read or write | Not built |

### 8. Decisions (board, 2026-12-05)

The board went through every open decision of this ADR on 2026-12-05. "Board" means the board decided; "CTO default accepted" means the board accepted the CTO's default. **No decision from that review is still open.** The red-team fix round added the decisions listed after item 8, all decided by the board on 2026-12-05. The board accepted the ADR as a whole on 2026-12-05 (A4).

**Decided earlier the same day, and written into this ADR:**
- A deployment must work when the client starts several copies of the server, with plans, holds, approvals, budgets, single-use grants, rolling caps and the evidence chain shared and correct across copies. This revises D8 (§4.7).
- An approved hold runs on approval, which needs the sealed stored request and the request key (§4.4, §5; ADR-003 §5.3).

**The former open decisions:**

1. **Lock mechanism. Decided 2026-12-05 (board): accepted as written.** Node's built-in `node:sqlite` is the OS-lock provider for the write, presence and duty locks (§4.3, §4.7). Node 22.13 or later is MCPack 2.0's single minimum for every use (ADR-002 §1); there is no Node 20 option.
   - A small native addon in an optional package remains the fallback if T-M9 shows that `node:sqlite`'s sleep-and-retry wait is too slow for a lock taken per batch.
2. **Network filesystems refused. Decided 2026-12-05 (board): accepted as written.** Unsupported for the journal, and refused where detectable.
3. **Damaged journal. Decided 2026-12-05 (board): accepted with a change.** Startup still refuses on any damage that isn't a defined torn tail: safety over availability. The refusal message must present **both** recovery options, restore from backup or accept the listed truncation, with the discard list and the exact command for each (§4.5, test T-C5).
4. **Compaction and field-size caps before the first gated release. Decided 2026-12-05 (board): accepted as written** (the roadmap said "before GA").
5. **Several copies. Decided 2026-12-05 (board): accepted as written.** Option (i), a shared journal with the OS write lock taken per batch, with (ii), thin relays to one local gate process, as the fallback; T-M9 decides between them. Option (iii), state per copy, is rejected (§4.7).
6. **In-memory store in enforce mode: tests only. Decided 2026-12-05 (board): accepted as written** (§4.2).
7. **Configuration generation and fingerprint. Decided 2026-12-05 (CTO default accepted)** (§4.7 item 10). The operator sets a generation that only goes up; the highest in the journal is current. A lower generation refuses to start (no rollback); the same generation with a different fingerprint refuses to start and evicts no one (no flapping); a higher generation makes older copies stop deciding approvals and taking new gated calls, drain their in-flight runs on approval, and exit. An unknown request-key ID refuses the decision and leaves the hold pending.
8. **Journal storage. Decided 2026-12-05 (board): accepted,** with a startup `fsync` measurement, a warning above a configured ceiling, and storage guidance (§4.2; ADR-002 §3, R-29). The measured Railway numbers are a deployment note in ADR-002 §3; the latency budget is decided there too: per machine, 1 ms + 2 × fsync_p99 on the deployment's own storage (ADR-002 §4 decision 4).

**Added by the red-team fix round (2026-12-05, A4.2):**

9. **Compaction's kept file while the checkpoint store is unreachable. Decided 2026-12-05 (board): the raw-data deadline wins** (red team RT-02, §4.6 step 4). Compaction deletes on schedule even while the checkpoint store is unreachable. The tamper alarm then can't verify the stretch of history between the store's latest checkpoint and the replaced head, and the gate records that as an `alarm_gap` evidence record, which startup accepts in place of the kept file for exactly that stretch (§4.5). The alternative, keeping the file until the acknowledgement, would have let deleted raw data outlive its deadline for as long as the store was down.
10. **Enforce mode with an agent that has a shell as the gate's user. Decided 2026-12-05 (board)** (red team RT-01, §4.8). The board first decided that enforce mode needs (a) a separate OS user or (b) off-machine checkpoints verified at every startup; decision 11 then made (a) the requirement. Startup check and tests T-J1 to T-J6. (a) covers the configuration and the upstream credentials too, the agent's user can't become the gate's, and approvals come from another device or account (QA NEW-M1).
11. **Off-machine checkpoints are a tamper alarm, not a basis for enforce mode. Decided 2026-12-05 (board)** (§4.8). Enforce mode requires protection (a): the gate, its journal, keys, configuration and upstream credentials owned by an OS user the agent can't become, with approvals from another device or account. Protection (b), off-machine checkpoints, stays available as an optional tamper alarm that detects rewrites and rollbacks after the fact; it is not a basis for enforce mode. Without (a), the gate runs in watch mode (revised Phase 21A (S1): from Phase 21 the outcome without (a) is watch only if `config.enforce` isn't given; refused if it is). A declared checkpoint store that fails verification still refuses startup. Raised while writing decision 10 in: on a single-user machine, (b) can't stop a same-user agent appending a forged batch between checkpoints, or dropping (b) from the configuration. The docs say plainly that on a single-user laptop where the AI agent has a shell, MCPack watches but doesn't enforce unless set up under a separate user, and that a server running the gate as its own service user satisfies (a).

## Alternatives considered

| Alternative | Why not |
|---|---|
| Key state on the transport session ID | Absent on 2026-07-28 (`q01`); the `'__stdio__'` fallback is the bug (`q03`) |
| `requestState` as the session | Lives only across retries of one request, round-trips through the client, 10-minute default TTL |
| Key state on self-reported `clientInfo` | Not authenticated; collides across instances |
| One implicit plan or session per principal | Breaks with concurrent jobs (`q09`; ADR-003) |
| Reservations in memory only | A restart refills every allowance (D8) |
| Pid lock file (the prototype) | Not atomic, wrong across pid namespaces, path-dependent (F-1; `q10-lock-probe`) |
| Lease file with heartbeat and fencing epoch only | Needs clocks and a holder that reliably stops before expiry; a paused process can write after its lease is gone, and the file can't reject it at write time. The epoch was kept as defense in depth until 2026-12-05; with several copies, sequence continuity and the chain do that job (§4.3) |
| OS lock held for the process lifetime (this ADR until 2026-12-05) | A client's second server copy is refused and its tools go missing (board runs; §4.7) |
| Thin relays to one local gate process (§4.7 option (ii)) | Keeps the single-process design, but adds a process the client doesn't manage, failover, and a local socket Node can't authenticate by peer. Fallback if T-M9 fails |
| State per copy (§4.7 option (iii)) | Splits budgets, holds and approvals, and forks the evidence chain |
| SQLite as the whole file store, not only the lock | Would give transactions, `ENOSPC` handling, corruption detection, no 2 GiB read limit, and `VACUUM`. Changes D8's "append-and-fsync" design and needs application-level group commit to keep throughput. Worth evaluating in Phase 19; not decided here |

## Consequences

- **Phase 17** replaces `session.ts` keying with principal-bound handles and adds the `resolveIdentity` hook. Its acceptance test 2 (a handle minted for A is rejected for B) is shown in the prototype for plan and hold handles (`q09`, `q04`).
- **Phases 18 and 19** build the file store to §4, not to the prototype, and must pass §7. That includes the several-copies design in §4.7 and tests T-M1 to T-M10; T-M9 comes first, because its result decides between (i) and (ii).
- **Node floor.** MCPack 2.0 requires Node 22.13 or later for every use, including test-only use and the in-memory store (board decision 2026-12-05; ADR-002 §1). There is no Node 20 option.

## Revision (2026-12-01, after QA)

- **§4.3** replaces the pid lock with an OS advisory lock plus a fencing epoch (F-1).
- **§4.4–§4.6** add:
  - the all-bytes-or-fail-closed write path (F-2)
  - the torn-tail definition and refusal on other damage (F-3)
  - ordered queueing for deferred records (F-4)
  - size limits, streaming recovery and earlier compaction (F-6)
  - a chain over state records (F-12)
  - keyed hashes at rest (F-13)
  - duplicate-key rejection (F-16)
- **§6 and §7** name the prototype defects and the required tests, including used approvals across a restart (F-8).
- **Corrections:** handle entropy (L-5), fsync figures (L-6), durability wording (L-11).
- **§8** lists the open decisions for the board.

## Revision (2026-12-05, the board's decisions)

- **§4.7 (new)** designs several copies of one deployment, which the board required on 2026-12-05 after Claude Desktop was seen starting at least two copies. It recommends a shared journal with the OS write lock taken per batch, keeps thin relays to one local gate as the fallback, and rejects state per copy. Open for board confirmation (§8 decision 5).
- **§4.2–§4.6** follow from it: the memory store is tests-only in enforce mode; the lock is taken per batch and held through `fsync`; sequence continuity and the chain replace the epoch as the fence; recovery also runs at each lock acquisition; compaction runs under the write lock and copies reload.
- **§1a (new)** records what identity holds for 2025-era clients.
- **§4.4, §5** add the sealed stored requests and results that run on approval needs, the request key and the webhook key, and make the `requestState` key deployment-wide.
- **§6, §7** add the lifetime-lock defect seen in the board runs and tests T-M1 to T-M9; T-L1, T-L4 and T-R1 are rewritten.
- **QA fix round (same day):** a copy whose `fsync` fails keeps the write lock and stays in the failed state (§4.4, T-D2); a configuration generation and fingerprint in each `writer` record, with the highest generation current, so a stale start can't roll back and copies can't flap (second QA round), and an unknown request-key ID leaves a hold pending (§4.7 item 10, §8 decision 7); the presence lock is never upgraded from shared (§4.7 item 10); tombstones, seal limits and key retention for sealed data (§4.4–§4.6, §5); the approver listener duty works on a Unix socket (§4.7 item 8).

## Revision (2026-12-05, red-team fix round, A4.2)

Fixes for the design gaps in `spike/redteam/CONSOLIDATED-FINDINGS.md`; each names its RT item.
- **RT-02:** an evidence-only chain the sink can verify by itself (§4.4); checkpoints anchor both chains; startup reads the store's latest checkpoint and compares **before** it re-sends anything (§4.5); compaction keeps the replaced file until its restatement is acknowledged (§4.6); T-C4 rewritten, T-C6 added; open decision 9 (§8).
- **RT-12:** copies catch up before every read that carries authority, and duty holders poll (§4.7 items 2 and 8); a draining copy refuses those reads; the fingerprint covers the role mapping, identity configuration, upstream routes and key check values (item 10); T-M10.
- **RT-15:** admission limits are in ADR-003 §3; decisions go ahead of admissions in a copy's queue (§4.4); compaction drops closed plans (§4.6); a paused duty holder is replaced after a liveness timeout (§4.7 item 8); T-M6 extended.
- **RT-16:** compaction restates the list of dead letters carried across a switch (§4.6; ADR-004 decision 9).
- **RT-17:** three Phase 19 requirements on the lock files: one opener per file in a dedicated directory, shared locks through a real table read, and a switch retry that re-reads the setting (§4.3, §4.7 item 10); T-L1 and T-M5 extended.
- **RT-20:** the gate's time never goes backwards and is used for every expiry check and timestamp (§4.4); T-T1, T-T2. *(History: the rule written here carried the time forward with a monotonic term. It was replaced by D-18-51 on 2026-12-09, and §4.4 now states D-18-51; see the Phase 20 revision below.)*
- **RT-22, RT-23:** one seal counter per key in snapshots (§4.6); a switch's closing records in bounded batches (ADR-004 decision 9); T-S3.
- **RT-01 (board decision):** *(superseded by decision 11, the same day: enforce mode requires a separate OS user, and off-machine checkpoints are a tamper alarm only)* enforce mode requires a separate OS user or off-machine checkpoints, otherwise watch mode (§4.8; revised Phase 21A (S1): watch only if `config.enforce` isn't given, refused if it is); a copy fails closed on a batch under its own writer number; T-J1 to T-J4; §8 decision 10, and open decision 11 on what (b) leaves open.
- **QA fix round (A4.2):** (a) also owns the configuration and the upstream credentials, the agent's user can't become the gate's, and approvals come from another device or account; T-J5, T-J6 (QA NEW-M1).
- **Decision 11 (board, 2026-12-05):** enforce mode requires (a); off-machine checkpoints are an optional tamper alarm, not a basis for enforce mode; without (a), watch mode (§4.8, T-J2 and T-J4 revised; revised Phase 21A (S1): watch only if `config.enforce` isn't given, refused if it is).
- **Decision 9 (board, 2026-12-05):** the raw-data deadline wins over compaction's kept file; a scheduled deletion during a store outage writes an `alarm_gap` record, which startup accepts for exactly that stretch (§4.5, §4.6, T-C4 (d)).

## Revision (Phase 20)

What Phases 17 to 19 built and decided that changes this ADR. Phases 18 and 19 edited no ADR (D-18-14, D-19-37); they logged each change as a numbered item: items 1–19 in `18-CONTEXT.md`, items 20–139 in `19-PHASE-GATE.md` ("ADR change log for Phase 20"). Each bullet names its items and where the full text is. This section records; it decides nothing. Code references are to the phase branch at `576920b`. Appendix C (`../20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md`) lists every amendment by item.

**§1 to §3, identity, handles and elision** (Phase 17; outside the numbered log).
- Token verification lives in a sibling adapter package, `@llvs/mcpack-oidc` (D-17-13), with hardening beyond Node's defaults (D-17-38). stdio serves a configured static principal (D-17-18).
- Session handles are `ses_` handles bound to the principal (D-17-23). Schema elision is opt-in: only under a session handle, or stdio's per-connection session (D-17-24).
- **Item 130:** the adapter dates a key set from its fetch's start, on the larger of two clocks, and the verifier's clock never goes backwards (19-FIX-iv14).
- **Item 131, amended by 20-03:** lone UTF-16 surrogates are refused at the raw scan, in `canonicalise`, in verified principals (401) and in role-mapping answers (no role). At startup, one in configuration is refused by its field path, never its value (19-FIX-surrogates, 19-FIX-identity-surrogates; `20-03-SUMMARY.md`, "ADR change log").

**§4.1, the state store.**
- **Items 20 and 45:** the contract gained `CommitResult.seq`, named conflict codes, `scan(prefix, { fresh })` and a tail read (D-19-16). A key's version is the `seq` of the batch that wrote it, so it never repeats across copies, restarts or compaction (D-19-17). Commits are two-phase (`onQueued`, `onLate`, `commitQueued`), with provisional versions (19-07).
- `StateStore` stays [INTERNAL] in 2.0. The storage contract is published with cluster mode (`20-CONTRACTS-DRAFT.md` §8.2, board Q4a, 2026-12-11).

**§4.2, the in-memory store, and which deployments need a journal.**
- Enforce mode refuses the in-memory store outside tests when a rulebook or a risk engine is configured (D-18-07, D-18-36, D-18-52; `src/state/test-only.ts`).
- **Items 51 and 129** (D-19-04): only deployments with a rulebook or a risk engine need `journal.dir`. Roles-only deployments build and write no evidence, and analytics take each call and denial from the decision (19-FIX-noplan-latency). A journal requires the manifest and keys. Native Windows refuses to start; Linux and macOS have the file store, and Windows runs it through WSL (D-19-14). Roles-only deployments get a notice (19-07).
- **Item 47** (D-19-15): the file store turns a batch's `evidence/…` and `outbox/…` puts into chained journal records, and keeps only an index of them in the state view (19-07).

**§4.3, locks and the filesystem.**
- **Item 34:** the SQLite calls as built: `BEGIN EXCLUSIVE` in the default locking mode on a one-row table, `busy_timeout = 0`, no WAL, the connection kept open, and a self-check in a child process (`src/journal/locks.ts:1-40`, `:197`, `:241`, `:304`; 19-03).
- **Item 117:** Node's SQLite has no `SETLK_TIMEOUT`, so there is no blocking wait; a busy try sleeps and tries again (19-01).
- **Item 76** (D-19-45): a worker thread per copy holds the write lock's connection (I-worker; `src/journal/wait.ts:236`, `:406`). A contended copy that wants the lock again right after releasing it yields 0.2 ms, two of the worker's longest sleeps (`wait.ts:89`, `:213`). A lone copy never yields (19-08).
- **Item 35** (D-19-13): refused: NFS, SMB/CIFS, 9p, FUSE, Ceph and both AFS magics; tmpfs and ramfs outside tests. overlayfs gets a warning. The check reads the nearest existing parent. macOS isn't detected (`src/journal/fs-check.ts`; 19-03).
- **Item 104:** writer 0 is reserved for the offline tools, and has no `writer` record (`src/journal/tool.ts:562`; 19-10).

**§4.4, the write path.**
- **Item 27, format v1** (D-19-03; `19-FORMAT-DRAFT.md` §2, signed 2026-12-09; 19-03, 19-04):
  - Each batch is a 44-byte header and then its frames. The header holds the magic `MCJ1`, format 1, flags, the writer, the first seq, the record count, the payload length, the writer's gate time, the payload CRC and the header CRC (`src/journal/format.ts:38-44`).
  - The checksum is CRC-32 through `zlib.crc32`, not CRC32C (the board's option (a), 19-02; `src/journal/checksum.ts:17`).
  - Limits: 17,408 bytes per frame, 65,535 records and 4 MiB of payload per batch, and a seq of at most 2^53 − 1 (`format.ts:47-53`). These replace "16 KiB per record and 4 MiB per batch" above.
  - Frames are byte-exact RFC 8785 JSON with no duplicate keys.
  - The record hash has two levels: `bodyDigest` is the hash of the canonical body, and `hash` is the hash of the canonical array `["mcpack-journal", 1, kind, seq, prev, evidenceSeq, evidencePrev, bodyDigest]` (`src/journal/chain.ts:75`, `:155-173`).
- **Item 42, amended by 20-03** (D-20-16, carry 8): one canonical JSON function, `canonicalise`, serves arguments, digests, the policy hash, the manifest, the fingerprint and the journal (`format.ts:242`). It refuses lone surrogates, non-finite numbers, array holes and objects that aren't plain data. An `undefined` member is refused, except in the journal's form, where it is left out. No stored byte changed (`20-03-SUMMARY.md`).
- **Item 33:** any write, directory-`fsync` or `ftruncate` error enters the failed state (19-03).
- **Item 44:** one ordered queue per copy as built: decisions first, the 20 ms idle timer for `durable: false` records (`src/journal/writer.ts:64`), one flush in flight (D-19-10), and the cascade (19-07).
- **Item 46:** `CommitBatch.notAfter` is checked when the batch is queued and again at append (19-07).
- **Item 31** (D-19-09): a person's turn (D-18-46) ends when the batch is queued. Dispatch waits for the disk outside it, and a failure at flush time reruns stages 6–9 (19-07). The change log labels it "§4.7 item 8"; it changes this section's queue.
- **Item 73:** a copy releases the write lock right after `fsync` returns (19-08).
- **Item 64:** checkpoints anchor both chains as written, with a routine checkpoint at most every 5 s after acknowledged evidence (`src/evidence/sink.ts:121`) and one at a clean shutdown (D-19-26; 19-13).
- **Item 94** (`20-CONTRACTS-DRAFT.md` §8.3, board Q4d): 2.0 writes SHA-384 only (`src/serve.ts:1483`). No configuration chooses another method; SHA-256 and SHA-512 are read and verified only. This replaces "SHA-384 as the default" above.
- **Gate time: items 19, 30, 43 and 110–115, merged** (D-20-14). §4.4's bullet and T-T1 and T-T2 now state D-18-51 and D-19-18. RT-20's monotonic carry is history: replaced by D-18-51 (board, 2026-12-09).
  - The clock: `createGateClock` (`src/state/memory-store.ts:58-129`; the 5 s tolerance at `:42`). The alarm and its refusals: `src/gate.ts:727-756`; stage 6's `clock.unavailable` (`src/pipeline/stages.ts:670-674`).
  - Recovery and catch-up read each batch header's time (`src/journal/file-store.ts:1292-1294`, `:1568-1569`).
  - **Item 43:** a lower header time is accepted only in a clock-reset batch and the next (19-04).
  - **Item 113:** a clock-alarm record whose write fails is retried once with the next batch, then counted (19-14).
  - **Items 111, 112, 114 and 115:** `mcpack journal clock-reset` (D-19-19, FU-07) goes through the journal; its `clock` record's `wall` is never earlier than the request's time (CL-4); it has its own refusals and runs as writer 0 (`src/journal/tool.ts:1158-1178`). Plans and holds made during a forward jump keep their later expiry in 2.0. A reset that can't complete stops startup (`19-14-SUMMARY.md`, its items 81–86).

**§4.5, recovery.**
- **Item 40:** the torn tail as built (`19-FORMAT-DRAFT.md` §2.6; `19-04-SUMMARY.md` deviation 3). §2.6's conditions are applied strictly: a valid batch must precede the tail; only crash-shaped damage counts; no complete batch of any seq may follow it; with a readable header, it must be the next batch and only NULs may follow its end. The CRLF residual is recorded there (deviation 4).
  - **The bound.** The code allows at most 4 MiB exactly (4,194,304 bytes; `src/journal/recover.ts:62`, `:592`). The board accepted an errata reading the signed "4 MiB" as one maximum batch, 44 bytes more (`19-PHASE-GATE.md`, board review list item 10). The two differ by the 44-byte header; this revision records both.
- **Item 41:** the refusal message as built (`19-FORMAT-DRAFT.md` §11.1), with the discard list, its digest (SHA-384 over its canonical JSON) and the real commands: `mcpack journal restore <dir> --from <backup>` and `mcpack journal accept-truncation <dir> --after-seq <n> --discard-digest <digest>`. These replace the `--journal <dir>` examples above (19-04).
- **Items 99 to 102** (19-10): the commands `mcpack journal verify|restore|accept-truncation`, their options and exit codes 0–4, every copy stopped, and `--yes`. Accepting a truncation writes and flushes the `gap` record at the cut point before it cuts, and `--after-seq 0` is refused. A restore verifies the backup, keeps the old journal by a hard link, and renames (`journal.restore.tmp`). `journal verify --json` reports the tail; an incomplete last batch isn't damage.
- **Items 48 and 79:** the double-fault window closes at the next start: a torn-tail repair whose `gap` record was lost gets it then (19-07), also when a copy takes the lock in catch-up (19-08).
- **Item 75:** catch-up can put a copy in the failed state, with its own codes, and the copy keeps the lock (19-08).
- **Item 63:** the comparison with the checkpoint store as built: read before the lock, compare inside open, extend after (19-13). **Item 71:** the checkpoint messages; the "behind the checkpoint store" refusal reworded (board review). **Item 69:** `mcpack journal verify --checkpoints`.
- **Item 65:** an empty declared store beside a journal with records needs the one-time confirmation `evidence.enableCheckpointsAtSeq`, recorded as `mcpack/checkpoints-enabled` (19-13). Since 20-04, a copy that skipped startup's extend writes the confirmation once it holds the drain duty (`20-04-SUMMARY.md`, "ADR-001 change-log entries", step 3).
- **Item 90:** startup compares the kept file by rebuilding the snapshot from it (19-15). Since 20-04, the store's latest checkpoint L may be exactly the replaced head of the kept file's snapshot (`kept_file_linked`; `src/journal/compaction.ts:814`, `:943`; `20-04-SUMMARY.md`, step 2).

**§4.6, size limits and compaction.**
- **Item 122:** facts on records that aren't holds are bounded, never refused (19-05 (d)).
- **Items 55 and 95:** space is reserved for refusals: ordinary batches are refused with under 64 MiB free or within 1 MiB of the buffer limit (D-19-25; `src/evidence/buffer.ts:62-65`; 19-09). The gate warns near the caps (19-15).
- **Item 88:** compaction as built: its drop rules, the state records `mcpack/compaction`, `mcpack/writers` and `mcpack/retired` (`src/journal/compaction.ts:170-176`), the temporary file `journal.compact.tmp` and the kept file `journal.kept` (`:114-117`; 19-15).
- **Item 96:** compaction drafts the snapshot before it takes the write lock, and finishes it under the lock (option B; 19-15).
- **Item 97:** operation records are deleted at settlement; compaction drops expired `op/` records and orphaned execution records (19-15).
- **Item 98:** the size trigger is 100 MiB and twice the last snapshot (board decision 2026-12-10; `compaction.ts:120-144`). It replaces D-19-27's 64 MiB. Compaction also runs an hour after deleted sealed data (`:147`), and at least daily (`:150`).
- **Item 134:** one compaction's lock hold grows with the live state: about 5.9 ms plus 10.7 ms per MiB of small window records on a fast CPU, so the 2 s durable wait is reached near 186 MiB. Incremental compaction is carry 1. Low disk space skips a compaction, with a documented warning (`:159-162`, `:1064`; 19-18).
- **Item 89, and "evidence first"** (board decision 2026-12-11, review list item 4): the kept file also waits for the sink. The drain reads unsent evidence from it, so evidence is never dropped unsent. Past its raw-data deadline (24 h, `:153`), a kept file with evidence the sink hasn't acknowledged is kept, with a warning (`:1028`, `:1153-1156`), and no compaction runs meanwhile. §8 decision 9 still holds for the checkpoint store: once its evidence is sent, the file goes at the deadline after an `alarm_gap` record (`:1158-1170`). So 2.0.0 keeps a documented limit: sealed raw data in the kept file can outlive its deadline while the sink is down (Q7; CHANGELOG, "Known limits").
- **Item 137:** only the compaction the record names deletes the kept file, under the write lock, by setting `kept: null`. When nothing waits, it is deleted before the lock is released. A restart behind two compactions accepts exactly one `alarm_gap` record in the kept file naming the unverifiable stretch (I-1; 19-FIX-duties B).
- **Since 20-04** (step 4): the kept file goes once the store holds a checkpoint at or after the replaced head (`:1133`). While the store is unreachable, the `alarm_gap` stretch starts after the deployment's last known anchor, the internal state record `mcpack/anchor`, so it starts where the store really stopped (`20-04-SUMMARY.md`).

**Carry 30: unacknowledged evidence restated at compaction** (designed here; built after 2.0, together with incremental compaction, carry 1; board answer Q7, 2026-12-11).
- **Why.** Under "evidence first", the kept file holds the only copy of evidence the sink hasn't acknowledged. So it can't go at its raw-data deadline while the sink is down, and the deleted sealed data in it stays on disk.
- **The design.** At compaction, the snapshot also restates every evidence record the sink hasn't acknowledged: those after the sink's position, `mcpack/sink`. The drain then reads them from the journal, never from the kept file. The kept file then holds nothing the drain needs. It waits only for the checkpoint store, and §8 decision 9 applies as written: at the deadline it goes, after an `alarm_gap` record. Evidence first still holds: nothing is dropped before the sink has it.
- **When.** After 2.0. It shares the snapshot writer with incremental compaction (carry 1), so they are built together. Nothing of it ships in 2.0.0, so 2.0 keeps format v1 and the documented limit above.
- **Open questions** (for the plan that builds it; none is answered here):
  1. **The signed formats.** How a restated record appears in the snapshot: with its original `seq`, `evidenceSeq`, `prev`, `evidencePrev` and `hash`, or as a new record that refers to the original. `19-FORMAT-DRAFT.md` §2–§3 would change either way, so the board signs the change.
  2. **The evidence chain.** How `verifyEvidenceChain`, `mcpack journal verify` and the sink see an unbroken chain, with each record once, when the snapshot's first record links to the replaced head.
  3. **The sink's acknowledgements.** Whether `ackedThroughSeq` and the sink's absorption of duplicates work unchanged for restated records.
  4. **Compaction's lock hold.** Restated evidence can reach the D9 buffer limit (256 MiB by default). Unless the incremental writer writes it in parts, it adds to the lock hold of item 134. A judged latency run decides.
  5. **Disk space.** The snapshot can grow by up to the buffer limit. Compaction's free-space rule (the journal's size plus 128 MiB) and D9's 64 MiB reserve need checking against it.
  6. **The D9 buffer.** A restated record must count once toward the buffer, not twice.
  7. **The checkpoint store.** How restated evidence fits the startup comparison (§4.5 step 2), the `alarm_gap` rule (item 137) and the last known anchor (carry 21, 20-04).
  8. **The `raw` evidence profile.** Records under the opt-in `raw` profile hold arguments. Whether the raw-data deadline also bounds them once they are restated.
  9. **Other readers.** Catch-up in the other copies and the analytics view must not count a restated record twice.

**§4.7, several copies.**
- **Terms, item 132** (D-19-44): copies of one deployment share one machine in 2.0, and the docs say so. Copies on several machines would split caps, plans and holds; cluster mode is the first item after 2.0.
- **Options (i) and (ii); §8 decision 5. Items 116, 118 and 80:** T-M9 ran first. It measures the handoff delay (Amendment 1, D-19-43). Its rule selected no strategy on both required platforms, and the board chose option (i) with I-worker under Q10 (D-19-45, 19-01). Option (ii), relays, isn't built. MC-5 is judged by WB's rules: overtakes, and 2,000 ms (19-08).
- **Item 2, catch-up. Items 72, 74 and 85:** catch-up runs under the lock. A fresh read catches up first, without the lock, and so does a plain read that finds nothing. A queued batch made stale by another copy's batch fails with every later queued batch of this copy that touched one of its keys (D-19-09's cascade), counted as `conflicts.crossCopy` (`src/journal/file-store.ts:56-70`). Reads that carry authority catch up first, and a superseded copy refuses them (19-08, 19-12).
- **Item 7, a stalled holder. Item 50** (D-19-11): the durable-wait timeout covers the lock wait, the write and `fsync`. It is 2 s by default and configurable (`src/journal/file-store.ts:160`). Past it the call gets the D9 generic refusal (rules `journal.durable_timeout` and `journal.failed`). A batch that lands later is settled `uncertain` (19-07).
- **Item 8, single duties. Items 81 and 136:** the duties are `listener`, `events`, `drain`, `sweep` and `compaction`, with a 1 s heartbeat, a 15 s liveness timeout, a 5 s retry, epochs and fences (D-19-21; `src/journal/duties.ts:144-159`; 19-12). Item 81's "about 20 s" for a paused holder is superseded by item 136: a standby times the heartbeat's stillness on its steady clock, so a paused holder is taken over about 15 to 16 s after its last beat (19-FIX-duties A to D).
  - **Since 20-02** (D-20-18; carry 24, 27 and 29): a commit refused on a stale fence re-reads the fence at once; epoch and writer are compared everywhere; the sweep stop's bound keeps the process alive until it settles (`20-02-SUMMARY.md`).
  - **The approver listener. Items 25, 83 and 139 (b), merged** (D-20-14): standby, `active`, and a default socket per deployment (D-19-22). A health request; the socket bound to a temporary name and renamed into place, after reading its own inode; `mcpack-approve --journal`. With several copies over TCP, a fixed port (19-12; 19-FIX-duties).
- **Item 9, reloading. Item 91:** a reloading copy refuses a replacement that doesn't continue what it read (19-15).
- **Item 10, switches and configuration. Items 24, 49, 77, 92 and 124:**
  - The deployment ID and the generation are in the manifest, with the code-hook versions (D-19-07; item 24).
  - At startup, the current configuration is the latest `writer` record at the highest generation (19-07; item 49).
  - A copy superseded by a higher generation drains, refuses with `journal.superseded`, and exits with code 75 (`src/serve.ts:1232-1240`; 19-08; item 77).
  - A switch runs at startup with the exclusive presence lock (`SwitchNeededError`, `src/journal/file-store.ts:511`; 19-15; item 92).
  - The fingerprint's inputs as built, with the route keyed under the content key (19-06; item 124).
- **Item 11, latency:** see ADR-002's Phase 20 revision (items 28 and 127).

**§4.8, enforce mode and the agent's shell** (outside the numbered log). Not built in Phases 17 to 19. The separate-OS-user startup check (§8 decision 11; T-J2, T-J4 to T-J6) is Phase 21's. Until it is built, the release guard's second switch, `sameUserCheckReady`, stays `false` (board decision 2026-12-10, `19-PHASE-GATE.md`, "Release guard decision").

**§5, keys. Items 3, 23 and 120, merged** (D-20-14): `KeyProvider`, `KeyRing`, `KeyPurpose` and the `keys` configuration (D-18-03). There are five purposes: request, `requestState`, content, webhook and principal (D-19-29). Pseudonyms on plans and holds, `approverKey` and operator keys are under the principal key, and a principal-key switch recomputes them (19-05 (b)). Phase 18's key files no longer load (CHANGELOG).

**§7, tests.** T-T1 and T-T2 are rewritten for D-18-51 (above). The Status column of the other rows is as of 2026-12-05. `19-PHASE-GATE.md` records each test's status at the Phase 19 close: T-J2 and T-J4 to T-J6 are Phase 21's.

**Alternatives: SQLite as the whole file store.** Not adopted (D-19-38): `DatabaseSync` is synchronous, so a commit's `fsync` would block the event loop.

**Items taken:** 3, 19, 20, 23, 24, 25, 27, 30, 31, 33, 34, 35, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 55, 63, 64, 65, 69, 71, 72, 73, 74, 75, 76, 77, 79, 80, 81, 83, 85, 88, 89, 90, 91, 92, 94, 95, 96, 97, 98, 99, 100, 101, 102, 104, 110, 111, 112, 113, 114, 115, 116, 117, 118, 120, 122, 124, 129, 130, 131, 132, 134, 136, 137 and 139 (b); carry 30's design. Item 19 also amends ADR-003, and item 50 ADR-002.

## Revision (Phase 21A)

What Phase 21A decided that changes this ADR. The source is `../21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md` (signed by the board on 2026-12-16), §0.4 row A-7 and S1 (§0.3). This section records; it decides nothing. Appendix C, section C.4 (`../20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md`), lists each item. Three edits are in place, each marked "revised Phase 21A" where it stands: §4.2's first bullet (A-7 (a)), and §4.8's watch-fallback text and T-J4 (i) (S1).

**A-7 (a), §4.2: watch mode needs the journal.** The in-memory store is for tests only. Watch mode admits what enforce mode admits: a gated deployment needs `journal.dir`, `keys`, a sealed manifest and a complete rulebook, so one configuration runs in both modes and the watch trail is durable. A deployment with neither a rulebook nor a risk engine runs without a journal in either mode, as before (D-19-04). Source: draft §2.9.

**A-7 (b), §4.8 (a): an administrator's right is covered by the declaration** (FU-15). In the `sudo` check, a run-as list of `ALL` or root (explicit or by default), or a `doas` rule `as root`, is `declared`: an administrator's right the operator's declaration covers. It does not fail the check. A grant to the gate's user for anything but the launcher still fails. Source: draft §1.4.

**A-7 (c), §4.7 item 10: the writer record carries the check's report** (the board's OK in Q14). `WriterRecord` keeps `mode` (`'enforce'` or `'watch'`) and gains `enforcement: { checked, failed }`, the check's result as this copy ran it. `failed` holds check IDs only, never a path or detail. Source: draft §1.6.

**S1, §4.8 and T-J4 (i): the mode is a configuration choice.** The board decided on 2026-12-14 that `config.enforce` given means enforce mode and the check must pass, or startup is refused; MCPack never falls back to watch mode. Without `config.enforce` the deployment runs in watch mode, and for a gated deployment the check still runs as a report. Watch mode still refuses what identity, roles and transport limits refuse (draft §2.1); it is not "blocks nothing". The hourly error line is gone, because no copy falls back. Source: draft §0.3, §1.1, §1.6. This replaces the watch fallback in §4.8's text, its step 3 and T-J4 (i).

**Three more S1 sentences** (CTO, 2026-12-16, decision (a) extended; conformance to S1, not a new decision): §4.8's "MCPack watches but doesn't enforce" bullet, T-J4 (iv), and the "without (a), watch mode" wording of §8 decision 11 and the RT-01 note in the Revision (2026-12-05) lists. Each carries an inline "revised Phase 21A (S1)" note; the history is not rewritten.
