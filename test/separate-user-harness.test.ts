/**
 * The separate-user harness (plan 21A-25), checked where it can be without a runner.
 *
 * The `separate-user` CI job is the evidence the board reads before it sets `sameUserCheckReady`; it creates accounts
 * and installs files, so it runs only on a throwaway runner. These tests check the rest:
 * - the self-check: `SUDO_VECTORS` is the contracts draft's vectors table, the sets are the documented ones, the query
 *   builders and answer readers are right, and every compared case gives its expected status through the check's code;
 * - every script refuses to run for real outside a CI runner as root (exit 2), whatever it was asked;
 * - the dry runs print what the job would do and change nothing outside the staging root;
 * - the tool server as its own user (21B contracts §6.3): the documented service file and certificate commands are the
 *   ones the job installs and runs, root never writes in the tool server's directory, and every documented claim's check,
 *   the page's own commands among them, has a fault that must fail it;
 * - the job itself runs every leg, skips nothing (no `continue-on-error`, no `|| true`) and has the self-test;
 * - on Linux, a full dry run: the installer places the files under a staging root, and the flow (an approval through
 *   the TLS proxy, the failover, the ledger and the auditor) and the declared program pass through MCPack's check seam;
 *   the view-differs self-test fails the flow. The gate runs from `dist/` (build first).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { IDENTITY, UPSTREAM_FILES, launcherText, withNodeFlags, layoutOf, packageClosure } from './harness/separate-user/enforce-example.js';
import { PARSER_ONLY, PROBE_PATH, comparedCases } from './harness/separate-user/policy-vectors.js';
import { selfCheck } from './harness/separate-user/self-check.js';
import { PAGE_MKDIR } from './harness/separate-user/dev-shm.js';
import { PAGE_COMMAND, TOOL_FILES, TOOL_URL, handOut, pageBlock, pageChecks, pageProblems, toolLayoutOf, toolLines, toolUnit } from './harness/separate-user/tool-layout.js';
import { FAULTS } from './harness/separate-user/tool-user.js';
import { credentialCommands, encryptAgainCommands, diskMounts, keyCommands, keyIdsOf, keysUnit, ownKeysCommands } from './harness/separate-user/keys-service.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HARNESS = join(ROOT, 'test/harness/separate-user');
const LOADER = join(ROOT, 'node_modules/tsx/dist/loader.mjs');
const FIXTURE_LAUNCHER = readFileSync(join(ROOT, 'test/fixtures/enforce/mcpack-gate-launcher'), 'utf8');
/** Every multi-process test waits at least 30 s; the full dry run, three minutes. */
const SLOW_MS = 180_000;
const SCRIPT_MS = 60_000;

/** The environment without `CI` (and without the workspace): every script must refuse, whoever runs the tests. */
function outsideCi(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CI;
  delete env.GITHUB_WORKSPACE;
  delete env.GITHUB_STEP_SUMMARY;
  return env;
}

function run(argv: readonly string[], env: NodeJS.ProcessEnv = outsideCi()): SpawnSyncReturns<string> {
  return spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env, cwd: ROOT, timeout: SLOW_MS });
}

const tsx = (file: string, ...args: string[]): string[] => [process.execPath, '--import', LOADER, join(HARNESS, file), ...args];
const shell = (file: string, ...args: string[]): string[] => ['/bin/bash', join(HARNESS, file), ...args];
const isRoot = process.getuid?.() === 0;

