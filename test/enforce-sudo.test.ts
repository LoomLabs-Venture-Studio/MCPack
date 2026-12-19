/**
 * 21A-14: the separate-OS-user check's `sudo` entry (contracts draft §1.4, the `sudo` row, "The `sudo` and `doas`
 * reader" and vectors 1 to 29; §1.6's detail texts; §1.10's seam). Every policy file here is a fixture fed through the
 * seam's reads: no test reads this machine's `sudoers` (§1.10). The accounts are the CI job's fixture names (§1.11).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import { CHECK_IDS, runEnforceCheck } from '../src/enforce/check.js';
import { enforceFailText, enforcePassLine, UNREADABLE_WORDING } from '../src/enforce/report.js';
import type { EnforceCheckInput, EnforceCheckResult } from '../src/enforce/check.js';
import { readEnforceConfig } from '../src/enforce/config.js';
import { SYSTEM_READS } from '../src/enforce/io.js';
import type { EnforceIo, EnforceUserRead } from '../src/enforce/io.js';
import { LAUNCH_SENSITIVE_NAMES, LAUNCH_SENSITIVE_PREFIXES, SUDOERS_OPTIONS, keepsLaunchSensitive, paramEffect } from '../src/enforce/sudo/defaults.js';
import { parseDoas } from '../src/enforce/sudo/doas.js';
import { ADMIN_GROUPS, parseIdOutput, sudoersSources } from '../src/enforce/sudo/nss.js';
import { parseSudoConf } from '../src/enforce/sudo/sudoconf.js';
import { MAX_INCLUDE_DEPTH, parseSudoers } from '../src/enforce/sudo/sudoers.js';
import { assemble } from '../src/serve.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig } from '../src/types.js';
import { HEALTHY_IO, FIXTURE_USERS, HEALTHY_PATHS, enforceFixture, fixtureLookup } from './support/enforce.js';
import { GRANT, SECURE_PATH, SUDO_VECTORS, fillVector } from './support/sudo-vectors.js';

const L = '/usr/local/sbin/mcpack-gate-launcher';
const GATE_UID = 1990;
/** The launcher file's digest in the fixtures: any 64 hex digits (the reader never reads the file). */
const L_SHA256 = '0123456789abcdef'.repeat(4);
const fill = (text: string): string => fillVector(text, { launcher: L, gateUid: GATE_UID, launcherSha256: L_SHA256 });
const ENFORCE = { ...enforceFixture(), launcher: { ...enforceFixture().launcher, wrapper: L } };
const SNAPSHOT = readEnforceConfig(ENFORCE)!;

const SUDOERS = '/etc/sudoers';
const DOAS = '/etc/doas.conf';
const NSS = '/etc/nsswitch.conf';
const SUDO_CONF = '/etc/sudo.conf';

/** A file: its lines (placeholders filled, a newline after each), raw text, or why it can't be read. */
type FileSpec = readonly string[] | { readonly text: string } | 'unreadable' | 'failed';
type DirSpec = readonly string[] | 'unreadable' | 'failed';
interface Policy {
  readonly files?: Readonly<Record<string, FileSpec>>;
  readonly dirs?: Readonly<Record<string, DirSpec>>;
}

/** The seam over a fixture policy: the paths read, in order, kept in `reads`. */
function seam(policy: Policy, over: Partial<EnforceIo> = {}): EnforceIo & { readonly reads: string[] } {
  const reads: string[] = [];
  return {
    // The merged healthy seam (test/support/enforce.ts): a test of the sudo check never reads this machine's accounts,
    // processes or paths (21A-11, 21A-12a); `readTextFile`, `listDirectory`, `lookupUser` and `processUser` are its own below.
    ...HEALTHY_IO,
    readTextFile: (path) => {
      reads.push(path);
      const file = policy.files?.[path];
      if (file === undefined) return 'missing';
      if (typeof file === 'string') return file;
      return 'text' in file ? { text: file.text } : { text: file.map(fill).join('\n') + '\n' };
    },
    listDirectory: (path) => {
      reads.push(`${path}/`);
      const dir = policy.dirs?.[path];
      if (dir === undefined) return 'missing';
      return typeof dir === 'string' ? dir : { names: dir };
    },
    lookupUser: fixtureLookup,
    processUser: () => ({ name: 'mcpack-gate', uid: GATE_UID }),
    ...over,
    reads,
  };
}

function sudoOf(results: readonly EnforceCheckResult[]): EnforceCheckResult {
  return results.find((result) => result.id === 'sudo') as EnforceCheckResult;
}

function judge(policy: Policy, input: Partial<EnforceCheckInput> = {}, over: Partial<EnforceIo> = {}): EnforceCheckResult {
  return sudoOf(runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT, ...input }, seam(policy, over)));
}
const sudoers = (...lines: string[]): EnforceCheckResult => judge({ files: { [SUDOERS]: lines } });
const doas = (...lines: string[]): EnforceCheckResult => judge({ files: { [DOAS]: lines } });
const statusOf = (result: EnforceCheckResult): string => result.status;

const LETS = (file: string, line: number): string =>
  `${file}:${line} lets another user run something other than the launcher with no arguments as the gate's user`;
const UNJUDGED = (file: string, line: number): string => `${file}:${line} can't be judged`;
const MISSING = (file: string, line: number, path: string): string => `${file}:${line} includes ${path}, which doesn't exist`;
const FAIL_TEXT = /^\S+:\d+ (?:lets another user run something other than the launcher with no arguments as the gate's user|can't be judged|includes .+, which doesn't exist)$/;
const fail = (detail: string): EnforceCheckResult => ({ id: 'sudo', status: 'fail', detail });
const PASS: EnforceCheckResult = { id: 'sudo', status: 'pass', detail: '' };

describe('EN-14a: vectors 1 to 29 through the seam (draft §1.4)', () => {
  it('SUDO_VECTORS holds the 29 rows in order; parser-only exactly 10, 11, 13, 16, 20, 26, 28 and 29; doas rows 14 to 19, 24 and 29', () => {
    expect(SUDO_VECTORS.map((vector) => vector.n)).toEqual(Array.from({ length: 29 }, (_, index) => index + 1));
    expect(SUDO_VECTORS.filter((vector) => vector.parserOnly).map((vector) => vector.n)).toEqual([10, 11, 13, 16, 20, 26, 28, 29]);
    expect(SUDO_VECTORS.filter((vector) => vector.tool === 'doas').map((vector) => vector.n)).toEqual([14, 15, 16, 17, 18, 19, 24, 29]);
    expect(SUDO_VECTORS.filter((vector) => vector.deliberateDifference === true).map((vector) => vector.n)).toEqual([24]);
    for (const vector of SUDO_VECTORS) {
      expect(vector.cases.length, `vector ${vector.n}`).toBeGreaterThan(0);
      for (const one of vector.cases) {
        // A compared case carries its native questions; a parser-only one has none.
        expect(one.native === undefined, `vector ${vector.n} (${one.label})`).toBe(vector.parserOnly);
        if (one.native !== undefined) expect(one.native.length).toBeGreaterThan(0);
      }
    }
    // The CI job's fixture accounts, as the draft names them.
    const text = JSON.stringify(SUDO_VECTORS);
    for (const name of ['mcpack-gate', 'mcpack-agent', 'mcpack-admin', '%mcpack-admins', ':mcpack-wheel', '#<g>', '<L>']) expect(text).toContain(name);
    expect(fill('(#<g>) <L>')).toBe(`(#${GATE_UID}) ${L}`);
    expect(fill('sha256:<L:sha256> <L>')).toBe(`sha256:${L_SHA256} ${L}`);
    // Vector 3 is compared both without and with secure_path.
    const three = SUDO_VECTORS[2]!;
    expect(three.cases.map((one) => [one.expected, (one.files[SUDOERS] as readonly string[]).includes(SECURE_PATH)])).toEqual([
      ['fail', false],
      ['pass', true],
    ]);
  });

  const cases = SUDO_VECTORS.flatMap((vector) => vector.cases.map((one) => [vector.n, one.label, one] as const));
  it.each(cases)('vector %i (%s)', (_n, _label, one) => {
    const result = judge({ files: one.files, dirs: one.directories ?? {} });
    expect(result.status).toBe(one.expected);
    if (one.expected === 'fail') expect(result.detail).toMatch(FAIL_TEXT);
    if (one.expected === 'pass') expect(result.detail).toBe('');
  });

  it('the details name the file and line: vectors 1, 3, 4, 10, 14, 15, 20, 24 and 26', () => {
    expect(sudoers('%mcpack-admins ALL=(ALL:ALL) ALL')).toEqual({ id: 'sudo', status: 'declared', detail: "/etc/sudoers:1 grants an administrator's right" });
    expect(sudoers(GRANT)).toEqual(fail(LETS(SUDOERS, 1)));
    expect(sudoers(SECURE_PATH, GRANT)).toEqual(PASS);
    expect(sudoers(SECURE_PATH, 'mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L>')).toEqual(fail(LETS(SUDOERS, 2)));
    expect(sudoers('mcpack-agent ALL=(OTHERS) ALL')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(doas('permit nopass mcpack-agent as mcpack-gate cmd <L> args')).toEqual(PASS);
    expect(doas('# the reference rule', 'permit nopass mcpack-agent as mcpack-gate cmd <L>')).toEqual(fail(LETS(DOAS, 2)));
    expect(judge({ files: { [SUDOERS]: 'unreadable' } })).toEqual({ id: 'sudo', status: 'unreadable', detail: "/etc/sudoers can't be read" });
    expect(doas('permit nopass mcpack-agent as mcpack-gate', 'deny mcpack-agent as mcpack-gate')).toEqual(fail(LETS(DOAS, 1)));
    expect(judge({ files: { [NSS]: ['passwd: files', 'sudoers: files sss'] } })).toEqual({
      id: 'sudo',
      status: 'unreadable',
      detail: '/etc/nsswitch.conf:2 names a sudoers source other than files',
    });
  });

  it('vectors 12, 23 and 27 fail with the reference policy\'s secure_path too: each loosening fails alone', () => {
    for (const line of [
      'Defaults:mcpack-agent !env_reset',
      'Defaults env_keep += "NODE_OPTIONS"',
      'Defaults!<L> setenv',
      'Defaults env_keep += "NODE_*"',
      'Defaults env_keep += "*"',
      // sudo's secure_path replaces a kept PATH; the draft fails it anyway (a deliberate over-strictness, not compared).
      'Defaults env_keep += "PATH"',
      'Defaults env_keep += "HOME"',
    ]) {
      expect(sudoers(SECURE_PATH, line, GRANT), line).toEqual(fail(LETS(SUDOERS, 3)));
    }
  });

  it('vector 11\'s common defaults stay a pass beside the reference grant, and env_reset alone changes nothing', () => {
    expect(sudoers('Defaults env_reset', 'Defaults env_keep += "LANG LANGUAGE LC_*"', SECURE_PATH, GRANT)).toEqual(PASS);
    expect(sudoers('Defaults\tenv_reset, mail_badpass, use_pty', SECURE_PATH, GRANT)).toEqual(PASS);
  });
});

describe('EN-14b: the statuses: worst wins; unreadable and declared never pass and never refuse alone (§1.1)', () => {
  it('fail over unreadable over declared over pass, whatever the order they are found in', () => {
    const unreadableInclude = { [SUDOERS]: ['@include /etc/sudoers.local', 'mcpack-admin ALL=(ALL) ALL'], '/etc/sudoers.local': 'unreadable' as const };
    expect(statusOf(judge({ files: unreadableInclude }))).toBe('unreadable');
    expect(statusOf(judge({ files: { ...unreadableInclude, [DOAS]: ['permit mcpack-agent as mcpack-gate'] } }))).toBe('fail');
    expect(judge({ files: { [SUDOERS]: ['mcpack-admin ALL=(ALL) ALL', SECURE_PATH, GRANT] } }).status).toBe('declared');
    expect(judge({ files: { [SUDOERS]: [SECURE_PATH, GRANT, 'mcpack-admin ALL=(ALL) ALL', 'mcpack-agent ALL=(mcpack-gate) /bin/sh'] } })).toEqual(fail(LETS(SUDOERS, 4)));
    // The first item of the worst status names the result.
    expect(sudoers('mcpack-agent ALL=(mcpack-gate) /bin/sh', 'mcpack-agent ALL=(mcpack-gate) /usr/bin/id')).toEqual(fail(LETS(SUDOERS, 1)));
  });

  it('unreadable and declared don\'t refuse; fail refuses naming sudo', () => {
    const refusal = (policy: Policy): string | undefined => enforceFailText(runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT }, seam(policy)));
    expect(refusal({ files: { [SUDOERS]: 'unreadable' } })).toBeUndefined();
    expect(refusal({ files: { [SUDOERS]: ['%mcpack-admins ALL=(ALL:ALL) ALL'] } })).toBeUndefined();
    expect(refusal({ files: { [SUDOERS]: [SECURE_PATH, GRANT] } })).toBeUndefined();
    expect(refusal({ files: { [SUDOERS]: [GRANT] } })).toMatch(/the separate-OS-user check failed: sudo \(/);
  });

  it('every check is built (21A-13b): each passes on the healthy seam, with or without the seam\'s old shortcut', () => {
    const results = runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT }, HEALTHY_IO);
    expect(results.map((result) => result.id)).toEqual([...CHECK_IDS]);
    // Eleven checks are built (21A-11, 21A-12a, 21A-13a, 21A-13b, 21A-14) and pass on HEALTHY_IO's answers; no stub is left.
    expect(results.every((result) => result.status === 'pass' && result.detail !== 'not built')).toBe(true);
    expect(sudoOf(results)).toEqual(PASS);
    expect(Object.isFrozen(sudoOf(results))).toBe(true);
    expect(runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT }, HEALTHY_IO).every((result) => result.status === 'pass')).toBe(true);
  });

  it('without config.enforce no command is the launcher, so even the reference grant fails', () => {
    expect(sudoOf(runEnforceCheck({ developerApprover: undefined, enforce: undefined }, seam({ files: { [SUDOERS]: [SECURE_PATH, GRANT] } })))).toEqual(fail(LETS(SUDOERS, 2)));
    expect(sudoOf(runEnforceCheck({ developerApprover: undefined, enforce: undefined }, seam({})))).toEqual(PASS);
  });
});

