/**
 * The approver socket under enforce mode (21A-12b; contracts draft §1.9, A-14, B-21A-16, plan check M7; T-J5): an enforce
 * copy refuses the temporary-directory fallback with the fixed text, and holds a given `socketPath`'s directory to the
 * private set's rules (`owner` and `mode`, through the seam) before it listens. Watch copies and the loopback TCP mode are
 * unchanged. A deployment with a journal and the approver API served to verified approvers, as a real one is.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { EnforceIo } from '../src/enforce/io.js';
import { judgeSocketDirectory, judgeSocketDirectoryOf } from '../src/enforce/socket.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { APPROVER_SOCKET_UNDER_TMPDIR, assemble, servingSurface, startAssembled } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import type { MCPackApproverListener, MCPackConfig } from '../src/types.js';
import { HEALTHY_IO, assembleEnforcing } from './support/enforce.js';
import { separateApproverMapping, stdioWithApproverApi } from './support/separate-approver.js';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TOOLS: BuildToolDefinition[] = [{ name: 'ping', inputSchema: { type: 'object' }, handler: () => 'pong' }];
const RULEBOOK = { version: 1, planApproverRole: 'approver', planCaps: {}, tools: { ping: { needsPlan: false } } } as Rulebook;

function root(longName = false): string {
  const base = mkdtempSync(join(tmpdir(), 'mcpack-sock-'));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  if (!longName) return base;
  // A journal directory whose approver socket path is over 103 bytes.
  const long = join(base, 'd'.repeat(80));
  mkdirSync(long, { mode: 0o700 });
  return long;
}

interface Started {
  readonly assembled: Assembled;
  readonly root: string;
  listen(options?: object): Promise<MCPackApproverListener>;
}

async function start(options: { root?: string; watch?: boolean; io?: EnforceIo } = {}): Promise<Started> {
  const dir = options.root ?? root();
  // A deployment ID of its own: the fallback socket is named for it, under the real temporary directory.
  const id = `socket-${randomBytes(6).toString('hex')}`;
  const file = join(dir, 'manifest.json');
  writeFileSync(
    file,
    JSON.stringify({
      mcpackManifest: 1, deployment: { id, generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook: RULEBOOK,
      tools: TOOLS.map((tool) => manifestToolEntry(tool, 'local')),
    }),
    { mode: 0o600 },
  );
  const k = (keyId: string) => ({ active: { id: keyId, key: randomBytes(32) } });
  const keys: DeploymentKeysConfig = { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
  const config: MCPackConfig = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } },
    identity: stdioWithApproverApi('agent'),
    roleMapping: separateApproverMapping('approver'),
    keys,
    manifest: { file, hash: loadManifest(file).hash },
    journal: { dir: join(dir, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
  };
  const input = {
    ...createBuildBackend(TOOLS),
    serverInfo: { name: 'socket-test', version: '1.0.0' },
    journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const },
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 } },
  };
  const assembled =
    options.watch === true
      ? assemble(config, { ...input, enforceIo: options.io ?? HEALTHY_IO })
      : assembleEnforcing(config, { ...input, ...(options.io === undefined ? {} : { enforceIo: options.io }) });
  cleanups.push(() => assembled.handle.destroy({ timeoutMs: 0 }));
  await startAssembled(assembled);
  const surface = servingSurface(assembled);
  return {
    assembled,
    root: dir,
    async listen(opts) {
      const listener = await surface.createApproverListener(opts);
      cleanups.push(() => listener.close());
      return listener;
    },
  };
}

/** The healthy seam with `lstat` answering for given paths (a `PathStat`, or a `PathError`). */
function seam(answers: Record<string, { type: 'directory'; uid: number; mode: number } | { error: string }>): EnforceIo {
  return {
    ...HEALTHY_IO,
    lstat: (path: string) => answers[path] ?? { type: 'directory', uid: 0, mode: 0o40700 },
  } as EnforceIo;
}

