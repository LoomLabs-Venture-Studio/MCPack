---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-29a
requirements: the close-out's hardening items (board, 2026-12-18), from the CTO notes on 21A-24a and 21A-13c in `21A-29-PLAN.md`; draft §3.7 (host-action keys), §1.6 and §1.8, the amendment of 2026-12-16 (declared programs)
status: items 1 and 2 complete (awaiting CTO review); item 3 stopped, not built (signed text)
board_checkpoint: fired for item 3 only (see "Item 3")
---

# 21A-29a Summary: three hardening items

Branch `plan/21a-29a-hardening`, from the phase branch's `4a90ded`. Not pushed. No new dependency, environment variable, rule ID, fact name, record, journal or manifest format.

## Commits

| Commit | What |
|---|---|
| `1c82a7d` | `fix`: item 1, the host-action rule reads a key's last non-empty segment; tests; `docs/contracts.md`, `docs/watch-mode.md`; CHANGELOG |
| `f89b923` | `feat`: item 2, absolute paths inside a declared upstream's options are judged; tests; `docs/enforce-mode.md`; CHANGELOG |
| (this file) | `docs`: this summary |

## Item 1: the host-action rule reads the last non-empty segment

**What changed.** `isHostActionMetaKey` (`src/meta/result.ts`) skips trailing `/` before taking the last segment. `x/www_authenticate/`, `a/b/www-authenticate//`, `www_authenticate/` and `//www_authenticate//` are now removed. `www_authenticate/x/` (last non-empty segment `x`), `/` and `//` are kept, as before.

**Where the rule runs.** The segment reading is inline in `isHostActionMetaKey`, and only `isRemovedResultMetaKey` calls it, so only the result filter changes. That filter covers every result path: a live call, a run on approval, a reconcile, a check-back, in build, wrap and proxy mode and in both gate modes. No other rule reads segments: `src/meta/keys.ts` reads the prefix's labels (before the first `/`), and that's unchanged. Nothing was widened.

The other paths named in the brief never meet the rule:
- **The caller's `_meta`:** §3.7 applies to results only.
- **Watch's prediction (`enforced`):** it is classify's output, which doesn't use the rule.
- **Evidence:** records carry nothing about a result's `_meta`.

A new classify test pins this: watch forwards `x/www_authenticate/` with `wouldDrop`, enforce drops it unless the tool's rule lists it.

**Tests.** In `test/meta-result.test.ts`:
- `HOST_ACTION` gains the trailing-slash forms. The case that kept `x/www_authenticate/` moves to the removed list.
- The kept list gains `www_authenticate/x/` and `/`.
- `REMOVED_WIRE` gains `x/www_authenticate/` and `a/b/www-authenticate//`, so all 15 path tests and both journal tests cover them.

The new test in `test/meta-classify.test.ts` is the caller-side pin.

**At `4a90ded`:** 18 tests in `meta-result.test.ts` fail. The classify pin passes there, as it should, since it describes unchanged behaviour.

## Item 2: absolute paths inside a declared upstream's options

**How the argument rule judges a standalone absolute argument** (`arguments`, `src/enforce/checks/upstream.ts`). It reads the path both as written and through `path.resolve`, each through its links:
- **Missing,** or a component isn't a directory (`ENOTDIR`): skipped.
- **Root's:** a trusted leaf, so `owner` and `mode` require it, and the directories above it, to be root's and not writable by group or others.
- **The gate user's:** a private leaf.
- **Another user's:** `upstream` fails with `upstream "<id>": its argument <path> belongs to user <uid>`.
- **Can't be examined:** `upstream` fails with `upstream "<id>": <path> can't be examined (<code>)`.

A separate `-I` `/x` was already judged: every argument of a declared upstream is an argument, and `/x` is one.

**What changed.** Item 2 applies only when the upstream is declared. Each path `optionPaths(arg)` finds in an argument before the first `--` is added to that argument's forms. It is judged by the same code, so it gets the same tests, the same statuses and the same detail, which names the path and not the whole option. The native form, the Node form, the Node option scan and the `#!` rule are unchanged, and tests pin this.

**The parse.** `optionPaths` is exported and documented, and `docs/enforce-mode.md` describes it. For an argument that starts with `-`, other than `-` and `--`:
- **After `=`:** the value after its first `=`, when that value starts with `/`. Examples: `--import=/x`, `-Mlib=/x`, `-Xpycache_prefix=/x`.
- **Attached:** for `-` followed by one or more ASCII letters or digits and then `/`, the value from that `/`. Examples: `-I/x`, and a cluster such as `-wI/x` or `-abc/x`.

**Decisions:**
- **Clusters are read.** Perl and Python accept clusters: `perl -wI/x`, `perl -wMlib=/x` and `python3 -BXpycache_prefix=/x` all took the path on the build machine. A rule reading only "the rest after the first option character" would miss all three. This is wider than the brief's `-X/value` wording.
- **`=` is read in short options too.** This catches `-Mlib=/x`, which the amendment itself gives as an example.
- **`--` ends the parse.** What follows is judged as a standalone argument, as before.
- **Not read:**
  - relative values (`-Ilib`);
  - URLs (`--import=file:///x`);
  - `:/x`;
  - a long option's attached value without `=` (`--name/x`);
  - non-options (`PREFIX=/x`);
  - `-_/x`.
- **A list is one value:** `--path=/a:/b` is judged whole, and its parts aren't.

