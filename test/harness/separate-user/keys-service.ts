/**
 * The service that opens the encrypted key and credential files into the gate's memory directory, as
 * `docs/enforce-mode.md` ("A server with a security chip") documents it. The commands and the unit are the page's own,
 * read from it and run, so the page and the job can't part. One change, for the runner: it has no security chip, so
 * `--with-key=host` stands for `--with-key=tpm2 --tpm2-pcrs=`. A real chip hasn't been tried.
 *
 * - `install`: run by install-fixture.sh, as root, after the files are staged. Takes the values staged in
 *   `/run/mcpack-keys`, removes that directory, encrypts them and new deployment keys with the page's commands, and
 *   starts the page's service. From then on the files reach `/run/mcpack-keys` through the service alone.
 * - `run`: the leg. The service stopped and started, a gate that needs it, an enforce start after it, and a search of
 *   every mounted disk file system (every file changed since before they were made) for the keys and credentials
 *   the gate reads.
 * - `run --fault key-on-disk`: the search only, after one key is planted on the disk. It must fail.
 *
 * Only on a CI runner as root (CI=true, user 0): it starts and stops services and reads the whole disk.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOOKUP_TOOL,
  WAIT_MS,
  check,
  contextOf,
  gateStarted,
  layoutOf,
  note,
  optionOf,
  out,
  resultOf,
  runBody,
  setProfile,
  startAgentThroughGrant,
  textOf,
  until,
} from './enforce-example.js';
import type { Ctx } from './enforce-example.js';
import { LOOKUP } from '../../../examples/e2e/requests.js';
import { KEYS_DIR, PAGE, pageBlock, replaceOnce, toolLayoutOf } from './tool-layout.js';

const THIS_FILE = fileURLToPath(import.meta.url);
export const KEYS_SERVICE = 'mcpack-keys.service';
const UNIT_FILE = `/etc/systemd/system/${KEYS_SERVICE}`;
const CREDSTORE = '/etc/credstore.encrypted';
/** Made by install-fixture.sh before any key or credential exists. */
const MARK = '/run/mcpack-before-secrets';
const NEEDS_UNIT = 'mcpack-needs-keys.service';
const NEEDS_FILE = `/etc/systemd/system/${NEEDS_UNIT}`;
/** The credentials the gate reads here besides `keys.json`. The page names `tool-token`; the flow's gate adds one. */
export const CREDENTIALS = ['upstream-token', 'tool-token'] as const;

// ─── The page's text, with the runner's one change ──────────────────────────────

/** The one change: the runner has no chip. */
const withHostKey = (block: string): string => replaceOnce(block, '--with-key=tpm2 --tpm2-pcrs=', '--with-key=host');

/** Every `sh` block after `heading` and before the next bold paragraph or list item, the list's indent removed. */
export function pageBlocks(heading: string): readonly string[] {
  const after = readFileSync(PAGE, 'utf8').split(heading)[1] ?? '';
  const part = after.split(/^(?:- )?\*\*/m)[0]!;
  return [...part.matchAll(/^( *)```sh\n([\s\S]*?)^ *```$/gm)].map(([, indent, block]) => block!.replace(new RegExp(`^${indent!}`, 'gm'), ''));
}

/** The first making of the keys: both blocks, one after the other. The off-machine copy between them is a person's. */
export const keyCommands = (): string => withHostKey(pageBlocks('**The keys file.**').join(''));
export const credentialCommands = (name: string): string => withHostKey(pageBlock('**Each credential.**')).replaceAll('tool-token', name);

/** The page's commands for another chip: each file in memory read as its owner and encrypted again. */
export function encryptAgainCommands(): string {
  const block = pageBlocks('**What unlocks them**').join('').replaceAll('--with-key=tpm2 --tpm2-pcrs=', '--with-key=host');
  const credential = block.split('\n').filter((line) => line.includes('tool-token'));
  if (credential.length !== 3 || /tpm2|keys init/.test(block)) throw new Error("keys-service: the page's commands to encrypt again aren't as expected");
  const others = CREDENTIALS.filter((name) => name !== 'tool-token').flatMap((name) => credential.map((line) => `${line.replaceAll('tool-token', name)}\n`));
  return replaceOnce(block, 'rm -r "$d"\n', `${others.join('')}rm -r "$d"\n`);
}

