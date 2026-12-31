/**
 * The board's real-client test server for Phase 19 (plan 19-17, Task 1):
 * Claude Desktop, Cursor and Claude Code run copies of it over stdio, and the
 * copies share one deployment (T-M8; carry C1, C2). The runbook is
 * `.planning/phases/19-sealed-policy-shared-journal-evidence/19-RC-real-clients.md`.
 *
 * Run from the repository root (this is the clients' stdio command):
 *   npx tsx test/harness/rc19-server.ts [--dir <path>]
 * Check it end to end without a client first:
 *   npx tsx test/harness/rc19-self-check.ts
 *
 * It is `rc18-server.ts` (18-20) without a per-copy socket flag, on the
 * durable journal. Every copy started on one directory (default
 * `~/mcpack-rc19`) is a copy of one deployment: one journal, one budget, one
 * hold queue, and one approver socket, held by whichever copy has the
 * listener duty (19-12). Claude Desktop and Cursor start two copies of one
 * configured server; they need no launcher and no flag.
 *
 * What it serves: enforce mode (through the test seam, 21A-17a: watch no
 * longer holds, and enforce has no developer approver, so the approver is a
 * separate verified principal), a sealed rulebook (in the manifest), and three no-op
 * tools (nothing is deployed, sent or restarted anywhere).
 * - `deploy_service(service, env, image)` needs a plan; its target is the
 *   composite `[/service, /env]`; a call with env `prod` is held (`hold.when`,
 *   rule `deploy.prod`) for the `release-manager` role.
 * - `send_email(to[], subject, body?)` needs a plan; its measure is `/to` of
 *   `length` (recipients, counted by the gate).
 * - `restart_service(service)` needs no plan; the rolling cap `restart.cap`
 *   allows 2 calls an hour across the deployment (every copy, every client).
 * - Plan caps let the runbook's plans be approved automatically.
 *
 * The deployment directory (mode 0700), made by the first copy and shared:
 * - `keys.json` (0600): the five deployment keys, generated once (a
 *   provider of the harness's own reads it, `keyFileKeys`), so every copy and
 *   every restart uses the same keys;
 * - `approver.token` (0600; on Linux `/dev/shm/<folder>.token`): the developer approver's token, generated once;
 * - `manifest.json`: the manifest (deployment `mcpack-rc19`, generation 1, the
 *   rulebook, the tool pins), written by each copy (the same bytes) and
 *   pinned by its hash, as `mcpack manifest hash` prints it;
 * - `journal/`: the journal (`config.journal.dir`), with the reference file
 *   sink in `journal/evidence/` and the approver socket in
 *   `journal/approver/approver.sock` (19-FORMAT-DRAFT §6.4);
 * - `rc19.log` (0600): the run log, one file for every copy, each line tagged
 *   `w<writer> p<pid>` (the copy's writer number and process ID);
 * - `runs.jsonl` (0600): one line per no-op run, from every copy;
 * - `copies/<pid>.json`: each live copy's status (writer, client, calls,
 *   listener duty), removed when the copy stops.
 *
 * The run log is the board's record (17-20 finding 2): each copy's start
 * (writer number, pid), whether it holds the listener duty (and every change),
 * the duties it holds, every tools/list and tools/call on its wire with the
 * answer, each no-op run with the deployment's totals, each hold event (from
 * the copy that delivers it), and MCPack's own stderr lines. The evidence is
 * read by `--check`.
 *
 * Commands, run by the board in a terminal (not by a client):
 *   --status         the copies: writer, pid, client, calls, listener duty
 *   --check          the evidence check after a case: `mcpack journal verify`,
 *                    the sink's evidence chain (`verifyEvidenceChain`), the
 *                    role on caller records, writers, plans, holds and runs.
 *                    Read-only, safe while copies run; exit 0 when it passes
 *   --kill-listener  SIGKILL the copy holding the listener duty; pass when
 *                    another copy answers on the socket within 7.5 s (T-M6)
 *   --reset          remove the deployment directory (refused while a copy runs)
 *   --print-config   the client entries with this machine's absolute paths
 *
 * Identity: the stdio caller is a static principal (`rc19-agent`, role
 * `agent`), the same in every copy and every client, so a plan declared
 * through one client can be used through another (RC19-3). The approver is
 * the developer approver (`rc19-approver`, role `release-manager`), so never a
 * self-approval. `mcpack-approve --journal <dir>/journal` finds the socket.
 *
 * A copy stops on stdin close (the client went away), SIGTERM, SIGINT or
 * SIGHUP: it gives up its duties, closes the journal and removes its status
 * file. The deployment directory stays (holds survive a restart, RC19-5);
 * `--reset` removes it. POSIX only (the journal and the approver socket are,
 * D-18-11, board Q7 (a)): on Windows, run it inside WSL.
 *
 * Internals: `assemble` and `startAssembled`, as `createMCPackServer` does,
 * so a stop can wait for the journal to close; no test seam (no injected
 * store, tmpfs refused as in production).
 *
 * @since v2.0 (Phase 19)
 */
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { Transform, Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { currentEnvironment, journalApproverSocketPath } from '../../src/approver/listener.js';
import { createBuildBackend } from '../../src/backend.js';
import type { BuildToolDefinition } from '../../src/backend.js';
import { escapeForDisplay } from '../../src/display.js';
import type { HoldEventSubscriber } from '../../src/events/delivery.js';
import { verifyEvidenceChain } from '../../src/evidence/verify.js';
import type { StaticPrincipalConfig } from '../../src/identity/config.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { runMcpackCli } from '../../src/journal/tool.js';
import type { JournalVerifyJson } from '../../src/journal/tool.js';
import { KEY_PURPOSES } from '../../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../../src/manifest/manifest.js';
import type { Rulebook } from '../../src/rulebook/types.js';
import { servingSurface, startAssembled } from '../../src/serve.js';
import { assembleEnforcing } from '../support/enforce.js';
import { keyFileKeys } from '../support/memory-keys.js';
import { tokenApprover } from '../support/separate-approver.js';
import type { Assembled } from '../../src/serve.js';
import { CALLER_PHASES } from '../../src/state/store.js';
import type { EvidenceRecord } from '../../src/state/store.js';
import type { MCPackApproverListener, MCPackConfig } from '../../src/types.js';
import { ownToken, tokenPath } from './approver-token.js';

// ─── Options ───────────────────────────────────────────────────────────────────

const TAG = 'rc19-server';

/** The repository root: this file is `test/harness/rc19-server.ts`. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The deployment directory when `--dir` isn't given. */
const DEFAULT_ROOT = join(homedir(), 'mcpack-rc19');

/** T-M6's line on a real client: one duty retry interval (5 s) plus 2.5 s, as DU-6 allows. */
const TAKEOVER_LINE_MS = 7_500;

const USAGE = `Usage: npx tsx test/harness/rc19-server.ts [--dir <path>] [<command>]

MCPack's Phase 19 real-client test server (plan 19-17). Without a command it
serves one copy over stdio: the clients' command. Every copy started on the
same directory is a copy of one deployment, with one journal, one budget, one
hold queue and one approver socket, held by whichever copy has the listener
duty. No-op tools: nothing is deployed, sent or restarted. Run it from the
repository root. See
.planning/phases/19-sealed-policy-shared-journal-evidence/19-RC-real-clients.md.

Commands (run in a terminal, not by a client):
  --status         the copies on this directory: writer, pid, client, calls,
                   and which one holds the listener duty
  --check          the evidence check after a case: journal verify, the
                   evidence sink's chain, writers, plans, holds and runs.
                   Read-only and safe while copies run; exit 0 when it passes
  --kill-listener  SIGKILL the copy that holds the listener duty, then time
                   how long another copy takes to answer on the approver
                   socket; exit 0 within 7.5 s
  --reset          remove the deployment directory (refused while a copy runs)
  --print-config   the client entries and the smoke test, with this machine's
                   absolute paths filled in
  -h, --help       print this help

Options:
  --dir <path>     the deployment directory (default ~/mcpack-rc19)

Approve with:
  node dist/bin/mcpack-approve.js list --journal ~/mcpack-rc19/journal --token-file <the path on the "token file:" line>
`;

type Command = 'serve' | 'status' | 'check' | 'kill-listener' | 'reset' | 'print-config' | 'help';

class UsageError extends Error {}

const COMMAND_FLAGS = ['status', 'check', 'kill-listener', 'reset', 'print-config'] as const;

function readArguments(argv: readonly string[]): { readonly command: Command; readonly root: string } {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        dir: { type: 'string' },
        status: { type: 'boolean' },
        check: { type: 'boolean' },
        'kill-listener': { type: 'boolean' },
        reset: { type: 'boolean' },
        'print-config': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (error: unknown) {
    throw new UsageError((error as Error).message);
  }
  const dir = values.dir;
  if (dir === '') throw new UsageError('--dir must not be empty');
  const root = typeof dir === 'string' ? resolve(dir) : DEFAULT_ROOT;
  if (values.help === true) return { command: 'help', root };
  const given = COMMAND_FLAGS.filter((flag) => values[flag] === true);
  if (given.length > 1) throw new UsageError(`give one command, not ${given.map((flag) => `--${flag}`).join(' and ')}`);
  return { command: given[0] ?? 'serve', root };
}

// ─── The deployment ────────────────────────────────────────────────────────────

const AGENT_ROLE = 'agent';
const APPROVER_ROLE = 'release-manager';
const DEPLOYMENT_ID = 'mcpack-rc19';
const GENERATION = 1;

/** The stdio caller: a static principal with the agent role, the same in every copy and client. */
const CALLER: StaticPrincipalConfig = Object.freeze({
  issuer: 'static',
  subject: 'rc19-agent',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'rc19-agent']),
  role: AGENT_ROLE,
});

