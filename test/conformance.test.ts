/**
 * ROADMAP Phase 20 SC1 (contracts draft §3.5): MCPack's own references pass
 * the conformance suite. Each runs with its hooks and must report `ok: true`
 * with an empty `notChecked`:
 *
 * - the reference engine: the built-in rule engine over RE-5's rulebook and
 *   corpus (test/support/conformance-references.ts, as 20-05b sets it up);
 * - the reference evidence sink: the file sink, with a fault hook through its
 *   I/O seam (`fileSinks`, 20-09a);
 * - the reference checkpoint store: the file sink's local store, with fault
 *   and tearNextAppend through the same seam (`fileStores`, 20-09b);
 * - the tests' remote store, in memory (`memoryCheckpointStores`), so C6 and
 *   R4 run too.
 *
 * These run in process, importing the suite from `src/`. Each report's
 * `formatReport` goes to the test log as an annotation.
 *
 * §3.5's plain `node` scripts run here too, against the built package (they
 * need `npm run build`): 20-05b's check-engine.mjs, and 20-12b's
 * check-sink.mjs, §3.5's script as signed.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkCheckpointStore, checkEvidenceSink, checkRiskEngine, formatReport } from '../src/conformance/index.js';
import type { ConformanceReport } from '../src/conformance/index.js';
import { fileSinks } from './support/broken-sinks.js';
import { fileStores } from './support/broken-stores.js';
import { ROLES, ROOT, RULE_ENGINE_REF, RULE_MUST_NOT_ALLOW, builtConformance, re5Corpus } from './support/conformance-references.js';
import { memoryCheckpointStores } from './support/memory-checkpoint-store.js';

/** The engine checks, in the order the suite runs them. */
const ENGINE_CHECKS = ['D1', 'D2', 'D3', 'D5', 'D4', 'F1', 'F2', 'F3', 'F4', 'F5', 'PD1', 'PD2', 'PD3', 'PF1', 'PF2', 'PF3', 'RD1', 'RD2', 'RF1', 'RF2', 'RF3', 'RF4'];
/** The sink checks, in the order the suite runs them. */
const SINK_CHECKS = ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'O1', 'O2', 'O3', 'O4', 'S1', 'S2', 'S3', 'B1', 'B2'];
/** The store checks, in the order the suite runs them. */
const STORE_CHECKS = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'R1', 'R2', 'R3', 'R4', 'X1', 'X2', 'X3', 'X4', 'V1', 'V2'];
/** The sink's throughput check (B1) writes for a while: generous, as on a slow runner. */
const SUITE_MS = 60_000;

const failing = (report: ConformanceReport): string[] => report.results.filter((r) => r.status === 'fail').map((r) => r.id);

/** `ok: true`, nothing failed, nothing unchecked; the report goes to the test log. */
async function passes(report: ConformanceReport, annotate: (message: string) => Promise<unknown>): Promise<void> {
  await annotate(formatReport(report));
  expect(failing(report)).toEqual([]);
  expect(report.notChecked).toEqual([]);
  expect(report.ok).toBe(true);
}

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcpack-conformance-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('SC1: the references pass the suite, with their hooks (draft §3.5)', () => {
  it('the reference engine: the built-in rule engine over RE-5\'s rulebook and corpus', async ({ annotate }) => {
    const report = await checkRiskEngine(RULE_ENGINE_REF, { contexts: re5Corpus(), mustNotAllow: RULE_MUST_NOT_ALLOW, roles: Object.keys(ROLES) });
    await passes(report, annotate);
    expect(report).toMatchObject({ kind: 'risk_engine', subject: 'mcpack-rules@1' });
    expect(report.results.map((r) => r.id)).toEqual(ENGINE_CHECKS);
  });

  it('the reference evidence sink: the file sink, with a fault hook through its I/O seam', async ({ annotate }) => {
    const h = fileSinks(join(root, 'sink'));
    const report = await checkEvidenceSink(h.open, { readBack: h.readBack, fault: h.fault });
    await passes(report, annotate);
    expect(report).toMatchObject({ kind: 'evidence_sink', subject: 'file' });
    // The fault hook took the storage down: S3 ran against a failing disk.
    expect(h.refused.count).toBeGreaterThan(0);
  }, SUITE_MS);

  it('the reference checkpoint store: the file sink\'s local store, with fault and tearNextAppend', async ({ annotate }) => {
    const h = fileStores(join(root, 'store'));
    const report = await checkCheckpointStore(h.open, { fault: h.fault });
    await passes(report, annotate);
    expect(report).toMatchObject({ kind: 'checkpoint_store', subject: 'local checkpoint store' });
    expect(report.results.map((r) => r.id)).toEqual(STORE_CHECKS);
    // C6 and R4 don't apply to a local store; X4 ran, on a torn append.
    expect(report.results.filter((r) => r.status === 'skip').map((r) => r.id)).toEqual(['C6', 'R4']);
    expect(h.refused.torn).toBe(1);
  }, SUITE_MS);

  it('the tests\' remote store, with every hook: C6 and R4 run', async ({ annotate }) => {
    const h = memoryCheckpointStores();
    const report = await checkCheckpointStore(h.open, { fault: h.fault, wrongCredentials: h.wrongCredentials });
    await passes(report, annotate);
    expect(report).toMatchObject({ kind: 'checkpoint_store', subject: 'remote checkpoint store' });
    // X4 alone doesn't apply to a remote store.
    expect(report.results.filter((r) => r.status === 'skip').map((r) => r.id)).toEqual(['X4']);
  });
});

