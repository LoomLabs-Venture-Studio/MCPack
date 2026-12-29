/**
 * 22-23, the older copy's side of the handover to a newer version, in process
 * (`src/journal/handover.ts`; ADR-001 §4.7, amendment of 2026-12-28): when it
 * looks, what counts as held, and what it does then. Real processes, a newer
 * build among them: `test/multi-copy/handover.multi.ts`.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { HANDOVER_COMMAND_REFUSAL, HANDOVER_LOOK_MS, HANDOVER_START_REFUSAL, handoverDrainLine, handoverHeld, watchHandover } from '../src/journal/handover.js';
import { nodeRawFs } from '../src/journal/fileops.js';
import { FORMAT_VERSION, HEADER_BYTES } from '../src/journal/format.js';
import { openJournalLocks } from '../src/journal/locks.js';
import type { LockName, LockProvider } from '../src/journal/locks.js';
import { newerFormatMessage } from '../src/journal/recover.js';
import { MCPACK_EXIT, runMcpackCli } from '../src/journal/tool.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { PRESENCE_BUSY, startAssembled, SUPERSEDED_EXIT_CODE } from '../src/serve.js';
import type { Assembled, JournalIo } from '../src/serve.js';
import type { MCPackConfig } from '../src/types.js';
import { DIST } from './support/copy-runner.js';
import { assembleEnforcing } from './support/enforce.js';
import { withHeader } from './support/journal-builder.js';
import { lockTable } from './support/journal-gate.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-handover-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const signal = new AbortController().signal;
/** Fast looks: a copy in these tests acts within about 40 ms of the lock being taken. */
const FAST = { everyMs: 20, confirmMs: 20 };

/** One deployment in process: `start` a copy; `newer` is another holder of the same locks; `tries` lists every try on a lock. */
function deployment() {
  const root = tempRoot();
  const table = lockTable();
  const newer = table.provider();
  const tries: LockName[] = [];
  const newKeys = (n: number) => Object.fromEntries(['request', 'requestState', 'content', 'webhook', 'principal'].map((name) => [name, { active: { id: `${name}${n}`, key: randomBytes(32) } }]));
  let keys = newKeys(1);
  let waiting: (() => void)[] | null = null;
  const tools: BuildToolDefinition[] = [
    { name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, handler: async () => (waiting === null ? undefined : await new Promise<void>((go) => waiting!.push(go)), 'pong') },
  ];
  const file = join(root, 'manifest.json');
  const writeManifest = (generation: number): void => writeFileSync(file, JSON.stringify({
    mcpackManifest: 1, deployment: { id: 'handover', generation }, evidence: { profile: 'facts' }, hooks: {},
    rulebook: { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'agent', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 60 } } },
    tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
  }));
  writeManifest(1);
  const d = {
    newer,
    journal: join(root, 'journal', 'journal'),
    tries,
    /** Called after each release of a lock by a copy. */
    onRelease: (_name: LockName): void => undefined,
    /** Copies started from now on have another content key (and generation), which their first start switches to. */
    switchKeys: () => void (writeManifest(2), keys = { ...keys, content: { active: newKeys(2)['content']!.active, retired: [keys['content']!.active] } as never }),
    /** Pings wait until the answer is called; `count` of them do now. */
    hold: () => (waiting = [], { count: () => waiting?.length ?? 0, answer: () => { const all = waiting ?? []; waiting = null; for (const go of all) go(); } }),
    async start(io: JournalIo = {}) {
      const inner = table.provider();
      const locks: LockProvider = {
        ...inner,
        tryShared: (name) => (tries.push(name), inner.tryShared(name)),
        tryExclusive: (name) => (tries.push(name), inner.tryExclusive(name)),
        release: (name) => (inner.release(name), d.onRelease(name)),
      };
      const log: string[] = [];
      const exits: number[] = [];
      const config = {
        roles: { agent: { tools: '*' } }, defaultRole: 'agent', keys, manifest: { file, hash: loadManifest(file).hash }, journal: { dir: join(root, 'journal'), fsyncProbe: 'off' },
      } as unknown as MCPackConfig;
      const copy: Assembled = await startAssembled(assembleEnforcing(config, {
        ...createBuildBackend(tools), serverInfo: { name: 'handover', version: '1.0.0' },
        journalIo: { allowTmpfsForTests: true, locks, exit: (code) => void exits.push(code), drainPollMs: 5, handover: FAST, ...io },
        evidenceIo: { log: (line) => void log.push(line) },
      }));
      cleanups.push(() => copy.handle.destroy({ timeoutMs: 0 }));
      const ping = async (): Promise<string> => ((await copy.gate.callTool(copy.stdioPrincipal, 'ping', {}, signal)).content as { text: string }[]).map((c) => c.text).join('');
      return { copy, log, exits, ping };
    },
  };
  return d;
}

