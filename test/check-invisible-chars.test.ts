/**
 * The source hygiene guard (18-17, widened in 19-FIX-invisible-check):
 * `scripts/check-invisible-chars.mjs` refuses raw format characters (Unicode
 * category Cf), control characters other than tab, LF and CR, space
 * separators other than SPACE, line and paragraph separators, variation
 * selectors (except VARIATION SELECTOR-16 after an emoji), other invisible
 * characters, private-use characters, noncharacters and invalid UTF-8, and
 * passes ordinary text. Each case runs the script in its own process against
 * temporary files.
 *
 * Every non-ASCII or control character here is built at run time with
 * `String.fromCodePoint` or `Buffer.from([...])`, and backslashes with `BS`,
 * so this file holds no raw character for a file-writing tool to decode or
 * the check to flag.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'check-invisible-chars.mjs');
const BS = String.fromCharCode(0x5c);
const REDTEAM = '.planning/phases/16-sdk2-identity-spike/spike/redteam/results/redteam.jsonl';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-invisible-'));
  dirs.push(dir);
  return dir;
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runScript(cwd: string, files: string[]): Run {
  const run = spawnSync(process.execPath, [SCRIPT, ...files], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/**
 * Run the script on `file` with a reader that does not drain the child's
 * pipes until the child has exited or `waitMs` have passed. The pipe fills,
 * so a script that exits with writes still queued loses them every time.
 */
