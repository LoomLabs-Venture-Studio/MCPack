/**
 * Target B (22-4): the approver API. Each case is a new deployment with holds of its own (real calls and plans, held by
 * the real gate for callers in several tenants) and a few people with tokens, who list, read, decide and settle over the
 * listener's socket or loopback port, at times at the same moment. Every answer must be one that `approver-model.ts`
 * allows; the tool must have run as often as the model says; and the evidence must hold one record for each decision.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { NetConnectOpts } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { HoldView } from '../../src/approver/hold-view.js';
import { startApproverListener } from '../../src/approver/listener.js';
import { createBuildBackend } from '../../src/backend.js';
import type { BuildToolDefinition } from '../../src/backend.js';
import type { Principal } from '../../src/contracts.js';
import { startAssembled } from '../../src/serve.js';
import type { Assembled } from '../../src/serve.js';
import { createGateClock } from '../../src/state/memory-store.js';
import { createTestMemoryStateStore } from '../../src/state/test-only.js';
import type { MCPackConfig } from '../../src/types.js';
import { assembleEnforcing } from '../support/enforce.js';
import { ISSUERS, LIMIT, PROOF, expected, listed, mayDecide } from './approver-model.js';
import type { Hold, Outcome, Request, State, Who } from './approver-model.js';
import { cuts, mutate, render, twist } from './generate.js';
import type { Json, Random } from './generate.js';
import { check } from './model.js';
import { HOSTS, ORIGINS, TYPES } from './raw.js';
import { answersIn, exchange } from './wire.js';
import type { Answer } from './wire.js';

const TOKEN = 'canary-token-9c2e';
const APPROVER = 'https://gate.test.invalid/approver';
const MCP = 'https://gate.test.invalid/mcp';
/** What a token is for. Only one that names this API, and nothing else, is good here. */
const AUDIENCES = { good: APPROVER, list: [APPROVER], caller: MCP, both: [APPROVER, MCP], near: `${APPROVER}/`, none: undefined };
type Auth = keyof typeof AUDIENCES | 'bare' | 'basic' | 'cookie' | 'junk' | 'stranger';

/** One request. `{h0}`, `{d0}`, `{e0}` and `{f0}` stand for hold 0's ID, statement digest, latest and first execution. */
interface Ask extends Readonly<Record<'method' | 'target' | 'host' | 'origin' | 'type' | 'body', string>> {
  readonly who: number;
  readonly auth: Auth;
  /** Spaces in front of the body. */
  readonly pad: number;
  readonly chunked: boolean;
  /** The client leaves before the last bytes of the body. */
  readonly short: boolean;
  /** Where the head is split. */
  readonly cuts: readonly number[];
}
type Step =
  /** Sent at the same moment. They reach the queue together too, each `stagger` promise turns after the one before. */
  | { readonly together: readonly Ask[]; readonly stagger: number }
  | { readonly walk: 'holds' | 'dead-letters'; readonly who: number; readonly limit: number; readonly status: string; readonly between: Ask }
  | { readonly wait: number }
  | { readonly gate: State['gate'] };
interface ApproverCase {
  readonly via: 'socket' | 'tcp';
  readonly callers: State['callers'];
  readonly holds: readonly { readonly caller: Who; readonly tool: string; readonly how: keyof typeof ENDS }[];
  readonly people: readonly Who[];
  readonly steps: readonly Step[];
}

// ─── Making a case ─────────────────────────────────────────────────────────────

/** Who may decide a hold of each kind; `one` and `two` are plans over the caps, whose tools have these approver roles. */
const ROLES: Readonly<Record<string, readonly string[]>> = { pay: ['finance', 'controller'], send: ['lead'], one: ['lead'], two: ['finance', 'lead'] };
const ENDS = { works: ['completed'], fails: ['uncertain'], heals: ['uncertain', 'completed'] } as const;

