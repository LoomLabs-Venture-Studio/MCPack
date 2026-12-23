/**
 * The installed MCP SDK server package's version, read from its `package.json`
 * (the package doesn't export that file), so a test can pin a behaviour that
 * differs between the floor (2.4.0) and the latest 2.x, and fail when a new
 * SDK changes it again (21A-fix13). The client package's version is read the
 * same way.
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 21)
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** The version in the `package.json` of `name` as Node resolves it from here. */
function installedVersion(name: string): string {
  let dir = dirname(createRequire(import.meta.url).resolve(name));
  for (;;) {
    const file = join(dir, 'package.json');
    if (existsSync(file)) {
      const json = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown; version?: unknown };
      if (json.name === name && typeof json.version === 'string') return json.version;
    }
    const up = dirname(dir);
    if (up === dir) throw new Error(`sdk-version: no package.json names ${name}`);
    dir = up;
  }
}

/** `@modelcontextprotocol/server`'s installed version, e.g. `2.4.0`. */
export const SDK_SERVER_VERSION = installedVersion('@modelcontextprotocol/server');

/** `@modelcontextprotocol/client`'s installed version. */
export const SDK_CLIENT_VERSION = installedVersion('@modelcontextprotocol/client');

/** True when `version` is `major.minor` or later. */
function atLeast(version: string, major: number, minor: number): boolean {
  const [installedMajor = 0, installedMinor = 0] = version.split('.').map(Number);
  return installedMajor > major || (installedMajor === major && installedMinor >= minor);
}

/** True when the installed `@modelcontextprotocol/server` is `major.minor` or later. */
export function sdkServerAtLeast(major: number, minor: number): boolean {
  return atLeast(SDK_SERVER_VERSION, major, minor);
}

/** True when the installed `@modelcontextprotocol/client` is `major.minor` or later. */
export function sdkClientAtLeast(major: number, minor: number): boolean {
  return atLeast(SDK_CLIENT_VERSION, major, minor);
}
