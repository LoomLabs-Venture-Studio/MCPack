/**
 * Node's option allow-list (21A-13a; contracts draft §1.2 `command`, §1.3 "The Node form") [DOCUMENTED; the list only
 * grows]: the options the gate's command line, and a Node upstream's (21A-13b), may give Node before the script. None
 * of them loads code, evaluates text, reads an environment or configuration file, or opens a debugger. Any other option
 * is refused, in either spelling (`--x v`, `--x=v`) and as a short flag: the loaders (`--require`, `--import`,
 * `--loader`), evaluation (`-e`, `-p`, `-i`, `-`), environment files (`--env-file`), the runners (`--test`, `--run`),
 * `--openssl-config`, `--snapshot-blob`, `--experimental-sea-config`, the inspector, and every option not listed here,
 * Node's underscore spelling (`--max_old_space_size`) and a negation (`--no-enable-source-maps`) included.
 *
 * Every listed option is on Node 22.13 and 22.23.3 (checked by running it, 2026-12-16; the test does it again on the
 * Node it runs on). Node itself refuses the `--x v` spelling of its three V8 options (`--max-old-space-size`,
 * `--max-semi-space-size`, `--stack-size`: `bad option`, exit 9), so a command written that way never starts.
 *
 * @since v2.0 (Phase 21)
 */

/**
 * The allow-list as documented: each option as written, a value option with its value's name. `--` ends the options.
 *
 * @since v2.0 (Phase 21)
 */
export const NODE_OPTION_ALLOW_LIST: readonly string[] = Object.freeze([
  '--enable-source-maps',
  '--no-warnings',
  '--no-deprecation',
  '--trace-warnings',
  '--trace-uncaught',
  '--disable-warning=<code>',
  '--max-old-space-size=<n>',
  '--max-semi-space-size=<n>',
  '--stack-size=<n>',
  '--unhandled-rejections=<mode>',
  '--title=<text>',
  '--',
]);

/** The options that take no value. Written with `=value` they aren't on the list (fail closed). */
const FLAGS: ReadonlySet<string> = new Set([
  '--enable-source-maps',
  '--no-warnings',
  '--no-deprecation',
  '--trace-warnings',
  '--trace-uncaught',
]);

/** Node's `--unhandled-rejections` modes (Node 22). */
const REJECTION_MODES: ReadonlySet<string> = new Set(['throw', 'strict', 'warn', 'none', 'warn-with-error-code']);

/** The options that take a value, and what each value must be: none of them can name code. */
const VALUES: ReadonlyMap<string, (value: string) => boolean> = new Map<string, (value: string) => boolean>([
  // A warning's code (`DEP0040`) or type (`ExperimentalWarning`).
  ['--disable-warning', (value) => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)],
  // Sizes in MiB, and V8's stack size in KiB: a decimal integer.
  ['--max-old-space-size', (value) => /^[0-9]{1,12}$/.test(value)],
  ['--max-semi-space-size', (value) => /^[0-9]{1,12}$/.test(value)],
  ['--stack-size', (value) => /^[0-9]{1,12}$/.test(value)],
  ['--unhandled-rejections', (value) => REJECTION_MODES.has(value)],
  // The process title: any text (Node refuses an empty one as a missing value).
  ['--title', (value) => value !== ''],
]);

/** A long option's name: `--` and the ASCII letters, digits, `-` and `_` after it. */
const LONG_NAME = /^--[A-Za-z0-9_-]*/;

/**
 * How an option the list refuses is shown: its name, never its value, which may be a secret (the draft's Amendment 2 of
 * 2026-12-22, text 5): `--name=…`, `--name …` when the value is the next element (`next`), `--name…` when anything else
 * follows the name (`--name:v`), `-x…` for a short option with more characters after its letter; a name alone, or an
 * empty value, as written. Cut after 64 characters.
 */
function shown(element: string, next?: string): string {
  const name = LONG_NAME.exec(element)?.[0] ?? [...element].slice(0, 2).join('');
  const rest = element.slice(name.length);
  let text = element;
  if (rest !== '' && element !== `${name}=`) text = name.startsWith('--') && rest.startsWith('=') ? `${name}=…` : `${name}…`;
  else if (next !== undefined) text = `${element} ${next === '' ? '' : '…'}`;
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

/**
 * What {@link scanNodeOptions} found: the index of the script (the first element that isn't one of Node's options, or
 * the one after `--`); `none` when the options run to the end (Node would start its REPL); or the first option not on
 * the allow-list, by its name (`--require=…`, `-e`, `--stack-size …`), for the check's detail ({@link shown}).
 *
 * @since v2.0 (Phase 21)
 */
export type NodeOptionsScan =
  | { readonly kind: 'script'; readonly index: number }
  | { readonly kind: 'none' }
  | { readonly kind: 'refused'; readonly option: string };

/**
 * Scan `args` from `from` the way Node reads its options: up to the first element that doesn't start with `-`, or past
 * `--`. Every option must be on {@link NODE_OPTION_ALLOW_LIST}: a flag exactly as listed; a value option as `--x=v` or
 * as `--x` followed by `v`, the value one Node would take (not empty, not starting with `-`, which Node reads as a
 * missing value) and of the listed kind. A short flag (`-e`, `-r`, `-pe`) and `-` alone (a script read from stdin) are
 * never on it.
 *
 * @since v2.0 (Phase 21)
 */
export function scanNodeOptions(args: readonly string[], from = 0): NodeOptionsScan {
  for (let index = from; index < args.length; index++) {
    const element = args[index] as string;
    if (element === '--') return index + 1 < args.length ? { kind: 'script', index: index + 1 } : { kind: 'none' };
    if (!element.startsWith('-')) return { kind: 'script', index };
    if (FLAGS.has(element)) continue;
    const equals = element.indexOf('=');
    if (equals > 2) {
      const valid = VALUES.get(element.slice(0, equals));
      if (valid?.(element.slice(equals + 1)) === true) continue;
      return { kind: 'refused', option: shown(element) };
    }
    const valid = VALUES.get(element);
    if (valid === undefined) return { kind: 'refused', option: shown(element) };
    const value = args[index + 1];
    if (value === undefined || value.startsWith('-') || !valid(value)) {
      return { kind: 'refused', option: value === undefined || value.startsWith('-') ? shown(element) : shown(element, value) };
    }
    index++;
  }
  return { kind: 'none' };
}