describe('EN-14c: T-J6\'s grant half and the startup through assemble (§1.4, §1.10)', () => {
  const TOOLS = [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' as const } }];
  const startup = (policy: Policy): string | undefined => {
    try {
      const config = { allowAll: true, enforce: ENFORCE } as MCPackConfig;
      assemble(config, {
        ...createBuildBackend(TOOLS.map((tool) => ({ ...tool, handler: () => 'ok' }))),
        serverInfo: { name: 'sudo', version: '1.0.0' },
        store: createTestMemoryStateStore(),
        enforceIo: seam(policy),
      }).handle.destroy();
    } catch (error: unknown) {
      return (error as Error).message;
    }
    return undefined;
  };
  const refused = /^MCPack: config\.enforce is given, but the separate-OS-user check failed: sudo \(.+\)\. /;

  it('a grant naming the gate\'s user for another command is refused, the check named', () => {
    expect(startup({ files: { [SUDOERS]: [SECURE_PATH, 'mcpack-agent ALL=(mcpack-gate) NOPASSWD: /usr/bin/node'] } })).toMatch(refused);
    expect(startup({ files: { [DOAS]: ['permit nopass mcpack-agent as mcpack-gate cmd /usr/bin/node'] } })).toMatch(refused);
  });

  it('the launcher with arguments is refused', () => {
    expect(startup({ files: { [SUDOERS]: [SECURE_PATH, 'mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L>'] } })).toMatch(refused);
    expect(startup({ files: { [DOAS]: ['permit nopass mcpack-agent as mcpack-gate cmd <L>'] } })).toMatch(refused);
  });

  it('the launcher with the caller\'s environment is refused', () => {
    expect(startup({ files: { [SUDOERS]: [SECURE_PATH, 'mcpack-agent ALL=(mcpack-gate) NOPASSWD:SETENV: <L> ""'] } })).toMatch(refused);
    expect(startup({ files: { [SUDOERS]: [GRANT] } })).toMatch(refused);
    expect(startup({ files: { [DOAS]: ['permit keepenv mcpack-agent as mcpack-gate cmd <L> args'] } })).toMatch(refused);
  });

  it('the reference policy starts; vectors 20 and 26 (unreadable) and 1 (declared) start too', () => {
    expect(startup({ files: { [SUDOERS]: [SECURE_PATH, GRANT] } })).toBeUndefined();
    expect(startup({ files: { [DOAS]: ['permit nopass mcpack-agent as mcpack-gate cmd <L> args'] } })).toBeUndefined();
    expect(startup({ files: { [SUDOERS]: 'unreadable' } })).toBeUndefined();
    expect(startup({ files: { [NSS]: ['sudoers: files sss'] } })).toBeUndefined();
    expect(startup({ files: { [SUDOERS]: ['%mcpack-admins ALL=(ALL:ALL) ALL'] } })).toBeUndefined();
  });
});

describe('EN-14c2: the unreadable startup wording, through 21A-10\'s renderer (vectors 20 and 26)', () => {
  const WORDING = 'sudo unreadable (config.enforce.declaration covers it)';
  it.each([
    ['20: /etc/sudoers unreadable', { files: { [SUDOERS]: 'unreadable' as const } }],
    ['26: sudoers: files sss', { files: { [NSS]: ['sudoers: files sss'] } }],
  ])('vector %s', (_label, policy) => {
    const results = runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT }, seam(policy));
    expect(sudoOf(results).status).toBe('unreadable');
    expect(UNREADABLE_WORDING).toBe('unreadable (config.enforce.declaration covers it)');
    expect(enforcePassLine(results.filter((r) => r.id === 'sudo'), 'none')).toBe(`MCPack: enforce mode: the separate-OS-user check passed: ${WORDING}. Tamper alarm: none.`);
    expect(enforceFailText(results.filter((r) => r.id === 'sudo'))).toBeUndefined();
  });
});

describe('EN-14d: absent, unreadable and failed files (G21A-R2-7)', () => {
  it('no policy file at all: pass, reading /etc/sudoers, /etc/doas.conf and /etc/nsswitch.conf in that order', () => {
    const io = seam({});
    expect(sudoOf(runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT }, io))).toEqual(PASS);
    expect(io.reads).toEqual([SUDOERS, DOAS, NSS, SUDO_CONF]);
  });

  it('an @include or #include of a missing file fails, a relative one resolved against the including file', () => {
    expect(sudoers(SECURE_PATH, '@include sudoers.d/gate')).toEqual(fail(MISSING(SUDOERS, 2, '/etc/sudoers.d/gate')));
    expect(sudoers('#include /etc/sudoers.local')).toEqual(fail(MISSING(SUDOERS, 1, '/etc/sudoers.local')));
    expect(judge({ files: { [SUDOERS]: ['@include sudoers.d/gate'], '/etc/sudoers.d/gate': ['@include ../extra'], '/etc/extra': [SECURE_PATH, GRANT] } })).toEqual(PASS);
    expect(judge({ files: { [SUDOERS]: ['@include sudoers.d/gate'], '/etc/sudoers.d/gate': ['@include extra'] } })).toEqual(
      fail(MISSING('/etc/sudoers.d/gate', 1, '/etc/sudoers.d/extra')),
    );
  });

  it('an @includedir or #includedir that doesn\'t exist is absent, as is a file gone between the listing and the read', () => {
    expect(sudoers(SECURE_PATH, GRANT, '@includedir /etc/sudoers.d')).toEqual(PASS);
    expect(sudoers(SECURE_PATH, GRANT, '#includedir /etc/sudoers.d')).toEqual(PASS);
    expect(judge({ files: { [SUDOERS]: [SECURE_PATH, '#includedir /etc/sudoers.d'] }, dirs: { '/etc/sudoers.d': ['gone'] } })).toEqual(PASS);
  });

  it('EACCES on an existing file or directory is unreadable; another failure can\'t be judged', () => {
    const unreadable = (detail: string): EnforceCheckResult => ({ id: 'sudo', status: 'unreadable', detail });
    expect(judge({ files: { [SUDOERS]: ['@includedir /etc/sudoers.d'] }, dirs: { '/etc/sudoers.d': 'unreadable' } })).toEqual(unreadable("/etc/sudoers.d can't be read"));
    expect(judge({ files: { [SUDOERS]: ['@includedir /etc/sudoers.d'] }, dirs: { '/etc/sudoers.d': 'failed' } })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: ['@include /etc/sudoers.local'], '/etc/sudoers.local': 'unreadable' } })).toEqual(unreadable("/etc/sudoers.local can't be read"));
    expect(judge({ files: { [SUDOERS]: ['', '@include /etc/sudoers.local'], '/etc/sudoers.local': 'failed' } })).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(judge({ files: { [SUDOERS]: 'failed' } })).toEqual(fail(UNJUDGED(SUDOERS, 0)));
    expect(judge({ files: { [DOAS]: 'unreadable' } })).toEqual(unreadable("/etc/doas.conf can't be read"));
    expect(judge({ files: { [DOAS]: 'failed' } })).toEqual(fail(UNJUDGED(DOAS, 0)));
    expect(judge({ files: { [NSS]: 'unreadable' } })).toEqual(unreadable("/etc/nsswitch.conf can't be read"));
    expect(judge({ files: { [NSS]: 'failed' } })).toEqual(fail(UNJUDGED(NSS, 0)));
  });

  it('vector 13: one unreadable file in an @includedir makes the whole check unreadable, never a pass', () => {
    const files = { [SUDOERS]: [SECURE_PATH, '#includedir /etc/sudoers.d'], '/etc/sudoers.d/a': [GRANT], '/etc/sudoers.d/b': 'unreadable' as const };
    expect(judge({ files, dirs: { '/etc/sudoers.d': ['a', 'b'] } })).toEqual({ id: 'sudo', status: 'unreadable', detail: "/etc/sudoers.d/b can't be read" });
  });

  it('an @includedir reads its files in sorted order, skipping names that end in ~ or hold a dot', () => {
    const io = seam({ files: { [SUDOERS]: ['@includedir /etc/sudoers.d'] }, dirs: { '/etc/sudoers.d': ['b', 'a~', 'c.rpmsave', 'README', 'a'] } });
    runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT }, io);
    expect(io.reads).toEqual([SUDOERS, '/etc/sudoers.d/', '/etc/sudoers.d/README', '/etc/sudoers.d/a', '/etc/sudoers.d/b', DOAS, NSS, SUDO_CONF]);
  });

  it('a loop, nesting past 128 files, %h, quoted paths and text after the path', () => {
    expect(sudoers('@include /etc/sudoers')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    const chain: Record<string, FileSpec> = { [SUDOERS]: ['@include /etc/s/1'] };
    for (let index = 1; index <= MAX_INCLUDE_DEPTH + 1; index++) chain[`/etc/s/${index}`] = [`@include /etc/s/${index + 1}`];
    expect(judge({ files: chain })).toEqual(fail(UNJUDGED(`/etc/s/${MAX_INCLUDE_DEPTH - 1}`, 1)));
    const shallow: Record<string, FileSpec> = { [SUDOERS]: ['@include /etc/s/1'] };
    for (let index = 1; index < MAX_INCLUDE_DEPTH - 1; index++) shallow[`/etc/s/${index}`] = [`@include /etc/s/${index + 1}`];
    shallow[`/etc/s/${MAX_INCLUDE_DEPTH - 1}`] = [SECURE_PATH, GRANT];
    expect(judge({ files: shallow })).toEqual(PASS);
    expect(sudoers('@include /etc/sudoers.d/%h')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: ['@include "/etc/sudoers.d/with space"'], '/etc/sudoers.d/with space': [SECURE_PATH, GRANT] } })).toEqual(PASS);
    expect(judge({ files: { [SUDOERS]: ['@include /etc/sudoers.d/with\\ space'], '/etc/sudoers.d/with space': [GRANT] } })).toEqual(fail(LETS('/etc/sudoers.d/with space', 1)));
    expect(sudoers('@include /etc/a /etc/b')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('@include')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('  @include /etc/sudoers.local # a note')).toEqual(fail(MISSING(SUDOERS, 1, '/etc/sudoers.local')));
    expect(sudoers('\t@includedir /etc/sudoers.d', '#include\t/etc/sudoers.local')).toEqual(fail(MISSING(SUDOERS, 2, '/etc/sudoers.local')));
  });

  it('#include only at the start of a line, as sudo reads it: indented it is a comment; after a continuation, unjudged', () => {
    // Indented, sudo ignores it, so a secure_path in the file it names doesn't apply.
    const files = { '/etc/sudoers.d/secure': [SECURE_PATH] };
    expect(judge({ files: { ...files, [SUDOERS]: ['#include /etc/sudoers.d/secure', GRANT] } })).toEqual(PASS);
    expect(judge({ files: { ...files, [SUDOERS]: ['  #include /etc/sudoers.d/secure', GRANT] } })).toEqual(fail(LETS(SUDOERS, 2)));
    expect(judge({ files: { ...files, [SUDOERS]: ['\t#includedir /etc/sudoers.d', GRANT] }, dirs: { '/etc/sudoers.d': ['secure'] } })).toEqual(fail(LETS(SUDOERS, 2)));
    expect(judge({ files: { ...files, [SUDOERS]: ['  @include /etc/sudoers.d/secure', GRANT] } })).toEqual(PASS);
    // A continuation before either form: sudo refuses the line.
    expect(judge({ files: { ...files, [SUDOERS]: ['\\', '#include /etc/sudoers.d/secure', GRANT] } })).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(judge({ files: { ...files, [SUDOERS]: ['\\', '@include /etc/sudoers.d/secure', GRANT] } })).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    // Mid-entry, after a continuation, it is a comment.
    expect(judge({ files: { ...files, [SUDOERS]: ['Defaults env_reset \\', '#include /etc/sudoers.d/secure', GRANT] } })).toEqual(fail(LETS(SUDOERS, 3)));
    // No blank after the keyword: `#include"/x"` is a comment, `#includex` too.
    expect(judge({ files: { ...files, [SUDOERS]: ['#include"/etc/sudoers.d/secure"', '#includex /etc/sudoers.d/secure', GRANT] } })).toEqual(fail(LETS(SUDOERS, 3)));
    // A path ending in a backslash: sudo keeps the backslash.
    expect(judge({ files: { ...files, [SUDOERS]: ['#include /etc/sudoers.d/secure\\', '', GRANT] } })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: { text: '@include /etc/sudoers.d/secure\\' } } })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
  });

  it('--policy-root reads every file under it, includes re-rooted, and the details name the policy\'s own paths', () => {
    const root = '/srv/policy';
    const files = {
      [`${root}/etc/sudoers`]: [SECURE_PATH, '@include /etc/sudoers.d/gate', '@includedir /etc/sudoers.d/more'],
      [`${root}/etc/sudoers.d/gate`]: ['mcpack-agent ALL=(mcpack-gate) /bin/sh'],
    };
    const io = seam({ files, dirs: { [`${root}/etc/sudoers.d/more`]: [] } });
    expect(sudoOf(runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT, policyRoot: root }, io))).toEqual(fail(LETS('/etc/sudoers.d/gate', 1)));
    expect(io.reads).toEqual([`${root}/etc/sudoers`, `${root}/etc/sudoers.d/gate`, `${root}/etc/sudoers.d/more/`, `${root}/etc/doas.conf`, `${root}/etc/nsswitch.conf`, `${root}/etc/sudo.conf`]);
  });

  it('details escape what they show: a control character in a path is displayed escaped', () => {
    expect(sudoers('@include "/etc/a\\x1bb"').detail).toBe(MISSING(SUDOERS, 1, '/etc/a\\u{1b}b'));
  });
});

