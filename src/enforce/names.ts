/**
 * The launch-sensitive environment names (21A-13a; contracts draft §1.2, "Launch-sensitive names") [DOCUMENTED; the
 * list only grows]: the variables a shell, the dynamic loader, OpenSSL, npm or Node reads to find code or change how it
 * runs. One list for every place that judges a variable: a `sudo` or `doas` grant never keeps one (`env_keep`, `setenv`,
 * `keepenv`; 21A-14), `secretFiles` never names one (§1.3), `config.enforce.launcher.env` names only `PATH` and `HOME`,
 * which it requires, and `upstreams[].env` only `HOME` (§1.3, 21A-13b).
 *
 * @since v2.0 (Phase 21)
 */

/** The exact names (G21A-7; G21A-R2-1 put `PATH` and `HOME` back on the list). */
export const LAUNCH_SENSITIVE_NAMES: readonly string[] = Object.freeze([
  'PATH',
  'HOME',
  'TMPDIR',
  'ENV',
  'BASH_ENV',
  'IFS',
  'CDPATH',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'GCONV_PATH',
  'LOCPATH',
  'NLSPATH',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'OPENSSL_CONF',
  'OPENSSL_MODULES',
]);

/**
 * The families: any name that starts with one of these. Names are compared as given (POSIX names are case-sensitive),
 * except `npm_`, which matches in any letter case: npm reads `NPM_CONFIG_*` in any case (21A-29e, board decision 2). The
 * other prefixes name programs that read their variables case-sensitively (the Node.js runtime, the dynamic loaders, bash).
 */
export const LAUNCH_SENSITIVE_PREFIXES: readonly string[] = Object.freeze(['NODE_', 'LD_', 'DYLD_', 'npm_', 'BASH_FUNC_']);

/**
 * Where a launch-sensitive name may still be set, and which (§1.2): `launcher.env` only `PATH` and `HOME` (it must set
 * both); an upstream's `env` only `HOME` (its value is the launcher's, so verified); `secretFiles` none.
 */
export const LAUNCH_SENSITIVE_EXEMPTIONS = Object.freeze({
  launcherEnv: Object.freeze(['PATH', 'HOME']),
  upstreamEnv: Object.freeze(['HOME']),
  secretFiles: Object.freeze([]),
} satisfies Record<string, readonly string[]>);

/** A place that may name a variable: `config.enforce.launcher.env`, `upstreams[].env` or `upstreams[].secretFiles`. */
/** The prefixes that match in any letter case. */
const CASE_INSENSITIVE_PREFIXES: ReadonlySet<string> = new Set(['npm_']);

/** `text` as compared against the family `prefix`: lower-cased for the prefixes that are read in any letter case. */
export function foldForPrefix(prefix: string, text: string): string {
  return CASE_INSENSITIVE_PREFIXES.has(prefix) ? text.toLowerCase() : text;
}

/** Whether `name` starts with the family `prefix`, in any letter case for the prefixes that are read that way. */
export function startsWithLaunchPrefix(name: string, prefix: string): boolean {
  return foldForPrefix(prefix, name).startsWith(prefix);
}

export type VariablePlace = keyof typeof LAUNCH_SENSITIVE_EXEMPTIONS;

/**
 * Whether `name` is launch-sensitive (§1.2) and, when `place` is given, not one of that place's exemptions: `true`
 * means the place may not name it.
 *
 * @since v2.0 (Phase 21)
 */
export function launchSensitive(name: string, place?: VariablePlace): boolean {
  const listed = LAUNCH_SENSITIVE_NAMES.includes(name) || LAUNCH_SENSITIVE_PREFIXES.some((prefix) => startsWithLaunchPrefix(name, prefix));
  if (!listed || place === undefined) return listed;
  return !(LAUNCH_SENSITIVE_EXEMPTIONS[place] as readonly string[]).includes(name);
}
