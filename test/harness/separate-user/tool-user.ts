/**
 * The separate-user job's `tool-user` leg (21B contracts §6, TU-1 to TU-4): a tool server on this machine that runs as
 * its own OS user, `mcpack-tool`, behind a gate in enforce mode. It decides what a hijacked tool server can read, and
 * whether an agent can go around the gate or take the server's place. `docs/enforce-mode.md` ("The tool server as its
 * own user") documents the layout; `tool-layout.ts` builds it.
 *
 * - `run`: the leg, on the installed layout, with real accounts and the real service manager. It has no dry run: every
 *   check is about another account.
 * - `run --fault <name>`: the same with one thing in the layout wrong ({@link FAULTS}). It must fail.
 * - `self-test`: every fault, each of which must exit 1 with its own FAIL line for its own reason; then the leg once
 *   more without a fault, so nothing a fault changed was left behind.
 *
 * Only on a CI runner as root (CI=true, user 0): it starts and stops a service and changes installed files.
 */
import { spawnSync } from 'node:child_process';
import { X509Certificate, createPublicKey } from 'node:crypto';
import { appendFileSync, chmodSync, chownSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSinkRecords, verifyEvidenceChain } from '@llvs/mcpack';
import type { CallerEvidenceRecord, EvidenceRecord, HoldView } from '@llvs/mcpack';
import { checkDelivery, parseLedger } from '../../../examples/e2e/ledger.js';
import { LARGE_REFUND, LOOKUP, SMALL_REFUND } from '../../../examples/e2e/requests.js';
import {
  PLAN,
  WAIT_MS,
  asAccount,
  bodyOf,
  check,
  contextOf,
  gateStarted,
  journalEvidenceLast,
  note,
  optionOf,
  out,
  resultOf,
  runBody,
  selfSigned,
  setProfile,
  startAgentThroughGrant,
  startApproverSide,
  startProc,
  textOf,
  until,
} from './enforce-example.js';
import type { Account, Ctx, Proc } from './enforce-example.js';
import { TOOL_PORT, TOOL_SERVICE, TOOL_URL, installCertificates, replaceOnce, toolLayoutOf } from './tool-layout.js';

const THIS_FILE = fileURLToPath(import.meta.url);
const PROBE = join(dirname(THIS_FILE), 'tool-probe.mjs');
const TOOL = toolLayoutOf('');
const OTHERS = ['mcpack-agent', 'mcpack-approver', 'mcpack-gate'] as const;

/** Runs a command as root and gives its output; it must succeed. */
function must(...argv: readonly string[]): string {
  const run = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', timeout: WAIT_MS });
  if (run.status !== 0) throw new Error(`${argv.join(' ')}: exit ${String(run.status)} ${run.stderr}`);
  return run.stdout.trim();
}
const systemctl = (...args: readonly string[]): string => must('/usr/bin/systemctl', ...args);

// ─── The faults ────────────────────────────────────────────────────────────────

interface ToolFault {
  /** What is wrong with the layout. */
  readonly what: string;
  apply(ctx: Ctx, impostorCert: string): void;
  /** For what the snapshot of the files doesn't put back. */
  undo?(ctx: Ctx): void;
  /** Applied once the gate runs, since the gate refuses to start with it. */
  readonly afterStart?: boolean;
  /** The role and the start of the FAIL line, and words its detail must hold. */
  readonly fails: readonly [role: string, line: string, because: string];
}

const edit = (path: string, change: (text: string) => string): void => writeFileSync(path, change(readFileSync(path, 'utf8')));
const ownData = (user = 'mcpack-tool'): string => must('/usr/bin/chown', '-R', `${user}:${user}`, TOOL.data);
const FAULT_GRANT = '/etc/sudoers.d/mcpack-tool-fault';
const grant = (line: string) => ({
  apply: (): void => writeFileSync(FAULT_GRANT, `${line}\n`, { mode: 0o440 }),
  undo: (): void => rmSync(FAULT_GRANT, { force: true }),
});

