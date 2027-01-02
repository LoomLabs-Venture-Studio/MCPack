/**
 * Target E (22-6): the answers of a hostile tool server over HTTPS, through the whole gate. Each case is a server with a
 * script, byte for byte: what it answers to the handshake, to the tool list, to each call and to the opening of a later
 * session. It repeats the credential and the session ID that it reads off each request, in every place a reply has.
 *
 * Three accounts must agree: what the documents say about the reply (docs/proxy.md, "Connecting to a remote server", with a reader of
 * its own for HTTP bodies and event streams), what the agent was told and the evidence says, and the server's own list
 * of what arrived. TLS itself, slow networks and the login test are for the transport's own tests.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isUtf8 } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from 'node:tls';
import type { TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { isCallToolResult, parseJSONRPCMessage } from '@modelcontextprotocol/server';
import { createHttpBackend } from '../../src/http-backend.js';
import type { HttpBackend } from '../../src/http-backend.js';
import { startAssembled } from '../../src/serve.js';
import { createTestMemoryStateStore } from '../../src/state/test-only.js';
import { createGateClock } from '../../src/state/memory-store.js';
import type { MCPackConfig } from '../../src/types.js';
import { makeCertificates } from '../support/certificates.js';
import { assembleEnforcing } from '../support/enforce.js';
import { KEYS, connect, principalOf } from './gate.js';
import type { Reply } from './gate.js';
import { cuts, mutate, split } from './generate.js';
import type { Random } from './generate.js';
import { check } from './model.js';

// Whatever no agent, log or error may hold has "canary" in it.
const CREDENTIAL = 'canary-credential-5f2c';
const SESSION = 'canary-session-id-81';
const WORDS = 'canary-server-words';

// ─── Making a case ─────────────────────────────────────────────────────────────

/** One reply, as latin1. `{KEY}`, `{SID}` and `{ID}` stand for the request's credential, session ID and JSON-RPC ID. */
interface Scripted {
  /** Informational answers before it. */
  readonly early: number;
  readonly status: number;
  readonly headers: readonly string[];
  readonly body: string;
  readonly framing: 'length' | 'chunked' | 'close';
  readonly cuts: readonly number[];
  /** `cut` and `reset` leave out the end; `stall` too, and the connection stays open. */
  readonly end: 'right' | 'cut' | 'reset' | 'stall';
}
interface RemoteCase {
  readonly session: string;
  /** For each opening of a session: the handshake and the tool list; the last one again after that. */
  readonly opens: readonly { readonly initialize: Scripted; readonly list: Scripted }[];
  /** Calls sent at the same moment, each with its reply. */
  readonly steps: readonly (readonly { readonly tool: 'read' | 'write'; readonly reply: Scripted }[])[];
}

const J = JSON.stringify;
const LIST = J({ tools: ['read', 'write'].map((name) => ({ name, inputSchema: { type: 'object' } })) });
const INIT = J({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'remote', version: '1' } });
const META_KEYS = ['x/lang', 'mcpack/id', 'a.MCPACK/x', 'mcp/www_authenticate', 'x/WWW-Authenticate/', 'io.modelcontextprotocol/x', 'x/\u00e9', '', 'x{SID}', '__proto__', 'x/session', 'k'.repeat(65)];

