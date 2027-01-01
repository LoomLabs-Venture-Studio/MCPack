/**
 * 21A-11: the account checks (contracts draft §1.1's statuses; §1.4's rows `root`, `privileges`, `ancestor_user`,
 * `wsl`, `developer_approver` and `declaration`, and the paragraph after the table; §1.6's details; §1.10's seam;
 * B-21A-4; T-J4 (i) through the seam). Every input reaches the checks through the internal seam (a fake machine), never
 * the real system, except the section that runs each check on this machine with no seam and the operating-system
 * reads' own tests. Fixture accounts are the draft's: the gate user `mcpack-gate` (ID 1001 here), an agent (1002).
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { CHECK_IDS, runEnforceCheck } from '../src/enforce/check.js';
import type { EnforceCheckId, EnforceCheckInput, EnforceCheckResult } from '../src/enforce/check.js';
import { ANCESTOR_DETAIL, ANCESTOR_LIMIT, PS_ANCESTOR_FIELDS, ancestorUserCheck, judgeAncestors } from '../src/enforce/checks/ancestor-user.js';
import {
  accountReads,
  codeOf,
  fourIds,
  groupIdsOf,
  processExists,
  statusFields,
  systemBinfmtEntries,
  systemGroupIds,
  systemGroupNames,
  systemKernelText,
  systemProcessStatus,
  systemPs,
  systemRunWsl,
  systemUserIds,
  textOf,
  userIdsOf,
} from '../src/enforce/checks/account-io.js';
import { DECLARATION_DETAIL, REQUIRED_STATEMENTS, declarationCheck } from '../src/enforce/checks/declaration.js';
import { DEVELOPER_APPROVER_DETAIL, developerApproverCheck } from '../src/enforce/checks/developer-approver.js';
import { ADMINISTRATOR_GROUPS, PRIVILEGES_DETAIL, RUNTIME_GROUPS, judgePrivileges, privilegesCheck } from '../src/enforce/checks/privileges.js';
import { ROOT_DETAIL, judgeRoot, rootCheck } from '../src/enforce/checks/root.js';
import { WSL_DETAIL, wslCheck } from '../src/enforce/checks/wsl.js';
import { DECLARATION_NAMES, readEnforceConfig } from '../src/enforce/config.js';
import type { EnforceIo } from '../src/enforce/io.js';
import type { JournalRecord } from '../src/journal/format.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, startAssembled } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import type { EnforceConfig, MCPackConfig } from '../src/types.js';
import { HEALTHY_IO, enforceFixture } from './support/enforce.js';
import { inMemory } from './support/memory-keys.js';

const GATE = 1001;
const AGENT = 1002;
const ZERO = '0000000000000000';
// macOS has `true` and `false` in /usr/bin only, and no process ID above 99,998: `ps` calls a higher one an error.
const TRUE = existsSync('/bin/true') ? '/bin/true' : '/usr/bin/true';
const FALSE = existsSync('/bin/false') ? '/bin/false' : '/usr/bin/false';
const NO_SUCH_PID = process.platform === 'darwin' ? 99_999 : 2 ** 22 + 7;

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-accounts-'));
  dirs.push(dir);
  return dir;
}

// ─── A fake machine, through the seam ──────────────────────────────────────────

interface StatusOptions {
  readonly name?: string;
  readonly ppid?: number | string;
  readonly uid?: readonly (number | string)[];
  readonly gid?: readonly (number | string)[];
  readonly caps?: Partial<Record<'CapInh' | 'CapPrm' | 'CapEff' | 'CapBnd' | 'CapAmb', string>>;
  /** Field names to leave out. */
  readonly without?: readonly string[];
}

/** A `/proc/<pid>/status` as Linux writes it (the fields the checks read, and some they don't). */
function statusText(o: StatusOptions = {}): string {
  const fields: [string, string][] = [
    ['Name', o.name ?? 'node'],
    ['Umask', '0077'],
    ['State', 'S (sleeping)'],
    ['PPid', String(o.ppid ?? 1)],
    ['Uid', (o.uid ?? [GATE, GATE, GATE, GATE]).join('\t')],
    ['Gid', (o.gid ?? [GATE, GATE, GATE, GATE]).join('\t')],
    ['Groups', `${GATE} `],
    ['CapInh', o.caps?.CapInh ?? ZERO],
    ['CapPrm', o.caps?.CapPrm ?? ZERO],
    ['CapEff', o.caps?.CapEff ?? ZERO],
    ['CapBnd', o.caps?.CapBnd ?? '000001ffffffffff'],
    ['CapAmb', o.caps?.CapAmb ?? ZERO],
  ];
  return `${fields.filter(([name]) => !(o.without ?? []).includes(name)).map(([name, value]) => `${name}:\t${value}`).join('\n')}\n`;
}

type StatusAnswer = string | 'unreadable' | 'vanished' | 'error';

/** An ancestor's status: name, all four user IDs `uid` (or the four given), parent. */
const proc = (name: string, uid: number | readonly number[], ppid: number): string =>
  statusText({ name, uid: typeof uid === 'number' ? [uid, uid, uid, uid] : uid, gid: [100, 100, 100, 100], ppid });

const notHere = (what: string) => (): never => {
  throw new Error(`${what} isn't read on this platform`);
};

/** A healthy Linux machine: the gate user 1001, group `mcpack-gate` only, no capability, no WSL mark, parent PID 1. */
function linux(over: Partial<EnforceIo> = {}, tree: Readonly<Record<number, StatusAnswer>> = {}, parent = 1): EnforceIo {
  return {
    ...HEALTHY_IO, // the sudo and path checks' reads (21A-12a, 21A-14): no seam here reads this machine's policy files or paths
    platform: 'linux',
    userIds: () => ({ real: GATE, effective: GATE }),
    groupIds: () => ({ real: GATE, effective: GATE, supplementary: [GATE] }),
    groupNames: () => 'mcpack-gate\n',
    parentPid: () => parent,
    processStatus: (pid) => (pid === 'self' ? statusText() : (tree[pid] ?? 'vanished')),
    ps: notHere('ps'),
    kernelText: (path) => (path === '/proc/version' ? 'Linux version 6.1.0-test (builder@test) #1 SMP\n' : '6.1.0-test\n'),
    binfmtEntries: () => ['register', 'status'],
    runWsl: () => 'missing',
    ...over,
  };
}

/** One `ps -o ppid=,uid=,ruid=,svuid=,comm=` line, right-aligned numbers as macOS prints them. */
const psLine = (ppid: number, uid: number, ruid: number, svuid: number, comm: string): string =>
  `${[ppid, uid, ruid, svuid].map((n) => String(n).padStart(5)).join(' ')} ${comm}\n`;

