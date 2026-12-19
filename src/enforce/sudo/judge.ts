/**
 * The `sudo` check's judgement (21A-14; contracts draft §1.4, the `sudo` row, "The `sudo` and `doas` reader" and vectors
 * 1 to 29; FU-15). It judges every grant in `sudoers` and `doas.conf` **for the gate's user**: the user running the gate,
 * or the one `--gate-user` names, never the user running the reader.
 *
 * - `pass`: every file judged, and no grant lets another user run anything as the gate's user but `launcher.wrapper`
 *   with no arguments (`""`; `doas`' bare `args`) and no caller environment holding a launch-sensitive name (no `SETENV`,
 *   `keepenv` or `setenv`; no applicable `!env_reset`, `setenv`, or `env_keep` keeping one; and an applicable
 *   `secure_path`, since sudo keeps the caller's `PATH` otherwise).
 * - `fail`: any other grant to the gate's user, its ID or one of its groups; an omitted run-as list where `runas_default`
 *   isn't root; a `doas` rule with no target; an `@include` of a missing file; a line it can't judge.
 * - `declared`: a run-as list `ALL` or root (or an administrator group), explicit or by default, or `doas` `as root`: an
 *   administrator's right, which only the declaration answers (FU-15). Never a pass.
 * - `unreadable`: a file that exists and can't be read, a `sudoers:` source other than `files`, or a `/etc/sudo.conf` line
 *   that names another policy plugin or moves `plugin_dir` (CTO 2026-12-16).
 *
 * **Order isn't modelled** (C21A-7): a later `!cmd`, exception or `doas` `deny` doesn't rescue a grant, so a superseded
 * grant still fails. The worst result across lines and files wins: `fail` over `unreadable` over `declared` over `pass`.
 *
 * @since v2.0 (Phase 21)
 */
import { posix } from 'node:path';
import { escapeForDisplay } from '../../display.js';
import type { EnforceListing, EnforceTextRead, EnforceUserRead } from '../io.js';
import { paramEffect } from './defaults.js';
import { parseDoas } from './doas.js';
import { createAccounts, sudoersSources } from './nss.js';
import { parseSudoConf } from './sudoconf.js';
import type { Accounts, Who } from './nss.js';
import { readSudoers } from './sudoers.js';
import type { AliasType, CmndSpec, Command, Member, SudoersEntry } from './sudoers.js';

/** The reads the judgement makes (the seam's, or the system's). */
export interface SudoReads {
  readonly readTextFile: (path: string) => EnforceTextRead;
  readonly listDirectory: (path: string) => EnforceListing;
  readonly lookupUser: (user: string) => EnforceUserRead;
  readonly processUser: () => { readonly name: string; readonly uid: number } | 'unreadable';
}

export interface SudoJudgeInput {
  /** `launcher.wrapper`: the one command a grant to the gate's user may name. Undefined: no command is the launcher. */
  readonly launcher: string | undefined;
  /** The gate's user by name or ID (`mcpack enforce check --gate-user`); undefined: the user running the gate. */
  readonly gateUser?: string;
  /** Read the policy files under this directory (`--policy-root`); `sudoers` includes are re-rooted under it too. */
  readonly policyRoot?: string;
}

export type SudoStatus = 'pass' | 'fail' | 'declared' | 'unreadable';

export interface SudoJudgement {
  readonly status: SudoStatus;
  /** For `fail`, one of draft §1.6's three texts; otherwise a description of the first item of that status, or ''. */
  readonly detail: string;
}

const RANK: Readonly<Record<SudoStatus, number>> = { pass: 0, declared: 1, unreadable: 2, fail: 3 };

/** One judged item: the first of the worst status names the result. */
interface Finding {
  readonly status: Exclude<SudoStatus, 'pass'>;
  readonly detail: string;
}

const show = (path: string): string => escapeForDisplay(path);
const lets = (file: string, line: number): Finding => ({
  status: 'fail',
  detail: `${show(file)}:${line} lets another user run something other than the launcher with no arguments as the gate's user`,
});
const unjudged = (file: string, line: number): Finding => ({ status: 'fail', detail: `${show(file)}:${line} can't be judged` });
const declared = (file: string, line: number): Finding => ({ status: 'declared', detail: `${show(file)}:${line} grants an administrator's right` });
const unreadable = (path: string): Finding => ({ status: 'unreadable', detail: `${show(path)} can't be read` });

