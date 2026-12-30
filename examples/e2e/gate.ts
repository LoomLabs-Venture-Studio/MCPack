/**
 * The gate of MCPack's end-to-end example (D-20-08): proxy mode in front of
 * the counting upstream, serving one agent over stdio, in watch mode.
 *
 * It gives no `config.enforce`, because the agent that starts it shares its
 * OS user, so the gate can't keep a rule from the agent (docs/enforce-mode.md).
 * It runs in watch mode: it records what enforce mode would have refused or
 * held, forwards the call and blocks nothing on risk. It still screens every
 * request's identity, role and arguments (a role-denied call is denied, a
 * malformed argument is refused). Holds, approvals and the approver listener
 * belong to enforce mode: the `separate-user` CI job runs them.
 *
 * `run.ts` starts this file as an MCP client starts a stdio server (the SDK's
 * `StdioClientTransport`), with the run's directory and, for
 * `--upstream https`, the URL of a running `https-upstream.mjs`. The directory
 * holds the key file and receives the journal and the upstream's ledger.
 *
 * Everything below is the package's public API (`@llvs/mcpack`):
 * - `createMCPackProxy` with one stdio upstream, `counting-upstream.mjs`,
 *   started with `process.execPath` (not `npx`, which forks and can leave its
 *   child running); or, given a URL, one HTTPS upstream there, with its token
 *   in `<dir>/https/gate-token` and its CA in `<dir>/https/ca.pem`;
 * - the checked-in `manifest.json` and its hash as a literal. The manifest
 *   holds the rulebook, the deployment's ID and the upstream's tool pins
 *   (made with `mcpack manifest pins`). Any other bytes, or an upstream whose
 *   tools changed, stop startup;
 * - the deployment keys from `<dir>/keys.json`, written by `mcpack keys init`;
 * - the journal in `<dir>/journal`, with the default file sink in
 *   `<dir>/journal/evidence`;
 * - roles `agent` (the two tools) and `finance` (the rulebook's approver role;
 *   it calls nothing);
 * - stdio's caller, a static principal with role `agent`.
 *
 * It writes `e2e-gate: ready …` to stderr once `handle.metrics().copy.mode`
 * is `'watch'` (it stops with code 1 if the copy came up in any other mode).
 * When its stdin ends (the agent closed) or on SIGTERM, it awaits
 * `handle.destroy()`, which sends the last evidence to the sink, writes
 * `e2e-gate: stopped …` and exits. Its last line is `e2e-gate: exit <code>`,
 * the code it exits with.
 */
import { writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMCPackProxy, fileKeyProvider } from '@llvs/mcpack';
import type { HttpUpstreamConfig, MCPackServer, StaticPrincipalConfig, UpstreamConfig } from '@llvs/mcpack';

/** What `mcpack manifest hash examples/e2e/manifest.json` prints (test/e2e-manifest.test.ts checks it). */
const MANIFEST_HASH = 'sha384:b64f712bde612214219c5e1282fb9747e040391661d25238a83c3e242a1e124d3bc97cee61c68f226c792e08459c7bc0';

/** The upstream's ID: its tools' names carry it in front, they are pinned under it, and evidence records about them name it. */
const UPSTREAM_ID = 'counting';

const AGENT_ROLE = 'agent';
const APPROVER_ROLE = 'finance';

/** The agent: every stdio caller is this principal. */
const AGENT: StaticPrincipalConfig = {
  issuer: 'static',
  subject: 'e2e-agent',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'e2e-agent']),
  role: AGENT_ROLE,
};

const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));

/**
 * Resolves once everything written to stderr so far has been handed to the operating system. On a pipe stderr
 * can be asynchronous (macOS), and `process.exit` drops what is still queued: a `MCPack:` line written just
 * before the exit would be lost, and run.ts's "no MCPack: line" check would pass when it shouldn't. A write
 * completes after the writes before it, so an empty write's callback marks the drain.
 */
function drainStderr(): Promise<void> {
  return new Promise((resolve) => {
    process.stderr.write('', () => resolve());
  });
}

/** One line on stderr, resolved once it is written. */
async function say(text: string): Promise<void> {
  process.stderr.write(`e2e-gate: ${text}\n`);
  await drainStderr();
}

