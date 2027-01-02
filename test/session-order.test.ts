/**
 * The order for direct calls (21C contracts §2.4): nobody gets an answer before what MCPack must remember about it is on
 * disk, and no tool runs before its session has it. SS-4 and SS-5 for direct calls, the hour (part of SS-3), SS-10 and SS-11.
 * The harness (`support/session-copies.ts`) keeps the flushed journal at each start and each answer, and opens it again
 * as after a crash: the file is the judge.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend, httpUpstreamFailure } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { CallContext, RiskEngine, SessionView } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { ANSWER_WAIT_MS, REJOIN_AFTER_MS } from '../src/pipeline/reserve.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { MARK_MS, MARK_SLACK_MS } from '../src/session/record.js';
import { UpstreamNotSentError } from '../src/transport/upstream-http.js';
import { ALICE, BOB, T0 } from './support/journal-gate.js';
import { answerOf, answerWaits, deployment, POINTS, WITHHELD } from './support/session-copies.js';
import type { CopyOptions, Found } from './support/session-copies.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
const HOUR = 3_600_000;
const DATA = 'read_crm data';
/** What the hook found in every answer below that has a finding. */
const FOUND = { scores: { injection: 0.9 } } as const;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Copy = Awaited<ReturnType<ReturnType<typeof deployment>['start']>>;
type Call = ReturnType<Copy['call']>;

function later<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((r) => (resolve = r)), resolve };
}
/** An engine that allows every call, and lets a test see its context. */
const engineThat = (sees: (ctx: CallContext) => unknown): RiskEngine =>
  ({ name: 'watcher', version: '1', evaluateCall: (ctx: CallContext) => (sees(ctx), { outcome: 'allow', rulesFired: [], scores: {} }) }) as unknown as RiskEngine;
const waits = () => {
  const watched = answerWaits();
  cleanups.push(watched.restore);
  return watched;
};
/** Waits with room for a slow runner. */
const until = <T>(read: () => T) => expect.poll(read, { timeout: 30_000, interval: 5 });
/** Long enough for an answer that doesn't wait for the disk to show itself. */
const aMoment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));

/** The rule, against the file: each tool that started and each answer that was given was on disk by then. */
function expectOrder(files: Map<string, Found>, calls: readonly { readonly call: Call; readonly tool: string; readonly scores?: Readonly<Record<string, number>>; readonly remembered?: boolean }[]): void {
  for (const { call, tool, scores = {}, remembered = true } of calls) {
    const { decisionId, text } = call;
    const started = files.get(`${decisionId} starts`);
    if (started !== undefined) {
      expect(started.session?.tools, `${decisionId} starts`).toContain(tool);
      expect(started.records).toContain(`${decisionId}/authorized`);
    }
    if (text !== `${tool} data` || !remembered) continue;
    const answered = files.get(`${decisionId} answered`)!;
    expect(answered.session?.tools, `${decisionId} answered`).toContain(tool);
    expect(answered.session?.scores).toMatchObject(scores);
    expect(answered.records).toContain(`${decisionId}/completed`);
  }
}

describe('SS-4: a checked answer waits for the disk, wherever the disk stops', () => {
  for (const copies of [1, 2]) {
    for (const point of POINTS) {
      for (const how of ['fail', 'go on'] as const) {
        it(`two equal answers on ${copies === 1 ? 'one copy' : 'two copies'}, stopped ${point}, ${how === 'fail' ? 'then a disk error' : 'a stall'}`, async () => {
          const clock = waits();
          const d = deployment(cleanups);
          const a = await d.start();
          const b = copies === 1 ? a : await d.start();
          const [one, two] = [later<CallToolResult>(), later<CallToolResult>()];
          const first = a.call('read_crm', { answer: one.promise, found: FOUND });
          const second = b.call('read_crm', { answer: two.promise, found: FOUND });
          await until(() => a.started.length + (b === a ? 0 : b.started.length)).toBe(2);
          const stop = a.stopAt(point);
          one.resolve(answerOf(DATA));
          await stop.reached();
          two.resolve(answerOf(DATA));
          await aMoment();
          // What they found isn't known to be on disk, so neither is out. (Another copy sees nothing of the first before
          // it is written, so its own answer doesn't wait for it.)
          expect(first.text).toBeUndefined();
          if (copies === 1 || point !== 'before the queue') expect(second.text).toBeUndefined();
          if (how === 'go on') clock.expire();
          stop.end(how);
          await first.done;
          if (copies === 2 && how === 'fail') await a.close();
          await second.done;
          expect(first.text).toContain(WITHHELD);
          expect(a.withheld).toContain(`${how === 'fail' ? 'failed' : 'slow'} read_crm`);
          // The second copy's own flush covers what the first wrote, once the first has let go of the lock.
          if (copies === 2 && how === 'fail') expect(second.text).toBe(DATA);
          await Promise.all([...a.tracked, ...b.tracked]);
          const files = await d.judge();
          expectOrder(files, [{ call: first, tool: 'read_crm', scores: FOUND.scores }, { call: second, tool: 'read_crm', scores: FOUND.scores }]);
          // A stall only made the caller give up: the record is written all the same.
          if (how === 'go on') expect(files.get('now')).toMatchObject({ session: { scores: FOUND.scores }, records: expect.arrayContaining([`${first.decisionId}/completed`, `${second.decisionId}/completed`]) });
        });
      }
    }
  }
});

