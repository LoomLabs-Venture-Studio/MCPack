/**
 * The busy-server test's tool server (22-8): six tools that are fast, slow, failing or silent, and a list of every call
 * that arrives. The list is one of the three accounts the judge compares, so a call is written down before anything
 * else is done with it, from the message alone: this file imports nothing of MCPack.
 *
 * Plain JavaScript, because the gate starts it as `node tool-server.mjs`. `createToolServer` knows no transport; the
 * last lines serve it over stdio.
 *
 * One line per call, in `<folder>/arrived-<pid>.jsonl`: `{ ref, tool, amount, will, run }`. `will` is how the server is
 * about to answer: `ok`, `error` (an error result), `late` (after the gate's limit) or `drop` (never: the connection is
 * lost, over HTTPS); `run` is true when the gate says
 * that it runs an approved call.
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

const ref = { type: 'string', maxLength: 32, description: 'The caller\'s own name for this call' };
const note = { type: 'string', maxLength: 12_000, description: 'Free text' };
const amount = { type: 'integer', minimum: 0, description: 'Cents' };
const tool = (name, description, properties, required) => ({
  name,
  description: `${description} Test server: nothing happens.`,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

export const TOOLS = [
  tool('look_up', 'Look something up.', { ref, note }, ['ref']),
  tool('report', 'Make a report; slow.', { ref, note }, ['ref']),
  tool('flaky', 'Look something up; often fails.', { ref, fail: { type: 'boolean' } }, ['ref', 'fail']),
  tool('pay', 'Pay an amount.', { ref, amount, note }, ['ref', 'amount']),
  tool('stuck', 'Change something; answers too late.', { ref }, ['ref']),
  tool('refund', 'Refund an amount.', { ref, amount }, ['ref', 'amount']),
  tool('hidden', 'No caller may see this one.', { ref }, ['ref']),
];

/** How long `report` takes, by the last digit of its ref, and when `stuck` answers (the gate gives it 1 s). */
const REPORT_MS = [100, 200, 300, 400, 800];
const STUCK_MS = 4_000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * @param folder where the list goes.
 * @param plant a fault for the self-test (`plant.ts`), made once in a run, on the first call of `pay` or `refund` it fits.
 * @param drop loses the connection of the call that is answered by this server, where the transport has one to lose.
 */
export function createToolServer(folder, plant, drop) {
  const file = join(folder, `arrived-${process.pid}.jsonl`);
  // Every copy of the gate has a tool server of its own; the first one that makes the fault leaves a file that says so.
  const once = (fault, fits) => {
    if (plant !== fault || !fits) return false;
    try {
      writeFileSync(join(folder, 'planted'), '', { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  };
  const server = new Server({ name: 'busy-tool-server', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: TOOLS }));
  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args = {} } = request.params;
    const will = drop !== undefined ? 'drop' : name === 'stuck' ? 'late' : name === 'flaky' && args.fail === true ? 'error' : 'ok';
    const run = Object.keys(request.params._meta ?? {}).some((key) => key.startsWith('mcpack/'));
    const write = (changed) => appendFileSync(file, `${JSON.stringify({ ref: args.ref, tool: name, amount: args.amount ?? 0, will, run, ...changed })}\n`, { mode: 0o600 });
    if (!once('lost', name === 'pay')) write();
    if (once('twice', name === 'pay') || once('run-twice', name === 'refund')) write();
    if (once('no-record', name === 'pay')) write({ ref: 'nobody-sent-this' });
    if (once('resent', name === 'pay' && drop !== undefined)) write();
    // Written down first, then the answer is lost: nothing more is said on this connection.
    if (drop !== undefined) {
      drop();
      await new Promise(() => {});
    }
    if (name === 'report') await sleep(REPORT_MS[Number(String(args.ref).slice(-1)) % REPORT_MS.length]);
    if (name === 'stuck') await sleep(STUCK_MS);
    return will === 'error' ? { content: [{ type: 'text', text: `failed ${args.ref}` }], isError: true } : { content: [{ type: 'text', text: `did ${args.ref}` }] };
  });
  return server;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const given = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  await createToolServer(given('folder'), given('plant')).connect(new StdioServerTransport());
  process.stdin.once('end', () => process.exit(0));
}
