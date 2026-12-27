/**
 * Holds and plans are bound to the tool server they were made for (21B contracts draft §5.5, PR 4a: HU-R1, HU-R2, HU-R5,
 * HU-R7). A served gate over a real journal, in process, with a proxy-style stdio route: each start of
 * {@link serve} is one configuration over the same journal. Real copies: `test/multi-copy/upstream-binding.multi.ts`.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import { holdFitBytes } from '../src/holds/admit.js';
import { holdKeyOf, requestKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import { inspectJournal } from '../src/journal/recover.js';
import { keyCheckValue } from '../src/keys/provider.js';
import type { DeploymentKeys, LoadedKey } from '../src/keys/provider.js';
import { configFingerprint, upstreamBinding } from '../src/manifest/fingerprint.js';
import type { FingerprintOptions, FingerprintSource } from '../src/manifest/fingerprint.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { ToolSource } from '../src/manifest/manifest.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { planKeyOf } from '../src/plans/plan-store.js';
import { assemble, startAssembled, upstreamChangedLine } from '../src/serve.js';
import type { AssembleInput, Assembled } from '../src/serve.js';
import { recordBytesOf } from '../src/state/records.js';
import type { MCPackConfig } from '../src/types.js';
import { textOf } from './support/counting-upstream.js';
import { assembleEnforcing, HEALTHY_IO } from './support/enforce.js';
import { faultFs, sysError } from './support/fault-fs.js';
import { journalHome, key, lockTable, ring } from './support/journal-gate.js';
import type { JournalHome } from './support/journal-gate.js';
import { separateApprover, separateApproverMapping } from './support/separate-approver.js';

type Fields = Record<string, unknown>;
type Route = NonNullable<AssembleInput['upstream']>;

/**
 * What every value and every variable's name in the route carries, so a leak of any of them is found (AC6). Nothing MCPack
 * makes up can hold one by chance: a `.` is in no base64, base64url or hex text and JSON doesn't escape it, and a name,
 * which can't have one, is long.
 */
const MARKERS = ['mk.leak.', 'MK_LEAKED_VARIABLE_'] as const;
const route = (change: Partial<Omit<Route, 'secrets'>> = {}, secret = 'mk.leak.secret', path = '/mk.leak.path/token'): Route => ({
  id: 'up', command: '/mk.leak.command', args: ['--account', 'mk.leak.arg'], env: ['MK_LEAKED_VARIABLE_NAME'], forwardedEnv: { PATH: '/usr/bin', MK_LEAKED_VARIABLE_NAME: 'mk.leak.value' },
  secrets: [{ name: 'MK_LEAKED_VARIABLE_TOKEN', path, bytes: Buffer.from(secret, 'utf8') }],
  ...change,
});

