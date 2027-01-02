/**
 * Plan 19-14 in process (FU-07; board Q8 (a); D-18-51; D-19-18, D-19-19;
 * 19-FORMAT-DRAFT §2.1, §3.4, §9): the gate's time across copies, and
 * recovery from a forward clock step. Every clock is injected; nothing sleeps
 * for a clock and nothing changes the system clock.
 *
 * - The gate clock's `reset(to)`.
 * - CL-2: a clock-alarm record whose write fails is retried once with the
 *   next batch, then counted (D-19-18).
 * - `expirePlansAtReset`: plans and admission entries expiring between the
 *   reset's time and the old mark.
 * - What people did during the jump limits them from the reset on, not until
 *   the real clock gets there: the creation rate, above-cap requests, unused
 *   plans and the deployment-wide count, through the real reset and a restart.
 * - FU-07: records written a day ahead leave every copy in the alarm; after
 *   `mcpack journal clock-reset` and a restart the alarm clears, plan-gated
 *   calls and approvals work, nothing that had expired at the old mark comes
 *   back to life, the `clock` reset record is in the journal, and the
 *   journal verifies. Copies started later restore the lowered mark.
 * - CL-3: `clock-reset` exits 1 while a copy runs, and without `--yes` with
 *   no terminal; its other refusals and its output.
 * - CL-4: two copies processing one request at once (a race, and two copies
 *   starting together) write exactly one reset; the other applies it when it
 *   catches up.
 * - Offline batches after a reset (`readChain`'s mark): `clock-reset` and
 *   `accept-truncation` stamp the lowered time, never the old mark.
 *
 * Child-process tests (CL-3's presence lock) have 30 s.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend, type BuildToolDefinition } from '../src/backend.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { changingBatches, createGate } from '../src/gate.js';
import { holdKeyOf, resultKeyOf } from '../src/holds/hold-store.js';
import { CARRIED_KEY } from '../src/journal/chain.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import { CLOCK_RESET_KEY, clockResetIn, type ClockResetRequest } from '../src/journal/file-store.js';
import { encodeBatch, HEADER_BYTES, type BatchHeader, type JournalRecord } from '../src/journal/format.js';
import { JournalDamagedError, recover } from '../src/journal/recover.js';
import { COPY_RUNNING, MCPACK_EXIT, MCPACK_USAGE, noConfirmation, NOTHING_TO_RESET, OFFLINE_WRITER, offlineTime, readChain, runMcpackCli } from '../src/journal/tool.js';
import type { LockMode, LockName, LockProvider } from '../src/journal/locks.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { DEFAULT_UNUSED_BURST, everyLimit, giveBack, pruneUser, USER_ADMISSION_PREFIX, WATCH_USER_ADMISSION_PREFIX } from '../src/plans/admission.js';
import type { UserAdmission } from '../src/plans/admission.js';
import { sweepAdmission, sweepPlans } from '../src/plans/over-time.js';
import { expirePlansAtReset, planKeyOf, userAdmissionKeyOf } from '../src/plans/plan-store.js';
import { PLAN_HINT_TEXTS, CLOCK_UNAVAILABLE_TEXT } from '../src/pipeline/refusals.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { applyClockReset, clockJumpWarning, clockRecordsLostLine, clockResetLine, clockResetRefusal, assemble, startAssembled } from '../src/serve.js';
import { testRing } from './support/counting-upstream.js';
import { assembleEnforcing, HEALTHY_IO } from './support/enforce.js';
import type { Assembled, JournalSetup, JournalSlot } from '../src/serve.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { recordBytesOf } from '../src/state/records.js';
import type { CommitBatch, CommitOptions, CommitResult, EvidenceRecord, StateStore } from '../src/state/store.js';
import type { MCPackConfig } from '../src/types.js';
import { faultFs } from './support/fault-fs.js';
import type { RawFs } from '../src/journal/fileops.js';
import { firstCheckpoint, flipByte, gateRecord, JournalBuilder, stateRecord, writerRecord } from './support/journal-builder.js';

// ── Fixtures ─────────────────────────────────────────────────────────────────

const T0 = Date.UTC(2026, 11, 9, 9);
const SECOND = 1_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Child-process tests: generous, for slow CI runners. */
const CHILD = { timeout: 30_000 };

const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-clock-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const signal = new AbortController().signal;
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const textOf = (result: { content?: unknown }): string =>
  ((result.content as { type: string; text?: string }[] | undefined) ?? []).map((c) => c.text ?? '').join('');
const plain = (text: string): string => text.replace(/ \(decision dec_[A-Za-z0-9_-]+\)$/, '');

const verified = (subject: string): Principal =>
  Object.freeze({
    kind: 'verified',
    issuer: 'clock-test',
    subject,
    tenant: 'local',
    delegation: Object.freeze([]),
    scopes: Object.freeze([]),
    quotaKey: `clock-test|${subject}`,
    userKey: `clock-test|${subject}`,
  }) as unknown as Principal;
const APPROVER = verified('approver-1');

