# Compaction's size trigger: the board's decision

Item 5 of the 19-15 follow-up. Prepared on `prep/19-compaction-trigger` (from c69053a), not merged: an independent review tests it first.

## The decision (2026-12-10)

**Compact by size when the journal file has reached 100 MiB and twice the size of the snapshot it starts with, with no time floor and no size cap.**
- **Units:** the board wrote "100mb"; it is read as 100 MiB (104,857,600 bytes), for consistent units. The CTO is confirming with the board.
- **Unchanged:** the hourly trigger (deleted sealed data) and the daily trigger.
- **A file that was never compacted** has no snapshot, so only its size counts.

**In the code:** `SIZE_TRIGGER` (100 MiB, twice the snapshot). The alternatives the board weighed are documented here only. The floor-and-cap rule was built for the decision and removed once the board chose (review, 2026-12-10).

## What 100 MiB changes against 64 MiB

Model: an ordinary gated call writes about 6.4 KB (the Gp′d workload). One compaction holds the write lock for about 22 ms plus 5.2 ms per MiB of snapshot (option B). The duty checks every 5 s. Measured on the 19-15 test machine.

**Caveat (independent review, 2026-12-10):** the hold grows with the number of live records as well as their bytes. The 5.2 ms per MiB was measured with records of about 1 to 1.5 KB. For a live state of small (~690-byte) window records, the review measured about 10.7 ms per MiB on a faster CPU, so for window-heavy live states the times under the lock below are about twice those shown. The review's restart reads, on records of that size, were also a little longer: 2.0 s at 88.5 MiB and 3.4 s at 138 MiB, about 2.3 to 2.5 s at 100 MiB and 3.2 s at 131 MiB.