describe('21A-12b: the temporary-directory fallback (draft §1.9, A-14, B-21A-16)', () => {
  it('an enforce copy refuses it with the fixed text and listens nowhere; a given socketPath in a good directory listens', async () => {
    const dir = root(true);
    const s = await start({ root: dir });
    await expect(s.listen()).rejects.toThrow(new Error(APPROVER_SOCKET_UNDER_TMPDIR));
    expect(APPROVER_SOCKET_UNDER_TMPDIR).toBe(
      'MCPack: the approver socket would be under a temporary directory; give createApproverListener({ socketPath }) a path under a directory the enforce check accepts, or shorten journal.dir.',
    );
    // Short enough for a socket (the journal's own directory is the long one).
    const socketDir = join(root(), 'sock');
    const listener = await s.listen({ socketPath: join(socketDir, 'a.sock') });
    expect(listener.address).toEqual({ socketPath: join(socketDir, 'a.sock') });
    expect(statSync(socketDir).mode & 0o777).toBe(0o700);
  });

  it('a watch copy falls back as it always did', async () => {
    const s = await start({ root: root(true), watch: true });
    const listener = await s.listen();
    const address = listener.address as { socketPath: string };
    expect(address.socketPath.startsWith(join(tmpdir(), `mcpack-${process.getuid!()}`))).toBe(true);
    expect(address.socketPath.endsWith('.sock')).toBe(true);
  });

  it('a short journal path is the journal\'s own socket, and loopback TCP is unchanged, in enforce mode', async () => {
    const dir = root();
    const s = await start({ root: dir });
    const tcp = await s.listen({ tcp: {} });
    expect('port' in tcp.address).toBe(true);
    await tcp.close();
    const listener = await s.listen();
    expect(listener.address).toEqual({ socketPath: join(dir, 'journal', 'approver', 'approver.sock') });
  });
});

describe('21A-12b (CTO 2026-12-16): the no-journal default is under the temporary directory too', () => {
  async function noJournal(watch: boolean): Promise<Assembled> {
    const config: MCPackConfig = { roles: { agent: { tools: '*' } }, identity: stdioWithApproverApi('agent') };
    const input = { ...createBuildBackend(TOOLS), serverInfo: { name: 'socket-test', version: '1.0.0' } };
    const assembled = watch ? assemble(config, { ...input, enforceIo: HEALTHY_IO }) : assembleEnforcing(config, input);
    cleanups.push(() => assembled.handle.destroy({ timeoutMs: 0 }));
    return startAssembled(assembled);
  }

  it('an enforce copy with no journal and no socketPath is refused with the text; a socketPath the walk accepts listens', async () => {
    const surface = servingSurface(await noJournal(false));
    await expect(surface.createApproverListener()).rejects.toThrow(new Error(APPROVER_SOCKET_UNDER_TMPDIR));
    const listener = await surface.createApproverListener({ socketPath: join(root(), 'sock', 'a.sock') });
    cleanups.push(() => listener.close());
    expect('socketPath' in listener.address).toBe(true);
  });

  it('watch with no journal still listens at the default', async () => {
    const surface = servingSurface(await noJournal(true));
    const listener = await surface.createApproverListener();
    cleanups.push(() => listener.close());
    expect((listener.address as { socketPath: string }).socketPath).toBe(join(tmpdir(), `mcpack-${process.getuid!()}`, 'approver.sock'));
  });
});

