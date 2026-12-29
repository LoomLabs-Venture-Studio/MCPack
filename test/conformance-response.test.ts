/** Suite 2's response checks (21C contracts §7.3): each has an engine it alone catches. */
import { describe, expect, it } from 'vitest';
import { checkRiskEngine, responseContext, sampleEvidenceRecords } from '../src/conformance/index.js';
import type { ConformanceReport } from '../src/conformance/index.js';
import type { RiskEngine } from '../src/contracts.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';

const RD_RF = ['RD1', 'RD2', 'RF1', 'RF2', 'RF3', 'RF4'];
type Hook = NonNullable<RiskEngine['evaluateResponse']>;

const allow: RiskEngine['evaluateCall'] = (ctx) => ({ decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 't', version: '1' }, outcome: 'allow', scores: {}, rulesFired: [] });
const answer = () => ({ scores: { injection: 0 }, rulesFired: [] });
const engine = (evaluateResponse: Hook): RiskEngine => ({
  name: 't',
  version: '1',
  evaluateCall: allow,
  evaluateResponse,
});
/** A few contexts, so a broken hook costs little. */
const responses = [responseContext(), responseContext({ response: { isError: false, parts: [{ type: 'text', bytes: 5, text: 'hello' }], partCount: 1, truncated: false } })];
const failing = (report: ConformanceReport) => report.results.filter((r) => r.status === 'fail' && RD_RF.includes(r.id)).map((r) => r.id);
const run = (hook: Hook, given: typeof responses | undefined = responses) => checkRiskEngine(engine(hook), { ...(given && { responses: given }) });

