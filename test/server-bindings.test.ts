/**
 * Approvals and plans are bound to the tool servers of their own tools (21D; docs/contracts.md §6.4), with two and three
 * servers: GW-B1 to GW-B6. The digests by themselves, then a served gate over a real journal, in process: each start of
 * {@link serve} is one configuration over the same journal. One server: `test/upstream-binding.test.ts`. Real copies:
 * `test/multi-copy/upstream-binding.multi.ts`.
 */
import { writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import { keyedDigest } from '../src/crypto/digest.js';
import type { KeyedDigest } from '../src/crypto/digest.js';
import { holdKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import { inspectJournal } from '../src/journal/recover.js';
import type { DeploymentKeys, LoadedKey } from '../src/keys/provider.js';
import { configFingerprint, UPSTREAM_BINDING_LABEL, upstreamBinding } from '../src/manifest/fingerprint.js';
import type { FingerprintSource, ServerValues, UpstreamBinding } from '../src/manifest/fingerprint.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { HttpRoute, StdioRoute, ToolSource } from '../src/manifest/manifest.js';
import { planKeyOf } from '../src/plans/plan-store.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { startAssembled } from '../src/serve.js';
import type { Assembled, ServerInput } from '../src/serve.js';
import type { MCPackConfig } from '../src/types.js';
import { serverIdOf } from '../src/upstream-names.js';
import { textOf } from './support/counting-upstream.js';
import { assembleEnforcing, HEALTHY_IO } from './support/enforce.js';
import { faultFs, sysError } from './support/fault-fs.js';
import { journalHome, key, lockTable, ring } from './support/journal-gate.js';
import type { JournalHome } from './support/journal-gate.js';
import { separateApprover, separateApproverMapping } from './support/separate-approver.js';

type Fields = Record<string, unknown>;

/** A remote server. Every one has its credential in the header `Authorization`. */
const remote = (id: string, credential = `${id}-credential`, url = `https://${id}.example/mcp`): ServerInput => ({
  id,
  http: { transport: 'http', url, headers: [], secretHeaders: [{ name: 'Authorization', path: `/secrets/${id}`, scheme: 'Bearer' }], idleTimeoutMs: 300_000 },
  secrets: [{ name: 'Authorization', path: `/secrets/${id}`, bytes: Buffer.from(credential) }],
});
/** One MCPack starts itself, its account in a variable. */
const local = (id: string, account = 'one'): ServerInput => ({ id, command: `/opt/${id}`, args: [], env: ['ACCOUNT'], forwardedEnv: { PATH: '/usr/bin', ACCOUNT: account } });

const THREE = [remote('crm'), remote('mail'), local('files')];

// ─── The digests ───────────────────────────────────────────────────────────────

// Each a random key, so one for the file.
const [C1, C2, R1, S1, W1, P1] = ['c1', 'c2', 'r1', 's1', 'w1', 'p1'].map(key) as [LoadedKey, LoadedKey, LoadedKey, LoadedKey, LoadedKey, LoadedKey];
const keysOf = (content = ring(C1)): DeploymentKeys => ({ content, request: ring(R1), requestState: ring(S1), webhook: ring(W1), principal: ring(P1) }) as unknown as DeploymentKeys;
const sources = (servers: readonly ServerInput[]): ToolSource[] =>
  servers.map(({ id, http, command, args, env }) => ({ upstream: id, route: http ?? ({ command, args, env } as StdioRoute) }));
const values = (servers: readonly ServerInput[]): ReadonlyMap<string, ServerValues> => new Map(servers.map(({ id, forwardedEnv, secrets }) => [id, { ...(forwardedEnv === undefined ? {} : { forwardedEnv }), ...(secrets === undefined ? {} : { secretFiles: secrets }) }]));
const bindingOf = (servers: readonly ServerInput[], own: readonly string[] = [], keys = keysOf()): UpstreamBinding => upstreamBinding(sources(servers), [...own, ...servers.map(({ id }) => `${id}.pay`)], keys, { servers: values(servers) });

describe('the digest over the servers of the tools an item names', () => {
  const now = bindingOf(THREE, ['note']);
  /** What an item naming `tools`, made under {@link THREE}, is at a start with `servers`. */
  const at = (servers: readonly ServerInput[], tools: readonly string[], own: readonly string[] = ['note']): string => bindingOf(servers, own).compare({ tools, binding: now.of(tools) });

  it("is the outer digest of each server's ID and its own digest, sorted by ID, whatever the order and number of its tools", () => {
    const digest = (value: unknown): KeyedDigest => keyedDigest(ring(C1), UPSTREAM_BINDING_LABEL, Buffer.from(canonicalise(value), 'utf8'));
    const inner = (id: string): KeyedDigest =>
      digest({
        v: 1, transport: 'http', url: `https://${id}.example/mcp`, headers: [],
        secretHeaders: [{ name: 'authorization', scheme: 'Bearer', digest: keyedDigest(ring(C1), 'mcpack-secret-file-v1', Buffer.from(`${id}-credential`)) }],
      });
    const both = digest({ v: 2, upstreams: ['crm', 'mail'].map((id) => ({ id, binding: inner(id) })) });
    expect(now.of(['crm.pay'])).toBe(digest({ v: 2, upstreams: [{ id: 'crm', binding: inner('crm') }] }));
    for (const tools of [['crm.pay', 'mail.pay'], ['mail.pay', 'crm.pay'], ['mail.wire', 'note', 'crm.pay', 'mail.pay']]) expect(now.of(tools)).toBe(both);
    expect(bindingOf([...THREE].reverse()).of(['crm.pay', 'mail.pay'])).toBe(both);
  });

  it('changes with a server the item names, and only with that', () => {
    const items = [['crm.pay'], ['mail.pay'], ['files.pay'], ['crm.pay', 'mail.pay'], ['mail.pay', 'files.pay'], ['crm.pay', 'mail.pay', 'files.pay'], ['note']];
    const [crm, mail, files] = THREE as [ServerInput, ServerInput, ServerInput];
    const swapped = [remote('crm', 'mail-credential', 'https://mail.example/mcp'), remote('mail', 'crm-credential', 'https://crm.example/mcp'), files];
    const rows: [string, readonly ServerInput[], (tool: string) => boolean][] = [
      ['nothing', THREE, () => false],
      ["one server's credential, in the header that both have", [crm, remote('mail', 'other'), files], (tool) => tool.startsWith('mail.')],
      ["one server's address", [remote('crm', 'crm-credential', 'https://crm2.example/mcp'), mail, files], (tool) => tool.startsWith('crm.')],
      ["a local server's variable", [crm, mail, local('files', 'two')], (tool) => tool.startsWith('files.')],
      ['two servers that swap address and credential', swapped, (tool) => /^(crm|mail)\./.test(tool)],
      ['one added', [...THREE, remote('extra')], () => false],
      ['one removed', [mail, files], (tool) => tool.startsWith('crm.')],
      ['one renamed', [{ ...crm, id: 'crm-eu' }, mail, files], (tool) => tool.startsWith('crm.')],
    ];
    for (const [name, servers, changes] of rows) for (const tools of items) expect([name, tools, at(servers, tools)]).toEqual([name, tools, tools.some(changes) ? 'changed' : 'same']);
  });

  it('an own tool alone is bound to nothing and counts as changed once it is gone; a missing binding is an earlier build\'s, also then; null never matches a server\'s tool', () => {
    expect(now.of(['note'])).toBeNull();
    for (const tools of [['note'], ['note', 'crm.pay']]) expect([at(THREE, tools), at(THREE, tools, [])]).toEqual(['same', 'changed']);
    expect([['note'], ['crm.pay']].map((tools) => now.compare({ tools }))).toEqual(['unbound', 'unbound']);
    // As a deployment in build mode, whose tools may have dots, left them: a server that isn't configured is not "none".
    expect([['crm.pay'], ['gone.pay'], ['note', 'gone.pay']].map((tools) => now.compare({ tools, binding: null }))).toEqual(['changed', 'changed', 'changed']);
    expect(now.compare({ tools: ['note'], binding: now.of(['crm.pay']) })).toBe('changed');
    expect(() => now.of(['crm.pay', 'gone.pay'])).toThrow(/internal/);
  });

  it('is compared under the key the stored value names, a retired one too, inner digests included', () => {
    const old = now.of(['crm.pay', 'mail.pay']);
    const item = { tools: ['crm.pay', 'mail.pay'], binding: old };
    const later = (servers: readonly ServerInput[], content = ring(C2, [C1])) => bindingOf(servers, [], keysOf(content)).compare(item);
    const other = [THREE[0]!, remote('mail', 'other'), THREE[2]!];
    expect([later(THREE), later(other), later(THREE, ring(C2))]).toEqual(['same', 'changed', 'changed']);
  });

  it('reads the tools by the kind of item, and a held call through its plan', () => {
    const [plan, call] = [{ tools: ['crm.pay', 'mail.pay'], binding: now.of(['crm.pay', 'mail.pay']) }, { tool: 'mail.pay', binding: now.of(['mail.pay']) }];
    const planHold = { tool: 'declare_intent', planScope: { tools: plan.tools }, binding: plan.binding };
    const next = bindingOf([remote('crm', 'other'), ...THREE.slice(1)]);
    expect([next.compare(plan), next.compare(planHold), next.compare(call), next.compare(call, plan)]).toEqual(['changed', 'changed', 'same', 'changed']);
    expect([now.compare(plan), now.compare(planHold), now.compare(call), now.compare(call, plan)]).toEqual(['same', 'same', 'same', 'same']);
  });

  it("the fingerprint holds every server's credential, each its own, in no order", () => {
    const of = (servers: readonly ServerInput[]): string =>
      configFingerprint({ config: {}, roles: undefined, identity: { issuers: new Map(), resources: {}, authorizationServers: [] }, toolSources: sources(servers) } as unknown as FingerprintSource, keysOf(), { servers: values(servers) });
    expect(of([...THREE].reverse())).toBe(of(THREE));
    const others = [[remote('crm', 'x'), remote('mail')], [remote('crm'), remote('mail', 'x')], [remote('crm', 'mail-credential'), remote('mail', 'crm-credential')], [remote('crm')], [remote('mail')]];
    expect(new Set([[remote('crm'), remote('mail')], ...others].map(of)).size).toBe(6);
  });

  it('a name says its server: the first dot ends the ID', () => {
    expect(['crm.pay', 'files.files.read', 'note', '.pay'].map(serverIdOf)).toEqual(['crm', 'files', undefined, '']);
  });
});

// ─── A served gate with several servers ────────────────────────────────────────

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

interface Start {
  readonly generation?: number;
  readonly servers?: readonly ServerInput[];
  readonly own?: readonly string[];
  /** What each server lists; default the names of {@link RULES}. */
  readonly lists?: readonly string[];
  /** Content keys, the active one first; the others are retired. */
  readonly content?: readonly LoadedKey[];
  /** No rulebook, but a risk engine that holds every call. */
  readonly engineOnly?: boolean;
  /** Every tool's handler timeout: long, but for a test that needs it to pass. */
  readonly timeoutMs?: number;
  readonly raw?: ReturnType<typeof faultFs>['raw'];
}
interface Served extends Assembled {
  readonly calls: string[];
  agent(tool: string, args: Fields, operationId?: string): Promise<string>;
}

/** An argument for which a tool never answers. */
const STUCK = 7;
const HOLD = { hold: { approvalThreshold: 0, approverRole: 'approver' }, deadLetter: { role: 'approver' }, sideEffects: 'once', effect: 'pay' };
/** Each server's tools: `pay` needs a plan and is held, `wire` is held, `read` needs a plan. An own tool is held. */
const RULES = { pay: { needsPlan: true, ...HOLD }, wire: { needsPlan: false, ...HOLD }, read: { needsPlan: true, sideEffects: 'retryable' } };

async function serve(h: JournalHome, table: ReturnType<typeof lockTable>, start: Start = {}): Promise<Served> {
  const { generation = 1, servers = THREE, own = ['note'], content = [C1], engineOnly = false, timeoutMs: handlerTimeoutMs = 60_000 } = start;
  const calls: string[] = [];
  const tool = (name: string): BuildToolDefinition =>
    ({
      name, description: name, inputSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 0 } }, required: ['n'] },
      handler: async (args: unknown) => {
        calls.push(name);
        return (args as Fields)['n'] === STUCK ? new Promise<string>(() => undefined) : 'done';
      },
    }) as BuildToolDefinition;
  const kinds = (start.lists ?? Object.keys(RULES)) as (keyof typeof RULES)[];
  const each = <T>(of: (id: string, kind: keyof typeof RULES) => T): T[] => servers.flatMap(({ id }) => kinds.map((kind) => of(id, kind)));
  const rulebook = {
    version: 1, planApproverRole: 'approver', admission: { openPlans: 50, pendingHolds: 50, perMinute: 600, burst: 100, deploymentWide: 1000 },
    planCaps: { '*': { aboveCapPerDay: 100, maxExpiresInSeconds: 86_400, tools: Object.fromEntries(servers.flatMap(({ id }) => ['pay', 'read'].map((kind) => [`${id}.${kind}`, { calls: 5 }]))) } },
    tools: Object.fromEntries([...each((id, kind) => [`${id}.${kind}`, { ...RULES[kind], handlerTimeoutMs }] as const), ...own.map((name) => [name, { ...RULES.wire, handlerTimeoutMs }] as const)]),
  };
  const file = join(h.root, `manifest-${generation}.json`);
  writeFileSync(file, JSON.stringify({
    mcpackManifest: 1, deployment: { id: 'servers', generation }, evidence: { profile: 'facts' }, hooks: engineOnly ? { riskEngine: '1' } : {}, rulebook: engineOnly ? null : rulebook,
    tools: [...each((id, kind) => manifestToolEntry(tool(kind), id)), ...own.map((name) => manifestToolEntry(tool(name), 'local'))],
  }));
  const only = (active: LoadedKey, ...retired: readonly LoadedKey[]) => ({ active: { id: active.id, key: active.key }, retired: retired.map(({ id, key: bytes }) => ({ id, key: bytes })) });
  const config = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } }, defaultRole: 'agent', roleMapping: separateApproverMapping('approver'),
    keys: { request: only(R1), requestState: only(S1), content: only(content[0]!, ...content.slice(1)), webhook: only(W1), principal: only(P1) },
    manifest: { file, hash: loadManifest(file).hash }, journal: { dir: h.dir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
    ...(engineOnly ? { riskEngine: { name: 'holds', version: '1', evaluateCall: () => ({ outcome: 'hold', rulesFired: [], scores: {}, hold: { approverRole: 'approver' } }) } } : {}),
  } as unknown as MCPackConfig;
  const started = await startAssembled(
    assembleEnforcing(config, {
      ...createBuildBackend([...each((id, kind) => tool(`${id}.${kind}`)), ...own.map(tool)]), serverInfo: { name: 'servers', version: '1.0.0' }, holdSweepMs: 0, enforceIo: HEALTHY_IO,
      // Own tools beside servers are PR 6's: pinned here as one more source without a route.
      upstream: [...servers.map((server) => ({ ...server, listed: kinds.map(tool) })), ...(own.length === 0 ? [] : [{ id: 'local', listed: own.map(tool) }])],
      journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked', locks: table.provider(), compactionTimers: false, wall: () => h.clock.t, exit: () => undefined, ...(start.raw === undefined ? {} : { raw: start.raw }) },
      evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, log: (line: string) => h.logs.push(line) },
    }),
  );
  cleanups.push(() => started.handle.destroy({ timeoutMs: 0 }));
  const agent: Served['agent'] = async (name, args, operationId) =>
    textOf((await started.gate.callTool(started.stdioPrincipal!, name, args, new AbortController().signal, operationId === undefined ? {} : { operationId })) as CallToolResult);
  return { ...started, calls, agent };
}

