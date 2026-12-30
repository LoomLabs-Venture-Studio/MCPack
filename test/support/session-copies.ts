/**
 * Copies of one deployment with sessions in use, for `test/session-order.test.ts` (21C contracts §2.4): the pipeline
 * and its quotas over the journal's file store, without a gate. What the response hook found is given with each call.
 * `test/session-runs.test.ts` puts a whole gate on the same store.
 *
 * **The file is the judge.** Each time a tool starts and each time a caller is answered, the journal's bytes that an
 * `fsync` has covered by then are kept. `judge` opens each of those as a crash at that instant would leave it, and says
 * what a restart finds.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StrictSchema } from '../../src/canonical.js';
import type { GateMode, Principal, RiskEngine } from '../../src/contracts.js';
import { prepareJournalDir } from '../../src/journal/dir.js';
import { createFileStateStore, JOURNAL_FILE } from '../../src/journal/file-store.js';
import type { FileStateStore } from '../../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../../src/journal/fileops.js';
import { ANSWER_WAIT_MS, createQuotas } from '../../src/pipeline/reserve.js';
import type { SessionUse } from '../../src/pipeline/reserve.js';
import { createPipeline } from '../../src/pipeline/stages.js';
import type { PipelineOutcome, ReserveOutcome, Settlement } from '../../src/pipeline/stages.js';
import { normaliseRulebook, policyHash } from '../../src/rulebook/validate.js';
import type { Rulebook } from '../../src/rulebook/types.js';
import type { SessionRecord } from '../../src/session/record.js';
import { sessionNames } from '../../src/session/store.js';
import { createGateClock } from '../../src/state/memory-store.js';
import type { CommitBatch, CommitOptions } from '../../src/state/store.js';
import { snapshotRoleConfig } from '../../src/roles.js';
import type { ToolDefinition } from '../../src/types.js';
import { textOf } from './counting-upstream.js';
import { ALICE, key, lockTable, ring, T0 } from './journal-gate.js';

const SCHEMA: StrictSchema = { type: 'object', properties: { q: { type: 'string' } } };
export const TOOLS = ['read_crm', 'read_mail', 'send_email'] as const;
const RULEBOOK = {
  version: 1,
  planApproverRole: 'finance',
  planCaps: {},
  rollingCaps: [{ id: 'reads-day', tools: ['read_crm'], windowSeconds: 86_400, calls: 1_000 }],
  tools: {
    read_crm: { needsPlan: false, effect: 'read', sideEffects: 'none', dataClasses: ['customer'], handlerTimeoutMs: 86_400_000 },
    read_mail: { needsPlan: false, effect: 'read', sideEffects: 'none', dataClasses: ['mail'], handlerTimeoutMs: 86_400_000 },
    send_email: { needsPlan: false, effect: 'send', sideEffects: 'once', handlerTimeoutMs: 86_400_000 },
  },
} as unknown as Rulebook;
export const keys = { content: ring(key('c1')), principal: ring(key('p1')) };
export const WITHHELD = "The call ran, but MCPack couldn't confirm that its answer was recorded, so the answer isn't shown.";

/** Where a flush of the journal, or the commit before it, can stop. */
export type Point = 'before the queue' | 'before the append' | 'between append and flush' | 'after the flush';
export const POINTS: readonly Point[] = ['before the queue', 'before the append', 'between append and flush', 'after the flush'];

interface Stop {
  readonly point: Point;
  /** Ends the stop; with `fail`, as a disk error. */
  readonly over: Promise<'go on' | 'fail'>;
  reached: number;
}

/** What a restart finds after a crash at one instant. */
export interface Found {
  readonly at: string;
  readonly session: SessionRecord | undefined;
  /** `<decision>/<phase>` of each evidence record. */
  readonly records: readonly string[];
}

export interface CopyOptions {
  readonly mode?: GateMode;
  readonly checksAnswers?: boolean;
  /** Not in use, as in a deployment without labels, session conditions or the hook. */
  readonly sessions?: false;
  readonly riskEngine?: RiskEngine;
  /** Without one, no call reserves anything: a deployment with an engine only. */
  readonly rulebook?: false;
  readonly durableWaitTimeoutMs?: number;
}
export interface CallOptions {
  readonly who?: Principal;
  /** The tool's answer, or what gives it; the default comes at once. */
  readonly answer?: Promise<CallToolResult> | (() => Promise<CallToolResult>);
  readonly found?: Extract<Settlement, { kind: 'result' }>['found'];
}

export const answerOf = (text: string): CallToolResult => ({ content: [{ type: 'text', text }] });

