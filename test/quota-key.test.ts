/**
 * `Principal.budgetKey` is renamed `quotaKey` (plan 20-14a; contracts draft
 * §8.1, B-20-1). A journal written before the rename keeps working: its held
 * calls run, HoldView reads its call and plan holds, and a principal-key
 * switch recomputes their pseudonyms. A sealed principal that fails draft
 * §7's check when read back fails closed.
 *
 * Two journals from before the rename:
 * - `test/fixtures/pre-quota-key/journal.json`, written by the code at
 *   c6c6c96, the phase branch before 20-14a (`generate.ts` beside it);
 * - one made here: the gate holds the calls, then each sealed request is
 *   sealed again through the hold store's own `sealRequest` with its
 *   principal as the code before the rename wrote it (`budgetKey`, no
 *   `quotaKey`), so the test makes the old shape whatever the code writes.
 *
 * In process, over a real file store (`test/support/journal-gate.ts`), with
 * the gate's time on an injected clock.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { OAuthError } from '@modelcontextprotocol/server';
import type { Principal } from '../src/contracts.js';
import { open, sealAd } from '../src/crypto/seal.js';
import { createHoldStore, holdKeyOf, readStoredPrincipal, requestKeyOf, storedPrincipalFields } from '../src/holds/hold-store.js';
import { snapshotIdentityConfig } from '../src/identity/config.js';
import { admitPrincipal } from '../src/identity/limits.js';
import { createIdentityRuntime } from '../src/identity/resolver.js';
import { JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { keyCheckValue } from '../src/keys/provider.js';
import type { LoadedKey } from '../src/keys/provider.js';
import { principalDigest, requesterOf } from '../src/plans/plan-store.js';
import type { PlanHoldRecord } from '../src/plans/plan-store.js';
import { ALICE, BOB, journalEvidence, journalHome, json, key, OPS, ring, startGate } from './support/journal-gate.js';
import type { GateKeys, JournalGate, JournalHome } from './support/journal-gate.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP } from './support/identity-kit.js';

const homes: JournalHome[] = [];
afterAll(async () => {
  for (const h of homes) await rm(h.root, { recursive: true, force: true });
});

async function home(): Promise<JournalHome> {
  const h = await journalHome('mcpack-qk-');
  homes.push(h);
  return h;
}

const freshKeys = (): GateKeys => ({ content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) });

/** A principal's fields as a sealed request stores them. */
type Fields = Record<string, unknown>;

/** A principal as the code before the rename sealed it: its quota key under `budgetKey`, and no `quotaKey`. */
function preRename(principal: Fields): Fields {
  const { quotaKey, budgetKey, ...rest } = principal;
  return { ...rest, budgetKey: quotaKey ?? budgetKey };
}

/** A hold's sealed request, opened under its associated data, with the request's version and the hold's content hash. */
async function sealedRequest(store: FileStateStore, keys: GateKeys, holdId: string): Promise<{ readonly version: number; readonly contentHash: string; readonly request: Fields }> {
  const holdKey = holdKeyOf(keys.content, holdId);
  const { contentHash } = (await store.get<{ contentHash: string }>(holdKey, { fresh: true }))!.value;
  const found = (await store.get<string>(requestKeyOf(holdKey), { fresh: true }))!;
  const request = JSON.parse(Buffer.from(open(keys.request, found.value, sealAd('request', holdId, contentHash))).toString('utf8')) as Fields;
  return { version: found.version, contentHash, request };
}

/** Seal a hold's request again with its principal changed, through the hold store's own `sealRequest`, as only the key holder could. */
async function resealPrincipal(g: JournalGate, holdId: string, change: (principal: Fields) => Fields): Promise<void> {
  const { version, contentHash, request } = await sealedRequest(g.store, g.keys, holdId);
  const holds = createHoldStore({
    store: g.store,
    contentKey: () => g.keys.content,
    principalKey: () => g.keys.principal,
    requestKey: () => g.keys.request,
    now: () => g.store.clock.now(),
  });
  const next = { ...request, principal: change(request['principal'] as Fields) };
  const sealed = await holds.sealRequest(holdId, contentHash, Buffer.from(JSON.stringify(next), 'utf8'));
  const at = requestKeyOf(holdKeyOf(g.keys.content, holdId));
  expect(await g.store.commit({ expect: { [at]: version }, put: { [at]: sealed } })).toEqual({ ok: true });
}

