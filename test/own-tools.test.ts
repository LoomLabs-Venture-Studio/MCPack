/**
 * Your own tools beside tool servers, and several servers through the public configuration (21D PR 6): GW-O1, GW-O2 and
 * GW-V1. One gate has a local server (a real process, test/support/fleet-upstream.mjs), a remote one (real HTTPS) and own
 * tools, in enforce mode over a real journal. All three have a tool that calls itself `work`, does the same on demand, and
 * writes down what it was given. So each rule is checked for an own tool and for a server's tool side by side.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMCPackProxy, manifestToolPins } from '../src/index.js';
import type { MCPackHandlerContext, MCPackProxyConfig, MCPackServer } from '../src/index.js';
import { JOURNAL_FILE } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import { inspectJournal } from '../src/journal/recover.js';
import { loadManifest } from '../src/manifest/manifest.js';
import { createBuildBackend } from '../src/backend.js';
import { createProxyBackend, readUpstreams, startProxy } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import { PROXY_CONFIG_KEYS, assemble } from '../src/serve.js';
import type { ToolDefinition } from '../src/types.js';
import { makeCertificates } from './support/certificates.js';
import { textOf } from './support/counting-upstream.js';
import { enforceFixture, HEALTHY_IO, PROXY_FIXTURES } from './support/enforce.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import type { Message } from './support/https-upstream.js';
import { lockTable } from './support/journal-gate.js';
import { createStdioPair } from './support/line-transport.js';
import { separateApprover, separateApproverMapping } from './support/separate-approver.js';
import { memoryKeys } from './support/memory-keys.js';

// Real children and flushes: room for a runner several times slower than the machine this was written on.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
const WAIT = { timeout: 30_000, interval: 10 };

const dir = mkdtempSync(join(tmpdir(), 'mcpack-own-'));
const certificates = makeCertificates();
const cleanups: (() => unknown)[] = [];
let count = 0;
const at = (name: string): string => join(dir, `${count++}-${name}`);
const file = (content: string, name = 'secret'): string => {
  const path = at(name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
};
const caFile = file(certificates.ca, 'ca.pem');
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => {
  certificates.remove();
  rmSync(dir, { recursive: true, force: true });
});

// ─── The three sources ─────────────────────────────────────────────────────────

type Fields = Record<string, unknown>;
/** One call as its tool got it: the arguments, and what came beside them. */
interface Given {
  readonly args: unknown;
  readonly beside: Fields;
}
const inputSchema = { type: 'object', properties: { n: { type: 'integer' }, ms: { type: 'integer' }, how: { type: 'string' } } } as const;

/** Holds back every answer to `how: 'wait'` until the test lets it go. */
function latch() {
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  return { open, release };
}

function localServer(id: string) {
  const log = at(`${id}.log`);
  const entry = { id, transport: 'stdio' as const, command: process.execPath, args: [join(PROXY_FIXTURES, 'fleet-upstream.mjs'), `--name=${id}`, `--log=${log}`] };
  const events = (): Fields[] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Fields) : []);
  return {
    entry,
    log,
    given: (): Given[] => events().flatMap(({ event, args, meta }) => (event === 'call' ? [{ args, beside: (meta ?? {}) as Fields }] : [])),
    release: () => writeFileSync(`${log}.go`, ''),
    answered: () => events().filter(({ event }) => event === 'answered').length,
  };
}

const remoteTool = { name: 'work', description: 'work of a remote server', inputSchema };
async function remoteServer(id: string) {
  const tokens = [`${id}-credential-0123456789`, `${id}-another-credential-0123456789`] as const;
  const { open, release } = latch();
  let answered = 0;
  const reply = (message: Message, body: object): string => JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body });
  const text = (words: string) => ({ result: { content: [{ type: 'text', text: words }] } });
  const given: Given[] = [];
  const server = await startHttpsUpstream(certificates.good, {
    initialize: ({ response, answer, headers }) => void (tokens.some((token) => headers.authorization === `Bearer ${token}`) ? response.end(answer) : response.writeHead(401).end()),
    'tools/list': ({ response, message }) => void response.end(reply(message, { result: { tools: [remoteTool] } })),
    work: ({ response, message }) => {
      const { arguments: args, _meta: beside = {} } = message.params as { arguments?: Fields; _meta?: Fields };
      given.push({ args, beside });
      const answer = (body: object): void => void response.end(reply(message, body));
      if (args?.how === 'refuse') answer({ error: { code: -32_000, message: 'no funds' } });
      else if (args?.how === 'bad') answer({ result: { content: [{ type: 'nonsense' }] } });
      else if (args?.how === 'wait') void open.then(() => (answer(text('late answer')), answered++));
      else answer(text(`${id} did ${String(args?.n)}`));
    },
  });
  cleanups.push(() => server.close());
  const entry = (credential: string = tokens[0], as = id) => ({ id: as, transport: 'http' as const, url: server.url, caFile, secretHeaders: { Authorization: { scheme: 'Bearer', file: file(credential) } } });
  return { entry: entry(), other: entry(tokens[1]), entryAs: (as: string, which: 0 | 1) => entry(tokens[which], as), tokens, received: server.received, given: () => given, release, answered: () => answered };
}

