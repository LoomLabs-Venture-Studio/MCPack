/**
 * A stdio tool server that MCPack may not signal (one that runs as another user). `SIGKILL` can't be refused to a test's
 * own child, so `kill` is stubbed to do nothing and answer false, as a refused signal does.
 */
import { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMCPackProxy } from '../src/index.js';
import { UpstreamStdioTransport } from '../src/transport/upstream-stdio.js';

const TIMEOUT = 60_000;
/** Lives on after its stdin ends; answers the handshake and lists `tools` (the JSON given as its argument). */
const STAYS = `
  setInterval(() => {}, 1000);
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\\n')) !== -1; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i));
      if (m.id === undefined) continue;
      const result = m.method === 'initialize'
        ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
        : { tools: JSON.parse(process.argv[1]) };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
    }
  });
`;
const GIVEN_UP = /^MCPack: upstream "u": a tool server it started \(process (\d+)\) did not exit after SIGKILL, or MCPack may not signal it\. It may still be running: stop it yourself\.$/;

const realKill = process.kill.bind(process);
const left: number[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of left.splice(0)) {
    try {
      realKill(pid, 'SIGKILL');
    } catch {
      // It has ended.
    }
  }
});

/** Every `kill` of a child is refused, and the lines given up on are collected. */
function refuseSignals() {
  const signals: unknown[] = [];
  vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation((signal) => (signals.push(signal), false));
  const unref = vi.spyOn(ChildProcess.prototype, 'unref');
  const lines: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void lines.push(String(line)));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const givenUp = (): number[] =>
    lines.flatMap((line) => {
      const pid = GIVEN_UP.exec(line)?.[1];
      if (pid === undefined) return [];
      left.push(Number(pid));
      return [Number(pid)];
    });
  return { signals, unref, givenUp };
}

const server = (tools: unknown[]) => ({ command: process.execPath, args: ['-e', STAYS, JSON.stringify(tools)] });

describe('a tool server that may not be signalled', () => {
  it(
    'close() gives it up after SIGKILL, names its process and lets go of it',
    async () => {
      const { signals, unref, givenUp } = refuseSignals();
      const onclose = vi.fn();
      const transport = new UpstreamStdioTransport({ ...server([]), env: {}, upstream: 'u', closeGraceMs: 50, termGraceMs: 50 });
      transport.onclose = onclose;
      await transport.start();
      const pid = transport.pid!;
      await transport.close();
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(givenUp()).toEqual([pid]);
      expect(unref).toHaveBeenCalled();
      expect(onclose).toHaveBeenCalledTimes(1);
      expect(() => realKill(pid, 0)).not.toThrow();
    },
    TIMEOUT,
  );

  it.each([
    ['a refused start ends', []],
    ['destroy() ends', [{ name: 'work', inputSchema: { type: 'object' } }]],
  ])(
    '%s',
    async (_what, tools) => {
      const { givenUp } = refuseSignals();
      const starting = createMCPackProxy({ allowAll: true, defaultRole: 'a', upstreams: [{ id: 'u', transport: 'stdio', ...server(tools) }] });
      if (tools.length === 0) await expect(starting).rejects.toThrow('no tools found');
      else await (await starting).handle.destroy();
      expect(givenUp()).toHaveLength(1);
    },
    TIMEOUT,
  );
});