/** The page's commands to change MCPack's own keys, both blocks, with `edit` standing for the person at the editor. */
export function ownKeysCommands(edit: string): string {
  return withHostKey(replaceOnce(pageBlocks("**MCPack's own keys:**").join(''), 'vim -n -i NONE "$d/keys.json"', edit));
}

/** The page's unit, with its own rule for another file: one `LoadCredentialEncrypted=` line and one name in `ExecStart=`. */
export function keysUnit(): string {
  let unit = pageBlock('**The service.**', 'ini');
  for (const name of CREDENTIALS.filter((name) => !unit.includes(`%d/${name}`))) {
    const last = 'LoadCredentialEncrypted=tool-token:/etc/credstore.encrypted/mcpack.tool-token\n';
    unit = replaceOnce(unit, last, `${last}LoadCredentialEncrypted=${name}:${CREDSTORE}/mcpack.${name}\n`);
    unit = replaceOnce(unit, ' %t/mcpack-keys/', ` %d/${name} %t/mcpack-keys/`);
  }
  return unit;
}

// ─── Running things ────────────────────────────────────────────────────────────

/** Runs commands that must fail, as a pasted block in a root shell does. */
function fails(commands: string): boolean {
  const run = spawnSync('/bin/bash', ['-c', commands], { encoding: 'utf8', timeout: WAIT_MS, cwd: '/', env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } });
  return run.status !== null && run.status !== 0;
}

/** A root shell as the page has one; it must succeed. Gives its output. Values go in on stdin, never in an argument. */
function shell(commands: string, input = ''): string {
  const run = spawnSync('/bin/bash', ['-euc', commands], { encoding: 'utf8', timeout: WAIT_MS, cwd: '/', env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, input });
  if (run.status !== 0) throw new Error(`keys-service: a command failed (exit ${String(run.status)}): ${run.stderr}`);
  return run.stdout;
}
const systemctl = (...args: readonly string[]): string => shell(`/usr/bin/systemctl ${args.join(' ')}`).trim();

/** The key IDs `keys init` printed, as the auditor reads them (`{ keyIds }`). */
export function keyIdsOf(printed: string): Record<string, string> {
  const listed = /\(mode 600\): (.+)$/m.exec(printed)?.[1];
  if (listed === undefined) throw new Error('keys-service: `keys init` printed no key IDs');
  return Object.fromEntries(listed.split(', ').map((pair) => pair.split(' ') as [string, string]));
}

function install(): void {
  const keys = `${KEYS_DIR}/keys.json`;
  const values = CREDENTIALS.map((name) => [name, readFileSync(join(KEYS_DIR, name), 'utf8')] as const);
  rmSync(KEYS_DIR, { recursive: true, force: true });
  shell(pageBlock('**Make each file once, in a root shell**'));
  const printed = shell(keyCommands());
  const secrets = layoutOf('').secretsDir;
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  writeFileSync(join(secrets, 'key-ids.json'), `${JSON.stringify({ keyIds: keyIdsOf(printed) })}\n`, { mode: 0o600 });
  for (const [name, value] of values) shell(credentialCommands(name), value);
  writeFileSync(UNIT_FILE, keysUnit(), { mode: 0o644 });
  chmodSync(UNIT_FILE, 0o644);
  shell(pageBlock('**The service.**'));
  for (const path of [keys, ...CREDENTIALS.map((name) => join(KEYS_DIR, name))]) {
    process.stdout.write(`install: ${shell(`stat -c '%A %U:%G' ${path}`).trim()} ${path} (from ${KEYS_SERVICE}, key from the host, not a chip)\n`);
  }
}

// ─── The disk search ───────────────────────────────────────────────────────────