describe('EN-14e: the gate\'s user is the subject, never the reader\'s own (--gate-user; plan check m2)', () => {
  const asOps = { processUser: () => ({ name: 'ops', uid: 1000 }) };

  it('run as ops for mcpack-gate: the gate\'s grants count, a grant for ops doesn\'t', () => {
    expect(judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L>'] } }, { gateUser: 'mcpack-gate' }, asOps)).toEqual(fail(LETS(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(ops) ALL'] } }, { gateUser: 'mcpack-gate' }, asOps)).toEqual(PASS);
    expect(judge({ files: { [DOAS]: ['permit nopass mcpack-agent as ops'] } }, { gateUser: 'mcpack-gate' }, asOps)).toEqual(PASS);
    // Without --gate-user the reader's own user is the gate's.
    expect(judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(ops) ALL'] } }, {}, asOps)).toEqual(fail(LETS(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-gate) ALL'] } }, {}, asOps)).toEqual(PASS);
  });

  it('by ID: the gate named 1990 is judged by its name, its ID and its groups', () => {
    for (const line of ['mcpack-agent ALL=(mcpack-gate) ALL', `mcpack-agent ALL=(#${GATE_UID}) ALL`, 'mcpack-agent ALL=(:mcpack-gate) ALL', 'mcpack-agent ALL=(%#1990) ALL']) {
      expect(judge({ files: { [SUDOERS]: [line] } }, { gateUser: String(GATE_UID) }, asOps), line).toEqual(fail(LETS(SUDOERS, 1)));
    }
    expect(judge({ files: { [DOAS]: [`permit mcpack-agent as ${GATE_UID}`] } }, { gateUser: 'mcpack-gate' }, asOps)).toEqual(fail(LETS(DOAS, 1)));
  });

  it('a gate user NSS doesn\'t know, or a process with no account entry, leaves every grant unjudged, never passed', () => {
    expect(judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-admin) ALL'] } }, { gateUser: 'nobody-here' })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-admin) ALL'] } }, {}, { processUser: () => 'unreadable' })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    // The process's ID and NSS's answer for its name disagree.
    expect(judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(#5) ALL'] } }, {}, { processUser: () => ({ name: 'mcpack-gate', uid: 5 }) })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(judge({ files: { [DOAS]: ['permit mcpack-agent as mcpack-admin'] } }, {}, { processUser: () => 'unreadable' })).toEqual(fail(UNJUDGED(DOAS, 1)));
    for (const list of [':mcpack-admins', ':#5', '%#5', `#${GATE_UID}`]) {
      expect(judge({ files: { [SUDOERS]: [`mcpack-agent ALL=(${list}) ALL`] } }, {}, { processUser: () => 'unreadable' }), list).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    }
    // With no grant there is nothing to judge.
    expect(judge({}, { gateUser: 'nobody-here' })).toEqual(PASS);
  });

  it('a group NSS gives without a name matches by ID only', () => {
    const unnamed = { lookupUser: (user: string): EnforceUserRead => (user === 'mcpack-gate' ? { name: 'mcpack-gate', uid: GATE_UID, groups: [{ gid: 1990 }] } : fixtureLookup(user)) };
    expect(judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(:#1990) ALL'] } }, {}, unnamed)).toEqual(fail(LETS(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(:mcpack-gate) ALL'] } }, {}, unnamed)).toEqual(PASS);
  });

  it('accounts are looked up only when a line needs one, and each once', () => {
    const lookups: string[] = [];
    const counting = { lookupUser: (user: string): EnforceUserRead => (lookups.push(user), fixtureLookup(user)) };
    judge({ files: { [SUDOERS]: [SECURE_PATH, 'mcpack-admin ALL=(ALL) ALL'] } }, {}, counting);
    expect(lookups).toEqual([]);
    judge({ files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-admin) ALL', 'mcpack-agent ALL=(mcpack-admin) /bin/sh', 'mcpack-agent ALL=(root) ALL'] } }, {}, counting);
    expect(lookups).toEqual(['mcpack-gate', 'mcpack-admin']);
  });
});

describe('EN-14f: run-as lists, through NSS', () => {
  const toor: EnforceUserRead = { name: 'toor', uid: 0, groups: [{ gid: 0, name: 'root' }] };
  const lookups = {
    lookupUser: (user: string): EnforceUserRead => (user === 'toor' ? toor : user === 'broken' ? 'unreadable' : fixtureLookup(user)),
  };
  const runas = (list: string, policy: string[] = []): string => statusOf(judge({ files: { [SUDOERS]: [...policy, `mcpack-agent ALL=(${list}) ALL`] } }, {}, lookups));

  it.each([
    ['mcpack-gate', 'fail'],
    ['MCPACK-GATE', 'fail'],
    [`#${GATE_UID}`, 'fail'],
    ['%mcpack-gate', 'fail'],
    ['%#1990', 'fail'],
    [':mcpack-gate', 'fail'],
    [':#1990', 'fail'],
    ['mcpack-gate:mcpack-gate', 'fail'],
    ['"mcpack-gate"', 'fail'],
    ['"%mcpack-gate"', 'fail'],
    ['"#1990"', 'fail'],
    ['"%#1990"', 'fail'],
    ['mcpack\\-gate', 'fail'],
    ['mcpack\\x2dgate', 'fail'],
    ['root', 'declared'],
    ['#0', 'declared'],
    ['toor', 'declared'],
    ['ALL', 'declared'],
    ['ALL, !mcpack-gate', 'declared'],
    [':ALL', 'declared'],
    ['%wheel', 'declared'],
    ['%#0', 'declared'],
    [':sudo', 'declared'],
    [':admin', 'declared'],
    [':#0', 'declared'],
    ['mcpack-admin', 'pass'],
    ['nobody-here', 'pass'],
    ['%mcpack-admins', 'pass'],
    ['%#5', 'pass'],
    [':mcpack-admins', 'pass'],
    [':#5', 'pass'],
    ['', 'pass'],
    [':', 'pass'],
    ['!mcpack-gate', 'pass'],
    ['broken', 'fail'],
    ['%:domain users', 'fail'],
    ['"%:domain users"', 'fail'],
    ['%:"domain users"', 'fail'],
    ['+netgroup', 'fail'],
    ['"+netgroup"', 'fail'],
    [':+netgroup', 'fail'],
    [':%mcpack-gate', 'fail'],
    ['#-1', 'fail'],
    [':#-1', 'fail'],
    ['%#-1', 'fail'],
    ['#99999999999', 'fail'],
  ])('(%s) ALL: %s', (list, expected) => {
    expect(runas(list)).toBe(expected);
  });

  it('an unknown account or a group the reader can\'t see is unjudged, never a pass', () => {
    expect(sudoers('mcpack-agent ALL=(+netgroup) ALL')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('mcpack-agent ALL=(%:domain users) ALL')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
  });

  it('Runas_Alias: resolved, nested, negated (parity), the same name in another alias type, and several on a line', () => {
    expect(runas('GATE', ['Runas_Alias GATE = mcpack-gate'])).toBe('fail');
    expect(runas('A', ['Runas_Alias A = B', 'Runas_Alias B = mcpack-gate, mcpack-admin'])).toBe('fail');
    expect(runas('A', ['Runas_Alias A = !mcpack-gate'])).toBe('pass');
    expect(runas('!A', ['Runas_Alias A = !mcpack-gate'])).toBe('fail');
    expect(runas('B', ['Runas_Alias A = root : B = mcpack-gate'])).toBe('fail');
    expect(statusOf(sudoers('User_Alias A = mcpack-agent', 'Runas_Alias A = root', 'A ALL=(A) ALL'))).toBe('declared');
    expect(runas(':G', ['Runas_Alias G = mcpack-gate'])).toBe('fail');
  });

  it('a run-as list carries to the commands after it, and an empty one runs as the caller', () => {
    expect(sudoers(SECURE_PATH, 'mcpack-agent ALL=(mcpack-gate) <L> "", /usr/bin/id')).toEqual(fail(LETS(SUDOERS, 2)));
    expect(statusOf(sudoers(SECURE_PATH, 'mcpack-agent ALL=(root) /usr/bin/id, (mcpack-gate) <L> ""'))).toBe('declared');
    expect(sudoers(SECURE_PATH, 'mcpack-agent ALL=(mcpack-admin) /usr/bin/id, () /bin/sh, (mcpack-admin, mcpack-gate) <L> ""')).toEqual(PASS);
  });

  it('runas_default: root by default; another user, where it may apply, fails an omitted list (vectors 21, 22)', () => {
    expect(statusOf(sudoers('mcpack-agent ALL=ALL'))).toBe('declared');
    expect(statusOf(sudoers('Defaults runas_default=root', 'mcpack-agent ALL=ALL'))).toBe('declared');
    expect(statusOf(sudoers('Defaults runas_default="#0"', 'mcpack-agent ALL=ALL'))).toBe('declared');
    // Unquoted, `#` starts no value: sudo refuses the line, and so does the reader.
    expect(sudoers('Defaults runas_default=#0', 'mcpack-agent ALL=ALL')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('Defaults runas_default=mcpack-admin', 'mcpack-agent ALL=ALL')).toEqual(fail(LETS(SUDOERS, 2)));
    expect(statusOf(sudoers('Defaults:mcpack-admin runas_default=mcpack-gate', 'mcpack-agent ALL=ALL'))).toBe('declared');
    expect(sudoers('Defaults:mcpack-agent runas_default=mcpack-gate', 'mcpack-agent ALL=ALL')).toEqual(fail(LETS(SUDOERS, 2)));
    // A command-scoped one may apply to any command.
    expect(sudoers('Defaults!/bin/sh runas_default=mcpack-gate', 'mcpack-agent ALL=/usr/bin/id')).toEqual(fail(LETS(SUDOERS, 2)));
    // Given run-as lists don't use it.
    expect(sudoers('Defaults runas_default=mcpack-gate', SECURE_PATH, 'mcpack-agent ALL=(mcpack-admin) ALL')).toEqual(PASS);
  });
});

describe('EN-14g: commands, tags and options', () => {
  // Digests of the lengths sudo accepts, built at run time.
  const HEX64 = 'a'.repeat(64);
  const B64 = `${'A'.repeat(43)}=`;
  const asGate = (command: string): EnforceCheckResult => sudoers(SECURE_PATH, `mcpack-agent ALL=(mcpack-gate) ${command}`);

  it.each([
    ['<L> ""', 'pass'],
    ['<L> ""  ', 'pass'],
    ['NOPASSWD: NOEXEC: LOG_INPUT: <L> ""', 'pass'],
    ['NOSETENV: <L> ""', 'pass'],
    [`sha256:${HEX64} <L> ""`, 'pass'],
    [`sha256:${HEX64}, sha256:${B64} <L> ""`, 'pass'],
    ['!!<L> ""', 'pass'],
    ['CWD=/tmp <L> ""', 'pass'],
    ['CWD=* ROLE=r_r TYPE=t_t TIMEOUT=5m <L> ""', 'pass'],
    ['NOTBEFORE=20260101000000Z NOTAFTER=20270101000000Z APPARMOR_PROFILE=p <L> ""', 'pass'],
    ['!<L>', 'pass'],
    ['<L> "", !/bin/sh', 'pass'],
    [`<L> "", sha256:${HEX64} !/bin/sh`, 'pass'],
    ['<L>', 'fail'],
    ['<L> x', 'fail'],
    ['<L> "" x', 'fail'],
    ['<L> ""x', 'fail'],
    ['<L> ^.*$', 'fail'],
    ['SETENV: <L> ""', 'fail'],
    ['CHROOT=/srv <L> ""', 'fail'],
    ['ALL', 'fail'],
    ['/usr/local/sbin/', 'fail'],
    ['/usr/local/sbin/mcpack-*', 'fail'],
    ['^/usr/local/sbin/.*$', 'fail'],
    ['^/usr/local/sbin/\\$x$ ""', 'fail'],
    ['sudoedit /etc/hosts', 'fail'],
    ['list', 'fail'],
    ['/usr/bin/node', 'fail'],
  ])('(mcpack-gate) %s: %s', (command, expected) => {
    expect(statusOf(asGate(command))).toBe(expected);
  });

  it('tags and options carry to the commands after them, across a run-as change, until overridden', () => {
    expect(sudoers(SECURE_PATH, 'mcpack-agent ALL=(root) SETENV: /usr/bin/id, (mcpack-gate) <L> ""')).toEqual(fail(LETS(SUDOERS, 2)));
    expect(statusOf(sudoers(SECURE_PATH, 'mcpack-agent ALL=(root) SETENV: /usr/bin/id, (mcpack-gate) NOSETENV: <L> ""'))).toBe('declared');
    expect(sudoers(SECURE_PATH, 'mcpack-agent ALL=(root) CHROOT=/srv /usr/bin/id, (mcpack-gate) <L> ""')).toEqual(fail(LETS(SUDOERS, 2)));
    // A new privilege (`:`) starts afresh.
    expect(statusOf(sudoers(SECURE_PATH, 'mcpack-agent ALL=(root) SETENV: ALL : gate-host=(mcpack-gate) <L> ""'))).toBe('declared');
  });

  it('Cmnd_Alias: resolved, its arguments kept; an alias of the launcher alone passes', () => {
    expect(sudoers(SECURE_PATH, 'Cmnd_Alias LAUNCH = <L> ""', 'mcpack-agent ALL=(mcpack-gate) LAUNCH')).toEqual(PASS);
    expect(sudoers(SECURE_PATH, 'Cmd_Alias LAUNCH = <L> "", /bin/sh', 'mcpack-agent ALL=(mcpack-gate) LAUNCH')).toEqual(fail(LETS(SUDOERS, 3)));
    expect(sudoers(SECURE_PATH, 'Cmnd_Alias LAUNCH = <L>', 'mcpack-agent ALL=(mcpack-gate) LAUNCH')).toEqual(fail(LETS(SUDOERS, 3)));
    expect(sudoers(SECURE_PATH, 'Cmnd_Alias SHELLS = /bin/sh', 'mcpack-agent ALL=(mcpack-gate) <L> "", !SHELLS')).toEqual(PASS);
  });

  it('what it can\'t judge: an escaped command path, a relative command, PRIVS, an unknown tag', () => {
    expect(asGate('/usr/local/sbin/mcpack\\x2dgate-launcher ""')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(asGate('/usr/local/sbin/mcpack\\,gate ""')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(asGate('bin/sh')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(asGate('PRIVS="proc_exec" <L> ""')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(asGate('CWD="/my dir" <L> ""')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(asGate('LIMITPRIVS="proc_exec" <L> ""')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(asGate('FOO: <L> ""')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(asGate(`sha256:${HEX64}, <L> ""`)).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(asGate('^/usr/bin/[a-z#]*$')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(asGate('^/usr/bin/x')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
  });

  it('a regular expression may hold an escaped # or $, and a comment after it is a comment', () => {
    expect(statusOf(asGate('^/usr/bin/\\#x$ # a note'))).toBe('fail');
    expect(parseSudoers(SUDOERS, 'mcpack-agent ALL=(mcpack-gate) ^/usr/bin/\\#x$ # a note\n').items.map((item) => item.kind)).toEqual(['entry']);
  });
});

describe('EN-14h: users, hosts and the entries around them', () => {
  it('a grant counts whoever it is for: a user, an ID, a group, ALL, an alias', () => {
    for (const subject of ['mcpack-agent', '#1991', '%mcpack-agents', '%#1991', 'ALL', 'ALL, !mcpack-agent', '"mcpack agent"', 'mcpack-gate']) {
      expect(sudoers(`${subject} ALL=(mcpack-gate) /bin/sh`), subject).toEqual(fail(LETS(SUDOERS, 1)));
    }
    expect(sudoers('User_Alias AGENTS = mcpack-agent, %mcpack-agents', 'AGENTS ALL=(mcpack-gate) /bin/sh')).toEqual(fail(LETS(SUDOERS, 2)));
  });

  it('hosts aren\'t modelled: a grant on any host counts, names, addresses and aliases alike', () => {
    for (const hosts of ['gate-host', '10.0.0.1', '10.0.0.0/8', '::1', 'fe80::1/64', 'ALL, !gate-host', 'gate-host, ::1', 'HOSTS', '+hostgroup']) {
      expect(sudoers('Host_Alias HOSTS = gate-host, 2001:db8::1', `mcpack-agent ${hosts}=(mcpack-gate) /bin/sh`), hosts).toEqual(fail(LETS(SUDOERS, 2)));
    }
    expect(sudoers(SECURE_PATH, 'mcpack-agent ::1=(mcpack-gate) <L> ""')).toEqual(PASS);
  });

  it('aliases: undefined anywhere, redefined, or in a loop can\'t be judged (vector 10)', () => {
    expect(sudoers('NOBODY ALL=(root) ALL')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('mcpack-agent SERVERS=(root) ALL')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('mcpack-agent ALL=(root) CMDS')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('Runas_Alias A = root', 'Runas_Alias A = mcpack-admin')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(sudoers('Cmnd_Alias C = /bin/sh', 'Cmnd_Alias C = /bin/ls')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(sudoers('Runas_Alias A = B', 'Runas_Alias B = A')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('Cmnd_Alias C = D', 'Cmnd_Alias D = C')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('User_Alias U = mcpack-agent', 'Host_Alias H = U')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(sudoers('Defaults:NOBODY !env_reset')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('Defaults!NOCMDS !env_reset')).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(sudoers('Runas_Alias A = root', 'mcpack-agent ALL=(:A) ALL')).toEqual({ id: 'sudo', status: 'declared', detail: "/etc/sudoers:2 grants an administrator's right" });
    expect(sudoers('Runas_Alias A = mcpack-admin', 'mcpack-agent ALL=(OTHER) ALL', 'mcpack-agent ALL=(OTHER:A) ALL')).toEqual(fail(UNJUDGED(SUDOERS, 2)));
  });

  it('a stock policy of each kind judged as its distribution ships it, with the reference grant added', () => {
    const debian = [
      'Defaults\tenv_reset',
      'Defaults\tmail_badpass',
      'Defaults\tsecure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"',
      'Defaults\tuse_pty',
      '#Defaults:%sudo env_keep += "http_proxy https_proxy ftp_proxy all_proxy no_proxy"',
      'root\tALL=(ALL:ALL) ALL',
      '%admin ALL=(ALL) ALL',
      '%sudo\tALL=(ALL:ALL) ALL',
      '@includedir /etc/sudoers.d',
    ];
    expect(judge({ files: { [SUDOERS]: debian, '/etc/sudoers.d/mcpack': [GRANT], '/etc/sudoers.d/README': ['# comments only'] }, dirs: { '/etc/sudoers.d': ['README', 'mcpack'] } })).toEqual({
      id: 'sudo',
      status: 'declared',
      detail: "/etc/sudoers:6 grants an administrator's right",
    });
    const fedora = [
      'Defaults   !visiblepw',
      'Defaults    always_set_home',
      'Defaults    match_group_by_gid',
      'Defaults    always_query_group_plugin',
      'Defaults    env_reset',
      'Defaults    env_keep =  "COLORS DISPLAY HOSTNAME HISTSIZE KDEDIR LS_COLORS"',
      'Defaults    env_keep += "MAIL QTDIR USERNAME LANG LC_ADDRESS LC_CTYPE"',
      'Defaults    env_keep += "LC_TIME LC_ALL LANGUAGE LINGUAS _XKB_CHARSET XAUTHORITY"',
      'Defaults    secure_path = /sbin:/bin:/usr/sbin:/usr/bin',
      '## Allow root to run any commands anywhere',
      'root\tALL=(ALL) \tALL',
      '%wheel\tALL=(ALL)\tALL',
      '## Read drop-in files from /etc/sudoers.d (the # here does not mean a comment)',
      '#includedir /etc/sudoers.d',
    ];
    expect(statusOf(judge({ files: { [SUDOERS]: fedora, '/etc/sudoers.d/mcpack': [GRANT] }, dirs: { '/etc/sudoers.d': ['mcpack'] } }))).toBe('declared');
    // macOS keeps HOME (`env_keep += "HOME MAIL"`), so a launcher grant there fails until that line goes.
    const macos = ['Defaults\tenv_reset', 'Defaults\tenv_keep += "BLOCKSIZE"', 'Defaults\tenv_keep += "HOME MAIL"', 'Defaults\tlecture_file = "/etc/sudo_lecture"', 'root\tALL = (ALL) ALL', '%admin\tALL = (ALL) ALL', '#includedir /private/etc/sudoers.d'];
    expect(statusOf(judge({ files: { [SUDOERS]: macos, '/private/etc/sudoers.d/mcpack': [SECURE_PATH, GRANT] }, dirs: { '/private/etc/sudoers.d': ['mcpack'] } }))).toBe('fail');
  });
});

describe('EN-14i: Defaults, where they apply (sure, may, no)', () => {
  const withGrant = (...defaults: string[]): string => statusOf(sudoers(...defaults, GRANT));

  it.each([
    // secure_path applies only where it surely applies.
    [['Defaults secure_path="/usr/bin:/bin"'], 'pass'],
    [['Defaults@ALL secure_path="/usr/bin"'], 'pass'],
    [['Defaults@gate-host secure_path="/usr/bin"'], 'fail'],
    [['Defaults@ALL, !gate-host secure_path="/usr/bin"'], 'fail'],
    [['Defaults:mcpack-agent secure_path="/usr/bin"'], 'pass'],
    [['Defaults: mcpack-agent, mcpack-admin secure_path="/usr/bin"'], 'pass'],
    [['Defaults:ALL secure_path="/usr/bin"'], 'pass'],
    [['Defaults:mcpack-admin secure_path="/usr/bin"'], 'fail'],
    [['Defaults:%mcpack-agents secure_path="/usr/bin"'], 'fail'],
    [['Defaults:ALL, !mcpack-admin secure_path="/usr/bin"'], 'fail'],
    [['Defaults:mcpack-agent secure_path="/usr/bin"', 'mcpack-agent, ops ALL=(mcpack-gate) <L> ""'], 'fail'],
    [['Defaults>mcpack-gate secure_path="/usr/bin"'], 'pass'],
    [[`Defaults>#${GATE_UID} secure_path="/usr/bin"`], 'pass'],
    // sudo matches names case-sensitively by default: only the exact name makes secure_path sure.
    [['Defaults>MCPACK-GATE secure_path="/usr/bin"'], 'fail'],
    [['Defaults>%mcpack-gate secure_path="/usr/bin"'], 'fail'],
    [['Defaults:MCPACK-AGENT secure_path="/usr/bin"'], 'fail'],
    [[SECURE_PATH, 'Defaults:MCPACK-AGENT !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults>MCPACK-GATE !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults env_file=/etc/mcpack.env'], 'fail'],
    [[SECURE_PATH, 'Defaults restricted_env_file=/etc/mcpack.env'], 'fail'],
    [[SECURE_PATH, 'Defaults !env_file'], 'pass'],
    [[SECURE_PATH, 'Defaults:mcpack-admin env_file=/etc/mcpack.env'], 'pass'],
    [['Defaults>ALL secure_path="/usr/bin"'], 'pass'],
    [['Defaults>mcpack-gate, !root secure_path="/usr/bin"'], 'fail'],
    [['Defaults>root secure_path="/usr/bin"'], 'fail'],
    [['Defaults!<L> secure_path="/usr/bin"'], 'pass'],
    [['Defaults!ALL secure_path="/usr/bin"'], 'pass'],
    [[`Defaults!sha256:${'a'.repeat(64)} <L> secure_path="/usr/bin"`], 'fail'],
    [['Defaults!/bin/sh secure_path="/usr/bin"'], 'fail'],
    [['Defaults!!/bin/sh secure_path="/usr/bin"'], 'fail'],
    [['Cmnd_Alias LAUNCH = <L>', 'Defaults!LAUNCH secure_path="/usr/bin"'], 'pass'],
    // A loosening applies unless it surely doesn't.
    [[SECURE_PATH, 'Defaults@gate-host !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults:mcpack-admin !env_reset'], 'pass'],
    [[SECURE_PATH, 'Defaults:mcpack-admin, mcpack-agent !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults:%mcpack-agents !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults>root !env_reset'], 'pass'],
    [[SECURE_PATH, 'Defaults>mcpack-admin, root !env_reset'], 'pass'],
    [[SECURE_PATH, 'Defaults>%mcpack-admins !env_reset'], 'pass'],
    [[SECURE_PATH, 'Defaults>+netgroup !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults>!root !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults>%mcpack-gate !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults!/bin/sh, /usr/bin/id !env_reset'], 'pass'],
    [[SECURE_PATH, 'Defaults!sudoedit, list !env_reset'], 'pass'],
    [[SECURE_PATH, 'Defaults!/usr/local/sbin/* !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults!/usr/local/sbin/ !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults!^/usr/.*$ !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults!!/bin/sh !env_reset'], 'fail'],
    // What undoes secure_path, and what loosens.
    [[SECURE_PATH, 'Defaults !secure_path'], 'fail'],
    [[SECURE_PATH, 'Defaults secure_path=""'], 'fail'],
    [[SECURE_PATH, 'Defaults exempt_group=mcpack-agents'], 'fail'],
    [[SECURE_PATH, 'Defaults !exempt_group'], 'pass'],
    [[SECURE_PATH, 'Defaults runchroot=*'], 'fail'],
    [[SECURE_PATH, 'Defaults !runchroot'], 'pass'],
    [[SECURE_PATH, 'Defaults env_check += "LD_*"'], 'fail'],
    [[SECURE_PATH, 'Defaults env_check += "TZ"'], 'pass'],
    [[SECURE_PATH, 'Defaults env_keep -= "PATH"'], 'pass'],
    [[SECURE_PATH, 'Defaults !env_keep'], 'pass'],
    [[SECURE_PATH, 'Defaults env_keep = "TZ DISPLAY"'], 'pass'],
    [[SECURE_PATH, 'Defaults env_keep = TZ'], 'pass'],
    [[SECURE_PATH, 'Defaults env_keep = "TZ BASH_FUNC_f%%"'], 'fail'],
    [[SECURE_PATH, 'Defaults !setenv'], 'pass'],
    [[SECURE_PATH, 'Defaults setenv'], 'fail'],
    [[SECURE_PATH, 'Defaults env_reset, !env_reset'], 'fail'],
    [[SECURE_PATH, 'Defaults use_pty, timestamp_timeout=5, passwd_tries=3, !lecture, closefrom_override'], 'pass'],
  ])('%j with vector 3\'s grant: %s', (defaults, expected) => {
    expect(withGrant(...defaults)).toBe(expected);
  });

  it('what it can\'t judge: an unknown option, a value on a flag, a list or path with no value, += on secure_path', () => {
    for (const line of [
      'Defaults no_such_option',
      'Defaults env_reset=1',
      'Defaults setenv=1',
      'Defaults env_keep',
      'Defaults secure_path',
      'Defaults secure_path += "/bin"',
      'Defaults exempt_group',
      'Defaults runas_default',
      'Defaults runas_default += x',
      'Defaults !secure_path=x',
      'Defaults',
      'Defaults env_reset,',
      'Defaults:mcpack-agent',
      'Defaults "env_reset"',
    ]) {
      expect(sudoers(SECURE_PATH, line), line).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    }
  });

  it('a value may be quoted or bare, with blanks around the operator', () => {
    expect(paramEffect({ name: 'secure_path', negated: false, op: '=', value: '/sbin:/bin' })).toEqual({ kind: 'securePath' });
    expect(withGrant('Defaults    secure_path = /sbin:/bin')).toBe('pass');
    expect(withGrant('Defaults secure_path="/a b", env_keep+="TZ"')).toBe('pass');
    expect(withGrant('Defaults secure_path="/a\\"b\\\\c\\x41"')).toBe('pass');
  });
});

/**
 * 21A-fix15 (review round 1, finding 1). sudo 1.9.15p5, run on a staged policy, applies `Defaults!LAUNCH <loosening>`
 * when `Cmnd_Alias LAUNCH = sha256:<hex> <L>` and the digest is the file's, and `Defaults!<another spelling of L>`
 * (`//`, `..`, `/./`, a linked directory): it compares the base name, then the directory resolved, then the file. It
 * refuses a digest written in `Defaults!` itself (`visudo`: syntax error) and reads the rest of the file.
 */
describe('21A-fix15: a command-scoped Defaults that may name the launcher applies (a digest, another spelling)', () => {
  const SHA = `sha256:${'0123456789abcdef'.repeat(4)}`;
  const LOOSENINGS = ['!env_reset', 'env_keep += "NODE_OPTIONS"', '!secure_path', 'setenv', 'runchroot=*', 'runchroot=/srv', 'env_file=/etc/mcpack.env'];

  it('the reviews\' lines fail (round 1: Gemini\'s four, and Claude\'s runchroot=*)', () => {
    expect(statusOf(sudoers(SECURE_PATH, `Defaults!${SHA} <L> !env_reset`, GRANT))).toBe('fail');
    expect(statusOf(sudoers(SECURE_PATH, `Defaults!${SHA} <L> env_keep += "NODE_OPTIONS"`, GRANT))).toBe('fail');
    expect(statusOf(sudoers(SECURE_PATH, `Defaults!${SHA} <L> !secure_path`, GRANT))).toBe('fail');
    expect(statusOf(sudoers(SECURE_PATH, `Cmnd_Alias LAUNCH = ${SHA} <L>`, 'Defaults!LAUNCH setenv', GRANT))).toBe('fail');
    // The agent would pick its own root, holding a copy of the launcher (same digest) and its own Node.
    expect(statusOf(sudoers(SECURE_PATH, `Defaults!sha256:${'a'.repeat(64)} <L> runchroot=*`, GRANT))).toBe('fail');
    expect(statusOf(sudoers(SECURE_PATH, `Cmnd_Alias LAUNCH = sha256:${'a'.repeat(64)} <L>`, 'Defaults!LAUNCH runchroot=*', GRANT))).toBe('fail');
  });

  it('through a Cmnd_Alias whose launcher carries a digest: each loosening applies', () => {
    for (const param of LOOSENINGS) {
      expect(sudoers(SECURE_PATH, `Cmnd_Alias LAUNCH = ${SHA} <L>`, `Defaults!LAUNCH ${param}`, GRANT), param).toEqual(fail(LETS(SUDOERS, 4)));
    }
    for (const alias of [`Cmnd_Alias LAUNCH = ${SHA}, sha224:${'b'.repeat(56)} <L>`, `Cmnd_Alias LAUNCH = sha512:${'A'.repeat(86)}== <L>`, `Cmnd_Alias LAUNCH = /bin/true, ${SHA} <L>`]) {
      expect(sudoers(SECURE_PATH, alias, 'Defaults!LAUNCH setenv', GRANT), alias).toEqual(fail(LETS(SUDOERS, 4)));
    }
    // An alias of the alias, and a negated alias negated again.
    expect(sudoers(SECURE_PATH, `Cmnd_Alias INNER = ${SHA} <L>`, 'Cmnd_Alias LAUNCH = INNER', 'Defaults!LAUNCH setenv', GRANT)).toEqual(fail(LETS(SUDOERS, 5)));
    expect(sudoers(SECURE_PATH, `Cmnd_Alias NOT = !${SHA} <L>`, 'Defaults!!NOT setenv', GRANT)).toEqual(fail(LETS(SUDOERS, 4)));
    // secure_path counts only where it surely applies, and a digest is never sure.
    expect(sudoers(`Cmnd_Alias LAUNCH = ${SHA} <L>`, 'Defaults!LAUNCH secure_path="/usr/bin"', GRANT)).toEqual(fail(LETS(SUDOERS, 3)));
  });

  it('written in Defaults! itself, a digest is a line sudo 1.9.15 refuses, and so does the reader: can\'t be judged', () => {
    for (const line of [
      ...LOOSENINGS.map((param) => `Defaults!${SHA} <L> ${param}`),
      `Defaults! ${SHA} <L> !env_reset`,
      `Defaults!${SHA} ALL !env_reset`,
      `Defaults!${SHA} <L>, /bin/true !env_reset`,
      `Defaults!/bin/true, ${SHA} <L> !env_reset`,
      `Defaults!${SHA} /usr/bin/id lecture`,
    ]) {
      expect(sudoers(SECURE_PATH, line, GRANT), line).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    }
    // A digest in a Cmnd_Alias or a grant is still read.
    expect(sudoers(SECURE_PATH, `Cmnd_Alias LAUNCH = ${SHA} <L> ""`, 'mcpack-agent ALL=(mcpack-gate) LAUNCH')).toEqual(PASS);
    expect(sudoers(SECURE_PATH, `mcpack-agent ALL=(mcpack-gate) ${SHA} <L> ""`)).toEqual(PASS);
  });

  it('another spelling of the launcher\'s path applies: sudo matches the base name, then the directory resolved', () => {
    for (const path of [
      '/<L>',
      '/usr/local//sbin/mcpack-gate-launcher',
      '/usr/local/sbin/../sbin/mcpack-gate-launcher',
      '/usr/local/./sbin/mcpack-gate-launcher',
      '/opt/sbin-link/mcpack-gate-launcher',
      '/opt/MCPACK-GATE-LAUNCHER',
    ]) {
      for (const param of ['!env_reset', 'setenv']) expect(sudoers(SECURE_PATH, `Defaults!${path} ${param}`, GRANT), `${path} ${param}`).toEqual(fail(LETS(SUDOERS, 3)));
    }
    expect(sudoers(SECURE_PATH, 'Cmnd_Alias LAUNCH = /usr/local//sbin/mcpack-gate-launcher', 'Defaults!LAUNCH setenv', GRANT)).toEqual(fail(LETS(SUDOERS, 4)));
    expect(sudoers(SECURE_PATH, 'Defaults!/bin/sh, /<L> !env_reset', GRANT)).toEqual(fail(LETS(SUDOERS, 3)));
    // Another spelling may apply, so secure_path written on it isn't sure.
    expect(sudoers('Defaults!/<L> secure_path="/usr/bin"', GRANT)).toEqual(fail(LETS(SUDOERS, 2)));
  });

  it('a path with another base name, digest or not, surely isn\'t the launcher: still no', () => {
    expect(sudoers(SECURE_PATH, `Cmnd_Alias OTHER = ${SHA} /usr/bin/id`, 'Defaults!OTHER setenv', GRANT)).toEqual(PASS);
    expect(sudoers(SECURE_PATH, 'Defaults!/opt/mcpack-gate-launcher2, /usr/local/sbin/mcpack-gate !env_reset', GRANT)).toEqual(PASS);
    expect(sudoers(SECURE_PATH, 'Defaults!/opt/other-name !env_reset', GRANT)).toEqual(PASS);
    // The exact path, no digest, still surely applies: its secure_path counts.
    expect(sudoers('Defaults!<L> secure_path="/usr/bin"', GRANT)).toEqual(PASS);
  });
});

describe('EN-14j: the launch-sensitive names and the option table (§1.2)', () => {
  it('the names and families the draft lists', () => {
    expect([...LAUNCH_SENSITIVE_NAMES]).toEqual([
      'PATH', 'HOME', 'TMPDIR', 'ENV', 'BASH_ENV', 'IFS', 'CDPATH', 'SHELLOPTS', 'BASHOPTS', 'PS4', 'GCONV_PATH', 'LOCPATH', 'NLSPATH',
      'SSL_CERT_FILE', 'SSL_CERT_DIR', 'OPENSSL_CONF', 'OPENSSL_MODULES',
    ]);
    expect([...LAUNCH_SENSITIVE_PREFIXES]).toEqual(['NODE_', 'LD_', 'DYLD_', 'npm_', 'BASH_FUNC_']);
    expect(Object.isFrozen(LAUNCH_SENSITIVE_NAMES) && Object.isFrozen(LAUNCH_SENSITIVE_PREFIXES)).toBe(true);
  });

  it.each([
    ['PATH', true],
    ['HOME', true],
    ['PATH=/bin', true],
    ['NODE_OPTIONS', true],
    ['LD_PRELOAD', true],
    ['DYLD_INSERT_LIBRARIES', true],
    ['npm_config_prefix', true],
    ['NPM_CONFIG_PREFIX', true],
    ['NPM_*', true],
    ['Npm_c*', true],
    ['NP*', true],
    ['NPMX', false],
    ['BASH_FUNC_f%%', true],
    ['BASH_FUNC_f%%=()*', true],
    ['NODE_*', true],
    ['NODE_OPTIONS*', true],
    ['N*', true],
    ['LD*', true],
    ['P*', true],
    ['SSL_*', true],
    ['*', true],
    ['LANG', false],
    ['LC_*', false],
    ['TZ', false],
    ['TZ=UTC', false],
    ['X*', false],
    ['NODEJS', false],
  ])('env_keep "%s" keeps a launch-sensitive name: %s', (entry, expected) => {
    expect(keepsLaunchSensitive(entry)).toBe(expected);
  });

  it('every option sudo 1.9.15 documents, and only those', () => {
    expect(SUDOERS_OPTIONS.size).toBe(159);
    for (const name of ['env_reset', 'env_keep', 'env_check', 'secure_path', 'exempt_group', 'runas_default', 'runchroot', 'setenv', 'use_pty']) expect(SUDOERS_OPTIONS.has(name)).toBe(true);
  });
});

describe('EN-14k: the reader\'s syntax: comments, continuations, quoting and recovery', () => {
  it('comments, blank lines, trailing comments and CRLF line endings', () => {
    expect(sudoers('# a comment', '', '   ', SECURE_PATH, `${GRANT} # the reference grant`)).toEqual(PASS);
    // A carriage return is part of a word to sudo, so CRLF line endings can't be judged (never read more leniently).
    expect(judge({ files: { [SUDOERS]: { text: `${SECURE_PATH}\r\n${fill(GRANT)}\r\n` } } })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: { text: `${SECURE_PATH}\n${fill('mcpack-agent ALL=(mcpack-gate) <L>\r ""')}\n` } } })).toEqual(fail(LETS(SUDOERS, 2)));
    expect(judge({ files: { [SUDOERS]: { text: `${SECURE_PATH}\n${fill(GRANT)}` } } })).toEqual(PASS);
  });

  it('a backslash before the newline continues an entry; the detail names the entry\'s first line', () => {
    expect(sudoers(SECURE_PATH, 'mcpack-agent ALL=(mcpack-gate) \\', '    NOPASSWD: <L> ""')).toEqual(PASS);
    expect(sudoers(SECURE_PATH, 'mcpack-agent ALL=(mcpack-gate) \\  ', '  /bin/sh', 'mcpack-agent ALL=(mcpack-gate) /usr/bin/id')).toEqual(fail(LETS(SUDOERS, 2)));
    expect(sudoers(SECURE_PATH, 'mcpack-agent ALL=(mcpack-gate) <L> "", \\', '  /bin/sh', 'mcpack-admin ALL=(mcpack-gate) /usr/bin/id')).toEqual(fail(LETS(SUDOERS, 2)));
    // A line holding only a continuation: the entry starts where its text does.
    expect(sudoers(SECURE_PATH, '\\', 'mcpack-agent ALL=(mcpack-gate) /bin/sh')).toEqual(fail(LETS(SUDOERS, 3)));
    // A continuation right after a word ends it.
    expect(sudoers('mcpack-agent\\', '  ALL=(mcpack-gate) /bin/sh')).toEqual(fail(LETS(SUDOERS, 1)));
    expect(sudoers(SECURE_PATH, '@include\\', '  /etc/sudoers.local')).toEqual(fail(MISSING(SUDOERS, 2, '/etc/sudoers.local')));
  });

  it('a comment\'s trailing backslash doesn\'t continue it', () => {
    expect(sudoers('# a note \\', 'mcpack-agent ALL=(mcpack-gate) /bin/sh')).toEqual(fail(LETS(SUDOERS, 2)));
  });

  it('a syntax error fails its entry, names its line, and the next entry is still read', () => {
    for (const line of [
      'mcpack-agent ALL',
      'mcpack-agent ALL=(mcpack-gate /bin/sh',
      'mcpack-agent ALL=("mcpack-gate) ALL',
      'mcpack-agent ALL=("mcpack-gate\\',
      'mcpack-agent ALL=(#12a) ALL',
      'mcpack-agent ALL=(#) ALL',
      'mcpack-agent ALL=(mcpack-gate) <L> "" junk=',
      'Runas_Alias lower = root',
      'Runas_Alias ALL = root',
      'Runas_Alias A\\B = root',
      'Runas_Alias A root',
      'mcpack-agent ALL=(mcpack-gate) <L> "" : stuff',
      'mcpack-agent ALL=(mcpack-gate) <L> \\',
      ',mcpack-agent ALL=ALL',
    ]) {
      expect(sudoers(line, 'mcpack-admin ALL=(ALL) ALL'), line).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    }
    const parsed = parseSudoers(SUDOERS, 'mcpack-agent ALL=( \\\n x\nDefaults env_reset\nbad \\q line\nmcpack-admin ALL=ALL\n');
    expect(parsed.items.map((item) => [item.kind, item.kind === 'entry' ? item.entry.line : item.line])).toEqual([
      ['unjudged', 1],
      ['entry', 3],
      ['unjudged', 4],
      ['entry', 5],
    ]);
  });

  it('a trailing backslash at the end of the text is an error, not a continuation', () => {
    expect(judge({ files: { [SUDOERS]: { text: `${SECURE_PATH}\n${fill(GRANT)} \\` } } })).toEqual(fail(UNJUDGED(SUDOERS, 2)));
    expect(judge({ files: { [SUDOERS]: { text: 'mcpack-agent ALL=(mcpack\\' } } })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
  });

  it('quoted and escaped names', () => {
    expect(statusOf(sudoers('mcpack-agent ALL=("mcpack\\"gate") ALL'))).toBe('pass');
    expect(statusOf(sudoers('mcpack-agent ALL=("mcpack\\x2dgate") ALL'))).toBe('fail');
    expect(statusOf(sudoers('mcpack-agent ALL=("mcpack-gat\\e") ALL'))).toBe('fail');
    expect(statusOf(sudoers('mcpack-agent ALL=(\\#1990) ALL'))).toBe('pass');
  });

  it('a user named Defaults_x is a user, not a Defaults line; a # followed by a digit is an ID, not a comment', () => {
    expect(sudoers('Defaults_x ALL=(mcpack-gate) /bin/sh')).toEqual(fail(LETS(SUDOERS, 1)));
    expect(sudoers('#1991 ALL=(mcpack-gate) /bin/sh')).toEqual(fail(LETS(SUDOERS, 1)));
    expect(sudoers('#-1 ALL=(mcpack-gate) /bin/sh')).toEqual(fail(LETS(SUDOERS, 1)));
    expect(sudoers('#includes are comments when not followed by a blank')).toEqual(PASS);
    // A # at the very end of the text, or #- with nothing after it, is a comment.
    expect(judge({ files: { [SUDOERS]: { text: 'mcpack-admin ALL=(ALL) ALL #' } } }).status).toBe('declared');
    expect(judge({ files: { [SUDOERS]: { text: 'mcpack-admin ALL=(ALL) ALL #-' } } }).status).toBe('declared');
    expect(judge({ files: { [SUDOERS]: { text: '@include' } } })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: { text: 'mcpack-agent ALL=(mcpack-gate) sha256:aaaa,' } } })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: { text: 'mcpack-agent ALL=(mcpack-gate) NOPASSWD' } } })).toEqual(fail(UNJUDGED(SUDOERS, 1)));
  });
});

describe('EN-14l: doas.conf', () => {
  it.each([
    ['permit nopass mcpack-agent as mcpack-gate cmd <L> args', 'pass'],
    ['permit persist nolog nopass mcpack-agent as mcpack-gate cmd <L> args', 'pass'],
    ['permit nopass mcpack-agent as "mcpack-gate" cmd "<L>" args', 'pass'],
    ['permit nopass "as" as mcpack-gate cmd <L> args', 'pass'],
    [`permit nopass mcpack-agent as ${GATE_UID} cmd <L> args`, 'pass'],
    ['permit nopass mcpack-agent as mcpack-admin', 'pass'],
    ['permit nopass mcpack-agent as nobody-here', 'pass'],
    ['deny mcpack-agent', 'pass'],
    ['deny mcpack-agent as mcpack-gate cmd /bin/sh', 'pass'],
    ['permit nopass mcpack-agent as root', 'declared'],
    ['permit nopass mcpack-agent as 0', 'declared'],
    ['permit nopass mcpack-agent as mcpack-gate cmd <L> args ""', 'fail'],
    ['permit nopass mcpack-agent as mcpack-gate cmd <L> args x', 'fail'],
    ['permit nopass setenv { } mcpack-agent as mcpack-gate cmd <L> args', 'fail'],
    ['permit nopass setenv { -ENV PS1=$DOAS_PS1 } mcpack-agent as mcpack-gate cmd <L> args', 'fail'],
    ['permit nopass keepenv mcpack-agent as mcpack-gate cmd <L> args', 'fail'],
    ['permit nopass mcpack-agent as mcpack-gate cmd /usr/local/sbin/mcpack\\ gate args', 'fail'],
    ['permit nopass mcpack-agent#as mcpack-gate', 'fail'],
    ['permit nopass mcpack-agent', 'fail'],
  ])('%s: %s', (rule, expected) => {
    expect(statusOf(doas(rule))).toBe(expected);
  });

  it('comments, blank lines and continuations; the detail names the rule\'s first line', () => {
    expect(doas('# the reference rule', '', 'permit nopass mcpack-agent as mcpack-gate cmd <L> args # a note')).toEqual(PASS);
    expect(doas('permit nopass mcpack-agent as mcpack-gate \\', '  cmd <L> args', 'permit mcpack-agent as mcpack-gate')).toEqual(fail(LETS(DOAS, 3)));
    expect(doas('permit nopass mcpack-agent \\', '  as mcpack-gate')).toEqual(fail(LETS(DOAS, 1)));
    // As to doas' lexer, a carriage return is part of a word: `args\r` is no keyword, `<L>\r` no launcher.
    expect(judge({ files: { [DOAS]: { text: `permit nopass mcpack-agent as mcpack-gate cmd ${L} args\r\n` } } })).toEqual(fail(UNJUDGED(DOAS, 1)));
    expect(judge({ files: { [DOAS]: { text: `permit nopass mcpack-agent as mcpack-gate cmd ${L}\r args\n` } } })).toEqual(fail(LETS(DOAS, 1)));
  });

  it('what it can\'t judge: a rule it can\'t parse, a duplicate option, a target NSS can\'t answer for', () => {
    for (const rule of [
      'permit',
      'permit nopass nopass mcpack-agent as mcpack-gate',
      'permit setenv mcpack-agent as mcpack-gate',
      'permit setenv { A mcpack-agent as mcpack-gate',
      'permit mcpack-agent as',
      'permit mcpack-agent cmd',
      'permit mcpack-agent as mcpack-gate }',
      'allow mcpack-agent',
      '{ permit mcpack-agent',
      'deny nopass mcpack-agent',
      'permit mcpack-agent a\\\ns mcpack-gate',
    ]) {
      expect(doas(rule), rule).toEqual(fail(UNJUDGED(DOAS, 1)));
    }
    const broken = { lookupUser: (user: string): EnforceUserRead => (user === 'mcpack-admin' ? 'unreadable' : fixtureLookup(user)) };
    expect(judge({ files: { [DOAS]: ['permit mcpack-agent as mcpack-admin'] } }, {}, broken)).toEqual(fail(UNJUDGED(DOAS, 1)));
  });

  it('an unterminated quote or a trailing backslash makes the whole file unjudged', () => {
    for (const text of ['permit "mcpack-agent\n', 'permit "mcpack\nagent"\n', 'permit mcpack-agent\\']) {
      expect(judge({ files: { [DOAS]: { text } } }), JSON.stringify(text)).toEqual(fail(UNJUDGED(DOAS, 0)));
    }
    expect(parseDoas('permit "x')).toEqual({ rules: [], unjudged: [0] });
  });

  it('the last rule needs no newline', () => {
    expect(judge({ files: { [DOAS]: { text: 'permit nopass mcpack-agent as mcpack-gate' } } })).toEqual(fail(LETS(DOAS, 1)));
  });

  it('the parsed rule', () => {
    expect(parseDoas('permit nopass setenv { A B=1 } :mcpack-wheel as mcpack-gate cmd /bin/ls args -l\n\\\ndeny x\n')).toEqual({
      rules: [
        { line: 1, action: 'permit', keepenv: false, setenv: ['A', 'B=1'], identity: ':mcpack-wheel', target: 'mcpack-gate', command: '/bin/ls', args: ['-l'] },
      ],
      // As in doas' own lexer, an escaped newline continues the word: `deny` is then a string, not a keyword.
      unjudged: [2],
    });
    expect(parseDoas('deny x\n').rules).toEqual([{ line: 1, action: 'deny', keepenv: false, setenv: undefined, identity: 'x', target: undefined, command: undefined, args: undefined }]);
  });
});

describe('EN-14m: nsswitch.conf and NSS answers', () => {
  it.each([
    ['passwd: files', 'files'],
    ['sudoers: files', 'files'],
    ['SUDOERS:   files', 'files'],
    ['sudoers: files [NOTFOUND=return]', 'files'],
    ['sudoers:', 'files'],
    ['# sudoers: sss', 'files'],
    ['sudoers: files # sss', 'files'],
    ['sudoers: files sss', 'other'],
    ['sudoers: ldap', 'other'],
    ['sudoers: files [NOTFOUND=return] sss', 'other'],
    ['sudoers: files [NOTFOUND=return', 'unjudged'],
    ['sudoers: files ]', 'unjudged'],
  ])('%s: %s', (line, kind) => {
    expect(sudoersSources(`passwd: files\n${line}\n`).kind).toBe(kind);
  });

  it('the line of the first sudoers source other than files', () => {
    expect(sudoersSources('passwd: files\n\nsudoers: files sss\n')).toEqual({ kind: 'other', line: 3 });
    expect(judge({ files: { [NSS]: ['sudoers: files [x'] } })).toEqual(fail(UNJUDGED(NSS, 1)));
  });

  it('parseIdOutput reads id\'s answer on Linux and macOS, and nothing else', () => {
    expect(parseIdOutput('uid=1990(mcpack-gate) gid=1990(mcpack-gate) groups=1990(mcpack-gate),27(sudo)\n')).toEqual({
      name: 'mcpack-gate',
      uid: 1990,
      groups: [
        { gid: 1990, name: 'mcpack-gate' },
        { gid: 1990, name: 'mcpack-gate' },
        { gid: 27, name: 'sudo' },
      ],
    });
    expect(parseIdOutput('uid=0(root) gid=0(root) groups=0(root) context=unconfined_u:unconfined_r:unconfined_t:s0\n')?.groups).toEqual([
      { gid: 0, name: 'root' },
      { gid: 0, name: 'root' },
    ]);
    expect(parseIdOutput('uid=501(ops) gid=20(staff) groups=20(staff),12(everyone),61(localaccounts)')?.groups.map((group) => group.gid)).toEqual([20, 20, 12, 61]);
    expect(parseIdOutput('uid=5(x) gid=5')).toEqual({ name: 'x', uid: 5, groups: [{ gid: 5 }] });
    expect(parseIdOutput('uid=5(x) gid=5 groups=5,6(y)')?.groups).toEqual([{ gid: 5 }, { gid: 5 }, { gid: 6, name: 'y' }]);
    expect(parseIdOutput('uid=5(x) gid=5(x) groups=abc')).toBeUndefined();
    expect(parseIdOutput('no such user')).toBeUndefined();
  });

  it('administrator groups are an administrator\'s right, as are group 0 and user 0', () => {
    expect([...ADMIN_GROUPS]).toEqual(['root', 'sudo', 'wheel', 'admin']);
    for (const name of FIXTURE_USERS.map((user) => user.name)) expect(fixtureLookup(name)).not.toBe('missing');
  });
});

describe('EN-14n: the system\'s reads (a temporary directory and the real `id`; never this machine\'s policy)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-sudo-'));
  afterAll(() => {
    chmodSync(join(dir, 'locked'), 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, 'file'), 'Defaults env_reset\n');
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'a'), '');
  mkdirSync(join(dir, 'sub', 'nested'));
  symlinkSync(join(dir, 'nowhere'), join(dir, 'sub', 'dangling'));
  writeFileSync(join(dir, 'secret'), 'x');
  chmodSync(join(dir, 'secret'), 0o000);
  mkdirSync(join(dir, 'locked'));
  chmodSync(join(dir, 'locked'), 0o000);
  const root = process.getuid?.() === 0;

  it('readTextFile: text, missing (ENOENT, ENOTDIR), failed (a directory, a FIFO), unreadable (EACCES)', () => {
    expect(SYSTEM_READS.readTextFile(join(dir, 'file'))).toEqual({ text: 'Defaults env_reset\n' });
    expect(SYSTEM_READS.readTextFile(join(dir, 'none'))).toBe('missing');
    expect(SYSTEM_READS.readTextFile(join(dir, 'file', 'below'))).toBe('missing');
    expect(SYSTEM_READS.readTextFile(join(dir, 'sub'))).toBe('failed');
    execFileSync('mkfifo', [join(dir, 'fifo')]);
    expect(SYSTEM_READS.readTextFile(join(dir, 'fifo'))).toBe('failed');
    expect(SYSTEM_READS.readTextFile('a\0b')).toBe('failed');
    if (!root) expect(SYSTEM_READS.readTextFile(join(dir, 'secret'))).toBe('unreadable');
  });

  it('listDirectory: regular files (a dangling link kept, a directory skipped), missing, failed (a file), unreadable', () => {
    expect(SYSTEM_READS.listDirectory(join(dir, 'sub'))).toEqual({ names: expect.arrayContaining(['a', 'dangling']) });
    expect((SYSTEM_READS.listDirectory(join(dir, 'sub')) as { names: string[] }).names).toHaveLength(2);
    expect(SYSTEM_READS.listDirectory(join(dir, 'none'))).toBe('missing');
    expect(SYSTEM_READS.listDirectory(join(dir, 'file'))).toBe('failed');
    if (!root) expect(SYSTEM_READS.listDirectory(join(dir, 'locked'))).toBe('unreadable');
  });

  it('lookupUser through /usr/bin/id: root by ID, a missing user, a lookup that fails', () => {
    const rootUser = SYSTEM_READS.lookupUser('0');
    expect(rootUser).toMatchObject({ name: 'root', uid: 0 });
    expect(SYSTEM_READS.lookupUser('mcpack-no-such-user-zq')).toBe('missing');
    expect(SYSTEM_READS.lookupUser('a\0b')).toBe('unreadable');
  });

  it('processUser: the account running the reader', () => {
    expect(SYSTEM_READS.processUser()).toEqual({ name: userInfo().username, uid: userInfo().uid });
  });

  it('a failed read after the open, an id answer it can\'t parse, and a process with no account entry', async () => {
    vi.resetModules();
    vi.doMock('node:fs', async (original) => ({
      ...(await original<typeof import('node:fs')>()),
      readFileSync: () => {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      },
      readdirSync: () => {
        throw new Error('no code');
      },
    }));
    vi.doMock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), execFileSync: () => 'garbage' }));
    vi.doMock('node:os', async (original) => ({
      ...(await original<typeof import('node:os')>()),
      userInfo: () => {
        throw new Error('no account entry');
      },
    }));
    try {
      const { SYSTEM_READS: mocked } = await import('../src/enforce/io.js');
      expect(mocked.readTextFile(join(dir, 'file'))).toBe('failed');
      expect(mocked.listDirectory(join(dir, 'sub'))).toBe('failed');
      expect(mocked.lookupUser('0')).toBe('unreadable');
      expect(mocked.processUser()).toBe('unreadable');
    } finally {
      vi.doUnmock('node:fs');
      vi.doUnmock('node:child_process');
      vi.doUnmock('node:os');
      vi.resetModules();
    }
  });
});

