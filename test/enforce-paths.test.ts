/**
 * The `owner` and `mode` checks and the sets of paths they judge (21A-12a; contracts draft §1.4: the `owner` and
 * `mode` rows, "The private set", "The trusted set", "Each path"; §1.6's details; T-J5). Every read goes through the
 * seam (§1.10): a fixture tree of fake `lstat` results, never the real system's ownership. The real readers are
 * covered at the end on a temporary directory, without judging who owns it.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import { snapshotConfig } from '../src/backend.js';
import { CHECK_IDS, runEnforceCheck } from '../src/enforce/check.js';
import type { EnforceCheckInput, EnforceCheckResult } from '../src/enforce/check.js';
import { modeDetail } from '../src/enforce/checks/mode.js';
import { ownerDetail } from '../src/enforce/checks/owner.js';
import { readEnforceConfig } from '../src/enforce/config.js';
import type { EnforceIo } from '../src/enforce/io.js';
import { judgeAcl, parseLsAcls, queryMacAcls, READ_CLASS_RIGHTS, systemLs, WRITE_CLASS_RIGHTS } from '../src/enforce/acl-macos.js';
import { detectWsl, gatePathSets, PATH_CONTRIBUTORS, pathFactsOf, pathVerdicts, scriptOf } from '../src/enforce/paths.js';
import type { PathContext, PathFacts, WslReads } from '../src/enforce/paths.js';
import { enforcePassLine } from '../src/enforce/report.js';
import { judgeSocketDirectory } from '../src/enforce/socket.js';
import {
  CODE_TREE_ENTRY_LIMIT,
  judgePaths,
  MAX_LINK_HOPS,
  mountOf,
  octal,
  parseMountinfo,
  pathIo,
  systemLstat,
  systemMountinfo,
  systemReaddir,
  systemReadlink,
  systemText,
} from '../src/enforce/walk.js';
import type { AclAnswer, AclQuery, PathError, PathIo, PathSets, PathStat, PathType } from '../src/enforce/walk.js';
import { fileEvidenceSink } from '../src/evidence/file-sink.js';
import { JOURNAL_SUBDIRS, prepareJournalDir } from '../src/journal/dir.js';
import { createFileOps } from '../src/journal/fileops.js';
import { FS_MAGIC } from '../src/journal/fs-check.js';
import { fileKeyProvider, isLinkRefusal, ownFinding, readCheckedFile } from '../src/keys/file-provider.js';
import { assemble } from '../src/serve.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig } from '../src/types.js';
import { HEALTHY_IO, enforceFixture } from './support/enforce.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// ─── A fixture file system ─────────────────────────────────────────────────────

const TYPE_BITS: Readonly<Record<PathType, number>> = {
  file: 0o100000,
  directory: 0o040000,
  symlink: 0o120000,
  socket: 0o140000,
  fifo: 0o010000,
  block: 0o060000,
  character: 0o020000,
  unknown: 0,
};

interface FakeNode {
  readonly type: PathType;
  readonly uid: number;
  readonly mode: number;
  readonly target?: string;
  readonly ino: string;
  readonly dev: string;
}

/** Paths to fake `lstat` results, links to their targets; anything missing is `ENOENT`. */
class FakeFs {
  readonly nodes = new Map<string, FakeNode>();
  readonly lstatErrors = new Map<string, string>();
  readonly readdirErrors = new Map<string, string>();
  readonly readlinkErrors = new Map<string, string>();
  /** Extra names a listing returns (entries that vanish before their `lstat`, or invalid names). */
  readonly extraNames = new Map<string, string[]>();
  /** Directories whose listing is generated: `count` files named `f<n>`, root's, mode 0644. */
  readonly generated = new Map<string, number>();
  readonly acls = new Map<string, AclAnswer>();
  mountinfo: string | PathError = MOUNTS_EXT4;
  readonly calls = { lstat: 0, readdir: 0, readlink: 0, macAcls: 0, mountinfo: 0 };
  readonly aclQueries: AclQuery[] = [];
  private nextIno = 2;

  constructor() {
    this.nodes.set('/', { type: 'directory', uid: 0, mode: TYPE_BITS.directory | 0o755, ino: '1', dev: '1' });
  }

  private put(path: string, type: PathType, uid: number, perm: number, target?: string): this {
    for (let at = posix.dirname(path); !this.nodes.has(at); at = posix.dirname(at)) this.put(at, 'directory', 0, 0o755);
    this.nodes.set(path, { type, uid, mode: TYPE_BITS[type] | perm, ino: String(this.nextIno++), dev: '1', ...(target === undefined ? {} : { target }) });
    return this;
  }

  dir(path: string, uid = 0, perm = 0o755): this {
    return this.put(path, 'directory', uid, perm);
  }

  file(path: string, uid = 0, perm = 0o644): this {
    return this.put(path, 'file', uid, perm);
  }

  link(path: string, target: string, uid = 0): this {
    return this.put(path, 'symlink', uid, 0o777, target);
  }

  other(path: string, type: PathType, uid = 0, perm = 0o600): this {
    return this.put(path, type, uid, perm);
  }

  remove(path: string): this {
    for (const key of [...this.nodes.keys()]) if (key === path || key.startsWith(`${path}/`)) this.nodes.delete(key);
    return this;
  }

  io(facts: Partial<PathFacts> = {}): EnforceIo {
    return {
      // The account and sudo reads' healthy answers: a path test never reads this machine's accounts or policy files.
      ...HEALTHY_IO,
      pathFacts: { ...FACTS, ...facts },
      lstat: (path) => {
        this.calls.lstat++;
        const error = this.lstatErrors.get(path);
        if (error !== undefined) return { error };
        const generatedIn = posix.dirname(path);
        if (this.generated.has(generatedIn) && /^f\d+$/.test(posix.basename(path))) return { type: 'file', uid: 0, mode: 0o100644 };
        const node = this.nodes.get(path);
        return node === undefined ? { error: 'ENOENT' } : { type: node.type, uid: node.uid, mode: node.mode, dev: node.dev, ino: node.ino };
      },
      readlink: (path) => {
        this.calls.readlink++;
        const error = this.readlinkErrors.get(path);
        if (error !== undefined) return { error };
        const node = this.nodes.get(path);
        return node?.target ?? { error: 'EINVAL' };
      },
      readdir: (path) => {
        this.calls.readdir++;
        const error = this.readdirErrors.get(path);
        if (error !== undefined) return { error };
        const count = this.generated.get(path);
        if (count !== undefined) return Array.from({ length: count }, (_, index) => `f${index}`);
        if (!this.nodes.has(path)) return { error: 'ENOENT' };
        const names = [...this.nodes.keys()].filter((key) => key !== '/' && posix.dirname(key) === path).map((key) => posix.basename(key));
        return [...names, ...(this.extraNames.get(path) ?? [])];
      },
      macAcls: (queries) => {
        this.calls.macAcls++;
        this.aclQueries.push(...queries);
        return new Map(queries.map((query) => [query.path, this.acls.get(query.path) ?? []]));
      },
      mountinfo: () => {
        this.calls.mountinfo++;
        return this.mountinfo;
      },
    };
  }
}

const MOUNTS_EXT4 = [
  '22 1 8:32 / / rw,relatime shared:1 - ext4 /dev/sdc rw',
  '88 22 0:45 / /mnt/c rw,noatime shared:2 - 9p drvfs rw,aname=drvfs;path=C:\\',
  '89 22 0:46 / /mnt/d rw,noatime shared:3 - drvfs D:\\ rw',
  '90 22 0:47 / /srv/layers rw,relatime - overlay overlay rw',
  '91 22 0:48 / /run rw,nosuid shared:4 - tmpfs tmpfs rw',
  '92 22 0:49 / /srv/with\\040space rw - 9p drvfs rw',
].join('\n');

// ─── A healthy build-mode deployment ───────────────────────────────────────────

const GATE = 1001;
const OTHER = 1002;
const JOURNAL = '/var/lib/mcpack-gate/journal';
const KEY_DIR = '/var/lib/mcpack-gate/keys';
const KEY_FILE = `${KEY_DIR}/keys.json`;
const MANIFEST = '/var/lib/mcpack-gate/manifest.json';
const PACKAGE = '/opt/app/node_modules/@llvs/mcpack';

const FACTS: PathFacts = Object.freeze({
  platform: 'linux',
  wsl: false,
  uid: GATE,
  execPath: '/usr/bin/node',
  cwd: '/opt/mcpack-test',
  packageDir: PACKAGE,
});

function healthy(): FakeFs {
  const fs = new FakeFs();
  fs.file('/usr/bin/node', 0, 0o755).file('/usr/bin/env', 0, 0o755).link('/bin', 'usr/bin');
  fs.file('/opt/mcpack-test/launch', 0, 0o755).file('/opt/mcpack-test/server.js');
  fs.file(`${PACKAGE}/package.json`).file(`${PACKAGE}/dist/index.js`).file('/opt/app/package.json');
  fs.dir('/opt/app/node_modules/.bin').link('/opt/app/node_modules/.bin/tool', '../@llvs/mcpack/dist/index.js');
  fs.dir('/var/lib/mcpack-gate', GATE, 0o700).dir(JOURNAL, GATE, 0o700);
  for (const sub of JOURNAL_SUBDIRS) fs.dir(`${JOURNAL}/${sub}`, GATE, 0o700);
  fs.file(`${JOURNAL}/journal.jsonl`, GATE, 0o600).file(`${JOURNAL}/locks/write.lock`, GATE, 0o600);
  fs.file(`${JOURNAL}/evidence/evidence-000001.jsonl`, GATE, 0o600).other(`${JOURNAL}/approver/approver.sock`, 'socket', GATE, 0o600);
  fs.dir(KEY_DIR, GATE, 0o700).file(KEY_FILE, GATE, 0o600).file(MANIFEST, GATE, 0o600);
  return fs;
}

/** The deployment's configuration snapshot: a journal, a key file, a manifest and `config.enforce`. */
function deployment(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return snapshotConfig({
    allowAll: true,
    journal: { dir: JOURNAL },
    keys: fileKeyProvider({ path: KEY_FILE }),
    manifest: { file: MANIFEST, hash: `sha384:${'0'.repeat(96)}` },
    enforce: enforceFixture(),
    ...extra,
  });
}

function inputOf(config: Record<string, unknown> = deployment()): EnforceCheckInput {
  return { enforce: readEnforceConfig(config.enforce), developerApprover: undefined, config };
}

function results(fs: FakeFs, config?: Record<string, unknown>, facts: Partial<PathFacts> = {}): { owner: EnforceCheckResult; mode: EnforceCheckResult } {
  const all = runEnforceCheck(inputOf(config), fs.io(facts));
  return { owner: all[CHECK_IDS.indexOf('owner')]!, mode: all[CHECK_IDS.indexOf('mode')]! };
}

function owner(fs: FakeFs, config?: Record<string, unknown>, facts?: Partial<PathFacts>): string {
  const result = results(fs, config, facts).owner;
  return result.status === 'pass' ? `pass ${result.paths}` : result.detail;
}

function mode(fs: FakeFs, config?: Record<string, unknown>, facts?: Partial<PathFacts>): string {
  const result = results(fs, config, facts).mode;
  return result.status === 'pass' ? 'pass' : result.detail;
}

/** The fixture with the gate user's files given to `uid`. */
function owned(fs: FakeFs, uid: number): FakeFs {
  for (const [path, node] of fs.nodes) if (node.uid === GATE) fs.nodes.set(path, { ...node, uid });
  return fs;
}

/** Judge a few sets directly. */
function judge(fs: FakeFs, sets: Partial<PathSets>, facts: Partial<PathFacts> = {}): ReturnType<typeof judgePaths> {
  const io = fs.io(facts);
  const { platform, wsl } = { ...FACTS, ...facts };
  return judgePaths({ private: sets.private ?? [], trusted: sets.trusted ?? [] }, { uid: GATE }, { platform, wsl }, io as PathIo);
}

// ─── The sets ──────────────────────────────────────────────────────────────────

