/**
 * The operator's confirmation for tool servers MCPack starts itself, and its place in the evidence (21D;
 * docs/contracts.md §9.1 and §13.4). GW-E1: `config.enforce.declaration.stdioServersTrustedAsGate` is required for an
 * enforce-mode gate that starts one, before any credential is read or anything starts. GW-E4: the `start` record.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { startBuild } from '../src/build.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { StartEvidence } from '../src/contracts.js';
import { declarationCheck, DECLARATION_DETAIL, notConfirmedDetail } from '../src/enforce/checks/declaration.js';
import { DECLARATION_NAMES, readEnforceConfig } from '../src/enforce/config.js';
import { deepenConfig } from '../src/enforce/snapshot.js';
import { enforceFailText, stdioServerLine } from '../src/enforce/report.js';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { createEvidenceDrain, readPosition } from '../src/evidence/drain.js';
import { fileEvidenceSink } from '../src/evidence/file-sink.js';
import { readFileSinkRecords, verifyEvidenceChain } from '../src/index.js';
import type { EvidenceWireRecord, MCPackServer } from '../src/index.js';
import { createFileStateStore, JOURNAL_FILE, sameGenerationRefusal } from '../src/journal/file-store.js';
import type { FileStateStore, WriterIdentity } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import type { JournalRecord, WriterRecord } from '../src/journal/format.js';
import { discardListAfter, inspectJournal } from '../src/journal/recover.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { createProxyBackend, readUpstreams, startProxy } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import type { AssembleInternals } from '../src/serve.js';
import { createGateClock } from '../src/state/memory-store.js';
import { buildGateEvidence, evidenceKey, recordBytesOf } from '../src/state/records.js';
import type { MCPackProxyConfig, ToolDefinition } from '../src/types.js';
import { startWrap } from '../src/wrap.js';
import { makeCertificates } from './support/certificates.js';
import { enforceFixture, HEALTHY_IO, PROXY_FIXTURES } from './support/enforce.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import { digestTag, POLICY_HASH, SETTING, T0 } from './support/journal-builder.js';
import { journalHome, lockTable, memoryLocks } from './support/journal-gate.js';
import { inMemory } from './support/memory-keys.js';

// Real children and flushes: room for a runner several times slower than the machine this was written on.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const root = mkdtempSync(join(tmpdir(), 'mcpack-start-'));
const certificates = makeCertificates();
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => {
  certificates.remove();
  rmSync(root, { recursive: true, force: true });
});
let count = 0;
const at = (name: string): string => join(root, `${count++}-${name}`);
const file = (name: string, content: string): string => {
  const path = at(name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
};

// ─── The gates ─────────────────────────────────────────────────────────────────

/** A stdio tool server, a real child that logs its start, and how often it started. */
function stdioServer(id = 'files', extra: Record<string, unknown> = {}) {
  const log = at('upstream.log');
  const entry = { id, transport: 'stdio', command: process.execPath, args: [join(PROXY_FIXTURES, 'proxy-upstream.mjs'), `--log=${log}`], ...extra };
  return { entry, starts: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('"start"')).length : 0) };
}

const TOKEN = 'remote-token';
/** A remote tool server that refuses a request without its credential, as enforce mode's login test wants. */
async function httpServer() {
  const server = await startHttpsUpstream(certificates.good, {
    'tools/list': ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'ok', inputSchema: { type: 'object' } }] } })),
    initialize: ({ response, answer, headers }) => void (headers.authorization === `Bearer ${TOKEN}` ? response.end(answer) : response.writeHead(401).end()),
  });
  cleanups.push(() => server.close());
  return { id: 'remote', transport: 'http', url: server.url, caFile: file('ca.pem', certificates.ca), secretHeaders: { Authorization: { scheme: 'Bearer', file: file('token', TOKEN) } } };
}

const fixture = enforceFixture();
const { stdioServersTrustedAsGate: _confirmation, ...five } = fixture.declaration;
const CONFIRMED = { ...fixture, declaration: { ...five, stdioServersTrustedAsGate: true as const } };
const UNCONFIRMED = { ...fixture, declaration: five };
const FIVE = Object.keys(five).sort();

