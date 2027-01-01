/**
 * The separate-user job's enforce example (plan 21A-25, tasks 2 and 3; contracts draft §1.3, §1.9, T-J4, LA, FU-14;
 * CTO notes 2 and 3): the gate installed as §1.3 says, started by an agent on another account through the one grant,
 * with an approval from a third account through a TLS-terminating proxy.
 *
 * Commands:
 * - `stage --root <dir> [--dry-run]`: the installer's file placement (install-fixture.sh runs it, then does what
 *   needs root): Node copied root-owned, the reference launcher, the gate's code with its package closure, the Perl
 *   upstream, Q3's layout (`HOME` root's 0755, the private directory the gate user's 0700: manifests, token table),
 *   the memory directories (the gate's `/run/mcpack-keys`: its keys and the upstream's secret file; the approver's
 *   own: its token), the grant, and the two test tokens the harness presents itself (root's only). With
 *   `--dry-run` the paths are under `<dir>`, the launcher is rewritten to them, and the gate's `mcpack.mjs` passes
 *   MCPack's internal check seam (account and policy reads answered as a correctly installed gate's; the path walk
 *   real, with this user's files read as root's, so the layout's own modes are judged).
 * - `run --leg <installed|flow|own-user|service|declared> [--root <dir> --dry-run] [--fault view-differs]`: one leg.
 *   On the runner (CI=true, root) the roles run as their accounts through `setpriv`; in the dry run every role is
 *   this user, the agent starts the launcher directly, and the legs that need real accounts say so and pass nothing.
 * - `--role agent -- <command> [args]` and `--role approver --url <url> --token-file <file>`: the puppets the legs start as mcpack-agent
 *   (an MCP client over stdio, driven by JSON lines) and mcpack-approver (an HTTPS client: its own token read from
 *   `--token-file`, in its memory directory; the test tokens and the proxy's certificate from its first stdin line).
 *
 * Every line any role prints is kept; at the end of a leg none may hold a secret, and no process's command line may.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { readFileSinkRecords, verifyEvidenceChain } from '@llvs/mcpack';
import type { CallerEvidenceRecord, EvidenceRecord, HoldView } from '@llvs/mcpack';
import { canonicalise, checkDelivery, checkHoldArgHashes, parseLedger } from '../../../examples/e2e/ledger.js';
import type { ExpectedDelivery } from '../../../examples/e2e/ledger.js';
import { LARGE_REFUND, LOOKUP, SMALL_REFUND, UNPLANNED_REFUND, agentOwnKeys } from '../../../examples/e2e/requests.js';
import { HEALTHY_IO_SOURCE } from '../../support/enforce.js';
import { checkDevShm } from './dev-shm.js';
import { TOOL_URL, stageTool, toolLayoutOf, KEYS_DIR } from './tool-layout.js';

// ─── Settings ──────────────────────────────────────────────────────────────────

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, '../../..');
const THIS_FILE = fileURLToPath(import.meta.url);
const TSX_LOADER = pathToFileURL(join(REPO, 'node_modules/tsx/dist/loader.mjs')).href;
const MCPACK_BIN = join(REPO, 'dist/bin/mcpack.js');
const FIXTURE_LAUNCHER = join(REPO, 'test/fixtures/enforce/mcpack-gate-launcher');
/** Every wait for another process: a minute, so a slow runner isn't a failure. */
export const WAIT_MS = 60_000;
const POLL_MS = 200;
const SHA384 = /^sha384:[0-9a-f]{96}$/;

/** What deployment.json tells the gate about identities (gate.mjs reads it; the approver here uses the same). */
export const IDENTITY = Object.freeze({
  issuer: 'https://approvers.separate-user.invalid',
  approverAudience: 'https://approver.separate-user.invalid/v0',
  mcpAudience: 'https://mcp.separate-user.invalid/mcp',
  agentPerson: 'agent-person',
});

/** The counting upstream's tools as the agent, the approver and the evidence name them; its ledger has the names without its ID. */
export const LOOKUP_TOOL = 'counting.lookup_invoice';
export const REFUND_TOOL = 'counting.issue_refund';

export const PLAN = {
  goal: 'Refund invoices inv_1001 and inv_1002 for the separate-user job',
  tools: [REFUND_TOOL],
  limits: { [REFUND_TOOL]: { max_calls: 2, max_measure: 27_500 } },
  expires_in_seconds: 600,
};

/** The view-differs self-test: the approver is shown another amount than the one that will run. */
const FAULTS = { 'view-differs': 'the approver is shown 2500 cents (the request, its display and the facts) where 25000 cents will run' } as const;
type Fault = keyof typeof FAULTS;

// ─── Layout ────────────────────────────────────────────────────────────────────

/** Where everything is: under `root` ('' on the runner). */
export interface Layout {
  readonly root: string;
  readonly node: string;
  readonly nodeLink: string;
  readonly launcher: string;
  readonly gateDir: string;
  readonly perlDir: string;
  readonly perlScript: string;
  readonly home: string;
  readonly priv: string;
  /** The gate's memory directory: the keys and the credentials it reads. */
  readonly keysDir: string;
  /** The approver's memory directory: its token. */
  readonly approverDir: string;
  readonly journal: string;
  readonly socket: string;
  readonly secretsDir: string;
  readonly grant: string;
}