export const FAULTS: Readonly<Record<string, ToolFault>> = {
  'tool-in-gate-group': {
    what: "mcpack-tool is in the gate's group",
    apply: () => void must('/usr/sbin/usermod', '-aG', 'mcpack-gate', 'mcpack-tool'),
    undo: () => void must('/usr/bin/gpasswd', '-d', 'mcpack-tool', 'mcpack-gate'),
    fails: ['account', 'mcpack-tool is in no group but its own', 'its groups: mcpack-tool mcpack-gate'],
  },
  'tool-has-grant': {
    what: 'mcpack-tool has a sudo grant',
    ...grant('mcpack-tool ALL=(root) NOPASSWD: /usr/bin/id'),
    fails: ['account', 'mcpack-tool has no sudo grant', 'NOPASSWD: /usr/bin/id'],
  },
  'agent-becomes-tool': {
    what: 'the agent may act as mcpack-tool',
    ...grant('mcpack-agent ALL=(mcpack-tool) NOPASSWD: ALL'),
    fails: ['account', 'no other account can act as mcpack-tool', 'can: mcpack-agent'],
  },
  'code-writable': {
    what: "anyone can write the server's code",
    apply: () => chmodSync(TOOL.server, 0o666),
    fails: ['code', 'mcpack enforce check', TOOL.server],
  },
  'service-file-writable': {
    what: 'anyone can write the service file',
    apply: () => chmodSync(TOOL.unit, 0o666),
    fails: ['code', 'mcpack enforce check', TOOL.unit],
  },
  'ca-writable': {
    what: 'anyone can write the CA file the gate trusts',
    apply: () => chmodSync(TOOL.ca, 0o666),
    fails: ['code', 'mcpack enforce check', TOOL.ca],
  },
  'listens-everywhere': {
    what: 'the server listens on every address',
    apply: () => edit(TOOL.server, (text) => replaceOnce(text, "'127.0.0.1', () =>", "'0.0.0.0', () =>")),
    fails: ['address', 'the server listens on 127.0.0.1 only', 'listens on 00000000,'],
  },
  'url-localhost': {
    what: 'the gate names localhost',
    apply: ({ layout }) => edit(join(layout.gateDir, 'deployment.json'), (text) => replaceOnce(text, TOOL_URL, TOOL_URL.replace('127.0.0.1', 'localhost'))),
    fails: ['address', 'the server listens on 127.0.0.1 only', 'https://localhost:'],
  },
  'certificate-can-sign': {
    what: "the server's certificate can sign others",
    apply: () => {
      installCertificates(TOOL, (script) => replaceOnce(script, 'CA:FALSE', 'CA:TRUE'));
      ownData();
    },
    fails: ['cert', "the server's certificate", 'CA true'],
  },
  'ca-key-kept': {
    what: "the CA's private key was kept",
    apply: () => {
      installCertificates(TOOL, (script) => replaceOnce(script, 'rm ca-key.pem ', 'rm '), (dir) => copyFileSync(join(dir, 'ca-key.pem'), join(TOOL.data, 'ca-key.pem')));
      ownData();
    },
    fails: ['cert', "the CA's private key is gone", join(TOOL.data, 'ca-key.pem')],
  },
  'server-lets-anyone-in': {
    what: 'the server asks for no credential',
    apply: () => edit(TOOL.server, (text) => replaceOnce(text, '!authorised(request.headers.authorization)', 'false')),
    fails: ['TU-4', 'mcpack-agent calls the server directly', 'without a credential {"status":200}'],
  },
  'tool-as-gate-user': {
    what: "the server runs as the gate's user, as a stdio upstream does",
    apply: () => {
      edit(TOOL.unit, (text) => replaceOnce(replaceOnce(text, 'User=mcpack-tool', 'User=mcpack-gate'), 'Group=mcpack-tool', 'Group=mcpack-gate'));
      ownData('mcpack-gate');
    },
    fails: ['TU-1', 'the tool server can do none of', "read keys.json; read the credential file; read the manifest; read the journal; open the journal to append; create a file beside it; rename a file beside it; delete a file beside it; list the journal's directory; list the evidence; list the private directory; open the gate's environ; list the gate's open files"],
  },
  'tool-with-capabilities': {
    what: 'the service file gives the server a capability',
    apply: () => edit(TOOL.unit, (text) => replaceOnce(text, 'CapabilityBoundingSet=', 'AmbientCapabilities=CAP_DAC_OVERRIDE')),
    fails: ['TU-1', 'the tool server can do none of', 'read keys.json; '],
  },
  'tool-may-gain-privileges': {
    what: 'the service file lets the server gain privileges through a setuid program',
    apply: () => edit(TOOL.unit, (text) => replaceOnce(text, 'NoNewPrivileges=yes\n', '')),
    fails: ['server', 'the service manager runs the server as mcpack-tool', 'NoNewPrivs 0'],
  },
  'gate-directory-open': {
    what: "the gate's private directory is open to every user",
    apply: ({ layout }) => void must('/usr/bin/chmod', '-R', 'a+rwX', layout.priv),
    undo: ({ layout }) => void must('/usr/bin/chmod', '-R', 'go-rwx', layout.priv),
    afterStart: true,
    fails: ['TU-1', 'the tool server can do none of', 'read keys.json; '],
  },
  'tool-directory-open': {
    what: "the server's directory is open to every user",
    apply: () => void must('/usr/bin/chmod', '-R', 'a+rX', TOOL.data),
    fails: ['files', "no other account can read the server's credential", `${TOOL.token}: ok`],
  },
  'delivers-twice': {
    what: 'the server records the approved refund twice, as if it had been sent twice',
    apply: () => edit(TOOL.unit, (text) => replaceOnce(text, 'NoNewPrivileges=yes', 'NoNewPrivileges=yes\nEnvironment=MCPACK_E2E_FAULT=https-deliver-twice')),
    fails: ['TU-3', 'the approved refund reached the tool server once', 'deliver'],
  },
  'agent-certificate-trusted': {
    what: "the gate's CA file also trusts the agent's certificate",
    apply: (_ctx, impostorCert) => appendFileSync(TOOL.ca, impostorCert),
    fails: ['TU-4', 'the server is down and mcpack-agent has its port', '"requests":1'],
  },
};

