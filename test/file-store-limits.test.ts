/**
 * The file store's limits and defensive branches (19-07 coverage follow-up):
 * a durable batch read back after the journal changed on disk, a durable
 * wait that timed out before its batch failed, a `stat` error at startup,
 * the record-count and payload limits, `scan` over outbox keys, with a limit
 * and over a queued delete, exhausted writer numbers, a flush whose every
 * batch the journal refuses, and the gate's `recordTooLargeAtHold` count.
 * In process; faults go through `FileOps` (D-19-35).
 */
import { closeSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileOps } from '../src/journal/fileops.js';
import type { RawFs } from '../src/journal/fileops.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore, FileStoreOptions, WriterIdentity } from '../src/journal/file-store.js';
import { encodeBatch, HEADER_BYTES, MAX_PAYLOAD_BYTES, MAX_RECORDS, MAX_WRITER } from '../src/journal/format.js';
import type { LockName, LockProvider } from '../src/journal/locks.js';
import { frameBound } from '../src/journal/writer.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createMemoryStateStore } from '../src/state/memory-store.js';
import { evidenceKey, outboxKey, withRecords } from '../src/state/records.js';
import type { HashSetting } from '../src/state/store.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { faultFs } from './support/fault-fs.js';
import { testPrincipal } from './support/gate-harness.js';
import { firstCheckpoint, flipByte, JournalBuilder, writerRecord } from './support/journal-builder.js';
import { sampleEvent, sampleEvidence } from './support/store-contract.js';

// ─── Fixtures ────────────────────────────────────────────────────────────────

/** The contract's sample records are keyed under key ID k1. */
const SETTING: HashSetting = Object.freeze({ alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'k1' });
const POLICY = `sha384:${'b'.repeat(96)}` as const;
const IDENTITY: WriterIdentity = Object.freeze({ generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: `sha384:${'e'.repeat(96)}`, mode: 'enforce' });

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** A prepared journal directory under the system temp directory. */
async function journalDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-fsl-'));
  dirs.push(root);
  return prepareJournalDir(join(root, 'journal-dir'), { fileOps: createFileOps() });
}