let dirs = 0;
/** A fresh 0700 directory under the test root. */
function freshDir(name: string): string {
  const dir = join(ROOT, `${name}${++dirs}`);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** `mcpack` in process, with the system clock `now`. */
async function cli(argv: readonly string[], now: number, stdin?: PassThrough & { readonly isTTY: boolean }): Promise<Run> {
  let stdout = '';
  let stderr = '';
  const code = await runMcpackCli(argv, {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    now: () => now,
    ...(stdin === undefined ? {} : { stdin }),
  });
  return { code, stdout, stderr };
}

/** A stdin stream: a terminal or not, typing `input` (or nothing) then ending. */
function input(text: string | null, isTTY: boolean): PassThrough & { readonly isTTY: boolean } {
  const stream = Object.assign(new PassThrough(), { isTTY });
  stream.end(text ?? undefined);
  return stream;
}

/** Every batch of a journal that recovers clean, with its records. */
async function batchesOf(path: string): Promise<{ readonly header: BatchHeader; readonly records: readonly JournalRecord[] }[]> {
  const out: { header: BatchHeader; records: readonly JournalRecord[] }[] = [];
  const result = await recover(path, createFileOps(), { onBatch: (b) => void out.push({ header: b.header, records: b.records }) });
  expect(result.status).toBe('clean');
  return out;
}

/** The `clock` evidence records of a journal, in order. */
async function clockRecords(path: string): Promise<Extract<EvidenceRecord, { readonly phase: 'clock' }>[]> {
  const found: Extract<EvidenceRecord, { readonly phase: 'clock' }>[] = [];
  for (const batch of await batchesOf(path)) {
    for (const record of batch.records) {
      if (record.kind === 'evidence' && record.record.phase === 'clock') found.push(record.record as unknown as Extract<EvidenceRecord, { readonly phase: 'clock' }>);
    }
  }
  return found;
}

/** Header times never go down, except in a batch holding a clock reset record and the one right after it (§2.1). */
async function expectTimesNeverDecrease(path: string): Promise<void> {
  const batches = await batchesOf(path);
  for (let i = 1; i < batches.length; i += 1) {
    const reset = clockResetIn(batches[i]!.records) !== undefined || clockResetIn(batches[i - 1]!.records) !== undefined;
    if (!reset) expect(batches[i]!.header.time).toBeGreaterThanOrEqual(batches[i - 1]!.header.time);
  }
}

// ── In-process copies on one journal ─────────────────────────────────────────

type TableLocks = LockProvider;

/**
 * Holds one copy's journal writes (CL-4 follow-up): while paused, every
 * write-lock attempt of that copy is refused (it waits at the lock, its
 * batches queued). `pauseAfter`: pause by itself after that many
 * acquisitions (null: only by `pause()`). `blocked` resolves at the first
 * refused attempt of the current pause.
 */
class WriteGate {
  acquired = 0;
  paused = false;
  #pauseAfter: number | null;
  #blocked!: Promise<void>;
  #markBlocked!: () => void;
  readonly #pauseWhen: (() => boolean) | undefined;
  constructor(pauseAfter: number | null, pauseWhen?: () => boolean) {
    this.#pauseAfter = pauseAfter;
    this.#pauseWhen = pauseWhen;
    this.#arm();
  }
  /** Whether an attempt now is refused: paused, or `pauseWhen` holds (which then pauses until `resume()`). */
  holds(): boolean {
    if (!this.paused && this.#pauseWhen?.() === true) this.paused = true;
    return this.paused;
  }
  #arm(): void {
    this.#blocked = new Promise<void>((resolve) => (this.#markBlocked = resolve));
  }
  get blocked(): Promise<void> {
    return this.#blocked;
  }
  refused(): void {
    this.#markBlocked();
  }
  acquiredOne(): void {
    this.acquired += 1;
    if (this.#pauseAfter !== null && this.acquired >= this.#pauseAfter) {
      this.#pauseAfter = null;
      this.paused = true;
    }
  }
  pause(): void {
    this.#arm();
    this.paused = true;
  }
  #resumed = false;
  resume(): void {
    this.#pauseAfter = null;
    this.#resumed = true;
    this.paused = false;
  }
  get resumed(): boolean {
    return this.#resumed;
  }
}

/** OS locks between in-process copies (catch-up.test.ts's table): an exclusive lock excludes every other holder. */
function lockTable(): { provider(writes?: WriteGate): TableLocks } {
  const holders = new Map<LockName, Map<TableLocks, LockMode>>();
  const on = (name: LockName): Map<TableLocks, LockMode> => {
    let map = holders.get(name);
    if (map === undefined) holders.set(name, (map = new Map()));
    return map;
  };
  return {
    provider(writes) {
      const p: TableLocks = {
        tryExclusive(name) {
          if (name === 'write' && writes !== undefined && !writes.resumed && writes.holds()) {
            writes.refused();
            return false;
          }
          const map = on(name);
          if (map.size > 0) return false;
          map.set(p, 'exclusive');
          if (name === 'write') writes?.acquiredOne();
          return true;
        },
        tryShared(name) {
          const map = on(name);
          if ([...map.values()].includes('exclusive')) return false;
          map.set(p, 'shared');
          return true;
        },
        release(name) {
          on(name).delete(p);
        },
        held: (name) => on(name).get(p) ?? null,
        close() {
          for (const map of holders.values()) map.delete(p);
        },
      };
      return p;
    },
  };
}

/** `pay` needs a plan (5 calls within the cap; above it, the `approver` role approves); `ping` needs none. */
const RULEBOOK = {
  version: 1,
  planApproverRole: 'approver',
  planCaps: { '*': { tools: { pay: { calls: 5 } }, maxExpiresInSeconds: 2 * 86_400 } },
  tools: { pay: { needsPlan: true }, ping: { needsPlan: false } },
} as unknown as Rulebook;

/** The same, with every call of `send` held; and with room for 12 plans and holds deployment-wide. */
const HOLDING = { ...RULEBOOK, tools: { ...RULEBOOK.tools, send: { needsPlan: false, effect: 'send a note', hold: { approvalThreshold: 0, approverRole: 'approver' } } } } as unknown as Rulebook;
const SMALL = { ...RULEBOOK, admission: { openPlans: 32, pendingHolds: 32, perMinute: 60, burst: 40, deploymentWide: 12 } } as unknown as Rulebook;

const TOOLS = (): BuildToolDefinition[] => [
  { name: 'pay', description: 'Pay a note', inputSchema: { type: 'object' }, handler: async () => 'paid' },
  { name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, handler: async () => 'pong' },
  { name: 'send', description: 'Send a note', inputSchema: { type: 'object', properties: { n: { type: 'integer' } } }, handler: async () => 'sent' },
];

interface Copy {
  readonly assembled: Assembled;
  /** This copy's system clock; set it to move the copy's time. */
  wall: number;
  readonly log: string[];
  call(tool: string, args?: Record<string, unknown>): Promise<string>;
  declare(calls: number, seconds: number): Promise<{ readonly status: string; readonly plan_handle?: string; readonly hold_id?: string }>;
  approve(holdId: string): Promise<{ readonly ok: boolean; readonly status?: string; readonly reason?: string }>;
  hold(holdId: string): Promise<{ readonly status: string } | undefined>;
  plan(handle: string): Promise<{ readonly id: string; readonly status: string; readonly expiresAt: number } | undefined>;
  stop(): Promise<void>;
}

interface Deployment {
  readonly dir: string;
  readonly path: string;
  /**
   * With `seam: false`, the operator log is the default (`console.warn` for a reset), not {@link Copy.log}.
   * `newContentKey`: this start and later ones change the content key.
   */
  start(wall: number, options?: { readonly seam?: boolean; readonly raw?: RawFs; readonly writes?: WriteGate; readonly durableWaitTimeoutMs?: number; readonly newContentKey?: boolean }): Promise<Copy>;
}

/** A watch copy, whose report reads the seam's healthy answers. */
const watching: typeof assembleEnforcing = (config, input) => assemble(config, { ...input, enforceIo: HEALTHY_IO });

/** Served build-mode copies of one deployment, in process, on one journal, each with its own system clock. */
function deployment(rulebook: Rulebook = RULEBOOK, mode: 'enforce' | 'watch' = 'enforce'): Deployment {
  const tools = TOOLS().filter(({ name }) => Object.hasOwn(rulebook.tools, name));
  const root = freshDir('d');
  const table = lockTable();
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  let keys: DeploymentKeysConfig = { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
  const file = join(root, 'manifest.json');
  const seal = (generation: number): void =>
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1,
        deployment: { id: 'clock-test', generation },
        evidence: { profile: 'facts' },
        hooks: { roleMapping: '1' },
        rulebook,
        tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
  seal(1);
  const dir = join(root, 'journal');
  return {
    dir,
    path: join(dir, 'journal'),
    async start(wall, options = {}) {
      const log: string[] = [];
      if (options.newContentKey === true) {
        keys = { ...keys, content: { ...k('c2'), retired: [(keys as { content: { active: { id: string; key: Uint8Array } } }).content.active] } };
        seal(2);
      }
      const config: MCPackConfig = {
        roles: { agent: { tools: '*' }, approver: { tools: '*' } },
        defaultRole: 'agent',
        roleMapping: (p) => (p.subject.startsWith('approver') ? 'approver' : undefined),
        keys,
        manifest: { file, hash: loadManifest(file).hash },
        journal: { dir, fsyncProbe: 'off', ...(options.durableWaitTimeoutMs === undefined ? {} : { durableWaitTimeoutMs: options.durableWaitTimeoutMs }) },
      };
      const built = createBuildBackend(tools);
      const copy = { wall } as Copy;
      const assembled = await startAssembled(
        (mode === 'watch' ? watching : assembleEnforcing)(config, {
          backend: built.backend,
          toolDefinitions: built.toolDefinitions,
          serverInfo: { name: 'clock-test', version: '1.0.0' },
          // No sweep timer: only a clock reset's sweep expires holds here.
          holdSweepMs: 0,
          journalIo: {
            allowTmpfsForTests: true,
            locks: table.provider(options.writes),
            exit: () => undefined,
            wall: () => copy.wall,
            ...(options.raw === undefined ? {} : { raw: options.raw }),
          },
          ...(options.seam === false ? {} : { evidenceIo: { log: (line: string) => void (line.startsWith('MCPack: enforce mode:') || log.push(line)) } }),
        }),
      );
      let stopped = false;
      const stop = async (): Promise<void> => {
        if (stopped) return;
        stopped = true;
        assembled.handle.destroy();
        await assembled.journal?.close();
      };
      cleanups.push(stop);
      const content = (): Parameters<typeof holdKeyOf>[0] => assembled.keys!.content;
      return Object.assign(copy, {
        assembled,
        log,
        call: async (tool: string, args: Record<string, unknown> = {}) => textOf(await assembled.gate.callTool(assembled.stdioPrincipal, tool, args, signal)),
        declare: async (calls: number, seconds: number) =>
          JSON.parse(
            textOf(
              await assembled.gate.callTool(
                assembled.stdioPrincipal,
                'declare_intent',
                { goal: 'pay a note', tools: ['pay'], limits: { pay: { max_calls: calls } }, expires_in_seconds: seconds },
                signal,
              ),
            ),
          ) as { status: string; plan_handle?: string; hold_id?: string },
        approve: async (holdId: string) => {
          const view = await assembled.handle.approvals.get(APPROVER, holdId);
          if (view === undefined) return { ok: false, reason: 'not_visible' };
          return assembled.handle.approvals.decide(APPROVER, holdId, { decision: 'approve', statementDigest: view.statementDigest });
        },
        hold: async (holdId: string) => (await assembled.journal!.store()!.get<{ status: string }>(holdKeyOf(content(), holdId), { fresh: true }))?.value,
        plan: async (handle: string) =>
          (await assembled.journal!.store()!.get<{ id: string; status: string; expiresAt: number }>(planKeyOf(content(), handle), { fresh: true }))?.value,
        stop,
      });
    },
  };
}

// ── The gate clock's reset ───────────────────────────────────────────────────

describe("the gate clock's reset(to) (19-14)", () => {
  it('lowers the high-water mark to `to`, floored; from there the system clock takes over and the time never drops below `to`', () => {
    let wall = T0;
    const clock = createGateClock({ wall: () => wall });
    clock.observe(T0 + DAY);
    expect(clock.now()).toBe(T0 + DAY);
    expect(clock.alarm()).toEqual({ stepMs: DAY, active: true });
    clock.reset(T0 + 0.7);
    // The mark is the reset's time (floored) or the system clock, whichever is later; the alarm is gone.
    expect(clock.now()).toBe(T0);
    expect(clock.alarm()).toBeUndefined();
    wall = T0 + 5 * SECOND;
    expect(clock.now()).toBe(T0 + 5 * SECOND);
    // A reset to a time the system clock hasn't reached holds the time there.
    clock.reset(T0 + 10 * SECOND);
    expect(clock.now()).toBe(T0 + 10 * SECOND);
    expect(clock.alarm()).toEqual({ stepMs: 5 * SECOND, active: false });
    // A non-finite time changes nothing but reads the clock.
    clock.reset(Number.NaN);
    expect(clock.now()).toBe(T0 + 10 * SECOND);
  });
});

// ── CL-2 ─────────────────────────────────────────────────────────────────────

describe('CL-2: a clock-alarm record whose write fails is retried once with the next batch, then counted (D-19-18)', () => {
  /** A gate over a memory store whose clock-record writes answer `refuse(n)` for the n-th one (0-based). */
  function alarmGate(refuse: (n: number) => 'reject' | 'timeout' | 'ok' | 'hang') {
    let wall = T0;
    const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => wall }) });
    let n = 0;
    const hung: (() => void)[] = [];
    const store: StateStore = Object.assign(
      {
        durability: memory.durability,
        sharing: memory.sharing,
        open: () => memory.open(),
        getMany: memory.getMany,
        get: <T>(key: string, opts?: { readonly fresh?: boolean }) => memory.get<T>(key, opts),
        scan: (prefix: string, opts?: { readonly limit?: number }) => memory.scan(prefix, opts),
        close: () => memory.close(),
        commit: async (batch: CommitBatch): Promise<CommitResult> => {
          if (!Object.keys(batch.put).some((key) => key.endsWith('/clock'))) return memory.commit(batch);
          const answer = refuse(n++);
          if (answer === 'reject') throw new Error('the disk is full');
          // A store that doesn't answer (a stalled fsync) until the test lets it.
          if (answer === 'hang') return new Promise<CommitResult>((resolve) => hung.push(() => resolve({ ok: false, conflict: 'durable_timeout' })));
          const result = await memory.commit(batch);
          // A durable-wait timeout: the batch landed after its caller stopped waiting.
          return answer === 'timeout' ? { ok: false, conflict: 'durable_timeout' } : result;
        },
      },
      { clock: memory.clock },
    );
    const built = createBuildBackend(TOOLS());
    const names = built.toolDefinitions.map((t) => t.name);
    const roles = snapshotRoleConfig({ agent: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const engine = new MCPackEngine(built.toolDefinitions, { roles });
    const gate = createGate({
      mode: 'enforce',
      engine,
      roles,
      roleOf: () => 'agent',
      backend: built.backend,
      toolNames: new Set(names),
      serverInfo: { name: 'cl-2', version: '0.0.0' },
      schemas: new Map(built.toolDefinitions.map((t) => [t.name, t.inputSchema])),
      store,
    });
    cleanups.push(() => {
      gate.destroy();
      engine.destroy();
    });
    const events = async (): Promise<string[]> => {
      const found: [number, string][] = [];
      for await (const [, entry] of memory.scan('evidence/')) {
        const record = entry.value as EvidenceRecord;
        if (record.phase === 'clock') found.push([entry.version, (record as unknown as { clock: { event: string } }).clock.event]);
      }
      return found.sort(([a], [b]) => a - b).map(([, event]) => event);
    };
    return {
      gate,
      events,
      step: (ms: number) => {
        wall += ms;
        gate.now();
      },
      /** The next batch: a tool-less refusal's record, which any module's commit stands for. */
      nextBatch: () => gate.scanRefused(verified('agent-1'), 'raw'),
      attempts: () => n,
      memory,
      /** Lets every write that didn't answer answer now. */
      unhang: () => hung.splice(0).forEach((answer) => answer()),
    };
  }

  it('CL-2: a refused raise record is written again with the next batch, and only then; nothing is counted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const g = alarmGate((n) => (n === 0 ? 'reject' : 'ok'));
    g.step(-60_000);
    await settle();
    expect(g.attempts()).toBe(1);
    expect(await g.events()).toEqual([]);
    // Nothing happens until the next batch is committed.
    await settle();
    expect(g.attempts()).toBe(1);
    await g.nextBatch();
    await vi.waitFor(async () => expect(await g.events()).toEqual(['raised']));
    expect(g.attempts()).toBe(2);
    expect(g.gate.clockMetrics()).toMatchObject({ alarms: 1, active: true, recordsLost: 0 });
    // The clear record is written as usual.
    g.step(60_000);
    await vi.waitFor(async () => expect(await g.events()).toEqual(['raised', 'cleared']));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('CL-2: refused again with the next batch, the record is counted (recordsLost) and never written; later records are written as usual', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const g = alarmGate((n) => (n < 2 ? 'reject' : 'ok'));
    g.step(-60_000);
    await settle();
    await g.nextBatch();
    await vi.waitFor(() => expect(g.gate.clockMetrics().recordsLost).toBe(1));
    // Retried once only: a third batch tries nothing more.
    await g.nextBatch();
    await settle();
    expect(g.attempts()).toBe(2);
    expect(await g.events()).toEqual([]);
    g.step(60_000);
    await vi.waitFor(async () => expect(await g.events()).toEqual(['cleared']));
    expect(g.gate.clockMetrics()).toMatchObject({ alarms: 1, active: false, recordsLost: 1 });
  });

  it('CL-2: a refused record waiting for its retry goes before the next clock record, so the journal keeps the order', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const g = alarmGate((n) => (n === 0 ? 'reject' : 'ok'));
    g.step(-60_000);
    await settle();
    g.step(60_000);
    await vi.waitFor(async () => expect(await g.events()).toEqual(['raised', 'cleared']));
    expect(g.gate.clockMetrics().recordsLost).toBe(0);
  });

  it('CL-2: a durable-wait timeout is no failure: the record stays queued, lands, and is not written again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const g = alarmGate((n) => (n === 0 ? 'timeout' : 'ok'));
    g.step(-60_000);
    await settle();
    await g.nextBatch();
    await settle();
    expect(g.attempts()).toBe(1);
    expect(await g.events()).toEqual(['raised']);
    expect(g.gate.clockMetrics().recordsLost).toBe(0);
  });

  it('CL-1 at shutdown: a record waiting for its retry gets it at shutdown and lands; nothing is lost', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const g = alarmGate((n) => (n === 0 ? 'reject' : 'ok'));
    g.step(-60_000);
    await settle();
    expect(g.attempts()).toBe(1);
    expect(await g.gate.settleClockRecords({ timeoutMs: 2_000, failed: false })).toEqual({ lost: 0, cause: null });
    expect(g.attempts()).toBe(2);
    expect(await g.events()).toEqual(['raised']);
    expect(g.gate.clockMetrics().recordsLost).toBe(0);
  });

  it('CL-1 at shutdown: a retry refused again at shutdown is counted, named refused', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const g = alarmGate(() => 'reject');
    g.step(-60_000);
    await settle();
    expect(await g.gate.settleClockRecords({ timeoutMs: 2_000, failed: false })).toEqual({ lost: 1, cause: 'refused' });
    expect(g.gate.clockMetrics().recordsLost).toBe(1);
  });

  it('CL-1 at shutdown: the close deadline bounds the wait; a write still in flight then is counted as lost, once, and the record queued behind it is handed over at once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // raised never answers (a stalled fsync); cleared, queued behind it, is written once handed over.
      const g = alarmGate((n) => (n === 0 ? 'hang' : 'ok'));
      g.step(-60_000);
      g.step(60_000);
      await settle();
      expect(g.attempts()).toBe(1);
      let settled: unknown;
      const settling = g.gate.settleClockRecords({ timeoutMs: 2_000, failed: false }).then((outcome) => (settled = outcome));
      await settle();
      expect(g.attempts()).toBe(2);
      expect(await g.events()).toEqual(['cleared']);
      expect(settled).toBeUndefined();
      vi.advanceTimersByTime(1_999);
      await settle();
      expect(settled).toBeUndefined();
      vi.advanceTimersByTime(1);
      await settling;
      expect(settled).toEqual({ lost: 1, cause: 'timeout' });
      expect(g.gate.clockMetrics().recordsLost).toBe(1);
      // The stalled write answers after the deadline: it was counted once, and isn't counted or retried again.
      g.unhang();
      await settle();
      await settle();
      expect(g.gate.clockMetrics().recordsLost).toBe(1);
      expect(g.attempts()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('CL-1 at shutdown: with the store failed, nothing is tried; what waits is counted, named failed; a record decided after shutdown began counts as lost', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const g = alarmGate(() => 'reject');
    g.step(-60_000);
    await settle();
    g.step(60_000);
    await settle();
    // raised failed twice (counted then), cleared failed once and waits for its retry.
    expect(g.attempts()).toBe(3);
    expect(g.gate.clockMetrics().recordsLost).toBe(1);
    expect(await g.gate.settleClockRecords({ timeoutMs: 2_000, failed: true })).toEqual({ lost: 1, cause: 'failed' });
    expect(g.attempts()).toBe(3);
    expect(g.gate.clockMetrics().recordsLost).toBe(2);
    // Nothing waits any more; a new record has nowhere to go.
    expect(await g.gate.settleClockRecords({ timeoutMs: 2_000, failed: false })).toEqual({ lost: 0, cause: null });
    g.step(-60_000);
    await settle();
    expect(g.attempts()).toBe(3);
    expect(g.gate.clockMetrics().recordsLost).toBe(3);
  });
});

