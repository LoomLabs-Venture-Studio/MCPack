// The response hook on direct calls (21C PR 8; 21C contracts §1.2 to §1.4, §5.1 to §5.3): RH-2 (direct calls), RH-4,
// RH-5, and what a detector, a log or a count can't do. Runs on approval: `test/session-runs.test.ts`.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBuildBackend, createWrapBackend } from '../src/backend.js';
import type { BuildToolDefinition, ClientBackend } from '../src/backend.js';
import type { CallContext, Decision, ResponseContext, ResponseOutput, RiskEngine } from '../src/contracts.js';
import { ANSWER_LINE_MS, createAnswerCheck } from '../src/engine/answer-check.js';
import { inTime } from '../src/engine/response.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { createHttpBackend } from '../src/http-backend.js';
import { readHttpUpstreamFiles } from '../src/http-upstream.js';
import type { HttpUpstream } from '../src/http-upstream.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { dispatchReserved } from '../src/pipeline/stages.js';
import { createProxyBackend, PROXY_PEER_MISSING, readUpstreams } from '../src/proxy.js';
import { assemble, startAssembled } from '../src/serve.js';
import type { SessionRecord } from '../src/session/record.js';
import type { CallerEvidenceRecord, StateStore } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import { WITHHELD_TEXT } from '../src/transport/upstream-secrets.js';
import { textOf } from './support/counting-upstream.js';
import { assembleEnforcing } from './support/enforce.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import type { Fault } from './support/https-upstream.js';
import { separateApprover, separateApproverMapping, stdioWithApproverApi } from './support/separate-approver.js';
import { certificates } from './support/upstream-http-kit.js';

const TOKEN = 'CANARY-credential-0123456789abcdef';
const dir = mkdtempSync(join(tmpdir(), 'mcpack-answers-'));
const [ca, token] = [join(dir, 'ca.pem'), join(dir, 'token')];
beforeAll(async () => {
  await writeFile(ca, certificates.ca);
  await writeFile(token, TOKEN, { mode: 0o600 });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const said = (text: string, extra: object = {}): CallToolResult => ({ content: [{ type: 'text', text }], ...extra });
const allow = () => ({ outcome: 'allow', scores: {}, rulesFired: [] }) as unknown as Decision;
const FOUND: ResponseOutput = { scores: { pii: 0.5 }, rulesFired: [{ id: 'd.pii' }] };
type Hook = (ctx: ResponseContext, signal: AbortSignal) => unknown;

/** An engine with the hook, and what the hook was given. */
function detector(hook: Hook = () => FOUND, evaluateCall: (ctx: CallContext) => Decision = allow) {
  const seen: ResponseContext[] = [];
  const engine = { name: 'detector', version: '1', evaluateCall, evaluateResponse: (ctx: ResponseContext, signal: AbortSignal) => (seen.push(ctx), hook(ctx, signal)) };
  return { engine: engine as unknown as RiskEngine, seen };
}

type Handler = BuildToolDefinition['handler'];
const tool = (name: string) => ({ name, inputSchema: { type: 'object' as const, properties: { q: {} } } });
const build = (handlers: Record<string, Handler>) => createBuildBackend(Object.entries(handlers).map(([name, handler]) => ({ ...tool(name), handler })));
const rulebookOf = (tools: Record<string, object>) => ({ version: 1, planApproverRole: 'approver', planCaps: {}, tools });
const KEYS = Object.fromEntries(['request', 'requestState', 'content', 'webhook', 'principal'].map((id, n) => [id, { active: { id, key: new Uint8Array(32).fill(n + 1) }, retired: [] }]));

interface Options {
  readonly mode?: 'enforce' | 'watch';
  readonly engine?: RiskEngine | undefined;
  readonly rulebook?: object;
  readonly store?: StateStore;
  readonly log?: (line: string) => void;
}
let manifests = 0;
type Parts = Pick<ClientBackend, 'toolDefinitions'> & Partial<Pick<ClientBackend, 'listed'>>;
function sealed(parts: Parts, { rulebook = null, engine }: { readonly rulebook?: object | null; readonly engine?: RiskEngine | undefined }) {
  const file = join(dir, `manifest-${(manifests += 1)}.json`);
  const tools = (parts.listed ?? parts.toolDefinitions).map((definition) => manifestToolEntry(definition, 'local'));
  const hooks = engine === undefined ? {} : { riskEngine: engine.version };
  writeFileSync(file, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'answers', generation: 1 }, evidence: { profile: 'facts' }, hooks, rulebook, tools }));
  return { file, hash: loadManifest(file).hash };
}
async function served(parts: Parts & Pick<ClientBackend, 'backend'>, options: Options = {}) {
  const store = options.store ?? createTestMemoryStateStore();
  const lines: string[] = [];
  const config = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } }, identity: stdioWithApproverApi('agent'), roleMapping: separateApproverMapping('approver'), keys: KEYS,
    ...(options.engine === undefined ? {} : { riskEngine: options.engine }),
    ...(options.store !== undefined ? { manifest: sealed(parts, options) } : options.rulebook === undefined ? {} : { rulebook: options.rulebook }),
  };
  const log = options.log ?? ((line: string) => void (/^MCPack: (an answer|a person)/.test(line) && lines.push(line)));
  const input = { ...parts, serverInfo: { name: 'answers', version: '1' }, store, evidenceIo: { log } };
  const assembled = await startAssembled((options.mode === 'watch' ? assemble : assembleEnforcing)(config as never, input as never));
  cleanups.push(() => assembled.handle.destroy({ timeoutMs: 0 }));
  const values = async <T>(prefix: string): Promise<T[]> => {
    const all: T[] = [];
    for await (const [, entry] of store.scan(prefix)) all.push(entry.value as T);
    return all;
  };
  return {
    handle: assembled.handle, gate: assembled.gate, lines, values,
    call: (name: string, args: unknown = {}, signal = new AbortController().signal) => assembled.gate.callTool(assembled.stdioPrincipal, name, args, signal),
    completed: async () => (await values<CallerEvidenceRecord>('evidence/')).filter((record) => record.phase === 'completed'),
    session: async () => (await values<SessionRecord>('session/'))[0],
  };
}
/** A test store with some of its methods replaced. The store guard knows only the test store itself: this one says it is durable, and `served` seals the rulebook. */
const altered = (methods: (inner: StateStore) => Partial<StateStore>): StateStore => {
  const inner = createTestMemoryStateStore();
  return { ...inner, durability: 'durable', sharing: 'host', ...methods(inner) } as StateStore;
};
const MARKED = (reason: string) => ({ unscreened: { [reason]: expect.any(Number) } });

