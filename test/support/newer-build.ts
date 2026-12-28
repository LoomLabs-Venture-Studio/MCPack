/**
 * A build of "the next MCPack" for 22-14's tests: this checkout's `dist/`
 * with the journal format raised by one. It writes that format and reads it
 * and every one this checkout reads, so it stands for the newer copy at the
 * next format change, where this checkout is the older one. Nothing else
 * differs. Build first: it copies `dist/` as it is.
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 22)
 */
import { cpSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FORMAT_VERSION, READ_FORMATS } from '../../src/journal/format.js';
import { DIST, REPO } from './copy-runner.js';

/** The format {@link newerBuildDist} writes. */
export const NEWER_FORMAT = FORMAT_VERSION + 1;

/** `text` with `from`, which it holds exactly once, replaced by `to`. */
function replaced(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error(`newer-build: dist/journal/format.js doesn't hold "${from}" exactly once (build first?)`);
  return text.replace(from, to);
}

/** Makes the build under `root` and returns its `dist/` as a `file:` URL ending in `/`, for `StartOptions.dist`. */
export function newerBuildDist(root: string): string {
  const dir = join(root, 'newer-build');
  cpSync(DIST, join(dir, 'dist'), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(dir, 'package.json'));
  symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'));
  const file = join(dir, 'dist', 'journal', 'format.js');
  const list = (formats: readonly number[]): string => `READ_FORMATS = Object.freeze([${formats.join(', ')}])`;
  let text = readFileSync(file, 'utf8');
  text = replaced(text, `FORMAT_VERSION = ${FORMAT_VERSION};`, `FORMAT_VERSION = ${NEWER_FORMAT};`);
  text = replaced(text, list(READ_FORMATS), list([...READ_FORMATS, NEWER_FORMAT]));
  writeFileSync(file, text);
  return `${pathToFileURL(join(dir, 'dist')).href}/`;
}
