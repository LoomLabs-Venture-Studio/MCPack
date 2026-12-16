/**
 * The `sudo` check's view of accounts (21A-14; contracts draft §1.4, "The `sudo` and `doas` reader"): which policy
 * sources `nsswitch.conf` names for `sudoers`, and who a run-as user, a run-as group or a `doas` target is, compared with
 * the gate's user. Users and groups are read through NSS (`/usr/bin/id <user>`, through the seam), never from the user
 * running the reader.
 *
 * @since v2.0 (Phase 21)
 */
import type { EnforceUser, EnforceUserRead } from '../io.js';

/**
 * Administrator groups: a run-as group (`(:sudo)`, `(%wheel)`) in this list is an administrator's right, `declared`
 * (FU-15), as is group ID 0. The same names as the `privileges` check's (draft §1.4).
 */
export const ADMIN_GROUPS: readonly string[] = Object.freeze(['root', 'sudo', 'wheel', 'admin']);

const ID_LINE = /^uid=(\d+)\(([^)]*)\) gid=(\d+)(?:\(([^)]*)\))?/;
const GROUP = /(\d+)(?:\(([^)]*)\))?/y;

/**
 * Parse `id <user>`'s answer in the C locale (`uid=1990(mcpack-gate) gid=1990(mcpack-gate) groups=1990(mcpack-gate),27(sudo)`,
 * the same on Linux and macOS, with an SELinux `context=` after it ignored). Undefined when it isn't that shape.
 *
 * @since v2.0 (Phase 21)
 */
export function parseIdOutput(text: string): EnforceUser | undefined {
  const head = ID_LINE.exec(text);
  if (head === null) return undefined;
  const [, uid, name, gid, gidName] = head as unknown as [string, string, string, string, string | undefined];
  const groups: { gid: number; name?: string }[] = [{ gid: Number(gid), ...(gidName === undefined ? {} : { name: gidName }) }];
  const at = text.indexOf(' groups=', head[0].length);
  if (at === head[0].length) {
    GROUP.lastIndex = at + ' groups='.length;
    for (;;) {
      const group = GROUP.exec(text);
      if (group === null) return undefined;
      const [, id, groupName] = group as unknown as [string, string, string | undefined];
      groups.push({ gid: Number(id), ...(groupName === undefined ? {} : { name: groupName }) });
      if (text[GROUP.lastIndex] !== ',') break;
      GROUP.lastIndex++;
    }
  }
  return { name, uid: Number(uid), groups };
}

/** What `nsswitch.conf` says of `sudoers`: `files` alone, another source on a line, or a line that can't be read. */
export type SudoersSources = { readonly kind: 'files' } | { readonly kind: 'other' | 'unjudged'; readonly line: number };

/**
 * The `sudoers:` lines of `nsswitch.conf`. No such line (or no file, G21A-R2-7) means `files`, as `sudo` reads it; any
 * source other than `files` (`sss`, `ldap`) is `other`, which the check reports `unreadable`: the reader can't see that
 * source's rules. Action items (`[NOTFOUND=return]`) are skipped; an unclosed one can't be judged.
 *
 * @since v2.0 (Phase 21)
 */
export function sudoersSources(text: string): SudoersSources {
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const content = (lines[index] as string).replace(/#.*$/, '');
    const match = /^\s*sudoers\s*:(.*)$/i.exec(content);
    if (match === null) continue;
    const sources = (match[1] as string).replace(/\[[^\]]*\]/g, ' ');
    if (sources.includes('[') || sources.includes(']')) return { kind: 'unjudged', line: index + 1 };
    for (const source of sources.split(/\s+/)) {
      if (source !== '' && source.toLowerCase() !== 'files') return { kind: 'other', line: index + 1 };
    }
  }
  return { kind: 'files' };
}

/**
 * Who an account named in a policy is, against the gate's user: `gate` (its name, its ID, or one of its groups), `root`
 * (root, ID 0, an administrator group), `all` (`ALL`), `other`, or `unknown` (it can't be judged: a lookup failed, a
 * netgroup, a non-Unix group).
 */
export type Who = 'gate' | 'root' | 'all' | 'other' | 'unknown';

/**
 * The gate's user as NSS gives it, for comparisons. `name` is lower-cased: a name that differs only in case still counts
 * as the gate's (`sudo`'s `case_insensitive_*` options may be set), so a grant to it fails; `exactName` is NSS's own.
 */
