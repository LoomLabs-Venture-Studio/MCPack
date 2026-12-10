---
phase: 19-sealed-policy-shared-journal-evidence
plan: 17
status: complete (Task 1, and the board-operated Task 2 on 2026-12-10); F-1 and its residual fixed (b3b8508, 9a0e606)
board_run: done 2026-12-10 (RC19-1, RC19-3, RC19-4, RC19-5, RC19-6 PASS; RC19-2 WAIVED, Cursor not installed)
requirements: []
---

# 19-17 Summary: the real-client test server, self-check and runbook (Task 1), and the board's run (Task 2)

Branch `feature/19-17-real-clients`, from local `feat/19-sealed-journal` at a5fb6e9, with `feat/19-sealed-journal` merged in at 85b854e (CTO, at "go"), at b3b8508 (F-1's fix, the second "go") and at 9a0e606 (F-1's residual fix, CL-1, 19-16 and MC-5: the code for the board run). Node 22.23.3. Task 2, the board's run, is done (last section).

**The board-operated part is complete.** The board ran the clients on 2026-12-10; the CTO prepared the run, scored it and tore it down (Desktop's config restored, the Claude Code entry removed, `~/mcpack-rc19` reset). I didn't operate a client, change a client configuration or run `mcpack-approve approve` against the board's deployment. The other approvals in this summary are the self-check's, on its own temporary deployments. I recorded the results from the board's record files, then deleted them (runbook section 10).

| Commit | What |
|---|---|
| f0ce409 | `merge(19-17): feat/19-sealed-journal at 85b854e (19-15, FL-3 under D-19-46)` |
| 85015a4 | `test(19-17): RC19 test server: copies of one deployment on the durable journal` |
| 9792baa | `test(19-17): self-check for the RC19 server` |
| cbfb89d | `docs(19-17): runbook for the board real-client run (RC19-1 to RC19-6)` |
| f865d14 | `test(19-17): RC19 server: takeovers in the status and the log; --reset waits for launchers` |
| 6427662 | `test(19-17): self-check: the duties history (A32, finding F-1), the holder at the kill` |
| 64557f6 | `docs(19-17): runbook: the first seconds (finding F-1), refusal rule IDs, evidence timing` |
| c9e2fa0 | `merge(19-17): feat/19-sealed-journal at b3b8508 (F-1 fixed: a takeover needs the same stale heartbeat seen twice)` |
| 0d2cff2 | `test(19-17): self-check: A32 guards F-1 after its fix; comments to the fixed takeover rule` |
| 3f7fdc4 | `docs(19-17): runbook: F-1 workarounds removed; takeover times stated` |
| 0770dad | `merge(19-17): feat/19-sealed-journal at 9a0e606 (F-1 residual fixed, CL-1, 19-16, MC-5)` |
| 5bd459f | `test(19-17): harness comments name the F-1 residual fix (9a0e606)` |
| a77f009 | `docs(19-17): runbook troubleshooting names both F-1 fixes` |
| 8bb120f | `docs(19-17): board run results in the runbook (RC19-1 to RC19-6)` |
| (this) | `docs(19-17): summary with the board's results; Task 2 complete` |

**Changes.** Only the plan's three files, plus this summary. No `src/` or `packages/` change of mine: the diff from 9a0e606 is the three files (F-1's fixes in `src/journal/duties.ts` came with the merges). No new dependency, no environment variable, no client configuration, no deployment. `tsconfig.test.json` already covers `test/`, so `npm run typecheck:test` checks both scripts.

**The merges.**
- **b3b8508** brought F-1's fix (02725ec), the T-J3 and T-M7 race fixes (531520e), the 19-17 carry in the outline, and an MC-5 test report.
- **9a0e606** brought F-1's residual fix (below), CL-1 (a clean shutdown writes the clock records the gate logged), 19-16 (durable latency in CI) and MC-5 (compaction's write-lock holds recorded; MC-5 with compaction off). None of it touches this plan's files.
- **Still to come, per the CTO:** a sign-in key-cache fix and a clock-reset fix may land before the board runs. Neither touches rc19's paths; the CTO will say if a rerun is needed.

## `test/harness/rc19-server.ts`

`rc18-server.ts` on the durable journal, without the per-copy socket flag (C1). Run as `npx tsx test/harness/rc19-server.ts [--dir <path>] [<command>]` from the repository root.

