/**
 * What a `sudoers` `Defaults` parameter does to a grant of the launcher (21A-14; contracts draft §1.4, the `sudo` row):
 * whether it lets the caller's environment through (`!env_reset`, `setenv`, `env_keep` or `env_check` naming or globbing
 * a launch-sensitive name), fixes `PATH` (`secure_path`), undoes that (`!secure_path`, `exempt_group`), sets the default
 * run-as user (`runas_default`), lets the caller choose a root directory (`runchroot`) or sets variables from a file
 * (`env_file`, `restricted_env_file`: the reader can't see what that file sets, nor who may write it). Every other option of
 * `sudoers(5)` (sudo 1.9.15) changes none of these; an option it doesn't list can't be judged.
 *
 * @since v2.0 (Phase 21)
 */
import type { Param } from './sudoers.js';

/**
 * Launch-sensitive environment names (draft §1.2) [DOCUMENTED; the list only grows]: exact names, and the prefixes of
 * the families. Never kept by a grant (`env_keep`, `setenv`, `keepenv`).
 */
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
export const LAUNCH_SENSITIVE_PREFIXES: readonly string[] = Object.freeze(['NODE_', 'LD_', 'DYLD_', 'npm_', 'BASH_FUNC_']);

/**
 * Whether an `env_keep` or `env_check` entry can keep a launch-sensitive name. `sudo` compares the name part (before any
 * `=`) and treats it as a prefix up to its first `*`; a superset of what it matches is judged, so `NODE_*`, `N*`, `*`,
 * `PATH` and `BASH_FUNC_f%%=()*` all keep one, and `LC_*` and `LANG` don't.
 *
 * @since v2.0 (Phase 21)
 */
export function keepsLaunchSensitive(entry: string): boolean {
  const name = entry.split('=')[0] as string;
  const star = name.indexOf('*');
  if (star === -1) return LAUNCH_SENSITIVE_NAMES.includes(name) || LAUNCH_SENSITIVE_PREFIXES.some((prefix) => name.startsWith(prefix));
  const prefix = name.slice(0, star);
  return (
    LAUNCH_SENSITIVE_NAMES.some((sensitive) => sensitive.startsWith(prefix)) ||
    LAUNCH_SENSITIVE_PREFIXES.some((sensitive) => sensitive.startsWith(prefix) || prefix.startsWith(sensitive))
  );
}

/** Every option `sudoers(5)` documents for sudo 1.9.15. */
export const SUDOERS_OPTIONS: ReadonlySet<string> = new Set(
  (
    'admin_flag always_query_group_plugin always_set_home apparmor_profile authenticate authfail_message badpass_message ' +
    'case_insensitive_group case_insensitive_user closefrom closefrom_override command_timeout compress_io editor env_check ' +
    'env_delete env_editor env_file env_keep env_reset exec_background exempt_group fast_glob fdexec fqdn group_plugin ' +
    'ignore_audit_errors ignore_dot ignore_iolog_errors ignore_local_sudoers ignore_logfile_errors ignore_unknown_defaults ' +
    'insults intercept intercept_allow_setid intercept_authenticate intercept_type intercept_verify iolog_dir iolog_file ' +
    'iolog_flush iolog_group iolog_mode iolog_user lecture lecture_file lecture_status_dir listpw log_allowed log_denied ' +
    'log_exit_status log_format log_host log_input log_output log_passwords log_server_cabundle log_server_keepalive ' +
    'log_server_peer_cert log_server_peer_key log_server_timeout log_server_verify log_servers log_stderr log_stdin ' +
    'log_stdout log_subcmds log_ttyin log_ttyout log_year logfile loglinelen long_otp_prompt mail_all_cmnds mail_always ' +
    'mail_badpass mail_no_host mail_no_perms mail_no_user mailerflags mailerpath mailfrom mailsub mailto match_group_by_gid ' +
    'maxseq netgroup_tuple noexec noexec_file noninteractive_auth pam_acct_mgmt pam_askpass_service pam_login_service ' +
    'pam_rhost pam_ruser pam_service pam_session pam_setcred passprompt passprompt_override passprompt_regex passwd_timeout ' +
    'passwd_tries path_info preserve_groups pwfeedback requiretty restricted_env_file rlimit_as rlimit_core rlimit_cpu ' +
    'rlimit_data rlimit_fsize rlimit_locks rlimit_memlock rlimit_nofile rlimit_nproc rlimit_rss rlimit_stack role root_sudo ' +
    'rootpw runas_allow_unknown_id runas_check_shell runas_default runaspw runchroot runcwd secure_path selinux set_home ' +
    'set_logname set_utmp setenv shell_noargs stay_setuid sudoedit_checkdir sudoedit_follow sudoers_locale syslog ' +
    'syslog_badpri syslog_goodpri syslog_maxlen syslog_pid targetpw timestamp_timeout timestamp_type timestampdir ' +
    'timestampowner tty_tickets type umask umask_override use_netgroups use_pty user_command_timeouts utmp_runas verifypw ' +
    'visiblepw'
  ).split(' '),
);

