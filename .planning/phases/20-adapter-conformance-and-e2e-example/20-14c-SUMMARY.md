---
phase: 20-adapter-conformance-and-e2e-example
plan: 14c
status: complete
board_checkpoint: not triggered (no hash, frame or stored byte changed; every caller keeps its behaviour with `'omit'`)
---
# 20-14c Summary: the journal's `canonicalJson` alias removed

20-03 left MCPack with one canonical-JSON function, `canonicalise` (`src/canonical.ts`, D-20-16), and kept the journal's old name as a one-line alias in `src/journal/format.ts`: `canonicalJson = (value) => canonicalise(value, JOURNAL_FORM)`, where `JOURNAL_FORM` was a frozen `{ undefinedMembers: 'omit' }`. The alias was marked for 20-14, but neither 20-14a nor 20-14b took it. Every call now passes the option itself, `canonicalise(x, { undefinedMembers: 'omit' })`, and the alias, `JOURNAL_FORM` and the export are gone. `grep -rn canonicalJson src` finds nothing.

Why `'omit'`: the journal's records carry optional fields as `undefined`, which must be left out, as `JSON.stringify` does, and not refused (20-03-SUMMARY, "Undefined members, by caller"). That reason lived in the alias's JSDoc. It now sits in `format.ts`'s file header, under "Payload".

