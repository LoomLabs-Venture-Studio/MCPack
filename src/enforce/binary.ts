/**
 * Whether a proxy upstream's command is a native executable (21A-13b; contracts draft §1.3 "The native form"): a
 * regular file whose header is this machine's own executable format and processor (board decision Q2, 2026-12-16). A
 * script (`#!`) isn't native: its interpreter would load it. Neither is a file the kernel would not run itself, since
 * Node's `spawn` hands such a file to `/bin/sh`. Anything not recognised fails closed.
 *
 * The test is one function ({@link nativeHeader}). The system read opens the file as MCPack opens a file it reads
 * (21A-12b): `O_NOFOLLOW`, then the descriptor's `fstat`, and without blocking, so a FIFO can't hang startup.
 *
 * @since v2.0 (Phase 21)
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { endianness as endianness_ } from 'node:os';
import { codeOf } from './walk.js';
import type { PathError } from './walk.js';

/** How many of a command's first bytes are read: a Mach-O fat header and 16 `fat_arch_64` entries are 520. */
export const HEADER_BYTES = 1024;

/**
 * The first bytes of a proxy upstream's command, or why there are none. A seam member (draft §1.10).
 *
 * @since v2.0 (Phase 21)
 */
export type CommandHeaderRead = (path: string) => Uint8Array | PathError;

/** What {@link nativeHeader} found: `native`, or not, with `wanted` (this machine's format, as shown) when the file is a native format of another kind. */
export type NativeVerdict = { readonly native: true } | { readonly native: false; readonly wanted?: string };

/** `e_machine` and the shown name for each `process.arch` MCPack knows; any other fails closed. */
const ELF_MACHINES: Readonly<Record<string, readonly [machine: number, name: string, wide: boolean]>> = {
  x64: [62, 'x86-64', true],
  arm64: [183, 'AArch64', true],
  ia32: [3, 'x86', false],
  arm: [40, 'ARM', false],
  ppc64: [21, 'PowerPC 64', true],
  s390x: [22, 'S/390', true],
  riscv64: [243, 'RISC-V 64', true],
  loong64: [258, 'LoongArch 64', true],
};

/** `cputype` and the shown name for each macOS `process.arch`. */
const MACHO_CPUS: Readonly<Record<string, readonly [cpu: number, name: string]>> = {
  arm64: [0x0100000c, 'arm64'],
  x64: [0x01000007, 'x86-64'],
};

type Format = 'ok' | 'wrong' | 'none';

const hasMagic = (bytes: Uint8Array, magic: readonly number[]): boolean => magic.every((byte, index) => bytes[index] === byte);

function elfFormat(bytes: Uint8Array, arch: string, endianness: string): Format {
  if (!hasMagic(bytes, [0x7f, 0x45, 0x4c, 0x46])) return 'none';
  const machine = ELF_MACHINES[arch];
  if (machine === undefined || bytes.length < 20) return 'wrong';
  const little = bytes[5] === 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.getUint16(16, little);
  const right =
    bytes[4] === (machine[2] ? 2 : 1) &&
    bytes[5] === (endianness === 'LE' ? 1 : 2) &&
    bytes[6] === 1 &&
    (type === 2 || type === 3) &&
    view.getUint16(18, little) === machine[0];
  return right ? 'ok' : 'wrong';
}

function machOFormat(bytes: Uint8Array, arch: string): Format {
  const cpu = MACHO_CPUS[arch]?.[0];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = bytes.length >= 4 ? view.getUint32(0, false) : 0;
  // A thin file: any of the four magics is Mach-O; only a little-endian 64-bit executable for this processor is native.
  if ([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe].includes(magic)) {
    return magic === 0xcffaedfe && cpu !== undefined && bytes.length >= 16 && view.getUint32(4, true) === cpu && view.getUint32(12, true) === 2
      ? 'ok'
      : 'wrong';
  }
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return 'none';
  // A fat file and a Java class file share the magic: a class file's major version sits where a fat file's count does.
  const count = bytes.length >= 8 ? view.getUint32(4, false) : 0;
  const size = magic === 0xcafebabf ? 32 : 20;
  if (count < 1 || count > 16 || 8 + count * size > bytes.length) return 'none';
  for (let entry = 0; entry < count; entry += 1) {
    if (cpu !== undefined && view.getUint32(8 + entry * size, false) === cpu) return 'ok';
  }
  return 'wrong';
}

/**
 * The header test (draft §1.3, "The native form", strict by board decision Q2, 2026-12-16). Linux accepts only an ELF
 * file of this processor's class, byte order and `e_machine`, and an executable or shared object type; macOS only a
 * thin 64-bit Mach-O executable for this processor or a universal file with a slice for it. Any other platform or
 * processor fails closed. The platform, processor and byte order are parameters so a test can judge another machine.
 * An x86-64-only program on an Apple Silicon Mac (Rosetta) is refused. `binfmt_misc` isn't read.
 *
 * @since v2.0 (Phase 21)
 */
export function nativeHeader(
  bytes: Uint8Array,
  platform: string = process.platform,
  arch: string = process.arch,
  endianness: string = endianness_(),
): NativeVerdict {
  if (platform !== 'linux' && platform !== 'darwin') return { native: false };
  const format = platform === 'linux' ? elfFormat(bytes, arch, endianness) : machOFormat(bytes, arch);
  if (format === 'ok') return { native: true };
  if (format === 'none') return { native: false };
  const name = platform === 'linux' ? ELF_MACHINES[arch]?.[1] : MACHO_CPUS[arch]?.[1];
  return name === undefined ? { native: false } : { native: false, wanted: `${name} ${platform === 'linux' ? 'ELF' : 'Mach-O'}` };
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
