/**
 * The other kinds of server in docs/enforce-mode.md ("Other kinds of server"): each recipe's commands are read from the
 * page and run in Linux containers that stand in for the server, then a gate in enforce mode starts on the files they
 * made, and the separate-user job's flow leg makes calls, holds one and approves it.
 *
 * Usage: run.ts image | person | docker | env | cloud | k8s. Needs Docker. `image` first. CI runs person, docker and
 * env; cloud and k8s are run by hand. No real server, cloud account or chip is tried.
 *
 * The containers the leg runs in get SYS_PTRACE, so its root can read other users' /proc; the gate drops every
 * capability. MCPACK_HOSTS_KEEP=1 keeps the containers; MCPACK_HOSTS_DEBUG=1 prints every docker call.
 *
 * Everything it makes on the Docker machine has a name of its own, starting `mcpack-hosts`, and only that is removed:
 * a real gate's volume, container and /run/mcpack-keys stay as they are.
 *
 * What differs from the page: `billing-token` is the flow gate's `upstream-token` (and its `tool-token`, which the
 * leg reads, goes in the same way), and those names. The person's commands are typed at a terminal, as printed.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyIdsOf } from '../separate-user/keys-service.js';
import { handOut, pageBlock, replaceOnce, toolCommand, toolLayoutOf, toolLines } from '../separate-user/tool-layout.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const IMAGE = 'mcpack-hosts-gate';
const CREDENTIALS = ['upstream-token', 'tool-token'] as const;
const LAUNCH = ['setpriv', '--reuid=mcpack-gate', '--regid=mcpack-gate', '--init-groups', '/usr/local/sbin/mcpack-gate-launcher'];
const PASSED = 'MCPack: enforce mode: the separate-OS-user check passed: ';
const created = { containers: new Set<string>(), dirs: [] as string[], shared: false };
/** The journal's volume, where the page has `mcpack-private`. */
const VOLUME = 'mcpack-hosts-private';
/** The stand-in host's /run: a directory of its own in the Docker machine's, in memory. */
const HOST_RUN = '/run/mcpack-hosts';
/** The stand-in host's image: the plain base, with no account of MCPack's. */
const PLAIN = 'node:22-bookworm';

// ─── Docker ────────────────────────────────────────────────────────────────────

