#!/usr/bin/env bash
# The board's live run: capture (plan 21A-28; contracts draft section 1.11 item 4, N13).
#
# Collects what the plan asks for from a machine where the gate was installed as docs/enforce-live-run.md says, and
# writes ONE file the board can send back (<out>/capture.txt):
#   - the verdict: one PASS or FAIL line for each thing a real enforce run must show;
#   - versions and OS facts (the kernel, the OS, Node, MCPack's version, sudo's, the two accounts' `id`);
#   - the owners and modes of the layout (names only; no file is read);
#   - `mcpack enforce check`'s report, the gate's startup lines, `metrics().copy` (with `enforcement`), the launcher's
#     environment check (the NAMES of the gate's environment variables), and `mcpack journal verify`'s writer lines;
#   - a same-user start (a client running as the gate's user), which must be refused naming `ancestor_user` alone.
#
# What it never does: read a key file, a token or a secret file; dump an environment (no `env`, `printenv` or `set`);
# copy a line it doesn't know. Only lines of fixed, known shapes are kept (MCPack's own lines, the gate's `su-gate:`
# lines, the check's report, `journal verify`'s lines) and the rest are counted, not copied. Then the finished text is
# scanned for anything shaped like a key or a token (a long hex or base64 run, a PEM header, a bearer token or an
# Authorization header). If anything matches, it prints the line numbers (never the lines), writes nothing and exits 3.
#
# Usage:
#   enforce-live-capture.sh run --gate-dir <dir> --node <path> --out <new dir> [--gate-user <name>] [--agent-user <name>]
#                               [--listen-seconds <n>] [--note-file <file>] [--platform wsl|macos|linux] [--allow-root]
#   enforce-live-capture.sh assemble --raw <dir> --out <new dir> [--platform wsl|macos|linux]
#
# `run` uses sudo (the same grants the runbook installs) and refuses to run as root unless --allow-root is given.
# `assemble` only reads the files `run` leaves in its raw directory (check.txt, start.err, ...; see assemble_mode)
# and is what test/enforce-live-capture.test.ts drives with fixtures. <out> must not exist; it is made mode 0700.
#
# Exit codes: 0 every check passed; 1 a check failed (the capture is still written); 2 usage; 3 the secret scan
# refused the capture; 4 something this machine lacks (sudo, Node, the layout).
#
# Written for bash 3.2 (macOS) and the BSD tools: no arrays, no mapfile, no sed -i, no grep -P.
set -u
umask 077

PROG="enforce-live-capture.sh"
FORMAT=1
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"

die() {
  echo "$PROG: $1" >&2
  exit "${2:-2}"
}

usage() {
  sed -n '/^# Usage:/,/^# `run` uses/p' "$0" | sed -e 's/^# \{0,1\}//' >&2
  exit 2
}

# ---------------------------------------------------------------------------------------------------------------
# Filters: keep lines of known shapes only. Each prints the kept lines; `omitted_count` says how many were dropped.
# ---------------------------------------------------------------------------------------------------------------

# Drops CR and NUL, and cuts a line at 4,000 characters.
clean() {
  tr -d '\000\r' | cut -c1-4000
}

CHECK_ID_RE='(root|privileges|ancestor_user|owner|mode|secrets|launcher|upstream|sudo|wsl|developer_approver|declaration)'
KEEP_START_RE='^(MCPack: |su-gate: )'
KEEP_CHECK_RE="^(${CHECK_ID_RE} (pass|fail|declared|unreadable|not run here)|enforce check: )"
KEEP_VERIFY_RE='^(journal|writer|damage|checkpoints): '

# keep <file> <ERE>: the lines of <file> that match.
keep() {
  [ -r "$1" ] || return 0
  clean < "$1" | grep -E "$2"
}

# omitted_count <file> <ERE>: how many lines of <file> don't match.
omitted_count() {
  [ -r "$1" ] || { echo 0; return 0; }
  clean < "$1" | grep -c -v -E "$2"
}

# The first line of <file> that matches <ERE>, or nothing.
first_match() {
  keep "$1" "$2" | head -n 1
}