/** A healthy macOS machine: `ps` answers the saved ID and the ancestors; no `/proc` is read. */
function darwin(over: Partial<EnforceIo> = {}, table: Readonly<Record<number, string | 'vanished' | 'error'>> = {}, parent = 1, svuid: string = `${GATE}\n`): EnforceIo {
  return {
    ...HEALTHY_IO,
    platform: 'darwin',
    userIds: () => ({ real: GATE, effective: GATE }),
    groupIds: () => ({ real: 20, effective: 20, supplementary: [20, GATE] }),
    groupNames: () => 'staff mcpack-gate\n',
    parentPid: () => parent,
    processStatus: notHere('/proc'),
    ps: (fields, pid) => (fields === 'svuid=' ? svuid : fields === PS_ANCESTOR_FIELDS ? (table[pid] ?? 'vanished') : 'error'),
    kernelText: notHere('/proc'),
    binfmtEntries: notHere('/proc'),
    runWsl: notHere('/run/WSL'),
    ...over,
  };
}

const FIXTURE_INPUT: EnforceCheckInput = { enforce: readEnforceConfig(enforceFixture()), developerApprover: undefined };

function inputWith(declaration: Partial<Record<(typeof DECLARATION_NAMES)[number], boolean>> | undefined, developerApprover?: unknown): EnforceCheckInput {
  const fixture = enforceFixture() as unknown as Record<string, unknown>;
  const enforce = declaration === undefined ? { launcher: fixture['launcher'] } : { ...fixture, declaration };
  return { enforce: readEnforceConfig(enforce), developerApprover };
}

/** One check's result for this seam and input, through the registry. */
function check(id: EnforceCheckId, io: EnforceIo, input: EnforceCheckInput = FIXTURE_INPUT): EnforceCheckResult {
  const result = runEnforceCheck(input, io).find((r) => r.id === id)!;
  expect(Object.isFrozen(result)).toBe(true);
  return result;
}

const fail = (id: EnforceCheckId, detail: string) => ({ id, status: 'fail', detail });
const pass = (id: EnforceCheckId) => ({ id, status: 'pass', detail: '' });

// ─── root ──────────────────────────────────────────────────────────────────────

describe('EN-11a: root: the real, effective, saved and file-system user IDs (§1.4)', () => {
  it('passes when getuid, geteuid and the four of /proc/self/status are all the gate user and none is 0', () => {
    expect(check('root', linux())).toEqual(pass('root'));
  });

  it('fails "the gate runs as root" when any one of the six readings is 0', () => {
    expect(check('root', linux({ userIds: () => ({ real: 0, effective: GATE }) }))).toEqual(fail('root', 'the gate runs as root'));
    expect(check('root', linux({ userIds: () => ({ real: GATE, effective: 0 }) }))).toEqual(fail('root', 'the gate runs as root'));
    for (let at = 0; at < 4; at++) {
      const uid = [GATE, GATE, GATE, GATE].map((id, i) => (i === at ? 0 : id));
      expect(check('root', linux({ processStatus: () => statusText({ uid }) })), `Uid position ${at}`).toEqual(fail('root', ROOT_DETAIL.root));
    }
  });

  it('fails "differ" when one reading differs: a set-user-ID start, a changed saved or file-system ID', () => {
    const differ = fail('root', "the gate's real, effective, saved and file-system users differ");
    expect(check('root', linux({ userIds: () => ({ real: AGENT, effective: GATE }) }))).toEqual(differ);
    for (let at = 0; at < 4; at++) {
      const uid = [GATE, GATE, GATE, GATE].map((id, i) => (i === at ? AGENT : id));
      expect(check('root', linux({ processStatus: () => statusText({ uid }) })), `Uid position ${at}`).toEqual(differ);
    }
  });

  it('fails "can\'t be read" when any reading is missing, never unreadable', () => {
    const unread = fail('root', "the gate's user IDs can't be read");
    const cases: Partial<EnforceIo>[] = [
      { userIds: () => 'unreadable' },
      { processStatus: () => 'unreadable' },
      { processStatus: () => 'error' },
      { processStatus: () => 'vanished' },
      { processStatus: () => statusText({ without: ['Uid'] }) },
      { processStatus: () => statusText({ uid: [GATE, GATE, GATE] }) },
      { processStatus: () => statusText({ uid: [GATE, GATE, GATE, 'x'] }) },
      { processStatus: () => `${statusText()}Uid:\t${GATE}\t${GATE}\t${GATE}\t${GATE}\n` },
      { platform: 'freebsd' },
    ];
    for (const over of cases) expect(check('root', linux(over)), JSON.stringify(Object.keys(over))).toEqual(unread);
  });

  it('names an ID of 0 before an unreadable one: a finding comes before a gap', () => {
    expect(check('root', linux({ userIds: () => ({ real: 0, effective: 0 }), processStatus: () => 'error' }))).toEqual(fail('root', ROOT_DETAIL.root));
  });

  it('macOS: getuid, geteuid and ps -o svuid=; no /proc and no file-system ID', () => {
    expect(check('root', darwin())).toEqual(pass('root'));
    expect(check('root', darwin({}, {}, 1, '    0\n'))).toEqual(fail('root', ROOT_DETAIL.root));
    expect(check('root', darwin({}, {}, 1, `${AGENT}\n`))).toEqual(fail('root', ROOT_DETAIL.differ));
    for (const answer of ['error', 'vanished', '', 'uid\n', `${GATE} ${GATE}\n`]) {
      expect(check('root', darwin({}, {}, 1, answer)), answer).toEqual(fail('root', ROOT_DETAIL.unreadable));
    }
  });

  it('judges a subject given as a list of IDs (the --gate-user form, 21A-15)', () => {
    expect(judgeRoot([GATE])).toEqual(pass('root'));
    expect(judgeRoot([0])).toEqual(fail('root', ROOT_DETAIL.root));
    expect(judgeRoot([])).toEqual(fail('root', ROOT_DETAIL.unreadable));
    expect(judgeRoot([Number.NaN])).toEqual(fail('root', ROOT_DETAIL.unreadable));
    expect(judgeRoot([-1])).toEqual(fail('root', ROOT_DETAIL.unreadable));
    expect(judgeRoot([GATE, AGENT])).toEqual(fail('root', ROOT_DETAIL.differ));
  });
});

// ─── privileges ────────────────────────────────────────────────────────────────

