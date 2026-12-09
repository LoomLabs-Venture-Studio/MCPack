/**
 * A small stdio MCP server for the proxy tests (18-18; test/proxy.test.ts).
 * Plain JavaScript run with `process.execPath`, without the SDK, so it starts
 * in tens of milliseconds and does exactly what a test asks. It speaks the
 * 2025 handshake (`initialize`), which is what the proxy's client sends.
 *
 * Arguments, each `--name=value`:
 * - `--log=<file>`: append one JSON line per event: `{ event: 'start', pid }`
 *   at startup, `{ event: 'call', name, arguments, argumentsJson, meta }` for
 *   each tools/call (`argumentsJson` keeps the key order received; `meta` is
 *   the request's `_meta`, or null), `{ event: 'sigterm' }` and
 *   `{ event: 'stdin-end' }`.
 * - `--mode=<mode>`:
 *   - `normal` (default);
 *   - `exit-early`: exits (3) before reading anything;
 *   - `exit-on-initialize`: exits (4) when `initialize` arrives;
 *   - `error-on-initialize`: answers `initialize` with an error;
 *   - `no-tools`: lists no tools;
 *   - `reserved-argument`: one more tool, whose schema declares `plan_handle`;
 *   - `reserved-name`: one more tool, named `call_tool`;
 *   - `stubborn`: ignores the end of its stdin and SIGTERM.
 * - `--fail-first=<tool>`: the first call of that tool answers with a tool
 *   error (`isError: true`); later calls succeed.
 *
 * Tools: `echo` (answers with the arguments and `_meta` it received),
 * `env_report` (its own environment: the sorted names, and the values),
 * `die` (exits, 5, without answering), `issue_refund` and `note`.
 */
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const options = {};
for (const arg of process.argv.slice(2)) {
  const match = /^--([a-z-]+)=(.*)$/s.exec(arg);
  if (match !== null) options[match[1]] = match[2];
}
const mode = options.mode ?? 'normal';
const log = (entry) => {
  if (options.log !== undefined) appendFileSync(options.log, `${JSON.stringify(entry)}\n`);
};

log({ event: 'start', pid: process.pid });
if (mode === 'exit-early') process.exit(3);
if (mode === 'stubborn') {
  process.on('SIGTERM', () => log({ event: 'sigterm' }));
  setInterval(() => undefined, 60_000);
}

const object = (properties, required = []) => ({ type: 'object', properties, required });
const TOOLS = [
  { name: 'echo', description: 'Echo the request it received', inputSchema: object({ text: { type: 'string' } }) },
  { name: 'env_report', description: 'Report its own environment', inputSchema: object({}) },
  { name: 'die', description: 'Exit without answering', inputSchema: object({}) },
  {
    name: 'issue_refund',
    description: 'Refund an invoice',
    inputSchema: object({ invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } }, ['invoice_id', 'amount']),
  },
  { name: 'note', description: 'Write a note', inputSchema: object({ text: { type: 'string' } }) },
];

function listedTools() {
  if (mode === 'no-tools') return [];
  if (mode === 'reserved-argument') return [...TOOLS, { name: 'pay', inputSchema: object({ plan_handle: { type: 'string' } }) }];
  if (mode === 'reserved-name') return [...TOOLS, { name: 'call_tool', inputSchema: object({}) }];
  return TOOLS;
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });
const failed = new Set();

function call(id, params) {
  const name = params.name;
  const args = params.arguments ?? {};
  const meta = params._meta ?? null;
  log({ event: 'call', name, arguments: args, argumentsJson: JSON.stringify(args), meta });
  if (name === 'echo') return reply(id, text({ arguments: args, meta }));
  if (name === 'env_report') return reply(id, text({ keys: Object.keys(process.env).sort(), env: process.env }));
  if (name === 'die') process.exit(5);
  if (name === 'issue_refund') {
    if (options['fail-first'] === name && !failed.has(name)) {
      failed.add(name);
      return reply(id, { ...text('refund failed'), isError: true });
    }
    return reply(id, text(`refunded ${args.invoice_id} ${args.amount}`));
  }
  if (name === 'note') return reply(id, text('noted'));
  return fail(id, -32602, `Unknown tool: ${name}`);
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  const { id, method, params } = JSON.parse(line);
  // Notifications (no id) and responses (no method) need no answer.
  if (id === undefined || method === undefined) return;
  if (method === 'initialize') {
    if (mode === 'exit-on-initialize') process.exit(4);
    if (mode === 'error-on-initialize') return fail(id, -32603, 'initialize refused');
    return reply(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'proxy-upstream', version: '1.2.3' },
    });
  }
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: listedTools() });
  if (method === 'tools/call') return call(id, params);
  return fail(id, -32601, 'Method not found');
});
lines.on('close', () => {
  log({ event: 'stdin-end' });
  if (mode !== 'stubborn') process.exit(0);
});
