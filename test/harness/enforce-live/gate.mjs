/**
 * The gate of the board's live run (plan 21A-28; contracts draft section 1.11 item 4): MCPack in proxy mode, installed
 * root-owned as `<gate dir>/gate.mjs` and started by the reference launcher, which gives it no argument. It is the
 * smallest deployment that is a real enforce start: one stdio upstream (the end-to-end example's counting upstream,
 * which sits beside this file), the example's sealed manifest, a static caller (what a stdio client is) and the
 * journal.
 *
 * - **What it serves** is read from `deployment.json` beside it, which the operator writes as root: the private
 *   directory, the key file's directory (`keys`), the launcher's facts as `config.enforce.launcher` states them, and whether the operator vouches for
 *   WSL's Windows side (`windowsSideTrusted`). The manifest's hash is read from `manifest.sha384` beside it.
 * - **Enforce mode** with no argument: `config.enforce` is the launcher's statement. `--watch` (only a client of the
 *   gate's own user can pass it: the launcher passes none) leaves `config.enforce` out and uses a journal of its own
 *   (`watch-journal`: a journal refuses a second configuration under one generation).
 * - **Its lines**, on stderr (stdout carries only MCP): `su-gate: environment names <NAMES>` (names only, never a
 *   value), `su-gate: ready pid <pid>`, `su-gate: metrics().copy <JSON>`, `su-gate: didn't start: <MCPack's refusal>`,
 *   `su-gate: stopped (...)` and `su-gate: exit <code>`. MCPack's own startup line comes before them. The capture
 *   script (`test/harness/enforce-live-capture.sh`) reads these lines.
 */
import { readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMCPackProxy, fileKeyProvider } from '@llvs/mcpack';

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

// The launcher's environment check (section 1.11 item 4), shown by name only: the reference launcher gives the gate
// exactly HOME and PATH.
await say(`environment names ${Object.keys(process.env).sort().join(',')}`);

const deployment = JSON.parse(readFileSync(join(here, 'deployment.json'), 'utf8'));
const priv = deployment.private;
/** Where `keys.json` is: a directory in memory, where the machine has one. */
const keys = deployment.keys;

const declaration = {
  noAgentRunsAsGateUser: true,
  agentCannotBecomeGateUser: true,
  startedOnlyThroughLauncher: true,
  toolsCannotActAsGateUser: true,
  approvalsFromElsewhere: true,
  noSecretReadableFromDisk: true,
  stdioServersTrustedAsGate: true,
  ...(deployment.windowsSideTrusted === true ? { windowsSideTrusted: true } : {}),
};

const config = {
  roles: { agent: { tools: ['counting.lookup_invoice', 'counting.issue_refund'] }, finance: { tools: [] } },
  upstreams: [{ id: 'counting', transport: 'stdio', command: process.execPath, args: [join(here, 'counting-upstream.mjs')] }],
  manifest: { file: join(priv, 'manifest.json'), hash: readFileSync(join(here, 'manifest.sha384'), 'utf8').trim() },
  keys: fileKeyProvider({ path: join(keys, 'keys.json') }),
  journal: { dir: join(priv, watch ? 'watch-journal' : 'journal') },
  identity: { static: { issuer: 'static', subject: 'mcpack-agent', tenant: 'local', userKey: JSON.stringify(['board-run', 'agent']), role: 'agent' } },
  ...(watch ? {} : { enforce: { launcher: deployment.launcher, upstreamCode: [here], declaration } }),
};

let gate;
try {
  gate = await createMCPackProxy(config);
} catch (error) {
  await say(`didn't start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const { handle, serveStdio } = gate;
let stopping;
function stop(why) {
  stopping ??= (async () => {
    const started = performance.now();
    await handle.destroy();
    await say(`stopped (${why}): handle.destroy() finished in ${Math.round(performance.now() - started)} ms`);
    process.exit(0);
  })();
  return stopping;
}
process.stdin.once('end', () => void stop('stdin ended'));
process.on('SIGTERM', () => void stop('SIGTERM'));

await serveStdio();
await say(`ready pid ${process.pid}`);
await say(`metrics().copy ${JSON.stringify(handle.metrics().copy)}`);