describe("the example's upstream in a root-owned install (the harness and the live run)", () => {
  /** `entry` and every file it imports by a relative path, directly or not, from examples/e2e. */
  function importClosure(entry: string, seen = new Set<string>()): Set<string> {
    if (seen.has(entry)) return seen;
    seen.add(entry);
    const source = readFileSync(join(ROOT, 'examples/e2e', entry), 'utf8');
    for (const [, path] of source.matchAll(/(?:\bfrom|^\s*import|\bimport\()\s*['"](\.[^'"]+)['"]/gm)) importClosure(join(path!), seen);
    return seen;
  }
  const needed = [...importClosure('counting-upstream.mjs')].sort();

  it("the tool server's own directory gets the HTTPS server and every file it imports", () => {
    expect([...TOOL_FILES].sort()).toEqual([...importClosure('https-upstream.mjs')].sort());
  });

  it('the separate-user layout installs the upstream and every file it imports', () => {
    expect(needed).toContain('counting-tools.mjs');
    expect([...UPSTREAM_FILES].sort()).toEqual(needed);
  });

  it('docs/enforce-live-run.md copies and lists every one of them', () => {
    const runbook = readFileSync(join(ROOT, 'docs/enforce-live-run.md'), 'utf8');
    const copy = runbook.split('\n').find((line) => line.startsWith('sudo cp ') && line.includes('counting-upstream.mjs'));
    const listed = runbook.split('\n').find((line) => line.startsWith('Success prints `counting-'));
    for (const name of needed) {
      expect(copy).toContain(`"$MCPACK_REPO/examples/e2e/${name}"`);
      expect(listed).toContain(`\`${name}\``);
    }
  });
});

describe('the self-check', () => {
  it.each(selfCheck().map((item) => [item.name, item.problems] as const))('%s', (_name, problems) => {
    expect(problems).toEqual([]);
  });
});

describe('every script refuses to run for real outside a CI runner as root (exit 2)', () => {
  const refusals: [string, string[], RegExp][] = [
    ['setup-accounts.sh', shell('setup-accounts.sh'), /setup-accounts: this creates accounts; it runs only on a CI runner as root/],
    ['install-fixture.sh', shell('install-fixture.sh'), /install-fixture: this installs into \/usr, \/opt, \/srv and \/etc; it runs only on a CI runner as root/],
    ['prepare-runner.sh proof', shell('prepare-runner.sh', 'proof'), /prepare-runner: proof changes or judges the installed layout; it runs only on a CI runner as root/],
    ['prepare-runner.sh tighten', shell('prepare-runner.sh', 'tighten'), /prepare-runner: tighten changes or judges the installed layout; it runs only on a CI runner as root/],
    ['prepare-runner.sh trees', shell('prepare-runner.sh', 'trees'), /prepare-runner: trees changes or judges the installed layout; it runs only on a CI runner as root/],
    ['policy-vectors.ts --native-forms', tsx('policy-vectors.ts', '--native-forms'), /policy-vectors: --native-forms changes \/etc\/sudo\.conf .* it runs only on a CI runner as root/],
    ['policy-vectors.ts --run', tsx('policy-vectors.ts', '--run'), /policy-vectors: --run changes \/etc\/sudo\.conf .* it runs only on a CI runner as root/],
    ['enforce-example.ts stage', tsx('enforce-example.ts', 'stage'), /enforce-example: stage installs into \/ unless --dry-run; it runs only on a CI runner as root/],
    ['tool-user.ts run', tsx('tool-user.ts', 'run'), /tool-user: this starts a service as another account .* it runs only on a CI runner as root/],
    ['tool-user.ts self-test', tsx('tool-user.ts', 'self-test'), /tool-user: this starts a service as another account .* it runs only on a CI runner as root/],
    ['keys-service.ts install', tsx('keys-service.ts', 'install'), /keys-service: it starts services and reads the whole disk; it runs only on a CI runner as root/],
    ['keys-service.ts run', tsx('keys-service.ts', 'run'), /keys-service: it starts services and reads the whole disk; it runs only on a CI runner as root/],
    ['enforce-example.ts run --leg flow', tsx('enforce-example.ts', 'run', '--leg', 'flow'), /enforce-example: run starts processes as other accounts .* it runs only on a CI runner as root/],
  ];

  it.each(refusals)('%s, without CI=true', (_name, argv, message) => {
    const result = run(argv);
    expect(result.status).toBe(2);
    expect(`${result.stdout}${result.stderr}`).toMatch(message);
  }, SCRIPT_MS);

  // With CI=true but not root (never run as root: then CI=true would let the scripts act).
  it.skipIf(isRoot).each(refusals)('%s, with CI=true as a user other than root', (_name, argv, message) => {
    const result = run(argv, { ...outsideCi(), CI: 'true' });
    expect(result.status).toBe(2);
    expect(`${result.stdout}${result.stderr}`).toMatch(message);
  }, SCRIPT_MS);

  it('enforce-example.ts refuses an unknown leg, a fault on a leg other than flow, and a dry run with no root', () => {
    for (const args of [
      ['run', '--leg', 'nope'],
      ['run', '--leg', 'installed', '--fault', 'view-differs'],
      ['run', '--leg', 'flow', '--fault', 'nope'],
      ['run', '--leg', 'flow', '--dry-run'],
      ['stage', '--dry-run'],
      ['--role', 'nobody'],
    ]) {
      const result = run(tsx('enforce-example.ts', ...args));
      expect(result.status, args.join(' ')).toBe(2);
      expect(result.stdout, args.join(' ')).toMatch(/^usage: enforce-example\.ts /);
    }
  }, SCRIPT_MS);
});

describe('the dry runs print what the job would do', () => {
  it('setup-accounts.sh --dry-run lists the five accounts and the two groups, and runs nothing', () => {
    const result = run(shell('setup-accounts.sh', '--dry-run'));
    expect(result.status).toBe(0);
    const lines = result.stdout.split('\n');
    for (const account of ['mcpack-gate', 'mcpack-tool', 'mcpack-agent', 'mcpack-approver', 'mcpack-admin']) {
      expect(lines.some((line) => line.startsWith('accounts: (dry run, not run) useradd --system ') && line.endsWith(` ${account}`))).toBe(true);
    }
    expect(lines).toContain('accounts: (dry run, not run) groupadd --system mcpack-admins');
    expect(lines).toContain('accounts: (dry run, not run) groupadd --system mcpack-wheel');
    expect(result.stdout).toContain('--home-dir /srv/mcpack-gate --no-create-home --shell /usr/sbin/nologin mcpack-gate');
    expect(lines).toContain('accounts: (dry run, not run) useradd --system --user-group --home-dir /srv/mcpack-tool --no-create-home --shell /usr/sbin/nologin mcpack-tool');
    expect(result.stdout).toContain('--groups mcpack-admins,mcpack-wheel mcpack-admin');
    expect(lines.filter((line) => line.startsWith('accounts: ') && !line.includes('(dry run, not run)') && !line.includes('no --workspace'))).toEqual([]);
  }, SCRIPT_MS);

  it('install-fixture.sh --dry-run needs an existing --root', () => {
    const result = run(shell('install-fixture.sh', '--dry-run'));
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--dry-run needs --root <an existing directory>');
  }, SCRIPT_MS);

  it('policy-vectors.ts --dry-run: each compared case staged under its own root, its questions, and the sudo.conf case', () => {
    const result = run(tsx('policy-vectors.ts', '--dry-run'));
    expect(result.status).toBe(0);
    const cases = comparedCases();
    expect(cases.every((item) => !PARSER_ONLY.includes(item.vector.n))).toBe(true);
    for (const item of cases) {
      expect(result.stdout).toContain(`vector ${item.vector.n} (${item.case.label}): stage `);
    }
    expect(result.stdout).toContain(`/usr/bin/sudo -n -l -U mcpack-agent -u mcpack-gate ${PROBE_PATH}`);
    expect(result.stdout).toContain('/usr/bin/doas -C <root>/etc/doas.conf -u mcpack-gate');
    expect(result.stdout).toMatch(/^sudo\.conf case: Plugin sudoers_policy sudoers\.so sudoers_file=<staged grant with arguments>; expect mcpack unreadable and real sudo allowed for <L> x$/m);
  }, SCRIPT_MS);
});

describe("the installer's pieces", () => {
  it('the launcher is the fixture byte for byte on the runner; under a staging root only its three paths move', () => {
    expect(launcherText(FIXTURE_LAUNCHER, '')).toBe(FIXTURE_LAUNCHER);
    const moved = launcherText(FIXTURE_LAUNCHER, '/stage');
    expect(moved).toContain('HOME=/stage/srv/mcpack-gate ');
    expect(moved).toContain('cd /stage/srv/mcpack-gate ');
    expect(moved).toContain(' /stage/usr/bin/node /stage/opt/mcpack-gate/gate.mjs');
    expect(moved.replaceAll('/stage', '')).toBe(FIXTURE_LAUNCHER);
    expect(() => launcherText('#!/bin/sh\nexit 0\n', '/stage')).toThrow(/doesn't hold .* exactly once/);
  });

  it('the launcher and the command take --disable-sigusr1 where Node has it, as the enforce page\'s do', () => {
    const page = /### The launcher[\s\S]*?```sh\n(#!\/bin\/sh[\s\S]*?)```/.exec(readFileSync(join(ROOT, 'docs/enforce-mode.md'), 'utf8'))![1]!;
    expect(page).toContain('/bin/node --disable-sigusr1 /opt/mcpack-gate/gate.mjs');
    expect(withNodeFlags(FIXTURE_LAUNCHER, true)).toContain('/usr/bin/node --disable-sigusr1 /opt/mcpack-gate/gate.mjs');
    expect(withNodeFlags(FIXTURE_LAUNCHER, false)).toBe(FIXTURE_LAUNCHER);
    expect(launcherText(withNodeFlags(FIXTURE_LAUNCHER, true), '/stage')).toContain(' /stage/usr/bin/node --disable-sigusr1 /stage/opt/mcpack-gate/gate.mjs');
  });

  it("the layout: Q3's private directory under the gate's root-owned HOME, the journal's socket within it", () => {
    const layout = layoutOf('');
    expect(layout.home).toBe('/srv/mcpack-gate');
    expect(layout.priv).toBe('/srv/mcpack-gate/private');
    expect(layout.socket).toBe('/srv/mcpack-gate/private/journal/approver/approver.sock');
    // The keys and the credentials the gate reads are in memory, not in the private directory.
    expect([layout.keysDir, layout.approverDir, toolLayoutOf('').gateToken]).toEqual(['/run/mcpack-keys', '/run/mcpack-approver', '/run/mcpack-keys/tool-token']);
    expect(layout.launcher).toBe('/usr/local/sbin/mcpack-gate-launcher');
    expect(layout.grant).toBe('/etc/sudoers.d/mcpack-gate');
    expect(() => layoutOf('/a b')).toThrow(/must have no space/);
  });

  it("the gate's package closure: both SDK packages and what they need, found as Node finds them", () => {
    const closure = packageClosure(ROOT, ['@modelcontextprotocol/server', '@modelcontextprotocol/client']);
    expect(closure).toEqual(expect.arrayContaining(['@modelcontextprotocol/server', '@modelcontextprotocol/client', '@modelcontextprotocol/core', 'zod']));
    expect(closure).not.toContain('@llvs/mcpack');
    expect(() => packageClosure(ROOT, ['mcpack-no-such-package'])).toThrow(/isn't installed/);
  });

  it("the identities gate.mjs reads are the harness's: three audiences on .invalid names", () => {
    expect(Object.values(IDENTITY).filter((value) => value.startsWith('https://')).every((url) => new URL(url).hostname.endsWith('.invalid'))).toBe(true);
  });
});

/** A job's text in ci.yml: from its key to the next job's, without comment lines (the next job's lead in among them). */
function job(name: string): string {
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  const start = ci.indexOf(`\n  ${name}:\n`);
  expect(start, `a ${name} job in .github/workflows/ci.yml`).toBeGreaterThan(-1);
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/^ {2}[a-z0-9-]+:$/m);
  const text = next === -1 ? rest : rest.slice(0, next + 1);
  return text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

describe('the separate-user job', () => {
  it('runs every step in order, OpenDoas required, and passes nothing by skipping', () => {
    const text = job('separate-user');
    expect(text).not.toMatch(/continue-on-error|\|\| true|if: /);
    const order = [
      'sudo apt-get install -y opendoas',
      'test -u /usr/bin/doas',
      'setup-accounts.sh --workspace "$GITHUB_WORKSPACE"',
      'policy-vectors.ts --native-forms',
      'install-fixture.sh --node "$(command -v node)"',
      'prepare-runner.sh proof',
      'prepare-runner.sh tighten',
      'prepare-runner.sh trees',
      'policy-vectors.ts --run',
      'enforce-example.ts run --leg installed',
      'enforce-example.ts run --leg flow\n',
      'enforce-example.ts run --leg flow --fault view-differs',
      'enforce-example.ts run --leg own-user',
      'enforce-example.ts run --leg service',
      'enforce-example.ts run --leg declared',
      'tool-user.ts run\n',
      'tool-user.ts self-test',
      'keys-service.ts run\n',
      'keys-service.ts run --fault key-on-disk',
    ];
    const at = order.map((step) => text.indexOf(step));
    expect(at.every((index) => index > -1), JSON.stringify(order.filter((_, i) => at[i] === -1))).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('prepares the runner after the install and before every leg, and never relaxes the check', () => {
    const text = job('separate-user');
    expect(text.indexOf('prepare-runner.sh proof')).toBeGreaterThan(text.indexOf('install-fixture.sh'));
    expect(text.indexOf('prepare-runner.sh trees')).toBeLessThan(text.indexOf('enforce-example.ts run --leg installed'));
    const script = readFileSync(join(HARNESS, 'prepare-runner.sh'), 'utf8');
    expect(script).not.toMatch(/--skip|mode_ok|\|\| true\s*$/m);
  });

  it('the trees step proves the image is to blame from each package, tightens, re-checks, and never pipes into head', () => {
    const script = readFileSync(join(HARNESS, 'prepare-runner.sh'), 'utf8');
    const trees = script.slice(script.indexOf('  trees)\n'));
    // The proof: the owning package (dpkg -S), the package's own listing (apt-get download, dpkg-deb -c).
    for (const part of ['dpkg -S', 'apt-get download', 'dpkg-deb -c', 'SHIPPED-WRITABLE', 'NOT-LISTED', 'UNOWNED']) expect(trees, part).toContain(part);
    // Tighten exactly the trees with hits, named; then look again with the same find.
    expect(trees).toContain('chmod -R go-w "$tree"');
    expect(trees).toContain('TIGHTENED $tree');
    expect(trees.indexOf('dpkg-deb -c')).toBeLessThan(trees.indexOf('chmod -R'));
    expect(trees.indexOf('chmod -R')).toBeLessThan(trees.indexOf('re-checked'));
    expect(trees).toContain('find "$tree" -xdev ! -type l -perm /022');
    // A long listing is never piped into `head` (SIGPIPE under pipefail made "echo: write error: Broken pipe").
    expect(trees).not.toMatch(/\|\s*head\b/);
  });

  // Linux only: the step is written for the Ubuntu runner (apt and dpkg, GNU `find -perm /022` and `stat -c`).
  describe.skipIf(process.platform !== 'linux')('the trees step against stand-ins for id, dpkg, apt-get and apt-cache (nothing real is installed or changed; Linux only: apt, dpkg, GNU find)', () => {
    const INSTALLED = '5.38.2-3.2ubuntu0.7';
    const CANDIDATE = '5.38.2-3.2ubuntu0.8';
    const PKG = 'perl-modules-5.38';
    const STUBS: Record<string, string> = {
      id: 'echo 0',
      chown: 'exit 0',
      dpkg: `[ "$1" = -S ] || exit 2\nshift 2\nfor f in "$@"; do echo "${PKG}: $f"; done`,
      'dpkg-query': `echo "${INSTALLED}"`,
      'apt-cache': `echo "$3:"\necho "  Installed: ${INSTALLED}"\necho "  Candidate: \${STUB_CANDIDATE:-(none)}"`,
      'dpkg-deb': 'cat "$2"',
      'apt-get': [
        'case "$1" in',
        '  update) echo update >>"$STUB_LOG"; exit 0 ;;',
        '  download) echo "download $2" >>"$STUB_LOG"',
        '    case " $STUB_AVAILABLE " in *" ${2#*=} "*) cp "$STUB_LISTING_DIR/${2#*=}" "./${2%%=*}_${2#*=}.deb"; exit 0 ;; esac',
        '    echo "E: Cannot find a source to download version ${2#*=} of ${2%%=*}:amd64" >&2; exit 100 ;;',
        'esac',
      ].join('\n'),
    };

    /** A tree with three entries the image made writable; `shipped` lists the paths each version's package ships. */
    function trial(options: { available: string[]; candidate?: string; candidateOmits?: string; shippedMode?: string }) {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'prr-')));
      try {
        const tree = join(base, 'tree');
        mkdirSync(join(tree, 'sub'), { recursive: true });
        writeFileSync(join(tree, 'a.pm'), 'a');
        writeFileSync(join(tree, 'sub/b.pm'), 'b');
        chmodSync(join(tree, 'a.pm'), 0o666);
        chmodSync(join(tree, 'sub/b.pm'), 0o666);
        chmodSync(join(tree, 'sub'), 0o777);
        const bin = join(base, 'bin');
        const listings = join(base, 'listings');
        mkdirSync(bin);
        mkdirSync(listings);
        for (const [name, body] of Object.entries(STUBS)) {
          writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
          chmodSync(join(bin, name), 0o755);
        }
        const paths = [`${tree}/a.pm`, `${tree}/sub`, `${tree}/sub/b.pm`];
        for (const version of [INSTALLED, CANDIDATE]) {
          const lines = paths
            .filter((path) => !(version === CANDIDATE && options.candidateOmits !== undefined && path.endsWith(`/${options.candidateOmits}`)))
            .map((path) => `${path.endsWith('sub') ? 'drwxr-xr-x' : (options.shippedMode ?? '-rw-r--r--')} root/root 1 2024-01-01 00:00 .${path}`);
          writeFileSync(join(listings, version), `${lines.join('\n')}\n`);
        }
        const summary = join(base, 'summary');
        const log = join(base, 'apt.log');
        writeFileSync(log, '');
        const env = {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          CI: 'true',
          GITHUB_STEP_SUMMARY: summary,
          STUB_AVAILABLE: options.available.join(' '),
          STUB_CANDIDATE: options.candidate ?? '',
          STUB_LISTING_DIR: listings,
          STUB_LOG: log,
        };
        if (options.candidate === undefined) delete (env as Record<string, string | undefined>).STUB_CANDIDATE;
        const result = run(shell('prepare-runner.sh', 'trees', tree), env);
        const mode = (path: string) => statSync(path).mode & 0o777;
        return {
          result,
          output: `${result.stdout}${result.stderr}`,
          summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '',
          downloads: readFileSync(log, 'utf8').split('\n').filter((line) => line.startsWith('download ')),
          updated: readFileSync(log, 'utf8').includes('update'),
          tightened: (mode(join(tree, 'a.pm')) & 0o022) === 0 && (mode(join(tree, 'sub')) & 0o022) === 0 && (mode(join(tree, 'sub/b.pm')) & 0o022) === 0,
          untouched: mode(join(tree, 'a.pm')) === 0o666 && mode(join(tree, 'sub')) === 0o777 && mode(join(tree, 'sub/b.pm')) === 0o666,
        };
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }

    it('the exact version is available: updates the index first, reads the installed version, tightens, re-checks', () => {
      const t = trial({ available: [INSTALLED], candidate: CANDIDATE });
      expect(t.result.status, t.output).toBe(0);
      expect(t.updated).toBe(true);
      expect(t.downloads).toEqual([`download ${PKG}=${INSTALLED}`]);
      expect(t.output).not.toContain('no longer in the archive');
      expect(t.output).toContain('proved: every entry');
      expect(t.output).toContain('re-checked: no group- or other-writable entry is left');
      expect(t.tightened).toBe(true);
    });

    it('the exact version is gone and the candidate is clean: says so (log and summary), tightens', () => {
      const t = trial({ available: [CANDIDATE], candidate: CANDIDATE });
      expect(t.result.status, t.output).toBe(0);
      expect(t.downloads).toEqual([`download ${PKG}=${INSTALLED}`, `download ${PKG}=${CANDIDATE}`]);
      const line = `proved against ${CANDIDATE}, the installed ${INSTALLED} is no longer in the archive`;
      expect(t.result.stdout).toContain(line);
      expect(t.summary).toContain(line);
      expect(t.tightened).toBe(true);
      expect(t.output).toContain('re-checked: no group- or other-writable entry is left');
    });

    it('the candidate does not ship a hit path: fails listing the path, tightens nothing', () => {
      const t = trial({ available: [CANDIDATE], candidate: CANDIDATE, candidateOmits: 'sub/b.pm' });
      expect(t.result.status, t.output).toBe(1);
      expect(t.output).toMatch(/NOT-LISTED\s+perl-modules-5\.38\s+\S+\/tree\/sub\/b\.pm/);
      expect(t.output).toContain(`read the candidate ${CANDIDATE}'s listing, the installed ${INSTALLED} is no longer in the archive`);
      expect(t.output).toContain('nothing is tightened');
      expect(t.untouched).toBe(true);
    });

    it('the candidate ships a hit path writable: fails, tightens nothing', () => {
      const t = trial({ available: [CANDIDATE], candidate: CANDIDATE, shippedMode: '-rw-rw-rw-' });
      expect(t.result.status, t.output).toBe(1);
      expect(t.output).toContain('SHIPPED-WRITABLE');
      expect(t.untouched).toBe(true);
    });

    it('neither version can be fetched: fails, nothing tightened', () => {
      const t = trial({ available: [], candidate: CANDIDATE });
      expect(t.result.status, t.output).toBe(1);
      expect(t.output).toContain(`cannot fetch ${PKG}=${INSTALLED} to read what it ships (nor its candidate ${CANDIDATE}); nothing is tightened`);
      expect(t.untouched).toBe(true);
    });

    it('no candidate at all: fails as before', () => {
      const t = trial({ available: [] });
      expect(t.result.status, t.output).toBe(1);
      expect(t.output).toContain(`cannot fetch ${PKG}=${INSTALLED} to read what it ships; nothing is tightened`);
      expect(t.untouched).toBe(true);
    });
  });

  it('the view-differs self-test expects exit 1 and finds its own FAIL line and detail', () => {
    const text = job('separate-user');
    expect(text).toContain('test "$code" -eq 1');
    expect(text).toContain(`grep -qF "FAIL  approver  the approver's view of the hold is the sealed request" "$log"`);
    expect(text).toContain(`grep -qF 'the view shows request {"tool":"counting.issue_refund","args":{"amount":2500,"invoice_id":"inv_1002"}}' "$log"`);
  });

  it('the macOS spike never gates CI, and is the only job that may fail as a whole', () => {
    expect(job('separate-user-macos-spike')).toMatch(/^ {4}continue-on-error: true$/m);
    const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ci.match(/^ {4}continue-on-error: true$/gm)).toHaveLength(1);
  });
});

describe("the keys service (docs/enforce-mode.md, 'A server with a security chip')", () => {
  it("runs the page's commands, with one change: the runner has no chip, so the host's key stands for the chip's", () => {
    for (const commands of [keyCommands(), credentialCommands('upstream-token')]) {
      expect(commands).toContain('--with-key=host --name=');
      expect(commands).not.toMatch(/tpm2|with-key=auto/);
    }
    expect(keyCommands()).toContain('mcpack.js keys init "${d:?}/keys.json"');
    expect(credentialCommands('upstream-token')).toContain('--name=upstream-token "$d/upstream-token" /etc/credstore.encrypted/mcpack.upstream-token');
    // The page itself names only the chip.
    const page = readFileSync(join(ROOT, 'docs/enforce-mode.md'), 'utf8');
    expect([...page.matchAll(/systemd-creds encrypt (\S+)/g)].map((match) => match[1])).toEqual(Array<string>(5).fill('--with-key=tpm2'));

    const again = encryptAgainCommands();
    expect(again).not.toContain('keys init');
    for (const name of ['keys.json', 'upstream-token', 'tool-token']) {
      // Read as its owner, never as root; the encrypted file is made from root's copy.
      expect(again).toContain(`sudo -u mcpack-gate cat /run/mcpack-keys/${name} > "$d/${name}"\n`);
      expect(again).toContain(`--with-key=host --name=${name} "$d/${name}" `);
    }
    expect(ownKeysCommands(':')).toContain('sudo -u mcpack-gate cat /run/mcpack-keys/keys.json > "${d:?}/keys.json"\n:\n');
  });

  it("is the page's unit, with one more line and name by the page's own rule for the flow's credential", () => {
    const unit = keysUnit();
    for (const name of ['keys.json', 'upstream-token', 'tool-token']) {
      expect(unit).toContain(`LoadCredentialEncrypted=${name}:/etc/credstore.encrypted/mcpack.${name}\n`);
      expect(unit).toContain(` %d/${name} `);
    }
    expect(unit).toContain('User=mcpack-gate\n');
    expect(unit).toContain('RuntimeDirectory=mcpack-keys\nRuntimeDirectoryMode=0700\n');
    expect(unit).toContain('ExecStart=/usr/bin/install -m 0600 ');
  });

  it("reads keys init's key IDs, and judges which mounted file systems are a disk", () => {
    expect(keyIdsOf('wrote /dev/shm/x/keys.json (mode 600): request r1, requestState s1, content c1, webhook w1, principal p1\n')).toEqual({
      request: 'r1',
      requestState: 's1',
      content: 'c1',
      webhook: 'w1',
      principal: 'p1',
    });
    const mounts = 'sysfs /sys sysfs rw 0 0\n/dev/root / ext4 rw 0 0\ntmpfs /run tmpfs rw 0 0\n/dev/sda15 /boot/efi vfat rw 0 0\n/dev/sdb1 /mnt/a\\040b ext4 rw 0 0\n';
    expect(diskMounts(mounts)).toEqual(['/', '/boot/efi', '/mnt/a b']);
  });
});

describe('the tool server as its own user (21B contracts §6.3)', () => {
  const page = readFileSync(join(ROOT, 'docs/enforce-mode.md'), 'utf8');
  const withoutCommand = (unit: string): string => unit.replace(/^ExecStart=.*$/m, 'ExecStart=');

  it('the documented service file is the one the job installs, but for the command', () => {
    const documented = /```ini\n(# \/etc\/systemd\/system\/mcpack-tool\.service[\s\S]*?)```/.exec(page)?.[1];
    expect(withoutCommand(documented!)).toBe(withoutCommand(toolUnit('/opt/mcpack-node/bin/node', toolLayoutOf(''))));
  });

  it('the documented command for a test in /dev/shm is the one the job runs', () => {
    expect(page).toContain(`\n${PAGE_MKDIR}\n`);
  });

  it("the page's commands write each user's files as that user, never as root, and the secret ones only in memory", () => {
    const step = page.slice(page.indexOf('**2. The certificate.**'), page.indexOf('**4. The service.**'));
    const written = step.split('\n').filter((line) => /^sudo .*\/srv\/mcpack-/.test(line));
    expect(written).toEqual(["sudo -u mcpack-tool sh -c 'cd /srv/mcpack-tool && rm -f cert.pem && umask 077 && cat > cert.pem' < cert.pem"]);
    const script = handOut(toolLines());
    expect(script).toContain('setpriv --reuid="$1" --regid="$1" --clear-groups sh -c \'umask 077 && cat > "$0"\' "$3" < "/run/mcpack-new/$2"');
    expect(script.split('\n').filter((line) => line.startsWith('put mcpack-'))).toEqual([
      'put mcpack-gate tool-token /run/mcpack-keys/tool-token',
      'put mcpack-tool tool-token /run/mcpack-tool/token',
      'put mcpack-tool key.pem /run/mcpack-tool/key.pem',
    ]);
  });

  it('every block of the page that makes, stores or hands out a key stops at its first failure and says done at its end', () => {
    const headings = ['**Make the files, once.**', '**Make the archive,**', '**Open the archive,**', '**Then hand the files out,**', '**Then fill it,**', '**Make the Secret**', '**2. The certificate.**', '**Make the credential**'];
    for (const heading of headings) expect(pageBlock(heading), heading).toMatch(/^\( set -eu;[^|]*echo done \)\n$/);
    for (const heading of ['**The script that hands them out.**', '**The script that fills the directory:**', '**The entry script:**']) expect(pageBlock(heading), heading).toContain('\nset -eu');
  });

  it("the page's checks of the rest of the layout are five, and the service they expect is the documented one", () => {
    const checks = pageChecks();
    expect(checks.map(({ role }) => role)).toEqual(['check 1', 'check 2', 'check 3', 'check 4', 'check 5']);
    for (const { commands, prints } of checks) expect([commands.includes('#>'), prints.length > 0]).toEqual([false, true]);
    expect(page).toContain(`\nExecStart=${PAGE_COMMAND}\n`);
    expect(checks[0]!.prints[0]).toContain(`argv[]=${PAGE_COMMAND} ;`);
  });

  it('a part of the page that prints something else says which lines, and one that runs too long says so', () => {
    expect(pageProblems('echo one; echo two', ['one', 'two'], 30_000)).toEqual([]);
    expect(pageProblems('echo one; echo three', ['one', 'two'], 30_000)).toEqual(['printed: three', 'not printed: two', 'exit 0 ']);
    expect(pageProblems('echo one; exec sleep 60', ['one', 'two'], 2000)).toEqual(['timed out after 2 s, having printed:', 'one']);
  }, 60_000);

  it('the documented account is the one the job creates, and the documented URL names the address', () => {
    expect(page).toContain('sudo useradd --system --user-group --home-dir /srv/mcpack-tool --no-create-home --shell /usr/sbin/nologin mcpack-tool\n');
    expect(page).toContain(TOOL_URL);
    expect(page).not.toContain('https://localhost');
  });

  // The real accounts exist only in the job. These tests keep in it each part of the leg and the faults that prove it:
  // the self-test runs every fault of the table, and each must fail the leg at its own check.
  const provenBy = (role: string): string[] => {
    expect(job('separate-user')).toMatch(/tool-user\.ts run\n[\s\S]*tool-user\.ts self-test\n/);
    return Object.entries(FAULTS).flatMap(([name, { fails }]) => (fails[0] === role ? [name] : []));
  };

  it("TU-1 and TU-2: the job tries the gate's keys, journal and process as the tool server, and three faults must fail it", () => {
    expect(provenBy('TU-1')).toEqual(['tool-as-gate-user', 'tool-with-capabilities', 'gate-directory-open']);
  });

  it('the job starts the gate with its key file on the disk, and that must fail it', () => {
    expect(provenBy('gate')).toEqual(['key-file-on-a-disk']);
  });

  it('TU-3: the job approves a held refund on that server, and a second delivery must fail it', () => {
    expect(provenBy('TU-3')).toEqual(['delivers-twice']);
  });

  it('TU-4: the job tries the server and its port as the agent, and three faults must fail it', () => {
    expect(provenBy('TU-4')).toEqual(['server-lets-anyone-in', 'credential-asked-once', 'agent-certificate-trusted']);
  });

  it('the job checks the files, the address, the certificate and the service, with a fault for each', () => {
    expect(['code', 'address', 'cert', 'server', 'files'].map(provenBy)).toEqual([
      ['code-writable', 'service-file-writable', 'ca-writable'],
      ['url-localhost'],
      ['certificate-can-sign'],
      ['tool-may-gain-privileges'],
      ['tool-directory-open'],
    ]);
  });

  it("the job runs the page's own checks of the service, the credential, the account, the listener and the CA file, with faults for each", () => {
    expect(pageChecks().map(({ role }) => provenBy(role))).toEqual([
      ['tool-in-gate-group', 'drop-in-adds-a-group', 'drop-in-directory-writable', 'root-runs-the-tools-program', 'code-in-the-tools-directory', 'credential-in-the-service-file'],
      ['credential-copied', 'server-key-copied', 'access-list-on-the-credential', 'tool-files-on-a-disk', 'ca-key-kept'],
      ['agent-in-tool-group', 'tool-has-grant', 'agent-becomes-tool', 'agent-becomes-tool-by-doas', 'tool-has-a-password', 'container-runtime-open'],
      ['listens-everywhere', 'second-listener'],
      ['second-ca-trusted'],
    ]);
  });
});

describe.runIf(process.platform === 'linux')('a full dry run under a staging root (Linux; build first)', () => {
  it(
    "installs, then the flow and the declared program pass through MCPack's check seam; view-differs fails the flow",
    () => {
      // Never under /tmp (sticky, writable by all: the walk refuses it) nor the repository (its node_modules would be
      // walked as an ancestor's). The approver socket's path must stay within 103 bytes: a short name.
      const cache = join(homedir(), '.cache');
      mkdirSync(cache, { recursive: true });
      const stage = realpathSync(mkdtempSync(join(cache, 'msu-')));
      try {
        const install = run(shell('install-fixture.sh', '--dry-run', '--root', stage, '--node', process.execPath));
        expect(install.status, `${install.stdout}${install.stderr}`).toBe(0);
        expect(install.stdout).toContain(`install: (dry run, not run) /usr/sbin/visudo -cf ${stage}/root/mcpack-separate-user/sudoers-grant`);
        expect(install.stdout).toContain(`install: drwx------ `);
        expect(install.stdout).toMatch(/stage: the grant, for visudo: Defaults secure_path="\/usr\/bin:\/bin" \/ mcpack-agent ALL=\(mcpack-gate\) NOPASSWD: \S+\/usr\/local\/sbin\/mcpack-gate-launcher ""/);

        const flow = run(tsx('enforce-example.ts', 'run', '--leg', 'flow', '--dry-run', '--root', stage));
        expect(flow.status, flow.stdout).toBe(0);
        expect(flow.stdout).not.toMatch(/^FAIL/m);
        for (const line of [
          /^PASS {2}gate {6}copy A's startup line: MCPack: enforce mode: the separate-OS-user check passed: /m,
          /^PASS {2}approver {2}that token approving the hold: refused, self_approval \(rule AR\); nothing run$/m,
          /^PASS {2}failover {2}copy B took the approver listener/m,
          /^PASS {2}gate {6}copy B holds the drain duty: the sink holds the journal's last evidenceSeq \(\d+\) before B, the last copy, stops$/m,
          /^PASS {2}ledger {4}issue_refund inv_1002: run on approval exactly once, by copy B/m,
          /^PASS {2}auditor {3}readFileSinkRecords and verifyEvidenceChain: \d+ records from evidenceSeq 1 through the journal's last/m,
          /^PASS {2}auditor {3}21A-05's four-way argHash line on hold hold_\S+: its held, approval, authorized and completed records carry one argHash/m,
          /^PASS {2}auditor {3}mcpack journal verify --json --checkpoints: no damage, the checkpoints agree; 2 writer records/m,
          /^PASS {2}secrets {3}none of the 5 secrets appears in any of the \d+ lines the roles printed$/m,
        ]) {
          expect(flow.stdout).toMatch(line);
        }

        const fault = run(tsx('enforce-example.ts', 'run', '--leg', 'flow', '--fault', 'view-differs', '--dry-run', '--root', stage));
        expect(fault.status, fault.stdout).toBe(1);
        expect(fault.stdout).toContain("FAIL  approver  the approver's view of the hold is the sealed request");
        expect(fault.stdout).toContain('the view shows request {"tool":"counting.issue_refund","args":{"amount":2500,"invoice_id":"inv_1002"}}');

        const declared = run(tsx('enforce-example.ts', 'run', '--leg', 'declared', '--dry-run', '--root', stage));
        expect(declared.status, declared.stdout).toBe(0);
        expect(declared.stdout).toMatch(/^PASS {2}declared {2}a file writable by others in \S+ \(dry run: the script's folder\): startup refused by mode, naming it$/m);
        expect(declared.stdout).toMatch(/^PASS {2}declared {2}the startup line says upstream declared /m);
        expect(declared.stdout).toContain('PASS  declared  perl_echo through the gate: "perl says: hello from mcpack-agent"');
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    },
    SLOW_MS * 2,
  );

  it(
    "judges only the staging root: a host-like writable ancestor of Perl's folders is made right under the root, and the fault case still names the script's folder",
    () => {
      const cache = join(homedir(), '.cache');
      mkdirSync(cache, { recursive: true });
      const stage = realpathSync(mkdtempSync(join(cache, 'msu-')));
      try {
        // What GitHub's image does to /usr/share (and its like), simulated inside the root: each ancestor of the host's
        // Perl library folders already exists, writable by others. Never a chmod of a real system directory.
        const libraries = execFileSync('/usr/bin/perl', ['-MConfig', '-e', 'print "$Config{privlibexp}\n$Config{archlibexp}\n"'], { encoding: 'utf8' })
          .split('\n')
          .filter((line) => line !== '' && existsSync(line))
          .map((line) => realpathSync(line));
        expect(libraries.length).toBeGreaterThan(0);
        for (const library of libraries) {
          for (let path = dirname(library); path !== '/'; path = dirname(path)) {
            mkdirSync(join(stage, path), { recursive: true });
            chmodSync(join(stage, path), 0o777);
          }
        }
        expect(statSync(join(stage, dirname(libraries[0]!))).mode & 0o022).not.toBe(0);

        const install = run(shell('install-fixture.sh', '--dry-run', '--root', stage, '--node', process.execPath));
        expect(install.status, `${install.stdout}${install.stderr}`).toBe(0);

        // The declared program and every `code` path lie under the root, none writable by others.
        const deployment = JSON.parse(readFileSync(join(stage, 'opt/mcpack-gate/deployment.json'), 'utf8')) as { perl: { program: string; code: string[] } };
        for (const path of [deployment.perl.program, ...deployment.perl.code]) {
          expect(path.startsWith(`${stage}/`), path).toBe(true);
          for (let at = path; at !== stage; at = dirname(at)) expect(statSync(at).mode & 0o022, at).toBe(0);
        }

        const declared = run(tsx('enforce-example.ts', 'run', '--leg', 'declared', '--dry-run', '--root', stage));
        expect(declared.status, declared.stdout).toBe(0);
        expect(declared.stdout).not.toMatch(/^FAIL/m);
        expect(declared.stdout).toContain(`a file writable by others in ${stage}/opt/mcpack-perl (dry run: the script's folder): startup refused by mode, naming it`);
        expect(declared.stdout).toMatch(/^PASS {2}declared {2}the startup line says upstream declared /m);
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    },
    SLOW_MS * 2,
  );
});
