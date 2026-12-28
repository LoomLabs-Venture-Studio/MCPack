/**
 * The migration guide, kept true (piece 22-11).
 *
 * `docs/migration-v2.md` prints what a 1.1 user sees for each old form. Every block marked `<!-- message: id -->` has
 * one case below that feeds the old form to 2.0; the text must equal the block, or start with it when the block ends
 * in `…`. The other tests check the changes that give no error. The `@ts-expect-error` lines at the end are the
 * guide's TypeScript claims, checked by `npm run typecheck:test`.
 *
 * What 1.1 did was checked by hand against npm's 1.1.1; this suite does not run 1.1. So the one block marked
 * `<!-- 1.1 message: id -->`, a text 1.1 prints, is only compared with a copy recorded here from npm's 1.1.1.
 */
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createMCPackServer, mcpack } from '../src/index.js';
import type { MCPackHandlerContext, MCPackServerConfig, MCPackToolDefinition, RoleConfig, SearchToolResponse } from '../src/index.js';
import { connectStdio } from './support/clients.js';
import { AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import { createStdioPair } from './support/line-transport.js';

const guide = readFileSync(resolve(import.meta.dirname, '..', 'docs/migration-v2.md'), 'utf8');

/** The guide's marked message blocks, by id. */
const printed = new Map(
  [...guide.matchAll(/<!-- message: ([\w-]+) -->\n```text\n([^\n]*)\n```/g)].map((m) => [m[1]!, m[2]!]),
);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const tool = (name: string, extra: Record<string, unknown> = {}): MCPackToolDefinition => ({
  name,
  description: `${name} deals`,
  inputSchema: { type: 'object', properties: {} },
  handler: async () => 'ok',
  ...extra,
});

/** The text after `marker`'s fence line, to the closing fence. */
const block = (marker: string): string => {
  const found = guide.split(`${marker}\n\`\`\``)[1];
  expect(found, marker).toBeDefined();
  return found!.slice(found!.indexOf('\n') + 1, found!.indexOf('\n```'));
};

/** The guide's text under `heading`, to the next heading of that level. */
const section = (heading: string): string => guide.split(`${heading}\n`)[1]!.split('\n## ')[0]!;

/** A 1.1 build configuration, with `roles` left out unless a case gives it. */
const old = (extra: Record<string, unknown> = {}): any => ({
  name: 'venture',
  version: '1.0.0',
  tools: [tool('get_deals'), tool('delete_deal')],
  ...extra,
});

/** A 2.0 configuration that starts, with one viewer. */
const viewer = (extra: Record<string, unknown> = {}): any =>
  old({ roles: { viewer: { tools: ['get_deals'] } }, defaultRole: 'viewer', ...extra });

function quiet(): string[] {
  const lines: string[] = [];
  for (const method of ['warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')));
  }
  return lines;
}

