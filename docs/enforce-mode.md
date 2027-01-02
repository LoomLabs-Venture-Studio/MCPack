# Enforce mode (v2.0)

Enforce mode is MCPack keeping its rules from the agent it serves. It works because the gate runs as an operating-system user the agent can't act as, from code and files the agent can't change. This page is how to set that up, what MCPack checks at every start, and what it can't check.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). The commands below were written against the repository's `separate-user` CI job, whose scripts (`test/harness/separate-user/setup-accounts.sh` and `install-fixture.sh`) create the accounts and the layout on a throwaway Linux runner. Parts that no one has run on a real machine yet are marked **unverified**.

> **Run enforce mode on Linux.** It [doesn't start on macOS](#platforms) in 2.0, and on WSL it is experimental.

## Choose a mode

| You give | Mode | What it does |
|---|---|---|
| `config.enforce` | **Enforce** | MCPack runs the separate-user check at startup and refuses to start if any check fails. It never falls back to watch mode. |
| nothing | **Watch** ([watch mode](watch-mode.md)) | The gate records what enforce mode would have refused or held, forwards the call, and blocks nothing on risk. |

There is no third setting. `config.mode` is gone: a configuration that names it is refused with

```
MCPack: config.mode is gone in 2.0: give config.enforce to enforce; without it, MCPack runs in watch mode. See docs/enforce-mode.md.
```

A same-user run (a laptop, the [example](walkthrough.md), a test through the public API) is watch mode. There is no option, environment variable or flag that enforces as the same user.

## What the check proves, and what it doesn't

The check reads what the machine says: user IDs, groups, file owners and modes, the process's own command line and environment, and the `sudo` and `doas` policy files. A rule can't be kept from an agent that can become the gate's user, change the gate's code, or read its files, so the check looks for each of those. What it can't see, you declare in `config.enforce.declaration`, and every statement must be `true`:

| Statement | What you commit to |
|---|---|
| `noAgentRunsAsGateUser` | No agent with a shell, nor code an agent controls, runs as the gate's user. |
| `agentCannotBecomeGateUser` | No account an agent runs as can become the gate's user or root: no grant beyond the launcher with no arguments, no administrator or container-runtime group, and on WSL no Windows account an agent uses. |
| `startedOnlyThroughLauncher` | The gate is started only through `launcher`. |
| `toolsCannotActAsGateUser` | No tool the gate serves lets an agent read or change the gate's files, or run code, as the gate's user. A proxy upstream and a build-mode handler run as that user, so a filesystem or shell tool served through the gate could otherwise reach the journal and the key file within the rulebook's rules. |
| `approvalsFromElsewhere` | Approvals come from another device, or an account no agent uses. |
| `noSecretReadableFromDisk` | No key or credential this gate uses can be read from a disk of this machine, or from an image, a snapshot or a backup of one: not in plain text, and not encrypted beside what decrypts it ([keys at rest](#keys-at-rest)). |
| `stdioServersTrustedAsGate` | Required when MCPack starts a tool server itself (a stdio upstream), one or more: you trust each like MCPack itself. It runs as the gate's user, so it could read every key and credential, approve calls and change the record. If you don't, use the server's HTTPS address or [give it its own user](#the-tool-server-as-its-own-user). |
| `windowsSideTrusted` | WSL only, and required there: every Windows account that can start processes in this distribution is trusted. Enforce mode on WSL is **experimental, not verified on a real machine**. |

Limits you should know before you rely on it:

- **The gate user's account is the boundary.** If an administrator can lie to the machine's own answers (a kernel that hides WSL's marks, a PID namespace that hides the starter, a tool that reports the wrong owner), the check believes the lie. The check is an audit of a correctly set-up machine. It isn't proof against someone with administrator rights, who by definition can do what the agent mustn't. Admins keep control through administrator rights, which the agent must not have.
- **Declared is the operator's word.** `declared` and `unreadable` are never shown as `pass`. They don't refuse a start on their own, because the `declaration` check, which must pass, covers them.
- **It checks the launch, not what the upstream does.** The upstream's tool pins check what it says, the `upstream` check checks what runs. A proxy upstream's start and its `initialize` and `tools/list` happen before the generation check and the pins can be judged (they need the running upstream), with its credentials. **An upstream whose start or discovery acts on something outside itself (a send, a write, a charge) isn't supported in enforce mode.** MCPack can't check this, as it can't check the tools themselves.
- **Give a stdio server you don't trust like the gate [its own user](#the-tool-server-as-its-own-user).** A gate of its own isn't enough: a server MCPack starts can read that gate's keys and change its journal. An upstream also sees every inner request of every caller of its gate.
- **Evidence files aren't yours to rotate by hand.** Don't rotate, move or replace evidence files by hand while MCPack runs. The file sink opens a newest file again when it finds it replaced under its name at its next write, but other changes by hand aren't promised to be noticed. In enforce mode the agent's user can't write there (it is in the private set, below).

## The reference layout

One machine, one gate user, one unprivileged account for the agent, and one grant. The table is the layout `install-fixture.sh` builds.

| Path | Owner and mode | Holds |
|---|---|---|
| `/usr/local/sbin/mcpack-gate-launcher` | root:root 0755 | The [launcher](#the-launcher) |
| `/opt/mcpack-node` | root, no group or other write | Node, from the official release archive |
| `/opt/mcpack-gate` | root, no group or other write | `gate.mjs`, `manifest.sha384`, and `node_modules` with `@llvs/mcpack` |
| `/opt/mcpack-upstream` | root, no group or other write | The proxy upstream's code |
| `/srv/mcpack-gate` | **root:root 0755** | The gate's `HOME` and working directory. Nothing private lives here. |
| `/srv/mcpack-gate/private` | **mcpack-gate 0700** | `journal/`, `manifest.json` |
| `/run/mcpack-keys` | **mcpack-gate 0700**, in memory | `keys.json`, the upstream's secret file ([keys at rest](#keys-at-rest)) |
| `/etc/sudoers.d/mcpack-gate` | root:root 0440 | The one grant |

**`/opt` and every directory above the gate's code must not be writable by group or others.** The `mode` check judges each directory on the way to a trusted path, so a writable `/opt` lets any local user swap `/opt/mcpack-gate` and is refused. A standard system has `/opt` at 0755 root; some images, CI runners for example, leave it writable. MCPack refuses that, by design: tighten it (`sudo chmod go-w /opt`) and check the others with `stat -c '%a %U:%G %n' / /opt /srv /usr /usr/local /usr/local/sbin`. The repository's `separate-user` CI job does this on its runner and names each directory it changes.

**Why `HOME` belongs to root.** Node looks for CommonJS code in `$HOME/.node_modules` and `$HOME/.node_libraries`, and MCPack judges both as code folders, present or not: every component of each path must be root's. If the gate's own `HOME` belonged to the gate's user, a tool running as that user (a proxy upstream does) could create `.node_modules` and the next start would load it. So `HOME` is root's, and everything private goes one level down, in a directory the gate user owns with no group or other access.

### Accounts

```sh
sudo useradd --system --user-group --home-dir /srv/mcpack-gate --no-create-home --shell /usr/sbin/nologin mcpack-gate
sudo useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin mcpack-agent
```

`mcpack-agent` stands for the account your MCP client runs as. Use your own unprivileged account if you have one: it must not be in an administrator group (`root`, `sudo`, `wheel`, `admin`) or in a container-runtime group (see [`privileges`](#the-checks)), and it must have no grant beyond the one below.

### Node, the code and the private directory

Node 22.13 or later, installed by root. Unpack the official release archive into a root-owned directory (a package-manager Node under `/usr` is fine too, if it is root's; then use its resolved path wherever `/opt/mcpack-node/bin/node` appears below):

```sh
sudo install -d -o root -g root -m 0755 /opt/mcpack-node /opt/mcpack-gate /opt/mcpack-upstream /srv/mcpack-gate
sudo tar -xJf node-v22.23.3-linux-x64.tar.xz -C /opt/mcpack-node --strip-components 1
sudo chown -R root:root /opt/mcpack-node
/opt/mcpack-node/bin/node --version
```

Install MCPack and its SDK peers as root, then make sure nothing is group- or other-writable. Until 2.0 is published, build a package from a checkout of this repository (`npm ci && npm run build && npm pack`) and install that file in place of `@llvs/mcpack`:

```sh
sudo /opt/mcpack-node/bin/node /opt/mcpack-node/lib/node_modules/npm/bin/npm-cli.js install --prefix /opt/mcpack-gate --omit=dev ./llvs-mcpack-1.1.1.tgz @modelcontextprotocol/server@^2.6.0 @modelcontextprotocol/client@^2.6.0
sudo chown -R root:root /opt/mcpack-gate
sudo chmod -R go-w /opt/mcpack-gate
```

(`npm install` run by root leaves root-owned files; the `chown` and `chmod` make it certain. Add `@modelcontextprotocol/node@^2.1.2` for an HTTP gate. The tarball's name carries `package.json`'s version, 1.1.1 until the release.) The upstream's own code goes under `/opt/mcpack-upstream` the same way. `pnpm` needs `--package-import-method=copy`, so no file is a hard link into a store another user owns. Yarn Plug'n'Play isn't supported in enforce mode (there is no `node_modules` tree to walk): use `nodeLinker: node-modules`.

The private directory, the directory in memory with the deployment keys, and the manifest:

```sh
sudo install -d -o mcpack-gate -g mcpack-gate -m 0700 /srv/mcpack-gate/private /run/mcpack-keys
sudo -u mcpack-gate /usr/bin/env -i PATH=/usr/bin:/bin HOME=/ /opt/mcpack-node/bin/node /opt/mcpack-gate/node_modules/@llvs/mcpack/dist/bin/mcpack.js keys init /run/mcpack-keys/keys.json
```

`keys init` prints the key IDs and never a key; the file is mode 600. **Copy it off the machine now:** `/run` is empty after a restart ([keys at rest](#keys-at-rest)). Write `/srv/mcpack-gate/private/manifest.json` as [the manifest](manifest.md) says (start with `"tools": []` and paste the pins the first refusal prints), then pin its hash where only root can change it:

```sh
sudo -u mcpack-gate /opt/mcpack-node/bin/node /opt/mcpack-gate/node_modules/@llvs/mcpack/dist/bin/mcpack.js manifest hash /srv/mcpack-gate/private/manifest.json | sudo tee /opt/mcpack-gate/manifest.sha384
```

### The launcher

`/usr/local/sbin/mcpack-gate-launcher`, root:root, mode 0755, in a root-owned directory. This is the reference launcher with this layout's Node path:

```sh
#!/bin/sh
# Run as mcpack-gate, with no arguments, by sudo or doas, or by a system service manager. Root-owned; so is everything it runs.
[ "$#" -eq 0 ] || exit 64
exec /usr/bin/env -i PATH=/opt/mcpack-node/bin:/usr/bin:/bin HOME=/srv/mcpack-gate /bin/sh -c '
umask 077
ulimit -c 0
cd /srv/mcpack-gate || exit 1
exec /usr/bin/env -u OLDPWD -u PWD -u SHLVL /opt/mcpack-node/bin/node --disable-sigusr1 /opt/mcpack-gate/gate.mjs'
```

```sh
sudo install -o root -g root -m 0755 mcpack-gate-launcher /usr/local/sbin/mcpack-gate-launcher
```

`--disable-sigusr1` stops another process of the gate's user from opening Node's debugger with `kill -USR1`, and so running code in the gate. It doesn't contain a hostile tool server: one that runs as the gate's user can still read the gate's files and memory ([its own user](#the-tool-server-as-its-own-user) does). Node has the option from 22.14.0 and 23.7.0; on an earlier Node (22.13.0 is MCPack's minimum) take it out of both the launcher and `launcher.command`, or Node won't start.

What it does: `env -i` drops whatever `sudo`, `doas` or a service manager passed (before any shell of the gate's reads a variable), and the final `env -u` removes the `PWD`, `OLDPWD` and `SHLVL` that `dash` and `bash` export after `cd`. It holds no secret. A caller's argument makes it exit 64.

Rules for a launcher of your own (the reference one follows them; the `sudo` check's judgement of your grant relies on them):

- **Drop the caller's environment (`env -i`), set `umask 077`, and `cd` to the gate's working directory.** Set `ulimit -c 0` too: it stops the kernel from writing a core file, but not from piping a dump to a collector ([keys at rest](#keys-at-rest)). The `sudo` check treats `CWD=*`, `closefrom_override`, `preserve_groups` and `umask=0777` in a grant as neutral because the reference launcher does these three things.
- **Start it directly.** `sudo`, `doas` or the service manager runs it through its `#!/bin/sh` line. **Never as `bash mcpack-gate-launcher`**: bash started that way runs the caller's `BASH_ENV` file before the launcher's `env -i`. A service file's `ExecStart` names the launcher itself.
- **`config.enforce.launcher.command` must not contain `--`.** Node never reports it, so a command naming it never matches and `launcher` fails at every start. The script's path is absolute, so `--` is never needed.
- **Write Node's options as `--name=value`.** Node rejects `--max-old-space-size 4096`, `--max-semi-space-size 16` and `--stack-size 900` (`bad option`, exit 9).

`mcpack-gate-launcher` execs Node, which is the gate. If the launcher didn't `exec`, the shell would stay as the gate's parent, and `ancestor_user` fails when an ancestor runs as the gate's user.

### The grant

One line in a root-owned file under `/etc/sudoers.d`, with `secure_path` in the same policy. Without it, `sudo` passes the caller's `PATH` and the `sudo` check fails:

```sh
printf 'Defaults secure_path="/usr/bin:/bin"\nmcpack-agent ALL=(mcpack-gate) NOPASSWD: /usr/local/sbin/mcpack-gate-launcher ""\n' > mcpack-gate.sudoers
sudo /usr/sbin/visudo -cf mcpack-gate.sudoers
sudo install -o root -g root -m 0440 mcpack-gate.sudoers /etc/sudoers.d/mcpack-gate
```

`visudo -cf` prints `mcpack-gate.sudoers: parsed OK`. The empty `""` is `sudo`'s way of allowing no arguments. A `Defaults:mcpack-agent secure_path=…` line also passes the check and leaves other users' `sudo` `PATH` alone; the line above is the one the CI job installs.

The agent's stdio client starts the gate as

```sh
sudo -n -u mcpack-gate /usr/local/sbin/mcpack-gate-launcher
```

`doas` form: `permit nopass mcpack-agent as mcpack-gate cmd /usr/local/sbin/mcpack-gate-launcher args` (bare `args` allows no argument). An HTTP gate starts the same launcher from a root-owned service file that sets the gate's user ([below](#a-service-manager)).

### The gate

`/opt/mcpack-gate/gate.mjs`, root-owned. A proxy gate with one stdio upstream, its credential in a secret file. That upstream runs as the gate's user and can read its keys; to keep a tool server away from them, [give it its own user](#the-tool-server-as-its-own-user):

```js
import { readFileSync } from 'node:fs';
import { createMCPackProxy, fileKeyProvider } from '@llvs/mcpack';

const priv = '/srv/mcpack-gate/private';
const keys = '/run/mcpack-keys';  // in memory
const { handle, serveStdio } = await createMCPackProxy({
  roles: { agent: { tools: ['billing.lookup_invoice', 'billing.issue_refund'] }, finance: { tools: [] } },
  defaultRole: 'agent',
  upstreams: [{
    id: 'billing',
    transport: 'stdio',
    command: '/opt/mcpack-node/bin/node',
    args: ['/opt/mcpack-upstream/server.js'],
    secretFiles: { BILLING_TOKEN: `${keys}/billing-token` },
  }],
  manifest: { file: `${priv}/manifest.json`, hash: readFileSync('/opt/mcpack-gate/manifest.sha384', 'utf8').trim() },
  keys: fileKeyProvider({ path: `${keys}/keys.json` }),
  journal: { dir: `${priv}/journal` },
  enforce: {
    launcher: {
      wrapper: '/usr/local/sbin/mcpack-gate-launcher',
      cwd: '/srv/mcpack-gate',
      command: ['/opt/mcpack-node/bin/node', '--disable-sigusr1', '/opt/mcpack-gate/gate.mjs'],
      env: { PATH: '/opt/mcpack-node/bin:/usr/bin:/bin', HOME: '/srv/mcpack-gate' },
    },
    upstreamCode: ['/opt/mcpack-upstream'],
    declaration: {
      noAgentRunsAsGateUser: true,
      agentCannotBecomeGateUser: true,
      startedOnlyThroughLauncher: true,
      toolsCannotActAsGateUser: true,
      approvalsFromElsewhere: true,
      noSecretReadableFromDisk: true,
      // This gate starts `billing` itself, as the gate's own user: you trust that server like MCPack.
      stdioServersTrustedAsGate: true,
    },
  },
});

// The agent closing its side ends stdin; a client that stops waiting sends SIGTERM. Either way, shut down once and exit.
let stopping;
function stop() {
  stopping ??= handle.destroy().then(() => process.exit(0));
}
process.stdin.once('end', stop);
process.on('SIGTERM', stop);

await serveStdio();
```

Give every copy of a deployment the same spelling of `journal.dir`. The default evidence sink's directory and `destination` come from `journal.dir` resolved with `path.resolve`, not `realpath`, so a symlinked or `..`-spelled path is a different fingerprint, and the second copy is refused. If `journal.dir` has a `..` in it, `owner` and `mode` judge both places: the path as given, and the resolved one, where the journal is.

Write the upstream's credential as a file the gate user owns, with no group or other access, in the directory in memory, and name it in `secretFiles` ([below](#a-proxy-upstreams-credentials)):

```sh
sudo -u mcpack-gate sh -c 'umask 077 && cat > /run/mcpack-keys/billing-token'
```

(Type or paste the credential, press Enter, then Ctrl-D. The file is the gate user's, mode 0600.)

### Check it, then start it

Before the first start, [`mcpack enforce check`](#mcpack-enforce-check) judges the files and accounts the gate user depends on. Run it as the gate's user:

```sh
sudo -u mcpack-gate /usr/bin/env -i PATH=/usr/bin:/bin HOME=/ /opt/mcpack-node/bin/node /opt/mcpack-gate/node_modules/@llvs/mcpack/dist/bin/mcpack.js enforce check --journal /srv/mcpack-gate/private/journal --keys /run/mcpack-keys/keys.json --manifest /srv/mcpack-gate/private/manifest.json --secret /run/mcpack-keys/billing-token --wrapper /usr/local/sbin/mcpack-gate-launcher --script /opt/mcpack-gate/gate.mjs --upstream-code /opt/mcpack-upstream
```

Then start the gate once the way the agent's client will, with its input closed so it exits after the startup line:

```sh
sudo -u mcpack-agent sudo -n -u mcpack-gate /usr/local/sbin/mcpack-gate-launcher < /dev/null
```

On stderr you should see the `enforce mode: the separate-OS-user check passed` line ([below](#what-startup-prints)). The gate runs all the checks itself at every start.

<a id="the-eleven-checks"></a>

## The checks

The check runs at startup in every mode of serving, right after the configuration is snapshotted and before anything starts or any credential is read. It runs when `config.enforce` is given, and also, as a report, for any deployment that names a rulebook, a manifest or a risk engine ([watch mode](watch-mode.md#the-report-in-watch)). In enforce mode a failed check refuses the start. The IDs run in this order, and `metrics().copy.enforcement.failed` lists failures in it. The set is open: a reader ignores an ID it doesn't know.

**Statuses.**

| Status | Meaning |
|---|---|
| `pass` | MCPack saw what it needs, and it was right. |
| `fail` | Something is wrong, or MCPack can't judge a line it read (a `sudoers` line it doesn't understand), or, for all checks but two, it couldn't see. It refuses an enforce start. |
| `declared` | Only your declaration can answer it: an administrator's grant, WSL's Windows side, a declared program, where a key in memory came from. It doesn't refuse. |
| `unreadable` | MCPack couldn't see, and **only** `sudo` and `ancestor_user` may say so. It doesn't refuse: `agentCannotBecomeGateUser` and `noAgentRunsAsGateUser` cover them. |

Every other check fails closed. A file that may legitimately not exist and doesn't (`/etc/doas.conf`, `/etc/nsswitch.conf`, `/etc/sudoers`, an `@includedir` directory) is read as absent, not `unreadable`.

| ID | It fails when | `declared` or `unreadable` |
|---|---|---|
| `root` | A real, effective, saved or file-system user ID is 0, or they differ (a set-user-ID start), or one can't be read | |
| `privileges` | The gate's user is in an administrator group (`root`, `sudo`, `wheel`, `admin`, or group ID 0; also the saved group ID on Linux) or in a [container-runtime or virtual-machine group](#groups-privileges-refuses), or any of `CapEff`, `CapPrm` or `CapAmb` is non-zero (Linux), or a group or the capability sets can't be read | |
| `ancestor_user` | Any ancestor process, from the parent to PID 1, runs as the gate's user: a stdio client of that user, a launcher that doesn't `exec`, the gate user's shell or user-level service manager | `unreadable` when `/proc` is mounted `hidepid` and hides an ancestor's IDs |
| `owner` | A private path isn't the gate user's, or a trusted path (or a component above one) isn't root's; a private leaf is a link; a key, credential or CA file isn't a regular file; a code-tree link leads out of the trusted roots; a private path is inside a code tree; a path or listing can't be read; on WSL a path is on Windows storage (`9p`, `drvfs`); the code trees hold more than 100,000 entries | |
| `mode` | A private path has any group or other access (the journal's directories must be exactly 0700); a trusted path or component is writable by group or others (the sticky `/tmp` too, except above a secret file a sticky directory of root's in memory); on macOS an ACL gives another user a right on a private path or a write-class right on a trusted one | |
| `secrets` | A key or credential the configuration names is on a disk, isn't there, or can't be judged; `config.keys` holds the keys themselves; a name in `launcher.env` looks like a credential ([keys at rest](#keys-at-rest)) | `declared` whenever the deployment has a key or credential, and none failed |
| `launcher` | `config.enforce` isn't given; the working directory isn't `launcher.cwd`; the command line differs from `launcher.command`; a Node option isn't on the [allow-list](#nodes-option-allow-list); the environment isn't exactly `launcher.env`; the script isn't an absolute path of a regular file | |
| `upstream` | A proxy deployment without `upstreamCode` (a [remote tool server](#a-remote-tool-server) needs none), or an upstream whose launch MCPack can't verify ([below](#a-proxy-upstreams-launch)) | `declared` when an upstream runs a [declared program](#declared-programs) or is a [remote tool server](#a-remote-tool-server), and none failed |
| `sudo` | A grant lets another user run anything but `launcher.wrapper` with no arguments and none of the caller's environment as the gate's user; a launcher grant has no applicable `secure_path`; a line can't be judged ([the reader](#the-sudo-and-doas-reader)) | `declared`: a run-as list `ALL` or root, or `doas` `as root` (an administrator's right). `unreadable`: a file that exists and can't be read (the gate usually can't read `/etc/sudoers`, mode 0440 root), or a `sudoers:` source other than `files` |
| `wsl` | The machine is WSL (a kernel release or `/proc/version` naming `WSL` or `microsoft`, a `WSLInterop` entry in `binfmt_misc`, or `/run/WSL`) and `windowsSideTrusted` isn't `true`; `/proc` can't be read | `declared`: WSL with `windowsSideTrusted` |
| `developer_approver` | `config.developerApprover` is set. The option is inert in 2.0: enforce refuses to start with it, and a watch copy makes no holds, so it approves nothing. It is kept for 2.1's same-user work | |
| `declaration` | `config.enforce` isn't given, or a required statement isn't `true`; `stdioServersTrustedAsGate` is required when MCPack starts a tool server itself | |

Enforce mode on WSL is **experimental, not verified on a real machine** ([Platforms](#platforms)). `wsl` is `pass` on macOS. Native Windows is refused before any check runs. A gate reparented to PID 1 (or a subreaper) shows no starter, and one in a PID namespace sees only that namespace: the declaration covers both.

### What each failure says

The detail is fixed text. Operator paths are display-escaped, and no secret or environment value is in one.

| ID | Detail |
|---|---|
| `root` | `the gate runs as root` / `the gate's real, effective, saved and file-system users differ` / `the gate's user IDs can't be read` |
| `privileges` | `the gate's user is in group "<group>"` / `the gate has capabilities (<set>)` / `the gate's groups can't be read` / `/proc/self/status can't be read` |
| `ancestor_user` | `process <pid> ("<name>"), an ancestor, runs as the gate's user <uid>; start the gate through the launcher, which must exec Node` / `the gate's ancestors changed during each of <n> walks (a process vanished mid-walk)` / `process <pid>, an ancestor, can't be read` / `the gate's user IDs can't be read` / `process <pid>, an ancestor, hides its user IDs (/proc is mounted hidepid); config.enforce.declaration.noAgentRunsAsGateUser covers it` |
| `owner` | `<path> belongs to user <uid>, not root` (or `not user <uid>`) / `<path> is a symbolic link` / `<component> belongs to user <uid>` / `<link> in the code tree leads outside it` / `<path> is on Windows storage` / `<path> can't be examined (<code>)` / `the code trees have more than 100,000 entries` |
| `mode` | `<path> has mode <octal>; it must have no group or other access` / `<component> is writable by group or others` / `<path> has an ACL entry allowing another user or group` / `the ACLs of <path> can't be listed` |
| `secrets` | `the key file <path> is on a disk in plain text: keep it only in memory, or give config.keys a KeyProvider` / `upstream "<id>": the secret file for <NAME> (<path>) is on a disk in plain text: keep it only in memory` (`secret file <n>` for a header; `the secret file <path> is on a disk …` for a file `mcpack enforce check --secret` names) / `config.keys holds the keys themselves: give a KeyProvider that fetches them, or fileKeyProvider with a file in memory` / `config.enforce.launcher.env names <NAME>, which looks like a credential, in plain text in the launcher: give a tool server's in secretFiles, and your own through a KeyProvider` / `<path> isn't there: a file in memory is gone after a restart, so put it back first` / `<path>: MCPack can't tell on this system whether a file is in memory` / `<path>: MCPack was refused permission to ask whether a file is in memory`. The first finding, then `(and <n> more)` |
| `launcher` | `config.enforce isn't given` / `the working directory isn't config.enforce.launcher.cwd` / `the command line differs from config.enforce.launcher.command at element <n>` / `Node option <option> isn't on the allow-list` / `the environment has <n> names config.enforce.launcher.env doesn't list` / `…lacks <n> names …lists` / `the environment has <n> values that differ` / `the script isn't an absolute path of a regular file` |
| `upstream` | `config.enforce.upstreamCode isn't given; a proxy deployment needs it in enforce mode` / `upstream "<id>": its command <command> isn't an absolute path` / `upstream "<id>" runs <command>, which isn't Node or a native executable inside config.enforce.upstreamCode` / `…, which isn't an executable for this machine (<wanted>)` / `…, which config.enforce.upstreamCode doesn't name itself` / `…, an interpreter, launcher or process wrapper MCPack refuses in enforce mode` / `upstream "<id>": Node option <option> isn't on the allow-list` / `upstream "<id>": its entry point <path> isn't inside config.enforce.upstreamCode` / `upstream "<id>": its argument <path> belongs to user <uid>` / `upstream "<id>": args[<n>] (<path>) would be created in <dir>, which belongs to user <uid>: use a folder owned by the gate's user that no one else can write to` / `upstream "<id>": env names <NAME>, a launch-sensitive variable` / `upstream "<id>": <path> can't be examined (<code>)` / `upstream "<id>": config.enforce.declaredPrograms names <program>, which doesn't lead to its command <command>` |
| `sudo` | `<file>:<line> lets another user run something other than the launcher with no arguments as the gate's user` / `<file>:<line> can't be judged` / `<file>:<line> includes <path>, which doesn't exist` / `<file>:<line> grants an administrator's right` (`declared`) / `<path> can't be read` (`unreadable`) / `/etc/nsswitch.conf:<line> names a sudoers source other than files` (`unreadable`) / `/etc/sudo.conf:<line> names a sudo policy other than /etc/sudoers` (`unreadable`) / `/etc/sudo.conf:<line> developer_mode lets sudo load plugins root doesn't own` |
| `wsl` | `this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true` / `/proc can't be read` / `/run/WSL can't be examined` |
| `developer_approver` | `config.developerApprover is set; the developer approver is a same-user convenience` |
| `declaration` | `config.enforce isn't given` / `not every statement of config.enforce.declaration is true` / `config.enforce.declaration.noSecretReadableFromDisk isn't true: say that no key or credential of this gate can be read from a disk` / `config.enforce.declaration.stdioServersTrustedAsGate isn't true, and MCPack would start tool server "<id>" as the gate's own user: it could read every key and credential, approve calls and change the record. Give the server's HTTPS address instead, run it under its own user, or set the statement if you trust it like MCPack itself` |

**When an upstream's argument names a path that doesn't exist yet,** MCPack judges the [nearest existing directory](#a-proxy-upstreams-launch), and a failure found there, or in a directory or link above it, names the argument. `upstream` has its own text, in the table. `owner` and `mode` add this after their `belongs to user`, `is writable by group or others` and `has an ACL entry` texts:

`; upstream "<id>" args[<n>] (<path>) would be created below it: use a folder owned by the gate's user that no one else can write to`

For example: `/tmp is writable by group or others; upstream "files" args[2] (/tmp/out.json) would be created below it: use a folder owned by the gate's user that no one else can write to`. `<n>` is the argument's place in `upstreams[].args`, from 0; a Node upstream's options and entry point count. `<path>` is the path judged. Each check reports only its first failure, so when the same directory fails first for another reason (it is the working directory, say), the text doesn't name the argument.

**Argument text that may hold a secret isn't shown.** An argument is shown as a path only when, as configured, it starts with `/` and holds neither `:` nor `=`. For any other one (a `:` list, an option, `NAME=value`, a word, a relative path):

- `args[<n>] (<path>)` in the texts above is `args[<n>]` alone: `/tmp is writable by group or others; upstream "files" args[2] would be created below it: …`.
- `upstream`'s `its argument <path> belongs to user <uid>` gives `args[<n>]` for `<path>` when the path doesn't exist, and `<path> can't be examined (<code>)` gives it whenever the path came from such an argument.

A refused Node option, in `launcher` and `upstream`, is shown by its name, never its value: `--name=…`, `--name …` when the value is the next element, `-x…` for a short option with more characters after its letter. The name is `--` and the ASCII letters, digits, `-` and `_` after it; anything else that follows is `…` (`--token:x` gives `--token…`).

`owner`'s `<path> can't be examined (in the trusted set)`, for a missing path under a folder of the gate's user inside a code tree, is `upstream "<id>": args[<n>] can't be examined (in the trusted set)` for such an argument.

A Node upstream's entry point that holds `:` or `=` (a stray `NAME=value` that Node reads as the script) is `args[<n>]` in `<path> can't be examined (<code>)`.

**What is still shown:** a secret inside a plain path (`/srv/<token>/x`), a path that exists, whatever argument named it, or that appears or vanishes while the check runs, a refused option's name (a secret run together with it, `--tokenabc123`, is part of the name), the command, and any other entry point. An upstream's own error output also goes to the gate's stderr unchanged ([stderr is inherited](proxy.md#how-the-upstream-runs)), so a program that prints its arguments (`node: bad option: --api=…`) can still show a secret. So don't put a secret in an argument at all: put it in a file and name it in [`secretFiles`](#a-proxy-upstreams-credentials), which gives it to the upstream as an environment variable.

### Groups `privileges` refuses

Besides the administrator groups (`root`, `sudo`, `wheel`, `admin`, or group ID 0), the gate's user must be in none of these, compared without regard to case. Each lets a member control a daemon or device that runs code as root, or start a guest that mounts the host:

`docker`, `dockerroot`, `podman`, `containerd`, `lxd`, `incus`, `incus-admin`, `microk8s`, `libvirt`, `libvirtd`, `kvm`, `vboxusers`.

The list only grows. The agent's account must stay out of all of them too: `agentCannotBecomeGateUser` says no administrator or container-runtime group.

### Node's option allow-list

The gate's own `launcher.command`, and a Node upstream's command, may give Node only these options before the script. Any other option is refused, in either spelling (`--x v`, `--x=v`) and as a short flag:

`--enable-source-maps`, `--no-warnings`, `--no-deprecation`, `--trace-warnings`, `--trace-uncaught`, `--disable-warning=<code>`, `--max-old-space-size=<n>`, `--max-semi-space-size=<n>`, `--stack-size=<n>`, `--unhandled-rejections=<mode>`, `--title=<text>`, `--disable-sigusr1` (only where Node has it: 22.14.0 and later in the 22 line, 23.7.0 and later; elsewhere it is refused, and the check says so), and `--`, which ends them.

So `--require`, `--import`, `--loader`, `-e`, `-p`, the REPL, `--env-file`, `--test`, `--run`, `--openssl-config`, `--snapshot-blob`, `--experimental-sea-config`, the inspector and Node's underscore spelling and negations are refused. The list only grows.

`--disable-sigusr1` closes one way in: another process of the same user can otherwise make a running Node open its debugger with a signal, and run code in it. It doesn't contain a hostile tool server, which can still read what its user can read. A Node upstream that runs a different Node from the gate's is judged by the gate's version; if the option is on the list but that Node doesn't have it, the upstream fails to start.

### Launch-sensitive names

A name that starts `NODE_`, `LD_`, `DYLD_`, `npm_` or `BASH_FUNC_`, or is one of `PATH`, `HOME`, `TMPDIR`, `ENV`, `BASH_ENV`, `IFS`, `CDPATH`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `GCONV_PATH`, `LOCPATH`, `NLSPATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `OPENSSL_CONF`, `OPENSSL_MODULES`. `npm_` matches in any letter case (`NPM_CONFIG_PREFIX` and `Npm_config_x` are launch-sensitive too, because npm reads its variables that way); the other prefixes match as written. A `sudo` or `doas` grant never keeps one (`env_keep`, `setenv`, `keepenv`). `launcher.env` names only `PATH` and `HOME`, which it must set, and `upstreams[].env` only `HOME`. `secretFiles` names none. The list only grows.

## Keys at rest

**In enforce mode every key and credential MCPack reads comes from a file that is only in memory, or from a `KeyProvider` of your own.** Someone who gets the disk, an image, a snapshot of the disk or a backup then finds no key on it. The `secrets` check refuses the start for:

- keys written as fields of `config.keys`, or given through `configKeyProvider`: they are in the configuration;
- `fileKeyProvider`, a `secretFiles` or a `secretHeaders` file on a disk. A plain file on an encrypted disk counts: while the machine runs, a copy or a backup of it is in plain text;
- a name in `launcher.env` that MCPack knows as a credential's, because the launcher holds its value in plain text. That is one of the whole names [proxy mode lists](proxy.md#the-entry), or a name ending in `key`, `token`, `secret`, `password` or `signature` (letter case, a leading `x-` or `x_`, and `-`, `_` and `.` aside). `PWD` is excepted, because a shell sets it. A harmless name such as `KMS_KEY` is refused too. `MYSQL_PWD`, `DB_PASS` and `GITHUB_PAT` pass although they hold a credential: `noSecretReadableFromDisk` covers them.

No setting turns this off. Watch mode keeps plain files: its line only says what enforce mode would refuse.

**What counts as memory:** `tmpfs` and `ramfs`, as Linux reports them. A link is judged at what it leads to, and a file mounted from a disk into a memory directory is on the disk. On a system where MCPack can't tell, macOS included, a file is refused. MCPack asks twice: by path before anything is read or started, and on the open file when its own reader reads it while the gate starts, also when a `KeyProvider` of yours calls `fileKeyProvider` then.

**The place: `/run/mcpack-keys`.** `/run` is in memory on Linux distributions with systemd. The directory is the gate user's alone:

```sh
sudo install -d -o mcpack-gate -g mcpack-gate -m 0700 /run/mcpack-keys
```

**For a test: `/dev/shm`.** On most Linux systems it is in memory, and every user can write there. It is sticky: only a file's owner or root can rename or remove the file. So `mode` accepts such a directory above a key or credential file, if it is root's, in memory and sticky; above anything else (the journal, the manifest, `config.enforce.paths`) it still fails. The files need a directory of their own in it, the gate user's alone; a file directly in `/dev/shm` is refused:

```sh
sudo -u mcpack-gate mkdir -m 0700 /dev/shm/mcpack-keys
```

Another user can take that name first. Then this command fails, and a start that uses the name is refused: take another name. Every user can also fill `/dev/shm`. So use `/run/mcpack-keys` for a real deployment.

**`/run/mcpack-keys` is empty after every restart of the machine,** and the gate doesn't start until the directory and its files are back (`owner` and `mode` say they can't examine the path, and `secrets` says why: `<path> isn't there: …`). So keep a copy of `keys.json` and of each credential off the machine, in a password manager for example. To put a file back, make the directory again, then paste the file, press Enter, then Ctrl-D:

```sh
sudo -u mcpack-gate sh -c 'umask 077 && cat > /run/mcpack-keys/keys.json'
```

Interrupted, it leaves an empty file: paste again. Without a copy a lost `keys.json` can't be made again: what the journal holds sealed stays closed, and the deployment needs a new journal.

**What you state.** MCPack sees that the system reports a memory file system, not where the file came from. So `secrets` is `declared`, never `pass`, and `noSecretReadableFromDisk` is your word for the rest: where you keep the copies on this machine, what a `KeyProvider` or your own code reads (also through `fileKeyProvider`, when that is not seen: a provider that read the file before the start or keeps what it read, one that reads it in a worker thread or outside the start's own calls, and a second installed copy of the package), a credential MCPack doesn't recognise (in an upstream's `args`, in a webhook's address, in a variable whose name MCPack doesn't know), and a tool server's own copy of its credential on this machine. A file that is encrypted beside what decrypts it doesn't count as safe.

**What it doesn't do.** It doesn't keep a key from root, from the gate's own user (and so from a tool server MCPack starts), or from whoever can read the running machine's memory.

**Swap and core dumps.** Memory can also reach a disk through swap or a core dump. At each start in enforce mode on Linux, MCPack warns on the operator's log when the machine has swap, when the gate's soft core limit isn't 0, or when `/proc/sys/kernel/core_pattern` starts with `|` (the kernel pipes dumps to a program) or `@` (newer kernels: it sends them to a socket):

`MCPack: warning: keys in memory could reach this machine's disk: it has swap and the gate may leave a core dump. See docs/enforce-mode.md.`

It names only the reason it found, and never refuses: it can't tell encrypted swap from plain. Swap kept in memory (zram) counts as swap too. A container reads its host's swap, so the line can come from the host. Where `/proc` can't be read, nothing is said. The reference [launcher](#the-launcher) sets `ulimit -c 0`, which the servers the gate starts inherit. That stops the kernel from writing a core file. It doesn't stop a collector the kernel pipes or sends dumps to, which gets the memory whatever the limit:

- **apport** (stock Ubuntu) stores it, limit or not. Turn it off with `sudo systemctl disable --now apport`.
- **systemd-coredump** stores no memory at limit 0, but still writes the crashed process's environment to the journal, and that is where a server MCPack starts has its credential.

So MCPack warns for any pipe or socket, whatever reads it. Not tried on a real host: turning apport off, and systemd-coredump (this rests on its source).

**Moving a deployment that has its keys on a disk:** put the files in memory, change the paths, add the statement, raise `deployment.generation` once, and start. With the same keys and credentials nothing that waits for approval ends. Then delete the old files. Old backups still hold them, so change the keys and credentials too, at a time when nothing waits.

### A server with a security chip

On Linux with **systemd 250 or later and a TPM 2.0 chip** (a virtual one counts) the machine can keep your keys encrypted on the disk and open them into memory at each boot. Only that chip opens them. A small service does it, before the gate starts.

**Make each file once, in a root shell** (`sudo -i`). The chip's libraries must be installed: `libtss2` (`esys`, `mu`, `rc` and `tcti-device`), which a stock image may not have. `/etc/credstore.encrypted` holds the encrypted files:

```sh
install -d -m 0700 /etc/credstore.encrypted
```

Each block in parentheses stops at its first failure, so a failed step never replaces a good encrypted file.

**The keys file.** `keys init` makes it in a directory in memory. These commands are for the first time only: run again, `keys init` makes new keys.

```sh
d=$(mktemp -d -p /dev/shm)
(
set -eu
/opt/mcpack-node/bin/node /opt/mcpack-gate/node_modules/@llvs/mcpack/dist/bin/mcpack.js keys init "${d:?}/keys.json"
)
```

Copy `$d/keys.json` off the machine (to your password manager): without that copy, a lost chip loses the keys. Then encrypt it:

```sh
(
set -eu
test -s "${d:?}/keys.json"
systemd-creds encrypt --with-key=tpm2 --tpm2-pcrs= --name=keys.json "$d/keys.json" /etc/credstore.encrypted/mcpack.keys.json
rm -r "$d"
)
```

**Each credential.** The same for each credential the gate reads, here the tool server's (`tool-token`). It takes what you type or paste, then Enter and Ctrl-D, so keep your off-machine copy of that.

```sh
(
set -eu
d=$(mktemp -d -p /dev/shm)
(umask 077 && cat > "$d/tool-token")
test -s "$d/tool-token"
systemd-creds encrypt --with-key=tpm2 --tpm2-pcrs= --name=tool-token "$d/tool-token" /etc/credstore.encrypted/mcpack.tool-token
rm -r "$d"
)
```

**Name only `--with-key=tpm2`.** The default, `auto`, can quietly use a key file on the same disk (`/var/lib/systemd/credential.secret`) when it finds no chip, and then whoever takes the disk can open the files. MCPack can't see that. `tpm2` fails instead.

**`--tpm2-pcrs=` binds the files to the chip alone.** By default they are also tied to the Secure Boot state (PCR 7), and after an update of it they don't open. Bound to the chip alone they still do, and another chip still can't open them. This was tried with a virtual chip, not a real one.

**Bound to the chip alone, whoever has the whole machine and can start another system on it may be able to open them.** This wasn't tried. A disk password stops reading the files from the disk, but then a restart waits for someone to type it. A firmware password can stop the machine starting another system. Binding to PCR 7 as well helps when Secure Boot is turned off or its keys are changed, not necessarily against another system signed under the same keys, and after an update of the Secure Boot state the files don't open and have to be made again.

**The service.** One `LoadCredentialEncrypted=` line and one name after `ExecStart=` for each file:

```ini
# /etc/systemd/system/mcpack-keys.service (root:root 0644)
[Unit]
Description=MCPack's keys, opened into memory

[Service]
Type=oneshot
RemainAfterExit=yes
User=mcpack-gate
Group=mcpack-gate
UMask=0077
RuntimeDirectory=mcpack-keys
RuntimeDirectoryMode=0700
LoadCredentialEncrypted=keys.json:/etc/credstore.encrypted/mcpack.keys.json
LoadCredentialEncrypted=tool-token:/etc/credstore.encrypted/mcpack.tool-token
ExecStart=/usr/bin/install -m 0600 %d/keys.json %d/tool-token %t/mcpack-keys/

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now mcpack-keys
```

The service makes `/run/mcpack-keys` (the gate user's, mode 0700) and copies the files into it, mode 0600. The gate names them there, as above. The copy is needed: systemd's own files are root's, and MCPack's `owner` and `mode` checks refuse them. **Stopping the service removes the directory,** with everything in it, so put no file there by hand.

**The gate doesn't wait for the service by itself.** A gate with [its own service](#a-service-manager) adds these lines, so that it starts after the keys, at boot too, and restarts when they are restarted:

```ini
[Unit]
Requires=mcpack-keys.service
After=mcpack-keys.service
```

**When the gate doesn't come back by itself:**

| Event | What happens | What helps |
|---|---|---|
| The machine restarts, and a person holds the keys | The gate and every tool behind it are down until they come, also at night | A security chip, as here |
| A client starts the gate before the keys are there | The start is refused; MCPack doesn't try again | The client starts it again. A gate with its own service waits, with `Requires=` and `After=` |

**Changing and losing keys.** Keep every change in memory, and keep the off-machine copy up to date:

- **The same values, in another place:** raise `deployment.generation` once. No hold or plan ends.
- **What unlocks them** (another chip): **don't run `keys init` again, because it makes new keys.** In a root shell, only encrypt again, from the files in memory, which stay. This replaces the old encrypted files. No new generation and no restart of a running gate. Each file is read as `mcpack-gate`, never as root, because a tool server MCPack starts could put a link there to a file only root may read.

  ```sh
  (
  set -eu
  d=$(mktemp -d -p /dev/shm)
  sudo -u mcpack-gate cat /run/mcpack-keys/keys.json > "$d/keys.json"
  /opt/mcpack-node/bin/node -e 'if(!JSON.parse(require("fs").readFileSync(0)).principal)process.exit(1)' < "$d/keys.json"
  sudo -u mcpack-gate cat /run/mcpack-keys/tool-token > "$d/tool-token"
  test -s "$d/tool-token"
  systemd-creds encrypt --with-key=tpm2 --tpm2-pcrs= --name=keys.json "$d/keys.json" /etc/credstore.encrypted/mcpack.keys.json
  systemd-creds encrypt --with-key=tpm2 --tpm2-pcrs= --name=tool-token "$d/tool-token" /etc/credstore.encrypted/mcpack.tool-token
  rm -r "$d"
  )
  ```

- **A credential:** raise the generation, encrypt the new value, then `sudo systemctl restart mcpack-keys`. It ends what waits for that server, and nothing else. A copy that is already running keeps the old value until it exits.
- **MCPack's own keys:** raise the generation. In a root shell, read the file as `mcpack-gate` into a private directory in memory and edit it there. Use `vim -n -i NONE` or `nano`, because a plain `vim` keeps what you copy in `/root/.viminfo`, on the disk. The rules of [the journal](journal.md#switching-keys-or-the-hash-method) stay: a new content key closes waiting holds.

  ```sh
  d=$(mktemp -d -p /dev/shm)
  (
  set -eu
  sudo -u mcpack-gate cat /run/mcpack-keys/keys.json > "${d:?}/keys.json"
  vim -n -i NONE "$d/keys.json"
  )
  ```

  Copy the new file off the machine, and keep the old copy until a gate has started on the new keys. Then encrypt it and restart the service:

  ```sh
  (
  set -eu
  /opt/mcpack-node/bin/node -e 'if(!JSON.parse(require("fs").readFileSync(0)).principal)process.exit(1)' < "${d:?}/keys.json"
  systemd-creds encrypt --with-key=tpm2 --tpm2-pcrs= --name=keys.json "$d/keys.json" /etc/credstore.encrypted/mcpack.keys.json
  rm -r "$d"
  systemctl restart mcpack-keys
  )
  ```

- **Lost:** with a dead chip the encrypted files are useless. The off-machine copy brings everything back. Without it, held requests can't be opened and the journal can't go on: the deployment needs a new one.

The repository's `separate-user` CI job runs this service and these commands on Ubuntu 24.04, with one change: the runner has no chip, so it uses `--with-key=host`. That protects nothing against someone who has the disk. **A real chip hasn't been tried.**

### Other kinds of server

The service above needs a chip. Each section here says what unlocks the keys on another kind of server, what someone with its disk then gets, the commands, and what is empty after a restart. All of them build on [the reference layout](#the-reference-layout): the accounts, the code, the launcher and the grant stay as they are. Only the way the files get into memory changes. `billing-token` stands for each credential your gate reads. **Read this first part, then your section.**

**Paste each block whole, in a root shell** (`sudo -i`). It stops at the first step that fails, and prints `done` only when everything in it worked. Without `done`, don't go on.

**Make the files, once.** They lie in `/run/mcpack-new`, in memory, where only root can look. Type or paste the credential, then Enter and Ctrl-D:

```sh
( set -eu; umask 077; [ "$(stat -f -c %T /run)" = tmpfs ]
mkdir -p /run/mcpack-new; cd /run/mcpack-new
/opt/mcpack-node/bin/node /opt/mcpack-gate/node_modules/@llvs/mcpack/dist/bin/mcpack.js keys init keys.json
cat > billing-token; [ -s billing-token ]
echo done )
```

**A gate that already has its keys keeps them:** put `sudo -u mcpack-gate cat /run/mcpack-keys/keys.json > keys.json` in place of the `keys init` line.

**Copy both off the machine now,** to your password manager. Remove `/run/mcpack-new` only when a gate has started on the files (`rm -r /run/mcpack-new`).

**The script that hands them out.** Each account writes its own files, so root never follows a link one of them made:

```sh
#!/bin/sh
# /usr/local/sbin/mcpack-hand-out (root:root 0755). Run as root: gives the files in /run/mcpack-new to their readers.
set -eu
put() {
  [ -s "/run/mcpack-new/$2" ] || { echo "there is no $2 in /run/mcpack-new" >&2; exit 1; }
  install -d -o "$1" -g "$1" -m 0700 "${3%/*}"
  setsid -w setpriv --reuid="$1" --regid="$1" --clear-groups sh -c 'umask 077 && cat > "$0"' "$3" < "/run/mcpack-new/$2"
}
put mcpack-gate keys.json /run/mcpack-keys/keys.json
put mcpack-gate billing-token /run/mcpack-keys/billing-token
```

**To change a credential or a key later,** bring all the files back into `/run/mcpack-new`, from where your section keeps them. **Never run `keys init` for that: it makes new keys,** and what is sealed under the old ones can't be opened any more. Change the one file there, with `nano` or `vim -n -i NONE` (plain `vim` keeps some of the text on the disk). Raise `deployment.generation`, go through your section again, and restart the gate. Keep the old copy until a gate has started on the new one. For MCPack's own keys, [the journal's rules](journal.md#switching-keys-or-the-hash-method) say which old key stays in the file.

The `keys-hosts` CI job runs the blocks and scripts of the person's, the Docker and the environment-variable sections, taken from this page, in Linux containers. In each it starts a gate in enforce mode, makes a call and approves a held one. What differs there: the gate is the job's own, which has holds and an approver, not [the example file](#the-gate), with its names for the credentials; the Docker lines use names of the job's own for the directory, the volume, the container and the image, and the `sudo` grant there was tried only by hand. A container stands in for the server, so **no real server of any of these kinds has been tried.**

#### A person

For a server with no chip and no secret store. Also Ubuntu 22.04 with a chip: its systemd (249) is too old for the service above.

- **Unlocks:** you, after each restart, with a passphrase that is stored nowhere on the machine.
- **A stolen disk gives:** an encrypted archive. Without the passphrase it is no use, so make the passphrase long.
- **After a restart:** `/run/mcpack-keys` is gone. **The gate and every tool behind it are down until you type the commands, also at night.**

**Make the archive,** from the files in `/run/mcpack-new`. It asks for the passphrase twice, and once more to open the archive and compare. Then copy the archive and the passphrase off the machine, the passphrase into your password manager:

```sh
( set -eu; umask 077; cd /run/mcpack-new; export GPG_TTY=$(tty)
if [ -e /root/mcpack-keys.tar.gpg ]; then echo 'move the old archive away first'; exit 1; fi
tar -cf all.tar keys.json billing-token
gpg --no-symkey-cache --yes -c --cipher-algo AES256 -o /root/mcpack-keys.new.gpg all.tar
gpg --no-symkey-cache --yes -o opened.tar -d /root/mcpack-keys.new.gpg
cmp all.tar opened.tar
mv /root/mcpack-keys.new.gpg /root/mcpack-keys.tar.gpg
rm all.tar opened.tar; echo done )
```

**Open the archive,** after each restart:

```sh
( set -eu; umask 077; export GPG_TTY=$(tty)
mkdir -p /run/mcpack-new; cd /run/mcpack-new
if [ -e keys.json ]; then echo '/run/mcpack-new has files already'; exit 1; fi
gpg --no-symkey-cache --yes -o all.tar -d /root/mcpack-keys.tar.gpg
tar -xf all.tar; rm all.tar; echo done )
```

**Then hand the files out,** the first time too:

```sh
( set -eu; /usr/local/sbin/mcpack-hand-out; rm -r /run/mcpack-new; echo done )
```

**To change something:** open the archive, change the file, move the old archive away (`mv /root/mcpack-keys.tar.gpg /root/mcpack-keys.old.gpg`), make the new one, hand out, restart the gate. When it has started, delete the old archive here and among your copies.

#### A machine in a cloud

- **Unlocks:** a secret store that the machine reaches with its own identity (no password in a file).
- **A stolen disk or snapshot gives:** no key, **if** nothing on the disk opens the store. A store whose token lies in a file on the disk is no protection.
- **After a restart:** `/run/mcpack-keys` is empty. A script fills it before the gate starts, and nobody has to be there.

Two ways. Your own `KeyProvider` that reads the store is accepted in enforce mode, and then no key file exists at all (a credential in `secretFiles` still needs a file). Or a root script fetches the files you put in the store, run by a service with `Before=` your gate's (and your tool server's). `/usr/local/sbin/mcpack-fetch-secret` is yours: given a name, it prints that one secret. **It must exit with an error when it can't** (`curl --fail`, for example): an error page printed with exit code 0 would be taken for the secret.

**The script that fills the directory:**

```sh
#!/bin/sh
# /usr/local/sbin/mcpack-fill-keys (root:root 0755). Run as root, before the gate starts.
set -eu; umask 077
mkdir /run/mcpack-new
trap 'rm -r /run/mcpack-new' EXIT
for name in keys.json billing-token; do /usr/local/sbin/mcpack-fetch-secret "$name" > "/run/mcpack-new/$name"; done
/usr/local/sbin/mcpack-hand-out
```

**To change something:** put the new value in the store as a new version, run the script, restart the gate. Keep the old version until it has started.

**Close the metadata address to everybody but root.** Most clouds give the machine's identity to any local process that asks a fixed address, and who can ask can read your store:

```sh
( set -eu
iptables -I OUTPUT -d 169.254.169.254 -m owner ! --uid-owner 0 -j REJECT
ip6tables -I OUTPUT -d fd00:ec2::254 -m owner ! --uid-owner 0 -j REJECT
echo done )
```

The second address is Amazon's: use your provider's. The rules name no account, so they hold for the tool server's too, for accounts made later, and for the subordinate numbers an account can use. **They are gone after a restart:** add them from a service or your firewall's own saved rules. If your provider also answers DNS there, let port 53 through first. **A `KeyProvider` that reads the store runs as the gate's user** and needs an exception, added after the two rules. A stdio tool server is that user too, so it can then read the store:

```sh
iptables -I OUTPUT -d 169.254.169.254 -m owner --uid-owner mcpack-gate -j ACCEPT
```

The rules cover processes in this machine's own network: an agent in a container on it goes another way, which your cloud may close with a hop limit (not tried).

Tried in one container, with a stand-in for both addresses and for the store: root got through; the accounts of the gate, the agent, the tool server and `www-data`, and a number from a subordinate range, were refused; the exception let the gate's through; and a gate started on the script's files. **No cloud account, real metadata service or secret store was tried,** nor a provider's DNS.

#### Docker and Compose

- **Unlocks:** whatever fills a directory in memory: a person's archive or the cloud's script on the host, or a script of your own.
- **A stolen disk gives:** what the host's way gives. Images and containers' layers hold no key, **unless you put one there.**
- **After a container restarts,** a `--tmpfs` directory is empty. The host's own memory directory mounted in keeps its files, until the host restarts.

**What MCPack refuses or can't see.** A Compose `file:` secret is the host's file, on its disk, and an `environment:` secret is written into the container's layer: `secrets` refuses both. `docker run -e` puts the value in the container's configuration on the host's disk (`config.v2.json`), and **MCPack can't see that.** Don't pass keys that way.

**Who may run `docker` can read every key.** Never give the agent's account that, by group or by `sudo`. It reaches an HTTP gate at its port. For a stdio gate, give it one [`sudo` grant](#the-grant) as root for one script without arguments, as below.

**The gate's image** follows the reference layout, with `ENTRYPOINT` unset. `mcpack-gate-image` stands for its name. Give `mcpack-gate` a fixed high number of its own:

```dockerfile
RUN groupadd --system --gid 61000 mcpack-gate && useradd --system --uid 61000 --gid 61000 --home-dir /srv/mcpack-gate --no-create-home --shell /usr/sbin/nologin mcpack-gate
CMD ["setpriv", "--reuid=mcpack-gate", "--regid=mcpack-gate", "--init-groups", "/usr/local/sbin/mcpack-gate-launcher"]
```

**Put Node 22.15 or later in it.** In every form here, Compose and Kubernetes included, the gate is the container's first process. On Node 22.13 and 22.14, MCPack can't keep the journal's write lock to the end of a write when such a process exits during it, and says so at every start ([why, and the other way out](journal.md#when-the-process-ends-during-a-write)).

**Nobody on the host may have that number.** Only the number counts there: an account that has it can read the keys, in either form below. The low numbers `useradd --system` gives are often taken (systemd's list calls 60706 to 61183 unused). On the host this must print nothing, or take another number everywhere (rootless Docker and `userns-remap`, where the host sees other numbers, weren't tried):

```sh
getent passwd 61000; getent group 61000
cat /etc/subuid /etc/subgid 2>/dev/null | awk -F: '$2 <= 61000 && 61000 < $2 + $3'
```

**Keep the journal on a volume.** A container's own layer is lost when it is replaced, and the journal with it: MCPack warns about that at each start. The volume here is `mcpack-private`, at `/srv/mcpack-gate/private`. Docker fills a new one from the image, the manifest included, but never an old one. Bring a new image's manifest into it with the gate stopped, and don't remove the volume, because the journal is in it:

```sh
docker run --rm -u mcpack-gate -v mcpack-private:/volume mcpack-gate-image cp /srv/mcpack-gate/private/manifest.json /volume/
```

**The host's memory directory mounted in.** On the host, make the files as above. If it has no Node and MCPack of its own, put `docker run --rm -v /run/mcpack-new:/run/mcpack-new -w /run/mcpack-new mcpack-gate-image` before the `/opt/mcpack-node/bin/node` command. In `mcpack-hand-out`, write `61000` for `mcpack-gate`, and run it after each restart of the host, by hand or from a person's or the cloud's commands above. (The security-chip service writes as an account of the host, so it doesn't fit here.) Then this script starts the gate:

```sh
#!/bin/sh
# /usr/local/sbin/mcpack-docker-gate (root:root 0755)
[ "$#" -eq 0 ] || exit 64
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME=/root docker run -i --rm --log-driver none -v /run/mcpack-keys:/run/mcpack-keys:ro -v mcpack-private:/srv/mcpack-gate/private mcpack-gate-image
```

The agent's grant, beside the same `secure_path` line: `mcpack-agent ALL=(root) NOPASSWD: /usr/local/sbin/mcpack-docker-gate ""`. `--log-driver none` keeps the gate's answers, tool results included, out of Docker's log on the host's disk.

**A directory of the container's own** (`--tmpfs`). It is empty at every start, so the image needs an entry script that waits for the files, or that fetches them. This one waits:

```sh
#!/bin/sh
# /usr/local/sbin/mcpack-wait (root:root 0755), the container's entry point, as root.
set -eu
until [ -e /run/mcpack-keys/ready ]; do sleep 1; done
exec "$@"
```

**Start the container with it:**

```sh
docker run -d -i --name mcpack-gate --tmpfs /run/mcpack-keys:mode=0700,uid=61000,gid=61000 -v mcpack-private:/srv/mcpack-gate/private --entrypoint /usr/local/sbin/mcpack-wait mcpack-gate-image setpriv --reuid=mcpack-gate --regid=mcpack-gate --init-groups /usr/local/sbin/mcpack-gate-launcher
```

**Then fill it,** from the files in the host's `/run/mcpack-new`, `ready` last:

```sh
( set -eu; cd /run/mcpack-new
for name in keys.json billing-token; do docker exec -i -u mcpack-gate mcpack-gate sh -c 'umask 077 && cat > "/run/mcpack-keys/$0"' "$name" < "$name"; done
docker exec -u mcpack-gate mcpack-gate touch /run/mcpack-keys/ready
echo done )
```

**With Compose,** the same two mounts. Use one. (`docker compose exec -T -u mcpack-gate gate` does what `docker exec -i -u mcpack-gate mcpack-gate` does.)

```yaml
services:
  gate:
    image: mcpack-gate-image
    stdin_open: true
    volumes:
      - /run/mcpack-keys:/run/mcpack-keys:ro
      - mcpack-private:/srv/mcpack-gate/private
volumes:
  mcpack-private:
    name: mcpack-private
```

```yaml
services:
  gate:
    image: mcpack-gate-image
    stdin_open: true
    tmpfs:
      - /run/mcpack-keys:mode=0700,uid=61000,gid=61000
    volumes:
      - mcpack-private:/srv/mcpack-gate/private
    entrypoint: ["/usr/local/sbin/mcpack-wait"]
    command: ["setpriv", "--reuid=mcpack-gate", "--regid=mcpack-gate", "--init-groups", "/usr/local/sbin/mcpack-gate-launcher"]
volumes:
  mcpack-private:
    name: mcpack-private
```

**To change something:** hand out the changed files and start the gate again, or restart the `--tmpfs` container and fill it with them. The old files are in your password manager, or in the host's archive or store: keep them there until the gate has started.

#### A host that only offers environment variables

Some hosts run your container and let you set variables, and nothing else.

- **Unlocks:** the host's own secret setting. It hands the values to your container at each start.
- **A stolen disk gives:** only the host knows. This rests on its word: you can't see how it keeps them.
- **After a restart:** the files are gone, and the entry script writes them again.

The entry script writes each variable to a file in memory, `/dev/shm`, and starts the launcher, which clears the environment (`env -i`). Name the files in the gate as `/dev/shm/mcpack-keys/…`. **Whom it stops:** the agent's account, which can't read the files or another user's environment. **Whom not:** the gate's user (and so a stdio tool server), and whoever can open the host's console or a shell as root, who sees the variables.

**The entry script:**

```sh
#!/bin/sh
# /usr/local/sbin/mcpack-env-keys (root:root 0755), the container's entry point, as root.
set -eu
[ "$(stat -f -c %T /dev/shm)" = tmpfs ]
d=/dev/shm/mcpack-keys
rm -rf "$d"
mkdir -m 0700 "$d"
(umask 077 && printf '%s\n' "$MCPACK_KEYS_JSON" > "$d/keys.json" && printf '%s\n' "$BILLING_TOKEN" > "$d/billing-token")
chown -R mcpack-gate:mcpack-gate "$d"
unset MCPACK_KEYS_JSON BILLING_TOKEN
exec "$@"
```

It is the image's `ENTRYPOINT`, with the same `CMD` as for Docker. Give the journal a volume, as there: the host's container layer is usually lost on a new deploy. Make the files as above, on a Linux machine of yours, and paste them into the host's settings: `MCPACK_KEYS_JSON` is the whole text of `keys.json`. Not tried: a host that gives no `/dev/shm` of its own, and a host that runs your container as a user other than root.

**To change something:** change that one variable and deploy again. Keep the old value in your password manager until the gate has started.

#### Kubernetes

- **Unlocks:** the cluster, which hands the pod a Secret.
- **A stolen node disk gives:** no key from the memory volume. **The cluster's own store holds the Secret in plain text unless encryption at rest is on** (k3s's default did): that is your cluster operator's word.
- **After a restart of the pod:** the memory volume is new and empty, and the init container fills it again.

A Secret volume's files are root's and behind links, which `owner` and `mode` refuse, so an init container copies them into an `emptyDir` with `medium: Memory`. Such a volume is open to every user. On k3s 1.31 it was also sticky, and MCPack accepts that above a key directory; open to every user **without** the sticky bit it is refused, and another cluster may give it that way. So the init container takes others' write access away (`chmod 0755`) and makes a directory of the gate's inside. The gate names the files as `/run/mcpack/keys/…`. The image is Docker's above; nobody on a node may have its number either.

**The pod:**

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: mcpack-gate
spec:
  automountServiceAccountToken: false  # else the gate's user can read a token of the cluster
  volumes:
    - name: source
      secret:
        secretName: mcpack-keys
    - name: memory
      emptyDir:
        medium: Memory
  initContainers:
    - name: keys
      image: mcpack-gate-image
      command:
        - /bin/sh
        - -ec
        - |
          chmod 0755 /run/mcpack
          install -d -o mcpack-gate -g mcpack-gate -m 0700 /run/mcpack/keys
          for name in keys.json billing-token; do install -o mcpack-gate -g mcpack-gate -m 0600 "/secret/$name" "/run/mcpack/keys/$name"; done
      volumeMounts:
        - { name: source, mountPath: /secret, readOnly: true }
        - { name: memory, mountPath: /run/mcpack }
  containers:
    - name: gate
      image: mcpack-gate-image
      stdin: true
      command: ["setpriv", "--reuid=mcpack-gate", "--regid=mcpack-gate", "--init-groups", "/usr/local/sbin/mcpack-gate-launcher"]
      volumeMounts:
        - { name: memory, mountPath: /run/mcpack }
```

**The journal isn't in this pod:** `/srv/mcpack-gate/private` needs a volume that lasts (not tried here).

**Make the Secret** from the files above:

```sh
( set -eu; cd /run/mcpack-new
kubectl create secret generic mcpack-keys --from-file=keys.json --from-file=billing-token
echo done )
```

**To change something:** a changed Secret doesn't reach a running pod. Make a second Secret under a new name, name it in the pod's `secretName`, and make the pod again. Delete the first Secret when the new pod's gate has started.

Tried by hand on k3s 1.31 (one node, in a container): the pod as written started a gate in enforce mode, the volume kept its `0755` for 150 seconds, a held call was approved and run in a pod made the same way, and with the volume opened to everyone without the sticky bit the start was refused. CI doesn't run it. **No real cluster, no managed Kubernetes and no other distribution was tried.**

## A proxy upstream's credentials

This is about a tool server MCPack starts itself, which runs as the gate's own user and [can read the gate's files](#a-proxy-upstreams-launch). A remote server's credential goes in [`secretHeaders`](#a-remote-tool-server).

`upstreams[].secretFiles` maps up to 16 variable names to absolute paths. The gate reads each file itself, once, after the check and before the upstream starts, and gives the value to the upstream's environment only: not MCPack's own environment, not an argument. Read the file as MCPack reads the key file:

- opened with `O_NOFOLLOW`, a regular file this user owns, with no group or other access;
- at most 4,096 bytes of UTF-8 with no NUL; one trailing `\n` or `\r\n` is removed, any other line break is refused;
- the name is neither in `env` nor on the launch-sensitive list, in every mode;
- in enforce mode, [in memory](#keys-at-rest);
- POSIX only.

A file that fails refuses startup, in both modes, with `MCPack: upstream "<id>": secret file for <NAME> (<path>) <reason>; see docs/proxy.md.` The reasons are `is a symbolic link`, `is not a regular file`, `is readable or writable by group or others (mode <octal>)`, `is not owned by the user running MCPack`, `is over 4,096 bytes`, `holds a NUL or a line break`, **`isn't UTF-8`** and **`can't be read (<code>)`**; in enforce mode also `is on a disk in plain text: keep it only in memory`, `may be on a disk: MCPack can't tell on this system whether a file is in memory` and `may be on a disk: MCPack was refused permission to ask whether a file is in memory`. A name on the launch-sensitive list is refused before any file is read: `MCPack: upstream "<id>": secretFiles can't set <NAME>, a launch-sensitive variable; see docs/enforce-mode.md.`

In enforce mode each file and its directories are in the private set too, so their parents are checked first. Under the reference launcher MCPack's environment is `PATH` and `HOME`, so a credential reaches a proxy upstream only through `secretFiles`.

**Build and wrap mode** run your code in the gate's process, which reads its own credentials. Read them as `secretFiles` does, from a file [in memory](#keys-at-rest) that is listed in `config.enforce.paths`; MCPack doesn't judge where that file is. `LoadCredentialEncrypted=` (systemd 250 or later) works through a service that copies its files to a memory directory of the gate's. Not supported in 2.0: a root-owned credential read under `sudo` or `doas`, which can't work, since both run the launcher as the gate's user.

Rotating a credential is a new configuration generation: the fingerprint holds each secret file's keyed digest and the values of the variables the gate forwards, so two copies given different credentials are refused as different configurations.

## A proxy upstream's launch

> A stdio tool server runs as the gate's own OS user. It can read the gate's deployment keys, and read and change its journal. In enforce mode MCPack checks that its code belongs to root, so an agent can't replace it. It doesn't contain a tool server that is malicious, or that an agent can trick into reading or writing files. For that, run the server as its own user and give MCPack its URL ([how](#the-tool-server-as-its-own-user)).

In enforce mode MCPack must be able to verify what an upstream runs. The `upstream` check judges each upstream before it starts, so before any secret file is read:

- `config.enforce.upstreamCode` is required, 1 to 64 paths. A directory is walked as a code tree; a file names a program.
- `command` is an absolute path (`spawn` would otherwise search `PATH` or the working directory).
- The program is positively identified, never inferred, in one of two forms. **The Node form:** `command` resolves to the gate's own Node, or to a file named `node` that `upstreamCode` names itself (another installation, such as `/opt/node20/bin/node`). Its options are the [allow-list](#nodes-option-allow-list), and its entry point, resolved against the upstream's `cwd` (else the gate's), must be a regular file `upstreamCode` names or that lies inside a listed directory. **The native form:** `command` resolves to a regular file that `upstreamCode` names itself (a file merely inside a listed directory isn't enough), is this machine's own executable, and isn't on the refused list.
- Everything it loads is root's: the entry point's directory is walked in full, every `node_modules` and `package.json` from there up to `/`, the selected Node's own `<prefix>/lib/node` folder, and, when the upstream gets a `HOME`, the CommonJS folders under it.
- Each of the program's own arguments that resolves to an existing path must be root's or the gate user's, never another user's. MCPack can't tell whether a program runs a path it is given: a program that loads code named by its arguments must be given that code inside `upstreamCode`.
- Each argument is judged whole and, split on `:`, part by part, so a list (`.:/opt/app/lib.jar`) is judged whatever its first part. Each is resolved as the program would resolve it: an absolute one as written, a relative one against the working directory, then through its links.
- A path that doesn't exist yet is judged by its nearest existing directory, so it can appear later only where the agent can't create it: root's or the gate user's must not be writable by group or others, as an existing path's directories are, and another user's fails `upstream`. The failure [names the argument (its place, and its text only when it is a plain absolute path) and the fix](#what-each-failure-says): a folder owned by the gate's user that no one else can write to. A broken link is followed to where it points. A path that passes through a file is judged by that file's directory, and a directory passed on the way and left again (through `..` or a link) by its owner, as an existing path is: root's must not be writable by group or others (it joins the trusted set), the gate user's must have no group or other access (it joins the private set), and another user's fails `upstream`. A link on the way must be root's or the gate user's. So `/tmp/out.json`, `/tmp/a/b.json` and `../../tmp/x` fail `mode`; `/home/agent/x.json`, and `data/up.json` under a `data/` the agent owns, fail `upstream`; a missing path under the gate user's directory that others can write (0775) fails `mode`. A route such as `/api/v1` (`/` is root's), `/srv/app/out/today.json` under a root-owned `/srv/app`, `/var/lib/mcp-up/db.sqlite` under the gate user's 0755 directory (systemd's default `StateDirectory=` mode) before the upstream creates it, a missing file inside a code tree, a word such as `Main` or `hello/world` (the working directory, already judged) and a URL such as `https://example.com/v1` (its `//example.com/v1` part under `/`) pass.
- `upstreams[].env` may name no launch-sensitive variable but `HOME`.
- The upstream's working directory, its `cwd` when given, else `launcher.cwd` where it runs then, must be root's and not writable by group or others, or the gate user's with no group or other access. The reference's `/srv/mcpack-gate` (root:root 0755) passes.

Anything else is an unsupported loader in enforce mode: an interpreter whose option grammar and library search MCPack doesn't model (Python, a shell, `npx`, `uvx`, a container runtime), or a native program `upstreamCode` doesn't name itself. It runs in watch mode, which reports the failure. For an interpreter such as Perl or Python, see [declared programs](#declared-programs).

### The native test is strict

A native program must be this machine's own executable, not merely start with an ELF or Mach-O header. On Linux: an ELF file whose class, byte order and machine match the running process and whose type is an executable or a shared object. On macOS: a 64-bit Mach-O executable for this processor, or a universal binary with a slice for it. Anything else fails `upstream`: it would otherwise run through `/bin/sh` or an emulator. `binfmt_misc` isn't read. **An Intel-only program on Apple Silicon (run through Rosetta) is refused.** A script (`#!`) isn't native: its interpreter would load it.

### The refused list

A native program's name, as given and as resolved, is compared without regard to case, and a mistaken listing in `upstreamCode` doesn't override it. A name ending `*` matches every name that starts with what precedes it (`python*`: `python`, `python3`, `python3.12`). A name ending `+` matches every name that starts with it and has at least one more character: `node+` refuses `nodejs`, `node20` and `node-v22`, never `node` itself, which is the Node form (a renamed Node would skip its option allow-list). The list doesn't apply to the gate's own Node: a `command` that leads to the file `process.execPath` leads to is the Node form whatever its name (`nodejs` on Debian and Ubuntu, a versioned `node22`), judged by that form's rules; another file with such a name is refused.

| Category | Refused |
|---|---|
| Shells | `sh`, `bash`, `dash`, `zsh`, `ksh`, `fish`, `ash`, `mksh`, `csh`, `tcsh`, `rbash`, `pwsh` |
| `env` | `env` |
| Interpreters | `python*`, `pypy*`, `ruby*`, `perl*`, `php*`, `java`, `lua*`, `Rscript`, `tclsh*`, `awk`, `gawk`, `mawk`, `nawk` |
| JavaScript runtimes | `nodejs`, `node+`, `deno`, `bun`, `qjs` |
| Package runners | `npm`, `npx`, `pnpm`, `yarn`, `uv`, `uvx`, `pipx` |
| Container clients | `docker`, `podman`, `nerdctl`, `ctr`, `crictl`, `runc`, `crun`, `kubectl` |
| Process wrappers | `timeout`, `nice`, `ionice`, `nohup`, `stdbuf`, `setsid`, `setpriv`, `chrt`, `taskset`, `numactl`, `flock`, `xargs`, `time`, `chroot`, `unshare`, `nsenter`, `runuser`, `su`, `sudo`, `doas`, `systemd-run`, `firejail`, `bwrap`, `strace`, `ltrace`, `gdb`, `valgrind`, `busybox`, `toybox`, `setarch`, `i386`, `x86_64`, `linux32`, `linux64`, `prlimit`, `script`, `watch`, `sg`, `newgrp`, `dbus-run-session`, `ip`, `find`, `capsh`, `pkexec`, and on macOS `arch`, `sandbox-exec`, `caffeinate`, `osascript` |
| The dynamic loader | `ld.so`, `ld-linux*`, `ld64.so*`, `dyld` |

The list only grows. A wrapper such as `timeout 10 python3 -c …` hands code to an interpreter, and any native wrapper passes a header test, so the check refuses them by name.

### Declared programs

`config.enforce.declaredPrograms` is for an upstream the refused list or the native test would otherwise stop: an interpreter such as Perl or Python, a runtime, or any program that isn't this machine's own native executable. You vouch for it, and MCPack checks the rest. It is a proxy-mode setting: at most 64 entries, one per upstream.

```js
declaredPrograms: [{
  upstream: 'reports',                                  // the id of a config.upstreams entry
  program: '/usr/bin/perl',                             // absolute; must lead to the same file as that upstream's command
  code: ['/opt/mcpack-reports/server.pl', '/opt/mcpack-reports/lib', '/usr/share/perl5', '/usr/lib/x86_64-linux-gnu/perl-base'],
}],
```

`code` is 1 to 16 absolute paths the program loads code from: the script, its module folders, the runtime's own library folders. Each is judged as an `upstreamCode` entry is: it joins the trusted set, so `owner` and `mode` require it, and every directory above it, to be root's and not writable by group or others, and a missing one fails `owner`.

- **Skipped for a declared upstream:** the refused list, the identification of the program's form (the Node form, the native header test, "`upstreamCode` names itself") and Node's option allow-list.
- **Still applied:** `upstreamCode` given; `command` an absolute path that resolves to an existing regular file; `program`, resolved through its links, the same file as `command` resolved (a hard link is another path, so it fails); the `env` rule; the working directory's rule; the argument rule (an existing path root's or the gate user's, a missing one judged by its nearest existing directory).
- **Paths written inside an option are judged too.** For a declared upstream, an absolute path inside an option argument is judged exactly as an absolute argument is: one that exists must be root's (it joins the trusted set, so `owner` and `mode` judge it) or the gate user's (the private set); another user's fails `upstream` with `upstream "<id>": its argument <path> belongs to user <uid>`, naming the path, not the whole option; a missing one is judged by its nearest existing directory, with the same texts as a missing argument (`args[<n>]`, without the path), and a list part by part, as for an argument; one that can't be examined fails `upstream`. The parse is small and fixed, not the program's own:
  - an argument that starts with `-` (not `-` or `--`): the value after its first `=`, when it starts with `/` (`--import=/x`, `--config=/x`, `-Mlib=/x`, `-Xpycache_prefix=/x`);
  - `-`, then ASCII letters or digits, then `/`: the value from that `/` (`-I/x`, and a cluster such as Perl's `-wI/x`);
  - after an argument that is exactly `--`, nothing more is read this way (what follows is judged only as a standalone argument, as it always was). A separate `-I` `/x` was already two arguments, and `/x` is judged as one.
- **Report:** when at least one upstream is judged this way and none fails, `upstream` is `declared`, **the operator's word, not MCPack's**. It lets an enforce start go ahead. The detail text is `upstream "<id>" runs <program>, which the operator vouches for (config.enforce.declaredPrograms)`.
- **Where an auditor sees it.** The startup line shows only `upstream declared`, as it shows `wsl declared`. `metrics().copy.enforcement` and the writer record's `enforcement` don't list `upstream` among the failures. The detail is printed nowhere else in 2.0, and `mcpack enforce check` doesn't run `upstream`. The declaration is in the sealed configuration: `config.enforce` is part of the fingerprint, so a deployment that declares a program is a different configuration from one that doesn't, and an auditor reads `declaredPrograms` in the gate's root-owned config.
- **A bad entry refuses startup**, naming it: an upstream declared twice, `declaredPrograms` without `config.upstreams`, an `upstream` that is no entry's `id` or that MCPack reaches by URL.

**What a declaration doesn't check:**

- **Paths inside an option that the parse above doesn't read.** A relative path (`-Ilib`), a long option's value written without `=` and attached (`--path/x`), and a word that isn't an option (`PREFIX=/x`) aren't judged. A value with a `:` in it is, as every argument is split on `:`: the `/x` of `--import=file:///x`, `--path=:/x` and `--path=lib:/x` is judged as a path. You write these arguments in root's config; list every folder they name in `code`.
- **What it can catch that isn't a path.** A value that only looks like one is judged as a path: `--prefix=/api/v1`, a URL path, passes when `/api` doesn't exist (`/` is root's), but `--log-dir=/tmp` fails `mode` (`/tmp` is writable by others), and `--data=/var/lib/app`, owned by a service account, fails `upstream`, as those paths would as arguments. So does a URL whose host names a directory that fails the rule: `http://tmp/x` is read as `/tmp/x`. Move such a value where the rule allows it, or keep it out of the option.
- **A declared Node's options.** No allow-list applies to it.
- **The interpreter on a `#!` script's first line.** Declare the runtime itself, give it its script as an argument, and list what it loads in `code`.
- **A runtime's search path and loader variables.** `PERL5LIB`, `PYTHONPATH`, `RUBYLIB` and the like aren't judged. List the folders in `code`; the protection is only as good as that list. To find them:

```sh
perl -V
python3 -c 'import sys; print(sys.path)'
```

On Debian, make a declared Python program's virtual environment with `python3 -m venv --copies`, and list in `code` the environment, `/usr/lib/python3.11` and `/etc/python3.11` (your version). Without these the `owner` check fails, saying a link in the code tree "leads outside it".

A Python-aware form that finds the interpreter and its packages itself isn't built; a declared Python program runs in enforce mode as `declared`.

## A remote tool server

This is what enforce mode does for an upstream that MCPack reaches by an `https://` URL and doesn't start ([proxy mode](proxy.md#a-remote-tool-server)).

MCPack can't check what such a server runs, so the `upstream` check reports `declared`, never `pass`, and `upstreamCode` isn't needed. Each start prints this on stderr before it sends the server anything, also when the start then fails:

```
MCPack: upstream "<id>" is a remote server: MCPack can't see what code it runs, or whether an agent can call it without the gate. See docs/enforce-mode.md.
```

**Its tool pins.** Run `mcpack manifest pins --url` as the gate's user ([pins from a URL](manifest.md#pins-from-a-url)), review the tools and paste the array into the manifest's `tools`. The command runs none of enforce mode's checks and no login test, and it sends the credential.

**What nothing here can judge:**

- which code the server runs, who controls it, and whether it changes;
- which user it runs as ([its own](#the-tool-server-as-its-own-user), if it is on this machine);
- whether the agent can reach it some other way (the login test below finds some mistakes);
- whether opening a session or listing its tools has side effects. MCPack does both at every start.

**Its files.** Each `secretHeaders` file and its directory are in the private set: the gate user's, with no group or other access, under directories nobody else can write, except above a secret file a sticky directory of root's in memory. `caFile` is in the trusted set: a regular file, root's like every directory above it, and not a symbolic link. `owner` and `mode` judge them before the gate reads them. The gate's own read, in both modes, then refuses a link, a file that isn't a regular one, and a wrong owner or mode again (for `caFile` alone it accepts root or the gate's user).

**Name the scheme in `scheme`, not in the file.** In both modes, an `Authorization` file without a `scheme` that holds a space or a tab, such as `Bearer` and a space before the token, stops the start. A `scheme` is a letter followed by up to 31 letters, digits, `-` or `_`. The login test puts a random value in the credential's place and keeps `scheme`. With the scheme in the file it would send no scheme, and a server that takes any token would refuse that for its form alone, and pass.

```
MCPack: upstream "<id>": the file of secretHeaders.<name> starts with an authentication scheme; name it in scheme and keep only the credential in the file.
```

### The login test

A server that accepts calls without the right credential can be called around the gate. So at each start, before the real session opens, MCPack sends it two `initialize` requests: one without the secret headers, and one with a random value in each. Both carry the plain `headers`, and neither has the real credential. **The server must answer HTTP 401 or 403 to both.** The first request that gets another answer, or none within 10 seconds (its connection included), ends the test, and a session it opened is ended with one `DELETE`.

**On this machine** means the address the connection really has, not the name: a loopback or unspecified address, the connection's own local address, or any address of the machine's network interfaces. A connection whose own local address is a loopback address counts too.

| | On this machine | Elsewhere |
|---|---|---|
| No `secretHeaders` | The start is refused, with nothing sent | A warning, once the session has opened |
| The test fails or gets no answer | The start is refused | A warning |
| The test passes | Starts | Starts |

```
MCPack: upstream "<id>" runs on this machine and config.upstreams[0].secretHeaders isn't given: any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.
MCPack: upstream "<id>" runs on this machine and didn't refuse a request <without a credential or with a wrong credential> (it must answer HTTP 401 or 403): any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.
MCPack: upstream "<id>" didn't refuse a request <without a credential or with a wrong credential>: an agent that can reach it may be able to go around the gate. See docs/enforce-mode.md.
```

The first two are refusals, the third is the warning. **Someone has to read the warning:** the gate runs.

**A pass counts only where it happened.** The address is checked again on every later connection. If one leads to this machine, nothing is sent unless both requests of the test were refused on this machine: the start is refused, or later the call is answered as not sent. The same goes for a new session, which MCPack opens after the server ended the old one: its handshake, its calls and everything else MCPack sends on it. So if a server passes elsewhere and its name then leads to this machine, its calls stay unsent until the gate restarts and the test passes here.

**What the test misses:**

- a server that accepts any value of the right form: any session cookie, any key with a known beginning, or a token whose signature it doesn't check. In a header other than `Authorization`, MCPack can't tell a scheme from the credential either: name it in `scheme`;
- a server that takes `Basic`, decodes it and accepts any name and password: it refuses the random value for its form, and passes;
- a name that leads to this machine when the test passes and elsewhere later: it isn't tested again, the server's certificate is what protects then, and no line is printed;
- a server that checks the credential when a session opens, but not on each call;
- another, unprotected way into the same server;
- a server in a container reached by the container's own address, or behind a router's or load balancer's address: it looks like another machine. Publish the container's port on `127.0.0.1` and use that address;
- a gate in a container or a virtual machine: the machine it runs on looks like another one;
- some addresses of a network interface that is down or has no carrier, such as its second one, because Node doesn't list them;
- an agent that has a valid credential of its own.

**What it costs.** The test, the session and the tool list share 30 seconds. A server that stays silent instead of refusing takes 10 of them (a lower `idleTimeoutMs` ends the wait sooner), and counts as one that didn't refuse. Each start makes one login attempt with a wrong credential, which some services count. An answer such as 400 or 429 to it doesn't count as a refusal, so a gate that restarts in a loop can fail to start against a server on this machine that limits logins. In watch mode the test doesn't run and no address is checked, because there the agent usually shares the gate's user.

### The tool server as its own user

A tool server on the gate's machine can run as a third account, `mcpack-tool`. MCPack doesn't start it: the system's service manager does, and the gate reaches it by HTTPS on `127.0.0.1`. Then a hijacked tool server can't read the gate's keys, credential file, manifest or journal, can't write the journal, and can't read the gate's environment or memory, list its open files or signal it.

The `separate-user` CI job builds this layout on Ubuntu 24.04 with the example's HTTPS server, starts a gate in enforce mode on it, and checks the paths, the steps below and what the agent and the tool server can do, with the real accounts. Its gate gets `keys.json` from [the service above](#a-server-with-a-security-chip), so its `mcpack-hand-out` has only step 3's lines. **The gate itself checks only part of it:** its own files, the CA file, and that the server refuses a missing and a wrong credential. It can't see which user the server runs as.

It adds to [the reference layout](#the-reference-layout):

| Path | Owner and mode | Holds |
|---|---|---|
| `/opt/mcpack-tool` | root, no group or other write | The tool server's code |
| `/etc/systemd/system/mcpack-tool.service` | root:root 0644 | The service file |
| `/srv/mcpack-tool` | **mcpack-tool 0700** | Its data and its certificate |
| `/run/mcpack-tool` | **mcpack-tool 0700**, in memory | `token`, its own copy of the credential, and `key.pem`, the certificate's private key |
| `/opt/mcpack-gate/tool-ca.pem` | root:root 0644 | The CA certificate, named by `caFile` |
| `/run/mcpack-keys/tool-token` | mcpack-gate 0600, in memory | The gate's copy of the credential |

**1. The account.** It is in no group of the gate's or the agent's, and has no `sudo` grant, no added capability and no access to a container runtime. No other account may act as it either: one that can, can read the credential.

```sh
sudo useradd --system --user-group --home-dir /srv/mcpack-tool --no-create-home --shell /usr/sbin/nologin mcpack-tool
sudo install -d -o root -g root -m 0755 /opt/mcpack-tool
sudo install -d -o mcpack-tool -g mcpack-tool -m 0700 /srv/mcpack-tool
```

Install the server's code under `/opt/mcpack-tool` as root, as the gate's code was.

**2. The certificate.** In a root shell (`sudo -i`), make a CA, sign one certificate for the address `127.0.0.1`, and delete the CA's private key, so nobody can sign another under that CA. The server's own private key waits in `/run/mcpack-new`, in memory, [as every new key and credential does](#other-kinds-of-server):

```sh
( set -eu; umask 077; [ "$(stat -f -c %T /run)" = tmpfs ]
mkdir -p /run/mcpack-new; cd /run/mcpack-new
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj '/CN=mcpack-tool CA' -keyout ca-key.pem -out tool-ca.pem
openssl req -new -newkey rsa:3072 -nodes -subj '/CN=127.0.0.1' -keyout key.pem -out server.csr
printf 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n' > server.ext
openssl x509 -req -days 365 -in server.csr -CA tool-ca.pem -CAkey ca-key.pem -set_serial 1 -extfile server.ext -out cert.pem
rm ca-key.pem server.csr server.ext
sudo -u mcpack-tool sh -c 'cd /srv/mcpack-tool && rm -f cert.pem && umask 077 && cat > cert.pem' < cert.pem
install -o root -g root -m 0644 tool-ca.pem /opt/mcpack-gate/tool-ca.pem
rm cert.pem tool-ca.pem; echo done )
```

`CA:FALSE` matters: a server certificate that is itself a CA could sign others. Here and in the next step each user writes its own files, because root would follow a link that the owner of the directory put there, and change a file somewhere else.

After 365 days the certificate has expired, and MCPack sends the server nothing. **To renew it, first stop the service** (`systemctl stop mcpack-tool`). Then bring the other files back into `/run/mcpack-new`, repeat this step with a new CA, store and hand out the files, raise `deployment.generation`, start the service, restart the gate, and run the checks below again. It ends no waiting approval.

**3. The credential.** 32 random bytes, in one file for each user. In [`mcpack-hand-out`](#other-kinds-of-server), these lines take the place of `billing-token`'s:

```sh
put mcpack-gate tool-token /run/mcpack-keys/tool-token
put mcpack-tool tool-token /run/mcpack-tool/token
put mcpack-tool key.pem /run/mcpack-tool/key.pem
```

`/run/mcpack-new` must hold `keys.json` too, as the first block of that section puts it there (leave out its line for `billing-token`). **Make the credential** and hand the files out:

```sh
( set -eu; umask 077; cd /run/mcpack-new
openssl rand -hex 32 > tool-token
/usr/local/sbin/mcpack-hand-out
echo done )
```

**After a restart `/run/mcpack-tool` is empty, as `/run/mcpack-keys` is, and the same commands fill both.** So store the files as [a person or a cloud machine](#other-kinds-of-server) does, with `keys.json tool-token key.pem` where the block or script has `keys.json billing-token`. After the restart, when they are handed out, run `systemctl restart mcpack-tool`. This way neither the credential nor the private key is ever on the disk. (The [security chip's service](#a-server-with-a-security-chip) fills only the gate's directory.)

If they were in `/srv/mcpack-tool` before, don't move them, because a backup may hold them. Make new ones as here, then delete the old: `sudo -u mcpack-tool rm -f /srv/mcpack-tool/token /srv/mcpack-tool/key.pem`.

To change the credential later, do as for a new certificate: stop the service first.

The server must answer 401 to every request without it, not only to the first. The credentials of the service behind the tool server, such as a payment provider's key, now belong to `mcpack-tool`; the gate never holds them.

**4. The service.** The server must listen on `127.0.0.1` only. `server.js` stands for yours:

```ini
# /etc/systemd/system/mcpack-tool.service (root:root 0644)
[Unit]
Description=The tool server behind MCPack

[Service]
User=mcpack-tool
Group=mcpack-tool
UMask=0077
WorkingDirectory=/srv/mcpack-tool
NoNewPrivileges=yes
CapabilityBoundingSet=
ExecStart=/opt/mcpack-node/bin/node /opt/mcpack-tool/server.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now mcpack-tool
```

It reads `token` and `key.pem` from `/run/mcpack-tool` and `cert.pem` from `/srv/mcpack-tool`.

**5. The gate.** In [the gate's file](#the-gate), replace the upstream and leave `upstreamCode` out:

```js
  upstreams: [{
    id: 'billing',
    transport: 'http',
    url: 'https://127.0.0.1:17443/mcp',
    secretHeaders: { Authorization: { scheme: 'Bearer', file: `${keys}/tool-token` } },
    caFile: '/opt/mcpack-gate/tool-ca.pem',
  }],
```

**The URL has the exact address the server listens on, never `localhost`.** That name can mean `::1` first, so another local user who opens the same port there would stop every call while the real server runs.

Then [check it](#check-it-then-start-it), with these options in place of the stdio upstream's `--secret` and `--upstream-code`:

```sh
--secret /run/mcpack-keys/tool-token --ca /opt/mcpack-gate/tool-ca.pem --upstream-code /opt/mcpack-tool --service-file /etc/systemd/system/mcpack-tool.service
```

`owner` and `mode` must pass, and `secrets` must be `declared`.

**6. The rest of the layout.** That command doesn't look at the account, the service, its folder, or copies of the credential. Check those in the root shell, with the service running and `/run/mcpack-new` removed. The CI job runs these same commands. Each part must print exactly its `#>` lines; anything more or less is a mistake in the layout. Only the `ExecStartEx` line differs: it has your server's command. Its program must be the Node you ran `mcpack enforce check` with, and its code under the `--upstream-code` path, because that command judged both:

```sh
places="/etc /home/* /opt/mcpack-node /opt/mcpack-gate /opt/mcpack-tool /srv/* /srv/mcpack-gate/private /run /run/lock /run/user/* /tmp /var/tmp /dev/shm"
users=$(getent passwd | cut -d: -f1)
# 1. The service is the file above and nothing more, only root can change it, and its process has no other group
systemctl show mcpack-tool | grep -E '^(Exec[A-Za-z]*Ex|Environment[A-Za-z]*|PassEnvironment|User|Group|SupplementaryGroups|AmbientCapabilities|CapabilityBoundingSet|NoNewPrivileges|FragmentPath|DropInPaths|NeedDaemonReload)=' | sed 's/ ; start_time=.*//' | sort
find /etc/systemd /run/systemd /usr/lib/systemd -path '*/mcpack-tool.service*' ! -type l \( ! -user root -o -perm /022 \)
ps -o user:20=,group:20=,supgrp:80= -p "$(systemctl show -P MainPID mcpack-tool)" | tr -s ' '
#> ExecStartEx={ path=/opt/mcpack-node/bin/node ; argv[]=/opt/mcpack-node/bin/node /opt/mcpack-tool/server.js ; flags=
#> FragmentPath=/etc/systemd/system/mcpack-tool.service
#> Group=mcpack-tool
#> NeedDaemonReload=no
#> NoNewPrivileges=yes
#> User=mcpack-tool
#> mcpack-tool mcpack-tool mcpack-tool
# 2. The credential and the server's key are in their own files only, in memory, which only their owners can open, and the CA's key is gone
moduli=$(for file in /opt/mcpack-gate/tool-ca.pem /srv/mcpack-tool/cert.pem; do for from in 1 3 5; do
  openssl x509 -in "$file" -noout -modulus | cut -d= -f2 | cut -c "$from-" | basenc --base16 -d | basenc --base64 -w 32 | grep -xE '.{32}'
done; done)
{ grep -lsF -f /run/mcpack-tool/token /proc/[0-9]*/cmdline
  find $places /proc/[0-9]*/environ -xdev \( -fstype nfs -o -fstype nfs4 -o -fstype cifs -o -fstype smb3 \) -prune -o -type f -size -1024k -print0 2>/dev/null |
    xargs -0 -P 8 grep -lsF -f /run/mcpack-tool/token -e "${moduli:?the certificates have no RSA key}"; } | sort -u
stat -f -c %T /run/mcpack-tool
ls -ld /root /run/mcpack-keys/tool-token /run/mcpack-tool /run/mcpack-tool/key.pem /run/mcpack-tool/token /srv /srv/mcpack-gate /srv/mcpack-gate/private /srv/mcpack-tool | awk '{ print $1, $3, $4, $NF }'
#> /opt/mcpack-gate/tool-ca.pem
#> /run/mcpack-keys/tool-token
#> /run/mcpack-tool/key.pem
#> /run/mcpack-tool/token
#> /srv/mcpack-tool/cert.pem
#> tmpfs
#> drwx------ root root /root
#> -rw------- mcpack-gate mcpack-gate /run/mcpack-keys/tool-token
#> drwx------ mcpack-tool mcpack-tool /run/mcpack-tool
#> -rw------- mcpack-tool mcpack-tool /run/mcpack-tool/key.pem
#> -rw------- mcpack-tool mcpack-tool /run/mcpack-tool/token
#> drwxr-xr-x root root /srv
#> drwxr-xr-x root root /srv/mcpack-gate
#> drwx------ mcpack-gate mcpack-gate /srv/mcpack-gate/private
#> drwx------ mcpack-tool mcpack-tool /srv/mcpack-tool
# 3. Nobody acts as mcpack-tool and it acts as nobody: no shared ID or group, no password, no sudo or doas rule, no open container runtime
for user in $users; do id "$user"; done | grep mcpack-tool | sed 's/[=,][0-9]*//g'
passwd -S mcpack-tool | cut -d ' ' -f 1,2
{ for user in $users; do sudo -l -U "$user" | sed -n "s/^ *(/$user: (/p"; done; cat /etc/doas.conf 2>/dev/null; } | grep -wE "mcpack-[a-z]+|$(id -u mcpack-tool)"
find /run -type s -perm /002 -regex '.*\(docker\|containerd\|podman\|crio\).*'
#> uid(mcpack-tool) gid(mcpack-tool) groups(mcpack-tool)
#> mcpack-tool L
#> mcpack-agent: (mcpack-gate) NOPASSWD: /usr/local/sbin/mcpack-gate-launcher ""
# 4. The server listens on its one address and nowhere else
ss -Hlntuxp | grep -F "$(pgrep -u mcpack-tool | sed 's/.*/pid=&,/')" | awk '{ print $1, $5 }'
#> tcp 127.0.0.1:17443
# 5. The gate trusts one certificate, and it signed the server's
grep -c -- '-----BEGIN' /opt/mcpack-gate/tool-ca.pem
openssl verify -no-CApath -no-CAstore -purpose sslserver -verify_ip 127.0.0.1 -CAfile /opt/mcpack-gate/tool-ca.pem /srv/mcpack-tool/cert.pem
#> 1
#> /srv/mcpack-tool/cert.pem: OK
```

A `+` after a mode means an access list: someone else was let in. If your grant is a `doas` line, part 3 prints that instead. It doesn't list another account's rule to act as anybody: such an account is an administrator, and can do all of this anyway.

Part 2 finds a key by its public number (the modulus), which its certificate holds too. So it lists the two certificates, and would list a copy of one, which is harmless. It took about 25 seconds with 400,000 files in `/home`. **It doesn't search:** files of 1 MiB or more; network folders (NFS, SMB), and other file systems mounted inside the folders of `places` (add their paths there); keys that are encrypted or in a binary format; any other folder. `/root` isn't searched either, only shown to be closed.

**Who can do what:**

| Local user | Reads the gate's keys or journal | Calls the tool server directly | Pretends to be the tool server |
|---|---|---|---|
| The agent's | No | It can connect, but has no credential, so it is refused | It can take the port while the server is down, but has no trusted certificate, so it receives nothing |
| The tool server's | No | It is the server | It is the server |
| The gate's | Yes | Yes | No: it can't read the certificate's key |
| root | Yes | Yes | Yes |

**What this layout doesn't do:**

- **A tool that reads files or runs code for the agent undoes part of it.** It acts as `mcpack-tool`, so it can read that user's credential and certificate key. The agent can then call the server without the gate, or take its place when it is down. It still can't reach the gate's keys or journal. For such a server, keep the credential check and the certificate in a TLS front under a third account of its own, with the tool server behind it on a Unix socket that only the front can open.
- **A server that supports only plain HTTP** needs a TLS front too, with the server on a Unix socket in `/srv/mcpack-tool`. If it can only listen on a port, that port is open to every local user, and MCPack can't see it. That layout isn't safe.
- **A server that speaks only stdio** needs a bridge program that serves it over HTTPS as `mcpack-tool`. MCPack doesn't supply one.
- **Any local user can stop the service** by taking the port while the server is down. Calls are then answered as not sent, and stderr names the certificate.
- **Any local user can fill a shared disk,** and under 64 MiB free the gate refuses calls. Give `/srv/mcpack-tool` a file system of its own, or a quota.
- **In a container,** publish the server's port on `127.0.0.1`, name that address, and mount none of the gate's directories.

A TLS front, a stdio bridge and a server in a container are advice: the CI job doesn't build them.

## `mcpack enforce check`

A dry run of the file and account checks for one gate user, to run before the first start:

```
mcpack enforce check [--gate-user <name|uid>] [--policy-root <dir>] [--journal <dir>] [--keys <file>] [--manifest <file>]
                     [--wrapper <file>] [--service-file <file>] [--script <file>] [--upstream-code <p>]... [--path <p>]... [--secret <file>]... [--ca <file>]... [--json]
```

- **Which user it judges.** Without `--gate-user`, the user running it, which must not be root (`root` fails). With `--gate-user`, that account, whoever runs the command: `root` judges its ID, `privileges` its groups (`id -Gn <user>`), `owner` and `mode` its ID, `sudo` the grants that let another user run as it. The capability sets belong to a process, so for another account they're `not run here`.
- **What it runs:** `root`, `privileges`, `owner`, `mode`, `secrets`, `sudo`, `wsl`. `secrets` judges the files `--keys` and `--secret` name, and is `not run here` without either. Paths: `--journal`, `--keys`, `--manifest`, `--path` and `--secret` are private; `--wrapper`, `--service-file`, `--script` (with its code tree), `--upstream-code` and `--ca` are trusted. `--secret` is a credential file, one that `secretFiles` or `secretHeaders` names: it must be a regular file, [in memory](#keys-at-rest). Give it once for each; a file named twice is judged once. `--path` is for any other private path, and doesn't accept one below `/dev/shm`. `--ca` is a [remote tool server's](#a-remote-tool-server) `caFile`, which must be a regular file and not a link; give it once for each remote server (each file is judged, and `owner` and `mode` each name the first one that fails; a file named twice is judged once). `sudo` is judged against `--wrapper`; without it, any grant is "something other than the launcher".
- **What it can't run:** `ancestor_user`, `launcher`, `upstream`, `developer_approver` and `declaration` are about the gate's own process and configuration. It prints them as `not run here`, a word only this command prints.
- **It reads declarations from `config.enforce` only, and has no flag to give one.** So on WSL `wsl` fails there unless the configuration the gate reads declares `windowsSideTrusted`.
- **Unprivileged, `sudo` reads `unreadable`.** The gate's user (and any ordinary user) can't read `/etc/sudoers`. `unreadable` is listed and isn't a failure. Run as root, it reads `sudoers`. `--policy-root <dir>` reads `sudoers`, its includes, `doas.conf`, `nsswitch.conf` and `sudo.conf` from `<dir>/etc/` instead, to audit a staged policy, and must name an existing directory.
- **Exit codes:** 0 no check it ran failed, 1 a check failed (an unreadable path or listing included), 2 usage error, 4 I/O error. **Exit 0 still lists every `unreadable`, `declared` and `not run here` item**, so a clean exit never reads as "everything verified".
- **`--json`** prints `{ "checks": [{ "id", "status", "detail" }] }`. The text is documented; a stable machine interface isn't promised in 2.0.

A run on a development machine (the account's home directory name is changed; this account is in the `sudo` group, runs WSL, and keeps its code in its own home):

```
$ mcpack enforce check
root pass
privileges fail (the gate's user is in group "sudo")
ancestor_user not run here: it judges the gate's own process, which doesn't exist yet
owner fail (/home/dev belongs to user 1000)
mode pass
secrets not run here: it judges key and credential files, and neither --keys nor --secret names one
launcher not run here: it judges the gate's own process, which doesn't exist yet
upstream not run here: it judges the configuration's proxy upstreams, which this command isn't given
sudo unreadable: /etc/sudoers can't be read
wsl fail (this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true)
developer_approver not run here: it judges the gate's configuration, which this command isn't given
declaration not run here: it judges config.enforce.declaration, which this command isn't given
enforce check: failed: privileges, owner, wsl.
$ echo $?
1
```

A staged policy checked against the gate user `nobody`, with the reference grant for it (`--policy-root` and `--wrapper`), shows `sudo pass`:

```
$ mcpack enforce check --gate-user nobody --policy-root ./staged --wrapper /usr/local/sbin/mcpack-gate-launcher
…
sudo pass
```

## The `sudo` and `doas` reader

The `sudo` check reads `/etc/sudoers` and every file its `@include`, `#include`, `@includedir` and `#includedir` lines name, `/etc/doas.conf`, `/etc/nsswitch.conf` and `/etc/sudo.conf`. It resolves aliases, matches `%group` and `(:group)` through NSS, and evaluates every applicable `Defaults` (global, user-, run-as-, host- and command-scoped, and `runas_default`). It judges grants **for the gate's user**.

A grant passes only when it lets another user run `launcher.wrapper` as the gate's user, **with no arguments** (`""` for `sudo`, bare `args` for `doas`) **and none of the caller's environment** (no `SETENV`, `keepenv` or `setenv`; no applicable `!env_reset` or `setenv`; no `env_keep` that names or globs a launch-sensitive name: `NODE_*`, `N*`, `*`, `PATH` and `HOME` all count, `LC_*` and `LANG` don't), **and an applicable `secure_path`**: `sudo` keeps the caller's `PATH` otherwise.

- **Order isn't modelled.** Both tools let the last match decide, and a negation (`!cmd`) or a later `doas` `deny` can narrow a grant. The reader judges each grant as if nothing later removed it, so a superseded grant still fails. Write a policy that needs no later exception.
- **A command-scoped `Defaults` counts wherever its path may be the launcher.** `sudo` matches a path by its file name, then its directory resolved, so `Defaults!//usr/local/sbin/mcpack-gate-launcher`, a `..` or a linked directory reach the launcher, and so does a `Cmnd_Alias` entry with a digest (`sha256:…`) when the digest is the launcher's. A loosening on any path with the launcher's file name fails a launcher grant; a `secure_path` counts there only on `launcher.wrapper` exactly, with no digest. `sudo` 1.9.15 refuses a digest written in `Defaults!` itself (a syntax error), and the reader can't judge one.
- **Four places where the reader is stricter than the signed text,** each fail-closed: `env_file`, `restricted_env_file` and `runchroot` (or `CHROOT=`) loosen a launcher grant, so a grant under one fails; and `env_check` counts like `env_keep`. A file with CRLF line ends is refused, and a construct it can't read is "can't be judged".
- **`/etc/sudo.conf` is read.** A `Plugin` line other than the default policy (`sudoers_policy sudoers.so` with nothing after it) or sudo's own `sudoers_io` and `sudoers_audit`, and a `Path plugin_dir` line, name a policy other than `/etc/sudoers`: `sudo` reads `unreadable`, as it does for a `sudoers:` source other than `files`, and you declare `agentCannotBecomeGateUser`. `Set developer_mode` on **fails**. A line it doesn't know can't be judged (`fail`).
- **An administrator's right is `declared`:** a run-as list `ALL` or root (explicit or by default), or `doas` `as root`. An omitted run-as list fails when `runas_default` names a user other than root.

### macOS: the stock `sudoers` keeps `HOME`

macOS's stock `/etc/sudoers` has

```
Defaults env_keep += "HOME MAIL"
```

The reader doesn't model order, so a later `env_keep -= HOME` can't undo it: `sudo` fails for a launcher grant until `HOME` is removed from that stock line. Edit it with `visudo` (not by hand):

```sh
sudo visudo
```

and change the line to

```
Defaults env_keep += "MAIL"
```

The edit was made on a real `macos-15` machine on 2026-12-23, whose stock line read as above; the text may vary by macOS release. The check's answer was verified against a staged policy carrying the line, which fails with `HOME` in it and passes with it removed.

## Platforms

**Linux** is the platform the `separate-user` CI job runs (Ubuntu, with an unprivileged agent account).

**macOS: enforce mode doesn't start in 2.0** ([issue #13](https://github.com/LoomLabs-Venture-Studio/MCPack/issues/13)). macOS adds a variable, `__CF_USER_TEXT_ENCODING`, to Node's environment even under `env -i`, and the `launcher` check refuses any name `launcher.env` doesn't list. The gate exits without serving anything. Watch mode works. The key file is refused on macOS whatever happens to that fault, because MCPack can't tell there whether a file is in memory ([keys at rest](#keys-at-rest)): give `config.keys` a `KeyProvider` of your own. What follows is the layout for when the fault is fixed.

It needs a root-owned Node and a layout outside Homebrew's prefix (Homebrew's belongs to the administrator who installed it, who can write it, so Node fails `owner`). Install Node for the gate from the official release archive, unpacked by root into a root-owned directory (`sudo tar -xzf node-v22.23.3-darwin-arm64.tar.gz -C /opt/mcpack-gate/node --strip-components 1`, then `chown -R root:wheel` and `chmod -R go-w`), so `command[0]` is `/opt/mcpack-gate/node/bin/node`. Put the code there too, the launcher in a root-owned directory such as `/opt/mcpack-gate/bin` (not `/usr/local`, where Homebrew lives), and the private files under a root-owned parent (`/var/mcpack-gate`: `/var` is a root-owned link to `/private/var`, which the path check allows). Fix the stock `sudoers` line above, then run `mcpack enforce check` as the gate's user. On a GitHub-hosted Mac the accounts, the layout, the grant and `mcpack enforce check` passed ([the results](#trying-it-on-your-machine)); nothing after the gate's start is verified on macOS.

**WSL** (Windows through WSL 2): enforce mode on WSL is **experimental, not verified on a real machine**. Keep both sets of paths on the distribution's own Linux file system, not under `/mnt/c` (a `drvfs` or `9p` mount reports owners and modes Linux doesn't enforce, and `owner` fails there). The check marks WSL by its kernel release, `/proc/version`, a `WSLInterop` entry or `/run/WSL`, and `wsl` is `declared` only with `windowsSideTrusted`: you vouch that every Windows account that can start processes in the distribution is trusted. **Unverified:** whether a Windows-side process can start a process in the distribution as a chosen Linux user without a password (`wsl.exe -u <user>`). Until it is verified, WSL needs `windowsSideTrusted`, and this page makes no claim for WSL beyond that.

**Native Windows** isn't supported; the journal is POSIX only. Run the server inside WSL, where enforce mode is **experimental, not verified on a real machine**.

### A service manager

Give the service a pause between restarts (`RestartSec=`): a start that fails and is restarted at once holds the journal's write lock for most of the time, and the copies that serve refuse calls.

An HTTP gate starts the same launcher from a root-owned unit file that sets the gate's user. Name the unit in `launcher.serviceFile`, so the check requires it to be root's and not writable by group or others. **Unverified on a real machine** (the CI job tries a transient system service as a spike):

```ini
# /etc/systemd/system/mcpack-gate.service (root:root 0644)
[Service]
User=mcpack-gate
Group=mcpack-gate
ExecStart=/usr/local/sbin/mcpack-gate-launcher
```

On macOS the equivalent is a root-owned property list in `/Library/LaunchDaemons` with `UserName` set to the gate's user and the launcher as its `ProgramArguments`; the system service manager refuses a non-root-owned property list anyway. A user-level service manager (a unit or agent the gate's own user owns) fails `ancestor_user` or `owner`, since the gate's user could then change how it is started.

## Trying it on your machine

[A real-machine run of enforce mode](enforce-live-run.md) is the runbook for building this page's reference layout on a real WSL machine (optional) or a real Mac (which stops at the start today, [issue #13](https://github.com/LoomLabs-Venture-Studio/MCPack/issues/13)), starting a gate through the grant and the launcher, and ending with a copy serving in enforce mode: the startup line says the check passed, `metrics().copy.mode` is `'enforce'` with nothing failed, and a start by the gate's own user is refused naming `ancestor_user`. A script collects the evidence into one file with no secret in it, and a cleanup section removes every test account, file and grant. Neither run is required for 2.0.

The marks that say **unverified** on this page (WSL's Windows-side start, macOS, a service file) stay until the matching row below says `pass`. A row is filled in from the capture file the run writes. The WSL run isn't required for 2.0: enforce mode on WSL is **experimental, not verified on a real machine**.

| Machine | What the run settles | Result | Date | MCPack commit | Capture |
|---|---|---|---|---|---|
| WSL 2 (Ubuntu) | Whether a Windows-side process can start a process as a chosen Linux user without a password (`wsl.exe -u`); the reference layout and launcher under real `sudo`; enforce mode with `windowsSideTrusted`. Not required for 2.0; experimental, not verified on a real machine | not run | | | |
| macOS 15 (Apple Silicon, GitHub-hosted) | The layout under `/private/var`, accounts made with `dscl`, the stock `sudoers` edit that removes `HOME` from `env_keep`, the root-owned Node archive; enforce mode with `wsl` `pass`. Not required for 2.0 | **fail** at step 11: `launcher` refuses `__CF_USER_TEXT_ENCODING` ([issue #13](https://github.com/LoomLabs-Venture-Studio/MCPack/issues/13)). Steps 1 to 10 passed; later steps unproven | 2026-12-23 | `9a73b0f` (the code of `7827195`) | [run](https://github.com/LoomLabs-Venture-Studio/MCPack/actions/runs/51237879137) |

A service file (`launcher.serviceFile`) isn't part of these runs and stays **unverified**.

## Approvals

- **Verified approver tokens only.** Approvals come over the approver listener with a token verified for the approver audience ([approvals](approvals.md)). **`config.developerApprover` refuses an enforce start** (`developer_approver`): in 2.0 it approves nothing (a watch copy makes no holds, so it has nothing to approve), and it is kept for 2.1's same-user work.
- **The channel is the journal's Unix socket,** `<journal.dir>/approver/approver.sock`, in the gate's private directory, which the agent can't list or bind in. A connector beside MCPack (`runApprovalConnector`) runs as the gate's user and checks, before each request, that the socket is its own user's, not a link, in a 0700 directory of its own.
- **From another machine:** a TLS-terminating proxy run as the gate's user, with **the same socket** as its backend. **A real token never goes to a loopback port:** loopback TCP stays for tests and same-user development, since any local process can take a port first. Across a restart or a listener failover nothing else can take the socket.
- **No temporary-directory fallback in enforce mode.** A socket path past 103 bytes falls back to `<tmpdir>/mcpack-<uid>/<deployment.id>.sock` in other modes, under a world-writable parent. An enforce copy refuses it: `MCPack: the approver socket would be under a temporary directory; give createApproverListener({ socketPath }) a path under a directory the enforce check accepts, or shorten journal.dir.` A given `socketPath`'s directory is held to the private set's rules.
- The approver is an account no agent uses (`approvalsFromElsewhere`), and its decision on a hold made for its own person is refused (`self_approval`).

## What startup prints

To stderr, never stdout (a stdio gate's stdout is the protocol), once per copy.

Enforce mode, every check passed (the `declared` and `unreadable` items are named, never `pass`):

```
MCPack: enforce mode: the separate-OS-user check passed: root pass; privileges pass; ancestor_user pass; owner pass (12 paths); mode pass; secrets declared; launcher pass; upstream pass; sudo unreadable (config.enforce.declaration covers it); wsl pass; developer_approver pass; declaration pass. Tamper alarm: remote.
```

`Tamper alarm:` is `remote`, `local (not off-machine)` or `none`. A local store never counts as off-machine, and no store changes the mode. An `upstream` that was judged under `declaredPrograms`, or that is a remote server, prints `upstream declared`, and `wsl` with `windowsSideTrusted` prints `wsl declared`.

Enforce mode, a failed check, in the order of the table above (startup is refused and nothing was started or read):

```
MCPack: config.enforce is given, but the separate-OS-user check failed: <id> (<detail>); <id> (<detail>). MCPack doesn't fall back to watch mode: fix these, or remove config.enforce to run in watch mode. See docs/enforce-mode.md.
```

Watch mode: [the watch line](watch-mode.md#the-report-in-watch).

The same facts are in `handle.metrics().copy`: `mode` (`'enforce'` with `config.enforce`, else `'watch'`) and `enforcement` (`{ checked, failed }`: whether the check ran, and the IDs that failed, an open set; empty in enforce mode). The journal's `writer` record carries both, and `mcpack journal verify` prints one `writer:` line for each, for example `writer 3, generation 7, mode watch, failed ancestor_user launcher declaration`.

## Moving from watch to enforce

- **Give `config.enforce`, raise the manifest's generation, and start** ([configuration generations](journal.md#configuration-generations)). The mode is in the configuration fingerprint, so two copies of one generation in different modes are refused, and a new generation of the other mode supersedes the older copies. Each older copy learns of it at its next catch-up, drains, and exits 75 once its dispatched calls settle. **Stop every older copy first** for a clean change.
- **A watch copy has no handler timeout.** It forwards as a gate-off run does, so a superseded watch copy exits only when its calls settle.
- **Rehearse with separate accounts and credentials.** A watch rehearsal forwards every call, so rehearse a protected deployment as its own deployment (its own `deployment.id`, journal and keys), **with its own accounts and credentials** (a test account at the upstream's service, its own secret files), or as a watch generation before the enforce one, never beside it, and never with the production credentials.
- **Every copy reads the same configuration** and the same spelling of `journal.dir`.
- **`UNAVAILABLE`.** A call hold or plan whose commit didn't resolve (a durable timeout or a journal failure) answers `UNAVAILABLE: The server couldn't confirm whether this call was recorded. If it was, it may still be held for approval and run. (decision <id>)`, in both modes, with no record and no advice to retry: the batch may still land as an ordinary hold or plan. An `authorized` record is permission, not dispatch: a call is dispatched only once its record's commit resolved `ok`, and a `denied` record with the same `decisionId` means it never ran. See [approvals](approvals.md#what-mcpack-records).
- **If a check fails,** the fix is the detail's: make the path root's or the gate user's, take the group off the account, remove the grant that is more than the launcher, or start the gate through the launcher.

## Not in this release

- Native Windows. Use WSL, where enforce mode is experimental, not verified on a real machine.
- Copies of one deployment on several machines: every copy of a deployment runs on one machine and shares one `journal.dir`.
- Changing or blocking a tool's response. A risk engine of your own can [score and mark an answer](contracts.md#35-the-response-hook-public-stable); watch mode and enforce mode decide on the request ([limits](limits.md#what-the-gate-doesnt-cover)).
- A Python-aware program form: a Python upstream runs in enforce mode as a [declared program](#declared-programs).
- A guarantee against an administrator, or against a machine that lies to the check: see [what the check proves](#what-the-check-proves-and-what-it-doesnt).
