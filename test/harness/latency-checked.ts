/**
 * 21C (contracts draft §10): the durable cell for answers the response hook
 * checks, G0′h, and its limit and verdict. The orchestrator is
 * `latency-v2.ts --durable`; the child is `latency-v2-run.ts`, which loads
 * this file for this variant only.
 *
 * - G0′h: G0′d's workload (W1, a direct `tools/call`, no plan), with
 *   `bench_noop` labelled (`dataClasses`) and an engine whose
 *   `evaluateResponse` returns at once. Sessions are in use, so every answer
 *   waits for a second flush, the one with its session part. The labels need
 *   a rulebook (G0′d has none), so the figure also holds the rulebook's
 *   stages and the engine's `evaluateCall`. All calls are one person's, so
 *   they take turns at that person's session: the turns are part of the
 *   figure.
 * - Limit: G0′d's durable limit plus 2 × fsync_p99 for the second flush,
 *   4 × in all (§10).
 * - Under `ci` it is reported, never judged, in repetitions 0, 3, 6, 9 and 12
 *   only. Under `board` it runs every repetition, is judged and blocks.
 *
 * A run fails if it didn't measure this: sessions not in use, a call the hook
 * didn't check, or an answer returned before the batch with its session part
 * was on disk. That last one is read from the journal's own writes and
 * `fsync`s, during the warm-up only, so the measured calls pay nothing for it.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assemble, servingSurface, startAssembled } from '../../src/serve.js';
import type { JournalIo } from '../../src/serve.js';
import { createBuildBackend } from '../../src/backend.js';
import { nodeRawFs } from '../../src/journal/fileops.js';
import type { RawFs } from '../../src/journal/fileops.js';
import { JOURNAL_FILE } from '../../src/journal/file-store.js';
import { loadManifest, manifestToolEntry } from '../../src/manifest/manifest.js';
import type { RiskEngine } from '../../src/contracts.js';
import type { MCPackHttpListener } from '../../src/index.js';
import type { MCPackMetrics } from '../../src/metrics.js';
import type { Rulebook } from '../../src/rulebook/types.js';
import type { ManifestConfig } from '../../src/types.js';
import { assembleEnforcing } from '../support/enforce.js';
import { connectBenchClient } from './client-transport.js';
import { BENCH_TOOL, w1Args } from './corpus.js';
import { ENDPOINT, JOURNAL_DIR_NAME, MANIFEST_FILE_NAME, PROTOCOL, durableDeployment, noPlanTools } from './latency-variants.js';
import type { DurableHarness, DurableSetup, IdentitySetup } from './latency-variants.js';
import { durableVerdict } from './latency-gated.js';
import type { DurableVerdict, Judgeability, LimitsProfile } from './latency-gated.js';

export const CHECKED_VARIANT = 'G0h';
export type CheckedVariant = typeof CHECKED_VARIANT;
export const CHECKED_LABEL = 'G0′h';
/** `bench_noop`'s label. */
export const CHECKED_CLASS = 'bench_data';
const ENGINE_VERSION = '1';

/** `bench_noop` carries a data class; the 50 other tools are harmless. No plan, no hold. */
export function checkedRulebook(): Rulebook {
  const names = noPlanTools().map((tool) => tool.name);
  return {
    version: 1,
    tools: Object.fromEntries(
      names.map((name) => [name, name === BENCH_TOOL.name ? { needsPlan: false, effect: 'read', sideEffects: 'none', dataClasses: [CHECKED_CLASS] } : { needsPlan: false }]),
    ),
    planApproverRole: 'approver',
    planCaps: {},
    rollingCaps: [],
  };
}

/** An engine that allows every call and finds nothing in any answer, at once. */
const engine = {
  name: 'bench-detector',
  version: ENGINE_VERSION,
  evaluateCall: () => ({ outcome: 'allow', rulesFired: [], scores: {} }),
  evaluateResponse: () => ({ scores: {}, rulesFired: [] }),
} as unknown as RiskEngine;