/** The developer approver: a different person, with the rulebook's approver role, so self-approval never applies. */
const APPROVER: StaticPrincipalConfig = Object.freeze({
  issuer: 'static',
  subject: 'rc19-approver',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'rc19-approver']),
  role: APPROVER_ROLE,
});

/** Seven days: the largest plan expiry declare_intent accepts, so no requested expiry makes a plan wait. */
const MAX_PLAN_EXPIRY_SECONDS = 7 * 24 * 3600;

/**
 * The rulebook (rc18's, plus `restart_service` and its rolling cap). It goes in
 * the manifest: MCPack refuses an inline rulebook outside its test store (board Q3 (b)).
 * `deploy.prod` compares a target part, so MCPack warns at startup that it sees
 * the canonical value: intended (`Prod` is held too, D-18-32).
 */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    deploy_service: {
      needsPlan: true,
      effect: 'deploy',
      target: {
        arg: ['/service', '/env'],
        canonicalise: ['trim', 'casefold'],
        pattern: ['^[a-z0-9][a-z0-9-]{0,62}$', '^(dev|staging|prod)$'],
      },
      hold: { when: [{ id: 'deploy.prod', arg: '/env', op: 'eq', value: 'prod' }], approverRole: APPROVER_ROLE },
      sideEffects: 'once',
    },
    send_email: {
      needsPlan: true,
      effect: 'send email',
      measure: { arg: '/to', of: 'length', unit: 'recipients' },
      target: {
        arg: '/to',
        each: true,
        canonicalise: ['trim', 'nfkc', 'casefold'],
        capture: '[a-z0-9._%+-]*@([a-z0-9.-]+)',
        pattern: '^[a-z0-9.-]{1,253}$',
        onVariant: 'forward',
      },
      sideEffects: 'once',
    },
    restart_service: { needsPlan: false, sideEffects: 'once' },
  },
  planApproverRole: APPROVER_ROLE,
  planCaps: {
    '*': {
      tools: { deploy_service: { calls: 5 }, send_email: { calls: 5, measure: 10 } },
      maxExpiresInSeconds: MAX_PLAN_EXPIRY_SECONDS,
    },
  },
  rollingCaps: [{ id: 'restart.cap', tools: ['restart_service'], windowSeconds: 3600, calls: 2 }],
};

/** The tools as their server declares them (the manifest pins these). Handlers are added per copy. */
const TOOL_DEFINITIONS = [
  {
    name: 'deploy_service',
    description: 'Deploy a service image to an environment (dev, staging or prod). Test server: a no-op, nothing is deployed.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', maxLength: 63, description: 'The service name, for example web' },
        env: { type: 'string', maxLength: 16, description: 'The environment: dev, staging or prod' },
        image: { type: 'string', maxLength: 128, description: 'The image to deploy, for example web:1.4' },
      },
      required: ['service', 'env', 'image'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_email',
    description: 'Send an email to one or more recipients. Test server: a no-op, nothing is sent.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'array', items: { type: 'string', maxLength: 254 }, minItems: 1, maxItems: 20, description: "The recipients' email addresses" },
        subject: { type: 'string', maxLength: 200, description: 'The subject line' },
        body: { type: 'string', maxLength: 4000, description: 'The message text (optional)' },
      },
      required: ['to', 'subject'],
      additionalProperties: false,
    },
  },
  {
    name: 'restart_service',
    description: 'Restart a running service. Test server: a no-op, nothing is restarted.',
    inputSchema: {
      type: 'object',
      properties: { service: { type: 'string', maxLength: 63, description: 'The service name, for example web' } },
      required: ['service'],
      additionalProperties: false,
    },
  },
] as const;

/** The manifest's text: the same bytes in every copy, so every copy pins the same hash. */
const MANIFEST_TEXT = `${JSON.stringify(
  {
    mcpackManifest: 1,
    deployment: { id: DEPLOYMENT_ID, generation: GENERATION },
    evidence: { profile: 'facts' },
    rulebook: RULEBOOK,
    tools: TOOL_DEFINITIONS.map((tool) => manifestToolEntry({ ...tool, inputSchema: { ...tool.inputSchema } }, 'local')),
  },
  null,
  2,
)}\n`;

const MARKER_TEXT =
  'MCPack RC19 test deployment (plan 19-17): test keys, a test journal and logs for no-op tools.\n' +
  'Remove it with: npx tsx test/harness/rc19-server.ts --reset\n';

/** Where everything of one deployment lives. */
interface DeploymentPaths {
  readonly root: string;
  readonly marker: string;
  readonly keys: string;
  readonly token: string;
  readonly manifest: string;
  readonly journal: string;
  readonly sink: string;
  readonly socket: string;
  readonly log: string;
  readonly runs: string;
  readonly copies: string;
}

function pathsOf(root: string): DeploymentPaths {
  const journal = join(root, 'journal');
  return {
    root,
    marker: join(root, 'RC19-DEPLOYMENT'),
    keys: join(root, 'keys.json'),
    token: tokenPath(basename(root), join(root, 'approver.token')),
    manifest: join(root, 'manifest.json'),
    journal,
    sink: join(journal, 'evidence'),
    socket: journalApproverSocketPath(journal, DEPLOYMENT_ID, currentEnvironment()),
    log: join(root, 'rc19.log'),
    runs: join(root, 'runs.jsonl'),
    copies: join(root, 'copies'),
  };
}

