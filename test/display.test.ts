import { describe, it, expect } from 'vitest';
import { escapeForDisplay, hasNonAscii, requestDisplay, isMixedScript } from '../src/display.js';

describe('display escaping', () => {
  it('SE-3: escape table', () => {
    const table: [string, string][] = [
      ['\u202E', '\\u{202e}'], // RIGHT-TO-LEFT OVERRIDE
      ['\u0085', '\\u{85}'], // NEXT LINE (C1)
      ['\u200B', '\\u{200b}'], // ZERO WIDTH SPACE
      ['\u0000', '\\u{0}'],
      ['\n', '\\u{a}'],
      ['\u007F', '\\u{7f}'],
      ['\u061C', '\\u{61c}'], // ARABIC LETTER MARK
      ['\u2066', '\\u{2066}'], // LEFT-TO-RIGHT ISOLATE
      ['\u200D', '\\u{200d}'],
      ['\uFEFF', '\\u{feff}'],
      ['\u00AD', '\\u{ad}'],
      ['\u2028', '\\u{2028}'],
      ['\u2029', '\\u{2029}'],
      ['\u00A0', '\\u{a0}'],
      ['\u3000', '\\u{3000}'],
      ['\u3164', '\\u{3164}'],
      ['\uFE0F', '\\u{fe0f}'],
      ['\u{E0041}', '\\u{e0041}'], // TAG LATIN CAPITAL LETTER A
      ['\uD800', '\\u{d800}'], // lone surrogate
      ['\\', '\\\\'],
      [' ', ' '],
      ['inv_1', 'inv_1'],
      ['café', 'café'],
    ];
    for (const [input, shown] of table) expect(escapeForDisplay(input)).toBe(shown);
    expect(escapeForDisplay('inv_1\u200B')).not.toBe(escapeForDisplay('inv_1'));
    // A literal escape in the input can't pass for a real one.
    expect(escapeForDisplay('\\u{202e}')).not.toBe(escapeForDisplay('\u202E'));
  });

  it('requestDisplay renders the canonical request as JSON with invisibles escaped', () => {
    const shown = requestDisplay({ tool: 'pay', args: { id: 'inv\u202E1', note: 'a\u0085b\nc', q: '"' } });
    expect(shown).toBe('{"tool":"pay","args":{"id":"inv\\u{202e}1","note":"a\\u{85}b\\nc","q":"\\""}}');
    expect(requestDisplay(undefined)).toBe('null');
  });
});

describe('mixed script', () => {
  it('SE-4: prod-db with a Cyrillic о is flagged; plain ASCII is not', () => {
    expect(isMixedScript('pr\u043Ed-db')).toBe(true);
    expect(isMixedScript('prod-db')).toBe(false);
    expect(isMixedScript('inv_2026-01')).toBe(false);
    expect(isMixedScript('')).toBe(false);
  });

  it('ignores Common and Inherited characters, groups Japanese, and counts unlisted scripts', () => {
    expect(isMixedScript('\u043F\u0440\u043E\u0434-42')).toBe(false); // all Cyrillic
    expect(isMixedScript('e\u0301')).toBe(false); // combining mark is Inherited
    expect(isMixedScript('東京タワー')).toBe(false);
    expect(isMixedScript('a\u03B1')).toBe(true); // Latin + Greek
    expect(isMixedScript('a\u1200')).toBe(true); // Latin + Ethiopic (other)
    expect(isMixedScript('\u1200\u1201')).toBe(false);
  });
});

describe('review round 1 (R1-A)', () => {
  it('R1-A-11: U+180F, U+17B4, U+17B5 and U+2800 are escaped; neighbours that show are not', () => {
    const table: [string, string][] = [
      ['\u180F', '\\u{180f}'], // MONGOLIAN FREE VARIATION SELECTOR FOUR
      ['\u17B4', '\\u{17b4}'], // KHMER VOWEL INHERENT AQ
      ['\u17B5', '\\u{17b5}'], // KHMER VOWEL INHERENT AA
      ['\u2800', '\\u{2800}'], // BRAILLE PATTERN BLANK
      ['\u180B', '\\u{180b}'],
      ['\u034F', '\\u{34f}'],
      ['\uFFA0', '\\u{ffa0}'],
      ['⠁', '⠁'], // a Braille dot shows
      ['ា', 'ា'], // a Khmer vowel sign that shows
    ];
    for (const [input, shown] of table) expect(escapeForDisplay(input)).toBe(shown);
    expect(escapeForDisplay('prod\u2800db')).not.toBe(escapeForDisplay('prod db'));
    expect(requestDisplay({ id: 'a\u17B4b' })).toBe('{"id":"a\\u{17b4}b"}');
  });

  it('R1-A-11: hasNonAscii flags a whole-word look-alike in another script, which isMixedScript cannot', () => {
    const lookalike = '\u0441\u043E\u0441\u043E\u0430'; // looks like "cocoa", all Cyrillic
    expect(isMixedScript(lookalike)).toBe(false);
    expect(hasNonAscii(lookalike)).toBe(true);
    expect(hasNonAscii('café')).toBe(true);
    expect(hasNonAscii('\u00A0')).toBe(true);
    expect(hasNonAscii('prod-db_01/a b~\u007F')).toBe(false);
    expect(hasNonAscii('')).toBe(false);
  });
});
