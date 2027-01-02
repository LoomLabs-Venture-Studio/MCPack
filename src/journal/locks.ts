/**
 * The journal's lock module (ADR-001 §4.3, §4.7; D-19-02; red team RT-17;
 * 19-FORMAT-DRAFT §1, §11.1; plan 19-03).
 *
 * OS advisory locks (POSIX `fcntl` record locks) through Node's built-in
 * `node:sqlite`, whose unix VFS takes them, so there is no npm dependency.
 * One small SQLite database per lock, in `<journal.dir>/locks/` (0700, made
 * by `dir.ts`): `write.lock`, `presence.lock`, `handover.lock` (22-23) and the
 * duty locks `duty-<name>.lock` (§1).
 *
 * - **Exclusive** is an open `BEGIN EXCLUSIVE` transaction. **Shared** is an
 *   open read transaction that has read the lock table's row. Either ends at
 *   {@link LockProvider.release}, at {@link LockProvider.close}, or with the
 *   process, whatever ends it (the kernel drops its locks).
 * - **Try-locks only.** `busy_timeout` is 0, so a busy lock returns `false`
 *   at once and SQLite's busy handler, which sleeps on the calling thread,
 *   never runs. Waiting and retrying is the caller's (19-08's strategy, from
 *   T-M9). A failed attempt leaves no lock behind, not even the shared lock
 *   SQLite takes on the way to exclusive.
 *
 * Red team RT-17's rules:
 * 1. **One opener.** A POSIX lock is dropped, silently, when its process
 *    closes *any* descriptor of the file. So each lock file has exactly one
 *    connection per process, owned here; a second {@link openJournalLocks}
 *    for the same lock directory in one process is refused (compared by
 *    inode, so a symbolic link or bind mount doesn't get round it); and
 *    nothing else in `src/` names the directory (a test scans for it).
 * 2. **A shared lock reads a real table.** SQLite takes no shared lock for
 *    `SELECT 1` on an empty database, so each lock database gets a one-row
 *    table before its first lock, in rollback-journal mode. A lock file in
 *    WAL mode, whose locks work differently, is refused. While one process
 *    makes the table, another reads the lock as busy. Nobody may take that
 *    for a newer version's hold, so `handover.lock` appears whole
 *    ({@link placeWhole}).
 * 3. The switch retry re-reads the journal's setting: that loop is 19-14's.
 *
 * How a copy waits for a busy lock is `wait.ts`'s (19-08, the strategy T-M9
 * chose): this module only tries. With I-worker (D-19-45) the write lock's one
 * connection lives in a worker thread: {@link JournalLocks.handOver} gives it
 * the file and stops this module from opening it while that worker lives;
 * {@link JournalLocks.handBack}, once the worker's thread has exited, lets a
 * later worker take it (21A-fix1: the store the startup switch reopens).
 *
 * **The process's end.** `process.exit()` and an uncaught error stop the worker
 * threads first, which drops the worker's lock, and only then wait for the file
 * operations in flight: another copy could write under a write that is still to
 * land. So a process that holds the write lock then ends by `SIGKILL`
 * ({@link guardExit}): the kernel keeps its files, and with them its locks,
 * until the operation in flight is over, and one that hadn't begun never does.
 * The first process of a container, which Linux lets nothing inside it kill, has
 * its program replaced instead (`execve`), which does the same.
 * The locks this module holds itself, on the main thread, need none of this:
 * `process.exit()` leaves their files open until the process is gone.
 *
 * **Self-check** (ADR-001 §4.3): with the shared presence lock held, a child
 * process tries to take it exclusively and must be refused; otherwise the
 * filesystem doesn't honour the locks, and startup refuses (§11.1).
 *
 * `node:sqlite` is loaded by a dynamic `import()` when the lock files are
 * opened, so a deployment without a journal never sees its
 * ExperimentalWarning on Node 22 (accepted by the board in 19-02). An
 * `import()`, not `process.getBuiltinModule`, so the static guards' import
 * scan sees it (IE-9, W8-L3).
 *
 * **Not in a single-file program** (SEA): `process.execPath` is then the
 * program itself, so the self-check's child would start the program again,
 * and that one the next. {@link openJournalLocks} refuses there before it
 * opens or starts anything.
 *
 * @since v2.0 (Phase 19)
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, linkSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isSea } from 'node:sea';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isMainThread } from 'node:worker_threads';
import { locksDir } from './dir.js';

/**
 * The journal's locks (§1): the write lock, taken for each batch; the
 * presence lock, shared for a copy's lifetime and exclusive for offline
 * commands and switches; the handover lock, exclusive for a newer version
 * that takes the journal over (22-23, `handover.ts`); one lock per single duty
 * (ADR-001 §4.7).
 *
 * @since v2.0 (Phase 19)
 */