/** Create `path` with `content` unless it exists; two copies starting at once never see a half-written file (link is atomic). */
function createOnce(path: string, content: () => string): void {
  if (existsSync(path)) return;
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, content(), { mode: 0o600, flag: 'wx' });
  try {
    linkSync(temp, path);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Replace `path` with `text` in one rename. */
function writeAtomic(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}

/** Five fresh 32-byte keys, as a key file (`DeploymentKeysConfig`). */
function newKeyFile(): string {
  const keys = Object.fromEntries(
    KEY_PURPOSES.map((purpose) => [purpose, { active: { id: `rc19-${purpose}`, key: randomBytes(32).toString('base64url') } }]),
  );
  return `${JSON.stringify(keys, null, 2)}\n`;
}

/** The names a copy makes in the deployment directory, with their temporary files. */
const OWN_NAMES = /^(RC19-DEPLOYMENT|keys\.json|approver\.token|manifest\.json|journal|copies|rc19\.log|runs\.jsonl)(\.\d+\.[0-9a-f]{8}\.tmp)?$/;

/** Make or reuse the deployment directory; the manifest's hash. */
function prepareDeployment(paths: DeploymentPaths): string {
  const existed = existsSync(paths.root);
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(paths.root);
  if (!stat.isDirectory()) throw new Error(`${paths.root} is not a directory`);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error(`${paths.root} belongs to another user`);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${paths.root} must be mode 0700, but it is ${(stat.mode & 0o777).toString(8)}: remove it (--reset) or chmod 700 it`);
  }
  // A directory holding anything this server doesn't make isn't one of ours. (Another copy starting at the same
  // moment may already have made some of these names, the marker's temporary file among them.)
  const foreign = existed && !existsSync(paths.marker) ? readdirSync(paths.root).filter((name) => !OWN_NAMES.test(name)) : [];
  if (foreign.length > 0) {
    throw new Error(`${paths.root} holds files this server didn't make and isn't an RC19 deployment directory: give another --dir`);
  }
  createOnce(paths.marker, () => MARKER_TEXT);
  createOnce(paths.keys, newKeyFile);
  createOnce(paths.token, () => `${randomBytes(32).toString('base64url')}\n`);
  ownToken(paths.token);
  mkdirSync(paths.copies, { recursive: true, mode: 0o700 });
  if (!existsSync(paths.manifest) || readFileSync(paths.manifest, 'utf8') !== MANIFEST_TEXT) writeAtomic(paths.manifest, MANIFEST_TEXT);
  return loadManifest(paths.manifest).hash;
}

// ─── Text ──────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** One log-safe line: JSON for objects, every control, BiDi and invisible character escaped, at most `max` characters. */
function shown(value: unknown, max = 400): string {
  const text = escapeForDisplay(typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value)));
  // Plan handles are the agent's capabilities: the log keeps only their start.
  const short = text.replace(/pln_[A-Za-z0-9_-]{6}[A-Za-z0-9_-]+/g, (handle) => `${handle.slice(0, 10)}...`);
  return short.length <= max ? short : `${short.slice(0, max)}... (${short.length - max} more characters)`;
}

const clock = (ms: number): string => `${new Date(ms).toISOString().slice(11, 23)}Z`;

function parseLine(line: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const say = (text: string): void => {
  process.stderr.write(`${TAG}: ${text}\n`);
};

const out = (text = ''): void => {
  process.stdout.write(`${text}\n`);
};

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Wait for `promise`, at most `ms`; never rejects. */
const within = (promise: Promise<unknown> | undefined, ms: number): Promise<unknown> =>
  Promise.race([Promise.resolve(promise).catch(() => undefined), sleep(ms)]);

// ─── The run log ───────────────────────────────────────────────────────────────

/** The shared run log: every copy appends whole lines (O_APPEND), each tagged with its writer number and pid. */
class RunLog {
  tag = `w? p${process.pid}`;
  constructor(readonly path: string) {}

  line(category: string, text: string): void {
    appendLine(this.path, this.tag, category, text);
  }
}

function appendLine(path: string, tag: string, category: string, text: string): void {
  try {
    appendFileSync(path, `${new Date().toISOString()}  ${tag.padEnd(12)}  ${category.padEnd(8)}  ${text}\n`, { mode: 0o600 });
  } catch {
    // The directory was removed (--reset) or the disk refused: the log is best effort.
  }
}

/** One no-op run, as `runs.jsonl` keeps it. */
interface RunLine {
  readonly at: string;
  readonly writer: number | null;
  readonly pid: number;
  readonly tool: string;
  readonly trigger: 'call' | 'approval';
  readonly holdId: string | null;
  readonly args: Json;
}

function readRuns(file: string): RunLine[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => parseLine(line))
    .filter((line): line is Json => line !== undefined && typeof line.tool === 'string')
    .map((line) => line as unknown as RunLine);
}

/** The deployment's totals, from every copy's runs; plus what must never happen. */
function totalsOf(runs: readonly RunLine[]): { readonly lines: string[]; readonly problems: string[] } {
  const deploys = runs.filter((run) => run.tool === 'deploy_service');
  const byEnv = new Map<string, number>();
  for (const run of deploys) byEnv.set(String(run.args.env), (byEnv.get(String(run.args.env)) ?? 0) + 1);
  const envs = [...byEnv].map(([env, n]) => `${shown(env, 32)} ${n}`).join(', ');
  const emails = runs.filter((run) => run.tool === 'send_email');
  const recipients = emails.reduce((sum, run) => sum + (Array.isArray(run.args.to) ? run.args.to.length : 0), 0);
  const restarts = runs.filter((run) => run.tool === 'restart_service');
  const lines = [
    `deploy_service ran ${deploys.length} time(s)${envs === '' ? '' : ` (${envs})`}, ${deploys.filter((run) => run.trigger === 'approval').length} of them on approval`,
    `send_email ran ${emails.length} time(s), ${recipients} recipient(s) in all`,
    `restart_service ran ${restarts.length} time(s)`,
  ];
  const problems: string[] = [];
  const perHold = new Map<string, number>();
  for (const run of runs) if (run.holdId !== null) perHold.set(run.holdId, (perHold.get(run.holdId) ?? 0) + 1);
  for (const [holdId, n] of perHold) if (n > 1) problems.push(`hold ${shown(holdId, 64)} ran ${n} times`);
  const unapproved = deploys.filter((run) => String(run.args.env).trim().toLowerCase() === 'prod' && run.trigger !== 'approval').length;
  if (unapproved > 0) problems.push(`prod ran ${unapproved} time(s) without an approval`);
  return { lines, problems };
}

// ─── A copy's status file ──────────────────────────────────────────────────────

/** What `copies/<pid>.json` holds. */
interface CopyStatus {
  readonly v: 1;
  readonly pid: number;
  writer: number | null;
  readonly startedAt: string;
  updatedAt: string;
  listener: 'starting' | 'active' | 'standby';
  listenerEpoch: number;
  duties: string[];
  /** Per duty, the takeovers this copy made (a duty taken from a live holder whose heartbeat stood still past the liveness timeout: a paused copy). */
  takeovers: Record<string, number>;
  client: string | null;
  calls: number;
}

const DUTY_NAMES = ['listener', 'events', 'drain', 'sweep', 'compaction'] as const;

function readCopies(paths: DeploymentPaths): { readonly status: CopyStatus; readonly alive: boolean }[] {
  if (!existsSync(paths.copies)) return [];
  const found: { status: CopyStatus; alive: boolean }[] = [];
  for (const name of readdirSync(paths.copies)) {
    if (!/^\d+\.json$/.test(name)) continue;
    let status: Json | undefined;
    try {
      status = parseLine(readFileSync(join(paths.copies, name), 'utf8'));
    } catch {
      continue;
    }
    if (status === undefined || typeof status.pid !== 'number') continue;
    found.push({ status: status as unknown as CopyStatus, alive: alive(status.pid) });
  }
  return found.sort((a, b) => (a.status.writer ?? 0) - (b.status.writer ?? 0) || a.status.pid - b.status.pid);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether anything answers HTTP on the approver socket (the listener's own health request: any answer means alive). */
function socketAnswers(socketPath: string, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((done) => {
    if (!existsSync(socketPath)) {
      done(false);
      return;
    }
    const req = request({ socketPath, path: '/v1/health', method: 'GET', timeout: timeoutMs }, (res) => {
      res.resume();
      done(true);
    });
    req.on('timeout', () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
    req.end();
  });
}

// ─── The tools ─────────────────────────────────────────────────────────────────

function testTools(paths: DeploymentPaths, log: RunLog, writer: () => number | null): BuildToolDefinition[] {
  const record = (tool: string, args: Json, ctx: { readonly trigger?: 'approval'; readonly holdId?: string }): void => {
    const line: RunLine = {
      at: new Date().toISOString(),
      writer: writer(),
      pid: process.pid,
      tool,
      trigger: ctx.trigger === 'approval' ? 'approval' : 'call',
      holdId: ctx.holdId ?? null,
      args,
    };
    appendFileSync(paths.runs, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    const how = ctx.trigger === 'approval' ? 'run by MCPack on approval' : 'as the agent called it';
    log.line('run', `${tool} (${how})${ctx.holdId === undefined ? '' : ` hold ${shown(ctx.holdId, 64)}`} ${shown(args)}`);
    log.line('totals', `deployment (every copy): ${totalsOf(readRuns(paths.runs)).lines.join('; ')}`);
  };
  const [deploy, email, restart] = TOOL_DEFINITIONS;
  return [
    {
      ...deploy,
      inputSchema: { ...deploy.inputSchema },
      handler: (args, ctx) => {
        record('deploy_service', args, ctx);
        return `Deployed ${String(args.service)} (image ${String(args.image)}) to ${String(args.env)}. (Test server: no-op.)`;
      },
    },
    {
      ...email,
      inputSchema: { ...email.inputSchema },
      handler: (args, ctx) => {
        record('send_email', args, ctx);
        const to = Array.isArray(args.to) ? args.to : [];
        return `Sent "${String(args.subject)}" to ${to.length} recipient(s). (Test server: no-op.)`;
      },
    },
    {
      ...restart,
      inputSchema: { ...restart.inputSchema },
      handler: (args, ctx) => {
        record('restart_service', args, ctx);
        return `Restarted ${String(args.service)}. (Test server: no-op.)`;
      },
    },
  ];
}

// ─── The wire tap ──────────────────────────────────────────────────────────────

/**
 * Watches the JSON-RPC lines between the client and MCPack's stdio transport.
 * It never changes a line: every line is forwarded byte for byte.
 */
class WireTap {
  private readonly pending = new Map<string, { readonly kind: 'list' | 'call'; readonly label: string }>();
  private readonly clients = new Set<string>();
  private calls = 0;

  constructor(
    private readonly log: RunLog,
    private readonly status: CopyStatus,
  ) {}

  /** A line the client sent. */
  fromClient(line: string): void {
    const message = parseLine(line);
    if (message === undefined || typeof message.method !== 'string') return;
    const params = isObject(message.params) ? message.params : {};
    this.noteClient(message.method, params);
    if (!Object.hasOwn(message, 'id')) return;
    const id = JSON.stringify(message.id);
    if (message.method === 'tools/list') {
      this.pending.set(id, { kind: 'list', label: 'tools/list' });
    } else if (message.method === 'tools/call') {
      this.calls += 1;
      this.status.calls = this.calls;
      const name = params.name;
      const args = params.arguments;
      let label = shown(name, 128);
      let shownArgs: unknown = args;
      if (name === 'call_tool' && isObject(args)) {
        label = `call_tool -> ${shown(args.name, 128)}`;
        shownArgs = args.arguments;
      }
      const extras = Object.hasOwn(params, 'requestState') ? ' [MRTR retry: carries the requestState]' : '';
      this.log.line('call', `#${this.calls} ${label} ${shown(shownArgs ?? {})}${extras}`);
      this.pending.set(id, { kind: 'call', label: `#${this.calls} ${label}` });
    }
  }

  /** A line the server is about to send (forwarded unchanged). */
  fromServer(line: string): void {
    const message = parseLine(line);
    if (message === undefined) return;
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) this.log.line('server', `request to the client: ${shown(message.method, 64)}`);
      return;
    }
    if (!Object.hasOwn(message, 'id')) return;
    const id = JSON.stringify(message.id);
    const request = this.pending.get(id);
    if (request === undefined) return;
    this.pending.delete(id);
    if (request.kind === 'list') {
      const result = message.result;
      const tools = isObject(result) && Array.isArray(result.tools) ? result.tools : undefined;
      const names = tools?.map((tool) => shown(isObject(tool) ? tool.name : tool, 64)).join(', ');
      this.log.line('list', `tools/list -> ${names ?? shown(message.error ?? result, 200)}`);
      return;
    }
    this.log.line('answer', `${request.label}: ${answerSummary(message)}`);
  }

  /** The client's name, version and protocol, once per distinct client. */
  private noteClient(method: string, params: Json): void {
    if (method === 'server/discover') this.log.line('client', 'server/discover (the client probes the protocol era)');
    let info: unknown;
    let protocol: unknown;
    let capabilities: unknown;
    let how: string;
    if (method === 'initialize') {
      info = params.clientInfo;
      protocol = params.protocolVersion;
      capabilities = params.capabilities;
      how = 'initialize';
    } else {
      const meta = params._meta;
      if (!isObject(meta) || !Object.hasOwn(meta, PROTOCOL_VERSION_META_KEY)) return;
      info = meta[CLIENT_INFO_META_KEY];
      protocol = meta[PROTOCOL_VERSION_META_KEY];
      capabilities = meta[CLIENT_CAPABILITIES_META_KEY];
      how = 'per-request envelope';
    }
    const name = isObject(info) ? info.name : undefined;
    const version = isObject(info) ? info.version : undefined;
    const caps = isObject(capabilities) ? Object.keys(capabilities) : [];
    const client = `${shown(name ?? 'unnamed client', 80)} ${shown(version ?? '', 40)}, protocol ${shown(protocol ?? 'unknown', 32)}`;
    const text = `${client} (${how}), capabilities: ${caps.length === 0 ? 'none' : shown(caps.join(', '), 200)}`;
    this.status.client = client;
    if (this.clients.has(text)) return;
    this.clients.add(text);
    this.log.line('client', text);
  }
}