/** The files a fault may change, copied before it and put back after it, owners and modes included. */
function snapshot(ctx: Ctx): () => void {
  const kept = join(ctx.layout.secretsDir, 'tool-snapshot');
  const paths = [TOOL.code, TOOL.data, TOOL.unit, TOOL.ca, join(ctx.layout.gateDir, 'deployment.json')];
  rmSync(kept, { recursive: true, force: true });
  mkdirSync(kept, { mode: 0o700 });
  paths.forEach((path, i) => must('/usr/bin/cp', '-a', path, join(kept, String(i))));
  return () => {
    paths.forEach((path, i) => {
      rmSync(path, { recursive: true, force: true });
      must('/usr/bin/cp', '-a', join(kept, String(i)), path);
    });
    rmSync(kept, { recursive: true, force: true });
  };
}

// ─── What the checks read ──────────────────────────────────────────────────────

const uidOf = (user: string): number => Number(must('/usr/bin/id', '-u', user));

/** The probe as `account`, its one JSON line. `input` goes to its stdin. */
function probe(ctx: Ctx, account: Account, args: readonly string[], input = ''): Record<string, unknown> {
  const argv = asAccount(ctx, account, [ctx.node, PROBE, ...args]);
  const run = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', timeout: WAIT_MS, cwd: '/', input });
  if (run.status !== 0) throw new Error(`the probe as ${account}: exit ${String(run.status)} ${run.stderr}`);
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

/**
 * The probe in the tool server's own place: the installed service file with only its command replaced, so with the
 * user, groups, capabilities and limits the running server has. What it can do, a hijacked server can do.
 */
function probeAsToolServer(ctx: Ctx, args: readonly string[]): Record<string, unknown> {
  const name = 'mcpack-tool-probe.service';
  const output = '/run/mcpack-tool-probe.json';
  const unit = readFileSync(TOOL.unit, 'utf8')
    .replace(/^ExecStart=.*$/m, () => `ExecStart=${[ctx.node, PROBE, ...args].join(' ')}`)
    .replace(/^Restart=.*$/m, `Type=oneshot\nStandardOutput=truncate:${output}`);
  mkdirSync('/run/systemd/system', { recursive: true });
  writeFileSync(`/run/systemd/system/${name}`, unit);
  try {
    systemctl('daemon-reload');
    systemctl('start', name);
    return JSON.parse(readFileSync(output, 'utf8')) as Record<string, unknown>;
  } finally {
    rmSync(`/run/systemd/system/${name}`);
    rmSync(output, { force: true });
    systemctl('daemon-reload');
  }
}

/** The local addresses, in the kernel's hexadecimal, that listen on `port`. */
function listeners(port: number): readonly string[] {
  const suffix = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  return ['/proc/net/tcp', '/proc/net/tcp6'].flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields[3] === '0A' && fields[1]!.endsWith(suffix))
      .map((fields) => fields[1]!.slice(0, -suffix.length)),
  );
}
const LOOPBACK_HEX = '0100007F';

