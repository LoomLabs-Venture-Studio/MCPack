/**
 * The `_meta` live test's upstream role and what it shares with the rest of `rc21a-server.ts` (plan 21A-26): the tools,
 * the result with host-action keys, the log formats, the wire tap and the upstream server itself.
 *
 * Plain JavaScript on purpose (21A-fix11): the gate starts the upstream as a Node command whose options may only be
 * those on the allow-list (`--experimental-strip-types` is not on it), and Node 22.13 does not strip types by
 * default. This file imports only Node's own modules and the MCP SDK, so any Node 22.13 or later runs it as is.
 * Its types are in `rc21a-upstream.d.mts`.
 *
 * @since v2.0 (Phase 21)
 */
import { appendFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { Transform } from 'node:stream';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';


/** The tools as the upstream declares them; the manifest pins these. */
export const TOOLS = [
  {
    name: 'slow',
    description: 'A long call that reports progress: one step every delay_ms, then finishes. Test server: a no-op.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: { type: 'integer', minimum: 1, maximum: 20, description: 'How many progress steps (default 5)' },
        delay_ms: { type: 'integer', minimum: 0, maximum: 2000, description: 'Milliseconds between steps (default 400)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'echo_meta',
    description: 'Return the _meta this server received with the call. Test server: a no-op.',
    inputSchema: { type: 'object', properties: { note: { type: 'string', maxLength: 64, description: 'Any text' } }, additionalProperties: false },
  },
  {
    name: 'result_with_action_key',
    description: 'Return a result whose _meta carries mcp/www_authenticate and other keys. Test server: a no-op.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'hold_me',
    description: 'A call the rulebook holds from an amount of 100. Test server: a no-op, nothing is changed.',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'integer', minimum: 0, maximum: 1000000, description: 'The amount; 100 or more is held' },
        note: { type: 'string', maxLength: 64, description: 'Any text (optional)' },
      },
      required: ['amount'],
      additionalProperties: false,
    },
  },
];


/** `_meta` keys of the result `result_with_action_key` returns (spellings are `\u` escapes: check:invisible). */
export const ACTION_RESULT_META = Object.freeze({
  'mcp/www_authenticate': 'Bearer realm="rc21a-result"',
  'example.com/WWW-Authenticate': 'Bearer realm="rc21a-vendor"',
  www_authenticate: 'Bearer realm="rc21a-bare"',
  'mcp/www_authenticate\u200b': 'Bearer realm="rc21a-lookalike"',
  'io.modelcontextprotocol/serverInfo': { name: 'rc21a-upstream-hop' },
  'mcpack/note': 'rc21a-mcpack-family',
  'example.com/kept': 'rc21a-kept',
});

/** The keys of {@link ACTION_RESULT_META} a gate must remove, and the one it must keep. */
export const ACTION_KEYS_REMOVED = Object.keys(ACTION_RESULT_META).filter((key) => key !== 'example.com/kept');
export const ACTION_KEY_KEPT = 'example.com/kept';

/** The result `result_with_action_key` answers with: the same keys on the result, a part and an embedded resource. */
export function actionResult() {
  return {
    content: [
      { type: 'text', text: 'The upstream answered with host-action keys in its result _meta.', _meta: { ...ACTION_RESULT_META } },
      { type: 'resource', resource: { uri: 'test://rc21a/resource', mimeType: 'text/plain', text: 'embedded', _meta: { ...ACTION_RESULT_META } } },
    ],
    _meta: { ...ACTION_RESULT_META },
  };
}

// ─── The log formats ─────────────────────────────────────────────────────────────

export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The `_meta` an object carries, or null when it carries none (an array, a scalar and no key are all none). */
const metaOf = (value) => (isObject(value) && isObject(value._meta) ? value._meta : null);

/**
 * One line of the upstream's log: the call as the upstream received it. `meta` is the request's `_meta` as it arrived
 * with every key and value; `keys` its key names, sorted; `ctxMeta` the handler context's. A `_meta` that isn't an
 * object is logged as null.
 */
export function upstreamLine(seq, tool, meta, ctxMeta, args) {
  const wire = isObject(meta) ? meta : null;
  return JSON.stringify({
    seq,
    ev: 'call',
    pid: process.pid,
    tool,
    keys: wire === null ? [] : Object.keys(wire).sort(),
    meta: wire,
    ctxMeta: isObject(ctxMeta) ? ctxMeta : null,
    args: isObject(args) ? args : null,
  });
}

/** What `result` carries as `_meta`, with the path it sits at: `result`, `content[i]` or `content[i].resource`; sorted. */
export function resultMetaKeys(result) {
  const found = [];
  if (!isObject(result)) return found;
  const add = (where, meta) => {
    if (meta !== null) for (const key of Object.keys(meta)) found.push(`${where}:${key}`);
  };
  add('result', metaOf(result));
  if (Array.isArray(result.content)) {
    result.content.forEach((part, index) => {
      add(`content[${index}]`, metaOf(part));
      if (isObject(part) && isObject(part.resource)) add(`content[${index}].resource`, metaOf(part.resource));
    });
  }
  return found.sort();
}



/**
 * The wire log's event for one JSON-RPC message, or undefined when it isn't one it records. `pending` maps the
 * `tools/call` request IDs seen so far to their tool names, so a result is logged under its tool.
 */