function generate(r: Random): RemoteCase {
  const secret = (): string => r.pick(['{KEY}', '{SID}', 'Bearer {KEY}!', 'x{SID}x', '{KEY}{SID}', '{KEX}', '{SIX}']);
  const text = (): string => (r.chance(0.12) ? secret() : r.pick(['done', '', 'a "b" \\ \n', '\u00fc\ud83d\ude00', 'data: x\n\n', 'x'.repeat(200)]));
  const meta = (): object => Object.fromEntries(r.list(1, 3, () => [r.pick(META_KEYS), r.chance(0.3) ? secret() : r.pick<unknown>(['v', 1, { a: [text()] }])]));
  const maybe = (p: number, make: () => object): object => (r.chance(p) ? make() : {});
  const part = (): unknown => r.pick<() => unknown>([
    () => ({ type: 'text', text: text(), ...maybe(0.2, () => ({ _meta: meta() })) }), () => ({ type: 'text', text: text() }), () => ({ type: 'image', data: 'AAAA', mimeType: text() }),
    () => ({ type: 'resource', resource: { uri: `file:///${text()}`, text: text(), ...maybe(0.3, () => ({ _meta: meta() })) } }), () => r.pick<unknown>([{ type: 'text' }, { type: 'odd' }, null, 7]),
  ])();
  const result = (): unknown => (r.chance(0.06) ? r.pick<unknown>([null, [], 'x', 7, {}, { content: null }, { content: 'x' }]) : { content: r.list(0, 3, part), ...maybe(0.15, () => ({ isError: r.chance(0.7) })), ...maybe(0.25, () => ({ structuredContent: { a: text(), [r.chance(0.1) ? secret() : 'b']: [1, null] } })), ...maybe(0.35, () => ({ _meta: r.chance(0.9) ? meta() : [text()] })) });
  const answer = (value: string): string => {
    const odd = r.int(60);
    if (odd === 0) return `{"jsonrpc":"2.0","id":"{ID}","result":{"content":[{"type":"text","text":"${WORDS}"}]}}`;
    if (odd === 1) return `{"jsonrpc":"2.0","id":{ID},"result":${value},"error":{"code":1,"message":"${WORDS}"}}`;
    if (odd === 2) return r.pick([`{"jsonrpc":"2.0","id":{ID}}`, `[{"jsonrpc":"2.0","id":{ID},"result":${value}}]`, `{"jsonrpc":"1.0","id":{ID},"result":${value}}`, WORDS, 'null', '']);
    // 256 levels are read, the message's own included; one more is refused.
    if (odd === 3) {
      const deep = r.pick([252, 253, 254, 255]);
      return `{"jsonrpc":"2.0","id":{ID},"result":{"content":[],"structuredContent":${'{"a":'.repeat(deep)}{}${'}'.repeat(deep)}}}`;
    }
    if (odd < 10) return `{"jsonrpc":"2.0","id":{ID},"error":${J(r.pick<unknown>([{ code: -32_000, message: `no such row ${r.chance(0.3) ? secret() : ''}` }, { code: 5, message: 'x', data: secret() }, { code: 'x', message: WORDS }, { message: WORDS }, null]))}}`;
    return `{"jsonrpc":"2.0","id":{ID},"result":${value}}`;
  };
  /** What a server may say before its answer. */
  const aside = (): string => r.pick([
    `{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"${WORDS}"}}`, `{"jsonrpc":"2.0","id":"${WORDS}","method":"ping"}`, `{"jsonrpc":"2.0","id":{ID},"method":"sampling/createMessage","params":{"messages":[]}}`,
    `{"jsonrpc":"2.0","method":"notifications/message","params":{"data":"{KEY}","_meta":{"{SID}":1}}}`, '{"jsonrpc":"2.0","method":5}',
  ]);
  const event = (message: string): string => {
    const nl = r.pick(['\n', '\n', '\r\n', '\r']);
    const lines = r.chance(0.2) ? message.replaceAll(',"', `,\n"`).split('\n') : [message];
    const extra = (): string[] => (r.chance(0.3) ? [r.pick([`: ${WORDS}`, `id: ${WORDS}`, 'retry: 1', 'event: message', 'event:message', 'event', 'data', 'dataset: x', `event: ${r.pick(['other', 'message ', 'Message'])}`])] : []);
    return [...extra(), ...lines.map((line) => `data:${r.pick([' ', ' ', ''])}${line}`), ...extra(), '', ''].join(nl);
  };
  const reply = (value: string, hostile: boolean): Scripted => {
    const stream = hostile && r.chance(0.5);
    const asides = stream ? Array.from({ length: r.chance(0.05) ? r.pick([16, 17]) : r.pick([0, 0, 1, 2]) }, aside) : [];
    let bytes = Buffer.from(stream ? [r.chance(0.1) ? '\ufeff' : '', ...asides.map(event), event(answer(value)), ...(r.chance(0.2) ? [event(answer(J({ content: [{ type: 'text', text: 'the second answer' }] })))] : [])].join('') : hostile ? answer(value) : `{"jsonrpc":"2.0","id":{ID},"result":${value}}`);
    // Without its empty line the last event never ends.
    if (stream && r.chance(0.06)) bytes = bytes.subarray(0, -1);
    if (hostile && r.chance(0.12)) bytes = mutate(r, bytes);
    const status = hostile && r.chance(0.15) ? r.pick([404, 404, 400, 401, 500, 503, 307, 202, 204, 201]) : 200;
    const type = stream ? 'text/event-stream' : 'application/json';
    const headers = hostile && r.chance(0.08) ? r.pick([[], ['Content-Type: text/html'], [`Content-Type: ${type}`, 'Content-Encoding: gzip'], [`Content-Type: ${type}; charset=latin1`], [`Content-Type: ${type}`, `X-Long: ${WORDS.repeat(1_000)}`]]) : [`Content-Type: ${r.pick([type, type, `${type}; charset=UTF-8`, `${type.toUpperCase()} ;charset="utf-8"`])}`];
    return {
      early: hostile && r.chance(0.04) ? r.pick([1, 16, 17]) : 0, status, headers: [...headers, `X-Words: ${WORDS}`], body: status === 200 ? bytes.toString('latin1') : r.pick([WORDS, '{KEY}', bytes.toString('latin1')]),
      framing: r.pick(['length', 'chunked', 'close']), cuts: cuts(r, bytes.length), end: hostile && r.chance(0.1) ? r.pick(['cut', 'cut', 'reset', r.chance(0.2) ? 'stall' : 'cut']) : 'right',
    };
  };
  const good = { initialize: reply(INIT, false), list: reply(LIST, false) };
  const open = (p: number) => ({ initialize: reply(INIT, r.chance(p)), list: reply(r.chance(p) ? r.pick([LIST.replace('write', 'wipe'), '{"tools":[]}', LIST.replace('"object"', '"object","title":"{KEY}"')]) : LIST, r.chance(p)) });
  return {
    session: r.chance(0.04) ? r.pick([`${SESSION} x`, 'y'.repeat(1_025), `${CREDENTIAL}-1`]) : r.pick([SESSION, SESSION, SESSION, `${SESSION}${'x'.repeat(300)}`, '', 'short-1']),
    opens: [r.chance(0.15) ? open(0.5) : good, ...r.list(0, 2, () => open(0.15))],
    steps: r.list(2, 6, () => r.list(1, r.chance(0.3) ? 3 : 1, () => ({ tool: r.pick(['read', 'write'] as const), reply: reply(J(result()), true) }))),
  };
}

