/**
 * What a start says about the items it leaves, and who may settle a dead letter whose tool server changed (21D;
 * docs/contracts.md §6.4, GW-D1 and GW-D2). A served gate over a real journal, in process, in front of real child servers
 * (`support/account-upstream.mjs`), each acting on an account of its own: each start of {@link serve} is one configuration
 * over the same journal.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { DeadLetterAction, ProofVerifier } from '../src/approvals/dead-letter.js';
import type { ToolBackend } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import type { Digest } from '../src/crypto/digest.js';
import { HOLD_TEXTS } from '../src/holds/check-back.js';
import { holdKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord, HoldStore } from '../src/holds/hold-store.js';
import { runLegacyPass } from '../src/holds/legacy.js';
import type { LegacyPassOptions } from '../src/holds/legacy.js';
import { createFileOps } from '../src/journal/fileops.js';
import { inspectJournal } from '../src/journal/recover.js';
import type { LoadedKey } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { createProxyBackend } from '../src/proxy.js';
import { PLAN_HINT_TEXTS } from '../src/pipeline/refusals.js';
import { assemble, blockedByRulebookLine, startAssembled, unsettleableLine } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import type { StateStore } from '../src/state/store.js';
import type { MCPackConfig } from '../src/types.js';
import { serverIdOf } from '../src/upstream-names.js';
import { textOf } from './support/counting-upstream.js';
import { assembleEnforcing, HEALTHY_IO } from './support/enforce.js';
import { testPrincipal } from './support/gate-harness.js';
import { journalHome, key, lockTable, ring } from './support/journal-gate.js';
import type { JournalHome } from './support/journal-gate.js';
import { SEPARATE_APPROVER_ISSUER } from './support/separate-approver.js';

type Fields = Record<string, unknown>;

const FIXTURE = fileURLToPath(new URL('support/account-upstream.mjs', import.meta.url));
const [C1, C2, R1, S1, W1, P1, P2] = ['c1', 'c2', 'r1', 's1', 'w1', 'p1', 'p2'].map(key) as [LoadedKey, LoadedKey, LoadedKey, LoadedKey, LoadedKey, LoadedKey, LoadedKey];

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** The people who decide: one for each role. */
const PEOPLE = ['approver', 'ops', 'lead'] as const;
type Role = (typeof PEOPLE)[number];
const as = (role: Role): Principal => testPrincipal({ kind: 'verified', issuer: SEPARATE_APPROVER_ISSUER, subject: role, clientId: `${role}-app`, tenant: 'local' });

/** Each server's ID and the account its credential is for. */
type Servers = Readonly<Record<string, string>>;
const TWO: Servers = { crm: 'one', mail: 'post' };

interface Start {
  readonly generation?: number;
  readonly servers?: Servers;
  /** Another rulebook: another cap. */
  readonly cap?: number;
  /** Tools whose rule has no `deadLetter`. */
  readonly without?: readonly string[];
  /** No rulebook, but a risk engine that holds every call. */
  readonly engineOnly?: boolean;
  readonly watch?: boolean;
  /** Content keys and principal keys, the active one first; the others are retired. */
  readonly content?: readonly LoadedKey[];
  readonly principal?: readonly LoadedKey[];
  /** `config.proofVerifiers`; default one for each tool with a `deadLetter`: it looks up the account of this start. */
  readonly verifiers?: Readonly<Record<string, ProofVerifier>>;
}
interface Served extends Assembled {
  /** The tools whose proof verifier was asked. */
  readonly asked: string[];
  agent(tool: string, args: Fields): Promise<string>;
}

/** Whether `account` has the run with this idempotency key. */
const did = (h: JournalHome, account: string, idempotencyKey: string): boolean => {
  const file = join(h.root, `${account}.jsonl`);
  return existsSync(file) && readFileSync(file, 'utf8').split('\n').filter(Boolean).some((line) => (JSON.parse(line) as Fields)['key'] === idempotencyKey);
};

const HOLD = { hold: { approvalThreshold: 0, approverRole: 'approver' }, sideEffects: 'once', effect: 'pay', handlerTimeoutMs: 400 };
/** Each server's tools: `pay` needs a plan and is held, `wire` is held. */
const RULES: Readonly<Record<string, Fields>> = { pay: { needsPlan: true, ...HOLD }, wire: { needsPlan: false, ...HOLD } };