const KEYS = Object.fromEntries(['r1', 's1', 'c1', 'w1', 'p1'].map((id) => [id, key(id)])) as Record<string, LoadedKey>;
const HOLD = { effect: 'pay', hold: { approvalThreshold: 0, approverRole: 'approver' }, sideEffects: 'once', deadLetter: { role: 'approver' } };
const RULEBOOK = {
  version: 1,
  planApproverRole: 'approver',
  planCaps: { '*': { tools: { refund: { calls: 5, measure: 1000 }, sync: { calls: 5 } }, maxExpiresInSeconds: 86_400 } },
  tools: {
    refund: { needsPlan: true, measure: { arg: '/amount', unit: 'cents' }, ...HOLD, handlerTimeoutMs: 50 },
    wire: { needsPlan: false, ...HOLD, handlerTimeoutMs: 600_000 },
    sync: { needsPlan: true, sideEffects: 'retryable', handlerTimeoutMs: 50 },
  },
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

interface Served extends Assembled {
  readonly calls: string[];
  agent(tool: string, args: Fields, operationId?: string): Promise<string>;
}

interface Start {
  readonly generation?: number;
  /** The proxy-style route; `null` for a deployment without one (build mode; `wrap` for wrap mode). */
  readonly upstream?: Route | null;
  readonly wrap?: boolean;
  readonly watch?: boolean;
  readonly answers?: boolean;
  readonly raw?: ReturnType<typeof faultFs>['raw'];
  /** HU-R7's sizes: a content key ID of 32 characters, tools that only need a plan with targets, and `wire`'s alternates. */
  readonly large?: { readonly names: readonly string[]; readonly alternates: readonly string[] };
}

const LARGE_KEY = key('k'.repeat(32));

/** One start over `h`: enforce mode (or watch), the caller `agent`, one separate approver. */
async function serve(h: JournalHome, table: ReturnType<typeof lockTable>, start: Start = {}): Promise<Served> {
  const { generation = 1, upstream = route(), large } = start;
  const calls: string[] = [];
  const extra = large?.names ?? [];
  const tools = ['refund', 'wire', 'sync', ...extra].map((name) => ({
    name, description: name, inputSchema: { type: 'object', properties: { amount: { type: 'integer', minimum: 0 }, ...(extra.includes(name) ? { id: { type: 'string', maxLength: 128 } } : {}) }, required: ['amount'] },
    handler: async () => {
      calls.push(name);
      return start.answers === true ? 'done' : new Promise<string>(() => undefined);
    },
  })) as BuildToolDefinition[];
  const file = join(h.root, `manifest-${generation}.json`);
  const rulebook = {
    ...RULEBOOK,
    planCaps: { '*': { tools: { ...RULEBOOK.planCaps['*'].tools, ...Object.fromEntries(extra.map((name) => [name, { calls: 5 }])) }, maxExpiresInSeconds: 86_400 } },
    tools: {
      ...RULEBOOK.tools, ...Object.fromEntries(extra.map((name) => [name, { needsPlan: true, target: { arg: '/id', canonicalise: [], pattern: '^.+$' } }])),
      wire: { ...RULEBOOK.tools.wire, hold: { ...HOLD.hold, ...(large === undefined ? {} : { alsoApprovedBy: large.alternates }) } },
    },
  };
  const pinned = upstream?.id ?? (start.wrap === true ? 'wrap' : 'local');
  writeFileSync(file, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'binding', generation }, evidence: { profile: 'facts' }, hooks: {}, rulebook, tools: tools.map((t) => manifestToolEntry(t, pinned)) }));
  const only = (id: string) => ({ active: { id, key: KEYS[id]!.key } });
  const config = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' }, ...Object.fromEntries((large?.alternates ?? []).map((role) => [role, { tools: '*' }])) }, defaultRole: 'agent', roleMapping: separateApproverMapping('approver'),
    keys: { request: only('r1'), requestState: only('s1'), content: large === undefined ? only('c1') : { active: LARGE_KEY }, webhook: only('w1'), principal: only('p1') },
    manifest: { file, hash: loadManifest(file).hash }, journal: { dir: h.dir, fsyncProbe: 'off' },
  } as MCPackConfig;
  const input: AssembleInput = {
    ...createBuildBackend(tools), serverInfo: { name: 'binding', version: '1.0.0' }, holdSweepMs: 0, enforceIo: HEALTHY_IO,
    ...(upstream === null ? {} : { upstream }), ...(start.wrap === true ? { toolUpstream: 'wrap' } : {}),
    journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked', locks: table.provider(), compactionTimers: false, wall: () => h.clock.t, exit: () => undefined, ...(start.raw === undefined ? {} : { raw: start.raw }) },
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, log: (line: string) => h.logs.push(line) },
  };
  const started = await startAssembled(start.watch === true ? assemble(config, input) : assembleEnforcing(config, input));
  cleanups.push(() => started.handle.destroy({ timeoutMs: 0 }));
  const agent: Served['agent'] = async (tool, args, operationId) =>
    textOf((await started.gate.callTool(started.stdioPrincipal!, tool, args, new AbortController().signal, operationId === undefined ? {} : { operationId })) as CallToolResult);
  return { ...started, calls, agent };
}

async function home(): Promise<{ h: JournalHome; table: ReturnType<typeof lockTable> }> {
  const h = await journalHome('mcpack-bind-');
  cleanups.push(() => rm(h.root, { recursive: true, force: true }));
  return { h, table: lockTable() };
}

