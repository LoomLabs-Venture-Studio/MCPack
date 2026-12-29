/**
 * Target A (22-4): raw input. Bytes on stdio, on the HTTP listener and on its fetch face, before and after sign-in.
 * Every answer is compared with the model's (`model.ts`), every delivered message with what `JSON.parse` makes of it.
 */
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { Server } from '@modelcontextprotocol/server';
import type { Principal } from '../../src/contracts.js';
import { createHttpEdge, createHttpServer } from '../../src/transport/http-edge.js';
import { idEchoSteps } from '../../src/transport/id-echo.js';
import type { IngressScan } from '../../src/transport/ingress.js';
import type { RawScanReason } from '../../src/transport/raw-scan.js';
import { MCPackStdioTransport } from '../../src/transport/stdio.js';
import { EMPTY_ANSWER, FORBIDDEN_ANSWER, HOOK_MARK, SIGNED_TEXTS, TOO_LARGE_ANSWER, UNREADABLE_ANSWER, decisionIdOf, signedBody } from '../support/ingress-answers.js';
import { cuts, messageBytes, mutate, split } from './generate.js';
import type { Random } from './generate.js';
import { check, exactly, judge } from './model.js';
import { answersIn, exchange } from './wire.js';

/** The size limit of every edge here: past the first buffer's 16 KiB, so the buffers grow. */
const LIMIT = 20_000;
const TOKEN = 'canary-token-4f1d';

/** A message as latin1 text, after `pad` spaces: a big message stays short in a saved case. */
interface Message {
  readonly text: string;
  readonly pad: number;
}
const bytesOf = ({ text, pad }: Message): Buffer => Buffer.concat([Buffer.alloc(pad, 0x20), Buffer.from(text, 'latin1')]);

/** `host`, `origin`, `type` and `auth` are header values out of the tables below; '' leaves the header out. */
interface HttpRequest extends Message, Readonly<Record<'method' | 'target' | 'host' | 'origin' | 'type' | 'auth', string>> {
  readonly chunked: boolean;
  readonly expect: boolean;
  /** How far `Content-Length` is from the truth; only for a request on its own. */
  readonly lie: number;
}

interface Common {
  /** What the deployment's scan hook does with a message that holds HOOK_MARK. */
  readonly hook: 'refuse' | 'throw' | 'truthy' | 'nothing';
  /** How recording a refusal goes: an ID at once or later, a failure, or something that is no ID. */
  readonly record: 'id' | 'late' | 'throw' | 'reject' | 'junk';
  readonly cuts: readonly number[];
}
interface StdioCase extends Common {
  readonly via: 'stdio';
  readonly messages: readonly (Message & { readonly end: string })[];
  readonly tail: string;
  readonly slow: boolean;
  readonly ends: 'input' | 'input_error' | 'output_error';
}
interface HttpCase extends Common {
  readonly via: 'http';
  readonly requests: readonly HttpRequest[];
}
interface FetchCase extends Common {
  readonly via: 'fetch';
  readonly request: HttpRequest;
  readonly body: 'whole' | 'none' | 'junk' | 'error' | 'locked';
}
interface HeadCase extends Common {
  readonly via: 'head';
  readonly text: string;
}
type RawCase = StdioCase | HttpCase | FetchCase | HeadCase;

// ─── What each header value means: said here, not worked out ───────────────────

