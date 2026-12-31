/**
 * The board's live run (plan 21A-28): the capture script, the gate it reads, and the runbook.
 *
 * - `test/harness/enforce-live-capture.sh assemble` is driven with fixtures: a good run on each machine passes, each
 *   defect fails exactly its own check, only known line shapes are copied, and anything shaped like a key or a token
 *   (built here at run time, never written as a literal) refuses the capture and writes nothing.
 * - `run` is driven once with a stand-in `sudo`, launcher and `mcpack`, to test its glue: the commands and flags it
 *   issues, the files it leaves for `assemble`, and its refusals. No account, no root, no real gate.
 * - `docs/enforce-live-run.md` is checked as the runbook: no placeholder, every variable defined, the launcher it
 *   writes is the reference launcher, each block parses, the two legs agree, and its cleanup names what it made.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const SCRIPT = join(root, 'test/harness/enforce-live-capture.sh');
const GATE = join(root, 'test/harness/enforce-live/gate.mjs');
const RUNBOOK = readFileSync(join(root, 'docs/enforce-live-run.md'), 'utf8');
const ENFORCE_PAGE = readFileSync(join(root, 'docs/enforce-mode.md'), 'utf8');
const T = 30_000;

let scratch = '';
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'enforce-live-capture-'));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

let counter = 0;
const fresh = (name: string): string => {
  const dir = join(scratch, `${name}-${String(counter++)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

type Platform = 'wsl' | 'macos' | 'linux';
type Raw = Record<string, string>;

const MANIFEST_HASH = `sha384:${randomBytes(48).toString('hex')}`;
const IDS = 'root pass; privileges pass; ancestor_user pass; owner pass (12 paths); mode pass; secrets declared; launcher pass; upstream pass; sudo unreadable (config.enforce.declaration covers it)';

function goodFiles(platform: Platform): Raw {
  const mac = platform === 'macos';
  const home = mac ? '/private/var/mcpack-gate' : '/srv/mcpack-gate';
  const wslWord = platform === 'wsl' ? 'wsl declared' : 'wsl pass';
  const checkWsl = platform === 'wsl' ? "wsl fail (this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true)" : 'wsl pass';
  const checkLast =
    platform === 'wsl'
      ? 'enforce check: failed: wsl.'
      : "enforce check: none of the 7 checks it ran failed; this is a dry run of 7 of 12 checks, not a verification of the deployment.";
  const wheel = mac ? 'wheel' : 'root';
  return {
    'facts.txt': [
      `platform: ${platform}`,
      'captured: 2026-12-16T12:00:00Z',
      'commit: 0123456789ab',
      `kernel: ${mac ? 'Darwin 24.1.0 arm64' : 'Linux 6.6.87.2-microsoft-standard-WSL2 x86_64'}`,
      `os: ${mac ? 'macOS 15.1 (24B83)' : 'Ubuntu 24.04.4 LTS'}`,
      'node: v22.23.3 linux-x64',
      'mcpack: 1.1.1',
      'sudo: Sudo version 1.9.15p5',
      'gate_user: uid=998(mcpack-gate) gid=998(mcpack-gate) groups=998(mcpack-gate)',
      'agent_user: uid=999(mcpack-agent) gid=999(mcpack-agent) groups=999(mcpack-agent)',
      'gate_name: mcpack-gate',
      `gate_home: ${home}`,
      `private: ${home}/private`,
      '',
    ].join('\n'),
    'layout.txt': [
      `drwxr-xr-x${mac ? '@' : ''}  3 root  ${wheel}  4096 Dec 16 12:00 ${home}`,
      `drwx------  4 mcpack-gate  mcpack-gate  4096 Dec 16 12:00 ${home}/private`,
      `-rw-------  1 mcpack-gate  mcpack-gate  400 Dec 16 12:00 ${home}/private/keys.json`,
      '',
    ].join('\n'),
    'check.txt': [
      'root pass',
      'privileges pass',
      "ancestor_user not run here: it judges the gate's own process, which doesn't exist yet",
      'owner pass',
      'mode pass',
      'secrets declared: MCPack sees only that the system reports a memory file system',
      "launcher not run here: it judges the gate's own process, which doesn't exist yet",
      "upstream not run here: it judges the configuration's proxy upstreams, which this command isn't given",
      "sudo unreadable: /etc/sudoers can't be read",
      checkWsl,
      "developer_approver not run here: it judges the gate's configuration, which this command isn't given",
      "declaration not run here: it judges config.enforce.declaration, which this command isn't given",
      checkLast,
      '',
    ].join('\n'),
    'check.exit': platform === 'wsl' ? '1\n' : '0\n',
    'start.err': [
      'su-gate: environment names HOME,PATH',
      '(node:1234) ExperimentalWarning: SQLite is an experimental feature and might change at any time',
      '(Use `node --trace-warnings ...` to show where the warning was created)',
      `MCPack: enforce mode: the separate-OS-user check passed: ${IDS}; ${wslWord}; developer_approver pass; declaration pass. Tamper alarm: local (not off-machine).`,
      'su-gate: ready pid 4242',
      'su-gate: metrics().copy {"writer":1,"generation":1,"startedAt":1797449171578,"mode":"enforce","enforcement":{"checked":true,"failed":[]}}',
      'su-gate: stopped (stdin ended): handle.destroy() finished in 6 ms',
      'su-gate: exit 0',
      '',
    ].join('\n'),
    'start.out': '{"result":{"tools":[{"name":"search_tools"},{"name":"declare_intent"},{"name":"call_tool"}]},"jsonrpc":"2.0","id":2}\n',
    'start.exit': '0\n',
    'refusal.err': [
      'su-gate: environment names HOME,PATH',
      "su-gate: didn't start: MCPack: config.enforce is given, but the separate-OS-user check failed: ancestor_user (process 4300 (\"sh\"), an ancestor, runs as the gate's user 998; start the gate through the launcher, which must exec Node). MCPack doesn't fall back to watch mode: fix these, or remove config.enforce to run in watch mode. See docs/enforce-mode.md.",
      'su-gate: exit 1',
      '',
    ].join('\n'),
    'refusal.exit': '1\n',
    'verify.txt': [
      'journal: 22 records in 10 batches, seq 1–22, evidence 1–11; setting sha384 c1/p1 since seq 1',
      'writer: writer 1, generation 1, mode enforce, failed none',
      'damage: none',
      `checkpoints: 1 checkpoint in ${home}/private/journal/evidence/checkpoints.jsonl, seq 1; the journal matches every one`,
      '',
    ].join('\n'),
    'verify.exit': '0\n',
  };
}

interface Outcome {
  status: number | null;
  stdout: string;
  stderr: string;
  out: string;
  capture: string | null;
  tmp: string;
}

function run(args: readonly string[], env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string; tmp: string } {
  const tmp = fresh('tmp');
  const result = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: T, env: { ...process.env, TMPDIR: tmp, ...env } });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, tmp };
}

function assemble(raw: Raw, platform: Platform = 'macos'): Outcome {
  const dir = fresh('raw');
  for (const [name, text] of Object.entries(raw)) writeFileSync(join(dir, name), text);
  const out = join(fresh('out'), 'capture');
  const result = run(['assemble', '--raw', dir, '--out', out, '--platform', platform]);
  const file = join(out, 'capture.txt');
  return { ...result, out, capture: existsSync(file) ? readFileSync(file, 'utf8') : null };
}

const failed = (outcome: Outcome): string[] => [...outcome.stdout.matchAll(/^FAIL {2}(\S+):/gm)].map((match) => match[1]!);
const passed = (outcome: Outcome): string[] => [...outcome.stdout.matchAll(/^PASS {2}(\S+):/gm)].map((match) => match[1]!);

describe('enforce-live-capture.sh assemble: a good run', () => {
  it('passes on macOS and writes one file, in a new directory of mode 0700', { timeout: T }, () => {
    const outcome = assemble(goodFiles('macos'), 'macos');
    expect(outcome.status, outcome.stderr + outcome.stdout).toBe(0);
    expect(failed(outcome)).toEqual([]);
    expect(passed(outcome)).toEqual(
      expect.arrayContaining(['layout.home', 'layout.private', 'check.root', 'check.privileges', 'check.owner', 'check.mode', 'check.secrets', 'check.sudo', 'check.wsl', 'check.failed', 'start.line', 'start.metrics', 'start.environment', 'start.serving', 'start.stop', 'refusal', 'journal.writers', 'journal.damage', 'journal.evidence']),
    );
    expect(outcome.stdout).toMatch(/^RESULT: PASS \(\d+ checks\)$/m);
    expect(readdirSync(outcome.out)).toEqual(['capture.txt']);
    expect(statSync(outcome.out).mode & 0o777).toBe(0o700);
    expect(statSync(join(outcome.out, 'capture.txt')).mode & 0o777).toBe(0o600);
    const text = outcome.capture!;
    expect(text).toContain('RESULT: PASS');
    expect(text).toContain('metrics().copy {"writer":1,"generation":1,"startedAt":1797449171578,"mode":"enforce","enforcement":{"checked":true,"failed":[]}}');
    expect(text).toContain('== Versions and OS ==');
    expect(text).toContain('os: macOS 15.1 (24B83)');
    expect(text).toContain('writer: writer 1, generation 1, mode enforce, failed none');
    expect(text).toContain('ancestor_user (process 4300');
    // The SQLite warning isn't a line of a known shape: counted, not copied.
    expect(text).not.toContain('ExperimentalWarning');
    expect(text).toMatch(/not copied: 2\)/);
    expect(readdirSync(outcome.tmp)).toEqual([]);
  });

  it('passes on WSL with wsl declared, the check failing only wsl by design, and records the Windows-side answer', { timeout: T }, () => {
    const note = ['wsl.exe -u mcpack-gate, started from the Windows side:', 'uid=998(mcpack-gate) gid=998(mcpack-gate) groups=998(mcpack-gate)', 'exit 0'].join('\n');
    const outcome = assemble({ ...goodFiles('wsl'), 'note.txt': `${note}\n` }, 'wsl');
    expect(outcome.status, outcome.stdout).toBe(0);
    expect(outcome.stdout).toMatch(/^PASS {2}check\.wsl: fail, as expected on WSL/m);
    expect(outcome.stdout).toMatch(/^NOTE {2}wsl\.interop: YES:/m);
    expect(outcome.capture).toContain('== Notes from the board ==');
    expect(outcome.capture).toContain('uid=998(mcpack-gate)');
  });

  it('says on WSL when the Windows-side answer was not recorded, or was not a yes', { timeout: T }, () => {
    expect(assemble(goodFiles('wsl'), 'wsl').stdout).toMatch(/^NOTE {2}wsl\.interop: not recorded/m);
    const no = assemble({ ...goodFiles('wsl'), 'note.txt': 'wsl.exe -u mcpack-gate, started from the Windows side:\nexit 1\n' }, 'wsl');
    expect(no.status).toBe(0);
    expect(no.stdout).toMatch(/^NOTE {2}wsl\.interop: NO or unclear/m);
  });

  it('judges Linux like macOS (a generic machine)', { timeout: T }, () => {
    expect(assemble(goodFiles('linux'), 'linux').status).toBe(0);
  });
});

describe('enforce-live-capture.sh assemble: each defect fails its own check and no other', () => {
  const START = 'start.err';
  const swap = (file: string, from: string, to: string) => (raw: Raw): Raw => {
    expect(raw[file], `${file} holds ${from}`).toContain(from);
    return { ...raw, [file]: raw[file]!.replace(from, to) };
  };
  const drop = (file: string, prefix: string) => (raw: Raw): Raw => ({
    ...raw,
    [file]: raw[file]!
      .split('\n')
      .filter((line) => !line.startsWith(prefix))
      .join('\n'),
  });
  const cases: [string, string, (raw: Raw) => Raw][] = [
    ['start.metrics', 'the copy is in watch mode', swap(START, '"mode":"enforce"', '"mode":"watch"')],
    ['start.metrics', 'a check failed', swap(START, '"failed":[]', '"failed":["wsl"]')],
    ['start.metrics', 'the metrics line is missing', drop(START, 'su-gate: metrics().copy')],
    ['start.line', 'no enforce pass line', drop(START, 'MCPack: enforce mode:')],
    ['start.line', 'the line says wsl pass where WSL must declare... (macOS must pass)', swap(START, 'wsl pass', 'wsl declared')],
    ['start.environment', 'an extra variable in the gate environment', swap(START, 'HOME,PATH', 'EXTRA,HOME,PATH')],
    ['start.environment', 'no environment line', drop(START, 'su-gate: environment names')],
    ['start.serving', 'no ready line', drop(START, 'su-gate: ready pid')],
    ['start.serving', 'no tool list answer', (raw) => ({ ...raw, 'start.out': '' })],
    ['start.stop', 'a non-zero exit', (raw) => ({ ...raw, 'start.exit': '1\n' })],
    ['refusal', 'refused naming two checks', swap('refusal.err', '). MCPack doesn\'t fall back', "); owner (/srv/mcpack-gate belongs to user 1000). MCPack doesn't fall back")],
    ['refusal', 'refused naming the wrong check', swap('refusal.err', 'ancestor_user (process', 'launcher (process')],
    ['refusal', 'not refused: the start succeeded', (raw) => ({ ...raw, 'refusal.err': 'su-gate: ready pid 9\n' })],
    ['journal.writers', 'a watch writer in the journal', swap('verify.txt', 'mode enforce, failed none', 'mode watch, failed privileges ancestor_user')],
    ['journal.writers', 'no writer line', drop('verify.txt', 'writer: ')],
    ['journal.damage', 'damage reported', swap('verify.txt', 'damage: none', 'damage: a batch fails its hash')],
    ['journal.evidence', 'the checkpoints diverge', swap('verify.txt', 'the journal matches every one', 'the journal diverges from checkpoint 1')],
    ['check.privileges', 'the gate user is in the sudo group', swap('check.txt', 'privileges pass', 'privileges fail (the gate\'s user is in group "sudo")')],
    ['check.secrets', 'the key file is on a disk', swap('check.txt', 'secrets declared', 'secrets fail (the key file /srv/keys.json is on a disk)')],
    ['check.owner', 'a path is another user\'s', swap('check.txt', 'owner pass', 'owner fail (/srv/mcpack-gate belongs to user 1000)')],
    ['check.sudo', 'a grant is more than the launcher', swap('check.txt', "sudo unreadable: /etc/sudoers can't be read", 'sudo fail (/etc/sudoers.d/mcpack-gate:2 lets another user run something other than the launcher)')],
    ['layout.private', 'the private directory is group-readable', swap('layout.txt', 'drwx------', 'drwxr-x---')],
    ['layout.home', "the gate's HOME belongs to the gate user", swap('layout.txt', 'drwxr-xr-x@  3 root  wheel', 'drwxr-xr-x@  3 mcpack-gate  wheel')],
  ];
  it.each(cases)('%s fails when: %s', { timeout: T }, (name, _why, mutate) => {
    const outcome = assemble(mutate(goodFiles('macos')), 'macos');
    expect(failed(outcome), outcome.stdout).toContain(name);
    expect(outcome.status).toBe(1);
    expect(outcome.stdout).toMatch(/^RESULT: FAIL/m);
    // A failing run's file is still written: it is the file to send back.
    expect(outcome.capture).toContain('RESULT: FAIL');
  });

  it('a defect fails only its own check', { timeout: T }, () => {
    const outcome = assemble(swap(START, '"mode":"enforce"', '"mode":"watch"')(goodFiles('macos')), 'macos');
    expect(failed(outcome)).toEqual(['start.metrics']);
  });

  it('on WSL the check must fail wsl, and only wsl', { timeout: T }, () => {
    const raw = goodFiles('wsl');
    expect(failed(assemble(swap('check.txt', 'wsl fail (this is WSL, and config.enforce.declaration.windowsSideTrusted isn\'t true)', 'wsl pass')(raw), 'wsl'))).toEqual(['check.wsl']);
    expect(failed(assemble(swap('check.txt', 'enforce check: failed: wsl.', 'enforce check: failed: privileges, wsl.')(raw), 'wsl'))).toEqual(['check.failed']);
    expect(failed(assemble(swap('start.err', 'wsl declared', 'wsl pass')(raw), 'wsl'))).toEqual(['start.line']);
  });

  it('reads the checks a refusal names even when a detail holds "; " and parentheses', { timeout: T }, () => {
    const outcome = assemble(
      swap('refusal.err', '). MCPack doesn\'t fall back', "); owner (/srv/mcpack-gate belongs to user 1000); wsl (this is WSL; x). MCPack doesn't fall back")(goodFiles('macos')),
      'macos',
    );
    expect(outcome.stdout).toMatch(/^FAIL {2}refusal: .*naming: ancestor_user owner wsl; expected ancestor_user alone/m);
  });
});

describe('enforce-live-capture.sh assemble: what it copies', () => {
  it('copies only lines of known shapes; an environment dump in a raw file is counted, never copied', { timeout: T }, () => {
    const value = randomBytes(24).toString('hex');
    const raw = goodFiles('macos');
    raw['start.err'] += `SOME_VARIABLE=${value}\nsu-gate: ready pid 4243\nTOKEN_LIKE_NAME=${randomBytes(12).toString('base64url')}\n`;
    raw['check.txt'] += `FOO_BAR=${value}\n`;
    raw['verify.txt'] += `an unknown line ${value}\n`;
    const outcome = assemble(raw, 'macos');
    expect(outcome.status, outcome.stdout + outcome.stderr).toBe(0);
    expect(outcome.capture).not.toContain(value);
    expect(outcome.capture).not.toContain('SOME_VARIABLE');
    expect(outcome.capture).toMatch(/not copied: 4\)/);
  });

  it("passes a manifest hash and long paths: they are not secrets", { timeout: T }, () => {
    const raw = goodFiles('macos');
    raw['note.txt'] = `manifest ${MANIFEST_HASH}\n/private/var/mcpack-code/gate/node_modules/@llvs/mcpack/dist/bin/mcpack.js\n/private/var/mcpack-gate/private/journal/evidence/evidence-0000000000000001.jsonl\n`;
    const outcome = assemble(raw, 'macos');
    expect(outcome.status, outcome.stderr).toBe(0);
    expect(outcome.capture).toContain(MANIFEST_HASH);
  });

  it('strips control characters and NUL from the board note and keeps printable text', { timeout: T }, () => {
    const raw = goodFiles('wsl');
    raw['note.txt'] = 'wsl.exe says:\u0000 u\u0000i\u0000d=998(mcpack-gate)\r\nexit 0\r\n';
    const outcome = assemble(raw, 'wsl');
    expect(outcome.capture).toContain('uid=998(mcpack-gate)');
    expect(outcome.capture).not.toMatch(/[\u0000\r]/);
  });
});

describe('enforce-live-capture.sh assemble: the secret scan', () => {
  // Each builds a secret-shaped string at run time (GitHub's push protection rejects literals, even fake ones).
  const mixedBase64 = (): string => {
    for (;;) {
      const candidate = randomBytes(32).toString('base64');
      if (/[a-z]/.test(candidate) && /[A-Z]/.test(candidate) && /[0-9]/.test(candidate)) return candidate;
    }
  };
  const shapes: [string, () => string][] = [
    ['a 32-byte key in base64', mixedBase64],
    ['a 32-byte key in base64url', () => mixedBase64().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')],
    ['a 32-byte key in hex', () => randomBytes(32).toString('hex')],
    ['a bearer token', () => `Bearer ${randomBytes(24).toString('base64url')}`],
    ['an Authorization header', () => `Authorization: ${randomBytes(6).toString('hex')}`],
    ['a PEM header', () => ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')],
  ];
  const places: [string, (raw: Raw, secret: string) => Raw][] = [
    ['a line the gate printed', (raw, secret) => ({ ...raw, 'start.err': raw['start.err']!.replace('su-gate: ready pid 4242', `su-gate: ready pid 4242 ${secret}`) })],
    ['the board note', (raw, secret) => ({ ...raw, 'note.txt': `a pasted line: ${secret}\n` })],
    ['the check report', (raw, secret) => ({ ...raw, 'check.txt': raw['check.txt']!.replace('owner pass', `owner pass ${secret}`) })],
    ['the facts', (raw, secret) => ({ ...raw, 'facts.txt': raw['facts.txt']!.replace('mcpack: 1.1.1', `mcpack: 1.1.1 ${secret}`) })],
  ];
  for (const [shape, make] of shapes) {
    for (const [place, put] of places) {
      it(`refuses ${shape} in ${place}: exit 3, no directory, no file, no leftover, not echoed`, { timeout: T }, () => {
        const secret = make();
        const outcome = assemble(put(goodFiles('macos'), secret), 'macos');
        expect(outcome.status).toBe(3);
        expect(outcome.capture).toBeNull();
        expect(existsSync(outcome.out)).toBe(false);
        expect(readdirSync(outcome.tmp)).toEqual([]);
        expect(outcome.stderr).toMatch(/shaped like a key or a token \(line\(s\): \d+/);
        expect(outcome.stdout + outcome.stderr).not.toContain(secret);
      });
    }
  }
});

describe('enforce-live-capture.sh: usage and refusals', () => {
  it('refuses without a mode, an unknown mode and a missing flag, exit 2', { timeout: T }, () => {
    expect(run([]).status).toBe(2);
    expect(run(['nonsense']).status).toBe(2);
    expect(run(['assemble']).status).toBe(2);
    expect(run(['run']).status).toBe(2);
    expect(run(['run', '--gate-dir', '/x', '--node']).status).toBe(2);
  });

  it('refuses an --out that exists, and a platform it does not know', { timeout: T }, () => {
    const dir = fresh('raw');
    writeFileSync(join(dir, 'facts.txt'), goodFiles('macos')['facts.txt']!);
    const exists = fresh('exists');
    const taken = run(['assemble', '--raw', dir, '--out', exists]);
    expect(taken.status).toBe(2);
    expect(taken.stderr).toContain('exists');
    expect(run(['assemble', '--raw', dir, '--out', join(fresh('o'), 'x'), '--platform', 'beos']).status).toBe(2);
  });

  it('run refuses a gate directory without deployment.json, exit 4 (and root without --allow-root, exit 2)', { timeout: T }, () => {
    const empty = fresh('gate');
    const result = run(['run', '--gate-dir', empty, '--node', process.execPath, '--out', join(fresh('o'), 'x'), '--allow-root', '--platform', 'linux']);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('deployment.json');
    if (process.getuid?.() === 0) {
      expect(run(['run', '--gate-dir', empty, '--node', process.execPath, '--out', join(fresh('o'), 'x')]).status).toBe(2);
    }
  });
});

describe('enforce-live-capture.sh run: the glue, with a stand-in sudo, launcher and mcpack', () => {
  const me = userInfo().username;
  /** Builds a layout the script can read, whose commands are stand-ins. Returns what `run` needs. */
  function layout(): { gateDir: string; bin: string; log: string; out: string; home: string; priv: string; keys: string; launcher: string } {
    const base = fresh('live');
    const home = join(base, 'home');
    const priv = join(home, 'private');
    const gateDir = join(base, 'gate');
    const bin = join(base, 'bin');
    const log = join(base, 'calls.log');
    const mcpackJs = join(gateDir, 'node_modules/@llvs/mcpack/dist/bin/mcpack.js');
    const launcher = join(base, 'mcpack-gate-launcher');
    for (const dir of [home, priv, bin, join(gateDir, 'node_modules/@llvs/mcpack/dist/bin')]) mkdirSync(dir, { recursive: true });
    chmodSync(home, 0o755);
    chmodSync(priv, 0o700);
    const keys = join(base, 'keys');
    mkdirSync(keys, { mode: 0o700 });
    writeFileSync(join(keys, 'keys.json'), '');
    writeFileSync(join(priv, 'manifest.json'), '');
    writeFileSync(join(gateDir, 'gate.mjs'), '');
    writeFileSync(join(gateDir, 'deployment.json'), JSON.stringify({ private: priv, keys, launcher: { wrapper: launcher, cwd: home, command: ['x'], env: {} } }));
    writeFileSync(join(gateDir, 'node_modules/@llvs/mcpack/package.json'), '{\n  "name": "@llvs/mcpack",\n  "version": "9.8.7"\n}\n');
    // mcpack: answers `enforce check` and `journal verify` from canned text, and logs its arguments.
    const good = goodFiles('linux');
    writeFileSync(
      mcpackJs,
      [
        "const { appendFileSync } = require('node:fs');",
        `appendFileSync(${JSON.stringify(log)}, 'mcpack ' + process.argv.slice(2).join(' ') + '\\n');`,
        `const canned = ${JSON.stringify({ check: good['check.txt'], verify: good['verify.txt']!.replace(/\/srv\/mcpack-gate/g, home) })};`,
        "process.stdout.write(process.argv[2] === 'enforce' ? canned.check : canned.verify);",
        '',
      ].join('\n'),
    );
    // sudo: a stand-in that runs what it is given, as this user, and logs how it was called.
    writeFileSync(
      join(bin, 'sudo'),
      [
        '#!/bin/sh',
        `echo "sudo $*" >> ${JSON.stringify(log)}`,
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    -v) exit 0 ;;',
        '    -V) echo "Sudo version 9.9.9"; exit 0 ;;',
        '    -n) shift ;;',
        '    -u) shift 2 ;;',
        '    *) break ;;',
        '  esac',
        'done',
        'exec "$@"',
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'sudo'), 0o755);
    // The launcher: a start (input on stdin) serves and stops at the end of input; a start with no input is the
    // same-user start, which the real gate refuses.
    writeFileSync(
      launcher,
      [
        '#!/bin/sh',
        'if IFS= read -r first; then',
        `  echo 'su-gate: environment names HOME,PATH' >&2`,
        `  echo "${good['start.err']!.split('\n')[3]!.replace(/"/g, '\\"')}" >&2`,
        `  echo 'su-gate: ready pid 1' >&2`,
        `  echo '${good['start.err']!.split('\n')[5]!}' >&2`,
        `  echo '${good['start.out']!.trim()}'`,
        '  cat > /dev/null',
        `  echo 'su-gate: stopped (stdin ended): handle.destroy() finished in 1 ms' >&2`,
        '  exit 0',
        'fi',
        `echo 'su-gate: environment names HOME,PATH' >&2`,
        `echo "${good['refusal.err']!.split('\n')[1]!.replace(/"/g, '\\"')}" >&2`,
        'exit 1',
        '',
      ].join('\n'),
    );
    chmodSync(launcher, 0o755);
    return { gateDir, bin, log, out: join(base, 'capture'), home, priv, keys, launcher };
  }

  it('issues the documented commands and assembles what they print', { timeout: T }, () => {
    const l = layout();
    const result = run(
      ['run', '--gate-dir', l.gateDir, '--node', process.execPath, '--out', l.out, '--gate-user', me, '--agent-user', me, '--listen-seconds', '1', '--allow-root', '--platform', 'linux'],
      { PATH: `${l.bin}:${process.env.PATH ?? ''}` },
    );
    const owned = process.getuid?.() === 0;
    // Everything the stand-ins answer passes; the layout's HOME can only pass if root made it.
    expect(failed({ ...result, out: l.out, capture: null }), result.stdout + result.stderr).toEqual(owned ? [] : ['layout.home']);
    expect(passed({ ...result, out: l.out, capture: null })).toEqual(
      expect.arrayContaining(['check.owner', 'start.line', 'start.metrics', 'start.environment', 'start.serving', 'start.stop', 'refusal', 'journal.writers', 'journal.damage', 'journal.evidence', 'layout.private']),
    );
    expect(result.status).toBe(owned ? 0 : 1);
    const capture = readFileSync(join(l.out, 'capture.txt'), 'utf8');
    expect(capture).toContain('mcpack: 9.8.7');
    expect(capture).toContain('sudo: Sudo version 9.9.9');
    expect(capture).toContain('platform: linux');
    const calls = readFileSync(l.log, 'utf8');
    // The check: as the gate's user, with the private paths and the launcher, script and code tree.
    expect(calls).toContain(`mcpack enforce check --journal ${l.priv}/journal --keys ${l.keys}/keys.json --manifest ${l.priv}/manifest.json --wrapper ${l.launcher} --script ${l.gateDir}/gate.mjs --upstream-code ${l.gateDir}`);
    expect(calls).toContain(`mcpack journal verify ${l.priv}/journal --checkpoints ${l.priv}/journal/evidence/checkpoints.jsonl`);
    // The start goes through the agent's sudo and then the gate's, the launcher with no argument.
    expect(calls).toContain(`sudo -n -u ${me} ${join(l.bin, 'sudo')} -n -u ${me} ${l.launcher}`);
    // The same-user start is a shell of the gate's user running the launcher with the input closed.
    expect(calls).toMatch(new RegExp(`sudo -n -u ${me} /bin/sh -c "\\$0" < /dev/null; exit \\$\\? ${l.launcher.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
    expect(readdirSync(result.tmp)).toEqual([]);
  });

  it('writes nothing it cannot judge: a refused same-user start that serves is a FAIL', { timeout: T }, () => {
    const l = layout();
    // A launcher that serves even with no input.
    writeFileSync(l.launcher, '#!/bin/sh\necho "su-gate: ready pid 1" >&2\nexit 0\n');
    const result = run(
      ['run', '--gate-dir', l.gateDir, '--node', process.execPath, '--out', l.out, '--gate-user', me, '--agent-user', me, '--listen-seconds', '1', '--allow-root', '--platform', 'linux'],
      { PATH: `${l.bin}:${process.env.PATH ?? ''}` },
    );
    expect(failed({ ...result, out: l.out, capture: null })).toEqual(expect.arrayContaining(['refusal', 'start.line']));
    expect(result.status).toBe(1);
  });
});

describe('the capture script, read as text', () => {
  const text = readFileSync(SCRIPT, 'utf8');
  const code = text.split('\n').filter((line) => !/^\s*#/.test(line));

  it('parses with bash -n', () => {
    expect(spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' }).status).toBe(0);
  });

  it('dumps no environment and reads no secret file', () => {
    const body = code.join('\n');
    expect(body).not.toMatch(/\bprintenv\b|\bexport -p\b|\bdeclare -x\b|(^|[;&|(]\s*)(env|set)\s*($|[|;>)])/m);
    // The key file, the token table and the secret files are only ever named to ls (stat) or to MCPack's own check.
    for (const line of code.filter((candidate) => /keys\.json|tokens\.json|upstream-token|secretFiles/.test(candidate))) {
      expect(line, line).toMatch(/\/bin\/ls|--keys|keys\.json" "\$priv|"\$priv\/keys\.json"/);
      expect(line, line).not.toMatch(/(^|[\s;|&(])(cat|cp|head|tail|more|less|source)\s/);
    }
  });

  it('is bash 3.2 clean: no arrays, mapfile, associative arrays, sed -i or grep -P', () => {
    const body = code.join('\n');
    expect(body).not.toMatch(/\bmapfile\b|\breadarray\b|declare -A|\blocal -n\b|\bsed -i\b|\bgrep -[a-zA-Z]*P\b|\$\{[A-Za-z_]+\[@\]\}|=\(/);
  });

  it('reads the lines the gate prints, and the gate prints them', () => {
    const gate = readFileSync(GATE, 'utf8');
    for (const [pattern, needle] of [
      ['su-gate: environment names ', 'environment names '],
      ['su-gate: ready pid ', 'ready pid '],
      ['su-gate: metrics\\(\\)\\.copy ', 'metrics().copy '],
      ['su-gate: stopped \\(stdin ended\\)', 'stopped (${why})'],
      ["su-gate: didn't start: ", "didn't start: "],
    ] as const) {
      expect(text, pattern).toContain(pattern);
      expect(gate, needle).toContain(needle);
    }
    expect(gate).toContain('process.stdin.once(\'end\'');
  });
});

describe('the gate of the live run, read as text', () => {
  const gate = readFileSync(GATE, 'utf8');
  it('is enforce unless --watch, declares windowsSideTrusted only from deployment.json, and reads only its own directory', () => {
    expect(gate).toMatch(/\.\.\.\(watch \? \{\} : \{ enforce: \{ launcher: deployment\.launcher, upstreamCode: \[here\], declaration \} \}\)/);
    expect(gate).toContain('deployment.windowsSideTrusted === true');
    expect(gate).toContain("join(here, 'deployment.json')");
    expect(gate).toContain("join(here, 'manifest.sha384')");
    // Names only: it must never print an environment value.
    expect(gate).toContain('Object.keys(process.env)');
    expect(gate).not.toMatch(/Object\.(values|entries)\(process\.env\)|JSON\.stringify\(process\.env\)/);
  });
});

describe('docs/enforce-live-run.md, the runbook', () => {
  const fences = [...RUNBOOK.matchAll(/```(\w*)\n([\s\S]*?)```/g)].map((match) => ({ lang: match[1]!, body: match[2]! }));
  const bashBlocks = fences.filter((fence) => fence.lang === 'bash').map((fence) => fence.body);

  it('has the two legs, the common steps, the record and the cleanup', () => {
    for (const heading of ['## The WSL run', '## The macOS run', '## Common steps (both machines)', '## Record the result', '## Cleanup', '### Cleanup (WSL)', '### Cleanup (macOS)']) {
      expect(RUNBOOK, heading).toContain(`\n${heading}\n`);
    }
  });

  it('has no placeholder: no <name> anywhere in the page', () => {
    expect(RUNBOOK.match(/<[A-Za-z][A-Za-z0-9 _-]*>/g)).toBeNull();
  });

  it('defines every variable it uses (or names a shell one)', () => {
    const defined = new Set<string>();
    const used = new Set<string>();
    for (const block of bashBlocks) {
      for (const match of block.matchAll(/(?:^|[\s;(])([A-Z][A-Z0-9_]*)=/g)) defined.add(match[1]!);
      for (const match of block.matchAll(/(?<!\\)\$\{?([A-Z][A-Z0-9_]*)/g)) used.add(match[1]!);
    }
    for (const builtin of ['HOME', 'PATH', 'PIPESTATUS', 'TMPDIR', 'WSL_DISTRO_NAME']) used.delete(builtin);
    expect([...used].filter((name) => !defined.has(name))).toEqual([]);
  });

  it('gives the two legs the same variables and the same functions', () => {
    const wsl = RUNBOOK.split('## The macOS run')[0]!;
    const mac = RUNBOOK.split('## The macOS run')[1]!.split('## Common steps')[0]!;
    const names = (text: string): string[] => [...new Set([...text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]!))].sort();
    expect(names(mac)).toEqual(names(wsl));
    expect(names(wsl)).toEqual(expect.arrayContaining(['MCPACK_BRANCH', 'WORK', 'MCPACK_REPO', 'NODE_VERSION', 'NODE_ARCHIVE', 'SHA256_CHECK', 'ROOT_GROUP', 'NODE_DIR', 'GATE_DIR', 'GATE_HOME', 'LAUNCHER', 'WSL_TRUSTED', 'PRIV', 'NODE']));
    for (const fn of ['as_gate()', 'as_agent()', 'mcpack()']) {
      expect(wsl).toContain(fn);
      expect(mac).toContain(fn);
    }
    const value = (text: string, name: string): string => new RegExp(`^${name}=(.*)$`, 'm').exec(text)![1]!;
    expect(value(wsl, 'GATE_HOME')).toBe('/srv/mcpack-gate');
    expect(value(wsl, 'LAUNCHER')).toBe('/usr/local/sbin/mcpack-gate-launcher');
    expect(value(wsl, 'WSL_TRUSTED')).toBe('true');
    expect(value(mac, 'GATE_HOME')).toBe('/private/var/mcpack-gate');
    expect(value(mac, 'WSL_TRUSTED')).toBe('false');
    expect(value(mac, 'ROOT_GROUP')).toBe('wheel');
    // Q3: HOME is the gate user's neighbour, never inside a code tree, and the code trees are siblings.
    expect(value(mac, 'NODE_DIR')).toMatch(/^\/private\/var\/mcpack-code\//);
    expect(value(mac, 'GATE_DIR')).toMatch(/^\/private\/var\/mcpack-code\//);
    expect(value(mac, 'LAUNCHER')).toMatch(/^\/private\/var\/mcpack-code\//);
  });

  it('names the same Node as the enforce page', () => {
    const version = /^NODE_VERSION=(.*)$/m.exec(RUNBOOK)![1]!;
    expect(ENFORCE_PAGE).toContain(`node-v${version}-linux-x64`);
  });

  it('every bash block parses (bash -n)', () => {
    for (const block of bashBlocks) {
      const result = spawnSync('bash', ['-n'], { input: block, encoding: 'utf8' });
      expect(result.status, `${block}\n${result.stderr}`).toBe(0);
    }
  });

  it('writes the reference launcher: the same text as the enforce page, with the Linux paths', () => {
    const block = bashBlocks.find((candidate) => candidate.includes('cat > "$WORK/mcpack-gate-launcher" <<EOF'))!;
    const dir = fresh('launcher');
    const wslLeg = RUNBOOK.split('## The macOS run')[0]!;
    const assignments = ['NODE_DIR', 'GATE_DIR', 'GATE_HOME'].map((name) => `${name}=${new RegExp(`^${name}=(.*)$`, 'm').exec(wslLeg)![1]!}`).join('\n');
    const NODE = '/opt/mcpack-node/bin/node';
    const script = `set -u\nWORK=${dir}\n${assignments}\nNODE=${NODE}\n${block.split('\n').slice(0, block.split('\n').findIndex((line) => line === 'EOF') + 1).join('\n')}\n`;
    const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const written = readFileSync(join(dir, 'mcpack-gate-launcher'), 'utf8');
    const reference = /### The launcher[\s\S]*?```sh\n(#!\/bin\/sh[\s\S]*?)```/.exec(ENFORCE_PAGE)![1]!;
    expect(written).toBe(reference);
    // And on the Mac's paths it is the same launcher with the Mac's paths, nothing else different.
    const mac = RUNBOOK.split('## The macOS run')[1]!.split('## Common steps')[0]!;
    const macAssign = ['NODE_DIR', 'GATE_DIR', 'GATE_HOME'].map((name) => `${name}=${new RegExp(`^${name}=(.*)$`, 'm').exec(mac)![1]!}`).join('\n');
    const dir2 = fresh('launcher');
    const macScript = `set -u\nWORK=${dir2}\n${macAssign}\nNODE=$NODE_DIR/bin/node\n${block.split('\n').slice(0, block.split('\n').findIndex((line) => line === 'EOF') + 1).join('\n')}\n`;
    expect(spawnSync('bash', ['-c', macScript], { encoding: 'utf8' }).status).toBe(0);
    const macWritten = readFileSync(join(dir2, 'mcpack-gate-launcher'), 'utf8');
    expect(macWritten.replace(/\/private\/var\/mcpack-code\/node/g, '/opt/mcpack-node').replace(/\/private\/var\/mcpack-code\/gate/g, '/opt/mcpack-gate').replace(/\/private\/var\/mcpack-gate/g, '/srv/mcpack-gate')).toBe(reference);
  });

  it("writes a deployment.json that the gate and the capture script can read", () => {
    const block = bashBlocks.find((candidate) => candidate.includes('deployment.json" > /dev/null <<EOF'))!;
    const lines = block.split('\n');
    const start = lines.findIndex((line) => line.includes('<<EOF')) + 1;
    const end = lines.indexOf('EOF');
    const body = lines.slice(start, end).join('\n');
    const result = spawnSync('bash', ['-c', `set -u\nPRIV=/srv/mcpack-gate/private\nKEYS_DIR=/run/mcpack-keys\nWSL_TRUSTED=true\nLAUNCHER=/usr/local/sbin/mcpack-gate-launcher\nGATE_HOME=/srv/mcpack-gate\nNODE=/opt/mcpack-node/bin/node\nGATE_DIR=/opt/mcpack-gate\nNODE_DIR=/opt/mcpack-node\ncat <<EOF\n${body}\nEOF\n`], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const json = JSON.parse(result.stdout) as { private: string; keys: string; windowsSideTrusted: boolean; launcher: { wrapper: string; cwd: string; command: string[]; env: Record<string, string> } };
    expect(json.private).toBe('/srv/mcpack-gate/private');
    expect(json.keys).toBe('/run/mcpack-keys');
    expect(json.windowsSideTrusted).toBe(true);
    expect(json.launcher).toEqual({
      wrapper: '/usr/local/sbin/mcpack-gate-launcher',
      cwd: '/srv/mcpack-gate',
      command: ['/opt/mcpack-node/bin/node', '--disable-sigusr1', '/opt/mcpack-gate/gate.mjs'],
      env: { PATH: '/opt/mcpack-node/bin:/usr/bin:/bin', HOME: '/srv/mcpack-gate' },
    });
    // The keys the gate and the script read are there.
    const gate = readFileSync(GATE, 'utf8');
    for (const key of ['deployment.private', 'deployment.keys', 'deployment.launcher', 'deployment.windowsSideTrusted']) expect(gate).toContain(key);
    const script = readFileSync(SCRIPT, 'utf8');
    for (const key of ['private', 'keys', 'launcher.cwd', 'launcher.wrapper']) expect(script).toContain(`deployment.json" ${key}`);
  });

  it("passes the capture script only flags it has", () => {
    const usage = readFileSync(SCRIPT, 'utf8');
    const commands = bashBlocks.filter((block) => block.includes('enforce-live-capture.sh'));
    expect(commands).toHaveLength(2);
    for (const command of commands) for (const flag of command.match(/--[a-z-]+/g) ?? []) expect(usage, flag).toContain(`${flag})`);
  });

  it('cleans up what it made: each leg removes its accounts, its grant, its directories and its work directory by literal path', () => {
    const wslLeg = RUNBOOK.split('## The WSL run')[1]!.split('## The macOS run')[0]!;
    const macLeg = RUNBOOK.split('## The macOS run')[1]!.split('## Common steps')[0]!;
    const cleanupWsl = RUNBOOK.split('### Cleanup (WSL)')[1]!.split('### Cleanup (macOS)')[0]!;
    const cleanupMac = RUNBOOK.split('### Cleanup (macOS)')[1]!;
    const value = (text: string, name: string): string => new RegExp(`^${name}=(.*)$`, 'm').exec(text)![1]!;
    for (const name of ['NODE_DIR', 'GATE_DIR', 'GATE_HOME', 'LAUNCHER', 'KEYS_DIR']) expect(cleanupWsl, name).toContain(value(wslLeg, name));
    for (const needle of ['/etc/sudoers.d/mcpack-gate', 'userdel mcpack-agent', 'userdel mcpack-gate', 'rm -rf "$HOME/mcpack-live-run"']) expect(cleanupWsl, needle).toContain(needle);
    expect(cleanupMac).toContain('/private/var/mcpack-code');
    expect(cleanupMac).toContain(value(macLeg, 'GATE_HOME'));
    for (const needle of ['/etc/sudoers.d/mcpack-gate', '/etc/sudoers.mcpack-backup', 'dscl . -delete /Users/mcpack-gate', 'dscl . -delete /Users/mcpack-agent', 'dscl . -delete /Groups/mcpack-gate', 'dscl . -delete /Groups/mcpack-agent', 'rm -rf "$HOME/mcpack-live-run"']) {
      expect(cleanupMac, needle).toContain(needle);
    }
    // Everything the macOS leg creates with dscl is deleted: the same names, once each.
    const created = new Set([...macLeg.matchAll(/dscl \. -create (\/(?:Users|Groups)\/[a-z-]+) /g)].map((match) => match[1]!));
    for (const record of created) expect(cleanupMac, record).toContain(`dscl . -delete ${record}`);
    expect(created.size).toBe(4);
  });

  it('the enforce page links it, keeps its unverified marks and the macOS limit, and has a place for each machine\'s result', () => {
    expect(ENFORCE_PAGE).toContain('(enforce-live-run.md)');
    expect(ENFORCE_PAGE).toContain('\n## Trying it on your machine\n');
    for (const mark of ["**macOS: enforce mode doesn't start in 2.0**", '**Unverified:** whether a Windows-side process', '**Unverified on a real machine**']) {
      expect(ENFORCE_PAGE, mark).toContain(mark);
    }
    expect(ENFORCE_PAGE).toMatch(/\| WSL 2 \(Ubuntu\) \|[^\n]*\| not run \|/);
    expect(ENFORCE_PAGE).toMatch(/\| macOS 15 \(Apple Silicon, GitHub-hosted\) \|[^\n]*\| \*\*fail\*\* at step 11: [^\n]*issues\/13\)/);
    expect(readFileSync(join(root, 'mkdocs.yml'), 'utf8')).toContain('enforce-live-run.md');
  });
});