const stop = (g: Served): Promise<void> => g.handle.destroy({ timeoutMs: 0 });
const wait = async (until: () => Promise<boolean>): Promise<void> => {
  while (!(await until())) await new Promise((resolve) => setTimeout(resolve, 5));
};

/** The journal's evidence, events and state records, in order. */
async function journal(h: JournalHome): Promise<{ evidence: Fields[]; events: Fields[]; state: Fields[] }> {
  const evidence: Fields[] = [];
  const events: Fields[] = [];
  const state: Fields[] = [];
  await inspectJournal(join(h.dir, 'journal'), createFileOps(), {
    onBatch: (batch) => {
      for (const r of batch.records) {
        if (r.kind === 'evidence') evidence.push(r.record as unknown as Fields);
        else if (r.kind === 'event') events.push(r.event as unknown as Fields);
        else if (r.kind === 'state') state.push(r as unknown as Fields);
      }
    },
  });
  return { evidence, events, state };
}
/** Every place in `texts` (its name, its text) that holds one of `marks`, with the characters around it: a real leak and a chance match read differently. */
const leaks = (texts: readonly (readonly [string, string])[], marks: readonly string[]): string[] =>
  texts.flatMap(([where, text]) =>
    marks.filter((mark) => text.includes(mark)).map((mark) => `${where}: ...${text.slice(Math.max(0, text.indexOf(mark) - 40), text.indexOf(mark) + mark.length + 40)}...`));
const endedBy = (records: readonly Fields[], suffix = '.upstream_changed'): Fields[] => records.filter((r) => (r['rulesFired'] as string[] | undefined)?.some((id) => id.endsWith(suffix)));

const holdOf = async (g: Served, holdId: string): Promise<CallHoldRecord> =>
  (await g.journal!.store()!.get<CallHoldRecord>(holdKeyOf(g.keys!.content, holdId), { fresh: true }))!.value;
const planOf = async (g: Served, handle: string): Promise<PlanRecord> => (await g.journal!.store()!.get<PlanRecord>(planKeyOf(g.keys!.content, handle), { fresh: true }))!.value;
/** Rewrite a stored record behind the gate's back. */
async function rewrite(g: Served, at: string, change: (value: Fields) => Fields): Promise<void> {
  const store = g.journal!.store()!;
  const found = (await store.get<Fields>(at, { fresh: true }))!;
  expect(await store.commit({ expect: { [at]: found.version }, put: { [at]: change(found.value) } })).toMatchObject({ ok: true });
}
const unbound = ({ binding: _, ...rest }: Fields): Fields => rest;

const declare = async (g: Served, tool: string, calls: number, seconds = 3600): Promise<{ plan_handle: string; hold_id?: string }> =>
  JSON.parse(await g.agent('declare_intent', { goal: 'work', tools: [tool], limits: { [tool]: { max_calls: calls } }, expires_in_seconds: seconds })) as { plan_handle: string; hold_id?: string };
const held = async (g: Served, tool: string, args: Fields): Promise<string> => (JSON.parse(await g.agent(tool, args)) as { hold_id: string }).hold_id;
async function approve(g: Served, holdId: string): Promise<unknown> {
  const view = await g.handle.approvals.get(separateApprover(), holdId);
  return g.handle.approvals.decide(separateApprover(), holdId, { decision: 'approve', statementDigest: view!.statementDigest });
}

/** One of each: an approved plan, a pending plan with its plan hold, a pending call hold, a running and an uncertain one. */
async function one(g: Served): Promise<{ plan: string; pendingPlan: string; planHold: string; call: string; running: string; uncertain: string }> {
  const plan = (await declare(g, 'refund', 5)).plan_handle;
  const above = await declare(g, 'refund', 50);
  const uncertain = await held(g, 'refund', { amount: 1, plan_handle: plan });
  expect(await approve(g, uncertain)).toMatchObject({ ok: true, status: 'executing' });
  await wait(async () => (await holdOf(g, uncertain)).status === 'uncertain');
  const running = await held(g, 'wire', { amount: 2 });
  expect(await approve(g, running)).toMatchObject({ ok: true, status: 'executing' });
  return { plan, pendingPlan: above.plan_handle, planHold: above.hold_id!, call: await held(g, 'refund', { amount: 3, plan_handle: plan }), running, uncertain };
}

