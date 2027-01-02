/**
 * The lock module (plan 19-03; ADR-001 §4.3; D-19-02; red team RT-17):
 * try-locks across processes (LK-1, LK-2), one opener per process (LK-3),
 * the startup self-check (LK-4), and the rule that nothing else in `src/`
 * names the lock directory.
 *
 * "Another process" is a child: either the module's own probe or a holder
 * below that takes a lock the way the module does and keeps it until told to
 * release. Every test that starts a child gets 60 s (CI lesson); nothing here
 * is a timing assertion.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileOps } from '../src/journal/fileops.js';
import {
  LOCK_NAMES,
  LOCK_SELF_CHECK_REFUSAL,
  openJournalLocks,
  probeExclusiveInChild,
  SINGLE_FILE_REFUSAL,
  type JournalLocks,
  type LockName,
} from '../src/journal/locks.js';

/** Whether the process is a single-file program (`node:sea`). */
const sea = vi.hoisted(() => ({ is: false }));
vi.mock('node:sea', () => ({ isSea: () => sea.is }));

const CHILD = { timeout: 60_000 };
const SRC = fileURLToPath(new URL('../src', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-journal-locks-'));

const opened: JournalLocks[] = [];
const holders: ChildProcess[] = [];
afterEach(() => {
  sea.is = false;
  for (const locks of opened.splice(0)) locks.close();
  for (const child of holders.splice(0)) child.kill('SIGKILL');
});
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let count = 0;
/** A prepared journal directory with no lock files yet. */
async function journalDir(): Promise<string> {
  return prepareJournalDir(join(ROOT, `j${++count}`), { fileOps: createFileOps() });
}

function track(locks: JournalLocks): JournalLocks {
  opened.push(locks);
  return locks;
}

const lockFile = (dir: string, name: LockName) => join(dir, 'locks', `${name}.lock`);

/**
 * A child holding a lock as the module takes it (or reading another table,
 * `read:<table>`), until `release()`. `answer` is `held`, or `busy` when it
 * couldn't take it.
 */
const HOLDER = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA busy_timeout = 0');
const how = process.argv[2];
try {
  if (how === 'exclusive') db.exec('BEGIN EXCLUSIVE');
  else {
    db.exec('BEGIN');
    db.prepare(how === 'shared' ? 'SELECT v FROM lock WHERE id = 1' : 'SELECT * FROM ' + how.slice(5)).all();
  }
  process.stdout.write('held\\n');
} catch (err) {
  process.stdout.write('busy\\n');
  process.exit(0);
}
process.stdin.resume();
process.stdin.on('end', () => { db.exec('ROLLBACK'); db.close(); process.exit(0); });
`;

async function holdInChild(file: string, how: string): Promise<{ answer: string; release: () => Promise<void> }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', HOLDER, file, how], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  holders.push(child);
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const answer = await new Promise<string>((resolve) => {
    let out = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('\n')) resolve(out.trim());
    });
    child.once('exit', () => resolve(out.trim()));
  });
  return {
    answer,
    release: async () => {
      child.stdin!.end();
      await exited;
    },
  };
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => new Error('expected a rejection'),
    (e: unknown) => e,
  );
  return (err as Error).message;
}

describe('Locks across processes (ADR-001 §4.3)', () => {
  it('LK-1: an exclusive lock refuses a second process\'s exclusive attempt (child process)', CHILD, async () => {
    const dir = await journalDir();
    const locks = track(await openJournalLocks(dir));
    expect(locks.tryExclusive('write')).toBe(true);
    expect(locks.held('write')).toBe('exclusive');
    expect(await probeExclusiveInChild(lockFile(dir, 'write'))).toBe('blocked');

    locks.release('write');
    expect(locks.held('write')).toBeNull();
    expect(await probeExclusiveInChild(lockFile(dir, 'write'))).toBe('acquired');
    // The lock is taken again after a release.
    expect(locks.tryExclusive('write')).toBe(true);
    locks.release('write');
  });

  it('LK-1: while another process holds a lock exclusively, both tries return false at once and leave nothing behind', CHILD, async () => {
    const dir = await journalDir();
    const locks = track(await openJournalLocks(dir));
    // Make the lock file (and its table) first, as the first copy would.
    expect(locks.tryExclusive('duty-drain')).toBe(true);
    locks.release('duty-drain');

    const holder = await holdInChild(lockFile(dir, 'duty-drain'), 'exclusive');
    expect(holder.answer).toBe('held');
    expect(locks.tryExclusive('duty-drain')).toBe(false);
    expect(locks.tryShared('duty-drain')).toBe(false);
    expect(locks.held('duty-drain')).toBeNull();
    await holder.release();

    expect(locks.tryExclusive('duty-drain')).toBe(true);
    locks.release('duty-drain');
  });

  it('LK-2: a shared lock on a newly created lock database blocks an exclusive attempt from another process (RT-17 rule 2)', CHILD, async () => {
    const dir = await journalDir();
    expect(existsSync(lockFile(dir, 'presence'))).toBe(false);
    const locks = track(await openJournalLocks(dir));
    expect(locks.tryShared('presence')).toBe(true);
    expect(existsSync(lockFile(dir, 'presence'))).toBe(true);
    expect(locks.held('presence')).toBe('shared');
    expect(await probeExclusiveInChild(lockFile(dir, 'presence'))).toBe('blocked');

    // Other copies share it.
    const other = await holdInChild(lockFile(dir, 'presence'), 'shared');
    expect(other.answer).toBe('held');
    locks.release('presence');
    // The other copy's shared lock still blocks an exclusive attempt, here or in another process.
    expect(locks.tryExclusive('presence')).toBe(false);
    expect(await probeExclusiveInChild(lockFile(dir, 'presence'))).toBe('blocked');
    await other.release();

    // The failed attempt kept nothing: another process now gets it.
    expect(await probeExclusiveInChild(lockFile(dir, 'presence'))).toBe('acquired');
    expect(locks.tryShared('presence')).toBe(true);
  });

  it('LK-2: a lock file first opened while another process holds it is refused, and its table is made once that process lets go', CHILD, async () => {
    const dir = await journalDir();
    const first = await openJournalLocks(dir);
    expect(first.tryShared('write')).toBe(true);
    first.close();

    // A fresh opener (its first look at the file) while another process holds the lock.
    const holder = await holdInChild(lockFile(dir, 'write'), 'exclusive');
    expect(holder.answer).toBe('held');
    const locks = track(await openJournalLocks(dir));
    expect(locks.tryShared('write')).toBe(false);
    await holder.release();
    expect(locks.tryShared('write')).toBe(true);
  });

  it('LK-2: creating the table backs off, keeping no lock, while another process reads the file', CHILD, async () => {
    const dir = await journalDir();
    // A lock file with some other table and no lock table: a reader there keeps the creating commit out.
    const { DatabaseSync } = await import('node:sqlite');
    const setup = new DatabaseSync(lockFile(dir, 'duty-sweep'));
    setup.exec('CREATE TABLE other (x INTEGER)');
    setup.close();

    const reader = await holdInChild(lockFile(dir, 'duty-sweep'), 'read:other');
    expect(reader.answer).toBe('held');
    const locks = track(await openJournalLocks(dir));
    expect(locks.tryExclusive('duty-sweep')).toBe(false);
    expect(await probeExclusiveInChild(lockFile(dir, 'duty-sweep'))).toBe('blocked'); // the reader, not us
    await reader.release();
    expect(await probeExclusiveInChild(lockFile(dir, 'duty-sweep'))).toBe('acquired');
    expect(locks.tryExclusive('duty-sweep')).toBe(true);
  });

  it('closing releases every lock', CHILD, async () => {
    const dir = await journalDir();
    const locks = await openJournalLocks(dir);
    expect(locks.tryShared('presence')).toBe(true);
    expect(locks.tryExclusive('write')).toBe(true);
    locks.close();
    locks.close();
    expect(await probeExclusiveInChild(lockFile(dir, 'presence'))).toBe('acquired');
    expect(await probeExclusiveInChild(lockFile(dir, 'write'))).toBe('acquired');
    expect(() => locks.tryShared('presence')).toThrow("MCPack: the journal's lock files are closed.");
    expect(locks.held('presence')).toBeNull();
  });
});

describe('A single-file program (SEA)', () => {
  it('is refused before a lock file is opened or the self-check\'s child is started, which would be the program again', async () => {
    const dir = await journalDir();
    const probe = vi.fn(async () => 'blocked' as const);
    sea.is = true;
    // What a start does: open, take the presence lock, check that it holds.
    const start = async (): Promise<void> => {
      const locks = track(await openJournalLocks(dir, { probe }));
      locks.tryShared('presence');
      await locks.selfCheck();
    };
    await expect(start()).rejects.toThrow(SINGLE_FILE_REFUSAL);
    expect(probe).not.toHaveBeenCalled();
    expect(readdirSync(join(dir, 'locks'))).toEqual([]);
    // The refusal left nothing registered: the directory opens once `isSea` is false.
    sea.is = false;
    track(await openJournalLocks(dir));
  });
});

describe('One opener per process (RT-17 rule 1)', () => {
  it('LK-3: a second open of the lock files in the same process is refused, by any path, until the first is closed', async () => {
    const dir = await journalDir();
    const locks = await openJournalLocks(dir);
    expect(locks.tryShared('presence')).toBe(true);
    const refusal =
      "MCPack: the journal's lock files are already open in this process; a second opener would silently drop their locks (red team RT-17).";
    await expect(openJournalLocks(dir)).rejects.toThrow(refusal);
    const link = join(ROOT, `link${++count}`);
    symlinkSync(dir, link);
    await expect(openJournalLocks(link)).rejects.toThrow(refusal);
    await expect(openJournalLocks(`${dir}/`)).rejects.toThrow(refusal);

    locks.close();
    const again = track(await openJournalLocks(link));
    expect(again.dir).toBe(join(link, 'locks'));
    expect(again.tryShared('presence')).toBe(true);
  });

  it('LK-3: no file in src/ other than locks.ts and dir.ts names the lock directory or a lock file', () => {
    const allowed = new Set(['journal/locks.ts', 'journal/dir.ts']);
    // The plan's verify pattern, plus a path built from a template and a lock file name.
    const pattern = /['"]locks['"/]|locksDir|\}\/locks\b|\.lock['"`]/;
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith('.ts')) {
          const name = relative(SRC, path).split('\\').join('/');
          if (!allowed.has(name) && pattern.test(readFileSync(path, 'utf8'))) offenders.push(name);
        }
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
    // The scan sees the two files that may name it.
    expect(pattern.test(readFileSync(join(SRC, 'journal', 'locks.ts'), 'utf8'))).toBe(true);
    expect(pattern.test(readFileSync(join(SRC, 'journal', 'dir.ts'), 'utf8'))).toBe(true);
  });

  it('refuses misuse: a lock already held, an unknown name, a missing lock directory', async () => {
    const dir = await journalDir();
    const locks = track(await openJournalLocks(dir));
    expect(locks.tryShared('presence')).toBe(true);
    expect(() => locks.tryShared('presence')).toThrow(
      'MCPack: internal: this process already holds the presence lock (shared); release it first.',
    );
    expect(() => locks.tryExclusive('presence')).toThrow(/already holds the presence lock/);
    expect(() => locks.tryShared('journal' as LockName)).toThrow('MCPack: internal: unknown journal lock "journal".');
    // Releasing a lock that isn't held does nothing.
    locks.release('write');
    locks.release('duty-events');
    expect(locks.held('write')).toBeNull();

    const bare = join(ROOT, `bare${++count}`);
    mkdirSync(bare, { mode: 0o700 });
    await expect(openJournalLocks(bare)).rejects.toThrow(/^ENOENT: /);
    expect(LOCK_NAMES).toEqual(['write', 'presence', 'handover', 'duty-listener', 'duty-events', 'duty-drain', 'duty-sweep', 'duty-compaction']);
  });

  it('refuses a lock file that is not a lock database, or is in WAL mode', async () => {
    const dir = await journalDir();
    writeFileSync(lockFile(dir, 'write'), 'not a database, but long enough to have a header that SQLite reads'.repeat(4));
    const { DatabaseSync } = await import('node:sqlite');
    const wal = new DatabaseSync(lockFile(dir, 'presence'));
    wal.exec('PRAGMA journal_mode = WAL; CREATE TABLE lock (id INTEGER PRIMARY KEY, v INTEGER NOT NULL);');
    wal.close();

    const locks = track(await openJournalLocks(dir));
    expect(() => locks.tryExclusive('write')).toThrow(/^MCPack: the journal lock file write\.lock can't be used: file is not a database\.$/);
    expect(() => locks.tryShared('presence')).toThrow(
      "MCPack: the journal lock file presence.lock can't be used: it is in WAL mode, whose locks work differently.",
    );
    expect(locks.held('presence')).toBeNull();
  });

  it('refuses a lock file it can\'t open', async () => {
    const dir = await journalDir();
    mkdirSync(lockFile(dir, 'duty-listener'));
    const locks = track(await openJournalLocks(dir));
    expect(() => locks.tryExclusive('duty-listener')).toThrow(/^MCPack: the journal lock file duty-listener\.lock can't be used: /);
    expect(statSync(lockFile(dir, 'duty-listener')).isDirectory()).toBe(true);
  });
});

