#!/usr/bin/env bash
# The live run in one command (docs/gateway-live-run.md). It builds MCPack, packs it, builds the container and runs it.
#
#   test/harness/gateway-live/run.sh --stripe-key <file> --linear-key <file> --linear-project <name>
#   test/harness/gateway-live/run.sh --stand-in [--fault <name>]      no keys, no network at run time
#   --no-cache builds the container from nothing.
set -euo pipefail
# The image keeps the modes of the files copied into it, and its accounts must read them: not the caller's umask.
umask 022

usage() { echo "usage: run.sh (--stripe-key <file> --linear-key <file> --linear-project <name> | --stand-in [--fault <name>]) [--no-cache]" >&2; exit 2; }
stripe="" linear="" project="" standin=0 fault="" cache=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --stripe-key) [ "$#" -ge 2 ] || usage; stripe="$2"; shift ;;
    --linear-key) [ "$#" -ge 2 ] || usage; linear="$2"; shift ;;
    --linear-project) [ "$#" -ge 2 ] || usage; project="$2"; shift ;;
    --stand-in) standin=1 ;;
    --no-cache) cache=(--no-cache) ;;
    --fault) [ "$#" -ge 2 ] || usage; fault="$2"; shift ;;
    *) usage ;;
  esac
  shift
done
if [ "$standin" -eq 0 ]; then
  [ -f "$stripe" ] && [ -f "$linear" ] && [ -n "$project" ] && [ -z "$fault" ] || usage
else
  [ -z "$stripe$linear$project" ] || usage
fi

here="$(cd "$(dirname "$0")" && pwd -P)"
repo="$(cd "$here/../../.." && pwd -P)"
context="$(mktemp -d)"
trap 'rm -rf "$context"' EXIT

(cd "$repo" && npm run build >/dev/null && npm pack --silent --pack-destination "$context" >/dev/null)
mv "$context"/llvs-mcpack-*.tgz "$context/mcpack.tgz"
cp -R "$here/deps" "$context/deps"
cp "$here/Dockerfile" "$here/requirements.txt" "$here/gate.mjs" "$here/run.mjs" "$here/servers.mjs" "$here/guards.mjs" "$context/"
docker build --quiet ${cache[@]+"${cache[@]}"} -t mcpack-gateway-live "$context" >/dev/null

if [ "$standin" -eq 1 ]; then
  # Two made-up keys, mounted as the real ones are, so that every stand-in run takes the same way. Removed with $context.
  hex() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
  mode=test
  [ "$fault" != live-key ] || mode=live
  (umask 077; mkdir "$context/keys"; printf 'sk_%s_standin%s\n' "$mode" "$(hex)" >"$context/keys/stripe"; printf 'lin_api_standin%s\n' "$(hex)" >"$context/keys/linear")
  stripe="$context/keys/stripe" linear="$context/keys/linear"
  [ "$fault" != swapped-keys ] || { stripe="$context/keys/linear" linear="$context/keys/stripe"; }
  network=(--network none -e MCPACK_LIVE_FAULT="$fault") args=(--stand-in)
else
  network=() args=(--linear-project "$project")
fi
full() { echo "$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")"; }
docker run --rm --init --hostname mcpack-live --add-host mcpack-live:127.0.0.1 ${network[@]+"${network[@]}"} --tmpfs /run:mode=0755 -v "$(full "$stripe"):/keys/stripe:ro" -v "$(full "$linear"):/keys/linear:ro" mcpack-gateway-live "${args[@]}"