// ── changingBatches ──────────────────────────────────────────────────────────

describe("changingBatches: the gate's store wrapper for the retry and the reset's guard", () => {
  it('changes each committed batch and passes everything else through, keeping the gate clock (or having none)', async () => {
    const memory = createMemoryStateStore();
    const guarded = changingBatches(memory, (batch) => ({ ...batch, expect: { ...batch.expect, guard: 0 } }));
    expect((guarded as { clock?: unknown }).clock).toBe(memory.clock);
    expect([guarded.durability, guarded.sharing]).toEqual(['memory', 'process']);
    expect((await guarded.open()).epoch).toBe(1);
    expect(await guarded.commit({ put: { k: 1 } })).toEqual({ ok: true });
    await memory.commit({ put: { guard: true } });
    expect(await guarded.commit({ put: { k: 2 } })).toEqual({ ok: false, conflict: 'version:guard' });
    expect((await guarded.get('k'))?.value).toBe(1);
    const keys: string[] = [];
    for await (const [key] of guarded.scan('')) keys.push(key);
    expect(keys).toEqual(['guard', 'k']);
    await guarded.close();
    await expect(memory.get('k')).rejects.toThrow('closed');
    // A store without a gate clock gets none.
    const clockless: StateStore = {
      durability: 'memory',
      sharing: 'process',
      open: () => memory.open(),
      getMany: memory.getMany,
      get: (key) => memory.get(key),
      commit: (batch) => memory.commit(batch),
      scan: (prefix) => memory.scan(prefix),
      close: () => memory.close(),
    };
    expect('clock' in changingBatches(clockless, (batch) => batch)).toBe(false);
  });
});

// ── openCreatedAfter ─────────────────────────────────────────────────────────

describe('openCreatedAfter: what a reset leaves with its later expiry (CTO decision 2)', () => {
  it('lists open plans and pending holds created after the time and unexpired then; a hold whose ID does not open is listed as unreadable', async () => {
    const memory = createMemoryStateStore();
    const built = createBuildBackend(TOOLS());
    const names = built.toolDefinitions.map((t) => t.name);
    const roles = snapshotRoleConfig({ agent: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const engine = new MCPackEngine(built.toolDefinitions, { roles });
    const gate = createGate({
      mode: 'enforce',
      engine,
      roles,
      roleOf: () => 'agent',
      backend: built.backend,
      toolNames: new Set(names),
      serverInfo: { name: 'open-after', version: '0.0.0' },
      schemas: new Map(built.toolDefinitions.map((t) => [t.name, t.inputSchema])),
      store: memory,
    });
    cleanups.push(() => {
      gate.destroy();
      engine.destroy();
    });
    const at = T0 + HOUR;
    await memory.commit({
      put: {
        'plan/new': { id: 'plan_new', status: 'approved', createdAt: at + 1, expiresAt: at + HOUR },
        'plan/pending': { id: 'plan_pending', status: 'pending', createdAt: at + 1, expiresAt: at + HOUR },
        'plan/closed': { id: 'plan_closed', status: 'closed', createdAt: at + 1, expiresAt: at + HOUR },
        'plan/old': { id: 'plan_old', status: 'approved', createdAt: at, expiresAt: at + HOUR },
        'plan/gone': { id: 'plan_gone', status: 'approved', createdAt: at + 1, expiresAt: at },
        'hold/new': { status: 'pending', createdAt: at + 1, expiresAt: at + HOUR, contentHash: 'x' },
        'hold/done': { status: 'approved', createdAt: at + 1, expiresAt: at + HOUR, contentHash: 'x' },
        'hold/old': { status: 'pending', createdAt: at - 1, expiresAt: at + HOUR, contentHash: 'x' },
      },
    });
    expect(await gate.openCreatedAfter(at)).toEqual({ plans: ['plan_new', 'plan_pending'], holds: ['(unreadable)'] });
  });
});

// ── expirePlansAtReset ───────────────────────────────────────────────────────

describe('expirePlansAtReset: plans and admission entries expiring between the reset and the old mark (19-14)', () => {
  const keys = testRing();
  const person = (name: string, ring = keys): string => userAdmissionKeyOf(ring, name);
  const watched = userAdmissionKeyOf(keys, 'a', WATCH_USER_ADMISSION_PREFIX);

  it('moves every open plan and admission entry in (to, mark] to `to`, and leaves the rest; a conflicting write is left and not counted', async () => {
    const to = T0 + 2 * HOUR;
    const mark = T0 + DAY;
    const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => to }) });
    const plan = (status: string, expiresAt: number) => ({ v: 1, id: 'p', status, expiresAt, createdAt: T0 });
    await memory.commit({
      put: {
        'plan/in': plan('approved', T0 + 6 * HOUR),
        'plan/pending': plan('pending', mark),
        'plan/closed': plan('closed', T0 + 6 * HOUR),
        'plan/later': plan('approved', mark + 1),
        'plan/earlier': plan('approved', to),
        'plan/raced': plan('approved', T0 + 3 * HOUR),
        [person('a')]: { open: [{ key: 'plan/in', expiresAt: T0 + 6 * HOUR, auto: true }, { key: 'plan/later', expiresAt: mark + 1, auto: true }], holds: [T0 + 7 * HOUR, mark + 5], rate: { tokens: 1, at: mark }, aboveCap: [mark], unused: [] },
        [person('b')]: { open: [{ key: 'plan/earlier', expiresAt: to, auto: true }], holds: [], rate: { tokens: 1, at: T0 }, aboveCap: [], unused: [] },
        // Of the bucket that ends at the mark nothing is left; of the next hour's, what the two people still have open; the last never grows.
        'admission/deployment': { buckets: { [String(mark)]: 4, [String(mark + HOUR)]: 5, [String(mark + 2 * HOUR)]: 1 } },
        [person('c')]: { open: [], holds: [mark + HOUR + 1, mark + HOUR + 2], rate: { tokens: 1, at: to }, aboveCap: [], unused: [] },
      },
    });
    const before = await memory.get(person('b'));
    // A store whose write of plan/raced conflicts, as when another copy changed it meanwhile.
    const store: StateStore = {
      durability: memory.durability,
      sharing: memory.sharing,
      open: () => memory.open(),
      getMany: memory.getMany,
      get: <T>(key: string) => memory.get<T>(key),
      commit: (batch: CommitBatch) => (Object.hasOwn(batch.put, 'plan/raced') ? Promise.resolve({ ok: false, conflict: 'version:plan/raced' }) : memory.commit(batch)),
      scan: (prefix: string) => memory.scan(prefix),
      close: () => memory.close(),
    };
    expect(await expirePlansAtReset(store, keys, { mark, to })).toBe(2);
    const value = async (key: string) => (await memory.get<Record<string, unknown>>(key))!.value;
    expect(await value('plan/in')).toMatchObject({ status: 'approved', expiresAt: to });
    expect(await value('plan/pending')).toMatchObject({ status: 'pending', expiresAt: to });
    expect(await value('plan/closed')).toMatchObject({ expiresAt: T0 + 6 * HOUR });
    expect(await value('plan/later')).toMatchObject({ expiresAt: mark + 1 });
    expect(await value('plan/earlier')).toMatchObject({ expiresAt: to });
    expect(await value('plan/raced')).toMatchObject({ expiresAt: T0 + 3 * HOUR });
    expect(await value(person('a'))).toEqual({
      open: [{ key: 'plan/in', expiresAt: to, auto: true }, { key: 'plan/later', expiresAt: mark + 1, auto: true }],
      holds: [to, mark + 5],
      rate: { tokens: 1, at: to },
      aboveCap: [[to, mark]],
      unused: [],
    });
    expect(await memory.get(person('b'))).toEqual(before);
    expect(await value('admission/deployment')).toEqual({ buckets: { [String(mark + HOUR)]: 2, [String(mark + 2 * HOUR)]: 1 } });
  });

  it("a person's record: only times in (to, mark] move, the tokens stay, and a second reset to an earlier time moves them again", async () => {
    const [to, mark] = [T0 + 2 * HOUR, T0 + DAY];
    const memory = createMemoryStateStore();
    const user = { open: [], holds: [], rate: { tokens: 0, at: to + 1, dry: true }, aboveCap: [T0, to, to + 1, mark], unused: [T0, to + 1, mark] };
    const counts = { buckets: { [String(mark + HOUR)]: 1 } };
    await memory.commit({ put: { [person('a')]: user, [watched]: { ...user, holds: [mark + 1] }, 'admission/watch/deployment': counts } });
    const value = async (key: string) => (await memory.get<UserAdmission>(key))!.value;
    await expirePlansAtReset(memory, keys, { mark, to });
    const moved = { open: [], holds: [], rate: { tokens: 0, at: to, dry: true }, aboveCap: [T0, to, [to, to + 1], [to, mark]], unused: [T0, to, to] };
    expect(await value(person('a'))).toEqual(moved);
    expect(await value(watched)).toEqual({ ...moved, holds: [mark + 1] });
    expect(await value('admission/watch/deployment')).toEqual(counts);
    const once = await memory.get(person('a'));
    await expirePlansAtReset(memory, keys, { mark, to });
    expect(await memory.get(person('a'))).toEqual(once);

    const earlier = T0 + HOUR;
    await expirePlansAtReset(memory, keys, { mark, to: earlier });
    const again = await value(person('a'));
    expect(again).toEqual({ ...moved, rate: { tokens: 0, at: earlier, dry: true }, aboveCap: [T0, [earlier, to], [earlier, to + 1], [earlier, mark]], unused: [T0, earlier, earlier] });
    // An ended item finds its own request by when it was made, and no other.
    expect(giveBack(again, { aboveCapAt: mark }).aboveCap).toEqual([T0, [earlier, to], [earlier, to + 1]]);
    for (const aboveCapAt of [earlier, mark - 1]) expect(giveBack(again, { aboveCapAt })).toBe(again);
    expect(pruneUser(again, earlier + DAY - 1, () => true, DEFAULT_UNUSED_BURST).aboveCap).toHaveLength(3);
    expect(pruneUser(again, earlier + DAY, () => true, DEFAULT_UNUSED_BURST).aboveCap).toEqual([]);
  });

  it('a record that would be too large for the journal keeps the times alone, so the start never fails on it', async () => {
    const [to, mark] = [T0 + HOUR, T0 + DAY];
    const memory = createMemoryStateStore();
    const aboveCap = Array.from({ length: 1_000 }, (_, i) => mark - i);
    await memory.commit({ put: { [person('a')]: { open: [], holds: [], rate: { tokens: 1, at: mark }, aboveCap, unused: [] } } });
    await expirePlansAtReset(memory, keys, { mark, to });
    const { value } = (await memory.get<UserAdmission>(person('a')))!;
    expect(value).toEqual({ open: [], holds: [], rate: { tokens: 1, at: to }, aboveCap: aboveCap.map(() => to), unused: [] });
    expect(recordBytesOf(person('a'), value)).toBeLessThan(PERSISTED_LIMITS.recordBytes);
  });

  it('reads malformed records without failing: no open list or hold list counts as empty', async () => {
    const memory = createMemoryStateStore();
    await memory.commit({ put: { [person('odd')]: { rate: { tokens: 1, at: 0 } }, 'plan/odd': { v: 1 } } });
    expect(await expirePlansAtReset(memory, keys, { mark: T0 + DAY, to: T0 })).toBe(0);
  });

  it('after a content-key change: what it carried moves; a record it left counts for nobody, takes no change and is left alone', async () => {
    const [to, mark] = [T0 + HOUR, T0 + DAY];
    const memory = createMemoryStateStore();
    const old = { ...keys, active: { ...keys.active, id: 'old' } };
    const user = { open: [], holds: [], rate: { tokens: 1, at: mark }, aboveCap: [], unused: [] };
    const [carried, left] = [person('a', old), person('b', old)];
    await memory.commit({ put: { [carried]: user, [left]: user, [CARRIED_KEY]: { v: 0, items: { [carried]: {} } } } });
    const before = await memory.get(left);
    await expirePlansAtReset(memory, keys, { mark, to });
    expect((await memory.get<UserAdmission>(carried))!.value.rate).toEqual({ tokens: 1, at: to });
    expect(await memory.get(left)).toEqual(before);
  });
});