interface Ran {
  readonly status: number | null;
  readonly out: string;
}
function run(command: string, args: readonly string[], input = '', env: Record<string, string> = {}): Ran {
  const done = spawnSync(command, [...args], { encoding: 'utf8', input, timeout: 600_000, maxBuffer: 1 << 26, env: { ...process.env, ...env } });
  return { status: done.status, out: `${done.stdout ?? ''}${done.stderr ?? ''}` };
}
function ok(args: readonly string[], input = '', env: Record<string, string> = {}): string {
  const done = run('docker', args, input, env);
  if (process.env.MCPACK_HOSTS_DEBUG) process.stderr.write(`+ ${args.join(" ").slice(0, 300)} => ${done.status}\n${done.out.slice(-600)}\n`);
  if (done.status !== 0) throw new Error(`docker ${args.join(' ').slice(0, 160)}… exit ${String(done.status)}:\n${done.out}`);
  return done.out;
}
function check(passed: boolean, what: string, detail = ''): void {
  process.stdout.write(`${passed ? 'PASS' : 'FAIL'}  ${what}\n`);
  if (!passed) throw new Error(detail);
}
/** A root shell in a running container. */
const shell = (name: string, commands: string, input = '', user = 'root'): string => ok(['exec', '-i', '-u', user, name, 'bash', '-euc', commands], input);
function start(name: string, args: readonly string[], image: string, command: readonly string[] = ['sleep', 'infinity']): string {
  run('docker', ['rm', '-f', name]);
  created.containers.add(name);
  // SYS_PTRACE is for the harness's root alone, which reads the other users' /proc; the gate drops every capability.
  ok(['run', '-d', '--name', name, '--cap-add', 'SYS_PTRACE', ...args, image, ...command]);
  return name;
}
/** An image of the gate's with files added and, if given, the gate's keys directory named elsewhere. */
function variant(tag: string, files: Record<string, string>, options: { keys?: string; entry?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-hosts-'));
  created.dirs.push(dir);
  const lines = [`FROM ${IMAGE}`];
  Object.entries(files).forEach(([path, text], i) => {
    writeFileSync(join(dir, String(i)), text);
    lines.push(`COPY --chmod=0755 ${i} ${path}`);
  });
  if (options.keys !== undefined) lines.push(`RUN sed -i 's#"keys": "/run/mcpack-keys"#"keys": "${options.keys}"#' /opt/mcpack-gate/deployment.json && grep -q '"keys": "${options.keys}"' /opt/mcpack-gate/deployment.json`);
  if (options.entry !== undefined) lines.push(`ENTRYPOINT ["${options.entry}"]`, `CMD ${JSON.stringify(LAUNCH)}`);
  writeFileSync(join(dir, 'Dockerfile'), `${lines.join('\n')}\n`);
  ok(['build', '-q', '-t', tag, dir]);
  return tag;
}

// ─── A terminal ────────────────────────────────────────────────────────────────

/** Types each text into a root shell on a pty and waits for its answer. Prints the session, without the screen's control codes. */
const TERMINAL = String.raw`
import fcntl, json, os, pty, re, select, struct, sys, termios, time
steps = json.load(sys.stdin)
pid, fd = pty.fork()
if pid == 0:
    os.environ['TERM'] = 'xterm'
    os.execvp('bash', ['bash', '--norc', '-i'])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
session = ''
for text, answer in steps:
    os.write(fd, text.encode())
    seen, end = '', time.monotonic() + 60
    while not re.search(answer, seen, re.M):
        if time.monotonic() > end:
            sys.exit(session + seen + '\nno answer like ' + answer)
        if select.select([fd], [], [], 1)[0]:
            seen = re.sub(r'\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][A-Z0-9]|\r', '', seen + os.read(fd, 65536).decode(errors='replace'))
    session += seen
print(session)`;
const DONE = '^done$';
const typed = (name: string, ...steps: readonly (readonly [text: string, answer: string])[]): string =>
  ok(['exec', '-i', name, 'python3', '-c', TERMINAL], JSON.stringify([['', '# $'], ...steps]));

// ─── The files: what an operator keeps off the machine ─────────────────────────

interface Values {
  readonly keys: string;
  readonly ids: string;
  readonly files: Record<string, string>;
}
const NEW = '/run/mcpack-new';
/** The page's list of files, with this gate's credentials (and `more`) for `billing-token`. */
const listed = (block: string, ...more: readonly string[]): string => replaceOnce(block, 'keys.json billing-token', ['keys.json', ...CREDENTIALS, ...more].join(' '));
/** The page's `mcpack-hand-out` for this gate's files, or with the lines of a tool server that has its own user. */
function handOutScript(toolServer = false): string {
  const [keys, credential] = pageBlock('**The script that hands them out.**').trimEnd().split('\n').slice(-2) as [string, string];
  const line = (name: string): string => `${credential.replaceAll('billing-token', name)}\n`;
  return handOut(`${keys}\n${line('upstream-token')}${toolServer ? toolLines() : line('tool-token')}`);
}
const install = (name: string, path: string, text: string): string => shell(name, `cat > ${path} && chmod 0755 ${path}`, text);
/** What lies in the container's /run/mcpack-new, `printed` being what `keys init` said. */
const valuesIn = (name: string, printed: string): Values => ({
  keys: shell(name, `cat ${NEW}/keys.json`),
  ids: JSON.stringify({ keyIds: keyIdsOf(printed) }),
  files: Object.fromEntries(CREDENTIALS.map((credential) => [credential, shell(name, `cat ${NEW}/${credential}`)])),
});
/** The page's first block, typed in the container; `tool-token` is the image's, which the leg reads. */
function make(name: string): Values {
  const block = pageBlock('**Make the files, once.**').replaceAll('billing-token', 'upstream-token');
  const printed = typed(name, [block, '\\(mode 600\\): .+\n'], [`${randomBytes(32).toString('base64url')}\n\x04`, DONE]);
  shell(name, `cp /root/staged/tool-token ${NEW}/`);
  return valuesIn(name, printed);
}
function values(): Values {
  const name = start('mcpack-hosts-values', ['--tmpfs', '/run:mode=0755'], IMAGE);
  const v = make(name);
  ok(['rm', '-f', name]);
  return v;
}
const all = (v: Values): readonly (readonly [string, string])[] => [['keys.json', v.keys], ...CREDENTIALS.map((name) => [name, v.files[name]!] as const)];

// ─── What every recipe ends with ───────────────────────────────────────────────

/** The approver's own token (the approver's machine, not the recipe's), then the job's flow leg on what the recipe made. */
function flow(name: string, v: Values, blank: readonly string[] = []): void {
  shell(name, 'install -d -o mcpack-approver -g mcpack-approver -m 0700 /run/mcpack-approver && install -o mcpack-approver -g mcpack-approver -m 0600 /root/staged/approver.token /run/mcpack-approver/approver.token');
  shell(name, 'cat > /root/mcpack-separate-user/key-ids.json', v.ids);
  const done = run('docker', ['exec', ...blank.flatMap((entry) => ['-e', `${entry}=`]), '-e', 'CI=true', '-w', '/repo', name, 'node', '--import', 'tsx', 'test/harness/separate-user/enforce-example.ts', 'run', '--leg', 'flow']);
  const lines = done.out.split('\n').filter((line) => /^(PASS|FAIL)/.test(line));
  check(done.status === 0 && lines.some((line) => line.includes('held as ')), `the flow leg in ${name}: enforce start, calls, a held call approved and run (${lines.filter((line) => line.startsWith('PASS')).length} checks)`, done.out.slice(-6000));
}
/** No key and no fresh credential in any file of the container's own disk layers. */
function diskClean(name: string, v: Values): void {
  const keys = Object.values(JSON.parse(v.keys) as Record<string, { active: { key: string } }>).map((ring) => ring.active.key);
  const found = shell(name, 'cat > /dev/shm/patterns; find / -xdev -type f -print0 2>/dev/null | xargs -0 -r grep -lsaF -f /dev/shm/patterns -- || true; rm /dev/shm/patterns', `${[...keys, v.files['upstream-token']!.trim()].join('\n')}\n`).trim();
  check(found === '', `no file on ${name}'s disk layers holds a key or the upstream's credential`, found);
}
function startsAndPasses(out: string, what: string): void {
  check(out.includes(PASSED), `${what}: ${out.split('\n').find((line) => line.startsWith('MCPack: enforce mode'))?.slice(0, 90) ?? 'no startup line'}…`, out);
}
const until = (test: () => boolean): boolean => {
  for (let i = 0; i < 120; i += 1) {
    if (test()) return true;
    spawnSync('sleep', ['1']);
  }
  return false;
};

// ─── A person ──────────────────────────────────────────────────────────────────

function person(): void {
  // /run in memory, as on a Linux machine with systemd.
  const name = start('mcpack-hosts-person', ['--tmpfs', '/run:exec,mode=0755'], IMAGE);
  // gpg asks again, in a box these steps don't expect, about a passphrase of letters only (about 1 random one in 800).
  const passphrase = `${randomBytes(24).toString('base64url')}-1\r`;
  const made = make(name);
  // This server also has a tool server with a user of its own: the page's steps for its key and credential.
  install(name, '/usr/local/sbin/mcpack-hand-out', handOutScript(true));
  for (const heading of ['**2. The certificate.**', '**Make the credential**']) typed(name, [pageBlock(heading), DONE]);
  const v = { ...made, files: valuesIn(name, `(mode 600): x y`).files };
  const archive = listed(pageBlock('**Make the archive,**'), 'key.pem');
  const [first, again, open] = ['Enter passphrase', 're-enter', 'passphrase for decryption'];
  // A file that isn't there, first: the block stops, and nothing is lost.
  typed(name, [archive.replace('key.pem', 'no-such-file'), 'no-such-file: Cannot stat[\\s\\S]*# $']);
  check(shell(name, `ls ${NEW} /root/*.gpg 2>&1 || true`).includes('keys.json') && !shell(name, 'ls /root').includes('gpg'), 'with a file missing the archive block stops: no archive, and the plain files are still there');
  typed(name, [archive, first!], [passphrase, again!], [passphrase, open!], [passphrase, DONE]);
  check(typed(name, [archive, '# $']).includes('\nmove the old archive away first\n'), 'made at a terminal and opened once; a second archive is refused while the first is there');
  shell(name, `rm -r ${NEW} /run/mcpack-keys /run/mcpack-tool`); // the restart
  const launch = 'sudo -u mcpack-agent sudo -n -u mcpack-gate /usr/local/sbin/mcpack-gate-launcher < /dev/null 2>&1 || true';
  check(shell(name, launch).includes("isn't there"), "after a restart, before the page's commands, the start is refused: the file isn't there");
  typed(name, [pageBlock('**Open the archive,**'), open!], [passphrase, DONE], [pageBlock('**Then hand the files out,**'), DONE]);
  startsAndPasses(shell(name, launch), "the person's archive, opened and handed out by the page's commands");
  const tool = toolLayoutOf('');
  check(
    shell(name, `stat -c '%a %U' ${tool.memory} ${tool.key} ${tool.token} | tr '\\n' ' '; [ -e ${NEW} ] || echo gone`).trim() === '700 mcpack-tool 600 mcpack-tool 600 mcpack-tool gone',
    "the same archive filled the tool server's own directory, and the plain files are gone",
  );
  ok(['exec', '-d', '-u', 'mcpack-tool', name, 'sh', '-c', `exec ${toolCommand('/opt/mcpack-node/bin/node', tool)}`]);
  const answer = (header: string): string => run('docker', ['exec', '-i', name, 'bash', '-c', `curl -s -o /dev/null -w '%{http_code}' --cacert ${tool.ca} -X POST ${header} https://127.0.0.1:17443/mcp`]).out;
  check(until(() => answer('') === '401') && !['401', '000'].includes(answer(`-H "Authorization: Bearer $(cat ${tool.gateToken})"`)), "the tool server runs on them: it takes the gate's copy of the credential and refuses a request without it");
  diskClean(name, v);
  flow(name, v);
}

// ─── Docker and Compose ────────────────────────────────────────────────────────

function docker(): void {
  const own = 'mcpack-hosts-tmpfs';
  const named = (text: string): string =>
    text
      .replaceAll('mcpack-gate-image', IMAGE)
      .replaceAll('mcpack-private', VOLUME)
      .replaceAll('--name mcpack-gate ', `--name ${own} `)
      .replaceAll(/\/run\/(mcpack-(?:keys|new)):\/run/g, (_, dir: string) => `${HOST_RUN}/${dir}:/run`);
  const command = (line: string): readonly string[] => named(line.trim()).replace(/^docker /, '').split(' ');
  const approver = ['--tmpfs', '/run/mcpack-approver'];
  created.shared = true;

  // The host: the page's lines run in a plain image, where no account has the gate's number.
  const host = start('mcpack-hosts-host', ['-v', `${HOST_RUN}:/run`], PLAIN);
  shell(host, `rm -rf /run/mcpack-new /run/mcpack-keys; mkdir -m 0700 ${NEW}`);
  const number = pageBlock('**Nobody on the host may have that number.**');
  check(run('docker', ['exec', host, 'bash', '-c', number]).out === '', "the page's look for the number prints nothing on the host");
  check(run('docker', ['run', '--rm', IMAGE, 'bash', '-c', number]).out.split('\n').length === 3, 'and names the account and the group where they are');
  const before = /put `(docker run [^`]+)` before the `([^`]+)` command/.exec(pageText())!;
  const init = pageBlock('**Make the files, once.**').split('\n').find((line) => line.startsWith(`${before[2]!} `))!;
  const printed = ok([...command(before[1]!), ...init.split(' ')]);
  shell(host, `cat > ${NEW}/upstream-token`, `${randomBytes(32).toString('base64url')}\n`);
  shell(host, `cat > ${NEW}/tool-token`, ok(['run', '--rm', IMAGE, 'cat', '/root/staged/tool-token']));
  const v = valuesIn(host, printed);
  install(host, '/usr/local/sbin/mcpack-hand-out', handOutScript().replaceAll('put mcpack-gate ', 'put 61000 '));
  shell(host, '/usr/local/sbin/mcpack-hand-out');
  check(new Set(shell(host, `stat -c '%u:%g' /run/mcpack-keys /run/mcpack-keys/*`).trim().split('\n')).size === 1 && shell(host, 'stat -c %u:%g /run/mcpack-keys').trim() === '61000:61000', "the files on the host are the image's number's");
  const script = pageBlock('**The host\'s memory directory mounted in.**');
  const mounted = command(/ (docker run .*)$/m.exec(script)![1]!);
  const flags = mounted.slice(mounted.indexOf('--rm') + 1, -1);
  startsAndPasses(ok(mounted), "the host's directory mounted in, by the page's line");
  let name = start('mcpack-hosts-mounted', [...flags, ...approver], IMAGE);
  check(ok(['inspect', '-f', '{{.HostConfig.LogConfig.Type}} {{.LogPath}}', name]).trim() === 'none', "Docker keeps no log of that container's output");
  diskClean(name, v);
  flow(name, v);
  ok(['restart', '-t', '1', name]);
  check(shell(name, 'ls /run/mcpack-keys').includes('keys.json'), 'after a container restart the mounted directory still has its files');
  ok(['rm', '-f', name]);

  // A volume keeps its old manifest; the page's line brings the image's in.
  const manifest = '/srv/mcpack-gate/private/manifest-flow.json';
  const volume = ['run', '--rm', '-v', `${VOLUME}:/srv/mcpack-gate/private`, IMAGE];
  ok([...volume, 'sh', '-c', `echo old > ${manifest}`]);
  ok(command(pageBlock('**Keep the journal on a volume.**').replaceAll('manifest.json', 'manifest-flow.json')));
  check(ok([...volume, 'stat', '-c', '%U %a', manifest]).startsWith('mcpack-gate 600') && ok([...volume, 'cat', manifest]).includes('mcpackManifest'), "the page's line brings the image's manifest into an old volume, as the gate's user");

  // The container's own --tmpfs, with the page's waiting entry script.
  const waiting = variant(`${IMAGE}-wait`, { '/usr/local/sbin/mcpack-wait': pageBlock('**A directory of the container\'s own**') });
  const launch = command(pageBlock('**Start the container with it:**')).map((word) => (word === IMAGE ? waiting : word));
  const local = mkdtempSync(join(tmpdir(), 'mcpack-hosts-'));
  created.dirs.push(local);
  for (const [file, text] of all(v)) writeFileSync(join(local, file), text, { mode: 0o600 });
  /** The page's block, on this machine, from a copy of the files. `exec` stands for its `docker exec`. */
  const filled = (exec = `docker exec -i -u mcpack-gate ${own}`): void => {
    const done = run('bash', ['-c', replaceOnce(listed(pageBlock('**Then fill it,**')), NEW, local).replaceAll(/docker exec (?:-i )?-u mcpack-gate mcpack-gate/g, exec)]);
    check(done.status === 0 && /^done$/m.test(done.out), "the page's block fills the waiting container", done.out);
  };
  run('docker', ['rm', '-f', own]);
  created.containers.add(own);
  ok(launch);
  check(!ok(['logs', own]).includes('MCPack:'), 'the entry script waits: nothing has started');
  filled();
  check(until(() => ok(['logs', own]).includes(PASSED)), 'filled from outside, the gate starts', ok(['logs', own]));
  name = start(own, ['--tmpfs', launch[launch.indexOf('--tmpfs') + 1]!, '-v', `${VOLUME}:/srv/mcpack-gate/private`, ...approver], waiting);
  filled();
  flow(name, v);
  ok(['restart', '-t', '1', name]);
  check(shell(name, 'ls -A /run/mcpack-keys').trim() === '', 'after a container restart the --tmpfs directory is empty');

  // Compose: the page's two files, then the two secrets MCPack refuses.
  const compose = mkdtempSync(join(tmpdir(), 'mcpack-compose-'));
  created.dirs.push(compose);
  const [, first, second] = /\*\*With Compose,\*\*[\s\S]*?```yaml\n([\s\S]*?)```\s*```yaml\n([\s\S]*?)```/.exec(pageText())!.map(String);
  const file = (label: string, text: string): string => {
    const path = join(compose, `${label}.yaml`);
    writeFileSync(path, text);
    return path;
  };
  const up = (path: string, ...args: string[]): string => ok(['compose', '-p', 'mcpack-hosts', '-f', path, ...args]);
  startsAndPasses(up(file('mounted', named(first!)), 'run', '--rm', '-T', 'gate'), 'Compose, the mounted directory');
  const tmpfs = file('tmpfs', named(second!).replace(IMAGE, waiting));
  up(tmpfs, 'up', '-d');
  const [, exec] = /\(`docker (compose exec [^`]+)` does what/.exec(pageText())!;
  filled(`docker compose -p mcpack-hosts -f ${tmpfs} ${exec!.replace('compose ', '')}`);
  check(until(() => up(tmpfs, 'logs', 'gate').includes(PASSED)), "Compose, --tmpfs and the waiting entry script: the gate starts", up(tmpfs, 'logs', 'gate'));
  up(tmpfs, 'down', '-t', '1');
  writeFileSync(join(compose, 'token'), 'a-value-on-the-host\n');
  for (const [kind, source] of [['file', 'file: ./token'], ['environment', 'environment: TOKEN_VALUE']]) {
    const path = file(kind!, `services:\n  gate:\n    image: ${IMAGE}\n    secrets: [token]\nsecrets:\n  token:\n    ${source}\n`);
    const done = run('docker', ['compose', '-p', 'mcpack-hosts', '-f', path, 'run', '--rm', '-T', 'gate', '/opt/mcpack-node/bin/node', '/opt/mcpack-gate/node_modules/@llvs/mcpack/dist/bin/mcpack.js', 'enforce', 'check', '--gate-user', 'mcpack-gate', '--secret', '/run/secrets/token'], '', { TOKEN_VALUE: 'a-value-in-the-variable' });
    const line = done.out.split('\n').find((entry) => /^\s*secrets\b/.test(entry)) ?? '';
    check(done.status !== 0 && /fail/.test(line) && /is on a disk/.test(line), `a Compose ${kind} secret is refused: ${line.trim().slice(0, 100)}`, done.out);
  }
  const env = start('mcpack-hosts-dash-e', ['-e', 'BILLING_TOKEN=visible-to-docker'], IMAGE);
  check(ok(['inspect', '-f', '{{json .Config.Env}}', env]).includes('visible-to-docker'), "docker run -e keeps the value in the container's configuration");
}
const pageText = (): string => ok(['run', '--rm', IMAGE, 'cat', '/repo/docs/enforce-mode.md']);

// ─── Environment variables only ────────────────────────────────────────────────

function env(): void {
  const v = values();
  const script = replaceOnce(
    pageBlock('**The entry script:**'),
    `printf '%s\\n' "$BILLING_TOKEN" > "$d/billing-token"`,
    `printf '%s\\n' "$UPSTREAM_TOKEN" > "$d/upstream-token" && printf '%s\\n' "$TOOL_TOKEN" > "$d/tool-token"`,
  );
  const image = variant(`${IMAGE}-env`, { '/usr/local/sbin/mcpack-env-keys': replaceOnce(script, 'unset MCPACK_KEYS_JSON BILLING_TOKEN', 'unset MCPACK_KEYS_JSON UPSTREAM_TOKEN TOOL_TOKEN') }, { keys: '/dev/shm/mcpack-keys', entry: '/usr/local/sbin/mcpack-env-keys' });
  const variables = { MCPACK_KEYS_JSON: v.keys, UPSTREAM_TOKEN: v.files['upstream-token']!.trim(), TOOL_TOKEN: v.files['tool-token']!.trim() };
  const flags = Object.keys(variables).flatMap((name) => ['-e', name]);
  startsAndPasses(ok(['run', '--rm', ...flags, image], '', variables), 'the entry script on variables alone');
  run('docker', ['rm', '-f', 'mcpack-hosts-vars']);
  created.containers.add('mcpack-hosts-vars');
  ok(['run', '-d', '--name', 'mcpack-hosts-vars', '--cap-add', 'SYS_PTRACE', ...flags, image, 'sleep', 'infinity'], '', variables);
  const name = 'mcpack-hosts-vars';
  check(until(() => run('docker', ['exec', name, 'test', '-e', '/dev/shm/mcpack-keys/tool-token']).status === 0), 'the entry script wrote the files');
  const agent = 'setpriv --reuid=mcpack-agent --regid=mcpack-agent --clear-groups';
  check(
    shell(name, `${agent} cat /dev/shm/mcpack-keys/keys.json >/dev/null 2>&1 && echo read; ${agent} cat /proc/1/environ >/dev/null 2>&1 && echo environ; true`).trim() === '',
    "the agent's account reads neither the files nor the main process's environment",
  );
  check(shell(name, "tr '\\0' '\\n' < /proc/1/environ | grep -c -e '^MCPACK_KEYS_JSON=' -e '^UPSTREAM_TOKEN=' || true").trim() === '0', 'the process the entry script started has none of the variables');
  // The leg's own reader looks in /run/mcpack-keys; the gate reads /dev/shm.
  shell(name, 'ln -s /dev/shm/mcpack-keys /run/mcpack-keys');
  diskClean(name, v);
  // `docker exec` gives the leg's processes the container's variables, as a console on the host would; blanked for it.
  flow(name, v, Object.keys(variables));
}

// ─── A cloud machine, with stand-ins ───────────────────────────────────────────

const STAND_IN = `for (const host of ['169.254.169.254', 'fd00:ec2::254']) require('node:http').createServer((q, s) => { const f = '/dev/shm/store' + q.url; try { s.end(require('node:fs').readFileSync(f)) } catch { s.statusCode = 404; s.end('<html>not found</html>') } }).listen(80, host)`;

function cloud(): void {
  // NET_ADMIN is for this container's own network only: the two addresses on lo and the firewall rules.
  const name = start('mcpack-hosts-cloud', ['--cap-add', 'NET_ADMIN', '--tmpfs', '/run:exec,mode=0755'], IMAGE);
  const v = make(name);
  shell(name, `ip addr add 169.254.169.254/32 dev lo; ip addr add fd00:ec2::254/128 dev lo nodad; mv ${NEW} /dev/shm/store`);
  ok(['exec', '-d', name, 'node', '-e', STAND_IN]);
  install(name, '/usr/local/sbin/mcpack-fetch-secret', '#!/bin/sh\n# The stand-in for yours.\nexec curl -s --fail "http://169.254.169.254/$1"\n');
  install(name, '/usr/local/sbin/mcpack-hand-out', handOutScript());
  const FILL = '/usr/local/sbin/mcpack-fill-keys';
  install(name, FILL, listed(pageBlock('**The script that fills the directory:**')));
  const gets = (user: string, host: string): boolean => run('docker', ['exec', name, 'setpriv', `--reuid=${user}`, `--regid=${user}`, '--clear-groups', 'curl', '-sf', '-m', '5', '-o', '/dev/null', `http://${host}/keys.json`]).status === 0;
  const both = (user: string): string => ['169.254.169.254', '[fd00:ec2::254]'].map((host) => (gets(user, host) ? 'got' : 'refused')).join(' ');
  check(until(() => both('root') === 'got got'), 'the stand-in answers at both addresses');
  // 100005 is a number an account's subordinate range has.
  const others = ['mcpack-agent', 'mcpack-tool', 'www-data', '100005', 'mcpack-gate'];
  check(others.every((user) => both(user) === 'got got'), `before the rules every account reaches it: ${others.join(', ')}`);
  shell(name, pageBlock('**Close the metadata address to everybody but root.**'));
  check(both('root') === 'got got' && others.every((user) => both(user) === 'refused refused'), "with the page's rules root gets through and every one of them is refused, at both addresses");
  shell(name, pageBlock("**A `KeyProvider` that reads the store runs as the gate's user**"));
  check(gets('mcpack-gate', '169.254.169.254') && others.slice(0, -1).every((user) => both(user) === 'refused refused'), "the page's exception lets the gate's user through and nobody else");
  shell(name, 'mv /dev/shm/store/tool-token /dev/shm/kept');
  check(run('docker', ['exec', name, FILL]).status !== 0 && shell(name, `ls -d ${NEW} /run/mcpack-keys 2>/dev/null || true`) === '', 'a secret the store answers with an error page stops the script: nothing is handed out or left behind');
  shell(name, `mv /dev/shm/kept /dev/shm/store/tool-token; ${FILL}`);
  startsAndPasses(shell(name, 'sudo -u mcpack-agent sudo -n -u mcpack-gate /usr/local/sbin/mcpack-gate-launcher < /dev/null 2>&1'), "the files the page's script fetched");
  shell(name, 'rm -r /dev/shm/store');
  flow(name, v);
}

