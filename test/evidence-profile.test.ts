/**
 * The evidence profile (19-05; ADR-004 decision 7; board decision 14;
 * 19-FORMAT-DRAFT §3.2): `minimal` writes keyed hashes only, `facts` (the
 * default) the rulebook's declared facts, `raw` the facts and the arguments.
 * Facts are the hold view's, bounded by its truncation rule.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { truncatedFact } from '../src/approver/hold-view.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import type { StrictSchema } from '../src/canonical.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { callFacts, DEFAULT_EVIDENCE_PROFILE, rawArgs, withEvidenceProfile } from '../src/evidence/profile.js';
import type { EvidenceProfile } from '../src/evidence/profile.js';
import { createGate } from '../src/gate.js';
import { holdKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { keyCheckValue } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { LoadedKey, LoadedKeyRing } from '../src/keys/provider.js';
import { CallMemo } from '../src/pipeline/stages.js';
import type { StagedCall } from '../src/pipeline/stages.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { buildCallerEvidence, buildClockEvidence, evidenceKey, recordBytesOf, UNCHAINED, withRecords } from '../src/state/records.js';
import type { CallerEvidenceRecord, EvidenceRecord, KeyedDigest, TruncatedFact } from '../src/state/store.js';
import { testPrincipal } from './support/gate-harness.js';

type Json = Record<string, unknown>;
const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;
const json = (result: CallToolResult): Json => JSON.parse(textOf(result)) as Json;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function ring(id: string): LoadedKeyRing {
  const key = new Uint8Array(randomBytes(32));
  const active: LoadedKey = Object.freeze({ id, key, checkValue: keyCheckValue(key) });
  return Object.freeze({ active, retired: Object.freeze([]), byId: (k: string) => (k === id ? active : undefined) });
}

const person = (subject: string): Principal =>
  testPrincipal({ kind: 'verified', issuer: 'https://issuer.test.invalid', subject, clientId: `${subject}-app`, tenant: 'corp/t1' });
const ALICE = person('person-a');
const BOB = person('person-b');
const ROLE_OF: Readonly<Record<string, string>> = { 'person-a': 'agent', 'person-b': 'finance' };

const SCHEMAS: Record<string, StrictSchema> = {
  issue_refund: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, amount: { type: 'integer' }, note: { type: 'string' } },
    required: ['invoice_id', 'amount'],
  },
  send_email: { type: 'object', properties: { to: { type: 'array', items: { type: 'string' } }, body: { type: 'string' } }, required: ['to'] },
  note: { type: 'object', properties: { text: { type: 'string' } } },
};
const NAMES = Object.keys(SCHEMAS);
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    issue_refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: { approvalThreshold: 10_000, approverRole: 'finance' },
      denyIf: [{ id: 'refund.too_large', arg: '/amount', op: 'gt', value: 1_000_000 }],
    },
    send_email: { needsPlan: false, effect: 'notify', target: { arg: '/to', each: true, canonicalise: [], pattern: '^[a-z0-9.]+@[a-z.]+$' } },
    note: { needsPlan: false },
  },
  planApproverRole: 'finance',
  planCaps: { '*': { tools: { issue_refund: { calls: 20, measure: 5_000_000 } }, maxExpiresInSeconds: 86_400 } },
};
const ROLES = { agent: { tools: ['issue_refund', 'send_email', 'note'] }, finance: { tools: ['note'] } };

function fixture(profile: EvidenceProfile | undefined) {
  const tools: BuildToolDefinition[] = NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'], handler: () => `done ${name}` }));
  const { backend, toolDefinitions } = createBuildBackend(tools);
  const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  cleanups.push(() => engine.destroy());
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => Date.UTC(2026, 11, 9, 9) }) });
  const content = ring('c1');
  const principal = ring('p1');
  const request = ring('r1');
  const gate = createGate({
    mode: 'enforce',
    engine, roles, roleOf: (p) => ROLE_OF[p.subject], backend, toolNames: new Set(NAMES), serverInfo: { name: 'profile', version: '0' },
    schemas: new Map(Object.entries(SCHEMAS)), rulebook: rb, policyHash: policyHash(rb), store: memory,
    contentKey: () => content, principalKey: () => principal, requestKey: () => request, holdSweepMs: 0,
    ...(profile === undefined ? {} : { evidenceProfile: profile }),
  });
  cleanups.push(() => gate.destroy());
  const signal = new AbortController().signal;
  const call = (who: Principal, tool: string, args: Json) => gate.callTool(who, tool, args, signal);
  return {
    gate,
    content,
    call,
    async run(): Promise<{ readonly holdId: string }> {
      const plan = json(await call(ALICE, 'declare_intent', { goal: 'refunds', tools: ['issue_refund'] }));
      const handle = plan.plan_handle as string;
      expect(textOf(await call(ALICE, 'issue_refund', { invoice_id: 'inv-7', amount: 500, note: 'small', plan_handle: handle }))).toBe('done issue_refund');
      const held = json(await call(ALICE, 'issue_refund', { invoice_id: 'inv-8', amount: 20_000, note: 'big', plan_handle: handle }));
      expect(held.status).toBe('held');
      await call(ALICE, 'issue_refund', { invoice_id: 'inv-9', amount: 2_000_000, note: 'huge', plan_handle: handle });
      const hold = (await memory.get<CallHoldRecord>(holdKeyOf(content, held.hold_id as string)))!.value;
      await gate.approvals.decide(BOB, held.hold_id as string, { decision: 'deny', statementDigest: hold.statementDigest });
      return { holdId: held.hold_id as string };
    },
    async records(): Promise<CallerEvidenceRecord[]> {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of memory.scan('evidence/')) if ('principalKey' in (entry.value as object)) out.push(entry.value as CallerEvidenceRecord);
      return out;
    },
  };
}

const SMALL = { measure: 500, unit: 'USD cents', effect: 'refund', target: 'inv-7', mixedScript: false, nonAscii: false };

/** A record as text, without its random IDs: one can spell a short value such as `big`. */
const withoutIds = (record: unknown): string => JSON.stringify(record).replace(/\b(dec|plan|hold)_[A-Za-z0-9_-]{22,}/g, '$1_X');