// ── FU-07 ────────────────────────────────────────────────────────────────────

describe('FU-07: recovering from a forward clock step with mcpack journal clock-reset (board Q8 (a))', () => {
  it('FU-07: records written a day ahead leave every copy in the alarm; after clock-reset and a restart the alarm clears, plan-gated calls and approvals work, nothing that had expired at the old mark comes back, and the journal verifies with its reset record', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deployment();
    const a = await d.start(T0);
    // Before the jump: plans expiring in 1 h (used once) and 6 h, and a plan above the cap, held for 6 h.
    const p1 = await a.declare(2, 3_600);
    const p4 = await a.declare(2, 6 * 3_600);
    const p2 = await a.declare(10, 6 * 3_600);
    expect([p1.status, p4.status, p2.status]).toEqual(['approved', 'approved', 'held']);
    expect(await a.call('pay', { plan_handle: p1.plan_handle })).toBe('paid');
    // The system clock jumps a day ahead: records are written at tomorrow's time.
    a.wall = T0 + DAY;
    expect(await a.call('ping')).toBe('pong');
    expect(plain(await a.call('pay', { plan_handle: p4.plan_handle }))).toBe(PLAN_HINT_TEXTS.expired);

    // The clock is fixed: every copy holds the gate's time at tomorrow and is in the alarm.
    a.wall = T0 + 2 * HOUR;
    expect(a.assembled.gate.now()).toBe(T0 + DAY);
    expect(a.assembled.gate.clockMetrics()).toMatchObject({ active: true, stepMs: DAY - 2 * HOUR });
    expect(plain(await a.call('pay', { plan_handle: p4.plan_handle }))).toBe(CLOCK_UNAVAILABLE_TEXT);
    expect(await a.approve(p2.hold_id!)).toEqual({ ok: false, reason: 'clock_unavailable' });
    const b = await d.start(T0 + 2 * HOUR);
    expect(b.assembled.gate.clockMetrics()).toMatchObject({ active: true, stepMs: DAY - 2 * HOUR });
    expect(plain(await b.call('pay', { plan_handle: p4.plan_handle }))).toBe(CLOCK_UNAVAILABLE_TEXT);

    // With every copy stopped, the operator records a reset.
    await a.stop();
    await b.stop();
    const reset = await cli(['journal', 'clock-reset', d.dir, '--yes'], T0 + 2 * HOUR);
    expect(reset.stderr).toBe('');
    expect(reset.code).toBe(MCPACK_EXIT.ok);

    // The next copy to start performs it.
    const c = await d.start(T0 + 2 * HOUR + SECOND);
    expect(c.log).toEqual([clockResetLine(T0 + DAY, T0 + 2 * HOUR + SECOND, 3)]);
    expect(c.assembled.gate.now()).toBe(T0 + 2 * HOUR + SECOND);
    expect(c.assembled.gate.clockMetrics()).toMatchObject({ alarms: 0, active: false, stepMs: 0 });
    // Nothing that had expired at the old mark comes back: the 6 h plan, the 1 h plan, the held plan and its hold.
    expect(plain(await c.call('pay', { plan_handle: p4.plan_handle }))).toBe(PLAN_HINT_TEXTS.expired);
    expect(plain(await c.call('pay', { plan_handle: p1.plan_handle }))).toBe(PLAN_HINT_TEXTS.expired);
    // Moved to the request's time (CL-4), when clock-reset ran.
    expect(await c.plan(p4.plan_handle!)).toMatchObject({ status: 'approved', expiresAt: T0 + 2 * HOUR });
    expect(await c.hold(p2.hold_id!)).toMatchObject({ status: 'expired' });
    expect(await c.approve(p2.hold_id!)).not.toMatchObject({ status: 'approved' });
    expect(await c.plan(p2.plan_handle!)).not.toMatchObject({ status: 'approved' });
    // Plan-gated calls and approvals work on the system clock.
    const p5 = await c.declare(2, 3_600);
    expect(p5.status).toBe('approved');
    expect(await c.call('pay', { plan_handle: p5.plan_handle })).toBe('paid');
    const p6 = await c.declare(10, 3_600);
    expect(p6.status).toBe('held');
    expect(await c.approve(p6.hold_id!)).toEqual({ ok: true, status: 'approved' });
    expect(await c.call('pay', { plan_handle: p6.plan_handle })).toBe('paid');
    await c.stop();

    // The journal: one reset record, the request processed by it, header times never back except right after it.
    const resets = (await clockRecords(d.path)).filter((r) => r.clock.event === 'reset');
    expect(resets).toHaveLength(1);
    expect(resets[0]!.clock).toEqual({ event: 'reset', wall: T0 + 2 * HOUR + SECOND, highWater: T0 + DAY, stepMs: DAY - 2 * HOUR - SECOND, expiredAtReset: 3 });
    expect(resets[0]!.ts).toBe(T0 + DAY);
    await expectTimesNeverDecrease(d.path);
    const verify = await cli(['journal', 'verify', d.dir], T0 + 3 * HOUR);
    expect(verify.code).toBe(MCPACK_EXIT.ok);
    expect(verify.stdout).toContain('damage: none');

    // A copy started later restores the lowered mark: no alarm, no second reset, and the request stays processed.
    const later = await d.start(T0 + 3 * HOUR);
    expect(later.assembled.gate.now()).toBe(T0 + 3 * HOUR);
    expect(later.assembled.gate.clockMetrics()).toMatchObject({ alarms: 0, active: false });
    expect(later.log).toEqual([]);
    const request = await later.assembled.journal!.store()!.get<ClockResetRequest>(CLOCK_RESET_KEY);
    expect(request?.value).toEqual({ v: 1, requestedAt: T0 + 2 * HOUR, highWater: T0 + DAY, processed: { at: T0 + 2 * HOUR + SECOND, decisionId: resets[0]!.decisionId } });
    await later.stop();
    expect((await clockRecords(d.path)).filter((r) => r.clock.event === 'reset')).toHaveLength(1);
    // A and B raised the alarm when they read the day-ahead time.
    expect(warn.mock.calls.filter(([line]) => String(line).startsWith('MCPack: clock alarm:')).length).toBeGreaterThanOrEqual(2);

    // Nothing more to reset: the system clock is past the lowered mark.
    expect(await cli(['journal', 'clock-reset', d.dir, '--yes'], T0 + 4 * HOUR)).toMatchObject({ code: MCPACK_EXIT.refused, stderr: `mcpack: ${NOTHING_TO_RESET}\n` });
  });
});

describe('FU-07: plans and the sweep around a clock jump', () => {
  it('a plan the sweep closed at the jumped time stays closed through the reset and the next sweep; one it had not reached is set to the request\'s time; neither can be used', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deployment();
    const a = await d.start(T0);
    const sweep = async (copy: Copy): Promise<void> => sweepPlans(copy.assembled.journal!.store()!, { now: copy.assembled.gate.now() });
    const swept = await a.declare(2, 6 * 3_600);
    const missed = await a.declare(2, 12 * 3_600);
    a.wall = T0 + 8 * HOUR;
    await sweep(a);
    a.wall = T0 + DAY;
    const during = await a.declare(2, 3_600);
    await a.stop();
    expect((await cli(['journal', 'clock-reset', d.dir, '--yes'], T0 + 2 * HOUR)).code).toBe(MCPACK_EXIT.ok);

    const b = await d.start(T0 + 2 * HOUR + SECOND);
    expect(b.assembled.gate.now()).toBe(T0 + 2 * HOUR + SECOND);
    expect(await b.plan(swept.plan_handle!)).toMatchObject({ status: 'closed', expiresAt: T0 + 6 * HOUR });
    expect(await b.plan(missed.plan_handle!)).toMatchObject({ status: 'approved', expiresAt: T0 + 2 * HOUR });
    expect(b.log[0]).toBe(clockResetLine(T0 + DAY, T0 + 2 * HOUR + SECOND, 1));
    for (let i = 0; i < 2; i += 1) {
      // Closed, and by the gate's time not yet expired again: it answers as any closed plan, and can't be used.
      expect(plain(await b.call('pay', { plan_handle: swept.plan_handle }))).toBe(PLAN_HINT_TEXTS.invalid);
      expect(plain(await b.call('pay', { plan_handle: missed.plan_handle }))).toBe(PLAN_HINT_TEXTS.expired);
      await sweep(b);
      expect(await b.plan(missed.plan_handle!)).toMatchObject({ status: 'closed' });
    }
    // Made during the jump: it keeps its later expiry, as before, and the sweep leaves it.
    expect(await b.call('pay', { plan_handle: during.plan_handle })).toBe('paid');
    await b.stop();
  });
});

describe("FU-07: a person's admission record and the sweep around a clock jump", () => {
  /** Three above-cap requests at T0, a jump of `jump`, a sweep there, a reset to an hour after T0: the next request's answer. */
  async function afterReset(jump: number): Promise<{ readonly swept: boolean; readonly answer: string }> {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deployment();
    const a = await d.start(T0);
    for (let i = 0; i < 3; i += 1) expect((await a.declare(10, 3_600)).status).toBe('held');
    a.wall = T0 + jump;
    const store = a.assembled.journal!.store()!;
    await sweepAdmission(store, { now: a.assembled.gate.now(), limits: everyLimit(undefined), burst: DEFAULT_UNUSED_BURST });
    let left = 0;
    for await (const _ of store.scan(USER_ADMISSION_PREFIX)) left += 1;
    await store.commit({ put: { 'test/flushed': 1 } });
    await a.stop();
    expect((await cli(['journal', 'clock-reset', d.dir, '--yes'], T0 + HOUR)).code).toBe(MCPACK_EXIT.ok);
    const b = await d.start(T0 + HOUR + SECOND);
    const answer = plain(await b.call('declare_intent', { goal: 'pay a note', tools: ['pay'], limits: { pay: { max_calls: 10 } } }));
    await b.stop();
    return { swept: left === 0, answer: answer.startsWith('{') ? (JSON.parse(answer) as { status: string }).status : answer };
  }

  it("the day's above-cap requests still count after a jump of a month, the sweep and the reset", async () => {
    expect(await afterReset(31 * DAY)).toEqual({ swept: false, answer: 'Plan denied.' });
  });

  it('a limit of 2.0: after a jump of more than a month they are gone, as an ended window is', async () => {
    expect(await afterReset(32 * DAY)).toEqual({ swept: true, answer: 'held' });
  });
});