describe('EN-12a-1: the sets, built from the snapshot (draft §1.4, "The private set", "The trusted set")', () => {
  const context = (config: Record<string, unknown>, facts: Partial<PathFacts> = {}): PathContext => ({
    config,
    enforce: readEnforceConfig(config.enforce),
    gate: { ...FACTS, ...facts },
  });

  it('build mode: the journal tree, the key directory and the key file\'s ACLs, the manifest, enforce.paths; the launch chain and the code trees', () => {
    const config = deployment({
      enforce: { ...enforceFixture(), paths: ['/etc/mcpack/extra.json'], launcher: { ...enforceFixture().launcher, serviceFile: '/etc/systemd/system/mcpack.service' } },
    });
    const sets = gatePathSets(context(config));
    expect(sets.private).toEqual([
      { path: JOURNAL, kind: 'tree', mayBeMissing: true },
      { path: KEY_DIR, kind: 'leaf', secret: true },
      { path: KEY_FILE, kind: 'acl', secret: true, regularFile: true },
      { path: MANIFEST, kind: 'leaf' },
      { path: '/etc/mcpack/extra.json', kind: 'leaf' },
    ]);
    expect(sets.trusted).toEqual([
      { path: '/usr/bin/node', kind: 'leaf' },
      { path: '/opt/mcpack-test/launch', kind: 'leaf' },
      { path: '/etc/systemd/system/mcpack.service', kind: 'leaf' },
      { path: '/usr/bin', kind: 'leaf' },
      { path: '/bin', kind: 'leaf' },
      { path: '/opt/mcpack-test', kind: 'tree', nodeScope: true },
      { path: PACKAGE, kind: 'tree', nodeScope: true },
      { path: '/var/lib/mcpack-test/.node_modules', kind: 'tree', optional: true },
      { path: '/var/lib/mcpack-test/.node_libraries', kind: 'tree', optional: true },
      { path: '/usr/lib/node', kind: 'tree', optional: true },
    ]);
    expect(Object.isFrozen(sets.private) && Object.isFrozen(sets.trusted)).toBe(true);
  });

  it('proxy mode: the upstream\'s absolute command is trusted; a bare one is the upstream check\'s', () => {
    const absolute = gatePathSets(context(deployment({ upstreams: [{ id: 'up', transport: 'stdio', command: '/usr/bin/python3' }] })));
    expect(absolute.trusted).toContainEqual({ path: '/usr/bin/python3', kind: 'leaf' });
    const bare = gatePathSets(context(deployment({ upstreams: [{ id: 'up', transport: 'stdio', command: 'python3' }] })));
    expect(bare.trusted.map((entry) => entry.path)).not.toContain('python3');
    const odd = gatePathSets(context(deployment({ upstreams: 'not a list' })));
    expect(odd.trusted).toHaveLength(gatePathSets(context(deployment())).trusted.length);
  });

  it('proxy mode (21A-13a): each secret file and, first, its directory are private leaves; a malformed entry adds nothing (readUpstreams refuses it first)', () => {
    const upstream = (secretFiles: unknown) => deployment({ upstreams: [{ id: 'up', transport: 'stdio', command: '/usr/bin/node', secretFiles }] });
    const base = gatePathSets(context(deployment())).private;
    const sets = gatePathSets(context(upstream({ UPSTREAM_TOKEN: '/srv/mcpack-gate/private/upstream-token', OTHER: '/run/secrets/other' })));
    expect(sets.private).toEqual([
      ...base,
      { path: '/srv/mcpack-gate/private', kind: 'leaf', secret: true },
      { path: '/srv/mcpack-gate/private/upstream-token', kind: 'leaf', secret: true, regularFile: true },
      { path: '/run/secrets', kind: 'leaf', secret: true },
      { path: '/run/secrets/other', kind: 'leaf', secret: true, regularFile: true },
    ]);
    for (const odd of [undefined, null, 'token', { TOKEN: '' }, { TOKEN: 7 }]) {
      expect(gatePathSets(context(upstream(odd))).private, JSON.stringify(odd)).toEqual(base);
    }
  });

  it('a relative key path is read against the working directory; a reference file sink outside the journal is a private tree, inside it is the journal\'s', () => {
    const relative = gatePathSets(context(deployment({ keys: fileKeyProvider({ path: 'keys/k.json' }) }), { cwd: '/srv/gate' }));
    expect(relative.private).toContainEqual({ path: '/srv/gate/keys', kind: 'leaf', secret: true });
    expect(relative.private).toContainEqual({ path: '/srv/gate/keys/k.json', kind: 'acl', secret: true, regularFile: true });
    const outside = gatePathSets(context(deployment({ evidence: { sink: fileEvidenceSink({ dir: '/srv/evidence' }) } })));
    expect(outside.private).toContainEqual({ path: '/srv/evidence', kind: 'tree' });
    const within = gatePathSets(context(deployment({ evidence: { sink: fileEvidenceSink({ dir: `${JOURNAL}/evidence` }) } })));
    expect(within.private.map((entry) => entry.path)).not.toContain(`${JOURNAL}/evidence`);
    const noJournal = gatePathSets(context(snapshotConfig({ allowAll: true, evidence: { sink: fileEvidenceSink({ dir: '/srv/evidence' }) } })));
    expect(noJournal.private).toEqual([{ path: '/srv/evidence', kind: 'tree' }]);
  });

  it('watch mode without config.enforce: the launch facts aren\'t known, so the gate\'s own paths and MCPack\'s package are judged', () => {
    const sets = gatePathSets(context(snapshotConfig({ allowAll: true, journal: { dir: JOURNAL }, keys: { request: 'x' } })));
    expect(sets.private).toEqual([{ path: JOURNAL, kind: 'tree', mayBeMissing: true }]);
    expect(sets.trusted.map((entry) => entry.path)).toEqual(['/usr/bin/node', PACKAGE, '/usr/lib/node']);
    // No snapshot at all: nothing but the process's own.
    expect(runEnforceCheck({ developerApprover: undefined, enforce: undefined }, healthy().io()).find((r) => r.id === 'owner')).toMatchObject({ status: 'pass' });
  });

  it('PATH and HOME come from launcher.env; a script found past Node\'s options; no PATH or HOME, no entries', () => {
    const launcher = { ...enforceFixture().launcher, command: ['/usr/bin/node', '--max-old-space-size', '512', '--no-warnings', '/srv/app/main.js'], env: {} };
    const sets = gatePathSets(context(deployment({ enforce: { ...enforceFixture(), launcher } })));
    expect(sets.trusted.map((entry) => entry.path)).toEqual(['/usr/bin/node', '/opt/mcpack-test/launch', '/srv/app', PACKAGE, '/usr/lib/node']);
    const scriptless = { ...enforceFixture().launcher, command: ['/usr/bin/node', '-e', '1'] };
    expect(gatePathSets(context(deployment({ enforce: { ...enforceFixture(), launcher: scriptless } }))).trusted.map((e) => e.path)).not.toContain('/opt/mcpack-test');
  });

  it('scriptOf: --, the --x v and --x=v spellings, a flag, no script', () => {
    expect(scriptOf(['/n', '/s.js', 'arg'])).toBe('/s.js');
    expect(scriptOf(['/n', '--', '/s.js'])).toBe('/s.js');
    expect(scriptOf(['/n', '--title', 'gate', '/s.js'])).toBe('/s.js');
    expect(scriptOf(['/n', '--title=gate', '--enable-source-maps', '/s.js'])).toBe('/s.js');
    expect(scriptOf(['/n', '--stack-size', '900', '--unhandled-rejections', 'strict', '--disable-warning', 'X', '--max-semi-space-size', '8', '/s.js'])).toBe('/s.js');
    expect(scriptOf(['/n'])).toBeUndefined();
    expect(scriptOf(['/n', '--'])).toBeUndefined();
    expect(scriptOf(['/n', '--title'])).toBeUndefined();
  });

  it('the hook for 21A-13a and 21A-13b: a contributor adds private paths and trusted roots, in order', () => {
    const extra = (_: PathContext, builder: { addPrivatePaths: (e: never[]) => void; addTrustedRoots: (e: never[]) => void }): void => {
      builder.addPrivatePaths([{ path: '/srv/secret.env', kind: 'leaf' }] as never[]);
      builder.addTrustedRoots([{ path: '/opt/upstream', kind: 'tree', nodeScope: true }] as never[]);
    };
    const sets = gatePathSets(context(deployment()), [...PATH_CONTRIBUTORS, extra]);
    expect(sets.private.at(-1)).toEqual({ path: '/srv/secret.env', kind: 'leaf' });
    expect(sets.trusted.at(-1)).toEqual({ path: '/opt/upstream', kind: 'tree', nodeScope: true });
    expect(Object.isFrozen(PATH_CONTRIBUTORS)).toBe(true);
  });

  it('fileKeyProvider\'s path is recorded, never public: index.ts and keys/index.ts don\'t export the reader, the provider holds no path', async () => {
    const index = await import('../src/index.js');
    expect(Object.keys(index)).not.toContain('fileKeyProviderPath');
    for (const file of ['src/index.ts', 'src/keys/index.ts']) expect(readFileSync(join(ROOT, file), 'utf8')).not.toMatch(/fileKeyProviderPath|FILE_KEY_PATHS/);
    const provider = fileKeyProvider({ path: KEY_FILE });
    expect(Object.keys(provider).sort()).toEqual(['load', 'name']);
    expect(JSON.stringify(provider)).not.toContain('keys.json');
  });
});

// ─── A healthy deployment, and the report ──────────────────────────────────────

describe('EN-12a-2: a healthy deployment passes both, and the startup line counts the paths', () => {
  it('owner pass (11 paths); mode pass, the line as §1.6 prints it', () => {
    const fs = healthy();
    const all = runEnforceCheck(inputOf(), fs.io());
    expect(all.find((r) => r.id === 'owner')).toEqual({ id: 'owner', status: 'pass', detail: '', paths: 11 });
    expect(all.find((r) => r.id === 'mode')).toEqual({ id: 'mode', status: 'pass', detail: '' });
    expect(enforcePassLine(all.filter((r) => r.id === 'owner' || r.id === 'mode'), 'remote')).toBe(
      'MCPack: enforce mode: the separate-OS-user check passed: owner pass (11 paths); mode pass. Tamper alarm: remote.',
    );
  });

  it('both checks share one walk: `/` is read once for the run', () => {
    const fs = healthy();
    const reads: string[] = [];
    const io = fs.io();
    const counting: EnforceIo = { ...io, lstat: (path) => (reads.push(path), io.lstat!(path)) };
    const input = inputOf();
    runEnforceCheck(input, counting);
    expect(reads.filter((path) => path === '/')).toHaveLength(1);
    expect(pathVerdicts(input, counting)).toBe(pathVerdicts(input, counting));
  });

  it('an enforcing start through the seam: refused with the path named, or started with the count', () => {
    const fs = healthy().file(MANIFEST, OTHER, 0o600);
    const tools = [{ name: 'ping', inputSchema: { type: 'object' as const }, handler: () => 'pong' }];
    const start = (io: EnforceIo): string => {
      try {
        assemble({ allowAll: true, manifest: { file: MANIFEST, hash: `sha384:${'0'.repeat(96)}` }, enforce: enforceFixture() } as MCPackConfig, {
          ...createBuildBackend(tools),
          serverInfo: { name: 'paths', version: '1.0.0' },
          store: createTestMemoryStateStore(),
          enforceIo: { ...HEALTHY_IO, ...io },
        }).handle.destroy();
      } catch (error) {
        return (error as Error).message;
      }
      return 'started';
    };
    expect(start(fs.io())).toMatch(
      /^MCPack: config\.enforce is given, but the separate-OS-user check failed: owner \(\/var\/lib\/mcpack-gate\/manifest\.json belongs to user 1002, not user 1001\)\. /,
    );
    // The check passes; what fails next is the manifest's own reading, after the check.
    expect(start(healthy().io())).not.toMatch(/separate-OS-user check failed/);
  });
});

// ─── T-J5: the private set ─────────────────────────────────────────────────────

