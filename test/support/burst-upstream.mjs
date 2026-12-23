/**
 * A bare JSON-RPC stdio upstream for the progress tests (21A-29b), plain JavaScript and no SDK, so it writes exactly
 * the bytes a test asks for. One tool, `burst`, answers a call with `--count=<n>` progress notifications (under the
 * token the request carried) and then the result:
 * - `--mode=together` (default): all of them in ONE write, as an upstream that flushes once does;
 * - `--mode=spaced`: each in its own write, with a turn of the event loop between.
 */
import { createInterface } from 'node:readline';

const options = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, '').split('=');
    return [key, rest.join('=')];
  }),
);
const count = Number(options.count ?? 4);
const spaced = options.mode === 'spaced';

const write = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id, result) => write({ jsonrpc: '2.0', id, result });

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    return reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'burst', version: '1.0.0' } });
  }
  if (method === 'tools/list') {
    return reply(id, { tools: [{ name: 'burst', description: 'Reports progress, then answers', inputSchema: { type: 'object', properties: {} } }] });
  }
  if (method !== 'tools/call') return;
  const token = params?._meta?.progressToken;
  const notice = (n) => JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: n, total: count } }) + '\n';
  const result = JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'done' }] } }) + '\n';
  if (!spaced) {
    let out = '';
    for (let n = 1; n <= count; n += 1) out += notice(n);
    process.stdout.write(out + result);
    return;
  }
  let n = 0;
  const next = () => {
    if (n < count) {
      n += 1;
      process.stdout.write(notice(n));
      setTimeout(next, 5);
    } else process.stdout.write(result);
  };
  next();
});
