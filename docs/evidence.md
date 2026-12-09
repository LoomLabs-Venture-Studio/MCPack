# Evidence: sinks, the buffer and D9 (v2.0)

Every decision MCPack makes leaves an evidence record: each call it allows, holds or refuses, each plan, approval and dead-letter action. The record is written to [the journal](journal.md) and flushed to the disk before the decision takes effect: before the tool runs, and before a refusal is sent. From there, MCPack sends it on to an **evidence sink**: by default, files in the journal directory; or your own sink, such as a log pipeline or an object store.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). This page covers the sink, the buffer and what happens when evidence can't be written (decision D9). Checkpoints, which anchor the evidence outside the machine, arrive later in this phase.

## How evidence travels

1. **The journal.** A decision's record is part of the same batch as the state it changes, so the record and the decision reach the disk together. Each evidence record carries two chains: `prev` links it to the journal record before it, and `evidenceSeq` and `evidencePrev` link it to the evidence record before it, so a sink can check what it holds on its own.
2. **The drain.** A background task reads the evidence the sink hasn't acknowledged yet, in the journal's order, and sends it in batches of at most 1 MiB. It runs off the calls' path: a slow or failed sink never delays a call.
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
| `checkpointIntervalMs` | 5,000 | 1,000 – 600,000 | How often the drain appends a checkpoint after acknowledged evidence (later in this phase) |
| `sinkTimeoutMs` | 10,000 | 100 – 600,000 | A sink call taking longer than this counts as a failure and is retried |

Not configurable: the reserves (below), the drain's batch size (1 MiB) and its retry backoff (100 ms doubling to 5 s).

## The file sink

```ts
import { fileEvidenceSink } from '@llvs/mcpack';
fileEvidenceSink({ dir: '/var/log/mcpack/payments-evidence', maxFileBytes: 64 * 1024 * 1024 });
```

- **Files.** One evidence record per line, as JSON, in `evidence-<first evidenceSeq, 16 digits>.jsonl`, for example `evidence-0000000000000001.jsonl`. A file is closed before the next line would take it past `maxFileBytes` (default 64 MiB), and the next one starts; a single record never spans two files.
- **Durable before acknowledged.** The sink writes a batch's lines and `fsync`s the file (and the directory, when it created a file) before it acknowledges anything.
- **Replays.** Records at or below the highest `evidenceSeq` the sink holds are skipped. A line cut short by a crash (written, never acknowledged) is removed the next time the sink opens.
- **The directory** is created with mode 0700, and the files with mode 0600.
- **Retention is yours.** Move or delete old files as your retention rules say, but never the newest one: the sink appends to it. A batch that doesn't continue what the sink holds (because files were removed by hand) starts a new file, so the break shows.
- **Checkpoints.** The sink keeps `checkpoints.jsonl` in the same directory as its checkpoint store, with `location: 'local'`. A local store is not tamper evidence: whoever can rewrite the journal can rewrite it too. Tamper evidence needs a store the operator can't rewrite, off the machine.

To check what a sink holds, read its records in order and pass them to `verifyEvidenceChain`:

```ts
import { verifyEvidenceChain } from '@llvs/mcpack';
const result = verifyEvidenceChain(records, { setting: { alg: 'sha384', contentKeyId: 'c3', principalKeyId: 'p1' } });
// { ok: true, records, last, setting } or { ok: false, index, evidenceSeq, problem, message }
```

It checks that `evidenceSeq` is contiguous, that each `evidencePrev` is the previous record's `hash`, and recomputes each `hash`. Deleting, reordering or editing a record shows. For a file that doesn't start at `evidenceSeq` 1, pass the record before it as `after: { evidenceSeq, hash }`.

## Writing a sink

```ts
interface EvidenceSink {
  readonly name: string;
  write(batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  readonly checkpoints?: CheckpointStore;
  close(): Promise<void>;
}
```

