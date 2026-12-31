/**
 * The journal's I/O layer (plan 19-03): the all-bytes write path and the
 * failed state (IO-1 … IO-3), the filesystem checks (IO-4), the directory
 * rules (IO-5), the startup fsync probe (IO-6) and the batch checksum (IO-7). Faults are injected in process (`support/fault-fs.ts`,
 * D-19-35); everything runs under the OS temp directory, never a Windows
 * drive.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALWAYS_SUBDIRS,
  createFileDurably,
  ensureJournalSubdir,
  linkDurably,
  NATIVE_WINDOWS_REFUSAL,
  prepareJournalDir,
  renameDurably,
} from '../src/journal/dir.js';
import { createFileOps, JournalFailedError, nodeRawFs, type FileOps } from '../src/journal/fileops.js';
import { batchChecksum } from '../src/journal/checksum.js';
import {
  checkJournalFilesystem,
  FS_MAGIC,
  inMemoryFsRefusal,
  networkFsRefusal,
  OVERLAYFS_WARNING,
  TMPFS_REFUSAL,
} from '../src/journal/fs-check.js';
import {
  DEFAULT_FSYNC_BUDGET_CEILING_MS,
  FSYNC_PROBE_FILE,
  FSYNC_PROBE_MAX_MS,
  FSYNC_PROBE_MAX_SAMPLES,
  fsyncBudgetWarning,
  probeFsync,
} from '../src/journal/fsync-probe.js';
import { faultFs } from './support/fault-fs.js';

const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-journal-io-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let scratchCount = 0;
/** A fresh 0700 directory under the test root. */
function scratch(): string {
  const dir = join(ROOT, `t${++scratchCount}`);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

/** The rejection's message (fails the test if the promise resolves). */
async function messageOf(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => new Error('expected a rejection'),
    (e: unknown) => e,
  );
  return (err as Error).message;
}

async function codeOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => 'resolved',
    (e: unknown) => (e as { code?: unknown }).code,
  );
}

const DATA = Buffer.from('0123456789abcdef');

/** Every FileOps call, each of which must reject once the journal failed. */
function everyCall(ops: FileOps, fd: number, dir: string): [string, () => Promise<unknown>][] {
  const file = join(dir, 'journal');
  return [
    ['open', () => ops.open(file, 'r')],
    ['close', () => ops.close(fd)],
    ['appendAt', () => ops.appendAt(fd, DATA, 0)],
    ['readAt', () => ops.readAt(fd, Buffer.alloc(4), 0)],
    ['fsync', () => ops.fsync(fd)],
    ['fsyncDir', () => ops.fsyncDir(dir)],
    ['ftruncate', () => ops.ftruncate(fd, 0)],
    ['link', () => ops.link(file, join(dir, 'other'))],
    ['rename', () => ops.rename(file, join(dir, 'other'))],
    ['unlink', () => ops.unlink(file)],
    ['mkdir', () => ops.mkdir(join(dir, 'sub'), 0o700)],
    ['chmod', () => ops.chmod(file, 0o600)],
    ['stat', () => ops.stat(file)],
    ['lstat', () => ops.lstat(file)],
    ['statfs', () => ops.statfs(dir)],
  ];
}

