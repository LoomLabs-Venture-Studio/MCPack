# ADR-001: Session identity and state

**Status:** Proposed. The board accepts. Revised 2026-12-01 after the QA review; see "Revision" at the end.
**Date:** 2026-12-01
**Phase:** 16, SDK 2.x and identity spike
**Depends on:** D6 (MCPack verifies callers, never issues identity) and D8 (one process, a `StateStore` interface, a durable file store, a single-writer lock, recovery before accepting calls), both approved 2026-11-30.
**Threat model:** `16-THREAT-MODEL.md`, requirements R-1, R-2, R-3, R-8, R-12, R-13, R-14, R-17, R-18, R-19.
**Evidence:**
- `16-SPIKE-REPORT.md`, questions 1, 2, 3, 9 and 10
- `spike/results/q01-*`, `q02-*`, `q03-*` and `q09-*`
- `q10-durability.json`
- `q10-lock-probe.json`
- the QA repros (F-1, F-2, F-3, F-6, F-12, F-13)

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

## Decision

### 1. Identity comes from the verified token, never from the transport

- **Over HTTP**, the caller is a `Principal` built from a verified `AuthInfo` (ADR-004). Token verification is a pluggable `OAuthTokenVerifier` (an OIDC/JWKS adapter, outside core).
- **Over stdio**, the caller is a configured static principal. The static resolver refuses to start over HTTP unless explicitly enabled, and enforce mode over HTTP refuses it outright (TM-03; design, not yet executed).
- **`budgetKey`** is built from issuer, tenant, subject and client ID, never `jti` or `exp`, so a token refresh keeps the same budgets (`q02`). Per-principal rolling caps can also be keyed at user level (TM-04).
- **No identity issuance.** MCPack never issues tokens, stores credentials or keeps an agent registry (D6).

### 2. No protocol sessions. Per-caller state uses server-minted handles bound to the principal (SEP-2567)

| Handle | Prefix | Purpose | Store | Lifetime |
|---|---|---|---|---|
| Session handle | `ses_` | Optional schema-delivery state for `search_tools` | in memory, with a TTL; losing it only means schemas are sent again | sliding TTL, default 2 h |
| Plan handle | `pln_` | Binds a call to an approved plan (ADR-003) | `StateStore`, durable | plan expiry, at most 1 h by default |
| Hold ID | `hold_` | Identifies a held call or plan (ADR-003) | `StateStore`, durable | set by the server; never later than the plan's expiry |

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

#### 4.2 Stores

- **In-memory store:** tests and stdio only. Enforce mode over HTTP refuses to start with it.
- **File store:** an append-only, batch-framed journal holding state and evidence together. One `fsync` per group commit covers the reservation and the "authorized" evidence record for every call in the batch.
  - Node's `fs.fsync` issues `F_FULLFSYNC` on macOS. Raw measurements (`results/fsync-raw.txt`): `F_FULLFSYNC` p50 3.9 ms and p99 6.4 ms, against plain `fsync(2)` at 0.019 ms p50 and 0.040 ms p99, which doesn't flush the drive cache.
  - ADR-002 records why the journal is shared.

#### 4.3 Single-writer lock: an OS advisory lock held for the process lifetime, plus a fencing epoch

**Decision.**
- The file store takes an **OS advisory lock** (POSIX `fcntl` record lock) on a dedicated lock file next to the journal, before recovery.
- It holds the lock for the whole process lifetime.
- The kernel releases it when the process exits for any reason.

**Justification, compared with a lease plus fencing epoch:**
- **Atomic.** The kernel grants the lock in one step. There is no "create the file, then write the pid" window, and no "read, unlink, create" takeover race (F-1: 24 of 40 trials with two writers when a stale lock file existed).
- **Nothing to go stale.** A dead process holds no lock, so no pid or liveness check is needed. That removes both container failure modes:
  - a live owner in another pid namespace looking dead
  - a restarted process that gets the same pid refusing to start forever
- **The same lock for every path.** The lock belongs to the file's inode, so every path that reaches the journal contends for one lock, whether through a symlink or a bind mount.
- **No write-after-expiry window.** A lease can be lost while its holder is paused (a GC pause, `SIGSTOP`, a VM freeze), and the holder can then resume and write; a plain file can't reject a stale epoch at write time. An OS lock can't be lost while the process is alive.