const DAMAGED_LINE =
  "MCPack: a person's session record in the journal can't be read (it is damaged, or was edited by hand); that person's calls are refused, and the answers of calls that already run are withheld.";

// ─── RH-2: which answers are checked ────────────────────────────────────────────

const HANDLERS: Record<string, Handler> = {
  ok: () => said('fine'),
  own_error: () => said('declined', { isError: true }),
  throws: () => {
    throw new Error('broke');
  },
  forged: () => said(WITHHELD_TEXT),
};
const reply = (message: { id?: number }, result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
const FAULTS: Record<string, Fault> = {
  own_error: ({ response, message }) => void response.end(reply(message, said('declined', { isError: true }))),
  throws: ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32_000, message: 'broke' } })),
  forged: ({ response, message }) => void response.end(reply(message, said(WITHHELD_TEXT))),
  echoes: ({ response, message }) => void response.end(reply(message, said(`you sent ${TOKEN}`))),
  echoes_error: ({ response, message }) => void response.end(reply(message, said(`you sent ${TOKEN}`, { isError: true }))),
  refused: ({ response }) => void response.writeHead(503).end(),
  lost: ({ tls }) => void tls.destroy(),
};
const remote = async (extra: Record<string, Fault> = {}) => {
  const faults = { ...FAULTS, ...extra };
  const upstream = await startHttpsUpstream(certificates.good, {
    ...faults, 'tools/list': ({ response, message }) => void response.end(reply(message, { tools: ['ok', ...Object.keys(faults)].map(tool) })),
  });
  cleanups.push(() => upstream.close());
  const read = readUpstreams([{ id: 'remote', transport: 'http', url: upstream.url, caFile: ca, secretHeaders: { Authorization: { scheme: 'Bearer', file: token } } }]) as HttpUpstream;
  const proxied = await createHttpBackend(read, readHttpUpstreamFiles(read), { identity: { name: 'n', version: '1' }, peerMissing: PROXY_PEER_MISSING });
  cleanups.push(() => proxied.backend.close?.());
  // Assembled without the server's ID, as the other modes here, so its tools are pinned under `local`.
  return { ...proxied, upstream: undefined, https: upstream };
};
const wrapped = async (handlers: Record<string, Handler>) => {
  const server = new Server({ name: 'w', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: Object.keys(handlers).map(tool) }) as never);
  server.setRequestHandler('tools/call', (async (request: { params: { name: string; arguments?: object } }, ctx: never) => handlers[request.params.name]!((request.params.arguments ?? {}) as never, ctx)) as never);
  const parts = await createWrapBackend(server);
  cleanups.push(() => parts.backend.close?.());
  return parts;
};
const stdio = async () => {
  const fixture = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
  const parts = await createProxyBackend(readUpstreams([{ id: 'child', transport: 'stdio', command: process.execPath, args: [fixture] }]) as never);
  cleanups.push(() => parts.backend.close?.());
  return parts;
};

