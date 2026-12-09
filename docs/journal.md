# The journal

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

A torn last batch (a crash in the middle of a write) is not damage: the next start copies it to `quarantine/torn-<first seq>-<unix ms>.bin`, cuts it off and records a `gap` record, without asking.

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

Everything recorded after the backup was taken is gone. A checkpoint store that holds a checkpoint after the backup's last seq will still refuse startup, by design: the backup is older than evidence already anchored outside the journal.

### Option 2: accept the listed truncation

```
mcpack journal accept-truncation /var/lib/mcpack/payments --after-seq 2039 --discard-digest sha384:6c0e…
```

Copy both values from the refusal (or from `verify`). The command recomputes the list of batches after `--after-seq` and **refuses (exit 1) unless its digest is the one given**: the digest covers every listed batch, the cut point and the file's length, so a journal that changed since the list was shown (another batch, other bytes) is never truncated on the strength of an old list. Then it:

1. copies every byte after the cut point to `quarantine/accepted-<after seq>-<unix ms>.bin` and `fsync`s it;
2. writes a `gap` evidence record at the cut point (`cause: 'accepted_truncation'`, `lastGoodSeq`, `discardedBytes`, `discarded: { fromSeq, throughSeq }` and `quarantineFile`), `fsync`s it, and only then cuts the file after it. An interruption between the two leaves a journal the next start refuses again (run the new refusal's command), never one that looks clean without its gap record.

The gap record's batch carries writer number 0 and the gate's time (the system clock, never below the journal's highest batch time). Its `policyHash` is the last one recorded before the cut.

**Writer 0 is reserved for offline operator tools.** Every batch the gate writes carries the writer number of the copy that wrote it, and a `writer` record names that copy; copies number themselves from 1. Batches the `mcpack` command writes carry 0, with no `writer` record, so a reader can tell them apart from any copy's.

**When the first batch is damaged** (for example, after a CRLF conversion), the refusal lists `--after-seq 0`, but a truncation there would keep nothing, so `accept-truncation` refuses it (exit 1) and `verify` says so. Restore a backup, or, to start a new history, stop every copy and move the journal directory away.

## The `mcpack` command

`mcpack` is installed with the package, beside `mcpack-approve`. `<dir>` is the deployment's `journal.dir`.

| Command | Copies stopped | Does |
|---|---|---|
| `mcpack journal verify <dir> [--json]` | No | Checks framing, checksums, both hash chains, the hash-setting history and header times; prints the summary, or the first damage with its discard list and both options |
| `mcpack journal restore <dir> --from <backup dir> [--yes]` | Yes | Option 1 above |
| `mcpack journal accept-truncation <dir> --after-seq <n> --discard-digest <digest> [--yes]` | Yes | Option 2 above |
| `mcpack manifest hash <file>` | — | Validates the manifest's structure as the gate reads it and prints its hash, the value for `config.manifest.hash` |
| `mcpack manifest check <file> [--json]` | — | As `hash`, plus the rulebook's checks that need no tool schemas; prints the hash, deployment ID, generation, evidence profile and counts |
| `mcpack --help`, `mcpack --version` | — | — |

Without `--yes`, `restore` and `accept-truncation` ask for "yes" on the terminal; with no terminal (a script, a pipe) they refuse before reading anything.

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | Done, or verified clean |
| 1 | Refused: another copy is running, the discard digest doesn't match, or `--yes` is missing with no terminal to confirm on (also: a declined confirmation, `--after-seq 0`, an `--after-seq` that isn't a verified batch end, nothing after `--after-seq`) |
| 2 | Usage error |
| 3 | Damage, mismatch or invalid input found (`verify`, `restore`'s backup, `manifest hash` and `check`) |
| 4 | I/O or permission error (a missing journal or file included) |

Every line printed is escaped for the terminal: control, BiDi and invisible characters from a journal, a manifest or an argument appear as `\u{…}`. `--json` output is ASCII, other characters written as JSON `\u` escapes. On Node 22, `restore` and `accept-truncation` may print Node's `ExperimentalWarning` for SQLite, which MCPack's locks use; it is harmless.

### `journal verify`

```
$ mcpack journal verify /var/lib/mcpack/payments
journal: 18,224 records in 2,113 batches, seq 1–18224, evidence 1–6031; setting sha384 c3/p1 since seq 1
damage: none
```

After a hash or key switch the setting reads `setting sha384 c2/p1 since seq 1, then sha384 c3/p1 since seq 9001`. An incomplete last batch adds a `tail:` line and still exits 0: while copies run it is a write in progress, and after a crash it is a torn tail the next start repairs. If compaction replaces the journal during the read, the read starts again (at most three times). With damage, the summary is followed by the damage, the discard list batch by batch with its IDs, the digest and both commands, and the exit code is 3.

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
  "damage": null
}
```

| Key | Value |
|---|---|
| `records`, `batches` | Counts in the valid batches read |
| `seq`, `evidenceSeq` | `{ first, last }` of the valid batches read; `null` when none is valid |
| `settings` | The hash-setting history: the file's first setting, then each switch from the seq it applies (`reason` is `first`, `restatement` or `switch`) |
| `tail` | `{ offset, bytes, afterSeq }` of an incomplete last batch, or `null` |
| `damage` | `null`, or the first damage: `offset`, `kind`, `batch` (`{ firstSeq, lastSeq, writer }` or `null`), `afterSeq`, `description`, `discardDigest`, and `discard`, the discard list as its digest covers it (`v`, `journal`, `afterSeq`, `truncateAt`, `fileBytes`, and `batches`, each with `offset`, `bytes`, `firstSeq`, `lastSeq`, `writer`, `time`, `payloadCrc`, `calls`, `holds`, `approvals`, `quotaChanges`) |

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

`check` is structural. Its rulebook checks are the ones that need neither the tools' input schemas nor the roles: only known keys, `version` 1, every `tools` entry an object for a tool the manifest pins, `planApproverRole` a non-empty string, and the types of `planCaps`, `rollingCaps` and `admission`. **The full validation happens at startup**: each rule against its tool's input schema, every role name against the roles, the pins against the tools actually served, and a version for each code hook. A manifest `check` accepts can still be refused there.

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
