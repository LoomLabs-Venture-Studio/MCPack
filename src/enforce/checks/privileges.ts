/**
 * The `privileges` check (21A-11; contracts draft §1.4 row `privileges`, §1.6). The gate's user must hold no
 * administrator's or container runtime's power, and the gate process no capability:
 * - **group names**, from `/usr/bin/id -Gn` (NSS on Linux; directory services on macOS): none of
 *   {@link ADMINISTRATOR_GROUPS} or {@link RUNTIME_GROUPS}, compared without regard to case;
 * - **group IDs**: `getgid`, `getegid` and `getgroups` (which may omit the primary group), and on Linux also the four
 *   of `/proc/self/status`'s `Gid:` line (the saved one can be taken back as the effective one): none is 0;
 * - **capability sets** (Linux only; macOS has none): `/proc/self/status`'s `CapEff:`, `CapPrm:` and `CapAmb:` all
 *   zero (a permitted set can restore effective privileges; an ambient one survives `exec`).
 * Any of them that can't be read fails: `privileges` has no `unreadable` status (§1.1).
 *
 * @since v2.0 (Phase 21)
 */
import { escapeForDisplay } from '../../display.js';
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import type { EnforceIo, EnforceUser } from '../io.js';
import { accountReads, fourIds, groupIdsOf, statusFields, textOf } from './account-io.js';

/**
 * The administrator groups (draft §1.4): a member can become root. Group ID 0 counts too, whatever its name (`root` on
 * Linux, `wheel` on macOS). For docs/enforce-mode.md (21A-27c).
 */
export const ADMINISTRATOR_GROUPS: readonly string[] = Object.freeze(['root', 'sudo', 'wheel', 'admin']);

/**
 * The container-runtime and virtual-machine-manager groups [DOCUMENTED]: a member controls a daemon or a device that
 * runs code as root, or can mount the host into a guest it starts, so the group is as good as an administrator's.
 * The list only grows; docs/enforce-mode.md (21A-27c) mirrors it.
 * - Docker (`docker`; `dockerroot` on older RHEL), Podman's socket (`podman`), containerd's (`containerd`);
 * - LXD (`lxd`), Incus (`incus-admin`; `incus`, a restricted project that still starts containers), MicroK8s (`microk8s`);
 * - libvirt (`libvirt`; `libvirtd` on older distributions), KVM's device (`kvm`), VirtualBox (`vboxusers`).
 */
export const RUNTIME_GROUPS: readonly string[] = Object.freeze([
  'docker',
  'dockerroot',
  'podman',
  'containerd',
  'lxd',
  'incus',
  'incus-admin',
  'microk8s',
  'libvirt',
  'libvirtd',
  'kvm',
  'vboxusers',
]);

/** The capability sets judged, in the order §1.4 names them. */
export const CAPABILITY_SETS = Object.freeze(['CapEff', 'CapPrm', 'CapAmb'] as const);
export type CapabilitySet = (typeof CAPABILITY_SETS)[number];

/** A process's capability sets as `/proc/<pid>/status` writes them: hexadecimal masks. */
export type CapabilitySets = Readonly<Record<CapabilitySet, string>>;

/**
 * What `privileges` judges about its subject. The gate passes its own process's ({@link gatePrivileges});
 * `mcpack enforce check --gate-user` (21A-15) passes a user's, whose capability sets are `'none'`: a user has none,
 * only a process does (§1.8: `not run here`).
 */
export interface PrivilegesSubject {
  /** The group names, as `id -Gn` printed them, or `'unreadable'`. */
  readonly groupNames: readonly string[] | 'unreadable';
  /** Every group ID, or `'unreadable'`. */
  readonly groupIds: readonly number[] | 'unreadable';
  /** The capability sets (Linux), `'none'` where there are none to judge (macOS; a user), or `'unreadable'`. */
  readonly capabilities: CapabilitySets | 'none' | 'unreadable';
}

/** §1.6's `<detail>` texts for `privileges`. */
export const PRIVILEGES_DETAIL = Object.freeze({
  group: (group: string): string => `the gate's user is in group "${escapeForDisplay(group)}"`,
  capabilities: (sets: readonly CapabilitySet[]): string => `the gate has capabilities (${sets.join(', ')})`,
  groupsUnreadable: "the gate's groups can't be read",
  statusUnreadable: "/proc/self/status can't be read",
});

