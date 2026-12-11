---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-invisible-check
kind: fix (not a numbered plan)
status: complete (CTO-reviewed 2026-12-09; see "CTO review")
---

# 19-FIX-invisible-check Summary: `check:invisible` refuses every format character, private use, noncharacters and encoded surrogates

A follow-up to 19-FIX-identity-surrogates, "Noticed, not changed": a file-writing tool decoded valid `\u` escapes in a staged test into a raw U+E000 (private use) and a raw U+FFFF (a noncharacter), and `npm run check:invisible` passed the file, because its class listed only 17 code points. The check now refuses whole Unicode classes.

Commits on `fix/19-invisible-check` (from `feat/19-sealed-journal` at 3d8a31f):
- `29e653e` ci(19): widen check:invisible to every format character, private use, noncharacters and encoded surrogates
- `b1d5421` test(19): check-invisible-chars refusals, passes and scope
- `f54dc9a` docs(19): summary of the invisible-check fix
- CTO review:
  - `0005f41` test(19): write the raw invisible characters in display and http-edge tests as escapes
  - `a2453f4` ci(19): check:invisible refuses controls, separators, variation selectors, other invisibles and invalid UTF-8; scope adds CHANGELOG.md, .github/ and .planning/
  - `c73df91` test(19): check-invisible-chars covers controls, separators, variation selectors, invalid UTF-8 and the wider scope
  - this update

## Files

| File | Change | Status |
|---|---|---|
| `scripts/check-invisible-chars.mjs` | the widened class, encoded-surrogate scan, names | briefed |
| `test/check-invisible-chars.test.ts` | new, 56 tests (98 after the CTO review) | briefed |
| `test/display.test.ts`, `test/http-edge.test.ts` | raw invisible characters written as escapes, no behaviour change | CTO review |

No tracked file needed an escape fix (see "Whole-repo scan"). `package.json` and `.github/workflows/ci.yml` are unchanged: the `check:invisible` script and its CI step stay as 18-17 added them.

## What the check refuses now

The class is `[\p{Cf}\p{Co}\p{Noncharacter_Code_Point}]`, plus a byte scan for encoded surrogates.

1. **Every format character (category Cf), none exempt.** The 18-17 list (soft hyphen, the zero-width characters and directional marks, the BiDi embeddings, overrides and isolates, the word joiner, the BOM) is all Cf, so nothing it refused is dropped. Newly refused, 153 code points:
   - ARABIC LETTER MARK (U+061C), a BiDi mark the old list missed;
   - MONGOLIAN VOWEL SEPARATOR (U+180E);
   - the invisible operators U+2061 to U+2064 (FUNCTION APPLICATION, INVISIBLE TIMES, INVISIBLE SEPARATOR, INVISIBLE PLUS);
   - the deprecated format controls U+206A to U+206F;
   - INTERLINEAR ANNOTATION ANCHOR, SEPARATOR and TERMINATOR (U+FFF9 to U+FFFB);
   - the tag characters: LANGUAGE TAG (U+E0001), U+E0020 to U+E007E and CANCEL TAG (U+E007F). They are invisible and mirror ASCII, which is how hidden text is smuggled into prompts;
   - the prepended concatenation marks (U+0600 to U+0605, U+06DD, U+070F, U+0890, U+0891, U+08E2, U+110BD, U+110CD). They are visible, but they stretch over the digits that follow;
   - the Egyptian hieroglyph (U+13430 to U+1343F), shorthand (U+1BCA0 to U+1BCA3) and musical (U+1D173 to U+1D17A) format controls.

   **Cf characters left allowed: none.** The only Cf characters with an everyday use in this kind of text are in emoji: ZERO WIDTH JOINER in ZWJ sequences (refused since 18-17) and the tag characters in the England, Scotland and Wales flags. No tracked file holds either raw, and both can be written as escapes. The prepended marks belong to scripts the repository does not use. Refusing the whole category also covers any Cf a later Unicode version adds, without an edit.
2. **Private-use characters (Co):** U+E000 to U+F8FF, U+F0000 to U+FFFFD and U+100000 to U+10FFFD.
3. **Noncharacters:** U+FDD0 to U+FDEF, and U+xxFFFE and U+xxFFFF in all 17 planes (66 code points).
4. **Surrogates encoded in the bytes.** Node's UTF-8 decoder never yields a lone surrogate: the bytes `ED A0 80` (U+D800 written as WTF-8 or CESU-8) decode to three U+FFFD. So a file can never "decode into" one; checking the decoded text would find nothing. Instead, each line's bytes are scanned for `ED A0..BF 80..BF`, and the surrogate those bytes encode is reported as `ENCODED SURROGATE (invalid UTF-8)`. Each half of a CESU-8 pair is reported. Hits on a line are sorted by column, so byte hits and character hits interleave correctly.

