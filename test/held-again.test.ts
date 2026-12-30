/**
 * A held call sent again while its hold waits (ADR-003 §5.1) names the same hold and the decision that held it, whose
 * `held` record is in the evidence; no record is written for the repeat. A served gate over a real journal, in process:
 * each {@link serve} is one copy, or one start.
 */
import { writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { holdKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord, DedupeEntry } from '../src/holds/hold-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import { inspectJournal } from '../src/journal/recover.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { startAssembled } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import type { MCPackConfig } from '../src/types.js';
import type { Principal } from '../src/contracts.js';
import { textOf } from './support/counting-upstream.js';
import { assembleEnforcing, HEALTHY_IO } from './support/enforce.js';
import { testPrincipal } from './support/gate-harness.js';
import { journalHome, key, lockTable } from './support/journal-gate.js';
import type { JournalHome } from './support/journal-gate.js';

type Fields = Record<string, unknown>;
interface Held {
  readonly status: string;
  readonly hold_id: string;
  readonly decision: string;
  readonly message: string;
}

const ALICE = testPrincipal({ subject: 'person-a', clientId: 'oauth-a' });
const BOB = testPrincipal({ subject: 'person-b', clientId: 'oauth-b' });
const DAY = 86_400_000;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function home(): Promise<{ h: JournalHome; table: ReturnType<typeof lockTable> }> {
  const h = await journalHome('mcpack-again-');
  cleanups.push(() => rm(h.root, { recursive: true, force: true }));
  return { h, table: lockTable() };
}

const TOOLS: BuildToolDefinition[] = [
  { name: 'wire', description: 'wire', inputSchema: { type: 'object', properties: { amount: { type: 'integer' } }, required: ['amount'] }, handler: async () => 'done' },
];
const KEYS = Object.fromEntries(['r1', 's1', 'c1', 'c2', 'w1', 'p1'].map((id) => [id, key(id)]));

interface Copy extends Assembled {
  wire(who: Principal, amount?: number): Promise<Held>;
}

async function serve(h: JournalHome, table: ReturnType<typeof lockTable>, content: readonly string[] = ['c1'], generation = 1): Promise<Copy> {
  const file = join(h.root, 'manifest.json');
  const rulebook = {
    version: 1,
    planApproverRole: 'approver',
    planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } },
    tools: { wire: { needsPlan: false, effect: 'pay', hold: { approvalThreshold: 0, approverRole: 'approver' }, sideEffects: 'once' } },
  };
  writeFileSync(file, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'again', generation }, evidence: { profile: 'facts' }, hooks: {}, rulebook, tools: TOOLS.map((t) => manifestToolEntry(t, 'local')) }));
  const ring = (...ids: readonly string[]) => {
    const [active, ...retired] = ids.map((id) => KEYS[id]!);
    return { active: active!, retired };
  };
  const config = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } },
    defaultRole: 'agent',
    keys: { request: ring('r1'), requestState: ring('s1'), content: ring(...content), webhook: ring('w1'), principal: ring('p1') },
    manifest: { file, hash: loadManifest(file).hash },
    journal: { dir: h.dir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
  } as MCPackConfig;
  const started = await startAssembled(
    assembleEnforcing(config, {
      ...createBuildBackend(TOOLS),
      serverInfo: { name: 'again', version: '1.0.0' },
      holdSweepMs: 0,
      enforceIo: HEALTHY_IO,
      journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked', locks: table.provider(), compactionTimers: false, wall: () => h.clock.t, exit: () => undefined },
      evidenceIo: { log: () => undefined },
    }),
  );
  cleanups.push(() => started.handle.destroy({ timeoutMs: 0 }));
  return Object.assign({ ...started }, {
    wire: async (who: Principal, amount = 1): Promise<Held> =>
      JSON.parse(textOf((await started.gate.callTool(who, 'wire', { amount }, new AbortController().signal)) as CallToolResult)) as Held,
  });
}

async function evidence(h: JournalHome): Promise<Fields[]> {
  const found: Fields[] = [];
  await inspectJournal(join(h.dir, 'journal'), createFileOps(), {
    onBatch: (batch) => {
      for (const r of batch.records) if (r.kind === 'evidence') found.push(r.record as unknown as Fields);
    },
  });
  return found;
}

