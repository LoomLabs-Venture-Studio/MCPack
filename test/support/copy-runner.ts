/**
 * Several served copies of one deployment, each in its own child process, on
 * one journal directory (plan 19-08 Task 2; ADR-001 §7 T-L1 … T-L3, T-M1,
 * T-M3, T-M5, T-M7, T-J1, T-J3, T-D2; ADR-003 §5.2 AP-10, §5.8 RA-1, §5.10
 * RD-7).
 *
 * **Copies** ({@link CopyDeployment.start}) run the built package (`dist/`:
 * `npm run build` first), in build mode, with fixed deployment keys and a
 * manifest per configuration generation. Tools, all on a counting upstream
 * that appends `seen` then `effect` lines to `effects.jsonl`:
 * - `pay` needs a plan (quotas come from the plan the test declares);
 * - `tip` needs none, under the rolling cap `tip.cap` ({@link CopyOptions.tipCap} calls an hour);
 * - `refund` needs a plan and holds for the `finance` role from amount 100
 *   (a per-call condition, so earlier calls never make a small one held);
 *   its dead letters are the `ops` role's;
 * - `note` has no limits (the saturating load of MC-5);
 * - with {@link CopyOptions.labels} (21C): `read_customer` (`customer`; held for `finance` when `q` is `hold`),
 *   `read_mail` (`mail`), `read_file` (`file`), and `send_email`, held for `finance` once the person's session has
 *   reached `customer`; their answers are `done <tool>`;
 * - `read`, only with {@link CopyOptions.reads} (21B PR 5a): no side effects, under a plan and the rolling cap
 *   `read.cap`. A read of amount 0 answers at once; any other waits for `failReads`, which fails every one waiting
 *   in the copy at the same instant.
 * Callers: the stdio principal (role `agent`); agents named `agent…` (role `agent`) for a person; approvers and operators are
 * verified principals named by subject (`fin…` → `finance`, `op…` → `ops`,
 * through a code role mapping the manifest versions).
 *
 * Commands (JSON lines on stdin): `call`, `burst`, `declare`, `failReads`, `approve` (or, with `decision`, deny),
 * `shown` (what an approver and an operator are shown of a hold), `act`, `hold`, `request`, `holdKey`, `planKey`, `arm`, `release`, `catchUp`,
 * `runsIdle`, `scan` (the entries under a prefix) and `journal` (the journal's evidence and events in order; 21A-16b),
 * `switched` (what the copy's startup key switch did, or null; 21A-fix1), `metrics`, `journalMetrics` (the store's, internal fields
 * included), `stamps` (each flush's and each exclusive section's moments,
 * epoch ms, and 1 for an exclusive section), `now` (the clock of stamps and
 * stalls, epoch ms), `stalls`
 * (event-loop gaps over 250 ms, epoch ms, with the CPU used meanwhile), `close`;
 * `joinSession` (a person's session joins a call of `tip` now; 21C);
 * for sessions across copies (21C): `callFor` (a call by the agent `agent` acting for the person `userKey`; with
 * `die`, the copy writes its answer and `SIGKILL`s itself in the same turn), `session` (that person's session as this
 * copy reads it), `sessionBatches` (with {@link CopyOptions.labels}: the commits not yet answered that write a session
 * or expect its version), `seen` (the session the engine was shown at its last call of `tool`, with
 * {@link CopyOptions.detector}) and `records` (every evidence record);
 * for 19-12's duties: `metricsAll`, `listen`, `listener`, `whenActive`
 * (20-11b: answers once the listener's `whenActive()` resolves), `unlisten`,
 * `callOp` (an operation ID), `reads` (the authority reads), `decideTimed`,
 * `floodStart` (with `from`, every call's `amount` is its own, counted up from
 * there, and `floodStop` also answers each call's amount and answer), `floodCount`
 * (the flood's calls not refused, so far), `floodStop`; for T-M7, `holdFsync` (the copy's next fsync of
 * the journal file waits, inside a flush and holding the write lock; answers
 * once it does) and `releaseFsync`; `failFsync` (once what the copy has queued is on disk, its fsyncs `of` the journal file, `'journal'`,
 * or of its folder, `'folder'`, fail with EIO); and for the clock tests (19-14): `setClock` (the
 * copy's system clock: an offset from the real one, or pinned at a time),
 * `clock` (the gate's time and `metrics().clock`) and `plan` (a plan record's
 * version, status and expiry); and for 22-15: `compact`'s `killAt` (`SIGKILL` just before the copy's n-th change to
 * the disk once the snapshot is drafted) and `checkpoints` (the kept file waits for the checkpoint store too, as the
 * duty's does, so a copy can start after it), and `destroy` (the handle's, answering how long it took); `torn` with `killAt` dies in
 * the middle of a write, not before it, as {@link CopyTweak.dieAt} does during a start; and `windows` (usage windows of `n` other
 * people under the active content key, as calls of theirs would leave them); and for the process's end: `stick` (before the
 * copy's next write to the journal, which it makes holding the write lock, every thread of Node's pool opens one of
 * {@link makeStuckFiles}'s, which doesn't end: that write waits behind them, and the file `sticking` is there) and `end` (the program ends: `handler`, as docs/journal.md's example, `exit` with `code`, or `throw`). A copy's system clock is injected
 * ({@link StartOptions.wallOffsetMs}); the real one is never changed. Kill
 * points (`arm`): `before-effect`
 * (`SIGKILL` from inside the tool), `hang` (never answers), `late` (answers
 * once `release` is sent). {@link CopyProcess.signal} sends `SIGKILL`,
 * `SIGSTOP` or `SIGCONT` from outside; {@link stopOutsideWriteLock} stops a
 * copy at a moment it can't hold the journal's write lock (21A-fix6).
 *
 * **Lock helpers** ({@link startLockHelper}) are bare processes for the lock
 * tests: they take and hold journal locks, run T-L1's write trials through
 * the file store, and act as the dead or rogue writer (a torn tail, a forged
 * line, a batch under another copy's writer number).
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 19)
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HEALTHY_IO_SOURCE } from './enforce.js';
import { MEMORY_KEYS_SOURCE } from './memory-keys.js';
import { completeLines } from './complete-lines.js';

/** The repository's built package. */
export const DIST = fileURLToPath(new URL('../../dist/', import.meta.url));

/** The repository root (its `dist/` and `node_modules/`). */
export const REPO = fileURLToPath(new URL('../../', import.meta.url));

/** One line of the counting upstream's log. */
export interface UpstreamLine {
  readonly kind: 'seen' | 'effect';
  readonly pid: number;
  readonly tool: string;
  readonly holdId: string | null;
  readonly executionId: string | null;
  readonly amount: number | null;
}

/** A tool call's answer, as the child reports it. */
export interface CallAnswer {
  readonly isError: boolean;
  readonly text: string;
}

/** @since v2.0 (Phase 19) */
export interface CopyOptions {
  /** `tip`'s rolling cap: calls an hour across every copy. Default 7. */
  readonly tipCap?: number;
  /** `refund`'s handler timeout (a run past it is uncertain). Default 3,000 ms. */
  readonly handlerTimeoutMs?: number;
  /** `journal.durableWaitTimeoutMs`. Default 2,000 ms. */
  readonly durableWaitTimeoutMs?: number;
  /** The hold sweep's interval. Default 200 ms. */
  readonly holdSweepMs?: number;
  /** `journal.fsyncProbe`. Default `'off'`. */
  readonly fsyncProbe?: 'startup' | 'off';
  /** 19-15's compaction duty timer (`journalIo.compactionTimers`); off, a copy compacts only on `compact`. Default on. */
  readonly compactionTimers?: boolean;
  /** The manifest's deployment ID (19-12: the per-deployment socket). Default `copies`. */
  readonly deploymentId?: string;
  /** 21A-23: the manifest's `evidence.profile`. Default `'facts'`. */
  readonly evidenceProfile?: 'facts' | 'raw';
  /**
   * `config.holdEvents` (19-12): in-process subscribers in tenant `local`,
   * each appending its deliveries to `events-<name>.jsonl` under the root,
   * and optionally a webhook (scope `finance`) to `webhookUrl`.
   */
  readonly events?: { readonly subscribers: readonly { readonly name: string; readonly roles: readonly string[] }[]; readonly webhookUrl?: string };
  /**
   * A separate approver (role `finance`) whose token the deployment writes to a file (19-12; 21A-11: before B-21A-4,
   * the developer approver's). The copies verify only that token, at the approver API's own audience.
   */
  readonly approverToken?: boolean;
  /** A drained copy exits this much later, so its last answers reach the test (19-12). Default 0. */
  readonly exitDelayMs?: number;
  /** The rulebook's admission limits (19-12: FL-3 makes more holds a minute than the default allows). */
  readonly admission?: { readonly openPlans: number; readonly pendingHolds: number; readonly perMinute: number; readonly burst: number; readonly deploymentWide: number };
  /**
   * 22-23: `tip` and `refund` answer after this long when their amount ends in 0 or 5, and never when it is a multiple
   * of 1,000. Default: both at once.
   */
  readonly slowMs?: number;
  /** Adds the tool `read` (module comment). Default off, so no other suite's manifest changes. */
  readonly reads?: boolean;
  /** 21C: adds the labelled tools (module comment). Default off, so no other suite's manifest changes. */
  readonly labels?: boolean;
  /**
   * 21C: an engine that allows every call and has a response hook. It scores `read_customer`'s answers
   * `injection: 0.9`, and another labelled tool's answer 1 under the name its `score` argument gives. Default off.
   */
  readonly detector?: boolean;
  /** How long a copy needing a key switch waits for the other copies to stop (`journalIo.switchWaitMs`; 21A-fix1). Default the gate's, 10 s. */
  readonly switchWaitMs?: number;
}

