/**
 * Deployment keys in the config and the async startup step (18-22, D-18-03,
 * D-18-28): KP-8 (the `keys` config key), KP-5 end to end (a failing or slow
 * provider rejects both entry points) and KP-9 (keys load once per process).
 */
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import { createMCPackServer } from '../src/build.js';
import { MCPackEngine } from '../src/core.js';
import { createBuildBackend } from '../src/backend.js';
import { DEFAULT_KEY_LOAD_TIMEOUT_MS } from '../src/keys/provider.js';
import type { DeploymentKeysConfig, KeyProvider, KeyPurpose, KeyRing } from '../src/keys/provider.js';
import { BUILD_CONFIG_KEYS, WRAP_CONFIG_KEYS, assemble, snapshotForStartup, startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig, MCPackServer, MCPackServerConfig } from '../src/types.js';
import { mcpack } from '../src/wrap.js';
import { createStdioPair } from './support/line-transport.js';

const TOOLS: MCPackServerConfig['tools'] = [
  {
    name: 'echo',
    description: 'Echo a note back',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
    handler: (args: Record<string, unknown>) => `echo:${String(args['note'])}`,
  },
];

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function configKeys(): DeploymentKeysConfig {
  return {
    request: { active: { id: 'req-1', key: randomBytes(32) } },
    requestState: { active: { id: 'rs-1', key: randomBytes(32).toString('base64') } },
    content: { active: { id: 'ct-1', key: randomBytes(32).toString('base64url') } },
    webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
    principal: { active: { id: 'pr-1', key: randomBytes(32) } },
  };
}

function ring(): KeyRing {
  return { active: { id: 'k1', key: new Uint8Array(randomBytes(32)) }, retired: [] };
}

/** A provider that counts its loads. */
function countingProvider(): KeyProvider & { readonly loads: KeyPurpose[] } {
  const loads: KeyPurpose[] = [];
  return {
    name: 'counting',
    loads,
    load: async (purpose: KeyPurpose) => {
      loads.push(purpose);
      return ring();
    },
  };
}

function buildConfig(extra: Partial<MCPackServerConfig> = {}): MCPackServerConfig {
  return { name: 'keys-server', version: '1.0.0', tools: TOOLS, allowAll: true, ...extra };
}

function wrappedServer(): Server {
  const server = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({
    tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' as const, properties: {} } }],
  }));
  server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  return server;
}

type Entry = 'build' | 'wrap';
async function start(entry: Entry, config: MCPackConfig, server: Server = wrappedServer()): Promise<MCPackServer> {
  const surface = entry === 'build' ? await createMCPackServer(buildConfig(config)) : await mcpack(server, config);
  cleanups.push(() => surface.handle.destroy());
  return surface;
}

const throwing: KeyProvider = {
  name: 'vault',
  load: async () => {
    throw new Error('vault unreachable');
  },
};
const hanging: KeyProvider = { name: 'slow', load: () => new Promise<KeyRing>(() => {}) };

