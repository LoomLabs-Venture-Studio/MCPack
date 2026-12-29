/**
 * The tool server that runs as its own OS user (21B contracts §6.3), as the separate-user job installs it: a third
 * account, `mcpack-tool`, a root-owned service file, and the example's HTTPS server (`examples/e2e/https-upstream.mjs`)
 * on `https://127.0.0.1:17443/mcp`. `docs/enforce-mode.md` ("The tool server as its own user") documents the layout;
 * `tool-user.ts` checks it.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Below the ports the system gives to clients, so no other connection has it by chance. */
export const TOOL_PORT = 17443;
/** The exact address the server listens on, never `localhost` (§6.3, 5). */
export const TOOL_URL = `https://127.0.0.1:${TOOL_PORT}/mcp`;
export const TOOL_SERVICE = 'mcpack-tool.service';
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
  /** mcpack-gate's: its copy of the credential, this deployment's manifest and its journal. */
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
    gateToken: `${priv}/tool-token`,
    manifest: `${priv}/manifest-tool.json`,
    journal: `${priv}/tool-journal`,
  };
}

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
ExecStart=${node} ${tool.server} --port=${TOOL_PORT} --cert=${tool.cert} --key=${tool.key} --token-file=${tool.token} --ledger=${tool.ledger}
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

/**
 * Runs `tool-certificates.sh` (after `change`, a self-test's) in a directory of its own, installs the certificate, its
 * key and the CA file, and removes the rest. `keep`, a self-test's, gets what the script left.
 */
export function installCertificates(tool: ToolLayout, change: (script: string) => string = (script) => script, keep?: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-tool-ca-'));
  try {
    execFileSync('/bin/sh', ['-c', change(readFileSync(join(HERE, 'tool-certificates.sh'), 'utf8')), 'tool-certificates.sh', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    for (const [name, to, mode] of [['cert.pem', tool.cert, 0o600], ['key.pem', tool.key, 0o600], ['tool-ca.pem', tool.ca, 0o644]] as const) {
      copyFileSync(join(dir, name), to);
      chmodSync(to, mode);
    }
    keep?.(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `stage`'s part: every file of the layout but the gate's, with its mode. install-fixture.sh gives each its owner. */
export function stageTool(tool: ToolLayout, options: { repo: string; node: string; token: string; packages: readonly string[]; normaliseModes: (dir: string) => void }): void {
  const { repo, node, token, packages, normaliseModes } = options;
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
  installCertificates(tool);
  // One credential, two files, one for each user.
  for (const file of [tool.token, tool.gateToken]) {
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
}