describe('HU-R1: a start with another tool server or credential ends what was made for the old one', () => {
  it('ends each kind with its exact record, event, text and view, leaves running and uncertain holds and expired items alone, and leaks nothing', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    // Expired by the second start: a plan and the hold under it.
    const brief = (await declare(first, 'refund', 1, 60)).plan_handle;
    const expired = await held(first, 'refund', { amount: 9, plan_handle: brief });
    h.clock.t += 61_000;
    const ids = await one(first);
    const before = { call: await holdOf(first, ids.call), planHold: await holdOf(first, ids.planHold), plan: await planOf(first, ids.plan), running: await holdOf(first, ids.running), uncertain: await holdOf(first, ids.uncertain) };
    expect([before.call.v, before.planHold.v, before.plan.v]).toEqual([2, 2, 2]);
    expect(new Set([before.call.binding, before.planHold.binding, before.plan.binding]).size).toBe(1);
    expect(before.call.binding).toMatch(/^hmac-sha384:c1:[0-9a-f]{96}$/);
    await stop(first);
    const past = await journal(h);

    const g = await serve(h, table, { generation: 2, upstream: route({}, 'mk.leak.other') });
    const now = await journal(h);
    const ended = endedBy(now.evidence);
    expect(ended).toHaveLength(4);
    const ofHeld = past.evidence.find((r) => r['phase'] === 'held' && r['holdId'] === ids.call)!;
    const byId = (id: string): Fields => ended.find((r) => r['holdId'] === id)!;
    const { v: _v, seq: _seq, evidenceSeq: _es, evidencePrev: _ep, prev: _prev, hash: _hash, ts: _ts, ...said } = byId(ids.call);
    expect(said).toEqual({
      phase: 'expired', outcome: 'deny', rulesFired: ['hold.upstream_changed'], decisionId: expect.stringMatching(/^upc_[A-Za-z0-9_-]{22}\.expired$/), facts: ofHeld['facts'], holdId: ids.call,
      planId: before.plan.id, principalKey: ofHeld['principalKey'], role: 'agent', tool: 'refund', argHash: ofHeld['argHash'], policyHash: ofHeld['policyHash'], upstream: 'up',
    });
    expect(byId(ids.planHold)).toMatchObject({ phase: 'expired', outcome: 'deny', rulesFired: ['plan.upstream_changed'], decisionId: expect.stringMatching(/^upc_.{22}\.expired$/), planId: before.planHold.planId, tool: 'declare_intent' });
    const plans = ended.filter((r) => r['phase'] === 'plan');
    expect(plans.map((r) => r['planId']).sort()).toEqual([before.plan.id, before.planHold.planId].sort());
    for (const r of plans) expect(r).toMatchObject({ outcome: 'deny', rulesFired: ['plan.upstream_changed'], decisionId: expect.stringMatching(/^upc_.{22}\.plan$/), holdId: null, tool: 'declare_intent' });
    expect(new Set(ended.map((r) => r['decisionId'])).size).toBe(4);
    const events = now.events.slice(past.events.length);
    expect(events.map((e) => [e['type'], e['holdId'], e['status']]).sort()).toEqual([['hold.expired', ids.call, 'expired'], ['hold.expired', ids.planHold, 'expired']].sort());

    // The items: the hold's request and dedupe entry are gone, the rest is as it was.
    expect(await holdOf(g, ids.call)).toMatchObject({ v: 2, status: 'expired', refusal: 'upstream_changed', binding: before.call.binding });
    expect(await holdOf(g, ids.planHold)).toMatchObject({ v: 2, status: 'expired', refusal: 'upstream_changed' });
    for (const gone of [requestKeyOf(holdKeyOf(g.keys!.content, ids.call)), requestKeyOf(holdKeyOf(g.keys!.content, ids.planHold)), before.call.dedupeKey]) expect(await g.journal!.store()!.get(gone, { fresh: true })).toBeUndefined();
    expect([(await planOf(g, ids.plan)).status, (await planOf(g, ids.pendingPlan)).status]).toEqual(['closed', 'closed']);
    expect([await holdOf(g, ids.running), await holdOf(g, ids.uncertain)]).toEqual([before.running, before.uncertain]);
    expect([(await holdOf(g, expired)).status, (await planOf(g, brief)).status]).toEqual(['pending', 'approved']);
    expect(h.logs.filter((l) => l.includes('ended'))).toEqual([
      "MCPack: ended 1 call hold, 1 plan hold, 2 plans: the tool server's address or credential changed (hold.upstream_changed, plan.upstream_changed). None can be approved or used now; the agent asks again.",
    ]);

    // What the agent and the approver see.
    const back = await g.agent('refund', { hold_id: ids.call });
    expect(JSON.parse(back)).toEqual({ status: 'expired', hold_id: ids.call, decision: expect.any(String), message: expect.stringMatching(/^This call did not run\. The tool server it was held for, or MCPack's access to it, has changed\. Call the tool again to ask for a new approval\. \(decision dec_/) });
    const refused = await g.agent('refund', { amount: 3, plan_handle: ids.plan });
    expect(refused).toMatch(/^Refused: plan_handle is not valid for this caller\. Call declare_intent to get a new plan\./);
    const views = [await g.handle.approvals.get(separateApprover(), ids.call), await g.handle.approvals.get(separateApprover(), ids.planHold)];
    for (const view of views) {
      expect(view).toMatchObject({ status: 'expired', refusal: 'upstream_changed' });
      expect(await g.handle.approvals.decide(separateApprover(), view!.holdId, { decision: 'approve', statementDigest: view!.statementDigest })).toMatchObject({ ok: false, reason: 'already_decided' });
    }
    expect((await g.handle.approvals.list(separateApprover())).holds.filter((v) => v.status === 'pending').map((v) => v.holdId)).toEqual([expired]);
    expect(g.calls).toEqual([]);

    // AC6: the route's values are nowhere on disk or shown; the bindings only in the journal's state.
    const fresh = await held(g, 'wire', { amount: 4 });
    views.push(await g.handle.approvals.get(separateApprover(), fresh));
    const bindings = [before.call.binding!, (await holdOf(g, fresh)).binding!].map((b) => b.split(':')[2]!);
    expect(bindings[0]).not.toBe(bindings[1]);
    await g.handle.destroy();
    const after = await journal(h);
    const named = (what: string, list: readonly unknown[], of: (item: Fields) => unknown): [string, string][] => list.map((item, i) => [`${what} ${i} (${String(of(item as Fields))})`, JSON.stringify(item)]);
    const shown: [string, string][] = [
      ...named('evidence record', after.evidence, (r) => `${String(r['phase'])}, ${String(r['rulesFired'])}`), ...named('event', after.events, (e) => e['type']), ...named('view', views, (v) => `${String(v['kind'])}, ${String(v['status'])}`),
      ['the check-back', back], ['the plan refusal', refused], ...h.logs.map((line, i): [string, string] => [`operator line ${i}`, line]),
      ...readdirSync(join(h.dir, 'evidence')).flatMap((f) => readFileSync(join(h.dir, 'evidence', f), 'utf8').split('\n').map((line, i): [string, string] => [`sink file ${f}, line ${i + 1}`, line])),
    ];
    const stored = readFileSync(join(h.dir, 'journal'), 'latin1');
    expect(leaks(shown, ['hold.upstream_changed']).length).toBeGreaterThan(0);
    expect(leaks(shown, [...bindings, ...MARKERS])).toEqual([]);
    expect(leaks([...named('journal state', after.state, (r) => r['key']), ['the journal file', stored]], MARKERS)).toEqual([]);
    for (const hex of bindings) expect(stored).toContain(hex);
  });

  it.each<[string, Route | undefined, boolean]>([
    ['another command', route({ command: '/mk.leak.command2' }), true],
    ['another argument', route({ args: ['--account', 'mk.leak.arg2'] }), true],
    ["another value of a listed variable", route({ forwardedEnv: { PATH: '/usr/bin', MK_LEAKED_VARIABLE_NAME: 'mk.leak.value2' } }), true],
    ['another secret value', route({}, 'mk.leak.secret2'), true],
    ['a trailing line break in the secret file', route({}, 'mk.leak.secret\n'), false],
    ['the same secret in another file', route({}, 'mk.leak.secret\r\n', '/mk.leak.path/other'), false],
    ['an unchanged restart', undefined, false],
  ])('%s', async (_, changed, ends) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const plan = (await declare(first, 'refund', 5)).plan_handle;
    const call = await held(first, 'refund', { amount: 1, plan_handle: plan });
    await stop(first);
    const g = await serve(h, table, changed === undefined ? {} : { generation: 2, upstream: changed });
    expect(endedBy((await journal(h)).evidence)).toHaveLength(ends ? 2 : 0);
    expect([(await holdOf(g, call)).status, (await planOf(g, plan)).status]).toEqual(ends ? ['expired', 'closed'] : ['pending', 'approved']);
    expect(h.logs.filter((l) => l.includes('ended'))).toEqual(ends ? [upstreamChangedLine({ holds: 1, planHolds: 0, plans: 1 })] : []);
  });

  it('in watch mode too: a plan a watch copy approved ends at a watch start with another server', async () => {
    const { h, table } = await home();
    const first = await serve(h, table, { watch: true });
    const plan = (await declare(first, 'refund', 5)).plan_handle;
    await stop(first);
    const g = await serve(h, table, { watch: true, generation: 2, upstream: route({ args: [] }) });
    expect((await planOf(g, plan)).status).toBe('closed');
    expect(endedBy((await journal(h)).evidence).map((r) => r['phase'])).toEqual(['plan']);
  });
});

describe('HU-R2: a pass that stops part-way', () => {
  it.each([1, 2, 3, 4])('the disk fails at item %i: nothing is served, each item is untouched or ended with its record, and the next start ends the rest once', async (at) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await one(first);
    await stop(first);
    let batches = 0;
    const fs = faultFs().before('write', (_fd, buffer) => {
      if (Buffer.from(buffer as Uint8Array).includes('.upstream_changed') && (batches += 1) >= at) throw sysError('EIO', 'write');
    });
    const changed = { generation: 2, upstream: route({}, 'mk.leak.other') };
    await expect(serve(h, table, { ...changed, raw: fs.raw })).rejects.toThrow(/MCPack: /);
    expect(endedBy((await journal(h)).evidence)).toHaveLength(at - 1);
    expect(h.logs.filter((l) => l.includes('ended'))).toEqual([]);
    const g = await serve(h, table, changed);
    const ended = endedBy((await journal(h)).evidence);
    expect(ended).toHaveLength(4);
    expect(new Set(ended.map((r) => r['holdId'] ?? r['planId'])).size).toBe(4);
    expect([(await holdOf(g, ids.call)).status, (await holdOf(g, ids.planHold)).status, (await planOf(g, ids.plan)).status, (await planOf(g, ids.pendingPlan)).status]).toEqual(['expired', 'expired', 'closed', 'closed']);
  });
});

