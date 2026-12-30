/**
 * No "*" in a role name, tool name or role entry, except the value '*' (21D, PR 1a): each refusal in each place it
 * applies, and a harmless neighbour that still starts.
 */
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createMCPackProxy, createMCPackServer, manifestToolPins, mcpack } from '../src/index.js';
import type { RoleConfig } from '../src/types.js';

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

async function proxy(mode: string | undefined, extra: { roles?: RoleConfig; allowAll?: true } = { allowAll: true }) {
  const server = await createMCPackProxy({ upstreams: [stdio('files', mode)], ...extra });
  cleanups.push(() => server.handle.destroy());
  return server;
}

describe('no "*" in names', () => {
  const tool = (name: string) => ({ name, description: 'd', inputSchema: { type: 'object' as const }, handler: async () => ({ content: [] }) });
  const build = (roles: RoleConfig | undefined, name = 'files.read') =>
    createMCPackServer({ name: 's', version: '1.0.0', tools: [tool(name)], ...(roles === undefined ? { allowAll: true } : { roles }) });
  const wrapped = () => {
    const server = new Server({ name: 'w', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'files.read', inputSchema: { type: 'object' } }] }));
    server.setRequestHandler('tools/call', async () => ({ content: [] }));
    return server;
  };

  const ROLES: Array<[string, RoleConfig, string]> = [
    ['a role name', { 'ad*': '*' }, 'role name "ad*" contains "*"'],
    ['the role name "*"', { '*': '*' }, 'role name "*" contains "*"'],
    ['a tools entry', { a: { tools: ['mail.*'] } }, 'role "a" lists "mail.*" in tools, but a name can\'t contain "*". Only \'*\' alone'],
    ['"*" inside a tools list', { a: { tools: ['*'] } }, 'role "a" lists "*" in tools'],
    ['an inherits entry', { a: { tools: [], inherits: ['b*'] } }, 'role "a" lists "b*" in inherits'],
    ['a v1 list entry', { a: ['mail.*'] }, 'role "a" lists "mail.*" in tools'],
  ];

  it.each(ROLES)('build and wrap mode refuse %s', async (_label, roles, message) => {
    await expect(build(roles)).rejects.toThrow(message);
    await expect(mcpack(wrapped(), { roles })).rejects.toThrow(message);
  });

  it.each(ROLES)(
    'proxy mode refuses %s',
    async (_label, roles, message) => {
      await expect(proxy(undefined, { roles })).rejects.toThrow(message);
    },
    SPAWN_TIMEOUT,
  );

  it('a tool name with "*" is refused in build mode, with roles or with allowAll', async () => {
    const refusal = 'MCPack: tool name "mail.*" contains "*"';
    await expect(build(undefined, 'mail.*')).rejects.toThrow(refusal);
    await expect(build({ a: '*' }, 'mail.*')).rejects.toThrow(refusal);
  });

  it('a wrapped server\'s tool name with "*" is refused', async () => {
    const server = new Server({ name: 'w', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'mail.*', inputSchema: { type: 'object' } }] }));
    await expect(mcpack(server, { allowAll: true })).rejects.toThrow('tool name "mail.*" contains "*"');
  });

  it(
    'a stdio upstream\'s tool name with "*" is refused',
    async () => {
      await expect(proxy('star-name')).rejects.toThrow('MCPack: upstream "files": tools[5].name has a "*", which no tool name may hold');
    },
    SPAWN_TIMEOUT,
  );

  it('manifestToolPins refuses it', () => {
    expect(() => manifestToolPins([{ name: 'mail.*' }], 'files')).toThrow('MCPack: tools[0].name has a "*", which no tool name may hold');
  });

  it(
    'the entry \'*\' and a dotted tool name start, in all three modes',
    async () => {
      const roles: RoleConfig = { admin: '*', all: { tools: '*' }, reader: { tools: ['files.read', 'files.files.read'] } };
      const built = await build(roles);
      cleanups.push(() => built.handle.destroy());
      const inProcess = await mcpack(wrapped(), { roles });
      cleanups.push(() => inProcess.handle.destroy());
      await proxy('dotted-name', { roles });
      expect(manifestToolPins([{ name: 'files.read' }], 'files')).toHaveLength(1);
    },
    SPAWN_TIMEOUT,
  );
});
