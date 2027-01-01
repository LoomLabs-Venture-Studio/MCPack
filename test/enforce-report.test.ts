/**
 * The enforce report (21A-10; contracts draft §1.6): the three log lines and their detail texts, the metric's `mode`
 * and `enforcement`, and the writer record's `enforcement`, through real starts over a journal. The pure renderers
 * are tested against the draft's example lines word for word; the starts against a seam whose every account read
 * fails (21A-11: the built checks fail closed; an unbuilt one's stub reads `not built`) and the internal seam that
 * passes them.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { CHECK_IDS, runEnforceCheck } from '../src/enforce/check.js';
import type { EnforceCheckResult, EnforceCheckStatus } from '../src/enforce/check.js';
import { FAILING_READS, HEALTHY_IO, degrade, degraded, enforceFixture } from './support/enforce.js';
import { inMemory } from './support/memory-keys.js';
import type { EnforceIo } from '../src/enforce/io.js';
import { enforceFailText, enforcePassLine, enforcementOf, neutralise, watchLine } from '../src/enforce/report.js';
import { readEnforceConfig } from '../src/enforce/config.js';
import { memoryLeakWarning } from '../src/enforce/leaks.js';
import type { JournalRecord } from '../src/journal/format.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, startAssembled } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import type { Checkpoint } from '../src/evidence/sink.js';
import type { MCPackConfig } from '../src/types.js';
import { assembleEnforcing } from './support/enforce.js';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/**
 * 21A-11: a machine whose every account read fails, so the account checks fail closed, whatever this machine is. The
 * other built checks keep HEALTHY_IO's answers (21A-12a, 21A-14), so none reads this machine's paths or policy files.
 */
const BLIND: EnforceIo = { ...HEALTHY_IO, platform: 'unsupported', userIds: () => 'unreadable', groupIds: () => 'unreadable', groupNames: () => 'unreadable' };

// ─── The renderers ─────────────────────────────────────────────────────────────

function result(id: string, status: EnforceCheckStatus, detail = '', paths?: number): EnforceCheckResult {
  return { id: id as EnforceCheckResult['id'], status, detail, ...(paths === undefined ? {} : { paths }) };
}

/** §1.6's example for a pass: every ID of the table, `sudo` unreadable, 12 paths for `owner`. */
const PASSING: readonly EnforceCheckResult[] = [
  result('root', 'pass'),
  result('privileges', 'pass'),
  result('ancestor_user', 'pass'),
  result('owner', 'pass', '', 12),
  result('mode', 'pass'),
  result('launcher', 'pass'),
  result('upstream', 'pass'),
  result('sudo', 'unreadable', 'ignored'),
  result('wsl', 'pass'),
  result('developer_approver', 'pass'),
  result('declaration', 'pass'),
];

const ENFORCE_EXAMPLE =
  'MCPack: enforce mode: the separate-OS-user check passed: root pass; privileges pass; ancestor_user pass; owner pass (12 paths); mode pass; launcher pass; upstream pass; sudo unreadable (config.enforce.declaration covers it); wsl pass; developer_approver pass; declaration pass. Tamper alarm: remote.';