/** ALICE declares a plan of 25 calls, over the plan cap of 20: it is held for `finance`, the tool's approver role (D-18-33). */
async function planHold(g: JournalGate): Promise<string> {
  const reply = json(await g.call(ALICE, 'declare_intent', { goal: 'refund a batch', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 25 } } }));
  expect(reply.status).toBe('held');
  return reply.hold_id as string;
}

/** A journal from before the rename: two calls held above the threshold, `run` and `pending`, and a plan hold. */
interface OldJournal {
  readonly home: JournalHome;
  readonly keys: GateKeys;
  readonly run: string;
  readonly pending: string;
  readonly plan: string;
}

/** A journal as main wrote it before the rename, made here (above). */
async function generatedOldJournal(): Promise<OldJournal> {
  const h = await home();
  const keys = freshKeys();
  const g = await startGate(h, { keys });
  const handle = await g.planHandle();
  const run = await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: handle });
  const pending = await g.held('issue_refund', { invoice_id: 'inv-2', amount: 16_000, plan_handle: handle });
  const plan = await planHold(g);
  for (const holdId of [run, pending, plan]) await resealPrincipal(g, holdId, preRename);
  await g.close();
  return { home: h, keys, run, pending, plan };
}

interface Fixture {
  readonly clock: number;
  readonly keys: Readonly<Record<'content' | 'principal' | 'request', { readonly id: string; readonly key: string }>>;
  readonly holds: { readonly run: string; readonly pending: string; readonly plan: string };
  readonly journal: readonly string[];
}

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/pre-quota-key/journal.json', import.meta.url), 'utf8')) as Fixture;

function loadedKey(stored: { readonly id: string; readonly key: string }): LoadedKey {
  const bytes = new Uint8Array(Buffer.from(stored.key, 'base64url'));
  return Object.freeze({ id: stored.id, key: bytes, checkValue: keyCheckValue(bytes) });
}

/** The journal the code at c6c6c96 wrote, in a new home, at its clock, with its keys. */
async function committedOldJournal(): Promise<OldJournal> {
  const h = await home();
  writeFileSync(join(h.dir, JOURNAL_FILE), Buffer.from(FIXTURE.journal.join(''), 'base64'), { mode: 0o600 });
  h.clock.t = FIXTURE.clock;
  const keys: GateKeys = {
    content: ring(loadedKey(FIXTURE.keys.content)),
    principal: ring(loadedKey(FIXTURE.keys.principal)),
    request: ring(loadedKey(FIXTURE.keys.request)),
  };
  return { home: h, keys, ...FIXTURE.holds };
}

/**
 * Draft §8.1's test, on a journal from before the rename: it restarts,
 * HoldView reads the call hold and the plan hold, the held call (a `v: 1` hold on a `v: 1` plan since 21A-16a and
 * 21A-16b) is decided and ends at its plan check (`plan.legacy`: the legacy pass, which serve.ts runs at a start and this
 * harness doesn't, would have ended it first; the next test runs it), then a principal-key switch recomputes both stored
 * requests' pseudonyms, and both are still decided under the new key.
 */