/** Callers take names from 0 to 2 and approvers mostly from 3 to 5, so some are one person in one way or another. */
function makeWho(r: Random, role: string, low: number): Who {
  const name = (kind: string): string => `${kind}${r.chance(0.94) ? low + r.int(3) : r.int(6)}`;
  return {
    issuer: r.chance(0.75) ? ISSUERS[0]! : r.pick(ISSUERS),
    tenant: r.chance(0.93) ? 't1' : 't2',
    subject: name('sub'),
    person: name('person'),
    client: name('client'),
    role,
    hops: r.chance(0.75) ? [] : r.list(1, 2, () => ({ ...(r.chance(0.5) ? {} : { issuer: r.pick(ISSUERS) }), subject: name('sub') })),
  };
}

const TARGETS = [
  '/', '/v0', '/v0/', '/v0/holds/', '/v0/holds/{h0}/', '/v0/holds/{h0}/Decision', '/v0/holds/{h0}/decision/x', '/v0/holds/{h0}/action', '/v0/dead-letters/{h0}/decision', '/v1/holds',
  '/V0/holds', '//v0/holds', '/v0//holds', '/v0/x/../holds', '/v0/holds%2F{h0}', '/v0/holds/{h0}%20', '/v0/holds/{h0}?x=1', '/v0/holds/{h0}/decision?x=1', 'http://127.0.0.1/v0/holds', '/v0/holds/hold_unknown',
];
const QUERIES = ['', '', '?status=pending', '?status=pending', '?status=uncertain', '?status=denied', '?limit=1', '?limit=2', '?limit=100', '?status=pending&limit=1', '?cursor=hmac-sha384:content:7'];
const ODD_QUERIES = [
  '?status=', '?status=Pending', '?limit=0', '?limit=101', '?limit=1e1', '?limit=-1', '?limit=', '?cursor=', '?cursor=%00', '?limit=1&limit=2', '?status=pending&status=denied', '?tenant=a/t2', '?x', '?&&limit=1&',
];
/** A body is written as latin1, so `\xff` is a byte that no UTF-8 has. */
const ATTESTATIONS = ['"sig_-9"', `"${'A'.repeat(4096)}"`, `"${'A'.repeat(4097)}"`, '"a+b="', '7', 'null', '"sig\xff"'];
const quoted = (text: string): string => `"${text}"`;

/** What a request has when nothing is odd about it. */
const plain = { auth: 'good', method: 'GET', body: '', host: '127.0.0.1', origin: '', type: '', pad: 0, chunked: false, short: false, cuts: [] } as const;