it('SS-4: two equal answers on one copy, the first of which then loses to another copy: the second, which adds nothing, does not go out without it', async () => {
  const d = deployment(cleanups);
  const [a, b] = [await d.start(), await d.start()];
  const [one, two] = [later<CallToolResult>(), later<CallToolResult>()];
  const calls = [one, two].map(({ promise }) => a.call('read_crm', { answer: promise, found: FOUND }));
  await until(() => a.started.length).toBe(2);
  a.lock.cut = true;
  one.resolve(answerOf(DATA));
  await until(() => a.tries('completed').length).toBe(1);
  two.resolve(answerOf(DATA));
  await until(() => a.tries('completed').length).toBe(2);
  expect(Object.keys(a.tries('completed')[1]!.put)).not.toContain(d.sessionKey);
  await b.call('read_mail').done;
  // The first tries again only once the second has had its chance to land without it.
  const retry = later<void>();
  a.beforeBatch((batch) => (Object.keys(batch.put).some((k) => k.includes(`${calls[0]!.decisionId}/completed`)) ? retry.promise : undefined));
  a.lock.cut = false;
  await aMoment();
  retry.resolve();
  expect(await Promise.all(calls.map((call) => call.done))).toEqual([DATA, DATA]);
  expectOrder(await d.judge(), calls.map((call) => ({ call, tool: 'read_crm', scores: FOUND.scores })));
});