describe('KP-8: config.keys', () => {
  it('KP-8: keys is an accepted top-level key in both modes', () => {
    expect(BUILD_CONFIG_KEYS).toContain('keys');
    expect(WRAP_CONFIG_KEYS).toContain('keys');
  });

  it.each<Entry>(['build', 'wrap'])('KP-8 (%s): keys as config fields or as a KeyProvider start the server', async (entry) => {
    await expect(start(entry, { allowAll: true, keys: configKeys() })).resolves.toBeDefined();
    const provider = countingProvider();
    await expect(start(entry, { allowAll: true, keys: provider })).resolves.toBeDefined();
    expect([...provider.loads].sort()).toEqual(['content', 'principal', 'request', 'requestState', 'webhook']);
  });

  it.each<Entry>(['build', 'wrap'])('KP-8 (%s): the misspelled key "key" is refused by the allow-list', async (entry) => {
    const config = { allowAll: true, key: configKeys() } as unknown as MCPackConfig;
    await expect(start(entry, config)).rejects.toThrow('MCPack: config has the unknown key "key"');
  });

  it('KP-8: malformed key fields are refused before the engine exists', async () => {
    const destroy = vi.spyOn(MCPackEngine.prototype, 'destroy');
    await expect(start('build', { allowAll: true, keys: { request: {} } as never })).rejects.toThrow(
      'MCPack: config.keys.request.active must be an object { id, key }',
    );
    expect(destroy).not.toHaveBeenCalled();
  });

  it('KP-8: without keys, startup loads nothing and the assembly carries no keys', async () => {
    const assembled = assembleEnforcing(buildConfig() as MCPackConfig, {
      ...createBuildBackend(TOOLS as never),
      serverInfo: { name: 'keys-server', version: '1.0.0' },
    });
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.keyProvider).toBeUndefined();
    expect(await startAssembled(assembled)).toBe(assembled);
  });

  it('KP-8: the started assembly holds the loaded keys, frozen', async () => {
    const assembled = assembleEnforcing(buildConfig({ keys: configKeys() }) as MCPackConfig, {
      ...createBuildBackend(TOOLS as never),
      serverInfo: { name: 'keys-server', version: '1.0.0' },
    });
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.keys).toBeUndefined();
    const started = await startAssembled(assembled);
    expect(Object.isFrozen(started)).toBe(true);
    expect(started.keys?.provider).toBe('config');
    expect(started.keys?.request.active.id).toBe('req-1');
    expect(started.gate).toBe(assembled.gate);
  });
});

describe('KP-5 end to end: a failing or slow key provider rejects startup', () => {
  it.each<Entry>(['build', 'wrap'])('KP-5 (%s): a throwing provider rejects, without its own error text, and nothing is served', async (entry) => {
    const destroy = vi.spyOn(MCPackEngine.prototype, 'destroy');
    const server = wrappedServer();
    const error = await start(entry, { allowAll: true, keys: throwing }, server).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toMatch(/^MCPack: key provider "vault" failed to load the \w+ keys\.$/);
    expect(error?.message).not.toContain('unreachable');
    expect(destroy).toHaveBeenCalledTimes(1);
    if (entry === 'wrap') {
      // The wrapped server is released: it can be wrapped again.
      await expect(start('wrap', { allowAll: true }, server)).resolves.toBeDefined();
    }
  });

  it.each<Entry>(['build', 'wrap'])('KP-5 (%s): a provider that never resolves rejects after the 10 s startup timeout', async (entry) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const destroy = vi.spyOn(MCPackEngine.prototype, 'destroy');
    const server = wrappedServer();
    const pending = start(entry, { allowAll: true, keys: hanging }, server);
    const settled = pending.then(
      () => 'resolved',
      (e: unknown) => (e as Error).message,
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_KEY_LOAD_TIMEOUT_MS - 1);
    let early: string | undefined;
    void settled.then((v) => (early = v));
    await Promise.resolve();
    expect(early).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled).toBe(`MCPack: key provider "slow" did not load the keys within ${DEFAULT_KEY_LOAD_TIMEOUT_MS} ms.`);
    expect(destroy).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    if (entry === 'wrap') await expect(start('wrap', { allowAll: true }, server)).resolves.toBeDefined();
  });

  it('KP-5: startAssembled honours a custom timeout', async () => {
    const assembled = assembleEnforcing(buildConfig({ keys: hanging }) as MCPackConfig, {
      ...createBuildBackend(TOOLS as never),
      serverInfo: { name: 'keys-server', version: '1.0.0' },
    });
    await expect(startAssembled(assembled, { keyLoadTimeoutMs: 5 })).rejects.toThrow('within 5 ms');
  });

  it('KP-5: a failed startup destroys the gate, so its hold-sweep timer does not outlive the refusal', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const config = {
      name: 'keys-server',
      version: '1.0.0',
      tools: TOOLS,
      roles: { agent: { tools: ['echo'] }, lead: { tools: '*' } },
      rulebook: { version: 1, tools: { echo: { needsPlan: false } }, planApproverRole: 'lead', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 60 } } },
      keys: throwing,
    } as unknown as MCPackConfig;
    const assembled = assembleEnforcing(config, {
      ...createBuildBackend(TOOLS as never),
      serverInfo: { name: 'keys-server', version: '1.0.0' },
      store: createTestMemoryStateStore(),
    });
    const gateDestroy = vi.spyOn(assembled.gate, 'destroy');
    // The sweep timer is running before the keys load.
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);
    await expect(startAssembled(assembled)).rejects.toThrow('failed to load');
    expect(gateDestroy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // A sweep tick after the refusal runs nothing.
    const before = assembled.gate.holdMetrics();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(assembled.gate.holdMetrics()).toEqual(before);
  });

  it('T-18-22-01: key bytes never appear in a startup refusal (canary scan)', async () => {
    const canary = Buffer.alloc(31, 0x5a);
    const forms = [canary.toString('base64'), canary.toString('base64url'), canary.toString('hex')];
    const keys = configKeys();
    keys.webhook.active.key = canary.toString('base64');
    const leaky: KeyProvider = {
      name: 'leaky',
      load: async () => {
        throw new Error(`bad ${forms.join(' ')}`);
      },
    };
    const texts: string[] = [];
    for (const k of [keys, leaky]) {
      for (const entry of ['build', 'wrap'] as const) {
        await start(entry, { allowAll: true, keys: k }).catch((e: unknown) => {
          texts.push(String(e), (e as Error).stack ?? '', JSON.stringify(e));
        });
      }
    }
    expect(texts.length).toBe(12);
    for (const text of texts) for (const form of forms) expect(text).not.toContain(form);
  });
});

