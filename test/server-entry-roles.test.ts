/**
 * `'<id>.*'` in a role (21D PR 7): the forms accepted and refused in each mode, what the role then sees and calls, and the
 * line for a name that nobody has. The servers are real processes (test/support/fleet-upstream.mjs), which list `work`,
 * `crash`, `flood` and, with `--tools=<n>`, more.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import { createMCPackProxy, createMCPackServer, manifestToolPins, mcpack } from '../src/index.js';
import { loadManifest } from '../src/manifest/manifest.js';
import { createProxyBackend, readUpstreams, startProxy } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import { expandServerEntries, isToolAllowed, resolveRoleAccess, snapshotRoleConfig } from '../src/roles.js';
import { PROXY_CONFIG_KEYS, assemble } from '../src/serve.js';
import type { MCPackProxyConfig, MCPackServer, RoleConfig, ToolDefinition } from '../src/types.js';
import { textOf } from './support/counting-upstream.js';
import { HEALTHY_IO, PROXY_FIXTURES } from './support/enforce.js';
import { journalHome, key, lockTable } from './support/journal-gate.js';
import { createStdioPair } from './support/line-transport.js';

// Real children: room for a runner several times slower than the machine this was written on.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const dir = mkdtempSync(join(tmpdir(), 'mcpack-star-'));
const cleanups: (() => unknown)[] = [];
let count = 0;
const at = (name: string): string => join(dir, `${count++}-${name}`);
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const stdio = (id: string, more: number = 0) => ({
  id,
  transport: 'stdio' as const,
  command: process.execPath,
  args: [join(PROXY_FIXTURES, 'fleet-upstream.mjs'), `--name=${id}`, `--log=${at(`${id}.log`)}`, `--tools=${more}`],
});
const note = { name: 'note', description: 'a note of your own', inputSchema: { type: 'object' as const }, handler: () => 'noted' };
const NAME = { name: 'g', version: '1.0.0' };

interface Start {
  readonly roles: RoleConfig;
  readonly role?: string;
  /** How many more tools `files` lists. */
  readonly more?: number;
  readonly over?: Record<string, unknown>;
}

async function gate({ roles, role = 'agent', more = 0, over = {} }: Start) {
  const lines: string[] = [];
  const surface = await startProxy(
    { ...NAME, upstreams: [stdio('file'), stdio('files', more)], tools: [note], roles, defaultRole: role, ...over } as unknown as MCPackProxyConfig,
    { enforceIo: HEALTHY_IO, evidenceIo: { log: (line) => void lines.push(line) } },
  );
  cleanups.push(() => surface.handle.destroy({ timeoutMs: 0 }));
  return { surface, lines, ...(await connect(surface)) };
}

async function connect(surface: MCPackServer) {
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'star-test', version: '1.0.0' });
  await client.connect(pair.client);
  cleanups.push(async () => (await client.close(), await served.close()));
  const call = async (name: string, args: object = {}): Promise<string> => textOf((await client.callTool({ name, arguments: { ...args } })) as CallToolResult);
  return { call };
}

const ALL = ['file.crash', 'file.flood', 'file.work', 'files.crash', 'files.flood', 'files.work', 'note'];
const FILE = ['file.crash', 'file.flood', 'file.work'];
const FILES = ['files.crash', 'files.flood', 'files.work'];
type Gate = Awaited<ReturnType<typeof gate>>;

/** What `search_tools` lists for a query that every tool here matches. */
async function seen(g: Gate): Promise<string[]> {
  const text = await g.call('search_tools', { query: 'work crash flood make thing note', limit: 50 });
  return (JSON.parse(text) as { tools: { name: string }[] }).tools.map((tool) => tool.name).sort();
}

/** Each tool that runs, called both ways: what an allowed one answers, and `Unknown tool` for the rest. */
async function expectCalls(g: Gate, allowed: readonly string[]): Promise<void> {
  for (const name of ['file.work', 'files.work', 'note']) {
    const answer = name === 'note' ? 'noted' : `${name.split('.')[0]} did 1`;
    const expected = allowed.includes(name) ? answer : `Unknown tool: ${name}`;
    expect(await g.call(name, name === 'note' ? {} : { n: 1 }), name).toBe(expected);
    expect(await g.call('call_tool', { name, arguments: name === 'note' ? {} : { n: 1 } }), `call_tool ${name}`).toBe(expected);
  }
}

