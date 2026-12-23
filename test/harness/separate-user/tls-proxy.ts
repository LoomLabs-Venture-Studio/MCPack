/**
 * The separate-user job's TLS-terminating proxy (plan 21A-25, task 2; contracts draft §1.9; ADR-004 decision 10): an
 * approver on another account (or another device) reaches the approver API over HTTPS, and the proxy forwards each
 * request to the gate's approver socket. It runs as the gate's user, the only account that can reach that socket's
 * directory (0700).
 *
 * - **Input**, one JSON line on stdin: `{ "key", "cert", "socketPath" }`. The key and certificate are generated at
 *   run time by enforce-example.ts and never written to the repository or to a command line.
 * - **Before every forward** it checks the socket exactly as MCPack's own approver client does (`checkSocket`: a
 *   socket, not a link, owned by this user, in a directory of this user's with no group or other access). A socket
 *   that fails the check, or isn't there (a listener failover in progress), gets HTTP 502 and nothing is sent: the
 *   token in the request goes nowhere. Between the check and the connect only this user can change the directory.
 * - **Its lines**, on stdout: `tls-proxy: listening on 127.0.0.1:<port>`; for each request either
 *   `tls-proxy: forwarded <method> <path> -> <status> (socket of user <uid>)` or
 *   `tls-proxy: refused <method> <path>: <why>; nothing sent`. Headers, the token among them, are never printed.
 *
 * It stops on SIGTERM or when stdin ends.
 */
import { lstatSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import { checkSocket } from '../../../src/approver/client.js';

const say = (line: string): void => {
  process.stdout.write(`tls-proxy: ${line}\n`);
};

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? error.message : String(error);
};

/** The request line as printed: the method and the path, never a header. */
const what = (req: IncomingMessage): string => `${req.method ?? '?'} ${(req.url ?? '?').slice(0, 200)}`;

function refuse(req: IncomingMessage, res: ServerResponse, why: string): void {
  say(`refused ${what(req)}: ${why}; nothing sent`);
  req.resume();
  if (!res.headersSent) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end('{"error":"bad_gateway"}');
  } else {
    res.destroy();
  }
}

const lines = createInterface({ input: process.stdin });
const first = await new Promise<string | undefined>((resolve) => {
  lines.once('line', resolve);
  lines.once('close', () => resolve(undefined));
});
if (first === undefined) {
  say('no input: expected one JSON line { key, cert, socketPath }');
  process.exit(2);
}
const input = JSON.parse(first) as { key: string; cert: string; socketPath: string };
const uid = process.getuid?.();

const server = createServer({ key: input.key, cert: input.cert }, (req, res) => {
  void (async () => {
    try {
      await checkSocket(input.socketPath, uid);
    } catch (error) {
      refuse(req, res, `the socket check failed (${codeOf(error)}: ${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    let owner: number;
    try {
      owner = lstatSync(input.socketPath).uid;
    } catch (error) {
      refuse(req, res, `the socket went away (${codeOf(error)})`);
      return;
    }
    const upstream = httpRequest({ socketPath: input.socketPath, method: req.method, path: req.url, headers: req.headers }, (answer) => {
      say(`forwarded ${what(req)} -> ${answer.statusCode ?? '?'} (socket of user ${owner})`);
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    let connected = false;
    upstream.on('socket', (socket) => socket.once('connect', () => (connected = true)));
    upstream.on('error', (error) => {
      // Before the connection, nothing was written: the token went nowhere. After it, the gate's listener had it.
      if (!connected) refuse(req, res, `the socket refused the connection (${codeOf(error)})`);
      else {
        say(`failed ${what(req)} after connecting to the socket of user ${owner} (${codeOf(error)})`);
        res.destroy();
      }
    });
    req.pipe(upstream);
  })();
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  say(`listening on 127.0.0.1:${typeof address === 'object' && address !== null ? address.port : '?'}`);
});

const stop = (): void => {
  server.close();
  server.closeAllConnections();
  process.exit(0);
};
process.on('SIGTERM', stop);
lines.on('close', stop);
