/**
 * The separate-user job's gate (plan 21A-25; contracts draft §1.3, T-J4, LA): MCPack in proxy mode, installed
 * root-owned at /opt/mcpack-gate/gate.mjs and started by the reference launcher, which gives it no argument.
 *
 * - **What it serves** is read from deployment.json beside it, which the installer writes root-owned: the profile
 *   (`flow`, the counting upstream with holds and the approver API; `tool`, the same with the tools behind the HTTPS
 *   server that runs as mcpack-tool, on a journal of its own; or `perl`, a declared program), the launcher's facts as
 *   the operator states them, the private directory and the memory directory. Its paths are relative to where this file lies, so the dry
 *   run serves the same bytes from under a staging root.
 * - **Enforce mode** with no argument: `config.enforce` is the launcher's statement, `paths` names the token table,
 *   `upstreamCode` this directory (none for the remote server), and the perl profile declares Perl. `--watch` (only a client of the gate's own
 *   user can pass it: the launcher passes none) leaves `config.enforce` out: watch mode, T-J4 (i), on a journal of its
 *   own (`watch-journal`: a journal refuses a second configuration under one generation).
 * - **The approver API** (flow and tool profiles, enforce): `identity.verifier` checks a presented token against the private
 *   token table (SHA-256 digests; the values never reach this file), each entry naming its audience, subject and
 *   person; `roleMapping` puts the two approver subjects in `finance`. The listener takes the journal's socket.
 * - **Its lines**, on stderr (stdout carries only MCP): `su-gate: ready pid <pid>`, `su-gate: metrics().copy <JSON>`,
 *   `su-gate: approver listener active`, `su-gate: didn't start: <MCPack's refusal>`, `su-gate: stopped (…)` and
 *   `su-gate: exit <code>`. MCPack's own startup line comes before them.
 *
 * Imports come through ./mcpack.mjs: the package itself on the runner; in the dry run, the package with MCPack's
 * internal check seam (enforce-example.ts writes that file).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMCPackProxy, fileKeyProvider } from './mcpack.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function drain() {
  return new Promise((resolve) => process.stderr.write('', () => resolve()));
}

async function say(text) {
  process.stderr.write(`su-gate: ${text}\n`);
  await drain();
}

process.on('exit', (code) => {
  try {
    writeSync(2, `su-gate: exit ${code}\n`);
  } catch {
    // stderr is gone: nothing to tell.
  }
});

const args = process.argv.slice(2);
const watch = args.length === 1 && args[0] === '--watch';
if (args.length > 0 && !watch) {
  await say('usage: gate.mjs [--watch] (the launcher passes no argument)');
  process.exit(2);
}

const deployment = JSON.parse(readFileSync(join(here, 'deployment.json'), 'utf8'));
const priv = deployment.private;
/** The memory directory: the deployment keys and the credentials the gate reads. The rest is in `priv`, on the disk. */
const memory = deployment.keys;
/**
 * The approver tokens' issuer (no one the stdio caller can act as); the approver API's audience and the MCP
 * endpoint's (a token of the second is refused at the first, AP-6); the agent's person, which the self-approval token
 * shares (rule AR refuses it). enforce-example.ts writes them, and its approver uses the same.
 */
const { issuer: ISSUER, approverAudience: APPROVER_AUDIENCE, mcpAudience: MCP_AUDIENCE, agentPerson: AGENT_PERSON } = deployment.identity;

const AGENT = { issuer: 'static', subject: 'mcpack-agent', tenant: 'local', userKey: JSON.stringify([ISSUER, AGENT_PERSON]), role: 'agent' };

const declaration = {
  noAgentRunsAsGateUser: true,
  agentCannotBecomeGateUser: true,
  startedOnlyThroughLauncher: true,
  toolsCannotActAsGateUser: true,
  approvalsFromElsewhere: true,
  noSecretReadableFromDisk: true,
};
/** With the confirmation a gate needs that starts its tool server itself. */
const startsServer = { ...declaration, stdioServersTrustedAsGate: true };

