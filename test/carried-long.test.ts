/**
 * A content-key change that carries a long list (journal format 3; 19-FORMAT-DRAFT §2.1 and §5.5 as changed on
 * 2026-12-29): about 22,000 running limits by name, each still counted, and a list that is too long refused with
 * nothing changed. Real processes, `SIGKILL` and the build before format 3: `test/multi-copy/carried-list.multi.ts`.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HashSetting } from '../src/state/store.js';
import { CARRIED_KEY } from '../src/journal/chain.js';
import { carriedIds, checkBeforeJournal, COMPACTION_KEY, readCompactionRecord } from '../src/journal/compaction.js';
import type { CompactOutcome } from '../src/journal/compaction.js';
import type { Checkpoint } from '../src/evidence/sink.js';
import { createFileOps } from '../src/journal/fileops.js';
import { MAX_FRAME_BYTES, MAX_PAYLOAD_BYTES } from '../src/journal/format.js';
import type { JournalRecord } from '../src/journal/format.js';
import { inspectJournal } from '../src/journal/recover.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { holdKeyOf } from '../src/holds/hold-store.js';
import { ALICE, journalHome, json, key as newKey, OPS, ring, RULEBOOK, startGate } from './support/journal-gate.js';
import type { GateKeys, JournalGate, JournalHome, Json, StartGateOptions } from './support/journal-gate.js';
import { withHeader } from './support/journal-builder.js';

const roots: string[] = [];
const open: JournalGate[] = [];
afterEach(async () => {
  for (const g of open.splice(0)) await g.close().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const [p1, p2, r1, c1, c2, c3] = [newKey('p1'), newKey('p2'), newKey('r1'), newKey('c1'), newKey('c2'), newKey('c3')];
const C1 = ring(c1);
const C2 = ring(c2, [c1]);
const C3 = ring(c3, [c2, c1]);
const keys = (content: GateKeys['content']): GateKeys => ({ content, principal: ring(p1), request: ring(r1) });
const rulebook = { ...RULEBOOK, planCaps: { '*': { tools: { issue_refund: { calls: 5_000, measure: 1e9 } }, maxExpiresInSeconds: 86_400 } } } as typeof RULEBOOK;
const under = (contentKeyId: string): HashSetting => ({ alg: 'sha384', contentKeyId, principalKeyId: 'p1' });

async function home(): Promise<JournalHome> {
  const h = await journalHome('mcpack-long-');
  roots.push(h.root);
  return h;
}
async function start(h: JournalHome, content: GateKeys['content'], more: Partial<StartGateOptions> = {}): Promise<JournalGate> {
  const g = await startGate(h, { keys: keys(content), rulebook, ...more });
  open.push(g);
  return g;
}
const journalOf = (h: JournalHome): Buffer => readFileSync(join(h.dir, 'journal'));
/** Where each batch of a journal starts and ends. */
function batchesOf(raw: Buffer): { readonly at: number; readonly end: number }[] {
  const out: { at: number; end: number }[] = [];
  for (let at = 0; at < raw.length; at = out.at(-1)!.end) out.push({ at, end: at + 44 + raw.readUInt32LE(at + 24) });
  return out;
}
const listed = async (g: JournalGate): Promise<ReadonlySet<string>> => carriedIds((await g.store.get(CARRIED_KEY))?.value);

/** `n` more usage windows of other people under the active key, as a call of theirs would leave them. */
async function windows(g: JournalGate, keyId: string, n: number, from = 0): Promise<string[]> {
  const names = Array.from({ length: n }, (_, i) => `usage/hmac-sha384:${keyId}:${(from + i).toString(16).padStart(96, '0')}`);
  const value = { v: 1, buckets: [[g.home.clock.t, 1, 5]], windowSeconds: 86_400 };
  for (let i = 0; i < n; i += 4_000) {
    expect(await g.store.commit({ put: Object.fromEntries(names.slice(i, i + 4_000).map((name) => [name, value])) })).toEqual({ ok: true });
  }
  return names;
}
/** `n` more dead letters under the active key: the record of a real one, under other names. */
async function letters(g: JournalGate, keyId: string, real: string, n: number): Promise<string[]> {
  const record = await g.record(real);
  const names = Array.from({ length: n }, (_, i) => `hold/hmac-sha384:${keyId}:${i.toString(16).padStart(96, '0')}`);
  for (let i = 0; i < n; i += 500) {
    expect(await g.store.commit({ put: Object.fromEntries(names.slice(i, i + 500).map((name) => [name, record])) })).toEqual({ ok: true });
  }
  return names;
}
/** Refunds that use the window of `invoice` up to just below the amount that needs approval. */
const refund = (g: JournalGate, plan: string, invoice: string, amount: number): Promise<Json> =>
  g.call(ALICE, 'issue_refund', { invoice_id: invoice, amount, plan_handle: plan }).then((r) => {
    const { text } = r.content[0] as { text: string };
    return text.startsWith('{') ? json(r) : { [r.isError === true ? 'refused' : 'ran']: true };
  });
