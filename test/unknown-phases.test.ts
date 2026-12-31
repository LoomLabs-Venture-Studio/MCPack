/**
 * UP-1 (docs/contracts.md §9.1, §9.4, §9.7): evidence of a phase a later version added. Every reader keeps such a
 * record as it is, inside both chains, and acts on nothing in it. A changed byte, a break of a chain and a phase
 * written any other way are refused, no writer writes one, and a known phase is checked as strictly as before.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import { createAnalyticsView } from '../src/evidence/analytics-view.js';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { StartupAnchor } from '../src/evidence/checkpoint.js';
import { createEvidenceDrain, readPosition } from '../src/evidence/drain.js';
import { fileEvidenceSink } from '../src/evidence/file-sink.js';
import { evidenceTagMismatch, JournalChain, JournalChainError, recordHash } from '../src/journal/chain.js';
import type { EvidenceBody, UnchainedRecord } from '../src/journal/chain.js';
import { COMPACTION_KEY, KEPT_FILE, readCompactionRecord } from '../src/journal/compaction.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore, FileStoreOptions } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import { checkRecordShape, decodeHeader, decodePayload, encodeRecord, EVIDENCE_PHASES, HEADER_BYTES, isUnknownPhase } from '../src/journal/format.js';
import type { JournalRecord } from '../src/journal/format.js';
import { discardListAfter, inspectJournal, JournalDamagedError, recover } from '../src/journal/recover.js';
import { appendOfflineBatch, runMcpackCli } from '../src/journal/tool.js';
import { isKnownEvidenceRecord, readFileSinkRecords, verifyEvidenceChain } from '../src/index.js';
import type { Checkpoint, CheckpointStore, EvidenceRecord, EvidenceWireRecord } from '../src/index.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { startAssembled } from '../src/serve.js';
import { createGateClock } from '../src/state/memory-store.js';
import { buildClockEvidence, evidenceKey } from '../src/state/records.js';
import { assembleEnforcing } from './support/enforce.js';
import { callRecord, digestTag, firstCheckpoint, gateRecord, JournalBuilder, keyedTag, POLICY_HASH, reframe, SETTING, smallJournal, smallSnapshot, stateRecord, T0 } from './support/journal-builder.js';
import type { BuiltBatch } from './support/journal-builder.js';
import { journalHome, memoryLocks } from './support/journal-gate.js';
import type { JournalHome } from './support/journal-gate.js';

// Room for a runner several times slower than the machine this was written on.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
const homes: JournalHome[] = [];
afterAll(() => {
  for (const h of homes) rmSync(h.root, { recursive: true, force: true });
});
const home = async (): Promise<JournalHome> => {
  const h = await journalHome('mcpack-up-');
  homes.push(h);
  return h;
};
const ops = createFileOps();

type Later = Extract<UnchainedRecord, { kind: 'evidence' }>;
type Fields = Readonly<Record<string, unknown>>;

/** Fields this version gives a meaning, holding what it would never write there: tags, a switch, a clock reset, an accepted truncation. */
const OWN: Fields = {
  principalKey: 'nobody', role: ['agent'], tool: { id: 7 }, toolBytes: 'many', argHash: 'md5:00', outcome: 'allow', rulesFired: 'none',
  approval: { by: ['person-a', 'person-b'], approverKey: 'not a key', statementDigest: 1 },
  facts: { reach: { hash: 'md5:1', list: [1, { deep: null }] }, amount: 1e21, text: '\u00e9 \u{1F512} \u2028 "quoted"' },
  meta: { hash: 'x', redacted: { a: 1 } },
  reason: 'switch', nextHash: { alg: 'sha512', contentKeyId: 'c9', principalKeyId: 'p9' },
  clock: { event: 'reset', wall: 1 }, cause: 'accepted_truncation', unverifiable: { fromSeq: 1, throughSeq: 2 },
};
const body = (phase: unknown, fields: Fields = OWN, decisionId = `x_${String(phase)}`): Record<string, unknown> => ({ v: 0, ts: T0 + 1, phase, decisionId, policyHash: POLICY_HASH, ...fields });
const later = (phase = 'response', fields: Fields = OWN, decisionId?: string): Later => ({ kind: 'evidence', record: body(phase, fields, decisionId) as unknown as EvidenceBody });

const evidenceIn = (batches: readonly BuiltBatch[]): Record<string, unknown>[] =>
  batches.flatMap((b) => b.records).flatMap((r) => (r.kind === 'evidence' ? [r.record as unknown as Record<string, unknown>] : []));
/** A record with its hash made again, as a forger with the method would. */
const rehashed = (record: Fields): Record<string, unknown> => ({ ...record, hash: recordHash({ v: 0, kind: 'evidence', record } as unknown as JournalRecord, 'sha384') });
/** The batches through a reader's chain: the first problem's kind, or the chain after them. */
function read(batches: readonly Uint8Array[]): { readonly chain: JournalChain; readonly problem: string | null; readonly detail: string } {
  const chain = JournalChain.empty();
  for (const bytes of batches) {
    const header = decodeHeader(bytes);
    const payload = header.ok ? decodePayload(header.header, bytes.subarray(HEADER_BYTES)) : undefined;
    if (!header.ok || payload?.ok !== true) return { chain, problem: 'framing', detail: '' };
    const check = chain.acceptBatch(header.header, payload.frames);
    if (!check.ok) return { chain, problem: check.problem.kind, detail: check.problem.detail };
  }
  return { chain, problem: null, detail: '' };
}
const started = (): JournalBuilder => {
  const b = new JournalBuilder();
  b.add([firstCheckpoint()]);
  return b;
};
const verified = (records: Iterable<unknown>) => verifyEvidenceChain(records, { setting: SETTING });

