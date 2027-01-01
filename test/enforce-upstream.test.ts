/**
 * The `upstream` check (21A-13b; contracts draft §1.3 "A proxy upstream's launch chain", §1.4 row `upstream` and "The
 * trusted set", §1.6's details, §1.11's EN list for the check). Every read goes through the seam (§1.10): a fixture
 * tree of fake `lstat` results and command headers built here at run time, never a real system binary's contents or
 * this machine's ownership. The real header read is covered at the end on a temporary directory.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { HEADER_BYTES, nativeHeader, systemCommandHeader } from '../src/enforce/binary.js';
import { CHECK_IDS, runEnforceCheck } from '../src/enforce/check.js';
import type { EnforceCheckInput, EnforceCheckResult } from '../src/enforce/check.js';
import { knowsDisableSigusr1 } from '../src/enforce/node-options.js';
import { NO_ENTRY_POINT, UPSTREAM_DETAIL, judgeUpstreams, upstreamResult } from '../src/enforce/checks/upstream.js';
import { readEnforceConfig } from '../src/enforce/config.js';
import type { EnforceIo } from '../src/enforce/io.js';
import { gatePathSets, PATH_CONTRIBUTORS, upstreamLaunch } from '../src/enforce/paths.js';
import type { PathFacts } from '../src/enforce/paths.js';
import { REFUSED_PROGRAMS, refusedProgram } from '../src/enforce/refused-names.js';
import { watchLine } from '../src/enforce/report.js';
import type { PathError, PathType } from '../src/enforce/walk.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { startProxy } from '../src/proxy.js';
import type { EnforceConfig, MCPackProxyConfig, ToolDefinition } from '../src/types.js';
import { HEALTHY_IO, PROXY_FIXTURES, enforceFixture } from './support/enforce.js';
import { memoryKeys } from './support/memory-keys.js';

/** At least 30 s for a test that starts a process (project rule). */
const SPAWN_TIMEOUT = 30_000;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// ─── Headers, built at run time ────────────────────────────────────────────────

interface ElfParts {
  readonly cls?: number;
  readonly data?: number;
  readonly version?: number;
  readonly type?: number;
  readonly machine?: number;
  readonly big?: boolean;
}

/** An ELF header's first bytes, 64-bit little-endian x86-64 executable unless a part says otherwise. */
function elfWith(parts: ElfParts = {}): Uint8Array {
  const bytes = new Uint8Array(64);
  const view = new DataView(bytes.buffer);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, parts.cls ?? 2, parts.data ?? 1, parts.version ?? 1]);
  const little = !parts.big;
  view.setUint16(16, parts.type ?? 2, little);
  view.setUint16(18, parts.machine ?? 62, little);
  return bytes;
}

/** A thin 64-bit Mach-O header (little-endian), an executable for arm64 unless a part says otherwise. */
function thinMachO(cpu = 0x0100000c, fileType = 2, magic = 0xfeedfacf): Uint8Array {
  const bytes = new Uint8Array(32);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, magic, true);
  view.setUint32(4, cpu, true);
  view.setUint32(12, fileType, true);
  return bytes;
}

/** A universal file: this magic, a count and one entry per cputype, big-endian. */
function fat(cpus: readonly number[], magic = 0xcafebabe, count = cpus.length): Uint8Array {
  const size = magic === 0xcafebabf ? 32 : 20;
  const bytes = new Uint8Array(1024);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, magic, false);
  view.setUint32(4, count, false);
  cpus.forEach((cpu, index) => view.setUint32(8 + index * size, cpu, false));
  return bytes;
}

/** An executable the running machine accepts (Linux: its ELF; macOS: its thin Mach-O). */
function elf(): Uint8Array {
  const arch = process.arch;
  if (process.platform === 'darwin') return thinMachO(arch === 'arm64' ? 0x0100000c : 0x01000007);
  const machines: Record<string, number> = { x64: 62, arm64: 183, ia32: 3, arm: 40, ppc64: 21, s390x: 22, riscv64: 243, loong64: 258 };
  const narrow = arch === 'ia32' || arch === 'arm';
  return elfWith({ cls: narrow ? 1 : 2, data: os.endianness() === 'LE' ? 1 : 2, big: os.endianness() === 'BE', machine: machines[arch] });
}

/** A Mach-O header with this magic number, written in this byte order. */
function machO(magic: number, littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, magic, littleEndian);
  return bytes;
}

/** A script: `#!` and a line. */
function script(): Uint8Array {
  return new TextEncoder().encode('#!/bin/sh\nexec "$@"\n');
}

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
}

/** Paths to fake `lstat` results, links to their targets, files to their first bytes; anything missing is `ENOENT`. */
class FakeFs {
  readonly nodes = new Map<string, FakeNode>();
  readonly lstatErrors = new Map<string, string>();
  readonly readlinkErrors = new Map<string, string>();
  readonly headers = new Map<string, Uint8Array | PathError>();
  readonly lstats: string[] = [];
  readonly headerReads: string[] = [];

  constructor() {
    this.nodes.set('/', { type: 'directory', uid: 0, mode: TYPE_BITS.directory | 0o755 });
  }

  private put(path: string, type: PathType, uid: number, perm: number, target?: string): this {
    for (let at = posix.dirname(path); !this.nodes.has(at); at = posix.dirname(at)) this.put(at, 'directory', 0, 0o755);
    this.nodes.set(path, { type, uid, mode: TYPE_BITS[type] | perm, ...(target === undefined ? {} : { target }) });
    return this;
  }

  dir(path: string, uid = 0, perm = 0o755): this {
    return this.put(path, 'directory', uid, perm);
  }

  file(path: string, uid = 0, perm = 0o644): this {
    return this.put(path, 'file', uid, perm);
  }

  /** A root-owned executable starting with `bytes` (an ELF header by default). */
  program(path: string, bytes: Uint8Array = elf(), uid = 0): this {
    this.headers.set(path, bytes);
    return this.put(path, 'file', uid, 0o755);
  }

  link(path: string, target: string, uid = 0): this {
    return this.put(path, 'symlink', uid, 0o777, target);
  }

  other(path: string, type: PathType, uid = 0): this {
    return this.put(path, type, uid, 0o600);
  }

  io(facts: Partial<PathFacts> = {}): EnforceIo {
    return {
      // The account, sudo and launcher reads' healthy answers: this file judges the paths and the upstream alone.
      ...HEALTHY_IO,
      pathFacts: { ...FACTS, ...facts },
      lstat: (path) => {
        this.lstats.push(path);
        const error = this.lstatErrors.get(path);
        if (error !== undefined) return { error };
        const node = this.nodes.get(path);
        return node === undefined ? { error: 'ENOENT' } : { type: node.type, uid: node.uid, mode: node.mode };
      },
      readlink: (path) => {
        const error = this.readlinkErrors.get(path);
        if (error !== undefined) return { error };
        return this.nodes.get(path)?.target ?? { error: 'EINVAL' };
      },
      readdir: (path) => {
        if (!this.nodes.has(path)) return { error: 'ENOENT' };
        return [...this.nodes.keys()].filter((key) => key !== '/' && posix.dirname(key) === path).map((key) => posix.basename(key));
      },
      commandHeader: (path) => {
        this.headerReads.push(path);
        return this.headers.get(path) ?? script();
      },
    };
  }
}

// ─── §1.3's matching configuration ─────────────────────────────────────────────

const GATE = 1001;
const AGENT = 1991;
const PACKAGE = '/opt/mcpack-gate/node_modules/@llvs/mcpack';

const FACTS: PathFacts = Object.freeze({
  platform: 'linux',
  wsl: false,
  uid: GATE,
  execPath: '/usr/bin/node',
  cwd: '/srv/mcpack-gate',
  packageDir: PACKAGE,
});

/** The draft's `config.enforce` for a proxy gate (§1.3, "The matching configuration"), as printed. */
const REFERENCE: EnforceConfig = {
  launcher: {
    wrapper: '/usr/local/sbin/mcpack-gate-launcher',
    cwd: '/srv/mcpack-gate',
    command: ['/usr/bin/node', '/opt/mcpack-gate/gate.mjs'],
    env: { PATH: '/usr/bin:/bin', HOME: '/srv/mcpack-gate' },
  },
  paths: ['/srv/mcpack-gate/gate.config.json'],
  upstreamCode: ['/opt/mcpack-upstream'],
  declaration: {
    noAgentRunsAsGateUser: true,
    agentCannotBecomeGateUser: true,
    startedOnlyThroughLauncher: true,
    toolsCannotActAsGateUser: true,
    approvalsFromElsewhere: true,
    noSecretReadableFromDisk: true,
    stdioServersTrustedAsGate: true,
  },
};

/** The draft's upstream entry (its `secretFiles` are 21A-13a's, judged elsewhere). */
const UPSTREAM = Object.freeze({ id: 'files', transport: 'stdio', command: '/usr/bin/node', args: ['/opt/mcpack-upstream/server.js'] });

/** A machine where §1.3's configuration passes every path check: Node, the launcher, the gate's code, the upstream's code. */
function healthy(): FakeFs {
  const fs = new FakeFs();
  fs.program('/usr/bin/node').link('/bin', 'usr/bin');
  fs.program('/usr/local/sbin/mcpack-gate-launcher', script());
  fs.file('/opt/mcpack-gate/gate.mjs').file(`${PACKAGE}/package.json`).file(`${PACKAGE}/dist/index.js`);
  // The gate's working directory and HOME are root's (HOME's CommonJS folders are trusted paths, 21A-12a); its own files
  // there, and a private directory, are the gate user's.
  fs.dir('/srv/mcpack-gate').file('/srv/mcpack-gate/gate.config.json', GATE, 0o600).dir('/srv/mcpack-gate/private', GATE, 0o700);
  fs.file('/opt/mcpack-upstream/server.js').file('/opt/mcpack-upstream/package.json').file('/opt/mcpack-upstream/lib/tools.mjs');
  for (const name of ['timeout', 'nice', 'env', 'python3.12']) fs.program(`/usr/bin/${name}`);
  fs.link('/usr/bin/python3', 'python3.12');
  fs.program('/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2');
  fs.dir('/home/agent', AGENT, 0o755).file('/home/agent/server.js', AGENT).file('/home/agent/notes.txt', AGENT);
  return fs;
}

/** The check's input: a proxy deployment with these upstreams, and `config.enforce` (`'watch'`: none). */
function inputOf(upstreams: unknown, enforce: EnforceConfig | 'watch' = REFERENCE): EnforceCheckInput {
  return { enforce: enforce === 'watch' ? undefined : readEnforceConfig(enforce), developerApprover: undefined, config: { upstreams } };
}

/** `config.enforce` with another `upstreamCode` (undefined: none). */
function withCode(upstreamCode: string[] | undefined): EnforceConfig {
  const { upstreamCode: _, ...rest } = REFERENCE;
  return upstreamCode === undefined ? rest : { ...rest, upstreamCode };
}

interface Outcome {
  readonly upstream: string;
  readonly owner: string;
  readonly mode: string;
}

/** Each of the three verdicts as a word or a detail, for one upstream entry (§1.3's with `over`). */
function judge(fs: FakeFs, over: Record<string, unknown> = {}, enforce: EnforceConfig = REFERENCE, facts: Partial<PathFacts> = {}): Outcome {
  const results = runEnforceCheck(inputOf([{ ...UPSTREAM, ...over }], enforce), fs.io(facts));
  const word = (id: (typeof CHECK_IDS)[number]): string => {
    const result = results[CHECK_IDS.indexOf(id)]!;
    return result.status === 'pass' ? 'pass' : result.detail;
  };
  return { upstream: word('upstream'), owner: word('owner'), mode: word('mode') };
}

const PASS: Outcome = { upstream: 'pass', owner: 'pass', mode: 'pass' };

const D = UPSTREAM_DETAIL;

// The draft's amendments of 2026-12-22 (21A-fix19, 21A-fix20), written out: what a missing argument's failure says; the
// path only when the argument is a plain absolute path.
const FIX = "use a folder owned by the gate's user that no one else can write to";
/** Text 1 (`upstream`): the nearest existing directory `dir` is user `uid`'s. */
const createdIn = (id: string, index: number, path: string | undefined, dir: string, uid = AGENT): string =>
  `upstream "${id}": args[${index}]${path === undefined ? '' : ` (${path})`} would be created in ${dir}, which belongs to user ${uid}: ${FIX}`;
/** Text 2 (`mode`, `owner`): what follows §1.6's text. */
const createdBelow = (id: string, index: number, path?: string): string =>
  `; upstream "${id}" args[${index}]${path === undefined ? '' : ` (${path})`} would be created below it: ${FIX}`;

// ─── The texts ─────────────────────────────────────────────────────────────────

describe('EN-13b-0: §1.6\'s texts for upstream, word for word', () => {
  it('each detail, with its placeholders filled', () => {
    expect(D.noCode).toBe("config.enforce.upstreamCode isn't given; a proxy deployment needs it in enforce mode");
    expect(D.relative('files', 'node')).toBe('upstream "files": its command node isn\'t an absolute path');
    expect(D.unsupported('files', '/x')).toBe('upstream "files" runs /x, which isn\'t Node or a native executable inside config.enforce.upstreamCode');
    expect(D.notNamed('files', '/x')).toBe('upstream "files" runs /x, which config.enforce.upstreamCode doesn\'t name itself');
    expect(D.refused('files', '/x')).toBe('upstream "files" runs /x, an interpreter, launcher or process wrapper MCPack refuses in enforce mode');
    expect(D.option('files', '-e')).toBe('upstream "files": Node option -e isn\'t on the allow-list');
    expect(D.entry('files', '/x')).toBe('upstream "files": its entry point /x isn\'t inside config.enforce.upstreamCode');
    expect(D.argument('files', '/x', 7)).toBe('upstream "files": its argument /x belongs to user 7');
    expect(D.missingArgument('files', 2, '/x/y', '/x', 7)).toBe(
      'upstream "files": args[2] (/x/y) would be created in /x, which belongs to user 7: use a folder owned by the gate\'s user that no one else can write to',
    );
    expect(D.env('files', 'NODE_OPTIONS')).toBe('upstream "files": env names NODE_OPTIONS, a launch-sensitive variable');
    expect(D.unexaminable('files', '/x', 'EACCES')).toBe('upstream "files": /x can\'t be examined (EACCES)');
    expect(Object.isFrozen(D)).toBe(true);
  });
});

// ─── Identification ────────────────────────────────────────────────────────────

