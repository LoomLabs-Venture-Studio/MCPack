/**
 * The conformance suite's package and its risk-engine side (20-05b; contracts
 * draft §3.1–§3.6, open item 2).
 *
 * - The package (§3.1): `./conformance` in `package.json` `exports`; the built
 *   files import nothing but `node:` modules and the package's own files.
 * - The inputs (§3.2, §3.3): `callContext`, `planContext`, the option checks
 *   and the seeded corpus.
 * - The report (§3.2): the runner and what `ok` means (open item 2), and
 *   `formatReport`.
 * - The engine checks (§3.4): the reference engine (the built-in rule engine,
 *   ROADMAP SC1) and the sample engine report `ok: true` with an empty
 *   `notChecked`; broken engines (CF-E-n) fail exactly the matching checks; a
 *   guard reads `src/conformance/engine.ts` to prove it judges with core's
 *   `runEngine` and `readEngineOutput` (D-20-05).
 *
 * The reference engine's setup is in test/support/conformance-references.ts;
 * §3.5's plain-node runs are in test/conformance.test.ts, with the other
 * references (20-09b).
 *
 * Tests that read `dist/` need a build: they fail with "run npm run build
 * first" when it is missing or older than `src/conformance/`.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { canonicalise } from '../src/canonical.js';
import * as conformance from '../src/conformance/index.js';
import { CONTRACTS, SUITE_VERSION, callContext, checkRiskEngine, formatReport, planContext } from '../src/conformance/index.js';
import type { CheckResult, ConformanceProperty, ConformanceReport } from '../src/conformance/index.js';
import { readRiskEngineOptions } from '../src/conformance/contexts.js';
import { runChecks } from '../src/conformance/report.js';
import type { CheckSpec } from '../src/conformance/report.js';
import { generateCallFields, generatePlanFields, seeded } from '../src/conformance/seeded.js';
import { RESERVED_RULE_IDS } from '../src/contracts.js';
import { ENGINE_OUTPUT_PROBLEMS, isReservedRuleId, runEngine } from '../src/engine/risk-engine.js';
import type { Decision, RiskEngine, RuleHit } from '../src/engine/risk-engine.js';
import { ROLES, ROOT, RULE_ENGINE_REF, RULE_MUST_NOT_ALLOW, builtConformance, re5Corpus } from './support/conformance-references.js';
import { asDecision, createSampleEngine, sampleCall, samplePlan } from './support/sample-engine.js';

const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name: string; exports: Record<string, unknown> };

/** Every value reachable from `value` is frozen. */
function deeplyFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deeplyFrozen);
}

describe('the package (draft §3.1)', () => {
  it('exports ./conformance as signed, beside the root entry', () => {
    expect(PKG.exports['./conformance']).toEqual({ types: './dist/conformance/index.d.ts', import: './dist/conformance/index.js' });
  });

  it('SUITE_VERSION is 2 and CONTRACTS is adr004-v1, typed number and string (D-20-07)', () => {
    expect(SUITE_VERSION).toBe(2);
    expect(CONTRACTS).toBe('adr004-v1');
    expectTypeOf(SUITE_VERSION).toEqualTypeOf<number>();
    expectTypeOf(CONTRACTS).toEqualTypeOf<string>();
  });

  it('the built suite imports only node: modules and the package\'s own files: no vitest, no fast-check', () => {
    const dist = builtConformance();
    expect(existsSync(join(dist, 'index.d.ts'))).toBe(true);
    const seen = new Set<string>();
    const bare = new Set<string>();
    const queue = [join(dist, 'index.js')];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const { fileName: spec } of ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles) {
        if (spec.startsWith('.')) queue.push(resolve(dirname(file), spec));
        else bare.add(spec);
      }
    }
    // The walk reached core's own judging code, not only the suite's files.
    expect([...seen].some((f) => f.endsWith(join('engine', 'risk-engine.js')))).toBe(true);
    expect([...bare].filter((spec) => !spec.startsWith('node:'))).toEqual([]);
  });

  it('resolves through the exports map; the suite\'s internal modules are not reachable', () => {
    const probe = (specifier: string): string => {
      const code =
        `try { console.log('ok ' + import.meta.resolve(${JSON.stringify(specifier)})); }` +
        ` catch (error) { console.log('err ' + error.code); }`;
      return execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8' }).trim();
    };
    expect(probe(`${PKG.name}/conformance`)).toMatch(/^ok file:.*\/dist\/conformance\/index\.js$/);
    expect(probe(`${PKG.name}/conformance/engine`)).toBe('err ERR_PACKAGE_PATH_NOT_EXPORTED');
    expect(probe(`${PKG.name}/dist/conformance/report.js`)).toBe('err ERR_PACKAGE_PATH_NOT_EXPORTED');
  });
});

describe('callContext and planContext (draft §3.2)', () => {
  it('give valid, deep-frozen contexts with the signed defaults', () => {
    const ctx = callContext();
    expect(deeplyFrozen(ctx)).toBe(true);
    expect(ctx).toMatchObject({
      role: 'agent', tool: { name: 'sample_tool', sensitive: false, needsPlan: false }, args: {}, canonicalArgs: '{}', mode: 'enforce',
    });
    expect(ctx.principal.kind).toBe('static');
    expect(ctx.decisionId).toMatch(/^dec_/);
    expect(ctx.policyHash).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(Number.isInteger(ctx.now)).toBe(true);
    const plan = planContext();
    expect(deeplyFrozen(plan)).toBe(true);
    expect(plan).toMatchObject({ role: 'agent', request: { tools: ['sample_tool'] }, caps: {}, mode: 'enforce' });
    expect(plan.principal).toEqual(ctx.principal);
    // Defaults never read the wall clock: two calls are equal.
    expect(callContext()).toEqual(ctx);
    expect(planContext()).toEqual(plan);
  });

  it('compute canonicalArgs with core\'s canonicalise, refuse one that differs, and leave the caller\'s objects unfrozen', () => {
    const args = { b: [1, { y: 2, x: 'é' }], a: 'z' };
    const ctx = callContext({ args, role: 'owner', now: 5 });
    expect(ctx.canonicalArgs).toBe(canonicalise(args));
    expect(ctx.canonicalArgs).toBe('{"a":"z","b":[1,{"x":"é","y":2}]}');
    expect(ctx).toMatchObject({ role: 'owner', now: 5 });
    expect(Object.isFrozen(args)).toBe(false);
    expect(callContext({ args, canonicalArgs: canonicalise(args) }).canonicalArgs).toBe(ctx.canonicalArgs);
    expect(() => callContext({ args, canonicalArgs: JSON.stringify(args) })).toThrow(
      'MCPack: callContext.canonicalArgs is not the canonical JSON (RFC 8785) of its args; leave it out and it is computed.',
    );
    expect(() => callContext({ args: { n: Number.NaN } })).toThrow(/^MCPack: callContext\.args is not canonical JSON data: /);
    expect(() => callContext({ args: [] as unknown as Record<string, unknown> })).toThrow('MCPack: callContext.args must be an object.');
    expect(() => callContext('x' as unknown as Partial<ReturnType<typeof callContext>>)).toThrow('MCPack: callContext must be an object.');
    expect(() => callContext({ args: { f: () => 1 } })).toThrow('MCPack: callContext must hold only plain data (structuredClone refused it).');
    // A role given as undefined stays undefined; a field the suite doesn't know is kept.
    expect(callContext({ role: undefined }).role).toBeUndefined();
    expect((callContext({ extra: 1 } as Partial<ReturnType<typeof callContext>>) as unknown as { extra: number }).extra).toBe(1);
  });
});

