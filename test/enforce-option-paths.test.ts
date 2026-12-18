/**
 * 21A-29a: the absolute paths written inside one option argument of a declared upstream (`optionPaths`,
 * `src/enforce/checks/upstream.ts`). The parse is deliberately small and documented (docs/enforce-mode.md, "Declared
 * programs"): a value after an option's first `=`, and a value attached after a short option's letters (a cluster
 * included), each only when it starts with `/`. `--` (the end of options) is the caller's to honour; the check's tests
 * (`test/enforce-upstream.test.ts`, EN-29a) judge what this finds.
 */
import { describe, expect, it } from 'vitest';
import { optionPaths } from '../src/enforce/checks/upstream.js';

describe('optionPaths: the absolute paths inside one option argument', () => {
  it.each([
    // A short option with an attached value, and a cluster of them (Perl's `-wI/x`, Python's `-BX…`).
    ['-I/x', ['/x']],
    ['-abc/x', ['/x']],
    ['-wI/home/agent/lib', ['/home/agent/lib']],
    ['-1/x', ['/x']],
    // A value after the first `=`, long or short.
    ['--name=/value', ['/value']],
    ['--import=/opt/x.mjs', ['/opt/x.mjs']],
    ['-Mlib=/x', ['/x']],
    ['-wMlib=/x', ['/x']],
    ['-Xpycache_prefix=/x', ['/x']],
    ['---x=/y', ['/y']],
    // Both readings, once each.
    ['-I/a=/b', ['/a=/b', '/b']],
    ['--name=/a=/b', ['/a=/b']],
    ['-I/x=/x', ['/x=/x', '/x']],
  ] as const)('%s → %j', (arg, paths) => {
    expect(optionPaths(arg)).toEqual(paths);
  });

  it.each([
    // Not an option.
    '/x',
    'x',
    'x=/y',
    '',
    '-',
    // The end of options, which the caller honours.
    '--',
    // No value, or one that doesn't start with `/`.
    '-I',
    '-Ilib',
    '--name',
    '--name=',
    '--name=lib',
    '--name=./lib',
    '--name=file:///x',
    '--name=:/x',
    '--name==/x',
    // A long option's value goes after `=`; a short option's value comes straight after its letters.
    '--name/x',
    '-/x',
    '-_/x',
    '-a.b/x',
  ])('%j → none', (arg) => {
    expect(optionPaths(arg)).toEqual([]);
  });

  it('a list is one value: it is judged whole, never split', () => {
    expect(optionPaths('--path=/a:/b')).toEqual(['/a:/b']);
    expect(optionPaths('-I/a,/b')).toEqual(['/a,/b']);
  });
});
