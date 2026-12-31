/**
 * `handle.destroy()` across real copies (plan 20-11a Task 3; draft §5.1
 * steps 1, 5 and 6):
 *
 * - Copy A holds all five duties and runs `await handle.destroy()` with
 *   evidence its paced drain hasn't sent. Step 1 gives up the listener,
 *   events, sweep and compaction duties at once, and copy B takes them while
 *   A's final drain is still writing. A keeps the drain duty until its final
 *   drain committed its position and its drain stopped (step 6): B takes the
 *   drain duty only after that commit, in the journal's order.
 * - The sink holds every evidence record through the target once, with no
 *   gap; `verifyEvidenceChain` passes; B's first write starts right after
 *   A's position.
 *
 * The copies run shortened duty timings (heartbeat 100 ms, liveness 1.5 s,
 * retry 200 ms). Children run the built package (`dist/`): `npm run build`
 * first.
 */
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SINK_POSITION_KEY } from '../../src/evidence/drain.js';
import { verifyEvidenceChain } from '../../src/evidence/verify.js';
import { DUTY_NAMES, dutyKey } from '../../src/journal/duties.js';
import type { DutyName } from '../../src/journal/duties.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import type { MCPackMetrics } from '../../src/metrics.js';
import type { EvidenceRecord } from '../../src/state/store.js';
import { CopyProcess, DIST } from '../support/copy-runner.js';
import { completeLines } from '../support/complete-lines.js';
import { HEALTHY_IO_SOURCE } from '../support/enforce.js';
import { MEMORY_KEYS_SOURCE } from '../support/memory-keys.js';

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** What each copy reports. */
type Metrics = { readonly duties: NonNullable<MCPackMetrics['duties']>; readonly evidence: NonNullable<MCPackMetrics['evidence']> };

// ─── A copy: one tool, every duty, a sink that logs its writes ──────────────────