describe('HU-R5: an item with another binding behind the pass is refused by the run and by the plan checks', () => {
  it('nothing is dispatched, each under its rule', async () => {
    const { h, table } = await home();
    const g = await serve(h, table);
    const other = upstreamBinding({ upstream: 'up', route: { command: 'other', args: [], env: [] } }, g.keys!, {}).current!;
    const rebind = (value: Fields): Fields => ({ ...value, binding: other });
    const plan = (await declare(g, 'refund', 5)).plan_handle;
    for (const change of [rebind, unbound]) {
      const call = await held(g, 'wire', { amount: change === rebind ? 1 : 2 });
      await rewrite(g, holdKeyOf(g.keys!.content, call), change);
      expect(await approve(g, call)).toEqual({ ok: true, status: 'refused', refusal: 'upstream_changed' });
      expect(await g.agent('wire', { hold_id: call })).toContain('This call did not run. The tool server it was held for');
      expect((await journal(h)).evidence.filter((r) => r['holdId'] === call && r['phase'] === 'completed')).toEqual([expect.objectContaining({ outcome: 'deny', rulesFired: ['hold.upstream_changed'] })]);
    }
    await rewrite(g, planKeyOf(g.keys!.content, plan), rebind);
    expect(await g.agent('refund', { amount: 1, plan_handle: plan })).toMatch(/^Refused: this plan has expired/);
    // A direct call's retry re-checks its plan on its own path.
    const sync = (await declare(g, 'sync', 5)).plan_handle;
    await g.agent('sync', { amount: 1, plan_handle: sync }, 'op-1');
    expect(g.calls).toEqual(['sync']);
    await rewrite(g, planKeyOf(g.keys!.content, sync), rebind);
    await g.agent('sync', { amount: 1, plan_handle: sync }, 'op-1');
    expect(endedBy((await journal(h)).evidence).filter((r) => r['phase'] === 'denied').map((r) => [r['tool'], r['rulesFired']])).toEqual([['refund', ['plan.upstream_changed']], ['sync', ['plan.upstream_changed']]]);
    expect(g.calls).toEqual(['sync']);
  });
});

