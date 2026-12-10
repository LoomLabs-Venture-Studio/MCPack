# Compaction's size trigger: a decision for the board

Item 5 of the 19-15 follow-up. Prepared on `prep/19-compaction-trigger` (from c69053a), not merged: the code, the documented text and the tests wait for the board's decision.

**Question for the board:** replace the size trigger "the journal file passes 64 MiB" with the snapshot-relative rule below, or with one of the alternatives at the end.

## The current rule and how it loops

Compaction (D-19-27, §6.1) runs when one of these is due; the compaction duty checks every 5 s:
- the journal file passes 64 MiB;
- an hour has passed since the file started and it holds deleted sealed data;
- a day has passed since the file started.

**The size trigger counts the whole file, and the file starts with the snapshot of the live state.** If the snapshot plus 5 s of writes reaches 64 MiB, the file is over 64 MiB again at the next check. Compaction then runs every 5 s, and each one holds the write lock while it writes the snapshot: about 22 ms plus 5.2 ms per MiB of snapshot on the 19-15 test machine. Every call of every copy waits that long.

**After the 19-15 follow-up** (ordinary calls no longer leave records in the live state), the loop needs a large live state:

| Call rate | Written per 5 s check | Live state that loops | Lock held per compaction | Time under the lock |
|---|---|---|---|---|
| 100 calls/s | 3 MiB | about 61 MiB or more | about 340 ms | about 7% |
| 1,000 calls/s | 31 MiB | about 34 MiB or more | about 200 ms | about 4% |

An ordinary gated call writes about 6.4 KB (the Gp′d workload). The lock figures were measured with option B.

**What makes 34 MiB of live state:** any one of about 6,000 to 8,500 live holds, 35,000 uncertain calls within 7 days, 30,000 to 40,000 open plans, or 70,000 to 180,000 live window keys (for example per-recipient daily caps across 100,000 recipients a day). The last is the likeliest at scale.

Before the follow-up, every call stayed in the live state for 24 hours. The loop started at about 0.7 calls a second sustained over a day.

## The proposed rule

Compact by size when the journal file:
- has reached 64 MiB, **and**
- has reached twice the size of the snapshot it starts with, **and**
- started at least 10 minutes ago (the last compaction), **unless** it has reached 1 GiB, which skips the 10 minutes.

The hourly and daily triggers are unchanged. A file that was never compacted has no snapshot, so only its size and age count.

**How the 10 minutes are measured:** from the current file's start, which is the last compaction whatever triggered it. Every copy reads it from the same file, so it survives the duty moving to another copy or a restart, and nothing new is stored.
- Measuring from the last *size* compaction instead would need one more stored field.
- It would differ only right after an hourly or daily compaction, and those come at most once an hour.

### What it bounds

**Time under the write lock**, the share of time every call may wait behind compaction:

| Live state (snapshot) | 100 calls/s, now | 100 calls/s, proposed | 1,000 calls/s, now | 1,000 calls/s, proposed |
|---|---|---|---|---|
| tens of KB (the usual case after 19-15) | 0.02% | 0.004% | 0.21% | 0.013% |
| 16 MiB | 0.13% | 0.02% | 1.3% | 0.06% |
| 34 MiB | 0.4% | 0.03% | **4% (loops)** | 0.12% |
| 61 MiB | **7% (loops)** | 0.06% | **7% (loops)** | 0.2% |
| 256 MiB | **27% (loops)** | 0.23% | **27% (loops)** | 1.1% |
| 512 MiB or more | **54% (loops)** | 0.32% | **54% (loops)** | 3.2% |

- **The worst case is 0.32% at 100 calls/s and 3.2% at 1,000 calls/s.** It is reached only with hundreds of MiB of live state (from about 370 MiB at 100 calls/s and 512 MiB at 1,000 calls/s), where only the factor holds compaction back.
- **At 34 MiB and 1,000 calls/s it is about 30 times lower than today** (about 12 times at 100 calls/s). Each compaction still holds the lock as long as before (about 200 ms at 34 MiB); there are just far fewer of them.

**Growth between compactions:**
- **At 100 calls/s:** the 10 minutes bind. About 366 MiB is written before each compaction, so the file reaches about the snapshot plus 366 MiB. Today it is 64 MiB.
- **At 1,000 calls/s:** the file reaches 1 GiB in under 3 minutes, so the 1 GiB cap governs, not the 10 minutes. Compaction comes about every 2.8 minutes, at about 1 GiB plus up to one check's writes (31 MiB). Without the cap the file would grow by about 3.6 GiB in 10 minutes.

**What the 1 GiB cap does:**
- it bounds the file at high call rates;
- it bounds what a restart after a crash must read (2.1 GiB took 16.3 s on the test machine, about 7.9 s per GiB);
- it bounds the disk needed: the journal, up to as much again for `journal.kept` while it waits for the sink and the checkpoint store, and compaction's free-space margin (file size plus 128 MiB). Plan for about 2.2 GiB free.