async function home(): Promise<{ h: JournalHome; table: ReturnType<typeof lockTable> }> {
  const h = await journalHome('mcpack-servers-');
  cleanups.push(() => rm(h.root, { recursive: true, force: true }));
  return { h, table: lockTable() };
}
const stop = (g: Served): Promise<void> => g.handle.destroy({ timeoutMs: 0 });

/** The records a start or a check wrote because a server changed. */
async function changedRecords(h: JournalHome): Promise<Fields[]> {
  const found: Fields[] = [];
  await inspectJournal(join(h.dir, 'journal'), createFileOps(), {
    onBatch: (batch) => {
      for (const r of batch.records) if (r.kind === 'evidence' && (r.record as unknown as Fields)['rulesFired']?.toString().endsWith('.upstream_changed') === true) found.push(r.record as unknown as Fields);
    },
  });
  return found;
}

const declare = async (g: Served, tools: readonly string[], calls = 5): Promise<{ plan_handle: string; hold_id?: string }> =>
  JSON.parse(await g.agent('declare_intent', { goal: 'work', tools, limits: Object.fromEntries(tools.map((name) => [name, { max_calls: calls }])) })) as { plan_handle: string; hold_id?: string };
const held = async (g: Served, tool: string, args: Fields): Promise<string> => (JSON.parse(await g.agent(tool, args)) as { hold_id: string }).hold_id;
async function approve(g: Served, holdId: string): Promise<unknown> {
  const view = await g.handle.approvals.get(separateApprover(), holdId);
  return g.handle.approvals.decide(separateApprover(), holdId, { decision: 'approve', statementDigest: view!.statementDigest });
}
/** Every item here is made under `c1`. */
const holdOf = async (g: Served, holdId: string): Promise<CallHoldRecord> => (await g.journal!.store()!.get<CallHoldRecord>(holdKeyOf(ring(C1), holdId), { fresh: true }))!.value;
const planOf = async (g: Served, handle: string): Promise<PlanRecord> => (await g.journal!.store()!.get<PlanRecord>(planKeyOf(ring(C1), handle), { fresh: true }))!.value;
async function wait(until: () => Promise<boolean>): Promise<void> {
  while (!(await until())) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** What waits in {@link waiting}, and the servers it depends on: a held call's own and its plan's. */
const NEEDS = {
  planCrm: ['crm'], planMail: ['mail'], planBoth: ['crm', 'mail'], planThree: ['crm', 'mail', 'files'], askedPlan: ['crm', 'files'], askedHold: ['crm', 'files'],
  wireCrm: ['crm'], wireMail: ['mail'], wireFiles: ['files'], note: [], payMail: ['mail'], payMailBoth: ['crm', 'mail'], payFilesThree: ['crm', 'mail', 'files'],
} as const;
type Name = keyof typeof NEEDS;
const NAMES = Object.keys(NEEDS) as Name[];
const isPlan = (name: Name): boolean => name.startsWith('plan') || name === 'askedPlan';
type Ids = Readonly<Record<Name, string>>;

async function waiting(g: Served): Promise<Ids> {
  const plan = async (...tools: string[]): Promise<string> => (await declare(g, tools)).plan_handle;
  const [planCrm, planMail, planBoth] = [await plan('crm.pay'), await plan('mail.pay', 'mail.read'), await plan('mail.pay', 'crm.pay')];
  const planThree = await plan('files.pay', 'crm.pay', 'mail.pay');
  const asked = await declare(g, ['files.pay', 'crm.pay'], 50);
  return {
    planCrm, planMail, planBoth, planThree, askedPlan: asked.plan_handle, askedHold: asked.hold_id!,
    wireCrm: await held(g, 'crm.wire', { n: 1 }), wireMail: await held(g, 'mail.wire', { n: 1 }), wireFiles: await held(g, 'files.wire', { n: 1 }), note: await held(g, 'note', { n: 1 }),
    payMail: await held(g, 'mail.pay', { n: 1, plan_handle: planMail }), payMailBoth: await held(g, 'mail.pay', { n: 2, plan_handle: planBoth }), payFilesThree: await held(g, 'files.pay', { n: 1, plan_handle: planThree }),
  };
}
const statusOf = async (g: Served, ids: Ids, name: Name): Promise<string> => (isPlan(name) ? (await planOf(g, ids[name])).status : (await holdOf(g, ids[name])).status);
const ENDED = (name: Name): string => (isPlan(name) ? 'closed' : 'expired');
const LIVE = (name: Name): string => (isPlan(name) && name !== 'askedPlan' ? 'approved' : 'pending');
/** Each item ended exactly when it depends on one of `changed`, each with one record of its own. */
async function expectEnded(h: JournalHome, g: Served, ids: Ids, changed: readonly string[], live: (name: Name) => string = LIVE): Promise<Name[]> {
  const ended = NAMES.filter((name) => NEEDS[name].some((id) => changed.includes(id)));
  expect(Object.fromEntries(await Promise.all(NAMES.map(async (name) => [name, await statusOf(g, ids, name)])))).toEqual(Object.fromEntries(NAMES.map((name) => [name, ended.includes(name) ? ENDED(name) : live(name)])));
  const planIds = new Map(await Promise.all(NAMES.filter(isPlan).map(async (name) => [(await planOf(g, ids[name])).id, name] as const)));
  const records = await changedRecords(h);
  expect(records.map((r) => (r['holdId'] === null ? planIds.get(r['planId'] as string) : NAMES.find((name) => ids[name] === r['holdId']))).sort()).toEqual([...ended].sort());
  for (const r of records) expect([r['outcome'], r['rulesFired']]).toEqual(['deny', [r['tool'] === 'declare_intent' ? 'plan.upstream_changed' : 'hold.upstream_changed']]);
  return ended;
}

const FILES = THREE[2]!;
describe("the design's table over a real journal: what a change ends, and what it leaves", () => {
  it.each<[string, readonly ServerInput[], readonly string[]]>([
    ["crm's credential", [remote('crm', 'other'), ...THREE.slice(1)], ['crm']],
    ["crm's address", [remote('crm', 'crm-credential', 'https://crm2.example/mcp'), ...THREE.slice(1)], ['crm']],
    ["mail's credential, whose header crm has too", [THREE[0]!, remote('mail', 'other'), FILES], ['mail']],
    ["a local server's account", [...THREE.slice(0, 2), local('files', 'two')], ['files']],
    ['crm and mail swap address and credential', [remote('crm', 'mail-credential', 'https://mail.example/mcp'), remote('mail', 'crm-credential', 'https://crm.example/mcp'), FILES], ['crm', 'mail']],
    ['the servers in another order', [...THREE].reverse(), []],
  ])('%s: its calls, the plans that name it and the calls under them end, each once with its record; the rest is approved and used', async (_, servers, changed) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await waiting(first);
    await stop(first);
    const g = await serve(h, table, { generation: 2, servers });
    const ended = await expectEnded(h, g, ids, changed);
    const calls = NAMES.filter((name) => !isPlan(name) && name !== 'askedHold');
    for (const name of calls) {
      expect([name, await approve(g, ids[name])]).toEqual([name, ended.includes(name) ? { ok: false, reason: 'already_decided' } : { ok: true, status: 'executing' }]);
      if (!ended.includes(name)) await wait(async () => (await holdOf(g, ids[name])).status === 'completed');
    }
    expect(g.calls).toHaveLength(calls.filter((name) => !ended.includes(name)).length);
    expect(await g.agent('mail.read', { n: 1, plan_handle: ids.planMail })).toMatch(ended.includes('planMail') ? /^Refused: plan_handle is not valid/ : /^done$/);
  }, 30_000);

  it('a server is added: nothing ends, nothing that waits can be used; with the same rulebook back it can, but for what somebody tried to approve meanwhile', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await waiting(first);
    await stop(first);
    const wider = await serve(h, table, { generation: 2, servers: [...THREE, remote('extra')] });
    await expectEnded(h, wider, ids, []);
    expect(await approve(wider, ids.wireMail)).toEqual({ ok: true, status: 'refused', refusal: 'policy_changed' });
    expect(await wider.agent('mail.read', { n: 1, plan_handle: ids.planMail })).toMatch(/^Refused: this plan has expired/);
    expect(wider.calls).toEqual([]);
    await stop(wider);
    const back = await serve(h, table, { generation: 3 });
    // That refusal was final: the same decision gets the same answer, and nothing runs.
    expect(await approve(back, ids.wireMail)).toEqual({ ok: true, status: 'refused', refusal: 'policy_changed' });
    expect(await approve(back, ids.payFilesThree)).toEqual({ ok: true, status: 'executing' });
    expect(await back.agent('mail.read', { n: 1, plan_handle: ids.planMail })).toBe('done');
    await wait(async () => (await holdOf(back, ids.payFilesThree)).status === 'completed');
    expect([...back.calls].sort()).toEqual(['files.pay', 'mail.read']);
  }, 30_000);

  it.each<[string, readonly ServerInput[]]>([['removed', THREE.slice(1)], ['renamed', [{ ...THREE[0]!, id: 'crm-eu' }, ...THREE.slice(1)]]])('a server is %s: what depends on it ends; for the rest the rulebook has changed', async (_, servers) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await waiting(first);
    await stop(first);
    const g = await serve(h, table, { generation: 2, servers });
    await expectEnded(h, g, ids, ['crm']);
    // A record names the server while it is configured.
    const upstreams = Object.fromEntries((await changedRecords(h)).filter((r) => r['tool'] !== 'declare_intent').map((r) => [r['tool'], r['upstream']]));
    expect(upstreams).toEqual({ 'crm.wire': undefined, 'mail.pay': 'mail', 'files.pay': 'files' });
    for (const name of ['wireMail', 'wireFiles', 'note', 'payMail'] as const) expect(await approve(g, ids[name])).toEqual({ ok: true, status: 'refused', refusal: 'policy_changed' });
    expect(g.calls).toEqual([]);
  }, 30_000);

  it('a server is renamed under a risk engine and no rulebook, so that no rulebook changes: what depends on it ends all the same, and the rest runs', async () => {
    const { h, table } = await home();
    const first = await serve(h, table, { engineOnly: true });
    const [crm, mail] = [await held(first, 'crm.wire', { n: 1 }), await held(first, 'mail.wire', { n: 1 })];
    const plan = (await declare(first, ['mail.read', 'crm.read'])).plan_handle;
    await stop(first);
    const g = await serve(h, table, { generation: 2, engineOnly: true, servers: [{ ...THREE[0]!, id: 'crm-eu' }, ...THREE.slice(1)] });
    expect([(await holdOf(g, crm)).status, (await holdOf(g, crm)).refusal, (await planOf(g, plan)).status, (await holdOf(g, mail)).status]).toEqual(['expired', 'upstream_changed', 'closed', 'pending']);
    expect(await changedRecords(h)).toHaveLength(2);
    expect(await approve(g, mail)).toEqual({ ok: true, status: 'executing' });
    await wait(async () => g.calls.length > 0);
    expect(g.calls).toEqual(['mail.wire']);
  });

  it('an own tool that is gone ends what names it', async () => {
    const { h, table } = await home();
    const first = await serve(h, table, { engineOnly: true });
    const [own, mail] = [await held(first, 'note', { n: 1 }), await held(first, 'mail.wire', { n: 1 })];
    expect((await holdOf(first, own)).binding).toBeNull();
    await stop(first);
    const g = await serve(h, table, { generation: 2, engineOnly: true, own: ['memo'] });
    expect([(await holdOf(g, own)).refusal, (await holdOf(g, mail)).status]).toEqual(['upstream_changed', 'pending']);
  });

  it('a hold of a build before this one, whose digest covered the one server without its ID, ends as changed at the first start', async () => {
    const { h, table } = await home();
    const only = { servers: [remote('crm')], own: [] };
    const first = await serve(h, table, only);
    const call = await held(first, 'crm.wire', { n: 1 });
    const older = keyedDigest(ring(C1), UPSTREAM_BINDING_LABEL, Buffer.from(canonicalise({
      v: 1, transport: 'http', url: 'https://crm.example/mcp', headers: [], secretHeaders: [{ name: 'authorization', scheme: 'Bearer', digest: keyedDigest(ring(C1), 'mcpack-secret-file-v1', Buffer.from('crm-credential')) }],
    }), 'utf8'));
    await rewrite(first, holdKeyOf(ring(C1), call), (value) => ({ ...value, binding: older }));
    await stop(first);
    const g = await serve(h, table, only);
    expect(await holdOf(g, call)).toMatchObject({ status: 'expired', refusal: 'upstream_changed' });
    expect(await changedRecords(h)).toHaveLength(1);
  });

  it("a hold from before the names had the server's ID, whose tool's own name reads today as another tool's full one, ends before anybody can approve it", async () => {
    const { h, table } = await home();
    // The server `files` lists `pay` and `files.pay`, and that build used those names as they are. No rulebook tells the two builds apart.
    const lists = ['pay', 'files.pay'];
    const first = await serve(h, table, { engineOnly: true, servers: [], own: lists });
    const older = keyedDigest(ring(C1), UPSTREAM_BINDING_LABEL, Buffer.from(canonicalise({
      v: 1, transport: 'stdio', command: '/opt/files', args: [], env: ['ACCOUNT'], cwd: null, environment: { PATH: '/usr/bin', ACCOUNT: 'one' }, secretFiles: [],
    }), 'utf8'));
    const calls = [await held(first, 'pay', { n: 1 }), await held(first, 'files.pay', { n: 1 })];
    for (const call of calls) await rewrite(first, holdKeyOf(ring(C1), call), (value) => ({ ...value, binding: older }));
    const { policyHash } = first;
    await stop(first);

    const g = await serve(h, table, { generation: 2, engineOnly: true, servers: [local('files')], own: [], lists });
    expect([g.policyHash, [...g.toolNames]]).toEqual([policyHash, ['files.pay', 'files.files.pay']]);
    for (const call of calls) {
      expect(await holdOf(g, call)).toMatchObject({ status: 'expired', refusal: 'upstream_changed' });
      expect(await approve(g, call)).toEqual({ ok: false, reason: 'already_decided' });
    }
    expect((await changedRecords(h)).map((r) => [r['phase'], r['tool'], r['rulesFired']])).toEqual(expect.arrayContaining(['pay', 'files.pay'].map((name) => ['expired', name, ['hold.upstream_changed']])));
    expect(g.calls).toEqual([]);
  });
});

