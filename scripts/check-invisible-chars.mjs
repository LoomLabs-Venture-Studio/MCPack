#!/usr/bin/env node
/**
 * Source hygiene guard (Trojan Source, CVE-2021-42574): fail when a tracked
 * source file holds a raw invisible, bidirectional or otherwise unprintable
 * character. Write such characters as `\u` escapes instead.
 *
 * Flagged:
 * - every format character (Unicode category Cf), none exempt: the BiDi
 *   embeddings, overrides and isolates, the zero-width characters and
 *   directional marks, WORD JOINER and the invisible operators, SOFT HYPHEN,
 *   the byte-order mark (U+FEFF, at the start of a file too), the tag
 *   characters (U+E0001, U+E0020 to U+E007F) and the rest;
 * - private-use characters (category Co): U+E000 to U+F8FF, U+F0000 to
 *   U+FFFFD and U+100000 to U+10FFFD;
 * - noncharacters: U+FDD0 to U+FDEF, and the last two code points of every
 *   plane (U+FFFE and U+FFFF, U+1FFFE and U+1FFFF, ..., U+10FFFF);
 * - surrogates (U+D800 to U+DFFF) encoded in the file's bytes (ED A0..BF
 *   80..BF). UTF-8 forbids them, so Node decodes those bytes to U+FFFD and
 *   never to a lone surrogate; they are found in the bytes instead. Each
 *   half of an encoded pair (CESU-8) is reported.
 * The Cf, Co and noncharacter sets come from the running Node's Unicode data.
 *
 * Scope: every file `git ls-files` lists under `src/`, `test/`, `examples/`,
 * `docs/`, `scripts/`, and `packages/<name>/src/` or `packages/<name>/test/`.
 * Planning artifacts (`.planning/`) are out of scope. Files with a NUL byte
 * are binary and skipped. With file arguments, checks exactly those files.
 *
 * Prints one `file:line:column U+XXXX NAME` per hit (the column counts code
 * points; each invalid UTF-8 byte counts as one) and exits 1, or exits 0.
 * Node built-ins only.
 *
 * Usage: node scripts/check-invisible-chars.mjs [file ...]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** Official names of the format characters (Cf), in runs: the first code point, then one name per code point. */
const NAMED_RUNS = [
  [0x00ad, 'SOFT HYPHEN'],
  [0x0600, 'ARABIC NUMBER SIGN', 'ARABIC SIGN SANAH', 'ARABIC FOOTNOTE MARKER', 'ARABIC SIGN SAFHA', 'ARABIC SIGN SAMVAT', 'ARABIC NUMBER MARK ABOVE'],
  [0x061c, 'ARABIC LETTER MARK'],
  [0x06dd, 'ARABIC END OF AYAH'],
  [0x070f, 'SYRIAC ABBREVIATION MARK'],
  [0x0890, 'ARABIC POUND MARK ABOVE', 'ARABIC PIASTRE MARK ABOVE'],
  [0x08e2, 'ARABIC DISPUTED END OF AYAH'],
  [0x180e, 'MONGOLIAN VOWEL SEPARATOR'],
  [0x200b, 'ZERO WIDTH SPACE', 'ZERO WIDTH NON-JOINER', 'ZERO WIDTH JOINER', 'LEFT-TO-RIGHT MARK', 'RIGHT-TO-LEFT MARK'],
  [0x202a, 'LEFT-TO-RIGHT EMBEDDING', 'RIGHT-TO-LEFT EMBEDDING', 'POP DIRECTIONAL FORMATTING', 'LEFT-TO-RIGHT OVERRIDE', 'RIGHT-TO-LEFT OVERRIDE'],
  [0x2060, 'WORD JOINER', 'FUNCTION APPLICATION', 'INVISIBLE TIMES', 'INVISIBLE SEPARATOR', 'INVISIBLE PLUS'],
  [0x2066, 'LEFT-TO-RIGHT ISOLATE', 'RIGHT-TO-LEFT ISOLATE', 'FIRST STRONG ISOLATE', 'POP DIRECTIONAL ISOLATE'],
  [0x206a, 'INHIBIT SYMMETRIC SWAPPING', 'ACTIVATE SYMMETRIC SWAPPING', 'INHIBIT ARABIC FORM SHAPING', 'ACTIVATE ARABIC FORM SHAPING'],
  [0x206e, 'NATIONAL DIGIT SHAPES', 'NOMINAL DIGIT SHAPES'],
  [0xfeff, 'ZERO WIDTH NO-BREAK SPACE (BOM)'],
  [0xfff9, 'INTERLINEAR ANNOTATION ANCHOR', 'INTERLINEAR ANNOTATION SEPARATOR', 'INTERLINEAR ANNOTATION TERMINATOR'],
  [0x110bd, 'KAITHI NUMBER SIGN'],
  [0x110cd, 'KAITHI NUMBER SIGN ABOVE'],
  [
    0x13430,
    ...[
      'VERTICAL JOINER', 'HORIZONTAL JOINER', 'INSERT AT TOP START', 'INSERT AT BOTTOM START', 'INSERT AT TOP END',
      'INSERT AT BOTTOM END', 'OVERLAY MIDDLE', 'BEGIN SEGMENT', 'END SEGMENT', 'INSERT AT MIDDLE', 'INSERT AT TOP',
      'INSERT AT BOTTOM', 'BEGIN ENCLOSURE', 'END ENCLOSURE', 'BEGIN WALLED ENCLOSURE', 'END WALLED ENCLOSURE',
    ].map((name) => `EGYPTIAN HIEROGLYPH ${name}`),
  ],
  [0x1bca0, 'SHORTHAND FORMAT LETTER OVERLAP', 'SHORTHAND FORMAT CONTINUING OVERLAP', 'SHORTHAND FORMAT DOWN STEP', 'SHORTHAND FORMAT UP STEP'],
  [
    0x1d173,
    ...['BEGIN BEAM', 'END BEAM', 'BEGIN TIE', 'END TIE', 'BEGIN SLUR', 'END SLUR', 'BEGIN PHRASE', 'END PHRASE'].map(
      (name) => `MUSICAL SYMBOL ${name}`,
    ),
  ],
  [0xe0001, 'LANGUAGE TAG'],
  [0xe007f, 'CANCEL TAG'],
];
const NAMES = new Map(NAMED_RUNS.flatMap(([first, ...names]) => names.map((name, offset) => [first + offset, name])));