/** A list's members after aliases, each with the parity of every `!` above it. */
interface Expanded<T> {
  readonly positive: readonly T[];
  readonly negated: readonly T[];
}

class Unresolved extends Error {}

/** The alias tables, and expansion through them; an undefined alias or a loop can't be judged. */
class Aliases {
  private readonly members = new Map<string, readonly Member[]>();
  private readonly commands = new Map<string, readonly Command[]>();
  /** Entries that redefine an alias: `sudo` refuses the file, so the line can't be judged. */
  readonly redefined = new Set<SudoersEntry>();

  constructor(entries: readonly SudoersEntry[]) {
    for (const entry of entries) {
      if (entry.kind !== 'alias') continue;
      const key = `${entry.type} ${entry.name}`;
      if (this.members.has(key) || this.commands.has(key)) this.redefined.add(entry);
      else if (entry.type === 'Cmnd_Alias') this.commands.set(key, entry.commands);
      else this.members.set(key, entry.members);
    }
  }

  expandMembers(list: readonly Member[], type: Exclude<AliasType, 'Cmnd_Alias'>, negated = false, stack: readonly string[] = []): Expanded<Member> {
    const positive: Member[] = [];
    const negatives: Member[] = [];
    for (const item of list) {
      const parity = item.negated !== negated;
      if (item.kind !== 'alias') {
        (parity ? negatives : positive).push(item);
        continue;
      }
      const key = `${type} ${item.value}`;
      const found = this.members.get(key);
      if (found === undefined || stack.includes(key)) throw new Unresolved();
      const inner = this.expandMembers(found, type, parity, [...stack, key]);
      positive.push(...inner.positive);
      negatives.push(...inner.negated);
    }
    return { positive, negated: negatives };
  }

  expandCommands(list: readonly Command[], negated = false, stack: readonly string[] = []): Expanded<Command> {
    const positive: Command[] = [];
    const negatives: Command[] = [];
    for (const item of list) {
      const parity = item.negated !== negated;
      if (item.kind !== 'alias') {
        (parity ? negatives : positive).push(item);
        continue;
      }
      const key = `Cmnd_Alias ${item.value}`;
      const found = this.commands.get(key);
      if (found === undefined || stack.includes(key)) throw new Unresolved();
      const inner = this.expandCommands(found, parity, [...stack, key]);
      positive.push(...inner.positive);
      negatives.push(...inner.negated);
    }
    return { positive, negated: negatives };
  }
}

/** Who a run-as user list member is. */
function runasUser(accounts: Accounts, item: Member): Who {
  switch (item.kind) {
    case 'all':
      return 'all';
    case 'name':
      return accounts.user(item.value);
    case 'id':
      return accounts.uid(item.value);
    case 'group':
      return accounts.memberOf(item.value);
    case 'gid':
      return accounts.memberOfId(item.value);
    default:
      // A netgroup or a non-Unix group: membership this reader can't see.
      return 'unknown';
  }
}

/** Who a run-as group list member is. */
function runasGroup(accounts: Accounts, item: Member): Who {
  switch (item.kind) {
    case 'all':
      return 'all';
    case 'name':
      return accounts.group(item.value);
    case 'id':
      return accounts.gid(item.value);
    default:
      return 'unknown';
  }
}

type Scope = 'sure' | 'may' | 'no';

/** A `Defaults` entry, its lists expanded, and its parameters' effects. */
interface JudgedDefaults {
  readonly entry: Extract<SudoersEntry, { kind: 'defaults' }>;
  readonly members: Expanded<Member>;
  readonly commands: Expanded<Command>;
  readonly effects: readonly ReturnType<typeof paramEffect>[];
}

/** A grant's context for the `Defaults` that may apply to it. */
interface GrantContext {
  readonly subjects: Expanded<Member>;
}

function plainCommand(command: Command): boolean {
  return (command.kind === 'path' && !/[*?[\]]/.test(command.value)) || command.kind === 'sudoedit' || command.kind === 'list';
}

