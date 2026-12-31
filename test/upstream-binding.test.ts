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
import { createHoldStore, holdKeyOf, requestKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { endReason, runLegacyPass } from '../src/holds/legacy.js';
import type { KeyedDigest } from '../src/crypto/digest.js';
import { createFileOps } from '../src/journal/fileops.js';
import { inspectJournal } from '../src/journal/recover.js';
import { keyCheckValue } from '../src/keys/provider.js';
import type { DeploymentKeys, LoadedKey } from '../src/keys/provider.js';
import { configFingerprint, upstreamBinding } from '../src/manifest/fingerprint.js';
import type { FingerprintOptions, FingerprintSource } from '../src/manifest/fingerprint.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { ToolSource } from '../src/manifest/manifest.js';
import type { UserAdmission } from '../src/plans/admission.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { planKeyOf } from '../src/plans/plan-store.js';
import { assemble, endedUnrecordedLine, startAssembled, upstreamChangedLine } from '../src/serve.js';
import type { AssembleInput, Assembled, ServerInput } from '../src/serve.js';
import { recordBytesOf } from '../src/state/records.js';
import type { MCPackConfig } from '../src/types.js';
import { textOf } from './support/counting-upstream.js';
import { assembleEnforcing, HEALTHY_IO } from './support/enforce.js';
import { faultFs, sysError } from './support/fault-fs.js';
import { journalHome, key, lockTable, ring } from './support/journal-gate.js';
import type { JournalHome } from './support/journal-gate.js';
import { testPrincipal } from './support/gate-harness.js';
import { SEPARATE_APPROVER_ISSUER, separateApprover, separateApproverMapping } from './support/separate-approver.js';

type Fields = Record<string, unknown>;
type Route = ServerInput;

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

const KEYS = { ...Object.fromEntries(['s1', 'w1', ...['r', 'c', 'p'].flatMap((of) => [1, 2, 3, 4, 5, 6, 7].map((n) => `${of}${n}`))].map((id) => [id, key(id)])), 'r1 replaced': key('r1') } as Record<string, LoadedKey>;
/** An amount every tool answers at once, whatever {@link Start.answers} says. */
const ANSWERED = 9;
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

/** The dead letters' override role, with `small`. */
const LEAD = testPrincipal({ kind: 'verified', issuer: SEPARATE_APPROVER_ISSUER, subject: 'lead', clientId: 'lead-app', tenant: 'local' });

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
  /** PR 4b: a purpose's keys by name in {@link KEYS}, the active one first and the retired ones after it. Default one each. */
  readonly keys?: Partial<Record<'request' | 'content' | 'principal', readonly string[]>>;
  /** PR 4b: a person's limits at 3 open plans, 3 waiting holds and 2 above-cap requests; for dead letters, `wire` times out at once and has an override role. */
  readonly small?: boolean;
  /** Limits a walk over many starts doesn't reach. */
  readonly roomy?: boolean;
  /** HU-R7's sizes: a content key ID of 32 characters, tools that only need a plan with targets, and `wire`'s alternates. */
  readonly large?: { readonly names: readonly string[]; readonly alternates: readonly string[] };
}

const LARGE_KEY = key('k'.repeat(32));