/**
 * How one copy's configuration differs from the deployment's default (21A-03: copies of one generation must agree on
 * these, contracts draft §1.7). Every member is optional and changes nothing when absent.
 *
 * @since v2.0 (Phase 21)
 */
export interface CopyTweak {
  /** Proxy-style route: the upstream is `up`, started with this environment (name to value, `PATH` first). Its tools are `up.<name>`; `call` and `declare` take the name alone. */
  readonly forwardedEnv?: Readonly<Record<string, string>>;
  /** With `forwardedEnv`, a second upstream (21D): `mail`, started with this environment, has the tool `pay`. */
  readonly mailEnv?: Readonly<Record<string, string>>;
  /**
   * `config.evidence.sink`. `plain`: the reference `fileEvidenceSink` over `dir` (under the root; default the
   * journal's own `evidence` folder, declared). Otherwise a sink of its own over the same kind of files, with this
   * `name` and `destination` and a store with this `location` and `destination`.
   */
  readonly sink?: {
    readonly plain?: boolean;
    readonly dir?: string;
    readonly name?: string;
    readonly destination?: string;
    readonly store?: { readonly location?: 'local' | 'remote'; readonly destination?: string };
  };
  /** `evidenceIo`: the buffer limit and the free-space reserve, in bytes. */
  readonly evidenceIo?: { readonly bufferLimitBytes?: number; readonly reserveFreeBytes?: number };
  /** `journal.durableWaitTimeoutMs`, over the deployment's. */
  readonly durableWaitTimeoutMs?: number;
  /**
   * 21A-09a: `'watch'` runs the copy without `config.enforce` (and without the seam); default it enforces, through the
   * seam. `'enforce'` says so for a copy with another `dist`, which watches otherwise (22-23).
   */
  readonly mode?: 'watch' | 'enforce';
  /** 22-23, for a build that takes the journal over (`newer-build.ts`): how long it waits, and the step at which it kills itself. */
  readonly takeOver?: { readonly deadlineMs?: number; readonly dieAt?: TakeOverStep };
  /**
   * 21A-fix1: the content key. `'c2'`: c2 active, c1 retired (a content-key switch over a c1 journal); `'c3'`: c3 active, c2
   * and c1 retired; default c1. Keys are in the fingerprint, so a c2 copy over a c1 copy's journal needs a higher generation.
   */
  readonly contentKey?: 'c2' | 'c3';
  /** `SIGKILL` at the start's n-th change to the disk: before it, or in the middle of a write. */
  readonly dieAt?: number;
  /** 21C: the principal keys, the active one first, then the retired ones; default `['p1']`. */
  readonly principalKeys?: readonly ('p1' | 'p2')[];
  /**
   * 21B PR 4a: the startup pass that ends another upstream's items, stopped part-way. `killAt`: `SIGKILL` as its n-th
   * batch is about to be written. `holdAfter`: after its n-th batch (its lock released) the copy writes the file
   * `paused` under the root and does nothing until the file `go` is there; what drains it once a newer generation
   * started then takes 2 s to close its journal, so only the pass's own checks can stop the pass before that.
   * `stickAt`: what the command `stick` does, as its n-th batch is about to be written.
   */
  readonly pass?: { readonly killAt?: number; readonly holdAfter?: number; readonly stickAt?: number };
}

/** The steps of a take-over, in order: `half` is in the middle of the first batch of the new format (`newer-build.ts`). @since v2.0 (Phase 22) */
export const TAKE_OVER_STEPS = ['handover', 'presence', 'half', 'written', 'shared'] as const;
export type TakeOverStep = (typeof TAKE_OVER_STEPS)[number];

/** @since v2.0 (Phase 19) */
export interface StartOptions {
  /** Another configuration of this copy in the members the fingerprint covers (21A-03). */
  readonly tweak?: CopyTweak;
  /** The manifest's configuration generation. Default 1. */
  readonly generation?: number;
  /** Another configuration under the same generation (the role mapping's version differs): `'b'`. Default `'a'`. */
  readonly variant?: 'a' | 'b';
  /** Extra environment for the child (`LD_PRELOAD` for the fsync shim). */
  readonly env?: Readonly<Record<string, string>>;
  /** Another way to start Node with these arguments (a container); default this Node, with {@link env}. */
  readonly launch?: (args: readonly string[]) => ChildProcessWithoutNullStreams;
  /** The copy's system clock, as an offset from the real one in ms (19-14; `setClock` moves it). Default 0. */
  readonly wallOffsetMs?: number;
  /**
   * The built package this copy runs, as a `file:` URL ending in `/` (default: this checkout's `dist/`). 21A-02: a
   * build of Phase 20's `main` (`priorBuildDist`) runs a pre-21A copy on the same journal. The child code is this
   * file's, so it gets the same configuration (no `config.enforce` and no seam: they didn't exist before 21A-09a).
   */
  readonly dist?: string;
}

/** A deployment's directory and settings, shared by every copy started on it. */
export interface CopyDeployment {
  readonly root: string;
  readonly journalDir: string;
  readonly journalPath: string;
  readonly effectsFile: string;
  /** The webhook key, base64url (19-12: the receiver verifies deliveries). */
  readonly webhookKey: string;
  /** The separate approver's token file, with `approverToken`. */
  readonly tokenFile: string | undefined;
  /** Every line the counting upstream logged, across copies. */
  upstream(): UpstreamLine[];
  /** `effect` lines of `tool`. */
  effects(tool: string): UpstreamLine[];
  start(options?: StartOptions): Promise<CopyProcess>;
  /** `n` copies started at once. */
  startMany(n: number, options?: StartOptions): Promise<CopyProcess[]>;
}