type Table = Readonly<Record<string, boolean>>;
export const HOSTS: Table = {
  '127.0.0.1': true, 'localhost:8080': true, LocalHost: true, '[::1]:80': true,
  'evil.example': false, 'localhost.evil.example': false, '127.0.0.1@evil.example': false, 'local host': false,
};
export const ORIGINS: Table = {
  '': true, 'http://localhost:3000': true, 'http://127.0.0.1': true,
  null: false, 'https://evil.example': false, 'http://localhost.evil.example': false, localhost: false,
};
export const TYPES: Table = {
  'application/json': true, 'application/json; charset=utf-8': true, 'Application/JSON': true,
  '': false, 'text/plain': false, 'application/jsonx': false, 'text/plain; a=application/json': false,
};
const AUTHS: Table = {
  [`Bearer ${TOKEN}`]: true, [`Bearer ${TOKEN}-late`]: true,
  '': false, 'Bearer wrong': false, [`Basic ${TOKEN}`]: false, 'Bearer unfrozen': false, 'Bearer nothing': false,
};
const METADATA = '/.well-known/oauth-protected-resource/mcp';
const TARGETS: Table = {
  '/mcp': true, '/mcp?x=1': true, '/': false, '/mcp/': false, '/MCP': false, '/%6dcp': false, [`${METADATA}/`]: false,
  '//mcp': false, '/x/../mcp': false, 'http://127.0.0.1/mcp': false,
};
const DOCUMENT = JSON.stringify({ resource: 'http://127.0.0.1/mcp', authorization_servers: ['https://issuer.test.invalid'], bearer_methods_supported: ['header'], scopes_supported: ['mcp'] });

// ─── Making a case ─────────────────────────────────────────────────────────────

function makeMessage(r: Random): Message {
  let text = r.chance(0.03) ? '' : messageBytes(r);
  if (r.chance(0.05)) text = text.replace('probe', HOOK_MARK);
  // Around the limit, and around the first buffer's size.
  const pad = r.chance(0.9) ? 0 : Math.max(0, r.pick([LIMIT, LIMIT, 16 * 1024, 2 * LIMIT]) - text.length + r.pick([-1, 0, 1, 300]));
  return { text, pad };
}

function makeRequest(r: Random, alone = false): HttpRequest {
  const mostly = (table: Table, good: string): string => (r.chance(0.93) ? good : r.pick(Object.keys(table)));
  const target = r.chance(0.05) ? METADATA : mostly(TARGETS, '/mcp');
  return {
    ...makeMessage(r),
    method: r.chance(0.95) ? 'POST' : r.pick(['GET', 'OPTIONS', 'PUT', 'DELETE']),
    target,
    host: mostly(HOSTS, '127.0.0.1'),
    origin: mostly(ORIGINS, ''),
    type: mostly(TYPES, 'application/json'),
    auth: mostly(AUTHS, `Bearer ${TOKEN}`),
    chunked: r.chance(0.2),
    // Node itself ends the connection when it answers without asking for the body.
    expect: target !== METADATA && r.chance(0.05),
    lie: alone && r.chance(0.05) ? r.pick([-20, -1, 1, 30, 5_000]) : 0,
  };
}

function generate(r: Random): RawCase {
  const hook = r.pick(['refuse', 'throw', 'truthy', 'nothing'] as const);
  const record = r.pick(['id', 'late', 'throw', 'reject', 'junk'] as const);
  const kind = r.int(10);
  if (kind < 5) {
    const made = r.list(1, 4, () => ({ ...makeMessage(r), end: r.pick(['\n', '\n', '\n', '\r\n', '\n\r\n\n']) }));
    // A newline inside a message ends it early: kept now and then.
    const messages = r.chance(0.9) ? made.map((m) => ({ ...m, text: m.text.replaceAll('\n', ' ') })) : made;
    const size = messages.reduce((sum, m) => sum + m.text.length + m.pad + m.end.length, 0);
    const ends = r.pick(['input', 'input', 'input_error', 'output_error'] as const);
    return { via: 'stdio', hook, record, messages, tail: r.chance(0.2) ? messageBytes(r) : '', cuts: cuts(r, size), slow: r.chance(0.1), ends };
  }
  if (kind < 8) {
    const count = r.pick([1, 1, 1, 2, 3, 14]);
    const requests = Array.from({ length: count }, () => makeRequest(r, count === 1));
    return { via: 'http', hook, record, requests, cuts: cuts(r, requests.reduce((sum, q) => sum + 150 + q.text.length + q.pad, 0)) };
  }
  const request = makeRequest(r);
  if (kind === 8) return { via: 'fetch', hook, record, request, body: r.pick(['whole', 'whole', 'whole', 'none', 'junk', 'error', 'locked']), cuts: cuts(r, request.text.length + request.pad) };
  let bytes = wireBytes(request);
  for (let n = 1 + r.int(3); n > 0; n -= 1) bytes = Buffer.concat([mutate(r, bytes.subarray(0, 200)), bytes.subarray(200)]);
  return { via: 'head', hook, record, text: bytes.toString('latin1'), cuts: cuts(r, bytes.length) };
}

