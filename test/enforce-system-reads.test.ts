/**
 * The separate-OS-user check's system reads at their edges (21A-13a, closing the branches 21A-11's merge left under
 * `src/enforce/`): a failure without a string code reads `EIO`, a file type none of the tests name reads `unknown`,
 * and an `ls` that can't run answers nothing. `node:fs` is the real module here but for `lstatSync`, which a test may
 * answer for one path; this file holds no other test, so no other suite runs under that mock.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { systemLs } from '../src/enforce/acl-macos.js';
import { systemLstat } from '../src/enforce/walk.js';

const fsProbe = vi.hoisted(() => ({ lstat: undefined as undefined | ((path: unknown) => unknown) }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => fsProbe.lstat?.(args[0]) ?? actual.lstatSync(...args)) as typeof actual.lstatSync;
  return { ...actual, lstatSync };
});

afterEach(() => {
  fsProbe.lstat = undefined;
});

describe('the walk\'s lstat at its edges (walk.ts)', () => {
  it('a failure whose code isn\'t a string reads EIO; a string code is kept', () => {
    fsProbe.lstat = () => {
      throw 5;
    };
    expect(systemLstat('/x')).toEqual({ error: 'EIO' });
    fsProbe.lstat = () => {
      throw Object.assign(new Error('odd'), { code: 13 });
    };
    expect(systemLstat('/x')).toEqual({ error: 'EIO' });
    fsProbe.lstat = () => {
      throw null;
    };
    expect(systemLstat('/x')).toEqual({ error: 'EIO' });
    fsProbe.lstat = () => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    };
    expect(systemLstat('/x')).toEqual({ error: 'ENOENT' });
  });

  it('a type none of the tests name (a door, a whiteout) reads unknown', () => {
    const no = (): boolean => false;
    fsProbe.lstat = () => ({
      isSymbolicLink: no, isDirectory: no, isFile: no, isSocket: no, isFIFO: no, isBlockDevice: no, isCharacterDevice: no,
      uid: 0n, mode: 0o600n, dev: 7n, ino: 9n,
    });
    expect(systemLstat('/x')).toEqual({ type: 'unknown', uid: 0, mode: 0o600, dev: '7', ino: '9' });
  });

  it('without the probe, the real lstat answers', () => {
    expect(systemLstat('/')).toMatchObject({ type: 'directory', uid: 0 });
  });
});

describe('the macOS ACL reader\'s ls at its edge (acl-macos.ts)', () => {
  it.skipIf(process.platform === 'win32')('an ls that can\'t run (an argument too long to pass) answers nothing', () => {
    expect(systemLs(['-lde', `/${'a'.repeat(4 * 1024 * 1024)}`])).toBeUndefined();
  });
});