async function runWithSlowReader(file: string, waitMs: number): Promise<Run> {
  const child = spawn(process.execPath, [SCRIPT, file], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  clearTimeout(timer);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  const status = await closed;
  return { status, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
}

/** Write `content` to a temporary file and check it. */
function checkOne(content: string | Uint8Array): Run & { file: string } {
  const dir = tempDir();
  const file = join(dir, 'sample.ts');
  writeFileSync(file, content);
  return { ...runScript(dir, [file]), file };
}

const ch = (...codes: number[]): string => String.fromCodePoint(...codes);
const hex = (code: number): string => code.toString(16).toUpperCase().padStart(4, '0');
const range = (first: number, last: number): number[] => Array.from({ length: last - first + 1 }, (_, index) => first + index);

/** The hit lines of a failed run, after checking its summary line. */
function hitLines(run: Run, files: number): string[] {
  expect(run.status).toBe(1);
  expect(run.stdout).toBe('');
  const lines = run.stderr.trimEnd().split('\n');
  const summary = lines.pop();
  expect(summary).toBe(
    `check-invisible-chars: ${lines.length} raw invisible or unprintable character(s) or invalid UTF-8 run(s) in ${files} file(s) checked. Write characters as ${BS}u escapes and save files as UTF-8.`,
  );
  return lines;
}

function expectClean(run: Run, files: number): void {
  expect(run.stderr).toBe('');
  expect(run.stdout).toBe(`check-invisible-chars: ${files} file(s) clean.\n`);
  expect(run.status).toBe(0);
}

/** `file:line:column U+XXXX` of each hit line, without the name. */
const withoutNames = (lines: string[]): string[] => lines.map((line) => line.slice(0, line.indexOf(' ', line.indexOf(' U+') + 1)));

/** Each code point on its own line between `x` and `y`: the hits are expected at column 2 of line index + 1. */
function onePerLine(codes: number[]): { run: Run & { file: string }; expected: string[] } {
  const run = checkOne(codes.map((code) => `x${ch(code)}y`).join('\n'));
  return { run, expected: codes.map((code, index) => `${run.file}:${index + 1}:2 U+${hex(code)}`) };
}

/** Every code point (surrogates skipped) the running Node's Unicode data puts in `pattern`. */
function codePointsMatching(pattern: RegExp): number[] {
  const found: number[] = [];
  for (let code = 0; code <= 0x10ffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    if (pattern.test(String.fromCodePoint(code))) found.push(code);
  }
  return found;
}

/** The 66 noncharacters, by definition (not from the regex the script uses). */
function noncharacters(): number[] {
  const codes = range(0xfdd0, 0xfdef);
  for (let plane = 0; plane <= 0x10; plane += 1) codes.push(plane * 0x10000 + 0xfffe, plane * 0x10000 + 0xffff);
  return codes;
}

/** Refused code points and the name the check prints for each. */
const REFUSED: Array<[number, string]> = [
  // The 18-17 list, unchanged.
  [0x00ad, 'SOFT HYPHEN'],
  [0x200b, 'ZERO WIDTH SPACE'],
  [0x200c, 'ZERO WIDTH NON-JOINER'],
  [0x200d, 'ZERO WIDTH JOINER'],
  [0x200e, 'LEFT-TO-RIGHT MARK'],
  [0x200f, 'RIGHT-TO-LEFT MARK'],
  [0x202a, 'LEFT-TO-RIGHT EMBEDDING'],
  [0x202b, 'RIGHT-TO-LEFT EMBEDDING'],
  [0x202c, 'POP DIRECTIONAL FORMATTING'],
  [0x202d, 'LEFT-TO-RIGHT OVERRIDE'],
  [0x202e, 'RIGHT-TO-LEFT OVERRIDE'],
  [0x2060, 'WORD JOINER'],
  [0x2066, 'LEFT-TO-RIGHT ISOLATE'],
  [0x2067, 'RIGHT-TO-LEFT ISOLATE'],
  [0x2068, 'FIRST STRONG ISOLATE'],
  [0x2069, 'POP DIRECTIONAL ISOLATE'],
  [0xfeff, 'ZERO WIDTH NO-BREAK SPACE (BOM)'],
  // The rest of Cf (a sample; every one is checked below).
  [0x0600, 'ARABIC NUMBER SIGN'],
  [0x061c, 'ARABIC LETTER MARK'],
  [0x180e, 'MONGOLIAN VOWEL SEPARATOR'],
  [0x2062, 'INVISIBLE TIMES'],
  [0x2064, 'INVISIBLE PLUS'],
  [0x206f, 'NOMINAL DIGIT SHAPES'],
  [0xfff9, 'INTERLINEAR ANNOTATION ANCHOR'],
  [0x110bd, 'KAITHI NUMBER SIGN'],
  [0x13430, 'EGYPTIAN HIEROGLYPH VERTICAL JOINER'],
  [0x1343f, 'EGYPTIAN HIEROGLYPH END WALLED ENCLOSURE'],
  [0x1bca3, 'SHORTHAND FORMAT UP STEP'],
  [0x1d17a, 'MUSICAL SYMBOL END PHRASE'],
  [0xe0001, 'LANGUAGE TAG'],
  [0xe0020, 'TAG CHARACTER'],
  [0xe0041, 'TAG CHARACTER'],
  [0xe007e, 'TAG CHARACTER'],
  [0xe007f, 'CANCEL TAG'],
  // Controls other than tab, LF and CR (a sample; every one is checked below).
  [0x0001, 'START OF HEADING'],
  [0x0007, 'ALERT'],
  [0x0008, 'BACKSPACE'],
  [0x000b, 'LINE TABULATION'],
  [0x000c, 'FORM FEED'],
  [0x001b, 'ESCAPE'],
  [0x001f, 'INFORMATION SEPARATOR ONE'],
  [0x007f, 'DELETE'],
  [0x0080, 'PADDING CHARACTER'],
  [0x0085, 'NEXT LINE'],
  [0x009b, 'CONTROL SEQUENCE INTRODUCER'],
  [0x009f, 'APPLICATION PROGRAM COMMAND'],
  // Space separators other than SPACE (a sample; every one is checked below), and the line and paragraph separators.
  [0x00a0, 'NO-BREAK SPACE'],
  [0x1680, 'OGHAM SPACE MARK'],
  [0x2000, 'EN QUAD'],
  [0x200a, 'HAIR SPACE'],
  [0x202f, 'NARROW NO-BREAK SPACE'],
  [0x205f, 'MEDIUM MATHEMATICAL SPACE'],
  [0x3000, 'IDEOGRAPHIC SPACE'],
  [0x2028, 'LINE SEPARATOR'],
  [0x2029, 'PARAGRAPH SEPARATOR'],
  // Variation selectors (a sample; every one is checked below). U+FE0F here follows '=', not an emoji.
  [0xfe00, 'VARIATION SELECTOR-1'],
  [0xfe0e, 'VARIATION SELECTOR-15'],
  [0xfe0f, 'VARIATION SELECTOR-16'],
  [0xe0100, 'VARIATION SELECTOR-17'],
  [0xe01ef, 'VARIATION SELECTOR-256'],
  [0x180b, 'MONGOLIAN FREE VARIATION SELECTOR ONE'],
  [0x180d, 'MONGOLIAN FREE VARIATION SELECTOR THREE'],
  [0x180f, 'MONGOLIAN FREE VARIATION SELECTOR FOUR'],
  // The other invisible characters.
  [0x034f, 'COMBINING GRAPHEME JOINER'],
  [0x115f, 'HANGUL CHOSEONG FILLER'],
  [0x1160, 'HANGUL JUNGSEONG FILLER'],
  [0x3164, 'HANGUL FILLER'],
  [0xffa0, 'HALFWIDTH HANGUL FILLER'],
  [0x17b4, 'KHMER VOWEL INHERENT AQ'],
  [0x17b5, 'KHMER VOWEL INHERENT AA'],
  [0x2800, 'BRAILLE PATTERN BLANK'],
  // Private use: both ends of each range, and one inside.
  [0xe000, 'PRIVATE USE CHARACTER'],
  [0xe123, 'PRIVATE USE CHARACTER'],
  [0xf8ff, 'PRIVATE USE CHARACTER'],
  [0xf0000, 'PRIVATE USE CHARACTER'],
  [0xffffd, 'PRIVATE USE CHARACTER'],
  [0x100000, 'PRIVATE USE CHARACTER'],
  [0x10fffd, 'PRIVATE USE CHARACTER'],
  // Noncharacters (a sample; every one is checked below).
  [0xfdd0, 'NONCHARACTER'],
  [0xfdef, 'NONCHARACTER'],
  [0xfffe, 'NONCHARACTER'],
  [0xffff, 'NONCHARACTER'],
  [0x1fffe, 'NONCHARACTER'],
  [0x10ffff, 'NONCHARACTER'],
];

describe('check-invisible-chars: refused', () => {
  it.each(REFUSED.map(([code, name]): [string, string, number] => [hex(code), name, code]))(
    'U+%s is reported as %s, with its column counted in code points',
    (_hex, name, code) => {
      const run = checkOne(`${ch(0x1f600)}a=${ch(code)}b`);
      expect(hitLines(run, 1)).toEqual([`${run.file}:1:4 U+${hex(code)} ${name}`]);
    },
  );

  it('refuses every format character (Unicode category Cf) of the running Node, one per line', () => {
    const formats = codePointsMatching(/\p{Cf}/u);
    expect(formats.length).toBeGreaterThanOrEqual(170);
    const { run, expected } = onePerLine(formats);
    expect(withoutNames(hitLines(run, 1))).toEqual(expected);
  });

  it('refuses every control character but tab, LF and CR (NUL makes a file binary), one per line', () => {
    const controls = [...range(0x01, 0x08), 0x0b, 0x0c, ...range(0x0e, 0x1f), ...range(0x7f, 0x9f)];
    expect(controls).toHaveLength(61);
    const { run, expected } = onePerLine(controls);
    expect(withoutNames(hitLines(run, 1))).toEqual(expected);
  });

  it('refuses every space separator but SPACE, and the line and paragraph separators, one per line', () => {
    const spaces = [...codePointsMatching(/\p{Zs}/u).filter((code) => code !== 0x20), 0x2028, 0x2029];
    expect(spaces.length).toBeGreaterThanOrEqual(18);
    const { run, expected } = onePerLine(spaces);
    expect(withoutNames(hitLines(run, 1))).toEqual(expected);
  });

  it('refuses all 260 variation selectors when not directly after an emoji, one per line', () => {
    const selectors = [...range(0x180b, 0x180d), 0x180f, ...range(0xfe00, 0xfe0f), ...range(0xe0100, 0xe01ef)];
    expect(selectors).toHaveLength(260);
    const { run, expected } = onePerLine(selectors);
    expect(withoutNames(hitLines(run, 1))).toEqual(expected);
  });

  it('refuses all 66 noncharacters, one per line', () => {
    const codes = noncharacters();
    expect(codes).toHaveLength(66);
    const run = checkOne(codes.map((code) => ch(code)).join('\n'));
    expect(hitLines(run, 1)).toEqual(codes.map((code, index) => `${run.file}:${index + 1}:1 U+${hex(code)} NONCHARACTER`));
  });

  it('refuses VARIATION SELECTOR-16 anywhere but directly after an emoji, and every other selector after one', () => {
    const lines = [
      ch(0x61, 0xfe0f), // after a letter
      ch(0xfe0f), // at the start of a line
      ch(0x2764, 0xfe0f, 0xfe0f), // the second one follows a selector, not the emoji
      ch(0x2764, 0xfe0e), // VARIATION SELECTOR-15 after an emoji
      ch(0x1f600, 0xe0100), // VARIATION SELECTOR-17 after an emoji
    ];
    const run = checkOne(lines.join('\n'));
    expect(hitLines(run, 1)).toEqual([
      `${run.file}:1:2 U+FE0F VARIATION SELECTOR-16`,
      `${run.file}:2:1 U+FE0F VARIATION SELECTOR-16`,
      `${run.file}:3:3 U+FE0F VARIATION SELECTOR-16`,
      `${run.file}:4:2 U+FE0E VARIATION SELECTOR-15`,
      `${run.file}:5:2 U+E0100 VARIATION SELECTOR-17`,
    ]);
  });

  it('refuses surrogates encoded in the bytes (which Node decodes to U+FFFD), in column order', () => {
    const bytes = Buffer.concat([
      Buffer.from('a'),
      Buffer.from([0xed, 0xa0, 0x80]), // U+D800, a lone high surrogate
      Buffer.from('b\n'),
      Buffer.from([0xed, 0xbf, 0xbf]), // U+DFFF, a lone low surrogate, before a ZWSP on the same line
      Buffer.from(`${ch(0x200b)}\nc`),
      Buffer.from([0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80]), // U+1F600 as a CESU-8 pair: each half is reported
      Buffer.from('d'),
    ]);
    const run = checkOne(bytes);
    const surrogate = 'ENCODED SURROGATE (invalid UTF-8)';
    expect(hitLines(run, 1)).toEqual([
      `${run.file}:1:2 U+D800 ${surrogate}`,
      `${run.file}:2:1 U+DFFF ${surrogate}`,
      // Each invalid byte decodes to one U+FFFD, so it counts as one column.
      `${run.file}:2:4 U+200B ZERO WIDTH SPACE`,
      `${run.file}:3:2 U+D83D ${surrogate}`,
      `${run.file}:3:5 U+DE00 ${surrogate}`,
    ]);
  });

  it('refuses invalid UTF-8, once per run of bad bytes, with the column of the line as Node decodes it', () => {
    const lines: number[][] = [
      [0x61, 0x80, 0x62], // a stray continuation byte
      [0x61, 0x80, 0x80, 0x80, 0x62], // a run of them: one hit
      [0x61, 0xc3, 0x28], // a lead byte without its continuation
      [0x61, 0xc0, 0xaf, 0x62], // an overlong two-byte form
      [0x61, 0xe0, 0x80, 0xaf, 0x62], // an overlong three-byte form
      [0x61, 0xf0, 0x80, 0x80, 0xaf], // an overlong four-byte form
      [0x61, 0xf4, 0x90, 0x80, 0x80], // above U+10FFFF
      [0x61, 0xf5, 0x62, 0xff, 0x63], // bytes that never occur: two hits
      [0x63, 0x61, 0x66, 0xe9], // Latin-1 text
      [0x61, 0xe2, 0x82], // a truncated three-byte sequence at the end of the line
      [0x61, 0xc3, 0xc3, 0xa9], // a bad lead byte, then a valid U+00E9
      [0x61, 0x80, 0xe2, 0x80, 0x8b], // a bad byte, then a valid ZWSP, which is reported too
      [0xe2, 0x80, 0x8b, 0x61, 0x80], // a valid ZWSP, then a bad byte: the hits come out in column order
    ];
    const run = checkOne(Buffer.from(lines.flatMap((line, index) => (index === 0 ? line : [0x0a, ...line]))));
    const at = (line: number, column: number): string => `${run.file}:${line}:${column} INVALID-UTF8`;
    expect(hitLines(run, 1)).toEqual([
      at(1, 2),
      at(2, 2),
      at(3, 2),
      at(4, 2),
      at(5, 2),
      at(6, 2),
      at(7, 2),
      at(8, 2),
      at(8, 4),
      at(9, 4),
      at(10, 2),
      at(11, 2),
      at(12, 2),
      `${run.file}:12:3 U+200B ZERO WIDTH SPACE`,
      `${run.file}:13:1 U+200B ZERO WIDTH SPACE`,
      at(13, 3),
    ]);
  });

  it('reports a byte-order mark at the start of a file (handling unchanged from 18-17)', () => {
    const run = checkOne(`${ch(0xfeff)}export {};\n`);
    expect(hitLines(run, 1)).toEqual([`${run.file}:1:1 U+FEFF ZERO WIDTH NO-BREAK SPACE (BOM)`]);
  });

  it('refuses emoji built with format characters: a ZWJ sequence (as in 18-17) and a tag-sequence flag', () => {
    const family = ch(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    const england = ch(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f);
    const run = checkOne(`${family}\n${england}\n`);
    expect(hitLines(run, 1)).toEqual([
      `${run.file}:1:2 U+200D ZERO WIDTH JOINER`,
      `${run.file}:1:4 U+200D ZERO WIDTH JOINER`,
      `${run.file}:2:2 U+E0067 TAG CHARACTER`,
      `${run.file}:2:3 U+E0062 TAG CHARACTER`,
      `${run.file}:2:4 U+E0065 TAG CHARACTER`,
      `${run.file}:2:5 U+E006E TAG CHARACTER`,
      `${run.file}:2:6 U+E0067 TAG CHARACTER`,
      `${run.file}:2:7 U+E007F CANCEL TAG`,
    ]);
  });
});

describe('check-invisible-chars: passed', () => {
  it('passes plain text, emoji, CJK text, accented letters and the neighbours of each refused range', () => {
    const lines = [
      'const answer = 42;\tlet greeting = "hello, world";\r',
      // Emoji: plain, with a skin-tone modifier, a regional-indicator flag, and VARIATION SELECTOR-16 after an emoji.
      ch(0x1f600, 0x20, 0x1f680, 0x20, 0x1f44d, 0x1f3fd, 0x20, 0x1f1ef, 0x1f1f5, 0x20, 0x2764, 0xfe0f, 0x20, 0x2705),
      // VARIATION SELECTOR-16 after text-default emoji (as in 17-VALIDATION.md and the red-team record) and in keycaps.
      ch(0x26a0, 0xfe0f, 0x20, 0x23f8, 0xfe0f, 0x20, 0x31, 0xfe0f, 0x20e3, 0x20, 0x23, 0xfe0f, 0x20e3),
      // CJK: Japanese, Chinese, Korean, hiragana, and an astral ideograph (U+20BB7).
      ch(0x65e5, 0x672c, 0x8a9e, 0x20, 0x4e2d, 0x6587, 0x20, 0xd55c, 0xad6d, 0xc5b4, 0x20, 0x3042, 0x20, 0x20bb7),
      // Accented letters, precomposed and with a combining acute accent (U+0301).
      ch(0xe9, 0xf1, 0xfc, 0xc5, 0x107, 0x1ec7, 0x20, 0x65, 0x301),
      // Neighbours: below the surrogates, after private use, around U+FDD0..U+FDEF, U+FFFC and U+FFFD.
      ch(0xd7fb, 0x20, 0xf900, 0x20, 0xfdcf, 0x20, 0xfdf0, 0x20, 0xfffc, 0x20, 0xfffd),
      // Neighbours of the other refused characters: U+00A1, U+17B6, U+2801, U+3165, U+FFA1, U+FE10.
      ch(0xa1, 0x20, 0x17b6, 0x20, 0x2801, 0x20, 0x3165, 0x20, 0xffa1, 0x20, 0xfe10),
    ];
    expectClean(checkOne(lines.join('\n')), 1);
  });

  it('passes escapes written as text', () => {
    const text = [
      `const s = '${BS}u200B ${BS}u{E000} ${BS}uFFFF ${BS}uD800 ${BS}u00AD ${BS}u{E0041} ${BS}u202E ${BS}uFEFF';`,
      `const t = '${BS}u00A0 ${BS}u2028 ${BS}uFE0F ${BS}u2800 ${BS}x1B[31m ${BS}e ${BS}0';`,
      `const re = /[${BS}p{Cf}${BS}p{Co}${BS}p{Noncharacter_Code_Point}]/u;`,
      '<!-- &#x200B; &#8203; &ZeroWidthSpace; &#xE000; &nbsp; &#x1B; -->',
    ];
    expectClean(checkOne(text.join('\n')), 1);
  });

  it('skips a binary file (one with a NUL byte), as in 18-17', () => {
    expectClean(checkOne(Buffer.concat([Buffer.from([0x00, 0x1b, 0x80]), Buffer.from(ch(0x200b, 0xe000))])), 1);
  });
});

describe('check-invisible-chars: scope', () => {
  it('with no arguments, checks the tracked files in scope, CHANGELOG.md, .github/ and .planning/, but not the red-team record', () => {
    const repo = tempDir();
    const files: Record<string, string> = {
      'src/a.ts': `${ch(0x200b)}\n`,
      'packages/p/src/b.ts': `${ch(0xe000)}\n`,
      'packages/p/test/c.ts': `x${ch(0xffff)}\n`,
      'docs/ok.md': 'clean\n',
      'CHANGELOG.md': `x${ch(0x1b)}[31m\n`,
      '.github/workflows/ci.yml': `run: echo${ch(0xa0)}hi\n`,
      '.planning/notes.md': `${ch(0xffff)}\n`,
      [REDTEAM]: `{"payload":"a${ch(0x200b)}b"}\n`,
      'README.md': `${ch(0x200b)}\n`,
      'packages/p/README.md': `${ch(0xe000)}\n`,
      'packages/p/CHANGELOG.md': `${ch(0xe000)}\n`,
      'src/untracked.ts': `${ch(0x202e)}\n`,
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    const tracked = Object.keys(files).filter((path) => path !== 'src/untracked.ts');
    for (const args of [['init', '-q'], ['add', '--', ...tracked]]) {
      const git = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      expect(git.status, git.stderr).toBe(0);
    }
    expect(hitLines(runScript(repo, []), 7)).toEqual([
      '.github/workflows/ci.yml:1:10 U+00A0 NO-BREAK SPACE',
      '.planning/notes.md:1:1 U+FFFF NONCHARACTER',
      'CHANGELOG.md:1:2 U+001B ESCAPE',
      'packages/p/src/b.ts:1:1 U+E000 PRIVATE USE CHARACTER',
      'packages/p/test/c.ts:1:2 U+FFFF NONCHARACTER',
      'src/a.ts:1:1 U+200B ZERO WIDTH SPACE',
    ]);
    // The exception covers the tracked-file scan only: named as an argument, the record is checked.
    expect(hitLines(runScript(repo, [REDTEAM]), 1)).toEqual([`${REDTEAM}:1:14 U+200B ZERO WIDTH SPACE`]);
  });
});

describe('check-invisible-chars: output is never cut short', () => {
  const COUNT = 5000;
  const content = Array.from({ length: COUNT }, () => `x${ch(0x200b)}y`).join('\n');
  const expected = (file: string): string[] =>
    Array.from({ length: COUNT }, (_, index) => `${file}:${index + 1}:2 U+200B ZERO WIDTH SPACE`);

  it('writes all 5,000 hits and the summary line', () => {
    const run = checkOne(content);
    expect(hitLines(run, 1)).toEqual(expected(run.file));
  });

  it('writes all 5,000 hits and the summary line to a reader that drains the pipe only after the child exits', async () => {
    const file = join(tempDir(), 'sample.ts');
    writeFileSync(file, content);
    const run = await runWithSlowReader(file, 1500);
    expect(hitLines(run, 1)).toEqual(expected(file));
  }, 30_000);
});