describe('HU-R7: the other deployments, and items without a binding', () => {
  it.each([['build', false], ['wrap', true]])('a %s deployment stores null and ends nothing, an item without the member included', async (_, wrap) => {
    const { h, table } = await home();
    const first = await serve(h, table, { upstream: null, wrap });
    const ids = await one(first);
    expect([(await holdOf(first, ids.call)).binding, (await holdOf(first, ids.planHold)).binding, (await planOf(first, ids.plan)).binding]).toEqual([null, null, null]);
    await rewrite(first, planKeyOf(first.keys!.content, ids.plan), unbound);
    await stop(first);
    const g = await serve(h, table, { upstream: null, wrap, generation: 2, answers: true });
    expect([...endedBy((await journal(h)).evidence), ...endedBy((await journal(h)).evidence, '.legacy')]).toEqual([]);
    expect(await approve(g, ids.call)).toMatchObject({ ok: true, status: 'executing' });
  });

  it("a proxy's items without a binding end as legacy, whether or not the server changed", async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await one(first);
    for (const at of [holdKeyOf(first.keys!.content, ids.call), holdKeyOf(first.keys!.content, ids.planHold), planKeyOf(first.keys!.content, ids.plan)]) await rewrite(first, at, unbound);
    await stop(first);
    const g = await serve(h, table);
    const { evidence } = await journal(h);
    expect(endedBy(evidence, '.legacy').map((r) => [r['phase'], r['rulesFired']]).sort()).toEqual([['expired', ['hold.legacy']], ['expired', ['plan.legacy']], ['plan', ['plan.legacy']]]);
    expect(endedBy(evidence)).toEqual([]);
    expect((await holdOf(g, ids.call)).refusal).toBeUndefined();
    expect((await planOf(g, ids.pendingPlan)).status).toBe('pending');
  });
});