describe('EN-12a-3: T-J5, the private set (the gate user\'s, no group or other access)', () => {
  it('the manifest, a paths entry, the key file\'s directory: another owner or group or other access is refused, the path named', () => {
    expect(owner(healthy().file(MANIFEST, OTHER, 0o600))).toBe(`${MANIFEST} belongs to user 1002, not user 1001`);
    expect(mode(healthy().file(MANIFEST, GATE, 0o640))).toBe(`${MANIFEST} has mode 0640; it must have no group or other access`);
    expect(mode(healthy().file(MANIFEST, GATE, 0o604))).toBe(`${MANIFEST} has mode 0604; it must have no group or other access`);
    expect(owner(healthy().dir(KEY_DIR, OTHER, 0o700))).toBe(`${KEY_DIR} belongs to user 1002, not user 1001`);
    expect(mode(healthy().dir(KEY_DIR, GATE, 0o750))).toBe(`${KEY_DIR} has mode 0750; it must have no group or other access`);
    const withPaths = deployment({ enforce: { ...enforceFixture(), paths: ['/etc/mcpack/private.json'] } });
    expect(owner(healthy().file('/etc/mcpack/private.json', 0, 0o600), withPaths)).toBe('/etc/mcpack/private.json belongs to user 0, not user 1001');
    expect(mode(healthy().file('/etc/mcpack/private.json', GATE, 0o644), withPaths)).toBe(
      '/etc/mcpack/private.json has mode 0644; it must have no group or other access',
    );
    // A missing path names its first missing component.
    expect(owner(healthy(), withPaths)).toBe("/etc can't be examined (ENOENT)");
    expect(owner(healthy().dir('/etc/mcpack', GATE, 0o700), withPaths)).toBe("/etc/mcpack/private.json can't be examined (ENOENT)");
  });

  it('the key file itself is its provider\'s: its mode and owner aren\'t judged here (the provider refuses them in both modes); a link fails `owner`', () => {
    expect(owner(healthy().file(KEY_FILE, OTHER, 0o644))).toBe('pass 11');
    expect(mode(healthy().file(KEY_FILE, OTHER, 0o644))).toBe('pass');
    expect(owner(healthy().remove(KEY_FILE))).toBe('pass 11');
    expect(owner(healthy().remove(KEY_FILE).link(KEY_FILE, '/tmp/k'))).toBe(`${KEY_FILE} is a symbolic link`);
  });

  it('a private leaf that is a link fails, even to a good target', () => {
    const fs = healthy().file('/var/lib/mcpack-gate/real.json', GATE, 0o600).link(MANIFEST, 'real.json', GATE);
    expect(owner(fs)).toBe(`${MANIFEST} is a symbolic link`);
    expect(owner(healthy().remove(JOURNAL).dir('/var/lib/mcpack-gate/j', GATE, 0o700).link(JOURNAL, 'j', GATE))).toBe(`${JOURNAL} is a symbolic link`);
  });

  it('every journal subdirectory\'s entries: another owner, group or other bits, a link, a directory not 0700', () => {
    for (const sub of JOURNAL_SUBDIRS) {
      const entry = `${JOURNAL}/${sub}/entry`;
      expect(owner(healthy().file(entry, OTHER, 0o600)), sub).toBe(`${entry} belongs to user 1002, not user 1001`);
      expect(mode(healthy().file(entry, GATE, 0o640)), sub).toBe(`${entry} has mode 0640; it must have no group or other access`);
      expect(owner(healthy().link(entry, '/etc/passwd', GATE)), sub).toBe(`${entry} is a symbolic link`);
      expect(mode(healthy().dir(entry, GATE, 0o750)), sub).toBe(`${entry} has mode 0750; it must have no group or other access`);
      expect(mode(healthy().dir(entry, GATE, 0o500)), sub).toBe(`${entry} has mode 0500; it must have no group or other access`);
      expect(mode(healthy().dir(`${JOURNAL}/${sub}`, GATE, 0o711)), sub).toBe(`${JOURNAL}/${sub} has mode 0711; it must have no group or other access`);
      // Deeper: a nested directory's entry.
      expect(mode(healthy().dir(`${entry}/deeper`, GATE, 0o700).file(`${entry}/deeper/x`, GATE, 0o604).dir(entry, GATE, 0o700)), sub).toBe(
        `${entry}/deeper/x has mode 0604; it must have no group or other access`,
      );
    }
    // The journal directory itself is 0700, a leaf in its tree may be 0400.
    expect(mode(healthy().dir(JOURNAL, GATE, 0o750))).toBe(`${JOURNAL} has mode 0750; it must have no group or other access`);
    expect(mode(healthy().file(`${JOURNAL}/journal.jsonl`, GATE, 0o400))).toBe('pass');
    // The approver's socket is the gate user's own.
    expect(owner(healthy().other(`${JOURNAL}/approver/approver.sock`, 'socket', OTHER))).toBe(`${JOURNAL}/approver/approver.sock belongs to user 1002, not user 1001`);
  });

  it('the journal directory before creation: its parent is judged; deeper missing, or a missing manifest, fail', () => {
    expect(owner(healthy().remove(JOURNAL))).toBe('pass 11');
    expect(owner(healthy().remove(JOURNAL).dir('/var/lib/mcpack-gate', OTHER, 0o700))).toBe('/var/lib/mcpack-gate belongs to user 1002');
    expect(mode(healthy().remove(JOURNAL).dir('/var/lib/mcpack-gate', GATE, 0o770))).toBe('/var/lib/mcpack-gate is writable by group or others');
    expect(owner(healthy().remove('/var/lib/mcpack-gate'))).toBe("/var/lib/mcpack-gate can't be examined (ENOENT)");
    expect(owner(healthy().remove(MANIFEST))).toBe(`${MANIFEST} can't be examined (ENOENT)`);
  });

  it('the components above a private path: root\'s or the gate user\'s, not writable by group or others (sticky /tmp included)', () => {
    expect(owner(healthy().dir('/var/lib', OTHER))).toBe('/var/lib belongs to user 1002');
    expect(mode(healthy().dir('/var/lib', 0, 0o775))).toBe('/var/lib is writable by group or others');
    const inTmp = deployment({ journal: { dir: '/tmp/journal' } });
    expect(mode(healthy().dir('/tmp', 0, 0o1777).dir('/tmp/journal', GATE, 0o700), inTmp)).toBe('/tmp is writable by group or others');
  });

  it('odd file types: a socket may be private; a fifo or a device can\'t be examined', () => {
    expect(owner(healthy().other(`${JOURNAL}/locks/pipe`, 'fifo', GATE))).toBe(`${JOURNAL}/locks/pipe can't be examined (fifo)`);
    expect(mode(healthy().other(`${JOURNAL}/locks/disk`, 'block', GATE))).toBe(`${JOURNAL}/locks/disk can't be examined (block)`);
    expect(owner(healthy().other(`${JOURNAL}/locks/tty`, 'character', GATE))).toBe(`${JOURNAL}/locks/tty can't be examined (character)`);
    expect(owner(healthy().other(`${JOURNAL}/locks/door`, 'unknown', GATE))).toBe(`${JOURNAL}/locks/door can't be examined (unknown)`);
    expect(owner(healthy().file(JOURNAL, GATE, 0o600))).toBe(`${JOURNAL} can't be examined (ENOTDIR)`);
  });

  it('a reference file sink outside the journal: group access, a parent others can write, a link in it, a file another user owns', () => {
    const sinkConfig = deployment({ evidence: { sink: fileEvidenceSink({ dir: '/srv/evidence' }) } });
    const sink = (): FakeFs => healthy().dir('/srv/evidence', GATE, 0o700).file('/srv/evidence/evidence-000001.jsonl', GATE, 0o600).file('/srv/evidence/checkpoints.jsonl', GATE, 0o600);
    expect(owner(sink(), sinkConfig)).toBe('pass 12');
    expect(mode(sink(), sinkConfig)).toBe('pass');
    expect(mode(sink().dir('/srv/evidence', GATE, 0o750), sinkConfig)).toBe('/srv/evidence has mode 0750; it must have no group or other access');
    expect(mode(sink().dir('/srv', 0, 0o777), sinkConfig)).toBe('/srv is writable by group or others');
    expect(owner(sink().link('/srv/evidence/evidence-000002.jsonl', '/home/agent/x', GATE), sinkConfig)).toBe('/srv/evidence/evidence-000002.jsonl is a symbolic link');
    expect(owner(sink().file('/srv/evidence/checkpoints.jsonl', OTHER, 0o600), sinkConfig)).toBe('/srv/evidence/checkpoints.jsonl belongs to user 1002, not user 1001');
  });

  it('the subject is an input: another user\'s files pass when that user is the subject', () => {
    const fs = owned(healthy(), OTHER);
    const input = { ...inputOf(), subject: { uid: OTHER } };
    expect(runEnforceCheck(input, fs.io()).find((r) => r.id === 'owner')).toMatchObject({ status: 'pass', paths: 11 });
    expect(owner(fs)).toBe('/var/lib/mcpack-gate belongs to user 1002');
  });
});

// ─── T-J5: the trusted set ─────────────────────────────────────────────────────