/** A tools/call answer in one line: what the agent was told. */
function answerSummary(message: Json): string {
  if (isObject(message.error)) return `JSON-RPC error ${shown(message.error.code, 16)}: ${shown(message.error.message, 200)}`;
  const result = message.result;
  if (!isObject(result)) return shown(result);
  if (result.resultType === 'input_required' || isObject(result.inputRequests)) return 'input required: the hold prompt form (MRTR)';
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const text = isObject(first) && typeof first.text === 'string' ? first.text : undefined;
  if (text === undefined) return shown(result);
  const body = parseLine(text);
  const error = result.isError === true;
  if (body !== undefined && !error) {
    if (body.status === 'held' && typeof body.plan_handle === 'string') {
      return `plan held for approval: ${shown(body.hold_id, 64)} (plan ${shown(body.plan_handle, 64)})`;
    }
    if (body.status === 'held') return `held: ${shown(body.hold_id, 64)}, expires ${shown(body.expires_at, 40)}`;
    if (body.status === 'approved' && typeof body.plan_handle === 'string') {
      const limits = body.limits === undefined ? 'none requested' : shown(body.limits, 200);
      return `plan approved: ${shown(body.plan_handle, 64)}, tools ${shown(body.tools, 200)}, limits ${limits}, expires ${shown(body.expires_at, 40)}`;
    }
    if (Array.isArray(body.tools) && Object.hasOwn(body, 'total_available')) {
      const names = body.tools.map((tool) => (isObject(tool) ? tool.name : tool));
      return `found ${names.length === 0 ? 'nothing' : shown(names.join(', '), 200)} (${shown(body.total_available, 8)} available)`;
    }
    if (typeof body.status === 'string') return `${shown(body.status, 32)}: ${shown(body.message ?? '', 300)}`;
  }
  return `${error ? 'refused or failed' : 'ok'}: ${shown(text, 300)}`;
}

/** Split a byte stream into UTF-8 lines, keeping the partial last one. */
class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';

  push(chunk: Buffer): string[] {
    const lines = (this.pending + this.decoder.write(chunk)).split('\n');
    this.pending = lines.pop() ?? '';
    return lines;
  }
}

/** stdin to the transport, unchanged, with every complete line shown to the tap. */
function tappedInput(tap: WireTap): Transform {
  const lines = new LineSplitter();
  const input = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      for (const line of lines.push(chunk)) tap.fromClient(line);
      callback(null, chunk);
    },
  });
  process.stdin.pipe(input);
  return input;
}

/** The transport to stdout, unchanged, with every complete line shown to the tap; stdout's backpressure kept. */
function tappedOutput(tap: WireTap, onError: (error: Error) => void): Writable {
  const lines = new LineSplitter();
  process.stdout.on('error', onError);
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      for (const line of lines.push(chunk)) tap.fromServer(line);
      if (process.stdout.write(chunk)) callback();
      else process.stdout.once('drain', () => callback());
    },
  });
}