describe('EN-13b-1: positively identified, never inferred (§1.3)', () => {
  it('§1.3\'s matching configuration passes upstream, owner and mode', () => {
    expect(judge(healthy())).toEqual(PASS);
  });

  it('not a proxy deployment: upstream passes and adds nothing, whatever config.enforce says', () => {
    const fs = healthy();
    for (const input of [
      { enforce: readEnforceConfig(REFERENCE), developerApprover: undefined, config: {} },
      { enforce: undefined, developerApprover: undefined },
    ] as EnforceCheckInput[]) {
      expect(runEnforceCheck(input, fs.io())[CHECK_IDS.indexOf('upstream')]).toEqual({ id: 'upstream', status: 'pass', detail: '' });
      expect(upstreamLaunch(input, fs.io())).toEqual({ failure: undefined, trusted: [], private: [] });
    }
  });

  it('config.enforce.upstreamCode not given fails, in enforce mode and in watch mode\'s report', () => {
    expect(judge(healthy(), {}, withCode(undefined)).upstream).toBe(D.noCode);
    const watch = runEnforceCheck(inputOf([UPSTREAM], 'watch'), healthy().io());
    expect(watch[CHECK_IDS.indexOf('upstream')]).toEqual({ id: 'upstream', status: 'fail', detail: D.noCode });
    expect(watchLine(watch, 'none')).toContain(`upstream fail (${D.noCode})`);
  });

  it('a relative or bare command fails, before anything is read', () => {
    for (const command of ['node', './node', 'bin/node', '']) {
      const fs = healthy();
      expect(judge(fs, { command }).upstream, command).toBe(D.relative('files', command === '' ? '""' : command));
      expect(fs.headerReads).toEqual([]);
    }
    expect(judge(healthy(), { command: 7 }).upstream).toBe(D.relative('files', '""'));
  });

  it('the Node form: the gate\'s own Node, by its path or a link to it, with no header read', () => {
    const fs = healthy().link('/usr/local/bin/node', '/usr/bin/node');
    expect(judge(fs, { command: '/usr/local/bin/node' })).toEqual(PASS);
    expect(fs.headerReads).toEqual([]);
  });

  it('a Node other than the gate\'s must be named itself: the gate\'s own Node elsewhere isn\'t execPath', () => {
    // The process's Node is /opt/node22/bin/node; /usr/bin/node is another Node, which upstreamCode doesn't name.
    const fs = healthy().program('/opt/node22/bin/node');
    expect(judge(fs, {}, REFERENCE, { execPath: '/opt/node22/bin/node' }).upstream).toBe(D.notNamed('files', '/usr/bin/node'));
    // The gate's Node missing: nothing is the gate's, so the same.
    expect(judge(healthy(), {}, REFERENCE, { execPath: '/opt/gone/bin/node' }).upstream).toBe(D.notNamed('files', '/usr/bin/node'));
  });

  it('a second Node named itself: passes with a root-owned <prefix>/lib/node, fails when an agent can write it', () => {
    const second = withCode(['/opt/mcpack-upstream', '/opt/node20/bin/node']);
    const fs = (): FakeFs => healthy().program('/opt/node20/bin/node');
    expect(judge(fs().dir('/opt/node20/lib/node'), { command: '/opt/node20/bin/node' }, second)).toEqual(PASS);
    expect(judge(fs(), { command: '/opt/node20/bin/node' }, second)).toEqual(PASS); // absent: nothing to judge
    expect(judge(fs().dir('/opt/node20/lib/node', AGENT), { command: '/opt/node20/bin/node' }, second).owner).toBe(
      `/opt/node20/lib/node belongs to user ${AGENT}, not root`,
    );
    expect(judge(fs().dir('/opt/node20/lib/node', 0, 0o777), { command: '/opt/node20/bin/node' }, second).mode).toMatch(/^\/opt\/node20\/lib\/node /);
    // Named only through its directory, it isn't named itself.
    expect(judge(fs(), { command: '/opt/node20/bin/node' }, withCode(['/opt/mcpack-upstream', '/opt/node20'])).upstream).toBe(
      D.notNamed('files', '/opt/node20/bin/node'),
    );
    // Named itself but not native (a script called `node`): not another Node installation.
    const fake = healthy().program('/opt/node20/bin/node', script());
    expect(judge(fake, { command: '/opt/node20/bin/node' }, second).upstream).toBe(D.unsupported('files', '/opt/node20/bin/node'));
  });

  it('the native form: a native file named itself passes; inside a listed directory but not named itself, it fails', () => {
    const fs = (): FakeFs => healthy().program('/opt/mcpack-upstream/bin/files-server');
    const command = '/opt/mcpack-upstream/bin/files-server';
    expect(judge(fs(), { command, args: ['--stdio'] }, withCode(['/opt/mcpack-upstream', command]))).toEqual(PASS);
    expect(judge(fs(), { command, args: ['--stdio'] }).upstream).toBe(D.notNamed('files', command));
    // Its directory joins the code trees: an agent's file beside it fails owner.
    const sibling = fs().file('/opt/mcpack-upstream/bin/plugin.so', AGENT);
    expect(judge(sibling, { command, args: [] }, withCode(['/opt/mcpack-upstream', command])).owner).toBe(
      `/opt/mcpack-upstream/bin/plugin.so belongs to user ${AGENT}, not root`,
    );
  });

  it('a header: this machine\'s executable is native; a script, text, a short file or another machine\'s executable is not', () => {
    const command = '/opt/tools/files-server';
    const named = withCode(['/opt/mcpack-upstream', command]);
    const other = process.platform === 'darwin' ? machO(0xfeedface, true) : elfWith({ machine: process.arch === 'arm64' ? 62 : 183 });
    const headers: Array<[Uint8Array, string]> = [
      [elf(), 'pass'],
      [script(), D.unsupported('files', command)],
      [new TextEncoder().encode('console.log(1)\n'), D.unsupported('files', command)],
      [Uint8Array.from([0x7f, 0x45, 0x4c]), D.unsupported('files', command)],
      [new Uint8Array(0), D.unsupported('files', command)],
      [other, D.wrongMachine('files', command, process.platform === 'darwin' ? 'arm64 Mach-O' : `${process.arch === 'arm64' ? 'AArch64' : 'x86-64'} ELF`)],
    ];
    for (const [bytes, expected] of headers) {
      const fs = healthy().program(command, bytes);
      expect(judge(fs, { command, args: [] }, named).upstream, Buffer.from(bytes.slice(0, 4)).toString('hex')).toBe(expected);
    }
    // Not native and not named: the header decides the detail.
    expect(judge(healthy().program(command, script()), { command, args: [] }).upstream).toBe(D.unsupported('files', command));
  });

  it('the second-Node rule: a file named node must have this machine\'s header, a script or another machine\'s is refused', () => {
    const second = withCode(['/opt/mcpack-upstream', '/opt/node20/bin/node']);
    // Another machine's executable, in this system's own format: a Mach-O for the other cputype on macOS.
    const other = process.platform === 'darwin' ? thinMachO(process.arch === 'arm64' ? 0x01000007 : 0x0100000c) : elfWith({ machine: 0xffff });
    const wrong = healthy().program('/opt/node20/bin/node', other);
    expect(judge(wrong, { command: '/opt/node20/bin/node' }, second).upstream).toMatch(/isn't an executable for this machine/);
  });
});

// ─── The refused names ─────────────────────────────────────────────────────────

/**
 * The refused list as the draft names it (§1.3, "The native form") with the board's additions of 2026-12-16 (decision
 * Q1), one row per category. A later addition is a line in `src/enforce/refused-names.ts` and its names here.
 */
const DRAFT_REFUSED: Readonly<Record<keyof typeof REFUSED_PROGRAMS, readonly string[]>> = {
  shells: ['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish', 'ash', 'mksh', 'csh', 'tcsh', 'rbash', 'pwsh'],
  env: ['env'],
  interpreters: ['python*', 'pypy*', 'ruby*', 'perl*', 'php*', 'java', 'lua*', 'Rscript', 'tclsh*', 'awk', 'gawk', 'mawk', 'nawk'],
  javascriptRuntimes: ['nodejs', 'node+', 'deno', 'bun', 'qjs'],
  packageRunners: ['npm', 'npx', 'pnpm', 'yarn', 'uv', 'uvx', 'pipx'],
  containerClients: ['docker', 'podman', 'nerdctl', 'ctr', 'crictl', 'runc', 'crun', 'kubectl'],
  processWrappers: [
    'timeout', 'nice', 'ionice', 'nohup', 'stdbuf', 'setsid', 'setpriv', 'chrt', 'taskset', 'numactl', 'flock', 'xargs', 'time', 'chroot', 'unshare',
    'nsenter', 'runuser', 'su', 'sudo', 'doas', 'systemd-run', 'firejail', 'bwrap', 'strace', 'ltrace', 'gdb', 'valgrind', 'busybox', 'toybox',
    'setarch', 'i386', 'x86_64', 'linux32', 'linux64', 'prlimit', 'script', 'watch', 'sg', 'newgrp', 'dbus-run-session', 'ip', 'find', 'capsh', 'pkexec',
    'arch', 'sandbox-exec', 'caffeinate', 'osascript',
  ],
  dynamicLoader: ['ld.so', 'ld-linux*', 'ld64.so*', 'dyld'],
};

/** A file name an entry matches: the name itself, or for `x*` and `x+` an example of the family. */
function exampleOf(entry: string): string {
  if (entry.endsWith('+')) return `${entry.slice(0, -1)}20`;
  return entry.endsWith('*') ? `${entry.slice(0, -1)}${entry.startsWith('python') ? '3.12' : entry.startsWith('ld64') ? '.1' : '-x86-64.so.2'}` : entry;
}

describe('EN-13b-2: the refused list, which a mistaken listing doesn\'t override (§1.3)', () => {
  it('the list is the draft\'s and the board\'s additions (Q1, 2026-12-16), category by category', () => {
    expect(REFUSED_PROGRAMS).toEqual(DRAFT_REFUSED);
    expect(Object.isFrozen(REFUSED_PROGRAMS) && Object.values(REFUSED_PROGRAMS).every((names) => Object.isFrozen(names))).toBe(true);
  });

  it('every entry, as a native file upstreamCode names itself, fails by name (each row of the list)', () => {
    for (const entry of Object.values(DRAFT_REFUSED).flat()) {
      const name = exampleOf(entry);
      const command = `/opt/tools/${name}`;
      expect(refusedProgram(name), name).toBe(true);
      const fs = healthy().program(command);
      expect(judge(fs, { command, args: [] }, withCode(['/opt/mcpack-upstream', command])).upstream, name).toBe(D.refused('files', command));
    }
  });

  it('globs match a family; exact names match only themselves; case is ignored (macOS)', () => {
    for (const name of ['python', 'python3', 'python3.12', 'pythonw', 'ld-linux.so.2', 'ld64.so.2', 'Timeout', 'PYTHON3', 'Bash']) expect(refusedProgram(name), name).toBe(true);
    for (const name of ['perl', 'perl5.38.2', 'ruby3.2', 'php8.3', 'lua5.4', 'tclsh8.6', 'pypy', 'pypy3', 'Docker', 'DOCKER', 'NodeJS']) {
      expect(refusedProgram(name), name).toBe(true);
    }
    // Exact names match only themselves.
    for (const name of ['files-server', 'envoy', 'shasum', 'timeout2', 'ld.so.1', 'denoise', 'dockerd', 'ipv6', 'finder', 'ash2']) {
      expect(refusedProgram(name), name).toBe(false);
    }
  });

  it('the `node` edge: `node+` refuses every name that starts with node and isn\'t exactly node (board decision Q1)', () => {
    expect(refusedProgram('node')).toBe(false);
    expect(refusedProgram('NODE')).toBe(false);
    for (const name of ['nodejs', 'node20', 'node-v22', 'node22.23.3', 'Node20', 'node_']) expect(refusedProgram(name), name).toBe(true);
    // The Node form passes: exactly `node`, which is the gate's own Node.
    expect(judge(healthy(), { command: '/usr/bin/node', args: ['/opt/mcpack-upstream/server.js'] }).upstream).toBe('pass');
    // A renamed Node is refused by name in the native form, named in upstreamCode or not.
    for (const name of ['nodejs', 'node20', 'node-v22']) {
      const command = `/opt/tools/${name}`;
      const fs = healthy().program(command);
      expect(judge(fs, { command, args: ['/opt/mcpack-upstream/server.js'] }, withCode(['/opt/mcpack-upstream', command])).upstream, name).toBe(
        D.refused('files', command),
      );
    }
  });

  it('every versioned family name is refused by name as a native file', () => {
    for (const name of ['perl5.38.2', 'ruby3.2', 'php8.3', 'lua5.4', 'tclsh8.6', 'pypy3']) {
      const command = `/opt/tools/${name}`;
      const fs = healthy().program(command);
      expect(judge(fs, { command, args: [] }, withCode(['/opt/mcpack-upstream', command])).upstream, name).toBe(D.refused('files', command));
    }
  });

  it('as resolved: a link named myserver to nawk, and Docker in either case, are refused', () => {
    const fs = healthy().program('/usr/bin/nawk').link('/opt/tools/myserver', '/usr/bin/nawk');
    expect(judge(fs, { command: '/opt/tools/myserver', args: [] }).upstream).toBe(D.refused('files', '/opt/tools/myserver'));
    const docker = healthy().program('/usr/bin/Docker');
    expect(judge(docker, { command: '/usr/bin/Docker', args: [] }).upstream).toBe(D.refused('files', '/usr/bin/Docker'));
  });

  it('timeout, env, nice and ld-linux-x86-64.so.2 named in upstreamCode still fail', () => {
    for (const command of ['/usr/bin/timeout', '/usr/bin/env', '/usr/bin/nice', '/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2']) {
      const named = withCode(['/opt/mcpack-upstream', command]);
      expect(judge(healthy(), { command, args: ['10', '/usr/bin/node', '/opt/mcpack-upstream/server.js'] }, named).upstream, command).toBe(
        D.refused('files', command),
      );
    }
  });

  it('as resolved: a link with a harmless name to a refused program fails, named itself or not', () => {
    const fs = (): FakeFs => healthy().link('/opt/mcpack-upstream/bin/run', '/usr/bin/timeout').link('/opt/tools/py', '/usr/bin/python3');
    expect(judge(fs(), { command: '/opt/mcpack-upstream/bin/run', args: [] }, withCode(['/opt/mcpack-upstream/bin/run'])).upstream).toBe(
      D.refused('files', '/opt/mcpack-upstream/bin/run'),
    );
    expect(judge(fs(), { command: '/opt/tools/py', args: [] }).upstream).toBe(D.refused('files', '/opt/tools/py'));
    // As given: /usr/bin/python3 is refused by its own name (it doesn't lead to the gate's Node).
    expect(judge(fs(), { command: '/usr/bin/python3', args: [] }).upstream).toBe(D.refused('files', '/usr/bin/python3'));
  });

  it('`timeout 10 /usr/bin/python3 <a private-set file>` is refused by name before its arguments are judged', () => {
    const fs = healthy().file('/srv/mcpack-gate/private/run.py', AGENT);
    const result = judge(fs, { command: '/usr/bin/timeout', args: ['10', '/usr/bin/python3', '/srv/mcpack-gate/private/run.py'] }, withCode(['/opt/mcpack-upstream', '/usr/bin/timeout']));
    expect(result.upstream).toBe(D.refused('files', '/usr/bin/timeout'));
    expect(fs.lstats).not.toContain('/srv/mcpack-gate/private/run.py');
    expect(fs.headerReads).toEqual([]);
  });
});

/**
 * 21A-fix15 (review round 1, finding 4). On Debian and Ubuntu `/usr/bin/node` links to `/usr/bin/nodejs`, so the gate's
 * `process.execPath` is `/usr/bin/nodejs`; a versioned install may be `node22`. A command that leads to the gate's own
 * Node is the Node form, judged by its rules, whatever the name: the refused list is the native form's.
 */
describe('21A-fix15: the gate\'s own Node by another name (nodejs, node22) is the Node form', () => {
  /** This machine's Node at `/usr/bin/<name>`, with `/usr/bin/node` a link to it (Debian's layout). */
  const machine = (name = 'nodejs'): FakeFs => healthy().program(`/usr/bin/${name}`).link('/usr/bin/node', name);
  const gateNode = (name = 'nodejs'): Partial<PathFacts> => ({ execPath: `/usr/bin/${name}` });

  it('the review\'s two cases pass upstream, owner and mode: /usr/bin/node linked to nodejs, and node22', () => {
    expect(judge(machine(), { command: '/usr/bin/node' }, REFERENCE, gateNode())).toEqual(PASS);
    const node22 = healthy().program('/usr/bin/node22');
    expect(judge(node22, { command: '/usr/bin/node22' }, REFERENCE, gateNode('node22'))).toEqual(PASS);
  });

  it('by the file\'s own name, or by a link of any name: the Node form, with no header read', () => {
    for (const [fs, command] of [
      [machine(), '/usr/bin/nodejs'],
      [machine().link('/opt/tools/node22', '/usr/bin/nodejs'), '/opt/tools/node22'],
      [machine().link('/opt/tools/python3', '/usr/bin/node'), '/opt/tools/python3'],
    ] as const) {
      expect(judge(fs, { command }, REFERENCE, gateNode()), command).toEqual(PASS);
      expect(fs.headerReads, command).toEqual([]);
    }
    // The selected Node's own library folder is judged, as for `node`.
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, command: '/usr/bin/nodejs' }]), machine().io(gateNode())).trusted).toContainEqual({
      path: '/usr/lib/node',
      kind: 'tree',
      optional: true,
    });
  });

  it('the Node form\'s rules apply: the option allow-list, the entry point inside upstreamCode, the arguments', () => {
    const run = (args: string[], fs = machine()): string => judge(fs, { command: '/usr/bin/nodejs', args }, REFERENCE, gateNode()).upstream;
    expect(run(['-e', 'process.exit()'])).toBe(D.option('files', '-e'));
    expect(run(['--import=/home/agent/x.mjs', '/opt/mcpack-upstream/server.js'])).toBe(D.option('files', '--import=…'));
    expect(run(['/home/agent/server.js'])).toBe(D.entry('files', '/home/agent/server.js'));
    expect(run([])).toBe(D.entry('files', NO_ENTRY_POINT));
    expect(run(['/opt/mcpack-upstream/server.js', '/home/agent/notes.txt'])).toBe(D.argument('files', '/home/agent/notes.txt', AGENT));
    expect(run(['--no-warnings', '/opt/mcpack-upstream/server.js'])).toBe('pass');
    // A Node tool server's command takes the same option as the gate's, by the same rule (GW-E3).
    const sigusr1 = run(['--disable-sigusr1', '/opt/mcpack-upstream/server.js']);
    if (knowsDisableSigusr1(process.versions.node)) expect(sigusr1).toBe('pass');
    else expect(sigusr1).toContain(`Node ${process.versions.node} doesn't have it`);
  });

  it('a different file named nodejs or node22 is still refused, as given and as resolved', () => {
    for (const command of ['/opt/tools/nodejs', '/opt/node22/bin/node22']) {
      const named = withCode(['/opt/mcpack-upstream', command]);
      expect(judge(machine().program(command), { command }, named, gateNode()).upstream, command).toBe(D.refused('files', command));
      expect(judge(healthy().program(command), { command }, named).upstream, command).toBe(D.refused('files', command));
    }
    const linked = machine().program('/opt/other/nodejs').link('/opt/tools/run', '/opt/other/nodejs');
    expect(judge(linked, { command: '/opt/tools/run' }, withCode(['/opt/mcpack-upstream', '/opt/tools/run']), gateNode()).upstream).toBe(
      D.refused('files', '/opt/tools/run'),
    );
    // The gate's Node is /usr/bin/node: /usr/bin/nodejs beside it is another file.
    expect(judge(machine().program('/usr/bin/node'), { command: '/usr/bin/nodejs' }).upstream).toBe(D.refused('files', '/usr/bin/nodejs'));
  });

  it('a refused name that can\'t be resolved is refused by name, as before', () => {
    const fs = healthy().program('/opt/locked/node22');
    fs.lstatErrors.set('/opt/locked', 'EACCES');
    expect(judge(fs, { command: '/opt/locked/node22' }, withCode(['/opt/mcpack-upstream', '/opt/locked/node22'])).upstream).toBe(D.refused('files', '/opt/locked/node22'));
  });

  it('a declared program is unchanged: the gate\'s Node by another name, declared, is the operator\'s word', () => {
    const declared: EnforceConfig = { ...REFERENCE, declaredPrograms: [{ upstream: 'files', program: '/usr/bin/nodejs', code: ['/opt/mcpack-upstream'] }] };
    expect(judge(machine(), { command: '/usr/bin/node' }, declared, gateNode()).upstream).toBe(D.declared('files', '/usr/bin/nodejs'));
  });
});

