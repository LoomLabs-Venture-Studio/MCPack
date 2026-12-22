/**
 * The installed MCP SDK server package's version, read from its `package.json`
 * (the package doesn't export that file), so a test of an SDK behaviour can
 * name the version it ran on (21A-fix13).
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

/** `@modelcontextprotocol/server`'s installed version, e.g. `2.6.0`. */
export const SDK_SERVER_VERSION = installedVersion('@modelcontextprotocol/server');
