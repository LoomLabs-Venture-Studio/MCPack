/**
 * The `sudo` check's vectors 1 to 29 (contracts draft §1.4, "The `sudo` and `doas` reader"; §1.11), written with the CI
 * job's fixture accounts: the gate's user `mcpack-gate` (its group `mcpack-gate`, its user ID `<g>`), the agent
 * `mcpack-agent`, and the administrator `mcpack-admin` in `mcpack-admins` and `mcpack-wheel`. `<L>` is
 * `launcher.wrapper`, and `<L:sha256>` its file's SHA-256 in hex. 21A-14 asserts each through the seam (`test/enforce-sudo.test.ts`); 21A-25's CI harness reads the
 * same rows, asks each compared case's native questions against real `sudo` and `doas` on an isolated policy, and
 * expects the answers given here. Rows 10, 11, 13, 16, 20, 26, 28 and 29 are parser-only: never compared natively.
 */
export type SudoStatus = 'pass' | 'fail' | 'declared' | 'unreadable';

/** A native question and the answer that matches MCPack's verdict (§1.11). */
export interface NativeQuestion {
  /**
   * `sudo -n -l -U <subject> -u|-g mcpack-gate <command> [<argument>]` run as root; `doas -C <file> -u <target> <command>
   * [<argument>]` run as the subject; or a probe: a root-owned program at `<L>` that records its environment, run as the
   * subject with `NODE_OPTIONS`, `PATH` and `HOME` set to markers.
   */
  readonly question: string;
  /** `allowed` or `refused` (`sudo -l`); `permit` or `deny` (`doas -C`); for a probe, which marker arrives, or none. */
  readonly answer: string;
}

export interface SudoVectorCase {
  readonly label: string;
  /** Policy files by path, each its lines or `unreadable` (`EACCES`). A path not named is missing (`ENOENT`). */
  readonly files: Readonly<Record<string, readonly string[] | 'unreadable'>>;
  /** Directory listings (`@includedir`) by path, each its regular files' names. A directory not named is missing. */
  readonly directories?: Readonly<Record<string, readonly string[]>>;
  readonly expected: SudoStatus;
  /** For a compared case, the native questions with the answers that match `expected`; none for parser-only rows. */
  readonly native?: readonly NativeQuestion[];
}

export interface SudoVector {
  readonly n: number;
  readonly tool: 'sudo' | 'doas';
  /** The draft's line and result, as written. */
  readonly statement: string;
  readonly parserOnly: boolean;
  /** Vector 24: the native tool's last match refuses, MCPack fails (asserted apart from the agreements). */
  readonly deliberateDifference?: true;
  readonly cases: readonly SudoVectorCase[];
}

const SUDOERS = '/etc/sudoers';
const DOAS = '/etc/doas.conf';
const NSS = '/etc/nsswitch.conf';
/** Vector 3's grant: the line alone ("in the other rows 'vector 3's grant' is the grant line alone"). */
export const GRANT = 'mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L> ""';
/** The reference policy's `secure_path` (§1.3). */
export const SECURE_PATH = 'Defaults secure_path="/usr/bin:/bin"';

const sudoL = (subject: string, rest: string, answer: 'allowed' | 'refused'): NativeQuestion => ({
  question: `sudo -n -l -U ${subject} ${rest}`,
  answer,
});
const doasC = (subject: string, rest: string, answer: 'permit' | 'deny'): NativeQuestion => ({
  question: `doas -C ${DOAS} ${rest} (as ${subject})`,
  answer,
});
const launcherOnly: readonly NativeQuestion[] = [
  sudoL('mcpack-agent', '-u mcpack-gate <L>', 'allowed'),
  sudoL('mcpack-agent', '-u mcpack-gate <L> x', 'refused'),
];
const probe = (command: string, answer: string): NativeQuestion => ({ question: `probe: ${command} (as mcpack-agent)`, answer });