/** The operator's own `work`, and `note`, which nothing holds. */
function ownTools() {
  const { open, release } = latch();
  const given: (Given & { readonly ctx: MCPackHandlerContext })[] = [];
  let answered = 0;
  const work = async (args: Fields, ctx: MCPackHandlerContext): Promise<unknown> => {
    const { toolName: _name, principal: _who, role: _role, signal, reportProgress, ...beside } = ctx;
    given.push({ args, beside, ctx });
    reportProgress?.(args.n as number);
    if (args.ms !== undefined) await new Promise((resolve) => setTimeout(resolve, args.ms as number));
    if (args.how === 'refuse') throw new Error('no funds');
    if (args.how === 'bad') return { content: [{ type: 'nonsense' }] };
    if (args.how === 'abort' || args.how === 'own error') {
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      throw args.how === 'abort' ? signal.reason : new Error('stopped half way');
    }
    if (args.how === 'wait') {
      await open;
      answered++;
      return 'late answer';
    }
    return `own did ${String(args.n)}`;
  };
  const tools = [
    { name: 'work', description: 'work of your own', inputSchema, handler: work },
    { name: 'note', description: 'a note of your own', inputSchema, handler: () => 'noted' },
  ];
  return { tools, given: () => given, release, answered: () => answered };
}

// ─── The gate ──────────────────────────────────────────────────────────────────

const key = (id: string) => ({ active: { id, key: randomBytes(32) } });
const KEYS = memoryKeys({ request: key('r1'), requestState: key('s1'), content: key('c1'), webhook: key('w1'), principal: key('p1') });
/** A call with an `n` over 100 is held. */
const RULE = { needsPlan: false, effect: 'write', hold: { when: [{ id: 'over_100', arg: '/n', op: 'gt', value: 100 }], approverRole: 'finance' }, deadLetter: { role: 'finance' }, sideEffects: 'once' };
const FREE = { needsPlan: false, sideEffects: 'none' };
/** What the local server lists: every start of it lists the same. */
let listedByFiles: readonly ToolDefinition[] = [];
beforeAll(async () => {
  const { backend, listed } = await createProxyBackend(readUpstreams([localServer('files').entry]) as ProxyUpstream);
  await backend.close?.();
  listedByFiles = listed;
});

interface Setup {
  readonly timeoutMs?: number;
  readonly rules?: Readonly<Record<string, object>>;
  readonly rulebook?: object;
  readonly watch?: boolean;
  /** The IDs of the entries that lead to the remote server; default `crm` alone. */
  readonly remotes?: readonly string[];
}

/** One deployment: its three sources, its journal, and its starts. */
async function deployment() {
  const [files, crm, own] = [localServer('files'), await remoteServer('crm'), ownTools()];
  const journal = at('journal');
  const table = lockTable();
  let generation = 0;
  const start = async ({ timeoutMs = 60_000, rules = {}, rulebook: more = {}, watch = false, remotes = ['crm'] }: Setup = {}, over: Fields = {}) => {
    const each = { ...RULE, handlerTimeoutMs: timeoutMs };
    const free = Object.fromEntries(['files.crash', 'files.flood', 'note'].map((name) => [name, FREE]));
    const rulebook = { version: 1, planApproverRole: 'finance', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } }, tools: { ...free, work: each, 'files.work': each, ...Object.fromEntries(remotes.map((id) => [`${id}.work`, each])), ...rules }, ...more };
    const manifest = file(
      JSON.stringify({
        mcpackManifest: 1, deployment: { id: 'mixed', generation: ++generation }, rulebook,
        tools: [...manifestToolPins(own.tools, 'local'), ...manifestToolPins(listedByFiles, 'files'), ...remotes.flatMap((id) => manifestToolPins([remoteTool], id))],
      }),
      'manifest.json',
    );
    const lines: string[] = [];
    const surface = await startProxy(
      {
        name: 'mixed', version: '1.0.0', upstreams: [files.entry, crm.entry], tools: own.tools,
        roles: { agent: { tools: '*' }, finance: { tools: [] } }, defaultRole: 'agent', roleMapping: separateApproverMapping('finance'),
        keys: KEYS, manifest: { file: manifest, hash: loadManifest(manifest).hash }, journal: { dir: journal, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
        ...(watch ? {} : { enforce: enforceFixture() }), ...over,
      } as unknown as MCPackProxyConfig,
      { enforceIo: HEALTHY_IO, journalIo: { allowTmpfsForTests: true, locks: table.provider() }, evidenceIo: { log: (line) => void lines.push(line), drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0 } },
    );
    cleanups.push(() => surface.handle.destroy({ timeoutMs: 0 }));
    return { surface, lines, ...(await connect(surface)) };
  };
  /** The evidence so far, but for gate records. */
  const records = async (): Promise<Fields[]> => {
    const found: Fields[] = [];
    await inspectJournal(join(journal, JOURNAL_FILE), createFileOps(), {
      onBatch: (batch) => void found.push(...batch.records.flatMap((r) => (r.kind === 'evidence' && 'tool' in r.record ? [r.record as unknown as Fields] : []))),
    });
    return found;
  };
  return { work: own, 'files.work': files, 'crm.work': crm, files, crm, own, start, records };
}
type Gate = Awaited<ReturnType<Awaited<ReturnType<typeof deployment>>['start']>>;