let fresh = 100;
/** Whether the limit used up on `inv-1` before the change still counts: one more large refund is held. An unused one's runs. */
async function stillCounts(g: JournalGate): Promise<void> {
  const plan = await g.planHandle();
  expect(await refund(g, plan, 'inv-1', 9_600)).toMatchObject({ status: 'held' });
  expect(await refund(g, plan, `inv-${(fresh += 1)}`, 9_600)).toEqual({ ran: true });
}
async function usedUp(g: JournalGate): Promise<void> {
  expect(await refund(g, await g.planHandle(), 'inv-1', 500)).toEqual({ ran: true });
}
async function compact(g: JournalGate, checkpoints = false): Promise<CompactOutcome> {
  expect(await g.store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000, seq: 1_000_000 } } })).toEqual({ ok: true });
  return g.store.compact({ eventsFloor: 0, checkpoints, anchoredSeq: null, fence: {} });
}
async function verifies(h: JournalHome): Promise<void> {
  let out = '';
  const io = { stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (out += text) } };
  expect([await runMcpackCli(['journal', 'verify', h.dir, '--json'], io), out]).toEqual([0, expect.any(String)]);
  // The report is about the file; it doesn't print the names.
  expect(out.length).toBeLessThan(4_000);
}
async function recordsOf(path: string): Promise<JournalRecord[]> {
  const records: JournalRecord[] = [];
  expect((await inspectJournal(path, createFileOps(), { onBatch: (b) => void records.push(...b.records) })).damage).toBeNull();
  return records;
}

