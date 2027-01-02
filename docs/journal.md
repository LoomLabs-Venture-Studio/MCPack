# The journal (v2.0)

The journal is a directory on the gate's machine where MCPack keeps everything a decision depends on: plans, quotas and rolling caps, holds and approvals, reservations, and the evidence record of every decision. It is append-only, written in batches that are flushed to the disk (`fsync`) before the gate acts on them, and chained with hashes so a changed or missing record shows.

With a journal:

- **Restarts lose nothing.** A spent quota stays spent and a used approval stays used after a clean restart or a crash (`kill -9`, power loss).
- **Every decision is on disk before it takes effect.** A call's `authorized` record is durable before the tool runs, and a refusal's `denied` record before the refusal is sent (board decision Q2 (a)).
- **The gate's clock never goes backwards**, across restarts and across copies: startup restores the highest time the journal has seen, and every copy reads the times the others write (see [the gate's clock](#the-gates-clock)).

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). This page covers the journal's directory and storage, [several copies of one deployment](#several-copies-of-a-deployment), compaction, key switches, recovery and the `mcpack` command. Where evidence goes from the journal (the sink, the buffer, checkpoints) is in [evidence](evidence.md).
>
> **One machine.** Every copy of a deployment must run on the same machine and share its journal directory. A hosted server runs one copy. See [Copies on one machine only](#copies-on-one-machine-only).

## When you need one

| Deployment (enforce mode) | Journal |
|---|---|
| With a rulebook, a risk engine, or both | **Required** (`journal.dir`). Without it, startup refuses. |
| Roles only (no rulebook, no risk engine) | Optional. Without one, the deployment runs as v1.1 did and says so once at startup: `MCPack: no journal configured: decisions are not recorded.` |

A journal also needs `config.keys` (the journal's hash chain and the pseudonyms in its evidence are keyed) and `config.manifest` (the journal records the deployment's configuration generation and manifest hash; see [the manifest](manifest.md)).

## Configuration

```ts
import { createMCPackServer, fileKeyProvider } from '@llvs/mcpack';

const server = await createMCPackServer({
  name: 'payments', version: '1.0.0', tools,
  keys: fileKeyProvider({ path: '/etc/mcpack/payments/keys.json' }),
  manifest: { file: '/etc/mcpack/payments/manifest.json', hash: 'sha384:4b1d0c…e92a' },
  journal: { dir: '/var/lib/mcpack/payments' },
  identity, roleMapping,
});
```

`journal` works the same way in build, wrap and proxy mode. To make the key file `fileKeyProvider` reads, run `mcpack keys init /etc/mcpack/payments/keys.json` once (see [`keys init`](#keys-init)).

| Key | Default | Meaning |
|---|---|---|
| `dir` | (required) | Absolute path of the journal directory. |
| `durableWaitTimeoutMs` | 2,000 (100–60,000) | How long a gated call may wait for its records to reach the disk (the write lock, the write and the `fsync`). Past it, the call gets the generic refusal. |
| `fsyncBudgetCeilingMs` | 25 (1–10,000) | Startup warning when 1 ms + 2 × the measured `fsync` p99 is above this. |
| `fsyncProbe` | `'startup'` | `'off'` skips the startup measurement and its warning. |

Not configurable: the 5 s clock tolerance between copies, the reserved disk space ([evidence](evidence.md#the-buffer-and-when-evidence-cant-be-written-d9)), the [duty timings](#single-duties) and the [compaction triggers](#compaction).

## The directory

```
/var/lib/mcpack/payments/          journal.dir (mode 0700)
  journal                           the journal: state and evidence, append-only
  journal.damaged-<unix ms>         only after `mcpack journal restore`: the replaced journal, kept for forensics
  journal.restore.tmp               only while `mcpack journal restore` runs: the verified copy of the backup
  journal.kept                      only after a compaction: the replaced journal, until it is no longer needed
  journal.kept-<unix ms>            only after a compaction met a journal.kept whose evidence may not be sent: yours to check and move away
  journal.compact.tmp               only while a compaction writes its snapshot
  quarantine/                       bytes cut from the journal (a repaired torn tail, an accepted truncation)
  locks/                            lock files; only MCPack's lock module opens anything here. handover.lock is a newer
                                    version's, to take the journal over
  duties/                           one heartbeat file per single duty (<name>.hb), touched every second, never flushed
  approver/                         the approver socket (approver.sock), when the listener is on its default path
  evidence/                         the default evidence sink's files and checkpoints.jsonl (see evidence.md)
  fsync-probe.tmp                   exists only during the startup fsync measurement
```

`approver/` and `evidence/` are created when first needed, with the same rules as the others.

The directory is created with mode 0700 when it is missing. An existing one must belong to the gate's user and have mode 0700; anything else (another owner, a wider mode, a symbolic link) refuses startup.

- **Back it up** by copying the whole directory while the gate is stopped, or the `journal` file alone at any time. A copy taken while the gate writes may end in a torn batch, which recovery repairs.
- **Never open or copy anything in `locks/` from inside the gate's process.** Other processes, such as backup tools, may.

## Storage

Every gated call waits for one `fsync`, shared with the calls queued beside it (group commit). How long that takes is the storage's, so the latency budget is per machine: **1 ms + 2 × the `fsync` p99 of the journal's directory** (ADR-002). At startup the gate measures it (at most 64 samples or 500 ms) and warns when the budget is above `fsyncBudgetCeilingMs`:

```
MCPack: warning: fsync p99 in the journal directory is 31.2 ms (64 samples), so the latency budget here is 63.4 ms, above the 25 ms ceiling. See docs/journal.md (storage).
```

The numbers are in `handle.metrics().journal.fsyncProbe`.

- **Use local storage with a low `fsync` latency:** local NVMe with power-loss protection, or a provisioned low-latency disk.
- **Avoid shared or virtualised network volumes.** Their `fsync` tail can reach hundreds of milliseconds; the durable-wait timeout turns a stall into refusals, not hung calls.
- **Never a container's own filesystem.** It is lost on every redeploy, which would refill quotas and forget approvals. Mount a volume.
- **WSL:** put the journal on the Linux filesystem (for example under your home directory), never on a Windows drive mounted under `/mnt/`.

### Refused filesystems

Startup refuses a journal directory on (Linux, detected from `statfs`):

- network or virtual filesystems, where locks and flushes aren't reliable: NFS, SMB/CIFS, 9p (including the Windows drives WSL mounts), FUSE, Ceph and AFS;
- Docker Desktop's shared folders (`fakeowner`): a folder of your computer mounted into a container, for example `-v "$PWD/journal:/journal"`. Locks on one got stuck in testing. Use a named volume instead, and give `journal.dir` a folder below the mount, not the mount itself (a new volume's top folder has mode 0755, and startup wants 0700). If the server runs as root ([enforce mode](enforce-mode.md) refuses that), `-v mcpack-journal:/data` with `journal.dir` `/data/journal` works. If it runs as another user, mount the volume on a folder that user owns in the image, for example `-u node -v mcpack-journal:/home/node` with `journal.dir` `/home/node/journal`;
- tmpfs and ramfs, which are lost at reboot.

overlayfs (a container's writable layer) starts with a warning. macOS isn't checked: don't put the journal on a network filesystem there either. On macOS 2.0 runs in watch mode only ([enforce mode doesn't start there](enforce-mode.md#platforms)).

**Native Windows** is refused: run the server inside WSL ([enforce mode](enforce-mode.md#platforms) on WSL is experimental, not verified on a real machine). A deployment with a rulebook or a risk engine refuses to start on native Windows even without `journal.dir`, with the same pointer.

### Windows through WSL

The journal, its locks and the approver socket are POSIX-only in 2.0, so on Windows the server runs inside WSL (WSL 2), and a Windows client starts it through `wsl.exe`. [Enforce mode](enforce-mode.md#platforms) on WSL is **experimental, not verified on a real machine**. For a stdio server in Claude Desktop or Cursor, the entry runs a shell inside the distribution, changes to the server's directory and starts it:

```json
{
  "mcpServers": {
    "payments": {
      "command": "wsl.exe",
      "args": ["-d", "Ubuntu", "--", "bash", "-lc", "cd /opt/payments-gate && exec node server.js"]
    }
  }
}
```

- Name your distribution after `-d`, and use a path on the Linux filesystem for the server and for `journal.dir`, not a Windows drive under `/mnt/` (9p, refused).
- `exec` hands stdio to the server, and nothing else may print to stdout: a shell profile or a version manager that writes a line there breaks the MCP stream. Send such output to `/dev/null`.
- Clients that start the server twice (Claude Desktop does) get two copies of one deployment on one journal, which is supported (below); configure nothing per copy.
- Run `mcpack` and `mcpack-approve` in a WSL terminal, as the user the server runs as.
- WSL 2's virtual disk has a slow `fsync` tail: a startup warning above the 25 ms ceiling is common there (see [Storage](#storage)), and under heavy load single flushes have taken hundreds of milliseconds. Fine for development; for production, prefer a Linux machine with local NVMe.

## What startup does

In this order, refusing with an `MCPack: …` message at the first problem:

1. checks the filesystem (before anything is created on it);
2. creates or checks the directory and its subdirectories;
3. opens the lock files, refuses while [a newer version takes the journal over](#a-newer-version-beside-an-older-one), and takes the shared presence lock, then checks in a child process that the locks hold (on Node 22, Node prints an `ExperimentalWarning` for SQLite, which the locks use; it is harmless);
4. measures `fsync` (unless `fsyncProbe: 'off'`);
5. refuses an empty or missing journal when a `journal.kept` is there ([what to do](#when-the-journal-is-empty-or-missing)); without one, this is a first start and the journal is created. Refuses a `journal.kept` that is there but can't be read ([what to do](#when-journalkept-cant-be-read)). Then reads the journal from the start, batch by batch, verifying every checksum and both hash chains, and restores the gate's clock to the highest time it holds (since the last clock reset, if there was one);
6. repairs a torn last batch (a crash during a write), copying the cut bytes to `quarantine/` and recording a `gap` record; **any other damage refuses startup** and prints both ways to recover (see [Recovering a damaged journal](#recovering-a-damaged-journal));
7. when the evidence sink keeps checkpoints, compares the journal with the checkpoint store's latest checkpoint, read before the journal's write lock is taken, and refuses on any mismatch (see [evidence](evidence.md#the-startup-check));
8. compares this copy's configuration generation and fingerprint with the journal's (below); a copy whose keys or hash method differ from the journal's [switches](#switching-keys-or-the-hash-method) them;
9. checks that the principal keys that [people's sessions](#peoples-sessions-and-the-principal-key) need are loaded;
10. appends this copy's `writer` record, in proxy mode with its [`start` evidence record](evidence.md#who-confirmed-what);
11. performs a clock reset an operator requested, if one is waiting (see [Recovering from a clock jump](#recovering-from-a-clock-jump)), anchors the journal's new checkpoint records in the checkpoint store, then serves.

### Configuration generations

The manifest's `deployment.generation` only goes up: raise it with every configuration change. Each start records it with a fingerprint of the configuration (roles, identity, keys, approvers, the manifest hash, …). Against the highest generation in the journal:

| This copy's generation | Startup |
|---|---|
| Higher | Starts. |
| The same, same configuration | Starts. |
| The same, another configuration | Refused: `MCPack: another configuration already runs as generation 7. Raise deployment.generation in the manifest for a configuration change.` |
| Lower | Refused: `MCPack: this copy's configuration generation is 6, but the journal's is 7. A copy with an older configuration can't start; start it with the current manifest.` |

A refused copy appends nothing to the journal.

**The mode is part of the fingerprint.** A copy in [watch mode](watch-mode.md) and one in [enforce mode](enforce-mode.md) are different configurations, so moving from one to the other is a new generation. Raise it, stop the older copies, then start ([watch to enforce](enforce-mode.md#moving-from-watch-to-enforce)).

**Give every copy the same spelling of `journal.dir`.** MCPack resolves it with `path.resolve`, not `realpath`. A path through a symbolic link, or with `..` in it, is a different fingerprint from the real path, so the second copy is refused as another configuration. The same goes for the paths derived from it (the evidence directory and the approver socket).

### The format, and older copies

Every batch a 2.0 build writes is journal format 3. 2.0 reads formats 1, 2 and 3, so a journal an earlier development build wrote carries on. Format 2 changed only the header's version number; format 3 also lets the list of a key change be longer than any other record ([switching keys](#switching-keys-or-the-hash-method)). (Changed on 2026-12-29 with the board's approval.) **Older development builds refuse the journal from the first new batch on,** and write nothing: one that knows format 2 with the newer-version text below, and one that knows format 1 only as damage (never accept the truncation it offers: it would cut every new batch). **Stop every older copy before the first new copy starts.** A copy left running keeps serving what it read until its next read of the journal.

There are no downgrade steps. Going back means restoring a backup made before the upgrade ([restore a backup](#option-1-restore-a-backup)), and everything recorded after the backup is gone. A batch of a format above 3 is a newer MCPack's work, never damage: startup, `mcpack journal verify` (exit 3), `accept-truncation`, `restore` and `clock-reset` (exit 1) refuse it with `MCPack: the journal was written by a newer version of MCPack (format <n>); this version reads formats 1, 2 and 3. Upgrade this copy or stop it.` and write nothing. (`restore` refuses such a backup. Restoring an older backup over a newer version's journal is the way back.) Startup and those three commands look for it before they take a lock; `verify` takes none. A copy that is already running stops when it reads such a batch ([a newer version beside an older one](#a-newer-version-beside-an-older-one)).

### Where the journal can live in enforce mode

In enforce mode the directory is part of the check's private set: its owner, its mode (every directory exactly 0700) and **every component of the path above it** must pass `owner` and `mode`. A journal under `/tmp` fails `mode` (a world-writable component, the sticky bit or not). A [watch](watch-mode.md#the-report-in-watch) copy runs the same check as a report, so the failure is printed and nothing is refused. The check walks the journal's tree at every start, in both modes: about 40 ms on a small tree, up to about a second at 100,000 entries.

## When the disk is slow or fails

- **A slow disk:** a call whose records aren't on disk within `durableWaitTimeoutMs` gets the generic refusal (`Refused. (decision dec_…)`) and doesn't run. If its records reach the disk later after all, what it reserved stays charged, marked uncertain, for an operator to release. An approval held up that long is answered `journal_unavailable`, and never runs if it is recorded later: its hold ends as never sent, and its usage is given back ([after a 503](approvals.md#after-a-503-journal_unavailable)). These refusals count in `metrics().decisions.refusedD9` and `metrics().journal.durableTimeouts`.
- **A slow disk after the call ran:** the caller waits at most `durableWaitTimeoutMs` for the call's final record too, and then gets its answer. The settlement goes on: once its batch lands it is done, and if another copy's write came first it is made again. A run's result can be collected with its `hold_id` only once it is on disk; until then the check-back says that the call was approved and is running.
- **A write or `fsync` error stops that copy, and every copy refuses gated calls until it is stopped.** The copy writes and acknowledges nothing more, and its `metrics().journal.state` is `'failed'`. After a failed `fsync` nobody knows what is on the disk, so it is never retried, and the copy keeps the write lock so that no other copy writes after it. It says so at once, one time:

  ```
  MCPack: the journal's flush failed (EIO: i/o error, fsync). This copy (writer 3, pid 4121) stopped writing and keeps the write lock: every copy on this journal refuses gated calls until this one is stopped.
  ```

  The line begins with what failed: `the journal's flush`, `a write to the journal`, `the flush of the journal's folder` or `cutting off the journal's torn end`. The other copies only know that they wait: they log `disk too slow`. **Stop the copy that the line names,** and the others go on by themselves. Fix the disk before you start it again; recovery checks the journal before it serves.

  Every flush counts, whoever asked for it: a call, the evidence drain, a view, a list, a check-back, a decision's answer or a hold event ([how copies share the journal](#how-copies-share-the-journal)), and the folder's flush after another copy's compaction.
- **An `fsync` that hangs** gives no error, so no line names the copy. A call's flush and the folder's run under the write lock: while one hangs, every copy refuses gated calls once its wait has run out, as with [a copy that is stuck](#how-copies-share-the-journal). The flush for a view, a list, a check-back, a hold event or the drain runs without the lock: while it hangs, only what waits for it is held up or fails.

## Several copies of a deployment

Some clients start a stdio server more than once: Claude Desktop keeps two copies running, and some clients start a short-lived probe copy first. A server may also run several processes. Every copy of one deployment shares its journal, so plans, quotas and rolling caps, holds and approvals, and the evidence chain belong to the deployment, whichever copy a call or an approval reaches. Nothing is configured per copy: give every copy the same configuration and manifest.

### Copies on one machine only

The journal's locks are the machine's own file locks, so **every copy of a deployment must run on the same machine, with the same `journal.dir`**. A hosted server runs one copy.

Copies on several machines, for example behind a load balancer, would each keep a journal of their own. Caps, plans and holds would be split between them: a person could spend each cap once per machine, and a hold made through one machine couldn't be approved through another. Nothing on one machine can see that; only a remote checkpoint store shared by the deployment detects it, because the journals' checkpoints don't match. Copies on several machines (a cluster mode, with a shared database as the lock and the journal) are planned as the first item after 2.0.

### How copies share the journal

- **One writer at a time, per batch.** A copy takes the journal's write lock for each batch it writes. Under the lock it first reads what the other copies wrote since its last batch (catch-up) and checks its batch against that, then appends, flushes and releases. A copy's calls are queued and written together (group commit), so a busy copy takes the lock about once per flush, not once per call. The lock's connection waits in a worker thread, so waiting for it doesn't block the copy's event loop.
- **Reads that decide catch up first.** Plan and quota checks, approver reads, check-backs and `search_tools` read what the other copies wrote before they answer.
- **Evidence is sent once it is on disk.** A copy can read another copy's batch before that copy's `fsync`, and a power cut then loses the batch. So the copy that sends evidence sends a record only when it knows that the record is on disk: it flushed the journal itself after reading the record, or the copy that wrote the record's batch has written another one since (a copy writes again only after its `fsync` succeeded), or a compaction has replaced the journal since (it flushes the old file first). Otherwise it flushes the journal for this, at most once a second (once more at shutdown), without the write lock, so no call waits for it. (An answer about a hold may need such a flush too, and waits for it: see the next point.) A copy that runs alone never needs that extra flush for its own records. If the flush fails, the copy stops as after any failed `fsync` ([above](#when-the-disk-is-slow-or-fails)), and sends nothing until it is restarted. One case it can't know of: another copy's `fsync` failed on a journal that was compacted a moment ago, before this copy had opened the new file.
- **What is told about a hold is on disk too.** Before a copy tells an agent, an approver or a webhook about a hold, a decision or a run that another copy recorded, it makes sure in the same way that the record is on disk. If it must flush for that, the answer waits for one flush, for at most `durableWaitTimeoutMs` ([what you get then](approvals.md#after-a-503-journal_unavailable)). This flush has no limit of once a second, but answers that wait at the same time share one, and calls that ask nothing about a hold never cause it.
- **After a compaction by another copy, the new file's name is flushed first.** The copy that compacted may have stopped between putting the new file in place and flushing the directory; a power cut then brings the old file back. So each other copy flushes the directory once before its first write to the new file, under the write lock. If that fails, it writes nothing there, stops and keeps the lock, so every copy refuses until that one is stopped, as after any failed `fsync` ([above](#when-the-disk-is-slow-or-fails)).
- **Conflicts are decided again, never charged twice.** When two copies change the same plan or quota at once, the copy that writes second finds its batch out of date at its flush; those calls go through the plan checks, rules, hold admission and reservation again on the new state. `metrics().journal.conflicts.crossCopy` counts them.
- **New plans and holds take turns.** Each one changes the deployment-wide count of open plans and waiting holds, so within a copy they are decided one after another: of those that wait, each person's in the order they came, and one of each person before anybody's second. A turn ends before the wait for the disk, so one flush writes many. (Once in several hundred holds, a turn also reserves seals, which takes a flush.) If one takes longer than a second, the others go on without it. Between copies there are no turns: a request whose batch another copy made out of date is decided again. A request that isn't through after 10 seconds, or meets too many waiting, is refused ([`plan.store_contention`, `hold.store_contention`](evidence-rules.md)).
- **Fairness.** A busy copy that writes batch after batch gives the lock up for 0.2 ms after a flush when another copy has written in the last 5 seconds, so an occasional copy isn't kept waiting. A copy alone never waits.
- **Gate time** is shared too: see [the gate's clock](#the-gates-clock).
- **A copy that is paused or stuck while it holds the write lock stops the whole deployment.** No other copy takes the lock over. Until that copy goes on or its process ends, every copy refuses gated calls, plans and approvals once their wait runs out (`durableWaitTimeoutMs`), and a new copy doesn't start. Find the process (`ps` shows a stopped one as `T`), then let it go on (`kill -CONT`) or end it (`kill -9`; a plain `kill` doesn't reach a stopped process): the system then frees the lock and the other copies go on by themselves. Look again at any hold approved meanwhile: it can end `uncertain` without having run.
- **Give your supervisor a pause between restarts** (systemd `RestartSec=`). A start that fails and is restarted at once holds the journal's write lock for most of the time, and the copies that serve refuse calls.

### Single duties

Five jobs run in one copy at a time, whichever copy holds that **duty**:

| Duty | What it does |
|---|---|
| `listener` | Listens on the approver socket ([approvals](approvals.md#several-copies)) |
| `events` | Delivers hold events to webhooks and subscribers ([approvals](approvals.md)) |
| `drain` | Sends evidence to the sink, and appends checkpoints ([evidence](evidence.md#several-copies)) |
| `sweep` | Expires holds, closes plans that have expired, and deletes what is past its retention, people's sessions that have ended and [counts that no longer limit anyone](#compaction) |
| `compaction` | [Compacts](#compaction) the journal |

- A duty's holder touches its heartbeat file, `duties/<name>.hb`, every second. The other copies read it every second too, and try for the duty every 5 seconds.
- **A holder that exits or is killed** frees its lock, and another copy takes the duty at its next try: within 5 seconds. If the duty had been taken over from a paused copy, the copy that gets the freed lock first checks whether the takeover holder still beats (up to two seconds) and leaves the duty to it.
- **A holder that is paused** (stopped, under a debugger, hung) is taken over once its heartbeat has stood still for 15 seconds, timed by the other copy's own steady clock (a wall-clock step neither hastens nor delays it): about 15 to 16 seconds after its last beat. A copy that has just started waits a full 15 seconds of its own before it takes anything over. Its writes as holder are refused from then on, and when it resumes it gives the duty up within 5 seconds. While a paused copy still holds the `drain` duty's lock, no copy writes the local evidence files ([evidence](evidence.md#several-copies)).
- Two copies starting at the same moment never both take a duty, and a copy beats from the moment it takes a duty's lock, however slow its first round of work.
- **Every change of holder is logged** on the copies involved:

  ```
  MCPack: took over the drain duty at epoch 4 from writer 2, whose heartbeat hadn't moved for 15.2 s.
  MCPack: lost the drain duty: its epoch 3 was replaced by epoch 4 (writer 3); this copy stops its work and stands by.
  ```

  A copy that can't read the journal gives its duties up: `MCPack: gave up the drain duty at epoch 3: the journal couldn't be read (…); this copy stops its work and takes no duty until it can read the journal again.` A clean stop or a resignation logs nothing.
- **When the sweep duty moves** to another copy, or the copy shuts down, the copy stops its sweep before its next write and waits for the write in flight, at most `durableWaitTimeoutMs`, before releasing the duty. Every sweep write carries the duty's epoch, so a copy that has lost the duty can't write a second `uncertain` record for an execution. `metrics().holds.sweeps` counts a sweep that stopped because this copy lost the duty (with what it did before stopping); `metrics().holds.sweepErrors` doesn't.
- **A holder's claim survives another copy's compaction.** Compaction restates every record, so the duty's record gets a new version in the other copies while its epoch and writer stay the same. When one of the duty's writes is refused on the old version, the holder reads its record again at once and takes the new version for its fence; otherwise it does so at its next beat once it has read the restated journal, and at its next retry at the latest. Its refused writes go through again on their own retries. After such a refused write, it logs once while it holds the duty:

  ```
  MCPack: warning: the sweep duty's fence went stale while this copy held it (epoch 3): its epoch record was restated under a new version, as another copy's compaction does, so commits made with the old fence may have been refused. The fence is renewed; this is logged once while this copy holds the duty.
  ```

  The line appears only after one of the duty's writes was refused on the stale fence; a fence renewed at a beat or a retry with no refused write logs nothing. A record with this copy's epoch but another writer is another copy's claim: the copy gives the duty up, at once when it reads the record again after a refused write.
- `metrics().duties` shows, per duty, whether this copy holds it, the duty's epoch (raised at every change of holder), how many times this copy took it over from a paused holder, and `fenceRefusals`: how many of this copy's writes for the duty were refused because another copy's compaction restated the duty's record or another copy took the duty. The listener duty writes nothing under its fence, so its count stays 0.
- **A heartbeat file a copy can't write** (another OS user's file, a read-only disk) is logged once per duty: `MCPack: the drain duty's heartbeat file can't be written (EACCES). Until it can, this copy takes the duty over from no other copy, and while it holds the duty another copy may take it over. Check the owner and permissions of <journal.dir>/duties/drain.hb.` That copy takes no duty over until it can write the file again; while it holds a duty, a copy that can write the file may take that duty over.
- **A narrow overlap at startup:** a copy that starts just as a paused drain holder dies, beside a copy that took the drain over, can claim the drain at once rather than waiting to see whether the other copy beats; both then hold it for up to 5 seconds, which the fences make harmless.

### A newer configuration

A copy with a higher `deployment.generation` (a new manifest) can start beside running copies ([configuration generations](#configuration-generations)). A running copy that sees it **drains**:

```
MCPack: generation 8 started; this copy (generation 7) stops taking new calls, finishes 1 run in flight, and exits.
```

It refuses new calls with the generic refusal (its `denied` records name the rule `journal.superseded`), refuses approver reads with 503 and decisions with `journal_unavailable`, gives up its duties at once, finishes the runs it has in flight (their final records wait at most 5 s plus `durableWaitTimeoutMs` for the disk), lets its callers read their answers, and **exits with code 75** (`EX_TEMPFAIL`), so a process supervisor restarts it with the current configuration. When the disk doesn't answer, it ends by `SIGKILL` instead ([why](#when-the-process-ends-during-a-write)). A desktop client sees its server exit: restart the client.

**A tool that never answers delays the exit, for a limited time.** The copy waits until every call and run it started has an outcome: the tool's answer, or its timeout (`handlerTimeoutMs`, 30 s by default). A tool that still hasn't answered then has 5 s plus `durableWaitTimeoutMs` more, so that a late answer is recorded; after that the copy exits. The call stays as its timeout recorded it: `uncertain` and charged, or, for a tool with `sideEffects: 'none'`, failed and given back (its late answer changes nothing, but the copy waits the same time). An answer after the exit is not recorded.

**The last answers.** The copy exits only when every answer it made has left the process: what it wrote to stdout, every HTTP response it began, and the approver API's answers. It waits at most 5 s for a caller that doesn't read, and it has closed the journal and let its locks go before, so the next copy doesn't wait for that caller. An approver whose decision was in flight hears what became of it: the listener stops listening at once, but answers what it has begun. With `createHttpListener()`'s `fetch`, your own server sends the responses, so MCPack can't wait for them.

**A call without a timeout is waited for with no limit:** any call in watch mode, and a call of a tool without a rulebook entry. The copy refuses new calls all the while. Stop the process to end it.

### When a copy stops writing

A copy that finds, while catching up, that the journal is damaged, shorter than it was, written under its own writer number by someone else, switched to another hash setting while it runs, written in a newer journal format, or unreadable, stops writing at once. It keeps the write lock, so no copy writes past the problem, refuses gated calls and logs once:

```
MCPack: this copy (writer 3, pid 4121) stopped writing the journal and refuses gated calls until it restarts: …
```

Stop every copy and start again: recovery checks the journal before anything is served, and repairs it or refuses with both ways to recover ([below](#recovering-a-damaged-journal)). A journal replaced by compaction is not a problem: copies reload it. Neither is a newer journal format: the next section says what to do then.

### A newer version beside an older one

A later MCPack may write a newer journal format, which this version can't read. It must then be alone on the journal when it begins. This version makes room for it by itself:

1. **The newer copy takes a lock,** `locks/handover.lock`, and waits.
2. **Every running copy of this version sees it within about 5 seconds and leaves,** as it does for [a newer configuration](#a-newer-configuration): it refuses new calls (rule `journal.superseded`), gives up its duties, finishes and records its runs in flight, lets its callers read their answers (at most 5 s for one that doesn't read), and exits with code 75. It logs, once:

   ```
   MCPack: a newer version of MCPack is taking over this journal; this copy (writer 3, pid 4121) stops taking new calls, finishes 1 run in flight, and exits.
   ```

   It doesn't go back, also when the newer copy gives up. A supervisor that restarts it starts a new copy.
3. **A copy of this version that starts meanwhile refuses,** so a supervisor that keeps restarting it doesn't hold the newer copy up: `MCPack: a newer version of MCPack is taking over this journal; this version won't start beside it. Upgrade this copy or stop it.` `mcpack journal restore`, `accept-truncation` and `clock-reset` refuse too (exit 1).
4. **Once it is alone, the newer copy writes its first batch and serves.** Calls that were answered keep their records, holds that wait can be approved there, and it sends the evidence that wasn't sent yet. From that batch on, this version refuses to start on the journal, with the newer-version text ([the format, and older copies](#the-format-and-older-copies)). It finds the newer format by reading alone, at most about 4 MiB of the file, before it takes any lock. So a supervisor that goes on restarting the older version doesn't keep the newer copy from the journal; stop it all the same, or upgrade it.

**In between, calls are refused or find no server.** With idle copies that takes about 5 seconds. A tool that is still running adds up to its `handlerTimeoutMs`, and one that never answers 5 s plus `durableWaitTimeoutMs` more.

**When an older copy doesn't leave,** the newer one can't begin. It waits for a limited time, then refuses to start and names the processes that are still there. Stop them, then start it again. The causes:

- the process is paused (a debugger, `SIGSTOP`). It still holds its place; once it goes on, it leaves by itself if the newer copy still waits, and serves on if not;
- it waits for a call without a timeout: any call in [watch mode](watch-mode.md), and a call of a tool without a rulebook entry;
- it is a development build from before this lock existed.

Whoever can write in the journal's directory can take the lock, and so make every copy leave. That is the gate's own user, who can already stop every copy by holding the write lock.

**If a newer copy writes beside an older one all the same** (a version that doesn't wait, or a lock file somebody removed):

1. **The older copy stops at its next read of the journal.** A call that reads the journal brings that on at once; an idle copy reads it at least about every 5 seconds. It logs why, once:

   ```
   MCPack: this copy (writer 3, pid 4121) stopped writing the journal and refuses gated calls until it restarts: the journal was written by a newer version of MCPack (format 4); this version reads formats 1, 2 and 3. Upgrade this copy or stop it.
   ```

   It writes nothing after that and changes nothing in the file. It refuses gated calls, with the line every such stop gives while calls arrive: `MCPack: evidence can't be written (journal failed); gated calls are refused.` A call it had in flight can't record how it ended, as after a crash.
2. **The newer copy is held up too.** The older copy keeps the write lock, and it doesn't exit as it would for [a newer configuration](#a-newer-configuration), even when the newer copy has a higher generation: it can't read that. Until it is stopped, the newer copy refuses gated calls (`MCPack: evidence can't be written (disk too slow); gated calls are refused.`), and another newer copy started meanwhile refuses with `MCPack: the journal's write lock stayed busy for 10 s at startup: …`.
3. **Stop every older copy.** The newer copy then serves again without a restart. Starting the older version again doesn't help: it refuses with the same newer-version text. Upgrade it.

The journal isn't damaged, so there is nothing to repair and nothing to cut. To go back to the older version, see [the format, and older copies](#the-format-and-older-copies).

A batch another copy is still writing, the torn end a killed copy left, and a compaction don't stop a copy this way: only a whole batch header, with a valid checksum, that names a newer format does.

**What the next format must keep to.** An older copy that starts finds a newer format without a lock only by a whole batch header (its marker, its 44 bytes and a valid checksum) that is the file's first, or that starts within the file's last 4 MiB and 44 bytes. So until its first compaction, a newer version writes no batch longer than 4 MiB of payload and reserves no space behind its last batch. Otherwise the older copy still refuses, but it takes the write lock to find out, at every start.

**A new kind of evidence record alone doesn't stop a copy either.** A later 2.x release may add a `phase` without changing the format. This version checks the record's common fields, its hash and its place in both chains, keeps it and sends it to the sink, and acts on nothing in it ([reading records](evidence.md#order-of-records)).

### What a second busy copy costs

Copies take turns at the write lock, so a copy can wait for another copy's flush. Measured with the board's method on 2026-12-10, for a call of a tool without a plan, as the latency added at p99 (the Hodges–Lehmann estimate over 15 paired repetitions; 5 for the last row):

| | The board's machine (WSL 2 disk, `fsync` p99 7.2 ms) | CI runner (`fsync` p99 0.36 ms) |
|---|---|---|
| Two busy copies with 1 caller each, against one copy with 1 caller | +7.4 ms | +1.5 ms |
| Two busy copies with 16 callers each, against one copy with 32 | +0.8 ms | +2.3 ms |
| Two busy copies with 16 callers each, against the one-copy budget at 32 callers (2 ms + 2 × `fsync` p99) | 13.5 ms, within 16.5 ms | 13.3 ms, within the CI ceiling |
| An occasional caller (one call every 100 ms) in a second copy, beside a copy with 32 busy callers, against the same caller in the busy copy | +5.3 ms; never starved, none refused | +23.3 ms; never starved, none refused |

So expect a second busy copy to add up to about one flush (`fsync` p99 plus the holder's own work) to a call's tail. With one caller per copy, two copies sat 0.8 ms over the one-copy budget on the board's machine. On a slow or virtual disk, a single stalled flush delays every copy waiting for the lock; `durableWaitTimeoutMs` bounds how long a call waits.

### Stopping a copy

`handle.destroy()` stops the copy in order, within one bound, and returns a promise. **Await it before the process exits:**

```ts
process.once('SIGTERM', async () => {
  await handle.destroy();
  process.exit(0);
});
```

- **One option, `timeoutMs`** (D below): the bound of the whole shutdown, apart from the journal's and the backend's own close bounds and a compaction already in progress. A whole number from 0 to 600,000; **the default is 5,000 ms**. Anything else (a fraction, a negative number, other keys, options that aren't an object) uses 5,000 ms and logs `MCPack: destroy() was given an invalid timeoutMs; it used 5000 ms.`
- **Every call returns the first call's promise**; later options are ignored. It never rejects: a step that fails is logged, and the next step runs.
- **`metrics()` stays readable** afterwards, with the last values (`clock.recordsLost` includes the clock records the shutdown couldn't write).
- **A step that fails** is logged as `MCPack: at shutdown, <step> failed (<message>); the shutdown went on.` **`createApproverListener()` called after `destroy()`** rejects with `MCPack: handle.destroy() was called; this copy starts no approver listener.`

The deadlines run from the call, on the steady clock, so time a step doesn't use passes to the next:

| Step | What happens | Ends by |
|---|---|---|
| 1. Stop taking work | At once: every new call gets the generic refusal `Refused. (decision dec_…)` (`search_tools`, `call_tool` and `declare_intent` included), recorded as a `denied` record with rule `gate.closing`; `decide` and `act` answer `journal_unavailable` (the approver API answers 503); the approver listener stops listening, closes its idle connections and answers the requests it has begun; hold-event delivery and the timers stop; the listener, events, sweep and compaction duties start stopping, so another copy can take them over. The drain duty is kept | — |
| 2. Runs in flight | Runs on approval and calls in flight are waited for, and settlements that a slow disk or another copy holds up. Nothing in flight takes no time | start + ⌊D/2⌋ |
| 3. Flush | Everything queued is written, so the final drain sees it. Only when step 5 runs | start + ⌊7D/8⌋ |
| 4. The target | The journal head's last evidence record, now | — |
| 5. The final drain | Only when D > 0, a sink is configured and this copy holds the drain duty. It sends up to the target, with no pacing and a backoff from 100 ms (doubling, never past its deadline), and records the sink's position after each acknowledgement | start + ⌊7D/8⌋ |
| 6. Stop the drain | At most one checkpoint attempt, not retried after a conflict, only with time left. Then the drain duty is released: another copy takes it from this copy's position | start + D |
| 7. Close the sink | Its `close()`, waited for | start + D, then the journal's bound for a close still pending |
| 8. The duty stops, then the journal and the backend | Step 1's duty stops and settlements still held up are waited for until start + D, and a compaction already running to its end (it can't be interrupted). Then the journal (it flushes what is left, writes the clock records and releases its locks) and the backend (proxy mode stops the upstream) close together, each within its own bound | Below |
| 9. The answers | Every answer already made leaves the process: what was written to stdout, and every HTTP response begun, the approver API's too. A caller that doesn't read is waited for at most 5 s. Then the approver API's connections still open are cut | start + D |

What is left at a deadline isn't lost:

- **A run on approval still going at start + ⌊D/2⌋** is left `running`, as after a crash: once its deadline passes, the sweep of whichever copy holds the sweep duty marks it `uncertain`, and it becomes a dead letter for an operator. A call still going keeps its `authorized` record with no `completed` one.
- **A settlement still held up at start + D** is left as after a crash too: its usage stays reserved.
- **Evidence the final drain doesn't send** stays in the journal; the next copy to hold the drain duty sends it. So do records written after the target, such as refusals of calls that arrive meanwhile.

**A caller that reads late still gets its answer,** as long as it reads before step 9 ends. An answer has left once the operating system has all of it; the process can exit then. What MCPack can't see:

- with `createHttpListener()`'s `fetch`, your own server sends the response: let it finish before you exit;
- `listener.close()` of `createHttpListener()` cuts its connections at once: call it after `destroy()`.

**The worst case** is D plus the larger of the journal's and the backend's bounds, plus a compaction in progress:

| Mode | Worst case | With the defaults |
|---|---|---|
| Build and wrap | D + `durableWaitTimeoutMs`, plus a compaction in progress | 7,000 ms |
| Proxy | D + max(`durableWaitTimeoutMs`, 4,000 ms), plus a compaction in progress | 9,000 ms |

Without a compaction in progress, both fit a 10-second stop grace (Docker's default). A compaction in progress adds its checkpoint read (up to 10 s) and the compaction itself, which can take seconds on a journal of 100 MiB or more. A stop grace that runs out means `SIGKILL`, which the journal survives: compaction is crash-safe.

**`destroy({ timeoutMs: 0 })`** waits for nothing: no wait for runs or for callers to read their answers, no final drain, no checkpoint attempt, and the sink's close is waited for within the journal's bound only. So are the records of the answers whose check by a response hook it ends. A compaction already running is waited for to its end. It is what a failed startup and a superseded copy (above) use.

**Past a deadline, the order still holds.** A step still running is no longer waited for, but the next step doesn't run under it. The sink is closed only once no write to it is in flight, even a write that ignores its abort. The journal's close writes everything the store took, then waits, within its own bound, for the drain's last write and checkpoint append before it releases its locks. So no other copy takes the drain and writes to the same sink meanwhile. A sink write still running past the journal's bound is the one case left: the locks are released all the same.

**When the disk doesn't answer,** a flush can still be in flight at the end of the journal's bound. It can't be given up, since its bytes may still reach the journal. `destroy()` waits half a second more, past the worst case above, then goes on and resolves as usual. It logs:

```
MCPack: at shutdown, closing the journal failed (it didn't finish within the shutdown's bound, as when the disk doesn't answer; this copy keeps the journal's locks until it does, or until the process ends); the shutdown went on.
```

Until then no other copy can write, as beside [any copy that is stuck](#how-copies-share-the-journal). So end the process then, as the example above does.

`destroy()` itself doesn't resolve on such a disk in two cases, and logs nothing:

- **A compaction is running.** It is waited for to its end.
- **The disk answers nothing at all, and this copy holds a [single duty](#single-duties),** as a lone copy always does. The duties' heartbeat is a file time that MCPack sets every second with a call that waits for the disk, and the whole process stops in it.

End the process with `kill -9` then, as a supervisor does when its stop grace runs out. That is safe for the journal.

### When the process ends during a write

A process can end while its copy has a write to the journal in flight: by `process.exit()`, by MCPack's own exit with code 75, or by an uncaught error (one that no handler takes, or whose handler calls `process.exit()`). So that the system keeps the write lock until that write is over, a process that holds the lock as it exits ends by `SIGKILL` instead. It logs, after the error if there was one:

```
MCPack: this process was ending with exit code 0 while it held the journal's write lock, so a write may still be in flight. It ends by SIGKILL instead: no other copy can write before that write is over.
```

On a disk that doesn't answer, the process can stay until the disk answers, and the other copies wait as long. What this means for your program:

- **Its exit code is lost,** 75 too: a supervisor sees `SIGKILL` (137 from a container that has an init). Let it restart the copy after that as after code 75. To keep your code, await `destroy()` before you exit: once the journal is closed, every process ends with its own code. Without that, an exit that falls into a flush loses it, and so does the exit of a copy that stopped writing, which keeps the write lock on purpose.
- **Your own `exit` listeners** don't run then if you added them after MCPack opened the journal. One you added before must not throw or call `process.exit()` itself: Node then skips the listeners after it, MCPack's too.
- **A handler of yours for `uncaughtException` must not throw** (the capture callback neither). Node then ends the program with code 7 and no `exit` event, so nothing keeps the write lock. End the program in it with `process.exit()`, where the lock is kept. `process.reallyExit()`, and removing all `exit` listeners, get round this too.
- **Run the gate in your program's main thread.** In a worker thread MCPack can't do this.
- **As the first process of a container** (PID 1, as with a plain `docker run`) a process can't end itself by `SIGKILL`. From Node 22.15 on, MCPack puts another program in its place that only exits with your code, so the code is kept, and the line ends `It ends once that write is over: no other copy can write before.` **Node 22.13 and 22.14 can't do that,** so there nothing keeps the write lock if the program exits during a write, and the gate says so at every start. Start the container with an init (`docker run --init`), or use Node 22.15 or later. A single-file program ([SEA](https://nodejs.org/api/single-executable-applications.html)) that is PID 1 can't either, on any Node, and says so the same way: give it an init.

A process that exits right after calling `destroy()` without awaiting it cuts the later steps short. That is safe (the next start repairs a torn last batch), but runs on approval cut short become dead letters, and the sink and the checkpoint store fall behind until a copy runs again.

## The gate's clock

Plans, holds, quotas and rolling caps run on the gate's time, never on the raw system clock. The gate's time is the system clock in whole milliseconds, but never earlier than the highest time the gate has seen (its high-water mark). Every batch in the journal carries the gate's time of the copy that wrote it, and every copy reads every batch's time: at startup, so the mark survives a restart, and whenever it catches up on the batches other copies wrote. A copy writes a batch only after catching up, so batch times in the journal never go down.

**Keep the system clocks of every copy within 5 s of each other** (time sync, such as NTP or chrony; copies on one machine share its clock unless a container or VM keeps its own). A copy whose system clock is more than 5 s behind the gate's time is in the **clock alarm**:

- it logs `MCPack: clock alarm: the system clock is 61234 ms behind the gate's time (the tolerance is 5000 ms). Approval decisions, dead-letter actions, plan-gated calls and declare_intent are refused until it catches up; holds stay pending.` and writes a `clock` evidence record (`event: 'raised'`);
- plan-gated calls and `declare_intent` get `CLOCK_UNAVAILABLE: The server's clock is being checked. Try this call again later.`, and approval decisions and dead-letter actions are refused with `clock_unavailable` (the approver API answers 503); nothing expires while it lasts, and holds stay pending. Tools without a plan, check-backs and views still answer;
- `metrics().clock` shows `active: true`, and how far behind in `stepMs`;
- once the system clock is within 5 s again, it logs `MCPack: clock alarm cleared: the system clock is within 5000 ms of the gate's time again.`, writes a `clock` record (`event: 'cleared'`), and everything works again.

So a copy whose clock runs more than 5 s ahead puts the other copies in the alarm as soon as they read its batches, and the alarm clears when their clocks catch up. A system clock that steps back (by an hour, say) doesn't take the gate's time back with it: expired plans and holds stay expired, and the alarm lasts until the system clock reaches the gate's time again. A `clock` record whose write fails is written again once, with the next batch. At a clean shutdown, the `clock` records not yet written are written before the journal closes, within its close deadline (`durableWaitTimeoutMs`). If that can't be done, because the journal is in the failed state, refuses them, or doesn't confirm them in time, the copy says so once: `MCPack: at shutdown, 1 clock alarm record couldn't be written to the journal (the journal didn't confirm it within 2000 ms).` `metrics().clock.recordsLost` counts the `clock` records lost: those refused again with the next batch, and those not written at shutdown.

A clock that jumps ahead can't be told from real time while it lasts; recover from one with `mcpack journal clock-reset` (below).

## Messages

| Case | Text |
|---|---|
| Journal missing | `MCPack: config.journal.dir is required when a rulebook or a risk engine is configured, in watch and enforce mode: quotas, holds and evidence are kept on disk.` |
| Not absolute | `MCPack: config.journal.dir must be an absolute path, but it is "…".` |
| Ownership or mode | `MCPack: the journal directory must belong to this user with mode 0700, but it has mode 0755.` |
| Network or virtual filesystem | `MCPack: the journal directory is on a network or virtual filesystem (9p), where locks and flushes aren't reliable. Use a local disk (for example ext4, xfs or APFS).` |
| tmpfs or ramfs | `MCPack: the journal directory is on tmpfs, which is lost at reboot. Use a local disk.` |
| Native Windows | `MCPack: the durable journal isn't available on native Windows in 2.0. Run the server inside WSL; see docs/journal.md.` |
| Lock self-check | `MCPack: the journal lock self-check failed: a lock this process holds didn't block another process. The journal's filesystem can't hold the journal.` |
| Without a manifest | `MCPack: config.journal needs config.manifest: …` |
| Without keys | `MCPack: config.journal needs config.keys: …` |
| An offline command is running | `MCPack: the journal is in use by an offline command (mcpack journal …) or a copy switching keys; start again when it has finished.` |
| A damaged journal | `MCPack: the journal is damaged and the gate won't start.`, followed by where, what a truncation would discard, and the commands for both ways to recover. |
| An empty or missing journal beside `journal.kept` | `MCPack: the journal is empty, but its journal.kept (the journal from before the last compaction) is there, so this isn't a first start and the gate won't start: …` (or `… is missing, …`). [What to do](#when-the-journal-is-empty-or-missing) |
| A newer generation started (at run time) | `MCPack: generation 8 started; this copy (generation 7) stops taking new calls, finishes 1 run in flight, and exits.` (then exit code 75) |
| A newer version takes the journal over (at startup) | `MCPack: a newer version of MCPack is taking over this journal; this version won't start beside it. Upgrade this copy or stop it.` |
| The same (at run time) | `MCPack: a newer version of MCPack is taking over this journal; this copy (writer 3, pid 4121) stops taking new calls, finishes 1 run in flight, and exits.` (then exit code 75) |
| The same (`mcpack journal restore`, `accept-truncation`, `clock-reset`; exit 1) | `mcpack: a newer version of MCPack is taking over this journal: let it finish or stop it, then run this again with the version that runs on the journal; nothing was changed` |
| A copy stopped writing (at run time) | `MCPack: this copy (writer 3, pid 4121) stopped writing the journal and refuses gated calls until it restarts: …` |
| A shutdown that couldn't close the journal in time | `MCPack: at shutdown, closing the journal failed (it didn't finish within the shutdown's bound, as when the disk doesn't answer; …); the shutdown went on.` [What to do](#stopping-a-copy) |
| A process that ends while its copy may be writing | `MCPack: this process was ending with exit code 0 while it held the journal's write lock, so a write may still be in flight. It ends by SIGKILL instead: no other copy can write before that write is over.` [What it means](#when-the-process-ends-during-a-write) |
| A gate that is a container's first process, on Node 22.13 or 22.14, or as a single-file program, where the line says so and names only the init (at every start) | `MCPack: warning: the gate is the first process of its container (PID 1), and on Node v22.13.0 MCPack can't keep the journal's write lock to the end of a write if the program exits during it. Start the container with an init (docker run --init), or use Node 22.15 or later.` [Why](#when-the-process-ends-during-a-write) |
| A duty taken over (at run time) | `MCPack: took over the drain duty at epoch 4 from writer 2, whose heartbeat hadn't moved for 15.2 s.` (`from a copy with no epoch record`, or `from writer unknown`, when the record doesn't name one) |
| A duty lost (at run time) | `MCPack: lost the drain duty: its epoch 3 was replaced by epoch 4 (writer 3); this copy stops its work and stands by.`, or `… its epoch 3 is no longer in the journal; …` |
| A duty given up (at run time) | `MCPack: gave up the drain duty at epoch 3: the journal couldn't be read (…); this copy stops its work and takes no duty until it can read the journal again.` |
| A heartbeat file that can't be written | `MCPack: the drain duty's heartbeat file can't be written (EACCES). Until it can, this copy takes the duty over from no other copy, and while it holds the duty another copy may take it over. Check the owner and permissions of <journal.dir>/duties/drain.hb.` (once per duty) |
| A duty's fence gone stale while held (at run time) | `MCPack: warning: the sweep duty's fence went stale while this copy held it (epoch 3): its epoch record was restated under a new version, as another copy's compaction does, so commits made with the old fence may have been refused. The fence is renewed; this is logged once while this copy holds the duty.` (only after one of the duty's writes was refused on the stale fence, which is then renewed at once; once while the copy holds the duty) |
| A switch with copies running | `MCPack: a hash or key switch needs every other copy of this deployment stopped. Stop them (for a desktop client, quit it) and start again.` |
| A weaker hash method | `MCPack: this copy's hash method is sha256, weaker than the journal's sha384: hash method switches are one-way (sha256, then sha384, then sha512). Start with sha384 or a stronger method.` |
| A retired key made active again | `MCPack: this copy's active content key "c1" was retired by an earlier switch, and a retired key ID is never active again. The journal's active content key is "c2": start with it, or with a new key ID.` |
| A list of running limits too long for one batch ([below](#switching-keys-or-the-hash-method)) | `MCPack: the content-key switch would carry 24,004 running limits and dead letters by name, more than one journal batch holds (4,316,340 bytes; the limit is 4,194,304, about 23,325 names of this length). The switch changed nothing. Keep the current key, and try again later: ended limits leave the list at a compaction, at the latest a day after they end while a copy is running. See docs/journal.md ("Switching keys or the hash method").` |
| No room for another retired key ID ([below](#switching-keys-or-the-hash-method)) | `MCPack: the key switch would add to a list of retired key IDs that is full (17,434 bytes; the limit is 17,408). The switch changed nothing. Keep the current keys. See docs/journal.md ("Switching keys or the hash method").` |
| Sessions still need an older principal key ([below](#peoples-sessions-and-the-principal-key)) | `MCPack: 3 sessions still need the principal key "p1", until 2026-12-10T12:01:00.000Z. Keep it in config.keys until then.` |
| Sessions would need two older principal keys | `MCPack: the principal key can't change again yet: 3 sessions still use "p1", from before the last change, until 2026-12-10T12:01:00.000Z.` |
| Session records that can't be read ([below](#peoples-sessions-and-the-principal-key)) | `MCPack: warning: session records in the journal that can't be read: 2. Calls of the people they belong to are refused until the sweep deletes the records, once it has seen them unchanged for 24 hours and a minute.` |
| A clock reset that changes more than 1,000 sessions | `MCPack: the clock reset lowers or deletes 47500 sessions before the gate starts, which can take a while. If this start is stopped, the next one goes on from there.` |
| A switch without checkpoints | `MCPack: warning: the journal switched from … to …, but the evidence sink keeps no checkpoints, so the switch isn't anchored outside the journal.` |
| A switch that closed running holds without their record | `MCPack: warning: the hash or key switch closed 2 running holds without an evidence record (the old content key "c1" isn't loaded, or the record couldn't be built).` (the holds are dead letters all the same). When the principal key changed at the same start: `… (the old content key "c1" or the old principal key "p1" isn't loaded, or the record couldn't be built).` |
| Holds and plans ended without their record | `MCPack: 2 holds and plans were ended without a record of their own, because a deployment key has changed since they were made.` ([which key changes](#which-key-changes-cost-a-record)) |
| Holds and plans made under another rulebook (at each start in enforce mode) | `MCPack: 3 call holds and 2 plans were made under another rulebook and can't be used while this one is in force.` ([what that means](approvals.md#when-the-rulebook-changes)) |
| Dead letters that no role may settle (at each start in enforce mode) | `MCPack: 2 dead letters can't be settled: no rule in force names a role for them (their tools aren't served any more, or their rules have no deadLetter). Put the tools and their deadLetter rules back and start again, or wait until their retention ends.` ([dead letters](approvals.md#dead-letters-and-the-override-role)) |
| A checkpoint older than the snapshot, unverified | `MCPack: the checkpoint store's latest checkpoint is seq 1200, before the journal's first record (seq 1342, a compaction snapshot), and its journal.kept file is missing and no alarm_gap record names seq 1201–1341, so the journal can't be compared with it. …` |
| A checkpoint older than a kept file that starts after it | The same refusal, naming the kept file: `… and its journal.kept file starts after it too (at seq 1342, a snapshot) and no alarm_gap record in it names seq 1201–1341, so the journal can't be compared with it. …` (or `… and it holds more than one alarm_gap record`, or `… and its alarm_gap record names another stretch than seq 1201–1341`) |
| A checkpoint right before a kept file's snapshot, which that snapshot doesn't continue | The same refusal: `… and its journal.kept file starts right after it (at seq 1342, a snapshot) and that snapshot doesn't link to it, so the journal can't be compared with it. …` (or `… and that snapshot's evidence chain doesn't link to it`, or `… and that snapshot restates another hash setting`) |
| A kept file that couldn't be deleted | `MCPack: warning: compaction couldn't delete its kept file (journal.kept), which nothing waits for (…). The replaced journal, deleted data included, stays on disk until the next compaction or the next start deletes it.` |
| A kept file whose compaction record an accepted truncation cut (at startup, once) | `MCPack: warning: the journal lost the record of its last compaction (an accepted truncation), so it isn't known whether the evidence in journal.kept was sent. The file stays until the evidence sink has all of it: …` Move the evidence directory aside, if you haven't, as after any accepted truncation ([why](#a-kept-file-whose-evidence-may-not-be-sent)) |
| A kept file whose evidence may not be sent (at each start) | `MCPack: warning: it isn't known whether the evidence in journal.kept was sent: the file isn't the journal that this one's last compaction replaced, or it is damaged, or it was away or damaged when its evidence was due. It stays; the next compaction renames it journal.kept-<unix ms>. …` [What to do](#a-kept-file-whose-evidence-may-not-be-sent) |
| A kept file that can't be read (at startup) | `MCPack: journal.kept (the journal from before the last compaction) is there but can't be read (EACCES), so it isn't known whether its evidence was sent, and the gate won't start. Make it readable and start again, or, to go on without the evidence in it, move it out of the journal directory and keep it. …` [What to do](#when-journalkept-cant-be-read) |
| Evidence that can't be sent (at startup, until the sink has acknowledged something after it; at run time, once) | `MCPack: warning: evidenceSeq 41 to 62 won't be sent: nothing records that the evidence sink acknowledged it, and it couldn't be read from the journal or from journal.kept (missing, damaged, another journal's, or begun after it). Sending goes on at evidenceSeq 63. Check whether the sink has what is before it. …` [What to do](#evidence-that-cant-be-sent) |
| Such a file renamed (at run time) | `MCPack: warning: compaction renamed journal.kept to journal.kept-1700000000000, as it isn't known whether its evidence was sent. MCPack neither reads nor deletes that file, deleted data in it included: check it, then move it away. …` |
| A kept file past its deadline | `MCPack: warning: compaction's kept file (journal.kept) is past its raw-data deadline, but the evidence sink has acknowledged evidence only through … of the … it holds; …` |
| Compaction skipped for lack of space | `MCPack: warning: compaction is due but skipped: the journal's filesystem has 90 MiB free, and compaction needs the journal's size (100.4 MiB) plus 128 MiB. The journal keeps growing until there is room; with under 64 MiB free, gated calls are refused. Free some space or move the journal to a larger disk. This warning repeats at most once an hour while it lasts.` |
| A compaction that failed (at run time) | `MCPack: warning: the journal couldn't be compacted (EACCES). It keeps growing, and deleted data stays in the file until a compaction succeeds; MCPack keeps trying. See docs/journal.md (compaction).` (at the first failure, then at most once an hour while it lasts; calls go on). In the brackets is a file error's code, `chain rule …` or `internal error`. For a code, fix the disk or the journal directory's permissions; if the copy also says it stopped writing the journal, restart it. Otherwise run `mcpack journal verify`, keep watching the disk's free space, and report the line: it is a fault in MCPack. `metrics().journal.lastCompactionAt` is the last compaction this copy made. |
| A compaction that succeeded after that warning | `MCPack: the journal is compacted again.` Nothing to do. |

## Compaction

The journal only grows, so MCPack compacts it. One copy of the deployment does it (the compaction duty) when one of these is due (not configurable). It prepares the snapshot first, while every copy goes on writing, and holds the write lock only to add what was written meanwhile and write the snapshot out:

- the journal file has reached 100 MiB and twice the size of the snapshot it starts with. A file that was never compacted has no snapshot, so only its size counts;
- an hour has passed since the file started and it holds deleted sealed data (requests and results of finished holds, kept results of operations; deleting an operation record that kept no result doesn't count);
- a day has passed since the file started.

The snapshot leaves out what has ended, such as closed plans and sessions past their end. The sweep, which runs once a minute, closes a plan that has expired. A plan that a hold still shows is closed only once that hold is deleted or has finished: the plan's own request for approval (deleted about a day after the plan's expiry), a call that is running, or a dead letter.

What counts toward a person's limits on plans and waiting holds is one record for each person, of about 0.4 to 2 KB. The sweep deletes it once it has limited nothing for 31 days: no open plan, no waiting hold that counts, no above-cap request of the last day, and a creation rate that is full again for every role. Without the record a person has exactly the same limits. The 31 days are there for a [clock that jumped](#recovering-from-a-clock-jump). With a creation rate of 0 a minute the record is kept for good, since nothing refills it.

Comparing the file with its own snapshot means a large live state can't make compaction run at every check: compaction by size waits until at least as much has been written since the snapshot as the snapshot holds. The file stays under 100 MiB or twice the live state, whichever is larger, plus the few seconds of writes before the next check (about 30 MiB at 1,000 calls a second). Compaction wants that much free space plus 128 MiB, and `journal.kept` takes as much again while it waits (below). Without the room, a due compaction is skipped and the journal keeps growing: the gate logs a warning when that starts, then at most once an hour while it lasts. For the usual small live state, allow about 400 MiB for the journal directory. A restart after a crash reads the whole file: about 2 to 2.5 seconds for 100 MiB of gated calls on a fast machine with the file in the page cache, longer on a slower CPU or from a cold disk.

**How long the write lock is held.** One compaction holds the write lock while it seals and writes the snapshot, so every copy's writes wait for a time that grows with the live state, with the number of records as well as their bytes. On a fast desktop CPU that is about 5.9 ms plus 10.7 ms per MiB of small (about 690-byte) window records. It reaches `durableWaitTimeoutMs`'s 2 s default near 186 MiB of such live state there, and earlier on slower CPUs. Calls that wait through it get the generic refusal.

Compaction writes a **snapshot**: every key of the live state (plans, holds and their tombstones, quotas and rolling caps, reservations, seal counters, duty records, the sink's position), without what is no longer needed (closed plans no dead letter refers to, hold events every configured subscriber acknowledged or passed as outside its scope, holds from before a change of content key or hash method that the switch closed or that were already finished (an approved plan request is finished: the switch closed its plan), with the records of their runs, operation records past their retention). It starts with a `checkpoint` record that continues both hash chains from the end of the replaced journal, so the chain verifies across it. The snapshot is written to `journal.compact.tmp`, flushed, and renamed over `journal`; the replaced file stays as `journal.kept`. Every other copy notices the new file and reloads it before its next write. A finished call's record that such a copy still had queued is written on the new file.

**The kept file** is deleted once it is no longer needed:

- the evidence sink has acknowledged every evidence record in it (the drain reads them from it until then), and
- when the sink keeps checkpoints, the checkpoint store holds a checkpoint at or after the replaced journal's last record. One exactly there is enough: the snapshot continues both hash chains from it, so nothing between them needs verifying.

Without a checkpoint store, and with nothing left to send, it is deleted at once. **If the checkpoint store stays unreachable,** the kept file is deleted anyway a day after the oldest deleted sealed data in it (the raw-data deadline), and the gate writes an `alarm_gap` evidence record naming the stretch of history the checkpoint store can no longer verify. That stretch starts right after the latest checkpoint the deployment knows the store holds: each copy that appends or reads a newer one records it in the journal, so a compaction made while the store is away still knows where the store stopped. A kept file whose evidence the sink hasn't acknowledged is not deleted at the deadline: evidence is never dropped unsent (see [when the disk is slow or fails](#when-the-disk-is-slow-or-fails)), and a warning is logged. No second compaction starts while a kept file waits.

The kept file is deleted only while the journal's write lock is held, and only by the compaction that made it: the copy deleting it first catches up and checks that the compaction record still names that compaction and that nothing waits for the file. A copy that paused after settling a kept file (stopped, frozen) therefore never deletes a newer kept file another copy made meanwhile. When nothing waits for the kept file at all, compaction deletes it before releasing the write lock; this adds one directory sync, a few milliseconds, to compaction's hold. If that deletion fails, compaction still completes and logs a warning, and the next compaction or start deletes the file:

```
MCPack: warning: compaction couldn't delete its kept file (journal.kept), which nothing waits for (EIO: i/o error, unlink). The replaced journal, deleted data included, stays on disk until the next compaction or the next start deletes it.
```

A kept file found at a start, by a settle or by the next compaction is deleted only when the two files themselves show that nothing is lost: it is the journal that this one's snapshot replaced (its last record is the one the snapshot continues) and the compaction record says nothing waits for it, or the journal holds its last record, and so everything in it. Any other one stays ([below](#a-kept-file-whose-evidence-may-not-be-sent)). An I/O error on it decides nothing: a start is [refused](#when-journalkept-cant-be-read), and a running gate tries again (a compaction that meets one fails, says so, and is tried again).

**At startup,** when the checkpoint store's latest checkpoint is older than the snapshot, the gate compares it with `journal.kept` (which must verify up to the snapshot and reproduce the snapshot's records exactly) or with an `alarm_gap` record naming exactly the stretch after it. Otherwise startup is refused. A backup of the journal directory taken with its `journal.kept` file restores cleanly. Copy the directory, not `journal` alone: while a `journal.kept` waits, evidence the sink doesn't have yet is only in that file. If the checkpoint store stayed unreachable past a kept file's raw-data deadline, that kept file was deleted after an `alarm_gap` record named the stretch that can no longer be verified, and a later compaction may have run while the store was still away. A restart before the store catches up then verifies the newer kept file and accepts the one `alarm_gap` record in it, which must name exactly the stretch from the store's latest checkpoint to the earlier snapshot. Anything else (no such record, two of them, another stretch) is refused as before. A store that stopped exactly at the end of the journal an earlier snapshot replaced is accepted too: the kept file's first record, that snapshot, must continue both hash chains from the store's checkpoint and restate its hash setting, and the kept file must still reproduce the current snapshot.

A crash during compaction leaves either the old journal (and `journal.compact.tmp`, removed at the next start) or the new one; a crash between the hard link and the rename leaves two names on the old file, and startup removes the extra one. No crash leaves part of a snapshot: a journal that ends inside the snapshot it opens with is damaged, and refused ([what to do](#when-the-compaction-snapshot-is-damaged)).

### A kept file whose evidence may not be sent

MCPack never deletes a `journal.kept` without knowing that its evidence was sent. Three cases need more than the rules above.

**An accepted truncation cut the compaction record.** The record that says what the kept file waits for is in the snapshot. When you accept the truncation of a [damaged snapshot](#when-the-compaction-snapshot-is-damaged) that lost it, the next start finds the kept file by the hash of its last record, reads it through, and writes the compaction record and the sink's last recorded position again from it. It says so once (`the journal lost the record of its last compaction …`). Evidence the sink had not acknowledged by that compaction is then sent from the kept file, some of it perhaps again. The file goes, and compactions run again, once the sink has all of it. Until then the disk use is that of any waiting kept file. **Move the evidence directory aside before that start,** as after any accepted truncation, and leave `journal.kept` where it is: [Accepting the loss](evidence.md#accepting-the-loss) is the whole procedure. The truncation's `gap` record and the records after it can reuse numbers that the sink holds for records that were cut. A file sink left in place then refuses them and says so on stderr, and the kept file waits until you have moved the directory. If the file is damaged inside, the start also names the [evidence it can't send](#evidence-that-cant-be-sent).

**The kept file was away or damaged when its evidence was due.** The gate went on after [the evidence it couldn't send](#evidence-that-cant-be-sent) and recorded how far it skipped. If you put the whole file back later, that evidence isn't sent from it any more: the sink can hold higher numbers by then. A sink that skips by number alone would take the lower ones for records it has, and the file sink would refuse them. MCPack says at each start that the file's evidence may not be sent, and treats it as in the next case.

**The kept file isn't this journal's, or its end is damaged.** This happens when an older backup is restored, or the journal replaced by hand, beside a `journal.kept`. The gate starts, leaves the file alone and names it at each start. It can't send that file's evidence: nothing shows that those records continue this journal. The next compaction (within about a day) needs the name, so it renames the file `journal.kept-<unix ms>` and says so. From then on MCPack neither reads nor deletes it.

- **Check it.** Copy it as `journal` into a new directory: `mcpack journal verify` there prints its evidence range, and the second command its last evidence record. Look for that record in your sink by its `decisionId` and `phase`, not by `evidenceSeq` alone: after a restore, the same number can belong to another record. MCPack has no command that sends an old file's evidence, so if the sink lacks some, keep the file as the record of it.

  ```
  mcpack journal verify /var/lib/mcpack/recovery
  LC_ALL=C grep -aoE '"kind":"evidence","record":[ -~]*' /var/lib/mcpack/recovery/journal | tail -n 1
  ```

- **Then move it away.** It is as large as the journal it was, it holds sealed requests and results that were deleted since, and **no limit applies to these files**: one is added each time a compaction meets such a kept file.

### Evidence that can't be sent

Evidence is sent in the order of its numbers, `evidenceSeq`. What the sink had not acknowledged by a compaction is only in `journal.kept`. If that file is missing, damaged or another journal's, or a truncation cut the sink's position and there is no kept file to find it in, some numbers can't be read any more. The gate starts and sends the rest. It names the numbers on stderr at each start until the sink has acknowledged something after them:

```
MCPack: warning: evidenceSeq 41 to 62 won't be sent: nothing records that the evidence sink acknowledged it, and it couldn't be read from the journal or from journal.kept (missing, damaged, another journal's, or begun after it). Sending goes on at evidenceSeq 63. Check whether the sink has what is before it. See docs/journal.md (Evidence that can't be sent).
```

- **Check the sink first.** The sink may have them: when the position itself was lost, the line starts at evidenceSeq 1.
- **The gap stays,** also when you still have the file. The gate records that it went past those numbers before it first tries to send what comes after them, whether or not the sink takes that. Put back later, the file is only [kept and named](#a-kept-file-whose-evidence-may-not-be-sent). To have its evidence sent, the whole file must be there before the gate starts.
- **Keep the file, damaged or whole,** as the record of that evidence, and read it as described [above](#a-kept-file-whose-evidence-may-not-be-sent). [`verifyEvidenceChain`](evidence.md) shows the gap in the sink's files.
- **In a kept file that is damaged inside,** only the damaged batches are lost: what is before and after them is sent. After a damaged batch header, nothing more of that file can be read.

`ackedThroughEvidenceSeq` in `handle.metrics()` counts skipped evidence as done; the journal records it as skipped.

### When `journal.kept` can't be read

A file that is there but can't be read (`EACCES`, `EIO` or another I/O error) says nothing about its evidence, and the error may pass. So every start is refused, whatever else is on disk, and changes nothing. `mcpack journal verify` prints the same message and exits 4.

1. **Make it readable** and start again: it belongs to the gate's user and has mode 0600. For a failing disk, copy the whole journal directory to a healthy one first.
2. **Only to go on without the evidence in it,** stop every copy, move the file out of the journal directory, and keep it. The next start names the [evidence it can't send](#evidence-that-cant-be-sent). If the checkpoint store's latest checkpoint is older than the last compaction, that start is refused without the file: see [Recovering from a refusal](evidence.md#recovering-from-a-refusal).

**While the gate runs,** such an error stops nothing but the sending: calls go on, and the evidence waits in the journal, up to the [buffer limit](evidence.md#the-buffer-and-when-evidence-cant-be-written-d9). When the copy that sends evidence can't read the file, it says so once, tries again (after 100 ms at first, then up to about 5 seconds apart), and says once when it goes on. Nothing is skipped meanwhile, and you don't need to restart:

```
MCPack: warning: journal.kept can't be read (EIO), and evidence the sink hasn't acknowledged is read from it. Nothing after that evidence is sent until it can be read; the gate tries again every few seconds and says when it goes on. See docs/journal.md (When journal.kept can't be read).
MCPack: journal.kept can be read again; sending evidence goes on.
```

## Record sizes

Every record is at most 16 KiB. `handle.metrics().records` reports the p99 record size, how many records passed 80% of the limit (`nearCap`), shortened facts, and `record_too_large` refusals at hold time and at decision time. When the p99 passes 80% of the limit, the gate logs once:

`MCPack: warning: journal records are near their size limit: the p99 record is 13400 bytes of 16384 (82%; 12 records past 80% so far). Calls whose records would pass the limit are refused (record_too_large); look at large facts, approver attestations, held requests and the 'raw' evidence profile. See docs/journal.md (record sizes).`

## Switching keys or the hash method

Changing the active content key, the principal key or the hash method is a **switch**, which the journal records. (In 2.0 the hash method is SHA-384 and can't be configured, so in practice a switch is a key rotation.) It happens at startup, with every other copy of the deployment stopped:

1. A copy whose keys differ from the journal's asks for the presence lock exclusively. While other copies run it retries for 10 s, reading the journal's setting again each time (another copy starting with the same new keys may switch first, and then this one starts normally), and then refuses to start.
2. For a content-key or method change, it closes every live hold and plan made under the old key (one made for another tool server ends with a record: [below](#which-key-changes-cost-a-record)): a pending hold is closed and its stored request deleted, and the sweep removes the hold itself as it does an expired one; a hold whose call was running becomes a dead letter, as when the copy running it dies: an `uncertain` evidence record with the rule `hold.switch`, and a `hold.uncertain` event; a plan is closed (the agent declares a new one). If that record can't be made (the old content key isn't loaded, or the old principal key for a hold that an [earlier change of that key](#which-key-changes-cost-a-record) gave no new pseudonym, or the record couldn't be built), the hold is still a dead letter, without its record and event, and the start logs `MCPack: warning: the hash or key switch closed 1 running hold without an evidence record (…)` to stderr. This is written in batches of at most 128 items; a switch stopped partway is continued by the next start.
3. Dead letters, and every running rolling cap, usage window and admission counter, are **carried**: they keep their old-key names, and the retired key reads them until their windows end, so a rotation never resets a limit (board decision Q5 (a)). Keep the old content key in the key file's `retired` list until the longest window has ended, every dead letter is settled, and at least a day has passed since the change. The day is for each person's count of plan requests above their caps (3 in 24 hours by default), which starts from zero if the key goes sooner.
   The carried list is one journal record, which must fit one 4 MiB batch: with short key IDs it holds about 22,000 names (fewer with longer key IDs), dead letters and the names an earlier change left included. The switch measures the list before it closes anything, and if it doesn't fit the start stops with `the content-key switch would carry <n> running limits and dead letters by name … The switch changed nothing`. Start again with the current key in that case, and change it when the list is shorter. It doesn't shorten at once. The name of an ended usage window or rolling cap leaves at the next compaction, which a running copy does at least daily. A settled dead letter keeps its name until its hold is deleted, a day or more after you settled it (later if its plan runs longer), and then leaves at the next compaction. So a second change soon after a first may have to wait. A person's admission counters leave at the next compaction after the sweep has deleted them, 31 days after they last limited anything.
   The IDs of replaced keys are kept for good, in an ordinary record of at most 17,408 bytes: with 32-character IDs, room for about 470 changes of one key, or about 240 when the content and principal keys change together, and for more with shorter IDs. A change that no longer fits is refused in the same way, before anything is closed.
   After a switch a person's carried counters still count against the admission limits and the creation rate, and the bucket the new key's record keeps is the lowest of the two. A compaction drops a counter the carried list doesn't name.
4. The switch's `checkpoint` record is appended to the checkpoint store, and the copy serves only once it is acknowledged.

A principal-key change alone closes nothing: each hold's stored pseudonym is recomputed from its stored request (a finished hold without one, or one an earlier content-key change left behind, keeps its old pseudonym), and older pseudonyms still verify under the retired principal key, which should stay in the `retired` list. A hold whose request was gone or couldn't be read at the change can still be decided, settled and ended, each with its record, which then has the rule [`caller.pseudonym_replaced`](evidence-rules.md#call-call_tool-caller-clock-and-settlement). While the retired key is loaded, its caller can still check back on it and collect its answer. Switches are one-way: a weaker hash method, or a retired key ID made active again, refuses startup. Otherwise the content, principal and request keys can change in any order, together or one start after another.

### People's sessions and the principal key

The journal keeps one session per person when the rulebook has data classes or session conditions, or the risk engine has `evaluateResponse` ([contracts §3.6](contracts.md#36-sessions-public-stable)). Without them it keeps none.

A person's session is named by a digest under the principal key, and it ends 24 hours, and up to one more minute, after its last activity. After a principal-key change a session is still read under the older key, and its next activity moves it to the new one. Every start checks the sessions that haven't ended before it writes anything to the journal, so a start that this check refuses doesn't stop the copies that serve:

- Their key has to be loaded, with the same bytes: keep the old principal key in the `retired` list for a day after the change. Otherwise the start refuses, and says how many sessions need the key and until when.
- They can use one older key at a time. A second change within that day is refused, until the sessions from before the first one have ended or moved.

The time in the refusal is when the last of those sessions ends. It doesn't move while you wait. If a clock reset is waiting to be performed, it is the time after the reset.

**A session record that can't be read** (damaged, or edited by hand) refuses its person's calls, since nobody can say what they reached. The copy that holds the `sweep` duty deletes the record once it has seen it unchanged for 24 hours and a minute; then the person starts with an empty session. Another copy that takes the duty over, or a restart, begins that day anew. A compaction before then keeps the record. Each copy logs a line at startup, and the sweeping copy at most once an hour. The line has a count and names nobody.

At startup such a record counts as a live session of its principal key when that key is loaded, so its person is refused and not forgotten. If that makes a start refuse a second key change, serve with the configuration from before that change until the record is deleted. When its key isn't loaded, it refuses no start, since with a lost key no copy could start any more to delete it. Then no call reads the record, its person starts with an empty session, and the line at startup adds: `Of these, under principal keys that aren't loaded: 1. Calls of those people aren't refused: they start with an empty session.`

### Which key changes cost a record

In proxy mode, a start with [another tool server or credential](proxy.md#when-the-tool-server-or-its-credential-changes) ends every waiting hold and open plan, each with its own evidence record. After some key changes that record can't be made. The item is ended all the same, since a start that refused would refuse every time. It then has no record and no `hold.expired` event, and still counts toward its person's limits as an expired one does.

| Changed since the item was made | A waiting hold | An open plan |
|---|---|---|
| The principal key | Ends with its record: the switch gave it the new pseudonym. Without one if its stored request couldn't be opened then | Ends without its record |
| A request key, the old one in `retired` | Ends with its record | Ends with its record |
| A request key, the old one not loaded, or other bytes under the same ID | Ends without its record: its ID can't be read | Ends with its record |
| The content key, at this same start, the old one in `retired` | Ends with its record, inside the switch | Ends with its record, inside the switch |
| The content key, at this same start, the old one not loaded | Closed by the switch without a record, whether or not the server changed | The same |

The same holds for what [an earlier development build](contracts.md#6-holds-approvals-and-dead-letters) wrote. The start says how many ended without a record (the last row isn't counted, since the switch closes those whatever the server):

```
MCPack: 2 holds and plans were ended without a record of their own, because a deployment key has changed since they were made.
```

So keep replaced keys in `retired`, and [change keys and the tool server in two steps](manifest.md#changing-keys-and-the-tool-server).

### When a key has leaked

`mcpack keys init` puts all five keys in one file. If the file leaked, replace all five.

New keys protect what is written from then on. They don't protect older records: whoever has the old content key and can read the journal, `journal.kept`, the evidence files or a backup can still find short values, such as an invoice number, by trying them all.

1. **Make the new keys.** In the key file, for each leaked purpose, move the active key to `retired` and add a new active key with a new ID. `mcpack keys init` with another path gives you five new keys, but always with the IDs `r1`, `s1`, `c1`, `w1` and `p1`: give each one an ID this deployment never used.
2. **Raise `deployment.generation`** in the manifest, and put the manifest's new hash in the configuration. Without it the start is refused (`another configuration already runs as generation …`).
3. **Stop every copy.** The next start closes waiting holds and open plans made under the old content key, so people ask again.
4. **Start one copy and wait until it serves,** then start the others. If it refuses because the list of running limits is too long, nothing has changed. Go back to the old key file and the old manifest, start, and make the list shorter: settle [dead letters](approvals.md#dead-letters-and-the-override-role), or wait until usage windows and rolling caps have ended. Then keep a copy running until their names have left the list: up to a day for an ended window, and about two days for a settled dead letter ([why](#switching-keys-or-the-hash-method)). Then go on from step 1.
5. **Treat every older record and backup as readable** by whoever has the key, and restrict who can open them.
6. **Later, delete the old keys from `retired`:** when the longest window has ended, every dead letter is settled, and at least a day has passed since the change. That day covers the count of plan requests above the caps ([step 3 above](#switching-keys-or-the-hash-method)) and, for a principal key, [people's sessions](#peoples-sessions-and-the-principal-key). That is a configuration change too: raise the generation again.

If the webhook key leaked, replace it in each receiver's `keyRing` as well, and leave the old one out: a receiver accepts a message signed with any key in its ring.

**When you can't wait and the list stays too long,** the way out is a new history. It costs more than the wait: every running limit starts from zero, so people can use their allowance again, and the gate forgets its dead letters and waiting holds. Look at each dead letter first and find out by hand whether its call ran. Then stop every copy, move the whole journal directory away and keep it, and start with the new keys and a higher generation. If your evidence sink or checkpoint store is somewhere else, move its files away too, or give the deployment an empty one; otherwise the start is refused, because the store knows a later record than the new journal has.

## Recovering a damaged journal

When the journal is damaged beyond a torn last batch (a batch that fails its checksum with valid batches after it, a CRLF conversion, a chain fork, a repeated sequence number), the gate refuses to start and prints what a truncation would discard and both ways out:

```
MCPack: the journal is damaged and the gate won't start.
  Damage: journal, byte offset 1048576: batch seq 2040–2047 from writer 3 fails its checksum, and valid batches follow it.
  Accepting a truncation discards 3 acknowledged batches, seq 2048–2101 (writers 3 and 4):
    41 calls, 2 holds, 1 approval, 12 quota changes. IDs: mcpack journal verify /var/lib/mcpack/payments
    Discard-list digest: sha384:6c0e…
  Option 1, restore from a backup, then start again:
    mcpack journal restore /var/lib/mcpack/payments --from BACKUP_DIR
  Option 2, accept exactly the listed truncation, then start again:
    mcpack journal accept-truncation /var/lib/mcpack/payments --after-seq 2039 --discard-digest sha384:6c0e…
```

A torn last batch (a crash in the middle of a write) is not damage: the next start copies it to `quarantine/torn-<first seq>-<unix ms>.bin`, cuts it off and records a `gap` record, without asking. The journal holds some text as callers sent it (a plan's goal, `_meta` names, the arguments under the `raw` evidence profile); nothing such a text says changes whether a batch counts as torn or where the cut is made. A batch of the compaction snapshot the journal opens with is never a torn one ([below](#when-the-compaction-snapshot-is-damaged)).

**Look first.** `mcpack journal verify <dir>` prints the same damage, then every discarded batch with the IDs it recorded: the decision IDs of calls and approvals, the hold IDs and the quota keys. It only reads, so it is safe while copies run.

Both options change the journal, so **every copy of the deployment must be stopped** (for a desktop client, quit it): the command takes the journal's presence lock exclusively and refuses while any copy holds it. Run it as the user the gate runs as; the journal directory must belong to that user with mode 0700, as at startup.

### Option 1: restore a backup

```
mcpack journal restore /var/lib/mcpack/payments --from /backups/payments-2026-12-08
```

`--from` names a directory holding a copy of the journal as `journal` (a copy of the whole journal directory, or of the `journal` file alone, taken at any time). The command:

1. copies the backup's journal next to the journal (as `journal.restore.tmp`), `fsync`s it and verifies the copy: a damaged or empty backup is refused (exit 3) and nothing changes. A backup taken while copies were writing may end in an incomplete batch; that is accepted, and the next start repairs it;
2. shows the backup, the current journal and what will happen, and asks for "yes" (or takes `--yes`);
3. keeps the current journal as `journal.damaged-<unix ms>`, for forensics, and puts the copy in its place, `fsync`ing the directory. A `journal` exists at every step, so an interruption never leaves a partial one.

A `journal.kept` is left as it is. The next start deletes it if nothing in it is lost with it, as when the restored journal holds all of it; otherwise it [stays, and may hold evidence that wasn't sent](#a-kept-file-whose-evidence-may-not-be-sent).

Everything recorded after the backup was taken is gone. A checkpoint store that holds a checkpoint after the backup's last seq will still refuse startup, by design: the backup is older than evidence already anchored outside the journal.

### Option 2: accept the listed truncation

```
mcpack journal accept-truncation /var/lib/mcpack/payments --after-seq 2039 --discard-digest sha384:6c0e…
```

Copy both values from the refusal (or from `verify`). The command recomputes the list of batches after `--after-seq` and **refuses (exit 1) unless its digest is the one given**: the digest covers every listed batch, the cut point and the file's length, so a journal that changed since the list was shown (another batch, other bytes) is never truncated on the strength of an old list. Then it:

1. copies every byte after the cut point to `quarantine/accepted-<after seq>-<unix ms>.bin` and `fsync`s it;
2. writes a `gap` evidence record at the cut point (`cause: 'accepted_truncation'`, `lastGoodSeq`, `discardedBytes`, `discarded: { fromSeq, throughSeq }` and `quarantineFile`), `fsync`s it, and only then cuts the file after it. An interruption between the two leaves a journal the next start refuses again (run the new refusal's command) or, when what is left to cut can only be a torn batch, one whose leftover bytes that start quarantines; never one that looks clean without its gap record.

**Before you start the gate again, move the evidence directory aside.** New records reuse the `evidenceSeq` numbers of the cut ones, which the sink usually holds already, for the records that were cut. Until its files are out of the way, the start is usually refused by the checkpoint store, and the file sink refuses the new records: it stores none of them, the gap record included, and says so on stderr. For the default file sink, with every copy still stopped:

```
mv /var/lib/mcpack/payments/evidence /var/lib/mcpack/payments/evidence.before-2026-12-28
```

Keep that directory: it has the evidence the journal lost. [Accepting the loss](evidence.md#accepting-the-loss) has the whole procedure, for other sinks too, and what the two directories hold afterwards.

The gap record's batch carries writer number 0 and the gate's time (the system clock, never below the time the journal holds: its highest batch time, or a clock reset's time after one). Its `policyHash` is the last one recorded before the cut.

**Writer 0 is reserved for offline operator tools.** Every batch the gate writes carries the writer number of the copy that wrote it, and a `writer` record names that copy; copies number themselves from 1. Batches the `mcpack` command writes carry 0, with no `writer` record, so a reader can tell them apart from any copy's.

**When the first batch is damaged** (for example, after a CRLF conversion), a truncation would keep nothing: the refusal and `verify` say Option 2 isn't available and offer a new history instead, and `accept-truncation` refuses `--after-seq 0` (exit 1). Restore a backup, or, to start a new history, stop every copy and move the journal directory away.

### When the journal is empty or missing

A journal that was compacted is never empty, so an empty or missing `journal` beside a `journal.kept` was lost (a failing disk, an incomplete copy, a deleted file). The gate refuses to start and changes nothing, and `mcpack journal verify` prints the same and exits 3:

```
MCPack: the journal is empty, but its journal.kept (the journal from before the last compaction) is there, so this isn't a first start and the gate won't start: a new history would forget every plan, hold and quota, and the evidence in journal.kept may not have been sent. Nothing was changed. Stop every copy, then restore journal.kept or a backup, or, if the loss is accepted, move the journal directory away to start a new history. See docs/journal.md (When the journal is empty or missing).
```

Stop every copy, copy the whole journal directory somewhere safe, then:

1. **Restore the newest you have:** a backup taken after the last compaction ([Option 1](#option-1-restore-a-backup)), or else `journal.kept`, with the commands in step 1 [below](#when-the-compaction-snapshot-is-damaged). What was recorded after either is gone, and its warning about holds applies: a hold run since then is waiting again and could run twice.
2. **Only to give up what was recorded,** move the whole journal directory away, `journal.kept` and `evidence/` included, and start: that is a new history. Don't move `journal.kept` alone: the default file sink, still in `evidence/`, holds the old history, so its checkpoints refuse the start, and it refuses the new records, whose numbers it holds for other ones ([why](#option-2-accept-the-listed-truncation)).

A checkpoint store with a checkpoint later than what you restored refuses the next start, by design: see [Recovering from a refusal](evidence.md#recovering-from-a-refusal).

Without a `journal.kept`, an empty or missing journal can't be told from a first start, and only a checkpoint store refuses it ([evidence](evidence.md#the-startup-check)).

### When the compaction snapshot is damaged

A [compacted](#compaction) journal opens with a snapshot of the whole live state, which can take several batches. The snapshot names its own last record and is flushed whole before it replaces the journal, so a snapshot that isn't whole comes from a failing disk, an incomplete copy or tampering, never from a crash. The gate refuses to start on one, a running copy that reloads one stops writing, and `verify` exits 3:

```
MCPack: the journal is damaged and the gate won't start.
  Damage: journal, byte offset 4190211: the batch after seq 18640 is missing: the compaction snapshot the journal opens with (seq 18225–19120) isn't whole: its records after seq 18640, and the plans, holds, quotas and finished runs in them, can't be read; if there is a journal.kept, restore it first (docs/journal.md, When the compaction snapshot is damaged).
```

The discard list can't name what those records held, so it may be empty although state is lost. A refused start changes nothing, `journal.kept` included. Before anything else, stop every copy and copy the whole journal directory somewhere safe. Then:

1. **If there is a `journal.kept`,** it is the journal the snapshot replaced, with everything up to the compaction. Restore it as a backup:

   ```
   mkdir -m 700 /var/lib/mcpack/recovery
   cp /var/lib/mcpack/payments/journal.kept /var/lib/mcpack/recovery/journal
   mcpack journal verify /var/lib/mcpack/recovery
   mcpack journal restore /var/lib/mcpack/payments --from /var/lib/mcpack/recovery
   ```

   Before you restore, check that the kept file belongs to this snapshot: the last seq `verify` prints for it is one below the first seq of the snapshot the refusal names (900 for `seq 901–1788`).

   What was recorded after the compaction is gone, as after restoring any backup. A hold approved and run after the compaction is waiting again and could run twice: check what ran since, before anyone approves.
2. **Otherwise restore a backup** ([Option 1](#option-1-restore-a-backup)). The same warning about holds applies to what ran after the backup.
3. **Only without either, accept the truncation** ([Option 2](#option-2-accept-the-listed-truncation)). The journal then lacks the state in the lost records: a used-up quota may be available again, and a held or finished call may be forgotten.

   The next start is usually still refused, by the checkpoint store: its latest checkpoint is after the cut (`the journal ends at seq …, but the checkpoint store's latest checkpoint is seq …`) or before the snapshot (`… is seq …, before the journal's first record …`). The default file sink keeps such a store, in `evidence/checkpoints.jsonl`. To go on, follow [Accepting the loss](evidence.md#accepting-the-loss): with every copy still stopped, move the whole `evidence` directory aside and keep it, not `checkpoints.jsonl` alone, and leave a `journal.kept` where it is. For the default file sink:

   ```
   mv /var/lib/mcpack/payments/evidence /var/lib/mcpack/payments/evidence.before-2026-12-28
   ```

   Then start the gate. A `journal.kept` that is still waiting stays until the sink has its evidence, also when the compaction record was cut ([how](#a-kept-file-whose-evidence-may-not-be-sent)).

A restore can be refused by the checkpoint store in the same way, when a checkpoint is later than the restored journal. The same section applies.

The same steps apply when the first batch of a compacted journal is damaged, except that there is then no truncation to accept.

A journal that an earlier 2.0 development build started on in this state, or repaired as a torn tail, is refused too.

## Recovering from a clock jump

A system clock that jumps **ahead** (a misconfigured time server sets it a day forward, say) looks like real time while it lasts. Plans and holds expire early, which refuses more. Limits do the opposite: what a rolling cap or usage window had counted longer ago than its period, by the jumped time, is dropped, so people may use that allowance again (the first limit below). And records written then carry the future time, and the gate's time never goes back, so once the clock is fixed every copy holds the gate's time at the future time and stays in the clock alarm until the system clock gets there: up to the size of the jump.

To recover in minutes instead (board decision Q8 (a)):

1. Stop every copy of the deployment (for a desktop client, quit it).
2. With the clock fixed, run `mcpack journal clock-reset <dir>`. It prints the gate's time and the system clock, asks for "yes" (or takes `--yes`), and records a reset request in the journal (a batch under writer 0). It refuses (exit 1) while any copy runs, when the system clock isn't behind the gate's time, and when the journal ends in an incomplete batch (start one copy and stop it to repair the tail, then run it again); a damaged journal exits 3.
3. Start the gate again. Before it serves, the first copy to start:
   - expires, at the old gate time, every plan and hold that had expired by then: holds get their usual `expired` evidence records and `hold.expired` events, and plans are set to expire at the request's time (when `clock-reset` ran; a plan the sweep had closed stays closed), so nothing comes back to life when the gate's time goes back;
   - when the journal holds people's sessions, lowers what would otherwise last too long. A session that had ended at the old gate time is deleted. In every other one, no time stays later than the request's time, and a mark for an answer that wasn't checked ends at most 48 hours after it. The stored answer of an approved call can be collected for at most 24 hours after the request's time, so that it doesn't outlive its session;
   - counts what people did during the jump toward their limits on plans and waiting holds as if they had done it at the request's time: the creation rate refills from then on, with the tokens that were left, and an above-cap request counts for a day from then. A plan or hold that hadn't expired by the old gate time keeps its expiry and counts as before, also toward the deployment-wide limit;
   - writes a `clock` evidence record, `{ event: 'reset', wall, highWater, stepMs, expiredAtReset }`, and logs `MCPack: clock reset: the gate's time was 2026-12-10T09:00:00.000Z, 79200000 ms ahead of the time it resets to (2026-12-09T11:00:00.000Z). 3 plans and holds that had expired by then stay expired; the gate's time is the system clock again.`;
   - from then on runs on the system clock. Every other copy does the same where it reads the record: at startup, or while catching up. When two copies start at once, one of them performs the reset and the other reads it.

The time the gate resets to (the record's `wall`) is the system clock, but never earlier than the request's time. Every copy that takes part moves expiries to that one recorded time, not to its own clock reading, so every copy's clock drops to a time no earlier than any expiry move. That holds even when two copies take part and their system clocks differ or step back between their readings (some virtual machines step the clock back by seconds). A copy whose clock is behind the request's time by less than 5 s raises no clock alarm; its gate time holds at the reset's time until its clock passes it.

`mcpack journal verify` accepts a batch time lower than the one before it only in the batch holding a reset record and in the batch right after it.

**A limit of 2.0: a jump gives back allowances whose period ended in it.** While a copy runs during the jump, it drops what a rolling cap or usage window counted longer ago than its period, by the jumped time, and a reset doesn't bring that back. With a cap of 7 calls an hour, all used, a jump of two hours leaves the cap at zero used, also after the reset, so 7 more calls run. What is newer than one period by the jumped time still counts: after a jump of half an hour, those 7 calls still do. A person's counts for plans (the above-cap requests of the day, the creation rate) are there again after the reset if the jump was 31 days or less and the person neither declared a plan nor had a call held during it; otherwise only what was newer than its period by the jumped time still counts. If that matters to you:

- look at the evidence records from before and during the jump, to see what was used;
- until one period has passed since the reset, lower the cap, or the tool's approval threshold, in the rulebook. That is a configuration change: a new manifest hash and a higher generation.

**A limit of 2.0: a jump ends sessions and `unscreened` marks early.** A clock that jumps ahead ends sessions and `unscreened` marks early, so rules on `reached` and `unscreened` stop applying to that person until the data is read again, or another answer goes unchecked. A reset doesn't bring them back: it deletes the sessions that had ended by the old gate time, and the marks that had.

**A limit of 2.0: plans and holds created during the jump keep their later expiry.** A plan declared while the clock was a day ahead was given an expiry a day ahead too, and a reset doesn't shorten it: after the reset it stays usable for up to the size of the jump longer than its requested lifetime. The same goes for a hold made then. So the copy that performs the reset lists every such plan and hold that is still open, by count and ID only:

```
MCPack: warning: 2 plans and 1 hold still open were created during the clock jump (after 2026-12-09T11:00:00.000Z), so they expire later than their lifetime allowed, by up to 79200000 ms: plans plan_x0R…, plan_Qm9…; holds hold_b2F…. An approver can deny a hold that shouldn't stay open (mcpack-approve deny <hold>). Approved plans stay usable until they expire.
```

At most 20 IDs of each kind are listed, then how many more. Review them: deny the holds that shouldn't stay open (denying a plan's hold also closes that plan). An approved plan can't be closed by an operator in 2.0: it is used up or expires.

A start that stops half way leaves the rest to the next one, and `clock-reset` can be run again before a start has finished. What was lowered already carries the old gate time and isn't taken for ended. When the second request has an earlier time than the first (the system clock was still wrong), those answers and sessions are lowered again, to the earlier time; otherwise they are left alone.

Also left as they were: rolling caps and usage windows that started during the jump keep counting until the system clock passes them, so those refuse more, not less. `expiredAtReset` counts what the copy that wrote the record expired; when two copies start at once, the other may have expired some first. Nor does it count what the sweep had already ended. The sweep runs all through a jump, so it may have closed the plans the jump ended, and the line after the reset can then say `0 plans and holds`.

On a slow disk the start waits until each expired plan and hold, each lowered answer and session, and then the reset itself, is on disk, since before that the gate still has the old time. For what takes longer than `durableWaitTimeoutMs` it waits up to a minute more, one minute for the whole reset. If the copy can't complete the reset (the journal refuses a record, fails, or doesn't confirm one in that time), it doesn't start, and the next start goes on where it stopped. The refusal reads: `MCPack: the clock reset requested with mcpack journal clock-reset couldn't be recorded (the journal refused it: …), so the gate won't start. Check the journal with mcpack journal verify <dir>, then start again.`

## The `mcpack` command

`mcpack` is installed with the package, beside `mcpack-approve`. `<dir>` is the deployment's `journal.dir`.

| Command | Copies stopped | Does |
|---|---|---|
| `mcpack journal verify <dir> [--json] [--checkpoints <file>]` | No | Checks framing, checksums, both hash chains, the hash-setting history and header times; prints the summary, or the first damage with its discard list and both options. With `--checkpoints`, also compares the journal with a `checkpoints.jsonl` and prints the first checkpoint it diverges from (see [evidence](evidence.md#checkpointsjsonl)) |
| `mcpack journal restore <dir> --from <backup dir> [--yes]` | Yes | Option 1 above |
| `mcpack journal accept-truncation <dir> --after-seq <n> --discard-digest <digest> [--yes]` | Yes | Option 2 above |
| `mcpack journal clock-reset <dir> [--yes]` | Yes | Records a clock reset request, which the next copy to start performs (see [Recovering from a clock jump](#recovering-from-a-clock-jump)). The request's time is the time expired plans are set to, and the gate resets to no earlier |
| `mcpack manifest hash <file>` | — | Validates the manifest's structure as the gate reads it and prints its hash, the value for `config.manifest.hash` |
| `mcpack manifest check <file> [--json]` | — | As `hash`, plus the rulebook's checks that need no tool schemas; prints the hash, deployment ID, generation, evidence profile and counts |
| `mcpack keys init <file> [--json]` | — | Writes a new key file for `fileKeyProvider`, mode 600, and prints its key IDs (see [`keys init`](#keys-init)) |
| `mcpack --help`, `mcpack --version` | — | — |

Without `--yes`, `restore`, `accept-truncation` and `clock-reset` ask for "yes" on the terminal; with no terminal (a script, a pipe) they refuse before reading anything.

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | Done, or verified clean |
| 1 | Refused: another copy is running, the discard digest doesn't match, or `--yes` is missing with no terminal to confirm on (also: a declined confirmation, `--after-seq 0`, an `--after-seq` that isn't a verified batch end, nothing after `--after-seq`; `clock-reset` with nothing to reset, an empty journal, or an incomplete last batch; `keys init` when something is at the path, or on Windows) |
| 2 | Usage error |
| 3 | Damage, mismatch or invalid input found (`verify`, including a checkpoint the journal diverges from and an empty or missing journal beside a `journal.kept`, `restore`'s backup, `clock-reset` on a damaged journal, `manifest hash` and `check`) |
| 4 | I/O or permission error (a missing journal or file included, `keys init`'s missing directory, and for `verify` a `journal.kept` that can't be read) |

Every line printed is escaped for the terminal: control, BiDi and invisible characters from a journal, a manifest or an argument appear as `\u{…}`. `--json` output is ASCII, other characters written as JSON `\u` escapes. On Node 22, `restore`, `accept-truncation` and `clock-reset` may print Node's `ExperimentalWarning` for SQLite, which MCPack's locks use; it is harmless.

### `journal verify`

```
$ mcpack journal verify /var/lib/mcpack/payments
journal: 18,224 records in 2,113 batches, seq 1–18224, evidence 1–6031; setting sha384 c3/p1 since seq 1
writer: writer 3, generation 7, mode watch, failed ancestor_user launcher declaration
damage: none
```

One `writer:` line follows the summary for each writer record in the file: the copy's number, the configuration generation (`none` without a manifest), the mode (`enforce` or `watch`) and the separate-OS-user check as that copy ran it: `failed` and the IDs of the checks that failed (`failed none` when it ran and none did), or `check not run` when the deployment had nothing for it to check. A record written before Phase 21 reads `report not recorded`.

After a hash or key switch the setting reads `setting sha384 c2/p1 since seq 1, then sha384 c3/p1 since seq 9001`. An incomplete last batch adds a `tail:` line and still exits 0: while copies run it is a write in progress, and after a crash it is a torn tail the next start repairs. Inside the [compaction snapshot](#when-the-compaction-snapshot-is-damaged) it is damage instead. If compaction replaces the journal during the read, the read starts again (at most three times). With damage, the summary is followed by the damage, the discard list batch by batch with its IDs, the digest and both commands, and the exit code is 3.

A line `evidence of phases this version doesn't know: 4 records (response); only their common fields, hashes and links were checked` means the journal holds records written by a later version, or not by MCPack; `--checkpoints` tells more. It doesn't change the exit code. It names at most 8 phases, sorted, then says how many more there are. A discarded batch that holds such records names them too (in a discarded batch, only checksums and each record's shape are checked).

#### `journal verify --json`

```json
{
  "records": 18224,
  "batches": 2113,
  "seq": { "first": 1, "last": 18224 },
  "evidenceSeq": { "first": 1, "last": 6031 },
  "settings": [
    { "fromSeq": 1, "alg": "sha384", "contentKeyId": "c3", "principalKeyId": "p1", "reason": "first" }
  ],
  "tail": null,
  "damage": null,
  "writers": [
    { "seq": 2, "writer": 3, "generation": 7, "mode": "watch", "enforcement": { "checked": true, "failed": ["ancestor_user", "launcher", "declaration"] } }
  ],
  "unknownPhases": { "records": 0, "phases": [] }
}
```

| Key | Value |
|---|---|
| `records`, `batches` | Counts in the valid batches read |
| `seq`, `evidenceSeq` | `{ first, last }` of the valid batches read; `null` when none is valid |
| `settings` | The hash-setting history: the file's first setting, then each switch from the seq it applies (`reason` is `first`, `restatement` or `switch`) |
| `tail` | `{ offset, bytes, afterSeq }` of an incomplete last batch, or `null` |
| `damage` | `null`, or (for an empty journal beside a `journal.kept`) `kind` `journal_lost` with startup's refusal in `description` and no `discard`, or the first damage: `offset`, `kind`, `batch` (`{ firstSeq, lastSeq, writer }` or `null`), `afterSeq`, `description`, `discardDigest`, and `discard`, the discard list as its digest covers it (`v`, `journal`, `afterSeq`, `truncateAt`, `fileBytes`, and `batches`, each with `offset`, `bytes`, `firstSeq`, `lastSeq`, `writer`, `time`, `payloadCrc`, `calls`, `holds`, `approvals`, `quotaChanges`) |
| `writers` | Every writer record in the valid batches read, in order: `seq`, `writer`, `generation` (or `null`), `mode` and `enforcement` (`{ checked, failed }`, or `null` for a record written before Phase 21) |
| `unknownPhases` | `{ records, phases }`: how many evidence records in the valid batches read have a phase this version doesn't know, and at most 8 of those phases, sorted; `{ "records": 0, "phases": [] }` when there are none |

### `manifest hash` and `manifest check`

```
$ mcpack manifest hash /etc/mcpack/payments/manifest.json
sha384:4b1d0c…e92a
$ mcpack manifest check /etc/mcpack/payments/manifest.json
manifest: sha384:4b1d0c…e92a
deployment: payments-prod, generation 7
evidence profile: facts
tools: 2 (payments: 2)
rulebook: version 1, 1 tool rule, plan approver role "finance-lead"
hooks: roleMapping 2026-12-01, riskEngine rules-1.4
Startup also checks the rulebook against the served tools and the roles, and the pins against the tools served.
```

An invalid manifest exits 3 with the JSON path of the first problem (`mcpack: manifest.deployment.generation must be a positive integer, …`); a missing or unreadable file exits 4.

`check` is structural. Like `hash` and the gate's start, it refuses a pin that no gate can serve: a server ID MCPack keeps, or a [name no tool of a server may have](proxy.md#tool-names). Its rulebook checks are the ones that need neither the tools' input schemas nor the roles: only known keys, `version` 1, every `tools` entry an object for a tool the manifest pins, `planApproverRole` a non-empty string, and the types of `planCaps`, `rollingCaps` and `admission`. **The full validation happens at startup**: each rule against its tool's input schema, every role name against the roles, the pins against the tools actually served, and a version for each code hook. A manifest `check` accepts can still be refused there.

#### `manifest check --json`

```json
{
  "hash": "sha384:4b1d0c77e92a",
  "deployment": { "id": "payments-prod", "generation": 7 },
  "profile": "facts",
  "tools": 2,
  "rulebook": { "version": 1, "rules": 1 },
  "hooks": { "roleMapping": "2026-12-01", "riskEngine": "rules-1.4" }
}
```

`rulebook` is `null` without a rulebook; `hooks` holds the version of each code hook the manifest names.

### `keys init`

```
$ mcpack keys init /etc/mcpack/payments/keys.json
wrote /etc/mcpack/payments/keys.json (mode 600): request r1, requestState s1, content c1, webhook w1, principal p1
```

Writes a new key file in the shape `fileKeyProvider` reads: the five purposes (`request`, `requestState`, `content`, `webhook` and `principal`), each with one active key and no retired ones. The key IDs are `r1`, `s1`, `c1`, `w1` and `p1`, and each key is 32 random bytes as base64url. It prints the file's absolute path and the key IDs, never a key.

- **It never overwrites.** If anything is at the path (a file, a directory or a symbolic link), it refuses with exit 1 and changes nothing. A key file's keys open the deployment's sealed data and verify its evidence, so losing them can't be undone.
- **Mode 600, whatever the umask.** It creates the file exclusively with mode 600 and sets 600 again on the open file, then writes the keys and `fsync`s the file and its directory. The directory must exist (exit 4 otherwise): create it yourself, readable by the gate's user only. If a write fails, the file it created is removed, so you can run it again.
- **POSIX only**, like `fileKeyProvider`: on Windows it refuses with exit 1.
- **Enforce mode takes a key file only from memory,** so not from a path such as this one in `/etc`: see [keys at rest](enforce-mode.md#keys-at-rest).
- **Back the file up** where only the deployment's operators can read it. To rotate a key later, edit the file: move the active key to `retired` and add a new active key with a new ID (see [switching keys](#switching-keys-or-the-hash-method)).

#### `keys init --json`

```json
{
  "file": "/etc/mcpack/payments/keys.json",
  "keyIds": { "request": "r1", "requestState": "s1", "content": "c1", "webhook": "w1", "principal": "p1" }
}
```