/** Copy MCPack's own stderr lines (`MCPack: …`) into the run log; stderr itself is unchanged. */
function teeMcpackLines(log: RunLog): void {
  const write = process.stderr.write.bind(process.stderr) as (chunk: unknown, ...rest: unknown[]) => boolean;
  const lines = new LineSplitter();
  const tee = (chunk: unknown, ...rest: unknown[]): boolean => {
    try {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
      for (const line of lines.push(bytes)) if (line.startsWith('MCPack')) log.line('mcpack', shown(line, 800));
    } catch {
      // Never break stderr.
    }
    return write(chunk, ...rest);
  };
  process.stderr.write = tee as typeof process.stderr.write;
}

// ─── Serving one copy ──────────────────────────────────────────────────────────

async function serve(root: string): Promise<number> {
  if (process.platform === 'win32') {
    say('the journal and the approver socket are POSIX-only in this release: run the server inside WSL.');
    return 1;
  }
  const paths = pathsOf(root);
  let manifestHash: string;
  try {
    manifestHash = prepareDeployment(paths);
  } catch (error: unknown) {
    say(`could not start: ${(error as Error).message}`);
    return 1;
  }
  const log = new RunLog(paths.log);
  const statusFile = join(paths.copies, `${process.pid}.json`);
  const status: CopyStatus = {
    v: 1,
    pid: process.pid,
    writer: null,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    listener: 'starting',
    listenerEpoch: 0,
    duties: [],
    takeovers: {},
    client: null,
    calls: 0,
  };
  const saveStatus = (): void => {
    status.updatedAt = new Date().toISOString();
    try {
      writeAtomic(statusFile, `${JSON.stringify(status)}\n`);
    } catch {
      // Removed by --reset, or the disk refused: the status file is best effort.
    }
  };
  process.on('exit', () => rmSync(statusFile, { force: true }));
  teeMcpackLines(log);

  let stopping = false;
  let finish: (code: number) => void = () => undefined;
  const finished = new Promise<number>((done) => (finish = done));
  let assembled: Assembled | undefined;
  let listener: MCPackApproverListener | undefined;
  let served: { close(): Promise<void> } | undefined;
  let monitor: NodeJS.Timeout | undefined;
  let startup: Promise<void> | undefined;

  const stop = async (reason: string, code = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (monitor !== undefined) clearInterval(monitor);
    // A start in progress finishes first, so the journal it opened is closed too.
    await within(startup, 5_000);
    log.line('copy', `stop: ${reason}`);
    rmSync(statusFile, { force: true });
    await within(served?.close(), 500);
    await within(listener?.close(), 1_000);
    assembled?.handle.destroy();
    // The duties given up (so another copy takes them at its next retry), the journal flushed and closed.
    await within(assembled?.journal?.close(), 3_000);
    log.line('copy', `stopped (${reason}); duties given up, journal closed`);
    say(`stopped (${reason})`);
    finish(code);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => void stop(signal));
  process.on('uncaughtException', (error) => {
    say(`unexpected error: ${error.message}`);
    log.line('copy', `unexpected error: ${shown(error.message, 300)}`);
    void stop('unexpected error', 1);
  });
  process.on('unhandledRejection', (error) => {
    say(`unexpected rejection: ${(error as Error)?.message ?? String(error)}`);
    void stop('unexpected rejection', 1);
  });

  /**
   * Carry 17: whether this copy's first claim of the listener duty has settled. It has once this copy listened, or
   * once another copy answered on the deployment's socket while this one didn't (so that copy holds the duty).
   * Before that, a copy that doesn't listen may still be claiming: it stays 'starting' and says nothing about standing
   * by. After it, not listening is standing by (a copy loses the duty only to another copy's claim).
   */
  let claimSettled = false;
  let probing = false;
  const listenerState = (): CopyStatus['listener'] => {
    if (listener === undefined) return 'starting';
    if (listener.active) {
      claimSettled = true;
      return 'active';
    }
    if (claimSettled) return 'standby';
    if (!probing) {
      probing = true;
      void socketAnswers(paths.socket).then((answers) => {
        // An answer while this copy still doesn't listen is another copy's (this copy's own socket would be active).
        if (answers && listener?.active === false) claimSettled = true;
        probing = false;
      });
    }
    return 'starting';
  };

  /** Every 250 ms: the listener and the other duties, logged when they change; the status file. */
  const tick = (): void => {
    if (stopping || assembled === undefined) return;
    const metrics = assembled.handle.metrics();
    const duties = metrics.duties === null ? [] : DUTY_NAMES.filter((name) => metrics.duties![name].held);
    const state = listenerState();
    const epoch = metrics.duties?.listener.epoch ?? 0;
    const takeovers = Object.fromEntries(DUTY_NAMES.map((name) => [name, metrics.duties?.[name].takeovers ?? 0]).filter(([, n]) => n !== 0));
    let changed = JSON.stringify(takeovers) !== JSON.stringify(status.takeovers);
    if (changed) log.line('duty', `takeovers by this copy: ${Object.entries(takeovers).map(([name, n]) => `${name} ${n}`).join(', ')}`);
    status.takeovers = takeovers;
    if (state !== status.listener) {
      changed = true;
      const who = `writer ${status.writer ?? '?'}, pid ${process.pid}`;
      if (state === 'active') {
        log.line('duty', `listener ACTIVE: this copy (${who}) holds the listener duty and answers on the approver socket (epoch ${epoch})`);
      } else if (state === 'standby') {
        log.line('duty', `listener standby: this copy (${who}) stands by; another copy holds the listener duty`);
      }
    }
    if (duties.join(',') !== status.duties.join(',')) {
      changed = true;
      log.line('duty', `duties held by this copy: ${duties.length === 0 ? 'none' : duties.join(', ')}`);
    }
    status.listener = state;
    status.listenerEpoch = epoch;
    status.duties = duties;
    if (changed || status.calls !== lastSavedCalls || status.client !== lastSavedClient) {
      lastSavedCalls = status.calls;
      lastSavedClient = status.client;
      saveStatus();
    }
  };
  let lastSavedCalls = -1;
  let lastSavedClient: string | null = null;

  startup = (async () => {
    log.line('copy', `starting: pid ${process.pid}, node ${process.version}, deployment ${paths.root}`);
    log.line('copy', 'this log is the record of what ran; the model may say nothing was held (17-20 finding 2). Times are UTC.');
    saveStatus();
    const subscriber: HoldEventSubscriber = {
      name: 'rc19-log',
      scope: { tenant: 'local', roles: [APPROVER_ROLE] },
      deliver: async ({ events, missed }) => {
        if (missed > 0) log.line('hold', `${missed} hold event(s) missed`);
        let acked = 0;
        for (const event of events) {
          log.line(
            'hold',
            `${event.type.padEnd(14)} ${shown(event.holdId, 64)} (${event.kind} hold) status ${event.status}, approver role ${shown(event.approverRole, 64)} (event seq ${event.seq}, delivered by this copy)`,
          );
          acked = Math.max(acked, event.seq);
        }
        return { ackedThroughSeq: acked };
      },
    };
    const config: MCPackConfig = {
      roles: { [AGENT_ROLE]: { tools: ['deploy_service', 'send_email', 'restart_service'] }, [APPROVER_ROLE]: { tools: [] } },
      keys: keyFileKeys(paths.keys),
      manifest: { file: paths.manifest, hash: manifestHash as `sha384:${string}` },
      journal: { dir: paths.journal },
      ...tokenApprover({ token: readFileSync(paths.token, 'utf8').trim(), subject: APPROVER.subject, role: APPROVER_ROLE, caller: CALLER }),
      holdEvents: { subscribers: [subscriber] },
      holdPrompt: 'none',
    };
    const tools = testTools(paths, log, () => status.writer);
    assembled = await startAssembled(
      assembleEnforcing(config, { ...createBuildBackend(tools), serverInfo: { name: 'mcpack-rc19-test', version: '1.0.0' } }),
    );
    const writer = assembled.journal?.store()?.writerNumber ?? assembled.handle.metrics().copy.writer;
    status.writer = writer;
    log.tag = `w${writer ?? '?'} p${process.pid}`;
    log.line('copy', `started: writer ${writer ?? '?'}, pid ${process.pid}, generation ${GENERATION}, node ${process.version}; manifest ${manifestHash.slice(0, 19)}...`);
    saveStatus();
    if (stopping) return;
    const surface = servingSurface(assembled);
    listener = await surface.createApproverListener();
    if (stopping) return;
    const tap = new WireTap(log, status);
    const input = tappedInput(tap);
    const output = tappedOutput(tap, () => void stop('stdout closed'));
    input.once('end', () => void stop('stdin closed'));
    process.stdin.once('close', () => void stop('stdin closed'));
    served = await surface.serveStdio({ input, output });

    say('MCPack Phase 19 real-client test server (plan 19-17). No-op tools: nothing is deployed, sent or restarted.');
    say(`node ${process.version}, pid ${process.pid}, writer ${writer ?? '?'}`);
    say(`dir: ${paths.root}`);
    say(`journal: ${paths.journal}`);
    say(`manifest: ${paths.manifest}`);
    say(`manifest hash: ${manifestHash}`);
    say(`token file: ${paths.token}`);
    say(`socket: ${paths.socket}`);
    say('the socket is the deployment\'s: the copy that holds the listener duty answers on it (see --status)');
    say(`log: ${paths.log}`);
    say(`approve with: node dist/bin/mcpack-approve.js list --journal ${paths.journal} --token-file ${paths.token}`);
    say('ready');
    log.line('copy', `ready: serving stdio; approver socket ${paths.socket} (the deployment's; one copy listens)`);
    monitor = setInterval(tick, 250);
    monitor.unref();
    tick();
  })();

  try {
    await startup;
  } catch (error: unknown) {
    const message = (error as Error)?.message ?? String(error);
    say(`could not start: ${message}`);
    log.line('copy', `could not start: ${shown(message, 600)}`);
    await stop('start failed', 1);
  }
  return finished;
}

