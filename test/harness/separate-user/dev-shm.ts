/**
 * Credential files below `/dev/shm` (docs/enforce-mode.md, "Keys at rest"), with real accounts on real file systems. Part
 * of the `installed` leg. The gate's directory is made with the page's own command, and then:
 *
 * - `mcpack enforce check --secret` accepts the file, and refuses the same file as `--path`;
 * - the agent's account can't rename, replace, remove, open or change the directory or the file in it;
 * - in a directory that isn't sticky the agent moves the gate's directory away, and the check refuses it;
 * - a name the agent took first makes the page's command and the check fail, and nothing more.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, rmSync, statfsSync } from 'node:fs';
import type { Account, Ctx, asAccount as AsAccount } from './enforce-example.js';

/** What the orchestrator lends: its module runs this one, so nothing of it is imported but types. */
export interface Orchestrator {
  readonly asAccount: typeof AsAccount;
  readonly check: (ok: boolean, role: string, what: string, detail?: string) => void;
}
const WAIT_MS = 60_000;

/** The page's command. A test holds the page to it. */
export const PAGE_MKDIR = 'sudo -u mcpack-gate mkdir -m 0700 /dev/shm/mcpack-keys';
const DIR = '/dev/shm/mcpack-keys';
/** A name the agent takes first. */
const TAKEN = '/dev/shm/mcpack-taken';
/** The agent's own directory, moved within `/dev/shm` as the control: what is refused below isn't refused everywhere. */
const OWN = '/dev/shm/mcpack-agent-own';
/** Memory open to everyone and not sticky. */
const OPEN = '/run/mcpack-open';
const TMPFS = 0x01021994;

/** Each attempt on the gate's directory (`argv[1]`) with the agent's own (`argv[2]`): `done`, or the error's code. */
const ATTEMPTS = `
const fs = require('node:fs');
const [dir, own] = process.argv.slice(1);
const attempt = (act) => { try { act(); return 'done'; } catch (error) { return error.code; } };
fs.mkdirSync(own);
const answers = { 'move its own directory': attempt(() => { fs.renameSync(own, own + '-2'); fs.renameSync(own + '-2', own); }) };
answers['open the file'] = attempt(() => fs.readFileSync(dir + '/token'));
answers['write the file'] = attempt(() => fs.writeFileSync(dir + '/token', 'x'));
answers['remove the file'] = attempt(() => fs.unlinkSync(dir + '/token'));
answers['move the file'] = attempt(() => fs.renameSync(dir + '/token', own + '/token'));
answers['put a file over it'] = attempt(() => { fs.writeFileSync(own + '/file', 'x'); fs.renameSync(own + '/file', dir + '/token'); });
answers['open the directory to all'] = attempt(() => fs.chmodSync(dir, 0o777));
answers['remove the directory'] = attempt(() => fs.rmdirSync(dir));
answers['put its own directory in its place'] = attempt(() => { fs.mkdirSync(own + '/empty'); fs.renameSync(own + '/empty', dir); });
answers['move the directory away'] = attempt(() => fs.renameSync(dir, dir + '-moved'));
console.log(JSON.stringify(answers));
`;