function makeAsk(r: Random, c: Pick<ApproverCase, 'holds' | 'people'>, on?: number): Ask {
  // One of several at the same hold decides or acts.
  const kind = r.int(on === undefined ? 20 : 14);
  const verb = kind < 9 ? 'decision' : kind < 14 ? 'action' : undefined;
  const route = verb === 'action' || (verb === undefined && r.chance(0.4)) ? 'dead-letters' : 'holds';
  /** Mostly one of those that `fit`, when any does. */
  const aim = <T>(all: readonly T[], fit: (one: T) => boolean): number => {
    const good = [...all.keys()].filter((at) => fit(all[at]!));
    return good.length > 0 && r.chance(0.8) ? r.pick(good) : r.int(all.length);
  };
  const n = on ?? aim(c.holds, ({ tool }) => route === 'holds' || tool === 'pay');
  const [h, d] = [`{h${n}}`, `{d${r.chance(0.95) ? n : r.int(c.holds.length)}}`];
  let target = `/v0/${route}${verb !== undefined ? `/${h}/${verb}` : r.chance(0.5) ? `/${h}` : r.pick(r.chance(0.8) ? QUERIES : ODD_QUERIES)}`;
  if (r.chance(0.04)) target = r.pick(TARGETS).replace('{h0}', h);
  if (r.chance(0.03)) target = mutate(r, Buffer.from(target)).toString('latin1').replace(/[^!-~]/g, '');
  const digest: [string, Json] = ['"statementDigest"', r.chance(0.96) ? quoted(d) : r.pick(['"sha384:0"', 'null', '["{d0}"]'])];
  const members: [string, Json][] = [];
  if (verb === 'decision') members.push(['"decision"', r.chance(0.97) ? r.pick(['"approve"', '"approve"', '"deny"']) : r.pick(['"Approve"', 'true', '["approve"]'])], ...(r.chance(0.98) ? [digest] : []));
  if (verb === 'action') {
    const action = r.pick(['settle_done', 'settle_not_done', 'settle_not_done', 'redispatch', 'redispatch']);
    members.push(['"action"', quoted(action)], ['"executionId"', r.pick([...Array<string>(14).fill(quoted(`{e${n}}`)), ...Array<string>(4).fill(quoted(`{f${n}}`)), '"exe_unknown"', r.pick(['"a b"', '7'])])], digest);
    if (action === 'settle_done' && r.chance(0.3)) members.push(['"resultRef"', r.pick(['"tx/1"', '"tx/1"', '"a b"', '""'])]);
    if (action === 'settle_not_done' && r.chance(0.6)) members.push(['"proofRef"', r.pick([quoted(PROOF), quoted(PROOF), '"upstream/other"', '"a b"'])]);
    if (action === 'settle_not_done' && r.chance(0.6)) members.push(['"reason"', r.pick(['"seen upstream"', '"seen upstream"', '" "', quoted('x'.repeat(501)), '7'])]);
  }
  if (verb !== undefined && r.chance(0.1)) members.push(['"attestation"', r.pick(ATTESTATIONS)]);
  if (verb !== undefined && r.chance(0.02)) members.push([r.pick(['"selfApproval"', '"arguments"', '"executionId"', '"holdId"']), '"x"']);
  const root: Json = { members };
  if (verb !== undefined && r.chance(0.03)) twist(r, root);
  let body = verb === undefined ? '' : render(r, root);
  if (verb !== undefined && r.chance(0.03)) body = r.chance(0.3) ? r.pick(['', '[]', 'null', '"approve"']) : mutate(r, Buffer.from(body)).toString('latin1');
  const mostly = (table: Readonly<Record<string, boolean>>, good: string): string => (r.chance(0.98) ? good : r.pick(Object.keys(table)));
  const pad = verb === undefined || r.chance(0.97) ? 0 : LIMIT - body.length + r.pick([-400, 1, 300]);
  return {
    who: aim(c.people, ({ role }) => (route === 'holds' ? ROLES[c.holds[n]!.tool]!.includes(role) : role.startsWith('ops'))),
    auth: r.chance(0.94) ? 'good' : r.pick(['list', 'caller', 'both', 'near', 'none', 'bare', 'basic', 'cookie', 'junk', 'stranger']),
    method: r.chance(0.98) ? (verb === undefined ? 'GET' : 'POST') : r.pick(['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']),
    target, body,
    host: mostly(HOSTS, '127.0.0.1'), origin: mostly(ORIGINS, ''), type: mostly(TYPES, 'application/json'),
    pad, chunked: r.chance(0.1), short: pad === 0 && r.chance(0.02),
    cuts: r.chance(0.9) ? [] : cuts(r, 400),
  };
}