### What it costs

**The usual deployment now carries larger files.** After 19-15 the usual live state is tens of KB and could never loop. Under the current rule its file stays at 64 MiB. Under the proposed rule it grows to:
- about 366 MiB at 100 calls/s;
- 1 GiB at 1,000 calls/s.

That means more disk, and longer restarts after a crash: up to about 8 s at 1 GiB, against under 1 s now. The time under the lock it saves there is tiny, from 0.21% to 0.013% at 1,000 calls/s.

## Alternatives the board could consider

All figures use the same model: 6.4 KB a call, and a hold of 22 ms plus 5.2 ms per MiB of snapshot.

| Rule | Usual (small) state: largest file | 1,000 calls/s: worst time under the lock | Note |
|---|---|---|---|
| **Proposed:** 64 MiB, ×2, 10 min, 1 GiB | 366 MiB at 100/s, 1 GiB at 1,000/s | 3.2% (512 MiB of state) | Ends the loop; small-state files grow |
| Proposed with a **256 MiB** cap | 256 MiB | 3.3% (128 MiB of state) | Restarts read at most about 2 s; compaction every 42 s at 1,000/s with a small state (lock share 0.05%) |
| Proposed with a **512 MiB** cap | 366 MiB at 100/s, 512 MiB at 1,000/s | 3.2% (256 MiB of state) | Between the two |
| **Twice the snapshot only** (no floor, no cap) | 64 MiB, as now | 3.6% (about 32 MiB of state) | Simplest; ends the loop; files stay at 64 MiB for a small state, 2× the snapshot for a large one |
| **Three times the snapshot only** | 64 MiB, as now | 1.9% | Larger files only for large states (3× the snapshot) |
| **1.5 times the snapshot only** | 64 MiB, as now | 6.8% | Too much time under the lock without a floor |
| A **1-minute** floor instead of 10 | 64 MiB at 100/s, 366 MiB at 1,000/s | 3.2% | 0.33% at 34 MiB of state |
| **A floor tied to the hold:** at least 100 times the expected hold since the last compaction (2 s for a small state, 20 s at 34 MiB), no cap | 64 MiB, as now | 1% by construction | Keeps small-state files at 64 MiB; large states grow to 2× the snapshot or more (2.1 GiB at 512 MiB of state); its per-MiB constant depends on the disk |

### The prepared code's view

**The proposed rule does what it is for:** no loop at any live state, and at most 3.2% of time under the lock even at 512 MiB of state and 1,000 calls/s. Its real cost is the larger file for the usual small state.

If the board wants files to stay small for the usual deployment:
- **"twice the snapshot only"** is the smallest change that ends the loop;
- **the proposed rule with a 256 MiB cap** bounds both the lock share and the file.

Each is a change of constants in the prepared code; the tests take the numbers as parameters.

## What is prepared

- **`src/journal/compaction.ts`:**
  - the rule (`compactionDue`) and its constants: `COMPACT_AT_BYTES` 64 MiB, `COMPACT_SNAPSHOT_FACTOR` 2, `SIZE_COMPACTION_FLOOR_MS` 10 minutes, `COMPACT_FLOOR_LIFTED_AT_BYTES` 1 GiB;
  - `SIZE_TRIGGER`, and a test-only `sizeTrigger` option of the duty.
- **`src/journal/file-store.ts`:** `compactionStatus().snapshotBytes`, the size of the snapshot the current file starts with (0 for a file never compacted). It is computed from the file's batch index, the same in the compacting copy, a reloading copy and after a restart.
- **`docs/journal.md`, the [DOCUMENTED] trigger text:** the exact rule, and the room to leave on disk.
- **Tests (`test/compaction.test.ts`):**
  - the rule branch by branch on a fake clock, boundaries included;
  - `snapshotBytes` in each copy and after a restart;
  - a compaction duty over a live state past the threshold (1,600 window keys, the numbers scaled down 256 times, the real 10-minute floor on a fake clock). The old rule compacts at every check. The new one compacts 2 to 6 times in an hour of traffic, each at least 10 minutes apart and only at twice the snapshot. A burst past the scaled cap compacts within the 10 minutes.
  - Both new tests fail with the old one-line rule restored.
- **Unchanged:**
  - the hourly and daily triggers, the kept file, FU-08, the free-space check, the signed format;
  - the journal soak: its files grow about 63 MiB per hour of gate time, so the hourly sealed-data trigger compacts them before the size rule applies. The quick soak passed with the prepared code: 1 compaction, largest journal 62.8 MiB against its 96 MiB bound;
  - no public API, configuration key, message or metric.