describe('UP-1: which phases are a later version\'s', () => {
  it.each(['response', 'conformance_probe', 'a', '_', 'clocks', 'a'.repeat(32)])('%s: the readers take it, the writer refuses it', (phase) => {
    expect(isUnknownPhase(phase)).toBe(true);
    const b = started();
    b.later([later(phase)]);
    expect(read(b.batches.map((x) => x.bytes))).toMatchObject({ problem: null });
    expect(verified(evidenceIn(b.batches))).toMatchObject({ ok: true, records: 2 });
    const w = started();
    expect(() => w.add([later(phase)])).toThrow(JournalChainError);
    expect(() => w.add([later(phase)])).toThrow('has an invalid record at seq 2 (its evidence record has an unknown phase)');
  });

  // Not "unknown" but malformed: a known phase in another case or with an odd character can't pass as a later one.
  it.each([
    '', 'Authorized', 'HELD', 'Response', 'dead-letter', 'dead letter', 'held1', 'held ', ' held', 'held\n', 'held\u0000', '\u0430uthorized', 'r\u00e9ponse',
    'a'.repeat(33), 7, null, true, ['response'], { phase: 'response' }, undefined,
  ])('%j is refused by both sides', (phase) => {
    expect(isUnknownPhase(phase)).toBe(false);
    const why = 'its evidence record has an invalid phase; it must be 1 to 32 characters of a-z and _';
    const b = started();
    b.forge(body(phase, OWN, 'x_1'));
    expect(read(b.batches.map((x) => x.bytes))).toMatchObject({ problem: 'shape', detail: `has an invalid record at seq 2 (${why})` });
    expect(verified(evidenceIn(b.batches))).toMatchObject({ ok: false, index: 1, problem: 'shape', message: `record 1: ${why}.` });
    expect(() => started().add([{ kind: 'evidence', record: body(phase, OWN, 'x_1') as unknown as EvidenceBody }])).toThrow(why);
  });

  it('isKnownEvidenceRecord: the 14 phases, and nothing else', () => {
    for (const phase of EVIDENCE_PHASES) {
      expect(isKnownEvidenceRecord({ phase } as unknown as EvidenceWireRecord)).toBe(true);
      expect(isUnknownPhase(phase)).toBe(false);
    }
    for (const phase of ['response', 'Held', '', 'toString']) expect(isKnownEvidenceRecord({ phase } as unknown as EvidenceWireRecord)).toBe(false);
  });
});