/**
 * Whether a path may name the launcher though its text isn't `launcher.wrapper` (21A-fix15): it has the launcher's file
 * name. `sudo` matches a path by its file name, then by its directory resolved (`//`, `..`, `/./` and a linked directory
 * all match), then by the file, a digest only narrowing that to a file with given content. Compared ignoring case, so
 * `no` holds on a file system that ignores it too.
 */
function mayNameLauncher(command: Command, launcher: string | undefined): boolean {
  return command.kind === 'path' && launcher !== undefined && posix.basename(command.value).toLowerCase() === posix.basename(launcher).toLowerCase();
}

/**
 * Whether a `Defaults` entry applies to a grant of the launcher to the gate's user: `sure`, `may`, or `no`. A loosening
 * applies unless `no`; `secure_path` counts only when `sure`. Hosts aren't modelled: only `ALL` surely matches. `sudo`
 * compares names case-sensitively by default, so `sure` needs the exact name, and `no` names that differ even ignoring
 * case (`case_insensitive_user` may be set). A command list surely applies with `ALL` or the launcher's exact path, no
 * digest on either; a path with the launcher's file name may (another spelling of it, or a digest).
 */
function scope(defaults: JudgedDefaults, grant: GrantContext, accounts: Accounts, launcher: string | undefined): Scope {
  const { entry, members, commands } = defaults;
  switch (entry.scope) {
    case 'global':
      return 'sure';
    case 'host':
      return members.negated.length === 0 && members.positive.some((item) => item.kind === 'all') ? 'sure' : 'may';
    case 'user': {
      if (members.negated.length > 0) return 'may';
      if (members.positive.some((item) => item.kind === 'all')) return 'sure';
      const subjects = grant.subjects.positive;
      if (!members.positive.every((item) => item.kind === 'name') || !subjects.every((item) => item.kind === 'name')) return 'may';
      const names = members.positive.map((item) => item.value);
      if (subjects.every((item) => names.includes(item.value))) return 'sure';
      const folded = new Set(names.map((name) => name.toLowerCase()));
      return subjects.some((item) => folded.has(item.value.toLowerCase())) ? 'may' : 'no';
    }
    case 'runas': {
      if (members.negated.length > 0) return 'may';
      const surely = members.positive.some(
        (item) => item.kind === 'all' || (item.kind === 'name' && accounts.isGateName(item.value)) || (item.kind === 'id' && accounts.uid(item.value) === 'gate'),
      );
      if (surely) return 'sure';
      return members.positive.every((item) => {
        const who = runasUser(accounts, item);
        return who === 'other' || who === 'root';
      })
        ? 'no'
        : 'may';
    }
    case 'command': {
      if (commands.negated.length > 0) return 'may';
      // A digest makes it apply only to a file with that content: never sure.
      if (commands.positive.some((item) => !item.digest && (item.kind === 'all' || (item.kind === 'path' && item.value === launcher)))) return 'sure';
      return commands.positive.every((item) => plainCommand(item) && !mayNameLauncher(item, launcher)) ? 'no' : 'may';
    }
  }
}

/** Whether a launcher grant to the gate's user lets the caller's environment, or a chosen root, reach the launcher. */
function environmentLoose(defaults: readonly JudgedDefaults[], grant: GrantContext, accounts: Accounts, launcher: string | undefined): boolean {
  let securePath = false;
  for (const judged of defaults) {
    const applies = scope(judged, grant, accounts, launcher);
    if (applies === 'no') continue;
    for (const effect of judged.effects) {
      if (effect.kind === 'loosens' || effect.kind === 'undoesSecurePath') return true;
      if (effect.kind === 'securePath' && applies === 'sure') securePath = true;
    }
  }
  return !securePath;
}

/** Whether a `runas_default` other than root may apply to a grant with an omitted run-as list. */
function defaultNotRoot(defaults: readonly JudgedDefaults[], grant: GrantContext, accounts: Accounts, launcher: string | undefined): boolean {
  return defaults.some(
    (judged) =>
      judged.effects.some((effect) => effect.kind === 'runasDefault' && !effect.root) &&
      // A command-scoped one is judged against any command, so it may apply.
      (judged.entry.scope === 'command' || scope(judged, grant, accounts, launcher) !== 'no'),
  );
}

