# ADR-001: Session identity and state

**Status:** Proposed. The board accepts. Every open decision was decided by the board on 2026-12-05 (§8). Revised 2026-12-01 after the QA review, and 2026-12-05 to write in the board's decisions of that day: several server copies of one deployment (which revises D8), identity for 2025-era clients, and the sealed stored requests that run on approval needs. See "Revision" at the end; the open decisions are in §8.
**Date:** 2026-12-01, revised 2026-12-05
**Phase:** 16, SDK 2.x and identity spike
**Depends on:** D6 (MCPack verifies callers, never issues identity) and D8 (one process, a `StateStore` interface, a durable file store, a single-writer lock, recovery before accepting calls), both approved 2026-11-30. The board revised D8 on 2026-12-05: a deployment must work when the client starts several copies of the server (§4.7).
**Threat model:** `16-THREAT-MODEL.md`, requirements R-1, R-2, R-3, R-8, R-12, R-13, R-14, R-17, R-18, R-19, R-20, R-21, R-23, R-29.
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
- **`budgetKey`** is built from issuer, tenant, subject and client ID, never `jti` or `exp`, so a token refresh keeps the same budgets (`q02`). Per-principal rolling caps can also be keyed at user level (TM-04).
- **No identity issuance.** MCPack never issues tokens, stores credentials or keeps an agent registry (D6).
- **One company per deployment in v2.0** (board decision 2026-12-05). Tenant claims are still verified, recorded and used to scope approvers (ADR-003 §5.2 rule 2), but serving several companies from one deployment is a future feature.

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

- **In-memory store:** tests, and watch mode. **Enforce mode refuses it on every transport** (revised 2026-12-05; previously "tests and stdio only"). A client that starts several stdio copies would give each copy its own budgets and holds, which is option (iii) in §4.7. Decided by the board on 2026-12-05 (§8 decision 6).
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
- Each lock file is used only for its lock. Nothing else in the process opens it, because POSIX locks are released when the process closes *any* descriptor of the locked file.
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
  - A post-dispatch record (`durable: false`) is queued in order but doesn't start a flush of its own; the copy's next durable batch or an idle timer flushes it. This is the correct form of the "deferred completion" design in ADR-002. The prototype wrote such records ahead of records already queued, which broke the chain (F-4).
- **The write lock is held through `fsync`.** A copy releases it only after `fsync` returned success, so no copy appends behind bytes whose writer hasn't confirmed them.
- **A copy whose write or `fsync` fails stays alive in the failed state and keeps the write lock** (QA M3). It never acknowledges that batch or any later one, and never releases the lock, so no copy appends behind a batch whose durability is unknown. The other copies' writes wait until the durable-wait timeout and answer with the D9 generic refusal: the deployment fails closed until an operator restarts it. The failing batch N stays at the tail of the file, untouched, and the next startup repairs it like any other tail (§4.5). If the failed copy dies anyway (the client kills it, a crash), the kernel releases the lock. The next writer catches up, and its own `fsync` covers batch N's bytes again: if the device still fails, that `fsync` fails too and that copy enters the failed state in turn; if batch N was lost, the next startup finds the gap and refuses (§4.5).
- **Residual: Linux write-back** (QA second round, LOW-3). After a write-back error, Linux may drop the dirty pages and mark them clean. A later `fsync`, by the next writer or through another descriptor, can then succeed even though batch N's bytes never reached the disk. Batches appended and acknowledged after it then sit behind a hole that shows only at the next startup, which refuses (§4.5). MCPack can't detect this earlier. Recovering means restoring from backup, or accepting a truncation with the offline tool, which can discard acknowledged batches; the tool shows exactly which ones first (§4.5).
- **One hash chain over every record (F-12).** State records and evidence records are both chained, so editing a state record, for example marking a hold approved, breaks verification. Checkpoints (chain head, sequence number, policy hash) go to the evidence sink.
- **Keyed hashes at rest (F-13).**
  - Every content hash written to the journal (hold content, arguments) is an HMAC with the deployment key. The one unkeyed digest that covers arguments, the approver statement's `requestDigest`, is salted per hold, with the salt kept only inside the sealed request (QA NEW-M1; ADR-004 decision 10; ADR-003 RA-9).
  - Principal keys in evidence records are pseudonymous (keyed). Raw subjects and the agent's goal text are stored only where an approver needs them, and they fall under the raw-data retention setting (L-14).
  - **Raw arguments at rest, sealed (2026-12-05).** To run a held call on approval, the gate stores its canonical request, and later its result, sealed with AES-256-GCM under the request key (§5), and deletes them when they are no longer needed (ADR-003 §5.3). The request of an `uncertain` run is kept longer, as a dead letter, until an operator settles it or the dead-letter retention ends (default 7 days; ADR-003 §5.10). They are the only raw arguments in the journal unless the deployment opts in to raw arguments in evidence.
