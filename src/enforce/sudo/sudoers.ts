/**
 * The `sudoers` reader (21A-14; contracts draft §1.4, the `sudo` row and "The `sudo` and `doas` reader"): reads
 * `/etc/sudoers` and every file its `@include`, `#include`, `@includedir` and `#includedir` lines name, through the seam,
 * and parses each entry into user specifications, aliases and `Defaults`. It follows `sudoers(5)` (sudo 1.9.15): a
 * backslash at the end of a line continues it, `#` starts a comment unless a digit follows (a user ID), and the lexer's
 * contexts are kept apart (a double quote quotes a name, a value or an include path, but not a command argument).
 *
 * Anything it doesn't understand is an entry it can't judge, which the check fails on: it never skips a line it can't
 * parse.
 *
 * @since v2.0 (Phase 21)
 */
import { posix } from 'node:path';
import type { EnforceListing, EnforceTextRead } from '../io.js';

/** A user, run-as, group or host list member: `!`s already counted into `negated`. */
export interface Member {
  readonly negated: boolean;
  /** `id` is `#n` (a user ID in a user list, a group ID in a run-as group list); `gid` is `%#n`; `nonunix` is `%:…`. */
  readonly kind: 'all' | 'alias' | 'name' | 'id' | 'group' | 'gid' | 'nonunix' | 'netgroup';
  readonly value: string;
}

/**
 * A command as a `Cmnd` gives it. `args`: `any` (none given, so any are allowed), `none` (`""`), `some` (given). `digest`:
 * qualified by a digest, so it matches only a file with that content.
 */
export interface Command {
  readonly negated: boolean;
  readonly kind: 'all' | 'alias' | 'path' | 'directory' | 'regex' | 'sudoedit' | 'list';
  readonly value: string;
  readonly args: 'any' | 'none' | 'some';
  readonly digest: boolean;
}

/** One `Cmnd_Spec`. `runas` undefined: none given here (the previous one's, or the default user's). */
export interface CmndSpec {
  readonly runas: { readonly users: readonly Member[]; readonly groups: readonly Member[] | undefined } | undefined;
  /** `SETENV` (true) or `NOSETENV` (false) given here; undefined when neither is. */
  readonly setenv: boolean | undefined;
  /** A `CHROOT=` option given here. */
  readonly chroot: boolean;
  readonly command: Command;
}

/** A `Defaults` parameter: `name`, `!name`, `name=value`, `name+=value`, `name-=value`. */
export interface Param {
  readonly name: string;
  readonly negated: boolean;
  readonly op: '=' | '+=' | '-=' | undefined;
  readonly value: string | undefined;
}

export type AliasType = 'User_Alias' | 'Runas_Alias' | 'Host_Alias' | 'Cmnd_Alias';

interface Located {
  /** The policy path of the file (as the policy names it, never re-rooted). */
  readonly file: string;
  /** The line the entry starts on, 1-based. */
  readonly line: number;
}

export type SudoersEntry =
  | (Located & { readonly kind: 'grant'; readonly users: readonly Member[]; readonly privileges: readonly { readonly hosts: readonly Member[]; readonly specs: readonly CmndSpec[] }[] })
  | (Located & { readonly kind: 'alias'; readonly type: AliasType; readonly name: string; readonly members: readonly Member[]; readonly commands: readonly Command[] })
  | (Located & {
      readonly kind: 'defaults';
      readonly scope: 'global' | 'host' | 'user' | 'runas' | 'command';
      readonly members: readonly Member[];
      readonly commands: readonly Command[];
      readonly params: readonly Param[];
    });

/** What reading the policy found besides entries: an unreadable file, a line it can't judge, an `@include` of a missing file. */
export type SudoersFinding =
  | (Located & { readonly kind: 'unreadable' })
  | (Located & { readonly kind: 'unjudged' })
  | (Located & { readonly kind: 'missingInclude'; readonly path: string });

/** `sudo`'s own limit on nested includes. */
export const MAX_INCLUDE_DEPTH = 128;