/** File systems that aren't a disk: memory, or made by the kernel. squashfs is read only, and was made before the keys. */
const NOT_A_DISK = new Set(
  'tmpfs ramfs devtmpfs proc sysfs cgroup cgroup2 devpts securityfs debugfs tracefs pstore bpf configfs fusectl hugetlbfs mqueue autofs binfmt_misc rpc_pipefs nsfs efivarfs selinuxfs squashfs'.split(' '),
);

/** The mount points of disk file systems, `/proc/self/mounts`'s own escapes undone. */
export function diskMounts(mounts: string): readonly string[] {
  return mounts
    .split('\n')
    .map((line) => line.split(' '))
    .filter((fields) => fields.length > 2 && !NOT_A_DISK.has(fields[2]!))
    .map((fields) => fields[1]!.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8))));
}

/** The text of each key and credential the gate reads. */
function gateSecrets(): readonly (readonly [string, string])[] {
  const rings = JSON.parse(readFileSync(join(KEYS_DIR, 'keys.json'), 'utf8')) as Record<string, { active: { key: string } }>;
  return [
    ...Object.entries(rings).map(([purpose, ring]) => [`${purpose} key`, ring.active.key] as const),
    ...CREDENTIALS.map((name) => [name, readFileSync(join(KEYS_DIR, name), 'utf8').trim()] as const),
  ];
}

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Every mounted disk file system, for the text of each key and credential: each file changed since before the first of
 * them was made (ctime, which a copy can't set back). An older file can't hold what didn't exist yet, and reading the
 * runner's whole disk takes over ten minutes. Nothing found, or a FAIL.
 */
function searchDisks(): void {
  const secrets = gateSecrets();
  check(secrets.length === 7 && secrets.every(([, value]) => value.length >= 32), 'disk', `there are ${secrets.length} texts to look for: five keys and two credentials`);
  const swaps = readFileSync('/proc/swaps', 'utf8')
    .split('\n')
    .slice(1)
    .map((line) => line.split(/\s+/)[0]!)
    .filter((path) => path.startsWith('/'));
  // The tool server's own copy of its credential is its user's, on the disk by the page's layout. Swap files hold
  // whatever memory was swapped out, which the page says.
  const left = [toolLayoutOf('').token, ...swaps];
  const mounts = diskMounts(readFileSync('/proc/self/mounts', 'utf8'));
  check(existsSync(MARK), 'disk', `${MARK}, made before any key or credential, is there`);
  note('disk', `searching, under ${mounts.join(' ')}, every file changed since before the keys and credentials were made; left out: ${left.join(', ')} (the tool server's own copy; active swap), file systems in memory or made by the kernel, read-only squashfs images; deleted files aren't searched`);
  // In memory, so that the search doesn't find its own list of what to look for.
  const scratch = mkdtempSync('/dev/shm/mcpack-search-');
  try {
    const patterns = join(scratch, 'patterns');
    const list = join(scratch, 'list');
    writeFileSync(patterns, `${secrets.map(([, value]) => value).join('\n')}\n`, { mode: 0o600 });
    const start = performance.now();
    const skip = left.map((path) => `! -path ${quote(path)}`).join(' ');
    // find's status is ignored (files come and go); xargs gives 123 when a grep found nothing.
    const run = spawnSync(
      '/bin/bash',
      [
        '-c',
        `find ${mounts.map(quote).join(' ')} -xdev -type f -cnewer ${MARK} ${skip} -print0 > ${list} 2>/dev/null; xargs -0 -r -P 4 -a ${list} grep -lsaF -f ${patterns} --; status=$?; [ "$status" -eq 0 ] || [ "$status" -eq 123 ]`,
      ],
      { encoding: 'utf8', maxBuffer: 1 << 24, env: { PATH: '/usr/bin:/bin' } },
    );
    const files = readFileSync(list).reduce((count, byte) => count + (byte === 0 ? 1 : 0), 0);
    // So that "nothing found" can't come from a search of nothing.
    const listed = (path: string): boolean => spawnSync('/usr/bin/grep', ['-zqxF', path, list]).status === 0;
    const missing = [join(CREDSTORE, 'mcpack.keys.json'), join(layoutOf('').priv, 'tokens.json')].filter((path) => !listed(path));
    check(run.status === 0 && missing.length === 0, 'disk', `the search read ${files} files in ${((performance.now() - start) / 1000).toFixed(0)} s, the gate's private directory and the encrypted files among them`, `exit ${String(run.status)} ${run.stderr} not listed: ${missing.join(' ')}`);
    const found = run.stdout.split('\n').filter((line) => line !== '');
    check(found.length === 0, 'disk', 'no file on any mounted disk file system holds the text of a key or credential the gate reads', `found in:\n${found.join('\n')}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ─── The leg ───────────────────────────────────────────────────────────────────

const active = (unit: string): boolean => spawnSync('/usr/bin/systemctl', ['is-active', '--quiet', unit]).status === 0;
const mainPid = (unit: string): string => systemctl('show', '-P', 'MainPID', unit);
const FILES = ['keys.json', ...CREDENTIALS];

async function legKeys(ctx: Ctx): Promise<void> {
  setProfile(ctx, 'flow');

  // Stopped, the directory is gone and the gate doesn't start.
  systemctl('stop', KEYS_SERVICE);
  check(!existsSync(KEYS_DIR), 'service', `stopped, ${KEYS_SERVICE} leaves no ${KEYS_DIR}`);
  const refused = startAgentThroughGrant(ctx, 'agent without keys');
  const failed = await refused.event('*');
  await refused.stop();
  check(
    failed?.event === 'connect-failed' && refused.err.some((line) => line.includes("isn't there: a file in memory is gone after a restart")),
    'gate',
    'a client starts the gate before the keys are there: the start is refused, saying a file in memory is gone after a restart',
    refused.err.join('\n'),
  );

  // A unit with the page's two lines: starting it starts the keys, and restarting the keys restarts it.
  const wait = pageBlock("**The gate doesn't wait for the service by itself.**", 'ini');
  writeFileSync(NEEDS_FILE, `${wait}\n[Service]\nExecStart=/usr/bin/sleep 600\n`, { mode: 0o644 });
  try {
    systemctl('daemon-reload');
    systemctl('start', NEEDS_UNIT);
    const stats = FILES.map((name) => statSync(join(KEYS_DIR, name)));
    const gateUid = Number(shell('/usr/bin/id -u mcpack-gate').trim());
    check(
      active(KEYS_SERVICE) && stats.every((stat) => stat.uid === gateUid && (stat.mode & 0o777) === 0o600) && (statSync(KEYS_DIR).mode & 0o777) === 0o700,
      'service',
      `starting a unit with the page's Requires= and After= starts ${KEYS_SERVICE}: ${FILES.join(', ')} are back, mcpack-gate's, mode 600, the directory 700`,
      JSON.stringify(stats.map((stat) => ({ uid: stat.uid, mode: (stat.mode & 0o777).toString(8) }))),
    );
    const before = mainPid(NEEDS_UNIT);
    systemctl('restart', KEYS_SERVICE);
    // The restart of the unit that needs the keys is queued behind theirs.
    check(await until(() => active(NEEDS_UNIT) && mainPid(NEEDS_UNIT) !== before && mainPid(NEEDS_UNIT) !== '0'), 'service', 'restarting the keys restarts that unit');
  } finally {
    spawnSync('/usr/bin/systemctl', ['stop', NEEDS_UNIT]);
    rmSync(NEEDS_FILE, { force: true });
    systemctl('daemon-reload');
  }

  /** Restarts in a row would reach systemd's start limit. */
  const resetLimit = (): void => void systemctl('reset-failed', KEYS_SERVICE);
  const restartKeys = (): void => {
    resetLimit();
    systemctl('restart', KEYS_SERVICE);
  };

  // Encrypted again from the files in memory (the page's commands for another chip): the service gives the same bytes.
  const read = (): readonly Buffer[] => FILES.map((name) => readFileSync(join(KEYS_DIR, name)));
  const held = read();
  shell(encryptAgainCommands());
  restartKeys();
  check(
    read().every((bytes, i) => bytes.equals(held[i]!)),
    'service',
    `the page's commands encrypt the files in memory again, over the old ones; after a restart ${FILES.join(', ')} hold the same bytes`,
  );

  // The page's commands for MCPack's own keys, with no change made in the editor.
  resetLimit();
  shell(ownKeysCommands(':'));
  check(read().every((bytes, i) => bytes.equals(held[i]!)), 'service', "the page's commands for MCPack's own keys, unedited, leave the same bytes after the restart");

  // A link the gate's user puts where a credential was, to a file only root reads, and then an empty file: the page's
  // commands fail, and no encrypted file changes. The service's restart puts the real files back.
  const stored = (): readonly Buffer[] => FILES.map((name) => readFileSync(join(CREDSTORE, `mcpack.${name}`)));
  for (const [what, plant] of [
    ['a link to /etc/shadow', 'ln -sf /etc/shadow /run/mcpack-keys/tool-token'],
    ['an empty file', "sh -c ': > /run/mcpack-keys/tool-token'"],
  ] as const) {
    const before = stored();
    shell(`sudo -u mcpack-gate ${plant}`);
    const failed = fails(encryptAgainCommands());
    check(
      failed && stored().every((bytes, i) => bytes.equals(before[i]!)),
      'service',
      `${what} in place of a credential, put there as mcpack-gate: the page's commands to encrypt again fail, and every encrypted file is as it was`,
    );
    restartKeys();
  }

  // The gate, after the service was stopped and started again.
  const a = startAgentThroughGrant(ctx, 'agent after the restart');
  check((await a.event('*'))?.event === 'connected', 'agent', 'a client starts the gate again, the keys back: it connects', a.err.join('\n'));
  const started = await gateStarted(a, 'the gate on the service');
  check(
    /^MCPack: enforce mode: the separate-OS-user check passed: /.test(started.startupLine) && /secrets declared/.test(started.startupLine) && started.copy.mode === 'enforce',
    'gate',
    `an enforce start on the files the service made: ${started.startupLine}`,
    a.err.join('\n'),
  );
  const lookup = resultOf(await a.request({ op: 'call', name: LOOKUP_TOOL, arguments: LOOKUP }));
  check(lookup.isError !== true, 'agent', `${LOOKUP_TOOL}: ran, ${textOf(lookup)}`, textOf(lookup));
  await a.request({ op: 'close' });
  await a.stop();

  searchDisks();
}

/** One key planted on the disk, then the search: it must fail, naming the file. */
async function legPlanted(): Promise<void> {
  const planted = join(layoutOf('').priv, 'planted-key');
  writeFileSync(planted, gateSecrets()[2]![1], { mode: 0o600 });
  try {
    note('disk', `one key written to ${planted}, on the disk`);
    searchDisks();
  } finally {
    rmSync(planted, { force: true });
  }
}

async function main(args: readonly string[]): Promise<number> {
  const fault = optionOf(args, '--fault');
  const usage = 'usage: keys-service.ts install | run [--fault key-on-disk]';
  if (!['install', 'run'].includes(args[0] ?? '') || (fault !== undefined && fault !== 'key-on-disk') || args.length !== (fault === undefined ? 1 : 3)) {
    out(usage);
    return 2;
  }
  if (process.env.CI !== 'true' || process.getuid?.() !== 0) {
    out('keys-service: it starts services and reads the whole disk; it runs only on a CI runner as root (CI=true, user 0).');
    return 2;
  }
  if (args[0] === 'install') {
    install();
    return 0;
  }
  const ctx = contextOf('', false);
  return runBody('keys', ctx, () => (fault === undefined ? legKeys(ctx) : legPlanted()), fault === undefined ? undefined : { name: fault, what: 'one key is written to a file on the disk' });
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === THIS_FILE;
if (isMain) process.exit(await main(process.argv.slice(2)));
