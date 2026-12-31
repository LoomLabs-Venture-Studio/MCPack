/**
 * The test servers for the cross-agent part of the live test (`docs/live-test.md` section 5; 21C contracts §3, XA-1,
 * XA-2). Two clients, "A" and "B", each start their own copy of one gate (proxy mode) over stdio, on one journal, in
 * front of the same no-op upstream (`rc21c-upstream.mjs`): `read_customer` is labelled `pii`, and `send_email` is held
 * once the person's session has reached `pii`.
 *
 *   --gate watch|enforce --agent a|b [--person alice|bob]   the gate; each client entry is one command
 *   --control --agent a|b                                   the gate-off control: the upstream straight to the client
 *
 * How a copy knows who calls: over stdio there is no token. Copies on one journal must have one configuration, so
 * each copy has the same static principal, and this server replaces it, through an internal seam, with the copy's own
 * agent (`--agent`) and person (`--person`, the `userKey`). A real deployment reads both from a token. Enforce mode
 * goes through MCPack's own test seam for the separate-OS-user check, as `rc21a-server.ts` does, with a separate
 * approver.
 *
 * `--fault <name>` breaks the gate on purpose, for `rc21c-self-check.ts --fault` only.
 *
 * What it records in `<dir>/<watch|enforce|control>`: `upstream.jsonl` (every call the upstream got),
 * `wire-<agent>[-bob].jsonl` (what each client sent and got), `gate.log`; the evidence is in `journal/evidence/`.
 *
 * @since v2.0 (Phase 21)
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createOnce, makeRoot, newKeyFile, rootPaths, shortJson } from './rc21a-server.js';
import type { GateMode, Marker, RootPaths } from './rc21a-server.js';
import { appendLine, parseLog, tappedStdio } from './rc21a-upstream.mjs';
import type { Json } from './rc21a-upstream.mjs';
import { SPARE_TOOL, TOOLS, runUpstream } from './rc21c-upstream.mjs';
import { ownToken, removeRootTokens } from './approver-token.js';

export const UPSTREAM_ID = 'crosstest';
const DEPLOYMENT_ID = 'mcpack-rc21c';
const AGENT_ROLE = 'agent';
const APPROVER_ROLE = 'privacy';
export const RULE_ID = 'after_customer';

export const FAULTS = ['no-label', 'separate-journals', 'one-name', 'no-approval'] as const;
export type Fault = (typeof FAULTS)[number];
export type Agent = 'a' | 'b';
export type Person = 'alice' | 'bob';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const SELF = fileURLToPath(import.meta.url);
const UPSTREAM = join(HERE, 'rc21c-upstream.mjs');
const DEFAULT_DIR = join(homedir(), 'mcpack-rc21c');
const TAG = 'rc21c-server';
const MARKER: Marker = { file: 'RC21C-DEPLOYMENT', text: 'MCPack cross-agent live test: test keys, a test journal and logs. Remove it with --reset.\n' };
const say = (text: string): void => void process.stderr.write(`${TAG}: ${text}\n`);
const out = (text = ''): void => void process.stdout.write(`${text}\n`);

/** The wire log of one client entry. */
export const wireFile = (paths: RootPaths, agent: Agent, person: Person = 'alice'): string =>
  join(paths.root, `wire-${agent}${person === 'alice' ? '' : `-${person}`}.jsonl`);

/** The rulebook that goes in the manifest. `no-label` moves the label off `read_customer` to an unused tool. */
function rulebook(fault: Fault | undefined): Json {
  const labelled = { dataClasses: ['pii'] };
  return {
    version: 1,
    tools: {
      [`${UPSTREAM_ID}.read_customer`]: { needsPlan: false, sideEffects: 'none', ...(fault === 'no-label' ? {} : labelled) },
      [`${UPSTREAM_ID}.send_email`]: {
        needsPlan: false,
        effect: 'sends an email',
        sideEffects: 'once',
        hold: { approverRole: APPROVER_ROLE, when: [{ id: RULE_ID, session: 'reached', dataClass: 'pii' }] },
      },
      ...(fault === 'no-label' ? { [`${UPSTREAM_ID}.spare`]: { needsPlan: false, sideEffects: 'none', ...labelled } } : {}),
    },
    planApproverRole: APPROVER_ROLE,
    planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
  };
}

