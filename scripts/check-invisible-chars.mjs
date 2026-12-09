#!/usr/bin/env node
/**
 * Source hygiene guard (Trojan Source, CVE-2021-42574): fail when a tracked
 * text file holds a raw invisible, bidirectional, control or otherwise
 * unprintable character, or is not valid UTF-8. Write such characters as `\u`
 * escapes instead.
 *
 * Flagged:
 * - every format character (Unicode category Cf), none exempt: the BiDi
 *   embeddings, overrides and isolates, the zero-width characters and
 *   directional marks, WORD JOINER and the invisible operators, SOFT HYPHEN,
 *   the byte-order mark (U+FEFF, at the start of a file too), the tag
 *   characters (U+E0001, U+E0020 to U+E007F) and the rest;
 * - control characters (Cc) other than tab, LF and CR: the C0 controls
 *   (ESCAPE included), DELETE and the C1 controls;
 * - space separators (Zs) other than SPACE, and LINE SEPARATOR and
 *   PARAGRAPH SEPARATOR;
 * - variation selectors: U+FE00 to U+FE0F, U+E0100 to U+E01EF and the
 *   Mongolian U+180B to U+180D and U+180F. VARIATION SELECTOR-16 (U+FE0F)
 *   directly after an emoji is allowed: that is its everyday use;
 * - other invisible characters: COMBINING GRAPHEME JOINER (U+034F), the
 *   Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), the Khmer inherent
 *   vowels (U+17B4, U+17B5) and BRAILLE PATTERN BLANK (U+2800);
 * - private-use characters (category Co): U+E000 to U+F8FF, U+F0000 to
 *   U+FFFFD and U+100000 to U+10FFFD;
 * - noncharacters: U+FDD0 to U+FDEF, and the last two code points of every
 *   plane (U+FFFE and U+FFFF, U+1FFFE and U+1FFFF, ..., U+10FFFF);
 * - invalid UTF-8, once per run of bad bytes. A surrogate encoded in the
 *   bytes (ED A0..BF 80..BF) is reported with the code point it encodes:
 *   Node decodes those bytes to U+FFFD, never to a lone surrogate, so they
 *   are found in the bytes. Each half of an encoded pair (CESU-8) is reported.
 * The Unicode classes come from the running Node's Unicode data.
 *
 * Scope: every file `git ls-files` lists under `src/`, `test/`, `examples/`,
 * `docs/`, `scripts/`, `.github/`, `.planning/`, `packages/<name>/src/` or
 * `packages/<name>/test/`, and `CHANGELOG.md`, except the files in
 * EXCEPTIONS. Files with a NUL byte are binary and skipped. With file
 * arguments, checks exactly those files.
 *
 * Prints one `file:line:column U+XXXX NAME` per character and one
 * `file:line:column INVALID-UTF8` per run of invalid bytes, and exits 1, or
 * exits 0. The column counts code points of the line as Node decodes it (an
 * invalid byte sequence decodes to one U+FFFD and counts as one). The report
 * is written in one go and the exit code set, never process.exit(), so a slow
 * reader gets every line.
 * Node built-ins only.
 *
 * Usage: node scripts/check-invisible-chars.mjs [file ...]
 */
import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const IN_SCOPE = /^(?:src|test|examples|docs|scripts|\.github|\.planning)\/|^packages\/[^/]+\/(?:src|test)\/|^CHANGELOG\.md$/;

/** In-scope tracked files that are deliberately not checked, each with its reason. */
const EXCEPTIONS = new Set([
  // Phase 16's recorded red-team results: the raw zero-width characters in its payloads are the evidence.
  '.planning/phases/16-sdk2-identity-spike/spike/redteam/results/redteam.jsonl',
]);