async function restartRunAndSwitch(old: OldJournal, v1: boolean): Promise<void> {
  /** What deciding the call hold answers: a pre-21A hold's `v: 1` plan is refused at the run (`plan.legacy`); one made here runs. */
  const answer = v1 ? ({ ok: true, status: 'refused', refusal: 'plan_expired' } as const) : ({ ok: true, status: 'executing' } as const);
  const ran = (id: string, amount: number) => (v1 ? [] : [{ tool: 'issue_refund', args: { invoice_id: id, amount } }]);
  const { home: h, keys, run, pending, plan } = old;
  let g = await startGate(h, { keys });
  // What the journal holds: each sealed principal names budgetKey, and no quotaKey.
  for (const holdId of [run, pending, plan]) {
    const principal = (await sealedRequest(g.store, keys, holdId)).request['principal'] as Fields;
    expect(typeof principal['budgetKey']).toBe('string');
    expect(principal).not.toHaveProperty('quotaKey');
  }

  // HoldView opens both requests: the requester, the call's request, and the statement, verified against its digest.
  const callView = (await g.gate.approvals.get(BOB, run))!;
  expect(callView).toMatchObject({ kind: 'call', status: 'pending', requester: requesterOf(ALICE), request: { tool: 'issue_refund', args: { invoice_id: 'inv-1', amount: 15_000 } } });
  expect(callView.statement).toBeDefined();
  const planView = (await g.gate.approvals.get(BOB, plan))!;
  expect(planView).toMatchObject({ kind: 'plan', status: 'pending', requester: requesterOf(ALICE) });
  expect(planView.statement).toBeDefined();

  // The held call is read and decided under the caller its sealed request names. It is a pre-21A (`v: 1`) hold on a
  // `v: 1` plan: its run ends at the plan check, `plan.legacy`, and nothing runs (21A-16b; draft 4). Its own rules
  // check would end it `rules.other_hold` (21A-16a), which a `v: 2` plan the pass left alone would reach.
  expect(await g.decide(BOB, run)).toEqual(answer);
  await g.settled();
  expect(g.calls).toEqual(ran('inv-1', 15_000));
  expect((await g.record(run))!.status).toBe(v1 ? 'refused' : 'completed');
  await g.close();
  const { records, chain, verifyExit } = await journalEvidence(h, keys);
  expect(chain.ok).toBe(true);
  expect(verifyExit).toBe(0);
  // The decision's records carry the caller's pseudonym, computed from the quota key the sealed request names.
  const approval = records.filter((r) => r.record['phase'] === (v1 ? 'approval' : 'authorized')).at(-1)!.record;
  expect(approval['principalKey']).toBe(principalDigest(keys.principal, ALICE));

  // A principal-key switch recomputes both stored requests' pseudonyms; the completed call's request is gone.
  const switched: GateKeys = { content: keys.content, principal: ring(key('p2'), [keys.principal.active]), request: keys.request };
  g = await startGate(h, { keys: switched });
  expect(g.switched).toMatchObject({ closed: 0, recomputed: 2, notRecomputed: 1, to: { principalKeyId: 'p2' } });
  const pseudonym = principalDigest(switched.principal, ALICE);
  expect(pseudonym).toMatch(/^hmac-sha384:p2:/);
  expect((await g.record(pending))!.principalKey).toBe(pseudonym);
  expect((await g.store.get<PlanHoldRecord>(holdKeyOf(keys.content, plan), { fresh: true }))!.value.principalKey).toBe(pseudonym);

  // Both are still decided under the new principal key (the call, a `v: 1` hold on a `v: 1` plan, ends as above).
  expect(await g.decide(BOB, pending)).toEqual(answer);
  await g.settled();
  expect(g.calls).toEqual(ran('inv-2', 16_000));
  expect(await g.decide(BOB, plan)).toEqual({ ok: true, status: 'approved' });
  await g.close();
}