describe('EN-11b: privileges: groups by name and by ID, and the capability sets (§1.4)', () => {
  it('passes with no group of note and every set zero (Linux), and with no capability read on macOS', () => {
    expect(check('privileges', linux())).toEqual(pass('privileges'));
    expect(check('privileges', darwin())).toEqual(pass('privileges'));
  });

  it('fails on each administrator group by name, in any case', () => {
    expect(ADMINISTRATOR_GROUPS).toEqual(['root', 'sudo', 'wheel', 'admin']);
    for (const group of [...ADMINISTRATOR_GROUPS, 'Admin', 'WHEEL']) {
      expect(check('privileges', linux({ groupNames: () => `mcpack-gate ${group}\n` })), group).toEqual(fail('privileges', `the gate's user is in group "${group}"`));
      expect(check('privileges', darwin({ groupNames: () => `staff ${group}\n` })), group).toEqual(fail('privileges', PRIVILEGES_DETAIL.group(group)));
    }
  });

  it('fails on each container-runtime and virtual-machine-manager group on the list', () => {
    expect(RUNTIME_GROUPS).toEqual(['docker', 'dockerroot', 'podman', 'containerd', 'lxd', 'incus', 'incus-admin', 'microk8s', 'libvirt', 'libvirtd', 'kvm', 'vboxusers']);
    for (const group of RUNTIME_GROUPS) {
      expect(check('privileges', linux({ groupNames: () => `mcpack-gate\t${group}\n` })), group).toEqual(fail('privileges', PRIVILEGES_DETAIL.group(group)));
    }
    // A name merely like one isn't one.
    expect(check('privileges', linux({ groupNames: () => 'mcpack-gate docker-users sudoers wheelchair\n' }))).toEqual(pass('privileges'));
  });

  it('fails on group ID 0 wherever it appears: real, effective, supplementary, or /proc/self/status\'s saved Gid', () => {
    const zero = fail('privileges', 'the gate\'s user is in group "0"');
    expect(check('privileges', linux({ groupIds: () => ({ real: 0, effective: GATE, supplementary: [] }) }))).toEqual(zero);
    expect(check('privileges', linux({ groupIds: () => ({ real: GATE, effective: 0, supplementary: [] }) }))).toEqual(zero);
    expect(check('privileges', linux({ groupIds: () => ({ real: GATE, effective: GATE, supplementary: [GATE, 0] }) }))).toEqual(zero);
    for (let at = 0; at < 4; at++) {
      const gid = [GATE, GATE, GATE, GATE].map((id, i) => (i === at ? 0 : id));
      expect(check('privileges', linux({ processStatus: () => statusText({ gid }) })), `Gid position ${at}`).toEqual(zero);
    }
    expect(check('privileges', darwin({ groupIds: () => ({ real: 20, effective: 20, supplementary: [0] }) }))).toEqual(zero);
  });

  it('fails on each capability set that is not zero, naming every one; the inheritable and bounding sets are not judged', () => {
    const one = '0000000000000400';
    expect(check('privileges', linux({ processStatus: () => statusText({ caps: { CapEff: one } }) }))).toEqual(fail('privileges', 'the gate has capabilities (CapEff)'));
    expect(check('privileges', linux({ processStatus: () => statusText({ caps: { CapPrm: one } }) }))).toEqual(fail('privileges', 'the gate has capabilities (CapPrm)'));
    expect(check('privileges', linux({ processStatus: () => statusText({ caps: { CapAmb: one } }) }))).toEqual(fail('privileges', 'the gate has capabilities (CapAmb)'));
    expect(check('privileges', linux({ processStatus: () => statusText({ caps: { CapEff: one, CapPrm: one, CapAmb: 'A' } }) }))).toEqual(
      fail('privileges', 'the gate has capabilities (CapEff, CapPrm, CapAmb)'),
    );
    expect(check('privileges', linux({ processStatus: () => statusText({ caps: { CapInh: one, CapBnd: 'ffffffffffffffff' } }) }))).toEqual(pass('privileges'));
  });

  it('fails when any input can\'t be read, with the draft\'s two texts, never unreadable', () => {
    const groups = fail('privileges', "the gate's groups can't be read");
    const status = fail('privileges', "/proc/self/status can't be read");
    expect(check('privileges', linux({ groupNames: () => 'unreadable' }))).toEqual(groups);
    expect(check('privileges', linux({ groupNames: () => ' \n' }))).toEqual(groups);
    expect(check('privileges', linux({ groupIds: () => 'unreadable' }))).toEqual(groups);
    expect(check('privileges', linux({ groupIds: () => ({ real: GATE, effective: GATE, supplementary: [-1] }) }))).toEqual(groups);
    expect(check('privileges', darwin({ groupNames: () => 'unreadable' }))).toEqual(groups);
    for (const answer of ['unreadable', 'error', 'vanished', statusText({ without: ['CapAmb'] }), statusText({ without: ['Gid'] }), statusText({ caps: { CapEff: 'zz' } }), statusText({ gid: [1, 2, 3] })]) {
      expect(check('privileges', linux({ processStatus: () => answer })), answer.slice(0, 20)).toEqual(status);
    }
    expect(check('privileges', linux({ platform: 'freebsd' }))).toEqual(status);
  });

  it('names a finding before a gap: a group before unreadable sets, ID 0 before them, sets before unreadable names', () => {
    expect(check('privileges', linux({ groupNames: () => 'docker\n', processStatus: () => 'error' }))).toEqual(fail('privileges', PRIVILEGES_DETAIL.group('docker')));
    expect(check('privileges', linux({ groupIds: () => ({ real: 0, effective: 0, supplementary: [] }), processStatus: () => 'error' }))).toEqual(
      fail('privileges', PRIVILEGES_DETAIL.group('0')),
    );
    expect(check('privileges', linux({ groupNames: () => 'unreadable', processStatus: () => statusText({ caps: { CapEff: '1' } }) }))).toEqual(
      fail('privileges', 'the gate has capabilities (CapEff)'),
    );
  });

  it('a name only like a listed one, or with a character added, isn\'t one', () => {
    expect(check('privileges', linux({ groupNames: () => `sudo${String.fromCodePoint(0x202e)} docker2 xwheel\n` }))).toEqual(pass('privileges'));
  });

  it('judges a user rather than a process (the --gate-user form): capability sets none', () => {
    expect(judgePrivileges({ groupNames: ['mcpack-gate'], groupIds: [GATE], capabilities: 'none' })).toEqual(pass('privileges'));
    expect(judgePrivileges({ groupNames: ['mcpack-gate', 'lxd'], groupIds: [GATE], capabilities: 'none' })).toEqual(fail('privileges', PRIVILEGES_DETAIL.group('lxd')));
    expect(judgePrivileges({ groupNames: ['mcpack-gate'], groupIds: 'unreadable', capabilities: 'none' })).toEqual(fail('privileges', PRIVILEGES_DETAIL.groupsUnreadable));
    expect(judgePrivileges({ groupNames: ['mcpack-gate'], groupIds: [GATE, -1], capabilities: 'none' })).toEqual(fail('privileges', PRIVILEGES_DETAIL.groupsUnreadable));
    expect(judgePrivileges({ groupNames: ['mcpack-gate'], groupIds: [GATE, 1.5], capabilities: 'none' })).toEqual(fail('privileges', PRIVILEGES_DETAIL.groupsUnreadable));
  });
});

// ─── ancestor_user ─────────────────────────────────────────────────────────────