/** Exit with `code` after stderr has drained. (Startup's exits do the same inline: `process.exit` there lets the compiler see `gate` is assigned.) */
async function finish(code: number): Promise<never> {
  await drainStderr();
  process.exit(code);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// The exit code, as the process ends, for run.ts to check. Written synchronously: an 'exit' listener can't wait
// for an asynchronous write. A process killed by a signal writes none, and run.ts reports that too.
process.on('exit', (code) => {
  try {
    writeSync(2, `e2e-gate: exit ${code}\n`);
  } catch {
    // stderr is gone: run.ts sees no exit line and fails.
  }
});

const dir = process.argv[2];
/** The URL of `https-upstream.mjs`, for the HTTPS form; without one the gate starts the stdio upstream. */
const url = process.argv[3];
if (dir === undefined || !isAbsolute(dir)) {
  await say('usage: gate.ts <run directory, an absolute path> [<upstream URL>]');
  await drainStderr();
  process.exit(2);
}

/** The one upstream: the stdio server the gate starts, or the HTTPS server it is given the URL of. */
const upstream: UpstreamConfig | HttpUpstreamConfig =
  url === undefined
    ? {
        id: UPSTREAM_ID,
        transport: 'stdio',
        command: process.execPath,
        // The ledger, and the journal's file, whose size the upstream notes at each delivery
        // (the documented `journal` file in journal.dir: see docs/journal.md, "The directory").
        args: [here('./counting-upstream.mjs'), `--ledger=${join(dir, 'ledger.jsonl')}`, `--journal=${join(dir, 'journal', 'journal')}`],
        // The upstream gets PATH plus the variables named here. This one is only
        // the example's self-test switch (see counting-upstream.mjs).
        env: ['MCPACK_E2E_FAULT'],
      }
    : {
        id: UPSTREAM_ID,
        transport: 'http',
        url,
        // The token never goes in the configuration: MCPack reads it from this file at startup.
        secretHeaders: { Authorization: { scheme: 'Bearer', file: join(dir, 'https', 'gate-token') } },
        // Only this CA is trusted for this server.
        caFile: join(dir, 'https', 'ca.pem'),
      };

let gate: MCPackServer;
try {
  gate = await createMCPackProxy({
    roles: {
      [AGENT_ROLE]: { tools: [`${UPSTREAM_ID}.lookup_invoice`, `${UPSTREAM_ID}.issue_refund`] },
      [APPROVER_ROLE]: { tools: [] },
    },
    upstreams: [upstream],
    manifest: { file: here('./manifest.json'), hash: MANIFEST_HASH },
    keys: fileKeyProvider({ path: join(dir, 'keys.json') }),
    journal: { dir: join(dir, 'journal') },
    identity: { static: AGENT },
  });
} catch (error) {
  // MCPack's startup refusals name the problem and never a secret.
  await say(`didn't start: ${messageOf(error)}`);
  await drainStderr();
  process.exit(1);
}

const { handle, serveStdio } = gate;

let stopping: Promise<void> | undefined;

/** Stop this copy once, in order (draft §5.1), then exit with `code`. */
function stop(why: string, code = 0): Promise<void> {
  stopping ??= (async () => {
    const started = performance.now();
    await handle.destroy();
    await say(`stopped (${why}): handle.destroy() finished in ${Math.round(performance.now() - started)} ms`);
    await finish(code);
  })();
  return stopping;
}

// The agent closing its side ends our stdin. A client that stops waiting sends SIGTERM:
// either way the shutdown runs to its end, so the sink gets the last evidence.
process.stdin.once('end', () => void stop('stdin ended'));
process.on('SIGTERM', () => void stop('SIGTERM'));

await serveStdio();
// Ready when the copy reports watch mode. (Not a wait: the mode is fixed when the copy starts.)
const { mode } = handle.metrics().copy;
if (mode !== 'watch') {
  await say(`the copy came up in ${mode} mode, not watch`);
  await stop('not in watch mode', 1);
}
await say("ready: serving stdio as the agent; handle.metrics().copy.mode is 'watch'");
