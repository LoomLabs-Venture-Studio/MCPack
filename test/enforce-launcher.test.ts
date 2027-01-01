/**
 * 21A-13a: the separate-OS-user check's `launcher` entry (contracts draft §1.2 `command` and `env`, §1.3 "The reference
 * launcher", §1.4 row `launcher`, §1.6's detail texts), Node's option allow-list, the launch-sensitive names, and the
 * reference launcher itself, run as written (LA). Every launch the check judges here is a seam answer: no test depends
 * on how this test process was started (§1.10).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { CHECK_IDS, runEnforceCheck } from '../src/enforce/check.js';
import type { EnforceCheckInput, EnforceCheckResult } from '../src/enforce/check.js';
import { LAUNCHER_DETAIL, launcherCheck, systemLaunch, systemScriptIsFile } from '../src/enforce/checks/launcher.js';
import type { LaunchFacts } from '../src/enforce/checks/launcher.js';
import { UPSTREAM_DETAIL } from '../src/enforce/checks/upstream.js';
import { readEnforceConfig } from '../src/enforce/config.js';
import type { EnforceIo } from '../src/enforce/io.js';
import { LAUNCH_SENSITIVE_EXEMPTIONS, LAUNCH_SENSITIVE_NAMES, LAUNCH_SENSITIVE_PREFIXES, launchSensitive } from '../src/enforce/names.js';
import { knowsDisableSigusr1, NODE_OPTION_ALLOW_LIST, scanNodeOptions } from '../src/enforce/node-options.js';
import { enforceFailText } from '../src/enforce/report.js';
import { LAUNCH_SENSITIVE_NAMES as SUDO_NAMES, LAUNCH_SENSITIVE_PREFIXES as SUDO_PREFIXES } from '../src/enforce/sudo/defaults.js';
import type { EnforceConfig } from '../src/types.js';
import { OS_ADDED, childEnv } from './support/child-env.js';
import { HEALTHY_IO, enforceFixture } from './support/enforce.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE = join(ROOT, 'test', 'fixtures', 'enforce', 'mcpack-gate-launcher');
const DRAFT = join(ROOT, '.planning', 'phases', '21-response-hook-and-watch-only-mode', '21A-CONTRACTS-DRAFT.md');

/** Spawned-process tests: generous, for slow CI runners. */
const SPAWN_TIMEOUT = 30_000;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

// ─── The launch the check is given ──────────────────────────────────────────────

/** §1.3's matching configuration, exactly as the draft prints it. */
const REFERENCE: EnforceConfig = {
  launcher: {
    wrapper: '/usr/local/sbin/mcpack-gate-launcher',
    cwd: '/srv/mcpack-gate',
    command: ['/usr/bin/node', '/opt/mcpack-gate/gate.mjs'],
    env: { PATH: '/usr/bin:/bin', HOME: '/srv/mcpack-gate' },
  },
  paths: ['/srv/mcpack-gate/private'],
  upstreamCode: ['/opt/mcpack-upstream'],
  declaration: {
    noAgentRunsAsGateUser: true,
    agentCannotBecomeGateUser: true,
    startedOnlyThroughLauncher: true,
    toolsCannotActAsGateUser: true,
    approvalsFromElsewhere: true,
    noSecretReadableFromDisk: true,
  },
};

/** What Node reports when the reference launcher ran it. */
const REFERENCE_LAUNCH: LaunchFacts = {
  cwd: '/srv/mcpack-gate',
  execPath: '/usr/bin/node',
  execArgv: [],
  argv: ['/usr/bin/node', '/opt/mcpack-gate/gate.mjs'],
  env: { PATH: '/usr/bin:/bin', HOME: '/srv/mcpack-gate' },
};

const SCRIPT = '/opt/mcpack-gate/gate.mjs';

/** The check's input for a launcher configuration: §1.3's, with `over` on its launcher. */
function inputWith(over: Partial<EnforceConfig['launcher']> = {}): EnforceCheckInput {
  return { enforce: readEnforceConfig({ ...REFERENCE, launcher: { ...REFERENCE.launcher, ...over } }), developerApprover: undefined };
}

/** A seam answering `launch` (§1.3's by default, with `over`) and a script that is a regular file at `SCRIPT` only. */
function seam(over: Partial<LaunchFacts> = {}, isFile: (path: string) => boolean = (path) => path === SCRIPT): EnforceIo {
  return { launch: () => ({ ...REFERENCE_LAUNCH, ...over }), scriptIsFile: isFile };
}

/**
 * A process started with `options` before the script, as Node reports it, and the configuration that matches it
 * element by element.
 */
function withOptions(options: readonly string[]): { readonly input: EnforceCheckInput; readonly io: EnforceIo } {
  return {
    input: inputWith({ command: ['/usr/bin/node', ...options, SCRIPT] }),
    io: seam({ execArgv: [...options] }),
  };
}

const PASS: EnforceCheckResult = { id: 'launcher', status: 'pass', detail: '' };
const fail = (detail: string): EnforceCheckResult => ({ id: 'launcher', status: 'fail', detail });

// ─── The allow-list ─────────────────────────────────────────────────────────────

