/**
 * The repository's open-source hygiene (Phase 22, piece 22-1): the fields npm and GitHub
 * read from `package.json`, the security policy and the contributor guide.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../', import.meta.url);
const read = (file: string): string => readFileSync(new URL(file, ROOT), 'utf8');

const REPO = 'https://github.com/LoomLabs-Venture-Studio/MCPack';
const REPORT_FORM = `${REPO}/security/advisories/new`;

/** A file's text with the line breaks of its paragraphs removed. */
const flat = (file: string): string => read(file).replace(/\s+/g, ' ');

/** The anchor GitHub gives a heading made of words and spaces. */
const anchors = (file: string): string[] =>
  [...read(file).matchAll(/^#{1,6} (.+)$/gm)].map((m) => m[1]!.trim().toLowerCase().replaceAll(' ', '-'));

describe('package.json', () => {
  const pkg = JSON.parse(read('package.json')) as Record<string, unknown>;

  it('names the license the LICENSE file holds', () => {
    expect(pkg.license).toBe('MIT');
    expect(read('LICENSE').startsWith('MIT License')).toBe(true);
  });

  it('names the repository, the home page and the issue tracker', () => {
    expect(pkg.repository).toEqual({ type: 'git', url: `git+${REPO}.git` });
    expect(pkg.homepage).toBe('https://loomlabs-venture-studio.github.io/MCPack/');
    expect(pkg.bugs).toEqual({ url: `${REPO}/issues` });
  });

  it('has the license in the lock file too', () => {
    const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { license?: string }> };
    expect(lock.packages['']?.license).toBe('MIT');
  });
});

describe('SECURITY.md', () => {
  it("sends reports to GitHub's private form", () => {
    expect(read('SECURITY.md')).toContain(`(${REPORT_FORM})`);
  });

  it('says a vulnerability is fixed before it is described', () => {
    expect(flat('SECURITY.md')).toContain('A vulnerability in a released version is fixed before it is described in public.');
  });

  it('says which versions get security fixes', () => {
    // The release check (22-2) reads the 1.1.x row and asks for its end date at the release.
    const rows = read('SECURITY.md')
      .split('\n')
      .filter((line) => line.startsWith('|'));
    expect(rows.find((row) => row.startsWith('| 2.x '))).toMatch(/\| Yes, from the release of 2\.0\.0 \|$/);
    expect(rows.find((row) => row.startsWith('| 1.1.x '))).toMatch(/six months after the release of 2\.0\.0/);
    expect(rows.find((row) => row.startsWith('| 1.0.x and older '))).toMatch(/\| No \|$/);
  });
});

describe('CONTRIBUTING.md', () => {
  it('holds the publishing rule', () => {
    const text = flat('CONTRIBUTING.md');
    expect(text).toContain('Design reviews of unbuilt work may be public.');
    expect(text).toContain(
      'A known, unfixed hole in a released version stays out of `.planning/` and other public files until patched.',
    );
    expect(text).toContain(
      'Deployment material (real rulebooks, manifests, keys, custom risk engines and detectors) never enters the repository.',
    );
  });

  it('names only npm scripts that exist', () => {
    const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const named = [...read('CONTRIBUTING.md').matchAll(/\bnpm (?:run )?(test(?::[a-z]+)?|build|typecheck(?::[a-z]+)?|check:[a-z]+)/g)];
    expect(named.length).toBeGreaterThan(0);
    for (const [, script] of named) expect(scripts, script).toHaveProperty([script!]);
  });
});

describe.each(['SECURITY.md', 'CONTRIBUTING.md'])('%s', (file) => {
  it('holds no e-mail address', () => {
    expect(read(file)).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}|mailto:/i);
  });

  it('has no link to a file or a heading that is not there', () => {
    const links = [...read(file).matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]!).filter((l) => !l.startsWith('https://'));
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      const [target, anchor] = link.split('#') as [string, string | undefined];
      expect(existsSync(new URL(target, ROOT)), link).toBe(true);
      if (anchor !== undefined) expect(anchors(target), link).toContain(anchor);
    }
  });
});
