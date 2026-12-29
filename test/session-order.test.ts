/**
 * The order for direct calls (21C contracts §2.4): nobody gets an answer before what MCPack must remember about it is on
 * disk, and no tool runs before its session has it. SS-4 and SS-5 for direct calls, the hour (part of SS-3), and SS-11.
 * The harness (`support/session-copies.ts`) keeps the flushed journal at each start and each answer, and opens it again
 * as after a crash: the file is the judge. SS-10 is in `session-order-gate.test.ts`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { CallContext, RiskEngine, SessionView } from '../src/contracts.js';
import { ANSWER_WAIT_MS, REJOIN_AFTER_MS } from '../src/pipeline/reserve.js';
import { MARK_MS } from '../src/session/record.js';
import { ALICE, BOB, T0 } from './support/journal-gate.js';
import { answerOf, answerWaits, deployment, POINTS, WITHHELD } from './support/session-copies.js';
import type { CallOptions, Found } from './support/session-copies.js';

const TIMEOUT = 60_000;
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
const waits = () => {
  const watched = answerWaits();
  cleanups.push(watched.restore);
  return watched;
};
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
          await expect.poll(() => a.started.length + (b === a ? 0 : b.started.length), { timeout: 20_000 }).toBe(2);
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
        }, TIMEOUT);
      }
    }
  }
});