describe('HU-R7: the largest records still fit', () => {
  it('with a 32-character key ID: the largest plan declare_intent accepts and a hold of a tool at the startup limit are stored, and the pass ends both', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `t${i}`.padEnd(128, 'x'));
    // Alternates that bring `wire`'s largest stored hold to exactly the limit, as startup counts it.
    const alternates: string[] = [];
    const roles = ['agent', 'approver'];
    const fit = (list: readonly string[]): number => holdFitBytes('wire', roles, list);
    while (fit([...alternates, 'r'.repeat(64)]) <= PERSISTED_LIMITS.recordBytes) alternates.push(`r${alternates.length}`.padEnd(64, 'r'));
    alternates[0] = alternates[0]!.slice(0, 60);
    alternates.push('z'.repeat(PERSISTED_LIMITS.recordBytes - fit([...alternates, 'z']) + 1));
    expect(fit(alternates)).toBe(PERSISTED_LIMITS.recordBytes);
    const large = { names, alternates };
    const { h, table } = await home();
    const g = await serve(h, table, { large });
    const call = await held(g, 'wire', { amount: 1 });

    const targets = Object.fromEntries(names.map((name) => [name, Array.from({ length: 6 }, (_, i) => `${i}`.padEnd(i === 5 ? 98 : 128, 'x'))]));
    const ask = (goal: number) => g.agent('declare_intent', { goal: 'g'.repeat(goal), tools: names, targets });
    const plan = (JSON.parse(await ask(50)) as { plan_handle: string }).plan_handle;
    const stored = await planOf(g, plan);
    expect([stored.binding!.length, (await holdOf(g, call)).binding!.length]).toEqual([141, 141]);
    const used = Object.fromEntries(names.map((name) => [name, { calls: Number.MAX_SAFE_INTEGER, measure: Number.MAX_SAFE_INTEGER }]));
    // Judged with the longest keyed digest a record can hold, so with a later method too.
    const longest = `hmac-sha512:${'k'.repeat(32)}:${'0'.repeat(128)}`;
    const room = PERSISTED_LIMITS.recordBytes - recordBytesOf(planKeyOf(g.keys!.content, plan), { ...stored, used, binding: longest });
    const largest = (JSON.parse(await ask(50 + room)) as { plan_handle: string }).plan_handle;
    expect(await ask(51 + room)).toMatch(/^Plan denied\./);
    await stop(g);
    const next = await serve(h, table, { large, generation: 2, upstream: route({ args: [] }) });
    expect([(await holdOf(next, call)).status, (await planOf(next, plan)).status, (await planOf(next, largest)).status]).toEqual(['expired', 'closed', 'closed']);
  });
});

