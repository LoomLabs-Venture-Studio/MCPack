/**
 * The duty review's findings on evidence shipping, checkpoints and the
 * approver socket, across real copies (plan 19-12; ADR-001 §4.7 item 8;
 * review items I-5, I-7, I-9):
 *
 * - T3d (I-5): two copies with `config.evidence.sink = fileEvidenceSink({ dir })`.
 *   The drain duty's holder is paused (`SIGSTOP`) with evidence it hasn't
 *   sent yet; the other copy takes the duty over; the paused copy resumes and
 *   sends before it notices. The sink's files hold each record once, in
 *   order, and verify.
 * - I-9: a copy whose startup extend of the checkpoint store is slow holds
 *   the drain duty's lock meanwhile, and writes the duty's heartbeat; a copy
 *   started beside it takes nothing over.
 * - I-7: two processes bind the listener duty's socket at the same moment,
 *   many times; the one whose socket was replaced stops, and the other's
 *   socket stays in place and answers.
 *
 * The copies run shortened duty timings (heartbeat 100 ms, liveness 1.5 s,
 * retry 500 ms unless a test says otherwise). Children run the built package
 * (`dist/`): `npm run build` first. A copy is paused only while a lock helper
 * holds the journal's write lock (`stopOutsideWriteLock`, 21A-fix6), so it
 * never keeps that lock while paused.
 */
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeApproverSocket } from '../../src/approver/listener.js';
import { verifyEvidenceChain } from '../../src/evidence/verify.js';
import { heartbeatFile } from '../../src/journal/duties.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import type { MCPackMetrics } from '../../src/metrics.js';
import type { EvidenceRecord } from '../../src/state/store.js';
import { CopyProcess, DIST, stopOutsideWriteLock } from '../support/copy-runner.js';
import { completeLines } from '../support/complete-lines.js';

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill('SIGCONT');
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-rv-'));
  roots.push(dir);
  return dir;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What each copy reports. */
type Metrics = { readonly duties: NonNullable<MCPackMetrics['duties']>; readonly evidence: NonNullable<MCPackMetrics['evidence']> };

// ─── A copy of a small deployment: one tool, a sink chosen per copy ─────────────

const COPY_CHILD = String.raw`
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const opt = JSON.parse(process.argv[3]);
const load = (path) => import(new URL(path, cfg.dist).href);
const { assemble, startAssembled } = await load('serve.js');
const { createBuildBackend } = await load('backend.js');
const { loadManifest, manifestToolEntry } = await load('manifest/manifest.js');
const { fileEvidenceSink } = await load('evidence/file-sink.js');

const tools = [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, handler: async () => 'pong' }];
const rulebook = { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'approver', planCaps: {} };
const generation = opt.generation ?? 1;
const manifestFile = cfg.root + '/manifest-' + generation + '.json';
const temp = manifestFile + '.' + process.pid;
writeFileSync(temp, JSON.stringify({
  mcpackManifest: 1, deployment: { id: 'review', generation }, evidence: { profile: 'facts' }, hooks: {}, rulebook,
  tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
}), { mode: 0o600 });
renameSync(temp, manifestFile);
const keyOf = (id) => ({ active: { id, key: Buffer.from(cfg.keys[id], 'base64url') } });
// The sinks: 'file' is the reference file sink, configured; 'slow' keeps checkpoints whose first append (startup's
// extend) waits appendDelayMs, after writing the marker file; 'plain' acknowledges everything and keeps none.
let sink;
if (opt.sink === 'file') {
  sink = fileEvidenceSink({ dir: cfg.evidenceDir });
} else if (opt.sink === 'slow') {
  const file = fileEvidenceSink({ dir: cfg.evidenceDir });
  let first = true;
  sink = {
    name: 'slow',
    destination: file.destination,
    write: (batch, signal) => file.write(batch, signal),
    close: () => file.close(),
    checkpoints: {
      location: 'local',
      destination: file.checkpoints.destination,
      latest: (signal) => file.checkpoints.latest(signal),
      append: async (cp, signal) => {
        if (first) {
          first = false;
          writeFileSync(opt.marker, String(process.pid));
          await new Promise((resolve) => setTimeout(resolve, opt.appendDelayMs));
        }
        return file.checkpoints.append(cp, signal);
      },
    },
  };
} else {
  sink = { name: 'plain', destination: 'memory:plain', write: async (batch) => ({ ackedThroughSeq: batch[batch.length - 1].evidenceSeq }), close: async () => undefined };
}
let started;
try {
  const assembled = assemble(
    {
      roles: { agent: { tools: '*' }, approver: { tools: '*' } },
      defaultRole: 'agent',
      keys: { request: keyOf('r1'), requestState: keyOf('s1'), content: keyOf('c1'), webhook: keyOf('w1'), principal: keyOf('p1') },
      manifest: { file: manifestFile, hash: loadManifest(manifestFile).hash },
      journal: { dir: cfg.journalDir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
      evidence: { sink, ...(opt.enableAtSeq === undefined ? {} : { enableCheckpointsAtSeq: opt.enableAtSeq }) },
    },
    {
      ...createBuildBackend(tools),
      serverInfo: { name: 'review', version: '1.0.0' },
      journalIo: { allowTmpfsForTests: true, compactionTimers: false, duties: { heartbeatMs: 100, livenessMs: 1500, retryMs: opt.retryMs ?? 500 } },
      evidenceIo: { drainDelayMs: 1, drainPollMs: 50, drainIntervalMs: opt.drainIntervalMs ?? 0, drainBackoffMs: { min: 20, max: 200 } },
    },
  );
  started = await startAssembled(assembled);
} catch (error) {
  process.stderr.write(String(error?.message ?? error) + '\n');
  process.exit(1);
}
const signal = new AbortController().signal;
const ops = {
  ping: async () => ((await started.gate.callTool(started.stdioPrincipal, 'ping', {}, signal)).isError === true ? 'refused' : 'pong'),
  metrics: async () => {
    const all = started.handle.metrics();
    return { duties: all.duties, evidence: all.evidence };
  },
  close: async () => {
    started.handle.destroy();
    await started.journal.close();
    return true;
  },
};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, op, ...args } = JSON.parse(line);
  try {
    send({ id, ok: true, value: (await ops[op](args)) ?? null });
    if (op === 'close') process.exit(0);
  } catch (error) {
    send({ id, ok: false, error: String(error?.message ?? error) });
  }
});
send({ ready: true, writer: started.journal.store().writerNumber, pid: process.pid });
`;