const COPY_CHILD = String.raw`
import { appendFileSync, existsSync, open as openFile, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const generation = Number(process.argv[3]);
const variant = process.argv[4];
const tweak = JSON.parse(process.argv[7] ?? '{}');
const serverOf = (tool) => (tweak.forwardedEnv === undefined ? 'local' : tweak.mailEnv !== undefined && tool === 'pay' ? 'mail' : 'up');
const full = (name) => (tweak.forwardedEnv === undefined || !tools.some((tool) => tool.name === name) ? name : serverOf(name) + '.' + name);
const named = (of) => Object.fromEntries(Object.entries(of).map(([name, value]) => [full(name), value]));
// 21A-09a: the mode is a configuration choice. A copy enforces (config.enforce, through the internal seam, the way it
// reaches journalIo) unless its tweak says 'watch'; a prior build's copy (argument 6) keeps the old-shape configuration,
// which has no config.enforce and no seam.
const enforceOn = tweak.mode === 'enforce' || (!process.argv[6] && tweak.mode !== 'watch');
globalThis.mcpackTakeOver = tweak.takeOver;
const load = (path) => import(new URL(path, process.argv[6] || cfg.dist).href);
// The statements this copy's own build knows, older or newer: it refuses any other.
const { DECLARATION_NAMES: statements = [] } = enforceOn ? await load('enforce/config.js') : {};
const enforceConfig = {
  launcher: { wrapper: '/opt/mcpack-test/launch', cwd: '/opt/mcpack-test', command: ['/usr/bin/node', '/opt/mcpack-test/server.js'], env: { PATH: '/usr/bin:/bin', HOME: '/var/lib/mcpack-test' } },
  declaration: { noAgentRunsAsGateUser: true, agentCannotBecomeGateUser: true, startedOnlyThroughLauncher: true, toolsCannotActAsGateUser: true, approvalsFromElsewhere: true,
    ...(statements.includes('noSecretReadableFromDisk') ? { noSecretReadableFromDisk: true } : {}) },
};
// The copy's system clock (19-14): the real one plus an offset, or pinned at a time; never a real clock change.
let wallOffset = Number(process.argv[5] ?? '0');
let wallAt = null;
const wall = () => wallAt ?? Date.now() + wallOffset;
const { assemble, servingSurface, startAssembled } = await load('serve.js');
const { createBuildBackend } = await load('backend.js');
const { loadManifest, manifestToolEntry } = await load('manifest/manifest.js');
const { holdKeyOf, requestKeyOf } = await load('holds/hold-store.js');
const { planKeyOf } = await load('plans/plan-store.js');
const { nodeRawFs } = await load('journal/fileops.js');
const { fileEvidenceSink } = await load('evidence/file-sink.js');

// T-M7: 'holdFsync' holds this copy's next fsync of the journal file, which it makes only inside a flush while it
// holds the write lock, and answers once that fsync waits; 'releaseFsync' lets it go on. The journal directory and
// every other file are never held.
const journalFile = '/' + cfg.journalDir.split('/').pop() + '/journal';
const journalFds = new Set();
// 'failFsync': from then on this copy's fsyncs of the journal file, or of its folder, fail.
const journalFolder = journalFile.slice(0, -'/journal'.length);
const folderFds = new Set();
let fsyncFails = null;
let fsyncHold = null;
let heldFsync = null;
// 21B PR 4a: the startup pass's batches written so far, told by the rule their records name (tweak.pass).
let passBatches = 0;
let passHeld = false;
// 'stick', tweak.pass.stickAt: real file operations that don't end, one for each thread of Node's pool (4).
let stickNext = false;
const stick = () => {
  stickNext = false;
  writeFileSync(cfg.root + '/sticking', '');
  for (let i = 0; i < 4; i += 1) openFile(cfg.root + '/stuck-' + i, 'r', () => {});
};
// 22-15 ('compact' with killAt): the changes to the disk made since the snapshot was drafted, and the one to die before.
let changes = [];
let killAt = tweak.dieAt ?? null;
let torn = tweak.dieAt !== undefined;
const changing = (fs) => Object.fromEntries(['write', 'fsync', 'link', 'rename', 'unlink'].map((name) => [name, async (...args) => {
  changes.push(name);
  if (changes.length !== killAt) return fs[name](...args);
  if (torn && name === 'write') await fs.write(args[0], args[1], args[2], args[3] >> 1, args[4]);
  process.kill(process.pid, 'SIGKILL');
  return new Promise(() => {});
}]));
const seamed = {
  ...nodeRawFs,
  write: (fd, buffer, offset, length, position) => {
    if (tweak.takeOver?.dieAt === 'half' && journalFds.has(fd)) return nodeRawFs.write(fd, buffer, offset, length >> 1, position).then(() => process.kill(process.pid, 'SIGKILL'));
    if (tweak.pass !== undefined && journalFds.has(fd) && Buffer.from(buffer).includes('.upstream_changed')) {
      passBatches += 1;
      if (passBatches === tweak.pass.killAt) process.kill(process.pid, 'SIGKILL');
      if (passBatches === tweak.pass.stickAt) stick();
    }
    if (stickNext && journalFds.has(fd)) stick();
    return nodeRawFs.write(fd, buffer, offset, length, position);
  },
  open: async (path, flags, mode) => {
    const fd = await nodeRawFs.open(path, flags, mode);
    if (path.endsWith(journalFile)) journalFds.add(fd);
    if (path.endsWith(journalFolder)) folderFds.add(fd);
    return fd;
  },
  close: async (fd) => {
    journalFds.delete(fd);
    folderFds.delete(fd);
    return nodeRawFs.close(fd);
  },
  fsync: async (fd) => {
    if (fsyncFails !== null && (fsyncFails === 'folder' ? folderFds : journalFds).has(fd)) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
    const hold = fsyncHold;
    if (hold !== null && journalFds.has(fd)) {
      fsyncHold = null;
      hold.reached();
      await hold.gate;
    }
    return nodeRawFs.fsync(fd);
  },
};
const raw = Object.freeze({ ...seamed, ...changing(seamed) });

let arm = null;
let release = null;
const waitingReads = [];
const effect = (line) => appendFileSync(cfg.effectsFile, JSON.stringify({ pid: process.pid, ...line }) + '\n');
const handler = (tool) => async (args, ctx) => {
  const line = { tool, holdId: ctx.holdId ?? null, executionId: ctx.executionId ?? null, amount: typeof args.amount === 'number' ? args.amount : null };
  effect({ kind: 'seen', ...line });
  const point = arm;
  if (point === 'before-effect') process.kill(process.pid, 'SIGKILL');
  if (point === 'hang') return new Promise(() => {});
  if (point === 'late') {
    arm = null;
    await new Promise((resolve) => (release = resolve));
  }
  if (cfg.slowMs > 0 && args.amount % 1000 === 0) return new Promise(() => {});
  if (cfg.slowMs > 0 && args.amount % 5 === 0) await new Promise((resolve) => setTimeout(resolve, cfg.slowMs));
  effect({ kind: 'effect', ...line });
  return 'done ' + tool;
};
const amount = { type: 'integer', minimum: 0 };
const tools = [
  { name: 'pay', description: 'Pay a note', inputSchema: { type: 'object', properties: { amount }, required: ['amount'] }, handler: handler('pay') },
  { name: 'tip', description: 'Tip', inputSchema: { type: 'object', properties: { amount }, required: ['amount'] }, handler: handler('tip') },
  { name: 'refund', description: 'Refund', inputSchema: { type: 'object', properties: { amount }, required: ['amount'] }, handler: handler('refund') },
  { name: 'note', description: 'Note', inputSchema: { type: 'object' }, handler: async () => 'noted' },
  ...(cfg.reads !== true ? [] : [{ name: 'read', description: 'Read a page', inputSchema: { type: 'object', properties: { amount }, required: ['amount'] }, handler: async (args) => {
    if (args.amount === 0) return 'read';
    effect({ kind: 'seen', tool: 'read', holdId: null, executionId: null, amount: args.amount });
    return new Promise((_, fail) => waitingReads.push(fail));
  } }]),
];
const readCaps = cfg.reads !== true ? {} : { read: { calls: 1000000, measure: 1000000000 } };
const labelled = (name, label) => ({
  name, description: name, inputSchema: { type: 'object', properties: { q: { type: 'string', maxLength: 64 }, score: { type: 'string', maxLength: 64 } } }, handler: handler(name),
});
if (cfg.labels === true) tools.push(labelled('read_customer'), labelled('read_mail'), labelled('read_file'), labelled('send_email'));
const labelledRead = (dataClass, more = {}) => ({ needsPlan: false, effect: 'read', sideEffects: 'none', dataClasses: [dataClass], ...more });
const labelledRules = cfg.labels !== true ? {} : {
  read_customer: labelledRead('customer', { hold: { when: [{ id: 'asked', arg: '/q', op: 'eq', value: 'hold' }], approverRole: 'finance' } }),
  read_mail: labelledRead('mail'),
  read_file: labelledRead('file'),
  send_email: { needsPlan: false, effect: 'send', sideEffects: 'once', hold: { when: [{ id: 'after-customer', session: 'reached', dataClass: 'customer' }], approverRole: 'finance' } },
};
const seenSessions = {};
const detector = cfg.detector !== true ? undefined : {
  name: 'copies-detector', version: '1',
  evaluateCall: (ctx) => {
    seenSessions[ctx.tool.name] = ctx.session ?? null;
    return { outcome: 'allow', rulesFired: [], scores: {} };
  },
  evaluateResponse: (ctx) => ({
    scores: ctx.tool.name === 'read_customer' ? { injection: 0.9 } : ctx.args.score === undefined ? {} : { [ctx.args.score]: 1 },
    rulesFired: [],
  }),
};
const rulebook = {
  version: 1,
  ...(cfg.admission === undefined ? {} : { admission: cfg.admission }),
  planApproverRole: 'finance',
  planCaps: { '*': { tools: named({ pay: { calls: 100000, measure: 1000000000 }, refund: { calls: 100000, measure: 1000000000 }, ...readCaps }), maxExpiresInSeconds: 86400 } },
  rollingCaps: [{ id: 'tip.cap', tools: [full('tip')], windowSeconds: 3600, calls: cfg.tipCap }, ...(cfg.reads !== true ? [] : [{ id: 'read.cap', tools: [full('read')], windowSeconds: 3600, calls: 1000000 }])],
  tools: named({
    pay: { needsPlan: true, measure: { arg: '/amount', unit: 'cents' }, sideEffects: 'once', handlerTimeoutMs: cfg.handlerTimeoutMs },
    tip: { needsPlan: false, sideEffects: 'once', handlerTimeoutMs: cfg.handlerTimeoutMs },
    refund: {
      needsPlan: true, effect: 'refund', measure: { arg: '/amount', unit: 'cents' },
      hold: { when: [{ id: 'refund.large', arg: '/amount', op: 'gt', value: 99 }], approverRole: 'finance' }, sideEffects: 'once', deadLetter: { role: 'ops' },
      handlerTimeoutMs: cfg.handlerTimeoutMs,
    },
    note: { needsPlan: false },
    ...labelledRules,
    ...(cfg.reads !== true ? {} : { read: { needsPlan: true, measure: { arg: '/amount', unit: 'pages' }, sideEffects: 'none', handlerTimeoutMs: 60000 } }),
  }),
};
const manifestFile = cfg.root + '/manifest-' + generation + '-' + variant + '.json';
const temp = manifestFile + '.' + process.pid;
writeFileSync(temp, JSON.stringify({
  mcpackManifest: 1, deployment: { id: cfg.deploymentId, generation }, evidence: { profile: cfg.evidenceProfile },
  hooks: { roleMapping: variant === 'a' ? '1' : '2', ...(detector === undefined ? {} : { riskEngine: '1' }) }, rulebook,
  tools: tools.map((tool) => manifestToolEntry(tool, serverOf(tool.name))),
}), { mode: 0o600 });
renameSync(temp, manifestFile);
const keyOf = (id) => ({ active: { id, key: Buffer.from(cfg.keys[id], 'base64url') } });
// 21A-fix1: c2 with c1 retired, for a content-key switch.
const [activePrincipal, ...retiredPrincipal] = (tweak.principalKeys ?? ['p1']).map((id) => keyOf(id).active);
const principalKeys = { active: activePrincipal, ...(retiredPrincipal.length > 0 ? { retired: retiredPrincipal } : {}) };
const contentKeys = tweak.contentKey === undefined ? keyOf('c1')
  : { active: keyOf(tweak.contentKey).active, retired: (tweak.contentKey === 'c3' ? ['c2', 'c1'] : ['c1']).map((id) => keyOf(id).active) };
const principal = (subject) => Object.freeze({ kind: 'verified', issuer: 'copies', subject, tenant: 'local', delegation: Object.freeze([]), scopes: Object.freeze([]), quotaKey: 'copies|' + subject, userKey: 'copies|' + subject });
// Each flush's moments (ready to wait, lock taken, lock released) as epoch ms: comparable across copies (MC-5).
const stamps = [];
const origin = performance.timeOrigin;
// Event-loop stalls (MC-5's report): a 50 ms heartbeat keeps each gap over 250 ms as [start, end, cpu] in epoch ms,
// cpu being the CPU time this process used meanwhile: near the gap, it was busy with its own work; near 0, it
// wasn't scheduled.
const stalls = [];
let beatAt = performance.now();
let beatCpu = process.cpuUsage();
setInterval(() => {
  const at = performance.now();
  const used = process.cpuUsage(beatCpu);
  if (at - beatAt > 250) {
    stalls.push([origin + beatAt, origin + at, (used.user + used.system) / 1000]);
    if (stalls.length > 1000) stalls.shift();
  }
  beatAt = at;
  beatCpu = process.cpuUsage();
}, 50).unref();
// A fourth element marks an exclusive section (compaction's hold), not a flush: 1, else 0.
const flushStamps = (w, a, r, kind) => {
  stamps.push([origin + w, origin + a, origin + r, kind === 'exclusive' ? 1 : 0]);
  if (stamps.length > 200000) stamps.shift();
  // tweak.pass.holdAfter: this thread stops; the lock worker's doesn't, so the write lock is let go.
  if (!passHeld && passBatches > 0 && passBatches === tweak.pass?.holdAfter) {
    passHeld = true;
    writeFileSync(cfg.root + '/paused', '');
    while (!existsSync(cfg.root + '/go')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
};
// 19-12: hold-event subscribers that log what they receive, one file per subscriber.
const subscriberOf = ({ name, roles }) => ({
  name,
  scope: { tenant: 'local', roles },
  deliver: async ({ events, missed }) => {
    appendFileSync(cfg.root + '/events-' + name + '.jsonl', JSON.stringify({ pid: process.pid, missed, events: events.map((e) => ({ eventId: e.eventId, seq: e.seq, holdId: e.holdId, type: e.type })) }) + '\n');
    return { ackedThroughSeq: events.length === 0 ? 0 : events[events.length - 1].seq };
  },
});
const holdEvents = cfg.events === undefined ? undefined : {
  subscribers: cfg.events.subscribers.map(subscriberOf),
  ...(cfg.events.webhookUrl === undefined ? {} : { webhooks: [{ name: 'hook', url: cfg.events.webhookUrl, scope: { tenant: 'local', roles: ['finance'] } }] }),
};
// B-21A-4 (21A-11): enforce mode has no developer approver. With a token file, a separate approver presents that token
// at the approver API: a verifier that knows only it gives the verified subject 'fin-approver' (role finance through
// the role mapping), in tenant 'local' like the stdio caller, who stays defaultRole's shorthand principal.
const approverToken = cfg.tokenFile === undefined ? undefined : readFileSync(cfg.tokenFile, 'utf8').trim();
const approverIssuer = 'https://approver-issuer.test';
const approverAudience = 'https://approver.test/v0';
const identity = approverToken === undefined ? undefined : {
  issuers: [{ issuer: approverIssuer, namespace: 'local', tenant: 'single', person: { claim: 'oid' } }],
  resources: { approver: approverAudience },
  verifier: {
    verifyAccessToken: async (token) => {
      if (token !== approverToken) throw new Error('not the approver token');
      return {
        token, clientId: 'fin-approver-app', scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600, resource: new URL(approverAudience),
        extra: { iss: approverIssuer, aud: approverAudience, sub: 'fin-approver', claims: { oid: 'fin-approver' } },
      };
    },
  },
  static: { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: JSON.stringify(['static', 'stdio']), role: 'agent' },
};
// 21A-03: a sink of this copy's own (name, destination, store), or the reference file sink declared.
let evidenceConfig;
if (tweak.sink !== undefined) {
  const s = tweak.sink;
  const file = fileEvidenceSink({ dir: s.dir === undefined ? cfg.journalDir + '/evidence' : cfg.root + '/' + s.dir });
  evidenceConfig = s.plain === true ? { sink: file } : {
    sink: {
      name: s.name ?? 'file', destination: s.destination ?? file.destination,
      write: (batch, signal) => file.write(batch, signal), close: () => file.close(),
      checkpoints: {
        location: s.store?.location ?? 'local', destination: s.store?.destination ?? file.checkpoints.destination,
        latest: (signal) => file.checkpoints.latest(signal), append: (cp, signal) => file.checkpoints.append(cp, signal),
      },
    },
  };
}
let started;
try {
  const assembled = assemble(
    {
      roles: { agent: { tools: '*' }, finance: { tools: '*' }, ops: { tools: '*' } },
      ...(identity === undefined ? { defaultRole: 'agent' } : { identity }),
      roleMapping: (p) => (p.subject.startsWith('fin') ? 'finance' : p.subject.startsWith('op') ? 'ops' : p.subject.startsWith('agent') ? 'agent' : undefined),
      ...(detector === undefined ? {} : { riskEngine: detector }),
      // An enforcing copy gives its keys through a provider of the tests' own; the others keep the fields.
      keys: (enforceOn ? ${MEMORY_KEYS_SOURCE} : (fields) => fields)({ request: keyOf('r1'), requestState: keyOf('s1'), content: contentKeys, webhook: keyOf('w1'), principal: principalKeys }),
      manifest: { file: manifestFile, hash: loadManifest(manifestFile).hash },
      journal: { dir: cfg.journalDir, fsyncProbe: cfg.fsyncProbe, durableWaitTimeoutMs: tweak.durableWaitTimeoutMs ?? cfg.durableWaitTimeoutMs },
      ...(evidenceConfig === undefined ? {} : { evidence: evidenceConfig }),
      ...(holdEvents === undefined ? {} : { holdEvents }),
      ...(enforceOn ? { enforce: enforceConfig } : {}),
    },
    {
      ...createBuildBackend(tools.map((tool) => ({ ...tool, name: full(tool.name) }))), serverInfo: { name: 'copies', version: '1.0.0' }, holdSweepMs: cfg.holdSweepMs,
      // Every copy, watch or enforce, gets the healthy answers for all nine built checks, so none reads this machine's
      // accounts, processes, policy files or paths (a watch copy runs the checks too, and its report must not depend on
      // the machine). Only an enforce copy has the stubs that no plan has built pass.
      enforceIo: ${HEALTHY_IO_SOURCE},
      ...(tweak.forwardedEnv === undefined ? {} : {
        upstream: [['up', tweak.forwardedEnv], ...(tweak.mailEnv === undefined ? [] : [['mail', tweak.mailEnv]])].map(([id, forwardedEnv]) => ({
          id, command: process.execPath, args: ['server.js'], env: Object.keys(forwardedEnv).filter((name) => name !== 'PATH'), forwardedEnv, listed: tools.filter((tool) => serverOf(tool.name) === id),
        })),
      }),
      ...(tweak.evidenceIo === undefined ? {} : { evidenceIo: tweak.evidenceIo }),
      journalIo: {
        allowTmpfsForTests: true, flushStamps, wall, raw, compactionTimers: cfg.compactionTimers, exit: (code) => setTimeout(() => process.exit(code), cfg.exitDelayMs),
        ...(cfg.switchWaitMs === undefined ? {} : { switchWaitMs: cfg.switchWaitMs }),
      },
    },
  );
  const { handle } = assembled;
  const slowly = (o) => new Promise((resolve) => setTimeout(resolve, 2000)).then(() => handle.destroy(o));
  started = await startAssembled(tweak.pass?.holdAfter === undefined ? assembled : { ...assembled, handle: { ...handle, destroy: slowly } });
} catch (error) {
  process.stderr.write(String(error?.message ?? error) + '\n');
  process.exit(1);
}
const caller = started.stdioPrincipal;
const store = started.journal.store();
// 21C: how many commits that write a session or expect its version haven't been answered yet (a test's signal that a copy has read
// and queued).
let sessionBatches = 0;
if (cfg.labels === true) {
  const commit = store.commit;
  Object.assign(store, {
    commit: async (batch, opts) => {
      const counted = [...Object.keys(batch.expect ?? {}), ...Object.keys(batch.put ?? {})].some((key) => key.startsWith('session/'));
      if (counted) sessionBatches += 1;
      try {
        return await commit(batch, opts);
      } finally {
        if (counted) sessionBatches -= 1;
      }
    },
  });
}
const content = started.keys.content;
const signal = new AbortController().signal;
const text = (result) => (result.content ?? []).map((c) => c.text ?? '').join('');
const call = async (tool, args) => {
  const result = await started.gate.callTool(caller, full(tool), args, signal);
  return { isError: result.isError === true, text: text(result) };
};
const holdRecord = async (holdId) => (await store.get(holdKeyOf(content, holdId), { fresh: true }))?.value;
const surface = servingSurface(started);
let listener;
const settled = async (run) => {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
};
const listenerState = () => (listener === undefined ? null : { active: listener.active, address: listener.address });
let flood = null;
const ops = {
  holdFsync: async () => {
    let reached;
    const waiting = new Promise((resolve) => (reached = resolve));
    const gate = new Promise((resolve) => (heldFsync = resolve));
    fsyncHold = { reached, gate };
    await waiting;
    return true;
  },
  releaseFsync: async () => {
    const open = heldFsync;
    heldFsync = null;
    fsyncHold = null;
    open?.();
    return open !== null;
  },
  failFsync: async ({ of }) => { await store.flush(); fsyncFails = of; },
  arm: async ({ point }) => { arm = point ?? null; },
  failReads: async () => { const all = waitingReads.splice(0); for (const fail of all) fail(new Error('store down')); return all.length; },
  release: async () => { const r = release; release = null; r?.(); return r !== null; },
  call: ({ tool, args }) => call(tool, args),
  burst: ({ tool, args, n }) => Promise.all(Array.from({ length: n }, () => call(tool, args))),
  declare: async ({ tool, calls, seconds, also }) => JSON.parse((await call('declare_intent', {
    goal: 'copies', tools: [tool, ...(also ?? [])].map(full), limits: { [full(tool)]: { max_calls: calls, max_measure: 1000000 } }, expires_in_seconds: seconds ?? 3600,
  })).text),
  approve: async ({ holdId, as, decision = 'approve' }) => {
    const who = principal(as);
    let view;
    try {
      view = await started.handle.approvals.get(who, holdId);
    } catch (error) {
      // 19-12: a draining copy refuses reads (T-M10); its decision is still asked for, and refused (journal_unavailable).
      if (!String(error?.message ?? error).includes('draining')) throw error;
      view = { statementDigest: 'sha384:' + '0'.repeat(96) };
    }
    if (view === undefined) return { ok: false, reason: 'not_visible' };
    return started.handle.approvals.decide(who, holdId, { decision, statementDigest: view.statementDigest });
  },
  // What an approver, and an operator, are shown of a hold: its view's status, the lists it is in, and its dead letter's status.
  shown: async ({ holdId, as = 'fin1', operator = 'op1' }) => {
    const { approvals } = started.handle;
    return {
      view: (await approvals.get(principal(as), holdId))?.status ?? null,
      pending: (await approvals.list(principal(as), { status: 'pending' })).holds.some((h) => h.holdId === holdId),
      dead: (await approvals.deadLetter(principal(operator), holdId))?.status ?? null,
      deadListed: (await approvals.deadLetters(principal(operator))).items.some((h) => h.holdId === holdId),
    };
  },
  act: async ({ holdId, as, action, executionId }) => {
    const record = await holdRecord(holdId);
    return started.handle.approvals.act(principal(as), holdId, { action, executionId: executionId ?? record.executions.at(-1).id, statementDigest: record.statementDigest });
  },
  hold: async ({ holdId }) => {
    const record = await holdRecord(holdId);
    return record === undefined ? null : { status: record.status, executions: record.executions.map((e) => ({ id: e.id, outcome: e.outcome })) };
  },
  request: async ({ holdId }) => (await store.get(requestKeyOf(holdKeyOf(content, holdId)), { fresh: true })) !== undefined,
  // 21A-16b: every entry under a prefix (a hold, a plan), and the journal's evidence and events in order.
  scan: async ({ prefix }) => {
    const out = [];
    for await (const [key, entry] of store.scan(prefix, { fresh: true })) out.push([key, entry.value]);
    return out;
  },
  journal: async () => {
    await store.catchUp();
    return (await store.readAfter(0, { limit: 1000000 })).map((r) =>
      r.kind === 'evidence'
        ? { kind: 'evidence', seq: r.record.seq, phase: r.record.phase, rulesFired: r.record.rulesFired ?? [], holdId: r.record.holdId ?? null, planId: r.record.planId ?? null, decisionId: r.record.decisionId }
        : r.kind === 'event'
          ? { kind: 'event', seq: r.seq, type: r.event.type, holdId: r.event.holdId }
          : { kind: r.kind, seq: r.seq },
    );
  },
  holdKey: async ({ holdId }) => holdKeyOf(content, holdId),
  windows: async ({ n, from = 0 }) => {
    const value = { v: 1, buckets: [[started.gate.now(), 1, 5]], windowSeconds: 86400 };
    const name = (i) => 'usage/hmac-sha384:' + content.active.id + ':' + (from + i).toString(16).padStart(96, '0');
    for (let i = 0; i < n; i += 4000) {
      const put = Object.fromEntries(Array.from({ length: Math.min(4000, n - i) }, (_, j) => [name(i + j), value]));
      const done = await store.commit({ put });
      if (!done.ok) throw new Error('windows: ' + done.conflict);
    }
    return n;
  },
  joinSession: async ({ person }) => {
    const { joinSession, readSession, sessionNames } = await load('session/store.js');
    const read = await readSession(store, sessionNames(started.keys.principal, person), started.gate);
    return store.commit({ expect: read.versions, put: joinSession(read, { tool: 'tip', classes: [] }).put });
  },
  planKey: async ({ handle }) => planKeyOf(content, handle),
  callFor: async ({ agent, userKey, tool, args }) => {
    const result = await started.gate.callTool(Object.freeze({ ...principal(agent), userKey }), tool, args, signal);
    return { isError: result.isError === true, text: text(result) };
  },
  session: async ({ userKey }) => {
    const { readSession, sessionNames } = await load('session/store.js');
    return (await readSession(store, sessionNames(started.keys.principal, userKey), started.gate)).record ?? null;
  },
  sessionBatches: async () => sessionBatches,
  seen: async ({ tool }) => seenSessions[tool] ?? null,
  records: async () => {
    await store.catchUp();
    return (await store.readAfter(0, { limit: 1000000 })).flatMap((r) => (r.kind === 'evidence' ? [r.record] : []));
  },
  catchUp: () => store.catchUp(),
  runsIdle: () => started.gate.runsIdle(),
  metrics: async () => started.handle.metrics().journal,
  metricsAll: async () => started.handle.metrics(),
  mode: async () => started.mode,
  // 21A-fix1: what this copy's startup key switch did, or null when it ran none.
  switched: async () => started.journal.switched() ?? null,
  listen: async ({ socketPath }) => {
    listener = await surface.createApproverListener(socketPath === undefined ? undefined : { socketPath });
    return listenerState();
  },
  listener: async () => listenerState(),
  // 20-11b: answers once this copy's listener.whenActive() resolves (draft §5.6), with the listener's state then.
  whenActive: async () => {
    await listener.whenActive();
    return listenerState();
  },
  unlisten: async () => {
    await listener?.close();
    listener = undefined;
    return true;
  },
  // 21A-23: callerMeta, the request's _meta as a client would send it.
  callOp: async ({ tool, args, operationId, callerMeta }) => {
    const result = await started.gate.callTool(caller, tool, args, signal, { operationId, ...(callerMeta === undefined ? {} : { callerMeta }) });
    return { isError: result.isError === true, text: text(result) };
  },
  // The reads that carry authority (ADR-001 §4.7 items 2, 10): approver list, dead-letter view, a check-back, search_tools.
  reads: async ({ holdId }) => Promise.all([
    settled(async () => (await started.handle.approvals.list(principal('fin1'))).holds.length),
    settled(async () => (await started.handle.approvals.deadLetters(principal('op1'))).items.length),
    settled(() => call('refund', { hold_id: holdId })),
    settled(() => call('search_tools', { query: 'refund' })),
  ]),
  decideTimed: async ({ holdId, as }) => {
    const who = principal(as);
    const view = await started.handle.approvals.get(who, holdId);
    if (view === undefined) return { ms: null, result: { ok: false, reason: 'not_visible' } };
    const t0 = performance.now();
    const result = await started.handle.approvals.decide(who, holdId, { decision: 'approve', statementDigest: view.statementDigest });
    return { ms: performance.now() - t0, result };
  },
  floodStart: async ({ tool, args, concurrency, from }) => {
    const state = { running: true, calls: 0, refused: 0, sent: 0, answers: from === undefined ? undefined : [] };
    const lane = async () => {
      while (state.running) {
        const amount = from === undefined ? args.amount : from + state.sent++;
        const r = await call(tool, from === undefined ? args : { ...args, amount });
        state.answers?.push({ amount, ...r });
        state.calls += 1;
        if (r.isError) state.refused += 1;
      }
    };
    state.done = Promise.all(Array.from({ length: concurrency }, lane));
    flood = state;
    return true;
  },
  floodCount: async () => (flood === null ? 0 : flood.calls - flood.refused),
  floodStop: async () => {
    if (flood === null) return null;
    flood.running = false;
    await flood.done;
    const { calls, refused, answers } = flood;
    flood = null;
    return { calls, refused, ...(answers === undefined ? {} : { answers }) };
  },
  setClock: async ({ offsetMs, at }) => {
    if (offsetMs !== undefined) wallOffset = offsetMs;
    wallAt = at ?? null;
    return started.gate.now();
  },
  clock: async () => ({ now: started.gate.now(), ...started.handle.metrics().clock }),
  plan: async ({ handle }) => {
    const found = await store.get(planKeyOf(content, handle), { fresh: true });
    return found === undefined ? null : { version: found.version, status: found.value.status, expiresAt: found.value.expiresAt };
  },
  stamps: async () => stamps,
  // The store's own journal metrics, internal fields included (the writer's exclusive sections).
  journalMetrics: async () => store.journalMetrics(),
  stalls: async () => stalls,
  // This copy's clock for stamps and stalls (epoch ms), so a test can map its own times onto it.
  now: async () => origin + performance.now(),
  // 19-15 (T-M4): compact now, as the compaction duty would once a trigger is due (no checkpoint store wait).
  // 19-15 option B: with waitRecords, the draft is followed by a wait until other copies appended that many records
  // (the delta folded in under the lock); answers the heads at the draft and under the lock.
  compact: async ({ waitRecords, killAt: at, torn: half = false, checkpoints = false } = {}) => {
    let draftHead = null;
    const afterDraft = async () => {
      draftHead = store.headSeq;
      changes = [];
      killAt = at ?? null;
      torn = half;
      const end = Date.now() + 15000;
      while (store.headSeq < draftHead + (waitRecords ?? 0) && Date.now() < end) {
        await store.catchUp();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const out = await store.compact({ eventsFloor: 0, checkpoints, anchoredSeq: null, fence: {}, afterDraft });
    killAt = null;
    return { ...out, draftHead, changes };
  },
  destroy: async ({ timeoutMs }) => {
    const from = performance.now();
    await started.handle.destroy({ timeoutMs });
    return performance.now() - from;
  },
  stick: async () => { stickNext = true; return true; },
  end: async ({ how, code }) => {
    setTimeout(() => {
      if (how === 'throw') throw new Error('a fault in the program');
      if (how === 'exit') process.exit(code);
      started.handle.destroy().then(() => process.exit(0));
    }, 10);
    return true;
  },
  journalHead: async () => { await store.catchUp(); return { headSeq: store.headSeq, state: store.journalMetrics().state }; },
  close: async () => {
    started.handle.destroy();
    await started.journal.close();
    return true;
  },
};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, op, ...args } = JSON.parse(line);
  try {
    const value = await ops[op](args);
    if (args.die === true) {
      // Nothing the copy has queued but not written gets out after this.
      writeSync(1, JSON.stringify({ id, ok: true, value }) + '\n');
      process.kill(process.pid, 'SIGKILL');
      return;
    }
    send({ id, ok: true, value: value ?? null });
    if (op === 'close') process.exit(0);
  } catch (error) {
    send({ id, ok: false, error: String(error?.message ?? error) });
  }
});
killAt = null;
send({ ready: true, writer: store.writerNumber, pid: process.pid });
`;