describe('SS-4: a tool starts only once its join is on disk', () => {
  for (const [name, tool, options] of [
    ['a call that reserves', 'read_crm', {}],
    ['a call that reserves nothing', 'read_crm', { rulebook: false }],
    ['the same with an engine', 'read_crm', { rulebook: false, riskEngine: engineThat(() => undefined) }],
    ['a watch call', 'read_crm', { mode: 'watch' }],
  ] as const) {
    for (const point of POINTS) {
      it(`${name}, stopped ${point}: a disk error refuses it, a stall starts it later`, async () => {
        for (const how of ['fail', 'go on'] as const) {
          const d = deployment(cleanups);
          const a = await d.start(options);
          const stop = a.stopAt(point);
          const call = a.call(tool);
          await stop.reached();
          await aMoment();
          expect(a.started).toEqual([]);
          stop.end(how);
          expect(await call.done).toBe(how === 'fail' ? `Refused. (decision ${call.decisionId})` : `${tool} data`);
          expect(a.started).toEqual(how === 'fail' ? [] : [tool]);
          expectOrder(await d.judge(), [{ call, tool }]);
        }
      });
    }
  }

  it('past the durable wait it is refused `journal.durable_timeout`; the join that lands after all is of a tool that never ran', async () => {
    for (const options of [{}, { rulebook: false }, { mode: 'watch' }] as const) {
      const d = deployment(cleanups);
      const a = await d.start({ durableWaitTimeoutMs: 100, ...options });
      const stop = a.stopAt('between append and flush');
      const call = a.call('read_mail');
      await call.done;
      expect([call.outcome!.outcome, call.outcome!.rulesFired, a.started]).toEqual(['deny', ['journal.durable_timeout'], []]);
      stop.end('go on');
      await a.store.flush();
      expect((await d.judge()).get('now')!.session!.tools).toEqual(['read_mail']);
    }
  });

  it('a dispatch that relied on a queued batch that then loses: stages 6 to 9 again, on what landed', async () => {
    const views: (SessionView | undefined)[] = [];
    const riskEngine = engineThat((ctx) => views.push(ctx.session));
    const d = deployment(cleanups);
    const [a, b] = [await d.start({ riskEngine }), await d.start()];
    const answer = later<CallToolResult>();
    const first = a.call('read_crm', { answer: answer.promise, found: FOUND });
    await until(() => a.started.length).toBe(1);
    a.lock.cut = true;
    answer.resolve(answerOf(DATA));
    await until(() => a.tries('completed').length).toBe(1);
    // Its own tool is in the session already, so it writes nothing; it still expects what it read, which is only queued.
    const second = a.call('read_crm');
    await until(() => a.tries('authorized').length).toBe(2);
    await b.call('read_mail').done;
    a.lock.cut = false;
    await Promise.all([first.done, second.done]);
    expect([a.tries('completed').length, a.tries('authorized').length, a.started.length]).toEqual([3, 3, 2]);
    expect(views.map((v) => v!.tools)).toEqual([[], ['read_crm'], ['read_crm', 'read_mail']]);
    expect(views[1]!.scores).toEqual(FOUND.scores);
    expectOrder(await d.judge(), [{ call: first, tool: 'read_crm', scores: FOUND.scores }, { call: second, tool: 'read_crm' }]);
  });

  it("without the hook: a tool whose join another copy has only written waits for that copy's flush, and its answer then waits for nothing", async () => {
    const d = deployment(cleanups);
    const [a, b] = [await d.start({ checksAnswers: false }), await d.start({ checksAnswers: false })];
    const stop = a.stopAt('between append and flush');
    const first = a.call('read_crm');
    await stop.reached();
    const second = b.call('read_crm');
    await until(() => b.tries('authorized').length).toBe(1);
    await aMoment();
    expect(Object.keys(b.batches[0]!.put).filter((k) => k.startsWith('session/'))).toEqual([]);
    expect(b.started).toEqual([]);
    stop.end('fail');
    await first.done;
    await a.close();
    await second.done;
    expect([a.started, second.text]).toEqual([[], DATA]);
    expectOrder(await d.judge(), [{ call: second, tool: 'read_crm', remembered: false }]);
  });
});