describe('UP-1: what a reader still checks', () => {
  const D = digestTag('sha384', '77');

  it('every base field; the record\'s other fields are never judged', () => {
    const chained: Fields = { ...body('response'), seq: 2, prev: D, evidenceSeq: 2, evidencePrev: D, hash: D };
    const shape = (record: Fields): string => {
      const r = checkRecordShape({ v: 0, kind: 'evidence', record }, 'reader');
      return r.ok ? 'ok' : r.detail;
    };
    expect(shape(chained)).toBe('ok');
    expect(evidenceTagMismatch(chained, SETTING)).toBeNull();
    for (const [field, values] of Object.entries({
      v: [undefined, 1, '0'], seq: [undefined, 0, 1.5, '2'], evidenceSeq: [undefined, 0, '2'], prev: [undefined, 'x', `sha384:${'0'.repeat(95)}`], evidencePrev: [undefined, null],
      hash: [undefined, 'md5:00'], ts: [undefined, -1, 1.5, `${T0}`], decisionId: [undefined, '', 7], policyHash: [undefined, null, digestTag('sha256')],
    })) {
      for (const value of values) expect([field, value, shape({ ...chained, [field]: value })]).toEqual([field, value, expect.stringContaining('its evidence record has ')]);
    }
    expect(evidenceTagMismatch({ ...chained, policyHash: 'x' }, SETTING)).toBe('policyHash');
  });

  it('a known phase stays as strict: malformed, or with a tag under another key', () => {
    for (const phase of EVIDENCE_PHASES) {
      const b = started();
      b.forge(body(phase, OWN, 'x_1'));
      expect([phase, read(b.batches.map((x) => x.bytes)).problem, verified(evidenceIn(b.batches))]).toEqual([phase, 'shape', expect.objectContaining({ ok: false, problem: 'shape' })]);
    }
    const call = (callRecord(SETTING, 'dec_1') as Later).record as unknown as Fields;
    const tagged: [string, Fields][] = [
      ['principalKey', { principalKey: keyedTag('sha384', 'p9') }],
      ['facts', { facts: { note: { truncated: true, hash: keyedTag('sha384', 'c9'), bytes: 9 } } }],
      ['approval.approverKey', { approval: { approverKey: keyedTag('sha384', 'p9'), statementDigest: D, actionDigest: D } }],
    ];
    for (const [field, change] of tagged) {
      const b = started();
      b.forge({ ...call, ...change });
      expect(read(b.batches.map((x) => x.bytes))).toMatchObject({ problem: 'tag', detail: expect.stringContaining(`(${field})`) });
      expect(verified(evidenceIn(b.batches))).toMatchObject({ ok: false, problem: 'tag' });
      // The same field, whatever it holds, on a later version's record: covered by the hash, judged by nobody.
      const u = started();
      u.later([later('response', change)]);
      expect(verified(evidenceIn(u.batches))).toMatchObject({ ok: true });
    }
  });

  it('both chains: a record taken out, moved, renamed, edited, or linked elsewhere with a new hash', () => {
    const b = started();
    for (const r of [callRecord(SETTING, 'dec_1') as Later, later(), callRecord(SETTING, 'dec_2') as Later, later('other_phase')]) b.later([stateRecord('usage/a', { used: 1 }) as Extract<UnchainedRecord, { kind: 'state' }>, r]);
    const all = evidenceIn(b.batches);
    const bytes = b.batches.map((x) => x.bytes);
    expect(verified(all)).toMatchObject({ ok: true, records: 5, setting: SETTING });
    expect(read(bytes)).toMatchObject({ problem: null });
    const at = (change: (record: Record<string, unknown>) => Fields): unknown[] => all.map((r, i) => (i === 2 ? change({ ...r }) : r));
    const problemOf = (records: unknown[]) => {
      const result = verified(records);
      return result.ok ? 'ok' : `${result.index} ${result.problem}`;
    };
    expect(problemOf(all.filter((_, i) => i !== 2))).toBe('2 evidence_seq');
    expect(problemOf(all.filter((_, i) => i !== 1))).toBe('1 evidence_seq');
    expect(problemOf([all[0], all[1], all[3], all[2], all[4]])).toBe('2 evidence_seq');
    expect(problemOf(at((r) => ({ ...r, phase: 'respond' })))).toBe('2 hash');
    expect(problemOf(at((r) => ({ ...r, approval: { by: ['person-a'] } })))).toBe('2 hash');
    expect(problemOf(at(({ facts: _gone, ...r }) => r))).toBe('2 hash');
    expect(problemOf(at((r) => rehashed({ ...r, evidencePrev: D })))).toBe('2 evidence_prev');
    // Made again with a right hash, the next record gives it away.
    expect(problemOf(at((r) => rehashed({ ...r, outcome: 'deny' })))).toBe('3 evidence_prev');
    // The journal's own chain too, whose prev the sink can't check.
    const swapped = (change: Fields): string => {
      const batch = b.batches[2]!;
      const [state, evidence] = batch.records as [JournalRecord, Extract<JournalRecord, { kind: 'evidence' }>];
      const record = rehashed({ ...(evidence.record as unknown as Fields), ...change });
      const { problem, detail } = read([bytes[0]!, bytes[1]!, reframe(batch, [state, { ...evidence, record } as unknown as JournalRecord].map(encodeRecord)), bytes[3]!]);
      return problem === null ? 'ok' : `${problem} at ${/at seq (\d+)/.exec(detail)![1]}`;
    };
    // The record is seq 5; made again with a right hash, the next one gives it away here too.
    expect([swapped({}), swapped({ prev: D }), swapped({ evidencePrev: D }), swapped({ evidenceSeq: 9 }), swapped({ outcome: 'deny' })]).toEqual(['ok', 'fork at 5', 'evidence_fork at 5', 'evidence_seq at 5', 'fork at 6']);
    // A file, or a deployment's evidence, never starts with one.
    const zero = `sha384:${'0'.repeat(96)}`;
    const opening = rehashed({ ...all[2], reason: 'first', nextHash: SETTING, seq: 1, evidenceSeq: 1, prev: zero, evidencePrev: zero });
    expect(read([reframe(b.batches[0]!, [encodeRecord({ v: 0, kind: 'evidence', record: opening } as unknown as JournalRecord)])]).problem).toBe('first_record');
    expect(verified([opening])).toMatchObject({ ok: false, problem: 'checkpoint' });
  });

  it('any changed byte: of its frame under a valid checksum, and of its line in a sink', () => {
    const b = started();
    const batch = b.later([later()]);
    const frame = Buffer.from(encodeRecord(batch.records[0]!));
    const line = Buffer.from(JSON.stringify(evidenceIn([batch])[0]), 'utf8');
    const first = evidenceIn(b.batches)[0];
    const accepted: string[] = [];
    for (let i = 0; i < frame.length; i += 1) {
      const changed = Buffer.from(frame);
      changed[i] = changed[i]! ^ 1;
      if (read([b.batches[0]!.bytes, reframe(batch, [changed])]).problem === null) accepted.push(`frame ${i}`);
    }
    for (let i = 0; i < line.length; i += 1) {
      const changed = Buffer.from(line);
      changed[i] = changed[i]! ^ 1;
      let record: unknown;
      try {
        record = JSON.parse(changed.toString('utf8'));
      } catch {
        continue;
      }
      if (verified([first, record]).ok) accepted.push(`line ${i}`);
    }
    expect(frame.length).toBeGreaterThan(1000);
    expect(accepted).toEqual([]);
  });
});