const LOCK_HELPER = String.raw`
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const dist = process.argv[2];
const load = (path) => import(new URL(path, dist).href);
const { openJournalLocks } = await load('journal/locks.js');
const { prepareJournalDir } = await load('journal/dir.js');
const { createFileOps } = await load('journal/fileops.js');
const { createFileStateStore, JOURNAL_FILE } = await load('journal/file-store.js');
const { inspectJournal, recover } = await load('journal/recover.js');
const { encodeBatch, encodeRecord } = await load('journal/format.js');
const { JournalWriter } = await load('journal/writer.js');
const { prepareRecord } = await load('journal/chain.js');
const { createGateClock } = await load('state/memory-store.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const open = new Map();
const locksOf = (dir) => {
  const locks = open.get(dir);
  if (locks === undefined) throw new Error('no locks open for ' + dir);
  return locks;
};
const take = async (dir, name, mode) => {
  const locks = locksOf(dir);
  for (;;) {
    if (mode === 'shared' ? locks.tryShared(name) : locks.tryExclusive(name)) return true;
    await sleep(1);
  }
};
const SETTING = { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'k1' };
const IDENTITY = { generation: null, fingerprint: 'sha384:' + 'f'.repeat(96), manifest: null, mode: 'enforce' };
const POLICY = 'sha384:' + 'b'.repeat(96);
// Like a copy's at recovery, a clock that starts at the journal's highest batch time: on the wall clock alone, a
// clock stepped back (WSL2 and VMs correct theirs) times a batch before the last one, which the chain refuses.
const journalClock = (summary) => {
  const clock = createGateClock();
  if (summary.maxTime !== null) clock.observe(summary.maxTime);
  return clock;
};
const ops = {
  open: async ({ dir }) => {
    const root = await prepareJournalDir(dir, { fileOps: createFileOps() });
    open.set(dir, await openJournalLocks(root, { probe: async () => 'blocked' }));
    return true;
  },
  reopen: async ({ dir }) => {
    try {
      await openJournalLocks(dir, { probe: async () => 'blocked' });
      return 'opened';
    } catch (error) {
      return String(error.message);
    }
  },
  hold: ({ dir, name, mode }) => take(dir, name, mode),
  release: async ({ dir, name }) => { locksOf(dir).release(name); return true; },
  // T-L1: open the store on dir (a fresh one, from a clean start), write batches, close.
  trial: async ({ dir, batches }) => {
    const fileOps = createFileOps();
    const root = await prepareJournalDir(dir, { fileOps });
    const locks = await openJournalLocks(root, { probe: async () => 'blocked' });
    const store = createFileStateStore({ dir: root, fileOps, locks, setting: SETTING, identity: IDENTITY, policyHash: POLICY, durableWaitTimeoutMs: 30000 });
    try {
      await store.open();
      const writer = store.writerNumber;
      const results = await Promise.all(Array.from({ length: batches }, (_, i) => store.commit({ put: { ['w/' + writer + '/' + i]: i } })));
      if (results.some((r) => !r.ok)) throw new Error('a trial batch failed: ' + JSON.stringify(results));
      return writer;
    } finally {
      await store.close();
      locks.close();
    }
  },
  // A dead writer's torn tail: with the write lock held, part of the next batch.
  tear: async ({ dir }) => {
    const path = dir + '/' + JOURNAL_FILE;
    const report = await inspectJournal(path, createFileOps());
    const whole = encodeBatch({ writer: 99, firstSeq: report.headSeq + 1, time: Date.now(), frames: [Buffer.from('{"v":0,"torn":true}')] });
    appendFileSync(path, whole.subarray(0, whole.length - 5));
    return report.headSeq;
  },
  // A forged line: checksums valid, chain link wrong (T-J1).
  forge: async ({ dir, key, value }) => {
    const path = dir + '/' + JOURNAL_FILE;
    const report = await inspectJournal(path, createFileOps());
    const seq = report.headSeq + 1;
    const record = { v: 0, kind: 'state', seq, prev: 'sha384:' + '0'.repeat(96), hash: 'sha384:' + '1'.repeat(96), key, value };
    // Timed at or after the last batch, so the chain link (checked after the time) is what gets it refused.
    appendFileSync(path, encodeBatch({ writer: 99, firstSeq: seq, time: journalClock(report).now(), frames: [encodeRecord(record)] }));
    return seq;
  },
  // A correctly chained batch under another writer's number (T-J3), state records only.
  impersonate: async ({ dir, writer, records }) => {
    const path = dir + '/' + JOURNAL_FILE;
    const fileOps = createFileOps();
    const recovered = await recover(path, fileOps);
    const fd = await fileOps.open(path, 'r+');
    const w = new JournalWriter({ fd, fileOps, locks: locksOf(dir), chain: recovered.chain, writer, offset: recovered.bytes, clock: journalClock(recovered) });
    let outcome = 'pending';
    await w.writeLocked([{
      records: records.map((r) => prepareRecord(r, 'sha384')), keys: new Set(), durable: true, decides: false, notAfter: undefined, bytes: 0,
      done: () => { outcome = 'done'; }, fail: (f) => { outcome = f.kind === 'conflict' ? f.conflict : String(f.error?.message ?? f.error); },
    }]);
    await fileOps.close(fd);
    return outcome;
  },
  close: async () => { for (const locks of open.values()) locks.close(); return true; },
};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, op, ...args } = JSON.parse(line);
  try {
    send({ id, ok: true, value: (await ops[op](args)) ?? null });
    if (op === 'close') process.exit(0);
  } catch (error) {
    send({ id, ok: false, error: String(error?.message ?? error) });
  }
});
send({ ready: true, pid: process.pid });
`;

