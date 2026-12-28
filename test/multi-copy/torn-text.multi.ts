/**
 * What a caller of a real gate sends never decides how a torn batch is judged (ADR-001 §4.5; `torn-tail-text.test.ts`
 * has every field and every cut).
 *
 * A copy under the `raw` profile, which puts the most in the journal in clear, takes text that a checksum alone would
 * take for a batch header, in each input that reaches the journal as sent, and is killed. The journal cut inside any
 * of those batches, as a crash in that write leaves it, ends in a torn batch: `mcpack journal verify` says so, and the
 * next copy repairs it and starts.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { copyDeployment, journalVerify } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';
import { LIKE_A_HEADER as TEXT } from '../support/header-text.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const plan = (fields: Record<string, unknown>): Record<string, unknown> => ({ goal: 'pay', tools: ['pay'], expires_in_seconds: 60, ...fields });

/** The inputs that reach the journal as sent, the last three only under `raw`. */
const INPUTS: readonly (readonly [what: string, call: Record<string, unknown>])[] = [
  ["a plan's goal", { tool: 'declare_intent', args: plan({ goal: TEXT }) }],
  ['a _meta name', { tool: 'note', args: {}, callerMeta: { [TEXT]: 1 } }],
  ['a _meta value', { tool: 'note', args: {}, callerMeta: { 'example.com/a': TEXT } }],
  ["a refused plan's tool and target", { tool: 'declare_intent', args: plan({ tools: [TEXT], targets: { [TEXT]: [TEXT] } }) }],
  ['an argument and its name', { tool: 'note', args: { [TEXT]: TEXT } }],
];

describe('a torn batch that holds text from a caller', () => {
  it('in each input the journal keeps in clear: verify reports an incomplete batch and the next copy repairs it and starts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-torn-text-'));
    roots.push(root);
    const d = copyDeployment(root, { evidenceProfile: 'raw' });
    const a = await d.start({ tweak: { mode: 'watch' } });
    procs.push(a);
    const from: number[] = [];
    for (const [i, [, call]] of INPUTS.entries()) {
      from.push(readFileSync(d.journalPath).length);
      await a.request<CallAnswer>('callOp', { ...call, operationId: `op_${i}` });
      await a.request('runsIdle');
    }
    await a.kill();

    const bytes = readFileSync(d.journalPath);
    const batches: { readonly offset: number; readonly length: number }[] = [];
    const whole = await inspectJournal(d.journalPath, createFileOps(), { onBatch: ({ offset, header }) => void batches.push({ offset, length: 44 + header.payloadBytes }) });
    expect(whole).toMatchObject({ damage: null, tornTail: null });
    const copy = join(root, 'cut');
    let first: { readonly offset: number; readonly cut: number } | undefined;
    for (const [i, [what]] of INPUTS.entries()) {
      const at = bytes.indexOf(TEXT, from[i]);
      expect(at, `${what} is in the journal as sent`).toBeGreaterThan(0);
      expect(at, what).toBeLessThan(from[i + 1] ?? bytes.length);
      const batch = batches.find(({ offset, length }) => offset <= at && at < offset + length)!;
      for (const cut of [at + TEXT.length, batch.offset + batch.length - 1]) {
        writeFileSync(copy, bytes.subarray(0, cut));
        const report = await inspectJournal(copy, createFileOps());
        expect(report.damage, what).toBeNull();
        expect(report.tornTail, what).toEqual({ offset: batch.offset, bytes: cut - batch.offset });
      }
      first ??= { offset: batch.offset, cut: at + TEXT.length };
    }

    truncateSync(d.journalPath, first!.cut);
    const verify = await journalVerify(d.journalDir);
    expect(verify.code, verify.stderr).toBe(0);
    expect(verify.json).toMatchObject({ damage: null, tail: { offset: first!.offset, bytes: first!.cut - first!.offset } });
    const b = await d.start({ tweak: { mode: 'watch' } });
    procs.push(b);
    expect(readdirSync(join(d.journalDir, 'quarantine'))).toHaveLength(1);
    expect(await b.request<CallAnswer>('callOp', { tool: 'note', args: {}, operationId: 'op_after' })).toEqual({ isError: false, text: 'noted' });
    await b.close();
    expect(await journalVerify(d.journalDir)).toMatchObject({ code: 0, json: { damage: null, tail: null } });
  });
});
