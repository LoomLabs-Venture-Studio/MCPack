/**
 * A stdio upstream's tool list is read as strictly as an HTTP upstream's (21D, PR 1a).
 */
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createMCPackProxy } from '../src/index.js';

const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
/** Spawned-process tests: generous, for slow CI runners. */
const SPAWN_TIMEOUT = 30_000;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const stdio = (id: string, mode?: string) => ({
  id,
  transport: 'stdio' as const,
  command: process.execPath,
  args: [FIXTURE, ...(mode === undefined ? [] : [`--mode=${mode}`])],
});

async function proxy(mode: string) {
  const server = await createMCPackProxy({ allowAll: true, upstreams: [stdio('files', mode)] });
  cleanups.push(() => server.handle.destroy());
  return server;
}

describe('a stdio upstream\'s tool list is read strictly', () => {
  it.each([
    ['repeat-cursor', "tools/list repeats a page cursor, so its list can't be read to the end."],
    ['duplicate-name', 'tools/list gives one tool name two different definitions.'],
    ['redefined-across-pages', 'tools/list gives one tool name two different definitions.'],
    ['twice-across-pages', 'tools/list gives one tool name twice.'],
    ['endless', 'tools/list has more than 1,000 pages.'],
  ])(
    'mode %s refuses the start',
    async (mode, text) => {
      await expect(proxy(mode)).rejects.toThrow(`MCPack: upstream "files": ${text}`);
    },
    SPAWN_TIMEOUT,
  );

  it(
    'a list of exactly 1,000 pages starts',
    async () => {
      await proxy('thousand-pages');
    },
    SPAWN_TIMEOUT,
  );

  it(
    'a list over several pages, each name once, starts',
    async () => {
      await proxy('paged');
    },
    SPAWN_TIMEOUT,
  );
});