describe('21A-10 §1.6: the three lines', () => {
  it('the enforce line is the draft\'s example, word for word', () => {
    expect(enforcePassLine(PASSING, 'remote')).toBe(ENFORCE_EXAMPLE);
    expect(enforcePassLine(PASSING, 'local (not off-machine)')).toBe(ENFORCE_EXAMPLE.replace('Tamper alarm: remote.', 'Tamper alarm: local (not off-machine).'));
    expect(enforcePassLine(PASSING, 'none')).toMatch(/ Tamper alarm: none\.$/);
  });

  it('the refusal names every failed check in table order, in the draft\'s text, and nothing else', () => {
    const results = PASSING.map((r) => (r.id === 'launcher' ? result('launcher', 'fail', 'the working directory isn\'t config.enforce.launcher.cwd') : r.id === 'root' ? result('root', 'fail', 'the gate runs as root') : r));
    expect(enforceFailText(results)).toBe(
      "MCPack: config.enforce is given, but the separate-OS-user check failed: root (the gate runs as root); launcher (the working directory isn't config.enforce.launcher.cwd). MCPack doesn't fall back to watch mode: fix these, or remove config.enforce to run in watch mode. See docs/enforce-mode.md.",
    );
    expect(enforceFailText(PASSING)).toBeUndefined();
    // `declared` and `unreadable` are not failures (§1.1).
    expect(enforceFailText([result('sudo', 'declared'), result('wsl', 'unreadable', 'x')])).toBeUndefined();
  });

  it('the watch line is the draft\'s, with a failed check\'s detail and the failed checks\' words', () => {
    const results = PASSING.map((r) =>
      r.id === 'ancestor_user'
        ? result('ancestor_user', 'fail', 'process 41 ("node"), an ancestor, runs as the gate\'s user 1000; start the gate through the launcher, which must exec Node')
        : r.id === 'launcher' || r.id === 'declaration'
          ? result(r.id, 'fail', "config.enforce isn't given")
          : r,
    );
    expect(watchLine(results, 'none')).toBe(
      "MCPack: watch mode (config.enforce isn't given): this copy records what enforce mode would do and blocks nothing on risk. " +
        'The separate-OS-user check as enforce mode would run it: root pass; privileges pass; ' +
        'ancestor_user fail (process 41 ("node"), an ancestor, runs as the gate\'s user 1000; start the gate through the launcher, which must exec Node); ' +
        "owner pass (12 paths); mode pass; launcher fail (config.enforce isn't given); upstream pass; sudo unreadable (config.enforce.declaration covers it); wsl pass; developer_approver pass; declaration fail (config.enforce isn't given). " +
        'Tamper alarm: none. See docs/enforce-mode.md.',
    );
  });

  it('every status: pass, fail, declared, unreadable (one wording for sudo and ancestor_user), the path count', () => {
    const line = watchLine(
      [result('root', 'declared'), result('ancestor_user', 'unreadable'), result('sudo', 'unreadable'), result('owner', 'pass', '', 1), result('mode', 'pass', '', 0), result('wsl', 'fail', '/proc can\'t be read')],
      'none',
    );
    expect(line).toContain('root declared; ancestor_user unreadable (config.enforce.declaration covers it); sudo unreadable (config.enforce.declaration covers it); owner pass (1 path); mode pass (0 paths); wsl fail (/proc can\'t be read).');
  });

  it('a detail is never trusted with a control or invisible character; paths a check escaped are not escaped again', () => {
    const escaped = 'a\\u{202e}b';
    expect(neutralise(escaped)).toBe(escaped);
    expect(neutralise('x\u202ey\nz\u0000')).toBe('x\\u{202e}y\\u{a}z\\u{0}');
    expect(enforceFailText([result('owner', 'fail', '/srv/\u001b[31mred belongs to user 7, not 3')])).toContain('owner (/srv/\\u{1b}[31mred belongs to user 7, not 3)');
    expect(watchLine([result('mode', 'fail', 'line\nbreak')], 'none')).not.toMatch(/\n/);
  });

  it('the report: checked when results exist, failed holds the failed IDs in order, none otherwise', () => {
    expect(enforcementOf(undefined)).toEqual({ checked: false, failed: [] });
    expect(enforcementOf(PASSING)).toEqual({ checked: true, failed: [] });
    // Every check fails: the account reads, `owner` and `mode` on a platform the walk doesn't judge (21A-12a), `sudo` on a policy file that can't be
    // read (21A-14), `secrets` where MCPack can't tell, and `upstream` on a proxy deployment without config.enforce.upstreamCode (21A-13b).
    const proxy = { upstreams: [{ id: 'up', transport: 'stdio', command: '/usr/bin/node', secretFiles: { TOKEN: '/srv/token' } }] };
    const failing = runEnforceCheck({ enforce: undefined, developerApprover: {}, config: proxy }, { ...BLIND, pathFacts: { platform: 'aix' }, readTextFile: () => 'failed' });
    expect(enforcementOf(failing)).toEqual({ checked: true, failed: [...CHECK_IDS] });
    expect(Object.isFrozen(enforcementOf(failing).failed)).toBe(true);
  });
});

