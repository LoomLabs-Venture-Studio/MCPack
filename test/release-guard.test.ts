/**
 * The release guard (plan 18-21, D-18-07): `scripts/release-guard.mjs`, run
 * first in `prepublishOnly`, refuses to publish while `package.json` has
 * `"mcpack": { "enforceReady": false }`, and passes only when it is `true`.
 * Each case runs the script in its own process, in a temporary directory
 * holding a `package.json` copy.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD = join(ROOT, 'scripts', 'release-guard.mjs');
const REPO_PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Run the guard in a fresh directory whose package.json holds `content` (none when undefined). */
function runGuard(content: string | undefined): { status: number | null; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-release-guard-'));
  dirs.push(dir);
  if (content !== undefined) writeFileSync(join(dir, 'package.json'), content);
  const run = spawnSync(process.execPath, [GUARD], { cwd: dir, encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** The repository's package.json with its `mcpack` field replaced (or removed when `undefined`). */
function withMcpack(mcpack: unknown): string {
  const copy: Record<string, unknown> = { ...REPO_PKG };
  if (mcpack === undefined) delete copy.mcpack;
  else copy.mcpack = mcpack;
  return JSON.stringify(copy, null, 2);
}

describe('release guard (18-21, D-18-07)', () => {
  it('refuses to publish while package.json has "mcpack": { "enforceReady": false }', () => {
    const run = runGuard(withMcpack({ enforceReady: false }));
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/^MCPack release guard: /);
    expect(run.stderr).toContain('"enforceReady": false');
    expect(run.stderr).toContain('No build before Phase 19 can enforce');
    expect(run.stderr.trim().split('\n')).toHaveLength(1);
  });

  it('passes when "enforceReady" is true (what Phase 19 sets)', () => {
    const run = runGuard(withMcpack({ enforceReady: true }));
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.stdout).toMatch(/^MCPack release guard: mcpack\.enforceReady is true/);
  });

  it.each([
    ['no mcpack field', withMcpack(undefined)],
    ['mcpack not an object', withMcpack(true)],
    ['mcpack null', withMcpack(null)],
    ['enforceReady missing', withMcpack({})],
    ['enforceReady the string "true"', withMcpack({ enforceReady: 'true' })],
    ['enforceReady 1', withMcpack({ enforceReady: 1 })],
    ['package.json not an object', '[]'],
    ['package.json null', 'null'],
  ])('fails closed: %s is refused', (_label, content) => {
    const run = runGuard(content);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/^MCPack release guard: package\.json must have "mcpack": \{ "enforceReady": true \} to publish/);
  });

  it.each([
    ['package.json that is not JSON', '{ "mcpack": '],
    ['no package.json at all', undefined],
  ])('fails closed: %s is refused', (_label, content) => {
    const run = runGuard(content);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/^MCPack release guard: could not read package\.json/);
  });

  it('the repository itself is refused until Phase 19: enforceReady is false and prepublishOnly runs the guard first', () => {
    expect(REPO_PKG.mcpack).toEqual({ enforceReady: false });
    const scripts = REPO_PKG.scripts as Record<string, string>;
    expect(scripts.prepublishOnly.startsWith('node scripts/release-guard.mjs && ')).toBe(true);
    const run = runGuard(JSON.stringify(REPO_PKG));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('"enforceReady": false');
  });
});