describe('21A-12b: a given socketPath\'s directory is held to the private set\'s rules (draft §1.9; plan check M7)', () => {
  it('refuses a directory with group or other access, another user\'s, or under a parent others can write, naming it, and listens nothing', async () => {
    const dir = root();
    const socketDir = join(dir, 'sock');
    const socketPath = join(socketDir, 'a.sock');
    const wide = await start({ root: dir, io: seam({ [socketDir]: { type: 'directory', uid: 0, mode: 0o40777 } }) });
    await expect(wide.listen({ socketPath })).rejects.toThrow(
      new Error(`MCPack: the approver socket's directory ${socketDir} fails the enforce check: ${socketDir} has mode 0777; it must have no group or other access.`),
    );
    expect(existsSync(socketDir)).toBe(false);
    expect(existsSync(socketPath)).toBe(false);

    const other = join(root(), 'sock');
    const foreign = await start({ root: dirname2(other), io: seam({ [other]: { type: 'directory', uid: 5, mode: 0o40700 } }) });
    await expect(foreign.listen({ socketPath: join(other, 'a.sock') })).rejects.toThrow(
      new Error(`MCPack: the approver socket's directory ${other} fails the enforce check: ${other} belongs to user 5, not user 0.`),
    );

    const parent = root();
    const shared = await start({ root: root(), io: seam({ [parent]: { type: 'directory', uid: 0, mode: 0o40777 } }) });
    await expect(shared.listen({ socketPath: join(parent, 'sock', 'a.sock') })).rejects.toThrow(
      `MCPack: the approver socket's directory ${join(parent, 'sock')} fails the enforce check: ${parent} is writable by group or others.`,
    );
  });

  it('a refusal leaves the copy able to listen where the check accepts', async () => {
    const dir = root();
    const bad = join(dir, 'bad');
    const s = await start({ root: dir, io: seam({ [bad]: { type: 'directory', uid: 0, mode: 0o40770 } }) });
    await expect(s.listen({ socketPath: join(bad, 'a.sock') })).rejects.toThrow('fails the enforce check');
    const listener = await s.listen({ socketPath: join(dir, 'good', 'a.sock') });
    expect(listener.address).toEqual({ socketPath: join(dir, 'good', 'a.sock') });
  });

  it('a directory that does not exist yet is judged by its parent; the listener makes it 0700', async () => {
    const dir = root();
    const missing = join(dir, 'new');
    const s = await start({ root: dir, io: seam({ [missing]: { error: 'ENOENT' } as never }) });
    await s.listen({ socketPath: join(missing, 'a.sock') });
    expect(statSync(missing).mode & 0o777).toBe(0o700);
    const gone = root();
    const noParent = await start({ root: gone, io: seam({ [join(gone, 'x')]: { error: 'ENOENT' } as never, [join(gone, 'x', 'y')]: { error: 'ENOENT' } as never }) });
    await expect(noParent.listen({ socketPath: join(gone, 'x', 'y', 'a.sock') })).rejects.toThrow(
      `MCPack: the approver socket's directory ${join(gone, 'x', 'y')} fails the enforce check: ${join(gone, 'x')} can't be examined (ENOENT).`,
    );
  });

  it('a watch copy accepts the same directory, and a path that is not absolute is the listener\'s own refusal', async () => {
    const dir = root();
    const socketDir = join(dir, 'sock');
    const watch = await start({ root: dir, watch: true, io: seam({ [socketDir]: { type: 'directory', uid: 0, mode: 0o40777 } }) });
    // The directory is really made 0700 by the listener; the walk of a watch copy is not asked.
    const listener = await watch.listen({ socketPath: join(socketDir, 'a.sock') });
    expect(listener.address).toEqual({ socketPath: join(socketDir, 'a.sock') });
    const enforcing = await start({ root: root() });
    await expect(enforcing.listen({ socketPath: 'relative/a.sock' })).rejects.toThrow('socketPath must be an absolute path');
  });

  it('judgeSocketDirectory: a seam that fails to answer, and a platform with no user ID, fail with the walk\'s own details', () => {
    expect(judgeSocketDirectory('/x/sock', { ...HEALTHY_IO, pathFacts: { uid: undefined } })).toBe(
      "MCPack: the approver socket's directory /x/sock fails the enforce check: / can't be examined (no user ID).",
    );
    expect(
      judgeSocketDirectory('/x/sock', {
        ...HEALTHY_IO,
        lstat: () => {
          throw Object.assign(new Error('boom'), { code: 'EIO' });
        },
      }),
    ).toBe("MCPack: the approver socket's directory /x/sock fails the enforce check: / can't be examined (EIO).");
    expect(judgeSocketDirectory('/x/sock', HEALTHY_IO)).toBeUndefined();
    // 21A-13a (the branches 21A-12b left): a throw without a string code reads `error`; a gate no seam was kept for is
    // judged on the real system, as judgeSocketDirectory with no seam is.
    for (const thrown of [5, null, Object.assign(new Error('odd'), { code: 13 })]) {
      expect(
        judgeSocketDirectory('/x/sock', {
          ...HEALTHY_IO,
          lstat: () => {
            throw thrown;
          },
        }),
      ).toBe("MCPack: the approver socket's directory /x/sock fails the enforce check: / can't be examined (error).");
    }
    const directory = mkdtempSync(join(tmpdir(), 'mcpack-sock-unremembered-'));
    try {
      expect(judgeSocketDirectoryOf({}, directory)).toBe(judgeSocketDirectory(directory));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

/** The directory above `path`. */
function dirname2(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}
