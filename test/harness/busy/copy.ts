/**
 * One copy of the busy test's gate, in a process of its own: `startProxy` in front of the tool server, in enforce mode,
 * serving stdio and the approver API. The separate-OS-user check is answered through MCPack's test seam, as in the
 * live-test servers; nothing else is replaced. `deployment.ts` starts it with a channel: once a second the copy says how
 * much memory it uses and how far its evidence is, it says when it stood still, and it stops when told to.
 */
import { readFileSync } from 'node:fs';
import { startProxy } from '../../../src/proxy.js';
import type { MCPackProxyConfig } from '../../../src/types.js';
import { HEALTHY_IO, enforceFixture } from '../../support/enforce.js';
import { keyFileKeys } from '../../support/memory-keys.js';
import { tokenApprover } from '../../support/separate-approver.js';
import type { CopyConfig, CopyMessage } from './deployment.js';
import { AGENT_ROLE, APPROVER_ROLE, VISIBLE, named } from './rules.js';
import { watchStalls } from './tool-server.mjs';

const cfg = JSON.parse(process.argv[2]!) as CopyConfig;
const say = (message: CopyMessage): void => void process.send?.(message);
const caller = { issuer: 'static', subject: 'busy-agent', tenant: 'local', userKey: JSON.stringify(['static', 'busy-agent']), role: AGENT_ROLE };
/** The self-test's faults in the gate: it never compacts, or it keeps memory. */
const leaked: Buffer[] = [];
const idle = { start: () => undefined, stop: () => undefined };

const config = {
  upstreams: [cfg.upstream],
  roles: { [AGENT_ROLE]: { tools: VISIBLE.map(named) }, [APPROVER_ROLE]: { tools: [] } },
  keys: keyFileKeys(cfg.keys),
  manifest: cfg.manifest,
  journal: { dir: cfg.journal },
  holdPrompt: 'none',
  ...tokenApprover({ token: readFileSync(cfg.token, 'utf8').trim(), subject: 'busy-approver', role: APPROVER_ROLE, caller }),
  enforce: { ...enforceFixture(), upstreamCode: [cfg.upstreamCode] },
} as unknown as MCPackProxyConfig;
const { handle, serveStdio, createApproverListener } = await startProxy(config, {
  enforceIo: HEALTHY_IO,
  ...(cfg.plant === 'never-compacted' ? { journalIo: { compaction: idle } } : {}),
});
const listener = await createApproverListener();
await serveStdio();

const sample = (live?: number): void => {
  const { journal, evidence } = handle.metrics();
  say({ kind: 'sample', rss: process.memoryUsage().rss, compactions: journal?.compactions ?? 0, unsent: evidence!.headEvidenceSeq - evidence!.ackedThroughEvidenceSeq, ...(live === undefined ? {} : { live }) });
};
const timer = setInterval(() => sample(), 1_000);
const ticker = watchStalls((stall) => say({ kind: 'stall', ...stall }));
process.on('message', (message: 'leak' | 'measure' | 'stop') => {
  if (message === 'leak') {
    leaked.push(Buffer.alloc(320 * 1024 * 1024, 1));
    return;
  }
  if (message === 'measure') {
    // What is still in use once everything that isn't has been collected (the copy runs with `--expose-gc`).
    globalThis.gc!();
    const { heapUsed, external } = process.memoryUsage();
    return sample(heapUsed + external);
  }
  clearInterval(timer);
  clearInterval(ticker);
  sample();
  void (async () => {
    // Runs in flight, the last records to the sink, one checkpoint; then the journal is closed.
    await handle.destroy({ timeoutMs: 120_000 });
    await listener.close();
    process.exit(0);
  })();
});
process.once('disconnect', () => process.exit(1));
say({ kind: 'ready' });