/** One start over `h`: enforce mode (or watch), the caller `agent`, one separate approver. */
async function serve(h: JournalHome, table: ReturnType<typeof lockTable>, start: Start = {}): Promise<Served> {
  const { generation = 1, upstream = route(), large } = start;
  const calls: string[] = [];
  const extra = large?.names ?? [];
  // With a server, its tools have its ID in front for everybody but itself and the manifest (21D); the tests below name them without.
  const full = (name: string): string => (upstream === null ? name : `${upstream.id}.${name}`);
  const named = (of: Fields): Fields => Object.fromEntries(Object.entries(of).map(([name, value]) => [full(name), value]));
  const listed = ['refund', 'wire', 'sync', ...extra].map((name) => ({
    name, description: name, inputSchema: { type: 'object', properties: { amount: { type: 'integer', minimum: 0 }, ...(extra.includes(name) ? { id: { type: 'string', maxLength: 128 } } : {}) }, required: ['amount'] },
    handler: async (args: unknown) => {
      calls.push(name);
      return start.answers === true || (args as Fields)['amount'] === ANSWERED ? 'done' : new Promise<string>(() => undefined);
    },
  })) as BuildToolDefinition[];
  const tools = listed.map((tool) => ({ ...tool, name: full(tool.name) }));
  const file = join(h.root, `manifest-${generation}.json`);
  const dead = start.small === true ? { deadLetter: { role: 'approver', overrideRole: 'lead' } } : {};
  const rulebook = {
    ...RULEBOOK,
    ...(start.small === true ? { admission: { openPlans: 3, pendingHolds: 3, perMinute: 600, burst: 100, deploymentWide: 1000 } } : {}),
    ...(start.roomy === true ? { admission: { openPlans: 50, pendingHolds: 50, perMinute: 600, burst: 100, deploymentWide: 1000 } } : {}),
    planCaps: { '*': { ...(start.small === true ? { aboveCapPerDay: 2 } : start.roomy === true ? { aboveCapPerDay: 100 } : {}), tools: named({ ...RULEBOOK.planCaps['*'].tools, ...Object.fromEntries(extra.map((name) => [name, { calls: 5 }])) }), maxExpiresInSeconds: 86_400 } },
    tools: named({
      ...RULEBOOK.tools, ...Object.fromEntries(extra.map((name) => [name, { needsPlan: true, target: { arg: '/id', canonicalise: [], pattern: '^.+$' } }])),
      refund: { ...RULEBOOK.tools.refund, ...dead },
      wire: { ...RULEBOOK.tools.wire, ...dead, ...(start.small === true ? { handlerTimeoutMs: 50 } : {}), hold: { ...HOLD.hold, ...(large === undefined ? {} : { alsoApprovedBy: large.alternates }) } },
    }),
  };
  const pinned = upstream?.id ?? (start.wrap === true ? 'wrap' : 'local');
  writeFileSync(file, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'binding', generation }, evidence: { profile: 'facts' }, hooks: {}, rulebook, tools: listed.map((t) => manifestToolEntry(t, pinned)) }));
  const only = (...names: readonly string[]) => {
    const [active, ...retired] = names.map((name) => ({ id: KEYS[name]!.id, key: KEYS[name]!.key }));
    return { active: active!, retired };
  };
  const of = { request: ['r1'], content: ['c1'], principal: ['p1'], ...start.keys };
  const config = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' }, ...(start.small === true ? { lead: { tools: '*' } } : {}), ...Object.fromEntries((large?.alternates ?? []).map((role) => [role, { tools: '*' }])) }, defaultRole: 'agent', roleMapping: [...separateApproverMapping('approver'), ...(start.small === true ? [{ when: { issuer: LEAD.issuer, subject: LEAD.subject }, role: 'lead' }] : [])],
    keys: { request: only(...of.request), requestState: only('s1'), content: large === undefined ? only(...of.content) : { active: LARGE_KEY }, webhook: only('w1'), principal: only(...of.principal) },
    manifest: { file, hash: loadManifest(file).hash }, journal: { dir: h.dir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
  } as MCPackConfig;
  const input: AssembleInput = {
    ...createBuildBackend(tools), serverInfo: { name: 'binding', version: '1.0.0' }, holdSweepMs: 0, enforceIo: HEALTHY_IO,
    ...(upstream === null ? {} : { upstream, listed }), ...(start.wrap === true ? { toolUpstream: 'wrap' } : {}),
    journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked', locks: table.provider(), compactionTimers: false, wall: () => h.clock.t, exit: () => undefined, ...(start.raw === undefined ? {} : { raw: start.raw }) },
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, log: (line: string) => h.logs.push(line) },
  };
  const started = await startAssembled(start.watch === true ? assemble(config, input) : assembleEnforcing(config, input));
  cleanups.push(() => started.handle.destroy({ timeoutMs: 0 }));
  const plan = ({ tools: of, limits, targets, ...rest }: Fields): Fields => ({ ...rest, tools: (of as string[]).map(full), ...(limits === undefined ? {} : { limits: named(limits as Fields) }), ...(targets === undefined ? {} : { targets: named(targets as Fields) }) });
  const agent: Served['agent'] = async (tool, args, operationId) =>
    textOf((await started.gate.callTool(started.stdioPrincipal!, ...(tool === 'declare_intent' ? ([tool, plan(args)] as const) : ([full(tool), args] as const)), new AbortController().signal, operationId === undefined ? {} : { operationId })) as CallToolResult);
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
      planId: before.plan.id, principalKey: ofHeld['principalKey'], role: 'agent', tool: 'up.refund', argHash: ofHeld['argHash'], policyHash: ofHeld['policyHash'], upstream: 'up',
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
      "MCPack: ended 1 call hold, 1 plan hold, 2 plans: a tool server's ID, address or credential changed, or a tool of your own is gone (hold.upstream_changed, plan.upstream_changed). None can be approved or used now; the agent asks again.",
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
    const other = upstreamBinding([{ upstream: 'up', route: { command: 'other', args: [], env: [] } }], [], g.keys!, {}).of(['up.wire']);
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
    expect(endedBy((await journal(h)).evidence).filter((r) => r['phase'] === 'denied').map((r) => [r['tool'], r['rulesFired']])).toEqual([['up.refund', ['plan.upstream_changed']], ['up.sync', ['plan.upstream_changed']]]);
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
    const names = Array.from({ length: 10 }, (_, i) => `t${i}`.padEnd(125, 'x'));
    // Alternates that bring `wire`'s largest stored hold to exactly the limit, as startup counts it.
    const alternates: string[] = [];
    const roles = ['agent', 'approver'];
    const fit = (list: readonly string[]): number => holdFitBytes('up.wire', roles, list);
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
    const used = Object.fromEntries(names.map((name) => [`up.${name}`, { calls: Number.MAX_SAFE_INTEGER, measure: Number.MAX_SAFE_INTEGER }]));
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
  const route = { command: 'node', args: ['server.js'], env: ['REGION'], cwd: '/srv' };
  const options = (): FingerprintOptions => ({ servers: new Map([['up', { forwardedEnv: { PATH: '/usr/bin', REGION: 'eu' }, secretFiles: [{ name: 'TOKEN', path: '/srv/token', bytes: Buffer.from('secret\n') }] }]]) });
  const [C1, C2] = [fixed('c1', 1), fixed('c2', 6)];
  const at = (content: LoadedKey, retired: LoadedKey[] = [], sources: readonly ToolSource[] = [{ upstream: 'up', route }]) => upstreamBinding(sources, [], rings(content, retired), options());
  const item = (binding?: KeyedDigest | null) => ({ tool: 'up.wire', ...(binding === undefined ? {} : { binding }) });

  it('is made under every loaded content key, so a content-key change alone changes nothing; under a key not loaded, or null, it never matches', () => {
    const made = at(C1).of(['up.wire'])!;
    const after = at(C2, [C1]);
    expect(after.of(['up.wire'])).toMatch(/^hmac-sha384:c2:/);
    expect([made, after.of(['up.wire']), null, undefined].map((stored) => after.compare(item(stored)))).toEqual(['same', 'same', 'changed', 'unbound']);
    expect(at(C2).compare(item(made))).toBe('changed');
    expect(at(C1, [], [{ upstream: 'renamed', route }]).compare(item(made))).toBe('changed');
    expect(at(C2, [C1], [{ upstream: 'up', route: { ...route, cwd: '/other' } }]).compare(item(made))).toBe('changed');
    const none = at(C1, [], [{ upstream: 'local' }]);
    expect([none.of(['up.wire']), ...[null, undefined, made].map((stored) => none.compare(item(stored)))]).toEqual([null, 'same', 'same', 'changed']);
  });

  it('AC7: the stdio fingerprint has a pinned value (the one from main at b50028e, less identity.allowStaticOverHttp, the route in a list)', () => {
    const from = { config: {}, roles: undefined, identity: { issuers: new Map(), resources: {}, authorizationServers: [] }, toolSources: [{ upstream: 'up', route }] } as unknown as FingerprintSource;
    expect(configFingerprint(from, rings(C1), options())).toBe('sha384:398efa54bb30f6287a041182e7e107fc5aaddf592ec2f47a80e03ac2407a9c8cc2e7a79f69f30151abb0a3458104d499');
  });
});

