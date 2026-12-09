---
phase: 19-sealed-policy-shared-journal-evidence
plan: 03
status: complete
requirements: [R-13, R-29]
---

# 19-03 Summary: the journal I/O layer

ADR-001 §4.3 (locks, RT-17, network filesystems) and §4.4 (all bytes, failed state); ADR-002 §3 (startup measurement); D-19-02, D-19-12, D-19-13, D-19-35; 19-FORMAT-DRAFT §1, §2.5, §6.1, §11 (signed off 2026-12-09). Wave 1, no format dependency beyond §2.5.

Commits on `feature/19-03-journal-io` (from `feat/19-sealed-journal` at 891b460, which hadn't moved at the end):
- `d395495` feat(19-03): FileOps with the failed state, directory rules and filesystem checks (Task 1)
- `913249e` feat(19-03): fsync probe, CRC-32 batch checksum and the node:sqlite lock module (Task 2)
- `076fc88` docs(19-03): summary of the journal I/O layer
- after the CTO's review: `829d930` feat(19-03): refuse ramfs like tmpfs; then this summary's update with the CTO's decisions

## The `zlib.crc32` finding

**`zlib.crc32` exists on Node 22.13.0 (the engines floor, CI's core job) and on 22.23.3.** On both, `crc32('123456789')` is `0xcbf43926`, the standard CRC-32 check value, and continuing a checksum over parts gives the same result. So §2.5 option (a) stands as signed; no CRC32C fallback was written. Both test files also pass on Node 22.13.0 (63 of 63), which checks `node:sqlite` (SQLite 3.47.2 there, 3.51.3 on 22.23.3), `--disable-warning` and the SQLite error codes on the floor.

## What was built

- **`src/journal/fileops.ts`** (R-13, ADR-001 §4.4)
  - `RawFs`: one system call per method, no policy; `nodeRawFs` is the real one. Tests wrap it (D-19-35).
  - `createFileOps(raw?)` returns `FileOps`, which holds the policy:
    - `appendAt(fd, data, position)` writes every byte, continuing a short write from where it stopped.
    - A zero-byte write or **any** write error enters the **failed state**. So does any error from `fsync`, `fsyncDir` (including failing to open the directory) or `ftruncate`.
    - `fsync` is never retried: once failed, every call rejects with `JournalFailedError` (`failure: { op, code, message }`, the first failure), reads and `close` included. A call in flight rejects when it resumes.
    - Also `readAt` (reads until full or EOF), `fsyncDir`, `open`, `close`, `ftruncate`, `link`, `rename`, `unlink`, `mkdir`, `chmod`, `stat`, `lstat`, `statfs`.
- **`src/journal/dir.ts`** (§1, §11.1)
  - `prepareJournalDir(dir, { fileOps, uid? })`:
    - refuses a relative path;
    - creates `journal.dir`, missing parents and `quarantine/`, `locks/` and `duties/` with mode 0700, `chmod`ing after `mkdir` so the umask can't change the mode;
    - accepts a directory another copy created at the same moment (`EEXIST`), then checks it like any other;
    - refuses an existing directory or subdirectory that is a symbolic link, isn't a directory, or isn't this user's with mode 0700;
    - `fsync`s each new directory's parent.
  - `ensureJournalSubdir(root, 'evidence' | 'approver', …)` creates the on-demand subdirectories the same way.
  - `createFileDurably`, `renameDurably` and `linkDurably` `fsync` the directory after a create, rename (both directories when they differ) or link.
  - `locksDir()` is for the lock module only. `NATIVE_WINDOWS_REFUSAL` (§11.1) is thrown when `process.getuid` is missing, and exported for 19-07's FS-9.
- **`src/journal/fs-check.ts`** (D-19-13)
  - `checkJournalFilesystem(dir, { fileOps, allowTmpfsForTests?, platform?, warn? })` reads `statfs` `f_type` on Linux, compared as unsigned 32-bit (a sign-extended CIFS or SMB2 type is still caught):
    - refuses NFS, SMB, CIFS, SMB2, 9p, FUSE, Ceph and AFS with the §11.1 text;
    - refuses tmpfs and ramfs unless the test flag is set, with the §11.1 tmpfs text in the same shape (`… is on ramfs, which is lost at reboot. …`; ramfs added at the CTO's review);
    - logs the §11.2 overlayfs warning once per call and returns it.
  - A directory that doesn't exist yet is checked on its nearest existing parent.
  - Off Linux nothing is checked (`checked: false`).
  - **Magic numbers checked against `linux/magic.h`:** NFS `0x6969`, SMB `0x517B`, CIFS `0xFF534D42`, SMB2 `0xFE534D42`, 9p `0x01021997`, FUSE `0x65735546`, Ceph `0x00C36400`, AFS `0x5346414F` **and kAFS `0x6B414653`** (the header has both; RESEARCH §10.3 listed one), tmpfs `0x01021994`, ramfs `0x858458F6`, overlayfs `0x794C7630`. On this machine `/mnt/c` reports 9p and the WSL2 disk ext4.
- **`src/journal/fsync-probe.ts`** (R-29, ADR-002 §3, D-19-12)
  - `probeFsync(dir, { fileOps, mode?, ceilingMs?, now?, warn? })` uses `fsync-probe.tmp` in the journal directory, truncating a stale one.
  - Each sample appends a fresh 4 KiB random block and times the `fsync` alone. It stops at 64 samples or 500 ms, whichever comes first, after at least one sample, then deletes the file.
  - Returns the frozen §8 shape `{ samples, p50Ms, p99Ms, maxMs, budgetMs, ceilingMs, overCeiling }`:
    - percentiles are nearest rank, so with at most 64 samples p99 is the maximum;
    - milliseconds have three decimals;
    - `budgetMs = 1 + 2 × p99Ms`.
  - Above the ceiling (default 25) it logs the §11.2 text once (singular "1 sample"). `mode: 'off'` returns `null` and logs nothing.
  - An error during the probe is the one reported; a cleanup error after a good probe is reported too.
- **`src/journal/checksum.ts`**: `batchChecksum(data, previous?)` is CRC-32 (IEEE) through `zlib.crc32`, unsigned, and can be continued over parts.
- **`src/journal/locks.ts`** (D-19-02, RT-17)
  - `openJournalLocks(journalDir, { probe? })` is async. It returns `JournalLocks`, whose `LockProvider` part is the seam D-19-35 and 19-08 inject: `tryExclusive(name)`, `tryShared(name)`, `release(name)`, `held(name)`, `close()`. It also has `selfCheck()`.
  - Lock names are §1's: `write`, `presence`, `duty-listener`, `duty-events`, `duty-drain`, `duty-sweep`, `duty-compaction` (file `<name>.lock`).
  - **Exclusive** is a `BEGIN EXCLUSIVE` transaction held until release. **Shared** is `BEGIN` plus a read of the one-row table `lock (id = 1, v)`.
  - `busy_timeout = 0`, so a busy try returns `false` at once and never sleeps. A busy shared read is rolled back.
  - Verified on both Node versions before writing: **a failed attempt leaves no lock behind**, not even the shared or pending lock SQLite takes on the way to exclusive (LK-1, LK-2 prove it again).
  - **Rule 1 (one opener):**
    - one connection per lock file, opened on first use;
    - a second open of the same lock directory in the process is refused, compared by device and inode, so a symbolic link or trailing slash doesn't get round it;
    - only `locks.ts` and `dir.ts` name the directory (test scan).
  - **Rule 2 (a real table):** the table is created under `BEGIN IMMEDIATE` before the first lock. Creating it backs off, keeping no lock, when another process is in the way. A lock file in WAL mode, or one that isn't a database, is refused.
  - **Self-check:** it needs the shared presence lock held. A child (`node -e`, inline script, 10 s timeout) tries the presence lock exclusively once and releases at once. `acquired` refuses with the §11.1 text; no answer refuses too (below). The child never creates a missing lock file.
  - `probeExclusiveInChild(file)` is the self-check's child, also used by the tests as "another process".
  - **`node:sqlite` is loaded by `await import('node:sqlite')`** when the locks are opened, so a deployment without a journal never sees Node 22's ExperimentalWarning.
- **`test/support/fault-fs.ts`** wraps any `RawFs`:
  - queued `shortWrite(n)` and `zeroWrite()`;
  - `fail(op, code)` for any operation (`ENOSPC`, `EFBIG`, `EIO`, …);
  - `before(op, hook)` (fake clocks, racing creators);
  - `statfsType(type)`;
  - call counters per operation and the path of every `fsync`.

## Tests

- **`test/journal-io.test.ts`** (49 tests):
  - IO-1 (2): one short write, then several at a later position;
  - IO-2 (5): a zero-byte write, `ENOSPC`, `EFBIG`, `EIO`, and a short write then `ENOSPC`. Every FileOps call rejects afterwards, no call reaches the disk, nothing is acknowledged;
  - IO-3 (3): an `fsync` error, then no second `fsync`; a call in flight rejects on resume; directory `fsync`, failed directory open and `ftruncate` errors; a close error doesn't mask the `fsync` error;
  - IO-4 (18): the exact 9p text; each refused type, including both AFS magics and sign-extended CIFS and SMB2; the magic table; tmpfs only with the flag; ramfs refused like tmpfs, with its text, and passing only with the flag; overlayfs warns once; ext4 and macOS; nearest existing parent; `statfs` errors pass through;
  - IO-5 (11): parents and subdirectories created 0700 with the exact `fsync` sequence; a restrictive umask; the `EEXIST` race; 0755, another owner (stubbed uid), both; a subdirectory's mode; a symbolic link (with and without trailing slash) and a file; relative and empty paths; native Windows; durable create, rename and link;
  - IO-6 (7): the 64-sample cap with exact p50, p99, max and budget; the 500 ms cap with an injected clock; the §11.2 example (31.2 ms, 64 samples, 63.4 ms) word for word; one slow sample; a higher ceiling; `console.warn` by default; `'off'`; a real probe; an `fsync` error and a cleanup error;
  - IO-7 (2): the check value and continuation; bit 0 and bit 7 flipped in each of 300 bytes, and a torn byte, all detected;
  - plus a pass-through test of every call on a real directory.
- **`test/journal-locks.test.ts`** (15 tests; every one that starts a child gets 60 s):
  - LK-1 (2): exclusive blocks a child's exclusive; while a child holds a lock exclusively, both tries return `false` and keep nothing;
  - LK-2 (3): shared on a new lock database blocks a child's exclusive; a second process shares it; after a failed attempt another process gets the lock; a first open while another process holds the lock; creating the table backs off;
  - LK-3 (2): a second opener refused by any path until closed; the `src/` scan (the plan's pattern, plus `'locks'`, `${…}/locks` and `.lock'` file names);
  - LK-4 (4): the real self-check passes; stubbed `acquired` gives the exact §11.1 text; no answer; no presence lock; the child's missing-file, crash and timeout errors;
  - plus closing releases every lock; misuse; WAL or non-database files; an unopenable file.

**Gates (Node 22.23.3), each plan verify command run whole:**

| | Test files | Tests | Statements | oidc package |
|---|---|---|---|---|
| Before (891b460) | 67 | 3,080 | 99.83% | — |
| Task 1 verify | 68 | 3,119 | 99.82% | 5 files, 416 tests, 100% (unchanged) |
| Task 2 verify | 69 | 3,143 | 99.84% (8,182 / 8,195) | 5 files, 416 tests, 100% (unchanged) |
| Both verifies after the review (`829d930`, final) | 69 | 3,144 | 99.84% (8,185 / 8,198) | 5 files, 416 tests, 100% (unchanged) |

`src/journal/` is at 100% statements, functions and lines. Typecheck, test typecheck and build pass. The plan's lock-directory grep finds nothing. `npm run check:invisible` passes, and so does the privacy check.

## Deviations and choices for the CTO

1. **`openJournalLocks` is async** (the plan doesn't say). The first version loaded `node:sqlite` with `process.getBuiltinModule`. The static guard IE-9 (W8-L3, `test/guards.test.ts`, not in this plan's files) forbids that in `src/`, because the import scan can't see it. A dynamic `import()` is seen, and keeps the warning off deployments without a journal; a static import would print it for every Node 22 user once 19-07 wires the store into `serve.ts`. The try-locks stay synchronous.
2. **The failed state is wider than the four named errors.** The plan names a zero-byte write, `ENOSPC`, `EFBIG` and `EIO`. The must-have ("every append writes all bytes or the FileOps enters the failed state") and ADR-001's "all bytes or fail closed" cover any write error, so any write error fails it. So do directory-`fsync` errors, including failing to open the directory, and `ftruncate` errors.
3. **FileOps has five calls the plan doesn't list:** `close`, `unlink`, `mkdir`, `chmod` and `lstat`. `dir.ts` and the probe need them; they are in `fileops.ts` only.
4. **The connection stays open between attempts.** ADR-001 §4.3 "Acquisition" says to close the connection between attempts, "so a failed attempt doesn't keep a shared lock". The module doesn't close it:
   - closing would reopen the file per attempt, against RT-17 rule 1's one connection per file;
   - the experiment and LK-1 and LK-2 show a failed `BEGIN EXCLUSIVE`, or a busy shared read, keeps no lock in SQLite's default locking mode. The spike's `locking_mode = EXCLUSIVE`, which does keep locks, isn't used;
   - the ADR wording needs a change-log entry (item 34 below).
5. **New message texts for cases §11.1 doesn't list.** All start `MCPack:`. **Accepted by the CTO as [DOCUMENTED] additions** (below):
   - symbolic link: `MCPack: the journal directory must be a directory, not a symbolic link, but "<path>" is one.`
   - not a directory: `MCPack: the journal directory "<path>" exists but isn't a directory.`
   - the ownership row, for another owner or a subdirectory: `… but it belongs to user <uid> (not <uid>)`, `… and has mode 0750`, `MCPack: the journal directory's quarantine/ must belong …`. The §11.1 text for the mode case is unchanged.
   - the self-check's child gave no answer: `MCPack: the journal lock self-check failed: its child process gave no answer (<reason>), so the journal's locks can't be trusted.`
   - ramfs: `MCPack: the journal directory is on ramfs, which is lost at reboot. Use a local disk.` (the tmpfs text's shape).
   - unusable lock file: `MCPack: the journal lock file <name>.lock can't be used: <reason>.` (WAL mode, not a database, can't open).
   - second opener: `MCPack: the journal's lock files are already open in this process; a second opener would silently drop their locks (red team RT-17).`
   - the failed state, `JournalFailedError`: `MCPack: the journal failed (<op>: <code>); nothing more is written or acknowledged until a restart.` Internal; the operator's D9 log is §11.2's.
   - Programming errors are `MCPack: internal: …`.
6. **No info log line for the probe's numbers.** D-19-12 says the probe "logs p50, p99, max and n", but §11 has no text for that line. The probe returns them for `metrics().journal.fsyncProbe` and logs only the §11.2 warning. **Decided by the CTO: no info log** (below).
7. **Missing parents are created with mode 0700** too: §1 speaks only of `journal.dir`. With mode 0700 the parents only ever give less access, never more. **Accepted by the CTO** (below).
8. **ramfs.** `RAMFS_MAGIC 0x858458f6` is lost at reboot like tmpfs, but §1 and D-19-13 name tmpfs only. **Decided by the CTO: refused like tmpfs** (`829d930`, below).
9. **Limits to know:**
   - The self-check child runs `process.execPath -e`. Under a host whose `execPath` isn't Node (Electron without `ELECTRON_RUN_AS_NODE`), it fails closed with the "no answer" text. **Carried to 19-07 by the CTO** with a suggested fix (below).
   - The one-opener registry is per module instance, so it doesn't span worker threads. SQLite's own in-process lock tracking still applies there; MCPack doesn't open journals from workers.
   - The overlayfs warning is once per check call, not deduplicated across the process.

## The CTO's decisions (19-03 review, 2026-12-09)

1. **ramfs is refused like tmpfs** in enforce mode (outside tests): it is also lost at reboot. Same message shape as tmpfs, naming ramfs; the test-only flag accepts both. Done in `829d930`, with one IO-4 case.
2. **The new error texts for cases §11.1 doesn't list** (deviation 5, the ramfs text included) are accepted as **[DOCUMENTED]** additions.
3. **No info log for the fsync probe.** Its numbers go to `metrics()` only; the §11.2 warning above the ceiling stays. This settles D-19-12's "logs p50, p99, max and n" for 2.0.
4. **Missing parent directories created with mode 0700 are fine.**
5. **Electron hosts** (carried to 19-07, or later): the lock self-check fails closed there, because `process.execPath -e` doesn't run Node in an Electron process, and Claude Desktop extensions run in an Electron utility process. Suggested fix: when `process.versions.electron` is set, spawn the child with `ELECTRON_RUN_AS_NODE=1` in its environment.

## ADR change-log items (D-19-37)

Numbering continues from `19-CONTEXT.md` (items 20–32). No ADR was edited.

- **27 (confirmed):** the checksum is CRC-32 (IEEE) through `zlib.crc32`, present from Node 22.13.0; ADR-001 §4.4's "CRC32C" changes to that.
- **33. ADR-001 §4.4 "All bytes or fail closed".**
  - Any write error, not only `ENOSPC`, `EFBIG` and `EIO`, enters the failed state.
  - So do directory-`fsync` errors (including opening the directory) and `ftruncate` errors.
  - In the failed state every call is refused, reads included, and a call in flight is refused when it resumes.
- **34. ADR-001 §4.3 "Mechanism" and "Acquisition"**, the SQLite calls Phase 19 settles:
  - exclusive is `BEGIN EXCLUSIVE` in the default locking mode, held until release (not `locking_mode = EXCLUSIVE`);
  - shared is `BEGIN` plus a read of the one-row table `lock (id = 1, v)`, created under `BEGIN IMMEDIATE`;
  - `busy_timeout = 0`; WAL lock files are refused;
  - "closing the connection between attempts" is replaced by "a failed attempt keeps no lock (verified); the one connection per file stays open (RT-17 rule 1)";
  - the self-check child is `node -e` with a 10 s timeout.
- **35. ADR-001 §4.3 "Network filesystems"** (D-19-13):
  - the refused `f_type` list includes both AFS magics;
  - ramfs is refused with tmpfs, outside tests (CTO decision);
  - a missing directory is judged by its nearest existing parent;
  - tmpfs is refused outside tests and overlayfs warns;
  - macOS isn't detected (documented).
- **36. ADR-002 §3 "Startup measurement"**, the probe's parameters:
  - 64 samples or 500 ms, at least one;
  - 4 KiB random appends, with the `fsync` timed alone;
  - nearest-rank percentiles, three decimals;
  - the warning only above the ceiling; `'off'` skips both.

## Carry items

**For 19-04 (format):**
- Use `batchChecksum` from `src/journal/checksum.ts` for `payloadCrc` and `headerCrc` (header bytes 0–39). It returns an unsigned 32-bit number: write it with `writeUInt32LE`. Continue it over frames with the `previous` argument rather than concatenating.
- Recovery reads go through `FileOps.readAt`, which returns fewer bytes only at the end of the file (a short header there is a torn tail).

**For 19-07 (file store and startup):**
- **Startup order:**
  1. `checkJournalFilesystem(dir, { fileOps, allowTmpfsForTests })` first, so nothing is created on a refused filesystem. Wire the flag only from test-only factories.
  2. `prepareJournalDir(dir, { fileOps })`.
  3. `await openJournalLocks(dir)`.
  4. `tryShared('presence')`: a plain retry until 19-08's wait strategy.
  5. `selfCheck()`, which throws unless presence is held shared.
  6. `probeFsync(dir, { fileOps, mode: journal.fsyncProbe, ceilingMs: journal.fsyncBudgetCeilingMs })`.
- Its result is `metrics().journal.fsyncProbe` as is. `journal.state` is `fileOps.state`.
- Validating `fsyncBudgetCeilingMs` (1–10,000) is config's (§6.1).
- Native Windows: refuse first with `NATIVE_WINDOWS_REFUSAL` from `dir.ts` (FS-9). `dir.ts` also throws it when `process.getuid` is missing.
- **Writer:**
  - acknowledge only after `appendAt` and then `fsync` both resolved;
  - on `JournalFailedError`, keep the write lock: don't call `release('write')` (ADR-001 §4.4, QA M3);
  - `tryExclusive` throws, rather than returning `false`, if this process already holds the lock, so a flush must release before the next try.
- Create the journal file and quarantine files with `createFileDurably`, and rename or link with `renameDurably` or `linkDurably`, so the directory is `fsync`ed.
- **Probe:** no info log line (CTO decision 3); its numbers go to `metrics()` only. Still to decide with the CTO: whether the probe shares the store's `FileOps`. Recommended yes: an `fsync` error during the probe then fails the journal before serving.
- **Electron hosts (CTO decision 5):** make the lock self-check work in an Electron process, such as a Claude Desktop extension's utility process. When `process.versions.electron` is set, `probeExclusiveInChild` should spawn `process.execPath` with `ELECTRON_RUN_AS_NODE=1` in the child's environment. Today the self-check fails closed there with the "no answer" text. Test it with a stubbed `process.versions.electron` and spawn environment.

**For 19-08, 19-10, 19-12 and 19-15:**
- **19-08:** `LockProvider` is the injection seam; the wait strategy wraps the try-locks. Don't close connections between attempts (item 34). `probeExclusiveInChild` serves as another process in multi-process tests.
- **19-10:** the bin opens the locks with `openJournalLocks` and calls `tryExclusive('presence')` (exit 1 when `false`).
- **19-12:** the duty names are `LockName`'s `duty-*` values.
- **19-15:** compaction renames and links through `renameDurably` and `linkDurably`.
- **19-18 (docs, board-visible item 10):** the refused filesystems are network filesystems, tmpfs **and ramfs**.
