/**
 * Keeps ADR-004's contract text identical to src/contracts-v0.ts.
 *   node check-contracts.ts          # verify (exit 1 on mismatch)
 *   node check-contracts.ts --write  # replace the <!-- CONTRACTS --> marker or the existing block
 */
import { readFileSync, writeFileSync } from 'node:fs';

const adrUrl = new URL('../ADR-004-interface-contracts-v0.md', import.meta.url);
const src = readFileSync(new URL('./src/contracts-v0.ts', import.meta.url), 'utf8').trimEnd();
const adr = readFileSync(adrUrl, 'utf8');
const block = '```ts\n' + src + '\n```';
const re = /## Contracts \(v0\)\n\n(?:<!-- CONTRACTS -->|```ts\n[\s\S]*?\n```)/;
if (!re.test(adr)) { console.error('ADR-004: contracts section not found'); process.exit(1); }
const expected = adr.replace(re, `## Contracts (v0)\n\n${block}`);
if (process.argv.includes('--write')) { writeFileSync(adrUrl, expected); console.log('ADR-004 contracts block written'); }
else if (expected !== adr) { console.error('ADR-004 contracts block differs from src/contracts-v0.ts'); process.exit(1); }
else console.log('ADR-004 contracts block matches src/contracts-v0.ts');