/** Each option on the allow-list as written, in every spelling Node's reader takes (`--x=v` and `--x v`). */
const ALLOWED: ReadonlyArray<readonly string[]> = [
  ['--enable-source-maps'],
  ['--no-warnings'],
  ['--no-deprecation'],
  ['--trace-warnings'],
  ['--trace-uncaught'],
  ['--disable-warning=DEP0040'],
  ['--disable-warning', 'ExperimentalWarning'],
  ['--max-old-space-size=4096'],
  ['--max-old-space-size', '4096'],
  ['--max-semi-space-size=16'],
  ['--max-semi-space-size', '16'],
  ['--stack-size=900'],
  ['--stack-size', '900'],
  ['--unhandled-rejections=strict'],
  ['--unhandled-rejections', 'warn-with-error-code'],
  ['--title=mcpack-gate'],
  ['--title', 'mcpack gate'],
  // Node 22.13.0, MCPack's minimum, doesn't have it (GW-E3 below).
  ...(knowsDisableSigusr1(process.versions.node) ? [['--disable-sigusr1']] : []),
];

/** Options the list refuses, and how each is named in the detail: its name, never its value (the draft's Amendment 2, text 5). */
const REFUSED: ReadonlyArray<readonly [readonly string[], string]> = [
  [['--require', '/opt/x.cjs'], '--require'],
  [['--require=/opt/x.cjs'], '--require=…'],
  [['-r', '/opt/x.cjs'], '-r'],
  [['--import=/opt/x.mjs'], '--import=…'],
  [['--import', '/opt/x.mjs'], '--import'],
  [['--loader=/opt/x.mjs'], '--loader=…'],
  [['--experimental-loader', '/opt/x.mjs'], '--experimental-loader'],
  [['--env-file=/srv/x.env'], '--env-file=…'],
  [['--env-file-if-exists=/srv/x.env'], '--env-file-if-exists=…'],
  [['-e', 'require("x")'], '-e'],
  [['--eval=1'], '--eval=…'],
  [['-p', '1'], '-p'],
  [['--print', '1'], '--print'],
  [['-i'], '-i'],
  [['--interactive'], '--interactive'],
  [['-pe', '1'], '-p…'],
  [['-'], '-'],
  [['--test'], '--test'],
  [['--run', 'build'], '--run'],
  [['--openssl-config=/x.cnf'], '--openssl-config=…'],
  [['--snapshot-blob', '/x.blob'], '--snapshot-blob'],
  [['--experimental-sea-config', '/x.json'], '--experimental-sea-config'],
  [['--inspect'], '--inspect'],
  [['--inspect-brk=0'], '--inspect-brk=…'],
  [['--watch'], '--watch'],
  [['--conditions=dev'], '--conditions=…'],
  [['--experimental-vm-modules'], '--experimental-vm-modules'],
  // Spellings Node would take but the list doesn't name: fail closed.
  [['--max_old_space_size=100'], '--max_old_space_size=…'],
  [['--no-enable-source-maps'], '--no-enable-source-maps'],
  [['--enable-source-maps=true'], '--enable-source-maps=…'],
  [['--no-warnings=1'], '--no-warnings=…'],
  // A listed option with a value the list doesn't take, or none.
  [['--stack-size=abc'], '--stack-size=…'],
  [['--stack-size', '9e9'], '--stack-size …'],
  [['--max-old-space-size='], '--max-old-space-size='],
  [['--max-old-space-size=1234567890123'], '--max-old-space-size=…'],
  [['--unhandled-rejections=ignore'], '--unhandled-rejections=…'],
  [['--disable-warning='], '--disable-warning='],
  [['--disable-warning=1abc'], '--disable-warning=…'],
  [['--title='], '--title='],
  [['--title', '-e'], '--title'],
  [['--=x'], '--=…'],
];