describe('a journal written before the rename (draft §8.1)', () => {
  it('21A-16b: the first 21A start\'s pass ends its two call holds, its plan hold and its two plans with their records, and a decision after it is refused (already decided) and runs nothing; the journal verifies', async () => {
    const old = await committedOldJournal();
    const { home: h, keys, run, pending, plan } = old;
    const g = await startGate(h, { keys });
    expect(await g.gate.legacyPass()).toEqual({ holds: 2, planHolds: 1, plans: 2 });
    for (const holdId of [run, pending]) expect(await g.record(holdId)).toMatchObject({ v: 1, status: 'expired' });
    expect((await g.store.get<PlanHoldRecord>(holdKeyOf(keys.content, plan), { fresh: true }))!.value).toMatchObject({ v: 1, status: 'expired' });
    expect(await g.decide(BOB, run)).toEqual({ ok: false, reason: 'already_decided' });
    await g.settled();
    expect(g.calls).toEqual([]);
    await g.close();
    const { records, chain, verifyExit } = await journalEvidence(h, keys);
    expect(chain.ok).toBe(true);
    expect(verifyExit).toBe(0);
    const legacy = records.filter((r) => ((r.record['rulesFired'] as string[] | undefined) ?? []).some((rule) => rule.endsWith('.legacy')));
    expect(legacy.map((r) => [r.record['phase'], (r.record['rulesFired'] as string[])[0]]).sort()).toEqual([
      ['expired', 'hold.legacy'],
      ['expired', 'hold.legacy'],
      ['expired', 'plan.legacy'],
      ['plan', 'plan.legacy'],
      ['plan', 'plan.legacy'],
    ]);
  });

  it('the journal the code at c6c6c96 wrote: it restarts, HoldView reads the call and plan holds, the held call runs once, and a principal-key switch recomputes both', async () => {
    await restartRunAndSwitch(await committedOldJournal(), true);
  });

  it('a journal made here with every sealed principal in the old shape: the same', async () => {
    await restartRunAndSwitch(await generatedOldJournal(), false);
  });
});

// ─── A sealed principal that fails draft §7's check when read back ───────────

/** 129 scopes: one over `PERSISTED_LIMITS.principalScopes`, as a token could carry before 20-07. */
const OVER_SCOPES = Array.from({ length: 129 }, (_, i) => `scope.${i}`);

/** The rules fired of every evidence record of `phase`, in journal order. */
async function rulesOf(h: JournalHome, keys: GateKeys, phase: string): Promise<{ readonly outcome: unknown; readonly rules: unknown }[]> {
  const { records, chain, verifyExit } = await journalEvidence(h, keys);
  expect(chain.ok).toBe(true);
  expect(verifyExit).toBe(0);
  return records.filter((r) => r.record['phase'] === phase).map((r) => ({ outcome: r.record['outcome'], rules: r.record['rulesFired'] }));
}

