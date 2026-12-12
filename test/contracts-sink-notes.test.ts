/**
 * What docs/contracts.md and the suite's doc comments say about the sink and store checks (20-RV-8): the sentences a
 * reader relies on stay. Words, not punctuation: a rewrite may keep the meaning.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const DOC = readFileSync(new URL('../docs/contracts.md', import.meta.url), 'utf8');
const STORE_SOURCE = readFileSync(new URL('../src/conformance/store.ts', import.meta.url), 'utf8');

/** The text of `DOC` from `heading` to the next line that starts a section or a bold lead. */
const section = (start: string): string => {
  const at = DOC.indexOf(start);
  expect(at).toBeGreaterThan(-1);
  return DOC.slice(at, at + 3_000);
};

describe('20-RV-8: what the contracts page says', () => {
  it('§15.1 step 8: the sink may be written to by another copy only safely if it conforms to rule 3; the file sink rests on the drain lock, except for a local write that hangs past the bound', () => {
    const step = section('- **The journal** flushes whatever is still queued');
    expect(step).toMatch(/safe for a sink that conforms to rule 3/);
    expect(step).toMatch(/file sink is protected across processes by the drain's lock/);
    expect(step).toMatch(/not safe in this one case: a local write, or a checkpoint append to its `checkpoints.jsonl`, that hangs past this bound/);
    expect(step).not.toMatch(/which is safe because a conforming sink is idempotent/);
  });

  it('§9.4 rule 3 and I4: writes that start at the same moment', () => {
    expect(section('3. **Idempotent by `evidenceSeq`**')).toMatch(/start at the same moment/);
    expect(section('| I4 | idempotent_ack |')).toMatch(/started at the same moment/);
  });

  it('§14.6: a cache shared within a process can pass the suite and duplicate across processes (R2-6)', () => {
    const limits = section('### 14.6 What the suite can');
    expect(limits).toMatch(/idempotence rests on a cache shared within its process/);
    expect(limits).toMatch(/keep the check in the storage/);
  });

  it('a store that never answers while it is down costs one more 10 s deadline per check, beside the 2.5 minutes, in the docs and in the doc comment (R2-9)', () => {
    for (const text of [section('**A store that never answers.**'), STORE_SOURCE.slice(STORE_SOURCE.indexOf('Checks a checkpoint store against ADR-004 v1'))]) {
      expect(text).toMatch(/about 2\.5 minutes/);
      expect(text).toMatch(/never answers while it is down/);
      expect(text).toMatch(/one\s+(?:\*\s+)?more 10 s deadline/);
    }
  });
});
