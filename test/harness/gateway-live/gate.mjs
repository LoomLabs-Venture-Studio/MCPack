/**
 * The gate of the live run (docs/gateway-live-run.md): proxy mode in front of two stdio servers, a server over HTTPS that runs
 * as mcpack-tools, Stripe, Linear and one tool of its own. Installed root-owned at /opt/mcpack-gate/gate.mjs; the launcher
 * gives it no argument (enforce mode). `--watch`, which only the gate's own user can pass, leaves enforce mode out.
 *
 * Everything it reads about the run is deployment.json beside it, which run.mjs writes as root.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMCPackProxy, fileKeyProvider } from '@llvs/mcpack';

const deployment = JSON.parse(readFileSync('/opt/mcpack-gate/deployment.json', 'utf8'));
const priv = '/srv/mcpack-gate/private';
const keys = '/run/mcpack-keys'; // in memory
const watch = process.argv.includes('--watch');
const say = (text) => process.stderr.write(`live-gate: ${text}\n`);

const ISSUER = 'https://approvers.gateway-live.invalid';
const APPROVER_AUDIENCE = `${ISSUER}/v0`;
const AGENT = { issuer: 'static', subject: 'live-agent', tenant: 'local', userKey: JSON.stringify([ISSUER, 'agent-person']), role: 'agent' };

const tokens = JSON.parse(readFileSync(join(priv, 'tokens.json'), 'utf8'));
const verifier = {
  verifyAccessToken: async (token) => {
    const entry = tokens[createHash('sha256').update(token, 'utf8').digest('hex')];
    if (entry === undefined) throw new Error('not a token of this deployment');
    return {
      token,
      clientId: 'approver-app',
      scopes: [],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: new URL(APPROVER_AUDIENCE),
      extra: { iss: ISSUER, aud: APPROVER_AUDIENCE, sub: entry.subject, claims: { oid: entry.person } },
    };
  },
};

const upstreams = deployment.upstreams.map((source) =>
  source.url === undefined
    ? source
    : {
        id: source.id,
        transport: 'http',
        url: source.url,
        secretHeaders: { Authorization: { scheme: 'Bearer', file: source.keyFile } },
        ...(source.caFile === undefined ? {} : { caFile: source.caFile }),
      },
);

let gate;
try {
  gate = await createMCPackProxy({
    name: 'gateway-live',
    version: '1.0.0',
    upstreams,
    tools: deployment.ownTools.map((tool) => ({ ...tool, handler: async () => 'noted' })),
    roles: { agent: { tools: deployment.agentTools }, finance: { tools: [] } },
    roleMapping: [{ when: { issuer: ISSUER, subject: 'live-approver' }, role: 'finance' }],
    manifest: { file: join(priv, 'manifest.json'), hash: deployment.manifestHash },
    keys: fileKeyProvider({ path: join(keys, 'keys.json') }),
    journal: { dir: join(priv, watch ? 'watch-journal' : 'journal') },
    identity: {
      issuers: [{ issuer: ISSUER, namespace: AGENT.tenant, tenant: 'single', person: { claim: 'oid' } }],
      resources: { mcp: `${ISSUER}/mcp`, approver: APPROVER_AUDIENCE },
      verifier,
      static: AGENT,
    },
    ...(watch ? {} : { enforce: deployment.enforce }),
  });
} catch (error) {
  say(`didn't start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

let stopping;
const stop = () => (stopping ??= gate.handle.destroy().then(() => process.exit(0)));
process.stdin.once('end', () => void stop());
process.on('SIGTERM', () => void stop());
await gate.serveStdio();
if (!watch) {
  const listener = await gate.createApproverListener();
  await listener.whenActive();
}
say(`ready ${JSON.stringify(gate.handle.metrics().copy)}`);