describe('a sealed principal over draft §7\'s limits fails closed (§8.1)', () => {
  it('approving its call hold ends it hold.request_unreadable and nothing runs; HoldView shows the call hold without its request, and the plan hold without its requester', async () => {
    const h = await home();
    const keys = freshKeys();
    const g = await startGate(h, { keys });
    const held = await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: await g.planHandle() });
    const plan = await planHold(g);
    // Sealed before 20-07, by a token mapping that didn't limit scopes (and before the rename).
    for (const holdId of [held, plan]) await resealPrincipal(g, holdId, (p) => preRename({ ...p, scopes: OVER_SCOPES }));

    const callView = (await g.gate.approvals.get(BOB, held))!;
    expect(callView).toMatchObject({ holdId: held, kind: 'call', status: 'pending' });
    for (const field of ['statement', 'request', 'requestDisplay', 'requestSalt', 'requester', 'requesterExact', 'requesterSalt']) expect(callView).not.toHaveProperty(field);
    const planView = (await g.gate.approvals.get(BOB, plan))!;
    expect(planView).toMatchObject({ holdId: plan, kind: 'plan', status: 'pending' });
    for (const field of ['statement', 'requester', 'requesterExact', 'requesterSalt']) expect(planView).not.toHaveProperty(field);

    expect(await g.decide(BOB, held)).toEqual({ ok: true, status: 'refused', refusal: 'request_unreadable' });
    await g.settled();
    expect(g.calls).toEqual([]);
    expect(await g.record(held)).toMatchObject({ status: 'refused', refusal: 'request_unreadable' });
    await g.close();
    // The approval is recorded, then the hold's end: a `completed` record that denies, with the reason, named once.
    expect(await rulesOf(h, keys, 'completed')).toEqual([{ outcome: 'deny', rules: ['hold.request_unreadable'] }]);
  });

  it('a dead letter\'s re-dispatch records the same refusal and runs nothing; the dead letter stays, and DeadLetterView shows it without its request', async () => {
    const h = await home();
    const keys = freshKeys();
    const g = await startGate(h, { keys });
    const letter = await g.deadLetter();
    const runs = g.calls.length;
    await resealPrincipal(g, letter, (p) => preRename({ ...p, scopes: OVER_SCOPES }));

    expect(await g.act(OPS, letter, { action: 'redispatch' })).toEqual({ ok: true, status: 'uncertain', refusal: 'request_unreadable' });
    expect(g.calls).toHaveLength(runs);
    const record = (await g.record(letter))!;
    expect(record.status).toBe('uncertain');
    expect(record.executions).toHaveLength(1);
    const view = (await g.gate.approvals.deadLetter(OPS, letter))!;
    expect(view).toMatchObject({ holdId: letter, status: 'uncertain' });
    for (const field of ['statement', 'caller', 'request', 'requestSalt', 'requesterSalt', 'idempotencyKey']) expect(view).not.toHaveProperty(field);
    // Still listed for an operator to settle.
    expect((await g.gate.approvals.deadLetters(OPS)).items.map((item) => item.holdId)).toContain(letter);
    await g.close();
    // The refusal and its rule are one ID, named once.
    expect(await rulesOf(h, keys, 'dead_letter')).toContainEqual({ outcome: 'deny', rules: ['hold.request_unreadable'] });
  });

  it.each([
    ['a quota key over 2,048 bytes', (p: Fields) => preRename({ ...p, budgetKey: 'k'.repeat(2049), quotaKey: undefined })],
    ['a lone surrogate in the subject', (p: Fields) => preRename({ ...p, subject: 'person-a\ud800' })],
    ['a claim value that isn\'t a string, a finite number or a boolean', (p: Fields) => preRename({ ...p, claims: { level: null } })],
    ['neither budgetKey nor quotaKey', (p: Fields) => {
      const { quotaKey: _q, budgetKey: _b, ...rest } = p;
      return rest;
    }],
  ])('%s: the request is unreadable, and nothing runs', async (_name, change) => {
    const h = await home();
    const keys = freshKeys();
    const g = await startGate(h, { keys });
    const held = await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: await g.planHandle() });
    await resealPrincipal(g, held, change);
    expect(await g.gate.approvals.get(BOB, held)).not.toHaveProperty('request');
    expect(await g.decide(BOB, held)).toEqual({ ok: true, status: 'refused', refusal: 'request_unreadable' });
    await g.settled();
    expect(g.calls).toEqual([]);
    await g.close();
  });
});

// ─── After the rename: writers, the read fallback, principals from outside ────