// ─── Node's options and the entry point ────────────────────────────────────────

describe('EN-13b-3: the Node form\'s options and entry point (§1.2\'s allow-list; §1.3)', () => {
  it('each refused loader, runner and option fails with its text', () => {
    const cases: Array<[string[], string]> = [
      [['--import=/home/agent/x.mjs'], '--import=…'],
      [['--require=/home/agent/x.cjs'], '--require=…'],
      [['--require', '/home/agent/x.cjs'], '--require'],
      [['--env-file=/home/agent/.env'], '--env-file=…'],
      [['--test'], '--test'],
      [['--run', 'start'], '--run'],
      [['--openssl-config=/home/agent/openssl.cnf'], '--openssl-config=…'],
      [['-e', 'require("x")'], '-e'],
      [['-p', '1'], '-p'],
      [['-i'], '-i'],
      [['--inspect'], '--inspect'],
      [['--max-old-space-size=lots'], '--max-old-space-size=…'],
    ];
    for (const [options, shown] of cases) {
      expect(judge(healthy(), { args: [...options, '/opt/mcpack-upstream/server.js'] }).upstream, options.join(' ')).toBe(D.option('files', shown));
    }
  });

  it('allowed options pass, and an option\'s value isn\'t an argument', () => {
    expect(judge(healthy(), { args: ['--no-warnings', '--max-old-space-size', '512', '--title', '/home/agent/notes.txt', '/opt/mcpack-upstream/server.js'] })).toEqual(PASS);
    expect(judge(healthy(), { args: ['--', '/opt/mcpack-upstream/server.js'] })).toEqual(PASS);
  });

  it('no entry point (Node reads the REPL from stdin) fails', () => {
    for (const args of [[], ['--'], ['--no-warnings']]) {
      expect(judge(healthy(), { args }).upstream, JSON.stringify(args)).toBe(D.entry('files', NO_ENTRY_POINT));
    }
    expect(judge(healthy(), { args: undefined }).upstream).toBe(D.entry('files', NO_ENTRY_POINT));
  });

  it('a relative entry point is judged where it resolves: against the upstream\'s cwd, and against the gate\'s', () => {
    expect(judge(healthy(), { cwd: '/opt/mcpack-upstream', args: ['server.js'] })).toEqual(PASS);
    expect(judge(healthy(), { cwd: '/opt/mcpack-upstream', args: ['lib/tools.mjs'] })).toEqual(PASS);
    expect(judge(healthy(), { cwd: '/opt/mcpack-upstream', args: ['../../home/agent/server.js'] }).upstream).toBe(D.entry('files', '/home/agent/server.js'));
    // The gate's working directory (launcher.cwd) isn't a root: a script there isn't inside them.
    expect(judge(healthy(), { args: ['server.js'] }).upstream).toBe(D.unexaminable('files', '/srv/mcpack-gate/server.js', 'ENOENT'));
    expect(judge(healthy().file('/srv/mcpack-gate/server.js', GATE, 0o600), { args: ['server.js'] }).upstream).toBe(D.entry('files', '/srv/mcpack-gate/server.js'));
    expect(judge(healthy(), { args: ['../../home/agent/server.js'] }).upstream).toBe(D.entry('files', '/home/agent/server.js'));
  });

  it('an entry point in the private set, or outside the roots, fails; one that isn\'t a regular file can\'t be examined', () => {
    expect(judge(healthy().file('/srv/mcpack-gate/server.js', GATE, 0o600), { args: ['/srv/mcpack-gate/server.js'] }).upstream).toBe(
      D.entry('files', '/srv/mcpack-gate/server.js'),
    );
    expect(judge(healthy().file('/opt/elsewhere/server.js'), { args: ['/opt/elsewhere/server.js'] }).upstream).toBe(D.entry('files', '/opt/elsewhere/server.js'));
    expect(judge(healthy(), { args: ['/opt/mcpack-upstream/lib'] }).upstream).toBe(D.unexaminable('files', '/opt/mcpack-upstream/lib', 'directory'));
    expect(judge(healthy(), { args: ['/opt/mcpack-upstream/missing.js'] }).upstream).toBe(D.unexaminable('files', '/opt/mcpack-upstream/missing.js', 'ENOENT'));
  });

  it('through links: an entry point that leads out of the roots fails; one that leads in passes upstream, and its way is judged', () => {
    const out = healthy().link('/opt/mcpack-upstream/main.js', '/home/agent/server.js');
    expect(judge(out, { args: ['/opt/mcpack-upstream/main.js'] }).upstream).toBe(D.entry('files', '/home/agent/server.js'));
    // A link in the gate's private directory leads into the roots: upstream passes, and the path as given joins the
    // trusted set, so owner fails on the directory it lies in.
    const into = healthy().link('/srv/mcpack-gate/private/entry.js', '/opt/mcpack-upstream/server.js', GATE);
    expect(judge(into, { args: ['/srv/mcpack-gate/private/entry.js'] })).toMatchObject({ upstream: 'pass', owner: `/srv/mcpack-gate/private belongs to user ${GATE}` });
  });

  it('a single-file upstreamCode: the entry point\'s siblings and package.json are walked (G21A-R3-1)', () => {
    const single = withCode(['/opt/mcpack-upstream/server.js']);
    expect(judge(healthy(), {}, single)).toEqual(PASS);
    expect(judge(healthy().file('/opt/mcpack-upstream/helper.mjs', AGENT), {}, single).owner).toBe(`/opt/mcpack-upstream/helper.mjs belongs to user ${AGENT}, not root`);
    expect(judge(healthy().file('/opt/mcpack-upstream/package.json', AGENT), {}, single).owner).toBe(
      `/opt/mcpack-upstream/package.json belongs to user ${AGENT}, not root`,
    );
  });
});

// ─── The code trees ────────────────────────────────────────────────────────────

describe('EN-13b-4: the upstream\'s code trees join the trusted set (§1.3; §1.4 "The trusted set")', () => {
  it('the sets the reference adds: the root, the working directory, the selected Node\'s lib/node, the entry point and its directory', () => {
    const fs = healthy();
    const launch = upstreamLaunch(inputOf([UPSTREAM]), fs.io());
    expect(launch).toEqual({
      failure: undefined,
      trusted: [
        { path: '/opt/mcpack-upstream', kind: 'tree' },
        { path: '/srv/mcpack-gate', kind: 'leaf' },
        { path: '/usr/lib/node', kind: 'tree', optional: true },
        { path: '/opt/mcpack-upstream/server.js', kind: 'leaf' },
        { path: '/opt/mcpack-upstream', kind: 'tree', nodeScope: true },
      ],
      private: [],
    });
    expect(Object.isFrozen(launch) && Object.isFrozen(launch.trusted) && Object.isFrozen(launch.private)).toBe(true);
    expect(PATH_CONTRIBUTORS).toHaveLength(5);
    const context = { config: {}, enforce: readEnforceConfig(REFERENCE), gate: FACTS };
    expect(gatePathSets({ ...context, upstream: launch }).trusted).toEqual([...gatePathSets(context).trusted, ...launch.trusted]);
  });

  it('an agent-writable /opt/node_modules above the entry point fails (every node_modules up to /)', () => {
    expect(judge(healthy().dir('/opt/node_modules', 0, 0o777)).mode).toMatch(/^\/opt\/node_modules /);
    expect(judge(healthy().dir('/opt/node_modules', AGENT)).owner).toBe(`/opt/node_modules belongs to user ${AGENT}, not root`);
    expect(judge(healthy().dir('/opt/node_modules'))).toEqual(PASS);
  });

  it('an agent-owned package.json in an ancestor of the entry point fails; and in an ancestor of the gate\'s script', () => {
    const code = withCode(['/srv/upstream-code']);
    const fs = (): FakeFs => healthy().file('/srv/upstream-code/app/server.js');
    expect(judge(fs(), { args: ['/srv/upstream-code/app/server.js'] }, code)).toEqual(PASS);
    expect(judge(fs().file('/srv/package.json', AGENT), { args: ['/srv/upstream-code/app/server.js'] }, code).owner).toBe(
      `/srv/package.json belongs to user ${AGENT}, not root`,
    );
    // The gate's own script (21A-12a): /opt/package.json is an ancestor's.
    const build = runEnforceCheck({ enforce: readEnforceConfig(REFERENCE), developerApprover: undefined, config: {} }, healthy().file('/opt/package.json', AGENT).io());
    expect(build[CHECK_IDS.indexOf('owner')]).toMatchObject({ status: 'fail', detail: `/opt/package.json belongs to user ${AGENT}, not root` });
  });

  it('HOME: the CommonJS global folders under it join when env names HOME', () => {
    const home = [
      { path: '/srv/mcpack-gate/.node_modules', kind: 'tree', optional: true },
      { path: '/srv/mcpack-gate/.node_libraries', kind: 'tree', optional: true },
    ];
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, env: ['HOME', 'LANG'] }]), healthy().io()).trusted).toEqual(expect.arrayContaining(home));
    expect(upstreamLaunch(inputOf([UPSTREAM]), healthy().io()).trusted).not.toEqual(expect.arrayContaining([home[0]]));
    // No HOME in launcher.env (launcher fails it): nothing to add.
    const noHome = { ...REFERENCE, launcher: { ...REFERENCE.launcher, env: { PATH: '/usr/bin:/bin' } } };
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, env: ['HOME'] }], noHome), healthy().io()).trusted).not.toEqual(expect.arrayContaining([home[0]]));
    // The native form gets them too.
    const command = '/opt/tools/files-server';
    const native = upstreamLaunch(inputOf([{ ...UPSTREAM, command, args: [], env: ['HOME'] }], withCode([command])), healthy().program(command).io());
    expect(native).toMatchObject({ failure: undefined });
    expect(native.trusted).toEqual(expect.arrayContaining(home));
  });

  it('the walk and the check share one judgment: one header read for owner, mode and upstream', () => {
    const fs = healthy().program('/opt/node20/bin/node');
    const io = fs.io();
    const input = inputOf([{ ...UPSTREAM, command: '/opt/node20/bin/node' }], withCode(['/opt/mcpack-upstream', '/opt/node20/bin/node']));
    const results = runEnforceCheck(input, io);
    for (const id of ['owner', 'mode', 'upstream'] as const) expect(results[CHECK_IDS.indexOf(id)]!.status, id).toBe('pass');
    expect(fs.headerReads).toEqual(['/opt/node20/bin/node']);
    expect(upstreamResult(upstreamLaunch(input, io))).toEqual({ id: 'upstream', status: 'pass', detail: '' });
    expect(fs.headerReads).toHaveLength(1);
  });
});

// ─── The program's own arguments ───────────────────────────────────────────────