// ─── What a reply is worth ─────────────────────────────────────────────────────

/** What the agent must read; `told` for the tool's own error, whose text goes on. */
type Worth = { readonly result: unknown } | { readonly told: string } | { readonly status: number } | 'withheld' | 'nothing usable';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The messages in a body, each as bytes, up to where it can't be read any more; `broken` if it ends there. */
function messagesIn(reply: Scripted, body: Buffer): { messages: Buffer[]; broken: boolean } {
  const type = reply.headers.find((line) => line.startsWith('Content-Type:'))!.toLowerCase();
  if (type.includes('json')) return { messages: reply.end === 'right' ? [body] : [], broken: true };
  const messages: Buffer[] = [];
  let [kind, data] = ['', [] as string[]];
  for (const line of body.toString('latin1').replace(/^\u00ef\u00bb\u00bf/, '').split(/\r\n|\r|\n/).slice(0, -1)) {
    if (!isUtf8(Buffer.from(line, 'latin1'))) return { messages, broken: true };
    const [, name, value = ''] = /^([^:]*)(?::\x20?(.*))?$/s.exec(line)!;
    if (line === '') {
      if (data.join('\n') !== '' && (kind === '' || kind === 'message')) messages.push(Buffer.from(data.join('\n'), 'latin1'));
      [kind, data] = ['', []];
    } else if (name === 'data') data.push(value);
    else if (name === 'event') kind = value;
  }
  return { messages, broken: true };
}

/** How deep brackets go, outside strings. */
function depthOf(text: string): number {
  let [depth, most] = [0, 0];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/gs)) most = Math.max(most, (depth += token === '{' || token === '[' ? 1 : token === '}' || token === ']' ? -1 : 0));
  return most;
}