describe('what people did during a clock jump limits them from the reset on, not until the real clock gets to the jump', () => {
  const MINUTE = 60 * SECOND;
  /** The time `clock-reset` runs: ten minutes after T0. */
  const RESET = T0 + 10 * MINUTE;
  const JUMPS = [['an hour', HOUR], ['a day', DAY], ['30 days', 30 * DAY]] as const;

  /** A copy whose clock is `jump` ahead runs `during`; then the real CLI's reset, and a start a second later. */
  async function restarted(d: Deployment, jump: number, during: (copy: Copy) => Promise<void>, newContentKey = false): Promise<Copy> {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const a = await d.start(T0);
    a.wall = T0 + jump;
    await during(a);
    await a.stop();
    expect((await cli(['journal', 'clock-reset', d.dir, '--yes'], RESET)).code).toBe(MCPACK_EXIT.ok);
    return d.start(RESET + SECOND, { newContentKey });
  }

  /** `n` tries, one each `every` ms: `+` for a plan or a hold, `-` for the refusal. */
  async function tries(copy: Copy, n: number, every: number, ask: (copy: Copy) => Promise<string>): Promise<string> {
    let out = '';
    for (let i = 0; i < n; i += 1) {
      copy.wall += every;
      const answer = await ask(copy);
      out += answer.startsWith('{') ? '+' : '-';
      if (out.endsWith('-')) expect(plain(answer)).toMatch(/^(Plan denied|Refused)\.$/);
    }
    return out;
  }
  const ask = (seconds: number, calls = 1) => (copy: Copy): Promise<string> =>
    copy.call('declare_intent', { goal: 'pay a note', tools: ['pay'], limits: { pay: { max_calls: calls } }, expires_in_seconds: seconds });
  const plan = ask(60);
  const aboveCap = ask(60, 10);
  let note = 0;
  const send = (copy: Copy): Promise<string> => copy.call('send', { n: (note += 1) });
  const refusals = (copy: Copy): Readonly<Record<string, number>> => copy.assembled.gate.planMetrics().refusals;

  describe.each(JUMPS)('a jump of %s', (_name, jump) => {
    it.each([
      ['a plan', 1, 'enforce', plan],
      ['ten plans', 10, 'enforce', plan],
      ['twenty plans, every token', 20, 'enforce', plan],
      ['twenty plans on a watch copy', 20, 'watch', plan],
      ['twenty held calls, every token', 20, 'enforce', send],
    ] as const)('the creation rate: after %s the tokens left are there, and refill from the reset on', async (_what, spent, mode, one) => {
      const d = deployment(one === send ? HOLDING : RULEBOOK, mode);
      const b = await restarted(d, jump, async (a) => expect(await tries(a, spent, 0, one)).toBe('+'.repeat(spent)));
      // One token a second, and a second has passed.
      const left = 20 - spent + 1;
      expect(await tries(b, left + 2, 0, one)).toBe(`${'+'.repeat(left)}--`);
      expect(await tries(b, 2, SECOND, one)).toBe('++');
      expect(await tries(b, 4, MINUTE, one)).toBe('++++');
      await b.stop();
    });

    it.each([[''], [', also those a content-key change at that start carries']])('above-cap requests count for a day from the reset, and the limit holds until then%s', async (carried) => {
      const b = await restarted(deployment(), jump, async (a) => expect(await tries(a, 4, 0, aboveCap)).toBe('+++-'), carried !== '');
      expect(await tries(b, 1, 0, aboveCap)).toBe('-');
      b.wall = RESET + DAY - 1;
      expect(await tries(b, 1, 0, aboveCap)).toBe('-');
      expect(refusals(b)).toEqual({ 'plan.above_cap_limit': 2 });
      b.wall = RESET + DAY;
      expect(await tries(b, 4, 0, aboveCap)).toBe('+++-');
      await b.stop();
    });

    it.each(['a waiting request', 'an approved one'])('%s above the caps, made in the jump and ended at a start, gives its place back', async (which) => {
      const d = deployment();
      const b = await restarted(d, jump, async (a) => {
        const [ended] = [await a.declare(10, 3_600), await a.declare(10, 3_600), await a.declare(10, 3_600)];
        if (which === 'an approved one') expect(await a.approve(ended!.hold_id!)).toMatchObject({ ok: true });
        // As an earlier build wrote them: the next start ends them.
        const store = a.assembled.journal!.store()!;
        const content = a.assembled.keys!.content;
        for (const key of [holdKeyOf(content, ended!.hold_id!), planKeyOf(content, ended!.plan_handle!)]) {
          const { value, version } = (await store.get<object>(key, { fresh: true }))!;
          expect(await store.commit({ expect: { [key]: version }, put: { [key]: { ...value, v: 1 } } })).toMatchObject({ ok: true });
        }
      });
      expect(await tries(b, 2, 0, aboveCap)).toBe('+-');
      expect(refusals(b)).toEqual({ 'plan.above_cap_limit': 1 });
      await b.stop();
    });

    it.each([
      ['in the hour the reset ends', 'enforce', 2 * MINUTE],
      ['in an hour that had ended', 'enforce', 2 * HOUR],
      ['in the hour the reset ends, on a watch copy', 'watch', 2 * MINUTE],
    ] as const)('the deployment-wide count: plans that expired %s count no more; one still open does', async (_when, mode, later) => {
      const d = deployment(SMALL, mode);
      const b = await restarted(d, jump, async (a) => {
        expect(await tries(a, 11, 0, plan)).toBe('+'.repeat(11));
        expect(await tries(a, 2, 0, ask(4 * 3_600))).toBe('+-');
        a.wall += later;
        expect(await a.call('ping')).toBe('pong');
      });
      expect(await tries(b, 12, 0, plan)).toBe(`${'+'.repeat(11)}-`);
      expect(refusals(b)).toEqual({ 'plan.deployment_limit': 1 });
      await b.stop();
    });
  });

  it.each(JUMPS.slice(1))('plans that expired unused in a jump of %s are in no burst two hours after the reset', async (_name, jump) => {
    const b = await restarted(deployment(), jump, async (a) => {
      expect(await tries(a, 6, 0, plan)).toBe('++++++');
      // Found unused by the next declare.
      expect(await tries(a, 1, 2 * MINUTE, plan)).toBe('+');
    });
    b.wall = RESET + 2 * HOUR;
    expect(await tries(b, 4, 0, plan)).toBe('++++');
    expect(await tries(b, 1, 2 * MINUTE, plan)).toBe('+');
    expect(b.assembled.gate.planMetrics().unusedBursts).toBe(0);
    await b.stop();
  });
});

describe('FU-07: what a reset leaves as it was (CTO decision 2)', () => {
  it('FU-07: a plan and a hold created during the jump keep their later expiry; the first start after the reset lists them by ID, and an approver can deny the hold', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deployment();
    const a = await d.start(T0);
    // During the jump: a plan for 6 h, and a plan above the cap, held for 6 h.
    a.wall = T0 + DAY;
    const plan = await a.declare(2, 6 * 3_600);
    const held = await a.declare(10, 6 * 3_600);
    expect([plan.status, held.status]).toEqual(['approved', 'held']);
    a.wall = T0 + 2 * HOUR;
    await a.stop();
    expect((await cli(['journal', 'clock-reset', d.dir, '--yes'], T0 + 2 * HOUR)).code).toBe(MCPACK_EXIT.ok);

    const c = await d.start(T0 + 2 * HOUR + SECOND);
    const ids = [(await c.plan(plan.plan_handle!))!.id, (await c.plan(held.plan_handle!))!.id];
    expect(c.log).toHaveLength(2);
    expect(c.log[0]).toBe(clockResetLine(T0 + DAY, T0 + 2 * HOUR + SECOND, 0));
    // Counts and IDs only: no plan's goal or limits, no handle.
    const warning = c.log[1]!;
    expect(warning).toMatch(/^MCPack: warning: 2 plans and 1 hold still open were created during the clock jump/);
    for (const id of [...ids, held.hold_id!]) expect(warning).toContain(id);
    expect(warning).toContain(`by up to ${DAY - 2 * HOUR - SECOND} ms`);
    expect(warning).not.toContain('pay a note');
    expect(warning).not.toContain(plan.plan_handle!);
    // The plan keeps its later expiry (documented); the hold can be denied.
    expect(await c.plan(plan.plan_handle!)).toMatchObject({ status: 'approved', expiresAt: T0 + DAY + 6 * HOUR });
    expect(await c.call('pay', { plan_handle: plan.plan_handle })).toBe('paid');
    const view = await c.assembled.handle.approvals.get(APPROVER, held.hold_id!);
    expect(await c.assembled.handle.approvals.decide(APPROVER, held.hold_id!, { decision: 'deny', statementDigest: view!.statementDigest })).toEqual({
      ok: true,
      status: 'denied',
    });
  });
});

// ── CL-4 ─────────────────────────────────────────────────────────────────────

describe('CL-4: one reset request is processed exactly once', () => {
  /** A journal whose records were written a day ahead, then the request (written in process: offline tools need every copy stopped). */
  async function aheadWithRequest(d: Deployment): Promise<void> {
    const ahead = await d.start(T0 + DAY);
    expect(await ahead.call('ping')).toBe('pong');
    await ahead.stop();
    expect((await cli(['journal', 'clock-reset', d.dir, '--yes'], T0)).code).toBe(MCPACK_EXIT.ok);
  }

  it('CL-4: two copies processing one request at once write one reset record; the other writes nothing more and applies it when it catches up', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deployment();
    // A plan expiring in 6 h, then records a day ahead.
    const ahead = await d.start(T0);
    const plan = await ahead.declare(2, 6 * 3_600);
    ahead.wall = T0 + DAY;
    expect(await ahead.call('ping')).toBe('pong');
    await ahead.stop();
    // Two copies start in the alarm; the request appears afterwards, so both find it pending at once.
    const a = await d.start(T0 + HOUR);
    const b = await d.start(T0 + HOUR);
    expect(a.assembled.gate.clockMetrics().active).toBe(true);
    expect(b.assembled.gate.clockMetrics().active).toBe(true);
    const request: ClockResetRequest = { v: 1, requestedAt: T0 + HOUR, highWater: T0 + DAY, processed: null };
    expect(await a.assembled.journal!.store()!.commit({ put: { [CLOCK_RESET_KEY]: request } })).toEqual({ ok: true });
    await b.assembled.journal!.store()!.catchUp();
    const slots = (copy: Copy): [Assembled, JournalSetup, JournalSlot] => [copy.assembled, copy.assembled.journal!, { store: copy.assembled.journal!.store()! }];
    await Promise.all([applyClockReset(...slots(a)), applyClockReset(...slots(b))]);
    // One reset record and one log line; both copies run on the system clock.
    expect(a.log.length + b.log.length).toBe(1);
    await a.assembled.journal!.store()!.catchUp();
    await b.assembled.journal!.store()!.catchUp();
    for (const copy of [a, b]) {
      expect(copy.assembled.gate.now()).toBe(T0 + HOUR);
      expect(copy.assembled.gate.clockMetrics().active).toBe(false);
    }
    // The plan that had expired at the old mark stays expired on both.
    for (const copy of [a, b]) expect(plain(await copy.call('pay', { plan_handle: plan.plan_handle }))).toBe(PLAN_HINT_TEXTS.expired);
    await a.stop();
    await b.stop();
    const resets = (await clockRecords(d.path)).filter((r) => r.clock.event === 'reset');
    expect(resets).toHaveLength(1);
    // The count is the processing copy's own: in a race the other copy may have moved the plan first (its guarded
    // writes land before the reset record or not at all).
    expect(resets[0]!.clock.expiredAtReset).toBeLessThanOrEqual(1);
    await expectTimesNeverDecrease(d.path);
    expect((await cli(['journal', 'verify', d.dir], T0 + 2 * HOUR)).code).toBe(MCPACK_EXIT.ok);
  });

  it('CL-4: two copies starting at once after a reset request process it exactly once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deployment();
    await aheadWithRequest(d);
    // Without the log seam: the reset's line goes to console.warn, once.
    const [a, b] = await Promise.all([d.start(T0 + SECOND, { seam: false }), d.start(T0 + SECOND, { seam: false })]);
    expect(warn.mock.calls.filter(([line]) => String(line).startsWith('MCPack: clock reset:'))).toHaveLength(1);
    await a!.assembled.journal!.store()!.catchUp();
    await b!.assembled.journal!.store()!.catchUp();
    for (const copy of [a!, b!]) expect(copy.assembled.gate.clockMetrics().active).toBe(false);
    await a!.stop();
    await b!.stop();
    expect((await clockRecords(d.path)).filter((r) => r.clock.event === 'reset')).toHaveLength(1);
  });
});

