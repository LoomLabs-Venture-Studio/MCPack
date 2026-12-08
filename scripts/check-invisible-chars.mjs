#!/usr/bin/env node
/**
 * Source hygiene guard (Trojan Source, CVE-2021-42574): fail when a tracked
 * source file holds a raw invisible or bidirectional control character.
 * Write such characters as `\u` escapes instead.
 *
 * Flagged: the BiDi embeddings, overrides and isolates (U+202A to U+202E,
 * U+2066 to U+2069), the zero-width and directional marks (U+200B to U+200F),
 * WORD JOINER (U+2060), SOFT HYPHEN (U+00AD) and the byte-order mark (U+FEFF).
 *
 * Scope: every file `git ls-files` lists under `src/`, `test/`, `examples/`,
 * `docs/`, `scripts/`, and `packages/<name>/src/` or `packages/<name>/test/`.
 * Planning artifacts (`.planning/`) are out of scope. Files with a NUL byte
 * are binary and skipped. With file arguments, checks exactly those files.
 *
 * Prints one `file:line:column U+XXXX NAME` per hit and exits 1, or exits 0.
 * Node built-ins only.
 *
 * Usage: node scripts/check-invisible-chars.mjs [file ...]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const NAMES = new Map([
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
]);

const FLAGGED = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const IN_SCOPE = /^(?:src|test|examples|docs|scripts)\/|^packages\/[^/]+\/(?:src|test)\//;

/** The tracked files in scope, from `git ls-files -z`. */
function trackedFiles() {
  const listed = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return listed.split('\0').filter((path) => path !== '' && IN_SCOPE.test(path));
}

/** Every flagged character of `path` as `file:line:column U+XXXX NAME`. */
function hitsIn(path) {
  const bytes = readFileSync(path);
  if (bytes.includes(0)) return [];
  const hits = [];
  const lines = bytes.toString('utf8').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!FLAGGED.test(line)) continue;
    let column = 0;
    for (const char of line) {
      column += 1;
      const code = char.codePointAt(0);
      const name = NAMES.get(code);
      if (name !== undefined) {
        hits.push(`${path}:${index + 1}:${column} U+${code.toString(16).toUpperCase().padStart(4, '0')} ${name}`);
      }
    }
  }
  return hits;
}

const files = process.argv.length > 2 ? process.argv.slice(2) : trackedFiles();
const hits = files.flatMap(hitsIn);
if (hits.length > 0) {
  for (const hit of hits) console.error(hit);
  console.error(
    `check-invisible-chars: ${hits.length} raw invisible or bidirectional character(s) in ${files.length} file(s) checked. Write them as \\u escapes.`,
  );
  process.exit(1);
}
console.log(`check-invisible-chars: ${files.length} file(s) clean.`);