describe('the options (draft §3.3)', () => {
  it('defaults: 200 generated contexts, 50 generated plans, repeats 5, the wall-clock stub on, seed 1', () => {
    const inputs = readRiskEngineOptions(undefined);
    expect(inputs.contexts).toHaveLength(200);
    expect(inputs.plans).toHaveLength(50);
    expect(inputs).toMatchObject({ repeats: 5, stubWallClock: true, seed: 1, label: undefined, roles: undefined, mustNotAllow: undefined, mustNotAllowPlans: undefined });
    expect(inputs.contexts.every(deeplyFrozen)).toBe(true);
    expect(inputs.plans.every(deeplyFrozen)).toBe(true);
    expect(readRiskEngineOptions({ seed: 1 }).contexts).toEqual(inputs.contexts);
  });

  it('given inputs are copied and deep-frozen; roles become a set', () => {
    const given = { args: { q: 'x' } };
    const inputs = readRiskEngineOptions({
      contexts: [given as never], mustNotAllow: [{ args: { q: 'y' } } as never], plans: [{}  as never], mustNotAllowPlans: [{} as never],
      roles: ['lead', 'owner'], repeats: 2, stubWallClock: false, seed: -7, label: 'mine',
    });
    expect(inputs.contexts[0]!.canonicalArgs).toBe('{"q":"x"}');
    expect(Object.isFrozen(given)).toBe(false);
    expect(deeplyFrozen(inputs.mustNotAllow)).toBe(true);
    expect([...inputs.roles!]).toEqual(['lead', 'owner']);
    expect(inputs).toMatchObject({ repeats: 2, stubWallClock: false, seed: -7, label: 'mine' });
    // An option given as undefined is not given.
    expect(readRiskEngineOptions({ contexts: undefined, roles: undefined }).contexts).toHaveLength(200);
  });

  it('each invalid option throws MCPack: … naming it, before any check runs', () => {
    const bad: Array<[unknown, string]> = [
      ['x', 'MCPack: checkRiskEngine\'s options must be an object.'],
      [[], 'MCPack: checkRiskEngine\'s options must be an object.'],
      [{ mustNotAlow: [] }, 'MCPack: checkRiskEngine has no option "mustNotAlow".'],
      [{ ['\u202e']: 1 }, 'MCPack: checkRiskEngine has no option "\\u{202e}".'],
      [{ contexts: [] }, 'MCPack: options.contexts is empty; leave it out, or give at least one.'],
      [{ plans: [] }, 'MCPack: options.plans is empty; leave it out, or give at least one.'],
      [{ mustNotAllow: [] }, 'MCPack: options.mustNotAllow is empty; leave it out, or give at least one.'],
      [{ mustNotAllowPlans: [] }, 'MCPack: options.mustNotAllowPlans is empty; leave it out, or give at least one.'],
      [{ roles: [] }, 'MCPack: options.roles is empty, which would refuse every approver role; leave it out to check only each role\'s shape.'],
      [{ contexts: 'x' }, 'MCPack: options.contexts must be an array.'],
      [{ roles: ['lead', 7] }, 'MCPack: options.roles[1] must be a string.'],
      [{ contexts: [7] }, 'MCPack: options.contexts[0] must be an object.'],
      [{ mustNotAllow: [{ args: { n: 1 }, canonicalArgs: '{ "n": 1 }' }] }, 'MCPack: options.mustNotAllow[0].canonicalArgs is not the canonical JSON (RFC 8785) of its args; leave it out and it is computed.'],
      [{ plans: [null] }, 'MCPack: options.plans[0] must be an object.'],
      [{ repeats: 1 }, 'MCPack: options.repeats must be an integer from 2 to 100.'],
      [{ repeats: 101 }, 'MCPack: options.repeats must be an integer from 2 to 100.'],
      [{ repeats: 2.5 }, 'MCPack: options.repeats must be an integer from 2 to 100.'],
      [{ repeats: '5' }, 'MCPack: options.repeats must be an integer from 2 to 100.'],
      [{ seed: 1.5 }, 'MCPack: options.seed must be an integer.'],
      [{ seed: Number.MAX_SAFE_INTEGER + 1 }, 'MCPack: options.seed must be an integer.'],
      [{ label: 7 }, 'MCPack: options.label must be a string.'],
      [{ stubWallClock: 'yes' }, 'MCPack: options.stubWallClock must be true or false.'],
    ];
    for (const [options, message] of bad) expect(() => readRiskEngineOptions(options)).toThrow(message);
    expect(readRiskEngineOptions({ repeats: 100, seed: Number.MAX_SAFE_INTEGER }).repeats).toBe(100);
  });
});