describe('SS-5: the wait and its texts', () => {
  const rest = (decisionId: string, none: boolean): string =>
    `${WITHHELD} ${none ? 'This tool changes nothing, so you can call it again later.' : "Don't call the tool again: what it does may already be done. Ask the operator."} (decision ${decisionId})`;

  it('a record that lands after the durable wait, within the 10 seconds: the answer, late; no limit of the store ends it', async () => {
    const clock = waits();
    const d = deployment(cleanups);
    const a = await d.start({ durableWaitTimeoutMs: 100 });
    const answer = later<CallToolResult>();
    const call = a.call('send_email', { answer: answer.promise });
    await until(() => a.started.length).toBe(1);
    const stop = a.stopAt('between append and flush');
    answer.resolve(answerOf('send_email data'));
    await stop.reached();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect([call.text, clock.running(), a.store.journalMetrics().durableTimeouts]).toEqual([undefined, 1, 0]);
    stop.end('go on');
    expect(await call.done).toBe('send_email data');
    expect([clock.running(), a.withheld]).toEqual([0, []]);
    expectOrder(await d.judge(), [{ call, tool: 'send_email' }]);
  });

  for (const [what, checksAnswers, wait] of [['with the hook', true, 0], ['without it, after more than an hour', false, HOUR + 1]] as const) {
    it(`${what}: withheld when the 10 seconds are over, and written all the same; at once when the disk fails; each told once`, async () => {
      const clock = waits();
      const d = deployment(cleanups);
      for (const [tool, none, options] of [['read_crm', true, {}], ['send_email', false, {}], ['read_crm', false, { rulebook: false }], ['read_mail', true, { mode: 'watch' }]] as const) {
        const a = await d.start({ checksAnswers, ...options });
        const go = [later<CallToolResult>(), later<CallToolResult>()];
        const calls = go.map(({ promise }) => a.call(tool, { answer: promise }));
        await until(() => a.started.length).toBe(2);
        d.time.now += wait;
        const slow = a.stopAt('before the append');
        go[0]!.resolve(answerOf(`${tool} data`));
        await slow.reached();
        expect(clock.running()).toBe(1);
        clock.expire();
        expect(await calls[0]!.done).toBe(rest(calls[0]!.decisionId, none));
        expect(calls[0]!.outcome!.result.isError).toBe(true);
        slow.end('go on');
        await Promise.all(a.tracked);
        expect((await d.judge()).get('now')!.records).toContain(`${calls[0]!.decisionId}/completed`);
        const broken = a.stopAt('between append and flush');
        go[1]!.resolve(answerOf(`${tool} data`));
        await broken.reached();
        broken.end('fail');
        expect(await calls[1]!.done).toBe(rest(calls[1]!.decisionId, none));
        expect(a.withheld).toEqual([`slow ${tool}`, `failed ${tool}`]);
        await a.close();
      }
    });
  }

  it('what is not a tool\'s answer to its caller waits for nothing and leaves the session alone', async () => {
    const clock = waits();
    const d = deployment(cleanups);
    const a = await d.start();
    const b = await d.start({ rulebook: false });
    await expect(b.call('send_email', { answer: () => Promise.reject(new Error('gone')) }).done).rejects.toThrow('gone');
    expect(await a.call('send_email', { answer: () => Promise.reject(new Error('gone')) }).done).toContain('Outcome unknown');
    // A failure MCPack made itself is known by identity, whatever it says.
    const unsent = httpUpstreamFailure('send_email', new UpstreamNotSentError('unreachable'), false)!;
    for (const copy of [a, b]) expect((await copy.call('send_email', { answer: Promise.resolve(unsent), found: FOUND }).done)).toContain('othing was sent');
    for (const copy of [a, b]) {
      const after = copy.batches.filter((batch) => !copy.tries('authorized').includes(batch));
      expect([after.length, after.flatMap((batch) => Object.keys({ ...batch.expect, ...batch.put })).filter((k) => k.startsWith('session/'))]).toEqual([2, []]);
      expect([clock.running(), copy.withheld]).toEqual([0, []]);
    }
  });

  it('an operation record that is gone: the answer is remembered without it', async () => {
    const d = deployment(cleanups);
    const a = await d.start();
    const answer = later<CallToolResult>();
    const call = a.call('read_crm', { answer: answer.promise, found: FOUND });
    await until(() => a.started.length).toBe(1);
    const op = Object.keys(a.batches[0]!.put).find((k) => k.startsWith('op/'))!;
    await a.store.commit({ put: { [op]: null } });
    answer.resolve(answerOf(DATA));
    expect(await call.done).toBe(DATA);
    expectOrder(await d.judge(), [{ call, tool: 'read_crm', scores: FOUND.scores }]);
  });

  it('a damaged session: the call is refused, in watch mode too, and an answer that needs it is withheld', async () => {
    const d = deployment(cleanups);
    for (const mode of ['enforce', 'watch'] as const) {
      const a = await d.start({ mode });
      const answer = later<CallToolResult>();
      const running = a.call('read_crm', { answer: answer.promise });
      await until(() => a.started.length).toBe(1);
      const before = await a.session();
      await a.store.commit({ put: { [d.sessionKey]: { v: 0 } } });
      for (const copy of [a, await d.start({ mode, rulebook: false })]) {
        const refused = copy.call('read_mail');
        await refused.done;
        expect([refused.outcome!.outcome, refused.outcome!.rulesFired]).toEqual(['deny', ['quota.store_refused']]);
      }
      answer.resolve(answerOf(DATA));
      expect(await running.done).toBe(rest(running.decisionId, true));
      expect([a.withheld, a.started]).toEqual([['damaged read_crm'], ['read_crm']]);
      await a.store.commit({ put: { [d.sessionKey]: before } });
    }
  });
});

