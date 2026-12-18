#!/usr/bin/env bash
# The separate-user job's runner preparation (plan 21A-fix8). CI runners only; `list` reads only.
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
#             own and Perl's library folders), CTO decision fix11: image artefacts are tightened, named, with evidence.
#             (1) Proof: each hit's owning package is looked up (`dpkg -S`), the package itself is downloaded
#             (`apt-get download`: the installed version, after an `apt-get update`; if the archive no longer has it, the
#             package's current candidate from `apt-cache policy`, said in the log and $GITHUB_STEP_SUMMARY) and its
#             listing read (`dpkg-deb -c`); every hit must be listed by every owner without
#             group or other write. A hit that no package owns, that its package does not list, or that its package ships
#             writable fails the job with the paths (a finding for the board), and nothing is tightened. (2) Every tree
#             holding hits gets `chmod -R go-w`, one TIGHTENED line per tree with the count and the first 25 paths (log
#             and $GITHUB_STEP_SUMMARY). (3) `find` must then find nothing.
#
# Usage: prepare-runner.sh list|proof|tighten|trees [<dir>...]   (directories: `trees` looks only in those; the guard still applies)
set -euo pipefail

mode_cmd="${1:-}"
tree_args=("${@:2}")
case "$mode_cmd" in list | proof | tighten | trees) ;; *)
  echo "usage: prepare-runner.sh list|proof|tighten|trees [<dir>...]" >&2
  exit 2
  ;;
esac
if [ "${#tree_args[@]}" -gt 0 ] && [ "$mode_cmd" != trees ]; then
  echo "usage: prepare-runner.sh list|proof|tighten|trees [<dir>...]" >&2
  exit 2