// ─── Kubernetes: k3s in a container ────────────────────────────────────────────

/**
 * k3s without changing a kernel setting of the Docker machine: in the node container's own mount namespace /proc/sys
 * is read-only (its network settings aside), and the three settings the kubelet would write read as it wants them.
 */
const K3S = `set -e
mount --bind /proc/sys /proc/sys && mount -o remount,bind,ro /proc/sys
mount --bind /proc/sys/net /proc/sys/net && mount -o remount,bind,rw /proc/sys/net
for pair in vm/overcommit_memory=1 kernel/panic=10 kernel/panic_on_oops=1; do
  echo "\${pair#*=}" > "/run/fake-\${pair%/*}-\${pair#*/}"
  mount --bind "/run/fake-\${pair%/*}-\${pair#*/}" "/proc/sys/\${pair%=*}"
done
exec /bin/k3s server --disable=traefik,servicelb,metrics-server,coredns,local-storage --disable-network-policy --kube-proxy-arg=conntrack-max-per-core=0 --kube-proxy-arg=conntrack-min=0 --kube-proxy-arg=conntrack-tcp-timeout-established=0s --kube-proxy-arg=conntrack-tcp-timeout-close-wait=0s`;

function k8s(): void {
  const v = values();
  const settings = (): string => ok(['run', '--rm', IMAGE, 'cat', '/proc/sys/vm/overcommit_memory', '/proc/sys/kernel/panic', '/proc/sys/kernel/panic_on_oops']);
  const before = settings();
  const node = 'mcpack-hosts-k3s';
  run('docker', ['rm', '-f', '-v', node]);
  created.containers.add(node);
  ok(['run', '-d', '--name', node, '--privileged', '--tmpfs', '/run', '--entrypoint', '/bin/sh', 'rancher/k3s:v1.31.5-k3s1', '-c', K3S]);
  const kubectl = (args: readonly string[], input = ''): Ran => run('docker', ['exec', '-i', node, 'kubectl', ...args], input);
  check(until(() => / Ready /.test(kubectl(['get', 'nodes']).out)), 'k3s is up', ok(['logs', '--tail', '40', node]));
  const image = variant(`${IMAGE}-k8s`, {}, { keys: '/run/mcpack/keys' });
  const saved = spawnSync('bash', ['-c', `docker save ${image} | docker exec -i ${node} ctr images import -`], { encoding: 'utf8', timeout: 600_000 });
  check(saved.status === 0, 'the image is in the cluster', saved.stderr);
  shell0(node, `mkdir -m 0700 ${NEW}`);
  for (const [file, text] of all(v)) ok(['exec', '-i', node, 'sh', '-c', `cat > ${NEW}/${file}`], text);
  check(until(() => kubectl(['get', 'serviceaccount', 'default']).status === 0), 'the default service account exists');
  const secret = replaceOnce(pageBlock('**Make the Secret**'), '--from-file=billing-token', CREDENTIALS.map((name) => `--from-file=${name}`).join(' '));
  check(/^done$/m.test(shell0(node, secret)), "the Secret is made by the page's block");
  const page = listed(pageBlock('**The pod:**', 'yaml')).replaceAll('image: mcpack-gate-image', `image: ${image}\n      imagePullPolicy: Never`);
  const pod = (name: string, manifest: string): void => {
    kubectl(['delete', 'pod', name, '--ignore-not-found', '--grace-period=1']);
    check(kubectl(['apply', '-f', '-'], manifest).status === 0, `pod ${name} applied`);
  };
  // The page's pod as printed: its gate starts (its input is closed, so it stops again).
  pod('mcpack-gate', page);
  check(until(() => kubectl(['logs', 'mcpack-gate', '-c', 'gate']).out.includes(PASSED) || kubectl(['logs', '--previous', 'mcpack-gate', '-c', 'gate']).out.includes(PASSED)) || kubectl(['logs', 'mcpack-gate', '-c', 'gate']).out.includes("didn't start"), "the page's pod ran its gate", kubectl(['describe', 'pod', 'mcpack-gate']).out);
  const log = kubectl(['logs', 'mcpack-gate', '-c', 'gate']).out;
  startsAndPasses(log, "the page's pod");
  // The same pod, its gate container asleep instead, for the calls.
  const asleep = replaceOnce(page, 'command: ["setpriv", "--reuid=mcpack-gate", "--regid=mcpack-gate", "--init-groups", "/usr/local/sbin/mcpack-gate-launcher"]', // SYS_PTRACE is for the leg's root alone, as in start().
    'command: ["sleep", "infinity"]\n      securityContext: { capabilities: { add: ["SYS_PTRACE"] } }').replace('  name: mcpack-gate\n', '  name: mcpack-flow\n');
  pod('mcpack-flow', asleep);
  check(kubectl(['wait', '--for=condition=Ready', 'pod/mcpack-flow', '--timeout=180s']).status === 0, 'the second pod is ready');
  const inPod = (commands: string, input = ''): Ran => kubectl(['exec', '-i', 'mcpack-flow', '-c', 'gate', '--', 'bash', '-euc', commands], input);
  const modes = (): string => inPod("stat -f -c %T /run/mcpack; stat -c '%A %U:%G %n' /run/mcpack /run/mcpack/keys /run/mcpack/keys/*").out;
  const first = modes();
  process.stdout.write(first);
  check(inPod('test ! -e /var/run/secrets/kubernetes.io').status === 0, "the pod holds no token of the cluster's");
  spawnSync('sleep', ['150']);
  check(modes() === first && first.includes('tmpfs') && first.includes('drwxr-xr-x root:root /run/mcpack\n'), 'after 150 s the kubelet has not opened the volume again');
  // The volume as the cluster gives it, and then open to every user without the sticky bit, which must be refused.
  pod('mcpack-given', replaceOnce(page, 'chmod 0755 /run/mcpack', 'stat -c %A /run/mcpack').replace('  name: mcpack-gate\n', '  name: mcpack-given\n'));
  check(until(() => /^d[rwxt-]{9}$/m.test(kubectl(['logs', 'mcpack-given', '-c', 'keys']).out)), 'the volume as the cluster gives it');
  process.stdout.write(`as given: ${kubectl(['logs', 'mcpack-given', '-c', 'keys']).out}`);
  pod('mcpack-open', replaceOnce(page, 'chmod 0755 /run/mcpack', 'chmod 0777 /run/mcpack').replace('  name: mcpack-gate\n', '  name: mcpack-open\n'));
  check(until(() => kubectl(['logs', 'mcpack-open', '-c', 'gate']).out.includes("didn't start") || kubectl(['logs', '--previous', 'mcpack-open', '-c', 'gate']).out.includes("didn't start")), 'open to every user and not sticky, the start is refused', kubectl(['logs', 'mcpack-open', '-c', 'gate']).out);
  process.stdout.write(kubectl(['logs', 'mcpack-open', '-c', 'gate']).out);
  const into = (args: readonly string[], input = ''): void => {
    const done = kubectl(['exec', '-i', 'mcpack-flow', '-c', 'gate', '--', ...args], input);
    check(done.status === 0, `in the pod: ${args[args.length - 1]!.slice(0, 40)}`, done.out);
  };
  into(['bash', '-euc', 'ln -s /run/mcpack/keys /run/mcpack-keys && install -d -o mcpack-approver -g mcpack-approver -m 0700 /run/mcpack-approver && install -o mcpack-approver -g mcpack-approver -m 0600 /root/staged/approver.token /run/mcpack-approver/approver.token']);
  into(['bash', '-euc', 'cat > /root/mcpack-separate-user/key-ids.json'], v.ids);
  const done = kubectl(['exec', 'mcpack-flow', '-c', 'gate', '--', 'bash', '-c', 'cd /repo && CI=true node --import tsx test/harness/separate-user/enforce-example.ts run --leg flow']);
  check(done.status === 0 && done.out.includes('held as '), 'the flow leg in the pod: enforce start, calls, a held call approved and run', done.out.slice(-6000));
  check(settings() === before, "the Docker machine's three settings are as before");
}
const shell0 = (name: string, commands: string): string => ok(['exec', name, 'sh', '-c', commands]);

