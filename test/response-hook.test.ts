/**
 * The runner of the response hook (21C contracts §1.3, PR 2): RH-1 and RH-3, on the runner alone. The gate's calls to
 * it come with PRs 8 and 9; until then a served gate never calls an engine's hook, which is tested here too.
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallContext, ResponseContext, ResponseOutput, RiskEngine } from '../src/contracts.js';
import type { Digest } from '../src/crypto/digest.js';
import { copyAnswer, projectAnswer } from '../src/engine/projection.js';
import { runResponseHook, uncheckedAnswer } from '../src/engine/response.js';
import type { RespondingEngine } from '../src/engine/response.js';
import { ENGINE_OUTPUT_PROBLEMS, readResponseOutput } from '../src/engine/risk-engine.js';
import { assemble } from '../src/serve.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import { buildCallerEvidence } from '../src/state/records.js';
import type { CallerEvidenceInput } from '../src/state/records.js';
import { assembleEnforcing } from './support/enforce.js';
import { connectGate, testPrincipal } from './support/gate-harness.js';

const ctx: CallContext = Object.freeze({
  decisionId: 'dec_1', principal: testPrincipal(), role: 'reader', tool: { name: 'read', sensitive: false, needsPlan: false },
  args: Object.freeze({ q: 'x' }), canonicalArgs: '{"q":"x"}', policyHash: 'sha384:p' as Digest, mode: 'enforce', now: 5,
});
const answer = (): CallToolResult => ({ content: [{ type: 'text', text: 'hello' }], structuredContent: { a: [1] } });
const allow: RiskEngine['evaluateCall'] = (c) => ({
  outcome: 'allow', decisionId: c.decisionId, policyHash: c.policyHash, engine: { name: 'detector', version: '1' }, scores: {}, rulesFired: [],
});
const engineWith = (evaluateResponse: (ctx: ResponseContext, signal: AbortSignal) => unknown): RespondingEngine => ({
  name: 'detector', version: '1', evaluateCall: allow, evaluateResponse: evaluateResponse as RespondingEngine['evaluateResponse'],
});
const rules = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `d.${i}` }));
const scores = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`s.${i}`, i]));

const ERROR = { unscreened: 'response_error', scores: {}, rules: ['response.error'] };
const TIMEOUT = { unscreened: 'response_timeout', scores: {}, rules: ['response.timeout'] };

afterEach(() => {
  vi.useRealTimers();
});

describe('RH-1: what the hook can do to an answer', () => {
  it('it answers: its scores and rule IDs, whole, and no mark', async () => {
    const check = await runResponseHook(
      engineWith(async () => ({ scores: { b: 0.5, a: 0, __proto__x: 3 }, rulesFired: [{ id: 'd.two', severity: 'low', detail: 'why' }, { id: 'd.one', severity: 'critical' }] })),
      ctx,
      copyAnswer(answer()),
    );
    // Severity has no effect: the hook's order stays.
    expect(check).toEqual({ scores: { __proto__x: 3, a: 0, b: 0.5 }, rules: ['d.two', 'd.one'] });
    expect([check, check.scores, check.rules].every(Object.isFrozen)).toBe(true);
    expect(Object.getPrototypeOf(check.scores)).toBeNull();
  });

  it('256 rules and 256 scores are well formed; 257 of either are not', async () => {
    const run = (output: ResponseOutput) => runResponseHook(engineWith(() => output), ctx, copyAnswer(answer()));
    const most = await run({ scores: scores(256), rulesFired: rules(256) });
    expect([Object.keys(most.scores).length, most.rules.length, most.unscreened]).toEqual([256, 256, undefined]);
    expect(await run({ scores: scores(257), rulesFired: [] })).toEqual(ERROR);
    expect(await run({ scores: {}, rulesFired: rules(257) })).toEqual(ERROR);
  });

  const good = { scores: { a: 1 }, rulesFired: [{ id: 'd.one' }] };
  const { decides, tooManyRules, tooManyScores, negativeScore, scoreValue, scoreKey, reservedRuleId, ruleId, notObject, unreadable, severity } = ENGINE_OUTPUT_PROBLEMS;
  it.each<[string, unknown, string]>([
    ['nothing', undefined, notObject],
    ['an outcome', { ...good, outcome: 'deny' }, decides],
    ['a hold', { ...good, hold: {} }, decides],
    ['a null hold', { ...good, hold: null }, decides],
    ['a score below 0', { ...good, scores: { a: 1, b: -0.001 } }, negativeScore],
    ['a score that is NaN', { ...good, scores: { a: NaN } }, scoreValue],
    ['an infinite score', { ...good, scores: { a: Infinity } }, scoreValue],
    ['a score name of 65 bytes', { ...good, scores: { ['a'.repeat(65)]: 1 } }, scoreKey],
    ['no scores', { rulesFired: [] }, ENGINE_OUTPUT_PROBLEMS.scores],
    ['no rulesFired', { scores: {} }, ENGINE_OUTPUT_PROBLEMS.rulesFired],
    ["one of MCPack's rule IDs", { ...good, rulesFired: [{ id: 'response.timeout' }] }, reservedRuleId],
    ["an ID under a session's prefix", { ...good, rulesFired: [{ id: 'session.x' }] }, reservedRuleId],
    ['a rule ID with a lone surrogate', { ...good, rulesFired: [{ id: 'd.\ud800' }] }, ruleId],
    ['an unknown severity', { ...good, rulesFired: [{ id: 'd.one', severity: 'huge' }] }, severity],
    ['257 rules', { ...good, rulesFired: rules(257) }, tooManyRules],
    ['257 scores', { ...good, scores: scores(257) }, tooManyScores],
    ['a getter that throws', { ...good, get scores() { throw new Error('no'); } }, unreadable],
  ])('malformed output is response_error, and the answer is unchanged: %s', async (_name, output, problem) => {
    const copy = copyAnswer(answer())!;
    expect(await runResponseHook(engineWith(() => output), ctx, copy)).toEqual(ERROR);
    expect(copy).toEqual(answer());
    expect(readResponseOutput(output)).toEqual({ ok: false, problem });
  });

  it('it throws, or rejects: response_error', async () => {
    const thrown = engineWith(() => { throw new Error('no'); });
    const rejected = engineWith(() => Promise.reject(new Error('no')));
    for (const engine of [thrown, rejected]) expect(await runResponseHook(engine, ctx, copyAnswer(answer()))).toEqual(ERROR);
  });

  it('an answer that could not be copied: response_error, and the hook is not run', async () => {
    const hook = vi.fn();
    expect(await runResponseHook(engineWith(hook), ctx, copyAnswer({ ...answer(), structuredContent: { n: 1n } }))).toEqual(ERROR);
    expect(hook).not.toHaveBeenCalled();
    expect(uncheckedAnswer('response_skipped')).toEqual({ unscreened: 'response_skipped', scores: {}, rules: ['response.skipped'] });
  });

  it("core's rule IDs survive the hook's 16: the record keeps the settlement's own first", async () => {
    const { rules: hooks } = await runResponseHook(engineWith(() => ({ scores: {}, rulesFired: rules(16) })), ctx, copyAnswer(answer()));
    const own = ['quota.completed_late', 'settlement.contradicted'];
    const record = buildCallerEvidence({ tool: 'read', role: null, rulesFired: [...own, ...hooks] } as unknown as CallerEvidenceInput);
    expect(record.rulesFired).toEqual([...own, ...hooks.slice(0, 14)]);
    expect(record.cut).toEqual(['rulesFired']);
  });

  it('it gets the frozen context with the projection, its own `this`, and never the answer', async () => {
    let seen: ResponseContext | undefined;
    let self: unknown;
    const engine: RespondingEngine = {
      name: 'detector', version: '1', evaluateCall: allow,
      evaluateResponse(given) {
        self = this;
        seen = given;
        return { scores: {}, rulesFired: [] };
      },
    };
    const session = Object.freeze({ startedAt: 1, scores: {}, scoresFull: false, tools: ['read'], toolsFull: false, dataClasses: [], dataClassesFull: false, unscreened: [] });
    const copy = copyAnswer(answer())!;
    await runResponseHook(engine, { ...ctx, session }, copy);
    expect(self).toBe(engine);
    expect(seen).toEqual({ ...ctx, session, response: projectAnswer(copy) });
    expect(Object.isFrozen(seen) && Object.isFrozen(seen!.response)).toBe(true);
    expect(seen!.response.structured).not.toBe(copy.structuredContent);
  });
});

describe('RH-1: the time limit of 1,000 ms', () => {
  const good = () => ({ scores: { a: 1 }, rulesFired: [] });
  /** A hook that ends after `ms` (never, for Infinity), under fake timers (performance.now included), and when its check ended. */
  const after = async (ms: number, finish: () => unknown) => {
    vi.useFakeTimers();
    const started = performance.now();
    let signal: AbortSignal | undefined;
    const hook = (_ctx: ResponseContext, given: AbortSignal) => {
      signal = given;
      return new Promise((resolve) => (ms === Infinity ? undefined : setTimeout(resolve, ms))).then(finish);
    };
    const running = runResponseHook(engineWith(hook), ctx, copyAnswer(answer())).then((check) => ({ check, at: performance.now() - started, timers: vi.getTimerCount() }));
    await vi.advanceTimersByTimeAsync(999);
    const before = signal!.aborted;
    await vi.advanceTimersByTimeAsync(2_000);
    return { ...(await running), aborted: [before, signal!.aborted] };
  };

  it('an answer at 999 ms counts: the signal is not aborted, and no timer is left', async () => {
    expect(await after(999, good)).toEqual({ check: { scores: { a: 1 }, rules: [] }, at: 999, timers: 0, aborted: [false, false] });
  });

  it('at 1,000 ms the check ends and the signal aborts, not before; a later answer or failure is ignored', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      expect(await after(Infinity, good)).toEqual({ check: TIMEOUT, at: 1_000, timers: 0, aborted: [false, true] });
      for (const finish of [good, () => { throw new Error('late'); }]) {
        expect(await after(1_500, finish)).toMatchObject({ check: TIMEOUT, at: 1_000, aborted: [false, true] });
      }
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('reading the output counts: a getter that ends at 999 ms is in time, one that ends at 1,000 is not', async () => {
    for (const [ms, expected] of [[999, { scores: { a: 1 }, rules: [] }], [1_000, TIMEOUT]] as const) {
      vi.useFakeTimers();
      const slow = { rulesFired: [], get scores() { vi.advanceTimersByTime(ms); return { a: 1 }; } };
      expect(await runResponseHook(engineWith(() => slow), ctx, copyAnswer(answer()))).toEqual(expected);
      vi.useRealTimers();
    }
  });
});