async function refusalOf(run: () => unknown): Promise<string> {
  quiet();
  try {
    await run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('nothing was refused');
}

const build = async (config: any) => {
  const surface = await createMCPackServer(config);
  cleanups.push(() => surface.handle.destroy());
  return surface;
};

const connect = async (surface: Awaited<ReturnType<typeof build>>) => {
  const client = await connectStdio('sdk2-legacy', (io) => surface.serveStdio(io));
  cleanups.push(() => client.close());
  return client;
};

/** An SDK 2.x server with `get_deals` and `delete_deal`; `call: false` registers no `tools/call`. */
function server(options: { call?: boolean; seen?: any[] } = {}): Server {
  const mock = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
  mock.setRequestHandler('tools/list', async () => ({
    tools: [tool('get_deals'), tool('delete_deal')].map(({ handler: _handler, ...rest }) => rest) as never,
  }));
  if (options.call !== false) {
    mock.setRequestHandler('tools/call', async (request, ctx) => {
      options.seen?.push({ meta: request.params._meta, sessionId: ctx.sessionId, http: ctx.http });
      return {
        content: [{ type: 'text', text: 'ran' }],
        _meta: { 'io.modelcontextprotocol/secret': 1, 'acme/kept': 2 },
      };
    });
  }
  return mock;
}

const wrap = async (target: Server, config: any = { allowAll: true }) => {
  const surface = await mcpack(target, config);
  cleanups.push(() => surface.handle.destroy());
  return surface;
};

const cases: Record<string, () => Promise<string>> = {
  'old-build': () =>
    refusalOf(async () => {
      // The 1.1 lines, as written: destructure without awaiting, then connect.
      const { server: built } = createMCPackServer(viewer()) as any;
      await built.connect(InMemoryTransport.createLinkedPair()[1]);
    }),
  'old-wrap-connect': () =>
    refusalOf(async () => {
      const target = server();
      await wrap(target);
      await target.connect(InMemoryTransport.createLinkedPair()[1]);
    }),
  'old-wrap-handle': () =>
    refusalOf(async () => {
      const handle: any = await wrap(server());
      handle.stats();
    }),
  'wrap-name': () => refusalOf(() => mcpack(server(), { name: 'x', allowAll: true } as any)),
  'http-no-identity': () => refusalOf(async () => (await build(old({ allowAll: true }))).createHttpListener()),
  'http-default-role': () => refusalOf(async () => (await build(viewer())).createHttpListener()),
  'identity-default-role': () =>
    refusalOf(() => build(viewer({ identity: { resources: { mcp: AUDIENCE_MCP }, verifier: async () => null } }))),
  'stdio-no-principal': () =>
    refusalOf(async () => connect(await build(old({ roles: { viewer: ['get_deals'] } })))),
  'no-roles': () => refusalOf(() => build(old())),
  'allow-all-and-roles': () => refusalOf(() => build(viewer({ allowAll: true }))),
  'v1-list-warning': async () => {
    const lines = quiet();
    await build(old({ roles: { viewer: ['get_deals'] }, defaultRole: 'viewer' }));
    return lines.find((line) => line.includes('v1 list')) ?? '';
  },
  'unknown-default-role': () => refusalOf(() => build(viewer({ defaultRole: 'nobody' }))),
  'empty-default-role': () => refusalOf(() => build(viewer({ defaultRole: '' }))),
  'prototype-role': () =>
    refusalOf(() => build(old({ roles: { constructor: ['get_deals'] }, defaultRole: 'constructor' }))),
  'role-cycle': () => refusalOf(() => build(old({ roles: { p: ['q'], q: ['p'] }, defaultRole: 'p' }))),
  'long-role': () => refusalOf(() => build(old({ roles: { ['r'.repeat(65)]: ['get_deals'] } }))),
  'duplicate-tool': () => refusalOf(() => build(old({ allowAll: true, tools: [tool('get_deals'), tool('get_deals')] }))),
  'reserved-tool': () => refusalOf(() => build(old({ allowAll: true, tools: [tool('call_tool')] }))),
  'reserved-argument': () =>
    refusalOf(() =>
      build(
        old({
          allowAll: true,
          tools: [tool('get_deals', { inputSchema: { type: 'object', properties: { hold_id: { type: 'string' } } } })],
        }),
      ),
    ),
  'no-handler': () => refusalOf(() => build(old({ allowAll: true, tools: [tool('get_deals', { handler: undefined })] }))),
  'unknown-key': () => refusalOf(() => build(old({ allowAll: true, defaultrole: 'viewer' }))),
  'bad-ttl': () => refusalOf(() => build(old({ allowAll: true, session: { ttl: 0 } }))),
  'class-config': () =>
    refusalOf(() => {
      class Config {
        readonly version = '1.0.0';
        readonly allowAll = true;
        get name() {
          return 'venture';
        }
        get tools() {
          return [tool('get_deals')];
        }
      }
      return build(new Config());
    }),
  'forbidden-key': () =>
    refusalOf(async () => {
      const client = await connect(await build(viewer()));
      await client.call('get_deals', { constructor: 1 });
    }),
  'no-journal-line': async () => {
    // Said once per process: a fresh copy of the module has not said it yet.
    vi.resetModules();
    const fresh = await import('../src/index.js');
    const lines = quiet();
    const surface = await fresh.createMCPackServer(viewer());
    cleanups.push(() => surface.handle.destroy());
    return lines.find((line) => line.includes('journal')) ?? '';
  },
};

describe('the messages the guide prints', () => {
  it('has one case for every marked block, and one block for every case', () => {
    expect([...printed.keys()].sort()).toEqual(Object.keys(cases).sort());
    expect(printed.size).toBe([...guide.matchAll(/<!-- message:/g)].length);
  });

  it.each(Object.keys(cases))('%s', async (id) => {
    const actual = await cases[id]!();
    const text = printed.get(id)!;
    if (text.endsWith('…')) expect(actual.startsWith(text.slice(0, -1)), actual).toBe(true);
    else expect(actual).toBe(text);
  });
});

describe('the changes that give no error', () => {
  it('lists three tools, and answers search_tools with a session_handle instead of session_id', async () => {
    quiet();
    const client = await connect(await build(viewer()));
    expect(await client.listTools()).toEqual(['search_tools', 'declare_intent', 'call_tool']);

    const first = (await client.search({ query: 'deals' })) as any;
    expect(first.session_id).toBeUndefined();
    expect(first.session_handle).toMatch(/^ses_/);
    expect(first.tools[0].loaded).toBe(false);
    expect(((await client.search({ query: 'deals' })) as any).tools[0].loaded).toBe(true);

    const refused = await client.call('search_tools', { query: 'deals', foo: 1 });
    expect(refused.content[0]!.text).toMatch(/^search_tools: invalid arguments\./);
  });

  it('gives a handler no sessionId, and counts an isError answer and hashes an unknown name in analytics', async () => {
    quiet();
    let context: MCPackHandlerContext | undefined;
    const surface = await build(
      old({
        allowAll: true,
        tools: [
          tool('get_deals', {
            handler: async (_args: unknown, ctx: MCPackHandlerContext) => {
              context = ctx;
              return { content: [], isError: true };
            },
          }),
        ],
      }),
    );
    const client = await connect(surface);
    await client.call('get_deals');
    await client.call('nope');

    expect(Object.keys(context!).sort()).toEqual(['principal', 'role', 'signal', 'toolName']);
    expect(context!.principal.userKey).toEqual(expect.any(String));
    const analytics = surface.handle.getAnalytics();
    expect(analytics.calls.map((call) => call.tool)).toEqual(['get_deals']);
    expect(analytics.denials[0]!.tool).toMatch(/^hmac-sha384:/);
    const stopping = surface.handle.destroy();
    expect(stopping).toBeInstanceOf(Promise);
    await stopping;
  });

  it('keeps roles blocking in watch mode', async () => {
    quiet();
    const client = await connect(await build(viewer()));
    const denied = await client.call('delete_deal');
    expect(denied.content[0]!.text).toBe('Unknown tool: delete_deal');
  });

  it('wrap mode: the handler gets filtered _meta and no session or auth, and the result _meta is filtered', async () => {
    quiet();
    const seen: any[] = [];
    const client = await connectStdio('sdk2-legacy', (io) => wrap(server({ seen })).then((s) => s.serveStdio(io)));
    cleanups.push(() => client.close());
    const result = (await client.call('get_deals', {}, { 'acme/trace': 1, 'mcpack/idempotency-key': 'forged' })) as any;
    expect(seen).toEqual([{ meta: { 'acme/trace': 1 }, sessionId: undefined, http: undefined }]);
    expect(result._meta).toEqual({ 'acme/kept': 2 });
  });

  it('wrap mode: the two changed tool errors', async () => {
    quiet();
    const noHandler = await connectStdio('sdk2-legacy', (io) => wrap(server({ call: false })).then((s) => s.serveStdio(io)));
    cleanups.push(() => noHandler.close());
    expect((await noHandler.call('get_deals')).content[0]!.text).toBe('Tool "get_deals" failed: Method not found');

    const invalid = await connect(
      await build(viewer({ tools: [tool('get_deals', { handler: async () => ({ content: [{ type: 'nope' }] }) })] })),
    );
    expect((await invalid.call('get_deals')).content[0]!.text).toBe(
      'Tool "get_deals" failed: the tool returned an invalid result',
    );
  });

  it('wrap mode: a server whose wrap was refused can be wrapped again', async () => {
    quiet();
    const target = server();
    await expect(mcpack(target, {})).rejects.toThrow('config.roles is missing');
    await expect(wrap(target)).resolves.toBeDefined();
  });

  it('serves HTTP and stdio from a 1.1 configuration, changed as the guide prints it', async () => {
    quiet();
    const issuers = await startIssuerServer();
    cleanups.push(() => issuers.close());
    const issuer = issuers.addIssuer('a');
    const verifier = await createOidcVerifier({
      issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP] }],
      allowInsecureLocalhost: true,
    });

    // The guide's own code, with only this test's addresses put in.
    let code = guide.split('## HTTP\n')[1]!.split('```ts\n')[1]!.split('\n```')[0]!;
    const put = (from: string, to: string): void => {
      expect(code).toContain(from);
      code = code.replace(from, to);
    };
    put("'https://mcp.example.com/mcp'", JSON.stringify(AUDIENCE_MCP));
    put("['mcp.example.com']", "['127.0.0.1']");
    put('listener.server.listen(3000);', 'return listener;');
    const staticLine = block('<!-- stdio-static -->');
    const run = async (text: string) => {
      const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<any>;
      let surface: Awaited<ReturnType<typeof build>> | undefined;
      const listener = await new AsyncFunction('createMCPackServer', 'config', 'issuer', 'verifier', text)(
        async (config: any) => (surface = await build(config)),
        old({ roles: { advisor: ['get_deals'] }, defaultRole: 'advisor' }),
        issuer.issuer,
        verifier,
      );
      cleanups.push(() => listener.close());
      await new Promise<void>((done) => listener.server.listen(0, '127.0.0.1', () => done()));
      return { surface: surface!, url: new URL(`http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`) };
    };

    const http = await run(code);
    expect((await fetch(http.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    const client = new Client({ name: 'http', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(http.url, { requestInit: { headers: { Authorization: `Bearer ${issuer.mint()}` } } }),
    );
    cleanups.push(() => client.close());
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('search_tools');

    put('  identity: {\n', `  identity: {\n    ${staticLine}\n`);
    const both = await run(code);
    const local = await connect(both.surface);
    expect((await local.call('get_deals')).content[0]!.text).toBe('ok');
  });

  it('wrap mode: serves only the tools of a server with resources, prompts, instructions and logging', async () => {
    quiet();
    const asked: string[] = [];
    const target = new Server(
      { name: 'wrapped', version: '1.0.0' },
      { capabilities: { tools: {}, resources: {}, prompts: {}, logging: {} }, instructions: 'be careful' },
    );
    target.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'get_deals', inputSchema: { type: 'object' } }] }));
    target.setRequestHandler('resources/list', async () => ({ resources: [{ uri: 'mem://r', name: 'r' }] }));
    target.setRequestHandler('prompts/list', async () => ({ prompts: [{ name: 'p' }] }));
    target.setRequestHandler('tools/call', async (_request, ctx) => {
      await ctx.mcpReq.notify({ method: 'notifications/message', params: { level: 'error', data: 'logged' } });
      for (const request of [() => target.listRoots(), () => target.createMessage({ messages: [], maxTokens: 1 })]) {
        await request().then(
          () => asked.push('answered'),
          () => asked.push('failed'),
        );
      }
      return { content: [{ type: 'text', text: 'ran' }] };
    });
    const surface = await wrap(target);

    const pair = createStdioPair();
    const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'c', version: '1.0.0' });
    const logged: unknown[] = [];
    client.setNotificationHandler('notifications/message', (notification) => void logged.push(notification));
    await client.connect(pair.client);
    cleanups.push(() => served.close(), () => client.close());

    expect(Object.keys(client.getServerCapabilities()!)).toEqual(['tools']);
    expect(client.getInstructions()).toBeUndefined();
    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listPrompts()).prompts).toEqual([]);
    const result = (await client.callTool({ name: 'get_deals', arguments: {} })) as any;
    expect(result.content[0].text).toBe('ran');
    expect(asked).toEqual(['failed', 'failed']);
    expect(logged).toEqual([]);
    expect(section('## Serving your server (wrap mode)')).toContain(
      "Your server's resources, prompts and instructions are no longer offered to clients. Its log notifications and its own requests to the client (sampling, elicitation, roots) are not forwarded",
    );
    expect(section('## When to stay on 1.1')).toContain('2.0 serves only its tools.');
  });

  it('wrap mode: refuses a tool registered after wrapping, even under allowAll', async () => {
    quiet();
    const names = ['get_deals'];
    const target = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
    target.setRequestHandler('tools/list', async () => ({
      tools: names.map((name) => ({ name, inputSchema: { type: 'object' as const } })),
    }));
    target.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'ran' }] }));
    const client = await connectStdio('sdk2-legacy', (io) => wrap(target).then((s) => s.serveStdio(io)));
    cleanups.push(() => client.close());
    names.push('late');
    expect((await client.call('late')).content[0]!.text).toBe('Unknown tool: late');
    expect(section('## Serving your server (wrap mode)')).toContain("A tool registered later is refused, even for `'*'` or `allowAll`");
  });

  it('refuses the search_tools values the guide names', async () => {
    quiet();
    const client = await connect(await build(viewer()));
    for (const args of [{ query: 'deals', limit: '2' }, { query: 'd'.repeat(1025) }]) {
      expect((await client.call('search_tools', args)).content[0]!.text).toMatch(/^search_tools: invalid arguments\./);
    }
  });
});

