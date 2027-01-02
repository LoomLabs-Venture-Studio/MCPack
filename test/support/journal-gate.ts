/**
 * A gate over a real file store in a temp directory (plan 19-15): holds,
 * approvals, dead letters, rolling caps and plans written to the journal, so
 * compaction and the startup switch can be tested on what the gate really
 * writes. In-process: in-memory locks (an in-process write lock), the gate's
 * time on an injected clock, no timers. A restart over the same directory
 * with other keys runs the startup switch the way `src/serve.ts` does
 * (`SwitchNeededError`, then `open({ switching })`, `runStartupSwitch`, the
 * writer record), without the checkpoint store.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { ApprovalDecisionRequest } from '../../src/approvals/rule-ar.js';
import type { DeadLetterAction } from '../../src/approvals/dead-letter.js';
import { createBuildBackend } from '../../src/backend.js';
import type { BuildToolDefinition } from '../../src/backend.js';
import type { StrictSchema } from '../../src/canonical.js';
import type { GateMode, Principal } from '../../src/contracts.js';
import { MCPackEngine } from '../../src/core.js';
import { createGate } from '../../src/gate.js';
import type { Gate } from '../../src/gate.js';
import type { RiskEngine } from '../../src/engine/risk-engine.js';
import { createHoldStore, deadLetterRetentionMs, holdKeyOf } from '../../src/holds/hold-store.js';
import type { CallHoldRecord } from '../../src/holds/hold-store.js';
import { prepareJournalDir } from '../../src/journal/dir.js';
import { DEFAULT_EVIDENCE_PROFILE, withEvidenceProfile } from '../../src/evidence/profile.js';
import type { EvidenceProfile } from '../../src/evidence/profile.js';
import { verifyEvidenceChain } from '../../src/evidence/verify.js';
import type { EvidenceChainResult } from '../../src/evidence/verify.js';
import { createFileStateStore, JOURNAL_FILE, SwitchNeededError } from '../../src/journal/file-store.js';
import type { FileStateStore, FileStoreOptions } from '../../src/journal/file-store.js';
import { createFileOps } from '../../src/journal/fileops.js';
import type { LockName, LockProvider } from '../../src/journal/locks.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { runMcpackCli } from '../../src/journal/tool.js';
import { runStartupSwitch } from '../../src/journal/switch.js';
import type { SwitchReport } from '../../src/journal/switch.js';
import { keyCheckValue } from '../../src/keys/provider.js';
import type { LoadedKey, LoadedKeyRing } from '../../src/keys/provider.js';
import { DEFAULT_UNUSED_BURST, everyLimit } from '../../src/plans/admission.js';
import { sweepAdmission, sweepPlans } from '../../src/plans/over-time.js';
import { snapshotRoleConfig } from '../../src/roles.js';
import type { Rulebook } from '../../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../../src/rulebook/validate.js';
import { createGateClock } from '../../src/state/memory-store.js';
import type { HashSetting } from '../../src/state/store.js';
import { textOf } from './counting-upstream.js';
import { testPrincipal } from './gate-harness.js';

const ISS = 'https://issuer.example.com';
const TENANT = 'corp/t1';

/** A verified principal of the test tenant. */
export const person = (subject: string, extra: Partial<Principal> = {}): Principal =>
  testPrincipal({ kind: 'verified', issuer: ISS, subject, clientId: `${subject}-app`, tenant: TENANT, ...extra });

export const ALICE = person('person-a');
export const BOB = person('person-b');
export const OPS = person('person-o');
export const LEAD = person('person-l');

export const SCHEMAS: Record<string, StrictSchema> = {
  issue_refund: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 }, note: { type: 'string' } },
    required: ['invoice_id', 'amount'],
  },
  deploy: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] },
  note: { type: 'object', properties: { text: { type: 'string' } } },
};