// ─── PR 4b: keys that changed, dead letters, and the person's limits (HU-R4, HU-R6, HU-R8) ───

const OTHER: Start = { upstream: route({}, 'mk-other') };
type Ids = Awaited<ReturnType<typeof one>>;
const C1 = ring(KEYS['c1']!);
const lines = (h: JournalHome): string[] => h.logs.filter((l) => /ended (?!by)/.test(l));

/** The journal's state as it is on disk, whoever wrote it last. */
async function disk(h: JournalHome): Promise<Map<string, Fields>> {
  const state = new Map<string, Fields>();
  await inspectJournal(join(h.dir, 'journal'), createFileOps(), {
    onBatch: (batch) => {
      for (const r of batch.records) if (r.kind === 'state') r.value === null ? state.delete(r.key) : state.set(r.key, r.value as Fields);
    },
  });
  return state;
}
/** The status of each item of {@link one}, all made under `c1`. */
const statuses = (state: Map<string, Fields>, ids: Ids): Record<keyof Ids, unknown> =>
  Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, state.get(name === 'plan' || name === 'pendingPlan' ? planKeyOf(C1, id) : holdKeyOf(C1, id))?.['status']])) as Record<keyof Ids, unknown>;
const UNTOUCHED = { plan: 'approved', pendingPlan: 'pending', planHold: 'pending', call: 'pending', running: 'executing', uncertain: 'uncertain' };
/** How many entries the one person's admission record under `c1` has: open plans, waiting holds, above-cap requests. */
function counted(state: Map<string, Fields>): number[] {
  const [user] = [...state].filter(([at]) => at.startsWith('admission/user/hmac-sha384:c1:')).map(([, value]) => value as unknown as UserAdmission);
  return [user!.open.length, user!.holds.length, user!.aboveCap.length];
}
/** The items of {@link one} an `upstream_changed` record names, by name. */
function recordedOf(evidence: readonly Fields[], state: Map<string, Fields>, ids: Ids): string[] {
  const names = new Map<unknown, string>([[ids.call, 'call'], [ids.planHold, 'planHold'], ...(['plan', 'pendingPlan'] as const).map((name) => [state.get(planKeyOf(C1, ids[name]))!['id'], name] as const)]);
  return endedBy(evidence).map((r) => names.get(r['holdId'] ?? r['planId'])!).sort();
}