describe('the binding itself', () => {
  const fixed = (id: string, fill: number): LoadedKey => { const bytes = new Uint8Array(32).fill(fill); return { id, key: bytes, checkValue: keyCheckValue(bytes) }; };
  const rings = (content: LoadedKey, retired: LoadedKey[] = []) =>
    ({ content: ring(content, retired), request: ring(fixed('r', 2)), requestState: ring(fixed('s', 3)), webhook: ring(fixed('w', 4)), principal: ring(fixed('p', 5)) }) as unknown as DeploymentKeys;
  const source: ToolSource = { upstream: 'up', route: { command: 'node', args: ['server.js'], env: ['REGION'], cwd: '/srv' } };
  const options = (): FingerprintOptions => ({ forwardedEnv: { PATH: '/usr/bin', REGION: 'eu' }, secretFiles: [{ name: 'TOKEN', path: '/srv/token', bytes: Buffer.from('secret\n') }] });
  const [C1, C2] = [fixed('c1', 1), fixed('c2', 6)];

  it('is made under every loaded content key, so a content-key change alone changes nothing; under a key not loaded, or null, it never matches', () => {
    const made = upstreamBinding(source, rings(C1), options()).current!;
    const after = upstreamBinding(source, rings(C2, [C1]), options());
    expect(after.current).toMatch(/^hmac-sha384:c2:/);
    expect([after.compare(made), after.compare(after.current), after.compare(null), after.compare(undefined)]).toEqual(['same', 'same', 'changed', 'unbound']);
    expect(upstreamBinding(source, rings(C2), options()).compare(made)).toBe('changed');
    expect(upstreamBinding({ ...source, upstream: 'renamed' }, rings(C1), options()).compare(made)).toBe('same');
    expect(upstreamBinding({ ...source, route: { ...source.route!, cwd: '/other' } }, rings(C2, [C1]), options()).compare(made)).toBe('changed');
    const none = upstreamBinding({ upstream: 'local' }, rings(C1), {});
    expect([none.current, none.compare(null), none.compare(undefined), none.compare(made)]).toEqual([null, 'same', 'same', 'changed']);
  });

  it('AC7: the stdio fingerprint has the bytes it had before the binding (a value taken from main at b50028e)', () => {
    const from = { config: {}, roles: undefined, identity: { issuers: new Map(), resources: {}, authorizationServers: [], allowStaticOverHttp: false }, toolSource: source } as unknown as FingerprintSource;
    expect(configFingerprint(from, rings(C1), options())).toBe('sha384:deaac79055fbe2332463d0cca58f27ea5760d531d465eb27975d748e9ac228e77b822f739bbcb9feb0de4f9ab1125410');
  });
});