function outcome(status: 'pass' | 'fail', detail: string): EnforceCheckResult {
  return Object.freeze({ id: 'privileges', status, detail });
}

const PRIVILEGED = new Set([...ADMINISTRATOR_GROUPS, ...RUNTIME_GROUPS]);

/** The names `id -Gn` printed: separated by white space. Splitting a name that holds a space can only add names. */
function namesOf(text: string): readonly string[] | 'unreadable' {
  const names = text.split(/\s+/).filter((name) => name !== '');
  return names.length === 0 ? 'unreadable' : names;
}

/** The gate process's own groups and capability sets. */
export function gatePrivileges(io: EnforceIo): PrivilegesSubject {
  const reads = accountReads(io);
  const namesText = textOf(reads.groupNames());
  const groupNames = namesText === undefined ? 'unreadable' : namesOf(namesText);
  let groupIds: readonly number[] | 'unreadable' = groupIdsOf(reads.groupIds()) ?? 'unreadable';
  let capabilities: PrivilegesSubject['capabilities'] = 'unreadable';
  if (reads.platform === 'darwin') {
    capabilities = 'none';
  } else if (reads.platform === 'linux') {
    const text = textOf(reads.processStatus('self'));
    const fields = text === undefined ? undefined : statusFields(text);
    const saved = fourIds(fields?.get('Gid'));
    const sets = CAPABILITY_SETS.map((name) => fields?.get(name));
    if (saved !== undefined && sets.every((mask) => mask !== undefined && /^[0-9a-fA-F]{1,32}$/.test(mask))) {
      capabilities = Object.freeze({ CapEff: sets[0]!, CapPrm: sets[1]!, CapAmb: sets[2]! });
      if (groupIds !== 'unreadable') groupIds = [...groupIds, ...saved];
    }
  }
  return { groupNames, groupIds, capabilities };
}

/**
 * Another account's groups, as `mcpack enforce check --gate-user` judges them (§1.8): the names `id -Gn -- <user>`
 * prints and the numeric IDs of the account's groups (`account.groups`, from `id <user>`). The capability sets belong
 * to a process, not an account, so they are `'none'` here and the command prints them `not run here`.
 */
export function userPrivileges(io: EnforceIo, account: EnforceUser): PrivilegesSubject {
  const namesText = textOf(accountReads(io).groupNames(account.name));
  return {
    groupNames: namesText === undefined ? 'unreadable' : namesOf(namesText),
    groupIds: account.groups.map((group) => group.gid),
    capabilities: 'none',
  };
}

/**
 * Judge a subject's privileges: `fail` on an administrator's or a runtime's group (by name, or ID 0), on a non-zero
 * capability set, or on anything unread; `pass` otherwise. Findings are named before gaps.
 */
export function judgePrivileges(subject: PrivilegesSubject): EnforceCheckResult {
  if (subject.groupNames !== 'unreadable') {
    const privileged = subject.groupNames.find((name) => PRIVILEGED.has(name.toLowerCase()));
    if (privileged !== undefined) return outcome('fail', PRIVILEGES_DETAIL.group(privileged));
  }
  if (subject.groupIds !== 'unreadable' && subject.groupIds.includes(0)) return outcome('fail', PRIVILEGES_DETAIL.group('0'));
  const caps = subject.capabilities;
  if (caps !== 'none' && caps !== 'unreadable') {
    const held = CAPABILITY_SETS.filter((name) => !/^0+$/.test(caps[name]));
    if (held.length > 0) return outcome('fail', PRIVILEGES_DETAIL.capabilities(held));
  }
  if (
    subject.groupNames === 'unreadable' ||
    subject.groupIds === 'unreadable' ||
    subject.groupIds.some((id) => !Number.isSafeInteger(id) || id < 0)
  ) {
    return outcome('fail', PRIVILEGES_DETAIL.groupsUnreadable);
  }
  if (caps === 'unreadable') return outcome('fail', PRIVILEGES_DETAIL.statusUnreadable);
  return outcome('pass', '');
}

/** The `privileges` check: the gate process's own groups and capability sets. */
export function privilegesCheck(_input: EnforceCheckInput, io: EnforceIo): EnforceCheckResult {
  return judgePrivileges(gatePrivileges(io));
}