const k = (id: string) => ({ id, key: randomBytes(32) });
const c1 = k('c1');
const KEYS = { request: { active: k('r1') }, requestState: { active: k('s1') }, content: { active: c1 }, webhook: { active: k('w1') }, principal: { active: k('p1') } };
const SWITCHED = { ...KEYS, content: { active: k('c2'), retired: [c1] } };

/** One deployment: its journal, the locks its copies share, its operator lines, and what starts it. */
function deployment(tools: readonly ToolDefinition[], source: string) {
  const dir = at('journal');
  const table = lockTable();
  const lines: string[] = [];
  const shared = (generation = 1, keys: object = KEYS) => {
    const manifest = file('manifest.json', JSON.stringify({ mcpackManifest: 1, deployment: { id: 'start-test', generation }, rulebook: null, tools: tools.map((tool) => manifestToolEntry(tool, source)) }));
    return { allowAll: true, keys: inMemory(keys), manifest: { file: manifest, hash: loadManifest(manifest).hash }, journal: { dir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 } };
  };
  const internal = (): AssembleInternals => ({
    enforceIo: HEALTHY_IO,
    journalIo: { allowTmpfsForTests: true, locks: table.provider() },
    evidenceIo: { log: (line) => void lines.push(line), drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0 },
  });
  const proxy = (entry: object, extra: object = {}, generation?: number, keys?: object): Promise<MCPackServer> =>
    startProxy({ ...shared(generation, keys), upstreams: [entry], ...extra } as unknown as MCPackProxyConfig, internal());
  return { dir, lines, shared, internal, proxy, sink: join(dir, 'evidence') };
}
const stop = (gate: MCPackServer) => gate.handle.destroy({ timeoutMs: 60_000 });

async function toolsOf(entry: object): Promise<readonly ToolDefinition[]> {
  const backend = await createProxyBackend(readUpstreams([entry]) as ProxyUpstream);
  await backend.backend.close?.();
  // The server's own names, which is what its pins hold.
  return backend.listed;
}
/** A deployment in front of the stdio server `files`. */
async function stdioDeployment(id?: string) {
  const { entry } = stdioServer(id);
  return { entry, ...deployment(await toolsOf(entry), entry.id) };
}

/** The journal's batches. */
async function batchesOf(dir: string): Promise<(readonly JournalRecord[])[]> {
  const batches: (readonly JournalRecord[])[] = [];
  const report = await inspectJournal(join(dir, JOURNAL_FILE), createFileOps(), { onBatch: (batch) => void batches.push(batch.records) });
  expect(report.damage).toBeNull();
  return batches;
}
type Start = { readonly decisionId: string; readonly start: StartEvidence; readonly policyHash: string; readonly ts: number };
const startsIn = (records: readonly JournalRecord[]): Start[] =>
  records.flatMap((r) => (r.kind === 'evidence' && r.record.phase === 'start' ? [r.record as unknown as Start] : []));
const writersIn = (records: readonly JournalRecord[]): WriterRecord[] => records.filter((r): r is WriterRecord => r.kind === 'writer');
/** Every start of the journal, each checked to be in one batch with its own `writer` record and under its ID. */
async function startsOf(dir: string): Promise<StartEvidence[]> {
  const found: StartEvidence[] = [];
  for (const records of await batchesOf(dir)) {
    const [starts, writers] = [startsIn(records), writersIn(records)];
    expect(starts.map((s) => [s.decisionId, s.ts, s.start.mode, s.start.generation])).toEqual(writers.map((w) => [w.writerId, w.ts, w.mode, w.generation]));
    found.push(...starts.map((s) => s.start));
  }
  return found;
}
/** `journal verify` finds no damage, and no phase it doesn't know. */
async function verified(dir: string): Promise<void> {
  let out = '';
  const to = { write: (text: string) => (out += text) };
  expect(await runMcpackCli(['journal', 'verify', dir, '--json'], { stdout: to, stderr: to }), out).toBe(0);
  expect(JSON.parse(out)).toMatchObject({ unknownPhases: { records: 0, phases: [] } });
}
const sinkStarts = (records: readonly unknown[]) => (records as readonly EvidenceWireRecord[]).filter((r) => r.phase === 'start').map((r) => (r as unknown as Start).start);