function judgeSudoers(entries: readonly SudoersEntry[], accounts: Accounts, launcher: string | undefined): Finding[] {
  const findings: Finding[] = [];
  const aliases = new Aliases(entries);
  const defaults: JudgedDefaults[] = [];
  const grants: { entry: Extract<SudoersEntry, { kind: 'grant' }>; context: GrantContext; specs: { spec: CmndSpec; commands: Expanded<Command> }[][] }[] = [];
  // Every list of every entry is expanded first: an alias defined nowhere, a loop or a redefinition can't be judged,
  // wherever it is (vector 10).
  for (const entry of entries) {
    try {
      if (aliases.redefined.has(entry)) throw new Unresolved();
      if (entry.kind === 'alias') {
        if (entry.type === 'Cmnd_Alias') aliases.expandCommands(entry.commands);
        else aliases.expandMembers(entry.members, entry.type);
      } else if (entry.kind === 'defaults') {
        const type = ({ host: 'Host_Alias', user: 'User_Alias', runas: 'Runas_Alias', global: 'User_Alias', command: 'User_Alias' } as const)[entry.scope];
        const effects = entry.params.map(paramEffect);
        if (effects.some((effect) => effect.kind === 'unjudged')) throw new Unresolved();
        defaults.push({ entry, members: aliases.expandMembers(entry.members, type), commands: aliases.expandCommands(entry.commands), effects });
      } else {
        const subjects = aliases.expandMembers(entry.users, 'User_Alias');
        const specs = entry.privileges.map((privilege) => {
          aliases.expandMembers(privilege.hosts, 'Host_Alias');
          return privilege.specs.map((spec) => {
            if (spec.runas !== undefined) {
              aliases.expandMembers(spec.runas.users, 'Runas_Alias');
              aliases.expandMembers(spec.runas.groups ?? [], 'Runas_Alias');
            }
            return { spec, commands: aliases.expandCommands([spec.command]) };
          });
        });
        grants.push({ entry, context: { subjects }, specs });
      }
    } catch (error) {
      /* v8 ignore next -- expansion throws only Unresolved; anything else is a bug, which must not read as a verdict */
      if (!(error instanceof Unresolved)) throw error;
      findings.push(unjudged(entry.file, entry.line));
    }
  }
  for (const { entry, context, specs: privileges } of grants) {
    for (const specs of privileges) {
      // A Runas_Spec, a tag and an option carry to the commands after them in one Cmnd_Spec_List (sudoers(5)).
      let runas: CmndSpec['runas'];
      let setenv = false;
      let chroot = false;
      for (const { spec, commands } of specs) {
        runas = spec.runas ?? runas;
        setenv = spec.setenv ?? setenv;
        chroot ||= spec.chroot;
        if (commands.positive.length === 0) continue;
        const targets = new Set<Who | 'default'>();
        if (runas === undefined) {
          targets.add(defaultNotRoot(defaults, context, accounts, launcher) ? 'default' : 'root');
        } else {
          for (const item of aliases.expandMembers(runas.users, 'Runas_Alias').positive) targets.add(runasUser(accounts, item));
          for (const item of aliases.expandMembers(runas.groups ?? [], 'Runas_Alias').positive) targets.add(runasGroup(accounts, item));
        }
        if (targets.has('unknown')) findings.push(unjudged(entry.file, entry.line));
        // An omitted run-as list whose runas_default isn't root (vector 22).
        if (targets.has('default')) findings.push(lets(entry.file, entry.line));
        if (targets.has('gate')) {
          const launcherOnly = commands.positive.every((item) => item.kind === 'path' && item.value === launcher && item.args === 'none');
          if (!launcherOnly || setenv || chroot || environmentLoose(defaults, context, accounts, launcher)) findings.push(lets(entry.file, entry.line));
        }
        if (targets.has('all') || targets.has('root')) findings.push(declared(entry.file, entry.line));
      }
    }
  }
  return findings;
}