function generate(r: Random): ApproverCase {
  const holds = r.list(1, 5, () => ({ caller: makeWho(r, 'agent', 0), tool: r.pick(['pay', 'pay', 'pay', 'send', 'one', 'two']), how: r.pick(['works', 'works', 'fails', 'fails', 'heals'] as const) }));
  const people = ['finance', 'lead', 'ops', ...r.list(1, 3, () => r.pick(['finance', 'controller', 'lead', 'ops', 'ops-lead', 'ops-lead', 'agent', 'nobody']))].map((role) => makeWho(r, role, 3));
  const c = { holds, people };
  const step = (): Step => {
    const kind = r.int(40);
    // Mostly by people 0 to 2, who have the roles to see something.
    if (kind < 5) return { ...r.pick([{ walk: 'holds', who: 0 }, { walk: 'holds', who: 1 }, { walk: 'dead-letters', who: 2 }, { walk: r.pick(['holds', 'dead-letters']), who: r.int(people.length) }] as const), limit: r.pick([1, 1, 2, 3]), status: r.pick(['', '', 'pending']), between: makeAsk(r, c) };
    // Up to a day the holds wait; a day and more after that, those that ended are gone.
    if (kind < 7) return { wait: r.pick([DAY - 1, DAY, DAY, 2 * DAY, 3 * DAY]) };
    if (kind < 9) return { gate: r.pick(['late', 'open', 'open', r.chance(0.3) ? 'closing' : 'late']) };
    const on = r.chance(0.5) ? r.int(holds.length) : undefined;
    return { together: Array.from({ length: r.pick([1, 1, 1, 2, 3]) }, () => makeAsk(r, c, on)), stagger: r.pick([0, 0, 1, 2, 5, 11]) };
  };
  // Now and then every payment is approved first, and some that failed run again, so there are dead letters of every kind.
  const post = (who: number, target: string, members: string): Step => ({ stagger: 0, together: [{ ...plain, who, method: 'POST', target, type: 'application/json', body: `{${members}}` }] });
  const payments = r.chance(0.6) ? [] : [...holds.keys()].filter((n) => holds[n]!.tool === 'pay');
  const opening = payments.flatMap((n) => [
    post(0, `/v0/holds/{h${n}}/decision`, `"decision":"approve","statementDigest":"{d${n}}"`),
    ...(r.chance(0.3) ? [post(2, `/v0/dead-letters/{h${n}}/action`, `"action":"redispatch","executionId":"{e${n}}","statementDigest":"{d${n}}"`)] : []),
  ]);
  return { via: r.pick(['socket', 'tcp']), callers: r.pick([...Array<'active'>(12).fill('active'), 'inactive', 'unknown'] as const), ...c, steps: [...opening, ...r.list(3, 9, step)] };
}

// ─── A deployment ──────────────────────────────────────────────────────────────

const DAY = 24 * 3600 * 1000;
const key = (id: string) => ({ active: { id, key: randomBytes(32) } });
const KEYS = { request: key('request'), requestState: key('state'), content: key('content'), webhook: key('webhook'), principal: key('principal') };

/** The token a person holds, for `aud`. The verifier below takes it at its word, as if the signature were good. */
function tokenOf(who: Who, aud: unknown, issuer = who.issuer): string {
  const act = who.hops.reduceRight<unknown>((inner, hop) => ({ sub: hop.subject, ...(hop.issuer === undefined ? {} : { iss: hop.issuer }), ...(inner === undefined ? {} : { act: inner }) }), undefined);
  return `${TOKEN}.${Buffer.from(JSON.stringify({ iss: issuer, sub: who.subject, oid: who.person, tid: who.tenant, client: who.client, role: who.role, aud, act })).toString('base64url')}`;
}
async function verifyAccessToken(token: string) {
  const claims = JSON.parse(Buffer.from(token.slice(TOKEN.length + 1), 'base64url').toString('utf8')) as Record<string, unknown>;
  // As the OIDC adapter does, `resource` is there only when the token has one audience.
  const [aud, ...more] = [claims.aud ?? []].flat() as string[];
  return { token, clientId: claims.client as string, scopes: [claims.role as string], expiresAt: 4e9, ...(aud === undefined || more.length > 0 ? {} : { resource: new URL(aud) }), extra: { ...claims, claims } };
}

const schema = { type: 'object' as const, properties: { amount: { type: 'integer', minimum: 0 }, how: { type: 'string', maxLength: 9 }, note: { type: 'string', maxLength: 40 } }, required: ['amount'] };
const planned = (approverRole: string) => ({ needsPlan: true, effect: 'ship', measure: { arg: '/amount', unit: 'items' }, hold: { approvalThreshold: 0, approverRole } });
const TOOLS = ['pay', 'send', 'ship', 'wipe'];