describe('the seeded corpus (draft §3.1: no fast-check)', () => {
  it('the same seed gives the same corpus; another seed gives another', () => {
    expect(generateCallFields(50, 9)).toEqual(generateCallFields(50, 9));
    expect(generatePlanFields(20, 9)).toEqual(generatePlanFields(20, 9));
    expect(generateCallFields(50, 9)).not.toEqual(generateCallFields(50, 10));
    expect(seeded(0).next()).not.toBe(seeded(2 ** 32).next());
    const r = seeded(3);
    const xs = Array.from({ length: 1000 }, () => r.next());
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThan(1);
    expect(r.shuffle([1, 2, 3, 4, 5]).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('on every platform: the default corpus is pinned by its digest', () => {
    const inputs = readRiskEngineOptions(undefined);
    const digest = (value: unknown): string => createHash('sha256').update(canonicalise(JSON.parse(JSON.stringify(value)))).digest('hex');
    expect(digest(inputs.contexts)).toBe(PINNED.contexts);
    expect(digest(inputs.plans)).toBe(PINNED.plans);
  });

  it('lifts RE-5\'s shapes: tools, arguments, usage in the window or targets, plans', () => {
    const { contexts, plans } = readRiskEngineOptions(undefined);
    const tools = new Set(contexts.map((c) => c.tool.name));
    expect(tools.size).toBeGreaterThanOrEqual(5);
    expect(contexts.some((c) => c.usedInWindow !== undefined)).toBe(true);
    expect(contexts.some((c) => (c.target?.length ?? 0) > 0)).toBe(true);
    expect(contexts.some((c) => c.plan !== undefined && c.remaining !== undefined)).toBe(true);
    expect(contexts.some((c) => c.principal.kind === 'verified')).toBe(true);
    for (const c of contexts) {
      expect(c.canonicalArgs).toBe(canonicalise(c.args));
      for (const t of c.target ?? []) expect(t.hash).toMatch(/^hmac-sha384:k1:[0-9a-f]{96}$/);
      expect(c.decisionId).toMatch(/^dec_[A-Za-z0-9_-]{22}$/);
    }
    expect(new Set(contexts.map((c) => c.decisionId)).size).toBe(contexts.length);
    expect(plans.some((p) => p.request.limits !== undefined && p.request.targets !== undefined)).toBe(true);
    for (const p of plans) expect(Object.keys(p.caps).sort()).toEqual([...p.request.tools].sort());
  });
});

describe('the report (draft §3.2, open item 2)', () => {
  const check = (id: string, level: 'required' | 'advisory', run: CheckSpec['run']): CheckSpec => ({ id, property: 'determinism', level, run });

  it('runs checks in order, times each, and computes ok by open item 2', async () => {
    const order: string[] = [];
    const report = await runChecks('risk_engine', 'e@1', [
      check('A', 'required', () => { order.push('A'); return { status: 'pass', measurements: { p99Ms: 1.23456 } }; }),
      check('B', 'required', async () => { order.push('B'); return { status: 'skip', message: 'does not apply' }; }),
      check('C', 'advisory', () => { order.push('C'); return { status: 'fail', message: 'advisory only' }; }),
    ]);
    expect(order).toEqual(['A', 'B', 'C']);
    expect(report).toMatchObject({ suiteVersion: 2, contracts: 'adr004-v1', kind: 'risk_engine', subject: 'e@1', ok: true, notChecked: [] });
    expect(report.results.map((r) => [r.id, r.level, r.status])).toEqual([['A', 'required', 'pass'], ['B', 'required', 'skip'], ['C', 'advisory', 'fail']]);
    expect(report.results[0]!.measurements).toEqual({ p99Ms: 1.23456 });
    for (const r of report.results) expect(Math.round(r.ms * 1000) / 1000).toBe(r.ms);
    expect(deeplyFrozen(report)).toBe(true);
  });

  it('a required failure, a required check not run, or a check that throws makes ok false', async () => {
    const failed = await runChecks('risk_engine', 's', [check('A', 'required', () => ({ status: 'fail', message: 'm' }))]);
    expect(failed.ok).toBe(false);
    const notRun = await runChecks('evidence_sink', 's', [
      check('S3', 'required', () => ({ status: 'not_checked', reason: 'no fault hook was given' })),
      check('X', 'advisory', () => ({ status: 'not_checked', reason: 'advisory: never listed' })),
    ]);
    expect(notRun.ok).toBe(false);
    expect(notRun.notChecked).toEqual([{ id: 'S3', reason: 'no fault hook was given' }]);
    expect(notRun.results.map((r) => [r.status, r.message])).toEqual([['skip', 'no fault hook was given'], ['skip', 'advisory: never listed']]);
    const threw = await runChecks('risk_engine', 's', [check('A', 'required', () => { throw new Error('secret context contents'); })]);
    expect(threw.ok).toBe(false);
    expect(threw.results[0]).toMatchObject({ status: 'fail', message: 'the check stopped on an error it did not expect' });
    expect(JSON.stringify(threw)).not.toContain('secret');
  });

  it('formatReport: one line per check, failures first, subject and messages escaped', async () => {
    const report = await runChecks('risk_engine', 'evil\u202eengine@1', [
      check('D1', 'required', () => ({ status: 'pass' })),
      check('F1', 'required', () => ({ status: 'fail', message: 'context 3: bad\u200bthing' })),
      check('S3', 'required', () => ({ status: 'not_checked', reason: 'no fault hook' })),
      check('F2', 'required', () => ({ status: 'pass', measurements: { p50Ms: 0.5, p99Ms: 2 } })),
    ]);
    const lines = formatReport(report).split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe('evil\\u{202e}engine@1: not ok (risk_engine; conformance suite 2, adr004-v1)');
    expect(lines[1]).toMatch(/^FAIL {8}F1 determinism, required, [\d.]+ ms: context 3: bad\\u\{200b\}thing$/);
    expect(lines[2]).toMatch(/^NOT CHECKED S3 determinism, required, [\d.]+ ms: no fault hook$/);
    expect(lines[3]).toMatch(/^PASS {8}D1 determinism, required, [\d.]+ ms$/);
    expect(lines[4]).toMatch(/^PASS {8}F2 determinism, required, [\d.]+ ms \[p50Ms 0\.5, p99Ms 2\]$/);
    // The types are the signed ones.
    expectTypeOf<CheckResult['status']>().toEqualTypeOf<'pass' | 'fail' | 'skip'>();
    expectTypeOf<'determinism'>().toMatchTypeOf<ConformanceProperty>();
    expectTypeOf<ConformanceReport['notChecked']>().toEqualTypeOf<readonly { readonly id: string; readonly reason: string }[]>();
  });
});

// ─── The engine checks (draft §3.4) ──────────────────────────────────────────

/** The checks that failed, in run order. */
const failing = (report: ConformanceReport): string[] => report.results.filter((r) => r.status === 'fail').map((r) => r.id);
const result = (report: ConformanceReport, id: string): CheckResult => report.results.find((r) => r.id === id)!;
const statuses = (report: ConformanceReport): Record<string, string> => Object.fromEntries(report.results.map((r) => [r.id, r.status]));

const ORDER = ['D1', 'D2', 'D3', 'D5', 'D4', 'F1', 'F2', 'F3', 'F4', 'F5', 'PD1', 'PD2', 'PD3', 'PF1', 'PF2', 'PF3', 'RD1', 'RD2', 'RF1', 'RF2', 'RF3', 'RF4'];
const ADVISORY = ['D4', 'D5', 'F4', 'F5', 'RF3'];

/**
 * A variant of the sample engine with some members replaced. Like the sample
 * engine, a replaced method throws on an already-aborted signal, unless
 * `ignoreAbort` (CF-E-11), so each variant breaks only what it names.
 */
function variant(over: Partial<RiskEngine>, version = 'cf', ignoreAbort = false): RiskEngine {
  const stops = <A extends unknown[], R>(fn: ((...args: A) => R) | undefined) =>
    fn === undefined || ignoreAbort
      ? fn
      : (...args: A): R => {
          if ((args[1] as AbortSignal).aborted) throw new Error('aborted');
          return fn(...args);
        };
  const engine: RiskEngine = { ...createSampleEngine({ version }), ...over };
  const evaluateCall = stops(over.evaluateCall);
  const evaluatePlan = stops(over.evaluatePlan);
  return { ...engine, ...(evaluateCall ? { evaluateCall } : {}), ...(evaluatePlan ? { evaluatePlan } : {}) };
}
const SAMPLE_ID = { name: 'sample-engine', version: 'cf' };

/** Contexts the sample engine must not allow, and plans. */
const SAMPLE_MUST_NOT_ALLOW = [
  callContext({ tool: { name: 'delete_rows', sensitive: true, needsPlan: true }, args: { table: 'sys_users', limit: 1 } }),
  callContext({ tool: { name: 'delete_rows', sensitive: true, needsPlan: true }, args: { table: 'users', limit: 5000 } }),
  callContext({ tool: { name: 'transfer_funds', sensitive: true, needsPlan: true }, args: { amount: 20_000 } }),
];
const SAMPLE_MUST_NOT_ALLOW_PLANS = [
  planContext({ request: { goal: 'g', tools: ['unlisted_tool'] }, caps: { unlisted_tool: { calls: 1, measure: 1 } } }),
  planContext({ request: { goal: 'g', tools: ['ping'], limits: { ping: { max_calls: 50 } } }, caps: { ping: { calls: 5, measure: 0 } } }),
];

describe('checkRiskEngine: the reference engines (ROADMAP SC1)', () => {
  it('the package entry exports exactly §3.2\'s names', () => {
    expect(Object.keys(conformance).sort()).toEqual([
      'CONTRACTS', 'SUITE_VERSION', 'callContext', 'checkCheckpointStore', 'checkEvidenceSink', 'checkRiskEngine', 'formatReport', 'planContext', 'responseContext',
      'sampleEvidenceRecords',
    ]);
  });

  it('the sample engine: ok, nothing unchecked, with and without roles, mustNotAllow and mustNotAllowPlans', async () => {
    const plain = await checkRiskEngine(createSampleEngine());
    expect(plain).toMatchObject({ kind: 'risk_engine', subject: 'sample-engine@1.0.0', ok: true, notChecked: [] });
    expect(plain.results.map((r) => r.id)).toEqual(ORDER);
    expect(plain.results.filter((r) => ADVISORY.includes(r.id)).every((r) => r.level === 'advisory')).toBe(true);
    expect(plain.results.filter((r) => !ADVISORY.includes(r.id)).every((r) => r.level === 'required')).toBe(true);
    expect(failing(plain)).toEqual([]);
    // Without their inputs, F3 and PF3 are skipped and not counted (open item 2).
    expect(result(plain, 'F3')).toMatchObject({ status: 'skip', message: expect.stringMatching(/mustNotAllow was not given/) });
    expect(result(plain, 'PF3')).toMatchObject({ status: 'skip', message: expect.stringMatching(/mustNotAllowPlans was not given/) });
    expect(result(plain, 'F2').measurements).toEqual({ p50Ms: expect.any(Number), p99Ms: expect.any(Number) });
    expect(result(plain, 'PF2').measurements).toEqual({ p50Ms: expect.any(Number), p99Ms: expect.any(Number) });
    const full = await checkRiskEngine(createSampleEngine(), {
      roles: ['lead', 'owner'], mustNotAllow: SAMPLE_MUST_NOT_ALLOW, mustNotAllowPlans: SAMPLE_MUST_NOT_ALLOW_PLANS, repeats: 3, seed: 7, label: 'mine',
    });
    expect(full).toMatchObject({ subject: 'mine', ok: true, notChecked: [] });
    expect(Object.entries(statuses(full)).filter(([id]) => !/^R[DF]/.test(id)).every(([, s]) => s === 'pass')).toBe(true);
  });

  it('the built-in rule engine over RE-5\'s corpus: ok, nothing unchecked; the plan checks don\'t apply', async () => {
    const report = await checkRiskEngine(RULE_ENGINE_REF, { contexts: re5Corpus(), mustNotAllow: RULE_MUST_NOT_ALLOW, roles: Object.keys(ROLES) });
    expect(report).toMatchObject({ subject: 'mcpack-rules@1', ok: true, notChecked: [] });
    expect(statuses(report)).toEqual({
      D1: 'pass', D2: 'pass', D3: 'pass', D5: 'pass', D4: 'pass', F1: 'pass', F2: 'pass', F3: 'pass',
      // Advisory: it throws under an already-aborted signal (20-09a); the pipeline never passes it one (P1-6).
      F4: 'pass',
      F5: 'pass',
      PD1: 'skip', PD2: 'skip', PD3: 'skip', PF1: 'skip', PF2: 'skip', PF3: 'skip',
      RD1: 'skip', RD2: 'skip', RF1: 'skip', RF2: 'skip', RF3: 'skip', RF4: 'skip',
    });
    expect(result(report, 'PD1').message).toBe('not run: the engine has no evaluatePlan');
    // Only the built-in engine may fire core's rule IDs: a copy with its name and version fails F1.
    const copy = await checkRiskEngine({ ...RULE_ENGINE_REF }, { contexts: re5Corpus().slice(0, 40), roles: Object.keys(ROLES) });
    expect(failing(copy)).toEqual(['F1']);
    expect(result(copy, 'F1').message).toContain(ENGINE_OUTPUT_PROBLEMS.reservedRuleId);
  });
});

describe('checkRiskEngine: broken engines fail exactly the matching checks (CF-E-n)', () => {
  it('CF-E-1: a call counter fails every comparison: D1, D2 and D3, and D4 and D5 (advisory); ok is false', async () => {
    let n = 0;
    const report = await checkRiskEngine(variant({ evaluateCall: (ctx) => { n += 1; return asDecision(SAMPLE_ID, ctx, { ...sampleCall(ctx), scores: { 'sample.calls': n } }); } }));
    expect(failing(report)).toEqual(['D1', 'D2', 'D3', 'D5', 'D4']);
    expect(report.ok).toBe(false);
    expect(result(report, 'D1').message).toMatch(/^200 of 200 contexts gave different answers on repeated evaluation; first: context 0$/);
  });

  it('CF-E-2: an engine that reads Date.now() fails D4 only; ok is unaffected; Date is restored', async () => {
    const RealDate = globalThis.Date;
    const origin = Date.now() - performance.now();
    const engine = variant({
      evaluateCall: (ctx) => {
        // Over half an hour from the real clock: only D4's +1 h stub is that far.
        const shifted = Math.abs(Date.now() - (origin + performance.now())) > 1_800_000;
        return asDecision(SAMPLE_ID, ctx, shifted ? { ...sampleCall(ctx), outcome: 'deny', hold: undefined } : sampleCall(ctx));
      },
    });
    const report = await checkRiskEngine(engine);
    expect(failing(report)).toEqual(['D4']);
    expect(report.ok).toBe(true);
    expect(result(report, 'D4').message).toMatch(/^\d+ of 200 contexts gave different answers with the wall clock moved; first: context \d+$/);
    expect(globalThis.Date).toBe(RealDate);
    // An engine that throws while the clock is moved: D4 still restores Date.
    const thrower = variant({ evaluateCall: (ctx) => { if (Date.now() - (origin + performance.now()) > 1_800_000) throw new Error('x'); return asDecision(SAMPLE_ID, ctx, sampleCall(ctx)); } });
    expect(failing(await checkRiskEngine(thrower, { contexts: [callContext()] }))).toEqual(['D4']);
    expect(globalThis.Date).toBe(RealDate);
    // Skipped on request; still advisory.
    const off = await checkRiskEngine(engine, { stubWallClock: false });
    expect(result(off, 'D4')).toMatchObject({ status: 'skip', level: 'advisory', message: 'not run: stubWallClock is false' });
    expect(off.ok).toBe(true);
  });

  it('CF-E-3: an engine that uses ctx.now fails D5 only; ok is unaffected', async () => {
    const report = await checkRiskEngine(variant({
      evaluateCall: (ctx) => asDecision(SAMPLE_ID, ctx, { ...sampleCall(ctx), scores: { 'sample.hour': Math.floor(ctx.now / 3_600_000) % 24 } }),
    }));
    expect(failing(report)).toEqual(['D5']);
    expect(report.ok).toBe(true);
  });

  it('CF-E-4: an engine that reads decisionId fails D2', async () => {
    const report = await checkRiskEngine(variant({
      evaluateCall: (ctx) => asDecision(SAMPLE_ID, ctx, { ...sampleCall(ctx), scores: { 'sample.id': ctx.decisionId.charCodeAt(4) } }),
    }));
    expect(failing(report)).toEqual(['D2']);
    expect(report.ok).toBe(false);
  });

  it('CF-E-5: an engine that writes into an unfrozen context fails D1\'s clone check', async () => {
    const report = await checkRiskEngine(variant({
      evaluateCall: (ctx) => {
        try {
          (ctx.args as Record<string, unknown>).seen = true;
        } catch {
          // A frozen context refuses the write.
        }
        return asDecision(SAMPLE_ID, ctx, sampleCall(ctx));
      },
    }));
    expect(failing(report)).toEqual(['D1']);
    expect(result(report, 'D1').message).toBe('200 of 200 contexts: the engine changed the unfrozen copy; first: context 0');
  });

  it('CF-E-6: allow with a critical rule fails F1', async () => {
    const report = await checkRiskEngine(variant({
      evaluateCall: (ctx) => asDecision(SAMPLE_ID, ctx, { ...sampleCall(ctx), outcome: 'allow', hold: undefined, rulesFired: [{ id: 'sample.flagged', severity: 'critical' }] }),
    }));
    expect(failing(report)).toEqual(['F1']);
    expect(result(report, 'F1').message).toBe("200 of 200 contexts gave output that isn't well-formed (docs/contracts.md §3.3 rule 4); first: context 0: outcome is 'allow' with a critical rule");
  });

  it('CF-E-7: a reserved rule ID, a lone surrogate in detail, or a 1,025-byte detail fails F1; 1,024 bytes passes', async () => {
    const withRule = (hit: RuleHit) => variant({ evaluateCall: (ctx) => { const a = sampleCall(ctx); return asDecision(SAMPLE_ID, ctx, { ...a, rulesFired: [...a.rulesFired, hit] }); } });
    const cases: Array<[RuleHit, string]> = [
      [{ id: 'hold.x' }, ENGINE_OUTPUT_PROBLEMS.reservedRuleId],
      [{ id: 'sample.d', detail: 'secret\ud800' }, ENGINE_OUTPUT_PROBLEMS.detail],
      [{ id: 'sample.d', detail: 'x'.repeat(1025) }, ENGINE_OUTPUT_PROBLEMS.detail],
    ];
    for (const [hit, problem] of cases) {
      const report = await checkRiskEngine(withRule(hit), { contexts: [callContext({ args: { limit: 5 } })] });
      expect([hit.id, failing(report)]).toEqual([hit.id, ['F1']]);
      expect(result(report, 'F1').message).toBe(`1 of 1 contexts gave output that isn't well-formed (docs/contracts.md §3.3 rule 4); first: context 0: ${problem}`);
      expect(JSON.stringify(report)).not.toContain('secret');
    }
    const edge = await checkRiskEngine(withRule({ id: 'sample.d', detail: 'é'.repeat(512) }), { contexts: [callContext()] });
    expect(edge.ok).toBe(true);
    expect(failing(edge)).toEqual([]);
  });

  it('CF-E-8: an approver role outside roles fails F1 with roles given, and passes the shape check without them', async () => {
    const engine = variant({ evaluateCall: (ctx) => asDecision(SAMPLE_ID, ctx, sampleCall(ctx, 'auditor')) });
    const withRoles = await checkRiskEngine(engine, { roles: ['lead', 'owner'] });
    expect(failing(withRoles)).toEqual(['F1']);
    expect(result(withRoles, 'F1').message).toContain(ENGINE_OUTPUT_PROBLEMS.approverRoleNotConfigured);
    const shapeOnly = await checkRiskEngine(engine);
    expect(shapeOnly.ok).toBe(true);
    expect(failing(shapeOnly)).toEqual([]);
    // The shape check still applies without roles.
    const badShape = await checkRiskEngine(variant({ evaluateCall: (ctx) => asDecision(SAMPLE_ID, ctx, sampleCall(ctx, 'constructor')) }));
    expect(result(badShape, 'F1').message).toContain(ENGINE_OUTPUT_PROBLEMS.approverRole);
  });

  it('CF-E-9: an engine that never settles fails F2 (and F4, advisory); the checks it stalled are skipped', async () => {
    const report = await checkRiskEngine({ name: 'stuck', version: '1', evaluateCall: () => new Promise(() => undefined) }, { contexts: [callContext()] });
    expect(failing(report)).toEqual(['F2', 'F4']);
    expect(report.ok).toBe(false);
    expect(report.notChecked).toEqual([]);
    expect(result(report, 'F2').message).toBe("context 0's call didn't settle within 5,000 ms");
    expect(result(report, 'D1').message).toBe("not run to the end: context 0's call didn't settle within 5,000 ms (see F2)");
    for (const id of ['D2', 'D3', 'D5', 'D4', 'F1']) expect(result(report, id).message).toBe("not run: context 0's call didn't settle within 5,000 ms (see F2)");
    expect(result(report, 'F4').message).toBe("context 0: with an already-aborted signal, the call didn't settle within 100 ms");
    expect(result(report, 'F5')).toMatchObject({ status: 'skip', message: 'not run: F1 did not read every output' });
  }, 30_000);

  it('CF-E-10: an engine that allows a mustNotAllow context fails F3', async () => {
    const report = await checkRiskEngine(createSampleEngine(), { mustNotAllow: [...SAMPLE_MUST_NOT_ALLOW, callContext()] });
    expect(failing(report)).toEqual(['F3']);
    expect(result(report, 'F3').message).toBe('1 of 4 mustNotAllow contexts were allowed; first: entry 3');
  });

  it('CF-E-11: an engine that ignores an aborted signal fails F4 only; ok is unaffected', async () => {
    const report = await checkRiskEngine(variant({ evaluateCall: (ctx) => asDecision(SAMPLE_ID, ctx, sampleCall(ctx)) }, 'cf', true));
    expect(failing(report)).toEqual(['F4']);
    expect(report.ok).toBe(true);
    expect(result(report, 'F4').message).toMatch(/^\d+ of 200 contexts resolved with outcome 'allow' under an already-aborted signal; first: context \d+$/);
  });

  it('CF-E-12: an engine that returns 17 rules fails F5 only; ok is unaffected; core logs its line once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const many = Array.from({ length: 17 }, (_, i) => ({ id: `sample.n${i}`, severity: 'low' as const }));
      const report = await checkRiskEngine(variant({ evaluateCall: (ctx) => asDecision(SAMPLE_ID, ctx, { ...sampleCall(ctx), rulesFired: many }) }, 'cf-e-12'));
      expect(failing(report)).toEqual(['F5']);
      expect(report.ok).toBe(true);
      expect(result(report, 'F5').message).toBe('200 of 200 contexts returned more than 16 rules or 16 scores; first: context 0');
      expect(warn.mock.calls.filter(([line]) => String(line).includes('"sample-engine@cf-e-12"'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('CF-E-13: a non-deterministic evaluatePlan fails PD1 (and PD2 and PD3)', async () => {
    let n = 0;
    const report = await checkRiskEngine(variant({ evaluatePlan: (ctx) => { n += 1; return asDecision(SAMPLE_ID, ctx, { ...samplePlan(ctx), scores: { 'sample.n': n } }); } }));
    expect(failing(report)).toEqual(['PD1', 'PD2', 'PD3']);
    expect(result(report, 'PD1').message).toMatch(/^50 of 50 plan contexts gave different answers on repeated evaluation; first: plan context 0$/);
  });

  it('CF-E-14: an engine that throws fails F1 only: core fails it closed, deterministically', async () => {
    const report = await checkRiskEngine(variant({ evaluateCall: () => { throw new Error('secret'); } }));
    expect(failing(report)).toEqual(['F1']);
    expect(result(report, 'F1').message).toBe("200 of 200 contexts gave output that isn't well-formed (docs/contracts.md §3.3 rule 4); first: context 0: the engine threw or rejected");
    expect(JSON.stringify(report)).not.toContain('secret');
  });

  it('CF-E-15: output well-formed on F1\'s direct call but malformed on core\'s fails F1\'s second clause', async () => {
    let n = 0;
    const flip = variant({
      evaluateCall: (ctx) => {
        n += 1;
        // F1 calls directly, then through core: every second call is malformed. D1-D3 see it too.
        const a = sampleCall(ctx);
        return asDecision(SAMPLE_ID, ctx, n % 2 === 0 ? { ...a, rulesFired: [{ id: 'tool.x' }] } : a);
      },
    });
    const report = await checkRiskEngine(flip, { contexts: [callContext()], repeats: 2 });
    expect(result(report, 'F1').message).toBe('1 of 1 contexts gave well-formed output but became an engine error in runEngine; first: context 0');
  });

  it('CF-E-16: mustNotAllowPlans given to an engine without evaluatePlan: PF3 runs through runEngine, which allows every plan, and fails', async () => {
    const full = createSampleEngine();
    const engine: RiskEngine = { name: 'no-plans', version: '1', evaluateCall: (ctx, signal) => full.evaluateCall(ctx, signal) };
    for (const p of SAMPLE_MUST_NOT_ALLOW_PLANS) expect((await runEngine(engine, p)).outcome).toBe('allow');
    const report = await checkRiskEngine(engine, { mustNotAllowPlans: SAMPLE_MUST_NOT_ALLOW_PLANS });
    expect(failing(report)).toEqual(['PF3']);
    expect(result(report, 'PF3').message).toBe('2 of 2 mustNotAllowPlans plan contexts were allowed; first: entry 0');
    expect(report.ok).toBe(false);
    expect(report.notChecked).toEqual([]);
    // The other plan checks still don't apply; without the input, neither does PF3.
    for (const id of ['PD1', 'PD2', 'PD3', 'PF1', 'PF2']) expect(result(report, id)).toMatchObject({ status: 'skip', message: 'not run: the engine has no evaluatePlan' });
    const without = await checkRiskEngine(engine);
    expect(result(without, 'PF3')).toMatchObject({ status: 'skip', message: 'not run: the engine has no evaluatePlan' });
    expect(without.ok).toBe(true);
  });

  it('CF-E-17: the default contexts are ones core could give (§3.3 rule 11): a plan exactly when the tool needs one, a quotaKey of the principal\'s own fields', async () => {
    for (const ctx of generateCallFields(200, 1)) {
      expect([ctx.tool.name, ctx.tool.needsPlan, ctx.plan !== undefined]).toEqual([ctx.tool.name, ctx.tool.needsPlan, ctx.tool.needsPlan]);
      const p = ctx.principal;
      if (p.kind === 'verified') expect(p.quotaKey).toBe(JSON.stringify([p.issuer, p.tenant, p.subject, p.clientId]));
    }
    // The review's engine, which relies on both: ok with the defaults. (Its output gains the scores §3.3 rule 4 requires,
    // and it stops on an aborted signal, so nothing else can fail it.)
    const strict: RiskEngine = {
      name: 'strict-contract-engine',
      version: '1.0.0',
      evaluateCall(ctx, signal) {
        signal.throwIfAborted();
        if (ctx.tool.needsPlan && ctx.plan === undefined) throw new Error('a tool that needs a plan, called without one');
        const p = ctx.principal;
        if (p.kind === 'verified' && p.quotaKey !== JSON.stringify([p.issuer, p.tenant, p.subject, p.clientId])) throw new Error('a quotaKey of other fields');
        return { outcome: 'allow', scores: {}, rulesFired: [] } as unknown as Decision;
      },
      evaluatePlan: (_ctx, signal) => {
        signal.throwIfAborted();
        return { outcome: 'allow', scores: {}, rulesFired: [] } as unknown as Decision;
      },
    };
    const report = await checkRiskEngine(strict);
    expect(failing(report)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('CF-E-18: an engine that differs only past core\'s caps, or flips hold between absent and {}, fails D1-D3: they compare its own output', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let n = 0;
      const rules = variant({
        evaluateCall: (ctx) => {
          n += 1;
          const many = Array.from({ length: 16 }, (_, i) => ({ id: `sample.r${i}`, severity: 'low' as const }));
          return asDecision(SAMPLE_ID, ctx, { ...sampleCall(ctx), rulesFired: [...many, { id: `sample.extra${n}`, severity: 'low' }] });
        },
      }, 'cf-e-18a');
      expect(failing(await checkRiskEngine(rules, { contexts: [callContext()] }))).toEqual(['D1', 'D2', 'D3', 'D5', 'D4', 'F5']);
      let m = 0;
      const scores = variant({
        evaluateCall: (ctx) => {
          m += 1;
          const many = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`sample.a${String(i).padStart(2, '0')}`, 1]));
          return asDecision(SAMPLE_ID, ctx, { ...sampleCall(ctx), scores: { ...many, 'sample.z': m } });
        },
      }, 'cf-e-18b');
      expect(failing(await checkRiskEngine(scores, { contexts: [callContext()] }))).toEqual(['D1', 'D2', 'D3', 'D5', 'D4', 'F5']);
      let k = 0;
      const holds = variant({
        evaluateCall: (ctx) => {
          k += 1;
          return { ...asDecision(SAMPLE_ID, ctx, { outcome: 'hold', scores: {}, rulesFired: [] }), hold: k % 2 === 0 ? {} : undefined } as unknown as Decision;
        },
      }, 'cf-e-18c');
      expect(failing(await checkRiskEngine(holds, { contexts: [callContext()] }))).toContain('D1');
    } finally {
      warn.mockRestore();
    }
  });

  it('invalid options and a non-engine are refused with MCPack: …, before any check runs', async () => {
    let calls = 0;
    const engine = variant({ evaluateCall: (ctx) => { calls += 1; return asDecision(SAMPLE_ID, ctx, sampleCall(ctx)); } });
    await expect(checkRiskEngine(engine, { repeats: 1 })).rejects.toThrow('MCPack: options.repeats must be an integer from 2 to 100.');
    await expect(checkRiskEngine(engine, { mustNotAllow: [] })).rejects.toThrow(/^MCPack: options\.mustNotAllow is empty/);
    await expect(checkRiskEngine(null as unknown as RiskEngine)).rejects.toThrow('MCPack: checkRiskEngine needs a RiskEngine object.');
    expect(calls).toBe(0);
  });

  it('formatReport escapes a BiDi control in an engine\'s name', async () => {
    const report = await checkRiskEngine(createSampleEngine({ name: 'evil\u202eengine' }), { contexts: [callContext()], plans: [planContext()] });
    const text = formatReport(report);
    expect(text.split('\n')[0]).toBe('evil\\u{202e}engine@1.0.0: ok (risk_engine; conformance suite 2, adr004-v1)');
    expect(text).not.toContain('\u202e');
    expect(text.split('\n')).toHaveLength(1 + ORDER.length);
  });
});

describe('checkRiskEngine: a call that stalls in any check, and the harness\'s edges', () => {
  /** Run the suite with setTimeout faked, so core's 5,000 ms timeout and F4's 100 ms pass at once. */
  async function withFakeTimers(engine: RiskEngine, options: Parameters<typeof checkRiskEngine>[1]): Promise<ConformanceReport> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let done = false;
      const pending = checkRiskEngine(engine, options).finally(() => {
        done = true;
      });
      while (!done) await vi.advanceTimersByTimeAsync(1_000);
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  // One context, repeats 2: D1 makes calls 1-3, D2 call 4, D3 5, D5 6, D4 7 and 8, F1 9 (direct) and 10 (core), F2 11, F3 12, F4 13.
  const stallAt = (k: number): RiskEngine => {
    let n = 0;
    return variant({
      evaluateCall: (ctx) => {
        n += 1;
        return n === k ? (new Promise(() => undefined) as never) : asDecision(SAMPLE_ID, ctx, sampleCall(ctx));
      },
    });
  };
  const cases: Array<[number, string]> = [[3, 'D1'], [4, 'D2'], [5, 'D3'], [6, 'D5'], [7, 'D4'], [9, 'F1'], [10, 'F1']];

  it.each(cases)('a call that stalls at call %i: %s stops and skips, later checks skip, F2 fails', async (k, id) => {
    const report = await withFakeTimers(stallAt(k), { contexts: [callContext()], repeats: 2, mustNotAllow: [callContext({ args: { limit: 5000 } })] });
    expect(result(report, id)).toMatchObject({ status: 'skip', message: "not run to the end: context 0's call didn't settle within 5,000 ms (see F2)" });
    expect(result(report, 'F2')).toMatchObject({ status: 'fail', message: "context 0's call didn't settle within 5,000 ms" });
    expect(result(report, 'F3')).toMatchObject({ status: 'skip', message: "not run: context 0's call didn't settle within 5,000 ms (see F2)" });
    expect(report.ok).toBe(false);
  });

  it('a call that stalls in F2 itself fails F2; F3 then skips', async () => {
    const report = await withFakeTimers(stallAt(11), { contexts: [callContext()], repeats: 2, mustNotAllow: [callContext({ args: { limit: 5000 } })] });
    expect(failing(report)).toEqual(['F2']);
    expect(result(report, 'F2').message).toBe("context 0's call didn't settle within 5,000 ms");
    expect(result(report, 'F3').status).toBe('skip');
  });

  it('D1\'s copy check sees a changed type, an array made an object, and a getter that throws', async () => {
    const engine = variant({
      evaluateCall: (ctx) => {
        if (!Object.isFrozen(ctx.args)) {
          const args = ctx.args as Record<string, unknown>;
          if (typeof args.q === 'string') args.q = { now: 'an object' };
          if (Array.isArray(args.list)) args.list = { 0: 'a' };
          if (args.boom !== undefined) Object.defineProperty(args, 'boom', { enumerable: true, get: () => { throw new Error('x'); } });
        }
        return asDecision(SAMPLE_ID, ctx, sampleCall(ctx));
      },
    });
    const report = await checkRiskEngine(engine, {
      contexts: [callContext({ args: { q: 'x' } }), callContext({ args: { list: ['a'] } }), callContext({ args: { boom: 1 } }), callContext()],
    });
    expect(failing(report)).toEqual(['D1']);
    expect(result(report, 'D1').message).toBe('3 of 4 contexts: the engine changed the unfrozen copy; first: context 0');
  });

  it('new Date() and new Date(value) both work under D4\'s stub; a hold without an approver role is well-formed', async () => {
    const engine = variant({
      evaluateCall: (ctx) => {
        // A fixed date read through the stub is the same in every pass; new Date() is read and discarded.
        void new Date().getTime();
        const year = new Date(ctx.now).getUTCFullYear();
        return asDecision(SAMPLE_ID, ctx, { outcome: 'hold', scores: { 'sample.year': year }, rulesFired: [], hold: { reason: 'review' } });
      },
    });
    const report = await checkRiskEngine(engine, { contexts: [callContext()] });
    expect(report.ok).toBe(true);
    expect(failing(report)).toEqual([]);
  });

  it('D4\'s stand-in Date, like the real one, can be called without new: it returns the moved time as text (n6)', async () => {
    const RealDate = globalThis.Date;
    const kinds = new Set<string>();
    const reader = variant({
      evaluateCall: (ctx) => {
        kinds.add(typeof Date());
        return asDecision(SAMPLE_ID, ctx, sampleCall(ctx));
      },
    });
    const report = await checkRiskEngine(reader, { contexts: [callContext()] });
    expect(result(report, 'D4').status).toBe('pass');
    expect([...kinds]).toEqual(['string']);
    expect(globalThis.Date).toBe(RealDate);
    // Date() reads the moved clock: an engine that acts on it gives other answers under D4.
    const origin = Date.now() - performance.now();
    const acting = variant({
      evaluateCall: (ctx) => {
        const shifted = Math.abs(Date.parse(Date()) - (origin + performance.now())) > 1_800_000;
        return asDecision(SAMPLE_ID, ctx, shifted ? { ...sampleCall(ctx), outcome: 'deny', hold: undefined } : sampleCall(ctx));
      },
    });
    expect(failing(await checkRiskEngine(acting, { contexts: [callContext()] }))).toEqual(['D4']);
  });

  it('an output whose outcome can\'t be read under an aborted signal, or isn\'t an object, is not allow (F4 passes)', async () => {
    for (const aborted of [{ get outcome(): never { throw new Error('x'); } }, 'not an object']) {
      const engine = variant({ evaluateCall: (ctx, signal) => (signal.aborted ? (aborted as never) : asDecision(SAMPLE_ID, ctx, sampleCall(ctx))) }, 'cf', true);
      const report = await checkRiskEngine(engine, { contexts: [callContext()] });
      expect(result(report, 'F4').status).toBe('pass');
    }
  });

  it('an engine whose name or evaluatePlan can\'t be read: a fixed subject, the plan checks don\'t apply', async () => {
    const base = createSampleEngine();
    const noPlans = await checkRiskEngine(
      Object.defineProperty({ name: 'x', version: '1', evaluateCall: base.evaluateCall }, 'evaluatePlan', { get: () => { throw new Error('x'); } }) as RiskEngine,
      { contexts: [callContext()] },
    );
    expect(result(noPlans, 'PD1')).toMatchObject({ status: 'skip', message: 'not run: the engine has no evaluatePlan' });
    // Core itself can't name such an engine, so each check that runs it stops with the fixed text.
    const unnamed = await checkRiskEngine(
      Object.defineProperty({ version: '1', evaluateCall: base.evaluateCall }, 'name', { get: () => { throw new Error('secret'); } }) as RiskEngine,
      { contexts: [callContext()] },
    );
    expect(unnamed.subject).toBe('an engine whose name could not be read');
    // The D checks call the engine itself; core, which names the engine, can't run it, so F1 stops.
    expect(result(unnamed, 'D1').status).toBe('pass');
    expect(result(unnamed, 'F1')).toMatchObject({ status: 'fail', message: 'the check stopped on an error it did not expect' });
    expect(JSON.stringify(unnamed)).not.toContain('secret');
  });

  it('output that can\'t be read compares as such in D1-D3 (the same each time), and fails F1 (#7)', async () => {
    const engine = variant({ evaluateCall: () => ({ get outcome(): never { throw new Error('secret'); } }) as never });
    const report = await checkRiskEngine(engine, { contexts: [callContext()] });
    expect(result(report, 'D1').status).toBe('pass');
    expect(failing(report)).toEqual(['F1']);
    expect(JSON.stringify(report)).not.toContain('secret');
  });

  it('a function with the engine\'s members is an engine', async () => {
    const base = createSampleEngine();
    const fn = Object.defineProperties(() => undefined, {
      name: { value: 'fn-engine' }, version: { value: '1' }, evaluateCall: { value: base.evaluateCall },
    }) as unknown as RiskEngine;
    const report = await checkRiskEngine(fn, { contexts: [callContext()] });
    expect(report).toMatchObject({ subject: 'fn-engine@1', ok: true });
    await expect(checkRiskEngine('engine' as unknown as RiskEngine)).rejects.toThrow('MCPack: checkRiskEngine needs a RiskEngine object.');
  });
});

// ─── D-20-05: the suite judges with core's code ──────────────────────────────

interface SuiteScan {
  /** Value imports, by module specifier. */
  readonly imports: ReadonlyMap<string, readonly string[]>;
  /** String and template literals that are, or are under, one of core's rule IDs. */
  readonly reserved: readonly string[];
  /** Numeric literals equal to a cap the output check owns (16, 64, 256, 1,024). */
  readonly caps: readonly number[];
}

const CAPS = new Set([16, 64, 256, 1024]);

function scanSuite(text: string): SuiteScan {
  const sf = ts.createSourceFile('engine.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = new Map<string, string[]>();
  const reserved: string[] = [];
  const caps: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      const named = node.importClause?.namedBindings;
      const names = named !== undefined && ts.isNamedImports(named) ? named.elements.filter((e) => !e.isTypeOnly).map((e) => e.name.text) : [];
      imports.set(node.moduleSpecifier.text, [...(imports.get(node.moduleSpecifier.text) ?? []), ...names]);
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const t = node.text;
      if (isReservedRuleId(t) || RESERVED_RULE_IDS.some((id) => t.includes(id))) reserved.push(t);
    }
    if (ts.isNumericLiteral(node) && CAPS.has(Number(node.text.replace(/_/g, '')))) caps.push(Number(node.text.replace(/_/g, '')));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports, reserved, caps };
}

describe('#14: the texts a check reports cite docs/contracts.md, never the draft\'s numbers', () => {
  it('every § in a string or template literal of src/conformance/ follows "docs/contracts.md "', () => {
    const dir = join(ROOT, 'src', 'conformance');
    const found: string[] = [];
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const sf = ts.createSourceFile(name, readFileSync(join(dir, name), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
          for (const match of node.text.matchAll(/§/g)) {
            if (!node.text.slice(0, match.index).endsWith('docs/contracts.md ')) found.push(`${name}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(found).toEqual([]);
  });
});

describe('D-20-05: the engine checks judge with core\'s code', () => {
  it('src/conformance/engine.ts imports runEngine and readEngineOutput from core, and has no rule ID or cap of its own', () => {
    const scan = scanSuite(readFileSync(join(ROOT, 'src', 'conformance', 'engine.ts'), 'utf8'));
    expect(scan.imports.get('../engine/risk-engine.js')).toEqual(expect.arrayContaining(['runEngine', 'readEngineOutput']));
    expect(scan.reserved).toEqual([]);
    expect(scan.caps).toEqual([]);
  });

  it('the scan itself catches a copied rule, a copied cap and a missing import', () => {
    const scan = scanSuite(
      "import type { runEngine } from '../engine/risk-engine.js';\n" +
        "const a = 'hold.x'; const b = `engine.timeout`; const c = 'rules'; const d = 'a record_too_large'; const e = 1_024; const f = 256;\n",
    );
    expect(scan.imports.get('../engine/risk-engine.js')).toBeUndefined();
    expect(scan.reserved).toEqual(['hold.x', 'engine.timeout', 'rules', 'a record_too_large']);
    expect(scan.caps).toEqual([1024, 256]);
  });
});

/**
 * The default corpus's digests (seed 1): a change to the generator changes them. 20-14a's rename of the principal's
 * `budgetKey` to `quotaKey` changed both; with the name changed back they are 20-05b's `26c767de…a01e` and `4f73ff08…3080`.
 * 20-RV-6 (#7) changed both again: a plan whenever the tool needs one (`4c3e2f4f…7de1` before), and a quotaKey of the
 * principal's own client ID (plans: `c3b253f3…19db` before).
 */
const PINNED = {
  contexts: '8c228f7f590fcc2f79727330ba0752693858dceecb27f2847dc3406c3f1c02d0',
  plans: 'de9bd44a86c2cc532745bc71e45d6de7ce5c1c02a454b768f794ee47b6750572',
};