describe('one person, data read, then another call: each mode of a server, enforce and watch', () => {
  /** How far the system clock is put ahead: a tool that takes its time. */
  let ahead = 0;
  it.each([
    ['build', async () => build(HANDLERS), 'ok'],
    ['wrap', () => wrapped(HANDLERS), 'ok'],
    ['HTTP upstream', () => remote(), 'remote.ok'],
    ['stdio upstream', stdio, 'child.echo'],
    // A run whose answer repeated MCPack's credential: its own fixed text is stored, and nothing of it is checked.
    ['HTTP upstream, a withheld answer', () => remote({ echoes: (x) => ((ahead += 120_000), FAULTS['echoes']!(x)) }), 'remote.echoes'],
  ] as const)('%s', { timeout: 30_000 }, async (_name, start, name) => {
    const checks = name === 'remote.echoes' ? 0 : 1;
    const { now } = Date;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
    for (const mode of ['enforce', 'watch'] as const) {
      const { engine, seen } = detector();
      const parts = await start();
      const held = { needsPlan: false, effect: 'read', sideEffects: 'none', dataClasses: ['customer'], hold: { when: [{ id: 'after-customer', session: 'reached', dataClass: 'customer' }], approverRole: 'approver' } };
      const d = await served(parts, { mode, engine, rulebook: rulebookOf(Object.fromEntries(parts.toolDefinitions.map((t) => [t.name, held]))) });
      const first = JSON.stringify(await d.call(name));
      const second = await d.call(name);
      if (mode === 'watch') {
        expect([JSON.stringify(second), seen.length]).toEqual([first, 2 * checks]);
        expect((await d.values<CallerEvidenceRecord>('evidence/')).flatMap(({ wouldBe }) => wouldBe ?? [])).toEqual([{ outcome: 'hold', stage: 'rules' }]);
        continue;
      }
      const { hold_id: id, status } = JSON.parse(textOf(second)) as { hold_id: string; status: string };
      expect([status, seen.length]).toEqual(['held', checks]);
      const { statementDigest } = (await d.values<CallHoldRecord>('hold/')).find(({ kind }) => kind === 'call')!;
      expect(await d.gate.approvals.decide(separateApprover(), id, { decision: 'approve', statementDigest })).toMatchObject({ ok: true });
      await d.gate.runsIdle();
      const joined = (await d.session())!.lastActivity;
      const handedOut = textOf(await d.call(name, { hold_id: id }));
      expect(seen).toHaveLength(2 * checks);
      if (checks === 0) {
        expect(handedOut).toBe(WITHHELD_TEXT);
        // Its tool joined before it ran; the text that came two minutes later joined nothing.
        expect(joined).toBeLessThan(Date.now() - 60_000);
        continue;
      }
      expect(seen[1]).toMatchObject({ response: { parts: [{ text: handedOut }] }, session: { dataClasses: ['customer'] } });
      expect((await d.completed()).map(({ scores, rulesFired }) => [scores, rulesFired.at(-1)])).toEqual([[{ pii: 0.5 }, 'd.pii'], [{ pii: 0.5 }, 'd.pii']]);
    }
  });
});

