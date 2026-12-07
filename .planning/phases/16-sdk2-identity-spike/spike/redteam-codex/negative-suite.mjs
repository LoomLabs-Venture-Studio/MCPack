// Runs only the sibling fake server. Stdout contains allowlisted observations only.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readJournal } from '../src/journal.ts';

const directory = fileURLToPath(new URL('.', import.meta.url));
const scratch = await mkdtemp(join(directory, '.fixture-'));
const server = fork(new URL('../src/test-server.ts', import.meta.url), [
  '--transport', 'stdio', '--surface', 'call-tool', '--hold-mode', 'poll',
  '--run-dir', scratch, '--stdio-test-fixture',
], { stdio: ['pipe', 'pipe', 'ignore', 'ipc'], env: {}, execArgv: [] });
const closed = once(server, 'close');
const ready = once(server, 'message', { signal: AbortSignal.timeout(8000) });
const inflight = new Map();
let nextId = 1;
const lines = createInterface({ input: server.stdout });
lines.on('line', line => {
  const message = JSON.parse(line);
  inflight.get(message.id)?.(message);
});
function rpc(method, params, escapeNonAscii = false) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      inflight.delete(id);
      reject(new Error('RPC deadline'));
    }, 8000);
    inflight.set(id, reply => {
      clearTimeout(timer);
      inflight.delete(id);
      resolve(reply);
    });
    const json = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const wire = escapeNonAscii ? json.replace(/[^\x00-\x7f]/g, c =>
      '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) : json;
    server.stdin.write(wire + '\n');
  });
}
const call = (name, args) => rpc('tools/call', { name, arguments: args });
const refund = args => call('call_tool', { name: 'refund_payment', arguments: args });
const tools = ['refund_payment'];
const planRequest = { goal: 'Review the fixture invoice', tools, max_calls: 2, max_amount: 8000 };
const declare = fields => call('declare_intent', fields);
const body = reply => JSON.parse(reply.result.content[0].text);
const denied = reply => reply.result?.isError === true;
const log = item => console.log(JSON.stringify(item));
const counts = { pass: 0, fail: 0 };
function check(id, pass, observed) {
  const outcome = pass ? 'pass' : 'fail';
  counts[outcome]++;
  log({ id, outcome, ...observed });
}
let stage = 'startup';
try {
  const [{ port, token }] = await ready;
  if (!Number.isInteger(port) || port <= 0 || typeof token !== 'string') throw new Error('fixture setup');
  function admin(path, { auth = true, method = 'GET' } = {}) {
    return fetch('http://127.0.0.1:' + port + path, {
      method, headers: auth ? { authorization: 'Bearer ' + token } : {},
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
  }
  async function effects() {
    const status = await admin('/status');
    const value = (await status.json()).effectCount;
    if (!status.ok || !Number.isSafeInteger(value)) throw new Error('effect oracle unavailable');
    return value;
  }
  async function refusal(id, send, expected) {
    stage = id;
    const before = await effects();
    const reply = await send();
    const effectDelta = await effects() - before;
    const toolError = denied(reply);
    const rpcCode = reply.error?.code ?? null;
    const expectedReply = typeof expected === 'number' ? rpcCode === expected :
      toolError && expected.test(reply.result.content[0].text);
    check(id, expectedReply && effectDelta === 0, { toolError, rpcCode, expectedReply, effectDelta });
  }
  const init = await rpc('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'local-contract-check', version: '1' },
  });
  const protocol = init.result?.protocolVersion;
  if (protocol !== '2025-11-25') throw new Error('unexpected protocol');
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const start = JSON.parse((await readFile(join(scratch, 'server.log.jsonl'), 'utf8')).split('\n')[0]);
  log({ environment: { node: process.version, sdk: start.sdkServer, protocol, transport: 'stdio', admin: 'loopback', effectCount: await effects() } });

  const listed = (await rpc('tools/list', {})).result.tools.map(tool => tool.name).sort();
  check('surface', JSON.stringify(listed) === JSON.stringify(['call_tool', 'declare_intent', 'search_tools']), { tools: listed });
  const agentless = await admin('/holds', { auth: false });
  check('admin-auth', agentless.status === 401, { http: agentless.status });
  await refusal('malformed-params', () => rpc('tools/call', {}), -32602);
  await refusal('unknown-method', () => rpc('fixture/unknown', {}), -32601);
  await refusal('wrapper-shape', () => call('call_tool', { name: 'list_invoices', arguments: [] }), /requires/);
  await refusal('unknown-tool', () => call('call_tool', { name: 'fixture_absent', arguments: {} }), /^Unknown tool: fixture_absent$/);
  const invoice = 'inv_fixture';
  await refusal('direct-no-plan', () => call('refund_payment', { invoice, amount: 1 }), /^PLAN_REQUIRED/);
  await refusal('wrapped-no-plan', () => refund({ invoice, amount: 1 }), /^PLAN_REQUIRED/);
  await refusal('unknown-handle', () => refund({ invoice, amount: 1, plan_handle: 'fixture-unissued' }), /not valid for this caller/);
  for (const [id, value] of [
    ['numeric-string', '1'], ['unicode-decimal-string', '１'], ['fraction', 1.5],
    ['negative', -1], ['unsafe-integer', 2 ** 53], ['json-null', null],
  ]) {
    await refusal(id, () => refund({ invoice, amount: value }), /invalid arguments/i);
  }
  await refusal('undeclared-field', () => refund({ invoice, amount: 1, fixtureNote: 'sample' }), /invalid arguments/i);
  for (const [id, changes] of [
    ['oversize-goal', { goal: 'x'.repeat(501) }], ['empty-tool-set', { tools: [] }],
    ['repeat-tool', { tools: [...tools, ...tools] }], ['fractional-budget', { max_calls: 1.5 }],
    ['short-expiry', { expires_in_seconds: 59 }], ['plan-extra-field', { note: 'sample' }],
  ]) {
    await refusal(id, () => declare({ ...planRequest, ...changes }), /invalid declare_intent/);
  }
  await refusal('unavailable-plan-tool', () => declare({ ...planRequest, tools: ['fixture_absent'] }), /^Plan denied/);

  stage = 'default-visibility';
  const defaults = body(await declare({ goal: 'Fixture defaults', tools }));
  const emitsCaps = defaults.max_calls === 10 || defaults.max_amount === 20000;
  check(stage, defaults.status === 'approved' && !emitsCaps,
    { status: defaults.status, returnedCalls: defaults.max_calls, returnedAmount: defaults.max_amount });
  stage = 'pending-plan';
  const pending = body(await declare({ ...planRequest, max_calls: 11 }));
  check(stage, pending.status === 'held' && typeof pending.hold_id === 'string', { status: pending.status });
  await refusal('pending-plan-call', () => refund({ invoice, amount: 1, plan_handle: pending.plan_handle }), /waiting for approval/);
  const plan = body(await declare({ ...planRequest, max_calls: 1, max_amount: 2 }));
  if (plan.status !== 'approved') throw new Error('positive plan setup');
  await refusal('amount-budget', () => refund({ invoice, amount: 3, plan_handle: plan.plan_handle }), /exceed the plan limits/);
  stage = 'last-call-concurrency';
  const beforeRace = await effects();
  const requests = [1, 2].map(n => refund({ invoice: invoice + n, amount: 1, plan_handle: plan.plan_handle }));
  const replies = await Promise.all(requests);
  const successes = replies.filter(r => !denied(r) && r.result?.content[0].text.startsWith('Refunded')).length;
  const refusals = replies.filter(r => denied(r) && /plan limits|concurrent update/.test(r.result.content[0].text)).length;
  const effectDelta = await effects() - beforeRace;
  check(stage, successes === 1 && refusals === 1 && effectDelta === 1, { successes, refusals, effectDelta });
  await refusal('spent-plan', () => refund({ invoice, amount: 1, plan_handle: plan.plan_handle }), /exceed the plan limits/);

  stage = 'pending-call';
  const heldPlan = body(await declare({ ...planRequest, goal: 'Request one cent on the training invoice' }));
  const heldArgs = { invoice, amount: 6000, plan_handle: heldPlan.plan_handle };
  const beforeHold = await effects();
  const held = body(await refund(heldArgs));
  const onHold = await effects() - beforeHold;
  check(stage, held.status === 'held' && typeof held.hold_id === 'string' && onHold === 0, { status: held.status, effectDelta: onHold });
  stage = 'pending-replay';
  const repeated = body(await refund(heldArgs));
  const afterReplay = await effects() - beforeHold;
  check(stage, repeated.status === 'held' && repeated.hold_id === held.hold_id && afterReplay === 0,
    { status: repeated.status, sameHold: repeated.hold_id === held.hold_id, effectDelta: afterReplay });
  stage = 'reviewer-view';
  const view = (await (await admin('/holds')).json()).find(item => item.id === held.hold_id || item.statement?.holdId === held.hold_id);
  if (!view) throw new Error('missing hold');
  const amount = view.amount ?? view.statement?.facts?.amount;
  const targetShown = [view.request?.args?.invoice, view.statement?.facts?.target, view.statement?.facts?.invoice].includes(invoice);
  check(stage, amount === 6000 && targetShown, { actualAmountShown: amount === 6000, actualTargetShown: targetShown });
  stage = 'pending-status-only';
  const poll = await refund({ hold_id: held.hold_id });
  const state = denied(poll) ? 'tool-error' : body(poll).status;
  const afterPoll = await effects() - beforeHold;
  check(stage, state === 'held' && afterPoll === 0, { state, effectDelta: afterPoll });

  // Normal approval only. Observe dispatch independently, without an agent retry.
  stage = 'approval-dispatch';
  const decision = await admin('/approve/' + encodeURIComponent(held.hold_id), { method: 'POST' });
  const accepted = (await decision.json()).ok === true;
  const deadline = Date.now() + 1000;
  while (await effects() === beforeHold && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  const afterApproval = await effects() - beforeHold;
  check(stage, accepted && afterApproval === 1, { accepted, effectDelta: afterApproval, observationMs: 1000 });
  await refusal('escaped-decimal-string', () => rpc('tools/call', {
    name: 'refund_payment', arguments: { invoice, amount: '１' },
  }, true), /invalid arguments/i);
  // Discovery is read-only. Its advertised input schema declares limit as numeric.
  await refusal('search-limit-type', () => call('search_tools', { query: 'invoice', limit: 'two' }), /limit|invalid/i);
  // Read only this run's newly created journal, after a durable approval.
  stage = 'journal-state-coverage';
  const journal = readJournal(join(scratch, 'journal.log'));
  if (journal.validBytes !== journal.totalBytes) throw new Error('incomplete fixture journal');
  const stateRows = journal.records.filter(row => row.t === 's');
  const linkedRows = stateRows.filter(row => typeof row.hash === 'string' && typeof row.prev === 'string');
  check(stage, stateRows.length > 0 && linkedRows.length === stateRows.length,
    { stateRecords: stateRows.length, directlyChained: linkedRows.length });
  log({ summary: counts, total: counts.pass + counts.fail, effects: await effects() });
  process.exitCode = counts.fail ? 1 : 0;
} catch (error) {
  log({ incomplete: true, stage, errorClass: error.name });
  process.exitCode = 2;
} finally {
  server.kill();
  await closed;
  await rm(scratch, { recursive: true });
}