async function startWorld(callers: State['callers']) {
  let wall = Date.UTC(2026, 11, 8, 9);
  const ran: { readonly tool: string; readonly args: unknown; readonly holdId: string | undefined; readonly executionId: string | undefined }[] = [];
  const tools: BuildToolDefinition[] = TOOLS.map((name) => ({
    name,
    inputSchema: schema,
    handler: (args, ctx) => {
      ran.push({ tool: name, args, holdId: ctx.holdId, executionId: ctx.executionId });
      const ends = ENDS[args.how as keyof typeof ENDS];
      const end = ends[Math.min(ctx.attempt!, ends.length) - 1];
      return end === 'completed' ? 'done' : ({ content: [{ type: 'text', text: 'failed' }], isError: true } satisfies CallToolResult);
    },
  }));
  const store = createTestMemoryStateStore({ clock: createGateClock({ wall: () => wall }) });
  const config: MCPackConfig = {
    roles: Object.fromEntries(['agent', 'finance', 'controller', 'lead', 'ops', 'ops-lead'].map((role) => [role, { tools: role === 'agent' ? TOOLS : [] }])),
    rulebook: {
      version: 1,
      tools: {
        pay: {
          needsPlan: false, effect: 'pay', measure: { arg: '/amount', unit: 'cents' }, sideEffects: 'once', deadLetter: { role: 'ops', overrideRole: 'ops-lead' },
          hold: { approvalThreshold: 0, approverRole: 'finance', alsoApprovedBy: ['controller'] },
        },
        send: { ...planned('lead'), needsPlan: false },
        ship: planned('finance'),
        wipe: planned('lead'),
      },
      planApproverRole: 'lead',
      planCaps: { '*': { tools: { ship: { calls: 1 }, wipe: { calls: 1 } }, aboveCapPerDay: 100, maxExpiresInSeconds: DAY / 1000 } },
    },
    keys: KEYS,
    identity: {
      issuers: ISSUERS.map((issuer, n) => ({ issuer, namespace: ['a', 'b', 'a'][n]!, tenant: { claim: 'tid' }, person: { claim: 'oid' } })),
      resources: { mcp: MCP, approver: APPROVER },
      verifier: { verifyAccessToken },
    },
    roleMapping: (principal) => (principal.scopes[0] === 'nobody' ? undefined : principal.scopes[0]),
    callerStatus: async () => {
      await turn();
      if (callers === 'unknown') throw new Error(TOKEN);
      return callers === 'active';
    },
    proofVerifiers: { pay: async ({ proofRef }) => proofRef === PROOF },
  };
  const assembled = await startAssembled(assembleEnforcing(config, { ...createBuildBackend(tools), serverInfo: { name: 'fuzz', version: '1.0.0' }, store, holdSweepMs: 0 }));
  const signIn = (who: Who, endpoint: 'mcp' | 'approver'): Promise<Principal> => assembled.runtime.authenticate(endpoint, `Bearer ${tokenOf(who, endpoint === 'mcp' ? MCP : APPROVER)}`);
  return { assembled, store, ran, signIn, queue: assembled.handle.approvals, move: (ms: number) => void (wall += ms), now: () => wall };
}
let world: Awaited<ReturnType<typeof startWorld>>;

/** Someone in the caller's tenant who shares nothing else with anyone. */
const outsider = (hold: { readonly caller: Who }, role: string): Who => ({ issuer: hold.caller.issuer, tenant: hold.caller.tenant, subject: 'outsider', person: 'outsider', client: 'outsider', role, hops: [] });

