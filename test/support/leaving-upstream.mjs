/**
 * A stdio MCP server that goes away in each way a real one can (21D; test/upstream-gone.test.ts), and writes down what it
 * received: `--log=<file>` gets one JSON line per event, before the server does anything else with it. Plain JavaScript,
 * without the SDK. It reads its input as bytes, so it can stop in the middle of a message.
 *
 * Tools, each with an integer `n` that names the call, an optional `pad`, and an optional `extra`, how many characters
 * to add to the answer:
 * - `work`, `read`: answer `did <n>`, and with `ask` as a 2026-07-28 server does that wants the call sent again;
 * - `slow`: answers once the file `--release=<file>` exists;
 * - `leave`: answers, then exits;
 * - `crash`: exits without an answer;
 * - `deafen`: answers, then closes its input and runs on (logs `deaf` once it is closed);
 * - `choke`: answers, then exits at the first bytes of the next message (logs `partial` and how many it got);
 * - `fork`: answers, starts a process that keeps this one's input and output open and logs what it reads as
 *   `grandchild-read`, and exits once that one runs (logs `grandchild` and its PID).
 */
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync } from 'node:fs';

const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const file = option('log');
const log = (entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`);
const inputSchema = { type: 'object', properties: { n: { type: 'integer', minimum: 0 }, pad: { type: 'string', maxLength: 4_000_000 }, extra: { type: 'integer', minimum: 0 }, ask: { type: 'boolean' } }, required: ['n'] };
const TOOLS = ['work', 'read', 'slow', 'leave', 'crash', 'deafen', 'choke', 'fork'].map((name) => ({ name, description: name, inputSchema }));
let choking = false;

const send = (id, result, then) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`, then);

const GRANDCHILD = `
const { appendFileSync } = require('node:fs');
const log = (entry) => appendFileSync(${JSON.stringify(file)}, JSON.stringify(entry) + '\\n');
process.stdin.on('data', (chunk) => log({ event: 'grandchild-read', bytes: chunk.length }));
setTimeout(() => process.exit(0), 60000);
log({ event: 'grandchild', pid: process.pid });
`;

const after = {
  leave: () => process.exit(0),
  deafen: () => {
    process.stdin.destroy();
    setInterval(() => undefined, 60_000);
    // Node never closes its standard input itself.
    setImmediate(() => (closeSync(0), log({ event: 'deaf' })));
  },
  choke: () => void (choking = true),
  fork: () => {
    process.stdin.pause();
    spawn(process.execPath, ['-e', GRANDCHILD], { stdio: 'inherit' }).once('spawn', () => process.exit(0));
  },
};

function call(id, { name, arguments: args }) {
  log({ event: 'call', name, n: args.n });
  if (name === 'crash') process.exit(5);
  const answer = () => send(id, { content: [{ type: 'text', text: `did ${args.n}${'.'.repeat(args.extra ?? 0)}` }], ...(args.ask === true ? { resultType: 'input_required', requestState: 'again' } : {}) }, after[name]);
  if (name !== 'slow') return answer();
  const timer = setInterval(() => existsSync(option('release')) && (clearInterval(timer), answer()), 10);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (choking) {
    log({ event: 'partial', bytes: chunk.length, whole: chunk.includes('\n') });
    process.exit(6);
  }
  const lines = (input + chunk).split('\n');
  input = lines.pop();
  for (const line of lines) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'leaving', version: '1.0.0' } });
    else if (method === 'tools/list') send(id, { tools: TOOLS });
    else if (method === 'tools/call') call(id, params);
  }
});
process.stdin.on('end', () => process.exit(0));
log({ event: 'start', pid: process.pid });
