# A real-machine run of enforce mode (v2.0)

This page is the runbook for real runs of [enforce mode](enforce-mode.md) on two machines, macOS and WSL. **Neither is required for 2.0.** On macOS the run **stops at step 11 today**, because enforce mode doesn't start there ([issue #13](https://github.com/LoomLabs-Venture-Studio/MCPack/issues/13)). Enforce mode on WSL is **experimental, not verified on a real machine**. Each run builds the reference layout on the machine, starts a gate through the documented grant and launcher, and must end with **a copy serving in enforce mode**: the startup line says the separate-OS-user check passed, `metrics().copy.mode` is `'enforce'` with nothing failed, and a start by the gate's own user is refused naming `ancestor_user`. A script writes everything the review needs into one file with no secret in it.

> **Status.** v2.0 is in progress and not on npm yet. This is a test of the check on real machines, not a deployment guide: the accounts, files and grant it makes are for the test, and a [cleanup](#cleanup) section removes every one of them. Nothing is sent anywhere. The commands follow the repository's `separate-user` CI job. The parts that need no account and no root (the build, the package install, the keys, the manifest hash, the gate's start in watch mode, the launcher text, `mcpack enforce check` on a staged policy, the capture script on fixtures) were run on Linux as an ordinary user; everything that creates an account, edits `sudoers` or writes under `/opt`, `/srv`, `/etc` or `/private/var` has not run on a real machine, which is what these runs are for. The steps marked **unverified** are the ones with a known gap.

## Read this first

- **Where to start.** The Mac: [The macOS run](#the-macos-run). The WSL machine, if you choose to run it: [The WSL run](#the-wsl-run). Each ends by sending you to the [common steps](#common-steps-both-machines), then the [capture](#step-14-capture-what-happened), the [record](#record-the-result) and the [cleanup](#cleanup).
- **Keep one terminal open for a whole run.** The variables and the three functions you paste first live in that terminal. If you close it, paste the leg's variables block and the functions block again. On macOS, type `bash` first: the commands are written for bash 3.2 or newer, and macOS's default shell is zsh.
- **What it needs.** An administrator account (it uses `sudo`), network access, `git`, `curl`, and any Node 22.13 or newer with npm to build MCPack (your own Node; the gate gets its own, root-owned).
- **No personal values.** Every value below is real and meant to be pasted as it is. The only choice is the branch, `MCPACK_BRANCH`, which is the phase branch until it merges (then `main`).
- **Every step says what success prints.** If a step prints something else, **stop, don't fix it by hand**: run the [capture](#step-14-capture-what-happened) anyway (it reports each check as it finds it), send what it writes and the failing command's output, and then [clean up](#cleanup).
- **Risky steps say how to undo them.** They are the ones that create accounts, write under `/etc`, `/opt`, `/srv` or `/private/var`, and (macOS) edit `sudoers`. The [cleanup](#cleanup) removes everything in one pass.
- **About 20 minutes**, most of it the build and the download.

What the capture never does: read a key file, a token or a secret file; dump an environment (it reads the gate's environment variable **names** only); copy a line of a shape it doesn't know. It scans the finished text for key-shaped strings and, if it finds one, writes nothing.

## The WSL run

**Optional:** 2.0 doesn't require this run. Until someone does it, enforce mode on WSL is **experimental, not verified on a real machine**.

This machine is Ubuntu on WSL 2. Both sets of paths stay on the distribution's own Linux file system. This run also answers an open question ([the WSL paragraph](enforce-mode.md#platforms)): whether a Windows-side process can start a process in the distribution as a chosen Linux user without a password. Until it is answered, WSL needs `windowsSideTrusted`, and so does this run.

### Step 1. Variables and functions

```bash
MCPACK_BRANCH=feat/21a-enforce-watch-meta
WORK="$HOME/mcpack-live-run"
MCPACK_REPO="$WORK/MCPack"
NODE_VERSION=22.23.3
case "$(uname -m)" in x86_64) NODE_ARCH=x64 ;; aarch64 | arm64) NODE_ARCH=arm64 ;; esac
NODE_ARCHIVE="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
SHA256_CHECK="sha256sum -c -"
ROOT_GROUP=root
NODE_DIR=/opt/mcpack-node
GATE_DIR=/opt/mcpack-gate
GATE_HOME=/srv/mcpack-gate
LAUNCHER=/usr/local/sbin/mcpack-gate-launcher
KEYS_DIR=/run/mcpack-keys
WSL_TRUSTED=true
```

Then the functions (the same on both machines):

```bash
PRIV="$GATE_HOME/private"
NODE="$NODE_DIR/bin/node"
as_gate()  { ( cd / && sudo -u mcpack-gate /usr/bin/env -i PATH=/usr/bin:/bin HOME=/ "$@" ); }
as_agent() { ( cd / && sudo -u mcpack-agent "$@" ); }
mcpack()   { as_gate "$NODE" "$GATE_DIR/node_modules/@llvs/mcpack/dist/bin/mcpack.js" "$@"; }
echo "$NODE_ARCHIVE"
```

Success prints `node-v22.23.3-linux-x64.tar.xz` (or `arm64` on an ARM machine). Nothing has been created yet.

`as_gate` runs a command as the gate's user with an empty environment, from `/` (the gate's user can't use your working directory). `as_agent` runs one as the account your MCP client stands for. `mcpack` runs MCPack's command as the gate's user.

### Step 2. The two accounts

```bash
sudo useradd --system --user-group --home-dir "$GATE_HOME" --no-create-home --shell /usr/sbin/nologin mcpack-gate
sudo useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin mcpack-agent
id mcpack-gate
id mcpack-agent
```

Success prints two lines like `uid=998(mcpack-gate) gid=998(mcpack-gate) groups=998(mcpack-gate)` (the numbers differ). Neither account has a password or a login shell. **Undo:** `sudo userdel mcpack-agent; sudo userdel mcpack-gate` (the [cleanup](#cleanup) does it).

### Step 3. Can the Windows side start a process as a Linux user?

`wsl.exe` is Windows' own program, and running it from inside WSL goes through the same Windows-side path a Windows process takes:

```bash
mkdir -p "$WORK"
{
  echo "wsl.exe -u mcpack-gate, started from the Windows side:"
  /mnt/c/Windows/System32/wsl.exe -d "$WSL_DISTRO_NAME" -u mcpack-gate -- /usr/bin/id 2>&1 | tr -d '\000\r'
  echo "exit ${PIPESTATUS[0]}"
} | tee "$WORK/wsl-interop.txt"
```

Success prints three lines: the heading, then `uid=998(mcpack-gate) gid=998(mcpack-gate) groups=998(mcpack-gate)`, then `exit 0`, with **no password prompt**. That is the answer "yes": any Windows account that can run `wsl.exe` can run code here as any Linux user. It is why this page's gate declares `windowsSideTrusted`, and why [the WSL paragraph](enforce-mode.md#platforms) says so. Any other output (a password prompt, a "no distribution" message, a non-zero exit) is the answer too: leave it as it is; the capture records the file.

To run the same question from a real Windows window, print the line and paste it into PowerShell:

```bash
echo "wsl.exe -d $WSL_DISTRO_NAME -u mcpack-gate -- /usr/bin/id"
```

It should print the same `uid=` line and ask for no password. Nothing was changed by either command.

Now go to the [common steps](#common-steps-both-machines). The WSL leg then returns here only for [its cleanup](#cleanup-wsl).

## The macOS run

This Mac is Apple Silicon unless `uname -m` says `x86_64` (the commands pick the right Node archive either way). macOS's system volume is sealed, so there is no `/srv` and no `/opt`: the reference layout lives under `/private/var` instead (`/var` is a link to it). Its shape is Q3's: the gate's `HOME` (`/private/var/mcpack-gate`) is root's, mode 0755, and the gate user's private directory is inside it, mode 0700. Node and the code are root's, in `/private/var/mcpack-code`, never in Homebrew's prefix (its owner is the administrator who installed it, so Node would fail `owner`). **Unverified on a real Mac:** the account commands, the `sudoers` edit and every path in this leg.

### Step 1. Variables and functions

```bash
bash
```

Then, in the new bash:

```bash
MCPACK_BRANCH=feat/21a-enforce-watch-meta
WORK="$HOME/mcpack-live-run"
MCPACK_REPO="$WORK/MCPack"
NODE_VERSION=22.23.3
case "$(uname -m)" in x86_64) NODE_ARCH=x64 ;; arm64 | aarch64) NODE_ARCH=arm64 ;; esac
NODE_ARCHIVE="node-v$NODE_VERSION-darwin-$NODE_ARCH.tar.gz"
SHA256_CHECK="shasum -a 256 -c -"
ROOT_GROUP=wheel
NODE_DIR=/private/var/mcpack-code/node
GATE_DIR=/private/var/mcpack-code/gate
GATE_HOME=/private/var/mcpack-gate
LAUNCHER=/private/var/mcpack-code/bin/mcpack-gate-launcher
KEYS_DIR=/private/var/mcpack-gate/private
WSL_TRUSTED=false
```

```bash
PRIV="$GATE_HOME/private"
NODE="$NODE_DIR/bin/node"
as_gate()  { ( cd / && sudo -u mcpack-gate /usr/bin/env -i PATH=/usr/bin:/bin HOME=/ "$@" ); }
as_agent() { ( cd / && sudo -u mcpack-agent "$@" ); }
mcpack()   { as_gate "$NODE" "$GATE_DIR/node_modules/@llvs/mcpack/dist/bin/mcpack.js" "$@"; }
echo "$NODE_ARCHIVE"
```

Success prints `node-v22.23.3-darwin-arm64.tar.gz` (`x64` on an Intel Mac). Nothing has been created yet.

### Step 2. The two accounts

First check that the IDs this page uses are free. Both commands must print nothing:

```bash
dscl . -list /Users UniqueID | awk '$2 == 480 || $2 == 481'
dscl . -list /Groups PrimaryGroupID | awk '$2 == 480 || $2 == 481'
```

If either prints a line, stop and send it. Then:

```bash
sudo dscl . -create /Groups/mcpack-gate PrimaryGroupID 480
sudo dscl . -create /Groups/mcpack-agent PrimaryGroupID 481
sudo dscl . -create /Users/mcpack-gate UniqueID 480
sudo dscl . -create /Users/mcpack-gate PrimaryGroupID 480
sudo dscl . -create /Users/mcpack-gate UserShell /usr/bin/false
sudo dscl . -create /Users/mcpack-gate RealName "MCPack test gate"
sudo dscl . -create /Users/mcpack-gate NFSHomeDirectory "$GATE_HOME"
sudo dscl . -create /Users/mcpack-gate IsHidden 1
sudo dscl . -create /Users/mcpack-agent UniqueID 481
sudo dscl . -create /Users/mcpack-agent PrimaryGroupID 481
sudo dscl . -create /Users/mcpack-agent UserShell /usr/bin/false
sudo dscl . -create /Users/mcpack-agent RealName "MCPack test agent"
sudo dscl . -create /Users/mcpack-agent NFSHomeDirectory /var/empty
sudo dscl . -create /Users/mcpack-agent IsHidden 1
id mcpack-gate
id mcpack-agent
```

Success prints two lines starting `uid=480(mcpack-gate) gid=480(mcpack-gate) groups=480(mcpack-gate),` and `uid=481(mcpack-agent) gid=481(mcpack-agent) groups=481(mcpack-agent),`, each followed by macOS's usual groups (`everyone`, `localaccounts` and others; none of them `admin`). Neither account has a password, so neither can log in. **Undo:** the `dscl . -delete` lines in the [macOS cleanup](#cleanup-macos).

### Step 3. The stock `sudoers` keeps `HOME`

macOS's stock `/etc/sudoers` has a line that keeps the caller's `HOME`, and the check refuses a launcher grant while it does ([why](enforce-mode.md#macos-the-stock-sudoers-keeps-home)). Keep **a second terminal with a root shell (`sudo -s`) open** until this step has succeeded: a broken `sudoers` locks `sudo` out, and the root shell is the way back. Then:

```bash
mkdir -p "$WORK"
sudo cp -p /etc/sudoers /etc/sudoers.mcpack-backup
sudo cat /etc/sudoers | sed 's/env_keep += "HOME MAIL"/env_keep += "MAIL"/' > "$WORK/sudoers.new"
diff <(sudo cat /etc/sudoers) "$WORK/sudoers.new"
```

Success prints exactly one line removed (it starts `<` and ends `env_keep += "HOME MAIL"`) and one added (it starts `>` and ends `env_keep += "MAIL"`). If `diff` prints **nothing**, the stock line reads differently on this macOS release: stop, run `sudo grep -n HOME /etc/sudoers`, send its output, and skip to the [cleanup](#cleanup-macos). If it prints anything else, stop and send it. Then check the file and install it:

```bash
sudo /usr/sbin/visudo -cf "$WORK/sudoers.new"
sudo install -o root -g wheel -m 0440 "$WORK/sudoers.new" /etc/sudoers
sudo /usr/sbin/visudo -c
```

Success prints `parsed OK` after the new file's name, then `/etc/sudoers: parsed OK` (and the same for each included file). **Undo:** `sudo install -o root -g wheel -m 0440 /etc/sudoers.mcpack-backup /etc/sudoers`. The [macOS cleanup](#cleanup-macos) does it and removes the backup.

Now go to the [common steps](#common-steps-both-machines); the macOS leg returns here for [its cleanup](#cleanup-macos).

## Common steps (both machines)

Run these in the terminal that holds your leg's variables.

### Step 4. Get the code and build it

```bash
mkdir -p "$WORK"
git clone --branch "$MCPACK_BRANCH" https://github.com/LoomLabs-Venture-Studio/MCPack.git "$MCPACK_REPO"
( cd "$MCPACK_REPO" && npm ci && npm run build && npm pack --pack-destination "$WORK" )
TARBALL="$(ls "$WORK"/llvs-mcpack-*.tgz)"
echo "$TARBALL"
```

Success prints the path of one `llvs-mcpack-1.1.1.tgz` (the version in `package.json` until the release). This step runs as you and changes nothing outside `$WORK`. If the `git clone` fails because `$WORK/MCPack` exists, run `rm -rf "$WORK/MCPack"` and try again.

### Pre-check. The modes above the gate's code

MCPack's `mode` check refuses a trusted path when any directory above it is writable by group or others, because that user could swap what lies below. Some images leave `/opt` writable (GitHub's `ubuntu-24.04` runner does, and the `separate-user` CI job's first real run stopped on it). Print the modes now, before anything is installed:

```bash
case "$(uname -s)" in Darwin) STAT_FMT=(-f '%Lp %Su:%Sg %N') ;; *) STAT_FMT=(-c '%a %U:%G %n') ;; esac
for target in "$NODE_DIR" "$GATE_DIR" "$GATE_HOME" "$LAUNCHER" /usr/bin; do
  d="$target"
  while [ "$d" != / ] && [ ! -e "$d" ]; do d="$(dirname "$d")"; done
  while :; do stat "${STAT_FMT[@]}" "$d"; [ "$d" = / ] && break; d="$(dirname "$d")"; done
done | sort -u
```

Success prints each directory with its mode and owner. Every one an install will pass through must be `root` (or the administrator group on macOS, `wheel`) with a mode whose group and other digits have no 2, 3, 6 or 7 (for example `755`). A directory that fails this is the machine's, not this run's: fix it with `sudo chmod go-w` on that directory and note which one in the capture's notes; do not go on with a writable one, because Step 10 will report `mode fail` naming it, by design.

### Step 5. Node for the gate, root-owned

The gate's Node must be root's: your own (nvm's, Homebrew's) belongs to you, and the check would refuse it. Download the official archive and check it against the published digest:

```bash
cd "$WORK"
curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/$NODE_ARCHIVE"
curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
grep " $NODE_ARCHIVE\$" SHASUMS256.txt | $SHA256_CHECK
```

Success prints `node-v22.23.3-linux-x64.tar.xz: OK` (the darwin name on a Mac). Then unpack it as root, with its directories:

```bash
sudo install -d -o root -g "$ROOT_GROUP" -m 0755 "$NODE_DIR" "$GATE_DIR" "$GATE_HOME" "$(dirname "$LAUNCHER")"
sudo tar -xf "$WORK/$NODE_ARCHIVE" -C "$NODE_DIR" --strip-components 1
sudo chown -R root:"$ROOT_GROUP" "$NODE_DIR"
sudo chmod -R a+rX,go-w "$NODE_DIR"
"$NODE" --version
```

Success prints `v22.23.3`. **Undo:** the cleanup.

### Step 6. Install the gate's code

MCPack and its SDK peers go in as root, at the versions the repository's lockfile tests, with no install scripts. The gate and its counting upstream (the end-to-end example's) come from your checkout:

```bash
NPM_CACHE="$(sudo mktemp -d)"
sudo "$NODE" "$NODE_DIR/lib/node_modules/npm/bin/npm-cli.js" install --prefix "$GATE_DIR" --cache "$NPM_CACHE" --omit=dev --ignore-scripts --no-audit --no-fund "$TARBALL" @modelcontextprotocol/server@2.6.0 @modelcontextprotocol/client@2.6.0
sudo rm -rf "$NPM_CACHE"
sudo cp "$MCPACK_REPO/test/harness/enforce-live/gate.mjs" "$MCPACK_REPO/examples/e2e/counting-upstream.mjs" "$MCPACK_REPO/examples/e2e/counting-tools.mjs" "$GATE_DIR/"
```

Success: npm prints `added 16 packages` (or close to it). Then the deployment file, which the gate reads. It holds the launcher's facts as `config.enforce.launcher` states them, the private directory, the key file's directory, and whether you vouch for WSL's Windows side:

```bash
sudo tee "$GATE_DIR/deployment.json" > /dev/null <<EOF
{
  "private": "$PRIV",
  "keys": "$KEYS_DIR",
  "windowsSideTrusted": $WSL_TRUSTED,
  "launcher": {
    "wrapper": "$LAUNCHER",
    "cwd": "$GATE_HOME",
    "command": ["$NODE", "--disable-sigusr1", "$GATE_DIR/gate.mjs"],
    "env": { "PATH": "$NODE_DIR/bin:/usr/bin:/bin", "HOME": "$GATE_HOME" }
  }
}
EOF
cat "$GATE_DIR/deployment.json"
```

Success prints that JSON with your leg's paths. `windowsSideTrusted` is `true` on WSL and `false` on macOS.

### Step 7. The launcher

The reference launcher of [the enforce page](enforce-mode.md#the-launcher), with this leg's paths (`--disable-sigusr1` needs Node 22.14.0 or later; on 22.13 take it out here and in step 6). Write it to a staging file first, then install it as root:

```bash
cat > "$WORK/mcpack-gate-launcher" <<EOF
#!/bin/sh
# Run as mcpack-gate, with no arguments, by sudo or doas, or by a system service manager. Root-owned; so is everything it runs.
[ "\$#" -eq 0 ] || exit 64
exec /usr/bin/env -i PATH=$NODE_DIR/bin:/usr/bin:/bin HOME=$GATE_HOME /bin/sh -c '
umask 077
ulimit -c 0
cd $GATE_HOME || exit 1
exec /usr/bin/env -u OLDPWD -u PWD -u SHLVL $NODE --disable-sigusr1 $GATE_DIR/gate.mjs'
EOF
sudo install -o root -g "$ROOT_GROUP" -m 0755 "$WORK/mcpack-gate-launcher" "$LAUNCHER"
as_gate "$LAUNCHER" x; echo "exit $?"
```

Success prints `exit 64`: the launcher refuses any argument. Nothing was started.

### Step 8. The private directory, the keys and the manifest

The private directory is the gate user's alone (mode 0700); the deployment keys are made by the gate's user (the key file is mode 600, and `keys init` prints key IDs, never a key). On WSL the key file goes to `/run/mcpack-keys`, which is in memory (`tmpfs`), in a directory that is also the gate user's alone: a restart of the distribution empties it, and this test keeps no copy, so after one, [clean up](#cleanup) and start again. macOS has no such directory, so there the key file stays in the private directory. The manifest is the end-to-end example's, which seals a rulebook and pins the counting upstream's two tools; its hash is pinned where only root can change it:

```bash
sudo install -d -o mcpack-gate -g mcpack-gate -m 0700 "$PRIV" "$KEYS_DIR"
[ "$(uname -s)" = Darwin ] || stat -f -c %T "$KEYS_DIR"
mcpack keys init "$KEYS_DIR/keys.json"
sudo install -o mcpack-gate -g mcpack-gate -m 0600 "$MCPACK_REPO/examples/e2e/manifest.json" "$PRIV/manifest.json"
mcpack manifest hash "$PRIV/manifest.json" | sudo tee "$GATE_DIR/manifest.sha384"
```

Success prints, on WSL only, `tmpfs` (anything else: stop), then a line starting `wrote ` and ending `request r1, requestState s1, content c1, webhook w1, principal p1`, then `sha384:` followed by 96 hex digits.

Then make every file of the code tree root's and readable, and none group- or other-writable (your `sudo`'s umask may have made some files too closed for the gate's user to read):

```bash
sudo chown -R root:"$ROOT_GROUP" "$NODE_DIR" "$GATE_DIR"
sudo chmod -R a+rX,go-w "$NODE_DIR" "$GATE_DIR"
ls -l "$GATE_DIR"
```

Success prints `counting-tools.mjs`, `counting-upstream.mjs`, `deployment.json`, `gate.mjs`, `manifest.sha384`, `node_modules`, `package-lock.json` and `package.json`, each owned by `root`.

### Step 9. The grant

One line in a root-owned file under `/etc/sudoers.d`: `mcpack-agent` may run the launcher as `mcpack-gate`, with no arguments and none of the caller's environment. The `secure_path` default is bound to `mcpack-agent`, so other users' `sudo` is untouched ([the grant](enforce-mode.md#the-grant)):

```bash
printf 'Defaults:mcpack-agent secure_path="/usr/bin:/bin"\nmcpack-agent ALL=(mcpack-gate) NOPASSWD: %s ""\n' "$LAUNCHER" > "$WORK/mcpack-gate.sudoers"
sudo /usr/sbin/visudo -cf "$WORK/mcpack-gate.sudoers"
sudo install -o root -g "$ROOT_GROUP" -m 0440 "$WORK/mcpack-gate.sudoers" /etc/sudoers.d/mcpack-gate
sudo /usr/sbin/visudo -c
sudo -l -U mcpack-agent
```

Success prints `parsed OK` after the staged file's name; `/etc/sudoers: parsed OK` and `/etc/sudoers.d/mcpack-gate: parsed OK`; and, for `sudo -l -U mcpack-agent`, a line ending `(mcpack-gate) NOPASSWD: ` and the launcher's path and `""`. **Undo:** `sudo rm -f /etc/sudoers.d/mcpack-gate`.

The grant is one command, nothing more. Check that `mcpack-agent` can't ask for another:

```bash
as_agent /usr/bin/sudo -n -u mcpack-gate /bin/sh -c id
```

Success: `sudo` refuses (it prints `sudo: a password is required`, or a message that the command isn't allowed) and nothing runs.

### Step 10. Check the files and accounts

`mcpack enforce check` judges the gate user's files and accounts before the first start ([the command](enforce-mode.md#mcpack-enforce-check)). It runs as the gate's user:

```bash
mcpack enforce check --journal "$PRIV/journal" --keys "$KEYS_DIR/keys.json" --manifest "$PRIV/manifest.json" --wrapper "$LAUNCHER" --script "$GATE_DIR/gate.mjs" --upstream-code "$GATE_DIR"
echo "exit $?"
```

On **macOS** it prints `root pass`, `privileges pass`, `owner pass`, `mode pass`, `sudo unreadable: /etc/sudoers can't be read`, `wsl pass`, five `not run here` lines, and one failure, which is expected today: `secrets fail (...: MCPack can't tell on this system whether a file is in memory)`, then `enforce check: failed: secrets.` and `exit 1` ([keys at rest](enforce-mode.md#keys-at-rest)). `unreadable` is not a failure: the gate's user can't read `/etc/sudoers`.

Success on **WSL** is the same except `secrets declared: ...` (the key file is in memory), `wsl fail (this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true)`, the last line `enforce check: failed: wsl.` and `exit 1`. That is expected: this command has no way to declare `windowsSideTrusted`; the gate's own start in step 11 declares it.

### Step 11. Start the gate the way the agent's client does

`as_agent` is your client's account; it starts the launcher through the grant, sends `initialize` and `tools/list` over stdio, and closes the input after 6 seconds, which stops the gate:

```bash
sudo -v
( printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"board-run","version":"1"}}}' '{"jsonrpc":"2.0","method":"notifications/initialized"}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 6 ) | as_agent /usr/bin/sudo -n -u mcpack-gate "$LAUNCHER"
```

Success prints, among MCP's JSON answers on stdout, these lines on stderr:

```
su-gate: environment names HOME,PATH
MCPack: enforce mode: the separate-OS-user check passed: root pass; privileges pass; ancestor_user pass; owner pass (N paths); mode pass; secrets declared; launcher pass; upstream pass; sudo unreadable (config.enforce.declaration covers it); wsl pass; developer_approver pass; declaration pass. Tamper alarm: local (not off-machine).
su-gate: ready pid N
su-gate: metrics().copy {"writer":1,"generation":1,"startedAt":N,"mode":"enforce","enforcement":{"checked":true,"failed":[]}}
su-gate: stopped (stdin ended): handle.destroy() finished in N ms
su-gate: exit 0
```

On WSL the line says `wsl declared` in place of `wsl pass`. The JSON answers include `search_tools`, `declare_intent` and `call_tool`: the gate is serving its standard surface. **This is the pass the plan asks for.** Node may add an `ExperimentalWarning` about SQLite on stderr; it is expected.

### Step 12. A start by the gate's own user is refused

A client running as the gate's user is exactly what enforce mode must refuse. `sudo -u mcpack-gate /bin/sh` is that client; its shell stays the launcher's parent:

```bash
( cd / && sudo -u mcpack-gate /bin/sh -c '"$0" < /dev/null; exit $?' "$LAUNCHER" ); echo "exit $?"
```

Success prints one `su-gate: didn't start: MCPack: config.enforce is given, but the separate-OS-user check failed: ancestor_user (process N ("sh"), an ancestor, runs as the gate's user N; start the gate through the launcher, which must exec Node). MCPack doesn't fall back to watch mode: ...` line naming **`ancestor_user` and no other check**, then `exit 1`.

### Step 13. Read the journal

```bash
mcpack journal verify "$PRIV/journal" --checkpoints "$PRIV/journal/evidence/checkpoints.jsonl"
```

Success prints four lines: `journal: N records in N batches, ...`, `writer: writer 1, generation 1, mode enforce, failed none`, `damage: none` and `checkpoints: 1 checkpoint in ..., the journal matches every one` (more writer lines if you started the gate more than once, each `mode enforce, failed none`).

### Step 14. Capture what happened

One script runs steps 10, 11, 12 and 13 again as a unit, adds the versions and OS facts and the owners and modes of the layout, judges each result, and writes **one file with no secret in it**. It uses `sudo` itself (run it as your own account, not as root). On **WSL** it also records the answer to step 3:

```bash
sudo -v
bash "$MCPACK_REPO/test/harness/enforce-live-capture.sh" run --gate-dir "$GATE_DIR" --node "$NODE" --out "$WORK/capture-$(date -u +%Y%m%dT%H%M%SZ)" --note-file "$WORK/wsl-interop.txt"
```

On **macOS** (there is no step 3 there):

```bash
sudo -v
bash "$MCPACK_REPO/test/harness/enforce-live-capture.sh" run --gate-dir "$GATE_DIR" --node "$NODE" --out "$WORK/capture-$(date -u +%Y%m%dT%H%M%SZ)"
```

Success prints one `PASS` line for each thing a real enforce run must show, then `RESULT: PASS (N checks)` and `capture written: ...capture.txt (one file; send it back)`. `NOTE` lines are information, not failures. A `FAIL` line says which check and why, and the exit status is 1; the file is still written, and **it is the file to send back**. If the script says it found something shaped like a key or a token, it wrote nothing: send that message (it gives line numbers, never the text).

The file is `capture.txt` in the directory it names. It holds the verdict; versions and OS facts; the layout's owners and modes; the check's report; the gate's startup lines with `metrics().copy`; the same-user refusal; and `journal verify`'s writer lines.

## Record the result

Send the capture file back with the one word for each leg you ran: **"macOS pass"**, **"WSL pass"** (optional leg), or the failing check's output. The result is recorded in [the enforce page's table](enforce-mode.md#trying-it-on-your-machine) (date, commit, result), and the marks that say **unverified** stay in the page until its row says pass. Nothing in this runbook sets a release flag: `sameUserCheckReady` stays `false` until the board accepts the runs.

## Cleanup

This removes every account, file and grant the run made. Each block uses literal paths (not variables), so it works from a new terminal. Afterwards each prints nothing for its last commands, which is what shows it worked.

### Cleanup (WSL)

```bash
sudo rm -f /etc/sudoers.d/mcpack-gate
sudo userdel mcpack-agent
sudo userdel mcpack-gate
sudo rm -rf /opt/mcpack-gate /opt/mcpack-node /srv/mcpack-gate /run/mcpack-keys /usr/local/sbin/mcpack-gate-launcher
rm -rf "$HOME/mcpack-live-run"
getent passwd mcpack-gate mcpack-agent
getent group mcpack-gate mcpack-agent
ls -d /etc/sudoers.d/mcpack-gate /opt/mcpack-gate /opt/mcpack-node /srv/mcpack-gate /run/mcpack-keys /usr/local/sbin/mcpack-gate-launcher 2>&1 | grep -v "No such file"
```

Success: `userdel` may print that it didn't find a mail spool, which is harmless; the last three commands print nothing. If `userdel` says a user is in use, a gate process is still running: `sudo pkill -u mcpack-gate` (once; not in a loop) and run it again. `userdel` removes each account's own group.

### Cleanup (macOS)

```bash
sudo rm -f /etc/sudoers.d/mcpack-gate
[ -f /etc/sudoers.mcpack-backup ] && sudo install -o root -g wheel -m 0440 /etc/sudoers.mcpack-backup /etc/sudoers && sudo rm -f /etc/sudoers.mcpack-backup
sudo /usr/sbin/visudo -c
sudo dscl . -delete /Users/mcpack-gate
sudo dscl . -delete /Users/mcpack-agent
sudo dscl . -delete /Groups/mcpack-gate
sudo dscl . -delete /Groups/mcpack-agent
sudo rm -rf /private/var/mcpack-code /private/var/mcpack-gate
rm -rf "$HOME/mcpack-live-run"
dscl . -list /Users | grep mcpack
dscl . -list /Groups | grep mcpack
ls -d /etc/sudoers.d/mcpack-gate /etc/sudoers.mcpack-backup /private/var/mcpack-code /private/var/mcpack-gate 2>&1 | grep -v "No such file"
```

Success: `visudo -c` prints `parsed OK` for `/etc/sudoers`; the last three commands print nothing. The restore line puts back the `sudoers` you started with (with `HOME` in the `env_keep` line again). You may close the root shell from step 3 afterwards.