describe('SS-3: the hour, without the hook', () => {
  /** One read that takes a while, `change` made to the clock meanwhile: whether its answer had a session part, and the session. */
  const reads = async (change: (time: { now: number; back: number }) => void, options: CopyOptions = {}) => {
    const d = deployment(cleanups);
    const a = await d.start({ checksAnswers: false, ...options });
    const answer = later<CallToolResult>();
    const call = a.call('read_crm', { answer: answer.promise });
    await until(() => a.started.length).toBe(1);
    change(d.time);
    answer.resolve(answerOf(DATA));
    expect(await call.done).toBe(DATA);
    await a.store.flush();
    const [completed] = a.tries('completed');
    const waited = Object.keys(completed!.expect ?? {}).includes(d.sessionKey);
    expectOrder(await d.judge(), [{ call, tool: 'read_crm', remembered: waited }]);
    return { waited, session: (await a.session())! };
  };

  it('up to one hour after its dispatch an answer is settled as today; past it the tool joins again first', async () => {
    expect(REJOIN_AFTER_MS).toBe(HOUR);
    for (const options of [{}, { rulebook: false }, { mode: 'watch' }] as const) {
      for (const [ms, waited] of [[59 * 60_000, false], [HOUR, false], [HOUR + 1, true], [61 * 60_000, true]] as const) {
        const got = await reads((time) => void (time.now += ms), options);
        expect([options, ms, got.waited, got.session.lastActivity]).toEqual([options, ms, waited, waited ? T0 + ms : T0]);
      }
    }
  });

  it("past the session's end it starts a new one, with this tool", async () => {
    const { waited, session } = await reads((time) => void (time.now += 25 * HOUR));
    expect([waited, session.startedAt, session.tools, session.classes]).toEqual([true, T0 + 25 * HOUR, ['read_crm'], ['customer']]);
  });

  it('a clock stepped ahead makes the answer late; one stepped back stands still, for the hour and for the session', async () => {
    expect((await reads((time) => void (time.now += 48 * HOUR))).session.startedAt).toBe(T0 + 48 * HOUR);
    const back = await reads((time) => void (time.now -= 2 * HOUR));
    expect([back.waited, back.session.lastActivity]).toEqual([false, T0]);
    // Gate time before the dispatch's can't happen inside a call; it would count as late.
    expect((await reads((time) => void (time.back = 1))).waited).toBe(true);
  });
});

describe("SS-3: an answer's settlement takes its time in the person's turn", () => {
  it('a clock that moves while it waits for the turn is the time the session gets', async () => {
    const d = deployment(cleanups);
    const a = await d.start();
    const [first, second] = [later<CallToolResult>(), later<CallToolResult>()];
    const ahead = a.call('send_email', { answer: first.promise });
    const behind = a.call('read_crm', { answer: second.promise });
    await until(() => a.started.length).toBe(2);
    let holds = false;
    const held = later<void>();
    a.beforeBatch((batch) => (!holds && Object.keys(batch.put).some((k) => k.endsWith('/completed')) ? ((holds = true), held.promise) : undefined));
    first.resolve(answerOf('send_email data'));
    // The first answer's settlement has the person's turn, and keeps it until its batch is queued.
    await until(() => holds).toBe(true);
    second.resolve(answerOf(DATA));
    await aMoment();
    d.time.now += 10 * 60_000;
    held.resolve();
    expect([await ahead.done, await behind.done]).toEqual(['send_email data', DATA]);
    await a.store.flush();
    expect((await a.session())!.lastActivity).toBe(T0 + 10 * 60_000);
  });
});