**The deployment directory** is `--dir`, or `~/mcpack-rc19` by default. Every copy started on it, by any client, is a copy of one deployment. The first copy makes it (0700):

| Path | What |
|---|---|
| `keys.json` | The five deployment keys (0600), generated once. Made with link-into-place, so two copies starting at once never read a half-written file. A `fileKeyProvider`, so every copy and every restart has the same keys and no copy switches the journal's keys (19-15) |
| `approver.token` | The developer approver's token (0600), generated once |
| `manifest.json` | Deployment `mcpack-rc19`, generation 1, the rulebook (enforce mode refuses an inline one), and the three tools' pins (`manifestToolEntry`, upstream `local`). Every copy writes the same bytes (temporary file and rename) and pins `loadManifest(…).hash`, which `mcpack manifest hash` also prints (self-check A5) |
| `journal/` | `config.journal.dir` |
| `journal/evidence/` | The default reference file sink. `evidence.sink` is left unset on purpose: only the default gets 19-12's reopening sink and its drain-lock rule |
| `journal/approver/approver.sock` | The deployment's socket (§6.4) |
| `rc19.log` | The run log (0600), one file for every copy |
| `runs.jsonl` | Every no-op run from every copy: tool, trigger, hold ID, writer, pid |
| `copies/<pid>.json` | Each live copy's status: writer, listener `active` or `standby` and its epoch, duties held, takeovers made, client, calls. Removed at a clean stop |

A directory holding anything the server doesn't make, without its marker file, is refused.

**Tools and rulebook.**
- `deploy_service` and `send_email` as rc18 (plan-gated; prod held by `deploy.prod` for `release-manager`; recipients counted).
- **`restart_service(service)`:** `needsPlan: false`, under the rolling cap `restart.cap`: 2 calls an hour across the deployment.
- Plan caps as rc18.

**Identity and config.**
- `identity.static` is `rc19-agent` (role `agent`), the same in every copy and client.
- The developer approver is `rc19-approver` (role `release-manager`).
- One `holdEvents` subscriber logs each event in the copy that holds the events duty.
- `holdPrompt: 'none'`.
- Built with `assemble` and `startAssembled`, as `createMCPackServer` does, so a stop can await `journal.close()` (observation O-1). No test seam: no injected store, and tmpfs is refused as in production.

**The run log.** Every line is tagged `w<writer> p<pid>`.
- `copy`: starting, started (writer, pid, generation, node, manifest hash), ready, stop and stopped (`duties given up, journal closed`).
- `duty`: `listener ACTIVE: this copy (writer N, pid P) holds the listener duty …` or `listener standby: …`, at the start and at every change; the duties held; `takeovers by this copy: …`.
- `client`, `list`, `call`, `answer`: the wire tap, as rc18's, passive (every byte forwarded unchanged).
- `run`, with the deployment's `totals` from `runs.jsonl`.
- `hold`: hold events.
- `mcpack`: MCPack's own stderr lines (teed; stderr itself unchanged).

**Board commands** (in this file, so the plan's three files stay three):

| Command | What it does |
|---|---|
| `--status` | The copies: writer, pid, listener, calls, duties, takeovers, client; GONE for a dead copy's file; whether the socket answers (`GET /v1/health`, as the listener's own probe); the listener holder; which copies served calls |
| `--check` | The evidence check after a case. Read-only, safe while copies run (complete batches only) |
| `--kill-listener` | SIGKILL the live copy whose status says `active`; poll until another copy is active and the socket answers; PASS within 7.5 s (one 5 s retry plus 2.5 s, as DU-6). Both moments go into the log, tagged `board` |
| `--reset` | Remove the directory. Refused at once while a copy's status shows it alive; any other process still serving the directory (`/proc` argv and cwd) gets 10 s to exit. Needs the marker file |
| `--print-config` | The PowerShell smoke test, the Desktop/Cursor `mcpServers` entry (`wsl.exe -d $WSL_DISTRO_NAME -e bash -c …`) and the `claude mcp add` line, with this machine's absolute repository path. It refuses paths that would need quoting |