describe('FileOps: all bytes or the failed state (ADR-001 §4.4, R-13)', () => {
  it('IO-1: a short write of 3 bytes, then the rest, completes and is acknowledged once', async () => {
    const f = faultFs().shortWrite(3);
    const ops = createFileOps(f.raw);
    const file = join(scratch(), 'journal');
    const fd = await ops.open(file, 'w+', 0o600);
    let acks = 0;
    await ops
      .appendAt(fd, DATA, 0)
      .then(() => ops.fsync(fd))
      .then(() => {
        acks++;
      });
    expect(acks).toBe(1);
    expect(f.calls.write).toBe(2);
    expect(f.calls.fsync).toBe(1);
    expect(readFileSync(file)).toEqual(DATA);
    expect(ops.state).toBe('ok');
    expect(ops.failure).toBeNull();
    await ops.close(fd);
  });

  it('IO-1: several short writes at a later position continue from where each stopped', async () => {
    const f = faultFs();
    const ops = createFileOps(f.raw);
    const file = join(scratch(), 'journal');
    const fd = await ops.open(file, 'w+', 0o600);
    await ops.appendAt(fd, Buffer.from('head:'), 0);
    // 3 bytes, then 1, then 5, then the remaining 7.
    f.shortWrite(3).shortWrite(1).shortWrite(5);
    await ops.appendAt(fd, DATA, 5);
    await ops.fsync(fd);
    expect(f.calls.write).toBe(5);
    expect(readFileSync(file, 'utf8')).toBe(`head:${DATA.toString()}`);
    // An empty append writes nothing and succeeds.
    await ops.appendAt(fd, Buffer.alloc(0), 21);
    expect(f.calls.write).toBe(5);
    await ops.close(fd);
  });

  it.each(['zero-byte write', 'ENOSPC', 'EFBIG', 'EIO'])(
    'IO-2: a %s enters the failed state; every later call rejects and nothing is acknowledged',
    async (fault) => {
      const f = faultFs();
      if (fault === 'zero-byte write') f.zeroWrite();
      else f.fail('write', fault);
      const ops = createFileOps(f.raw);
      const dir = scratch();
      const fd = await ops.open(join(dir, 'journal'), 'w+', 0o600);
      let acks = 0;
      const err = await ops
        .appendAt(fd, DATA, 0)
        .then(() => ops.fsync(fd))
        .then(() => {
          acks++;
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(JournalFailedError);
      const code = fault === 'zero-byte write' ? 'ZERO_WRITE' : fault;
      expect(ops.state).toBe('failed');
      expect(ops.failure).toEqual({ op: 'write', code, message: expect.any(String) });
      expect((err as JournalFailedError).failure).toBe(ops.failure);
      expect((err as JournalFailedError).code).toBe('MCPACK_JOURNAL_FAILED');
      expect((err as Error).message).toBe(
        `MCPack: the journal failed (write: ${code}); nothing more is written or acknowledged until a restart.`,
      );

      const before = { ...f.calls };
      for (const [name, run] of everyCall(ops, fd, dir)) {
        await expect(run(), name).rejects.toBe(err);
      }
      // Nothing reached the disk after the failure, and nothing was acknowledged.
      expect(f.calls).toEqual(before);
      expect(f.calls.fsync).toBe(0);
      expect(acks).toBe(0);
    },
  );

  it('IO-2: a short write followed by ENOSPC (the disk filled mid-batch) fails closed, with the partial bytes unacknowledged', async () => {
    const f = faultFs().shortWrite(3).fail('write', 'ENOSPC');
    const ops = createFileOps(f.raw);
    const file = join(scratch(), 'journal');
    const fd = await ops.open(file, 'w+', 0o600);
    await expect(ops.appendAt(fd, DATA, 0)).rejects.toBeInstanceOf(JournalFailedError);
    expect(ops.failure?.code).toBe('ENOSPC');
    expect(readFileSync(file, 'utf8')).toBe('012');
    await expect(ops.fsync(fd)).rejects.toBeInstanceOf(JournalFailedError);
    expect(f.calls.fsync).toBe(0);
  });

  it('IO-3: an fsync error enters the failed state, and the fault counter shows no second fsync', async () => {
    const f = faultFs().fail('fsync', 'EIO');
    const ops = createFileOps(f.raw);
    const dir = scratch();
    const fd = await ops.open(join(dir, 'journal'), 'w+', 0o600);
    await ops.appendAt(fd, DATA, 0);
    let acks = 0;
    const err = await ops
      .fsync(fd)
      .then(() => {
        acks++;
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JournalFailedError);
    expect(ops.failure).toEqual({ op: 'fsync', code: 'EIO', message: expect.any(String) });
    expect(f.calls.fsync).toBe(1);

    // A retry, or the next batch, is refused before it reaches the disk.
    await expect(ops.fsync(fd)).rejects.toBe(err);
    await expect(ops.appendAt(fd, DATA, DATA.length)).rejects.toBe(err);
    for (const [name, run] of everyCall(ops, fd, dir)) await expect(run(), name).rejects.toBe(err);
    expect(f.calls.fsync).toBe(1);
    expect(f.calls.write).toBe(1);
    expect(acks).toBe(0);
  });

  it('IO-3: a call in flight when the journal fails rejects when it resumes, though its write went through', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = faultFs().fail('fsync', 'EIO');
    f.before('write', () => gate);
    const ops = createFileOps(f.raw);
    const dir = scratch();
    const fdA = await ops.open(join(dir, 'a'), 'w+', 0o600);
    const fdB = await ops.open(join(dir, 'b'), 'w+', 0o600);
    const inFlight = ops.appendAt(fdA, DATA, 0);
    const failed = await ops.fsync(fdB).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(JournalFailedError);
    release();
    await expect(inFlight).rejects.toBe(failed);
    expect(readFileSync(join(dir, 'a'))).toEqual(DATA);
    // The first failure is the one reported.
    expect(ops.failure?.op).toBe('fsync');
  });

  it('IO-3: a directory fsync error, or an ftruncate error, enters the failed state', async () => {
    const dir = scratch();
    const viaDir = faultFs().fail('fsync', 'EIO');
    const opsDir = createFileOps(viaDir.raw);
    await expect(opsDir.fsyncDir(dir)).rejects.toBeInstanceOf(JournalFailedError);
    expect(opsDir.failure).toEqual({ op: 'fsyncDir', code: 'EIO', message: expect.any(String) });
    expect(viaDir.calls.close).toBe(1); // the directory's descriptor was still closed

    // A close error after the failed fsync doesn't replace the fsync's error.
    const both = faultFs().fail('fsync', 'EIO').fail('close', 'EBADF');
    const opsBoth = createFileOps(both.raw);
    await expect(opsBoth.fsyncDir(dir)).rejects.toBeInstanceOf(JournalFailedError);
    expect(opsBoth.failure?.code).toBe('EIO');

    // Opening the directory fails: its entries' durability is unknown.
    const noOpen = faultFs().fail('open', 'EACCES');
    const opsNoOpen = createFileOps(noOpen.raw);
    await expect(opsNoOpen.fsyncDir(dir)).rejects.toBeInstanceOf(JournalFailedError);
    expect(opsNoOpen.failure).toMatchObject({ op: 'fsyncDir', code: 'EACCES' });

    const trunc = faultFs().fail('ftruncate', 'EIO');
    const opsTrunc = createFileOps(trunc.raw);
    const fd = await opsTrunc.open(join(dir, 'journal'), 'w+', 0o600);
    await expect(opsTrunc.ftruncate(fd, 0)).rejects.toBeInstanceOf(JournalFailedError);
    expect(opsTrunc.failure).toMatchObject({ op: 'ftruncate', code: 'EIO' });

    // A thrown non-Error still gives a readable reason.
    const odd = createFileOps({
      ...nodeRawFs,
      fsync: () => Promise.reject('device gone'),
    });
    await expect(odd.fsync(fd)).rejects.toBeInstanceOf(JournalFailedError);
    expect(odd.failure).toEqual({ op: 'fsync', code: 'UNKNOWN', message: 'device gone' });
  });

  it('passes plain calls through on a real directory, and their errors leave the state ok', async () => {
    const ops = createFileOps();
    const dir = scratch();
    const file = join(dir, 'journal');
    const fd = await ops.open(file, 'w+', 0o600);
    await ops.appendAt(fd, DATA, 0);
    await ops.fsync(fd);
    await ops.fsyncDir(dir);

    const head = Buffer.alloc(4);
    expect(await ops.readAt(fd, head, 2)).toBe(4);
    expect(head.toString()).toBe('2345');
    // Reads stop at the end of the file.
    const tail = Buffer.alloc(8);
    expect(await ops.readAt(fd, tail, 12)).toBe(4);
    expect(tail.subarray(0, 4).toString()).toBe('cdef');

    await ops.ftruncate(fd, 10);
    expect((await ops.stat(file)).size).toBe(10);
    await ops.link(file, join(dir, 'kept'));
    expect((await ops.lstat(join(dir, 'kept'))).nlink).toBe(2);
    await ops.rename(join(dir, 'kept'), join(dir, 'moved'));
    await ops.unlink(join(dir, 'moved'));
    await ops.mkdir(join(dir, 'sub'), 0o700);
    await ops.chmod(join(dir, 'sub'), 0o750);
    expect(statSync(join(dir, 'sub')).mode & 0o777).toBe(0o750);
    expect(typeof (await ops.statfs(dir)).type).toBe('number');
    await ops.close(fd);

    expect(await codeOf(ops.stat(join(dir, 'missing')))).toBe('ENOENT');
    expect(await codeOf(ops.open(join(dir, 'missing', 'x'), 'r'))).toBe('ENOENT');
    expect(ops.state).toBe('ok');
  });
});

describe('Filesystem checks (D-19-13, §11.1)', () => {
  const ops = () => createFileOps(faultFs().raw);

  it('IO-4: a 9p filesystem (the Windows drives WSL2 mounts) is refused with the §11.1 text', async () => {
    const f = faultFs().statfsType(FS_MAGIC.V9FS_MAGIC);
    expect(await messageOf(checkJournalFilesystem(scratch(), { fileOps: createFileOps(f.raw), platform: 'linux' }))).toBe(
      "MCPack: the journal directory is on a network or virtual filesystem (9p), where locks and flushes aren't reliable. Use a local disk (for example ext4, xfs or APFS).",
    );
  });

  it.each([
    [FS_MAGIC.NFS_SUPER_MAGIC, 'NFS'],
    [FS_MAGIC.SMB_SUPER_MAGIC, 'SMB'],
    [FS_MAGIC.CIFS_SUPER_MAGIC, 'CIFS'],
    [FS_MAGIC.SMB2_SUPER_MAGIC, 'SMB2'],
    [FS_MAGIC.V9FS_MAGIC, '9p'],
    [FS_MAGIC.FUSE_SUPER_MAGIC, 'FUSE'],
    [FS_MAGIC.CEPH_SUPER_MAGIC, 'Ceph'],
    [FS_MAGIC.AFS_SUPER_MAGIC, 'AFS'],
    [FS_MAGIC.AFS_FS_MAGIC, 'AFS'],
    [FS_MAGIC.FAKEOWNER_MAGIC, 'Docker Desktop shared folder, fakeowner; a named volume works'],
    // f_type sign-extended from 32 bits (CIFS, SMB2) is the same filesystem.
    [FS_MAGIC.CIFS_SUPER_MAGIC | 0, 'CIFS'],
    [FS_MAGIC.SMB2_SUPER_MAGIC | 0, 'SMB2'],
  ])('IO-4: statfs type %i is refused as %s', async (type, name) => {
    const f = faultFs().statfsType(type);
    const fileOps = createFileOps(f.raw);
    // Refused even with the test-only tmpfs flag.
    expect(await messageOf(checkJournalFilesystem(scratch(), { fileOps, platform: 'linux', allowTmpfsForTests: true }))).toBe(
      networkFsRefusal(name),
    );
  });

  it('IO-4: the magic numbers are linux/magic.h\'s, and fakeowner\'s as measured', () => {
    expect(FS_MAGIC).toEqual({
      NFS_SUPER_MAGIC: 0x6969,
      SMB_SUPER_MAGIC: 0x517b,
      CIFS_SUPER_MAGIC: 0xff534d42,
      SMB2_SUPER_MAGIC: 0xfe534d42,
      V9FS_MAGIC: 0x01021997,
      FUSE_SUPER_MAGIC: 0x65735546,
      CEPH_SUPER_MAGIC: 0x00c36400,
      AFS_SUPER_MAGIC: 0x5346414f,
      AFS_FS_MAGIC: 0x6b414653,
      FAKEOWNER_MAGIC: 0x6a656a63,
      TMPFS_MAGIC: 0x01021994,
      RAMFS_MAGIC: 0x858458f6,
      OVERLAYFS_SUPER_MAGIC: 0x794c7630,
    });
  });

  it('IO-4: a `..` behind a link: the file system looked at is the one the journal is opened on (the folded path)', async () => {
    const dir = scratch();
    mkdirSync(join(dir, 'far', 'in'), { recursive: true });
    symlinkSync(join(dir, 'far', 'in'), join(dir, 'link'));
    const asked: string[] = [];
    const real = createFileOps();
    const fileOps: FileOps = { ...real, statfs: (path) => (asked.push(path), real.statfs(path)) };
    mkdirSync(join(dir, 'journal'));
    mkdirSync(join(dir, 'far', 'journal'));
    await checkJournalFilesystem(`${dir}/link/../journal`, { fileOps, platform: 'linux', allowTmpfsForTests: true });
    expect(asked).toEqual([join(dir, 'journal')]);
  });

  it('IO-4: tmpfs passes only with the test flag', async () => {
    const dir = scratch();
    const fileOps = createFileOps(faultFs().statfsType(FS_MAGIC.TMPFS_MAGIC).raw);
    expect(await messageOf(checkJournalFilesystem(dir, { fileOps, platform: 'linux' }))).toBe(TMPFS_REFUSAL);
    expect(TMPFS_REFUSAL).toBe('MCPack: the journal directory is on tmpfs, which is lost at reboot. Use a local disk.');
    expect(await checkJournalFilesystem(dir, { fileOps, platform: 'linux', allowTmpfsForTests: true })).toEqual({
      checked: true,
      type: FS_MAGIC.TMPFS_MAGIC,
      warning: null,
    });
  });

  it('IO-4: ramfs, also lost at reboot, is refused like tmpfs and passes only with the test flag', async () => {
    const dir = scratch();
    const fileOps = createFileOps(faultFs().statfsType(FS_MAGIC.RAMFS_MAGIC).raw);
    expect(await messageOf(checkJournalFilesystem(dir, { fileOps, platform: 'linux' }))).toBe(
      'MCPack: the journal directory is on ramfs, which is lost at reboot. Use a local disk.',
    );
    expect(inMemoryFsRefusal('tmpfs')).toBe(TMPFS_REFUSAL);
    expect(await checkJournalFilesystem(dir, { fileOps, platform: 'linux', allowTmpfsForTests: true })).toEqual({
      checked: true,
      type: FS_MAGIC.RAMFS_MAGIC,
      warning: null,
    });
  });

  it('IO-4: overlayfs logs the warning once and is accepted', async () => {
    const warn = vi.fn();
    const fileOps = createFileOps(faultFs().statfsType(FS_MAGIC.OVERLAYFS_SUPER_MAGIC).raw);
    const result = await checkJournalFilesystem(scratch(), { fileOps, platform: 'linux', warn });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "MCPack: warning: the journal directory is on overlayfs (a container's writable layer), which is usually lost on redeploy. Mount a volume.",
    );
    expect(result).toEqual({ checked: true, type: FS_MAGIC.OVERLAYFS_SUPER_MAGIC, warning: OVERLAYFS_WARNING });

    // By default the warning goes to console.warn.
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await checkJournalFilesystem(scratch(), { fileOps, platform: 'linux' });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(OVERLAYFS_WARNING);
    } finally {
      spy.mockRestore();
    }
  });

  it('IO-4: local filesystems pass; off Linux nothing is checked', async () => {
    const ext4 = await checkJournalFilesystem(scratch(), {
      fileOps: createFileOps(faultFs().statfsType(0xef53).raw),
      platform: 'linux',
    });
    expect(ext4).toEqual({ checked: true, type: 0xef53, warning: null });

    const f = faultFs().statfsType(FS_MAGIC.NFS_SUPER_MAGIC);
    expect(await checkJournalFilesystem(scratch(), { fileOps: createFileOps(f.raw), platform: 'darwin' })).toEqual({
      checked: false,
      type: null,
      warning: null,
    });
    expect(f.calls.statfs).toBe(0);

    // The real filesystem of the test directory (tmpfs allowed: some machines mount /tmp as tmpfs).
    const real = await checkJournalFilesystem(scratch(), { fileOps: ops(), allowTmpfsForTests: true, warn: () => undefined });
    expect(real.warning === null || real.warning === OVERLAYFS_WARNING).toBe(true);
  });

  it('IO-4: a directory not created yet is checked on its nearest existing parent; other statfs errors pass through', async () => {
    const f = faultFs().statfsType(FS_MAGIC.V9FS_MAGIC);
    const missing = join(scratch(), 'a', 'b', 'journal');
    expect(await messageOf(checkJournalFilesystem(missing, { fileOps: createFileOps(f.raw), platform: 'linux' }))).toBe(
      networkFsRefusal('9p'),
    );
    expect(f.calls.statfs).toBe(4);
    expect(existsSync(missing)).toBe(false);

    const denied = faultFs().fail('statfs', 'EACCES');
    expect(await codeOf(checkJournalFilesystem(scratch(), { fileOps: createFileOps(denied.raw), platform: 'linux' }))).toBe('EACCES');
  });
});

