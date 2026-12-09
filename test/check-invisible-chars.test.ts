/**
 * The source hygiene guard (18-17, widened in 19-FIX-invisible-check):
 * `scripts/check-invisible-chars.mjs` refuses raw format characters (Unicode
 * category Cf), private-use characters, noncharacters and surrogates encoded
 * in a file's bytes, and passes ordinary text. Each case runs the script in
 * its own process against temporary files.
 *
 * Every non-ASCII character here is built at run time with
 * `String.fromCodePoint`, and backslashes with `BS`, so this file holds no raw
 * character for a file-writing tool to decode or the check to flag.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'check-invisible-chars.mjs');
const BS = String.fromCharCode(0x5c);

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
  const run = spawnSync(process.execPath, [SCRIPT, ...files], { cwd, encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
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

/** The `file:line:column U+XXXX NAME` lines of a failed run, after checking its summary line. */
function hitLines(run: Run, files: number): string[] {
  expect(run.status).toBe(1);
  expect(run.stdout).toBe('');
  const lines = run.stderr.trimEnd().split('\n');
  const summary = lines.pop();
  expect(summary).toBe(
    `check-invisible-chars: ${lines.length} raw format, private-use, noncharacter or surrogate character(s) in ${files} file(s) checked. Write them as ${BS}u escapes.`,
  );
  return lines;
}

function expectClean(run: Run, files: number): void {
  expect(run.stderr).toBe('');
  expect(run.stdout).toBe(`check-invisible-chars: ${files} file(s) clean.\n`);
  expect(run.status).toBe(0);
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
  const codes: number[] = [];
  for (let code = 0xfdd0; code <= 0xfdef; code += 1) codes.push(code);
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
    const run = checkOne(formats.map((code) => `x${ch(code)}y`).join('\n'));
    const lines = hitLines(run, 1);
    expect(lines.map((line) => line.slice(0, line.indexOf(' ', line.indexOf(' U+') + 1)))).toEqual(
      formats.map((code, index) => `${run.file}:${index + 1}:2 U+${hex(code)}`),
    );
  });

  it('refuses all 66 noncharacters, one per line', () => {
    const codes = noncharacters();
    expect(codes).toHaveLength(66);
    const run = checkOne(codes.map((code) => ch(code)).join('\n'));
    expect(hitLines(run, 1)).toEqual(codes.map((code, index) => `${run.file}:${index + 1}:1 U+${hex(code)} NONCHARACTER`));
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
      // Emoji: plain, with a skin-tone modifier, a regional-indicator flag, and VARIATION SELECTOR-16 (Mn, not Cf).
      ch(0x1f600, 0x20, 0x1f680, 0x20, 0x1f44d, 0x1f3fd, 0x20, 0x1f1ef, 0x1f1f5, 0x20, 0x2764, 0xfe0f, 0x20, 0x2705),
      // CJK: Japanese, Chinese, Korean, hiragana, and an astral ideograph (U+20BB7).
      ch(0x65e5, 0x672c, 0x8a9e, 0x20, 0x4e2d, 0x6587, 0x20, 0xd55c, 0xad6d, 0xc5b4, 0x20, 0x3042, 0x20, 0x20bb7),
      // Accented letters, precomposed and with a combining acute accent (U+0301).
      ch(0xe9, 0xf1, 0xfc, 0xc5, 0x107, 0x1ec7, 0x20, 0x65, 0x301),
      // Neighbours: below the surrogates, after private use, around U+FDD0..U+FDEF, U+FFFC and U+FFFD.
      ch(0xd7fb, 0x20, 0xf900, 0x20, 0xfdcf, 0x20, 0xfdf0, 0x20, 0xfffc, 0x20, 0xfffd),
    ];
    expectClean(checkOne(lines.join('\n')), 1);
  });

  it('passes escapes written as text', () => {
    const text = [
      `const s = '${BS}u200B ${BS}u{E000} ${BS}uFFFF ${BS}uD800 ${BS}u00AD ${BS}u{E0041} ${BS}u202E ${BS}uFEFF';`,
      `const re = /[${BS}p{Cf}${BS}p{Co}${BS}p{Noncharacter_Code_Point}]/u;`,
      '<!-- &#x200B; &#8203; &ZeroWidthSpace; &#xE000; -->',
    ];
    expectClean(checkOne(text.join('\n')), 1);
  });

  it('skips a binary file (one with a NUL byte), as in 18-17', () => {
    expectClean(checkOne(Buffer.concat([Buffer.from([0x00]), Buffer.from(ch(0x200b, 0xe000))])), 1);
  });
});

describe('check-invisible-chars: scope', () => {
  it('with no arguments, checks only the tracked files under the in-scope directories', () => {
    const repo = tempDir();
    const files: Record<string, string> = {
      'src/a.ts': `${ch(0x200b)}\n`,
      'packages/p/src/b.ts': `${ch(0xe000)}\n`,
      'packages/p/test/c.ts': `x${ch(0xffff)}\n`,
      'docs/ok.md': 'clean\n',
      '.planning/notes.md': `${ch(0xffff)}\n`,
      'README.md': `${ch(0x200b)}\n`,
      'packages/p/README.md': `${ch(0xe000)}\n`,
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
    expect(hitLines(runScript(repo, []), 4)).toEqual([
      'packages/p/src/b.ts:1:1 U+E000 PRIVATE USE CHARACTER',
      'packages/p/test/c.ts:1:2 U+FFFF NONCHARACTER',
      'src/a.ts:1:1 U+200B ZERO WIDTH SPACE',
    ]);
  });
});
