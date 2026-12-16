/**
 * Evidence `meta` (21A-23; Phase 21 contracts draft 3.5, MT-6; 5.3's fitting steps 1 to 3 and vector M).
 *
 * - The builder: `received` and `wouldDrop` at most 16 sorted names, `truncated` when more; `values` scalars only,
 *   everything else, any credential-like name and any scalar entry over 256 bytes in `redacted` as the gate's own
 *   `TruncatedFact`; each part its own 768 bytes, filled in name order, a prefix; `hash` keyed under the content key.
 * - Where `meta` goes, through the real gate over the file store: a live call's `authorized` record (direct,
 *   `call_tool`, watch), the `held` record and a `denied` record from stage 2 on; no other record. Per profile:
 *   `minimal` none, `facts` names and counts and never a value, `raw` as signed. The journal verifies.
 * - Watch's `'record'` prediction carries enforce's view of the keys; the writer refuses a malformed `meta` tag or a
 *   `meta` over `PERSISTED_LIMITS.metaEvidenceBytes`.
 *
 * Credential-shaped values are built at run time (GitHub push protection rejects even fake ones in source).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { truncatedFact } from '../src/approver/hold-view.js';
import { canonicalise } from '../src/canonical.js';
import type { StrictSchema } from '../src/canonical.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { GateMode, Principal } from '../src/contracts.js';
import { keyedDigest } from '../src/crypto/digest.js';
import type { EvidenceProfile } from '../src/evidence/profile.js';
import { CREDENTIAL_NAME_PARTS, META_EVIDENCE_LIMITS, forwardedMetaHash, isCredentialLikeMetaName, metaEvidenceOf, metaValueTag } from '../src/meta/evidence.js';
import type { MetaJudgement } from '../src/meta/evidence.js';
import { createQuotas } from '../src/pipeline/reserve.js';
import { createPipeline, judgeCallerMeta } from '../src/pipeline/stages.js';
import type { PlanLookup, StagedCall } from '../src/pipeline/stages.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { UNCHAINED, evidenceKey, recordBytesOf, withRecords } from '../src/state/records.js';
import type { CallerEvidenceRecord, KeyedDigest } from '../src/state/store.js';
import { testPrincipal } from './support/gate-harness.js';
import { ALICE, BOB, OPS, RULEBOOK, journalEvidence, journalHome, key, ring, startGate } from './support/journal-gate.js';
import type { GateKeys, JournalGate, JournalHome } from './support/journal-gate.js';

const roots: string[] = [];
const open: JournalGate[] = [];
afterEach(async () => {
  for (const g of open.splice(0)) await g.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const RING = ring(key('c'.repeat(32)));
const signal = (): AbortSignal => new AbortController().signal;
const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

/** A judgement as the classifier gives one: nothing forwarded unless said. */
const judgement = (over: Partial<MetaJudgement> = {}): MetaJudgement => ({ forwarded: {}, received: [], dropped: 0, wouldDrop: [], ...over });
/** `n` distinct 64-byte ASCII names, sorted, starting with `prefix`. */
const names = (n: number, prefix = 'a'): string[] => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(3, '0')}${'m'.repeat(60)}`);
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
/** A credential-shaped value, made at run time. */
const secret = (): string => ['sk', randomBytes(18).toString('base64url')].join('-');

// ─── The builder ───────────────────────────────────────────────────────────────

describe('MT-6: building `meta` (contracts draft 3.5)', () => {
  it('received and wouldDrop keep at most 16 names each, in sorted order; truncated is set when more were received or would be dropped', () => {
    const sixteen = metaEvidenceOf(judgement({ received: names(16), dropped: 16 }), RING, false).meta;
    expect(sixteen).toEqual({ received: names(16), dropped: 16, hash: null });
    const more = metaEvidenceOf(judgement({ received: names(17), dropped: 17 }), RING, false).meta;
    expect(more).toEqual({ received: names(16), dropped: 17, hash: null, truncated: true });
    const forwarded = Object.fromEntries(names(17, 'w').map((name) => [name, 'v']));
    const watch = metaEvidenceOf(judgement({ forwarded, received: names(17, 'w'), wouldDrop: names(17, 'w') }), RING, false).meta;
    expect(watch.wouldDrop).toEqual(names(16, 'w'));
    expect(watch.truncated).toBe(true);
    // Only the would-be drops past 16: still truncated.
    const fewReceived = metaEvidenceOf(judgement({ forwarded, received: names(3, 'w'), wouldDrop: names(17, 'w') }), RING, false).meta;
    expect(fewReceived.truncated).toBe(true);
    // No would-be drops: no `wouldDrop` at all (enforce, or a watch call enforce would forward the same).
    expect(metaEvidenceOf(judgement({ forwarded: { k: 1 }, received: ['k'] }), RING, false).meta).not.toHaveProperty('wouldDrop');
  });

  it('values holds scalars as forwarded; objects, arrays, credential-like names and scalar entries over 256 bytes go to redacted as the gate\'s own tag; nothing of either without raw', () => {
    const landing = (name: string, value: unknown) => {
      const { meta } = metaEvidenceOf(judgement({ forwarded: { [name]: value }, received: [name] }), RING, true);
      return meta.values !== undefined && Object.hasOwn(meta.values, name) ? 'values' : meta.redacted !== undefined && Object.hasOwn(meta.redacted, name) ? 'redacted' : 'none';
    };
    for (const value of ['v', 0, -1.5, true, false, null]) expect(landing('example.com/k', value), String(value)).toBe('values');
    for (const value of [{}, [], { a: 1 }, ['x']]) expect(landing('example.com/k', value), JSON.stringify(value)).toBe('redacted');
    // Credential-like: lowercased, the name contains one of the parts.
    for (const part of CREDENTIAL_NAME_PARTS) {
      const name = `example.com/x-${part.toUpperCase()}-y`;
      expect(isCredentialLikeMetaName(name), name).toBe(true);
      expect(landing(name, 'v'), name).toBe('redacted');
    }
    expect(isCredentialLikeMetaName('example.com/region')).toBe(false);
    // A scalar whose `"name":value` entry is 256 bytes stays a value; 257 goes to redacted. A 300-byte scalar too.
    const name = 'example.com/k';
    const sized = (bytes: number) => 'v'.repeat(bytes - jsonBytes(name) - 1 - 2);
    expect(jsonBytes(name) + 1 + jsonBytes(sized(256))).toBe(256);
    expect(landing(name, sized(256))).toBe('values');
    expect(landing(name, sized(257))).toBe('redacted');
    const long = 'x'.repeat(300);
    const { meta } = metaEvidenceOf(judgement({ forwarded: { [name]: long }, received: [name] }), RING, true);
    expect(meta.redacted).toEqual({ [name]: { truncated: true, hash: keyedDigest(RING, 'mcpack-fact-v1', Buffer.from(JSON.stringify(long), 'utf8')), bytes: 302 } });
    expect(JSON.stringify(meta)).not.toContain(long);
    // Not raw: neither part, whatever was forwarded.
    expect(metaEvidenceOf(judgement({ forwarded: { [name]: long, b: 1 }, received: [name, 'b'] }), RING, false).meta).toEqual({
      received: [name, 'b'], dropped: 0, hash: forwardedMetaHash(RING, { [name]: long, b: 1 }),
    });
  });

  it('a caller object shaped like a TruncatedFact lands in redacted as a hash of itself, never as the gate\'s tag', () => {
    const forged = { truncated: true, hash: `hmac-sha384:${'c'.repeat(32)}:${randomBytes(48).toString('hex')}`, bytes: 3 };
    const { meta } = metaEvidenceOf(judgement({ forwarded: { 'example.com/fact': forged }, received: ['example.com/fact'] }), RING, true);
    const tag = meta.redacted!['example.com/fact']!;
    expect(tag).toEqual(metaValueTag(RING, forged));
    expect(tag.hash).not.toBe(forged.hash);
    expect(tag.bytes).toBe(Buffer.byteLength(canonicalise(forged), 'utf8'));
    expect(meta).not.toHaveProperty('values');
  });

  it('each part is its own 768 bytes, filled in name order and stopping at the first entry that would pass: what it keeps is a prefix, and the omission is reported', () => {
    // 32 forwarded empty objects under 64-byte names: three tags fit (249 bytes each with its name), in name order.
    const objects = Object.fromEntries(names(32, 'o').map((n) => [n, {}]));
    const built = metaEvidenceOf(judgement({ forwarded: objects, received: names(32, 'o') }), RING, true);
    expect(Object.keys(built.meta.redacted!)).toEqual(names(3, 'o'));
    expect(jsonBytes(built.meta.redacted)).toBeLessThanOrEqual(META_EVIDENCE_LIMITS.partBytes);
    expect(built.omitted).toBe(true);
    // Values: a small one, three of 252-byte entries (the third would pass 768), then a small one that would still fit:
    // the part stops at the first that would pass, so it keeps a prefix, not a best fit.
    const big = 'b'.repeat(245);
    const forwarded = { a1: 'x', a2: big, a3: big, a4: big, a5: 'y' };
    const values = metaEvidenceOf(judgement({ forwarded, received: Object.keys(forwarded) }), RING, true);
    expect(Object.keys(values.meta.values!)).toEqual(['a1', 'a2', 'a3']);
    expect(values.omitted).toBe(true);
    // Each part is measured alone: full values leave redacted its own 768 bytes.
    const both = metaEvidenceOf(judgement({ forwarded: { ...forwarded, b1: {}, b2: [] }, received: [] }), RING, true);
    expect(Object.keys(both.meta.redacted!)).toEqual(['b1', 'b2']);
    // Nothing omitted: no omission reported.
    expect(metaEvidenceOf(judgement({ forwarded: { a1: 'x', b1: {} }, received: ['a1', 'b1'] }), RING, true).omitted).toBe(false);
  });

  it('M (draft 5.3): meta at its caps is 3,911 bytes, within metaEvidenceBytes (4,096)', () => {
    const a = names(16, 'a');
    const forwarded: Record<string, unknown> = {};
    // values: three scalars whose entries are 255, 255 and 254 bytes: 768 with the two commas and the braces.
    const sized = (name: string, bytes: number) => 'v'.repeat(bytes - jsonBytes(name) - 1 - 2);
    forwarded[a[0]!] = sized(a[0]!, 255);
    forwarded[a[1]!] = sized(a[1]!, 255);
    forwarded[a[2]!] = sized(a[2]!, 254);
    for (const name of a.slice(3)) forwarded[name] = 'v';
    // redacted: objects under short names after every `a` name; three tags fill it.
    for (const [i, name] of ['zzzzz1', 'zzzzz2', 'zzzzz3', 'zzzz4'].entries()) forwarded[name] = { pad: 'p'.repeat(1_000 + i) };
    const received = [...a, 'zzzz4', 'zzzzz1', 'zzzzz2', 'zzzzz3'];
    const built = metaEvidenceOf(judgement({ forwarded, received, dropped: 10, wouldDrop: names(17, 'b') }), RING, true);
    expect(jsonBytes(built.meta.values)).toBe(768);
    expect(jsonBytes(built.meta.redacted)).toBe(768);
    expect(built.meta.received).toHaveLength(16);
    expect(built.meta.wouldDrop).toHaveLength(16);
    expect(built.meta.truncated).toBe(true);
    expect(jsonBytes(built.meta)).toBe(3_911);
    expect(jsonBytes(built.meta)).toBeLessThanOrEqual(PERSISTED_LIMITS.metaEvidenceBytes);
  });

  it('hash: keyed under the content key, label mcpack-meta-v1, over the canonical JSON of the forwarded keys (any order); null when none; a value tag uses the facts\' label', () => {
    const forwarded = { b: 2, a: 'x' };
    const expected = keyedDigest(RING, 'mcpack-meta-v1', Buffer.from(canonicalise(forwarded), 'utf8'));
    expect(forwardedMetaHash(RING, forwarded)).toBe(expected);
    expect(forwardedMetaHash(RING, { a: 'x', b: 2 })).toBe(expected);
    expect(expected.startsWith(`hmac-sha384:${RING.active.id}:`)).toBe(true);
    expect(forwardedMetaHash(RING, {})).toBeNull();
    expect(metaValueTag(RING, { a: [1] })).toEqual(truncatedFact(RING, canonicalise({ a: [1] })));
  });
});

// ─── Where `meta` goes, per profile, through the gate and the file store ─────

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const REGION = 'example.com/region';
const SESSION = 'example.com/session-ref';
const OTHER = 'example.com/other';
/** `note` lists two keys (one credential-like), so enforce forwards them and the valid traceparent. */
const META_RULEBOOK = {
  ...RULEBOOK,
  tools: { ...RULEBOOK.tools, note: { needsPlan: false, meta: [{ key: REGION, type: 'string' }, { key: SESSION, type: 'string' }] } },
} as Rulebook;

function gateKeys(): GateKeys {
  return { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) };
}

async function started(options: { mode?: GateMode; profile?: EvidenceProfile; rulebook?: Rulebook } = {}): Promise<{ g: JournalGate; home: JournalHome; keys: GateKeys }> {
  const home = await journalHome('mcpack-meta-');
  roots.push(home.root);
  const keys = gateKeys();
  const g = await startGate(home, {
    keys,
    rulebook: options.rulebook ?? META_RULEBOOK,
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.profile === undefined ? {} : { evidenceProfile: options.profile }),
  });
  open.push(g);
  return { g, home, keys };
}

/** Every evidence record, after the gate stops; the chain and `mcpack journal verify` must pass. */
async function closedRecords(g: JournalGate, home: JournalHome, keys: GateKeys): Promise<CallerEvidenceRecord[]> {
  await g.settled();
  open.splice(open.indexOf(g), 1);
  await g.close();
  const found = await journalEvidence(home, keys);
  expect(found.chain.ok, JSON.stringify(found.chain)).toBe(true);
  expect(found.verifyExit, found.verifyErr).toBe(0);
  return found.records.map((r) => r.record as unknown as CallerEvidenceRecord).filter((r) => 'principalKey' in r);
}

const ruleOf = (r: CallerEvidenceRecord): string => `${r.phase}:${r.rulesFired[0] ?? '-'}`;

describe('MT-6: where `meta` goes, and what each profile keeps (enforce, the file store)', () => {
  it.each(['minimal', 'facts', 'raw'] as const)('%s: a live call\'s authorized record (direct and call_tool), the held record and a stage 2 denied record carry it; no other record; the journal verifies', async (profile) => {
    const { g, home, keys } = await started({ profile });
    const sessionValue = secret();
    const otherValue = secret();
    const callerMeta = { traceparent: TRACEPARENT, [REGION]: 'eu-1', [SESSION]: sessionValue, [OTHER]: otherValue };
    const call = (tool: string, args: Record<string, unknown>) => g.gate.callTool(ALICE, tool, args, signal(), { callerMeta });

    expect(textOf(await call('note', { text: 'hi' }))).toBe('done note');
    expect(textOf(await call('call_tool', { name: 'note', arguments: { text: 'hi' } }))).toBe('done note');
    const plan = JSON.parse(textOf(await call('declare_intent', { goal: 'refunds', tools: ['issue_refund'] }))) as { plan_handle: string };
    const held = JSON.parse(textOf(await call('issue_refund', { invoice_id: 'inv-8', amount: 20_000, plan_handle: plan.plan_handle }))) as { hold_id: string };
    expect(held.hold_id).toMatch(/^hold_/);
    await call('issue_refund', { invoice_id: 'bad', amount: 5, plan_handle: plan.plan_handle });
    await call('nope', {});
    await call('call_tool', { name: 7 });
    await g.gate.scanRefused(ALICE, 'raw');
    await g.decide(BOB, held.hold_id);

    const records = await closedRecords(g, home, keys);
    const withMeta = records.filter((r) => r.meta !== undefined).map(ruleOf).sort();
    const without = records.filter((r) => r.meta === undefined).map(ruleOf).sort();
    if (profile === 'minimal') {
      expect(withMeta).toEqual([]);
    } else {
      expect(withMeta).toEqual(['authorized:quota.reserved', 'authorized:quota.reserved', 'denied:target.pattern', 'held:hold.threshold'].sort());
      expect(without).toEqual(
        ['approval:approval.approved', 'authorized:hold.run', 'completed:hold.completed', 'completed:quota.completed', 'completed:quota.completed', 'denied:call_tool.shape', 'denied:raw_scan.raw', 'denied:tool.unknown', 'plan:-'].sort(),
      );
    }
    // A value appears only under raw, and only a non-credential name's scalar the gate forwarded.
    const text = JSON.stringify(records);
    expect(text).not.toContain(otherValue);
    expect(text).not.toContain(sessionValue);
    if (profile === 'minimal') return;

    const received = [OTHER, REGION, SESSION, 'traceparent'];
    const forwarded = { traceparent: TRACEPARENT, [REGION]: 'eu-1', [SESSION]: sessionValue };
    for (const r of records.filter((x) => x.phase === 'authorized' && x.rulesFired[0] === 'quota.reserved')) {
      expect(r.meta).toEqual({
        received, dropped: 1, hash: forwardedMetaHash(keys.content, forwarded),
        ...(profile === 'raw' ? { values: { [REGION]: 'eu-1', traceparent: TRACEPARENT }, redacted: { [SESSION]: metaValueTag(keys.content, sessionValue) } } : {}),
      });
      expect(r).not.toHaveProperty('cut');
    }
    // Nothing is forwarded on a hold or a refusal: hash null, every key the gate saw dropped.
    for (const r of records.filter((x) => x.phase === 'held' || x.phase === 'denied')) {
      if (r.meta !== undefined) expect(r.meta).toEqual({ received, dropped: 4, hash: null });
    }
  });

  it('no `meta` when the request had no `_meta` or an empty one', async () => {
    const { g, home, keys } = await started();
    await g.gate.callTool(ALICE, 'note', { text: 'a' }, signal());
    await g.gate.callTool(ALICE, 'note', { text: 'b' }, signal(), { callerMeta: {} });
    const records = await closedRecords(g, home, keys);
    expect(records.filter((r) => r.phase === 'authorized')).toHaveLength(2);
    for (const r of records) expect(r, r.phase).not.toHaveProperty('meta');
  });

  it('a held call\'s later records carry none: approval, the run, uncertain and the operator\'s dead_letter', async () => {
    const { g, home, keys } = await started({ profile: 'raw' });
    g.hang('issue_refund');
    const callerMeta = { traceparent: TRACEPARENT, [OTHER]: secret() };
    const plan = await g.planHandle();
    const reply = JSON.parse(textOf(await g.gate.callTool(ALICE, 'issue_refund', { invoice_id: 'inv-7', amount: 12_345, plan_handle: plan }, signal(), { callerMeta }))) as { hold_id: string };
    await g.decide(BOB, reply.hold_id);
    for (let i = 0; i < 400 && (await g.record(reply.hold_id))?.status !== 'uncertain'; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await g.record(reply.hold_id))?.status).toBe('uncertain');
    expect(await g.act(OPS, reply.hold_id, { action: 'settle_done', resultRef: 'ref-1' } as never)).toMatchObject({ ok: true });
    g.release();
    const records = await closedRecords(g, home, keys);
    const phases = records.map((r) => r.phase);
    for (const phase of ['held', 'approval', 'authorized', 'uncertain', 'dead_letter']) expect(phases).toContain(phase);
    expect(records.filter((r) => r.meta !== undefined).map((r) => r.phase)).toEqual(['held']);
  });
});

describe('MT-6: watch mode (the file store)', () => {
  it.each(['minimal', 'facts', 'raw'] as const)('%s: names enforce would drop are in wouldDrop and the forwarded keys hashed; no value under minimal or facts; raw as signed, a credential-like name or an object only as a tag', async (profile) => {
    const { g, home, keys } = await started({ mode: 'watch', profile, rulebook: RULEBOOK });
    const plain = secret();
    const apiKey = secret();
    const nested = secret();
    const callerMeta = { [OTHER]: plain, 'example.com/x-api-key': apiKey, 'example.com/obj': { deep: nested } };
    expect(textOf(await g.gate.callTool(ALICE, 'note', { text: 'hi' }, signal(), { callerMeta }))).toBe('done note');
    const records = await closedRecords(g, home, keys);
    const text = JSON.stringify(records);
    expect(text).not.toContain(apiKey);
    expect(text).not.toContain(nested);
    const authorized = records.find((r) => r.phase === 'authorized')!;
    if (profile === 'minimal') {
      expect(text).not.toContain(plain);
      for (const r of records) expect(r).not.toHaveProperty('meta');
      return;
    }
    const sorted = ['example.com/obj', OTHER, 'example.com/x-api-key'];
    expect(authorized.meta).toEqual({
      received: sorted, dropped: 0, wouldDrop: sorted, hash: forwardedMetaHash(keys.content, callerMeta),
      ...(profile === 'raw'
        ? { values: { [OTHER]: plain }, redacted: { 'example.com/obj': metaValueTag(keys.content, { deep: nested }), 'example.com/x-api-key': metaValueTag(keys.content, apiKey) } }
        : {}),
    });
    if (profile === 'facts') expect(text).not.toContain(plain);
  });

  it('raw: 32 forwarded empty objects keep three tags in name order, the record says cut: [\'meta\'], and the journal verifies its tags', async () => {
    const { g, home, keys } = await started({ mode: 'watch', profile: 'raw', rulebook: RULEBOOK });
    const callerMeta = Object.fromEntries(names(32, 'o').map((n) => [n, {}]));
    await g.gate.callTool(ALICE, 'note', { text: 'hi' }, signal(), { callerMeta });
    const records = await closedRecords(g, home, keys);
    const authorized = records.find((r) => r.phase === 'authorized')!;
    expect(Object.keys(authorized.meta!.redacted!)).toEqual(Object.keys(callerMeta).sort().slice(0, 3));
    expect(authorized.meta!.received).toHaveLength(16);
    expect(authorized.meta!.truncated).toBe(true);
    expect(authorized.cut).toEqual(['meta']);
  });
});

// ─── The writer's checks ──────────────────────────────────────────────────────

describe('MT-6: the writer refuses a malformed `meta` tag, or a `meta` over metaEvidenceBytes (record_invalid)', () => {
  it('a meta hash or redacted tag under another key, a redacted entry that is not a tag, and a meta of 4,097 bytes are refused; a meta of 4,096 bytes and a caller value shaped like a tag are written', async () => {
    const { g, keys } = await started({ profile: 'raw' });
    await g.gate.callTool(ALICE, 'note', { text: 'x' }, signal(), { callerMeta: { [REGION]: 'eu-1' } });
    await g.settled();
    let base: CallerEvidenceRecord | undefined;
    for await (const [, entry] of g.store.scan('evidence/')) {
      const r = entry.value as CallerEvidenceRecord;
      if (r.phase === 'authorized') base = r;
    }
    expect(base!.meta!.hash).not.toBeNull();
    let n = 0;
    const commit = (meta: unknown) => {
      const record = { ...base!, decisionId: `dec_${String((n += 1)).padStart(22, 'M')}`, meta, v: 0, seq: 0, prev: UNCHAINED, evidenceSeq: 0, evidencePrev: UNCHAINED, hash: UNCHAINED } as unknown as CallerEvidenceRecord;
      return g.store.commit(withRecords({ put: {} }, { evidence: [record] }));
    };
    const other = ring(key('c9'));
    const goodHash = base!.meta!.hash as KeyedDigest;
    const tagOf = (value: unknown) => metaValueTag(keys.content, value);
    expect(await commit({ received: [], dropped: 0, hash: forwardedMetaHash(other, { a: 1 }) })).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(await commit({ received: [], dropped: 0, hash: goodHash, redacted: { a: metaValueTag(other, {}) } })).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(await commit({ received: [], dropped: 0, hash: goodHash, redacted: { a: 'not a tag' } })).toEqual({ ok: false, conflict: 'record_invalid' });
    // `values` holds caller scalars only: nothing in it is read as a tag.
    expect(await commit({ received: [], dropped: 0, hash: goodHash, values: { a: forwardedMetaHash(other, { a: 1 }) } })).toEqual({ ok: true });
    // A caller's TruncatedFact-shaped object, as the gate writes it: a tag of itself.
    expect(await commit({ received: [], dropped: 0, hash: goodHash, redacted: { a: tagOf({ truncated: true, hash: goodHash, bytes: 1 }) } })).toEqual({ ok: true });
    // The size guard: JSON.stringify(meta) of 4,096 bytes is written, 4,097 refused.
    const padTo = (bytes: number) => {
      const meta = { received: [], dropped: 0, hash: goodHash, values: { p: '' } };
      meta.values.p = 'v'.repeat(bytes - jsonBytes(meta));
      expect(jsonBytes(meta)).toBe(bytes);
      return meta;
    };
    expect(await commit(padTo(PERSISTED_LIMITS.metaEvidenceBytes))).toEqual({ ok: true });
    expect(await commit(padTo(PERSISTED_LIMITS.metaEvidenceBytes + 1))).toEqual({ ok: false, conflict: 'record_invalid' });
  });
});

// ─── Watch's 'record' prediction with `meta` ────────────────────────────────

describe("watch's 'record' prediction carries enforce's view of the keys (draft 5.3; plan check m20)", () => {
  const TOOLS = [{ name: 'big', inputSchema: { type: 'object' as const, properties: { note: { type: 'string' } } } }];
  const RB = normaliseRulebook({ version: 1, tools: { big: { needsPlan: false } }, planApproverRole: 'lead', planCaps: {} } as Rulebook, {
    tools: TOOLS, roles: { owner: { tools: '*' }, lead: { tools: '*' } }, mode: 'enforce', keys: true, warn: () => undefined,
  });
  const HASH = policyHash(RB);
  const NO_PLANS: PlanLookup = { check: () => ({ ok: false, hint: 'invalid', rule: 'plan.unknown' }) };
  const PRINCIPAL: Principal = testPrincipal({ subject: 'p' });
  /** An unlisted key: enforce drops it (hash null), watch forwards it (a hash, and the name in wouldDrop). */
  const KEY_META = { 'example.com/k': 'v' };

  const run = async (mode: GateMode, n: number, meta: Record<string, unknown> | undefined) => {
    const now = Date.UTC(2026, 11, 16, 9);
    const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => now }) });
    const quotas = createQuotas({ store: memory, contentKey: () => RING, rulebook: RB, policyHash: HASH, now: () => now, evidence: { profile: 'raw', facts: () => null } });
    const dispatched: StagedCall[] = [];
    const pipeline = createPipeline({
      mode, schemas: new Map([['big', TOOLS[0]!.inputSchema as StrictSchema]]), isVisible: () => true, rulebook: RB, policyHash: HASH, plans: NO_PLANS,
      now: () => now, clockRefuses: () => false, hooks: quotas.hooks,
      dispatch: async (call): Promise<CallToolResult> => {
        dispatched.push(call);
        return { content: [{ type: 'text', text: 'ran' }] };
      },
    });
    const outcome = await pipeline({
      decisionId: 'dec_AAAAAAAAAAAAAAAAAAAAAA', principal: PRINCIPAL, role: 'owner', tool: 'big', args: { note: 'n'.repeat(n) }, signal: signal(),
      ...(meta === undefined ? {} : { meta: judgeCallerMeta(meta, RB.tools['big'], mode) }),
    });
    let record: CallerEvidenceRecord | undefined;
    for await (const [, entry] of memory.scan('evidence/')) if ((entry.value as CallerEvidenceRecord).phase === 'authorized') record = entry.value as CallerEvidenceRecord;
    return { outcome, record, dispatched };
  };

  it('a call one byte over enforce\'s fit because of its meta: enforce refuses it, watch forwards it with wouldBe record; at the fit, watch\'s own larger meta is cut and carries no wouldBe', async () => {
    // The largest note enforce runs with the key in its _meta.
    let lo = 1_000;
    let hi = 20_000;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if ((await run('enforce', mid, KEY_META)).outcome.outcome === 'allow') lo = mid;
      else hi = mid - 1;
    }
    const n = lo;
    expect((await run('enforce', n + 1, KEY_META)).outcome).toMatchObject({ outcome: 'deny' });
    // Without the _meta, the same arguments fit: the refusal is the meta's.
    expect((await run('enforce', n + 1, undefined)).outcome).toMatchObject({ outcome: 'allow' });
    const enforceRecord = (await run('enforce', n, KEY_META)).record!;
    expect(enforceRecord.meta).toMatchObject({ dropped: 1, hash: null });

    const over = await run('watch', n + 1, KEY_META);
    expect(over.outcome).toMatchObject({ outcome: 'allow' });
    expect(over.dispatched).toHaveLength(1);
    expect(over.record!.wouldBe).toEqual({ outcome: 'deny', stage: 'record' });

    // At the fit, watch's own record (a hash of the forwarded key, the name in wouldDrop, its value under raw) is the
    // larger: it is fitted by its own steps, meta first, and carries no wouldBe.
    const fit = await run('watch', n, KEY_META);
    expect(fit.dispatched).toHaveLength(1);
    expect(fit.record).not.toHaveProperty('wouldBe');
    expect(fit.record!.cut).toContain('meta');
    expect(fit.record!.meta!.hash).not.toBeNull();
    expect(recordBytesOf(evidenceKey(fit.record!), fit.record!)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
  });
});