/** The deployment's manifest, with the rulebook and the engine's version. */
function writeCheckedManifest(dir: string, rulebook: Rulebook): ManifestConfig {
  const file = join(dir, MANIFEST_FILE_NAME);
  const manifest = {
    mcpackManifest: 1,
    deployment: { id: 'latency-g0h', generation: 1 },
    evidence: { profile: 'facts' },
    hooks: { riskEngine: ENGINE_VERSION },
    rulebook,
    tools: noPlanTools().map((tool) => manifestToolEntry(tool, 'local')),
  };
  writeFileSync(file, JSON.stringify(manifest), { mode: 0o600 });
  return { file, hash: loadManifest(file).hash };
}

/** Text the settlement's batch holds: the `completed` record, in the same batch as the session part. */
const COMPLETED = '"phase":"completed"';

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

/**
 * Counts what an `fsync` of the journal has covered: `completed` records, and
 * whether the data class (the session record's) is there. `stop()` ends the
 * counting; after it the wrapper only passes calls on.
 */
export function watchJournal(inner: RawFs, journalPath: string) {
  const fds = new Set<number>();
  let on = true;
  let written = { completed: 0, session: false };
  const durable = { completed: 0, session: false };
  const raw: RawFs = {
    ...inner,
    open: async (path: string, flags: Parameters<RawFs['open']>[1], mode?: number) => {
      const fd = await inner.open(path, flags, mode);
      if (path === journalPath) fds.add(fd);
      return fd;
    },
    close: async (fd: number) => {
      fds.delete(fd);
      await inner.close(fd);
    },
    write: async (fd, buffer, offset, length, position) => {
      const n = await inner.write(fd, buffer, offset, length, position);
      if (on && fds.has(fd)) {
        const text = Buffer.from(buffer.buffer, buffer.byteOffset + offset, n).toString('utf8');
        written = { completed: written.completed + count(text, COMPLETED), session: written.session || text.includes(`"${CHECKED_CLASS}"`) };
      }
      return n;
    },
    fsync: async (fd: number) => {
      // Only what was written before the fsync began is covered by it.
      const covered = written;
      await inner.fsync(fd);
      if (on && fds.has(fd)) Object.assign(durable, covered);
    },
  };
  return { raw, durable: durable as Readonly<typeof durable>, stop: () => void (on = false) };
}

/** What a run saw. */
export interface CheckedRun {
  /** `metrics().responses` after the run. */
  readonly responses: MCPackMetrics['responses'];
  /** Calls made, warm-up included. */
  readonly calls: number;
  /** Warm-up answers checked against the journal, and how many came before their batch was on disk. */
  readonly watched: number;
  readonly early: number;
}

/** Throws unless the run measured what the cell says it measures. */
export function assertChecked(run: CheckedRun): void {
  const fail = (why: string): never => {
    throw new Error(`latency-checked: ${why}; the cell did not measure checked answers`);
  };
  if (run.responses === null) fail('sessions were not in use');
  const { checked, withheldFailed, withheldSlow } = run.responses!;
  if (checked !== run.calls) fail(`the hook checked ${checked} answers of ${run.calls} calls`);
  if (withheldFailed + withheldSlow > 0) fail(`${withheldFailed + withheldSlow} answers were withheld`);
  if (run.watched === 0) fail('no answer was compared with the journal');
  if (run.early > 0) fail(`${run.early} of ${run.watched} answers came before their session part was on disk`);
}

export interface CheckedHarness extends DurableHarness {
  /** After the loop: throws unless every call was checked and the watched answers were on disk first. */
  verify(calls: number): void;
}

/**
 * G0′d's deployment with `bench_noop` labelled and the engine above. The first
 * `warm` answers are each compared with what the journal's `fsync`s cover.
 * `io` wraps the journal's raw filesystem further (tests only).
 */
