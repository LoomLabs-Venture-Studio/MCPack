/**
 * Append-only journal with per-record CRC, group commit, torn-tail recovery
 * and a single-writer lock. Shared by the file StateStore and the evidence
 * buffer (D8: "the same append-and-fsync approach"). Spike prototype.
 *
 * Line format: <json>\t<crc32 hex>\n   (JSON.stringify never emits a raw newline)
 *
 * Durability modes:
 *   'group'      one fsync covers every record appended while the previous
 *                fsync was in flight (no added batching delay)
 *   'per-record' every append gets its own write + fsync, serialized
 *   'none'       write only, never fsync (benchmark control)
 *
 * On macOS, Node's fs.fsync issues fcntl(F_FULLFSYNC) (libuv), so 'group' and
 * 'per-record' pay a full device-cache flush. See bench/fsync-raw.c.
 */
import { openSync, closeSync, readFileSync, existsSync, writeSync, unlinkSync, ftruncateSync, fstatSync, writev, fsync } from 'node:fs';
import { crc32 } from 'node:zlib';

export type DurabilityMode = 'group' | 'per-record' | 'none';

export interface RecoveryReport {
  records: unknown[];
  bytesKept: number;
  bytesTruncated: number;
  tornTail: boolean;
  corruptRecordAt?: number;
  lockTakenOverFromStalePid?: number;
}

export class LockHeldError extends Error { override name = 'LockHeldError'; }
export class JournalFailedError extends Error { override name = 'JournalFailedError'; }

function encode(rec: unknown): Buffer {
  const json = JSON.stringify(rec);
  return Buffer.from(`${json}\t${crc32(json).toString(16).padStart(8, '0')}\n`, 'utf8');
}

/** Parse a journal file. Stops at the first torn or corrupt record; everything after it is untrusted. */
export function readJournal(path: string): { records: unknown[]; validBytes: number; totalBytes: number; tornTail: boolean; corruptAt?: number } {
  if (!existsSync(path)) return { records: [], validBytes: 0, totalBytes: 0, tornTail: false };
  const buf = readFileSync(path);
  const records: unknown[] = [];
  let off = 0;
  while (off < buf.length) {
    const nl = buf.indexOf(0x0a, off);
    if (nl === -1) return { records, validBytes: off, totalBytes: buf.length, tornTail: true };
    const line = buf.subarray(off, nl).toString('utf8');
    const tab = line.lastIndexOf('\t');
    const json = tab === -1 ? '' : line.slice(0, tab);
    const crc = tab === -1 ? '' : line.slice(tab + 1);
    let ok = tab !== -1 && crc32(json).toString(16).padStart(8, '0') === crc;
    let rec: unknown;
    if (ok) { try { rec = JSON.parse(json); } catch { ok = false; } }
    if (!ok) return { records, validBytes: off, totalBytes: buf.length, tornTail: false, corruptAt: off };
    records.push(rec);
    off = nl + 1;
  }
  return { records, validBytes: off, totalBytes: buf.length, tornTail: false };
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Single-writer lock: O_EXCL lock file holding the owner's pid. A lock whose
 * pid is no longer alive is treated as stale and taken over. Limits (stated
 * in ADR-001): local filesystems only; pid reuse can make a stale lock look
 * alive (fails safe: refuses to start).
 */
function acquireLock(lockPath: string): number | undefined {
  let stale: number | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return stale;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(lockPath, 'utf8').trim());
      if (Number.isFinite(pid) && pid > 0 && pidAlive(pid)) throw new LockHeldError(`journal locked by live pid ${pid}`);
      unlinkSync(lockPath);
      stale = pid;
    }
  }
  throw new LockHeldError('could not acquire lock');
}

interface Waiter { resolve: () => void; reject: (e: Error) => void; bufs: Buffer[] }

export class Journal {
  readonly path: string;
  readonly mode: DurabilityMode;
  private fd: number;
  private queue: Waiter[] = [];
  private flushing = false;
  private scheduled = false;
  private failed: Error | undefined;
  private closed = false;
  fsyncCount = 0;
  recordCount = 0;

  private constructor(path: string, mode: DurabilityMode, fd: number) { this.path = path; this.mode = mode; this.fd = fd; }

