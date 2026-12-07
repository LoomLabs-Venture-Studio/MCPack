// A post-verification fixture. Each loopback listener has its own fixed identity.
// Both use the real gate and the same in-memory store. No HTTP identity input.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Gate } from '../src/gate.ts';
import { principalFromAuthInfo } from '../src/identity.ts';
import { MemoryStateStore } from '../src/state-store.ts';

let effects = 0;
const tool = 'read_fixture';
const hidden = 'read_restricted_fixture';
const gate = new Gate({
  tools: [tool, hidden].map(name => ({
    name, description: 'Read a fixture record', inputSchema: { type: 'object', properties: {} },
    handler: async () => { effects++; return 'read'; },
  })),
  rulebook: { roles: { reader: [tool], supervisor: [tool, hidden] },
    needsPlan: [tool, hidden], amountArg: {}, caps: {} },
  roleFor: principal => principal.scopes[0],
  holdMode: 'poll', surface: 'call-tool', durability: { kind: 'none', state: new MemoryStateStore() },
});
const listeners = [];
const clients = [];
async function connect(tenant, role) {
  const principal = principalFromAuthInfo({
    clientId: 'fixture-client', scopes: [role],
    extra: { iss: 'fixture-issuer', sub: 'fixture-subject', tenant },
  });
  const server = createServer(toNodeHandler(createMcpHandler(gate.factory(() => principal))));
  listeners.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new Client({ name: 'fixture', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  clients.push(client);
  const endpoint = new URL('http://127.0.0.1:' + server.address().port + '/mcp');
  await client.connect(new StreamableHTTPClientTransport(endpoint), { timeout: 5000 });
  return client;
}
const counts = { pass: 0, fail: 0 };
function check(id, matched, observations) {
  const outcome = matched && effects === 0 ? 'pass' : 'fail';
  counts[outcome]++;
  console.log(JSON.stringify({ id, outcome, ...observations, effects }));
}
const call = (client, name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
const wrap = (client, name, args) => call(client, 'call_tool', { name, arguments: args });
const text = reply => reply.content[0].text;
const shape = reply => ({ isError: reply.isError, content: reply.content.map(block => block.type) });
const sameShape = (a, b) => JSON.stringify(shape(a)) === JSON.stringify(shape(b));
const failureText = reply => text(reply).replace(/\(decision dec_[a-f0-9-]+\)$/, '(decision)');
let stage = 'connect';
try {
  const owner = await connect('one', 'supervisor');
  const reader = await connect('two', 'reader');
  const plan = JSON.parse(text(await call(owner, 'declare_intent', {
    goal: 'Read fixture', tools: [tool], max_calls: 1, max_amount: 0,
  })));
  if (plan.status !== 'approved' || typeof plan.plan_handle !== 'string') throw new Error('plan setup');
  console.log(JSON.stringify({ protocolPin: '2026-07-28', transport: 'loopback HTTP', principals: 2, sharedGate: true, store: 'memory' }));
  stage = 'tenant-plan';
  const foreign = await wrap(reader, tool, { plan_handle: plan.plan_handle });
  const unknown = await wrap(reader, tool, { plan_handle: 'fixture-unissued' });
  const equal = failureText(foreign) === failureText(unknown) && sameShape(foreign, unknown);
  check(stage, foreign.isError && unknown.isError && equal && /not valid for this caller/.test(text(foreign)),
    { foreignRefused: !!foreign.isError, unknownRefused: !!unknown.isError, equalAfterDecisionId: equal });
  stage = 'role-hidden';
  const direct = await call(reader, hidden, {});
  const inner = await wrap(reader, hidden, {});
  const absent = await wrap(reader, 'absent_fixture', {});
  const opaque = [direct, inner, absent].every((reply, i) =>
    reply.isError && text(reply) === 'Unknown tool: ' + [hidden, hidden, 'absent_fixture'][i]);
  check(stage, opaque && sameShape(direct, inner) && sameShape(inner, absent), { opaque });
  stage = 'role-search';
  async function results(client) {
    const result = await call(client, 'search_tools', { query: 'fixture' });
    return JSON.parse(text(result)).tools.map(entry => entry.name);
  }
  const baseline = await results(owner);
  const visible = await results(reader);
  check(stage, baseline.includes(hidden) && visible.includes(tool) && !visible.includes(hidden),
    { presentForOwner: baseline.includes(hidden), presentForReader: visible.includes(hidden) });
  console.log(JSON.stringify({ summary: counts, total: counts.pass + counts.fail, effects }));
  process.exitCode = counts.fail ? 1 : 0;
} catch (error) {
  console.log(JSON.stringify({ incomplete: true, stage, errorClass: error.name }));
  process.exitCode = 2;
} finally {
  await Promise.all(clients.map(client => client.close()));
  await Promise.all(listeners.map(server => new Promise(resolve => server.close(resolve))));
}