- **Hashes name their method (R-19).** Chain hashes and keyed hashes use the self-describing format in ADR-004 decision 9 (`<alg>:<hex>` and `hmac-<alg>:<keyId>:<hex>`), with SHA-384 as the default.

#### 4.5 Recovery before accepting calls

- **Streaming read.** The journal is read batch by batch, never with a whole-file read, so files above 2 GiB reopen (F-6).
- **Validation.** Every batch is checked for CRC, sequence continuity, chain continuity and duplicate JSON keys in records. A record with duplicate keys can only come from tampering, and it stops startup.
- **Definition of a torn tail** (F-3). Group commits are serialized: batch N+1 is written only after batch N's `fsync` returned. That holds across copies too, because the write lock is held through `fsync`, and a copy whose `fsync` failed never releases it (§4.4). So a crash or power loss can leave at most **one** incomplete or damaged batch, at the end. The bytes from the first invalid batch to the end of the file are a torn tail only if both of these hold:
  1. no valid batch with a higher sequence number appears anywhere after it, and
  2. their length is at most one maximum batch (4 MiB).

  A NUL-filled final block counts as a torn tail.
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
  - a recovered head behind the last checkpoint the sink acknowledged

  Startup stops with a specific error, and the file is left untouched. The operator restores from backup, or uses an offline tool to accept the truncation, and that tool records the decision as a `gap` record. **Before it accepts a truncation, the tool lists every acknowledged batch it would discard** (QA second round, LOW-3): every complete batch after the damage was acknowledged to its callers, so it lists their sequence range and writer, and the calls, holds, approvals and budget changes they recorded. It proceeds only on the operator's explicit confirmation, and the `gap` record names the discarded range. The QA repro of mid-file corruption must be impossible: it refunded 36,000 against a 20,000 cap and used one approval twice.

  **The refusal message presents both recovery options** (board decision 2026-12-05). Startup still refuses, but it doesn't leave the operator guessing. The message, the same in every copy, contains:
  1. **What is damaged:** the journal file (relative to the journal directory), the byte offset, and the sequence number and writer of the first invalid batch.
  2. **The discard list:** every acknowledged batch that accepting a truncation would discard, with its sequence range and writer, and the calls, holds, approvals and budget changes it recorded, by ID only (no arguments or identities). It also gives a digest of that list.
  3. **Option 1, restore from backup,** with the exact command, for example `mcpack journal restore --journal <dir> --from <backup>`, then a restart.
  4. **Option 2, accept the listed truncation,** with the exact command, for example `mcpack journal accept-truncation --journal <dir> --after-seq <n> --discard-digest <digest>`. The tool quarantines the discarded bytes, truncates, and writes the `gap` record naming the range. If the journal no longer matches the listed digest, it refuses, so the operator can only accept the truncation they were shown.

  Phase 19 fixes the command names. The principle stands: the refusal names the damage, shows what each option costs, and gives a command for each.
- **Uncertain reservations.** Reservations without a commit record stay charged as uncertain (TM-16; `q10-durability`). A reconcile path settles them (ADR-003).

#### 4.6 Size limits and compaction (F-6)

