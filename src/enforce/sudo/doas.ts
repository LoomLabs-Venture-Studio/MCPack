/**
 * The `doas.conf` reader (21A-14; contracts draft §1.4, "The `sudo` and `doas` reader"): parses `/etc/doas.conf` as
 * OpenBSD's `doas` and OpenDoas do (`doas.conf(5)`):
 *
 *     permit|deny [options] identity [as target] [cmd command [args ...]]
 *
 * with the options `nopass`, `nolog`, `persist`, `keepenv` and `setenv { ... }`. Words are separated by blanks; `#`
 * starts a comment outside quotes; a backslash escapes the next character, a newline included (a continuation); double
 * quotes quote, and a quoted word is never a keyword. A line it can't parse is a rule it can't judge.
 *
 * @since v2.0 (Phase 21)
 */

/** One `doas.conf` rule. `args` undefined: any arguments; `[]`: bare `args`, none. */
export interface DoasRule {
  readonly line: number;
  readonly action: 'permit' | 'deny';
  readonly keepenv: boolean;
  /** The names in `setenv { ... }`, or undefined without one. */
  readonly setenv: readonly string[] | undefined;
  readonly identity: string;
  readonly target: string | undefined;
  readonly command: string | undefined;
  readonly args: readonly string[] | undefined;
}

type Token = { readonly kind: 'nl' | '{' | '}' } | { readonly kind: 'word'; readonly text: string; readonly keyword: boolean };

const KEYWORDS = new Set(['permit', 'deny', 'as', 'cmd', 'args', 'nopass', 'nolog', 'persist', 'keepenv', 'setenv']);
const OPTIONS = new Set(['nopass', 'nolog', 'persist', 'keepenv', 'setenv']);

class DoasSyntaxError extends Error {}

/** `doas`'s lexer: one token stream for the file, `nl` at every newline that isn't escaped. */
function tokens(text: string): { readonly token: Token; readonly line: number }[] {
  const out: { token: Token; line: number }[] = [];
  let line = 1;
  let pos = 0;
  while (pos < text.length) {
    const char = text[pos] as string;
    // A carriage return isn't a blank to `doas`' lexer: it is part of a word.
    if (char === ' ' || char === '\t') {
      pos++;
      continue;
    }
    if (char === '\n' || char === '{' || char === '}') {
      out.push({ token: { kind: char === '\n' ? 'nl' : char }, line });
      if (char === '\n') line++;
      pos++;
      continue;
    }
    if (char === '#') {
      while (pos < text.length && text[pos] !== '\n') pos++;
      continue;
    }
    const start = line;
    let word = '';
    let quotes = false;
    // `doas`'s `nonkw`: a quote or a continuation makes the word a string, never a keyword; only a quote makes an empty
    // word a token (`args ""` is one empty argument).
    let nonKeyword = false;
    let quoted = false;
    for (; pos < text.length; pos++) {
      const c = text[pos] as string;
      if (c === '\\') {
        const next = text[pos + 1];
        if (next === undefined) throw new DoasSyntaxError();
        if (next === '\n') {
          nonKeyword = true;
          line++;
        } else word += next;
        pos++;
        continue;
      }
      if (c === '"') {
        quotes = !quotes;
        nonKeyword = quoted = true;
        continue;
      }
      if (!quotes && (c === ' ' || c === '\t' || c === '\n' || c === '{' || c === '}' || c === '#')) break;
      if (c === '\n') throw new DoasSyntaxError();
      word += c;
    }
    if (quotes) throw new DoasSyntaxError();
    if (word === '' && !quoted) continue;
    out.push({ token: { kind: 'word', text: word, keyword: !nonKeyword && KEYWORDS.has(word) }, line: start });
  }
  return out;
}

const isWord = (token: Token | undefined, keyword?: string): token is Extract<Token, { kind: 'word' }> =>
  token?.kind === 'word' && (keyword === undefined ? !token.keyword : token.keyword && token.text === keyword);

/**
 * Parse `doas.conf`. Returns its rules and the lines of those it couldn't parse; the whole file is unparseable only when
 * its lexer fails (an unterminated quote or escape), reported at line 0.
 *
 * @since v2.0 (Phase 21)
 */
export function parseDoas(text: string): { readonly rules: readonly DoasRule[]; readonly unjudged: readonly number[] } {
  let stream: ReturnType<typeof tokens>;
  try {
    stream = tokens(text);
  } catch (error) {
    /* v8 ignore next -- the lexer throws only DoasSyntaxError; anything else is a bug, which must not read as a verdict */
    if (!(error instanceof DoasSyntaxError)) throw error;
    return { rules: [], unjudged: [0] };
  }
  const rules: DoasRule[] = [];
  const unjudged: number[] = [];
  let at = 0;
  while (at < stream.length) {
    if (stream[at]?.token.kind === 'nl') {
      at++;
      continue;
    }
    const end = stream.findIndex((item, index) => index >= at && item.token.kind === 'nl');
    const rule = stream.slice(at, end === -1 ? stream.length : end);
    const line = (rule[0] as { line: number }).line;
    at = end === -1 ? stream.length : end + 1;
    const parsed = parseRule(rule.map((item) => item.token), line);
    if (parsed === undefined) unjudged.push(line);
    else rules.push(parsed);
  }
  return { rules, unjudged };
}

function parseRule(rule: readonly Token[], line: number): DoasRule | undefined {
  let at = 0;
  const first = rule[at++];
  if (!isWord(first, 'permit') && !isWord(first, 'deny')) return undefined;
  const action = first.text as 'permit' | 'deny';
  const seen = new Set<string>();
  let setenv: string[] | undefined;
  while (action === 'permit' && rule[at]?.kind === 'word' && (rule[at] as Extract<Token, { kind: 'word' }>).keyword && OPTIONS.has((rule[at] as Extract<Token, { kind: 'word' }>).text)) {
    const option = (rule[at++] as Extract<Token, { kind: 'word' }>).text;
    if (seen.has(option)) return undefined;
    seen.add(option);
    if (option === 'setenv') {
      if (rule[at++]?.kind !== '{') return undefined;
      setenv = [];
      while (isWord(rule[at])) setenv.push((rule[at++] as Extract<Token, { kind: 'word' }>).text);
      if (rule[at++]?.kind !== '}') return undefined;
    }
  }
  const identity = rule[at++];
  if (!isWord(identity)) return undefined;
  let target: string | undefined;
  if (isWord(rule[at], 'as')) {
    at++;
    const name = rule[at++];
    if (!isWord(name)) return undefined;
    target = name.text;
  }
  let command: string | undefined;
  let args: string[] | undefined;
  if (isWord(rule[at], 'cmd')) {
    at++;
    const name = rule[at++];
    if (!isWord(name)) return undefined;
    command = name.text;
    if (isWord(rule[at], 'args')) {
      at++;
      args = [];
      while (isWord(rule[at])) args.push((rule[at++] as Extract<Token, { kind: 'word' }>).text);
    }
  }
  if (at !== rule.length) return undefined;
  return { line, action, keepenv: seen.has('keepenv'), setenv, identity: identity.text, target, command, args };
}