function judgeDoas(text: string, accounts: Accounts, launcher: string | undefined): Finding[] {
  const file = '/etc/doas.conf';
  const { rules, unjudged: lines } = parseDoas(text);
  const findings: Finding[] = lines.map((line) => unjudged(file, line));
  for (const rule of rules) {
    // A deny never grants, and doesn't rescue an earlier permit (vector 24).
    if (rule.action === 'deny') continue;
    // No target: every user, the gate's included (vector 18).
    if (rule.target === undefined) {
      findings.push(lets(file, rule.line));
      continue;
    }
    const who = accounts.user(rule.target);
    if (who === 'unknown') findings.push(unjudged(file, rule.line));
    else if (who === 'root') findings.push(declared(file, rule.line));
    else if (who === 'gate') {
      const launcherOnly = rule.command === launcher && rule.args !== undefined && rule.args.length === 0;
      if (!launcherOnly || rule.keepenv || rule.setenv !== undefined) findings.push(lets(file, rule.line));
    }
  }
  return findings;
}

/**
 * Judge the `sudo` and `doas` policies for the gate's user.
 *
 * @since v2.0 (Phase 21)
 */
export function judgeSudo(reads: SudoReads, input: SudoJudgeInput): SudoJudgement {
  const root = input.policyRoot ?? '';
  const at = (path: string): string => (root === '' ? path : posix.join(root, path));
  const accounts = createAccounts(reads, input.gateUser);
  const findings: Finding[] = [];
  const sudoers = readSudoers(reads, root);
  // Findings in reading order: the files' own (an unreadable file, a missing include, a line it couldn't parse) where
  // they were met, then the grants' judgement.
  for (const finding of sudoers.findings) {
    if (finding.kind === 'unreadable') findings.push(unreadable(finding.file));
    else if (finding.kind === 'unjudged') findings.push(unjudged(finding.file, finding.line));
    else findings.push({ status: 'fail', detail: `${show(finding.file)}:${finding.line} includes ${show(finding.path)}, which doesn't exist` });
  }
  findings.push(...judgeSudoers(sudoers.entries, accounts, input.launcher));
  const doas = reads.readTextFile(at('/etc/doas.conf'));
  if (doas === 'unreadable') findings.push(unreadable('/etc/doas.conf'));
  else if (doas === 'failed') findings.push(unjudged('/etc/doas.conf', 0));
  else if (doas !== 'missing') findings.push(...judgeDoas(doas.text, accounts, input.launcher));
  const nss = reads.readTextFile(at('/etc/nsswitch.conf'));
  if (nss === 'unreadable') findings.push(unreadable('/etc/nsswitch.conf'));
  else if (nss === 'failed') findings.push(unjudged('/etc/nsswitch.conf', 0));
  else if (nss !== 'missing') {
    const sources = sudoersSources(nss.text);
    if (sources.kind === 'other') findings.push({ status: 'unreadable', detail: `/etc/nsswitch.conf:${sources.line} names a sudoers source other than files` });
    else if (sources.kind === 'unjudged') findings.push(unjudged('/etc/nsswitch.conf', sources.line));
  }
  const conf = reads.readTextFile(at('/etc/sudo.conf'));
  if (conf === 'unreadable') findings.push(unreadable('/etc/sudo.conf'));
  else if (conf === 'failed') findings.push(unjudged('/etc/sudo.conf', 0));
  else if (conf !== 'missing') {
    for (const item of parseSudoConf(conf.text)) {
      if (item.kind === 'unjudged') findings.push(unjudged('/etc/sudo.conf', item.line));
      else if (item.kind === 'developer-mode') findings.push({ status: 'fail', detail: `/etc/sudo.conf:${item.line} developer_mode lets sudo load plugins root doesn't own` });
      else findings.push({ status: 'unreadable', detail: `/etc/sudo.conf:${item.line} names a sudo policy other than /etc/sudoers` });
    }
  }
  let worst: Finding | undefined;
  for (const finding of findings) if (worst === undefined || RANK[finding.status] > RANK[worst.status]) worst = finding;
  return worst === undefined ? { status: 'pass', detail: '' } : { status: worst.status, detail: worst.detail };
}
