---
phase: 20-adapter-conformance-and-e2e-example
plan: 14b
status: complete
board_checkpoint: not triggered (no type's shape and no public export name changed; the emitted JavaScript differs only in import paths, comments and the three moved `as const` constants, each explained below; every [PUBLIC, STABLE] type of draft §2 is in src/contracts.ts)
---
# 20-14b Summary: the contract move (S1)

The types adapter authors implement are now declared in one file, `src/contracts.ts`, as the signed draft's §1.2 says ("`src/contracts.ts` stays the source of truth for the types"). It holds the identity slice it held before; the risk engine types (§2.1); `EvidenceSink`, `CheckpointStore` and `Checkpoint` (§2.2 to §2.4); and the hash and evidence types they use. Each moved declaration is copied word for word with its JSDoc. Its old module re-exports it, so no import elsewhere changed, and `src/index.ts` exports the same names as before, now from `./contracts.js` for the moved ones. The duplicates are gone. Four stale comments, and one more that §8.3 makes stale, now say what the code does.

**Commits** (`plan/20-14b-contract-move`, rebased on `feat/20-conformance-e2e` at `6f962ea`):
- `8a1eee9` refactor(20-14b): the move, the re-exports and the duplicates (Task 1), with its tests;
- `0d8e0a0` refactor(20-14b): the stale comments (Task 2), with its tests;
- this summary.

## The moved declarations

All 32 are in `PHASE_20_PENDING` (`test/contracts.test.ts`) with their draft section. Line numbers are at `790ea67`.

| Draft | Declarations | From |
|---|---|---|
| §8.3 | `HASH_ALGS` (an `as const` constant), `HashAlg`, `Digest`, `KeyedDigest`, `HashSetting` | `src/state/store.ts:16-37` |
| §2.1 | `Outcome`, `Severity`, `RuleHit`, `Limits`, `Decision`, `PlanView`, `CallContext`, `PlanRequest`, `PlanContext`, `RiskEngine` | `src/engine/risk-engine.ts:27-151` |
| §4 | `TruncatedFact`, `Facts` | `src/state/store.ts:43-51` |
| §4 | `ApprovalEvidence` | `src/state/store.ts:64-97` |
| §4 | `CALLER_PHASES`, `CallerEvidencePhase`, `GATE_PHASES`, `GateEvidencePhase` (the two constants are `as const`), `EvidencePhase`, `ClockEvidence`, `EvidenceBase`, `ToolRef`, `CallerEvidenceRecord`, `GateEvidenceRecord`, `EvidenceRecord` | `src/state/store.ts:121-250` |
| §2.4, §2.3, §2.2 | `Checkpoint`, `CheckpointStore`, `EvidenceSink` | `src/evidence/sink.ts:30-107` |

`src/contracts.ts` still has no imports and no runtime logic: types and `as const` constants only. `CALLER_PHASES` and `GATE_PHASES` moved with the types because `EvidencePhase` is defined from them (`typeof CALLER_PHASES[number]`); rewriting it as a literal union would not have been word for word.

**What stayed where it was.** `HoldStatus`, `HoldEvent` and `HoldEventType` stay in `src/state/store.ts`: none of §2's types uses them, and §2 names no other types to move. `ExecutionRecord`, the public one, stays in `src/approvals/dead-letter.ts`. The state slice (`StateStore`, `CommitBatch` and the rest) stays [INTERNAL] in `store.ts` (§8.2).

## The duplicates

| Before (790ea67) | Now |
|---|---|
| `HASH_ALGS`, `HashAlg`, `Digest`, `KeyedDigest` declared in both `src/crypto/digest.ts:20-27` and `src/state/store.ts:16-30` (two arrays at run time) | Declared once, in `src/contracts.ts`, with `store.ts`'s ADR-004 text; `digest.ts` and `store.ts` re-export them. `digest.HASH_ALGS`, `store.HASH_ALGS` and `contracts.HASH_ALGS` are one array (tested) |
| `Outcome` in `src/engine/risk-engine.ts:28` and `src/state/store.ts:41` | Once, in `src/contracts.ts` (risk-engine's, with its `@since`); both re-export it |
| Two `ExecutionRecord`s of different shapes: the public one (`dead-letter.ts:108`) and the stored one (`hold-store.ts:243`, with `opKey`) | The stored one is `StoredExecution`, the name `dead-letter.ts` already imported it as. The public one keeps its name and shape |

`grep -rn "export type HashAlg\|export type Outcome\|export interface ExecutionRecord" src` finds one declaration each: `src/contracts.ts:143`, `src/contracts.ts:168`, `src/approvals/dead-letter.ts:108`.

## The stale comments (Task 2)

| Where | Was | Now |
|---|---|---|
| `RESERVED_TOOLS` (`contracts.ts`) | names `RESERVED_ARGS` (v0's constant) | names `RESERVED_ARGUMENTS` and where it lives (`src/canonical.ts`) |
| `PERSISTED_LIMITS` (`contracts.ts`) | "Engine output over the rule or score caps is an engine error (fail closed)" | Cut to the caps, critical rules first, one operator line per engine name and version (§2.1 rule 6); a rule ID or score key over `ruleIdBytes` is malformed (rule 4). Names the identity limits (§7, 20-07a) and how an over-limit principal is refused: 401 for a token's or a resolver's, unusable at `createGate` or `handle.approvals`, a startup error for a configured one |
| `HASH_ALGS` (`contracts.ts`), §8.3 | "Default sha384; sha256 can still be chosen" | 2.0 writes sha384 only and nothing configures another; all three are read and verified |
| `ApprovalEvidence.selfApproval` (`contracts.ts`), §8.4 | "True only when the rulebook allowed self-approval …" | §8.4's text, word for word: "`selfApproval` is always `false` in 2.0. Self-approval is refused (ADR-003 §5.2); the field stays so a later release can record an allowed one." |
| `src/approvals/rule-ar.ts` (module comment, `:178`, `:227`, `:260`), §8.4 | "the rulebook may allow / allowed / allows" | §8.4's wording; `selfApprovalRoles` is internal, empty by default and not configurable |
| `src/approvals/dead-letter.ts` (`:39`, `:246`), `src/gate.ts:272`, §8.4 | "unless the rulebook allows it", "Roles the rulebook allows …" | The same: refused; `selfApprovalRoles` internal, empty, not configurable |
| `AnalyticsEvent` (`src/types.ts`), carry 12 | "a successful `tools/call`", "rejected by RBAC or missing handler" | `call` and `denial` are read from evidence records (`completed` with `allow`; `denied`, less check-backs, malformed `call_tool` and raw-scan refusals), as `docs/analytics.md` says; roles-only deployments take them at the decision |

`grep -rn "rulebook allow" src` finds nothing.

## Proving it: `dist/` at 790ea67 and at HEAD

`npm run build` at `790ea67` (clean `dist/`), saved outside the repo; then at HEAD. `src/` is identical at `790ea67` and `6f962ea` (20-13a changed nothing there), so the baseline holds for the rebased branch.

**Public exports.** A script using the TypeScript compiler (outside the repo) loads `dist/index.d.ts` and `dist/conformance/index.d.ts` from each tree and lists every export with its kind (type, value) and its shape: every property, two levels deep, with its type written out in full.
- **Names and kinds:** identical: 143 exports from `index.d.ts`, 20 from `conformance/index.d.ts`.
- **Shapes:** identical (46,451 lines) once two things are normalised: the path of the declaring module, which is the move itself (for example `Checkpoint` now resolves to `dist/contracts` instead of `dist/evidence/sink`), and the compiler's internal symbol numbers on well-known symbols (`__@toStringTag@7691` against `@7716`), which shift with the number of symbols in the program.

**Emitted JavaScript.** 37 files differ, 19 of them source maps, which move with the source lines. The `.js` files:

| File | Difference | Kind |
|---|---|---|
| `contracts.js` | New file header; `HASH_ALGS`, `CALLER_PHASES` and `GATE_PHASES` declared here, with their comments and section lines; Task 2's comments on `RESERVED_TOOLS`, `PERSISTED_LIMITS` and `HASH_ALGS` | Moved declarations, comments |
| `state/store.js` | The three constants replaced by `export { CALLER_PHASES, GATE_PHASES, HASH_ALGS } from '../contracts.js';`; header | Moved declarations, import path, comments |
| `crypto/digest.js` | `HASH_ALGS` replaced by `export { HASH_ALGS } from '../contracts.js';`; header | Removed duplicate, import path, comment |
| `engine/risk-engine.js`, `evidence/sink.js` | One header sentence each | Comment |
| `approvals/rule-ar.js`, `approvals/dead-letter.js` | Task 2's self-approval comments | Comment |

No other line of JavaScript differs. Every other module is byte for byte the same, including `holds/hold-store.js`, `approvals/run.js` and `index.js`.
- **The one run-time effect:** `HASH_ALGS` was two arrays with the same contents (`digest.ts`'s, used by `journal/chain.ts` and `journal/format.ts`; `store.ts`'s, used only by a test). It is now one. Nothing compares them by identity or changes them.
- **Two headers kept on purpose.** `store.ts` and `sink.ts` now start with an `import type`, which `tsc` erases with its leading comment; the first build dropped both file headers from the `.js`. A blank line after each header keeps it (a detached comment), so the headers survive as before.

**`.d.ts`.** Outside the two entries, the changes are declaration sites and comments. Every line `contracts.d.ts` gained was removed from an old module. The only lines removed without a counterpart are the duplicates (`digest.ts`'s four, `store.ts`'s `Outcome`) and imports that are no longer needed. `holds/hold-store.d.ts` renames `ExecutionRecord` to `StoredExecution`. That module is not a public entry.

## Tests

- **`test/contracts.test.ts`.** `MOVED` lists the 32 declarations, and each is in `SLICE` and `PHASE_20_PENDING`. Four new checks: each is exported from `src/contracts.ts` as a type or an `as const` constant; every `SLICE` name is declared in `src/contracts.ts` and nowhere else in `src/` (each file of `src/` parsed with the compiler, every interface, type alias, class, enum, function and variable at any depth); `ExecutionRecord` is declared only in `dead-letter.ts` and `StoredExecution` only in `hold-store.ts`; the moved constants are one array each. Task 2 adds checks that pin the new texts (`RESERVED_TOOLS` is v0's declaration with one sentence replaced; `selfApproval` is §8.4's text; `PERSISTED_LIMITS` and `HASH_ALGS`) and a scan of `src/` for "rulebook allow(s)" and `RESERVED_ARGS`. Before each change: 67 failures (Task 1), 5 (Task 2).
- **`test/types.test.ts`.** Compile-time, through `npm run typecheck:test`. Every moved public name is the same type from `@llvs/mcpack`'s entry, from `src/contracts.ts` and from its old module. Twenty-three shapes copied from the declarations at `790ea67` are compared with `expectTypeOf(...).toEqualTypeOf`, which also checks `readonly` and optionality: every §2.1 type, `Checkpoint`, `CheckpointStore`, `EvidenceSink`, the hash types, `TruncatedFact`, `Facts`, `EvidencePhase`, `ClockEvidence`, `ApprovalEvidence`, the public `ExecutionRecord`, and fields of the evidence union. A few are also checked as assignable both ways. Run against `790ea67` before the move, these shape checks passed, and the only errors were the names not yet in `src/contracts.ts`.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), on the branch rebased on `6f962ea` (after `npm ci` for 20-13a's `tsx` pin):

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npx vitest run test/contracts.test.ts test/types.test.ts` | Exit 0: 2 files, 113 tests |
| `npm run test:coverage` | Exit 0: 108 files, 4,967 tests passed; statements 99.45% (floor 99%), branches 98%, functions 98.8%, lines 99.76% |
| `npm run test:multi` (after the build) | Exit 0: 19 files, 67 passed, 1 skipped |
| `npm run example:e2e` (20-13a's example, which imports only `@llvs/mcpack`) | Exit 0: all 26 checks |
| `npm run check:invisible` | Exit 0 |
| `! grep -rn "rulebook allow" src` | No match |
| `grep -c -i -f ~/mcpack-local/private-terms.txt` on every file in the diff and this summary | 0 in each |

Before the rebase, on `790ea67`, the same unit run passed (105 files, 4,940 tests, 99.45%). Each step ran once; none was rerun. The latency harness was not run locally (engineer rules); CI's `latency` job on PR #9 is the gate. The JavaScript a call runs is unchanged apart from `HASH_ALGS` being one array.

## Deviations

1. **Files outside `files_modified`.**
   - `src/approvals/run.ts` and `test/holds.test.ts`: they used the stored `ExecutionRecord`, so the rename reaches them (type names only).
   - `src/gate.ts`: Task 2 step 4 asks for `selfApprovalRoles`' comment, which is at `gate.ts:272` (draft §8.4 cites it), and the plan's own check (`! grep -rn "rulebook allow" src`) finds it there. Comment only.
   - `src/approvals/dead-letter.ts` (in the list for Task 1) also carried "the rulebook allows" (`:39`, `:246`), and the same check finds it. Comments only.
2. **`HASH_ALGS`' comment (§8.3)** was not in Task 2's list. The plan builds §8.3, and the comment said "sha256 can still be chosen", which §8.3 drops. 20-15b copies this file's declarations into ADR-004 v1 word for word, so leaving the comment would have put text the draft contradicts into v1.
3. **`CALLER_PHASES` and `GATE_PHASES`** are run-time constants that moved with the evidence types (above). The plan names only `HASH_ALGS` as a moved constant. Their JavaScript moved as `HASH_ALGS`' did, and `store.js` re-exports all three.
4. **The `PHASE_20_PENDING` entry for `RESERVED_TOOLS`** cites "§1.2 (its comment names RESERVED_ARGUMENTS; 20-14b)": the draft has no section on that comment (it is a code fact from research §4.3), and the map requires a section.
5. **Headers.** The file headers of `src/contracts.ts`, `store.ts`, `digest.ts`, `risk-engine.ts` and `sink.ts` say where the types now live; they appear in the emitted `.js` as comments.

## For the CTO

- **An unowned carry.** `20-03-SUMMARY.md` says "20-14 removes the `canonicalJson` alias and moves its call sites" (35 references in `src/`; `src/journal/format.ts:237` says so too). Neither 20-14a's plan nor this one has it, so it is not done here.
- **For 20-15b.** `src/contracts.ts` now holds 44 declarations. Its header names what was moved and from where. The v1 code blocks must match each one word for word, the evidence union included (lines 139 to 548, about 410 lines with their JSDoc).