describe('EN-11c: ancestor_user: no ancestor runs as the gate\'s user (§1.4; T-J4 (i))', () => {
  const match = (pid: number, name: string, uid = GATE) =>
    fail('ancestor_user', `process ${pid} ("${name}"), an ancestor, runs as the gate's user ${uid}; start the gate through the launcher, which must exec Node`);

  it('passes when the gate\'s parent is PID 1 (reparented) or 0 (above a PID namespace): the declaration covers both', () => {
    expect(check('ancestor_user', linux({}, {}, 1))).toEqual(pass('ancestor_user'));
    expect(check('ancestor_user', linux({}, {}, 0))).toEqual(pass('ancestor_user'));
  });

  it('passes when every ancestor up to PID 1 is another user: the reference launch through sudo', () => {
    // Node (exec'd by the launcher) ← sudo (the agent's, now root) ← the agent's shell ← sshd ← PID 1.
    const tree = { 300: proc('sudo', [AGENT, 0, 0, 0], 200), 200: proc('bash', AGENT, 100), 100: proc('sshd', 0, 1) };
    expect(check('ancestor_user', linux({}, tree, 300))).toEqual(pass('ancestor_user'));
  });

  it('T-J4 (i): a stdio client of the gate\'s own user fails, naming the process', () => {
    expect(check('ancestor_user', linux({}, { 4242: proc('mcp-client', GATE, 1) }, 4242))).toEqual(match(4242, 'mcp-client'));
  });

  it('a launcher that doesn\'t exec Node fails at the launcher\'s shell', () => {
    const tree = { 500: proc('sh', GATE, 300), 300: proc('sudo', [AGENT, 0, 0, 0], 200), 200: proc('bash', AGENT, 1) };
    expect(check('ancestor_user', linux({}, tree, 500))).toEqual(match(500, 'sh'));
  });

  it('walks the whole tree: the gate user\'s shell or user-level service manager above other users\' processes fails', () => {
    const shell = { 300: proc('sudo', [AGENT, 0, 0, 0], 200), 200: proc('bash', GATE, 1) };
    expect(check('ancestor_user', linux({}, shell, 300))).toEqual(match(200, 'bash'));
    const manager = { 30: proc('node', AGENT, 20), 20: proc('sh', AGENT, 10), 10: proc('systemd', GATE, 1) };
    expect(check('ancestor_user', linux({}, manager, 30))).toEqual(match(10, 'systemd'));
  });

  it('any one of an ancestor\'s real, effective, saved or file-system IDs matching fails', () => {
    for (let at = 0; at < 4; at++) {
      const uid = [AGENT, AGENT, AGENT, AGENT].map((id, i) => (i === at ? GATE : id));
      expect(check('ancestor_user', linux({}, { 77: proc('helper', uid, 1) }, 77)), `position ${at}`).toEqual(match(77, 'helper'));
    }
  });

  it('compares with both of the gate\'s real and effective IDs', () => {
    const io = linux({ userIds: () => ({ real: GATE, effective: 1003 }) }, { 9: proc('x', 1003, 1) }, 9);
    expect(check('ancestor_user', io)).toEqual(match(9, 'x', 1003));
  });

  it('hidepid: an ancestor whose IDs are hidden is unreadable, never pass; a match below it still fails', () => {
    const hidden = check('ancestor_user', linux({}, { 300: 'unreadable' }, 300));
    expect(hidden).toEqual({ id: 'ancestor_user', status: 'unreadable', detail: ANCESTOR_DETAIL.hidden(300) });
    expect(hidden.detail).toBe('process 300, an ancestor, hides its user IDs (/proc is mounted hidepid); config.enforce.declaration.noAgentRunsAsGateUser covers it');
    expect(check('ancestor_user', linux({}, { 300: proc('sh', GATE, 200), 200: 'unreadable' }, 300))).toEqual(match(300, 'sh'));
    expect(check('ancestor_user', linux({}, { 300: proc('sudo', [AGENT, 0, 0, 0], 200), 200: 'unreadable' }, 300)).status).toBe('unreadable');
  });

  it('a process vanishing mid-walk is read again; three walks running fail', () => {
    let walks = 0;
    const settling = linux(
      {
        parentPid: () => {
          walks += 1;
          return 300;
        },
        processStatus: (pid) => (pid === 'self' ? statusText() : pid === 300 ? proc('sudo', [AGENT, 0, 0, 0], 200) : walks < 3 ? 'vanished' : proc('bash', AGENT, 1)),
      },
    );
    expect(check('ancestor_user', settling)).toEqual(pass('ancestor_user'));
    expect(walks).toBe(3);
    walks = 0;
    const gone = linux({ parentPid: () => ++walks && 300 }, { 300: proc('sudo', [AGENT, 0, 0, 0], 200), 200: 'vanished' });
    expect(check('ancestor_user', gone)).toEqual(fail('ancestor_user', "the gate's ancestors changed during each of 3 walks (a process vanished mid-walk)"));
    expect(walks).toBe(3);
  });

  it('a loop of reused process IDs, or a chain past the limit, counts as a changed walk', () => {
    expect(check('ancestor_user', linux({}, { 10: proc('a', AGENT, 11), 11: proc('b', AGENT, 10) }, 10))).toEqual(fail('ancestor_user', ANCESTOR_DETAIL.vanished));
    const endless = linux({ processStatus: (pid) => (pid === 'self' ? statusText() : proc('p', AGENT, (pid as number) + 1)) }, {}, 2);
    expect(check('ancestor_user', endless)).toEqual(fail('ancestor_user', ANCESTOR_DETAIL.vanished));
    expect(ANCESTOR_LIMIT).toBe(4_096);
  });

  it('fails when an ancestor can\'t be read for any reason but hidepid, or isn\'t a status file', () => {
    const unread = (pid: number) => fail('ancestor_user', `process ${pid}, an ancestor, can't be read`);
    expect(check('ancestor_user', linux({}, { 300: 'error' }, 300))).toEqual(unread(300));
    for (const bad of [statusText({ without: ['PPid'] }), statusText({ ppid: 'x' }), statusText({ uid: [AGENT, AGENT, AGENT] }), `${proc('a', AGENT, 1)}PPid:\t1\n`]) {
      expect(check('ancestor_user', linux({}, { 300: bad }, 300))).toEqual(unread(300));
    }
    for (const pid of [Number.NaN, -5, 2.5]) expect(check('ancestor_user', linux({}, {}, pid)).status).toBe('fail');
  });

  it('fails when the gate\'s own IDs or its own status can\'t be read: hidepid never hides one\'s own processes', () => {
    expect(check('ancestor_user', linux({ userIds: () => 'unreadable' }))).toEqual(fail('ancestor_user', "the gate's user IDs can't be read"));
    for (const answer of ['unreadable', 'error'] as const) {
      expect(check('ancestor_user', linux({ processStatus: (pid) => (pid === 'self' ? answer : 'vanished') })).status).toBe('fail');
    }
    expect(check('ancestor_user', linux({ platform: 'freebsd' })).status).toBe('fail');
  });

  it('shows a name escaped and at most 128 characters long', () => {
    expect(check('ancestor_user', linux({}, { 8: proc(`a${String.fromCodePoint(0x202e)}b`, GATE, 1) }, 8)).detail).toContain('process 8 ("a\\u{202e}b")');
    const long = check('ancestor_user', linux({}, { 8: proc('n'.repeat(300), GATE, 1) }, 8)).detail;
    expect(long).toContain(`("${'n'.repeat(127)}…")`);
    const nameless = statusText({ uid: [GATE, GATE, GATE, GATE], ppid: 1, without: ['Name'] });
    expect(check('ancestor_user', linux({}, { 8: nameless }, 8))).toEqual(match(8, ''));
  });

  it('macOS: ps -o ppid=,uid=,ruid=,svuid=,comm= forms, each ID column judged, comm with spaces kept', () => {
    expect(PS_ANCESTOR_FIELDS).toBe('ppid=,uid=,ruid=,svuid=,comm=');
    const chain = { 300: psLine(200, 0, AGENT, 0, 'sudo'), 200: psLine(1, AGENT, AGENT, AGENT, '-zsh') };
    expect(check('ancestor_user', darwin({}, chain, 300))).toEqual(pass('ancestor_user'));
    expect(check('ancestor_user', darwin({}, { 300: psLine(1, GATE, AGENT, AGENT, '/Applications/Some Client.app/Contents/MacOS/Some Client') }, 300))).toEqual(
      match(300, '/Applications/Some Client.app/Contents/MacOS/Some Client'),
    );
    expect(check('ancestor_user', darwin({}, { 300: psLine(1, AGENT, GATE, AGENT, 'x') }, 300))).toEqual(match(300, 'x'));
    expect(check('ancestor_user', darwin({}, { 300: psLine(1, AGENT, AGENT, GATE, 'x') }, 300))).toEqual(match(300, 'x'));
    expect(check('ancestor_user', darwin({}, { 300: `  1 ${GATE} ${GATE} ${GATE}\n` }, 300))).toEqual(match(300, ''));
    for (const bad of ['error', '', 'garbage\n', `${psLine(1, AGENT, AGENT, AGENT, 'a')}${psLine(1, AGENT, AGENT, AGENT, 'b')}`, '  1 2 3\n']) {
      expect(check('ancestor_user', darwin({}, { 300: bad }, 300)), JSON.stringify(bad)).toEqual(fail('ancestor_user', "process 300, an ancestor, can't be read"));
    }
    expect(check('ancestor_user', darwin({}, { 300: 'vanished' }, 300))).toEqual(fail('ancestor_user', ANCESTOR_DETAIL.vanished));
  });

  it('judges a given list of the gate\'s user IDs (judgeAncestors), and the check reads the process\'s own', () => {
    const io = linux({}, { 5: proc('svc', 4000, 1) }, 5);
    expect(judgeAncestors([4000], io)).toEqual(match(5, 'svc', 4000));
    expect(ancestorUserCheck(FIXTURE_INPUT, io)).toEqual(pass('ancestor_user'));
  });
});