fi
if [ "$mode_cmd" = proof ] || [ "$mode_cmd" = tighten ] || [ "$mode_cmd" = trees ]; then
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
  # `trees <dir>...` (the stand-in tests): only those directories. With none, the runner's own trees below.
  if [ "${#tree_args[@]}" -gt 0 ]; then
    printf '%s\n' "${tree_args[@]}"
    return
  fi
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
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    : >"$work/all"
    tree_list="$work/trees"
    code_trees | sort -u >"$tree_list"
    n=0
    while IFS= read -r tree; do
      [ -d "$tree" ] || continue
      n=$((n + 1))
      echo "prepare-runner: trees: looking in $tree"
      printf '%s\n' "$tree" >"$work/tree.$n.name"
      find "$tree" -xdev ! -type l -perm /022 2>/dev/null | sort >"$work/tree.$n.hits" || find_status=$? # unreadable entries are the find's own report; the re-check below looks again
      cat "$work/tree.$n.hits" >>"$work/all"
    done <"$tree_list"
    sort -u -o "$work/all" "$work/all"
    if [ ! -s "$work/all" ]; then
      echo "prepare-runner: trees: no group- or other-writable entry in any code tree"
      summary "Runner preparation, code trees: none of the layout's or Perl's code trees holds a group- or other-writable entry."
      exit 0
    fi
    echo "prepare-runner: trees: $(wc -l <"$work/all") group- or other-writable entries; proving whose they are"

    # Step 1, the proof: which package owns each entry, and what that package itself ships for it.
    xargs -d '\n' -a "$work/all" dpkg -S -- >"$work/dpkg-s" 2>/dev/null || dpkg_status=$? # exit 1 says some entry has no owner: the verdict below names each
    # "pkg[, pkg2]: /path" -> "/path<TAB>pkg pkg2". (A diversion line has no ": /" after the package list: skipped.)
    awk '{
      at = index($0, ": /"); if (at == 0 || $0 ~ /^diversion /) next
      pkgs = substr($0, 1, at - 1); path = substr($0, at + 2); gsub(/, /, " ", pkgs); print path "\t" pkgs
    }' "$work/dpkg-s" | sort -u >"$work/owners"
    : >"$work/listing"
    : >"$work/fallbacks"
    # The index must be current before the proof reads it. A failed update is said and not fatal: the exact version may still come.
    if ! apt-get update >"$work/apt-update.log" 2>&1; then
      echo "prepare-runner: trees: apt-get update failed; going on with the index as it is" >&2
      sed 's/^/prepare-runner:   apt: /' "$work/apt-update.log" >&2 || log_status=$?
    fi
    packages="$(cut -f2 "$work/owners" | tr ' ' '\n' | sort -u)"
    bad=0
    for pkg in $packages; do
      version="$(dpkg-query -W -f='${Version}' "$pkg" 2>/dev/null || version_status=$?)"
      dl="$work/dl.$pkg"
      mkdir -p "$dl"
      chmod 755 "$dl"
      chown _apt "$dl" 2>/dev/null || chown_status=$? # the download sandbox user may not exist; apt then says so and still downloads
      if [ -z "$version" ]; then
        echo "prepare-runner: trees: cannot fetch $pkg=? to read what it ships; nothing is tightened" >&2
        bad=1
        continue
      fi
      if ! (cd "$dl" && apt-get download "$pkg=$version" >"$dl/apt.log" 2>&1); then
        # The installed version may have left the archive (a newer build replaced it): read the current candidate's listing instead.
        candidate="$(apt-cache policy "$pkg" 2>/dev/null | awk '$1 == "Candidate:" { print $2; exit }' || candidate_status=$?)"
        { [ "$candidate" != "(none)" ] && [ "$candidate" != "$version" ]; } || candidate=""
        if [ -z "$candidate" ] || ! (cd "$dl" && apt-get download "$pkg=$candidate" >"$dl/apt-candidate.log" 2>&1); then
          echo "prepare-runner: trees: cannot fetch $pkg=$version to read what it ships${candidate:+ (nor its candidate $candidate)}; nothing is tightened" >&2
          sed 's/^/prepare-runner:   apt: /' "$dl/apt.log" >&2 || log_status=$?
          [ ! -s "$dl/apt-candidate.log" ] || sed 's/^/prepare-runner:   apt: /' "$dl/apt-candidate.log" >&2 || log_status=$?
          bad=1
          continue
        fi
        printf '%s\t%s\t%s\n' "$pkg" "$candidate" "$version" >>"$work/fallbacks"
      fi
      deb="$(find "$dl" -maxdepth 1 -name '*.deb' -print -quit)"
      # dpkg-deb -c: "perms owner/group size date time ./path[/] [-> target | link to target]"
      dpkg-deb -c "$deb" | awk -v pkg="$pkg" '{
        perms = $1
        sub(/^[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +/, "")
        sub(/ -> .*$/, ""); sub(/ link to .*$/, "")
        sub(/^\.\//, "/"); if (length($0) > 1) sub(/\/$/, "")
        print pkg "\t" $0 "\t" perms
      }' >>"$work/listing"
    done
    [ "$bad" -eq 0 ] || exit 1
    # Each hit against each owner's own listing. A hit nobody owns, or one the package does not list, is not proved.
    awk -F'\t' '
      NR == FNR { shipped[$1 SUBSEP $2] = $3; next }
      {
        path = $1; count = split($2, owners, " ")
        for (i = 1; i <= count; i += 1) {
          key = owners[i] SUBSEP path
          if (!(key in shipped)) print "NOT-LISTED\t" owners[i] "\t" path
          else if (substr(shipped[key], 1, 1) != "l" && (substr(shipped[key], 6, 1) == "w" || substr(shipped[key], 9, 1) == "w")) print "SHIPPED-WRITABLE\t" owners[i] "\t" shipped[key] "\t" path
        }
      }' "$work/listing" "$work/owners" >"$work/verdict"
    cut -f1 "$work/owners" | sort -u >"$work/owned"
    comm -23 "$work/all" "$work/owned" | sed 's/^/UNOWNED\t/' >>"$work/verdict"
    if [ -s "$work/verdict" ]; then
      while IFS=$'\t' read -r fpkg fcand fver; do
        echo "prepare-runner: trees: $fpkg: read the candidate $fcand's listing, the installed $fver is no longer in the archive" >&2
      done <"$work/fallbacks"
      echo "prepare-runner: trees: FAILED: these entries are not the image's doing alone (a package ships them writable, a package does not list them, or no package owns them); nothing is tightened. Report to the board." >&2
      sed -n '1,25p' "$work/verdict" | sed 's/^/prepare-runner:   /' >&2
      summary "Runner preparation, code trees: FAILED. $(wc -l <"$work/verdict") entries are shipped group- or other-writable by their package, or are not listed by it, or have no owner (first 25 in the job log)."
      exit 1
    fi
    while IFS=$'\t' read -r fpkg fcand fver; do
      echo "prepare-runner: trees: $fpkg: proved against $fcand, the installed $fver is no longer in the archive"
      summary "Runner preparation, code trees: $fpkg: proved against $fcand, the installed $fver is no longer in the archive."
    done <"$work/fallbacks"
    echo "prepare-runner: trees: proved: every entry is owned by a package that ships its path without group or other write; the image made them writable"

    # Steps 2 and 3: tighten exactly those trees, then look again.
    left=0
    for ((i = 1; i <= n; i += 1)); do
      [ -s "$work/tree.$i.hits" ] || continue
      tree="$(cat "$work/tree.$i.name")"
      count="$(wc -l <"$work/tree.$i.hits")"
      owners_of_tree="$(awk -F'\t' 'NR == FNR { hit[$0]; next } $1 in hit { print $2 }' "$work/tree.$i.hits" "$work/owners" | tr ' ' '\n' | sort -u | tr '\n' ' ' | sed 's/ $//')"
      sed -n '1,25p' "$work/tree.$i.hits" | while IFS= read -r hit; do stat -c '%a %n' "$hit"; done >"$work/tree.$i.first"
      chmod -R go-w "$tree"
      echo "prepare-runner: TIGHTENED $tree: $count entries (packages: ${owners_of_tree}); first 25, with their mode before:"
      sed 's/^/prepare-runner:   /' "$work/tree.$i.first"
      summary "Runner preparation, code trees: TIGHTENED \`$tree\`: $count entries made group- or other-writable by the image (packages: ${owners_of_tree}; each ships these paths without group or other write). First 25, with their mode before:"
      summary "$(sed 's/^/- `/; s/$/`/' "$work/tree.$i.first")"
      find "$tree" -xdev ! -type l -perm /022 2>/dev/null | sort >"$work/tree.$i.after" || find_status=$?
      if [ -s "$work/tree.$i.after" ]; then
        echo "prepare-runner: trees: still group- or other-writable after tightening $tree ($(wc -l <"$work/tree.$i.after") entries; first 25):" >&2
        sed -n '1,25p' "$work/tree.$i.after" >&2
        left=1
      fi
    done
    [ "$left" -eq 0 ] || exit 1
    echo "prepare-runner: trees: re-checked: no group- or other-writable entry is left in any code tree"
    ;;
esac
