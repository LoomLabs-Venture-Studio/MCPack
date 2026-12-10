/**
 * The release guard (plan 18-21, D-18-07; two switches since 19-18, the
 * board's decision on item 9, 2026-12-10): `scripts/release-guard.mjs`, run
 * first in `prepublishOnly`, lets publishing go on only when `package.json`
 * has `"mcpack": { "enforceReady": true, "sameUserCheckReady": true }`, and
 * refuses everything else with one line naming each switch that isn't ready.
 * Each case runs the script in its own process, in a temporary directory
 * holding a `package.json` copy, with a preload (`--import`) that reports any
 * call of `process.exit` (the guard sets `process.exitCode` instead, so a write still
 * queued on a pipe is never dropped).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD = join(ROOT, 'scripts', 'release-guard.mjs');
const REPO_PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;

const PREFIX = 'MCPack release guard: ';
const REFUSED = `${PREFIX}publishing is refused. `;
const UNREADABLE = `${PREFIX}could not read package.json as JSON in the working directory, so publishing is refused.`;
const ALLOWED = `${PREFIX}mcpack.enforceReady and mcpack.sameUserCheckReady are true; publishing may go on.\n`;

/** Each switch's two refusal reasons, as the guard words them. */
const REASON = {
  enforceReady: {
    false: "mcpack.enforceReady is false: the durable journal isn't proven (D-19-36), so no build may enforce.",
    invalid:
      'mcpack.enforceReady is missing or not a boolean; it must be true, set once the durable journal is proven (D-19-36).',
  },
  sameUserCheckReady: {
    false:
      "mcpack.sameUserCheckReady is false: Phase 21's separate-OS-user start-up check doesn't exist yet " +
      "(ADR-001 decision 11), so a build could enforce where the agent can act as the gate's OS user. " +
      "Phase 21 sets it to true, with the board's OK, once that check is built and tested.",
    invalid:
      'mcpack.sameUserCheckReady is missing or not a boolean; it must be true, set by Phase 21 once its ' +
      'separate-OS-user start-up check (ADR-001 decision 11) is built and tested.',
  },
} as const;

