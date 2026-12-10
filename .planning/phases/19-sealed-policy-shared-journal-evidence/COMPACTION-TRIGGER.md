# Compaction's size trigger: a decision for the board

Item 5 of the 19-15 follow-up. Prepared on `prep/19-compaction-trigger` (from c69053a), not merged: the code, the documented text and the tests wait for the board's decision.

**Question for the board:** replace the size trigger "the journal file passes 64 MiB" with:
- **recommended:** "the journal file has reached 64 MiB and twice the size of the snapshot it starts with";
- **or the alternative:** the same, plus at most one compaction by size every 10 minutes below 1 GiB;
- **or one of the other values** at the end.

The prepared code runs the recommended rule and has the alternative ready; switching is one line.

## The current rule and how it loops

Compaction (D-19-27, §6.1) runs when one of these is due; the compaction duty checks every 5 s:
- the journal file passes 64 MiB;
- an hour has passed since the file started and it holds deleted sealed data;
- a day has passed since the file started.

**The size trigger counts the whole file, and the file starts with the snapshot of the live state.** If the snapshot plus 5 s of writes reaches 64 MiB, the file is over 64 MiB again at the next check. Compaction then runs every 5 s, and each one holds the write lock while it writes the snapshot: about 22 ms plus 5.2 ms per MiB of snapshot on the 19-15 test machine. Every call of every copy waits that long. **Past the loop, the time under the lock grows with the live state, without limit.**

**After the 19-15 follow-up** (ordinary calls no longer leave records in the live state), the loop needs a large live state:

| Call rate | Written per 5 s check | Live state that loops | Lock held per compaction | Time under the lock |
|---|---|---|---|---|
| 100 calls/s | 3 MiB | about 61 MiB or more | about 340 ms | about 7% |
| 1,000 calls/s | 31 MiB | about 34 MiB or more | about 200 ms | about 4% |

An ordinary gated call writes about 6.4 KB (the Gp′d workload). The lock figures were measured with option B.

**What makes 34 MiB of live state:** any one of about 6,000 to 8,500 live holds, 35,000 uncertain calls within 7 days, 30,000 to 40,000 open plans, or 70,000 to 180,000 live window keys (for example per-recipient daily caps across 100,000 recipients a day). The last is the likeliest at scale.

Before the follow-up, every call stayed in the live state for 24 hours. The loop started at about 0.7 calls a second sustained over a day.

## Recommended: twice the snapshot

Compact by size when the journal file has reached 64 MiB **and** twice the size of the snapshot it starts with. The hourly and daily triggers are unchanged. A file that was never compacted has no snapshot, so only its size counts.

**Why it ends the loop:** compaction by size waits until at least as much has been written since the snapshot as the snapshot holds. So the work is paid for by the writes, and a large live state can't bring compaction back at every check.

**Time under the write lock**, the share of time every call may wait behind compaction:

| Live state (snapshot) | 100 calls/s, now | 100 calls/s, recommended | 1,000 calls/s, now | 1,000 calls/s, recommended | 1,000 calls/s: a compaction every |
|---|---|---|---|---|---|
| tens of KB (the usual case after 19-15) | 0.02% | 0.02% | 0.21% | 0.21% | 10.5 s |
| 16 MiB | 0.13% | 0.13% | 1.3% | 1.3% | 7.9 s |
| 34 MiB | 0.4% | 0.36% | **4% (loops)** | 3.6% | 5.6 s |
| 61 MiB | **7% (loops)** | 0.34% | **7% (loops)** | 3.4% | 10 s |
| 256 MiB | **27% (loops)** | 0.32% | **27% (loops)** | 3.2% | 42 s |
| 512 MiB | **54% (loops)** | 0.32% | **54% (loops)** | 3.2% | 84 s |

- **The worst case is about 0.36% at 100 calls/s and 3.6% at 1,000 calls/s, whatever the live state.** Today it has no limit.
- **Below 32 MiB of live state nothing changes:** twice the snapshot is under 64 MiB, so the rule is today's.
- **What it doesn't change, for the board to weigh:** between about 32 and 64 MiB of live state at 1,000 calls/s, compaction still comes every 5 to 10 s, as today. It holds the lock about 190 to 350 ms each time, about 3.5% of the time. That is over 1% of calls, so the 99th-percentile latency at that rate would show those waits. The alternative below brings that case to about 0.1–0.2%.

**Growth between compactions:**
- **Largest file:** 64 MiB or twice the live state, whichever is larger, plus one check's writes (3 MiB at 100 calls/s, 31 MiB at 1,000).
- **For the usual small live state:** 64 MiB, as today, so restarts after a crash read as much as today (under 1 s).
- **Disk:** the journal, and as much again for `journal.kept` while it waits for the sink and the checkpoint store, plus compaction's free-space margin (file size plus 128 MiB).

## The alternative: twice the snapshot, a 10-minute floor and a 1 GiB cap

Compact by size when the journal file:
- has reached 64 MiB and twice the snapshot, **and**
- started at least 10 minutes ago (the last compaction), **unless** it has reached 1 GiB, which skips the 10 minutes.

**How the 10 minutes would be measured:** from the current file's start, which is the last compaction whatever triggered it. Every copy reads it from the same file, so it survives the duty moving to another copy or a restart, and nothing new is stored. Measuring from the last *size* compaction instead would need one more stored field. It would differ only right after an hourly or daily compaction, and those come at most once an hour.

