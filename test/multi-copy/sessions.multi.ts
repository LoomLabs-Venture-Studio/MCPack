/**
 * People's sessions with copies in processes of their own, on one journal directory (21C contracts §8.1: SS-8, XA-3),
 * and a copy killed just after its caller got an answer (§2.4: written before anybody gets it). Each copy is the built
 * package serving, with the labelled tools of `support/copy-runner.ts`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../src/session/record.js';
import type { CallerEvidenceRecord } from '../../src/state/store.js';
import { copyDeployment, startLockHelper } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyOptions, CopyProcess, StartOptions } from '../support/copy-runner.js';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const HOUR = 3_600_000;
const ADMISSION = { openPlans: 50, pendingHolds: 50, perMinute: 600, burst: 50, deploymentWide: 1_000 };

const procs: CopyProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function deploy(options: CopyOptions = {}): { readonly d: CopyDeployment; start(o?: StartOptions): Promise<CopyProcess> } {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-se-'));
  roots.push(root);
  const d = copyDeployment(root, { labels: true, compactionTimers: false, admission: ADMISSION, durableWaitTimeoutMs: 20_000, ...options });
  return {
    d,
    async start(o) {
      const proc = await d.start(o);
      procs.push(proc);
      return proc;
    },
  };
}

/** An agent of a person: the person is `userKey`, the agent only names the caller. */
const call = (copy: CopyProcess, person: string, agent: string, tool: string, args: object = {}, die = false): Promise<CallAnswer> =>
  copy.request<CallAnswer>('callFor', { agent, userKey: person, tool, args, die });
const statusOf = (answer: CallAnswer): string | undefined => (answer.text.startsWith('{') ? (JSON.parse(answer.text) as { status?: string }).status : undefined);
const holdOf = (answer: CallAnswer): string => (JSON.parse(answer.text) as { hold_id: string }).hold_id;
const records = (copy: CopyProcess): Promise<CallerEvidenceRecord[]> => copy.request<CallerEvidenceRecord[]>('records');
/** A held read, approved and run to its end on `copy`. */
async function approvedRead(copy: CopyProcess, person: string): Promise<string> {
  const held = await call(copy, person, 'agent-a', 'read_customer', { q: 'hold' });
  expect(statusOf(held)).toBe('held');
  const holdId = holdOf(held);
  expect(await copy.request('approve', { holdId, as: 'fin1' })).toMatchObject({ ok: true });
  await expect.poll(async () => (await copy.request<{ status: string }>('hold', { holdId })).status, { timeout: 30_000 }).toBe('completed');
  await copy.request('runsIdle');
  return holdId;
}

