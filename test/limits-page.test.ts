/**
 * `docs/limits.md` holds every known limit of the CHANGELOG's 2.0 section (plan 22, piece 19).
 *
 * Matching: a CHANGELOG limit is a top-level bullet under a "Known limits" heading, named by its bold lead text. The page
 * carries `<!-- changelog: <lead> -->` at the end of the entry that covers it. Rewording a lead fails here until the page
 * follows.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8');

/** The bold leads of the bullets under every "Known limits" heading of the 2.0 (unreleased) section. */
function changelogLimits(changelog: string): string[] {
  const from = changelog.indexOf('## [Unreleased]');
  const to = changelog.indexOf('\n## [', from + 1);
  const leads: string[] = [];
  let inLimits = false;
  for (const line of changelog.slice(from, to).split('\n')) {
    if (/^(\*\*Known limits\*\*|#+ Known limits)\s*$/.test(line)) inLimits = true;
    else if (/^#+ /.test(line) || line.startsWith('Setup errors')) inLimits = false;
    else if (inLimits && line.startsWith('- ')) leads.push(/^- \*\*(.+?)\*\*/.exec(line)?.[1] ?? line);
  }
  return leads;
}

/** The marker of each entry: a list item that says something and ends with its marker(s). */
function pageMarkers(page: string): string[] {
  const markers: string[] = [];
  for (const line of page.split('\n')) {
    if (!/^- \S/.test(line)) continue;
    for (const match of line.matchAll(/<!-- changelog: (.+?) -->/g)) markers.push(match[1]!);
  }
  return markers;
}

describe('docs/limits.md and the CHANGELOG', () => {
  const limits = changelogLimits(read('CHANGELOG.md'));
  const markers = pageMarkers(read('docs/limits.md'));

  it('finds the CHANGELOG limits', () => {
    expect(limits.length).toBeGreaterThan(40);
    expect(new Set(limits).size).toBe(limits.length);
  });

  it('has an entry for every known limit of 2.0', () => {
    expect(limits.filter((lead) => !markers.includes(lead))).toEqual([]);
  });

  it('marks no limit the CHANGELOG lacks, and none twice', () => {
    expect(markers.filter((lead) => !limits.includes(lead))).toEqual([]);
    expect(new Set(markers).size).toBe(markers.length);
  });
});