export const LOCK_NAMES = Object.freeze([
  'write',
  'presence',
  'handover',
  'duty-listener',
  'duty-events',
  'duty-drain',
  'duty-sweep',
  'duty-compaction',
] as const);

/** @since v2.0 (Phase 19) */
export type LockName = (typeof LOCK_NAMES)[number];

/** @since v2.0 (Phase 19) */
export type LockMode = 'shared' | 'exclusive';

/**
 * Try-locks over the journal's lock files: the seam that in-process tests
 * replace (D-19-35).
 *
 * @since v2.0 (Phase 19)
 */
export interface LockProvider {
  /** Takes the lock exclusively, or returns `false` at once when another process holds it in any mode. */
  tryExclusive(name: LockName): boolean;
  /** Takes the lock shared, or returns `false` at once when another process holds it exclusively. */
  tryShared(name: LockName): boolean;
  /** Releases the lock; does nothing when it isn't held. */
  release(name: LockName): void;
  /** How this process holds the lock, or `null`. */
  held(name: LockName): LockMode | null;
  /**
   * Whether the lock's file is still being made, so that a busy try tells nothing about a holder (22-23). Opens
   * nothing. Absent in a provider without files.
   */
  making?(name: LockName): boolean;
  /** Releases every lock and closes every lock file. */
  close(): void;
}

/**
 * The real {@link LockProvider}, on `node:sqlite`.
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalLocks extends LockProvider {
  /** The lock directory. */
  readonly dir: string;
  /**
   * Hands the write lock's file to its one other opener in this process, the
   * wait strategy's worker thread (19-08, I-worker; D-19-45), and resolves
   * its path. RT-17 rule 1 still holds: until {@link JournalLocks.handBack}
   * this module never opens that file (`tryExclusive('write')` and
   * `tryShared('write')` throw, `held('write')` is null, `release('write')`
   * does nothing), so the worker's connection is the only one. Refused while
   * this module holds the lock, while the file is handed over (a second
   * worker would be a second opener), and after close.
   */
  handOver(name: 'write'): string;
  /**
   * Ends a hand-over (21A-fix1): the worker's thread has exited, and its
   * connection with it, so nothing in this process has the file open and it
   * may be handed over again (a file store opened again after a refused open:
   * the startup switch's second store, 19-15). Called by the worker's own
   * write lock when its thread exits, never before. Refused when the file
   * isn't handed over; does nothing after close.
   */
  handBack(name: 'write'): void;
  /**
   * The startup self-check: needs the shared presence lock held. Rejects
   * with the §11.1 text when a child process could take it exclusively.
   */
  selfCheck(): Promise<void>;
}

/**
 * Another process's attempt at an exclusive lock: refused (`'blocked'`), or
 * taken and released at once (`'acquired'`).
 *
 * @since v2.0 (Phase 19)
 */
export type LockProbeAnswer = 'blocked' | 'acquired';

/** @since v2.0 (Phase 19) */
export interface JournalLocksOptions {
  /** The self-check's child process. Default {@link probeExclusiveInChild}; tests stub it. */
  readonly probe?: (lockFile: string) => Promise<LockProbeAnswer>;
}

/**
 * The §11.1 refusal when the self-check's child took a lock this process
 * holds.
 *
 * @since v2.0 (Phase 19)
 */