/** An in-process LockProvider: one holder per lock. */
function memoryLocks(): LockProvider {
  const held = new Map<LockName, 'shared' | 'exclusive'>();
  return {
    tryExclusive(name: LockName) {
      if (held.has(name)) throw new Error(`already held: ${name}`);
      held.set(name, 'exclusive');
      return true;
    },
    tryShared(name: LockName) {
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
  };
}

/** A file store over `dir` (default a fresh one), not opened. */
async function fileStore(
  overrides: Partial<FileStoreOptions> & { readonly raw?: RawFs } = {},
): Promise<{ readonly store: FileStateStore; readonly dir: string; readonly locks: LockProvider }> {
  const dir = overrides.dir ?? (await journalDir());
  const locks = overrides.locks ?? memoryLocks();
  const store = createFileStateStore({
    durableWaitTimeoutMs: 30_000,
    dir, fileOps: createFileOps(overrides.raw), locks, setting: SETTING, identity: IDENTITY, policyHash: POLICY, ...overrides,
  });
  cleanups.push(() => store.close());
  return { store, dir, locks };
}

async function opened(overrides: Partial<FileStoreOptions> & { readonly raw?: RawFs } = {}) {
  const o = await fileStore(overrides);
  await o.store.open();
  return o;
}

/** A latch a fault hook can wait on. */
function latch(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** Writes `bytes` over the file at `at`, through a descriptor of its own (the store's stays open). */
function overwrite(path: string, at: number, bytes: Uint8Array): void {
  const fd = openSync(path, 'r+');
  try {
    writeSync(fd, bytes, 0, bytes.length, at);
  } finally {
    closeSync(fd);
  }
}

const keysOf = async (store: FileStateStore, prefix: string, limit?: number): Promise<string[]> => {
  const out: string[] = [];
  for await (const [key] of store.scan(prefix, limit === undefined ? {} : { limit })) out.push(key);
  return out;
};

// ─── Reading back ────────────────────────────────────────────────────────────

describe('a durable batch read back', () => {
  it('that no longer decodes on disk throws an internal error: a header, a payload, a record (get of an evidence key, readAfter)', async () => {
    const { store, dir } = await opened();
    const path = join(dir, JOURNAL_FILE);
    // The evidence record's batch is the next one: it starts where the journal ends now.
    const offset = statSync(path).size;
    const evidence = sampleEvidence('dec_readback');
    expect(await store.commit(withRecords({ put: {} }, { evidence: [evidence] }))).toEqual({ ok: true });
    const seq = store.headSeq;
    const batch = Uint8Array.from(readFileSync(path).subarray(offset));
    expect((await store.get(evidenceKey(evidence)))?.value).toEqual(evidence);

    // A byte of the payload changed: the payload checksum no longer matches.
    overwrite(path, offset, flipByte(batch, HEADER_BYTES + 8));
    await expect(store.get(evidenceKey(evidence))).rejects.toThrow(`MCPack: internal: the batch at byte ${offset} of the journal doesn't decode.`);

    // A batch with valid checksums whose frame isn't a record.
    overwrite(path, offset, encodeBatch({ writer: store.writerNumber!, firstSeq: seq, time: 1, frames: [Buffer.from('not json')] }));
    await expect(store.get(evidenceKey(evidence))).rejects.toThrow(`MCPack: internal: record 0 of the batch at byte ${offset} doesn't decode.`);
    await expect(store.readAfter(seq - 1)).rejects.toThrow('MCPack: internal: a durable journal record no longer decodes.');

    // No batch header there at all.
    overwrite(path, offset, Buffer.from('XXXX'));
    await expect(store.get(evidenceKey(evidence))).rejects.toThrow(`MCPack: internal: no batch header at byte ${offset} of the journal.`);
    await expect(store.readAfter(seq - 1)).rejects.toThrow(`no batch header at byte ${offset}`);

    // Restored, it reads back as committed.
    overwrite(path, offset, batch);
    expect((await store.get(evidenceKey(evidence)))?.value).toEqual(evidence);
  });
});

// ─── scan and a queued delete ────────────────────────────────────────────────

describe("scan and get over the copy's view", () => {
  it('scan finds outbox keys, stops at its limit, and skips a key whose delete is queued; get of that key is undefined', async () => {
    const fault = faultFs();
    const { store } = await opened({ raw: fault.raw });
    const event = sampleEvent('evt_scan');
    expect(await store.commit(withRecords({ put: { 'k/a': 1, 'k/b': 2, 'k/c': 3 } }, { events: [event] }))).toEqual({ ok: true });

    const outbox: [string, unknown][] = [];
    for await (const [key, entry] of store.scan('outbox/')) outbox.push([key, entry.value]);
    expect(outbox).toEqual([[outboxKey(event), event]]);
    expect(await keysOf(store, 'k/', 2)).toEqual(['k/a', 'k/b']);
    expect(await keysOf(store, 'k/', 0)).toEqual([]);

    // A delete held at the flush: the copy's view already has the key gone.
    const stall = latch();
    fault.before('fsync', () => stall.wait);
    const deleting = store.commitQueued({ expect: { 'k/b': (await store.get('k/b'))!.version }, put: { 'k/b': null } });
    expect(await deleting.queued).toEqual({ ok: true });
    expect(await store.get('k/b')).toBeUndefined();
    expect(await keysOf(store, 'k/')).toEqual(['k/a', 'k/c']);
    expect(await keysOf(store, 'k/', 2)).toEqual(['k/a', 'k/c']);
    stall.open();
    expect(await deleting.durable).toMatchObject({ ok: true });
    expect(await keysOf(store, 'k/')).toEqual(['k/a', 'k/c']);
  });
});

// ─── The durable wait and the failed state ───────────────────────────────────

describe('the durable wait', () => {
  it('a batch that timed out and then fails keeps its durable_timeout answer: no second answer, no onLate', async () => {
    const stall = latch();
    const fault = faultFs();
    const { store } = await opened({ raw: fault.raw, durableWaitTimeoutMs: 50 });
    let inFsync!: () => void;
    const stalled = new Promise<void>((resolve) => (inFsync = resolve));
    fault.before('fsync', () => {
      inFsync();
      return stall.wait;
    });
    const fsyncs = fault.calls.fsync;
    const onLate = vi.fn();
    const committed = store.commitQueued({ put: { slow: 1 } }, { onLate });
    expect(await committed.durable).toEqual({ ok: false, conflict: 'durable_timeout' });
    // The batch's fsync is stalled (on a slow machine it may get there after the timeout); it then fails, and
    // the journal enters the failed state.
    await stalled;
    expect(fault.calls.fsync).toBe(fsyncs + 1);
    fault.fail('fsync', 'EIO');
    stall.open();
    await vi.waitFor(() => expect(store.journalMetrics().state).toBe('failed'));
    expect(await committed.durable).toEqual({ ok: false, conflict: 'durable_timeout' });
    expect(onLate).not.toHaveBeenCalled();
    expect(await store.get('slow')).toBeUndefined();
    expect(store.journalMetrics().durableTimeouts).toBe(1);
  });
});

// ─── Opening ──────────────────────────────────────────────────────────────────

describe('opening', () => {
  it('a stat error other than ENOENT stops startup and releases the write lock; the next open starts', async () => {
    const fault = faultFs();
    const { store, locks } = await fileStore({ raw: fault.raw });
    fault.fail('stat', 'EACCES');
    await expect(store.open()).rejects.toThrow('EACCES');
    expect(locks.held('write')).toBeNull();
    await expect(store.get('x')).rejects.toThrow("journal store isn't open");
    await store.open();
    expect(store.writerNumber).toBe(1);
  });

  it('refuses a journal whose writer numbers are used up, before it writes anything', async () => {
    const dir = await journalDir();
    const path = join(dir, JOURNAL_FILE);
    const built = new JournalBuilder({ writer: MAX_WRITER });
    built.add([firstCheckpoint(SETTING), writerRecord(MAX_WRITER)]);
    const bytes = built.writeTo(path);
    // generation null: no generation check, so the writer number is what refuses.
    const { store, locks } = await fileStore({ dir, identity: { ...IDENTITY, generation: null } });
    await expect(store.open()).rejects.toThrow('MCPack: the journal has run out of writer numbers; compact or restore it.');
    expect(locks.held('write')).toBeNull();
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });
});

// ─── The batch limits ─────────────────────────────────────────────────────────

describe('the batch limits', () => {
  it('refuses a batch of more than 65,535 records, and one under 4 MiB of JSON whose frames could pass 4 MiB of payload', async () => {
    const { store } = await opened();
    const head = store.headSeq;
    const many = Object.fromEntries(Array.from({ length: MAX_RECORDS + 1 }, (_, i) => [`r${i}`, 0]));
    expect(await store.commit({ put: many })).toEqual({ ok: false, conflict: 'batch_too_large' });

    // Every frame's bound is at least frameBound(64) (the chain overhead): this many small records pass the
    // payload limit, though their JSON is far under batchBytes and their count under MAX_RECORDS.
    const n = Math.floor(MAX_PAYLOAD_BYTES / frameBound(64)) + 1;
    const small = Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, 0]));
    expect(n).toBeLessThan(MAX_RECORDS);
    expect(Buffer.byteLength(JSON.stringify(small))).toBeLessThan(PERSISTED_LIMITS.batchBytes / 10);
    expect(await store.commit({ put: small })).toEqual({ ok: false, conflict: 'batch_too_large' });

    // Refused whole, before anything was queued.
    expect(store.journalMetrics().conflicts.batchTooLarge).toBe(2);
    expect(await store.get('r0')).toBeUndefined();
    expect(await store.get('p0')).toBeUndefined();
    expect(store.headSeq).toBe(head);
  });

  it('a flush whose every batch the journal refuses at sealing writes nothing; the next flush writes', async () => {
    const { store, dir } = await opened();
    const head = store.headSeq;
    const size = statSync(join(dir, JOURNAL_FILE)).size;
    // The carried list's shape is the chain's to check (19-04): a writer-side refusal, alone in its flush.
    expect(await store.commit({ put: { 'mcpack/carried': 'not a list' } })).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(store.headSeq).toBe(head);
    expect(statSync(join(dir, JOURNAL_FILE)).size).toBe(size);
    expect(await store.get('mcpack/carried')).toBeUndefined();
    expect(await store.commit({ put: { fine: 1 } })).toEqual({ ok: true });
    expect(store.headSeq).toBe(head + 1);
  });
});