// ─── --status ──────────────────────────────────────────────────────────────────

async function statusCommand(paths: DeploymentPaths): Promise<number> {
  if (!existsSync(paths.root)) {
    out(`no deployment at ${paths.root}: no copy has started on it`);
    return 1;
  }
  const copies = readCopies(paths);
  out(`rc19 status: ${paths.root}`);
  if (copies.length === 0) out('  no copy is running (no status file)');
  for (const { status, alive: live } of copies) {
    const state = !live ? 'GONE (killed or crashed; its status file is left)' : status.listener === 'active' ? 'listener ACTIVE' : `listener ${status.listener}`;
    const duties = status.duties.filter((d) => d !== 'listener');
    const takeovers = Object.entries(status.takeovers ?? {}).map(([name, n]) => `${name} ${n}`).join(',');
    out(
      `  writer ${String(status.writer ?? '?').padEnd(3)} pid ${String(status.pid).padEnd(8)} ${state.padEnd(16)} calls ${String(status.calls).padEnd(4)} ` +
        `duties ${duties.length === 0 ? '-' : duties.join(',')}${takeovers === '' ? '' : `  takeovers ${takeovers}`}  client ${status.client ?? '(none yet)'}`,
    );
  }
  const answers = await socketAnswers(paths.socket);
  out(`approver socket: ${paths.socket} (${answers ? 'answers' : existsSync(paths.socket) ? 'does not answer' : 'missing'})`);
  const holders = copies.filter((c) => c.alive && c.status.listener === 'active');
  if (holders.length === 1) out(`listener holder: writer ${holders[0]!.status.writer ?? '?'}, pid ${holders[0]!.status.pid}`);
  else out(`listener holder: ${holders.length === 0 ? 'none live' : `${holders.length} copies say active`}`);
  const serving = copies.filter((c) => c.alive && c.status.calls > 0);
  out(`serving calls: ${serving.length === 0 ? 'none yet' : serving.map((c) => `writer ${c.status.writer ?? '?'} (pid ${c.status.pid}, ${c.status.calls} call(s))`).join('; ')}`);
  return 0;
}

// ─── --kill-listener ───────────────────────────────────────────────────────────

async function killListener(paths: DeploymentPaths): Promise<number> {
  const live = readCopies(paths).filter((c) => c.alive);
  const holders = live.filter((c) => c.status.listener === 'active');
  if (holders.length !== 1) {
    out(`expected exactly one live copy holding the listener duty, found ${holders.length}; nothing was killed. See --status.`);
    return 1;
  }
  const holder = holders[0]!.status;
  const others = live.filter((c) => c.status.pid !== holder.pid);
  if (others.length === 0) {
    out(`writer ${holder.writer ?? '?'} (pid ${holder.pid}) is the only live copy: no other copy could take over; nothing was killed.`);
    return 1;
  }
  const board = (text: string): void => appendLine(paths.log, 'board', 'board', text);
  board(`SIGKILL to the listener holder: writer ${holder.writer ?? '?'}, pid ${holder.pid} (rc19-server --kill-listener)`);
  out(`SIGKILL to the listener holder: writer ${holder.writer ?? '?'}, pid ${holder.pid}`);
  process.kill(holder.pid, 'SIGKILL');
  const t0 = performance.now();
  const deadline = t0 + 30_000;
  for (;;) {
    await sleep(100);
    const taker = readCopies(paths).find((c) => c.alive && c.status.pid !== holder.pid && c.status.listener === 'active');
    if (taker !== undefined && (await socketAnswers(paths.socket, 1_000))) {
      const seconds = (performance.now() - t0) / 1000;
      const ok = seconds * 1000 <= TAKEOVER_LINE_MS;
      const text = `writer ${taker.status.writer ?? '?'} (pid ${taker.status.pid}) took the listener over after ${seconds.toFixed(1)} s and answers on the socket`;
      board(`${text} (${ok ? 'within' : 'OVER'} the ${TAKEOVER_LINE_MS / 1000} s line)`);
      out(`${text}: ${ok ? 'PASS' : 'FAIL'} (line: ${TAKEOVER_LINE_MS / 1000} s, one duty retry interval plus 2.5 s)`);
      out(`killed copy still running: ${alive(holder.pid) ? 'yes (unexpected)' : 'no'}`);
      return ok ? 0 : 1;
    }
    if (performance.now() > deadline) {
      board('no copy took the listener over within 30 s');
      out('FAIL: no other copy took the listener over within 30 s. See --status and the run log.');
      return 1;
    }
  }
}

// ─── --reset ───────────────────────────────────────────────────────────────────

/** Live processes serving a copy on `root` (this process and its ancestors excluded). */
function servingPids(root: string): number[] {
  const skip = new Set<number>([process.pid]);
  let ppid = process.ppid;
  while (ppid > 1 && !skip.has(ppid)) {
    skip.add(ppid);
    try {
      const stat = readFileSync(`/proc/${ppid}/stat`, 'utf8');
      ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch {
      break;
    }
  }
  const rootOf = (argv: readonly string[], cwd: string): string | undefined => {
    const at = argv.findIndex((arg) => /(^|\/)test\/harness\/rc19-server\.ts$/.test(arg));
    if (at < 0) return undefined;
    const rest = argv.slice(at + 1);
    if (rest.some((arg) => COMMAND_FLAGS.some((flag) => arg === `--${flag}`) || arg === '--help' || arg === '-h')) return undefined;
    const i = rest.indexOf('--dir');
    const dir = i >= 0 ? rest[i + 1] : rest.find((arg) => arg.startsWith('--dir='))?.slice('--dir='.length);
    return dir === undefined ? DEFAULT_ROOT : resolve(cwd, dir);
  };
  const found: number[] = [];
  if (existsSync('/proc/self/cmdline')) {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || skip.has(Number(entry))) continue;
      try {
        const argv = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').filter((arg) => arg !== '');
        if (rootOf(argv, readlinkSync(`/proc/${entry}/cwd`)) === root) found.push(Number(entry));
      } catch {
        // Gone, or another user's.
      }
    }
    return found;
  }
  const ps = spawnSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' });
  for (const line of ps.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null || skip.has(Number(match[1]))) continue;
    if (rootOf(match[2]!.split(/\s+/), process.cwd()) === root) found.push(Number(match[1]));
  }
  return found;
}