- **Caps on caller-controlled fields.** No persisted field is unbounded.
  - Tool names: 128 bytes. A longer or unknown name is recorded as a keyed hash under the content key (§5) plus its length, never raw.
  - Goal text: 500 characters.
  - Facts: at most 1 KiB serialized (`PERSISTED_LIMITS.factsBytes`). A fact value that would push them over is stored as a keyed hash under the content key plus its byte length, marked truncated (`TruncatedFact`), the same way as an over-long tool name; values are replaced longest first until the facts fit. A hold statement then binds the keyed hash (QA second round, LOW-1; CTO default).
  - Engine output (QA second round, LOW-4): at most 16 fired rule IDs of at most 64 bytes, and at most 16 scores with keys of at most 64 bytes. More is an engine error, which fails closed like an engine throw.
  - Identity: a delegation chain of at most 8 hops, each subject at most 256 bytes; a longer one refuses the token (the depth limit of TM-06). Role names, including `approverRole`, at most 64 bytes; a longer one is a configuration error at startup, and a `RoleMapping` that returns one at run time gives no role.
  - **Operational metrics for the caps** (board decision 2026-12-05). The gate reports counts of shortened facts (`TruncatedFact`), of `record_too_large` refusals (at hold time and at decision time), and the distribution of persisted record sizes. It warns when sizes approach the caps, for example when the p99 record size passes 80% of the record limit, or facts, attestations or held requests often come within 10% of theirs. This shows a deployment drifting toward refusals before callers meet them.
  - Records over 16 KiB are rejected before they are queued. A call whose worst-case `authorized` record wouldn't fit is denied when the hold would be created (`record_too_large`; ADR-004 decision 12).
- **Compaction is required before the first gated release** (previously "before GA"). Periodically, under the write lock, by the copy that holds the compaction duty (§4.7); the other copies notice the replaced file and reload it (§4.7 item 9):
  1. Write a snapshot of the **whole live state view** to a new file, with its own chain head: every key the store holds at that moment, so nothing the gate reads is lost (QA second round, LOW-2). These are named explicitly because each is easy to miss: plans; holds that aren't final, including dead letters with their execution history (ADR-003 §5.10), and final holds as minimal tombstones until the tombstone's end (ADR-003 §5.5), so a decided hold stays decided (T-R1); the hold dedupe index entries (ADR-003 §5.1); sealed requests of holds that aren't final; sealed results within their retention; the per-copy seal counters of every request key still in use (ADR-003 §5.3); open and uncertain reservations; rolling-cap windows; undelivered hold events with each subscriber's acknowledged position (ADR-004 decision 11); the sink's acknowledged position; and the highest writer number with the highest configuration generation and its fingerprint (§4.3, §4.7 item 10), so neither restarts from zero. Deleted keys (sealed requests, results, ended tombstones) are not carried over, which is what removes their bytes from the disk (ADR-003 §5.3). Holds and plans closed at a switch of method or content key, and the grants tied to those holds, are dropped, never rewritten (ADR-004 decision 9).
  2. `fsync` it, `rename` it atomically, `fsync` the directory.
  3. Restart the journal from the snapshot. The snapshot's first record is a `checkpoint` whose `nextHash` restates the active method and key IDs: a restatement, not a switch. It links to the head of the journal it replaces, not to zero, and the method for every record after it is computed from it. The restatement is sent to the sink as a checkpoint. At startup, when the sink keeps checkpoints, the gate compares the latest `nextHash` in the local journal with the latest one the sink has acknowledged, and refuses to start if they differ (ADR-004 decision 9).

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
2. **Catch-up and stale reads.**
   - Each copy keeps its own in-memory view of state and remembers how far into the journal it has read.
   - Under the write lock it reads any batches other copies appended, validates them as recovery does (CRC, sequence continuity, chain), and applies them before checking its own batch's `expect` versions.
   - `get` may be one catch-up behind other copies. That is safe: every decision that spends or consumes something (reservations, caps, hold transitions, grants) is a CAS batch, so a stale read can only make `commit` fail with a conflict and retry, never lose an update. `get(key, {fresh: true})` catches up first without the write lock; it reads only complete, valid batches and never repairs.