/** One copy's choices. */
interface CopyChoice {
  readonly sink: 'file' | 'slow' | 'plain';
  readonly retryMs?: number;
  readonly drainIntervalMs?: number;
  readonly enableAtSeq?: number;
  readonly marker?: string;
  readonly appendDelayMs?: number;
  /** The manifest's generation (21A-03: copies of one generation agree on their sink). Default 1. */
  readonly generation?: number;
}

interface Deployment {
  readonly root: string;
  readonly journalDir: string;
  readonly evidenceDir: string;
  start(choice: CopyChoice): Promise<CopyProcess>;
}

function spawnChild(args: readonly string[]): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  return child;
}

function deployment(): Deployment {
  if (!existsSync(join(DIST, 'serve.js'))) throw new Error('evidence-review: no dist/ build; run npm run build first.');
  const dir = root();
  const script = join(dir, 'copy.mjs');
  writeFileSync(script, COPY_CHILD);
  const keys = Object.fromEntries(['r1', 's1', 'c1', 'w1', 'p1'].map((id) => [id, randomBytes(32).toString('base64url')]));
  const d = { root: dir, journalDir: join(dir, 'journal'), evidenceDir: join(dir, 'evidence') };
  const configFile = join(dir, 'copies.json');
  writeFileSync(configFile, JSON.stringify({ dist: pathToFileURL(DIST).href, ...d, keys }));
  return { ...d, start: (choice) => CopyProcess.attach(spawnChild([script, configFile, JSON.stringify(choice)])) };
}

const metrics = (proc: CopyProcess): Promise<Metrics> => proc.request<Metrics>('metrics');

/** Every evidence record the sink's files hold, in file and line order. */
function sinkSeqs(dir: string): number[] {
  return sinkRecords(dir).map((r) => r.evidenceSeq);
}

function sinkRecords(dir: string): EvidenceRecord[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith('evidence-'))
    .sort()
    .flatMap((name) => completeLines(readFileSync(join(dir, name), 'utf8')))
    .map((line) => JSON.parse(line) as EvidenceRecord);
}

/** Waits until `proc`'s sink acknowledged every evidence record it has read. */
async function drained(proc: CopyProcess): Promise<Metrics> {
  let last!: Metrics;
  await vi.waitFor(
    async () => {
      last = await metrics(proc);
      expect(last.evidence.ackedThroughEvidenceSeq).toBe(last.evidence.headEvidenceSeq);
    },
    { timeout: 20_000, interval: 50 },
  );
  return last;
}

