/**
 * The end-to-end example's Stripe check takes only a test-mode key (plan
 * 20-13b; D-20-10).
 *
 * `npm run example:e2e -- --upstream stripe` reads `STRIPE_SECRET_KEY` and
 * refuses, before anything starts, unless it starts with `sk_test_` or
 * `rk_test_`. The refusal never shows the key, or any part of it.
 *
 * - `stripeKeyProblem` (examples/e2e/stripe.ts) on its own: test-mode keys
 *   pass; live, publishable, empty, missing and malformed keys don't.
 * - The driver itself, spawned as `npx --no-install tsx examples/e2e/run.ts
 *   --upstream stripe` with a fresh TMPDIR: a live key, an empty key and no
 *   key each exit 2 with the refusal, the key isn't in the output, and no run
 *   directory was made (nothing started: no keys, no gate, no upstream).
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripeKeyProblem } from '../examples/e2e/stripe.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN = join(ROOT, 'examples', 'e2e', 'run.ts');

/**
 * Made-up keys in each shape, built at run time from parts, so the source
 * holds no key-shaped literal for a secret scanner to flag. The body is
 * obviously fake: no real key has it.
 */
const FAKE_BODY = 'NOTAREALKEY'.padEnd(24, '0');
const fake = (prefix: string, mode: string, body: string = FAKE_BODY): string => [prefix, mode, body].join('_');
const TEST_SECRET = fake('sk', 'test');
const TEST_RESTRICTED = fake('rk', 'test');
const LIVE_SECRET = fake('sk', 'live');
const LIVE_RESTRICTED = fake('rk', 'live');
const PUBLISHABLE = fake('pk', 'test');
/** In every made-up key's body, so a test can show that no key reached the output. */
const MARKER = 'NOTAREALKEY';

describe('stripeKeyProblem (examples/e2e/stripe.ts)', () => {
  it('passes a test-mode secret key and a test-mode restricted key', () => {
    expect(stripeKeyProblem(TEST_SECRET)).toBeUndefined();
    expect(stripeKeyProblem(TEST_RESTRICTED)).toBeUndefined();
  });

  it.each([
    ['a live secret key', LIVE_SECRET],
    ['a live restricted key', LIVE_RESTRICTED],
    ['a publishable key', PUBLISHABLE],
    ['the prefix alone', 'sk_test_'],
    ['a leading space', ` ${TEST_SECRET}`],
    ['a trailing newline', `${TEST_SECRET}\n`],
    ['a space inside', fake('sk', 'test', `${FAKE_BODY.slice(0, 12)} ${FAKE_BODY.slice(12)}`)],
    ['an upper-case prefix', fake('SK', 'TEST')],
    ['a live key with test inside', fake('sk', 'live_test')],
  ])('refuses %s, and the reason never shows it', (_name, key) => {
    const problem = stripeKeyProblem(key);
    expect(problem).toMatch(/^STRIPE_SECRET_KEY isn't a test-mode key/);
    // Every made-up key but the bare prefix (which the reason names as the rule) carries this marker.
    expect(problem).not.toContain(MARKER);
  });

  it('refuses a missing key and an empty one', () => {
    expect(stripeKeyProblem(undefined)).toMatch(/^STRIPE_SECRET_KEY isn't set/);
    expect(stripeKeyProblem('')).toMatch(/^STRIPE_SECRET_KEY isn't set/);
  });
});

/** The driver with `--upstream stripe`, `STRIPE_SECRET_KEY` as given (unset for undefined), in a fresh TMPDIR. */
function runStripe(key: string | undefined): { readonly status: number | null; readonly output: string; readonly made: readonly string[] } {
  const tmp = mkdtempSync(join(tmpdir(), 'mcpack-e2e-stripe-test-'));
  try {
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmp, TMPDIR: tmp };
    if (key !== undefined) env.STRIPE_SECRET_KEY = key;
    const run = spawnSync('npx', ['--no-install', 'tsx', RUN, '--upstream', 'stripe'], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000 });
    // npx itself may leave a cache or log directory under TMPDIR; a run directory is mcpack-e2e-<random>.
    const made = readdirSync(tmp).filter((name) => name.startsWith('mcpack-e2e-'));
    return { status: run.status, output: `${run.stdout}${run.stderr}`, made };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('npm run example:e2e -- --upstream stripe', () => {
  it.each([
    ['a live secret key', LIVE_SECRET, /STRIPE_SECRET_KEY isn't a test-mode key/],
    ['a live restricted key', LIVE_RESTRICTED, /STRIPE_SECRET_KEY isn't a test-mode key/],
    ['an empty key', '', /STRIPE_SECRET_KEY isn't set/],
    ['no key', undefined, /STRIPE_SECRET_KEY isn't set/],
  ])('refuses %s with exit 2 before anything starts, never printing the key', (_name, key, refusal) => {
    const run = runStripe(key);
    expect(run.output).toMatch(refusal);
    expect(run.status, run.output).toBe(2);
    if (key !== undefined && key !== '') expect(run.output).not.toContain(key);
    expect(run.output).not.toContain(MARKER);
    expect(run.made, 'a run directory under TMPDIR').toEqual([]);
  }, 150_000);
});