/** How long `--reset` waits for a stopped copy's launchers (npm, tsx) to exit after the copy itself. */
const LAUNCHER_EXIT_WAIT_MS = 10_000;

async function reset(paths: DeploymentPaths): Promise<number> {
  if (!existsSync(paths.root)) {
    out(`nothing to reset: ${paths.root} does not exist`);
    return 0;
  }
  if (!existsSync(paths.marker)) {
    out(`refused: ${paths.root} isn't an RC19 deployment directory (no RC19-DEPLOYMENT file); nothing was removed`);
    return 1;
  }
  const refuse = (pids: readonly number[]): number => {
    out(`refused: ${pids.length} process(es) still serve this deployment (pid ${pids.join(', ')}); quit every client first. Nothing was removed.`);
    return 1;
  };
  // A live copy refuses at once; other matching processes are a stopped copy's launchers, given a moment to exit.
  const live = readCopies(paths).filter((c) => c.alive);
  if (live.length > 0) return refuse(live.map((c) => c.status.pid));
  const deadline = Date.now() + LAUNCHER_EXIT_WAIT_MS;
  let running = servingPids(paths.root);
  while (running.length > 0 && Date.now() < deadline) {
    await sleep(250);
    running = servingPids(paths.root);
  }
  if (running.length > 0) return refuse(running);
  rmSync(paths.root, { recursive: true, force: true });
  rmSync(paths.token, { force: true });
  out(`removed ${paths.root}: keys, token, manifest, journal, evidence, run log and runs`);
  return 0;
}

// ─── --print-config ────────────────────────────────────────────────────────────

function printConfig(root: string): number {
  if (!/^[A-Za-z0-9._/+-]+$/.test(REPO) || !/^[A-Za-z0-9._/+-]+$/.test(root)) {
    out('refused: the repository path and the deployment directory may hold only letters, digits and . _ / + -');
    out('(no spaces or quotes), so the client entries need no quoting. Move the checkout, or give another --dir.');
    return 1;
  }
  const nvm = existsSync(join(homedir(), '.nvm', 'nvm.sh'));
  const select = nvm ? '. ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && ' : '';
  const dir = root === DEFAULT_ROOT ? '' : ` --dir ${root}`;
  const line = `cd ${REPO} && ${select}exec npx --no-install tsx test/harness/rc19-server.ts${dir}`;
  const distro = process.env.WSL_DISTRO_NAME;
  const wslArgs = [...(distro === undefined || distro === '' ? [] : ['-d', distro]), '-e', 'bash', '-c'];
  const entry = { mcpServers: { 'mcpack-rc19': { command: 'wsl.exe', args: [...wslArgs, line] } } };
  out(`repository: ${REPO}`);
  out(`deployment directory: ${root}`);
  out(`WSL distribution: ${distro === undefined || distro === '' ? '(not in WSL: the Windows entries below leave out -d)' : distro}`);
  out(`node selection: ${nvm ? 'nvm, 22.23.3' : `none (no ~/.nvm/nvm.sh); this shell runs node ${process.version}`}`);
  out('');
  out('1. PowerShell smoke test (Windows; must print the usage text):');
  out(`   wsl.exe ${wslArgs.join(' ')} "${line} --help"`);
  out('');
  out('2. Claude Desktop (claude_desktop_config.json) and Cursor (mcp.json): merge this entry into "mcpServers":');
  for (const text of JSON.stringify(entry, null, 2).split('\n')) out(`   ${text}`);
  out('');
  out('3. Claude Code, in a WSL terminal, from the repository:');
  out(`   cd ${REPO} && claude mcp add mcpack-rc19 -- bash -c '${line}'`);
  return 0;
}

// ─── --check ───────────────────────────────────────────────────────────────────

/** `mcpack <argv> --json`, in process: the exit code and the parsed JSON. */
async function mcpackJson(argv: readonly string[]): Promise<{ readonly code: number; readonly json: Json | undefined; readonly stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runMcpackCli(argv, {
    stdout: { write: (text: string) => void (stdout += text) },
    stderr: { write: (text: string) => void (stderr += text) },
  });
  let json: Json | undefined;
  try {
    const value: unknown = JSON.parse(stdout);
    json = isObject(value) ? value : undefined;
  } catch {
    json = undefined;
  }
  return { code, json, stderr: stderr.trim() };
}

/** One evidence record in one line. */
function evidenceLine(record: EvidenceRecord): string {
  const r = record as unknown as Json;
  const head = `#${String(record.evidenceSeq).padStart(4)} ${clock(record.ts)} ${String(record.phase).padEnd(11)}`;
  if (!Object.hasOwn(r, 'principalKey')) {
    const detail =
      record.phase === 'checkpoint'
        ? `${shown(r.reason, 16)}, ${shown((r.nextHash as Json | undefined)?.alg, 16)}`
        : record.phase === 'gap'
          ? `${shown(r.cause, 32)}${r.discarded === undefined ? '' : ` ${shown(r.discarded, 80)}`}`
          : shown(Object.fromEntries(Object.entries(r).filter(([k]) => !['v', 'seq', 'ts', 'phase', 'decisionId', 'policyHash', 'prev', 'evidenceSeq', 'evidencePrev', 'hash'].includes(k))), 200);
    return `${head} ${detail}`;
  }
  const rules = Array.isArray(r.rulesFired) && r.rulesFired.length > 0 ? r.rulesFired.join(',') : '-';
  const parts = [
    head,
    shown(r.tool, 64),
    `outcome=${shown(r.outcome, 16)}`,
    `rules=${shown(rules, 120)}`,
    `plan=${r.planId === null ? '-' : shown(r.planId, 48)}`,
    `hold=${r.holdId === null ? '-' : shown(r.holdId, 64)}`,
    `role=${Object.hasOwn(r, 'role') ? shown(r.role, 32) : '(missing)'}`,
  ];
  const approval = r.approval;
  if (isObject(approval)) {
    parts.push(`approval: ${shown(approval.decision, 16)} by role ${shown(approval.approverRole, 64)} (${shown(approval.approverKind, 16)}), selfApproval ${String(approval.selfApproval)}`);
  }
  return parts.join('  ');
}