async function connect(surface: MCPackServer) {
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'own-test', version: '1.0.0' });
  await client.connect(pair.client);
  cleanups.push(async () => (await client.close(), await served.close()));
  const call = async (name: string, args?: Fields, { meta, ...options }: { readonly meta?: Fields; readonly onprogress?: (sent: { progress: number }) => void; readonly signal?: AbortSignal } = {}): Promise<string> =>
    textOf((await client.callTool({ name, ...(args === undefined ? {} : { arguments: args }), ...(meta === undefined ? {} : { _meta: meta }) }, options)) as CallToolResult);
  return { client, call };
}
const TOOLS = ['work', 'files.work', 'crm.work'] as const;
const WAYS = ['direct', 'call_tool', 'approval', 'run again'] as const;
type Way = (typeof WAYS)[number];

const BOSS = separateApprover();
const settled = (g: Gate, hold: string): Promise<string> =>
  vi.waitFor(async () => {
    const { status } = (await g.surface.handle.approvals.get(BOSS, hold))!;
    expect(status).not.toMatch(/pending|executing/);
    return status;
  }, WAIT);
const hold = async (g: Gate, tool: string, args: Fields): Promise<string> => (JSON.parse(await g.call(tool, args)) as { hold_id: string }).hold_id;
async function approve(g: Gate, id: string): Promise<unknown> {
  const { statementDigest } = (await g.surface.handle.approvals.get(BOSS, id))!;
  return g.surface.handle.approvals.decide(BOSS, id, { decision: 'approve', statementDigest });
}

/** Makes one call `way`, up to its outcome: what the agent reads in the end. `run again` runs a dead letter once more. */
async function make(g: Gate, way: Way, tool: string, args: Fields): Promise<string> {
  if (way === 'direct') return g.call(tool, args);
  if (way === 'call_tool') return g.call('call_tool', { name: tool, arguments: args });
  // Two holds at a time: the same call asked for again would get the first one's.
  const id = await hold(g, tool, { ...args, n: way === 'approval' ? 200 : 300 });
  expect(await approve(g, id)).toEqual({ ok: true, status: 'executing' });
  const status = await settled(g, id);
  if (way === 'run again') {
    expect(status).toBe('uncertain');
    const { executions, statementDigest } = (await g.surface.handle.approvals.deadLetter(BOSS, id))!;
    expect(await g.surface.handle.approvals.act(BOSS, id, { action: 'redispatch', executionId: executions[0]!.id, statementDigest })).toMatchObject({ ok: true, status: 'executing' });
    await settled(g, id);
  }
  return g.call(tool, { hold_id: id });
}
const said = (r: Fields): string => [r.phase, r.outcome, ...(r.rulesFired as string[]), ...(r.toolError === true ? ['toolError'] : [])].join(' ');


// ─── GW-O1 ─────────────────────────────────────────────────────────────────────

