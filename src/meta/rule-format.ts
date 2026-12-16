/**
 * The format check of a rulebook `meta` rule (contracts draft §3.3): a caller `_meta` value is checked against one
 * {@link MetaKeyRule} in a single linear pass, never by a regular expression (a rulebook pattern runs in a
 * backtracking engine, where a short input can take exponential time).
 *
 * @since v2.0 (Phase 21)
 */
import type { MetaKeyRule } from '../rulebook/types.js';

/** The most a `maxBytes` may be, and the default. */
export const META_MAX_BYTES_LIMIT = 1024;
export const META_MAX_BYTES_DEFAULT = 256;

const PRINTABLE_FIRST = 0x20;
const PRINTABLE_LAST = 0x7e;

/** A 128-entry membership table: `table[code] === 1` when the ASCII code is allowed. */
type CharTable = Uint8Array;

/**
 * Reads a `chars` text: single printable ASCII characters and ranges (`a-z`, ascending). A `-` is a range only
 * between two characters (`a-z`); first or last it is itself. One pass over the text.
 * Returns the table, or a message saying what is wrong.
 */
export function compileMetaChars(chars: string): CharTable | string {
  if (chars.length === 0) return 'is empty; list the characters a value may hold, or leave chars out.';
  const table = new Uint8Array(128);
  let i = 0;
  while (i < chars.length) {
    const first = chars.charCodeAt(i);
    if (first < PRINTABLE_FIRST || first > PRINTABLE_LAST) {
      return `holds a character at position ${i} that is not printable ASCII (0x20 to 0x7E).`;
    }
    if (chars[i + 1] === '-' && i + 2 < chars.length) {
      const last = chars.charCodeAt(i + 2);
      if (last < PRINTABLE_FIRST || last > PRINTABLE_LAST) {
        return `holds a character at position ${i + 2} that is not printable ASCII (0x20 to 0x7E).`;
      }
      if (last < first) return `has the range ${chars.slice(i, i + 3)} (position ${i}), which is not ascending.`;
      for (let code = first; code <= last; code += 1) table[code] = 1;
      i += 3;
    } else {
      table[first] = 1;
      i += 1;
    }
  }
  return table;
}

/** The default `chars`: printable ASCII. */
const PRINTABLE_TABLE: CharTable = (() => {
  const table = new Uint8Array(128);
  for (let code = PRINTABLE_FIRST; code <= PRINTABLE_LAST; code += 1) table[code] = 1;
  return table;
})();

/** Tables built from validated rules, by rule object (a rule is frozen once normalised). */
const TABLES = new WeakMap<MetaKeyRule, CharTable>();

function tableFor(rule: MetaKeyRule): CharTable {
  if (rule.chars === undefined) return PRINTABLE_TABLE;
  let table = TABLES.get(rule);
  if (table === undefined) {
    const compiled = compileMetaChars(rule.chars);
    // A rule that reached here passed the startup check; a malformed one allows nothing.
    table = typeof compiled === 'string' ? new Uint8Array(128) : compiled;
    TABLES.set(rule, table);
  }
  return table;
}

/** Work counters, for tests that assert the check is linear. */
export interface MetaFormatStats {
  /** Characters examined. */
  steps: number;
}

/**
 * Whether a caller's `_meta` value has the format of `rule`. JSON scalars only: any other value fails. A string with
 * a lone surrogate fails (it is not ASCII). `stats`, when given, counts the characters examined: never more than the
 * value's length.
 */
export function checkMetaValue(rule: MetaKeyRule, value: unknown, stats?: MetaFormatStats): boolean {
  switch (rule.type) {
    case 'string': {
      if (typeof value !== 'string') return false;
      // UTF-16 length never exceeds the UTF-8 byte length, so a value longer than maxBytes in units is over it in bytes.
      if (value.length > (rule.maxBytes ?? META_MAX_BYTES_DEFAULT)) return false;
      const table = tableFor(rule);
      for (let i = 0; i < value.length; i += 1) {
        if (stats !== undefined) stats.steps += 1;
        const code = value.charCodeAt(i);
        // Anything past ASCII (a surrogate, lone or paired, included) is in no table, so the byte length is the length.
        if (code > 127 || table[code] !== 1) return false;
      }
      return true;
    }
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return false;
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return false;
      break;
    case 'boolean':
      return typeof value === 'boolean';
  }
  if (rule.minimum !== undefined && value < rule.minimum) return false;
  if (rule.maximum !== undefined && value > rule.maximum) return false;
  return true;
}