// ─── The gate role ───────────────────────────────────────────────────────────────

interface GateOptions {
  readonly mode: GateMode;
  readonly dir: string;
  readonly agent: Agent;
  readonly person: Person;
  readonly fault?: Fault;
}

async function runGate({ mode, dir, agent, person, fault }: GateOptions): Promise<void> {
  const paths = rootPaths(dir, mode);
  makeRoot(dir, paths, MARKER);
  const journal = fault === 'separate-journals' && agent === 'b' ? `${paths.journal}-b` : paths.journal;
  const [{ createProxyBackend, readUpstreams }, { PROXY_CONFIG_KEYS, assemble, servingSurface, startAssembled }, { keyFileKeys }, { KEY_PURPOSES }, { loadManifest, manifestToolEntry }, { createStaticPrincipal }, { tokenApprover }, { HEALTHY_IO, enforceFixture }] =
    await Promise.all([
      import('../../src/proxy.js'),
      import('../../src/serve.js'),
      import('../support/memory-keys.js'),
      import('../../src/keys/provider.js'),
      import('../../src/manifest/manifest.js'),
      import('../../src/identity/static.js'),
      import('../support/separate-approver.js'),
      import('../support/enforce.js'),
    ]);
  createOnce(paths.keys, () => newKeyFile(KEY_PURPOSES));
  createOnce(paths.token, () => `${randomBytes(32).toString('base64url')}\n`);
  ownToken(paths.token);
  const tools = fault === 'no-label' ? [...TOOLS, SPARE_TOOL] : TOOLS;
  const manifestText = `${JSON.stringify(
    {
      mcpackManifest: 1,
      deployment: { id: DEPLOYMENT_ID, generation: 1 },
      evidence: { profile: 'facts' },
      rulebook: rulebook(fault),
      tools: tools.map((tool) => manifestToolEntry({ ...tool, inputSchema: { ...tool.inputSchema } } as never, UPSTREAM_ID)),
    },
    null,
    2,
  )}\n`;
  if (!existsSync(paths.manifest) || readFileSync(paths.manifest, 'utf8') !== manifestText) {
    const temp = `${paths.manifest}.${process.pid}.tmp`;
    writeFileSync(temp, manifestText, { mode: 0o600 });
    renameSync(temp, paths.manifest);
  }
  chmodSync(paths.manifest, 0o600);
  const gateLog = (text: string): void => appendLine(paths.gateLog, `${new Date().toISOString()}  p${process.pid} agent ${agent}  ${text}`);
  gateLog(`starting: ${mode} gate for ${person}, node ${process.version}`);

  // The configured static principal is the same in every copy: it is part of the configuration that copies on one
  // journal must share. This copy's own agent and person replace it below.
  const shared = { issuer: 'static', subject: 'rc21c-agent', tenant: 'local', userKey: JSON.stringify(['static', 'rc21c']), role: AGENT_ROLE };
  const who = fault === 'one-name' ? 'alice' : person;
  const caller = createStaticPrincipal({ ...shared, subject: `rc21c-agent-${agent}`, userKey: JSON.stringify(['static', `rc21c-${who}`]) });
  const approver = tokenApprover({ token: readFileSync(paths.token, 'utf8').trim(), subject: 'rc21c-approver', role: APPROVER_ROLE, caller: shared });
  const upstreamArgs = ['--no-warnings', UPSTREAM, '--upstream', `--log=${paths.upstreamLog}`, ...(fault === 'no-label' ? ['--spare'] : [])];
  const base = {
    roles: { [AGENT_ROLE]: { tools: tools.map((tool) => `${UPSTREAM_ID}.${tool.name}`) }, [APPROVER_ROLE]: { tools: [] } },
    keys: keyFileKeys(paths.keys),
    manifest: { file: paths.manifest, hash: loadManifest(paths.manifest).hash },
    journal: { dir: journal },
    holdPrompt: 'none' as const,
    upstreams: [{ id: UPSTREAM_ID, transport: 'stdio' as const, command: process.execPath, args: upstreamArgs }],
  };
  const config =
    mode === 'watch'
      ? { ...base, identity: { static: shared } }
      : { ...base, ...approver, enforce: { ...enforceFixture(), upstreamCode: [HERE] } };
  // The test seam (21A-17a): a client entry can't pass the separate-OS-user check, so the seam answers it.
  const io = { ...HEALTHY_IO, lstat: (path: string) => (/\.ts$/.test(path) ? { type: 'file' as const, uid: 0, mode: 0o100700 } : HEALTHY_IO.lstat!(path)) };
  // What `startProxy` does, with one test seam: the copy's caller replaces the configured static principal, so copies
  // with the same configuration can act for different agents and people. A real deployment reads both from a token.
  const upstream = readUpstreams(base.upstreams);
  if (Object.hasOwn(upstream, 'transport')) throw new Error('a stdio upstream was expected');
  const proxied = await createProxyBackend(upstream as never, { secrets: [] });
  const assembled = assemble(config as never, {
    ...(mode === 'enforce' ? { enforceIo: io } : {}),
    backend: proxied.backend,
    toolDefinitions: proxied.toolDefinitions,
    listed: proxied.listed,
    serverInfo: proxied.serverInfo,
    configKeys: PROXY_CONFIG_KEYS,
    upstream: { ...upstream, forwardedEnv: proxied.forwardedEnv, secrets: [] },
  } as never);
  const surface = servingSurface(await startAssembled({ ...assembled, stdioPrincipal: caller }));
  const { handle, serveStdio, createApproverListener } = surface;
  let listener: { close?: () => Promise<void> } | undefined;
  let approving: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | undefined;
  const stop = (why: string): Promise<void> => {
    stopping ??= (async () => {
      gateLog(`stop: ${why}`);
      clearInterval(approving);
      await handle.destroy();
      await listener?.close?.();
      gateLog('stopped');
      process.exit(0);
    })();
    return stopping;
  };
  if (mode === 'enforce') listener = (await createApproverListener()) as typeof listener;
  if (fault === 'no-approval' && mode === 'enforce') approving = autoApprove(journal, paths.token);
  const taps = tappedStdio(wireFile(paths, agent, person));
  taps.input.once('end', () => void stop('stdin closed'));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => void stop(signal));
  await serveStdio({ input: taps.input, output: taps.output });
  say(`MCPack cross-agent live-test gate, ${mode} mode, agent ${agent} for ${person}; no-op tools`);
  say(`node ${process.version}, pid ${process.pid}, root: ${paths.root}`);
  gateLog('ready');
  say('ready');
}

