#!/usr/bin/env bash
# The separate-user job's accounts (plan 21A-25, task 1; contracts draft §1.3, §1.11). CI runners only.
#
# Creates the gate's user (mcpack-gate, its home /srv/mcpack-gate, which install-fixture.sh makes root's), the tool
# server's (mcpack-tool, contracts draft 21B §6.3), the agent (mcpack-agent), the approver (mcpack-approver), and, for the sudo and doas vectors only, the administrator
# mcpack-admin in the groups mcpack-admins and mcpack-wheel. None has a login shell or a password. Then it gives the
# other accounts traverse access (o+x) to the checkout's ancestors, so the harness's roles can run its code.
#
# It refuses to run unless CI=true and it runs as root: this creates accounts. Never run it on a workstation.
# `--dry-run` prints what it would do and changes nothing (any user, anywhere).
#
# Usage: setup-accounts.sh [--workspace <checkout>] [--dry-run]
set -euo pipefail

dry=0
workspace="${GITHUB_WORKSPACE:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1 ;;
    --workspace)
      [ "$#" -ge 2 ] || { echo "setup-accounts: --workspace needs a directory" >&2; exit 2; }
      workspace="$2"
      shift
      ;;
    *) echo "usage: setup-accounts.sh [--workspace <checkout>] [--dry-run]" >&2; exit 2 ;;
  esac
  shift
done

if [ "$dry" -eq 0 ]; then
  if [ "${CI:-}" != "true" ] || [ "$(id -u)" -ne 0 ]; then
    echo "setup-accounts: this creates accounts; it runs only on a CI runner as root (CI=true, user 0). Use --dry-run here." >&2
    exit 2
  fi
fi

run() {
  if [ "$dry" -eq 1 ]; then
    echo "accounts: (dry run, not run) $*"
  else
    echo "accounts: $*"
    "$@"
  fi
}

for group in mcpack-admins mcpack-wheel; do
  run groupadd --system "$group"
done
run useradd --system --user-group --home-dir /srv/mcpack-gate --no-create-home --shell /usr/sbin/nologin mcpack-gate
run useradd --system --user-group --home-dir /srv/mcpack-tool --no-create-home --shell /usr/sbin/nologin mcpack-tool
run useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin mcpack-agent
run useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin mcpack-approver
run useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin --groups mcpack-admins,mcpack-wheel mcpack-admin

# The roles (mcpack-agent, mcpack-approver, mcpack-gate's own clients and the TLS proxy) run the harness from the
# checkout: each ancestor needs o+x. Nothing is made readable that wasn't; the checkout's files are already 0644.
if [ -n "$workspace" ]; then
  dir="$workspace"
  while [ "$dir" != "/" ] && [ -n "$dir" ]; do
    mode="$(stat -c '%a' "$dir")"
    if [ $(( ${mode: -1} & 1 )) -eq 0 ]; then
      run chmod o+x "$dir"
    fi
    dir="$(dirname "$dir")"
  done
else
  echo "accounts: no --workspace and no GITHUB_WORKSPACE: the checkout's ancestors are left as they are"
fi

if [ "$dry" -eq 0 ]; then
  for user in mcpack-gate mcpack-tool mcpack-agent mcpack-approver mcpack-admin; do
    echo "accounts: $(id "$user")"
  done
fi