**Fencing epoch, as defense in depth:**
- Each acquisition increments an epoch kept with the lock.
- The new writer appends a `lease` record (epoch, writer ID, start time) before it accepts calls, and every batch header carries the epoch.
- Recovery **refuses to start** if epochs go backwards or interleave. That detects any two-writer history the lock didn't prevent, for example on an unsupported network filesystem.

**Mechanism without an npm dependency:**
- Node core exposes no `flock` or `fcntl`. Node's built-in `node:sqlite` does: SQLite's unix VFS takes POSIX `fcntl` locks, and `PRAGMA locking_mode = EXCLUSIVE` keeps them until the connection closes.
- It is available without a flag from Node 22.13. On Node 22 it prints an ExperimentalWarning; the newer Node on the test machine loads it without one.
- The lock file is used only for the lock and the epoch. Nothing else in the process opens it, because POSIX locks are released when the process closes *any* descriptor of the locked file.

**Acquisition:**
- Retry with jitter until a deadline, closing the connection between attempts, so a failed attempt doesn't keep a shared lock that blocks the winner. Then refuse to start.
- During a rolling deploy, the new process waits up to the deadline for the old one to exit.

**Evidence** (`spike/q10-lock-probe.ts`, `results/q10-lock-probe.json`; 6 processes starting at the same instant, 40 trials each):

| Lock | No lock file | Stale lock or previous holder exited |
|---|---|---|
| Prototype pid file (`journal.ts`) | 5 of 40 trials with more than one writer | 13 of 40 trials with more than one writer |
| OS lock (`node:sqlite`, retry loop) | 0 of 40 trials with more than one writer; 0 with none | 0 of 40 trials with more than one writer; 0 with none |

- Run-to-run variation for the prototype: QA measured 3 of 40 and 24 of 40 on the same race; an earlier run of this probe gave 4 of 40 and 23 of 40.
- An earlier version of the probe made a single attempt with no retry. It never admitted two writers, but left **no** writer in 22 of 40 trials with no lock file and 37–39 of 40 with a stale one. That run is not committed. It is why the acquisition loop with jitter is part of the design.
- A second opener through a symlink, while the lock was held, was refused.
- After `kill -9` of the holder, the next opener acquired the lock at once, with epoch 2.
- **Not tested:** separate pid namespaces. That needs Linux containers sharing a volume. The lock lives in the shared kernel's inode, so the pid namespace is irrelevant by construction, but Phase 19 must test it (T-L1).

**Network filesystems.**
- The journal directory must be on a local filesystem.
- The store refuses to start when it can detect a network filesystem (NFS, SMB/CIFS, 9p, FUSE network mounts; `statfs` type on Linux).
- Elsewhere this is documented as unsupported.

#### 4.4 Journal write path

- **Framing.** Each group commit writes one **batch** = a header (magic, format version, epoch, first sequence number, record count, payload length, CRC32C of the payload) followed by the records.
  - Records carry a sequence number.
  - Limits: 16 KiB per record and 4 MiB per batch.
  - A batch is valid only as a whole.
- **All bytes or fail closed (F-2).**
  - An append writes the full batch, retrying a partial write from where it stopped.
  - A zero-byte write, `ENOSPC`, `EFBIG`, `EIO`, or any `fsync` error puts the journal into a **failed state**. Every waiting and later append is rejected, nothing is acknowledged, and the gate refuses gated calls (D9, enforce mode).
  - `fsync` is never retried after it fails.
  - Nothing is acknowledged before all bytes are written **and** `fsync` has returned success.
  - Leaving the failed state means a restart with recovery.
- **One ordered queue.**
  - Sequence numbers and chain hashes are assigned in queue order, and records reach the disk in that order.
  - A post-dispatch record (`durable: false`) is queued in order but doesn't start a flush of its own; the next durable batch or an idle timer flushes it. This is the correct form of the "deferred completion" design in ADR-002. The prototype wrote such records ahead of records already queued, which broke the chain (F-4).
- **One hash chain over every record (F-12).** State records and evidence records are both chained, so editing a state record, for example marking a hold approved, breaks verification. Checkpoints (chain head, sequence number, policy hash) go to the evidence sink.
- **Keyed hashes at rest (F-13).**
  - Every content hash written to the journal (hold content, arguments) is an HMAC with the deployment key.
  - Principal keys in evidence records are pseudonymous (keyed). Raw subjects and the agent's goal text are stored only where an approver needs them, and they fall under the raw-data retention setting (L-14).
