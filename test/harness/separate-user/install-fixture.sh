#!/usr/bin/env bash
# The separate-user job's installation (plan 21A-25, task 1; contracts draft §1.3; CTO note 2, Q3's layout). CI runners
# only.
#
# 1. enforce-example.ts `stage` places the files: Node copied to /opt/mcpack-node/bin/node and /usr/bin/node linked
#    to it; the reference launcher at /usr/local/sbin/mcpack-gate-launcher; the gate's code in /opt/mcpack-gate
#    (gate.mjs, the counting upstream, @llvs/mcpack and its SDK closure); the Perl upstream in /opt/mcpack-perl;
#    HOME /srv/mcpack-gate (0755) and its private directory (0700: the manifests, the token table's digests); the
#    gate's memory directory /run/mcpack-keys (0700: the upstream's secret file, the gate's copy of the tool server's
#    credential) and the approver's own, /run/mcpack-approver (0700: its token); the tool server that runs as its own
#    user (21B §6.3: its code in /opt/mcpack-tool, its data and certificate in /srv/mcpack-tool, its key and credential
#    in its memory directory /run/mcpack-tool, its service file, and the gate's CA file and copy of the credential); and,
#    root's only, the harness's own secrets and the grant.
# 2. Then what needs root: the code and HOME root's, the private directory the gate user's; the grant checked with
#    visudo and installed as /etc/sudoers.d/mcpack-gate; then keys-service.ts, which encrypts new deployment keys and
#    the staged credentials and starts the page's mcpack-keys.service, the only way they then reach the gate's memory
#    directory (the key IDs kept for the auditor). Before anything is written there, each memory directory must be on
#    tmpfs or ramfs.
#
# It refuses to run unless CI=true and it runs as root. `--dry-run --root <dir>` places the same files under <dir> as
# the current user (the launcher rewritten to them, the gate's import shim passing MCPack's check seam) and prints
# each privileged step instead of running it. Never run it without --dry-run on a workstation.
#
# `--no-keys` (the image of test/harness/hosts, built with CI=true) stops after the grant: each host's own recipe then
# makes the keys and brings them into memory.
#
# Usage: install-fixture.sh [--node <path>] [--no-keys] [--dry-run --root <dir>]
set -euo pipefail

dry=0
nokeys=0
root=""
node="$(command -v node || true)"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1 ;;
    --no-keys) nokeys=1 ;;
    --root)
      [ "$#" -ge 2 ] || { echo "install-fixture: --root needs a directory" >&2; exit 2; }
      root="$2"
      shift
      ;;
    --node)
      [ "$#" -ge 2 ] || { echo "install-fixture: --node needs a path" >&2; exit 2; }
      node="$2"
      shift
      ;;
    *) echo "usage: install-fixture.sh [--node <path>] [--no-keys] [--dry-run --root <dir>]" >&2; exit 2 ;;
  esac
  shift
done

if [ "$dry" -eq 1 ]; then
  [ -n "$root" ] && [ -d "$root" ] || { echo "install-fixture: --dry-run needs --root <an existing directory>" >&2; exit 2; }
  root="$(cd "$root" && pwd -P)"
else
  if [ "${CI:-}" != "true" ] || [ "$(id -u)" -ne 0 ]; then
    echo "install-fixture: this installs into /usr, /opt, /srv and /etc; it runs only on a CI runner as root (CI=true, user 0). Use --dry-run --root <dir> here." >&2
    exit 2
  fi
  [ -z "$root" ] || { echo "install-fixture: --root is for --dry-run only" >&2; exit 2; }
fi
[ -n "$node" ] && [ -x "$node" ] || { echo "install-fixture: no Node to run the harness with (give --node <path>)" >&2; exit 2; }

here="$(cd "$(dirname "$0")" && pwd -P)"
repo="$(cd "$here/../../.." && pwd -P)"
loader="file://$repo/node_modules/tsx/dist/loader.mjs"
priv="$root/srv/mcpack-gate/private"
keys="$root/run/mcpack-keys"
approver="$root/run/mcpack-approver"
tool="$root/run/mcpack-tool"
secrets="$root/root/mcpack-separate-user"

privileged() {
  if [ "$dry" -eq 1 ]; then
    echo "install: (dry run, not run) $*"
  else
    echo "install: $*"
    "$@"
  fi
}