describe('the review findings across real copies: evidence, checkpoints, the approver socket', () => {
  it('T3d (I-5): a configured fileEvidenceSink; a paused drain holder resumes after a takeover and sends: no line is written twice', async () => {
    const d = deployment();
    // A holds every duty. Its retry is far off, so after SIGCONT it believes it holds the drain duty for a while;
    // its sends are paced 5 s apart, so the second ping's records are still unsent when it is paused.
    const a = await d.start({ sink: 'file', retryMs: 30_000, drainIntervalMs: 5_000 });
    const b = await d.start({ sink: 'file' });
    expect((await metrics(a)).duties.drain.held).toBe(true);
    expect((await metrics(b)).duties.drain.held).toBe(false);
    const startHead = (await metrics(a)).evidence.headEvidenceSeq;
    await a.request('ping');
    // `headEvidenceSeq` is what A's drain has measured: wait until it has measured the ping before "drained".
    await vi.waitFor(async () => expect((await metrics(a)).evidence.headEvidenceSeq).toBeGreaterThan(startHead), { timeout: 20_000, interval: 50 });
    const before = await drained(a);
    await a.request('ping');
    await sleep(200);
    await stopOutsideWriteLock(a, d);
    // B takes the drain duty over (A's heartbeat is still); A keeps its lock. Without the fix B sends at once.
    await vi.waitFor(async () => expect((await metrics(b)).duties.drain.held).toBe(true), { timeout: 20_000, interval: 50 });
    await sleep(1_000);
    a.signal('SIGCONT');
    // A sends its unsent records once its pacing allows, before its next retry.
    await vi.waitFor(async () => expect((await metrics(a)).evidence.sinkWrites).toBeGreaterThan(before.evidence.sinkWrites), { timeout: 20_000, interval: 50 });
    await sleep(300);
    const seqs = sinkSeqs(d.evidenceDir);
    expect(seqs.filter((seq, i) => seqs.indexOf(seq) !== i)).toEqual([]);
    // A stops; B takes the lock, reads the files again and sends the rest: every record once, in order, verified.
    await a.close();
    const end = await drained(b);
    // Every record once, in order, from 1: at least what B had read (a record landing after that read may follow it).
    const records = sinkRecords(d.evidenceDir);
    expect(records.map((r) => r.evidenceSeq)).toEqual(Array.from({ length: records.length }, (_, i) => i + 1));
    expect(records.length).toBeGreaterThanOrEqual(end.evidence.headEvidenceSeq);
    expect(verifyEvidenceChain(records, { setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } }).ok).toBe(true);
    await b.close();
  });

  it("I-9: a copy whose startup extend of the checkpoint store is slow keeps the drain duty's heartbeat; a copy started beside it takes nothing over", async () => {
    const d = deployment();
    // An earlier copy leaves the drain duty's heartbeat behind, old once the liveness timeout has passed.
    const earlier = await d.start({ sink: 'plain' });
    await earlier.request('ping');
    await earlier.close();
    const head = (await inspectJournal(join(d.journalDir, 'journal'), createFileOps())).headSeq;
    await sleep(1_600);
    // Checkpoints enabled now (CK-3): A's startup appends the journal's first checkpoint, slowly, under the drain lock.
    const marker = join(d.root, 'extending');
    // Enabling checkpoints changes the sink, so the fingerprint: generation 2 (21A-03), for A and for B beside it.
    const starting = d.start({ sink: 'slow', generation: 2, enableAtSeq: head, marker, appendDelayMs: 6_000 });
    // Awaited below; a test that fails first kills A, and its start is then no unhandled rejection.
    starting.catch(() => undefined);
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 20_000, interval: 20 });
    const beat = heartbeatFile(d.journalDir, 'drain');
    const first = statSync(beat).mtimeMs;
    // B starts while A extends: it finds the drain duty's lock busy. Its sink is A's (one generation shares one
    // sink and one checkpoint chain), but its own extend isn't slow.
    const headNow = (await inspectJournal(join(d.journalDir, 'journal'), createFileOps())).headSeq;
    const b = await d.start({ sink: 'slow', generation: 2, enableAtSeq: headNow, marker: join(d.root, 'extending-b'), appendDelayMs: 0 });
    expect(statSync(beat).mtimeMs).toBeGreaterThan(first);
    const a = await starting;
    // A few of B's retries after A's extend ended.
    await sleep(1_500);
    const [ma, mb] = await Promise.all([metrics(a), metrics(b)]);
    expect(mb.duties.drain.takeovers).toBe(0);
    expect(ma.duties.drain.takeovers).toBe(0);
    expect(ma.duties.drain.held !== mb.duties.drain.held).toBe(true);
    await Promise.all([a.close(), b.close()]);
  });

  it("I-7: two processes bind the listener's socket at once, 40 times: the one replaced stops, and the other's socket stays and answers", async () => {
    const dir = root();
    const path = join(dir, 'approver', 'approver.sock');
    mkdirSync(join(dir, 'approver'), { mode: 0o700 });
    const script = join(dir, 'listener.mjs');
    writeFileSync(script, LISTENER_CHILD);
    const [a, b] = await Promise.all([0, 1].map(() => CopyProcess.attach(spawnChild([script, pathToFileURL(DIST).href, path]))));
    type Bound = { readonly ino: number | null; readonly active: boolean };
    let both = 0;
    const removed: number[] = [];
    for (let trial = 0; trial < 40; trial += 1) {
      const at = Date.now() + 150;
      const [ba, bb] = await Promise.all([a!.request<Bound>('bind', { at }), b!.request<Bound>('bind', { at })]);
      const here = lstatSync(path, { throwIfNoEntry: false })?.ino;
      if (ba.ino !== null && bb.ino !== null && (here === ba.ino || here === bb.ino)) {
        both += 1;
        const [loser, winner] = here === ba.ino ? [b!, ba.ino] : [a!, bb.ino];
        await loser.request('stop');
        if (lstatSync(path, { throwIfNoEntry: false })?.ino !== winner || (await probeApproverSocket(path, 1_000)) !== 'alive') removed.push(trial);
      }
      await Promise.all([a!.request('stop'), b!.request('stop')]);
    }
    expect(removed).toEqual([]);
    // The race was run: in most trials both copies bound.
    expect(both).toBeGreaterThanOrEqual(10);
    await Promise.all([a!.close(), b!.close()]);
  });
});

