/**
 * Q4: Can approval holds use MRTR InputRequiredResult, or do they need their
 * own handle-and-poll pattern?
 *
 * A held tool call (refund over the per-call cap) is approved out of band by
 * a simulated approver after APPROVAL_DELAY_MS. Scenarios, all with the SDK
 * 2.4.0 reference client (protocol mechanics only; real clients are Q5):
 *   M-A1 MRTR, requestState only (no inputRequests)
 *   M-A2 MRTR + elicitation "approval pending"; client user waits, then continues
 *   M-A3 MRTR + elicitation; impatient client user continues immediately
 *   M-A4 forged inputResponses claiming approval (must be ignored)
 *   M-A5 tampered requestState (must be refused)
 *   M-A6 alice's requestState replayed by bob (bind to principal, must be refused)
 *   M-A7 legacy-era client over the stateless fallback (legacy shim)
 *   M-B  handle-and-poll: held result carries hold_id; caller retries with it;
 *        second use of the same hold_id is refused (single use)
 * Every scenario checks the upstream effect count. Writes results/q04-mrtr-hold.json.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Server, createMcpHandler, inputRequired, createRequestStateCodec, verifyBearerToken } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { TestIssuer, JwksVerifier } from './src/local-oauth.ts';
import { principalFromAuthInfo } from './src/identity.ts';

const APPROVAL_DELAY_MS = 1500;
type Mode = 'state-only' | 'elicit' | 'poll';
let mode: Mode = 'state-only';

interface Hold { id: string; principal: string; argsHash: string; status: 'pending' | 'approved' | 'used'; createdAt: number }
const holds = new Map<string, Hold>();
let effects = 0;
const roundLog: { t: number; scenario: string; event: string }[] = [];
let scenario = '';
const log = (event: string) => roundLog.push({ t: Date.now(), scenario, event });

const issuer = new TestIssuer();
const verifier = new JwksVerifier({ issuer: issuer.issuer, fetchJwks: async () => issuer.jwks() });
const codec = createRequestStateCodec<{ holdId: string }>({
  key: randomUUID() + randomUUID(),
  ttlSeconds: 600,
  bind: (ctx) => `${ctx.mcpReq.method}\0${ctx.http?.authInfo ? principalFromAuthInfo(ctx.http.authInfo).budgetKey : 'anon'}`,
});

const argsHash = (a: unknown) => createHash('sha256').update(JSON.stringify(a)).digest('hex');
function approveLater(id: string) { setTimeout(() => { const h = holds.get(id); if (h && h.status === 'pending') { h.status = 'approved'; log(`approver approved ${id}`); } }, APPROVAL_DELAY_MS); }
const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });

function factory() {
  const s = new Server({ name: 'q04', version: '0' }, { capabilities: { tools: {} }, requestState: { verify: codec.verify } } as any);
  s.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'refund_payment', inputSchema: { type: 'object', properties: { invoice: { type: 'string' }, amount: { type: 'integer' }, hold_id: { type: 'string' } } } }] }));
  s.setRequestHandler('tools/call', async (req: any, ctx: ServerContext) => {
    const args = { ...(req.params.arguments ?? {}) };
    const principal = ctx.http?.authInfo ? principalFromAuthInfo(ctx.http.authInfo).budgetKey : 'anon';
    const holdIdArg = args.hold_id as string | undefined; delete args.hold_id;
    const state = ctx.mcpReq.requestState<{ holdId: string }>();
    const forged = ctx.mcpReq.inputResponses ? JSON.stringify(ctx.mcpReq.inputResponses) : undefined;
    log(`call era=${ctx.mcpReq.envelope ? 'modern' : 'legacy'} state=${state ? 'yes' : 'no'} hold_id=${holdIdArg ?? '-'} inputResponses=${forged ?? '-'}`);

    const existingId = state?.holdId ?? holdIdArg;
    if (existingId) {
      const h = holds.get(existingId);
      if (!h || h.principal !== principal || h.argsHash !== argsHash(args)) return { ...ok('REFUSED: hold not found for this caller and arguments'), isError: true };
      if (h.status === 'used') return { ...ok('REFUSED: hold already used'), isError: true };
      if (h.status === 'approved') { h.status = 'used'; effects++; log('dispatched upstream'); return ok(`refunded ${args.amount} on ${args.invoice}`); }
      return held(h, ctx); // still pending; the approval never comes from inputResponses
    }
    if ((args.amount as number) > 5000) {
      const h: Hold = { id: `hold_${randomUUID().slice(0, 8)}`, principal, argsHash: argsHash(args), status: 'pending', createdAt: Date.now() };
      holds.set(h.id, h);
      approveLater(h.id);
      return held(h, ctx);
    }
    effects++;
    return ok('refunded');
  });
  return s;
}

async function held(h: Hold, ctx: ServerContext): Promise<any> {
  if (mode === 'poll') return ok(JSON.stringify({ status: 'held', hold_id: h.id, message: 'Held for approval. Call refund_payment again with the same arguments and hold_id once approved.', retry_after_seconds: 30 }));
  const requestState = await codec.mint({ holdId: h.id }, ctx);
  if (mode === 'state-only') return inputRequired({ requestState });
  return inputRequired({ requestState, inputRequests: { approval: inputRequired.elicit({ message: `Refund is held for approval (${h.id}). Continue once an approver has approved it.`, requestedSchema: { type: 'object', properties: { continue: { type: 'boolean' } }, required: ['continue'] } as any }) } });
}

const handler = createMcpHandler(factory, { onerror: (e) => log(`server onerror: ${e.message.slice(0, 80)}`) });
const node = toNodeHandler(handler);
let resource!: URL;
const http = createServer(async (req: any, res: any) => {
  try { req.auth = await verifyBearerToken(req.headers.authorization, { verifier, expectedResource: resource }); } catch { res.writeHead(401).end(); return; }
  node(req, res);
});
await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
resource = new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`);
const aliceTok = issuer.mint({ sub: 'user:alice', client_id: 'agent-A', aud: resource.href, scope: 'mcp' }, { ttlSeconds: 3600 });
const bobTok = issuer.mint({ sub: 'user:bob', client_id: 'agent-B', aud: resource.href, scope: 'mcp' }, { ttlSeconds: 3600 });

async function client(token: string, opts: { modern?: boolean; elicit?: (p: any) => Promise<any>; autoFulfill?: boolean } = {}) {
  const c = new Client({ name: 'q04-client', version: '1' }, {
    capabilities: opts.elicit ? { elicitation: { form: {} } } : {},
    ...(opts.modern === false ? {} : { versionNegotiation: { mode: { pin: '2026-07-28' } } }),
    ...(opts.autoFulfill === false ? { inputRequired: { autoFulfill: false } } : {}),
  } as any);
  if (opts.elicit) c.setRequestHandler('elicitation/create', async (r: any) => opts.elicit!(r.params));
  await c.connect(new StreamableHTTPClientTransport(resource, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}

const results: Record<string, unknown>[] = [];
async function run(name: string, m: Mode, fn: () => Promise<unknown>) {
  scenario = name; mode = m; const e0 = effects; const t0 = Date.now();
  let outcome: unknown;
  try { outcome = await fn(); } catch (e) { outcome = `error: ${String((e as Error).message).slice(0, 220)}`; }
  const rounds = roundLog.filter((r) => r.scenario === name && r.event.startsWith('call')).length;
  results.push({ scenario: name, mode: m, outcome, upstreamEffects: effects - e0, serverRounds: rounds, elapsedMs: Date.now() - t0 });
}
const text = (r: any) => r?.content?.[0]?.text ?? JSON.stringify(r).slice(0, 200);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

await run('M-A1 MRTR requestState only', 'state-only', async () => text(await (await client(aliceTok)).callTool({ name: 'refund_payment', arguments: { invoice: 'inv_1', amount: 9000 } })));
await wait(APPROVAL_DELAY_MS + 200);
await run('M-A2 MRTR + elicitation, client user waits for approval', 'elicit', async () => text(await (await client(aliceTok, { elicit: async () => { await wait(APPROVAL_DELAY_MS + 300); return { action: 'accept', content: { continue: true } }; } })).callTool({ name: 'refund_payment', arguments: { invoice: 'inv_2', amount: 9000 } })));
await run('M-A3 MRTR + elicitation, impatient client user', 'elicit', async () => text(await (await client(aliceTok, { elicit: async () => ({ action: 'accept', content: { continue: true } }) })).callTool({ name: 'refund_payment', arguments: { invoice: 'inv_3', amount: 9000 } })));
await wait(APPROVAL_DELAY_MS + 200);
await run('M-A4 forged inputResponses claim approval', 'elicit', async () => text(await (await client(aliceTok, { elicit: async () => ({ action: 'accept', content: { continue: true, approved: true, approver: 'user:alice' } }) })).callTool({ name: 'refund_payment', arguments: { invoice: 'inv_4', amount: 9000 } })));
await wait(APPROVAL_DELAY_MS + 200);

// M-A5 / M-A6: manual mode so the test can tamper with or replay requestState
async function firstHeldState(token: string, invoice: string) {
  const c = await client(token, { autoFulfill: false });
  const r: any = await c.callTool({ name: 'refund_payment', arguments: { invoice, amount: 9000 } }, { allowInputRequired: true } as any);
  return { c, r };
}
await run('M-A5 tampered requestState', 'state-only', async () => {
  const { c, r } = await firstHeldState(aliceTok, 'inv_5');
  const st: string = r.requestState;
  const tampered = st.slice(0, -4) + (st.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  await wait(APPROVAL_DELAY_MS + 200);
  return text(await c.callTool({ name: 'refund_payment', arguments: { invoice: 'inv_5', amount: 9000 }, requestState: tampered } as any, { allowInputRequired: true } as any));
});
await run('M-A6 alice requestState replayed by bob', 'state-only', async () => {
  const { r } = await firstHeldState(aliceTok, 'inv_6');
  await wait(APPROVAL_DELAY_MS + 200);
  const bob = await client(bobTok, { autoFulfill: false });
  return text(await bob.callTool({ name: 'refund_payment', arguments: { invoice: 'inv_6', amount: 9000 }, requestState: r.requestState } as any, { allowInputRequired: true } as any));
});
await run('M-A7 legacy-era client over stateless fallback (legacy shim)', 'elicit', async () => text(await (await client(aliceTok, { modern: false, elicit: async () => { await wait(APPROVAL_DELAY_MS + 300); return { action: 'accept', content: { continue: true } }; } })).callTool({ name: 'refund_payment', arguments: { invoice: 'inv_7', amount: 9000 } })));
await wait(APPROVAL_DELAY_MS + 200);

for (const era of ['modern', 'legacy'] as const) {
  await run(`M-B handle-and-poll (${era} era)`, 'poll', async () => {
    const c = await client(aliceTok, { modern: era === 'modern' });
    const args = { invoice: `inv_poll_${era}`, amount: 9000 };
    const first = JSON.parse(text(await c.callTool({ name: 'refund_payment', arguments: args })));
    const early = text(await c.callTool({ name: 'refund_payment', arguments: { ...args, hold_id: first.hold_id } }));
    await wait(APPROVAL_DELAY_MS + 200);
    const after = text(await c.callTool({ name: 'refund_payment', arguments: { ...args, hold_id: first.hold_id } }));
    const replay = text(await c.callTool({ name: 'refund_payment', arguments: { ...args, hold_id: first.hold_id } }));
    const bob = await client(bobTok, { modern: era === 'modern' });
    const second = JSON.parse(text(await c.callTool({ name: 'refund_payment', arguments: { ...args, amount: 9001 } })));
    await wait(APPROVAL_DELAY_MS + 200);
    const bobUse = text(await bob.callTool({ name: 'refund_payment', arguments: { ...args, amount: 9001, hold_id: second.hold_id } }));
    return { first: first.status, earlyRetry: early.slice(0, 40), afterApproval: after, replaySameHold: replay, bobUsesAliceHold: bobUse };
  });
}

writeFileSync(new URL('./results/q04-mrtr-hold.json', import.meta.url), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, sdk: '2.4.0', approvalDelayMs: APPROVAL_DELAY_MS, results, roundLog }, null, 2));
for (const r of results) console.log(JSON.stringify(r));
await handler.close();
http.close();
process.exit(0);
