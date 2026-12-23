#!/usr/bin/env bash
# The macOS leg of docs/enforce-live-run.md, unattended, on a throwaway GitHub-hosted macOS runner (plan 21A-28).
#
# It runs the runbook's steps in order, with the runbook's commands, paths, IDs (480/481) and versions, asserts what each
# step says success prints, and stops at the first mismatch with the step number and the output. Step 4 builds and packs
# the checked-out commit (no git clone). On a failure after the layout is installed it still runs the capture (the
# runbook says to), then the macOS cleanup, and exits with the failing step's status.
#
# It creates accounts, edits /etc/sudoers and writes under /private/var. It refuses to start anywhere but a
# GitHub-hosted macOS runner. NEVER run it on a machine you keep.
#
# Where a runner differs from a stock Mac, it says so in a line starting `NOTE:` (also in the step summary).
#
# Usage: macos-run.sh <capture directory that doesn't exist, outside ~/mcpack-live-run>
#
# Written for bash 3.2 and the BSD tools.
set -u
set -o pipefail

# ---- The guard. Nothing above this line or in it changes anything. -----------------------------------------------
refuse() {
  echo "macos-run.sh: refusing to run: $1. It changes accounts and sudoers, so it runs only on a throwaway GitHub-hosted macOS runner. Nothing was changed." >&2
  exit 2
}
[ "${GITHUB_ACTIONS:-}" = "true" ] || refuse "GITHUB_ACTIONS isn't true"
[ "${RUNNER_ENVIRONMENT:-}" = "github-hosted" ] || refuse "RUNNER_ENVIRONMENT isn't github-hosted"
[ "$(uname -s)" = "Darwin" ] || refuse "this isn't macOS"
[ "$(id -u)" -ne 0 ] || refuse "run it as the runner's own account, not as root"

# >>> text helpers (pure: no file, account or system access)

# sudoers_diff_ok <diff text>: exactly the one documented change, the stock env_keep line losing HOME.
sudoers_diff_ok() {
  local text="$1" removed added
  [ "$(printf '%s\n' "$text" | grep -c '')" -eq 4 ] || return 1
  [ "$(printf '%s\n' "$text" | grep -c '^<')" -eq 1 ] || return 1
  [ "$(printf '%s\n' "$text" | grep -c '^>')" -eq 1 ] || return 1
  removed="$(printf '%s\n' "$text" | sed -n 's/^< //p')"
  added="$(printf '%s\n' "$text" | sed -n 's/^> //p')"
  case "$removed" in *'env_keep += "HOME MAIL"') ;; *) return 1 ;; esac
  [ "$added" = "$(printf '%s\n' "$removed" | sed 's/env_keep += "HOME MAIL"/env_keep += "MAIL"/')" ]
}