/** The `no-approval` fault: a held email is approved by nobody's decision, a moment after it is held. */
function autoApprove(journal: string, token: string): NodeJS.Timeout {
  const cli = (...args: string[]): Promise<string> =>
    new Promise((done) => {
      const child = spawn(process.execPath, [join(REPO, 'dist/bin/mcpack-approve.js'), ...args, '--journal', journal, '--token-file', token]);
      let text = '';
      child.stdout.on('data', (chunk: Buffer) => (text += String(chunk)));
      child.on('close', () => done(text));
      child.on('error', () => done(''));
    });
  return setInterval(() => {
    void cli('list', '--status', 'pending').then((text) => {
      const hold = /hold_[A-Za-z0-9_-]+/.exec(text)?.[0];
      if (hold !== undefined) return cli('approve', hold);
    });
  }, 1_500);
}

// ─── Terminal commands ───────────────────────────────────────────────────────────

const readLog = (path: string): Json[] => (existsSync(path) ? parseLog(readFileSync(path, 'utf8')) : []);

/** `--check`: what each mode recorded. Read-only. Exit 0 when each gate's journal and evidence chain verify. */
async function checkCommand(dir: string): Promise<number> {
  if (!existsSync(dir)) {
    out(`no deployment at ${dir}: no client has started a server on it`);
    return 1;
  }
  let failed = false;
  let any = false;
  for (const name of ['control', 'watch', 'enforce'] as const) {
    const paths = rootPaths(dir, name);
    if (!existsSync(paths.root)) continue;
    any = true;
    out(`== ${name} (${paths.root})`);
    for (const [agent, person] of [['a', 'alice'], ['b', 'alice'], ['b', 'bob']] as const) {
      const wire = readLog(wireFile(paths, agent, person));
      if (wire.length === 0) continue;
      const client = wire.find((event) => event.ev === 'client');
      out(`  client ${agent.toUpperCase()} for ${person}: ${client === undefined ? '(none yet)' : shortJson(client.clientInfo)}`);
      for (const event of wire) {
        if (event.ev === 'result') out(`    got from ${String(event.tool).padEnd(14)} ${shortJson(event.text, 160)}`);
        else if (event.ev === 'error') out(`    error ${String(event.tool)}: ${String(event.message)}`);
      }
    }
    out('  what reached the upstream (in order):');
    for (const event of readLog(paths.upstreamLog)) out(`    upstream  ${String(event.tool).padEnd(14)} ${shortJson(event.args)}`);
    if (name === 'control') continue;
    if (!existsSync(paths.sink)) {
      out('  evidence: none yet (the drain sends records to the sink a few seconds after a call)');
      continue;
    }
    const [{ readFileSinkRecords }, { verifyEvidenceChain }, { runMcpackCli }] = await Promise.all([
      import('../../src/evidence/file-sink-reader.js'),
      import('../../src/evidence/verify.js'),
      import('../../src/journal/tool.js'),
    ]);
    const records = (await readFileSinkRecords(paths.sink)) as Json[];
    for (const record of records) {
      if (!('principalKey' in record)) continue;
      out(`  evidence  #${String(record.evidenceSeq).padStart(3)} ${String(record.phase).padEnd(11)} ${String(record.tool).padEnd(14)} outcome=${String(record.outcome)} rules=${shortJson(record.rulesFired ?? [])} wouldBe=${shortJson(record.wouldBe ?? null)}`);
    }
    let stdout = '';
    const code = await runMcpackCli(['journal', 'verify', paths.journal, '--json'], { stdout: { write: (text: string) => void (stdout += text) }, stderr: { write: () => undefined } });
    const report = JSON.parse(stdout || 'null') as { damage: unknown; settings: Array<{ alg: string; contentKeyId: string; principalKeyId: string }>; evidenceSeq: { last: number } | null } | null;
    const setting = report?.settings?.[0];
    out(`  journal verify: ${code === 0 && report?.damage === null ? 'PASS' : 'FAIL'}`);
    if (code !== 0 || setting === undefined) {
      failed = true;
      continue;
    }
    const chain = verifyEvidenceChain(records as never, { setting: { alg: setting.alg, contentKeyId: setting.contentKeyId, principalKeyId: setting.principalKeyId } as never });
    const behind = (report?.evidenceSeq?.last ?? 0) - (chain.ok ? (chain.last?.evidenceSeq ?? 0) : 0);
    out(`  evidence chain: ${chain.ok ? 'PASS' : 'FAIL'} (${records.length} records in the sink${behind > 0 ? `; ${behind} still to be sent, run --check again` : ''})`);
    if (!chain.ok || behind > 0) failed = true;
  }
  if (!any) {
    out('no mode has run yet');
    return 1;
  }
  return failed ? 1 : 0;
}