// ─── wsl ───────────────────────────────────────────────────────────────────────

describe('EN-11d: wsl: any one mark is WSL; declared only with windowsSideTrusted (§1.4, §1.11 item 3)', () => {
  const trusted = inputWith({ ...enforceFixture().declaration, windowsSideTrusted: true });
  const untrusted = fail('wsl', "this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true");
  const declared = { id: 'wsl', status: 'declared', detail: WSL_DETAIL.declared };

  it('a Linux without marks passes, with or without the statement', () => {
    expect(check('wsl', linux())).toEqual(pass('wsl'));
    expect(check('wsl', linux(), trusted)).toEqual(pass('wsl'));
    expect(check('wsl', linux({ binfmtEntries: () => 'missing' }))).toEqual(pass('wsl'));
  });

  it('each mark alone, in any case, is WSL: fail without windowsSideTrusted, declared with it', () => {
    const marks: [string, Partial<EnforceIo>][] = [
      ['osrelease WSL2', { kernelText: (p) => (p === '/proc/version' ? 'Linux version 6.1\n' : '6.6.87.2-standard-WSL2\n') }],
      ['osrelease microsoft', { kernelText: (p) => (p === '/proc/version' ? 'Linux version 6.1\n' : '4.4.0-19041-Microsoft\n') }],
      ['osrelease lower case', { kernelText: (p) => (p === '/proc/version' ? 'Linux version 6.1\n' : '5.15.0-wsl\n') }],
      ['/proc/version', { kernelText: (p) => (p === '/proc/version' ? 'Linux version 5.15 (MICROSOFT@builder)\n' : '5.15.0\n') }],
      ['binfmt WSLInterop', { binfmtEntries: () => ['register', 'status', 'WSLInterop'] }],
      ['binfmt WSLInterop-late', { binfmtEntries: () => ['WSLInterop-late', 'register'] }],
      ['binfmt lower case', { binfmtEntries: () => ['wslinterop'] }],
      ['/run/WSL', { runWsl: () => 'present' }],
    ];
    for (const [name, over] of marks) {
      expect(check('wsl', linux(over)), name).toEqual(untrusted);
      expect(check('wsl', linux(over), trusted), name).toEqual(declared);
      // Watch mode (no config.enforce): the report says so.
      expect(check('wsl', linux(over), { enforce: undefined, developerApprover: undefined }), name).toEqual(untrusted);
    }
    // An entry merely containing the name isn't the interop entry.
    expect(check('wsl', linux({ binfmtEntries: () => ['python-WSLInterop'] }))).toEqual(pass('wsl'));
  });

  it('a /proc read that fails fails ("/proc can\'t be read"); /run/WSL that can\'t be examined fails too', () => {
    const proc = fail('wsl', "/proc can't be read");
    for (const answer of ['missing', 'unreadable'] as const) {
      expect(check('wsl', linux({ kernelText: (p) => (p === '/proc/sys/kernel/osrelease' ? answer : 'Linux version 6.1\n') }), trusted)).toEqual(proc);
      expect(check('wsl', linux({ kernelText: (p) => (p === '/proc/version' ? answer : '6.1\n') }), trusted)).toEqual(proc);
    }
    expect(check('wsl', linux({ binfmtEntries: () => 'unreadable' }), trusted)).toEqual(proc);
    expect(check('wsl', linux({ runWsl: () => 'unreadable' }), trusted)).toEqual(fail('wsl', "/run/WSL can't be examined"));
    expect(check('wsl', linux({ platform: 'freebsd' }), trusted)).toEqual(proc);
  });

  it('macOS passes and reads nothing (the seam\'s /proc readers throw if called)', () => {
    expect(check('wsl', darwin())).toEqual(pass('wsl'));
    expect(check('wsl', darwin(), trusted)).toEqual(pass('wsl'));
  });
});

// ─── developer_approver and declaration ────────────────────────────────────────

