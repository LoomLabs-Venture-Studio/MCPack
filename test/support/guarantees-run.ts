/**
 * Runs one generated case of the four guarantees (21C contracts §4.2) on a whole gate over the journal's file store, and
 * notes what happened for the model (`guarantees-model.ts`), which judges it. This file may use `src/`; the model doesn't.
 *
 * **One seed gives one run.** The files are real, in a temporary directory, but every file operation is a synchronous
 * one behind the store's own interface, locks are in memory, and no timer runs by itself: a case waits only where a step
 * holds something (a flush, a commit, an engine, a tool, a detector), and a time limit ends only when a step says so.
 *
 * **What counts as flushed** is noted at each `fsync` of a file: its size at that moment. The device's own flush runs in
 * the cases with `realFlush`; in the others only that is left out.
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { CallContext, Principal, ResponseContext, RiskEngine } from '../../src/contracts.js';
import { MCPackEngine } from '../../src/core.js';
import { EvidenceBuffer } from '../../src/evidence/buffer.js';
import { createGate } from '../../src/gate.js';
import type { Gate } from '../../src/gate.js';
import type { CallHoldRecord } from '../../src/holds/hold-store.js';
import { prepareJournalDir } from '../../src/journal/dir.js';
import { CLOCK_RESET_KEY, createFileStateStore, JOURNAL_FILE, SwitchNeededError } from '../../src/journal/file-store.js';
import type { FileStateStore } from '../../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../../src/journal/fileops.js';
import type { RawFs } from '../../src/journal/fileops.js';
import { runStartupSwitch } from '../../src/journal/switch.js';
import { keyCheckValue } from '../../src/keys/provider.js';
import type { LoadedKey, LoadedKeyRing } from '../../src/keys/provider.js';
import { holdKeyOf } from '../../src/plans/plan-store.js';
import { snapshotRoleConfig } from '../../src/roles.js';
import type { Rulebook } from '../../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../../src/rulebook/validate.js';
import { applyClockReset } from '../../src/serve.js';
import type { Assembled, JournalSetup, JournalSlot } from '../../src/serve.js';
import { olderSessionKey, sweepSessions } from '../../src/session/over-time.js';
import { createGateClock } from '../../src/state/memory-store.js';
import type { CommitBatch, StateStore } from '../../src/state/store.js';
import type { ToolDefinition } from '../../src/types.js';
import type { Back, Call, Case, Decide, Hold } from './guarantees-cases.js';
import { TOOLS, toolsOf } from './guarantees-model.js';
import type { Happened, Place } from './guarantees-model.js';
import { textOf } from './counting-upstream.js';
import { lockTable, person, ring, T0 } from './journal-gate.js';

/** Time limits as MCPack sets them: each has its own number of ms, so a step can end one kind. */
const LIMITS = { durable: 2_000, answer: 10_000, detector: 1_000, tool: 77_000 } as const;
export type Limit = keyof typeof LIMITS;
/** Shorter waits are MCPack's own pauses (the idle flush, a retry): they are over once nothing else can go on. */
const PAUSE_MS = 100;

// The write lock's pauses come from here: they go through the timers that a case holds, too.
vi.mock('node:timers/promises', () => ({ setTimeout: (ms: number, value: unknown) => new Promise((resolve) => globalThis.setTimeout(resolve, ms, value)) }));