describe('quotaKey (B-20-1)', () => {
  it('writers write quotaKey only: a held call\'s and a plan hold\'s sealed principal name quotaKey, with the same value, and no budgetKey', async () => {
    const h = await home();
    const keys = freshKeys();
    const g = await startGate(h, { keys });
    const held = await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: await g.planHandle() });
    const plan = await planHold(g);
    for (const holdId of [held, plan]) {
      const principal = (await sealedRequest(g.store, keys, holdId)).request['principal'] as Fields;
      expect(principal['quotaKey']).toBe(ALICE.quotaKey);
      expect(principal).not.toHaveProperty('budgetKey');
    }
    // The same value as before the rename: JSON.stringify([issuer, tenant, subject, clientId]) (§8.1).
    expect(ALICE.quotaKey).toBe(JSON.stringify([ALICE.issuer, ALICE.tenant, ALICE.subject, ALICE.clientId]));
    await g.close();
  });

  it('the read fallback takes a string budgetKey as quotaKey only when quotaKey is absent; anything else is read as it is, and the check decides', () => {
    const fields = { ...ALICE } as Fields;
    const { quotaKey, ...rest } = fields;
    const old = { ...rest, budgetKey: quotaKey };
    expect(storedPrincipalFields(old)).toEqual(fields);
    expect(storedPrincipalFields(old)).not.toHaveProperty('budgetKey');
    expect(readStoredPrincipal(old)).toEqual(ALICE);
    // quotaKey present: it is the key, and budgetKey is an unknown field the check drops.
    const both = { ...fields, budgetKey: '["other"]' };
    expect(storedPrincipalFields(both)).toBe(both);
    expect(readStoredPrincipal(both)).toEqual(ALICE);
    // A budgetKey that isn't a string, or a quotaKey that isn't, is no key: the check refuses it.
    for (const value of [{ ...rest, budgetKey: 7 }, { ...rest, quotaKey: null, budgetKey: quotaKey }, rest]) {
      expect(storedPrincipalFields(value)).toBe(value);
      expect(readStoredPrincipal(value)).toBeUndefined();
    }
    // Not an object: as it is.
    for (const value of [undefined, null, 'principal', [old]]) expect(storedPrincipalFields(value)).toBe(value);
    // The copy is checked, deep-frozen and admitted: it passes again as it is.
    const read = readStoredPrincipal(JSON.parse(JSON.stringify(old)))!;
    expect(Object.isFrozen(read) && Object.isFrozen(read.scopes) && Object.isFrozen(read.delegation)).toBe(true);
    expect(admitPrincipal(read)).toBe(read);
  });

  describe('no fallback for a principal from outside: one with budgetKey and no quotaKey is refused like any malformed principal', () => {
    const named = (principal: Principal): Readonly<Fields> => {
      const { quotaKey, ...rest } = principal as unknown as Fields;
      return Object.freeze({ ...rest, budgetKey: quotaKey });
    };

    it('a custom identity.resolver: refused at resolve and at authenticate, silently (malformed, not over a limit)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const verifier = {
          verifyAccessToken: async (token: string) => ({ token, clientId: '', scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 300, resource: new URL(AUDIENCE_MCP) }),
        };
        const identity = snapshotIdentityConfig(
          { resolver: () => named(ALICE) as unknown as Principal, verifier, resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER } },
        );
        const runtime = createIdentityRuntime(identity);
        const token = { token: 'opaque', clientId: '', scopes: [] };
        expect(await runtime.resolve({ transport: 'http', endpoint: 'mcp', token })).toBeNull();
        expect(await runtime.resolve({ transport: 'http', endpoint: 'approver', token })).toBeNull();
        for (const endpoint of ['mcp', 'approver'] as const) {
          const error = await runtime.authenticate(endpoint, 'Bearer opaque').then(() => undefined, (reason: unknown) => reason);
          expect(error).toBeInstanceOf(OAuthError);
          expect(error).toMatchObject({ code: 'invalid_token', message: 'The access token is invalid.' });
        }
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('createGate and handle.approvals: answered as an unusable principal', async () => {
      const h = await home();
      const keys = freshKeys();
      const g = await startGate(h, { keys });
      const held = await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: await g.planHandle() });
      expect(admitPrincipal(named(ALICE))).toBeUndefined();
      const refused = await g.call(named(ALICE) as unknown as Principal, 'issue_refund', { invoice_id: 'inv-2', amount: 50 });
      expect(refused).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Unknown tool: issue_refund' }] });
      expect(await g.gate.approvals.get(named(BOB) as unknown as Principal, held)).toBeUndefined();
      expect((await g.gate.approvals.list(named(BOB) as unknown as Principal)).holds).toEqual([]);
      expect(g.calls).toEqual([]);
      await g.close();
    });
  });
});