describe('EN-11e: developer_approver and declaration read the configuration, not the seam (§1.4, §1.2; M8)', () => {
  it('developer_approver: set (any value but undefined) fails; not set passes', () => {
    expect(DEVELOPER_APPROVER_DETAIL).toBe('config.developerApprover is set; the developer approver is a same-user convenience');
    expect(check('developer_approver', HEALTHY_IO, inputWith(enforceFixture().declaration, { principal: {}, tokenFile: '/x' }))).toEqual(
      fail('developer_approver', DEVELOPER_APPROVER_DETAIL),
    );
    expect(developerApproverCheck({ enforce: undefined, developerApprover: null })).toEqual(fail('developer_approver', DEVELOPER_APPROVER_DETAIL));
    expect(developerApproverCheck({ enforce: undefined, developerApprover: undefined })).toEqual(pass('developer_approver'));
  });

  it('declaration: fails when config.enforce isn\'t given, when the block is missing, or when any required statement isn\'t true', () => {
    expect(REQUIRED_STATEMENTS).toEqual(['noAgentRunsAsGateUser', 'agentCannotBecomeGateUser', 'startedOnlyThroughLauncher', 'toolsCannotActAsGateUser', 'approvalsFromElsewhere', 'noSecretReadableFromDisk']);
    expect(declarationCheck({ enforce: undefined, developerApprover: undefined })).toEqual(fail('declaration', "config.enforce isn't given"));
    const notTrue = fail('declaration', 'not every statement of config.enforce.declaration is true');
    // The statement about keys at rest says for itself what it wants.
    const secrets = fail('declaration', "config.enforce.declaration.noSecretReadableFromDisk isn't true: say that no key or credential of this gate can be read from a disk");
    const both = fail('declaration', `${notTrue.detail}; ${secrets.detail}`);
    expect(declarationCheck(inputWith(undefined))).toEqual(both);
    expect(declarationCheck(inputWith({}))).toEqual(both);
    const all = enforceFixture().declaration as Record<string, boolean>;
    for (const name of REQUIRED_STATEMENTS) {
      const without = Object.fromEntries(Object.entries(all).filter(([key]) => key !== name));
      const refused = name === 'noSecretReadableFromDisk' ? secrets : notTrue;
      expect(declarationCheck(inputWith(without)), `${name} absent`).toEqual(refused);
      expect(declarationCheck(inputWith({ ...all, [name]: false })), `${name} false`).toEqual(refused);
    }
    expect(declarationCheck(FIXTURE_INPUT)).toEqual(pass('declaration'));
    // windowsSideTrusted is WSL's, judged by wsl: not required here.
    expect(declarationCheck(inputWith({ ...all, windowsSideTrusted: true }))).toEqual(pass('declaration'));
    expect(DECLARATION_DETAIL).toEqual({ notGiven: "config.enforce isn't given", notTrue: 'not every statement of config.enforce.declaration is true', secretsOnDisk: secrets.detail });
  });
});

// ─── The registry ──────────────────────────────────────────────────────────────

describe('EN-11f: the six are real in the registry; unreadable only from ancestor_user, declared only from wsl', () => {
  const MINE: readonly EnforceCheckId[] = ['root', 'privileges', 'ancestor_user', 'wsl', 'developer_approver', 'declaration'];

  it('the six judge through the seam even without the stub shortcut; the five of 21A-12a, 21A-13a, 21A-13b and 21A-14 pass on the healthy seam', () => {
    const results = runEnforceCheck(FIXTURE_INPUT, linux());
    expect(results.map((r) => r.id)).toEqual([...CHECK_IDS]);
    for (const result of results) {
      if (result.id === 'owner' || result.id === 'mode') expect(result, result.id).toMatchObject({ status: 'pass', detail: '' });
      else expect(result, result.id).toEqual(pass(result.id));
    }
    expect(Object.isFrozen(results)).toBe(true);
    expect(runEnforceCheck(FIXTURE_INPUT, HEALTHY_IO).every((r) => r.status === 'pass')).toBe(true);
  });

  it('enumerated over every seam answer that isn\'t text, every platform and both inputs: unreadable appears only for ancestor_user', () => {
    const answers = ['unreadable', 'missing', 'vanished', 'error'] as const;
    const members = ['userIds', 'groupIds', 'groupNames', 'processStatus', 'ps', 'kernelText', 'binfmtEntries', 'runWsl'] as const;
    const seams: EnforceIo[] = [linux(), darwin(), linux({ platform: 'freebsd' }), linux({}, { 300: 'unreadable' }, 300), linux({ runWsl: () => 'present' })];
    for (const base of [linux, darwin]) {
      for (const member of members) {
        for (const answer of answers) {
          seams.push(base({ [member]: () => answer } as unknown as Partial<EnforceIo>, {}, 300));
          seams.push(base({ [member]: () => answer } as unknown as Partial<EnforceIo>, { 300: answer as string }, 300));
        }
      }
    }
    const inputs = [FIXTURE_INPUT, inputWith({ ...enforceFixture().declaration, windowsSideTrusted: true }, {}), { enforce: undefined, developerApprover: undefined }];
    const seen = new Map<EnforceCheckId, Set<string>>();
    for (const io of seams) {
      for (const input of inputs) {
        for (const result of runEnforceCheck(input, io).filter((r) => MINE.includes(r.id))) {
          seen.set(result.id, (seen.get(result.id) ?? new Set()).add(result.status));
          expect(Object.isFrozen(result)).toBe(true);
        }
      }
    }
    for (const id of MINE) {
      const statuses = seen.get(id)!;
      expect(statuses.has('unreadable'), id).toBe(id === 'ancestor_user');
      expect(statuses.has('declared'), id).toBe(id === 'wsl');
      expect(statuses.has('fail'), id).toBe(true);
    }
  });

  it('each check file\'s own entry is what the registry calls', () => {
    const io = linux();
    expect(rootCheck(FIXTURE_INPUT, io)).toEqual(check('root', io));
    expect(privilegesCheck(FIXTURE_INPUT, io)).toEqual(check('privileges', io));
    expect(wslCheck(FIXTURE_INPUT, io)).toEqual(check('wsl', io));
  });
});

// ─── The real machine ──────────────────────────────────────────────────────────

