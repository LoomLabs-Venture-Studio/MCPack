/**
 * T-D1 (ADR-001 §7; D9; plan 19-09 Task 2), in real processes: a write the
 * disk refuses, by `RLIMIT_FSIZE` (a shell's `ulimit -f` in the child, which
 * handles `SIGXFSZ` so the write fails with `EFBIG` instead of killing it)
 * and by a full volume (a 32 MiB loop-mounted ext4 that CI's journal-multi
 * job mounts at /mnt/mcpack-d9 through sudo; skipped elsewhere, with the
 * reason printed).
 *
 * Each case checks: zero effects after the failing write; every later gated
 * call refused with the generic refusal; and, after a restart, no unwritten
 * record counted (the rolling-cap usage equals the calls that ran, and so
 * does the number of `authorized` records).
 *
 * The children run `dist/` (build first) through MCPack's internal assembly,
 * which is how they reach the reserve's seam. Test-only.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { JournalProcess } from '../support/journal-process.js';
import { HEALTHY_IO_SOURCE } from '../support/enforce.js';
import { MEMORY_KEYS_SOURCE } from '../support/memory-keys.js';
import { completeLines } from '../support/complete-lines.js';

const DIST = fileURLToPath(new URL('../../dist/', import.meta.url));

/** Where CI's journal-multi job mounts the 32 MiB ext4 volume. */
const FULL_VOLUME = '/mnt/mcpack-d9';
const EXT4_MAGIC = 0xef53;

/** Why the full-volume case can't run here, or null when it can. */
function fullVolumeUnavailable(): string | null {
  if (process.platform !== 'linux') return 'not Linux';
  if (!existsSync(FULL_VOLUME)) return `no volume at ${FULL_VOLUME} (CI's journal-multi job mounts a 32 MiB ext4 there through sudo)`;
  try {
    accessSync(FULL_VOLUME, constants.W_OK);
  } catch {
    return `${FULL_VOLUME} is not writable by this user`;
  }
  const fs = statfsSync(FULL_VOLUME);
  if (fs.type !== EXT4_MAGIC) return `${FULL_VOLUME} is not ext4`;
  if (fs.blocks * fs.bsize > 64 * 1024 * 1024) return `${FULL_VOLUME} is larger than 64 MiB`;
  return null;
}

const FULL_VOLUME_SKIP = fullVolumeUnavailable();
if (FULL_VOLUME_SKIP !== null) console.log(`T-D1 (full volume): skipped: ${FULL_VOLUME_SKIP}.`);

const CHILD = String.raw`
// A write past RLIMIT_FSIZE raises SIGXFSZ, which would kill the process: handled, the write fails with EFBIG.
process.on('SIGXFSZ', () => {});
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const load = (path) => import(new URL(path, cfg.dist).href);
const { assemble, startAssembled } = await load('serve.js');
const { createBuildBackend } = await load('backend.js');
const { loadManifest, manifestToolEntry } = await load('manifest/manifest.js');
const tools = [{
  name: 'ping', description: 'Ping',
  inputSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 0 } }, required: ['n'] },
  handler: async (args) => {
    appendFileSync(cfg.effectsFile, JSON.stringify({ n: args.n }) + '\n');
    return 'pong';
  },
}];
const rulebook = {
  version: 1, planApproverRole: 'agent', planCaps: {},
  tools: { ping: { needsPlan: false } },
  rollingCaps: [{ id: 'ping.hourly', tools: ['ping'], windowSeconds: 3600, calls: 1000000 }],
};
writeFileSync(cfg.manifestFile, JSON.stringify({
  mcpackManifest: 1, deployment: { id: 'd9-faults', generation: cfg.generation }, evidence: { profile: 'facts' }, hooks: {}, rulebook,
  tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
}), { mode: 0o600 });
const keyOf = (id) => ({ active: { id, key: Buffer.from(cfg.keys[id], 'base64url') } });
const assembled = assemble(
  {
    roles: { agent: { tools: '*' } },
    defaultRole: 'agent',
    keys: ${MEMORY_KEYS_SOURCE}({ request: keyOf('r1'), requestState: keyOf('s1'), content: keyOf('c1'), webhook: keyOf('w1'), principal: keyOf('p1') }),
    manifest: { file: cfg.manifestFile, hash: loadManifest(cfg.manifestFile).hash },
    journal: { dir: cfg.journalDir, fsyncProbe: 'off' },
    // 21A-17a: this child enforces, through the internal seam (watch no longer reserves usage); no public option does this.
    enforce: {
      launcher: { wrapper: '/opt/mcpack-test/launch', cwd: '/opt/mcpack-test', command: ['/usr/bin/node', '/opt/mcpack-test/server.js'], env: { PATH: '/usr/bin:/bin', HOME: '/var/lib/mcpack-test' } },
      declaration: { noAgentRunsAsGateUser: true, agentCannotBecomeGateUser: true, startedOnlyThroughLauncher: true, toolsCannotActAsGateUser: true, approvalsFromElsewhere: true, noSecretReadableFromDisk: true },
    },
  },
  {
    ...createBuildBackend(tools), serverInfo: { name: 'd9-faults', version: '1.0.0' },
    enforceIo: ${HEALTHY_IO_SOURCE},
    journalIo: { allowTmpfsForTests: true },
    evidenceIo: { log: () => {}, ...(cfg.reserveFreeBytes === null ? {} : { reserveFreeBytes: cfg.reserveFreeBytes }) },
  },
);
const started = await startAssembled(assembled);
const store = started.journal.store();
const signal = new AbortController().signal;
const text = (result) => (result.content ?? []).map((c) => c.text ?? '').join('');
const ops = {
  call: async ({ n }) => {
    const result = await started.gate.callTool(started.stdioPrincipal, 'ping', { n }, signal);
    return { isError: result.isError === true, text: text(result) };
  },
  metrics: async () => {
    const m = started.handle.metrics();
    return { journalState: m.journal.state, refusedD9: m.decisions.refusedD9, denied: m.decisions.denied, atLimit: m.evidence.atLimit };
  },
  records: async () =>
    (await store.readAfter(0, { limit: 1000000 }))
      .filter((r) => r.kind === 'evidence')
      .map((r) => ({ phase: r.record.phase, rules: r.record.rulesFired ?? null, cause: r.record.cause ?? null })),
  usage: async () => {
    let calls = 0;
    for await (const [, entry] of store.scan('rolling/')) for (const bucket of entry.value.buckets) calls += bucket[1];
    return calls;
  },
};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, op, ...args } = JSON.parse(line);
  try {
    send({ id, ok: true, value: (await ops[op](args)) ?? null });
  } catch (error) {
    send({ id, ok: false, error: String(error?.message ?? error) });
  }
});
send({ ready: true, writer: store.writerNumber });
`;