const COPY_CHILD = String.raw`
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const opt = JSON.parse(process.argv[3]);
const load = (path) => import(new URL(path, cfg.dist).href);
const { assemble, servingSurface, startAssembled } = await load('serve.js');
const { createBuildBackend } = await load('backend.js');
const { loadManifest, manifestToolEntry } = await load('manifest/manifest.js');
const { fileEvidenceSink } = await load('evidence/file-sink.js');

const tools = [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, handler: async () => 'pong' }];
const rulebook = { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'finance', planCaps: {} };
const manifestFile = cfg.root + '/manifest.json';
const temp = manifestFile + '.' + process.pid;
writeFileSync(temp, JSON.stringify({
  mcpackManifest: 1, deployment: { id: 'destroy', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook,
  tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
}), { mode: 0o600 });
renameSync(temp, manifestFile);
const keyOf = (id) => ({ active: { id, key: Buffer.from(cfg.keys[id], 'base64url') } });
// The reference file sink, each write logged once acknowledged (which copy, the first and last evidenceSeq); a copy
// may make its writes slow.
const file = fileEvidenceSink({ dir: cfg.evidenceDir });
const sink = {
  name: 'logged',
  destination: file.destination,
  write: async (batch, signal) => {
    if (opt.writeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, opt.writeDelayMs));
    const ack = await file.write(batch, signal);
    appendFileSync(cfg.root + '/writes.jsonl', JSON.stringify({ pid: process.pid, first: batch[0].evidenceSeq, last: batch[batch.length - 1].evidenceSeq }) + '\n');
    return ack;
  },
  close: () => file.close(),
  checkpoints: file.checkpoints,
};
const holdEvents = {
  subscribers: [{ name: 'fin', scope: { tenant: 'local', roles: ['finance'] }, deliver: async ({ events }) => ({ ackedThroughSeq: events.length === 0 ? 0 : events[events.length - 1].seq }) }],
};
// B-21A-4 (21A-11), 21A-20: an enforcing copy has no developer approver, and a watch copy's listener never listens. A
// separate approver presents the token at the approver API: a verifier that knows only it gives the verified subject
// 'fin-approver' (role finance through the role mapping); the stdio caller is the agent, a static principal.
const approverToken = readFileSync(cfg.tokenFile, 'utf8').trim();
const approverIssuer = 'https://approver-issuer.test';
const approverAudience = 'https://approver.test/v0';
const identity = {
  issuers: [{ issuer: approverIssuer, namespace: 'local', tenant: 'single', person: { claim: 'oid' } }],
  resources: { approver: approverAudience },
  verifier: {
    verifyAccessToken: async (token) => {
      if (token !== approverToken) throw new Error('not the approver token');
      return {
        token, clientId: 'fin-approver-app', scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600, resource: new URL(approverAudience),
        extra: { iss: approverIssuer, aud: approverAudience, sub: 'fin-approver', claims: { oid: 'fin-approver' } },
      };
    },
  },
  static: { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: JSON.stringify(['static', 'stdio']), role: 'agent' },
};
const enforceConfig = {
  launcher: { wrapper: '/opt/mcpack-test/launch', cwd: '/opt/mcpack-test', command: ['/usr/bin/node', '/opt/mcpack-test/server.js'], env: { PATH: '/usr/bin:/bin', HOME: '/var/lib/mcpack-test' } },
  declaration: { noAgentRunsAsGateUser: true, agentCannotBecomeGateUser: true, startedOnlyThroughLauncher: true, toolsCannotActAsGateUser: true, approvalsFromElsewhere: true, noSecretReadableFromDisk: true },
};
let started;
try {
  const assembled = assemble(
    {
      roles: { agent: { tools: '*' }, finance: { tools: '*' } },
      identity,
      roleMapping: [{ when: { issuer: approverIssuer, subject: 'fin-approver' }, role: 'finance' }],
      keys: ${MEMORY_KEYS_SOURCE}({ request: keyOf('r1'), requestState: keyOf('s1'), content: keyOf('c1'), webhook: keyOf('w1'), principal: keyOf('p1') }),
      manifest: { file: manifestFile, hash: loadManifest(manifestFile).hash },
      journal: { dir: cfg.journalDir, fsyncProbe: 'off' },
      evidence: { sink },
      holdEvents,
      enforce: enforceConfig,
    },
    {
      ...createBuildBackend(tools),
      serverInfo: { name: 'destroy', version: '1.0.0' },
      enforceIo: ${HEALTHY_IO_SOURCE},
      journalIo: { allowTmpfsForTests: true, compactionTimers: false, duties: { heartbeatMs: 100, livenessMs: 1500, retryMs: 200 } },
      evidenceIo: { drainDelayMs: 1, drainPollMs: 50, drainIntervalMs: opt.drainIntervalMs ?? 0, drainBackoffMs: { min: 20, max: 200 } },
    },
  );
  started = await startAssembled(assembled);
} catch (error) {
  process.stderr.write(String(error?.message ?? error) + '\n');
  process.exit(1);
}
const surface = servingSurface(started);
const signal = new AbortController().signal;
const ops = {
  ping: async () => ((await started.gate.callTool(started.stdioPrincipal, 'ping', {}, signal)).isError === true ? 'refused' : 'pong'),
  // The completed records of this copy's calls ride its next flush: on disk now.
  flush: () => started.journal.store().flush(),
  listen: async () => {
    await surface.createApproverListener();
    return true;
  },
  metrics: async () => {
    const all = started.handle.metrics();
    return { duties: all.duties, evidence: all.evidence };
  },
  // The default bound (5,000 ms); the time it took, on the steady clock.
  destroy: async () => {
    const t0 = performance.now();
    await started.handle.destroy();
    return { took: performance.now() - t0 };
  },
  close: async () => {
    await started.handle.destroy();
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
  /** Every sink write waits this long first. Default 0. */
  readonly writeDelayMs?: number;
  /** The drain's pacing. Default 0. */
  readonly drainIntervalMs?: number;
}

interface Deployment {
  readonly root: string;
  readonly journalDir: string;
  readonly evidenceDir: string;
  start(choice: CopyChoice): Promise<CopyProcess>;
}

function deployment(): Deployment {
  if (!existsSync(join(DIST, 'serve.js'))) throw new Error('destroy.multi: no dist/ build; run npm run build first.');
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-ds-'));
  roots.push(dir);
  const script = join(dir, 'copy.mjs');
  writeFileSync(script, COPY_CHILD);
  const tokenFile = join(dir, 'approver.token');
  writeFileSync(tokenFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 });
  const keys = Object.fromEntries(['r1', 's1', 'c1', 'w1', 'p1'].map((id) => [id, randomBytes(32).toString('base64url')]));
  const d = { root: dir, journalDir: join(dir, 'journal'), evidenceDir: join(dir, 'evidence') };
  const configFile = join(dir, 'copies.json');
  writeFileSync(configFile, JSON.stringify({ dist: pathToFileURL(DIST).href, ...d, keys, tokenFile }));
  return {
    ...d,
    start: (choice) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, configFile, JSON.stringify(choice)], { stdio: ['pipe', 'pipe', 'pipe'] });
      children.push(child);
      return CopyProcess.attach(child);
    },
  };
}

const metrics = (proc: CopyProcess): Promise<Metrics> => proc.request<Metrics>('metrics');

const OTHER_FOUR: readonly DutyName[] = ['listener', 'events', 'sweep', 'compaction'];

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

function sinkRecords(dir: string): EvidenceRecord[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith('evidence-'))
    .sort()
    .flatMap((name) => completeLines(readFileSync(join(dir, name), 'utf8')))
    .map((line) => JSON.parse(line) as EvidenceRecord);
}

/** The sink writes both copies logged, in the order they were acknowledged. */
function writes(root: string): { readonly pid: number; readonly first: number; readonly last: number }[] {
  return completeLines(readFileSync(join(root, 'writes.jsonl'), 'utf8'))
    .map((line) => JSON.parse(line) as { pid: number; first: number; last: number });
}

/** In the journal's order: each state record of the drain's position and of the duty epochs, with its writer. */
async function journalOrder(journalDir: string): Promise<{ readonly seq: number; readonly writer: number; readonly key: string; readonly value: unknown }[]> {
  const keys = new Set<string>([SINK_POSITION_KEY, ...DUTY_NAMES.map(dutyKey)]);
  const found: { seq: number; writer: number; key: string; value: unknown }[] = [];
  const report = await inspectJournal(join(journalDir, 'journal'), createFileOps(), {
    onBatch: (b) => {
      for (const r of b.records) if (r.kind === 'state' && keys.has(r.key)) found.push({ seq: r.seq, writer: b.header.writer, key: r.key, value: r.value });
    },
  });
  expect(report.damage).toBeNull();
  return found;
}

describe('20-11a: destroy() across real copies', () => {
  it("A holds every duty and destroy()s: B takes the other four while A's final drain writes, and the drain duty only after its last commit; the sink holds every record once, B sending from A's position", async () => {
    const d = deployment();
    // A sends at most once a minute, each write taking 1.5 s: its final drain has work, and takes a while.
    const a = await d.start({ drainIntervalMs: 60_000, writeDelayMs: 1_500 });
    await a.request('listen');
    await vi.waitFor(
      async () => {
        const now = await metrics(a);
        expect(DUTY_NAMES.filter((name) => !now.duties[name].held)).toEqual([]);
      },
      { timeout: 20_000, interval: 50 },
    );
    const b = await d.start({});
    await b.request('listen');
    const before = await metrics(b);
    expect(DUTY_NAMES.filter((name) => before.duties[name].held)).toEqual([]);

    // A's first write goes out; the records after it wait for A's pacing.
    await a.request('ping');
    await vi.waitFor(async () => expect((await metrics(a)).evidence.sinkWrites).toBe(1), { timeout: 20_000, interval: 50 });
    for (let n = 0; n < 3; n += 1) {
      expect(await a.request('ping')).toBe('pong');
      expect(await b.request('ping')).toBe('pong');
    }
    await b.request('flush');
    const unsent = await metrics(a);
    expect(unsent.evidence.ackedThroughEvidenceSeq).toBeLessThan(unsent.evidence.headEvidenceSeq);
    const epochsA = unsent.duties;

    // A's shutdown, with the default bound. B takes the other four duties while A's final drain is writing.
    const destroying = a.request<{ took: number }>('destroy');
    let last!: Metrics;
    await vi.waitFor(
      async () => {
        last = await metrics(b);
        expect(OTHER_FOUR.filter((name) => !last.duties[name].held)).toEqual([]);
      },
      { timeout: 20_000, interval: 20 },
    );
    expect(last.duties.drain.held).toBe(false);
    const { took } = await destroying;
    // The final drain's one write (1.5 s), well within the 5,000 ms bound and the journal's own.
    expect(took).toBeGreaterThanOrEqual(1_400);
    expect(took).toBeLessThan(5_000 + 2_000);
    // A's metrics keep their last values: every duty given up, the epochs as they were.
    const after = await metrics(a);
    for (const name of DUTY_NAMES) {
      expect(after.duties[name].held).toBe(false);
      expect(after.duties[name].epoch).toBe(epochsA[name].epoch);
    }

    // B takes the drain duty, and sends from A's position.
    await vi.waitFor(async () => expect((await metrics(b)).duties.drain.held).toBe(true), { timeout: 20_000, interval: 20 });
    expect(await b.request('ping')).toBe('pong');
    await b.request('flush');
    // `headEvidenceSeq` is what B's drain has measured, not the journal's head: right after the ping it may still
    // be A's acknowledged position, with nothing left to send. So first wait until B has measured past that.
    await vi.waitFor(
      async () => expect((await metrics(b)).evidence.headEvidenceSeq).toBeGreaterThan(after.evidence.ackedThroughEvidenceSeq),
      { timeout: 20_000, interval: 20 },
    );
    const end = await drained(b);

    // The journal's order: A's last position commit, its value the target; B's epoch records for the other four
    // before it, and B's drain epoch after it.
    const order = await journalOrder(d.journalDir);
    const positions = order.filter((r) => r.key === SINK_POSITION_KEY && r.writer === a.writer);
    const finalPosition = positions.at(-1)!;
    const target = (finalPosition.value as { evidenceSeq: number }).evidenceSeq;
    // Everything A had read when it was asked to stop, B's flushed records too, and nothing B wrote later.
    expect(target).toBeGreaterThanOrEqual(unsent.evidence.headEvidenceSeq);
    expect(after.evidence.ackedThroughEvidenceSeq).toBe(target);
    expect(end.evidence.headEvidenceSeq).toBeGreaterThan(target);
    const takenByB = (name: DutyName): number => order.find((r) => r.key === dutyKey(name) && r.writer === b.writer)!.seq;
    for (const name of OTHER_FOUR) expect(takenByB(name)).toBeLessThan(finalPosition.seq);
    expect(takenByB('drain')).toBeGreaterThan(finalPosition.seq);

    // A's writes end at the target; B's first starts right after it; every write follows the one before.
    const logged = writes(d.root);
    const byA = logged.filter((w) => w.pid === a.pid);
    const byB = logged.filter((w) => w.pid === b.pid);
    expect(byA.at(-1)!.last).toBe(target);
    expect(byB[0]!.first).toBe(target + 1);
    expect(logged.map((w) => w.first)).toEqual([1, ...logged.slice(0, -1).map((w) => w.last + 1)]);

    // The sink holds every record once, from 1, in order: at least through B's head (a record landing after B's read
    // may follow it); the chain verifies.
    const records = sinkRecords(d.evidenceDir);
    expect(records.map((r) => r.evidenceSeq)).toEqual(Array.from({ length: records.length }, (_, i) => i + 1));
    expect(records.length).toBeGreaterThanOrEqual(end.evidence.headEvidenceSeq);
    expect(verifyEvidenceChain(records, { setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } }).ok).toBe(true);
    await Promise.all([a.request('close').catch(() => undefined), b.request('close').catch(() => undefined)]);
  });
});
