/**
 * Finding 1 of plan 21A-29b: progress that arrives in the same read as its request's result. An SDK client before
 * 2.6.0 dropped it; 2.6.0, the floor MCPack declares, delivers it, so every report must reach the SDK client and,
 * through a proxy, the agent.
 */
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { createMCPackProxy } from '../src/index.js';
import { UpstreamStdioTransport } from '../src/transport/upstream-stdio.js';
import { createStdioPair } from './support/line-transport.js';

const UPSTREAM = fileURLToPath(new URL('./support/burst-upstream.mjs', import.meta.url));
/** Every test starts a child process: generous, for slow CI runners. */
const TEST_TIMEOUT = 30_000;
const COUNT = 4;
const ALL = Array.from({ length: COUNT }, (_, i) => i + 1);

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const argsFor = (mode: 'together' | 'spaced'): string[] => [UPSTREAM, `--mode=${mode}`, `--count=${COUNT}`];

/** What an SDK client delivers to `onprogress` over MCPack's own upstream transport, with no gate in between. */
async function deliveredBySdk(mode: 'together' | 'spaced'): Promise<number[]> {
  const client = new Client({ name: 'burst-baseline', version: '1' });
  await client.connect(new UpstreamStdioTransport({ command: process.execPath, args: argsFor(mode), env: {} }));
  cleanups.push(() => client.close());
  const seen: number[] = [];
  await client.callTool({ name: 'burst', arguments: {} }, { onprogress: (p) => seen.push(p.progress) });
  return seen;
}

/** What reaches the agent through a proxy in front of the same upstream. */
async function deliveredToAgent(mode: 'together' | 'spaced', direct: boolean): Promise<number[]> {
  const proxy = await createMCPackProxy({
    allowAll: true,
    upstreams: [{ id: 'burst', transport: 'stdio', command: process.execPath, args: argsFor(mode) }],
  });
  cleanups.push(() => proxy.handle.destroy());
  const pair = createStdioPair();
  const served = await proxy.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const agent = new Client({ name: 'burst-agent', version: '1' });
  await agent.connect(pair.client);
  cleanups.push(async () => {
    await agent.close();
    await served.close();
  });
  const seen: number[] = [];
  const onprogress = (p: { progress: number }): void => void seen.push(p.progress);
  await (direct
    ? agent.callTool({ name: 'burst', arguments: {} }, { onprogress })
    : agent.callTool({ name: 'call_tool', arguments: { name: 'burst', arguments: {} } }, { onprogress }));
  return seen;
}

describe('21A-29b: progress written in the same read as the result', () => {
  it.each([true, false])('through the proxy (direct: %s) every report the upstream wrote reaches the agent, in order', async (direct) => {
    expect(await deliveredBySdk('together')).toEqual(ALL);
    expect(await deliveredToAgent('together', direct)).toEqual(ALL);
  }, TEST_TIMEOUT);

  it.each([true, false])('control: with a turn between the writes, all of them reach the agent (direct: %s)', async (direct) => {
    expect(await deliveredBySdk('spaced')).toEqual(ALL);
    expect(await deliveredToAgent('spaced', direct)).toEqual(ALL);
  }, TEST_TIMEOUT);
});
