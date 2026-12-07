/**
 * Red-team verification script 4:
 * Empirically tests the `node:sqlite` POSIX `fcntl` locking design in ADR-001 §4.3 & §4.7:
 *   1. Reproduces the two-copy hash-method switch startup deadlock/refusal (ADR-001 §4.7 item 10):
 *      Copy A and Copy B both start seeing old setting S1 and both decide to switch to S2.
 *      Copy A wins the exclusive presence lock, switches S1->S2, releases exclusive, takes shared presence lock.
 *      Copy B (still looping for exclusive presence lock without re-checking journal!) is permanently blocked
 *      by Copy A's shared presence lock and times out refusing to start!
 *   2. Proves POSIX `fcntl` silent lock drop inside a process: opening & closing the lock DB file via fs.openSync/closeSync
 *      (or a second SQLite handle) drops the process's exclusive lock WITHOUT the first SQLite connection knowing!
 *   3. Proves SQLite read transaction (`BEGIN; SELECT 1`) on a fresh 0-byte DB acquires NO POSIX shared lock,
 *      allowing another process's `BEGIN EXCLUSIVE` to succeed concurrently!
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, openSync, closeSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SELF = new URL(import.meta.url).pathname;
const REDTEAM_DIR = new URL('.', import.meta.url).pathname;

async function tryExclusive(dbPath: string): Promise<any> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE;');
    db.exec('BEGIN EXCLUSIVE');
    db.exec('CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY)');
    db.exec('COMMIT');
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

async function takeShared(dbPath: string, onTable = true): Promise<any> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 0;');
  db.exec('BEGIN DEFERRED');
  if (onTable) {
    db.prepare('SELECT id FROM lock LIMIT 1').all();
  } else {
    db.prepare('SELECT 1').get();
  }
  return db;
}

if (process.argv[2] === '--worker') {
  const mode = process.argv[3];
  const dir = process.argv[4]!;
  const lockDb = join(dir, 'presence.lock.db');
  const stateFile = join(dir, 'setting.txt');

  if (mode === 'switch-copy') {
    const startAt = Number(process.argv[5]);
    const recheckOnRetry = process.argv[6] === 'recheck';
    // Step 1: read journal active setting before taking any presence lock (ADR-001 §4.7 item 10)
    const initialSetting = readFileSync(stateFile, 'utf8').trim();
    while (Date.now() < startAt) { /* align both copies */ }

    if (initialSetting !== 'sha384') {
      const deadline = Date.now() + 1200;
      let switched = false;
      let sharedDb: any = null;
      for (;;) {
        try {
          const exDb = await tryExclusive(lockDb);
          const cur = readFileSync(stateFile, 'utf8').trim();
          if (cur !== 'sha384') {
            await new Promise((r) => setTimeout(r, 80)); // simulate switch batch + sink ack
            writeFileSync(stateFile, 'sha384');
            switched = true;
          }
          exDb.close(); // release exclusive presence lock
          sharedDb = await takeShared(lockDb, true); // take shared presence lock for lifetime!
          break;
        } catch {
          if (recheckOnRetry && readFileSync(stateFile, 'utf8').trim() === 'sha384') {
            try {
              sharedDb = await takeShared(lockDb, true);
              break;
            } catch { /* retry */ }
          }
          if (Date.now() >= deadline) {
            process.stdout.write('REFUSED_TIMEOUT\n');
            process.exit(0);
          }
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      process.stdout.write(switched ? 'OK_SWITCHED\n' : 'OK_JOINED\n');
      setTimeout(() => { sharedDb?.close(); process.exit(0); }, 1800);
    }
  } else if (mode === 'check-exclusive') {
    try {
      const db = await tryExclusive(lockDb);
      db.close();
      process.stdout.write('ACQUIRED_EXCLUSIVE\n');
    } catch (e: any) {
      process.stdout.write(`BLOCKED:${e.message}\n`);
    }
    process.exit(0);
  }
} else {
  const runWorker = (args: string[]) =>
    new Promise<string>((resolve) => {
      const k = spawn(process.execPath, ['--no-warnings', SELF, '--worker', ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      k.stdout!.on('data', (d) => (out += d));
      k.on('exit', () => resolve(out.trim()));
    });

  const results: Record<string, unknown> = {};

  // 1. Two-copy hash-method switch race (as specified in ADR-001 §4.7 item 10 vs with recheck fix)
  {
    const dir1 = mkdtempSync(join(REDTEAM_DIR, 'run-sql-switch-'));
    try {
      writeFileSync(join(dir1, 'setting.txt'), 'sha256');
      const go = Date.now() + 300;
      const [a, b] = await Promise.all([
        runWorker(['switch-copy', dir1, String(go), 'as-spec']),
        runWorker(['switch-copy', dir1, String(go), 'as-spec']),
      ]);
      results.two_copy_switch_as_spec = {
        copyA: a,
        copyB: b,
        secondCopyBlockedAndRefusedToStart: [a, b].includes('REFUSED_TIMEOUT'),
      };
    } finally {
      rmSync(dir1, { recursive: true, force: true });
    }

    // Control with suggested fix (re-check journal setting on busy retry)
    const dir2 = mkdtempSync(join(REDTEAM_DIR, 'run-sql-switch-fix-'));
    try {
      writeFileSync(join(dir2, 'setting.txt'), 'sha256');
      const go = Date.now() + 300;
      const [a, b] = await Promise.all([
        runWorker(['switch-copy', dir2, String(go), 'recheck']),
        runWorker(['switch-copy', dir2, String(go), 'recheck']),
      ]);
      results.two_copy_switch_with_recheck_fix = {
        copyA: a,
        copyB: b,
        bothStartedCleanly: !a.includes('REFUSED') && !b.includes('REFUSED'),
      };
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  }

  // 2. POSIX fcntl silent lock drop via unrelated openSync+closeSync on the same inode
  {
    const dir = mkdtempSync(join(REDTEAM_DIR, 'run-sql-drop-'));
    try {
      const lockDb = join(dir, 'presence.lock.db');
      const holderDb = await tryExclusive(lockDb);
      const whileHeld = await runWorker(['check-exclusive', dir]);
      // Any code path in the same process that opens and closes the lock file (e.g. stat/backup/misuse)
      const fd = openSync(lockDb, 'r');
      closeSync(fd);
      const afterUnrelatedClose = await runWorker(['check-exclusive', dir]);
      holderDb.close();
      results.posix_fcntl_silent_lock_drop = {
        otherProcessWhileHeld: whileHeld,
        otherProcessAfterUnrelatedOpenClose: afterUnrelatedClose,
        lockSilentlyDropped: afterUnrelatedClose === 'ACQUIRED_EXCLUSIVE',
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 3. Shared read transaction (`BEGIN DEFERRED; SELECT 1`) on 0-byte / empty DB acquires NO OS shared lock!
  {
    const dir = mkdtempSync(join(REDTEAM_DIR, 'run-sql-shared-'));
    try {
      const lockDb = join(dir, 'presence.lock.db');
      const emptyShared = await takeShared(lockDb, false);
      const exOnEmpty = await runWorker(['check-exclusive', dir]);
      emptyShared.close();

      // Compare against initialized DB with SELECT from a real table
      const initDb = await tryExclusive(lockDb);
      initDb.close();
      const realShared = await takeShared(lockDb, true);
      const exOnRealTable = await runWorker(['check-exclusive', dir]);
      realShared.close();

      results.sqlite_shared_lock_pitfall = {
        exclusiveSucceededWhileSelect1HeldOnEmptyDb: exOnEmpty === 'ACQUIRED_EXCLUSIVE',
        exOnEmptyResult: exOnEmpty,
        exclusiveBlockedWhileRealTableSelectHeld: exOnRealTable.startsWith('BLOCKED'),
        exOnRealTableResult: exOnRealTable,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log(JSON.stringify(results, null, 2));
}