**Tests:**
- `test/enforce-option-paths.test.ts` (new): 33 parse cases.
- EN-29a-1 (8 tests): another user's path in each form, before and after the script; root's and the gate user's sets and their `mode` rules; missing paths skipped; unexaminable paths fail; `..` read both ways; `--`; non-path forms; failure order.
- EN-29a-2 (2 tests): native and Node forms unchanged.

**At `4a90ded`:** the 33 parse tests and 6 of the 8 EN-29a-1 tests fail. The 4 that pass at base pin unchanged behaviour: skipped paths, non-path forms and the two scope tests.

## Item 3: stopped, not built

The brief asked for the detail to appear in `mcpack enforce check`. I didn't build it, because doing so would change signed text:
- **The command has no configuration.** Signed §1.8 fixes its flags: `--gate-user`, `--policy-root`, `--journal`, `--keys`, `--manifest`, `--wrapper`, `--service-file`, `--script`, `--upstream-code`, `--path` and `--json`. None of them carries `config.upstreams` or `config.enforce`. MCPack's configuration is a JavaScript object, with no file format the command could read. The manifest holds no `config.enforce`.
- **The amendment says the command is unchanged.** The signed amendment of 2026-12-16 reads: "`mcpack enforce check` (§1.8) can't run `upstream` and is unchanged; an operator dry-runs a declared program's paths by giving the program and each `code` path as `--upstream-code`."
- **The JSON isn't the obstacle.** An added field in `--json` would be allowed, since §1.8 marks it [DOCUMENTED]. But the command has no data to put in it.

The options below are for the board; I picked none:
- (a) A new flag for `enforce check`. This changes §1.8's command line and the amendment's "unchanged".
- (b) The detail in §1.6's startup line. This changes a signed line format.
- (c) The detail in `metrics().copy.enforcement` or the writer record. These are signed formats.
- (d) A separate, new [DOCUMENTED] startup line after §1.6's. This leaves §1.6's line unchanged but adds a line the draft doesn't have.

## Stricter than the signed draft

1. **Item 1 departs from draft §3.7**, "a key whose last `/`-separated segment…". The board approved it, per the brief. It only removes more.
2. **Item 2 departs from the amendment of 2026-12-16**, in two places. Both are fail-closed:
   - "What the operator vouches for", bullet 2: "An argument that carries a path inside an option … isn't a path, so the argument rule doesn't judge it". Paths inside options are now judged.
   - "The check for an upstream with an entry": the argument rule now also covers paths inside options.

## False positives (item 2), not exempted

A value that only looks like a path is judged when it exists, and it fails exactly as the same path would as an argument:
- **A URL path:** `--prefix=/api` is skipped unless `/api` exists.
- **A world-writable directory:** `--log-dir=/tmp` fails `mode` with `/tmp is writable by group or others`, and so does an existing file under `/tmp`.
- **A service account's directory:** `--data=/var/lib/app` owned by such an account fails `upstream` with `upstream "<id>": its argument /var/lib/app belongs to user <uid>`.
- **The script's own options:** a declared program has no entry point, so `perl server.pl --out=/home/agent/x` is judged too.
- **A path the gate can't search:** fails closed with `can't be examined (EACCES)`.

`docs/enforce-mode.md` says this and tells the operator to move such a value or keep it out of the option.

## Files

`src/meta/result.ts`, `src/enforce/checks/upstream.ts`, `test/meta-result.test.ts`, `test/meta-classify.test.ts`, `test/enforce-upstream.test.ts`, `test/enforce-option-paths.test.ts` (new), `docs/contracts.md`, `docs/watch-mode.md`, `docs/enforce-mode.md`, `CHANGELOG.md`, this summary. `README.md` is unchanged. I didn't touch `src/contracts.ts`, the gate file, or the rc21a harness (`test/harness/rc21a-upstream.mjs`, which 29b may be editing), so the live test's upstream doesn't send a trailing-slash key.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` (after staging, each commit) | 897 and 898 files clean |
| `npm run test:coverage` (this worktree) | **33 failures, all in `test/holds.test.ts`, and they predate this work** (see below); 146 other files pass |
| `npm run test:coverage` (a scratch copy of this branch with `holds.test.ts`'s fixed date moved, not committed) | 147 files, 7,112 tests passed; statements 99.39%, branches 98.05%; `src/enforce/checks/upstream.ts` 199/199 statements, 166/166 branches; `src/meta/result.ts` 41/41, 40/40 |
| `npm run test:multi` | 25 files, 91 passed, 1 skipped (the existing environment skip) |
| `npx tsx test/harness/rc21a-self-check.ts` | PASS: 32 passed, 0 failed |
| `npm run example:e2e` | PASS: all 23 checks |
| `npx vitest run test/separate-user-harness.test.ts` | 37 passed |
| Private terms (`git diff --name-only 4a90ded... \| xargs -r grep -n -i -f …`) | nothing printed (this summary included) |

**For the CTO: `test/holds.test.ts` fails from 2026-12-18 on, at `4a90ded` too.** `limitsHarness` pins `T = Date.UTC(2026, 11, 16, 12)`. Every hold it admits is now refused `hold.store_refused`, from the seal or store path, which reads real time somewhere against `T`. Moving `T` to 2026-12-19 makes all 116 tests pass. I confirmed this in a `git archive` copy of `4a90ded`: 33 fail as is, and all pass with `T` moved. CI will fail the same way on any head. I didn't fix it, since it's outside 29a and in a file I wasn't assigned. The same pattern may exist elsewhere, and the fix should make the harness's time relative to now, or seam the clock it reads.