describe('EN-13b-5: the program\'s own arguments (§1.3)', () => {
  const after = (...args: string[]): Record<string, unknown> => ({ args: ['/opt/mcpack-upstream/server.js', ...args] });

  it('an existing path another user owns fails; root\'s joins the trusted set, the gate user\'s the private set', () => {
    expect(judge(healthy(), after('/home/agent/notes.txt')).upstream).toBe(D.argument('files', '/home/agent/notes.txt', AGENT));
    const fs = healthy().file('/etc/files.conf').file('/srv/mcpack-gate/data.json', GATE, 0o600);
    expect(judge(fs, after('/etc/files.conf', '/srv/mcpack-gate/data.json'))).toEqual(PASS);
    const launch = upstreamLaunch(inputOf([{ ...UPSTREAM, ...after('/etc/files.conf', '/srv/mcpack-gate/data.json') }]), fs.io());
    expect(launch.trusted).toContainEqual({ path: '/etc/files.conf', kind: 'leaf' });
    expect(launch.private).toEqual([{ path: '/srv/mcpack-gate/data.json', kind: 'leaf' }]);
    // Each set's own rules then apply: root's but group-writable fails mode; the gate user's but readable by others too.
    expect(judge(healthy().file('/etc/files.conf', 0, 0o664), after('/etc/files.conf')).mode).toMatch(/^\/etc\/files\.conf /);
    expect(judge(healthy().file('/srv/mcpack-gate/data.json', GATE, 0o644), after('/srv/mcpack-gate/data.json')).mode).toMatch(/^\/srv\/mcpack-gate\/data\.json /);
  });

  it('a relative argument that isn\'t an existing path is judged by the working directory, which passes: options, words', () => {
    expect(judge(healthy(), after('--port=8080', 'stdio', 'nothing/here', ''))).toEqual(PASS);
  });

  // 21A-fix17 (review round 2: Gemini's findings 1 to 3, Claude's N1). Fix15's rule judged a missing absolute argument
  // as a private leaf that may not exist yet, skipped relative ones and lists that didn't start with `/`, and refused
  // honest arguments (`/api/v1`, a file in a directory the program creates, a file inside a code tree). Now each part of
  // an argument split on `:` is resolved, and a missing one is judged by its nearest existing directory, by owner.
  describe('21A-fix17: each part of an argument; a missing one is judged by its nearest existing directory', () => {
    const tmp = (fs: FakeFs = healthy()): FakeFs => fs.dir('/tmp', 0, 0o1777);
    const writable = (index: number, path?: string): Outcome => ({
      upstream: 'pass',
      owner: 'pass',
      mode: `/tmp is writable by group or others${createdBelow('files', index, path)}`,
    });

    it('the review\'s cases: under a world-writable /tmp, one level down or two, fails mode, as an existing file does', () => {
      expect(judge(tmp().file('/tmp/up.json', GATE, 0o600), after('--config', '/tmp/up.json')).mode).toBe('/tmp is writable by group or others');
      expect(judge(tmp(), after('--config', '/tmp/up.json'))).toEqual(writable(2, '/tmp/up.json'));
      expect(judge(tmp(), after('--config', '/tmp/a/b.json'))).toEqual(writable(2, '/tmp/a/b.json'));
    });

    it('another user\'s nearest directory fails upstream, naming the argument: one level down or two', () => {
      expect(judge(healthy(), after('/home/agent/x.json')).upstream).toBe(createdIn('files', 1, '/home/agent/x.json', '/home/agent'));
      expect(judge(healthy(), after('/home/agent/a/b.json')).upstream).toBe(createdIn('files', 1, '/home/agent/a/b.json', '/home/agent'));
    });

    it('a list is split on `:`: a relative or empty first part no longer hides the rest', () => {
      const jar = (): FakeFs => healthy().file('/home/agent/evil.jar', AGENT);
      for (const list of ['.:/home/agent/evil.jar', 'lib:/home/agent/evil.jar', ':/home/agent/evil.jar', '/opt/mcpack-upstream/server.js:/home/agent/evil.jar']) {
        expect(judge(jar(), after('-cp', list, 'Main')).upstream, list).toBe(D.argument('files', '/home/agent/evil.jar', AGENT));
      }
      expect(judge(tmp(), after('-cp', 'app.jar:/tmp/evil.jar', 'Main'))).toEqual(writable(2));
      expect(judge(healthy(), after('/nowhere:/home/agent/later.jar')).upstream).toBe(createdIn('files', 1, undefined, '/home/agent'));
      // The whole is judged too: a file whose name holds `:`.
      expect(judge(healthy().file('/srv/mcpack-gate/a:b', AGENT), after('/srv/mcpack-gate/a:b')).upstream).toBe(D.argument('files', '/srv/mcpack-gate/a:b', AGENT));
      expect(judge(healthy().file('/opt/mcpack-upstream/a.jar'), after('/opt/mcpack-upstream/a.jar:lib:/opt/mcpack-upstream/server.js'))).toEqual(PASS);
    });

    it('a missing relative argument is judged where it resolves: under a directory the agent can write, it fails', () => {
      const data = (uid: number): FakeFs => healthy().dir('/srv/mcpack-gate/data', uid, 0o777);
      expect(judge(data(AGENT), after('--config', 'data/up.json')).upstream).toBe(createdIn('files', 2, undefined, '/srv/mcpack-gate/data'));
      expect(judge(data(0), after('--config', 'data/up.json'))).toEqual({
        upstream: 'pass',
        owner: 'pass',
        mode: `/srv/mcpack-gate/data is writable by group or others${createdBelow('files', 2)}`,
      });
      expect(judge(tmp(), after('../../tmp/x'))).toEqual(writable(1));
    });

    // 21A-fix18 (review round 3, R3-1): the gate user's nearest directory is judged through the missing path below it,
    // a private leaf that may be missing one level down, so the walk judges that directory as a component.
    it('root\'s nearest directory joins the trusted set; under the gate user\'s, the first missing path the private set', () => {
      const args = after('/etc/later.json', '/srv/mcpack-gate/private/out.json');
      const launch = upstreamLaunch(inputOf([{ ...UPSTREAM, ...args }]), healthy().dir('/etc').io());
      expect(launch.trusted).toContainEqual({ path: '/etc', kind: 'leaf', missingArgument: { upstream: 'files', index: 1, path: '/etc/later.json' } });
      expect(launch.private).toEqual([
        {
          path: '/srv/mcpack-gate/private/out.json',
          kind: 'leaf',
          mayBeMissing: true,
          missingArgument: { upstream: 'files', index: 2, path: '/srv/mcpack-gate/private/out.json' },
        },
      ]);
      expect(launch.trusted.some((entry) => entry.path.endsWith('.json'))).toBe(false);
      expect(judge(healthy().dir('/etc'), args)).toEqual(PASS);
    });

    it('the gate user\'s nearest directory is judged as an existing path\'s directories are: no group or other write', () => {
      // systemd's StateDirectory= (0755 by default); the upstream creates its database there on its first start.
      const state = (perm: number): FakeFs => healthy().dir('/var/lib/mcp-up', GATE, perm);
      const db = after('--db', '/var/lib/mcp-up/db.sqlite');
      const open = `/var/lib/mcp-up is writable by group or others${createdBelow('files', 2, '/var/lib/mcp-up/db.sqlite')}`;
      expect(judge(state(0o755).file('/var/lib/mcp-up/db.sqlite', GATE, 0o600), db)).toEqual(PASS);
      expect(judge(state(0o755), db)).toEqual(PASS);
      expect(judge(state(0o755), after('--db', '/var/lib/mcp-up/cache/db.sqlite'))).toEqual(PASS);
      for (const perm of [0o775, 0o757, 0o777]) {
        expect(judge(state(perm), db), perm.toString(8)).toEqual({ upstream: 'pass', owner: 'pass', mode: open });
      }
      // Root's nearest directory is unchanged: a trusted leaf, not writable by group or others.
      expect(judge(healthy().dir('/var/lib/mcp-up', 0, 0o775), db).mode).toBe(open);
    });

    it('honest arguments pass: a route, a file in a directory the program creates, a file inside a code tree, words, a URL', () => {
      expect(judge(healthy(), after('--base-path', '/api/v1'))).toEqual(PASS);
      const gate = (perm: number): FakeFs => healthy().dir('/var/lib/mcpack-gate', GATE, perm);
      expect(judge(gate(0o700), after('--db', '/var/lib/mcpack-gate/cache/index.sqlite'))).toEqual(PASS);
      expect(judge(healthy(), after('--config', '/opt/mcpack-upstream/local.json'))).toEqual(PASS);
      expect(judge(healthy(), after('Main', 'hello/world', 'https://example.com/v1', '/srv/mcpack-gate/out/today.json'))).toEqual(PASS);
      // The gate user's nearest directory is judged as a component (21A-fix18): readable by others passes, writable fails.
      expect(judge(gate(0o755), after('--db', '/var/lib/mcpack-gate/cache/index.sqlite'))).toEqual(PASS);
      expect(judge(gate(0o775), after('--db', '/var/lib/mcpack-gate/cache/index.sqlite')).mode).toBe(
        `/var/lib/mcpack-gate is writable by group or others${createdBelow('files', 2, '/var/lib/mcpack-gate/cache/index.sqlite')}`,
      );
    });

    it('a path through a file: the file\'s directory decides', () => {
      expect(judge(healthy(), after('/home/agent/notes.txt/x')).upstream).toBe(D.argument('files', '/home/agent/notes.txt/x', AGENT));
      expect(judge(healthy(), after('/opt/mcpack-upstream/server.js/x'))).toEqual(PASS);
      // The gate user's directory of that file stays a private leaf (no group or other access), as in fix17.
      const state = (perm: number): FakeFs => healthy().dir('/var/lib/mcp-up', GATE, perm).file('/var/lib/mcp-up/db.sqlite', GATE, 0o600);
      expect(judge(state(0o700), after('/var/lib/mcp-up/db.sqlite/x'))).toEqual(PASS);
      expect(judge(state(0o755), after('/var/lib/mcp-up/db.sqlite/x')).mode).toBe('/var/lib/mcp-up has mode 0755; it must have no group or other access');
    });

    it('through links: a broken link is followed; a link or a directory on the way is judged by owner', () => {
      // A broken link leads where it points.
      expect(judge(tmp().link('/etc/up/conf.json', '/tmp/evil.json'), after('/etc/up/conf.json'))).toEqual(writable(1, '/etc/up/conf.json'));
      expect(judge(healthy().dir('/etc/app').link('/etc/up/conf.json', '/etc/app/later.json'), after('/etc/up/conf.json'))).toEqual(PASS);
      // macOS's layout: /var a root link to private/var, the gate user's 0700 directory there.
      const mac = (): FakeFs => healthy().dir('/private/var/mcpack-gate', GATE, 0o700).link('/var', 'private/var');
      expect(judge(mac(), after('/var/mcpack-gate/out.json'))).toEqual(PASS);
      // A link the agent could swap: in the agent's directory, or its own in root's.
      const app = (): FakeFs => healthy().dir('/etc/app');
      expect(judge(app().link('/home/agent/lnk', '/etc/app'), after('/home/agent/lnk/x.json')).upstream).toBe(D.argument('files', '/home/agent/lnk/x.json', AGENT));
      expect(judge(app().link('/etc/lnk', '/etc/app', AGENT), after('/etc/lnk/x.json')).upstream).toBe(D.argument('files', '/etc/lnk/x.json', AGENT));
      // A directory passed and left through `..`: the agent could make it a link.
      expect(judge(healthy().dir('/home/agent/sub', AGENT), after('/home/agent/sub/../../x.json')).upstream).toBe(
        D.argument('files', '/home/agent/sub/../../x.json', AGENT),
      );
      expect(judge(tmp(), after('/tmp/../srv/later.json')).mode).toBe('/tmp is writable by group or others');
    });

    it('a URL is split too: a path after `:` is judged as a path', () => {
      const lib = (): FakeFs => healthy().dir('/home/agent/lib', AGENT);
      expect(judge(lib(), after('file:///home/agent/lib')).upstream).toBe(D.argument('files', '///home/agent/lib', AGENT));
      expect(judge(lib(), after('postgres://db.example:5432/app'))).toEqual(PASS);
      // A host that names a directory failing the rule: `//tmp/x` is `/tmp/x`.
      expect(judge(tmp(), after('http://tmp/x'))).toEqual(writable(1));
    });
  });

  it('a relative argument is resolved against the working directory, both as the kernel and as path.resolve read it', () => {
    const fs = (): FakeFs => healthy().file('/srv/mcpack-gate/data.json', GATE, 0o600);
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, ...after('data.json') }]), fs().io()).private).toEqual([{ path: '/srv/mcpack-gate/data.json', kind: 'leaf' }]);
    // `lnk/../notes.txt`: the kernel goes where lnk leads (/home/agent/sub/..), path.resolve drops lnk. Both are judged.
    const linked = fs().dir('/home/agent/sub', AGENT).link('/srv/mcpack-gate/lnk', '/home/agent/sub', GATE);
    expect(judge(linked, after('lnk/../notes.txt')).upstream).toBe(D.argument('files', '/srv/mcpack-gate/lnk/../notes.txt', AGENT));
    expect(judge(linked, after('/srv/mcpack-gate/lnk/../notes.txt')).upstream).toBe(D.argument('files', '/srv/mcpack-gate/lnk/../notes.txt', AGENT));
    // A missing component: the kernel finds nothing; path.resolve's reading finds the gate user's file.
    const both = upstreamLaunch(inputOf([{ ...UPSTREAM, ...after('nothing/../data.json') }]), fs().io());
    expect(both.private).toEqual([{ path: '/srv/mcpack-gate/data.json', kind: 'leaf' }]);
  });

  it('the native form judges every argument, the first included; the Node form those after its entry point', () => {
    const command = '/opt/tools/files-server';
    expect(judge(healthy().program(command), { command, args: ['/home/agent/notes.txt'] }, withCode([command])).upstream).toBe(
      D.argument('files', '/home/agent/notes.txt', AGENT),
    );
  });

  it('a path that can\'t be examined fails; --gate-user\'s subject is the user the private set belongs to', () => {
    const fs = healthy();
    fs.lstatErrors.set('/home/agent', 'EACCES');
    expect(judge(fs, after('/home/agent/notes.txt')).upstream).toBe(D.unexaminable('files', '/home/agent', 'EACCES'));
    const input = { ...inputOf([{ ...UPSTREAM, ...after('/home/agent/notes.txt') }]), subject: { uid: AGENT } };
    expect(upstreamLaunch(input, healthy().io()).private).toEqual([{ path: '/home/agent/notes.txt', kind: 'leaf' }]);
  });
});

// ─── A missing argument's failure names it (21A-fix19) ─────────────────────────

describe('21A-fix19: a missing argument\'s failure names the argument, its place and the fix (amendment of 2026-12-22)', () => {
  const SERVER = '/opt/mcpack-upstream/server.js';
  const tmp = (fs: FakeFs = healthy()): FakeFs => fs.dir('/tmp', 0, 0o1777);
  const TMP = '/tmp is writable by group or others';
  const withArgs = (fs: FakeFs, ...args: string[]): Outcome => judge(fs, { args: [SERVER, ...args] });
  const declared = (fs: FakeFs, ...args: string[]): Outcome => judge(fs, { ...BILLING, args }, declaring(BILLING_DECLARED));

  it('/tmp/out.json: mode names the argument, as the amendment\'s example prints it', () => {
    expect(withArgs(tmp(), '--out', '/tmp/out.json')).toEqual({
      upstream: 'pass',
      owner: 'pass',
      mode: '/tmp is writable by group or others; upstream "files" args[2] (/tmp/out.json) would be created below it: use a folder owned by the gate\'s user that no one else can write to',
    });
  });

  it('under another user\'s directory: upstream names the argument and the directory', () => {
    expect(withArgs(healthy(), '/home/agent/new/x.json').upstream).toBe(
      'upstream "files": args[1] (/home/agent/new/x.json) would be created in /home/agent, which belongs to user 1991: use a folder owned by the gate\'s user that no one else can write to',
    );
  });

  it('under the gate user\'s directory that others can write: mode', () => {
    expect(withArgs(healthy().dir('/var/lib/up', GATE, 0o775), '/var/lib/up/db').mode).toBe(
      `/var/lib/up is writable by group or others${createdBelow('files', 1, '/var/lib/up/db')}`,
    );
  });

  it('one part of a `:` list: the argument\'s place alone, never its text (21A-fix20)', () => {
    const list = `${SERVER}:/tmp/later.jar:token=s3cret`;
    expect(withArgs(tmp(), '-cp', list).mode).toBe(`${TMP}${createdBelow('files', 2)}`);
    expect(withArgs(healthy(), '-cp', `${SERVER}:/home/agent/later.jar:token=s3cret`).upstream).toBe(
      createdIn('files', 2, undefined, '/home/agent'),
    );
  });

  it('a path inside a declared program\'s option: the argument\'s place alone, never its text (21A-fix20)', () => {
    const out = declared(withPerl(tmp()), '/opt/billing/server.pl', '--s3cret=/tmp/later.json');
    expect(out.mode).toBe(`${TMP}${createdBelow('billing', 1)}`);
    const agents = declared(withPerl(), '-Ms3cret=/home/agent/later', '/opt/billing/server.pl');
    expect(agents.upstream).toBe(createdIn('billing', 0, undefined, '/home/agent'));
    expect(JSON.stringify([out, agents])).not.toContain('s3cret');
  });

  it('the place is the one in args as configured: the Node form\'s options, `--` and entry point count; the native form starts at 0', () => {
    const args = ['--no-warnings', '--title=up', '--', SERVER, 'stdio', '/tmp/out.json'];
    expect(judge(tmp(), { args }).mode).toBe(`${TMP}${createdBelow('files', 5, '/tmp/out.json')}`);
    expect(judge(healthy(), { args: [...args.slice(0, 5), '/home/agent/x'] }).upstream).toBe(createdIn('files', 5, '/home/agent/x', '/home/agent'));
    const command = '/opt/tools/files-server';
    expect(judge(tmp().program(command), { command, args: ['/tmp/out.json'] }, withCode([command])).mode).toBe(`${TMP}${createdBelow('files', 0, '/tmp/out.json')}`);
  });

  it('above the nearest directory: owner and mode name the directory that fails, and the argument', () => {
    // Root's directory below the agent's, and below one others can write.
    const below = healthy().dir('/home/agent/out', 0);
    expect(withArgs(below, '/home/agent/out/x.json')).toEqual({
      upstream: 'pass',
      owner: `/home/agent belongs to user ${AGENT}${createdBelow('files', 1, '/home/agent/out/x.json')}`,
      mode: 'pass',
    });
    expect(withArgs(tmp().dir('/tmp/out', 0), '/tmp/out/x.json').mode).toBe(`${TMP}${createdBelow('files', 1, '/tmp/out/x.json')}`);
    // The gate user's directory there: the private set's walk.
    expect(withArgs(healthy().dir('/home/agent/gate', GATE, 0o700), '/home/agent/gate/x.json').owner).toBe(
      `/home/agent belongs to user ${AGENT}${createdBelow('files', 1, '/home/agent/gate/x.json')}`,
    );
  });

  it('a macOS ACL on the nearest directory or above it, root\'s or the gate user\'s', () => {
    const acl = (fs: FakeFs, at: string, ...args: string[]): string => {
      const io: EnforceIo = {
        ...fs.io({ platform: 'darwin' }),
        macAcls: (queries) => new Map(queries.map(({ path }) => [path, path === at ? [' 0: group:staff allow add_file'] : []])),
      };
      return runEnforceCheck(inputOf([{ ...UPSTREAM, args: [SERVER, ...args] }]), io)[CHECK_IDS.indexOf('mode')]!.detail;
    };
    const fs = (): FakeFs => healthy().dir('/data/root').dir('/data/gate', GATE, 0o755);
    const said = (at: string): string => `${at} has an ACL entry allowing another user or group`;
    expect(acl(fs(), '/data/root', '/data/root/x')).toBe(`${said('/data/root')}${createdBelow('files', 1, '/data/root/x')}`);
    expect(acl(fs(), '/data/gate', '/data/gate/x')).toBe(`${said('/data/gate')}${createdBelow('files', 1, '/data/gate/x')}`);
    expect(acl(fs(), '/data', '/data/gate/x')).toBe(`${said('/data')}${createdBelow('files', 1, '/data/gate/x')}`);
    // Queued first for another reason (the gate's own code), it keeps the signed text; so does an existing argument.
    expect(acl(fs(), '/opt', '/opt/later')).toBe(said('/opt'));
    expect(acl(fs().file('/data/root/x'), '/data/root', '/data/root/x')).toBe(said('/data/root'));
  });

  it('the ID and the path are display-escaped, once', () => {
    const id = 'fi\u202eles';
    const args = [SERVER, '/tmp/a\u202e\\b'];
    expect(judge(tmp(), { id, args }).mode).toBe(`${TMP}${createdBelow('fi\\u{202e}les', 1, '/tmp/a\\u{202e}\\\\b')}`);
    expect(judge(healthy(), { id, args: [SERVER, '/home/agent/a\u202eb'] }).upstream).toBe(createdIn('fi\\u{202e}les', 1, '/home/agent/a\\u{202e}b', '/home/agent'));
  });

  it('two arguments, or two upstreams, under one directory: the first in the walk\'s order is named', () => {
    expect(withArgs(tmp(), '/tmp/a', '/tmp/b').mode).toBe(`${TMP}${createdBelow('files', 1, '/tmp/a')}`);
    const upstreams = [UPSTREAM, { ...UPSTREAM, id: 'second', args: [SERVER, '/tmp/b'] }];
    expect(runEnforceCheck(inputOf(upstreams), tmp().io())[CHECK_IDS.indexOf('mode')]!.detail).toBe(`${TMP}${createdBelow('second', 1, '/tmp/b')}`);
  });

  describe('every other failure keeps §1.6\'s text, byte for byte', () => {
    it('the same directory failing first for another reason: the working directory, an existing argument, a config.enforce path', () => {
      const open = (): FakeFs => healthy().dir('/data', 0, 0o777);
      const text = '/data is writable by group or others';
      expect(judge(open(), { cwd: '/data', args: [SERVER, '/data/x', 'y'] }).mode).toBe(text);
      expect(withArgs(open().file('/data/there'), '/data/there', '/data/x').mode).toBe(text);
      expect(judge(open().file('/data/own', GATE, 0o600), { args: [SERVER, '/data/x'] }, { ...REFERENCE, paths: ['/data/own'] }).mode).toBe(text);
    });

    it('an existing argument', () => {
      expect(withArgs(tmp().file('/tmp/out.json'), '/tmp/out.json').mode).toBe(TMP);
      expect(withArgs(healthy(), '/home/agent/notes.txt').upstream).toBe(`upstream "files": its argument /home/agent/notes.txt belongs to user ${AGENT}`);
    });

    it('a directory passed on the way and left again', () => {
      expect(withArgs(tmp(), '/tmp/../srv/later.json').mode).toBe(TMP);
      expect(withArgs(healthy(), '/home/agent/../../srv/later.json').upstream).toBe(
        `upstream "files": its argument /home/agent/../../srv/later.json belongs to user ${AGENT}`,
      );
    });

    it('a path through a file', () => {
      expect(withArgs(tmp().file('/tmp/f'), '/tmp/f/x').mode).toBe(TMP);
      expect(withArgs(healthy(), '/home/agent/notes.txt/x').upstream).toBe(`upstream "files": its argument /home/agent/notes.txt/x belongs to user ${AGENT}`);
    });

    it('a broken link another user owns', () => {
      expect(withArgs(healthy().link('/etc/lnk', '/etc/later', AGENT), '/etc/lnk').upstream).toBe(`upstream "files": its argument /etc/lnk belongs to user ${AGENT}`);
    });

    it('another path\'s failure beside a missing argument that passes', () => {
      expect(withArgs(healthy().file('/etc/open.conf', 0, 0o666), '/etc/later', '/etc/open.conf').mode).toBe('/etc/open.conf is writable by group or others');
      expect(withArgs(healthy().file('/opt/mcpack-upstream/lib/evil.js', AGENT), '/opt/mcpack-upstream/lib/later').owner).toBe(
        `/opt/mcpack-upstream/lib/evil.js belongs to user ${AGENT}, not root`,
      );
    });
  });
});

