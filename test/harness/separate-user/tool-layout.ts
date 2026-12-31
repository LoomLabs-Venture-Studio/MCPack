/**
 * The tool server that runs as its own OS user (21B contracts §6.3), as the separate-user job installs it: a third
 * account, `mcpack-tool`, a root-owned service file, and the example's HTTPS server (`examples/e2e/https-upstream.mjs`)
 * on `https://127.0.0.1:17443/mcp`. `docs/enforce-mode.md` ("The tool server as its own user") documents the layout;
 * `tool-user.ts` checks it. The commands that write the server's files and that check the layout are the page's own, read
 * from it and run, so the page and the job can't part.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = join(HERE, '../../../docs/enforce-mode.md');

/** The page's first `sh` block after `heading`, which it must hold once. */
function pageBlock(heading: string): string {
  const [, after, ...more] = readFileSync(PAGE, 'utf8').split(heading);
  const block = /```sh\n([\s\S]*?)```/.exec(after ?? '')?.[1];
  if (block === undefined || more.length > 0) throw new Error(`tool-layout: docs/enforce-mode.md must hold ${heading} once, with a block after it`);
  return block;
}

/** One part of the page's block that checks the rest of the layout: its commands and the lines they must print. */
export interface PageCheck {
  readonly role: string;
  readonly what: string;
  readonly commands: string;
  readonly prints: readonly string[];
}
export function pageChecks(): readonly PageCheck[] {
  const [setup, ...parts] = pageBlock('**6. The rest of the layout.**').split(/^# (?=\d\. )/m);
  return parts.map((part) => {
    const [title, ...lines] = part.trimEnd().split('\n');
    const [prints, commands] = [true, false].map((wanted) => lines.filter((line) => line.startsWith('#> ') === wanted)) as [string[], string[]];
    return { role: `check ${title![0]}`, what: title!.slice(3), commands: `${setup}${commands.join('\n')}`, prints: prints.map((line) => line.slice(3)) };
  });
}

/** Runs a part's commands as the page's root shell would, and says what they printed otherwise than `prints`, or that they timed out. */
export function pageProblems(commands: string, prints: readonly string[], limitMs: number): readonly string[] {
  // The PATH of a root shell under the grant's secure_path.
  const run = spawnSync('/bin/bash', ['-c', commands], { encoding: 'utf8', timeout: limitMs, killSignal: 'SIGKILL', cwd: '/', env: { PATH: '/usr/bin:/bin' } });
  const printed = run.stdout.trimEnd().split('\n');
  if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return [`timed out after ${limitMs / 1000} s, having printed:`, ...printed];
  if (printed.join('\n') === prints.join('\n')) return [];
  const only = (label: string, lines: readonly string[], others: readonly string[]): string[] => lines.filter((line) => !others.includes(line)).map((line) => `${label}: ${line}`);
  return [...only('printed', printed, prints), ...only('not printed', prints, printed), `exit ${String(run.status)} ${run.stderr.trim()}`];
}

/** Below the ports the system gives to clients, so no other connection has it by chance. */
export const TOOL_PORT = 17443;
/** The exact address the server listens on, never `localhost` (§6.3, 5). */
export const TOOL_URL = `https://127.0.0.1:${TOOL_PORT}/mcp`;
export const TOOL_SERVICE = 'mcpack-tool.service';
/** The gate's memory directory in the job's layout: the keys and the credentials it reads, never on a disk. */
export const KEYS_DIR = '/run/mcpack-keys';
const PAGE_TOKEN = '/srv/mcpack-gate/private/tool-token';

/**
 * The page's commands with the gate's copy of the credential in {@link KEYS_DIR}, where the job keeps it: the page's
 * layout has it in the private directory, on the disk. Nothing else of the commands changes.
 */
export function inKeysDir(commands: string): string {
  return commands.replaceAll('cd /srv/mcpack-gate/private && rm -f tool-token', `cd ${KEYS_DIR} && rm -f tool-token`).replaceAll(PAGE_TOKEN, `${KEYS_DIR}/tool-token`);
}

/** A part of the page's checks, run on the job's layout. `ls` sorts its names, so its lines are sorted by name too. */
export function inKeysDirCheck(check: PageCheck): PageCheck {
  const prints = check.prints.map(inKeysDir);
  const listed = prints.flatMap((line, i) => (/^[d-][rwx-]{9} /.test(line) ? [i] : []));
  const name = (line: string): string => line.slice(line.lastIndexOf(' ') + 1);
  const sorted = listed.map((i) => prints[i]!).sort((a, b) => (name(a) < name(b) ? -1 : 1));
  listed.forEach((at, i) => (prints[at] = sorted[i]!));
  return { ...check, commands: inKeysDir(check.commands), prints };
}

/** The server and the file it imports, from examples/e2e. */
export const TOOL_FILES = ['https-upstream.mjs', 'counting-tools.mjs'] as const;

export interface ToolLayout {
  /** root's: the server's code, its service file, and the CA the gate trusts. */
  readonly code: string;
  readonly server: string;
  readonly unit: string;
  readonly ca: string;
  /** mcpack-tool's: its certificate, private key, credential and data. */
  readonly data: string;
  readonly cert: string;
  readonly key: string;
  readonly token: string;
  readonly ledger: string;
  /** mcpack-gate's: its copy of the credential (in memory), this deployment's manifest and its journal. */
  readonly gateToken: string;
  readonly manifest: string;
  readonly journal: string;
}

export function toolLayoutOf(root: string): ToolLayout {
  const code = `${root}/opt/mcpack-tool`;
  const data = `${root}/srv/mcpack-tool`;
  const priv = `${root}/srv/mcpack-gate/private`;
  return {
    code,
    server: `${code}/https-upstream.mjs`,
    unit: `${root}/etc/systemd/system/${TOOL_SERVICE}`,
    ca: `${root}/opt/mcpack-gate/tool-ca.pem`,
    data,
    cert: `${data}/cert.pem`,
    key: `${data}/key.pem`,
    token: `${data}/token`,
    ledger: `${data}/ledger.jsonl`,
    gateToken: `${root}${KEYS_DIR}/tool-token`,
    manifest: `${priv}/manifest-tool.json`,
    journal: `${priv}/tool-journal`,
  };
}

/** The server's command, where the page has `server.js` for the operator's own. */
export const PAGE_COMMAND = '/opt/mcpack-node/bin/node /opt/mcpack-tool/server.js';
export const toolCommand = (node: string, tool: ToolLayout): string =>
  `${node} ${tool.server} --port=${TOOL_PORT} --cert=${tool.cert} --key=${tool.key} --token-file=${tool.token} --ledger=${tool.ledger}`;

/** The service file: the documented one, but for the server's own command line. */
export function toolUnit(node: string, tool: ToolLayout): string {
  return `# /etc/systemd/system/mcpack-tool.service (root:root 0644)
[Unit]
Description=The tool server behind MCPack

[Service]
User=mcpack-tool
Group=mcpack-tool
UMask=0077
WorkingDirectory=/srv/mcpack-tool
NoNewPrivileges=yes
CapabilityBoundingSet=
ExecStart=${toolCommand(node, tool)}
Restart=on-failure

[Install]
WantedBy=multi-user.target
`;
}

/** `text` with `from` replaced by `to`; it must hold `from` exactly once. */
export function replaceOnce(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error(`tool-layout: ${JSON.stringify(from)} isn't there exactly once`);
  return text.replace(from, () => to);
}

/** Runs the page's `commands` in `cwd`. In the dry run they write under `root`, all as this user. */
function runPage(commands: string, root: string, cwd: string): void {
  const text = root === '' ? commands : commands.replaceAll(/sudo -u \S+ | -o root -g root/g, '').replaceAll(/\/(?:srv|opt|run)\/mcpack-/g, (path) => `${root}${path}`);
  execFileSync('/bin/sh', ['-euc', text], { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
}

/**
 * The page's step 2, for a first certificate or a renewal: `tool-certificates.sh` (after `change`, a self-test's) in a
 * directory of its own, then the page's commands that write the certificate, its key and the CA file, each file by its
 * owner. The rest is removed. `keep`, a self-test's, gets what the script left.
 */
export function installCertificates(root: string, change: (script: string) => string = (script) => script, keep?: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-tool-ca-'));
  try {
    execFileSync('/bin/sh', ['-c', change(readFileSync(join(HERE, 'tool-certificates.sh'), 'utf8')), 'tool-certificates.sh', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    keep?.(dir);
    runPage(pageBlock('**2. The certificate.**').replace(/^[\s\S]*^rm ca-key\.pem .*\n/m, ''), root, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `stage`'s part: every file of the layout but the gate's, with its mode. Gives the credential, which the page's step 3 made. */
export function stageTool(root: string, options: { repo: string; node: string; packages: readonly string[]; normaliseModes: (dir: string) => void }): string {
  const { repo, node, packages, normaliseModes } = options;
  const tool = toolLayoutOf(root);
  const fresh = (dir: string, mode: number): void => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, mode);
  };
  fresh(tool.code, 0o755);
  for (const name of TOOL_FILES) copyFileSync(join(repo, 'examples/e2e', name), join(tool.code, name));
  for (const name of packages) cpSync(join(repo, 'node_modules', name), join(tool.code, 'node_modules', name), { recursive: true, verbatimSymlinks: true });
  normaliseModes(tool.code);
  mkdirSync(dirname(tool.unit), { recursive: true });
  writeFileSync(tool.unit, toolUnit(node, tool));
  chmodSync(tool.unit, 0o644);
  fresh(tool.data, 0o700);
  // Each user writes its own files, so its directory must be its own first. install-fixture.sh gives the rest its owners.
  if (root === '') for (const [user, dir] of [['mcpack-tool', tool.data], ['mcpack-gate', dirname(tool.gateToken)]] as const) execFileSync('/usr/bin/chown', [`${user}:${user}`, dir]);
  installCertificates(root);
  runPage(inKeysDir(pageBlock('**3. The credential.**')), root, '/');
  return readFileSync(tool.gateToken, 'utf8').trim();
}