# The memory directories, checked before a key or a token is written into them.
if [ "$dry" -eq 1 ]; then
  echo "install: (dry run, not run) the check that $keys, $approver and $tool are on tmpfs or ramfs"
else
  for memory in "$keys" "$approver" "$tool"; do
    install -d -m 0700 "$memory"
    fs="$(stat -f -c %T "$memory")"
    case "$fs" in
      tmpfs | ramfs) echo "install: $memory is on $fs" ;;
      *) echo "install-fixture: $memory is on $fs, not on tmpfs or ramfs: keys and tokens must not be written to a disk" >&2; exit 1 ;;
    esac
  done
fi

# 1. The files. Before any key or credential exists, a mark: the keys leg searches the disks for them in every file
# changed after it (keys-service.ts).
if [ "$dry" -eq 0 ]; then
  touch /run/mcpack-before-secrets
fi
if [ "$dry" -eq 1 ]; then
  "$node" --import "$loader" "$here/enforce-example.ts" stage --root "$root" --dry-run
else
  "$node" --import "$loader" "$here/enforce-example.ts" stage
fi

# 2. Owners: the code and HOME root's, the private directory the gate user's. The tool server's directories are its own
# already: stage runs the page's commands, by which each user writes its own files.
privileged chown -R root:root "$root/opt/mcpack-node" "$root/opt/mcpack-gate" "$root/opt/mcpack-perl" "$root/usr/local/sbin/mcpack-gate-launcher"
privileged chown root:root "$root/srv" "$root/srv/mcpack-gate"
privileged chown -R mcpack-gate:mcpack-gate "$priv" "$keys"
privileged chown -R mcpack-approver:mcpack-approver "$approver"
privileged chown -R root:root "$root/opt/mcpack-tool" "$root/etc/systemd/system/mcpack-tool.service"

# 3. The grant (§1.3): checked, then installed.
privileged /usr/sbin/visudo -cf "$secrets/sudoers-grant"
privileged install -o root -g root -m 0440 "$secrets/sudoers-grant" /etc/sudoers.d/mcpack-gate
if [ "$dry" -eq 1 ]; then
  mkdir -p "$root/etc/sudoers.d"
  cp "$secrets/sudoers-grant" "$root/etc/sudoers.d/mcpack-gate"
  echo "install: the grant placed at $root/etc/sudoers.d/mcpack-gate (dry run)"
fi

if [ "$nokeys" -eq 1 ]; then
  exit 0
fi

# 4. The deployment keys and the credentials; the key IDs (not the keys) for the auditor. On a runner the page's own
# service brings them into the memory directory (keys-service.ts); the dry run makes the keys there directly.
if [ "$dry" -eq 1 ]; then
  "$node" "$repo/dist/bin/mcpack.js" keys init "$keys/keys.json" --json > "$secrets/key-ids.json"
  echo "install: mcpack keys init $keys/keys.json (as this user): key IDs kept in $secrets/key-ids.json"
  echo "install: (dry run, not run) the page's systemd-creds commands and mcpack-keys.service"
else
  "$node" --import "$loader" "$here/keys-service.ts" install
fi
chmod 0600 "$secrets/key-ids.json"

# 5. What was built, for the log.
for path in "$root/opt/mcpack-node/bin/node" "$root/usr/bin/node" "$root/usr/local/sbin/mcpack-gate-launcher" "$root/opt/mcpack-gate" \
  "$root/opt/mcpack-gate/gate.mjs" "$root/opt/mcpack-gate/deployment.json" "$root/opt/mcpack-perl/server.pl" "$root/srv/mcpack-gate" "$priv" \
  "$keys" "$approver" "$keys/keys.json" "$priv/manifest-flow.json" "$priv/manifest-perl.json" "$priv/tokens.json" "$keys/upstream-token" \
  "$keys/tool-token" "$approver/approver.token" "$root/opt/mcpack-gate/tool-ca.pem" "$root/opt/mcpack-tool" "$root/etc/systemd/system/mcpack-tool.service" \
  "$root/srv/mcpack-tool" "$root/srv/mcpack-tool/cert.pem" "$tool" "$tool/key.pem" "$tool/token"; do
  echo "install: $(stat -c '%A %U:%G' "$path") $path"
done
if [ "$dry" -eq 0 ]; then
  echo "install: $(stat -c '%A %U:%G' /etc/sudoers.d/mcpack-gate) /etc/sudoers.d/mcpack-gate"
fi
