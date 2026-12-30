/**
 * The `launcher` check (21A-13a; contracts draft §1.2 `command` and `env`, §1.3 "The reference launcher", §1.4 row
 * `launcher`, §1.6). The gate was started exactly as `config.enforce.launcher` declares, by a root-controlled chain that
 * fixed the working directory, the environment and the command line before Node ran, so nothing the agent could set
 * reached it:
 * - `launcher.env` names no launch-sensitive variable but `PATH` and `HOME`, and sets both (§1.2);
 * - `process.cwd()` is `launcher.cwd`;
 * - the command line, `[execPath, ...execArgv, ...argv.slice(1)]` of Node's `process`, equals `launcher.command`
 *   element by element;
 * - every Node option in it is on the allow-list (`src/enforce/node-options.ts`);
 * - the environment is `launcher.env` exactly: no name more or fewer, no value different;
 * - the script, `argv[1]`, is where the allow-list says it is, an absolute path, and a regular file (`-e`, `-p`
 *   and the REPL have none; a link isn't one).
 * `config.enforce` not given fails (watch mode's report says so). The check is about the gate's own process and takes
 * no subject (plan check m2); `mcpack enforce check` can't run it (§1.8).
 *
 * Each `PATH` entry of `launcher.env` is judged by `owner` and `mode`, which put every one in the trusted set (21A-12a):
 * a relative or empty entry fails there. No detail repeats an environment value (§1.6): names and counts only.
 *
 * This is the one module under `src/enforce/` that reads the process's environment and arguments, as whole values to
 * compare (EN-9f): no variable changes what MCPack does except by failing this check.
 *
 * @since v2.0 (Phase 21)
 */
import { lstatSync } from 'node:fs';
import { escapeForDisplay } from '../../display.js';
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import { launchSensitive } from '../names.js';
import { scanNodeOptions } from '../node-options.js';

/**
 * The gate's process as Node started it, copied when the check runs.
 *
 * @since v2.0 (Phase 21)
 */
export interface LaunchFacts {
  /** `process.cwd()`; undefined when it can't be read (the directory was removed). */
  readonly cwd: string | undefined;
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly argv: readonly string[];
  /** The process's environment, every name that has a value. */
  readonly env: Readonly<Record<string, string>>;
}

/** The seam members this check reads (`src/enforce/io.ts` declares them for the gate). */
export interface LauncherIo {
  readonly launch?: () => LaunchFacts;
  readonly scriptIsFile?: (path: string) => boolean;
}

/**
 * §1.6's `<detail>` texts for `launcher` (its `…` written out as the first text's words; a count of 1 singular, as
 * `owner pass (1 path)`), and the two this plan adds for `launcher.env`'s names (§1.2).
 */
export const LAUNCHER_DETAIL = Object.freeze({
  notGiven: "config.enforce isn't given",
  sensitive: (name: string) =>
    `config.enforce.launcher.env names ${escapeForDisplay(name)}, a launch-sensitive variable; only PATH and HOME may be set there`,
  required: (name: 'PATH' | 'HOME') => `config.enforce.launcher.env doesn't set ${name}`,
  cwd: "the working directory isn't config.enforce.launcher.cwd",
  command: (element: number) => `the command line differs from config.enforce.launcher.command at element ${element}`,
  option: (option: string, why?: string) => `Node option ${escapeForDisplay(option)} isn't on the allow-list${why === undefined ? '' : `: ${why}`}`,
  extra: (count: number) => `the environment has ${count} ${count === 1 ? 'name' : 'names'} config.enforce.launcher.env doesn't list`,
  lacks: (count: number) => `the environment lacks ${count} ${count === 1 ? 'name' : 'names'} config.enforce.launcher.env lists`,
  differ: (count: number) => `the environment has ${count} ${count === 1 ? 'value that differs' : 'values that differ'}`,
  script: "the script isn't an absolute path of a regular file",
});

/** The process's own facts (EN-9f: this module only). @internal */
export function systemLaunch(): LaunchFacts {
  let cwd: string | undefined;
  try {
    cwd = process.cwd();
  } catch {
    cwd = undefined;
  }
  // No prototype: a variable named `__proto__` is a name like any other, never dropped. Node's environment holds strings.
  const env = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(process.env)) env[name] = value as string;
  return { cwd, execPath: process.execPath, execArgv: [...process.execArgv], argv: [...process.argv], env };
}

/** Whether `path` is a regular file itself: `lstat`, so a link, a directory or a missing path isn't. @internal */
export function systemScriptIsFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function fail(detail: string): EnforceCheckResult {
  return Object.freeze({ id: 'launcher', status: 'fail', detail });
}

/**
 * The `launcher` check: `pass`, or `fail` with the first finding in the order of §1.6's details.
 *
 * @since v2.0 (Phase 21)
 */
export function launcherCheck(input: EnforceCheckInput, io: LauncherIo): EnforceCheckResult {
  const launcher = input.enforce?.launcher;
  if (launcher === undefined) return fail(LAUNCHER_DETAIL.notGiven);
  // §1.2: in launcher.env only PATH and HOME of the launch-sensitive names, and both required.
  const names = Object.keys(launcher.env);
  const sensitive = names.find((name) => launchSensitive(name, 'launcherEnv'));
  if (sensitive !== undefined) return fail(LAUNCHER_DETAIL.sensitive(sensitive));
  for (const name of ['PATH', 'HOME'] as const) if (!Object.hasOwn(launcher.env, name)) return fail(LAUNCHER_DETAIL.required(name));

  const facts = (io.launch ?? systemLaunch)();
  if (facts.cwd !== launcher.cwd) return fail(LAUNCHER_DETAIL.cwd);
  const line = [facts.execPath, ...facts.execArgv, ...facts.argv.slice(1)];
  const command = launcher.command;
  for (let element = 0; element < Math.max(line.length, command.length); element++) {
    if (line[element] !== command[element]) return fail(LAUNCHER_DETAIL.command(element));
  }
  const scan = scanNodeOptions(command, 1);
  if (scan.kind === 'refused') return fail(LAUNCHER_DETAIL.option(scan.option, scan.why));

  const extra = Object.keys(facts.env).filter((name) => !Object.hasOwn(launcher.env, name)).length;
  if (extra > 0) return fail(LAUNCHER_DETAIL.extra(extra));
  const lacks = names.filter((name) => !Object.hasOwn(facts.env, name)).length;
  if (lacks > 0) return fail(LAUNCHER_DETAIL.lacks(lacks));
  const differ = names.filter((name) => facts.env[name] !== launcher.env[name]).length;
  if (differ > 0) return fail(LAUNCHER_DETAIL.differ(differ));

  // The script: where the allow-list puts it is where Node put `argv[1]` (the line equals the command, so that element
  // exists), absolute, and a regular file.
  if (scan.kind === 'none' || scan.index !== 1 + facts.execArgv.length) return fail(LAUNCHER_DETAIL.script);
  const script = command[scan.index] as string;
  if (!script.startsWith('/') || !(io.scriptIsFile ?? systemScriptIsFile)(script)) return fail(LAUNCHER_DETAIL.script);
  return Object.freeze({ id: 'launcher', status: 'pass', detail: '' });
}