export const LOCK_SELF_CHECK_REFUSAL =
  "MCPack: the journal lock self-check failed: a lock this process holds didn't block another process. The journal's filesystem can't hold the journal.";

/**
 * The refusal in a single-file program (module comment).
 *
 * @since v2.0 (Phase 22)
 */
export const SINGLE_FILE_REFUSAL =
  "MCPack: the journal can't be used in a single-file program (SEA): the lock self-check runs process.execPath as Node, and there it is the program itself, which would start again and again. Run the program with node.";

/** Lock directories open in this process, by device and inode (RT-17 rule 1). */
const openDirs = new Set<string>();

const SQLITE_BUSY = 5;

/** `SQLITE_BUSY` or one of its extended codes: another process holds the lock. */
function isBusy(err: unknown): boolean {
  const errcode = (err as { errcode?: unknown } | null)?.errcode;
  return typeof errcode === 'number' && (errcode & 0xff) === SQLITE_BUSY;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface Connection {
  readonly db: DatabaseSync;
  /** Reads the lock table's row; `null` until the table is known to exist. */
  read: StatementSync | null;
  mode: LockMode | null;
}

const CREATE_TABLE =
  'CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY CHECK (id = 1), v INTEGER NOT NULL); ' +
  'INSERT OR IGNORE INTO lock (id, v) VALUES (1, 0);';

/** Creates the one-row table if missing (RT-17 rule 2). Throws `SQLITE_BUSY` when another process is in the way. */
function prepareTable(c: Connection): void {
  if (c.read !== null) return;
  const { n } = c.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'lock'").get() as {
    n: number;
  };
  if (n === 0) {
    c.db.exec('BEGIN IMMEDIATE');
    try {
      c.db.exec(CREATE_TABLE);
      c.db.exec('COMMIT');
    } catch (err) {
      c.db.exec('ROLLBACK');
      throw err;
    }
  }
  const { journal_mode: mode } = c.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
  if (mode === 'wal') throw new Error('it is in WAL mode, whose locks work differently');
  c.read = c.db.prepare('SELECT v FROM lock WHERE id = 1');
}

/**
 * Makes the lock file with its table under a name of its own, then links it
 * into place, so no other process ever sees it half made or locked by its
 * maker. The connection is closed before the link, so the file has no opener
 * then (RT-17 rule 1). Where that fails (no hard links), the file is made in
 * place like the others.
 */
function placeWhole(file: string, make: (path: string) => DatabaseSync): void {
  if (existsSync(file)) return removeLeft(file);
  const own = `${file}.${randomUUID()}`;
  try {
    const db = make(own);
    try {
      db.exec(CREATE_TABLE);
    } finally {
      db.close();
    }
    linkSync(own, file);
  } catch {
    // Another copy placed it first, or it is made in place.
  } finally {
    rmSync(own, { force: true });
  }
}

/** How old a file of {@link placeWhole}'s must be before another start removes it. */
const LEFT_AGE_MS = 60_000;

/**
 * Removes what a start killed inside {@link placeWhole} left beside the lock file (22-23). Called only with the lock
 * file in place, and then nobody needs such a file any more, not even a start that was paused while making it: it can't
 * put its own in place (the name is taken) and goes on with the one that is there. The age, by the wall clock, only
 * keeps starts of the same moment out of each other's way.
 */
function removeLeft(file: string): void {
  try {
    for (const name of readdirSync(dirname(file))) {
      if (!name.startsWith(`${basename(file)}.`) || !/^[0-9a-f-]{36}(-journal)?$/.test(name.slice(basename(file).length + 1))) continue;
      const left = join(dirname(file), name);
      if (Date.now() - statSync(left).mtimeMs > LEFT_AGE_MS) rmSync(left, { force: true });
    }
  } catch {
    // Another start removed one meanwhile, or it can't be removed: it does no harm where it is.
  }
}