async function serve(h: JournalHome, table: ReturnType<typeof lockTable>, start: Start = {}): Promise<Served> {
  const { generation = 1, servers = TWO, cap = 5, without = [], engineOnly = false, watch = false, content = [C1], principal = [P1] } = start;
  const asked: string[] = [];
  const ids = Object.keys(servers);
  const upstreams = await Promise.all(ids.map(async (id) => {
    const entry = { id, transport: 'stdio' as const, command: process.execPath, args: [FIXTURE, h.root], env: [], secretFiles: [] };
    const proxied = await createProxyBackend(entry, { secrets: [{ name: 'ACCOUNT', value: servers[id]! }] });
    cleanups.push(async () => proxied.backend.close?.());
    return { proxied, input: { ...entry, forwardedEnv: proxied.forwardedEnv, secrets: [{ name: 'ACCOUNT', path: '/secrets/account', bytes: Buffer.from(servers[id]!) }], listed: proxied.listed } };
  }));
  const backends = new Map(upstreams.map(({ proxied }) => [proxied.upstream.id, proxied.backend]));
  const backend: ToolBackend = {
    call: (...call) => backends.get(serverIdOf(call[0])!)!.call(...call),
    close: async () => void (await Promise.all([...backends.values()].map((each) => each.close?.()))),
  };
  const tools = ids.flatMap((id) => Object.keys(RULES).map((kind) => `${id}.${kind}`));
  const rulebook = {
    version: 1, planApproverRole: 'approver', admission: { openPlans: 50, pendingHolds: 50, perMinute: 600, burst: 100, deploymentWide: 1000 },
    planCaps: { '*': { aboveCapPerDay: 100, maxExpiresInSeconds: 86_400, tools: Object.fromEntries(ids.map((id) => [`${id}.pay`, { calls: cap }])) } },
    tools: Object.fromEntries(tools.map((name) => [name, { ...RULES[name.slice(name.indexOf('.') + 1)], ...(without.includes(name) ? {} : { deadLetter: { role: 'ops', overrideRole: 'lead' } }) }])),
  };
  const file = join(h.root, `manifest-${generation}.json`);
  writeFileSync(file, JSON.stringify({
    mcpackManifest: 1, deployment: { id: 'accounts', generation }, evidence: { profile: 'facts' }, hooks: engineOnly ? { riskEngine: '1' } : {}, rulebook: engineOnly ? null : rulebook,
    tools: upstreams.flatMap(({ input }) => input.listed.map((tool) => manifestToolEntry(tool, input.id))),
  }));
  const only = (active: LoadedKey, ...retired: readonly LoadedKey[]) => ({ active: { id: active.id, key: active.key }, retired: retired.map(({ id, key: bytes }) => ({ id, key: bytes })) });
  const look = (tool: string): ProofVerifier => async ({ idempotencyKey }) => {
    asked.push(tool);
    return !did(h, servers[serverIdOf(tool)!]!, idempotencyKey);
  };
  const config = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' }, ops: { tools: '*' }, lead: { tools: '*' } }, defaultRole: 'agent',
    roleMapping: PEOPLE.map((role) => ({ when: { issuer: SEPARATE_APPROVER_ISSUER, subject: role }, role })),
    keys: { request: only(R1), requestState: only(S1), content: only(content[0]!, ...content.slice(1)), webhook: only(W1), principal: only(principal[0]!, ...principal.slice(1)) },
    manifest: { file, hash: loadManifest(file).hash }, journal: { dir: h.dir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
    ...(engineOnly
      ? { riskEngine: { name: 'holds', version: '1', evaluateCall: () => ({ outcome: 'hold', rulesFired: [], scores: {}, hold: { approverRole: 'approver' } }) } }
      : { proofVerifiers: start.verifiers ?? Object.fromEntries(tools.filter((name) => !without.includes(name)).map((name) => [name, look(name)])) }),
  } as unknown as MCPackConfig;
  const input = {
    backend, toolDefinitions: upstreams.flatMap(({ proxied }) => [...proxied.toolDefinitions]), upstream: upstreams.map((each) => each.input), serverInfo: { name: 'accounts', version: '1.0.0' }, holdSweepMs: 0, enforceIo: HEALTHY_IO,
    journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const, locks: table.provider(), compactionTimers: false, wall: () => h.clock.t, exit: () => undefined },
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, log: (line: string) => h.logs.push(line) },
  };
  h.logs.length = 0;
  const started = await startAssembled(watch ? assemble(config, input) : assembleEnforcing(config, input));
  cleanups.push(() => started.handle.destroy({ timeoutMs: 0 }));
  return { ...started, asked, agent: async (tool, args) => textOf((await started.gate.callTool(started.stdioPrincipal!, tool, args, new AbortController().signal, {})) as CallToolResult) };
}