// ─── What the edges report while a case runs ───────────────────────────────────

const nothingYet = () => ({ records: [] as { reason: RawScanReason | 'hook'; id: string | undefined }[], runs: [] as unknown[], built: 0, signIns: 0 });
let seen = nothingYet();
let now: Common;
let minted = 0;

const hookRefuses = (bytes: Uint8Array): boolean => now.hook !== 'nothing' && Buffer.from(bytes).includes(HOOK_MARK);
const scan: IngressScan = (bytes) => {
  if (!hookRefuses(bytes)) return { ok: true };
  if (now.hook === 'throw') throw new Error(TOKEN);
  return now.hook === 'truthy' ? ({ ok: 1 } as unknown as { ok: true }) : { ok: false };
};
function onScanRefused(reason: RawScanReason | 'hook'): string | Promise<string> {
  const id = `dec_${String((minted += 1)).padStart(22, '0')}`;
  seen.records.push({ reason, id: now.record === 'id' || now.record === 'late' ? id : undefined });
  if (now.record === 'throw') throw new Error(TOKEN);
  if (now.record === 'id') return id;
  return now.record === 'junk' ? `${id}" ${TOKEN}` : turn().then(() => (now.record === 'late' ? id : Promise.reject(new Error(TOKEN))));
}

/** Each refusal of the scan or the hook was recorded once, for the reason its answer gives and under the answer's ID. */
function checkRecords(answers: readonly string[]): void {
  const left = [...seen.records];
  for (const body of answers.filter((answer) => decisionIdOf(answer) !== undefined)) {
    const at = left.findIndex(({ reason, id }) => body.includes(SIGNED_TEXTS[reason]) && (id === undefined || id === decisionIdOf(body)));
    check(at >= 0, 'a refusal is recorded, for its reason and under its ID', { body, records: seen.records });
    left.splice(at, 1);
  }
  check(left.length === 0, 'a refusal is recorded once, and nothing else is', left);
}

// ─── Stdio ─────────────────────────────────────────────────────────────────────

/** The message after the case, and its answer. */
const PING = '{"jsonrpc":"2.0","id":"after","method":"ping"}';
const PONG = '{"jsonrpc":"2.0","id":"after","result":{}}';