describe('EN-12a-4: T-J5, the trusted set (root\'s, not writable by group or others)', () => {
  it('the launch chain: a wrapper, a service file, Node or a PATH directory not root\'s or writable by others', () => {
    expect(owner(healthy().file('/opt/mcpack-test/launch', GATE, 0o755))).toBe('/opt/mcpack-test/launch belongs to user 1001, not root');
    expect(mode(healthy().file('/opt/mcpack-test/launch', 0, 0o775))).toBe('/opt/mcpack-test/launch is writable by group or others');
    expect(owner(healthy().file('/usr/bin/node', OTHER, 0o755))).toBe('/usr/bin/node belongs to user 1002, not root');
    const withService = deployment({ enforce: { ...enforceFixture(), launcher: { ...enforceFixture().launcher, serviceFile: '/etc/mcpack.service' } } });
    expect(mode(healthy().file('/etc/mcpack.service', 0, 0o666), withService)).toBe('/etc/mcpack.service is writable by group or others');
    expect(owner(healthy(), withService)).toBe("/etc can't be examined (ENOENT)");
    expect(mode(healthy().dir('/usr/bin', 0, 0o777))).toBe('/usr/bin is writable by group or others');
    expect(mode(healthy().dir('/usr/bin', 0, 0o775))).toBe('/usr/bin is writable by group or others');
    // A component on the way: named as a component.
    expect(owner(healthy().dir('/usr/bin', GATE, 0o755))).toBe('/usr/bin belongs to user 1001');
  });

  it('a PATH directory another user can write fails; an empty or relative PATH entry can\'t be examined', () => {
    const withPath = (path: string): Record<string, unknown> =>
      deployment({ enforce: { ...enforceFixture(), launcher: { ...enforceFixture().launcher, env: { PATH: path, HOME: '/var/lib/mcpack-test' } } } });
    expect(mode(healthy().dir('/usr/local/bin', 0, 0o757), withPath('/usr/local/bin:/usr/bin'))).toBe('/usr/local/bin is writable by group or others');
    expect(owner(healthy(), withPath('/usr/bin::/bin'))).toBe('"" can\'t be examined (not an absolute path)');
    expect(owner(healthy(), withPath('bin'))).toBe("bin can't be examined (not an absolute path)");
    // `..` goes to the parent of where the walk is: /usr/local judged on the way.
    expect(owner(healthy().dir('/usr/local', OTHER), withPath('/usr/local/../bin'))).toBe('/usr/local belongs to user 1002');
    expect(owner(healthy().dir('/usr/local'), withPath('/usr/local/../bin/'))).toBe('pass 11');
  });

  it('a code file not root\'s or writable by others; a component writable by others', () => {
    expect(owner(healthy().file('/opt/mcpack-test/helper.mjs', GATE))).toBe('/opt/mcpack-test/helper.mjs belongs to user 1001, not root');
    expect(mode(healthy().file(`${PACKAGE}/dist/index.js`, 0, 0o646))).toBe(`${PACKAGE}/dist/index.js is writable by group or others`);
    expect(mode(healthy().dir('/opt', 0, 0o777))).toBe('/opt is writable by group or others');
    expect(owner(healthy().dir('/opt', GATE))).toBe('/opt belongs to user 1001');
    expect(owner(healthy().other('/opt/mcpack-test/fifo', 'fifo'))).toBe("/opt/mcpack-test/fifo can't be examined (fifo)");
    expect(owner(healthy().other('/opt/mcpack-test/sock', 'socket'))).toBe("/opt/mcpack-test/sock can't be examined (socket)");
  });

  it('the code-tree roots up to /: node_modules and package.json in every ancestor, of the script and of MCPack\'s package', () => {
    expect(owner(healthy().file('/opt/mcpack-test/package.json', GATE))).toBe('/opt/mcpack-test/package.json belongs to user 1001, not root');
    expect(owner(healthy().file('/opt/package.json', GATE))).toBe('/opt/package.json belongs to user 1001, not root');
    expect(owner(healthy().file('/package.json', GATE))).toBe('/package.json belongs to user 1001, not root');
    expect(owner(healthy().file('/opt/app/package.json', GATE))).toBe('/opt/app/package.json belongs to user 1001, not root');
    expect(owner(healthy().file('/node_modules/evil/index.js', GATE))).toBe('/node_modules/evil/index.js belongs to user 1001, not root');
    expect(mode(healthy().dir('/opt/node_modules/x', 0, 0o775))).toBe('/opt/node_modules/x is writable by group or others');
    expect(owner(healthy().dir('/opt/node_modules', GATE))).toBe('/opt/node_modules belongs to user 1001, not root');
    expect(owner(healthy().file(`${PACKAGE}/node_modules/dep/index.js`, GATE))).toBe(`${PACKAGE}/node_modules/dep/index.js belongs to user 1001, not root`);
    expect(owner(healthy().file('/opt/app/node_modules/other/index.js', GATE))).toBe('/opt/app/node_modules/other/index.js belongs to user 1001, not root');
    // CommonJS's global folders, when present.
    expect(owner(healthy().file('/var/lib/mcpack-test/.node_modules/x.js', GATE))).toBe('/var/lib/mcpack-test/.node_modules/x.js belongs to user 1001, not root');
    expect(owner(healthy().dir('/var/lib/mcpack-test/.node_libraries', GATE))).toBe('/var/lib/mcpack-test/.node_libraries belongs to user 1001, not root');
    expect(mode(healthy().file('/usr/lib/node/x.js', 0, 0o666))).toBe('/usr/lib/node/x.js is writable by group or others');
  });

  it('a script given through a link: the node_modules above where it resolves are judged too', () => {
    const launcher = { ...enforceFixture().launcher, command: ['/usr/bin/node', '/srv/current/server.js'] };
    const config = deployment({ enforce: { ...enforceFixture(), launcher } });
    const fs = healthy().file('/srv/releases/v2/server.js').link('/srv/current', 'releases/v2');
    expect(owner(fs, config)).toBe('pass 11');
    expect(owner(fs.file('/srv/releases/node_modules/x.js', GATE), config)).toBe('/srv/releases/node_modules/x.js belongs to user 1001, not root');
  });

  it('a link in a code tree is followed only into the trusted roots: inside passes, outside fails, a missing target inside passes', () => {
    expect(owner(healthy().link('/opt/mcpack-test/lib', `${PACKAGE}/dist`))).toBe('pass 11');
    expect(owner(healthy().link('/opt/mcpack-test/lib', '../app/node_modules/.bin'))).toBe('pass 11');
    expect(owner(healthy().dir('/srv/outside').link('/opt/mcpack-test/lib', '/srv/outside'))).toBe('/opt/mcpack-test/lib in the code tree leads outside it');
    expect(owner(healthy().link('/opt/mcpack-test/up', '..'))).toBe('/opt/mcpack-test/up in the code tree leads outside it');
    // Through a link that lies outside the roots, to a target inside them: still outside.
    expect(owner(healthy().link('/srv/hop', `${PACKAGE}/dist`).link('/opt/mcpack-test/lib', '/srv/hop'))).toBe('/opt/mcpack-test/lib in the code tree leads outside it');
    expect(owner(healthy().link('/opt/mcpack-test/dangling', 'gone.js'))).toBe('pass 11');
    expect(owner(healthy().link('/opt/mcpack-test/dangling', '/srv/gone.js'))).toBe('/opt/mcpack-test/dangling in the code tree leads outside it');
    expect(owner(healthy().link('/opt/mcpack-test/lib', `${PACKAGE}/dist`, GATE))).toBe('/opt/mcpack-test/lib belongs to user 1001');
  });

  it('a private path inside a code tree, or one path in both sets, fails owner', () => {
    const inTree = deployment({ manifest: { file: '/opt/mcpack-test/manifest.json', hash: `sha384:${'0'.repeat(96)}` } });
    expect(owner(healthy().file('/opt/mcpack-test/manifest.json', GATE, 0o600), inTree)).toBe('/opt/mcpack-test/manifest.json belongs to user 1001, not root');
    const journalInTree = deployment({ journal: { dir: '/opt/mcpack-test/journal' } });
    expect(owner(healthy(), journalInTree)).toBe("/opt/mcpack-test/journal can't be examined (in the trusted set)");
    // A code tree under a private tree: the gate user's directory is a component of the code tree.
    const launcher = { ...enforceFixture().launcher, command: ['/usr/bin/node', '/srv/j/app/server.js'] };
    const treeOverCode = deployment({ journal: { dir: '/srv/j' }, enforce: { ...enforceFixture(), launcher } });
    const clash = healthy().dir('/srv/j', GATE, 0o700).dir('/srv/j/app', GATE, 0o700).file('/srv/j/app/server.js', GATE, 0o600);
    expect(owner(clash, treeOverCode)).toBe('/srv/j belongs to user 1001');
    // Root as the subject (which the root check refuses): only the clash is left to find it.
    const asRoot = owned(healthy(), 0).dir('/srv/j', 0, 0o700).dir('/srv/j/app', 0, 0o700).file('/srv/j/app/server.js', 0, 0o600);
    const rootRun = runEnforceCheck({ ...inputOf(treeOverCode), subject: { uid: 0 } }, asRoot.io());
    expect(rootRun.find((r) => r.id === 'owner')!.detail).toBe('/srv/j belongs to user 0, not root');
    const sameAsWrapper = deployment({ enforce: { ...enforceFixture(), paths: ['/usr/bin/node'] } });
    expect(owner(healthy().file('/usr/bin/node', GATE, 0o700), sameAsWrapper)).toBe('/usr/bin/node belongs to user 1001, not root');
    // Root's private path in a code tree: the gate user's is what it would need.
    const subjectRoot = runEnforceCheck({ ...inputOf(inTree), subject: { uid: 0 } }, owned(healthy(), 0).file('/opt/mcpack-test/manifest.json', 0, 0o600).io());
    expect(subjectRoot.find((r) => r.id === 'owner')!.detail).toBe('/opt/mcpack-test/manifest.json belongs to user 0, not root');
  });

  it('the entry limit: 100,000 entries in all pass, 100,001 fail both checks', () => {
    const exactly = new FakeFs();
    exactly.dir('/code');
    exactly.generated.set('/code', CODE_TREE_ENTRY_LIMIT);
    expect(judge(exactly, { trusted: [{ path: '/code', kind: 'tree' }] })).toEqual({ paths: 1 });
    const over = new FakeFs();
    over.dir('/code').dir('/more').file('/more/one');
    over.generated.set('/code', CODE_TREE_ENTRY_LIMIT);
    const verdicts = judge(over, { trusted: [{ path: '/code', kind: 'tree' }, { path: '/more', kind: 'tree' }] });
    expect(verdicts.owner).toEqual({ kind: 'limit' });
    expect(verdicts.mode).toEqual({ kind: 'limit' });
    const fs = healthy();
    fs.generated.set('/opt/mcpack-test', CODE_TREE_ENTRY_LIMIT + 1);
    expect(owner(fs)).toBe('the code trees have more than 100,000 entries');
    expect(mode(fs)).toBe('the code trees have more than 100,000 entries');
  });

  it('a directory that can\'t be listed fails both; an entry that vanished after the listing is skipped', () => {
    const fs = healthy();
    fs.readdirErrors.set(`${PACKAGE}/dist`, 'EACCES');
    expect(owner(fs)).toBe(`${PACKAGE}/dist can't be examined (EACCES)`);
    expect(mode(fs)).toBe(`${PACKAGE}/dist can't be examined (EACCES)`);
    const priv = healthy();
    priv.readdirErrors.set(`${JOURNAL}/duties`, 'EACCES');
    expect(mode(priv)).toBe(`${JOURNAL}/duties can't be examined (EACCES)`);
    const vanished = healthy();
    vanished.extraNames.set('/opt/mcpack-test', ['gone.js']);
    vanished.extraNames.set(`${JOURNAL}/locks`, ['gone.lock']);
    expect(owner(vanished)).toBe('pass 11');
    const goneDir = healthy();
    goneDir.readdirErrors.set(`${JOURNAL}/evidence`, 'ENOENT');
    expect(owner(goneDir)).toBe('pass 11');
    const bad = healthy();
    bad.extraNames.set('/opt/mcpack-test', ['..']);
    expect(owner(bad)).toBe("/opt/mcpack-test can't be examined (EINVAL)");
    for (const name of ['', '.', 'a/b', 'nul\0']) {
      const odd = healthy();
      odd.extraNames.set(`${JOURNAL}/locks`, [name]);
      expect(owner(odd), JSON.stringify(name)).toBe(`${JOURNAL}/locks can't be examined (EINVAL)`);
    }
  });

  it('an entry that can\'t be examined fails both', () => {
    const fs = healthy();
    fs.lstatErrors.set(`${PACKAGE}/dist/index.js`, 'EACCES');
    expect(owner(fs)).toBe(`${PACKAGE}/dist/index.js can't be examined (EACCES)`);
    const priv = healthy();
    priv.lstatErrors.set(`${JOURNAL}/journal.jsonl`, 'EIO');
    expect(mode(priv)).toBe(`${JOURNAL}/journal.jsonl can't be examined (EIO)`);
    const component = healthy();
    component.lstatErrors.set('/var', 'EACCES');
    expect(owner(component)).toBe("/var can't be examined (EACCES)");
    const slash = healthy();
    slash.lstatErrors.set('/', 'EIO');
    expect(owner(slash)).toBe("/ can't be examined (EIO)");
  });
});

// ─── Each path: components and links ───────────────────────────────────────────

describe('EN-12a-5: each path, every component as given and every link hop (draft §1.4, "Each path")', () => {
  it('/bin, a root-owned 0777 link in a root-owned /, passes; its mode bits are never judged', () => {
    const verdicts = judge(healthy(), { trusted: [{ path: '/bin', kind: 'leaf' }, { path: '/bin/env', kind: 'leaf' }] });
    expect(verdicts).toEqual({ paths: 2 });
  });

  it('a link another user owns fails owner; a link in a group-writable parent fails mode', () => {
    expect(owner(healthy().link('/bin', 'usr/bin', OTHER))).toBe('/bin belongs to user 1002');
    const withPath = deployment({ enforce: { ...enforceFixture(), launcher: { ...enforceFixture().launcher, env: { PATH: '/opt/tools/bin' } } } });
    expect(mode(healthy().dir('/opt/tools', 0, 0o775).link('/opt/tools/bin', '/usr/bin'), withPath)).toBe('/opt/tools is writable by group or others');
    expect(owner(healthy().dir('/opt/tools', 0, 0o755).link('/opt/tools/bin', '/usr/bin'), withPath)).toBe('pass 11');
  });

  it('an intermediate link whose target another user owns fails, for both sets', () => {
    const fs = healthy().dir('/home/dev', OTHER, 0o755).dir('/home/dev/node', OTHER).file('/home/dev/node/bin/node', 0, 0o755).link('/usr/local', '/home/dev/node');
    expect(owner(fs, undefined, { execPath: '/usr/local/bin/node' })).toBe('/home/dev belongs to user 1002');
    const priv = healthy().dir('/srv/other', OTHER, 0o700).file('/srv/other/m.json', GATE, 0o600).link('/etc/mcpack', '/srv/other');
    const config = deployment({ manifest: { file: '/etc/mcpack/m.json', hash: `sha384:${'0'.repeat(96)}` } });
    expect(owner(priv, config)).toBe('/srv/other belongs to user 1002');
    // Among a private path's parents, a link of the gate user's passes.
    const own = healthy().dir('/srv/mine', GATE, 0o700).file('/srv/mine/m.json', GATE, 0o600).link('/srv/link', '/srv/mine', GATE);
    expect(owner(own, deployment({ manifest: { file: '/srv/link/m.json', hash: `sha384:${'0'.repeat(96)}` } }))).toBe('pass 11');
  });

  it('a Homebrew-style prefix owned by a non-root administrator fails owner', () => {
    const fs = healthy()
      .dir('/opt/homebrew', 501)
      .dir('/opt/homebrew/Cellar/node/22/bin', 501)
      .file('/opt/homebrew/Cellar/node/22/bin/node', 501, 0o755)
      .link('/opt/homebrew/bin/node', '../Cellar/node/22/bin/node', 501);
    expect(owner(fs, undefined, { execPath: '/opt/homebrew/bin/node' })).toBe('/opt/homebrew belongs to user 501');
  });

  it(`${MAX_LINK_HOPS} link hops pass, ${MAX_LINK_HOPS + 1} fail with ELOOP`, () => {
    const chain = (hops: number): FakeFs => {
      const fs = new FakeFs().file('/target', 0, 0o755);
      for (let index = 0; index < hops; index++) fs.link(`/l${index}`, index === hops - 1 ? '/target' : `/l${index + 1}`);
      return fs;
    };
    expect(judge(chain(MAX_LINK_HOPS), { trusted: [{ path: '/l0', kind: 'leaf' }] })).toEqual({ paths: 1 });
    const over = judge(chain(MAX_LINK_HOPS + 1), { trusted: [{ path: '/l0', kind: 'leaf' }] });
    expect(over.owner).toEqual({ kind: 'unexaminable', path: '/l0', code: 'ELOOP' });
    const loop = new FakeFs().link('/a', 'b').link('/b', 'a');
    expect(judge(loop, { trusted: [{ path: '/a', kind: 'leaf' }] }).mode).toEqual({ kind: 'unexaminable', path: '/a', code: 'ELOOP' });
  });

  it('a link that can\'t be read, an empty target, a file in the middle of a path', () => {
    const fs = healthy();
    fs.readlinkErrors.set('/bin', 'EACCES');
    expect(owner(fs)).toBe("/bin can't be examined (EACCES)");
    expect(owner(healthy().link('/bin', ''))).toBe("/bin can't be examined (ENOENT)");
    expect(owner(healthy(), undefined, { execPath: '/usr/bin/node/inner' })).toBe("/usr/bin/node can't be examined (ENOTDIR)");
    expect(judge(healthy(), { trusted: [{ path: '/', kind: 'leaf' }, { path: '/usr/..', kind: 'leaf' }] })).toEqual({ paths: 1 });
  });

  it('a platform the walk doesn\'t know, or no user ID, fails both before reading anything', () => {
    const fs = healthy();
    expect(owner(fs, undefined, { platform: 'win32' })).toBe("/ can't be examined (platform win32)");
    expect(mode(fs, undefined, { platform: 'freebsd' })).toBe("/ can't be examined (platform freebsd)");
    expect(owner(fs, undefined, { uid: undefined })).toBe("/ can't be examined (no user ID)");
    expect(mode(fs, undefined, { uid: undefined })).toBe("/ can't be examined (no user ID)");
  });

  it('a seam read that throws fails both instead of throwing', () => {
    const throwing = (error: unknown): EnforceIo => ({ ...healthy().io(), lstat: () => { throw error; } });
    const all = runEnforceCheck(inputOf(), throwing(Object.assign(new Error('x'), { code: 'EPERM' })));
    expect(all.find((r) => r.id === 'owner')!.detail).toBe("/ can't be examined (EPERM)");
    expect(runEnforceCheck(inputOf(), throwing('plain')).find((r) => r.id === 'mode')!.detail).toBe("/ can't be examined (error)");
  });

  it('once both checks have failed, the walk stops', () => {
    const fs = healthy().dir('/var', OTHER, 0o777);
    results(fs);
    expect(fs.calls.lstat).toBeLessThan(6);
    expect(fs.calls.readdir).toBe(0);
  });

  it('a path in a detail is display-escaped', () => {
    const odd = `/opt/mcpack-test/x\u202ey.js`;
    expect(owner(healthy().file(odd, GATE))).toBe('/opt/mcpack-test/x\\u{202e}y.js belongs to user 1001, not root');
  });
});