async function home(): Promise<{ h: JournalHome; table: ReturnType<typeof lockTable> }> {
  const h = await journalHome('mcpack-blocked-');
  cleanups.push(() => rm(h.root, { recursive: true, force: true }));
  return { h, table: lockTable() };
}
const stop = (g: Served): Promise<void> => g.handle.destroy({ timeoutMs: 0 });

const declare = async (g: Served, tool: string, calls = 1): Promise<{ plan_handle: string; hold_id?: string }> =>
  JSON.parse(await g.agent('declare_intent', { goal: 'work', tools: [tool], limits: { [tool]: { max_calls: calls } } })) as { plan_handle: string; hold_id?: string };
const held = async (g: Served, tool: string, args: Fields): Promise<string> => (JSON.parse(await g.agent(tool, args)) as { hold_id: string }).hold_id;
async function approve(g: Served, holdId: string): Promise<unknown> {
  const view = await g.handle.approvals.get(as('approver'), holdId);
  return g.handle.approvals.decide(as('approver'), holdId, { decision: 'approve', statementDigest: view!.statementDigest });
}
/** Every item here is made under `c1`. */
const holdOf = async (g: Served, holdId: string): Promise<CallHoldRecord> => (await g.journal!.store()!.get<CallHoldRecord>(holdKeyOf(ring(C1), holdId), { fresh: true }))!.value;
async function wait(until: () => Promise<boolean>): Promise<void> {
  while (!(await until())) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** A dead letter: a held call that was approved, done by its server and never answered. */
async function deadLetter(g: Served, tool: string, n = 7): Promise<string> {
  const id = await held(g, tool, { n });
  expect(await approve(g, id)).toEqual({ ok: true, status: 'executing' });
  await wait(async () => (await holdOf(g, id)).status === 'uncertain');
  return id;
}
async function act(g: Served, role: Role, holdId: string, action: DeadLetterAction['action'], more: Partial<DeadLetterAction> = {}): Promise<unknown> {
  const { executions, statementDigest } = await holdOf(g, holdId);
  return g.handle.approvals.act(as(role), holdId, { action, executionId: executions.at(-1)!.id, statementDigest, ...more });
}
const evidence = async (h: JournalHome): Promise<Fields[]> => {
  const found: Fields[] = [];
  await inspectJournal(join(h.dir, 'journal'), createFileOps(), { onBatch: ({ records }) => void records.forEach((r) => r.kind === 'evidence' && found.push(r.record as unknown as Fields)) });
  return found;
};
/** The last action on a dead letter as recorded: its rules, and what it says of the proof and the override. */
async function recorded(h: JournalHome, holdId: string): Promise<unknown> {
  const last = (await evidence(h)).filter((r) => r['phase'] === 'dead_letter' && r['holdId'] === holdId).at(-1)!;
  const { proofRef, proofVerified, override, reason } = last['approval'] as Fields;
  return { rules: last['rulesFired'], proofRef, proofVerified, override, reason };
}
const REFUSED = { ok: false, reason: 'override_required' };
const PROOF = { proofRef: 'lookup-1' };
const REASON = { reason: 'looked in the old account' };

/** Its verifier isn't asked whatever is sent, only the override role may say "not done", with a reason, and "done" works. */
async function onlyOverride(h: JournalHome, g: Served, [first, second]: readonly [string, string]): Promise<void> {
  const before = g.asked.length;
  expect(await act(g, 'ops', first, 'settle_not_done', PROOF)).toEqual(REFUSED);
  expect(await recorded(h, first)).toEqual({ rules: ['dead_letter.override_required'], proofRef: 'lookup-1', proofVerified: false, override: undefined, reason: undefined });
  expect(await act(g, 'ops', first, 'settle_not_done', { ...PROOF, ...REASON })).toEqual(REFUSED);
  expect(await act(g, 'lead', first, 'settle_not_done', PROOF)).toEqual(REFUSED);
  expect(await act(g, 'lead', first, 'settle_not_done', { ...PROOF, ...REASON })).toEqual({ ok: true, status: 'not_done' });
  expect(await recorded(h, first)).toEqual({ rules: ['dead_letter.settled_not_done', 'dead_letter.override'], proofRef: 'lookup-1', proofVerified: false, override: true, reason: REASON.reason });
  expect(await act(g, 'ops', second, 'settle_done')).toEqual({ ok: true, status: 'completed' });
  expect(g.asked).toHaveLength(before);
}

const BLOCKED = /under another rulebook/;
const STUCK = /dead letters? can't be settled/;
const lines = (h: JournalHome, which: RegExp): string[] => h.logs.filter((line) => which.test(line));

describe("GW-D1: a dead letter whose hold is bound to another server than today's", () => {
  it.each<[string, Servers, readonly string[]]>([
    ['another credential for one server', { crm: 'two', mail: 'post' }, ['crm']],
    ['two servers swap accounts', { crm: 'post', mail: 'one' }, ['crm', 'mail']],
  ])("%s: its verifier isn't asked, and an unchanged server keeps its own", async (_, servers, changed) => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const letters: Record<string, [string, string]> = {};
    for (const id of ['crm', 'mail']) letters[id] = [await deadLetter(first, `${id}.wire`), await deadLetter(first, `${id}.wire`, 8)];
    const { idempotencyKey } = (await first.handle.approvals.deadLetter(as('ops'), letters['crm']![0]))!;
    await stop(first);

    const g = await serve(h, table, { generation: 2, servers });
    // What makes it wrong to ask: the call happened, and today's account knows nothing of it.
    expect([did(h, 'one', idempotencyKey!), did(h, servers['crm']!, idempotencyKey!)]).toEqual([true, false]);
    for (const id of changed) await onlyOverride(h, g, letters[id]!);
    expect(g.asked).toEqual([]);
    if (!changed.includes('mail')) {
      expect(await act(g, 'ops', letters['mail']![0], 'settle_not_done', PROOF)).toEqual(REFUSED);
      expect(g.asked).toEqual(['mail.wire']);
    }
    expect(lines(h, STUCK)).toEqual([]);
  }, 60_000);

  it('an ID that is used again for another server; with the first one back, its verifier is asked again', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const letters = [await deadLetter(first, 'crm.wire'), await deadLetter(first, 'crm.wire', 8)] as const;
    const third = await deadLetter(first, 'crm.wire', 9);
    await stop(first);
    await stop(await serve(h, table, { generation: 2, servers: { mail: 'post' } }));
    const g = await serve(h, table, { generation: 3, servers: { crm: 'new', mail: 'post' } });
    await onlyOverride(h, g, letters);
    await stop(g);
    const back = await serve(h, table, { generation: 4 });
    expect(await act(back, 'ops', third, 'settle_not_done', PROOF)).toEqual(REFUSED);
    expect(back.asked).toEqual(['crm.wire']);
  }, 60_000);

  it('a hold without a binding, from an earlier build: nothing says which account it ran on', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const letters = [await deadLetter(first, 'crm.wire'), await deadLetter(first, 'crm.wire', 8)] as const;
    const store = first.journal!.store()!;
    for (const id of letters) {
      const at = holdKeyOf(ring(C1), id);
      const { version, value } = (await store.get<CallHoldRecord>(at, { fresh: true }))!;
      const { binding: _binding, ...older } = value;
      expect(await store.commit({ expect: { [at]: version }, put: { [at]: older } })).toMatchObject({ ok: true });
    }
    await stop(first);
    await onlyOverride(h, await serve(h, table), letters);
  }, 60_000);

  it("a content-key change, the old key retired: an unchanged server's verifier is asked and its proof counts, a changed one's isn't", async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const crm = [await deadLetter(first, 'crm.wire'), await deadLetter(first, 'crm.wire', 8)] as const;
    const mail = await deadLetter(first, 'mail.wire');
    await stop(first);
    const g = await serve(h, table, { generation: 2, servers: { crm: 'two', mail: 'post' }, content: [C2, C1] });
    await onlyOverride(h, g, crm);
    // This one never reached the account, as its owner found: the verifier confirms it.
    writeFileSync(join(h.root, 'post.jsonl'), '');
    expect(await act(g, 'ops', mail, 'settle_not_done', PROOF)).toEqual({ ok: true, status: 'not_done' });
    expect(g.asked).toEqual(['mail.wire']);
    expect(await recorded(h, mail)).toMatchObject({ rules: ['dead_letter.settled_not_done', 'dead_letter.proof_verified'], proofVerified: true });
  }, 60_000);

  it('is decided before the request is read: past the retention the record is that of a tool without a verifier', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const [crm, mail] = [await deadLetter(first, 'crm.wire'), await deadLetter(first, 'mail.wire')];
    await stop(first);
    h.clock.t += 7 * 86_400_000 + 60_000;
    const g = await serve(h, table, { generation: 2, servers: { crm: 'two', mail: 'post' } });
    for (const id of [crm, mail]) expect(await act(g, 'ops', id, 'settle_not_done', PROOF)).toEqual(REFUSED);
    expect(g.asked).toEqual([]);
    expect([await recorded(h, crm), await recorded(h, mail)]).toEqual([expect.objectContaining({ proofVerified: false }), expect.objectContaining({ proofVerified: undefined })]);
  }, 60_000);
});