3. **Sequence numbers and the chain** are assigned when a batch is written under the lock (§4.4), so one chain runs through every copy's records in lock order.
4. **Fencing.** Sequence continuity and the chain detect an unserialised writer; the writer number in each batch is for diagnosis (§4.3).
5. **Recovery.**
   - At startup a copy takes the write lock, validates the whole journal (§4.5), repairs a defined torn tail, writes its `writer` record and releases the lock. Other copies may be running; they wait only for that batch.
   - At most one batch can be torn: the one being written when its writer died. The next copy to take the write lock repairs it during catch-up (§4.5).
   - The startup check against the sink's last checkpoint (§4.5) runs in every copy.
6. **Crash of the lock holder.** The kernel releases the write lock when the process dies. The batch it was writing is either complete and valid, or torn and repaired by the next writer. Its callers were never answered, so nothing was dispatched for it; reservations in a complete batch stay charged as uncertain (TM-16). A copy whose `fsync` fails does not exit: it stays in the failed state and keeps the write lock, so the other copies refuse gated calls after the durable-wait timeout (D9) until a restart, and its batch stays at the tail for normal repair (§4.4, §4.5).
7. **A stalled lock holder** (a GC pause, `SIGSTOP`, a VM freeze) blocks every copy's writes, not only its own. The lock is held only for append and `fsync`, and the durable-wait timeout (ADR-002 §3, D9) turns a long wait into the generic refusal. This is a liveness risk, not a safety one: no copy can write without the lock (TM-57).
8. **Single duties.** Some work must happen once per deployment, not once per copy. Each duty belongs to the copy that holds its duty lock; when that copy exits, another takes the lock and the duty:
   - draining evidence to the sink and recording its acknowledgements
   - delivering hold events (ADR-004 decision 11)
   - the expiry sweep: holds, plans, and held calls whose run passed its deadline (ADR-003 §5)
   - compaction
   - the approver API listener (ADR-004 decision 10), on its Unix socket by default or on a TCP port. A duty lock decides which copy listens; on TCP the bind also fails for a second binder. Other copies retry every few seconds.

   A duty run twice by accident does no harm: sink writes and event deliveries are idempotent, and the sweep's changes are CAS batches.
9. **Compaction** (§4.6) runs under the write lock. It writes the snapshot and renames it over the journal path. Every copy, after taking the write lock, compares the journal path's file identity (device and inode) with its open descriptor; if compaction replaced the file, it reopens it and rebuilds its view from the snapshot before writing. Lock files are never replaced, so the locks are unaffected.
10. **Hash-method or key switch, and other configuration changes.** A switch (ADR-004 decision 9) happens only at startup and only when the switching copy is alone:
    - **Lock order** (QA L12). Before taking any presence lock, a starting copy reads the journal's active setting from complete batches, which needs no lock. If its configured setting differs, it asks for the presence lock **exclusively**, retrying with jitter until a deadline, and never takes the shared lock first. If it already holds the shared lock when it finds that it needs a switch, it releases the shared lock first and then asks for the exclusive one. Two copies that each held the shared lock and asked to upgrade would wait on each other forever. If other copies are running, the exclusive lock can't be had, and the copy refuses to start with a message telling the operator to stop them (for a desktop client, restart the client).
    - Holding it, the copy runs the startup switch batch exactly as decision 9 says (closing records, announcing checkpoint, sink acknowledgement, then serving), then releases the exclusive presence lock and takes the shared one. No other copy can write between the checkpoint and the acknowledgement, because no other copy is running.
    - A running copy that finds, while catching up, a `nextHash` different from its own configured setting stops writing (failed state), refuses gated calls and exits. A copy started later with the old configuration refuses to start, because the one-way rule forbids switching back.
    - When a client starts several copies at once after a configuration change, they race for the exclusive presence lock. One switches; the others then find the journal already on their configured setting and start normally.
    - **Configuration generation and fingerprint** (QA M4, NEW-M2). The operator sets a **configuration generation**, an integer that only goes up: it is raised with every configuration change. Each copy's `writer` record carries the generation and a fingerprint of the configuration: a digest over the generation, the policy hash, the active hash method and key IDs, the request-key IDs, the `requestState` and webhook key IDs, and the approver rules (approver and dead-letter roles, self-approval allowances, the caller-status hook and its timeout). `RecoveryReport.configGeneration` and `configFingerprint` report them. The deployment's current configuration is the one with the **highest generation** in the journal, not the one started last. (The earlier rule, "the copy started last wins", let a stale start roll the configuration back and let copies with different configurations evict each other in turn.)
    - **At startup,** under the write lock, a copy compares its generation with the highest in the journal (CTO default accepted by the board on 2026-12-05, §8 decision 7):
      - **Lower:** it refuses to start, so a stale start can't roll the configuration back. Running copies are untouched.
      - **The same, with the same fingerprint:** it starts normally.
      - **The same, with a different fingerprint:** it refuses to start and evicts no one. Two configurations claiming one generation is an operator error; refusing it is what stops copies from flapping. The message tells the operator to raise the generation.
      - **Higher:** it starts, and its `writer` record makes its configuration current.
    - **Older copies drain, then leave.** A running copy that finds a higher generation while catching up at once stops deciding approvals, stops accepting new gated calls (they get the generic refusal) and gives up its duties, releasing its duty locks and the approver listener. It finishes what it already started: gated calls in flight, and **runs on approval in flight**, whose outcomes it records as usual. A run still unfinished at its execution deadline becomes `uncertain` as usual. Only then does it exit, because two rulebooks must not decide side by side. The client or a supervisor restarts it with the current configuration.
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