function flowConfig() {
  const remote = deployment.profile === 'tool' ? deployment.tool : undefined;
  const journalDir = join(priv, remote !== undefined ? 'tool-journal' : watch ? 'watch-journal' : 'journal');
  const tokens = JSON.parse(readFileSync(join(priv, 'tokens.json'), 'utf8'));
  const verifier = {
    verifyAccessToken: async (token) => {
      const digest = createHash('sha256').update(token, 'utf8').digest('hex');
      const entry = Object.hasOwn(tokens, digest) ? tokens[digest] : undefined;
      if (entry === undefined) throw new Error('not a token of this deployment');
      return {
        token,
        clientId: `${entry.subject}-app`,
        scopes: [],
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        resource: new URL(entry.audience),
        extra: { iss: ISSUER, aud: entry.audience, sub: entry.subject, claims: { oid: entry.person } },
      };
    },
  };
  return {
    roles: { agent: { tools: ['counting.lookup_invoice', 'counting.issue_refund'] }, finance: { tools: [] } },
    roleMapping: [
      { when: { issuer: ISSUER, subject: 'mcpack-approver' }, role: 'finance' },
      { when: { issuer: ISSUER, subject: 'agent-approver' }, role: 'finance' },
    ],
    upstreams: [
      remote !== undefined
        ? {
            id: 'counting',
            transport: 'http',
            url: remote.url,
            secretHeaders: { Authorization: { scheme: 'Bearer', file: join(memory, 'tool-token') } },
            caFile: join(here, 'tool-ca.pem'),
          }
        : {
            id: 'counting',
            transport: 'stdio',
            command: process.execPath,
            args: [join(here, 'counting-upstream.mjs'), `--ledger=${join(priv, 'ledger.jsonl')}`, `--journal=${join(journalDir, 'journal')}`],
            secretFiles: { UPSTREAM_TOKEN: join(memory, 'upstream-token') },
          },
    ],
    manifest: remote !== undefined ? { file: join(priv, 'manifest-tool.json'), hash: remote.manifestHash } : { file: join(priv, 'manifest-flow.json'), hash: deployment.flow.manifestHash },
    keys: fileKeyProvider({ path: join(memory, 'keys.json') }),
    journal: { dir: journalDir },
    identity: {
      issuers: [{ issuer: ISSUER, namespace: AGENT.tenant, tenant: 'single', person: { claim: 'oid' } }],
      resources: { mcp: MCP_AUDIENCE, approver: APPROVER_AUDIENCE },
      verifier,
      static: AGENT,
    },
    ...(watch ? {} : { enforce: { launcher: deployment.launcher, paths: [join(priv, 'tokens.json')], ...(remote !== undefined ? {} : { upstreamCode: [here] }), declaration: remote !== undefined ? declaration : startsServer } }),
  };
}

function perlConfig() {
  const perl = deployment.perl;
  return {
    roles: { agent: { tools: ['perl.perl_echo'] }, finance: { tools: [] } },
    upstreams: [{ id: 'perl', transport: 'stdio', command: perl.program, args: [perl.script] }],
    manifest: { file: join(priv, 'manifest-perl.json'), hash: perl.manifestHash },
    keys: fileKeyProvider({ path: join(memory, 'keys.json') }),
    journal: { dir: join(priv, 'perl-journal') },
    identity: { static: AGENT },
    ...(watch
      ? {}
      : {
          enforce: {
            launcher: deployment.launcher,
            upstreamCode: [dirname(perl.script)],
            declaredPrograms: [{ upstream: 'perl', program: perl.program, code: perl.code }],
            declaration: startsServer,
          },
        }),
  };
}

let gate;
try {
  gate = await createMCPackProxy(deployment.profile === 'perl' ? perlConfig() : flowConfig());
} catch (error) {
  await say(`didn't start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const { handle, serveStdio, createApproverListener } = gate;
let stopping;
function stop(why, code = 0) {
  stopping ??= (async () => {
    const started = performance.now();
    await handle.destroy();
    await say(`stopped (${why}): handle.destroy() finished in ${Math.round(performance.now() - started)} ms`);
    await drain();
    process.exit(code);
  })();
  return stopping;
}
process.stdin.once('end', () => void stop('stdin ended'));
process.on('SIGTERM', () => void stop('SIGTERM'));

await serveStdio();
await say(`ready pid ${process.pid}`);
await say(`metrics().copy ${JSON.stringify(handle.metrics().copy)}`);

if (deployment.profile !== 'perl' && !watch) {
  try {
    const listener = await createApproverListener();
    // A standby copy waits here until the copy that listens stops (the listener duty's failover).
    listener.whenActive().then(
      () => say('approver listener active'),
      (error) => say(`approver listener never active: ${error instanceof Error ? error.message : String(error)}`),
    );
  } catch (error) {
    await say(`approver listener refused: ${error instanceof Error ? error.message : String(error)}`);
    await stop('no approver listener', 1);
  }
}