async function runStdio(c: StdioCase): Promise<void> {
  const sent = Buffer.concat([...c.messages.flatMap((m) => [bytesOf(m), Buffer.from(m.end)]), Buffer.from(`${PING}\n`)]);
  const refusals: RegExp[] = [];
  const messages: unknown[] = [];
  for (let from = 0, to = sent.indexOf(0x0a); to >= 0; from = to + 1, to = sent.indexOf(0x0a, from)) {
    const line = sent.subarray(from, sent[to - 1] === 0x0d && to > from ? to - 1 : to);
    const verdict = to - from > LIMIT ? { refuse: exactly(TOO_LARGE_ANSWER) } : line.length > 0 ? judge(line, hookRefuses(line)) : undefined;
    if (verdict !== undefined && 'deliver' in verdict) messages.push(verdict.deliver);
    else if (verdict !== undefined) refusals.push(verdict.refuse);
  }

  let written = '';
  const input = new Readable({ read: () => undefined });
  const output = new Writable({
    highWaterMark: c.slow ? 1 : 1 << 20,
    write: (chunk: Buffer, _encoding, done) => {
      written += chunk.toString('latin1');
      if (c.slow) setImmediate(done);
      else done();
    },
  });
  const transport = new MCPackStdioTransport(input, output, { maxMessageBytes: LIMIT, scan, onScanRefused });
  const delivered: unknown[] = [];
  let version: string | undefined;
  let closes = 0;
  transport.onclose = () => (closes += 1);
  transport.onerror = () => undefined;
  transport.onmessage = (message) => {
    delivered.push(message);
    if ('method' in message && message.method === 'initialize') transport.setProtocolVersion((version = `v${delivered.length}`));
    if ('id' in message && message.id === 'after') void transport.send({ jsonrpc: '2.0', id: 'after', result: {} });
    // A handler that throws must not cost the messages after it.
    if (delivered.length % 5 === 4) throw new Error(TOKEN);
  };
  await transport.start();
  for (const part of split(sent, c.cuts)) {
    input.push(part);
    check(transport.bufferedBytes <= transport.bufferedCapacity && transport.bufferedCapacity <= LIMIT, 'the buffer of a message stays within the limit');
    if (c.cuts.length > 0) await turn();
  }
  const lines = (): string[] => written.split('\n').slice(0, -1);
  // Each message is delivered or refused; the last one is delivered and answered.
  while (delivered.length + lines().length <= messages.length + refusals.length) await turn();
  input.push(Buffer.from(c.tail.replaceAll('\n', ' '), 'latin1'));
  if (c.ends === 'input') input.push(null);
  else (c.ends === 'input_error' ? input : output).destroy(new Error(TOKEN));
  while (closes === 0) await turn();
  await turn();
  check(closes === 1, 'the end of either stream closes the transport once', closes);
  check(isDeepStrictEqual(delivered, messages), 'the messages delivered are the ones the bytes hold', { delivered, expected: messages });
  check(transport.negotiatedProtocolVersion === version, 'the transport keeps the version initialize agreed on');
  const answers = lines().filter((line) => line !== PONG);
  check(lines().length === answers.length + 1, 'the message after the case is answered once');
  checkAnswers(answers, refusals, c.record === 'late' || c.record === 'reject');
  checkRecords(answers);
}

/** Each refusal has its answer, in order; with `loose`, a refusal that waits for its record may be overtaken. */
function checkAnswers(answers: readonly string[], refusals: readonly RegExp[], loose: boolean): void {
  const owner = new Map<number, number>();
  /** Gives refusal `r` an answer of its own, moving others to another of theirs if need be. */
  const seat = (r: number, tried: Set<number>): boolean =>
    answers.some((answer, at) => {
      if (tried.has(at) || (!loose && at !== r) || !refusals[r]!.test(answer)) return false;
      tried.add(at);
      if (owner.has(at) && !seat(owner.get(at)!, tried)) return false;
      owner.set(at, r);
      return true;
    });
  const all = answers.length === refusals.length && refusals.every((_, r) => seat(r, new Set()));
  check(all, 'each refused message gets its one signed answer, and nothing else does', { answers, expected: refusals.map(String) });
}

// ─── HTTP ──────────────────────────────────────────────────────────────────────

const PRINCIPAL = Object.freeze({
  kind: 'verified', issuer: 'https://issuer.test.invalid', subject: 'alice', tenant: 'ns', delegation: Object.freeze([]),
  scopes: Object.freeze(['mcp']), quotaKey: 'q', userKey: 'u',
} satisfies Principal);

