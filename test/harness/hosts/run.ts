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
 * What differs from the page: `billing-token` is the flow gate's `upstream-token` (and its `tool-token`, which the
 * leg reads, goes in the same way); gpg takes its passphrase from a file; image names and uids are the containers'.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyIdsOf } from '../separate-user/keys-service.js';
import { pageBlock, replaceOnce } from '../separate-user/tool-layout.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const IMAGE = 'mcpack-hosts-gate';
const CREDENTIALS = ['upstream-token', 'tool-token'] as const;
const LAUNCH = ['setpriv', '--reuid=mcpack-gate', '--regid=mcpack-gate', '--init-groups', '/usr/local/sbin/mcpack-gate-launcher'];
const PASSED = 'MCPack: enforce mode: the separate-OS-user check passed: ';
const created = { containers: new Set<string>(), dirs: [] as string[] };
/** The journal's volume, as the page names it. */
const VOLUME = 'mcpack-private';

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
  if (done.status !== 0) throw new Error(`docker ${args.slice(0, 6).join(' ')}… exit ${String(done.status)}:\n${done.out}`);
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

// ─── The values: what an operator keeps off the machine ────────────────────────

interface Values {
  readonly keys: string;
  readonly ids: string;
  readonly files: Record<string, string>;
}
/** New deployment keys (the page's `keys init` line, from the person's section) and fresh credential values. */
function values(): Values {
  const made = pageBlock('**Make the archive once,**').split('\n')[0]!;
  const name = start('mcpack-hosts-values', [], IMAGE);
  const printed = shell(name, `${made}\necho "DIR $d"`);
  const dir = /^DIR (.+)$/m.exec(printed)![1]!;
  const keys = shell(name, `cat ${dir}/keys.json`);
  const staged = shell(name, 'cat /root/staged/tool-token').trim();
  ok(['rm', '-f', name]);
  return { keys, ids: JSON.stringify({ keyIds: keyIdsOf(printed) }), files: { 'upstream-token': `${randomBytes(32).toString('base64url')}\n`, 'tool-token': `${staged}\n` } };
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
  const v = values();
  // /run in memory, as on a Linux machine with systemd.
  const name = start('mcpack-hosts-person', ['--tmpfs', '/run:exec,mode=0755'], IMAGE);
  const passphrase = randomBytes(24).toString('base64url');
  shell(name, 'umask 077 && cat > /dev/shm/passphrase', passphrase);
  const batch = (block: string, option: string): string => replaceOnce(block, option, `${option} --batch --pinentry-mode loopback --passphrase-file /dev/shm/passphrase`);
  // The archive: the page's commands, both credentials, the keys from the off-machine copy in place of new ones.
  const make = batch(pageBlock('**Make the archive once,**'), 'gpg -c');
  const lines = make.trimEnd().split('\n');
  check(lines.length === 3, 'the page makes the archive in three lines');
  shell(name, 'd=$(mktemp -d -p /dev/shm) && umask 077 && cat > "$d/keys.json" && echo "$d" > /dev/shm/dir', v.keys);
  for (const credential of CREDENTIALS) shell(name, `d=$(cat /dev/shm/dir); ${lines[1]!.replaceAll('billing-token', credential)}`, v.files[credential]!);
  shell(name, `d=$(cat /dev/shm/dir); ${lines[2]!.replaceAll('billing-token', CREDENTIALS.join(' '))}`);
  const launch = 'sudo -u mcpack-agent sudo -n -u mcpack-gate /usr/local/sbin/mcpack-gate-launcher < /dev/null 2>&1 || true';
  check(shell(name, `${launch}`).includes("isn't there"), 'before the commands of after a restart, the start is refused: the file isn\'t there');
  shell(name, batch(pageBlock('**After each restart,**'), 'gpg --no-symkey-cache'));
  shell(name, 'rm /dev/shm/passphrase /dev/shm/dir');
  startsAndPasses(shell(name, launch), "the person's archive, opened by the page's two commands");
  diskClean(name, v);
  flow(name, v);
}

// ─── Docker and Compose ────────────────────────────────────────────────────────