describe('EN-11g: on this machine, with no seam, each check runs and decides without throwing', () => {
  it('each of the six returns a frozen result with a status its row allows', () => {
    const allowed: Record<string, readonly string[]> = {
      root: ['pass', 'fail'],
      privileges: ['pass', 'fail'],
      ancestor_user: ['pass', 'fail', 'unreadable'],
      wsl: ['pass', 'fail', 'declared'],
      developer_approver: ['pass'],
      declaration: ['pass'],
    };
    const results = runEnforceCheck(FIXTURE_INPUT, {}).filter((r) => r.id in allowed);
    expect(results).toHaveLength(6);
    for (const result of results) {
      expect(allowed[result.id], `${result.id}: ${result.status} (${result.detail})`).toContain(result.status);
      expect(Object.isFrozen(result)).toBe(true);
    }
  });

  it('T-J4 (i) for real: this test runs under a process of its own user, so ancestor_user fails naming it', () => {
    const result = runEnforceCheck(FIXTURE_INPUT, {}).find((r) => r.id === 'ancestor_user')!;
    expect(result.status).toBe('fail');
    expect(result.detail).toMatch(/^process \d+ \(".*"\), an ancestor, runs as the gate's user \d+; start the gate through the launcher, which must exec Node$/);
  });
});

// ─── The operating-system reads ────────────────────────────────────────────────

describe('EN-11h: the operating-system reads are total: text, or one of the seam\'s answers', () => {
  const restore: (() => void)[] = [];
  afterEach(() => {
    for (const undo of restore.splice(0)) undo();
  });
  /** Replace a process member for one test. */
  function replace<K extends 'getuid' | 'geteuid' | 'getgid' | 'getegid' | 'getgroups'>(key: K, value: unknown): void {
    const saved = Object.getOwnPropertyDescriptor(process, key)!;
    Object.defineProperty(process, key, { value, configurable: true, writable: true });
    restore.push(() => Object.defineProperty(process, key, saved));
  }
  const throwing = () => {
    throw new Error('no');
  };

  it('user and group IDs: Node\'s own; unreadable when Node lacks them or they throw', () => {
    expect(systemUserIds()).toEqual({ real: process.getuid!(), effective: process.geteuid!() });
    expect(systemGroupIds()).toEqual({ real: process.getgid!(), effective: process.getegid!(), supplementary: process.getgroups!() });
    replace('geteuid', undefined);
    replace('getgroups', undefined);
    expect(systemUserIds()).toBe('unreadable');
    expect(systemGroupIds()).toBe('unreadable');
    for (const undo of restore.splice(0)) undo();
    replace('getuid', throwing);
    replace('getegid', throwing);
    expect(systemUserIds()).toBe('unreadable');
    expect(systemGroupIds()).toBe('unreadable');
  });

  it('id -Gn: its output; unreadable when the command is missing or exits non-zero', () => {
    const names = systemGroupNames();
    expect(names).not.toBe('unreadable');
    expect((names as string).trim().length).toBeGreaterThan(0);
    expect(systemGroupNames('/nonexistent/mcpack-id')).toBe('unreadable');
    expect(systemGroupNames(FALSE)).toBe('unreadable');
  });

  it('ps: its output; vanished for no such process (exit 1, silent); error otherwise', () => {
    expect(systemPs('pid=', process.pid).trim()).toBe(String(process.pid));
    expect(systemPs('pid=', NO_SUCH_PID)).toBe('vanished');
    expect(systemPs('mcpack-no-such-field=', process.pid)).toBe('error');
    expect(systemPs('pid=', process.pid, '/nonexistent/mcpack-ps')).toBe('error');
    expect(systemPs('pid=', process.pid, FALSE)).toBe('vanished');
    expect(systemPs('pid=', process.pid, TRUE)).toBe('');
  });

  it('kill(pid, 0): exists, gone, or can\'t tell', () => {
    expect(processExists(process.pid)).toBe(true);
    expect(processExists(1)).toBe(true);
    expect(processExists(2 ** 22 + 7)).toBe(false);
    expect(processExists(Number.NaN)).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux')('/proc/<pid>/status: the real one is read (Linux only: there is no /proc elsewhere)', () => {
    expect(systemProcessStatus('self')).toMatch(/^Uid:\t\d+/m);
    expect(systemProcessStatus(process.pid)).toMatch(/^PPid:\t\d+/m);
  });

  it('/proc/<pid>/status: text; hidden is unreadable; gone is vanished; the gate\'s own never vanishes; the rest is error', () => {
    const root = scratch();
    // No entry while the process exists: hidden (hidepid=2, "invisible").
    expect(systemProcessStatus(process.pid, root)).toBe('unreadable');
    expect(systemProcessStatus(2 ** 22 + 7, root)).toBe('vanished');
    expect(systemProcessStatus('self', root)).toBe('error');
    expect(systemProcessStatus(Number.NaN, root)).toBe('error');
    mkdirSync(join(root, '5', 'status'), { recursive: true });
    expect(systemProcessStatus(5, root)).toBe('error');
    if (process.getuid!() !== 0) {
      mkdirSync(join(root, '6'));
      writeFileSync(join(root, '6', 'status'), statusText());
      chmodSync(join(root, '6', 'status'), 0o000);
      // Readable entry refused (hidepid=1, "noaccess"; an LSM).
      expect(systemProcessStatus(6, root)).toBe('unreadable');
    }
  });

  it('kernel text, binfmt_misc and /run/WSL: present, missing, or unreadable', () => {
    const root = scratch();
    writeFileSync(join(root, 'file'), 'x');
    expect(systemKernelText('/proc/sys/kernel/osrelease')).toMatch(/\S/);
    expect(systemKernelText(join(root, 'none'))).toBe('missing');
    expect(systemKernelText(root)).toBe('unreadable');
    expect(Array.isArray(systemBinfmtEntries()) || systemBinfmtEntries() === 'missing').toBe(true);
    expect(systemBinfmtEntries(root)).toEqual(['file']);
    expect(systemBinfmtEntries(join(root, 'none'))).toBe('missing');
    expect(systemBinfmtEntries(join(root, 'file'))).toBe('unreadable');
    expect(['present', 'missing']).toContain(systemRunWsl());
    expect(systemRunWsl(root)).toBe('present');
    expect(systemRunWsl(join(root, 'none'))).toBe('missing');
    expect(systemRunWsl(join(root, 'file', 'below'))).toBe('missing');
    expect(systemRunWsl(`/${'a'.repeat(5_000)}`)).toBe('unreadable');
  });

  it('accountReads: the seam\'s member where given, the system\'s otherwise', () => {
    const system = accountReads({});
    expect(system.platform).toBe(process.platform);
    expect(system.userIds()).toEqual(systemUserIds());
    expect(system.parentPid()).toBe(process.ppid);
    expect(system.groupNames()).toBe(systemGroupNames());
    // Off Linux there is no /proc: the seam's answer is still the system's own.
    if (process.platform === 'linux') expect(textOf(system.processStatus('self'))).toMatch(/Uid:/);
    else expect(system.processStatus('self')).toBe(systemProcessStatus('self'));
    expect(system.ps('pid=', process.pid).trim()).toBe(String(process.pid));
    expect(system.kernelText('/proc/version')).toBe(systemKernelText('/proc/version'));
    expect(system.binfmtEntries()).toEqual(systemBinfmtEntries());
    expect(system.runWsl()).toBe(systemRunWsl());
    const seam = linux();
    const reads = accountReads(seam);
    expect(reads.platform).toBe('linux');
    expect(reads.groupNames).toBe(seam.groupNames);
  });

  it('the status parser: a name twice is no status file; four decimal IDs or nothing', () => {
    expect(statusFields('Uid:\t1\nUid:\t2\n')).toBeUndefined();
    expect(statusFields('junk\n:x\nName:\ta:b\n')?.get('Name')).toBe('a:b');
    expect(fourIds(undefined)).toBeUndefined();
    expect(fourIds('1 2 3 4')).toEqual([1, 2, 3, 4]);
    expect(fourIds('1 2 3')).toBeUndefined();
    expect(fourIds('1 2 3 -4')).toBeUndefined();
    expect(fourIds('1 2 3 12345678901')).toBeUndefined();
    for (const answer of ['unreadable', 'missing', 'vanished', 'error']) expect(textOf(answer)).toBeUndefined();
    expect(textOf('Uid:')).toBe('Uid:');
    expect(textOf(undefined)).toBeUndefined();
  });

  it('a seam answer of the wrong shape counts as unreadable', () => {
    for (const answer of [null, undefined, 5, 'unreadable', { real: GATE }, { real: GATE, effective: -1 }, { real: '1', effective: GATE }]) {
      expect(userIdsOf(answer), JSON.stringify(answer)).toBeUndefined();
    }
    expect(userIdsOf({ real: GATE, effective: AGENT })).toEqual({ real: GATE, effective: AGENT });
    for (const answer of [null, 'unreadable', { real: GATE, effective: GATE }, { real: GATE, effective: GATE, supplementary: 'x' }, { real: GATE, effective: 1.5, supplementary: [] }]) {
      expect(groupIdsOf(answer), JSON.stringify(answer)).toBeUndefined();
    }
    expect(groupIdsOf({ real: 1, effective: 2, supplementary: [3, 4] })).toEqual([1, 2, 3, 4]);
    expect(codeOf(null)).toBeUndefined();
    expect(codeOf({ code: 13 })).toBeUndefined();
    expect(codeOf(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe('EACCES');
  });
});

// ─── Startup: B-21A-4, M8, and the statuses that don't refuse ──────────────────

const RULEBOOK = { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'approver', planCaps: {} } as Rulebook;
const DEVELOPER = { issuer: 'static', subject: 'dev', tenant: 'local', userKey: JSON.stringify(['static', 'dev']), role: 'approver' };

function tools(): BuildToolDefinition[] {
  return [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} }, handler: () => 'pong' }] as BuildToolDefinition[];
}