describe("what '<id>.*' grants", () => {
  it.each([
    ['the server "file" alone, not "files", whose ID begins the same', { agent: { tools: ['file.*'] } }, FILE],
    ['the server "files" alone', { agent: { tools: ['files.*'] } }, FILES],
    ['two entries', { agent: { tools: ['file.*', 'files.*'] } }, [...FILE, ...FILES]],
    ['an entry beside a name it covers, and an own tool', { agent: { tools: ['file.*', 'file.work', 'note'] } }, [...FILE, 'note']],
    ['a v1 list', { agent: ['files.*'] }, FILES],
    ['inherited', { agent: { tools: ['note'], inherits: ['reader'] }, reader: { tools: ['file.*'] } }, [...FILE, 'note']],
    ['an entry in a role that itself inherits', { agent: { tools: ['file.*'], inherits: ['reader'] }, reader: { tools: ['note'] } }, [...FILE, 'note']],
    ["'*' as it was", { agent: '*' }, ALL],
  ] as const)('%s', async (_label, roles, expected) => {
    const g = await gate({ roles: roles as unknown as RoleConfig });
    expect(await seen(g)).toEqual([...expected].sort());
    await expectCalls(g, expected);
    expect(g.lines.filter((line) => line.includes('names that no tool has'))).toEqual([]);
  });

  it('gives the tools the server lists at the next start, and only those', async () => {
    const roles = { agent: { tools: ['files.*'] } };
    expect(await seen(await gate({ roles }))).toEqual(FILES);
    expect(await seen(await gate({ roles, more: 2 }))).toEqual([...FILES, 'files.make_thing_0', 'files.make_thing_1'].sort());
  });

  it('is refused by a manifest that does not pin the tools listed now', async () => {
    const listed = async (id: string): Promise<readonly ToolDefinition[]> => {
      const { backend, listed: tools } = await createProxyBackend(readUpstreams([stdio(id)]) as ProxyUpstream);
      await backend.close?.();
      return tools;
    };
    const manifest = at('manifest.json');
    writeFileSync(
      manifest,
      JSON.stringify({
        mcpackManifest: 1,
        deployment: { id: 'star', generation: 1 },
        rulebook: null,
        tools: [...manifestToolPins([note], 'local'), ...manifestToolPins(await listed('file'), 'file'), ...manifestToolPins(await listed('files'), 'files')],
      }),
      { mode: 0o600 },
    );
    const over = { manifest: { file: manifest, hash: loadManifest(manifest).hash } };
    const roles = { agent: { tools: ['files.*'] } };
    expect(await seen(await gate({ roles, over }))).toEqual(FILES);
    await expect(gate({ roles, over, more: 1 })).rejects.toThrow(/tool surface drift[\s\S]*make_thing_0/);
  });
});

