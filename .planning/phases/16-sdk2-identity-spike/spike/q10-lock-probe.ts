/**
 * D8 single-writer lock: evidence for ADR-001's lock choice (added after QA finding F-1).
 *
 * Compares, on the same race QA used (6 processes starting at the same
 * instant, 40 trials, with no lock file and with a stale one):
 *   PROTO  the prototype's O_EXCL pid lock file (src/journal.ts acquireLock)
 *   OSLOCK an OS advisory lock held for the process lifetime (retry loop with
 *          jitter, 2 s deadline, connection closed between attempts), taken through
 *          Node's built-in node:sqlite (SQLite's unix VFS uses POSIX fcntl
 *          locks; PRAGMA locking_mode=EXCLUSIVE keeps the lock until the
 *          connection closes). Each acquisition also bumps a fencing epoch.
 * Plus, for OSLOCK: a second opener through a symlink, release on kill -9,
 * and the epoch sequence. Not covered here: separate pid namespaces (needs
 * Linux containers; fcntl locks live on the inode in the shared kernel, so
 * the pid namespace is irrelevant by construction) and network filesystems
 * (unsupported). Writes results/q10-lock-probe.json.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const self = new URL(import.meta.url).pathname;

/** One attempt: returns the fencing epoch, or throws if another live process holds the lock. */
async function osLockOnce(path: string): Promise<{ db: any; epoch: number }> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE;');
    db.exec('BEGIN EXCLUSIVE');           // "database is locked" if another live process holds it
    db.exec('CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL)');
    db.exec('INSERT INTO lease (id, epoch) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET epoch = epoch + 1');
    const { epoch } = db.prepare('SELECT epoch FROM lease WHERE id = 1').get() as { epoch: number };
    db.exec('COMMIT');                    // exclusive locking mode keeps the lock after COMMIT, until close or exit
    return { db, epoch };
  } catch (e) {
    db.close();                           // a failed attempt must not keep a SHARED lock that blocks the winner
    throw e;
  }
}

/** Acquisition loop: retry with jitter until the deadline, closing the connection between attempts. */
async function osLock(path: string, deadlineMs: number): Promise<{ db: any; epoch: number }> {
  const until = Date.now() + deadlineMs;
  for (;;) {
    try { return await osLockOnce(path); } catch (e) {
      if (Date.now() + 150 > until) throw e;
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 100));
    }
  }
}

if (process.argv[2] === '--child') {
  const [, , , kind, dir, go, hold] = process.argv;
  while (Date.now() < Number(go)) { /* spin to the common start instant */ }
  try {
    if (kind === 'proto') {
      const { Journal } = await import('./src/journal.ts');
      Journal.open(join(dir!, 'journal.log'), 'group');
      process.stdout.write('OK\n');
    } else {
      const { epoch } = await osLock(join(dir!, 'journal.lock.db'), 2000);  // 2 s deadline < 3 s hold: a second success means overlap
      process.stdout.write(`OK ${epoch}\n`);
    }
    setTimeout(() => process.exit(0), Number(hold ?? 400));
  } catch (e) { process.stdout.write(`REFUSED ${(e as Error).message.slice(0, 40)}\n`); process.exit(0); }
} else {
  const run = (args: string[]) => spawn(process.execPath, ['--no-warnings', self, '--child', ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  const out = (k: ReturnType<typeof run>) => new Promise<string>((res) => { let o = ''; k.stdout!.on('data', (d) => (o += d)); k.on('exit', () => res(o.trim())); });
  const results: Record<string, unknown> = { generated_at: new Date().toISOString(), node: process.version, platform: process.platform };

  for (const kind of ['proto', 'oslock'] as const) {
    for (const scenario of ['fresh', 'stale'] as const) {
      let multi = 0, none = 0;
      for (let t = 0; t < 40; t++) {
        const dir = mkdtempSync(join(tmpdir(), `mcpack-lock-${kind}-`));
        if (scenario === 'stale') {
          if (kind === 'proto') writeFileSync(join(dir, 'journal.log.lock'), '999999\n');   // dead pid
          else { const k = run(['oslock', dir, String(Date.now()), '0']); await out(k); }     // previous holder exited
        }
        const go = Date.now() + 700;
        const outs = await Promise.all(Array.from({ length: 6 }, () => out(run([kind, dir, String(go), '3000']))));  // winners hold 3 s, longer than any retry
        const oks = outs.filter((o) => o.startsWith('OK')).length;
        if (oks > 1) multi++; if (oks === 0) none++;
        rmSync(dir, { recursive: true, force: true });
      }
      results[`${kind}_${scenario}`] = { trials: 40, trialsWithMoreThanOneWriter: multi, trialsWithNoWriter: none };
      console.log(`${kind} ${scenario}: ${multi}/40 trials with more than one writer, ${none}/40 with none`);
    }
  }

  // OS lock: symlink path, kill -9 release, epochs
  {
    const dir = mkdtempSync(join(tmpdir(), 'mcpack-lock-extra-'));
    const real = join(dir, 'journal.lock.db');
    const holder = run(['oslock', dir, String(Date.now()), '60000']);
    const first = await new Promise<string>((res) => holder.stdout!.once('data', (d) => res(String(d).trim())));
    const linkDir = mkdtempSync(join(tmpdir(), 'mcpack-lock-link-'));
    symlinkSync(real, join(linkDir, 'journal.lock.db'));
    const viaSymlink = await out(run(['oslock', linkDir, String(Date.now())]));
    holder.kill('SIGKILL');
    await new Promise((r) => holder.on('exit', r));
    const afterKill = await out(run(['oslock', dir, String(Date.now())]));
    results.oslock_extra = { firstHolder: first, secondOpenerViaSymlinkWhileHeld: viaSymlink, openerAfterKill9: afterKill };
    console.log('oslock extra:', JSON.stringify(results.oslock_extra));
    rmSync(dir, { recursive: true, force: true }); rmSync(linkDir, { recursive: true, force: true });
  }

  writeFileSync(new URL('./results/q10-lock-probe.json', import.meta.url), JSON.stringify(results, null, 2));
  process.exit(0);
}