/** Writes the copy and helper scripts once per root. */
function writeScripts(root: string): { readonly copy: string; readonly helper: string } {
  const copy = join(root, 'copy.mjs');
  const helper = join(root, 'lock-helper.mjs');
  if (!existsSync(copy)) writeFileSync(copy, COPY_CHILD);
  if (!existsSync(helper)) writeFileSync(helper, LOCK_HELPER);
  return { copy, helper };
}

/**
 * A deployment directory under `root` with fixed keys, ready for copies.
 *
 * @since v2.0 (Phase 19)
 */
export function copyDeployment(root: string, options: CopyOptions = {}): CopyDeployment {
  if (!existsSync(join(DIST, 'serve.js'))) throw new Error('copy-runner: no dist/ build; run npm run build first.');
  const scripts = writeScripts(root);
  const keys = Object.fromEntries(['r1', 's1', 'c1', 'c2', 'c3', 'w1', 'p1', 'p2'].map((id) => [id, randomBytes(32).toString('base64url')]));
  const journalDir = join(root, 'journal');
  // 19-12: the approver's token file, private (mode 600).
  const tokenFile = options.approverToken === true ? join(root, 'approver.token') : undefined;
  if (tokenFile !== undefined) writeFileSync(tokenFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 });
  const configFile = join(root, 'copies.json');
  writeFileSync(
    configFile,
    JSON.stringify({
      dist: pathToFileURL(DIST).href,
      root,
      journalDir,
      effectsFile: join(root, 'effects.jsonl'),
      keys,
      tipCap: options.tipCap ?? 7,
      handlerTimeoutMs: options.handlerTimeoutMs ?? 3_000,
      durableWaitTimeoutMs: options.durableWaitTimeoutMs ?? 2_000,
      holdSweepMs: options.holdSweepMs ?? 200,
      fsyncProbe: options.fsyncProbe ?? 'off',
      compactionTimers: options.compactionTimers ?? true,
      deploymentId: options.deploymentId ?? 'copies',
      evidenceProfile: options.evidenceProfile ?? 'facts',
      events: options.events,
      tokenFile,
      exitDelayMs: options.exitDelayMs ?? 0,
      admission: options.admission,
      switchWaitMs: options.switchWaitMs,
      reads: options.reads,
      labels: options.labels,
      detector: options.detector,
      slowMs: options.slowMs ?? 0,
    }),
  );
  const deployment: CopyDeployment = {
    root,
    journalDir,
    journalPath: join(journalDir, 'journal'),
    effectsFile: join(root, 'effects.jsonl'),
    webhookKey: keys['w1']!,
    tokenFile,
    upstream() {
      if (!existsSync(deployment.effectsFile)) return [];
      return completeLines(readFileSync(deployment.effectsFile, 'utf8'))
        .map((line) => JSON.parse(line) as UpstreamLine);
    },
    effects: (tool) => deployment.upstream().filter((line) => line.kind === 'effect' && line.tool === tool),
    async start(start = {}) {
      const args = ['--disable-warning=ExperimentalWarning', scripts.copy, configFile, String(start.generation ?? 1), start.variant ?? 'a', String(start.wallOffsetMs ?? 0), start.dist ?? '', JSON.stringify(start.tweak ?? {})];
      const child = start.launch?.(args) ?? spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...start.env } });
      return CopyProcess.attach(child);
    },
    startMany: (n, start = {}) => Promise.all(Array.from({ length: n }, () => deployment.start(start))),
  };
  return deployment;
}

