/**
 * The journal's batch checksum (19-FORMAT-DRAFT §2.1, §2.5; plan 19-03).
 *
 * **CRC-32, the IEEE polynomial** (reflected 0xEDB88320, initial and final
 * XOR 0xFFFFFFFF; check value 0xCBF43926 for the ASCII bytes `123456789`),
 * through `zlib.crc32`. The board chose it at the format sign-off (§2.5
 * option (a), 2026-12-09) over ADR-001 §4.4's CRC32C, which Node core
 * doesn't have; ADR-001's wording is updated in Phase 20 (D-19-37).
 * `zlib.crc32` exists on Node 22.13.0, the engines floor (checked in 19-03).
 *
 * It only detects torn and garbled writes; integrity comes from the hash
 * chains (§2.4). A batch header carries two: `payloadCrc` over the payload
 * and `headerCrc` over header bytes 0–39.
 *
 * @since v2.0 (Phase 19)
 */
import { crc32 } from 'node:zlib';

/**
 * CRC-32 of `data`, as an unsigned 32-bit number. Pass a previous result as
 * `previous` to continue it over the next bytes: `batchChecksum(b,
 * batchChecksum(a))` equals the checksum of `a` followed by `b`.
 *
 * @since v2.0 (Phase 19)
 */
export function batchChecksum(data: Uint8Array, previous = 0): number {
  return crc32(data, previous);
}