- **Hashes name their method (R-19).** Chain hashes and keyed hashes use the self-describing format in ADR-004 decision 9 (`<alg>:<hex>` and `hmac-<alg>:<keyId>:<hex>`), with SHA-384 as the default.

#### 4.5 Recovery before accepting calls

- **Streaming read.** The journal is read batch by batch, never with a whole-file read, so files above 2 GiB reopen (F-6).
- **Validation.** Every batch is checked for CRC, sequence continuity, epoch order and duplicate JSON keys in records. A record with duplicate keys can only come from tampering, and it stops startup.
- **Definition of a torn tail** (F-3). Group commits are serialized: batch N+1 is written only after batch N's `fsync` returned. So a crash or power loss can leave at most **one** incomplete or damaged batch, at the end. The bytes from the first invalid batch to the end of the file are a torn tail only if both of these hold:
  1. no valid batch with a higher sequence number appears anywhere after it, and
  2. their length is at most one maximum batch (4 MiB).

  A NUL-filled final block counts as a torn tail.
- **Repairing a torn tail.**
  1. Copy the discarded bytes to a quarantine file.
  2. Truncate.
  3. Append a `gap` evidence record (bytes discarded, last good sequence number) before accepting calls.

  Verifying the chain therefore shows the discontinuity. A truncated file never verifies as clean.
- **Every other kind of damage stops startup.** This includes:
  - an invalid batch followed by a valid later one
  - a tail longer than one batch
  - a non-empty file whose first batch is invalid (for example after a CRLF conversion)
  - a sequence gap
  - an epoch regression
  - a recovered head behind the last checkpoint the sink acknowledged

  Startup stops with a specific error, and the file is left untouched. The operator restores from backup, or uses an offline tool to accept the truncation, and that tool records the decision as a `gap` record. The QA repro of mid-file corruption must be impossible: it refunded 36,000 against a 20,000 cap and used one approval twice.
- **Uncertain reservations.** Reservations without a commit record stay charged as uncertain (TM-16; `q10-durability`). A reconcile path settles them (ADR-003).

#### 4.6 Size limits and compaction (F-6)

- **Caps on caller-controlled fields.** No persisted field is unbounded.
  - Tool names: 128 bytes. A longer or unknown name is recorded as a keyed hash under the content key (§5) plus its length, never raw.
  - Goal text: 500 characters.
  - Facts fields: bounded.
  - Records over 16 KiB are rejected before they are queued.
- **Compaction is required before the first gated release** (previously "before GA"). Periodically:
  1. Write a snapshot of the state view to a new file, with its own chain head: plans, holds, approvals (including used ones until their expiry), open and uncertain reservations, and rolling-cap windows. Holds, grants and plans closed at a switch of method or content key, and the used approvals tied to those holds, are dropped, never rewritten (ADR-004 decision 9).
  2. `fsync` it, `rename` it atomically, `fsync` the directory.
  3. Restart the journal from the snapshot. The snapshot's first record is a `checkpoint` whose `nextHash` restates the active method and key IDs: a restatement, not a switch. It links to the head of the journal it replaces, not to zero, and the method for every record after it is computed from it. The restatement is sent to the sink as a checkpoint. At startup, when the sink keeps checkpoints, the gate compares the latest `nextHash` in the local journal with the latest one the sink has acknowledged, and refuses to start if they differ (ADR-004 decision 9).

  Evidence the sink has acknowledged can be dropped from the local buffer. Committed and reconciled `op:` records are pruned.
- **Space reserved for refusals.** Disk space is reserved for refusal and gap records (D9).

### 5. Keys

- **`requestState` HMAC key:** may be per-process, because v2.0 runs one process (D8) and holds are durable through `hold_id`.
- **Argument and content hashing key, and the pseudonymous-principal key:** these come from deployment configuration and are never written to the journal (TM-48). Plan-handle hashes (§2) and hashed tool names (§4.6) use the content key.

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

### 7. Tests Phases 17–19 must pass

