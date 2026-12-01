/**
 * Q10 latency benchmark, implementing 16-THRESHOLDS.md section 4 exactly.
 *
 * Variants: B0 (v1.1 createMCPackServer, SDK 1.27.1), B1 (bare SDK 2.4.0
 * Server), G0 (gate, no durable writes), G1 (gate, per-record fsync, two
 * files), G2 (gate, group commit, two files), G2s (gate, group commit, one
 * shared file). L1 harness: SDK client + server in one process over the
 * in-memory transport. W1 (gated tools/call to a no-op handler, ~200-byte
 * args) is the budget workload. Closed loop, N = 1, 8, 32, 128. 2,000 warm-up
 * calls, then 20,000 measured (5,000 for fsync cells). 5 repetitions,
 * interleaved across variants. Reference fsync: Node async fs.fsync, single
 * writer, measured at the start and end of the session.
 *
 * Also: W2 (search_tools) at N=1 for context, and ES256 token verification
 * cost (identity at the HTTP edge) for the CPU term.
 *
 * Run (repo root `npm run build` first):  node bench/latency-bench.ts [--quick]
 * Writes results/q10-latency.json.
 */
import { mkdtempSync, rmSync, openSync, writeSync, closeSync, fsync, unlinkSync, statfsSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { Server, InMemoryTransport } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { buildSyntheticTools, QUERIES, percentile, w1Args } from '../src/corpus.ts';
import { Gate } from '../src/gate.ts';
import type { GateTool, Durability } from '../src/gate.ts';
import { MemoryStateStore, FileStateStore } from '../src/state-store.ts';
import { EvidenceBuffer } from '../src/evidence.ts';
import { Journal } from '../src/journal.ts';
import { staticPrincipal } from '../src/identity.ts';
import { TestIssuer, JwksVerifier } from '../src/local-oauth.ts';

const QUICK = process.argv.includes('--quick');
const REPS = QUICK ? 1 : 5;
const CONC = QUICK ? [1, 32] : [1, 8, 32, 128];
const WARM = QUICK ? 200 : 2000;
const MEASURED = QUICK ? 1000 : 20000;
const MEASURED_FSYNC = QUICK ? 300 : 5000;
const SCRATCH = process.env.MCPACK_BENCH_DIR ?? tmpdir();

const rootRequire = createRequire(new URL('../../../../../package.json', import.meta.url));
const V1 = {
  Client: (await import(rootRequire.resolve('@modelcontextprotocol/sdk/client/index.js'))).Client,
  InMemory: (await import(rootRequire.resolve('@modelcontextprotocol/sdk/inMemory.js'))).InMemoryTransport,
};
const { createMCPackServer } = await import(new URL('../../../../../dist/index.js', import.meta.url).href);

const corpus = buildSyntheticTools(50);
const BENCH_TOOL = { name: 'bench_noop', description: 'Benchmark no-op tool that records a payment note.', inputSchema: { type: 'object' as const, required: ['customer_id', 'amount'], properties: { customer_id: { type: 'string' }, amount: { type: 'integer' }, currency: { type: 'string' }, note: { type: 'string' }, idem: { type: 'string' } } } };
const NOOP_TEXT = 'ok: recorded benchmark call, nothing else happened.'; // ~50 bytes
const argBytes = Buffer.byteLength(JSON.stringify(w1Args(1)));

type CallFn = (i: number) => Promise<unknown>;
interface Harness { call: CallFn; search: (i: number) => Promise<unknown>; close: () => Promise<void>; era: string; stats?: () => Record<string, unknown> }

// ── harness builders ─────────────────────────────────────────────────────────
async function sdk2Client(server: Server): Promise<{ client: any; era: string }> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  let client = new Client({ name: 'bench', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } } as any);
  try { await client.connect(b); return { client, era: 'modern' }; } catch {
    const [a2, b2] = InMemoryTransport.createLinkedPair();
    await server.close().catch(() => {});
    await server.connect(a2);
    client = new Client({ name: 'bench', version: '0' });
    await client.connect(b2);
    return { client, era: 'legacy' };
  }
}