/** Makes one hold, by a call or a plan of its caller, and reads what the approvers are shown. */
async function makeHold({ caller, tool, how }: ApproverCase['holds'][number], n: number): Promise<Hold> {
  const plan = tool === 'one' || tool === 'two';
  const args = plan ? {} : { amount: n + 1, how, note: `note-${n}-canary` };
  const tools = tool === 'one' ? ['wipe'] : ['ship', 'wipe'];
  const limits = Object.fromEntries(tools.map((name) => [name, { max_calls: 5 }]));
  const reply = await world.assembled.gate.callTool(
    await world.signIn(caller, 'mcp'), plan ? 'declare_intent' : tool, plan ? { goal: `note-${n}-canary`, tools, limits, expires_in_seconds: DAY / 1000 } : args, new AbortController().signal,
  );
  const text = (reply.content[0] as { text: string }).text;
  check(text.includes('"status":"held"'), 'the call or plan is held', text);
  const held = JSON.parse(text) as { hold_id: string; expires_at: string };
  const roles = ROLES[tool]!;
  const view: HoldView | undefined = await world.queue.get(await world.signIn(outsider({ caller }, roles[0]!), 'approver'), held.hold_id);
  check(view?.status === 'pending', 'an approver in the tenant, with the role, sees the hold', view);
  return {
    id: held.hold_id, kind: plan ? 'plan' : 'call', tool: plan ? 'declare_intent' : tool, args, caller, roles, digest: view.statementDigest,
    expiresAt: view.statement!.expiresAt, ends: ENDS[how], status: 'pending', goneAt: Infinity, decisions: [], runs: [], executions: [], actions: [], running: false,
  };
}

// ─── Over the wire ─────────────────────────────────────────────────────────────

/** Requests sent together wait for each other in front of the queue: alone, each would be done before the next is read. */
let meeting: { over: Promise<void>; came: number } | undefined;
let stagger: number | undefined;
async function meet(): Promise<void> {
  if (stagger === undefined) return;
  const wait = async (): Promise<void> => {
    for (let n = 0; n < 5; n += 1) await turn();
    meeting = undefined;
  };
  meeting ??= { over: wait(), came: 0 };
  const turns = stagger * (meeting.came += 1);
  await meeting.over;
  for (let n = 0; n < turns; n += 1) await undefined;
}

let places: Promise<Readonly<Record<'socket' | 'tcp', NetConnectOpts>>> | undefined;
let stop: () => Promise<void> = async () => undefined;
/** One listener of each kind for the whole campaign, each asking the deployment of the case that runs. */
async function listen(): NonNullable<typeof places> {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-fz-'));
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  const queue = new Proxy({} as Assembled['handle']['approvals'], {
    get: (_, name) => async (...asked: unknown[]) => {
      await meet();
      return (Reflect.get(world.queue, name) as (...asked: unknown[]) => unknown)(...asked);
    },
  });
  const authenticate = (authorization: string | undefined): Promise<Principal> => world.assembled.runtime.authenticate('approver', authorization);
  const start = (options: object) => startApproverListener({ queue, authenticate, options: { maxBodyBytes: LIMIT, ...options } });
  const [socket, tcp] = [await start({ socketPath: join(dir, 'a.sock') }), await start({ tcp: {} })];
  stop = async () => void (await Promise.all([socket.close(), tcp.close()]));
  return { socket: { path: (socket.address as { socketPath: string }).socketPath }, tcp: tcp.address as { host: string; port: number } };
}