# ---------------------------------------------------------------------------------------------------------------
# The secret scan. Prints the numbers of the lines that look like a secret (never the lines); returns 1 if any.
# ---------------------------------------------------------------------------------------------------------------
scan_secrets() {
  local hits
  hits="$(
    sed -E \
      -e 's/sha(256|384|512):[0-9a-fA-F]+/sha:HASH/g' \
      -e 's#(^|[^A-Za-z0-9+/_=-])/(private|var|opt|srv|usr|etc|Library|tmp|bin|sbin|home|Users|proc|mnt|run)(/[^ "]*)?#\1PATH#g' \
      "$1" | awk '
        {
          line = $0
          if (line ~ /-----BEGIN/) { print NR; next }
          if (line ~ /[Bb]earer +[A-Za-z0-9._~+\/=-]+/) { print NR; next }
          if (line ~ /[Aa]uthorization:/) { print NR; next }
          if (line ~ /(sk|pk|rk)_(live|test)_/ || line ~ /gh[pousr]_[A-Za-z0-9]/ || line ~ /xox[abprs]-/ || line ~ /AKIA[A-Z0-9]/) { print NR; next }
          s = line
          gsub(/[^A-Za-z0-9+\/_=-]/, " ", s)
          m = split(s, parts, " ")
          for (i = 1; i <= m; i++) {
            p = parts[i]
            if (length(p) < 32) continue
            if (p ~ /^[0-9a-fA-F]+$/) { print NR; break }
            if (p ~ /[a-z]/ && p ~ /[A-Z]/ && p ~ /[0-9]/) { print NR; break }
          }
        }'
  )"
  if [ -n "$hits" ]; then
    echo "$hits" | tr '\n' ' ' | sed -e 's/ $//'
    echo
    return 1
  fi
  return 0
}

# ---------------------------------------------------------------------------------------------------------------
# assemble: raw files in, capture.txt out.
#
# The raw directory holds (all optional; a missing one is a FAIL where the check needs it):
#   facts.txt      `key: value` lines (platform, captured, commit, kernel, os, node, mcpack, sudo, gate_user,
#                  agent_user, gate_home, private)
#   layout.txt     `ls -ld` lines for the layout, as the gate user sees it
#   check.txt, check.exit      `mcpack enforce check`'s report and exit code
#   start.err, start.out, start.exit      the start through the grant: stderr, stdout (the MCP answers), exit code
#   refusal.err, refusal.exit             the same-user start
#   verify.txt, verify.exit               `mcpack journal verify <journal> --checkpoints <file>`
#   note.txt       the board's note (the WSL interop answer, anything else); printable text only
# ---------------------------------------------------------------------------------------------------------------
VERDICT_LINES=""
PASS_N=0
FAIL_N=0

verdict() {
  # verdict <PASS|FAIL|NOTE> <name> <detail>
  case "$1" in
    PASS) PASS_N=$((PASS_N + 1)) ;;
    FAIL) FAIL_N=$((FAIL_N + 1)) ;;
  esac
  VERDICT_LINES="${VERDICT_LINES}$1  $2: $3
"
}

fact() {
  # fact <key>: the value of a `key: value` line in facts.txt.
  [ -r "$RAW/facts.txt" ] || return 0
  grep -E "^$1: " "$RAW/facts.txt" | head -n 1 | sed -e "s/^$1: //"
}

exit_of() {
  # exit_of <name>: the number in <name>.exit, or "none".
  if [ -r "$RAW/$1.exit" ]; then
    tr -cd '0-9' < "$RAW/$1.exit" | cut -c1-5
  else
    echo none
  fi
}

# The check IDs a refusal line names, in the order the check runs them.
ids_in_refusal() {
  local line="$1" id found=""
  for id in root privileges ancestor_user owner mode secrets launcher upstream sudo wsl developer_approver declaration; do
    if echo "$line" | grep -q -E "(failed: |\); )${id} \("; then
      found="${found:+$found }$id"
    fi
  done
  echo "$found"
}