What `--check` does:
1. **`mcpack journal verify <dir> --json`, in process.** Also `--checkpoints journal/evidence/checkpoints.jsonl` once that file exists.
2. **The sink's evidence files through `verifyEvidenceChain`,** with the journal's first hash setting. Contiguous from evidenceSeq 1, every hash recomputed, and caught up with the journal's last evidenceSeq. When the sink is behind it says so ("run --check again").
3. **`role` on every caller record** (board Q6a).
4. **`runs.jsonl`:** no hold ran twice; prod never ran without an approval.
5. **The record:** writer records, the listener duty record, plans (used against limits), holds (status, rules, runs), runs, and every evidence record in one line.

Exit 0 only when every verdict passes.

## `test/harness/rc19-self-check.ts`

`npx tsx test/harness/rc19-self-check.ts`.

**How it runs.**
- It starts copies as a client does: `npx tsx test/harness/rc19-server.ts --dir <temp>`, through the SDK's `StdioClientTransport`.
- Each run uses its own `mkdtemp` directory under the OS temp directory, all removed at the end. It never touches `~/mcpack-rc19` (Z3).
- It approves through `mcpack-approve --journal` (in process, and the built bin for `list`). It runs the board's `--status`, `--check`, `--kill-listener` and `--reset` exactly as the board will.
- It refuses to start while any RC19 server runs, or before `npm run build`.

**Run A (RC19-1, T-M8, C1).**
- Two copies start at once on 2025-11-25 clients. The run waits until the duties settle: each held by one copy, the listener answering from its holder.
- Then it checks:
  - the log names each copy's writer and listener state;
  - modes are right, there is one socket at §6.4's path, and the token is never on stderr;
  - both copies pin the hash `mcpack manifest hash` prints;
  - `tools/list` is right on both, and `--status` reports correctly.
- **The RC19-1 flow goes through the copy without the listener:**
  - search, PLAN_REQUIRED, declare, staging, prod held, a check-back still held;
  - `--journal` list, show and approve through the other copy's socket;
  - the stored result through both copies;
  - prod ran once, on approval.
- **Budgets across copies:**
  - a plan of 2 used through both copies refuses the third and fourth call (`Refused: this call would exceed the plan limits.`);
  - the rolling cap refuses the third and fourth `restart_service` (`Refused.`);
  - an email plan declared in one copy, used in the other, counts 2 recipients.
- **Hold events** are delivered once each.
- **The log** shows clients, calls, answers, one run on approval, the deployment's totals, and two copy starts.
- **`--check`** passes, with the plans' usage, the hold, approval evidence (`static`, not self) and both refusal records (`plan.over_limits` and `quota.rolling_cap`). The built `mcpack journal verify` exits 0.
- **A32:** each of the five duties was claimed once (epoch 1) while both copies lived, read from the journal's `mcpack/duty/*` records. On failure it prints the claim history and the log's duty lines (finding F-1).

**Run B (RC19-4, T-M6).**
- It waits for one listener, then runs `--kill-listener`.
- Then it checks:
  - the takeover is within 7.5 s;
  - the killed copy is gone, and the survivor holds all five duties;
  - `--status` shows GONE and the new holder, and the log shows the `board` lines;
  - a new hold approved through the new holder runs once, with its hold events;
  - `--check` passes.

**Run C (RC19-5, H-6).**
- A hold is made, then the last copy stops (stdin closed: duties given up, journal closed, status file removed).
- `mcpack-approve` is refused with no copy running.
- Two new copies start with higher writer numbers, and their duties settle.
- The old hold is approved, runs once, and the check-back through a new copy has the stored result.
- `--check` passes while they run, with 4 writers, and the built verify exits 0.
- `--reset` is refused while they run. After both stop cleanly, `--reset` removes the directory.

**Run D (C2).**
- A 2026-07-28 client: the SDK probes the era on a short-lived copy, then starts the real one.
- The log shows two copy starts and the probe gone. The real copy listens.
- A hold runs once, `--check` passes, and SIGTERM stops the copy cleanly.

**Afterwards:** no RC19 server process (Z1), no temporary deployment (Z2), and the board's directory as it was (Z3).

**83 checks.** Timeouts: 60 s per request, 30 s per wait, 10 minutes overall.

## The runbook (`19-RC-real-clients.md`)