describe('GW-D2: dead letters that no role may settle', () => {
  it('a tool that is no longer served and one whose rule lost deadLetter are counted; a settled one and one past its retention are not', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const [gone, settled, lost, kept] = [await deadLetter(first, 'crm.wire'), await deadLetter(first, 'crm.wire', 8), await deadLetter(first, 'mail.wire'), await deadLetter(first, 'mail.wire', 8)];
    expect(await act(first, 'ops', settled, 'settle_done')).toEqual({ ok: true, status: 'completed' });
    expect(await act(first, 'lead', kept, 'settle_not_done', REASON)).toEqual({ ok: true, status: 'not_done' });
    await stop(first);

    const fewer = await serve(h, table, { generation: 2, servers: { mail: 'post' }, without: ['mail.wire'] });
    expect(lines(h, STUCK)).toEqual([unsettleableLine(2)]);
    for (const id of [gone, lost]) for (const role of ['ops', 'lead'] as const) expect(await act(fewer, role, id, 'settle_done')).toEqual({ ok: false, reason: 'not_found' });
    await stop(fewer);
    // One of the two has its rule back.
    await stop(await serve(h, table, { generation: 3, servers: { mail: 'post' } }));
    expect(lines(h, STUCK)).toEqual([unsettleableLine(1)]);
    // Under a risk engine alone no tool has a rule.
    await stop(await serve(h, table, { generation: 4, engineOnly: true }));
    expect(lines(h, STUCK)).toEqual([unsettleableLine(2)]);
    // A watch copy settles nothing, whatever its rules say.
    await stop(await serve(h, table, { generation: 5, servers: { mail: 'post' }, without: ['mail.wire'], watch: true }));
    expect(lines(h, STUCK)).toEqual([]);
    const back = await serve(h, table, { generation: 6 });
    expect(lines(h, STUCK)).toEqual([]);
    expect(await act(back, 'ops', gone, 'settle_done')).toEqual({ ok: true, status: 'completed' });
    await stop(back);
    h.clock.t += 7 * 86_400_000 + 60_000;
    await serve(h, table, { generation: 7, servers: { crm: 'one' } });
    expect(lines(h, STUCK)).toEqual([]);
  }, 60_000);

  it('the line, exact', () => {
    expect([unsettleableLine(1), unsettleableLine(2)]).toEqual([
      "MCPack: 1 dead letter can't be settled: no rule in force names a role for it (its tool isn't served any more, or its rule has no deadLetter). Put the tool and its deadLetter rule back and start again, or wait until its retention ends.",
      "MCPack: 2 dead letters can't be settled: no rule in force names a role for them (their tools aren't served any more, or their rules have no deadLetter). Put the tools and their deadLetter rules back and start again, or wait until their retention ends.",
    ]);
  });
});