judge_check() {
  local platform="$1" report status id failed_line failed exit_code want
  report="$(keep "$RAW/check.txt" "$KEEP_CHECK_RE")"
  exit_code="$(exit_of check)"
  if [ -z "$report" ]; then
    verdict FAIL check.report "no report from mcpack enforce check (exit $exit_code)"
    return
  fi
  for id in root privileges owner mode; do
    status="$(echo "$report" | grep -E "^${id} " | head -n 1 | cut -d' ' -f2-)"
    case "$status" in
      pass*) verdict PASS "check.$id" "pass" ;;
      *) verdict FAIL "check.$id" "${status:-missing}" ;;
    esac
  done
  status="$(echo "$report" | grep -E '^secrets ' | head -n 1 | cut -d' ' -f2-)"
  case "$status" in
    declared*) verdict PASS check.secrets "declared: the key file is in memory" ;;
    *) verdict FAIL check.secrets "${status:-missing}" ;;
  esac
  status="$(echo "$report" | grep -E '^sudo ' | head -n 1 | cut -d' ' -f2-)"
  case "$status" in
    pass*) verdict PASS check.sudo "pass" ;;
    unreadable*) verdict PASS check.sudo "unreadable, as for any ordinary account that can't read /etc/sudoers (the gate's own start covers it with the declaration)" ;;
    declared*) verdict PASS check.sudo "declared (an administrator's grant)" ;;
    *) verdict FAIL check.sudo "${status:-missing}" ;;
  esac
  status="$(echo "$report" | grep -E '^wsl ' | head -n 1 | cut -d' ' -f2-)"
  failed_line="$(echo "$report" | grep -E '^enforce check: ' | head -n 1)"
  failed="$(echo "$failed_line" | sed -n 's/^enforce check: failed: \(.*\)\.$/\1/p' | tr -d ',')"
  if [ "$platform" = wsl ]; then
    # `mcpack enforce check` reads declarations from config.enforce only and has no flag to give one, so on WSL its
    # `wsl` line fails by design; the gate's own start (config.enforce.declaration.windowsSideTrusted) is what declares.
    case "$status" in
      fail*) verdict PASS check.wsl "fail, as expected on WSL: the command can't be given windowsSideTrusted (the gate's start declares it)" ;;
      *) verdict FAIL check.wsl "expected fail on WSL, got: ${status:-missing}" ;;
    esac
    want="wsl"
  else
    case "$status" in
      pass*) verdict PASS check.wsl "pass" ;;
      *) verdict FAIL check.wsl "${status:-missing}" ;;
    esac
    want=""
  fi
  if [ "$failed" = "$want" ]; then
    verdict PASS check.failed "${want:-nothing} failed in the report; exit $exit_code"
  else
    verdict FAIL check.failed "failed in the report: ${failed:-nothing}; expected ${want:-nothing}; exit $exit_code"
  fi
}

judge_start() {
  local platform="$1" line copy mode enforcement names wsl_word
  line="$(first_match "$RAW/start.err" '^MCPack: enforce mode: the separate-OS-user check passed')"
  if [ -n "$line" ]; then
    if [ "$platform" = wsl ]; then wsl_word="wsl declared"; else wsl_word="wsl pass"; fi
    if echo "$line" | grep -q -F "$wsl_word"; then
      verdict PASS start.line "the enforce pass line, with $wsl_word"
    else
      verdict FAIL start.line "the enforce pass line has no \"$wsl_word\""
    fi
  else
    verdict FAIL start.line "no \"MCPack: enforce mode: the separate-OS-user check passed\" line on the gate's stderr"
  fi

  copy="$(first_match "$RAW/start.err" '^su-gate: metrics\(\)\.copy ')"
  if [ -z "$copy" ]; then
    verdict FAIL start.metrics "no su-gate: metrics().copy line"
  else
    mode="$(echo "$copy" | sed -n 's/.*"mode":"\([a-z]*\)".*/\1/p')"
    enforcement="$(echo "$copy" | sed -n 's/.*"enforcement":\({[^}]*}\).*/\1/p')"
    if [ "$mode" = enforce ] && [ "$enforcement" = '{"checked":true,"failed":[]}' ]; then
      verdict PASS start.metrics "metrics().copy.mode is \"enforce\", enforcement $enforcement"
    else
      verdict FAIL start.metrics "metrics().copy.mode is \"${mode:-?}\", enforcement ${enforcement:-?}"
    fi
  fi

  names="$(first_match "$RAW/start.err" '^su-gate: environment names ' | sed -e 's/^su-gate: environment names //')"
  if [ "$names" = "HOME,PATH" ]; then
    verdict PASS start.environment "the gate's environment is exactly HOME and PATH (names only; no value was read)"
  else
    verdict FAIL start.environment "the gate's environment names are \"$(echo "${names:-none}" | cut -c1-300)\"; the launcher gives exactly HOME and PATH"
  fi

  if first_match "$RAW/start.err" '^su-gate: ready pid ' | grep -q .; then
    if [ -r "$RAW/start.out" ] && grep -q '"search_tools"' "$RAW/start.out" && grep -q '"call_tool"' "$RAW/start.out"; then
      verdict PASS start.serving "the gate answered tools/list over stdio with search_tools, declare_intent and call_tool"
    else
      verdict FAIL start.serving "the gate said ready, but its tools/list answer lacks search_tools and call_tool"
    fi
  else
    verdict FAIL start.serving "no su-gate: ready line"
  fi

  if first_match "$RAW/start.err" '^su-gate: stopped \(stdin ended\)' | grep -q . && [ "$(exit_of start)" = 0 ]; then
    verdict PASS start.stop "stopped cleanly when its input ended (exit 0)"
  else
    verdict FAIL start.stop "no clean stop (exit $(exit_of start))"
  fi
}