function docker(): void {
  const v = values();
  const uid = ok(['run', '--rm', IMAGE, 'id', '-u', 'mcpack-gate']).trim();
  const gid = ok(['run', '--rm', IMAGE, 'id', '-g', 'mcpack-gate']).trim();
  const named = (text: string): string => text.replaceAll('mcpack-gate-image', IMAGE);
  const approver = ['--tmpfs', '/run/mcpack-approver'];
  const fresh = (): Ran => run('docker', ['volume', 'rm', '-f', VOLUME]);
  fresh();

  // The host's memory directory, made by the page's commands in a container that shares it.
  const host = start('mcpack-hosts-host', ['-v', '/run/mcpack-keys:/run/mcpack-keys'], IMAGE);
  const [, install, ...writes] = pageBlock('**The host\'s memory directory mounted in**').trimEnd().split('\n');
  shell(host, `rm -f /run/mcpack-keys/*; ${install!.replaceAll('"$uid"', uid).replace('sudo ', '')}`);
  for (const [file, text] of all(v)) {
    const line = writes.find((entry) => entry.includes(file === 'keys.json' ? 'keys.json' : 'billing-token'))!;
    shell(host, replaceOnce(line.replaceAll('#$uid', `#${uid}`).replaceAll('billing-token', file), ` < ${file}`, ''), text);
  }
  const mounted = named(pageBlock('(`keys.json` and `billing-token` here are copies')).trim();
  const flags = mounted.replace(/^docker run -i --rm /, '').replace(` ${IMAGE}`, '').split(' ');
  check(flags.includes(`${VOLUME}:/srv/mcpack-gate/private`), "the page's run line keeps the journal on a volume", mounted);
  startsAndPasses(ok(['run', '--rm', ...flags, IMAGE]), "the host's directory mounted in");
  let name = start('mcpack-hosts-mounted', [...flags, ...approver], IMAGE);
  diskClean(name, v);
  flow(name, v);
  ok(['restart', '-t', '1', name]);
  check(shell(name, 'ls /run/mcpack-keys').includes('keys.json'), 'after a container restart the mounted directory still has its files');

  // The container's own --tmpfs, with the page's waiting entry script.
  const waiting = variant(`${IMAGE}-wait`, { '/usr/local/sbin/mcpack-wait': pageBlock('**A directory of the container\'s own**') });
  const launchLine = pageBlock('**Start the container with it:**').trimEnd().split('\n')[2]!;
  check(launchLine.startsWith('docker run -d -i --name mcpack-gate --tmpfs'), "the page's run line", launchLine);
  const fill = pageBlock('**Then fill it,**').trimEnd().split('\n');
  const own = `/run/mcpack-keys:mode=0700,uid=${uid},gid=${gid}`;
  const journal = ['-v', `${VOLUME}:/srv/mcpack-gate/private`];
  check(launchLine.includes(journal[1]!), "and so does the --tmpfs line", launchLine);
  const filled = (container: string): void => {
    for (const [file, text] of all(v)) {
      const line = fill.find((entry) => entry.includes(file === 'keys.json' ? 'keys.json' : 'billing-token'))!;
      const commands = /sh -c '(.+)' < /.exec(line)![1]!.replaceAll('billing-token', file);
      ok(['exec', '-i', '-u', 'mcpack-gate', container, 'sh', '-c', commands], text);
    }
    ok(['exec', '-u', 'mcpack-gate', container, 'touch', '/run/mcpack-keys/ready']);
  };
  name = start('mcpack-hosts-tmpfs', ['-i', '--tmpfs', own, ...journal, '--entrypoint', '/usr/local/sbin/mcpack-wait'], waiting, LAUNCH);
  check(!ok(['logs', name]).includes('MCPack:'), 'the entry script waits: nothing has started');
  filled(name);
  check(until(() => ok(['logs', name]).includes(PASSED)), "filled from outside, the gate starts", ok(['logs', name]));
  name = start('mcpack-hosts-tmpfs', ['--tmpfs', own, ...journal, ...approver], waiting);
  filled(name);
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
  const up = (path: string, ...args: string[]): string => ok(['compose', '-p', 'mcpack-hosts', '-f', path, ...args], '', { GATE_UID: uid, GATE_GID: gid });
  startsAndPasses(up(file('mounted', named(first!)), 'run', '--rm', '-T', 'gate'), 'Compose, the mounted directory');
  const tmpfs = file('tmpfs', named(second!).replace(IMAGE, waiting));
  up(tmpfs, 'up', '-d');
  const container = up(tmpfs, 'ps', '-q', 'gate').trim();
  filled(container);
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
  shell(host, 'rm -f /run/mcpack-keys/*');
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

const STAND_IN = `require('node:http').createServer((q, s) => { const f = '/dev/shm/store' + q.url; try { s.end(require('node:fs').readFileSync(f)) } catch { s.statusCode = 404; s.end() } }).listen(80, '169.254.169.254')`;

function cloud(): void {
  const v = values();
  // NET_ADMIN is for this container's own network only: the address on lo and the firewall rule.
  const name = start('mcpack-hosts-cloud', ['--cap-add', 'NET_ADMIN', '--tmpfs', '/run:exec,mode=0755'], IMAGE);
  shell(name, 'ip addr add 169.254.169.254/32 dev lo && mkdir -m 0700 /dev/shm/store');
  for (const [file, text] of all(v)) shell(name, `umask 077 && cat > /dev/shm/store/${file}`, text);
  ok(['exec', '-d', name, 'node', '-e', STAND_IN]);
  shell(name, 'umask 022 && cat > /usr/local/sbin/mcpack-fetch-secret && chmod 0755 /usr/local/sbin/mcpack-fetch-secret', '#!/bin/sh\n# The stand-in for yours.\nexec curl -sf "http://169.254.169.254/$1"\n');
  const fill = replaceOnce(pageBlock('**The script that fills the directory:**'), 'for name in keys.json billing-token; do', `for name in keys.json ${CREDENTIALS.join(' ')}; do`);
  shell(name, 'cat > /usr/local/sbin/mcpack-fill-keys && chmod 0755 /usr/local/sbin/mcpack-fill-keys', fill);
  check(until(() => run('docker', ['exec', name, 'curl', '-sf', '-o', '/dev/null', 'http://169.254.169.254/keys.json']).status === 0), 'the stand-in answers');
  const as = (user: string): number | null => run('docker', ['exec', name, 'setpriv', `--reuid=${user}`, `--regid=${user}`, '--clear-groups', 'curl', '-sf', '-m', '5', '-o', '/dev/null', 'http://169.254.169.254/keys.json']).status;
  check(as('mcpack-agent') === 0, 'before the rule the agent\'s account reaches the address');
  shell(name, replaceOnce(pageBlock('**Close the metadata address to the agent.**'), 'sudo ', ''));
  check(as('mcpack-agent') !== 0 && as('mcpack-gate') === 0, "with the page's rule mcpack-agent is refused and mcpack-gate gets through");
  shell(name, '/usr/local/sbin/mcpack-fill-keys');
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
  shell0(node, 'mkdir -p /tmp/secret');
  for (const [file, text] of all(v)) ok(['exec', '-i', node, 'sh', '-c', `cat > /tmp/secret/${file}`], text);
  check(until(() => kubectl(['get', 'serviceaccount', 'default']).status === 0), 'the default service account exists');
  check(kubectl(['create', 'secret', 'generic', 'mcpack-keys', ...all(v).map(([file]) => `--from-file=/tmp/secret/${file}`)]).status === 0, 'the Secret is made');
  const page = replaceOnce(pageBlock('**The pod:**', 'yaml'), 'for name in keys.json billing-token;', `for name in keys.json ${CREDENTIALS.join(' ')};`).replaceAll('image: mcpack-gate-image', `image: ${image}\n      imagePullPolicy: Never`);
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
  const built = spawnSync('docker', ['build', '-t', IMAGE, '-f', join(context, 'test/harness/hosts/Dockerfile'), context], { stdio: 'inherit', env: { ...process.env, DOCKER_BUILDKIT: '1' } });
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
    run('docker', ['volume', 'rm', '-f', VOLUME]);
    for (const dir of created.dirs) rmSync(dir, { recursive: true, force: true });
  }
}
process.exit(code);
