/**
 * The `sudo` check's reader of `/etc/sudo.conf` (21A-14, CTO follow-up 2026-12-16). `sudo.conf` can replace the sudoers
 * policy (another policy plugin, or `sudoers_policy` with `sudoers_file=` and the like) or move `plugin_dir`, and then
 * the check would judge a file sudo doesn't use. Such a line makes the check `unreadable`, the status an `nsswitch.conf`
 * `sudoers:` source other than `files` gets; `developer_mode` on is a `fail`; a line it doesn't know is unjudged (`fail`).
 * Nothing here turns a `fail` or `unreadable` into a `pass`.
 *
 * What real sudo (1.9.15p5) does with the text, checked in a container: keywords are case-insensitive; leading blanks
 * and tabs between words are fine; a `#` at the start of a line, indented, or after blanks starts a comment.
 *
 * @since v2.0 (Phase 21)
 */

/** One item the file raises, in reading order. */
export type SudoConfFinding =
  | { readonly kind: 'other-policy'; readonly line: number }
  | { readonly kind: 'developer-mode'; readonly line: number }
  | { readonly kind: 'unjudged'; readonly line: number };

/** `Set` names that don't change which policy runs or what sudo loads. */
const NEUTRAL_SETS: ReadonlySet<string> = new Set(['disable_coredump', 'group_source', 'max_groups', 'probe_interfaces']);
const TRUE_WORDS: ReadonlySet<string> = new Set(['true', 'on', 'yes', '1']);
const FALSE_WORDS: ReadonlySet<string> = new Set(['false', 'off', 'no', '0']);

/** sudo's own plugin: the bare file name or a path ending `/sudoers.so`. */
const isSudoersSo = (path: string): boolean => path === 'sudoers.so' || path.endsWith('/sudoers.so');

/** Judge the text of `sudo.conf`. */
export function parseSudoConf(text: string): readonly SudoConfFinding[] {
  const findings: SudoConfFinding[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = index + 1;
    const words = (lines[index] as string).replace(/(^|\s)#.*$/, '').split(/\s+/).filter((word) => word !== '');
    if (words.length === 0) continue;
    const keyword = (words[0] as string).toLowerCase();
    const name = (words[1] ?? '').toLowerCase();
    if (keyword === 'debug') continue;
    if (keyword === 'plugin') {
      const path = words[2];
      if (path === undefined) findings.push({ kind: 'unjudged', line });
      else if (name === 'sudoers_policy' && isSudoersSo(path) && words.length === 3) continue;
      else if ((name === 'sudoers_io' || name === 'sudoers_audit') && isSudoersSo(path)) continue;
      else findings.push({ kind: 'other-policy', line });
    } else if (keyword === 'path') {
      if (name === 'plugin_dir') findings.push({ kind: 'other-policy', line });
      else if (words.length < 2) findings.push({ kind: 'unjudged', line });
    } else if (keyword === 'set') {
      const value = (words[2] ?? '').toLowerCase();
      if (NEUTRAL_SETS.has(name)) continue;
      if (name === 'developer_mode' && TRUE_WORDS.has(value)) findings.push({ kind: 'developer-mode', line });
      else if (name !== 'developer_mode' || !FALSE_WORDS.has(value)) findings.push({ kind: 'unjudged', line });
    } else {
      findings.push({ kind: 'unjudged', line });
    }
  }
  return findings;
}