// ─── WSL ───────────────────────────────────────────────────────────────────────

describe('EN-12a-6: WSL, each path on Linux storage (/proc/self/mountinfo)', () => {
  it('ext4 passes; 9p and drvfs are Windows storage; another type can\'t be examined', () => {
    expect(owner(healthy(), undefined, { wsl: true })).toBe('pass 11');
    const config = (path: string): Record<string, unknown> => deployment({ enforce: { ...enforceFixture(), paths: [path] } });
    expect(owner(healthy().file('/mnt/c/k.json', GATE, 0o600), config('/mnt/c/k.json'), { wsl: true })).toBe('/mnt/c is on Windows storage');
    expect(owner(healthy().file('/mnt/d/k.json', GATE, 0o600), config('/mnt/d/k.json'), { wsl: true })).toBe('/mnt/d is on Windows storage');
    expect(owner(healthy().file('/srv/with space/k', GATE, 0o600), config('/srv/with space/k'), { wsl: true })).toBe('/srv/with space is on Windows storage');
    expect(owner(healthy().file('/srv/layers/k', GATE, 0o600), config('/srv/layers/k'), { wsl: true })).toBe("/srv/layers can't be examined (file system overlay)");
    expect(owner(healthy().file('/run/k', GATE, 0o600), config('/run/k'), { wsl: true })).toBe('pass 12');
    // 'unreadable' marks are judged as WSL.
    expect(owner(healthy().file('/mnt/c/k.json', GATE, 0o600), config('/mnt/c/k.json'), { wsl: 'unreadable' })).toBe('/mnt/c is on Windows storage');
    // Outside WSL the table isn't read.
    const plain = healthy();
    expect(owner(plain.file('/mnt/c/k.json', GATE, 0o600), config('/mnt/c/k.json'))).toBe('pass 12');
    expect(plain.calls.mountinfo).toBe(0);
  });

  it('a mount table that can\'t be read or parsed, or a path under no mount, fails owner', () => {
    const unreadable = healthy();
    unreadable.mountinfo = { error: 'EACCES' };
    expect(owner(unreadable, undefined, { wsl: true })).toBe("/proc/self/mountinfo can't be examined (EACCES)");
    expect(mode(unreadable, undefined, { wsl: true })).toBe('pass');
    const malformed = healthy();
    malformed.mountinfo = 'garbage line';
    expect(owner(malformed, undefined, { wsl: true })).toBe("/proc/self/mountinfo can't be examined (malformed)");
    const none = healthy();
    none.mountinfo = '30 1 0:1 / /srv rw - ext4 /dev/x rw';
    expect(owner(none, undefined, { wsl: true })).toBe("/ can't be examined (no mount)");
  });

  it('parseMountinfo and mountOf: escapes, optional fields, the later of two mounts on one point', () => {
    const mounts = parseMountinfo('1 0 0:1 / / rw shared:1 master:2 - ext4 /dev/a rw\n2 1 0:2 / /a\\134b rw - tmpfs t rw\n3 1 0:3 / / rw - 9p x rw\n')!;
    expect(mounts).toEqual([{ point: '/', type: 'ext4' }, { point: '/a\\b', type: 'tmpfs' }, { point: '/', type: '9p' }]);
    expect(mountOf(mounts, '/x')).toEqual({ point: '/', type: '9p' });
    expect(mountOf(mounts, '/a\\b/c')).toEqual({ point: '/a\\b', type: 'tmpfs' });
    expect(parseMountinfo('1 0 0:1 / relative rw - ext4 a rw')).toBeUndefined();
    expect(parseMountinfo('1 0 0:1 / / rw - ')).toBeUndefined();
    expect(parseMountinfo('1 0 0:1 / / rw -  a rw')).toBeUndefined();
    expect(parseMountinfo('')).toEqual([]);
  });

  it('WSL\'s marks: osrelease, /proc/version, binfmt_misc, /run/WSL; unreadable; none', () => {
    const reads = (over: Partial<Record<'osrelease' | 'version', string | PathError>> & { binfmt?: readonly string[] | PathError; run?: PathStat | PathError }): WslReads => ({
      text: (path) => (path.endsWith('osrelease') ? (over.osrelease ?? '6.1.0-generic') : (over.version ?? 'Linux version 6.1.0')),
      readdir: () => over.binfmt ?? ['register', 'status'],
      lstat: () => over.run ?? { error: 'ENOENT' },
    });
    expect(detectWsl(reads({}))).toBe(false);
    expect(detectWsl(reads({ osrelease: '6.6.87.2-microsoft-standard-WSL2' }))).toBe(true);
    expect(detectWsl(reads({ version: 'Linux version 5.15 (Microsoft@Microsoft.com)' }))).toBe(true);
    expect(detectWsl(reads({ binfmt: ['WSLInterop-late'] }))).toBe(true);
    expect(detectWsl(reads({ run: { type: 'directory', uid: 0, mode: 0o40755 } }))).toBe(true);
    expect(detectWsl(reads({ osrelease: { error: 'EACCES' } }))).toBe('unreadable');
    expect(detectWsl(reads({ binfmt: { error: 'EACCES' } }))).toBe('unreadable');
    expect(detectWsl(reads({ run: { error: 'EACCES' } }))).toBe('unreadable');
    expect(detectWsl(reads({ osrelease: { error: 'ENOENT' }, binfmt: { error: 'ENOENT' }, run: { error: 'ENOTDIR' } }))).toBe(false);
    expect([true, false, 'unreadable']).toContain(detectWsl());
  });
});

// ─── macOS ACLs ────────────────────────────────────────────────────────────────

describe('EN-12a-7: macOS ACLs on paths and on components (/bin/ls -lde)', () => {
  const DARWIN = { platform: 'darwin' } as const;
  const allow = (rights: string): string => ` 0: group:staff allow ${rights}`;

  it('none, or deny entries only, pass; every path and component is asked', () => {
    const fs = healthy();
    fs.acls.set('/', [' 0: group:everyone deny delete']);
    fs.acls.set(MANIFEST, [' 0: user:agent inherited deny read,write']);
    expect(owner(fs, undefined, DARWIN)).toBe('pass 11');
    expect(mode(fs, undefined, DARWIN)).toBe('pass');
    const asked = new Set(fs.aclQueries.map((query) => query.path));
    for (const path of ['/', '/var', '/var/lib/mcpack-gate', JOURNAL, `${JOURNAL}/locks/write.lock`, KEY_FILE, MANIFEST, '/bin', '/usr/bin', '/usr/bin/node', `${PACKAGE}/dist/index.js`]) {
      expect(asked, path).toContain(path);
    }
    expect(fs.aclQueries.find((query) => query.path === MANIFEST)).toMatchObject({ dev: '1' });
  });

  it('each write-class right allowed on a trusted path or a component fails; read-class rights pass', () => {
    for (const right of WRITE_CLASS_RIGHTS) {
      const onPath = healthy();
      onPath.acls.set('/usr/bin/node', [allow(`read,${right}`)]);
      expect(mode(onPath, undefined, DARWIN), right).toBe('/usr/bin/node has an ACL entry allowing another user or group');
      const onComponent = healthy();
      onComponent.acls.set('/opt', [allow(right)]);
      expect(mode(onComponent, undefined, DARWIN), right).toBe('/opt has an ACL entry allowing another user or group');
    }
    const reading = healthy();
    reading.acls.set('/usr/bin/node', [allow(READ_CLASS_RIGHTS.join(','))]);
    reading.acls.set('/opt', [' 0: 0A1B2C3D-0000-0000-0000-000000000000 allow list,search']);
    expect(mode(reading, undefined, DARWIN)).toBe('pass');
    const unknown = healthy();
    unknown.acls.set('/opt', [allow('frobnicate')]);
    expect(mode(unknown, undefined, DARWIN)).toBe('/opt has an ACL entry allowing another user or group');
  });

  it('any allow entry on a private path fails, the key file included', () => {
    for (const path of [MANIFEST, JOURNAL, `${JOURNAL}/evidence/evidence-000001.jsonl`, KEY_DIR, KEY_FILE]) {
      const fs = healthy();
      fs.acls.set(path, [allow('read')]);
      expect(mode(fs, undefined, DARWIN), path).toBe(`${path} has an ACL entry allowing another user or group`);
    }
    // A private path is asked once, under the private rule, even when it is also a component.
    const both = healthy();
    both.acls.set('/var/lib/mcpack-gate', [allow('read')]);
    expect(mode(both, deployment({ enforce: { ...enforceFixture(), paths: ['/var/lib/mcpack-gate'] } }), DARWIN)).toBe(
      '/var/lib/mcpack-gate has an ACL entry allowing another user or group',
    );
  });

  it('ACLs that can\'t be listed or parsed fail; they aren\'t read once mode has failed', () => {
    const unreadable = healthy();
    unreadable.acls.set('/usr/bin', 'unreadable');
    expect(mode(unreadable, undefined, DARWIN)).toBe("the ACLs of /usr/bin can't be listed");
    const odd = healthy();
    odd.acls.set('/usr/bin', ['something else']);
    expect(mode(odd, undefined, DARWIN)).toBe("the ACLs of /usr/bin can't be listed");
    // A seam whose lstat gives no device or inode: asked by path alone.
    const bare = healthy();
    const bareIo = bare.io(DARWIN);
    const noInode: EnforceIo = { ...bareIo, lstat: (path) => { const stat = bareIo.lstat!(path); return 'error' in stat ? stat : { type: stat.type, uid: stat.uid, mode: stat.mode }; } };
    runEnforceCheck(inputOf(), noInode);
    expect(bare.aclQueries[0]).toEqual({ path: '/' });
    const missing: EnforceIo = { ...healthy().io(DARWIN), macAcls: () => new Map() };
    expect(runEnforceCheck(inputOf(), missing).find((r) => r.id === 'mode')!.detail).toBe("the ACLs of / can't be listed");
    const failed = healthy().file(MANIFEST, GATE, 0o644);
    expect(mode(failed, undefined, DARWIN)).toBe(`${MANIFEST} has mode 0644; it must have no group or other access`);
    expect(failed.calls.macAcls).toBe(0);
    // Linux never asks.
    const linux = healthy();
    results(linux);
    expect(linux.calls.macAcls).toBe(0);
  });

  it('judgeAcl: deny ignored, allow by rule, unknown entry type counts as allow, inherited entries', () => {
    expect(judgeAcl([], 'private')).toBe('ok');
    expect(judgeAcl([' 0: group:everyone deny delete'], 'private')).toBe('ok');
    expect(judgeAcl([' 0: user:a inherited allow read'], 'write')).toBe('ok');
    expect(judgeAcl([' 0: user:a inherited allow read'], 'private')).toBe('allow');
    expect(judgeAcl([' 0: user:a unknown read'], 'private')).toBe('allow');
    expect(judgeAcl([' 0: user:a allow write', 'junk'], 'write')).toBe('unlisted');
    expect(judgeAcl('unreadable', 'write')).toBe('unlisted');
  });

  it('parseLsAcls and queryMacAcls: blocks matched by inode, batches by device and size, control characters and missing inodes unreadable', () => {
    const listing = [
      '  12 drwxr-xr-x+ 3 root wheel 96 Jan 1 2026 /a',
      ' 0: group:everyone deny delete',
      ' 1: user:x allow write',
      '  13 -rw-r--r--@ 1 root wheel 0 Jan 1 2026 /b',
      '  12 drwxr-xr-x+ 3 root wheel 96 Jan 1 2026 /a-again',
      '  14 lrwxr-xr-x  1 root wheel 11 Jan 1 2026 /tmp -> private/tmp',
      'unexpected',
      '',
    ].join('\n');
    const parsed = parseLsAcls(listing)!;
    expect(parsed.get('12')).toEqual([' 0: group:everyone deny delete', ' 1: user:x allow write']);
    expect(parsed.get('13')).toEqual([]);
    expect(parsed.get('14')).toBe('unreadable');
    expect(parseLsAcls(' 0: user:x allow write')).toBeUndefined();

    const runs: string[][] = [];
    const runner = (args: readonly string[]): string | undefined => {
      runs.push([...args]);
      if (args.includes('/fails')) return undefined;
      return args.slice(2).map((path, index) => `  ${Number(path.replace(/\D/g, '') || 0) + index * 0} -rw------- 1 u s 0 Jan 1 2026 ${path}`).join('\n');
    };
    const queries: AclQuery[] = [
      ...Array.from({ length: 1001 }, (_, index) => ({ path: `/p${index}`, dev: '1', ino: String(index) })),
      { path: '/other-device', dev: '2', ino: '7' },
      { path: '/no-inode', dev: '1' },
      { path: '/nodev3', ino: '3' },
      { path: '/ctl\u0007', dev: '1', ino: '9' },
      { path: '/fails', dev: '3', ino: '1' },
    ];
    const answers = queryMacAcls(queries, runner);
    expect(runs.map((args) => args.length - 2)).toEqual([1000, 1, 1, 1, 1]);
    expect(answers.get('/nodev3')).toEqual([]);
    expect(runs[0]!.slice(0, 2)).toEqual(['-ldei', '--']);
    expect(answers.get('/p0')).toEqual([]);
    expect(answers.get('/p1000')).toEqual([]);
    expect(answers.get('/other-device')).toBe('unreadable');
    expect(answers.get('/no-inode')).toBe('unreadable');
    expect(answers.get('/ctl\u0007')).toBe('unreadable');
    expect(answers.get('/fails')).toBe('unreadable');
    // Bytes bound a batch as well as the count.
    const long = 'x'.repeat(70 * 1024);
    runs.length = 0;
    queryMacAcls([{ path: `/${long}1`, dev: '1', ino: '1' }, { path: `/${long}2`, dev: '1', ino: '2' }], runner);
    expect(runs).toHaveLength(2);
  });

  it('the real /bin/ls runs in the C locale; on Linux -e is refused, so every ACL is unreadable', () => {
    expect(systemLs(['-d', '/'])).toMatch(/^\/\n$/);
    expect(systemLs(['-d', '--', '/no/such/path'])).toBe('');
    const answers = queryMacAcls([{ path: '/', dev: '1', ino: '2' }]);
    expect(answers.get('/') === 'unreadable' || Array.isArray(answers.get('/'))).toBe(true);
    if (process.platform === 'linux') expect(answers.get('/')).toBe('unreadable');
  });
});