const NAMES = Object.keys(TOOLS);
const DEFINITIONS = NAMES.map((name) => ({
  name, description: name,
  inputSchema: { type: 'object', properties: { n: { type: 'integer' }, q: { type: 'string' }, e: { type: 'string' }, d: { type: 'string' }, t: { type: 'string' } } },
})) as unknown as readonly ToolDefinition[];
const SCHEMAS = new Map(DEFINITIONS.map((tool) => [tool.name, tool.inputSchema as never]));
const ROLES = snapshotRoleConfig({ agent: { tools: '*' }, guest: { tools: '*' }, finance: { tools: ['read_crm'] }, lead: { tools: ['read_crm'] } }, NAMES, { mode: 'enforce', allowAll: false });
const RULEBOOKS = new Map([1, 2].map((config) => {
  const tools = Object.fromEntries(Object.entries(toolsOf(config)).map(([name, { classes, forbidden, denyIf, holdIf, sideEffects }]) => [name, {
    needsPlan: false, effect: name, sideEffects, handlerTimeoutMs: LIMITS.tool,
    ...(classes.length === 0 ? {} : { dataClasses: classes }),
    ...(forbidden === undefined ? {} : { forbiddenFor: forbidden }),
    ...(denyIf.length === 0 ? {} : { denyIf }),
    ...(holdIf.length === 0 ? {} : { hold: { approverRole: 'finance', when: holdIf } }),
    ...(sideEffects === 'once' ? { deadLetter: { role: 'finance', overrideRole: 'lead' } } : {}),
  }]));
  const admission = { openPlans: 10, pendingHolds: 50, perMinute: 100, burst: 100, deploymentWide: 1_000 };
  const rulebook = { version: 1, planApproverRole: 'finance', planCaps: {}, admission, rollingCaps: [{ id: 'mails', tools: ['read_mail'], windowSeconds: 86_400, calls: 100_000 }], tools } as unknown as Rulebook;
  return [config, normaliseRulebook(rulebook, { tools: DEFINITIONS, roles: ROLES, mode: 'enforce', keys: true, warn: () => undefined })] as const;
}));

/** The same keys in every run: their names are in the journal. */
function keyOf(id: string): LoadedKey {
  const bytes = new Uint8Array(createHash('sha256').update(id).digest());
  return Object.freeze({ id, key: bytes, checkValue: keyCheckValue(bytes) });
}
const REQUEST = ring(keyOf('r1'));
const BOSS = person('boss');
/** Two agents of each person: one session, another role for the second. */
const agentOf = (who: number, agent: number): Principal => person(`p${who}`, { clientId: agent === 0 ? 'desk' : 'guest' });

/** Every timer MCPack sets while a case runs; none ends by itself. */
const timers = new Map<object, { readonly ms: number; readonly end: () => void }>();
/** From now on `setTimeout` only notes a timer; returns the way back. */
export function holdTimers(): () => void {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, random: Math.random, warn: console.warn };
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const timer = { unref: () => timer, ref: () => timer, hasRef: () => false };
    timers.set(timer, { ms, end: () => fn(...args) });
    return timer;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((timer?: object) => void (timer !== undefined && timers.delete(timer))) as typeof clearTimeout;
  Math.random = () => 0.5;
  console.warn = () => undefined;
  return () => void (timers.clear(), Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout }), (Math.random = real.random), (console.warn = real.warn));
}
/** End the timers of `ms`, or every pause; how many ended. */
function endTimers(ms?: number): number {
  const due = [...timers].filter(([, timer]) => (ms === undefined ? timer.ms <= PAUSE_MS : timer.ms === ms));
  for (const [key, { end }] of due) if (timers.delete(key)) end();
  return due.length;
}
/** Until nothing can go on without a step: all that is left waits for something a step holds. */
async function settle(): Promise<void> {
  for (let round = 0, idle = 0; round < 60 && idle < 2; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    idle = endTimers() > 0 ? 0 : idle + 1;
  }
}

/** `work` to its end, ending pauses as they come. What waits for something that never comes is told, not waited for. */
async function finish<T>(work: Promise<T>, what: string): Promise<T> {
  let done = false;
  const ending = work.finally(() => (done = true));
  ending.catch(() => undefined);
  for (let idle = 0; !done; ) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    idle = endTimers() > 0 ? idle + 0.01 : idle + 1;
    if (idle > 1_000 && !done) throw new Error(`${what} never ends`);
  }
  return ending;
}

/** What a step holds until it lets go. */
interface Gateway {
  readonly where: Hold;
  readonly go: () => void;
}

/** A change to the store under test, for a broken variant. */
export type Plant = (store: StateStore, hook: boolean) => StateStore['commit'];