describe('HU-R6: a deployment key changed since the items were made', () => {
  const P2: Start['keys'] = { principal: ['p2', 'p1'] };
  it.each<[string, Start['keys'], boolean, string[]]>([
    ['the principal key, at this start', P2, false, ['call', 'planHold']],
    ['the principal key, at an earlier start', P2, true, ['call', 'planHold']],
    ['the request key, the old one not loaded', { request: ['r2'] }, false, ['pendingPlan', 'plan']],
    ['the request key, the old one retired', { request: ['r2', 'r1'] }, false, ['call', 'pendingPlan', 'plan', 'planHold']],
    ["the request key's bytes, under the same ID", { request: ['r1 replaced'] }, false, ['pendingPlan', 'plan']],
    ['both, the old request key not loaded', { ...P2, request: ['r2'] }, false, []],
  ])('%s: every start serves, and a changed server ends each item, with its record where one can be made', async (_, keys, earlier, recorded) => {
    for (const change of [{}, OTHER]) {
      const { h, table } = await home();
      const first = await serve(h, table);
      const brief = (await declare(first, 'refund', 1, 60)).plan_handle;
      h.clock.t += 61_000;
      const ids = await one(first);
      const requests = [ids.call, ids.planHold].map((id) => requestKeyOf(holdKeyOf(C1, id)));
      const { dedupeKey } = await holdOf(first, ids.call);
      await stop(first);
      if (earlier) await stop(await serve(h, table, { generation: 2, keys: keys! }));
      const past = await journal(h);
      expect(counted(await disk(h))).toEqual([2, 2, 1]);

      const g = await serve(h, table, { generation: 3, keys: keys!, ...change });
      const [now, state] = [await journal(h), await disk(h)];
      expect(await g.agent('wire', { amount: 7 })).toContain('"status":"held"');
      expect(state.get(planKeyOf(C1, brief))!['status']).toBe('approved');
      if (change !== OTHER) {
        expect([statuses(state, ids), endedBy(now.evidence), lines(h)]).toEqual([UNTOUCHED, [], []]);
        continue;
      }
      expect(statuses(state, ids)).toEqual({ ...UNTOUCHED, plan: 'closed', pendingPlan: 'closed', planHold: 'expired', call: 'expired' });
      for (const id of [ids.call, ids.planHold]) expect(state.get(holdKeyOf(C1, id))).toMatchObject({ refusal: 'upstream_changed', tombstoneUntil: expect.any(Number) });
      expect([...requests, dedupeKey].filter((at) => state.has(at))).toEqual([]);
      expect(recordedOf(now.evidence, state, ids)).toEqual(recorded);
      const events = [ids.call, ids.planHold].filter((_id, i) => recorded.includes(['call', 'planHold'][i]!));
      expect(now.events.slice(past.events.length).filter((e) => e['type'] === 'hold.expired').map((e) => e['holdId']).sort()).toEqual(events.sort());
      // Only what ended with a record is given back.
      const has = (...names: string[]): number => names.filter((name) => !recorded.includes(name)).length;
      expect(counted(state)).toEqual([has('plan', 'pendingPlan'), has('call', 'planHold'), has('planHold')]);
      const n = (name: string): number => (recorded.includes(name) ? 1 : 0);
      expect(lines(h)).toEqual([
        ...(recorded.length === 0 ? [] : [upstreamChangedLine({ holds: n('call'), planHolds: n('planHold'), plans: n('plan') + n('pendingPlan') })]),
        ...(recorded.length === 4 ? [] : [endedUnrecordedLine(4 - recorded.length)]),
      ]);
      await stop(g);
      await stop(await serve(h, table, { generation: 3, keys: keys!, ...change }));
      expect(lines(h)).toHaveLength(recorded.length === 0 || recorded.length === 4 ? 1 : 2);
    }
    expect(endedUnrecordedLine(3)).toBe('MCPack: 3 holds and plans were ended without a record of their own, because a deployment key has changed since they were made.');
  });

  it('an item that ends as legacy too: the plan under the retired principal key without a record, in no other count; a v: 1 hold already approved gives nothing back again', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await one(first);
    // Still waiting, and counted until the same instant as the approved one was.
    const waiting = await held(first, 'wire', { amount: 5 });
    expect((await holdOf(first, waiting)).expiresAt).toBe((await holdOf(first, ids.running)).expiresAt);
    for (const at of [holdKeyOf(C1, ids.call), planKeyOf(C1, ids.plan)]) await rewrite(first, at, unbound);
    await rewrite(first, holdKeyOf(C1, ids.running), (value) => ({ ...value, v: 1, status: 'approved', executions: [] }));
    await stop(first);
    expect(counted(await disk(h))).toEqual([2, 3, 1]);
    await serve(h, table, { generation: 2, keys: P2! });
    expect(endedBy((await journal(h)).evidence, '.legacy').map((r) => r['holdId']).sort()).toEqual([ids.call, ids.running].sort());
    expect(statuses(await disk(h), ids)).toEqual({ ...UNTOUCHED, call: 'expired', running: 'expired', plan: 'closed' });
    expect(counted(await disk(h))).toEqual([2, 2, 1]);
    expect(lines(h)).toEqual([expect.stringContaining('ended 2 call holds written before this version'), endedUnrecordedLine(1)]);
  });

  it.each<[string, (ids: Ids) => string, Fields, RegExp]>([
    ['a hold ID that the loaded key it was sealed under does not open', (ids) => holdKeyOf(C1, ids.call), { sealedId: `aes256gcm:r1:${'A'.repeat(64)}` }, /could not be opened/],
    ['a record the journal refuses for another reason', (ids) => planKeyOf(C1, ids.plan), { policyHash: 'sha384:none' }, /\(record_invalid\); start again/],
  ])('any other failure refuses the start, and is no missing key: %s', async (_, at, change, refusal) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await one(first);
    await rewrite(first, at(ids), (value) => ({ ...value, ...change }));
    await stop(first);
    await expect(serve(h, table, { generation: 2, ...OTHER })).rejects.toThrow(refusal);
    expect((await disk(h)).get(at(ids))!['status']).toMatch(/pending|approved/);
    expect(lines(h)).toEqual([]);
  });
});

