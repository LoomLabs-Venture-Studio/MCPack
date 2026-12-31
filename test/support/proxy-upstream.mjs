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
 * - `--message-file=<file>`: its text is the upstream's words, in the error of
 *   `error-on-initialize`, `list-error` and `list-error-page-2` and in the
 *   tools of `malformed-list` and `worded-tools`.
 * - `--mode=<mode>`:
 *   - `normal` (default);
 *   - `exit-early`: exits (3) before reading anything;
 *   - `exit-on-initialize`: exits (4) when `initialize` arrives;
 *   - `error-on-initialize`: answers `initialize` with an error;
 *   - `no-tools`: lists no tools;
 *   - `reserved-argument`: one more tool, whose schema declares `plan_handle`;
 *   - `star-name`: one more tool, named `mail.*`;
 *   - `dotted-name`: one more tool, named `files.read`;
 *   - `repeat-cursor`: two pages with different tools, the second naming the
 *     first's cursor again;
 *   - `twice-across-pages`: `echo` again, unchanged, on a second page;
 *   - `redefined-across-pages`: `echo` again on a second page, with another
 *     description;
 *   - `stubborn`: ignores the end of its stdin and SIGTERM.
 *
 *   For `mcpack manifest pins` (20-12a), each only changes `tools/list`, except
 *   `silent`:
 *   - `paged`: lists its tools over three pages (cursors `p2` and `p3`);
 *   - `endless`: every page lists one more tool and a new cursor, forever;
 *   - `thousand-pages`: as `endless`, but page 1,000 is the last;
 *   - `env-tools`: lists one tool per variable of its own environment, named
 *     `env_<NAME>`;
 *   - `duplicate-name`: lists `echo` twice on one page;
 *   - `lone-surrogate`: one more tool, whose schema has a key with a lone
 *     surrogate;
 *   - `malformed-list`: a tool whose name is a number;
 *   - `list-error`: answers `tools/list` with a JSON-RPC error;
 *   - `list-error-page-2`: answers the first page, then a JSON-RPC error;
 *   - `exit-on-list`: exits (6) when `tools/list` arrives;
 *   - `silent-list`: never answers `tools/list`;
 *   - `silent`: answers nothing, not even `initialize` (it ends with its stdin).
 * - `--tool=<JSON string>`: one more tool of that name, which answers `called`.
 * - `--fail-first=<tool>`: the first call of that tool answers with a tool
 *   error (`isError: true`); later calls succeed.
 * - `--hang=<tool>`: calls of that tool never answer (20-FIX-2).
 * - `--late=<tool>`: a call of that tool answers only once a
 *   `notifications/cancelled` names it, as an upstream that ignores
 *   cancellation does; the answer is `late <tool>` (20-FIX-2).
 *   With `--hang` or `--late`, each `notifications/cancelled` is logged as
 *   `{ event: 'cancelled', requestId }`, and each late answer, once written,
 *   as `{ event: 'late-answer', requestId }`.
 * - `--invalid=<tool>`: calls of that tool answer with a result that isn't a
 *   valid tool result (a text item without `text`), whose other member and
 *   its value are `CANARY_RV5_PROXY` (20-RV-5).
 * - `--result-file=<file>`: a JSON object from a tool's name to the whole
 *   result that tool answers with, as given, read at each call (21A-24a: a
 *   result's `_meta`).
 *
 * Tools: `echo` (answers with the arguments and `_meta` it received),
 * `env_report` (its own environment: the sorted names, and the values),
 * `die` (exits, 5, without answering), `issue_refund` and `note`.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const options = {};
for (const arg of process.argv.slice(2)) {
  const match = /^--([a-z-]+)=(.*)$/s.exec(arg);
  if (match !== null) options[match[1]] = match[2];
}
const mode = options.mode ?? 'normal';
const extra = options.tool === undefined ? undefined : JSON.parse(options.tool);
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

/** The text of `--message-file`, or `otherwise`: words of the upstream's own. */
function words(otherwise) {
  return options['message-file'] === undefined ? otherwise : readFileSync(options['message-file'], 'utf8');
}

function listedTools() {
  if (mode === 'no-tools') return [];
  if (mode === 'reserved-argument') return [...TOOLS, { name: 'pay', inputSchema: object({ plan_handle: { type: 'string' } }) }];
  if (mode === 'env-tools') return Object.keys(process.env).sort().map((name) => ({ name: `env_${name}`, inputSchema: object({}) }));
  if (mode === 'star-name') return [...TOOLS, { name: 'mail.*', inputSchema: object({}) }];
  if (mode === 'dotted-name') return [...TOOLS, { name: 'files.read', inputSchema: object({}) }];
  if (mode === 'duplicate-name') return [...TOOLS, { ...TOOLS[0], description: 'Echo again' }];
  if (mode === 'lone-surrogate') return [...TOOLS, { name: 'odd', inputSchema: object({ ['\ud800']: { type: 'string' } }) }];
  if (mode === 'malformed-list') return [{ name: 7, description: words('not a tool'), inputSchema: object({}) }];
  if (mode === 'worded-tools') return [{ name: 'plain', description: words(''), inputSchema: object({ [words('key')]: { type: 'string', description: words('') } }) }];
  return extra === undefined ? TOOLS : [...TOOLS, { name: extra, inputSchema: object({}) }];
}

/** One page of tools/list for the cursor asked for. */
function listPage(id, params) {
  const cursor = params?.cursor;
  if (mode === 'exit-on-list') process.exit(6);
  if (mode === 'silent-list') return;
  if (mode === 'list-error' || (mode === 'list-error-page-2' && cursor !== undefined)) {
    return fail(id, -32603, words('tools/list refused'));
  }
  if (mode === 'list-error-page-2') return reply(id, { tools: TOOLS.slice(0, 2), nextCursor: 'p2' });
  if (mode === 'repeat-cursor') {
    if (cursor === undefined) return reply(id, { tools: TOOLS.slice(0, 2), nextCursor: 'p2' });
    return reply(id, { tools: TOOLS.slice(2), nextCursor: 'p2' });
  }
  if (mode === 'twice-across-pages' || mode === 'redefined-across-pages') {
    if (cursor === undefined) return reply(id, { tools: TOOLS, nextCursor: 'p2' });
    return reply(id, { tools: [mode === 'twice-across-pages' ? TOOLS[0] : { ...TOOLS[0], description: 'Changed' }] });
  }
  if (mode === 'paged') {
    if (cursor === undefined) return reply(id, { tools: TOOLS.slice(0, 2), nextCursor: 'p2' });
    if (cursor === 'p2') return reply(id, { tools: TOOLS.slice(2, 4), nextCursor: 'p3' });
    return reply(id, { tools: [TOOLS[4]] });
  }
  if (mode === 'endless' || mode === 'thousand-pages') {
    const page = cursor === undefined ? 1 : Number(cursor.slice(1));
    const tools = [{ name: `tool_${page}`, inputSchema: object({}) }];
    if (mode === 'thousand-pages' && page === 1000) return reply(id, { tools });
    return reply(id, { tools, nextCursor: `c${page + 1}` });
  }
  return reply(id, { tools: listedTools() });
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });
const failed = new Set();
/** `--late` calls waiting for their cancellation: request ID → tool name. */
const waitingLate = new Map();