**Commits** (`plan/20-14c-canonical-alias`, from `feat/20-conformance-e2e` at `a4eb628`, which hasn't moved):
- `7be17ca` refactor(20-14c): the call sites, the alias's removal, comments and tests;
- this summary.

## Call sites

**`src/`: 27 calls in 9 files**, each now `canonicalise(<same argument>, { undefinedMembers: 'omit' })`:

| File | Calls | What it serialises |
|---|---|---|
| `src/journal/format.ts` | 2 | `decodeRecord`'s canonical check; `encodeRecord`'s frame bytes |
| `src/journal/chain.ts` | 5 | body digests and the hash input of both chains |
| `src/journal/compaction.ts` | 9 | snapshot key and value text, body sizes, setting comparisons, the snapshot check |
| `src/journal/recover.ts` | 1 | the discard list's digest |
| `src/journal/file-store.ts` | 1 | a batch's byte estimate |
| `src/evidence/checkpoint.ts` | 6 | `checkpointDigest`, `appendVerdict`, setting and line checks |
| `src/evidence/file-sink.ts` | 1 | a checkpoint line |
| `src/conformance/store.ts`, `src/conformance/sink.ts` | 1 each | the suites' `canonical()` helpers |

Each of these files now imports `canonicalise` from `../canonical.js`, placed after its `node:` imports (path order). In `src/`, every use of the alias was a direct call with one argument. None passed it as a function value, which would have needed an arrow to keep the second argument out. Nothing imported it under another name. `src/index.ts` and `src/conformance/index.ts` never exported it, and `package.json` `exports` has only `.` and `./conformance`, so nothing public changed.

**Comments:** `format.ts`'s header, `chain.ts`'s note on `canonical`, and `canonicalise`'s `@since` line in `src/canonical.ts` now name `canonicalise` with `'omit'`. Nothing in `docs/`, `CHANGELOG.md`, `README.md`, `scripts/`, `packages/` or `.github/` named the alias, so none of them was touched.

**`test/`: 67 calls in 11 files** (`journal-format` 32, `checkpoints` 10, `lone-surrogates` 9, `conformance-store` 4, `identity-surrogates` 3, `memory-checkpoint-store`, `journal-recovery` and `canonical-differential` 2 each, `journal-builder`, `cli-mcpack` and `evidence-sink` 1 each), rewritten the same way. A balanced-paren rewriter made the change, skipping string and template literals. The one call it skipped, `[...canonicalJson(…)]` in `journal-format.test.ts`, was changed by hand. Imports now come from `src/canonical.js`; the dynamic one in `evidence-sink.test.ts` too.

**Left as they are, on purpose:**
- `examples/e2e/ledger.ts` has its own `canonicalJson`. It is the example's self-contained function: it refuses `undefined` members and imports nothing from `src/`. `test/e2e-ledger.test.ts` tests it. It is not the alias.
- `test/canonical-differential.test.ts` keeps its copy `canonicalJsonAt1d5a611`, its `DISAGREEMENTS` column and its tallies, and the comments that describe the function as it was at 1d5a611. They are history.

## Proving it: `dist/` at a4eb628 and at HEAD

I ran `npm run build` into a clean `dist/` at `a4eb628` and again at `7be17ca`, saving each copy outside the repo. Both have 476 files, and 29 differ: 10 `.js`, 2 `.d.ts` and 17 source maps, which move with the source lines.

**Raw `.js` diff.** Every changed line is one of these:
- an import: `canonicalise` from `../canonical.js` added, and `canonicalJson` dropped from `./format.js`;
- a call: `canonicalJson(X)` → `canonicalise(X, { undefinedMembers: 'omit' })`;
- the alias and `JOURNAL_FORM`, with their JSDoc, in `journal/format.js`;
- a comment: `canonical.js` (`@since`), `journal/chain.js`, `journal/format.js`.

`canonical.js` differs only in that comment.

**Normalised comparison.** A script outside the repo checks this mechanically. Both sides go through the same TypeScript re-emit with `removeComments`, import lines are dropped, and on the HEAD side each `canonicalise(ARGS, { undefinedMembers: 'omit' })` is mapped back to `canonicalJson(ARGS)` (balanced-paren parse). The script maps back 27 calls: chain 5, compaction 9, checkpoint 6, format 2, and one each in recover, file-store, file-sink, conformance/store and conformance/sink. After that, 9 of the 10 `.js` files are identical. The one remainder is `journal/format.js`, which differs by exactly two lines:

```
- const JOURNAL_FORM = Object.freeze({ undefinedMembers: 'omit' });
- export const canonicalJson = (value) => canonicalise(value, JOURNAL_FORM);
```

**`.d.ts`.** `journal/format.d.ts` loses `export declare const canonicalJson` and its JSDoc. `canonical.d.ts` changes only in the `@since` comment. `index.d.ts` and `conformance/index.d.ts` are byte for byte the same.

**Behaviour.** `canonicalise` reads only `options?.undefinedMembers === 'omit'`, so a fresh `{ undefinedMembers: 'omit' }` at each call does exactly what the shared frozen `JOURNAL_FORM` did. The only run-time difference is one small object literal per call.

**Pins.** No pinned value was edited, and all of them pass: JR-3's frame vectors and both chains (`test/journal-format.test.ts`), the differential corpus digest (18,339 inputs, `CORPUS_DIGEST`), the fixtures' expected texts, `test/checkpoints.test.ts`'s checkpoint lines, and the multi-copy suites' journals.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), on `7be17ca`:

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npm run test:coverage` | Exit 0: 108 files, 4,967 tests passed; statements 99.45% (17,596 of 17,692; floor 99%), branches 98%, functions 98.8%, lines 99.76% |
| `npm run test:multi` (after the build) | Exit 0: 19 files, 67 passed, 1 skipped |
| `npm run example:e2e` | Exit 0: all 26 checks |
| `npm run check:invisible` | Exit 0: 647 files clean |
| `grep -rn canonicalJson src` | No match |
| `grep -c -i -f ~/mcpack-local/private-terms.txt` on every file in the diff and this summary | 0 in each |

The test counts and coverage figures match 20-14b's on the same base. Each step ran once, and none was rerun. Per the engineer rules, the latency harness was not run locally.

## Deviations

1. **The differential test's alias check is removed, not rewritten.** `check()` and the disagreement test compared `run(canonicalJson, …)` with `run(omitting, …)`, where `omitting` is `canonicalise(v, OMIT)`. With the alias gone, any rewrite would compare one expression with itself, so the `journal` outcome and its comparison went (three places). The loop over `[canonicalise, canonicalJson]` now uses the file's existing `omitting` helper. The checks that matter stay: the `'omit'` form is checked byte for byte against `canonicalJsonAt1d5a611` on every input, and the corpus digest is unchanged. The test count is the same (4,967).
2. **One test title and one section header** in `test/lone-surrogates.test.ts` now say "the journal form" instead of the alias's name.
3. **`test/checkpoints.test.ts`** imports `JournalRecord` with `import type`, since the line has no value import left.

## For the CTO

- Nothing to decide. No file outside the brief's scope (`src/`, `test/`, this summary) changed. `CHANGELOG.md` and `.github/` are untouched.
- `examples/e2e/ledger.ts`'s own `canonicalJson` shares the name but not the behaviour: it refuses `undefined` members, and per its source it doesn't refuse lone surrogates. It is the example's own code and out of this plan's scope. Mention it if 20-13b's walkthrough points readers at the core canonicaliser.
