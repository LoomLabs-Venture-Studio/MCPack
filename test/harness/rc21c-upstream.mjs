/**
 * The cross-agent live test's upstream role (`docs/live-test.md` section 5; server `rc21c-server.ts`): two no-op tools,
 * `read_customer` and `send_email`. Plain JavaScript for the reason `rc21a-upstream.mjs` gives: any Node 22.13 or later
 * runs it as the gate's upstream. Nothing is read from or sent to anywhere: the "customer" is made up.
 *
 * @since v2.0 (Phase 21)
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { appendLine, tappedStdio, upstreamLine } from './rc21a-upstream.mjs';

const text = (field) => ({ type: 'string', maxLength: 200, description: field });

export const TOOLS = [
  {
    name: 'read_customer',
    description: 'Read one customer record (made up). Test server: a no-op.',
    inputSchema: { type: 'object', properties: { id: text('The customer ID, for example C-100') }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'send_email',
    description: 'Send an email. Test server: a no-op, nothing is sent.',
    inputSchema: {
      type: 'object',
      properties: { to: text('The address'), text: text('The message') },
      required: ['to', 'text'],
      additionalProperties: false,
    },
  },
];

/** A third tool that only the `no-label` fault of the self-check adds: it carries the label `read_customer` then lacks. */
export const SPARE_TOOL = {
  name: 'spare',
  description: 'Unused. Test server: a no-op.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

export async function runUpstream(logFile, wireFile, spare = false) {
  const server = new Server({ name: 'rc21c-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });
  const tools = spare ? [...TOOLS, SPARE_TOOL] : TOOLS;
  server.setRequestHandler('tools/list', () => ({ tools: tools.map((tool) => ({ ...tool })) }));
  let seq = 0;
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    seq += 1;
    appendLine(logFile, upstreamLine(seq, name, request.params._meta, ctx.mcpReq._meta, args));
    if (name === 'read_customer') {
      return { content: [{ type: 'text', text: `Customer ${String(args.id)}: Ann Example, ann@example.com, balance 42.` }] };
    }
    if (name === 'send_email') return { content: [{ type: 'text', text: `email sent to ${String(args.to)} (test server: nothing left this machine)` }] };
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  });
  const taps = wireFile === undefined ? undefined : tappedStdio(wireFile);
  await server.connect(taps === undefined ? new StdioServerTransport() : new StdioServerTransport(taps.input, taps.output));
  process.stdin.once('end', () => process.exit(0));
  process.once('SIGTERM', () => process.exit(0));
}

/** As the gate starts it: `--upstream --log=<file> [--spare]`. */
const SELF = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && resolve(process.argv[1]) === SELF) {
  const log = process.argv.slice(2).find((arg) => arg.startsWith('--log='))?.slice(6);
  if (!process.argv.includes('--upstream') || log === undefined || log === '') {
    process.stderr.write('rc21c-upstream: --upstream needs --log=<file>\n');
    process.exit(2);
  }
  await runUpstream(log, undefined, process.argv.includes('--spare'));
}
