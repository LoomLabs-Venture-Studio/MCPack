/**
 * The conformance suite's evidence-sink side (20-09a; contracts draft §2.2,
 * §3.2–§3.6, open item 2).
 *
 * - The record generator (§3.2 `sampleEvidenceRecords`, §3.3; D-20-06): real
 *   records, chained on both chains by core's chain, that pass
 *   `verifyEvidenceChain`.
 * - The journal stand-in: core's drain and buffer run over it (B1).
 * - `checkEvidenceSink` (§3.4's I1–I6, O1–O4, S1–S3, B1–B2): a correct sink
 *   and the reference file sink pass; each broken sink fails exactly its
 *   checks; no message quotes a record or an adapter's error.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as conformance from '../src/conformance/index.js';
import { checkEvidenceSink, formatReport, sampleEvidenceRecords } from '../src/conformance/index.js';
import type { CheckResult, ConformanceReport, EvidenceSinkCheckOptions, SinkOpener, SinkPlace } from '../src/conformance/index.js';
import { chainSample, PROBE_FIELD, SETTING } from '../src/conformance/records.js';
import { journalStandIn, startStandInDrain } from '../src/conformance/stand-in.js';
import type { EvidenceSink } from '../src/evidence/sink.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { JournalRecord } from '../src/journal/format.js';
import { evidenceKey, UNCHAINED } from '../src/state/records.js';
import type { EvidenceRecord, HashSetting } from '../src/state/store.js';
import {
  abortIgnoringSinks,
  ackBeforeHoldSinks,
  asciiSinks,
  bmpOnlySinks,
  byTsSinks,
  cachingSinks,
  cappedSinks,
  downAckingSinks,
  droppingSinks,
  phaseSkippingSinks,
  firstPhaseRoutingSinks,
  unknownNotLastDroppingSinks,
  loneUnknownDroppingSinks,
  emptyAnswerOnAbortSinks,
  fieldCuttingSinks,
  fileSinks,
  gapSinks,
  hangingSinks,
  memorySinks,
  overlapChangingSinks,
  probeReorderingSinks,
  racingSinks,
  reorderingEmptyAnswerSinks,
  reorderingSinks,
  replayReorderingSinks,
  SENTINEL,
  sentinelAnswerSinks,
  staleAnswerOnAbortSinks,
  slowOnceSinks,
  tearingSinks,
  numberAloneSinks,
  topOnlySinks,
  retryAcceptingSinks,
  positionMovingSinks,
  overwritingSinks,
  storingThenRejectingSinks,
  tooHighSinks,
  waitingSinks,
} from './support/broken-sinks.js';
import type { SinkHarness } from './support/broken-sinks.js';

const SHA512: HashSetting = { alg: 'sha512', contentKeyId: 'c7', principalKeyId: 'p7' };

/** Every value reachable from `value` is frozen. */
function deeplyFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deeplyFrozen);
}