**Wrap and build mode.** MCPack's own state is shared across copies. The wrapped or built server's own in-memory state, if it keeps any, is still per copy; MCPack can't share it, and the docs say so.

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
| T-L1 **Write-lock exclusion** | N ≥ 6 copies writing batches at the same time: from a clean start, with a previous holder killed by `SIGKILL`, and in two containers with separate pid namespaces sharing a volume. Batches never interleave, sequence numbers stay continuous and the chain verifies, over at least 200 trials each | Exclusive acquisition shown for the OS lock in `q10-lock-probe` (lifetime mode, one pid namespace); per-batch use and containers not tested |
| T-L2 Same file, different path | Opener through a symlink or bind mount is refused while the lock is held | Shown in `q10-lock-probe` |
| T-L3 No residue | After `kill -9`, or after a failed open, the next process acquires the lock | Shown for `kill -9` in `q10-lock-probe` |
| T-L4 Unserialised writer | A journal with a repeated sequence number or a chain fork stops startup (replaces the epoch-order check, §4.3) | Not built |
| T-D1 **Short write** | Under `RLIMIT_FSIZE` or a full volume: zero effects after the failing write, gated calls refused, and a restart doesn't count unwritten records (QA repro `n5b-shortwrite-gate`) | Fails today (F-2) |
| T-D2 `fsync` failure | Injected at the system-call level, not as a flag: fail closed, no `fsync` retry. **With two copies** (QA M3): the failing copy stays alive in the failed state, keeps the write lock and acknowledges nothing; the other copy's gated calls get the D9 refusal after the durable-wait timeout; after a restart, batch N is kept or repaired as a torn tail and the journal verifies | Not built |
| T-C1 Torn tail | Partial last batch, and a NUL-filled last block: quarantined, a `gap` record written, then startup | Not built |
| T-C2 **Mid-file corruption** | One byte flipped in batch k of n (k < n): startup refused. The QA repro (36,000 over 20,000; one approval used twice) is impossible | Fails today (F-3) |
| T-C3 Whole-file damage | CRLF conversion, or a NUL region followed by valid batches: startup refused | Fails today |
| T-C4 Lost acknowledged tail | Recovered head behind the sink's last checkpoint: startup refused | Not built |
| T-C5 Refusal message | For the damage in T-C2 and T-C3, the startup refusal names the damage, lists the acknowledged batches a truncation would discard (IDs only), and gives the exact command for restoring from backup and for accepting the listed truncation. The accept command refuses if the journal changed since the listing (digest mismatch); after it runs, the `gap` record names the discarded range (board decision 2026-12-05) | Not built |
| T-R1 **Decided holds survive a restart** | Approve (the call runs), restart (cleanly and after `kill -9`), then approve again and check back: nothing runs a second time, and the check-back returns the stored result (ADR-003 H-6). QA found no test of used approvals across a restart (F-8) | No test today |
| T-R2 Budgets survive a restart | Including open and uncertain reservations | Shown (`q09`, `q10-durability`) |
| T-S1 Size | A journal above 2 GiB reopens; with compaction, a 10M-call soak stays bounded | Fails today (F-6) |
| T-S2 Caller-controlled sizes | Oversized tool names and fields are bounded or rejected before persisting. Facts over 1 KiB keep their shorter values and store the longest as `TruncatedFact`; engine output over the rule or score caps fails closed; an over-deep delegation chain refuses the token (QA second round) | Fails today (F-6) |
| T-K1 Duplicate keys | Duplicate keys in a journal record stop startup; duplicate keys in a request are refused at the edge (ADR-003) | Not built (F-16) |
| T-I1 State tamper | A state record with a valid CRC but altered content fails chain verification | Fails today (F-12) |
| T-M1 **Shared budgets** | 2 and 6 copies of one deployment send concurrent gated calls against one plan with a budget of 10, and against one rolling cap: exactly 10 effects, cap respected, the journal verifies. Includes a run on approval racing a direct call for the plan's last unit on another copy (ADR-003 RA-1) | Not built |
| T-M2 **Shared holds** | A hold created through copy A is approved through the approver API served by copy B and runs once; a check-back through copy A returns the stored result. The same call sent to copies A and B at once creates one hold (the dedupe index entry conflicts in one batch). A check-back through copy B right after copy A created the hold finds it through the fresh read, not "unknown" (QA M1) | Not built |
| T-M3 Torn batch from a dead copy | `kill -9` a copy in the middle of a batch while others keep writing: the next writer quarantines the tail and writes a `gap` record; no other record is lost | Not built |
| T-M4 Compaction with copies | Copy A compacts while B and C write: no record lost or duplicated; the chain verifies across the snapshot; B and C reload | Not built |
| T-M5 Switch and configuration with copies | A hash-method switch with another copy running is refused; with every copy stopped it runs; a running copy that sees the switch stops writing; a copy started afterwards with the old setting refuses to start. Two copies started at once that both need the switch never deadlock on the presence lock (QA L12). **Generations** (QA M4, NEW-M2): **upgrade:** a copy with a higher generation starts while an older copy has a run on approval in flight; the older copy stops deciding approvals and taking new gated calls, finishes the run and records its outcome, then exits. **Rollback:** a copy started with a lower generation refuses to start, and the running copies are untouched. **Flapping:** two configurations with the same generation, started alternately, never evict each other: the second refuses to start. A decision on a hold whose request key only the newer copies have is refused with `request_key_unavailable`, and the hold stays `pending` | Not built |
| T-M6 Single duties | Kill each duty holder: another copy takes the duty over within its retry interval; duplicate sink writes and event deliveries are absorbed | Not built |
| T-M7 Stalled holder | `SIGSTOP` the write-lock holder: the other copies refuse gated calls once the durable-wait timeout passes; `SIGCONT` recovers | Not built |
| T-M8 Real clients | Claude Desktop and Cursor with no per-copy launcher: the tools are present in chats, and one budget covers every copy (the board's D4 scenario again) | Not built |
| T-M9 **Lock-handoff latency** | Two and four busy copies on ADR-002's W1 workload: added p99 against one copy. Passes if the lock wait adds no more than half of fsync_p99 at p99; otherwise §4.7 item 11 applies | Not built |

### 8. Decisions (board, 2026-12-05)

The board went through every open decision of this ADR on 2026-12-05. "Board" means the board decided; "CTO default accepted" means the board accepted the CTO's default. **No decision in this ADR is still open.** Accepting the ADR as a whole is a separate step (A4).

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
8. **Journal storage. Decided 2026-12-05 (board): accepted,** with a startup `fsync` measurement, a warning above a configured ceiling, and storage guidance (§4.2; ADR-002 §3, R-29). The measured Railway numbers are a deployment note in ADR-002 §3; the latency budget itself is still open there.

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
- **Phases 18 and 19** build the file store to §4, not to the prototype, and must pass §7. That includes the several-copies design in §4.7 and tests T-M1 to T-M9; T-M9 comes first, because its result decides between (i) and (ii).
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