// ─── Main ──────────────────────────────────────────────────────────────────────

function image(): void {
  const files = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: REPO, encoding: 'utf8' }).stdout;
  // The context is a copy of what git sees: no local node_modules or build.
  const context = mkdtempSync(join(tmpdir(), 'mcpack-context-'));
  created.dirs.push(context);
  const copied = spawnSync('bash', ['-o', 'pipefail', '-c', `tar --null -T - -cf - | tar -xf - -C '${context}'`], { cwd: REPO, input: files, env: { ...process.env, COPYFILE_DISABLE: '1' } });
  check(copied.status === 0, 'the build context is copied');
  const account = /^RUN (groupadd .*)$/m.exec(pageBlock('Give `mcpack-gate` a fixed high number of its own:', 'dockerfile'))![1]!;
  const built = spawnSync('docker', ['build', '-t', IMAGE, '--build-arg', `GATE_ACCOUNT=${account}`, '-f', join(context, 'test/harness/hosts/Dockerfile'), context], { stdio: 'inherit', env: { ...process.env, DOCKER_BUILDKIT: '1' } });
  check(built.status === 0, `the image ${IMAGE} is built`);
}

const commands: Record<string, () => void> = { image, person, docker, env, cloud, k8s };
const chosen = commands[process.argv[2] ?? ''];
if (chosen === undefined) {
  process.stdout.write(`usage: run.ts ${Object.keys(commands).join(' | ')}\n`);
  process.exit(2);
}
let code = 0;
try {
  chosen();
} catch (error) {
  code = 1;
  process.stdout.write(`${error instanceof Error ? error.message : String(error)}\n`);
} finally {
  if (process.env.MCPACK_HOSTS_KEEP === undefined) {
    for (const name of created.containers) run('docker', ['rm', '-f', '-v', name]);
    if (created.shared) {
      run('docker', ['volume', 'rm', '-f', VOLUME]);
      run('docker', ['run', '--rm', '-v', '/run:/host-run', PLAIN, 'rm', '-rf', HOST_RUN.replace('/run', '/host-run')]);
    }
    for (const dir of created.dirs) rmSync(dir, { recursive: true, force: true });
  }
}
process.exit(code);