describe('a content-key change with a long list', () => {
  it('22,000 windows are carried by name: a used-up limit stays used up through the change, compactions, a second copy, a restart and a second change, and the snapshot is rebuilt from journal.kept', async () => {
    const h = await home();
    const old = await start(h, C1);
    await usedUp(old);
    const letter = await old.deadLetter({ invoice_id: 'inv-2', amount: 12_000 });
    const names = await windows(old, 'c1', 22_000);
    // More than one batch of state that comes before the list in key order.
    const filler = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`filler/${i}`, 'x'.repeat(16_000)]));
    for (let i = 0; i < 300; i += 100) expect(await old.store.commit({ put: Object.fromEntries(Object.entries(filler).slice(i, i + 100)) })).toEqual({ ok: true });
    await old.close();

    // The large filler records above are said to be near the limit; what is said from here on is about the list.
    const said = h.logs.length;
    const a = await start(h, C2);
    const list = await listed(a);
    for (const name of names) if (!list.has(name)) expect.fail(`${name} isn't on the list`);
    // The names are made once, not at each call.
    expect(await listed(a)).toBe(list);
    await stillCounts(a);
    // One long record is no sign of records near their limit: nothing is counted or said.
    expect(a.store.recordMetrics().nearCap).toBe(0);
    expect(h.logs.slice(said).filter((line) => line.includes('near their size limit'))).toEqual([]);
    // A stray window under the old key, never on the list, is refused as before.
    expect(await a.store.commit({ put: { [`usage/hmac-sha384:c1:${'e'.repeat(96)}`]: { v: 1, buckets: [], windowSeconds: 1 } } })).toMatchObject({ ok: false });

    // A second copy follows the compaction, reads the list from the new file, and both count on.
    const b = await start(h, C2);
    expect(await compact(a)).toMatchObject({ done: true });
    await stillCounts(b);
    expect((await listed(b)).size).toBe(list.size);
    await b.close();
    await a.close();
    await verifies(h);

    // The second change, straight after the first: the first list whole, and c2's own names.
    const third = await start(h, C3);
    const both = await listed(third);
    for (const name of list) if (!both.has(name)) expect.fail(`${name} left the list`);
    expect(both.size).toBeGreaterThan(list.size);
    await stillCounts(third);
    expect(await third.record(letter, C1)).toMatchObject({ status: 'uncertain' });

    // The second compaction keeps the replaced file; its snapshot is rebuilt from that file, record by record.
    expect(await compact(third, true)).toMatchObject({ done: true, keptFile: true });
    await third.close();
    const kept = await recordsOf(join(h.dir, 'journal.kept'));
    const records = await recordsOf(join(h.dir, 'journal'));
    const last = kept.filter((r) => r.kind === 'evidence').at(-1)!;
    if (last.kind !== 'evidence' || records[0]!.kind !== 'evidence') throw new Error('no checkpoint');
    const e = last.record;
    const latest = { seq: e.seq, evidenceSeq: e.evidenceSeq, head: e.hash, evidenceHead: e.hash, setting: under('c3') } as unknown as Checkpoint;
    const found = records.find((r) => r.kind === 'state' && r.key === COMPACTION_KEY);
    const compaction = readCompactionRecord(found?.kind === 'state' ? found.value : undefined)!;
    const snapshot = { restatement: records[0]!.record as never, records: records.filter((r) => (r.kind === 'evidence' ? r.record.seq : r.seq) <= compaction.throughSeq), compaction, alarmGaps: [] };
    expect(await checkBeforeJournal({ dir: h.dir, fileOps: createFileOps(), latest, snapshot })).toBe('kept_file');
    // The list is the snapshot's second record: right after the restatement, since 4 MiB of state come before it.
    expect(records[1]).toMatchObject({ kind: 'state', key: CARRIED_KEY });

    // After the windows have ended, a compaction drops their names; the dead letter stays.
    h.clock.t += 2 * 86_400_000;
    const later = await start(h, C3);
    await later.store.commit({ put: { [COMPACTION_KEY]: { ...compaction, kept: null } } });
    expect(await compact(later)).toMatchObject({ done: true });
    const left = await listed(later);
    expect(left.size).toBeLessThan(10);
    expect(await later.record(letter, C1)).toMatchObject({ status: 'uncertain' });
  }, 240_000);

  it('100,000 windows are refused with nothing closed or written; the old key goes on, its plan open and its limit used up', async () => {
    const h = await home();
    const old = await start(h, C1);
    await usedUp(old);
    const plan = await old.planHandle();
    await windows(old, 'c1', 100_000);
    await old.close();
    const before = journalOf(h);
    await expect(start(h, C2)).rejects.toThrow(
      /^MCPack: the content-key switch would carry 100,00\d running limits and dead letters by name, more than one journal batch holds \(1\d,\d{3},\d{3} bytes; the limit is 4,194,304, about 2[23],\d{3} names of this length\)\. The switch changed nothing\. Keep the current key, and try again later: ended limits leave the list at a compaction, at the latest a day after they end while a copy is running\. See docs\/journal\.md \("Switching keys or the hash method"\)\.$/,
    );
    expect(journalOf(h).equals(before)).toBe(true);
    const again = await start(h, C1);
    expect(await refund(again, plan, 'inv-3', 5)).toEqual({ ran: true });
    await stillCounts(again);
  }, 240_000);

  it('a nearly full list, then a second change: refused while the new names do not fit, with the plan still open, and made once they have ended', async () => {
    const h = await home();
    const old = await start(h, C1);
    await usedUp(old);
    await windows(old, 'c1', 22_000);
    await old.close();
    const a = await start(h, C2);
    h.clock.t += 3_600_000;
    await windows(a, 'c2', 2_000);
    const plan = await a.planHandle();
    await a.close();
    const before = journalOf(h);
    await expect(start(h, C3)).rejects.toThrow(/would carry 24,\d{3} running limits/);
    expect(journalOf(h).equals(before)).toBe(true);
    const back = await start(h, C2);
    expect(await refund(back, plan, 'inv-3', 5)).toEqual({ ran: true });
    await stillCounts(back);
    // The first list's windows end and a compaction takes them off; c2's still run.
    h.clock.t += 86_400_000 - 1_800_000;
    expect(await compact(back)).toMatchObject({ done: true });
    await back.close();
    const third = await start(h, C3);
    expect((await listed(third)).has(`usage/hmac-sha384:c2:${'0'.repeat(96)}`)).toBe(true);
    expect((await listed(third)).has(`usage/hmac-sha384:c1:${'0'.repeat(96)}`)).toBe(false);
  }, 240_000);

  it('the largest announcing batch, cut one byte short by a crash, is a torn tail: the old key goes on, and the new key makes the change again', async () => {
    const h = await home();
    const old = await start(h, C1);
    await usedUp(old);
    await windows(old, 'c1', 23_000);
    await old.close();
    await (await start(h, C2)).close();
    const raw = journalOf(h);
    const long = batchesOf(raw).find(({ at, end }) => end - at > 4_000_000)!;
    for (const content of [C1, C2]) {
      writeFileSync(join(h.dir, 'journal'), raw.subarray(0, long.end - 1));
      const g = await start(h, content);
      expect((await listed(g)).size > 23_000).toBe(content === C2);
      await stillCounts(g);
      await g.close();
      await verifies(h);
    }
  }, 240_000);

  it('3,000 dead letters beside 17,000 windows are carried by name through two changes and a compaction, and one is settled between them', async () => {
    const h = await home();
    const old = await start(h, C1);
    await usedUp(old);
    const real = await old.deadLetter({ invoice_id: 'inv-2', amount: 12_000 });
    const names = [...(await letters(old, 'c1', real, 3_000)), ...(await windows(old, 'c1', 17_000)), holdKeyOf(C1, real)];
    await old.close();
    const a = await start(h, C2);
    const list = await listed(a);
    expect(names.filter((name) => !list.has(name))).toEqual([]);
    expect(await a.act(OPS, real, { action: 'settle_done', resultRef: 'ref-1' }, C1)).toMatchObject({ ok: true });
    expect(await compact(a)).toMatchObject({ done: true });
    await stillCounts(a);
    await a.close();
    const third = await start(h, C3);
    const left = await listed(third);
    expect(names.filter((name) => !left.has(name))).toEqual([]);
    expect(await third.record(real, C1)).toMatchObject({ status: 'completed' });
    await stillCounts(third);
    await third.close();
    await verifies(h);
  }, 240_000);

  it('with a nearly full list, a change of the principal key alone closes nothing and keeps it; one of the hash method writes it whole, or is refused with nothing changed when its dead letters no longer fit', async () => {
    const h = await home();
    const old = await start(h, C1);
    await usedUp(old);
    await windows(old, 'c1', 22_000);
    await old.close();
    await (await start(h, C2)).close();
    // The method alone, which only the store knows in 2.0 (no gate makes its hashes).
    const changed = journalOf(h);
    const method = await start(h, C2, { alg: 'sha512' });
    const list = await listed(method);
    expect(list.size).toBeGreaterThan(22_000);
    expect(await compact(method)).toMatchObject({ done: true });
    expect(await listed(method)).toEqual(list);
    await method.close();
    await verifies(h);
    writeFileSync(join(h.dir, 'journal'), changed);

    const a = await start(h, C2);
    const real = await a.deadLetter({ invoice_id: 'inv-2', amount: 12_000 });
    await letters(a, 'c2', real, 1_500);
    const plan = await a.planHandle();
    await a.close();
    const before = journalOf(h);
    await expect(start(h, C2, { alg: 'sha512' })).rejects.toThrow(/would carry 23,5\d\d running limits and dead letters .* The switch changed nothing/);
    expect(journalOf(h).equals(before)).toBe(true);

    const b = await start(h, C2, { keys: { ...keys(C2), principal: ring(p2, [p1]) } });
    expect(b.switched).toMatchObject({ closed: 0 });
    expect(await listed(b)).toEqual(list);
    expect(await refund(b, plan, 'inv-3', 5)).toEqual({ ran: true });
    await stillCounts(b);
    expect(await compact(b)).toMatchObject({ done: true });
    expect(await listed(b)).toEqual(list);
    await b.close();
    await verifies(h);
  }, 240_000);

  it('retired key IDs that no longer fit their own record refuse the next change with nothing closed, a principal-key change too', async () => {
    const h = await home();
    const id = (purpose: string, i: number): string => `${purpose}-${String(i).padStart(30, '0')}`;
    const person = newKey(id('p', 0));
    const under = (c: GateKeys['content']) => ({ keys: { ...keys(c), principal: ring(person) } });
    const g = await start(h, C1, under(C1));
    // About 460 changes ago the deployment began: their IDs, as the changes since would have listed them.
    const ids = Array.from({ length: 460 }, (_, i) => id('c', i));
    expect(await g.store.commit({ put: { 'mcpack/retired': { v: 0, content: ids, principal: [] } } })).toEqual({ ok: true });
    await g.close();
    let content = C1;
    for (let i = 1_000; ; i += 1) {
      const last = await start(h, content, under(content));
      const plan = await last.planHandle();
      await last.close();
      const before = journalOf(h);
      const next = ring(newKey(id('c', i)), [content.active, ...content.retired]);
      const started = await start(h, next, under(next)).then((n) => n.close(), (error: Error) => error.message);
      if (started === undefined) {
        content = next;
        expect(i).toBeLessThan(1_100);
        continue;
      }
      const text = /^MCPack: the key switch would add to a list of retired key IDs that is full \(17,4\d\d bytes; the limit is 17,408\)\. The switch changed nothing\. Keep the current keys\. See docs\/journal\.md \("Switching keys or the hash method"\)\.$/;
      expect(started).toMatch(text);
      const principal = { keys: { ...keys(content), principal: ring(p2, [person]) } };
      await expect(start(h, content, principal)).rejects.toThrow(/a list of retired key IDs that is full/);
      expect(journalOf(h).equals(before)).toBe(true);
      const again = await start(h, content, under(content));
      expect(await refund(again, plan, 'inv-3', 5)).toEqual({ ran: true });
      expect(i).toBeGreaterThan(1_002);
      break;
    }
  }, 120_000);

  it('a journal from before, every batch format 2 with a short list, is read; its next change makes one long list of both', async () => {
    const h = await home();
    const old = await start(h, C1);
    await usedUp(old);
    await windows(old, 'c1', 80);
    await old.close();
    await (await start(h, C2)).close();
    // The same bytes under format 2, as the build before wrote them: only the header names the format.
    const raw = journalOf(h);
    writeFileSync(join(h.dir, 'journal'), Buffer.concat(batchesOf(raw).map(({ at, end }) => withHeader(raw.subarray(at, end), { format: 2 }))));
    await verifies(h);
    const a = await start(h, C2);
    await windows(a, 'c2', 10_000);
    await a.close();
    const b = await start(h, C3);
    expect((await listed(b)).size).toBeGreaterThan(10_080);
    await stillCounts(b);
    expect(await compact(b)).toMatchObject({ done: true });
    await b.close();
    await verifies(h);
  }, 120_000);
});

