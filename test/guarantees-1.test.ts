/** IV-1, with a quarter of the 10,000 cases, each judged for all four guarantees (21C contracts §4): `support/guarantees.ts`. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { guarantees } from './support/guarantees.js';

it('the model shares no code with src/: it imports from Node alone', () => {
  const text = readFileSync(new URL('./support/guarantees-model.ts', import.meta.url), 'utf8');
  const from = [...text.matchAll(/(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*['"`]([^'"`]+)['"`]/g)].map(([, name]) => name);
  expect(from).toEqual(['node:crypto', 'node:zlib']);
});

guarantees({ from: 1, count: 2_500, variants: [1] });