describe('EN: Node\'s option allow-list (§1.2 `command`)', () => {
  it('the list as documented, frozen; every value option takes both spellings', () => {
    expect(NODE_OPTION_ALLOW_LIST).toEqual([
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
      '--disable-sigusr1',
      '--',
    ]);
    expect(Object.isFrozen(NODE_OPTION_ALLOW_LIST)).toBe(true);
    // Every documented option is exercised by ALLOWED (or is `--`, below).
    const here = NODE_OPTION_ALLOW_LIST.filter((one) => one !== '--' && (one !== '--disable-sigusr1' || knowsDisableSigusr1(process.versions.node)));
    for (const option of here) {
      const name = option.split('=')[0]!;
      expect(ALLOWED.some((args) => args[0]!.split('=')[0] === name), name).toBe(true);
    }
  });

  it.each(ALLOWED.map((options) => [options.join(' '), options] as const))('%s before the script passes', (_label, options) => {
    const { input, io } = withOptions(options);
    expect(launcherCheck(input, io)).toEqual(PASS);
    expect(scanNodeOptions(['/usr/bin/node', ...options, SCRIPT], 1)).toEqual({ kind: 'script', index: 1 + options.length });
  });

  it('every listed option at once, in both spellings, passes', () => {
    const options = ALLOWED.flat();
    expect(launcherCheck(withOptions(options).input, withOptions(options).io)).toEqual(PASS);
  });

  it.each(REFUSED.map(([options, shown]) => [options.join(' '), options, shown] as const))(
    '%s is refused, naming the option',
    (_label, options, shown) => {
      const { input, io } = withOptions(options);
      expect(launcherCheck(input, io)).toEqual(fail(LAUNCHER_DETAIL.option(shown)));
      expect(LAUNCHER_DETAIL.option(shown)).toBe(`Node option ${shown} isn't on the allow-list`);
      expect(scanNodeOptions(['/usr/bin/node', ...options, SCRIPT], 1)).toEqual({ kind: 'refused', option: shown });
    },
  );

  it('a refused option behind an allowed one is found; options after the script are the script\'s own', () => {
    expect(scanNodeOptions(['/n', '--no-warnings', '--require', '/x', '/s.js'], 1)).toEqual({ kind: 'refused', option: '--require' });
    expect(scanNodeOptions(['/n', '/s.js', '--require', '/x', '-e'], 1)).toEqual({ kind: 'script', index: 1 });
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', SCRIPT, '--require', '-e'] }), seam({ argv: ['/usr/bin/node', SCRIPT, '--require', '-e'] }))).toEqual(
      PASS,
    );
  });

  it('`--` ends the options: the next element is the script, even one starting with -; nothing after it is no script', () => {
    expect(scanNodeOptions(['/n', '--', '/s.js'], 1)).toEqual({ kind: 'script', index: 2 });
    expect(scanNodeOptions(['/n', '--no-warnings', '--', '-weird'], 1)).toEqual({ kind: 'script', index: 3 });
    expect(scanNodeOptions(['/n', '--'], 1)).toEqual({ kind: 'none' });
    expect(scanNodeOptions(['/n', '--no-warnings'], 1)).toEqual({ kind: 'none' });
    expect(scanNodeOptions(['/n'], 1)).toEqual({ kind: 'none' });
    expect(scanNodeOptions(['/s.js'])).toEqual({ kind: 'script', index: 0 });
  });

  it('an option shown in a detail is cut after 64 characters and escaped', () => {
    const long = `--${'a'.repeat(100)}`;
    expect(scanNodeOptions(['/n', long, '/s.js'], 1)).toEqual({ kind: 'refused', option: `${long.slice(0, 64)}…` });
    expect(scanNodeOptions(['/n', `${long}=/x`, '/s.js'], 1)).toEqual({ kind: 'refused', option: `${long.slice(0, 64)}…` });
    const title = `x${'b'.repeat(70)}`;
    expect(scanNodeOptions(['/n', '--title=', title], 1)).toEqual({ kind: 'refused', option: '--title=' });
    expect(scanNodeOptions(['/n', '--stack-size', title], 1)).toEqual({ kind: 'refused', option: '--stack-size …' });
    const { input, io } = withOptions(['-\u202eect=1']);
    expect(launcherCheck(input, io).detail).toBe("Node option -\\u{202e}… isn't on the allow-list");
  });

  it('21A-fix20: a refused option\'s value is never shown, in any spelling; the name is, and an allowed option before it isn\'t named', () => {
    const cases: ReadonlyArray<readonly [readonly string[], string]> = [
      [['--api-key=SECRET'], '--api-key=…'],
      [['--api-key=a=SECRET'], '--api-key=…'],
      [['--api-key', 'SECRET'], '--api-key'],
      [['--title', '-SECRET'], '--title'],
      [['--title=SECRET', '--api-key=SECRET'], '--api-key=…'],
      [['--stack-size=SECRET'], '--stack-size=…'],
      [['--stack-size', 'SECRET'], '--stack-size …'],
      [['--stack-size', `SECRET${'x'.repeat(300)}`], '--stack-size …'],
      [['--no-warnings=SECRET'], '--no-warnings=…'],
      [['--=SECRET'], '--=…'],
      // The name ends at the first character that isn't an ASCII letter, a digit, `-` or `_`.
      [['--token:SECRET'], '--token…'],
      [['--token SECRET'], '--token…'],
      [['--token:a=SECRET'], '--token…'],
      [['--api_key2/SECRET'], '--api_key2…'],
      [['--tok\u00e9n=SECRET'], '--tok…'],
      [['--title:SECRET', 'SECRET'], '--title…'],
      [['-pSECRET'], '-p…'],
      [['-p=SECRET'], '-p…'],
      [['-p', 'SECRET'], '-p'],
      [['-=SECRET'], '-=…'],
      // A character outside the BMP counts as one letter, never half of it.
      [['-\u{1f511}SECRET'], '-\u{1f511}…'],
    ];
    for (const [options, named] of cases) {
      const { input, io } = withOptions(options);
      expect(launcherCheck(input, io), options.join(' ')).toEqual(fail(`Node option ${named} isn't on the allow-list`));
      expect(enforceFailText(runEnforceCheck(input, { ...HEALTHY_IO, ...io }))).not.toContain('SECRET');
    }
  });

  it('a value option with no value, or an empty one, is refused (a config element is never empty, so the scanner alone)', () => {
    expect(scanNodeOptions(['/n', '--title'], 1)).toEqual({ kind: 'refused', option: '--title' });
    expect(scanNodeOptions(['/n', '--title', ''], 1)).toEqual({ kind: 'refused', option: '--title ' });
    expect(scanNodeOptions(['/n', '--disable-warning', '--', '/s.js'], 1)).toEqual({ kind: 'refused', option: '--disable-warning' });
    // `--title` followed by the script takes it as the title: no script is left.
    expect(scanNodeOptions(['/n', '--title', '/s.js'], 1)).toEqual({ kind: 'none' });
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', '--title', SCRIPT] }), seam({ execArgv: ['--title', SCRIPT], argv: ['/usr/bin/node'] }))).toEqual(
      fail("the script isn't an absolute path of a regular file"),
    );
  });

  it(
    'every listed option is one this Node accepts, in its = spelling and as listed (the 22.13 floor runs this in CI); a bad option is refused by Node',
    () => {
      const run = (args: readonly string[]) =>
        spawnSync(process.execPath, [...args, '-e', 'process.stdout.write("ok")'], { encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH ?? '' } });
      for (const options of ALLOWED.filter((one) => one.length === 1 || !['--max-old-space-size', '--max-semi-space-size', '--stack-size'].includes(one[0]!))) {
        const result = run(options);
        expect({ options, status: result.status, stdout: result.stdout }).toEqual({ options, status: 0, stdout: 'ok' });
      }
      // Node's own reader refuses the V8 options' space spelling: a command written that way never starts.
      for (const option of ['--max-old-space-size', '--max-semi-space-size', '--stack-size']) {
        expect(run([option, '64']).status, option).not.toBe(0);
      }
      const bogus = run(['--mcpack-no-such-option']);
      expect(bogus.status).toBe(9);
      expect(bogus.stderr).toMatch(/bad option/);
    },
    SPAWN_TIMEOUT,
  );
});

