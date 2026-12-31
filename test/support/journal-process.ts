/**
 * A served deployment on the file store, in a child process, for the
 * multi-process restart and crash tests (19-07 Task 3; ADR-001 §7 T-R1,
 * T-R2; ADR-003 §5.8 H-6, RA-4, RA-5, RA-12(b)).
 *
 * The child runs the built package (`dist/`: run `npm run build` first) with
 * one journal directory, fixed deployment keys and a manifest, in build mode:
 * `refund` always holds for approval; `pay` needs a plan. Its tools are a
 * counting upstream: each call appends a `seen` line (with the journal's
 * durable head at that moment) and then an `effect` line to `effects.jsonl`
 * in the test's directory. The parent drives it with JSON lines on stdin
 * (`call`, `declare`, `approve`, `hold`, `scan`, `records`, `arm`, `close`).
 *
 * **Kill points** (`arm`), `kill -9` from inside the tool's handler:
 * - `before-effect`: after the starting batch is durable, before the
 *   upstream applies anything (RA-4, RA-5);
 * - `after-effect`: after the upstream answered, before the completion
 *   batch is durable (RA-12(b));
 * - `hang`: the handler never answers (an open or uncertain reservation).
 * {@link JournalProcess.kill} sends `SIGKILL` from outside at any time.
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 19)
 */
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HEALTHY_IO_SOURCE } from './enforce.js';
import { MEMORY_KEYS_SOURCE } from './memory-keys.js';
import { completeLines } from './complete-lines.js';

/** The repository's built package. */
const DIST = fileURLToPath(new URL('../../dist/', import.meta.url));

/** Where to kill the child from inside the tool's handler. */
export type KillPoint = 'before-effect' | 'after-effect' | 'hang';

/** One line of the counting upstream's log. */
export interface UpstreamLine {
  readonly kind: 'seen' | 'effect';
  readonly tool: string;
  readonly holdId: string | null;
  readonly decisionId: string | null;
  /** `seen` only: the journal's last durable seq when the upstream saw the call. */
  readonly durableHead?: number;
}

/** A journal record as the child reports it: its seq and the fields the tests read. */
export interface RecordSummary {
  readonly kind: string;
  readonly seq: number;
  readonly phase?: string;
  readonly decisionId?: string;
  readonly holdId?: string | null;
  readonly writer?: number;
}

/** A deployment's directory, keys and settings, shared by every process started on it. */
export interface JournalDeployment {
  readonly root: string;
  readonly journalDir: string;
  readonly effectsFile: string;
  /** The hold sweep's interval in each child; default 200 ms. */
  readonly holdSweepMs: number;
  /** Every line the counting upstream logged, across processes. */
  upstream(): UpstreamLine[];
  /** `dist`: another built package (a `file:` URL ending in `/`; 21A-02's `priorBuildDist`), default this checkout's `dist/`. */
  start(options?: { readonly dist?: string }): Promise<JournalProcess>;
}

const CHILD = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const load = (path) => import(new URL(path, cfg.dist).href);
const { assemble, startAssembled } = await load('serve.js');
const { createBuildBackend } = await load('backend.js');
const { loadManifest, manifestToolEntry } = await load('manifest/manifest.js');
const { holdKeyOf } = await load('holds/hold-store.js');

