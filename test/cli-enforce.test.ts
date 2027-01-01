/**
 * 21A-15: `mcpack enforce check` (contracts draft §1.8; plan 21A-15 task 1). A dry run of `root`, `privileges`, `owner`,
 * `mode`, `secrets`, `sudo` and `wsl` for one gate user, over the paths the flags give; the other five print `not run here`, a word
 * the gate's report never uses. Exit codes 0, 1, 2 and 4; exit 0 still lists every item that wasn't verified.
 *
 * Every run reads through the internal seam (`McpackCliIo.checkReads`, the same members as the gate's startup check), so
 * none depends on this machine's accounts, groups, policy files or paths; the usage and `--policy-root` refusals run on
 * the real file system, since they never reach a check.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runEnforceCheckCommand } from '../src/enforce/cli.js';
import { CHECK_IDS } from '../src/enforce/check.js';
import { systemGroupNames } from '../src/enforce/checks/account-io.js';
import type { EnforceIo, EnforceUser, EnforceUserRead } from '../src/enforce/io.js';
import { enforcePassLine, watchLine } from '../src/enforce/report.js';
import { MCPACK_EXIT, runMcpackCli, type McpackCliIo } from '../src/journal/tool.js';
import { FIXTURE_USERS, HEALTHY_IO } from './support/enforce.js';

const scratch = mkdtempSync(join(tmpdir(), 'mcpack-enforce-cli-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** `mcpack <argv>` in process, over `reads` (the healthy seam unless given), with no raw control character reaching a stream. */
async function run(argv: readonly string[], reads: EnforceIo = HEALTHY_IO): Promise<Run> {
  let out = '';
  let err = '';
  const io: McpackCliIo = { stdout: { write: (t: string) => (out += t) }, stderr: { write: (t: string) => (err += t) }, checkReads: reads };
  const code = await runMcpackCli(argv, io);
  // eslint-disable-next-line no-control-regex
  expect(out + err).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/);
  return { code, out, err };
}

const lines = (r: Run): string[] => r.out.trimEnd().split('\n');
const line = (r: Run, id: string): string => lines(r).find((l) => l.startsWith(`${id} `)) ?? '';
const CHECK = ['enforce', 'check'];

/** A user that isn't in the fixture, and whom `id` knows by these groups. */
const account = (name: string, uid: number, groups: readonly string[]): EnforceUser => ({
  name,
  uid,
  groups: groups.map((group, index) => ({ gid: uid + index, name: group })),
});

/**
 * The healthy seam as `runner` (a user ID) runs it, over the fixture accounts and these extra ones; each path under
 * `/srv/private` is `owner`'s, every other path root's (mode 0700, and a directory unless it names a file).
 */
function seam(over: Partial<EnforceIo> & { runner?: number; owner?: number; extra?: readonly EnforceUser[]; mode?: (path: string) => number } = {}): EnforceIo {
  const { runner = 1001, extra = [], mode, ...rest } = over;
  const owner = over.owner ?? runner;
  const users = [...FIXTURE_USERS, ...extra];
  const lookup = (user: string): EnforceUserRead => users.find((u) => u.name === user || String(u.uid) === user) ?? 'missing';
  return {
    ...HEALTHY_IO,
    userIds: () => ({ real: runner, effective: runner }),
    processStatus: (pid) => (pid === 'self' ? `Uid:\t${runner}\t${runner}\t${runner}\t${runner}\nGid:\t1001\t1001\t1001\t1001\nCapEff:\t0000000000000000\nCapPrm:\t0000000000000000\nCapAmb:\t0000000000000000\n` : 'vanished'),
    pathFacts: { platform: 'linux', wsl: false, uid: runner },
    lstat: (path) => ({
      type: /\.(js|mjs|cjs|json)$/.test(path) ? 'file' : 'directory',
      uid: path.startsWith('/srv/private/') ? owner : 0,
      mode: (/\.(js|mjs|cjs|json)$/.test(path) ? 0o100000 : 0o040000) | (mode?.(path) ?? 0o700),
    }),
    lookupUser: lookup,
    ...rest,
  };
}

