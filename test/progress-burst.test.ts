/**
 * Finding 1 of plan 21A-29b: an SDK client can drop a progress notification that arrives in the same read as its
 * request's result (SDK 2.4.0 and 2.5.0 drop all of them; the fix is in 2.6.0, where the progress handler is removed
 * one microtask later). On a 2.6.0 or later client every report must reach the SDK client and, through a proxy, the
 * agent. On an older client the test asks only whether MCPack adds loss of its own: what reaches the agent through a
 * proxy is exactly what an SDK client delivers over the same transport from the same upstream.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { createMCPackProxy } from '../src/index.js';
import { UpstreamStdioTransport } from '../src/transport/upstream-stdio.js';
import { createStdioPair } from './support/line-transport.js';
import { SDK_CLIENT_VERSION, sdkClientAtLeast } from './support/sdk-version.js';

const UPSTREAM = fileURLToPath(new URL('./support/burst-upstream.mjs', import.meta.url));
/** Every test starts a child process: generous, for slow CI runners. */
const TEST_TIMEOUT = 30_000;
const COUNT = 4;
const ALL = Array.from({ length: COUNT }, (_, i) => i + 1);

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The upstream's arguments, and the `onprogress` that records each report and, in `spaced` mode, tells the upstream. */
function burst(mode: 'together' | 'spaced'): { args: string[]; seen: number[]; onprogress: (p: { progress: number }) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-burst-'));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const seen: number[] = [];
  return {
    args: [UPSTREAM, `--mode=${mode}`, `--count=${COUNT}`, `--seen=${dir}`],
    seen,
    onprogress: (p) => {
      seen.push(p.progress);
      writeFileSync(join(dir, String(p.progress)), '');
    },
  };
}

/** What an SDK client delivers to `onprogress` over MCPack's own upstream transport, with no gate in between. */
async function deliveredBySdk(mode: 'together' | 'spaced'): Promise<number[]> {
  const { args, seen, onprogress } = burst(mode);
  const client = new Client({ name: 'burst-baseline', version: '1' });
  await client.connect(new UpstreamStdioTransport({ command: process.execPath, args, env: {} }));
  cleanups.push(() => client.close());
  await client.callTool({ name: 'burst', arguments: {} }, { onprogress });
  return seen;
}

/** What reaches the agent through a proxy in front of the same upstream. */
async function deliveredToAgent(mode: 'together' | 'spaced', direct: boolean): Promise<number[]> {
  const { args, seen, onprogress } = burst(mode);
  const proxy = await createMCPackProxy({
    allowAll: true,
    upstreams: [{ id: 'burst', transport: 'stdio', command: process.execPath, args }],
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
  await (direct
    ? agent.callTool({ name: 'burst.burst', arguments: {} }, { onprogress })
    : agent.callTool({ name: 'call_tool', arguments: { name: 'burst.burst', arguments: {} } }, { onprogress }));
  return seen;
}

describe('21A-29b: progress written in the same read as the result', () => {
  it.each([true, false])(`through the proxy (direct: %s) everything the SDK client delivers reaches the agent, in order, and nothing more; all of it from client 2.6.0 (client ${SDK_CLIENT_VERSION})`, async (direct) => {
    const delivered = await deliveredBySdk('together');
    const reached = await deliveredToAgent('together', direct);
    if (sdkClientAtLeast(2, 6)) {
      expect(delivered).toEqual(ALL);
      expect(reached).toEqual(ALL);
    } else {
      expect(reached).toEqual(delivered);
      // Whatever the SDK delivers is a prefix of what was sent: 0 on 2.4.0 and 2.5.0.
      expect(reached).toEqual(ALL.slice(0, reached.length));
    }
  }, TEST_TIMEOUT);

  it.each([true, false])('control: with each one read before the next is written, all of them reach the agent (direct: %s)', async (direct) => {
    expect(await deliveredBySdk('spaced')).toEqual(ALL);
    expect(await deliveredToAgent('spaced', direct)).toEqual(ALL);
  }, TEST_TIMEOUT);
});