describe('The journal directory (§1, §11.1)', () => {
  const uid = process.getuid!();
  const modeOf = (path: string) => statSync(path).mode & 0o777;

  it('IO-5: the directory, missing parents and subdirectories are created 0700, each name made durable by an fsync of its directory', async () => {
    const base = scratch();
    const dir = join(base, 'a', 'b', 'journal');
    const f = faultFs();
    const fileOps = createFileOps(f.raw);
    expect(await prepareJournalDir(`${dir}/`, { fileOps })).toBe(dir);
    for (const path of [join(base, 'a'), join(base, 'a', 'b'), dir, ...ALWAYS_SUBDIRS.map((name) => join(dir, name))]) {
      expect(modeOf(path), path).toBe(0o700);
    }
    expect(ALWAYS_SUBDIRS).toEqual(['quarantine', 'locks', 'duties']);
    expect(f.fsynced).toEqual([base, join(base, 'a'), join(base, 'a', 'b'), dir, dir, dir]);

    // A second start checks and creates nothing.
    const again = faultFs();
    await prepareJournalDir(dir, { fileOps: createFileOps(again.raw) });
    expect(again.calls.mkdir).toBe(0);
    expect(again.calls.fsync).toBe(0);
  });

  it('IO-5: a directory created under a restrictive umask still ends with mode 0700', async () => {
    const dir = join(scratch(), 'journal');
    // mkdir as a umask of 0277 leaves it: 0500, whatever mode was asked for.
    const umasked = faultFs({ ...nodeRawFs, mkdir: (path) => nodeRawFs.mkdir(path, 0o500) });
    expect(await prepareJournalDir(dir, { fileOps: createFileOps(umasked.raw) })).toBe(dir);
    expect(modeOf(dir)).toBe(0o700);
    for (const name of ALWAYS_SUBDIRS) expect(modeOf(join(dir, name))).toBe(0o700);
    expect(umasked.calls.chmod).toBe(4);
  });

  it('IO-5: a directory another copy creates at the same moment is accepted', async () => {
    const dir = join(scratch(), 'journal');
    const f = faultFs();
    let raced = false;
    f.before('mkdir', (path) => {
      if (raced) return;
      raced = true;
      mkdirSync(path as string, { mode: 0o700 });
    });
    f.fail('mkdir', 'EEXIST');
    expect(await prepareJournalDir(dir, { fileOps: createFileOps(f.raw) })).toBe(dir);
    expect(modeOf(dir)).toBe(0o700);
  });

  it('IO-5: an existing directory with mode 0755 is refused with the §11.1 text', async () => {
    const dir = join(scratch(), 'journal');
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    expect(await messageOf(prepareJournalDir(dir, { fileOps: createFileOps() }))).toBe(
      'MCPack: the journal directory must belong to this user with mode 0700, but it has mode 0755.',
    );
  });

  it('IO-5: a directory belonging to another user (stubbed) is refused', async () => {
    const dir = join(scratch(), 'journal');
    mkdirSync(dir, { mode: 0o700 });
    const other = uid + 4242;
    expect(await messageOf(prepareJournalDir(dir, { fileOps: createFileOps(), uid: other }))).toBe(
      `MCPack: the journal directory must belong to this user with mode 0700, but it belongs to user ${uid} (not ${other}).`,
    );
    chmodSync(dir, 0o750);
    expect(await messageOf(prepareJournalDir(dir, { fileOps: createFileOps(), uid: other }))).toBe(
      `MCPack: the journal directory must belong to this user with mode 0700, but it belongs to user ${uid} (not ${other}) and has mode 0750.`,
    );
  });

  it('IO-5: a subdirectory with the wrong mode is refused, naming it', async () => {
    const dir = join(scratch(), 'journal');
    mkdirSync(dir, { mode: 0o700 });
    mkdirSync(join(dir, 'quarantine'));
    chmodSync(join(dir, 'quarantine'), 0o755);
    expect(await messageOf(prepareJournalDir(dir, { fileOps: createFileOps() }))).toBe(
      "MCPack: the journal directory's quarantine/ must belong to this user with mode 0700, but it has mode 0755.",
    );
  });

  it('IO-5: a symbolic link is refused, with or without a trailing slash, and so is a file', async () => {
    const base = scratch();
    const real = join(base, 'real');
    mkdirSync(real, { mode: 0o700 });
    const link = join(base, 'journal');
    symlinkSync(real, link);
    const text = `MCPack: the journal directory must be a directory, not a symbolic link, but "${link}" is one.`;
    expect(await messageOf(prepareJournalDir(link, { fileOps: createFileOps() }))).toBe(text);
    expect(await messageOf(prepareJournalDir(`${link}/`, { fileOps: createFileOps() }))).toBe(text);

    const file = join(base, 'file');
    writeFileSync(file, '');
    expect(await messageOf(prepareJournalDir(file, { fileOps: createFileOps() }))).toBe(
      `MCPack: the journal directory "${file}" exists but isn't a directory.`,
    );
  });

  it('IO-5: a relative path is refused with the §11.1 text', async () => {
    expect(await messageOf(prepareJournalDir('journal', { fileOps: createFileOps() }))).toBe(
      'MCPack: config.journal.dir must be an absolute path, but it is "journal".',
    );
    expect(await messageOf(prepareJournalDir('', { fileOps: createFileOps() }))).toBe(
      'MCPack: config.journal.dir must be an absolute path, but it is "".',
    );
  });

  it('IO-5: without process.getuid (native Windows) the directory is refused with the §11.1 text', async () => {
    const getuid = process.getuid;
    process.getuid = undefined;
    try {
      expect(await messageOf(prepareJournalDir(join(scratch(), 'journal'), { fileOps: createFileOps() }))).toBe(NATIVE_WINDOWS_REFUSAL);
    } finally {
      process.getuid = getuid;
    }
    expect(NATIVE_WINDOWS_REFUSAL).toBe(
      "MCPack: the durable journal isn't available on native Windows in 2.0. Run the server inside WSL; see docs/journal.md.",
    );
  });

  it('IO-5: other lstat and mkdir errors pass through', async () => {
    const dir = join(scratch(), 'journal');
    expect(await codeOf(prepareJournalDir(dir, { fileOps: createFileOps(faultFs().fail('lstat', 'EACCES').raw) }))).toBe('EACCES');
    expect(await codeOf(prepareJournalDir(dir, { fileOps: createFileOps(faultFs().fail('mkdir', 'ENOSPC').raw) }))).toBe('ENOSPC');
  });

  it('IO-5: subdirectories made on first use are 0700 and durable; files, renames and links fsync their directory', async () => {
    const f = faultFs();
    const fileOps = createFileOps(f.raw);
    const dir = await prepareJournalDir(join(scratch(), 'journal'), { fileOps });
    const evidence = await ensureJournalSubdir(dir, 'evidence', { fileOps });
    expect(evidence).toBe(join(dir, 'evidence'));
    expect(modeOf(evidence)).toBe(0o700);
    expect(f.fsynced.at(-1)).toBe(dir);

    const fsyncs = f.fsynced.length;
    const fd = await createFileDurably(fileOps, join(dir, 'journal'));
    expect(f.fsynced.slice(fsyncs)).toEqual([dir]);
    expect(statSync(join(dir, 'journal')).mode & 0o777).toBe(0o600);
    await fileOps.close(fd);
    // Created only if it doesn't exist (by default).
    expect(await codeOf(createFileDurably(fileOps, join(dir, 'journal')))).toBe('EEXIST');

    await linkDurably(fileOps, join(dir, 'journal'), join(dir, 'journal.kept'));
    expect(f.fsynced.at(-1)).toBe(dir);
    await renameDurably(fileOps, join(dir, 'journal.kept'), join(dir, 'journal.old'));
    expect(f.fsynced.at(-1)).toBe(dir);
    const before = f.fsynced.length;
    await renameDurably(fileOps, join(dir, 'journal.old'), join(evidence, 'moved'));
    expect(f.fsynced.slice(before)).toEqual([evidence, dir]);
    expect(existsSync(join(evidence, 'moved'))).toBe(true);
  });
});