The Cf, Co and noncharacter sets come from the running Node's Unicode data. Node 22.13.0 (the CI floor, Unicode 16.0) and Node 22.23.3 (Unicode 17.0) give the same sets: 170 Cf, 137,468 private use, 66 noncharacters.

## Output

Unchanged format: `file:line:column U+XXXX NAME`, one per hit, with the column counted in code points (each invalid UTF-8 byte counts as one, since it decodes to one U+FFFD).

- **Names.** The official Unicode name for each of the 75 single Cf code points. The table was checked against Python's `unicodedata` (Unicode 15.0) and against Node's `\p{Cf}`: every Cf except U+E0020 to U+E007E has a name, and every named code point is Cf. The 18-17 entry `ZERO WIDTH NO-BREAK SPACE (BOM)` is kept. Ranges get a class name: `TAG CHARACTER` (U+E0020 to U+E007E), `PRIVATE USE CHARACTER`, `NONCHARACTER`, `ENCODED SURROGATE (invalid UTF-8)`, and `FORMAT CHARACTER` for a Cf a later Unicode version adds.
- **Summary line.** It now reads `... N raw format, private-use, noncharacter or surrogate character(s) in M file(s) checked. Write them as \u escapes.` Nothing in the repository quotes the old wording.

Scope (the `IN_SCOPE` prefixes), the binary skip (a NUL byte), file-argument mode and the exit codes are unchanged.

## BOM handling (unchanged)

U+FEFF is refused wherever it appears, including at line 1, column 1 of a file, as in 18-17. **Files it would affect: none.** No tracked text file, in scope or not (all 501), starts with a BOM or holds U+FEFF anywhere.

## Whole-repo scan

- **In scope (221 files):** clean with the widened check. It is `check-invisible-chars: 221 file(s) clean.` both before and after.
- **All 501 tracked text files**, given as file arguments (no binary files are tracked): 6 hits, all out of scope, in `.planning/phases/16-sdk2-identity-spike/spike/redteam/results/redteam.jsonl` line 57: three U+200B and three U+200D. These are in the 18-17 class too, so this fix changes nothing about them. They look like recorded red-team payloads. I did not change them.
- No encoded surrogates, no C0 or C1 control other than tab, LF and CR, and no U+FFFD anywhere in the tracked files.
- **Parallel worktrees, read only:** with the widened script, 19-01, 19-07, 19-10, 19-fix-evshape and the `feat/19-sealed-journal` worktree are all clean, untracked files included. Their merges should not turn this check red.

## Tests

`test/check-invisible-chars.test.ts` runs the script in its own process against temporary files, in the style of `test/release-guard.test.ts`. It has 56 tests:
- **Refused, with the exact line:** the 18-17 list, a sample of the rest of Cf, private use at both ends of each range and inside, a sample of noncharacters. Each sits after an astral emoji, so the column (4) shows code-point counting.
- **Every Cf code point of the running Node** (at least 170), one per line. It asserts the line, column and code point, not the name, so a Node with a newer Unicode does not fail it.
- **All 66 noncharacters**, computed by definition rather than from the regex the script uses.
- **Encoded surrogates:** a lone high, a lone low, and a CESU-8 pair, with one U+200B on the same line as a byte hit to show the column order.
- **Existing behaviour:** a BOM at 1:1. ZWJ and tag-sequence emoji are refused (an England flag is five `TAG CHARACTER` hits and a `CANCEL TAG`).
- **Passed:** plain text with a tab and CRLF; emoji (plain, skin tone, regional-indicator flag, VARIATION SELECTOR-16); Japanese, Chinese and Korean text and an astral ideograph; accented letters, precomposed and combining; and each refused range's neighbours (U+D7FB, U+F900, U+FDCF, U+FDF0, U+FFFC, U+FFFD).
- **Escapes and entities written as text** pass.
- **Binary files:** a file with a NUL byte is skipped.
- **Scope:** with no arguments, in a temporary git repository, only tracked files under `src/` and `packages/<name>/{src,test}/` are reported. `.planning/`, `README.md`, `packages/<name>/README.md` and an untracked file are not.

The test file is ASCII only: every other character is built with `String.fromCodePoint`, and the backslash of an escape written as text with `String.fromCharCode(0x5c)`, so there is no `\u` for a file-writing tool to decode.