interface CallAnswer {
  readonly isError: boolean;
  readonly text: string;
}

interface ChildMetrics {
  readonly journalState: 'ok' | 'failed';
  readonly refusedD9: number;
  readonly denied: number;
  readonly atLimit: boolean;
}

interface RecordLine {
  readonly phase: string;
  readonly rules: readonly string[] | null;
  readonly cause: string | null;
}

const roots: string[] = [];
const children: JournalProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) await child.kill().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A deployment whose journal is in `journalDir`; children start on it with or without a file-size limit. */
async function faultDeployment(journalDir?: string) {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-d9-faults-'));
  roots.push(root);
  if (!existsSync(join(DIST, 'serve.js'))) throw new Error('d9-faults: no dist/ build; run npm run build first.');
  const childFile = join(root, 'child.mjs');
  writeFileSync(childFile, CHILD);
  const keys = Object.fromEntries(['r1', 's1', 'c1', 'w1', 'p1'].map((id) => [id, randomBytes(32).toString('base64url')]));
  const effectsFile = join(root, 'effects.jsonl');
  const dir = journalDir ?? join(root, 'journal');
  return {
    journalDir: dir,
    effects(): number {
      return existsSync(effectsFile) ? completeLines(readFileSync(effectsFile, 'utf8')).length : 0;
    },
    // `generation`: copies whose configuration differs (fingerprint 2 covers the effective D9 limits, the free-space
    // reserve among them) can't share a generation, so a start with another reserve names a higher one.
    async start(opts: { readonly fileLimitKiB?: number; readonly reserveFreeBytes?: number; readonly generation?: number } = {}): Promise<JournalProcess> {
      const configFile = join(root, 'child.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          dist: pathToFileURL(DIST).href, journalDir: dir, manifestFile: join(root, 'manifest.json'), effectsFile, keys,
          reserveFreeBytes: opts.reserveFreeBytes ?? null, generation: opts.generation ?? 1,
        }),
      );
      const node = [process.execPath, '--disable-warning=ExperimentalWarning', childFile, configFile];
      // bash's ulimit -f counts 1,024-byte blocks.
      const child =
        opts.fileLimitKiB === undefined
          ? spawn(node[0]!, node.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
          : spawn('bash', ['-c', `ulimit -f ${opts.fileLimitKiB} && exec "$0" "$@"`, ...node], { stdio: ['pipe', 'pipe', 'pipe'] });
      const proc = await JournalProcess.attach(child);
      children.push(proc);
      return proc;
    },
  };
}

const call = (proc: JournalProcess, n: number) => proc.request<CallAnswer>('call', { n });

