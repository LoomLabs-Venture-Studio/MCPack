/**
 * CF-1 and CF-2 (21C contracts §8.1): the packed package as an integrator gets it, installed in an empty project,
 * types compiled and suite 2 run: a right engine and sink pass, an engine written for suite 1 passes, and a sink
 * that skips a phase it doesn't know fails O4.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'mcpack-packed-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PROGRAM = `
import { checkEvidenceSink, checkRiskEngine, responseContext, sampleEvidenceRecords, SUITE_VERSION } from '@llvs/mcpack/conformance';
import type { EvidenceRecord, EvidenceSink, EvidenceWireRecord, RiskEngine } from '@llvs/mcpack';

// CF-2: the three forms of sampleEvidenceRecords.
const known: readonly EvidenceRecord[] = sampleEvidenceRecords(3).records;
const stillKnown: readonly EvidenceRecord[] = sampleEvidenceRecords(3, { probePhase: false }).records;
const wire: readonly EvidenceWireRecord[] = sampleEvidenceRecords(3, { probePhase: true }).records;
// @ts-expect-error a probe sample may hold a phase this version doesn't know
const narrowed: readonly EvidenceRecord[] = sampleEvidenceRecords(3, { probePhase: true }).records;
const either: boolean = Math.random() > 2;
// @ts-expect-error nor may one whose option isn't known until run time
const unsure: readonly EvidenceRecord[] = sampleEvidenceRecords(3, { probePhase: either }).records;
responseContext({ response: { isError: false, parts: [], partCount: 0, truncated: false } });

const old: RiskEngine = { name: 'old', version: '1', evaluateCall: (ctx) => ({ decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'old', version: '1' }, outcome: 'allow', scores: {}, rulesFired: [] }) };
const hooked: RiskEngine = { ...old, name: 'hooked', evaluateResponse: () => ({ scores: {}, rulesFired: [] }) };

const stores = new Map<string, EvidenceWireRecord[]>();
const ackedIn = new Map<string, number>();
const hashesIn = new Map<string, Map<number, string>>();
const open = (skip: boolean) => ({ storage }: { storage: string }): EvidenceSink => {
  const held = stores.get(storage) ?? [];
  stores.set(storage, held);
  const hashes = hashesIn.get(storage) ?? new Map<number, string>();
  hashesIn.set(storage, hashes);
  return {
    name: 'memory',
    destination: 'memory:' + storage,
    async close() {},
    async write(batch: readonly EvidenceWireRecord[], signal: AbortSignal) {
      signal.throwIfAborted();
      let acked = ackedIn.get(storage) ?? 0;
      // A replay is the record held under that number; anything else rejects the whole batch, before a write.
      if (batch.some((r) => r.evidenceSeq <= acked && hashes.get(r.evidenceSeq) !== r.hash)) throw new Error('another record is held under this number');
      for (const record of batch) {
        if (record.evidenceSeq <= acked) continue;
        if (!skip || record.phase !== 'conformance_probe') held.push(record);
        hashes.set(record.evidenceSeq, record.hash);
        acked = record.evidenceSeq;
      }
      ackedIn.set(storage, acked);
      return { ackedThroughSeq: acked };
    },
  };
};
const readBack = async ({ storage }: { storage: string }) => stores.get(storage) ?? [];
const failed = async (skip: boolean) => {
  stores.clear();
  ackedIn.clear();
  hashesIn.clear();
  const report = await checkEvidenceSink(open(skip), { readBack, backlogBytes: 2 * 1024 * 1024 });
  return report.results.filter((r) => r.status === 'fail').map((r) => r.id);
};
const ids = async (engine: RiskEngine) => {
  const report = await checkRiskEngine(engine);
  return { ok: report.ok, response: report.results.filter((r) => /^R[DF]/.test(r.id)).map((r) => r.status) };
};
console.log(JSON.stringify({ version: SUITE_VERSION, old: await ids(old), hooked: await ids(hooked), right: await failed(false), skipping: await failed(true), n: known.length + stillKnown.length + wire.length + narrowed.length + unsure.length }));
`;

describe('CF-1: suite 2 from the packed package', () => {
  it('types compile in an empty project and the suite judges as documented', () => {
    const sh = (command: string, args: string[], cwd: string): string => {
      try {
        return execFileSync(command, args, { cwd, encoding: 'utf8' });
      } catch (error: unknown) {
        // tsc writes its errors to stdout.
        throw new Error(`${command} failed: ${(error as { stdout?: string }).stdout}`);
      }
    };
    sh('npm', ['pack', '--ignore-scripts', '--pack-destination', dir], root);
    const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'))!;
    const app = join(dir, 'app');
    const modules = join(app, 'node_modules');
    mkdirSync(join(modules, '@llvs', 'mcpack'), { recursive: true });
    sh('tar', ['-xzf', join(dir, tarball), '-C', join(modules, '@llvs', 'mcpack'), '--strip-components=1'], app);
    // The peer and the Node types come from this checkout: no network.
    for (const name of ['@modelcontextprotocol', '@types']) symlinkSync(join(root, 'node_modules', name), join(modules, name));
    writeFileSync(join(app, 'package.json'), '{"type":"module"}');
    writeFileSync(join(app, 'main.ts'), PROGRAM);
    const options = { strict: true, module: 'NodeNext', target: 'ES2022', types: ['node'], outDir: 'out', skipLibCheck: false };
    writeFileSync(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: options, files: ['main.ts'] }));
    sh(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json'], app);
    const out = JSON.parse(sh(process.execPath, ['out/main.js'], app).trim().split('\n').at(-1)!) as Record<string, unknown>;
    expect(out).toMatchObject({
      version: 2,
      old: { ok: true, response: Array(6).fill('skip') },
      hooked: { ok: true, response: Array(6).fill('pass') },
      right: [],
      skipping: ['O4'],
    });
  }, 180_000);
});