export function layoutOf(root: string): Layout {
  if (/[\s'"\\$`]/.test(root)) throw new Error(`enforce-example: the root ${JSON.stringify(root)} must have no space, quote, backslash, $ or backquote`);
  const home = `${root}/srv/mcpack-gate`;
  const priv = `${home}/private`;
  return {
    root,
    node: `${root}/opt/mcpack-node/bin/node`,
    nodeLink: `${root}/usr/bin/node`,
    launcher: `${root}/usr/local/sbin/mcpack-gate-launcher`,
    gateDir: `${root}/opt/mcpack-gate`,
    perlDir: `${root}/opt/mcpack-perl`,
    perlScript: `${root}/opt/mcpack-perl/server.pl`,
    home,
    priv,
    keysDir: `${root}${KEYS_DIR}`,
    approverDir: `${root}/run/mcpack-approver`,
    journal: `${priv}/journal`,
    socket: `${priv}/journal/approver/approver.sock`,
    secretsDir: `${root}/root/mcpack-separate-user`,
    grant: root === '' ? '/etc/sudoers.d/mcpack-gate' : `${root}/etc/sudoers.d/mcpack-gate`,
  };
}

const DISABLE_SIGUSR1 = '--disable-sigusr1';
/** Node's own list of the options it knows: 22.13.0 doesn't have `--disable-sigusr1`. */
const KNOWS_DISABLE_SIGUSR1 = process.allowedNodeEnvironmentFlags.has(DISABLE_SIGUSR1);
/**
 * The fixture launcher (the signed draft's text) with the Node option the reference launcher of the enforce page adds,
 * where this Node has it.
 */
export function withNodeFlags(fixture: string, knows: boolean = KNOWS_DISABLE_SIGUSR1): string {
  if (!knows) return fixture;
  if (fixture.split('/usr/bin/node ').length !== 2) throw new Error("enforce-example: the fixture launcher doesn't run /usr/bin/node exactly once");
  return fixture.replace('/usr/bin/node ', `/usr/bin/node ${DISABLE_SIGUSR1} `);
}

/** The fixture launcher with the line the reference launcher of the enforce page adds: no core dumps, the servers it starts included. */
export function withNoCoreDumps(fixture: string): string {
  if (fixture.split('\numask 077\n').length !== 2) throw new Error("enforce-example: the fixture launcher doesn't set umask 077 exactly once");
  return fixture.replace('\numask 077\n', '\numask 077\nulimit -c 0\n');
}

/** The fixture launcher, its paths under `root` (unchanged when `root` is ''). Each path must be replaced exactly once. */
export function launcherText(fixture: string, root: string): string {
  if (root === '') return fixture;
  let text = fixture;
  for (const [from, to] of [
    ['HOME=/srv/mcpack-gate ', `HOME=${root}/srv/mcpack-gate `],
    ['cd /srv/mcpack-gate ', `cd ${root}/srv/mcpack-gate `],
    [' /usr/bin/node ', ` ${root}/usr/bin/node `],
    [' /opt/mcpack-gate/gate.mjs', ` ${root}/opt/mcpack-gate/gate.mjs`],
  ] as const) {
    if (text.split(from).length !== 2) throw new Error(`enforce-example: the fixture launcher doesn't hold ${JSON.stringify(from)} exactly once`);
    text = text.replace(from, to);
  }
  return text;
}

/**
 * The dry run's `mcpack.mjs`: the package, with `createMCPackProxy` passing MCPack's internal check seam. The account
 * and policy reads answer as a correctly installed gate's (test/support/enforce.ts); the launch facts and the path walk
 * are read from the system, a file of this user's outside the private directories read as root's.
 */
export function dryShim(...privateDirs: readonly string[]): string {
  return `// The separate-user harness's dry run only (enforce-example.ts writes it): never installed on the runner.
import { startProxy } from './node_modules/@llvs/mcpack/dist/proxy.js';
import { systemLstat } from './node_modules/@llvs/mcpack/dist/enforce/walk.js';
export { fileKeyProvider } from '@llvs/mcpack';
const HEALTHY = ${HEALTHY_IO_SOURCE};
const ME = process.getuid();
const PRIVATE = ${JSON.stringify(privateDirs)};
const isPrivate = (path) => PRIVATE.some((dir) => path === dir || path.startsWith(dir + '/'));
const { launch: _launch, scriptIsFile: _script, lstat: _lstat, readdir: _readdir, commandHeader: _header, pathFacts: _facts, ...accounts } = HEALTHY;
const seam = Object.freeze({
  ...accounts,
  pathFacts: { platform: 'linux', wsl: false, uid: ME },
  lstat: (path) => {
    const stat = systemLstat(path);
    return 'error' in stat || stat.uid !== ME || isPrivate(path) ? stat : { ...stat, uid: 0 };
  },
});
export const createMCPackProxy = (config) => startProxy(config, { enforceIo: seam });
`;
}

/**
 * The packages the gate needs from the repository's node_modules, closed over their dependencies: the top-level
 * names to copy (a dependency nested under a package is copied with it).
 */
export function packageClosure(repo: string, roots: readonly string[]): readonly string[] {
  const top = join(repo, 'node_modules');
  const names = new Set<string>();
  const visited = new Set<string>();
  const locate = (from: string, name: string): string | undefined => {
    for (let dir = from; ; dir = dirname(dir)) {
      const candidate = join(dir, 'node_modules', name);
      if (existsSync(join(candidate, 'package.json'))) return candidate;
      if (dir === repo || dir === dirname(dir)) return undefined;
    }
  };
  const visit = (dir: string): void => {
    if (visited.has(dir)) return;
    visited.add(dir);
    const rel = relative(top, dir);
    if (!rel.startsWith('..') && !rel.split(sep).includes('node_modules')) names.add(rel.split(sep).join('/'));
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
    const optional = new Set(Object.keys(pkg.optionalDependencies ?? {}));
    for (const name of new Set([...Object.keys(pkg.dependencies ?? {}), ...optional])) {
      const found = locate(dir, name);
      if (found === undefined) {
        if (optional.has(name)) continue;
        throw new Error(`enforce-example: ${name}, a dependency of ${relative(repo, dir)}, isn't installed`);
      }
      visit(found);
    }
  };
  for (const name of roots) {
    const found = locate(repo, name);
    if (found === undefined) throw new Error(`enforce-example: ${name} isn't installed (run npm ci)`);
    visit(found);
  }
  return [...names].sort();
}

/** Every directory 0755 and every file 0644 (0755 when any execute bit was set): root's code, writable by no one else. */
function normaliseModes(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      chmodSync(path, 0o755);
      normaliseModes(path);
    } else {
      chmodSync(path, (lstatSync(path).mode & 0o111) === 0 ? 0o644 : 0o755);
    }
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const newToken = (): string => randomBytes(32).toString('base64url');

/** The tokens only the harness presents, which the gate holds as digests: root's only (0600 in a 0700 directory). */
type TestTokens = Pick<Secrets, 'agentMcp' | 'self'>;

/** Every secret of a run: what no log line may hold. */
interface Secrets {
  readonly approver: string;
  readonly agentMcp: string;
  readonly self: string;
  readonly upstream: string;
  /** The credential of the tool server that runs as its own user. */
  readonly tool: string;
}

function mcpackSync(args: readonly string[]): string {
  return execFileSync(process.execPath, [MCPACK_BIN, ...args], { encoding: 'utf8', timeout: WAIT_MS });
}

/** The Perl interpreter's own library folders (privlib, archlib and Debian's perl-base), resolved: the declared `code`. */
function perlLibraries(): readonly string[] {
  const printed = execFileSync('/usr/bin/perl', ['-MConfig', '-e', 'print "$Config{privlibexp}\\n$Config{archlibexp}\\n"; print "$_\\n" for grep { m{/perl-base$} } @INC'], {
    encoding: 'utf8',
  });
  const dirs = printed
    .split('\n')
    .filter((line) => line !== '' && existsSync(line))
    .map((line) => realpathSync(line));
  return [...new Set(dirs)];
}

/** The counting upstream and the files it imports from examples/e2e: all of them go into the gate's code. */
export const UPSTREAM_FILES = ['counting-upstream.mjs', 'counting-tools.mjs'] as const;

/** `stage`: everything install-fixture.sh places that needs no root. Prints what it wrote; never a secret. */
function stage(root: string, dry: boolean): void {
  const at = dry ? realpathSync(root) : '';
  const layout = layoutOf(at);
  const say = (line: string): void => void process.stdout.write(`stage: ${line}\n`);
  const dir = (path: string, mode: number): void => {
    mkdirSync(path, { recursive: true, mode });
    chmodSync(path, mode);
  };

  // Node, root-owned, where the launcher's /usr/bin/node leads: command[0] is this resolved path.
  dir(dirname(layout.node), 0o755);
  for (let path = dirname(layout.node); path !== `${at}/opt`; path = dirname(path)) chmodSync(path, 0o755);
  copyFileSync(realpathSync(process.execPath), layout.node);
  chmodSync(layout.node, 0o755);
  dir(dirname(layout.nodeLink), 0o755);
  if (existsSync(layout.nodeLink) || lstatOrUndefined(layout.nodeLink) !== undefined) {
    say(`replacing ${layout.nodeLink} (was ${lstatSync(layout.nodeLink).isSymbolicLink() ? 'a link' : 'a file'})`);
    rmSync(layout.nodeLink, { force: true });
  }
  symlinkSync(layout.node, layout.nodeLink);
  say(`Node ${process.version}: ${layout.node}, linked from ${layout.nodeLink}`);

  // The reference launcher (§1.3).
  dir(dirname(layout.launcher), 0o755);
  writeFileSync(layout.launcher, launcherText(withNodeFlags(withNoCoreDumps(readFileSync(FIXTURE_LAUNCHER, 'utf8'))), at), { mode: 0o755 });
  chmodSync(layout.launcher, 0o755);
  say(`the reference launcher: ${layout.launcher}`);

  // The gate's code: gate.mjs, its import shim, the counting upstream's files, and the package closure.
  rmSync(layout.gateDir, { recursive: true, force: true });
  dir(layout.gateDir, 0o755);
  copyFileSync(join(HERE, 'gate.mjs'), join(layout.gateDir, 'gate.mjs'));
  for (const name of UPSTREAM_FILES) copyFileSync(join(REPO, 'examples/e2e', name), join(layout.gateDir, name));
  writeFileSync(join(layout.gateDir, 'mcpack.mjs'), dry ? dryShim(layout.priv, layout.keysDir) : "export { createMCPackProxy, fileKeyProvider } from '@llvs/mcpack';\n");
  const modules = join(layout.gateDir, 'node_modules');
  const closure = packageClosure(REPO, ['@modelcontextprotocol/server', '@modelcontextprotocol/client']);
  for (const name of closure) cpSync(join(REPO, 'node_modules', name), join(modules, name), { recursive: true, verbatimSymlinks: true });
  const own = join(modules, '@llvs/mcpack');
  mkdirSync(own, { recursive: true });
  for (const name of ['package.json', 'LICENSE', 'README.md', 'dist']) cpSync(join(REPO, name), join(own, name), { recursive: true });
  normaliseModes(layout.gateDir);
  say(`the gate's code: ${layout.gateDir} (gate.mjs, ${UPSTREAM_FILES.join(', ')}, ${dry ? "mcpack.mjs with MCPack's check seam (dry run)" : 'mcpack.mjs'}; node_modules: @llvs/mcpack and ${closure.join(', ')})`);

  // The declared program's script.
  rmSync(layout.perlDir, { recursive: true, force: true });
  dir(layout.perlDir, 0o755);
  copyFileSync(join(HERE, 'perl-upstream.pl'), layout.perlScript);
  chmodSync(layout.perlScript, 0o644);
  let perlProgram = '/usr/bin/perl';
  let perlCode = [layout.perlDir, ...perlLibraries()];
  if (dry) {
    // The dry run judges the staging root alone, never the host's modes (21A-fix9): the program and each library
    // folder get a stand-in under the root, at the same path (the check seam reads a file of this user's there as
    // root's). The interpreter still runs from its own place with its own libraries; only what is declared moves.
    perlProgram = `${at}/usr/bin/perl`;
    dir(dirname(perlProgram), 0o755);
    rmSync(perlProgram, { force: true });
    copyFileSync(realpathSync('/usr/bin/perl'), perlProgram);
    chmodSync(perlProgram, 0o755);
    const standIns = perlLibraries().map((library) => `${at}${library}`);
    for (const standIn of standIns) {
      dir(standIn, 0o755);
      for (let path = dirname(standIn); path !== at; path = dirname(path)) chmodSync(path, 0o755);
    }
    perlCode = [layout.perlDir, ...standIns];
  }
  say(`the declared program: ${perlProgram} ${layout.perlScript}; its code: ${perlCode.join(', ')}`);

  // Q3: HOME root's (0755); the private directory the gate user's (0700), and everything in it 0600.
  dir(layout.home, 0o755);
  rmSync(layout.priv, { recursive: true, force: true });
  dir(layout.priv, 0o700);
  const privateFile = (name: string, text: string): string => {
    const path = join(layout.priv, name);
    writeFileSync(path, text, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  };
  // The memory directories (install-fixture.sh makes them and checks their file system): what an earlier run left is
  // removed, never the directory, which may be a mount.
  dir(layout.keysDir, 0o700);
  dir(layout.approverDir, 0o700);
  const secretFile = (path: string, value?: string): void => {
    rmSync(path, { force: true });
    if (value === undefined) return;
    writeFileSync(path, `${value}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  };
  secretFile(join(layout.keysDir, 'keys.json'));
  const flowManifest = privateFile('manifest-flow.json', readFileSync(join(REPO, 'examples/e2e/manifest.json'), 'utf8'));
  const pins = JSON.parse(mcpackSync(['manifest', 'pins', '--upstream', 'perl', '--json', '--', perlProgram, layout.perlScript])) as { tools: unknown[] };
  const perlManifest = privateFile(
    'manifest-perl.json',
    `${JSON.stringify(
      {
        mcpackManifest: 1,
        deployment: { id: 'mcpack-separate-user-perl', generation: 1 },
        evidence: { profile: 'facts' },
        rulebook: { version: 1, planApproverRole: 'finance', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 600 } }, tools: { 'perl.perl_echo': { needsPlan: false, sideEffects: 'none' } } },
        tools: pins.tools,
      },
      null,
      2,
    )}\n`,
  );
  const secrets = { approver: newToken(), agentMcp: newToken(), self: newToken(), upstream: newToken() };
  privateFile(
    'tokens.json',
    `${JSON.stringify(
      {
        [sha256(secrets.approver)]: { audience: IDENTITY.approverAudience, subject: 'mcpack-approver', person: 'approver-person' },
        [sha256(secrets.agentMcp)]: { audience: IDENTITY.mcpAudience, subject: 'mcpack-agent', person: IDENTITY.agentPerson },
        [sha256(secrets.self)]: { audience: IDENTITY.approverAudience, subject: 'agent-approver', person: IDENTITY.agentPerson },
      },
      null,
      2,
    )}\n`,
  );
  say(`the private directory: ${layout.priv} (manifest-flow.json, manifest-perl.json, tokens.json: SHA-256 digests only)`);
  secretFile(join(layout.keysDir, 'upstream-token'), secrets.upstream);
  secretFile(join(layout.approverDir, 'approver.token'), secrets.approver);
  say(`the memory directories: ${layout.keysDir} (upstream-token), ${layout.approverDir} (approver.token)`);

  // The tool server that runs as its own user (21B §6.3), and its deployment's manifest: the same tools and rules.
  const tool = toolLayoutOf(at);
  const toolPackages = packageClosure(REPO, ['@modelcontextprotocol/server', '@modelcontextprotocol/node']);
  stageTool(at, { repo: REPO, node: layout.node, packages: toolPackages, normaliseModes });
  const example = JSON.parse(readFileSync(flowManifest, 'utf8')) as Record<string, unknown>;
  const toolManifest = privateFile('manifest-tool.json', `${JSON.stringify({ ...example, deployment: { id: 'mcpack-separate-user-tool', generation: 1 } }, null, 2)}\n`);
  say(`the tool server as its own user: ${tool.code} (its code), ${tool.data} (its certificate), ${tool.memory} (its key and credential, in memory), ${tool.unit}, ${tool.ca}`);

  const hashOf = (file: string): string => mcpackSync(['manifest', 'hash', file]).trim();
  const deployment = {
    profile: 'flow',
    private: layout.priv,
    keys: layout.keysDir,
    identity: IDENTITY,
    launcher: {
      wrapper: layout.launcher,
      cwd: layout.home,
      command: [layout.node, ...(KNOWS_DISABLE_SIGUSR1 ? [DISABLE_SIGUSR1] : []), join(layout.gateDir, 'gate.mjs')],
      env: { PATH: '/usr/bin:/bin', HOME: layout.home },
    },
    flow: { manifestHash: hashOf(flowManifest) },
    tool: { manifestHash: hashOf(toolManifest), url: TOOL_URL },
    perl: { manifestHash: hashOf(perlManifest), program: perlProgram, script: layout.perlScript, code: perlCode },
  };
  writeFileSync(join(layout.gateDir, 'deployment.json'), `${JSON.stringify(deployment, null, 2)}\n`, { mode: 0o644 });
  say(`deployment.json: profile flow, manifests ${deployment.flow.manifestHash.slice(0, 19)}… and ${deployment.perl.manifestHash.slice(0, 19)}…`);

  // The tokens only the harness presents, and the grant (§1.3) for install-fixture.sh to check with visudo and install.
  dir(layout.secretsDir, 0o700);
  writeFileSync(join(layout.secretsDir, 'secrets.json'), `${JSON.stringify({ agentMcp: secrets.agentMcp, self: secrets.self } satisfies TestTokens)}\n`, { mode: 0o600 });
  chmodSync(join(layout.secretsDir, 'secrets.json'), 0o600);
  const grant = [
    "# The separate-user job's one grant (contracts draft §1.3): mcpack-agent runs the launcher as mcpack-gate, with no argument.",
    'Defaults secure_path="/usr/bin:/bin"',
    `mcpack-agent ALL=(mcpack-gate) NOPASSWD: ${layout.launcher} ""`,
    '',
  ].join('\n');
  writeFileSync(join(layout.secretsDir, 'sudoers-grant'), grant, { mode: 0o440 });
  say(`the grant, for visudo: ${grant.split('\n').slice(1, 3).join(' / ')}`);
}

export function lstatOrUndefined(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

// ─── The puppets ───────────────────────────────────────────────────────────────

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : messageOf(error);
};
const emit = (value: unknown): void => void process.stdout.write(`${JSON.stringify(value)}\n`);

/** The agent: an MCP client of the command it starts (the gate, through sudo or otherwise), driven by JSON lines. */
async function agentRole(command: string, args: readonly string[]): Promise<number> {
  const transport = new StdioClientTransport({ command, args: [...args], env: { PATH: '/usr/bin:/bin' }, stderr: 'inherit' });
  const client = new Client({ name: 'mcpack-separate-user-agent', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
  try {
    await client.connect(transport, { timeout: WAIT_MS });
  } catch (error) {
    emit({ event: 'connect-failed', error: messageOf(error) });
    await transport.close().catch(() => undefined);
    return 0;
  }
  emit({ event: 'connected' });
  for await (const line of createInterface({ input: process.stdin })) {
    let request: { id: number; op: string; name?: string; arguments?: Record<string, unknown>; meta?: Record<string, unknown> };
    try {
      request = JSON.parse(line) as typeof request;
    } catch {
      continue;
    }
    const { id, op } = request;
    try {
      if (op === 'list') emit({ id, ok: true, result: await client.listTools() });
      else if (op === 'call') {
        const params = { name: request.name!, arguments: request.arguments ?? {}, ...(request.meta === undefined ? {} : { _meta: request.meta }) };
        emit({ id, ok: true, result: await client.callTool(params, { timeout: WAIT_MS }) });
      } else if (op === 'close') {
        await client.close();
        emit({ id, ok: true });
        break;
      } else emit({ id, ok: false, error: `unknown op ${op}` });
    } catch (error) {
      emit({ id, ok: false, error: messageOf(error) });
    }
  }
  return 0;
}

/** One HTTPS request to the proxy: the certificate pinned as the only CA. */
function httpsJson(base: string, method: string, path: string, body: unknown, bearer: string, ca: string): Promise<{ status: number; json: unknown }> {
  return new Promise((resolvePromise, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const headers: Record<string, string> = { authorization: `Bearer ${bearer}`, accept: 'application/json' };
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const req = httpsRequest(new URL(path, base), { method, headers, ca, agent: false, timeout: 30_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = JSON.parse(text) as unknown;
        } catch {
          json = { unparsed: text.slice(0, 200) };
        }
        resolvePromise({ status: res.statusCode ?? 0, json });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

/** The approver: HTTPS to the proxy, with its own token from `tokenFile`. Its first stdin line is `{ ca, tokens }`; then `{ id, method, path, body?, token }` lines. */
async function approverRole(base: string, tokenFile: string): Promise<number> {
  const own = readFileSync(tokenFile, 'utf8').trim();
  let setup: { ca: string; tokens: Record<string, string> } | undefined;
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line) as { id: number; method: string; path: string; body?: unknown; token: string } & typeof setup;
    if (setup === undefined) {
      const given = message as unknown as { ca: string; tokens: Record<string, string> };
      setup = { ca: given.ca, tokens: { ...given.tokens, approver: own } };
      emit({ event: 'ready' });
      continue;
    }
    const { id, method, path, body, token } = message as { id: number; method: string; path: string; body?: unknown; token: string };
    const bearer = setup.tokens[token];
    if (bearer === undefined) {
      emit({ id, ok: false, error: `no token named ${token}` });
      continue;
    }
    try {
      emit({ id, ok: true, ...(await httpsJson(base, method, path, body, bearer, setup.ca)) });
    } catch (error) {
      emit({ id, ok: false, error: codeOf(error) });
    }
  }
  return 0;
}

// ─── The orchestrator's helpers ────────────────────────────────────────────────

export class CheckFailed extends Error {}

/** Everything any role printed, and this run's own lines: scanned for secrets at the end. */
const LOGS: string[] = [];
const SUMMARY: string[] = [];

export const out = (line: string): void => {
  LOGS.push(line);
  process.stdout.write(`${line}\n`);
};

export function check(ok: boolean, role: string, what: string, detail = ''): asserts ok {
  out(`${ok ? 'PASS' : 'FAIL'}  ${role.padEnd(9)} ${what}`);
  SUMMARY.push(`- ${ok ? 'PASS' : '**FAIL**'} ${role}: ${what.replaceAll('|', '\\|')}`);
  if (!ok) {
    if (detail !== '') for (const line of detail.split('\n')) out(`      ${line}`);
    throw new CheckFailed(what);
  }
}

export function note(role: string, what: string): void {
  out(`NOTE  ${role.padEnd(9)} ${what}`);
  SUMMARY.push(`- NOTE ${role}: ${what.replaceAll('|', '\\|')}`);
}

export async function until(ready: () => boolean | Promise<boolean>, ms = WAIT_MS): Promise<boolean> {
  const start = performance.now();
  for (;;) {
    if (await ready()) return true;
    if (performance.now() - start > ms) return false;
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}

export interface Reply {
  readonly id?: number;
  readonly ok?: boolean;
  readonly error?: string;
  readonly event?: string;
  readonly result?: unknown;
  readonly status?: number;
  readonly json?: unknown;
}

/** A child process the leg drives: its lines kept (and printed with its name), JSON replies matched by ID. */
export class Proc {
  readonly out: string[] = [];
  readonly err: string[] = [];
  readonly replies: Reply[] = [];
  readonly exited: Promise<number | null>;
  private readonly child: ChildProcess;
  private readonly waiting = new Map<number, (reply: Reply) => void>();
  private next = 1;
  exitCode: number | null | undefined;

  constructor(
    readonly name: string,
    argv: readonly string[],
    private readonly quietOut = false,
  ) {
    this.child = spawn(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], cwd: '/' });
    // A write to a process that has exited is that process's failure, reported by the check that waits for it.
    this.child.stdin!.on('error', () => undefined);
    createInterface({ input: this.child.stdout! }).on('line', (line) => {
      this.out.push(line);
      LOGS.push(line);
      let reply: Reply | undefined;
      try {
        reply = JSON.parse(line) as Reply;
      } catch {
        reply = undefined;
      }
      if (reply !== undefined && typeof reply === 'object' && reply !== null) {
        this.replies.push(reply);
        if (typeof reply.id === 'number') this.waiting.get(reply.id)?.(reply);
        if (reply.event !== undefined) process.stdout.write(`  [${this.name}] ${line}\n`);
      } else if (!this.quietOut) process.stdout.write(`  [${this.name}] ${line}\n`);
    });
    createInterface({ input: this.child.stderr! }).on('line', (line) => {
      this.err.push(line);
      LOGS.push(line);
      process.stdout.write(`  [${this.name}!] ${line}\n`);
    });
    this.exited = new Promise((done) => {
      this.child.once('exit', (code) => {
        this.exitCode = code;
        done(code);
      });
      this.child.once('error', () => done(null));
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  writeLine(value: unknown): void {
    this.child.stdin!.write(`${JSON.stringify(value)}\n`);
  }

  request(op: Record<string, unknown>, ms = WAIT_MS): Promise<Reply> {
    const id = this.next++;
    return new Promise((done) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        done({ id, ok: false, error: `no answer within ${ms} ms` });
      }, ms);
      this.waiting.set(id, (reply) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        done(reply);
      });
      this.writeLine({ ...op, id });
    });
  }

  async waitFor(stream: 'out' | 'err', test: (line: string) => boolean, ms = WAIT_MS): Promise<string | undefined> {
    let found: string | undefined;
    await until(() => {
      found = this[stream].find(test);
      return found !== undefined || this.exitCode !== undefined;
    }, ms);
    return found ?? this[stream].find(test);
  }

  event(name: string, ms = WAIT_MS): Promise<Reply | undefined> {
    return until(() => this.replies.some((reply) => reply.event !== undefined) || this.exitCode !== undefined, ms).then(() =>
      this.replies.find((reply) => reply.event === name || (reply.event !== undefined && name === '*')),
    );
  }

  endInput(): void {
    if (!this.child.stdin!.destroyed) this.child.stdin!.end();
  }

  /** Waits for the exit; past `ms`, SIGTERM, then SIGKILL. */
  async stop(ms = WAIT_MS): Promise<number | null> {
    const timer = setTimeout(() => this.child.kill('SIGTERM'), ms);
    const killer = setTimeout(() => this.child.kill('SIGKILL'), ms + 5_000);
    const code = await this.exited;
    clearTimeout(timer);
    clearTimeout(killer);
    return code;
  }

  kill(): void {
    if (this.exitCode === undefined) this.child.kill('SIGKILL');
  }
}

export type Account = 'root' | 'mcpack-gate' | 'mcpack-tool' | 'mcpack-agent' | 'mcpack-approver';

export interface Ctx {
  readonly layout: Layout;
  readonly dry: boolean;
  readonly fault: Fault | undefined;
  readonly secrets: Secrets;
  /** The Node the roles run with: the installed one on the runner. */
  readonly node: string;
  readonly procs: Proc[];
}

/** An argument list run as `account`: through setpriv with a cleared environment on the runner; as this user in the dry run. */
export function asAccount(ctx: Ctx, account: Account, argv: readonly string[]): string[] {
  const env = ['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'HOME=/'];
  if (ctx.dry || account === 'root') return [...env, ...argv];
  return ['/usr/bin/setpriv', `--reuid=${account}`, `--regid=${account}`, '--init-groups', '--', ...env, ...argv];
}

export function startProc(ctx: Ctx, name: string, account: Account, argv: readonly string[], quietOut = false): Proc {
  const proc = new Proc(name, asAccount(ctx, account, argv), quietOut);
  ctx.procs.push(proc);
  return proc;
}

/** This file run as a role, under tsx's loader. */
const roleArgv = (ctx: Ctx, args: readonly string[]): string[] => [ctx.node, '--import', TSX_LOADER, THIS_FILE, ...args];

/** An agent copy through the grant: `sudo -n -u mcpack-gate <launcher>` as mcpack-agent (the dry run: the launcher itself). */
export function startAgentThroughGrant(ctx: Ctx, name: string): Proc {
  const command = ctx.dry ? [ctx.layout.launcher] : ['/usr/bin/sudo', '-n', '-u', 'mcpack-gate', ctx.layout.launcher];
  return startProc(ctx, name, 'mcpack-agent', roleArgv(ctx, ['--role', 'agent', '--', ...command]), true);
}

interface ToolResult {
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
  readonly isError?: boolean;
}
export const resultOf = (reply: Reply): ToolResult => (reply.ok === true ? ((reply.result ?? {}) as ToolResult) : { isError: true, content: [{ type: 'text', text: `(client error) ${reply.error ?? '?'}` }] });
export const textOf = (result: ToolResult): string => result.content?.find((part) => part.type === 'text')?.text ?? '';
export function bodyOf(result: ToolResult): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(textOf(result));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
const sameJson = (value: unknown, expected: string): boolean => {
  try {
    return canonicalise(value) === expected;
  } catch {
    return false;
  }
};

/** A gate's own lines (gate.mjs) and MCPack's startup line, as one agent copy's stderr shows them. */
interface Started {
  readonly pid: number;
  readonly copy: { mode: string; enforcement: { checked: boolean; failed: string[] } };
  readonly startupLine: string;
}

export async function gateStarted(proc: Proc, label: string): Promise<Started> {
  const ready = await proc.waitFor('err', (line) => line.startsWith('su-gate: ready pid ') || line.startsWith("su-gate: didn't start"));
  check(ready?.startsWith('su-gate: ready pid ') === true, 'gate', `${label}: started (${proc.name})`, proc.err.join('\n'));
  const metric = await proc.waitFor('err', (line) => line.startsWith('su-gate: metrics().copy '));
  const copy = JSON.parse(metric!.slice('su-gate: metrics().copy '.length)) as Started['copy'];
  const startupLine = proc.err.find((line) => /^MCPack: (enforce mode|watch mode)/.test(line)) ?? '';
  return { pid: Number(ready.slice('su-gate: ready pid '.length)), copy, startupLine };
}

/**
 * The last evidenceSeq the journal holds, as `mcpack journal verify --json` reads it (complete batches only; it
 * reads and is safe while copies run), or undefined when it holds none or can't be read.
 */
export function journalEvidenceLast(journal: string): number | undefined {
  const run = spawnSync(process.execPath, [MCPACK_BIN, 'journal', 'verify', journal, '--json'], { encoding: 'utf8', timeout: WAIT_MS });
  try {
    const last = (JSON.parse(run.stdout) as { evidenceSeq?: { last?: unknown } | null }).evidenceSeq?.last;
    return typeof last === 'number' ? last : undefined;
  } catch {
    return undefined;
  }
}

/** The last evidenceSeq the file sink in `dir` holds (a write in progress, its torn tail, left out), or undefined. */
export async function sinkEvidenceLast(dir: string): Promise<number | undefined> {
  try {
    const last = (await readFileSinkRecords(dir)).at(-1) as { evidenceSeq?: unknown } | undefined;
    return typeof last?.evidenceSeq === 'number' ? last.evidenceSeq : undefined;
  } catch {
    return undefined;
  }
}

// ─── /proc ─────────────────────────────────────────────────────────────────────

interface ProcInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly cmdline: string;
  readonly environ: readonly string[] | undefined;
}

function processes(): readonly ProcInfo[] {
  const found: ProcInfo[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = readFileSync(`/proc/${name}/status`, 'utf8');
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1] ?? -1);
      const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ');
      let environ: string[] | undefined;
      try {
        environ = readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').filter((entry) => entry !== '');
      } catch {
        environ = undefined;
      }
      found.push({ pid: Number(name), ppid, cmdline, environ });
    } catch {
      // Gone, or not ours to read.
    }
  }
  return found;
}

const secretValues = (ctx: Ctx): readonly [string, string][] => Object.entries(ctx.secrets);

// ─── The legs ──────────────────────────────────────────────────────────────────

export function setProfile(ctx: Ctx, profile: 'flow' | 'perl' | 'tool'): void {
  const file = join(ctx.layout.gateDir, 'deployment.json');
  const deployment = JSON.parse(readFileSync(file, 'utf8')) as { profile: string };
  deployment.profile = profile;
  writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);
}

/** `installed`: the layout through `mcpack enforce check`, credential files below `/dev/shm`, the launcher's refusal of arguments, and the grant's limits. */
async function legInstalled(ctx: Ctx): Promise<void> {
  const { layout } = ctx;
  const args = [
    'enforce',
    'check',
    ...(ctx.dry ? [] : ['--gate-user', 'mcpack-gate']),
    '--journal',
    layout.journal,
    '--keys',
    join(layout.keysDir, 'keys.json'),
    '--manifest',
    join(layout.priv, 'manifest-flow.json'),
    '--wrapper',
    layout.launcher,
    '--script',
    join(layout.gateDir, 'gate.mjs'),
    '--upstream-code',
    layout.gateDir,
    '--path',
    join(layout.priv, 'tokens.json'),
    '--json',
  ];
  if (ctx.dry) {
    note('installed', 'dry run: mcpack enforce check judges real owners, and every file here is this user\'s; run on the runner');
  } else {
    // The installed command (root's Node, root's package): the check judges the Node and package that run it.
    const installed = join(layout.gateDir, 'node_modules/@llvs/mcpack/dist/bin/mcpack.js');
    const run = spawnSync(layout.node, [installed, ...args], { encoding: 'utf8', timeout: WAIT_MS, cwd: '/' });
    const checks = (JSON.parse(run.stdout || '{"checks":[]}') as { checks: { id: string; status: string; detail: string }[] }).checks;
    const of = (id: string): { status: string; detail: string } => checks.find((entry) => entry.id === id) ?? { status: 'missing', detail: '' };
    check(
      of('owner').status === 'pass' && of('mode').status === 'pass' && of('secrets').status === 'declared',
      'installed',
      `mcpack enforce check --gate-user mcpack-gate on the installed layout (journal, keys, manifest, launcher, gate.mjs, its code, the token table): owner ${of('owner').status}, mode ${of('mode').status}, secrets ${of('secrets').status} (the key file is in memory), as built, no check relaxed`,
      `exit ${String(run.status)}: ${JSON.stringify(checks)} ${run.stderr}`,
    );
    note('installed', `the same command's other checks on this runner: ${checks.map((entry) => `${entry.id} ${entry.status}`).join('; ')} (sudo: ${of('sudo').detail || 'no detail'})`);
    checkDevShm(ctx, installed, { asAccount, check });
  }

  // The launcher refuses any argument (exit 64), whoever runs it.
  const withArgument = asAccount(ctx, 'mcpack-gate', [layout.launcher, 'x']);
  const direct = spawnSync(withArgument[0]!, withArgument.slice(1), { encoding: 'utf8', timeout: WAIT_MS });
  check(direct.status === 64, 'installed', `the launcher run with an argument exits 64 (as ${ctx.dry ? 'this user' : 'mcpack-gate'})`, `exit ${String(direct.status)} ${direct.stderr}`);

  if (ctx.dry) {
    note('installed', 'dry run: the grant is not installed here; the sudo refusals run on the runner');
    return;
  }
  // The grant allows the launcher with no argument and nothing else: each of these is refused by sudo itself.
  const refusals: [string, string[]][] = [
    ['the launcher with an argument', ['/usr/bin/sudo', '-n', '-u', 'mcpack-gate', layout.launcher, 'x']],
    ['Node itself', ['/usr/bin/sudo', '-n', '-u', 'mcpack-gate', '/usr/bin/node', '-e', '0']],
    ['a shell', ['/usr/bin/sudo', '-n', '-u', 'mcpack-gate', '/bin/sh', '-c', 'id']],
    ['the launcher keeping the caller\'s environment (-E)', ['/usr/bin/sudo', '-n', '-E', '-u', 'mcpack-gate', layout.launcher]],
    ['the launcher with NODE_OPTIONS set on the command line', ['/usr/bin/sudo', '-n', '-u', 'mcpack-gate', 'NODE_OPTIONS=--require=/nonexistent', layout.launcher]],
    ['the launcher as root', ['/usr/bin/sudo', '-n', '-u', 'root', layout.launcher]],
  ];
  for (const [what, argv] of refusals) {
    const run = spawnSync('/usr/bin/setpriv', ['--reuid=mcpack-agent', '--regid=mcpack-agent', '--init-groups', '--', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', ...argv], {
      encoding: 'utf8',
      timeout: WAIT_MS,
      input: '',
    });
    check(run.status !== 0 && run.stdout === '', 'installed', `sudo refuses mcpack-agent ${what} (exit ${String(run.status)})`, `${run.stdout}${run.stderr}`);
  }
}

/** A self-signed certificate for 127.0.0.1, generated now (openssl; never written to the repository). */
export function selfSigned(): { readonly key: string; readonly cert: string } {
  const tlsDir = mkdtempSync(join(tmpdir(), 'mcpack-su-tls-'));
  try {
    execFileSync(
      '/usr/bin/openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(tlsDir, 'key.pem'), '-out', join(tlsDir, 'cert.pem')],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(join(tlsDir, 'key.pem'), 'utf8'), cert: readFileSync(join(tlsDir, 'cert.pem'), 'utf8') };
  } finally {
    rmSync(tlsDir, { recursive: true, force: true });
  }
}

type ApproverApi = (method: string, path: string, token: 'approver' | 'agentMcp' | 'self', body?: unknown) => Promise<Reply>;

/** The TLS proxy, as the gate's user, before the approver socket `socket`; and the approver, as mcpack-approver. */
export async function startApproverSide(ctx: Ctx, socket: string): Promise<{ readonly proxy: Proc; readonly approver: Proc; readonly api: ApproverApi }> {
  const { secrets } = ctx;
  const { key, cert } = selfSigned();
  check(true, 'setup', 'a TLS certificate for 127.0.0.1, generated now (openssl; never written to the repository, passed on stdin)');

  const proxy = startProc(ctx, 'proxy', 'mcpack-gate', [ctx.node, '--import', TSX_LOADER, join(HERE, 'tls-proxy.ts')]);
  proxy.writeLine({ key, cert, socketPath: socket });
  const listening = await proxy.waitFor('out', (line) => line.startsWith('tls-proxy: listening on 127.0.0.1:'));
  check(listening !== undefined, 'proxy', `the TLS proxy runs as ${ctx.dry ? 'this user' : 'mcpack-gate'}: ${listening ?? 'not listening'}; its backend is the gate's approver socket ${socket}`, proxy.out.join('\n'));
  const url = `https://127.0.0.1:${listening.slice('tls-proxy: listening on 127.0.0.1:'.length)}`;
  const approver = startProc(ctx, 'approver', 'mcpack-approver', roleArgv(ctx, ['--role', 'approver', '--url', url, '--token-file', join(ctx.layout.approverDir, 'approver.token')]), true);
  approver.writeLine({ ca: cert, tokens: { agentMcp: secrets.agentMcp, self: secrets.self } });
  check((await approver.event('ready')) !== undefined, 'approver', `the approver runs as ${ctx.dry ? 'this user' : 'mcpack-approver'}, its token in its memory directory, the test tokens and the proxy's certificate on stdin`, approver.err.join('\n'));
  const api: ApproverApi = (method, path, token, body) =>
    approver.request({ method, path, token, ...(body === undefined ? {} : { body }) });
  return { proxy, approver, api };
}

/** The flow: T-J4 (ii), LA, the approval through TLS, AP-6, the failover, the ledger and the auditor. */
async function legFlow(ctx: Ctx): Promise<void> {
  const { layout, secrets } = ctx;
  setProfile(ctx, 'flow');
  const gateUid = ctx.dry ? process.getuid!() : Number(execFileSync('/usr/bin/id', ['-u', 'mcpack-gate'], { encoding: 'utf8' }).trim());
  const ledgerFile = join(layout.priv, 'ledger.jsonl');
  // The leg counts from nothing: a journal and ledger an earlier run left (the job runs the flow twice: once for real,
  // once as the view-differs self-test) are removed first. Every copy of the earlier run has stopped by then.
  for (const path of [layout.journal, ledgerFile]) {
    if (lstatOrUndefined(path) === undefined) continue;
    rmSync(path, { recursive: true, force: true });
    note('flow', `removed ${path}, which an earlier run left: this run starts from a fresh journal and ledger`);
  }
  const ledgerText = (): string => (existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8') : '');
  const deliveries = (): number => parseLedger(ledgerText()).length;

  // ── The TLS proxy (as the gate's user) and the approver (as mcpack-approver) ──
  const { proxy, approver, api } = await startApproverSide(ctx, layout.socket);

  // ── Copy A through the grant: enforce (T-J4 (ii)) ──────────────────────────
  const a = startAgentThroughGrant(ctx, 'agent A');
  const connectedA = await a.event('*');
  check(connectedA?.event === 'connected', 'agent', `copy A: mcpack-agent connected through ${ctx.dry ? 'the launcher (dry run)' : 'sudo -n -u mcpack-gate <launcher>, the one grant'}`, `${JSON.stringify(connectedA)}\n${a.err.join('\n')}`);
  const startedA = await gateStarted(a, 'copy A');
  check(
    /^MCPack: enforce mode: the separate-OS-user check passed: /.test(startedA.startupLine) &&
      /ancestor_user pass/.test(startedA.startupLine) &&
      /owner pass \(\d+ paths?\)/.test(startedA.startupLine) &&
      /mode pass/.test(startedA.startupLine) &&
      /secrets declared/.test(startedA.startupLine) &&
      /launcher pass/.test(startedA.startupLine) &&
      /upstream pass/.test(startedA.startupLine),
    'gate',
    `copy A's startup line: ${startedA.startupLine}`,
    a.err.join('\n'),
  );
  check(
    startedA.copy.mode === 'enforce' && startedA.copy.enforcement.checked && startedA.copy.enforcement.failed.length === 0,
    'gate',
    `copy A: handle.metrics().copy is ${JSON.stringify(startedA.copy)} (mode enforce, checked, nothing failed)`,
  );
  const activeA = await a.waitFor('err', (line) => line.startsWith('su-gate: approver listener'));
  check(activeA === 'su-gate: approver listener active', 'gate', `copy A: ${activeA ?? 'no listener line'} (the journal's socket ${layout.socket})`, a.err.join('\n'));

  // ── LA: what the gate and its upstream run with ─────────────────────────────
  const procs = processes();
  const gate = procs.find((entry) => entry.pid === startedA.pid);
  const gateEnv = [...(gate?.environ ?? [])].sort();
  check(
    JSON.stringify(gateEnv) === JSON.stringify([`HOME=${layout.home}`, 'PATH=/usr/bin:/bin']),
    'LA',
    `the gate's environment is exactly PATH=/usr/bin:/bin and HOME=${layout.home} (/proc/${startedA.pid}/environ)`,
    JSON.stringify(gateEnv.map((entry) => entry.slice(0, entry.indexOf('=') + 1) + '…')),
  );
  const upstream = procs.find((entry) => entry.ppid === startedA.pid && entry.cmdline.includes('counting-upstream.mjs'));
  const upstreamEnv = [...(upstream?.environ ?? [])].sort();
  check(
    upstream !== undefined && JSON.stringify(upstreamEnv) === JSON.stringify(['PATH=/usr/bin:/bin', `UPSTREAM_TOKEN=${secrets.upstream}`]),
    'LA',
    "the upstream's environment is exactly PATH and UPSTREAM_TOKEN, its value the secret file's (secretFiles: read by the gate, given to the upstream only)",
    upstream === undefined ? 'no counting upstream under the gate' : JSON.stringify(upstreamEnv.map((entry) => entry.slice(0, entry.indexOf('=') + 1) + '…')),
  );
  const leaks = procs.flatMap((entry) =>
    secretValues(ctx).flatMap(([name, value]) => [
      ...(entry.cmdline.includes(value) ? [`process ${entry.pid}'s command line holds the ${name} secret`] : []),
      ...(entry.pid !== upstream?.pid && (entry.environ ?? []).some((pair) => pair.includes(value)) ? [`process ${entry.pid}'s environment holds the ${name} secret`] : []),
    ]),
  );
  check(leaks.length === 0, 'LA', `no secret in any of ${procs.length} processes' command lines, nor in any environment but the upstream's`, leaks.join('\n'));

  // ── The agent's calls on copy A ─────────────────────────────────────────────
  let requests = 0;
  const metaFor = (n: number): Record<string, unknown> => ({ 'example.com/note': `request ${n}`, ...agentOwnKeys(n) });
  const sentMeta = new Map<string, Record<string, unknown>>();
  const call = async (agent: Proc, name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    requests += 1;
    const meta = metaFor(requests);
    if (name === REFUND_TOOL && typeof args.invoice_id === 'string') sentMeta.set(`${args.invoice_id}:${String(args.amount)}`, meta);
    return resultOf(await agent.request({ op: 'call', name, arguments: args, meta }));
  };
  let checkBacks = 0;
  const checkBack = (agent: Proc, holdId: string, through: 'direct' | 'call_tool' = 'direct'): Promise<ToolResult> => {
    checkBacks += 1;
    return through === 'direct' ? call(agent, REFUND_TOOL, { hold_id: holdId }) : call(agent, 'call_tool', { name: REFUND_TOOL, arguments: { hold_id: holdId } });
  };

  const listed = ((resultOf(await a.request({ op: 'list' })) as { tools?: { name: string }[] }).tools ?? []).map((tool) => tool.name);
  check(JSON.stringify(listed) === JSON.stringify(['search_tools', 'declare_intent', 'call_tool']), 'agent', 'tools/list: search_tools, declare_intent, call_tool', JSON.stringify(listed));
  const lookup = await call(a, LOOKUP_TOOL, LOOKUP);
  check(lookup.isError !== true && deliveries() === 1, 'agent', `${LOOKUP_TOOL} ${LOOKUP.invoice_id}: ran, ${textOf(lookup)}`, textOf(lookup));
  const unplanned = await call(a, REFUND_TOOL, UNPLANNED_REFUND);
  check(unplanned.isError === true && textOf(unplanned).startsWith('PLAN_REQUIRED') && deliveries() === 1, 'agent', `${REFUND_TOOL} without a plan: ${textOf(unplanned).slice(0, 60)}…, nothing delivered`, textOf(unplanned));
  const plan = bodyOf(await call(a, 'declare_intent', PLAN));
  check(plan.status === 'approved' && typeof plan.plan_handle === 'string', 'agent', 'declare_intent: approved by rule', JSON.stringify(plan));
  const small = await call(a, REFUND_TOOL, { ...SMALL_REFUND, plan_handle: plan.plan_handle });
  check(small.isError !== true && deliveries() === 2, 'agent', `${REFUND_TOOL} ${SMALL_REFUND.amount} cents under the plan: ran, "${textOf(small)}"`, textOf(small));
  const held = bodyOf(await call(a, REFUND_TOOL, { ...LARGE_REFUND, plan_handle: plan.plan_handle }));
  const holdId = held.hold_id;
  check(held.status === 'held' && typeof holdId === 'string' && deliveries() === 2, 'agent', `${REFUND_TOOL} ${LARGE_REFUND.amount} cents (over 10000): held as ${String(holdId)}, nothing delivered`, JSON.stringify(held));
  const early = bodyOf(await checkBack(a, holdId));
  check(early.status === 'held' && deliveries() === 2, 'agent', 'check back before approval: still held', JSON.stringify(early));

  // ── Copy B through the grant: a second copy, standing by for the listener ──
  const b = startAgentThroughGrant(ctx, 'agent B');
  check((await b.event('*'))?.event === 'connected', 'agent', 'copy B: a second agent copy connected through the grant', b.err.join('\n'));
  const startedB = await gateStarted(b, 'copy B');
  check(
    startedB.copy.mode === 'enforce' && startedB.copy.enforcement.failed.length === 0 && /^MCPack: enforce mode: /.test(startedB.startupLine),
    'gate',
    `copy B: enforce, nothing failed; it shares copy A's journal and stands by for the approver listener`,
    b.err.join('\n'),
  );

  // ── AP-6 and rule AR through the proxy ──────────────────────────────────────
  const withMcpToken = await api('GET', '/v0/holds?status=pending', 'agentMcp');
  check(
    withMcpToken.status === 401 && (withMcpToken.json as { error?: string } | null)?.error === 'invalid_token',
    'approver',
    "the agent's MCP-audience token at the approver API: HTTP 401 invalid_token (AP-6)",
    JSON.stringify(withMcpToken),
  );
  const selfView = await api('GET', `/v0/holds/${holdId}`, 'self');
  const selfViewBody = selfView.json as HoldView | null;
  check(selfView.status === 200 && selfViewBody?.selfApproval === true, 'approver', "a token of the agent's own person, in the approver role: the view says selfApproval true", JSON.stringify(selfView).slice(0, 400));
  const selfDecision = await api('POST', `/v0/holds/${holdId}/decision`, 'self', { decision: 'approve', statementDigest: selfViewBody.statementDigest });
  check(
    (selfDecision.json as { ok?: boolean; reason?: string } | null)?.ok === false && (selfDecision.json as { reason?: string }).reason === 'self_approval' && deliveries() === 2,
    'approver',
    'that token approving the hold: refused, self_approval (rule AR); nothing run',
    JSON.stringify(selfDecision),
  );

  // ── The approver's view, through TLS ────────────────────────────────────────
  const pending = await api('GET', '/v0/holds?status=pending', 'approver');
  const pendingHolds = ((pending.json as { holds?: HoldView[] } | null)?.holds ?? []).map((hold) => hold.holdId);
  check(pending.status === 200 && pendingHolds.length === 1 && pendingHolds[0] === holdId, 'approver', `mcpack-approver over HTTPS through the proxy: GET /v0/holds?status=pending lists ${pendingHolds.join(', ')}`, JSON.stringify(pending).slice(0, 400));
  const fetched = (await api('GET', `/v0/holds/${holdId}`, 'approver')).json as HoldView | null;
  const view = ctx.fault === 'view-differs' && fetched !== null ? withOtherAmount(fetched, SMALL_REFUND.amount) : fetched;
  const heldRequest = canonicalise({ tool: REFUND_TOOL, args: LARGE_REFUND });
  check(
    view !== null &&
      view.status === 'pending' &&
      view.selfApproval === false &&
      typeof view.statementDigest === 'string' &&
      SHA384.test(view.statementDigest) &&
      sameJson(view.request, heldRequest) &&
      sameJson(JSON.parse(view.requestDisplay ?? 'null'), heldRequest) &&
      view.statement?.facts.measure === LARGE_REFUND.amount &&
      view.statement.facts.target === LARGE_REFUND.invoice_id,
    'approver',
    `the approver's view of the hold is the sealed request: ${view?.requestDisplay ?? '?'}, measure ${String(view?.statement?.facts.measure)}, target ${String(view?.statement?.facts.target)}; not a self-approval`,
    `the held request is ${heldRequest}; the view shows request ${JSON.stringify(view?.request)}, display ${String(view?.requestDisplay)}, facts ${JSON.stringify(view?.statement?.facts)}`,
  );

  // ── The failover: copy A stops; copy B takes the listener ───────────────────
  await a.request({ op: 'close' });
  const stoppedA = await a.waitFor('err', (line) => line.startsWith('su-gate: exit '));
  check(stoppedA === 'su-gate: exit 0' && a.err.some((line) => line.startsWith('su-gate: stopped (stdin ended)')), 'failover', 'copy A stops (its agent left): handle.destroy() ran, exit 0', a.err.join('\n'));
  await a.stop();
  const forwardsBefore = proxy.out.filter((line) => line.startsWith('tls-proxy: forwarded ')).length;
  let gapRefusals = 0;
  const tookOver = await until(async () => {
    if (b.err.includes('su-gate: approver listener active')) return true;
    const probe = await api('GET', '/v0/holds?status=pending', 'approver');
    if (probe.status === 502) gapRefusals += 1;
    return false;
  }, 45_000);
  check(tookOver, 'failover', `copy B took the approver listener (the socket replaced by rename); while it hadn't, ${gapRefusals} request(s) through the proxy got 502 with nothing sent`, b.err.join('\n'));
  if (!ctx.dry) {
    // The socket's directory is the gate user's, mode 0700: the agent can't list it, nor put a socket of its own there.
    const dirListing = spawnSync('/usr/bin/setpriv', ['--reuid=mcpack-agent', '--regid=mcpack-agent', '--init-groups', '--', '/usr/bin/ls', dirname(layout.socket)], { encoding: 'utf8' });
    const bind = spawnSync(
      '/usr/bin/setpriv',
      ['--reuid=mcpack-agent', '--regid=mcpack-agent', '--init-groups', '--', ctx.node, '-e', `require('net').createServer().on('error',(e)=>{console.log(e.code);process.exit(0)}).listen(${JSON.stringify(join(dirname(layout.socket), 'agent.sock'))},()=>{console.log('BOUND');process.exit(0)})`],
      { encoding: 'utf8', timeout: WAIT_MS },
    );
    check(
      dirListing.status !== 0 && bind.stdout.trim() === 'EACCES',
      'failover',
      `mcpack-agent can't list the socket's directory nor bind a socket in it (${bind.stdout.trim()}): no one but the gate's user can stand where the proxy sends tokens`,
      `ls: exit ${String(dirListing.status)} ${dirListing.stderr}; bind: ${bind.stdout}${bind.stderr}`,
    );
  }

  // ── The decision, through TLS, to copy B ───────────────────────────────────
  const decided = await api('POST', `/v0/holds/${holdId}/decision`, 'approver', { decision: 'approve', statementDigest: view!.statementDigest });
  const decidedBody = decided.json as { ok?: boolean; status?: string } | null;
  check(decidedBody?.ok === true && decidedBody.status === 'executing', 'approver', 'decide approve (bound to the statement digest), through the proxy to copy B: executing', JSON.stringify(decided));
  const repeat = (await api('POST', `/v0/holds/${holdId}/decision`, 'approver', { decision: 'approve', statementDigest: view!.statementDigest })).json as { ok?: boolean; status?: string } | null;
  check(repeat?.ok === true && (repeat.status === 'executing' || repeat.status === 'completed'), 'approver', `decide approve again: ${String(repeat?.status)}, nothing started`, JSON.stringify(repeat));
  const reversed = (await api('POST', `/v0/holds/${holdId}/decision`, 'approver', { decision: 'deny', statementDigest: view!.statementDigest })).json as { ok?: boolean; reason?: string } | null;
  check(reversed?.ok === false && reversed.reason === 'already_decided', 'approver', 'decide deny after the approval: already_decided', JSON.stringify(reversed));

  // ── Exactly once: copy B's agent checks back ───────────────────────────────
  let result = await checkBack(b, holdId);
  await until(async () => {
    if (bodyOf(result).status !== 'held') return true;
    result = await checkBack(b, holdId);
    return bodyOf(result).status !== 'held';
  });
  const stored = textOf(result);
  check(result.isError !== true && stored.startsWith(`Refunded ${LARGE_REFUND.amount} cents on ${LARGE_REFUND.invoice_id}`), 'agent', `copy B's agent checks back: the stored result, "${stored}"`, stored);
  const direct = textOf(await checkBack(b, holdId));
  const viaCallTool = textOf(await checkBack(b, holdId, 'call_tool'));
  check(direct === stored && viaCallTool === stored, 'agent', 'check back again, directly and through call_tool: the same stored result, nothing run again', `${direct} | ${viaCallTool}`);

  // ── The sink catches up before the last copy stops ─────────────────────────
  // destroy()'s final drain runs only in the copy that holds the drain duty. Copy A freed it as it stopped, and
  // copy B takes each duty at its own try: the listener may come a heartbeat or a retry before the drain, so B can
  // still stand by for the drain when its agent is done. Only the drain duty's holder sends, and B is the only copy
  // left: once the sink holds the journal's last evidenceSeq, B holds the duty, and its final drain sends any later.
  let journalAt: number | undefined;
  let sinkAt: number | undefined;
  const caughtUp = await until(async () => {
    journalAt = journalEvidenceLast(layout.journal);
    sinkAt = await sinkEvidenceLast(join(layout.journal, 'evidence'));
    return journalAt !== undefined && sinkAt === journalAt;
  });
  check(
    caughtUp,
    'gate',
    `copy B holds the drain duty: the sink holds the journal's last evidenceSeq (${String(journalAt)}) before B, the last copy, stops`,
    `the sink holds through evidenceSeq ${String(sinkAt)}, the journal through ${String(journalAt)}`,
  );

  // ── Copy B stops; the proxy's record ───────────────────────────────────────
  await b.request({ op: 'close' });
  const stoppedB = await b.waitFor('err', (line) => line.startsWith('su-gate: exit '));
  check(stoppedB === 'su-gate: exit 0', 'gate', 'copy B stops: handle.destroy() ran, exit 0', b.err.join('\n'));
  await b.stop();
  approver.endInput();
  await approver.stop();
  proxy.endInput();
  await proxy.stop();
  const forwarded = proxy.out.filter((line) => line.startsWith('tls-proxy: forwarded '));
  const elsewhere = forwarded.filter((line) => !line.endsWith(`(socket of user ${gateUid})`));
  const failedAfter = proxy.out.filter((line) => line.startsWith('tls-proxy: failed '));
  check(
    forwarded.length > forwardsBefore && elsewhere.length === 0 && failedAfter.length === 0,
    'proxy',
    `every one of the ${forwarded.length} requests the proxy forwarded went to the socket of user ${gateUid} (the gate's), checked before each; ${proxy.out.filter((line) => line.startsWith('tls-proxy: refused ')).length} refused with nothing sent`,
    [...elsewhere, ...failedAfter].join('\n'),
  );

  // ── The ledger: what the upstreams received ────────────────────────────────
  const ledger = parseLedger(ledgerText());
  const expectOnce = (expected: ExpectedDelivery): string => {
    const verdict = checkDelivery(ledger, expected);
    return verdict.ok ? '' : verdict.problem;
  };
  const heldProblem = expectOnce({ tool: 'issue_refund', arguments: LARGE_REFUND, ranOnApproval: true, callerMeta: sentMeta.get(`${LARGE_REFUND.invoice_id}:${LARGE_REFUND.amount}`) });
  check(heldProblem === '', 'ledger', `issue_refund ${LARGE_REFUND.invoice_id}: run on approval exactly once, by copy B, canonical arguments, _meta only MCPack's run keys`, heldProblem);
  const directProblems = [
    expectOnce({ tool: 'issue_refund', arguments: SMALL_REFUND, ranOnApproval: false }),
    expectOnce({ tool: 'lookup_invoice', arguments: LOOKUP, ranOnApproval: false }),
  ].filter((problem) => problem !== '');
  check(directProblems.length === 0 && ledger.length === 3, 'ledger', `issue_refund ${SMALL_REFUND.invoice_id} and lookup_invoice: delivered once each, without the agent's _meta; ${ledger.length} deliveries in all`, [...directProblems, `${ledger.length} deliveries`].join('; '));

  // ── The auditor ────────────────────────────────────────────────────────────
  const keyIds = JSON.parse(readFileSync(join(layout.secretsDir, 'key-ids.json'), 'utf8')) as { keyIds: { content: string; principal: string } };
  const records = await readFileSinkRecords(join(layout.journal, 'evidence'));
  const chain = verifyEvidenceChain(records, { setting: { alg: 'sha384', contentKeyId: keyIds.keyIds.content, principalKeyId: keyIds.keyIds.principal } });
  const evidence = records as readonly EvidenceRecord[];
  // None missing: from evidenceSeq 1 through the journal's last, not only a sink without gaps (a sink the drain
  // stopped short of the journal holds none either).
  const journalLast = journalEvidenceLast(layout.journal);
  check(
    chain.ok && evidence[0]?.evidenceSeq === 1 && chain.last?.evidenceSeq === records.length && chain.last.evidenceSeq === journalLast,
    'auditor',
    `readFileSinkRecords and verifyEvidenceChain: ${records.length} records from evidenceSeq 1 through the journal's last (mcpack journal verify), none missing, every hash recomputed (both copies wrote them)`,
    chain.ok ? `first ${String(evidence[0]?.evidenceSeq)}, last ${String(chain.last?.evidenceSeq)}; the journal's last ${String(journalLast)}` : `${chain.problem} at ${chain.index}: ${chain.message}`,
  );
  const caller = evidence.filter((record): record is CallerEvidenceRecord => 'principalKey' in record);
  const ofHold = caller.filter((record) => record.holdId === holdId);
  const tag = (record: CallerEvidenceRecord): string => `${record.phase} ${record.outcome} (${record.rulesFired.join(', ')})`;
  const first = (test: (record: CallerEvidenceRecord) => boolean): CallerEvidenceRecord | undefined => ofHold.find(test);
  const heldRecord = first((record) => record.phase === 'held' && record.rulesFired.includes('hold.threshold'));
  const selfRefusal = first((record) => record.phase === 'approval' && record.outcome === 'deny' && record.rulesFired.some((rule) => rule.endsWith('self_approval')));
  const approvals = ofHold.filter((record) => record.phase === 'approval' && record.outcome === 'allow');
  const runs = ofHold.filter((record) => record.phase === 'authorized');
  const completions = ofHold.filter((record) => record.phase === 'completed');
  const alreadyDecided = first((record) => record.phase === 'approval' && record.outcome === 'deny' && record.rulesFired.includes('approval.already_decided'));
  const [approval] = approvals;
  const [run] = runs;
  const [completion] = completions;
  const seq = (record: CallerEvidenceRecord | undefined): number => record?.evidenceSeq ?? Number.NaN;
  check(
    heldRecord !== undefined &&
      selfRefusal !== undefined &&
      approvals.length === 1 &&
      runs.length === 1 &&
      completions.length === 1 &&
      alreadyDecided !== undefined &&
      seq(heldRecord) < seq(selfRefusal) &&
      seq(selfRefusal) < seq(approval) &&
      seq(approval) < seq(run) &&
      seq(run) < seq(completion) &&
      seq(approval) < seq(alreadyDecided) &&
      approval!.approval?.approverKind === 'verified' &&
      approval!.approval.selfApproval === false &&
      approval!.approval.statementDigest === view!.statementDigest &&
      run!.rulesFired.includes('hold.run') &&
      completion!.outcome === 'allow',
    'auditor',
    `the hold's records in order: held (hold.threshold), the self-approval refused, one approval (verified, selfApproval false, the digest the approver was shown), one authorized (hold.run), one completed (allow), already_decided after`,
    JSON.stringify(ofHold.map((record) => ({ seq: record.evidenceSeq, tag: tag(record), approval: record.approval }))),
  );
  // Plan check m24: the four-way argHash line runs on a real hold, never skipped. The refusals of the hold (the
  // self-approval, already_decided) are approval records too, but no part of the request's own four.
  const hashProblem = checkHoldArgHashes(ofHold.filter((record) => !(record.phase === 'approval' && record.outcome === 'deny')));
  check(ofHold.length > 0 && hashProblem === '', 'auditor', `21A-05's four-way argHash line on hold ${holdId}: its held, approval, authorized and completed records carry one argHash (${String(heldRecord?.argHash).slice(0, 19)}…)`, hashProblem || 'no record of the hold');
  const checkBackRecords = caller.filter((record) => record.phase === 'denied' && record.rulesFired.includes('hold.check_back'));
  const planRequired = caller.filter((record) => record.phase === 'denied' && record.rulesFired.includes('plan.required'));
  const policies = new Set(evidence.map((record) => record.policyHash));
  check(
    checkBackRecords.length === checkBacks &&
      planRequired.length === 1 &&
      caller.filter((record) => record.tool === REFUND_TOOL || record.tool === LOOKUP_TOOL).every((record) => record.upstream === 'counting') &&
      policies.size === 1,
    'auditor',
    `denied (hold.check_back) for each of the ${checkBacks} check-backs; denied (plan.required) for the call with no plan; every tool record names upstream counting; one policyHash throughout`,
    `${checkBackRecords.length} check-back records, ${planRequired.length} plan.required, ${policies.size} policy hashes`,
  );
  const verify = spawnSync(process.execPath, [MCPACK_BIN, 'journal', 'verify', layout.journal, '--json', '--checkpoints', join(layout.journal, 'evidence', 'checkpoints.jsonl')], { encoding: 'utf8', timeout: WAIT_MS });
  const verified = JSON.parse(verify.stdout || '{}') as { damage?: unknown; checkpoints?: { divergence?: unknown; count?: number }; writers?: { writer: number; mode: string; enforcement: { checked: boolean; failed: string[] } | null }[] };
  const writers = verified.writers ?? [];
  check(
    verify.status === 0 && verified.damage === null && verified.checkpoints?.divergence === null && writers.length >= 2 && writers.every((w) => w.mode === 'enforce' && w.enforcement?.checked === true && w.enforcement.failed.length === 0),
    'auditor',
    `mcpack journal verify --json --checkpoints: no damage, the checkpoints agree; ${writers.length} writer records (copies A and B), each mode enforce, failed none`,
    `exit ${String(verify.status)}: ${verify.stdout.slice(0, 600)} ${verify.stderr}`,
  );
  const text = spawnSync(process.execPath, [MCPACK_BIN, 'journal', 'verify', layout.journal], { encoding: 'utf8', timeout: WAIT_MS });
  for (const line of text.stdout.split('\n').filter((entry) => entry.startsWith('writer: '))) out(`  [journal verify] ${line}`);
}

/** The view-differs self-test: the hold's view with another amount in what the approver is shown. */
function withOtherAmount(view: HoldView, amount: number): HoldView {
  if (view.request === undefined) return view;
  const args = { ...view.request.args, amount };
  const facts = view.statement === undefined ? undefined : { ...view.statement.facts, measure: amount, cumulative: amount };
  return {
    ...view,
    request: { tool: view.request.tool, args },
    requestDisplay: JSON.stringify({ tool: view.request.tool, args: JSON.parse(canonicalise(args)) as unknown }),
    ...(view.statement === undefined || facts === undefined ? {} : { statement: { ...view.statement, facts } }),
  };
}

/** T-J4 (i): the gate started by a client of its own user. Enforce refuses, naming `ancestor_user`; watch records it. */
async function legOwnUser(ctx: Ctx): Promise<void> {
  const { layout } = ctx;
  if (ctx.dry) {
    note('T-J4 (i)', "dry run: the check's account reads are the seam's here; the own-user start runs on the runner");
    return;
  }
  setProfile(ctx, 'flow');
  const gateUid = Number(execFileSync('/usr/bin/id', ['-u', 'mcpack-gate'], { encoding: 'utf8' }).trim());
  const refused = startProc(ctx, 'own-user enforce', 'mcpack-gate', roleArgv(ctx, ['--role', 'agent', '--', layout.launcher]), true);
  const failedConnect = await refused.event('*');
  await refused.stop();
  const refusal = refused.err.find((line) => line.startsWith("su-gate: didn't start: MCPack: config.enforce is given, but the separate-OS-user check failed: ")) ?? '';
  const named = /check failed: (.*?)\. MCPack doesn't fall back/.exec(refusal)?.[1] ?? '';
  check(
    failedConnect?.event === 'connect-failed' &&
      /^ancestor_user \(process \d+ \(".*"\), an ancestor, runs as the gate's user \d+; start the gate through the launcher, which must exec Node\)$/.test(named) &&
      named.includes(`runs as the gate's user ${gateUid};`),
    'T-J4 (i)',
    `enforce, started by a client running as mcpack-gate: startup refused, naming ancestor_user alone: ${refusal.slice('su-gate: didn\'t start: '.length)}`,
    refused.err.join('\n'),
  );

  const watch = startProc(ctx, 'own-user watch', 'mcpack-gate', roleArgv(ctx, ['--role', 'agent', '--', layout.node, join(layout.gateDir, 'gate.mjs'), '--watch']), true);
  check((await watch.event('*'))?.event === 'connected', 'T-J4 (i)', 'watch (gate.mjs --watch, no config.enforce), started by a client running as mcpack-gate: it serves', watch.err.join('\n'));
  const started = await gateStarted(watch, 'the watch copy');
  check(
    /^MCPack: watch mode \(config\.enforce isn't given\): .*The separate-OS-user check as enforce mode would run it: .*ancestor_user fail \(/.test(started.startupLine),
    'T-J4 (i)',
    `the watch line reports the check, ancestor_user failing: ${started.startupLine}`,
    watch.err.join('\n'),
  );
  check(
    started.copy.mode === 'watch' && started.copy.enforcement.checked && started.copy.enforcement.failed.includes('ancestor_user'),
    'T-J4 (i)',
    `the metric: handle.metrics().copy is ${JSON.stringify(started.copy)}`,
  );
  const lookup = resultOf(await watch.request({ op: 'call', name: LOOKUP_TOOL, arguments: LOOKUP }));
  check(lookup.isError !== true, 'T-J4 (i)', `the watch copy forwards ${LOOKUP_TOOL}: ${textOf(lookup)}`, textOf(lookup));
  await watch.request({ op: 'close' });
  await watch.stop();
  const verify = spawnSync(process.execPath, [MCPACK_BIN, 'journal', 'verify', join(layout.priv, 'watch-journal'), '--json'], { encoding: 'utf8', timeout: WAIT_MS });
  const writers = (JSON.parse(verify.stdout || '{}') as { writers?: { writer: number; mode: string; enforcement: { checked: boolean; failed: string[] } | null }[] }).writers ?? [];
  const last = writers[writers.length - 1];
  check(
    last?.mode === 'watch' && last.enforcement?.checked === true && last.enforcement.failed.includes('ancestor_user'),
    'T-J4 (i)',
    `the writer record (mcpack journal verify): writer ${String(last?.writer)}, mode ${String(last?.mode)}, failed ${last?.enforcement?.failed.join(' ') ?? '?'}`,
    verify.stdout.slice(0, 600),
  );
}

/** T-J4 (iii): the launcher started by a transient system service (systemd-run), where the runner allows one. */
async function legService(ctx: Ctx): Promise<void> {
  const { layout } = ctx;
  if (ctx.dry) {
    note('T-J4 (iii)', 'dry run: a transient system service needs root; it runs on the runner');
    return;
  }
  setProfile(ctx, 'flow');
  // The spike's question first: can this runner start a transient service as the gate's user at all?
  const probe = spawnSync('/usr/bin/systemd-run', ['--wait', '--quiet', '--collect', '--uid=mcpack-gate', '--gid=mcpack-gate', '/usr/bin/true'], { encoding: 'utf8', timeout: WAIT_MS });
  if (!existsSync('/run/systemd/system') || probe.status !== 0) {
    note('T-J4 (iii)', `SPIKE OUTCOME: this runner can't start a transient system service as mcpack-gate (systemd-run exit ${String(probe.status)}: ${(probe.stderr ?? '').trim()}); T-J4 (iii) stays covered by the seams and the board's runs`);
    return;
  }
  note('T-J4 (iii)', 'SPIKE OUTCOME: this runner starts transient system services (systemd-run as root, --uid=mcpack-gate): the leg runs, and fails the job if the gate does anything but enforce');
  const unit = `mcpack-separate-user-${process.pid}`;
  const service = startProc(
    ctx,
    'service',
    'root',
    roleArgv(ctx, ['--role', 'agent', '--', '/usr/bin/systemd-run', '--pipe', '--wait', '--quiet', '--collect', `--unit=${unit}`, '--uid=mcpack-gate', '--gid=mcpack-gate', layout.launcher]),
    true,
  );
  check((await service.event('*'))?.event === 'connected', 'T-J4 (iii)', `an MCP client of systemd-run --pipe --uid=mcpack-gate ${layout.launcher} (unit ${unit}) connected`, service.err.join('\n'));
  const started = await gateStarted(service, 'the service copy');
  const parent = readFileSync(`/proc/${started.pid}/status`, 'utf8');
  check(
    /^MCPack: enforce mode: the separate-OS-user check passed: /.test(started.startupLine) && started.copy.mode === 'enforce' && /^PPid:\s+1$/m.test(parent),
    'T-J4 (iii)',
    `the gate under the service manager (its parent PID 1): ${started.startupLine}`,
    service.err.join('\n'),
  );
  const lookup = resultOf(await service.request({ op: 'call', name: LOOKUP_TOOL, arguments: LOOKUP }));
  check(lookup.isError !== true, 'T-J4 (iii)', `${LOOKUP_TOOL} through the service copy: ${textOf(lookup)}`, textOf(lookup));
  await service.request({ op: 'close' });
  const exit = await service.waitFor('err', (line) => line.startsWith('su-gate: exit '));
  check(exit === 'su-gate: exit 0', 'T-J4 (iii)', 'the service copy stops: exit 0', service.err.join('\n'));
  await service.stop();
}

/** CTO note 2: a declared program (Perl), reported `upstream declared`, its `code` folders judged. */
async function legDeclared(ctx: Ctx): Promise<void> {
  const { layout } = ctx;
  const deployment = JSON.parse(readFileSync(join(layout.gateDir, 'deployment.json'), 'utf8')) as { perl: { code: string[] } };
  setProfile(ctx, 'perl');
  try {
    {
      // A file in one of Perl's own library folders (named only in `code`), writable by others: `mode` must catch it.
      // The dry run can't write there; it plants the file in the script's folder instead (the same walk, its own files).
      const library = ctx.dry ? layout.perlDir : deployment.perl.code.find((path) => path !== layout.perlDir)!;
      const planted = join(library, 'McpackSeparateUserProbe.pm');
      writeFileSync(planted, '1;\n', { mode: 0o666 });
      chmodSync(planted, 0o666);
      try {
        const refused = startAgentThroughGrant(ctx, 'perl refused');
        await refused.event('*');
        await refused.stop();
        const line = refused.err.find((entry) => entry.startsWith("su-gate: didn't start: ")) ?? '';
        check(
          /check failed: .*mode \(/.test(line) && line.includes('McpackSeparateUserProbe.pm'),
          'declared',
          `a file writable by others in ${library} (${ctx.dry ? "dry run: the script's folder" : "one of Perl's library folders, named only in code"}): startup refused by mode, naming it`,
          refused.err.join('\n'),
        );
      } finally {
        rmSync(planted, { force: true });
      }
    }
    const perl = startAgentThroughGrant(ctx, 'perl');
    check((await perl.event('*'))?.event === 'connected', 'declared', 'the Perl deployment: mcpack-agent connected through the grant', perl.err.join('\n'));
    const started = await gateStarted(perl, 'the Perl copy');
    check(
      /^MCPack: enforce mode: the separate-OS-user check passed: .*upstream declared/.test(started.startupLine) &&
        started.copy.mode === 'enforce' &&
        started.copy.enforcement.failed.length === 0,
      'declared',
      `the startup line says upstream declared (code: ${deployment.perl.code.join(', ')}): ${started.startupLine}`,
      perl.err.join('\n'),
    );
    const echoed = resultOf(await perl.request({ op: 'call', name: 'perl.perl_echo', arguments: { message: 'hello from mcpack-agent' } }));
    check(textOf(echoed) === 'perl says: hello from mcpack-agent', 'declared', `perl_echo through the gate: "${textOf(echoed)}" (the real Perl interpreter, as mcpack-gate)`, textOf(echoed));
    await perl.request({ op: 'close' });
    const exit = await perl.waitFor('err', (line) => line.startsWith('su-gate: exit '));
    check(exit === 'su-gate: exit 0', 'declared', 'the Perl copy stops: exit 0', perl.err.join('\n'));
    await perl.stop();
  } finally {
    setProfile(ctx, 'flow');
  }
}

const LEGS = {
  installed: legInstalled,
  flow: legFlow,
  'own-user': legOwnUser,
  service: legService,
  declared: legDeclared,
} as const;
type Leg = keyof typeof LEGS;

/** One leg, then the secret scan, the summary and the exit code. */
async function runLeg(leg: Leg, root: string, dry: boolean, fault: Fault | undefined): Promise<number> {
  if (!dry && (process.env.CI !== 'true' || process.getuid?.() !== 0)) {
    out('enforce-example: run starts processes as other accounts and changes installed files; it runs only on a CI runner as root (CI=true, user 0). Use --dry-run --root <dir> here.');
    return 2;
  }
  return runBody(leg, contextOf(root, dry, fault), LEGS[leg], fault === undefined ? undefined : { name: fault, what: FAULTS[fault] });
}

/** What a leg works with: the installed layout, or the dry run's under `root`. */
export function contextOf(root: string, dry: boolean, fault?: Fault): Ctx {
  const layout = layoutOf(dry ? realpathSync(root) : '');
  return {
    layout,
    dry,
    fault,
    secrets: readSecrets(layout),
    node: dry ? process.execPath : layout.node,
    procs: [],
  };
}

/** The test tokens from the harness's file; the others from the memory directory of whoever reads them. */
function readSecrets(layout: Layout): Secrets {
  const read = (path: string): string => readFileSync(path, 'utf8').trim();
  return {
    ...(JSON.parse(read(join(layout.secretsDir, 'secrets.json'))) as TestTokens),
    approver: read(join(layout.approverDir, 'approver.token')),
    upstream: read(join(layout.keysDir, 'upstream-token')),
    tool: read(toolLayoutOf(layout.root).gateToken),
  };
}

/** Runs a leg's body, stops what it left running, looks for secrets in every line printed, and gives the exit code. */
export async function runBody(leg: string, ctx: Ctx, body: (ctx: Ctx) => Promise<void>, fault?: { readonly name: string; readonly what: string }): Promise<number> {
  const { layout, dry } = ctx;
  out(`enforce-example: leg ${leg}${dry ? ` (dry run under ${layout.root})` : ''}${fault === undefined ? '' : `; self-test ${fault.name} (${fault.what}): this run must fail`}`);
  let code = 0;
  try {
    await body(ctx);
  } catch (error) {
    code = 1;
    if (!(error instanceof CheckFailed)) out(`FAIL  ${leg.padEnd(9)} ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  } finally {
    // Whatever is still running gets its input closed (a gate stops through handle.destroy()), then 15 s, then SIGKILL.
    const running = ctx.procs.filter((proc) => proc.exitCode === undefined);
    for (const proc of running) proc.endInput();
    await until(() => running.every((proc) => proc.exitCode !== undefined), 15_000);
    for (const proc of running) proc.kill();
  }
  // No secret in any line any role printed, nor in this run's own.
  const leaked = secretValues(ctx).filter(([, value]) => LOGS.some((line) => line.includes(value)));
  if (leaked.length > 0) {
    code = 1;
    out(`FAIL  secrets   the ${leaked.map(([name]) => name).join(', ')} secret appears in a log line`);
  } else out(`PASS  secrets   none of the ${secretValues(ctx).length} secrets appears in any of the ${LOGS.length} lines the roles printed`);
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file !== undefined && file !== '') writeFileSync(file, `### separate-user: ${leg}${fault === undefined ? '' : ` (self-test ${fault.name})`}\n\n${SUMMARY.join('\n')}\n\n`, { flag: 'a' });
  return code;
}

// ─── Main ──────────────────────────────────────────────────────────────────────

export function optionOf(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
}

async function main(args: readonly string[]): Promise<number> {
  if (args[0] === '--role') {
    if (args[1] === 'agent' && args[2] === '--' && args.length > 3) return agentRole(args[3]!, args.slice(4));
    if (args[1] === 'approver' && args[2] === '--url' && args[3] !== undefined && args[4] === '--token-file' && args[5] !== undefined) return approverRole(args[3], args[5]);
  }
  if (args[0] === 'stage') {
    const dry = args.includes('--dry-run');
    const root = optionOf(args, '--root');
    if (dry && root === undefined) {
      out('usage: enforce-example.ts stage --root <dir> --dry-run');
      return 2;
    }
    if (!dry && (process.env.CI !== 'true' || process.getuid?.() !== 0)) {
      out('enforce-example: stage installs into / unless --dry-run; it runs only on a CI runner as root (CI=true, user 0).');
      return 2;
    }
    stage(root ?? '', dry);
    return 0;
  }
  if (args[0] === 'run') {
    const leg = optionOf(args, '--leg');
    const dry = args.includes('--dry-run');
    const fault = optionOf(args, '--fault');
    if (
      leg === undefined ||
      !Object.hasOwn(LEGS, leg) ||
      (fault !== undefined && (!Object.hasOwn(FAULTS, fault) || leg !== 'flow')) ||
      (dry && optionOf(args, '--root') === undefined)
    ) {
      out(`usage: enforce-example.ts run --leg ${Object.keys(LEGS).join('|')} [--dry-run --root <dir>] (the flow leg also takes --fault ${Object.keys(FAULTS).join('|')})`);
      return 2;
    }
    return runLeg(leg as Leg, optionOf(args, '--root') ?? '', dry, fault as Fault | undefined);
  }
  out('usage: enforce-example.ts stage --root <dir> [--dry-run] | run --leg <leg> [--dry-run --root <dir>] [--fault view-differs] | --role agent -- <command> | --role approver --url <url> --token-file <file>');
  return 2;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === THIS_FILE;
if (isMain) process.exit(await main(process.argv.slice(2)));
