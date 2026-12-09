#!/usr/bin/env node
/**
 * Release guard (plan 18-21, D-18-07): refuse to publish a build that can't
 * enforce.
 *
 * Phase 18 ships the gate pipeline on an in-memory state store only. Enforce
 * mode with a rulebook or a risk engine refuses that store outside MCPack's
 * own tests until Phase 19's durable journal exists (D-18-07, D-18-36,
 * D-18-52), so no release cut from `main` between Phase 18 and Phase 19
 * can enforce. `package.json` records this as
 * `"mcpack": { "enforceReady": false }`; Phase 19 sets it to `true` with the
 * durable journal.
 *
 * Runs first in `prepublishOnly`. Reads `package.json` in the working
 * directory (npm runs lifecycle scripts from the package root) and passes only
 * when `mcpack.enforceReady` is exactly `true`. Anything else (the field
 * `false`, missing or not a boolean, or a `package.json` it can't read) is
 * refused: it prints one `MCPack release guard: …` line to stderr and exits 1.
 *
 * A guard in a lifecycle script stops an ordinary `npm publish`; it can't stop
 * `npm publish --ignore-scripts`. The board's publish checkpoint stays the
 * control. Node built-ins only; reads no environment variables.
 *
 * Usage: node scripts/release-guard.mjs
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PREFIX = 'MCPack release guard: ';

/** @param {string} message */
function refuse(message) {
  process.stderr.write(`${PREFIX}${message}\n`);
  process.exit(1);
}

let pkg;
try {
  pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
} catch {
  refuse('could not read package.json as JSON in the working directory, so publishing is refused.');
}

const field = pkg !== null && typeof pkg === 'object' ? pkg.mcpack : undefined;
const ready = field !== null && typeof field === 'object' ? field.enforceReady : undefined;

if (ready === true) {
  process.stdout.write(`${PREFIX}mcpack.enforceReady is true; publishing may go on.\n`);
  process.exit(0);
}

if (ready === false) {
  refuse(
    'package.json has "mcpack": { "enforceReady": false }, so publishing is refused. ' +
      'No build before Phase 19 can enforce: enforce mode with a rulebook or a risk engine needs the durable state journal, ' +
      'which Phase 19 adds (D-18-07). Phase 19 sets enforceReady to true.',
  );
}

refuse(
  'package.json must have "mcpack": { "enforceReady": true } to publish, but mcpack.enforceReady is missing or not a boolean, ' +
    'so publishing is refused.',
);