// Every probe below runs up to 64 real fsyncs (the fake clock only measures them), so each test gets 60 s.
describe('The startup fsync probe (R-29, ADR-002 §3)', { timeout: 60_000 }, () => {
  /**
   * A fake millisecond clock that each fsync advances by the next duration,
   * so every sample measures exactly that duration.
   */
  function timed(durations: number[]) {
    const f = faultFs();
    let t = 0;
    const queue = [...durations];
    f.before('fsync', () => {
      t += queue.shift() ?? 0;
    });
    return { f, now: () => t };
  }

  it('IO-6: at most 64 samples; p50, p99 (nearest rank), max and the budget 1 ms + 2 × p99; no warning under the ceiling', async () => {
    // 0.1 ms … 6.4 ms in a shuffled order: 208 ms in all, inside the 500 ms cap.
    const durations = Array.from({ length: 70 }, (_, i) => ((i * 37) % 64) / 10 + 0.1);
    const { f, now } = timed(durations);
    const warn = vi.fn();
    const dir = scratch();
    const result = await probeFsync(dir, { fileOps: createFileOps(f.raw), now, warn });
    expect(result).toEqual({
      samples: 64,
      p50Ms: 3.2,
      p99Ms: 6.4,
      maxMs: 6.4,
      budgetMs: 13.8,
      ceilingMs: DEFAULT_FSYNC_BUDGET_CEILING_MS,
      overCeiling: false,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(f.calls.fsync).toBe(FSYNC_PROBE_MAX_SAMPLES);
    expect(f.calls.write).toBe(64);
    expect(warn).not.toHaveBeenCalled();
    // The scratch file is gone.
    expect(existsSync(join(dir, FSYNC_PROBE_FILE))).toBe(false);
    expect(FSYNC_PROBE_FILE).toBe('fsync-probe.tmp');
  });

  it('IO-6: at most 500 ms; above the ceiling the §11.2 warning is logged once', async () => {
    const { f, now } = timed(Array.from({ length: 64 }, () => 120));
    const warn = vi.fn();
    const result = await probeFsync(scratch(), { fileOps: createFileOps(f.raw), now, warn });
    // Samples start at 0, 120, 240, 360 and 480 ms: the sixth would start at 600 ms.
    expect(FSYNC_PROBE_MAX_MS).toBe(500);
    expect(result).toMatchObject({ samples: 5, p50Ms: 120, p99Ms: 120, maxMs: 120, budgetMs: 241, ceilingMs: 25, overCeiling: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'MCPack: warning: fsync p99 in the journal directory is 120.0 ms (5 samples), so the latency budget here is 241.0 ms, above the 25 ms ceiling. See docs/journal.md (storage).',
    );
  });

  it('IO-6: the §11.2 example: p99 31.2 ms over 64 samples gives a 63.4 ms budget, above the 25 ms ceiling', async () => {
    const { f, now } = timed([...Array.from({ length: 63 }, () => 0.5), 31.2]);
    const warn = vi.fn();
    const result = await probeFsync(scratch(), { fileOps: createFileOps(f.raw), now, warn });
    expect(result).toMatchObject({ samples: 64, p50Ms: 0.5, p99Ms: 31.2, budgetMs: 63.4, overCeiling: true });
    expect(warn.mock.calls).toEqual([
      [
        'MCPack: warning: fsync p99 in the journal directory is 31.2 ms (64 samples), so the latency budget here is 63.4 ms, above the 25 ms ceiling. See docs/journal.md (storage).',
      ],
    ]);
  });

  it('IO-6: one slow first sample ends the probe; a higher ceiling silences the warning; console.warn by default', async () => {
    const slow = timed([700]);
    const warn = vi.fn();
    const one = await probeFsync(scratch(), { fileOps: createFileOps(slow.f.raw), now: slow.now, warn });
    expect(one).toMatchObject({ samples: 1, p50Ms: 700, p99Ms: 700, maxMs: 700, budgetMs: 1401 });
    expect(warn.mock.calls[0]![0]).toContain('is 700.0 ms (1 sample), so the latency budget here is 1401.0 ms');

    const quiet = timed(Array.from({ length: 64 }, () => 120));
    expect(await probeFsync(scratch(), { fileOps: createFileOps(quiet.f.raw), now: quiet.now, ceilingMs: 300, warn })).toMatchObject({
      budgetMs: 241,
      ceilingMs: 300,
      overCeiling: false,
    });
    expect(warn).toHaveBeenCalledTimes(1);

    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const loud = timed([700]);
      const result = await probeFsync(scratch(), { fileOps: createFileOps(loud.f.raw), now: loud.now });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(fsyncBudgetWarning(result!));
    } finally {
      spy.mockRestore();
    }
  });

  it("IO-6: with fsyncProbe: 'off' nothing is probed and nothing is logged", async () => {
    const f = faultFs();
    const warn = vi.fn();
    const dir = scratch();
    expect(await probeFsync(dir, { fileOps: createFileOps(f.raw), mode: 'off', ceilingMs: 1, warn })).toBeNull();
    expect(f.calls.open).toBe(0);
    expect(f.calls.fsync).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    expect(existsSync(join(dir, FSYNC_PROBE_FILE))).toBe(false);
  });

  it('IO-6: the real probe measures this directory within its caps and leaves nothing behind', async () => {
    const f = faultFs();
    const dir = scratch();
    // A stale scratch file from a crash during an earlier probe is reused.
    writeFileSync(join(dir, FSYNC_PROBE_FILE), 'stale');
    const result = await probeFsync(dir, { fileOps: createFileOps(f.raw), mode: 'startup', warn: () => undefined });
    expect(result!.samples).toBeGreaterThanOrEqual(1);
    expect(result!.samples).toBeLessThanOrEqual(64);
    expect(f.calls.fsync).toBe(result!.samples);
    expect(result!.p50Ms).toBeLessThanOrEqual(result!.p99Ms);
    expect(result!.p99Ms).toBeLessThanOrEqual(result!.maxMs);
    expect(result!.budgetMs).toBe(Math.round((1 + 2 * result!.p99Ms) * 1000) / 1000);
    expect(existsSync(join(dir, FSYNC_PROBE_FILE))).toBe(false);
  });

  it('IO-6: an fsync error during the probe fails the journal and is the error reported; a cleanup error after a good probe is reported', async () => {
    const f = faultFs().fail('fsync', 'EIO');
    const fileOps = createFileOps(f.raw);
    const err = await probeFsync(scratch(), { fileOps }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JournalFailedError);
    expect(fileOps.failure).toMatchObject({ op: 'fsync', code: 'EIO' });
    expect(f.calls.fsync).toBe(1);

    const cleanup = faultFs().fail('unlink', 'EACCES');
    expect(await codeOf(probeFsync(scratch(), { fileOps: createFileOps(cleanup.raw), warn: () => undefined }))).toBe('EACCES');
  });
});

describe('The batch checksum (§2.5: CRC-32)', () => {
  it('IO-7: CRC-32 of "123456789" is the standard check value 0xCBF43926', () => {
    expect(batchChecksum(Buffer.from('123456789', 'ascii'))).toBe(0xcbf43926);
    expect(batchChecksum(new Uint8Array(0))).toBe(0);
    // Continued over parts, it equals the checksum of the whole.
    expect(batchChecksum(Buffer.from('56789'), batchChecksum(Buffer.from('1234')))).toBe(0xcbf43926);
  });

  it('IO-7: a one-byte flip anywhere in a batch is detected', () => {
    const batch = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 131) & 0xff));
    const good = batchChecksum(batch);
    for (let i = 0; i < batch.length; i++) {
      for (const bit of [0x01, 0x80]) {
        const flipped = Buffer.from(batch);
        flipped[i]! ^= bit;
        expect(batchChecksum(flipped), `byte ${i} bit ${bit}`).not.toBe(good);
      }
    }
    // A whole byte replaced, as a torn write leaves it.
    const torn = Buffer.from(batch);
    torn[150] = 0;
    expect(batchChecksum(torn)).not.toBe(good);
  });
});