describe('EC-1: what it prints, and the exit code of a clean run', () => {
  it('a healthy machine: all twelve checks on their own lines (six `not run here`: no key file is named), the closing line, exit 0', async () => {
    const r = await run(CHECK, seam());
    expect(r.code).toBe(MCPACK_EXIT.ok);
    expect(r.err).toBe('');
    expect(lines(r).slice(0, -1).map((l) => l.split(' ')[0])).toEqual([...CHECK_IDS]);
    expect(line(r, 'root')).toBe('root pass');
    expect(line(r, 'privileges')).toBe('privileges pass');
    expect(line(r, 'owner')).toMatch(/^owner pass \(\d+ paths?\)$/);
    expect(line(r, 'mode')).toBe('mode pass');
    expect(line(r, 'sudo')).toBe('sudo pass');
    expect(line(r, 'wsl')).toBe('wsl pass');
    expect(line(r, 'secrets')).toBe('secrets not run here: it judges key and credential files, and neither --keys nor --secret names one');
    for (const id of ['ancestor_user', 'launcher', 'upstream', 'developer_approver', 'declaration']) {
      expect(line(r, id)).toMatch(new RegExp(`^${id} not run here: `));
    }
    expect(lines(r).at(-1)).toBe(
      'enforce check: none of the 6 checks it ran failed; this is a dry run of 6 of 12 checks, not a verification of the deployment.',
    );
  });

  it('exit 0 still lists an unreadable and a declared item, each on its own line (T-21A-15-02)', async () => {
    const unreadable = await run(CHECK, seam({ readTextFile: (path) => (path === '/etc/sudoers' ? 'unreadable' : 'missing') }));
    expect(unreadable.code).toBe(MCPACK_EXIT.ok);
    expect(line(unreadable, 'sudo')).toBe("sudo unreadable: /etc/sudoers can't be read");
    const declared = await run(CHECK, seam({ readTextFile: (path) => (path === '/etc/sudoers' ? { text: '%mcpack-admins ALL=(ALL:ALL) ALL\n' } : 'missing') }));
    expect(declared.code).toBe(MCPACK_EXIT.ok);
    expect(line(declared, 'sudo')).toBe("sudo declared: /etc/sudoers:1 grants an administrator's right");
    for (const r of [unreadable, declared]) expect(lines(r)).toHaveLength(13);
  });

  it('`not run here` is this command\'s word: the gate\'s report never prints it, whatever the results', () => {
    const results = CHECK_IDS.map((id) => ({ id, status: 'pass' as const, detail: '' }));
    expect(enforcePassLine(results, 'none')).not.toMatch(/not run here/);
    expect(watchLine(results, 'none')).not.toMatch(/not run here/);
  });
});