describe('HU-R6: a content-key switch at the same start', () => {
  const C2: Start['keys'] = { content: ['c2', 'c1'] };
  it.each<[string, Start['keys']]>([['', C2], [' and a new principal key', { ...C2, principal: ['p2', 'p1'] }]])('with the old key%s: what does not match ends with its record and its limits inside the switch, one line in all', async (_, keys) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const brief = (await declare(first, 'refund', 1, 60)).plan_handle;
    h.clock.t += 61_000;
    const ids = await one(first);
    await stop(first);
    const g = await serve(h, table, { generation: 2, keys: keys!, ...OTHER });
    const [{ evidence, events }, state] = [await journal(h), await disk(h)];
    expect(recordedOf(evidence, state, ids)).toEqual(['call', 'pendingPlan', 'plan', 'planHold']);
    for (const r of endedBy(evidence)) expect(r).toMatchObject({ outcome: 'deny', principalKey: expect.stringMatching(/^hmac-sha384:p1:/), decisionId: expect.stringMatching(/^upc_/) });
    expect(endedBy(evidence).find((r) => r['holdId'] === ids.call)).toMatchObject({ argHash: expect.stringMatching(/^hmac-sha384:c1:/), upstream: 'up' });
    expect(events.filter((e) => e['type'] === 'hold.expired').map((e) => e['holdId']).sort()).toEqual([ids.call, ids.planHold].sort());
    expect(statuses(state, ids)).toEqual({ plan: 'closed', pendingPlan: 'closed', planHold: 'expired', call: 'expired', running: 'uncertain', uncertain: 'uncertain' });
    // One already expired closes with the switch, without a record.
    expect(state.get(planKeyOf(C1, brief))!['status']).toBe('closed');
    expect(counted(state)).toEqual([0, 0, 0]);
    expect(lines(h)).toEqual([upstreamChangedLine({ holds: 1, planHolds: 1, plans: 2 })]);
    expect(JSON.parse(await g.agent('wire', { amount: 1 }))).toMatchObject({ status: 'held' });
  });

  it.each<[string, Start]>([['without the old key, a changed server', { keys: { content: ['c2'] }, ...OTHER }], ['with the old key, an unchanged server', { keys: C2! }]])('%s: the items close as before, with no record, no line and nothing given back', async (_, start) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await one(first);
    await stop(first);
    const g = await serve(h, table, { generation: 2, answers: true, ...start });
    const [{ evidence }, state] = [await journal(h), await disk(h)];
    expect([endedBy(evidence), lines(h)]).toEqual([[], []]);
    expect(statuses(state, ids)).toMatchObject({ plan: 'closed', pendingPlan: 'closed', planHold: 'expired', call: 'closed', running: 'uncertain' });
    expect(counted(state)).toEqual([2, 2, 1]);
    if (start.upstream !== undefined) return;
    // A dead letter carried across it can be run again.
    const letter = state.get(holdKeyOf(C1, ids.running)) as unknown as CallHoldRecord;
    expect(await act(g, ids.running, letter, 'redispatch')).toEqual({ ok: true, status: 'executing', newExecutionId: expect.any(String) });
    await wait(async () => g.calls.length > 0);
    expect(g.calls).toEqual(['wire']);
  });

  it('an item whose principal key was retired earlier ends in the switch without a record, and is counted', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await one(first);
    await stop(first);
    await stop(await serve(h, table, { generation: 2, keys: { principal: ['p2', 'p1'] } }));
    await serve(h, table, { generation: 3, keys: { ...C2, principal: ['p2', 'p1'] }, ...OTHER });
    const state = await disk(h);
    expect(recordedOf((await journal(h)).evidence, state, ids)).toEqual(['call', 'planHold']);
    expect(statuses(state, ids)).toMatchObject({ plan: 'closed', pendingPlan: 'closed', planHold: 'expired', call: 'expired' });
    expect(counted(state)).toEqual([2, 0, 0]);
    expect(lines(h)).toEqual([upstreamChangedLine({ holds: 1, planHolds: 1, plans: 0 }), endedUnrecordedLine(2)]);
  });
});

describe('HU-R6: the edges of what ends an item', () => {
  it.each<[string, Fields]>([['a call hold', { kind: 'call' }], ['a plan hold', { kind: 'plan' }], ['a plan', {}]])('%s is left alone from the millisecond it expires', (_, item) => {
    const at = (now: number): unknown => endReason({ v: 1, status: 'pending', expiresAt: 1000, ...item } as unknown as CallHoldRecord, now, undefined, new Map());
    expect([at(999), at(1000)]).toEqual(['legacy', undefined]);
  });

  it.each<[string, Start]>([['the pass', OTHER], ['a content-key switch', { keys: { content: ['c2', 'c1'] } }], ['a switch with another server', { keys: { content: ['c2', 'c1'] }, ...OTHER }]])("%s frees a call hold's dedupe entry only while it points at that hold", async (_, start) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const [own, others] = await Promise.all([1, 2].map(async (amount) => holdOf(first, await held(first, 'wire', { amount }))));
    await rewrite(first, others!.dedupeKey, (entry) => ({ ...entry, holdKey: 'hold/another' }));
    await stop(first);
    await serve(h, table, { generation: 2, ...start });
    const state = await disk(h);
    expect([state.get(own!.dedupeKey), state.get(others!.dedupeKey)]).toEqual([undefined, expect.objectContaining({ holdKey: 'hold/another' })]);
  });

  it('a switch counts an item that ends with a record and gives something back as three: 42 to a batch of 128', async () => {
    const { h, table } = await home();
    const first = await serve(h, table, { roomy: true });
    for (let amount = 100; amount < 143; amount += 1) await held(first, 'wire', { amount });
    await stop(first);
    await serve(h, table, { roomy: true, generation: 2, keys: { content: ['c2', 'c1'] }, ...OTHER });
    const sizes: number[] = [];
    await inspectJournal(join(h.dir, 'journal'), createFileOps(), {
      onBatch: (batch) => void sizes.push(endedBy(batch.records.flatMap((r) => (r.kind === 'evidence' ? [r.record as unknown as Fields] : []))).length),
    });
    expect(sizes.filter((n) => n > 0)).toEqual([42, 1]);
  });
});