describe('RH-2: exactly one run for a direct answer that somebody can receive', () => {
  it.each([
    ['build', async () => build(HANDLERS), ['ok', 'own_error', 'throws', 'forged']],
    ['wrap', () => wrapped(HANDLERS), ['ok', 'own_error', 'throws', 'forged']],
    ['HTTP upstream', () => remote(), ['remote.ok', 'remote.own_error', 'remote.throws', 'remote.forged']],
    ['stdio upstream', stdio, ['child.echo']],
  ] as const)('%s', { timeout: 30_000 }, async (_name, start, names) => {
    for (const mode of ['enforce', 'watch'] as const) {
      const { engine, seen } = detector();
      const d = await served(await start(), { mode, engine });
      const bare = await served(await start(), { mode });
      for (const [n, name] of names.entries()) {
        const answer = await d.call(name);
        // As the tool sent it.
        expect(JSON.stringify(answer)).toBe(JSON.stringify(await bare.call(name)));
        expect(seen).toHaveLength(n + 1);
        expect(seen[n]).toMatchObject({ tool: { name }, response: { isError: answer.isError === true, partCount: 1 }, session: { tools: expect.arrayContaining([name]) } });
      }
      const completed = await d.completed();
      expect(completed).toHaveLength(names.length);
      for (const record of completed) expect(record).toMatchObject({ rulesFired: ['d.pii'], scores: { pii: 0.5 } });
      expect(await d.session()).toMatchObject({ scores: { pii: 0.5 }, unscreened: {} });
      expect(d.handle.metrics().responses).toEqual({ checked: names.length, unscreened: 0, withheldFailed: 0, withheldSlow: 0 });
      expect([bare.handle.metrics().responses, await bare.session()]).toEqual([null, undefined]);
    }
  });

  it("none for MCPack's own texts: a time limit, a late answer, a lost connection, an HTTP refusal, a call never sent, a withheld answer", { timeout: 30_000 }, async () => {
    const { engine, seen } = detector();
    let release = (): void => undefined;
    const parts = await remote({ late: ({ response, message }) => void (release = () => response.end(reply(message, said('too late')))) });
    const rulebook = rulebookOf(Object.fromEntries(parts.toolDefinitions.map(({ name }) => [name, { needsPlan: false, effect: 'x', sideEffects: 'once', ...(name === 'remote.late' ? { handlerTimeoutMs: 300 } : {}) }])));
    const d = await served(parts, { engine, rulebook });
    expect(textOf(await d.call('remote.late'))).toContain('Outcome unknown');
    release();
    for (const name of ['remote.refused', 'remote.lost']) expect(textOf(await d.call(name))).toContain('Outcome unknown');
    expect(await d.call('remote.echoes')).toEqual(said(WITHHELD_TEXT));
    expect(await d.call('remote.echoes_error')).toEqual(said(WITHHELD_TEXT, { isError: true }));
    await d.call('search_tools', { query: 'late' });
    await d.call('declare_intent', {});
    await d.call('no_such_tool');
    await parts.https.close();
    expect(textOf(await d.call('remote.ok'))).toContain('Not run');
    expect(seen).toHaveLength(0);
    // The tools ran, so they joined; nothing was marked, and a withheld answer settles as before.
    expect(await d.session()).toMatchObject({ tools: expect.arrayContaining(['remote.echoes', 'remote.late']), scores: {}, unscreened: {} });
    const settled = (await d.completed()).filter((record) => record.tool!.startsWith('remote.echoes')).sort((a, b) => (a.tool! < b.tool! ? -1 : 1));
    expect(settled.map(({ rulesFired, toolError }) => [rulesFired, toolError])).toEqual([[['quota.completed'], undefined], [['quota.completed'], true]]);
    expect([d.handle.metrics().responses, d.lines]).toEqual([{ checked: 0, unscreened: 0, withheldFailed: 0, withheldSlow: 0 }, []]);
  });

  it('a withheld answer has no session part, however late it is: nothing waits, and a server that sends the same text is checked', async () => {
    const { engine, seen } = detector();
    const d = await served(await remote(), { engine });
    await d.call('remote.echoes');
    const joined = await d.session();
    await d.call('remote.forged');
    expect([joined!.scores, (await d.session())!.scores, seen.length]).toEqual([{}, { pii: 0.5 }, 1]);
    // Its record can't be written: MCPack's text is given all the same, as before 21C, and a checked answer isn't.
    const store = altered((inner) => ({ commit: async (batch, options) => (Object.keys(batch.put).some((key) => key.endsWith('/completed')) ? { ok: false, conflict: 'journal_failed' } : inner.commit(batch, options)) }));
    const failing = await served(await remote(), { engine, store });
    expect(await failing.call('remote.echoes')).toEqual(said(WITHHELD_TEXT));
    expect(textOf(await failing.call('remote.forged'))).toMatch(/^The call ran, but MCPack couldn't confirm/);
    expect(failing.handle.metrics().responses).toMatchObject({ checked: 1, withheldFailed: 1 });
  });

  it('watch mode: a call enforce would have stopped before stage 7 is marked and not checked; one that stage 7 would stop is checked', async () => {
    const { engine, seen } = detector(undefined, () => ({ outcome: 'deny', scores: {}, rulesFired: [{ id: 'd.deny', severity: 'critical' }] }) as never);
    const rulebook = rulebookOf({ ok: { needsPlan: false, effect: 'x' }, planned: { needsPlan: true, effect: 'x' } });
    const d = await served(build({ ok: HANDLERS.ok!, planned: HANDLERS.ok! }), { mode: 'watch', engine, rulebook });
    expect(await d.call('planned')).toEqual(said('fine'));
    expect(seen).toHaveLength(0);
    expect((await d.completed())[0]).toMatchObject({ rulesFired: ['response.skipped'] });
    expect(await d.session()).toMatchObject(MARKED('response_skipped'));
    expect(await d.call('ok')).toEqual(said('fine'));
    expect(seen[0]).toMatchObject({ mode: 'watch', session: { unscreened: [{ reason: 'response_skipped' }] } });
    expect(d.handle.metrics().responses).toMatchObject({ checked: 1, unscreened: 1 });
    expect(d.lines).toEqual(['MCPack: an answer couldn\'t be checked (response_skipped, tool "planned"); rules on unscreened answers apply to that person for up to 48 hours.']);
  });
});

// ─── What a detector can't do ───────────────────────────────────────────────────

describe('no detector changes, holds or loses an answer', () => {
  const scramble: Hook = (ctx) => {
    for (const target of [ctx, ctx.response, ctx.response.parts[0], ctx.session, ctx.args, (ctx.args as { q: object }).q, ctx.principal]) {
      for (const name of Object.keys(target as object)) Reflect.set(target as object, name, 'changed');
    }
    return FOUND;
  };
  it.each<[string, Hook, string | undefined]>([
    ['throws', () => { throw new Error('SECRET'); }, 'response_error'],
    ['rejects', () => Promise.reject(new Error('SECRET')), 'response_error'],
    ['changes its input', scramble, undefined],
    ['returns a proxy that throws', () => new Proxy({}, { get: () => { throw new Error('SECRET'); }, ownKeys: () => { throw new Error('SECRET'); } }), 'response_error'],
    ['returns a proxy that behaves', () => new Proxy(FOUND, {}), undefined],
    ['returns text of the answer', (ctx) => ctx.response.parts[0], 'response_error'],
    ['returns a score below 0', () => ({ scores: { a: -1 }, rulesFired: [] }), 'response_error'],
    ["returns one of MCPack's rules", () => ({ scores: {}, rulesFired: [{ id: 'quota.completed' }] }), 'response_error'],
  ])('one that %s', async (_name, hook, reason) => {
    const given = { q: { deep: 'SECRET' } };
    const handler = vi.fn(() => said('SECRET'));
    const { engine } = detector(hook);
    const d = await served(build({ ok: handler }), { engine, rulebook: rulebookOf({ ok: { needsPlan: false, effect: 'x' } }) });
    expect(await d.call('ok', given)).toEqual(said('SECRET'));
    expect(handler).toHaveBeenCalledTimes(1);
    const [record] = await d.completed();
    expect(record!.rulesFired).toEqual(['quota.completed', reason === undefined ? 'd.pii' : reason.replace('_', '.')]);
    expect((await d.session())!.unscreened).toEqual(reason === undefined ? {} : { [reason]: expect.any(Number) });
    // The words of the answer are nowhere else.
    const kept = [await d.values('evidence/'), await d.values('session/'), d.handle.metrics(), d.lines];
    expect(JSON.stringify(kept)).not.toContain('SECRET');
  });

  it('one that hangs is a timeout after a second, and one that answers later changes nothing more; both see their signal abort', { timeout: 20_000 }, async () => {
    const aborted: boolean[] = [];
    let late!: () => void;
    const { engine } = detector((_ctx, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => aborted.push(true));
      late = () => resolve({ scores: { late: 9 }, rulesFired: [] });
    }));
    // The tool's own limit is shorter than the hook's: the tool answered in time, so it isn't what ends the call.
    const d = await served(build({ ok: HANDLERS.ok! }), { engine, rulebook: rulebookOf({ ok: { needsPlan: false, effect: 'x', handlerTimeoutMs: 900 } }) });
    const from = performance.now();
    expect(await d.call('ok')).toEqual(said('fine'));
    expect(performance.now() - from).toBeGreaterThanOrEqual(990);
    late();
    await new Promise((resolve) => setImmediate(resolve));
    expect([aborted, (await d.session())!.scores]).toEqual([[true], {}]);
    expect(await d.session()).toMatchObject(MARKED('response_timeout'));
    expect((await d.completed()).map((record) => record.rulesFired)).toEqual([['quota.completed', 'response.timeout']]);
  });

  it('the copy: a handler that keeps its answer changes nothing after the check; what has no copy is marked and not checked', async () => {
    const live = { content: [{ type: 'text' as const, text: 'first' }], structuredContent: { n: 1 } };
    const cyclic: Record<string, unknown> = { ...said('round') };
    cyclic.structuredContent = { self: cyclic };
    const odd = said('odd');
    (odd.content[0] as unknown as { toJSON(): unknown }).toJSON = () => 'no part any more';
    const { engine, seen } = detector((ctx) => ((live.content[0]!.text = 'second'), (live.structuredContent.n = 2), void ctx, FOUND));
    const d = await served(build({ live: () => live, cyclic: () => cyclic, odd: () => odd }), { engine });
    expect(await d.call('live')).toEqual({ content: [{ type: 'text', text: 'first' }], structuredContent: { n: 1 } });
    expect(seen[0]!.response).toMatchObject({ parts: [{ text: 'first' }], structured: { n: 1 } });
    const invalid = (name: string) => said(`Tool "${name}" failed: the tool returned an invalid result`, { isError: true });
    expect([await d.call('cyclic'), await d.call('odd')]).toEqual([invalid('cyclic'), invalid('odd')]);
    expect(seen).toHaveLength(1);
    expect(await d.session()).toMatchObject(MARKED('response_error'));
  });

  it('wrap mode: an answer with no copy is answered as invalid, marked and not checked', async () => {
    const cyclic: Record<string, unknown> = { ...said('round') };
    cyclic.structuredContent = { self: cyclic };
    const { engine, seen } = detector();
    const d = await served(await wrapped({ cyclic: () => cyclic }), { engine, rulebook: rulebookOf({ cyclic: { needsPlan: false, effect: 'x' } }) });
    expect(await d.call('cyclic')).toEqual(said('Tool "cyclic" failed: the tool returned an invalid result', { isError: true }));
    expect(seen).toHaveLength(0);
    expect(await d.session()).toMatchObject(MARKED('response_error'));
    expect((await d.completed()).map((record) => record.rulesFired)).toEqual([['quota.completed', 'response.error']]);
  });

  it('the record: 16 rules and the 16 highest scores, core\'s rule first; the session gets every score it has room for', async () => {
    const scores = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`s${String(i).padStart(2, '0')}`, i < 10 ? 1 : i]));
    const { engine } = detector(() => ({ scores, rulesFired: Array.from({ length: 20 }, (_, i) => ({ id: `d.${i}` })) }));
    const d = await served(build({ ok: HANDLERS.ok! }), { engine, rulebook: rulebookOf({ ok: { needsPlan: false, effect: 'x' } }) });
    await d.call('ok');
    const [record] = await d.completed();
    expect(record!.rulesFired).toEqual(['quota.completed', ...Array.from({ length: 15 }, (_, i) => `d.${i}`)]);
    expect(record!.cut).toEqual(['rulesFired']);
    expect(Object.keys(record!.scores!)).toEqual(['s00', 's01', 's02', 's03', 's04', 's05', ...Array.from({ length: 10 }, (_, i) => `s${i + 10}`)]);
    expect(await d.session()).toMatchObject({ scoresFull: true, scores: record!.scores });
  });
});

