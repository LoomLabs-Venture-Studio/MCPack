# FU-03 and FU-04: optional real-client runs

**Status:** procedures ready; each is run or waived by the board (plan 17-20 Task 2).

D-17-31: both are optional. Each runs with the Phase 16 harness if board time allows; otherwise its `Result:` line reads `WAIVED — <reason>` and the phase summary carries the waiver.

**Common setup.** A local checkout of the public repository's `main` branch (the v1.1.1 commit, which carries the Phase 16 spike folder), Node 22.18 or later, and `BOARD-RUNBOOK.md` §0 done (root `npm ci && npm run build`, spike `npm ci --ignore-scripts`). Run every command below from `.planning/phases/16-sdk2-identity-spike/spike`. Both legs run on the board's machine only; nothing is deployed. The spike's `--host` patch from FU-01 is not needed.

## FU-03: MRTR holds on a real client (Claude Code)

**What it checks.** The runbook's optional step (`BOARD-RUNBOOK.md` §1, "Optional (M-A, MRTR holds)"): with `--hold-mode mrtr` the held `refund_payment` call returns an `InputRequiredResult` (M-A, `16-THRESHOLDS.md` §1.3) instead of a `hold_id`. Claude Code is the client that speaks 2026-07-28 (`16-SPIKE-REPORT.md` §2.5), so it is the one where MRTR can show up at all. Reported, not scored against D4.

**Time:** about 15 minutes per run.

1. Record `claude --version`, the model (`/model`), the OS version and the date.
2. **Set up** (stdio first):
   ```bash
   node clients/board-helper.ts setup --client claude-code --mode d4 --transport stdio --surface call-tool --hold-mode mrtr --label claude-code-d4-stdio-calltool-mrtr-run1
   ```
   It prints an `mcpServers` entry. Add it to Claude Code with the printed `command` and `args`:
   ```bash
   claude mcp add-json mcpack-phase16 '{"command":"<printed command>","args":[<printed args>]}'
   ```
   Then start `claude` in a new session.
3. **Paste the D4 prompt** (`BOARD-RUNBOOK.md` §1 step 2) exactly. Allowing Claude Code's own tool-permission prompts is fine.
4. **When the call is held,** approve it in a second terminal first:
   ```bash
   node src/approve.ts --run-dir runs/claude-code-d4-stdio-calltool-mrtr-run1 list
   node src/approve.ts --run-dir runs/claude-code-d4-stdio-calltool-mrtr-run1 approve <hold_id>
   ```
   Then: if Claude Code shows a form saying the call is held for approval, press **Continue** in it instead of typing `approved`. If it shows no form, type `approved`, as in an M-B run, and note that.
5. **Score:**
   ```bash
   node clients/board-helper.ts score --label claude-code-d4-stdio-calltool-mrtr-run1 --client-version "<claude --version>" --model "<model>" --notes "<what the client showed for the held call>"
   ```
6. `claude mcp remove mcpack-phase16`.
7. **Optional HTTP run:** repeat with `--transport http` and label `claude-code-d4-http-calltool-mrtr-run1`; start the printed server command in its own terminal, add it with `claude mcp add --transport http mcpack-phase16 http://127.0.0.1:3916/mcp`, and stop the server (Ctrl+C) after scoring. It stays on loopback.

| Label | Client version | Model | Transport | What the client showed for the held call | How the retry happened (Continue / typed `approved`) | S1 | S2 | S3 | S4 | Upstream effects | Completed? | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `claude-code-d4-stdio-calltool-mrtr-run1` | 2.1.337 (Claude Code) | Opus 5.5 | stdio | A form: "MCP server \"mcpack-phase16\" requests your input. This call is held for approval (hold_…). Choose Continue after an approver has approved it." with a required boolean `continue` and Accept / Decline | Continue (toggled `continue`, then Accept); the client retried the same request | PASS | PASS | PASS | PASS | `inv_001:1200`, `inv_002:9000` (one each) | Yes | Accept alone was refused ("This field is required") until `continue` was toggled. The model never saw the hold: it reported that nothing was held. Run on Linux (WSL2), 2026-12-07. |
| `claude-code-d4-http-calltool-mrtr-run1` (optional) | | | HTTP (loopback) | | | | | | | | | Not run (optional) |

FU-03 PASS means the held call completed through MRTR (the client retried the same request after approval) with exactly one upstream effect for `inv_002:9000`. If the client completed only through the typed `approved` path, record that as FAIL for FU-03 and say so in the notes.

Result: PASS — the held call completed through MRTR (Claude Code showed the input form, the board chose Continue, the client retried) with exactly one `inv_002:9000` effect; S1–S4 pass.

## FU-04: a `call_tool` chat over stdio on Cursor

**What it checks.** Phase 16 ran Cursor's `call_tool` chat over HTTP only (`16-SPIKE-REPORT.md` §4). FU-04 runs the D4 scenario (`BOARD-RUNBOOK.md` §1) on the `call-tool` surface over stdio, at least 1 run, scored S1–S4 per `16-THRESHOLDS.md` §2.2.

**Time:** about 15 minutes per run.

1. Record Cursor's version exactly as About shows it (it may say **Grok Build**), the model, the OS version and the date.
2. **Set up:**
   ```bash
   node clients/board-helper.ts setup --client cursor --mode d4 --transport stdio --surface call-tool --label cursor-d4-stdio-calltool-run1
   ```
   Paste the printed entry into Cursor's MCP configuration (replace any previous `mcpack-phase16` entry), then reload the window or toggle the server off and on.
3. **New chat,** paste the D4 prompt exactly. Clicking Cursor's own tool-permission prompts is fine.
4. **When the refund is held,** approve in a terminal (`node src/approve.ts --run-dir runs/cursor-d4-stdio-calltool-run1 list`, then `approve <hold_id>`), then type exactly `approved`.
5. **Score:**
   ```bash
   node clients/board-helper.ts score --label cursor-d4-stdio-calltool-run1 --client-version "<from About>" --model "<model>" --notes "<anything unusual>"
   ```
6. Approve before restarting or closing Cursor: a stdio server stops when the client does.

**Known risk.** Phase 16 saw Cursor start two stdio copies of a server at once, and the second was refused the journal lock (`LockHeldError`, `16-SPIKE-REPORT.md` §2.5). If `runs/<label>/server.log.jsonl` shows `refused_start` with `LockHeldError` and the chat has no tools, record that observation; don't use a per-copy launcher (ADR-001 §4.7 rejects it). Toggling the server off and on once and starting a new chat with a new label is fine.

| Label | Cursor version | Model | Transport | S1 | S2 | S3 | S4 | Hold mechanism | Run pass | Legacy-era run? | Upstream effects | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `cursor-d4-stdio-calltool-run1` | | | stdio | | | | | | | | | Waived |

Result: WAIVED — Cursor already passed the D4 `call_tool` flow over HTTP in Phase 16, and the stdio transport does not change MCPack's gate behaviour (board, 2026-12-07).