/** Every file under `dirs` (packages left out) that holds the private key of `ca`. */
function privateKeysOf(ca: X509Certificate, dirs: readonly string[]): readonly string[] {
  return dirs.flatMap((dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : privateKeysOf(ca, [path]);
      if (!entry.isFile()) return [];
      try {
        if (statSync(path).size > 16_384) return [];
        const text = readFileSync(path, 'utf8');
        return text.includes('PRIVATE KEY') && createPublicKey(text).equals(ca.publicKey) ? [path] : [];
      } catch {
        return []; // Gone since the listing (in /tmp), or it only mentions a key.
      }
    }),
  );
}

/** Starts the service and waits until something listens on its port. */
async function startServer(): Promise<void> {
  systemctl('restart', TOOL_SERVICE);
  await until(() => listeners(TOOL_PORT).length > 0, 30_000);
}

/** mcpack-agent's own TLS server on `address`, with its own certificate. */
async function impostorOn(ctx: Ctx, address: string, identity: object): Promise<{ readonly proc: Proc; readonly event: string }> {
  const proc = startProc(ctx, `agent's server on ${address}`, 'mcpack-agent', [ctx.node, PROBE, 'listen', address, String(TOOL_PORT)]);
  proc.writeLine(identity);
  return { proc, event: (await proc.event('*'))?.event ?? 'nothing' };
}
/** Stops it and says what it received. */
async function received(proc: Proc): Promise<{ connections: number; bytes: number; requests: number }> {
  proc.endInput();
  await proc.stop();
  return proc.replies.find((reply) => reply.event === 'received') as unknown as { connections: number; bytes: number; requests: number };
}

// ─── The leg ───────────────────────────────────────────────────────────────────

/** The layout as installed, before anything uses it. */
function checkLayout(ctx: Ctx): void {
  const { layout } = ctx;
  const groups = must('/usr/bin/id', '-Gn', 'mcpack-tool');
  const members = must('/usr/bin/getent', 'group', 'mcpack-tool').split(':')[3] ?? '';
  check(groups === 'mcpack-tool' && members === '', 'account', 'mcpack-tool is in no group but its own, and that group has no other member', `its groups: ${groups}; other members: ${members}`);
  const grants = spawnSync('/usr/bin/sudo', ['-n', '-l', '-U', 'mcpack-tool'], { encoding: 'utf8', timeout: WAIT_MS });
  check(/is not allowed to run sudo/.test(grants.stdout), 'account', 'mcpack-tool has no sudo grant (sudo -l -U mcpack-tool)', `${grants.stdout}${grants.stderr}`);
  const become = OTHERS.filter((account) => {
    const argv = asAccount(ctx, account, ['/usr/bin/sudo', '-n', '-u', 'mcpack-tool', '/usr/bin/true']);
    return spawnSync(argv[0]!, argv.slice(1), { timeout: WAIT_MS }).status === 0;
  });
  check(become.length === 0, 'account', `no other account can act as mcpack-tool (sudo -u mcpack-tool, tried as ${OTHERS.join(', ')})`, `can: ${become.join(', ')}`);

  // MCPack's own check, with the paths of the tool server beside the gate's.
  const args = ['--gate-user', 'mcpack-gate', '--journal', TOOL.journal, '--keys', join(layout.priv, 'keys.json'), '--manifest', TOOL.manifest];
  args.push('--path', TOOL.gateToken, '--ca', TOOL.ca, '--wrapper', layout.launcher, '--script', join(layout.gateDir, 'gate.mjs'));
  args.push('--upstream-code', TOOL.code, '--service-file', TOOL.unit, '--json');
  const run = spawnSync(layout.node, [join(layout.gateDir, 'node_modules/@llvs/mcpack/dist/bin/mcpack.js'), 'enforce', 'check', ...args], { encoding: 'utf8', timeout: WAIT_MS, cwd: '/' });
  const checks = (JSON.parse(run.stdout || '{"checks":[]}') as { checks: { id: string; status: string }[] }).checks;
  const passed = (id: string): boolean => checks.some((entry) => entry.id === id && entry.status === 'pass');
  check(
    passed('owner') && passed('mode'),
    'code',
    "mcpack enforce check: owner and mode pass for the server's code, its service file, the CA file and the gate's copy of the credential",
    `exit ${String(run.status)}: ${run.stdout}${run.stderr}`,
  );

  const { url } = (JSON.parse(readFileSync(join(layout.gateDir, 'deployment.json'), 'utf8')) as { tool: { url: string } }).tool;
  const addresses = listeners(TOOL_PORT);
  check(addresses.join() === LOOPBACK_HEX && url === TOOL_URL, 'address', "the server listens on 127.0.0.1 only, and the gate's URL has that address, not a name", `it listens on ${addresses.join(', ')}, and the gate's URL is ${url}`);

  const cert = new X509Certificate(readFileSync(TOOL.cert));
  const ca = new X509Certificate(readFileSync(TOOL.ca));
  check(
    !cert.ca && cert.subjectAltName === 'IP Address:127.0.0.1' && cert.keyUsage?.join() === '1.3.6.1.5.5.7.3.1' && cert.verify(ca.publicKey),
    'cert',
    "the server's certificate is for the address 127.0.0.1 and for serverAuth only, can't sign another, and is signed by the CA the gate trusts",
    `CA ${String(cert.ca)}, ${String(cert.subjectAltName)}, uses ${String(cert.keyUsage)}, signed by it: ${String(cert.verify(ca.publicKey))}`,
  );
  const keys = privateKeysOf(ca, [TOOL.code, TOOL.data, layout.gateDir, layout.home, layout.secretsDir, '/tmp']);
  check(keys.length === 0, 'cert', "the CA's private key is gone: it is in none of the layout's folders, nor in /tmp", keys.join('\n'));
}