function call(id, params) {
  const name = params.name;
  const args = params.arguments ?? {};
  const meta = params._meta ?? null;
  log({ event: 'call', name, arguments: args, argumentsJson: JSON.stringify(args), meta });
  if (options.hang === name) return;
  if (options.late === name) return void waitingLate.set(id, name);
  if (options.invalid === name) return reply(id, { content: [{ type: 'text', CANARY_RV5_PROXY: 'CANARY_RV5_PROXY' }] });
  if (options['result-file'] !== undefined) {
    const results = JSON.parse(readFileSync(options['result-file'], 'utf8'));
    if (Object.hasOwn(results, name)) return reply(id, results[name]);
  }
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
  if (name === extra) return reply(id, text('called'));
  return fail(id, -32602, `Unknown tool: ${name}`);
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  const { id, method, params } = JSON.parse(line);
  if (method === 'notifications/cancelled' && (options.hang !== undefined || options.late !== undefined)) {
    const requestId = params?.requestId;
    log({ event: 'cancelled', requestId });
    const name = waitingLate.get(requestId);
    if (name === undefined) return;
    waitingLate.delete(requestId);
    reply(requestId, text(`late ${name}`));
    return log({ event: 'late-answer', requestId });
  }
  // Notifications (no id) and responses (no method) need no answer.
  if (id === undefined || method === undefined) return;
  if (mode === 'silent') return;
  if (method === 'initialize') {
    if (mode === 'exit-on-initialize') process.exit(4);
    if (mode === 'error-on-initialize') return fail(id, -32603, words('initialize refused'));
    return reply(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'proxy-upstream', version: '1.2.3' },
    });
  }
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return listPage(id, params);
  if (method === 'tools/call') return call(id, params);
  return fail(id, -32601, 'Method not found');
});
lines.on('close', () => {
  log({ event: 'stdin-end' });
  if (mode !== 'stubborn') process.exit(0);
});
