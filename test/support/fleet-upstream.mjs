/**
 * One of several stdio MCP servers behind one gate (21D; test/several-servers.test.ts). Plain JavaScript, without the SDK.
 * `--log=<file>` gets one JSON line per event: `start` (its PID and its whole environment), `initialize`, `list`, `call`
 * and `cancelled`.
 *
 * - `--barrier=<dir> --count=<n>`: puts a file in `dir`, and answers `initialize` only once `n` are there. So it never
 *   answers a gate that starts its servers one after another.
 * - `--delay=<ms>`: answers `initialize` that much later.
 * - `--fail=<how>`: `exit` (at `initialize`), `silent` (to `initialize`), `silent-list`, `cursor` (the list repeats one),
 *   `twice` (it lists a tool twice), `page-2` (an error that repeats its environment's `TOKEN`), `leave` (exits once it has
 *   listed its tools).
 * - `--stubborn`: ignores the end of its input and SIGTERM.
 * - `--launcher`: starts the server as its own child, which has this one's input and output, and waits for it.
 * - `--tools=<n>`: how many more tools it lists.
 *
 * Its tool `work` answers `<--name> did <n>` after `ms`, and reports progress `n` first when asked to; `crash` exits;
 * `flood` answers with more than the 10 MiB that one message may have. The log has the arguments and the `_meta` of a call.
 * With `how`, `work` answers something else: `refuse` (a JSON-RPC error), `bad` (a result that isn't valid), or `wait`:
 * `late answer`, once the file `<--log>.go` is there, also after a cancellation; the log then says `answered`.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const flag = (name) => process.argv.includes(`--${name}`);
const log = (entry) => appendFileSync(option('log'), `${JSON.stringify(entry)}\n`);
const send = (message, then) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`, then);
const [fail, barrier] = [option('fail'), option('barrier')];
const inputSchema = { type: 'object', properties: { n: { type: 'integer' }, ms: { type: 'integer' }, how: { type: 'string' } } };
const TOOLS = ['work', 'crash', 'flood', ...Array.from({ length: Number(option('tools') ?? 0) }, (_, i) => `make_thing_${i}`)].map((name) => ({ name, description: `${name} of ${option('name')}`, inputSchema }));

function initialize(id, { protocolVersion }) {
  if (fail === 'exit') process.exit(4);
  if (fail === 'silent') return;
  const answer = () => {
    if (barrier !== undefined && readdirSync(barrier).length < Number(option('count'))) return void setTimeout(answer, 10);
    send({ id, result: { protocolVersion, capabilities: { tools: {}, prompts: {} }, serverInfo: { name: `own-${option('name')}`, version: '9.9.9' } } });
  };
  setTimeout(answer, Number(option('delay') ?? 0));
}

function list(id, cursor) {
  if (fail === 'silent-list') return;
  if (fail === 'page-2' && cursor === 'p2') return send({ id, error: { code: -32011, message: `refused ${process.env.TOKEN}` } });
  if (fail === 'twice') return send({ id, result: { tools: [...TOOLS, TOOLS[0]] } });
  const paged = fail === 'cursor' || fail === 'page-2';
  const tools = cursor === undefined ? TOOLS : [{ ...TOOLS[0], name: 'later' }];
  send({ id, result: { tools, ...(paged ? { nextCursor: 'p2' } : {}) } }, fail === 'leave' ? () => process.exit(0) : undefined);
}

function call(id, { name, arguments: args, _meta }) {
  const { n, ms = 0, how } = args ?? {};
  log({ event: 'call', name, n, args, meta: _meta });
  if (name === 'crash') process.exit(5);
  if (name === 'flood') return send({ id, result: { content: [{ type: 'text', text: 'x'.repeat(11 * 1024 * 1024) }] } });
  const { progressToken } = _meta ?? {};
  if (progressToken !== undefined) send({ method: 'notifications/progress', params: { progressToken, progress: n } });
  const text = (words) => ({ id, result: { content: [{ type: 'text', text: words }] } });
  if (how === 'refuse') return send({ id, error: { code: -32_000, message: 'no funds' } });
  if (how === 'bad') return send({ id, result: { content: [{ type: 'nonsense' }] } });
  if (how !== 'wait') return void setTimeout(() => send(text(`${option('name')} did ${n}`)), ms);
  const waiting = setInterval(() => {
    if (!existsSync(`${option('log')}.go`)) return;
    clearInterval(waiting);
    send(text('late answer'), () => log({ event: 'answered', n }));
  }, 10);
}

log({ event: 'start', pid: process.pid, env: process.env });
if (flag('stubborn')) {
  process.on('SIGTERM', () => undefined);
  setInterval(() => undefined, 60_000);
}
if (flag('launcher')) {
  const args = process.argv.slice(1).filter((arg) => arg !== '--launcher');
  spawn(process.execPath, args, { stdio: 'inherit' }).once('exit', (code) => process.exit(code ?? 1));
} else {
  if (barrier !== undefined) writeFileSync(join(barrier, String(process.pid)), '');
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    const lines = (input + chunk).split('\n');
    input = lines.pop();
    for (const line of lines) {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') log({ event: 'initialize' }), initialize(id, params);
      else if (method === 'tools/list') log({ event: 'list' }), list(id, params?.cursor);
      else if (method === 'tools/call') call(id, params);
      else if (method === 'notifications/cancelled') log({ event: 'cancelled' });
    }
  });
}