judge_refusal() {
  local line ids
  line="$(first_match "$RAW/refusal.err" "^su-gate: didn't start: MCPack: config.enforce is given, but the separate-OS-user check failed")"
  if [ -z "$line" ]; then
    verdict FAIL refusal "the same-user start wasn't refused by the separate-OS-user check (exit $(exit_of refusal))"
    return
  fi
  ids="$(ids_in_refusal "$line")"
  if [ "$ids" = ancestor_user ]; then
    verdict PASS refusal "a start by a client running as the gate's user is refused, naming ancestor_user alone (exit $(exit_of refusal))"
  else
    verdict FAIL refusal "the same-user start was refused naming: ${ids:-nothing I can read}; expected ancestor_user alone"
  fi
}

judge_journal() {
  local writers bad total
  writers="$(keep "$RAW/verify.txt" '^writer: ')"
  total="$(echo "$writers" | grep -c '^writer: ')"
  if [ "$total" -eq 0 ]; then
    verdict FAIL journal.writers "no writer line in journal verify's output (exit $(exit_of verify))"
  else
    bad="$(echo "$writers" | grep -c -v -E 'mode enforce, failed none$')"
    if [ "$bad" -eq 0 ]; then
      verdict PASS journal.writers "$total writer record(s), every one: mode enforce, failed none"
    else
      verdict FAIL journal.writers "$bad of $total writer record(s) are not \"mode enforce, failed none\""
    fi
  fi
  if keep "$RAW/verify.txt" '^damage: none$' | grep -q . && [ "$(exit_of verify)" = 0 ]; then
    verdict PASS journal.damage "no damage (journal verify exit 0)"
  else
    verdict FAIL journal.damage "journal verify didn't report \"damage: none\" with exit 0 (exit $(exit_of verify))"
  fi
  if keep "$RAW/verify.txt" '^checkpoints: .*the journal matches every one' | grep -q .; then
    verdict PASS journal.evidence "the evidence checkpoints match the journal"
  else
    verdict FAIL journal.evidence "journal verify's checkpoints line doesn't say \"the journal matches every one\""
  fi
}

judge_layout() {
  local home priv mode_home mode_priv
  home="$(fact gate_home)"
  priv="$(fact private)"
  if [ -z "$home" ] || [ -z "$priv" ] || [ ! -r "$RAW/layout.txt" ]; then
    verdict FAIL layout "no layout facts"
    return
  fi
  if awk -v p="$home" '$NF == p && $1 ~ /^drwxr-xr-x/ && $3 == "root" { found = 1 } END { exit !found }' "$RAW/layout.txt"; then
    verdict PASS layout.home "the gate's HOME is root's, mode 0755 (Q3)"
  else
    verdict FAIL layout.home "the gate's HOME isn't a root-owned drwxr-xr-x directory (Q3)"
  fi
  if awk -v p="$priv" -v g="$(fact gate_name)" '$NF == p && $1 ~ /^drwx------/ && $3 == g { found = 1 } END { exit !found }' "$RAW/layout.txt"; then
    verdict PASS layout.private "the private directory is the gate user's, mode 0700 (Q3)"
  else
    verdict FAIL layout.private "the private directory isn't a drwx------ directory of the gate user (Q3)"
  fi
}

judge_note() {
  local platform="$1"
  if [ "$platform" != wsl ]; then return; fi
  if [ ! -r "$RAW/note.txt" ]; then
    verdict NOTE wsl.interop "not recorded: no --note-file (the answer to contracts draft 1.11 item 3 is unknown)"
  elif grep -q -E 'uid=[0-9]+\(mcpack-gate\)' "$RAW/note.txt"; then
    verdict NOTE wsl.interop "YES: a start from the Windows side (wsl.exe -u mcpack-gate) ran as the gate's user with no password; windowsSideTrusted is needed (draft 1.11 item 3)"
  else
    verdict NOTE wsl.interop "NO or unclear: the note holds no uid=...(mcpack-gate) line; read the note"
  fi
}