describe('GW-E3: --disable-sigusr1 is allowed only where Node has it', () => {
  const ARGS = ['/usr/bin/node', '--disable-sigusr1', SCRIPT];

  it('by version, as Node\'s CLI reference lists it, and as this Node\'s own list says', () => {
    for (const version of ['22.14.0', '22.23.3', '23.7.0', '23.11.1', '24.0.0', '26.1.0']) expect(knowsDisableSigusr1(version), version).toBe(true);
    for (const version of ['20.18.0', '22.13.0', '22.13.1', '23.0.0', '23.6.1']) expect(knowsDisableSigusr1(version), version).toBe(false);
    expect(knowsDisableSigusr1(process.versions.node)).toBe(process.allowedNodeEnvironmentFlags.has('--disable-sigusr1'));
  });

  it('on Node 22.13.0 it is refused, with a text that says why', () => {
    const scan = scanNodeOptions(ARGS, 1, '22.13.0');
    expect(scan).toEqual({ kind: 'refused', option: '--disable-sigusr1', why: "Node 22.13.0 doesn't have it (it is in Node 22.14.0, 23.7.0 and later)" });
    expect(LAUNCHER_DETAIL.option('--disable-sigusr1', scan.kind === 'refused' ? scan.why : undefined)).toBe(
      "Node option --disable-sigusr1 isn't on the allow-list: Node 22.13.0 doesn't have it (it is in Node 22.14.0, 23.7.0 and later)",
    );
    expect(UPSTREAM_DETAIL.option('files', '--disable-sigusr1', 'why')).toBe('upstream "files": Node option --disable-sigusr1 isn\'t on the allow-list: why');
  });

  it('where Node has it the gate\'s own command line passes; with a value it is never taken', () => {
    expect(scanNodeOptions(ARGS, 1, '22.14.0')).toEqual({ kind: 'script', index: 2 });
    const { input, io } = withOptions(['--disable-sigusr1']);
    expect(launcherCheck(input, io).status).toBe(knowsDisableSigusr1(process.versions.node) ? 'pass' : 'fail');
    expect(scanNodeOptions(['/n', '--disable-sigusr1=true', SCRIPT], 1, '24.0.0')).toMatchObject({ kind: 'refused', option: '--disable-sigusr1=…' });
  });
});

// ─── The launch-sensitive names ─────────────────────────────────────────────────

describe('EN: the launch-sensitive names and their exemptions (§1.2)', () => {
  it('the list and the prefixes as documented, one source for the sudo reader and the checks', () => {
    expect(LAUNCH_SENSITIVE_NAMES).toEqual([
      'PATH',
      'HOME',
      'TMPDIR',
      'ENV',
      'BASH_ENV',
      'IFS',
      'CDPATH',
      'SHELLOPTS',
      'BASHOPTS',
      'PS4',
      'GCONV_PATH',
      'LOCPATH',
      'NLSPATH',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
      'OPENSSL_CONF',
      'OPENSSL_MODULES',
    ]);
    expect(LAUNCH_SENSITIVE_PREFIXES).toEqual(['NODE_', 'LD_', 'DYLD_', 'npm_', 'BASH_FUNC_']);
    expect(SUDO_NAMES).toBe(LAUNCH_SENSITIVE_NAMES);
    expect(SUDO_PREFIXES).toBe(LAUNCH_SENSITIVE_PREFIXES);
    expect(Object.isFrozen(LAUNCH_SENSITIVE_EXEMPTIONS)).toBe(true);
    expect(LAUNCH_SENSITIVE_EXEMPTIONS).toEqual({ launcherEnv: ['PATH', 'HOME'], upstreamEnv: ['HOME'], secretFiles: [] });
    for (const list of Object.values(LAUNCH_SENSITIVE_EXEMPTIONS)) expect(Object.isFrozen(list)).toBe(true);
  });

  it('each name and each prefix is sensitive everywhere but where it is exempt; a name off the list never is', () => {
    for (const name of [...LAUNCH_SENSITIVE_NAMES, ...LAUNCH_SENSITIVE_PREFIXES.map((prefix) => `${prefix}X`)]) {
      expect(launchSensitive(name), name).toBe(true);
      expect(launchSensitive(name, 'secretFiles'), name).toBe(true);
      expect(launchSensitive(name, 'launcherEnv'), name).toBe(name !== 'PATH' && name !== 'HOME');
      expect(launchSensitive(name, 'upstreamEnv'), name).toBe(name !== 'HOME');
    }
    for (const name of ['NPM_CONFIG_PREFIX', 'Npm_config_x', 'npm_x', 'NPM_', 'nPm_Config_Cache']) {
      expect(launchSensitive(name), name).toBe(true);
      expect(launchSensitive(name, 'upstreamEnv'), name).toBe(true);
      expect(launchSensitive(name, 'secretFiles'), name).toBe(true);
    }
    for (const name of ['UPSTREAM_TOKEN', 'path', 'Home', 'node_options', 'NPMX', 'NPM', 'XNPM_CONFIG', 'XNODE_', 'BASH_FUNCS']) {
      for (const place of [undefined, 'launcherEnv', 'upstreamEnv', 'secretFiles'] as const) expect(launchSensitive(name, place), name).toBe(false);
    }
  });
});