export async function makeCheckedDurable(
  identity: IdentitySetup,
  setup: DurableSetup,
  warm: number,
  io: { readonly wrapRaw?: (raw: RawFs) => RawFs } = {},
): Promise<CheckedHarness> {
  const tools = noPlanTools();
  const rulebook = checkedRulebook();
  const durable = durableDeployment({ ...setup, manifest: writeCheckedManifest(setup.dir, rulebook) }, 'latency-g0h', tools, null);
  const inner = durable.journalIo?.raw ?? nodeRawFs;
  const watch = watchJournal(io.wrapRaw === undefined ? inner : io.wrapRaw(inner), join(setup.dir, JOURNAL_DIR_NAME, JOURNAL_FILE));
  const journalIo: JournalIo = { ...durable.journalIo, raw: watch.raw };
  const assembled = assembleEnforcing(
    {
      roles: { bench: '*', approver: '*' },
      identity: {
        issuers: [{ issuer: identity.issuerUrl, namespace: 'bench', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
        resources: { mcp: ENDPOINT },
        verifier: identity.verifier,
      },
      roleMapping: [{ when: { subject: 'user-1' }, role: 'bench' }],
      riskEngine: engine,
      ...durable.config,
    },
    { ...createBuildBackend(tools), serverInfo: { name: 'g0h-mcpack', version: '2.0.0' }, journalIo },
  );
  const started = await startAssembled(assembled);
  const mcpack = servingSurface(started);
  let listener: MCPackHttpListener | undefined;
  try {
    listener = await mcpack.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    const client = await connectBenchClient(new URL(ENDPOINT), { name: 'latency-checked', protocol: PROTOCOL, face: listener.fetch, token: identity.token });
    const opened = listener;
    let answered = 0;
    let watched = 0;
    let early = 0;
    return {
      protocol: client.getNegotiatedProtocolVersion() ?? '(none)',
      call: async (i) => {
        const result = (await client.callTool({ name: BENCH_TOOL.name, arguments: w1Args(i) })) as { isError?: unknown };
        answered++;
        if (answered <= warm && result.isError !== true) {
          watched++;
          if (watch.durable.completed < answered || !watch.durable.session) early++;
          if (answered === warm) watch.stop();
        }
        return result;
      },
      journalMetrics: () => mcpack.handle.metrics().journal,
      writer: () => mcpack.handle.metrics().copy.writer,
      verify: (calls) => assertChecked({ responses: mcpack.handle.metrics().responses, calls, watched, early }),
      close: async () => {
        await client.close();
        await opened.close();
        mcpack.handle.destroy();
        await started.journal?.close();
      },
    };
  } catch (error: unknown) {
    await listener?.close().catch(() => undefined);
    mcpack.handle.destroy();
    await started.journal?.close().catch(() => undefined);
    throw error;
  }
}

// ─── Limit and verdict ──────────────────────────────────────────────────────

/**
 * The cell's verdict at one N: G0′d's durable verdict with twice the F, so the
 * limit is G0′d's limit plus 2 × fsync_p99 (4 × in all). The F in the result
 * is the disk's, not the doubled one.
 */
export function checkedVerdict(
  profile: LimitsProfile,
  conc: number,
  fsyncP99Ms: number,
  baselineP99: readonly number[],
  checkedP99: readonly number[],
  judgeability: Judgeability,
): DurableVerdict {
  const v = durableVerdict(profile, 'G0d', conc, 2 * fsyncP99Ms, baselineP99, checkedP99, judgeability);
  return { ...v, fsyncP99Ms };
}

/**
 * The exit code with the checked cell: under `board` its FAIL exits 1 like any
 * other cell's, and a refused run makes it invalid (`environmentExit`); under
 * `ci` it changes nothing.
 */
export function checkedExitCode<E extends number>(
  profile: LimitsProfile,
  others: E,
  verdicts: readonly DurableVerdict[],
  refused: boolean,
  environmentExit: number,
): number {
  if (profile === 'ci') return others;
  if (verdicts.some((v) => v.status === 'FAIL')) return 1;
  return others === 0 && refused ? environmentExit : others;
}