/** The files that the command `stick` opens: FIFOs nobody writes to, so that opening one doesn't end. @since v2.0 (Phase 22) */
export function makeStuckFiles(d: Pick<CopyDeployment, 'root'>): void {
  for (let i = 0; i < 4; i += 1) execFileSync('mkfifo', [join(d.root, `stuck-${i}`)]);
}

/** The files of {@link makeStuckFiles} answer: an operation that still waits for one ends. @since v2.0 (Phase 22) */
export function freeStuckFiles(d: Pick<CopyDeployment, 'root'>): void {
  for (let i = 0; i < 4; i += 1) {
    try {
      closeSync(openSync(join(d.root, `stuck-${i}`), constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      // ENXIO: nobody waits for it any more.
    }
  }
}

/**
 * `mcpack journal verify <journalDir> --json [--checkpoints <file>]` from the built package (21A-fix1): its exit code,
 * its JSON (empty when it printed none) and its stderr.
 *
 * @since v2.0 (Phase 21)
 */
export function journalVerify(journalDir: string, checkpoints?: string): Promise<{ readonly code: number; readonly json: Record<string, unknown>; readonly stderr: string }> {
  const args = [join(DIST, 'bin', 'mcpack.js'), 'journal', 'verify', journalDir, '--json', ...(checkpoints === undefined ? [] : ['--checkpoints', checkpoints])];
  return new Promise((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : Number(err.code), json: stdout.trim() === '' ? {} : (JSON.parse(stdout) as Record<string, unknown>), stderr });
    });
  });
}