describe('sudo.conf (CTO 2026-12-16)', () => {
  const POLICY = [SECURE_PATH, GRANT];
  const conf = (...lines: string[]): EnforceCheckResult => judge({ files: { [SUDOERS]: POLICY, [SUDO_CONF]: lines } });
  const OTHER = (line: number): EnforceCheckResult => ({ id: 'sudo', status: 'unreadable', detail: `${SUDO_CONF}:${line} names a sudo policy other than /etc/sudoers` });
  const DEVELOPER = (line: number): EnforceCheckResult => ({ id: 'sudo', status: 'fail', detail: `${SUDO_CONF}:${line} developer_mode lets sudo load plugins root doesn't own` });

  // Debian and Ubuntu's stock file: every line a comment.
  const STOCK = [
    '#',
    '# Default /etc/sudo.conf file',
    '#',
    '# Format:',
    '#   Plugin plugin_name plugin_path plugin_options ...',
    '#   Path askpass /path/to/askpass',
    '#   Path noexec /path/to/sudo_noexec.so',
    '#   Debug sudo /var/log/sudo_debug all@warn',
    '#   Set disable_coredump true',
    '#',
    '# Sudo plugins:',
    '#',
    '# Plugin sudoers_policy sudoers.so',
    '# Plugin sudoers_audit sudoers.so',
    '#',
    '# Sudo askpass:',
    '#',
    '# Path askpass /usr/X11R6/bin/ssh-askpass',
    '#',
    '# Set disable_coredump false',
    '',
  ];

  it('a missing file is no finding; the stock file (all comments) and an empty one pass', () => {
    expect(judge({ files: { [SUDOERS]: POLICY } })).toEqual(PASS);
    expect(conf(...STOCK)).toEqual(PASS);
    expect(conf()).toEqual(PASS);
    expect(conf('', '   ', '\t')).toEqual(PASS);
  });

  it('unreadable is unreadable; failed is unjudged (fail); both read the re-rooted path', () => {
    expect(judge({ files: { [SUDOERS]: POLICY, [SUDO_CONF]: 'unreadable' } })).toEqual({ id: 'sudo', status: 'unreadable', detail: "/etc/sudo.conf can't be read" });
    expect(judge({ files: { [SUDOERS]: POLICY, [SUDO_CONF]: 'failed' } })).toEqual(fail(UNJUDGED(SUDO_CONF, 0)));
    const io = seam({ files: { [`/root/etc/sudoers`]: POLICY, '/root/etc/sudo.conf': ['Plugin foo foo.so'] } });
    expect(sudoOf(runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT, policyRoot: '/root' }, io))).toEqual(OTHER(1));
    expect(io.reads).toContain('/root/etc/sudo.conf');
  });

  it('comments: at the start, indented with blanks or a tab, and after the words (as real sudo 1.9.15 reads them)', () => {
    expect(conf('# Plugin foo foo.so', '   # Plugin foo foo.so', '\t#Plugin foo foo.so', 'Debug sudo /x all@warn # Plugin foo foo.so')).toEqual(PASS);
    expect(conf('Plugin sudoers_policy sudoers.so # the default', 'Plugin sudoers_policy sudoers.so #sudoers_file=/x')).toEqual(PASS);
    // A `#` inside a word isn't a comment: the extra word makes it another policy.
    expect(conf('Plugin sudoers_policy sudoers.so sudoers_file=/x#y')).toEqual(OTHER(1));
  });

  it('the default policy: sudoers_policy with sudoers.so and nothing after, or a path ending /sudoers.so', () => {
    expect(conf('Plugin sudoers_policy sudoers.so')).toEqual(PASS);
    expect(conf('Plugin sudoers_policy /usr/libexec/sudo/sudoers.so')).toEqual(PASS);
    expect(conf('  plugin   SUDOERS_POLICY\tsudoers.so  ')).toEqual(PASS);
  });

  it('sudoers_io and sudoers_audit with sudoers.so are not policy plugins', () => {
    expect(conf('Plugin sudoers_io sudoers.so', 'Plugin sudoers_audit sudoers.so', 'Plugin sudoers_io /usr/libexec/sudo/sudoers.so sudoers_mode=0644')).toEqual(PASS);
  });

  it('any other Plugin line is unreadable: arguments, another path, another name, a third party', () => {
    expect(conf('Plugin sudoers_policy sudoers.so sudoers_file=/tmp/alt')).toEqual(OTHER(1));
    expect(conf('Plugin sudoers_policy sudoers.so ldap_conf=/x')).toEqual(OTHER(1));
    expect(conf('Plugin sudoers_policy /tmp/evil.so')).toEqual(OTHER(1));
    expect(conf('Plugin sudoers_policy sudoers.sox')).toEqual(OTHER(1));
    expect(conf('Plugin sudoers_io /tmp/io.so')).toEqual(OTHER(1));
    expect(conf('Plugin sudoers_audit audit.so')).toEqual(OTHER(1));
    expect(conf('Plugin python_policy python_plugin.so ModulePath=/x')).toEqual(OTHER(1));
    expect(conf('Plugin sssd_policy sssd.so')).toEqual(OTHER(1));
    expect(conf('Plugin   x   y.so')).toEqual(OTHER(1));
    expect(conf(STOCK[0] as string, 'Plugin sudoers_io sudoers.so', 'Plugin foo foo.so')).toEqual(OTHER(3));
  });

  it('a Plugin line with no path can\'t be judged: fail', () => {
    expect(conf('Plugin')).toEqual(fail(UNJUDGED(SUDO_CONF, 1)));
    expect(conf('Plugin sudoers_policy')).toEqual(fail(UNJUDGED(SUDO_CONF, 1)));
  });

  it('Path plugin_dir is unreadable; any other Path line is no finding', () => {
    expect(conf('Path plugin_dir /opt/plugins')).toEqual(OTHER(1));
    expect(conf('path PLUGIN_DIR /opt/plugins')).toEqual(OTHER(1));
    expect(conf('Path plugin_dir')).toEqual(OTHER(1));
    expect(conf('Path askpass /usr/bin/ssh-askpass', 'Path noexec /usr/libexec/sudo/sudo_noexec.so', 'Path sesh /usr/libexec/sudo/sesh', 'Path intercept /x')).toEqual(PASS);
    expect(conf('Path')).toEqual(fail(UNJUDGED(SUDO_CONF, 1)));
  });

  it('Debug lines are no finding', () => {
    expect(conf('Debug sudo /var/log/sudo_debug all@warn', 'Debug', 'debug sudoers_debug /x all@debug')).toEqual(PASS);
  });

  it('the four neutral Set names are no finding, with any value', () => {
    expect(conf('Set disable_coredump false', 'Set group_source dynamic', 'Set max_groups 200', 'Set probe_interfaces off', 'Set disable_coredump', 'set GROUP_SOURCE static')).toEqual(PASS);
  });

  it('Set developer_mode true, on, yes or 1 (any case) fails; false, off, no and 0 are no finding', () => {
    for (const value of ['true', 'on', 'yes', '1', 'TRUE', 'On', 'YES']) expect(conf(`Set developer_mode ${value}`), value).toEqual(DEVELOPER(1));
    for (const value of ['false', 'off', 'no', '0', 'False']) expect(conf(`Set developer_mode ${value}`), value).toEqual(PASS);
    expect(conf('Set developer_mode maybe')).toEqual(fail(UNJUDGED(SUDO_CONF, 1)));
    expect(conf('Set developer_mode')).toEqual(fail(UNJUDGED(SUDO_CONF, 1)));
  });

  it('any other line is unjudged: fail', () => {
    expect(conf('Set askpass_timeout 5')).toEqual(fail(UNJUDGED(SUDO_CONF, 1)));
    expect(conf('Set')).toEqual(fail(UNJUDGED(SUDO_CONF, 1)));
    expect(conf('Frobnicate yes')).toEqual(fail(UNJUDGED(SUDO_CONF, 1)));
    expect(conf('Plugins sudoers_policy sudoers.so')).toEqual(fail(UNJUDGED(SUDO_CONF, 1)));
  });

  it('with an otherwise-passing policy, a non-default plugin turns pass into unreadable; it never rescues a fail', () => {
    expect(judge({ files: { [SUDOERS]: POLICY } })).toEqual(PASS);
    expect(conf('Plugin sudoers_policy sudoers.so sudoers_file=/tmp/alt')).toEqual(OTHER(1));
    expect(judge({ files: { [SUDOERS]: [GRANT], [SUDO_CONF]: ['Plugin foo foo.so'] } })).toEqual(fail(LETS(SUDOERS, 1)));
    expect(judge({ files: { [SUDOERS]: POLICY, [SUDO_CONF]: ['Plugin foo foo.so', 'Set developer_mode on'] } })).toEqual(DEVELOPER(2));
    expect(judge({ files: { [SUDOERS]: POLICY, [SUDO_CONF]: ['Plugin foo foo.so'], [NSS]: ['sudoers: files sss'] } }).status).toBe('unreadable');
  });

  it('startup: an unreadable sudo.conf starts (the declaration covers it) and prints the unreadable wording; developer_mode refuses', () => {
    const results = runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT }, seam({ files: { [SUDOERS]: POLICY, [SUDO_CONF]: ['Plugin foo foo.so'] } }));
    expect(enforcePassLine(results.filter((r) => r.id === 'sudo'), 'none')).toContain(`sudo ${UNREADABLE_WORDING}`);
    expect(enforceFailText(results.filter((r) => r.id === 'sudo'))).toBeUndefined();
    const refused = runEnforceCheck({ developerApprover: undefined, enforce: SNAPSHOT }, seam({ files: { [SUDOERS]: POLICY, [SUDO_CONF]: ['Set developer_mode true'] } }));
    expect(enforceFailText(refused)).toContain("sudo (/etc/sudo.conf:1 developer_mode lets sudo load plugins root doesn't own)");
  });

  it('parseSudoConf reports each finding with its line number, in reading order', () => {
    expect(parseSudoConf('Plugin a a.so\n# c\nSet developer_mode on\nbogus\n')).toEqual([
      { kind: 'other-policy', line: 1 },
      { kind: 'developer-mode', line: 3 },
      { kind: 'unjudged', line: 4 },
    ]);
  });
});
