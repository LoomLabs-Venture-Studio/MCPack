---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-invisible-check
kind: fix (not a numbered plan)
status: complete
---

# 19-FIX-invisible-check Summary: `check:invisible` refuses every format character, private use, noncharacters and encoded surrogates

A follow-up to 19-FIX-identity-surrogates, "Noticed, not changed": a file-writing tool decoded valid `\u` escapes in a staged test into a raw U+E000 (private use) and a raw U+FFFF (a noncharacter), and `npm run check:invisible` passed the file, because its class listed only 17 code points. The check now refuses whole Unicode classes.

Commits on `fix/19-invisible-check` (from `feat/19-sealed-journal` at 3d8a31f):
- `29e653e` ci(19): widen check:invisible to every format character, private use, noncharacters and encoded surrogates
- `b1d5421` test(19): check-invisible-chars refusals, passes and scope
- this summary

## Files

| File | Change | Status |
|---|---|---|
| `scripts/check-invisible-chars.mjs` | the widened class, encoded-surrogate scan, names | briefed |
| `test/check-invisible-chars.test.ts` | new, 56 tests | briefed |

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

## Noticed, not changed (for the CTO)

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