const refusal = (run: Promise<unknown>): Promise<string> => run.then(() => 'nothing was refused', (error: unknown) => (error as Error).message);

// ─── GW-E1 ─────────────────────────────────────────────────────────────────────

describe('GW-E1: enforce mode starts a tool server itself only with the operator\'s confirmation', () => {
  const DETAIL =
    'config.enforce.declaration.stdioServersTrustedAsGate isn\'t true, and MCPack would start tool server "files" as the gate\'s own user: ' +
    'it could read every key and credential, approve calls and change the record. ' +
    "Give the server's HTTPS address instead, run it under its own user, or set the statement if you trust it like MCPack itself";

  it('not given or false: refused by the declaration check, before the credential file is read and before the server starts', async () => {
    // A credential file that isn't there: opening it refuses with its own words, so whose words come says what came first.
    const missing = at('missing-token');
    const server = stdioServer('files', { secretFiles: { UPSTREAM_TOKEN: missing } });
    const start = (enforce: object) => refusal(startProxy({ allowAll: true, enforce, upstreams: [server.entry] } as unknown as MCPackProxyConfig, { enforceIo: HEALTHY_IO }));
    const refused = enforceFailText([{ id: 'declaration', status: 'fail', detail: DETAIL }]);
    expect(await start(UNCONFIRMED)).toBe(refused);
    expect(await start({ ...fixture, declaration: { ...five, stdioServersTrustedAsGate: false } })).toBe(refused);
    // Confirmed: the next step reads the file.
    expect(await start(CONFIRMED)).toBe(`MCPack: upstream "files": secret file for UPSTREAM_TOKEN (${missing}) can't be read (ENOENT); see docs/proxy.md.`);
    expect(server.starts()).toBe(0);
  });

  it('confirmed: it starts, and no line of watch mode is said', async () => {
    const server = stdioServer();
    const lines: string[] = [];
    const gate = await startProxy({ allowAll: true, enforce: CONFIRMED, upstreams: [server.entry] } as unknown as MCPackProxyConfig, { enforceIo: HEALTHY_IO, evidenceIo: { log: (line) => void lines.push(line) } });
    await stop(gate);
    expect(server.starts()).toBe(1);
    expect(lines.filter((line) => line.includes('as the gate\'s own user'))).toEqual([]);
  });

  const check = (declaration: object | undefined, upstreams?: unknown) =>
    declarationCheck({ enforce: readEnforceConfig({ ...fixture, declaration }), developerApprover: undefined, config: upstreams === undefined ? {} : { upstreams } });

  it('several servers: every one MCPack starts is named, sorted, and none it reaches by URL', () => {
    const upstreams = [{ id: 'mail', transport: 'stdio' }, { id: 'web', transport: 'http' }, { id: 'billing', transport: 'stdio' }];
    const failed = check(five, upstreams);
    expect(failed).toEqual({ id: 'declaration', status: 'fail', detail: notConfirmedDetail(['billing', 'mail']) });
    expect(failed.detail).toContain('would start tool servers "billing", "mail" as the gate\'s own user: each could read every key and credential');
    expect(check(CONFIRMED.declaration, upstreams)).toMatchObject({ status: 'pass' });
    // With another statement missing too, the one refusal says both.
    expect(check({}, upstreams).detail).toBe(`${DECLARATION_DETAIL.notTrue}; ${notConfirmedDetail(['billing', 'mail'])}`);
    expect(check(undefined, upstreams).detail).toBe(`${DECLARATION_DETAIL.notTrue}; ${notConfirmedDetail(['billing', 'mail'])}`);
  });

  it('without a server MCPack starts it isn\'t required: a remote one alone, build and wrap mode; there `true` is accepted and `false` is a statement that isn\'t true', () => {
    for (const upstreams of [[{ id: 'web', transport: 'http' }], undefined]) {
      expect(check(five, upstreams)).toMatchObject({ status: 'pass' });
      expect(check(CONFIRMED.declaration, upstreams)).toMatchObject({ status: 'pass' });
      expect(check({ ...five, stdioServersTrustedAsGate: false }, upstreams)).toMatchObject({ status: 'fail', detail: DECLARATION_DETAIL.notTrue });
    }
    // Only an entry's own `transport` makes it remote.
    expect(check(five, [Object.create({ transport: 'http' }, { id: { value: 'odd', enumerable: true } })])).toMatchObject({ status: 'fail', detail: notConfirmedDetail(['odd']) });
  });

  it('watch mode: one line for each server MCPack starts, before its credential file is read; none for a remote one', async () => {
    const run = async (entry: object): Promise<{ readonly lines: string[]; readonly message: string }> => {
      const lines: string[] = [];
      const message = await refusal(startProxy({ allowAll: true, upstreams: [entry] } as unknown as MCPackProxyConfig, { evidenceIo: { log: (line) => void lines.push(line) } }).then(stop));
      return { lines, message };
    };
    const line = 'MCPack: this gate starts tool server "files" as the gate\'s own user: it could read every key and credential, approve calls and change the record.';
    expect(stdioServerLine('files')).toBe(line);
    expect((await run(stdioServer().entry)).lines.filter((l) => l === line)).toHaveLength(1);
    const early = await run(stdioServer('files', { secretFiles: { UPSTREAM_TOKEN: at('missing-token') } }).entry);
    expect(early).toEqual({ lines: [line], message: expect.stringContaining('secret file for UPSTREAM_TOKEN') as string });
    expect((await run(await httpServer())).lines.filter((l) => l.includes('as the gate\'s own user'))).toEqual([]);
  });
});