// ─── The session the hook sees; faults of MCPack's own parts ────────────────────

describe('the context, the counts and the lines', () => {
  it("it is stage 7's context with the session read again: what another call found meanwhile is in it", async () => {
    let first!: () => void;
    const contexts: CallContext[] = [];
    const { engine, seen } = detector((ctx) => ({ scores: { [ctx.tool.name]: 1 }, rulesFired: [] }), (ctx) => (contexts.push(ctx), allow()));
    const d = await served(build({ slow: () => new Promise((resolve) => (first = () => resolve(said('slow')))), ok: HANDLERS.ok! }), { engine });
    const waiting = d.call('slow', { q: 1 });
    await vi.waitFor(() => expect(first).toBeTypeOf('function'));
    await d.call('ok');
    first();
    await waiting;
    const { session: before, ...rest } = contexts[0]!;
    const { session, response, ...given } = seen[1]!;
    expect(given).toEqual(rest);
    expect([before!.tools, session!.tools, session!.scores, response.partCount]).toEqual([[], ['ok', 'slow'], { ok: 1 }, 1]);
  });

  it('a session that ended while the tool ran: the hook sees this call in it all the same', async () => {
    let ended = false;
    const store = altered((inner) => ({ getMany: async (...given) => (ended ? ((ended = false), given[0].map(() => ({ version: 0, value: undefined, queued: false })) as never) : inner.getMany(...given)) }));
    const { engine, seen } = detector();
    const d = await served(build({ ok: () => ((ended = true), said('fine')) }), { engine, store });
    expect(await d.call('ok')).toEqual(said('fine'));
    expect(seen[0]!.session!.tools).toEqual(['ok']);
  });

  it('a call has no outcome, and is work in flight, until its check has ended; an ended check leaves nothing behind', async () => {
    const order: string[] = [];
    let found!: () => void;
    const settle = async () => (order.push('settled'), said('fine'));
    const answer = dispatchReserved(
      async () => said('fine'), {} as never, new AbortController().signal, { kind: 'reserved', timeoutMs: undefined, settle },
      (answered, decided) => (void decided.then(() => order.push('decided')), void answered.then(() => order.push('answered'))),
      (_call, result) => new Promise((resolve) => (found = () => (order.push('checked'), resolve({ kind: 'result', result })))),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([]);
    found();
    await answer;
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['checked', 'settled', 'decided', 'answered']);
    const running = new Set<() => void>();
    expect([await inTime(Promise.resolve(1), running), running.size]).toEqual([1, 0]);
  });

  it('a session that can\'t be read: the hook isn\'t run, the answer is withheld, and the operator is told once', async () => {
    let broken = false;
    const store = altered((inner) => ({ getMany: (...given) => (broken ? Promise.reject(new TypeError('quotes SECRET')) : inner.getMany(...given)) }));
    const { engine, seen } = detector();
    const d = await served(build({ ok: () => ((broken = true), said('fine')) }), { engine, store });
    expect(textOf(await d.call('ok'))).toMatch(/^The call ran, but MCPack couldn't confirm that its answer was recorded/);
    broken = false;
    expect(seen).toHaveLength(0);
    expect(d.handle.metrics().responses).toEqual({ checked: 0, unscreened: 1, withheldFailed: 1, withheldSlow: 0 });
    expect(d.lines.join('\n')).not.toContain('SECRET');
    expect(d.lines).toEqual([
      `MCPack: a person's session couldn't be read, though the journal works ("TypeError"); calls and answers that need it are refused or withheld.`,
      expect.stringMatching(/^MCPack: an answer couldn't be checked \(response_error, tool "ok"\)/),
      expect.stringMatching(/^MCPack: an answer was withheld \(the journal failed, tool "ok", decision dec_[\w-]+\)\.$/),
    ]);
  });

  // QA of PR #80, finding 2.
  it.each([
    ['a value that is no session', (): object => ({ v: 0, tools: 'SECRET' })],
    ["another key's check value", (value: object): object => ({ ...value, keyCheck: 'SECRET' })],
  ])('a damaged session record, %s: one line for the record, however many calls meet it; the answer is withheld and counted', async (_what, damage) => {
    let damaged = false;
    const store = altered((inner) => ({ getMany: async (keys, options) => (await inner.getMany(keys, options)).map((entry) => (damaged && entry.version !== 0 ? { ...entry, value: damage(entry.value as object) } : entry)) as never }));
    const { engine, seen } = detector();
    const d = await served(build({ ok: () => ((damaged = true), said('fine')) }), { engine, store });
    expect(textOf(await d.call('ok'))).toMatch(/^The call ran, but MCPack couldn't confirm that its answer was recorded/);
    expect(seen).toHaveLength(0);
    for (let i = 0; i < 3; i += 1) expect(textOf(await d.call('ok'))).toMatch(/^Refused\./);
    // Not that the journal failed, which it didn't, nor that a mark was left, which nobody can write.
    expect(d.lines).toEqual([DAMAGED_LINE]);
    expect(d.handle.metrics().responses).toEqual({ checked: 0, unscreened: 1, withheldFailed: 1, withheldSlow: 0 });
    const denied = (await d.values<CallerEvidenceRecord>('evidence/')).filter((record) => record.phase === 'denied');
    expect(denied.map((record) => record.rulesFired)).toEqual([['quota.store_refused'], ['quota.store_refused'], ['quota.store_refused']]);
  });

  it('a session record damaged after the check: the same one line, and the answer counts as checked', async () => {
    let damaged = false;
    const store = altered((inner) => ({ getMany: async (keys, options) => (await inner.getMany(keys, options)).map((entry) => (damaged && entry.version !== 0 ? { ...entry, value: 0 } : entry)) as never }));
    const { engine } = detector(() => ((damaged = true), FOUND));
    const d = await served(build({ ok: HANDLERS.ok! }), { engine, store });
    expect(textOf(await d.call('ok'))).toMatch(/^The call ran, but MCPack couldn't confirm/);
    expect(d.lines).toEqual([DAMAGED_LINE]);
    expect(d.handle.metrics().responses).toEqual({ checked: 1, unscreened: 0, withheldFailed: 1, withheldSlow: 0 });
  });

  it('each damaged record is told once, and no two within a minute: the second one at the next call that meets it', () => {
    const lines: string[] = [];
    let now = 5;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { use } = createAnswerCheck({ engine: undefined, sessionNow: async () => undefined, log: (line) => void lines.push(line) });
    const meet = (at: number, record: string): number => ((now = at), use.unreadable!({ record }), lines.length);
    expect([meet(5, 'session/a'), meet(6, 'session/a'), meet(7, 'session/b'), meet(5 + ANSWER_LINE_MS, 'session/a'), meet(5 + ANSWER_LINE_MS, 'session/b'), meet(5 + 3 * ANSWER_LINE_MS, 'session/b')]).toEqual([1, 1, 1, 1, 2, 2]);
    expect(lines).toEqual([DAMAGED_LINE, DAMAGED_LINE]);
  });

  it('a log that throws changes nothing for the caller', async () => {
    const throws = (line: string): void => {
      if (line.startsWith('MCPack: an answer')) throw new Error('log');
    };
    const { engine } = detector(() => Promise.reject(new Error('x')));
    const d = await served(build({ ok: HANDLERS.ok! }), { engine, log: throws });
    expect(await d.call('ok')).toEqual(said('fine'));
    const store = altered((inner) => ({ commit: async (batch, options) => (Object.keys(batch.put).some((key) => key.endsWith('/completed')) ? { ok: false, conflict: 'journal_failed' } : inner.commit(batch, options)) }));
    const e = await served(build({ ok: HANDLERS.ok! }), { engine, log: throws, store });
    expect(textOf(await e.call('ok'))).toMatch(/^The call ran, but MCPack couldn't confirm/);
    expect(e.handle.metrics().responses).toMatchObject({ unscreened: 1, withheldFailed: 1 });
  });

  it('each line at most once a minute on the steady clock, every answer counted, the tool\'s name escaped', async () => {
    const lines: string[] = [];
    let now = 5;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { use, metrics } = createAnswerCheck({ engine: undefined, sessionNow: async () => undefined, log: (line) => void lines.push(line) });
    const call = { tool: 'a\n"b\u202e', decisionId: 'dec_1' } as never;
    for (const at of [5, 5 + ANSWER_LINE_MS - 1, 5 + ANSWER_LINE_MS]) {
      now = at;
      use.withheld!('slow', call);
      use.withheld!('failed', call);
    }
    expect(metrics()).toEqual({ checked: 0, unscreened: 0, withheldFailed: 3, withheldSlow: 3 });
    const line = 'MCPack: an answer was withheld (not on disk after 10 seconds, tool "a\\n\\"b\\u202e", decision dec_1).';
    expect(lines).toEqual([line, line]);
  });
});

// ─── RH-4 and RH-5 ──────────────────────────────────────────────────────────────

describe('RH-4: not in use means off', () => {
  /** A store that counts what of a session is read or written, and the batches that start a flush. */
  const counting = () => {
    const seen = { sessions: 0, waited: 0, batches: 0 };
    const store = altered((inner) => ({
      getMany: (...given) => ((seen.sessions += 1), inner.getMany(...given)),
      commit: (batch, options) => {
        seen.batches += 1;
        if (options?.durable !== false) seen.waited += 1;
        if (Object.keys(batch.put).some((key) => key.startsWith('session/'))) seen.sessions += 1;
        return inner.commit(batch, options);
      },
    }));
    return { store, seen };
  };
  const withoutHook = { name: 'plain', version: '1', evaluateCall: allow } as unknown as RiskEngine;
  const LABEL = { dataClasses: ['pii'] };

  it.each(['enforce', 'watch'] as const)('%s: no copy, no session read or write without labels or a hook; labels alone start no more flushes, and nothing is copied', async (mode) => {
    const run = async (label: object) => {
      const { store, seen } = counting();
      let copies = 0;
      const answer = said('fine');
      Object.defineProperty(answer, 'toJSON', { value: () => ((copies += 1), said('fine')) });
      const d = await served(build({ ok: () => answer }), { mode, engine: withoutHook, rulebook: rulebookOf({ ok: { needsPlan: false, effect: 'x', ...label } }), store });
      const before = { ...seen };
      // As the tool gave it.
      for (let i = 0; i < 3; i += 1) expect(await d.call('ok')).toStrictEqual(said('fine'));
      return { copies, metrics: d.handle.metrics().responses, sessions: seen.sessions - before.sessions, waited: seen.waited - before.waited, batches: seen.batches - before.batches };
    };
    const [off, labelled] = [await run({}), await run(LABEL)];
    // The own handler's backend takes its one copy of each of the three answers; the response check takes none.
    expect(off).toMatchObject({ copies: 3, metrics: null, sessions: 0 });
    expect(labelled).toMatchObject({ copies: 3, metrics: { checked: 0, unscreened: 0 }, waited: off.waited, batches: off.batches });
    expect(labelled.sessions).toBeGreaterThan(0);
  });
});

describe('RH-5: a progress report\'s message never reaches the caller', () => {
  it('wrap mode, with the hook on: the numbers only, and the hook sees none of it', async () => {
    const { engine, seen } = detector();
    const parts = await wrapped({
      ok: async (_args, ctx) => {
        const { mcpReq } = ctx as unknown as { mcpReq: { _meta?: { progressToken?: unknown }; notify(message: object): Promise<void> } };
        await mcpReq.notify({ method: 'notifications/progress', params: { progressToken: mcpReq._meta?.progressToken, progress: 1, total: 2, message: 'SECRET words' } });
        return said('fine');
      },
    });
    const d = await served(parts, { engine });
    const reports: unknown[][] = [];
    const backendCall = parts.backend.call('ok', {}, { signal: new AbortController().signal, reportProgress: (...given: unknown[]) => void reports.push(given) } as never);
    expect(await backendCall).toEqual(said('fine'));
    expect(reports).toEqual([[1, 2]]);
    await d.call('ok');
    expect(JSON.stringify([seen, d.lines, await d.values('evidence/')])).not.toContain('SECRET');
  });
});