// ─── Starts ────────────────────────────────────────────────────────────────────

const RULEBOOK = { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'approver', planCaps: {} } as Rulebook;

function tools(): BuildToolDefinition[] {
  return [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} }, handler: () => 'pong' }] as BuildToolDefinition[];
}

function deploymentKeys(): DeploymentKeysConfig {
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  return { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
}

/** A checkpoint store that is what a remote one is to the gate: compare-and-append, in memory. */
function remoteSink(): NonNullable<NonNullable<MCPackConfig['evidence']>['sink']> {
  const held: Checkpoint[] = [];
  return {
    name: 'remote-test',
    destination: 'test:report-sink',
    write: async (batch) => ({ ackedThroughSeq: batch[batch.length - 1]?.evidenceSeq ?? 0 }),
    close: async () => undefined,
    checkpoints: {
      location: 'remote',
      destination: 'test:report-checkpoints',
      latest: async () => held[held.length - 1] ?? null,
      append: async (cp) => {
        held.push(cp);
        return { ok: true as const };
      },
    },
  };
}

interface Started {
  readonly assembled: Assembled;
  readonly lines: string[];
  writers(): Promise<Extract<JournalRecord, { kind: 'writer' }>[]>;
}

async function start(
  how: 'enforce' | 'watch' | 'watch-seam' | 'ungated',
  over: { sink?: ReturnType<typeof remoteSink>; io?: EnforceIo } = {},
): Promise<Started> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-report-'));
  dirs.push(root);
  const lines: string[] = [];
  const definitions = tools();
  let config: MCPackConfig;
  if (how === 'ungated') {
    config = { allowAll: true } as MCPackConfig;
  } else {
    const file = join(root, 'manifest.json');
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1, deployment: { id: 'report-test', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook: RULEBOOK,
        tools: definitions.map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    config = {
      roles: { agent: { tools: '*' }, approver: { tools: '*' } },
      defaultRole: 'agent',
      // From memory where a test wants a watch copy that enforce mode would accept.
      keys: how === 'watch-seam' ? inMemory(deploymentKeys()) : deploymentKeys(),
      manifest: { file, hash: loadManifest(file).hash },
      journal: { dir: join(root, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
      ...(over.sink === undefined ? {} : { evidence: { sink: over.sink } }),
    } as MCPackConfig;
  }
  const input = {
    ...createBuildBackend(definitions),
    serverInfo: { name: 'report-test', version: '1.0.0' },
    journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const },
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, log: (line: string) => void lines.push(line) },
  };
  const assembled =
    how === 'enforce'
      ? assembleEnforcing(config, over.io === undefined ? input : { ...input, enforceIo: over.io })
      : how === 'watch-seam'
        ? assemble(config, { ...input, enforceIo: over.io ?? HEALTHY_IO })
        : how === 'watch'
          ? assemble(config, { ...input, enforceIo: BLIND })
          : assemble(config, input);
  const started = await startAssembled(assembled);
  cleanups.push(async () => {
    started.handle.destroy();
    await started.journal?.close();
  });
  return {
    assembled: started,
    lines,
    async writers() {
      const records = await started.journal!.store()!.readAfter(0, { limit: 1_000 });
      return records.filter((r): r is Extract<JournalRecord, { kind: 'writer' }> => r.kind === 'writer');
    },
  };
}

const ALL_PASS = /^MCPack: enforce mode: the separate-OS-user check passed: root pass; privileges pass; ancestor_user pass; owner pass \(\d+ paths?\); mode pass; secrets declared; launcher pass; upstream pass; sudo pass; wsl pass; developer_approver pass; declaration pass\. Tamper alarm: /;

const SWAPS_HEADER = 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n';
const coreLimit = (soft: string): string =>
  `Limit                     Soft Limit           Hard Limit           Units     \nMax stack size            8388608              unlimited            bytes     \nMax core file size        ${soft.padEnd(21)}unlimited            bytes     \n`;
const NO_SWAP = SWAPS_HEADER;
const SWAP = `${SWAPS_HEADER}/swapfile                               file\t\t4194300\t\t0\t\t-2\n`;

const PLAIN = 'core\n';
const APPORT = '|/usr/share/apport/apport -p%p -s%s -c%c -d%d -P%P -u%u -g%g -- %E\n';
const COREDUMP = '|/usr/lib/systemd/systemd-coredump %P %u %g %s %t %c %h\n';

/** The healthy seam whose `/proc/swaps`, `/proc/self/limits` and `core_pattern` answer as given (undefined: not there). */
const machine = (swaps: string | undefined, limits: string | undefined, pattern?: string): EnforceIo =>
  degrade({
    readTextFile: (path: string) => {
      const files: Readonly<Record<string, string | undefined>> = { '/proc/swaps': swaps, '/proc/self/limits': limits, '/proc/sys/kernel/core_pattern': pattern };
      const text = files[path];
      return text === undefined ? 'missing' : { text };
    },
  });

const warning = (reason: string): string => `MCPack: warning: keys in memory could reach this machine's disk: ${reason}. See docs/enforce-mode.md.`;

describe('keys in memory could reach the disk: one warning at an enforce start (draft §13.2)', () => {
  it.each([
    ['swap', SWAP, coreLimit('0'), 'it has swap'],
    ['core dumps', NO_SWAP, coreLimit('unlimited'), 'the gate may leave a core dump'],
    ['a core limit in bytes', NO_SWAP, coreLimit('1024'), 'the gate may leave a core dump'],
    ['both, in one line', SWAP, coreLimit('unlimited'), 'it has swap and the gate may leave a core dump'],
    ['swap, the limits unreadable', SWAP, undefined, 'it has swap'],
    ['core dumps, the swaps unreadable', undefined, coreLimit('unlimited'), 'the gate may leave a core dump'],
    ['apport and a core limit of 0', NO_SWAP, coreLimit('0'), 'the gate may leave a core dump', APPORT],
    ['systemd-coredump and a core limit of 0', NO_SWAP, coreLimit('0'), 'the gate may leave a core dump', COREDUMP],
    ['systemd-coredump and no core limit', NO_SWAP, coreLimit('unlimited'), 'the gate may leave a core dump', COREDUMP],
    ['a socket and a core limit of 0', NO_SWAP, coreLimit('0'), 'the gate may leave a core dump', '@/run/coredump.socket\n'],
    ['a pipe, the limits unreadable', NO_SWAP, undefined, 'the gate may leave a core dump', APPORT],
    ['a plain pattern and no core limit', NO_SWAP, coreLimit('unlimited'), 'the gate may leave a core dump', PLAIN],
  ])('%s: the start is not refused and says it once, after its own line', async (_name, swaps, limits, reason, pattern?: string) => {
    const s = await start('enforce', { io: machine(swaps, limits, pattern) });
    expect(s.lines).toHaveLength(2);
    expect(s.lines[0]).toMatch(/^MCPack: enforce mode: /);
    expect(s.lines[1]).toBe(warning(reason));
  });

  it.each([
    ['no swap and a core limit of 0', NO_SWAP, coreLimit('0')],
    ['a plain pattern and a core limit of 0', NO_SWAP, coreLimit('0'), PLAIN],
    ['nothing readable', undefined, undefined],
    ['text that is neither table', 'nonsense\nmore\n', 'Max core file size\n'],
  ])('%s: no line', async (_name, swaps, limits, pattern?: string) => {
    const s = await start('enforce', { io: machine(swaps, limits, pattern) });
    expect(s.lines).toHaveLength(1);
  });

  it('a watch start says nothing of it', async () => {
    const s = await start('watch-seam', { io: machine(SWAP, coreLimit('unlimited')) });
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toMatch(/^MCPack: watch mode /);
  });

  it('not Linux: nothing is read', () => {
    const read = vi.fn(() => ({ text: SWAP }));
    expect(memoryLeakWarning({ platform: 'darwin', readTextFile: read })).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('21A-10 §1.6: a start reports once, to the operator log, and the metric and the record agree with it', () => {
  it('enforce, the reference file sink: one line, the alarm is local, metric and writer record say checked and nothing failed (T-J4 (vi))', async () => {
    const s = await start('enforce');
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toMatch(ALL_PASS);
    expect(s.lines[0]).toMatch(/Tamper alarm: local \(not off-machine\)\.$/);
    expect(s.assembled.handle.metrics().copy).toMatchObject({ mode: 'enforce', enforcement: { checked: true, failed: [] } });
    const writers = await s.writers();
    expect(writers).toHaveLength(1);
    expect(writers[0]).toMatchObject({ mode: 'enforce', enforcement: { checked: true, failed: [] } });
  });

  it('enforce with a remote checkpoint store: the alarm is remote, the mode unchanged', async () => {
    const s = await start('enforce', { sink: remoteSink() });
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toMatch(/Tamper alarm: remote\.$/);
    expect(s.assembled.handle.metrics().copy.mode).toBe('enforce');
  });

  it('watch, a gated deployment: one line with every failed check, the metric and the record list them in table order', async () => {
    const s = await start('watch');
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toMatch(/^MCPack: watch mode \(config\.enforce isn't given\): this copy records what enforce mode would do and blocks nothing on risk\. The separate-OS-user check as enforce mode would run it: root fail \(the gate's user IDs can't be read\); privileges fail \(the gate's groups can't be read\);/);
    expect(s.lines[0]).toMatch(/developer_approver pass; declaration fail \(config\.enforce isn't given\)\. Tamper alarm: local \(not off-machine\)\. See docs\/enforce-mode\.md\.$/);
    // BLIND's account reads fail in a watch copy; `owner`, `mode` and `sudo` pass on HEALTHY_IO's answers, `upstream` as it isn't a proxy (21A-13b).
    const failed = CHECK_IDS.filter((id) => !['owner', 'mode', 'upstream', 'sudo', 'developer_approver'].includes(id));
    expect(s.assembled.handle.metrics().copy).toMatchObject({ mode: 'watch', enforcement: { checked: true, failed } });
    expect((await s.writers())[0]).toMatchObject({ mode: 'watch', enforcement: { checked: true, failed } });
  });

  it('watch with a verified remote store and the same user: watch, Tamper alarm: remote (T-J4 (iv))', async () => {
    const s = await start('watch', { sink: remoteSink() });
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toMatch(/^MCPack: watch mode /);
    expect(s.lines[0]).toMatch(/Tamper alarm: remote\. See docs\/enforce-mode\.md\.$/);
    expect(s.assembled.handle.metrics().copy.mode).toBe('watch');
  });

  it.each(Object.keys(FAILING_READS) as (keyof typeof FAILING_READS)[])('watch, only `%s`\'s read degraded (21A-15): the report has a `fail` entry for it, in the line, the metric and the record', async (id) => {
    const s = await start('watch-seam', { io: degraded(id) });
    expect(s.lines[0]).toContain(`${id} fail (`);
    // `launcher` and `declaration` fail in every watch copy (config.enforce isn't given); `root`'s IDs are `ancestor_user`'s too.
    const failed = [...s.assembled.handle.metrics().copy.enforcement!.failed];
    expect(failed).toContain(id);
    expect((await s.writers())[0]).toMatchObject({ mode: 'watch', enforcement: { checked: true, failed } });
  });

  it('watch where every check but launcher and declaration passes: both fail, since config.enforce isn\'t given (the line and the record agree)', async () => {
    const s = await start('watch-seam');
    expect(s.lines[0]).toMatch(
      /^MCPack: watch mode .* root pass; privileges pass;.* launcher fail \(config\.enforce isn't given\);.* declaration fail \(config\.enforce isn't given\)\./,
    );
    expect(s.assembled.handle.metrics().copy).toMatchObject({ mode: 'watch', enforcement: { checked: true, failed: ['launcher', 'declaration'] } });
    expect((await s.writers())[0]).toMatchObject({ mode: 'watch', enforcement: { checked: true, failed: ['launcher', 'declaration'] } });
  });

  it('a deployment the check did not run for logs no mode line and reports checked: false', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = await start('ungated');
    expect(s.lines).toEqual([]);
    expect(error.mock.calls.flat().join('\n')).not.toMatch(/watch mode|enforce mode/);
    expect(warn.mock.calls.flat().join('\n')).not.toMatch(/watch mode|enforce mode/);
    expect(s.assembled.handle.metrics().copy).toMatchObject({ mode: 'watch', enforcement: { checked: false, failed: [] } });
  });

  it('there is no hourly line: the line is written once, and again by nothing', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout'], shouldAdvanceTime: true });
    try {
      const s = await start('watch');
      // One hour and a second: past any hourly timer's first firing. Longer only multiplies the duties' own ticks.
      await vi.advanceTimersByTimeAsync(3_601_000);
      expect(s.lines.filter((line) => line.startsWith('MCPack: watch mode'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it('with no operator log given the line goes to stderr, never to stdout', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stdoutWrite = vi.spyOn(process.stdout, 'write');
    const root = await mkdtemp(join(tmpdir(), 'mcpack-report-'));
    dirs.push(root);
    const file = join(root, 'manifest.json');
    const definitions = tools();
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1, deployment: { id: 'report-test', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook: RULEBOOK,
        tools: definitions.map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    const before = stdoutWrite.mock.calls.length;
    const assembled = assembleEnforcing(
      {
        roles: { agent: { tools: '*' }, approver: { tools: '*' } }, defaultRole: 'agent', keys: deploymentKeys(),
        manifest: { file, hash: loadManifest(file).hash }, journal: { dir: join(root, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
      } as MCPackConfig,
      { ...createBuildBackend(definitions), serverInfo: { name: 'n', version: '1' }, journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const } },
    );
    const started = await startAssembled(assembled);
    cleanups.push(async () => {
      started.handle.destroy();
      await started.journal?.close();
    });
    expect(err.mock.calls.map((c) => c[0] as string).filter((l) => l.startsWith('MCPack: enforce mode:'))).toHaveLength(1);
    expect(out).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(stdoutWrite.mock.calls.slice(before).map((c) => String(c[0])).join('')).not.toMatch(/MCPack: (enforce|watch) mode/);
  });

  it('a failed enforce check refuses with the report text before anything is built, naming every failed check', () => {
    const config = { allowAll: true, enforce: enforceFixture() } as MCPackConfig;
    let message = '';
    try {
      assemble(config, { enforceIo: BLIND } as Parameters<typeof assemble>[1]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(enforceFailText(runEnforceCheck({ enforce: readEnforceConfig(enforceFixture()), developerApprover: undefined, config }, BLIND)));
    // `owner`, `mode`, `launcher` and `sudo` (21A-12a, 21A-13a, 21A-14) pass on HEALTHY_IO's answers, `upstream` (21A-13b: not a proxy
    // deployment), `secrets` (no key or credential), `developer_approver` and `declaration` on the configuration.
    const passed = ['owner', 'mode', 'secrets', 'launcher', 'upstream', 'sudo', 'developer_approver', 'declaration'];
    for (const id of CHECK_IDS.filter((one) => !passed.includes(one))) expect(message).toContain(`${id} (`);
    for (const id of passed) expect(message).not.toContain(`${id} (`);
    expect(message.indexOf('root (')).toBeLessThan(message.indexOf('wsl ('));
  });
});