// ─── What the check, the record and the start see ──────────────────────────────

/** `target` with a `transport` getter that answers 'stdio' first and 'http' afterwards, and how often it was read. */
function flipping<T extends object>(target: T): { readonly entry: T; readonly reads: () => number } {
  let reads = 0;
  Object.defineProperty(target, 'transport', { enumerable: true, configurable: true, get: () => (++reads === 1 ? 'stdio' : 'http') });
  return { entry: target, reads: () => reads };
}
const claimsMap = <T extends object>(target: T, handler: ProxyHandler<T> = {}): T => new Proxy(target, { ...handler, getPrototypeOf: () => Map.prototype });

const DISGUISES: readonly (readonly [string, (entry: object) => { readonly entry: object; readonly reads: () => number }])[] = [
  ['a Map', (entry) => flipping(Object.assign(new Map(), entry))],
  ['an Error', (entry) => flipping(Object.assign(new Error('an entry'), entry))],
  ['a byte array', (entry) => flipping(Object.assign(new Uint8Array(0), entry))],
  [
    'a Proxy that claims to be a Map',
    (entry) => {
      const { entry: target, reads } = flipping({ ...entry });
      return { entry: claimsMap(target), reads };
    },
  ],
];

describe('an upstream entry is read once, whatever it claims to be: one value for the check, the line, the record and the start', () => {
  it.each(DISGUISES)('%s whose transport changes: unconfirmed it is refused and nothing starts; confirmed it starts and is recorded as stdio', async (_name, disguise) => {
    const server = stdioServer();
    const d = deployment(await toolsOf(server.entry), 'files');
    const before = server.starts();
    const refused = disguise(server.entry);
    expect(await refusal(d.proxy(refused.entry, { enforce: UNCONFIRMED }))).toContain('would start tool server "files"');
    expect(refused.reads()).toBe(1);
    expect(server.starts()).toBe(before);

    const confirmed = disguise(server.entry);
    await stop(await d.proxy(confirmed.entry, { enforce: CONFIRMED }));
    expect(confirmed.reads()).toBe(1);
    expect(server.starts()).toBe(before + 1);
    expect((await startsOf(d.dir)).map((start) => start.stdioServers)).toEqual([['files']]);
  });

  it('args that is a Proxy over an array claiming to be a Map is copied, each key read once, and the server starts with those words', async () => {
    const server = stdioServer();
    const d = deployment(await toolsOf(server.entry), 'files');
    const before = server.starts();
    const reads = new Map<string, number>();
    const args = claimsMap([...server.entry.args], {
      get: (target, key) => {
        reads.set(String(key), (reads.get(String(key)) ?? 0) + 1);
        return Reflect.get(target, key) as unknown;
      },
    });
    const { entry, reads: transportReads } = flipping({ ...server.entry, args });
    await stop(await d.proxy(entry, { enforce: CONFIRMED }));
    expect(Object.fromEntries(reads)).toEqual({ length: 1, '0': 1, '1': 1 });
    expect(transportReads()).toBe(1);
    expect(server.starts()).toBe(before + 1);
    expect((await startsOf(d.dir)).map((start) => start.stdioServers)).toEqual([['files']]);
  });

  it('an entry that another key also holds is still copied by its own keys', () => {
    const entry = { id: 'files', args: claimsMap(['a']) };
    const copy = deepenConfig({ journal: { entry }, upstreams: [entry] }) as { upstreams: { args: unknown }[]; journal: { entry: unknown } };
    expect(copy.upstreams[0]!.args).not.toBe(entry.args);
    expect(Object.isFrozen(copy.upstreams[0]!.args)).toBe(true);
    expect(copy.journal.entry).toBe(copy.upstreams[0]);
  });

  it('a polluted Object.prototype does not confirm', async () => {
    const server = stdioServer();
    const prototype = Object.prototype as { stdioServersTrustedAsGate?: boolean };
    prototype.stdioServersTrustedAsGate = true;
    try {
      expect(await refusal(startProxy({ allowAll: true, enforce: UNCONFIRMED, upstreams: [server.entry] } as unknown as MCPackProxyConfig, { enforceIo: HEALTHY_IO }))).toContain(
        'stdioServersTrustedAsGate isn\'t true',
      );
    } finally {
      delete prototype.stdioServersTrustedAsGate;
    }
    expect(server.starts()).toBe(0);
  });
});