async function startHttp() {
  const edge = await createHttpEdge({
    factory: () => {
      seen.built += 1;
      const server = new Server({ name: 'fuzz', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler('tools/call', (request, ctx) => {
        seen.runs.push(request.params.arguments);
        const told = JSON.stringify([ctx.http?.authInfo, [...(ctx.http?.req?.headers ?? [])]]);
        return { content: [{ type: 'text' as const, text: told.includes(TOKEN) ? `the tool was told ${TOKEN}` : 'ran' }] };
      });
      return server;
    },
    authenticate: async (_endpoint, authorization) => {
      seen.signIns += 1;
      if (authorization === `Bearer ${TOKEN}-late`) await turn();
      if (authorization?.startsWith(`Bearer ${TOKEN}`)) return PRINCIPAL;
      if (authorization === 'Bearer unfrozen') return { ...PRINCIPAL };
      if (authorization === 'Bearer nothing') return undefined as unknown as Principal;
      throw new Error(`refused: ${String(authorization)}`);
    },
    resourceUrl: 'http://127.0.0.1/mcp',
    authorizationServers: ['https://issuer.test.invalid'],
    scopesSupported: ['mcp'],
    maxBodyBytes: LIMIT,
    scan,
    onScanRefused: (_principal, reason) => onScanRefused(reason),
  });
  const server = createHttpServer(edge).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { edge, server, place: { host: '127.0.0.1', port: (server.address() as AddressInfo).port } };
}
let http: Awaited<ReturnType<typeof startHttp>>;

interface Expected {
  readonly status: number;
  readonly body: RegExp;
  /** The answer ends the connection. `now`: it is given before anything is waited for, so no later request is looked at. */
  readonly closes: false | 'now' | 'later';
  readonly signedIn: boolean;
  /** The message the SDK gets; `status` and `body` are then the SDK's to choose. */
  readonly deliver?: { readonly id?: unknown; readonly method?: string; readonly params?: Readonly<Record<string, unknown>> };
}

/** The checks of the edge in their signed order, on what the tables say. `bytes`: the body as its framing cuts it. */
function expected(q: HttpRequest, bytes: Buffer, declared: number | undefined, unreadable = false): Expected {
  const refuse = (status: number, body: string, closes: Expected['closes'] = 'now', signedIn = false): Expected => ({ status, body: exactly(body), closes, signedIn });
  const plain = (status: number, text: string): Expected => refuse(status, signedBody(-32000, text));
  if (HOSTS[q.host] !== true) return refuse(403, FORBIDDEN_ANSWER);
  if (q.target === METADATA && q.method === 'GET') return refuse(200, DOCUMENT, false);
  if (q.target === METADATA) return q.method === 'OPTIONS' ? refuse(204, '', false) : plain(405, 'Method not allowed');
  if (ORIGINS[q.origin] !== true) return refuse(403, FORBIDDEN_ANSWER);
  if (TARGETS[q.target] !== true) return plain(404, 'Not found');
  if (q.method !== 'POST') return plain(405, 'Method not allowed');
  if (TYPES[q.type] !== true) return plain(415, 'Unsupported Media Type: Content-Type must be application/json');
  if (declared !== undefined && declared > LIMIT) return refuse(413, TOO_LARGE_ANSWER);
  if (AUTHS[q.auth] !== true) return refuse(401, '{"error":"invalid_token","error_description":"The access token is invalid."}', 'later');
  if (bytes.length > LIMIT) return refuse(413, TOO_LARGE_ANSWER, 'later', true);
  if (unreadable) return refuse(400, UNREADABLE_ANSWER, false, true);
  if (bytes.length === 0) return refuse(400, EMPTY_ANSWER, false, true);
  const verdict = judge(bytes, hookRefuses(bytes));
  if ('refuse' in verdict) return { status: 400, body: verdict.refuse, closes: false, signedIn: true };
  return { status: 0, body: /(?:)/, closes: false, signedIn: true, deliver: verdict.deliver as Expected['deliver'] };
}

/** Whether the message is a plain call of `probe`, which must run; the SDK judges any other. */
function isCall({ deliver: m }: Expected): boolean {
  const args = m?.params?.arguments;
  return m?.method === 'tools/call' && m.id !== undefined && m.params?.name === 'probe' && Object.keys(m.params).length === 2 && typeof args === 'object' && args !== null && !Array.isArray(args);
}

function checkAnswer(answer: { status: number; body: string }, e: Expected): void {
  check(!answer.body.includes(TOKEN), 'no answer holds a secret', answer);
  if (e.deliver === undefined) check(answer.status === e.status && e.body.test(answer.body), 'the answer is the signed one', { answer, status: e.status, body: String(e.body) });
  else if (isCall(e)) check(answer.status === 200 && answer.body.includes('"text":"ran"'), 'a valid call is answered with its result', answer);
  else check(answer.status >= 200 && answer.status < 500, 'a delivered message is answered without a server error', answer);
}

/** Every plain call in `must` ran once with its own arguments; besides the other messages here, nothing did. */
function checkRuns(must: readonly Expected[], may: readonly Expected[] = []): void {
  const left = [...seen.runs];
  const take = (e: Expected): boolean => {
    const at = e.deliver === undefined ? -1 : left.findIndex((args) => isDeepStrictEqual(args, e.deliver!.params?.arguments));
    return at >= 0 && left.splice(at, 1).length === 1;
  };
  for (const e of must.filter(isCall)) check(take(e), 'a valid call runs with the arguments sent', { runs: seen.runs, expected: e.deliver });
  for (const e of [...must.filter((m) => !isCall(m)), ...may]) take(e);
  check(left.length === 0, 'nothing else ran', left);
}

/** A request's bytes on the wire. A chunked body goes in two chunks. */
function wireBytes(q: HttpRequest, declared = q.text.length + q.pad): Buffer {
  const body = bytesOf(q);
  const headers = { Host: q.host, Origin: q.origin, 'Content-Type': q.type, Authorization: q.auth, Expect: q.expect ? '100-continue' : '' };
  const lines = Object.entries({ Accept: 'application/json, text/event-stream', ...headers }).filter(([, value]) => value !== '').map(([name, value]) => `${name}: ${value}\r\n`);
  const head = `${q.method} ${q.target} HTTP/1.1\r\n${lines.join('')}${q.chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${declared}`}\r\n\r\n`;
  const chunks = [body.subarray(0, body.length >> 1), body.subarray(body.length >> 1)].filter((part) => part.length > 0);
  const framed = q.chunked ? [...chunks.flatMap((part) => [Buffer.from(`${part.length.toString(16)}\r\n`), part, Buffer.from('\r\n')]), Buffer.from('0\r\n\r\n')] : [body];
  return Buffer.concat([Buffer.from(head, 'latin1'), ...framed]);
}

/** The public metadata document, asked for last on every connection: the server lives and is still in step. */
const LAST = Buffer.from(`GET ${METADATA} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
const isLast = (answer: { status: number; body: string }): boolean => answer.status === 200 && answer.body === DOCUMENT;

async function runHttp(c: HttpCase): Promise<void> {
  const { requests } = c;
  if (requests.length === 1 && requests[0]!.lie !== 0 && !requests[0]!.chunked) return runLie(c, requests[0]!);
  const { answers, continues } = answersIn(await exchange(http.place, Buffer.concat([...requests.map((q) => wireBytes(q)), LAST]), c.cuts));
  const [must, may]: [Expected[], Expected[]] = [[], []];
  let [closes, flood] = [false, false];
  for (const [n, q] of requests.entries()) {
    const e = expected(q, bytesOf(q), q.chunked ? undefined : q.text.length + q.pad);
    (closes ? may : must).push(e);
    closes ||= e.closes !== false;
    // The ninth request after such an answer (LAST counts) cuts the connection, with the answers still owed.
    flood ||= e.closes !== false && requests.length - n > 8;
    // Nothing after an answer given at once is looked at.
    if (e.closes === 'now') break;
  }
  if (!flood) check(answers.length >= must.length, 'every request is answered', { answers, expected: must.length });
  must.slice(0, answers.length).forEach((e, n) => {
    checkAnswer(answers[n]!, e);
    check(e.closes === false || answers[n]!.headers.connection === 'close', 'an answer given before the body is read ends the connection', answers[n]);
  });
  const after = answers.slice(must.length);
  check(closes ? after.length === 0 : after.length === 1 && isLast(after[0]!), 'after an answer that ends the connection nothing is answered; else the last request is, once', after);
  if (flood) checkRuns([], [...must, ...may]);
  else checkRuns(must, may);
  const asked = [...must, ...may].filter((e, n) => e.signedIn && requests[n]!.expect).length;
  check(continues <= asked, 'only a caller who signed in is asked for a body', { continues, asked });
  check(seen.signIns <= must.length + may.length, 'each request signs in once at most', seen.signIns);
  if (may.length === 0 && !flood) checkRecords(answers.map((answer) => answer.body));
}

/** A `Content-Length` that isn't the body's. What is left over ends the connection with Node's own 400, at times before the answer. */
async function runLie(c: HttpCase, q: HttpRequest): Promise<void> {
  const whole = Buffer.concat([bytesOf(q), LAST]);
  const declared = Math.max(0, whole.length - LAST.length + q.lie);
  const missing = declared > whole.length;
  const { answers } = answersIn(await exchange(http.place, Buffer.concat([wireBytes(q, declared), LAST]), c.cuts, missing));
  const e = expected(q, whole.subarray(0, declared), declared);
  const others = answers.filter((answer) => !(answer.status === 400 && answer.body === '') && !isLast(answer));
  check(others.length <= (missing && e.signedIn ? 0 : 1), 'a body that never comes whole is not answered, and what is left over is no request', answers);
  for (const answer of others) checkAnswer(answer, e);
  checkRuns([], missing ? [] : [e]);
}

/** A request with its head changed blindly: anything may come back but a crash, silence, or a run without a token. */
async function runHead(c: HeadCase): Promise<void> {
  const { answers } = answersIn(await exchange(http.place, Buffer.from(c.text, 'latin1'), c.cuts, true));
  check(answers.every((answer) => answer.status < 500 && !answer.body.includes(TOKEN)), 'no request makes a server error', answers);
  check(seen.runs.length <= (c.text.includes(`Bearer ${TOKEN}`) ? 1 : 0), 'a request runs once at most, and never without a token', seen);
  const next = answersIn(await exchange(http.place, LAST, [])).answers;
  check(next.length === 1 && isLast(next[0]!), 'the next connection is served', next);
}

async function runFetch(c: FetchCase): Promise<void> {
  const q = c.request;
  // The URL parser settles these before the edge sees them.
  if (!/^\/(?!\/|x)/.test(q.target)) return;
  const bodyless = q.method === 'GET' || c.body === 'none';
  const bytes = bodyless || c.body === 'locked' ? Buffer.alloc(0) : bytesOf(q);
  const headers = Object.entries({ host: q.host, accept: 'application/json, text/event-stream', origin: q.origin, 'content-type': q.type, authorization: q.auth, 'content-length': q.chunked ? '' : `${bytes.length}` });
  const parts: unknown[] = [...split(bytes, c.cuts), ...(c.body === 'junk' ? ['not bytes'] : [])];
  let pulled = 0;
  const pull = (controller: ReadableStreamDefaultController<unknown>): void => {
    pulled += 1;
    if (parts.length > 0) controller.enqueue(parts.shift());
    else if (c.body === 'error') controller.error(new Error(TOKEN));
    else controller.close();
  };
  const stream = new ReadableStream<unknown>({ pull }, { highWaterMark: 0 }) as ReadableStream<Uint8Array>;
  const request = new Request(`http://127.0.0.1${q.target}`, { method: q.method, headers: headers.filter(([, value]) => value !== '') as [string, string][], ...(bodyless ? {} : { body: stream, duplex: 'half' }) });
  if (c.body === 'locked') request.body?.getReader();
  const e = expected(q, bytes, q.chunked ? undefined : bytes.length, !bodyless && c.body !== 'whole');
  const response = await http.edge.fetch(request);
  const answer = { status: response.status, body: await response.text() };
  checkAnswer(answer, e);
  check(e.signedIn || pulled === 0, 'a body is read only after sign-in', pulled);
  checkRuns([e]);
  checkRecords([answer.body]);
}

export const raw = {
  /** Text that no log line may hold. */
  secrets: [TOKEN],
  generate,
  run: async (c: RawCase): Promise<void> => {
    http ??= await startHttp();
    [seen, now] = [nothingYet(), c];
    if (c.via === 'stdio') await runStdio(c);
    else if (c.via === 'http') await runHttp(c);
    else if (c.via === 'fetch') await runFetch(c);
    else await runHead(c);
    check(idEchoSteps() <= 3 * (LIMIT + 64), 'finding the id takes steps in proportion to the message', idEchoSteps());
  },
  close: async (): Promise<void> => {
    // Nothing started when only another target ran.
    if (http === undefined) return;
    http.server.closeAllConnections();
    http.server.close();
    await http.edge.close();
  },
};
