#!/usr/bin/env bash
# The separate-user job's runner preparation (plan 21A-fix8). CI runners only; `list` and `trees` read only.
#
# MCPack's `mode` check refuses a trusted path with a directory above it that group or others can write: anyone could
# swap what lies below. GitHub's ubuntu-24.04 image leaves /opt writable by group or others. A deployment that follows
# the reference layout has /opt at 0755, so the job makes the runner look like one, and says exactly what it changed.
# The check itself is never relaxed: `proof` shows it still catches the image's weakness, `tighten` removes only the
# group and other write bits of the directories it names, and the legs then run the check as built.
#
#   list      print owner, mode and name of every directory the layout's trusted paths pass through (any user)
#   proof     after the install, before tightening: `mcpack enforce check` must say `mode fail` naming one of the
#             directories that are group- or other-writable (none of them: it says so and passes; an extra proof only)
#   tighten   chmod go-w on each such directory, each named in the log and in $GITHUB_STEP_SUMMARY
#   trees     every file or directory (links aside) writable by group or others inside the code trees (the layout's
#             own and Perl's library folders); any is listed with its package and fails: not tightened without a decision
#
# Usage: prepare-runner.sh list|proof|tighten|trees
set -euo pipefail

mode_cmd="${1:-}"
case "$mode_cmd" in list | proof | tighten | trees) ;; *)
  echo "usage: prepare-runner.sh list|proof|tighten|trees" >&2
  exit 2
  ;;
esac
if [ "$mode_cmd" = proof ] || [ "$mode_cmd" = tighten ]; then
  if [ "${CI:-}" != "true" ] || [ "$(id -u)" -ne 0 ]; then
    echo "prepare-runner: $mode_cmd changes or judges the installed layout; it runs only on a CI runner as root (CI=true, user 0)." >&2
    exit 2
  fi
fi

gate_node=/opt/mcpack-node/bin/node
gate_mcpack=/opt/mcpack-gate/node_modules/@llvs/mcpack/dist/bin/mcpack.js

# The Perl interpreter's own library folders, as enforce-example.ts declares them (privlib, archlib, perl-base).
perl_libraries() {
  /usr/bin/perl -MConfig -e 'print "$Config{privlibexp}\n$Config{archlibexp}\n"; print "$_\n" for grep { m{/perl-base$} } @INC' |
    while IFS= read -r dir; do
      [ -n "$dir" ] && [ -d "$dir" ] && realpath "$dir"
    done | sort -u
}

# The trees: the code the layout places, and Perl's library folders.
code_trees() {
  printf '%s\n' /opt/mcpack-node /opt/mcpack-gate /opt/mcpack-perl
  perl_libraries
  # The folders the runbook names for Debian-family Perl, in case the interpreter's own answer differs.
  for dir in /usr/share/perl/5.38.2 /usr/lib/x86_64-linux-gnu/perl/5.38.2 /usr/lib/x86_64-linux-gnu/perl-base; do
    [ -d "$dir" ] && printf '%s\n' "$dir"
  done
}

# Every directory the trusted paths pass through: each ancestor of the files, links (and where they lead), and trees.
directories() {
  {
    for file in /opt/mcpack-node/bin/node /opt/mcpack-gate/gate.mjs /opt/mcpack-perl/server.pl /usr/bin/node \
      /usr/local/sbin/mcpack-gate-launcher /usr/bin/perl /usr/bin/env /usr/bin/setpriv /usr/bin/sudo; do
      [ -e "$file" ] || [ -L "$file" ] || continue
      dirname "$file"
      dirname "$(realpath "$file")"
    done
    printf '%s\n' /srv /srv/mcpack-gate /srv/mcpack-gate/private
    code_trees
  } | while IFS= read -r dir; do
    [ -d "$dir" ] || continue
    path="$(realpath "$dir")"
    while :; do
      printf '%s\n' "$path"
      [ "$path" = / ] && break
      path="$(dirname "$path")"
    done
  done | sort -u
}