describe('SS-8: two copies and one session', () => {
  it('changes that meet are all kept: tools, classes and scores of both copies', async () => {
    const t = deploy({ detector: true });
    const [a, b] = [await t.start(), await t.start()];
    const lock = await startLockHelper(t.d.root);
    procs.push(lock);
    await lock.request('open', { dir: t.d.journalDir });
    /** Both copies read the person's session and queue their batch while neither can write it. */
    const meet = async <T>(act: () => Promise<T>): Promise<T> => {
      await lock.request('hold', { dir: t.d.journalDir, name: 'write', mode: 'exclusive' });
      const acting = act();
      // Each copy has its batch in flight: it has read, and waits for the lock.
      for (const copy of [a, b]) await expect.poll(() => copy.request<number>('sessionBatches'), { timeout: 30_000, interval: 5 }).toBe(1);
      await lock.request('release', { dir: t.d.journalDir, name: 'write' });
      return acting;
    };
    const conflicts = async (): Promise<number> => {
      const of = await Promise.all([a, b].map((copy) => copy.request<{ conflicts: { version: number; crossCopy: number } }>('journalMetrics')));
      return of.reduce((sum, m) => sum + m.conflicts.version + m.conflicts.crossCopy, 0);
    };
    /** Each copy's answer adds something the session hasn't got: a settlement that adds nothing makes nobody lose. */
    const pair = (tools: readonly [string, string], score: string): Promise<CallAnswer[]> =>
      Promise.all([a, b].map((copy, c) => call(copy, 'ann', `agent-${c}`, tools[c]!, { score: `${score}_${c}` })));

    // Before the tools run: each dispatch joins its tool.
    const first = await meet(() => pair(['read_mail', 'read_file'], 's'));
    expect(first.map(({ text }) => text)).toEqual(['done read_mail', 'done read_file']);
    const before = await conflicts();
    expect(before).toBeGreaterThan(0);

    // After the tools ran: each answer's settlement adds its score.
    for (const copy of [a, b]) await copy.request('arm', { point: 'late' });
    const second = pair(['read_customer', 'read_mail'], 't');
    await expect.poll(() => t.d.upstream().filter((line) => line.kind === 'seen').length, { timeout: 30_000 }).toBe(4);
    await meet(() => Promise.all([a, b].map((copy) => copy.request('release'))));
    expect((await second).map(({ text }) => text)).toEqual(['done read_customer', 'done read_mail']);
    expect(await conflicts()).toBeGreaterThan(before);

    for (const copy of [a, b]) {
      const session = (await copy.request<SessionRecord>('session', { userKey: 'ann' }))!;
      expect(session.tools).toEqual(['read_customer', 'read_file', 'read_mail']);
      expect(session.classes).toEqual(['customer', 'file', 'mail']);
      // `read_customer` scores `injection`; the others name the round and the copy.
      expect(Object.keys(session.scores).sort()).toEqual(['injection', 's_0', 's_1', 't_1']);
    }
  });

  it.each([['with the hook', true], ['without one', false]] as const)('a copy decides on what the other has just returned, %s', async (_name, detector) => {
    const t = deploy({ detector });
    const copies = [await t.start(), await t.start()] as const;
    for (let i = 0; i < 20; i += 1) {
      const [reads, sends] = i % 2 === 0 ? copies : ([copies[1], copies[0]] as const);
      const person = `just-${i}`;
      expect((await call(reads, person, 'agent-a', 'read_customer')).text).toBe('done read_customer');
      expect(statusOf(await call(sends, person, 'agent-b', 'send_email'))).toBe('held');
      // With the hook, the other copy was also shown what the check of that answer found.
      if (detector) expect(await sends.request('seen', { tool: 'send_email' })).toMatchObject({ tools: ['read_customer'], scores: { injection: 0.9 } });
    }
  });
});