describe("GW-O1: each tool follows the rules of its own source, not the gate's mode", () => {
  const RUN = ['held hold over_100', 'approval allow approval.approved', 'authorized allow hold.run'];
  const AGAIN = ['dead_letter allow dead_letter.redispatched', 'authorized allow hold.run'];
  const LIVE = 'authorized allow quota.reserved';
  const CHECKED = 'denied deny hold.check_back';
  const names = (tool: string): string | undefined => (tool === 'work' ? undefined : tool.split('.')[0]);
  /** The records about `tool` from the `from`-th on, once there are as many as `want`; each names its tool's source. */
  const recordsOf = async (d: Awaited<ReturnType<typeof deployment>>, tool: string, from: number, want: readonly string[]): Promise<string[]> =>
    vi.waitFor(async () => {
      const found = (await d.records()).slice(from).filter((r) => r.tool === tool);
      for (const r of found) expect([r.upstream, Object.hasOwn(r, 'upstream')]).toEqual([names(tool), names(tool) !== undefined]);
      expect(found.length).toBeGreaterThanOrEqual(want.length);
      return found.map(said).sort();
    }, WAIT);

  it('what a call is given: an own handler its context, a server `_meta` alone; on a live call, a run on approval and a run again', async () => {
    const d = await deployment();
    const g = await d.start();
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    for (const tool of TOOLS) {
      const progress: number[] = [];
      await g.call(tool, { n: 1, ms: 100 }, { meta: { traceparent, 'team/x': 1, 'mcpack/idempotency-key': 'mine' }, onprogress: (sent) => void progress.push(sent.progress) });
      await make(g, 'run again', tool, { how: 'refuse' });
      const [live, run, again, ...more] = d[tool].given();
      expect([live!.args, run!.args, again!.args, more]).toEqual([{ n: 1, ms: 100 }, { n: 300, how: 'refuse' }, { n: 300, how: 'refuse' }, []]);
      const [key, id] = tool === 'work' ? (['idempotencyKey', 'executionId'] as const) : (['mcpack/idempotency-key', 'mcpack/execution-id'] as const);
      const own = (attempt: number) => (tool === 'work' ? { trigger: 'approval', holdId: expect.stringMatching(/^hold_/) as string, attempt, decisionId: expect.stringMatching(/^dec_/) as string } : {});
      expect(live!.beside).toEqual(tool === 'work' ? { meta: { traceparent } } : { traceparent, progressToken: expect.any(Number) as number });
      expect(run!.beside).toEqual({ [key]: expect.stringMatching(/^mcpack-idk2-/) as string, [id]: expect.stringMatching(/^exe_/) as string, ...own(1) });
      expect(again!.beside).toEqual({ [key]: run!.beside[key], [id]: expect.stringMatching(/^exe_/) as string, ...own(2) });
      expect(again!.beside[id]).not.toBe(run!.beside[id]);
      // The remote fake answers without a stream, so it has no way to report any.
      expect(progress).toEqual(tool === 'crm.work' ? [] : [1]);
    }
    const [ctx, onRun] = d.own.given().map((given) => given.ctx);
    expect([Object.isFrozen(ctx), Object.isFrozen(ctx!.meta), ctx!.toolName, ctx!.role, ctx!.principal.kind]).toEqual([true, true, 'work', 'agent', 'static']);
    expect([onRun!.role, 'reportProgress' in onRun!, 'meta' in onRun!]).toEqual(['agent', false, false]);
  });

  it("an answer, an error of the tool's own and a result that isn't valid are the tool's answer, each way: the same texts and records but for the name and the source", async () => {
    const d = await deployment();
    const g = await d.start();
    const UNCERTAIN = 'uncertain allow hold.uncertain hold.tool_error';
    const failed = [LIVE, LIVE, 'completed allow quota.completed toolError', 'completed allow quota.completed toolError', ...RUN, UNCERTAIN, CHECKED, ...RUN, UNCERTAIN, ...AGAIN, UNCERTAIN, CHECKED].sort();
    for (const tool of TOOLS) {
      const by = tool === 'work' ? 'own' : names(tool);
      const from = (await d.records()).length;
      expect([await make(g, 'direct', tool, { n: 1 }), await make(g, 'call_tool', tool, { n: 2 }), await make(g, 'approval', tool, {})]).toEqual([`${by} did 1`, `${by} did 2`, `${by} did 200`]);
      const fine = [LIVE, LIVE, 'completed allow quota.completed', 'completed allow quota.completed', ...RUN, 'completed allow hold.completed', CHECKED].sort();
      expect(await recordsOf(d, tool, from, fine)).toEqual(fine);
      for (const [how, text] of [['refuse', 'no funds'], ['bad', 'the tool returned an invalid result']] as const) {
        const before = (await d.records()).length;
        for (const way of ['direct', 'call_tool'] as const) expect(await make(g, way, tool, { n: 1, how })).toBe(`Tool "${tool}" failed: ${text}`);
        for (const way of ['approval', 'run again'] as const) expect(await make(g, way, tool, { how })).toContain('The outcome of this call is unknown.');
        expect(await recordsOf(d, tool, before, failed)).toEqual(failed);
      }
    }
  });

  it("after its handler timeout an own tool's answer counts, and so does an error of its own, but not the gate's abort passed on; a server's answer doesn't", async () => {
    const d = await deployment();
    const g = await d.start({ timeoutMs: 500 });
    const lateRecords = async (tool: string, from: number): Promise<string[]> =>
      (await d.records()).slice(from).filter((r) => r.tool === tool && `${String(r.decisionId)} ${said(r)}`.includes('late')).map(said).sort();
    const every = async (tool: string, how: string): Promise<void> => {
      const each = async (way: Way): Promise<void> => expect(await make(g, way, tool, { n: 1, how })).toMatch(way === 'direct' || way === 'call_tool' ? /^Outcome unknown: the tool did not answer in time\./ : /The outcome of this call is unknown\./);
      await Promise.all(WAYS.map(each));
    };
    // A run again is a second execution: five calls in all, of which three are runs.
    const TWICE = ['completed allow quota.completed_late toolError', 'completed allow quota.completed_late toolError'];
    const RUNS = Array.from({ length: 3 }, () => 'uncertain allow hold.uncertain hold.tool_error hold.after_uncertain');
    for (const [how, late] of [['abort', []], ['own error', [...TWICE, ...RUNS]]] as const) {
      const from = (await d.records()).length;
      await every('work', how);
      expect(d.own.given()).toHaveLength(how === 'abort' ? 5 : 10);
      await vi.waitFor(async () => expect(await lateRecords('work', from)).toEqual(late), WAIT);
    }

    const from = (await d.records()).length;
    await Promise.all(TOOLS.map((tool) => every(tool, 'wait')));
    for (const tool of TOOLS) expect([tool, d[tool].answered(), await lateRecords(tool, from)]).toEqual([tool, 0, []]);
    for (const tool of TOOLS) d[tool].release();
    for (const tool of TOOLS) await vi.waitFor(() => expect([tool, d[tool].answered()]).toEqual([tool, 5]), WAIT);
    const counted = ['completed allow hold.completed', 'completed allow hold.completed', 'completed allow hold.completed hold.earlier_execution', 'completed allow quota.completed_late', 'completed allow quota.completed_late'];
    await vi.waitFor(async () => expect(await lateRecords('work', from)).toEqual(counted), WAIT);
    // A later answer of the same server has been read: the late ones before it have been too.
    for (const tool of ['files.work', 'crm.work']) await g.call(tool, { n: 1 });
    expect([await lateRecords('files.work', from), await lateRecords('crm.work', from)]).toEqual([[], []]);
    // What an operator still has to settle: of the calls that waited, only the servers'.
    const letters = (await g.surface.handle.approvals.deadLetters(BOSS, {})).items.filter(({ request }) => request?.args.how === 'wait');
    expect(letters.map(({ tool }) => tool).sort()).toEqual(['crm.work', 'crm.work', 'files.work', 'files.work']);
  });

  it("the caller's cancellation: an own tool that answers all the same has answered; one that passes it on, and a server, haven't", async () => {
    const d = await deployment();
    const g = await d.start();
    const ends = { work: 'completed allow quota.completed', 'files.work': 'uncertain allow quota.uncertain_error', 'crm.work': 'uncertain allow quota.uncertain_error' };
    for (const [tool, how, end] of [['work', 'abort', ends['files.work']], ...TOOLS.map((tool) => [tool, 'wait', ends[tool]] as const)] as const) {
      const [from, before] = [(await d.records()).length, d[tool].given().length];
      const stop = new AbortController();
      const given = expect(g.call(tool, { n: 1, how }, { signal: stop.signal })).rejects.toThrow();
      await vi.waitFor(() => expect(d[tool].given()).toHaveLength(before + 1), WAIT);
      stop.abort();
      await given;
      if (how === 'wait') d[tool].release();
      expect(await recordsOf(d, tool, from, [LIVE, end])).toEqual([LIVE, end].sort());
    }
  });

  it('watch mode, a call without `arguments`: an own handler gets `{}`, a server none', async () => {
    const d = await deployment();
    const g = await d.start({ watch: true });
    for (const tool of TOOLS) {
      await g.call(tool);
      await g.call('call_tool', { name: tool });
      expect(d[tool].given().map(({ args }) => args)).toEqual(tool === 'work' ? [{}, {}] : [undefined, undefined]);
    }
    expect(g.lines.filter((line) => line.includes("as the gate's own user"))).toHaveLength(1);
  });
});

