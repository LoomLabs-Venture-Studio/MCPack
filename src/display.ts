/**
 * Approver display helpers (ADR-004 decision 10; R-25; FU-09).
 *
 * Every string an approval screen shows has its C0 and C1 control
 * characters, BiDi controls and other invisible format characters written as
 * visible `\u{…}` escapes, so two values that differ only by an invisible
 * character look different. `isMixedScript` flags look-alike targets that mix
 * Unicode scripts (a Cyrillic "о" in `prod-db`), which escaping can't catch.
 *
 * @since v2.0 (Phase 18)
 */

/**
 * Characters made visible: controls (Cc: C0, DEL, C1 incl. U+0085), format
 * characters (Cf: BiDi controls, zero-width characters, soft hyphen, BOM, tag
 * characters), line and paragraph separators, spaces other than U+0020,
 * lone surrogates, the combining grapheme joiner, variation selectors and the
 * Hangul fillers.
 */
const INVISIBLE =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}͏ᅟᅠㅤﾠ᠋-᠍︀-️\u{E0100}-\u{E01EF}]|(?! )\p{Zs}/gu;

function hexEscape(ch: string): string {
  return `\\u{${(ch.codePointAt(0) as number).toString(16)}}`;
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
