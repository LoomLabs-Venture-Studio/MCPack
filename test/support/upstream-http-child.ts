/**
 * Runs `UpstreamHttpTransport` in a process of its own, for the environment
 * variables and Node options a test gives it, and prints one line of JSON.
 * `node --import tsx upstream-http-child.ts '<ChildInput>'`
 */
import { request } from 'node:https';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import { UpstreamHttpTransport } from '../../src/transport/upstream-http.js';
import type { UpstreamHttpOptions } from '../../src/transport/upstream-http.js';

export interface ChildInput {
  readonly transport: Omit<UpstreamHttpOptions, 'allowPeer'>;
  /** Sent and awaited before anything else. */
  readonly initialize?: JSONRPCMessage;
  /** Called and awaited first. */
  readonly tool: string;
  /** Called next, and still open when the transport is closed. */
  readonly left?: readonly string[];
  /** Also send one request with Node's defaults, and this header given early. */
  readonly control?: { readonly header: string; readonly ca?: string };
}
export interface ChildResult {
  /** `answered`, `unknown`, or why it was not sent and the code; `left` the same, after `close()`. */
  readonly outcome: string;
  readonly left: readonly string[];
  /** The sockets and timers that `close()` left open. */
  readonly open: readonly string[];
  readonly control: boolean;
}

const input = JSON.parse(process.argv[2]!) as ChildInput;
const transport = new UpstreamHttpTransport({ ...input.transport, allowPeer: undefined });
await transport.start();
if (input.initialize !== undefined) await transport.send(input.initialize);
let id = 0;
const message = (name: string) => ({ jsonrpc: '2.0' as const, id: ++id, method: 'tools/call', params: { name } });
const run = (name: string): Promise<string> =>
  transport.send(message(name)).then(() => 'answered', ({ reason = 'unknown', code = '' }) => `${reason} ${code}`.trim());
const outcome = await run(input.tool);
const running = (input.left ?? []).map(run);
if (running.length > 0) await new Promise((resolve) => setTimeout(resolve, 300));
await transport.close();
const left = await Promise.all(running);
const open = process.getActiveResourcesInfo().filter((kind) => /TCP|TLS|Timeout/.test(kind));

const sent =
  input.control !== undefined &&
  (await new Promise<boolean>((resolve) => {
    const { header, ...ca } = input.control!;
    const options = { method: 'POST', headers: { 'X-Control': header }, ...ca };
    request(input.transport.url, options, (response) => response.resume().on('end', () => resolve(true)))
      .on('error', () => resolve(false))
      .end(JSON.stringify(message(input.tool)));
  }));
process.stdout.write(`${JSON.stringify({ outcome, left, open, control: sent } satisfies ChildResult)}\n`);