// ─── The public entry ──────────────────────────────────────────────────────────

describe('createMCPackProxy with several servers and own tools', () => {
  it("one name for the gate, '*' for every tool of every source, one entry of the metrics for each server; one address with two accounts; a server that stops takes only its tools along", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    cleanups.push(() => vi.restoreAllMocks());
    const [files, crm, own] = [localServer('files'), await remoteServer('crm'), ownTools()];
    const surface = await createMCPackProxy({
      name: 'team-tools', version: '3.2.1', tools: own.tools, defaultRole: 'agent', roles: { agent: { tools: '*' } },
      upstreams: [files.entry, crm.entryAs('crm-work', 0), crm.entryAs('crm-home', 1)],
    });
    cleanups.push(() => surface.handle.destroy({ timeoutMs: 0 }));
    const g = await connect(surface);
    expect(g.client.getServerVersion()).toMatchObject({ name: 'team-tools', version: '3.2.1' });
    const found = JSON.parse(await g.call('search_tools', { query: 'work' })) as { tools: { name: string }[] };
    expect(found.tools.map(({ name }) => name)).toEqual(expect.arrayContaining(['work', 'files.work', 'crm-work.work', 'crm-home.work']));
    expect([await g.call('note', {}), await g.call('work', { n: 1 }), await g.call('files.work', { n: 2 })]).toEqual(['noted', 'own did 1', 'files did 2']);
    for (const [n, id] of ['crm-work', 'crm-home'].entries()) {
      expect(await g.call(`${id}.work`, { n })).toBe(`crm did ${n}`);
      expect(crm.received.at(-1)!.headers.authorization).toBe(`Bearer ${crm.tokens[n]}`);
    }
    expect((await g.call('files.crash', {})).startsWith('Tool "files.crash" failed: ')).toBe(true);
    await vi.waitFor(async () => expect(await g.call('files.work', { n: 3 })).toContain('its tool server has stopped, so nothing was sent to it'), WAIT);
    expect([await g.call('work', { n: 4 }), await g.call('crm-work.work', { n: 5 })]).toEqual(['own did 4', 'crm did 5']);
    const states = Object.entries(surface.handle.metrics().upstreams).map(([id, { state }]) => [id, state]);
    expect(states).toEqual([['files', 'exited'], ['crm-work', 'serving'], ['crm-home', 'serving']]);
  });
});

