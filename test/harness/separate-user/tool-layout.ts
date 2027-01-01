/**
 * The tool server that runs as its own OS user (21B contracts §6.3), as the separate-user job installs it: a third
 * account, `mcpack-tool`, a root-owned service file, and the example's HTTPS server (`examples/e2e/https-upstream.mjs`)
 * on `https://127.0.0.1:17443/mcp`. `docs/enforce-mode.md` ("The tool server as its own user") documents the layout;
 * `tool-user.ts` checks it. The commands that write the server's files and that check the layout are the page's own, read
 * from it and run, so the page and the job can't part.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PAGE = join(HERE, '../../../docs/enforce-mode.md');

/** The page's first `sh` (or `kind`) block after `heading`, which it must hold once. */
export function pageBlock(heading: string, kind = 'sh'): string {
  const [, after, ...more] = readFileSync(PAGE, 'utf8').split(heading);
  const block = new RegExp(`\`\`\`${kind}\\n([\\s\\S]*?)\`\`\``).exec(after ?? '')?.[1];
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
/** The gate's memory directory, the page's: the keys and the credentials it reads, never on a disk. */
export const KEYS_DIR = '/run/mcpack-keys';
/** Where the page's commands make each new key and credential: in memory, root's alone. */
const NEW_DIR = '/run/mcpack-new';

/** The server and the file it imports, from examples/e2e. */
export const TOOL_FILES = ['https-upstream.mjs', 'counting-tools.mjs'] as const;

export interface ToolLayout {
  /** root's: the server's code, its service file, and the CA the gate trusts. */
  readonly code: string;
  readonly server: string;
  readonly unit: string;
  readonly ca: string;
  /** mcpack-tool's: its data and certificate and, in memory, its private key and credential. */
  readonly data: string;
  readonly cert: string;
  readonly memory: string;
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
  const memory = `${root}/run/mcpack-tool`;
  const priv = `${root}/srv/mcpack-gate/private`;
  return {
    code,
    server: `${code}/https-upstream.mjs`,
    unit: `${root}/etc/systemd/system/${TOOL_SERVICE}`,
    ca: `${root}/opt/mcpack-gate/tool-ca.pem`,
    data,
    cert: `${data}/cert.pem`,
    memory,
    key: `${memory}/key.pem`,
    token: `${memory}/token`,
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

/** The page's text for `root`. In the dry run its commands write there, all as this user. */
const under = (root: string, text: string): string =>
  root === ''
    ? text
    : text
        .replace('; [ "$(stat -f -c %T /run)" = tmpfs ]', '')
        .replaceAll(/sudo -u \S+ | -o root -g root|-o "\$1" -g "\$1" |setsid -w setpriv .* --clear-groups /g, '')
        .replaceAll(/\/(?:srv|opt|run|usr\/local\/sbin)\/mcpack-/g, (path) => `${root}${path}`);
/** One block of the page, as its root shell runs it: it must get to its last word, `done`. */
function runBlock(root: string, block: string): void {
  const printed = execFileSync('/bin/bash', ['-c', under(root, block)], { cwd: '/', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (!/^done$/m.test(printed)) throw new Error('tool-layout: a block of the page stopped before `done`');
}

/** The page's `mcpack-hand-out`, with `lines` in place of its own `put` lines. */
export const handOut = (lines: string): string => pageBlock('**The script that hands them out.**').replace(/^put mcpack-gate [\s\S]*$/m, () => lines);
/** The three lines the tool server's section gives it. */
export const toolLines = (): string => pageBlock('**3. The credential.**');

/** The page's step 2 (after `change`, a self-test's): a new CA and certificate. The credential stays: it is handed out again, with the new key. */
export function renewCertificate(change: (block: string) => string): void {
  runBlock('', change(pageBlock('**2. The certificate.**')));
  copyFileSync(toolLayoutOf('').gateToken, `${NEW_DIR}/tool-token`);
  execFileSync('/usr/local/sbin/mcpack-hand-out', { stdio: 'pipe' });
  rmSync(NEW_DIR, { recursive: true });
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
  // Its user writes the certificate, so the directory must be its own first. install-fixture.sh gives the rest its owners.
  if (root === '') execFileSync('/usr/bin/chown', ['mcpack-tool:mcpack-tool', tool.data]);
  // The page's script without its line for keys.json, which the gate gets another way here (keys-service.ts).
  const script = `${root}/usr/local/sbin/mcpack-hand-out`;
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, under(root, handOut(toolLines())));
  chmodSync(script, 0o755);
  runBlock(root, pageBlock('**2. The certificate.**'));
  runBlock(root, pageBlock('**Make the credential**'));
  rmSync(`${root}${NEW_DIR}`, { recursive: true });
  return readFileSync(tool.gateToken, 'utf8').trim();
}