export function resetCommand(dir: string): number {
  // Removing a link would leave what it points to, and say it was removed.
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    out(`refused: ${dir} is a symbolic link: give the directory itself`);
    return 1;
  }
  if (!existsSync(dir)) {
    out(`nothing to remove: ${dir} doesn't exist`);
    return 0;
  }
  if (!existsSync(join(dir, MARKER.file))) {
    out(`refused: ${dir} has no ${MARKER.file} marker, so this server didn't make it`);
    return 1;
  }
  rmSync(dir, { recursive: true, force: true });
  removeRootTokens(dir, ['watch', 'enforce', 'control', 'fault']);
  out(`removed ${dir}`);
  return 0;
}

/** The entries of each client: A has three, B has four (the fourth acts for another person). */
const ENTRIES = {
  A: [
    ['mcpack-a-control', '--control --agent a'],
    ['mcpack-a-watch', '--gate watch --agent a'],
    ['mcpack-a-enforce', '--gate enforce --agent a'],
  ],
  B: [
    ['mcpack-b-control', '--control --agent b'],
    ['mcpack-b-watch', '--gate watch --agent b'],
    ['mcpack-b-enforce', '--gate enforce --agent b'],
    ['mcpack-b-bob', '--gate enforce --agent b --person bob'],
  ],
} as const;