describe('suite 2: response checks', () => {
  it('a right hook passes all six on the generated answers', async () => {
    const report = await run(answer, undefined);
    expect(report.results.filter((r) => RD_RF.includes(r.id)).map((r) => r.status)).toEqual(RD_RF.map(() => 'pass'));
    expect(report.ok).toBe(true);
  });

  it('a hook that reads words of the answer into fixed names passes', async () => {
    const report = await run((ctx) => ({ scores: { secret: ctx.response.parts.some((p) => p.text?.includes('password')) ? 1 : 0 }, rulesFired: [] }), undefined);
    expect(failing(report)).toEqual([]);
  });

  it('without the hook the six are skipped and the report stays ok', async () => {
    const report = await checkRiskEngine({ name: 'old', version: '1', evaluateCall: allow });
    for (const id of RD_RF) expect(report.results.find((r) => r.id === id)).toMatchObject({ status: 'skip', message: 'not run: the engine has no evaluateResponse' });
    expect(report).toMatchObject({ ok: true, notChecked: [] });
  });

  it('RD1: another answer on repeating', async () => {
    let n = 0;
    // Once per context object, the second time it is seen: a clone or another decisionId is a new object.
    const seen = new WeakMap<object, number>();
    const report = await run((ctx) => {
      n = (seen.get(ctx) ?? 0) + 1;
      seen.set(ctx, n);
      return { scores: { s: n === 2 ? 1 : 0 }, rulesFired: [] };
    });
    expect(failing(report)).toEqual(['RD1']);
  });

  it('RD2: an answer that follows the decisionId', async () => {
    const report = await run((ctx) => ({ scores: { s: ctx.decisionId === responses[0]!.decisionId ? 0 : 1 }, rulesFired: [] }));
    expect(failing(report)).toEqual(['RD2']);
  });

  it('RF1: output that isn\'t well-formed', async () => {
    const report = await run(() => ({ scores: { s: -1 }, rulesFired: [] }));
    expect(failing(report)).toEqual(['RF1']);
  });

  it('RF2: a hook that holds the thread past its limit, and one that never answers, end with a report', async () => {
    let calls = 0;
    const block = await run(() => {
      calls += 1;
      const until = performance.now() + 1_100;
      while (performance.now() < until);
      return answer();
    });
    expect(failing(block)).toEqual(['RF2']);
    // One late answer ends the response checks: a slow hook costs one call, not thousands.
    expect(calls).toBe(1);
    const hang = await run(() => new Promise<never>(() => {}));
    expect(failing(hang)).toEqual(['RF2']);
  }, 30_000);

  it('RF3: a hook that ignores the signal is advisory only', async () => {
    const report = await run(() => new Promise((resolve) => setTimeout(() => resolve(answer()), 400)), [responseContext()]);
    expect(failing(report)).toEqual(['RF3']);
    expect(report.ok).toBe(true);
  }, 30_000);

  it.each<[string, Hook]>([
    ['a rule ID taken from a text', (ctx) => ({ scores: {}, rulesFired: (ctx.response.parts[0]!.text?.split(' ') ?? []).slice(0, 1).map((id) => ({ id })) })],
    ['a score name taken from structured keys', (ctx) => ({ scores: Object.fromEntries(Object.keys((ctx.response.structured as object) ?? {}).map((k) => [k, 0])), rulesFired: [] })],
    ['a score name taken from a part type', (ctx) => ({ scores: Object.fromEntries(ctx.response.parts.map((p) => [p.type.toUpperCase(), 0])), rulesFired: [] })],
  ])('RF4: %s', async (_, hook) => {
    const report = await run(hook);
    expect(failing(report)).toEqual(['RF4']);
    expect(report.results.find((r) => r.id === 'RF4')!.message).not.toMatch(/zq[0-9a-f]{16}/);
  });

  // RF4 is the only check that sends marked answers, and it runs after RF2 has passed.
  const marked = (ctx: { response: unknown }): boolean => /zq[0-9a-f]{16}/.test(JSON.stringify(ctx.response));
  const hangsOnce = (): Hook => {
    let first = true;
    return (ctx) => {
      if (marked(ctx) && first) {
        first = false;
        return new Promise<never>(() => {});
      }
      const name = marked(ctx) ? (ctx.response.parts[0]?.text ?? 'x') : undefined;
      return { scores: name === undefined ? {} : { [name]: 1 }, rulesFired: [] };
    };
  };
  const slowOnMarked: Hook = async (ctx) => {
    if (!marked(ctx)) return answer();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    return answer();
  };
  const blocksOnMarked: Hook = (ctx) => {
    if (marked(ctx)) {
      const until = performance.now() + 1_100;
      while (performance.now() < until);
    }
    return answer();
  };

  it.each<[string, Hook]>([
    ['never settles on one marked answer, then puts its text in a name', hangsOnce()],
    ['is slow only on marked answers', slowOnMarked],
    ['holds the thread only on marked answers', blocksOnMarked],
  ])('RF4: fails a hook that %s', async (_, hook) => {
    const report = await run(hook);
    expect(report.results.find((r) => r.id === 'RF2')!.status).toBe('pass');
    expect(report.ok).toBe(false);
    expect(failing(report)).toEqual(['RF4']);
    expect(report.results.find((r) => r.id === 'RF4')!.message).toBe("response context 0's call with marker words in the answer didn't settle within 1,000 ms");
  }, 30_000);

  it('a hook that isn\'t a function fails RF1; one that throws ends with a report', async () => {
    expect(failing(await run(7 as unknown as Hook))).toContain('RF1');
    expect(failing(await run(() => { throw new Error('boom'); }))).toEqual(['RF1', 'RF4']);
  });

  it('refuses a responses option without parts', async () => {
    await expect(checkRiskEngine(engine(answer), { responses: [{ response: {} } as never] })).rejects.toThrow('parts array');
  });
});

describe('sampleEvidenceRecords: probePhase', () => {
  it('every tenth record is of the unknown phase, and both chains verify', async () => {
    const { records, setting } = sampleEvidenceRecords(25, { probePhase: true, probeField: true });
    expect(records.filter((r) => r.phase === 'conformance_probe').map((r) => r.evidenceSeq)).toEqual([10, 20]);
    expect((await verifyEvidenceChain(records, { setting } as never)).ok).toBe(true);
  });
});