describe('a clock reset on a disk that stalls: what had expired stays expired', () => {
  const TO = T0 + HOUR;
  /** Three plans, or three plans that wait for an approver, all expired a day later; two copies in the alarm, and the request. */
  async function expired(what: 'plans' | 'holds', raw?: RawFs) {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deployment();
    // The same durable wait for every copy (it is in the fingerprint), long enough for a slow machine to declare in.
    const durableWaitTimeoutMs = 500;
    const before = await d.start(T0, { durableWaitTimeoutMs });
    const declared: { readonly status: string; readonly plan_handle?: string; readonly hold_id?: string }[] = [];
    for (let i = 0; i < 3; i += 1) declared.push(await before.declare(what === 'plans' ? 2 : 10, 6 * 3_600));
    expect(declared.map(({ status }) => status)).toEqual(Array(3).fill(what === 'plans' ? 'approved' : 'held'));
    before.wall = T0 + DAY;
    expect(await before.call('ping')).toBe('pong');
    await before.stop();
    const copy = await d.start(TO, { durableWaitTimeoutMs });
    const other = await d.start(TO, { raw: raw ?? nodeRawFs, durableWaitTimeoutMs });
    const store = copy.assembled.journal!.store()!;
    const request: ClockResetRequest = { v: 1, requestedAt: TO, highWater: T0 + DAY, processed: null };
    // The other copy reads the request once it is written, however long that takes.
    void store.commit({ put: { [CLOCK_RESET_KEY]: request } });
    const theirs = other.assembled.journal!.store()!;
    await vi.waitFor(async () => expect(await theirs.get(CLOCK_RESET_KEY, { fresh: true })).toBeDefined(), { timeout: 30_000 });
    const reset = (ms = 60_000): Promise<void> => applyClockReset(copy.assembled, { ...copy.assembled.journal!, io: { ...copy.assembled.journal!.io, clockResetWaitMs: ms } }, { store });
    /** How many of the three the journal holds as expired, at the request's time. */
    const ended = async (): Promise<number> => {
      let n = 0;
      for (const { plan_handle, hold_id } of declared) {
        if (what === 'plans' ? (await copy.plan(plan_handle!))!.expiresAt <= TO : (await copy.hold(hold_id!))!.status === 'expired') n += 1;
      }
      return n;
    };
    return { d, copy, store, theirs, other, declared, reset, ended };
  }

  // The other copy holds the write lock with its first plan or hold at a disk that doesn't answer, and stops after it. `later`: how long
  // after this copy's first batch was answered `durable_timeout` the disk answers again.
  it.each([
    ['plans', 200],
    ['plans', 3_000],
    ['holds', 200],
    ['holds', 3_000],
  ] as const)('expired %s that only a lost batch would have ended are ended all the same; the disk is back %i ms after a batch timed out', CHILD, async (what, later) => {
    let release!: () => void;
    let reached!: () => void;
    const back = new Promise<void>((resolve) => (release = resolve));
    const atDisk = new Promise<void>((resolve) => (reached = resolve));
    let held = false;
    const raw: RawFs = {
      ...nodeRawFs,
      write: async (...args) => {
        if (held) {
          reached();
          await back;
        }
        return nodeRawFs.write(...args);
      },
    };
    const { copy, store, theirs, other, declared, reset, ended } = await expired(what, raw);
    const first = theirs.commit.bind(theirs);
    vi.spyOn(theirs, 'commit').mockImplementationOnce((batch, options) => {
      held = true;
      return first(batch, options);
    }).mockImplementation(() => new Promise(() => undefined));
    const guard = { key: CLOCK_RESET_KEY, version: (await theirs.get(CLOCK_RESET_KEY))!.version };
    void other.assembled.gate.expireAtMark({ mark: T0 + DAY, to: TO, guard }).catch(() => undefined);
    await atDisk;
    const commit = store.commit.bind(store);
    const sent = vi.spyOn(store, 'commit').mockImplementation(async (batch, options) => {
      const done = await commit(batch, options);
      if (!done.ok && done.conflict === 'durable_timeout') setTimeout(release, later);
      return done;
    });
    await reset();
    expect(sent.mock.calls.length).toBeGreaterThan(3);
    expect(copy.assembled.gate.now()).toBeLessThan(TO + HOUR);
    expect(await ended()).toBe(3);
    for (const { plan_handle, hold_id } of declared) {
      if (what === 'plans') expect(plain(await copy.call('pay', { plan_handle }))).toBe(PLAN_HINT_TEXTS.expired);
      else expect(await copy.approve(hold_id!)).toMatchObject({ ok: false });
    }
  });

  it.each(['plans', 'holds'] as const)("%s: a batch that failed, or isn't known in time, stops the start with nothing sent after it; the next one goes on", CHILD, async (what) => {
    const { d, store, reset, ended } = await expired(what);
    const queued: CommitResult = { ok: false, conflict: 'durable_timeout' };
    const refused = (why: string): string =>
      clockResetRefusal(d.dir, `couldn't be completed (the journal failed while plans and holds, stored answers or sessions were lowered: ${why})`);
    const commit = vi.spyOn(store, 'commit');
    const run = async (answer: (options: CommitOptions) => CommitResult | Promise<CommitResult>, why: string, ms?: number): Promise<void> => {
      commit.mockClear();
      commit.mockImplementation(async (_batch, options) => answer(options!));
      await expect(reset(ms)).rejects.toThrow(refused(why));
      expect(commit).toHaveBeenCalledTimes(1);
    };
    await run(() => queued, "the journal didn't confirm a batch of plans or holds in time", 30);
    await run((options) => (setTimeout(() => options.onLost!('journal_failed'), 10), queued), 'the journal failed');
    await run(() => ({ ok: false, conflict: 'superseded' }), 'the journal refused a batch of plans or holds: superseded');
    await run(() => Promise.reject(new Error('MCPack: fsync EIO.')), 'fsync EIO');
    expect(await ended()).toBe(0);
    commit.mockRestore();
    await reset();
    expect(await ended()).toBe(3);
  });

  it('the last batch of the sweep failed, and there is nothing after it to write: the start stops all the same', async () => {
    const mark = T0 + DAY;
    const copy = await deployment().start(mark);
    const store = copy.assembled.journal!.store()!;
    const answer = resultKeyOf('hold/x');
    const hold = { kind: 'call', status: 'completed', executions: [], resultUntil: mark - HOUR, tombstoneUntil: mark + DAY };
    expect(await store.commit({ put: { 'hold/x': hold, [answer]: 'sealed', ask: 1 } })).toEqual({ ok: true });
    const guard = { key: 'ask', version: (await store.get('ask'))!.version };
    vi.spyOn(store, 'commit').mockResolvedValueOnce({ ok: false, conflict: 'superseded' });
    await expect(copy.assembled.gate.expireAtMark({ mark, to: T0, guard })).rejects.toThrow('the journal refused a batch of plans or holds: superseded');
    expect(await store.get(answer)).toBeDefined();
    await copy.assembled.gate.expireAtMark({ mark, to: T0, guard });
    expect(await store.get(answer)).toBeUndefined();
  });

  it('a hold whose record the journal will never take is left, as every sweep leaves it: the start goes on; a plan is not', async () => {
    for (const what of ['holds', 'plans'] as const) {
      const { store, reset, ended } = await expired(what);
      const commit = store.commit.bind(store);
      vi.spyOn(store, 'commit').mockImplementationOnce(async () => ({ ok: false, conflict: 'record_invalid' })).mockImplementation(commit);
      if (what === 'holds') await reset();
      else await expect(reset()).rejects.toThrow('the journal refused a plan or a count of plans: record_invalid');
      expect(await ended()).toBe(what === 'holds' ? 2 : 0);
    }
  });
});

describe('applyClockReset: what it leaves alone, and what it refuses', () => {
  it('a journal without a request, or with one already processed, starts with nothing to do', async () => {
    const d = deployment();
    const a = await d.start(T0);
    const store = a.assembled.journal!.store()!;
    const slot: JournalSlot = { store };
    await applyClockReset(a.assembled, a.assembled.journal!, slot);
    await store.commit({ put: { [CLOCK_RESET_KEY]: { v: 1, requestedAt: T0, highWater: T0, processed: { at: T0, decisionId: 'clk_x' } } } });
    await applyClockReset(a.assembled, a.assembled.journal!, slot);
    expect(a.log).toEqual([]);
    expect(await clockRecords(d.path)).toEqual([]);
  });

  it("after a durable-wait timeout the start waits for the reset's batch and goes by how it ended; any other refusal stops startup with the journal's answer", async () => {
    const d = deployment();
    const a = await d.start(T0);
    const real = a.assembled.journal!.store()!;
    const pending: ClockResetRequest = { v: 1, requestedAt: T0, highWater: T0, processed: null };
    // `after`: the request's version once the reset's batch was sent.
    const answering = (answer: CommitResult, late?: (options: CommitOptions) => void, after = 7): JournalSlot => ({
      store: Object.assign(Object.create(real) as typeof real, {
        get: vi.fn(async () => ({ version: after, value: pending })).mockResolvedValueOnce({ version: 7, value: pending }),
        commit: async (_batch: CommitBatch, options: CommitOptions) => {
          if (late !== undefined) setTimeout(() => late(options), 20);
          return answer;
        },
      }),
    });
    const queued: CommitResult = { ok: false, conflict: 'durable_timeout' };
    const journal = a.assembled.journal!;
    // Another copy processed the request first.
    const lost = (options: CommitOptions): void => options.onLost!(`version:${CLOCK_RESET_KEY}`);
    await applyClockReset(a.assembled, journal, answering(queued, lost, 8));
    expect(a.log).toEqual([]);
    await applyClockReset(a.assembled, journal, answering(queued, (options) => options.onLate!()));
    expect(a.log).toEqual([clockResetLine(T0, T0, 0)]);
    const refused = (why: string): string => clockResetRefusal(d.dir, `couldn't be recorded (${why})`);
    await expect(applyClockReset(a.assembled, journal, answering(queued, (options) => options.onLost!('journal_failed')))).rejects.toThrow(refused('the journal failed'));
    await expect(applyClockReset(a.assembled, journal, answering(queued, (options) => options.onLost!('superseded')))).rejects.toThrow(refused('the journal refused it: superseded'));
    await expect(applyClockReset(a.assembled, { ...journal, io: { ...journal.io, clockResetWaitMs: 30 } }, answering(queued))).rejects.toThrow(refused("the journal didn't confirm it in time"));
    // The same conflict while the request still waits: the batch fell with an earlier one of this start, and nobody has reset anything.
    await expect(applyClockReset(a.assembled, journal, answering(queued, lost))).rejects.toThrow(refused('another copy that started at the same time wrote first'));
    // CTO decision 4: what asked for the reset, what failed, and the next step.
    await expect(applyClockReset(a.assembled, a.assembled.journal!, answering({ ok: false, conflict: 'record_invalid' }))).rejects.toThrow(
      `MCPack: the clock reset requested with mcpack journal clock-reset couldn't be recorded (the journal refused it: record_invalid), so the gate won't start. ` +
        `Check the journal with mcpack journal verify ${d.dir}, then start again.`,
    );
  });

  it('a journal failure while recording the reset, or while expiring at the old time, stops startup naming the step, the cause and the next step', async () => {
    const d = deployment();
    const a = await d.start(T0);
    const real = a.assembled.journal!.store()!;
    const pending: ClockResetRequest = { v: 1, requestedAt: T0, highWater: T0, processed: null };
    const failing: JournalSlot = {
      store: Object.assign(Object.create(real) as typeof real, {
        get: async () => ({ version: 7, value: pending }),
        commit: async () => {
          throw new Error('MCPack: the journal failed: fsync EIO.');
        },
      }),
    };
    const recorded = await applyClockReset(a.assembled, a.assembled.journal!, failing).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(recorded?.message).toBe(
      `MCPack: the clock reset requested with mcpack journal clock-reset couldn't be recorded (the journal failed: the journal failed: fsync EIO), ` +
        `so the gate won't start. Check the journal with mcpack journal verify ${d.dir}, then start again.`,
    );
    expect((recorded?.cause as Error).message).toBe('MCPack: the journal failed: fsync EIO.');
    const gate = { ...a.assembled.gate, expireAtMark: () => Promise.reject('the disk is gone') };
    await expect(applyClockReset({ ...a.assembled, gate }, a.assembled.journal!, failing)).rejects.toThrow(
      `MCPack: the clock reset requested with mcpack journal clock-reset couldn't be completed (the journal failed while plans and holds, stored answers ` +
        `or sessions were lowered: the disk is gone), so the gate won't start. Check the journal with mcpack journal verify ${d.dir}, then start again.`,
    );
  });

  it('the refusal quotes a journal directory that is not one plain shell word', () => {
    expect(clockResetRefusal("/var/lib/it's here", "couldn't be recorded (x)")).toContain(`mcpack journal verify '/var/lib/it'\\''s here', then start again.`);
  });

  it('the jump warning: counts and IDs only, at most 20 of each kind, in the singular for one; nothing when nothing was created during the jump', () => {
    expect(clockJumpWarning(T0, HOUR, { plans: [], holds: [] })).toBeUndefined();
    expect(clockJumpWarning(T0, HOUR, { plans: ['plan_a'], holds: [] })).toBe(
      `MCPack: warning: 1 plan still open was created during the clock jump (after ${new Date(T0).toISOString()}), so it expires later than its ` +
        `lifetime allowed, by up to ${HOUR} ms: plans plan_a. Approved plans stay usable until they expire.`,
    );
    expect(clockJumpWarning(T0, HOUR, { plans: [], holds: ['hold_a', 'hold_b'] })).toBe(
      `MCPack: warning: 2 holds still open were created during the clock jump (after ${new Date(T0).toISOString()}), so they expire later than their ` +
        `lifetime allowed, by up to ${HOUR} ms: holds hold_a, hold_b. An approver can deny a hold that shouldn't stay open (mcpack-approve deny <hold>).`,
    );
    const many = Array.from({ length: 25 }, (_, i) => `plan_${i}`);
    const line = clockJumpWarning(T0, HOUR, { plans: many, holds: ['hold_a'] })!;
    expect(line).toContain('25 plans and 1 hold still open were created');
    expect(line).toContain(`plans ${many.slice(0, 20).join(', ')} and 5 more; holds hold_a.`);
    expect(line).not.toContain('plan_20');
  });

  it("the operator line names the old time, the step and the count, in the singular for one", () => {
    expect(clockResetLine(T0 + DAY, T0, 1)).toBe(
      `MCPack: clock reset: the gate's time was ${new Date(T0 + DAY).toISOString()}, ${DAY} ms ahead of the time it resets to ` +
        `(${new Date(T0).toISOString()}). 1 plan or hold that had expired by then stay expired; the gate's time is the system clock again.`,
    );
    expect(clockResetLine(T0, T0 + 5, 0)).toContain('0 ms ahead');
  });
});

// ── CL-3 and the command ─────────────────────────────────────────────────────

/** A journal written a day ahead (by the builder: a checkpoint, a writer record, a state record), in a fresh directory. */
function aheadJournal(): { readonly dir: string; readonly path: string; readonly bytes: Uint8Array; readonly b: JournalBuilder } {
  const dir = freshDir('j');
  const b = new JournalBuilder({ time: T0 });
  b.add([firstCheckpoint(), writerRecord(1)]);
  b.add([stateRecord('k/one', 1)], { time: T0 + DAY });
  const path = join(dir, 'journal');
  return { dir, path, bytes: b.writeTo(path), b };
}