/** The formal name aliases of the C0 (U+0000 to U+001F) and C1 (U+0080 to U+009F) controls. */
const C0_NAMES = [
  'NULL', 'START OF HEADING', 'START OF TEXT', 'END OF TEXT', 'END OF TRANSMISSION', 'ENQUIRY', 'ACKNOWLEDGE', 'ALERT',
  'BACKSPACE', 'CHARACTER TABULATION', 'LINE FEED', 'LINE TABULATION', 'FORM FEED', 'CARRIAGE RETURN', 'SHIFT OUT',
  'SHIFT IN', 'DATA LINK ESCAPE', 'DEVICE CONTROL ONE', 'DEVICE CONTROL TWO', 'DEVICE CONTROL THREE',
  'DEVICE CONTROL FOUR', 'NEGATIVE ACKNOWLEDGE', 'SYNCHRONOUS IDLE', 'END OF TRANSMISSION BLOCK', 'CANCEL',
  'END OF MEDIUM', 'SUBSTITUTE', 'ESCAPE', 'INFORMATION SEPARATOR FOUR', 'INFORMATION SEPARATOR THREE',
  'INFORMATION SEPARATOR TWO', 'INFORMATION SEPARATOR ONE',
];
const C1_NAMES = [
  'PADDING CHARACTER', 'HIGH OCTET PRESET', 'BREAK PERMITTED HERE', 'NO BREAK HERE', 'INDEX', 'NEXT LINE',
  'START OF SELECTED AREA', 'END OF SELECTED AREA', 'CHARACTER TABULATION SET',
  'CHARACTER TABULATION WITH JUSTIFICATION', 'LINE TABULATION SET', 'PARTIAL LINE FORWARD', 'PARTIAL LINE BACKWARD',
  'REVERSE LINE FEED', 'SINGLE SHIFT TWO', 'SINGLE SHIFT THREE', 'DEVICE CONTROL STRING', 'PRIVATE USE ONE',
  'PRIVATE USE TWO', 'SET TRANSMIT STATE', 'CANCEL CHARACTER', 'MESSAGE WAITING', 'START OF GUARDED AREA',
  'END OF GUARDED AREA', 'START OF STRING', 'SINGLE GRAPHIC CHARACTER INTRODUCER', 'SINGLE CHARACTER INTRODUCER',
  'CONTROL SEQUENCE INTRODUCER', 'STRING TERMINATOR', 'OPERATING SYSTEM COMMAND', 'PRIVACY MESSAGE',
  'APPLICATION PROGRAM COMMAND',
];