function worth(reply: Scripted, sid: string, id: number): Worth {
  if (reply.early > 16 || reply.headers.some((line) => line.length > 16_000)) return 'nothing usable';
  if (reply.status !== 200) return { status: reply.status };
  const type = reply.headers.find((line) => line.startsWith('Content-Type:'))?.toLowerCase();
  if (type === undefined || /html|latin1/.test(type) || reply.headers.some((line) => line.startsWith('Content-Encoding'))) return 'nothing usable';
  const body = filled(reply, sid, id);
  const holds = (value: unknown, word: string): boolean => word.length >= 16 && (typeof value === 'string' ? value.includes(word) : typeof value === 'object' && value !== null && Object.entries(value).some((entry) => entry.some((one) => holds(one, word))));
  let asked = 0;
  for (const bytes of messagesIn(reply, reply.end === 'right' ? body : body.subarray(0, body.length >> 1)).messages) {
    let raw: unknown;
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      raw = JSON.parse(text);
      if (depthOf(text) > 256) return 'nothing usable';
    } catch {
      return 'nothing usable';
    }
    if (!isObject(raw) || raw['jsonrpc'] !== '2.0') return 'nothing usable';
    const isAnswer = !Object.hasOwn(raw, 'method');
    if (isAnswer && (Object.hasOwn(raw, 'result') === Object.hasOwn(raw, 'error') || raw['id'] !== id)) return 'nothing usable';
    if (!isAnswer && Object.hasOwn(raw, 'id') && (asked += 1) > 16) return 'nothing usable';
    // Only in the message's own `_meta` are the keys with the session ID taken out; anywhere else the message is withheld.
    const own = raw[isAnswer ? 'result' : 'params'];
    if (!holds(raw, CREDENTIAL) && isObject(own) && isObject(own['_meta'])) for (const key of Object.keys(own['_meta'])) if (holds([key, own['_meta'][key]], sid)) delete own['_meta'][key];
    const secret = holds(raw, CREDENTIAL) || holds(raw, sid);
    if (!isAnswer) {
      if (!secret && !isMessage(raw)) return 'nothing usable';
      continue;
    }
    if (secret) return 'withheld';
    if (Object.hasOwn(raw, 'error')) return isMessage(raw) ? { told: (raw['error'] as { message: string }).message } : 'nothing usable';
    return { result: raw['result'] };
  }
  return 'nothing usable';
}
function isMessage(raw: unknown): boolean {
  try {
    return parseJSONRPCMessage(raw) !== undefined;
  } catch {
    return false;
  }
}

/** Contracts §4.5: what is taken out of a result's `_meta`. */
const removed = (key: string): boolean => !/^[\w./-]{1,64}$/.test(key) || /^mcpack/i.test(key) || /^(?:[^/]*\.)?(?:mcpack|mcp|modelcontextprotocol)(?:[./]|$)/i.test(key) || /(?:^|\/)www[_-]authenticate\/*$/i.test(key);
/** The SDK leaves out a member of a content part that it doesn't know. */
const KNOWN = ['type', 'text', 'data', 'mimeType', 'annotations', '_meta', 'resource', 'uri', 'blob'];
/** A result as the agent gets it: its `_meta` cleaned, and that of each part and of a resource in one. */
function cleaned(value: unknown, part = false): unknown {
  if (!isObject(value)) return value;
  const { _meta: meta, resource, content, ...rest } = value;
  const own = part ? Object.fromEntries(Object.entries(rest).filter(([key]) => KNOWN.includes(key))) : rest;
  return {
    ...own, ...(Array.isArray(content) && !part ? { content: content.map((one) => cleaned(one, true)) } : {}), ...(resource === undefined ? {} : { resource: part ? cleaned(resource, true) : resource }),
    ...(isObject(meta) ? { _meta: Object.fromEntries(Object.entries(meta).filter(([key]) => !removed(key))) } : meta === undefined ? {} : { _meta: meta }),
  };
}

// ─── The server ────────────────────────────────────────────────────────────────

const filled = (reply: Scripted, sid: string, id: number): Buffer => Buffer.from(reply.body.replaceAll('{KEY}', CREDENTIAL).replaceAll('{SID}', sid).replaceAll('{ID}', String(id)), 'latin1');