describe('XA-3: agent A reads on one copy, agent B of the same person sends on another', () => {
  const caught = async (copy: CopyProcess, person: string): Promise<void> => {
    for (const q of ['Ann, ann@example.com', 'lunch?']) expect(statusOf(await call(copy, person, 'agent-b', 'send_email', { q }))).toBe('held');
  };

  it('held on the other copy, and still after a restart, a compaction and a principal-key switch', async () => {
    const t = deploy();
    let [a, b] = [await t.start(), await t.start()];
    expect((await call(b, 'ann', 'agent-b', 'send_email')).text).toBe('done send_email');
    expect((await call(a, 'ann', 'agent-a', 'read_customer')).text).toBe('done read_customer');
    await caught(b, 'ann');
    // A restart of every copy.
    await a.close();
    await b.close();
    [a, b] = [await t.start(), await t.start()];
    await caught(b, 'ann');
    expect(await a.request('compact')).toMatchObject({ done: true });
    await caught(b, 'ann');
    // A principal-key switch needs every other copy stopped; the keys are in the fingerprint, so a new generation.
    await a.close();
    await b.close();
    const next: StartOptions = { generation: 2, tweak: { principalKeys: ['p2', 'p1'] } };
    const c = await t.start(next);
    expect(await c.request('switched')).not.toBeNull();
    await caught(c, 'ann');
    // And the next copy on the new key, after the session has moved to its new name by a call that joins it.
    await call(c, 'ann', 'agent-a', 'read_mail');
    await caught(await t.start(next), 'ann');
  });

  it('through an approved read whose answer is collected 23 hours later, and only when it is', async () => {
    const t = deploy({ holdSweepMs: 0 });
    const [a, b] = [await t.start(), await t.start()];
    const clocks = (hours: number): Promise<unknown> => Promise.all([a, b].map((copy) => copy.request('setClock', { offsetMs: hours * HOUR })));
    const collected = await approvedRead(a, 'ann');
    await approvedRead(a, 'bea');
    await clocks(23);
    expect((await call(b, 'ann', 'agent-a', 'read_customer', { hold_id: collected })).text).toBe('done read_customer');
    // 46 hours after the run: what is left of Ann's session is what the collection added. Bea never collected.
    await clocks(46);
    await caught(b, 'ann');
    expect((await call(b, 'bea', 'agent-b', 'send_email')).text).toBe('done send_email');
  });

  it('in watch mode it goes through, and one record says wouldBe', async () => {
    const t = deploy();
    const [a, b] = [await t.start({ tweak: { mode: 'watch' } }), await t.start({ tweak: { mode: 'watch' } })];
    expect((await call(b, 'ann', 'agent-b', 'send_email')).text).toBe('done send_email');
    await call(a, 'ann', 'agent-a', 'read_customer');
    expect((await call(b, 'ann', 'agent-b', 'send_email')).text).toBe('done send_email');
    const sent = (await records(a)).filter((r) => r.tool === 'send_email' && r.wouldBe !== undefined);
    expect(sent).toEqual([expect.objectContaining({ phase: 'authorized', wouldBe: { outcome: 'hold', stage: 'rules' }, rulesFired: ['after-customer'] })]);
  });

  it('two persons: NOT caught, the stated gap', async () => {
    const t = deploy();
    const [a, b] = [await t.start(), await t.start()];
    await call(a, 'ann', 'agent-a', 'read_customer');
    expect((await call(b, 'bea', 'agent-b', 'send_email', { q: 'Ann, ann@example.com' })).text).toBe('done send_email');
  });
});

// A killed process keeps what it wrote in the OS's cache, flushed or not: this shows that the record was written before the
// answer. That it was flushed by then is `test/session-order.test.ts`'s, which judges the file.
describe('a copy killed the moment its caller has the answer: the next copy knows the tool, its class and the score', () => {
  /** What the engine of `copy` is shown when the person's next email is judged; the email is held. */
  async function nextDecision(copy: CopyProcess, person: string): Promise<void> {
    expect(statusOf(await call(copy, person, 'agent-b', 'send_email'))).toBe('held');
    expect(await copy.request('seen', { tool: 'send_email' })).toMatchObject({ tools: ['read_customer'], dataClasses: ['customer'], scores: { injection: 0.9 } });
  }

  it('a direct answer that the response hook checked', async () => {
    const t = deploy({ detector: true });
    for (let i = 0; i < 3; i += 1) {
      const a = await t.start();
      expect((await call(a, `killed-${i}`, 'agent-a', 'read_customer', {}, true)).text).toBe('done read_customer');
      await a.exited;
      const b = await t.start();
      await nextDecision(b, `killed-${i}`);
      await b.close();
    }
  });

  it('a stored answer handed out', async () => {
    const t = deploy({ detector: true, holdSweepMs: 0 });
    const a = await t.start();
    const holdId = await approvedRead(a, 'ann');
    await a.request('setClock', { offsetMs: 23 * HOUR });
    expect((await call(a, 'ann', 'agent-a', 'read_customer', { hold_id: holdId }, true)).text).toBe('done read_customer');
    await a.exited;
    // 46 hours after the run, only the hand-out's join keeps the session, with what the run found.
    await nextDecision(await t.start({ wallOffsetMs: 46 * HOUR }), 'ann');
  });
});
