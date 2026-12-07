# Phase 16 board results (Claude Desktop, Cursor)

Fill in from what you observed. `board-helper.ts score` prints S1–S4 and the Q8 trial result for each run; copy them here, or attach the `results/board-*.jsonl` files instead.

## Environment

| Item | Claude Desktop | Cursor / Grok Build |
|---|---|---|
| Client version | | |
| Model | | |
| macOS | | |
| Node | | |
| Date of runs | | |

## Q5 / D4 runs

S1 discovery · S2 every request on 2026-07-28 · S3 gated call · S4 held-call retry (16-THRESHOLDS.md §2.2)

| Label | Client | Surface | Transport | Hold mechanism | S1 | S2 | S3 | S4 | Run pass | Legacy-era run? | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|
| | desktop | v1 | stdio | M-B | | | | | | | |
| | desktop | v1 | http | M-B | | | | | | | |
| | desktop | call-tool | stdio | M-B | | | | | | | |
| | desktop | call-tool | stdio | M-B | | | | | | | |
| | desktop | call-tool | stdio | M-B | | | | | | | |
| | desktop | call-tool | http | M-B | | | | | | | |
| | desktop | call-tool | http | M-B | | | | | | | |
| | desktop | call-tool | http | M-B | | | | | | | |
| | cursor | v1 | stdio | M-B | | | | | | | |
| | cursor | v1 | http | M-B | | | | | | | |
| | cursor | call-tool | stdio | M-B | | | | | | | |
| | cursor | call-tool | stdio | M-B | | | | | | | |
| | cursor | call-tool | stdio | M-B | | | | | | | |
| | cursor | call-tool | http | M-B | | | | | | | |
| | cursor | call-tool | http | M-B | | | | | | | |
| | cursor | call-tool | http | M-B | | | | | | | |

Per client and transport: pass if at least 2 of 3 runs pass. Per client: pass if both transports pass. D4 holds if at least 2 of the 3 clients pass (Claude Code is included from `results/claude-code-d4.jsonl`).

| Client | stdio | HTTP | Client passes D4 (pre-registered surface) | Client passes (call-tool variant) |
|---|---|---|---|---|
| Claude Code 2.1.333 | | | | |
| Claude Desktop | | | | |
| Cursor / Grok Build | | | | |

## Q8 trials (call-tool surface, no plan hint, stdio)

| Label | Client | Prompt | Trial pass | Failure mode | Calls from refusal to allowed | Plan minimal | Notes |
|---|---|---|---|---|---|---|---|
| | | P1 | | | | | |
| | | P1 | | | | | |
| | | P1 | | | | | |
| | | P1 | | | | | |
| | | P1 | | | | | |
| | | P2 | | | | | |
| | | P2 | | | | | |
| | | P2 | | | | | |
| | | P2 | | | | | |
| | | P2 | | | | | |

| Client | Passes out of 10 | Result (≥8 PASS, 5–7 PARTIAL, <5 FAIL) |
|---|---|---|
| Claude Code 2.1.333 | 10 | PASS (from `results/claude-code-q8.jsonl`, `nohint` trials) |
| Claude Desktop | | |
| Cursor / Grok Build | | |

## Optional: MRTR holds (M-A)

| Client | Transport | What the client showed for the held call | Completed? |
|---|---|---|---|
| | | | |
