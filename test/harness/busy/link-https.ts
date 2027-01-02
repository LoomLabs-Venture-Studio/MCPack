/**
 * How the busy test's gate reaches its tool server over HTTPS: one remote server for all the copies, as the gate sees a
 * server that somebody else runs, in a process of its own (this file, started with `--serve`). It asks for a token and
 * serves the tool server of `tool-server.mjs`, and over the network it is also slow now and then, and loses an answer
 * now and then: the connection is reset, or closed in the middle of the answer, or the server says 503. The call is on
 * the server's list by then, so the gate can't know what became of it, and must not send it again.
 *
 * The gate makes a connection for each call, and may give a call up before the connection stands. The server sees that
 * too: a connection that closes and never brought a whole request. It writes down when, in `unused-<pid>.jsonl`.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { makeCertificates } from '../../support/certificates.js';
import type { Link } from './deployment.js';
import { UPSTREAM_ID, clock } from './rules.js';
import { createToolServer, writeStalls } from './tool-server.mjs';

const HERE = fileURLToPath(import.meta.url);

export async function httpsLink(folder: string, plant?: string): Promise<Link> {
  const root = dirname(folder);
  const certificates = makeCertificates();
  const write = (name: string, text: string): string => (writeFileSync(join(root, name), text, { mode: 0o600 }), join(root, name));
  const [ca, cert, key, token] = [write('ca.pem', certificates.ca), write('server.pem', certificates.good.cert), write('server-key.pem', certificates.good.key), write('server-token', randomBytes(32).toString('base64url'))];
  certificates.remove();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', HERE, '--serve', `--folder=${folder}`, `--cert=${cert}`, `--key=${key}`, `--token=${token}`, ...(plant === undefined ? [] : [`--plant=${plant}`])], { stdio: ['pipe', 'pipe', openSync(join(root, 'tool-server.stderr'), 'a', 0o600)] });
  const url = await new Promise<string>((done, failed) => {
    child.stdout!.once('data', (line: Buffer) => done(String(line).trim()));
    child.once('exit', (code) => failed(new Error(`the HTTPS tool server stopped while it started (${code})`)));
  });
  return {
    upstream: { id: UPSTREAM_ID, transport: 'http', url, caFile: ca, secretHeaders: { Authorization: { scheme: 'Bearer', file: token } } },
    code: dirname(HERE),
    drops: true,
    stop: async () => {
      if (child.exitCode !== null) return;
      const gone = new Promise((done) => child.once('exit', done));
      child.stdin!.end();
      await gone;
    },
  };
}

/** Every so many calls of a tool one is answered late, well within the gate's limit. */
const SLOW_EVERY = 41;
const SLOW_MS = 700;
/** Which answers are lost, by how many calls of the tool have arrived. Of the held calls a few only: each leaves a dead letter. */
const lost = (tool: string, n: number): boolean => (tool === 'refund' ? [2, 20, 40].includes(n) : ['look_up', 'report', 'flaky', 'pay'].includes(tool) && n % 29 === 3);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function serve(options: { readonly folder: string; readonly cert: string; readonly key: string; readonly token: string; readonly plant?: string }): Promise<void> {
  const expected = `Bearer ${readFileSync(options.token, 'utf8')}`;
  const arrived = new Map<string, number>();
  const sockets = new Map<number | undefined, Socket>();
  const used = new WeakSet<Socket>();
  let losses = 0;

  /** Loses the answer, one way after the other. */
  function lose(request: IncomingMessage, response: ServerResponse): void {
    const how = (losses += 1) % 3;
    if (how === 0) sockets.get(request.socket.remotePort)?.resetAndDestroy();
    else if (how === 1) response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' }).write('{"jsonrpc"', () => request.socket.destroy());
    else response.writeHead(503).end();
    // The SDK's transport still answers the request once the connection closes: it writes into nothing.
    response.writeHead = response.end = () => response;
    response.write = () => true;
  }

  async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // The gate's login test comes with no token and with a wrong one, and must be refused.
    if (request.headers.authorization !== expected) return void response.writeHead(401).end();
    let text = '';
    for await (const chunk of request) text += String(chunk);
    used.add(sockets.get(request.socket.remotePort)!);
    const body = text === '' ? undefined : (JSON.parse(text) as { method?: string; params?: { name?: string } });
    const tool = body?.method === 'tools/call' ? body.params?.name : undefined;
    let drop: (() => void) | undefined;
    let dropped = false;
    if (tool !== undefined) {
      const n = (arrived.get(tool) ?? 0) + 1;
      arrived.set(tool, n);
      if (n % SLOW_EVERY === 0) await sleep(SLOW_MS);
      if (lost(tool, n)) drop = () => ((dropped = true), lose(request, response));
    }
    const server = createToolServer(options.folder, options.plant, drop);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // Closing the server of a lost call would send an answer to it: it is left as it is.
    response.on('close', () => void (dropped || server.close()));
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  }

  const https = createServer({ cert: readFileSync(options.cert), key: readFileSync(options.key) }, (request, response) => {
    answer(request, response).catch((error: unknown) => {
      process.stderr.write(`busy tool server: ${error instanceof Error ? error.message : String(error)}\n`);
      response.destroy();
    });
  });
  https.on('connection', (socket: Socket) => {
    const { remotePort } = socket;
    sockets.set(remotePort, socket);
    socket.on('close', () => {
      if (sockets.get(remotePort) === socket) sockets.delete(remotePort);
      if (!used.has(socket)) appendFileSync(join(options.folder, `unused-${process.pid}.jsonl`), `${JSON.stringify({ at: clock() })}\n`);
    });
  });
  await new Promise<void>((done) => https.listen(0, '127.0.0.1', done));
  process.stdout.write(`https://127.0.0.1:${(https.address() as AddressInfo).port}/mcp\n`);
  writeStalls(options.folder);
  process.stdin.once('end', () => process.exit(0)).resume();
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === HERE) {
  const { values } = parseArgs({ options: { serve: { type: 'boolean' }, folder: { type: 'string' }, cert: { type: 'string' }, key: { type: 'string' }, token: { type: 'string' }, plant: { type: 'string' } } });
  await serve({ folder: values.folder!, cert: values.cert!, key: values.key!, token: values.token!, ...(values.plant === undefined ? {} : { plant: values.plant }) });
}
