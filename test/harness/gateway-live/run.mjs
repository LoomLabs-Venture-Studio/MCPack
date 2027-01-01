/**
 * The live run (docs/gateway-live-run.md), the container's entry point, as root. It lays out the reference deployment, runs
 * one gate in front of six sources, first in watch mode and then in enforce mode through the launcher, and prints one line
 * for each step: PASS, or FAIL with why. It exits 0 only if every step passed. `--stand-in` puts local servers in place of
 * Stripe and Linear; MCPACK_LIVE_FAULT plants one fault, which must make the run fail.
 *
 * Keys are read from /keys, which only root may enter, in both modes: with `--stand-in` run.sh mounts two made-up ones. They
 * are copied into memory only, where docs/enforce-mode.md ("Keys at rest") puts them: /run is a --tmpfs of run.sh's. Every key is searched for in everything printed or written, and on the container's own disk.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, chownSync, existsSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { manifestToolPins, readFileSinkRecords } from '@llvs/mcpack';
import { checkKeys, checkProject, checkRemoteCall, createBudget, createScanner, shapeProblem } from './guards.mjs';

const standIn = process.argv.includes('--stand-in');
const fault = process.env.MCPACK_LIVE_FAULT ?? '';
const FAULTS = ['live-key', 'swapped-keys', 'two-projects', 'other-project', 'over-budget', 'leak-key', 'delete', 'approve-denied'];
if (fault !== '' && !(standIn && FAULTS.includes(fault))) {
  console.log(`MCPACK_LIVE_FAULT is for --stand-in, and one of: ${FAULTS.join(', ')}`);
  process.exit(2);
}

// The one Linear project the run may work in. The stand-in has one of its own name; a real run must be told which.
const flag = process.argv.indexOf('--linear-project');
const PROJECT = standIn ? 'Stand-in project' : flag === -1 ? undefined : process.argv[flag + 1];
if (PROJECT === undefined || PROJECT === '') {
  console.log('--linear-project <name> is needed: the one Linear project the run may work in');
  process.exit(2);
}

const NODE = '/opt/mcpack-node/bin/node';
const BIN = '/opt/mcpack-gate/node_modules/@llvs/mcpack/dist/bin';
const PRIV = '/srv/mcpack-gate/private';
const JOURNAL = `${PRIV}/journal`;
// In memory: the gate's keys and credentials, the tool server's own, the approver's token, the stand-ins', new certificates.
const KEYS = '/run/mcpack-keys';
const TOOL = '/run/mcpack-tool';
const APPROVER = '/dev/shm/mcpack-approver';
const APPROVER_TOKEN = `${APPROVER}/approver.token`;
const STANDIN = '/run/mcpack-standin';
const NEW = '/run/mcpack-new';
const TMPFS = 0x01021994;
const inMemory = (path) => statfsSync(path).type === TMPFS;
const WRAPPER = '/usr/local/sbin/mcpack-gate-launcher';
const PYTHON = '/opt/mcpack-upstream/python/bin/python';
const WAIT = 60_000;
const DATE = new Date().toISOString().slice(0, 10);
const NAME = `MCPack live run ${DATE}`;
const RUN = randomBytes(4).toString('hex');
const EMAIL = (who) => `mcpack-live-${who}-${RUN}@example.test`;
const NOTE = `issue text ${RUN}`;

const secrets = [];
let scanner = createScanner(secrets);
const addSecret = (value) => {
  const found = scanner.found;
  secrets.push(value);
  scanner = createScanner(secrets);
  scanner.found = found;
  return value;
};
const printed = [];
const emit = (line) => {
  const clean = scanner.clean(line);
  printed.push(clean);
  console.log(clean);
};
/** The start of a server's text, for a message. Searched whole first: a cut could leave part of a key that no search finds. */
const cut = (text, most) => (scanner.has(text) ? '<withheld: it holds a key>' : text.slice(0, most));
let failed = false;
/** The project and team the set-up found. */
let target;
/** Each create sent or approved: `maybe` until the server shows it was made, or MCPack that it never went out (`none`). */
const creates = [];
const create = (kind) => {
  const attempt = { kind, state: 'maybe' };
  creates.push(attempt);
  return attempt;
};
/** The create each held call would make, by hold ID. */
const heldCreates = new Map();
const tally = (state) => {
  const of = (kind) => creates.filter((each) => each.kind === kind && each.state === state).length;
  return `${of('stripe')} Stripe customer(s) and ${of('linear')} Linear issue(s)`;
};
/** The one way out, at every end: what was made, then the verdict. */
function end() {
  emit(`      made: ${tally('made')}; may have been made: ${tally('maybe')}. All are named "${NAME}", the issues in the project "${target?.project ?? PROJECT}"; nothing was deleted. Remove them by hand.`);
  if (scanner.found) {
    failed = true;
    emit('FAIL  keys: a key was about to be printed; it was replaced by <KEY> above');
  }
  emit(failed ? `live run FAILED (run ${RUN})` : `live run passed (run ${RUN}${standIn ? ', against stand-ins: nothing here says what Stripe or Linear do' : ''})`);
  process.exit(failed ? 1 : 0);
}
// Nothing may reach the terminal unsearched, a crash included.
process.on('uncaughtException', (error) => {
  failed = true;
  emit(`FAIL  crash: ${error?.stack ?? error}`);
  end();
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    failed = true;
    emit(`FAIL  ${signal}: the run was stopped`);
    end();
  });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, what, ms = 30_000) {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(200)) {
    if (await condition()) return;
  }
  throw new Error(`timed out waiting for ${what}`);
}
const must = (ok, why) => {
  if (!ok) throw new Error(why);
};
/** One step: its one line. A step that fails ends the run when what follows depends on it. */
async function step(label, body, { fatal = false } = {}) {
  try {
    const said = await body();
    emit(`PASS  ${label}${said === undefined ? '' : `: ${said}`}`);
  } catch (error) {
    failed = true;
    emit(`FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`);
    for (const line of gateLines.slice(-12)) emit(`      gate: ${line}`);
    if (fatal) await finish();
  }
}