// ─── A listener duty holder of its own (I-7) ───────────────────────────────────

const LISTENER_CHILD = String.raw`
import { lstatSync, promises as fsp } from 'node:fs';
import { createInterface } from 'node:readline';
const [dist, socketPath] = process.argv.slice(2);
const { startApproverListenerDuty } = await import(new URL('approver/listener.js', dist).href);
// The test's view of which copy's socket is where: the inode of the temporary socket each bind renames into place.
let renamed = null;
const rename = fsp.rename.bind(fsp);
fsp.rename = async (from, to) => {
  renamed = lstatSync(from).ino;
  return rename(from, to);
};
const queue = {
  list: async () => ({ holds: [] }), get: async () => undefined, decide: async () => ({ ok: false, reason: 'not_found' }),
  deadLetters: async () => ({ items: [] }), deadLetter: async () => undefined, act: async () => ({ ok: false, reason: 'not_found' }),
};
// This copy holds the listener duty throughout: the race is between two holders (a takeover's overlap).
const handle = Object.freeze({ name: 'listener', held: true, lockHeld: true, epoch: 1, takeovers: 0, fence: () => null });
let work;
const listener = await startApproverListenerDuty(
  { queue, authenticate: async () => { throw new Error('no'); }, defaultSocketPath: socketPath },
  { register: (w) => ((work = w), handle), unregister: async () => undefined },
  undefined,
  { healthTimeoutMs: 1000, log: () => undefined },
);
const ops = {
  bind: async ({ at }) => {
    renamed = null;
    const wait = at - Date.now();
    if (wait > 5) await new Promise((resolve) => setTimeout(resolve, wait - 5));
    while (Date.now() < at) {
      // Both copies start binding at the same moment.
    }
    await work.start(handle);
    return { ino: renamed, active: listener.active };
  },
  stop: async () => {
    await work.stop('lost');
    return true;
  },
  close: async () => true,
};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, op, ...args } = JSON.parse(line);
  try {
    send({ id, ok: true, value: (await ops[op](args)) ?? null });
    if (op === 'close') process.exit(0);
  } catch (error) {
    send({ id, ok: false, error: String(error?.message ?? error) });
  }
});
send({ ready: true, pid: process.pid });
`;