describe('The startup self-check (ADR-001 §4.3, §11.1)', () => {
  it('LK-4: the self-check passes on the test filesystem', CHILD, async () => {
    const dir = await journalDir();
    const locks = track(await openJournalLocks(dir));
    expect(locks.tryShared('presence')).toBe(true);
    await expect(locks.selfCheck()).resolves.toBeUndefined();
    expect(locks.held('presence')).toBe('shared');
  });

  it('LK-4: the self-check refuses with the §11.1 text when its child reports no blocking (stubbed)', async () => {
    const dir = await journalDir();
    const seen: string[] = [];
    const locks = track(
      await openJournalLocks(dir, {
        probe: async (file) => {
          seen.push(file);
          return 'acquired';
        },
      }),
    );
    expect(locks.tryShared('presence')).toBe(true);
    expect(await messageOf(locks.selfCheck())).toBe(
      "MCPack: the journal lock self-check failed: a lock this process holds didn't block another process. The journal's filesystem can't hold the journal.",
    );
    expect(LOCK_SELF_CHECK_REFUSAL).toBe(await messageOf(locks.selfCheck()));
    expect(seen).toEqual([lockFile(dir, 'presence'), lockFile(dir, 'presence')]);
  });

  it('LK-4: the self-check refuses when its child gives no answer, and needs the shared presence lock', async () => {
    const dir = await journalDir();
    const locks = track(
      await openJournalLocks(dir, {
        probe: () => Promise.reject(new Error('timed out after 10000 ms')),
      }),
    );
    expect(await messageOf(locks.selfCheck())).toBe('MCPack: internal: the journal lock self-check needs the shared presence lock held.');
    expect(locks.tryShared('presence')).toBe(true);
    expect(await messageOf(locks.selfCheck())).toBe(
      "MCPack: the journal lock self-check failed: its child process gave no answer (timed out after 10000 ms), so the journal's locks can't be trusted.",
    );
    locks.release('presence');
    expect(locks.tryExclusive('presence')).toBe(true);
    expect(await messageOf(locks.selfCheck())).toMatch(/needs the shared presence lock held/);
  });

  it('LK-4: the child probe reports a missing lock file, a crash and a timeout as errors', CHILD, async () => {
    const dir = await journalDir();
    const missing = lockFile(dir, 'presence');
    expect(await messageOf(probeExclusiveInChild(missing))).toBe(`error: no lock file at ${missing}`);
    // It never creates a lock file.
    expect(existsSync(missing)).toBe(false);
    // A directory where the lock file should be: SQLite can't open it.
    mkdirSync(missing);
    expect(await messageOf(probeExclusiveInChild(missing))).toMatch(/^error: /);
    expect(await messageOf(probeExclusiveInChild(missing, { timeoutMs: 1 }))).toBe('timed out after 1 ms');
  });
});