describe('UP-1: nothing in it is acted on', () => {
  it('its nextHash switches nothing, its clock resets nothing, and it is no call in the analytics', () => {
    const b = started();
    const batch = b.later([later('response'), later('checkpoint_two'), later('clock_two')], { time: T0 + 5_000 });
    expect(b.chain.setting).toEqual(SETTING);
    expect(b.chain.history).toHaveLength(1);
    expect(verified(evidenceIn(b.batches))).toMatchObject({ ok: true, setting: SETTING });
    // A real clock reset lets the next batch's time go back; this one doesn't, in its own batch or the next.
    const back = started();
    back.time = T0 - 1_000;
    expect(() => back.later([later()])).toThrow("before the previous batch's");
    b.forge((gateRecord('clock', { clock: { event: 'raised', wall: 1, highWater: 2, stepMs: 1 } }) as Later).record as unknown as Record<string, unknown>, { time: T0 + 4_000 });
    expect(read(b.batches.map((x) => x.bytes)).problem).toBe('time');
    const view = createAnalyticsView();
    view.applyJournal(batch.records);
    view.applyJournal((b.later([later('response', { principalKey: keyedTag('sha384', 'p1'), tool: 'refund', role: 'agent', outcome: 'allow', rulesFired: [] })], { time: T0 + 6_000 })).records);
    expect(view.size).toBe(0);
  });

  it('it accepts no truncation: another writer\'s batch inside a snapshot stays damage', () => {
    const snapshot = smallSnapshot(0).batches.slice(0, 2);
    const inside = (record: Fields): string | null => {
      const b = new JournalBuilder({ writer: 4 });
      b.chain = read(snapshot.map((x) => x.bytes)).chain;
      return read([...snapshot.map((x) => x.bytes), b.forge(record, { time: T0 }).bytes]).problem;
    };
    expect(inside(body('response'))).toBe('snapshot_incomplete');
    expect(inside(body('gap_two'))).toBe('snapshot_incomplete');
    expect(inside(body('gap', { cause: 'accepted_truncation' }, 'gap_1'))).toBeNull();
  });
});

// ── Through real files ───────────────────────────────────────────────────────

const pathOf = (h: JournalHome): string => join(h.dir, JOURNAL_FILE);

const COMPACT = { eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} };

/** Startup's comparison with a checkpoint store whose latest checkpoint is at the evidence record `at`. */
const anchoredAt = (at: Fields): StartupAnchor =>
  new StartupAnchor({ store: {} as CheckpointStore, deployment: 'up-test', declared: true }, {
    v: 0, deployment: 'up-test', seq: at['seq'], head: at['hash'], evidenceSeq: at['evidenceSeq'], evidenceHead: at['hash'], policyHash: POLICY_HASH, setting: SETTING, ts: T0, prev: null,
  } as Checkpoint);

async function copyOf(h: JournalHome, extra: Partial<FileStoreOptions> = {}): Promise<FileStateStore> {
  const store = createFileStateStore({
    durableWaitTimeoutMs: 30_000,
    dir: h.dir, fileOps: ops, locks: memoryLocks(), clock: createGateClock({ wall: () => h.clock.t }), setting: SETTING, policyHash: POLICY_HASH, idleFlushMs: 1,
    identity: { generation: 1, fingerprint: digestTag('sha384', 'f1'), manifest: null, mode: 'enforce' }, log: (line) => h.logs.push(line), ...extra,
  });
  await store.open();
  return store;
}

/** A later version's copy on the same journal: appends `records` as writer 9 and gives the evidence text on disk. */
async function laterCopyWrites(path: string, records: Parameters<JournalBuilder['later']>[0]): Promise<BuiltBatch> {
  const { chain } = await recover(path, ops);
  const b = new JournalBuilder({ writer: 9, time: chain.lastTime! });
  b.chain = chain;
  const batch = b.later(records);
  appendFileSync(path, batch.bytes);
  return batch;
}

/** Every evidence record of a journal file, as the text on disk. */
function evidenceTexts(path: string): string[] {
  const bytes = readFileSync(path);
  const texts: string[] = [];
  for (let at = 0; at < bytes.length; ) {
    const header = decodeHeader(bytes.subarray(at));
    if (!header.ok) throw new Error(header.problem);
    const payload = decodePayload(header.header, bytes.subarray(at + HEADER_BYTES, at + HEADER_BYTES + header.header.payloadBytes));
    if (!payload.ok) throw new Error(payload.problem);
    for (const frame of payload.frames) {
      const found = /^\{"kind":"evidence","record":(.*),"v":0\}$/s.exec(Buffer.from(frame).toString('utf8'));
      if (found !== null) texts.push(found[1]!);
    }
    at += HEADER_BYTES + header.header.payloadBytes;
  }
  return texts;
}

/** Every line of a file sink's evidence files. */
const linesIn = (dir: string): string[] =>
  readdirSync(dir).filter((name) => name.startsWith('evidence-')).sort().flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter((line) => line !== ''));

/** The gate's drain over `store`, into the file sink at `dir`, until the sink has everything and the position saying so is on disk. */
async function drainTo(store: FileStateStore, dir: string): Promise<void> {
  const sink = fileEvidenceSink({ dir });
  const buffer = new EvidenceBuffer({ limitBytes: 1e9, log: () => undefined });
  const drain = createEvidenceDrain({ store, sink, buffer, sinkTimeoutMs: 30_000, gateNow: () => T0, delayMs: 1, pollMs: 20, sendIntervalMs: 0 });
  const position = readPosition(await store.get('mcpack/sink'));
  await buffer.start({ freeBytes: async () => 1e12, ackedEvidenceSeq: position.evidenceSeq });
  await drain.start(position);
  await vi.waitFor(() => expect(drain.status().position.evidenceSeq).toBe(buffer.headEvidenceSeq), { timeout: 60_000 });
  await drain.stop();
  // The position is committed `durable: false`: a compaction before its flush doesn't see it.
  await store.flush();
  await sink.close();
}

async function cli(...argv: string[]): Promise<{ readonly code: number; readonly out: string }> {
  let out = '';
  const to = { write: (text: string) => (out += text) };
  const code = await runMcpackCli(argv, { stdout: to, stderr: to });
  return { code, out };
}

