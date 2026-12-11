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
 *
 * Tests that read `dist/` need a build: they fail with "run npm run build
 * first" when it is missing or older than `src/conformance/`.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { canonicalise } from '../src/canonical.js';
import { CONTRACTS, SUITE_VERSION, callContext, formatReport, planContext } from '../src/conformance/index.js';
import type { CheckResult, ConformanceProperty, ConformanceReport } from '../src/conformance/index.js';
import { readRiskEngineOptions } from '../src/conformance/contexts.js';
import { runChecks } from '../src/conformance/report.js';
import type { CheckSpec } from '../src/conformance/report.js';
import { generateCallFields, generatePlanFields, seeded } from '../src/conformance/seeded.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name: string; exports: Record<string, unknown> };

/** Every value reachable from `value` is frozen. */
function deeplyFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deeplyFrozen);
}

/** dist/conformance/, checked to be at least as new as src/conformance/. */
function builtConformance(): string {
  const dist = join(ROOT, 'dist', 'conformance');
  const src = join(ROOT, 'src', 'conformance');
  if (!existsSync(join(dist, 'index.js'))) throw new Error('dist/conformance/index.js is missing: run npm run build first.');
  const newestSource = Math.max(...readdirSync(src).map((f) => statSync(join(src, f)).mtimeMs));
  const built = readdirSync(dist).filter((f) => f.endsWith('.js'));
  const oldestBuilt = Math.min(...built.map((f) => statSync(join(dist, f)).mtimeMs));
  if (oldestBuilt < newestSource) throw new Error('dist/conformance/ is older than src/conformance/: run npm run build first.');
  return dist;
}

describe('the package (draft §3.1)', () => {
  it('exports ./conformance as signed, beside the root entry', () => {
    expect(PKG.exports['./conformance']).toEqual({ types: './dist/conformance/index.d.ts', import: './dist/conformance/index.js' });
  });

  it('SUITE_VERSION is 1 and CONTRACTS is adr004-v1, typed number and string (D-20-07)', () => {
    expect(SUITE_VERSION).toBe(1);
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
    // The walk reached core's own code, not only the suite's files.
    expect([...seen].some((f) => f.endsWith(join('dist', 'canonical.js')))).toBe(true);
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
      [{ ['‮']: 1 }, 'MCPack: checkRiskEngine has no option "\\u{202e}".'],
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
    expect(report).toMatchObject({ suiteVersion: 1, contracts: 'adr004-v1', kind: 'risk_engine', subject: 'e@1', ok: true, notChecked: [] });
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
    const report = await runChecks('risk_engine', 'evil‮engine@1', [
      check('D1', 'required', () => ({ status: 'pass' })),
      check('F1', 'required', () => ({ status: 'fail', message: 'context 3: bad​thing' })),
      check('S3', 'required', () => ({ status: 'not_checked', reason: 'no fault hook' })),
      check('F2', 'required', () => ({ status: 'pass', measurements: { p50Ms: 0.5, p99Ms: 2 } })),
    ]);
    const lines = formatReport(report).split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe('evil\\u{202e}engine@1: not ok (risk_engine; conformance suite 1, adr004-v1)');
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

/** The default corpus's digests (seed 1): a change to the generator changes them. */
const PINNED = {
  contexts: '26c767def872db7ff58842389389f05b81774a670a25ef2be97a8894f966a01e',
  plans: '4f73ff081635a909d3dfc999dfe17cb4553eba439c7aaea6ed6f6bb95d1d3080',
};
