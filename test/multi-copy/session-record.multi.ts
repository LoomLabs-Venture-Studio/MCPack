/**
 * One person's session, written by two copies in processes of their own (21C contracts §2.3).
 * Each change is read, joined and committed against the versions read, and tried again when the other copy was first,
 * as the gate will do it. Every order of the two copies' changes ends in the same record.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import type { SessionChange, SessionRecord } from '../../src/session/record.js';
import { CopyProcess, DIST } from '../support/copy-runner.js';

const T0 = Date.UTC(2026, 11, 9, 12);
type At = Partial<SessionChange> & { readonly tool: string; readonly at: number };
interface Found {
  readonly kind: string;
  readonly record?: SessionRecord;
}

const CHILD = String.raw`
import { createInterface } from 'node:readline';
const [dist, dir] = process.argv.slice(2);
const load = (path) => import(new URL(path, dist).href);
const { openJournalLocks } = await load('journal/locks.js');
const { prepareJournalDir } = await load('journal/dir.js');
const { createFileOps } = await load('journal/fileops.js');
const { createFileStateStore } = await load('journal/file-store.js');
const { validateRing } = await load('keys/provider.js');
const { joinSession, readSession, sessionNames } = await load('session/store.js');
const principal = validateRing({ active: { id: 'p1', key: new Uint8Array(32).fill(1) }, retired: [] }, 'principal', 'test');
const root = await prepareJournalDir(dir, { fileOps: createFileOps() });
const locks = await openJournalLocks(root, { probe: async () => 'blocked' });
const store = createFileStateStore({
  dir: root, fileOps: createFileOps(), locks, policyHash: 'sha384:' + 'b'.repeat(96), durableWaitTimeoutMs: 60000,
  setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
  identity: { generation: null, fingerprint: 'sha384:' + 'f'.repeat(96), manifest: null, mode: 'enforce' },
});
await store.open();
const ops = {
  async join({ person, changes }) {
    let lost = 0;
    for (const { at, ...change } of changes) {
      for (;;) {
        const read = await readSession(store, sessionNames(principal, person), { now: () => at });
        if (read.kind !== 'read') throw new Error(read.problem);
        const committed = await store.commit({ expect: read.versions, put: joinSession(read, change).put });
        if (committed.ok) break;
        if (!committed.conflict.startsWith('version:')) throw new Error(committed.conflict);
        lost += 1;
      }
    }
    return lost;
  },
  read: ({ person, at }) => readSession(store, sessionNames(principal, person), { now: () => at }),
  async close() {
    await store.close();
    setImmediate(() => process.exit(0));
  },
};
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, op, ...args } = JSON.parse(line);
  Promise.resolve(ops[op](args)).then(
    (value) => process.stdout.write(JSON.stringify({ id, ok: true, value }) + '\n'),
    (error) => process.stdout.write(JSON.stringify({ id, ok: false, error: String(error) }) + '\n'),
  );
});
process.stdout.write(JSON.stringify({ ready: true, writer: store.writerNumber, pid: process.pid }) + '\n');
`;

const procs: CopyProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function twoCopies(): Promise<[CopyProcess, CopyProcess]> {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-sr-'));
  roots.push(root);
  const script = join(root, 'copy.mjs');
  writeFileSync(script, CHILD);
  const start = async (): Promise<CopyProcess> => {
    const proc = await CopyProcess.attach(spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, pathToFileURL(DIST).href, join(root, 'journal')], { stdio: ['pipe', 'pipe', 'pipe'] }));
    procs.push(proc);
    return proc;
  };
  const a = await start();
  return [a, await start()];
}

/** `n` changes of one copy: a tool of its own each, and classes, scores and marks that both copies name. */
const changesOf = (copy: 'a' | 'b', n: number): At[] =>
  Array.from({ length: n }, (_, i) => ({
    at: T0 + (copy === 'a' ? i : n - i) * 1_000,
    tool: `${copy}_${String(i).padStart(2, '0')}`,
    classes: [`class_${i % 7}`],
    scores: { [`risk_${i % 5}`]: copy === 'a' ? i : 2 * i, [`${copy}_only`]: 1 + i },
    ...(i % 4 === 0 ? { unscreened: copy === 'a' ? 'response_error' : 'response_timeout' } : {}),
  }));

it('the changes of two copies end in the same record: one copy first, the other first, and both at once', async () => {
  const [a, b] = await twoCopies();
  const [ofA, ofB] = [changesOf('a', 20), changesOf('b', 20)];
  const recordOf = async (person: string): Promise<SessionRecord> => (await b.request<Found>('read', { person, at: T0 })).record!;
  await a.request('join', { person: 'ab', changes: ofA });
  await b.request('join', { person: 'ab', changes: ofB });
  await b.request('join', { person: 'ba', changes: ofB });
  await a.request('join', { person: 'ba', changes: ofA });
  const want = await recordOf('ab');
  expect(want).toMatchObject({
    startedAt: T0,
    lastActivity: T0 + 20_000,
    tools: [...ofA, ...ofB].map(({ tool }) => tool).sort(),
    classes: Array.from({ length: 7 }, (_, i) => `class_${i}`),
    scores: { a_only: 20, b_only: 20, risk_0: 30, risk_1: 32, risk_2: 34, risk_3: 36, risk_4: 38 },
    toolsFull: false,
  });
  expect(await recordOf('ba')).toEqual(want);
  // Both at once, until one of them was too late at least once and read again.
  for (let round = 0, lost = 0; lost === 0; round += 1) {
    const person = `both-${round}`;
    const [lostA, lostB] = await Promise.all([a.request<number>('join', { person, changes: ofA }), b.request<number>('join', { person, changes: ofB })]);
    expect(await recordOf(person)).toEqual(want);
    lost = lostA + lostB;
  }
});

it('more names than fit: the flags are the same in both orders, and which names are kept is not', async () => {
  const [a, b] = await twoCopies();
  const [ofA, ofB] = [changesOf('a', 40), changesOf('b', 40)];
  await a.request('join', { person: 'ab', changes: ofA });
  await b.request('join', { person: 'ab', changes: ofB });
  await b.request('join', { person: 'ba', changes: ofB });
  await a.request('join', { person: 'ba', changes: ofA });
  const [ab, ba] = await Promise.all(['ab', 'ba'].map(async (person) => (await a.request<Found>('read', { person, at: T0 })).record!));
  const first = (record: SessionRecord): number => record.tools.filter((tool) => tool.startsWith('a_')).length;
  expect([ab!, ba!].map((record) => [record.toolsFull, record.tools.length, first(record)])).toEqual([[true, 64, 40], [true, 64, 24]]);
  expect({ ...ba!, tools: [] }).toEqual({ ...ab!, tools: [] });
});