describe('22-23: what counts as held', () => {
  /** A provider whose `handover` is busy while `busy()` says so. */
  const provider = (busy: () => boolean) => {
    const seen = { tries: 0, releases: 0 };
    return { seen, locks: { tryShared: () => (seen.tries += 1, !busy()), release: () => void (seen.releases += 1) } as unknown as LockProvider };
  };

  it('a free lock answers at the first try and is let go; busy at every try is held; busy for a moment is not', async () => {
    const free = provider(() => false);
    expect(await handoverHeld(free.locks)).toBe(false);
    expect(free.seen).toEqual({ tries: 1, releases: 1 });
    expect(await handoverHeld(provider(() => true).locks, 60)).toBe(true);
    let left = 2;
    const moment = provider(() => left-- > 0);
    expect(await handoverHeld(moment.locks)).toBe(false);
    expect(moment.seen).toEqual({ tries: 3, releases: 1 });
  });

  it('the watch looks at once and then at every interval, at least every 5 s with the confirmation; it reports a hold once, a broken lock file once, and nothing after its end', async () => {
    expect(HANDOVER_LOOK_MS).toBeLessThanOrEqual(4_500);
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const free = provider(() => false);
    const end = watchHandover({ locks: free.locks, onHeld: () => expect.unreachable(), log: () => expect.unreachable() });
    expect(free.seen.tries).toBe(1);
    await vi.advanceTimersByTimeAsync(3 * HANDOVER_LOOK_MS);
    expect(free.seen.tries).toBe(4);
    end();
    await vi.advanceTimersByTimeAsync(3 * HANDOVER_LOOK_MS);
    expect(free.seen.tries).toBe(4);
    vi.useRealTimers();

    let held = 0;
    watchHandover({ locks: provider(() => true).locks, onHeld: () => void (held += 1), log: () => expect.unreachable(), ...FAST });
    const ended = watchHandover({ locks: provider(() => true).locks, onHeld: () => expect.unreachable(), log: () => expect.unreachable(), ...FAST });
    ended();
    const lines: string[] = [];
    const broken = { tryShared: () => { throw new Error("MCPack: the journal lock file handover.lock can't be used: x."); } } as unknown as LockProvider;
    cleanups.push(watchHandover({ locks: broken, onHeld: () => expect.unreachable(), log: (line) => void lines.push(line), ...FAST }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(held).toBe(1);
    expect(lines).toEqual(["MCPack: the journal lock file handover.lock can't be used: x. Until it can, this copy doesn't notice a newer version that wants the journal."]);
  });
});

describe("22-23: the lock's file", () => {
  it('two processes that make it at the same moment never read it as busy, and leave no other file', async () => {
    // Making a lock's table in place reads as busy to the other process nearly every time.
    const child = `
      const { openJournalLocks } = await import(process.argv[2] + 'journal/locks.js');
      const locks = await openJournalLocks(process.argv[1], { probe: async () => 'blocked' });
      process.stdin.once('data', () => { const free = locks.tryShared('handover'); process.stdout.write(free ? 'free' : 'busy'); process.exit(0); });
      process.stdout.write('+');`;
    for (let round = 0; round < 6; round += 1) {
      const dir = tempRoot();
      mkdirSync(join(dir, 'locks'));
      const pair = [0, 1].map(() => spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', child, dir, pathToFileURL(DIST).href], { stdio: ['pipe', 'pipe', 'inherit'] }));
      const answers = pair.map((p) => new Promise<string>((done) => { let out = ''; p.stdout.on('data', (d: Buffer) => (out += d.toString())); p.on('close', () => done(out)); }));
      await Promise.all(pair.map((p) => new Promise((ready) => p.stdout.once('data', ready))));
      for (const p of pair) p.stdin.write('go');
      expect(await Promise.all(answers)).toEqual(['+free', '+free']);
      expect(readdirSync(join(dir, 'locks'))).toEqual(['handover.lock']);
    }
  }, 60_000);

  it('busy while it is still being made in place is not held, however long the disk takes; busy once it is whole is', async () => {
    const dir = join(tempRoot(), 'journal');
    mkdirSync(join(dir, 'locks'), { recursive: true });
    const file = join(dir, 'locks', 'handover.lock');
    // The maker, stopped inside the transaction that makes the table: first with the file still empty, then as a commit
    // that waits for the disk is, with SQLite's journal beside the pages; then a holder of the whole file.
    const maker = spawn(process.execPath, ['--no-warnings', '-e', `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
      const steps = ['BEGIN EXCLUSIVE', 'CREATE TABLE lock (id INTEGER PRIMARY KEY CHECK (id = 1), v INTEGER NOT NULL); INSERT INTO lock (id, v) VALUES (1, 0)', 'COMMIT; BEGIN EXCLUSIVE; UPDATE lock SET v = v + 1', 'COMMIT; BEGIN EXCLUSIVE'];
      process.stdin.on('data', () => { db.exec(steps.shift()); process.stdout.write('+'); });`, file], { stdio: ['pipe', 'pipe', 'inherit'] });
    const gone = new Promise((done) => maker.once('exit', done));
    cleanups.push(() => (maker.kill(), gone));
    const next = (): Promise<unknown> => new Promise((done) => (maker.stdout.once('data', done), maker.stdin.write('go')));
    await next();
    const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
    cleanups.push(() => locks.close());
    for (const being of ['empty', 'being filled', 'whole but not committed']) {
      expect(locks.tryShared('handover'), being).toBe(false);
      expect(await handoverHeld(locks, 100), being).toBe(false);
      await next();
    }
    expect(await handoverHeld(locks, 100)).toBe(true);
    maker.kill();
    await gone;
    expect(await handoverHeld(locks, 100)).toBe(false);
  }, 30_000);

  it('what a start killed while making it left is removed by a later one: only once the lock file is there, only its own names, not one of the last minute', async () => {
    const dir = join(tempRoot(), 'journal');
    const lockDir = join(dir, 'locks');
    mkdirSync(lockDir, { recursive: true });
    const id = (n: number): string => `handover.lock.0000000${n}-1111-4222-8333-444444444444`;
    const long = new Date(Date.now() - 3_600_000);
    for (const [name, old] of [[id(1), true], [`${id(1)}-journal`, true], [id(2), false], ['handover.lock.bak', true], ['write.lock.keep', true]] as const) {
      writeFileSync(join(lockDir, name), '');
      if (old) utimesSync(join(lockDir, name), long, long);
    }
    const look = async (): Promise<string[]> => {
      const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
      expect(locks.tryShared('handover')).toBe(true);
      locks.close();
      return readdirSync(lockDir).sort();
    };
    const all = ['handover.lock', id(1), `${id(1)}-journal`, id(2), 'handover.lock.bak', 'write.lock.keep'].sort();
    expect(await look()).toEqual(all);
    expect(await look()).toEqual(all.filter((name) => !name.startsWith(id(1))));
  });

  it('an offline command that writes refuses while it is held, before it asks for the presence lock', async () => {
    const dir = tempRoot();
    mkdirSync(join(dir, 'journal', 'locks'), { recursive: true, mode: 0o700 });
    const locks = await openJournalLocks(join(dir, 'journal'), { probe: async () => 'blocked' });
    expect(locks.tryShared('handover')).toBe(true);
    locks.close();
    // Another opener of the file, as another process is (nothing else in this process has it open).
    const holder = spawn(process.execPath, ['--no-warnings', '-e',
      "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec('BEGIN EXCLUSIVE'); process.stdout.write('held'); setInterval(() => {}, 1000);",
      join(dir, 'journal', 'locks', 'handover.lock')], { stdio: ['ignore', 'pipe', 'inherit'] });
    const gone = new Promise((done) => holder.once('exit', done));
    cleanups.push(() => (holder.kill(), gone));
    await new Promise((ready) => holder.stdout.once('data', ready));
    let stderr = '';
    const io = { stdout: { write: () => true }, stderr: { write: (text: string) => ((stderr += text), true) } };
    writeFileSync(join(dir, 'journal', 'journal'), '');
    expect(await runMcpackCli(['journal', 'clock-reset', join(dir, 'journal'), '--yes'], io as never)).toBe(MCPACK_EXIT.refused);
    expect(stderr).toBe(`mcpack: ${HANDOVER_COMMAND_REFUSAL}\n`);
  }, 30_000);
});

describe('22-23: a copy and a newer version', () => {
  it('a start looks before it takes the presence lock, and refuses while the lock is held; a start that waits for the presence lock meanwhile says the same', async () => {
    const d = deployment();
    d.newer.tryExclusive('handover');
    await expect(d.start()).rejects.toThrow(HANDOVER_START_REFUSAL);
    expect(d.tries).not.toContain('presence');
    d.newer.release('handover');
    // An offline command's hold still reads as one.
    d.newer.tryExclusive('presence');
    await expect(d.start({ presenceWaitMs: 60 })).rejects.toThrow(PRESENCE_BUSY);
    d.tries.length = 0;
    const late = expect(d.start({ presenceWaitMs: 300 })).rejects.toThrow(HANDOVER_START_REFUSAL);
    await vi.waitFor(() => expect(d.tries.at(-1)).toBe('presence'));
    d.newer.tryExclusive('handover');
    await late;
  });

  it('a start on a journal a newer version wrote in refuses before it tries any lock, however often a supervisor starts it', async () => {
    const d = deployment();
    const { copy } = await d.start();
    await copy.handle.destroy();
    const bytes = readFileSync(d.journal);
    const first = bytes.subarray(0, HEADER_BYTES + bytes.readUInt32LE(24));
    appendFileSync(d.journal, withHeader(first, { format: FORMAT_VERSION + 1 }));
    const written = readFileSync(d.journal);
    // The newer version's copies hold what they need, and none of it is asked for.
    d.newer.tryExclusive('write');
    d.tries.length = 0;
    for (let i = 0; i < 3; i += 1) await expect(d.start()).rejects.toThrow(newerFormatMessage(FORMAT_VERSION + 1));
    expect(d.tries).toEqual([]);
    expect(readFileSync(d.journal)).toEqual(written);
  });

  it('a start that switches keys looks again once it let the presence lock go, before it takes it back: a newer version that waited goes first', async () => {
    const d = deployment();
    const first = await d.start();
    expect(await first.ping()).toBe('pong');
    await first.copy.handle.destroy();
    d.switchKeys();
    // The presence lock is let go twice: to ask for it alone, and when the switch is done.
    let releases = 0;
    d.onRelease = (name) => {
      if (name === 'presence' && (releases += 1) === 2) d.newer.tryExclusive('handover');
    };
    await expect(d.start()).rejects.toThrow(HANDOVER_START_REFUSAL);
    expect(releases).toBe(2);
    expect(d.tries.slice(d.tries.lastIndexOf('presence') + 1)).toContain('handover');
    expect(d.newer.tryExclusive('presence')).toBe(true);
    d.newer.release('presence');
    d.newer.release('handover');
    d.onRelease = () => undefined;
    // The switch itself was whole: the next start of this version serves.
    expect(await (await d.start()).ping()).toBe('pong');
  });

  it('a running copy leaves: no new call, its run in flight finished and recorded, one line, exit 75; it does not go back when the lock is let go', async () => {
    const d = deployment();
    const a = await d.start();
    expect(await a.ping()).toBe('pong');
    const tool = d.hold();
    const inFlight = a.ping();
    await vi.waitFor(() => expect(tool.count()).toBe(1));
    d.newer.tryExclusive('handover');
    const line = handoverDrainLine(a.copy.journal!.store()!.writerNumber, 1);
    expect(line).toBe(`MCPack: a newer version of MCPack is taking over this journal; this copy (writer 1, pid ${process.pid}) stops taking new calls, finishes 1 run in flight, and exits.`);
    await vi.waitFor(() => expect(a.log).toContain(line));
    d.newer.release('handover');
    expect(await a.ping()).toMatch(/^Refused\. \(decision dec_/);
    const denied = (await a.copy.journal!.store()!.readAfter(0, { limit: 1_000 })).flatMap((r) => (r.kind === 'evidence' && r.record.phase === 'denied' ? [(r.record as { rulesFired?: unknown }).rulesFired] : []));
    expect(denied).toEqual([['journal.superseded']]);
    // Every duty is given up, and the lock's release changes nothing.
    await vi.waitFor(() => expect(Object.values(a.copy.handle.metrics().duties!).some((duty) => duty.held)).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await a.ping()).toMatch(/^Refused\./);
    expect(a.exits).toEqual([]);
    tool.answer();
    expect(await inFlight).toBe('pong');
    await vi.waitFor(() => expect(a.exits).toEqual([SUPERSEDED_EXIT_CODE]));
    expect(a.log.filter((l) => l.includes('stops taking new calls'))).toEqual([line]);
    // The presence lock is free: the newer version can be alone.
    expect(d.newer.tryExclusive('presence')).toBe(true);
  });

  it('a copy that stopped writing the journal leaves too: it would keep its locks for ever', async () => {
    const d = deployment();
    let broken = false;
    const a = await d.start({ raw: { ...nodeRawFs, fsync: async (fd) => { if (broken) throw Object.assign(new Error('i/o error'), { code: 'EIO' }); return nodeRawFs.fsync(fd); } } });
    broken = true;
    expect(await a.ping()).toMatch(/^Refused\./);
    expect(a.copy.journal!.store()!.journalMetrics().state).toBe('failed');
    d.newer.tryExclusive('handover');
    await vi.waitFor(() => expect(a.exits).toEqual([SUPERSEDED_EXIT_CODE]), { timeout: 15_000 });
    expect(d.newer.tryExclusive('presence')).toBe(true);
    expect(d.newer.tryExclusive('write')).toBe(true);
  }, 30_000);

  it('a copy that is closing already does not exit its process, and no call makes a look', async () => {
    const d = deployment();
    const a = await d.start({ handover: { everyMs: 60_000, confirmMs: 20 } });
    const looks = (): number => d.tries.filter((name) => name === 'handover').length;
    // The start's own look and the running copy's first.
    expect(looks()).toBe(2);
    for (let i = 0; i < 50; i += 1) expect(await a.ping()).toBe('pong');
    expect(looks()).toBe(2);
    const b = await d.start();
    await Promise.all([b.copy.handle.destroy(), Promise.resolve(d.newer.tryExclusive('handover'))]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(b.exits).toEqual([]);
    expect(b.log.filter((l) => l.includes('taking over'))).toEqual([]);
  });
});