/** The second answer names the first one's hold and decision, in its members and its text; the one `held` record has it. */
async function sameAnswer(h: JournalHome, first: Held, again: Held): Promise<void> {
  expect(again).toEqual(first);
  expect(again.message).toContain(`(decision ${first.decision})`);
  const records = (await evidence(h)).filter((r) => r['phase'] !== 'checkpoint');
  expect(records.map((r) => r['phase'])).toEqual(['held']);
  expect(records[0]).toMatchObject({ decisionId: first.decision, holdId: first.hold_id });
}

/** The dedupe entry of a waiting hold. */
async function entryOf(g: Copy, holdId: string): Promise<{ at: string; value: DedupeEntry; version: number }> {
  const store = g.journal!.store()!;
  const hold = (await store.get<CallHoldRecord>(holdKeyOf(g.keys!.content, holdId), { fresh: true }))!.value;
  const found = (await store.get<DedupeEntry>(hold.dedupeKey, { fresh: true }))!;
  return { at: hold.dedupeKey, value: found.value, version: found.version };
}

describe('a held call sent again names the hold\'s own decision', () => {
  it('on the same copy: the entry holds the decision, no record is written, however often it is sent', async () => {
    const { h, table } = await home();
    const g = await serve(h, table);
    const first = await g.wire(ALICE);
    expect((await entryOf(g, first.hold_id)).value).toEqual({ holdKey: holdKeyOf(g.keys!.content, first.hold_id), decisionId: first.decision });
    await sameAnswer(h, first, await g.wire(ALICE));
    await sameAnswer(h, first, await g.wire(ALICE));
  });

  it('on a second copy over the same journal', async () => {
    const { h, table } = await home();
    const a = await serve(h, table);
    const b = await serve(h, table);
    const first = await a.wire(ALICE);
    await sameAnswer(h, first, await b.wire(ALICE));
  });

  it('after a restart', async () => {
    const { h, table } = await home();
    const before = await serve(h, table);
    const first = await before.wire(ALICE);
    await before.handle.destroy();
    await sameAnswer(h, first, await (await serve(h, table)).wire(ALICE));
  });

  it('after a content-key change the old hold is closed, so the same call is a new hold with a new decision', async () => {
    const { h, table } = await home();
    const before = await serve(h, table);
    const first = await before.wire(ALICE);
    await before.handle.destroy();
    const after = await serve(h, table, ['c2', 'c1'], 2);
    // The switch closed the hold: nobody can decide it, so naming it would leave the call waiting for nothing.
    const old = await after.journal!.store()!.get<CallHoldRecord>(holdKeyOf(before.keys!.content, first.hold_id), { fresh: true });
    expect(old?.value.status).toBe('closed');
    const next = await after.wire(ALICE);
    expect([next.hold_id === first.hold_id, next.decision === first.decision]).toEqual([false, false]);
    expect((await evidence(h)).filter((r) => r['phase'] === 'held').map((r) => r['decisionId'])).toEqual([first.decision, next.decision]);
    expect(await after.wire(ALICE)).toEqual(next);
  });

  it('two callers: each is told its own hold\'s decision, never the other\'s', async () => {
    const { h, table } = await home();
    const g = await serve(h, table);
    const alice = await g.wire(ALICE);
    const bob = await g.wire(BOB);
    expect([bob.hold_id === alice.hold_id, bob.decision === alice.decision]).toEqual([false, false]);
    expect(await g.wire(ALICE)).toEqual(alice);
    expect(await g.wire(BOB)).toEqual(bob);
  });

  it('after the hold expired: a new hold and a new decision, which the next repeat names', async () => {
    const { h, table } = await home();
    const g = await serve(h, table);
    const first = await g.wire(ALICE);
    h.clock.t += DAY + 1;
    const next = await g.wire(ALICE);
    expect([next.hold_id === first.hold_id, next.decision === first.decision]).toEqual([false, false]);
    expect(await g.wire(ALICE)).toEqual(next);
    expect((await evidence(h)).filter((r) => r['phase'] === 'held').map((r) => r['decisionId'])).toEqual([first.decision, next.decision]);
  });

  it('an entry written without the decision answers with a new one, as before', async () => {
    const { h, table } = await home();
    const g = await serve(h, table);
    const first = await g.wire(ALICE);
    const { at, value, version } = await entryOf(g, first.hold_id);
    const store = g.journal!.store()!;
    expect(await store.commit({ expect: { [at]: version }, put: { [at]: { holdKey: value.holdKey } } })).toMatchObject({ ok: true });
    const again = await g.wire(ALICE);
    expect(again.hold_id).toBe(first.hold_id);
    expect(again.decision).not.toBe(first.decision);
    expect(again.decision).toMatch(/^dec_[A-Za-z0-9_-]{22}$/);
  });
});