/** Three plans, one of them waiting for its approver, and three held calls; of `crm`: one plan and one call. */
async function waiting(g: Served): Promise<{ readonly crm: string; readonly wire: string; readonly pay: string; readonly plan: string; readonly asked: { plan_handle: string; hold_id?: string } }> {
  await declare(g, 'crm.pay');
  const plan = (await declare(g, 'mail.pay', 3)).plan_handle;
  const asked = await declare(g, 'mail.pay', 50);
  return { crm: await held(g, 'crm.wire', { n: 1 }), wire: await held(g, 'mail.wire', { n: 1 }), pay: await held(g, 'mail.pay', { n: 1, plan_handle: plan }), plan, asked };
}
const ALL = blockedByRulebookLine({ holds: 3, planHolds: 1, plans: 3 });
/** Every stored hold and plan. */
async function stored(g: Served): Promise<ReadonlyMap<string, Fields>> {
  const found = new Map<string, Fields>();
  for (const prefix of ['hold/', 'plan/']) for await (const [at, { value }] of g.journal!.store()!.scan(prefix, { fresh: true })) found.set(at, value as Fields);
  return found;
}

describe('the start says what another rulebook blocks', () => {
  it('each kind, beside what it ended, and changes nothing of it; with the same rulebook back there is no line and it can be used', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    expect(lines(h, BLOCKED)).toEqual([]);
    const ids = await waiting(first);
    const before = await stored(first);
    const records = (await evidence(h)).length;
    await stop(first);

    const g = await serve(h, table, { generation: 2, servers: { crm: 'two', mail: 'post' }, cap: 6 });
    expect(lines(h, / ended /)).toEqual([expect.stringContaining('ended 1 call hold, 1 plan: ')]);
    expect(lines(h, BLOCKED)).toEqual(["MCPack: 2 call holds, 1 plan hold and 2 plans were made under another rulebook and can't be used while this one is in force."]);
    const after = await stored(g);
    const left = [...before].filter(([at, item]) => after.get(at)?.['status'] === item['status']);
    expect(left).toHaveLength(5);
    for (const [at, item] of left) expect(after.get(at)).toEqual(item);
    expect((await evidence(h)).slice(records).map((r) => r['rulesFired']?.toString()).filter((rule) => rule !== undefined).sort()).toEqual(['hold.upstream_changed', 'plan.upstream_changed']);

    // The line is right about each: the run, the plan's use, and the use of a plan whose approval is still taken.
    expect(await approve(g, ids.wire)).toEqual({ ok: true, status: 'refused', refusal: 'policy_changed' });
    expect(await approve(g, ids.asked.hold_id!)).toEqual({ ok: true, status: 'approved' });
    for (const plan_handle of [ids.plan, ids.asked.plan_handle]) expect(await g.agent('mail.pay', { n: 2, plan_handle })).toMatch(/^Refused: this plan has expired/);
    await stop(g);

    const back = await serve(h, table, { generation: 3 });
    expect(lines(h, BLOCKED)).toEqual([]);
    expect(await approve(back, ids.pay)).toEqual({ ok: true, status: 'executing' });
    await held(back, 'mail.pay', { n: 2, plan_handle: ids.asked.plan_handle });
  }, 60_000);

  it('at every other start with another rulebook: each of two copies, with another principal key, with a risk engine alone; not when a content-key change has closed the items, nor in watch mode', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    await waiting(first);
    await stop(first);
    const one = await serve(h, table, { generation: 2, cap: 6 });
    expect(lines(h, BLOCKED)).toEqual([ALL]);
    const two = await serve(h, table, { generation: 2, cap: 6 });
    expect(lines(h, BLOCKED)).toEqual([ALL]);
    await stop(one);
    await stop(two);
    await stop(await serve(h, table, { generation: 3, cap: 7, principal: [P2, P1] }));
    expect(lines(h, BLOCKED)).toEqual([ALL]);
    await stop(await serve(h, table, { generation: 4, engineOnly: true, principal: [P2, P1] }));
    expect(lines(h, BLOCKED)).toEqual([ALL]);
    await stop(await serve(h, table, { generation: 5, cap: 6, watch: true, principal: [P2, P1] }));
    expect(lines(h, BLOCKED)).toEqual([]);
    await serve(h, table, { generation: 6, cap: 6, principal: [P2, P1], content: [C2, C1] });
    expect(lines(h, BLOCKED)).toEqual([]);
  }, 60_000);

  it("a watch copy's plan isn't counted: no enforcing copy uses one, under its own rulebook neither", async () => {
    const { h, table } = await home();
    const first = await serve(h, table, { watch: true });
    await declare(first, 'mail.pay');
    await stop(first);
    await serve(h, table, { generation: 2, cap: 6 });
    expect(lines(h, BLOCKED)).toEqual([]);
  }, 60_000);

  it('the line, exact: a kind with none is left out, and one alone is singular', () => {
    const line = (holds: number, planHolds: number, plans: number): string => blockedByRulebookLine({ holds, planHolds, plans });
    expect([line(3, 0, 2), line(0, 1, 1), line(0, 0, 1), line(2, 0, 0)]).toEqual([
      "MCPack: 3 call holds and 2 plans were made under another rulebook and can't be used while this one is in force.",
      "MCPack: 1 plan hold and 1 plan were made under another rulebook and can't be used while this one is in force.",
      "MCPack: 1 plan was made under another rulebook and can't be used while this one is in force.",
      "MCPack: 2 call holds were made under another rulebook and can't be used while this one is in force.",
    ]);
  });
});

