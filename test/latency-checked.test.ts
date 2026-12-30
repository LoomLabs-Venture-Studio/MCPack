/**
 * The durable latency cell for checked answers (21C contracts §10): its limit,
 * verdict and place in the run order, the checks that it measured what it
 * says, and the judged path on a stubbed journal.
 */
import { mkdirSync, mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { startIssuerServer } from './support/identity-kit.js';
import type { IssuerServer } from './support/identity-kit.js';
import { assertChecked, checkedExitCode, checkedVerdict, makeCheckedDurable, watchJournal } from './harness/latency-checked.js';
import type { CheckedRun } from './harness/latency-checked.js';
import { durableSessionPlan } from './harness/latency-copies.js';
import { durableJudgeability, durableLimit } from './harness/latency-gated.js';
import { ENDPOINT, closedLoop, makeBare } from './harness/latency-variants.js';
import type { RawFs } from '../src/journal/fileops.js';

const FULL = durableJudgeability({ quick: false, references: [{ n: 1000 }, { n: 1000 }] });
const six = (x: number) => Array.from({ length: 6 }, () => x);

describe('the checked cell: limit, verdict and run order', () => {
  it('its limit is G0′d’s durable limit plus 2 × fsync_p99, and a p99 past it fails', () => {
    for (const profile of ['board', 'ci'] as const) {
      for (const conc of [1, 32]) {
        const limit = durableLimit(profile, 'G0d', conc, 2) + 2 * 2;
        const at = (extra: number) => checkedVerdict(profile, conc, 2, six(1), six(1 + limit + extra), FULL);
        expect(at(-0.001)).toMatchObject({ limitMs: limit, fsyncP99Ms: 2, status: 'PASS' });
        expect(at(0.001).status).toBe('FAIL');
      }
    }
    expect(checkedVerdict('board', 1, 2, six(1), six(2), FULL).limitMs).toBe(1 + 4 * 2);
  });

  it('a miss or a refused run changes the exit code under board only', () => {
    const miss = checkedVerdict('board', 1, 1, six(1), six(100), FULL);
    expect(checkedExitCode('board', 0, [miss], false, 4)).toBe(1);
    expect(checkedExitCode('board', 0, [], true, 4)).toBe(4);
    expect(checkedExitCode('board', 1, [], true, 4)).toBe(1);
    expect(checkedExitCode('ci', 0, [miss], true, 4)).toBe(0);
    expect(checkedExitCode('ci', 1, [], false, 4)).toBe(1);
  });

  it('it ends each row of its repetitions, and the other runs keep their order', () => {
    const base = durableSessionPlan({ reps: 15, conc: [1, 32], copies: true });
    const plan = durableSessionPlan({ reps: 15, conc: [1, 32], copies: true, checkedReps: [0, 3] });
    expect(plan.filter((s) => s.kind !== 'checked')).toEqual(base);
    expect(plan.filter((s) => s.kind === 'checked').map((s) => [s.rep, s.kind === 'checked' && s.conc])).toEqual([[0, 1], [0, 32], [3, 1], [3, 32]]);
    const order = (rep: number) => plan.filter((s) => s.rep === rep && 'conc' in s && s.conc === 1).map((s) => ('variant' in s ? s.variant : s.kind));
    expect(order(0)).toEqual(['B1', 'G0d', 'Gpd', 'two-copy', 'G0h']);
    expect(order(3)).toEqual(['G0h', 'two-copy', 'Gpd', 'G0d', 'B1']);
  });
});

describe('the checked cell: a run that did not measure it fails', () => {
  const good: CheckedRun = { responses: { checked: 10, unscreened: 0, withheldFailed: 0, withheldSlow: 0 }, calls: 10, watched: 4, early: 0 };

  it.each<[string, Partial<CheckedRun>, RegExp]>([
    ['sessions not in use', { responses: null }, /sessions were not in use/],
    ['a call the hook did not check', { responses: { ...good.responses!, checked: 9 } }, /checked 9 answers of 10/],
    ['a withheld answer', { responses: { ...good.responses!, withheldSlow: 1 } }, /withheld/],
    ['nothing compared with the journal', { watched: 0 }, /no answer was compared/],
    ['an answer before its session part was on disk', { early: 1 }, /1 of 4 answers came before/],
  ])('%s', (_name, change, message) => {
    expect(() => assertChecked({ ...good, ...change })).toThrow(message);
    expect(() => assertChecked(good)).not.toThrow();
  });

  it('only what an fsync of the journal covered counts as on disk', async () => {
    const inner = {
      open: async (path: string) => (path === 'journal' ? 1 : 2),
      close: async () => undefined,
      write: async (_fd: number, _b: Uint8Array, _o: number, length: number) => length,
      fsync: async () => undefined,
    } as unknown as RawFs;
    const watch = watchJournal(inner, 'journal');
    const fd = await watch.raw.open('journal', 'r+');
    const other = await watch.raw.open('other', 'r+');
    const text = Buffer.from('{"phase":"completed"}{"classes":["bench_data"]}');
    const put = (to: number) => watch.raw.write(to, text, 0, text.length, 0);
    await put(fd);
    await put(other);
    expect(watch.durable).toEqual({ completed: 0, session: false });
    await watch.raw.fsync(other);
    expect(watch.durable).toEqual({ completed: 0, session: false });
    await watch.raw.fsync(fd);
    expect(watch.durable).toEqual({ completed: 1, session: true });
  });
});

describe('the checked cell: in process, on a stubbed journal', () => {
  let issuers: IssuerServer;
  let root: string;
  beforeAll(async () => {
    issuers = await startIssuerServer();
    let tmpfs = false;
    try {
      tmpfs = statfsSync('/dev/shm').type === 0x01021994;
    } catch {
      // no /dev/shm
    }
    root = mkdtempSync(join(tmpfs ? '/dev/shm' : tmpdir(), 'mcpack-lc-'));
  });
  afterAll(async () => {
    await issuers.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('every answer is checked and waits for its batch, and a slow disk past the limit fails under board', async () => {
    const issuer = issuers.addIssuer('checked');
    const verifier = await createOidcVerifier({ issuers: [{ issuer: issuer.issuer, audiences: [ENDPOINT] }], allowInsecureLocalhost: true });
    const identity = { issuerUrl: issuer.issuer, verifier, token: issuer.mint({}, { aud: ENDPOINT, ttlSeconds: 600 }) };
    // F = 0.5 ms: the limit at N=1 is 1 + 4 × 0.5 = 3 ms; two fsyncs of 6 ms each are far past it.
    const b1: number[] = [];
    const checked: number[] = [];
    for (let rep = 0; rep < 6; rep++) {
      const bare = await makeBare('L1');
      try {
        b1.push((await closedLoop((i) => bare.call(i), 1, 20, 100)).p99);
      } finally {
        await bare.close();
      }
      const dir = join(root, `rep-${rep}`);
      mkdirSync(dir);
      const h = await makeCheckedDurable(identity, { dir, fsyncStubMs: 6, stubbedJournal: true }, 20);
      try {
        checked.push((await closedLoop((i) => h.call(i), 1, 20, 100)).p99);
        h.verify(120);
        // One flush before the tool and one before the answer.
        expect(h.journalMetrics()!.flushes).toBeGreaterThanOrEqual(240);
      } finally {
        await h.close();
      }
    }
    const v = checkedVerdict('board', 1, 0.5, b1, checked, FULL);
    expect(v.limitMs).toBe(3);
    expect(v.status).toBe('FAIL');
    expect(checkedExitCode('board', 0, [v], false, 4)).toBe(1);
  }, 120_000);
});