/** What a client that left early gets. */
const NONE: Answer = { status: 0, headers: {}, body: '' };
interface Sent {
  readonly request: Request;
  readonly answer: Answer;
}
async function send(c: ApproverCase, s: State, ask: Ask): Promise<Sent> {
  const fill = (text: string): string =>
    text.replace(/\{([hdef])(\d)\}/g, (_, what: string, n: string) => {
      const hold = s.holds[Number(n) % s.holds.length]!;
      return what === 'h' ? hold.id : what === 'd' ? hold.digest : ((what === 'e' ? hold.executions.at(-1) : hold.executions[0]) ?? 'exe_none');
    });
  const who = c.people[ask.who]!;
  const token = Object.hasOwn(AUDIENCES, ask.auth) ? tokenOf(who, AUDIENCES[ask.auth as keyof typeof AUDIENCES]) : tokenOf(who, APPROVER, ask.auth === 'stranger' ? 'https://four.test.invalid' : who.issuer);
  const authorization = { bare: '', basic: `Basic ${token}`, cookie: '', junk: `Bearer ${TOKEN}` }[ask.auth as string] ?? `Bearer ${token}`;
  const target = fill(ask.target) || '/';
  const body = ask.method === 'GET' ? Buffer.alloc(0) : Buffer.concat([Buffer.alloc(ask.pad, 0x20), Buffer.from(fill(ask.body), 'latin1')]);
  const chunked = ask.chunked && body.length > 0;
  const short = ask.short && body.length > 0;
  const headers = {
    Host: ask.host, Origin: ask.origin, 'Content-Type': ask.type, Authorization: authorization, Cookie: ask.auth === 'cookie' ? `token=${token}` : '', Connection: 'close',
    ...(chunked ? { 'Transfer-Encoding': 'chunked' } : { 'Content-Length': `${body.length}` }),
  };
  const head = `${ask.method} ${target} HTTP/1.1\r\n${Object.entries(headers).filter(([, value]) => value !== '').map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`;
  const parts = [body.subarray(0, body.length >> 1), body.subarray(body.length >> 1)].filter((part) => part.length > 0);
  const framed = chunked ? [...parts.flatMap((part) => [Buffer.from(`${part.length.toString(16)}\r\n`), part, Buffer.from('\r\n')]), Buffer.from('0\r\n\r\n')] : [body];
  const bytes = Buffer.concat([Buffer.from(head, 'latin1'), ...framed]);
  // Node ends the connection at the first byte of a target it can't read, so that request goes in one piece.
  const at = target.startsWith('/') ? ask.cuts.filter((cut) => cut < head.length) : [];
  const { answers } = answersIn(await exchange((await (places ??= listen()))[c.via], short ? bytes.subarray(0, -1) : bytes, at, short));
  check(answers.length === 1 || (short && answers.length === 0), 'a request gets one answer', answers);
  const answer = answers[0] ?? NONE;
  const good = ask.auth === 'good' || ask.auth === 'list' ? who : undefined;
  check(!JSON.stringify(answer).includes(TOKEN), 'no answer holds a token', answer);
  return { request: { via: c.via, method: ask.method, target, host: ask.host, origin: ask.origin, type: ask.type, body, short, who: good }, answer };
}

function fits(answer: Answer, { status, body }: Outcome): boolean {
  if (answer.status !== status) return false;
  if (body === undefined) return answer.body === '';
  const value = JSON.parse(answer.body) as unknown;
  return typeof body === 'function' ? (body as (value: unknown) => boolean)(value) : isDeepStrictEqual(value, body);
}

/** The state after `sent`, when some order of the requests explains every answer. */
function explain(s: State, sent: readonly Sent[]): State | undefined {
  if (sent.length === 0) return s;
  for (const one of sent) {
    for (const outcome of expected(s, one.request).filter((o) => fits(one.answer, o))) {
      const end = explain(outcome.after, sent.filter((other) => other !== one));
      if (end !== undefined) return end;
    }
  }
  return undefined;
}

/** Sends them all at once, and checks what came back and what ran. */
async function together(c: ApproverCase, s: State, { together: asks, stagger: turns }: Extract<Step, { together: unknown }>): Promise<State> {
  stagger = asks.length > 1 ? turns : undefined;
  const sent = await Promise.all(asks.map((ask) => send(c, s, ask)));
  await world.assembled.gate.runsIdle();
  const after = explain(s, sent);
  const told = (): unknown => sent.map(({ request, answer }) => ({ request: { ...request, body: request.body.toString('latin1') }, answer, allowed: expected(s, request).map(({ status, body }) => [status, body ?? '']) }));
  check(after !== undefined, 'every answer is one the rules allow', after === undefined ? told() : undefined);
  const holds = after.holds.map((hold) => ({ ...hold, running: false, executions: world.ran.filter((run) => run.holdId === hold.id).map((run) => run.executionId!) }));
  const right = holds.every((hold) => hold.executions.length === hold.runs.length) && world.ran.every(({ holdId, tool, args }) => holds.some((hold) => hold.id === holdId && hold.tool === tool && isDeepStrictEqual(args, hold.args)));
  check(right, 'the tool ran once for each approval and re-dispatch, with the arguments held', { ran: world.ran, runs: holds.map((hold) => hold.runs) });
  return { ...after, holds };
}