describe('the pass itself', () => {
  const [OLD, NOW] = ['sha384:old', 'sha384:now'] as [Digest, Digest];
  /** A pass over stored items at time 100: every read of the store, and its report. It has nothing to end, so it reads no item by itself and writes nothing. */
  async function pass(items: Readonly<Record<string, Fields>>, rules: LegacyPassOptions['rules']): Promise<{ readonly scans: readonly string[]; readonly report: unknown }> {
    const scans: string[] = [];
    const store = {
      async *scan(prefix: string) {
        scans.push(prefix);
        for (const [at, value] of Object.entries(items)) if (at.startsWith(prefix)) yield [at, { version: 1, value }] as const;
      },
    } as unknown as StateStore;
    return { scans, report: await runLegacyPass({ store, holds: undefined as unknown as HoldStore, now: () => 100, rules }) };
  }
  const RULES_NOW: LegacyPassOptions['rules'] = { policyHash: NOW, deadLetterRoles: (tool) => (tool === 'gone' ? [] : ['ops']) };
  const item = (kind: 'call' | 'plan', more: Fields = {}): Fields => ({ v: 2, kind, status: 'pending', expiresAt: 101, policyHash: OLD, tool: 'pay', planId: null, ...more });
  const plan = (more: Fields = {}): Fields => ({ v: 2, id: 'p', status: 'approved', expiresAt: 101, policyHash: OLD, ...more });

  it('counts an item while somebody could approve or use it, and a dead letter within its retention', async () => {
    const letter = { status: 'uncertain', deadLetterUntil: 101, tool: 'gone' };
    const { report } = await pass({
      'hold/1': item('call'), 'hold/2': item('plan'), 'plan/1': plan(), 'plan/2': plan({ status: 'pending' }),
      'hold/3': item('call', { policyHash: NOW }), 'hold/4': item('call', { expiresAt: 100 }), 'hold/5': item('call', { status: 'executing' }), 'hold/6': item('plan', { status: 'approved' }), 'hold/7': item('call', { status: 'denied' }),
      'plan/3': plan({ policyHash: NOW }), 'plan/4': plan({ expiresAt: 100 }), 'plan/5': plan({ status: 'closed' }), 'plan/6': plan({ watch: { wouldBe: null } }),
      'hold/a': item('call', letter), 'hold/b': item('call', { ...letter, deadLetterUntil: 100 }), 'hold/c': item('call', { ...letter, tool: 'pay' }), 'hold/d': item('call', { ...letter, status: 'completed' }), 'hold/e': item('call', { tool: 'gone', policyHash: NOW }), 'hold/f': item('call', { ...letter, status: 'executing' }), 'hold/g': item('call', { status: 'uncertain', tool: 'gone' }),
    }, RULES_NOW);
    expect(report).toEqual({ holds: 0, planHolds: 0, plans: 0, blocked: { holds: 1, planHolds: 1, plans: 2 }, unsettleable: 1 });
  });

  it('10,000 waiting items cost no other scan than the pass makes without counting', async () => {
    const items = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => (i % 2 === 0 ? [`hold/${i}`, item('call')] : [`plan/${i}`, plan({ id: `p${i}` })])));
    const [counted, not] = [await pass(items, RULES_NOW), await pass(items, undefined)];
    expect(counted.report).toEqual({ holds: 0, planHolds: 0, plans: 0, blocked: { holds: 5_000, planHolds: 0, plans: 5_000 } });
    expect(not.report).toEqual({ holds: 0, planHolds: 0, plans: 0 });
    expect([counted.scans, not.scans]).toEqual([['plan/', 'hold/', 'plan/'], ['plan/', 'hold/', 'plan/']]);
  });
});