/**
 * The batches a journal has gained since it was `before`, by their headers; throws when it no longer begins with those
 * bytes. While a copy lives, a test can't ask for the same file: the copy writes on its own (the drain's position, about
 * a second after a call). It can ask who wrote what came after.
 *
 * @since v2.0 (Phase 22)
 */
export function writtenSince(path: string, before: Uint8Array): { readonly format: number; readonly writer: number }[] {
  const raw = readFileSync(path);
  if (!raw.subarray(0, before.length).equals(before)) throw new Error(`copy-runner: the journal's first ${before.length} bytes have changed`);
  const out: { format: number; writer: number }[] = [];
  for (let at = before.length; at < raw.length; at += 44 + raw.readUInt32LE(at + 24)) out.push({ format: raw.readUInt16LE(at + 4), writer: raw.readUInt32LE(at + 8) });
  return out;
}

/**
 * A lock helper process (module comment), with `dist` as the built package.
 *
 * @since v2.0 (Phase 19)
 */
export async function startLockHelper(root: string, launch?: (script: string, dist: string) => ChildProcessWithoutNullStreams): Promise<CopyProcess> {
  const { helper } = writeScripts(root);
  const dist = pathToFileURL(DIST).href;
  const child =
    launch?.(helper, dist) ?? spawn(process.execPath, ['--disable-warning=ExperimentalWarning', helper, dist], { stdio: ['pipe', 'pipe', 'pipe'] });
  return CopyProcess.attach(child);
}

