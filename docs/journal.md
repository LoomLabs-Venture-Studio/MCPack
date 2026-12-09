# The journal (v2.0)

The journal is a directory on the gate's machine where MCPack keeps everything a decision depends on: plans, quotas and rolling caps, holds and approvals, reservations, and the evidence record of every decision. It is append-only, written in batches that are flushed to the disk (`fsync`) before the gate acts on them, and chained with hashes so a changed or missing record shows.

With a journal:

- **Restarts lose nothing.** A spent quota stays spent and a used approval stays used after a clean restart or a crash (`kill -9`, power loss).
- **Every decision is on disk before it takes effect.** A call's `authorized` record is durable before the tool runs, and a refusal's `denied` record before the refusal is sent (board decision Q2 (a)).
- **The gate's clock never goes backwards**, across restarts too: startup restores the highest time the journal has seen.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). This page describes the journal for one running copy of a deployment. Several copies sharing one journal, the evidence sink, compaction and the `mcpack journal` commands arrive later in this phase.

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

`journal` works the same way in build, wrap and proxy mode.

| Key | Default | Meaning |
|---|---|---|
| `dir` | (required) | Absolute path of the journal directory. |
| `durableWaitTimeoutMs` | 2,000 (100–60,000) | How long a gated call may wait for its records to reach the disk (the write lock, the write and the `fsync`). Past it, the call gets the generic refusal. |
| `fsyncBudgetCeilingMs` | 25 (1–10,000) | Startup warning when 1 ms + 2 × the measured `fsync` p99 is above this. |
| `fsyncProbe` | `'startup'` | `'off'` skips the startup measurement and its warning. |

Not configurable: the 5 s clock tolerance between copies, and (later in this phase) the reserved disk space, the duty timings and the compaction triggers.

## The directory

```
/var/lib/mcpack/payments/          journal.dir (mode 0700)
  journal                           the journal: state and evidence, append-only
  quarantine/                       bytes cut from the journal (a repaired torn tail)
  locks/                            lock files; only MCPack's lock module opens anything here
  duties/                           heartbeat files (later in this phase)
  fsync-probe.tmp                   exists only during the startup fsync measurement
```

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
- tmpfs and ramfs, which are lost at reboot.

overlayfs (a container's writable layer) starts with a warning. macOS isn't checked: don't put the journal on a network filesystem there either.

**Native Windows** is refused: run the server inside WSL. A deployment with a rulebook or a risk engine refuses to start on native Windows even without `journal.dir`, with the same pointer.

## What startup does

In this order, refusing with an `MCPack: …` message at the first problem:

1. checks the filesystem (before anything is created on it);
2. creates or checks the directory and its subdirectories;
3. opens the lock files and takes the shared presence lock, then checks in a child process that the locks hold;
4. measures `fsync` (unless `fsyncProbe: 'off'`);
5. reads the journal from the start, batch by batch, verifying every checksum and both hash chains, and restores the gate's clock to the highest time it holds;
6. repairs a torn last batch (a crash during a write), copying the cut bytes to `quarantine/` and recording a `gap` record; **any other damage refuses startup** and prints both ways to recover;
7. compares this copy's configuration generation and fingerprint with the journal's (below);
8. appends this copy's `writer` record, then serves.

### Configuration generations

The manifest's `deployment.generation` only goes up: raise it with every configuration change. Each start records it with a fingerprint of the configuration (roles, identity, keys, approvers, the manifest hash, …). Against the highest generation in the journal:

| This copy's generation | Startup |
|---|---|
| Higher | Starts. |
| The same, same configuration | Starts. |
| The same, another configuration | Refused: `MCPack: another configuration already runs as generation 7. Raise deployment.generation in the manifest for a configuration change.` |
| Lower | Refused: `MCPack: this copy's configuration generation is 6, but the journal's is 7. A copy with an older configuration can't start; start it with the current manifest.` |

A refused copy appends nothing to the journal.

## When the disk is slow or fails

- **A slow disk:** a call whose records aren't on disk within `durableWaitTimeoutMs` gets the generic refusal (`Refused. (decision dec_…)`) and doesn't run. If its records reach the disk later after all, what it reserved stays charged, marked uncertain, for an operator to release. These refusals count in `metrics().decisions.refusedD9` and `metrics().journal.durableTimeouts`.
- **A write or `fsync` error** puts the journal in the failed state: nothing more is written or acknowledged, gated calls are refused, and `metrics().journal.state` is `'failed'`. `fsync` is never retried, because after a failed `fsync` the data's state is unknown. Restart the gate once the disk is fixed; recovery checks the journal before serving again.

## Messages

| Case | Text |
|---|---|
| Journal missing | `MCPack: config.journal.dir is required in enforce mode when a rulebook or a risk engine is configured: quotas, holds and evidence are kept on disk.` |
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