const FLAGGED = /[\p{Cf}\p{Co}\p{Noncharacter_Code_Point}]/u;
const PRIVATE_USE = /\p{Co}/u;
const NONCHARACTER = /\p{Noncharacter_Code_Point}/u;
const IN_SCOPE = /^(?:src|test|examples|docs|scripts)\/|^packages\/[^/]+\/(?:src|test)\//;

/** The tracked files in scope, from `git ls-files -z`. */
function trackedFiles() {
  const listed = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return listed.split('\0').filter((path) => path !== '' && IN_SCOPE.test(path));
}

/** The name printed for a flagged code point: the official name, or its class. */
function nameOf(code) {
  const name = NAMES.get(code);
  if (name !== undefined) return name;
  if (code >= 0xd800 && code <= 0xdfff) return 'ENCODED SURROGATE (invalid UTF-8)';
  if (code >= 0xe0020 && code <= 0xe007e) return 'TAG CHARACTER';
  const char = String.fromCodePoint(code);
  if (PRIVATE_USE.test(char)) return 'PRIVATE USE CHARACTER';
  if (NONCHARACTER.test(char)) return 'NONCHARACTER';
  return 'FORMAT CHARACTER';
}

/** `[column, code point]` of every flagged character in one line's bytes, by column. */
function lineHits(bytes) {
  const found = [];
  const text = bytes.toString('utf8');
  if (FLAGGED.test(text)) {
    let column = 0;
    for (const char of text) {
      column += 1;
      if (FLAGGED.test(char)) found.push([column, char.codePointAt(0)]);
    }
  }
  for (let at = bytes.indexOf(0xed); at !== -1; at = bytes.indexOf(0xed, at + 1)) {
    const second = bytes[at + 1];
    const third = bytes[at + 2];
    if (second >= 0xa0 && second <= 0xbf && third >= 0x80 && third <= 0xbf) {
      const column = [...bytes.subarray(0, at).toString('utf8')].length + 1;
      found.push([column, 0xd000 | ((second & 0x3f) << 6) | (third & 0x3f)]);
    }
  }
  return found.sort((a, b) => a[0] - b[0]);
}

/** Every flagged character of `path` as `file:line:column U+XXXX NAME`. */
function hitsIn(path) {
  const bytes = readFileSync(path);
  if (bytes.includes(0)) return [];
  const hits = [];
  let start = 0;
  for (let line = 1; start <= bytes.length; line += 1) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline === -1 ? bytes.length : newline;
    for (const [column, code] of lineHits(bytes.subarray(start, end))) {
      hits.push(`${path}:${line}:${column} U+${code.toString(16).toUpperCase().padStart(4, '0')} ${nameOf(code)}`);
    }
    start = end + 1;
  }
  return hits;
}

const files = process.argv.length > 2 ? process.argv.slice(2) : trackedFiles();
const hits = files.flatMap(hitsIn);
if (hits.length > 0) {
  for (const hit of hits) console.error(hit);
  console.error(
    `check-invisible-chars: ${hits.length} raw format, private-use, noncharacter or surrogate character(s) in ${files.length} file(s) checked. Write them as \\u escapes.`,
  );
  process.exit(1);
}
console.log(`check-invisible-chars: ${files.length} file(s) clean.`);