/** Rewrite a stored record behind the gate's back. */
async function rewrite(g: Served, at: string, change: (value: Fields) => Fields): Promise<void> {
  const store = g.journal!.store()!;
  const found = (await store.get<Fields>(at, { fresh: true }))!;
  expect(await store.commit({ expect: { [at]: found.version }, put: { [at]: change(found.value) } })).toMatchObject({ ok: true });
}

describe('every other place that compares gives the same answer', () => {
  it("a content-key change at the same start as one server's credential: what depends on that server ends with its record, the call under the mixed plan too; the rest closes as before, without one", async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await waiting(first);
    await stop(first);
    const g = await serve(h, table, { generation: 2, content: [C2, C1], servers: [remote('crm', 'other'), ...THREE.slice(1)] });
    await expectEnded(h, g, ids, ['crm'], () => 'closed');
    expect(h.logs.filter((line) => line.includes(' ended '))).toEqual([expect.stringContaining('ended 3 call holds, 1 plan hold, 4 plans: ')]);
    // And with no server changed, nothing gets the record.
    const again = await home();
    const one = await serve(again.h, again.table);
    await waiting(one);
    await stop(one);
    await serve(again.h, again.table, { generation: 2, content: [C2, C1] });
    expect(await changedRecords(again.h)).toEqual([]);
  }, 30_000);

  it('behind the startup pass, a mixed plan with another binding: its call is not run on approval, the plan is not used, and an operation under it is not tried again', async () => {
    const { h, table } = await home();
    const g = await serve(h, table, { timeoutMs: 50 });
    const plan = (await declare(g, ['mail.pay', 'mail.read', 'crm.pay'])).plan_handle;
    const call = await held(g, 'mail.pay', { n: 1, plan_handle: plan });
    await g.agent('mail.read', { n: STUCK, plan_handle: plan }, 'op-1');
    expect(g.calls).toEqual(['mail.read']);
    const other = [remote('crm', 'other'), ...THREE.slice(1)];
    const binding = upstreamBinding(sources(other), [], g.keys!, { servers: values(other) }).of(['mail.pay', 'crm.pay']);
    await rewrite(g, planKeyOf(g.keys!.content, plan), (value) => ({ ...value, binding }));

    expect(await approve(g, call)).toEqual({ ok: true, status: 'refused', refusal: 'upstream_changed' });
    expect(await g.agent('mail.read', { n: 1, plan_handle: plan })).toMatch(/^Refused: this plan has expired/);
    await g.agent('mail.read', { n: STUCK, plan_handle: plan }, 'op-1');
    expect((await changedRecords(h)).map((r) => [r['phase'], r['tool'], r['rulesFired']])).toEqual([
      ['completed', 'mail.pay', ['hold.upstream_changed']], ['denied', 'mail.read', ['plan.upstream_changed']], ['denied', 'mail.read', ['plan.upstream_changed']],
    ]);
    expect(g.calls).toEqual(['mail.read']);
  });

  it("a dead letter made under a mixed plan isn't run again while a server of that plan differs, also after a content-key change; one of the same server without a plan is", async () => {
    const { h, table } = await home();
    const first = await serve(h, table, { timeoutMs: 50 });
    const plan = (await declare(first, ['mail.pay', 'crm.pay'])).plan_handle;
    const [mixed, alone] = [await held(first, 'mail.pay', { n: STUCK, plan_handle: plan }), await held(first, 'mail.wire', { n: STUCK })];
    for (const id of [mixed, alone]) {
      await approve(first, id);
      await wait(async () => (await holdOf(first, id)).status === 'uncertain');
    }
    const [letter, other] = [await holdOf(first, mixed), await holdOf(first, alone)];
    await stop(first);
    const again = (g: Served, id: string, from: CallHoldRecord): Promise<unknown> =>
      g.handle.approvals.act(separateApprover(), id, { action: 'redispatch', executionId: from.executions.at(-1)!.id, statementDigest: from.statementDigest });
    const servers = [remote('crm', 'other'), ...THREE.slice(1)];
    const g = await serve(h, table, { generation: 2, servers, timeoutMs: 50 });
    expect(await again(g, mixed, letter)).toEqual({ ok: true, status: 'uncertain', refusal: 'upstream_changed' });
    expect(g.calls).toEqual([]);
    await stop(g);
    const switched = await serve(h, table, { generation: 3, servers, content: [C2, C1], timeoutMs: 50 });
    expect(await again(switched, mixed, letter)).toEqual({ ok: true, status: 'uncertain', refusal: 'upstream_changed' });
    expect(await again(switched, alone, other)).toMatchObject({ ok: true, status: 'executing' });
    await wait(async () => switched.calls.length > 0);
    expect(switched.calls).toEqual(['mail.wire']);
  }, 30_000);

  it.each([1, 2, 3, 4])('the disk fails at item %i: no call is left waiting under a plan that is closed, and the next start ends the rest once', async (at) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const plan = (await declare(first, ['mail.pay', 'crm.pay'])).plan_handle;
    const calls = [await held(first, 'mail.pay', { n: 1, plan_handle: plan }), await held(first, 'mail.pay', { n: 2, plan_handle: plan }), await held(first, 'crm.wire', { n: 1 })];
    await stop(first);
    let batches = 0;
    const fs = faultFs().before('write', (_fd, buffer) => {
      if (Buffer.from(buffer as Uint8Array).includes('.upstream_changed') && (batches += 1) >= at) throw sysError('EIO', 'write');
    });
    const servers = [remote('crm', 'other'), ...THREE.slice(1)];
    await expect(serve(h, table, { generation: 2, servers, raw: fs.raw })).rejects.toThrow(/MCPack: /);
    expect(await changedRecords(h)).toHaveLength(at - 1);
    // Back to the old servers: every call that still waits has its plan.
    const back = await serve(h, table, { generation: 3 });
    const left = (await Promise.all(calls.map((id) => holdOf(back, id)))).filter((hold) => hold.status === 'pending');
    expect([left.length, (await planOf(back, plan)).status]).toEqual([4 - at, 'approved']);
    await stop(back);
    const g = await serve(h, table, { generation: 4, servers });
    expect([...(await Promise.all(calls.map((id) => holdOf(g, id)))).map((hold) => hold.status), (await planOf(g, plan)).status]).toEqual(['expired', 'expired', 'expired', 'closed']);
    expect(new Set((await changedRecords(h)).map((r) => r['holdId'] ?? r['planId'])).size).toBe(4);
    expect(await changedRecords(h)).toHaveLength(4);
  }, 30_000);
});
