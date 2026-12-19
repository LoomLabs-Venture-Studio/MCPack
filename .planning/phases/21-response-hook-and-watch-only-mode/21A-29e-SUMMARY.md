# 21A-29e: the board's config answers (2026-12-19)

Three commits on `plan/21a-29e-config-answers` (from `60c9ea9`). Items are the close-out decisions 2, 10 and 4 in `21-CONTEXT.md`.

## A. `npm_` in any letter case (`313c8ad`)
- `src/enforce/names.ts`: `startsWithLaunchPrefix` and `foldForPrefix`; only `npm_` folds. `launchSensitive` and the `sudo` `env_keep` judge (`src/enforce/sudo/defaults.ts`, including globs such as `NPM_*`, `NP*`) use them. Tests: `NPM_CONFIG_PREFIX`, `Npm_config_x`, `npm_x`, `NPM_` caught; `NPMX`, `NPM`, `XNPM_CONFIG` not.
- Other entries checked: `NODE_` (the Node.js runtime reads `NODE_OPTIONS` and the rest as written on POSIX), `LD_` and `DYLD_` (the dynamic loaders compare as written), `BASH_FUNC_` (bash imports exact names). No evidence of case-insensitive reading, so unchanged. npm is the one that lower-cases (`npm_config_*`).
- Docs: `docs/enforce-mode.md` list; CHANGELOG line.

## B. Capitals in `allowedHosts` and `allowedOrigins` (`465b346`)
- New `src/transport/allowlist.ts` (`refuseCapitalEntries`): the message names the option and position, never the value. Called from `createHttpEdge` (every mode's `createHttpListener`) and `createApproverListener` (TCP options, before the socket check). Origin entries: capitals anywhere, scheme included.
- fix13's tests now expect a startup error on every SDK; lower-case entries work. Added a `serve.test.ts` case. Docs: `types.ts` TSDoc, `docs/approvals.md`. CHANGELOG marks it breaking.

## C. Developer approver inert in 2.0 (docs only)
- `types.ts` TSDoc, `docs/approvals.md` (warning), `docs/enforce-mode.md` (check row, bullet), one clause in `docs/watch-mode.md`, CHANGELOG. README unchanged. No behaviour change.

## Gates
Build, typecheck, typecheck:test, check:invisible, `cmp README.md docs/docs.md`: clean. `test:coverage`: 148 files, 7,139 tests, 99.77% statements. rc21a self-check: 32 passed. SDK 2.6.0 `npm test`: see the report. No signed format changed.