describe('SS-11: turns', () => {
  const MANY = 128;
  const burst = async (copies: number) => {
    const d = deployment(cleanups);
    const all: Copy[] = [];
    for (let i = 0; i < copies; i += 1) all.push(await d.start());
    const answer = later<CallToolResult>();
    const calls = Array.from({ length: MANY }, (_, i) => all[i % copies]!.call('read_mail', { answer: answer.promise, found: { scores: { [`s${i % 16}`]: (i + 1) / MANY }, unscreened: 'response_timeout' } }));
    await until(() => all.reduce((sum, copy) => sum + copy.started.length, 0)).toBe(MANY);
    answer.resolve(answerOf('read_mail data'));
    await Promise.all(calls.map((call) => call.done));
    expect(calls.filter((call) => call.text !== 'read_mail data')).toEqual([]);
    const now = (await d.judge(true)).get('now')!;
    // The highest score each name was given, in whatever order they landed.
    expect(now.session!.scores).toEqual(Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`s${i}`, (MANY - 15 + i) / MANY])));
    expect(now.session!.unscreened).toEqual({ response_timeout: T0 + MARK_MS + MARK_SLACK_MS });
    expect(now.records.filter((r) => r.endsWith('/completed'))).toHaveLength(MANY);
    return all.reduce((sum, copy) => sum + copy.tries('completed').length, 0);
  };

  it(`${MANY} checked answers of one person at once land in ${MANY} tries on one copy`, async () => {
    expect(await burst(1)).toBe(MANY);
  });

  it('and all of them land on two', async () => {
    expect(await burst(2)).toBeGreaterThanOrEqual(MANY);
  });

  it("without the hook a settlement within the hour takes no turn: it doesn't wait for one that has a session part, and another person's never does", async () => {
    const d = deployment(cleanups);
    const a = await d.start({ checksAnswers: false });
    const [early, late] = [later<CallToolResult>(), later<CallToolResult>()];
    const old = a.call('send_email', { answer: late.promise });
    await until(() => a.started.length).toBe(1);
    d.time.now += HOUR + 1;
    const young = a.call('read_crm', { answer: early.promise });
    await until(() => a.started.length).toBe(2);
    let holds = false;
    const held = later<void>();
    a.beforeBatch((batch) => (!holds && Object.keys(batch.put).some((k) => k.endsWith('/completed')) ? ((holds = true), held.promise) : undefined));
    late.resolve(answerOf('send_email data'));
    await until(() => holds).toBe(true);
    // The late one has the person's turn now, and keeps it.
    early.resolve(answerOf(DATA));
    expect(await young.done).toBe(DATA);
    expect(await a.call('read_mail', { who: BOB }).done).toBe('read_mail data');
    const next = a.call('read_mail', { who: ALICE });
    await aMoment();
    expect([old.text, next.text]).toEqual([undefined, undefined]);
    held.resolve();
    expect([await old.done, await next.done]).toEqual(['send_email data', 'read_mail data']);
  });

  for (const [name, options] of [['a call that reserves', {}], ['one that reserves nothing', { rulebook: false }], ['a watch call', { mode: 'watch' }]] as const) {
    it(`${name}: the 64th try can still run it, the 65th is \`quota.contention\``, async () => {
      for (const losses of [63, 64]) {
        const d = deployment(cleanups);
        const a = await d.start(options);
        await a.call('read_mail').done;
        const session = await a.session();
        let left = losses;
        // Another writer's change just before each try: the batch joins a new tool, so it expects what it read.
        a.beforeBatch(async (batch, commit) => {
          if (batch.put[d.sessionKey] !== undefined && (left -= 1) >= 0) await commit({ put: { [d.sessionKey]: session } });
        });
        const call = a.call('read_crm');
        await call.done;
        expect([a.tries('authorized').length - 1, a.started.slice(1), call.outcome!.outcome, call.outcome!.rulesFired]).toEqual(
          losses === 63 ? [64, ['read_crm'], 'allow', []] : [64, [], 'deny', ['quota.contention']],
        );
      }
    });
  }

  it("another copy's compaction between the read and the batch counts as one more try", async () => {
    const d = deployment(cleanups);
    const [a, b] = [await d.start(), await d.start()];
    await a.call('read_mail').done;
    let compacted = false;
    a.beforeBatch(async (batch) => {
      if (compacted || batch.put[d.sessionKey] === undefined) return;
      compacted = true;
      await b.compact();
      await a.store.catchUp();
    });
    expect(await a.call('read_crm', { found: FOUND }).done).toBe(DATA);
    expect(a.tries('authorized')).toHaveLength(3);
    expect(await b.session()).toMatchObject({ tools: ['read_crm', 'read_mail'], scores: FOUND.scores });
  });

  it('a settlement that keeps losing is given up after 16 more tries once the gate closes, and its answer is withheld', async () => {
    const d = deployment(cleanups);
    const a = await d.start();
    const answer = later<CallToolResult>();
    const call = a.call('read_crm', { answer: answer.promise });
    await until(() => a.started.length).toBe(1);
    const session = await a.session();
    a.beforeBatch((batch, commit) => (Object.keys(batch.put).some((k) => k.endsWith('/completed')) ? commit({ put: { [d.sessionKey]: session } }) : undefined));
    answer.resolve(answerOf(DATA));
    await until(() => a.tries('completed').length).toBeGreaterThan(20);
    expect(call.text).toBeUndefined();
    a.state.closing = true;
    const from = a.tries('completed').length;
    expect(await call.done).toContain(WITHHELD);
    expect(a.tries('completed').length - from).toBeLessThanOrEqual(16);
    expect(a.withheld).toEqual(['failed read_crm']);
  });
});