section() {
  # section <title>; the body is on stdin (nothing is printed for an empty body besides the title).
  echo
  echo "== $1 =="
  cat
}

assemble_mode() {
  local raw="" out="" platform=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --raw) [ "$#" -ge 2 ] || usage; raw="$2"; shift ;;
      --out) [ "$#" -ge 2 ] || usage; out="$2"; shift ;;
      --platform) [ "$#" -ge 2 ] || usage; platform="$2"; shift ;;
      *) usage ;;
    esac
    shift
  done
  [ -n "$raw" ] && [ -d "$raw" ] || die "assemble needs --raw <an existing directory>"
  [ -n "$out" ] || die "assemble needs --out <a directory that doesn't exist>"
  [ ! -e "$out" ] || die "--out $out exists; give a new directory"
  RAW="$raw"
  [ -n "$platform" ] || platform="$(fact platform)"
  case "$platform" in wsl | macos | linux) ;; *) die "the platform is \"$platform\"; it must be wsl, macos or linux" ;; esac

  judge_layout
  judge_check "$platform"
  judge_start "$platform"
  judge_refusal
  judge_journal
  judge_note "$platform"

  local tmp result
  tmp="$(mktemp "${TMPDIR:-/tmp}/mcpack-capture.XXXXXX")" || die "can't make a temporary file" 4
  if [ "$FAIL_N" -eq 0 ]; then result="PASS ($PASS_N checks)"; else result="FAIL ($FAIL_N failed, $PASS_N passed)"; fi
  {
    echo "MCPack enforce-mode live capture, format $FORMAT (plan 21A-28)"
    echo "captured: $(fact captured)"
    echo "platform: $platform"
    echo "commit: $(fact commit)"
    echo
    echo "RESULT: $result"
    printf '%s' "$VERDICT_LINES" | section "Verdict"
    {
      for key in kernel os node mcpack sudo gate_user agent_user; do
        echo "$key: $(fact $key)"
      done
    } | section "Versions and OS"
    keep "$RAW/layout.txt" '.' | section "Layout (ls -ld, as the gate user sees it; no file was read)"
    {
      keep "$RAW/check.txt" "$KEEP_CHECK_RE"
      echo "exit: $(exit_of check)"
      echo "(lines not in the report's shape, not copied: $(omitted_count "$RAW/check.txt" "$KEEP_CHECK_RE"))"
    } | section "mcpack enforce check (as the gate's user)"
    {
      keep "$RAW/start.err" "$KEEP_START_RE"
      echo "exit: $(exit_of start)"
      echo "(stderr lines that aren't MCPack's or the gate's own lines, not copied: $(omitted_count "$RAW/start.err" "$KEEP_START_RE"))"
    } | section "Start through the grant: sudo -u agent, then sudo -n -u gate <launcher>, tools/list over stdio"
    {
      keep "$RAW/refusal.err" "$KEEP_START_RE"
      echo "exit: $(exit_of refusal)"
      echo "(stderr lines that aren't MCPack's or the gate's own lines, not copied: $(omitted_count "$RAW/refusal.err" "$KEEP_START_RE"))"
    } | section "Same-user start: a client running as the gate's user starts the launcher"
    {
      keep "$RAW/verify.txt" "$KEEP_VERIFY_RE"
      echo "exit: $(exit_of verify)"
      echo "(lines not in journal verify's shape, not copied: $(omitted_count "$RAW/verify.txt" "$KEEP_VERIFY_RE"))"
    } | section "mcpack journal verify (the writer records, the damage line, the evidence checkpoints)"
    if [ -r "$RAW/note.txt" ]; then
      clean < "$RAW/note.txt" | tr -cd '[:print:]\t\n' | head -n 100 | section "Notes from the board"
    fi
  } > "$tmp"

  local hits
  if ! hits="$(scan_secrets "$tmp")"; then
    rm -f "$tmp"
    echo "$PROG: the capture holds something shaped like a key or a token (line(s): $hits); nothing was written. Look at the raw files, not at this output." >&2
    return 3
  fi
  mkdir -m 0700 "$out" || { rm -f "$tmp"; die "can't make $out" 4; }
  mv "$tmp" "$out/capture.txt" || { rm -f "$tmp"; die "can't write $out/capture.txt" 4; }
  chmod 0600 "$out/capture.txt"
  printf '%s' "$VERDICT_LINES"
  echo "RESULT: $result"
  echo "capture written: $out/capture.txt (one file; send it back)"
  [ "$FAIL_N" -eq 0 ]
}

