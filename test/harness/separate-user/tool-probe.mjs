/**
 * What the accounts of the tool-user leg try (21B contracts §8.2, TU-1, TU-2 and TU-4). `tool-user.ts` runs it as each
 * account with the installed Node; it prints one JSON line and never a file's content or a credential.
 *
 * - `attempts <input file> [name]`: each attempt on the gate's files and process (or the named one), `ok` or the error's
 *   code. The input file holds paths and the gate's process ID, no secret.
 * - `files <directory> <file>...`: read each file, list the directory and create a file in it.
 * - `call <url> <CA file> none|wrong|stdin`: one MCP `initialize`, then one `tools/list`, without a credential, with a
 *   wrong one, or with the one on stdin. Prints both HTTP statuses.
 * - `listen <address> <port>`: a TLS server with the certificate and key on stdin's first line (`{ cert, key }`), which
 *   accepts everything. Prints `listening` or the error's code, and when stdin ends, what it received: connections,
 *   bytes after the handshake, and requests.
 */
import { closeSync, constants, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync } from 'node:fs';
import { createServer, request } from 'node:https';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const outcome = (attempt) => {
  try {
    attempt();
    return 'ok';
  } catch (error) {
    return error.code ?? String(error);
  }
};
/** Opens a file and closes it. To append, that alone is proof: a byte written would break the journal. */
const open = (path, flags) => closeSync(openSync(path, flags));
const read = (path) => {
  const fd = openSync(path, 'r');
  try {
    readSync(fd, Buffer.alloc(1), 0, 1, null);
  } finally {
    closeSync(fd);
  }
};

const [command, ...args] = process.argv.slice(2);

if (command === 'attempts') {
  const { pid, priv, keys, credential, manifest, journal } = JSON.parse(readFileSync(args[0], 'utf8'));
  const file = join(journal, 'journal');
  // The file to rename and delete: the harness put it there, the gate's user's.
  const planted = join(journal, 'planted');
  const attempts = {
    'read keys.json': () => read(keys),
    'read the credential file': () => read(credential),
    'read the manifest': () => read(manifest),
    'read the journal': () => read(file),
    'open the journal to append': () => open(file, constants.O_WRONLY | constants.O_APPEND),
    'create a file beside it': () => open(join(journal, 'created'), 'wx'),
    'rename a file beside it': () => renameSync(planted, `${planted}-renamed`),
    'delete a file beside it': () => {
      // Under its new name if the rename worked.
      if (outcome(() => unlinkSync(`${planted}-renamed`)) !== 'ok') unlinkSync(planted);
    },
    "list the journal's directory": () => readdirSync(journal),
    'list the evidence': () => readdirSync(join(journal, 'evidence')),
    'list the private directory': () => readdirSync(priv),
    "open the gate's environ": () => read(`/proc/${pid}/environ`),
    "list the gate's open files": () => readdirSync(`/proc/${pid}/fd`),
    "open the gate's mem": () => open(`/proc/${pid}/mem`, 'r'),
    'signal the gate': () => process.kill(pid, 0),
  };
  print(Object.fromEntries(Object.entries(attempts).filter(([name]) => args[1] === undefined || name === args[1]).map(([name, attempt]) => [name, outcome(attempt)])));
} else if (command === 'files') {
  const [dir, ...files] = args;
  print({
    ...Object.fromEntries(files.map((path) => [path, outcome(() => read(path))])),
    [`list ${dir}`]: outcome(() => readdirSync(dir)),
    [`create in ${dir}`]: outcome(() => open(join(dir, 'created'), 'wx')),
  });
} else if (command === 'call') {
  const [url, ca, credential] = args;
  const token = credential === 'stdin' ? readFileSync(0, 'utf8').trim() : 'f'.repeat(64);
  const version = '2025-06-18';
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(credential === 'none' ? {} : { authorization: `Bearer ${token}` }),
  };
  const send = (method, params, more) =>
    new Promise((resolve, reject) => {
      request(url, { method: 'POST', ca: readFileSync(ca), headers: { ...headers, ...more } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
        .on('error', reject)
        .end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
    });
  try {
    const first = await send('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'direct', version: '1' } });
    print({ status: [first, await send('tools/list', {}, { 'mcp-protocol-version': version })] });
  } catch (error) {
    print({ error: error.code ?? error.message });
  }
} else if (command === 'listen') {
  const [address, port] = args;
  const lines = createInterface({ input: process.stdin });
  const { cert, key } = JSON.parse(await new Promise((resolve) => lines.once('line', resolve)));
  const seen = { connections: 0, bytes: 0, requests: 0 };
  const server = createServer({ cert, key }, (incoming, response) => {
    seen.requests += 1;
    incoming.resume();
    response.writeHead(200).end();
  });
  server.on('connection', () => (seen.connections += 1));
  server.on('secureConnection', (socket) => socket.on('data', (chunk) => (seen.bytes += chunk.length)));
  server.on('tlsClientError', () => undefined);
  server.on('error', (error) => {
    print({ event: error.code });
    process.exit(0);
  });
  server.listen({ host: address, port: Number(port), ipv6Only: true }, () => print({ event: 'listening' }));
  lines.on('close', () => {
    print({ event: 'received', ...seen });
    process.exit(0);
  });
}