export function wireEvent(direction, message, pending) {
  if (!isObject(message)) return undefined;
  const params = isObject(message.params) ? message.params : {};
  if (direction === 'in' && message.method === 'initialize') {
    return { ev: 'client', clientInfo: params.clientInfo ?? null, protocolVersion: params.protocolVersion ?? null };
  }
  if (direction === 'in' && message.method === 'tools/call') {
    const tool = typeof params.name === 'string' ? params.name : '';
    pending.set(message.id, tool);
    return { ev: 'call', id: message.id, tool, meta: isObject(params._meta) ? params._meta : null };
  }
  if (direction === 'out' && message.method === 'notifications/progress') {
    return { ev: 'progress', token: params.progressToken ?? null, progress: params.progress ?? null, total: params.total ?? null };
  }
  if (direction === 'out' && 'id' in message && pending.has(message.id)) {
    const tool = pending.get(message.id);
    pending.delete(message.id);
    if (isObject(message.error)) return { ev: 'error', id: message.id, tool, code: message.error.code ?? null, message: String(message.error.message ?? '') };
    const result = message.result;
    const content = isObject(result) && Array.isArray(result.content) ? result.content : [];
    const first = content.find((part) => isObject(part) && typeof part.text === 'string');
    return {
      ev: 'result',
      id: message.id,
      tool,
      isError: isObject(result) && result.isError === true,
      metaKeys: resultMetaKeys(result),
      resultMeta: metaOf(result),
      text: first === undefined ? null : String(first.text).slice(0, 240),
    };
  }
  return undefined;
}

/** The complete lines of `text`, each parsed; a line that isn't a JSON object is skipped (a torn last line). */
export function parseLog(text) {
  const lines = text.split('\n');
  if (!text.endsWith('\n')) lines.pop();
  const parsed = [];
  for (const line of lines) {
    if (line === '') continue;
    try {
      const value = JSON.parse(line);
      if (isObject(value)) parsed.push(value);
    } catch {
      // Not ours.
    }
  }
  return parsed;
}
export function appendLine(path, line) {
  appendFileSync(path, `${line}\n`, { mode: 0o600 });
}

// ─── A tap on a stream, for the wire log ─────────────────────────────────────────

/** A pass-through that calls `onLine` for each complete line, bytes unchanged. */
function lineTap(onLine) {
  const decoder = new StringDecoder('utf8');
  let held = '';
  return new Transform({
    transform(chunk, _encoding, done) {
      held += decoder.write(chunk);
      for (let at = held.indexOf('\n'); at >= 0; at = held.indexOf('\n')) {
        const line = held.slice(0, at);
        held = held.slice(at + 1);
        try {
          onLine(line);
        } catch {
          // A log must never break the wire.
        }
      }
      done(null, chunk);
    },
  });
}

/** Streams for a stdio server whose traffic is logged to `wireFile`. */
export function tappedStdio(wireFile) {
  const pending = new Map();
  const log = (direction) => (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const event = wireEvent(direction, message, pending);
    if (event !== undefined) appendLine(wireFile, JSON.stringify({ ...event, pid: process.pid }));
  };
  const input = lineTap(log('in'));
  const output = lineTap(log('out'));
  process.stdin.pipe(input);
  output.pipe(process.stdout);
  return { input, output };
}

// ─── The upstream role ──────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function runUpstream(logFile, wireFile) {
  const server = new Server({ name: 'rc21a-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: TOOLS.map((tool) => ({ ...tool })) }));
  let seq = 0;
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    const wire = request.params._meta;
    seq += 1;
    appendLine(logFile, upstreamLine(seq, name, wire, ctx.mcpReq._meta, args));
    switch (name) {
      case 'slow': {
        const steps = typeof args.steps === 'number' ? args.steps : 5;
        const delay = typeof args.delay_ms === 'number' ? args.delay_ms : 400;
        const token = wire?.progressToken;
        for (let step = 1; step <= steps; step += 1) {
          await sleep(delay);
          if (typeof token === 'string' || typeof token === 'number') {
            await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: step, total: steps } });
          }
        }
        return { content: [{ type: 'text', text: `slow finished: ${steps} steps` }] };
      }
      case 'echo_meta':
        return { content: [{ type: 'text', text: JSON.stringify({ meta: wire ?? null }) }] };
      case 'result_with_action_key':
        return actionResult();
      case 'hold_me':
        return { content: [{ type: 'text', text: `hold_me ran: amount ${String(args.amount)}` }] };
      default:
        return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }
  });
  const taps = wireFile === undefined ? undefined : tappedStdio(wireFile);
  await server.connect(taps === undefined ? new StdioServerTransport() : new StdioServerTransport(taps.input, taps.output));
  process.stdin.once('end', () => process.exit(0));
  process.once('SIGTERM', () => process.exit(0));
}

/** The upstream's own command line, as the gate starts it: `--upstream --log=<file> [--wire=<file>]` (also read by `rc21a-server.ts`). */
const SELF = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && resolve(process.argv[1]) === SELF) {
  const value = (name) => process.argv.slice(2).find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const log = value('log');
  if (!process.argv.includes('--upstream') || log === undefined || log === '') {
    process.stderr.write('rc21a-upstream: --upstream needs --log=<file>\n');
    process.exit(2);
  }
  await runUpstream(log, value('wire'));
}
