/**
 * The example's upstream over HTTPS (21B contracts §8.1, §8.4): the same two
 * tools and ledger as `counting-upstream.mjs` (`counting-tools.mjs`), served
 * by a real SDK 2.x MCP server over `NodeStreamableHTTPServerTransport` on
 * `127.0.0.1`, with a port the system picks. MCPack doesn't start it: `run.ts`
 * does, and the gate is given its URL.
 *
 * It requires its token: every request without `Authorization: Bearer <the
 * token file's content>` gets 401 before the server sees it. It is stateless,
 * a new server and transport for each request.
 *
 * Arguments: `--cert=`, `--key=`, `--token-file=`, and, as for the stdio
 * upstream, `--ledger=` and `--journal=`. Once it listens it writes one line,
 * `https-upstream: listening <url>`, to stdout. It stops when its stdin ends
 * or on SIGTERM. With `--port=<port>` it is a service instead: it listens on
 * that port, and only SIGTERM stops it, since a service manager gives it an
 * empty stdin.
 *
 * Self-test, by `MCPACK_E2E_FAULT`: `https-deliver-twice`, it records the
 * large refund twice, as if the gate had sent it twice.
 */
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { createCountingUpstream } from './counting-tools.mjs';

/** The value of `--<name>=<value>`, or undefined. */
const option = (name) => {
  const arg = process.argv.slice(2).find((given) => given.startsWith(`--${name}=`));
  return arg === undefined ? undefined : arg.slice(`--${name}=`.length);
};
const upstream = createCountingUpstream({
  ledger: option('ledger'),
  journal: option('journal'),
  fault: process.env.MCPACK_E2E_FAULT === 'https-deliver-twice' ? 'deliver-twice' : undefined,
});
const expected = Buffer.from(`Bearer ${readFileSync(option('token-file'), 'utf8').trim()}`);

/** Whether the request presents the token. */
function authorised(header) {
  const given = Buffer.from(header ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function answer(request, response) {
  if (!authorised(request.headers.authorization)) {
    response.writeHead(401, { 'Content-Type': 'text/plain' }).end('unauthorised');
    return;
  }
  const server = upstream.newServer();
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.on('close', () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(request, response);
}

const https = createServer({ cert: readFileSync(option('cert')), key: readFileSync(option('key')) }, (request, response) => {
  answer(request, response).catch((error) => {
    process.stderr.write(`https-upstream: ${error instanceof Error ? error.message : String(error)}\n`);
    response.destroy();
  });
});

let stopping = false;
/** Stop listening and close every connection; the process then has nothing left to do and exits. */
function stop() {
  if (stopping) return;
  stopping = true;
  https.close();
  https.closeAllConnections();
  process.stdin.destroy();
}
const port = option('port');
if (port === undefined) process.stdin.on('end', stop).resume();
process.on('SIGTERM', stop);

https.listen(Number(port ?? 0), '127.0.0.1', () => {
  process.stdout.write(`https-upstream: listening https://127.0.0.1:${https.address().port}/mcp\n`);
});
