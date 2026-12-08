/**
 * A real SDK 2.x stdio MCP server, for the proxy test that checks MCPack's
 * own upstream transport against the SDK's `StdioServerTransport` (18-18;
 * test/proxy.test.ts). One tool, `greet`. With `--log=<file>` it appends
 * `{ event: 'start', pid }` at startup.
 */
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

const logArg = process.argv.slice(2).find((arg) => arg.startsWith('--log='));
if (logArg !== undefined) appendFileSync(logArg.slice('--log='.length), `${JSON.stringify({ event: 'start', pid: process.pid })}\n`);

const server = new Server({ name: 'sdk-upstream', version: '2.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler('tools/list', () => ({
  tools: [
    {
      name: 'greet',
      description: 'Greet someone by name',
      inputSchema: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
    },
  ],
}));
server.setRequestHandler('tools/call', (request) => ({
  content: [{ type: 'text', text: `hello ${String(request.params.arguments?.who)}` }],
}));
await server.connect(new StdioServerTransport());