export function checkDevShm(ctx: Ctx, mcpack: string, { asAccount, check }: Orchestrator): void {
  const run = (account: Account, ...argv: string[]) => {
    const [command, ...args] = asAccount(ctx, account, argv);
    return spawnSync(command!, args, { encoding: 'utf8', timeout: WAIT_MS, cwd: '/' });
  };
  const uid = (account: Account): string => run(account, '/usr/bin/id', '-u').stdout.trim();
  const judged = (...args: string[]): { readonly code: number | null; readonly of: (id: string) => string; readonly all: string } => {
    const ran = spawnSync(ctx.node, [mcpack, 'enforce', 'check', '--gate-user', 'mcpack-gate', ...args, '--json'], { encoding: 'utf8', timeout: WAIT_MS, cwd: '/' });
    const checks = (JSON.parse(ran.stdout || '{"checks":[]}') as { checks: { id: string; status: string; detail: string }[] }).checks;
    const of = (id: string): string => checks.filter((entry) => entry.id === id).map(({ status, detail }) => (status === 'fail' ? `fail (${detail})` : status)).join();
    return { code: ran.status, of, all: `${ran.stdout}${ran.stderr}` };
  };
  const attempts = (dir: string, own: string): Record<string, string> => {
    const ran = run('mcpack-agent', ctx.node, '-e', ATTEMPTS, dir, own);
    check(ran.status === 0, 'dev-shm', 'the attempts of mcpack-agent ran', ran.stderr);
    return JSON.parse(ran.stdout) as Record<string, string>;
  };
  const clean = (): void => {
    spawnSync('/usr/bin/umount', [OPEN]);
    for (const path of [DIR, `${DIR}-moved`, TAKEN, OWN, OPEN]) rmSync(path, { recursive: true, force: true });
  };

  clean();
  try {
    const shm = lstatSync('/dev/shm');
    check(shm.uid === 0 && (shm.mode & 0o7777) === 0o1777 && statfsSync('/dev/shm').type === TMPFS, 'dev-shm', "/dev/shm is root's, mode 1777, on tmpfs", `user ${shm.uid}, mode ${shm.mode.toString(8)}`);
    const made = spawnSync('/bin/sh', ['-c', PAGE_MKDIR], { encoding: 'utf8', timeout: WAIT_MS });
    const put = (dir: string) => run('mcpack-gate', '/bin/sh', '-c', `umask 077 && echo not-a-secret > ${dir}/token`);
    check(made.status === 0 && put(DIR).status === 0, 'dev-shm', `the page's command makes ${DIR}, and mcpack-gate puts a file in it`, made.stderr);

    const secret = judged('--secret', `${DIR}/token`);
    check(secret.of('owner') === 'pass' && secret.of('mode') === 'pass' && secret.of('secrets') === 'declared', 'dev-shm', `mcpack enforce check --secret ${DIR}/token: owner pass, mode pass, secrets declared`, secret.all);
    const path = judged('--path', `${DIR}/token`);
    check(path.code === 1 && path.of('mode') === 'fail (/dev/shm is writable by group or others)', 'dev-shm', `the same file as --path: mode ${path.of('mode')}`, path.all);

    const before = lstatSync(DIR);
    const { 'move its own directory': control, ...refused } = attempts(DIR, OWN);
    const after = lstatSync(DIR);
    check(
      control === 'done' && Object.values(refused).every((code) => code === 'EACCES' || code === 'EPERM') && after.ino === before.ino && after.mode === before.mode && readFileSync(`${DIR}/token`, 'utf8') === 'not-a-secret\n',
      'dev-shm',
      `mcpack-agent can move its own directory in /dev/shm, and on the gate's each of these is refused: ${Object.keys(refused).join(', ')}`,
      JSON.stringify({ control, ...refused }),
    );

    // Without the sticky bit the same attempt succeeds: that is what the check refuses.
    const mounted = spawnSync('/bin/sh', ['-c', `mkdir -p ${OPEN} && mount -t tmpfs -o mode=0777 tmpfs ${OPEN}`], { encoding: 'utf8' });
    const inOpen = run('mcpack-gate', '/usr/bin/mkdir', '-m', '0700', `${OPEN}/keys`);
    check(mounted.status === 0 && inOpen.status === 0 && put(`${OPEN}/keys`).status === 0, 'dev-shm', `${OPEN} is memory open to all, without the sticky bit`, `${mounted.stderr}${inOpen.stderr}`);
    const open = judged('--secret', `${OPEN}/keys/token`);
    const moved = attempts(`${OPEN}/keys`, `${OPEN}/own`)['move the directory away'];
    check(
      open.code === 1 && open.of('mode') === `fail (${OPEN} is writable by group or others)` && moved === 'done',
      'dev-shm',
      `there mcpack-agent moves the gate's directory away, and the check says: mode ${open.of('mode')}`,
      `moved: ${String(moved)}; ${open.all}`,
    );

    const taken = run('mcpack-agent', '/bin/sh', '-c', `mkdir -m 0755 ${TAKEN} && echo planted > ${TAKEN}/token`);
    const late = spawnSync('/bin/sh', ['-c', PAGE_MKDIR.replace(DIR, TAKEN)], { encoding: 'utf8', timeout: WAIT_MS });
    const first = judged('--secret', `${TAKEN}/token`);
    check(
      taken.status === 0 && late.status !== 0 && first.code === 1 && first.of('owner') === `fail (${TAKEN} belongs to user ${uid('mcpack-agent')}, not user ${uid('mcpack-gate')})`,
      'dev-shm',
      `a name mcpack-agent took first: the page's command fails, and the check says: owner ${first.of('owner')}`,
      `${taken.stderr}${late.stderr}${first.all}`,
    );
  } finally {
    clean();
  }
}