describe('EVD-7: what each profile writes', () => {
  it('EVD-7: under minimal there are no facts and no args; under facts the declared facts and no args; under raw the facts and the args', async () => {
    const seen: Record<string, CallerEvidenceRecord[]> = {};
    for (const profile of ['minimal', 'facts', 'raw'] as const) {
      const f = fixture(profile);
      await f.run();
      seen[profile] = await f.records();
      const phases = seen[profile]!.map((e) => e.phase).sort();
      expect(phases, profile).toEqual(['approval', 'authorized', 'completed', 'denied', 'held', 'plan']);
    }
    const find = (profile: string, phase: string) => seen[profile]!.find((e) => e.phase === phase)!;

    // minimal: keyed hashes only; nothing derived from the arguments in clear.
    for (const e of seen.minimal!) {
      expect(e.facts, e.phase).toBeNull();
      expect(e, e.phase).not.toHaveProperty('args');
      const text = withoutIds(e);
      for (const value of ['inv-7', 'inv-8', 'inv-9', 'small', 'big', 'huge', 'refunds']) expect(text, `${e.phase} ${value}`).not.toContain(value);
    }
    // facts: the declared facts, never the arguments themselves.
    expect(find('facts', 'authorized').facts).toMatchObject(SMALL);
    expect(find('facts', 'completed').facts).toMatchObject(SMALL);
    expect(find('facts', 'held').facts).toMatchObject({ measure: 20_000, target: 'inv-8', effect: 'refund' });
    expect(find('facts', 'approval').facts).toMatchObject({ measure: 20_000, target: 'inv-8' });
    expect(find('facts', 'denied').facts).toMatchObject({ measure: 2_000_000, target: 'inv-9' });
    expect(find('facts', 'plan').facts).toBeNull();
    for (const e of seen.facts!) {
      expect(e, e.phase).not.toHaveProperty('args');
      for (const value of ['small', 'big', 'huge', 'refunds']) expect(withoutIds(e), `${e.phase} ${value}`).not.toContain(value);
    }
    // raw: the facts and a canonical copy of the arguments on the records that decide a call; none on outcome records.
    expect(find('raw', 'authorized')).toMatchObject({ facts: SMALL, args: { amount: 500, invoice_id: 'inv-7', note: 'small' } });
    expect(find('raw', 'held')).toMatchObject({ args: { amount: 20_000, invoice_id: 'inv-8', note: 'big' } });
    expect(find('raw', 'denied')).toMatchObject({ args: { amount: 2_000_000, invoice_id: 'inv-9', note: 'huge' } });
    expect(find('raw', 'plan')).toMatchObject({ args: { goal: 'refunds', tools: ['issue_refund'] } });
    for (const phase of ['completed', 'approval']) expect(find('raw', phase)).not.toHaveProperty('args');
    // The same argument hashes under every profile's key; the default is facts.
    expect(DEFAULT_EVIDENCE_PROFILE).toBe('facts');
    const f = fixture(undefined);
    await f.run();
    expect((await f.records()).find((e) => e.phase === 'authorized')!.facts).toMatchObject(SMALL);
  });

  it('EVD-7: the store applies the profile to every caller record whoever wrote it; gate records pass unchanged', async () => {
    const base = {
      ts: 1, decisionId: 'dec_1', policyHash: UNCHAINED, principalKey: `hmac-sha384:p1:${'a'.repeat(96)}` as KeyedDigest, role: 'agent',
      tool: 'note', argHash: null, outcome: 'allow', rulesFired: [], planId: null, holdId: null,
    } as const;
    const written = async (profile: EvidenceProfile): Promise<EvidenceRecord[]> => {
      const memory = createMemoryStateStore();
      const store = withEvidenceProfile(memory, profile);
      expect((store as { clock?: unknown }).clock).toBe(memory.clock);
      const records = [
        buildCallerEvidence({ ...base, phase: 'authorized', facts: { target: 'x' }, args: { a: 1 } }),
        buildCallerEvidence({ ...base, decisionId: 'dec_2', phase: 'completed', facts: { target: 'x' } }),
        buildCallerEvidence({ ...base, decisionId: 'dec_3', phase: 'completed', facts: null }),
        buildClockEvidence({ clock: { event: 'raised', wall: 1, highWater: 9_000, stepMs: 8_999 }, policyHash: UNCHAINED }),
      ];
      expect(await store.commit(withRecords({ put: {} }, { evidence: records }))).toEqual({ ok: true });
      const out: EvidenceRecord[] = [];
      for await (const [, entry] of memory.scan('evidence/')) out.push(entry.value as EvidenceRecord);
      return out;
    };
    const summary = (records: EvidenceRecord[]) =>
      records.map((e) => ('principalKey' in e ? [e.decisionId, e.facts, 'args' in e] : [e.phase])).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(summary(await written('minimal'))).toEqual([['clock'], ['dec_1', null, false], ['dec_2', null, false], ['dec_3', null, false]]);
    expect(summary(await written('facts'))).toEqual([['clock'], ['dec_1', { target: 'x' }, false], ['dec_2', { target: 'x' }, false], ['dec_3', null, false]]);
    expect(summary(await written('raw'))).toEqual([['clock'], ['dec_1', { target: 'x' }, true], ['dec_2', { target: 'x' }, false], ['dec_3', null, false]]);
    // Raw is the store itself.
    const memory = createMemoryStateStore();
    expect(withEvidenceProfile(memory, 'raw')).toBe(memory);
  });

  it('21A-23 (MT-6): the store applies meta\'s profile to every caller record: none under minimal, names and counts under facts, values and redacted only under raw', async () => {
    const tag = { truncated: true as const, hash: `hmac-sha384:c1:${'b'.repeat(96)}` as KeyedDigest, bytes: 12 };
    const meta = { received: ['a', 'b', 'c'], dropped: 1, wouldDrop: ['c'], hash: `hmac-sha384:c1:${'a'.repeat(96)}` as KeyedDigest, values: { a: 'x' }, redacted: { b: tag }, truncated: true as const };
    const written = async (profile: EvidenceProfile): Promise<Record<string, unknown> | undefined> => {
      const memory = createMemoryStateStore();
      const record = buildCallerEvidence({
        ts: 1, decisionId: 'dec_m', policyHash: UNCHAINED, principalKey: `hmac-sha384:p1:${'a'.repeat(96)}` as KeyedDigest, role: 'agent',
        tool: 'note', argHash: null, outcome: 'allow', rulesFired: [], planId: null, holdId: null, phase: 'authorized', facts: null, meta,
      });
      expect(await withEvidenceProfile(memory, profile).commit(withRecords({ put: {} }, { evidence: [record] }))).toEqual({ ok: true });
      let found: CallerEvidenceRecord | undefined;
      for await (const [, entry] of memory.scan('evidence/')) found = entry.value as CallerEvidenceRecord;
      return found!.meta as Record<string, unknown> | undefined;
    };
    expect(await written('minimal')).toBeUndefined();
    expect(await written('facts')).toEqual({ received: meta.received, dropped: 1, wouldDrop: meta.wouldDrop, hash: meta.hash, truncated: true });
    expect(await written('raw')).toEqual(meta);
  });

  it('EVD-7: the profile is the manifest\'s evidence.profile; facts when the manifest leaves it out or there is no manifest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpack-evd7-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const tools: BuildToolDefinition[] = [{ name: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, handler: () => 'ok' }];
    const serverInfo = { name: 'p', version: '1' };
    /** A sealed manifest: the build tools pinned under 'local', the profile as given (or left out). */
    const manifest = (profile: EvidenceProfile | undefined) => {
      const file = join(dir, `manifest-${profile ?? 'default'}.json`);
      writeFileSync(file, JSON.stringify({
        mcpackManifest: 1, deployment: { id: 'evd7', generation: 1 }, ...(profile === undefined ? {} : { evidence: { profile } }),
        hooks: {}, rulebook: null, tools: createBuildBackend(tools).toolDefinitions.map((tool) => manifestToolEntry(tool, 'local')),
      }));
      return { file, hash: loadManifest(file).hash };
    };
    const expected: Record<string, { facts: unknown; args: boolean }> = {
      minimal: { facts: null, args: false }, facts: { facts: {}, args: false }, raw: { facts: {}, args: true }, default: { facts: {}, args: false },
    };
    for (const profile of ['minimal', 'facts', 'raw', undefined] as const) {
      const store = createMemoryStateStore();
      const assembled = await startAssembled(assemble({ allowAll: true, manifest: manifest(profile) }, { ...createBuildBackend(tools), serverInfo, store }));
      cleanups.push(() => servingSurface(assembled).handle.destroy());
      expect(assembled.evidenceProfile).toBe(profile ?? DEFAULT_EVIDENCE_PROFILE);
      expect(textOf(await assembled.gate.callTool(assembled.stdioPrincipal, 'echo', { text: 'kept' }, new AbortController().signal))).toBe('ok');
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of store.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
      const authorized = out.find((e) => e.phase === 'authorized')!;
      const want = expected[profile ?? 'default']!;
      expect(authorized.facts, profile).toEqual(want.facts);
      expect('args' in authorized, profile).toBe(want.args);
      if (want.args) expect(authorized.args).toEqual({ text: 'kept' });
    }
    // No manifest: the default.
    const plain = assemble({ allowAll: true }, { ...createBuildBackend(tools), serverInfo });
    cleanups.push(() => servingSurface(plain).handle.destroy());
    expect(plain.evidenceProfile).toBe('facts');
  });
});