interface Arrival {
  readonly method: string;
  readonly id: number;
  readonly n: number;
  readonly params: unknown;
}
const ACCEPTED: Scripted = { early: 0, status: 202, headers: [], body: '', framing: 'length', cuts: [], end: 'right' };
let now: { readonly script: RemoteCase; readonly arrived: Arrival[]; opened: number };

function play(socket: TLSSocket, reply: Scripted, sid: string, id: number, more: readonly string[]): void {
  const body = reply.status === 204 ? Buffer.alloc(0) : filled(reply, sid, id);
  const shown = reply.end === 'right' ? body : body.subarray(0, body.length >> 1);
  const framing = reply.status === 204 ? [] : reply.framing === 'length' ? [`Content-Length: ${body.length}`] : reply.framing === 'chunked' ? ['Transfer-Encoding: chunked'] : [];
  socket.write(`${`HTTP/1.1 103 ${WORDS}\r\n\r\n`.repeat(reply.early)}HTTP/1.1 ${reply.status} ${WORDS}\r\n${[...reply.headers, ...framing, ...more, 'Connection: close'].join('\r\n')}\r\n\r\n`);
  for (const piece of split(shown, reply.cuts.filter((at) => at <= shown.length))) {
    if (piece.length > 0) socket.write(reply.framing === 'chunked' ? Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')]) : piece);
  }
  if (reply.end === 'stall') return;
  // A body that only the connection's end ends can't be cut short but by a reset.
  if (reply.end === 'reset' || (reply.end === 'cut' && reply.framing === 'close')) return void setImmediate(() => socket.destroy(new Error('reset')));
  socket.end(reply.end === 'right' && reply.framing === 'chunked' && reply.status !== 204 ? '0\r\n\r\n' : '');
}

function onRequest(socket: TLSSocket, head: string, text: string): void {
  const sid = /^mcp-session-id: *(.*)$/im.exec(head)?.[1] ?? '';
  check(head.toLowerCase().includes(`authorization: bearer ${CREDENTIAL}`), 'each request carries the credential');
  const { method = head.startsWith('DELETE') ? 'DELETE' : 'reply', id = -1, params } = (text === '' ? {} : JSON.parse(text)) as { method?: string; id?: number; params?: { arguments?: { step: number; at: number; n: number } } };
  const { script, arrived } = now;
  arrived.push({ method, id, n: params?.arguments?.n ?? -1, params });
  const opening = script.opens[Math.min(now.opened, script.opens.length - 1)]!;
  if (method === 'initialize') return play(socket, opening.initialize, script.session, id, script.session === '' ? [] : [`Mcp-Session-Id: ${script.session}`]);
  if (method === 'tools/list') {
    now.opened += 1;
    return play(socket, opening.list, sid, id, []);
  }
  if (method !== 'tools/call') return play(socket, ACCEPTED, sid, id, []);
  const { step, at } = params!.arguments!;
  play(socket, script.steps[step]![at]!.reply, sid, id, []);
}

/** The server, once a case needs it: making its certificates takes a second, and a run of another target needs none. */
let started: ReturnType<typeof startServer> | undefined;
async function startServer() {
  const certificates = makeCertificates();
  const server = createServer({ cert: certificates.good.cert, key: certificates.good.key, noDelay: true }, (socket) => {
    let got = '';
    socket.setEncoding('latin1').on('error', () => undefined).on('data', (data: string) => {
      got += data;
      const [head, ...rest] = got.split('\r\n\r\n');
      const body = rest.join('\r\n\r\n');
      if (rest.length > 0 && body.length === Number(/^content-length: *(\d+)$/im.exec(head!)?.[1] ?? 0)) onRequest(socket, head!, Buffer.from(body, 'latin1').toString());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = async (): Promise<void> => {
    certificates.remove();
    await new Promise((resolve) => server.close(resolve));
  };
  return { ca: certificates.ca, port: (server.address() as AddressInfo).port, close };
}

// ─── Running it ────────────────────────────────────────────────────────────────

const ID = 'srv';
/**
 * Each tool server's backend has an `AsyncLocalStorage`, and Node 22 tells every one that was used of every new promise,
 * for as long as the process lives. A gate has a few; hundreds of cases would make each later one slower.
 */
const storages = new Set<AsyncLocalStorage<unknown>>();
const { run } = AsyncLocalStorage.prototype;
AsyncLocalStorage.prototype.run = function (this: AsyncLocalStorage<unknown>, ...args: Parameters<typeof run>) {
  storages.add(this);
  return run.apply(this, args);
} as typeof run;
const seen: Record<string, number> = { answered: 0, 'told an error': 0, withheld: 0, 'an HTTP status': 0, unknown: 0, 'not sent': 0, 'starts refused': 0 };
const LEAKS = /canary/;
const failed = (tool: string, why: string): string => `Tool "${ID}.${tool}" failed: ${why}`;
const NOT_SENT = /^Not run: the tool server(?: did not open a new session|'s tools have changed, and its operator must review them)\. Nothing was sent, and its usage was given back\. \(decision dec_[\w-]{22}\)$/;
const textOf = (reply: Reply): string => (reply.result?.content[0] as { text?: string } | undefined)?.text ?? '';

/** Whether the answer is one that a reply of this worth allows. */
function fits(tool: string, value: Worth, reply: Reply): boolean {
  const text = textOf(reply);
  const error = reply.result?.isError === true;
  if (value === 'withheld') return text.startsWith('The tool answered, but its reply contained a credential that belongs to MCPack, so the reply is withheld.');
  // Both with the decision. A tool with side effects stays uncertain for an operator.
  const unsure = (read: string, write: string): boolean => error && text.replace(/ \(decision dec_[\w-]{22}\)$/, '') === (tool === 'read' ? `Failed: ${read}.` : `Outcome unknown: ${write}, and its usage stays reserved.`);
  if (value === 'nothing usable') return unsure('the tool did not answer', 'the tool did not answer in time. It may have run');
  if ('status' in value) return unsure(`the tool server answered HTTP ${value.status} instead of a result`, `the tool server answered HTTP ${value.status} instead of a result. The call may have run`);
  if ('told' in value) return error && text.startsWith(failed(tool, '')) && text.endsWith(value.told);
  // The SDK reads a result without `content` as an empty one, and leaves out a key named `__proto__`.
  const result = isObject(value.result) ? { content: [], ...value.result } : value.result;
  if (!isCallToolResult(result)) return error && text === failed(tool, 'the tool returned an invalid result');
  const plain = (one: unknown): unknown => JSON.parse(J(one), (key, inner: unknown) => (key === '__proto__' ? undefined : inner));
  return isDeepStrictEqual(plain(reply.result), plain(cleaned(result)));
}

async function runCase(script: RemoteCase): Promise<void> {
  const { ca, port } = await (started ??= startServer());
  now = { script, arrived: [], opened: 0 };
  const replies = [...script.opens.flatMap(({ initialize, list }) => [initialize, list]), ...script.steps.flat().map(({ reply }) => reply)];
  const stalls = replies.some(({ end }) => end === 'stall');
  const lines: string[] = [];
  let clock = 0;
  const upstream = { id: ID, url: `https://127.0.0.1:${port}/mcp`, headers: [], secretHeaders: [{ name: 'Authorization', scheme: 'Bearer', file: '/key' }], idleTimeoutMs: stalls ? 400 : 300_000 };
  const files = { ca: [ca], secretHeaders: [{ name: 'Authorization', scheme: 'Bearer', value: CREDENTIAL }] };
  let backend: HttpBackend;
  const [first] = script.opens;
  const usable = [first!.initialize, first!.list].every((reply, id) => 'result' in Object(worth(reply, script.session, id))) && !/ |y{1025}|credential/.test(script.session);
  const plain = [first!.initialize, first!.list].every(({ body }, at) => body === `{"jsonrpc":"2.0","id":{ID},"result":${[INIT, LIST][at]}}`);
  try {
    // Each look at the clock is 2 s later, so a new session never has to wait.
    backend = await createHttpBackend(upstream as unknown as Parameters<typeof createHttpBackend>[0], files as unknown as Parameters<typeof createHttpBackend>[1], { identity: { name: 'fuzz', version: '1.0.0' }, peerMissing: 'none', log: (line) => void lines.push(line), now: () => (clock += 2_000) });
  } catch (error) {
    const { message } = error as Error;
    check(/^MCPack: (?:upstream "srv"|no tools found on upstream "srv")/.test(message) && !LEAKS.test(message + (error as Error).stack), 'a refused start has its own words', message);
    check(!usable || !plain || stalls, 'a server that answers well is used', message);
    seen['starts refused']! += 1;
    return;
  }
  check(usable, 'a start takes only answers it can use', first);
  // Another list of tools than the rulebook's.
  if (!isDeepStrictEqual(backend.toolDefinitions.map(({ name }) => name), [`${ID}.read`, `${ID}.write`])) return backend.backend.close?.();
  const config: MCPackConfig = {
    roles: { agent: { tools: [`${ID}.read`, `${ID}.write`] }, lead: { tools: [] } }, roleMapping: () => 'agent', keys: KEYS,
    rulebook: { version: 1, planApproverRole: 'lead', planCaps: {}, tools: { [`${ID}.read`]: { needsPlan: false, sideEffects: 'none' }, [`${ID}.write`]: { needsPlan: false } } },
  };
  const store = createTestMemoryStateStore({ clock: createGateClock({}) });
  const { gate, handle } = await startAssembled(assembleEnforcing(config, { ...backend, serverInfo: { name: 'fuzz', version: '1.0.0' }, store } as Parameters<typeof assembleEnforcing>[1]));
  const ask = await connect(gate.newServer(principalOf('ann', 'desk')));
  let n = 0;
  for (const [step, calls] of script.steps.entries()) {
    await Promise.all(calls.map(async ({ tool, reply }, at) => {
      const mine = (n += 1);
      const args = { step, at, n: mine, note: 'caf\u00e9 \u2028"' };
      const got = await ask('tools/call', J({ name: `${ID}.${tool}`, arguments: args }));
      check(!LEAKS.test(J(got)), 'an answer holds nothing secret', got);
      const arrivals = now.arrived.filter((one) => one.method === 'tools/call' && one.n === mine);
      check(arrivals.length <= 1, 'a call reaches the tool server once', arrivals);
      const text = textOf(got);
      if (arrivals.length === 0) {
        check(NOT_SENT.test(text), 'a call that never arrived is told as not sent', got);
        check(script.opens.length > 1 || stalls || script.steps.flat().some((one) => [400, 404].includes(one.reply.status)), 'a call is sent while the server answers', got);
        seen['not sent']! += 1;
        return;
      }
      check(isDeepStrictEqual(arrivals[0]!.params, { name: tool, arguments: args }), 'the tool server gets the call as it was made', arrivals);
      const value = worth(reply, script.session, arrivals[0]!.id);
      check(fits(tool, value, got) || (stalls && fits(tool, 'nothing usable', got)), 'the answer is what the reply is worth', { value, got, reply });
      seen[typeof value === 'string' ? (value === 'withheld' ? value : 'unknown') : 'status' in value ? 'an HTTP status' : 'told' in value ? 'told an error' : 'answered']! += 1;
    }));
  }
  await gate.runsIdle();
  await gate.settlementsIdle();
  const phases: string[] = [];
  for await (const [, { value }] of store.scan('evidence/')) {
    check(!LEAKS.test(J(value)), 'a record holds nothing secret', value);
    phases.push((value as { phase: string }).phase);
  }
  check(phases.filter((phase) => phase === 'authorized').length === n && phases.filter((phase) => phase === 'completed' || phase === 'uncertain').length === n, 'each call is recorded when it starts and once when it ends', { phases, n });
  await handle.destroy();
  check(!lines.some((line) => LEAKS.test(line)), 'a line for the operator holds nothing secret', lines);
}

export const remote = {
  summary: (): string => `remote calls: ${Object.entries(seen).map(([what, times]) => `${times} ${what}`).join(', ')}`,
  secrets: ['canary'],
  generate,
  run: async (script: RemoteCase): Promise<void> => {
    await runCase(script);
    for (const storage of storages) storage.disable();
    storages.clear();
  },
  close: async (): Promise<void> => (await started)?.close(),
};