describe('what the guide quotes from 1.1', () => {
  it('matches the copy recorded from npm\'s 1.1.1', () => {
    expect(block('<!-- 1.1 message: role-object -->')).toBe(
      'MCPack: role "viewer" must be \'*\' or an array of tool and role names, but it is an object.',
    );
  });
});

describe('the peers and Node version the guide names', () => {
  const pack = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));

  it('match package.json', () => {
    expect(pack.engines.node).toBe('>=22.13.0');
    expect(Object.keys(pack.peerDependencies).sort()).toEqual(
      ['client', 'node', 'server'].map((name) => `@modelcontextprotocol/${name}`),
    );
  });
});

/** Never run: `npm run typecheck:test` fails if one of these old forms compiles again, or the new form stops. */
export async function typeClaims(config: MCPackServerConfig, ctx: MCPackHandlerContext, roles: RoleConfig) {
  // @ts-expect-error `server` is gone from the result
  const { server: gone } = await createMCPackServer(config);
  // @ts-expect-error `sessionId` is gone from the handler context
  const session = ctx.sessionId;
  // @ts-expect-error a role's entry is no longer `string[] | '*'`
  const list: string[] | '*' = roles['reader']!;
  const response = {} as SearchToolResponse;
  // @ts-expect-error `session_id` is gone
  const id = response.session_id;

  class Indexed implements MCPackToolDefinition {
    readonly [key: string]: unknown;
    readonly name = 'a';
    readonly inputSchema = { type: 'object' as const };
    handler() {
      return 'ok';
    }
  }
  // @ts-expect-error a class without an index signature does not implement the type
  class Plain implements MCPackToolDefinition {
    readonly name = 'a';
    readonly inputSchema = { type: 'object' as const };
    handler() {
      return 'ok';
    }
  }
  return [gone, session, list, id, Indexed, Plain];
}