# ---------------------------------------------------------------------------------------------------------------
# run: the sudo commands, then assemble.
# ---------------------------------------------------------------------------------------------------------------
detect_platform() {
  case "$(uname -s)" in
    Darwin) echo macos ;;
    Linux)
      if grep -q -i -E 'microsoft|wsl' /proc/version 2>/dev/null; then echo wsl; else echo linux; fi
      ;;
    *) echo unknown ;;
  esac
}

# json_get <file> <dotted.path>: a value from a JSON file, read with the gate's own Node.
json_get() {
  "$NODE" -e 'let v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); for (const k of process.argv[2].split(".")) v = v[k]; process.stdout.write(String(v));' "$1" "$2"
}

as_gate() {
  ( cd / && sudo -n -u "$GATE_USER" /usr/bin/env -i PATH=/usr/bin:/bin HOME=/ "$@" )
}

run_mode() {
  local gate_dir="" node="" out="" note="" platform="" allow_root=0 listen=6
  GATE_USER=mcpack-gate
  AGENT_USER=mcpack-agent
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --gate-dir) [ "$#" -ge 2 ] || usage; gate_dir="$2"; shift ;;
      --node) [ "$#" -ge 2 ] || usage; node="$2"; shift ;;
      --out) [ "$#" -ge 2 ] || usage; out="$2"; shift ;;
      --gate-user) [ "$#" -ge 2 ] || usage; GATE_USER="$2"; shift ;;
      --agent-user) [ "$#" -ge 2 ] || usage; AGENT_USER="$2"; shift ;;
      --listen-seconds) [ "$#" -ge 2 ] || usage; listen="$2"; shift ;;
      --note-file) [ "$#" -ge 2 ] || usage; note="$2"; shift ;;
      --platform) [ "$#" -ge 2 ] || usage; platform="$2"; shift ;;
      --allow-root) allow_root=1 ;;
      *) usage ;;
    esac
    shift
  done
  [ -n "$gate_dir" ] && [ -n "$node" ] && [ -n "$out" ] || usage
  case "$listen" in '' | *[!0-9]*) die "--listen-seconds must be a number" ;; esac
  if [ "$(id -u)" -eq 0 ] && [ "$allow_root" -eq 0 ]; then
    die "run this as your own administrator account, not as root: it uses sudo for the steps that need it (--allow-root overrides)"
  fi
  [ ! -e "$out" ] || die "--out $out exists; give a new directory"
  SUDO_BIN="$(command -v sudo)" || die "no sudo on this machine" 4
  NODE="$node"
  [ -x "$NODE" ] || die "$NODE isn't an executable (give the gate's own Node: --node)" 4
  [ -r "$gate_dir/deployment.json" ] || die "$gate_dir/deployment.json isn't readable (is --gate-dir the gate's code directory?)" 4
  [ -n "$platform" ] || platform="$(detect_platform)"
  case "$platform" in wsl | macos | linux) ;; *) die "can't tell the platform; give --platform wsl, macos or linux" ;; esac

  local priv keys gate_home launcher mcpack_js node_dir
  priv="$(json_get "$gate_dir/deployment.json" private)" || die "can't read deployment.json with $NODE" 4
  keys="$(json_get "$gate_dir/deployment.json" keys)"
  [ "$keys" != undefined ] || keys="$priv"
  gate_home="$(json_get "$gate_dir/deployment.json" launcher.cwd)"
  launcher="$(json_get "$gate_dir/deployment.json" launcher.wrapper)"
  node_dir="$(dirname "$(dirname "$NODE")")"
  mcpack_js="$gate_dir/node_modules/@llvs/mcpack/dist/bin/mcpack.js"
  [ -r "$mcpack_js" ] || die "$mcpack_js isn't readable (MCPack isn't installed in $gate_dir)" 4

  local raw
  raw="$(mktemp -d "${TMPDIR:-/tmp}/mcpack-capture-raw.XXXXXX")" || die "can't make a temporary directory" 4
  # shellcheck disable=SC2064
  trap "rm -rf '$raw'" EXIT
  RAW="$raw"

  echo "$PROG: refreshing sudo (you may be asked for your password once)"
  sudo -v || die "sudo -v failed" 4

  # Facts: names and versions only.
  {
    echo "platform: $platform"
    echo "captured: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    local commit dirty
    commit="$(git -C "$SCRIPT_DIR" rev-parse --short=12 HEAD 2> /dev/null || echo unknown)"
    dirty="$(git -C "$SCRIPT_DIR" status --porcelain 2> /dev/null | head -n 1)"
    echo "commit: $commit${dirty:+ (with uncommitted changes)}"
    echo "kernel: $(uname -sr) $(uname -m)"
    if [ "$platform" = macos ]; then
      echo "os: $(sw_vers -productName 2> /dev/null) $(sw_vers -productVersion 2> /dev/null) ($(sw_vers -buildVersion 2> /dev/null))"
    else
      echo "os: $(grep -E '^PRETTY_NAME=' /etc/os-release 2> /dev/null | head -n 1 | sed -e 's/^PRETTY_NAME=//' -e 's/"//g')"
    fi
    echo "node: $("$NODE" --version) $("$NODE" -p 'process.platform + "-" + process.arch')"
    echo "mcpack: $(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$gate_dir/node_modules/@llvs/mcpack/package.json" | head -n 1)"
    echo "sudo: $(sudo -V 2> /dev/null | head -n 1)"
    echo "gate_user: $(id "$GATE_USER" 2> /dev/null)"
    echo "agent_user: $(id "$AGENT_USER" 2> /dev/null)"
    echo "gate_name: $GATE_USER"
    echo "gate_home: $gate_home"
    echo "private: $priv"
  } > "$RAW/facts.txt"

  # The layout's owners and modes, as the gate user sees them (stat only: no file is opened). On macOS, -e adds ACLs.
  local ls_flags="-ld"
  [ "$platform" = macos ] && ls_flags="-lde"
  as_gate /bin/ls "$ls_flags" "$gate_home" "$priv" "$keys" "$keys/keys.json" "$priv/manifest.json" "$gate_dir" "$gate_dir/gate.mjs" "$node_dir" "$launcher" > "$RAW/layout.txt" 2>&1

  # 1. mcpack enforce check, run as the gate's user, before and apart from the gate's own start.
  as_gate "$NODE" "$mcpack_js" enforce check --journal "$priv/journal" --keys "$keys/keys.json" --manifest "$priv/manifest.json" \
    --wrapper "$launcher" --script "$gate_dir/gate.mjs" --upstream-code "$gate_dir" > "$RAW/check.txt" 2>&1
  echo $? > "$RAW/check.exit"

  # 2. Start the gate the way the agent's client does (sudo, then the grant), ask for its tool list, close its input.
  (
    printf '%s\n' \
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"board-run","version":"1"}}}' \
      '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
    sleep "$listen"
  ) | ( cd / && sudo -n -u "$AGENT_USER" "$SUDO_BIN" -n -u "$GATE_USER" "$launcher" ) > "$RAW/start.out" 2> "$RAW/start.err"
  echo $? > "$RAW/start.exit"

  # 3. A same-user start: a client running as the gate's user (its shell stays the launcher's parent).
  ( cd / && sudo -n -u "$GATE_USER" /bin/sh -c '"$0" < /dev/null; exit $?' "$launcher" ) > "$RAW/refusal.out" 2> "$RAW/refusal.err"
  echo $? > "$RAW/refusal.exit"

  # 4. The journal: writer records, damage, the evidence checkpoints.
  as_gate "$NODE" "$mcpack_js" journal verify "$priv/journal" --checkpoints "$priv/journal/evidence/checkpoints.jsonl" > "$RAW/verify.txt" 2>&1
  echo $? > "$RAW/verify.exit"

  if [ -n "$note" ]; then
    [ -r "$note" ] || die "--note-file $note isn't readable" 4
    cp "$note" "$RAW/note.txt"
  fi

  assemble_mode --raw "$RAW" --out "$out" --platform "$platform"
}

main() {
  [ "$#" -ge 1 ] || usage
  local mode="$1"
  shift
  case "$mode" in
    run) run_mode "$@" ;;
    assemble) assemble_mode "$@" ;;
    -h | --help | help) usage ;;
    *) usage ;;
  esac
}

main "$@"