// ─── Argument text that may hold a secret (21A-fix20) ──────────────────────────

describe('21A-fix20: argument text that may hold a secret is in no detail (the draft\'s Amendment 2 of 2026-12-22)', () => {
  const SERVER = '/opt/mcpack-upstream/server.js';
  const TMP = '/tmp is writable by group or others';
  const tmp = (fs: FakeFs = healthy()): FakeFs => fs.dir('/tmp', 0, 0o1777);
  const withArgs = (fs: FakeFs, ...args: string[]): Outcome => judge(fs, { args: [SERVER, ...args] });
  const declared = (fs: FakeFs, ...args: string[]): Outcome => judge(fs, { ...BILLING, args: ['/opt/billing/server.pl', ...args] }, declaring(BILLING_DECLARED));
  /** The outcome, once no check's detail holds the marker. */
  const hidden = (out: Outcome): Outcome => {
    expect(JSON.stringify(out)).not.toContain('SECRET');
    return out;
  };

  /** Missing under `dir`: an argument of any program, then one only a declared program's options give. */
  const shapes = (dir: string): string[] => [`${dir}/a:SECRET`, `${dir}/a=SECRET`, `${dir}/SECRET:b`, `token=SECRET:${dir}/a`, `../..${dir}/SECRET`];
  const options = (dir: string): string[] => [`-I${dir}/SECRET`, `--out=${dir}/SECRET`, `-Mlib=${dir}/SECRET`];

  it('upstream: a missing path in another user\'s directory gives the argument\'s place alone; a plain or existing path is shown', () => {
    const said = (id: string): string => createdIn(id, 1, undefined, '/home/agent');
    for (const arg of shapes('/home/agent')) expect(hidden(withArgs(healthy(), arg)).upstream, arg).toBe(said('files'));
    for (const arg of options('/home/agent')) expect(hidden(declared(withPerl(), arg)).upstream, arg).toBe(said('billing'));
    expect(said('files')).toBe(
      'upstream "files": args[1] would be created in /home/agent, which belongs to user 1991: use a folder owned by the gate\'s user that no one else can write to',
    );
    // Shown as before: a plain argument, a path that exists.
    expect(withArgs(tmp(), '/tmp/plain/x').mode).toBe(`${TMP}${createdBelow('files', 1, '/tmp/plain/x')}`);
    expect(withArgs(healthy().file('/home/agent/a=b', AGENT), '/home/agent/a=b').upstream).toBe(D.argument('files', '/home/agent/a=b', AGENT));
    expect(withArgs(healthy(), 'x:/home/agent/notes.txt').upstream).toBe(D.argument('files', '/home/agent/notes.txt', AGENT));
  });

  it('mode and owner: the added part gives the argument\'s place alone, root\'s nearest directory or the gate user\'s', () => {
    const open = '/var/lib/up is writable by group or others';
    const above = `/home/agent belongs to user ${AGENT}`;
    const cases: Array<[(fs: FakeFs) => FakeFs, string, 'mode' | 'owner', string]> = [
      [tmp, '/tmp', 'mode', TMP],
      [(fs) => fs.dir('/var/lib/up', GATE, 0o775), '/var/lib/up', 'mode', open],
      [(fs) => fs.dir('/home/agent/root'), '/home/agent/root', 'owner', above],
      [(fs) => fs.dir('/home/agent/gate', GATE, 0o700), '/home/agent/gate', 'owner', above],
    ];
    for (const [made, dir, check, text] of cases) {
      for (const arg of shapes(dir)) {
        expect(hidden(withArgs(made(healthy()), arg))[check], arg).toBe(`${text}${createdBelow('files', 1)}`);
      }
      for (const arg of options(dir)) expect(hidden(declared(made(withPerl()), arg))[check], arg).toBe(`${text}${createdBelow('billing', 1)}`);
    }
    expect(createdBelow('files', 1)).toBe('; upstream "files" args[1] would be created below it: use a folder owned by the gate\'s user that no one else can write to');
  });

  it('a word or a relative path in a working directory that fails: the directory alone, as before', () => {
    // Judged first as the working directory: the signed text names no argument.
    for (const arg of ['--token=SECRET', '-ISECRET', 'token:SECRET', 'dir/SECRET', 'SECRET']) {
      expect(hidden(judge(healthy().dir('/data', 0, 0o777), { cwd: '/data', args: [SERVER, arg] })).mode, arg).toBe('/data is writable by group or others');
      expect(hidden(withArgs(healthy(), arg)), arg).toEqual(PASS);
    }
    expect(hidden(withArgs(healthy().dir('/srv/mcpack-gate/dir', AGENT), 'dir/SECRET')).upstream).toBe(createdIn('files', 1, undefined, '/srv/mcpack-gate/dir'));
  });

  it('through a file, over a broken link or a directory left again, another user\'s: `its argument args[<n>]`', () => {
    const fs = (): FakeFs => healthy().link('/etc/lnk', '/etc/later', AGENT).link('/srv/mcpack-gate/lnk', '/etc/later', AGENT);
    for (const arg of ['/home/agent/notes.txt/a=SECRET', '/etc/lnk/a=SECRET', 'lnk/SECRET', '/home/agent/../nowhere/a:SECRET', 'token=SECRET:/etc/lnk']) {
      expect(hidden(withArgs(fs(), arg)).upstream, arg).toBe(`upstream "files": its argument args[1] belongs to user ${AGENT}`);
    }
    expect(hidden(declared(withPerl(), '-I/home/agent/notes.txt/SECRET')).upstream).toBe(`upstream "billing": its argument args[1] belongs to user ${AGENT}`);
  });

  it('a value too long for a file name, or a path that can\'t be examined: args[<n>] and the code', () => {
    const long = `SECRET${'x'.repeat(300)}`;
    /** As the kernel: a component over 255 bytes is `ENAMETOOLONG`. */
    const strict = (over: Record<string, unknown>, enforce?: EnforceConfig): string => {
      const io = withPerl().io();
      const lstat: EnforceIo['lstat'] = (path) => (path.split('/').some((name) => name.length > 255) ? { error: 'ENAMETOOLONG' } : io.lstat!(path));
      const results = runEnforceCheck(inputOf([{ ...UPSTREAM, ...over }], enforce), { ...io, lstat });
      expect(JSON.stringify(results)).not.toContain('SECRET');
      return results[CHECK_IDS.indexOf('upstream')]!.detail;
    };
    for (const arg of [`--token=${long}`, `-I${long}`, `token:${long}`, long, `../${long}`, `/srv/a=${long}`]) {
      expect(strict({ args: [SERVER, '-v', arg] }), arg.slice(0, 12)).toBe('upstream "files": args[2] can\'t be examined (ENAMETOOLONG)');
    }
    expect(strict({ ...BILLING, args: [`--out=/srv/${long}`] }, declaring(BILLING_DECLARED))).toBe('upstream "billing": args[0] can\'t be examined (ENAMETOOLONG)');
    const denied = healthy();
    denied.lstatErrors.set('/srv/SECRET', 'EACCES');
    expect(hidden(withArgs(denied, '/srv/SECRET/a:b')).upstream).toBe('upstream "files": args[1] can\'t be examined (EACCES)');
  });

  it('owner: a missing argument inside a code tree, under the gate user\'s folder, gives the argument\'s place alone', () => {
    const fs = (): FakeFs => healthy().dir('/opt/mcpack-upstream/data', GATE);
    for (const arg of ['token=SECRET', 'a:SECRET', 'SECRET:b']) {
      expect(hidden(withArgs(fs(), `/opt/mcpack-upstream/data/${arg}`)), arg).toEqual({
        upstream: 'pass',
        owner: 'upstream "files": args[1] can\'t be examined (in the trusted set)',
        mode: 'pass',
      });
    }
    expect(hidden(declared(withPerl().dir('/opt/billing/data', GATE), '--db=/opt/billing/data/SECRET')).owner).toBe(
      'upstream "billing": args[1] can\'t be examined (in the trusted set)',
    );
    // A plain argument keeps §1.6's text.
    expect(withArgs(fs(), '/opt/mcpack-upstream/data/db').owner).toBe("/opt/mcpack-upstream/data/db can't be examined (in the trusted set)");
  });

  it('a stray `name:value` or `NAME=value` that Node reads as the script: args[<n>]; any other entry point is shown', () => {
    const run = (fs: FakeFs, ...args: string[]): string => hidden(judge(fs, { args })).upstream;
    const said = (index: number, code: string): string => `upstream "files": args[${index}] can't be examined (${code})`;
    expect(run(healthy(), '--no-warnings', 'token:SECRET')).toBe(said(1, 'ENOENT'));
    expect(run(healthy(), 'API_KEY=SECRET', SERVER)).toBe(said(0, 'ENOENT'));
    expect(run(healthy(), '--', '--token=SECRET')).toBe(said(1, 'ENOENT'));
    expect(run(healthy(), '/home/agent/notes.txt/a=SECRET')).toBe(said(0, 'ENOTDIR'));
    expect(run(healthy().dir('/srv/mcpack-gate/a=SECRET'), 'a=SECRET')).toBe(said(0, 'directory'));
    const denied = healthy();
    denied.lstatErrors.set('/srv/mcpack-gate/token:SECRET', 'ENAMETOOLONG');
    expect(run(denied, 'token:SECRET')).toBe(said(0, 'ENAMETOOLONG'));
    // Neither `:` nor `=`: as before, relative or not; so is one that exists outside upstreamCode.
    expect(run(healthy(), 'lib/gone.js')).toBe(D.unexaminable('files', '/srv/mcpack-gate/lib', 'ENOENT'));
    expect(run(healthy(), 'gone.js')).toBe(D.unexaminable('files', '/srv/mcpack-gate/gone.js', 'ENOENT'));
    expect(run(healthy().file('/srv/mcpack-gate/a=b.js'), 'a=b.js')).toBe(D.entry('files', '/srv/mcpack-gate/a=b.js'));
  });

  it('a refused Node option: its name, never its value', () => {
    const cases: Array<[string[], string]> = [
      [['--api-key=SECRET'], '--api-key=…'],
      [['--title', '-SECRET'], '--title'],
      [['--stack-size', 'SECRET'], '--stack-size …'],
      [['-pSECRET'], '-p…'],
      [['--token:SECRET'], '--token…'],
      [['--token SECRET'], '--token…'],
      [['--no-warnings', '--title=SECRET', '-ISECRET'], '-I…'],
    ];
    for (const [refused, named] of cases) {
      expect(hidden(judge(healthy(), { args: [...refused, SERVER] })).upstream, refused.join(' ')).toBe(`upstream "files": Node option ${named} isn't on the allow-list`);
    }
  });
});

// ─── The environment and the working directory ─────────────────────────────────

describe('EN-13b-6: the environment and the working directory (§1.2, §1.3)', () => {
  it('upstreams[].env may name only HOME among the launch-sensitive names', () => {
    for (const name of ['NODE_OPTIONS', 'LD_PRELOAD', 'PATH', 'npm_config_script_shell', 'BASH_ENV', 'DYLD_INSERT_LIBRARIES']) {
      expect(judge(healthy(), { env: ['LANG', name] }).upstream, name).toBe(D.env('files', name));
    }
    expect(judge(healthy(), { env: ['HOME', 'LANG', 'TZ'] })).toEqual(PASS);
  });

  it('the upstream\'s cwd: absolute, a directory; root\'s joins the trusted set, any other the private set', () => {
    expect(judge(healthy(), { cwd: 'srv/mcpack-gate' }).upstream).toBe(D.unexaminable('files', 'srv/mcpack-gate', 'not an absolute path'));
    expect(judge(healthy(), { cwd: 7 }).upstream).toBe(D.unexaminable('files', '""', 'not an absolute path'));
    expect(judge(healthy(), { cwd: '/srv/gone' }).upstream).toBe(D.unexaminable('files', '/srv/gone', 'ENOENT'));
    expect(judge(healthy(), { cwd: '/opt/mcpack-upstream/server.js' }).upstream).toBe(D.unexaminable('files', '/opt/mcpack-upstream/server.js', 'file'));
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, cwd: '/opt/mcpack-upstream' }]), healthy().io()).trusted).toContainEqual({ path: '/opt/mcpack-upstream', kind: 'leaf' });
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, cwd: '/srv/mcpack-gate/private' }]), healthy().io()).private).toEqual([
      { path: '/srv/mcpack-gate/private', kind: 'leaf' },
    ]);
    expect(judge(healthy(), { cwd: '/srv/mcpack-gate/private' })).toEqual(PASS);
    // Another user's: owner fails it as a private path; the gate user's with group access: mode.
    expect(judge(healthy(), { cwd: '/home/agent' }).owner).toBe(`/home/agent belongs to user ${AGENT}, not user ${GATE}`);
    expect(judge(healthy().dir('/srv/shared', GATE, 0o755), { cwd: '/srv/shared' }).mode).toMatch(/^\/srv\/shared /);
  });

  // 21A-fix15 (review round 1, Claude's F2): with no upstream `cwd` the upstream runs in `launcher.cwd`, which nothing
  // judged (`launcher` only checks the gate runs there). It is judged now by the same rule as a given `cwd`.
  describe('21A-fix15: the inherited working directory (launcher.cwd) is judged as a given cwd is', () => {
    const atCwd = (cwd: string): EnforceConfig => ({ ...REFERENCE, launcher: { ...REFERENCE.launcher, cwd } });
    const agentTmp = (): FakeFs => healthy().dir('/tmp', 0, 0o1777).dir('/tmp/agent', AGENT, 0o777);

    it('the review\'s case: an agent\'s directory fails owner, inherited as when given', () => {
      expect(judge(agentTmp(), { cwd: '/tmp/agent' }, atCwd('/tmp/agent'), { cwd: '/tmp/agent' }).owner).toBe(`/tmp/agent belongs to user ${AGENT}, not user ${GATE}`);
      expect(judge(agentTmp(), {}, atCwd('/tmp/agent'), { cwd: '/tmp/agent' }).owner).toBe(`/tmp/agent belongs to user ${AGENT}, not user ${GATE}`);
    });

    it('root\'s joins the trusted set, the gate user\'s the private set; each set\'s rules then apply', () => {
      expect(upstreamLaunch(inputOf([UPSTREAM]), healthy().io()).trusted).toContainEqual({ path: '/srv/mcpack-gate', kind: 'leaf' });
      expect(judge(healthy())).toEqual(PASS);
      // Root's but group-writable: mode. Root's under a world-writable /tmp: mode, its component.
      expect(judge(healthy().dir('/srv/mcpack-gate', 0, 0o775)).mode).toMatch(/^\/srv\/mcpack-gate /);
      const fs = (): FakeFs => healthy().dir('/srv/mcpack-gate/private', GATE, 0o700);
      const atPrivate = atCwd('/srv/mcpack-gate/private');
      expect(upstreamLaunch(inputOf([UPSTREAM], atPrivate), fs().io({ cwd: '/srv/mcpack-gate/private' })).private).toEqual([
        { path: '/srv/mcpack-gate/private', kind: 'leaf' },
      ]);
      expect(judge(fs(), {}, atPrivate, { cwd: '/srv/mcpack-gate/private' })).toEqual(PASS);
      // The gate user's, readable by others: mode, as a given cwd.
      expect(judge(healthy().dir('/srv/shared', GATE, 0o755), {}, atCwd('/srv/shared'), { cwd: '/srv/shared' }).mode).toMatch(/^\/srv\/shared /);
    });

    it('a given cwd is judged in its place: the inherited one isn\'t added beside it', () => {
      const launch = upstreamLaunch(inputOf([{ ...UPSTREAM, cwd: '/opt/mcpack-upstream' }]), healthy().io());
      expect(launch.trusted).toContainEqual({ path: '/opt/mcpack-upstream', kind: 'leaf' });
      expect(launch.trusted).not.toContainEqual({ path: '/srv/mcpack-gate', kind: 'leaf' });
    });
  });
});

// ─── What can't be examined ────────────────────────────────────────────────────

