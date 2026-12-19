/**
 * The `Host` and `Origin` allowlist entries' case rule (21A-29e, board decision 10).
 *
 * SDK 2.4 compares an entry as written with the request's lowercase hostname, so an entry with a capital matches
 * nothing; SDK 2.6 compares case-insensitively and matches. An entry with an ASCII capital letter is refused at
 * startup instead, so the same configuration means the same on every SDK. An origin entry (scheme://host[:port]) may
 * hold a capital nowhere, its scheme included: the whole entry is compared as written on 2.4.
 *
 * @since v2.0 (Phase 21)
 */

/** Throws `MCPack: <option> must be in lower case…` for the first entry with an ASCII capital letter. Never names the value. */
export function refuseCapitalEntries(option: string, entries: readonly string[], label: string = option): void {
  const index = entries.findIndex((entry) => /[A-Z]/.test(entry));
  if (index === -1) return;
  throw new Error(`MCPack: ${label}[${index}] has a capital letter; host names must be in lower case, so write every ${option} entry in lower case.`);
}