**What it bounds:**
- **Time under the lock:** at most 0.32% at 100 calls/s and 3.2% at 1,000 calls/s. That worst case is reached only with hundreds of MiB of live state (from about 370 MiB at 100 calls/s and 512 MiB at 1,000 calls/s). At 34 MiB it is 0.03% and 0.12%; at 61 MiB, 0.06% and 0.2%.
- **Growth at 100 calls/s:** the 10 minutes bind, about 366 MiB between compactions.
- **Growth at 1,000 calls/s:** the file reaches 1 GiB in under 3 minutes, so the cap governs. Compaction comes about every 2.8 minutes, at about 1 GiB plus one check's writes. Without the cap the file would grow about 3.6 GiB in 10 minutes.
- **The cap** also bounds a restart's read (2.1 GiB took 16.3 s on the test machine, about 7.9 s per GiB) and the disk (plan for about 2.2 GiB free).

**What it costs:** the usual deployment carries larger files. Its live state is tens of KB, and today its file stays at 64 MiB. Under this rule it grows to:
- about 366 MiB at 100 calls/s;
- 1 GiB at 1,000 calls/s.

That means more disk, and restarts after a crash reading up to about 8 s instead of under 1 s. The lock time it saves there is tiny (0.21% down to 0.013% at 1,000 calls/s).

## Other values the board could consider

All figures use the same model: 6.4 KB a call, and a hold of 22 ms plus 5.2 ms per MiB of snapshot.

| Rule | Usual (small) state: largest file | 1,000 calls/s: worst time under the lock | Note |
|---|---|---|---|
| **Recommended:** 64 MiB, ×2 | 64 MiB, as now | 3.6% (about 32 MiB of state) | Smallest change that ends the loop |
| **Alternative:** 64 MiB, ×2, 10 min, 1 GiB | 366 MiB at 100/s, 1 GiB at 1,000/s | 3.2% (512 MiB of state) | 32–64 MiB of state: about 0.1–0.2% |
| ×2 with the floor and a **256 MiB** cap | 256 MiB | 3.3% (128 MiB of state) | Restarts read at most about 2 s; small state at 1,000/s: a compaction every 42 s (0.05%) |
| ×2 with the floor and a **512 MiB** cap | 366 MiB at 100/s, 512 MiB at 1,000/s | 3.2% (256 MiB of state) | Between the two |
| ×2 with a **1-minute** floor and the 1 GiB cap | 64 MiB at 100/s, 366 MiB at 1,000/s | 3.2% | 0.33% at 34 MiB of state |
| **×3**, no floor | 64 MiB, as now | 1.9% | Large states keep 3× their snapshot on disk |
| **×1.5**, no floor | 64 MiB, as now | 6.8% | Too much time under the lock |
| **A floor tied to the hold:** at least 100 times the expected hold since the last compaction (2 s for a small state, 20 s at 34 MiB), ×2, no cap | 64 MiB, as now | 1% by construction | Large states grow to 2× the snapshot or more (2.1 GiB at 512 MiB of state); its per-MiB constant depends on the disk |

## A limit no trigger changes

Each compaction holds the write lock for about 22 ms plus 5.2 ms per MiB of live state (test machine). A trigger decides how often that happens, not how long it lasts. Past about 380 MiB of live state the hold exceeds `durableWaitTimeoutMs`'s 2 s default, so calls waiting through it get the generic refusal. Only a cheaper snapshot write would change that.

## What is prepared

- **`src/journal/compaction.ts`:**
  - the rule (`compactionDue`) and its constants: `COMPACT_AT_BYTES` 64 MiB and `COMPACT_SNAPSHOT_FACTOR` 2, used by both versions; `SIZE_COMPACTION_FLOOR_MS` 10 minutes and `COMPACT_FLOOR_LIFTED_AT_BYTES` 1 GiB, used by the alternative only;
  - **`SIZE_TRIGGER_TWICE_SNAPSHOT`** (recommended, in force) and **`SIZE_TRIGGER_FLOOR_AND_CAP`** (the alternative). `SIZE_TRIGGER` names the one in force, so switching is that line plus the documented text in `docs/journal.md`.
  - a test-only `sizeTrigger` option of the duty, for scaled-down numbers.
- **`src/journal/file-store.ts`:** `compactionStatus().snapshotBytes`, the size of the snapshot the current file starts with (0 for a file never compacted). It is computed from the file's batch index, the same in the compacting copy, a reloading copy and after a restart.
- **`docs/journal.md`, the [DOCUMENTED] trigger text:** the recommended rule, and the room to leave on disk.
- **Tests (`test/compaction.test.ts`):**
  - each rule branch by branch on a fake clock, boundaries included;
  - `snapshotBytes` in each copy and after a restart;
  - a compaction duty over a live state past the threshold (1,600 window keys, the numbers scaled down 256 times, the real 10-minute floor on a fake clock), an hour of traffic per rule:
    - the old rule compacts at every look of the duty;
    - the recommended rule compacts only once the file is twice its snapshot, a handful of times;
    - the alternative also waits the 10 minutes between compactions, and a burst past its scaled cap compacts within them.
  - All three fail with the old one-line rule restored.
- **Unchanged:**
  - the hourly and daily triggers, the kept file, FU-08, the free-space check, the signed format;
  - the journal soak: its files grow about 63 MiB per hour of gate time, so the hourly sealed-data trigger compacts them before the size rule applies. The quick soak passed with each prepared rule: 1 compaction, largest journal 62.8 MiB against its 96 MiB bound;
  - no public API, configuration key, message or metric.