/** The callers' waits now running; each has its own delay, {@link ANSWER_WAIT_MS}, which no other timer has. */
const waits = new Map<unknown, () => void>();
/** Watch the callers' waits. `expire` ends those that run now, as if the 10 seconds were over. */
export function answerWaits(): { running(): number; expire(): void; restore(): void } {
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  const spies = [
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const timer = set(fn, ms, ...args);
      if (ms === ANSWER_WAIT_MS) waits.set(timer, () => fn(...args));
      return timer;
    }) as typeof setTimeout),
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
      waits.delete(timer);
      clear(timer as ReturnType<typeof setTimeout>);
    }),
  ];
  return {
    running: () => waits.size,
    expire: () => [...waits].forEach(([timer, end]) => (clear(timer as ReturnType<typeof setTimeout>), waits.delete(timer), end())),
    restore: () => (spies.forEach((spy) => spy.mockRestore()), waits.clear()),
  };
}

export function deployment(cleanups: (() => unknown)[]) {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-order-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const locks = lockTable();
  const file = join(dir, 'journal', JOURNAL_FILE);
  /** The wall clock, and how far the quotas' gate time is put back: a real gate clock never goes back. */
  const time = { now: T0, back: 0 };
  const sessionKey = sessionNames(keys.principal, ALICE.userKey).active.key;
  let starts = 0;
  /** How much of the journal is known to be on disk, and what was there when something had to be. */
  let flushed = 0;
  const kept: { readonly at: string; readonly bytes: Buffer }[] = [];
  const keep = (at: string): void => void kept.push({ at, bytes: readFileSync(file).subarray(0, flushed) });

  const start = async (options: CopyOptions = {}) => {
    const { mode = 'enforce' } = options;
    const roles = snapshotRoleConfig({ agent: { tools: [...TOOLS] }, finance: { tools: [] } }, [...TOOLS], { mode: 'enforce', allowAll: false });
    const definitions = TOOLS.map((name) => ({ name, description: name, inputSchema: SCHEMA })) as unknown as readonly ToolDefinition[];
    const rb = normaliseRulebook(RULEBOOK, { tools: definitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    const rulebook = options.rulebook === false ? undefined : rb;
    let stop: Stop | undefined;
    let endStop: (how: 'go on' | 'fail') => void = () => undefined;
    const lock = { cut: false };
    const paths = new Map<number, string>();
    const at = async (point: Point): Promise<void> => {
      if (stop?.point !== point) return;
      stop.reached += 1;
      if ((await stop.over) === 'fail') throw Object.assign(new Error('EIO'), { code: 'EIO' });
    };
    const fileOps = createFileOps({
      ...nodeRawFs,
      async open(path, flags, permissions) {
        const fd = await nodeRawFs.open(path, flags, permissions);
        paths.set(fd, path);
        return fd;
      },
      async write(...args) {
        if (paths.get(args[0]) === file) await at('before the append');
        return nodeRawFs.write(...args);
      },
      async fsync(fd) {
        if (paths.get(fd) !== file) return nodeRawFs.fsync(fd);
        await at('between append and flush');
        const { size } = statSync(file);
        await nodeRawFs.fsync(fd);
        flushed = Math.max(flushed, size);
        await at('after the flush');
      },
    });
    const own = locks.provider();
    const clock = createGateClock({ wall: () => time.now });
    const store: FileStateStore = createFileStateStore({
      dir: await prepareJournalDir(join(dir, 'journal'), { fileOps }),
      fileOps,
      locks: { ...own, tryExclusive: (name) => !(lock.cut && name === 'write') && own.tryExclusive(name) },
      clock,
      setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
      identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode },
      policyHash: policyHash(rb),
      closeTimeoutMs: 2_000,
      ...(options.durableWaitTimeoutMs === undefined ? {} : { durableWaitTimeoutMs: options.durableWaitTimeoutMs }),
    });
    await store.open();
    const real = store.commit;
    /** Every batch the pipeline commits; a hook may act before one. */
    const batches: CommitBatch[] = [];
    /** The options of each. */
    const committed: (CommitOptions | undefined)[] = [];
    let before: ((batch: CommitBatch, real: FileStateStore['commit']) => unknown) | undefined;
    Object.assign(store, {
      commit: async (batch: CommitBatch, opts?: CommitOptions) => {
        await at('before the queue');
        await before?.(batch, real);
        batches.push(batch);
        committed.push(opts);
        return real(batch, opts);
      },
    });
    const withheld: string[] = [];
    const started: string[] = [];
    const tracked: Promise<void>[] = [];
    const state = { closing: false };
    const sessions: SessionUse = { checksAnswers: options.checksAnswers ?? true, withheld: (why, call) => void withheld.push(`${why} ${call.tool}`) };
    const { hooks } = createQuotas({
      store, contentKey: () => keys.content, principalKey: () => keys.principal, rulebook, policyHash: policyHash(rb),
      now: () => clock.now() - time.back, track: (settling) => void tracked.push(settling), closing: () => state.closing, ...(options.sessions === false ? {} : { sessions }),
    });
    const calls = new Map<string, CallOptions>();
    /** The answer reaches its settlement with what the hook found. */
    const withFound = (outcome: ReserveOutcome, decisionId: string): ReserveOutcome =>
      typeof outcome !== 'object' || outcome.kind !== 'reserved'
        ? outcome
        : { ...outcome, settle: (s) => outcome.settle(s.kind === 'result' ? { ...s, ...(calls.get(decisionId)!.found === undefined ? {} : { found: calls.get(decisionId)!.found! }) } : s) };
    const pipeline = createPipeline({
      schemas: new Map(TOOLS.map((name) => [name, SCHEMA])),
      isVisible: () => true,
      rulebook,
      policyHash: policyHash(rb),
      mode,
      riskEngine: options.riskEngine,
      now: () => clock.now(),
      hooks: {
        ...hooks,
        reserve: async (call, snapshot) => withFound(await hooks.reserve(call, snapshot), call.decisionId),
        authorize: async (call) => withFound(await hooks.authorize(call), call.decisionId),
      },
      dispatch: async (call) => {
        started.push(call.tool);
        keep(`${call.decisionId} starts`);
        const { answer } = calls.get(call.decisionId)!;
        return typeof answer === 'function' ? answer() : (answer ?? answerOf(`${call.tool} data`));
      },
    });
    let n = 0;
    const id = `c${(starts += 1)}`;
    const copy = {
      store, batches, committed, withheld, tracked, state, lock, started,
      /** One call. `text`: what its caller got; undefined while it waits. */
      call(tool: (typeof TOOLS)[number], options2: CallOptions = {}) {
        const decisionId = `dec_${id}_${(n += 1)}`;
        calls.set(decisionId, options2);
        const seen: { decisionId: string; text?: string; outcome?: PipelineOutcome } = { decisionId };
        const done = pipeline({ decisionId, principal: options2.who ?? ALICE, role: 'agent', tool, args: {}, signal: new AbortController().signal }).then((outcome) => {
          keep(`${decisionId} answered`);
          seen.outcome = outcome;
          seen.text = textOf(outcome.result);
          return seen.text;
        });
        done.catch(() => undefined);
        return Object.assign(seen, { done });
      },
      /** From now on this copy stops at `point`, until `end`. */
      stopAt(point: Point) {
        let end!: (how: 'go on' | 'fail') => void;
        const mine: Stop = { point, over: new Promise((resolve) => (end = resolve)), reached: 0 };
        stop = mine;
        return {
          reached: () => vi.waitFor(() => { if (mine.reached === 0) throw new Error(`not at "${point}" yet`); }, { timeout: 20_000, interval: 2 }),
          end: (endStop = (how) => {
            stop = undefined;
            end(how);
          }),
        };
      },
      /** Alice's session as this copy sees it. */
      session: async () => (await store.get<SessionRecord>(sessionKey, { fresh: true }))?.value,
      /** Batches with a record of `phase`, one per try. */
      tries: (phase: string) => batches.filter((batch) => Object.keys(batch.put).some((k) => k.startsWith('evidence/') && k.endsWith(`/${phase}`))),
      /** Compact the journal now, as if the sink had everything. The file is a new one, so `judge` can't be used after it. */
      async compact(): Promise<void> {
        await real({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000, seq: 1_000_000 } } });
        const report = await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
        if (!('done' in report) || report.done !== true) throw new Error('not compacted');
      },
      /** `act` runs before each of the pipeline's batches that `of` names, with the store's own commit. */
      beforeBatch: (act: typeof before) => void (before = act),
      async close(): Promise<void> {
        state.closing = true;
        // A test that failed leaves its copy stopped.
        endStop('go on');
        await store.close();
      },
    };
    cleanups.push(() => copy.close());
    return copy;
  };

  /** What a restart finds in each kept state, and in the file as it is now (`'now'`); with `onlyNow`, in that alone. */
  const judge = async (onlyNow = false): Promise<Map<string, Found>> => {
    if (onlyNow) kept.length = 0;
    keep('now');
    const out = new Map<string, Found>();
    for (const { at, bytes } of kept) {
      const root = mkdtempSync(join(tmpdir(), 'mcpack-order-judge-'));
      try {
        const own = lockTable().provider();
        const fileOps = createFileOps(nodeRawFs);
        const journal = await prepareJournalDir(join(root, 'journal'), { fileOps });
        await writeFile(join(root, 'journal', JOURNAL_FILE), bytes, { mode: 0o600 });
        const store = createFileStateStore({
          dir: journal, fileOps, locks: own, clock: createGateClock({ wall: () => time.now }),
          setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
          identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
          policyHash: `sha384:${'0'.repeat(96)}`,
        });
        await store.open();
        const session = (await store.get<SessionRecord>(sessionKey))?.value;
        const records = (await store.readAfter(0, { limit: 1_000_000 })).flatMap((r) => (r.kind === 'evidence' ? [`${(r.record as { decisionId?: string }).decisionId}/${r.record.phase}`] : []));
        out.set(at, { at, session, records });
        await store.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
    return out;
  };
  return { start, judge, keep, time, sessionKey };
}