- `write` gets at most 1 MiB of records, in `evidenceSeq` order, starting right after the last position the drain recorded. Store them durably, then resolve with `ackedThroughSeq`: **the highest `evidenceSeq` you hold**, not a journal `seq`.
- **Be idempotent by `evidenceSeq`.** After a crash you may get records you already hold. Skip them and acknowledge as usual.
- A `write` that throws, rejects, takes longer than `sinkTimeoutMs` (the `signal` is aborted then) or acknowledges nothing new counts as a failure, and the same records are sent again later. An acknowledgement lower than an earlier one is ignored; one past the batch's last record counts as that record.
- `close` is called when the server shuts down.
- The records are the evidence record union of the format (`EvidenceRecord`: caller records and gate records). Under the `facts` profile (the default), a caller record carries the rulebook's declared facts in clear; under `raw`, the call's arguments too. Send them only where that is acceptable.

## The buffer, and when evidence can't be written (D9)

The **buffer** is the evidence in the journal the sink hasn't acknowledged, counted in bytes: each record's JSON, as the file sink writes it. While the sink is down, decisions go on and the buffer grows. `metrics().evidence.bufferBytes` shows it.

MCPack keeps two reserves, so that refusals can still be recorded when the buffer or the disk runs out:

- when the buffer is within **1 MiB** of `bufferLimitBytes`;
- when the journal's filesystem has under **64 MiB** free (read at most once a second);
- and when the journal has **failed** (a write or `fsync` to it failed),

MCPack stops writing records that **start** something: a call allowed to run (`authorized`), a call held for approval (`held`), and a plan, approval or dead-letter action that allows or holds. Everything else still goes in: refusals, what calls already running leave behind (`completed`, `uncertain`), gate records such as `gap`, and the drain's own position. Nothing the journal accepted is ever dropped: the buffer is the journal itself, and the sink gets every record once it is back.

**In enforce mode**, while that lasts:

- A call that would run or be held gets the generic refusal, `Refused. (decision dec_…)`, and doesn't run. Its own `denied` record is written, naming the cause in `rulesFired`: `evidence.buffer_full`, `journal.disk_low` or `journal.failed`. The caller sees nothing about storage.
- Calls refused for other reasons are refused and recorded as before.
- The approver API answers decisions and dead-letter actions with `503 {"error":"journal_unavailable"}`, before it reads or writes anything; the hold stays pending, and the decision can be made again later. In process, `handle.approvals` answers `{ ok: false, reason: 'journal_unavailable' }`, and so does the approver client (`createApproverClient`) for that 503. An approval connector (`runApprovalConnector`) treats it as retryable, as it does `clock_unavailable`: the webhook delivery fails, and the sender's retry presents the hold again. Reading holds still works.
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
| `ackedThroughEvidenceSeq` | The last evidence record the sink acknowledged, as recorded |
| `bufferBytes`, `bufferLimitBytes` | The buffer and its limit |
| `atLimit` | True while records that start something can't be written (D9) |
| `sinkWrites`, `sinkFailures` | Sink calls that were acknowledged, and that failed (threw, timed out or acknowledged nothing new) |
| `lastAckAt` | When the position last moved (the gate's time, ms) |
| `checkpoints`, `checkpointFailures`, `lastCheckpointSeq` | Checkpoints (later in this phase: 0 and null until then) |
| `gapRecords` | `gap` records this copy wrote (a repaired torn tail at startup) |
| `unrecorded` | Decisions left unrecorded (only in watch mode, below) |

## Watch mode (later)

D9's other branch belongs to watch-only mode, which is public only in a later phase: there, when evidence can't be written, calls go on unrecorded, and once writing is possible again one `gap` record (`cause: 'unrecorded'`) states how many decisions, at least, went unrecorded. Enforce mode, the only mode today, always refuses.

## Messages

| Case | Text |
|---|---|
| `evidence` without `journal` | `MCPack: config.evidence needs config.journal: evidence is written to the journal first, and the sink receives it from there.` |
| A number out of range | `MCPack: config.evidence.bufferLimitBytes must be a whole number of bytes from 16777216 to 68719476736, but it is number 1024.` (and the same form for the other keys) |
| An unknown key | `MCPack: config.evidence has the unknown key "bufferLimit"; it accepts "sink", "bufferLimitBytes", "checkpointIntervalMs", "sinkTimeoutMs".` |
| Not a sink | `MCPack: config.evidence.sink must be an EvidenceSink { name, write, close, checkpoints? }, …` |
| D9, at run time | `MCPack: evidence can't be written (buffer at its limit); gated calls are refused.` (once a minute per cause) |