/**
 * Stops `proc` with `SIGSTOP` at a moment it can't hold the journal's write lock (21A-fix6). A copy writes on its own
 * after a call's answer (the call's `completed` record 20 ms later, the drain's position about a second later), and a
 * process stopped inside one of those flushes keeps the lock: a copy started next waits out its 10 s startup lock wait,
 * and every other copy's batch waits until the stopped one resumes. So can a process stopped right after a flush, even
 * one whose commit has already answered (21A-fix10): the flush asks the copy's lock worker thread to release the lock
 * (`src/journal/wait.ts`), and a worker that hasn't run yet still holds it. So a lock helper takes the write lock
 * first, which it gets only once the copy's worker has really let it go; the copy is stopped while the helper holds
 * it, and the helper exits (its lock freed with it) once every thread of the copy has stopped. The copy may be stopped
 * waiting for the lock: its tries leave no lock behind (`src/journal/locks.ts`), and it takes the lock once resumed.
 *
 * `proc` is any child with a pid and a `signal` (a {@link CopyProcess}, or a test's own bare copy); `at` is the
 * deployment's root (where the helper's script goes) and journal directory.
 * `before` runs while the helper holds the lock and the copy still runs: what
 * the copy queues then is still queued when it stops (22-15).
 *
 * @since v2.0 (Phase 21)
 */
export async function stopOutsideWriteLock(
  proc: Pick<CopyProcess, 'pid' | 'signal'>,
  at: { readonly root: string; readonly journalDir: string },
  before?: () => Promise<unknown>,
): Promise<void> {
  const lock = await startLockHelper(at.root);
  try {
    await lock.request('open', { dir: at.journalDir });
    await lock.request('hold', { dir: at.journalDir, name: 'write', mode: 'exclusive' });
    await before?.();
    proc.signal('SIGSTOP');
    // kill(2) returns before every thread has stopped: the lock is let go only once they have.
    while (!stopped(proc.pid)) await new Promise((resolve) => setTimeout(resolve, 1));
  } finally {
    await lock.kill();
  }
}

/** Whether every thread of process `pid` is stopped: `/proc/<pid>/task/<tid>/stat` on Linux, `ps`'s state elsewhere. */
function stopped(pid: number): boolean {
  if (process.platform !== 'linux') return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('T');
  return readdirSync(`/proc/${pid}/task`).every((tid) => {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/task/${tid}/stat`, 'utf8');
    } catch {
      // The thread exited since the directory was read: it holds nothing.
      return true;
    }
    // The state follows the command name, which is in parentheses and may contain any character.
    const state = stat.charAt(stat.lastIndexOf(')') + 2);
    return state === 'T' || state === 't';
  });
}

/**
 * One child process: a copy or a lock helper.
 *
 * @since v2.0 (Phase 19)
 */
export class CopyProcess {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  #next = 0;
  #stderr = '';
  /** Resolves when the child exits, with its signal or exit code. */
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  /** The writer number a copy's journal store opened with (0 for a helper). */
  writer = 0;
  pid = 0;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    this.exited = new Promise((resolve) => {
      child.on('exit', (code, signal) => {
        for (const pending of this.#pending.values()) pending.reject(new Error(`copy-runner: the child exited (${signal ?? code}) before answering`));
        this.#pending.clear();
        resolve({ code, signal });
      });
    });
    child.stderr.on('data', (chunk: Buffer) => {
      this.#stderr += chunk.toString('utf8');
    });
    // A request sent as the child dies: its exit rejects it (22-23).
    child.stdin.on('error', () => undefined);
  }

  /** Waits for the child's ready line; rejects with its stderr when it exits first (a refused start). */
  static async attach(child: ChildProcessWithoutNullStreams): Promise<CopyProcess> {
    const proc = new CopyProcess(child);
    const lines = createInterface({ input: child.stdout });
    await new Promise<void>((resolve, reject) => {
      const early = (_code: number | null, by: NodeJS.Signals | null): void => reject(new Error(`copy-runner: the child exited before it was ready:\n${proc.#stderr}${by === null ? '' : `(${by})`}`));
      child.once('exit', early);
      lines.on('line', (line) => {
        let message: { ready?: true; writer?: number; pid?: number; id?: number; ok?: boolean; value?: unknown; error?: string };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          return;
        }
        if (message.ready === true) {
          proc.writer = message.writer ?? 0;
          proc.pid = message.pid ?? child.pid ?? 0;
          child.off('exit', early);
          resolve();
          return;
        }
        const pending = proc.#pending.get(message.id!);
        if (pending === undefined) return;
        proc.#pending.delete(message.id!);
        if (message.ok === true) pending.resolve(message.value);
        else pending.reject(new Error(message.error));
      });
    });
    return proc;
  }

  /** Sends one command and waits for its answer. Rejects if the child exits first. */
  request<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = (this.#next += 1);
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.#child.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
    });
  }

  /** `SIGKILL`, `SIGSTOP`, `SIGCONT`, or `SIGINT` as Ctrl-C sends it. */
  signal(signal: 'SIGKILL' | 'SIGSTOP' | 'SIGCONT' | 'SIGINT'): void {
    this.#child.kill(signal);
  }

  /** `kill -9`, and wait for the exit. */
  async kill(): Promise<void> {
    this.#child.kill('SIGKILL');
    await this.exited;
  }

  /** A clean shutdown: queued records flushed, the journal and its locks closed, exit 0. */
  async close(): Promise<void> {
    await this.request('close');
    await this.exited;
  }

  /** What the child wrote to stderr. */
  get stderr(): string {
    return this.#stderr;
  }
}