/** An operator's action on a dead letter; `settle_not_done` as the override role. */
const act = (g: Served, holdId: string, letter: CallHoldRecord, action: 'settle_done' | 'settle_not_done' | 'redispatch'): Promise<unknown> =>
  g.handle.approvals.act(action === 'settle_not_done' ? LEAD : separateApprover(), holdId, { action, executionId: letter.executions.at(-1)!.id, statementDigest: letter.statementDigest, ...(action === 'settle_not_done' ? { reason: 'checked the old account' } : {}) });

describe('HU-R4: a dead letter after the server changed', () => {
  it('is settled as done and as not done, is not run again, and can be once the old server is back', async () => {
    const { h, table } = await home();
    const first = await serve(h, table, { small: true });
    const letters: string[] = [];
    for (const amount of [1, 2, 3]) {
      letters.push(await held(first, 'wire', { amount }));
      await approve(first, letters.at(-1)!);
    }
    await wait(async () => (await Promise.all(letters.map((id) => holdOf(first, id)))).every((r) => r.status === 'uncertain'));
    const records = await Promise.all(letters.map((id) => holdOf(first, id)));
    await stop(first);

    const g = await serve(h, table, { small: true, generation: 2, answers: true, ...OTHER });
    const before = (await journal(h)).evidence.length;
    expect(await act(g, letters[0]!, records[0]!, 'redispatch')).toEqual({ ok: true, status: 'uncertain', refusal: 'upstream_changed' });
    const written = (await journal(h)).evidence.slice(before);
    expect(written).toEqual([expect.objectContaining({ phase: 'dead_letter', outcome: 'deny', rulesFired: ['hold.upstream_changed'], holdId: letters[0], tool: 'up.wire', upstream: 'up', approval: expect.objectContaining({ decision: 'redispatch' }) })]);
    expect(await holdOf(g, letters[0]!)).toEqual(records[0]);
    expect(await act(g, letters[1]!, records[1]!, 'settle_done')).toEqual({ ok: true, status: 'completed' });
    expect(await act(g, letters[2]!, records[2]!, 'settle_not_done')).toEqual({ ok: true, status: 'not_done' });
    expect([g.calls, lines(h)]).toEqual([[], []]);
    await stop(g);

    const back = await serve(h, table, { small: true, generation: 3, answers: true });
    expect(await act(back, letters[0]!, records[0]!, 'redispatch')).toEqual({ ok: true, status: 'executing', newExecutionId: expect.any(String) });
    await wait(async () => (await holdOf(back, letters[0]!)).status === 'completed');
    expect(back.calls).toEqual(['wire']);
  });

  it('one made under a plan stays refused then, since its plan ended with the change', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const { uncertain } = await one(first);
    const letter = await holdOf(first, uncertain);
    await stop(first);
    await stop(await serve(h, table, { generation: 2, ...OTHER }));
    const back = await serve(h, table, { generation: 3, answers: true });
    expect(await act(back, uncertain, letter, 'redispatch')).toEqual({ ok: true, status: 'uncertain', refusal: 'plan_expired' });
    expect(back.calls).toEqual([]);
  });
});