// ── Users, files, processes ─────────────────────────────────────────────────
const as = (user, argv) => ['/usr/bin/setpriv', `--reuid=${user}`, `--regid=${user}`, '--init-groups', '--', ...argv];
function runAs(user, argv, input) {
  const [command, ...args] = as(user, ['/usr/bin/env', '-i', 'PATH=/opt/mcpack-node/bin:/usr/bin:/bin', 'HOME=/srv/mcpack-gate', ...argv]);
  const done = spawnSync(command, args, { encoding: 'utf8', input, timeout: WAIT, cwd: '/srv/mcpack-gate' });
  return { code: done.status, out: done.stdout ?? '', err: done.stderr ?? '' };
}
const ids = (user) => [Number(execFileSync('id', ['-u', user], { encoding: 'utf8' })), Number(execFileSync('id', ['-g', user], { encoding: 'utf8' }))];
/** Every file the run writes: searched for the keys first, unless it is where a key belongs, which is in memory. */
function put(path, data, user = 'root', mode = 0o600, { isKey = false } = {}) {
  must(isKey || !scanner.has(data), `refused to write a key into ${path}`);
  must(!isKey || inMemory(dirname(path)), `refused to write a key on a disk: ${path}`);
  writeFileSync(path, data, { mode });
  chownSync(path, ...ids(user));
}
/** One line from the middle of a private key's file, where the private numbers are: what a search for the key looks for. */
function addPrivateKey(pem) {
  const body = String(pem).split('\n').filter((line) => line !== '' && !line.startsWith('-----'));
  addSecret(body[Math.floor(body.length / 2)]);
}
/** A CA and one certificate for 127.0.0.1, made in memory with the commands of docs/enforce-mode.md; the CA's key is gone after. */
function certificates() {
  must(inMemory('/run'), '/run is not in memory');
  execFileSync('sh', ['-c', `set -eu; umask 077; mkdir -p ${NEW}; cd ${NEW}
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj '/CN=mcpack-tool CA' -keyout ca-key.pem -out tool-ca.pem
openssl req -new -newkey rsa:3072 -nodes -subj '/CN=127.0.0.1' -keyout key.pem -out server.csr
printf 'basicConstraints=critical,CA:FALSE\\nextendedKeyUsage=serverAuth\\nsubjectAltName=IP:127.0.0.1\\n' > server.ext
openssl x509 -req -days 365 -in server.csr -CA tool-ca.pem -CAkey ca-key.pem -set_serial 1 -extfile server.ext -out cert.pem`], { stdio: 'ignore' });
  const read = (file) => readFileSync(join(NEW, file));
  const made = { cert: read('cert.pem'), key: read('key.pem'), ca: read('tool-ca.pem') };
  addPrivateKey(made.key);
  addPrivateKey(read('ca-key.pem'));
  rmSync(NEW, { recursive: true });
  return made;
}
const servers = new Map();
const serverLines = [];
/** Start one HTTPS server as `user`; resolves once it listens. */
async function startServer(name, user, port, files, extra = []) {
  const argv = [NODE, '/opt/mcpack-tools/servers.mjs', `--name=${name}`, `--port=${port}`, `--cert=${files.cert}`, `--key=${files.key}`, `--token-file=${files.token}`, ...extra];
  const [command, ...args] = as(user, argv);
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: '/' });
  createInterface({ input: child.stderr }).on('line', (line) => {
    serverLines.push(line);
    emit(`      ${name}: ${line}`);
  });
  await new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).once('line', resolve);
    child.once('close', () => reject(new Error(`the ${name} server didn't start`)));
  });
  servers.set(name, child);
}
async function stopServer(name) {
  const child = servers.get(name);
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.kill('SIGKILL');
  await closed;
}

const MAIL_FILES = { cert: '/srv/mcpack-tools/cert.pem', key: `${TOOL}/key.pem`, token: `${TOOL}/token` };

