/**
 * The operator pages (plan 21A-27c): links that resolve, and pages that say what the code does.
 *
 * - Every relative link in `docs/*.md` points to a file that exists, and every `#anchor` to a heading the target page
 *   has (named as MkDocs names it). Pages the nav lists exist, and the two operator pages are in the nav.
 * - `docs/enforce-mode.md` names each check, status, group, Node option, launch-sensitive name and refused program
 *   the code holds, so a change in `src/enforce/` fails here until the page says so too.
 * - `docs/watch-mode.md` names each stage and `_meta` limit the code has.
 * - `README.md` and `docs/docs.md` are byte-identical (CI runs `cmp`).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHECK_IDS } from '../src/enforce/check.js';
import { RUNTIME_GROUPS, ADMINISTRATOR_GROUPS } from '../src/enforce/checks/privileges.js';
import { LAUNCH_SENSITIVE_NAMES, LAUNCH_SENSITIVE_PREFIXES } from '../src/enforce/names.js';
import { NODE_OPTION_ALLOW_LIST } from '../src/enforce/node-options.js';
import { REFUSED_PROGRAMS } from '../src/enforce/refused-names.js';
import { META_LIMITS } from '../src/contracts.js';

const root = resolve(import.meta.dirname, '..');
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8');
const pages = readdirSync(resolve(root, 'docs')).filter((name) => name.endsWith('.md'));

/** MkDocs' (Python-Markdown's) heading slug: lower case, no punctuation but `-` and `_`, spaces to hyphens. */
function slug(heading: string): string {
  const plain = heading
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase();
  return plain.replace(/[^\w\s-]/g, '').replace(/[\s]+/g, '-').replace(/^-+|-+$/g, '');
}

function anchorsOf(text: string): Set<string> {
  const found = new Set<string>();
  let inFence = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) inFence = !inFence;
    const heading = !inFence && /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) found.add(slug(heading[1]!));
  }
  return found;
}

/** The links of a page, outside code fences and inline code. */
function linksOf(text: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) inFence = !inFence;
    if (inFence) continue;
    const bare = line.replace(/`[^`]*`/g, '');
    for (const match of bare.matchAll(/\]\(([^)\s]+)\)/g)) out.push(match[1]!);
  }
  return out;
}

describe('docs links', () => {
  for (const page of pages) {
    it(`${page}: every relative link and anchor resolves`, () => {
      const text = read(`docs/${page}`);
      const own = anchorsOf(text);
      const broken: string[] = [];
      for (const link of linksOf(text)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue;
        const [path, fragment] = link.split('#') as [string, string | undefined];
        if (path === '') {
          if (fragment && !own.has(fragment)) broken.push(link);
          continue;
        }
        const target = resolve(root, 'docs', dirname(page), path);
        if (!existsSync(target)) {
          broken.push(link);
          continue;
        }
        if (fragment && target.endsWith('.md') && !anchorsOf(readFileSync(target, 'utf8')).has(fragment)) broken.push(link);
      }
      expect(broken).toEqual([]);
    });
  }

  it('every page the nav lists exists, and the operator pages are in it', () => {
    const nav = read('mkdocs.yml').split('\nnav:')[1]!;
    const listed = [...nav.matchAll(/:\s+([\w-]+\.md)\s*$/gm)].map((match) => match[1]!);
    for (const page of listed) expect(existsSync(resolve(root, 'docs', page)), page).toBe(true);
    expect(listed).toContain('enforce-mode.md');
    expect(listed).toContain('watch-mode.md');
  });

  it('README.md and docs/docs.md are byte-identical, and README links the operator pages by absolute URL', () => {
    const readme = read('README.md');
    expect(read('docs/docs.md')).toBe(readme);
    for (const page of ['enforce-mode.md', 'watch-mode.md']) {
      expect(readme).toContain(`https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/${page}`);
    }
  });

  it('docs/contracts.md links the enforce page where it hands operators over', () => {
    expect(read('docs/contracts.md')).toContain('(enforce-mode.md');
  });
});

describe('docs/enforce-mode.md says what the code does', () => {
  const page = read('docs/enforce-mode.md');
  const has = (text: string): void => {
    expect(page, text).toContain(`\`${text}\``);
  };

  it('names each of the twelve checks, and the four statuses; a link to the old heading still works', () => {
    expect(CHECK_IDS).toHaveLength(12);
    expect(page).toContain('<a id="the-eleven-checks"></a>\n\n## The checks\n');
    for (const id of CHECK_IDS) has(id);
    for (const status of ['pass', 'fail', 'declared', 'unreadable']) has(status);
    // The order of the table is the code's order.
    const at = CHECK_IDS.map((id) => page.indexOf(`| \`${id}\` |`));
    expect(at.every((n) => n > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('names each group `privileges` refuses', () => {
    for (const group of [...ADMINISTRATOR_GROUPS, ...RUNTIME_GROUPS]) has(group);
  });

  it('lists Node\'s option allow-list, as written in the code', () => {
    for (const option of NODE_OPTION_ALLOW_LIST) {
      const written = option.replace(/=.*$/, '');
      expect(page, option).toContain(`\`${written}`);
    }
  });

  it('lists every launch-sensitive name and prefix', () => {
    for (const name of LAUNCH_SENSITIVE_NAMES) has(name);
    for (const prefix of LAUNCH_SENSITIVE_PREFIXES) expect(page, prefix).toContain(`\`${prefix}\``);
  });

  it('lists every refused program', () => {
    for (const names of Object.values(REFUSED_PROGRAMS)) for (const name of names) has(name);
  });

  it('states the fixed texts operators will meet', () => {
    expect(page).toContain('MCPack: config.mode is gone in 2.0');
    expect(page).toContain("MCPack doesn't fall back to watch mode");
    expect(page).toContain('config.enforce.declaredPrograms');
    expect(page).toContain('mcpack enforce check');
    expect(page).toContain('Defaults secure_path="/usr/bin:/bin"');
  });

  it('claims no more than the signed text', () => {
    expect(page).toContain('unverified');
    expect(page).not.toMatch(/\bresponse hook\b|cluster mode|will support|coming soon/i);
  });
});

describe('docs/watch-mode.md says what the code does', () => {
  const page = read('docs/watch-mode.md');

  it('names the stages a `wouldBe` can carry', () => {
    for (const stage of ['arguments', 'clock', 'plan', 'rolling_cap', 'rules', 'engine', 'hold', 'record', 'plan_targets', 'plan_caps', 'plan_engine']) {
      expect(page, stage).toContain(`\`${stage}\``);
    }
    for (const skipped of ['approval_window', 'plan_usage', 'rolling_cap', 'plan_admission']) {
      expect(page, skipped).toContain(`\`${skipped}\``);
    }
  });

  it('states the `_meta` limits of the code', () => {
    expect(META_LIMITS.keys).toBe(32);
    expect(META_LIMITS.nameBytes).toBe(64);
    expect(META_LIMITS.forwardedBytes).toBe(8 * 1024);
    expect(META_LIMITS.progressTokenBytes).toBe(256);
    expect(page).toContain('32 keys');
    expect(page).toContain('1 to 64 bytes');
    expect(page).toContain('8 KiB');
    expect(page).toContain('1 to 256 UTF-8 bytes');
  });

  it('says plainly what watch is not', () => {
    expect(page).toContain('Watch is a record, not a block');
    expect(page).toContain('A same-user agent can bypass any gate');
    expect(page).toContain('credentials');
    expect(page).not.toMatch(/\bresponse hook\b|cluster mode|will support|coming soon/i);
  });
});