// ─── A sticky directory in memory ──────────────────────────────────────────────

describe('EN-12a-9: above a secret\'s file, and nothing else, a sticky directory of root\'s in memory (`/dev/shm`)', () => {
  const EXT4 = 0xef53;
  const [KEYS, TOKEN] = ['/dev/shm/k/keys.json', '/dev/shm/k/token'];
  const OPEN = '/dev/shm is writable by group or others';

  const enforce = (extra: object = {}) => ({ ...enforceFixture(), upstreamCode: ['/opt/up'], ...extra });

  /** The gate's directory under `/dev/shm`, whose own owner and permissions are given. */
  const shm = (uid = 0, perm = 0o1777, dir = '/dev/shm'): FakeFs =>
    healthy().dir('/opt/up').dir(dir, uid, perm).dir(`${dir}/k`, GATE, 0o700).file(`${dir}/k/keys.json`, GATE, 0o600).file(`${dir}/k/token`, GATE, 0o600);

  /** `fs` with these mounts, each path on the nearest one above it; `/` is on a disk. As `statfs`: a type, or an error. */
  const on = (fs: FakeFs, mounts: Readonly<Record<string, number | PathError>> = { '/dev/shm': FS_MAGIC.TMPFS_MAGIC }, asked: (string | number)[] = []): EnforceIo => ({
    ...fs.io(),
    fileSystem: (at) => {
      asked.push(at);
      const above = Object.keys(mounts).filter((point) => at === point || String(at).startsWith(`${point}/`));
      return above.length === 0 ? EXT4 : mounts[above.sort((a, b) => b.length - a.length)[0]!]!;
    },
  });
  const judged = (io: EnforceIo, config: Record<string, unknown>, extraSecrets?: readonly string[]): { owner: string; mode: string } => {
    const all = runEnforceCheck({ ...inputOf(config), ...(extraSecrets === undefined ? {} : { extraSecrets }) }, io, ['owner', 'mode']);
    const [owner, mode] = all.map((result) => (result.status === 'pass' ? 'pass' : result.detail));
    return { owner: owner!, mode: mode! };
  };
  const PASS = { owner: 'pass', mode: 'pass' };
  const memoryKeys = { load: () => Promise.reject(new Error('never asked')) };
  const withKeys = (path = KEYS, extra: Record<string, unknown> = {}) => deployment({ keys: fileKeyProvider({ path }), ...extra });
  const stdio = (path = TOKEN) => deployment({ enforce: enforce(), upstreams: [{ id: 'up', transport: 'stdio', command: '/usr/bin/node', secretFiles: { TOKEN: path } }] });
  const http = (path = TOKEN) => deployment({ enforce: enforce(), upstreams: [{ id: 'web', transport: 'http', url: 'https://tools.example/mcp', secretHeaders: { Authorization: { file: path } } }] });

  it('the key file, a secretFiles, a secretHeaders and a --secret file pass, on tmpfs and on ramfs', () => {
    for (const type of [FS_MAGIC.TMPFS_MAGIC, FS_MAGIC.RAMFS_MAGIC]) {
      for (const config of [withKeys(), stdio(), http()]) expect(judged(on(shm(), { '/dev/shm': type }), config)).toEqual(PASS);
      expect(judged(on(shm(), { '/dev/shm': type }), deployment(), [TOKEN])).toEqual(PASS);
    }
    // Writable by a group alone is the same case.
    expect(judged(on(shm(0, 0o1775)), withKeys())).toEqual(PASS);
  });

  it.each([
    ['not root\'s: the gate user\'s own', () => on(shm(GATE)), 'pass'],
    ['not root\'s: another user\'s', () => on(shm(OTHER)), '/dev/shm belongs to user 1002'],
    ['not sticky', () => on(shm(0, 0o777)), 'pass'],
    ['on a disk', () => on(shm(), {}), 'pass'],
    ['on an overlay', () => on(shm(), { '/dev/shm': FS_MAGIC.OVERLAYFS_SUPER_MAGIC }), 'pass'],
    ['a file system that can\'t be read', () => on(shm(), { '/dev/shm': { error: 'EACCES' } }), 'pass'],
    ['a system that can\'t tell', () => ({ ...on(shm()), platform: 'darwin' }), 'pass'],
  ])('refused when the directory is %s', (_, io, owner) => {
    for (const config of [withKeys(), stdio(), http()]) expect(judged(io(), config)).toEqual({ owner, mode: OPEN });
    expect(judged(io(), deployment(), [TOKEN])).toEqual({ owner, mode: OPEN });
  });

  it('the secret\'s own directory is judged as before: never open, never root\'s, whatever is above it', () => {
    const direct = shm().file('/dev/shm/keys.json', GATE, 0o600).file('/dev/shm/token', GATE, 0o600);
    const own = { owner: '/dev/shm belongs to user 0, not user 1001', mode: '/dev/shm has mode 01777; it must have no group or other access' };
    for (const config of [withKeys('/dev/shm/keys.json'), withKeys('/dev/shm/k/../keys.json'), stdio('/dev/shm/token'), stdio('/dev/shm/k/../token'), http('/dev/shm//token')]) {
      expect(judged(on(direct), config)).toEqual(own);
    }
    for (const perm of [0o1777, 0o1733, 0o770, 0o750, 0o701]) {
      expect(judged(on(shm().dir('/dev/shm/k', GATE, perm)), withKeys()), perm.toString(8)).toEqual({ owner: 'pass', mode: `/dev/shm/k has mode ${octal(perm)}; it must have no group or other access` });
    }
    expect(judged(on(shm().file(TOKEN, GATE, 0o644)), stdio()).mode).toBe(`${TOKEN} has mode 0644; it must have no group or other access`);
  });

  it('nothing else passes below it, also with a secret beside it that was judged first', () => {
    const fs = (): FakeFs =>
      shm().dir('/dev/shm/j', GATE, 0o700).file('/dev/shm/k/other.json', GATE, 0o600).dir('/dev/shm/code').file('/dev/shm/code/launch', 0, 0o755).file('/dev/shm/code/ca.pem');
    const others: Readonly<Record<string, Record<string, unknown>>> = {
      journal: { journal: { dir: '/dev/shm/j' } },
      'a journal not made yet': { journal: { dir: '/dev/shm/new' } },
      manifest: { manifest: { file: '/dev/shm/k/other.json', hash: `sha384:${'0'.repeat(96)}` } },
      'config.enforce.paths': { enforce: enforce({ paths: ['/dev/shm/k/other.json'] }) },
      'config.enforce.paths, naming the key file itself': { enforce: enforce({ paths: [KEYS] }) },
      'a file sink': { evidence: { sink: fileEvidenceSink({ dir: '/dev/shm/j' }) } },
      launcher: { enforce: enforce({ launcher: { ...enforceFixture().launcher, wrapper: '/dev/shm/code/launch' } }) },
      upstreamCode: { enforce: enforce({ upstreamCode: ['/dev/shm/code'] }), upstreams: [{ id: 'up', transport: 'stdio', command: '/usr/bin/node', secretFiles: { TOKEN } }] },
      caFile: { upstreams: [{ id: 'web', transport: 'http', url: 'https://tools.example/mcp', secretHeaders: { Authorization: { file: TOKEN } }, caFile: '/dev/shm/code/ca.pem' }] },
    };
    for (const [what, extra] of Object.entries(others)) {
      expect(judged(on(fs()), withKeys(KEYS, extra)).mode, what).toBe(OPEN);
      expect(judged(on(fs()), deployment({ keys: memoryKeys, ...extra }), [TOKEN]).mode, `${what}, no key file`).toBe(OPEN);
    }
    expect(judged(on(fs()), withKeys())).toEqual(PASS);
    expect(judgeSocketDirectory('/dev/shm/j', on(fs()))).toBe(`MCPack: the approver socket's directory /dev/shm/j fails the enforce check: ${OPEN}.`);
  });

  it('a name another user took first fails `owner`: the directory, one above it, or a link on the way', () => {
    expect(judged(on(shm().dir('/dev/shm/k', OTHER, 0o700)), withKeys()).owner).toBe('/dev/shm/k belongs to user 1002, not user 1001');
    const above = (uid: number) => shm().dir('/dev/shm/a', uid, 0o755).dir('/dev/shm/a/k', GATE, 0o700).file('/dev/shm/a/k/token', GATE, 0o600);
    expect(judged(on(above(OTHER)), stdio('/dev/shm/a/k/token')).owner).toBe('/dev/shm/a belongs to user 1002');
    for (const uid of [0, GATE]) expect(judged(on(above(uid)), stdio('/dev/shm/a/k/token')), String(uid)).toEqual(PASS);
    const link = (uid: number) => above(GATE).link('/dev/shm/l', '/dev/shm/a', uid);
    expect(judged(on(link(OTHER)), stdio('/dev/shm/l/k/token')).owner).toBe('/dev/shm/l belongs to user 1002');
    expect(judged(on(link(GATE)), stdio('/dev/shm/l/k/token'))).toEqual(PASS);
  });

  it('a link in the chain: the directory it leads to is judged, where it is', () => {
    const asked: (string | number)[] = [];
    expect(judged(on(shm().link('/srv/keys', '/dev/shm'), undefined, asked), stdio('/srv/keys/k/token'))).toEqual(PASS);
    expect([...new Set(asked)]).toEqual(['/dev/shm']);
    const disk = shm(0, 0o1777, '/var/open').link('/srv/keys', '/var/open');
    expect(judged(on(disk), stdio('/srv/keys/k/token')).mode).toBe('/var/open is writable by group or others');
    // The secret's own directory or file is never a link.
    expect(judged(on(shm().link('/srv/keys', '/dev/shm/k')), stdio('/srv/keys/token')).owner).toBe('/srv/keys is a symbolic link');
  });

  it('a mount in the middle: each open directory is judged where it is itself', () => {
    const [tmpfs, open] = [FS_MAGIC.TMPFS_MAGIC, shm(0, 0o1777, '/var/open')];
    expect(judged(on(open, { '/var/open/k': tmpfs }), stdio('/var/open/k/token')).mode).toBe('/var/open is writable by group or others');
    const nested = shm(0, 0o1777, '/dev/shm/m').dir('/dev/shm', 0, 0o1777);
    expect(judged(on(nested, { '/dev/shm': tmpfs, '/dev/shm/m': EXT4, '/dev/shm/m/k': tmpfs }), stdio('/dev/shm/m/k/token')).mode).toBe('/dev/shm/m is writable by group or others');
    expect(judged(on(nested, { '/dev/shm': tmpfs }), stdio('/dev/shm/m/k/token'))).toEqual(PASS);
  });
});