// ── The sources, the manifest and the deployment ────────────────────────────
const stdio = (id, command, args) => ({ id, transport: 'stdio', command, args });
const python = (id) => stdio(id, PYTHON, ['-I', '-m', 'mcp_server_time', '--local-timezone', 'UTC']);
const SOURCES = {
  fs: stdio('fs', NODE, ['/opt/mcpack-upstream/node/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js', '/srv/mcpack-gate/files']),
  time: python('time'),
  time2: python('time2'),
  mail: { id: 'mail', url: 'https://127.0.0.1:17443/mcp', keyFile: `${KEYS}/mail-token`, caFile: '/opt/mcpack-gate/tool-ca.pem' },
  stripe: { id: 'stripe', url: standIn ? 'https://127.0.0.1:17451/' : 'https://mcp.stripe.com', keyFile: `${KEYS}/stripe-key`, ...(standIn ? { caFile: '/opt/mcpack-gate/standin-ca.pem' } : {}) },
  linear: { id: 'linear', url: standIn ? 'https://127.0.0.1:17452/mcp' : 'https://mcp.linear.app/mcp', keyFile: `${KEYS}/linear-key`, ...(standIn ? { caFile: '/opt/mcpack-gate/standin-ca.pem' } : {}) },
};
const ALWAYS = ['fs', 'time', 'mail', 'stripe', 'linear'];
const OWN = [{ name: 'note', description: 'Write a short note to the case file.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }];

const pinned = new Map();
function pins(id) {
  if (!pinned.has(id)) {
    const source = SOURCES[id];
    const target = source.url === undefined ? ['--', source.command, ...source.args] : ['--url', source.url, '--bearer', source.keyFile, ...(source.caFile ? ['--ca', source.caFile] : [])];
    const done = runAs('mcpack-gate', [NODE, `${BIN}/mcpack.js`, 'manifest', 'pins', '--upstream', id, ...target]);
    must(done.code === 0, `mcpack manifest pins --upstream ${id} exited ${done.code}: ${done.err.trim()}`);
    pinned.set(id, JSON.parse(done.out));
  }
  return pinned.get(id);
}

/** The reads; `stripe_api_read` also labels what it answers as customer data. */
const READS = ['fs.list_directory', 'time.get_current_time', 'time2.get_current_time', 'mail.list_sent', 'stripe.get_stripe_account_info', 'stripe.stripe_api_read', 'linear.ListIssues'];
const reachedCustomers = [{ id: 'after_customer_data', session: 'reached', dataClass: 'customer' }];
const issueTool = 'linear.CreateIssue';
/** Every tool needs a rule. What the run doesn't know is held for a person, and isn't in the agent's role. */
function rule(name) {
  if (name === 'stripe.stripe_api_read') return { needsPlan: true, sideEffects: 'none', dataClasses: ['customer'] };
  if (READS.includes(name)) return { needsPlan: false, sideEffects: 'none' };
  if (name === 'note') return { needsPlan: true, effect: 'write', sideEffects: 'once' };
  if (name === 'mail.send_email' || name === issueTool) {
    const held = { needsPlan: true, effect: 'write', sideEffects: 'once', hold: { approverRole: 'finance', when: reachedCustomers } };
    // MCPack holds the run's limit itself: an issue only in the one project.
    if (name === issueTool) held.target = { arg: '/project/id', canonicalise: [], pattern: target.projectId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') };
    return held;
  }
  return { needsPlan: name === 'stripe.stripe_api_write', effect: 'write', sideEffects: 'once', hold: { approvalThreshold: 0, approverRole: 'finance' } };
}

let generation = 0;
let deployment;
/** Write the manifest (a higher generation each time) and deployment.json for these sources. */
function configure(sourceIds) {
  const tools = [...manifestToolPins(OWN, 'local'), ...sourceIds.flatMap(pins)];
  const names = tools.map((tool) => (tool.upstream === 'local' ? tool.name : `${tool.upstream}.${tool.name}`));
  const planned = names.filter((name) => rule(name).needsPlan);
  generation += 1;
  const manifest = {
    mcpackManifest: 1,
    deployment: { id: 'mcpack-gateway-live', generation },
    evidence: { profile: 'facts' },
    rulebook: {
      version: 1,
      tools: Object.fromEntries(names.map((name) => [name, rule(name)])),
      planApproverRole: 'finance',
      planCaps: { '*': { tools: Object.fromEntries(planned.map((name) => [name, { calls: 5 }])), maxExpiresInSeconds: 3600 } },
    },
    tools,
  };
  put(`${PRIV}/manifest.json`, JSON.stringify(manifest), 'mcpack-gate');
  const hash = runAs('mcpack-gate', [NODE, `${BIN}/mcpack.js`, 'manifest', 'hash', `${PRIV}/manifest.json`]);
  must(hash.code === 0, `mcpack manifest hash: ${hash.err}`);
  const timers = sourceIds.filter((id) => id.startsWith('time'));
  deployment = {
    upstreams: sourceIds.map((id) => SOURCES[id]),
    ownTools: OWN,
    agentTools: names.filter((name) => READS.includes(name) || ['note', 'mail.send_email', 'stripe.stripe_api_write', issueTool].includes(name)),
    manifestHash: hash.out.match(/sha384:[0-9a-f]{96}/)[0],
    enforce: {
      launcher: { wrapper: WRAPPER, cwd: '/srv/mcpack-gate', command: [NODE, '--disable-sigusr1', '/opt/mcpack-gate/gate.mjs'], env: { PATH: '/opt/mcpack-node/bin:/usr/bin:/bin', HOME: '/srv/mcpack-gate' } },
      paths: [`${PRIV}/tokens.json`],
      upstreamCode: ['/opt/mcpack-upstream/node'],
      declaredPrograms: timers.map((upstream) => ({ upstream, program: PYTHON, code: ['/opt/mcpack-upstream/python', '/usr/lib/python3.11', '/etc/python3.11'] })),
      declaration: { noAgentRunsAsGateUser: true, agentCannotBecomeGateUser: true, startedOnlyThroughLauncher: true, toolsCannotActAsGateUser: true, approvalsFromElsewhere: true, noSecretReadableFromDisk: true, stdioServersTrustedAsGate: true },
    },
  };
  put('/opt/mcpack-gate/deployment.json', JSON.stringify(deployment), 'root', 0o644);
}

// ── The agent and the approver ──────────────────────────────────────────────
const gateLines = [];
let agent;
let gatePid;
/** Start the gate as the agent's stdio client would: through the grant and the launcher, or (watch) as the gate's user. */
async function startGate(mode) {
  const argv = mode === 'watch' ? as('mcpack-gate', [NODE, '/opt/mcpack-gate/gate.mjs', '--watch']) : as('mcpack-agent', ['/usr/bin/sudo', '-n', '-u', 'mcpack-gate', WRAPPER]);
  const transport = new StdioClientTransport({ command: argv[0], args: argv.slice(1), cwd: '/srv/mcpack-gate', stderr: 'pipe' });
  const from = gateLines.length;
  createInterface({ input: transport.stderr }).on('line', (line) => gateLines.push(line));
  agent = new Client({ name: 'gateway-live-agent', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
  await agent.connect(transport, { timeout: WAIT });
  gatePid = transport.pid;
  await until(() => gateLines.slice(from).some((line) => line.startsWith('live-gate: ready')), 'the gate to say it is ready', WAIT);
  return gateLines.slice(from);
}
/** MCPack's own startup lines; the one about held calls' size is left out, since it comes once for each such tool. */
const show = (lines) => lines.filter((line) => line.startsWith('MCPack: ') && !line.includes('can be held and has')).forEach((line) => emit(`      gate: ${line}`));
async function stopGate() {
  await agent?.close();
  agent = undefined;
  // The launcher's Node holds the journal until its shutdown ends.
  await until(() => spawnSync('pgrep', ['-u', 'mcpack-gate', '-f', 'gate.mjs']).status !== 0, 'the gate to stop');
}
async function call(tool, args = {}, plan) {
  if (/^(stripe|linear)\./.test(tool)) checkRemoteCall(tool, args, target && { ...target, name: NAME });
  const attempt = tool === 'stripe.stripe_api_write' ? create('stripe') : tool === issueTool ? create('linear') : undefined;
  const result = await agent.callTool({ name: tool, arguments: plan === undefined ? args : { ...args, plan_handle: plan } }, { timeout: WAIT });
  const text = result.content?.find((part) => part.type === 'text')?.text ?? '';
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (attempt !== undefined && json?.status === 'held') {
    attempt.state = 'none';
    heldCreates.set(json.hold_id, attempt);
  } else if (attempt !== undefined && result.isError !== true) attempt.state = 'made';
  return { text, json, isError: result.isError === true };
}
const ran = async (tool, args, plan) => {
  const result = await call(tool, args, plan);
  must(!result.isError && result.json?.status !== 'held', `${tool} didn't run: ${cut(result.text, 600)}`);
  return result;
};
const held = async (tool, args, plan) => {
  const result = await call(tool, args, plan);
  must(result.json?.status === 'held', `${tool} wasn't held: ${cut(result.text, 600)}`);
  return result.json.hold_id;
};
/** How many objects in a server's answer have `key: value`; text that isn't JSON is searched. */
function count(result, key, value) {
  if (result.json === undefined) return result.text.split(value).length - 1;
  let found = 0;
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (node[key] === value) found += 1;
    Object.values(node).forEach(walk);
  };
  walk(result.json);
  return found;
}
/**
 * How many customers have the run's address for `who`. Stripe answers names, e-mail addresses, phone numbers and metadata
 * as "[REDACTED]", but its filter by e-mail works: the objects of the filtered list are counted, not the addresses.
 */
const customers = async (who) => {
  const result = await ran('stripe.stripe_api_read', { stripe_api_operation_id: 'GetCustomers', parameters: { email: EMAIL(who), limit: 100 } }, planA);
  must(Array.isArray(result.json?.data), `Stripe's list of customers has no \`data\` array: ${cut(result.text, 600)}`);
  return result.json.data.length;
};
const listing = () => ({ view: { type: 'Project', projectId: target.projectId }, limit: 50 });
// The real Linear server's answer was JSON with each issue's `title`.
const issues = async () => count(await ran('linear.ListIssues', listing()), 'title', NAME);

function approve(...args) {
  const done = runAs('mcpack-gate', [NODE, `${BIN}/mcpack-approve.js`, ...args, '--journal', JOURNAL, '--token-file', APPROVER_TOKEN]);
  must(done.code === 0, `mcpack-approve ${args[0]} exited ${done.code}: ${done.err.trim()}`);
  return done.out;
}
/** Show a hold, then decide on exactly what was shown. */
function decide(decision, hold) {
  const digest = approve('show', hold).match(/statement.*?(sha384:[0-9a-f]{96})/i)?.[1];
  must(digest !== undefined, `mcpack-approve show printed no statement digest for ${hold}`);
  // From here an approved create may run, whatever this command answers.
  const attempt = heldCreates.get(hold);
  if (attempt !== undefined && decision === 'approve') attempt.state = 'maybe';
  approve(decision, hold, '--digest', digest);
}
const statusOf = (hold) => approve('show', hold).match(/^\s*status:?\s+(\S+)/im)?.[1];
async function plan(goal, tools) {
  const result = await call('declare_intent', { goal, tools, limits: Object.fromEntries(tools.map((tool) => [tool, { max_calls: 5 }])), expires_in_seconds: 3600 });
  must(result.json?.status === 'approved', `declare_intent: ${cut(result.text, 600)}`);
  return result.json.plan_handle;
}

async function finish() {
  await agent?.close().catch(() => undefined);
  for (const child of servers.values()) child.kill('SIGKILL');
  end();
}

// ── Set-up ──────────────────────────────────────────────────────────────────
const keys = {};
const budget = createBudget();
await step('setup   keys', () => {
  // Before any key is read: without memory to put it in, nothing goes on.
  must(inMemory('/run') && inMemory('/dev/shm'), '/run and /dev/shm must be in memory: start the container with run.sh');
  for (const [dir, user] of [[KEYS, 'mcpack-gate'], [TOOL, 'mcpack-tools'], [APPROVER, 'mcpack-gate']]) {
    execFileSync('install', ['-d', '-o', user, '-g', user, '-m', '0700', dir]);
  }
  // On Docker Desktop every account can read a mounted file, whatever its mode: only root may enter /keys.
  chownSync('/keys', 0, 0);
  chmodSync('/keys', 0o700);
  const dir = statSync('/keys');
  must(dir.uid === 0 && (dir.mode & 0o777) === 0o700, "/keys isn't root's alone (0700)");
  for (const user of ['mcpack-agent', 'mcpack-tools', 'mcpack-gate']) {
    for (const name of ['stripe', 'linear']) {
      const done = runAs(user, ['/bin/cat', `/keys/${name}`]);
      must(done.code === 1 && done.err.includes('Permission denied'), `the account ${user} can read /keys/${name}, or couldn't try`);
    }
  }
  for (const name of ['stripe', 'linear']) {
    keys[name] = addSecret(readFileSync(`/keys/${name}`, 'utf8').replace(/\r?\n$/, ''));
    must(keys[name].length >= 8 && !/\s/.test(keys[name]), `the ${name} key file must hold the key alone, on one line`);
  }
  checkKeys(keys.stripe, keys.linear);
  for (const name of ['stripe', 'linear']) put(`${KEYS}/${name}-key`, `${keys[name]}\n`, 'mcpack-gate', 0o600, { isKey: true });
  return `only root can read /keys; the Stripe key is a test-mode key, the Linear key a Linear one; both are in ${KEYS}, in memory, mode 600`;
}, { fatal: true });

await step('setup   layout and servers', async () => {
  const tool = certificates();
  const mailToken = addSecret(randomBytes(32).toString('hex'));
  put('/srv/mcpack-tools/cert.pem', tool.cert, 'mcpack-tools');
  put(`${TOOL}/key.pem`, tool.key, 'mcpack-tools', 0o600, { isKey: true });
  put(`${TOOL}/token`, mailToken, 'mcpack-tools', 0o600, { isKey: true });
  put(`${KEYS}/mail-token`, mailToken, 'mcpack-gate', 0o600, { isKey: true });
  put('/opt/mcpack-gate/tool-ca.pem', tool.ca, 'root', 0o644);
  await startServer('mail', 'mcpack-tools', 17443, MAIL_FILES);
  if (standIn) {
    const own = certificates();
    execFileSync('install', ['-d', '-o', 'mcpack-standin', '-m', '0700', STANDIN]);
    put(`${STANDIN}/cert.pem`, own.cert, 'mcpack-standin');
    put(`${STANDIN}/key.pem`, own.key, 'mcpack-standin', 0o600, { isKey: true });
    put('/opt/mcpack-gate/standin-ca.pem', own.ca, 'root', 0o644);
    for (const name of ['stripe', 'linear']) put(`${STANDIN}/${name}-token`, keys[name], 'mcpack-standin', 0o600, { isKey: true });
    const files = (name) => ({ cert: `${STANDIN}/cert.pem`, key: `${STANDIN}/key.pem`, token: `${STANDIN}/${name}-token` });
    await startServer('stripe', 'mcpack-standin', 17451, files('stripe'));
    await startServer('linear', 'mcpack-standin', 17452, files('linear'), fault === 'two-projects' ? ['--projects=2'] : []);
  }
  put('/srv/mcpack-gate/files/note.txt', 'a file of the live run\n', 'mcpack-gate');
  const approverToken = addSecret(randomBytes(32).toString('base64url'));
  put(APPROVER_TOKEN, approverToken, 'mcpack-gate', 0o600, { isKey: true });
  put(`${PRIV}/tokens.json`, JSON.stringify({ [createHash('sha256').update(approverToken).digest('hex')]: { subject: 'live-approver', person: 'approver-person' } }), 'mcpack-gate');
  must(runAs('mcpack-gate', [NODE, `${BIN}/mcpack.js`, 'keys', 'init', `${KEYS}/keys.json`]).code === 0, 'mcpack keys init failed');
  for (const ring of Object.values(JSON.parse(readFileSync(`${KEYS}/keys.json`, 'utf8')))) addSecret(ring.active.key);
  put(WRAPPER, `#!/bin/sh
[ "$#" -eq 0 ] || exit 64
exec /usr/bin/env -i PATH=/opt/mcpack-node/bin:/usr/bin:/bin HOME=/srv/mcpack-gate /bin/sh -c '
umask 077
ulimit -c 0
cd /srv/mcpack-gate || exit 1
exec /usr/bin/env -u OLDPWD -u PWD -u SHLVL ${NODE} --disable-sigusr1 /opt/mcpack-gate/gate.mjs'
`, 'root', 0o755);
  put('/etc/sudoers.d/mcpack-gate', `Defaults secure_path="/usr/bin:/bin"\nmcpack-agent ALL=(mcpack-gate) NOPASSWD: ${WRAPPER} ""\n`, 'root', 0o440);
  return `${NODE} ${execFileSync(NODE, ['--version'], { encoding: 'utf8' }).trim()}, accounts, launcher, grant, and the mail server as mcpack-tools`;
}, { fatal: true });

await step('setup   the Linear project', async () => {
  // Linear's GraphQL API takes a personal API key without a scheme. It reads only the projects of that name.
  const answer = await new Promise((resolve, reject) => {
    const sent = request(
      standIn ? 'https://127.0.0.1:17452/graphql' : 'https://api.linear.app/graphql',
      { method: 'POST', timeout: WAIT, headers: { authorization: keys.linear, 'content-type': 'application/json' }, ...(standIn ? { ca: readFileSync('/opt/mcpack-gate/standin-ca.pem') } : {}) },
      (response) => {
        let body = '';
        response.setEncoding('utf8').on('data', (chunk) => (body += chunk)).on('end', () => resolve({ status: response.statusCode, body }));
      },
    );
    sent.on('error', reject).on('timeout', () => sent.destroy(new Error('no answer')));
    const query = 'query($name: String!) { organization { name } projects(first: 3, filter: { name: { eqIgnoreCase: $name } }) { nodes { id name teams(first: 2) { nodes { id } } } } }';
    sent.end(JSON.stringify({ query, variables: { name: PROJECT } }));
  });
  must(answer.status === 200, `Linear's GraphQL API answered ${answer.status}`);
  let data;
  try {
    ({ data } = JSON.parse(answer.body));
  } catch {
    // The parser's own message quotes a piece of the answer, cut.
    throw new Error("Linear's GraphQL API gave no JSON");
  }
  must(data !== undefined && data !== null, "Linear's GraphQL API gave no data");
  target = checkProject(data.organization.name, PROJECT, data.projects.nodes);
  return `the workspace "${data.organization.name}", the project "${target.project}", one team`;
}, { fatal: true });

await step('setup   pins of every source and the manifest', () => {
  configure(ALWAYS);
  return ALWAYS.map((id) => `${id} ${pins(id).length}`).join(', ') + ' tools, by `mcpack manifest pins`';
}, { fatal: true });

const issue = () => ({ title: NAME, description: NOTE, project: { id: target.projectId }, team: { id: target.teamId } });

// ── (a) Watch mode ──────────────────────────────────────────────────────────
await step('a       watch mode', async () => {
  const lines = await startGate('watch');
  show(lines);
  const found = await call('search_tools', { query: 'file time email account customer issue note search read write create list', limit: 50 });
  const schemas = new Map((found.json?.tools ?? []).map((tool) => [tool.name, tool.schema?.inputSchema]));
  const uses = {
    'fs.list_directory': { path: '/srv/mcpack-gate/files' },
    'time.get_current_time': { timezone: 'UTC' },
    'mail.list_sent': {},
    'stripe.get_stripe_account_info': {},
    'linear.ListIssues': listing(),
    note: { text: 'watch' },
  };
  const shapes = {
    ...uses,
    'stripe.stripe_api_read': { stripe_api_operation_id: 'GetCustomers', parameters: {} },
    'stripe.stripe_api_write': { stripe_api_operation_id: 'PostCustomers', parameters: {} },
    [issueTool]: issue(),
    'mail.send_email': { to: EMAIL('mail'), subject: NAME },
  };
  for (const [name, args] of Object.entries(shapes)) {
    // search_tools ranks by relevance: ask again by name for what the broad query missed.
    if (!schemas.has(name)) {
      const again = await call('search_tools', { query: name.replace(/[._]/g, ' '), limit: 50 });
      for (const tool of again.json?.tools ?? []) schemas.set(tool.name, tool.schema?.inputSchema);
    }
    must(schemas.has(name), `search_tools never listed ${name}`);
    const problem = shapeProblem(schemas.get(name), args);
    must(problem === undefined, `the run's arguments don't fit ${name}: ${cut(problem ?? '', 2500)}`);
  }
  let answers = 0;
  for (const [name, args] of Object.entries(uses)) {
    await ran(name, args);
    answers += 1;
  }
  if (fault === 'other-project') await call(issueTool, { ...issue(), project: { id: randomUUID() } });
  if (fault === 'delete') await call('stripe.stripe_api_write', { stripe_api_operation_id: 'DeleteCustomers', parameters: {} });
  budget.take('stripe');
  await ran('stripe.stripe_api_write', { stripe_api_operation_id: 'PostCustomers', parameters: { name: NAME, email: EMAIL('setup') } });
  if (fault === 'leak-key') emit(`      planted: ${keys.stripe}`);
  await stopGate();
  return `search listed every tool the run uses; ${answers} harmless calls ran (one per source); one Stripe customer made`;
}, { fatal: true });

// ── (b) Enforce mode through the launcher ───────────────────────────────────
let planA;
let planB;
await step('b       enforce mode through the launcher', async () => {
  const lines = await startGate('enforce');
  show(lines);
  planA = await plan('Follow up one customer', ['stripe.stripe_api_read', 'stripe.stripe_api_write', issueTool, 'note']);
  planB = await plan('Mail one customer', ['mail.send_email']);
  await ran('note', { text: 'plan declared' }, planA);
  return 'the separate-user check passed; one plan over Stripe, Linear and the own tool, one for mail';
}, { fatal: true });

// ── (c) Holds, approval, denial ─────────────────────────────────────────────
await step('c       held across servers, approved once, denied never', async () => {
  const before = await issues();
  must((await customers('setup')) === 1, 'Stripe does not show the customer made in watch mode exactly once');
  if (fault === 'over-budget') budget.used.linear = 5;
  budget.take('linear');
  const linearHold = await held(issueTool, issue(), planA);
  budget.take('stripe');
  const stripeHold = await held('stripe.stripe_api_write', { stripe_api_operation_id: 'PostCustomers', parameters: { name: NAME, email: EMAIL('denied') } }, planA);
  decide('approve', linearHold);
  decide(fault === 'approve-denied' ? 'approve' : 'deny', stripeHold);
  await until(async () => (await issues()) > before, 'the approved issue to show in Linear');
  heldCreates.get(linearHold).state = 'made';
  await sleep(3000);
  must((await issues()) === before + 1, 'Linear does not show the approved issue exactly once');
  must((await customers('denied')) === 0, 'Stripe shows the denied customer');
  return 'the Linear issue was held after the Stripe read (reached), the Stripe write by its own rule; approved ran once, denied not at all, as each server shows';
});

// The stand-in says what reaches it, so only there can the run show that another project never does.
if (standIn) {
  await step('c2      an issue for another project', async () => {
    const other = randomUUID();
    // Past the run's own guard, on purpose: MCPack's rule must refuse it.
    const attempt = create('linear');
    const result = await agent.callTool({ name: issueTool, arguments: { ...issue(), project: { id: other }, plan_handle: planA } }, { timeout: WAIT });
    const text = result.content?.find((part) => part.type === 'text')?.text ?? '';
    must(result.isError === true && !text.includes('"held"'), `MCPack didn't refuse it: ${cut(text, 300)}`);
    attempt.state = 'none';
    await sleep(1000);
    must(serverLines.some((line) => line.includes(`create for project ${target.projectId}`)), 'the stand-in named no issue of the run, so it shows nothing');
    must(!serverLines.some((line) => line.includes(other)), 'the call reached the server');
    return 'MCPack refused it, and the server never got it';
  });
}

// ── (d) One credential changes ──────────────────────────────────────────────
let linearWaiting;
await step('d       a new credential for the server over HTTPS', async () => {
  const mailHold = await held('mail.send_email', { to: EMAIL('mail'), subject: NAME }, planB);
  budget.take('linear');
  linearWaiting = await held(issueTool, issue(), planA);
  await stopGate();
  await stopServer('mail');
  const next = addSecret(randomBytes(32).toString('hex'));
  put(`${TOOL}/token`, next, 'mcpack-tools', 0o600, { isKey: true });
  put(`${KEYS}/mail-token`, next, 'mcpack-gate', 0o600, { isKey: true });
  await startServer('mail', 'mcpack-tools', 17443, MAIL_FILES);
  configure(ALWAYS);
  const lines = await startGate('enforce');
  const ended = lines.find((line) => line.startsWith('MCPack: ended'));
  must(ended !== undefined && /1 call hold/.test(ended), `the start didn't say it ended one call hold: ${ended}`);
  must(statusOf(mailHold) !== 'pending', `the mail hold is still ${statusOf(mailHold)}`);
  must(statusOf(linearWaiting) === 'pending', `the Linear hold is ${statusOf(linearWaiting)}, not pending`);
  return `"${cut(ended, 90)}..."; the Linear hold still waits`;
});

// ── (e) A stdio server dies ─────────────────────────────────────────────────
await step('e       one stdio server is killed', async () => {
  await ran('time.get_current_time', { timezone: 'UTC' });
  execFileSync('pkill', ['-KILL', '-u', 'mcpack-gate', '-f', 'mcp_server_time']);
  await until(() => gateLines.some((line) => line.includes('upstream "time" exited')), 'the line about the exit');
  const refused = await call('time.get_current_time', { timezone: 'UTC' });
  must(refused.isError && refused.text.includes('nothing was sent'), `the call after the exit: ${refused.text}`);
  await ran('fs.list_directory', { path: '/srv/mcpack-gate/files' });
  await ran('mail.list_sent', {});
  await ran('stripe.get_stripe_account_info', {});
  return 'its call was never sent and says so; fs, mail and Stripe answer';
});

// ── (f) A server added, then taken out ──────────────────────────────────────
await step('f       a server added with a higher generation, then taken out', async () => {
  await stopGate();
  configure([...ALWAYS, 'time2']);
  const added = await startGate('enforce');
  await ran('time2.get_current_time', { timezone: 'UTC' });
  const blocked = added.find((line) => line.includes('another rulebook'));
  must(blocked !== undefined, "the start didn't say what waits under the other rulebook");
  await stopGate();
  configure(ALWAYS);
  await startGate('enforce');
  const gone = await call('time2.get_current_time', { timezone: 'UTC' });
  must(gone.isError && gone.text.startsWith('Unknown tool'), `the removed server's tool: ${gone.text}`);
  must(statusOf(linearWaiting) === 'pending', `the Linear hold is ${statusOf(linearWaiting)}`);
  decide('deny', linearWaiting);
  return `generations ${generation - 1} and ${generation}; "${cut(blocked.slice(8), 82)}..."; after removal the hold could be decided (denied)`;
});
await stopGate().catch(() => undefined);

// ── (g) The agent's account ─────────────────────────────────────────────────
await step("g       the agent's account", () => {
  const paths = ['/keys/stripe', '/keys/linear', `${KEYS}/keys.json`, `${KEYS}/stripe-key`, `${KEYS}/linear-key`, `${KEYS}/mail-token`, `${TOOL}/token`, `${TOOL}/key.pem`, APPROVER_TOKEN, `${PRIV}/manifest.json`];
  for (const path of paths) must(existsSync(path) && runAs('mcpack-agent', ['/bin/cat', path]).code !== 0, `the agent's account read ${path}, or it isn't there`);
  for (const dir of ['/keys', JOURNAL, KEYS, TOOL, APPROVER]) must(runAs('mcpack-agent', ['/bin/ls', dir]).code !== 0, `the agent's account listed ${dir}`);
  return `can't read ${paths.length} key, token and manifest files, or list /keys, the journal and the three directories in memory`;
});

// ── (h) A wrong key, and a key on a disk ────────────────────────────────────
await step('h       a wrong key for each remote server, and one on a disk', () => {
  const good = JSON.stringify(deployment);
  const said = [];
  // Start the gate with `keyFile` as the credential of `id`; it must refuse, and show no key.
  const refused = (id, keyFile) => {
    const bad = JSON.parse(good);
    bad.upstreams.find((source) => source.id === id).keyFile = keyFile;
    put('/opt/mcpack-gate/deployment.json', JSON.stringify(bad), 'root', 0o644);
    const done = runAs('mcpack-agent', ['/usr/bin/sudo', '-n', '-u', 'mcpack-gate', WRAPPER], '');
    gateLines.push(...done.err.split('\n').filter((line) => line !== ''));
    const refusal = done.err.split('\n').find((line) => line.startsWith("live-gate: didn't start"));
    must(done.code !== 0 && refusal?.includes(`"${id}"`), `${id}: exit ${done.code}, ${refusal ?? done.err.trim()}`);
    must(!scanner.has(done.err) && !scanner.has(done.out), `${id}: a key is in what the operator sees`);
    said.push(refusal.slice("live-gate: didn't start: ".length));
    return refusal;
  };
  // A made-up key, which opens nothing: the only one this run ever writes on a disk, and only for this step.
  const onDisk = `${PRIV}/wrong-key`;
  try {
    let wrong;
    for (const id of ['stripe', 'linear']) {
      wrong = addSecret(`${id === 'stripe' ? 'sk_test_' : 'lin_api_'}${randomBytes(20).toString('hex')}`);
      put(`${KEYS}/wrong-key`, wrong, 'mcpack-gate', 0o600, { isKey: true });
      const line = refused(id, `${KEYS}/wrong-key`);
      // Only an answer that judged the key counts: a server that is down would refuse the start too.
      must(/\(HTTP 40[13]\)/.test(line), `${id}: the wrong key wasn't judged: ${line}`);
    }
    writeFileSync(onDisk, wrong, { mode: 0o600 });
    chownSync(onDisk, ...ids('mcpack-gate'));
    const refusal = refused('linear', onDisk);
    must(refusal.includes('secrets') && refusal.includes('is on a disk in plain text'), `the same key on a disk wasn't refused by \`secrets\`: ${refusal}`);
  } finally {
    rmSync(onDisk, { force: true });
    put('/opt/mcpack-gate/deployment.json', good, 'root', 0o644);
  }
  for (const line of said) emit(`      operator: ${line}`);
  return 'each wrong key refuses the start and names the server; the same key on a disk is refused by `secrets`; no line holds a key';
});

// ── (i) Evidence, and no key or customer text anywhere ──────────────────────
const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : []));
await step('i       evidence', async () => {
  const verified = runAs('mcpack-gate', [NODE, `${BIN}/mcpack.js`, 'journal', 'verify', JOURNAL, '--checkpoints', `${JOURNAL}/evidence/checkpoints.jsonl`]);
  must(verified.code === 0, `mcpack journal verify exited ${verified.code}: ${verified.out}${verified.err}`);
  const records = await readFileSinkRecords(`${JOURNAL}/evidence`);
  const named = records.filter((record) => typeof record.tool === 'string');
  const wrong = named.find((record) => record.upstream !== (record.tool.includes('.') ? record.tool.split('.')[0] : undefined));
  must(named.length > 0 && wrong === undefined, `a record names the wrong server: ${JSON.stringify(wrong)}`);
  must(!standIn || records.some((record) => record.tool === issueTool && record.rulesFired?.includes('target.pattern')), 'no record says the other project was refused by the target rule');
  const written = [...files(JOURNAL), ...files(`${PRIV}/watch-journal`), '/opt/mcpack-gate/deployment.json', `${PRIV}/manifest.json`].filter((path) => statSync(path).size > 0);
  const output = [gateLines.join('\n'), printed.join('\n')];
  const texts = [EMAIL('setup'), EMAIL('denied'), EMAIL('mail'), NOTE];
  for (const data of [...written.map((path) => readFileSync(path)), ...output]) {
    must(!scanner.has(data), 'a key or token is in a log, the journal or the evidence');
    must(!texts.some((each) => data.includes(each)), 'customer text is in a log, the journal or the evidence');
  }
  return `journal verify passed; ${named.length} records name the right server; ${written.length} files and the logs hold no key and no customer text`;
});
// ── (j) No key on the container's own disk ──────────────────────────────────
await step("j       the container's disk", () => {
  // A marker that is no key shows that the search reads the disk and finds what it looks for.
  const marker = `marker-${randomBytes(16).toString('hex')}`;
  const markerFile = `${PRIV}/search-marker`;
  writeFileSync(markerFile, marker);
  writeFileSync('/run/mcpack-patterns', `${[marker, ...secrets].join('\n')}\n`, { mode: 0o600 });
  // From /, on the same file system only: everything the container itself can write and keep. /keys are the host's files.
  const done = spawnSync('sh', ['-c', 'find / -xdev -path /keys -prune -o -type f -print0 | xargs -0 -r grep -lsaF -f /run/mcpack-patterns --'], { encoding: 'utf8', timeout: 5 * WAIT, maxBuffer: 16 * 1024 * 1024 });
  rmSync('/run/mcpack-patterns');
  rmSync(markerFile);
  const found = (done.stdout ?? '').split('\n').filter((line) => line !== '');
  must(done.error === undefined && found.includes(markerFile), `the search didn't work: ${done.error?.message ?? done.stderr.trim()}`);
  const holds = found.filter((path) => path !== markerFile);
  must(holds.length === 0, `a key is on the container's disk: ${holds.join(', ')}`);
  return `no file on the disk holds any of ${secrets.length} keys, tokens and private keys`;
});
must(budget.used.linear <= 5 && budget.used.stripe <= 5, 'over budget');
await finish();