/** Wait (real timers) until `done()` or `ms` passes. */
async function until(done: () => boolean, ms = 30_000): Promise<void> {
  const started = performance.now();
  while (!done()) {
    if (performance.now() - started > ms) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ─── The record generator (§3.2, §3.3; D-20-06) ─────────────────────────────

describe('sampleEvidenceRecords (draft §3.2, §3.3; D-20-06)', () => {
  it('is exported from the package entry', () => {
    expect(conformance.sampleEvidenceRecords).toBe(sampleEvidenceRecords);
  });

  it('gives count valid records chained on both chains, which pass verifyEvidenceChain (sha384 by default)', () => {
    const { records, setting } = sampleEvidenceRecords(40);
    expect(setting).toEqual({ alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' });
    expect(records).toHaveLength(40);
    expect(records.map((r) => r.evidenceSeq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(verifyEvidenceChain(records, { setting })).toMatchObject({ ok: true, records: 40 });
    // The evidence chain starts with the deployment's first checkpoint; the rest are caller records.
    expect(records[0]).toMatchObject({ phase: 'checkpoint', reason: 'first', seq: 1, evidenceSeq: 1, nextHash: setting });
    for (const r of records.slice(1)) expect(['authorized', 'completed', 'denied', 'held']).toContain(r.phase);
    // State records take journal seqs between them: seq and evidenceSeq part ways, and seq only rises.
    expect(records.some((r) => r.seq !== r.evidenceSeq)).toBe(true);
    for (let i = 1; i < records.length; i += 1) expect(records[i]!.seq).toBeGreaterThan(records[i - 1]!.seq);
    // Real hashes: every tag is of the setting's method.
    for (const r of records) expect(r.hash).toMatch(/^sha384:[0-9a-f]{96}$/);
  });

  it('a sha512 setting: every hash and tag in it, and the chain verifies with it', () => {
    const { records, setting } = sampleEvidenceRecords(25, { setting: SHA512 });
    expect(setting).toEqual(SHA512);
    expect(setting).not.toBe(SHA512);
    expect(verifyEvidenceChain(records, { setting })).toMatchObject({ ok: true, records: 25 });
    for (const r of records) expect(r.hash).toMatch(/^sha512:[0-9a-f]{128}$/);
    for (const r of records.slice(1)) expect((r as { principalKey: string }).principalKey).toMatch(/^hmac-sha512:p7:[0-9a-f]{128}$/);
    // Under the wrong setting it doesn't verify.
    expect(verifyEvidenceChain(records, { setting: SETTING }).ok).toBe(false);
  });

  it('the same seed gives the same records; another seed, other records', () => {
    const a = sampleEvidenceRecords(30, { seed: 9 });
    const b = sampleEvidenceRecords(30, { seed: 9 });
    expect(JSON.stringify(b.records)).toBe(JSON.stringify(a.records));
    expect(JSON.stringify(sampleEvidenceRecords(30, { seed: 10 }).records)).not.toBe(JSON.stringify(a.records));
    // The default seed is 1.
    expect(JSON.stringify(sampleEvidenceRecords(30).records)).toBe(JSON.stringify(sampleEvidenceRecords(30, { seed: 1 }).records));
  });

  it('clockStepBackMs: ts goes back by exactly that much at the middle record, and the chain still verifies (O2)', () => {
    const { records, setting } = sampleEvidenceRecords(24, { clockStepBackMs: 3_600_000 });
    expect(verifyEvidenceChain(records, { setting })).toMatchObject({ ok: true, records: 24 });
    const steps = records.slice(1).map((r, i) => r.ts - records[i]!.ts);
    expect(steps.filter((d) => d < 0)).toEqual([-3_600_000]);
    expect(steps.indexOf(-3_600_000)).toBe(11);
    // Without it, ts only rises.
    const plain = sampleEvidenceRecords(24).records;
    for (let i = 1; i < plain.length; i += 1) expect(plain[i]!.ts).toBeGreaterThan(plain[i - 1]!.ts);
    // A count of 1 has no middle step; a count of 2 steps at the second record.
    expect(sampleEvidenceRecords(1, { clockStepBackMs: 5 }).records).toHaveLength(1);
    const two = sampleEvidenceRecords(2, { clockStepBackMs: 5 }).records;
    expect(two[1]!.ts - two[0]!.ts).toBe(-5);
  });

  it('probeField: every caller record carries "conformanceProbe": 1 inside both chains, and the chain verifies (O3)', () => {
    const { records, setting } = sampleEvidenceRecords(20, { probeField: true, setting: SHA512 });
    expect(PROBE_FIELD).toBe('conformanceProbe');
    expect(verifyEvidenceChain(records, { setting })).toMatchObject({ ok: true, records: 20 });
    expect(records[0]).not.toHaveProperty(PROBE_FIELD);
    for (const r of records.slice(1)) expect((r as unknown as Record<string, unknown>)[PROBE_FIELD]).toBe(1);
    // The hash covers it: dropping the field breaks the chain at that record.
    const dropped = records.map((r, i) => {
      if (i !== 5) return r;
      const { [PROBE_FIELD]: _gone, ...rest } = r as unknown as Record<string, unknown>;
      return rest;
    });
    expect(verifyEvidenceChain(dropped, { setting })).toMatchObject({ ok: false, index: 5, problem: 'hash' });
  });

  it('caller records carry non-ASCII and non-BMP rule IDs, roles and tool names, and one near the 16 KiB record limit, whatever the seed', () => {
    /** A record's size as the record limit measures it when the gate commits it: its key, and its JSON with the chain placeholders. */
    const committedBytes = (r: EvidenceRecord): number =>
      Buffer.byteLength(JSON.stringify(evidenceKey(r)), 'utf8') +
      Buffer.byteLength(JSON.stringify({ ...r, seq: 0, prev: UNCHAINED, evidenceSeq: 0, evidencePrev: UNCHAINED, hash: UNCHAINED }), 'utf8') +
      3;
    const BMP = /[\u0080-\ud7ff\ue000-\uffff]/;
    const ASTRAL = /[\u{10000}-\u{10ffff}]/u;
    for (const [seed, setting] of [[1, SETTING], [2, SETTING], [7, SHA512], [42, SETTING]] as const) {
      const { records } = sampleEvidenceRecords(24, { seed, setting });
      expect(verifyEvidenceChain(records, { setting }).ok).toBe(true);
      const callers = records.slice(1) as unknown as { role: string | null; tool: string; rulesFired: string[] }[];
      const texts = {
        role: callers.map((r) => r.role ?? ''),
        tool: callers.map((r) => r.tool),
        rule: callers.flatMap((r) => r.rulesFired),
      };
      for (const [field, values] of Object.entries(texts)) {
        expect([seed, field, values.some((v) => BMP.test(v))]).toEqual([seed, field, true]);
        expect([seed, field, values.some((v) => ASTRAL.test(v))]).toEqual([seed, field, true]);
      }
      // Within core's limits: role 64 bytes, a tool named in clear 128, a rule ID 64; every record within the 16 KiB record limit.
      for (const r of callers) {
        expect(Buffer.byteLength(r.role ?? '', 'utf8')).toBeLessThanOrEqual(PERSISTED_LIMITS.roleBytes);
        expect(Buffer.byteLength(r.tool, 'utf8')).toBeLessThanOrEqual(PERSISTED_LIMITS.toolNameBytes);
        for (const id of r.rulesFired) expect(Buffer.byteLength(id, 'utf8')).toBeLessThanOrEqual(PERSISTED_LIMITS.ruleIdBytes);
      }
      const sizes = records.map(committedBytes);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
      expect(Math.max(...sizes)).toBeGreaterThan(PERSISTED_LIMITS.recordBytes - 1_024);
    }
  });

  it('every record and the result are deep-frozen', () => {
    const sample = sampleEvidenceRecords(10, { probeField: true });
    expect(deeplyFrozen(sample)).toBe(true);
  });

  it('refuses invalid input with MCPack: …', () => {
    for (const count of [0, -1, 1.5, 1_000_001, Number.NaN, '3' as never, undefined as never]) {
      expect(() => sampleEvidenceRecords(count)).toThrow('MCPack: sampleEvidenceRecords needs a count: a whole number from 1 to 1,000,000.');
    }
    expect(() => sampleEvidenceRecords(2, 5 as never)).toThrow("MCPack: sampleEvidenceRecords's options must be an object.");
    expect(() => sampleEvidenceRecords(2, { probe: true } as never)).toThrow('MCPack: sampleEvidenceRecords has no option "probe".');
    expect(() => sampleEvidenceRecords(2, { seed: 1.5 })).toThrow('MCPack: options.seed must be an integer.');
    expect(() => sampleEvidenceRecords(2, { setting: { alg: 'md5', contentKeyId: 'c1', principalKeyId: 'p1' } as never })).toThrow(
      'MCPack: options.setting must be a hash setting { alg, contentKeyId, principalKeyId }: alg sha256, sha384 or sha512, and two key IDs.',
    );
    // Readers accept every method HashAlg names (draft §8.3), so a sha256 setting is valid input.
    const old = sampleEvidenceRecords(3, { setting: { alg: 'sha256', contentKeyId: 'c1', principalKeyId: 'p1' } });
    expect(verifyEvidenceChain(old.records, { setting: old.setting }).ok).toBe(true);
    expect(() => sampleEvidenceRecords(2, { setting: { ...SETTING, extra: 1 } as never })).toThrow('MCPack: options.setting must be a hash setting');
    for (const clockStepBackMs of [-1, 1.5, 86_400_001]) {
      expect(() => sampleEvidenceRecords(2, { clockStepBackMs })).toThrow('MCPack: options.clockStepBackMs must be an integer from 0 to 86400000.');
    }
    expect(() => sampleEvidenceRecords(2, { probeField: 1 as never })).toThrow('MCPack: options.probeField must be true or false.');
    // Undefined values count as not given.
    expect(sampleEvidenceRecords(2, { seed: undefined, setting: undefined }).records).toHaveLength(2);
  });

  it('chainSample by size: records until their JSON reaches minBytes, measured as the drain measures them', () => {
    const sample = chainSample({ minBytes: 64 * 1024, seed: 3, setting: SETTING, clockStepBackMs: 0, probeField: false });
    const sizes = sample.records.map((r) => Buffer.byteLength(JSON.stringify(r), 'utf8'));
    const total = sizes.reduce((a, b) => a + b, 0);
    expect(sample.bytes).toBe(total);
    expect(total).toBeGreaterThanOrEqual(64 * 1024);
    expect(total - sizes[sizes.length - 1]!).toBeLessThan(64 * 1024);
    // The journal holds the evidence records in their envelopes, and the state records between them, in seq order.
    expect(sample.journal.map((r) => (r.kind === 'evidence' ? r.record.seq : r.seq))).toEqual(Array.from({ length: sample.journal.length }, (_, i) => i + 1));
    expect(sample.journal.filter((r) => r.kind === 'evidence').map((r) => (r as Extract<JournalRecord, { kind: 'evidence' }>).record)).toEqual(sample.records);
    expect(sample.journal.some((r) => r.kind === 'state')).toBe(true);
    expect(verifyEvidenceChain(sample.records, { setting: SETTING }).ok).toBe(true);
  });
});

// ─── The journal stand-in (B1) ───────────────────────────────────────────────

/** A sink that holds records in memory, idempotent by evidenceSeq. */
function memorySink(): EvidenceSink & { readonly held: EvidenceRecord[]; readonly batches: number[][] } {
  const held: EvidenceRecord[] = [];
  const batches: number[][] = [];
  return {
    name: 'memory',
    destination: 'test:name-232',
    held,
    batches,
    async write(batch: readonly EvidenceRecord[]) {
      batches.push(batch.map((r) => r.evidenceSeq));
      for (const r of batch) if (r.evidenceSeq > (held[held.length - 1]?.evidenceSeq ?? 0)) held.push(r);
      return { ackedThroughSeq: held[held.length - 1]?.evidenceSeq ?? 0 };
    },
    async close() {},
  };
}

describe('the journal stand-in: core\'s drain and buffer over it', () => {
  it('readAfter reads after a seq, in pages; get and commit are compare-and-set, null deletes', async () => {
    const sample = chainSample({ count: 30, seed: 2, setting: SETTING, clockStepBackMs: 0, probeField: false });
    const store = journalStandIn(sample.journal);
    expect(store.headSeq).toBe(sample.journal.length);
    expect(await store.readAfter(0, { limit: 3 })).toEqual(sample.journal.slice(0, 3));
    expect(await store.readAfter(5)).toEqual(sample.journal.slice(5));
    expect(await store.readAfter(store.headSeq)).toEqual([]);
    expect(journalStandIn([]).headSeq).toBe(0);
    expect(await store.get('k')).toBeUndefined();
    expect(await store.commit({ expect: { k: 1 }, put: { k: 1 } })).toEqual({ ok: false, conflict: 'version:k' });
    expect(await store.commit({ expect: { k: 0 }, put: { k: 'a' } })).toEqual({ ok: true });
    expect(await store.get('k')).toEqual({ version: 1, value: 'a' });
    expect(await store.commit({ put: { k: null } })).toEqual({ ok: true });
    expect(await store.get('k')).toBeUndefined();
  });

  it('the drain sends every record to the sink in contiguous batches of at most 1 MiB, and the buffer reaches 0 bytes', async () => {
    const sample = chainSample({ minBytes: 3 * 1024 * 1024, seed: 1, setting: SETTING, clockStepBackMs: 0, probeField: false });
    const sink = memorySink();
    const drain = await startStandInDrain(sample.journal, sink, 10_000);
    try {
      expect(drain.buffer.bytes).toBe(sample.bytes);
      await until(() => drain.buffer.ackedEvidenceSeq === sample.records.length);
      expect(drain.buffer.bytes).toBe(0);
      expect(sink.held.map((r) => r.evidenceSeq)).toEqual(sample.records.map((r) => r.evidenceSeq));
      expect(sink.batches.length).toBeGreaterThan(2);
      for (const b of sink.batches) {
        expect(b).toEqual(Array.from({ length: b.length }, (_, i) => b[0]! + i));
        const bytes = b.reduce((sum, seq) => sum + Buffer.byteLength(JSON.stringify(sample.records[seq - 1]), 'utf8'), 0);
        expect(bytes).toBeLessThanOrEqual(1_048_576);
      }
    } finally {
      await drain.stop();
    }
  });
});

// ─── checkEvidenceSink (§3.4) ────────────────────────────────────────────────

/** A suite run takes a few seconds at most; a generous bound (only timeout tests get short ones). */
const SUITE_MS = 60_000;
const ORDER = ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'O1', 'O2', 'O3', 'O4', 'S1', 'S2', 'S3', 'B1', 'B2'];

const failing = (report: ConformanceReport): string[] => report.results.filter((r) => r.status === 'fail').map((r) => r.id);
const result = (report: ConformanceReport, id: string): CheckResult => report.results.find((r) => r.id === id)!;

/** Every hook of a harness, as options (with fault). */
const hooks = (h: SinkHarness, extra: Partial<EvidenceSinkCheckOptions> = {}): EvidenceSinkCheckOptions => ({ readBack: h.readBack, fault: h.fault, ...extra });

/** Every text in a report but its subject. */
const texts = (report: ConformanceReport): string[] => [
  ...report.results.flatMap((r) => (r.message === undefined ? [] : [r.message])),
  ...report.notChecked.map((n) => n.reason),
];

describe('checkEvidenceSink: options (draft §3.3)', () => {
  it('is exported from the package entry', () => {
    expect(conformance.checkEvidenceSink).toBe(checkEvidenceSink);
  });

  it('refuses invalid options with MCPack: …, before opening anything', async () => {
    const h = memorySinks();
    await expect(checkEvidenceSink(5 as never, { readBack: h.readBack })).rejects.toThrow('MCPack: checkEvidenceSink needs an opener: a function from { storage } to an EvidenceSink.');
    await expect(checkEvidenceSink(h.open, undefined as never)).rejects.toThrow('MCPack: checkEvidenceSink needs options.readBack: a function from { storage } to what that storage holds.');
    await expect(checkEvidenceSink(h.open, {} as never)).rejects.toThrow('MCPack: checkEvidenceSink needs options.readBack');
    await expect(checkEvidenceSink(h.open, { readBack: 'no' } as never)).rejects.toThrow('MCPack: checkEvidenceSink needs options.readBack');
    await expect(checkEvidenceSink(h.open, 7 as never)).rejects.toThrow("MCPack: checkEvidenceSink's options must be an object.");
    await expect(checkEvidenceSink(h.open, { readBack: h.readBack, faults: h.fault } as never)).rejects.toThrow('MCPack: checkEvidenceSink has no option "faults".');
    await expect(checkEvidenceSink(h.open, { readBack: h.readBack, fault: {} as never })).rejects.toThrow(
      'MCPack: options.fault must be a function from { storage } to { down, up }.',
    );
    for (const backlogBytes of [2_097_151, 536_870_913, 3.5]) {
      await expect(checkEvidenceSink(h.open, { readBack: h.readBack, backlogBytes })).rejects.toThrow(
        'MCPack: options.backlogBytes must be an integer from 2097152 to 536870912.',
      );
    }
    for (const sinkTimeoutMs of [99, 600_001, 1.5]) {
      await expect(checkEvidenceSink(h.open, { readBack: h.readBack, sinkTimeoutMs })).rejects.toThrow(
        'MCPack: options.sinkTimeoutMs must be an integer from 100 to 600000.',
      );
    }
    await expect(checkEvidenceSink(h.open, { readBack: h.readBack, seed: 0.5 })).rejects.toThrow('MCPack: options.seed must be an integer.');
    await expect(checkEvidenceSink(h.open, { readBack: h.readBack, label: 3 as never })).rejects.toThrow('MCPack: options.label must be a string.');
    expect(h.counts.opened).toBe(0);
  });
});

describe('checkEvidenceSink: sinks that keep the contract', () => {
  it('a correct sink: ok, nothing unchecked, every check passes; each check on fresh storage; every sink closed', async () => {
    const h = memorySinks();
    const report = await checkEvidenceSink(h.open, hooks(h));
    expect(report).toMatchObject({ suiteVersion: 2, contracts: 'adr004-v1', kind: 'evidence_sink', subject: 'memory', ok: true, notChecked: [] });
    expect(report.results.map((r) => r.id)).toEqual(ORDER);
    expect(report.results.every((r) => r.status === 'pass' && r.level === 'required')).toBe(true);
    expect(report.results.map((r) => r.property)).toEqual([
      ...Array(6).fill('idempotent_ack'), ...Array(4).fill('record_ordering'), ...Array(3).fill('fail_closed'), 'buffer_draining', 'buffer_draining',
    ]);
    // Storage names the suite picks: [a-z0-9-]{1,32}, one per check (I4 and I6 open more than one instance over theirs).
    const names = [...h.storages.keys()];
    expect(names).toHaveLength(14);
    for (const name of names) expect(name).toMatch(/^[a-z0-9-]{1,32}$/);
    expect(h.counts.opened).toBe(18);
    expect(h.counts.closed).toBe(18);
    // B2's advisory figures, from B1's measured rate.
    expect(result(report, 'B2').measurements).toEqual({ recordsPerSecond: expect.any(Number), drain256MiBSeconds: expect.any(Number) });
    expect(result(report, 'B2').measurements!.recordsPerSecond).toBeGreaterThan(0);
    expect(Object.isFrozen(report) && Object.isFrozen(report.results)).toBe(true);
    // B1 failed its first two writes, then drained once the storage was up.
    const b1 = [...h.storages.entries()].find(([name]) => name.startsWith('b1-'))![1];
    expect(b1.refusedWhileDown).toBe(2);
  }, SUITE_MS);

  it('without fault: S3 is not checked and ok is false; everything else passes, B1 without failures (open item 2)', async () => {
    const h = memorySinks();
    const report = await checkEvidenceSink(h.open, { readBack: h.readBack, label: 'mine' });
    expect(report).toMatchObject({ subject: 'mine', ok: false, notChecked: [{ id: 'S3', reason: 'not run: options.fault was not given (a hook that takes the storage down and up)' }] });
    expect(result(report, 'S3')).toMatchObject({ status: 'skip', message: 'not run: options.fault was not given (a hook that takes the storage down and up)' });
    expect(failing(report)).toEqual([]);
    expect(report.results.filter((r) => r.id !== 'S3').every((r) => r.status === 'pass')).toBe(true);
    expect([...h.storages.values()].every((s) => s.refusedWhileDown === 0)).toBe(true);
  }, SUITE_MS);

  it('a sink that ignores an already-aborted signal but answers no more than it held: S1 passes, ok (#6)', async () => {
    const h = staleAnswerOnAbortSinks();
    const report = await checkEvidenceSink(h.open, hooks(h));
    expect(report).toMatchObject({ ok: true, notChecked: [] });
  }, SUITE_MS);

  it('a sink that waits on a down storage until the signal aborts (as core aborts past sinkTimeoutMs): ok', async () => {
    const h = waitingSinks();
    const report = await checkEvidenceSink(h.open, hooks(h, { sinkTimeoutMs: 500 }));
    expect(report).toMatchObject({ ok: true, notChecked: [] });
    // S3's write while down, and B1's first two, each waited until the signal aborted.
    expect([...h.storages.entries()].find(([name]) => name.startsWith('b1-'))![1].refusedWhileDown).toBe(2);
    expect([...h.storages.entries()].find(([name]) => name.startsWith('s3-'))![1].refusedWhileDown).toBe(1);
  }, SUITE_MS);

  it('the same seed gives the same records; a backlog larger than the default makes more batches', async () => {
    const h = memorySinks();
    const report = await checkEvidenceSink(h.open, hooks(h, { seed: 42, backlogBytes: 5 * 1024 * 1024 }));
    expect(report.ok).toBe(true);
    const b1 = [...h.storages.entries()].find(([name]) => name.startsWith('b1-'))![1];
    const bytes = b1.records.reduce<number>((sum, r) => sum + Buffer.byteLength(JSON.stringify(r), 'utf8'), 0);
    expect(bytes).toBeGreaterThanOrEqual(5 * 1024 * 1024);
  }, SUITE_MS);
});

describe('checkEvidenceSink: the reference file sink (draft §3.5; ROADMAP SC1)', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'mcpack-conformance-sink-'));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('with a fault hook through its I/O seam: ok, nothing unchecked', async () => {
    const h = fileSinks(join(root, 'with-fault'));
    const report = await checkEvidenceSink(h.open, { readBack: h.readBack, fault: h.fault });
    expect(formatReport(report).split('\n')[0]).toBe('file: ok (evidence_sink; conformance suite 2, adr004-v1)');
    expect(report).toMatchObject({ subject: 'file', ok: true, notChecked: [] });
    expect(failing(report)).toEqual([]);
    expect(h.refused.count).toBeGreaterThan(0);
  }, SUITE_MS);

  it('without it: ok is false, S3 alone is not checked, and every other check passes', async () => {
    const h = fileSinks(join(root, 'without-fault'));
    const report = await checkEvidenceSink(h.open, { readBack: h.readBack });
    expect(report).toMatchObject({ ok: false, notChecked: [{ id: 'S3' }] });
    expect(failing(report)).toEqual([]);
  }, SUITE_MS);
});

describe('checkEvidenceSink: broken sinks fail exactly their checks (draft §3.4)', () => {
  const cases: [string, () => SinkHarness, string[], Partial<EvidenceSinkCheckOptions>?][] = [
    ['acknowledges five above what it holds', tooHighSinks, ['I1', 'I2', 'I3', 'I4', 'I5', 'I6']],
    // Its pending record is invisible to another open instance, which stores it too (I4), or stores another record under its number (I6).
    ['acknowledges a record before holding it', ackBeforeHoldSinks, ['I4', 'I5', 'I6']],
    // M1: what it holds is read once per instance, so two instances open at once (two copies) store records twice.
    ['reads what it holds once per instance', cachingSinks, ['I4']],
    // 20-RV-8: reads what it holds now, but not atomically with its append: two instances writing at the same moment store records twice.
    ['reads what it holds and appends in two steps (not atomic across instances)', racingSinks, ['I4']],
    // 20-RV-8: O3 reads back in order, unsorted.
    ['reverses a batch whose records carry an unknown field', probeReorderingSinks, ['O3', 'O4']],
    // O2 asserts "and O1 holds", so a sink that reorders fails both; so does every check that reads back what it wrote.
    ['reorders each batch', reorderingSinks, ['I4', 'I6', 'O1', 'O2', 'O3', 'O4', 'S2', 'S3', 'B1']],
    // #6: replays and overlaps, read back in order, unchanged, and through verifyEvidenceChain.
    ['moves a replayed record to the end', replayReorderingSinks, ['I4']],
    ['changes the records of a batch that overlaps what it holds', overlapChangingSinks, ['I4', 'S3']],
    ['answers {} under an already-aborted signal', emptyAnswerOnAbortSinks, ['S1']],
    ['moves a replayed record to the end and answers {} under an aborted signal (the review\'s)', reorderingEmptyAnswerSinks, ['I4', 'S1']],
    // I5: what it acknowledges must be held with every record before it.
    ['holds all of a batch but its second record, and acknowledges the batch', gapSinks, ['I4', 'I5', 'I6', 'O1', 'O2', 'O3', 'O4', 'S2', 'S3', 'B1']],
    // §9.4 rule 3: a record is a replay only if it is the record held under its number.
    ['skips a held number without comparing the record', numberAloneSinks, ['I6']],
    // After an accepted truncation or a restored backup, small batches arrive below the highest number held.
    ['compares records only in a batch that reaches its highest number', topOnlySinks, ['I6']],
    // The drain sends a rejected batch again, and then the journal goes on.
    ['rejects another record once and takes the same batch again', retryAcceptingSinks, ['I6']],
    ['moves its position on a batch it rejected', positionMovingSinks, ['I6']],
    ['replaces what it holds under a number with what it is sent', overwritingSinks, ['I6']],
    ['stores the new records of a batch, then rejects it for another record under a held number', storingThenRejectingSinks, ['I6']],
    ['drops a field it does not know', droppingSinks, ['O3', 'O4']],
    ['skips records of a phase it does not know, and acknowledges them', phaseSkippingSinks, ['O4']],
    ['drops a batch that starts with a phase it does not know', firstPhaseRoutingSinks, ['O4']],
    ['drops a record of a phase it does not know unless it ends its batch', unknownNotLastDroppingSinks, ['O4']],
    ['drops a batch of one record of a phase it does not know', loneUnknownDroppingSinks, ['O4']],
    ['keeps its records in ts order', byTsSinks, ['O2']],
    // A sink that loses text: every check that reads back finds records changed, failing verifyEvidenceChain.
    ['stores text through an ASCII-only encoding', asciiSinks, ['I4', 'I6', 'O1', 'O2', 'O3', 'O4', 'S2', 'S3', 'B1']],
    ['stores no character outside the BMP (utf8mb3)', bmpOnlySinks, ['I4', 'I6', 'O1', 'O2', 'O3', 'O4', 'S2', 'S3', 'B1']],
    ['keeps at most 4,096 characters of a text field', fieldCuttingSinks, ['I4', 'I6', 'O1', 'O2', 'O3', 'O4', 'S2', 'S3', 'B1']],
    ['ignores an already-aborted signal and acknowledges', abortIgnoringSinks, ['S1']],
    ['leaves a torn record after an abort', tearingSinks, ['S2']],
    ['acknowledges while its storage is down', downAckingSinks, ['S3']],
    // A generous bound: B2 must pass, so no write of this quick sink may come near it, even on a loaded machine.
    ['never holds more than 1,000 records, so never reaches the head', () => cappedSinks(1_000), ['B1'], { sinkTimeoutMs: 1_000 }],
  ];
  for (const [what, make, expected, extra] of cases) {
    it(`a sink that ${what}: ${expected.join(', ')}`, async () => {
      const h = make();
      const report = await checkEvidenceSink(h.open, hooks(h, extra));
      expect(report.ok).toBe(false);
      expect(report.notChecked).toEqual([]);
      expect(failing(report)).toEqual(expected);
      expect(h.counts.closed).toBe(h.counts.opened);
    }, SUITE_MS);
  }

  it('a sink whose first write takes longer than sinkTimeoutMs: B2 (it waits its real bound)', async () => {
    // 1,500 ms against a 1,000 ms bound: the planted delay is the only write near it, even on a loaded machine.
    const h = slowOnceSinks(1_500);
    const report = await checkEvidenceSink(h.open, hooks(h, { sinkTimeoutMs: 1_000 }));
    expect(failing(report)).toEqual(['B2']);
    expect(result(report, 'B2').message).toMatch(/^1 of \d+ writes took longer than sinkTimeoutMs \(1,000 ms\); first: write 1\. A slower sink never drains, and D9 would refuse gated calls$/);
    expect(result(report, 'B1').status).toBe('pass');
  }, 30_000);

  it('I6 says what to do', async () => {
    const i6 = async (h: SinkHarness): Promise<string | undefined> => result(await checkEvidenceSink(h.open, hooks(h)), 'I6').message;
    const skips = await i6(numberAloneSinks());
    expect(skips).toMatch(/^12 of 12 writes with another record under a held number resolved \(first: other records, by the instance that wrote\): compare each record's hash/);
    expect(skips).toMatch(/readBack changed \(16 values before, 24 after\): a batch with another record under a held number must store, replace and remove nothing$/);
    expect(await i6(overwritingSinks())).toContain('12 of 12 writes with another record under a held number resolved');
    expect(await i6(topOnlySinks())).toMatch(/^4 of 12 writes with another record under a held number resolved \(first: other records below the highest number held, by the instance that wrote\): /);
    expect(await i6(retryAcceptingSinks())).toMatch(/^6 of 12 writes with another record under a held number resolved \(first: other records, sent again, by the instance that wrote\): /);
    expect(await i6(positionMovingSinks())).toBe('8 of 24 records are missing from readBack; first: evidenceSeq 17');
    expect(await i6(storingThenRejectingSinks())).toBe('readBack changed (16 values before, 24 after): a batch with another record under a held number must store, replace and remove nothing');
  }, SUITE_MS);

  it('I6: a sink that rejects every write after it refused one fails on the true batch', async () => {
    const h = memorySinks();
    const latched = new Set<string>();
    const open: SinkOpener = async (place) => {
      const sink = await h.open(place);
      const write = async (batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }> => {
        if (latched.has(place.storage)) throw new Error(SENTINEL);
        try {
          return await sink.write(batch, signal);
        } catch (error: unknown) {
          if (place.storage.startsWith('i6-')) latched.add(place.storage);
          throw error;
        }
      };
      return { name: 'latching', destination: sink.destination, write, close: () => sink.close() };
    };
    const report = await checkEvidenceSink(open, hooks(h));
    expect(failing(report)).toEqual(['I6']);
    expect(result(report, 'I6').message).toBe('after the rejections, the true batch sent again rejected; after the rejections, the true batch sent to the new instance rejected');
  }, SUITE_MS);

  it('I6: the highest seed still gives another chain', async () => {
    const h = memorySinks();
    const report = await checkEvidenceSink(h.open, hooks(h, { seed: Number.MAX_SAFE_INTEGER }));
    expect(failing(report)).toEqual([]);
  }, SUITE_MS);

  it('messages name the check\'s finding with counts and evidenceSeqs', async () => {
    const tooHigh = await checkEvidenceSink(tooHighSinks().open, hooks(tooHighSinks()));
    expect(result(tooHigh, 'I1').message).toBe('the first write answered 13, not 8; the same batch sent again answered 13, not 8');
    expect(result(tooHigh, 'I3').message).toBe('the first write answered 17, not 12; the stale batch answered 17, not 12');
    const reorders = reorderingSinks();
    const o = await checkEvidenceSink(reorders.open, hooks(reorders));
    expect(result(o, 'O1').message).toBe('readBack is not evidenceSeq 1..24 in order: index 0 holds evidenceSeq 5');
    const dropping = droppingSinks();
    const d = await checkEvidenceSink(dropping.open, hooks(dropping));
    expect(result(d, 'O3').message).toBe('23 of 24 records were read back changed; first: evidenceSeq 2');
    const down = downAckingSinks();
    const s = await checkEvidenceSink(down.open, hooks(down));
    expect(result(s, 'S3').message).toBe('a write resolved while the storage was down: it must reject');
    const ignoring = abortIgnoringSinks();
    const a = await checkEvidenceSink(ignoring.open, hooks(ignoring));
    expect(result(a, 'S1').message).toBe('a write under an already-aborted signal acknowledged evidenceSeq 8; the storage held at most 4 before it');
    const capped = cappedSinks(1_000);
    const c = await checkEvidenceSink(capped.open, hooks(capped, { sinkTimeoutMs: 100 }));
    expect(result(c, 'B1').message).toMatch(/^the acknowledgement stopped at evidenceSeq 1000 of \d+: no progress for 1,300 ms; /);
  }, SUITE_MS);

  it('no message or reason quotes a record, an error or an answer of the sink (a sentinel test)', async () => {
    const harnesses: [SinkHarness, Partial<EvidenceSinkCheckOptions>][] = [
      [tooHighSinks(), {}], [ackBeforeHoldSinks(), {}], [reorderingSinks(), {}], [droppingSinks(), {}], [byTsSinks(), {}],
      [abortIgnoringSinks(), {}], [tearingSinks(), {}], [downAckingSinks(), {}], [cappedSinks(1_000), { sinkTimeoutMs: 100 }],
      [sentinelAnswerSinks(), { sinkTimeoutMs: 100 }],
    ];
    const { records } = sampleEvidenceRecords(24);
    const secrets = [SENTINEL, ...records.flatMap((r) => [r.decisionId, r.hash, r.evidencePrev])];
    for (const [h, extra] of harnesses) {
      const report = await checkEvidenceSink(h.open, hooks(h, extra));
      for (const text of texts(report)) for (const secret of secrets) expect(text).not.toContain(secret);
    }
    // Hooks that throw the sentinel: the opener, readBack and fault.
    const h = memorySinks();
    const thrower = (): never => {
      throw new Error(SENTINEL);
    };
    for (const options of [{ readBack: thrower }, { readBack: h.readBack, fault: thrower }]) {
      const report = await checkEvidenceSink(h.open, options as EvidenceSinkCheckOptions);
      for (const text of texts(report)) expect(text).not.toContain(SENTINEL);
    }
    const opener = await checkEvidenceSink(thrower, { readBack: h.readBack, sinkTimeoutMs: 100 });
    for (const text of texts(opener)) expect(text).not.toContain(SENTINEL);
  }, SUITE_MS);
});

describe('checkEvidenceSink: B1 does not charge the fault hook\'s up() to the drain\'s write (20-RV-8)', () => {
  it('a slow up() (twice sinkTimeoutMs): no write reaches the sink under an aborted signal, B1 and B2 pass', async () => {
    const h = memorySinks();
    const aborted: number[] = [];
    let ups = 0;
    const open: SinkOpener = async (place) => {
      const sink = await h.open(place);
      return {
        name: sink.name,
        destination: sink.destination,
        write: (batch, signal) => {
          // S1 and S2 abort their writes on purpose: only B1's are the drain's.
          if (signal.aborted && place.storage.startsWith('b1-')) aborted.push(batch[0]!.evidenceSeq);
          return sink.write(batch, signal);
        },
        close: () => sink.close(),
      };
    };
    const fault = (place: SinkPlace): { down(): void; up(): Promise<void> } => {
      const hooksOf = h.fault(place);
      return {
        down: () => hooksOf.down(),
        up: async () => {
          ups += 1;
          await new Promise((resolve) => setTimeout(resolve, 200));
          hooksOf.up();
        },
      };
    };
    // S3's up() is slow too; it is no write's time.
    const report = await checkEvidenceSink(open, { readBack: h.readBack, fault, sinkTimeoutMs: 100 });
    expect(result(report, 'B1')).toMatchObject({ status: 'pass' });
    expect(result(report, 'B2')).toMatchObject({ status: 'pass' });
    expect(aborted).toEqual([]);
    // S3's, and B1's.
    expect(ups).toBe(2);
  }, SUITE_MS);
});

describe('checkEvidenceSink: hooks and sinks that misbehave', () => {
  it('an opener that throws or returns no sink: each check fails with a fixed text, and the subject says so', async () => {
    const h = memorySinks();
    const throws = await checkEvidenceSink(() => Promise.reject(new Error('nope')), { readBack: h.readBack, fault: h.fault, sinkTimeoutMs: 100 });
    expect(throws.subject).toBe('a sink that could not be opened');
    expect(failing(throws)).toEqual(ORDER.filter((id) => id !== 'B2'));
    expect(result(throws, 'I1').message).toBe('the opener threw or rejected');
    expect(result(throws, 'B2')).toMatchObject({ status: 'skip', message: 'not run: B1 made no writes to time' });
    const notSink = await checkEvidenceSink((() => ({ name: 'x' })) as unknown as SinkOpener, { readBack: h.readBack, sinkTimeoutMs: 100 });
    expect(result(notSink, 'I1').message).toBe('the opener returned something that is not an EvidenceSink');
  }, SUITE_MS);

  it('a sink whose name is not a string: a fixed subject, and B1 fails, as core refuses it at startup', async () => {
    const h = memorySinks();
    const open: SinkOpener = async (place) => Object.assign(Object.create(null), { ...(await h.open(place)), name: 42 });
    const report = await checkEvidenceSink(open, hooks(h));
    expect(report.subject).toBe('a sink whose name is not a string');
    expect(failing(report)).toEqual(['B1']);
    expect(report.ok).toBe(false);
  }, SUITE_MS);

  it('a name core refuses at startup (empty, over 128 characters) fails B1 alone; 1 and 128 characters pass (n5)', async () => {
    const h = memorySinks();
    const named = (name: string): SinkOpener => async (place) => ({ ...(await h.open(place)), name });
    for (const name of ['', 'x'.repeat(129), '\u{1F512}'.repeat(65)]) {
      const report = await checkEvidenceSink(named(name), hooks(h));
      expect([name.length, failing(report)]).toEqual([name.length, ['B1']]);
      expect(result(report, 'B1').message).toBe("the sink's name isn't a string of 1 to 128 characters: core refuses such a sink as config.evidence.sink at startup");
      expect(report.ok).toBe(false);
    }
    // Characters as core counts them: UTF-16 code units.
    for (const name of ['x', '\u00e9'.repeat(128), '\u{1F512}'.repeat(64)]) {
      const report = await checkEvidenceSink(named(name), { ...hooks(h), label: 'named' });
      expect([name.length, report.ok]).toEqual([name.length, true]);
    }
  }, SUITE_MS);

  it('readBack that rejects or returns no array fails the checks that read back', async () => {
    const h = memorySinks();
    const rejects = await checkEvidenceSink(h.open, { readBack: () => Promise.reject(new Error('x')), fault: h.fault });
    expect(failing(rejects)).toEqual(['I4', 'I5', 'I6', 'O1', 'O2', 'O3', 'O4', 'S1', 'S2', 'S3', 'B1']);
    expect(result(rejects, 'O1').message).toBe('readBack rejected');
    const notArray = await checkEvidenceSink(h.open, { readBack: async () => 'records' as never, fault: h.fault });
    expect(result(notArray, 'O1').message).toBe('readBack did not return an array');
  }, SUITE_MS);

  it('a fault hook that throws, or returns no { down, up }, or whose down() rejects: S3 and B1 fail', async () => {
    const h = memorySinks();
    const throws = await checkEvidenceSink(h.open, { readBack: h.readBack, fault: () => { throw new Error('x'); } });
    expect(failing(throws)).toEqual(['S3', 'B1']);
    expect(result(throws, 'S3').message).toBe('the fault hook threw');
    const empty = await checkEvidenceSink(h.open, { readBack: h.readBack, fault: (() => ({})) as never });
    expect(result(empty, 'S3').message).toBe('the fault hook returned no { down, up }');
    const downRejects = await checkEvidenceSink(h.open, { readBack: h.readBack, fault: () => ({ down: () => Promise.reject(new Error('x')), up: () => undefined }) });
    expect(result(downRejects, 'S3').message).toBe("fault's down() threw or rejected");
    expect(result(downRejects, 'B1').message).toBe("fault's down() threw or rejected");
    const upRejects = await checkEvidenceSink(h.open, { readBack: h.readBack, fault: (place) => ({ down: h.fault(place).down, up: () => Promise.reject(new Error('x')) }) });
    expect(result(upRejects, 'S3').message).toBe("fault's up() threw or rejected");
    expect(result(upRejects, 'B1').message).toMatch(/^fault's up\(\) threw or rejected/);
  }, SUITE_MS);

  it('writes that reject: the check names which', async () => {
    const h = memorySinks();
    // Rejects every batch holding evidenceSeq 2: each check's first write.
    const flaky: SinkOpener = async (place) => {
      const sink = await h.open(place);
      // It throws synchronously, not by rejecting: the suite takes both alike.
      const write = (batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }> => {
        if (batch.some((r) => r.evidenceSeq === 2)) throw new Error('x');
        return sink.write(batch, signal);
      };
      return { name: 'flaky', destination: 'test:name-620', write, close: () => sink.close() };
    };
    const report = await checkEvidenceSink(flaky, { readBack: h.readBack, fault: h.fault, sinkTimeoutMs: 100 });
    expect(result(report, 'I1').message).toBe('the first write rejected; the same batch sent again rejected');
    expect(result(report, 'I5').message).toBe('2 of 4 writes rejected; first: write 1');
    expect(result(report, 'O1').message).toBe('batch 1 of 5 rejected');
    expect(result(report, 'S1').message).toBe('the first write rejected, before the aborted one');
    expect(result(report, 'S2').message).toBe('the replay rejected');
    expect(result(report, 'S3').message).toBe('the first write rejected, before the storage went down');
    expect(result(report, 'B1').message).toMatch(/^the acknowledgement stopped at evidenceSeq 0 of \d+: no progress for 1,300 ms; /);
  }, SUITE_MS);

  it('readBack values that are not records, or not JSON: counted, never quoted', async () => {
    const h = memorySinks();
    const throwing = new Proxy({}, { get: () => { throw new Error(SENTINEL); } });
    const odd = async (place: SinkPlace): Promise<readonly unknown[]> => [...(await h.readBack(place)), null, 'text', { evidenceSeq: 1n }, throwing, { evidenceSeq: 99, x: 1n }];
    const report = await checkEvidenceSink(h.open, { readBack: odd, fault: h.fault });
    expect(result(report, 'I4').message).toBe('readBack holds 4 values that are not records; readBack holds 1 record that was never written; first: evidenceSeq 99');
    expect(result(report, 'O1').message).toBe('readBack is not evidenceSeq 1..24 in order: index 24 holds a value that is not a record');
    const changed = async (place: SinkPlace): Promise<readonly unknown[]> => (await h.readBack(place)).map((r) => ({ ...(r as object), extra: 1n }));
    const s2 = await checkEvidenceSink(h.open, { readBack: changed, fault: h.fault });
    expect(result(s2, 'S2').message).toBe('24 of 24 records were read back changed; first: evidenceSeq 1');
    const short = async (place: SinkPlace): Promise<readonly unknown[]> => (await h.readBack(place)).slice(0, -1);
    const o1 = await checkEvidenceSink(h.open, { readBack: short, fault: h.fault });
    expect(result(o1, 'O1').message).toBe('readBack is not evidenceSeq 1..24 in order: index 23 holds nothing');
    const twice = async (place: SinkPlace): Promise<readonly unknown[]> => {
      const back = await h.readBack(place);
      return [...back, ...back.slice(0, 2)];
    };
    const i4 = await checkEvidenceSink(h.open, { readBack: twice, fault: h.fault });
    expect(result(i4, 'I4').message).toBe('2 records are held more than once; first: evidenceSeq 1');
    expect(result(i4, 'O1').message).toBe('readBack is not evidenceSeq 1..24 in order: index 24 holds evidenceSeq 1');
  }, SUITE_MS);

  it('a readBack in order whose chain does not verify fails O1 with the problem code only', async () => {
    const h = memorySinks();
    const edited = async (place: SinkPlace): Promise<readonly unknown[]> => (await h.readBack(place)).map((r, i) => (i === 3 ? { ...(r as object), ts: 1 } : r));
    const report = await checkEvidenceSink(h.open, { readBack: edited, fault: h.fault });
    expect(result(report, 'O1').message).toBe('readBack fails verifyEvidenceChain at index 3 (hash)');
  }, SUITE_MS);
});

describe('checkEvidenceSink: what an adapter can get wrong beyond a check', () => {
  const thrower = (): never => {
    throw new Error(SENTINEL);
  };
  const throwingObject = (): object => new Proxy({}, { get: thrower });

  it('an answer, a sink or fault hooks whose properties throw on reading: taken as missing', async () => {
    const h = memorySinks();
    // Only ackedThroughSeq throws: an answer whose `then` throws is a rejection, by the Promise rules.
    const answer = new Proxy({}, { get: (_target, prop) => (prop === 'ackedThroughSeq' ? thrower() : undefined) });
    const answers: SinkOpener = async (place) => ({ ...(await h.open(place)), name: 'odd', write: async () => answer as never });
    const report = await checkEvidenceSink(answers, { readBack: h.readBack, sinkTimeoutMs: 100 });
    expect(result(report, 'I1').message).toBe('the first write answered without a whole-number ackedThroughSeq, not 8; the same batch sent again answered without a whole-number ackedThroughSeq, not 8');
    const notThen = new Proxy({}, { get: (_target, prop) => (prop === 'then' ? undefined : thrower()) });
    const sink = await checkEvidenceSink(() => notThen as never, { readBack: h.readBack, sinkTimeoutMs: 100 });
    expect(result(sink, 'I1').message).toBe('the opener returned something that is not an EvidenceSink');
    const named: SinkOpener = async (place) => {
      const real = await h.open(place);
      return new Proxy(real, { get: (target, prop) => (prop === 'name' ? thrower() : Reflect.get(target, prop)) });
    };
    expect((await checkEvidenceSink(named, hooks(h))).subject).toBe('a sink whose name is not a string');
    const fault = await checkEvidenceSink(h.open, { readBack: h.readBack, fault: () => throwingObject() as never });
    expect(result(fault, 'S3').message).toBe('the fault hook returned no { down, up }');
  }, SUITE_MS);

  it('a readBack array that throws when read: that check fails with the fixed text, and the run goes on', async () => {
    const h = memorySinks();
    const exploding = async (): Promise<readonly unknown[]> => new Proxy([], { get: (target, prop) => (prop === 'length' ? thrower() : Reflect.get(target, prop)) });
    const report = await checkEvidenceSink(h.open, { readBack: exploding, fault: h.fault });
    expect(result(report, 'I4')).toMatchObject({ status: 'fail', message: 'the check stopped on an error it did not expect' });
    expect(result(report, 'I1').status).toBe('pass');
    expect(h.counts.closed).toBe(h.counts.opened);
  }, SUITE_MS);

  it('a second instance over the same storage that cannot be opened: I4 says so', async () => {
    const h = memorySinks();
    const once = new Set<string>();
    const open: SinkOpener = (place) => {
      if (once.has(place.storage)) throw new Error(SENTINEL);
      once.add(place.storage);
      return h.open(place);
    };
    const report = await checkEvidenceSink(open, hooks(h));
    // I6 opens a second instance too.
    expect(failing(report)).toEqual(['I4', 'I6']);
    expect(result(report, 'I4').message).toBe('the opener threw or rejected');
    expect(result(report, 'I6').message).toBe('the opener threw or rejected');
  }, SUITE_MS);

  it('a sink that never recovers after its storage was down: S3 names the replay, and B1 fails', async () => {
    const h = memorySinks();
    const broken = new Set<string>();
    const open: SinkOpener = async (place) => {
      const sink = await h.open(place);
      const write = async (batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }> => {
        if (broken.has(place.storage)) throw new Error(SENTINEL);
        try {
          return await sink.write(batch, signal);
        } catch (error: unknown) {
          broken.add(place.storage);
          throw error;
        }
      };
      return { name: 'stuck', destination: sink.destination, write, close: () => sink.close() };
    };
    const report = await checkEvidenceSink(open, hooks(h, { sinkTimeoutMs: 100 }));
    // It also never recovers after the rejection I6 asks for.
    expect(failing(report)).toEqual(['I6', 'S3', 'B1']);
    expect(result(report, 'S3').message).toBe('the replay after up() rejected');
  }, SUITE_MS);
});

describe('checkEvidenceSink: a stalled sink costs one bound, not one per check', () => {
  it('a write that never settles: that check is not run to the end, the rest are not run, B2 fails', async () => {
    const h = hangingSinks(0);
    const started = performance.now();
    const report = await checkEvidenceSink(h.open, hooks(h, { sinkTimeoutMs: 100 }));
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(result(report, 'I1')).toMatchObject({ status: 'skip', message: "not run to the end: a write didn't settle within 300 ms (see B2)" });
    for (const id of ORDER.slice(1, -1)) expect(result(report, id)).toMatchObject({ status: 'skip', message: "not run: a write didn't settle within 300 ms (see B2)" });
    expect(result(report, 'B2')).toMatchObject({ status: 'fail', message: "a write didn't settle within 300 ms: a sink that doesn't settle never drains, and D9 would refuse gated calls" });
    expect(report.ok).toBe(false);
    expect(report.notChecked).toEqual([]);
  }, SUITE_MS);

  it('a stall later on: the checks before it stand', async () => {
    // I1-I3 write six times and I4 twelve: the nineteenth write is I5's first.
    const h = hangingSinks(18);
    const report = await checkEvidenceSink(h.open, hooks(h, { sinkTimeoutMs: 100 }));
    expect(report.results.slice(0, 4).every((r) => r.status === 'pass')).toBe(true);
    expect(result(report, 'I5').status).toBe('skip');
    expect(failing(report)).toEqual(['B2']);
  }, SUITE_MS);

  it('an opener, close or readBack that never settles is a stall too; without fault, S3 is still listed', async () => {
    const h = memorySinks();
    const never = (): Promise<never> => new Promise(() => undefined);
    const opener = await checkEvidenceSink(never, { readBack: h.readBack, sinkTimeoutMs: 100 });
    expect(result(opener, 'I1').message).toBe("not run to the end: the opener didn't settle within 300 ms (see B2)");
    expect(opener.notChecked.map((n) => n.id)).toEqual(['S3']);
    const closing: SinkOpener = async (place) => ({ ...(await h.open(place)), name: 'c', close: never });
    const close = await checkEvidenceSink(closing, { readBack: h.readBack, sinkTimeoutMs: 100 });
    expect(result(close, 'I1').message).toBe("not run to the end: close didn't settle within 300 ms (see B2)");
    const reading = await checkEvidenceSink(h.open, { readBack: never, sinkTimeoutMs: 100 });
    expect(result(reading, 'I4').message).toBe("not run to the end: readBack didn't settle within 300 ms (see B2)");
    expect(result(reading, 'I1').status).toBe('pass');
    const upHangs = await checkEvidenceSink(h.open, { readBack: h.readBack, sinkTimeoutMs: 100, fault: (place) => ({ down: h.fault(place).down, up: never }) });
    expect(result(upHangs, 'S3').message).toBe("not run to the end: fault's up() didn't settle within 300 ms (see B2)");
    // Only in B1: the checks before it stand, and B2 reports it.
    const inB1 = await checkEvidenceSink(h.open, {
      readBack: h.readBack,
      sinkTimeoutMs: 100,
      fault: (place) => (place.storage.startsWith('b1-') ? { down: h.fault(place).down, up: never } : h.fault(place)),
    });
    expect(failing(inB1)).toEqual(['B2']);
    expect(result(inB1, 'B1').message).toBe("not run to the end: fault's up() didn't settle within 300 ms (see B2)");
    expect(result(inB1, 'S3').status).toBe('pass');
  }, SUITE_MS);

  it('after a stall, close is still called on every sink, and its rejection is ignored', async () => {
    const h = hangingSinks(0);
    let closes = 0;
    const open: SinkOpener = async (place) => ({
      ...(await h.open(place)),
      close: () => {
        closes += 1;
        return Promise.reject(new Error(SENTINEL));
      },
    });
    const report = await checkEvidenceSink(open, hooks(h, { sinkTimeoutMs: 100 }));
    expect(result(report, 'I1').status).toBe('skip');
    await new Promise((resolve) => setImmediate(resolve));
    expect(closes).toBe(1);
  }, SUITE_MS);
});
