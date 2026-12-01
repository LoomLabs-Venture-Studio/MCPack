# Phase 16 spike code

Throwaway prototypes and measurements for the Phase 16 questions. None of this ships. The package has its own `package.json` (SDK 2.x pinned by `package-lock.json`), and the repo root `package.json` `files` field (`dist`, `LICENSE`, `README.md`) keeps it out of the published package. That was checked with `npm pack --dry-run` at the root; see the spike report.

**Requirements:** Node 22.18 or later (TypeScript runs directly through Node's type stripping), and `npm run build` at the repo root, because the prototype reuses v1.1's `search`, `roles` and `index-builder` from `dist/`.

```bash
cd .planning/phases/16-sdk2-identity-spike/spike
npm ci --ignore-scripts
```

| File | Question | What it does | Result file |
|---|---|---|---|
| `q01-session-id.ts` | Q1 | Records what a handler can see about the caller, per era and transport | `results/q01-session-id.json` |
| `q02-auth-flow.ts` | Q2 | Verified bearer token → `ctx.http.authInfo` → `Principal`, with a local-only JWKS | `results/q02-auth-flow.json` |
| `q03-engine-hoist.ts` | Q3 | v1.1 engine hoisted out of `createMcpHandler`'s per-request factory; session bug repro | `results/q03-engine-hoist.json` |
| `q04-mrtr-hold.ts` | Q4 | Holds over MRTR (state only, with elicitation), handle-and-poll; tamper and replay checks | `results/q04-mrtr-hold.json` |
| `q06-wrap-cost.ts` | Q6 | Wrap through the private handler map compared with an in-process proxy | `results/q06-wrap-cost.json` |
| `q07-code-exec.ts` | Q7 | Code-execution pattern: sandboxed code calls tools through the gate | `results/q07-code-exec.json` |
| `q09-plan-binding.ts` | Q9 | Explicit and implicit plan binding; 100 concurrent calls against a budget of 10 | `results/q09-plan-binding.json` |
| `q10-durability.ts` | Q10/D8 | `kill -9`, lock, torn tail, corruption, disk failure (a simulated failure flag only; real short writes are QA finding F-2) | `results/q10-durability.json` |
| `q10-lock-probe.ts` | D8 | Single-writer race: prototype pid lock file vs an OS advisory lock through `node:sqlite` (added after QA F-1) | `results/q10-lock-probe.json` |
| `bench/latency-bench.ts` | Q10 | Pre-registered latency benchmark (16-THRESHOLDS.md §4) | `results/q10-latency.json` |
| `bench/fsync-raw.c`, `bench/fsync-node.ts` | Q10 | Raw `fsync` / `F_FULLFSYNC` / `F_BARRIERFSYNC` compared with Node | `results/fsync-*.txt` |
| `smoke-gate.ts` | Q5 | Scripted D4 scenario with SDK clients (2026-07-28 and 2025-era) | `results/smoke-gate.json` |
| `clients/claude-code-driver.ts` | Q5, Q8 | Drives Claude Code headless and scores the run from the server log | `results/claude-code-*.jsonl` |
| `clients/board-helper.ts`, `clients/BOARD-RUNBOOK.md` | Q5, Q8 | Claude Desktop and Cursor runs for the board | `results/board-*.jsonl` |
| `src/gate.ts` | all | Prototype gate: identity, roles, plans, holds, CAS budgets, evidence | |
| `src/journal.ts`, `src/state-store.ts`, `src/evidence.ts` | D8, Q10 | Group-commit journal, file `StateStore`, hash-chained evidence | |
| `src/contracts-v0.ts` | ADR-004 | Interface contracts v0 (`npm run typecheck`, `npm run check-contracts`) | |
| `src/local-oauth.ts`, `src/identity.ts` | Q2 | Local test issuer and JWKS verifier; principal mapping | |
| `src/test-server.ts`, `src/approve.ts` | Q5, Q8 | Client test server (thresholds §1.2) and approver CLI | |

`runs/` holds raw run directories (server logs, journals, local approver tokens) and is gitignored. Curated results go in `results/`.

All keys and tokens in this folder are generated locally at runtime. Nothing here is a real credential, and no real identity provider is contacted.