describe('the check-back of a call another rulebook blocked', () => {
  const told = async (g: Served, tool: string, holdId: string, through: 'direct' | 'call_tool' = 'direct'): Promise<Fields> => {
    const args = { hold_id: holdId };
    const { message, decision, ...rest } = JSON.parse(await (through === 'direct' ? g.agent(tool, args) : g.agent('call_tool', { name: tool, arguments: args }))) as Fields;
    return { ...rest, message: (message as string).replace(` (decision ${String(decision)})`, '') };
  };
  it('is told to call again where it had no plan, and to declare a new one where it had: direct, through call_tool and on a watch copy', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const ids = await waiting(first);
    await stop(first);
    const g = await serve(h, table, { generation: 2, cap: 6 });
    for (const id of [ids.wire, ids.pay]) expect(await approve(g, id)).toEqual({ ok: true, status: 'refused', refusal: 'policy_changed' });
    const recorded = (await evidence(h)).length;
    const noPlan = { status: 'refused', hold_id: ids.wire, message: HOLD_TEXTS.expired };
    const withPlan = { status: 'refused', hold_id: ids.pay, message: PLAN_HINT_TEXTS.expired };
    const both = async (copy: Served): Promise<void> => {
      for (const through of ['direct', 'call_tool'] as const) {
        expect(await told(copy, 'mail.wire', ids.wire, through)).toEqual(noPlan);
        expect(await told(copy, 'mail.pay', ids.pay, through)).toEqual(withPlan);
      }
    };
    await both(g);
    // Each check-back records what it did before, with a plan or without: the two records differ in the tool only.
    const shape = (r: Fields): unknown => ({ phase: r['phase'], outcome: r['outcome'], rules: r['rulesFired'], holdId: r['holdId'], planId: r['planId'], argHash: r['argHash'], facts: r['facts'] });
    const one = { phase: 'denied', outcome: 'deny', rules: ['hold.check_back'], holdId: null, planId: null, argHash: null, facts: null };
    expect((await evidence(h)).slice(recorded).map(shape)).toEqual([one, one, one, one]);
    await stop(g);
    await both(await serve(h, table, { generation: 3, cap: 6, watch: true }));
  }, 60_000);

  it('a dead letter run again under another rulebook stays uncertain, and the agent reads that', async () => {
    const { h, table } = await home();
    const first = await serve(h, table);
    const id = await deadLetter(first, 'mail.wire');
    await stop(first);
    const g = await serve(h, table, { generation: 2, cap: 6 });
    expect(await act(g, 'ops', id, 'redispatch')).toEqual({ ok: true, status: 'uncertain', refusal: 'policy_changed' });
    expect(await told(g, 'mail.wire', id)).toEqual({ status: 'uncertain', hold_id: id, message: HOLD_TEXTS.uncertain });
  }, 60_000);
});

describe("config.proofVerifiers with a server's own tool name", () => {
  it('the refusal says which full name was probably meant', async () => {
    const { h, table } = await home();
    const yes: ProofVerifier = async () => true;
    await expect(serve(h, table, { verifiers: { pay: yes } })).rejects.toThrow(
      `MCPack: config.proofVerifiers names "pay", which is not a tool; write "crm.pay" or "mail.pay": a tool server's tools carry its ID in front.`,
    );
    await expect(serve(h, table, { verifiers: { refund: yes } })).rejects.toThrow('MCPack: config.proofVerifiers names "refund", which is not a tool.');
    await serve(h, table, { verifiers: { 'mail.pay': yes } });
  });
});