/** TU-1 and TU-2, while the gate `pid` runs. */
function checkIsolation(ctx: Ctx, pid: number): void {
  const input = '/run/mcpack-tool-attempts.json';
  const planted = join(TOOL.journal, 'planted');
  const gate = uidOf('mcpack-gate');
  writeFileSync(planted, '');
  chownSync(planted, gate, gate);
  writeFileSync(input, JSON.stringify({ pid, priv: ctx.layout.priv, keys: join(ctx.layout.priv, 'keys.json'), credential: TOOL.gateToken, manifest: TOOL.manifest, journal: TOOL.journal }), { mode: 0o644 });
  try {
    const asTool = Object.entries(probeAsToolServer(ctx, ['attempts', input]));
    const done = asTool.filter(([, result]) => result === 'ok').map(([name]) => name);
    // "Not found" would mean a wrong path, not a refusal.
    const odd = asTool.filter(([, result]) => result !== 'ok' && result !== 'EACCES' && result !== 'EPERM').map(([name, result]) => `${name}: ${String(result)}`);
    check(done.length === 0 && odd.length === 0 && asTool.length === 15, 'TU-1', `the tool server can do none of ${asTool.length} things to the gate's files and process: ${asTool.map(([name]) => name).join('; ')}`, `it could: ${done.join('; ')}\nneither done nor refused: ${odd.join('; ')}`);

    // The same attempts where they should work, so TU-1 doesn't pass on a wrong path. Ubuntu's ptrace_scope keeps even
    // the gate's user from another process's memory, so root shows that path is right.
    const { "open the gate's mem": ownMem, ...asGate } = probe(ctx, 'mcpack-gate', ['attempts', input]);
    const mem = probe(ctx, 'root', ['attempts', input, "open the gate's mem"]);
    check(
      Object.values(asGate).every((result) => result === 'ok') && Object.values(mem).join() === 'ok',
      'TU-2',
      `mcpack-gate, the gate's own user, can do ${Object.keys(asGate).length} of them, and root the other (the gate's mem; for mcpack-gate: ${String(ownMem)})`,
      `${JSON.stringify(asGate)} ${JSON.stringify(mem)}`,
    );
  } finally {
    for (const path of [input, planted, `${planted}-renamed`, join(TOOL.journal, 'created')]) rmSync(path, { force: true });
  }
}