describe('HU-R8: what the pass ends stops counting toward its person', () => {
  /** A request a limit refuses, named by its rule. */
  const refused = async (h: JournalHome, g: Served, tool: string, args: Fields, rule: string): Promise<void> => {
    await g.agent(tool, args);
    expect((await journal(h)).evidence.at(-1)).toMatchObject({ outcome: 'deny', rulesFired: [rule] });
  };
  const plan = (calls: number): Fields => ({ goal: 'work', tools: ['refund'], limits: { refund: { max_calls: calls } } });

  it('a person at each limit asks again at once, up to the limit and no further; the creation rate and the deployment-wide count stay', async () => {
    const { h, table } = await home();
    const first = await serve(h, table, { small: true });
    await declare(first, 'refund', 5);
    // One above-cap plan approved, so only the plan is left to give its request back; one still waiting.
    expect(await approve(first, (await declare(first, 'refund', 50)).hold_id!)).toMatchObject({ ok: true, status: 'approved' });
    await declare(first, 'refund', 50);
    for (const amount of [1, 2]) await held(first, 'wire', { amount });
    await refused(h, first, 'declare_intent', plan(5), 'plan.open_limit');
    await refused(h, first, 'wire', { amount: 3 }, 'hold.pending_hold_limit');
    await stop(first);
    const before = await disk(h);
    expect(counted(before)).toEqual([3, 3, 2]);

    const g = await serve(h, table, { small: true, generation: 2, ...OTHER });
    const after = await disk(h);
    const person = [...before.keys()].find((at) => at.startsWith('admission/user/'))!;
    expect(after.get(person)).toEqual({ ...before.get(person), open: [], holds: [], aboveCap: [] });
    expect(after.get('admission/deployment')).toEqual(before.get('admission/deployment'));
    for (let i = 0; i < 2; i += 1) expect((await declare(g, 'refund', 50)).hold_id).toBeDefined();
    await refused(h, g, 'declare_intent', plan(50), 'plan.above_cap_limit');
    await held(g, 'wire', { amount: 1 });
    await refused(h, g, 'wire', { amount: 2 }, 'hold.pending_hold_limit');
    await declare(g, 'refund', 5);
    await refused(h, g, 'declare_intent', plan(5), 'plan.open_limit');
  });

  it('a denied and an expired request keep counting (D-18-49), and two copies that start together end each item, and give it back, once', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    await declare(first, 'refund', 50, 60);
    h.clock.t += 61_000;
    // Made at one instant, so they count under the same ones: given back twice, the denied request's entries would go too.
    const [no, waiting] = [(await declare(first, 'refund', 50)).hold_id!, (await declare(first, 'refund', 50)).hold_id!];
    const call = await held(first, 'wire', { amount: 1 });
    const view = await first.handle.approvals.get(separateApprover(), no);
    expect(await first.handle.approvals.decide(separateApprover(), no, { decision: 'deny', statementDigest: view!.statementDigest })).toMatchObject({ ok: true, status: 'denied' });
    await stop(first);
    expect(counted(await disk(h))).toEqual([2, 4, 3]);
    await Promise.all([serve(h, table, { generation: 2, ...OTHER }), serve(h, table, { generation: 2, ...OTHER })]);
    expect(counted(await disk(h))).toEqual([1, 2, 2]);
    const ended = endedBy((await journal(h)).evidence);
    expect([ended.length, ended.map((r) => r['holdId']).filter(Boolean).sort()]).toEqual([3, [call, waiting].sort()]);
  });

  it.each([1, 2, 3, 4])('the disk fails at item %i: an item still counts exactly when it is untouched, and the next start gives the rest back once', async (at) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await one(first);
    await stop(first);
    let batches = 0;
    const fs = faultFs().before('write', (_fd, buffer) => {
      if (Buffer.from(buffer as Uint8Array).includes('.upstream_changed') && (batches += 1) >= at) throw sysError('EIO', 'write');
    });
    await expect(serve(h, table, { generation: 2, ...OTHER, raw: fs.raw })).rejects.toThrow(/MCPack: /);
    const state = await disk(h);
    const now = statuses(state, ids);
    const live = (...names: (keyof Ids)[]): number => names.filter((name) => now[name] === UNTOUCHED[name]).length;
    expect(live('plan', 'pendingPlan', 'planHold', 'call')).toBe(5 - at);
    expect(counted(state)).toEqual([live('plan', 'pendingPlan'), live('planHold', 'call'), live('planHold')]);
    await serve(h, table, { generation: 2, ...OTHER });
    expect(counted(await disk(h))).toEqual([0, 0, 0]);
  });

  it("a write to the person's admission record between the pass's read and its batch isn't lost", async () => {
    const { h, table } = await home();
    const g = await serve(h, table);
    const { store, keys } = { store: g.journal!.store()!, keys: g.keys! };
    const call = await held(g, 'wire', { amount: 1 });
    await rewrite(g, holdKeyOf(C1, call), unbound);
    const person = [...(await disk(h)).keys()].find((at) => at.startsWith('admission/user/'))!;
    let batches = 0;
    const raced = Object.assign(Object.create(store) as typeof store, {
      get: store.get.bind(store), scan: store.scan.bind(store),
      commit: async (batch: Parameters<typeof store.commit>[0]) => {
        if ((batches += 1) === 1) await rewrite(g, person, (user) => ({ ...user, aboveCap: [1] }));
        return store.commit(batch);
      },
    });
    const holds = createHoldStore({ store: raced, contentKey: () => keys.content, principalKey: () => keys.principal, requestKey: () => keys.request, now: () => g.gate.now() });
    expect(await runLegacyPass({ store: raced, holds, now: () => g.gate.now(), binding: upstreamBinding([{ upstream: 'up', route: { command: 'other', args: [], env: [] } }], [], keys, {}) })).toEqual({ holds: 1, planHolds: 0, plans: 0 });
    expect([batches, (await disk(h)).get(person)]).toEqual([2, expect.objectContaining({ holds: [], aboveCap: [1] })]);
  });

  it("a watch copy's plan is given back where watch counted it", async () => {
    const { h, table } = await home();
    const first = await serve(h, table, { watch: true });
    await declare(first, 'refund', 5);
    await stop(first);
    const open = async (): Promise<unknown[]> => [...(await disk(h))].filter(([at]) => at.startsWith('admission/watch/user/')).map(([, value]) => (value as unknown as UserAdmission).open.length);
    expect(await open()).toEqual([1]);
    await serve(h, table, { watch: true, generation: 2, ...OTHER });
    expect(await open()).toEqual([0]);
  });
});

/** A small seeded generator (mulberry32), so a failing walk can be run again. */
const seeded = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};