/** Official names (control aliases for Cc), in runs: the first code point, then one name per code point. */
const NAMED_RUNS = [
  [0x0000, ...C0_NAMES],
  [0x007f, 'DELETE', ...C1_NAMES, 'NO-BREAK SPACE'],
  [0x00ad, 'SOFT HYPHEN'],
  [0x034f, 'COMBINING GRAPHEME JOINER'],
  [0x0600, 'ARABIC NUMBER SIGN', 'ARABIC SIGN SANAH', 'ARABIC FOOTNOTE MARKER', 'ARABIC SIGN SAFHA', 'ARABIC SIGN SAMVAT', 'ARABIC NUMBER MARK ABOVE'],
  [0x061c, 'ARABIC LETTER MARK'],
  [0x06dd, 'ARABIC END OF AYAH'],
  [0x070f, 'SYRIAC ABBREVIATION MARK'],
  [0x0890, 'ARABIC POUND MARK ABOVE', 'ARABIC PIASTRE MARK ABOVE'],
  [0x08e2, 'ARABIC DISPUTED END OF AYAH'],
  [0x115f, 'HANGUL CHOSEONG FILLER', 'HANGUL JUNGSEONG FILLER'],
  [0x1680, 'OGHAM SPACE MARK'],
  [0x17b4, 'KHMER VOWEL INHERENT AQ', 'KHMER VOWEL INHERENT AA'],
  [
    0x180b,
    'MONGOLIAN FREE VARIATION SELECTOR ONE', 'MONGOLIAN FREE VARIATION SELECTOR TWO', 'MONGOLIAN FREE VARIATION SELECTOR THREE',
    'MONGOLIAN VOWEL SEPARATOR', 'MONGOLIAN FREE VARIATION SELECTOR FOUR',
  ],
  [
    0x2000,
    'EN QUAD', 'EM QUAD', 'EN SPACE', 'EM SPACE', 'THREE-PER-EM SPACE', 'FOUR-PER-EM SPACE', 'SIX-PER-EM SPACE',
    'FIGURE SPACE', 'PUNCTUATION SPACE', 'THIN SPACE', 'HAIR SPACE',
    'ZERO WIDTH SPACE', 'ZERO WIDTH NON-JOINER', 'ZERO WIDTH JOINER', 'LEFT-TO-RIGHT MARK', 'RIGHT-TO-LEFT MARK',
  ],
  [
    0x2028,
    'LINE SEPARATOR', 'PARAGRAPH SEPARATOR',
    'LEFT-TO-RIGHT EMBEDDING', 'RIGHT-TO-LEFT EMBEDDING', 'POP DIRECTIONAL FORMATTING', 'LEFT-TO-RIGHT OVERRIDE', 'RIGHT-TO-LEFT OVERRIDE',
    'NARROW NO-BREAK SPACE',
  ],
  [0x205f, 'MEDIUM MATHEMATICAL SPACE', 'WORD JOINER', 'FUNCTION APPLICATION', 'INVISIBLE TIMES', 'INVISIBLE SEPARATOR', 'INVISIBLE PLUS'],
  [0x2066, 'LEFT-TO-RIGHT ISOLATE', 'RIGHT-TO-LEFT ISOLATE', 'FIRST STRONG ISOLATE', 'POP DIRECTIONAL ISOLATE'],
  [0x206a, 'INHIBIT SYMMETRIC SWAPPING', 'ACTIVATE SYMMETRIC SWAPPING', 'INHIBIT ARABIC FORM SHAPING', 'ACTIVATE ARABIC FORM SHAPING'],
  [0x206e, 'NATIONAL DIGIT SHAPES', 'NOMINAL DIGIT SHAPES'],
  [0x2800, 'BRAILLE PATTERN BLANK'],
  [0x3000, 'IDEOGRAPHIC SPACE'],
  [0x3164, 'HANGUL FILLER'],
  [0xfeff, 'ZERO WIDTH NO-BREAK SPACE (BOM)'],
  [0xffa0, 'HALFWIDTH HANGUL FILLER'],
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

const FLAGGED_CLASSES = /[\p{Cf}\p{Cc}\p{Zs}\p{Zl}\p{Zp}\p{Variation_Selector}\p{Co}\p{Noncharacter_Code_Point}]/u;
/** Invisible characters outside those classes. */
const ALSO_FLAGGED = new Set([0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x2800, 0x3164, 0xffa0]);
/** Tab, LF, CR and SPACE, which the classes include. */
const ALLOWED = new Set([0x09, 0x0a, 0x0d, 0x20]);
const VARIATION_SELECTOR_16 = 0xfe0f;
const EMOJI = /\p{Emoji}/u;
const PRIVATE_USE = /\p{Co}/u;
const NONCHARACTER = /\p{Noncharacter_Code_Point}/u;
const NOT_PRINTABLE_ASCII = /[^ -~]/;
const INVALID_UTF8 = -1;

/** The tracked files in scope, from `git ls-files -z`. */
function trackedFiles() {
  const listed = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return listed.split('\0').filter((path) => path !== '' && IN_SCOPE.test(path) && !EXCEPTIONS.has(path));
}

/** Whether `char` is flagged, given the character before it on the line (for VARIATION SELECTOR-16). */
function isFlagged(char, previous) {
  const code = char.codePointAt(0);
  if (ALLOWED.has(code)) return false;
  if (code === VARIATION_SELECTOR_16 && previous !== undefined && EMOJI.test(previous)) return false;
  return ALSO_FLAGGED.has(code) || FLAGGED_CLASSES.test(char);
}

/** The name printed for a flagged code point: the official name, or its class. */
function nameOf(code) {
  const name = NAMES.get(code);
  if (name !== undefined) return name;
  if (code >= 0xd800 && code <= 0xdfff) return 'ENCODED SURROGATE (invalid UTF-8)';
  if (code >= 0xe0020 && code <= 0xe007e) return 'TAG CHARACTER';
  if (code >= 0xfe00 && code <= 0xfe0f) return `VARIATION SELECTOR-${code - 0xfe00 + 1}`;
  if (code >= 0xe0100 && code <= 0xe01ef) return `VARIATION SELECTOR-${code - 0xe0100 + 17}`;
  const char = String.fromCodePoint(code);
  if (PRIVATE_USE.test(char)) return 'PRIVATE USE CHARACTER';
  if (NONCHARACTER.test(char)) return 'NONCHARACTER';
  return 'FORMAT CHARACTER';
}

/** The length of the well-formed UTF-8 sequence at `at` (Unicode Table 3-7), or 0. */
function sequenceLength(bytes, at) {
  const lead = bytes[at];
  if (lead <= 0x7f) return 1;
  let length;
  let low = 0x80;
  let high = 0xbf;
  if (lead >= 0xc2 && lead <= 0xdf) {
    length = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    length = 3;
    if (lead === 0xe0) low = 0xa0;
    if (lead === 0xed) high = 0x9f;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    length = 4;
    if (lead === 0xf0) low = 0x90;
    if (lead === 0xf4) high = 0x8f;
  } else {
    return 0;
  }
  if (!(bytes[at + 1] >= low && bytes[at + 1] <= high)) return 0;
  for (let next = at + 2; next < at + length; next += 1) {
    if (!(bytes[next] >= 0x80 && bytes[next] <= 0xbf)) return 0;
  }
  return length;
}

/** `[column, code point or INVALID_UTF8]` for each encoded surrogate or run of invalid bytes in one line. */
function byteHits(bytes) {
  const found = [];
  let at = 0;
  while (at < bytes.length) {
    const length = sequenceLength(bytes, at);
    if (length > 0) {
      at += length;
      continue;
    }
    const column = [...bytes.subarray(0, at).toString('utf8')].length + 1;
    const second = bytes[at + 1];
    const third = bytes[at + 2];
    if (bytes[at] === 0xed && second >= 0xa0 && second <= 0xbf && third >= 0x80 && third <= 0xbf) {
      found.push([column, 0xd000 | ((second & 0x3f) << 6) | (third & 0x3f)]);
      at += 3;
    } else {
      found.push([column, INVALID_UTF8]);
      at += 1;
      while (at < bytes.length && bytes[at] >= 0x80 && bytes[at] <= 0xbf) at += 1;
    }
  }
  return found;
}

/** `[column, code point or INVALID_UTF8]` of every hit in one line's bytes, by column. */
function lineHits(bytes, validUtf8) {
  const found = validUtf8 ? [] : byteHits(bytes);
  const text = bytes.toString('utf8');
  if (NOT_PRINTABLE_ASCII.test(text)) {
    let column = 0;
    let previous;
    for (const char of text) {
      column += 1;
      if (isFlagged(char, previous)) found.push([column, char.codePointAt(0)]);
      previous = char;
    }
  }
  return found.sort((a, b) => a[0] - b[0]);
}

/** Every hit in `path`, as `file:line:column U+XXXX NAME` or `file:line:column INVALID-UTF8`. */
function hitsIn(path) {
  const bytes = readFileSync(path);
  if (bytes.includes(0)) return [];
  const validUtf8 = isUtf8(bytes);
  const hits = [];
  let start = 0;
  for (let line = 1; start <= bytes.length; line += 1) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline === -1 ? bytes.length : newline;
    for (const [column, code] of lineHits(bytes.subarray(start, end), validUtf8)) {
      const what = code === INVALID_UTF8 ? 'INVALID-UTF8' : `U+${code.toString(16).toUpperCase().padStart(4, '0')} ${nameOf(code)}`;
      hits.push(`${path}:${line}:${column} ${what}`);
    }
    start = end + 1;
  }
  return hits;
}

const files = process.argv.length > 2 ? process.argv.slice(2) : trackedFiles();
const hits = files.flatMap(hitsIn);
// Set the exit code and let the script end: process.exit() can drop writes
// still queued on a pipe (stdio pipes are asynchronous on POSIX), which cut
// the report short under load. Node drains the queue before it exits.
if (hits.length > 0) {
  const summary =
    `check-invisible-chars: ${hits.length} raw invisible or unprintable character(s) or invalid UTF-8 run(s) in ${files.length} file(s) checked. Write characters as \\u escapes and save files as UTF-8.`;
  process.stderr.write(`${[...hits, summary].join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`check-invisible-chars: ${files.length} file(s) clean.\n`);
}