  /** Take the lock, recover (truncate a torn or corrupt tail), then open for append. Call before accepting calls. */
  static open(path: string, mode: DurabilityMode): { journal: Journal; recovery: RecoveryReport } {
    const stale = acquireLock(`${path}.lock`);
    const r = readJournal(path);
    const fd = openSync(path, existsSync(path) ? 'r+' : 'w+', 0o600);
    if (r.validBytes < r.totalBytes) { ftruncateSync(fd, r.validBytes); }
    const j = new Journal(path, mode, fd);
    (j as any).pos = fstatSync(fd).size;
    return {
      journal: j,
      recovery: { records: r.records, bytesKept: r.validBytes, bytesTruncated: r.totalBytes - r.validBytes, tornTail: r.tornTail, ...(r.corruptAt !== undefined ? { corruptRecordAt: r.corruptAt } : {}), ...(stale !== undefined ? { lockTakenOverFromStalePid: stale } : {}) },
    };
  }

  /** Append records; resolves once they are durable per the journal's mode. Rejects (and the journal fails closed) on I/O error. */
  append(records: unknown[]): Promise<void> {
    if (this.failed) return Promise.reject(this.failed);
    if (this.closed) return Promise.reject(new JournalFailedError('journal closed'));
    const bufs = records.map(encode);
    this.recordCount += records.length;
    return new Promise<void>((resolve, reject) => { this.queue.push({ resolve, reject, bufs }); this.schedule(); });
  }

  /** Append without waiting for durability. Starts a flush of its own. Errors surface on later appends. */
  appendNoWait(records: unknown[]): void {
    this.append(records).catch(() => {});
  }

  private deferred: Buffer[] = [];
  private idleTimer: NodeJS.Timeout | undefined;
  /**
   * Deferred append (supplementary design, not a pre-registered variant):
   * records ride with the next durable batch instead of starting their own
   * fsync. An idle timer (20 ms) flushes them if no durable append follows.
   */
  appendDeferred(records: unknown[]): void {
    if (this.failed || this.closed) return;
    this.deferred.push(...records.map(encode));
    this.recordCount += records.length;
    if (!this.idleTimer) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        if (this.deferred.length) { this.queue.push({ resolve: () => {}, reject: () => {}, bufs: [] }); this.schedule(); }
      }, 20);
      this.idleTimer.unref();
    }
  }

  private schedule(): void {
    if (this.flushing || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; this.flush(); });
  }

  private flush(): void {
    if (this.flushing || this.queue.length === 0) return;
    this.flushing = true;
    const batch = this.mode === 'per-record' ? this.queue.splice(0, 1) : this.queue.splice(0);
    const bufs = [...this.deferred.splice(0), ...batch.flatMap((w) => w.bufs)];
    const pos = (this as any).pos as number;
    writev(this.fd, bufs, pos, (err, written) => {
      if (err) return this.fail(batch, err);
      (this as any).pos = pos + written;
      if (this.mode === 'none') return this.done(batch);
      fsync(this.fd, (err2) => {
        if (err2) return this.fail(batch, err2);
        this.fsyncCount++;
        this.done(batch);
      });
    });
  }

  private done(batch: Waiter[]): void {
    for (const w of batch) w.resolve();
    this.flushing = false;
    if (this.queue.length) this.flush();
  }

  private fail(batch: Waiter[], err: Error): void {
    this.failed = new JournalFailedError(`journal I/O failed: ${err.message}`);
    for (const w of [...batch, ...this.queue.splice(0)]) w.reject(this.failed);
    this.flushing = false;
  }

  /** Test hook: make the next writes fail (simulated disk error). */
  injectFailure(message = 'EIO (injected)'): void { this.failed = new JournalFailedError(message); }

  async close(): Promise<void> {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
    if (this.deferred.length && !this.failed) { this.queue.push({ resolve: () => {}, reject: () => {}, bufs: [] }); this.schedule(); }
    while (this.flushing || this.queue.length || this.scheduled) await new Promise((r) => setTimeout(r, 1));
    this.closed = true;
    closeSync(this.fd);
    try { unlinkSync(`${this.path}.lock`); } catch { /* already gone */ }
  }
}