// ─── Without Vitest (draft §3.5): plain node scripts against the built package ──

describe('without Vitest (draft §3.5): plain node scripts', () => {
  /** Run a script in a child with no test runner: none of Vitest's environment, no NODE_OPTIONS. */
  const runScript = (name: string, env: Record<string, string>) => {
    builtConformance();
    const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_OPTIONS' && !key.startsWith('VITEST')));
    const script = join(ROOT, 'test', 'fixtures', 'conformance', name);
    return spawnSync(process.execPath, [script], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: { ...clean, ...env } });
  };

  it('check-engine.mjs (20-05b) checks a good engine from the built package and exits 0', () => {
    const child = runScript('check-engine.mjs', { CHECK_ENGINE_BROKEN: '0' });
    expect([child.status, child.stderr]).toEqual([0, '']);
    const lines = child.stdout.trimEnd().split('\n');
    expect(lines[0]).toBe('inline-engine@1.0.0: ok (risk_engine; conformance suite 2, adr004-v1)');
    expect(lines).toHaveLength(1 + ENGINE_CHECKS.length);
    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    for (const id of ['D1', 'D2', 'D3', 'F1', 'F2']) expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^PASS {8}${id} `)));
    expect(lines).toContainEqual(expect.stringMatching(/^SKIP {8}F3 fail_closed, required, [\d.]+ ms: not run: mustNotAllow was not given/));
  }, 60_000);

  it('check-engine.mjs exits 1 for a broken engine (CHECK_ENGINE_BROKEN=1), naming F1', () => {
    const child = runScript('check-engine.mjs', { CHECK_ENGINE_BROKEN: '1' });
    expect([child.status, child.stderr]).toEqual([1, '']);
    const lines = child.stdout.trimEnd().split('\n');
    expect(lines[0]).toBe('inline-engine@1.0.0: not ok (risk_engine; conformance suite 2, adr004-v1)');
    expect(lines[1]).toMatch(/^FAIL {8}F1 fail_closed, required, [\d.]+ ms: 200 of 200 contexts gave output that isn't well-formed \(docs\/contracts\.md §3\.3 rule 4\); first: context 0: a rule ID is one of MCPack's reserved rule IDs, or under a reserved prefix$/);
  }, 60_000);

  /** dist/ holds the reader check-sink.mjs imports from @llvs/mcpack, at least as new as its source. */
  const builtReader = (): void => {
    const built = join(ROOT, 'dist', 'evidence', 'file-sink-reader.js');
    if (!existsSync(built)) throw new Error('dist/evidence/file-sink-reader.js is missing: run npm run build first.');
    if (statSync(built).mtimeMs < statSync(join(ROOT, 'src', 'evidence', 'file-sink-reader.ts')).mtimeMs) {
      throw new Error('dist/evidence/file-sink-reader.js is older than src/evidence/file-sink-reader.ts: run npm run build first.');
    }
  };

  it('check-sink.mjs (20-12b), §3.5\'s script as signed: exits 1, with S3 alone not checked and every other check passing', async () => {
    builtReader();
    // The script makes its storage under os.tmpdir(): here, a directory afterAll removes.
    const tmp = await mkdtemp(join(root, 'tmp-'));
    const child = runScript('check-sink.mjs', { TMPDIR: tmp });
    expect([child.status, child.stderr]).toEqual([1, '']);
    const lines = child.stdout.trimEnd().split('\n');
    expect(lines[0]).toBe('file: not ok (evidence_sink; conformance suite 2, adr004-v1)');
    // S3 needs the fault hook no outside script can write for the file sink (§3.5): not checked, so not ok.
    expect(lines[1]).toMatch(/^NOT CHECKED S3 fail_closed, required, [\d.]+ ms: not run: options\.fault was not given/);
    expect(lines.slice(1).map((line) => /^(PASS|FAIL|SKIP|NOT CHECKED) +(\S+) /.exec(line)?.slice(1))).toEqual([
      ['NOT CHECKED', 'S3'],
      ...SINK_CHECKS.filter((id) => id !== 'S3').map((id) => ['PASS', id]),
    ]);
    // The checks ran on the reference file sink's files there.
    expect(readdirSync(tmp)).toEqual([expect.stringMatching(/^sink-/)]);
    expect(readdirSync(join(tmp, readdirSync(tmp)[0]!)).length).toBeGreaterThan(0);
  }, 60_000);
});
