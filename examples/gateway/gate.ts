/**
 * The gate of the gateway example: proxy mode in front of two tool servers and one tool of its own, serving one agent over
 * stdio, in watch mode (the agent that starts it shares its OS user, as in `../e2e/gate.ts`). It forwards every call the
 * role allows and records what enforce mode would have done; it holds nothing and nobody approves anything.
 *
 * - `crm`: `servers.mjs`, started by the gate over stdio;
 * - `mail`: `servers.mjs` over HTTPS, started by `run.ts`; the gate has its URL, a token file and a CA file;
 * - `note` and `admin_reset`: the operator's own tools.
 *
 * The role `agent` has all of `crm` and all of `mail` with `'<id>.*'`, and `note`; not `admin_reset`. The rulebook in
 * `manifest.json` labels what `crm.get_customer` answers as customer data, and has enforce mode hold `mail.send_email`
 * for `finance` once the person's session has reached that data. Every tool of a server still has its own rulebook entry: `'<id>.*'` grants sight and
 * calls, never a rule.
 *
 * Arguments: the run's directory (keys, journal, token, CA) and the mail server's URL.
 */
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMCPackProxy, fileKeyProvider } from '@llvs/mcpack';
import type { MCPackProxyConfig, StaticPrincipalConfig } from '@llvs/mcpack';

/** What `mcpack manifest hash examples/gateway/manifest.json` prints (test/gateway-manifest.test.ts checks it). */
const MANIFEST_HASH = 'sha384:fd62da9ac0965f079265ddd6b639f13232fc782c2029c6abdf3fc63a8edfd43bbfdc9fdc0a4cb111ee22617589c7103d';

const AGENT: StaticPrincipalConfig = {
  issuer: 'static',
  subject: 'gateway-agent',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'gateway-agent']),
  role: 'agent',
};

/** The operator's own tools: what they do is the handler. */
const OWN_TOOLS: NonNullable<MCPackProxyConfig['tools']> = [
  {
    name: 'note',
    description: 'Write a short note to the case file.',
    inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 64 } }, required: ['text'], additionalProperties: false },
    handler: async () => 'noted',
  },
  { name: 'admin_reset', description: 'Reset the case file.', inputSchema: { type: 'object', additionalProperties: false }, handler: async () => 'reset' },
];

const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));
const [dir, mailUrl] = process.argv.slice(2);
if (dir === undefined || !isAbsolute(dir) || mailUrl === undefined) {
  process.stderr.write('gateway-gate: usage: gate.ts <run directory, an absolute path> <mail server URL>\n');
  process.exit(2);
}

const gate = await createMCPackProxy({
  name: 'gateway-example',
  version: '1.0.0',
  upstreams: [
    {
      id: 'crm',
      transport: 'stdio',
      command: process.execPath,
      args: [here('./servers.mjs'), '--name=crm', `--ledger=${join(dir, 'crm.jsonl')}`],
    },
    {
      id: 'mail',
      transport: 'http',
      url: mailUrl,
      // The token never goes in the configuration: MCPack reads it from this file at startup.
      secretHeaders: { Authorization: { scheme: 'Bearer', file: join(dir, 'https', 'gate-token') } },
      caFile: join(dir, 'https', 'ca.pem'),
    },
  ],
  tools: OWN_TOOLS,
  roles: {
    agent: { tools: ['crm.*', 'mail.*', 'note'] },
    finance: { tools: [] },
  },
  manifest: { file: here('./manifest.json'), hash: MANIFEST_HASH },
  keys: fileKeyProvider({ path: join(dir, 'keys.json') }),
  journal: { dir: join(dir, 'journal') },
  identity: { static: AGENT },
});

// The agent closing its side ends stdin; a client that stops waiting sends SIGTERM. Either way the shutdown runs to its
// end, so the sink gets the last evidence.
let stopping: Promise<never> | undefined;
const stop = (): Promise<never> => (stopping ??= gate.handle.destroy().then(() => process.exit(0)));
process.stdin.once('end', () => void stop());
process.on('SIGTERM', () => void stop());
await gate.serveStdio();