| Test | What it shows | Status today |
|---|---|---|
| T-L1 **Stale-lock race** | N ≥ 6 processes starting at the same instant: with no lock, with a previous holder killed by `SIGKILL`, and in two containers with separate pid namespaces sharing a volume. Never more than one writer, over at least 200 trials each | Same-namespace race shown for the OS lock in `q10-lock-probe`; containers not tested |
| T-L2 Same file, different path | Opener through a symlink or bind mount is refused while the lock is held | Shown in `q10-lock-probe` |
| T-L3 No residue | After `kill -9`, or after a failed open, the next process acquires the lock | Shown for `kill -9` in `q10-lock-probe` |
| T-L4 Epoch fencing | A journal with interleaved or regressing epochs stops startup | Not built |
| T-D1 **Short write** | Under `RLIMIT_FSIZE` or a full volume: zero effects after the failing write, gated calls refused, and a restart doesn't count unwritten records (QA repro `n5b-shortwrite-gate`) | Fails today (F-2) |
| T-D2 `fsync` failure | Injected at the system-call level, not as a flag: fail closed, no `fsync` retry | Not built |
| T-C1 Torn tail | Partial last batch, and a NUL-filled last block: quarantined, a `gap` record written, then startup | Not built |
| T-C2 **Mid-file corruption** | One byte flipped in batch k of n (k < n): startup refused. The QA repro (36,000 over 20,000; one approval used twice) is impossible | Fails today (F-3) |
| T-C3 Whole-file damage | CRLF conversion, or a NUL region followed by valid batches: startup refused | Fails today |
| T-C4 Lost acknowledged tail | Recovered head behind the sink's last checkpoint: startup refused | Not built |
| T-R1 **Used approvals survive a restart** | Approve, use, restart (clean and after `kill -9`), replay: refused. QA found no test today (F-8) | No test today |
| T-R2 Budgets survive a restart | Including open and uncertain reservations | Shown (`q09`, `q10-durability`) |
| T-S1 Size | A journal above 2 GiB reopens; with compaction, a 10M-call soak stays bounded | Fails today (F-6) |
| T-S2 Caller-controlled sizes | Oversized tool names and fields are bounded or rejected before persisting | Fails today (F-6) |
| T-K1 Duplicate keys | Duplicate keys in a journal record stop startup; duplicate keys in a request are refused at the edge (ADR-003) | Not built (F-16) |
| T-I1 State tamper | A state record with a valid CRC but altered content fails chain verification | Fails today (F-12) |

### 8. Open decisions for the board (to accept ADR-001)

1. **Lock mechanism.** Accept Node's built-in `node:sqlite` as the OS-lock provider. That sets the durable store's floor at **Node 22.13**; Node 20 reached end of life on 2026-04-30, and ADR-002 proposed Node 20 or later.
   - The alternative is a small native addon in an optional package. That keeps core at zero npm dependencies only if the file store moves to that package.
2. **Network filesystems unsupported** for the journal, refused where detectable.
3. **Startup refuses on any damage that isn't a defined torn tail.**
   - Safety over availability: the operator must restore or explicitly accept a truncation.
4. **Compaction and field-size caps move ahead of the first gated release** (the roadmap said "before GA").

## Alternatives considered

| Alternative | Why not |
|---|---|
| Key state on the transport session ID | Absent on 2026-07-28 (`q01`); the `'__stdio__'` fallback is the bug (`q03`) |
| `requestState` as the session | Lives only across retries of one request, round-trips through the client, 10-minute default TTL |
| Key state on self-reported `clientInfo` | Not authenticated; collides across instances |
| One implicit plan or session per principal | Breaks with concurrent jobs (`q09`; ADR-003) |
| Reservations in memory only | A restart refills every allowance (D8) |
| Pid lock file (the prototype) | Not atomic, wrong across pid namespaces, path-dependent (F-1; `q10-lock-probe`) |
| Lease file with heartbeat and fencing epoch only | Needs clocks and a holder that reliably stops before expiry; a paused process can write after its lease is gone, and the file can't reject it at write time. Kept as defense in depth (the epoch), not as the lock |
| SQLite as the whole file store, not only the lock | Would give transactions, `ENOSPC` handling, corruption detection, no 2 GiB read limit, and `VACUUM`. Changes D8's "append-and-fsync" design and needs application-level group commit to keep throughput. Worth evaluating in Phase 19; not decided here |

## Consequences

- **Phase 17** replaces `session.ts` keying with principal-bound handles and adds the `resolveIdentity` hook. Its acceptance test 2 (a handle minted for A is rejected for B) is shown in the prototype for plan and hold handles (`q09`, `q04`).
- **Phases 18 and 19** build the file store to §4, not to the prototype, and must pass §7.
- **Node floor.** MCPack 2.0 requires Node 20 or later for SDK 2.x. The durable store requires Node 22.13 or later if decision 1 is taken.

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