/** A child process holding the journal's presence lock shared, as a running copy does (cli-mcpack.test.ts's holder). */
const HOLDER = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA busy_timeout = 0');
db.exec('CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY CHECK (id = 1), v INTEGER NOT NULL); INSERT OR IGNORE INTO lock (id, v) VALUES (1, 0);');
db.exec('BEGIN');
db.prepare('SELECT v FROM lock WHERE id = 1').get();
process.stdout.write('held\\n');
setInterval(() => {}, 60000);
`;

async function holdPresence(dir: string): Promise<ChildProcess> {
  await prepareJournalDir(dir, { fileOps: createFileOps() });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', HOLDER, join(dir, 'locks', 'presence.lock')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise<void>((done) => child.once('exit', () => done()));
  cleanups.push(async () => {
    child.kill();
    await exited;
  });
  await new Promise<void>((done, fail) => {
    child.stdout!.once('data', () => done());
    child.once('exit', (code) => fail(new Error(`the lock holder exited (${String(code)})`)));
  });
  return child;
}

describe('CL-3: mcpack journal clock-reset needs every copy stopped and a "yes"', () => {
  it('CL-3: exits 1 while a copy holds the presence lock, changing nothing; once it is gone the request is recorded', CHILD, async () => {
    const { dir, path, bytes } = aheadJournal();
    const holder = await holdPresence(dir);
    expect(await cli(['journal', 'clock-reset', dir, '--yes'], T0 + HOUR)).toEqual({ code: MCPACK_EXIT.refused, stdout: '', stderr: `mcpack: ${COPY_RUNNING}\n` });
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    const gone = new Promise((done) => holder.once('exit', done));
    holder.kill();
    await gone;
    expect((await cli(['journal', 'clock-reset', dir, '--yes'], T0 + HOUR)).code).toBe(MCPACK_EXIT.ok);
  });

  it('CL-3: without --yes and with no terminal (no stdin, or a pipe), exits 1 before reading anything', async () => {
    const dir = join(ROOT, `absent${++dirs}`);
    for (const stdin of [undefined, input('yes\n', false)]) {
      expect(await cli(['journal', 'clock-reset', dir], T0, stdin)).toEqual({ code: MCPACK_EXIT.refused, stdout: '', stderr: `mcpack: ${noConfirmation('clock-reset')}\n` });
    }
  });

  it('CL-3: on a terminal, only "yes" goes ahead; "no" and end of input change nothing', async () => {
    const { dir, path, bytes } = aheadJournal();
    for (const typed of ['no\n', null]) {
      const run = await cli(['journal', 'clock-reset', dir], T0 + HOUR, input(typed, true));
      expect(run.code).toBe(MCPACK_EXIT.refused);
      expect(run.stderr).toContain('Record the clock reset? Type "yes" to go ahead: mcpack: not confirmed; nothing was changed');
      expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    }
    expect((await cli(['journal', 'clock-reset', dir], T0 + HOUR, input(' yes \n', true))).code).toBe(MCPACK_EXIT.ok);
  });
});

describe('mcpack journal clock-reset: the request, and its refusals', () => {
  it('records the request as one batch under writer 0 at the gate time (the old mark), and prints both times', async () => {
    const { dir, path, b } = aheadJournal();
    const run = await cli(['journal', 'clock-reset', dir, '--yes'], T0 + HOUR);
    const head = b.chain.headSeq + 1;
    expect(run).toEqual({
      code: MCPACK_EXIT.ok,
      stdout:
        `The gate's time (the journal's high-water mark): ${new Date(T0 + DAY).toISOString()} (${T0 + DAY}).\n` +
        `The system clock: ${new Date(T0 + HOUR).toISOString()} (${T0 + HOUR}), ${(DAY - HOUR).toLocaleString('en-US')} ms behind.\n` +
        `The next copy to start expires every plan and hold that had expired by ${new Date(T0 + DAY).toISOString()}, records the reset, ` +
        "and from then on every copy's gate time is the system clock again.\n" +
        `Recorded: a clock reset request at seq ${head} (under the offline tools' writer 0). Start the gate again: the first copy to start performs the reset.\n`,
      stderr: '',
    });
    const batches = await batchesOf(path);
    const last = batches.at(-1)!;
    expect(last.header).toMatchObject({ writer: OFFLINE_WRITER, firstSeq: head, count: 1, time: T0 + DAY });
    expect(last.records[0]).toMatchObject({ kind: 'state', key: CLOCK_RESET_KEY, value: { v: 1, requestedAt: T0 + HOUR, highWater: T0 + DAY, processed: null } });
    // A second request overwrites the first (no copy has run in between).
    expect((await cli(['journal', 'clock-reset', dir, '--yes'], T0 + 2 * HOUR)).code).toBe(MCPACK_EXIT.ok);
    expect((await batchesOf(path)).at(-1)!.records[0]).toMatchObject({ value: { requestedAt: T0 + 2 * HOUR } });
  });

  it('refuses (1) when the system clock is not behind, the journal is empty or ends in an incomplete batch; (3) a damaged journal; (4) no directory or journal', async () => {
    const { dir, path, bytes, b } = aheadJournal();
    expect(await cli(['journal', 'clock-reset', dir, '--yes'], T0 + DAY)).toEqual({
      code: MCPACK_EXIT.refused,
      stdout: `The gate's time (the journal's high-water mark): ${new Date(T0 + DAY).toISOString()} (${T0 + DAY}).\nThe system clock: ${new Date(T0 + DAY).toISOString()} (${T0 + DAY}).\n`,
      stderr: `mcpack: ${NOTHING_TO_RESET}\n`,
    });
    // An incomplete last batch (a write in progress, or a torn tail the next start repairs).
    const torn = encodeBatch({ writer: 1, firstSeq: b.chain.headSeq + 1, time: T0 + DAY, frames: [Buffer.from('{"v":0}')] });
    writeFileSync(path, Buffer.concat([bytes, torn.subarray(0, torn.length - 3)]));
    const tail = await cli(['journal', 'clock-reset', dir, '--yes'], T0);
    expect(tail.code).toBe(MCPACK_EXIT.refused);
    expect(tail.stderr).toBe(
      `mcpack: the journal ends in an incomplete batch (${torn.length - 3} bytes at byte offset ${bytes.length}), which the next start repairs: ` +
        'start one copy and stop it, then run this again; nothing was changed\n',
    );
    // Damage: a byte flipped in the last batch, with a valid batch after it.
    const damaged = aheadJournal();
    damaged.b.add([stateRecord('k/two', 2)], { time: T0 + DAY });
    writeFileSync(damaged.path, flipByte(damaged.b.bytes(), damaged.b.batches[1]!.offset + HEADER_BYTES + 5));
    const run = await cli(['journal', 'clock-reset', damaged.dir, '--yes'], T0);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    expect(run.stderr).toMatch(new RegExp(`^mcpack: the journal is damaged at byte offset ${damaged.b.batches[1]!.offset}: .*Recover it first \\(mcpack journal verify .*\\); nothing was changed\\n$`));
    // Empty, missing.
    const empty = freshDir('e');
    writeFileSync(join(empty, 'journal'), new Uint8Array(0), { mode: 0o600 });
    expect(await cli(['journal', 'clock-reset', empty, '--yes'], T0)).toMatchObject({
      code: MCPACK_EXIT.refused,
      stderr: 'mcpack: the journal is empty, so there is no gate time to reset; nothing was changed\n',
    });
    const nothing = freshDir('n');
    expect(await cli(['journal', 'clock-reset', nothing, '--yes'], T0)).toMatchObject({ code: MCPACK_EXIT.io, stderr: `mcpack: there is no journal at ${join(nothing, 'journal')}\n` });
    expect((await cli(['journal', 'clock-reset', join(ROOT, 'no-such-dir'), '--yes'], T0)).code).toBe(MCPACK_EXIT.io);
  });

  it('is in --help; --yes is its only option and the directory its one operand', async () => {
    expect(MCPACK_USAGE).toContain('journal clock-reset <dir> [--yes]');
    expect(await cli(['journal', 'clock-reset', ROOT, '--json'], T0)).toMatchObject({ code: MCPACK_EXIT.usage, stderr: 'mcpack: --json does not apply to journal clock-reset (see mcpack --help)\n' });
    expect(await cli(['journal', 'clock-reset'], T0)).toMatchObject({ code: MCPACK_EXIT.usage, stderr: 'mcpack: journal clock-reset takes one journal directory (see mcpack --help)\n' });
  });
});

// ── Offline batches after a reset ────────────────────────────────────────────

describe("offline batches after a clock reset carry the lowered time (readChain's mark)", () => {
  /** A journal a day ahead, then a reset to T0 + 1 h (in a batch carrying the old mark), then a batch at T0 + 1 h + 5 s. */
  function afterReset(): { readonly dir: string; readonly path: string; readonly b: JournalBuilder } {
    const dir = freshDir('r');
    const b = new JournalBuilder({ time: T0 });
    b.add([firstCheckpoint(), writerRecord(1)]);
    b.add([stateRecord('k/ahead', 1)], { time: T0 + DAY });
    b.add([gateRecord('clock', { clock: { event: 'reset', wall: T0 + HOUR, highWater: T0 + DAY, stepMs: DAY - HOUR, expiredAtReset: 0 } }, T0 + DAY)], { time: T0 + DAY });
    b.add([stateRecord('k/after', 2)], { time: T0 + HOUR + 5 * SECOND });
    const path = join(dir, 'journal');
    b.writeTo(path);
    return { dir, path, b };
  }

  it("readChain's mark is the highest header time since the last reset, which lowers it to the reset's time", async () => {
    const { path, b } = afterReset();
    const ops = createFileOps();
    const fd = await ops.open(path, 'r');
    try {
      const at = (n: number): number => b.batches[n]!.offset + b.batches[n]!.length;
      expect((await readChain(ops, fd, 0)).mark).toBeNull();
      expect((await readChain(ops, fd, at(1))).mark).toBe(T0 + DAY);
      expect((await readChain(ops, fd, at(2))).mark).toBe(T0 + HOUR);
      expect((await readChain(ops, fd, at(3))).mark).toBe(T0 + HOUR + 5 * SECOND);
    } finally {
      await ops.close(fd);
    }
    expect(offlineTime(T0 + 0.5, null)).toBe(T0);
    expect(offlineTime(T0, T0 + 1)).toBe(T0 + 1);
  });

  it('clock-reset after a reset compares the system clock with the lowered mark, and stamps it, never the old one', async () => {
    const { dir, path } = afterReset();
    expect((await cli(['journal', 'clock-reset', dir, '--yes'], T0 + HOUR + 6 * SECOND)).stderr).toBe(`mcpack: ${NOTHING_TO_RESET}\n`);
    expect((await cli(['journal', 'clock-reset', dir, '--yes'], T0 + HOUR)).code).toBe(MCPACK_EXIT.ok);
    expect((await batchesOf(path)).at(-1)!.header.time).toBe(T0 + HOUR + 5 * SECOND);
  });

  it("accept-truncation after a reset writes its gap at the system clock's time, not the old mark", async () => {
    const { dir, path, b } = afterReset();
    b.add([stateRecord('k/more', 3)], { time: T0 + HOUR + 6 * SECOND });
    b.add([stateRecord('k/last', 4)], { time: T0 + HOUR + 7 * SECOND });
    const target = b.batches[4]!;
    writeFileSync(path, flipByte(b.bytes(), target.offset + HEADER_BYTES + 5));
    const refusal = await recover(path, createFileOps()).then(
      () => {
        throw new Error('expected a refusal');
      },
      (error: unknown) => error as JournalDamagedError,
    );
    expect(refusal).toBeInstanceOf(JournalDamagedError);
    const line = refusal.message.split('\n').find((l) => l.trim().startsWith('mcpack journal accept-truncation '))!;
    const run = await cli([...line.trim().split(' ').slice(1), '--yes'], T0 + 2 * HOUR);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    const gap = (await batchesOf(path)).at(-1)!;
    expect(gap.header).toMatchObject({ writer: OFFLINE_WRITER, time: T0 + 2 * HOUR });
    expect(gap.records[0]).toMatchObject({ kind: 'evidence', record: { phase: 'gap', ts: T0 + 2 * HOUR } });
  });
});

// ── CL-1 at close: a clock record decided while an earlier one is still being written ──