// ─── The `launcher` check ───────────────────────────────────────────────────────

describe('EN: the launcher check (§1.2, §1.4 row `launcher`, §1.6)', () => {
  it('§1.3\'s configuration passes as the reference launcher starts it, through the registry too', () => {
    expect(launcherCheck(inputWith(), seam())).toEqual(PASS);
    const results = runEnforceCheck({ enforce: readEnforceConfig(REFERENCE), developerApprover: undefined }, { ...HEALTHY_IO, ...seam() });
    expect(results.find((result) => result.id === 'launcher')).toEqual(PASS);
    expect(CHECK_IDS.indexOf('launcher')).toBe(6);
  });

  it('config.enforce not given fails, whatever the process is', () => {
    expect(launcherCheck({ enforce: undefined, developerApprover: undefined }, seam())).toEqual(fail("config.enforce isn't given"));
  });

  it('launcher.env naming a launch-sensitive variable other than PATH and HOME fails, naming it; lacking PATH or HOME fails', () => {
    for (const name of ['NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'npm_config_registry', 'BASH_ENV', 'TMPDIR', 'IFS', 'SSL_CERT_FILE']) {
      const env = { ...REFERENCE.launcher.env, [name]: 'x' };
      const detail = `config.enforce.launcher.env names ${name}, a launch-sensitive variable; only PATH and HOME may be set there`;
      expect(launcherCheck(inputWith({ env }), seam({ env })), name).toEqual(fail(detail));
    }
    const { PATH: _path, ...noPath } = REFERENCE.launcher.env;
    const { HOME: _home, ...noHome } = REFERENCE.launcher.env;
    expect(launcherCheck(inputWith({ env: noPath }), seam({ env: noPath }))).toEqual(fail("config.enforce.launcher.env doesn't set PATH"));
    expect(launcherCheck(inputWith({ env: noHome }), seam({ env: noHome }))).toEqual(fail("config.enforce.launcher.env doesn't set HOME"));
    // Another name, not sensitive, may be set when the process has it too.
    const env = { ...REFERENCE.launcher.env, LANG: 'C.UTF-8' };
    expect(launcherCheck(inputWith({ env }), seam({ env }))).toEqual(PASS);
  });

  it('a different working directory fails, and so does one that can\'t be read', () => {
    expect(launcherCheck(inputWith(), seam({ cwd: '/tmp' }))).toEqual(fail("the working directory isn't config.enforce.launcher.cwd"));
    expect(launcherCheck(inputWith(), seam({ cwd: '/srv/mcpack-gate/' }))).toEqual(fail("the working directory isn't config.enforce.launcher.cwd"));
    expect(launcherCheck(inputWith(), seam({ cwd: undefined }))).toEqual(fail("the working directory isn't config.enforce.launcher.cwd"));
  });

  it('a difference at each element of the command line fails, naming the element (counted from 0)', () => {
    const at = (n: number) => fail(`the command line differs from config.enforce.launcher.command at element ${n}`);
    expect(launcherCheck(inputWith(), seam({ execPath: '/usr/local/bin/node' }))).toEqual(at(0));
    expect(launcherCheck(inputWith(), seam({ argv: ['/usr/bin/node', '/opt/mcpack-gate/other.mjs'] }))).toEqual(at(1));
    // One element more on the process's side, and one fewer.
    expect(launcherCheck(inputWith(), seam({ argv: ['/usr/bin/node', SCRIPT, 'extra'] }))).toEqual(at(2));
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', SCRIPT, 'serve'] }), seam())).toEqual(at(2));
    // argv[0] is never compared: element 0 is process.execPath.
    expect(launcherCheck(inputWith(), seam({ argv: ['node', SCRIPT] }))).toEqual(PASS);
    // An option the launcher didn't fix, ahead of the script.
    expect(launcherCheck(inputWith(), seam({ execArgv: ['--no-warnings'] }))).toEqual(at(1));
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', '--no-warnings', '--no-deprecation', SCRIPT] }), seam({ execArgv: ['--no-warnings'] }))).toEqual(
      at(2),
    );
  });

  it('the environment: an extra name, a missing one, a differing value each fail with counts and never a name or value', () => {
    const env = REFERENCE.launcher.env;
    expect(launcherCheck(inputWith(), seam({ env: { ...env, FOO: 'secret-foo' } }))).toEqual(
      fail("the environment has 1 name config.enforce.launcher.env doesn't list"),
    );
    expect(launcherCheck(inputWith(), seam({ env: { ...env, FOO: 'a', BAR: 'b' } }))).toEqual(
      fail("the environment has 2 names config.enforce.launcher.env doesn't list"),
    );
    expect(launcherCheck(inputWith(), seam({ env: { PATH: env.PATH! } }))).toEqual(fail('the environment lacks 1 name config.enforce.launcher.env lists'));
    expect(launcherCheck(inputWith(), seam({ env: {} }))).toEqual(fail('the environment lacks 2 names config.enforce.launcher.env lists'));
    expect(launcherCheck(inputWith(), seam({ env: { ...env, HOME: '/home/agent-secret' } }))).toEqual(fail('the environment has 1 value that differs'));
    expect(launcherCheck(inputWith(), seam({ env: { PATH: '/tmp/agent:/usr/bin:/bin', HOME: '/home/agent-secret' } }))).toEqual(
      fail('the environment has 2 values that differ'),
    );
    // An extra name is reported before a missing one; an empty value is a value.
    expect(launcherCheck(inputWith(), seam({ env: { PATH: env.PATH!, X: '' } }))).toEqual(fail("the environment has 1 name config.enforce.launcher.env doesn't list"));
    expect(launcherCheck(inputWith(), seam({ env: { ...env, HOME: '' } }))).toEqual(fail('the environment has 1 value that differs'));
    // A name like an Object.prototype member is a name like any other.
    const odd = Object.assign(Object.create(null) as Record<string, string>, env, { ['__proto__']: 'x', constructor: 'y' });
    expect(launcherCheck(inputWith(), seam({ env: odd }))).toEqual(fail("the environment has 2 names config.enforce.launcher.env doesn't list"));
  });

  it('T-J6: an option or a variable outside the launcher\'s set is refused with the check named', () => {
    const enforce = readEnforceConfig(REFERENCE);
    const cases: Array<[EnforceCheckInput, EnforceIo, string]> = [
      // The agent adds --require at launch: the line no longer matches.
      [{ enforce, developerApprover: undefined }, seam({ execArgv: ['--require', '/tmp/agent.cjs'] }), 'launcher (the command line differs from config.enforce.launcher.command at element 1)'],
      // The configuration itself lists it: the allow-list refuses it.
      [
        inputWith({ command: ['/usr/bin/node', '--require', '/tmp/agent.cjs', SCRIPT] }),
        seam({ execArgv: ['--require', '/tmp/agent.cjs'] }),
        "launcher (Node option --require isn't on the allow-list)",
      ],
      // NODE_OPTIONS set by the agent: an extra name.
      [{ enforce, developerApprover: undefined }, seam({ env: { ...REFERENCE.launcher.env, NODE_OPTIONS: '--require=/tmp/agent.cjs' } }), "launcher (the environment has 1 name config.enforce.launcher.env doesn't list)"],
    ];
    for (const [input, io, text] of cases) {
      const message = enforceFailText(runEnforceCheck(input, { ...HEALTHY_IO, ...io }));
      expect(message).toContain(text);
      expect(message).not.toContain('/tmp/agent.cjs');
    }
  });

  it('the script: relative, not a regular file, missing (-e, the REPL), or not where Node put argv[1] fails', () => {
    const script = fail("the script isn't an absolute path of a regular file");
    // A relative script element, matched by the process.
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', 'gate.mjs'] }), seam({ argv: ['/usr/bin/node', 'gate.mjs'] }))).toEqual(script);
    // argv[1] is not a regular file (a directory, a link, missing).
    expect(launcherCheck(inputWith(), seam({}, () => false))).toEqual(script);
    // The REPL: no script at all; after `--` with nothing behind it.
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node'] }), seam({ argv: ['/usr/bin/node'] }))).toEqual(script);
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', '--'] }), seam({ argv: ['/usr/bin/node'], execArgv: ['--'] }))).toEqual(script);
    // -e: refused as an option before the script is judged.
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', '-e', '1'] }), seam({ argv: ['/usr/bin/node'], execArgv: ['-e', '1'] }))).toEqual(
      fail("Node option -e isn't on the allow-list"),
    );
    // A line equal to the command where Node's own split differs from the allow-list's: the script isn't argv[1].
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', '--title', 'gate', SCRIPT] }), seam({ execArgv: ['--title'], argv: ['/usr/bin/node', 'gate', SCRIPT] }))).toEqual(
      script,
    );
    // The scriptIsFile read gets exactly the script.
    const asked: string[] = [];
    launcherCheck(inputWith(), seam({}, (path) => (asked.push(path), true)));
    expect(asked).toEqual([SCRIPT]);
  });

  it('`--` in the command can never match Node\'s report (Node keeps it out of execArgv): it fails at that element', () => {
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', '--', SCRIPT] }), seam())).toEqual(
      fail('the command line differs from config.enforce.launcher.command at element 1'),
    );
  });

  it('the order of the findings is §1.6\'s: names, working directory, command line, option, environment, script', () => {
    const broken = seam({ cwd: '/tmp', execPath: '/x', env: {} }, () => false);
    const nodeOptions = { ...REFERENCE.launcher.env, NODE_OPTIONS: '' };
    expect(launcherCheck(inputWith({ env: nodeOptions }), broken).detail).toMatch(/names NODE_OPTIONS/);
    expect(launcherCheck(inputWith(), broken).detail).toMatch(/working directory/);
    expect(launcherCheck(inputWith(), seam({ execPath: '/x', env: {} }, () => false)).detail).toMatch(/element 0/);
    expect(launcherCheck(inputWith({ command: ['/usr/bin/node', '-i'] }), seam({ execArgv: ['-i'], argv: ['/usr/bin/node'], env: {} }, () => false)).detail).toMatch(
      /Node option -i/,
    );
    expect(launcherCheck(inputWith(), seam({ env: {} }, () => false)).detail).toMatch(/lacks 2 names/);
  });

  it('the healthy seam of the tests passes the tests\' launcher; without the seam\'s launch, this process is judged (and wasn\'t started so)', () => {
    const input = { enforce: readEnforceConfig(enforceFixture()), developerApprover: undefined };
    expect(launcherCheck(input, HEALTHY_IO)).toEqual(PASS);
    expect(launcherCheck(input, {}).status).toBe('fail');
  });
});