describe('EC-2: which user it judges (C21A-R2-7)', () => {
  it('without --gate-user it judges the user running it: root fails `root`, exit 1', async () => {
    const r = await run(CHECK, seam({ runner: 0 }));
    expect(r.code).toBe(MCPACK_EXIT.refused);
    expect(line(r, 'root')).toBe('root fail (the gate runs as root)');
    expect(lines(r).at(-1)).toMatch(/^enforce check: failed: root/);
  });

  it('--gate-user run as root judges that user: its ID, its groups through `id -Gn <user>`, no change from who runs it', async () => {
    const asked: (string | undefined)[] = [];
    const r = await run([...CHECK, '--gate-user', 'mcpack-gate'], seam({ runner: 0, groupNames: (user) => (asked.push(user), 'mcpack-gate') }));
    expect(r.code).toBe(MCPACK_EXIT.ok);
    expect(asked).toEqual(['mcpack-gate']);
    expect(line(r, 'root')).toBe('root pass');
    expect(line(r, 'privileges')).toBe('privileges pass');
    expect(lines(r)).toContain('privileges capability sets: not run here (they belong to a process, not an account)');
    expect(lines(r)).toHaveLength(14);
  });

  it('--gate-user by ID, as root: the same account, and `owner` and `mode` judged against its ID', async () => {
    const r = await run([...CHECK, '--gate-user', '1990', '--path', '/srv/private/state'], seam({ runner: 0, owner: 1990, groupNames: () => 'mcpack-gate\n' }));
    expect(r.code).toBe(MCPACK_EXIT.ok);
    expect(line(r, 'owner')).toMatch(/^owner pass \(/);
    // A path another account owns fails for this one, though the user running the command owns it.
    const other = await run([...CHECK, '--gate-user', 'mcpack-agent', '--path', '/srv/private/state'], seam({ runner: 0, owner: 1990, groupNames: () => 'mcpack-agent\n' }));
    expect(other.code).toBe(MCPACK_EXIT.refused);
    expect(line(other, 'owner')).toMatch(/^owner fail \(/);
  });

  it('--gate-user not run as root: the same judgement (the account\'s groups need no privilege)', async () => {
    const r = await run([...CHECK, '--gate-user', 'mcpack-gate'], seam({ runner: 1000, groupNames: () => 'mcpack-gate\n' }));
    expect(r.code).toBe(MCPACK_EXIT.ok);
    expect(line(r, 'privileges')).toBe('privileges pass');
  });

  it('an account in an administrator\'s or a runtime\'s group, or with ID 0, fails', async () => {
    const extra = [account('ops-gate', 3000, ['ops-gate', 'docker']), account('wheel-gate', 3100, ['wheel-gate'])];
    const docker = await run([...CHECK, '--gate-user', 'ops-gate'], seam({ extra, groupNames: () => 'ops-gate docker\n' }));
    expect(docker.code).toBe(MCPACK_EXIT.refused);
    expect(line(docker, 'privileges')).toBe('privileges fail (the gate\'s user is in group "docker")');
    // The group's numeric ID 0 counts, whatever its name.
    const zero = await run([...CHECK, '--gate-user', 'wheel-gate'], seam({ extra: [{ name: 'wheel-gate', uid: 3100, groups: [{ gid: 3100 }, { gid: 0 }] }], groupNames: () => 'wheel-gate 0\n' }));
    expect(line(zero, 'privileges')).toMatch(/^privileges fail \(the gate's user is in group "0"\)/);
    const root = await run([...CHECK, '--gate-user', 'root'], seam({ groupNames: () => 'root\n' }));
    expect(line(root, 'root')).toBe('root fail (the gate runs as root)');
    expect(root.code).toBe(MCPACK_EXIT.refused);
  });

  it('a group list `id` can\'t give fails `privileges`; no such account is a usage error (2); a lookup that fails is an I/O error (4)', async () => {
    const blind = await run([...CHECK, '--gate-user', 'mcpack-gate'], seam({ groupNames: () => 'unreadable' }));
    expect(blind.code).toBe(MCPACK_EXIT.refused);
    expect(line(blind, 'privileges')).toBe("privileges fail (the gate's groups can't be read)");
    const none = await run([...CHECK, '--gate-user', 'nobody-here']);
    expect([none.code, none.err]).toEqual([MCPACK_EXIT.usage, 'mcpack: --gate-user names no account\n']);
    const broken = await run([...CHECK, '--gate-user', 'mcpack-gate'], seam({ lookupUser: () => 'unreadable' }));
    expect([broken.code, broken.err]).toEqual([MCPACK_EXIT.io, "mcpack: --gate-user's account can't be looked up (/usr/bin/id failed)\n"]);
  });

  it('`sudo` judges the grants that let another user run as the --gate-user, not as the runner', async () => {
    const sudoers = { text: 'mcpack-agent ALL=(mcpack-gate) NOPASSWD: ALL\n' };
    const reads = seam({ runner: 0, groupNames: () => 'mcpack-gate\n', readTextFile: (path) => (path === '/etc/sudoers' ? sudoers : 'missing') });
    const named = await run([...CHECK, '--gate-user', 'mcpack-gate'], reads);
    expect(named.code).toBe(MCPACK_EXIT.refused);
    expect(line(named, 'sudo')).toMatch(/^sudo fail \(/);
    const elsewhere = await run([...CHECK, '--gate-user', 'mcpack-agent'], { ...reads, groupNames: () => 'mcpack-agent\n' });
    expect(line(elsewhere, 'sudo')).toBe('sudo pass');
  });
});

describe('EC-3: --policy-root re-roots every policy read', () => {
  it('sudoers, doas.conf, nsswitch.conf and sudo.conf are read under <dir>/etc/, and nothing under /etc/', async () => {
    const root = join(scratch, 'staged');
    mkdirSync(join(root, 'etc'), { recursive: true });
    const read: string[] = [];
    const r = await run([...CHECK, '--policy-root', root], seam({ readTextFile: (path) => (read.push(path), 'missing'), listDirectory: (path) => (read.push(path), 'missing') }));
    expect(r.code).toBe(MCPACK_EXIT.ok);
    expect(read).toEqual(expect.arrayContaining([join(root, 'etc/sudoers'), join(root, 'etc/doas.conf'), join(root, 'etc/nsswitch.conf'), join(root, 'etc/sudo.conf')]));
    expect(read.filter((path) => !path.startsWith(`${root}/etc/`))).toEqual([]);
  });

  it('a relative directory is resolved, and a staged policy that grants the gate\'s user away fails', async () => {
    const root = join(scratch, 'staged-grant');
    mkdirSync(join(root, 'etc'), { recursive: true });
    const reads = seam({
      readTextFile: (path) => (path === join(root, 'etc/sudoers') ? { text: 'mcpack-agent ALL=(mcpack-gate) NOPASSWD: ALL\n' } : 'missing'),
    });
    const absolute = await run([...CHECK, '--gate-user', 'mcpack-gate', '--policy-root', root], reads);
    expect(absolute.code).toBe(MCPACK_EXIT.refused);
    expect(line(absolute, 'sudo')).toMatch(/^sudo fail/);
    const relative = await run([...CHECK, '--gate-user', 'mcpack-gate', '--policy-root', join(root, 'etc', '..')], reads);
    expect(line(relative, 'sudo')).toMatch(/^sudo fail/);
  });

  it('a missing directory, or a file, is a usage error (2)', async () => {
    const file = join(scratch, 'a-file');
    writeFileSync(file, '');
    for (const target of [join(scratch, 'nowhere'), file, join(file, 'below')]) {
      const r = await run([...CHECK, '--policy-root', target]);
      expect([r.code, r.err]).toEqual([MCPACK_EXIT.usage, 'mcpack: --policy-root must name an existing directory\n']);
    }
  });

  it('a permission refusal is exit 1, any other I/O error exit 4', async () => {
    if (process.getuid?.() !== 0) {
      const closed = join(scratch, 'closed');
      mkdirSync(join(closed, 'inner'), { recursive: true });
      chmodSync(closed, 0o000);
      try {
        const r = await run([...CHECK, '--policy-root', join(closed, 'inner')]);
        expect([r.code, r.err]).toEqual([MCPACK_EXIT.refused, `mcpack: --policy-root ${join(closed, 'inner')} can't be examined: permission refused\n`]);
      } finally {
        chmodSync(closed, 0o700);
      }
    }
    const loop = join(scratch, 'loop');
    symlinkSync(loop, loop);
    const r = await run([...CHECK, '--policy-root', loop]);
    expect([r.code, r.err]).toEqual([MCPACK_EXIT.io, `mcpack: --policy-root ${loop} can't be examined (ELOOP)\n`]);
  });
});

describe('EC-4: the paths the flags give (§1.8): trusted ones root\'s, private ones the user\'s', () => {
  const PRIVATE = ['--journal', '/srv/private/journal', '--keys', '/srv/private/keys.json', '--manifest', '/srv/private/manifest.json', '--path', '/srv/private/state'];

  it('a clean set over every flag: the private paths this user\'s, the trusted root\'s', async () => {
    // The key file's directory is judged as private, so it is this user's too.
    const base = seam();
    const reads: EnforceIo = { ...base, lstat: (p) => (p === '/srv/private' ? { type: 'directory', uid: 1001, mode: 0o40700 } : base.lstat!(p)) };
    const r = await run(
      [...CHECK, ...PRIVATE, '--wrapper', '/opt/mcpack/launch', '--service-file', '/etc/systemd/system/mcpack.service', '--script', '/opt/mcpack/server.js', '--upstream-code', '/opt/upstream', '--path', '/srv/private/more'],
      reads,
    );
    expect(r.code).toBe(MCPACK_EXIT.ok);
    expect(line(r, 'owner')).toMatch(/^owner pass \(\d+ paths\)$/);
  });

  it.each([
    ['--wrapper', '/opt/mcpack/launch'],
    ['--service-file', '/etc/systemd/system/mcpack.service'],
    ['--script', '/opt/mcpack/server.js'],
    ['--upstream-code', '/opt/upstream'],
  ])('%s owned by a user other than root: exit 1, `owner` names the path', async (flag, path) => {
    const reads = seam();
    const lstat = reads.lstat!;
    const r = await run([...CHECK, flag, path], {
      ...reads,
      // A script's directory is walked as a code tree: its entry is the file.
      readdir: (p) => (p === '/opt/mcpack' && flag === '--script' ? ['server.js'] : []),
      lstat: (p) => (p === path ? ({ ...(lstat(p) as object), uid: 1500 } as ReturnType<NonNullable<EnforceIo['lstat']>>) : lstat(p)),
    });
    expect(r.code).toBe(MCPACK_EXIT.refused);
    expect(line(r, 'owner')).toBe(`owner fail (${path} belongs to user 1500, not root)`);
  });

  it('the --script\'s code tree and each --upstream-code root are in the trusted set: a group-writable file beneath fails `mode`', async () => {
    const reads = seam();
    const lstat = reads.lstat!;
    const tree: EnforceIo = {
      ...reads,
      readdir: (path) => (path === '/opt/code' ? ['lib.js'] : path === '/opt/up' ? ['up.js'] : []),
      lstat: (p) => (p.endsWith('lib.js') || p.endsWith('up.js') ? ({ type: 'file', uid: 0, mode: 0o100664 } as never) : lstat(p)),
    };
    const script = await run([...CHECK, '--script', '/opt/code/main.js'], tree);
    expect(script.code).toBe(MCPACK_EXIT.refused);
    expect(line(script, 'mode')).toMatch(/^mode fail \(\/opt\/code\/lib\.js/);
    const upstream = await run([...CHECK, '--upstream-code', '/opt/up'], tree);
    expect(upstream.code).toBe(MCPACK_EXIT.refused);
    expect(line(upstream, 'mode')).toMatch(/^mode fail \(\/opt\/up\/up\.js/);
    // The same files, given as no flag: nothing in the sets names them.
    expect((await run(CHECK, tree)).code).toBe(MCPACK_EXIT.ok);
  });

  it.each([
    ['--path', '/srv/private/state'],
    ['--journal', '/srv/private/journal'],
    ['--manifest', '/srv/private/manifest.json'],
  ])('%s owned by another user fails `owner` (exit 1, naming `owner`); under --gate-user it is judged against that account', async (flag, path) => {
    const wrong = await run([...CHECK, flag, path], seam({ runner: 1001, owner: 1500 }));
    expect(wrong.code).toBe(MCPACK_EXIT.refused);
    expect(line(wrong, 'owner')).toMatch(new RegExp(`^owner fail \\(.*${path.replace(/\./g, '\\.')}`));
    const named = await run([...CHECK, flag, path, '--gate-user', 'mcpack-gate'], seam({ runner: 0, owner: 1990, groupNames: () => 'mcpack-gate\n' }));
    expect(named.code).toBe(MCPACK_EXIT.ok);
  });

  it('a private path with group or other access fails `mode`; a wrapper another can write fails `mode` too', async () => {
    const open = await run([...CHECK, '--path', '/srv/private/state'], seam({ mode: (p) => (p === '/srv/private/state' ? 0o770 : 0o700) }));
    expect(open.code).toBe(MCPACK_EXIT.refused);
    expect(line(open, 'mode')).toMatch(/^mode fail \(/);
    const wrapper = await run([...CHECK, '--wrapper', '/opt/mcpack/launch'], seam({ mode: (p) => (p === '/opt/mcpack/launch' ? 0o777 : 0o700) }));
    expect(wrapper.code).toBe(MCPACK_EXIT.refused);
    expect(line(wrapper, 'mode')).toMatch(/^mode fail \(/);
  });

  it('--ca once for each remote server: each file is judged and named on its own, and a file named twice is judged once', async () => {
    const base = seam();
    const pem = (p: string): boolean => p.endsWith('.pem');
    const with1500 = (...bad: readonly string[]): EnforceIo => ({
      ...base,
      lstat: (p) => (pem(p) ? { type: 'file', uid: bad.includes(p) ? 1500 : 0, mode: 0o100644 } : base.lstat!(p)),
    });
    const flags = ['--ca', '/etc/mcpack/a.pem', '--ca', '/etc/mcpack/b.pem'];
    expect((await run([...CHECK, ...flags], with1500())).code).toBe(MCPACK_EXIT.ok);
    for (const bad of ['/etc/mcpack/a.pem', '/etc/mcpack/b.pem']) {
      const r = await run([...CHECK, ...flags], with1500(bad));
      expect(r.code).toBe(MCPACK_EXIT.refused);
      expect(line(r, 'owner')).toBe(`owner fail (${bad} belongs to user 1500, not root)`);
    }
    const once = await run([...CHECK, '--ca', '/etc/mcpack/a.pem'], with1500());
    const twice = await run([...CHECK, '--ca', '/etc/mcpack/a.pem', '--ca', '/etc/mcpack/./a.pem'], with1500());
    expect(line(twice, 'owner')).toBe(line(once, 'owner'));
    expect(line(twice, 'owner')).toMatch(/^owner pass \(\d+ paths\)$/);
    // Behind a link a `..` leads elsewhere: the file the gate would open is judged.
    const far: Readonly<Record<string, object>> = { '/etc/mcpack/cur': { type: 'symlink', uid: 0, mode: 0o120777 }, '/far/a.pem': { type: 'file', uid: 1500, mode: 0o100644 } };
    const io = with1500();
    const linked = await run([...CHECK, '--ca', '/etc/mcpack/cur/../a.pem'], { ...io, lstat: (p) => (far[p] as never) ?? io.lstat!(p), readlink: () => '/far/in' });
    expect(line(linked, 'owner')).toBe('owner fail (/far/a.pem belongs to user 1500, not root)');
    // `/.` behind a file, like a slash, keeps the gate from opening it: neither is folded away.
    const slash = await run([...CHECK, '--ca', '/etc/mcpack/a.pem/'], with1500());
    for (const end of ['/.', '/./']) {
      const dot = await run([...CHECK, '--ca', `/etc/mcpack/a.pem${end}`], with1500());
      expect([dot.code, line(dot, 'owner')], end).toEqual([MCPACK_EXIT.refused, line(slash, 'owner').replace('a.pem/', end === '/.' ? 'a.pem/.' : 'a.pem/')]);
    }
    expect(line(slash, 'owner')).toBe("owner fail (/etc/mcpack/a.pem/ can't be examined (not a regular file))");
    // `manifest pins` takes one.
    const pins = await run(['manifest', 'pins', '--upstream', 'x', '--url', 'https://example.test/mcp', '--ca', '/a.pem', '--ca', '/b.pem'], seam());
    expect(pins.code).toBe(MCPACK_EXIT.usage);
    expect(pins.err).toContain('--ca is given more than once');
  });

  it('a --keys file that is a link fails `owner`, as a --secret one does: the gate would refuse to read it', async () => {
    const base = seam();
    const link = '/srv/private/link';
    const io: EnforceIo = {
      ...base,
      lstat: (p) => (p === '/srv/private' ? { type: 'directory', uid: 1001, mode: 0o040700 } : p === link ? { type: 'symlink', uid: 1001, mode: 0o120777 } : p === '/srv/private/keys.json' ? { type: 'file', uid: 1001, mode: 0o100600 } : base.lstat!(p)),
      readlink: () => 'keys.json',
    };
    for (const flag of ['--keys', '--secret']) {
      const r = await run([...CHECK, flag, link], io);
      expect([r.code, line(r, 'owner')], flag).toEqual([MCPACK_EXIT.refused, `owner fail (${link} is a symbolic link)`]);
    }
  });

  describe('--secret, once for each credential file: private, and in memory', () => {
    const [A, B] = ['/dev/shm/k/a', '/dev/shm/k/b'];
    /** `/dev/shm` as root's sticky directory in memory with this user's directory in it, and `/srv/private` on a disk. */
    const shm = (over: Partial<EnforceIo> = {}): EnforceIo => {
      const base = seam();
      return {
        ...base,
        lstat: (p) =>
          p === '/dev/shm' ? { type: 'directory', uid: 0, mode: 0o41777 }
          : p === '/dev/shm/k' || p === '/srv/private' ? { type: 'directory', uid: 1001, mode: 0o40700 }
          : p.startsWith('/dev/shm/k/') ? { type: 'file', uid: 1001, mode: 0o100600 }
          : base.lstat!(p),
        fileSystem: (at) => (String(at).startsWith('/dev/shm') ? 0x01021994 : 0xef53),
        ...over,
      };
    };
    const onDisk = (path: string): string => `the secret file ${path} is on a disk in plain text: keep it only in memory`;

    it('in memory under /dev/shm: owner and mode pass and secrets is declared, for another account too; the same file as --path fails', async () => {
      const r = await run([...CHECK, '--secret', A, '--secret', B], shm());
      expect(r.code).toBe(MCPACK_EXIT.ok);
      expect([line(r, 'mode'), line(r, 'secrets').slice(0, 17)]).toEqual(['mode pass', 'secrets declared:']);
      expect(line(r, 'owner')).toMatch(/^owner pass \(\d+ paths\)$/);
      expect(lines(r).at(-1)).toContain('none of the 7 checks it ran failed');
      const path = await run([...CHECK, '--secret', A, '--path', A], shm());
      expect([path.code, line(path, 'mode')]).toEqual([MCPACK_EXIT.refused, 'mode fail (/dev/shm is writable by group or others)']);
      const other = await run([...CHECK, '--gate-user', 'mcpack-gate', '--secret', A], shm({ groupNames: () => 'mcpack-gate\n' }));
      expect(line(other, 'owner')).toBe('owner fail (/dev/shm/k belongs to user 1001, not user 1990)');
    });

    it('each file is judged: on a disk, or missing, it fails `secrets`; several findings are counted, and a file named twice is one', async () => {
      const disk = ['/srv/private/a', '/srv/private/b'] as const;
      const one = await run([...CHECK, '--secret', A, '--secret', disk[0]], shm());
      expect([one.code, line(one, 'secrets'), line(one, 'mode')]).toEqual([MCPACK_EXIT.refused, `secrets fail (${onDisk(disk[0])})`, 'mode pass']);
      const two = await run([...CHECK, '--secret', disk[0], '--secret', disk[1]], shm());
      expect(line(two, 'secrets')).toBe(`secrets fail (${onDisk(disk[0])} (and 1 more))`);
      const twice = await run([...CHECK, '--secret', disk[0], '--secret', '/srv//private/././a'], shm());
      expect([line(twice, 'secrets'), line(twice, 'owner')]).toEqual([line(one, 'secrets'), line(await run([...CHECK, '--secret', disk[0]], shm()), 'owner')]);
      const gone = await run([...CHECK, '--secret', A], shm({ fileSystem: () => ({ error: 'ENOENT' }) }));
      expect(line(gone, 'secrets')).toBe(`secrets fail (${A} isn't there: a file in memory is gone after a restart, so put it back first)`);
    });

    it('a path is judged as given: a `..` behind a link, and a slash behind a file, aren\'t folded away', async () => {
      const asked: (string | number)[] = [];
      const reads = shm({ fileSystem: (at) => (asked.push(at), 0x01021994) });
      await run([...CHECK, '--secret', '/dev/shm/l/../k/a', '--secret', '/dev/shm/k/a/'], reads);
      expect(asked).toEqual(expect.arrayContaining(['/dev/shm/l/../k/a', '/dev/shm/k/a/']));
    });
  });

  it('a journal directory that doesn\'t exist yet is judged by its parent, as at the first start', async () => {
    const reads = seam();
    const missing: EnforceIo = { ...reads, lstat: (p) => (p === '/srv/private/journal' ? { error: 'ENOENT' } : reads.lstat!(p)) };
    const r = await run([...CHECK, '--journal', '/srv/private/journal'], missing);
    expect(r.code).toBe(MCPACK_EXIT.ok);
  });

  it('an unreadable path (an `lstat` refused) fails `owner`, exit 1', async () => {
    const reads = seam();
    const r = await run([...CHECK, '--path', '/srv/private/state'], { ...reads, lstat: (p) => (p === '/srv/private/state' ? { error: 'EACCES' } : reads.lstat!(p)) });
    expect(r.code).toBe(MCPACK_EXIT.refused);
    expect(line(r, 'owner')).toMatch(/^owner fail \(/);
  });

  it('on WSL, with no declaration to give, `wsl` fails: exit 1', async () => {
    const r = await run(CHECK, seam({ runWsl: () => 'present' }));
    expect(r.code).toBe(MCPACK_EXIT.refused);
    expect(line(r, 'wsl')).toMatch(/^wsl fail \(this is WSL/);
  });
});

describe('EC-5: --json', () => {
  it('prints { checks: [{ id, status, detail }] } for all twelve, ASCII, with `not run here` for the six it doesn\'t run', async () => {
    const r = await run([...CHECK, '--json'], seam({ readTextFile: (path) => (path === '/etc/sudoers' ? 'unreadable' : 'missing') }));
    expect(r.code).toBe(MCPACK_EXIT.ok);
    const json = JSON.parse(r.out) as { checks: { id: string; status: string; detail: string }[] };
    expect(Object.keys(json)).toEqual(['checks']);
    expect(json.checks.map((c) => c.id)).toEqual([...CHECK_IDS]);
    expect(json.checks.every((c) => Object.keys(c).join() === 'id,status,detail')).toBe(true);
    expect(json.checks.find((c) => c.id === 'root')).toEqual({ id: 'root', status: 'pass', detail: '' });
    expect(json.checks.find((c) => c.id === 'sudo')).toEqual({ id: 'sudo', status: 'unreadable', detail: "/etc/sudoers can't be read" });
    expect(json.checks.filter((c) => c.status === 'not run here').map((c) => c.id)).toEqual(['ancestor_user', 'secrets', 'launcher', 'upstream', 'developer_approver', 'declaration']);
    // eslint-disable-next-line no-control-regex
    expect(/^[ -~\n]*$/.test(r.out)).toBe(true);
  });

  it('a failure in --json: the detail, and exit 1; with --gate-user the capability sets are named in `privileges`', async () => {
    const failed = JSON.parse((await run([...CHECK, '--json'], seam({ runner: 0 }))).out) as { checks: { id: string; status: string; detail: string }[] };
    expect(failed.checks[0]).toEqual({ id: 'root', status: 'fail', detail: 'the gate runs as root' });
    const named = JSON.parse((await run([...CHECK, '--json', '--gate-user', 'mcpack-gate'], seam({ groupNames: () => 'mcpack-gate\n' }))).out) as { checks: { id: string; detail: string }[] };
    expect(named.checks.find((c) => c.id === 'privileges')!.detail).toMatch(/^capability sets: not run here/);
  });

  it('a display-hostile path is escaped in the text and the JSON', async () => {
    const reads = seam();
    const bad = '/srv/private/a\u202Eb';
    const r = await run([...CHECK, '--path', bad], { ...reads, lstat: (p) => (p === bad ? { error: 'EACCES' } : reads.lstat!(p)) });
    expect(r.out).toContain('\\u{202e}');
    const json = await run([...CHECK, '--path', bad, '--json'], { ...reads, lstat: (p) => (p === bad ? { error: 'EACCES' } : reads.lstat!(p)) });
    expect(json.out).toContain('a\\\\u{202e}b');
  });
});

describe('EC-6: usage errors (2) refuse before anything is read', () => {
  const never: EnforceIo = new Proxy({}, { get: () => { throw new Error('read before the arguments were right'); } }) as EnforceIo;
  const cases: readonly (readonly [string[], string])[] = [
    [['--bogus'], 'Unknown option'],
    [['--wrapper', 'launch'], '--wrapper must be an absolute path'],
    [['--script', 'a.js'], '--script must be an absolute path'],
    [['--service-file', 'a'], '--service-file must be an absolute path'],
    [['--journal', 'j'], '--journal must be an absolute path'],
    [['--manifest', 'm'], '--manifest must be an absolute path'],
    [['--path', '/ok', '--path', 'rel'], '--path must be an absolute path'],
    [['--upstream-code', 'rel'], '--upstream-code must be an absolute path'],
    [['--wrapper', `/${'a'.repeat(4_100)}`], '--wrapper must be at most 4096 bytes and hold no NUL character'],
    [['--wrapper', '/a', '--wrapper', '/b'], '--wrapper is given more than once'],
    [['--gate-user', ''], '--gate-user must not be empty'],
    [['--path'], 'Option \'--path <value>\' argument missing'],
    [['--from', '/x'], '--from does not apply to enforce check'],
    [['--yes'], '--yes does not apply to enforce check'],
    [['somewhere'], 'enforce check takes no operand'],
    [['--', 'x'], 'enforce check takes no operand'],
    [[...Array.from({ length: 65 }, (_, i) => ['--path', `/p${i}`]).flat()], '--path is given at most 64 times'],
    [[...Array.from({ length: 65 }, (_, i) => ['--upstream-code', `/p${i}`]).flat()], '--upstream-code is given at most 64 times'],
    [[...Array.from({ length: 65 }, (_, i) => ['--ca', `/p${i}`]).flat()], '--ca is given at most 64 times'],
    [['--ca', '/a', '--ca', 'rel'], '--ca must be an absolute path'],
    [[...Array.from({ length: 65 }, (_, i) => ['--secret', `/p${i}`]).flat()], '--secret is given at most 64 times'],
    [['--secret', '/a', '--secret', 'rel'], '--secret must be an absolute path'],
  ];
  it.each(cases)('enforce check %j: %s', async (flags, message) => {
    const r = await run([...CHECK, ...flags], never);
    expect(r.code).toBe(MCPACK_EXIT.usage);
    expect(r.err).toContain(message);
    expect(r.out).toBe('');
  });

  it('the NUL a flag can\'t carry on a command line is refused by the command too (an embedder\'s arguments)', () => {
    expect(runEnforceCheckCommand({ gateUser: 'a\0b' }, never)).toMatchObject({ kind: 'refused', code: 2, message: '--gate-user must hold no NUL character' });
    expect(runEnforceCheckCommand({ path: ['/a\0b'] }, never)).toMatchObject({ kind: 'refused', code: 2 });
  });

  it('--help names the command and every flag, and the other commands still parse', async () => {
    const help = await run(['--help']);
    expect(help.out).toMatch(/enforce check \[--gate-user <name\|uid>\] \[--policy-root <dir>\]/);
    for (const flag of ['--gate-user', '--policy-root', '--journal', '--keys', '--manifest', '--wrapper', '--service-file', '--script', '--upstream-code', '--path', '--secret']) {
      expect(help.out).toContain(flag);
    }
    expect((await run(['enforce'])).err).toBe('mcpack: enforce needs a command: check (see mcpack --help)\n');
    expect((await run(['enforce', 'run'])).err).toBe("mcpack: unknown command \"enforce run\"; enforce's commands are check (see mcpack --help)\n");
    expect((await run(['manifest', 'pins', '--upstream', 'a', 'extra'])).err).toContain("manifest pins takes no operand: the upstream's command");
  });
});

describe('EC-7a: the real `id` (no seam): an account is looked up, and its group names read, as `id` answers', () => {
  it('--gate-user root on this machine: found, judged (root fails), exit 1; an account that doesn\'t exist is exit 2', () => {
    const root = runEnforceCheckCommand({ gateUser: 'root' });
    expect(root).toMatchObject({ kind: 'ran', code: 1 });
    expect((root as { lines: readonly string[] }).lines[0]).toBe('root fail (the gate runs as root)');
    expect(runEnforceCheckCommand({ gateUser: 'mcpack-no-such-account-xyz' })).toMatchObject({ kind: 'refused', code: 2 });
    expect(systemGroupNames(undefined, 'root')).not.toBe('unreadable');
    expect(systemGroupNames(undefined, 'mcpack-no-such-account-xyz')).toBe('unreadable');
  });
});

describe('EC-7: the real system (no seam): it decides, prints twelve lines, and exits 0 or 1', () => {
  it('whatever this machine is, the exit code follows the failed line, and the output is well formed', async () => {
    let out = '';
    const code = await runMcpackCli(CHECK, { stdout: { write: (t: string) => (out += t) }, stderr: { write: () => true } });
    const all = out.trimEnd().split('\n');
    expect(all).toHaveLength(13);
    expect([...CHECK_IDS].every((id, index) => all[index]!.startsWith(`${id} `))).toBe(true);
    expect(code).toBe(all.at(-1)!.startsWith('enforce check: failed: ') ? MCPACK_EXIT.refused : MCPACK_EXIT.ok);
  });
});