describe('RH-3', () => {
  it.each<[string, () => unknown]>([
    ['answers', () => ({ scores: { a: 1 }, rulesFired: [] })],
    ['throws', () => { throw new Error('no'); }],
  ])('a synchronous hook that takes three seconds, then %s, delays its caller by three and is a timeout', async (_name, finish) => {
    let signal: AbortSignal | undefined;
    const started = performance.now();
    const check = await runResponseHook(
      engineWith((_ctx, given) => {
        signal = given;
        while (performance.now() - started < 3_000);
        return finish();
      }),
      ctx,
      copyAnswer(answer()),
    );
    expect(check).toEqual(TIMEOUT);
    expect(performance.now() - started).toBeGreaterThanOrEqual(3_000);
    expect(signal!.aborted).toBe(true);
  }, 30_000);

  const input = () => ({
    backend: { call: async () => answer() }, toolDefinitions: [{ name: 'read', inputSchema: { type: 'object' as const, properties: {} } }],
    serverInfo: { name: 'rh3', version: '1' }, store: createTestMemoryStateStore(),
  });

  it('an engine given with the hook keeps it after startup, read once; one without it gains nothing', () => {
    let reads = 0;
    class Detector {
      readonly name = 'detector';
      readonly version = '1';
      readonly evaluateCall = allow;
      readonly #score = 7;
      get evaluateResponse() {
        reads += 1;
        return function (this: Detector) {
          return { scores: { own: this.#score }, rulesFired: [] };
        };
      }
    }
    const kept = assembleEnforcing({ allowAll: true, riskEngine: new Detector() }, input());
    const plain = assembleEnforcing({ allowAll: true, riskEngine: { name: 'plain', version: '1', evaluateCall: allow } }, input());
    try {
      expect(Object.isFrozen(kept.riskEngine)).toBe(true);
      expect(kept.riskEngine!.evaluateResponse!({} as ResponseContext, new AbortController().signal)).toEqual({ scores: { own: 7 }, rulesFired: [] });
      expect(reads).toBe(1);
      expect('evaluateResponse' in plain.riskEngine!).toBe(false);
    } finally {
      void kept.handle.destroy();
      void plain.handle.destroy();
    }
  });

  it.each([[null], [1], ['x'], [{}]])('anything but a function is refused at startup: %j', (evaluateResponse) => {
    const riskEngine = { name: 'x', version: '1', evaluateCall: allow, evaluateResponse } as unknown as RiskEngine;
    expect(() => assembleEnforcing({ allowAll: true, riskEngine }, input())).toThrow(
      'MCPack: config.riskEngine must be an object with string name and version and an evaluateCall function and, when given, an evaluateResponse function.',
    );
  });

  it.each([
    ['enforce', assembleEnforcing],
    ['watch', assemble],
  ] as const)('until the hook is switched on, a served gate never calls it: %s mode', async (_mode, start) => {
    const calls = { call: 0, response: 0 };
    const riskEngine: RiskEngine = {
      name: 'detector', version: '1',
      evaluateCall: (c) => ((calls.call += 1), allow(c, new AbortController().signal)),
      evaluateResponse: () => ((calls.response += 1), { scores: { a: 9 }, rulesFired: [{ id: 'd.one' }] }),
    };
    const store = createTestMemoryStateStore();
    const assembled = start({ allowAll: true, riskEngine }, { ...input(), store });
    const client = await connectGate(assembled.gate, testPrincipal());
    try {
      expect(await client.callTool('read')).toMatchObject(answer());
      expect(calls).toEqual({ call: 1, response: 0 });
      const written: string[] = [];
      for await (const [, entry] of store.scan('evidence/')) written.push(JSON.stringify(entry.value));
      expect(written).toHaveLength(2);
      expect(written.join('')).not.toMatch(/d\.one|response\./);
    } finally {
      await client.close();
      await assembled.handle.destroy();
    }
  });
});
