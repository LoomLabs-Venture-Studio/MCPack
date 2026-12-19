/**
 * The generation fence across real copies (21A-04; draft 1.7 parts 1 and 2,
 * and the MODE test's compaction case, C21A-R2-1): a copy of an older
 * generation that is stopped while a newer one starts (and, in the second
 * case, the journal compacts so its `writer` records are replaced by the
 * `mcpack/writers` record) must not authorise one more call when it resumes.
 * No call an older generation authorises is ordered after the newer
 * generation's writer record, in either of its forms: the counting upstream
 * sees none of the resumed copy's calls.
 *
 * Time is never read from the wall clock here: the copies are stopped and
 * resumed by signal, and the test waits on what they answer. The older copy
 * is stopped only while a lock helper holds the journal's write lock
 * (`stopOutsideWriteLock`, 21A-fix6): stopped inside a flush of its own (the
 * call's `completed` record follows the answer by 20 ms), it would keep the
 * lock, and the newer generation's start would wait out its 10 s startup lock
 * wait.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SUPERSEDED_EXIT_CODE } from '../../src/serve.js';
import { copyDeployment, stopOutsideWriteLock } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) {
    proc.signal('SIGCONT');
    await proc.kill().catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-fence-'));
  roots.push(dir);
  return dir;
}

describe('the generation fence across copies', () => {
  it.each([
    { form: 'a writer record', compact: false },
    { form: 'the mcpack/writers record of a compaction', compact: true },
  ])(
    'a copy stopped while a newer generation starts authorises nothing when it resumes ($form): its call is refused and the upstream sees none',
    async ({ compact }) => {
      const d = copyDeployment(root(), { tipCap: 1_000_000, compactionTimers: false });
      const old = await d.start({ generation: 1 });
      procs.push(old);
      expect((await old.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      expect(d.effects('tip')).toHaveLength(1);

      await stopOutsideWriteLock(old, d);
      const next = await d.start({ generation: 2 });
      procs.push(next);
      if (compact) expect(await next.request<{ done: boolean }>('compact')).toMatchObject({ done: true });
      expect((await next.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      expect(d.effects('tip')).toHaveLength(2);

      old.signal('SIGCONT');
      const refused = await old.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^Refused\. \(decision dec_/);
      // Only the two calls before it: the old copy's authorised batch was never written, so its tool never ran.
      expect(d.effects('tip')).toHaveLength(2);
      expect((await old.exited).code).toBe(SUPERSEDED_EXIT_CODE);
      // The newer generation serves on.
      expect((await next.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      expect(d.effects('tip')).toHaveLength(3);
    },
    90_000,
  );

  // 21A-17a: the MODE case with a real watch copy. A watch copy authorises through the same journal batch as an
  // enforce copy (the unreserved path), so the fence applies to it in both forms of the newer generation's record.
  it.each([
    { form: 'a writer record', compact: false },
    { form: 'the mcpack/writers record of a compaction', compact: true },
  ])(
    'a watch copy stopped while an enforce copy of a newer generation starts is refused (journal.superseded) when it resumes ($form), and the upstream sees none',
    async ({ compact }) => {
      const d = copyDeployment(root(), { tipCap: 1_000_000, compactionTimers: false });
      const old = await d.start({ generation: 1, tweak: { mode: 'watch' } });
      procs.push(old);
      expect(await old.request<string>('mode')).toBe('watch');
      expect((await old.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      expect(d.effects('tip')).toHaveLength(1);

      await stopOutsideWriteLock(old, d);
      const next = await d.start({ generation: 2 });
      procs.push(next);
      expect(await next.request<string>('mode')).toBe('enforce');
      if (compact) expect(await next.request<{ done: boolean }>('compact')).toMatchObject({ done: true });
      expect((await next.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      expect(d.effects('tip')).toHaveLength(2);

      old.signal('SIGCONT');
      const refused = await old.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^Refused\. \(decision dec_/);
      expect(d.effects('tip')).toHaveLength(2);
      expect((await old.exited).code).toBe(SUPERSEDED_EXIT_CODE);
      expect((await next.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      expect(d.effects('tip')).toHaveLength(3);
    },
    90_000,
  );
});