let arm = null;
let started;
const handler = (tool) => async (_args, ctx) => {
  const line = { tool, holdId: ctx.holdId ?? null, decisionId: ctx.decisionId ?? null };
  appendFileSync(cfg.effectsFile, JSON.stringify({ kind: 'seen', ...line, durableHead: started.journal.store().headSeq }) + '\n');
  if (arm === 'before-effect') process.kill(process.pid, 'SIGKILL');
  if (arm === 'hang') return new Promise(() => {});
  appendFileSync(cfg.effectsFile, JSON.stringify({ kind: 'effect', ...line }) + '\n');
  if (arm === 'after-effect') process.kill(process.pid, 'SIGKILL');
  return 'done ' + tool;
};
const tools = [
  {
    name: 'refund', description: 'Refund an invoice',
    inputSchema: { type: 'object', properties: { amount: { type: 'integer', minimum: 0 }, invoice: { type: 'string', maxLength: 32 } }, required: ['amount', 'invoice'] },
    handler: handler('refund'),
  },
  {
    name: 'pay', description: 'Pay a note',
    inputSchema: { type: 'object', properties: { amount: { type: 'integer', minimum: 0 } }, required: ['amount'] },
    handler: handler('pay'),
  },
];
const rulebook = {
  version: 1,
  planApproverRole: 'approver',
  planCaps: { '*': { tools: { pay: { calls: 100, measure: 1000000 } }, maxExpiresInSeconds: 86400 } },
  tools: {
    refund: { needsPlan: false, effect: 'refund an invoice', hold: { approvalThreshold: 0, approverRole: 'approver' }, sideEffects: 'once', handlerTimeoutMs: 200 },
    pay: { needsPlan: true, measure: { arg: '/amount', unit: 'cents' }, sideEffects: 'once', handlerTimeoutMs: 200 },
  },
};
writeFileSync(cfg.manifestFile, JSON.stringify({
  mcpackManifest: 1, deployment: { id: 'restart', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook,
  tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
}), { mode: 0o600 });
const keyOf = (id) => ({ active: { id, key: Buffer.from(cfg.keys[id], 'base64url') } });
// B-21A-4 (21A-11): enforce mode has no developer approver; a separate, verified approver decides, placed by the
// role mapping's rules.
const approverIssuer = 'https://approver-issuer.test';
const approver = {
  kind: 'verified', issuer: approverIssuer, subject: 'separate-approver', clientId: 'separate-approver-app', tenant: 'local',
  delegation: [], scopes: [],
  quotaKey: JSON.stringify([approverIssuer, 'local', 'separate-approver', 'separate-approver-app']),
  userKey: JSON.stringify([approverIssuer, 'separate-approver']),
};
const assembled = assemble(
  {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } },
    defaultRole: 'agent',
    keys: ${MEMORY_KEYS_SOURCE}({ request: keyOf('r1'), requestState: keyOf('s1'), content: keyOf('c1'), webhook: keyOf('w1'), principal: keyOf('p1') }),
    manifest: { file: cfg.manifestFile, hash: loadManifest(cfg.manifestFile).hash },
    journal: { dir: cfg.journalDir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
    roleMapping: [{ when: { issuer: approverIssuer, subject: 'separate-approver' }, role: 'approver' }],
    // 21A-09a: this child enforces, through the internal seam (as journalIo is reached); no public option does this.
    enforce: {
      launcher: { wrapper: '/opt/mcpack-test/launch', cwd: '/opt/mcpack-test', command: ['/usr/bin/node', '/opt/mcpack-test/server.js'], env: { PATH: '/usr/bin:/bin', HOME: '/var/lib/mcpack-test' } },
      declaration: { noAgentRunsAsGateUser: true, agentCannotBecomeGateUser: true, startedOnlyThroughLauncher: true, toolsCannotActAsGateUser: true, approvalsFromElsewhere: true, noSecretReadableFromDisk: true },
    },
  },
  { ...createBuildBackend(tools), serverInfo: { name: 'restart', version: '1.0.0' }, enforceIo: ${HEALTHY_IO_SOURCE}, journalIo: { allowTmpfsForTests: true }, holdSweepMs: cfg.holdSweepMs },
);
started = await startAssembled(assembled);
const caller = started.stdioPrincipal;
const store = started.journal.store();
const signal = new AbortController().signal;
const text = (result) => (result.content ?? []).map((c) => c.text ?? '').join('');
const call = async (tool, args) => {
  const result = await started.gate.callTool(caller, tool, args, signal);
  return { isError: result.isError === true, text: text(result) };
};
const ops = {
  arm: async ({ point }) => { arm = point ?? null; },
  call: ({ tool, args }) => call(tool, args),
  approve: async ({ holdId }) => {
    const view = await started.gate.approvals.get(approver, holdId);
    if (view === undefined) return { ok: false, reason: 'not_visible' };
    return started.gate.approvals.decide(approver, holdId, { decision: 'approve', statementDigest: view.statementDigest });
  },
  hold: async ({ holdId }) => {
    const found = await store.get(holdKeyOf(started.keys.content, holdId), { fresh: true });
    if (found === undefined) return null;
    return { status: found.value.status, executions: found.value.executions.map((e) => ({ outcome: e.outcome })) };
  },
  runsIdle: () => started.gate.runsIdle(),
  scan: async ({ prefix }) => {
    const out = [];
    for await (const [key, entry] of store.scan(prefix)) out.push([key, entry.value]);
    return out;
  },
  records: async () =>
    (await store.readAfter(0, { limit: 1000000 })).map((r) =>
      r.kind === 'evidence'
        ? { kind: r.kind, seq: r.record.seq, phase: r.record.phase, decisionId: r.record.decisionId, holdId: r.record.holdId ?? null }
        : { kind: r.kind, seq: r.seq, ...(r.kind === 'writer' ? { writer: r.writer } : {}) }),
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
    send({ id, ok: true, value: value ?? null });
    if (op === 'close') process.exit(0);
  } catch (error) {
    send({ id, ok: false, error: String(error?.message ?? error) });
  }
});
send({ ready: true, writer: store.writerNumber });
`;

/**
 * A deployment directory under the system temp directory (a Linux
 * filesystem), with fixed keys, ready for children to start on.
 *
 * @since v2.0 (Phase 19)
 */
export function journalDeployment(root: string, opts: { readonly holdSweepMs?: number } = {}): JournalDeployment {
  if (!existsSync(join(DIST, 'serve.js'))) throw new Error('journal-process: no dist/ build; run npm run build first.');
  const childFile = join(root, 'child.mjs');
  writeFileSync(childFile, CHILD);
  const keys = Object.fromEntries(['r1', 's1', 'c1', 'w1', 'p1'].map((id) => [id, randomBytes(32).toString('base64url')]));
  const deployment: JournalDeployment = {
    root,
    journalDir: join(root, 'journal'),
    effectsFile: join(root, 'effects.jsonl'),
    holdSweepMs: opts.holdSweepMs ?? 200,
    upstream() {
      if (!existsSync(deployment.effectsFile)) return [];
      return completeLines(readFileSync(deployment.effectsFile, 'utf8'))
        .map((line) => JSON.parse(line) as UpstreamLine);
    },
    async start(start = {}) {
      const configFile = join(root, 'child.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          dist: start.dist ?? pathToFileURL(DIST).href,
          journalDir: deployment.journalDir,
          manifestFile: join(root, 'manifest.json'),
          effectsFile: deployment.effectsFile,
          holdSweepMs: deployment.holdSweepMs,
          keys,
        }),
      );
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', childFile, configFile], { stdio: ['pipe', 'pipe', 'pipe'] });
      return JournalProcess.attach(child);
    },
  };
  return deployment;
}

/**
 * One child process serving the deployment.
 *
 * @since v2.0 (Phase 19)
 */
export class JournalProcess {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  #next = 0;
  #stderr = '';
  /** Resolves when the child exits, with its signal (`SIGKILL` after a kill point) or exit code. */
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  /** The writer number the child's journal store opened with. */
  writer = 0;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    this.exited = new Promise((resolve) => {
      child.on('exit', (code, signal) => {
        for (const pending of this.#pending.values()) pending.reject(new Error(`journal-process: the child exited (${signal ?? code}) before answering`));
        this.#pending.clear();
        resolve({ code, signal });
      });
    });
    child.stderr.on('data', (chunk: Buffer) => {
      this.#stderr += chunk.toString('utf8');
    });
  }

  /** Wait for the child's ready line. */
  static async attach(child: ChildProcessWithoutNullStreams): Promise<JournalProcess> {
    const proc = new JournalProcess(child);
    const lines = createInterface({ input: child.stdout });
    await new Promise<void>((resolve, reject) => {
      const early = (): void => reject(new Error(`journal-process: the child exited before it was ready:\n${proc.#stderr}`));
      child.once('exit', early);
      lines.on('line', (line) => {
        const message = JSON.parse(line) as { ready?: true; writer?: number; id?: number; ok?: boolean; value?: unknown; error?: string };
        if (message.ready === true) {
          proc.writer = message.writer ?? 0;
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

  /** Send one command and wait for its answer. Rejects if the child exits first (a kill point). */
  request<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = (this.#next += 1);
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.#child.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
    });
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

  /** What the child wrote to stderr (for failure messages). */
  get stderr(): string {
    return this.#stderr;
  }
}