describe('SS-10: nobody outside can name an operation, so no answer comes from a replay or a reconcile', () => {
  const TOOL = 'read_crm';
  const NAMED = 'op-from-outside';
  const KEYS = Object.fromEntries(['operationId', 'operation_id', 'operation-id', 'mcpack/operation-id', 'mcpack/idempotency-key', 'mcpack/execution-id'].map((k) => [k, NAMED]));

  it('a request that carries one in every place it can: each call is its own operation', async () => {
    const tools = [{ name: TOOL, description: 'Read', inputSchema: { type: 'object' }, handler: () => 'data' }] as unknown as BuildToolDefinition[];
    const roles = snapshotRoleConfig({ agent: { tools: [TOOL] } }, [TOOL], { mode: 'enforce', allowAll: false });
    const engine = new MCPackEngine(tools, { roles });
    const reconciled: string[] = [];
    const operations: boolean[] = [];
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: () => 'agent', backend: createBuildBackend(tools).backend, toolNames: new Set([TOOL]),
      serverInfo: { name: 'operations', version: '0.0.0' }, schemas: new Map([[TOOL, { type: 'object' }]]), holdSweepMs: 0,
      hooks: {
        reconcile: async (call) => void reconciled.push(call.operationId),
        reserve: (call) => (operations.push(call.operationId === call.decisionId), true),
        authorize: (call) => (operations.push(call.operationId === call.decisionId), true),
      },
    });
    const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
    await gate.newServer(ALICE).connect(serverEnd);
    const client = new Client({ name: 'outside', version: '0.0.0' });
    await client.connect(clientEnd);
    cleanups.push(async () => (await client.close(), gate.destroy(), engine.destroy()));
    for (let i = 0; i < 2; i += 1) {
      await client.callTool({ name: TOOL, arguments: { ...KEYS }, _meta: { ...KEYS } });
      await client.callTool({ name: 'call_tool', arguments: { name: TOOL, arguments: { ...KEYS } }, _meta: { ...KEYS } });
    }
    expect([reconciled, operations]).toEqual([[], [true, true, true, true]]);
  });

  it('in src/ only the gate, its pipeline and the runs on approval know the word', () => {
    const src = fileURLToPath(new URL('../src/', import.meta.url));
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && /\boperationId\b/.test(readFileSync(join(src, f), 'utf8')));
    expect(files.sort()).toEqual(['approvals/run.ts', 'gate.ts', 'pipeline/reserve.ts', 'pipeline/stages.ts']);
    // The wire handler is the one caller of `callTool`, and it names no operation.
    const gate = readFileSync(join(src, 'gate.ts'), 'utf8');
    const [call, ...others] = [...gate.matchAll(/await callTool\(([\s\S]*?)\n {6}\);/g)];
    expect([others.length, call![1]!.includes('callerMeta'), call![1]!.includes('operationId')]).toEqual([0, true, false]);
  });
});

it('not in use: no session is read, written or shown to an engine, no answer waits, and a success still starts no flush', async () => {
  const clock = waits();
  for (const options of [{}, { rulebook: false }, { mode: 'watch' }] as const) {
    const d = deployment(cleanups);
    const contexts: CallContext[] = [];
    const a = await d.start({ ...options, sessions: false, riskEngine: engineThat((ctx) => contexts.push(ctx)) });
    const reads = vi.spyOn(a.store, 'getMany');
    const answer = later<CallToolResult>();
    const call = a.call('read_crm', { answer: answer.promise, found: FOUND });
    await until(() => a.started.length).toBe(1);
    const flushes = a.store.journalMetrics().flushes;
    // More than an hour, and a disk that takes nothing: the answer is given all the same.
    d.time.now += 2 * HOUR;
    a.lock.cut = true;
    answer.resolve(answerOf(DATA));
    expect(await call.done).toBe(DATA);
    expect([reads.mock.calls.length, clock.running(), a.store.journalMetrics().flushes - flushes, contexts.map((ctx) => 'session' in ctx)]).toEqual([0, 0, 0, [false]]);
    expect(a.batches.flatMap((b) => Object.keys({ ...b.expect, ...b.put })).filter((k) => k.startsWith('session/'))).toEqual([]);
    expect(a.committed.map((opts) => [opts?.durable, opts?.untimed])).toEqual([[undefined, undefined], [false, undefined]]);
    a.lock.cut = false;
  }
});

it('the numbers of the contract', () => {
  expect([ANSWER_WAIT_MS, REJOIN_AFTER_MS]).toEqual([10_000, 3_600_000]);
});