describe('a clock record the gate logged is in the journal after a clean shutdown (CL-1, CTO follow-up)', () => {
  it('cleared is logged while raised still waits in fsync; the copy then shuts down cleanly: the journal holds raised and cleared', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fault = faultFs();
    const d = deployment();
    const a = await d.start(T0, { raw: fault.raw });
    const store = a.assembled.journal!.store()!;
    // Every fsync waits from now on; `entered` once a flush waits in one.
    const gate = { open: (): void => undefined, entered: (): void => undefined };
    const opened = new Promise<void>((resolve) => (gate.open = resolve));
    const entered = new Promise<void>((resolve) => (gate.entered = resolve));
    let holding = true;
    fault.before('fsync', () => {
      if (!holding) return undefined;
      gate.entered();
      return opened;
    });
    // The system clock steps 60 s back: the alarm is raised and logged; its record's flush waits in fsync.
    a.wall = T0 - 60_000;
    expect(a.assembled.gate.clockMetrics()).toMatchObject({ alarms: 1, active: true });
    await entered;
    // It catches up: the alarm clears and is logged; its record waits behind raised in the gate's order.
    a.wall = T0;
    expect(a.assembled.gate.clockMetrics()).toMatchObject({ alarms: 1, active: false });
    expect(warn.mock.calls.map(([line]) => String(line).slice(0, 34))).toEqual(['MCPack: clock alarm: the system cl', 'MCPack: clock alarm cleared: the s']);
    // A clean shutdown starts while raised is still in fsync; the disk answers once the store is closing. 20-11a:
    // with no time for a final drain (its flush would wait in that fsync until the drain deadline).
    a.assembled.handle.destroy({ timeoutMs: 0 });
    const closing = a.assembled.journal!.close();
    await vi.waitFor(() => expect(store.get('probe')).rejects.toThrow('the state store is closed'));
    holding = false;
    gate.open();
    await closing;
    expect((await clockRecords(d.path)).map((r) => r.clock.event)).toEqual(['raised', 'cleared']);
    expect(a.assembled.gate.clockMetrics().recordsLost).toBe(0);
    expect(a.log.filter((line) => line.includes('clock alarm record'))).toEqual([]);
  });

  it('with the journal in the failed state at shutdown, the record waiting for its retry is not tried: counted, and logged once on stderr', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fault = faultFs();
    const d = deployment();
    // Without the log seam: the line goes to stderr (console.error).
    const a = await d.start(T0, { raw: fault.raw, seam: false });
    // An fsync error puts the journal in the failed state.
    fault.fail('fsync', 'EIO');
    expect(await a.call('ping')).toMatch(/^Refused\./);
    expect(a.assembled.journal!.store()!.journalMetrics().state).toBe('failed');
    // The alarm is raised; its record can't be written and waits for its retry.
    a.wall = T0 - 60_000;
    expect(a.assembled.gate.clockMetrics()).toMatchObject({ alarms: 1, active: true });
    await settle();
    a.assembled.handle.destroy();
    await a.assembled.journal!.close();
    expect(stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('clock alarm record'))).toEqual([clockRecordsLostLine(1, 'failed', 2_000)]);
    expect(a.assembled.gate.clockMetrics().recordsLost).toBe(1);
  });

  it('the shutdown line: how many, and why, in the singular for one', () => {
    expect(clockRecordsLostLine(1, 'failed', 2_000)).toBe(
      'MCPack: at shutdown, 1 clock alarm record couldn\'t be written to the journal (the journal is in the failed state).',
    );
    expect(clockRecordsLostLine(2, 'timeout', 2_000)).toBe(
      "MCPack: at shutdown, 2 clock alarm records couldn't be written to the journal (the journal didn't confirm them within 2000 ms).",
    );
    expect(clockRecordsLostLine(1, 'refused', 100)).toBe("MCPack: at shutdown, 1 clock alarm record couldn't be written to the journal (the journal refused it).");
  });
});

// ── CL-4 follow-up: can a copy that doesn't perform the reset decide a plan-gated call before the moves? ──

describe("CL-4 follow-up (CTO hypothesis): a copy can't pay with a plan that had expired at the old mark while another copy's expiry moves aren't in the journal", () => {
  /** A plan of 6 h declared at T0, then records a day ahead, then the reset request (system clock T0 + 1 h). */
  async function aheadWithPlanAndRequest(d: Deployment): Promise<string> {
    const z = await d.start(T0, { durableWaitTimeoutMs: 60_000 });
    const declared = await z.declare(2, 6 * 3_600);
    expect(declared.status).toBe('approved');
    z.wall = T0 + DAY;
    expect(await z.call('ping')).toBe('pong');
    await z.stop();
    expect((await cli(['journal', 'clock-reset', d.dir, '--yes'], T0 + HOUR)).code).toBe(MCPACK_EXIT.ok);
    return declared.plan_handle!;
  }

  it('H1: A takes the reset and is held before its moves reach the journal; B, starting in that window, finds the request pending, performs the reset itself, and refuses the plan as expired', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deployment();
    const handle = await aheadWithPlanAndRequest(d);
    // A: its startup batch is written, then every write waits at the lock (its moves, its reset).
    const held = new WriteGate(1);
    const starting = d.start(T0 + HOUR, { writes: held, durableWaitTimeoutMs: 60_000 });
    await held.blocked;
    // A has taken the reset: its own view shows the plan moved, from its queued (not yet written) batch.
    // B starts in the window and serves.
    const b = await d.start(T0 + HOUR + SECOND, { durableWaitTimeoutMs: 60_000 });
    expect(b.log).toHaveLength(1);
    expect(b.log[0]).toMatch(/^MCPack: clock reset: /);
    expect(b.assembled.gate.clockMetrics().active).toBe(false);
    expect(plain(await b.call('pay', { plan_handle: handle }))).toBe(PLAN_HINT_TEXTS.expired);
    // A, released: its moves and reset are refused (the request was processed), and it runs on the system clock.
    held.resume();
    const a = await starting;
    expect(a.log).toEqual([]);
    await a.assembled.journal!.store()!.catchUp();
    expect(a.assembled.gate.clockMetrics().active).toBe(false);
    expect(plain(await a.call('pay', { plan_handle: handle }))).toBe(PLAN_HINT_TEXTS.expired);
    await a.stop();
    await b.stop();
    expect((await clockRecords(d.path)).filter((r) => r.clock.event === 'reset')).toHaveLength(1);
    expect((await cli(['journal', 'verify', d.dir], T0 + 2 * HOUR)).code).toBe(MCPACK_EXIT.ok);
  });

  it("H2: B is already serving when A takes the reset; while A's moves are held, B refuses the plan-gated call (clock alarm), and once they land B refuses it as expired", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deployment();
    // The plan and the day-ahead records, without a request yet.
    const z = await d.start(T0, { durableWaitTimeoutMs: 60_000 });
    const declared = await z.declare(2, 6 * 3_600);
    z.wall = T0 + DAY;
    expect(await z.call('ping')).toBe('pong');
    await z.stop();
    // B serves on the true clock: the journal is a day ahead, so B is in the clock alarm.
    const b = await d.start(T0 + HOUR, { durableWaitTimeoutMs: 60_000 });
    expect(b.assembled.gate.clockMetrics().active).toBe(true);
    // A starts and serves; the request appears (written in process: offline tools need every copy stopped), and A
    // processes it with every write held from then on: its moves and its reset wait at the lock.
    const held = new WriteGate(null);
    const a = await d.start(T0 + HOUR, { writes: held, durableWaitTimeoutMs: 60_000 });
    const request: ClockResetRequest = { v: 1, requestedAt: T0 + HOUR, highWater: T0 + DAY, processed: null };
    expect(await a.assembled.journal!.store()!.commit({ put: { [CLOCK_RESET_KEY]: request } })).toEqual({ ok: true });
    held.pause();
    const resetting = applyClockReset(a.assembled, a.assembled.journal!, { store: a.assembled.journal!.store()! });
    await held.blocked;
    // The window: B has read the request (a fresh read), A's moves aren't in the journal. B decides nothing plan-gated.
    await b.assembled.journal!.store()!.catchUp();
    expect(plain(await b.call('pay', { plan_handle: declared.plan_handle }))).toBe(CLOCK_UNAVAILABLE_TEXT);
    // A's moves and reset land; B reads them and refuses the plan as expired.
    held.resume();
    await resetting;
    await b.assembled.journal!.store()!.catchUp();
    expect(b.assembled.gate.clockMetrics().active).toBe(false);
    expect(plain(await b.call('pay', { plan_handle: declared.plan_handle }))).toBe(PLAN_HINT_TEXTS.expired);
    expect(plain(await a.call('pay', { plan_handle: declared.plan_handle }))).toBe(PLAN_HINT_TEXTS.expired);
    await a.stop();
    await b.stop();
  });
});

// ── CL-4 follow-up 2: a backward step of the system clock between two copies' readings (WSL2 steps 2.6 s) ──

describe('CL-4 follow-up 2: two copies process one reset while the system clock steps back 2.6 s', () => {
  /** Where the system clock steps back in the sequence (null: it only moves forward). */
  type StepAt = 'after the request' | 'before Y takes the reset' | "between Y and X's moves" | "between X's moves and Y's reset" | 'after the reset' | null;

  /**
   * Two copies on one machine (one system clock, which both read) process one reset request: Y takes it first and
   * waits at the write lock; X runs its own reset until its plan move is in the journal, then waits; Y writes the
   * reset record; X is released. The system clock reads R (the request's time), then R + 1 s (Y takes the reset),
   * R + 1.5 s (X), R + 2 s (Y finishes, then the calls), and steps back 2.6 s at `step`.
   */
  async function twoCopies(step: StepAt) {
    const d = deployment();
    const z = await d.start(T0, { durableWaitTimeoutMs: 60_000 });
    const declared = await z.declare(2, 6 * 3_600);
    expect(declared.status).toBe('approved');
    z.wall = T0 + DAY;
    expect(await z.call('ping')).toBe('pong');
    await z.stop();
    const R = T0 + HOUR + 10 * SECOND;
    let back = 0;
    const yWrites = new WriteGate(null);
    // X's writes wait once its plan move is on disk: the plan's key once more in the journal than before the reset.
    const plan = { key: '', base: 0 };
    const mentions = (): number => readFileSync(d.path, 'latin1').split(`"key":"${plan.key}"`).length - 1;
    const xWrites = new WriteGate(null, () => plan.key !== '' && mentions() > plan.base);
    const x = await d.start(R, { writes: xWrites, durableWaitTimeoutMs: 60_000 });
    const y = await d.start(R, { writes: yWrites, durableWaitTimeoutMs: 60_000 });
    plan.key = planKeyOf(x.assembled.keys!.content, declared.plan_handle!);
    plan.base = mentions();
    const system = (at: number): void => {
      x.wall = at - back;
      y.wall = at - back;
    };
    const stepHere = (at: StepAt): void => {
      if (step === at) back = 2_600;
    };
    // The request, at R (written in process: offline tools need every copy stopped); both copies see it pending.
    system(R);
    const request: ClockResetRequest = { v: 1, requestedAt: R, highWater: T0 + DAY, processed: null };
    expect(await x.assembled.journal!.store()!.commit({ put: { [CLOCK_RESET_KEY]: request } })).toEqual({ ok: true });
    await y.assembled.journal!.store()!.catchUp();
    // Both copies are in the alarm (the journal is a day ahead): one alarm each so far.
    const alarmsBefore = [x, y].map((copy) => copy.assembled.gate.clockMetrics().alarms);
    stepHere('after the request');
    stepHere('before Y takes the reset');
    // R + 1 s: Y takes the reset; its moves wait at the lock.
    system(R + SECOND);
    yWrites.pause();
    const yResetting = applyClockReset(y.assembled, y.assembled.journal!, { store: y.assembled.journal!.store()! });
    await yWrites.blocked;
    stepHere("between Y and X's moves");
    // R + 1.5 s: X takes it too; its plan move lands, then its writes wait.
    system(R + 1_500);
    const xResetting = applyClockReset(x.assembled, x.assembled.journal!, { store: x.assembled.journal!.store()! });
    await xWrites.blocked;
    stepHere("between X's moves and Y's reset");
    // R + 2 s: Y goes on (its plan move fails on the plan's version) and writes the reset; then X goes on.
    system(R + 2 * SECOND);
    yWrites.resume();
    await yResetting;
    xWrites.resume();
    await xResetting;
    stepHere('after the reset');
    system(R + 2 * SECOND);
    for (const copy of [x, y]) await copy.assembled.journal!.store()!.catchUp();
    return { d, x, y, R, handle: declared.plan_handle!, alarmsBefore };
  }

  it.each<StepAt>([
    'after the request',
    'before Y takes the reset',
    "between Y and X's moves",
    "between X's moves and Y's reset",
    'after the reset',
    null,
  ])('a 2.6 s backward step %s: no copy pays with the plan, no copy is in the clock alarm, the plan expires at the request\'s time', async (step) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { d, x, y, R, handle, alarmsBefore } = await twoCopies(step);
    expect(alarmsBefore).toEqual([1, 1]);
    for (const copy of [y, x]) {
      // No false alarm: a clock up to 2.6 s behind the reset's time is within the 5 s tolerance; no new alarm is raised.
      expect(copy.assembled.gate.clockMetrics()).toMatchObject({ active: false, alarms: 1 });
      expect(plain(await copy.call('pay', { plan_handle: handle }))).toBe(PLAN_HINT_TEXTS.expired);
      expect(copy.assembled.gate.now()).toBeGreaterThanOrEqual(R);
    }
    // One reset, by Y, at a time no earlier than the request's; X's plan move (to the request's time) stands.
    const resets = (await clockRecords(d.path)).filter((r) => r.clock.event === 'reset');
    expect(resets).toHaveLength(1);
    expect(resets[0]!.clock.wall).toBeGreaterThanOrEqual(R);
    expect(await x.plan(handle)).toMatchObject({ expiresAt: R });
    await x.stop();
    await y.stop();
    expect((await cli(['journal', 'verify', d.dir], R + HOUR)).code).toBe(MCPACK_EXIT.ok);
  });
});