// ─── GW-O2 ─────────────────────────────────────────────────────────────────────

describe('GW-O2: an own tool that cannot be served is refused before anything starts', () => {
  const tool = (name: string, extra: object = {}): object => ({ name, handler: () => 'done', ...extra });
  const dot = (name: string): string =>
    `MCPack: your own tool "${name}" has a dot in its name. In proxy mode only a tool server's tools have one, after the server's ID; rename the tool.`;
  const EMPTY = 'MCPack: config.tools is empty. Provide at least one tool definition.';
  const NAMED = 'is required, a non-empty string: with several tool servers, or tools of your own, the gate needs a name and a version.';

  it.each<[string, Fields, string]>([
    ["a name that reads as a server's tool", { tools: [tool('note'), tool('files.note')] }, dot('files.note')],
    ['a dot, whatever stands before it', { tools: [tool('a.b')] }, dot('a.b')],
    ['a reserved name', { tools: [tool('search_tools')] }, 'MCPack: tool name "search_tools" is reserved by MCPack\'s standard tool surface. Rename the tool.'],
    ['a reserved argument', { tools: [tool('note', { inputSchema: { type: 'object', properties: { hold_id: { type: 'string' } } } })] }, 'MCPack: tool "note" declares reserved argument "hold_id"; rename it.'],
    ['a name twice', { tools: [tool('note'), tool('work'), tool('note')] }, 'MCPack: tool name "note" appears more than once. Tool names must be unique.'],
    ['no tool in the list', { tools: [] }, EMPTY],
    ['null', { tools: null }, EMPTY],
    ['not an array', { tools: { note: tool('note') } }, 'MCPack: config.tools must be an array of tool definitions, but it is an object.'],
    ['no handler', { tools: [{ name: 'note' }] }, 'MCPack: tool "note" has no handler function.'],
    ['no name for the gate', { name: undefined }, `MCPack: config.name ${NAMED}`],
    ['no version for it', { version: undefined }, `MCPack: config.version ${NAMED}`],
    ['no tool server', { upstreams: [] }, 'MCPack: config.upstreams must hold 1 to 64 upstreams, but it is empty. For your own tools alone, use createMCPackServer.'],
    ['no list of servers', { upstreams: undefined }, "MCPack: proxy mode needs config.upstreams, holding 1 to 64 upstreams: [{ id, transport: 'stdio', command }]. For your own tools alone, use createMCPackServer."],
  ])('%s', async (_name, over, text) => {
    const d = await deployment();
    await expect(d.start({}, over)).rejects.toThrow(new Error(text));
    expect([existsSync(d.files.log), d.crm.received]).toEqual([false, []]);
  });

  it('one server and own tools need a name too, and own tools with one server are served', async () => {
    const d = await deployment();
    await expect(d.start({}, { upstreams: [d.files.entry], name: undefined })).rejects.toThrow(`MCPack: config.name ${NAMED}`);
    const surface = await startProxy({ allowAll: true, name: 'two', version: '1', upstreams: [d.files.entry], tools: d.own.tools } as unknown as MCPackProxyConfig, { evidenceIo: { log: () => undefined } });
    cleanups.push(() => surface.handle.destroy({ timeoutMs: 0 }));
    const g = await connect(surface);
    expect([await g.call('work', { n: 1 }), await g.call('files.work', { n: 2 })]).toEqual(['own did 1', 'files did 2']);
  });

  it('names an agent makes up reach no source, and no plan is bound to one: each is an unknown tool', async () => {
    const d = await deployment();
    const g = await d.start();
    for (const name of ['gone.work', 'crm.note', 'files.', '.work', 'work.', 'local.work', 'local']) {
      expect([await g.call(name, { n: 200 }), await g.call('call_tool', { name, arguments: { n: 200 } })]).toEqual([`Unknown tool: ${name}`, `Unknown tool: ${name}`]);
      expect(await g.call('declare_intent', { goal: 'work', tools: ['work', name], limits: { work: { max_calls: 1 }, [name]: { max_calls: 1 } } })).toMatch(/^Plan denied/);
    }
    expect([d.own.given(), d.files.given(), d.crm.given()]).toEqual([[], [], []]);
  });

  it('`assemble` refuses a dot by itself: in a tool that no server lists, whether it is given as an own one or not', () => {
    const { backend } = createBuildBackend([]);
    const listed = (names: readonly string[]) => names.map((name) => ({ name, inputSchema }));
    const run = (names: readonly string[], own: readonly string[]) => () =>
      assemble({ allowAll: true }, {
        backend, toolDefinitions: listed(names), serverInfo: { name: 'x', version: '1' }, configKeys: PROXY_CONFIG_KEYS,
        upstream: [{ id: 'crm', listed: listed(['pay']) }, { id: 'local', listed: listed(own) }],
      });
    expect(run(['crm.pay', 'crm.note'], ['crm.note'])).toThrow(dot('crm.note'));
    expect(run(['crm.pay', 'gone.note', 'note'], ['note'])).toThrow(dot('gone.note'));
    expect(run(['crm.pay', 'note'], ['note'])).not.toThrow();
  });
});