/** Reads a list page by page, with another request after the first page. */
async function walk(c: ApproverCase, before: State, step: Extract<Step, { walk: string }>): Promise<State> {
  const who = c.people[step.who]!;
  const seen: string[] = [];
  let [s, next] = [before, ''];
  for (let page = 0; page === 0 || next !== ''; page += 1) {
    check(page <= before.holds.length, 'the pages of a list end', seen);
    const target = `/v0/${step.walk}?limit=${step.limit}${step.status !== '' && step.walk === 'holds' ? `&status=${step.status}` : ''}${next === '' ? '' : `&cursor=${encodeURIComponent(next)}`}`;
    const { request, answer } = await send(c, s, { ...plain, who: step.who, target });
    check(explain(s, [{ request, answer }]) !== undefined, 'a page is one the rules allow', { target, answer });
    const value = JSON.parse(answer.body) as { holds?: { holdId: string }[]; items?: { holdId: string }[]; next?: string };
    seen.push(...(value.holds ?? value.items ?? []).map((row) => row.holdId));
    next = value.next ?? '';
    if (page === 0) s = await together(c, s, { together: [step.between], stagger: 0 });
  }
  check(new Set(seen).size === seen.length, 'no hold is on two pages', seen);
  const all = (state: State): string[] => listed(state, step.walk, who, step.status || undefined).must.map((hold) => hold.id);
  check(all(before).filter((id) => all(s).includes(id)).every((id) => seen.includes(id)), 'a hold that was there all along is on a page', { seen, there: all(before) });
  return s;
}

async function runCase(c: ApproverCase): Promise<void> {
  world = await startWorld(c.callers);
  const holds: Hold[] = [];
  for (const [n, hold] of c.holds.entries()) holds.push(await makeHold(hold, n));
  let s: State = { holds, now: world.now(), gate: 'open', callers: c.callers, records: 0 };
  const open = (): void => {
    if (s.gate === 'late') world.move(10_000);
    if (s.gate === 'late') s = { ...s, gate: 'open' };
  };
  for (const step of c.steps) {
    if ('together' in step) s = await together(c, s, step);
    else if ('walk' in step) s = await walk(c, s, step);
    else if ('wait' in step) {
      open();
      world.move(step.wait);
      s = { ...s, now: s.now + step.wait };
    } else if (s.gate !== 'closing') {
      open();
      if (step.gate === 'closing') world.assembled.gate.startClosing();
      if (step.gate === 'late') {
        // The gate has read this time, so 10 s before it is late.
        await world.queue.list(await world.signIn(outsider(holds[0]!, 'lead'), 'approver'));
        world.move(-10_000);
      }
      s = { ...s, gate: step.gate };
    }
  }
  // What each hold came to, asked by someone the case knows nothing of; and one record for each decision and action.
  for (const hold of s.holds) {
    const who = outsider(hold, hold.roles[0]!);
    const view = await world.queue.get(await world.signIn(who, 'approver'), hold.id);
    check(view?.status === (mayDecide(s, who, hold) ? hold.status : undefined), 'each hold stands where the decisions put it', { view, hold });
  }
  let records = 0;
  for await (const [, entry] of world.store.scan('evidence/')) if (['approval', 'dead_letter'].includes((entry.value as { phase?: string }).phase ?? '')) records += 1;
  check(records === s.records, 'every decision and action is recorded once, refused ones too', { records, expected: s.records });
  await world.assembled.handle.destroy();
}

export const approver = {
  /** Text that no log line may hold. */
  secrets: [TOKEN, '-canary'],
  generate,
  run: runCase,
  close: (): Promise<void> => stop(),
};
