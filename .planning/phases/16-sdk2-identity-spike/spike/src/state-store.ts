/**
 * StateStore prototype (D8). Two implementations:
 *   MemoryStateStore  tests and stdio only
 *   FileStateStore    journal-backed: CAS batches appended and fsynced,
 *                     single-writer lock, recovery before use
 *
 * Contract used by the gate: `commit` applies a batch atomically if every
 * expected version matches, and resolves after the batch is durable. In this
 * single-process prototype the check-and-apply happens synchronously inside
 * `commit`, so two concurrent reservations can never both pass. A shared-store
 * adapter (v2.x) implements the same CAS contract remotely.
 */
import { Journal } from './journal.ts';
import type { DurabilityMode, RecoveryReport } from './journal.ts';

export interface Versioned<T = unknown> { version: number; value: T }
export interface CommitBatch {
  /** key -> expected version (0 = must not exist). */
  expect?: Record<string, number>;
  /** key -> new value, or null to delete. */
  put: Record<string, unknown | null>;
}
export type CommitResult = { ok: true } | { ok: false; conflict: string };

export interface StateStore {
  readonly durability: 'memory' | 'durable';
  get<T>(key: string): Versioned<T> | undefined;
  /** Atomic CAS batch. Resolves after the batch is durable (file store) or immediately (memory). */
  commit(batch: CommitBatch, opts?: { wait?: boolean }): Promise<CommitResult>;
  close(): Promise<void>;
}

abstract class BaseStore {
  protected view = new Map<string, Versioned>();
  get<T>(key: string): Versioned<T> | undefined { return this.view.get(key) as Versioned<T> | undefined; }
  protected check(batch: CommitBatch): CommitResult {
    for (const [k, v] of Object.entries(batch.expect ?? {})) {
      const cur = this.view.get(k)?.version ?? 0;
      if (cur !== v) return { ok: false, conflict: k };
    }
    return { ok: true };
  }
  protected apply(put: Record<string, unknown | null>): [string, number, unknown | null][] {
    const ops: [string, number, unknown | null][] = [];
    for (const [k, val] of Object.entries(put)) {
      const version = (this.view.get(k)?.version ?? 0) + 1;
      if (val === null) this.view.delete(k); else this.view.set(k, { version, value: val });
      ops.push([k, version, val]);
    }
    return ops;
  }
}

export class MemoryStateStore extends BaseStore implements StateStore {
  readonly durability = 'memory' as const;
  async commit(batch: CommitBatch): Promise<CommitResult> {
    const c = this.check(batch);
    if (!c.ok) return c;
    this.apply(batch.put);
    return c;
  }
  async close(): Promise<void> {}
}

export class FileStateStore extends BaseStore implements StateStore {
  readonly durability = 'durable' as const;
  readonly journal: Journal;
  readonly recovery: RecoveryReport;
  private constructor(journal: Journal, recovery: RecoveryReport) {
    super();
    this.journal = journal;
    this.recovery = recovery;
    for (const rec of recovery.records as any[]) {
      if (rec?.t !== 's') continue;
      for (const [k, version, val] of rec.ops as [string, number, unknown][]) {
        if (val === null) this.view.delete(k); else this.view.set(k, { version, value: val });
      }
    }
  }
  /** Lock, recover, then return a store ready for calls (D8: recovery before accepting calls). */
  static open(path: string, mode: DurabilityMode = 'group', shared?: { journal: Journal; recovery: RecoveryReport }): FileStateStore {
    const { journal, recovery } = shared ?? Journal.open(path, mode);
    return new FileStateStore(journal, recovery);
  }
  async commit(batch: CommitBatch, opts: { wait?: boolean } = {}): Promise<CommitResult> {
    const c = this.check(batch);
    if (!c.ok) return c;
    const ops = this.apply(batch.put);
    const rec = { t: 's', ops };
    if (opts.wait === false) { this.journal.appendNoWait([rec]); return c; }
    await this.journal.append([rec]);
    return c;
  }
  /** Build the record without appending (for a shared journal batch). Applies to the view. */
  stage(batch: CommitBatch): { result: CommitResult; record?: unknown } {
    const c = this.check(batch);
    if (!c.ok) return { result: c };
    return { result: c, record: { t: 's', ops: this.apply(batch.put) } };
  }
  async close(): Promise<void> { await this.journal.close(); }
}