/**
 * A parameter's effect on a grant of the launcher:
 * - `none`: changes nothing the check judges;
 * - `loosens`: the caller's environment, a root directory of the caller's choosing, or an environment file can reach
 *   the launcher;
 * - `securePath`: `PATH` is fixed (needed for `pass`: sudo keeps the caller's `PATH` otherwise, vector 3);
 * - `undoesSecurePath`: `!secure_path`, an empty one, or `exempt_group` (whose members `secure_path` doesn't cover);
 * - `runasDefault`: the default run-as user, `root` or another;
 * - `unjudged`: an option this reader doesn't know, or a form it can't read.
 */
export type ParamEffect =
  | { readonly kind: 'none' | 'loosens' | 'securePath' | 'undoesSecurePath' | 'unjudged' }
  | { readonly kind: 'runasDefault'; readonly root: boolean };

/**
 * The effect of one parameter.
 *
 * @since v2.0 (Phase 21)
 */
export function paramEffect(param: Param): ParamEffect {
  const { name, negated, op, value } = param;
  if (!SUDOERS_OPTIONS.has(name)) return { kind: 'unjudged' };
  const bare = op === undefined;
  switch (name) {
    case 'env_reset':
      if (!bare) return { kind: 'unjudged' };
      return { kind: negated ? 'loosens' : 'none' };
    case 'setenv':
      if (!bare) return { kind: 'unjudged' };
      return { kind: negated ? 'none' : 'loosens' };
    case 'env_keep':
    case 'env_check':
      if (bare) return { kind: negated ? 'none' : 'unjudged' };
      if (op === '-=') return { kind: 'none' };
      return { kind: (value as string).split(/[ \t]+/).some((entry) => entry !== '' && keepsLaunchSensitive(entry)) ? 'loosens' : 'none' };
    case 'secure_path':
      if (bare) return { kind: negated ? 'undoesSecurePath' : 'unjudged' };
      if (op !== '=') return { kind: 'unjudged' };
      return { kind: value === '' ? 'undoesSecurePath' : 'securePath' };
    case 'exempt_group':
      if (bare) return { kind: negated ? 'none' : 'unjudged' };
      return { kind: 'undoesSecurePath' };
    case 'runas_default':
      if (op !== '=') return { kind: 'unjudged' };
      return { kind: 'runasDefault', root: value === 'root' || value === '#0' };
    case 'runchroot':
      return { kind: bare && negated ? 'none' : 'loosens' };
    case 'env_file':
    case 'restricted_env_file':
      // Variables from a file the reader can't see (nor who may write it) reach the launcher.
      return { kind: bare && negated ? 'none' : 'loosens' };
    default:
      return { kind: 'none' };
  }
}