describe('the process\'s own launch facts (the system reads)', () => {
  it('systemLaunch copies the working directory, the command line and the whole environment', () => {
    const facts = systemLaunch();
    expect(facts.cwd).toBe(process.cwd());
    expect(facts.execPath).toBe(process.execPath);
    expect(facts.execArgv).toEqual(process.execArgv);
    expect(facts.argv).toEqual(process.argv);
    expect({ ...facts.env }).toEqual({ ...process.env });
    expect(Object.getPrototypeOf(facts.env)).toBeNull();
    // Copies: changing them changes nothing of the process.
    expect(facts.execArgv).not.toBe(process.execArgv);
  });

  it('a working directory that can\'t be read is undefined', () => {
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    });
    expect(systemLaunch().cwd).toBeUndefined();
  });

  it('systemScriptIsFile: a regular file is one; a directory, a link to a file and a missing path are not', () => {
    const dir = tempDir('mcpack-launcher-');
    const file = join(dir, 'gate.mjs');
    writeFileSync(file, '');
    symlinkSync(file, join(dir, 'link.mjs'));
    expect(systemScriptIsFile(file)).toBe(true);
    expect(systemScriptIsFile(dir)).toBe(false);
    expect(systemScriptIsFile(join(dir, 'link.mjs'))).toBe(false);
    expect(systemScriptIsFile(join(dir, 'missing.mjs'))).toBe(false);
  });
});