function printConfig(dir: string): number {
  const plain = /^[A-Za-z0-9._/+-]+$/;
  if (!plain.test(REPO) || !plain.test(dir)) {
    out('refused: the repository path and the deployment directory may hold only letters, digits and . _ / + -');
    out('(no spaces or quotes), so the client entries need no quoting. Move the checkout, or give another --dir.');
    return 1;
  }
  const nvm = existsSync(join(homedir(), '.nvm', 'nvm.sh'));
  const select = nvm ? '. ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && ' : '';
  const line = (role: string): string => `cd ${REPO} && ${select}exec npx --no-install tsx test/harness/rc21c-server.ts ${role} --dir ${dir}`;
  out(`repository: ${REPO}`);
  out(`deployment directory: ${dir}`);
  out(`node selection: ${nvm ? 'nvm, 22.23.3' : `none (no ~/.nvm/nvm.sh); this shell runs node ${process.version}`}`);
  const distro = process.env.WSL_DISTRO_NAME;
  const wsl = distro !== undefined && distro !== '';
  out(`WSL distribution: ${wsl ? distro : '(not in WSL)'}`);
  out('');
  out('CLIENT A (Claude Code): run these three commands in a terminal:');
  for (const [name, role] of ENTRIES.A) out(`   claude mcp add ${name} -- bash -c '${line(role)}'`);
  out('');
  const entries = (command: string, lead: readonly string[]): Json => ({
    mcpServers: Object.fromEntries(ENTRIES.B.map(([name, role]) => [name, { command, args: [...lead, line(role)] }])),
  });
  out('CLIENT B (Claude Desktop, or another client with an "mcpServers" file): add these entries to "mcpServers":');
  for (const text of JSON.stringify(entries('bash', ['-c']), null, 2).split('\n')) out(`   ${text}`);
  if (wsl) {
    out('');
    out('   A client on Windows starts the server inside WSL: use these entries instead:');
    for (const text of JSON.stringify(entries('wsl.exe', ['-d', distro, '-e', 'bash', '-c']), null, 2).split('\n')) out(`   ${text}`);
  }
  return 0;
}

