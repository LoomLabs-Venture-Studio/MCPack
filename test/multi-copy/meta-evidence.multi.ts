/**
 * Evidence `meta` across two copies (21A-23; Phase 21 contracts draft 3.5's "Tag checks"; plan check m19).
 *
 * Two watch copies over one journal, under the `raw` profile, each forward calls whose `_meta` holds objects (each a
 * `redacted` tag under the content key) and scalars, at the same time. Every `authorized` record carries its `meta`
 * with a hash and its tags, the copies' batches interleave in one journal, and the chain and `mcpack journal verify`
 * pass, `meta`'s tags included.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyEvidenceChain } from '../../src/evidence/verify.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { MCPACK_EXIT, runMcpackCli } from '../../src/journal/tool.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const CALLS_PER_COPY = 12;

describe('meta across copies (21A-23)', () => {
  it(
    'two watch copies under raw forward calls with object and scalar _meta at once: every authorized record carries its hash and redacted tags; the chain and mcpack journal verify pass',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-meta-'));
      roots.push(root);
      const d = copyDeployment(root, { evidenceProfile: 'raw' });
      const [a, b] = (await d.startMany(2, { tweak: { mode: 'watch' } })) as [CopyProcess, CopyProcess];
      procs.push(a, b);
      const callerMeta = (copy: string, i: number) => ({
        'example.com/ctx': { copy, i },
        'example.com/list': [copy, i],
        'example.com/n': i,
        'example.com/who': copy,
      });
      const answers = await Promise.all([
        ...Array.from({ length: CALLS_PER_COPY }, (_, i) => a.request<CallAnswer>('callOp', { tool: 'note', args: {}, callerMeta: callerMeta('a', i) })),
        ...Array.from({ length: CALLS_PER_COPY }, (_, i) => b.request<CallAnswer>('callOp', { tool: 'note', args: {}, callerMeta: callerMeta('b', i) })),
      ]);
      expect(answers.map((x) => [x.isError, x.text])).toEqual(Array(2 * CALLS_PER_COPY).fill([false, 'noted']));
      await Promise.all([a.request('runsIdle'), b.request('runsIdle')]);
      await Promise.all([a.request('close'), b.request('close')]);

      const records: Record<string, unknown>[] = [];
      const writers = new Set<unknown>();
      const report = await inspectJournal(d.journalPath, createFileOps(), {
        onBatch: (found) => {
          for (const r of found.records) {
            if (r.kind === 'evidence') records.push(r.record as unknown as Record<string, unknown>);
            if (r.kind === 'evidence' && (r.record as unknown as Record<string, unknown>)['phase'] === 'authorized') writers.add(found.header.writer);
          }
        },
      });
      expect(report.damage, report.message ?? '').toBeNull();
      const authorized = records.filter((r) => r['phase'] === 'authorized');
      expect(authorized).toHaveLength(2 * CALLS_PER_COPY);
      // Both copies wrote them.
      expect(writers.size).toBe(2);
      for (const r of authorized) {
        const meta = r['meta'] as { hash: string; values: Record<string, unknown>; redacted: Record<string, { truncated: boolean; hash: string }> };
        expect(meta.hash).toMatch(/^hmac-sha384:c1:[0-9a-f]{96}$/);
        expect(Object.keys(meta.values)).toEqual(['example.com/n', 'example.com/who']);
        expect(Object.keys(meta.redacted)).toEqual(['example.com/ctx', 'example.com/list']);
        for (const tag of Object.values(meta.redacted)) expect(tag.hash).toMatch(/^hmac-sha384:c1:[0-9a-f]{96}$/);
      }
      const chain = verifyEvidenceChain(records, { setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } });
      expect(chain).toMatchObject({ ok: true, records: records.length });
      let err = '';
      const code = await runMcpackCli(['journal', 'verify', d.journalDir], { stdout: { write: () => true }, stderr: { write: (t: string) => (err += t) } });
      expect([code, err]).toEqual([MCPACK_EXIT.ok, '']);
    },
    120_000,
  );
});
