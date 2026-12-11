/**
 * The conformance suite's evidence-sink side (20-09a; contracts draft §2.2,
 * §3.2–§3.6, open item 2).
 *
 * - The record generator (§3.2 `sampleEvidenceRecords`, §3.3; D-20-06): real
 *   records, chained on both chains by core's chain, that pass
 *   `verifyEvidenceChain`.
 * - The journal stand-in: core's drain and buffer run over it (B1).
 */
import { describe, expect, it } from 'vitest';
import * as conformance from '../src/conformance/index.js';
import { sampleEvidenceRecords } from '../src/conformance/index.js';
import { chainSample, PROBE_FIELD, SETTING } from '../src/conformance/records.js';
import { journalStandIn, startStandInDrain } from '../src/conformance/stand-in.js';
import type { EvidenceSink } from '../src/evidence/sink.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';
import type { JournalRecord } from '../src/journal/format.js';
import type { EvidenceRecord, HashSetting } from '../src/state/store.js';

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
    held,
    batches,
    async write(batch) {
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
