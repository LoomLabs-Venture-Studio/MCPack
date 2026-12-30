/**
 * A stdio MCP server that acts on an account (21D; test/blocked-and-dead-letters.test.ts). Plain JavaScript run with
 * `process.execPath`, without the SDK. Its one argument is a directory, its account the variable `ACCOUNT`: every call it
 * gets is one line in `<directory>/<account>.jsonl` (the tool and MCPack's idempotency key), written before it answers. So
 * what was done on an account can be looked up there, and only there.
 *
 * Tools: `pay` and `wire`, each with an integer `n`. With `n` 7 or more the call is done and never answered: a lost reply.
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const ledger = join(process.argv[2], `${process.env.ACCOUNT}.jsonl`);
const inputSchema = { type: 'object', properties: { n: { type: 'integer', minimum: 0 } }, required: ['n'] };
const TOOLS = ['pay', 'wire'].map((name) => ({ name, description: name, inputSchema }));

const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  if (method === 'initialize') return send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'account', version: '1.0.0' } });
  if (method === 'tools/list') return send(id, { tools: TOOLS });
  if (method !== 'tools/call') return send(id, {});
  appendFileSync(ledger, `${JSON.stringify({ tool: params.name, key: params._meta?.['mcpack/idempotency-key'] ?? null })}\n`);
  if (params.arguments.n < 7) send(id, { content: [{ type: 'text', text: 'done' }] });
});
lines.on('close', () => process.exit(0));