describe('what the longer record leaves as it was', () => {
  it('the list, the retired key IDs and the switch checkpoint are one batch, alone in it: a crash leaves all three or none (19-FORMAT-DRAFT §5.5)', async () => {
    const h = await home();
    const old = await start(h, C1);
    await usedUp(old);
    await windows(old, 'c1', 200);
    await old.close();
    await (await start(h, C2)).close();
    const batches: string[][] = [];
    const nameOf = (r: JournalRecord): string => (r.kind === 'state' ? r.key : r.kind === 'evidence' ? `${r.record.phase} ${String((r.record as { reason?: string }).reason)}` : r.kind);
    await inspectJournal(join(h.dir, 'journal'), createFileOps(), { onBatch: (b) => void batches.push(b.records.map(nameOf)) });
    const three = [CARRIED_KEY, 'mcpack/retired', 'checkpoint switch'];
    expect(batches.filter((names) => names.some((name) => three.includes(name)))).toEqual([three]);
  });

  it('a list over the old limit of one record, and under it, and an empty change: the frame is the only one over 17,408 bytes', async () => {
    const h = await home();
    const old = await start(h, C1);
    await windows(old, 'c1', 200);
    await old.close();
    await (await start(h, C2)).close();
    const raw = journalOf(h);
    const long: string[] = [];
    for (const { at, end } of batchesOf(raw)) {
      expect(end - at - 44).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
      for (let f = at + 44; f < end; f += 4 + raw.readUInt32LE(f)) {
        if (raw.readUInt32LE(f) > MAX_FRAME_BYTES) long.push((JSON.parse(raw.toString('utf8', f + 4, f + 4 + raw.readUInt32LE(f))) as { key: string }).key);
      }
    }
    expect(long).toEqual([CARRIED_KEY]);
  });
});