/** Calls until the first refusal; how many ran before it. */
async function callUntilRefused(proc: JournalProcess, effects: () => number, max: number): Promise<number> {
  for (let n = 0; n < max; n += 1) {
    const answer = await call(proc, n);
    if (answer.isError) {
      expect(answer.text).toMatch(/^Refused\. \(decision dec_[A-Za-z0-9_-]+\)$/);
      return n;
    }
    expect(effects()).toBe(n + 1);
  }
  throw new Error(`d9-faults: no write failed within ${max} calls`);
}

/** After the failing write: more calls are refused, and nothing runs. */
async function refusedAfter(proc: JournalProcess, effects: () => number, ran: number): Promise<void> {
  for (let n = 10_000; n < 10_005; n += 1) {
    const answer = await call(proc, n);
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/^Refused\./);
  }
  expect(effects()).toBe(ran);
  const metrics = await proc.request<ChildMetrics>('metrics');
  expect(metrics).toMatchObject({ journalState: 'failed', atLimit: true });
  expect(metrics.refusedD9).toBeGreaterThanOrEqual(6);
}

/** After a restart: the usage and the `authorized` records count only what ran; calls run again. */
async function restartCounts(proc: JournalProcess, effects: () => number, ran: number): Promise<void> {
  expect(await proc.request<number>('usage')).toBe(ran);
  const records = await proc.request<RecordLine[]>('records');
  expect(records.filter((r) => r.phase === 'authorized')).toHaveLength(ran);
  // The failing write may have carried the last call's completion (written after it ran, durable: false).
  const completed = records.filter((r) => r.phase === 'completed').length;
  expect(completed === ran || completed === ran - 1).toBe(true);
  expect((await call(proc, 20_000)).isError).toBe(false);
  expect(effects()).toBe(ran + 1);
  expect(await proc.request<number>('usage')).toBe(ran + 1);
}

describe('T-D1: a write the disk refuses (real processes)', () => {
  it('T-D1 (RLIMIT_FSIZE): EFBIG fails the journal; zero effects after it; gated calls refused; a restart counts no unwritten record', async () => {
    const d = await faultDeployment();
    const limited = await d.start({ fileLimitKiB: 96 });
    const ran = await callUntilRefused(limited, () => d.effects(), 500);
    expect(ran).toBeGreaterThan(3);
    await refusedAfter(limited, () => d.effects(), ran);
    await limited.kill();

    // A restart without the limit: the torn batch is quarantined and its gap recorded; nothing it held counts.
    const restarted = await d.start();
    const records = await restarted.request<RecordLine[]>('records');
    expect(records.filter((r) => r.phase === 'gap').map((r) => r.cause)).toContain('torn_tail');
    await restartCounts(restarted, () => d.effects(), ran);
    await restarted.request('metrics');
    expect(statSync(d.journalDir).mode & 0o777).toBe(0o700);
  });

  it.skipIf(FULL_VOLUME_SKIP !== null)('T-D1 (full volume): under 64 MiB free, refusals only; then ENOSPC fails the journal; a restart counts no unwritten record', async () => {
    const base = await mkdtemp(join(FULL_VOLUME, 'd9-'));
    roots.push(base);
    mkdirSync(join(base, 'journal'), { mode: 0o700 });
    const d = await faultDeployment(join(base, 'journal'));

    // The volume is smaller than the 64 MiB reserve: every gated call is refused, and its refusal still recorded.
    const reserved = await d.start();
    for (let n = 0; n < 3; n += 1) expect((await call(reserved, n)).isError).toBe(true);
    expect(d.effects()).toBe(0);
    const refusals = (await reserved.request<RecordLine[]>('records')).filter((r) => r.phase === 'denied');
    expect(refusals.map((r) => r.rules)).toEqual([['journal.disk_low'], ['journal.disk_low'], ['journal.disk_low']]);
    expect(await reserved.request<ChildMetrics>('metrics')).toMatchObject({ journalState: 'ok', refusedD9: 3, atLimit: true });
    await reserved.kill();

    // With the reserve set to zero (internal), calls run until the volume is full.
    const filling = await d.start({ reserveFreeBytes: 0, generation: 2 });
    for (let n = 0; n < 3; n += 1) expect((await call(filling, n)).isError).toBe(false);
    const filler = join(base, 'filler');
    const handle = await open(filler, 'w');
    for (const chunk of [1 << 20, 1 << 12, 1 << 9]) {
      const bytes = Buffer.alloc(chunk);
      for (;;) {
        try {
          await handle.write(bytes);
        } catch {
          break;
        }
      }
    }
    await handle.close().catch(() => undefined);
    const ran = 3 + (await callUntilRefused(filling, () => d.effects() - 3, 500));
    expect(d.effects()).toBe(ran);
    await refusedAfter(filling, () => d.effects(), ran);
    await filling.kill();

    // Room again, and a restart: nothing unwritten counts.
    await unlink(filler);
    const restarted = await d.start({ reserveFreeBytes: 0, generation: 2 });
    await restartCounts(restarted, () => d.effects(), ran);
  });
});