describe('EN-13b-7: anything unknown fails closed (draft §1.4: every check fails when it can\'t see)', () => {
  it('the command: missing, not a file, a component unreadable, a link unreadable or looping, its header unreadable', () => {
    // Where resolving stopped: the first component that doesn't exist.
    expect(judge(healthy(), { command: '/opt/gone/node' }).upstream).toBe(D.unexaminable('files', '/opt/gone', 'ENOENT'));
    expect(judge(healthy(), { command: '/opt/mcpack-upstream/gone' }).upstream).toBe(D.unexaminable('files', '/opt/mcpack-upstream/gone', 'ENOENT'));
    expect(judge(healthy(), { command: '/opt/mcpack-upstream/lib' }).upstream).toBe(D.unexaminable('files', '/opt/mcpack-upstream/lib', 'directory'));
    expect(judge(healthy().other('/opt/tools/fifo', 'fifo'), { command: '/opt/tools/fifo' }).upstream).toBe(D.unexaminable('files', '/opt/tools/fifo', 'fifo'));
    const denied = healthy();
    denied.lstatErrors.set('/usr/bin', 'EACCES');
    expect(judge(denied).upstream).toBe(D.unexaminable('files', '/usr/bin', 'EACCES'));
    const unreadable = healthy().link('/usr/local/bin/node', '/usr/bin/node');
    unreadable.readlinkErrors.set('/usr/local/bin/node', 'EIO');
    expect(judge(unreadable, { command: '/usr/local/bin/node' }).upstream).toBe(D.unexaminable('files', '/usr/local/bin/node', 'EIO'));
    const loop = healthy().link('/opt/tools/loop', '/opt/tools/loop');
    expect(judge(loop, { command: '/opt/tools/loop' }).upstream).toBe(D.unexaminable('files', '/opt/tools/loop', 'ELOOP'));
    const header = healthy().program('/opt/tools/files-server');
    header.headers.set('/opt/tools/files-server', { error: 'EIO' });
    expect(judge(header, { command: '/opt/tools/files-server', args: [] }, withCode(['/opt/tools/files-server'])).upstream).toBe(
      D.unexaminable('files', '/opt/tools/files-server', 'EIO'),
    );
    const slash = healthy();
    slash.lstatErrors.set('/', 'EIO');
    expect(judge(slash).upstream).toBe(D.unexaminable('files', '/', 'EIO'));
  });

  it('an upstreamCode entry: a missing one is owner\'s to fail; one that can\'t be examined fails upstream', () => {
    expect(judge(healthy(), {}, withCode(['/opt/mcpack-upstream', '/opt/gone']))).toEqual({
      upstream: 'pass',
      owner: "/opt/gone can't be examined (ENOENT)",
      mode: "/opt/gone can't be examined (ENOENT)",
    });
    const denied = healthy().dir('/opt/secret', 0, 0o700);
    denied.lstatErrors.set('/opt/secret/code', 'EACCES');
    expect(judge(denied, {}, withCode(['/opt/mcpack-upstream', '/opt/secret/code'])).upstream).toBe(D.unexaminable('files', '/opt/secret/code', 'EACCES'));
  });

  it('a seam read or the process\'s facts that throw instead of answering: the upstream fails, never the check', () => {
    const throwing = (error: unknown): EnforceIo => ({
      ...healthy().io(),
      lstat: () => {
        throw error;
      },
    });
    const input = inputOf([UPSTREAM]);
    expect(upstreamLaunch(input, throwing(Object.assign(new Error('denied'), { code: 'EPERM' }))).failure).toBe(D.unexaminable('files', '/', 'EPERM'));
    expect(upstreamLaunch(input, throwing(new Error('broken'))).failure).toBe(D.unexaminable('files', '/', 'error'));
    const facts = Object.defineProperty({ ...healthy().io() }, 'pathFacts', {
      get: () => {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    }) as EnforceIo;
    expect(judgeUpstreams(input, facts, () => ({ ...FACTS, ...facts.pathFacts })).failure).toBe(D.unexaminable('files', '/', 'ENOENT'));
  });
});

// ─── Several upstreams, odd entries ────────────────────────────────────────────

describe('EN-13b-8: each upstream is judged; the first failure is the detail', () => {
  it('the first failing upstream in order; a malformed entry fails closed; the ID is shown escaped', () => {
    const results = runEnforceCheck(inputOf([UPSTREAM, { ...UPSTREAM, id: 'second', command: 'node' }, { ...UPSTREAM, id: 'third', command: '/usr/bin/env' }]), healthy().io());
    expect(results[CHECK_IDS.indexOf('upstream')]!.detail).toBe(D.relative('second', 'node'));
    // `upstreams` not a list (readUpstreams refuses it first): judged as one entry, which has no command.
    expect(upstreamLaunch(inputOf({ id: 'odd' }), healthy().io()).failure).toBe(D.relative('odd', '""'));
    expect(upstreamLaunch(inputOf([7]), healthy().io()).failure).toBe(D.relative('', '""'));
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, id: 'a\u202eb', command: 'x' }]), healthy().io()).failure).toBe(D.relative('a\\u{202e}b', 'x'));
    expect(upstreamLaunch(inputOf([]), healthy().io())).toEqual({ failure: undefined, trusted: [{ path: '/opt/mcpack-upstream', kind: 'tree' }], private: [] });
  });

  it('two upstreams that pass: each is judged, upstreamCode resolved once', () => {
    const fs = healthy();
    const launch = upstreamLaunch(inputOf([UPSTREAM, { ...UPSTREAM, id: 'second', args: ['/opt/mcpack-upstream/lib/tools.mjs'] }]), fs.io());
    expect(launch.failure).toBeUndefined();
    expect(launch.trusted).toContainEqual({ path: '/opt/mcpack-upstream/lib/tools.mjs', kind: 'leaf' });
    expect(fs.lstats.filter((path) => path === '/opt/mcpack-upstream')).toHaveLength(3); // the root once, each entry point once
  });

  it('a directory that can\'t be read again after resolving passed through it (`..` back to it) fails', () => {
    const fs = healthy();
    const io = fs.io();
    let reads = 0;
    const flaky: EnforceIo = { ...io, lstat: (path) => (path === '/opt' && ++reads > 1 ? { error: 'EIO' } : io.lstat!(path)) };
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, cwd: '/opt/mcpack-upstream/..' }]), flaky).failure).toBe(D.unexaminable('files', '/opt', 'EIO'));
  });
});

// ─── The header read ───────────────────────────────────────────────────────────

describe('EN-13b-9: the header test and the system\'s read (src/enforce/binary.ts)', () => {
  it('nativeHeader on Linux: this processor\'s ELF passes; every other field fails closed', () => {
    const ok = (bytes: Uint8Array, arch = 'x64', endianness = 'LE'): boolean => nativeHeader(bytes, 'linux', arch, endianness).native;
    expect(ok(elfWith())).toBe(true);
    expect(ok(elfWith({ type: 3 }))).toBe(true); // ET_DYN
    for (const [arch, machine] of Object.entries({ arm64: 183, ia32: 3, arm: 40, ppc64: 21, s390x: 22, riscv64: 243, loong64: 258 })) {
      const narrow = arch === 'ia32' || arch === 'arm';
      expect(ok(elfWith({ cls: narrow ? 1 : 2, machine }), arch), arch).toBe(true);
      expect(ok(elfWith({ cls: narrow ? 2 : 1, machine }), arch), arch).toBe(false);
    }
    expect(ok(elfWith({ machine: 183 }))).toBe(false);
    expect(ok(elfWith({ cls: 1 }))).toBe(false);
    expect(ok(elfWith({ data: 2 }))).toBe(false);
    expect(ok(elfWith({ version: 2 }))).toBe(false);
    expect(ok(elfWith({ type: 1 }))).toBe(false); // ET_REL
    expect(ok(elfWith({ type: 4 }))).toBe(false); // ET_CORE
    expect(ok(elfWith().slice(0, 19))).toBe(false);
    expect(ok(elfWith(), 'mips')).toBe(false);
    // Big-endian: the fields are read in the file's own order.
    expect(ok(elfWith({ data: 2, big: true }), 's390x', 'BE')).toBe(false); // machine 62 isn't s390x
    expect(ok(elfWith({ data: 2, big: true, machine: 22 }), 's390x', 'BE')).toBe(true);
    expect(ok(elfWith({ data: 2, big: true, machine: 22 }), 's390x', 'LE')).toBe(false);
    expect(ok(elfWith({ data: 1, machine: 22 }), 's390x', 'BE')).toBe(false);
    expect(nativeHeader(elfWith({ machine: 183 }), 'linux', 'x64', 'LE')).toEqual({ native: false, wanted: 'x86-64 ELF' });
    expect(nativeHeader(elfWith(), 'linux', 'mips', 'LE')).toEqual({ native: false });
    expect(nativeHeader(script(), 'linux', 'x64', 'LE')).toEqual({ native: false });
    expect(nativeHeader(thinMachO(), 'linux', 'x64', 'LE')).toEqual({ native: false });
  });

  it('nativeHeader on macOS: thin arm64 or x86-64 for this processor, or a fat file with its slice', () => {
    const mac = (bytes: Uint8Array, arch = 'arm64'): ReturnType<typeof nativeHeader> => nativeHeader(bytes, 'darwin', arch, 'LE');
    const ARM = 0x0100000c;
    const X86 = 0x01000007;
    expect(mac(thinMachO(ARM)).native).toBe(true);
    expect(mac(thinMachO(X86), 'x64').native).toBe(true);
    expect(mac(thinMachO(X86))).toEqual({ native: false, wanted: 'arm64 Mach-O' }); // Rosetta's program is refused
    expect(mac(thinMachO(ARM), 'x64')).toEqual({ native: false, wanted: 'x86-64 Mach-O' });
    expect(mac(thinMachO(ARM, 1)).native).toBe(false); // MH_OBJECT
    expect(mac(thinMachO(ARM, 6)).native).toBe(false); // MH_DYLIB
    expect(mac(thinMachO(ARM, 2, 0xfeedface)).native).toBe(false); // 32-bit
    expect(mac(machO(0xfeedface, true)).native).toBe(false);
    expect(mac(machO(0xfeedfacf, false)).native).toBe(false); // big-endian 64-bit
    expect(mac(thinMachO(ARM).slice(0, 15)).native).toBe(false);
    expect(mac(thinMachO(ARM), 'ppc64')).toEqual({ native: false });
    expect(mac(fat([X86, ARM])).native).toBe(true);
    expect(mac(fat([X86, ARM], 0xcafebabf)).native).toBe(true);
    expect(mac(fat([X86, ARM]), 'x64').native).toBe(true);
    expect(mac(fat([X86]))).toEqual({ native: false, wanted: 'arm64 Mach-O' });
    expect(mac(fat([ARM]), 'ppc64')).toEqual({ native: false });
    expect(mac(fat(new Array<number>(16).fill(X86).fill(ARM, 15), 0xcafebabf)).native).toBe(true); // 16 entries fit
    // A Java class file (major version 52 where the count is), a count of 0 or over 16, or entries past the bytes read.
    expect(mac(fat([ARM], 0xcafebabe, 52))).toEqual({ native: false });
    expect(mac(fat([ARM], 0xcafebabe, 0))).toEqual({ native: false });
    expect(mac(fat([ARM], 0xcafebabe, 17))).toEqual({ native: false });
    expect(mac(fat([ARM]).slice(0, 20))).toEqual({ native: false });
    expect(mac(Uint8Array.from([0xca, 0xfe, 0xba, 0xbe]))).toEqual({ native: false });
    expect(mac(elfWith())).toEqual({ native: false });
    expect(mac(new Uint8Array(0))).toEqual({ native: false });
  });

  it('nativeHeader on any other platform fails closed; the defaults are this machine\'s', () => {
    expect(nativeHeader(elfWith(), 'win32', 'x64', 'LE')).toEqual({ native: false });
    expect(nativeHeader(thinMachO(), 'freebsd', 'arm64', 'LE')).toEqual({ native: false });
    expect(nativeHeader(elf()).native).toBe(true);
    expect(HEADER_BYTES).toBe(1024);
  });

  it('systemCommandHeader on real files: the first bytes; a short file whole; a FIFO, a directory, a link and a missing path refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpack-upstream-'));
    dirs.push(dir);
    const long = Uint8Array.from([...elf(), ...new Uint8Array(100).fill(9)]);
    writeFileSync(join(dir, 'server'), long);
    writeFileSync(join(dir, 'short'), Uint8Array.from([0x7f, 0x45]));
    symlinkSync(join(dir, 'server'), join(dir, 'link'));
    mkdirSync(join(dir, 'sub'));
    execFileSync('mkfifo', [join(dir, 'fifo')]);
    expect(systemCommandHeader(join(dir, 'server'))).toEqual(long.slice(0, HEADER_BYTES));
    expect(systemCommandHeader(join(dir, 'short'))).toEqual(Uint8Array.from([0x7f, 0x45]));
    // Opened without blocking: a FIFO with no writer answers at once.
    expect(systemCommandHeader(join(dir, 'fifo'))).toEqual({ error: 'not a regular file' });
    expect(systemCommandHeader(join(dir, 'sub'))).toEqual({ error: 'not a regular file' });
    expect(systemCommandHeader(join(dir, 'link'))).toEqual({ error: 'ELOOP' });
    expect(systemCommandHeader(join(dir, 'missing'))).toEqual({ error: 'ENOENT' });
  });

  it('with no seam member the check reads the file itself (the header of a real file)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpack-upstream-'));
    dirs.push(dir);
    const command = join(dir, 'files-server');
    writeFileSync(command, elf(), { mode: 0o755 });
    const io = { ...HEALTHY_IO, commandHeader: undefined, lstat: undefined, readlink: undefined, readdir: undefined, pathFacts: { ...FACTS, uid: process.geteuid?.() ?? GATE } };
    const enforce = { ...REFERENCE, upstreamCode: [command], launcher: { ...REFERENCE.launcher, cwd: dir } };
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, command, args: [] }], enforce), io as EnforceIo).failure).toBeUndefined();
    writeFileSync(command, script());
    expect(upstreamLaunch(inputOf([{ ...UPSTREAM, command, args: [] }], enforce), { ...io } as EnforceIo).failure).toBe(D.unsupported('files', command));
  });
});

// ─── Declared programs (board decision of 2026-12-16) ──────────────────────────

/** One `config.enforce.declaredPrograms` entry. */
type Declared = NonNullable<EnforceConfig['declaredPrograms']>[number];

/** The decision's example: Perl, by a link named `perl`, running a script, with its module folder and Perl's own library. */
const BILLING = Object.freeze({ id: 'billing', transport: 'stdio', command: '/usr/bin/perl', args: ['/opt/billing/server.pl'] });
const BILLING_DECLARED: Declared = Object.freeze({
  upstream: 'billing',
  program: '/usr/bin/perl5.38.2',
  code: Object.freeze(['/opt/billing/server.pl', '/opt/billing/lib', '/usr/share/perl/5.38']),
});

/** A Python upstream: `healthy()`'s `/usr/bin/python3`, a link to `python3.12`, running a script with `-I`. */
const REPORTS = Object.freeze({ id: 'reports', transport: 'stdio', command: '/usr/bin/python3', args: ['-I', '/opt/reports/server.py'] });
const REPORTS_DECLARED: Declared = Object.freeze({ upstream: 'reports', program: '/usr/bin/python3.12', code: Object.freeze(['/opt/reports', '/usr/lib/python3.12']) });

/** §1.3's `config.enforce` with these declared programs. */
function declaring(...entries: Declared[]): EnforceConfig {
  return { ...REFERENCE, declaredPrograms: entries };
}

/** A machine with Perl (`/usr/bin/perl` a link to `perl5.38.2`), the billing upstream's code and Perl's library, all root's. */
function withPerl(fs: FakeFs = healthy()): FakeFs {
  return fs
    .program('/usr/bin/perl5.38.2')
    .link('/usr/bin/perl', 'perl5.38.2')
    .file('/opt/billing/server.pl')
    .file('/opt/billing/lib/Billing/Invoice.pm')
    .file('/usr/share/perl/5.38/strict.pm');
}

/** `healthy()`'s Python with the reports upstream's script and Python's library. */
function withPython(fs: FakeFs = healthy()): FakeFs {
  return fs.file('/opt/reports/server.py').file('/usr/lib/python3.12/json/__init__.py');
}

/** The `upstream` result for these upstreams under this `config.enforce`. */
function upstreamOf(fs: FakeFs, upstreams: readonly unknown[], enforce: EnforceConfig): EnforceCheckResult {
  return runEnforceCheck(inputOf(upstreams, enforce), fs.io())[CHECK_IDS.indexOf('upstream')]!;
}

describe('EN-13c-0: the declared programs\' texts', () => {
  it('the declared detail and the program that leads elsewhere, with their placeholders filled', () => {
    expect(D.declared('billing', '/usr/bin/perl5.38.2')).toBe(
      'upstream "billing" runs /usr/bin/perl5.38.2, which the operator vouches for (config.enforce.declaredPrograms)',
    );
    expect(D.declaredElsewhere('billing', '/usr/bin/perl5.36.0', '/usr/bin/perl')).toBe(
      'upstream "billing": config.enforce.declaredPrograms names /usr/bin/perl5.36.0, which doesn\'t lead to its command /usr/bin/perl',
    );
  });
});