// ─── A path as it is opened ────────────────────────────────────────────────────

describe('EN-12a-10: a path is judged as it is opened: a `..` behind a link leads to the parent of the link\'s target', () => {
  const OPEN = (path: string): string => `${path} has mode 0750; it must have no group or other access`;
  const enforce = { ...enforceFixture(), upstreamCode: ['/opt/up'] };
  /** Each kind of key or credential file, at `path`. */
  const kinds = (path: string): readonly (readonly [string, Record<string, unknown>, readonly string[]])[] => [
    ['fileKeyProvider', deployment({ keys: fileKeyProvider({ path }) }), []],
    ['secretFiles', deployment({ enforce, upstreams: [{ id: 'up', transport: 'stdio', command: '/usr/bin/node', secretFiles: { TOKEN: path } }] }), []],
    ['secretHeaders', deployment({ enforce, upstreams: [{ id: 'web', transport: 'http', url: 'https://tools.example/mcp', secretHeaders: { Authorization: { file: path } } }] }), []],
    ['--secret', deployment(), [path]],
  ];
  const judged = (io: EnforceIo, config: Record<string, unknown>, extraSecrets: readonly string[] = []): { owner: string; mode: string } => {
    const all = runEnforceCheck({ ...inputOf(config), extraSecrets }, io, ['owner', 'mode']);
    const [owner, mode] = all.map((result) => (result.status === 'pass' ? 'pass' : result.detail));
    return { owner: owner!, mode: mode! };
  };
  /** `/srv/cur` leads to `/var/real/in`, so `/srv/cur/../k` is `/var/real/k`; `/srv/k` is beside the link. */
  const linked = (opened: number, folded: number, link = 0): FakeFs =>
    healthy()
      .dir('/opt/up')
      .dir('/var/real/in')
      .link('/srv/cur', '/var/real/in', link)
      .dir('/var/real/k', GATE, opened)
      .file('/var/real/k/keys.json', GATE, 0o600)
      .dir('/srv/k', GATE, folded)
      .file('/srv/k/keys.json', GATE, 0o600);

  it('a key or credential file: the directory the file is opened in is judged, not the one beside the link', () => {
    for (const [what, config, secrets] of kinds('/srv/cur/../k/keys.json')) {
      expect(judged(linked(0o750, 0o700).io(), config, secrets), what).toEqual({ owner: 'pass', mode: OPEN('/var/real/k') });
      expect(judged(linked(0o700, 0o750).io(), config, secrets), what).toEqual({ owner: 'pass', mode: 'pass' });
      expect(judged(linked(0o700, 0o700, OTHER).io(), config, secrets).owner, what).toBe('/srv/cur belongs to user 1002');
    }
  });

  it('a relative key file: below the working directory, its `..` not folded', () => {
    const at = (path: string, fs: FakeFs, cwd = '/srv') => judged(fs.io({ cwd }), deployment({ keys: fileKeyProvider({ path }) }));
    expect(at('cur/../k/keys.json', linked(0o750, 0o700))).toEqual({ owner: 'pass', mode: OPEN('/var/real/k') });
    expect(at('cur/../k/keys.json', linked(0o700, 0o750))).toEqual({ owner: 'pass', mode: 'pass' });
    for (const [path, cwd] of [['k/keys.json', '/srv'], ['./k//keys.json', '/srv'], ['../srv/k/keys.json', '/var'], ['srv/k/keys.json', '/']] as const) {
      expect(at(path, linked(0o700, 0o750), cwd).mode, path).toBe(OPEN('/srv/k'));
      expect(at(path, linked(0o750, 0o700), cwd), path).toEqual({ owner: 'pass', mode: 'pass' });
    }
  });

  it('`secrets` asks about the file system of the relative key file as it is opened', () => {
    const asked: (string | number)[] = [];
    const io: EnforceIo = { ...linked(0o700, 0o700).io({ cwd: '/srv' }), fileSystem: (at) => (asked.push(at), 0xef53) };
    const [result] = runEnforceCheck(inputOf(deployment({ keys: fileKeyProvider({ path: 'cur/../k/keys.json' }) })), io, ['secrets']);
    expect(asked).toEqual(['/srv/cur/../k/keys.json']);
    expect(result!.detail).toContain('the key file /srv/cur/../k/keys.json is on a disk');
  });

  it('the journal: opened at the folded path, which is judged beside the one given; a sink inside it is judged with it', () => {
    const journal = (dir: string, extra: Record<string, unknown> = {}) => deployment({ journal: { dir }, ...extra });
    const fs = (folded: number, above = 0o755): FakeFs =>
      healthy().dir('/var/real/in').link('/srv/j/cur', '/var/real/in').dir('/srv/j', 0, above).dir('/srv/j/journal', GATE, 0o700).file('/srv/j/journal/journal.jsonl', GATE, folded);
    const JSONL = '/srv/j/journal/journal.jsonl has mode 0640; it must have no group or other access';
    const given = '/srv/j/cur/../journal';
    expect(judged(fs(0o600).io(), journal(given))).toEqual({ owner: 'pass', mode: 'pass' });
    expect(judged(fs(0o640).io(), journal(given)).mode).toBe(JSONL);
    expect(judged(fs(0o640).io(), journal(given, { evidence: { sink: fileEvidenceSink({ dir: '/srv/j/journal' }) } })).mode).toBe(JSONL);
    // A folder that only the folded path goes through.
    const deeper = fs(0o600).dir('/srv/j/open', 0, 0o777).dir('/srv/j/open/journal', GATE, 0o700).dir('/var/real/open');
    expect(judged(deeper.io(), journal('/srv/j/cur/../open/journal')).mode).toBe('/srv/j/open is writable by group or others');
    // The one given is still judged, and a path without a `..` is one path.
    expect(judged(fs(0o600).dir('/var/real/journal', OTHER, 0o700).io(), journal(given)).owner).toBe('/var/real/journal belongs to user 1002, not user 1001');
    const places = (dir: string) => gatePathSets({ config: journal(dir), enforce: undefined, gate: FACTS }).private.filter((entry) => entry.kind === 'tree').map((entry) => entry.path);
    expect([places(JOURNAL), places(given)]).toEqual([[JOURNAL], [given, '/srv/j/journal']]);
  });

  describe('with real links', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'mcpack-opened-')));
    afterAll(() => rmSync(base, { recursive: true, force: true }));
    const uid = process.geteuid!();
    /** The real files below `base`; every directory above it root's and closed, whatever this machine's are. */
    const io: EnforceIo = {
      ...HEALTHY_IO,
      pathFacts: { platform: 'linux', wsl: false, uid, cwd: join(base, 'shm') },
      lstat: (path) => (path.startsWith(`${base}/`) ? systemLstat(path) : { type: 'directory', uid: 0, mode: 0o40755 }),
      readlink: systemReadlink,
      readdir: (path) => (path.startsWith(`${base}/`) ? systemReaddir(path) : []),
    };
    const make = (path: string, mode = 0o755): string => {
      mkdirSync(join(base, path), { recursive: true });
      chmodSync(join(base, path), mode);
      return join(base, path);
    };
    const privateOnly = (config: object) => gatePathSets({ config: config as never, enforce: undefined, gate: pathFactsOf(io) }).private;
    const verdict = (config: object) => judgePaths({ private: privateOnly(config), trusted: [] }, { uid }, { platform: 'linux', wsl: false }, io);
    make('shm');
    make('far/in');
    symlinkSync('../far/in', join(base, 'shm', 'cur'));

    it('the key file: the reader opens the one behind the link, and its directory is the one judged', () => {
      for (const [at, mode] of [['far', 0o750], ['shm', 0o700]] as const) {
        make(`${at}/k`, mode);
        writeFileSync(join(base, at, 'k', 'keys.json'), at, { mode: 0o600 });
      }
      const path = `${base}/shm/cur/../k/keys.json`;
      const read = readCheckedFile(path);
      expect('bytes' in read && read.bytes.toString()).toBe('far');
      for (const given of [path, 'cur/../k/keys.json']) {
        expect(verdict(snapshotConfig({ allowAll: true, keys: fileKeyProvider({ path: given }) } as never)), given).toMatchObject({ mode: { kind: 'mode', path: `${base}/far/k`, mode: 0o40750 } });
      }
    });

    it('the journal: made and opened beside the link, and judged there', async () => {
      const dir = `${base}/shm/cur/../journal`;
      const made = await prepareJournalDir(dir, { fileOps: createFileOps() });
      expect([made, existsSync(join(base, 'far', 'journal'))]).toEqual([join(base, 'shm', 'journal'), false]);
      const config = snapshotConfig({ allowAll: true, journal: { dir } } as never);
      expect(verdict(config).mode).toBeUndefined();
      writeFileSync(join(made, 'journal.jsonl'), '', { mode: 0o600 });
      chmodSync(join(made, 'journal.jsonl'), 0o640);
      expect(verdict(config).mode).toMatchObject({ kind: 'mode', path: join(made, 'journal.jsonl') });
    });
  });

  it('a key or credential path that isn\'t a regular file fails `owner`, in the CA file\'s words; a link fails as a private leaf, and `mode` is judged as before', () => {
    const path = '/srv/k/keys.json';
    const not = (at: string): string => `${at} can't be examined (not a regular file)`;
    const withFile = (change: (fs: FakeFs) => FakeFs): EnforceIo => change(linked(0o700, 0o700)).io();
    for (const [what, config, secrets] of kinds(path)) {
      const key = what === 'fileKeyProvider';
      expect(judged(withFile((fs) => fs.dir(path, GATE, 0o700)), config, secrets), what).toEqual({ owner: not(path), mode: 'pass' });
      expect(judged(withFile((fs) => fs.dir(path, GATE, 0o750)), config, secrets), what).toEqual({ owner: not(path), mode: key ? 'pass' : OPEN(path) });
      expect(judged(withFile((fs) => fs.other(path, 'fifo', GATE)), config, secrets), what).toEqual({ owner: not(path), mode: key ? 'pass' : `${path} can't be examined (fifo)` });
      expect(judged(withFile((fs) => fs.other(path, 'socket', GATE)), config, secrets).owner, what).toBe(not(path));
      expect(judged(withFile((fs) => fs.link(path, '/srv/k', GATE)), config, secrets), what).toEqual({ owner: `${path} is a symbolic link`, mode: 'pass' });
    }
    for (const [what, config, secrets] of kinds(`${path}/`)) expect(judged(linked(0o700, 0o700).io(), config, secrets).owner, what).toBe(not(`${path}/`));
    // The type is that of what is opened: behind a link, a `..` isn't folded here either.
    const behind = '/srv/cur/../k/keys.json';
    for (const [what, config, secrets] of kinds(behind)) {
      expect(judged(withFile((fs) => fs.dir('/var/real/k/keys.json', GATE, 0o700)), config, secrets).owner, what).toBe(not(behind));
      expect(judged(withFile((fs) => fs.dir(path, GATE, 0o700)), config, secrets).owner, what).toBe('pass');
    }
    // Any other private path may be a directory.
    expect(judged(withFile((fs) => fs.dir(path, GATE, 0o700)), deployment({ enforce: { ...enforceFixture(), paths: [path] } }))).toEqual({ owner: 'pass', mode: 'pass' });
  });
});

// ─── The system's readers ──────────────────────────────────────────────────────