function deploymentKeys(): DeploymentKeysConfig {
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  return { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
}

interface Started {
  readonly assembled: Assembled;
  readonly lines: string[];
  writer(): Promise<Extract<JournalRecord, { kind: 'writer' }>>;
}

/** A stdio deployment over a journal (a sealed rulebook): `assemble`, then `startAssembled`, with this seam. */
async function start(over: { enforce?: EnforceConfig; developerApprover?: boolean; io: EnforceIo }): Promise<Started> {
  const root = scratch();
  const lines: string[] = [];
  const definitions = tools();
  const file = join(root, 'manifest.json');
  writeFileSync(
    file,
    JSON.stringify({
      mcpackManifest: 1, deployment: { id: 'accounts-test', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook: RULEBOOK,
      tools: definitions.map((tool) => manifestToolEntry(tool, 'local')),
    }),
    { mode: 0o600 },
  );
  const config = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } },
    defaultRole: 'agent',
    keys: inMemory(deploymentKeys()),
    manifest: { file, hash: loadManifest(file).hash },
    journal: { dir: join(root, 'journal'), fsyncProbe: 'off' },
    ...(over.enforce === undefined ? {} : { enforce: over.enforce }),
    ...(over.developerApprover === true ? { developerApprover: { principal: DEVELOPER, tokenFile: join(root, 'token') } } : {}),
  } as MCPackConfig;
  const started = await startAssembled(
    assemble(config, {
      ...createBuildBackend(definitions),
      serverInfo: { name: 'accounts-test', version: '1.0.0' },
      enforceIo: over.io,
      journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const },
      evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, log: (line: string) => void lines.push(line) },
    }),
  );
  cleanups.push(async () => {
    started.handle.destroy();
    await started.journal?.close();
  });
  return {
    assembled: started,
    lines,
    async writer() {
      const records = await started.journal!.store()!.readAfter(0, { limit: 1_000 });
      return records.find((r): r is Extract<JournalRecord, { kind: 'writer' }> => r.kind === 'writer')!;
    },
  };
}

async function refusal(over: Parameters<typeof start>[0]): Promise<string> {
  try {
    await start(over);
  } catch (error: unknown) {
    return (error as Error).message;
  }
  throw new Error('the start was not refused');
}

describe('EN-11i: B-21A-4 and M8 at startup: the developer approver and the declaration refuse an enforce start', () => {
  it('B-21A-4: config.enforce, the seam and config.developerApprover: refused, naming developer_approver and nothing else', async () => {
    const message = await refusal({ enforce: enforceFixture(), developerApprover: true, io: HEALTHY_IO });
    expect(message).toBe(
      'MCPack: config.enforce is given, but the separate-OS-user check failed: developer_approver (config.developerApprover is set; the developer approver is a same-user convenience). ' +
        "MCPack doesn't fall back to watch mode: fix these, or remove config.enforce to run in watch mode. See docs/enforce-mode.md.",
    );
  });

  it('B-21A-4: the same configuration without config.enforce starts in watch, and the report says why enforce isn\'t available', async () => {
    const s = await start({ developerApprover: true, io: HEALTHY_IO });
    expect(s.assembled.mode).toBe('watch');
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toContain(`developer_approver fail (${DEVELOPER_APPROVER_DETAIL}); declaration fail (config.enforce isn't given).`);
    // `launcher` fails in watch too: config.enforce isn't given (21A-13a).
    expect(s.assembled.handle.metrics().copy).toMatchObject({ mode: 'watch', enforcement: { checked: true, failed: ['launcher', 'developer_approver', 'declaration'] } });
    expect(await s.writer()).toMatchObject({ mode: 'watch', enforcement: { checked: true, failed: ['launcher', 'developer_approver', 'declaration'] } });
  });

  it('M8: a statement false, a statement absent, or the block not given refuses, naming declaration', async () => {
    const fixture = enforceFixture();
    const variants: EnforceConfig[] = [
      { ...fixture, declaration: { ...fixture.declaration, toolsCannotActAsGateUser: false } } as unknown as EnforceConfig,
      { ...fixture, declaration: { ...fixture.declaration, approvalsFromElsewhere: undefined } } as unknown as EnforceConfig,
      { launcher: fixture.launcher } as unknown as EnforceConfig,
    ];
    for (const enforce of variants) {
      expect(await refusal({ enforce, io: HEALTHY_IO })).toMatch(
        /^MCPack: config\.enforce is given, but the separate-OS-user check failed: declaration \(not every statement of config\.enforce\.declaration is true(?:\)\. |; config\.enforce\.declaration\.noSecretReadableFromDisk isn't true: )/,
      );
    }
  });

  it('enforce refuses on each of the four seam-read checks, naming each in table order', async () => {
    const io = { ...HEALTHY_IO, ...linux({ groupNames: () => 'docker\n', runWsl: () => 'present', userIds: () => ({ real: 0, effective: 0 }) }, { 7: proc('sh', 0, 1) }, 7) };
    const message = await refusal({ enforce: enforceFixture(), io });
    expect(message).toContain(
      'failed: root (the gate runs as root); privileges (the gate\'s user is in group "docker"); ancestor_user (process 7 ("sh"), an ancestor, runs as the gate\'s user 0; ' +
        "start the gate through the launcher, which must exec Node); wsl (this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true). ",
    );
  });

  it('unreadable (ancestor_user under hidepid) and declared (WSL with windowsSideTrusted) don\'t refuse on their own: the declaration covers them', async () => {
    const fixture = enforceFixture();
    const enforce = { ...fixture, declaration: { ...fixture.declaration, windowsSideTrusted: true } } as EnforceConfig;
    const io = { ...HEALTHY_IO, ...linux({ runWsl: () => 'present' }, { 300: 'unreadable' }, 300) };
    const s = await start({ enforce, io });
    expect(s.assembled.mode).toBe('enforce');
    expect(s.lines[0]).toContain('ancestor_user unreadable (config.enforce.declaration covers it);');
    expect(s.lines[0]).toContain('; wsl declared; developer_approver pass; declaration pass.');
    expect(s.assembled.handle.metrics().copy.enforcement).toEqual({ checked: true, failed: [] });
  });
});