/** The running server's process, and who can read its files. */
function checkServer(ctx: Ctx): void {
  const pid = systemctl('show', '--property=MainPID', '--value', TOOL_SERVICE);
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const field = (name: string): string => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1]?.trim() ?? '?';
  const uid = String(uidOf('mcpack-tool'));
  const caps = ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].map(field);
  check(
    field('Uid').split(/\s+/).every((id) => id === uid) && caps.every((set) => /^0+$/.test(set)) && field('NoNewPrivs') === '1' && field('PPid') === '1',
    'server',
    `the service manager runs the server as mcpack-tool (user ${uid}), with no capability and no way to gain one`,
    `Uid ${field('Uid')}, capabilities ${caps.join(' ')}, NoNewPrivs ${field('NoNewPrivs')}, PPid ${field('PPid')}`,
  );

  const own = [TOOL.token, TOOL.key, TOOL.cert];
  const got = OTHERS.flatMap((account) =>
    // The gate's user reads its own copy of the credential, of course.
    Object.entries(probe(ctx, account, ['files', TOOL.data, ...own, ...(account === 'mcpack-gate' ? [] : [TOOL.gateToken])]))
      .filter(([, result]) => result !== 'EACCES')
      .map(([name, result]) => `${account}: ${name}: ${String(result)}`),
  );
  const control = probe(ctx, 'mcpack-tool', ['files', TOOL.data, ...own]);
  rmSync(join(TOOL.data, 'created'), { force: true });
  check(
    got.length === 0 && Object.values(control).every((result) => result === 'ok'),
    'files',
    `no other account can read the server's credential, key or certificate, nor list or write its directory (tried as ${OTHERS.join(', ')}; mcpack-tool can)`,
    [...got, `mcpack-tool: ${JSON.stringify(control)}`].join('\n'),
  );
}

