# 21A-27c: the operator documents (summary)

Branch `plan/21a-27c-operator-docs`, from `3b21fe8`. Docs and one docs test; no source change.

## Commits

1. `docs(21A-27c): the enforce mode page` (`docs/enforce-mode.md`)
2. `docs(21A-27c): the watch mode page` (`docs/watch-mode.md`)
3. `docs(21A-27c): nav, README and contracts link the operator pages; Q3 layout note in the draft` (`mkdocs.yml`, `README.md`, `docs/docs.md`, `docs/contracts.md`, the draft)
4. `test(21A-27c): docs links resolve and the operator pages match the code` (`test/docs-links.test.ts`)
5. `docs(21A-27c): proxy page`, `journal page`, `evidence page`, `approvals page`, `analytics and home page`
6. `docs(21A-27c): changelog` (Phase 21A rewritten once)

## Files outside `files_modified`

- `docs/contracts.md`: one operator link under §9.10 and one under §13.4 (the plan requires them).
- `.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md`: the one-line Q3 amendment under "The layout".
- This SUMMARY.

## Commands run (safe on this machine)

`npm ci`, `npm run build`, `npm run typecheck`, `npm run typecheck:test`, `npm run test:coverage` (145 files, 6,981 tests, 99.39% statements), `npm run example:e2e` (23 checks pass; also `-- --keep` to read real watch records), `cmp README.md docs/docs.md`, `mcpack enforce check` (this machine, `--gate-user nobody --json`, and staged `--policy-root` runs with and without `secure_path` and with the macOS `HOME MAIL` line), `visudo -cf` on the reference grant, `mcpack keys init` and `mcpack manifest pins`, `check` and `hash` into a scratch directory, the reference launcher run from a scratch copy with an argument (exit 64), `npm pack` and an install of the tarball into a scratch prefix (the install commands the page gives, minus `sudo`), a type check of the page's `gate.mjs` snippet against the repo's types, the private-terms grep on every changed file (all 0).

## Checked only against the CI scripts (not run here)

`useradd` lines (`setup-accounts.sh`), `install-fixture.sh`'s `install`/`chown`/`visudo`/`/etc/sudoers.d` steps, the `sudo -u mcpack-gate ...` and `sudo -n -u ...` runs, the Node archive unpack into `/opt`, the systemd unit and launchd plist, doas, and every WSL and macOS step. The service file, macOS and WSL text is marked unverified on the pages.

## Gates

build, typecheck, typecheck:test, coverage (99% floor met), `cmp`, `example:e2e`: green.
`npm run check:invisible`: **fails on a file I did not touch**: `.planning/phases/21-response-hook-and-watch-only-mode/21A-26-SUMMARY.md:39:85` holds a U+200B (it is in `3b21fe8`). CI will fail on the phase branch until it is fixed; I left it (outside `files_modified`).

## For the CTO

- README "Roadmap" still carries the pre-existing bullet "**After 2.0:** copies of one deployment on several machines (a cluster mode)". The checkpoint says not to promise a cluster mode; I left that line and changed the other two (status, "Not in 2.0") not to promise it. Your call.
- The status paragraph says "the rest of Phase 21 and release hardening (Phase 22)"; it doesn't name 21B's response hook.
- `declaredPrograms`' detail is printed nowhere in 2.0 (B.5 item 6); the page says so.
- B.5 item 18 (`PERSISTED_LIMITS`' stale comment) is a source edit: not touched.
- The page's `gate.mjs` passes a string to `manifest.hash`; real JS is fine, but a TypeScript gate needs a `sha384:${string}` cast.

## B-21A checklist (each once, in the CHANGELOG's "Phase 21A" section unless noted)

1-3 config.mode/enforce; 4, 15 developer approver and static principal; 5 writer record (format 2: upgrade notes); 6, 30 fingerprint; 7, 23, 29, 31-32, 34 smaller changes bullet; 8 `_meta` (wire, progress, evidence; three bullets); 9 result `_meta`; 10 argHash; 11 two holders; 12, 17, 33 D9 and UNAVAILABLE; 13, 14 watch approvals and metrics; 16 approver socket; 18 plan engine IDs; 19, 25-27 launch chain; 20, 37 generation fence (upgrade notes and the fence bullet); 21, 28 hold limits and record fitting; 22 example; 24 watch forwards as sent; 35 destination (upgrade notes); 36 file sink.
