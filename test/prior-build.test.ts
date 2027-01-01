/**
 * `test/support/prior-build.ts`: a cached build without its `complete` mark (macOS empties old temporary files), or
 * with a `node_modules` link that leads nowhere (its checkout was deleted), is left as it is, and this run uses a build
 * of its own. Over a repository of one file, built with this checkout's `tsc`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { REPO } from './support/copy-runner.js';
import { priorBuildDist } from './support/prior-build.js';

const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-prior-build-test-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function repository(name = 'repo'): { repo: string; commit: string } {
  const repo = join(ROOT, name);
  mkdirSync(repo);
  writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: '.', types: [] }, files: ['one.ts'] }));
  writeFileSync(join(repo, 'one.ts'), 'export const one = 1;\n');
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'one');
  // Untracked, so not in the archive: where the build finds `tsc`.
  symlinkSync(join(REPO, 'node_modules'), join(repo, 'node_modules'));
  return { repo, commit: git('rev-parse', 'HEAD').trim() };
}

describe('priorBuildDist', { timeout: 120_000 }, () => {
  it('a cache directory without the mark stays, and the build used is this run\'s own; a whole one is reused', () => {
    const { repo, commit } = repository();
    const cache = join(ROOT, 'cache');
    const stale = join(cache, `mcpack-prior-build-${commit}`);
    mkdirSync(join(stale, 'dist'), { recursive: true });
    writeFileSync(join(stale, 'dist', 'left.js'), 'left\n');

    const dist = fileURLToPath(priorBuildDist({ repo, commit, cache, env: {} })!);
    expect(dist).toBe(join(`${stale}.2`, 'dist/'));
    expect(existsSync(join(dist, 'one.js'))).toBe(true);
    expect(readdirSync(join(stale, 'dist'))).toEqual(['left.js']);
    expect(readFileSync(join(stale, 'dist', 'left.js'), 'utf8')).toBe('left\n');
    // Reused by the next run, the stale directory still there.
    expect(fileURLToPath(priorBuildDist({ repo, commit, cache, env: {} })!)).toBe(dist);
    expect(readdirSync(cache).sort()).toEqual([`mcpack-prior-build-${commit}`, `mcpack-prior-build-${commit}.2`]);

    // A first build with the name free takes it.
    const fresh = join(ROOT, 'fresh');
    mkdirSync(fresh);
    expect(fileURLToPath(priorBuildDist({ repo, commit, cache: fresh, env: {} })!)).toBe(join(fresh, `mcpack-prior-build-${commit}`, 'dist/'));
  });

  it('a kept build whose node_modules link is dead stays, and a working one is returned', () => {
    const { repo, commit } = repository('dead-link');
    const cache = join(ROOT, 'dead-link-cache');
    const stale = join(cache, `mcpack-prior-build-${commit}`);
    mkdirSync(join(stale, 'dist'), { recursive: true });
    writeFileSync(join(stale, 'complete'), `${commit}\n`);
    symlinkSync(join(ROOT, 'deleted-checkout', 'node_modules'), join(stale, 'node_modules'));

    const dist = fileURLToPath(priorBuildDist({ repo, commit, cache, env: {} })!);
    expect(dist).toBe(join(`${stale}.2`, 'dist/'));
    expect(existsSync(join(dist, 'one.js'))).toBe(true);
    expect(readdirSync(stale).sort()).toEqual(['complete', 'dist', 'node_modules']);
    // The working one is reused by the next run.
    expect(fileURLToPath(priorBuildDist({ repo, commit, cache, env: {} })!)).toBe(dist);
    expect(readdirSync(cache).sort()).toEqual([`mcpack-prior-build-${commit}`, `mcpack-prior-build-${commit}.2`]);
  });
});