describe('the forms, in each mode', () => {
  const inline = [{ ...note, name: 'files.read' }];
  const wrapped = () => {
    const server = new Server({ name: 'w', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'files.read', inputSchema: { type: 'object' } }] }));
    server.setRequestHandler('tools/call', async () => ({ content: [] }));
    return server;
  };
  const build = (roles: RoleConfig) => createMCPackServer({ name: 's', version: '1.0.0', tools: inline, roles });
  const proxy = (roles: RoleConfig) =>
    createMCPackProxy({ ...NAME, upstreams: [stdio('file'), stdio('files')], tools: [note], roles }).then((server) => {
      cleanups.push(() => server.handle.destroy());
      return server;
    });
  const entry = (tool: string): RoleConfig => ({ a: { tools: [tool] } });

  const REFUSED = ['nope.*', 'local.*', 'wrap.*', 'mcpack.*', '*.x', 'a.b.*', 'fi*', 'files.*x', '**', '.*', 'files.**', 'files*', '*.*'];

  it.each(REFUSED)('refuses %s in all three, naming the role and the entry', async (tool) => {
    const message = `MCPack: role "a" lists ${JSON.stringify(tool)} in tools, but a name can't contain "*".`;
    await expect(build(entry(tool))).rejects.toThrow(message);
    await expect(mcpack(wrapped(), { roles: entry(tool) })).rejects.toThrow(message);
    await expect(proxy(entry(tool))).rejects.toThrow(message);
  });

  it('refuses a server entry in build and wrap mode, and says why', async () => {
    for (const run of [build(entry('files.*')), mcpack(wrapped(), { roles: entry('files.*') })]) {
      await expect(run).rejects.toThrow("'<id>.*' means every tool of one tool server, which only proxy mode has.");
    }
  });

  it('says which ID is not configured', async () => {
    await expect(proxy(entry('nope.*'))).rejects.toThrow('"nope" is not the ID of one in config.upstreams.');
  });

  it.each([
    [
      'in inherits',
      { a: { tools: [], inherits: ['files.*'] } },
      `role "a" lists "files.*" in inherits, but a name can't contain "*". Only '*' alone, as a whole role or as its tools, means all tools. ` +
        "'<id>.*' belongs in tools, not in inherits: in proxy mode it means every tool of one tool server there.",
    ],
    ['as a role name', { 'files.*': '*' }, 'role name "files.*" contains "*"'],
  ])('refuses it %s, also in proxy mode', async (_label, roles, message) => {
    await expect(proxy(roles as unknown as RoleConfig)).rejects.toThrow(message);
  });

  it('says nothing of tools for a star of another form in inherits', async () => {
    const error = await proxy({ a: { tools: [], inherits: ['fi*'] } }).then(
      () => undefined,
      (thrown: Error) => thrown.message,
    );
    expect(error).toContain('lists "fi*" in inherits');
    expect(error).not.toContain('belongs in tools');
  });

  it('accepts it in proxy mode, as an entry and in a v1 list', async () => {
    await expect(proxy(entry('files.*'))).resolves.toBeDefined();
    await expect(proxy({ a: ['files.*', 'file.*'] })).resolves.toBeDefined();
  });
});

describe('it is replaced by names when the roles are copied', () => {
  const names = ['file.a', 'files.b', 'files.c', 'own'];
  const written = () => snapshotRoleConfig({ a: { tools: ['files.*', 'own', 'files.b'] }, b: { tools: ['x'] } }, names, { mode: 'enforce', servers: ['file', 'files'] })!;

  it('keeps what was written in the snapshot and gives the names in the copy', () => {
    const snapshot = written();
    const expanded = expandServerEntries(snapshot, names)!;
    expect(snapshot.a).toEqual({ inherits: [], tools: ['files.*', 'own', 'files.b'] });
    expect(expanded.a).toEqual({ inherits: [], tools: ['files.b', 'files.c', 'own'] });
    expect(expanded.b).toBe(snapshot.b);
    expect(Object.getPrototypeOf(expanded)).toBeNull();
    expect(Object.isFrozen(expanded)).toBe(true);
    expect(Object.isFrozen(expanded.a)).toBe(true);
    expect(expandServerEntries(expanded, names)).toBe(expanded);
  });

  it('leaves no later check that knows a star', () => {
    const roles = written();
    const index = names.map((name) => ({ name, description: '', tokens: [], schema: {} }));
    expect(resolveRoleAccess('a', roles, index as never).map((tool) => tool.name)).toEqual(['files.b', 'own']);
    expect(isToolAllowed('files.c', 'a', roles)).toBe(false);
  });

  it('the fingerprint reads the roles as written, not the names', () => {
    const fingerprint = (tools: string[], listed: string[]): unknown => {
      const definitions = listed.map((name) => ({ name: `files.${name}`, description: 'd', inputSchema: { type: 'object' as const } }));
      const { backend } = createBuildBackend([note]);
      return assemble({ ...NAME, roles: { a: { tools } } } as never, {
        backend,
        toolDefinitions: definitions,
        serverInfo: NAME,
        configKeys: PROXY_CONFIG_KEYS,
        upstream: [{ id: 'files', listed: listed.map((name) => ({ name, description: 'd', inputSchema: { type: 'object' as const } })) }],
      }).fingerprint;
    };
    expect(fingerprint(['files.*'], ['a'])).toBe(fingerprint(['files.*'], ['a', 'b']));
    expect(fingerprint(['files.*'], ['a'])).not.toBe(fingerprint(['files.a'], ['a']));
  });
});