/** Opens the lock transaction. Throws `SQLITE_BUSY` when another process holds a conflicting lock, leaving none. */
function lock(c: Connection, mode: LockMode): void {
  if (mode === 'exclusive') {
    c.db.exec('BEGIN EXCLUSIVE');
    return;
  }
  c.db.exec('BEGIN');
  try {
    c.read!.get();
  } catch (err) {
    // The read transaction is still open: end it, so no lock is kept.
    c.db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Opens the journal's lock files under `<journalDir>/locks/`, which
 * `prepareJournalDir` made. Each file is opened on its first use. Refused
 * in a single-file program, and when this process already has them open
 * (RT-17 rule 1).
 *
 * @since v2.0 (Phase 19)
 */
export async function openJournalLocks(journalDir: string, options: JournalLocksOptions = {}): Promise<JournalLocks> {
  if (isSea()) throw new Error(SINGLE_FILE_REFUSAL);
  const { DatabaseSync } = await import('node:sqlite');
  const dir = locksDir(journalDir);
  // From here to the registration nothing awaits, so two concurrent opens can't both pass.
  // stat opens nothing, so it can't drop a lock.
  const stats = statSync(dir);
  const key = `${stats.dev}:${stats.ino}`;
  if (openDirs.has(key)) {
    throw new Error(
      "MCPack: the journal's lock files are already open in this process; a second opener would silently drop their locks (red team RT-17).",
    );
  }
  openDirs.add(key);

  const probe = options.probe ?? ((file: string) => probeExclusiveInChild(file));
  const connections = new Map<LockName, Connection>();
  const handed = new Set<LockName>();
  let closed = false;

  const fileOf = (name: LockName): string => join(dir, `${name}.lock`);

  const open = (name: LockName): Connection => {
    if (name === 'handover') placeWhole(fileOf(name), (path) => new DatabaseSync(path));
    const c: Connection = { db: new DatabaseSync(fileOf(name)), read: null, mode: null };
    connections.set(name, c);
    c.db.exec('PRAGMA busy_timeout = 0');
    return c;
  };

  const attempt = (name: LockName, mode: LockMode): boolean => {
    if (closed) throw new Error("MCPack: the journal's lock files are closed.");
    if (!(LOCK_NAMES as readonly string[]).includes(name)) throw new Error(`MCPack: internal: unknown journal lock "${name}".`);
    if (handed.has(name)) {
      throw new Error(`MCPack: internal: the ${name} lock was handed to its worker thread; a second opener would silently drop its lock (red team RT-17).`);
    }
    const existing = connections.get(name);
    if (existing !== undefined && existing.mode !== null) {
      throw new Error(`MCPack: internal: this process already holds the ${name} lock (${existing.mode}); release it first.`);
    }
    try {
      const c = existing ?? open(name);
      prepareTable(c);
      lock(c, mode);
      c.mode = mode;
      return true;
    } catch (err) {
      if (isBusy(err)) return false;
      throw new Error(`MCPack: the journal lock file ${name}.lock can't be used: ${messageOf(err)}.`, { cause: err });
    }
  };

  return {
    dir,
    tryExclusive: (name) => attempt(name, 'exclusive'),
    tryShared: (name) => attempt(name, 'shared'),

    release(name) {
      const c = connections.get(name);
      if (c === undefined || c.mode === null) return;
      c.db.exec('ROLLBACK');
      c.mode = null;
    },

    held: (name) => connections.get(name)?.mode ?? null,

    // SQLite's rollback journal lies beside the file from the first step of making its table until the last, which
    // completes the table. A holder of the whole file writes nothing, so it never has one.
    making: (name) => existsSync(`${fileOf(name)}-journal`),

    handOver(name) {
      if (closed) throw new Error("MCPack: the journal's lock files are closed.");
      if (handed.has(name)) throw new Error(`MCPack: internal: the ${name} lock was already handed over.`);
      const existing = connections.get(name);
      if (existing !== undefined) {
        if (existing.mode !== null) throw new Error(`MCPack: internal: this process holds the ${name} lock (${existing.mode}); release it before handing it over.`);
        // Holding no lock on it, so closing it drops nothing; the worker's connection is then the only one.
        existing.db.close();
        connections.delete(name);
      }
      handed.add(name);
      return fileOf(name);
    },

    handBack(name) {
      if (closed) return;
      if (!handed.has(name)) throw new Error(`MCPack: internal: the ${name} lock isn't handed over, so it can't be handed back.`);
      handed.delete(name);
    },

    close() {
      if (closed) return;
      closed = true;
      // Closing a connection ends its transaction, and its lock with it.
      for (const c of connections.values()) c.db.close();
      connections.clear();
      openDirs.delete(key);
    },

    async selfCheck() {
      if (connections.get('presence')?.mode !== 'shared') {
        throw new Error('MCPack: internal: the journal lock self-check needs the shared presence lock held.');
      }
      let answer: LockProbeAnswer;
      try {
        answer = await probe(fileOf('presence'));
      } catch (err) {
        throw new Error(
          `MCPack: the journal lock self-check failed: its child process gave no answer (${messageOf(err)}), so the journal's locks can't be trusted.`,
          { cause: err },
        );
      }
      if (answer !== 'blocked') throw new Error(LOCK_SELF_CHECK_REFUSAL);
    },
  };
}

// ─── The process's end (module comment) ───────────────────────────────────────

/** For each write lock whose worker thread lives: whether this process took it and hasn't released it. */
const writeLocks = new Set<() => boolean>();

/** The uncaught error that is ending the process. */
let fatal: { readonly error: unknown } | undefined;

/** Keeps an error that nothing handles: Node prints it only after the `exit` event, which a killed process doesn't reach. */
function keepFatal(error: unknown): void {
  if (process.listenerCount('uncaughtException') === 0 && !process.hasUncaughtExceptionCaptureCallback()) fatal = { error };
}

/** The first process of a container (PID 1): Linux delivers no signal that such a process sends itself, `SIGKILL` included. */
const isFirst = (): boolean => process.platform === 'linux' && process.pid === 1;

/** Node's `process.execve`, from 22.15 on; `args` begins with the program's own name. */
const execveOf = (): ((file: string, args: readonly string[], env: Readonly<Record<string, string>>) => void) | undefined =>
  (process as { execve?: (file: string, args: readonly string[], env: Readonly<Record<string, string>>) => void }).execve;

/**
 * The operator line when a process that holds the write lock ends **[DOCUMENTED]**: by `SIGKILL`, or, as the first process
 * of a container, with its own code.
 *
 * @since v2.0 (Phase 22)
 */
export function endedHoldingLine(code: number, first = isFirst()): string {
  return (
    `MCPack: this process was ending with exit code ${code} while it held the journal's write lock, so a write may still be in flight. ` +
    (first ? 'It ends once that write is over: no other copy can write before.' : 'It ends by SIGKILL instead: no other copy can write before that write is over.')
  );
}

/**
 * The operator line at the start of a gate that is the first process of a container on a Node without `execve`, where nothing
 * keeps the write lock to the end of a write **[DOCUMENTED]**; undefined for every other gate.
 *
 * @since v2.0 (Phase 22)
 */
export function firstProcessWarning(): string | undefined {
  if (!isFirst() || execveOf() !== undefined) return undefined;
  return (
    `MCPack: warning: the gate is the first process of its container (PID 1), and on Node ${process.version} MCPack can't keep the journal's write lock ` +
    'to the end of a write if the program exits during it. Start the container with an init (docker run --init), or use Node 22.15 or later.'
  );
}

/**
 * What ends this process so that the kernel keeps its files, and with them its locks, until the operation in flight is
 * over; undefined where nothing does.
 *
 * For the first process of a container that is another program in its place: the kernel first ends every other thread,
 * waiting for the operation in flight, and only then closes the files. The new program, Node itself with an empty
 * environment, only exits with `code`. Node aborts the process when `execve` fails, which could write a core file with the
 * keys in it: a Node that isn't there any more is therefore not asked for.
 */
function endKeepingLocks(code: number): (() => void) | undefined {
  if (!isFirst()) return () => void process.kill(process.pid, 'SIGKILL');
  const execve = execveOf();
  if (execve === undefined) return undefined;
  try {
    accessSync(process.execPath, constants.X_OK);
  } catch {
    return undefined;
  }
  return () => execve.call(process, process.execPath, [process.execPath, '-e', `process.exit(${code})`], {});
}

/** The `exit` listener: a process that holds a write lock ends by {@link endKeepingLocks}; any other, as it was going to. */
function endHolding(code: number): void {
  if (![...writeLocks].some((held) => held())) return;
  const end = endKeepingLocks(code);
  if (end === undefined) return;
  try {
    if (fatal !== undefined) console.error(fatal.error);
    console.error(endedHoldingLine(code));
  } finally {
    end();
  }
}

/**
 * Guards the process's end for a write lock that a worker thread holds (module comment), until the returned function is
 * called, once that thread has exited. `held` is asked as the process exits. All the locks of a process share one `exit`
 * listener, and none is left without a lock.
 *
 * Only on the main thread: in a worker, `exit` is that thread's end, and `SIGKILL` would end the whole process.
 *
 * @since v2.0 (Phase 22)
 */
export function guardExit(held: () => boolean): () => void {
  if (!isMainThread) return () => undefined;
  if (writeLocks.size === 0) process.on('uncaughtExceptionMonitor', keepFatal).on('exit', endHolding);
  writeLocks.add(held);
  return () => {
    if (writeLocks.delete(held) && writeLocks.size === 0) process.off('uncaughtExceptionMonitor', keepFatal).off('exit', endHolding);
  };
}

/**
 * The child's script (CommonJS, run with `node -e`): try the lock file
 * exclusively once, release at once, and print `blocked`, `acquired` or
 * `error: …`. It never creates a missing lock file.
 */
const PROBE_SOURCE = `
let answer;
try {
  const file = process.argv[1];
  if (!require('node:fs').existsSync(file)) throw new Error('no lock file at ' + file);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    try {
      db.exec('BEGIN EXCLUSIVE');
      db.exec('ROLLBACK');
      answer = 'acquired';
    } catch (err) {
      if ((err.errcode & 0xff) !== 5) throw err;
      answer = 'blocked';
    }
  } finally {
    db.close();
  }
} catch (err) {
  answer = 'error: ' + (err && err.message);
}
process.stdout.write(answer);
`;

/**
 * The self-check child's environment (19-08; the 19-03 carry, CTO decision
 * 5). In an Electron host, such as a desktop extension's utility process,
 * `process.execPath` is Electron, which runs a script as Node only with
 * `ELECTRON_RUN_AS_NODE=1`; without it the self-check failed closed there.
 * Elsewhere `undefined`: the child inherits this process's environment.
 *
 * @since v2.0 (Phase 19)
 */
export function probeChildEnv(
  versions: NodeJS.ProcessVersions = process.versions,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv | undefined {
  if (typeof versions['electron'] !== 'string') return undefined;
  return { ...env, ELECTRON_RUN_AS_NODE: '1' };
}

/**
 * Asks a child process to take `lockFile` exclusively, once, without waiting
 * (the self-check's other process). Rejects when the child gives no answer
 * within `timeoutMs` (default 10 s) or reports an error. In an Electron host
 * the child runs as Node ({@link probeChildEnv}); `versions` and `env` are
 * the host's, for tests.
 *
 * @since v2.0 (Phase 19)
 */
export function probeExclusiveInChild(
  lockFile: string,
  options: { readonly timeoutMs?: number; readonly versions?: NodeJS.ProcessVersions; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<LockProbeAnswer> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const env = probeChildEnv(options.versions, options.env);
  return new Promise<LockProbeAnswer>((resolve, reject) => {
    execFile(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '-e', PROBE_SOURCE, lockFile],
      { timeout: timeoutMs, encoding: 'utf8', windowsHide: true, ...(env === undefined ? {} : { env }) },
      (err, stdout) => {
        if (err === null && (stdout === 'blocked' || stdout === 'acquired')) {
          resolve(stdout);
          return;
        }
        reject(new Error(err?.killed === true ? `timed out after ${timeoutMs} ms` : stdout.trim() || `exit code ${String(err?.code)}`));
      },
    );
  });
}