/** Refunds held over 10,000 (or flagged), with a dead-letter role; five deploys a day per person (CP-5). */
export const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    issue_refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: { approvalThreshold: 10_000, when: [{ id: 'refund.flagged', arg: '/note', op: 'eq', value: 'flag' }], approverRole: 'finance' },
      sideEffects: 'once',
      handlerTimeoutMs: 50,
      deadLetter: { role: 'ops', overrideRole: 'ops-lead' },
    },
    deploy: { needsPlan: false },
    note: { needsPlan: false },
  },
  rollingCaps: [{ id: 'deploys-day', tools: ['deploy'], windowSeconds: 86_400, calls: 5 }],
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { issue_refund: { calls: 20, measure: 1_000_000 } }, maxExpiresInSeconds: 7 * 86_400 } },
} as Rulebook;

const ROLES = {
  agent: { tools: ['issue_refund', 'deploy', 'note'] },
  finance: { tools: ['note'] },
  lead: { tools: ['note'] },
  ops: { tools: ['note'] },
  'ops-lead': { tools: ['note'] },
};
const ROLE_OF: Record<string, string> = { 'person-a': 'agent', 'person-b': 'finance', 'person-o': 'ops', 'person-l': 'lead' };

export type Json = Record<string, unknown>;
export const json = (result: CallToolResult): Json => JSON.parse(textOf(result)) as Json;
export const T0 = Date.UTC(2026, 11, 9, 12);

/** A key with a fixed ID and fresh bytes. */
export function key(id: string): LoadedKey {
  const bytes = new Uint8Array(randomBytes(32));
  return Object.freeze({ id, key: bytes, checkValue: keyCheckValue(bytes) });
}

/** A ring: `active`, and retired keys that open or verify only. */
export function ring(active: LoadedKey, retired: readonly LoadedKey[] = []): LoadedKeyRing {
  const all = [active, ...retired];
  return Object.freeze({ active, retired: Object.freeze([...retired]), byId: (id: string) => all.find((k) => k.id === id) });
}

/** The deployment's keys for one start. */
export interface GateKeys {
  readonly content: LoadedKeyRing;
  readonly principal: LoadedKeyRing;
  readonly request: LoadedKeyRing;
}

/** In-process locks: one holder per lock. */
export function memoryLocks(): LockProvider {
  const held = new Map<LockName, 'shared' | 'exclusive'>();
  return {
    tryExclusive(name: LockName) {
      if (held.has(name)) return false;
      held.set(name, 'exclusive');
      return true;
    },
    tryShared(name: LockName) {
      if (held.get(name) === 'exclusive') return false;
      held.set(name, 'shared');
      return true;
    },
    release(name: LockName) {
      held.delete(name);
    },
    held: (name: LockName) => held.get(name) ?? null,
    close() {
      held.clear();
    },
  } as LockProvider;
}

/** A journal directory and the clock every start over it shares. */
export interface JournalHome {
  readonly root: string;
  readonly dir: string;
  readonly clock: { t: number };
  readonly logs: string[];
}

export async function journalHome(prefix = 'mcpack-jg-'): Promise<JournalHome> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const dir = await prepareJournalDir(join(root, 'journal'), { fileOps: createFileOps() });
  return { root, dir, clock: { t: T0 }, logs: [] };
}

/** Options of {@link startGate}. */
export interface StartGateOptions {
  readonly keys: GateKeys;
  /** The configured hash method (a method switch at store level); default sha384. */
  readonly alg?: HashSetting['alg'];
  readonly store?: Partial<FileStoreOptions>;
  readonly beforeClosingBatch?: (index: number) => void | Promise<void>;
  readonly batchItems?: number;
  readonly rulebook?: Rulebook;
  /** `config.riskEngine`: a second engine at stage 7, and the response hook when it has one. */
  readonly riskEngine?: RiskEngine;
  /** The gate's mode (21A-19); default enforce. A watch gate declares plans under watch's own admission keys. */
  readonly mode?: GateMode;
  /** What evidence records disclose; default the gate's (`'facts'`). `'raw'` adds the arguments to caller records. */
  readonly evidenceProfile?: EvidenceProfile;
  /** Roles added to the gate's own (agent, finance, lead, ops, ops-lead), for a rulebook that names them. */
  readonly roles?: Readonly<Record<string, { readonly tools: readonly string[] }>>;
  /** What a tool answers (also once {@link JournalGate.release} lets a hanging call go). Default `done <tool>`. */
  readonly answer?: (tool: string) => unknown;
  /** The gate's own sweep timer. Default 0: none, and a test sweeps by {@link JournalGate.sweep}. */
  readonly holdSweepMs?: number;
}

