/**
 * Whether a proxy upstream's command is a native executable (21A-13b; contracts draft §1.3 "The native form"): a
 * regular file that "starts with an ELF or Mach-O header". A script (`#!`) isn't native: its interpreter would load it.
 * Neither is anything else, so it is an unsupported loader.
 *
 * The test is the draft's rule exactly, in one function ({@link nativeHeader}), so a stricter one (this platform's own
 * format and processor) is a change here alone. The system read opens the file as MCPack opens a file it reads
 * (21A-12b): `O_NOFOLLOW`, then the descriptor's `fstat`, and without blocking, so a FIFO can't hang startup.
 *
 * @since v2.0 (Phase 21)
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { codeOf } from './walk.js';
import type { PathError } from './walk.js';

/** How many of a command's first bytes are read. The draft's test needs 4; the rest are for a stricter test. */
export const HEADER_BYTES = 64;

/**
 * The first bytes of a proxy upstream's command, or why there are none. A seam member (draft §1.10).
 *
 * @since v2.0 (Phase 21)
 */
export type CommandHeaderRead = (path: string) => Uint8Array | PathError;

/** A format's magic numbers, as the file's first bytes. */
const MAGICS: readonly (readonly ['elf' | 'mach-o', readonly number[]])[] = [
  ['elf', [0x7f, 0x45, 0x4c, 0x46]],
  // Mach-O, 32 and 64 bit, in either byte order (MH_MAGIC, MH_CIGAM, MH_MAGIC_64, MH_CIGAM_64).
  ['mach-o', [0xfe, 0xed, 0xfa, 0xce]],
  ['mach-o', [0xce, 0xfa, 0xed, 0xfe]],
  ['mach-o', [0xfe, 0xed, 0xfa, 0xcf]],
  ['mach-o', [0xcf, 0xfa, 0xed, 0xfe]],
  // A universal (fat) Mach-O file, 32 and 64 bit, in either byte order (FAT_MAGIC, FAT_CIGAM, FAT_MAGIC_64, FAT_CIGAM_64).
  ['mach-o', [0xca, 0xfe, 0xba, 0xbe]],
  ['mach-o', [0xbe, 0xba, 0xfe, 0xca]],
  ['mach-o', [0xca, 0xfe, 0xba, 0xbf]],
  ['mach-o', [0xbf, 0xba, 0xfe, 0xca]],
];

/**
 * The header test (draft §1.3, "The native form"): `elf` or `mach-o` when `bytes` start with that format's header,
 * undefined for anything else (a `#!` script, text, too few bytes).
 *
 * @since v2.0 (Phase 21)
 */
export function nativeHeader(bytes: Uint8Array): 'elf' | 'mach-o' | undefined {
  return MAGICS.find(([, magic]) => magic.every((byte, index) => bytes[index] === byte))?.[0];
}

/**
 * The system's read of a command's first {@link HEADER_BYTES} bytes: opened `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, the
 * descriptor a regular file by `fstat`. A failure is its error's code, which the check reports as
 * `can't be examined (<code>)`.
 *
 * @internal
 */
export function systemCommandHeader(path: string): Uint8Array | PathError {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return { error: 'not a regular file' };
    const buffer = new Uint8Array(HEADER_BYTES);
    return buffer.slice(0, readSync(fd, buffer, 0, HEADER_BYTES, 0));
  } catch (error) {
    return { error: codeOf(error) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