describe('the fingerprint of a start with keys and a journal', () => {
  it('holds the entry as written: the same names written out are another configuration', async () => {
    const h = await journalHome('mcpack-star-journal-');
    cleanups.push(() => rmSync(h.root, { recursive: true, force: true }));
    // One route for every start: `stdio()` names a new log file each time, which alone is another configuration.
    const route = stdio('files');
    const { backend, listed } = await createProxyBackend(readUpstreams([route]) as ProxyUpstream);
    await backend.close?.();
    const manifest = at('manifest.json');
    writeFileSync(manifest, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'star', generation: 1 }, rulebook: null, tools: manifestToolPins(listed, 'files') }), { mode: 0o600 });
    const keys = Object.fromEntries(['request', 'requestState', 'content', 'webhook', 'principal'].map((purpose) => [purpose, { active: key(purpose) }]));
    const table = lockTable();
    const start = async (tools: string[]) => {
      const server = await startProxy(
        {
          ...NAME, upstreams: [route], roles: { agent: { tools } }, defaultRole: 'agent',
          keys, manifest: { file: manifest, hash: loadManifest(manifest).hash }, journal: { dir: h.dir, fsyncProbe: 'off' },
        } as unknown as MCPackProxyConfig,
        { enforceIo: HEALTHY_IO, journalIo: { allowTmpfsForTests: true, locks: table.provider() }, evidenceIo: { log: () => undefined } },
      );
      cleanups.push(() => server.handle.destroy({ timeoutMs: 0 }));
    };
    await start(['files.*']);
    await start(['files.*']);
    // In the order the server lists them, the order the entry is replaced in: nothing but the form differs.
    await expect(start(listed.map((tool) => `files.${tool.name}`))).rejects.toThrow('another configuration already runs as generation 1');
  });
});

describe('the line for a name that nobody has', () => {
  const lineFor = (lines: readonly string[]) => lines.filter((line) => line.includes('names that no tool has'));
  it('names the role, the names and the full name to write, once per start, and refuses nothing', async () => {
    const roles = { agent: { tools: ['work', 'nope', 'files.work', 'file.*', 'w\u200bx'] }, admin: '*' as const, ops: { tools: [], inherits: ['agent'] } };
    const g = await gate({ roles });
    expect(lineFor(g.lines)).toEqual([
      'MCPack: role "agent" lists names that no tool has: "work" (write "file.work" or "files.work"), "nope", "w\\u200bx".',
    ]);
    expect(await g.call('files.work', { n: 1 })).toBe('files did 1');
  });

  it('shows ten names, then how many more', async () => {
    const g = await gate({ roles: { agent: { tools: Array.from({ length: 13 }, (_, i) => `missing_${i}`) } } });
    const shown = Array.from({ length: 10 }, (_, i) => `"missing_${i}"`).join(', ');
    expect(lineFor(g.lines)).toEqual([`MCPack: role "agent" lists names that no tool has: ${shown} and 3 more.`]);
  });

  it.each([
    ['build', () => createMCPackServer({ name: 's', version: '1.0.0', tools: [note], roles: { a: { tools: ['nope'] } } })],
    [
      'wrap',
      () => {
        const server = new Server({ name: 'w', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'files.read', inputSchema: { type: 'object' } }] }));
        return mcpack(server, { roles: { a: { tools: ['nope'] } } });
      },
    ],
  ])('is not written in %s mode', async (_mode, start) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    cleanups.push(() => error.mockRestore());
    const server = await start();
    cleanups.push(() => server.handle.destroy());
    expect(error.mock.calls.flat().filter((line) => String(line).includes('names that no tool has'))).toEqual([]);
  });
});
