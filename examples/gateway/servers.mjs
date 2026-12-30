/**
 * The two tool servers of the gateway example, with test data only. `--name=crm` serves over stdio (the gate starts it);
 * `--name=mail` serves over HTTPS on 127.0.0.1 and requires a token (`run.ts` starts it and gives the gate its URL).
 * Each writes one JSON line to `--ledger=` for every call it receives, so the run can check what reached it.
 *
 * Arguments: `--name=`, `--ledger=`; for mail also `--cert=`, `--key=`, `--token-file=`. Once the HTTPS server listens it
 * writes `mail: listening <url>` to stdout, and stops when its stdin ends or on SIGTERM.
 *
 * Self-test: `MCPACK_E2E_FAULT=gateway-email-twice`, the mail server records the second email twice.
 */
import { timingSafeEqual } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const text = { type: 'string', maxLength: 64 };
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

const TOOLS = {
  crm: [
    { name: 'get_customer', description: "Read one customer's record: name and email address.", inputSchema: object({ id: text }) },
    { name: 'list_tickets', description: 'List the open support tickets.', inputSchema: object({}) },
  ],
  mail: [
    { name: 'send_email', description: 'Send an email to an address.', inputSchema: object({ to: text, subject: text }) },
    { name: 'list_sent', description: 'List the emails sent so far.', inputSchema: object({}) },
  ],
};

const name = option('name');
let emails = 0;

function newServer() {
  const server = new Server({ name: `gateway-${name}`, version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: TOOLS[name] }));
  server.setRequestHandler('tools/call', (request) => {
    const { name: tool, arguments: args = {} } = request.params;
    const line = `${JSON.stringify({ server: name, tool, arguments: args })}\n`;
    appendFileSync(option('ledger'), line);
    if (tool === 'send_email' && ++emails === 2 && process.env.MCPACK_E2E_FAULT === 'gateway-email-twice') appendFileSync(option('ledger'), line);
    const answer = tool === 'get_customer' ? { id: args.id, name: 'Ada', email: 'ada@example.test' } : { done: tool };
    return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
  });
  return server;
}

if (name === 'crm') {
  await newServer().connect(new StdioServerTransport());
} else {
  const expected = Buffer.from(`Bearer ${readFileSync(option('token-file'), 'utf8').trim()}`);
  const https = createServer({ cert: readFileSync(option('cert')), key: readFileSync(option('key')) }, async (request, response) => {
    const given = Buffer.from(request.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return void response.writeHead(401).end();
    const server = newServer();
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on('close', () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(request, response);
  });
  const stop = () => (https.close(), https.closeAllConnections(), process.stdin.destroy());
  process.stdin.on('end', stop).resume();
  process.on('SIGTERM', stop);
  https.listen(0, '127.0.0.1', () => process.stdout.write(`mail: listening https://127.0.0.1:${https.address().port}/mcp\n`));
}