interface Gate {
  readonly exactName: string;
  readonly name: string;
  readonly uid: number;
  readonly groupNames: ReadonlySet<string>;
  readonly gids: ReadonlySet<number>;
}

export interface Accounts {
  /**
   * Whether a name is exactly the gate's user's name as NSS gives it. `sudo` matches names case-sensitively unless
   * `case_insensitive_user` is set, so only an exact name makes a `Defaults>` binding surely apply.
   */
  isGateName(name: string): boolean;
  /** A run-as or target user by name (`sudo` matches it as a string; a name with the gate's ID is the gate). */
  user(name: string): Who;
  /** A run-as or target user by ID (`#1990`, or a `doas` numeric target). */
  uid(id: string): Who;
  /** A run-as user list's `%group`: does the gate's user belong to it? An administrator group is `root`. */
  memberOf(group: string): Who;
  /** A run-as user list's `%#gid`. */
  memberOfId(gid: string): Who;
  /** A run-as group list's group name (`(:mcpack-gate)`). */
  group(name: string): Who;
  /** A run-as group list's `#gid`. */
  gid(id: string): Who;
}

/** A numeric ID as `sudo` writes it after `#`: digits only (a negative or malformed one can't be judged). */
function numericId(text: string): number | undefined {
  return /^\d{1,10}$/.test(text) ? Number(text) : undefined;
}

/**
 * The accounts as the reads give them, for one gate user: `gateUser` (a name or ID, as `--gate-user` gives it), else the
 * user running the gate. Every lookup is made once, and only when a rule needs it.
 *
 * @since v2.0 (Phase 21)
 */
export function createAccounts(
  reads: {
    readonly lookupUser: (user: string) => EnforceUserRead;
    readonly processUser: () => { readonly name: string; readonly uid: number } | 'unreadable';
  },
  gateUser: string | undefined,
): Accounts {
  const cache = new Map<string, EnforceUserRead>();
  const lookup = (user: string): EnforceUserRead => {
    let found = cache.get(user);
    if (found === undefined) {
      found = reads.lookupUser(user);
      cache.set(user, found);
    }
    return found;
  };
  let gate: Gate | 'unknown' | undefined;
  const theGate = (): Gate | 'unknown' => {
    if (gate !== undefined) return gate;
    let own: { readonly name: string; readonly uid: number } | undefined;
    if (gateUser === undefined) {
      const running = reads.processUser();
      if (running === 'unreadable') return (gate = 'unknown');
      own = running;
    }
    const found = lookup(gateUser ?? (own as { name: string }).name);
    // The process's own account must be the one NSS gives for its name; another answer can't be judged.
    if (typeof found === 'string' || (own !== undefined && found.uid !== own.uid)) return (gate = 'unknown');
    return (gate = {
      exactName: found.name,
      name: found.name.toLowerCase(),
      uid: found.uid,
      groupNames: new Set(found.groups.flatMap((group) => (group.name === undefined ? [] : [group.name.toLowerCase()]))),
      gids: new Set(found.groups.map((group) => group.gid)),
    });
  };
  const byId = (id: number | undefined): Who => {
    if (id === undefined) return 'unknown';
    const known = theGate();
    if (known === 'unknown') return 'unknown';
    if (id === known.uid) return 'gate';
    return id === 0 ? 'root' : 'other';
  };
  const groupByName = (name: string): Who => {
    const known = theGate();
    if (known === 'unknown') return 'unknown';
    const lower = name.toLowerCase();
    if (known.groupNames.has(lower)) return 'gate';
    return ADMIN_GROUPS.includes(lower) ? 'root' : 'other';
  };
  const groupById = (text: string): Who => {
    const id = numericId(text);
    if (id === undefined) return 'unknown';
    const known = theGate();
    if (known === 'unknown') return 'unknown';
    if (known.gids.has(id)) return 'gate';
    return id === 0 ? 'root' : 'other';
  };
  return {
    isGateName(name) {
      const known = theGate();
      return known !== 'unknown' && name === known.exactName;
    },
    user(name) {
      const known = theGate();
      if (known === 'unknown') return 'unknown';
      const lower = name.toLowerCase();
      if (lower === known.name) return 'gate';
      if (lower === 'root') return 'root';
      const found = lookup(name);
      if (found === 'missing') return 'other';
      if (found === 'unreadable') return 'unknown';
      return byId(found.uid);
    },
    uid: (id) => byId(numericId(id)),
    memberOf: groupByName,
    memberOfId: groupById,
    group: groupByName,
    gid: groupById,
  };
}
