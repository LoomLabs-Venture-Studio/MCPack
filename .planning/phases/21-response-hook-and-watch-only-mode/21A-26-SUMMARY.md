# 21A-26 SUMMARY: the `_meta` live test's servers, self-check and runbook

Branch `plan/21a-26-live-test-prep`, from phase-branch commit `c1e5c28`. Not pushed. No change to `src/`, no new dependency, no environment variable, no signed format or D-NN decision touched.

## Commits

| Commit | What |
|---|---|
| `8d2e119` | `test(21A-26)`: `rc21a-server.ts`, `rc21a-self-check.ts`, `test/rc21a-harness.test.ts` |
| `3067e57` | `test(21A-26)`: `--print-config` prints the `wsl.exe` entries too; the wire log's lines carry the server's `pid` |
| `39afd6e` | `docs(21A-26)`: `docs/live-test.md`, the `mkdocs.yml` nav entry, one CHANGELOG line (Phase 21 (in progress)) |

## Files

Within `files_modified`: `test/harness/rc21a-server.ts`, `test/harness/rc21a-self-check.ts`, `test/rc21a-harness.test.ts`, `docs/live-test.md`, `mkdocs.yml`. Also changed: `CHANGELOG.md` (the one line the brief asks for) and this SUMMARY. `README.md` and `docs/docs.md` untouched (`cmp` passes).

## What was built (draft §7.2, Q7)

- **One server file, four roles** so each client entry is one command: `--gate watch|enforce` (MCPack's proxy gate in front of the test upstream), `--control` (the gate-off control), `--upstream` (what the gate starts), `--fake-gate <fault>` (self-check only). Commands: `--check`, `--reset`, `--print-config`, `--help`. Each role has its own root `<dir>/<watch|enforce|control>` with `upstream.jsonl` (every `_meta` key with its value as the upstream received it), `wire.jsonl` (the client-facing wire: client name and version, each request's `_meta` as the client sent it, each result's `_meta` keys on the result, parts and embedded resources, progress sent) and `gate.log`. The gates' evidence is in `journal/evidence/`; `--check` reads all of it, runs `journal verify` and `verifyEvidenceChain`, and exits 0 only when the chain verifies and is caught up.
- **Tools:** `slow`, `echo_meta` (its rule lists `example.com/region`), `result_with_action_key`, `hold_me` (held from 100). Rulebook, manifest and tool pins are generated from one definition.
- **The upstream runs under plain Node** (type stripping, `--no-warnings`, which the Node option allow-list admits), so enforce's `upstream` check, answered through the seam, accepts it; the seam's `lstat` is extended to treat `.ts` as a regular file and `upstreamCode` is the harness directory. The upstream role imports no relative module; the gate role loads `src/` dynamically under `tsx`.
- **Enforce** goes through the test seam (`HEALTHY_IO`, `enforceFixture`, `tokenApprover`) as rc18 and rc19 do (21A-17a). `hold_me` is approved with the built `mcpack-approve` bin over the approver socket, the command the runbook gives (not `handle.approvals.decide`: it tests the runbook's own command).
- **Self-check** (`npx tsx test/harness/rc21a-self-check.ts`): spawns the three roles as a client does, drives checks 1 to 6 and an evidence check (E) and a clean-stop check (S) through each, judges each against the control, prints a check-by-server matrix. 1, 2, 4 and 5 are PASS in both gated columns; 3 expects the key dropped in enforce (and `meta.dropped` with no `wouldDrop` in the evidence) and forwarded in watch with `meta.wouldDrop` in the authorized record; 6 runs in enforce only (watch: `n/a`). The agent's values are unique per request.
- **`--fault <name>`** swaps the gated column for a fake gate with one defect (`drop-progress`, `drop-traceparent`, `leak-extension`, `leak-reserved`, `keep-result-key`, `no-hold`), never an environment variable and never in `src/`. Run each: the matching check fails and only it (`leak-extension` fails 3 and 4, as it forwards everything).
- **Runbook** `docs/live-test.md`: the mode table, the servers, the values that are the board's own (the checkout, the client's config location, the hold ID), setup, per client (Claude Code, Claude Desktop, another), the six checks each with a gate-off control, what to capture and the pass rule, the record, and a marked "comes with 21B" section for the cross-agent part.

## Decisions

- **Real clients decide what `_meta` they send.** Checks 2, 3, 4 and 6 judge the keys a client really sends (shown by `--check` as `wire in`) and add a `NOT SENT` result where it sends none of the keys a check needs, with the exact JSON to paste for a client that lets the user set `_meta`. The self-check covers the gate's side with an SDK client that does send them. I did not assert what any particular client sends.
- **One directory per mode** (`watch`, `enforce`, `control`): a journal's writer record is per mode, and the control must not share a log with a gate.
- **`mkdocs` is not installed here**: the nav entry (`- The live test: live-test.md`, after "Adapter contracts") was read by eye; `docs/live-test.md` links only `contracts.md`.

## Commands run for the runbook (run here, no real client)

`--print-config` (output checked: WSL form included), the `bash -c` entry as printed (an SDK client over it, default directory under a scratch `HOME`), `list`, the hold-ID extraction (`grep -o 'hold_[A-Za-z0-9_-]*' | head -1`) and `approve` as written, `--check`, `--check > file`, `--reset`. Not run (need the `claude` CLI or a client): the `claude mcp add` lines, which are `--print-config`'s output.

## Gates (Node 22.23.3)

- build, `typecheck`, `typecheck:test`, `check:invisible` (871 files): clean. (Two `U+200B` escapes had been written raw by an edit; fixed before the first commit.)
- `npm run test:coverage`: 142 files, 6,831 tests passed; all files 99.39% statements (floor 99%). The new test file adds 13 tests; `test/harness/` is outside coverage.
- `rc21a-self-check.ts`: **32 passed, 0 failed** (about 7 s).
- `rc18-self-check.ts`: 90 passed. `rc19-self-check.ts`: 83 passed. `npm run example:e2e`: all 23 checks.
- Private-terms grep on every changed file: 0.

## Concerns

- Check 1's "progress shows in the client" is a human observation; the wire log proves only what the server sent.
- `--check` run while a gate is mid-drain reports `still to be sent` (exit 1); the runbook says to run it again.
- If a client sends none of the keys 2 to 4 need, those cells are `NOT SENT` for that client; the board may want a client with a `_meta` field (an inspector) in the set.