describe('UP-1: through every reader, byte for byte', () => {
  it('another copy, recovery, compaction, the kept file, the drain, a sink and verify', async () => {
    const h = await home();
    const [a, b] = [await copyOf(h), await copyOf(h)];
    const own = buildClockEvidence({ clock: { event: 'raised', wall: T0, highWater: T0 + 6_000, stepMs: 6_000 }, policyHash: POLICY_HASH });
    expect(await a.commit({ put: { [evidenceKey(own)]: own } })).toEqual({ ok: true });
    // The system clock steps back a minute: the gate's time holds at its mark, which only a real clock reset lowers.
    const mark = h.clock.t + 60_000;
    h.clock.t = mark;
    expect(await a.commit({ put: { 'usage/mark': 1 } })).toEqual({ ok: true });
    h.clock.t = mark - 60_000;
    const written = await laterCopyWrites(pathOf(h), [stateRecord('usage/later', { used: 3 }) as never, later('response', OWN, 'x_first')]);
    const text = canonicalise(evidenceIn([written])[0], { undefinedMembers: 'omit' });

    // Another copy: a fresh catch-up, and one under the write lock before a batch of its own.
    await a.catchUp();
    expect((await a.get('usage/later'))?.value).toEqual({ used: 3 });
    expect(await b.commit({ put: { 'usage/b': { used: 1 } } })).toEqual({ ok: true });
    await a.catchUp();
    for (const copy of [a, b]) {
      expect(copy.clock.now()).toBe(mark);
      const found = (await copy.readAfter(written.firstSeq, { limit: 1 }))[0] as { readonly record: unknown };
      expect(canonicalise(found.record, { undefinedMembers: 'omit' })).toBe(text);
    }
    expect(await cli('journal', 'verify', h.dir)).toMatchObject({ code: 0 });

    // Compaction before the sink has it: it goes with the kept file, and the evidence chain goes on after it.
    const before = evidenceTexts(pathOf(h));
    expect(before).toContain(text);
    expect(await a.compact(COMPACT)).toMatchObject({ done: true });
    const kept = join(h.dir, KEPT_FILE);
    expect(existsSync(kept)).toBe(true);
    expect(evidenceTexts(kept)).toEqual(before);
    await b.catchUp();
    await laterCopyWrites(pathOf(h), [later('conformance_probe', OWN, 'x_second')]);
    await b.catchUp();
    expect(await a.commit({ put: { 'usage/a': { used: 1 } } })).toEqual({ ok: true });

    // The drain and a sink: what is on disk in both files, line for line.
    const dir = join(h.root, 'evidence');
    await drainTo(a, dir);
    expect(linesIn(dir)).toEqual([...before, ...evidenceTexts(pathOf(h))]);
    const records = await readFileSinkRecords(dir);
    expect(verified(records)).toMatchObject({ ok: true, records: before.length + 2 });
    expect((records as readonly EvidenceWireRecord[]).filter((r) => !isKnownEvidenceRecord(r)).map((r) => r.phase)).toEqual(['response', 'conformance_probe']);

    // A restart: recovery, and the state of the later copy's batch.
    for (const copy of [a, b]) await copy.close();
    const again = await copyOf(h);
    expect((await again.get('usage/later'))?.value).toEqual({ used: 3 });
    expect((await again.get('usage/a'))?.value).toEqual({ used: 1 });
    expect(again.clock.now()).toBe(mark);
    await again.close();
    expect(await cli('journal', 'verify', h.dir)).toMatchObject({ code: 0 });
    expect(h.logs.filter((line) => /damage|stopped/.test(line))).toEqual([]);
  });

  it('a changed one is refused at startup, by verify and by a running copy; a truncation lists it as no call, hold or approval', async () => {
    const h = await home();
    const store = await copyOf(h);
    const whole = readFileSync(pathOf(h));
    const batch = await laterCopyWrites(pathOf(h), [later('response', { ...OWN, holdId: 'hold_1' })]);
    const { list } = await discardListAfter(pathOf(h), batch.firstSeq - 1, ops);
    expect(list.batches).toMatchObject([{ firstSeq: batch.firstSeq, calls: [], holds: [], approvals: [], quotaChanges: [] }]);
    // One letter, under a valid checksum.
    const changed = Buffer.from(Buffer.from(encodeRecord(batch.records[0]!)).toString('utf8').replace('person-b', 'person-c'), 'utf8');
    writeFileSync(pathOf(h), Buffer.concat([whole, reframe(batch, [changed])]), { mode: 0o600 });
    await store.catchUp().catch(() => undefined);
    await expect(store.commit({ put: { k: 1 } })).rejects.toThrow('JOURNAL_DAMAGED');
    await store.close().catch(() => undefined);
    await expect(copyOf(h)).rejects.toBeInstanceOf(JournalDamagedError);
    expect((await inspectJournal(pathOf(h), ops)).damage).toMatchObject({ kind: 'hash', afterSeq: batch.firstSeq - 1 });
    expect(await cli('journal', 'verify', h.dir)).toMatchObject({ code: 3 });
  });

  it('against a checkpoint older than the snapshot: the kept file verifies with one in it, and its nextHash is no setting', async () => {
    const h = await home();
    const store = await copyOf(h);
    const batch = await laterCopyWrites(pathOf(h), [later()]);
    expect(await store.commit({ put: { k: 1 } })).toEqual({ ok: true });
    expect(await store.compact(COMPACT)).toMatchObject({ done: true });
    await store.close();
    const again = await copyOf(h, { startupCheck: anchoredAt(evidenceIn([batch])[0]!) });
    await again.close();
  });

  it.each([
    ['alarm_gap', false, true], ['alarm_gap', true, true], ['alarm_gap_two', false, false], ['alarm_gap_two', true, false],
  ] as const)('a missing kept file: %s names the stretch (compacted again: %s), startup goes on: %s', async (phase, twice, opens) => {
    const h = await home();
    const store = await copyOf(h);
    const first = anchoredAt(JSON.parse(evidenceTexts(pathOf(h))[0]!) as Fields);
    expect(await store.commit({ put: { k: 1 } })).toEqual({ ok: true });
    await drainTo(store, join(h.root, 'evidence')); // all of it sent, so compaction keeps no file
    expect(await store.compact(COMPACT)).toMatchObject({ done: true });
    expect(existsSync(join(h.dir, KEPT_FILE))).toBe(false);
    const { restatementSeq } = readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!;
    await laterCopyWrites(pathOf(h), [later(phase, { unverifiable: { fromSeq: 2, throughSeq: restatementSeq - 1 } })]);
    expect(await store.commit({ put: { k: 2 } })).toEqual({ ok: true });
    if (twice) expect(await store.compact(COMPACT)).toMatchObject({ done: true });
    expect(existsSync(join(h.dir, KEPT_FILE))).toBe(twice);
    await store.close();
    const again = copyOf(h, { startupCheck: first });
    if (opens) await (await again).close();
    else await expect(again).rejects.toThrow(`no alarm_gap record ${twice ? 'in it ' : ''}names seq 2\u2013${restatementSeq - 1}`);
  });

  it('no writer of this version writes one: a commit, an offline batch; the file is left as it was', async () => {
    const h = await home();
    const store = await copyOf(h);
    const record = body('response', {}, 'x_1');
    // Before anything is queued, so no other copy's or caller's batch waits behind it.
    expect(await store.commitQueued({ put: { 'usage/x': 1, 'evidence/x_1/response': record } }).queued).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(await store.get('usage/x')).toBeUndefined();
    await store.close();
    const before = readFileSync(pathOf(h));
    const { chain } = await recover(pathOf(h), ops);
    const fd = await ops.open(pathOf(h), 'r+');
    await expect(appendOfflineBatch(ops, pathOf(h), fd, chain, [later('response', {})], before.length, chain.lastTime!)).rejects.toThrow('its evidence record has an unknown phase');
    await ops.close(fd);
    expect(readFileSync(pathOf(h))).toEqual(before);
  });

  it('a served gate starts on it, sends it, anchors a checkpoint at it, and starts again', async () => {
    const h = await home();
    const tools = [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} }, handler: () => 'pong' }] as unknown as BuildToolDefinition[];
    const file = join(h.root, 'manifest.json');
    const rulebook = { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'approver', planCaps: {} };
    writeFileSync(file, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'up-test', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook, tools: tools.map((t) => manifestToolEntry(t, 'local')) }), { mode: 0o600 });
    const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
    const keys = { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
    const dir = join(h.root, 'served');
    /** One start of the gate, `calls` pings, and a clean stop, which sends the evidence and anchors a checkpoint. */
    const serve = async (calls: number): Promise<void> => {
      const s = await startAssembled(
        assembleEnforcing(
          { roles: { agent: { tools: '*' }, approver: { tools: '*' } }, defaultRole: 'agent', keys, manifest: { file, hash: loadManifest(file).hash }, journal: { dir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 } },
          { ...createBuildBackend(tools), serverInfo: { name: 'up', version: '1.0.0' }, journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const } },
        ),
      );
      for (let i = 0; i < calls; i += 1) expect(JSON.stringify(await s.gate.callTool(s.stdioPrincipal, 'ping', {}, new AbortController().signal))).toContain('pong');
      await s.handle.destroy({ timeoutMs: 60_000 });
    };
    await serve(1);
    const batch = await laterCopyWrites(join(dir, JOURNAL_FILE), [later()]);
    const at = evidenceIn([batch])[0] as unknown as EvidenceRecord;
    // Nothing comes after it in this start, so the checkpoint is at the later version's record.
    await serve(0);
    const checkpoints = join(dir, 'evidence', 'checkpoints.jsonl');
    expect(JSON.parse(readFileSync(checkpoints, 'utf8').trimEnd().split('\n').at(-1)!)).toMatchObject({ evidenceSeq: at.evidenceSeq, evidenceHead: at.hash, seq: at.seq, head: at.hash });
    await serve(1);
    expect(await cli('journal', 'verify', dir, '--checkpoints', checkpoints)).toMatchObject({ code: 0 });
    expect(linesIn(join(dir, 'evidence'))).toEqual(evidenceTexts(join(dir, JOURNAL_FILE)));
  });
});

