// check-sink.mjs — node check-sink.mjs
//
// Contracts draft §3.5, word for word apart from these comments: the
// conformance suite from a plain node script, with no test runner, over the
// reference file sink, reading its records back with readFileSinkRecords. It
// resolves @llvs/mcpack and @llvs/mcpack/conformance through the package's
// own exports map, so it needs a build (npm run build).
//
// It exits 1: without a fault hook, S3 doesn't run and is in notChecked, so
// the report can't be ok, while every other check passes (§3.5).
// test/conformance.test.ts runs it.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileEvidenceSink, readFileSinkRecords } from '@llvs/mcpack';
import { checkEvidenceSink, formatReport } from '@llvs/mcpack/conformance';

const root = await mkdtemp(join(tmpdir(), 'sink-'));
const report = await checkEvidenceSink(({ storage }) => fileEvidenceSink({ dir: join(root, storage) }), {
  readBack: ({ storage }) => readFileSinkRecords(join(root, storage)),
  // No `fault` hook: S3 doesn't run, so this report has ok: false (see below).
});
console.log(formatReport(report));
process.exitCode = report.ok ? 0 : 1;
