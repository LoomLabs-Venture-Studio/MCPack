/**
 * The `Host` and `Origin` allowlist entries' case rule (21A-29e, board decision 10).
 *
 * SDKs have differed: 2.4 compared an entry as written with the request's lowercase hostname, so an entry with a
 * capital matched nothing; 2.6, the floor MCPack declares, ignores case in host names, but still compares a
 * `scheme://*` origin entry as written. An entry with an ASCII capital letter is refused at startup, its scheme
 * included, so a configuration never depends on which of these an SDK does.
 *
 * @since v2.0 (Phase 21)
 */

/** Throws `MCPack: <option> must be in lower case…` for the first entry with an ASCII capital letter. Never names the value. */
export function refuseCapitalEntries(option: string, entries: readonly string[], label: string = option): void {
  const index = entries.findIndex((entry) => /[A-Z]/.test(entry));
  if (index === -1) return;
  throw new Error(`MCPack: ${label}[${index}] has a capital letter; host names must be in lower case, so write every ${option} entry in lower case.`);
}
