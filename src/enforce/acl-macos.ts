/**
 * macOS ACLs for the `mode` check (21A-12a; contracts draft §1.4, the `mode` row): read with `/bin/ls -lde`, judged
 * entry by entry.
 *
 * A private path may carry no **allow** entry at all (the draft: none "giving another user or group anything"; an
 * entry can't be matched to the gate's own user without a directory-services lookup, so any allow entry fails). A
 * trusted path and every component may carry no allow entry with a write-class right: `write`, `append`, `writeattr`,
 * `writeextattr`, `writesecurity`, `chown`, `delete`, `add_file`, `add_subdirectory`, `delete_child`. Deny entries,
 * such as the system's `group:everyone deny delete`, are ignored. A right `ls` prints that isn't one of the read-class
 * names it is known to print counts as write-class; an entry or a listing that can't be parsed, and a path that can't
 * be listed, fail as unreadable.
 *
 * The paths are listed in batches, one `ls` per device and at most 1,000 paths or 128 KiB of arguments each, with
 * `-i`, so each block of output is matched to its path by inode, whatever order `ls` sorts them in. A path holding a
 * control character is never passed (it could split a line of the listing): it is unreadable.
 *
 * @since v2.0 (Phase 21)
 */
import { spawnSync } from 'node:child_process';
import type { AclAnswer, AclQuery } from './walk.js';

/** The write-class rights (draft §1.4, the `mode` row). */
export const WRITE_CLASS_RIGHTS: readonly string[] = Object.freeze([
  'write',
  'append',
  'writeattr',
  'writeextattr',
  'writesecurity',
  'chown',
  'delete',
  'add_file',
  'add_subdirectory',
  'delete_child',
]);

/**
 * What else `ls -le` prints in an entry: the read-class rights and the inheritance flags. Any other name counts as
 * write-class.
 */
export const READ_CLASS_RIGHTS: readonly string[] = Object.freeze([
  'read',
  'list',
  'execute',
  'search',
  'readattr',
  'readextattr',
  'readsecurity',
  'synchronize',
  'file_inherit',
  'directory_inherit',
  'limit_inherit',
  'only_inherit',
]);

/** One entry as `ls -le` prints it: ` 0: group:everyone deny delete`, ` 1: user:admin inherited allow list,search`. */
const ENTRY = /^ *\d+: (.+?)( inherited)? (allow|deny|unknown) ([a-z_]+(?:,[a-z_]+)*)$/;
/** The first line of a block with `-i`: the inode, then the mode string (`drwxr-xr-x+`). */
const BLOCK = /^ *(\d+) [-bcdlpsw][-rwxsStT]{9}[@+]? /;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** How many paths and argument bytes one `ls` gets. */
const MAX_BATCH_PATHS = 1000;
const MAX_BATCH_BYTES = 128 * 1024;
/** How long one `ls` may take before its paths are unreadable. */
const LS_TIMEOUT_MS = 10_000;

/** Which test a path's ACL gets: `'private'`, no allow entry; `'write'`, no allow entry with a write-class right. */
export type AclTest = 'private' | 'write';

/**
 * Judge one path's entries: `'ok'`; `'allow'` (an entry the test refuses); `'unlisted'` (the ACL couldn't be listed
 * or read).
 */
export function judgeAcl(answer: AclAnswer, test: AclTest): 'ok' | 'allow' | 'unlisted' {
  if (answer === 'unreadable') return 'unlisted';
  let verdict: 'ok' | 'allow' = 'ok';
  for (const line of answer) {
    const entry = ENTRY.exec(line);
    if (entry === null) return 'unlisted';
    if (entry[3] === 'deny') continue;
    const rights = (entry[4] as string).split(',');
    if (test === 'private' || rights.some((right) => !READ_CLASS_RIGHTS.includes(right))) verdict = 'allow';
  }
  return verdict;
}

/**
 * Parse one `ls -ldei` listing: each block's ACL entry lines, by inode. A line that is neither a block's first line
 * nor an entry line marks its block (or, before any block, the whole listing) unparseable: `'unreadable'`.
 */
export function parseLsAcls(text: string): ReadonlyMap<string, AclAnswer> | undefined {
  const blocks = new Map<string, AclAnswer>();
  let current: string | undefined;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const block = BLOCK.exec(line);
    if (block !== null) {
      current = block[1] as string;
      // One inode listed twice (hard links): the same ACL; the first block's entries stand.
      if (!blocks.has(current)) blocks.set(current, []);
      continue;
    }
    if (current === undefined) return undefined;
    const known = blocks.get(current) as AclAnswer;
    blocks.set(current, known === 'unreadable' || !ENTRY.test(line) ? 'unreadable' : [...known, line]);
  }
  return blocks;
}

/** One `ls` run: its standard output, or undefined when it couldn't run (exit status is ignored: `ls` exits 1 for a vanished path). */
export type LsRunner = (args: readonly string[]) => string | undefined;

/** `/bin/ls` itself, in the C locale. @internal */
export function systemLs(args: readonly string[]): string | undefined {
  const result = spawnSync('/bin/ls', args, {
    env: { LC_ALL: 'C' },
    encoding: 'utf8',
    timeout: LS_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.error === undefined && result.signal === null ? result.stdout : undefined;
}

/** Split the queries into `ls` runs: one device each, bounded in paths and bytes. */
function batches(queries: readonly AclQuery[]): AclQuery[][] {
  const byDevice = new Map<string, AclQuery[]>();
  for (const query of queries) {
    const device = query.dev ?? '';
    byDevice.set(device, [...(byDevice.get(device) ?? []), query]);
  }
  const out: AclQuery[][] = [];
  for (const group of byDevice.values()) {
    let batch: AclQuery[] = [];
    let bytes = 0;
    for (const query of group) {
      const size = Buffer.byteLength(query.path) + 1;
      if (batch.length > 0 && (batch.length >= MAX_BATCH_PATHS || bytes + size > MAX_BATCH_BYTES)) {
        out.push(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(query);
      bytes += size;
    }
    out.push(batch);
  }
  return out;
}

/**
 * Each path's ACL entry lines, read with `/bin/ls -ldei`. A path with no inode, a control character, or no block in
 * the listing is `'unreadable'`.
 *
 * @since v2.0 (Phase 21)
 */
export function queryMacAcls(queries: readonly AclQuery[], run: LsRunner = systemLs): ReadonlyMap<string, AclAnswer> {
  const answers = new Map<string, AclAnswer>();
  const listable = queries.filter((query) => {
    const ok = query.ino !== undefined && !CONTROL.test(query.path);
    if (!ok) answers.set(query.path, 'unreadable');
    return ok;
  });
  for (const batch of batches(listable)) {
    const text = run(['-ldei', '--', ...batch.map((query) => query.path)]);
    const blocks = text === undefined ? undefined : parseLsAcls(text);
    for (const query of batch) answers.set(query.path, blocks?.get(query.ino as string) ?? 'unreadable');
  }
  return answers;
}
