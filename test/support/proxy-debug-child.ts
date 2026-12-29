/**
 * The gate in proxy mode to an HTTPS server, in a process of its own, for `NODE_DEBUG` (HU-K1): it starts through
 * `createMCPackProxy`, makes one call of each tool named, and stops.
 * `node --import tsx proxy-debug-child.ts '<{ upstream, tools }>'`
 */
import { Client } from '@modelcontextprotocol/client';
import { createMCPackProxy } from '../../src/proxy.js';
import { createStdioPair } from './line-transport.js';

const { upstream, tools } = JSON.parse(process.argv[2]!);
const proxy = await createMCPackProxy({ allowAll: true, upstreams: [upstream] });
const pair = createStdioPair();
const served = await proxy.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
const client = new Client({ name: 'debug', version: '1' });
await client.connect(pair.client);
for (const name of tools) await client.callTool({ name, arguments: {} });
await client.close();
await served.close();
await proxy.handle.destroy();
process.stdout.write('done\n');