// ─── GW-E4: through real gates ─────────────────────────────────────────────────

describe('GW-E4: a proxy copy\'s start is on the record', () => {
  it('enforce mode with a stdio server: the server, the generation and the statements given, in one batch with the writer record; it reaches the sink, and both chains verify', async () => {
    const d = await stdioDeployment();
    await stop(await d.proxy(d.entry, { enforce: CONFIRMED }, 7));
    const start = { mode: 'enforce', generation: 7, stdioServers: ['files'], declaration: [...FIVE, 'stdioServersTrustedAsGate'].sort() };
    expect(await startsOf(d.dir)).toEqual([start]);
    const records = await readFileSinkRecords(d.sink);
    expect(sinkStarts(records)).toEqual([start]);
    expect(verifyEvidenceChain(records, { setting: SETTING })).toMatchObject({ ok: true, records: records.length });
    await verified(d.dir);
    // IDs and names only.
    const text = JSON.stringify(startsIn((await batchesOf(d.dir)).flat()));
    for (const secret of [process.execPath, PROXY_FIXTURES, d.dir, 'secret']) expect(text).not.toContain(secret);
  });

  it('watch mode: `declaration` is empty, so the start says that nobody confirmed the server', async () => {
    const d = await stdioDeployment();
    await stop(await d.proxy(d.entry));
    expect(await startsOf(d.dir)).toEqual([{ mode: 'watch', generation: 1, stdioServers: ['files'], declaration: [] }]);
    expect(d.lines.filter((line) => line === stdioServerLine('files'))).toHaveLength(1);
  });

  it('a remote server only: `stdioServers` is empty, and the statements are as given', async () => {
    const entry = await httpServer();
    const d = deployment([{ name: 'ok', inputSchema: { type: 'object' } }], 'remote');
    const { upstreamCode: _none, ...remote } = UNCONFIRMED;
    await stop(await d.proxy(entry, { enforce: remote }));
    await stop(await d.proxy(entry, { enforce: { ...remote, declaration: CONFIRMED.declaration } }, 2));
    expect(await startsOf(d.dir)).toEqual([
      { mode: 'enforce', generation: 1, stdioServers: [], declaration: FIVE },
      { mode: 'enforce', generation: 2, stdioServers: [], declaration: [...FIVE, 'stdioServersTrustedAsGate'].sort() },
    ]);
  });

  it('build and wrap mode: no start record, with the statement or without', async () => {
    const tool = { name: 'ping', description: 'Ping', inputSchema: { type: 'object' as const, properties: {} } };
    for (const [generation, enforce] of [[1, CONFIRMED], [2, UNCONFIRMED]] as const) {
      const built = deployment([tool], 'local');
      await stop(await startBuild({ name: 's', version: '1.0.0', tools: [{ ...tool, handler: () => 'pong' }], ...built.shared(generation), enforce } as never, built.internal()));
      const { McpServer } = await import('@modelcontextprotocol/server');
      const server = new McpServer({ name: 'wrapped', version: '1.0.0' });
      server.registerTool('ping', { description: 'Ping' }, () => ({ content: [{ type: 'text', text: 'pong' }] }));
      const listed = { name: 'ping', description: 'Ping', inputSchema: { type: 'object' as const, properties: {} } };
      const wrapped = deployment([listed], 'wrap');
      await stop(await startWrap(server, { ...wrapped.shared(generation), enforce } as never, wrapped.internal()));
      for (const d of [built, wrapped]) {
        const records = (await batchesOf(d.dir)).flat();
        expect([startsIn(records).length, writersIn(records).length]).toEqual([0, 1]);
      }
    }
  });

  it('a start that changes a key writes it with its own late writer record, under the new key setting', async () => {
    const d = await stdioDeployment();
    await stop(await d.proxy(d.entry, { enforce: CONFIRMED }));
    await stop(await d.proxy(d.entry, { enforce: CONFIRMED }, 2, SWITCHED));
    expect((await startsOf(d.dir)).map((s) => [s.generation, s.stdioServers])).toEqual([[1, ['files']], [2, ['files']]]);
    // The switch's announcement is on disk before it, in a batch of its own.
    const batches = await batchesOf(d.dir);
    const phases = batches.flat().flatMap((r) => (r.kind === 'evidence' ? [r.record.phase === 'checkpoint' ? (r.record as unknown as { reason: string }).reason : r.record.phase] : []));
    expect(phases.filter((phase) => phase === 'switch' || phase === 'start')).toEqual(['start', 'switch', 'start']);
    const records = await readFileSinkRecords(d.sink);
    expect(sinkStarts(records)).toHaveLength(2);
    expect(verifyEvidenceChain(records, { setting: { ...SETTING, contentKeyId: 'c1' } })).toMatchObject({ ok: true });
    await verified(d.dir);
  });

  it('one for each copy; none for a start the journal refuses', async () => {
    const d = await stdioDeployment();
    const copies = [await d.proxy(d.entry, { enforce: CONFIRMED }), await d.proxy(d.entry, { enforce: CONFIRMED })];
    // The same generation with another configuration: refused after its server started, and nothing is written.
    expect(await refusal(d.proxy(d.entry))).toBe(sameGenerationRefusal(1));
    for (const copy of copies) await stop(copy);
    expect((await startsOf(d.dir)).map((s) => s.mode)).toEqual(['enforce', 'enforce']);
    const ids = startsIn((await batchesOf(d.dir)).flat()).map((s) => s.decisionId);
    expect(new Set(ids).size).toBe(2);
  });
});

