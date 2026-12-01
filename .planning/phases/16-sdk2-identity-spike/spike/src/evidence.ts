/**
 * Evidence buffer prototype (Phase 19 preview). Hash-chained records written
 * through the same journal as the state store. A record is durable before
 * the decision it describes takes effect. Arguments are stored as a keyed
 * hash (HMAC-SHA256 with a per-deployment key), never raw.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Journal } from './journal.ts';
import type { DurabilityMode, RecoveryReport } from './journal.ts';

export type Outcome = 'allow' | 'deny' | 'hold';
export interface EvidenceInput {
  phase: 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'plan' | 'approval';
  decisionId: string;
  principalKey: string;
  tool: string;
  args?: unknown;
  outcome: Outcome;
  rulesFired: string[];
  planId?: string;
  holdId?: string;
  policyHash: string;
  facts?: Record<string, unknown>;
}

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(',')}}`;
}

export class EvidenceBuffer {
  readonly journal: Journal;
  readonly recovery: RecoveryReport;
  private head: string;
  private seq: number;
  private readonly argKey: Buffer;

  private constructor(journal: Journal, recovery: RecoveryReport, argKey: Buffer) {
    this.journal = journal;
    this.recovery = recovery;
    this.argKey = argKey;
    const ev = (recovery.records as any[]).filter((r) => r?.t === 'e');
    this.head = ev.length ? ev[ev.length - 1].hash : 'genesis';
    this.seq = ev.length ? ev[ev.length - 1].seq : 0;
  }

  static open(path: string, mode: DurabilityMode, argKey: Buffer, shared?: { journal: Journal; recovery: RecoveryReport }): EvidenceBuffer {
    const { journal, recovery } = shared ?? Journal.open(path, mode);
    return new EvidenceBuffer(journal, recovery, argKey);
  }

  static newDecisionId(): string { return `dec_${randomUUID()}`; }

  /** Build the next chained record (does not write it). */
  build(e: EvidenceInput): Record<string, unknown> {
    const body = {
      t: 'e', seq: ++this.seq, ts: Date.now(), phase: e.phase, decisionId: e.decisionId,
      principalKey: e.principalKey, tool: e.tool,
      argHash: e.args === undefined ? null : createHmac('sha256', this.argKey).update(canonicalJson(e.args)).digest('base64url'),
      outcome: e.outcome, rulesFired: e.rulesFired, planId: e.planId ?? null, holdId: e.holdId ?? null,
      policyHash: e.policyHash, facts: e.facts ?? null, prev: this.head,
    };
    const hash = createHash('sha256').update(canonicalJson(body)).digest('base64url');
    this.head = hash;
    return { ...body, hash };
  }

  append(e: EvidenceInput): Promise<void> { return this.journal.append([this.build(e)]); }
  appendNoWait(e: EvidenceInput): void { this.journal.appendNoWait([this.build(e)]); }
  async close(): Promise<void> { await this.journal.close(); }

  /** Verify the chain of evidence records in a list of journal records. */
  static verifyChain(records: unknown[]): { ok: boolean; count: number; brokenAt?: number } {
    let prev = 'genesis'; let n = 0;
    for (const r of records as any[]) {
      if (r?.t !== 'e') continue;
      const { hash, ...body } = r;
      if (body.prev !== prev || createHash('sha256').update(canonicalJson(body)).digest('base64url') !== hash) return { ok: false, count: n, brokenAt: body.seq };
      prev = hash; n++;
    }
    return { ok: true, count: n };
  }
}