describe('KP-9: keys are loaded exactly once per process', () => {
  it.each<Entry>(['build', 'wrap'])('KP-9 (%s): 100 requests after startup make no further loads', async (entry) => {
    const provider = countingProvider();
    const surface = await start(entry, { allowAll: true, keys: provider });
    expect(provider.loads).toHaveLength(5);
    const pair = createStdioPair();
    const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'kp9', version: '1.0.0' });
    await client.connect(pair.client as never);
    cleanups.push(async () => {
      await client.close();
      await served.close();
    });
    for (let i = 0; i < 100; i++) {
      const result = await client.callTool({ name: 'search_tools', arguments: { query: 'echo' } });
      expect(result.isError).not.toBe(true);
    }
    expect(provider.loads).toHaveLength(5);
  });
});

describe('21A-09b: the keys given as fields are part of the snapshot', () => {
  it('key bytes the caller changes after the snapshot (while a backend starts) are not the bytes that load', async () => {
    const keys = configKeys();
    const original = new Uint8Array(keys.request.active.key as Uint8Array);
    const snapshot = snapshotForStartup(buildConfig({ keys }) as MCPackConfig, BUILD_CONFIG_KEYS);
    // The wrapped server, or an upstream, runs here in the real order; the caller's bytes change under MCPack.
    (keys.request.active.key as Uint8Array).fill(0);
    keys.request.active.id = 'swapped';
    const assembled = assemble(snapshot, { ...createBuildBackend(TOOLS as never), serverInfo: { name: 'keys-server', version: '1.0.0' } });
    cleanups.push(() => assembled.handle.destroy());
    const started = await startAssembled(assembled);
    expect(started.keys?.request.active.id).toBe('req-1');
    expect([...started.keys!.request.active.key]).toEqual([...original]);
  });

  it('assemble given an unprepared configuration takes the same snapshot itself', async () => {
    const keys = configKeys();
    const assembled = assemble(buildConfig({ keys }) as MCPackConfig, { ...createBuildBackend(TOOLS as never), serverInfo: { name: 'keys-server', version: '1.0.0' } });
    cleanups.push(() => assembled.handle.destroy());
    keys.request.active.id = 'swapped-after-assemble';
    expect((await startAssembled(assembled)).keys?.request.active.id).toBe('req-1');
  });
});