export async function runCase(root: string, c: Case, plant?: Plant): Promise<Happened> {
  const base = fs.mkdtempSync(join(root, 'case-'));
  const path = join(base, 'journal', JOURNAL_FILE);
  const time = { wall: T0 };
  const happened: Happened = { events: [], files: [], persons: [], principalKeys: [] };
  const { events } = happened;
  for (let who = 0; who < c.persons; who += 1) happened.persons.push(agentOf(who, 0).userKey);
  /** By inode: how much of the file an fsync has covered. */
  const flushed = new Map<number, number>();
  let step = -1;
  const place = (): Place => {
    const { ino, size } = fs.statSync(path);
    return { file: happened.files.length, flushed: Math.min(flushed.get(ino) ?? 0, size), size };
  };
  type Noted<T> = T extends unknown ? Omit<T, 'step' | 'at' | 'now'> : never;

  // ── What steps hold ──
  const held: Gateway[] = [];
  /** The next one to reach `where` waits. */
  let armed: Hold | undefined;
  const reach = (where: Hold): Promise<void> | undefined => {
    if (armed !== where) return undefined;
    armed = undefined;
    return new Promise((resolve) => held.push({ where, go: resolve }));
  };
  const letGo = async (all: boolean): Promise<void> => {
    do {
      held.shift()?.go();
      await settle();
    } while (all && held.length > 0);
  };

  // ── One start of the deployment ──
  let life = 0;
  let steady = 0;
  let config = 1;
  let generation = 1;
  let d9 = false;
  let runs = 0;
  let deaths: (() => void)[] = [];
  const content = { active: keyOf('c1'), retired: [] as LoadedKey[] };
  const principal = { active: keyOf('p1'), retired: [] as LoadedKey[] };
  const rings = (): { content: LoadedKeyRing; principal: LoadedKeyRing } => ({ content: ring(content.active, content.retired), principal: ring(principal.active, principal.retired) });
  const note = (event: Noted<Happened['events'][number]>): void => void events.push({ ...event, step, at: place(), now: copies[0]?.clock.now() ?? time.wall } as never);
  interface Copy {
    readonly store: FileStateStore;
    readonly gate: Gate;
    readonly clock: ReturnType<typeof createGateClock>;
    readonly keys: ReturnType<typeof rings>;
    readonly buffer: EvidenceBuffer;
  }
  let copies: Copy[] = [];
  let locks = lockTable();

  async function start(): Promise<Copy> {
    const mine = life;
    const alive = <T>(value: T): T | Promise<never> => (mine === life ? value : new Promise<never>(() => undefined));
    const fds = new Set<number>();
    deaths.push(() => fds.forEach((fd) => fs.closeSync(fd)));
    /** The synchronous form of one operation; a copy that has crashed waits for ever. */
    const sync = <A extends unknown[], R>(run: (...args: A) => R) => async (...args: A): Promise<R> => (await alive(0), run(...args));
    const inode = (fd: number): number => fs.fstatSync(fd).ino;
    const raw: RawFs = {
      ...nodeRawFs,
      open: sync((at, flags, mode) => {
        const fd = fs.openSync(at, flags, mode);
        fds.add(fd);
        return fd;
      }),
      close: sync((fd) => void (fds.delete(fd) && fs.closeSync(fd))),
      write: sync((fd, buffer, offset, length, position) => fs.writeSync(fd, buffer, offset, length, position)),
      read: sync((fd, buffer, offset, length, position) => fs.readSync(fd, buffer, offset, length, position)),
      fsync: async (fd) => {
        await alive(0);
        if (armed === 'flush' && inode(fd) === fs.statSync(path, { throwIfNoEntry: false })?.ino) await reach('flush');
        await alive(0);
        const { ino, size } = fs.fstatSync(fd);
        if (c.realFlush) fs.fsyncSync(fd);
        flushed.set(ino, size);
      },
      ftruncate: sync((fd, length) => {
        fs.ftruncateSync(fd, length);
        flushed.set(inode(fd), Math.min(flushed.get(inode(fd)) ?? 0, length));
      }),
      rename: sync((from, to) => {
        // A compaction's new file: the old one is kept for the model.
        if (to === path) happened.files.push(fs.readFileSync(path));
        fs.renameSync(from, to);
      }),
      link: sync(fs.linkSync), unlink: sync(fs.unlinkSync), chmod: sync(fs.chmodSync), stat: sync((at) => fs.statSync(at)), lstat: sync((at) => fs.lstatSync(at)),
      mkdir: sync((at, mode) => void fs.mkdirSync(at, { mode })), statfs: sync((at) => fs.statfsSync(at)),
    };
    const fileOps = createFileOps(raw);
    const keys = rings();
    const rulebook = RULEBOOKS.get(config)!;
    const hash = policyHash(rulebook);
    const clock = createGateClock({ wall: () => time.wall });
    const own = locks.provider();
    let older: string | undefined;
    const makeStore = (): FileStateStore => createFileStateStore({
      dir, fileOps, locks: own, clock,
      setting: { alg: 'sha384', contentKeyId: keys.content.active.id, principalKeyId: keys.principal.active.id },
      identity: { generation, fingerprint: `sha384:${String(config).repeat(96)}`, manifest: null, mode: c.mode },
      policyHash: hash, durableWaitTimeoutMs: LIMITS.durable, log: () => undefined, timer: () => (steady += 1), listDir: async (at) => fs.readdirSync(at),
      // As `checkSessionKeys` in src/serve.ts.
      checkState: async (state, setting) => {
        const request = (await state.get<{ requestedAt: number; processed: unknown }>(CLOCK_RESET_KEY))?.value;
        const mark = clock.now();
        const reset = request === undefined || request.processed !== null ? {} : { now: request.requestedAt, reset: { mark, to: request.requestedAt } };
        older = await olderSessionKey(state, { ring: keys.principal, journalKeyId: setting.principalKeyId, now: mark, ...reset });
      },
    });
    const dir = await prepareJournalDir(join(base, 'journal'), { fileOps });
    let store = makeStore();
    try {
      await store.open();
    } catch (error: unknown) {
      if (!(error instanceof SwitchNeededError)) throw error;
      store = makeStore();
      await store.open({ switching: true });
      await runStartupSwitch(store, { now: () => clock.now(), keys: { ...keys, request: REQUEST }, records: store, deadLetterMs: () => 86_400_000 });
      await store.writeWriterRecord();
    }
    const real = store.commit;
    const under = { ...store, commit: plant?.({ ...store, commit: real }, c.engine === 'hook') ?? real };
    // D9 as in src/serve.ts, with the disk's free space for a step to change; each look reads it again.
    let looks = 0;
    const buffer = new EvidenceBuffer({ limitBytes: 2 ** 28, now: () => (looks += 2_000), log: () => undefined });
    await buffer.start({ freeBytes: async () => (d9 ? 0 : 2 ** 40), ackedEvidenceSeq: 0 });
    Object.assign(store, {
      commit: async (batch: CommitBatch, options?: Parameters<StateStore['commit']>[1]) => {
        // Expected or only written: one that forgot to expect what it writes has to meet another's write, too.
        if (Object.keys({ ...batch.expect, ...batch.put }).some((key) => key.startsWith('session/'))) await reach('commit');
        const done = await buffer.commit(under, batch, options);
        if (mine === life && !done.ok && done.conflict.startsWith('version:session/')) note({ kind: 'lost' });
        return done;
      },
    });
    const riskEngine = {
      name: 'detector', version: '1',
      evaluateCall: async ({ args }: CallContext) => {
        await reach('engine');
        const e = String(args['e'] ?? 'allow');
        if (e === 'throws') throw new Error('no engine');
        const outcome = e.replace('!', '');
        return { outcome, scores: {}, rulesFired: e.endsWith('!') ? [{ id: 'e.critical', severity: 'critical' }] : outcome === 'allow' ? [] : [{ id: `e.${outcome}` }], ...(outcome === 'hold' ? { hold: { reason: 'rule', approverRole: 'finance' } } : {}) };
      },
      ...(c.engine !== 'hook' ? {} : {
        evaluateResponse: async ({ args, response }: ResponseContext) => {
          const run = Number(/^data (\d+)/.exec(String((response.parts[0] as { text?: string }).text))?.[1] ?? -1);
          if (mine === life) note({ kind: 'asked', run });
          await reach('detector');
          const d = String(args['d'] ?? '{}');
          if (d === 'slow') await new Promise(() => undefined);
          if (mine === life) note({ kind: 'detected', run });
          if (d === 'throws') throw new Error('no detector');
          // Scores that aren't JSON: `[name, 'NaN']`.
          return { rulesFired: [], scores: Object.fromEntries(Object.entries(JSON.parse(d) as Record<string, number | string>).map(([name, score]) => [name, Number(score)])) };
        },
      }),
    } as unknown as RiskEngine;
    const gate = createGate({
      engine: new MCPackEngine([...DEFINITIONS], { roles: ROLES }), roles: ROLES,
      roleOf: (who) => (who.subject === BOSS.subject ? 'finance' : who.clientId === 'guest' ? 'guest' : 'agent'),
      backend: {
        call: async (tool, args = {}, ctx) => {
          if (mine !== life) return new Promise<never>(() => undefined);
          const run = (runs += 1);
          const { trigger } = ctx as { trigger?: string };
          note({ kind: 'start', n: Number(args['n']), run, tool, how: trigger === undefined ? 'call' : 'run' });
          await reach('tool');
          await alive(0);
          note({ kind: 'gave', run });
          return { content: [{ type: 'text', text: `data ${run}` }], ...(args['t'] === 'error' ? { isError: true } : {}) } as CallToolResult;
        },
      },
      toolNames: new Set(NAMES), serverInfo: { name: 'guarantees', version: '1' }, schemas: SCHEMAS, rulebook, policyHash: hash, store,
      contentKey: () => keys.content, principalKey: () => keys.principal, requestKey: () => REQUEST, holdSweepMs: 0, mode: c.mode,
      ...(c.engine === 'none' ? {} : { riskEngine }), evidenceProfile: 'raw',
      hooks: { journal: () => buffer.verdict() },
      sessions: { log: () => undefined, olderKeyId: () => older },
    });
    await applyClockReset({ gate, policyHash: hash } as unknown as Assembled, { clock, config: { dir }, io: {} } as unknown as JournalSetup, { store } as unknown as JournalSlot);
    return { store, gate, clock, keys, buffer };
  }

  // ── The steps ──
  /** Calls, approvals and check-backs under way. */
  const under = new Set<Promise<unknown>>();
  const holds: { readonly n: number; readonly id: string; readonly tool: string; readonly who: number; readonly agent: number }[] = [];
  let n = 0;
  const signal = new AbortController().signal;
  const job = (run: () => Promise<void>): void => {
    const mine = life;
    const done = run().catch((error: unknown) => {
      if (mine === life) note({ kind: 'threw', error: String((error as Error).stack ?? error) });
    }).finally(() => under.delete(done));
    under.add(done);
  };
  const pick = <T>(all: readonly T[], i: number): T | undefined => (i < 0 ? all.at(i) : all[i % all.length]);

  const call = (s: Call | Back, copy: Copy): void => {
    const hold = s.do === 'back' ? pick(holds, s.hold) : undefined;
    if (s.do === 'back' && hold === undefined) return;
    const my = (n += 1);
    const { who, agent, tool } = hold ?? (s as Call);
    const args = hold === undefined ? { n: my, ...(s as Call).args } : { hold_id: hold.id };
    const mine = life;
    note({ kind: 'ask', n: my, who, role: agent === 0 ? 'agent' : 'guest', tool, args, config, ...(hold === undefined ? {} : { of: hold.n }) });
    job(async () => {
      const text = textOf(await copy.gate.callTool(agentOf(who, agent), tool, args, signal));
      if (mine !== life) return;
      const id = /"hold_id":\s*"([^"]+)"/.exec(text)?.[1];
      if (hold === undefined && id !== undefined) holds.push({ n: my, id, tool, who, agent });
      note({ kind: 'reply', n: my, text });
    });
  };
  const decide = (s: Decide, copy: Copy): void => {
    const hold = pick(holds, s.hold);
    if (hold === undefined) return;
    const mine = life;
    const my = (n += 1);
    note({ kind: 'decide', n: my, of: hold.n, action: s.do });
    job(async () => {
      const found = (await copy.store.get<CallHoldRecord>(holdKeyOf(copy.keys.content, hold.id), { fresh: true }))?.value;
      const result = found === undefined ? { ok: false, reason: 'gone' }
        : s.do === 'again' ? await copy.gate.approvals.act(BOSS, hold.id, { action: 'redispatch', executionId: found.executions.at(-1)?.id ?? 'none', statementDigest: found.statementDigest } as never)
        : await copy.gate.approvals.decide(BOSS, hold.id, { decision: s.do, statementDigest: found.statementDigest });
      if (mine === life) note({ kind: 'decided', n: my, of: hold.n, result: result as never });
    });
  };

  const startAll = async (): Promise<void> => {
    locks = lockTable();
    deaths = [];
    copies = [];
    for (let i = 0; i < c.copies; i += 1) copies.push(await finish(start(), 'a start'));
    // Every principal key so far, the active one first.
    happened.principalKeys.splice(0, Infinity, ...[principal.active, ...principal.retired].map(({ id, key }) => ({ id, key })));
  };
  const endLimit = async (limit: Limit): Promise<void> => {
    const ended = endTimers(LIMITS[limit]);
    if (ended > 0) note({ kind: 'limit', limit });
    await settle();
  };
  /** Everything under way ends; the timers of what never answers too. */
  const quiet = async (): Promise<void> => {
    armed = undefined;
    await settle();
    // A run on approval goes on after its approval was answered: only its timers show it.
    const waits = (): boolean => [...timers.values()].some(({ ms }) => ms === LIMITS.detector || ms === LIMITS.tool);
    for (let round = 0; round < 20 && (under.size > 0 || held.length > 0 || waits()); round += 1) {
      await letGo(true);
      for (const limit of ['detector', 'tool'] as const) if (waits()) await endLimit(limit);
    }
    for (const { gate } of copies) await finish(gate.outcomesIdle(), 'a settlement');
    await settle();
    if (under.size > 0) throw new Error('a call never ends');
    note({ kind: 'quiet' });
  };
  const stop = async (): Promise<void> => {
    await quiet();
    for (const { gate, store } of copies) {
      gate.destroy();
      await finish(store.close(), 'closing');
    }
    life += 1;
  };
  /** Stop, change something, start again: `undo` when the start refuses it. */
  const restart = async (why: Extract<Happened['events'][number], { kind: 'moved' }>['why'], change: () => void = () => undefined, undo?: () => void): Promise<void> => {
    await stop();
    note({ kind: 'moving', why });
    change();
    try {
      await startAll();
    } catch (error: unknown) {
      if (undo === undefined || !/still need the principal key|can't change again yet/.test(String(error))) throw error;
      deaths.forEach((end) => end());
      life += 1;
      undo();
      await startAll();
      note({ kind: 'moved', why, refused: true });
      return;
    }
    note({ kind: 'moved', why });
  };
  const turnKey = (which: typeof content, prefix: string): [() => void, () => void] => {
    const before = { active: which.active, retired: which.retired };
    return [() => Object.assign(which, { active: keyOf(`${prefix}${Number(before.active.id.slice(1)) + 1}`), retired: [before.active, ...before.retired] }), () => Object.assign(which, before)];
  };

  try {
    await startAll();
    if (c.near.length > 0) {
      const { sessionNames } = await import('../../src/session/store.js');
      const names = c.near.map(({ who }) => sessionNames(copies[0]!.keys.principal, happened.persons[who]!).active);
      const put = Object.fromEntries(c.near.map(({ record }, i) => [names[i]!.key, { v: 0, keyCheck: names[i]!.keyCheck, startedAt: T0, lastActivity: T0, ...record }]));
      const done = await finish(copies[0]!.store.commit({ put }), 'the first commit');
      if (!done.ok) throw new Error(`the session to begin with: ${done.conflict}`);
    }
    note({ kind: 'moved', why: 'begin' });
    for (const [i, s] of c.steps.entries()) {
      step = i;
      const copy = copies[('copy' in s ? s.copy ?? 0 : 0) % copies.length]!;
      if ('hold at' in s) armed = s['hold at'];
      switch (s.do) {
        case 'call': case 'back': call(s, copy); await settle(); break;
        case 'approve': case 'deny': case 'again': decide(s, copy); await settle(); break;
        case 'let go': await letGo(false); break;
        case 'time out': await endLimit(s.limit); break;
        case 'clock': time.wall += s.ms; note({ kind: 'clock', ms: s.ms }); break;
        case 'd9': d9 = !d9; copies.forEach(({ buffer }) => buffer.cause()); await settle(); note({ kind: 'd9', on: d9 }); break;
        case 'sweep': await quiet(); await finish(sweepSessions(copy.store, { now: copy.clock.now() }), 'a sweep'); note({ kind: 'moved', why: 'sweep' }); break;
        case 'compact': {
          // What is under way at a tool, an engine or a detector stays; nothing may hold the journal itself.
          while (held.some(({ where }) => where === 'flush' || where === 'commit')) await letGo(false);
          armed = undefined;
          note({ kind: 'moving', why: 'compact' });
          const report = await finish(copy.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} }), 'a compaction');
          if (!('done' in report)) throw new Error('not compacted');
          note({ kind: 'moved', why: 'compact' });
          break;
        }
        case 'reopen': await restart('reopen'); break;
        case 'configure': await restart('configure', () => void ((config = 3 - config), (generation += 1))); break;
        case 'content key': await restart('content key', ...turnKey(content, 'c')); break;
        case 'principal key': await restart('principal key', ...turnKey(principal, 'p')); break;
        case 'clock reset': {
          await quiet();
          const highWater = copy.clock.now();
          const requestedAt = Math.max(T0, highWater - s.ms);
          await finish(copy.store.commit({ put: { [CLOCK_RESET_KEY]: { v: 1, requestedAt, highWater, processed: null } } }), 'the request');
          await restart('clock reset', () => void (time.wall = requestedAt));
          break;
        }
        case 'crash': {
          const { flushed: safe, size } = place();
          note({ kind: 'moving', why: 'crash', underWay: under.size });
          life += 1;
          deaths.forEach((end) => end());
          held.length = 0;
          under.clear();
          timers.clear();
          armed = undefined;
          // What a power cut leaves: the flushed part, and some of what was written after it.
          const old = fs.readFileSync(path);
          const bytes = old.subarray(0, safe + Math.floor((size - safe) * s.torn));
          happened.files.push(old);
          fs.unlinkSync(path);
          fs.writeFileSync(path, bytes, { mode: 0o600 });
          flushed.set(fs.statSync(path).ino, bytes.length);
          await startAll();
          note({ kind: 'moved', why: 'crash' });
          break;
        }
      }
    }
    step = c.steps.length;
    await stop();
  } catch (error: unknown) {
    note({ kind: 'threw', error: String((error as Error).stack ?? error) });
    life += 1;
    deaths.forEach((end) => end());
  }
  timers.clear();
  happened.files.push(fs.readFileSync(path));
  fs.rmSync(base, { recursive: true, force: true });
  return happened;
}

/** The temporary directory of a file's cases. */
export const caseRoot = (): string => fs.mkdtempSync(join(tmpdir(), 'mcpack-iv-'));