Run against the 18-17 script, 53 of the 56 fail. The three pass-cases still pass. The 18-17-list cases fail only on the changed summary line.

## Gates (Node 22.23.3)

Chained with `&&`, all green:
- `npm run check:invisible`: 221 files clean; 222 with the new test file tracked;
- `npm run typecheck:test`: clean;
- `npm run test:coverage`: 78 files, 3,483 tests, 99.87% statements (9545/9557);
- `npm --prefix packages/mcpack-oidc run test:coverage`: 5 files, 416 tests, 100% statements (581/581).

## Noticed, not changed (for the CTO; all settled in the CTO review below)

1. **Raw invisible characters outside these classes are still allowed, and two in-scope test files hold some.** Outside Cf, Co and the noncharacters:
   - most Default_Ignorable_Code_Point characters: the variation selectors U+FE00 to U+FE0F and U+E0100 to U+E01EF, which carry hidden data in "emoji smuggling", though U+FE0F is in everyday emoji; COMBINING GRAPHEME JOINER U+034F; the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, which are valid in JavaScript identifiers; the Khmer inherent vowels U+17B4 and U+17B5; and the Mongolian free variation selectors U+180B to U+180D and U+180F;
   - BRAILLE PATTERN BLANK U+2800;
   - the non-ASCII spaces (Zs), LINE SEPARATOR U+2028 and PARAGRAPH SEPARATOR U+2029;
   - the C0 and C1 controls other than tab, LF and CR, such as ESC (terminal escape sequences) and NEL. The repository holds none of these controls.

   Phase 18 wrote some of these raw in two tests:
   - `test/display.test.ts`, lines 65 to 71, 76, 77 and 85 (R1-A-11): U+180F, U+17B4, U+17B5, U+2800, U+180B, U+034F, U+FFA0 and U+00A0, as inputs to `escapeForDisplay` and `hasNonAscii`;
   - `test/http-edge.test.ts`, line 1826: a raw U+2028 in a request body.

   They break the house rule, but they are outside the briefed classes and not this fix's files, so I left them. Widening to `\p{Default_Ignorable_Code_Point}`, with or without U+FE0F, or to the separators, would need those two files converted to escapes first.
2. **Invalid UTF-8 other than an encoded surrogate is not reported.** That covers truncated sequences, stray continuation bytes and overlong forms. These decode to visible U+FFFD, and there are none in the repository. If wanted, "refuse any file that is not valid UTF-8" is one `TextDecoder('utf-8', { fatal: true })` check, but its hits would not carry a code point.
3. **Scope is unchanged, as briefed.** Root files (`README.md`, `CHANGELOG.md`, `package.json`, configs), `.github/` and `.planning/` are not checked. `README.md` is covered through its byte copy `docs/docs.md`, which CI compares with `cmp`, but `CHANGELOG.md` and the workflows are not covered.
4. **The tool decoding seen here as well.** While I surveyed the repository, a shell command I wrote with the escapes for U+2028 and U+00A0 reached Node with those characters raw. The same thing happened in this summary's first draft, and the widened check passed it, because both are outside its classes (point 1). I rewrote the line to name the code points. This is the same decoding 19-FIX-identity-surrogates reported. Both committed files were checked byte for byte (ASCII only, and the new check passes them). Writing escapes as `String.fromCodePoint(0x...)`, and avoiding `\u` sequences in source, is the reliable workaround.

## CTO review (2026-12-09)

The CTO accepted the first round and asked for one more: refuse the other raw invisible characters, refuse invalid UTF-8, extend the scope, and keep scanning committed files by code point. All four are done.

**(1) The other raw invisible characters are refused** (`a2453f4`). The class is now `[\p{Cf}\p{Cc}\p{Zs}\p{Zl}\p{Zp}\p{Variation_Selector}\p{Co}\p{Noncharacter_Code_Point}]`, plus a set for characters outside those classes, minus tab, LF, CR and SPACE. Newly refused:
- **Control characters (Cc) other than tab, LF and CR:** the C0 controls (ESCAPE included), the C1 controls, and DELETE (U+007F). DELETE is Cc but neither C0 nor C1; I refused it too. NUL is still never reported, because a NUL byte marks a file as binary and binary files are skipped. No tracked file has one.
- **Space separators (Zs) other than SPACE:** U+00A0, U+1680, U+2000 to U+200A, U+202F, U+205F and U+3000. Also LINE SEPARATOR (U+2028) and PARAGRAPH SEPARATOR (U+2029).
- **All 260 variation selectors** (`\p{Variation_Selector}`): U+FE00 to U+FE0F, U+E0100 to U+E01EF, and the Mongolian free variation selectors U+180B to U+180D and U+180F.
- **Listed one by one,** because their categories (Mn, Lo, So) also hold ordinary characters: COMBINING GRAPHEME JOINER (U+034F), the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), the Khmer inherent vowels (U+17B4, U+17B5) and BRAILLE PATTERN BLANK (U+2800).