describe('21A-fix19: a finding names the missing argument its entry is judged for (amendment of 2026-12-22)', () => {
  const missingArgument = { upstream: 'files', index: 2, path: '/data/out.json' } as const;
  const belowIt = '; upstream "files" args[2] (/data/out.json) would be created below it: use a folder owned by the gate\'s user that no one else can write to';
  const nearest = { path: '/data', kind: 'leaf', missingArgument } as const;
  const below = { path: '/data/out.json', kind: 'leaf', mayBeMissing: true, missingArgument } as const;
  const DARWIN = { platform: 'darwin' } as const;
  const write = [' 0: group:staff allow add_file'];

  it('each of the four findings, from the trusted set and the private set; the details add the argument', () => {
    const swapped = judge(new FakeFs().dir('/data', OTHER, 0o777), { trusted: [nearest] });
    expect(swapped).toEqual({
      paths: 1,
      owner: { kind: 'owner', path: '/data', uid: OTHER, expected: 'root', missingArgument },
      mode: { kind: 'writable', path: '/data', missingArgument },
    });
    expect(ownerDetail(swapped.owner!)).toBe(`/data belongs to user 1002, not root${belowIt}`);
    expect(modeDetail(swapped.mode!)).toBe(`/data is writable by group or others${belowIt}`);
    const component = judge(new FakeFs().dir('/data', OTHER, 0o777), { private: [below] });
    expect(component).toEqual({
      paths: 0,
      owner: { kind: 'component', path: '/data', uid: OTHER, missingArgument },
      mode: { kind: 'writable', path: '/data', missingArgument },
    });
    expect(ownerDetail(component.owner!)).toBe(`/data belongs to user 1002${belowIt}`);
    const listed = new FakeFs().dir('/data');
    listed.acls.set('/data', write);
    const acl = judge(listed, { trusted: [nearest] }, DARWIN).mode!;
    expect(acl).toEqual({ kind: 'acl', path: '/data', missingArgument });
    expect(modeDetail(acl)).toBe(`/data has an ACL entry allowing another user or group${belowIt}`);
    // A link above it (swapped in since the `upstream` check resolved the path).
    const link = judge(new FakeFs().dir('/real').link('/data', '/real', OTHER), { trusted: [nearest] });
    expect(link.owner).toEqual({ kind: 'component', path: '/data', uid: OTHER, missingArgument });
  });

  it('21A-fix20: an argument that isn\'t a plain path has none to show: the details add its place alone', () => {
    const place = { missingArgument: { upstream: 'files', index: 2 } } as const;
    const bare = '; upstream "files" args[2] would be created below it: use a folder owned by the gate\'s user that no one else can write to';
    const root = judge(new FakeFs().dir('/data', OTHER, 0o777), { trusted: [{ path: '/data', kind: 'leaf', ...place }] });
    expect(ownerDetail(root.owner!)).toBe(`/data belongs to user 1002, not root${bare}`);
    expect(modeDetail(root.mode!)).toBe(`/data is writable by group or others${bare}`);
    const gate = judge(new FakeFs().dir('/data', OTHER, 0o777), { private: [{ path: '/data/a=SECRET', kind: 'leaf', mayBeMissing: true, ...place }] });
    expect(ownerDetail(gate.owner!)).toBe(`/data belongs to user 1002${bare}`);
    expect(modeDetail(gate.mode!)).toBe(`/data is writable by group or others${bare}`);
    const listed = new FakeFs().dir('/data');
    listed.acls.set('/data', write);
    expect(modeDetail(judge(listed, { trusted: [{ path: '/data', kind: 'leaf', ...place }] }, DARWIN).mode!)).toBe(
      `/data has an ACL entry allowing another user or group${bare}`,
    );
  });

  it('only while its entry is judged: the entry before keeps the finding, and the entry after isn\'t named', () => {
    const open = (): FakeFs => new FakeFs().dir('/data', 0, 0o777).file('/data/other');
    expect(judge(open(), { trusted: [{ path: '/data/other', kind: 'leaf' }, nearest] }).mode).toEqual({ kind: 'writable', path: '/data' });
    const after = new FakeFs().dir('/data').file('/etc/x', 0, 0o666);
    expect(judge(after, { trusted: [nearest, { path: '/etc/x', kind: 'leaf' }] }).mode).toEqual({ kind: 'writable', path: '/etc/x' });
    const tree = new FakeFs().dir('/data').file('/code/x', 0, 0o666);
    expect(judge(tree, { trusted: [{ path: '/code', kind: 'tree' }, nearest] }).mode).toEqual({ kind: 'writable', path: '/code/x' });
  });

  it('a private entry with no missing argument isn\'t named after an earlier private entry that had one', () => {
    const fs = new FakeFs().dir('/var/g', GATE, 0o755).dir('/x775', 0, 0o775).file('/x775/data', GATE, 0o600);
    const earlier = { path: '/var/g/new', kind: 'leaf', mayBeMissing: true, missingArgument: { upstream: 'files', index: 2, path: '/var/g/new' } } as const;
    expect(judge(fs, { private: [earlier, { path: '/x775/data', kind: 'leaf' }] }).mode).toEqual({ kind: 'writable', path: '/x775' });
  });

  it('an ACL finding belongs to the entry whose test is kept: the first, unless a private path\'s outranks it', () => {
    const fs = (): FakeFs => {
      const made = new FakeFs().dir('/data', GATE, 0o700).file('/data/other', GATE, 0o600);
      made.acls.set('/data', write);
      return made;
    };
    const other = { path: '/data/other', kind: 'leaf' } as const;
    expect(judge(fs(), { private: [below, other] }, DARWIN).mode).toEqual({ kind: 'acl', path: '/data', missingArgument });
    expect(judge(fs(), { private: [other, below] }, DARWIN).mode).toEqual({ kind: 'acl', path: '/data' });
    expect(judge(fs(), { private: [below, { path: '/data', kind: 'leaf' }] }, DARWIN).mode).toEqual({ kind: 'acl', path: '/data' });
  });

  it('a path created since: a failure of the path itself, or an ACL that can\'t be listed, keeps the signed text', () => {
    const created = new FakeFs().dir('/data', GATE, 0o755).file('/data/out.json', OTHER, 0o644);
    expect(judge(created, { private: [below] })).toEqual({
      paths: 1,
      owner: { kind: 'owner', path: '/data/out.json', uid: OTHER, expected: GATE },
      mode: { kind: 'mode', path: '/data/out.json', mode: 0o100644 },
    });
    const unlisted = new FakeFs().dir('/data');
    unlisted.acls.set('/data', 'unreadable');
    expect(judge(unlisted, { trusted: [nearest] }, DARWIN).mode).toEqual({ kind: 'acl-unlisted', path: '/data' });
    // An ACL on the path itself, which is queued after the path is found.
    const listed = new FakeFs().dir('/data', GATE, 0o755).file('/data/out.json', GATE, 0o600);
    listed.acls.set('/data/out.json', write);
    expect(judge(listed, { private: [below] }, DARWIN).mode).toEqual({ kind: 'acl', path: '/data/out.json' });
  });
});

describe('EN-12a-8: the real readers (a temporary tree; ownership not judged)', () => {
  const base = mkdtempSync(join(tmpdir(), 'mcpack-paths-'));
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it('lstat types, readlink, readdir, a name that isn\'t UTF-8, text files and errors', async () => {
    mkdirSync(join(base, 'dir'));
    writeFileSync(join(base, 'file'), 'x');
    symlinkSync('file', join(base, 'link'));
    execFileSync('mkfifo', [join(base, 'fifo')]);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(join(base, 'sock'), resolve));
    try {
      const types = Object.fromEntries(['dir', 'file', 'link', 'fifo', 'sock'].map((name) => [name, (systemLstat(join(base, name)) as PathStat).type]));
      expect(types).toEqual({ dir: 'directory', file: 'file', link: 'symlink', fifo: 'fifo', sock: 'socket' });
      const stat = systemLstat(join(base, 'file')) as PathStat;
      expect(stat.uid).toBe(process.geteuid!());
      expect(octal(stat.mode)).toMatch(/^0[0-7]{3}$/);
      expect(stat.ino).toMatch(/^\d+$/);
      expect((systemLstat('/dev/null') as PathStat).type).toBe('character');
      expect(systemLstat(join(base, 'missing'))).toEqual({ error: 'ENOENT' });
      expect(systemReadlink(join(base, 'link'))).toBe('file');
      expect(systemReadlink(join(base, 'file'))).toEqual({ error: 'EINVAL' });
      expect([...(systemReaddir(base) as string[])].sort()).toEqual(['dir', 'fifo', 'file', 'link', 'sock']);
      expect(systemReaddir(join(base, 'file'))).toEqual({ error: 'ENOTDIR' });
      expect(systemText(join(base, 'file'))).toBe('x');
      expect(systemText(join(base, 'missing'))).toEqual({ error: 'ENOENT' });
      if (process.platform === 'linux') {
        const odd = join(base, 'odd');
        mkdirSync(odd);
        writeFileSync(Buffer.concat([Buffer.from(`${odd}/`), Buffer.from([0xff, 0xfe])]), '');
        symlinkSync(Buffer.from([0x2f, 0xff]) as unknown as string, join(base, 'oddlink'));
        writeFileSync(join(base, 'oddtext'), Buffer.from([0xff]));
        expect(systemReaddir(odd)).toEqual({ error: 'EILSEQ' });
        expect(systemReadlink(join(base, 'oddlink'))).toEqual({ error: 'EILSEQ' });
        expect(systemText(join(base, 'oddtext'))).toEqual({ error: 'EILSEQ' });
        expect(typeof systemMountinfo()).toBe('string');
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('pathIo defaults each member to the system, and pathFactsOf reads the process', () => {
    const io = pathIo({});
    expect(io.lstat).toBe(systemLstat);
    expect(io.readlink).toBe(systemReadlink);
    expect(io.readdir).toBe(systemReaddir);
    expect(io.mountinfo).toBe(systemMountinfo);
    expect(io.macAcls).toBe(queryMacAcls);
    const facts = pathFactsOf({});
    expect(facts).toMatchObject({ platform: process.platform, uid: process.geteuid!(), execPath: process.execPath, cwd: process.cwd() });
    expect(facts.packageDir).toBe(posix.resolve(ROOT));
    expect(pathFactsOf({ pathFacts: { platform: 'darwin' } }).wsl).toBe(false);
    expect(pathFactsOf({ pathFacts: { uid: undefined } }).uid).toBeUndefined();
  });

  it('a real walk of a private temporary tree, as its own user', () => {
    const tree = join(base, 'private');
    mkdirSync(tree, { mode: 0o700 });
    writeFileSync(join(tree, 'a'), 'x', { mode: 0o600 });
    const verdicts = judgePaths({ private: [{ path: tree, kind: 'tree' }], trusted: [] }, { uid: process.geteuid!() }, { platform: process.platform, wsl: false });
    // Whatever the components above it are, the tree itself was read: its file is never the finding.
    expect(JSON.stringify(verdicts)).not.toContain(`${tree}/a`);
    expect(verdicts.paths).toBe(1);
  });
});

const statOf = (path: string) => lstatSync(path);

describe('EN-12b-1: readCheckedFile, the one way a file MCPack trusts is read (draft §1.4, "Each path", last sentence)', () => {
  const base = mkdtempSync(join(tmpdir(), 'mcpack-rcf-'));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  const file = (name: string, mode: number, text = 'x'): string => {
    const path = join(base, `rcf-${name}`);
    writeFileSync(path, text, { mode });
    chmodSync(path, mode);
    return path;
  };

  it('returns the bytes of a regular file this user owns with no group or other access', () => {
    const read = readCheckedFile(file('good', 0o600, 'hello'));
    expect('bytes' in read && read.bytes.toString('utf8')).toBe('hello');
    expect(ownFinding(statOf(file('also', 0o400)))).toBeUndefined();
  });

  it('names why not: a link, a directory, any group or other bit, another user', () => {
    const target = file('target', 0o600);
    const link = join(base, 'rcf-link');
    symlinkSync(target, link);
    expect(readCheckedFile(link)).toEqual({ kind: 'symlink' });
    const dangling = join(base, 'rcf-dangling');
    symlinkSync(join(base, 'rcf-nowhere'), dangling);
    expect(readCheckedFile(dangling)).toEqual({ kind: 'symlink' });
    const folder = join(base, 'rcf-folder');
    mkdirSync(folder, { mode: 0o700 });
    expect(readCheckedFile(folder)).toEqual({ kind: 'type' });
    for (const mode of [0o640, 0o604, 0o620, 0o602, 0o660, 0o666, 0o644]) {
      expect(readCheckedFile(file(`m${mode.toString(8)}`, mode))).toEqual({ kind: 'mode', mode });
    }
    const stats = statOf(target);
    expect(ownFinding({ ...stats, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, mode: 0o100600, uid: process.getuid!() + 1 })).toEqual({
      kind: 'owner',
      uid: process.getuid!() + 1,
    });
  });

  it('judges a directory as a directory, and does not judge the owner where the platform has no user ID', () => {
    const folder = join(base, 'rcf-dir');
    mkdirSync(folder, { mode: 0o700 });
    expect(ownFinding(statOf(folder), true)).toBeUndefined();
    expect(ownFinding(statOf(folder))).toEqual({ kind: 'type' });
    chmodSync(folder, 0o750);
    expect(ownFinding(statOf(folder), true)).toEqual({ kind: 'mode', mode: 0o750 });
    const original = process.getuid;
    (process as { getuid?: unknown }).getuid = undefined;
    try {
      expect(ownFinding({ ...statOf(folder), isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, mode: 0o100600, uid: 123456 })).toBeUndefined();
    } finally {
      (process as { getuid?: unknown }).getuid = original;
    }
  });

  it('reads at most maxBytes + 1, and lets a missing file throw its own error', () => {
    const big = file('big', 0o600, 'abcdefghij');
    const read = readCheckedFile(big, { maxBytes: 4 });
    expect('bytes' in read && read.bytes.toString('utf8')).toBe('abcde');
    expect(() => readCheckedFile(join(base, 'rcf-absent'))).toThrow(/ENOENT/);
    expect(isLinkRefusal({ code: 'ELOOP' })).toBe(true);
    expect(isLinkRefusal({ code: 'EMLINK' })).toBe(true);
    expect(isLinkRefusal({ code: 'ENOENT' })).toBe(false);
    expect(isLinkRefusal(null)).toBe(false);
  });
});