describe('HU-R6: no order of key changes leaves a deployment that cannot start', () => {
  /** One of each kind and state: {@link one}'s live, running and uncertain items, a completed and a denied one and, `approving`, an approved plan hold. */
  async function everything(g: Served, approving: boolean): Promise<void> {
    await one(g);
    const [denied, approved, done] = [(await declare(g, 'refund', 51)).hold_id!, (await declare(g, 'refund', 52)).hold_id!, await held(g, 'wire', { amount: ANSWERED })];
    const view = await g.handle.approvals.get(separateApprover(), denied);
    expect(await g.handle.approvals.decide(separateApprover(), denied, { decision: 'deny', statementDigest: view!.statementDigest })).toMatchObject({ ok: true });
    if (approving) expect(await approve(g, approved)).toMatchObject({ ok: true });
    expect(await approve(g, done)).toMatchObject({ ok: true });
    await wait(async () => (await holdOf(g, done)).status === 'completed');
  }
  const HOUR = 3_600_000;
  const sweep = (h: JournalHome, g: Served) =>
    createHoldStore({ store: g.journal!.store()!, contentKey: () => g.keys!.content, principalKey: () => g.keys!.principal, requestKey: () => g.keys!.request, now: () => h.clock.t }).sweep();
  const compact = (g: Served) => g.journal!.store()!.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });

  it.each([['kept', ['c2', 'c1']], ['dropped', ['c2']]])('what a content-key change closes, the old key %s, loses its request, and a principal-key change after it starts; the sweep removes it once its time is up', async (_, content) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const holds = [(await declare(first, 'refund', 50)).hold_id!, await held(first, 'wire', { amount: 1 })].map((id) => holdKeyOf(C1, id));
    await stop(first);
    await stop(await serve(h, table, { generation: 2, keys: { content } }));
    const state = await disk(h);
    const times = { finishedAt: expect.any(Number), tombstoneUntil: expect.any(Number) };
    expect(holds.map((at) => state.get(at))).toEqual([expect.objectContaining({ status: 'expired', ...times }), expect.objectContaining({ status: 'closed', ...times })]);
    expect(holds.filter((at) => state.has(requestKeyOf(at)))).toEqual([]);
    const g = await serve(h, table, { generation: 3, keys: { content, principal: ['p2', 'p1'] } });
    h.clock.t += 60 * HOUR;
    await sweep(h, g);
    expect([...(await disk(h)).keys()].filter((at) => holds.includes(at))).toEqual([]);
  });

  it('a journal where an earlier build left a closed plan hold with its request starts again', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const at = holdKeyOf(C1, (await declare(first, 'refund', 50)).hold_id!);
    // As that build's switch left it: only the status changed.
    await rewrite(first, at, (hold) => ({ ...hold, status: 'expired' }));
    await stop(first);
    await stop(await serve(h, table, { generation: 2, keys: { content: ['c2', 'c1'] } }));
    expect((await disk(h)).has(requestKeyOf(at))).toBe(true);
    await serve(h, table, { generation: 3, keys: { content: ['c2', 'c1'], principal: ['p2', 'p1'] } });
    expect((await disk(h)).get(at)).toMatchObject({ status: 'expired', principalKey: expect.stringMatching(/^hmac-sha384:p1:/) });
  });

  it('content, principal and request keys changed in a seeded random order over several starts, old keys kept or dropped, the server the same or another, with items of every kind and age', async () => {
    const seen = new Set<string>();
    const walk = async (seed: number): Promise<void> => {
      const random = seeded(seed);
      const pick = <T,>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
      const { h, table } = await home();
      const keys = { content: ['c1'], principal: ['p1'], request: ['r1'] };
      const next = { content: 2, principal: 2, request: 2 };
      const trail: string[] = [];
      // Compaction refuses an approved plan hold from before a content-key change (a gap of its own), so a walk has one or the other.
      const compacts = seed % 2 === 0;
      let start: Start = {};
      for (let generation = 1; generation <= 6; generation += 1) {
        const g = await serve(h, table, { ...start, roomy: true, generation, keys: { ...keys } }).catch((error: unknown) => {
          throw new Error(`walk ${seed}, after ${trail.join('; ')}: ${(error as Error).message}`);
        });
        if (random() < 0.7) await everything(g, !compacts);
        if (random() < 0.3) await sweep(h, g);
        if (compacts && random() < 0.4) trail.push(`compacted: ${JSON.stringify(await compact(g))}`);
        await stop(g);
        const changed = pick([['content'], ['principal'], ['content'], ['principal'], ['request'], ['content', 'principal'], ['content', 'request'], ['content', 'principal', 'request']] as const);
        const keep = random() < 0.6;
        for (const purpose of changed) keys[purpose] = [`${purpose[0]}${next[purpose]++}`, ...(keep ? keys[purpose] : [])];
        start = random() < 0.4 ? OTHER : {};
        const later = pick([0, 0, 2 * HOUR, 60 * HOUR, 24 * 9 * HOUR]);
        h.clock.t += later;
        seen.add(changed.join('+'));
        trail.push(`${changed.join('+')} (old ${keep ? 'kept' : 'dropped'}${start === OTHER ? ', another server' : ''}, ${later / HOUR} h later)`);
      }
    };
    await Promise.all(Array.from({ length: 24 }, (_, i) => walk(i + 1)));
    expect(seen.size).toBe(6);
  }, 60_000);
});