async function makeB0(): Promise<Harness> {
  const tools = [...corpus, BENCH_TOOL].map((t) => ({ ...t, handler: async () => NOOP_TEXT }));
  const { server, handle } = createMCPackServer({ name: 'b0', version: '1.1.0', tools });
  const [a, b] = V1.InMemory.createLinkedPair();
  await server.connect(a);
  const client = new V1.Client({ name: 'bench', version: '0' });
  await client.connect(b);
  return {
    era: 'legacy (SDK 1.27.1)',
    call: (i) => client.callTool({ name: 'bench_noop', arguments: w1Args(i) }),
    search: (i) => client.callTool({ name: 'search_tools', arguments: { query: QUERIES[i % QUERIES.length] } }),
    close: async () => { await client.close(); handle.destroy(); },
  };
}

async function makeB1(): Promise<Harness> {
  const server = new Server({ name: 'b1', version: '0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({ tools: [BENCH_TOOL as any] }));
  server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: NOOP_TEXT }] }));
  const { client, era } = await sdk2Client(server);
  return { era, call: (i) => client.callTool({ name: 'bench_noop', arguments: w1Args(i) }), search: (i) => client.callTool({ name: 'bench_noop', arguments: w1Args(i) }), close: () => client.close() };
}

async function makeGate(kind: 'G0' | 'G1' | 'G2' | 'G2s' | 'G2s-lazy'): Promise<Harness> {
  const dir = mkdtempSync(join(SCRATCH, `mcpack-bench-${kind}-`));
  let durability: Durability;
  const argKey = randomBytes(32);
  let journals: Journal[] = [];
  if (kind === 'G0') durability = { kind: 'none', state: new MemoryStateStore() };
  else if (kind === 'G2s' || kind === 'G2s-lazy') {
    const { journal, recovery } = Journal.open(join(dir, 'journal.log'), 'group');
    const shared = { journal, recovery };
    durability = { kind: 'shared', state: FileStateStore.open('', 'group', shared), evidence: EvidenceBuffer.open('', 'group', argKey, shared), journal };
    journals = [journal];
  } else {
    const mode = kind === 'G1' ? 'per-record' : 'group';
    const state = FileStateStore.open(join(dir, 'state.log'), mode);
    const evidence = EvidenceBuffer.open(join(dir, 'evidence.log'), mode, argKey);
    durability = { kind: 'two-files', state, evidence };
    journals = [state.journal, evidence.journal];
  }
  const tools: GateTool[] = [...corpus, BENCH_TOOL].map((t) => ({ ...(t as any), handler: async () => NOOP_TEXT }));
  const gate = new Gate({
    tools,
    rulebook: { roles: { bench: '*' }, needsPlan: ['bench_noop'], amountArg: { bench_noop: 'amount' }, caps: {} },
    roleFor: () => 'bench',
    durability,
    buildEvidenceInMemory: kind === 'G0',
    lazyCompletion: kind === 'G2s-lazy',
    argKey,
  });
  // Seed one approved plan with a budget that never runs out during the benchmark.
  const principal = staticPrincipal('bench');
  const handle = `pln_${randomBytes(24).toString('base64url')}`;
  const planKey = `plan:${createHash('sha256').update(handle).digest('base64url')}`;
  await durability.state.commit({ put: { [planKey]: { id: 'plan_bench', principalKey: principal.budgetKey, tools: ['bench_noop'], maxCalls: Number.MAX_SAFE_INTEGER, maxAmount: Number.MAX_SAFE_INTEGER, usedCalls: 0, usedAmount: 0, status: 'approved', expiresAt: Date.now() + 24 * 3600_000, policyHash: gate.policyHash, goal: 'benchmark' } } });
  const server = gate.factory(() => principal)() as Server;
  const { client, era } = await sdk2Client(server);
  return {
    era,
    call: (i) => client.callTool({ name: 'bench_noop', arguments: { ...w1Args(i), plan_handle: handle } }),
    search: (i) => client.callTool({ name: 'search_tools', arguments: { query: QUERIES[i % QUERIES.length] } }),
    stats: () => ({ fsyncs: journals.reduce((s, j) => s + j.fsyncCount, 0), records: journals.reduce((s, j) => s + j.recordCount, 0) }),
    close: async () => { await client.close(); for (const j of journals) await j.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const builders: Record<string, () => Promise<Harness>> = { B0: makeB0, B1: makeB1, G0: () => makeGate('G0'), G1: () => makeGate('G1'), G2: () => makeGate('G2'), G2s: () => makeGate('G2s'), 'G2s-lazy': () => makeGate('G2s-lazy') };
const FSYNC_VARIANTS = new Set(['G1', 'G2', 'G2s', 'G2s-lazy']);
// 'G2s-lazy' is a supplementary design measured alongside the pre-registered variants; it is not used in the acceptance lines.
const VARIANTS = ['B0', 'B1', 'G0', 'G1', 'G2', 'G2s', 'G2s-lazy'];

// ── closed-loop runner ───────────────────────────────────────────────────────
async function closedLoop(fn: CallFn, conc: number, warm: number, measured: number) {
  const total = warm + measured;
  const samples: number[] = [];
  let next = 0;
  const t0 = performance.now();
  let tMeasureStart = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= total) return;
      if (i === warm) tMeasureStart = performance.now();
      const s = performance.now();
      const r: any = await fn(i);
      if (r?.isError) throw new Error(`call failed: ${JSON.stringify(r).slice(0, 200)}`);
      if (i >= warm) samples.push(performance.now() - s);
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  const wall = performance.now() - (tMeasureStart || t0);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return { n: samples.length, p50: r3(percentile(samples, 50)), p95: r3(percentile(samples, 95)), p99: r3(percentile(samples, 99)), p999: r3(percentile(samples, 99.9)), max: r3(Math.max(...samples)), throughputPerSec: Math.round(samples.length / (wall / 1000)) };
}

async function rawFsync(iterations: number): Promise<number> {
  const dir = mkdtempSync(join(SCRATCH, 'mcpack-bench-fsync-'));
  const p = join(dir, 'f.log');
  const fd = openSync(p, 'a');
  const buf = Buffer.alloc(256, 'x');
  const s: number[] = [];
  for (let i = 0; i < iterations + 50; i++) {
    writeSync(fd, buf);
    const t0 = performance.now();
    await new Promise<void>((res, rej) => fsync(fd, (e) => (e ? rej(e) : res())));
    if (i >= 50) s.push(performance.now() - t0);
  }
  closeSync(fd); unlinkSync(p); rmSync(dir, { recursive: true, force: true });
  return Math.round(percentile(s, 99) * 1000) / 1000;
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };

// ── session ──────────────────────────────────────────────────────────────────
const fs0 = statfsSync(SCRATCH);
/**
 * Never write an absolute local path into the results (QA L-9). Inside the
 * repo, record the path relative to the repo root. Outside it (temp dirs often
 * embed the user name), record only where the path came from.
 */
function describeScratch(dir: string): string {
  const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
  const rel = relative(repoRoot, resolve(dir));
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  return `${process.env.MCPACK_BENCH_DIR ? 'MCPACK_BENCH_DIR' : 'os.tmpdir()'} (outside the repo; path not recorded)`;
}
const session = { startedAt: new Date().toISOString(), node: process.version, libuv: process.versions.uv, scratch: describeScratch(SCRATCH), freeBytesAtStart: fs0.bavail * fs0.bsize, w1ArgBytes: argBytes, reps: REPS, conc: CONC, warm: WARM, measured: MEASURED, measuredFsync: MEASURED_FSYNC, quick: QUICK };
console.error('session', session);

const fsyncRefStart: number[] = [];
for (let r = 0; r < REPS; r++) fsyncRefStart.push(await rawFsync(QUICK ? 200 : 1000));
console.error('fsync p99 (start, per rep ms):', fsyncRefStart);

// ES256 verification cost (identity at the HTTP edge)
const issuer = new TestIssuer();
const verifier = new JwksVerifier({ issuer: issuer.issuer, fetchJwks: async () => issuer.jwks() });
const tok = issuer.mint({ sub: 'user:bench', client_id: 'bench', aud: 'http://127.0.0.1/mcp', scope: 'mcp' }, { ttlSeconds: 3600 });
await verifier.verifyAccessToken(tok);
const jwt: number[] = [];
for (let i = 0; i < 5000; i++) { const t0 = performance.now(); await verifier.verifyAccessToken(tok); jwt.push(performance.now() - t0); }
const jwtVerify = { p50: percentile(jwt, 50), p99: percentile(jwt, 99) };
console.error('ES256 verify ms', jwtVerify);

const runs: any[] = [];
for (let rep = 0; rep < REPS; rep++) {
  for (const conc of CONC) {
    for (const v of VARIANTS) {
      const h = await builders[v]!();
      const measured = FSYNC_VARIANTS.has(v) ? MEASURED_FSYNC : MEASURED;
      const r = await closedLoop(h.call, conc, WARM, measured);
      const st = h.stats?.();
      await h.close();
      runs.push({ workload: 'W1', variant: v, conc, rep, era: h.era, ...r, ...(st ? { fsyncs: st.fsyncs, records: st.records, recordsPerFsync: st.fsyncs ? Math.round((Number(st.records) / Number(st.fsyncs)) * 10) / 10 : null } : {}) });
      console.error(`rep ${rep} N=${conc} ${v}: p50 ${r.p50} p99 ${r.p99} ms, ${r.throughputPerSec}/s ${st ? `recs/fsync ${(Number(st.records) / Math.max(1, Number(st.fsyncs))).toFixed(1)}` : ''}`);
    }
  }
}
// W2 (search_tools) context at N=1
for (const v of ['B0', 'G0']) {
  const h = await builders[v]!();
  runs.push({ workload: 'W2', variant: v, conc: 1, rep: 0, era: h.era, ...(await closedLoop(h.search, 1, WARM, QUICK ? 1000 : 5000)) });
  await h.close();
}

const fsyncRefEnd: number[] = [];
for (let r = 0; r < REPS; r++) fsyncRefEnd.push(await rawFsync(QUICK ? 200 : 1000));
const fsyncP99 = median([...fsyncRefStart, ...fsyncRefEnd]);

// ── cell summary and acceptance (section 4.6) ────────────────────────────────
const cells: Record<string, any> = {};
for (const v of VARIANTS) for (const conc of CONC) {
  const rs = runs.filter((r) => r.workload === 'W1' && r.variant === v && r.conc === conc);
  const p99s = rs.map((r) => r.p99);
  cells[`${v}@${conc}`] = { variant: v, conc, p99Median: median(p99s), p99Min: Math.min(...p99s), p99Max: Math.max(...p99s), p50Median: median(rs.map((r) => r.p50)), throughputMedian: median(rs.map((r) => r.throughputPerSec)), recordsPerFsyncMedian: rs[0]?.recordsPerFsync !== undefined ? median(rs.map((r) => r.recordsPerFsync ?? 0)) : undefined };
}
const added = (v: string, c: number) => Math.round((cells[`${v}@${c}`].p99Median - cells[`B1@${c}`].p99Median) * 1000) / 1000;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const bestDurable = (c: number) => (added('G2', c) <= added('G2s', c) ? 'G2' : 'G2s');
const acceptance = CONC.includes(32) ? {
  fsyncP99Ms: fsyncP99,
  line1_nonDurable: { addedP99AtN1: added('G0', 1), limitN1: 1, addedP99AtN32: added('G0', 32), limitN32: 2, pass: added('G0', 1) <= 1 && added('G0', 32) <= 2 },
  line2_durable: { best: bestDurable(32), addedP99AtN32: added(bestDurable(32), 32), limit: r3(2 * fsyncP99 + 2), pass: added(bestDurable(32), 32) <= 2 * fsyncP99 + 2 },
  addedP99VsB1: Object.fromEntries(['B0', 'G0', 'G1', 'G2', 'G2s', 'G2s-lazy'].map((v) => [v, Object.fromEntries(CONC.map((c) => [c, added(v, c)]))])),
} : null;

const out = { session: { ...session, finishedAt: new Date().toISOString() }, fsyncReference: { p99StartMs: fsyncRefStart, p99EndMs: fsyncRefEnd, medianP99Ms: fsyncP99 }, es256VerifyMs: jwtVerify, cells, acceptance, runs };
writeFileSync(new URL(`../results/q10-latency${QUICK ? '-quick' : ''}.json`, import.meta.url), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ fsyncP99, cells: Object.fromEntries(Object.entries(cells).map(([k, c]: any) => [k, `${c.p99Median} [${c.p99Min}-${c.p99Max}]`])), acceptance }, null, 1));
process.exit(0);