const USAGE = `Usage: npx tsx test/harness/rc21c-server.ts <role or command> [--dir <path>]

MCPack's live-test server for the cross-agent rules (runbook: docs/live-test.md, section 5). Run it from the repository
root. No-op tools: nothing is read, sent or changed anywhere.

Roles (a client's command):
  --gate watch|enforce --agent a|b [--person alice|bob]   the gate; --person defaults to alice
  --control --agent a|b                                   the gate-off control: the upstream straight to the client

Commands (run in a terminal, not by a client):
  --check           what each mode recorded: what each client got, what reached the upstream, each gate's evidence
  --reset           remove the deployment directory
  --print-config    the client entries with this machine's absolute paths
  -h, --help        print this help

Options:
  --dir <path>      the deployment directory (default ~/mcpack-rc21c)
`;

class UsageError extends Error {}

interface Parsed {
  readonly role: 'gate' | 'control' | 'check' | 'reset' | 'print-config' | 'help';
  readonly dir: string;
  readonly mode?: GateMode;
  readonly agent: Agent;
  readonly person: Person;
  readonly fault?: Fault;
}

export function readArguments(argv: readonly string[]): Parsed {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        dir: { type: 'string' },
        gate: { type: 'string' },
        control: { type: 'boolean' },
        agent: { type: 'string' },
        person: { type: 'string' },
        fault: { type: 'string' },
        check: { type: 'boolean' },
        reset: { type: 'boolean' },
        'print-config': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (error: unknown) {
    throw new UsageError((error as Error).message);
  }
  if (values.dir === '') throw new UsageError('--dir must not be empty');
  const dir = typeof values.dir === 'string' ? resolve(values.dir) : DEFAULT_DIR;
  const agent = values.agent ?? 'a';
  const person = values.person ?? 'alice';
  if (values.help === true) return { role: 'help', dir, agent: 'a', person: 'alice' };
  const roles = (['gate', 'control', 'check', 'reset', 'print-config'] as const).filter((name) => values[name] !== undefined && values[name] !== false);
  if (roles.length > 1) throw new UsageError(`give one role or command, not ${roles.map((r) => `--${r}`).join(' and ')}`);
  const role = roles[0];
  if (role === undefined) throw new UsageError('give a role or a command (see --help)');
  if ((role === 'gate' || role === 'control') && values.agent === undefined) throw new UsageError(`--${role} needs --agent a or b`);
  if (agent !== 'a' && agent !== 'b') throw new UsageError('--agent takes a or b');
  if (person !== 'alice' && person !== 'bob') throw new UsageError('--person takes alice or bob');
  if (values.fault !== undefined && !(FAULTS as readonly string[]).includes(String(values.fault))) throw new UsageError(`--fault takes one of ${FAULTS.join(', ')}`);
  if (role === 'gate') {
    if (values.gate !== 'watch' && values.gate !== 'enforce') throw new UsageError('--gate takes watch or enforce');
    return { role, dir, agent, person, mode: values.gate, ...(values.fault === undefined ? {} : { fault: values.fault as Fault }) };
  }
  return { role, dir, agent, person };
}

async function main(): Promise<number | undefined> {
  let args: Parsed;
  try {
    args = readArguments(process.argv.slice(2));
  } catch (error: unknown) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${TAG}: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  switch (args.role) {
    case 'help':
      out(USAGE.trimEnd());
      return 0;
    case 'check':
      return checkCommand(args.dir);
    case 'reset':
      return resetCommand(args.dir);
    case 'print-config':
      return printConfig(args.dir);
    case 'control': {
      const paths = rootPaths(args.dir, 'control');
      makeRoot(args.dir, paths, MARKER);
      await runUpstream(paths.upstreamLog, wireFile(paths, args.agent, args.person));
      say(`control (the upstream, gate off): ready; root ${paths.root}`);
      return undefined;
    }
    case 'gate':
      try {
        await runGate({ mode: args.mode!, dir: args.dir, agent: args.agent, person: args.person, ...(args.fault === undefined ? {} : { fault: args.fault }) });
      } catch (error: unknown) {
        say(`could not start: ${(error as Error)?.message ?? String(error)}`);
        return 1;
      }
      return undefined;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === SELF) {
  const code = await main();
  if (code !== undefined) process.exit(code);
}
