#!/usr/bin/env node
/**
 * Release guard (plan 18-21, D-18-07; two switches since 19-18, D-19-36 and
 * the board's decision on item 9, 2026-12-10): refuse to publish a build
 * that may enforce where it shouldn't.
 *
 * `package.json` carries two switches, and publishing needs both to be
 * exactly `true`:
 * - `mcpack.enforceReady`: the durable journal is proven (D-19-36). Phase 19
 *   set it, on T-M1 … T-M7, T-M9, T-M10, T-C1 … T-C6, T-D1, T-D2, the D9
 *   tests and the judged durable latency run.
 * - `mcpack.sameUserCheckReady`: Phase 21's separate-OS-user start-up check
 *   exists (ADR-001 decision 11). Until then a build could enforce where the
 *   agent can act as the gate's OS user. Phase 21 sets it, with the board's
 *   OK, once that check is built and tested.
 *
 * Runs first in `prepublishOnly`. Reads `package.json` in the working
 * directory (npm runs lifecycle scripts from the package root). Anything but
 * two own `true` values (a switch `false`, missing or not a boolean, or a
 * `package.json` it can't read) is refused: it prints one
 * `MCPack release guard: …` line to stderr, naming each switch that isn't
 * ready and what it waits for, and exits 1.
 *
 * It writes its one line and sets `process.exitCode`; it never ends the
 * process itself, which can drop a write still queued on a pipe (stdio pipes
 * are asynchronous on POSIX). Node drains the queue before it exits (as
 * `check-invisible-chars.mjs` does since 19-FIX-invisible-check).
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

/** What each switch waits for, when it is `false` and when it is missing or not a boolean. */
const SWITCHES = [
  {
    name: 'enforceReady',
    isFalse: "mcpack.enforceReady is false: the durable journal isn't proven (D-19-36), so no build may enforce.",
    invalid:
      'mcpack.enforceReady is missing or not a boolean; it must be true, set once the durable journal is proven (D-19-36).',
  },
  {
    name: 'sameUserCheckReady',
    isFalse:
      "mcpack.sameUserCheckReady is false: Phase 21's separate-OS-user start-up check doesn't exist yet " +
      "(ADR-001 decision 11), so a build could enforce where the agent can act as the gate's OS user. " +
      "Phase 21 sets it to true, with the board's OK, once that check is built and tested.",
    invalid:
      'mcpack.sameUserCheckReady is missing or not a boolean; it must be true, set by Phase 21 once its ' +
      'separate-OS-user start-up check (ADR-001 decision 11) is built and tested.',
  },
];

/** An own property of a plain JSON object, or undefined. */
function own(value, key) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, key)
    ? value[key]
    : undefined;
}

/**
 * The verdict for the package.json text in the working directory, or for none.
 *
 * @param {string | undefined} text
 * @returns {{ ok: boolean, message: string }}
 */
function verdict(text) {
  let pkg;
  try {
    if (text === undefined) throw new Error('no package.json');
    pkg = JSON.parse(text);
  } catch {
    return { ok: false, message: 'could not read package.json as JSON in the working directory, so publishing is refused.' };
  }

  const field = own(pkg, 'mcpack');
  const reasons = [];
  for (const s of SWITCHES) {
    const value = own(field, s.name);
    if (value === true) continue;
    reasons.push(value === false ? s.isFalse : s.invalid);
  }

  if (reasons.length === 0) {
    return { ok: true, message: 'mcpack.enforceReady and mcpack.sameUserCheckReady are true; publishing may go on.' };
  }
  return { ok: false, message: `publishing is refused. ${reasons.join(' ')}` };
}

let text;
try {
  text = readFileSync(join(process.cwd(), 'package.json'), 'utf8');
} catch {
  text = undefined;
}

const { ok, message } = verdict(text);
// Set the exit code and let the script end: ending the process at once can
// drop a write still queued on a pipe. Node drains the queue before it exits.
if (ok) {
  process.stdout.write(`${PREFIX}${message}\n`);
} else {
  process.stderr.write(`${PREFIX}${message}\n`);
  process.exitCode = 1;
}