/** One start of the gate over a journal home. */
export interface JournalGate {
  readonly home: JournalHome;
  readonly store: FileStateStore;
  readonly gate: Gate;
  readonly keys: GateKeys;
  /** What the startup switch did, when one ran. */
  readonly switched: SwitchReport | undefined;
  /** Every tool call the upstream saw. */
  readonly calls: { tool: string; args: Json }[];
  call(principal: Principal, tool: string, args: Json): Promise<CallToolResult>;
  planHandle(tools?: readonly string[], principal?: Principal): Promise<string>;
  held(tool: string, args: Json, principal?: Principal): Promise<string>;
  record(holdId: string, under?: LoadedKeyRing): Promise<CallHoldRecord | undefined>;
  decide(approver: Principal, holdId: string, decision?: 'approve' | 'deny', extra?: Partial<ApprovalDecisionRequest>): Promise<unknown>;
  act(operator: Principal, holdId: string, action: Partial<DeadLetterAction> & Pick<DeadLetterAction, 'action'>, under?: LoadedKeyRing): Promise<unknown>;
  /** A dead letter: the run hangs past its 50 ms handler timeout (the subject), approved by BOB. */
  deadLetter(args?: Json): Promise<string>;
  hang(tool: string): void;
  /** Hanging calls answer now; later calls answer at once. */
  release(): void;
  sweep(): Promise<unknown>;
  settled(): Promise<void>;
  advance(ms: number): void;
  /** Stop cleanly: the gate, then the store (flushed). */
  close(): Promise<void>;
  /** Stop as `kill -9` would, between batches: nothing queued is flushed later (the writer drains nothing more). */
  crash(): Promise<void>;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Start the gate over `home` with `options.keys`. A journal under another
 * setting is switched first, as `serve.ts` does.
 */
export async function startGate(home: JournalHome, options: StartGateOptions): Promise<JournalGate> {
  const { keys } = options;
  const calls: { tool: string; args: Json }[] = [];
  const hanging = new Set<string>();
  const waiting: (() => void)[] = [];
  const tools: BuildToolDefinition[] = Object.keys(SCHEMAS).map((name) => ({
    name,
    inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
    handler: (args: Record<string, unknown>) => {
      calls.push({ tool: name, args });
      const answer = options.answer?.(name) ?? `done ${name}`;
      if (hanging.has(name)) return new Promise((resolve) => waiting.push(() => resolve(answer)));
      return answer;
    },
  }));
  const built = createBuildBackend(tools);
  const names = Object.keys(SCHEMAS);
  const roles = snapshotRoleConfig({ ...ROLES, ...options.roles }, names, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(options.rulebook ?? RULEBOOK, { tools: built.toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const hash = policyHash(rb);
  const clock = createGateClock({ wall: () => home.clock.t });
  const setting: HashSetting = { alg: options.alg ?? 'sha384', contentKeyId: keys.content.active.id, principalKeyId: keys.principal.active.id };
  const fileOps = createFileOps();
  const makeStore = (): FileStateStore =>
    createFileStateStore({
      dir: home.dir,
      fileOps,
      locks: memoryLocks(),
      clock,
      setting,
      identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
      policyHash: hash,
      idleFlushMs: 1,
      // No test of this harness is about the 2 s default: a slow disk must not turn an answer into durable_timeout.
      durableWaitTimeoutMs: 30_000,
      log: (line) => home.logs.push(line),
      ...options.store,
    });
  let store = makeStore();
  let switched: SwitchReport | undefined;
  try {
    await store.open();
  } catch (error: unknown) {
    if (!(error instanceof SwitchNeededError)) throw error;
    store = makeStore();
    await store.open({ switching: true });
    switched = await runStartupSwitch(store, {
      now: () => clock.now(),
      keys,
      // As serve.ts (20-FIX-1): the evidence profile, and each tool's dead-letter retention.
      records: withEvidenceProfile(store, options.evidenceProfile ?? DEFAULT_EVIDENCE_PROFILE),
      deadLetterMs: (tool) => deadLetterRetentionMs(Object.hasOwn(rb.tools, tool) ? rb.tools[tool] : undefined),
      ...(options.beforeClosingBatch === undefined ? {} : { beforeClosingBatch: options.beforeClosingBatch }),
      ...(options.batchItems === undefined ? {} : { batchItems: options.batchItems }),
    });
    await store.writeWriterRecord();
  }
  const engine = new MCPackEngine(built.toolDefinitions, { roles });
  const gate = createGate({
    mode: options.mode ?? 'enforce',
    engine,
    roles,
    roleOf: (p) => ROLE_OF[p.subject],
    backend: built.backend,
    toolNames: new Set(names),
    serverInfo: { name: 'journal-gate', version: '0.0.0' },
    schemas: new Map(Object.entries(SCHEMAS)),
    rulebook: rb,
    policyHash: hash,
    store,
    contentKey: () => keys.content,
    principalKey: () => keys.principal,
    requestKey: () => keys.request,
    holdSweepMs: options.holdSweepMs ?? 0,
    // As serve.ts: an engine's response hook works with sessions in use.
    ...(options.riskEngine === undefined ? {} : { riskEngine: options.riskEngine, sessions: { log: (line: string) => void home.logs.push(line) } }),
    ...(options.evidenceProfile === undefined ? {} : { evidenceProfile: options.evidenceProfile }),
  });
  const signal = new AbortController().signal;
  const record = async (holdId: string, under: LoadedKeyRing = keys.content): Promise<CallHoldRecord | undefined> =>
    (await store.get<CallHoldRecord>(holdKeyOf(under, holdId), { fresh: true }))?.value;
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 3; i += 1) {
      await tick();
      await gate.runsIdle();
    }
  };
  const g: JournalGate = {
    home,
    store,
    gate,
    keys,
    switched,
    calls,
    call: (principal, tool, args) => gate.callTool(principal, tool, args, signal),
    async planHandle(tools = ['issue_refund'], principal = ALICE) {
      const reply = json(await gate.callTool(principal, 'declare_intent', { goal: 'run it', tools }, signal));
      if (reply.status !== 'approved') throw new Error(`plan not approved: ${JSON.stringify(reply)}`);
      return reply.plan_handle as string;
    },
    async held(tool, args, principal = ALICE) {
      const reply = json(await gate.callTool(principal, tool, args, signal));
      if (reply.status !== 'held') throw new Error(`not held: ${JSON.stringify(reply)}`);
      return reply.hold_id as string;
    },
    record,
    async decide(approver, holdId, decision = 'approve', extra = {}) {
      const statementDigest = (await record(holdId))!.statementDigest;
      return gate.approvals.decide(approver, holdId, { decision, statementDigest, ...extra });
    },
    async act(operator, holdId, action, under) {
      const found = await record(holdId, under);
      return gate.approvals.act(operator, holdId, {
        executionId: found?.executions.at(-1)?.id ?? 'exe_none',
        statementDigest: found?.statementDigest ?? 'sha384:none',
        ...action,
      } as DeadLetterAction);
    },
    async deadLetter(args = { invoice_id: 'inv-7', amount: 12_345 }) {
      hanging.add('issue_refund');
      const handle = await g.planHandle();
      const holdId = await g.held('issue_refund', { ...args, plan_handle: handle });
      await g.decide(BOB, holdId);
      // The run's handler timeout (50 ms) is what makes it a dead letter: wait for that outcome, not for a time.
      for (let i = 0; i < 400 && (await record(holdId))?.status !== 'uncertain'; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      if ((await record(holdId))?.status !== 'uncertain') throw new Error('no dead letter');
      return holdId;
    },
    hang(tool) {
      hanging.add(tool);
    },
    release() {
      hanging.clear();
      for (const go of waiting.splice(0)) go();
    },
    // As the gate's sweep (gate.ts): a dead letter is kept for its tool's retention; then the plans that have expired, and
    // the admission records that limit nobody.
    async sweep() {
      const report = await createHoldStore({
        store,
        contentKey: () => keys.content,
        principalKey: () => keys.principal,
        requestKey: () => keys.request,
        now: () => clock.now(),
        deadLetterMs: (tool) => deadLetterRetentionMs(Object.hasOwn(rb.tools, tool) ? rb.tools[tool] : undefined),
      }).sweep();
      await sweepPlans(store, { now: clock.now() });
      await sweepAdmission(store, { now: clock.now(), limits: everyLimit(rb), burst: DEFAULT_UNUSED_BURST });
      return report;
    },
    settled,
    advance(ms) {
      home.clock.t += ms;
    },
    async close() {
      // A stop: runs still hanging never answer (their late results would settle dead letters).
      if (hanging.size === 0) await settled();
      gate.destroy();
      engine.destroy();
      await store.close();
    },
    async crash() {
      // As kill -9 between batches: whatever is durable stays; nothing hanging answers. The store is closed
      // only so this process stops appending to the file the next start opens.
      gate.destroy();
      engine.destroy();
      await store.close();
    },
  };
  return g;
}

/** One evidence record as the journal holds it, and the index of its batch in the file. */
export interface JournalEvidence {
  readonly record: Readonly<Record<string, unknown>>;
  readonly batch: number;
}

/**
 * The journal's evidence records in file order (which is `evidenceSeq`
 * order), each with its batch, and the two checks a reader runs:
 * `verifyEvidenceChain` over every record and `mcpack journal verify` on the
 * directory (its exit code). After {@link JournalGate.close}. Plan 20-08.
 */
export async function journalEvidence(
  home: JournalHome,
  keys: GateKeys,
): Promise<{ readonly records: readonly JournalEvidence[]; readonly chain: EvidenceChainResult; readonly verifyExit: number; readonly verifyErr: string }> {
  const records: JournalEvidence[] = [];
  let batch = 0;
  const report = await inspectJournal(join(home.dir, JOURNAL_FILE), createFileOps(), {
    onBatch: (found) => {
      for (const r of found.records) if (r.kind === 'evidence') records.push({ record: r.record as unknown as Record<string, unknown>, batch });
      batch += 1;
    },
  });
  if (report.damage !== null) throw new Error(`the journal is damaged: ${report.message ?? ''}`);
  const chain = verifyEvidenceChain(
    records.map((r) => r.record),
    { setting: { alg: 'sha384', contentKeyId: keys.content.active.id, principalKeyId: keys.principal.active.id } },
  );
  let verifyErr = '';
  const verifyExit = await runMcpackCli(['journal', 'verify', home.dir], {
    stdout: { write: () => true },
    stderr: { write: (text: string) => (verifyErr += text) },
    now: () => home.clock.t,
  });
  return { records, chain, verifyExit, verifyErr };
}

/** Every file under the journal directory, but the lock files, as one latin1 string (a byte scan, RA-9 and RD-9). */
export function journalBytes(dir: string): string {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) {
        if (name !== 'locks') walk(path);
      } else {
        out.push(readFileSync(path).toString('latin1'));
      }
    }
  };
  walk(dir);
  return out.join('\n');
}

/** OS locks between in-process copies (as `test/duties.test.ts`): an exclusive lock excludes every other holder. */
export function lockTable(): { provider(): LockProvider } {
  const holders = new Map<LockName, Map<LockProvider, 'shared' | 'exclusive'>>();
  const on = (name: LockName): Map<LockProvider, 'shared' | 'exclusive'> => {
    let map = holders.get(name);
    if (map === undefined) holders.set(name, (map = new Map()));
    return map;
  };
  return {
    provider() {
      const p = {
        tryExclusive(name: LockName) {
          const map = on(name);
          if (map.has(p)) throw new Error(`already held: ${name}`);
          if (map.size > 0) return false;
          map.set(p, 'exclusive');
          return true;
        },
        tryShared(name: LockName) {
          const map = on(name);
          if ([...map.entries()].some(([holder, mode]) => mode === 'exclusive' && holder !== p)) return false;
          map.set(p, 'shared');
          return true;
        },
        release(name: LockName) {
          on(name).delete(p);
        },
        held: (name: LockName) => on(name).get(p) ?? null,
        close() {
          for (const map of holders.values()) map.delete(p);
        },
      } as unknown as LockProvider;
      return p;
    },
  };
}
