/**
 * Which filesystems may hold the journal (ADR-001 §4.3 "Network
 * filesystems"; D-19-13; 19-FORMAT-DRAFT §1, §11; plan 19-03).
 *
 * On Linux, `statfs(2)`'s `f_type` names the filesystem:
 * - **Refused:** network and virtual filesystems, where locks and flushes
 *   aren't reliable: NFS, SMB, CIFS, SMB2, 9p (which includes the Windows
 *   drives WSL2 mounts under `/mnt`), FUSE, Ceph, AFS, and Docker Desktop's
 *   shared folders (`fakeowner`; locks on them got stuck).
 * - **Refused unless a test asks:** tmpfs and ramfs, which are lost at reboot
 *   (ramfs added by the CTO at the 19-03 review).
 * - **Warned:** overlayfs, a container's writable layer, usually lost on
 *   redeploy.
 * - Anything else is accepted (ext4, xfs, btrfs, zfs, …).
 *
 * The magic numbers are `linux/magic.h`'s, checked against the header in
 * plan 19-03. AFS has two there: `AFS_SUPER_MAGIC` and kAFS's
 * `AFS_FS_MAGIC`; both are refused. `fakeowner` is Docker Desktop's own
 * filesystem and not in that header: its number was measured with `statfs` on
 * a Mac folder shared into a container (Docker Desktop 29.9.3, kernel
 * 7.0.14-linuxkit).
 *
 * Elsewhere (macOS) `statfs` gives no usable type, so nothing is checked and
 * the docs say network filesystems are unsupported (ADR-001 §4.3).
 *
 * @since v2.0 (Phase 19)
 */
import { dirname, resolve } from 'node:path';
import type { FileOps } from './fileops.js';

/**
 * `f_type` values from `linux/magic.h`, and Docker Desktop's `fakeowner`.
 *
 * @since v2.0 (Phase 19)
 */
export const FS_MAGIC = Object.freeze({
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

/** Refused types and the name the refusal gives. */
const REFUSED: ReadonlyMap<number, string> = new Map([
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
]);

/** The §11.1 refusal for a network or virtual filesystem. */
export function networkFsRefusal(name: string): string {
  return `MCPack: the journal directory is on a network or virtual filesystem (${name}), where locks and flushes aren't reliable. Use a local disk (for example ext4, xfs or APFS).`;
}

/** Filesystems held in memory, refused outside tests, and the name the refusal gives. */
const IN_MEMORY: ReadonlyMap<number, string> = new Map([
  [FS_MAGIC.TMPFS_MAGIC, 'tmpfs'],
  [FS_MAGIC.RAMFS_MAGIC, 'ramfs'],
]);

/** The §11.1 refusal for a filesystem lost at reboot (tmpfs's text; ramfs in the same shape). */
export function inMemoryFsRefusal(name: string): string {
  return `MCPack: the journal directory is on ${name}, which is lost at reboot. Use a local disk.`;
}

/** @since v2.0 (Phase 19) */
export const TMPFS_REFUSAL = inMemoryFsRefusal('tmpfs');

/** @since v2.0 (Phase 19) */
export const OVERLAYFS_WARNING =
  "MCPack: warning: the journal directory is on overlayfs (a container's writable layer), which is usually lost on redeploy. Mount a volume.";

/** @since v2.0 (Phase 19) */
export interface FsCheckOptions {
  readonly fileOps: FileOps;
  /** Tests only: accept tmpfs and ramfs, which are refused outside tests (D-19-13). */
  readonly allowTmpfsForTests?: boolean;
  /** Default `process.platform`. Only Linux is checked. */
  readonly platform?: NodeJS.Platform;
  /** Where the overlayfs warning goes; default `console.warn`. */
  readonly warn?: (message: string) => void;
}

/** @since v2.0 (Phase 19) */
export interface FsCheckResult {
  /** `false` off Linux, where nothing can be checked. */
  readonly checked: boolean;
  /** `statfs`'s `f_type` as an unsigned 32-bit number, or `null` when not checked. */
  readonly type: number | null;
  /** The warning logged (overlayfs), or `null`. */
  readonly warning: string | null;
}

function errorCode(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

/**
 * Checks the filesystem `dir` is on, or will be created on (its nearest
 * existing parent), and refuses the filesystems above with the §11.1 texts.
 * Logs the overlayfs warning once per call.
 *
 * @since v2.0 (Phase 19)
 */
export async function checkJournalFilesystem(dir: string, options: FsCheckOptions): Promise<FsCheckResult> {
  if ((options.platform ?? process.platform) !== 'linux') return { checked: false, type: null, warning: null };

  // Where `prepareJournalDir` makes and opens it: behind a link, a `..` as written leads elsewhere.
  let path = resolve(dir);
  let type: number;
  for (;;) {
    try {
      type = (await options.fileOps.statfs(path)).type;
      break;
    } catch (err) {
      const parent = dirname(path);
      if (errorCode(err) !== 'ENOENT' || parent === path) throw err;
      path = parent;
    }
  }
  // A 32-bit f_type can arrive sign-extended (CIFS, SMB2): compare unsigned.
  type >>>= 0;

  const refused = REFUSED.get(type);
  if (refused !== undefined) throw new Error(networkFsRefusal(refused));
  const inMemory = IN_MEMORY.get(type);
  if (inMemory !== undefined && options.allowTmpfsForTests !== true) throw new Error(inMemoryFsRefusal(inMemory));
  if (type === FS_MAGIC.OVERLAYFS_SUPER_MAGIC) {
    (options.warn ?? ((message: string) => console.warn(message)))(OVERLAYFS_WARNING);
    return { checked: true, type, warning: OVERLAYFS_WARNING };
  }
  return { checked: true, type, warning: null };
}
