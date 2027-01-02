# Evidence: sinks, the buffer and D9 (v2.0)

Every decision MCPack makes leaves an evidence record: each call it allows, holds or refuses, each plan, approval and dead-letter action. The record is written to [the journal](journal.md) and flushed to the disk before the decision takes effect: before the tool runs, and before a refusal is sent. From there, MCPack sends it on to an **evidence sink**: by default, files in the journal directory; or your own sink, such as a log pipeline or an object store.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). This page covers what a record holds, the sink, the buffer, what happens when evidence can't be written (decision D9), and checkpoints, which anchor the journal in a store outside it.

**Which deployments keep evidence.** Every deployment with a journal: one with a rulebook or a risk engine needs one, and a roles-only deployment may opt in by configuring `journal` (see [the journal](journal.md#when-you-need-one)). A roles-only deployment without a journal runs as 1.1 did: it writes no evidence record, and says so once at startup (`MCPack: no journal configured: decisions are not recorded.`).

## What a record holds

Each record is one JSON object. Every record carries the common fields: `v` (0), `seq` (its place in the journal), `ts` (the gate's time, whole milliseconds), `phase`, `decisionId`, `policyHash` (the hash of the rulebook in force), the two chain links `prev` and `evidenceSeq`/`evidencePrev`, and its own `hash`. Then there are two kinds:

- **Caller records**, a decision about someone's request: `authorized` (a call may run), `completed`, `denied`, `held`, `uncertain`, `expired`, `plan` (a `declare_intent`), `approval` and `dead_letter`. They add who asked, as a pseudonym (`principalKey`, keyed with the deployment's `principal` key) and the caller's `role`; the tool (its name, or a keyed hash of a name the gate doesn't serve or one over 128 bytes); the arguments as a keyed hash (`argHash`); the `outcome` (`allow`, `deny` or `hold`) and the rule IDs that fired (`rulesFired`; [the evidence vocabulary](evidence-rules.md) lists them); the plan and hold IDs; and, in wrap and proxy mode, the `upstream` (`wrap`, or the upstream's ID).
- **Gate records**, about the gate itself, with no caller fields: `checkpoint` (the first record, and each hash or key switch or compaction snapshot), `gap` (a repaired torn tail, an accepted truncation), `alarm_gap` (history a checkpoint store can no longer verify, after compaction), `clock` (the clock alarm raised or cleared, or an operator's clock reset) and `start` (a proxy gate's copy started: [who confirmed what](#who-confirmed-what)).

**The evidence profile** (the manifest's `evidence.profile`) decides what a caller record may show in clear. Everything else is a keyed hash, which only the deployment's keys can match against a value:

| Profile | `facts` | `args` |
|---|---|---|
| `minimal` | `null` | none |
| `facts` (the default) | the facts the rulebook declares for the tool, computed by the gate: the target, the measure and its unit, the effect, the cumulative usage, and flags for mixed scripts and non-ASCII text ([their names](evidence-rules.md#fact-names)) | none |
| `raw` | as `facts` | the call's arguments in canonical form, on the records that decide a call (`authorized`, `held`, `denied`) and on `plan` records |

Facts are at most 1 KiB per record: a longer value is replaced by a `TruncatedFact` (`{ truncated: true, hash, bytes }`, the keyed hash of the value and its length), and a target with many elements becomes one `TruncatedFact` of their canonical JSON array, in order. A held call keeps the facts its approver saw, and is refused if they don't fit. Choose `raw` only if your sink may hold arguments.

**Reading records.** Some conventions an auditor needs:

- A check-back (the agent calling with `hold_id`) is a `denied` record with the rule `hold.check_back`, also when it returns the stored result: nothing ran.
- Every `declare_intent` refusal is a `plan` record with outcome `deny`.
- An approval or dead-letter action against a hold the gate doesn't know has `tool: ''`.
- A message the raw-input scan refused is a `denied` record with `tool: null`.
- A call refused because evidence couldn't be written names its cause in `rulesFired` (below).
- Every rule ID and fact name MCPack writes is listed in [the evidence vocabulary](evidence-rules.md). A 2.x release adds new ones, but never renames or removes one: ignore one you don't know.

### What 2.0 added to a call's record

All are optional fields: a reader ignores one it doesn't know ([contracts, §9](contracts.md#91-the-records-public-stable)).

- **`principalKey`** is the caller's pseudonym. One caller has one value until the principal key is changed. A hold gets its new value at the change if its stored request can still be read. If not, its later records carry a keyed hash of the value last stored with it (label `mcpack-replaced-pseudonym-v1`) and the rule [`caller.pseudonym_replaced`](evidence-rules.md#call-call_tool-caller-clock-and-settlement). Follow `holdId` to the hold's first record (`held`, or `plan` for a plan) to see whose call it was. One record is different: a run's `authorized` record is made from the stored request, so it carries the caller's real pseudonym under the new key, without that rule. So one hold can have two values under one key.
- **`argHash`** is a keyed hash of what a call carried. One form for every record of a held call (`held`, `approval`, the run's `authorized`, `completed`, `uncertain`, `expired` and `dead_letter`), so an auditor follows a held call by one value; a direct call's records carry the hash of its canonical arguments, and a plan's records the hash of the `declare_intent` request. Two values compare only when they are of the same form. `null` where the arguments never parsed, for a check-back, and after a switch of the content key for a held call's hash made under the earlier key.
- **`wouldBe` and `cumulativeSkipped`** only in watch mode: what enforce mode would have done, and which cumulative checks were evaluated for the call alone ([watch mode](watch-mode.md#wouldbe-and-cumulativeskipped)).
- **`meta`** on a call's records, under the evidence profile: absent under `minimal`; under `facts`, `received` (the key names), `dropped` (a count), `wouldDrop` (watch only: the names enforce would drop), `hash` (a keyed hash of the forwarded part) and `truncated`; under `raw`, also `values` and `redacted` (each at most 768 bytes). The rules are in [watch mode](watch-mode.md#_meta-in-watch). In enforce mode `dropped` counts what the gate dropped, and the upstream received only what passed.
- **`toolError: true`** on a `completed` record when the tool's own result had `isError: true`: never set for a result MCPack made itself (a timeout, a lost connection, a refusal). Provisional until the rest of Phase 21 settles what `completed` carries.
- **`cut`** names what a record that didn't fit its 16,384 bytes lost, sorted (`args`, `meta`, `rulesFired`, `scores`); an open set. The record's own fields, `facts`, `toolError`, the deciding rule and `meta.dropped`, `meta.hash` and `meta.truncated` are never cut.
- **`destination`** is on every sink and checkpoint store: where its records go (a bucket and prefix, a URL without credentials, a directory), 1 to 512 bytes, never a credential. It is part of the deployment's fingerprint, so two copies writing to different places are refused as different configurations ([the journal](journal.md#configuration-generations)). `fileEvidenceSink` gives its directory.

**Don't rotate, move or replace evidence files by hand while MCPack runs.** The file sink opens a newest file again when it finds it replaced under its name at its next write, but other changes by hand aren't promised to be noticed. Compaction and the sink's own checkpoint file are MCPack's to manage. In every mode the file sink holds its directory and files to the key file's rules (not a link, the right type, owned by the user running MCPack, no group or other access); one that fails refuses startup with `MCPack: the evidence file sink's <directory|file> <path> <reason>; see docs/evidence.md.` (the reasons are `is a symlink`, `is not a directory`, `is not a regular file`, `is readable or writable by group or others (mode <octal>)` and `is not owned by the user running MCPack`).

The record union is exported as the type `EvidenceRecord` (with `CallerEvidenceRecord` and `GateEvidenceRecord`). Stored records are `EvidenceWireRecord`s: one of these, or a record of a phase this version doesn't know. `isKnownEvidenceRecord(record)` tells them apart, for a record that a sink received or that `verifyEvidenceChain` accepted.

### Who confirmed what

A tool server that MCPack starts itself runs as the gate's own user: it could read every key and credential, approve calls and change the record. In enforce mode the operator confirms that they trust it that much ([`stdioServersTrustedAsGate`](enforce-mode.md#what-the-check-proves-and-what-it-doesnt)). Each start of a proxy copy with a journal puts that on the record:

```json
{ "phase": "start", "decisionId": "wr_…", "ts": 1798624800000, "policyHash": "sha384:…",
  "start": {
    "mode": "enforce",
    "generation": 7,
    "stdioServers": ["files"],
    "declaration": ["agentCannotBecomeGateUser", "approvalsFromElsewhere", "noAgentRunsAsGateUser", "noSecretReadableFromDisk", "startedOnlyThroughLauncher", "stdioServersTrustedAsGate", "toolsCannotActAsGateUser"]
  } }
```

(The chain fields are left out here.) To read it:

- **For which servers:** `stdioServers`, by ID: those this copy started as the gate's own user. `[]` means it started none; remote servers aren't listed.
- **Was it confirmed:** yes if `declaration` holds `stdioServersTrustedAsGate`. In watch mode `declaration` is always `[]`: the servers ran, and nobody confirmed them.
- **From when, and until when:** from `ts` until the deployment's next `start` record. Copies that run side by side each write one; they agree unless a newer configuration generation is taking over. A deployment that leaves proxy mode writes no further `start` record, so the last one still names its servers.
- **Who:** whoever controls the gate's configuration. The record names no person. `generation` says which configuration it was, and `decisionId` is the `writerId` of that copy's `writer` record in the journal.

All `start` records of a file sink, one line each:

```sh
jq -c 'select(.phase == "start") | {ts, start}' <evidence directory>/evidence-*
```

What it can't tell you: a start that was refused before the journal opened leaves no record, though its tool server may have run for a moment. A start whose flush failed is refused too, though its record may be in the file, and its server ran. And a hostile server that runs as the gate's user can change the journal; it can't change what a sink or a checkpoint store elsewhere already has. Build and wrap mode start no server and write no `start` record.

### Order of records

Read records in `evidenceSeq` order: it is the order in which the gate decided things. Don't sort by `ts`: after an operator's clock reset it can go down from one record to the next. The orders below are relative: other decisions' records can come between the records of one call.

- **A direct call:** `authorized`, then `completed` (or `uncertain` when its outcome is unknown). Or a single `denied`. Or `held`, then one `denied` record with the rule `hold.check_back` for each check-back that came before the hold was decided.
- **A held call run on approval:** the `approval` record that starts the run, then the run's `authorized` record, written in the same batch, then `completed` or `uncertain`. When a hold accepts several approver roles, the `approval` just before `authorized` is the decision that started the run; a refused attempt is an earlier record of its own.
- **A dead letter run again:** the operator's `dead_letter` record (rule `dead_letter.redispatched`), then the new run's `authorized`, then `completed` or `uncertain`.
- **A tool error after the run was marked uncertain.** A run whose handler timed out, or whose copy was found dead, is a dead letter. If the tool then answers with an error, late or on time, the gate adds one `uncertain` record with the rule `hold.after_uncertain` (and `hold.earlier_execution` when the operator has run it again since). The execution's `errorClass` becomes `tool_error`, and the error is kept for the operator if it is the hold's latest execution and its dead letter hasn't expired. Nothing else changes: no second `hold.uncertain` event, and the dead letter's retention doesn't start again. Each execution raises at most one `hold.uncertain` event. In wrap and proxy mode the handler timeout cancels the request upstream, so no answer comes after it: the execution stays `uncertain` with `handler_timeout`. A build-mode handler that throws the gate's own abort reason (`ctx.signal.reason`, as `ctx.signal.throwIfAborted()` does) gives no answer either; any other error it throws is a tool error.
- **A result after an operator settled the run.** Late or on time, it adds one `completed` record with the rule `hold.after_settled_done` or `hold.after_settled_not_done`, and nothing else: the hold, the execution and what was charged stay as the operator settled them. The one exception is a success after "not done", which contradicts the settlement: the execution becomes `completed` (and the hold too, its result kept for the agent's check-back, when it is the latest execution), the call is charged again, a `hold.completed` event is raised, and the record carries `settlement.contradicted` instead.
- **Fields you don't know:** ignore them. Later 2.0 phases add optional fields, first `toolError: true` on `completed` records.
- **A `phase` you don't know:** a later 2.x release may add one, written as 1 to 32 characters of `a`-`z` and `_`. Such a record has the common fields and its place in both chains; ignore the rest of it. MCPack does the same: it keeps the record as it is, sends it to the sink and acts on nothing in it. A phase written any other way is refused as malformed.

## How evidence travels

1. **The journal.** A decision's record is part of the same batch as the state it changes, so the record and the decision reach the disk together. Each evidence record carries two chains: `prev` links it to the journal record before it, and `evidenceSeq` and `evidencePrev` link it to the evidence record before it, so a sink can check what it holds on its own.
2. **The drain.** A background task reads the evidence the sink hasn't acknowledged yet, in the journal's order, and sends it in batches of at most 1 MiB. It sends only records it knows to be on disk in the journal, so that a power cut never leaves the sink ahead of it ([how it knows](journal.md#how-copies-share-the-journal)). It runs off the calls' path: a slow or failed sink never delays a call.
3. **The acknowledgement.** The sink answers with the highest `evidenceSeq` it now holds. The drain records that position in the journal; the records up to it have left the buffer.

After a crash or a restart, the drain starts again from the recorded position. If the crash came between the sink's write and the recorded position, the sink gets some records a second time, and skips them.

## Configuration

```ts
const server = await createMCPackServer({
  name: 'payments', version: '1.0.0', tools,
  keys, manifest,
  journal: { dir: '/var/lib/mcpack/payments' },
  evidence: {
    sink: fileEvidenceSink({ dir: '/var/log/mcpack/payments-evidence' }),
    bufferLimitBytes: 1024 * 1024 * 1024,   // 1 GiB
  },
});
```

`evidence` needs `journal`. Without `evidence`, a deployment with a journal uses the defaults and the file sink under `<journal.dir>/evidence`.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `sink` | `fileEvidenceSink({ dir: '<journal.dir>/evidence' })` | an `EvidenceSink` | Where evidence goes |
| `bufferLimitBytes` | 268,435,456 (256 MiB) | 16 MiB – 64 GiB | The most evidence the journal keeps for a sink that hasn't acknowledged it (D9, below) |
| `checkpointIntervalMs` | 5,000 | 1,000 – 600,000 | At most how often the drain appends a checkpoint after acknowledged evidence ([checkpoints](#checkpoints-and-tamper-evidence)) |
| `sinkTimeoutMs` | 10,000 | 100 – 600,000 | A sink call (a write, or the drain's checkpoint append or read) taking longer than this counts as a failure and is retried. At startup, the checkpoint store gets 10 s per call |
| `enableCheckpointsAtSeq` | none | the journal's last seq | The one-time confirmation that checkpoints are being enabled for an existing journal ([below](#enabling-checkpoints-for-an-existing-journal)); remove it once the gate has started |

Not configurable: the reserves (below), the drain's batch size (1 MiB) and its retry backoff (100 ms doubling to 5 s).

## The file sink

```ts
import { fileEvidenceSink } from '@llvs/mcpack';
fileEvidenceSink({ dir: '/var/log/mcpack/payments-evidence', maxFileBytes: 64 * 1024 * 1024 });
```

- **Files.** One evidence record per line, as JSON, in `evidence-<first evidenceSeq, 16 digits>.jsonl`, for example `evidence-0000000000000001.jsonl`. A file is closed before the next line would take it past `maxFileBytes` (default 64 MiB), and the next one starts; a single record never spans two files.
- **Durable before acknowledged.** The sink writes a batch's lines and `fsync`s the file (and the directory, the first time it writes to a file) before it acknowledges anything. If the newest file is moved or replaced while a batch is written, nothing of the batch is acknowledged, and it is sent again. With several files in a batch, that holds for each file until the next one is there.
- **Replays.** A record the sink already holds is skipped. The number alone doesn't decide that: the sink finds each record of the batch at or below its highest `evidenceSeq` in its files and compares the `hash`, and the first record after them must name the last one held as the one before it (`evidencePrev`). If its files hold another record, or it can't find one, it stores and acknowledges nothing of the batch and says so on stderr. Another record means that the journal's evidence went back and its new records reuse old numbers ([Accepting the loss](#accepting-the-loss)). What a crash left after the last whole line (written, never acknowledged; lost blocks can read as zeros) is removed the next time the sink opens.
- **After a failed `fsync`,** the system may have dropped the data and report success the next time, and on ext4 even the same bytes written again in the same place are lost in a power cut. So the sink never relies on lines that such a failure may have hit:
  - **A batch that fails is taken back.** The sink cuts its lines off the file again, removes the files the batch started, and flushes that. The batch is sent again and written as new. If this fails too, the sink does it before anything else at the next try. It removes and cuts only what that batch wrote: a file that somebody else wrote to, replaced or put there stays. When the copy gives the drain duty up or shuts down, the sink leaves what is still there as it is, for the files may be another copy's from then on; the next copy to send goes on as after a crash (below).
  - **A batch sent again whose lines are in a file of an earlier process** (which may have ended before its `fsync`, or because it failed) is acknowledged only from a copy: the sink copies the newest file to `copy-<12 hex digits>.tmp` beside it, checks and flushes the copy, and renames it over the file. That happens at most once for each file the sink opens, needs free space for the file once more, and took about 45 ms for 64 MiB on one laptop's SSD. A copy that takes longer than `sinkTimeoutMs` goes on at the next try. If the file was changed since the copy was begun, the copy is dropped and made again. The lines stay the same, but it is a new file: a tool that follows the newest file by its inode sees another one. A copy that a crash left is removed the next time the sink opens; no reader takes it for evidence.
- **The directory** is created with mode 0700, and the files with mode 0600.
- **Retention is yours.** Move or delete old files as your retention rules say, but keep the two newest files in place: the sink appends to the newest or puts a copy in its place, and a batch sent again after a crash can start in the one before it. A batch that doesn't continue what the sink holds (because files were removed by hand) starts a new file, so the break shows. The sink needs an older file again only when a batch sent again reaches into it, as a restored or cut journal can cause. If that file is gone, the sink can't tell a replay from a new record: it stores and acknowledges nothing, and says so on stderr, also when it holds the rest of the batch. Put the file back until the sink has caught up; no restart is needed. It is the file with the highest number in its name that isn't above the number in the message; if more are missing, the next message names the next number. If you no longer have it, follow [Accepting the loss](#accepting-the-loss).
- **Checkpoints.** The sink keeps `checkpoints.jsonl` in the same directory as its checkpoint store, with `location: 'local'` ([format](#checkpointsjsonl)). A local store is not tamper evidence: whoever can rewrite the journal can rewrite it too. Tamper evidence needs a store the operator can't rewrite, off the machine. It still catches mistakes, such as an older journal put back in place. **Don't delete or edit it**, and keep it with the journal when you back up and restore; it grows by one line (about 600 bytes) at most every `checkpointIntervalMs` while calls are made: up to about 10 MB a day under continuous load at the default 5 s. 2.0 doesn't rotate it. What another process wrote to it is flushed before the first answer from it, and a whole line is never cut off again: any copy may have read it already. Only what follows the last whole line, a write that failed or stopped partway, is cut, by the next append.
  - **After a flush (`fsync`) of this file that failed,** its last lines may not be on disk, and nothing can tell. So that copy adds no more checkpoints until it is restarted, and says so once on stderr (the table under [Messages](#messages)); every further try counts in `metrics().evidence.checkpointFailures`. Calls and evidence go on, and the lines in the file still count: every copy, this one too, goes on from the last one. Until the restart, unless another copy takes the drain duty and adds them, new records have no checkpoint, and compaction's `journal.kept` waits for one until its deadline; then an `alarm_gap` record takes its place. Restart the copy once the disk is well.
  - **One case stays open:** a power cut can still take a line whose flush failed, and those after it, though a copy or a new start has gone on from it: the system reports such a failure once, and a later flush succeeds. The next start may then refuse the file.

To check what a sink holds, read its records in order and pass them to `verifyEvidenceChain`. For the file sink, `readFileSinkRecords` reads them:

```ts
import { readFileSinkRecords, verifyEvidenceChain } from '@llvs/mcpack';
const records = await readFileSinkRecords('/var/log/mcpack/payments-evidence');
const result = verifyEvidenceChain(records, { setting: { alg: 'sha384', contentKeyId: 'c3', principalKeyId: 'p1' } });
// { ok: true, records, last, setting } or { ok: false, index, evidenceSeq, problem, message }
```

It checks that `evidenceSeq` is contiguous, that each `evidencePrev` is the previous record's `hash`, and recomputes each `hash`. Deleting, reordering or editing a record shows. For a file that doesn't start at `evidenceSeq` 1, pass the record before it as `after: { evidenceSeq, hash }`.

**`readFileSinkRecords(dir, { afterEvidenceSeq? })`** reads every `evidence-<16 digits>.jsonl` in `dir`, in name order (which is `evidenceSeq` order), one record per line, as written. Other files, `checkpoints.jsonl` among them, are left alone.

- **It returns the records unchecked** (`unknown[]`): `verifyEvidenceChain` checks their shape and their chain.
- **A torn last line is dropped.** The newest file's final line, when it has no line end, is a write the sink never acknowledged (the sink cuts it itself when it next opens). Read while the sink writes, a write in progress looks the same and is dropped too.
- **Any other line that isn't a JSON object rejects**, naming the file and the line number, never the line's contents. That includes an empty line, bytes that aren't UTF-8, and an older file's last line cut short.
- **A missing directory rejects**; a directory without evidence files gives `[]`.
- **`afterEvidenceSeq`** (a whole number from 0) leaves out records whose `evidenceSeq` is a number at or below it. A record without a numeric `evidenceSeq` is kept, so `verifyEvidenceChain` reports it. To verify what it returns, pass `verifyEvidenceChain` the record whose `evidenceSeq` is `afterEvidenceSeq` as `after: { evidenceSeq, hash }`.
- **It reads the whole directory into memory**: up to `maxFileBytes` (64 MiB by default) per file, for every file in the directory. For a large history, move old files aside (your retention) or read a copy of the newest ones.

### Several copies

With several copies of a deployment on one machine, one copy sends evidence at a time: the one holding the **drain duty**, a single duty of the deployment like the [approver listener](approvals.md#several-copies). Every copy still measures the buffer, so D9 decides the same in each.

- **The file sink and `checkpoints.jsonl` take one writer.** The copy holding the drain duty writes them only while it also holds the duty's lock. A sink configured as `config.evidence.sink = fileEvidenceSink({ dir })` gets the same protection as the default one: only the drain duty's holder writes it, and only while it holds the duty's lock. It reads its files again before it starts sending, so a copy that regains the drain duty never writes a line another copy already wrote.
- **Other sinks and remote checkpoint stores** are written by whichever copy holds the duty, since a sink's skipping by `evidenceSeq` and a store's compare-and-append keep them right. A custom sink must be idempotent by `evidenceSeq`: during a takeover's short overlap, a batch can be sent twice.
- **A copy that has lost the drain duty but hasn't noticed yet** no longer appends to a remote checkpoint store, and no longer adopts or anchors a position another copy recorded: before each such step it reads the duty's epoch fresh from the journal. A local checkpoint store (`checkpoints.jsonl`) is still guarded by the drain duty's lock.
- **Startup's checkpoint extend** runs under the drain duty's lock, and the copy keeps that duty's heartbeat while it does, every second. A slow checkpoint store at startup no longer lets another copy take the drain duty over.
- **A stopped copy holding the drain duty delays the local file sink until it is gone.** If that copy is stopped (`SIGSTOP`, a debugger, a frozen container) without exiting, another copy takes the duty over about 15 to 16 seconds after its last beat (see [single duties](journal.md#single-duties)), but the stopped copy still holds the duty's lock. Until it resumes or dies, no copy writes the file sink or `checkpoints.jsonl`. Evidence stays in the journal and the buffer grows meanwhile: calls go on until the buffer reaches its limit, and then [D9](#the-buffer-and-when-evidence-cant-be-written-d9) refuses them. When the stopped copy resumes, it gives the duty up within 5 seconds; when it dies, its lock frees at once.
- **After the last copy stops, the sink can be a few records behind the journal.** The copy holding the drain duty picks up the evidence other copies wrote at its next try (every 5 seconds when it is idle). A copy that stops cleanly sends a final drain up to the journal's head when it starts it, other copies' records included ([Stopping a copy](journal.md#stopping-a-copy)), but not what is written after that or what its bound leaves unsent. Those records are durable in the journal, and the sink gets them when a copy runs again. To check a sink against the journal, compare while a copy runs.

## Writing a sink

```ts
interface EvidenceSink {
  readonly name: string;
  write(batch: readonly EvidenceWireRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  readonly checkpoints?: CheckpointStore;
  close(): Promise<void>;
}
```

- `write` gets at most 1 MiB of records, in `evidenceSeq` order, starting right after the last position the drain recorded. Store them durably, then resolve with `ackedThroughSeq`: **the highest `evidenceSeq` you hold**, not a journal `seq`.
- **Be idempotent by `evidenceSeq`.** After a crash, or during a takeover's short overlap between two copies, you may get records you already hold. Skip them and acknowledge as usual. Check that you hold each of them, by `hash`, before you skip them: after an accepted truncation or a restored backup, the journal's new records reuse numbers you hold, and a sink that skips by number alone acknowledges them without storing them. The conformance suite finds such a sink (check I6). Reject the batch instead, as the file sink does ([Accepting the loss](#accepting-the-loss)). Never acknowledge a number you don't hold, a gap below your highest one included.
- A `write` that throws, rejects, takes longer than `sinkTimeoutMs` (the `signal` is aborted then) or acknowledges nothing new counts as a failure, and the same records are sent again later. An acknowledgement lower than an earlier one is ignored; one past the batch's last record counts as that record.
- `close` is called when the server shuts down.
- **`checkpoints`**, optional, is a `CheckpointStore`; give one only if your store follows its rules (next section).
- **Store every record as given,** with the fields and the `phase` you don't know. Call `isKnownEvidenceRecord` before you read more than the common fields, and don't filter with it: the records left out are lost, though acknowledged.
- The records are the evidence record union of the format (`EvidenceRecord`: caller records and gate records), and, once a later version shares the journal, records of its phases. Under the `facts` profile (the default), a caller record carries the rulebook's declared facts in clear; under `raw`, the call's arguments too. Send them only where that is acceptable.

## Checkpoints and tamper evidence

A **checkpoint** anchors both chains of the journal in a store outside it: the journal's record at `seq` and its hash (`head`), the evidence record at `evidenceSeq` and its hash (`evidenceHead`), the policy hash, and the hash setting for the records after `seq`. The store keeps one chain of checkpoints per deployment, each naming the one before it by digest (`prev`).

```ts
interface Checkpoint {
  readonly v: 0;
  readonly deployment: string;   // the manifest's deployment.id
  readonly seq: number; readonly head: Digest;
  readonly evidenceSeq: number; readonly evidenceHead: Digest;
  readonly policyHash: Digest;
  readonly setting: HashSetting; // { alg, contentKeyId, principalKeyId } for the records after seq
  readonly ts: number;
  readonly prev: Digest | null;  // the previous checkpoint's digest; null on the deployment's first
}

interface CheckpointStore {
  readonly location: 'local' | 'remote';
  append(cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }>;
  latest(signal: AbortSignal): Promise<Checkpoint | null>;
}
```

**A store's rules.** `latest` answers the latest checkpoint it acknowledged for this deployment, or `null`; nothing for another deployment. `append` is a **compare-and-append**: it accepts `cp` only if `cp.prev` is the digest of its latest (null when it has none), `cp.seq` is greater than the latest's and `cp.evidenceSeq` no smaller; a `cp` equal to its latest is acknowledged again; anything else answers `conflict` and changes nothing. Resolving `ok: true` is the acknowledgement. A checkpoint's digest is `<alg>:<lowercase hex>` of the RFC 8785 canonical JSON of the checkpoint, with the method its own `setting.alg` names. A store that can only append blindly doesn't count. `location: 'remote'` says the store is off this machine.

### When checkpoints are appended

- **At startup**, after the comparison below: every `checkpoint` record of the journal after the store's latest (the deployment's first record; later, a hash or key switch, or a compaction's restatement), each extending the one before.
- **While serving**, by the drain: after the sink acknowledged evidence, a checkpoint naming the last acknowledged evidence record, at most once every `checkpointIntervalMs` (5 s by default). The sink holds the record a routine checkpoint names.
- **At a clean shutdown** (`handle.destroy()`), after the final drain: at most one more attempt, for what was acknowledged since, only while the shutdown's bound has time left, and not retried after a conflict (see [Stopping a copy](journal.md#stopping-a-copy)).

None of this is on a call's path. A failed or conflicting append is retried at the next interval and counted in `metrics().evidence.checkpointFailures`. If a conflict shows the store holding a checkpoint this journal doesn't match (another process wrote for this deployment, or the journal was changed), the copy stops appending checkpoints and logs it once on stderr; the next start refuses.

### The startup check

When the sink keeps checkpoints, every start, in watch mode as in enforce mode, before anything is served or sent:

1. **Read** the store's latest checkpoint, within 10 seconds (each startup append gets 10 seconds too). A read that fails or times out, or that answers something that isn't a checkpoint for this deployment, **refuses startup**: falling back would let anyone who can block the store silence it.
2. **Compare** it with the journal, after the journal's own recovery and before this copy writes anything. Startup **refuses** if the journal ends before the checkpoint's `seq`, or its evidence chain before its `evidenceSeq` (an acknowledged tail was lost, or an older journal was put back); if the record at `seq`, or the evidence record at `evidenceSeq`, has another hash (the journal was rewritten, even to the same length); or if the hash setting after `seq` differs. A refused journal is left as it was.
3. **Extend**: only then are the journal's unacknowledged checkpoint records appended. If the store moved on in the meantime (a conflict), the copy reads it again, compares the whole journal with the new latest, and goes on from there; after three conflicts it refuses.

**What it can't see.** Records after the latest acknowledged checkpoint aren't anchored yet: a rewrite of that tail goes unnoticed until a checkpoint covers it, at most `checkpointIntervalMs` plus the sink's delay. And it is **tamper evidence only with a store the operator can't rewrite**, off the machine. The file sink's local `checkpoints.jsonl` is no alarm: whoever can rewrite the journal can rewrite it too. Even a remote store detects a rollback or rewrite after the fact; it doesn't stop an agent that can act as the gate's OS user, which is why enforce mode needs a separate OS user for the gate (a later phase).

### Enabling checkpoints for an existing journal

A store **you configured** (`evidence.sink.checkpoints`) that holds no checkpoint for a journal that has records refuses startup: the store was reset, or it is configured for another deployment.

```
MCPack: the checkpoint store has no checkpoint for the deployment "payments", but the journal already holds records up to seq 1342: the store was reset, or it names another deployment. If checkpoints are being enabled for this existing journal, confirm it once with config.evidence.enableCheckpointsAtSeq = 1342, start, then remove it.
```

If you are enabling checkpoints for this journal, set `evidence.enableCheckpointsAtSeq` to the seq the refusal prints, start once, then remove it. The gate records the confirmation in the journal (the state record `mcpack/checkpoints-enabled`, with that seq) and anchors the journal as it is. The value names the journal's last seq, so one left in the configuration confirms nothing later: a store emptied again later refuses again, with the new seq. (If that first start fails after it wrote its records, the journal's last seq has moved; the next refusal prints the new one.)

If another copy of the deployment holds the drain duty when this one starts, this copy records the confirmation once it takes the drain duty over; until then the drain's holder anchors the journal as usual. If the record can't be written then (for example because another copy's compaction made the duty's fence stale), the gate logs this, once each time the copy takes the duty, and tries again before each batch the drain sends while the copy holds the duty:

```
MCPack: the record of config.evidence.enableCheckpointsAtSeq = 1342 (mcpack/checkpoints-enabled) couldn't be written yet (another write kept conflicting); this copy tries again before its drain's next send, and whenever it takes the drain duty. Checkpoints are anchored meanwhile.
```

The file sink's own local store, used when no sink is configured, isn't declared and is no alarm: when it is empty, the gate starts anchoring the journal as it is, without a confirmation.

### Recovering from a refusal

- **Behind the store** (`the journal ends at seq …, but the checkpoint store's latest checkpoint is seq …`): restore a backup of the journal taken after that seq (`mcpack journal restore`, see [the journal](journal.md#recovering-a-damaged-journal)). With the file sink's local store, restoring the whole journal directory from one backup restores `checkpoints.jsonl` with it.
- **Rewritten, or a different setting**: restore a backup taken after the checkpoint's seq. `mcpack journal verify <dir> --checkpoints <file>` shows the first checkpoint the journal diverges from.
- **Going on without the lost records** (the refusal's second path): follow [Accepting the loss](#accepting-the-loss). The refusal names `evidence/checkpoints.jsonl` alone; move the whole `evidence` directory aside. `mcpack journal accept-truncation` doesn't apply to a journal that isn't damaged: it only cuts a damaged one.
- **After a damaged compaction snapshot.** When you have accepted a truncation of a [damaged compaction snapshot](journal.md#when-the-compaction-snapshot-is-damaged), the next start is refused here too, with either of two messages: the journal ends before the store's latest checkpoint, or that checkpoint is before the journal's first record and `journal.kept` doesn't reproduce the snapshot. Accept the loss as below.

### Accepting the loss

Follow this when the journal goes on without records the sink already has: after an [accepted truncation](journal.md#option-2-accept-the-listed-truncation), after restoring a backup older than the sink's last record, or when a new journal is given an old sink directory. The journal then gives its new records the `evidenceSeq` numbers of the lost ones. The sink's files and checkpoints belong to the lost history, so they can't take the new one: a start is refused while the journal is behind the checkpoints, and the file sink refuses the new records. Move both aside, together. For the default file sink:

1. **Stop every copy** of the deployment.
2. **Repair the journal**, if it is damaged: accept the truncation, or restore the backup.
3. **Move the whole evidence directory aside, and keep it.** Do it as the user the gate runs as:

   ```
   mv /var/lib/mcpack/payments/evidence /var/lib/mcpack/payments/evidence.before-2026-12-28
   ```

   It holds the old evidence files and `checkpoints.jsonl`. Moving only `checkpoints.jsonl` isn't enough: the gate starts, and then the sink refuses the new records. If that happened, stop every copy and move the directory now; nothing is lost, the evidence is still in the journal.

   Leave `journal.kept` in the journal directory, if there is one: it can hold evidence that was never sent.
4. **Start the gate.** It makes a new `evidence/`, anchors the journal as it is in a new `checkpoints.jsonl`, and sends the evidence after the last position the journal holds, with the truncation's `gap` record. What is only in `journal.kept` is sent first, from that file.

**A `fileEvidenceSink` you configured:** move its directory aside in the same way and leave `dir` in the configuration as it is (another `dir` is another configuration, which needs a higher `deployment.generation`). The next start is refused once more, because a store you configured is now empty: the refusal prints the seq to give in `enableCheckpointsAtSeq`, [as above](#enabling-checkpoints-for-an-existing-journal). **Another sink:** give it an empty place for its records and, if it keeps checkpoints, an empty store, as its operator allows; then confirm with `enableCheckpointsAtSeq`.

**What you have afterwards.** The new directory's first file is named for the first record in it, say 15. The new files pass `verifyEvidenceChain` from that record on. The old directory has everything the sink got before, the lost records included. Its records below 15 and the new files are one unbroken chain, which you can check:

```ts
const setting = { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } as const; // in force at the first new record
const old = (await readFileSinkRecords('/var/lib/mcpack/payments/evidence.before-2026-12-28')) as EvidenceRecord[];
const now = (await readFileSinkRecords('/var/lib/mcpack/payments/evidence')) as EvidenceRecord[];
const before = old.find((record) => record.evidenceSeq === now[0].evidenceSeq - 1);
verifyEvidenceChain(now, { setting, ...(before && { after: { evidenceSeq: before.evidenceSeq, hash: before.hash } }) });
```

From 15 on, the old files hold the lost history. A few of those numbers can be in both directories with the same record: the drain sent them again.

**When the truncation cut a compaction snapshot,** the journal may no longer say what the sink acknowledged.

- **With its `journal.kept` in place,** the gate takes the sink's last recorded position from that file and sends everything after it. The file goes once the new directory has all of it ([more](journal.md#a-kept-file-whose-evidence-may-not-be-sent)).
- **Without that file, or with a damaged one,** the gate names the numbers it can't send (`evidenceSeq 1 to 61 won't be sent: …`, [more](journal.md#evidence-that-cant-be-sent)) and sends the rest. Check that the old directory has the numbers it names. What it lacks was in the journal that the compaction replaced: look for it in a copy of `journal.kept` or in a backup.

### `checkpoints.jsonl`

The file sink's local store, and the file `mcpack journal verify --checkpoints` reads:

- UTF-8, one checkpoint per line as its RFC 8785 canonical JSON, each line ended by `\n`, in the order they were appended. Blank lines are skipped.
- The first line's `prev` is `null`; each later line's is the digest of the line before. `seq` rises and `evidenceSeq` never falls, all for one deployment.
- A last line without its `\n` is an append that never completed, so was never acknowledged: it is ignored, and the next append cuts it.
- A last line of a later checkpoint version (a whole-number `v` from 1, as a newer MCPack might write) is handed to startup as it is, and startup refuses, naming the version. The store appends nothing after such a line.

```
$ mcpack journal verify /var/lib/mcpack/payments --checkpoints /var/lib/mcpack/payments/evidence/checkpoints.jsonl
journal: 18,224 records in 2,113 batches, seq 1–18224, evidence 1–6031; setting sha384 c3/p1 since seq 1
damage: none
checkpoints: 1,204 checkpoints in /var/lib/mcpack/payments/evidence/checkpoints.jsonl, seq 1–18224; the journal matches every one
```

The file is read first, line by line, then the journal; each checkpoint is compared with the journal as the startup check compares the latest. On a divergence, a `divergence:` line names the file's line, the checkpoint's seq and what differs (`the record at seq 1342 has the hash sha384:…, but the checkpoint names sha384:…`), and the exit code is 3. A line that isn't a checkpoint, or doesn't extend the line before, exits 3 with its line number; a missing file exits 4. Checkpoints before the journal's first record (after compaction) are counted, not compared.

With `--json`, the output gains a `checkpoints` key (only with the flag):

```json
{
  "checkpoints": {
    "file": "/var/lib/mcpack/payments/evidence/checkpoints.jsonl",
    "count": 1204,
    "seq": { "first": 1, "last": 18224 },
    "notCompared": 0,
    "tornLine": false,
    "divergence": null
  }
}
```

`divergence` is `null`, or `{ line, kind, seq, evidenceSeq, expected, found, description }`, where `kind` is `behind`, `evidence_behind`, `head`, `evidence_head` or `setting`, `expected` is what the checkpoint names (a seq, an evidenceSeq, a hash or a setting) and `found` what the journal has there.

## The buffer, and when evidence can't be written (D9)

The **buffer** is the evidence in the journal the sink hasn't acknowledged, counted in bytes: each record's JSON, as the file sink writes it. While the sink is down, decisions go on and the buffer grows. `metrics().evidence.bufferBytes` shows it.

MCPack keeps two reserves, so that refusals can still be recorded when the buffer or the disk runs out:

- when the buffer is within **1 MiB** of `bufferLimitBytes`;
- when the journal's filesystem has under **64 MiB** free (read at most once a second);
- and when the journal has **failed** (a write or `fsync` to it failed),

MCPack stops writing records that **start** something: a call allowed to run (`authorized`), a call held for approval (`held`), and a plan, approval or dead-letter action that allows or holds. Everything else still goes in: refusals, what calls already running leave behind (`completed`, `uncertain`), gate records such as `gap`, and the drain's own position. Nothing the journal accepted is ever dropped: the buffer is the journal itself, and the sink gets every record once it is back.

**In enforce mode**, while that lasts:

- A call that would run or be held gets the generic refusal, `Refused. (decision dec_…)`, and doesn't run. Its own `denied` record names the cause in `rulesFired`: `evidence.buffer_full`, `journal.disk_low` or `journal.failed` (see [the evidence vocabulary](evidence-rules.md#evidence-and-journal-when-evidence-cant-be-written)). A failed journal takes no more writes, so a `journal.failed` record is lost; the log line and `refusedD9` below still count the refusal. The caller sees nothing about storage.
- Calls refused for other reasons are refused and recorded as before.
- The approver API answers decisions and dead-letter actions with `503 {"error":"journal_unavailable"}`, before it reads or writes anything; the hold stays pending, and the decision can be made again later. One case differs: a decision that was being written when the disk or the write lock held it up past `durableWaitTimeoutMs` gets the same answer, and may still be recorded afterwards. So look at the hold before you decide again ([after a 503](approvals.md#after-a-503-journal_unavailable)). In process, `handle.approvals` answers `{ ok: false, reason: 'journal_unavailable' }`, and so does the approver client (`createApproverClient`) for that 503. An approval connector (`runApprovalConnector`) treats it as retryable, as it does `clock_unavailable`: the webhook delivery fails, and the sender's retry presents the hold again. Reading holds still works.
- The server logs one line per minute per cause, on stderr:

  ```
  MCPack: evidence can't be written (buffer at its limit); gated calls are refused.
  ```

  The cause is `buffer at its limit`, `disk nearly full`, `journal failed`, or `disk too slow` (a call whose records didn't reach the disk within `journal.durableWaitTimeoutMs`; see [the journal](journal.md)).
- `metrics().decisions.refusedD9` counts these refusals, and `metrics().evidence.atLimit` is true.

It ends by itself when the sink acknowledges enough or the disk has room again. A **failed journal** doesn't recover: the copy refuses every gated call until it is restarted, and the restart repairs the journal's last, torn batch (see [the journal](journal.md#when-the-disk-is-slow-or-fails)). Nothing that wasn't written is counted then: quotas count only the calls whose records reached the disk.

**Things to know:**

- **Refusals still fill the buffer.** Every refusal is recorded, at the rate callers send requests, including while D9 lasts. A caller flooding the gate with refused requests while the sink is down pushes the buffer past its limit into the reserve, and then the disk, until the disk is full and the journal fails. Size the disk for it, and watch `bufferBytes`.
- **A slow disk can make a refusal wait twice.** A call whose reservation timed out waits again, up to `durableWaitTimeoutMs`, for its own `denied` record before the refusal is sent: every refusal is on disk before it is answered.

## Metrics

`handle.metrics().evidence` (null without a journal):

| Field | Meaning |
|---|---|
| `profile` | The evidence profile: `minimal`, `facts` or `raw` (from the manifest) |
| `headEvidenceSeq` | The last evidence record the drain has read from the journal |
| `ackedThroughEvidenceSeq` | The last evidence record the sink acknowledged, as recorded, or the last one skipped because it [can't be sent](journal.md#evidence-that-cant-be-sent) |
| `bufferBytes`, `bufferLimitBytes` | The buffer and its limit |
| `atLimit` | True while records that start something can't be written (D9) |
| `sinkWrites`, `sinkFailures` | Sink calls that were acknowledged, and that failed (threw, timed out or acknowledged nothing new) |
| `lastAckAt` | When the position last moved (the gate's time, ms) |
| `checkpoints`, `checkpointFailures` | Checkpoints this copy appended (at startup and while serving), and appends that failed, timed out or met a conflict |
| `lastCheckpointSeq` | The `seq` of the last checkpoint this copy appended; null until it appends one, or when the sink keeps no checkpoints |
| `gapRecords` | `gap` records this copy wrote (a repaired torn tail at startup) |

## Watch mode

D9 is the same in [watch mode](watch-mode.md): when evidence can't be written, a call that would run or be held gets the generic refusal under the cause's rule, in both modes, and nothing is dispatched unrecorded. There is no gap record for decisions that went unrecorded, and a journal that holds a `gap` record of cause `unrecorded` is refused as damaged. What watch adds to a record is `wouldBe` and `cumulativeSkipped`, below.

## Messages

| Case | Text |
|---|---|
| `evidence` without `journal` | `MCPack: config.evidence needs config.journal: evidence is written to the journal first, and the sink receives it from there.` |
| A number out of range | `MCPack: config.evidence.bufferLimitBytes must be a whole number of bytes from 16777216 to 68719476736, but it is number 1024.` (and the same form for the other keys) |
| An unknown key | `MCPack: config.evidence has the unknown key "bufferLimit"; it accepts "sink", "bufferLimitBytes", "checkpointIntervalMs", "sinkTimeoutMs".` |
| Not a sink | `MCPack: config.evidence.sink must be an EvidenceSink { name, write, close, checkpoints? }, …` |
| D9, at run time | `MCPack: evidence can't be written (buffer at its limit); gated calls are refused.` (once a minute per cause) |
| Another record under a number the file sink holds, at run time | `MCPack: the evidence file sink in /var/lib/mcpack/payments/evidence holds another record with evidenceSeq 61 than the journal has, so it stored and acknowledged nothing of this batch: the journal's evidence went back (an accepted truncation, a restored backup or a new journal), and its new records reuse numbers the sink's files hold. The evidence stays in the journal, and calls go on until the buffer is full. Stop every copy, move that directory aside and keep it, then start again: see docs/evidence.md, "Accepting the loss".` (once, until the text changes or the sink acknowledges something again; `sinkFailures` counts every try) |
| A record the file sink should hold is in none of its files, at run time | `MCPack: the evidence file sink in /var/lib/mcpack/payments/evidence can't tell whether it held the journal's record with evidenceSeq 61: its files go past that number, but none has the record, so it stored and acknowledged nothing of this batch. If old evidence files were moved away, put the one with that record back until the sink has caught up. If the journal's evidence went back (…), see docs/evidence.md, "Accepting the loss".` (as above) |
| Evidence that can't be read any more, at startup or at run time | `MCPack: warning: evidenceSeq 1 to 61 won't be sent: nothing records that the evidence sink acknowledged it, and it couldn't be read from the journal or from journal.kept (…). Sending goes on at evidenceSeq 62. …` [What to do](journal.md#evidence-that-cant-be-sent) |
| The store didn't answer | `MCPack: the checkpoint store didn't answer within 10 s; the gate won't start without comparing the journal with it.` |
| The store's read failed | `MCPack: the checkpoint store's read failed (…); the gate won't start without comparing the journal with it.` |
| Not a checkpoint | `MCPack: the checkpoint store's latest checkpoint isn't a valid checkpoint (…); the gate won't start without comparing the journal with it.` |
| A later checkpoint version | `MCPack: the checkpoint store's latest checkpoint has version 1, which this gate can't read (it reads version 0); the gate won't start without comparing the journal with it.` |
| Another deployment's | `MCPack: the checkpoint store's latest checkpoint is for the deployment "…", but this deployment is "…": the store is configured for another deployment. …` |
| Behind the store | `MCPack: the journal ends at seq 1200, but the checkpoint store's latest checkpoint is seq 1342: an acknowledged tail was lost or an older journal was restored. Restore a backup taken after seq 1342. If the loss is accepted instead, start the store's history again: give the deployment an empty checkpoint store (for the default file sink, move evidence/checkpoints.jsonl in the journal directory aside) and, for a store you configured, confirm once with config.evidence.enableCheckpointsAtSeq. See docs/evidence.md.` |
| Evidence behind | `MCPack: the journal's evidence chain ends at evidenceSeq 5990, but the checkpoint store's latest checkpoint (seq 18224) covers evidenceSeq 6031: acknowledged evidence was removed from the journal. …` |
| Rewritten | `MCPack: the journal's record at seq 1342 has the hash sha384:…, but the checkpoint store's latest checkpoint (seq 1342) names sha384:…: the journal was rewritten after the store anchored it. …` (and the same for the evidence record at its evidenceSeq) |
| Another setting | `MCPack: the journal's hash setting after seq 1342 is sha384 c3/p1, but the checkpoint store's latest checkpoint names sha384 c2/p1: the journal's switch history was rewritten. …` |
| Empty declared store | `MCPack: the checkpoint store has no checkpoint for the deployment "…", but the journal already holds records up to seq 1342: … confirm it once with config.evidence.enableCheckpointsAtSeq = 1342, start, then remove it.` |
| A confirmation for another seq | `MCPack: config.evidence.enableCheckpointsAtSeq is 1200, but the journal's last seq is 1342: the confirmation must name the journal as it is now. …` |
| A confirmation not yet recorded, at run time | `MCPack: the record of config.evidence.enableCheckpointsAtSeq = 1342 (mcpack/checkpoints-enabled) couldn't be written yet (another write kept conflicting); this copy tries again before its drain's next send, and whenever it takes the drain duty. Checkpoints are anchored meanwhile.` (or the journal's error in the parentheses) |
| A drain duty lost or given up, a sink write still running | `MCPack: an evidence sink write didn't settle within the sink timeout and the journal's wait; this copy released the drain duty all the same.` (once per release; the wait is `sinkTimeoutMs` plus `journal.durableWaitTimeoutMs`, outside the shutdown; another copy's drain is safe meanwhile, because a sink is idempotent against what its storage holds now, docs/contracts.md §9.4 rule 3) |
| A drain duty lost or given up, a checkpoint append still running | `MCPack: a checkpoint append didn't settle within the sink timeout and the journal's wait; this copy released the drain duty all the same.` (same wait and same reasoning as the line above) |
| Startup's append | `MCPack: the checkpoint store didn't acknowledge the checkpoint at seq 1 (…); the gate won't start until it holds it.`, or `… changed 3 times while this copy extended it …`, or `… went back from seq … to seq … while this copy extended it …` |
| The checkpoint file couldn't be flushed, at run time | `MCPack: warning: a flush of the checkpoint file /var/lib/mcpack/payments/evidence/checkpoints.jsonl failed (EIO: i/o error, fsync), so its last lines may not be on disk. This copy adds no more checkpoints until it is restarted. …` (logged once; [what to do](#the-file-sink)) |
| Diverged while serving | `MCPack: the checkpoint store moved on: … This copy appends no more checkpoints; the next start refuses.` (logged once) |