describe('EN-13c-1: a declared program passes as declared; the same upstream without an entry fails as before', () => {
  it('declared Perl: upstream is declared, naming the upstream and its program; owner and mode pass; no header is read', () => {
    const fs = withPerl();
    expect(upstreamOf(fs, [BILLING], declaring(BILLING_DECLARED))).toEqual({ id: 'upstream', status: 'declared', detail: D.declared('billing', '/usr/bin/perl5.38.2') });
    expect(fs.headerReads).toEqual([]);
    expect(judge(withPerl(), BILLING, declaring(BILLING_DECLARED))).toEqual({ upstream: D.declared('billing', '/usr/bin/perl5.38.2'), owner: 'pass', mode: 'pass' });
  });

  it('declared Python, whose header isn\'t this machine\'s executable: declared all the same (the header test is skipped)', () => {
    const fs = withPython().program('/usr/bin/python3.12', elfWith({ machine: 0xffff }));
    expect(upstreamOf(fs, [REPORTS], declaring(REPORTS_DECLARED))).toEqual({ id: 'upstream', status: 'declared', detail: D.declared('reports', '/usr/bin/python3.12') });
    expect(fs.headerReads).toEqual([]);
    expect(judge(withPython(), REPORTS, declaring(REPORTS_DECLARED))).toMatchObject({ owner: 'pass', mode: 'pass' });
  });

  it('without an entry, or with an entry for another upstream only, the same upstreams fail by name as before', () => {
    expect(judge(withPerl(), BILLING).upstream).toBe(D.refused('billing', '/usr/bin/perl'));
    expect(judge(withPerl(), BILLING, declaring({ ...BILLING_DECLARED, upstream: 'other' })).upstream).toBe(D.refused('billing', '/usr/bin/perl'));
    expect(judge(withPython(), REPORTS).upstream).toBe(D.refused('reports', '/usr/bin/python3'));
    expect(judge(withPython(), REPORTS, declaring(BILLING_DECLARED)).upstream).toBe(D.refused('reports', '/usr/bin/python3'));
    // An entry is matched by the upstream's ID exactly.
    expect(judge(withPerl(), BILLING, declaring({ ...BILLING_DECLARED, upstream: 'Billing' })).upstream).toBe(D.refused('billing', '/usr/bin/perl'));
  });

  it('a native program upstreamCode doesn\'t name itself, declared: declared (the "names itself" rule is skipped); undeclared: fails as before', () => {
    const command = '/opt/tools/files-server';
    const fs = (): FakeFs => healthy().program(command).dir('/opt/tools/lib');
    const declared: Declared = { upstream: 'files', program: command, code: ['/opt/tools/lib'] };
    expect(judge(fs(), { command, args: ['--stdio'] }, declaring(declared))).toEqual({ upstream: D.declared('files', command), owner: 'pass', mode: 'pass' });
    expect(judge(fs(), { command, args: ['--stdio'] }).upstream).toBe(D.notNamed('files', command));
  });

  it('the paths it adds: the working directory and the program as leaves, each code path as a tree, a file entry\'s directory as a tree, the arguments by owner', () => {
    const launch = upstreamLaunch(inputOf([BILLING], declaring(BILLING_DECLARED)), withPerl().io());
    expect(launch).toEqual({
      failure: undefined,
      declared: D.declared('billing', '/usr/bin/perl5.38.2'),
      trusted: [
        { path: '/opt/mcpack-upstream', kind: 'tree' },
        { path: '/srv/mcpack-gate', kind: 'leaf' },
        { path: '/usr/bin/perl5.38.2', kind: 'leaf' },
        { path: '/opt/billing/server.pl', kind: 'tree' },
        { path: '/opt/billing', kind: 'tree' },
        { path: '/opt/billing/lib', kind: 'tree' },
        { path: '/usr/share/perl/5.38', kind: 'tree' },
        { path: '/opt/billing/server.pl', kind: 'leaf' },
      ],
      private: [],
    });
    expect(Object.isFrozen(launch)).toBe(true);
    expect(upstreamResult(launch)).toEqual({ id: 'upstream', status: 'declared', detail: D.declared('billing', '/usr/bin/perl5.38.2') });
  });

  it('upstreamCode\'s own file entries are still resolved for a declared upstream: their directories are walked', () => {
    const fs = withPerl().program('/opt/mcpack-upstream/bin/helper').file('/opt/mcpack-upstream/bin/plugin.so', AGENT);
    const enforce = { ...declaring(BILLING_DECLARED), upstreamCode: ['/opt/mcpack-upstream/bin/helper'] };
    expect(judge(fs, BILLING, enforce)).toMatchObject({ upstream: D.declared('billing', '/usr/bin/perl5.38.2'), owner: `/opt/mcpack-upstream/bin/plugin.so belongs to user ${AGENT}, not root` });
  });
});

describe('EN-13c-2: the program must lead, through its links, to the file the command leads to', () => {
  /** Perl 5.36 beside 5.38; a link to each, one relative. */
  const fs = (): FakeFs =>
    withPerl()
      .program('/usr/bin/perl5.36.0')
      .link('/usr/local/bin/perl', '/usr/bin/perl5.36.0')
      .link('/usr/local/bin/perl-current', '../../bin/perl');
  const as = (program: string, machine: FakeFs = fs()): string => judge(machine, BILLING, declaring({ ...BILLING_DECLARED, program })).upstream;

  it('another file fails, by its path or through a link; a missing program and a directory lead nowhere it could be', () => {
    expect(as('/usr/bin/perl5.36.0')).toBe(D.declaredElsewhere('billing', '/usr/bin/perl5.36.0', '/usr/bin/perl'));
    expect(as('/usr/local/bin/perl')).toBe(D.declaredElsewhere('billing', '/usr/local/bin/perl', '/usr/bin/perl'));
    expect(as('/usr/bin/perl6')).toBe(D.declaredElsewhere('billing', '/usr/bin/perl6', '/usr/bin/perl'));
    expect(as('/opt/gone/perl')).toBe(D.declaredElsewhere('billing', '/opt/gone/perl', '/usr/bin/perl'));
    expect(as('/usr/bin')).toBe(D.declaredElsewhere('billing', '/usr/bin', '/usr/bin/perl'));
    // The command's link itself is not its file: a program equal to a link's target is judged by where the command leads.
    const relinked = fs().link('/usr/bin/perl', 'perl5.36.0');
    expect(as('/usr/bin/perl5.38.2', relinked)).toBe(D.declaredElsewhere('billing', '/usr/bin/perl5.38.2', '/usr/bin/perl'));
  });

  it('the same file through links passes: the command\'s own path, an absolute link, a relative link; the detail names the program as given', () => {
    expect(as('/usr/bin/perl')).toBe(D.declared('billing', '/usr/bin/perl'));
    expect(as('/bin/perl5.38.2')).toBe(D.declared('billing', '/bin/perl5.38.2'));
    expect(as('/usr/local/bin/perl-current')).toBe(D.declared('billing', '/usr/local/bin/perl-current'));
  });

  it('a program that can\'t be examined fails closed; one that passes through an agent\'s link fails owner (it joins the trusted set)', () => {
    const denied = fs();
    denied.lstatErrors.set('/usr/local/bin', 'EACCES');
    expect(as('/usr/local/bin/perl-current', denied)).toBe(D.unexaminable('billing', '/usr/local/bin', 'EACCES'));
    const looping = fs().link('/usr/local/bin/loop', '/usr/local/bin/loop');
    expect(as('/usr/local/bin/loop', looping)).toBe(D.unexaminable('billing', '/usr/local/bin/loop', 'ELOOP'));
    const agents = fs().link('/home/agent/perl', '/usr/bin/perl5.38.2', AGENT);
    expect(judge(agents, BILLING, declaring({ ...BILLING_DECLARED, program: '/home/agent/perl' }))).toMatchObject({
      upstream: D.declared('billing', '/home/agent/perl'),
      owner: `/home/agent belongs to user ${AGENT}`,
    });
  });
});

describe('EN-13c-3: a declared upstream keeps every rule that isn\'t about its program', () => {
  const run = (over: Record<string, unknown>, fs: FakeFs = withPerl(), enforce: EnforceConfig = declaring(BILLING_DECLARED)): string =>
    judge(fs, { ...BILLING, ...over }, enforce).upstream;

  it('a launch-sensitive env name fails; HOME passes', () => {
    for (const name of ['LD_PRELOAD', 'NODE_OPTIONS', 'PATH', 'BASH_ENV', 'DYLD_INSERT_LIBRARIES']) {
      expect(run({ env: ['LANG', name] }), name).toBe(D.env('billing', name));
    }
    expect(run({ env: ['HOME', 'LANG'] })).toBe(D.declared('billing', '/usr/bin/perl5.38.2'));
  });

  it('an argument another user owns fails, the first included (the script Perl runs), as for the native form', () => {
    expect(run({ args: ['/opt/billing/server.pl', '/home/agent/notes.txt'] })).toBe(D.argument('billing', '/home/agent/notes.txt', AGENT));
    expect(run({ args: ['/home/agent/server.pl'] }, withPerl().file('/home/agent/server.pl', AGENT))).toBe(D.argument('billing', '/home/agent/server.pl', AGENT));
    // Relative, against the working directory, both ways.
    expect(run({ cwd: '/home/agent', args: ['server.pl'] }, withPerl().file('/home/agent/server.pl', AGENT))).toBe(
      D.argument('billing', '/home/agent/server.pl', AGENT),
    );
    // The gate user's argument is private; root's trusted; neither fails.
    expect(run({ args: ['/opt/billing/server.pl', '/srv/mcpack-gate/gate.config.json'] })).toBe(D.declared('billing', '/usr/bin/perl5.38.2'));
  });

  it('a relative or bare command fails, before anything is read', () => {
    for (const command of ['perl', './perl', 'bin/perl5.38.2']) {
      const fs = withPerl();
      expect(upstreamLaunch(inputOf([{ ...BILLING, command }], declaring(BILLING_DECLARED)), fs.io()).failure, command).toBe(D.relative('billing', command));
      expect(fs.lstats).toEqual([]);
      expect(run({ command }), command).toBe(D.relative('billing', command));
    }
  });

  it('a command that isn\'t a regular file fails: a directory, a FIFO, a missing path', () => {
    expect(run({ command: '/opt/billing/lib' }, withPerl(), declaring({ ...BILLING_DECLARED, program: '/opt/billing/lib' }))).toBe(
      D.unexaminable('billing', '/opt/billing/lib', 'directory'),
    );
    const fifo = withPerl().other('/opt/billing/pipe', 'fifo');
    expect(run({ command: '/opt/billing/pipe' }, fifo, declaring({ ...BILLING_DECLARED, program: '/opt/billing/pipe' }))).toBe(
      D.unexaminable('billing', '/opt/billing/pipe', 'fifo'),
    );
    expect(run({ command: '/usr/bin/perl7' })).toBe(D.unexaminable('billing', '/usr/bin/perl7', 'ENOENT'));
  });

  it('the working directory\'s rule and upstreamCode\'s still apply', () => {
    expect(run({ cwd: 'opt/billing' })).toBe(D.unexaminable('billing', 'opt/billing', 'not an absolute path'));
    expect(run({ cwd: '/opt/billing/server.pl' })).toBe(D.unexaminable('billing', '/opt/billing/server.pl', 'file'));
    expect(judge(withPerl(), { ...BILLING, cwd: '/home/agent' }, declaring(BILLING_DECLARED)).owner).toBe(`/home/agent belongs to user ${AGENT}, not user ${GATE}`);
    const { upstreamCode: _, ...noCode } = declaring(BILLING_DECLARED);
    expect(run({}, withPerl(), noCode)).toBe(D.noCode);
  });
});

describe('EN-13c-4: the program and each code path go through owner and mode as upstreamCode entries do', () => {
  const run = (fs: FakeFs, declared: Declared = BILLING_DECLARED): Outcome => judge(fs, BILLING, declaring(declared));
  /** The detail when the billing upstream passes (a function: the texts are read when a test runs). */
  const passing = (): string => D.declared('billing', '/usr/bin/perl5.38.2');

  it('a group-writable code path fails mode; one another user owns fails owner; a missing one fails owner', () => {
    expect(run(withPerl().dir('/opt/billing/lib', 0, 0o775))).toEqual({ upstream: passing(), owner: 'pass', mode: '/opt/billing/lib is writable by group or others' });
    expect(run(withPerl().dir('/opt/billing/lib', AGENT))).toEqual({ upstream: passing(), owner: `/opt/billing/lib belongs to user ${AGENT}, not root`, mode: 'pass' });
    expect(run(withPerl().dir('/usr/share/perl/5.38', 0, 0o777))).toMatchObject({ mode: '/usr/share/perl/5.38 is writable by group or others' });
    expect(run(withPerl(), { ...BILLING_DECLARED, code: [...BILLING_DECLARED.code, '/opt/billing/gone'] })).toEqual({
      upstream: passing(),
      owner: "/opt/billing/gone can't be examined (ENOENT)",
      mode: "/opt/billing/gone can't be examined (ENOENT)",
    });
  });

  it('a code tree is walked in full, and a file entry\'s directory too: another user\'s module or sibling fails owner', () => {
    expect(run(withPerl().file('/opt/billing/lib/Billing/Invoice.pm', AGENT)).owner).toBe(`/opt/billing/lib/Billing/Invoice.pm belongs to user ${AGENT}, not root`);
    expect(run(withPerl().file('/opt/billing/helper.pl', AGENT)).owner).toBe(`/opt/billing/helper.pl belongs to user ${AGENT}, not root`);
    expect(run(withPerl().file('/opt/billing/server.pl', 0, 0o664)).mode).toBe('/opt/billing/server.pl is writable by group or others');
    // The directories above a code path are judged as components.
    expect(run(withPerl().dir('/opt/billing', 0, 0o777)).mode).toMatch(/^\/opt\/billing /);
  });

  it('the program: group-writable fails mode, another user\'s fails owner, and so does its directory', () => {
    expect(run(withPerl().program('/usr/bin/perl5.38.2', elf(), AGENT)).owner).toBe(`/usr/bin/perl5.38.2 belongs to user ${AGENT}, not root`);
    const writable = withPerl();
    writable.nodes.set('/usr/bin/perl5.38.2', { type: 'file', uid: 0, mode: 0o100775 });
    expect(run(writable).mode).toBe('/usr/bin/perl5.38.2 is writable by group or others');
    // The program as given, beside the command: a link in a directory another user owns.
    const linked = withPerl().dir('/opt/perl/bin', AGENT).link('/opt/perl/bin/perl', '/usr/bin/perl5.38.2');
    expect(run(linked, { ...BILLING_DECLARED, program: '/opt/perl/bin/perl' })).toMatchObject({
      upstream: D.declared('billing', '/opt/perl/bin/perl'),
      owner: `/opt/perl/bin belongs to user ${AGENT}`,
    });
  });

  it('a code path that can\'t be examined fails upstream, as an upstreamCode entry does', () => {
    const denied = withPerl();
    denied.lstatErrors.set('/opt/billing/lib', 'EACCES');
    expect(run(denied).upstream).toBe(D.unexaminable('billing', '/opt/billing/lib', 'EACCES'));
  });
});

describe('EN-13c-5: several upstreams: a failure in any is the check\'s; otherwise one declared makes it declared', () => {
  const NATIVE = Object.freeze({ ...UPSTREAM, command: '/opt/mcpack-upstream/bin/files-server', args: ['--stdio'] });
  const machine = (): FakeFs => withPython(withPerl()).program(NATIVE.command);
  const enforce = (...entries: Declared[]): EnforceConfig => ({ ...declaring(...entries), upstreamCode: ['/opt/mcpack-upstream', NATIVE.command] });

  it('one declared and one native: declared, naming only the declared one; a failing third: fail, with its detail', () => {
    expect(upstreamOf(machine(), [BILLING, NATIVE], enforce(BILLING_DECLARED))).toEqual({
      id: 'upstream',
      status: 'declared',
      detail: D.declared('billing', '/usr/bin/perl5.38.2'),
    });
    expect(upstreamOf(machine(), [NATIVE, BILLING, { ...UPSTREAM, id: 'third', command: 'node' }], enforce(BILLING_DECLARED))).toEqual({
      id: 'upstream',
      status: 'fail',
      detail: D.relative('third', 'node'),
    });
    // The native one alone, with the declaration unused: pass.
    expect(upstreamOf(machine(), [NATIVE], enforce(BILLING_DECLARED))).toEqual({ id: 'upstream', status: 'pass', detail: '' });
  });

  it('a declared upstream that fails is the check\'s failure; an undeclared Python beside a declared Perl fails', () => {
    expect(upstreamOf(machine(), [{ ...BILLING, env: ['LD_PRELOAD'] }, NATIVE], enforce(BILLING_DECLARED))).toEqual({
      id: 'upstream',
      status: 'fail',
      detail: D.env('billing', 'LD_PRELOAD'),
    });
    expect(upstreamOf(machine(), [BILLING, REPORTS], enforce(BILLING_DECLARED))).toEqual({ id: 'upstream', status: 'fail', detail: D.refused('reports', '/usr/bin/python3') });
  });

  it('two declared: both named, in order, joined by "; "', () => {
    expect(upstreamOf(machine(), [REPORTS, NATIVE, BILLING], enforce(BILLING_DECLARED, REPORTS_DECLARED))).toEqual({
      id: 'upstream',
      status: 'declared',
      detail: `${D.declared('reports', '/usr/bin/python3.12')}; ${D.declared('billing', '/usr/bin/perl5.38.2')}`,
    });
  });

  it('the detail is display-escaped and bounded: the ID and program escaped, a long program cut at 128 characters, 16 entries at most', () => {
    const odd = `/opt/te\u202est/${'p'.repeat(200)}`;
    const fs = healthy().program(odd).dir('/opt/te\u202est/lib');
    const declared: Declared = { upstream: 'a\u202eb', program: odd, code: ['/opt/te\u202est/lib'] };
    const result = upstreamOf(fs, [{ id: 'a\u202eb', transport: 'stdio', command: odd, args: [] }], declaring(declared));
    const escaped = `/opt/te\\u{202e}st/${'p'.repeat(200)}`;
    expect(result).toEqual({ id: 'upstream', status: 'declared', detail: D.declared('a\\u{202e}b', `${escaped.slice(0, 127)}…`) });
    // Sixteen upstreams, each declared with a program of 4,000 bytes: each part is bounded, so the detail is too.
    const many = healthy();
    const upstreams = Array.from({ length: 16 }, (_, index) => {
      const program = `/opt/p${index}/${'x'.repeat(4_000)}`;
      many.program(program).dir(`/opt/p${index}/lib`);
      return { id: `u${index}`, transport: 'stdio', command: program, args: [] };
    });
    const entries = upstreams.map((upstream) => ({ upstream: upstream.id, program: upstream.command, code: [`/opt/${upstream.command.split('/')[2]}/lib`] }));
    const sixteen = upstreamOf(many, upstreams, declaring(...entries));
    expect(sixteen.status).toBe('declared');
    expect(sixteen.detail.split('; ')).toHaveLength(16);
    expect(sixteen.detail.length).toBeLessThan(16 * 256);
  });
});

