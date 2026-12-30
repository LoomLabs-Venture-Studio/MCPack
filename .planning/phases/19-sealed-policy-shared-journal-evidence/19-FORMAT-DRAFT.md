# Phase 19: Format and configuration draft (D-19-03)

**Amended** by 20-01 (signed 2026-12-11), built in 20-08: §3.5 "Order and late results" added, and §3.2's comment on `principalKey` reworded.
**Amended** 2026-12-28 (piece 22-23, approved by the user that day): the `handover` lock in §1, its messages in §11.1 and §11.2. The rules for the version that takes it are in ADR-001 §4.7 item 13.
**Amended** by A-21C-11 (signed 2026-12-28; `21C-CONTRACTS-DRAFT.md` §7.2), built in PR #61: the list of phases is closed for writers only (§3.4).
**Status:** SIGNED OFF by the board on 2026-12-09 (plan 19-02), after a section-by-section walk-through. Changes at sign-off: §2.5 option (a) CRC-32; §9 exit codes aligned with `mcpack-approve` (0 done, 1 refused, 2 usage error, 3 damage, 4 I/O); §10 adds `verifyEvidenceChain` only (`memoryCheckpointStore` dropped). Board-visible items 7 (`node:sqlite`'s ExperimentalWarning) and 8 (the CI additions) accepted. Written 2026-12-09, after the board's answers to Q1–Q9 (`19-CONTEXT.md`).
**What this is:** every on-disk format, configuration key, public type, command and message Phase 19 commits to. Code follows this text. A change after sign-off goes back to the board.

**Stability marks** (on every section and, where they differ, on items):

| Mark | Meaning |
|---|---|
| **[PUBLIC, STABLE]** | Part of the 2.0.0 API or of a format other software reads. After 2.0.0 it changes only in a major release; new optional fields may be added in a minor one. Frozen with ADR-004 in Phase 21 |
| **[DOCUMENTED]** | Operators see and rely on it (file names, commands, message wording), but software shouldn't parse it. It can change in a minor release, with a CHANGELOG note |
| **[INTERNAL]** | May change without notice |

Examples use `/etc/mcpack/payments/` and `/var/lib/mcpack/payments/` as placeholder server paths.

---

## 1. The journal directory **[DOCUMENTED]**

One directory per deployment, given as `journal.dir` (§6). It is created with mode 0700 when missing; an existing one must belong to the gate's user and have mode 0700. Everything in it belongs to that user.

```
/var/lib/mcpack/payments/          journal.dir (0700)
  journal                           the journal: state and evidence, append-only (§2)
  journal.kept                      only during compaction: the replaced journal, until the checkpoint
                                    store acknowledges the restatement or the raw-data deadline passes
  journal.kept-<unix ms>            only after a compaction met a journal.kept whose evidence may not be sent:
                                    the operator's to check and move away (added 2026-12-28, PR #42)
  journal.damaged-<unix ms>         only after `mcpack journal restore`: the damaged file, kept for forensics
  quarantine/                       (0700) bytes cut from the journal
    torn-<first seq>-<unix ms>.bin      a torn tail repaired at startup
    accepted-<after seq>-<unix ms>.bin  a truncation an operator accepted
  locks/                            (0700) lock files; only MCPack's lock module opens anything here
    write.lock  presence.lock  handover.lock (added 2026-12-28, piece 22-23)
    duty-listener.lock  duty-events.lock  duty-drain.lock  duty-sweep.lock  duty-compaction.lock
  duties/                           (0700) heartbeat files, touched every second, never fsynced
    listener.hb  events.hb  drain.hb  sweep.hb  compaction.hb
  evidence/                         (0700) the reference file sink, when no sink is configured (§6.3)
    evidence-<first evidenceSeq, 16 digits>.jsonl
    checkpoints.jsonl               the file sink's local checkpoint store (location 'local')
  approver/                         (0700) the default approver socket, when its path fits (§6.4)
    approver.sock
  fsync-probe.tmp                   exists only during the startup fsync probe
```

- **Back it up** by copying the whole directory while no copy runs, or `journal` alone at any time. A copy of `journal` taken while copies write may end in a torn batch, which recovery repairs. Never copy or open anything in `locks/` from inside the gate's process (red team RT-17). Other processes, such as backup tools, may.
- **Refused locations** (startup refuses, §11): network or virtual filesystems (NFS, SMB/CIFS, 9p, including the Windows drives WSL mounts, FUSE, Ceph, AFS); tmpfs in enforce mode. overlayfs, a container's writable layer, gets a warning. Native Windows is refused (board Q7).

---

## 2. The journal file **[DOCUMENTED]** (format 1)

The journal is a sequence of **batches**. A batch is valid only as a whole. All integers are little-endian. A later format's number stays below 8,192: recovery tells a newer header from a record's text by it. (2026-12-28; PR #48)

### 2.1 Batch header (44 bytes)

| Offset | Bytes | Field | Rule |
|---|---|---|---|
| 0 | 4 | `magic` | ASCII `MCJ1` |
| 4 | 2 | `format` | `3`; `1` and `2` are read (changed on 2026-12-29 with the board's approval) |
| 6 | 2 | `flags` | `0` (reserved; anything else is damage) |
| 8 | 4 | `writer` | The writer number of the copy that wrote the batch (its `writer` record, §2.3) |
| 12 | 8 | `firstSeq` | Sequence number of the batch's first record; at most 2^53 − 1 |
| 20 | 4 | `count` | Records in the batch, 1–65,535 |
| 24 | 4 | `payloadBytes` | Payload length; at most 4 MiB (`PERSISTED_LIMITS.batchBytes`) |
| 28 | 8 | `time` | The writer's gate time when it appended, whole milliseconds since the epoch. Never lower than the previous batch's, except right after a `clock` reset record (§3.4) |
| 36 | 4 | `payloadCrc` | Checksum of the payload (§2.5) |
| 40 | 4 | `headerCrc` | Checksum of bytes 0–39, so a torn header can't be mistaken for a length |

The **payload** is `count` frames. Each frame is a 4-byte length (at most 17,408 bytes: the 16 KiB record limit plus room for the chain fields) followed by that many bytes of UTF-8 JSON in canonical form (§2.4). One record may be longer, and only in a format 3 batch: the state record `mcpack/carried` (§5.5), as long as its batch allows. Any other longer frame is damage. (Changed on 2026-12-29 with the board's approval.) Frame *i* has sequence number `firstSeq + i`. Sequence numbers are contiguous across the file, and across compaction (a snapshot continues the numbering).

### 2.2 What ADR-001 asked for, and what changed

ADR-001 §4.4 lists the header as magic, format version, writer number, first sequence number, record count, payload length and payload checksum. This draft adds:
- `flags`, to reject unknown features;
- `time`, which carries the gate's clock between copies (D-19-18);
- `headerCrc`, so a torn header is detected before its length is trusted.

### 2.3 Record kinds

Every frame is one JSON object of one of four kinds. `v` is 0 in format 1.

| Kind | Shape | Purpose |
|---|---|---|
| `state` | `{ v, kind: 'state', seq, key, value, prev, hash }`. `value: null` deletes the key | One key written or deleted by a `CommitBatch` |
| `event` | `{ v, kind: 'event', seq, event, prev, hash }`. `event.seq` equals the record's `seq` | A hold-event outbox entry (ADR-004 decision 11) |
| `writer` | `{ v, kind: 'writer', seq, ts, writer, writerId, generation, fingerprint, manifest, mode, mcpack, node, prev, hash }` | A copy opened the journal (ADR-001 §4.3, §4.7 item 10) |
| `evidence` | `{ v, kind: 'evidence', record }`, where `record` is an `EvidenceRecord` (§3) holding its own `seq`, `prev`, `evidenceSeq`, `evidencePrev` and `hash` | One evidence record; the sink receives `record` only |

A `CommitBatch` becomes one batch: its state records in key order, then its evidence records, then its events. `expect` versions are checked before writing and are not stored. A key's **version** is the `seq` of the record that last wrote it (D-19-17).

State keys under the prefix `mcpack/` are MCPack's own (duty epochs, the sink's acknowledged position, the `carried` list, a clock-reset request) **[INTERNAL]**.

### 2.4 Chains and the hash input **[PUBLIC, STABLE]**

Sinks and outside verifiers recompute this, so it is stable.

- **Main chain:** every record's `prev` is the previous record's `hash`, across all kinds (R-18).
- **Evidence chain:** every evidence record's `evidencePrev` is the previous **evidence** record's `hash`, and `evidenceSeq` counts evidence records only, contiguously and never restarted (ADR-001 §4.4, red team RT-02).
- **First record:** the deployment's first record is a `checkpoint` evidence record (§3.4). Its `prev` and `evidencePrev` are the method name, a colon and zeros as long as that method's hex output (`sha384:` + 96 zeros).
- **Canonical JSON** means RFC 8785 (JCS): object keys sorted by UTF-16 code unit, no whitespace, numbers in ECMAScript form, strings escaped as `JSON.stringify` does. Non-finite numbers are refused. MCPack's own canonicaliser is tested against the RFC's examples (19-04).
- **Two-level hash.** It lets the record body be hashed before the write lock and keeps the locked part to one short hash. `H` is the method computed for this `seq` from the hash-setting history (ADR-004 decision 9); `H(x)` is written `<alg>:<lowercase hex>`.

```
body       = the record object without the fields seq, prev, evidenceSeq, evidencePrev, hash
             (for an evidence record: the EvidenceRecord without them; kind and v are inside the
              envelope for other kinds, so they are part of the body)
bodyDigest = H(canonical(body))
hash       = H(canonical(["mcpack-journal", 1, kind, seq, prev, evidenceSeq | null, evidencePrev | null, bodyDigest]))
```

Every tagged string in the record (`hmac-sha384:k2:…`, `sha384:…`) is inside `body`, and `prev` and `evidencePrev` carry their own tags, so a method tag can't be swapped without changing `hash` (ADR-004 decision 9).

### 2.5 The checksum: CRC-32 instead of CRC32C (board choice)

ADR-001 §4.4 names CRC32C. Node core has no CRC32C. It has `zlib.crc32`, the common CRC-32 (IEEE polynomial), in Node 22.2 and later *(to confirm on Node 22.13.0 in 19-03)*.

| Option | Effect |
|---|---|
| **(a) CRC-32 through `zlib.crc32`** (recommended) | Native and fast; detects torn and garbled writes as well as CRC32C at these sizes (both 32-bit); integrity comes from the hash chains anyway. ADR-001 §4.4's wording is updated in Phase 20 |
| (b) CRC32C in about 30 lines of table-driven JavaScript | Matches the ADR text; slower on the 4 MiB worst case (milliseconds, inside the write lock) |

Neither needs a dependency. If `zlib.crc32` turns out to be missing on Node 22.13.0, (b) is used and this section says so.

### 2.6 Torn tail and damage (ADR-001 §4.5, unchanged)

The bytes from the first invalid batch to the end of the file are a **torn tail** only if no valid batch with a higher `seq` follows and they are at most one batch: 4 MiB of payload and its 44-byte header (2026-12-28; PR #48). A tail of NUL bytes counts. A torn tail is copied to `quarantine/`, truncated, and followed by a `gap` record. Bytes inside the compaction snapshot the file opens with are never a torn tail: the snapshot is flushed whole before it replaces the journal, so one that isn't whole is damage. (2026-12-27, with the repair the board ordered; PR #34) **Anything else stops startup** (§11.1), including:
- an invalid batch followed by a valid one;
- a sequence gap or repeat, or a chain fork;
- duplicate JSON keys in a record;
- unknown `flags`;
- header times going backwards (outside a clock reset);
- a journal behind or diverging from the checkpoint store.

---

## 3. Evidence records **[PUBLIC, STABLE]**

ADR-004's `EvidenceRecord`, made into the union its Consequences section asks for, with the board's additions: `role` (Q6a), and pseudonyms keyed with the `principal` key (Q6b). Sinks receive these objects exactly.

### 3.1 Common fields (every record)

```ts
interface EvidenceBase {
  readonly v: 0;
  readonly seq: number;            // journal sequence number
  readonly ts: number;             // the gate's time, whole ms since the epoch
  readonly phase: EvidencePhase;
  readonly decisionId: string;     // dec_… for calls; plan, hold, clk_, gap_, cp_ … for others
  readonly policyHash: Digest;     // the rulebook in force (sha384:<hex>, §7)
  readonly prev: Digest;
  readonly evidenceSeq: number;
  readonly evidencePrev: Digest;
  readonly hash: Digest;           // §2.4
}
```

### 3.2 Caller records: a decision about someone's request

Phases: `authorized`, `completed`, `denied`, `held`, `uncertain`, `expired`, `plan`, `approval`, `dead_letter`.

```ts
type CallerEvidenceRecord = EvidenceBase & {
  readonly phase: 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'expired' | 'plan' | 'approval' | 'dead_letter';
  readonly principalKey: KeyedDigest;      // HMAC of the caller's quota key under the PRINCIPAL key: hmac-sha384:<principal key ID>:<hex>
  readonly role: string | null;            // NEW (Q6a): the caller's role when decided; at most 64 bytes; null = no role
  readonly delegation?: readonly string[];
  readonly argHash: KeyedDigest | null;    // content key
  readonly args?: unknown;                 // only under the 'raw' evidence profile
  readonly outcome: 'allow' | 'deny' | 'hold';
  readonly rulesFired: readonly string[];  // at most 16 IDs of at most 64 bytes
  readonly scores?: Readonly<Record<string, number>>;
  readonly planId: string | null;
  readonly holdId: string | null;
  readonly engine?: { readonly name: string; readonly version: string };
  readonly upstream?: string;              // proxy: the upstream ID; wrap mode: 'wrap'; absent in build mode
  readonly facts: Facts | null;            // null under 'minimal'
  readonly approval?: ApprovalEvidence;    // as ADR-004 / Phase 18
} & ToolRef;

/** How the record names the tool. A reader tells a hashed name from a real one only by `toolBytes`. */
type ToolRef =
  | { readonly tool: string; readonly toolBytes?: never }                     // the name, at most 128 bytes
  | { readonly tool: KeyedDigest; readonly toolBytes: number }               // over-long or unknown name: content-key hash + byte length
  | { readonly tool: null; readonly toolBytes?: never; readonly phase: 'denied' };  // refused before the message was parsed (raw scan)
```

- **`principalKey`.** When a hold's caller can't be named under the active principal key (for example because its request was gone or unreadable when the key changed), `principalKey` is the HMAC under that key of the pseudonym stored with the hold, and `rulesFired` has `caller.pseudonym_replaced`. (Changed on 2026-12-29 with the board's approval.)
- **`role`** on `approval` and `dead_letter` records is the role of the hold's caller, as stored with the hold. The approver's role is in `approval.approverRole`.
- **What the evidence profile changes** (from the manifest, §5):
  - `minimal`: `facts: null`, no `args`.
  - `facts` (the default): the rulebook's declared facts, no `args`.
  - `raw`: facts and `args`.

### 3.3 Example: an authorized call (profile `facts`)

```json
{"argHash":"hmac-sha384:c3:7e0a…","decisionId":"dec_Qm9vYmF6…","evidencePrev":"sha384:0b44…","evidenceSeq":3121,
 "facts":{"measure":"4200 USD cents","target":"inv_2291"},"hash":"sha384:d81f…","outcome":"allow","phase":"authorized",
 "planId":"pln_rec_…","holdId":null,"policyHash":"sha384:4b1d…","prev":"sha384:a90c…","principalKey":"hmac-sha384:p1:19c2…",
 "role":"support-agent","rulesFired":[],"seq":10422,"tool":"refund_payment","ts":1765270000123,"upstream":"payments","v":0}
```

### 3.4 Gate records: about the gate, with no caller

No `principalKey`, `role`, tool, arguments, `outcome` or `rulesFired` (they were placeholders in Phase 18).

| Phase | Extra fields | Written when |
|---|---|---|
| `checkpoint` | `reason: 'first' \| 'switch' \| 'restatement'`, `nextHash: HashSetting` | The deployment's first record; a hash or key switch (startup only); the first record of a compaction snapshot. Also appended to the checkpoint store |
| `gap` | `cause: 'torn_tail' \| 'accepted_truncation' \| 'unrecorded'`; `lastGoodSeq?`, `discardedBytes?`, `discarded?: { fromSeq, throughSeq }`, `quarantineFile?`; `gapCount?` (lower bound, for `unrecorded`) | A torn tail repaired; an operator-accepted truncation; decisions D9's watch branch couldn't record |
| `alarm_gap` | `unverifiable: { fromSeq, throughSeq }` | Compaction's kept file was deleted at the raw-data deadline while the checkpoint store was unreachable |
| `clock` | `clock: { event: 'raised' \| 'cleared' \| 'reset', wall, highWater, stepMs, expiredAtReset? }` | The clock alarm changed (D-18-51); an operator's reset (Q8, §9) |

```json
{"clock":{"event":"raised","highWater":1765270065000,"stepMs":61234,"wall":1765270003766},"decisionId":"clk_8hR…",
 "evidencePrev":"sha384:…","evidenceSeq":3122,"hash":"sha384:…","phase":"clock","policyHash":"sha384:4b1d…",
 "prev":"sha384:…","seq":10430,"ts":1765270065000,"v":0}
```

**The list of phases is closed for writers, not for readers** (2026-12-28; A-21C-11). A reader accepts a phase it doesn't know if it is 1 to 32 characters of `[a-z_]`. It checks §3.1's fields, the hash over the whole record and both chains, keeps every field as stored, acts on none, and doesn't check the record's other tags. A copy writes only the phases it knows. The other record kinds (§2.3) stay closed on both sides.

`EvidencePhase` is the union of both lists (13 values). `HashSetting` is `{ alg, contentKeyId, principalKeyId }` (ADR-004).

### 3.5 Order and late results **[PUBLIC, STABLE]**

Records are in `evidenceSeq` order, which is the order the gate decided things. `ts` can go down between records (a clock reset); readers order by `evidenceSeq`. The sequences below are relative orders: other decisions' records can come between them.
- A direct call: `authorized`, then `completed` or `uncertain`; or `denied`; or `held`, then a `denied` record (`hold.check_back`) for each early check-back.
- A run on approval: the `approval` record that starts it, then its `authorized` record (in the same batch), then `completed` or `uncertain`.
- A dead letter's re-dispatch: the `dead_letter` record (`dead_letter.redispatched`), then `authorized`, then `completed` or `uncertain`.
- A tool error for an execution already `uncertain` adds one `uncertain` record with `hold.after_uncertain`. Each execution raises at most one `hold.uncertain` event.
- A tool result for an execution an operator settled adds one `completed` record, whether or not it was late. It carries `hold.after_settled_done` or `hold.after_settled_not_done`; a success after `settled_not_done` instead completes the execution, and its record carries `settlement.contradicted`.
- Readers ignore fields they don't know: Phase 21 adds optional fields (first `toolError?: true` on `completed`).

---

## 4. Keys: the fifth purpose, `principal` (Q6b) **[PUBLIC, STABLE]**

`KeyPurpose` becomes `'request' | 'requestState' | 'content' | 'webhook' | 'principal'`. Every deployment with keys supplies all five. The `principal` key keys every pseudonym in evidence (`principalKey`, `approval.approverKey`) and nothing else.

- **Switching it is cheap:** a `checkpoint` with a new `principalKeyId`. It closes no plan or hold (ADR-004 decision 9; QA LOW-7 recomputes stored caller keys).
- **Switching the content key** closes holds and plans, and carries running windows (Q5, §5.4).

Key file example (same shape as Phase 18's, one more purpose):

```json
{
  "request":      { "active": { "id": "r3", "key": "base64url…" }, "retired": [] },
  "requestState": { "active": { "id": "s1", "key": "…" }, "retired": [] },
  "content":      { "active": { "id": "c3", "key": "…" }, "retired": [ { "id": "c2", "key": "…" } ] },
  "webhook":      { "active": { "id": "w1", "key": "…" }, "retired": [] },
  "principal":    { "active": { "id": "p1", "key": "…" }, "retired": [] }
}
```

Retired content keys are now accepted (D-18-43 is lifted). They are used only to read running windows and to verify old records, until the longest window ends (Q5).

---

## 5. The manifest **[PUBLIC, STABLE]**

### 5.1 What it is

One JSON file, reviewed like code, that says what the deployment is allowed to be:
- its identity (deployment ID, configuration generation);
- the rulebook;
- the evidence profile;
- the version of each code hook;
- every tool it may reach, pinned by digests of its input schema and description (board Q3 (b)).

The config names the file **and its expected hash**; the gate refuses to start on any other bytes.

### 5.2 Format

```json
{
  "mcpackManifest": 1,
  "deployment": { "id": "payments-prod", "generation": 7 },
  "evidence": { "profile": "facts" },
  "hooks": { "roleMapping": "2026-12-01", "riskEngine": "rules-1.4" },
  "rulebook": { "version": 1, "planApproverRole": "finance-lead", "tools": { "refund_payment": { "needsPlan": true } } },
  "tools": [
    { "name": "list_invoices",  "upstream": "payments", "inputSchema": "sha384:1f0c…", "description": "sha384:9a2e…" },
    { "name": "refund_payment", "upstream": "payments", "inputSchema": "sha384:77ab…", "description": "sha384:c410…" }
  ]
}
```

| Field | Rule |
|---|---|
| `mcpackManifest` | `1` |
| `deployment.id` | `[A-Za-z0-9._-]{1,64}`. Names the deployment in checkpoints (`Checkpoint.deployment`) and in the default socket name |
| `deployment.generation` | A positive safe integer that only goes up; raise it with every change (ADR-001 §4.7 item 10) |
| `evidence.profile` | `'minimal' \| 'facts' \| 'raw'`; default `'facts'` if omitted (ADR-004 decision 14) |
| `hooks` | A version string (1–64 printable ASCII characters) for each hook supplied as code: `roleMapping` (when a function), `identityResolver`, `personResolver`, `callerStatus`, `riskEngine`. Required for each one configured; change it when the code's behaviour changes (ADR-001 §4.7 item 10) |
| `rulebook` | Exactly the Phase 18 `Rulebook` (signed off 2026-12-07), or `null` for a deployment with a risk engine and no rulebook |
| `tools` | Every tool the deployment serves, exactly; no more, no fewer. `upstream`: the proxy upstream's ID, `"wrap"` in wrap mode, `"local"` in build mode. `inputSchema`: `sha384` of the canonical JSON of the tool's `inputSchema` as its server declares it (before MCPack adds `plan_handle`). `description`: `sha384` of the description's UTF-8 bytes (of `""` when absent) |

- **Parsing:** the file is at most 4 MiB. Duplicate keys are refused at any depth (the same raw scan as ingress), unknown keys are refused, and so are `Object.prototype` names.
- **The manifest hash** is `sha384:` + lowercase hex of SHA-384 over the canonical JSON (§2.4) of the parsed file, so formatting and key order don't matter.
- **The policy hash** (§7) stays the hash of the rulebook alone, so plans aren't invalidated by a tool-list edit.

### 5.3 When it is required

| Deployment (enforce mode) | Journal (Q1 (b)) | Manifest |
|---|---|---|
| Rulebook and/or risk engine | Required | **Required**; an inline `config.rulebook` is refused outside tests |
| Roles only | Not required (opt-in) | Optional: with a journal, required; without one, may still pin the tools |
| Tests (`createTestMemoryStateStore`) | — | Inline rulebook allowed |

### 5.4 Startup checks, in order

1. Read the file and refuse anything that isn't a manifest (above).
2. Compare the hash with `config.manifest.hash`.
3. Validate the rulebook as Phase 18 does.
4. Compare `tools` with the tools actually served: in wrap and proxy mode, the upstream's startup list; in build mode, `config.tools`. Any missing, extra or changed entry refuses startup, and the message prints the entry to paste after review.
5. Check a version in `hooks` for each code hook.
6. Fold the manifest hash into the configuration fingerprint, then the generation checks against the journal (ADR-001 §4.7 item 10).

### 5.5 Running windows across a content-key switch (Q5 (a)) **[INTERNAL]**, behaviour **[DOCUMENTED]**

At a content-key switch, every live rolling-cap window, cumulative usage window and admission counter is listed in the switch batch's `carried` state record, by key and with the hash setting (method and key IDs) it was made under; the window's end isn't on the list, the window's own record tells it. The list may be as long as its batch allows (§2.1), about 22,000 names with short key IDs; one that is longer is refused before anything is closed. (Changed on 2026-12-29 with the board's approval.) These records keep their old-key tags until their windows end, a second listed exception next to carried dead letters (ADR-004 decision 9). Reads add old and new counters. The retired content key is kept, for these reads only, until the last listed window ends; then the next compaction drops the entries.

### 5.6 `mcpack manifest hash` / `check` (§9)

```
$ mcpack manifest hash /etc/mcpack/payments/manifest.json
sha384:4b1d0c…e92a
```

---

## 6. Configuration **[PUBLIC, STABLE]**

### 6.1 New keys on `MCPackConfig` (build, wrap and proxy)

```ts
interface MCPackConfig {
  // … Phase 17/18 keys unchanged; `keys` gains `principal` (§4)
  journal?: JournalConfig;
  manifest?: ManifestConfig;
  evidence?: EvidenceConfig;
}

interface JournalConfig {
  /** Absolute path of the journal directory (§1). Required in enforce mode with a rulebook or a risk engine (board Q1 (b)). */
  dir: string;
  /** How long a gated call may wait for its records to reach the disk (lock wait + write + fsync) before the D9 refusal. Default 2,000 ms; 100–60,000. */
  durableWaitTimeoutMs?: number;
  /** Startup warning when 1 ms + 2 × the measured fsync p99 exceeds this. Default 25 ms; 1–10,000. */
  fsyncBudgetCeilingMs?: number;
  /** The startup fsync probe (at most 64 samples or 500 ms). Default 'startup'. 'off' also turns off the warning. */
  fsyncProbe?: 'startup' | 'off';
}

interface ManifestConfig {
  /** Absolute path of the manifest file (§5). */
  file: string;
  /** Its expected hash, as `mcpack manifest hash` prints it. */
  hash: Digest;
}

interface EvidenceConfig {
  /** Where evidence goes. Default: fileEvidenceSink({ dir: `${journal.dir}/evidence` }). */
  sink?: EvidenceSink;
  /** D9 buffer: evidence bytes in the journal the sink hasn't acknowledged. Default 268,435,456 (256 MiB); 16 MiB–64 GiB. */
  bufferLimitBytes?: number;
  /** How often the drain appends a checkpoint after acknowledged evidence. Default 5,000 ms; 1,000–600,000. */
  checkpointIntervalMs?: number;
  /** A sink write or checkpoint call taking longer than this counts as a failure and is retried. Default 10,000 ms. */
  sinkTimeoutMs?: number;
}
```

**Not configurable** **[DOCUMENTED]**: the reserved space (ordinary batches refused under 64 MiB free on the journal's filesystem, or within 1 MiB of the buffer limit), duty timings (1 s heartbeat, 15 s liveness, 5 s retry), compaction triggers (64 MiB, hourly while deleted sealed data remains, at least daily), and the 5 s clock tolerance (D-18-51).

### 6.2 Example (build mode)

```ts
const server = await createMCPackServer({
  name: 'payments', version: '1.0.0', tools,
  keys: fileKeyProvider({ path: '/etc/mcpack/payments/keys.json' }),
  manifest: { file: '/etc/mcpack/payments/manifest.json', hash: 'sha384:4b1d0c…e92a' },
  journal: { dir: '/var/lib/mcpack/payments' },
  identity, roleMapping,
});
```

### 6.3 `fileEvidenceSink` **[PUBLIC, STABLE]**

```ts
function fileEvidenceSink(options: { dir: string; maxFileBytes?: number /* default 64 MiB */ }): EvidenceSink;
```

- Writes JSON lines, one `EvidenceRecord` per line, to `evidence-<first evidenceSeq>.jsonl` files. It rotates at `maxFileBytes` and fsyncs before acknowledging.
- Acknowledges by `evidenceSeq` (D-19-24), and skips records at or below what it already holds, so replays are idempotent.
- Its `checkpoints` store keeps `checkpoints.jsonl` with `location: 'local'`. That is never the off-machine tamper alarm (ADR-001 §4.8).
- Deleting old evidence files is the operator's job (documented).

### 6.4 Approver listener (behaviour, D-19-22) **[PUBLIC, STABLE]**

- **Default socket:** `<journal.dir>/approver/approver.sock` when that path is at most 103 bytes; otherwise `<os tmpdir>/mcpack-<uid>/<deployment.id>.sock`. Without a journal, it is Phase 18's `<os tmpdir>/mcpack-<uid>/approver.sock`. `mcpack-approve` uses the same rule (it reads `--journal <dir>` or `--socket <path>`).
- **Standby:** `createApproverListener()` resolves even when another copy holds the listener duty. `MCPackApproverListener` gains `readonly active: boolean`. A standby listener takes over within the duty retry interval (5 s) when the holder exits, or within the 15 s liveness timeout when it is paused.

---

## 7. `policyHash` in lowercase hex (D-19-05) **[PUBLIC, STABLE]**

`policyHash = 'sha384:' + hex(SHA-384(canonical(normalised rulebook)))`, written as 96 lowercase hex characters, for example `sha384:4b1d0c77…e92a`. Phase 18 wrote base64url. The change alters every policy hash once, before any chained record carries one; no deployed plan exists. A deployment with a risk engine and no rulebook uses the hash of the canonical JSON `null`.

---

## 8. `handle.metrics()` (board Q9 (a)) **[PUBLIC, STABLE]**

`MCPackHandle.metrics(): MCPackMetrics` returns one frozen snapshot **of this copy**. It holds **counts and timings only: no tokens, request contents, arguments, identities, pseudonyms or hold IDs.** Names in it are configuration labels (rule IDs, subscriber names, duty names).

**Units:**
- counts: integers since this copy started;
- `…Ms`: milliseconds, three decimals;
- `…Bytes`: integers;
- `…At`: the gate's time in ms since the epoch;
- p99 values: over the last 1,024 samples, and 0 with no samples.

Sections are `null` when the feature isn't configured.

```ts
interface MCPackMetrics {
  readonly v: 1;
  readonly at: number;
  readonly copy: { readonly writer: number | null; readonly generation: number | null; readonly startedAt: number };
  readonly decisions: { readonly allowed: number; readonly denied: number; readonly held: number; readonly refusedD9: number; readonly refusedClock: number };
  readonly plans: { readonly approved: number; readonly held: number; readonly unusedBursts: number; readonly refusals: Readonly<Record<string, number>> };   // keyed by rule ID
  readonly holds: { readonly sweeps: number; readonly sweepErrors: number; readonly expired: number; readonly uncertain: number;
                    readonly deadLetters: number; readonly results: number; readonly tombstones: number; readonly operations: number; readonly windows: number };
  readonly clock: { readonly alarms: number; readonly active: boolean; readonly stepMs: number; readonly largestStepMs: number;
                    readonly refusals: number; readonly sweepsPaused: number };
  readonly journal: null | {
    readonly state: 'ok' | 'failed';
    readonly headSeq: number; readonly bytes: number;
    readonly fsyncProbe: null | { readonly samples: number; readonly p50Ms: number; readonly p99Ms: number; readonly maxMs: number;
                                  readonly budgetMs: number; readonly ceilingMs: number; readonly overCeiling: boolean };
    readonly flushes: number; readonly flushP99Ms: number; readonly lockWaitP99Ms: number; readonly durableWaitP99Ms: number;
    readonly durableTimeouts: number;
    readonly conflicts: { readonly version: number; readonly notAfter: number; readonly crossCopy: number; readonly recordTooLarge: number; readonly batchTooLarge: number };
    readonly compactions: number; readonly lastCompactionAt: number | null; readonly keptFile: boolean;
  };
  readonly evidence: null | {
    readonly profile: 'minimal' | 'facts' | 'raw';
    readonly headEvidenceSeq: number; readonly ackedThroughEvidenceSeq: number;
    readonly bufferBytes: number; readonly bufferLimitBytes: number; readonly atLimit: boolean;
    readonly sinkWrites: number; readonly sinkFailures: number; readonly lastAckAt: number | null;
    readonly checkpoints: number; readonly checkpointFailures: number; readonly lastCheckpointSeq: number | null;
    readonly gapRecords: number; readonly unrecorded: number;
  };
  readonly records: { readonly sizeP99Bytes: number; readonly nearCap: number; readonly truncatedFacts: number;
                      readonly recordTooLargeAtHold: number; readonly recordTooLargeAtDecision: number };
  readonly duties: null | Readonly<Record<'listener' | 'events' | 'drain' | 'sweep' | 'compaction',
                      { readonly held: boolean; readonly epoch: number; readonly takeovers: number }>>;
  readonly approverListener: null | { readonly active: boolean };
  readonly holdEvents: null | { readonly readThroughSeq: number; readonly unscoped: number; readonly malformed: number;
                      readonly readFailures: number; readonly cursorFailures: number;
                      readonly subscribers: readonly { readonly name: string; readonly queued: number; readonly missed: number;
                        readonly ackedThroughSeq: number; readonly delivering: boolean; readonly delivered: number; readonly failures: number }[] };
}
```

- `records.nearCap` counts records whose size passed 80% of the record limit (ADR-001 §4.6).
- Phase 18's internal `holdMetrics()`, `planMetrics()`, `holdEventMetrics()` and `clockMetrics()` feed it unchanged.
- **Stability:** field names, units and meanings are stable from 2.0.0. Minor releases may add fields; `v` changes only on a breaking change.

---

## 9. The `mcpack` bin (D-19-31)

Commands, flags and exit codes are **[PUBLIC, STABLE]**; output text is **[DOCUMENTED]** (`--json` output is **[PUBLIC, STABLE]**). Offline commands that write need **every copy stopped**: they take the presence lock exclusively and refuse otherwise.

| Command | Needs copies stopped | Does |
|---|---|---|
| `mcpack journal verify <dir> [--json] [--checkpoints <file>]` | No (reads complete batches only) | Checks framing, both chains, the hash-setting history, header times and the file identity; optionally compares with a local `checkpoints.jsonl`; prints the summary and the first damage with its discard list |
| `mcpack journal restore <dir> --from <backup dir> [--yes]` | Yes | Verifies the backup's journal, moves the current one to `journal.damaged-<ms>`, copies the backup in, and fsyncs the file and the directory. It warns that a checkpoint store newer than the backup will still refuse startup (by design) |
| `mcpack journal accept-truncation <dir> --after-seq <n> --discard-digest <digest> [--yes]` | Yes | Recomputes the discard list after `<n>`; **refuses unless its digest equals `--discard-digest`**; quarantines the bytes, truncates, and appends a `gap` record (`cause: 'accepted_truncation'`) naming the range |
| `mcpack journal clock-reset <dir> [--yes]` | Yes | Records a reset request (Q8 (a)). The **next copy to start**, which holds the keys, first expires every plan and hold already expired at the old high-water mark (normal `expired` records and events), then writes the `clock` reset record. From that record on, every copy's gate time is the system clock again |
| `mcpack manifest hash <file>` | — | Validates the file's structure and prints its hash |
| `mcpack manifest check <file> [--json]` | — | As `hash`, plus the rulebook's shape checks that need no tools; prints the hash, the deployment ID and generation, and the counts |
| `mcpack --help`, `mcpack --version` | — | — |

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | Done, or verified clean |
| 1 | Refused: another copy is running, the discard digest doesn't match, or `--yes` is missing with no terminal to confirm on |
| 2 | Usage error |
| 3 | Damage, mismatch or invalid input found (verify, restore's backup, manifest check) |
| 4 | I/O or permission error |

```
$ mcpack journal verify /var/lib/mcpack/payments
journal: 18,224 records in 2,113 batches, seq 1–18224, evidence 1–6031; setting sha384 c3/p1 since seq 1
damage: none
exit 0
```

---

## 10. New public exports (D-19-32, Q9) **[PUBLIC, STABLE]**

| Kind | Names |
|---|---|
| Functions | `fileEvidenceSink`; `verifyEvidenceChain(records, { setting })` (checks a sink's records alone: contiguous `evidenceSeq`, each `evidencePrev`, each `hash`; T-C6; board, 2026-12-09). `memoryCheckpointStore()` was proposed and **dropped by the board**: an in-memory checkpoint store gives no rollback protection, so it stays internal to tests |
| Types | `EvidenceRecord`, `CallerEvidenceRecord`, `GateEvidenceRecord`, `EvidencePhase`, `Outcome`, `Facts`, `TruncatedFact`, `ApprovalEvidence`, `ClockEvidence`, `EvidenceProfile`, `EvidenceSink`, `CheckpointStore`, `Checkpoint`, `HashSetting`, `HashAlg`, `Digest`, `KeyedDigest`, `JournalConfig`, `ManifestConfig`, `EvidenceConfig`, `FileEvidenceSinkOptions`, `MCPackMetrics` |
| Changed | `KeyPurpose` gains `'principal'`; `DeploymentKeysConfig` gains `principal`; `MCPackHandle.metrics()`; `MCPackApproverListener.active`; `ApprovalRefusal` and `DeadLetterRefusal` gain `'journal_unavailable'` |
| Bins | `mcpack` (beside `mcpack-approve`); `mcpack-approve` gains `--journal <dir>` to find the default socket (§6.4) |
| Stay internal | `StateStore`, `CommitBatch`, `Versioned`, `RecoveryReport`, the file store, the lock module (no external store adapters before the cluster adapter) |

---

## 11. Messages

Startup refusals are thrown as `Error` with text starting `MCPack:` **[DOCUMENTED]**. The words may be improved; the facts each one names may not be dropped.

### 11.1 Startup

| Case | Text |
|---|---|
| Journal missing (Q1 (b)) | `MCPack: config.journal.dir is required in enforce mode when a rulebook or a risk engine is configured: quotas, holds and evidence are kept on disk.` |
| Not absolute | `MCPack: config.journal.dir must be an absolute path, but it is "…".` |
| Ownership or mode | `MCPack: the journal directory must belong to this user with mode 0700, but it has mode 0755.` |
| Network or virtual filesystem | `MCPack: the journal directory is on a network or virtual filesystem (9p), where locks and flushes aren't reliable. Use a local disk (for example ext4, xfs or APFS).` |
| tmpfs | `MCPack: the journal directory is on tmpfs, which is lost at reboot. Use a local disk.` |
| Native Windows (Q7 (a)) | `MCPack: the durable journal isn't available on native Windows in 2.0. Run the server inside WSL; see docs/journal.md.` |
| Lock self-check | `MCPack: the journal lock self-check failed: a lock this process holds didn't block another process. The journal's filesystem can't hold the journal.` |
| Unsealed rulebook (Q3 (b)) | `MCPack: config.rulebook is inline, but enforce mode needs a sealed rulebook: put it in the manifest and set config.manifest = { file, hash }. Run: mcpack manifest hash <file>.` |
| Manifest hash | `MCPack: the manifest's hash is sha384:4b1d… but config.manifest.hash is sha384:9f2c…. If the change was reviewed, update config.manifest.hash.` |
| Tool drift | `MCPack: tool surface drift: tool "refund_payment" from upstream "payments" has an input schema digest sha384:77ab… but the manifest pins sha384:1f0c…. After review, use this manifest entry: {"name":"refund_payment","upstream":"payments","inputSchema":"sha384:77ab…","description":"sha384:c410…"}` (and the same form for a missing or extra tool) |
| Hook version | `MCPack: config.roleMapping is code, so the manifest must name its version in hooks.roleMapping.` |
| Principal key | `MCPack: config.keys needs a principal key (keys.principal): it keys the pseudonyms in evidence.` |
| Lower generation | `MCPack: this copy's configuration generation is 6, but the journal's is 7. A copy with an older configuration can't start; start it with the current manifest.` |
| Same generation, other configuration | `MCPack: another configuration already runs as generation 7. Raise deployment.generation in the manifest for a configuration change.` |
| Switch with copies running | `MCPack: a hash or key switch needs every other copy of this deployment stopped. Stop them (for a desktop client, quit it) and start again.` |
| A newer version takes the journal over (2026-12-28, piece 22-23) | `MCPack: a newer version of MCPack is taking over this journal; this version won't start beside it. Upgrade this copy or stop it.` |
| Checkpoint store unreachable | `MCPack: the checkpoint store didn't answer within 10 s; the gate won't start without comparing the journal with it.` |
| Behind the checkpoint store | `MCPack: the journal ends at seq 1200, but the checkpoint store's latest checkpoint is seq 1342: an acknowledged tail was lost or an older journal was restored. Restore a backup taken after seq 1342, or accept the gap with mcpack journal accept-truncation.` |

**A damaged journal** (ADR-001 §4.5, board decision 3; T-C5):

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

### 11.2 At run time **[DOCUMENTED]** (wire texts **[PUBLIC, STABLE]**)

| Case | Agent sees | Operator sees |
|---|---|---|
| D9: buffer at its limit, journal failed, durable wait timed out (enforce) | `Refused. (decision dec_…)`, the existing generic refusal; nothing about storage | One error log per minute while it lasts (`MCPack: evidence can't be written (buffer at its limit / journal failed / disk too slow); gated calls are refused.`), `metrics().decisions.refusedD9`, `evidence.atLimit` |
| Approver API under D9 | — | `503 {"error":"journal_unavailable"}`; the hold stays pending |
| Overlayfs warning | — | `MCPack: warning: the journal directory is on overlayfs (a container's writable layer), which is usually lost on redeploy. Mount a volume.` |
| fsync budget warning (R-29) | — | `MCPack: warning: fsync p99 in the journal directory is 31.2 ms (64 samples), so the latency budget here is 63.4 ms, above the 25 ms ceiling. See docs/journal.md (storage).` |
| Copy draining (a newer version takes the journal over; 2026-12-28, piece 22-23) | Generic refusal for new gated calls | `MCPack: a newer version of MCPack is taking over this journal; this copy (writer 3, pid 4121) stops taking new calls, finishes 1 run in flight, and exits.` |
| Copy draining (a higher generation started) | Generic refusal for new gated calls | `MCPack: generation 8 started; this copy (generation 7) stops taking new calls, finishes 1 run in flight, and exits.` |

---

## 12. What the board signs in 19-02

1. **The journal layout and file format** (§1–§2), including the checksum choice (§2.5, recommended (a) CRC-32) and the two-level hash (§2.4), which outside verifiers will depend on.
2. **The evidence record union** (§3): caller and gate records, `role`, tool-less refusals, the gap and clock shapes.
3. **The fifth key, `principal`** (§4), and carried windows at a content-key switch (§5.5).
4. **The manifest** (§5): its fields, including the `hooks` version list (an addition: ADR-001 §4.7 item 10 put hook versions in the fingerprint; the manifest is where the operator states them), and when it is required.
5. **The configuration keys and defaults** (§6), the approver listener's new default socket and standby behaviour (§6.4), and `policyHash` in hex (§7).
6. **`handle.metrics()`** (§8), field by field.
7. **The `mcpack` bin** (§9): commands, flags, exit codes, and the clock-reset mechanism (the reset is performed by the next start, which holds the keys).
8. **The new public exports** (§10), including the two proposed additions.
9. **The messages** (§11).

*Format: 19-02 records the sign-off by changing this file's status to SIGNED OFF with the date and any changes.*