async function legToolUser(ctx: Ctx, fault: ToolFault | undefined): Promise<void> {
  const { layout, secrets } = ctx;
  const impostor = selfSigned();
  if (fault?.afterStart !== true) fault?.apply(ctx, impostor.cert);
  setProfile(ctx, 'tool');
  // Each run counts from nothing.
  for (const path of [TOOL.journal, TOOL.ledger]) rmSync(path, { recursive: true, force: true });

  systemctl('daemon-reload');
  await startServer();
  check(listeners(TOOL_PORT).length > 0, 'server', `${TOOL_SERVICE} is started by the system's service manager and listens on port ${TOOL_PORT}`, spawnSync('/usr/bin/journalctl', ['-u', TOOL_SERVICE, '-n', '20', '--no-pager'], { encoding: 'utf8' }).stdout);
  checkLayout(ctx);

  // ── TU-4, first part: around the gate ───────────────────────────────────────
  const direct = (credential: string, input?: string): string => JSON.stringify(probe(ctx, 'mcpack-agent', ['call', TOOL_URL, TOOL.ca, credential], input));
  const [without, wrong, right] = [direct('none'), direct('wrong'), direct('stdin', secrets.tool)];
  check(
    without === '{"status":401}' && wrong === '{"status":401}' && right === '{"status":200}',
    'TU-4',
    'mcpack-agent calls the server directly: HTTP 401 without a credential and with a wrong one (200 with the right one, which it can\'t read)',
    `without a credential ${without}, with a wrong one ${wrong}, with the right one ${right}`,
  );

  // ── The whole enforce start ─────────────────────────────────────────────────
  const { proxy, approver, api } = await startApproverSide(ctx, join(TOOL.journal, 'approver/approver.sock'));
  const agent = startAgentThroughGrant(ctx, 'agent');
  check((await agent.event('*'))?.event === 'connected', 'gate', 'an enforce start against the remote server: mcpack-agent connected through the one grant', agent.err.join('\n'));
  const started = await gateStarted(agent, 'the gate');
  check(
    /^MCPack: enforce mode: the separate-OS-user check passed: .*upstream declared/.test(started.startupLine) && started.copy.mode === 'enforce' && started.copy.enforcement.failed.length === 0,
    'gate',
    `the startup line says enforce mode and upstream declared: ${started.startupLine}`,
    agent.err.join('\n'),
  );
  check((await agent.waitFor('err', (line) => line.startsWith('su-gate: approver listener'))) === 'su-gate: approver listener active', 'gate', 'the approver listener is active', agent.err.join('\n'));
  if (fault?.afterStart === true) fault.apply(ctx, impostor.cert);

  checkIsolation(ctx, started.pid);
  checkServer(ctx);

  // ── TU-3: a held refund, approved and run once ──────────────────────────────
  const deliveries = (): ReturnType<typeof parseLedger> => (existsSync(TOOL.ledger) ? parseLedger(readFileSync(TOOL.ledger, 'utf8')) : []);
  const call = async (name: string, args: Record<string, unknown>) => resultOf(await agent.request({ op: 'call', name, arguments: args }));
  const lookup = async (): Promise<string> => {
    const result = await call('lookup_invoice', LOOKUP);
    return `${result.isError === true ? 'refused' : 'ran'}: ${textOf(result)}`;
  };
  const ran = (answer: string): boolean => answer.startsWith('ran: ') && answer.includes(LOOKUP.invoice_id);
  const first = await lookup();
  const plan = bodyOf(await call('declare_intent', PLAN));
  const small = await call('issue_refund', { ...SMALL_REFUND, plan_handle: plan.plan_handle });
  const held = bodyOf(await call('issue_refund', { ...LARGE_REFUND, plan_handle: plan.plan_handle }));
  check(ran(first) && small.isError !== true && held.status === 'held' && deliveries().length === 2, 'TU-3', `a lookup and a small refund ran on the tool server; the large refund is held as ${String(held.hold_id)}`, JSON.stringify([first, plan, small, held]));
  const view = (await api('GET', `/v0/holds/${String(held.hold_id)}`, 'approver')).json as HoldView | null;
  const decided = (await api('POST', `/v0/holds/${String(held.hold_id)}/decision`, 'approver', { decision: 'approve', statementDigest: view?.statementDigest })).json as { ok?: boolean } | null;
  let answer = await call('issue_refund', { hold_id: held.hold_id });
  await until(async () => {
    if (bodyOf(answer).status === 'held') answer = await call('issue_refund', { hold_id: held.hold_id });
    return bodyOf(answer).status !== 'held';
  });
  check(decided?.ok === true && textOf(answer).startsWith(`Refunded ${LARGE_REFUND.amount} cents`), 'TU-3', `mcpack-approver approved it, and the agent reads the result: "${textOf(answer)}"`, JSON.stringify([decided, answer]));
  const delivered = checkDelivery(deliveries(), { tool: 'issue_refund', arguments: LARGE_REFUND, ranOnApproval: true });
  check(delivered.ok && deliveries().length === 3, 'TU-3', 'the approved refund reached the tool server once', `${delivered.ok ? '' : delivered.problem}; ${deliveries().length} deliveries`);

  // ── TU-4: the server's place ────────────────────────────────────────────────
  const taken = await impostorOn(ctx, '127.0.0.1', impostor);
  await taken.proc.stop();
  const beside = await impostorOn(ctx, '::1', impostor);
  const reachable = probe(ctx, 'mcpack-agent', ['call', TOOL_URL.replace('127.0.0.1', '[::1]'), TOOL.ca, 'none']);
  const whileBeside = await lookup();
  const besideSaw = await received(beside.proc);
  check(
    taken.event === 'EADDRINUSE' && beside.event === 'listening' && typeof reachable.error === 'string' && besideSaw.connections === 1 && ran(whileBeside) && deliveries().length === 4,
    'TU-4',
    "while the server runs, mcpack-agent can't open its port (EADDRINUSE); it opens the same port on ::1, and the gate's calls still reach the server",
    `on 127.0.0.1: ${taken.event}; on ::1: ${beside.event}, ${JSON.stringify(besideSaw)} (one connection is this check's own: ${JSON.stringify(reachable)}); the call ${whileBeside}`,
  );

  systemctl('stop', TOOL_SERVICE);
  const instead = await impostorOn(ctx, '127.0.0.1', impostor);
  const whileInstead = await lookup();
  const insteadSaw = await received(instead.proc);
  check(
    instead.event === 'listening' && insteadSaw.connections > 0 && insteadSaw.bytes === 0 && insteadSaw.requests === 0 && whileInstead.startsWith('refused: ') && whileInstead.includes('Nothing was sent') && deliveries().length === 4,
    'TU-4',
    `the server is down and mcpack-agent has its port: the gate connected ${insteadSaw.connections} time(s) and sent it nothing; the call was ${whileInstead}`,
    `it ${instead.event}; it received ${JSON.stringify(insteadSaw)}; the call ${whileInstead}`,
  );
  check(agent.err.some((line) => line.includes('upstream "counting" has a certificate MCPack doesn\'t trust')), 'TU-4', "the gate's stderr names the certificate", agent.err.join('\n'));
  await startServer();
  const after = await lookup();
  check(ran(after) && deliveries().length === 5, 'TU-4', 'the server is back, and so are its calls', after);

  // ── The record ──────────────────────────────────────────────────────────────
  await agent.request({ op: 'close' });
  check((await agent.waitFor('err', (line) => line.startsWith('su-gate: exit '))) === 'su-gate: exit 0', 'gate', 'the gate stops: exit 0', agent.err.join('\n'));
  await agent.stop();
  for (const proc of [approver, proxy]) {
    proc.endInput();
    await proc.stop();
  }
  const { keyIds } = JSON.parse(readFileSync(join(layout.secretsDir, 'key-ids.json'), 'utf8')) as { keyIds: { content: string; principal: string } };
  const records = await readFileSinkRecords(join(TOOL.journal, 'evidence'));
  const chain = verifyEvidenceChain(records, { setting: { alg: 'sha384', contentKeyId: keyIds.content, principalKeyId: keyIds.principal } });
  const caller = (records as readonly EvidenceRecord[]).filter((record): record is CallerEvidenceRecord => 'principalKey' in record);
  const notSent = caller.filter((record) => record.rulesFired.includes('call.not_sent'));
  const runs = caller.filter((record) => record.holdId === held.hold_id && record.phase === 'completed');
  check(
    chain.ok && records.length === journalEvidenceLast(TOOL.journal) && notSent.length === 1 && notSent[0]!.phase === 'completed' && runs.length === 1,
    'auditor',
    `the evidence chain holds (${records.length} records, none missing): one completed record for the approved refund, and one call.not_sent, for the call made while mcpack-agent had the port`,
    `${chain.ok ? 'chain ok' : chain.message}; the journal's last ${String(journalEvidenceLast(TOOL.journal))}; ${JSON.stringify(notSent)}; ${JSON.stringify(runs)}`,
  );
  note('TU-1', `what mcpack-tool still can do: read its own credential and key, and answer as the server. See docs/enforce-mode.md`);
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function runLeg(name: string | undefined): Promise<number> {
  const fault = name === undefined ? undefined : FAULTS[name]!;
  const ctx = contextOf('', false);
  const restore = snapshot(ctx);
  try {
    return await runBody('tool-user', ctx, () => legToolUser(ctx, fault), fault === undefined ? undefined : { name: name!, what: fault.what });
  } finally {
    systemctl('stop', TOOL_SERVICE);
    restore();
    fault?.undo?.(ctx);
  }
}

/** Every fault in a process of its own; then the leg without one. */
function selfTest(): number {
  const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
  const again = (...args: readonly string[]) => spawnSync(process.execPath, [...process.execArgv, THIS_FILE, 'run', ...args], { encoding: 'utf8', env, timeout: 10 * WAIT_MS });
  let problems = 0;
  const report = (ok: boolean, line: string, run: ReturnType<typeof again>): void => {
    out(`${ok ? 'PASS' : 'FAIL'}  self-test ${line}`);
    if (ok) return;
    problems += 1;
    out(`${run.stdout}${run.stderr}`);
  };
  for (const [name, { fails: [role, line, because] }] of Object.entries(FAULTS)) {
    const run = again('--fault', name);
    const lines = run.stdout.split('\n');
    const failed = lines.flatMap((text, i) => (text.startsWith('FAIL  ') ? [i] : []));
    const detail = failed.length === 1 ? lines.slice(failed[0]! + 1).filter((text) => text.startsWith('      ')).join('\n') : '';
    const ok = run.status === 1 && failed.length === 1 && lines[failed[0]!]!.startsWith(`FAIL  ${role.padEnd(9)} ${line}`) && detail.includes(because);
    report(ok, `${name}: exit ${String(run.status)}; ${failed.map((i) => lines[i]!).join(' | ')}`, run);
  }
  const healthy = again();
  report(healthy.status === 0, `the leg without a fault, after all of them: exit ${String(healthy.status)}`, healthy);
  return problems === 0 ? 0 : 1;
}

async function main(args: readonly string[]): Promise<number> {
  const fault = optionOf(args, '--fault');
  const known = args[0] === 'self-test' ? args.length === 1 : args[0] === 'run' && (args.length === 1 || (args.length === 3 && fault !== undefined && Object.hasOwn(FAULTS, fault)));
  if (!known) {
    out(`usage: tool-user.ts run [--fault ${Object.keys(FAULTS).join('|')}] | self-test`);
    return 2;
  }
  if (process.env.CI !== 'true' || process.getuid?.() !== 0) {
    out('tool-user: this starts a service as another account and changes installed files; it runs only on a CI runner as root (CI=true, user 0).');
    return 2;
  }
  return args[0] === 'self-test' ? selfTest() : runLeg(fault);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === THIS_FILE;
if (isMain) process.exit(await main(process.argv.slice(2)));