describe('UP-1: `journal verify` says that it met evidence it couldn\'t judge (QA 61, F1)', () => {
  const LINE = 'evidence of phases this version doesn\'t know: ';
  const CHECKED = '; only their common fields, hashes and links were checked';
  const stored = (bytes: Uint8Array): { readonly dir: Promise<string> } => ({
    dir: home().then((h) => {
      writeFileSync(pathOf(h), bytes, { mode: 0o600 });
      return h.dir;
    }),
  });
  const journalOf = (b: JournalBuilder): Buffer => Buffer.concat(b.batches.map((x) => x.bytes));
  const verify = async (b: JournalBuilder) => {
    const dir = await stored(journalOf(b)).dir;
    const [text, json] = [await cli('journal', 'verify', dir), await cli('journal', 'verify', dir, '--json')];
    return { dir, code: text.code, lines: text.out.split('\n'), json: JSON.parse(json.out) as Record<string, unknown> };
  };
  const call = (decisionId: string, fields: Fields): Later => ({ kind: 'evidence', record: { ...((callRecord(SETTING, decisionId) as Later).record as unknown as Fields), ...fields } as unknown as EvidenceBody });
  const empty = (): Fields => ({});

  // QA's four forged journals: every link and hash right, no key needed.
  it.each<[string, readonly Later[], number, string]>([
    ['every `denied` made `denied_`', [call('dec_1', { phase: 'denied_' }), call('dec_2', { phase: 'denied_' })], 2, 'denied_'],
    ['`approval` made `approvals`, its approver gone', [later('approvals', { rulesFired: [] })], 1, 'approvals'],
    ['principals under a retired key, `authorized` made `authorised`', [call('dec_1', { phase: 'authorised', principalKey: keyedTag('sha384', 'p0') })], 1, 'authorised'],
    ['every record but the first emptied and made `a`', [later('a', empty(), 'x_1'), later('a', empty(), 'x_2'), later('a', empty(), 'x_3')], 3, 'a'],
  ])('%s', async (_name, records, count, phase) => {
    const b = started();
    b.later(records);
    const seen = await verify(b);
    expect(seen.code).toBe(0);
    expect(seen.lines).toContain(`${LINE}${count} ${count === 1 ? 'record' : 'records'} (${phase})${CHECKED}`);
    expect(seen.json['unknownPhases']).toEqual({ records: count, phases: [phase] });
  });

  it('nothing without such records: the key is there, the text has no line', async () => {
    const b = started();
    b.add([callRecord(SETTING, 'dec_1')]);
    const seen = await verify(b);
    expect(seen.lines.filter((line) => line.includes('phases'))).toEqual([]);
    expect(seen.json['unknownPhases']).toEqual({ records: 0, phases: [] });
  });

  it('the line stays short: at most 8 names, sorted, then how many more', async () => {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const name = (i: number): string => `${'z'.repeat(29)}${letters[Math.floor(i / 676)]}${letters[Math.floor(i / 26) % 26]}${letters[i % 26]}`;
    const b = started();
    for (let i = 2_999; i >= 0; i -= 500) b.later(Array.from({ length: 500 }, (_, j) => later(name(i - j), empty(), `x_${i - j}`)));
    const seen = await verify(b);
    const first = Array.from({ length: 8 }, (_, i) => name(i));
    const line = `${LINE}3,000 records (${first.join(', ')} and 2,992 more)${CHECKED}`;
    expect(seen.lines).toContain(line);
    expect(seen.json['unknownPhases']).toEqual({ records: 3_000, phases: first });
    expect(Math.max(...seen.lines.map((l) => l.length))).toBeLessThan(500);
    const nine = started();
    nine.later(Array.from({ length: 9 }, (_, i) => later(name(i), empty(), `x_${i}`)));
    expect((await verify(nine)).lines).toContain(`${LINE}9 records (${first.join(', ')} and 1 more)${CHECKED}`);
  });

  it('a discarded batch says so too, above the command that cuts it; the list and its digest are as they were', async () => {
    const b = started();
    b.add([stateRecord('usage/a', { used: 1 })]);
    b.later([later('response', empty(), 'x_1'), later('response', empty(), 'x_2')]);
    b.later([call('dec_1', {}), later('other_phase', empty(), 'x_3')]);
    const [first, damaged, ...rest] = b.batches.map((x) => Buffer.from(x.bytes)) as [Buffer, Buffer, ...Buffer[]];
    damaged[60]! ^= 1;
    const dir = await stored(Buffer.concat([first, damaged, ...rest])).dir;
    const text = (await cli('journal', 'verify', dir)).out;
    expect(text).toContain(
      `  1 call, 0 holds, 0 approvals, 0 quota changes.\n  ${LINE}3 records (other_phase, response).\n`,
    );
    expect(text).toContain(`:\n    ${LINE}2 records (response)\n`);
    expect(text).toContain(`:\n    calls: dec_1\n    ${LINE}1 record (other_phase)\n`);
    expect(text).not.toContain('no calls, holds, approvals or quota changes');
    // The digest, as 0592ae3 printed it for these bytes.
    expect(/Discard-list digest: (\S+)/.exec(text)![1]).toBe('sha384:a461fd3fff16922ff37cef164f3e432d1478489aaddf4ed1cb400dcea4c9e48ed03d69fb535650c5ffa9b4b6a687127c');
    const cut = await cli('journal', 'accept-truncation', dir, '--after-seq', '1', '--discard-digest', 'sha384:a461fd3fff16922ff37cef164f3e432d1478489aaddf4ed1cb400dcea4c9e48ed03d69fb535650c5ffa9b4b6a687127c', '--yes');
    expect(cut.code).toBe(0);
    expect(cut.out).toContain(`quota changes.\n  ${LINE}3 records (other_phase, response).\n`);
  });

  it('a journal without such records prints and returns what it did before, byte for byte, the discard digest included', async () => {
    const whole = smallJournal(4);
    const [first, damaged, ...rest] = whole.batches.map((x) => Buffer.from(x.bytes)) as [Buffer, Buffer, ...Buffer[]];
    damaged[60]! ^= 1;
    const dir = await stored(Buffer.concat([first, damaged, ...rest])).dir;
    const plain = (s: string): string => s.replaceAll(dir, '<dir>');
    const text = (await cli('journal', 'verify', dir)).out;
    expect(plain(text)).toMatchInlineSnapshot(`
      "journal: 2 records in 1 batch, seq 1–2, evidence 1; setting sha384 c1/p1 since seq 1
      writer: writer 1, generation 7, mode enforce, report not recorded
      damage: journal, byte offset 1341: batch seq 3–6 from writer 1 fails its checksum, and valid batches follow it.
      Accepting a truncation discards 3 acknowledged batches, seq 7–18 (writer 1):
        3 calls, 3 holds, 0 approvals, 3 quota changes.
        seq 7–10, writer 1, byte offset 4187, 2025-12-09T08:46:42.000Z:
          calls: dec_2
          holds: hold_2
          quota changes: usage/hmac-sha384:c1:020202020202020202020202020202020202020202020202020202020202020202020202020202020202020202020202
        seq 11–14, writer 1, byte offset 7035, 2025-12-09T08:46:43.000Z:
          calls: dec_3
          holds: hold_3
          quota changes: usage/hmac-sha384:c1:030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303
        seq 15–18, writer 1, byte offset 9887, 2025-12-09T08:46:44.000Z:
          calls: dec_4
          holds: hold_4
          quota changes: usage/hmac-sha384:c1:040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404
        Discard-list digest: sha384:ac451c2f44d510029fcde3257d571d8d3c66410e4f55768342017ccf19465c3a2a4d3fa50e0218e4d242526b654e28d1
      Option 1, restore from a backup, then start again:
        mcpack journal restore <dir> --from BACKUP_DIR
      Option 2, accept exactly the listed truncation, then start again:
        mcpack journal accept-truncation <dir> --after-seq 2 --discard-digest sha384:ac451c2f44d510029fcde3257d571d8d3c66410e4f55768342017ccf19465c3a2a4d3fa50e0218e4d242526b654e28d1
      "
    `);
    const { unknownPhases: _added, ...json } = JSON.parse((await cli('journal', 'verify', dir, '--json')).out) as Record<string, unknown>;
    expect(JSON.stringify(json)).toMatchInlineSnapshot(`"{"records":2,"batches":1,"seq":{"first":1,"last":2},"evidenceSeq":{"first":1,"last":1},"settings":[{"fromSeq":1,"alg":"sha384","contentKeyId":"c1","principalKeyId":"p1","reason":"first"}],"tail":null,"damage":{"offset":1341,"kind":"payload_checksum","batch":{"firstSeq":3,"lastSeq":6,"writer":1},"afterSeq":2,"description":"batch seq 3–6 from writer 1 fails its checksum, and valid batches follow it","discardDigest":"sha384:ac451c2f44d510029fcde3257d571d8d3c66410e4f55768342017ccf19465c3a2a4d3fa50e0218e4d242526b654e28d1","discard":{"v":1,"journal":"journal","afterSeq":2,"truncateAt":1341,"fileBytes":12739,"batches":[{"offset":4187,"bytes":2848,"firstSeq":7,"lastSeq":10,"writer":1,"time":1765270002000,"payloadCrc":3601949054,"calls":["dec_2"],"holds":["hold_2"],"approvals":[],"quotaChanges":["usage/hmac-sha384:c1:020202020202020202020202020202020202020202020202020202020202020202020202020202020202020202020202"]},{"offset":7035,"bytes":2852,"firstSeq":11,"lastSeq":14,"writer":1,"time":1765270003000,"payloadCrc":3841955736,"calls":["dec_3"],"holds":["hold_3"],"approvals":[],"quotaChanges":["usage/hmac-sha384:c1:030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303"]},{"offset":9887,"bytes":2852,"firstSeq":15,"lastSeq":18,"writer":1,"time":1765270004000,"payloadCrc":4217936679,"calls":["dec_4"],"holds":["hold_4"],"approvals":[],"quotaChanges":["usage/hmac-sha384:c1:040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404"]}]}},"writers":[{"seq":2,"writer":1,"generation":7,"mode":"enforce","enforcement":null}]}"`);
    const digest = /Discard-list digest: (\S+)/.exec(text)![1]!;
    const cut = await cli('journal', 'accept-truncation', dir, '--after-seq', String((json['damage'] as { afterSeq: number }).afterSeq), '--discard-digest', digest, '--yes');
    expect(cut.code).toBe(0);
    expect(plain(cut.out).replace(/accepted-(\d+)-\d+/g, 'accepted-$1-<ms>')).toMatchInlineSnapshot(`
      "Accepting a truncation discards 3 acknowledged batches, seq 7–18 (writer 1):
        3 calls, 3 holds, 0 approvals, 3 quota changes.
        11,398 bytes after seq 2, from byte offset 1341. IDs: mcpack journal verify <dir>
      The bytes are kept in quarantine/accepted-2-<ms>.bin, and a gap record at seq 3 names seq 3–18.
      Accepted: the journal ends at seq 3 (the gap record, under the offline tools' writer 0); the discarded bytes are in quarantine/accepted-2-<ms>.bin. Start the gate again.
      "
    `);
  });

  it('the documented line is what the command prints', async () => {
    const example = `${LINE}4 records (response)${CHECKED}`;
    expect(readFileSync(join(__dirname, '..', 'docs', 'journal.md'), 'utf8')).toContain(`\`${example}\``);
    const b = started();
    b.later([1, 2, 3, 4].map((i) => later('response', empty(), `x_${i}`)));
    expect((await verify(b)).lines).toContain(example);
  });
});
