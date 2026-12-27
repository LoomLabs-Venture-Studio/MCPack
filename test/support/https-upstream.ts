/**
 * A hand-written MCP server over HTTPS that misbehaves on request (21B
 * contracts §8.1), on `127.0.0.1` with a port the system picks. It answers
 * `initialize` and `tools/list`, plays the fault a tool is named after, and
 * records every request it receives, so a test can count sends.
 */
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { ServerOptions } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';

type Message = { method: string; id?: number; params?: Record<string, unknown> };

/** Plays one `tools/call` whose body has arrived whole. `answer` is the right answer's text. */
export type Fault = (call: { response: ServerResponse; tls: TLSSocket; tcp: Socket; answer: string }) => void;

const SERVER_TEXT = 'MARKER-server-text'; // No error of MCPack's may repeat it.

const FAULTS: Readonly<Record<string, Fault>> = {
  ok: ({ response, answer }) => response.end(answer),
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
  const received: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
  const whole: Message[] = [];
  const sockets = new Map<number | undefined, Socket>();
  const server = createServer(options, (request, response) => {
    const record = { headers: request.headers, body: '' };
    received.push(record);
    request.on('error', () => {});
    request.on('data', (chunk: Buffer) => (record.body += chunk.toString('latin1')));
    request.on('end', () => {
      const message = JSON.parse(record.body) as Message;
      whole.push(message);
      const answer = (result: unknown): string => JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
      response.setHeader('Content-Type', 'application/json');
      if (message.id === undefined) response.writeHead(202).end();
      else if (message.method === 'initialize') {
        response.end(answer({ protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'faults', version: '1' } }));
      } else if (message.method === 'tools/list') {
        response.end(answer({ tools: Object.keys(faults).map((name) => ({ name, inputSchema: { type: 'object' } })) }));
      } else {
        const tls = request.socket as TLSSocket;
        faults[String(message.params?.name)]!({ response, tls, tcp: sockets.get(tls.remotePort)!, answer: answer({ content: [{ type: 'text', text: 'done' }] }) });
      }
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
    /** The messages with this method, of the requests received whole. */
    messages: (method: string) => whole.filter((message) => message.method === method),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets.values()) socket.destroy();
      }),
  };
}