// ─── GW-E4: the store ──────────────────────────────────────────────────────────

describe('GW-E4: the store alone writes it, and every reader takes it', () => {
  const START = { stdioServers: ['files'], declaration: ['stdioServersTrustedAsGate'] };
  async function open(dir: string, start?: WriterIdentity['start']): Promise<FileStateStore> {
    const store = createFileStateStore({
      durableWaitTimeoutMs: 30_000, dir, fileOps: createFileOps(), locks: memoryLocks(), clock: createGateClock({ wall: () => T0 }), setting: SETTING, policyHash: POLICY_HASH, idleFlushMs: 1,
      identity: { generation: 1, fingerprint: digestTag('sha384', 'f1'), manifest: null, mode: 'enforce', ...(start === undefined ? {} : { start }) }, log: () => undefined,
    });
    await store.open();
    return store;
  }
  const home = async (): Promise<string> => {
    const h = await journalHome('mcpack-start-');
    cleanups.push(() => rmSync(h.root, { recursive: true, force: true }));
    return h.dir;
  };

  it('a batch of a caller that carries the phase is refused, alone or with others, and writes nothing', async () => {
    const dir = await home();
    const store = await open(dir, START);
    const forged = buildGateEvidence({ ts: T0, phase: 'start', decisionId: 'wr_forged', policyHash: POLICY_HASH, start: { mode: 'enforce', generation: 1, ...START } });
    expect(await store.commit({ put: { [evidenceKey(forged)]: forged } })).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(await store.commit({ put: { 'usage/a': 1, [evidenceKey(forged)]: forged } })).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(await store.get('usage/a')).toBeUndefined();
    // Nor is the copy's own a key anyone can read or expect.
    const [own] = startsIn((await batchesOf(dir)).flat());
    expect(await store.get(evidenceKey({ decisionId: own!.decisionId, phase: 'start' } as never))).toBeUndefined();
    await store.close();
    expect(await startsOf(dir)).toEqual([{ mode: 'enforce', generation: 1, ...START }]);
  });

  it('a journal without one opens, and gets one from the next proxy copy; a discard list counts it as no call, hold or approval', async () => {
    const dir = await home();
    await (await open(dir)).close();
    expect(await startsOf(dir).catch(() => 'a writer record without one')).toBe('a writer record without one');
    const before = (await batchesOf(dir)).flat().length;
    await (await open(dir, START)).close();
    expect(startsIn((await batchesOf(dir)).flat())).toHaveLength(1);
    await (await open(dir)).close();
    const { list } = await discardListAfter(join(dir, JOURNAL_FILE), before, createFileOps());
    expect(list.batches[0]).toMatchObject({ calls: [], holds: [], approvals: [] });
    await verified(dir);
  });

  it('it outlives a compaction that drops the writer record: the sink still gets it, the chain goes on, and the journal opens and verifies', async () => {
    const dir = await home();
    const store = await open(dir, START);
    expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    expect(writersIn((await batchesOf(dir)).flat())).toEqual([]);
    const sink = fileEvidenceSink({ dir: at('sink') });
    const buffer = new EvidenceBuffer({ limitBytes: 1e9, log: () => undefined });
    const drain = createEvidenceDrain({ store, sink, buffer, sinkTimeoutMs: 30_000, gateNow: () => T0, delayMs: 1, pollMs: 20, sendIntervalMs: 0 });
    const position = readPosition(await store.get('mcpack/sink'));
    await buffer.start({ freeBytes: async () => 1e12, ackedEvidenceSeq: position.evidenceSeq });
    await drain.start(position);
    await vi.waitFor(() => expect(drain.status().position.evidenceSeq).toBe(buffer.headEvidenceSeq), { timeout: 60_000 });
    await drain.stop();
    await store.close();
    const records = await readFileSinkRecords(sink.destination.replace(/^file:/, ''));
    expect(sinkStarts(records)).toEqual([{ mode: 'enforce', generation: 1, ...START }]);
    expect(verifyEvidenceChain(records, { setting: SETTING })).toMatchObject({ ok: true, records: records.length });
    await (await open(dir, START)).close();
    await verified(dir);
  });

  it('the largest one, 64 servers with IDs of 64 characters and every statement, is far below the record limit', async () => {
    const dir = await home();
    const stdioServers = Array.from({ length: 64 }, (_, i) => `s${String(i).padStart(2, '0')}${'x'.repeat(61)}`);
    const store = await open(dir, { stdioServers, declaration: [...DECLARATION_NAMES].sort() });
    await store.close();
    const [record] = (await batchesOf(dir)).flat().flatMap((r) => (r.kind === 'evidence' && r.record.phase === 'start' ? [r.record] : []));
    expect((record as unknown as Start).start.stdioServers).toEqual(stdioServers);
    expect(recordBytesOf(evidenceKey(record as never), record)).toBeLessThan(PERSISTED_LIMITS.recordBytes / 2);
  });
});