# The directories above whose mode lets group or others write.
writable_directories() {
  directories | while IFS= read -r dir; do
    perms="$(stat -c '%a' "$dir")"
    # The last two octal digits: group and other. Bit 2 (write) is set in 2, 3, 6 and 7.
    if [ $(((8#$perms) & 8#022)) -ne 0 ]; then
      printf '%s\n' "$dir"
    fi
  done
}

summary() {
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '%s\n' "$*" >>"$GITHUB_STEP_SUMMARY"
  fi
}

print_modes() {
  directories | while IFS= read -r dir; do
    echo "prepare-runner: $(stat -c '%a %U:%G %n' "$dir")"
  done
}

case "$mode_cmd" in
  list)
    print_modes
    ;;

  proof)
    print_modes
    writable="$(writable_directories)"
    if [ -z "$writable" ]; then
      echo "prepare-runner: proof: this image leaves no directory on the layout's paths writable by group or others; nothing to prove, and nothing to tighten."
      summary "Runner preparation, proof: no directory on the layout's paths is writable by group or others."
      exit 0
    fi
    echo "prepare-runner: proof: these directories are writable by group or others on this image:"
    # shellcheck disable=SC2001
    echo "$writable" | sed 's/^/prepare-runner:   /'
    code=0
    report="$(mktemp)"
    "$gate_node" "$gate_mcpack" enforce check --gate-user mcpack-gate --journal /srv/mcpack-gate/private/journal \
      --keys /srv/mcpack-gate/private/keys.json --manifest /srv/mcpack-gate/private/manifest-flow.json \
      --wrapper /usr/local/sbin/mcpack-gate-launcher --script /opt/mcpack-gate/gate.mjs --upstream-code /opt/mcpack-gate \
      --path /srv/mcpack-gate/private/tokens.json --json >"$report" 2>/dev/null || code=$?
    echo "prepare-runner: proof: mcpack enforce check exits $code"
    WRITABLE="$writable" REPORT="$report" "$gate_node" -e '
      const { readFileSync } = require("node:fs");
      const checks = JSON.parse(readFileSync(process.env.REPORT, "utf8")).checks;
      const mode = checks.find((entry) => entry.id === "mode");
      const named = process.env.WRITABLE.split("\n").filter((dir) => mode && mode.detail.includes(dir + " "));
      process.stdout.write("prepare-runner: proof: mode " + (mode ? mode.status : "missing") + ": " + (mode ? mode.detail : "") + "\n");
      if (!mode || mode.status !== "fail" || named.length === 0) {
        process.stderr.write("prepare-runner: proof FAILED: the check must say `mode fail` naming a directory listed above\n");
        process.exit(1);
      }
      process.stdout.write("prepare-runner: proof: the check caught the image'"'"'s weakness, naming " + named[0] + "\n");
    '
    first="$(echo "$writable" | head -n 1)"
    summary "Runner preparation, proof: before tightening, \`mcpack enforce check\` said \`mode fail\` naming a directory this image leaves writable by group or others (writable: $(echo "$writable" | tr '\n' ' '), first listed: \`$first\`)."
    ;;

  tighten)
    writable="$(writable_directories)"
    if [ -z "$writable" ]; then
      echo "prepare-runner: tighten: no directory to tighten."
      summary "Runner preparation: no directory needed tightening."
      exit 0
    fi
    summary "Runner preparation: directories this image leaves writable by group or others, tightened with \`chmod go-w\` (the check is unchanged):"
    while IFS= read -r dir; do
      before="$(stat -c '%a %U:%G' "$dir")"
      chmod go-w "$dir"
      after="$(stat -c '%a %U:%G' "$dir")"
      echo "prepare-runner: TIGHTENED $dir ($before -> $after)"
      summary "- \`$dir\`: $before -> $after"
    done <<<"$writable"
    left="$(writable_directories)"
    [ -z "$left" ] || { echo "prepare-runner: still writable after tightening: $left" >&2; exit 1; }
    print_modes
    ;;

  trees)
    found=0
    while IFS= read -r tree; do
      [ -d "$tree" ] || continue
      echo "prepare-runner: trees: looking in $tree"
      hits="$(find "$tree" -xdev ! -type l -perm /022 2>/dev/null || true)"
      [ -n "$hits" ] || continue
      found=1
      echo "prepare-runner: trees: group- or other-writable inside $tree ($(echo "$hits" | wc -l) entries; first 25):"
      echo "$hits" | head -n 25 | while IFS= read -r hit; do
        owner="$(dpkg -S "$hit" 2>/dev/null | head -n 1 || true)"
        echo "prepare-runner:   $(stat -c '%a %U:%G %n' "$hit") [${owner:-not from a package}]"
      done
      summary "Runner preparation, code trees: group- or other-writable entries inside \`$tree\` (not tightened: a person decides whether it is the image or how Perl ships)."
    done < <(code_trees | sort -u)
    if [ "$found" -ne 0 ]; then
      echo "prepare-runner: trees: FAILED: report these to the board before anything is tightened" >&2
      exit 1
    fi
    echo "prepare-runner: trees: no group- or other-writable entry in any code tree"
    summary "Runner preparation, code trees: none of the layout's or Perl's code trees holds a group- or other-writable entry."
    ;;
esac