**Names.** Each character prints its official name. Controls have no character name, so they print their formal name alias (ESCAPE, DELETE, NEXT LINE, CONTROL SEQUENCE INTRODUCER and so on); all 65 were checked with Python's `unicodedata.lookup`. Every flagged code point outside the class-named ranges has a name: 170 names, 138,052 flagged code points in all. The class-named ranges are the tags, VARIATION SELECTOR-n, private use, noncharacters and encoded surrogates.

**VARIATION SELECTOR-16 (U+FE0F) after an emoji: reported, not refused, as instructed.** Two tracked files hold one raw, each directly after an emoji:
- `.planning/phases/17-sdk-2-x-port-and-identity-foundation/17-VALIDATION.md`, line 138, after U+26A0 WARNING SIGN (the status legend's "flaky");
- `.planning/phases/16-sdk2-identity-spike/spike/redteam/results/redteam.jsonl`, line 10, after U+23F8 (the excepted file).

So U+FE0F directly after a code point with the Emoji property passes. Anywhere else it is refused: after a letter, at the start of a line, or after another selector. Every other variation selector is refused even after an emoji. A single U+FE0F after an emoji carries no data, and a second one is refused. The Emoji property includes the digits, `#` and `*`, so keycaps (`1`, U+FE0F, U+20E3) pass. **For the CTO:** refusing VS16 everywhere means changing 17-VALIDATION.md line 138, a planning doc I may not edit. The rule itself is one line in `isFlagged`.

**The two test files** (`0005f41`). The 11 raw characters in `test/display.test.ts` (lines 65 to 71, 76, 77 and 85) and `test/http-edge.test.ts` (line 1826) are now `\u` escapes, in uppercase hex as the files already use. All 11 were in single-quoted string literals. Visible characters (the accented e, the check mark, the CJK text) stay raw. **No behaviour change:** the TypeScript syntax trees and string-literal values of both files are identical before and after (499 and 18,076 nodes), and the two files pass the same 212 tests before and after, with the same names and results.

**(2) Invalid UTF-8 is refused** (`a2453f4`).
- **When it runs.** When a file fails `isUtf8` (`node:buffer`), each line's bytes are walked against Unicode's well-formed sequences (Table 3-7). Valid files skip the walk.
- **How hits are reported.** A run of bad bytes (a bad lead byte and the continuation bytes after it) is one `file:line:column INVALID-UTF8` hit. Its column counts the line as Node decodes it (one U+FFFD per invalid sequence), so it lines up with the character hits on the same line. An encoded surrogate keeps its own hit (`U+D800 ENCODED SURROGATE (invalid UTF-8)`) and is not also reported as INVALID-UTF8.
- **What it catches:** stray continuation bytes, a lead byte without its continuation, overlong forms (C0, C1, E0 80..9F, F0 80..8F), values above U+10FFFF (F4 90 and up, F5 to FF), truncated sequences, and Latin-1 text.

No tracked file has any.

**(3) Scope** (`a2453f4`).
- **Added:** `CHANGELOG.md` (the root file only), `.github/` and `.planning/`.
- **Exception:** `EXCEPTIONS` holds one path, with its reason in a comment: `.planning/phases/16-sdk2-identity-spike/spike/redteam/results/redteam.jsonl`. It applies to the tracked-file scan only. Named as an argument, the file is checked, and it has 6 hits.
- **Still out of scope:** the other root files and `packages/<name>/` outside `src/` and `test/`. The root files include `README.md` (copied byte for byte by `docs/docs.md` under CI's `cmp`), `CLAUDE.md`, `PLAYBOOK.md`, `package.json` and the configs. Across all 503 tracked text files, ignoring scope, the red-team record holds the only hits.

Scan results with the widened check:
- **This branch:** 472 files in scope, clean. Before `0005f41` there were 11 hits, all in the two test files.
- **`feat/19-sealed-journal` at `4479c5c`**, with 19-07 and the evidence-shape fix merged; its tree was exported and scanned read-only. 480 files in scope, the same 11 hits and nothing else, so its check is clean once this branch merges.
- **The 19-01, 19-07 and 19-10 worktrees,** tracked and untracked files: the same 11 hits each, and nothing else. The evidence-shape worktree is gone, since it has merged.

**Nothing new was flagged in a file I may not edit.**

**(4) Code-point scans.** Before each commit, the staged files went through the new check. The script, the unit test and this summary also went through an ASCII-only grep: no character outside tab, LF and printable ASCII.

**Tests** (`c73df91`): 98, up from 56.
- **New cases:** a sample of each new class with names and columns; every control but tab, LF and CR (61); every Zs but SPACE, plus U+2028 and U+2029; all 260 variation selectors, one per line, with the lists built by definition; the VS16 rule both ways; 13 invalid-UTF-8 lines; and the wider scope and its exception.
- **Mutation check:** each of 11 single changes to the script fails at least one test. The changes drop, in turn: the emoji allowance, the extra set, the tab, LF, CR and SPACE allowance, the INVALID-UTF8 hit, the run skip, the exception, the new scope, the column sort, the overlong check, Zs, and Cc. The sort mutant survived at first, because byte hits were already collected first; a line with a character hit before a bad byte now catches it.
- **Node 22.13.0, the CI floor:** `isUtf8` is present; the Unicode sets match 22.23.3 (17 Zs, 260 variation selectors, 65 Cc); the check is clean and the unit test passes 98 of 98.

**Gates (Node 22.23.3, the tree of `c73df91`), chained with `&&`, all green:**
- `npm run check:invisible`: 472 files clean;
- `npm run typecheck:test`: clean;
- `npm run test:coverage`: 78 files, 3,525 tests, 99.87% statements (9545/9557);
- `npm --prefix packages/mcpack-oidc run test:coverage`: 5 files, 416 tests, 100% statements (581/581).

**Merge notes:**
- `feat/19-sealed-journal` has moved from 3d8a31f to `4479c5c`. None of its new commits touch this branch's files.
- `a2453f4` on its own fails the first round's unit test on the summary line, whose wording changed. `c73df91`, the next commit, updates that test.

**Not done, as instructed:** no merge of the phase branch and no push. No planning doc was edited other than this summary.

## Follow-up: the report was cut short (2026-12-09)

**The failure.** CI on the phase branch failed "refuses all 260 variation selectors when not directly after an emoji, one per line". The child's stderr stopped after line 171 (`U+E0196 VARIATION SELECTOR-167`), and the summary line was missing; the exit code, 1, was right. The script wrote each hit with `console.error` and then called `process.exit(1)`. stdio pipes are asynchronous on POSIX, so writes still queued on a full pipe were dropped at exit. It showed under load, with many hits.

Commits on `fix/19-invisible-flush` (from `feat/19-sealed-journal` at 268591c):
- `15af05b` ci(19): check:invisible sets the exit code instead of calling process.exit, so the report is never cut short
- `6c5a66a` test(19): check-invisible-chars delivers all 5,000 hits and the summary, even to a slow reader
- this note

**The fix.**
- The report is joined and written with one `process.stderr.write`. The script then sets `process.exitCode = 1` and ends, and Node drains queued writes before it exits.
- The clean line goes through `process.stdout.write`.
- No `process.exit` is left in the script.
- Why not `fs.writeSync(2, ...)`: Node puts stdio pipes in non-blocking mode, so a synchronous write to a full pipe can fail with EAGAIN.

**Tests** (100 in the file):
- **5,000 hits through `spawnSync`**, with `maxBuffer` raised to 64 MiB: every line and the summary arrive. Against the old script it failed 9 of 10 runs; whether it fails depends on the parent falling behind.
- **The same 5,000 hits to a slow reader,** which leaves the pipe undrained until the child exits or 1.5 s pass. This is the deterministic one: the pipe fills, so the old script lost output in 10 of 10 runs. The fixed script waits for the reader. It costs about 1.5 s and has a 30 s timeout.

**Gates (Node 22.23.3), chained with `&&`, all green:**
- `npm run check:invisible`: 488 files clean;
- `npm run typecheck:test`: clean;
- the test file 20 times in a row: 100 of 100 each run;
- `npm run test:coverage`: 82 files, 3,714 tests, 99.83% statements (10925/10943).

**Noticed, not changed.** `scripts/release-guard.mjs` has the same pattern: `process.stderr.write` and then `process.exit(1)` (line 34), and `process.stdout.write` and then `process.exit(0)` (line 49). Each writes one short line, which goes out at once unless the pipe is already full, so the risk is small. That file is not part of this fix.
