/**
 * P1-4: decision IDs from a refilled pool of `crypto.randomBytes`. Same
 * format and source as one `randomBytes(16)` per call; each 16 bytes of a
 * draw make one ID, in order, never used again. `randomBytes` is wrapped
 * (it still answers with real random bytes) so the test can see the draws
 * and give one draw known bytes.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { newDecisionId } from '../src/pipeline/refusals.js';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});

const FORMAT = /^dec_[A-Za-z0-9_-]{22}$/;

describe('P1-4: decision IDs', () => {
  it('are dec_ plus 128 random bits in base64url and never repeat, across many draws', () => {
    const ids = Array.from({ length: 2000 }, () => newDecisionId());
    expect(ids.every((id) => FORMAT.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids.slice(0, 8)) expect(Buffer.from(id.slice(4), 'base64url')).toHaveLength(16);
  });

  it('take one draw of 256 IDs from crypto.randomBytes, each its own 16 bytes in order, then draw again', () => {
    const draws = vi.mocked(randomBytes);
    // The next draw: 16-byte slice k filled with byte k.
    draws.mockImplementationOnce(((size: number) => {
      const bytes = Buffer.alloc(size);
      for (let k = 0; k < size / 16; k += 1) bytes.fill(k, k * 16, (k + 1) * 16);
      return bytes;
    }) as typeof randomBytes);
    // Use up what is left of the current draw, up to the first ID of the next one.
    const before = draws.mock.calls.length;
    let first = newDecisionId();
    while (draws.mock.calls.length === before) first = newDecisionId();
    expect(draws.mock.calls.at(-1)).toEqual([4096]);
    const ids = [first, ...Array.from({ length: 255 }, () => newDecisionId())];
    expect(ids).toEqual(Array.from({ length: 256 }, (_, k) => `dec_${Buffer.alloc(16, k).toString('base64url')}`));
    expect(draws.mock.calls.length).toBe(before + 1);
    // The draw is used up: the next ID comes from a new one.
    expect(newDecisionId()).toMatch(FORMAT);
    expect(draws.mock.calls.length).toBe(before + 2);
    expect(draws.mock.calls.at(-1)).toEqual([4096]);
  });
});