describe('EN-13c-6: watch mode has no config.enforce, so nothing is declared there', () => {
  it('the same Perl upstream in watch mode\'s report fails upstream as before (upstreamCode isn\'t given), never declared', () => {
    const watch = runEnforceCheck(inputOf([BILLING], 'watch'), withPerl().io());
    expect(watch[CHECK_IDS.indexOf('upstream')]).toEqual({ id: 'upstream', status: 'fail', detail: D.noCode });
    expect(watchLine(watch, 'none')).toContain(`upstream fail (${D.noCode})`);
    expect(watchLine(watch, 'none')).not.toContain('declared');
  });
});

// ─── 21A-29a: absolute paths inside a declared upstream's options ──────────────

describe('EN-29a-1: an absolute path inside a declared upstream\'s option is judged as an absolute argument is', () => {
  const run = (args: readonly string[], fs: FakeFs): Outcome => judge(fs, { ...BILLING, args }, declaring(BILLING_DECLARED));
  const passing = (): Outcome => ({ upstream: D.declared('billing', '/usr/bin/perl5.38.2'), owner: 'pass', mode: 'pass' });
  /** Perl's machine with an agent's module folder. */
  const machine = (): FakeFs => withPerl().dir('/home/agent/lib', AGENT).file('/home/agent/lib/Evil.pm', AGENT);
  const agents = (): string => D.argument('billing', '/home/agent/lib', AGENT);

  it('another user\'s path fails upstream, naming the path: -I/x, -Mlib=/x, --import=/x, --name=/x and clusters, before or after the script', () => {
    const options = ['-I/home/agent/lib', '-Mlib=/home/agent/lib', '--import=/home/agent/lib', '--lib=/home/agent/lib', '-wI/home/agent/lib', '-wMlib=/home/agent/lib', '-BXpycache_prefix=/home/agent/lib'];
    for (const option of options) {
      expect(run([option, '/opt/billing/server.pl'], machine()).upstream, option).toBe(agents());
      // There is no entry point for a declared program: every argument is an argument, the script's own included.
      expect(run(['/opt/billing/server.pl', option], machine()).upstream, option).toBe(agents());
    }
  });

  it('root\'s joins the trusted set as a leaf, the gate user\'s the private set; each set\'s rules then apply', () => {
    const fs = (): FakeFs => withPerl().file('/etc/billing.conf').file('/srv/mcpack-gate/billing.json', GATE, 0o600);
    const args = ['-I/etc/billing.conf', '/opt/billing/server.pl', '--config=/srv/mcpack-gate/billing.json'];
    const launch = upstreamLaunch(inputOf([{ ...BILLING, args }], declaring(BILLING_DECLARED)), fs().io());
    expect(launch.trusted).toContainEqual({ path: '/etc/billing.conf', kind: 'leaf' });
    expect(launch.private).toEqual([{ path: '/srv/mcpack-gate/billing.json', kind: 'leaf' }]);
    expect(run(args, fs())).toEqual(passing());
    // Root's but group-writable fails mode; the gate user's but readable by others fails mode.
    expect(run(args, fs().file('/etc/billing.conf', 0, 0o664)).mode).toMatch(/^\/etc\/billing\.conf /);
    expect(run(args, fs().file('/srv/mcpack-gate/billing.json', GATE, 0o644)).mode).toMatch(/^\/srv\/mcpack-gate\/billing\.json /);
  });

  it('a missing path is judged as for an argument (21A-fix17): its nearest existing directory decides', () => {
    expect(run(['/opt/billing/server.pl', '--prefix=/api', '--base-path=/api/v1', '--data=/srv/mcpack-gate/missing/x'], machine())).toEqual(passing());
    expect(run(['/opt/billing/server.pl', '--out=/tmp/later.json'], machine().dir('/tmp', 0, 0o1777)).mode).toBe(
      `/tmp is writable by group or others${createdBelow('billing', 1)}`,
    );
    expect(run(['/opt/billing/server.pl', '-I/home/agent/later'], machine()).upstream).toBe(createdIn('billing', 1, undefined, '/home/agent'));
    expect(run(['/opt/billing/server.pl', '-I/opt/billing/server.pl/x'], machine())).toEqual(passing());
  });

  it('a path that can\'t be examined fails closed, as for an argument', () => {
    const fs = machine();
    fs.lstatErrors.set('/home/agent', 'EACCES');
    expect(run(['-I/home/agent/lib', '/opt/billing/server.pl'], fs).upstream).toBe(D.unexaminable('billing', 'args[0]', 'EACCES'));
  });

  it('a path with `..` is judged both as the kernel resolves it and as path.resolve writes it', () => {
    const linked = machine().dir('/home/agent/sub', AGENT).link('/srv/mcpack-gate/lnk', '/home/agent/sub', GATE);
    expect(run(['/opt/billing/server.pl', '--notes=/srv/mcpack-gate/lnk/../notes.txt'], linked).upstream).toBe(
      D.argument('billing', '/srv/mcpack-gate/lnk/../notes.txt', AGENT),
    );
  });

  it('`--` ends the options: what follows is judged only as a standalone argument; a separate `-I /x` was an argument already', () => {
    expect(run(['/opt/billing/server.pl', '--', '-I/home/agent/lib', '--lib=/home/agent/lib'], machine())).toEqual(passing());
    expect(run(['-I/home/agent/lib', '--', '/opt/billing/server.pl'], machine()).upstream).toBe(agents());
    expect(run(['/opt/billing/server.pl', '--', '/home/agent/lib'], machine()).upstream).toBe(agents());
    expect(run(['-I', '/home/agent/lib', '/opt/billing/server.pl'], machine()).upstream).toBe(agents());
  });

  it('not read as a path: a relative value, a long option without =, a word with =, another option form', () => {
    const args = ['-Ilib', '--lib=lib', '--lib/home/agent/lib', 'LIB=/home/agent/lib', '-_/home/agent/lib', '-/home/agent/lib'];
    expect(run([...args, '/opt/billing/server.pl'], machine())).toEqual(passing());
  });

  it('a value with `:` is judged anyway, as every argument is split on `:` (21A-fix17): a URL, a relative-first list', () => {
    for (const option of ['--import=file:///home/agent/lib', '--lib=:/home/agent/lib', '--lib=lib:/home/agent/lib']) {
      expect(run([option, '/opt/billing/server.pl'], machine()).upstream, option).toMatch(/^upstream "billing": its argument \/+home\/agent\/lib belongs to user /);
    }
  });

  it('a list value (`--lib=/a:/b`): each absolute part is judged, as for an argument (21A-fix15)', () => {
    expect(run(['--lib=/nowhere:/home/agent/lib', '/opt/billing/server.pl'], machine()).upstream).toBe(agents());
    expect(run(['-I/opt/billing:/home/agent/lib', '/opt/billing/server.pl'], machine()).upstream).toBe(agents());
    expect(run(['--lib=/opt/billing:/opt/billing/lib', '/opt/billing/server.pl'], machine())).toEqual(passing());
  });

  it('the first failure, in order: each argument\'s own reading, then the paths inside it, argument by argument', () => {
    expect(run(['--notes=/home/agent/notes.txt', '-I/home/agent/lib'], machine()).upstream).toBe(D.argument('billing', '/home/agent/notes.txt', AGENT));
    expect(run(['-I/home/agent/lib', '/home/agent/notes.txt'], machine()).upstream).toBe(agents());
  });
});

describe('EN-29a-2: only a declared upstream\'s options are read for paths; the native and Node forms are unchanged', () => {
  it('the native form: a path inside an option isn\'t judged; the same path as an argument is', () => {
    const command = '/opt/tools/files-server';
    const fs = (): FakeFs => healthy().program(command).dir('/home/agent/lib', AGENT);
    expect(judge(fs(), { command, args: ['-I/home/agent/lib', '--data=/home/agent/lib'] }, withCode([command]))).toEqual(PASS);
    expect(judge(fs(), { command, args: ['/home/agent/lib'] }, withCode([command])).upstream).toBe(D.argument('files', '/home/agent/lib', AGENT));
  });

  it('the Node form: the program\'s own options after its entry point aren\'t read for paths', () => {
    expect(judge(healthy().dir('/home/agent/lib', AGENT), { args: ['/opt/mcpack-upstream/server.js', '--data=/home/agent/lib', '-I/home/agent/lib'] })).toEqual(PASS);
  });
});

// ─── A proxy start ─────────────────────────────────────────────────────────────

const FIXTURE = join(PROXY_FIXTURES, 'proxy-upstream.mjs');

function startsIn(log: string): number {
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('"start"')).length : 0;
}

describe('EN-13b-10: a proxy start (§1.5 steps 2 and 3): the upstream is judged before it starts and before a secret file is read', () => {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-upstream-start-'));
  dirs.push(root);

  it('enforce: a refused upstream starts nothing and reads no secret file; the passing one starts', async () => {
    const log = join(root, 'refused.log');
    const refused: MCPackProxyConfig = {
      allowAll: true,
      enforce: { ...enforceFixture(), upstreamCode: [PROXY_FIXTURES, '/usr/bin/timeout'] },
      upstreams: [
        {
          id: 'payments',
          transport: 'stdio',
          command: '/usr/bin/timeout',
          args: ['10', process.execPath, FIXTURE, `--log=${log}`],
          secretFiles: { UPSTREAM_TOKEN: join(root, 'missing-secret') },
        },
      ],
    };
    await expect(startProxy(refused, { enforceIo: HEALTHY_IO })).rejects.toThrow(
      'MCPack: config.enforce is given, but the separate-OS-user check failed: upstream (upstream "payments" runs /usr/bin/timeout, an interpreter, launcher or process wrapper MCPack refuses in enforce mode).',
    );
    expect(startsIn(log)).toBe(0);

    const okLog = join(root, 'ok.log');
    const surface = await startProxy(
      { allowAll: true, enforce: enforceFixture(), upstreams: [{ id: 'payments', transport: 'stdio', command: process.execPath, args: [FIXTURE, `--log=${okLog}`] }] },
      { enforceIo: HEALTHY_IO },
    );
    try {
      expect(surface.handle.metrics().copy).toMatchObject({ mode: 'enforce', enforcement: { checked: true, failed: [] } });
      expect(startsIn(okLog)).toBe(1);
    } finally {
      await surface.handle.destroy();
    }
  }, SPAWN_TIMEOUT);

  it('the proxy fixtures\' directory is enforceFixture()\'s upstreamCode', () => {
    expect(enforceFixture().upstreamCode).toEqual([PROXY_FIXTURES]);
    expect(PROXY_FIXTURES).toBe(fileURLToPath(new URL('./support', import.meta.url)));
  });
});

// ─── A proxy start with a declared program ─────────────────────────────────────

/** The fixture upstream's tools as it declares them (test/manifest.test.ts and test/proxy.test.ts pin the same list). */
function fixtureTools(): ToolDefinition[] {
  const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object' as const, properties, required });
  return [
    { name: 'echo', description: 'Echo the request it received', inputSchema: object({ text: { type: 'string' } }) },
    { name: 'env_report', description: 'Report its own environment', inputSchema: object({}) },
    { name: 'die', description: 'Exit without answering', inputSchema: object({}) },
    {
      name: 'issue_refund',
      description: 'Refund an invoice',
      inputSchema: object({ invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } }, ['invoice_id', 'amount']),
    },
    { name: 'note', description: 'Write a note', inputSchema: object({ text: { type: 'string' } }) },
  ];
}

describe('EN-13c-7: a proxy start with a declared program (board decision of 2026-12-16)', () => {
  it('enforce mode starts with upstream declared, in the report line, the metric, the writer record and journal verify; without the entry it is refused', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mcpack-declared-'));
    dirs.push(root);
    chmodSync(root, 0o700);
    // The upstream is this Node under Perl's names, so the start needs no Perl; the check reads only the seam: the link
    // and the file below, and HEALTHY_IO's answers for every other path.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const program = join(bin, 'perl5.38.2');
    const command = join(bin, 'perl');
    symlinkSync(process.execPath, program);
    symlinkSync('perl5.38.2', command);
    const io: EnforceIo = {
      ...HEALTHY_IO,
      lstat: (path) =>
        path === command ? { type: 'symlink', uid: 0, mode: 0o120777 } : path === program ? { type: 'file', uid: 0, mode: 0o100755 } : HEALTHY_IO.lstat!(path),
      readlink: (path) => (path === command ? 'perl5.38.2' : { error: 'EINVAL' }),
    };
    const tools = fixtureTools();
    const manifest = join(root, 'manifest.json');
    writeFileSync(
      manifest,
      JSON.stringify({
        mcpackManifest: 1,
        deployment: { id: 'declared-programs', generation: 1 },
        evidence: { profile: 'facts' },
        hooks: {},
        rulebook: { version: 1, tools: Object.fromEntries(tools.map((tool) => [`billing.${tool.name}`, { needsPlan: false }])), planApproverRole: 'lead', planCaps: {} },
        tools: tools.map((tool) => manifestToolEntry(tool, 'billing')),
      }),
      { mode: 0o600 },
    );
    const journal = join(root, 'journal');
    const log = join(root, 'upstream.log');
    const lines: string[] = [];
    const key = (id: string) => ({ active: { id, key: randomBytes(32) } });
    const config = (declaredPrograms: Declared[] | undefined): MCPackProxyConfig => ({
      roles: { agent: { tools: ['billing.echo', 'billing.env_report', 'billing.die', 'billing.issue_refund'] }, lead: { tools: ['billing.note'] } },
      defaultRole: 'agent',
      keys: memoryKeys({ request: key('req-1'), requestState: key('rs-1'), content: key('ct-1'), webhook: key('wh-1'), principal: key('pr-1') }),
      manifest: { file: manifest, hash: loadManifest(manifest).hash },
      journal: { dir: journal, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
      enforce: { ...enforceFixture(), ...(declaredPrograms === undefined ? {} : { declaredPrograms }) },
      upstreams: [{ id: 'billing', transport: 'stdio', command, args: [FIXTURE, `--log=${log}`] }],
    });
    const internal = {
      enforceIo: io,
      journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const },
      evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, log: (line: string) => void lines.push(line) },
    };

    // Without the entry, Perl is refused by name, before it starts.
    await expect(startProxy(config(undefined), internal)).rejects.toThrow(
      `MCPack: config.enforce is given, but the separate-OS-user check failed: upstream (${D.refused('billing', command)}).`,
    );
    expect(startsIn(log)).toBe(0);

    const surface = await startProxy(config([{ upstream: 'billing', program, code: [FIXTURE] }]), internal);
    try {
      const reports = lines.filter((line) => line.startsWith('MCPack: enforce mode'));
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatch(/^MCPack: enforce mode: the separate-OS-user check passed: root pass; .*; launcher pass; upstream declared; sudo pass; .*declaration pass\. /);
      expect(surface.handle.metrics().copy).toMatchObject({ mode: 'enforce', enforcement: { checked: true, failed: [] } });
      expect(startsIn(log)).toBe(1);
    } finally {
      await surface.handle.destroy();
    }

    // The writer record, read back by journal verify: enforce, nothing failed (declared isn't a failure, as wsl's isn't).
    const verify = async (json: boolean): Promise<string> => {
      let out = '';
      const code = await runMcpackCli(['journal', 'verify', journal, ...(json ? ['--json'] : [])], {
        stdout: { write: (text: string) => (out += text) },
        stderr: { write: () => true },
      });
      expect(code).toBe(0);
      return out;
    };
    expect((await verify(false)).split('\n').filter((line) => line.startsWith('writer:'))).toEqual(['writer: writer 1, generation 1, mode enforce, failed none']);
    expect((JSON.parse(await verify(true)) as { writers: unknown[] }).writers).toEqual([
      expect.objectContaining({ writer: 1, generation: 1, mode: 'enforce', enforcement: { checked: true, failed: [] } }),
    ]);
  }, SPAWN_TIMEOUT);
});