// ─── LA: the reference launcher, run as written ─────────────────────────────────

/** The draft's §1.3 block, between its ```sh fence and the closing one. */
function draftLauncher(): string {
  const text = readFileSync(DRAFT, 'utf8');
  const start = text.indexOf('**The reference launcher** [DOCUMENTED]');
  expect(start).toBeGreaterThan(0);
  const open = text.indexOf('```sh\n', start) + '```sh\n'.length;
  return text.slice(open, text.indexOf('```\n', open));
}

/** dash and bash where installed, each once (`/bin` may be a link to `/usr/bin`). */
const SHELLS = [
  ...new Map(
    ['/usr/bin/dash', '/bin/dash', '/usr/bin/bash', '/bin/bash'].filter((shell) => existsSync(shell)).map((shell) => [realpathSync(shell), shell] as const),
  ).values(),
];
const POSIX = process.platform !== 'win32';

describe('LA: the reference launcher (§1.3)', () => {
  it('the fixture is the draft\'s text, byte for byte, and executable', () => {
    expect(readFileSync(FIXTURE, 'utf8')).toBe(draftLauncher());
    if (POSIX) expect(statSync(FIXTURE).mode & 0o111).toBe(0o111);
  });

  it.skipIf(!POSIX || SHELLS.length === 0).each(SHELLS)(
    'LA (%s): the launcher of the enforce page leaves no core dumps, to the gate and to the servers the gate starts',
    (shell) => {
      const page = /### The launcher[\s\S]*?```sh\n(#!\/bin\/sh[\s\S]*?)```/.exec(readFileSync(join(ROOT, 'docs/enforce-mode.md'), 'utf8'))![1]!;
      const dir = realpathSync(tempDir('mcpack-la-core-'));
      const probe = join(dir, 'gate.mjs');
      // The gate's own limit, then that of a server it starts, and of that server's child.
      writeFileSync(
        probe,
        "import { execFileSync } from 'node:child_process';\n" +
          "const own = execFileSync('/bin/sh', ['-c', 'ulimit -c'], { encoding: 'utf8' }).trim();\n" +
          "const server = execFileSync(process.execPath, ['-e', \"process.stdout.write(require('node:child_process').execFileSync('/bin/sh', ['-c', 'ulimit -c']))\"], { encoding: 'utf8' }).trim();\n" +
          'process.stdout.write(JSON.stringify([own, server]));\n',
      );
      const run = (text: string): string[] => {
        const script = join(dir, 'launcher');
        writeFileSync(
          script,
          text
            .replace('#!/bin/sh\n', `#!${shell}\n`)
            .replace(' /bin/sh -c ', ` ${shell} -c `)
            .replaceAll('/srv/mcpack-gate', dir)
            .replace('/opt/mcpack-node/bin/node --disable-sigusr1', process.execPath)
            .replace('/opt/mcpack-gate/gate.mjs', probe),
        );
        chmodSync(script, 0o755);
        // A caller that allows core dumps: the soft limit raised as far as it goes.
        const result = spawnSync(shell, ['-c', 'ulimit -S -c "$(ulimit -H -c)"; exec "$0"', script], { encoding: 'utf8', timeout: 60_000 });
        expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
        return JSON.parse(result.stdout) as string[];
      };
      expect(run(page)).toEqual(['0', '0']);
      // The control: without the line the caller's limit reaches both, unless this machine allows no dump at all.
      const hard = spawnSync(shell, ['-c', 'ulimit -H -c'], { encoding: 'utf8' }).stdout.trim();
      expect(page).toContain('\nulimit -c 0\n');
      if (hard !== '0') expect(run(page.replace('\nulimit -c 0\n', '\n'))).not.toContain('0');
    },
    120_000,
  );

  /**
   * The fixture with only its paths moved to this machine: the fixed home, Node, the script, and the shell running it
   * (its `#!/bin/sh` and its inner `/bin/sh -c`). `env -i`, the `env -u` list and every other byte are the fixture's.
   */
  function localCopy(shell: string): { readonly script: string; readonly home: string; readonly probe: string; readonly marker: string } {
    const dir = realpathSync(tempDir('mcpack-la-'));
    const home = join(dir, 'home');
    mkdirSync(home);
    const probe = join(dir, 'gate.mjs');
    writeFileSync(
      probe,
      'process.stdout.write(JSON.stringify({ env: process.env, cwd: process.cwd(), argv: process.argv, execArgv: process.execArgv }));\n',
    );
    const replaced = (text: string, from: string, to: string, count: number): string => {
      expect(text.split(from).length - 1, from).toBe(count);
      return text.split(from).join(to);
    };
    let text = readFileSync(FIXTURE, 'utf8');
    text = replaced(text, '#!/bin/sh\n', `#!${shell}\n`, 1);
    text = replaced(text, ' /bin/sh -c ', ` ${shell} -c `, 1);
    text = replaced(text, '/srv/mcpack-gate', home, 2);
    text = replaced(text, '/usr/bin/node', process.execPath, 1);
    text = replaced(text, '/opt/mcpack-gate/gate.mjs', probe, 1);
    const script = join(dir, 'mcpack-gate-launcher');
    writeFileSync(script, text);
    chmodSync(script, 0o755);
    return { script, home, probe, marker: join(dir, 'injected') };
  }

  it.skipIf(!POSIX || SHELLS.length === 0).each(SHELLS)(
    'LA (%s): from another directory, with FOO, NODE_OPTIONS, BASH_ENV and IFS set, Node gets exactly HOME and PATH, the fixed directory, and no option',
    (shell) => {
      const copy = localCopy(shell);
      const elsewhere = tempDir('mcpack-la-cwd-');
      const preload = join(elsewhere, 'preload.cjs');
      writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(copy.marker)}, 'node');\n`);
      const bashEnv = join(elsewhere, 'bash-env.sh');
      writeFileSync(bashEnv, 'export INJECTED=bash_env\n');
      const result = spawnSync(shell, [copy.script], {
        cwd: elsewhere,
        encoding: 'utf8',
        timeout: 20_000,
        env: { FOO: 'bar', NODE_OPTIONS: `--require=${preload}`, BASH_ENV: bashEnv, ENV: bashEnv, IFS: 'x', PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
      const seen = JSON.parse(result.stdout) as { env: Record<string, string>; cwd: string; argv: string[]; execArgv: string[] };
      expect(seen.env).toEqual(childEnv({ HOME: copy.home, PATH: '/usr/bin:/bin' }));
      expect(seen.cwd).toBe(copy.home);
      expect(seen.execArgv).toEqual([]);
      expect(seen.argv.slice(1)).toEqual([copy.probe]);
      expect(existsSync(copy.marker)).toBe(false);
      // And the check passes on that launch, with the copy's paths as the configuration.
      // This test judges the launcher script: the check is given the environment without what the system added itself.
      const launched = Object.fromEntries(Object.entries(seen.env).filter(([name]) => !OS_ADDED.includes(name)));
      const facts: LaunchFacts = { cwd: seen.cwd, execPath: process.execPath, execArgv: seen.execArgv, argv: [process.execPath, ...seen.argv.slice(1)], env: launched };
      const input = {
        enforce: readEnforceConfig({ ...REFERENCE, launcher: { ...REFERENCE.launcher, cwd: copy.home, command: [process.execPath, copy.probe], env: { PATH: '/usr/bin:/bin', HOME: copy.home } } }),
        developerApprover: undefined,
      };
      expect(launcherCheck(input, { launch: () => facts })).toEqual(PASS);
    },
    SPAWN_TIMEOUT,
  );

  it.skipIf(!POSIX || SHELLS.length === 0).each(SHELLS)(
    'LA (%s): a call with an argument exits 64 and runs nothing',
    (shell) => {
      const copy = localCopy(shell);
      for (const args of [['x'], [''], ['-c', 'true']]) {
        const result = spawnSync(shell, [copy.script, ...args], { encoding: 'utf8', timeout: 20_000, env: { PATH: '/usr/bin:/bin' } });
        expect({ args, status: result.status, stdout: result.stdout }).toEqual({ args, status: 64, stdout: '' });
      }
    },
    SPAWN_TIMEOUT,
  );

  it.skipIf(!POSIX || !existsSync('/bin/sh'))(
    'LA: the fixture itself, unmodified, exits 64 with an argument before it reads anything',
    () => {
      const result = spawnSync('/bin/sh', [FIXTURE, 'x'], { encoding: 'utf8', timeout: 20_000, env: {} });
      expect(result.status).toBe(64);
      expect(result.stdout).toBe('');
    },
    SPAWN_TIMEOUT,
  );
});