describe('EVD-7: facts are the hold view\'s, bounded by its truncation rule (ADR-001 §4.6; T-S2)', () => {
  const content = ring('c1');
  const rules = (() => {
    const toolDefinitions = NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'] }));
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    return normaliseRulebook(
      { ...RULEBOOK, tools: { ...RULEBOOK.tools, note: { needsPlan: false, effect: `long ${'e'.repeat(2_000)}` } } },
      { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined },
    ).tools;
  })();
  const staged = (tool: string, args: Json, usage?: StagedCall['usage']): StagedCall =>
    Object.freeze({
      decisionId: 'dec_1', principal: ALICE, role: 'agent', tool, args, canonicalArgs: canonicalise(args), measure: 1, plan: undefined, now: 1,
      operationId: 'dec_1', memo: new CallMemo(), ...(usage === undefined ? {} : { usage }),
    });
  const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

  it('EVD-7: facts that fit are kept as the hold view computes them', () => {
    expect(callFacts(rules.send_email, staged('send_email', { to: ['a@b.c', 'd@e.f'] }), content)).toEqual({
      effect: 'notify', 'target.0': 'a@b.c', 'target.1': 'd@e.f', mixedScript: false, nonAscii: false,
    });
    expect(callFacts(undefined, staged('echo', { a: 1 }), content)).toEqual({});
    // A target that can't be read: no facts.
    expect(callFacts(rules.send_email, staged('send_email', { to: 'not-a-list' }), content)).toBeNull();
  });

  it('EVD-7: a long string fact is shortened to its TruncatedFact; facts stay within 1 KiB', () => {
    const facts = callFacts(rules.note, staged('note', { text: 'x' }, {}), content)!;
    expect(bytes(facts)).toBeLessThanOrEqual(PERSISTED_LIMITS.factsBytes);
    expect(facts.effect).toEqual(truncatedFact(content, `long ${'e'.repeat(2_000)}`));
    expect((facts.effect as TruncatedFact).bytes).toBe(2_005);
    expect(facts.cumulative).toBe(1);
  });

  it('EVD-7: an each target too large for 1 KiB becomes one TruncatedFact of its elements, in order, and the call still runs', async () => {
    const to = Array.from({ length: 130 }, (_, i) => `user${i}@example.com`);
    const facts = callFacts(rules.send_email, staged('send_email', { to }), content)!;
    expect(bytes(facts)).toBeLessThanOrEqual(PERSISTED_LIMITS.factsBytes);
    expect(facts).toEqual({ effect: 'notify', mixedScript: false, nonAscii: false, target: truncatedFact(content, canonicalise(to)) });
    expect(Object.keys(facts).filter((k) => k.startsWith('target.'))).toEqual([]);
    // Through the gate: the call runs, and its records carry the bounded facts.
    const f = fixture('facts');
    expect(textOf(await f.call(ALICE, 'send_email', { to }))).toBe('done send_email');
    const authorized = (await f.records()).find((e) => e.phase === 'authorized')!;
    expect(authorized.facts!.target).toEqual(truncatedFact(f.content, canonicalise(to)));
    expect(bytes(authorized.facts)).toBeLessThanOrEqual(PERSISTED_LIMITS.factsBytes);
  });

  it('EVD-7: under raw, arguments that would push a record past 16 KiB refuse the call before it runs (T-S2)', async () => {
    const f = fixture('raw');
    const big = 'b'.repeat(PERSISTED_LIMITS.recordBytes);
    const answer = await f.call(ALICE, 'send_email', { to: ['a@b.c'], body: big });
    expect(answer.isError).toBe(true);
    expect(textOf(answer)).toMatch(/^Refused\. \(decision dec_/);
    const records = await f.records();
    // The refusal still leaves its record: written again without the arguments, which don't fit (T-S2).
    expect(records.some((e) => e.phase === 'authorized')).toBe(false);
    const denied = records.find((e) => e.phase === 'denied')!;
    expect(denied).toMatchObject({ rulesFired: ['record_too_large'], tool: 'send_email' });
    expect(denied).not.toHaveProperty('args');
    expect(JSON.stringify(records)).not.toContain('bbbbbbbb');
    // Under facts the same call runs: the body was never going to be stored.
    expect(textOf(await fixture('facts').call(ALICE, 'send_email', { to: ['a@b.c'], body: big }))).toBe('done send_email');
    expect(rawArgs({ canonicalArgs: '{"a":1}' })).toEqual({ a: 1 });
  });

  it('21A-07a: under raw an enforce call is written whole up to 16,384 bytes and refused at 16,385, byte by byte; the refusal leaves a denied record with no arguments, marked cut', async () => {
    const authorizedOf = async (f: ReturnType<typeof fixture>) => (await f.records()).find((e) => e.phase === 'authorized');
    const send = (f: ReturnType<typeof fixture>, n: number) => f.call(ALICE, 'send_email', { to: ['a@b.c'], body: 'b'.repeat(n) });
    // The record grows one byte for each character of the body: calibrate on a small one.
    const probe = fixture('raw');
    await send(probe, 100);
    const small = (await authorizedOf(probe))!;
    const fit = 100 + PERSISTED_LIMITS.recordBytes - recordBytesOf(evidenceKey(small), small);
    for (const n of [fit - 1, fit]) {
      const f = fixture('raw');
      expect(textOf(await send(f, n))).toBe('done send_email');
      const authorized = (await authorizedOf(f))!;
      expect(recordBytesOf(evidenceKey(authorized), authorized)).toBe(n === fit ? PERSISTED_LIMITS.recordBytes : PERSISTED_LIMITS.recordBytes - 1);
      expect(authorized).toHaveProperty('args');
      expect(authorized).not.toHaveProperty('cut');
    }
    const over = fixture('raw');
    const answer = await send(over, fit + 1);
    expect(textOf(answer)).toMatch(/^Refused\. \(decision dec_/);
    const records = await over.records();
    expect(records.some((e) => e.phase === 'authorized')).toBe(false);
    const denied = records.find((e) => e.phase === 'denied')!;
    expect(denied).toMatchObject({ rulesFired: ['record_too_large'], cut: ['args'] });
    // Its arguments are in no record.
    expect(JSON.stringify(records)).not.toContain('bbbbbbbb');
  });

  it('21A-07a: under facts (the default) the same call is never cut: the profile drops the arguments before the record is measured', async () => {
    const f = fixture('facts');
    expect(textOf(await f.call(ALICE, 'send_email', { to: ['a@b.c'], body: 'b'.repeat(20_000) }))).toBe('done send_email');
    for (const record of await f.records()) expect(record).not.toHaveProperty('cut');
  });
});