// ─── The record limit at hold, counted ───────────────────────────────────────

describe('metrics().records: recordTooLargeAtHold', () => {
  const SCHEMAS: Record<string, StrictSchema> = {
    export_report: { type: 'object', properties: { name: { type: 'string' }, note: { type: 'string' } }, required: ['name'] },
    // The same tool, approvable by 250 roles of 64 bytes: its stored hold can't fit the record limit (the guard of draft 5.3).
    bulk_export: { type: 'object', properties: { name: { type: 'string' }, note: { type: 'string' } }, required: ['name'] },
    note: { type: 'object', properties: { text: { type: 'string' } } },
  };
  const NAMES = Object.keys(SCHEMAS);
  const APPROVERS = Array.from({ length: 250 }, (_, i) => `ap${String(i).padStart(3, '0')}${'r'.repeat(59)}`);
  const RULEBOOK: Rulebook = {
    version: 1,
    tools: {
      export_report: { needsPlan: true, effect: 'export data', sideEffects: 'none', hold: { approvalThreshold: 0, approverRole: 'lead' } },
      bulk_export: { needsPlan: true, effect: 'export data', sideEffects: 'none', hold: { approvalThreshold: 0, approverRole: 'lead', alsoApprovedBy: APPROVERS } },
      note: { needsPlan: false },
    },
    planApproverRole: 'lead',
    planCaps: { '*': { tools: { export_report: { calls: 10 }, bulk_export: { calls: 10 } }, maxExpiresInSeconds: 86_400 } },
  };
  const ROLES = {
    agent: { tools: ['export_report', 'bulk_export', 'note'] },
    lead: { tools: ['note'] },
    ...Object.fromEntries(APPROVERS.map((name) => [name, { tools: ['note'] }])),
  };
  const ALICE: Principal = testPrincipal({ kind: 'verified', issuer: 'https://issuer.test.invalid', subject: 'person-a', clientId: 'person-a-app', tenant: 'corp/t1' });

  it('a held call whose stored hold would not fit the record limit is denied and counted; a call that fits, near the request bound too, is held (21A-07b)', async () => {
    const tools: BuildToolDefinition[] = NAMES.map((name) => ({
      name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'], handler: () => `done ${name}`,
    }));
    const { backend, toolDefinitions } = createBuildBackend(tools);
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    const engine = new MCPackEngine(toolDefinitions, { roles });
    cleanups.push(() => engine.destroy());
    const content = testRing();
    const principal = testRing();
    const request = testRing();
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: (p) => (p.subject === 'person-a' ? 'agent' : undefined), backend, toolNames: new Set(NAMES),
      serverInfo: { name: 'hold-limit', version: '0' }, schemas: new Map(Object.entries(SCHEMAS)), rulebook: rb, policyHash: policyHash(rb),
      store: createMemoryStateStore(), contentKey: () => content, principalKey: () => principal, requestKey: () => request, holdSweepMs: 0,
    });
    cleanups.push(() => gate.destroy());
    const signal = new AbortController().signal;
    const declared = JSON.parse(textOf(await gate.callTool(ALICE, 'declare_intent', { goal: 'reports', tools: ['export_report', 'bulk_export'] }, signal))) as Record<string, unknown>;
    expect(declared.status).toBe('approved');
    const plan = declared.plan_handle as string;

    // Under heldRequestBytes the run's authorized record is sized by its own fields: nothing of the old worst case.
    const near = 'n'.repeat(PERSISTED_LIMITS.heldRequestBytes - 200);
    const nearHeld = await gate.callTool(ALICE, 'export_report', { name: 'r', note: near, plan_handle: plan }, signal);
    expect((JSON.parse(textOf(nearHeld)) as Record<string, unknown>).status).toBe('held');
    expect(gate.recordMetrics()).toMatchObject({ recordTooLargeAtHold: 0 });
    // A tool whose stored hold can't fit the limit (250 approver roles) is refused at admission, and counted.
    const refused = await gate.callTool(ALICE, 'bulk_export', { name: 'r', note: 'x', plan_handle: plan }, signal);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/^Refused\./);
    expect(gate.recordMetrics()).toMatchObject({ recordTooLargeAtHold: 1 });
    expect(gate.decisionMetrics()).toMatchObject({ denied: 1, held: 1 });

    const fits = await gate.callTool(ALICE, 'export_report', { name: 'r', note: 'n'.repeat(1024), plan_handle: plan }, signal);
    expect((JSON.parse(textOf(fits)) as Record<string, unknown>).status).toBe('held');
    expect(gate.recordMetrics()).toMatchObject({ recordTooLargeAtHold: 1 });
    expect(gate.decisionMetrics()).toMatchObject({ denied: 1, held: 2 });
  });
});