const EXIT_SPY_MARK = 'EXIT-SPY: process.exit was called';
let spyDir: string;
let exitSpy: string; // a file: URL, for --import (a --require preload makes Node read the working directory's package.json first)
beforeAll(() => {
  spyDir = mkdtempSync(join(tmpdir(), 'mcpack-release-guard-spy-'));
  const spyFile = join(spyDir, 'exit-spy.mjs');
  exitSpy = pathToFileURL(spyFile).href;
  writeFileSync(
    spyFile,
    [
      'const original = process.exit;',
      `process.exit = function (code) { process.stderr.write(${JSON.stringify(`${EXIT_SPY_MARK}\n`)}); return original.call(process, code); };`,
      '',
    ].join('\n'),
  );
});
afterAll(() => {
  rmSync(spyDir, { recursive: true, force: true });
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Run the guard in a fresh directory whose package.json holds `content` (none when undefined). */
function runGuard(content: string | undefined): { status: number | null; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-release-guard-'));
  dirs.push(dir);
  if (content !== undefined) writeFileSync(join(dir, 'package.json'), content);
  const run = spawnSync(process.execPath, ['--import', exitSpy, GUARD], { cwd: dir, encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** The repository's package.json with its `mcpack` field replaced (or removed when `undefined`). */
function withMcpack(mcpack: unknown): string {
  const copy: Record<string, unknown> = { ...REPO_PKG };
  if (mcpack === undefined) delete copy.mcpack;
  else copy.mcpack = mcpack;
  return JSON.stringify(copy, null, 2);
}

const MISSING = Symbol('missing');
type SwitchValue = boolean | string | number | null | typeof MISSING;
/** Every kind of value a switch can have: ready, false, missing, and three that aren't booleans. */
const VALUES: readonly [string, SwitchValue][] = [
  ['true', true],
  ['false', false],
  ['missing', MISSING],
  ['the string "true"', 'true'],
  ['1', 1],
  ['null', null],
];

function mcpackOf(enforceReady: SwitchValue, sameUserCheckReady: SwitchValue): Record<string, unknown> {
  const field: Record<string, unknown> = {};
  if (enforceReady !== MISSING) field.enforceReady = enforceReady;
  if (sameUserCheckReady !== MISSING) field.sameUserCheckReady = sameUserCheckReady;
  return field;
}

/** The reason the guard gives for one switch's value, or null when it is ready. */
function reasonFor(name: keyof typeof REASON, value: SwitchValue): string | null {
  if (value === true) return null;
  return value === false ? REASON[name].false : REASON[name].invalid;
}

const COMBINATIONS = VALUES.flatMap(([eLabel, e]) =>
  VALUES.map(([sLabel, s]) => [`enforceReady ${eLabel}, sameUserCheckReady ${sLabel}`, e, s] as const),
);

describe('release guard: two switches (19-18, item 9)', () => {
  it('both switches true: publishing may go on', () => {
    const run = runGuard(withMcpack({ enforceReady: true, sameUserCheckReady: true }));
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.stdout).toBe(ALLOWED);
  });

  it.each(COMBINATIONS)('%s', (_label, enforceReady, sameUserCheckReady) => {
    const run = runGuard(withMcpack(mcpackOf(enforceReady, sameUserCheckReady)));
    const reasons = [reasonFor('enforceReady', enforceReady), reasonFor('sameUserCheckReady', sameUserCheckReady)].filter(
      (r): r is string => r !== null,
    );
    if (reasons.length === 0) {
      expect(run.status).toBe(0);
      expect(run.stderr).toBe('');
      expect(run.stdout).toBe(ALLOWED);
      return;
    }
    // Refused: one line on stderr, naming exactly the switches that aren't ready, enforceReady first.
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe(`${REFUSED}${reasons.join(' ')}\n`);
  });

  it('a switch false names what it waits for: enforceReady the durable journal, sameUserCheckReady Phase 21', () => {
    const journal = runGuard(withMcpack({ enforceReady: false, sameUserCheckReady: true }));
    expect(journal.status).toBe(1);
    expect(journal.stderr).toContain("the durable journal isn't proven");
    expect(journal.stderr).not.toContain('Phase 21');

    const phase21 = runGuard(withMcpack({ enforceReady: true, sameUserCheckReady: false }));
    expect(phase21.status).toBe(1);
    expect(phase21.stderr).toContain("Phase 21's separate-OS-user start-up check doesn't exist yet (ADR-001 decision 11)");
    expect(phase21.stderr).toContain("a build could enforce where the agent can act as the gate's OS user");
    expect(phase21.stderr).not.toContain('durable journal');
  });

  it('only own properties count: a switch on a __proto__ key is missing', () => {
    const run = runGuard(
      `{ "mcpack": { "__proto__": { "enforceReady": true, "sameUserCheckReady": true } }, "name": "x" }`,
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(`${REFUSED}${REASON.enforceReady.invalid} ${REASON.sameUserCheckReady.invalid}\n`);
  });

  it.each([
    ['no mcpack field', withMcpack(undefined)],
    ['mcpack not an object', withMcpack(true)],
    ['mcpack null', withMcpack(null)],
    ['mcpack an array', withMcpack([true, true])],
    ['mcpack empty', withMcpack({})],
    ['package.json not an object', '[]'],
    ['package.json null', 'null'],
  ])('fails closed: %s is refused, both switches named', (_label, content) => {
    const run = runGuard(content);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe(`${REFUSED}${REASON.enforceReady.invalid} ${REASON.sameUserCheckReady.invalid}\n`);
  });

  it.each([
    ['package.json that is not JSON', '{ "mcpack": '],
    ['no package.json at all', undefined],
  ])('fails closed: %s is refused', (_label, content) => {
    const run = runGuard(content);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe(`${UNREADABLE}\n`);
  });

  it('the repository itself is refused until Phase 21: enforceReady true, sameUserCheckReady false, and prepublishOnly runs the guard first', () => {
    expect(REPO_PKG.mcpack).toEqual({ enforceReady: true, sameUserCheckReady: false });
    const scripts = REPO_PKG.scripts as Record<string, string>;
    expect(scripts.prepublishOnly.startsWith('node scripts/release-guard.mjs && ')).toBe(true);
    const run = runGuard(JSON.stringify(REPO_PKG));
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe(`${REFUSED}${REASON.sameUserCheckReady.false}\n`);
    expect(run.stderr).toContain('Phase 21');
  });

  it('never calls process.exit: the source has no call, and no run reaches one (each run carries a spy)', () => {
    const source = readFileSync(GUARD, 'utf8');
    expect(source).not.toMatch(/process\.exit(?!Code)/);
    expect(source).toContain('process.exitCode = 1');
    const cases = [
      withMcpack({ enforceReady: true, sameUserCheckReady: true }),
      withMcpack({ enforceReady: true, sameUserCheckReady: false }),
      withMcpack({ enforceReady: false, sameUserCheckReady: false }),
      withMcpack(undefined),
      '{ "mcpack": ',
      undefined,
    ];
    for (const content of cases) {
      const run = runGuard(content);
      expect(run.stderr).not.toContain(EXIT_SPY_MARK);
      expect(run.stderr.split('\n').filter(Boolean).length + run.stdout.split('\n').filter(Boolean).length).toBe(1);
    }
    // The spy itself works: a script that does call process.exit is caught.
    const dir = mkdtempSync(join(tmpdir(), 'mcpack-release-guard-'));
    dirs.push(dir);
    const caller = join(dir, 'caller.mjs');
    writeFileSync(caller, 'process.exit(3);\n');
    const run = spawnSync(process.execPath, ['--import', exitSpy, caller], { cwd: dir, encoding: 'utf8' });
    expect(run.status).toBe(3);
    expect(run.stderr).toContain(EXIT_SPY_MARK);
  });
});