// ─── GW-V1 ─────────────────────────────────────────────────────────────────────

describe('GW-V1: one rulebook over all sources', () => {
  it.each([
    ['work', 'files.work'],
    ['files.work', 'crm.work'],
    ['crm.work', 'work'],
  ] as const)('after %s has given customer data, %s waits for a person, also after a restart', async (first, then) => {
    const d = await deployment();
    const rules = {
      [first]: { ...FREE, dataClasses: ['pii'] },
      [then]: { ...RULE, hold: { when: [{ id: 'after_pii', session: 'reached', dataClass: 'pii' }], approverRole: 'finance' } },
    };
    const g = await d.start({ rules });
    expect(await g.call(then, { n: 1 })).toMatch(/ did 1$/);
    expect(await g.call(first, { n: 2 })).toMatch(/ did 2$/);
    const id = await hold(g, then, { n: 3 });
    await g.surface.handle.destroy({ timeoutMs: 5_000 });
    const again = await d.start({ rules });
    expect(JSON.parse(await again.call(then, { n: 4 }))).toMatchObject({ status: 'held' });
    expect(await approve(again, id)).toEqual({ ok: true, status: 'executing' });
    expect(await settled(again, id)).toBe('completed');
    expect(d[then].given().map(({ args }) => args)).toEqual([{ n: 1 }, { n: 3 }]);
  });

  it("a plan over three sources; with another credential for one server, that plan and its calls end, and what waits for an own tool and for the other server stays", async () => {
    const d = await deployment();
    const planned = (tool: string) => ({ [tool]: { ...RULE, needsPlan: true, handlerTimeoutMs: 60_000 } });
    const caps = Object.fromEntries(TOOLS.map((tool) => [tool, { calls: 5 }]));
    const setup = { rules: { ...planned('work'), ...planned('files.work'), ...planned('crm.work') }, rulebook: { planCaps: { '*': { tools: caps, maxExpiresInSeconds: 86_400 } } } };
    const g = await d.start(setup);
    const plan = async (...tools: string[]): Promise<string> =>
      (JSON.parse(await g.call('declare_intent', { goal: 'work', tools, limits: Object.fromEntries(tools.map((name) => [name, { max_calls: 3 }])) })) as { plan_handle: string }).plan_handle;
    const [all, without] = [await plan(...TOOLS), await plan('work', 'files.work')];
    for (const tool of TOOLS) expect(await g.call(tool, { n: 1, plan_handle: all })).toMatch(/ did 1$/);
    expect(await g.call('crm.work', { n: 1, plan_handle: without })).not.toContain('did');
    const under = async (tool: string, plan_handle: string): Promise<string> => hold(g, tool, { n: 200, plan_handle });
    const [ofCrm, underCrm, ofOwn, ofFiles] = [await under('crm.work', all), await under('work', all), await under('work', without), await under('files.work', without)];
    await g.surface.handle.destroy({ timeoutMs: 5_000 });

    const next = await d.start(setup, { upstreams: [d.files.entry, d.crm.other] });
    expect(next.lines.filter((line) => line.startsWith('MCPack: ended '))).toEqual([expect.stringMatching(/^MCPack: ended 2 call holds, 1 plan: a tool server's ID, address or credential changed, or a tool of your own is gone /)]);
    const status = async (id: string) => (await next.surface.handle.approvals.get(BOSS, id))?.status;
    expect([await status(ofCrm), await status(underCrm), await status(ofOwn), await status(ofFiles)]).toEqual(['expired', 'expired', 'pending', 'pending']);
    for (const [tool, id, text] of [['work', ofOwn, 'own did 200'], ['files.work', ofFiles, 'files did 200']] as const) {
      expect(await approve(next, id)).toEqual({ ok: true, status: 'executing' });
      expect(await settled(next, id)).toBe('completed');
      expect(await next.call(tool, { hold_id: id })).toBe(text);
    }
    expect(await next.call('files.work', { n: 2, plan_handle: without })).toBe('files did 2');
  });

  it('one address with two accounts: each entry has its own credential and its own approvals', async () => {
    const d = await deployment();
    const remotes = ['crm-work', 'crm-home'];
    const start = (home: 0 | 1) => d.start({ remotes }, { upstreams: [d.files.entry, d.crm.entryAs('crm-work', 0), d.crm.entryAs('crm-home', home)] });
    const g = await start(1);
    const [work, home] = [await hold(g, 'crm-work.work', { n: 200 }), await hold(g, 'crm-home.work', { n: 200 })];
    await g.surface.handle.destroy({ timeoutMs: 5_000 });
    // Now both have the same account too, and only their IDs tell them apart.
    const next = await start(0);
    const status = async (id: string) => (await next.surface.handle.approvals.get(BOSS, id))?.status;
    expect([await status(work), await status(home)]).toEqual(['pending', 'expired']);
    expect(await approve(next, work)).toEqual({ ok: true, status: 'executing' });
    expect(await settled(next, work)).toBe('completed');
    expect(d.crm.received.at(-1)!.headers.authorization).toBe(`Bearer ${d.crm.tokens[0]}`);
  });
});

// ─── What a start says, with own tools (21D PR 4's hint and counts) ────────────

describe('what a start says about a gate with own tools', () => {
  it("a proof verifier under a server's bare tool name: the refusal says the full name", async () => {
    const d = await deployment();
    await expect(d.start({}, { proofVerifiers: { flood: async () => true } })).rejects.toThrow(
      `MCPack: config.proofVerifiers names "flood", which is not a tool; write "files.flood": a tool server's tools carry its ID in front.`,
    );
  });

  it('an own tool that is removed: its hold and its plan end, the line says so, and its dead letter is counted as one nobody can settle', async () => {
    const d = await deployment();
    const planned = { rules: { work: { ...RULE, needsPlan: true, handlerTimeoutMs: 500 } }, rulebook: { planCaps: { '*': { tools: { work: { calls: 5 } }, maxExpiresInSeconds: 86_400 } } } };
    const g = await d.start(planned);
    const { plan_handle } = JSON.parse(await g.call('declare_intent', { goal: 'work', tools: ['work'], limits: { work: { max_calls: 3 } } })) as { plan_handle: string };
    const letter = await hold(g, 'work', { n: 200, how: 'abort', plan_handle });
    expect(await approve(g, letter)).toEqual({ ok: true, status: 'executing' });
    expect(await settled(g, letter)).toBe('uncertain');
    await hold(g, 'work', { n: 300, plan_handle });
    await g.surface.handle.destroy({ timeoutMs: 5_000 });

    d.own.tools.splice(0, 1);
    const kept = { 'files.crash': FREE, 'files.flood': FREE, note: FREE, 'files.work': RULE, 'crm.work': RULE };
    const next = await d.start({ rulebook: { planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } }, tools: kept } });
    expect(next.lines.filter((line) => /^MCPack: (ended|1 dead letter)/.test(line))).toEqual([
      "MCPack: ended 1 call hold, 1 plan: a tool server's ID, address or credential changed, or a tool of your own is gone (hold.upstream_changed, plan.upstream_changed). None can be approved or used now; the agent asks again.",
      expect.stringMatching(/^MCPack: 1 dead letter can't be settled: /),
    ]);
  });
});
