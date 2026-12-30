/**
 * The server IDs MCPack keeps (21D, PR 1a): refused in each place an ID enters, and a harmless neighbour accepted.
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createMCPackProxy, manifestToolPins } from '../src/index.js';
import { runMcpackCli, MCPACK_EXIT } from '../src/journal/tool.js';
import { readUpstreams } from '../src/proxy.js';

const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
const KEPT = ['local', 'wrap', 'prototype', 'constructor', 'mcpack', 'mcpack-x', 'mcpacks'];
const HARMLESS = ['locals', 'wrapper', 'prototypes', 'my-mcpack', 'files'];

const stdio = (id: string, mode?: string) => ({
  id,
  transport: 'stdio' as const,
  command: process.execPath,
  args: [FIXTURE, ...(mode === undefined ? [] : [`--mode=${mode}`])],
});

async function cli(argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runMcpackCli(argv, { stdout: { write: (t: string) => (stdout += t) }, stderr: { write: (t: string) => (stderr += t) } });
  return { code, stdout, stderr };
}

describe('server IDs MCPack keeps', () => {
  it.each(KEPT)('%s is refused in the configuration, for both transports, and nothing starts', async (id) => {
    const refusal = `MCPack: config.upstreams[0].id can't be ${JSON.stringify(id)}: MCPack keeps`;
    expect(() => readUpstreams([stdio(id)])).toThrow(refusal);
    expect(() => readUpstreams([{ id, transport: 'http', url: 'https://tools.example.com/mcp' }])).toThrow(refusal);
    await expect(createMCPackProxy({ allowAll: true, upstreams: [stdio(id, 'exit-early')] })).rejects.toThrow(refusal);
  });

  it.each(HARMLESS)('%s is a fine ID in the configuration', (id) => {
    expect(readUpstreams([stdio(id)]).id).toBe(id);
  });

  it('manifestToolPins refuses them, except MCPack\'s own two pin sources', () => {
    const tools = [{ name: 't' }];
    for (const id of KEPT.filter((id) => id !== 'local' && id !== 'wrap')) {
      expect(() => manifestToolPins(tools, id)).toThrow(`MCPack: upstream can't be ${JSON.stringify(id)}: MCPack keeps`);
    }
    for (const id of ['local', 'wrap', ...HARMLESS]) expect(manifestToolPins(tools, id)[0]!.upstream).toBe(id);
  });

  it.each(KEPT)('manifest pins refuses --upstream %s with a command and with --url, before anything runs', async (id) => {
    for (const rest of [['--', 'no-such-command'], ['--url', 'https://tools.example.com/mcp']]) {
      const run = await cli(['manifest', 'pins', '--upstream', id, ...rest]);
      expect(run.code).toBe(MCPACK_EXIT.usage);
      expect(run.stderr).toContain('--upstream is an ID MCPack keeps: MCPack keeps "local" and "wrap"');
    }
  });

  it('manifest pins --tools takes local and wrap, and refuses the others', async () => {
    for (const id of KEPT.filter((id) => id !== 'local' && id !== 'wrap')) {
      const run = await cli(['manifest', 'pins', '--tools', 'no-such-file', '--upstream', id]);
      expect(run.code).toBe(MCPACK_EXIT.usage);
      expect(run.stderr).toContain('--upstream is an ID MCPack keeps');
    }
    // Past the usage check: only the file is missing.
    for (const id of ['local', 'wrap', 'locals', 'my-mcpack']) {
      expect((await cli(['manifest', 'pins', '--tools', 'no-such-file', '--upstream', id])).code).toBe(MCPACK_EXIT.io);
    }
  });
});
