/**
 * A hand-written MCP server over HTTPS that misbehaves on request (21B
 * contracts §8.1), on `127.0.0.1` with a port the system picks. It answers
 * `initialize` and `tools/list`, plays the fault that a tool, another method
 * or `reply` is the name of, and records every request it receives, so a test
 * can count sends.
 */
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { ServerOptions } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';

export type Message = { method?: string; id?: number; params?: Record<string, unknown> };

/** Plays the answer to one message that has arrived whole. `answer` is the right answer's text. */
export type Fault = (call: { response: ServerResponse; tls: TLSSocket; tcp: Socket; answer: string; message: Message; headers: IncomingHttpHeaders }) => void;

const SERVER_TEXT = 'MARKER-server-text'; // No error of MCPack's may repeat it.

const FAULTS: Readonly<Record<string, Fault>> = {
  ok: ({ response, answer }) => response.end(answer),
  accept: ({ response }) => response.writeHead(202).end(),
  silent: () => {},
  reset: ({ tcp }) => tcp.resetAndDestroy(),
  cut: ({ response, tcp, answer }) => {
    response.writeHead(200, { 'Content-Length': answer.length });
    response.write(answer.slice(0, 10), () => tcp.destroy());
  },
  unavailable: ({ response }) => response.writeHead(503, SERVER_TEXT, { 'X-Text': SERVER_TEXT }).end(SERVER_TEXT),
  redirect: ({ response }) => response.writeHead(307, { Location: `/${SERVER_TEXT}` }).end(),
  garbage: ({ response }) => response.end(SERVER_TEXT),
  wrongId: ({ response, answer }) => response.end(answer.replace(/"id":\d+/, '"id":"1"')),
};

export async function startHttpsUpstream(options: ServerOptions, extra: Readonly<Record<string, Fault>> = {}) {
  const faults: Readonly<Record<string, Fault>> = { ...FAULTS, ...extra };
  /** Every request whose headers have arrived; `body` grows as the rest does. */
  const received: Array<{ headers: IncomingHttpHeaders; raw: string[]; body: string }> = [];
  const verbs: Array<string | undefined> = [];
  const whole: Message[] = [];
  const sockets = new Map<number | undefined, Socket>();
  const server = createServer(options, (request, response) => {
    const record = { headers: request.headers, raw: request.rawHeaders, body: '' };
    received.push(record);
    verbs.push(request.method);
    request.on('error', () => {});
    request.on('data', (chunk: Buffer) => (record.body += chunk.toString('latin1')));
    request.on('end', () => {
      // A `DELETE` has no body: it counts as a message with that method.
      const message = (record.body === '' ? { method: request.method } : JSON.parse(record.body)) as Message;
      whole.push(message);
      const { id, method = 'reply', params } = message;
      const results: Record<string, unknown> = {
        initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'faults', version: '1' } },
        'tools/list': { tools: Object.keys(faults).map((name) => ({ name, inputSchema: { type: 'object' } })) },
        'tools/call': { content: [{ type: 'text', text: 'done' }] },
      };
      const answer = JSON.stringify({ jsonrpc: '2.0', id, result: results[method] });
      const tls = request.socket as TLSSocket;
      const play = faults[method === 'tools/call' ? String(params?.name) : method] ?? faults[method in results ? 'ok' : 'accept']!;
      response.setHeader('Content-Type', 'application/json');
      play({ response, tls, tcp: sockets.get(tls.remotePort)!, answer, message, headers: request.headers });
    });
  });
  server.on('connection', (socket: Socket) => {
    const { remotePort } = socket;
    sockets.set(remotePort, socket);
    socket.on('close', () => sockets.get(remotePort) === socket && sockets.delete(remotePort)); // The port may be in use again.
    socket.on('error', () => {});
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `https://127.0.0.1:${port}/mcp`,
    port,
    server,
    received,
    /** The HTTP method of each, in the same order. */
    verbs: () => [...verbs],
    /** How many connections are open. */
    open: () => sockets.size,
    /** The messages with this method (none: MCPack's replies), of the requests received whole. */
    messages: (method?: string) => whole.filter((message) => message.method === method),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets.values()) socket.destroy();
      }),
  };
}