It follows 18-RC's structure:
- values the CTO fills in;
- what this checks;
- 1, the server; 2, before the runs (`npm ci`, build, self-check, `--print-config`, reset, versions); 3, finding the copies, the holder and the log; 4, approving; 5, the prompts; 6, client setup (smoke test; 6.1 Desktop, 6.2 Cursor, 6.3 Claude Code); 7, the cases; 8, the evidence check and reset; 9, results; 10, teardown;
- troubleshooting.

**Paths and commands.**
- `<repo>` appears only in the values table and section 2's `cd`. Every other path is `~`-relative or relative to the repository.
- Hold IDs go through `HOLD=$(… list --status pending … | awk …)` with an `echo` check, so no `<hold_id>` (18-20 finding 5).
- The client entries come from `--print-config` on the board's machine.

**Greps.** The plan's verify greps pass: all six case IDs are present, and there is no home or user directory path and no per-copy socket flag. Task 2's results grep counts 0 now: six `PENDING` rows.

**Values the CTO fills in.**
1. `<repo>`: the checkout path in WSL (the `cd` line).
2. The branch or commit to check out.
3. The client entries and the smoke test, from `npx tsx test/harness/rc19-server.ts --print-config` on the board's machine (absolute path and WSL distribution).
4. Where this Desktop build keeps `claude_desktop_config.json` (18-20: under `%LOCALAPPDATA%\Claude-Data\` for the Store build).
5. Where Cursor keeps `mcp.json`.
6. RC19-3: the plan handle Desktop's agent prints, pasted into the Claude Code prompt.
7. Optionally, a hold ID written out in `approve` (the runbook uses `$HOLD`).

**The cases** (pass thresholds from 19-PLAN-OUTLINE §5; every case ends with `--check` and `mcpack journal verify`):

| Case | Client | Pass when |
|---|---|---|
| RC19-1 | Claude Desktop, two instances | Tools in the chat; one run (staging as called, prod on approval); the check-back returns the stored result; two writers in one journal (`--status`, `--check`); the evidence check passes |
| RC19-2 | Cursor, two copies | As RC19-1 (if Cursor starts one copy, recorded for the board) |
| RC19-3 | Desktop and Claude Code, one deployment | A plan of 2 (Desktop declares, one deploy each client; the third refused `plan.over_limits`), and the rolling cap of 2 (one `restart_service` each; the third refused, `quota.rolling_cap`): one budget across clients and copies |
| RC19-4 | Claude Desktop | `--kill-listener` PASS (another copy answers within 7.5 s); a new hold approved through the new holder runs once; the evidence check passes |
| RC19-5 | Claude Desktop | A hold pending across a full quit and restart; approved after; runs once; the check-back through a new copy has the stored result |
| RC19-6 | Claude Code, one copy | As RC19-1 with one live copy (a probe copy, if any, started and gone): the control |

## Product finding F-1: two copies starting at once both claimed a duty (fixed at b3b8508 and 9a0e606)

**What happens.**
1. Copy A takes a duty's OS lock and, before its first heartbeat, catches up and reads the epoch record.
2. Copy B finds the lock busy and **the heartbeat file missing**, and takes the duty over at once.
3. A then claims the next epoch through the lock. Under 19-12's CTO decision 1 ("the duty lock wins"), both copies hold the duty until the takeover holder's next retry (5 s), when it sees the newer epoch and gives the duty up.

**For the listener:**
- the takeover holder binds the socket first;
- it gives the duty up about 5 s later;
- the lock holder binds at its next heartbeat, about 1 s after that.

So the listener moves once with no copy dying, and for about a second no copy answers on the socket.

**Seen with** the listener, sweep, compaction and drain duties. The `takeovers` counter in `metrics().duties` counts each one, so it is the takeover branch, not a lock failure.

**The cause.** `src/journal/duties.ts`, `retry()`, the busy-lock branch (lines 431-437 at 85b854e):

```ts
const beatAt = await hb.mtimeMs(heartbeatFile(options.journalDir, slot.name));
if (beatAt !== null && wallNow() - beatAt <= livenessMs) return;
await claim(slot, record, version, true);
```

- `mtimeMs` returns `null` for a missing file, so a missing heartbeat counts as stale.
- The heartbeat file is first created in `claim()`, after `tryLock()`, `store.catchUp()` and `readRecord()`. So at a deployment's first start there is a window where the lock is busy and the file is missing.
- 19-12 says a takeover needs a busy lock **and a heartbeat over 15 s old**, and DU-1 says "nobody takes over within the liveness timeout". Both are broken here.

**How often, before the fix.**

| Where | Result |
|---|---|
| Isolated reproduction, below (load 0.6–2.0) | 10 of 15 starts |
| The self-check's A32, after it was added | 5 of 10 runs (1 of 4, then 4 of 6; failing only A32) |

The trigger is two copies starting at once, which is exactly what Claude Desktop and Cursor do at every start.

**Reproduction**, from the repository after `npm run build`, with Node 22.23.3:

```bash
for i in $(seq 1 15); do
  T=$(mktemp -d "${TMPDIR:-/tmp}/mcpack-rc19-check-XXXXXX")
  (sleep 9 | npx tsx test/harness/rc19-server.ts --dir "$T" >/dev/null 2>&1 &)
  (sleep 9 | npx tsx test/harness/rc19-server.ts --dir "$T" >/dev/null 2>&1 &)
  sleep 8; echo "start $i: $(grep -h 'takeovers by this copy' "$T/rc19.log" | sed 's/.*duty *//' | tr '\n' ';')"
  sleep 2; rm -rf "$T"
done
```

Any non-empty line is F-1. Or run the self-check: A32 fails with the claim history, for example (run of 01:28):

```
journal: 01:28:34.385Z listener epoch 1 claimed by writer 1
journal: 01:28:34.411Z listener epoch 2 claimed by writer 2
log: … w1 … takeovers by this copy: listener 1
```

**Impact, before the fix.**
- **Safe as 19-12 designed it:**
  - commits are fenced by the epoch;
  - a takeover holder without the lock doesn't write the local sink or `checkpoints.jsonl` (19-12 deviation 3);
  - approvals in the self-check succeeded inside the window.
- **Visible on real clients:**
  - in the first seconds after Desktop or Cursor opens, `--status` can show the listener moving;
  - an approval in the second without a listener fails with "the socket doesn't answer" (retrying works);
  - RC19-4 would kill the wrong copy if run in that window.
- **Until the fix,** the runbook told the board to wait about 10 s after a client opened and treated an A32-only failure as a question for the CTO. Both were removed after the fix (3f7fdc4).

**The CTO's decisions.** Fix F-1 before the board runs (the 19-12 engineer). A32 stays a failing check, not a note.

**The fix** (02725ec, merged into the phase branch at b3b8508; not mine):
- A standby remembers what it saw while the lock was busy: the epoch record's version and the heartbeat's time.
- It takes over only when the heartbeat is stale or missing, and that same pair was already seen at an earlier try at least two heartbeats before. A copy that has just taken the lock touches the heartbeat and writes its epoch within that time, so the pair changes; a paused holder's stays still.
- A paused holder is still taken over, within the liveness timeout plus one retry (about 20 s).
- The path where a dead holder frees its OS lock and a standby gets it at its next retry is unchanged. RC19-4's 7.5 s line (one 5 s retry plus 2.5 s) for a SIGKILLed holder therefore stands.

**After the fix,** on this branch (c9e2fa0):
- **The isolated reproduction above, 40 two-copy starts** (15 with an 8 s window, then 25 with 12 s; load 1.6 to 4.9):
  - the listener never moved: one `listener ACTIVE` line and epoch 1 in every start;
  - **one takeover in 40 starts:** start 4 of the first 15. Writer 2 recorded `takeovers {compaction: 1}` with both copies alive. The 25 further starts, run to capture its timeline, saw none.
  - **A residual for the 19-12 engineer** (since fixed, below). In a new deployment, a takeover needs the heartbeat still missing at two tries at least two heartbeats (2 s) apart. That would mean a holder that took more than about 2 s, under load, between taking the compaction lock and its first heartbeat (`store.catchUp()` and `readRecord()` come in between). Nothing outside `duties.ts` takes the compaction lock; only the drain lock is taken directly, for startup's extend.
- **The self-check:** 3 runs of 3 in the gate chain with A32 passing (Gates).

**The residual fix** (9a0e606, the 19-12 engineer's; merged at 0770dad):
- A copy writes a duty's heartbeat in the same step that takes its lock, before its catch-up and its epoch, then every second while it claims or holds the duty, whatever the duty's work is doing.
- A busy lock with no heartbeat is a copy taking it right now, and is never taken over.
- A takeover still needs a heartbeat that exists, is older than the liveness timeout, and stayed the same (with the epoch record's version) across two tries at least two heartbeats apart; one more try must still find the lock busy.
- So a paused holder is taken over within the liveness timeout plus one retry (about 20 s), and a killed one is replaced through its freed lock at the next retry (within 5 s; RC19-4's 7.5 s line stands).

**After the residual fix,** on this branch (0770dad): the isolated reproduction, 40 two-copy starts with a 12 s window (load 0.86 to 6.86). No takeover of any duty; two copies and exactly one `listener ACTIVE` line in every start.

## Other observations (no fix made; for 19-18 or Phase 20)

- **O-1. A public-API server can't wait for its journal to close.** `handle.destroy()` is synchronous and only starts the close (`void journal?.close()`: duties stopped, store flushed, locks released). A public-API stdio server that exits right after `destroy()` can cut that short.
  - The locks are freed by the OS, and a torn tail is repaired by the next start, so it is safe.
  - The harness uses `startAssembled` to await `assembled.journal.close()`.
  - Docs, or a `destroy()` that returns a promise.
  - **CTO:** on the 19-18 list (public API, a Phase 20 candidate).
- **O-2. After the last copy stops, the sink can be behind until a copy runs again.** A copy that stops cleanly doesn't send evidence another copy wrote in the last few seconds: the drain's sender catches up on other copies' evidence at its 5 s retry (19-12 deviation 6), and not before its shutdown.
  - After every copy stops, the sink stays behind the journal (1 to 4 records here) until a copy runs again. The evidence is durable in the journal.
  - The runbook and the self-check run `--check` while a client is open.
  - Docs, or a final catch-up in the drain's clean stop.
  - **CTO:** on the 19-18 docs list; the CTO asks whether a final drain on close is cheap.
- **O-3. The authorized record comes before the approval record.** A run on approval's `authorized` record comes before its `approval` record in the evidence chain (for example #8 `authorized` at .974, #9 `approval` at .973), in every run. Not checked against 19-FORMAT-DRAFT §3; flagged in case the order matters to an auditor.
- **O-4. Evidence wording the board will see.**
  - A check-back is recorded `denied … rules=hold.check_back`, also when it returns the stored result.
  - A rolling-cap refusal is `quota.rolling_cap` (the cap's own ID isn't in the record).
  - A plan-limit refusal is `plan.over_limits`.
  - The runbook explains each, so the board doesn't read them as failures.
- **O-5. The fsync warning.** On this machine every start warns that fsync p99 is 13 to 15 ms (budget 27 to 32 ms, above the 25 ms ceiling). Expected on WSL2; the runbook says a warning isn't a failure.

## Deviations and choices (for the CTO to confirm)

1. **`restart_service` and its rolling cap (`restart.cap`, 2 an hour).**
   - The brief asked for "a quota", and T-M1 covers a plan's quota and a rolling cap.
   - RC19-3 keeps the outline's plan quota of 2 as part 1 and adds the cap as part 2, which needs no plan handle passed between clients.
2. **The board commands live in `rc19-server.ts`** (`--status`, `--check`, `--kill-listener`, `--reset`, `--print-config`), to stay within the plan's files. They replace grep pipelines and pasted PIDs and IDs (18-20 finding 5). `--print-config` is the plan's "one-time step that prints the absolute paths".
3. **Internals as rc18 used them** (`assemble`, `startAssembled`), so a stop awaits the journal's close (O-1). The configuration is what `createMCPackServer` receives.
4. **The deploy prompt drops 18-RC's email step:** no RC19 pass rule uses it. `send_email` is still served, and its count is in the self-check (A23).
5. **Commit types are `test` and `docs`,** as briefed; the plan's context says `feat`/`test`.
6. **The plan's Task 1 verify also runs `npm run test:coverage` and the oidc gate.** Not run: no `src/` or `packages/` change of mine. **CTO:** skip.
7. **My first account of a C14 failure was wrong.** I took it for slow launcher processes; it was F-1 moving the listener during run A, so run B killed a different copy than the self-check assumed. Run B now reads the holder when it kills. The `--reset` launcher wait stays: it is harmless and helps a board that resets right after quitting.

## ADR change log (D-19-37)

None. 19-17 adds no type, config key or public API. It uses existing internals and public exports: `assemble`, `startAssembled`, `servingSurface`, `fileKeyProvider`, `manifestToolEntry`/`loadManifest`, `runMcpackCli`, `runApproveCli`, `inspectJournal`, `verifyEvidenceChain`, `metrics().duties`.

## Gates (Node 22.23.3)

**After "go"** (85b854e merged at f0ce409):
- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass.
- `npm run check:invisible` passes: 553 files clean, the new files staged.
- **The rc19 self-check, three in a row** (first version, 80 checks, without A32), each `80 passed, 0 failed`, about 22 s each, at 01:02–01:04. No timing reruns.
- **The rc18 self-check:** 90 passed, 0 failed.

**After that,** three extra runs looked for intermittent failures, then a set of diagnostic runs reproduced what they found:
- **Run 4 failed C12 only:** the harness ran `--check` after the copies stopped (O-2). The first development run's D9 was the same fault.
- **Runs 5 and 6 failed in run B:** F-1 had moved the listener, so the self-check killed a different copy than it assumed.

Both are fixed in the harness (6427662). F-1 itself is now checked by A32.

**Before the fix, on 64557f6:**
- typecheck, typecheck:test and build pass; `check:invisible` is clean (553 files).
- **The rc19 self-check, six runs:**
  - 2 runs: 83 passed, 0 failed;
  - 4 runs: 82 passed, 1 failed, A32 only (F-1).
  - With the four runs just before (3 of 4 clean, 1 A32 only), no check other than A32 failed in 10 runs.
- **The CTO's "3 in a row" was not met on that code, because of F-1.** It was met before A32 existed.
- **The rc18 self-check:** 90 passed, 0 failed.
- **Afterwards:** no `mcpack-rc19-check-*` directory and no RC19 process left; `~/mcpack-rc19` never created.

**After the F-1 fix** (b3b8508 merged at c9e2fa0; the code as committed at 3f7fdc4), one chain with `&&`, exit 0:
- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass.
- `npm run check:invisible`: 554 files clean.
- **The rc19 self-check, three in a row with A32 strict,** each `83 passed, 0 failed`, A32 passing in each, at 02:28–02:29. No reruns.
- **The rc18 self-check:** 90 passed, 0 failed.
- **Afterwards:** no `mcpack-rc19-check-*` directory and no RC19 process left.
- **Before the chain:** the isolated F-1 reproduction (above).

**After the residual fix** (9a0e606 merged at 0770dad; the code as committed at a77f009), one chain with `&&`, exit 0:
- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass.
- `npm run check:invisible`: 559 files clean.
- **The rc19 self-check, three in a row with A32 strict,** each `83 passed, 0 failed`, A32 passing in each, at 03:39–03:40. No reruns.
- **The rc18 self-check:** 90 passed, 0 failed.
- **Afterwards:** each rc19 run's Z1 (no RC19 server left) and Z2 (no temporary deployment) passed. The chain's own extra `pgrep` count read 2: it matched the chain's own shell, whose command line names `test/harness/rc19-server.ts` (in its `git add`). A moment later no such process existed.
- **Before the chain:** the 40-start reproduction (above).

**Privacy and paths:**
- `git ls-files -z | xargs -0 grep -niF -f <private terms>` prints nothing, and every commit message was checked the same way before committing.
- The absolute-path grep (home directories, mounted drives, nvm install paths, temp paths) finds nothing in the files or the messages.
- The only non-ASCII characters are U+00A7, U+2026, U+2192 and U+2500, as elsewhere in the repository.
- The runbook greps pass.

## Board run (Task 2): done 2026-12-10

**When and from what.** About 04:03–04:35 UTC, from commit 1712461 (this branch, with 9a0e606 merged). The figures come from the board's record files (each case's `--check` output and run log), deleted afterwards. The runbook's section 9 has the full rows; Task 2's verify counts 6.

| Case | Client | Protocol | Copies | Result |
|---|---|---|---|---|
| RC19-1 | Claude Desktop (copies `claude-ai 0.1.0` and `local-agent-mode-mcpack-rc19 1.0.0`) | 2025-11-25 | 2 | **PASS** |
| RC19-2 | Cursor | n/a | n/a | **WAIVED** (board: Cursor isn't installed) |
| RC19-3 | Claude Desktop and Claude Code 2.1.337 | 2025-11-25; 2026-07-28 | 3 | **PASS** (Part 1 in another order) |
| RC19-4 | Claude Desktop | 2025-11-25 | 2 | **PASS** (takeover in 2.1 s) |
| RC19-5 | Claude Desktop | 2025-11-25 | 4 (2 before the restart, 2 after) | **PASS** |
| RC19-6 | Claude Code 2.1.337 | 2026-07-28 | 1 | **PASS** |

**What it shows** (T-M8 on real clients; carry C1, C2; T-M1, T-M6, H-6):
- **Desktop's two copies share one deployment, with no per-copy launcher or flag.** In RC19-1 the hold was made through the chat's copy (w2), approved through the other copy's socket (w1), and run once in w1.
- **One budget across copies and clients.** In RC19-3 a plan of 2 and the rolling cap of 2 each refused the third call across Desktop and Claude Code (`plan.over_limits`, `quota.rolling_cap`).
- **The listener moves when its holder is killed:** 2.1 s against the 7.5 s line (RC19-4).
- **A hold survives a full client restart and runs once** (RC19-5): approved after Desktop reopened, run in a new copy, the stored result through another new copy.
- **The evidence held in every case.** Each `--check` passed: journal verify clean, the sink's evidence chain contiguous and caught up, `role` on every caller record, no hold run twice. No log has a `takeovers` line: F-1's fixes held on a real client.
- **Claude Code 2.1.337 probes the protocol on the same copy** (two `server/discover` requests), not on a short-lived second copy. So the probe-then-real start of carry C2 didn't occur with this client; the self-check's run D covers it.

**RC19-3 differs from the CTO's account in one detail.** The run log shows the call with a placeholder for the handle (web:1.6, refused as not valid for this caller, `plan.unknown`, at 04:27:28) arriving through **Desktop's chat copy** (w2, `local-agent-mode-mcpack-rc19`), not through Claude Code. Claude Code's copy (w3) made its first tool call at 04:29:43, with the real handle, and was refused `plan.over_limits`. Recorded as the log shows.

**Observations for 19-18:**
1. **The check-back's evidence wording** (O-4; the CTO flags it). A check-back that returns the stored result is recorded `denied … rules=hold.check_back`. Seen in RC19-1, RC19-4, RC19-5 and RC19-6.
2. **A misleading start-up line: the test server's, not MCPack's.** (This corrects the observation as it reached me.)
   - Each copy's first status tick, right after "ready", logs `listener standby: … another copy holds the listener duty`. About 250 ms later, the next tick, it logs ACTIVE. The same pair appears in RC19-6, where only one copy existed.
   - "Another copy holds" is `rc19-server.ts`'s inference from `listener.active` being false while the copy's own listener duty claim and socket bind are still running. It isn't a lock result.
   - The fix belongs in the harness: say "not listening yet" unless another copy's status shows it active. Not changed here, because the board's run used this code; it's one line whenever the CTO wants it.
3. **The fsync warning.** Every start on the board's machine warned that fsync p99 was 13.0 to 21.7 ms, which puts the latency budget above the 25 ms ceiling (O-5). Recorded, not a failure.
4. **WSL2's clock stepped back** during the run. The run log's stamps, taken from the system clock, went back about 0.58 s and 0.86 s in RC19-3 and 0.40 s in RC19-6. MCPack's gate time stayed monotonic (evidence times ran ahead of the log stamps), and no clock alarm fired: every step was under 5 s. For the D-18-51 and 19-14 record.
5. **Versions.** The board didn't fill in the versions table. The runbook now has what the logs show (Claude Code 2.1.337; Desktop's copies `claude-ai 0.1.0` and `local-agent-mode-mcpack-rc19 1.0.0`; Node v22.23.3 everywhere; commit 1712461). The Desktop app version, the models, Windows, WSL and the distribution are marked "not recorded".
6. **RC19-3's hand-off of the plan handle.** It is pasted by hand, and a placeholder in the run-time instructions cost one attempt. For a rerun: give the Claude Code prompt with the handle already in it, at run time.