class SyntaxError_ extends Error {}

const BLANK = new Set([' ', '\t']);
/** Characters that end a word of a list (`sudoers(5)`'s WORD). */
const WORD_END = new Set(['#', '>', '!', '=', ':', ',', '(', ')', ' ', '\t', '\n', '"']);
/** Characters that end a command path or an argument (`sudoers(5)`'s PATH and the argument state). */
const ARG_END = new Set([' ', '\t', ',', ':', '=', '#', '\n']);
/** Characters that end an unquoted `Defaults` value (`sudoers(5)`'s ENVAR). */
const VALUE_END = new Set([' ', '\t', ',', '#', '=', '\n', '"']);
const INCLUDE_END = new Set([' ', '\t', '\n']);
const ALIAS_NAME = /^[A-Z][A-Z0-9_]*$/;
const TAGS = new Set(['EXEC', 'NOEXEC', 'FOLLOW', 'NOFOLLOW', 'LOG_INPUT', 'NOLOG_INPUT', 'LOG_OUTPUT', 'NOLOG_OUTPUT', 'MAIL', 'NOMAIL', 'INTERCEPT', 'NOINTERCEPT', 'PASSWD', 'NOPASSWD', 'SETENV', 'NOSETENV']);
/** `Option_Spec` names. `PRIVS` and `LIMITPRIVS` (Solaris) grant privileges this reader doesn't model: can't be judged. */
const OPTIONS = new Set(['ROLE', 'TYPE', 'APPARMOR_PROFILE', 'NOTBEFORE', 'NOTAFTER', 'TIMEOUT', 'CWD', 'CHROOT']);
const ALIAS_TYPES: Readonly<Record<string, AliasType>> = {
  User_Alias: 'User_Alias',
  Runas_Alias: 'Runas_Alias',
  Host_Alias: 'Host_Alias',
  Cmnd_Alias: 'Cmnd_Alias',
  Cmd_Alias: 'Cmnd_Alias',
};
const DIGEST = /sha(?:224|256|384|512)[ \t]*:[ \t]*[A-Za-z0-9+/=]+/y;
const IPV6 = /[0-9A-Fa-f]*:[0-9A-Fa-f:.]*(?:\/[0-9]+)?(?=[ \t,=!#\n]|$)/y;

/** A cursor over one file's text. Lines count every newline consumed, a continuation's included. */
class Cursor {
  pos = 0;
  line = 1;
  constructor(readonly text: string) {}

  peek(offset = 0): string {
    return this.text[this.pos + offset] ?? '';
  }

  /** A backslash, blanks, then a newline: a continuation, which reads as a blank. Returns its length, or 0. */
  continuationAt(at: number): number {
    if (this.text[at] !== '\\') return 0;
    let end = at + 1;
    while (BLANK.has(this.text[end] ?? '')) end++;
    return this.text[end] === '\n' ? end + 1 - at : 0;
  }

  /**
   * Skip blanks and continuations (never a newline that ends the entry). A carriage return is not a blank: `sudo` reads it
   * as part of a word, so a file with CRLF line endings can't be judged rather than read more leniently than `sudo` reads it.
   */
  blanks(): void {
    for (;;) {
      if (BLANK.has(this.peek())) {
        this.pos++;
        continue;
      }
      const length = this.continuationAt(this.pos);
      if (length === 0) return;
      this.pos += length;
      this.line++;
    }
  }

  /** A `#` that starts a comment: not followed by a digit or `-` and a digit (a user or group ID). */
  commentAt(at: number): boolean {
    if (this.text[at] !== '#') return false;
    const next = this.text[at + 1] ?? '';
    if (/[0-9]/.test(next)) return false;
    return !(next === '-' && /[0-9]/.test(this.text[at + 2] ?? ''));
  }

  /** After blanks: the end of the text, a newline or a comment. */
  atEnd(): boolean {
    this.blanks();
    return this.pos >= this.text.length || this.peek() === '\n' || this.commentAt(this.pos);
  }

  /** Consume the rest of the line: a comment and the newline. Continuations inside a comment don't continue it. */
  finishLine(): void {
    if (this.commentAt(this.pos)) {
      while (this.pos < this.text.length && this.peek() !== '\n') this.pos++;
    }
    if (this.peek() === '\n') {
      this.pos++;
      this.line++;
    }
  }

  /** After a syntax error: skip to the end of the entry (continuations followed, a comment ends it). */
  skipEntry(): void {
    while (this.pos < this.text.length && this.peek() !== '\n') {
      if (this.commentAt(this.pos)) break;
      const length = this.continuationAt(this.pos);
      if (length > 0) {
        this.pos += length;
        this.line++;
      } else {
        this.pos += this.peek() === '\\' ? 2 : 1;
      }
    }
    this.finishLine();
  }

  expect(char: string): void {
    this.blanks();
    if (this.peek() !== char) throw new SyntaxError_();
    this.pos++;
  }

  startsWith(word: string): boolean {
    return this.text.startsWith(word, this.pos);
  }

  /** A keyword followed by a blank, a continuation or the end. */
  keywordAt(word: string): boolean {
    if (!this.startsWith(word)) return false;
    const after = this.pos + word.length;
    const next = this.text[after] ?? '';
    return next === '' || BLANK.has(next) || next === '\n' || this.continuationAt(after) > 0;
  }
}

function hexEscape(cursor: Cursor): string | undefined {
  const hex = cursor.text.slice(cursor.pos + 1, cursor.pos + 4);
  if (/^x[0-9A-Fa-f]{2}$/.test(hex)) {
    cursor.pos += 4;
    return String.fromCharCode(parseInt(hex.slice(1), 16));
  }
  return undefined;
}

/** A double-quoted string: `\"`, `\\` and `\xHH` escapes; a newline or the end of the text before the quote is an error. */
function quoted(cursor: Cursor): string {
  cursor.pos++;
  let out = '';
  for (;;) {
    const char = cursor.peek();
    if (char === '' || char === '\n') throw new SyntaxError_();
    if (char === '"') {
      cursor.pos++;
      return out;
    }
    if (char === '\\') {
      const hex = hexEscape(cursor);
      if (hex !== undefined) {
        out += hex;
        continue;
      }
      const next = cursor.peek(1);
      if (next === '' || next === '\n') throw new SyntaxError_();
      out += next;
      cursor.pos += 2;
      continue;
    }
    out += char;
    cursor.pos++;
  }
}

/** A word up to one of `end`, with backslash escapes. `escaped`: whether any character was escaped. */
function word(cursor: Cursor, end: ReadonlySet<string>): { value: string; escaped: boolean } {
  let value = '';
  let escaped = false;
  for (;;) {
    const char = cursor.peek();
    if (char === '' || end.has(char)) break;
    if (char === '\\') {
      if (cursor.continuationAt(cursor.pos) > 0) break;
      escaped = true;
      const hex = hexEscape(cursor);
      if (hex !== undefined) {
        value += hex;
        continue;
      }
      const next = cursor.peek(1);
      if (next === '') throw new SyntaxError_();
      value += next;
      cursor.pos += 2;
      continue;
    }
    value += char;
    cursor.pos++;
  }
  if (value === '') throw new SyntaxError_();
  return { value, escaped };
}

function negations(cursor: Cursor): boolean {
  let count = 0;
  for (;;) {
    cursor.blanks();
    if (cursor.peek() !== '!') return count % 2 === 1;
    count++;
    cursor.pos++;
  }
}

function digits(cursor: Cursor): string {
  const start = cursor.pos;
  if (cursor.peek() === '-') cursor.pos++;
  while (/[0-9]/.test(cursor.peek())) cursor.pos++;
  const value = cursor.text.slice(start, cursor.pos);
  const next = cursor.peek();
  if (!/[0-9]$/.test(value) || (next !== '' && next !== '\\' && !WORD_END.has(next))) throw new SyntaxError_();
  return value;
}

/** A member whose prefix (`%`, `%:`, `%#`, `+`, `#`) is inside its quotes. */
function classify(text: string): Pick<Member, 'kind' | 'value'> {
  if (text.startsWith('%:')) return { kind: 'nonunix', value: text.slice(2) };
  if (/^%#-?[0-9]+$/.test(text)) return { kind: 'gid', value: text.slice(2) };
  if (text.startsWith('%')) return { kind: 'group', value: text.slice(1) };
  if (text.startsWith('+')) return { kind: 'netgroup', value: text.slice(1) };
  if (/^#-?[0-9]+$/.test(text)) return { kind: 'id', value: text.slice(1) };
  return { kind: 'name', value: text };
}

function member(cursor: Cursor, host: boolean): Member {
  const negated = negations(cursor);
  const char = cursor.peek();
  if (char === '"') return { negated, ...classify(quoted(cursor)) };
  if (char === '#') {
    cursor.pos++;
    return { negated, kind: 'id', value: digits(cursor) };
  }
  if (char === '%' && !host) {
    cursor.pos++;
    if (cursor.peek() === ':') {
      cursor.pos++;
      return { negated, kind: 'nonunix', value: cursor.peek() === '"' ? quoted(cursor) : word(cursor, WORD_END).value };
    }
    if (cursor.peek() === '#') {
      cursor.pos++;
      return { negated, kind: 'gid', value: digits(cursor) };
    }
    return { negated, kind: 'group', value: word(cursor, WORD_END).value };
  }
  if (char === '+') {
    cursor.pos++;
    return { negated, kind: 'netgroup', value: word(cursor, WORD_END).value };
  }
  if (host) {
    IPV6.lastIndex = cursor.pos;
    const address = IPV6.exec(cursor.text);
    // An IPv6 address holds at least two colons; one colon is a word's end (`host:`), left to the word.
    if (address !== null && address[0].split(':').length > 2) {
      cursor.pos += address[0].length;
      return { negated, kind: 'name', value: address[0] };
    }
  }
  const { value, escaped } = word(cursor, WORD_END);
  if (!escaped && value === 'ALL') return { negated, kind: 'all', value };
  if (!escaped && ALIAS_NAME.test(value)) return { negated, kind: 'alias', value };
  return { negated, kind: 'name', value };
}

/** A comma-separated list; it ends at the first member not followed by a comma. */
function members(cursor: Cursor, host = false): Member[] {
  const list = [member(cursor, host)];
  for (;;) {
    cursor.blanks();
    if (cursor.peek() !== ',') return list;
    cursor.pos++;
    list.push(member(cursor, host));
  }
}

/** A regular expression as `sudo` reads one: from `^` to the first `$` not escaped; `#` only escaped. */
function regex(cursor: Cursor): string {
  const start = cursor.pos;
  cursor.pos++;
  for (;;) {
    const char = cursor.peek();
    if (char === '' || char === '\n' || char === '#') throw new SyntaxError_();
    if (char === '\\' && (cursor.peek(1) === '#' || cursor.peek(1) === '$')) {
      cursor.pos += 2;
      continue;
    }
    cursor.pos++;
    if (char === '$') return cursor.text.slice(start, cursor.pos);
  }
}

/** A command's arguments: up to an unescaped `,`, `:`, `=`, `#` or the end of the line. */
function args(cursor: Cursor): Command['args'] {
  const given: { raw: string }[] = [];
  for (;;) {
    cursor.blanks();
    const char = cursor.peek();
    if (char === '' || ARG_END.has(char)) break;
    const start = cursor.pos;
    if (char === '^' && given.length === 0) regex(cursor);
    else word(cursor, ARG_END);
    given.push({ raw: cursor.text.slice(start, cursor.pos) });
  }
  if (given.length === 0) return 'any';
  return given.length === 1 && given[0]?.raw === '""' ? 'none' : 'some';
}

/**
 * One `Cmnd`: `!`s, an optional digest list, then a path (with arguments), a directory, a regular expression,
 * `sudoedit`, `list`, `ALL` or an alias. `withArgs: false` for `Defaults!`, whose commands take no arguments and no digest.
 */
function command(cursor: Cursor, withArgs: boolean): Command {
  let negated = negations(cursor);
  let digests = 0;
  for (;;) {
    DIGEST.lastIndex = cursor.pos;
    const digest = DIGEST.exec(cursor.text);
    if (digest === null) break;
    digests++;
    cursor.pos += digest[0].length;
    cursor.blanks();
    if (cursor.peek() !== ',') break;
    DIGEST.lastIndex = cursor.pos + 1;
    while (BLANK.has(cursor.text[DIGEST.lastIndex] ?? '')) DIGEST.lastIndex++;
    if (DIGEST.exec(cursor.text) === null) throw new SyntaxError_();
    cursor.pos++;
    cursor.blanks();
  }
  // A digest only narrows what may run; `!`s may follow it (`Cmnd ::= Digest_List? '!'* command`).
  if (digests > 0 && negations(cursor)) negated = !negated;
  const digest = digests > 0;
  // sudo 1.9.15 refuses a digest in `Defaults!`'s own list (21A-fix15): after one, its lexer reads the command as taking
  // arguments, so the parameters become arguments and `visudo` reports a syntax error. So does this reader. A digest in a
  // `Cmnd_Alias`, which `Defaults!` may name, is read.
  if (digest && !withArgs) throw new SyntaxError_();
  const char = cursor.peek();
  if (char === '^') return { negated, kind: 'regex', value: regex(cursor), args: withArgs ? args(cursor) : 'any', digest };
  if (char === '/') {
    // sudo unescapes only `,:= \t#` in a command and keeps any other backslash (its `fill_cmnd`), so an escaped path
    // isn't compared with the launcher: it can't be judged.
    const { value, escaped } = word(cursor, ARG_END);
    if (escaped) throw new SyntaxError_();
    return { negated, kind: value.endsWith('/') ? 'directory' : 'path', value, args: withArgs ? args(cursor) : 'any', digest };
  }
  const { value, escaped } = word(cursor, ARG_END);
  if (!escaped && value === 'ALL') return { negated, kind: 'all', value, args: 'any', digest };
  if (!escaped && value === 'sudoedit') return { negated, kind: 'sudoedit', value, args: withArgs ? args(cursor) : 'any', digest };
  if (!escaped && value === 'list') return { negated, kind: 'list', value, args: 'any', digest };
  if (!escaped && ALIAS_NAME.test(value)) return { negated, kind: 'alias', value, args: 'any', digest };
  // A relative command, or anything else: sudo refuses it, and so does this reader.
  throw new SyntaxError_();
}

function commands(cursor: Cursor, withArgs: boolean): Command[] {
  const list = [command(cursor, withArgs)];
  for (;;) {
    cursor.blanks();
    if (cursor.peek() !== ',') return list;
    cursor.pos++;
    list.push(command(cursor, withArgs));
  }
}

/** `NAME=` (an `Option_Spec` or a tag-like word) at the cursor, without consuming it. */
function upperWordAt(cursor: Cursor): { name: string; after: number } | undefined {
  const match = /[A-Z_]+/y;
  match.lastIndex = cursor.pos;
  const found = match.exec(cursor.text);
  if (found === null) return undefined;
  let after = cursor.pos + found[0].length;
  while (BLANK.has(cursor.text[after] ?? '')) after++;
  return { name: found[0], after };
}

function cmndSpec(cursor: Cursor): CmndSpec {
  cursor.blanks();
  let runas: CmndSpec['runas'];
  if (cursor.peek() === '(') {
    cursor.pos++;
    cursor.blanks();
    const users = cursor.peek() === ':' || cursor.peek() === ')' ? [] : members(cursor);
    cursor.blanks();
    let groups: Member[] | undefined;
    if (cursor.peek() === ':') {
      cursor.pos++;
      cursor.blanks();
      groups = cursor.peek() === ')' ? [] : members(cursor);
    }
    cursor.expect(')');
    runas = { users, groups };
  }
  let setenv: boolean | undefined;
  let chroot = false;
  for (;;) {
    cursor.blanks();
    const upper = upperWordAt(cursor);
    if (upper === undefined) break;
    const next = cursor.text[upper.after];
    if (next === '=' && (OPTIONS.has(upper.name) || upper.name === 'PRIVS' || upper.name === 'LIMITPRIVS')) {
      if (!OPTIONS.has(upper.name)) throw new SyntaxError_();
      cursor.pos = upper.after + 1;
      cursor.blanks();
      // sudo 1.9.15 refuses a quoted option value (`CWD="/a b"`), and so does this reader.
      if (cursor.peek() === '"') throw new SyntaxError_();
      word(cursor, ARG_END);
      if (upper.name === 'CHROOT') chroot = true;
      continue;
    }
    if (next === ':' && TAGS.has(upper.name)) {
      cursor.pos = upper.after + 1;
      if (upper.name === 'SETENV') setenv = true;
      if (upper.name === 'NOSETENV') setenv = false;
      continue;
    }
    break;
  }
  return { runas, setenv, chroot, command: command(cursor, true) };
}

function grant(cursor: Cursor): Omit<Extract<SudoersEntry, { kind: 'grant' }>, keyof Located> {
  const users = members(cursor);
  const privileges: { hosts: Member[]; specs: CmndSpec[] }[] = [];
  for (;;) {
    cursor.blanks();
    const hosts = members(cursor, true);
    cursor.expect('=');
    const specs = [cmndSpec(cursor)];
    for (;;) {
      cursor.blanks();
      if (cursor.peek() !== ',') break;
      cursor.pos++;
      specs.push(cmndSpec(cursor));
    }
    privileges.push({ hosts, specs });
    cursor.blanks();
    if (cursor.peek() !== ':') break;
    cursor.pos++;
  }
  return { kind: 'grant', users, privileges };
}

function param(cursor: Cursor): Param {
  const negated = negations(cursor);
  const found = /[a-z_][a-z0-9_]*/y;
  found.lastIndex = cursor.pos;
  const name = found.exec(cursor.text)?.[0];
  if (name === undefined) throw new SyntaxError_();
  cursor.pos += name.length;
  cursor.blanks();
  let op: Param['op'];
  if (cursor.startsWith('+=') || cursor.startsWith('-=')) op = cursor.text.slice(cursor.pos, cursor.pos + 2) as '+=' | '-=';
  else if (cursor.peek() === '=') op = '=';
  if (op === undefined) return { name, negated, op, value: undefined };
  if (negated) throw new SyntaxError_();
  cursor.pos += op.length;
  cursor.blanks();
  const value = cursor.peek() === '"' ? quoted(cursor) : word(cursor, VALUE_END).value;
  return { name, negated, op, value };
}

function defaults(cursor: Cursor): Omit<Extract<SudoersEntry, { kind: 'defaults' }>, keyof Located> {
  cursor.pos += 'Defaults'.length;
  const binding = cursor.peek();
  const scopes = { '@': 'host', ':': 'user', '>': 'runas', '!': 'command' } as const;
  let scope: Extract<SudoersEntry, { kind: 'defaults' }>['scope'] = 'global';
  let bound: Member[] = [];
  let boundCommands: Command[] = [];
  if (binding in scopes) {
    cursor.pos++;
    scope = scopes[binding as keyof typeof scopes];
    if (scope === 'command') boundCommands = commands(cursor, false);
    else bound = members(cursor, scope === 'host');
  }
  const params = [param(cursor)];
  for (;;) {
    cursor.blanks();
    if (cursor.peek() !== ',') break;
    cursor.pos++;
    params.push(param(cursor));
  }
  return { kind: 'defaults', scope, members: bound, commands: boundCommands, params };
}

function aliases(cursor: Cursor, type: AliasType): Omit<Extract<SudoersEntry, { kind: 'alias' }>, keyof Located>[] {
  const out: Omit<Extract<SudoersEntry, { kind: 'alias' }>, keyof Located>[] = [];
  for (;;) {
    cursor.blanks();
    const { value: name, escaped } = word(cursor, WORD_END);
    if (escaped || !ALIAS_NAME.test(name) || name === 'ALL') throw new SyntaxError_();
    cursor.expect('=');
    if (type === 'Cmnd_Alias') out.push({ kind: 'alias', type, name, members: [], commands: commands(cursor, true) });
    else out.push({ kind: 'alias', type, name, members: members(cursor, type === 'Host_Alias'), commands: [] });
    cursor.blanks();
    if (cursor.peek() !== ':') return out;
    cursor.pos++;
  }
}

/**
 * An include line's path: quoted, or up to a blank with backslash escapes. `%h` (the host name) can't be judged, nor can a
 * path ending in a backslash: `sudo` keeps that backslash in the path, where this reader would read a continuation.
 */
function includePath(cursor: Cursor): string {
  cursor.blanks();
  const path = cursor.peek() === '"' ? quoted(cursor) : word(cursor, INCLUDE_END).value;
  if (path.includes('%h') || cursor.peek() === '\\') throw new SyntaxError_();
  return path;
}

/** A parsed file: its entries and includes, in order, and the lines it couldn't parse. */
export interface ParsedFile {
  readonly items: readonly (
    | { readonly kind: 'entry'; readonly entry: SudoersEntry }
    | { readonly kind: 'include'; readonly dir: boolean; readonly path: string; readonly line: number }
    | { readonly kind: 'unjudged'; readonly line: number }
  )[];
}

/**
 * Parse one `sudoers` file's text. Every entry that isn't understood is an `unjudged` item at its first line.
 *
 * @since v2.0 (Phase 21)
 */
export function parseSudoers(file: string, text: string): ParsedFile {
  const cursor = new Cursor(text);
  const items: ParsedFile['items'][number][] = [];
  for (;;) {
    // Blank lines between entries. `indented`: blanks before the entry on its line; `continued`: a continuation before it.
    let indented = false;
    let continued = false;
    while (cursor.pos < cursor.text.length) {
      const start = cursor.pos;
      const startLine = cursor.line;
      cursor.blanks();
      continued = cursor.line !== startLine;
      indented = !continued && cursor.pos !== start;
      if (cursor.peek() !== '\n') break;
      cursor.pos++;
      cursor.line++;
    }
    if (cursor.pos >= cursor.text.length) return { items };
    const line = cursor.line;
    try {
      const include = ['@includedir', '#includedir', '@include', '#include'].find((keyword) => cursor.keywordAt(keyword));
      // sudo 1.9.15 reads `#include` only at the start of a line (indented, it is a comment), and refuses either form after
      // a continuation ("invalid line continuation").
      if (include !== undefined && continued) throw new SyntaxError_();
      if (include !== undefined && !(indented && include.startsWith('#'))) {
        cursor.pos += include.length;
        const path = includePath(cursor);
        if (!cursor.atEnd()) throw new SyntaxError_();
        items.push({ kind: 'include', dir: include.endsWith('dir'), path, line });
      } else if (cursor.commentAt(cursor.pos)) {
        // A comment line.
      } else if (cursor.startsWith('Defaults') && /^[@:!> \t\n]?$/.test(cursor.peek('Defaults'.length))) {
        items.push({ kind: 'entry', entry: { file, line, ...defaults(cursor) } });
      } else {
        const type = Object.keys(ALIAS_TYPES).find((keyword) => cursor.keywordAt(keyword));
        if (type !== undefined) {
          cursor.pos += type.length;
          for (const alias of aliases(cursor, ALIAS_TYPES[type] as AliasType)) items.push({ kind: 'entry', entry: { file, line, ...alias } });
        } else {
          items.push({ kind: 'entry', entry: { file, line, ...grant(cursor) } });
        }
      }
      if (!cursor.atEnd()) throw new SyntaxError_();
      cursor.finishLine();
    } catch (error) {
      /* v8 ignore next -- the parser throws only SyntaxError_; anything else is a bug, which must not read as a verdict */
      if (!(error instanceof SyntaxError_)) throw error;
      items.push({ kind: 'unjudged', line });
      cursor.skipEntry();
    }
  }
}

/** The reads the tree needs. */
export interface SudoersReads {
  readonly readTextFile: (path: string) => EnforceTextRead;
  readonly listDirectory: (path: string) => EnforceListing;
}

/** `sudo`'s rule for an `@includedir`'s files: names ending in `~` or holding a `.` are skipped (editor and package files). */
function includedName(name: string): boolean {
  return !name.endsWith('~') && !name.includes('.');
}

/**
 * Read `/etc/sudoers` and its includes, depth first in the order `sudo` reads them, re-rooted under `root` when given
 * (`mcpack enforce check --policy-root`). A missing `/etc/sudoers` or `@includedir` is absent; a missing `@include` file
 * fails; an existing file or directory that can't be read is `unreadable`; any other failure, a loop, or nesting past
 * {@link MAX_INCLUDE_DEPTH} can't be judged.
 *
 * @since v2.0 (Phase 21)
 */
export function readSudoers(reads: SudoersReads, root = ''): { readonly entries: readonly SudoersEntry[]; readonly findings: readonly SudoersFinding[] } {
  const entries: SudoersEntry[] = [];
  const findings: SudoersFinding[] = [];
  const physical = (path: string): string => (root === '' ? path : posix.join(root, posix.resolve('/', path)));
  // Where a file came from: the top, an @include line, or an @includedir line's listing. `at` is the line a failure names.
  type Origin = { readonly kind: 'top' | 'include' | 'listed'; readonly at: Located };
  const visitFile = (path: string, stack: readonly string[], origin: Origin): void => {
    if (stack.includes(path) || stack.length >= MAX_INCLUDE_DEPTH) {
      findings.push({ ...origin.at, kind: 'unjudged' });
      return;
    }
    const read = reads.readTextFile(physical(path));
    if (read === 'missing') {
      // A missing /etc/sudoers is absent, as is a file that went from an @includedir between the listing and the read;
      // a missing @include file fails (G21A-R2-7).
      if (origin.kind === 'include') findings.push({ ...origin.at, kind: 'missingInclude', path });
      return;
    }
    if (read === 'unreadable') {
      findings.push({ file: path, line: 0, kind: 'unreadable' });
      return;
    }
    if (read === 'failed') {
      findings.push({ ...origin.at, kind: 'unjudged' });
      return;
    }
    for (const item of parseSudoers(path, read.text).items) {
      if (item.kind === 'entry') entries.push(item.entry);
      else if (item.kind === 'unjudged') findings.push({ file: path, line: item.line, kind: 'unjudged' });
      else {
        const target = item.path.startsWith('/') ? item.path : posix.join(posix.dirname(path), item.path);
        const at = { file: path, line: item.line };
        if (item.dir) visitDirectory(target, [...stack, path], at);
        else visitFile(target, [...stack, path], { kind: 'include', at });
      }
    }
  };
  const visitDirectory = (path: string, stack: readonly string[], at: Located): void => {
    const listing = reads.listDirectory(physical(path));
    if (listing === 'missing') return;
    if (listing === 'unreadable') findings.push({ file: path, line: 0, kind: 'unreadable' });
    else if (listing === 'failed') findings.push({ ...at, kind: 'unjudged' });
    else {
      for (const name of [...listing.names].filter(includedName).sort()) visitFile(posix.join(path, name), stack, { kind: 'listed', at });
    }
  };
  visitFile('/etc/sudoers', [], { kind: 'top', at: { file: '/etc/sudoers', line: 0 } });
  return { entries, findings };
}