| | 64 MiB, ×2 | **100 MiB, ×2 (decided)** |
|---|---|---|
| **Largest journal**, usual small live state | 67 MiB at 100 calls/s, 95 MiB at 1,000 | **103 MiB at 100 calls/s, 131 MiB at 1,000** |
| **Restart after a crash**, reading the whole file (measured: 1.25 s at 64 MiB, 1.9 s at 100 MiB of gated calls, warm cache) | up to about 1.3 s / 1.8 s | **up to about 2.0 s / 2.5 s** |
| **Disk to allow** (journal, then compaction's check of the journal's size plus 128 MiB free; `journal.kept` fits in that) | about 260 MiB / 320 MiB | **about 335 MiB / 390 MiB** |
| **Compactions**, usual small live state | every 105 s / 10.5 s | **every 164 s / 16.4 s** |
| **Time under the lock**, usual small live state | 0.02% / 0.21% | **0.01% / 0.14%** |
| **Worst time under the lock** (1,000 calls/s) | 3.6%, at about 32 MiB of live state (a 188 ms hold every 5.2 s) | **3.4%, at about 50 MiB (a 282 ms hold every 8.2 s)** |
| **More than 1% under the lock** (1,000 calls/s; 100 calls/s never passes 0.36%) | from about 12 MiB of live state | **from about 21 MiB** |
| **The loop case:** 34 MiB at 1,000 calls/s (today's rule: every 5 s, 4%) | every 5.6 s, 3.6% | **every 10.8 s, 1.8%** |
| **The loop case:** 61 MiB at 100 calls/s (today's rule: every 5 s, 6.8%) | every 100 s, 0.34% | **every 100 s, 0.34%** |

**In short:**
- **Where it helps:** live states below 50 MiB compact less often, with less time under the lock; between about 12 and 35 MiB at 1,000 calls/s, that time roughly halves.
- **The cost:** a larger file. A restart reads up to about 0.7 s more, and the disk needs about 70 MiB more.
- **Unchanged from 64 MiB:** from 50 MiB of live state up, twice the snapshot decides, so the two thresholds give the same figures.
- **The worst case stays about 3.4%:** it moves to a larger live state, with longer but rarer holds. At over 1% of the time, those holds would show in the 99th-percentile latency at 1,000 calls/s.

## The rule it replaces, and how that loops

Today compaction runs by size when the journal file passes 64 MiB.

**The size trigger counts the whole file, and the file starts with the snapshot of the live state.** If the snapshot plus 5 s of writes reaches 64 MiB, the file is over 64 MiB again at the next check. Compaction then runs every 5 s, holding the write lock each time. After the 19-15 follow-up (ordinary calls no longer leave records in the live state), that happens from about 61 MiB of live state at 100 calls/s, or 34 MiB at 1,000 calls/s. Past the loop, the time under the lock grows with the live state, without limit: 27% at 256 MiB, 54% at 512 MiB.

**What makes 34 MiB of live state:** any one of about 6,000 to 8,500 live holds, 35,000 uncertain calls within 7 days, 30,000 to 40,000 open plans, or 70,000 to 180,000 live window keys (for example per-recipient daily caps across 100,000 recipients a day).

## The rule in force

Compaction by size waits until the file has reached 100 MiB, and until at least as much has been written since the snapshot as the snapshot holds. So the work is paid for by the writes, and a large live state can't bring compaction back at every check.

| Live state (snapshot) | 100 calls/s: today | 100 calls/s: in force | 1,000 calls/s: today | 1,000 calls/s: in force | 1,000 calls/s: a compaction every | Largest file (1,000 calls/s) |
|---|---|---|---|---|---|---|
| tens of KB (the usual case) | 0.02% | 0.01% | 0.21% | 0.14% | 16.4 s | 131 MiB |
| 16 MiB | 0.13% | 0.08% | 1.3% | 0.76% | 13.8 s | 131 MiB |
| 34 MiB | 0.4% | 0.18% | **4% (loops)** | 1.8% | 10.8 s | 131 MiB |
| 50 MiB | 1.2% | 0.34% | **5.6% (loops)** | 3.4% | 8.2 s | 131 MiB |
| 100 MiB | **11% (loops)** | 0.33% | **11% (loops)** | 3.3% | 16.4 s | 231 MiB |
| 256 MiB | **27% (loops)** | 0.32% | **27% (loops)** | 3.2% | 42 s | 543 MiB |
| 512 MiB | **54% (loops)** | 0.32% | **54% (loops)** | 3.2% | 84 s | 1,055 MiB |

- **The worst case is about 0.34% at 100 calls/s and 3.4% at 1,000 calls/s, whatever the live state.** Today it has no limit.
- **Largest file:** 100 MiB or twice the live state, whichever is larger, plus up to one check's writes (3 MiB at 100 calls/s, 31 MiB at 1,000).

## The alternative not chosen: a 10-minute floor and a 1 GiB cap

As presented to the board, with 64 MiB. Compact by size when the file:
- has reached 64 MiB and twice the snapshot, **and**
- started at least 10 minutes ago (the last compaction), **unless** it has reached 1 GiB, which skips the 10 minutes.

**How its 10 minutes would be measured:** from the current file's start, which is the last compaction whatever triggered it. Every copy reads it from the same file, so it survives the duty moving to another copy or a restart, and nothing new is stored. Measuring from the last *size* compaction instead would need one more stored field. It would differ only right after an hourly or daily compaction, and those come at most once an hour.

**What it bounds:**
- **Time under the lock:** at most 0.32% at 100 calls/s and 3.2% at 1,000 calls/s, and only with hundreds of MiB of live state. At 34 MiB it is 0.03% and 0.12%.

**What it costs:** the usual deployment carries larger files. They grow to about 366 MiB at 100 calls/s, and to 1 GiB at 1,000 calls/s, where the cap governs and compaction comes every 2.8 minutes. A restart after a crash would then read up to about 20 s at 1 GiB of gated calls, and the disk would need about 2.2 GiB free.

## Other values considered

Same model. The 64 MiB rows are the values as first presented.

| Rule | Usual (small) state: largest file | 1,000 calls/s: worst time under the lock | Note |
|---|---|---|---|
| **In force:** 100 MiB, ×2 | 103 MiB at 100/s, 131 MiB at 1,000/s | 3.4% (about 50 MiB of state) | The board's decision |
| 64 MiB, ×2 | 67 MiB / 95 MiB | 3.6% (about 32 MiB of state) | First recommendation |
| **Alternative:** 64 MiB, ×2, 10 min, 1 GiB | 366 MiB / 1 GiB | 3.2% (512 MiB of state) | 32–64 MiB of state: about 0.1–0.2% |
| ×2 with the floor and a 256 MiB cap | 256 MiB | 3.3% (128 MiB of state) | Restarts read at most about 5 s |
| ×3, no floor | as the threshold | 1.9% | Large states keep 3× their snapshot on disk |
| ×1.5, no floor | as the threshold | 6.8% | Too much time under the lock |
| A floor of 100 times the expected hold, ×2, no cap | as the threshold | 1% by construction | Its per-MiB constant depends on the disk |

## A limit no trigger changes

Each compaction holds the write lock while it seals and writes the snapshot, so the hold grows with the live state. A trigger decides how often that happens, not how long it lasts. Calls that wait through a hold longer than `durableWaitTimeoutMs` (default 2 s) get the generic refusal.

**How large a live state reaches 2 s:**
- **Small window records (~690 bytes):** about 5.9 ms plus 10.7 ms per MiB, measured by the independent review on a fast desktop CPU (5.6 GHz). That reaches 2 s near **186 MiB** of live state, about 280,000 records. On a CPU half as fast it would be near 95 to 100 MiB.
- **Larger records (~1 to 1.5 KB):** about 22 ms plus 5.2 ms per MiB on the 19-15 machine, reaching 2 s near 380 MiB. That was this note's earlier figure; it is optimistic for small-record states.

The size trigger doesn't introduce this: the old 64 MiB rule had the same hold, and hit it every 5 s once it looped.

**Carry item: incremental compaction (Phase 20).** Writing the snapshot in parts, so the hold no longer grows with the whole live state.

## What is prepared

- **`src/journal/compaction.ts`:**
  - `COMPACT_AT_BYTES` is **100 MiB**, with `COMPACT_SNAPSHOT_FACTOR` 2;
  - `SIZE_TRIGGER`, the rule; nothing of the alternatives is in code;
  - a test-only `sizeTrigger` option of the duty.
- **`src/journal/file-store.ts`:** `compactionStatus().snapshotBytes`, the size of the snapshot the current file starts with (0 for a file never compacted). It is computed from the file's batch index, the same in the compacting copy, a reloading copy and after a restart.
- **A warning when low disk space skips a due compaction** ([DOCUMENTED]; the review found the skip silent). It is logged once when the skip starts, then at most once an hour while it lasts:
  > MCPack: warning: compaction is due but skipped: the journal's filesystem has … free, and compaction needs the journal's size (…) plus 128 MiB. The journal keeps growing until there is room; with under 64 MiB free, gated calls are refused. Free some space or move the journal to a larger disk. This warning repeats at most once an hour while it lasts.
- **`docs/journal.md`:**
  - the [DOCUMENTED] trigger text: the decided rule, the disk to allow (about 400 MiB for the usual live state) and the restart read (about 2 to 2.5 s per 100 MiB of gated calls);
  - the warning's line;
  - how long one compaction holds the write lock.
- **Tests (`test/compaction.test.ts`):**
  - the rule branch by branch on a fake clock, boundaries included (at 100 MiB, a 50 MiB snapshot is exactly half);
  - `snapshotBytes` in each copy and after a restart;
  - a compaction duty over a live state past the threshold, with the threshold the constant's value scaled down 256 times (400 KiB):
    - Each look of the duty must do exactly what the rule says.
    - The number of compactions in an hour must lie within the bounds the rule gives for the bytes written.
    - The old rule compacts at every look; the rule in force 4 times in the hour.
  - Both rule tests fail with the old one-line rule restored.
  - **The independent review's T1 to T4**, ported and credited: a snapshot of several batches; a torn tail right after a compaction; the kept file settled, then a live state that shrinks; the duty moving to a copy that hasn't caught up.
  - **The low-disk warning:** its rate limit on a fake clock, and its exact text.
- **The journal soak's bound, derived from the rule:** the larger of 100 MiB and twice a 2 MiB live state, plus 32 MiB of slack, so **132 MiB (it was 64 + 32 = 96 MiB)**.
  - The live-state bound is checked after the run.
  - The harness now also reads the file's size just before each look of the duty. Before, it read only after the look, missing the peak a compaction removes.
  - The quick soak's files grow about 1 MiB per 1,000 calls, so the size rule compacts them at about 100 MiB. Quick soak: largest journal 101.5 MiB, largest snapshot 0.9 MiB, PASS.
- **Unchanged:** the hourly and daily triggers, the kept file, FU-08, the free-space check itself, the signed format. No public API, configuration key or metric. One new message: the low-disk warning above.