# group_or_other_writable <octal mode>: the group or other digit has the write bit (2, 3, 6 or 7).
group_or_other_writable() {
  [ $(((8#$1) & 8#022)) -ne 0 ]
}

# refusal_ids <line>: the check IDs a refusal line names.
refusal_ids() {
  local id found=""
  for id in root privileges ancestor_user owner mode launcher upstream sudo wsl developer_approver declaration; do
    if printf '%s\n' "$1" | grep -q -E "(failed: |\); )${id} \("; then
      found="${found:+$found }$id"
    fi
  done
  printf '%s\n' "$found"
}

# <<< text helpers

STEP="setup"
NOTHING_CREATED=1
LAYOUT_INSTALLED=0
CAPTURE_TRIED=0
SUDOERS_SHA=""
CI_SUDOERS=/etc/sudoers.d/mcpack-ci-runner

note() {
  echo "NOTE: $*"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf 'NOTE: %s\n' "$*" >> "$GITHUB_STEP_SUMMARY"
  fi
}

step() {
  STEP="$1"
  echo
  echo "=== Step $1: $2 ==="
}

fail() {
  echo "macos-run.sh: FAILED at step $STEP: $1" >&2
  if [ "$#" -ge 2 ]; then
    echo "--- output ---" >&2
    printf '%s\n' "$2" >&2
    echo "--- end of output ---" >&2
  fi
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf 'FAILED at step %s: %s\n' "$STEP" "$1" >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 1
}

# must <command...>: run it, print what it prints, keep that in OUT, stop if it fails.
OUT=""
must() {
  local code=0
  OUT="$("$@" 2>&1)" || code=$?
  [ -z "$OUT" ] || printf '%s\n' "$OUT"
  [ "$code" -eq 0 ] || fail "\"$*\" exited $code" "$OUT"
}

# expect_line <ERE> <what>: OUT has a line that matches.
expect_line() {
  printf '%s\n' "$OUT" | grep -q -E "$1" || fail "expected $2" "$OUT"
}

sudoers_sha() {
  sudo cat /etc/sudoers | shasum -a 256 | cut -d' ' -f1
}

# ---- The capture and the cleanup --------------------------------------------------------------------------------

capture() {
  sudo -v || return 4
  bash "$MCPACK_REPO/test/harness/enforce-live-capture.sh" run --gate-dir "$GATE_DIR" --node "$NODE" --out "$CAPTURE_DIR"
}

# The runbook's "Cleanup (macOS)", then proof that it left nothing. Returns 1 if anything is left or differs.
cleanup() {
  local bad=0 left
  echo
  echo "=== Cleanup (macOS) ==="
  sudo rm -f /etc/sudoers.d/mcpack-gate
  if [ -f /etc/sudoers.mcpack-backup ]; then
    sudo install -o root -g wheel -m 0440 /etc/sudoers.mcpack-backup /etc/sudoers && sudo rm -f /etc/sudoers.mcpack-backup || bad=1
  fi
  sudo rm -f "$CI_SUDOERS"
  sudo /usr/sbin/visudo -c || bad=1
  for record in /Users/mcpack-gate /Users/mcpack-agent /Groups/mcpack-gate /Groups/mcpack-agent; do
    if dscl . -read "$record" > /dev/null 2>&1; then
      sudo dscl . -delete "$record" || bad=1
    fi
  done
  sudo rm -rf /private/var/mcpack-code /private/var/mcpack-gate
  rm -rf "$HOME/mcpack-live-run"

  left="$(
    dscl . -list /Users | grep mcpack
    dscl . -list /Groups | grep mcpack
    ls -d /etc/sudoers.d/mcpack-gate "$CI_SUDOERS" /etc/sudoers.mcpack-backup /private/var/mcpack-code /private/var/mcpack-gate "$HOME/mcpack-live-run" 2>&1 | grep -v "No such file"
  )"
  if [ -n "$left" ]; then
    echo "macos-run.sh: cleanup left:" >&2
    printf '%s\n' "$left" >&2
    bad=1
  fi
  if [ -n "$SUDOERS_SHA" ]; then
    if [ "$(sudoers_sha)" = "$SUDOERS_SHA" ]; then
      echo "cleanup: /etc/sudoers is byte-for-byte the original"
    else
      echo "macos-run.sh: cleanup: /etc/sudoers differs from the original" >&2
      bad=1
    fi
  fi
  [ "$bad" -eq 0 ] && echo "cleanup: nothing is left"
  return "$bad"
}

on_exit() {
  local code=$?
  trap - EXIT INT TERM
  # Nothing to undo if the run stopped before it created anything (a name or an ID was already taken, say).
  if [ "$NOTHING_CREATED" -eq 0 ]; then
    if [ "$code" -ne 0 ] && [ "$LAYOUT_INSTALLED" -eq 1 ] && [ "$CAPTURE_TRIED" -eq 0 ]; then
      echo
      echo "=== The capture, after the failure (it reports each check as it finds it) ==="
      capture || echo "macos-run.sh: the capture exited $? (expected after a failure)"
    fi
    if ! cleanup; then
      echo "macos-run.sh: the cleanup did not leave the machine as it found it" >&2
      [ "$code" -ne 0 ] || code=1
    fi
  fi
  if [ "$code" -eq 0 ]; then
    echo "macos-run.sh: PASS (steps 1 to 14 and the cleanup)"
  else
    echo "macos-run.sh: exit $code (last step: $STEP)" >&2
  fi
  exit "$code"
}

# ---- Setup -------------------------------------------------------------------------------------------------------

[ "$#" -eq 1 ] || { echo "usage: macos-run.sh <capture directory that doesn't exist>" >&2; exit 2; }
CAPTURE_DIR="$1"
case "$CAPTURE_DIR" in
  /*) ;;
  *) echo "macos-run.sh: the capture directory must be an absolute path" >&2; exit 2 ;;
esac
case "$CAPTURE_DIR" in
  "$HOME/mcpack-live-run" | "$HOME/mcpack-live-run/"*) echo "macos-run.sh: the capture directory must be outside the work directory" >&2; exit 2 ;;
esac
[ ! -e "$CAPTURE_DIR" ] || { echo "macos-run.sh: $CAPTURE_DIR exists" >&2; exit 2; }
REPO="$(cd "$(dirname "$0")/../../.." && pwd -P)"

# The runbook's commands run in a user's shell with the usual umask.
umask 022
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

step 1 "variables and functions"
WORK="$HOME/mcpack-live-run"
MCPACK_REPO="$REPO"
NODE_VERSION=22.23.3
case "$(uname -m)" in x86_64) NODE_ARCH=x64 ;; arm64 | aarch64) NODE_ARCH=arm64 ;; *) fail "unknown architecture $(uname -m)" ;; esac
NODE_ARCHIVE="node-v$NODE_VERSION-darwin-$NODE_ARCH.tar.gz"
SHA256_CHECK="shasum -a 256 -c -"
ROOT_GROUP=wheel
NODE_DIR=/private/var/mcpack-code/node
GATE_DIR=/private/var/mcpack-code/gate
GATE_HOME=/private/var/mcpack-gate
LAUNCHER=/private/var/mcpack-code/bin/mcpack-gate-launcher
WSL_TRUSTED=false
PRIV="$GATE_HOME/private"
NODE="$NODE_DIR/bin/node"
as_gate()  { ( cd / && sudo -u mcpack-gate /usr/bin/env -i PATH=/usr/bin:/bin HOME=/ "$@" ); }
as_agent() { ( cd / && sudo -u mcpack-agent "$@" ); }
mcpack()   { as_gate "$NODE" "$GATE_DIR/node_modules/@llvs/mcpack/dist/bin/mcpack.js" "$@"; }
echo "$NODE_ARCHIVE"

# The machine must hold none of what this run makes, or the cleanup would remove something it didn't make.
for path in "$WORK" /etc/sudoers.mcpack-backup /etc/sudoers.d/mcpack-gate "$CI_SUDOERS" /private/var/mcpack-code "$GATE_HOME"; do
  [ ! -e "$path" ] || fail "$path already exists"
done

step 2 "the two accounts"
taken="$(dscl . -list /Users UniqueID | awk '$2 == 480 || $2 == 481')" || fail "dscl couldn't list users"
[ -z "$taken" ] || fail "user ID 480 or 481 is taken" "$taken"
taken="$(dscl . -list /Groups PrimaryGroupID | awk '$2 == 480 || $2 == 481')" || fail "dscl couldn't list groups"
[ -z "$taken" ] || fail "group ID 480 or 481 is taken" "$taken"
for record in /Users/mcpack-gate /Users/mcpack-agent /Groups/mcpack-gate /Groups/mcpack-agent; do
  ! dscl . -read "$record" > /dev/null 2>&1 || fail "$record already exists"
done
SUDOERS_SHA="$(sudoers_sha)" || fail "can't read /etc/sudoers"
NOTHING_CREATED=0
must sudo dscl . -create /Groups/mcpack-gate PrimaryGroupID 480
must sudo dscl . -create /Groups/mcpack-agent PrimaryGroupID 481
must sudo dscl . -create /Users/mcpack-gate UniqueID 480
must sudo dscl . -create /Users/mcpack-gate PrimaryGroupID 480
must sudo dscl . -create /Users/mcpack-gate UserShell /usr/bin/false
must sudo dscl . -create /Users/mcpack-gate RealName "MCPack test gate"
must sudo dscl . -create /Users/mcpack-gate NFSHomeDirectory "$GATE_HOME"
must sudo dscl . -create /Users/mcpack-gate IsHidden 1
must sudo dscl . -create /Users/mcpack-agent UniqueID 481
must sudo dscl . -create /Users/mcpack-agent PrimaryGroupID 481
must sudo dscl . -create /Users/mcpack-agent UserShell /usr/bin/false
must sudo dscl . -create /Users/mcpack-agent RealName "MCPack test agent"
must sudo dscl . -create /Users/mcpack-agent NFSHomeDirectory /var/empty
must sudo dscl . -create /Users/mcpack-agent IsHidden 1
for account in mcpack-gate:480 mcpack-agent:481; do
  name="${account%:*}"
  number="${account#*:}"
  must id "$name"
  case "$OUT" in
    "uid=$number($name) gid=$number($name) groups=$number($name),"*) ;;
    *) fail "expected uid, gid and first group $number($name)" "$OUT" ;;
  esac
  case "$OUT" in *'(admin)'*) fail "$name is in the admin group" "$OUT" ;; esac
done

step 3 "the stock sudoers keeps HOME"
mkdir -p "$WORK" || fail "can't make $WORK"
must sudo cp -p /etc/sudoers /etc/sudoers.mcpack-backup
sudo cat /etc/sudoers | sed 's/env_keep += "HOME MAIL"/env_keep += "MAIL"/' > "$WORK/sudoers.new" || fail "can't stage the new sudoers"
changes="$(diff <(sudo cat /etc/sudoers) "$WORK/sudoers.new")"
printf '%s\n' "$changes"
if ! sudoers_diff_ok "$changes"; then
  echo "sudo grep -n HOME /etc/sudoers:" >&2
  sudo grep -n HOME /etc/sudoers >&2
  fail "the sudoers diff isn't exactly the one documented line" "$changes"
fi
must sudo /usr/sbin/visudo -cf "$WORK/sudoers.new"
expect_line 'parsed OK' "parsed OK for the staged file"
must sudo install -o root -g wheel -m 0440 "$WORK/sudoers.new" /etc/sudoers
must sudo /usr/sbin/visudo -c
expect_line '^(/private)?/etc/sudoers: parsed OK' "/etc/sudoers: parsed OK"

# Steps 11 and 14 run `sudo -v`. A runner's account is an administrator with a NOPASSWD grant beside the stock
# %admin one, and `sudo -v` asks for a password unless every grant is NOPASSWD. There is no one to type it.
if ! sudo -n -v > /dev/null 2>&1; then
  note "not a stock Mac or the runbook: \`sudo -v\` needs a password for the runner's account, so $CI_SUDOERS sets verifypw=any for that account only, for this run (the cleanup removes it)."
  printf 'Defaults:%s verifypw=any\n' "$(id -un)" > "$WORK/ci-runner.sudoers"
  must sudo /usr/sbin/visudo -cf "$WORK/ci-runner.sudoers"
  must sudo install -o root -g wheel -m 0440 "$WORK/ci-runner.sudoers" "$CI_SUDOERS"
  must sudo -n -v
fi

step 4 "build and pack the checked-out commit"
echo "commit: $(git -C "$MCPACK_REPO" rev-parse HEAD)"
( cd "$MCPACK_REPO" && npm ci && npm run build && npm pack --pack-destination "$WORK" ) || fail "npm ci, build or pack failed (its output is above)"
version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$MCPACK_REPO/package.json" | head -n 1)"
TARBALL="$WORK/llvs-mcpack-$version.tgz"
[ -f "$TARBALL" ] || fail "no $TARBALL" "$(ls "$WORK")"
echo "$TARBALL"

step "pre-check" "the modes above the gate's code"
STAT_FMT=(-f '%Lp %Su:%Sg %N')
layout_modes() {
  local target d
  for target in "$NODE_DIR" "$GATE_DIR" "$GATE_HOME" "$LAUNCHER" /usr/bin; do
    d="$target"
    while [ "$d" != / ] && [ ! -e "$d" ]; do d="$(dirname "$d")"; done
    while :; do stat "${STAT_FMT[@]}" "$d"; [ "$d" = / ] && break; d="$(dirname "$d")"; done
  done | sort -u
}
modes="$(layout_modes)" || fail "stat failed"
printf '%s\n' "$modes"
# Nothing of the layout exists yet, so a writable directory here is the runner image's.
while read -r mode owner dir; do
  [ "${owner%%:*}" = root ] || fail "$dir isn't root's" "$modes"
  if group_or_other_writable "$mode"; then
    note "not a stock Mac: the runner image leaves $dir group- or other-writable (mode $mode, $owner); \`chmod go-w\` on that directory only."
    must sudo chmod go-w "$dir" < /dev/null
  fi
done <<< "$modes"
modes="$(layout_modes)" || fail "stat failed"
while read -r mode owner dir; do
  ! group_or_other_writable "$mode" || fail "$dir is still group- or other-writable" "$modes"
done <<< "$modes"
printf '%s\n' "$modes"

step 5 "Node for the gate, root-owned"
cd "$WORK" || fail "can't cd to $WORK"
must curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/$NODE_ARCHIVE"
must curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
OUT="$(grep " $NODE_ARCHIVE\$" SHASUMS256.txt | $SHA256_CHECK 2>&1)" || fail "the archive doesn't match the published digest" "$OUT"
printf '%s\n' "$OUT"
[ "$OUT" = "$NODE_ARCHIVE: OK" ] || fail "expected \"$NODE_ARCHIVE: OK\"" "$OUT"
must sudo install -d -o root -g "$ROOT_GROUP" -m 0755 "$NODE_DIR" "$GATE_DIR" "$GATE_HOME" "$(dirname "$LAUNCHER")"
must sudo tar -xf "$WORK/$NODE_ARCHIVE" -C "$NODE_DIR" --strip-components 1
must sudo chown -R root:"$ROOT_GROUP" "$NODE_DIR"
must sudo chmod -R a+rX,go-w "$NODE_DIR"
must "$NODE" --version
[ "$OUT" = "v$NODE_VERSION" ] || fail "expected v$NODE_VERSION" "$OUT"

step 6 "install the gate's code"
NPM_CACHE="$(sudo mktemp -d)" || fail "mktemp failed"
must sudo "$NODE" "$NODE_DIR/lib/node_modules/npm/bin/npm-cli.js" install --prefix "$GATE_DIR" --cache "$NPM_CACHE" --omit=dev --ignore-scripts --no-audit --no-fund "$TARBALL" @modelcontextprotocol/server@2.6.0 @modelcontextprotocol/client@2.6.0
expect_line '^added [0-9]+ packages' "npm to print \"added N packages\""
must sudo rm -rf "$NPM_CACHE"
must sudo cp "$MCPACK_REPO/test/harness/enforce-live/gate.mjs" "$MCPACK_REPO/examples/e2e/counting-upstream.mjs" "$GATE_DIR/"
sudo tee "$GATE_DIR/deployment.json" > /dev/null <<EOF || fail "can't write deployment.json"
{
  "private": "$PRIV",
  "windowsSideTrusted": $WSL_TRUSTED,
  "launcher": {
    "wrapper": "$LAUNCHER",
    "cwd": "$GATE_HOME",
    "command": ["$NODE", "$GATE_DIR/gate.mjs"],
    "env": { "PATH": "$NODE_DIR/bin:/usr/bin:/bin", "HOME": "$GATE_HOME" }
  }
}
EOF
must sudo cat "$GATE_DIR/deployment.json"
printf '%s' "$OUT" | "$NODE" -e 'JSON.parse(require("fs").readFileSync(0, "utf8"))' || fail "deployment.json isn't JSON" "$OUT"

step 7 "the launcher"
cat > "$WORK/mcpack-gate-launcher" <<EOF || fail "can't stage the launcher"
#!/bin/sh
# Run as mcpack-gate, with no arguments, by sudo or doas, or by a system service manager. Root-owned; so is everything it runs.
[ "\$#" -eq 0 ] || exit 64
exec /usr/bin/env -i PATH=$NODE_DIR/bin:/usr/bin:/bin HOME=$GATE_HOME /bin/sh -c '
umask 077
cd $GATE_HOME || exit 1
exec /usr/bin/env -u OLDPWD -u PWD -u SHLVL $NODE $GATE_DIR/gate.mjs'
EOF
must sudo install -o root -g "$ROOT_GROUP" -m 0755 "$WORK/mcpack-gate-launcher" "$LAUNCHER"
code=0
OUT="$(as_gate "$LAUNCHER" x 2>&1)" || code=$?
printf '%s\nexit %s\n' "$OUT" "$code"
[ "$code" -eq 64 ] || fail "the launcher given an argument must exit 64, not $code" "$OUT"

step 8 "the private directory, the keys and the manifest"
must sudo install -d -o mcpack-gate -g mcpack-gate -m 0700 "$PRIV"
must mcpack keys init "$PRIV/keys.json"
expect_line '^wrote .*request r1, requestState s1, content c1, webhook w1, principal p1$' "keys init's line of key IDs"
must sudo install -o mcpack-gate -g mcpack-gate -m 0600 "$MCPACK_REPO/examples/e2e/manifest.json" "$PRIV/manifest.json"
OUT="$(mcpack manifest hash "$PRIV/manifest.json" | sudo tee "$GATE_DIR/manifest.sha384")" || fail "manifest hash failed" "$OUT"
printf '%s\n' "$OUT"
expect_line '^sha384:[0-9a-f]{96}$' "sha384: and 96 hex digits"
must sudo chown -R root:"$ROOT_GROUP" "$NODE_DIR" "$GATE_DIR"
must sudo chmod -R a+rX,go-w "$NODE_DIR" "$GATE_DIR"
must ls -l "$GATE_DIR"
listed="$(ls "$GATE_DIR" | LC_ALL=C sort | tr '\n' ' ')"
[ "$listed" = "counting-upstream.mjs deployment.json gate.mjs manifest.sha384 node_modules package-lock.json package.json " ] || fail "the gate's directory holds: $listed" "$OUT"
others="$(printf '%s\n' "$OUT" | awk 'NR > 1 && $3 != "root"')"
[ -z "$others" ] || fail "not owned by root" "$others"
LAYOUT_INSTALLED=1

step 9 "the grant"
printf 'Defaults:mcpack-agent secure_path="/usr/bin:/bin"\nmcpack-agent ALL=(mcpack-gate) NOPASSWD: %s ""\n' "$LAUNCHER" > "$WORK/mcpack-gate.sudoers" || fail "can't stage the grant"
must sudo /usr/sbin/visudo -cf "$WORK/mcpack-gate.sudoers"
expect_line 'parsed OK' "parsed OK for the staged grant"
must sudo install -o root -g "$ROOT_GROUP" -m 0440 "$WORK/mcpack-gate.sudoers" /etc/sudoers.d/mcpack-gate
must sudo /usr/sbin/visudo -c
expect_line '^(/private)?/etc/sudoers: parsed OK' "/etc/sudoers: parsed OK"
expect_line '^(/private)?/etc/sudoers\.d/mcpack-gate: parsed OK' "/etc/sudoers.d/mcpack-gate: parsed OK"
must sudo -l -U mcpack-agent
printf '%s\n' "$OUT" | grep -F -q "(mcpack-gate) NOPASSWD: $LAUNCHER \"\"" || fail "sudo -l doesn't list the grant" "$OUT"
[ "$(printf '%s\n' "$OUT" | grep -c -E '^ +\(')" -eq 1 ] || fail "mcpack-agent has more than the one grant" "$OUT"
code=0
OUT="$(as_agent /usr/bin/sudo -n -u mcpack-gate /bin/sh -c id 2>&1)" || code=$?
printf '%s\nexit %s\n' "$OUT" "$code"
[ "$code" -ne 0 ] || fail "mcpack-agent ran another command through sudo" "$OUT"
expect_line 'a password is required|not allowed' "sudo's refusal"
! printf '%s\n' "$OUT" | grep -q 'uid=' || fail "the other command ran" "$OUT"

step 10 "check the files and accounts"
code=0
OUT="$(mcpack enforce check --journal "$PRIV/journal" --keys "$PRIV/keys.json" --manifest "$PRIV/manifest.json" --wrapper "$LAUNCHER" --script "$GATE_DIR/gate.mjs" --upstream-code "$GATE_DIR" 2>&1)" || code=$?
printf '%s\nexit %s\n' "$OUT" "$code"
[ "$code" -eq 0 ] || fail "enforce check exited $code" "$OUT"
expect_line '^root pass$' "root pass"
expect_line '^privileges pass$' "privileges pass"
expect_line '^owner pass( \([0-9]+ paths?\))?$' "owner pass"
expect_line '^mode pass( \([0-9]+ paths?\))?$' "mode pass"
expect_line "^sudo unreadable: /etc/sudoers can't be read\$" "sudo unreadable"
expect_line '^wsl pass$' "wsl pass"
[ "$(printf '%s\n' "$OUT" | grep -c ' not run here: ')" -eq 5 ] || fail "expected five \"not run here\" lines" "$OUT"
expect_line '^enforce check: none of the 6 checks it ran failed;' "none of the 6 checks failed"

step 11 "start the gate the way the agent's client does"
must sudo -v
code=0
( printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"board-run","version":"1"}}}' '{"jsonrpc":"2.0","method":"notifications/initialized"}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 6 ) | as_agent /usr/bin/sudo -n -u mcpack-gate "$LAUNCHER" > "$WORK/start.out" 2> "$WORK/start.err" || code=$?
echo "stdout:"
cat "$WORK/start.out"
echo "stderr:"
cat "$WORK/start.err"
echo "exit $code"
OUT="$(cat "$WORK/start.err")"
[ "$code" -eq 0 ] || fail "the start exited $code" "$OUT"
expect_line '^su-gate: environment names HOME,PATH$' "the environment names HOME,PATH"
expect_line '^MCPack: enforce mode: the separate-OS-user check passed: root pass; privileges pass; ancestor_user pass; owner pass \([0-9]+ paths\); mode pass; launcher pass; upstream pass; sudo unreadable \(config\.enforce\.declaration covers it\); wsl pass; developer_approver pass; declaration pass\. Tamper alarm: local \(not off-machine\)\.$' "the enforce-mode pass line"
expect_line '^su-gate: ready pid [0-9]+$' "the ready line"
expect_line '^su-gate: metrics\(\)\.copy \{.*"mode":"enforce","enforcement":\{"checked":true,"failed":\[\]\}\}$' "metrics().copy in mode enforce with nothing failed"
expect_line '^su-gate: stopped \(stdin ended\): handle\.destroy\(\) finished in [0-9]+ ms$' "a clean stop"
expect_line '^su-gate: exit 0$' "su-gate: exit 0"
for tool in search_tools declare_intent call_tool; do
  grep -q "\"$tool\"" "$WORK/start.out" || fail "the tools/list answer lacks $tool" "$(cat "$WORK/start.out")"
done

step 12 "a start by the gate's own user is refused"
code=0
OUT="$( ( cd / && sudo -u mcpack-gate /bin/sh -c '"$0" < /dev/null; exit $?' "$LAUNCHER" ) 2>&1 )" || code=$?
printf '%s\nexit %s\n' "$OUT" "$code"
[ "$code" -eq 1 ] || fail "expected exit 1, got $code" "$OUT"
refusal="$(printf '%s\n' "$OUT" | grep "^su-gate: didn't start: MCPack: config.enforce is given, but the separate-OS-user check failed: ")"
[ "$(printf '%s\n' "$refusal" | grep -c '^su-gate: ')" -eq 1 ] || fail "expected one refusal line" "$OUT"
ids="$(refusal_ids "$refusal")"
[ "$ids" = ancestor_user ] || fail "the refusal names \"$ids\", not ancestor_user alone" "$OUT"

step 13 "read the journal"
code=0
OUT="$(mcpack journal verify "$PRIV/journal" --checkpoints "$PRIV/journal/evidence/checkpoints.jsonl" 2>&1)" || code=$?
printf '%s\nexit %s\n' "$OUT" "$code"
[ "$code" -eq 0 ] || fail "journal verify exited $code" "$OUT"
expect_line '^journal: [0-9,]+ records? in [0-9,]+ batch(es)?, ' "the journal line"
expect_line '^writer: writer 1, generation 1, mode enforce, failed none$' "writer 1 in mode enforce"
[ "$(printf '%s\n' "$OUT" | grep '^writer: ' | grep -c -v 'mode enforce, failed none$')" -eq 0 ] || fail "a writer isn't in mode enforce" "$OUT"
expect_line '^damage: none$' "damage: none"
expect_line '^checkpoints: 1 checkpoint in .*the journal matches every one' "one checkpoint the journal matches"

step 14 "capture what happened"
code=0
CAPTURE_TRIED=1
OUT="$(capture 2>&1)" || code=$?
printf '%s\nexit %s\n' "$OUT" "$code"
[ "$code" -eq 0 ] || fail "the capture exited $code" "$OUT"
expect_line '^RESULT: PASS \([0-9]+ checks\)$' "RESULT: PASS"

# The cleanup runs in on_exit, which asserts that it leaves nothing and fails the run otherwise.
exit 0