async function check(paths: DeploymentPaths): Promise<number> {
  const journalFile = join(paths.journal, 'journal');
  if (!existsSync(journalFile)) {
    out(`no journal at ${journalFile}: no copy has started on ${paths.root}`);
    return 1;
  }
  const verdicts: { readonly name: string; readonly ok: boolean }[] = [];
  const verdict = (name: string, ok: boolean, text: string): void => {
    verdicts.push({ name, ok });
    out(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${text}`);
  };
  out(`rc19 check: ${paths.root}`);
  out('');

  // 1. The journal, as `mcpack journal verify <dir>` reads it (read-only; safe while copies run).
  const verified = await mcpackJson(['journal', 'verify', paths.journal, '--json']);
  const report = verified.json as unknown as JournalVerifyJson | undefined;
  if (report === undefined) {
    verdict('journal verify', false, `exit ${verified.code}: ${verified.stderr}`);
  } else {
    const range = report.seq === null ? 'no batch' : `seq ${report.seq.first}-${report.seq.last}`;
    const evidence = report.evidenceSeq === null ? 'no evidence' : `evidenceSeq ${report.evidenceSeq.first}-${report.evidenceSeq.last}`;
    const tail = report.tail === null ? '' : `; an incomplete last batch of ${report.tail.bytes} bytes (a write in progress, or a torn tail the next start repairs)`;
    verdict(
      'journal verify',
      verified.code === 0 && report.damage === null,
      report.damage === null ? `clean: ${report.records} records in ${report.batches} batches, ${range}, ${evidence}${tail}` : `damage: ${shown(report.damage.description, 300)}`,
    );
  }
  const checkpointsFile = join(paths.sink, 'checkpoints.jsonl');
  if (existsSync(checkpointsFile)) {
    const compared = await mcpackJson(['journal', 'verify', paths.journal, '--json', '--checkpoints', checkpointsFile]);
    const c = isObject(compared.json?.checkpoints) ? (compared.json!.checkpoints as Json) : undefined;
    verdict(
      'checkpoints',
      compared.code === 0 && c !== undefined && c.divergence === null,
      c === undefined ? `exit ${compared.code}: ${compared.stderr}` : `${shown(c.count, 8)} in evidence/checkpoints.jsonl, ${c.divergence === null ? 'the journal diverges from none' : `diverges: ${shown((c.divergence as Json).description, 300)}`}`,
    );
  }

  // 2. What the journal holds: writers, the listener duty, plans, holds, evidence.
  const writers: Json[] = [];
  const state = new Map<string, unknown>();
  const evidence: EvidenceRecord[] = [];
  await inspectJournal(journalFile, createFileOps(), {
    onBatch: ({ records }) => {
      for (const record of records) {
        if (record.kind === 'writer') writers.push(record as unknown as Json);
        else if (record.kind === 'evidence') evidence.push(record.record as unknown as EvidenceRecord);
        else if (record.kind === 'state' && /^(plan\/|hold\/|mcpack\/duty\/listener$)/.test(record.key)) state.set(record.key, record.value);
      }
    },
  });

  // 3. The evidence sink: every record the drain sent, as a sink holds them, verified on their own (T-C6, RT-02).
  const files = existsSync(paths.sink) ? readdirSync(paths.sink).filter((name) => /^evidence-\d{16}\.jsonl$/.test(name)).sort() : [];
  const sunk: unknown[] = [];
  let unreadable = '';
  for (const file of files) {
    const lines = readFileSync(join(paths.sink, file), 'utf8').split('\n');
    lines.pop(); // '' after the last newline, or a line still being written
    for (const line of lines) {
      try {
        sunk.push(JSON.parse(line));
      } catch {
        unreadable = `${file} holds a line that isn't JSON`;
      }
    }
  }
  const setting = report?.settings[0];
  const lastInJournal = report?.evidenceSeq?.last ?? 0;
  if (unreadable !== '' || setting === undefined) {
    verdict('evidence sink', false, unreadable !== '' ? unreadable : 'the journal states no hash setting yet');
  } else {
    const chain = verifyEvidenceChain(sunk, { setting: { alg: setting.alg as 'sha384', contentKeyId: setting.contentKeyId, principalKeyId: setting.principalKeyId } });
    if (!chain.ok) {
      verdict('evidence sink', false, `the chain breaks: ${chain.message}`);
    } else {
      const last = chain.last?.evidenceSeq ?? 0;
      verdict(
        'evidence sink',
        last === lastInJournal && last > 0,
        last === lastInJournal
          ? `${chain.records} records in ${files.length} file(s), evidenceSeq 1-${last}: contiguous, every hash recomputed, caught up with the journal`
          : `${chain.records} records verified, but the sink is ${lastInJournal - last} record(s) behind the journal (the drain sends within about 5 s): run --check again`,
      );
    }
  }
  const callers = sunk.filter((r): r is Json => isObject(r) && (CALLER_PHASES as readonly unknown[]).includes(r.phase));
  const missingRole = callers.filter((r) => !Object.hasOwn(r, 'role')).length;
  const roles = [...new Set(callers.map((r) => String(r.role)))].join(', ');
  verdict('role on caller records', callers.length > 0 && missingRole === 0, `${callers.length - missingRole} of ${callers.length} carry role (${roles === '' ? 'none' : roles})`);

  // 4. What ran: no hold twice, prod never without an approval.
  const runs = readRuns(paths.runs);
  const totals = totalsOf(runs);
  verdict('runs', totals.problems.length === 0, totals.problems.length === 0 ? 'no hold ran twice; prod ran only on approval' : totals.problems.join('; '));

  out('');
  out(`writers: ${writers.length} copy start(s) opened this journal`);
  for (const w of writers) {
    out(`  writer ${String(w.writer).padEnd(3)} generation ${shown(w.generation, 8)}  opened ${clock(Number(w.ts))}  ${shown(w.mode, 16)}  node ${shown(w.node, 16)}  mcpack ${shown(w.mcpack, 16)}`);
  }
  const duty = state.get('mcpack/duty/listener');
  out(`listener duty: ${isObject(duty) ? `epoch ${shown(duty.epoch, 8)}, writer ${shown(duty.writer, 8)}${typeof duty.socket === 'string' ? `, socket ${shown(duty.socket, 200)}` : ''}` : 'never held'}`);
  out('plans:');
  let plans = 0;
  for (const [key, value] of state) {
    if (!key.startsWith('plan/') || !isObject(value) || typeof value.id !== 'string' || !Array.isArray(value.tools)) continue;
    plans += 1;
    const used = isObject(value.used) ? value.used : {};
    const limits = isObject(value.limits) ? value.limits : {};
    const per = value.tools.map((tool) => {
      const u = isObject(used[String(tool)]) ? (used[String(tool)] as Json) : {};
      const l = isObject(limits[String(tool)]) ? (limits[String(tool)] as Json) : {};
      const measure = tool === 'send_email' ? `, ${shown(u.measure ?? 0, 8)} of ${shown(l.measure ?? '?', 8)} recipients` : '';
      return `${shown(tool, 64)} ${shown(u.calls ?? 0, 8)} of ${shown(l.calls ?? '?', 8)} call(s)${measure}`;
    });
    out(`  ${shown(value.id, 48)} (${shown(value.status, 16)}) goal ${shown(value.goal ?? '', 120)}: ${per.join('; ')}`);
  }
  if (plans === 0) out('  none');
  out('holds:');
  let holds = 0;
  for (const [key, value] of state) {
    if (!key.startsWith('hold/') || !isObject(value) || (value.kind !== 'call' && value.kind !== 'plan')) continue;
    holds += 1;
    const executions = Array.isArray(value.executions) ? value.executions.map((e) => (isObject(e) ? shown(e.outcome, 24) : '?')) : [];
    // A v: 1 hold stores holdRules; a v: 2 hold stores only a digest, so its deciding rules are read from its `held` evidence record (that record's argHash is the hold's contentHash).
    const heldRecord = evidence.find((e) => e.phase === 'held' && (e as unknown as Json).argHash === value.contentHash);
    const heldRules = (heldRecord as unknown as Json | undefined)?.rulesFired;
    const rules = Array.isArray(value.holdRules) ? value.holdRules.join(',') : Array.isArray(heldRules) && heldRules.length > 0 ? heldRules.join(',') : '-';
    out(
      `  ${shown(value.kind, 8)} hold ${shown(value.tool, 64)}: ${shown(value.status, 16)}; rules ${shown(rules, 120)}; approver role ${shown(value.approverRole, 64)}; ` +
        `created ${clock(Number(value.createdAt))}; runs ${executions.length}${executions.length === 0 ? '' : ` (${executions.join(', ')})`}`,
    );
  }
  if (holds === 0) out('  none');
  out(`runs (runs.jsonl, every copy): ${totals.lines.join('; ')}`);
  for (const run of runs) {
    out(`  ${run.at.slice(11, 23)}Z writer ${String(run.writer ?? '?').padEnd(3)} ${run.tool} (${run.trigger === 'approval' ? 'on approval' : 'as called'})${run.holdId === null ? '' : ` hold ${shown(run.holdId, 64)}`} ${shown(run.args, 200)}`);
  }
  out(`evidence (the journal's, ${evidence.length} records):`);
  for (const record of evidence) out(`  ${evidenceLine(record)}`);
  out('');
  const failed = verdicts.filter((v) => !v.ok);
  out(failed.length === 0 ? 'rc19 check: PASS' : `rc19 check: FAIL (${failed.map((v) => v.name).join(', ')})`);
  return failed.length === 0 ? 0 : 1;
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  let command: Command;
  let root: string;
  try {
    ({ command, root } = readArguments(process.argv.slice(2)));
  } catch (error: unknown) {
    say((error as Error).message);
    process.stderr.write(USAGE);
    return 2;
  }
  const paths = pathsOf(root);
  switch (command) {
    case 'help':
      process.stdout.write(USAGE);
      return 0;
    case 'serve':
      return serve(root);
    case 'status':
      return statusCommand(paths);
    case 'check':
      return check(paths);
    case 'kill-listener':
      return killListener(paths);
    case 'reset':
      return reset(paths);
    case 'print-config':
      return printConfig(root);
  }
}

process.exitCode = await main();
process.exit();
