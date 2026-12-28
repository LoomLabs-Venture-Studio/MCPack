/**
 * Text a caller can send that the journal's checksum alone would take for a batch header: letters, digits, `.`, `/`, `_`
 * and `-` only, so every field that takes text takes it, a `_meta` name included.
 *
 * Test-only; never imported from `src/`.
 */
import { crc32 } from 'node:zlib';

const plain = (byte: number): boolean => /[A-Za-z0-9._/-]/.test(String.fromCharCode(byte));

/** Text as long as a header (44 characters), whose bytes pass a header's checksum. */
export const LIKE_A_HEADER: string = ((): string => {
  for (let n = 0; ; n += 1) {
    const text = Buffer.from(`MCJ1zz${n.toString(36).padStart(34, 'a')}`, 'latin1');
    const sum = Buffer.alloc(4);
    sum.writeUInt32LE(crc32(text));
    if (sum.every(plain)) return Buffer.concat([text, sum]).toString('latin1');
  }
})();
