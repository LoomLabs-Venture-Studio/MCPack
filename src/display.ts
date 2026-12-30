/**
 * Approver display helpers (ADR-004 decision 10; R-25; FU-09).
 *
 * Every string an approval screen shows has its C0 and C1 control
 * characters, BiDi controls and other invisible format characters written as
 * visible `\u{…}` escapes, so two values that differ only by an invisible
 * character look different. `isMixedScript` flags look-alike targets that mix
 * Unicode scripts (a Cyrillic "о" in `prod-db`), which escaping can't catch;
 * `hasNonAscii` flags any character outside ASCII, which also catches a
 * whole-word look-alike written in one other script (R1-A-11).
 *
 * @since v2.0 (Phase 18)
 */

/**
 * Characters made visible: controls (Cc: C0, DEL, C1 incl. U+0085), format
 * characters (Cf: BiDi controls, zero-width characters, soft hyphen, BOM, tag
 * characters), line and paragraph separators, spaces other than U+0020,
 * lone surrogates, the combining grapheme joiner (U+034F), the Hangul fillers
 * (U+115F, U+1160, U+3164, U+FFA0), the Khmer inherent vowels (U+17B4,
 * U+17B5), the Mongolian free variation selectors (U+180B to U+180D, U+180F),
 * the Braille blank (U+2800) and the variation selectors (U+FE00 to U+FE0F,
 * U+E0100 to U+E01EF).
 */
const INVISIBLE =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\u{034F}\u{115F}\u{1160}\u{17B4}\u{17B5}\u{180B}-\u{180D}\u{180F}\u{2800}\u{3164}\u{FFA0}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]|(?! )\p{Zs}/gu;

function hexEscape(ch: string): string {
  return `\\u{${(ch.codePointAt(0) as number).toString(16)}}`;
}

/** Whether `s` holds a character that {@link escapeForDisplay} makes visible: invisible, control or BiDi, or a space that isn't U+0020. */
export function hasInvisible(s: string): boolean {
  return s.search(INVISIBLE) !== -1;
}

/**
 * Escape a string for an approval screen. Backslashes are doubled first, so
 * a literal `\u{202e}` in the input can't pass for an escape.
 *
 * @since v2.0 (Phase 18)
 */
export function escapeForDisplay(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(INVISIBLE, hexEscape);
}

/**
 * JSON text with every invisible character written as JSON's own `\uXXXX` escape: safe to print, and it still parses
 * to the same value, so an entry that MCPack prints can be pasted into a file.
 *
 * @since v2.0 (Phase 21)
 */
export function jsonForDisplay(value: unknown): string {
  return (JSON.stringify(value) ?? 'null').replace(INVISIBLE, (ch) =>
    ch
      .split('')
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join(''),
  );
}

/**
 * The canonical request as JSON text with every invisible character written
 * as a visible escape: what an approval screen renders (`HoldView.requestDisplay`).
 *
 * @since v2.0 (Phase 18)
 */
export function requestDisplay(canonical: unknown): string {
  // JSON.stringify already escapes quotes, backslashes and C0; the rest
  // (DEL, C1, BiDi, zero-width, …) are written as \u{…}.
  return (JSON.stringify(canonical) ?? 'null').replace(INVISIBLE, hexEscape);
}

/** Scripts told apart; Han, Hiragana and Katakana count as one (Japanese writing mixes them). */
const SCRIPTS: readonly (readonly [string, RegExp])[] = [
  ['Latin', /\p{Script=Latin}/u],
  ['Cyrillic', /\p{Script=Cyrillic}/u],
  ['Greek', /\p{Script=Greek}/u],
  ['Armenian', /\p{Script=Armenian}/u],
  ['Georgian', /\p{Script=Georgian}/u],
  ['Hebrew', /\p{Script=Hebrew}/u],
  ['Arabic', /\p{Script=Arabic}/u],
  ['Cherokee', /\p{Script=Cherokee}/u],
  ['Devanagari', /\p{Script=Devanagari}/u],
  ['Thai', /\p{Script=Thai}/u],
  ['Hangul', /\p{Script=Hangul}/u],
  ['CJK', /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u],
];

const NEUTRAL = /[\p{Script=Common}\p{Script=Inherited}]/u;

/**
 * True when `s` holds letters from more than one Unicode script. Common and
 * Inherited characters (digits, punctuation, combining marks) are ignored;
 * a letter from a script not listed counts as its own "other" script.
 *
 * @since v2.0 (Phase 18)
 */
export function isMixedScript(s: string): boolean {
  const seen = new Set<string>();
  for (const ch of s) {
    if (NEUTRAL.test(ch)) continue;
    seen.add(SCRIPTS.find(([, re]) => re.test(ch))?.[0] ?? 'other');
    if (seen.size > 1) return true;
  }
  return false;
}

/**
 * True when `s` holds any character outside ASCII (U+0000 to U+007F). A
 * target written entirely in another script (an all-Cyrillic look-alike of a
 * Latin name) is not mixed-script, but it is non-ASCII, so an approver can
 * be told to look twice (R1-A-11).
 *
 * @since v2.0 (Phase 18)
 */
export function hasNonAscii(s: string): boolean {
  return /[^\u0000-\u007F]/.test(s);
}