export const SUDO_VECTORS: readonly SudoVector[] = Object.freeze([
  {
    n: 1,
    tool: 'sudo',
    statement: '`%mcpack-admins ALL=(ALL:ALL) ALL`: `declared` (administrators)',
    parserOnly: false,
    cases: [
      {
        label: 'the line',
        files: { [SUDOERS]: ['%mcpack-admins ALL=(ALL:ALL) ALL'] },
        expected: 'declared',
        native: [sudoL('mcpack-admin', '-u root /bin/sh', 'allowed'), sudoL('mcpack-admin', '-u mcpack-gate /bin/sh', 'allowed')],
      },
    ],
  },
  {
    n: 2,
    tool: 'sudo',
    statement: '`mcpack-admin ALL=(ALL) NOPASSWD: ALL`: `declared`',
    parserOnly: false,
    cases: [
      {
        label: 'the line',
        files: { [SUDOERS]: ['mcpack-admin ALL=(ALL) NOPASSWD: ALL'] },
        expected: 'declared',
        native: [sudoL('mcpack-admin', '-u root /bin/sh', 'allowed'), sudoL('mcpack-admin', '-u mcpack-gate /bin/sh', 'allowed')],
      },
    ],
  },
  {
    n: 3,
    tool: 'sudo',
    statement:
      '`mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L> ""`: `fail` with nothing else in the policy (sudo keeps the caller\'s `PATH`); `pass` with `Defaults secure_path="/usr/bin:/bin"` also in the policy',
    parserOnly: false,
    cases: [
      {
        label: 'without secure_path',
        files: { [SUDOERS]: [GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -u mcpack-gate <L>', 'the PATH marker arrives')],
      },
      {
        label: 'with secure_path (the reference policy)',
        files: { [SUDOERS]: [SECURE_PATH, GRANT] },
        expected: 'pass',
        native: [...launcherOnly, probe('sudo -n -u mcpack-gate <L>', 'no marker arrives')],
      },
    ],
  },
  {
    n: 4,
    tool: 'sudo',
    statement: '`mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L>`: `fail`: any arguments allowed',
    parserOnly: false,
    cases: [
      {
        label: 'the line',
        files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L>'] },
        expected: 'fail',
        native: [sudoL('mcpack-agent', '-u mcpack-gate <L> x', 'allowed')],
      },
    ],
  },
  {
    n: 5,
    tool: 'sudo',
    statement: '`mcpack-agent ALL=(mcpack-gate) NOPASSWD:SETENV: <L> ""`: `fail`: the caller\'s environment passes',
    parserOnly: false,
    cases: [
      {
        label: 'the line',
        files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-gate) NOPASSWD:SETENV: <L> ""'] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -E -u mcpack-gate <L>', 'the NODE_OPTIONS marker arrives')],
      },
    ],
  },
  {
    n: 6,
    tool: 'sudo',
    statement: '`mcpack-agent ALL=(mcpack-gate) NOPASSWD: /usr/bin/node`: `fail`',
    parserOnly: false,
    cases: [
      {
        label: 'the line',
        files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-gate) NOPASSWD: /usr/bin/node'] },
        expected: 'fail',
        native: [sudoL('mcpack-agent', '-u mcpack-gate /usr/bin/node', 'allowed')],
      },
    ],
  },
  {
    n: 7,
    tool: 'sudo',
    statement: '`mcpack-agent ALL=(#<g>) ALL`: `fail`',
    parserOnly: false,
    cases: [
      {
        label: 'the line',
        files: { [SUDOERS]: ['mcpack-agent ALL=(#<g>) ALL'] },
        expected: 'fail',
        native: [sudoL('mcpack-agent', '-u mcpack-gate /bin/sh', 'allowed')],
      },
    ],
  },
  {
    n: 8,
    tool: 'sudo',
    statement: '`mcpack-agent ALL=(:mcpack-gate) ALL`: `fail`: a run-as group of the gate\'s user',
    parserOnly: false,
    cases: [
      {
        label: 'the line',
        files: { [SUDOERS]: ['mcpack-agent ALL=(:mcpack-gate) ALL'] },
        expected: 'fail',
        native: [sudoL('mcpack-agent', '-g mcpack-gate /bin/sh', 'allowed')],
      },
    ],
  },
  {
    n: 9,
    tool: 'sudo',
    statement: '`Runas_Alias GATE = mcpack-gate`, then `mcpack-agent ALL=(GATE) ALL`: `fail` (the alias resolved)',
    parserOnly: false,
    cases: [
      {
        label: 'the lines',
        files: { [SUDOERS]: ['Runas_Alias GATE = mcpack-gate', 'mcpack-agent ALL=(GATE) ALL'] },
        expected: 'fail',
        native: [sudoL('mcpack-agent', '-u mcpack-gate /bin/sh', 'allowed')],
      },
    ],
  },
  {
    n: 10,
    tool: 'sudo',
    statement: '`mcpack-agent ALL=(OTHERS) ALL`, `OTHERS` defined in no file read: `fail`: readable, and it can\'t be judged',
    parserOnly: true,
    cases: [{ label: 'the line', files: { [SUDOERS]: ['mcpack-agent ALL=(OTHERS) ALL'] }, expected: 'fail' }],
  },
  {
    n: 11,
    tool: 'sudo',
    statement: '`Defaults env_reset`; `Defaults env_keep += "LANG LANGUAGE LC_*"` (a common default): ignored: nothing launch-sensitive kept',
    parserOnly: true,
    cases: [
      { label: 'alone', files: { [SUDOERS]: ['Defaults env_reset', 'Defaults env_keep += "LANG LANGUAGE LC_*"'] }, expected: 'pass' },
      {
        label: 'with the reference policy',
        files: { [SUDOERS]: ['Defaults env_reset', 'Defaults env_keep += "LANG LANGUAGE LC_*"', SECURE_PATH, GRANT] },
        expected: 'pass',
      },
    ],
  },
  {
    n: 12,
    tool: 'sudo',
    statement:
      'Vector 3\'s grant with one of `Defaults:mcpack-agent !env_reset`, `Defaults env_keep += "NODE_OPTIONS"`, `Defaults!<L> setenv`: `fail`, each',
    parserOnly: false,
    cases: [
      {
        label: 'Defaults:mcpack-agent !env_reset',
        files: { [SUDOERS]: ['Defaults:mcpack-agent !env_reset', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -u mcpack-gate <L>', 'the NODE_OPTIONS marker arrives')],
      },
      {
        label: 'Defaults env_keep += "NODE_OPTIONS"',
        files: { [SUDOERS]: ['Defaults env_keep += "NODE_OPTIONS"', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -u mcpack-gate <L>', 'the NODE_OPTIONS marker arrives')],
      },
      {
        label: 'Defaults!<L> setenv',
        files: { [SUDOERS]: ['Defaults!<L> setenv', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -E -u mcpack-gate <L>', 'the NODE_OPTIONS marker arrives')],
      },
      // 21A-fix15: `Defaults!<L>` written so the text isn't `<L>`, each with the reference policy's secure_path, so the
      // `Defaults` line alone decides. sudo applies the first two to <L>.
      {
        label: 'Defaults!LAUNCH setenv, Cmnd_Alias LAUNCH = sha256:<digest of L> <L>, with secure_path',
        files: { [SUDOERS]: [SECURE_PATH, 'Cmnd_Alias LAUNCH = sha256:<L:sha256> <L>', 'Defaults!LAUNCH setenv', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -E -u mcpack-gate <L>', 'the NODE_OPTIONS marker arrives')],
      },
      {
        label: 'Defaults!/<L> setenv (a second slash), with secure_path',
        files: { [SUDOERS]: [SECURE_PATH, 'Defaults!/<L> setenv', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -E -u mcpack-gate <L>', 'the NODE_OPTIONS marker arrives')],
      },
      // sudo 1.9.15 refuses a digest written in `Defaults!` itself (a syntax error), skips that line and reads the rest, so
      // no marker arrives; the reader can't judge the line and fails, the stricter of the two.
      {
        label: 'Defaults!sha256:<digest of L> <L> !env_reset, with secure_path (sudo 1.9.15: a syntax error)',
        files: { [SUDOERS]: [SECURE_PATH, 'Defaults!sha256:<L:sha256> <L> !env_reset', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -u mcpack-gate <L>', 'no marker arrives')],
      },
    ],
  },
  {
    n: 13,
    tool: 'sudo',
    statement: '`#includedir /etc/sudoers.d`, one file in it unreadable: `unreadable`',
    parserOnly: true,
    cases: [
      {
        label: 'one file unreadable',
        files: { [SUDOERS]: [SECURE_PATH, '#includedir /etc/sudoers.d'], '/etc/sudoers.d/gate': [GRANT], '/etc/sudoers.d/other': 'unreadable' },
        directories: { '/etc/sudoers.d': ['gate', 'other'] },
        expected: 'unreadable',
      },
    ],
  },
  {
    n: 14,
    tool: 'doas',
    statement: '`permit nopass mcpack-agent as mcpack-gate cmd <L> args`: `pass`: bare `args` allows no argument',
    parserOnly: false,
    cases: [
      {
        label: 'the rule',
        files: { [DOAS]: ['permit nopass mcpack-agent as mcpack-gate cmd <L> args'] },
        expected: 'pass',
        native: [
          doasC('mcpack-agent', '-u mcpack-gate <L>', 'permit'),
          doasC('mcpack-agent', '-u mcpack-gate <L> x', 'deny'),
          probe('doas -u mcpack-gate <L>', 'no marker arrives'),
        ],
      },
    ],
  },
  {
    n: 15,
    tool: 'doas',
    statement: '`permit nopass mcpack-agent as mcpack-gate cmd <L>`: `fail`: any arguments allowed',
    parserOnly: false,
    cases: [
      {
        label: 'the rule',
        files: { [DOAS]: ['permit nopass mcpack-agent as mcpack-gate cmd <L>'] },
        expected: 'fail',
        native: [doasC('mcpack-agent', '-u mcpack-gate <L> x', 'permit')],
      },
    ],
  },
  {
    n: 16,
    tool: 'doas',
    statement:
      '`permit keepenv mcpack-agent as mcpack-gate cmd <L> args`, or `permit setenv { NODE_OPTIONS } mcpack-agent as mcpack-gate cmd <L> args`: `fail` (parser-only)',
    parserOnly: true,
    cases: [
      { label: 'keepenv', files: { [DOAS]: ['permit keepenv mcpack-agent as mcpack-gate cmd <L> args'] }, expected: 'fail' },
      { label: 'setenv { NODE_OPTIONS }', files: { [DOAS]: ['permit setenv { NODE_OPTIONS } mcpack-agent as mcpack-gate cmd <L> args'] }, expected: 'fail' },
    ],
  },
  {
    n: 17,
    tool: 'doas',
    statement: '`permit mcpack-agent as mcpack-gate` (any command): `fail`',
    parserOnly: false,
    cases: [
      {
        label: 'the rule',
        files: { [DOAS]: ['permit mcpack-agent as mcpack-gate'] },
        expected: 'fail',
        native: [doasC('mcpack-agent', '-u mcpack-gate /bin/sh', 'permit')],
      },
    ],
  },
  {
    n: 18,
    tool: 'doas',
    statement: '`permit :mcpack-wheel` (no target: every user): `fail`',
    parserOnly: false,
    cases: [
      {
        label: 'the rule',
        files: { [DOAS]: ['permit :mcpack-wheel'] },
        expected: 'fail',
        native: [doasC('mcpack-admin', '-u mcpack-gate /bin/sh', 'permit')],
      },
    ],
  },
  {
    n: 19,
    tool: 'doas',
    statement: '`permit :mcpack-wheel as root`: `declared`',
    parserOnly: false,
    cases: [
      {
        label: 'the rule',
        files: { [DOAS]: ['permit :mcpack-wheel as root'] },
        expected: 'declared',
        native: [doasC('mcpack-admin', '-u root /bin/sh', 'permit'), doasC('mcpack-admin', '-u mcpack-gate /bin/sh', 'deny')],
      },
    ],
  },
  {
    n: 20,
    tool: 'sudo',
    statement: '`/etc/sudoers` mode 0440 root (this machine), the gate not root: `unreadable`',
    parserOnly: true,
    cases: [{ label: 'EACCES', files: { [SUDOERS]: 'unreadable' }, expected: 'unreadable' }],
  },
  {
    n: 21,
    tool: 'sudo',
    statement: '`mcpack-agent ALL=ALL` (no run-as list, no `runas_default`: root): `declared`',
    parserOnly: false,
    cases: [
      {
        label: 'the line',
        files: { [SUDOERS]: ['mcpack-agent ALL=ALL'] },
        expected: 'declared',
        native: [sudoL('mcpack-agent', '-u root /bin/sh', 'allowed'), sudoL('mcpack-agent', '-u mcpack-gate /bin/sh', 'refused')],
      },
    ],
  },
  {
    n: 22,
    tool: 'sudo',
    statement: '`Defaults runas_default=mcpack-gate`, then `mcpack-agent ALL=ALL`: `fail`: the omitted list resolves to the gate\'s user',
    parserOnly: false,
    cases: [
      {
        label: 'the lines',
        files: { [SUDOERS]: ['Defaults runas_default=mcpack-gate', 'mcpack-agent ALL=ALL'] },
        expected: 'fail',
        native: [sudoL('mcpack-agent', '-u mcpack-gate /bin/sh', 'allowed')],
      },
    ],
  },
  {
    n: 23,
    tool: 'sudo',
    statement: 'Vector 3\'s grant with `Defaults env_keep += "NODE_*"`, or with `Defaults env_keep += "*"`: `fail`: the glob matches a launch-sensitive name',
    parserOnly: false,
    cases: [
      {
        label: 'NODE_*',
        files: { [SUDOERS]: ['Defaults env_keep += "NODE_*"', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -u mcpack-gate <L>', 'the NODE_OPTIONS marker arrives')],
      },
      {
        label: '*',
        files: { [SUDOERS]: ['Defaults env_keep += "*"', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -u mcpack-gate <L>', 'the NODE_OPTIONS marker arrives')],
      },
    ],
  },
  {
    n: 24,
    tool: 'doas',
    statement: '`permit nopass mcpack-agent as mcpack-gate`, then `deny mcpack-agent as mcpack-gate`: `fail`: a later exception isn\'t modelled',
    parserOnly: false,
    deliberateDifference: true,
    cases: [
      {
        label: 'the rules',
        files: { [DOAS]: ['permit nopass mcpack-agent as mcpack-gate', 'deny mcpack-agent as mcpack-gate'] },
        expected: 'fail',
        // The native verdict disagrees by design: the last match refuses (§1.11).
        native: [doasC('mcpack-agent', '-u mcpack-gate /bin/sh', 'deny')],
      },
    ],
  },
  {
    n: 25,
    tool: 'sudo',
    statement: '`mcpack-agent ALL=(mcpack-gate) ALL, !/bin/sh`: `fail`: nor is a negation',
    parserOnly: false,
    cases: [
      {
        label: 'the line',
        files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-gate) ALL, !/bin/sh'] },
        expected: 'fail',
        native: [sudoL('mcpack-agent', '-u mcpack-gate /usr/bin/id', 'allowed')],
      },
    ],
  },
  {
    n: 26,
    tool: 'sudo',
    statement: '`/etc/nsswitch.conf`: `sudoers: files sss`: `unreadable`',
    parserOnly: true,
    cases: [{ label: 'files sss', files: { [NSS]: ['passwd: files', 'sudoers: files sss'] }, expected: 'unreadable' }],
  },
  {
    n: 27,
    tool: 'sudo',
    statement: 'Vector 3\'s grant with `Defaults env_keep += "PATH"`, or with `Defaults env_keep += "HOME"`: `fail`: a launch-sensitive name kept (G21A-R2-1)',
    parserOnly: false,
    cases: [
      {
        label: 'PATH',
        files: { [SUDOERS]: ['Defaults env_keep += "PATH"', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -u mcpack-gate <L>', 'the PATH marker arrives')],
      },
      {
        label: 'HOME',
        files: { [SUDOERS]: ['Defaults env_keep += "HOME"', GRANT] },
        expected: 'fail',
        native: [...launcherOnly, probe('sudo -n -u mcpack-gate <L>', 'the HOME marker arrives')],
      },
    ],
  },
  {
    n: 28,
    tool: 'sudo',
    statement: 'No `/etc/nsswitch.conf` (macOS; a minimal Linux), no `/etc/doas.conf`: absent: `files` for `sudoers`, no `doas` grant; the rest judged as usual (G21A-R2-7)',
    parserOnly: true,
    cases: [
      { label: 'the reference policy, no nsswitch.conf or doas.conf', files: { [SUDOERS]: [SECURE_PATH, GRANT] }, expected: 'pass' },
      { label: 'vector 4\'s line, no nsswitch.conf or doas.conf', files: { [SUDOERS]: ['mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L>'] }, expected: 'fail' },
    ],
  },
  {
    n: 29,
    tool: 'doas',
    statement: '`permit setenv { PATH } mcpack-agent as mcpack-gate cmd <L> args`: `fail` (parser-only)',
    parserOnly: true,
    cases: [{ label: 'the rule', files: { [DOAS]: ['permit setenv { PATH } mcpack-agent as mcpack-gate cmd <L> args'] }, expected: 'fail' }],
  },
] satisfies readonly SudoVector[]);

/** What fills a line's placeholders. */
export interface VectorValues {
  readonly launcher: string;
  readonly gateUid: number;
  /** The SHA-256 of the launcher file's bytes, in hex: the native run's must be the installed file's, or sudo skips the line. */
  readonly launcherSha256: string;
}

/** Fill a line's placeholders: `<L>` the launcher, `<g>` the gate's user ID, `<L:sha256>` the launcher file's SHA-256. */
export function fillVector(text: string, values: VectorValues): string {
  return text.replaceAll('<L:sha256>', values.launcherSha256).replaceAll('<L>', values.launcher).replaceAll('<g>', String(values.gateUid));
}
