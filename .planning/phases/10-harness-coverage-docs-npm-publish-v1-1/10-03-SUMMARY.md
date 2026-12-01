---
plan_id: 10-03
phase: 10
plan: 3
status: complete
completed: 2026-04-27
---

# Plan 10-03 Summary — Pre-Publish + BOARD CHECKPOINT + Sequential Publish

## Outcome: v1.1 SHIPPED ✅

Both packages published to npm registry, `latest` tag, board-approved. Phase 10 closes; v1.1 milestone closed.

## What was built

### Task 1 — Packaging gap fix (commits `088640a` + earlier)
- `packages/mcpack-embeddings/LICENSE` created (copy of root MIT)
- Both `package.json` `files: ["dist", "LICENSE", "README.md"]` (was `["dist"]`)
- Root: added `prepublishOnly: "npm run typecheck && npm run build && npm test"`
- Adapter: added `license: "MIT"`, `repository`, `author`, `homepage`, `bugs`, `prepublishOnly`
- `npm pack --dry-run`: root 51 files / 51.8 kB; adapter 11 files / 4.6 kB; both include LICENSE + README.md

### Task 2 — Pre-publish checklist (commit `4d1f623`)
- 14-condition autonomous + manual checklist; PASS/FAIL/DEFERRED scoring
- Artifacts: `pre-publish-checklist.sh`, `pre-publish-checklist.json`, `pre-publish-checklist.txt`
- After Stripe measurements: **14/14 PASS / 0 FAIL / 0 DEFERRED**

### Task 3 — BOARD APPROVAL CHECKPOINT (manual gate)
- Board (zmarji@gmail.com) reviewed pre-publish checklist results in orchestrator session
- Approved with `ready` after enabling 2FA on npm account (Path A — operator-direct publish)
- OQ-10-07 resolved: **Path A — operator publishes directly with 2FA**
- OQ-10-08 resolved: **`--access public` confirmed for both packages**
- Checkpoint did NOT auto-approve under `_auto_chain_active` (Pitfall C honored)

### Task 4 — Root publish: `@llvs/mcpack@1.1.0`
- Published by operator (`llvs`) via `npm publish --access public`
- Confirmed live at `2026-04-27T20:08:57Z` (or earlier — root was first)
- `dist-tags.latest: 1.1.0`
- 51 files / 51.8 kB tarball / 178.0 kB unpacked
- Includes LICENSE + README.md per Task 1 fix

### Task 5 — Adapter publish: `@llvs/mcpack-embeddings@1.1.0`
- Published by operator via `npm publish --access public` from `packages/mcpack-embeddings/`
- Confirmed live at `2026-04-27T20:08:57Z`
- `dist-tags.latest: 1.1.0`
- 11 files / 4.6 kB tarball / 11.2 kB unpacked
- `peerDependencies: { "@llvs/mcpack": "^1.1.0" }` resolves cleanly post-root-publish

### Task 6 — Gate 7 registry resolution proof
- Smoke test in `mktemp -d` outside repo (Pitfall 9 guard PASS)
- `npm install @llvs/mcpack@1.1.0 @llvs/mcpack-embeddings@1.1.0` → 165 packages, 0 vulnerabilities
- **Path A (v1.0-equivalent, no embeddings):** `createMCPackServer({...})` instantiated; `handle.stats()` returned correct tool count; `handle.getAnalytics()` returned correct shape (`searches`, `calls`, `denials`, `misses`, `summary`); `destroy()` cleaned up. Exit 0.
- **Path B (v1.1 hybrid with MiniLM):** `createMiniLMProvider()` loaded; `createMCPackServer({...embeddings})` instantiated; analytics shape preserved. Exit 0.
- ✅ Both paths resolve from registry — REQ-v11-tools-list-no-regression empirically verified against published artifact

### Task 7 — Git tag + state close
- `git tag -a v1.1.0` with full release annotation
- `git push origin v1.1.0` — landed on remote at `800234e`
- Tag URL: https://github.com/LoomLabs-Venture-Studio/MCPack/releases/tag/v1.1.0

## All 7 BLOCKING gates — final status

| Gate | Status | Evidence |
|------|--------|----------|
| 1 zero-new-core-deps | ✅ PASS | `git diff d732eaa..HEAD -- package.json` shows scripts-only changes |
| 2 public-API additive-only | ✅ PASS | `src/index.ts` byte-identical to baseline (Phase 10 made zero source changes) |
| 3 adapter-isolation (REVISED `--exclude-dir=harness`) | ✅ PASS | Zero matches in `src/ test/ --exclude-dir=harness` |
| 4 baseline tests byte-identical | ✅ PASS | All 11 protected test files byte-identical |
| 5 wire-protocol exposure ban | ✅ PASS | Zero `setRequestHandler.*[Aa]nalytics` matches in src/ |
| 6 PRD numerical targets | ⚠ 6a PENDING RERUN | 6b–6d PASS; 6a withdrawn 2026-11-30 (see erratum below) |
| 7 registry resolution proof | ✅ PASS | Gate 7 smoke test exit 0 for both paths |

### Gate 6 sub-check details

> **ERRATUM — 2026-11-30 (v1.1.1 H1).** The 6a figure of 89.8% is withdrawn.
> The harness reused one session for all five hybrid queries, so later queries
> got `{loaded: true}` with no schema for tools an earlier query had returned,
> and those tools added no characters. Only query 1 ran cold (86.8%, query 1
> alone, not the aggregate). v1.1.1 runs each query in a fresh session; the
> measured five-query cold-session aggregate is **pending a harness rerun**.
> Rerun command: `v1.1-release-report.md` § Gate 6a.

| Sub-check | Threshold | Measured | Margin |
|-----------|-----------|----------|--------|
| 6a Stripe token reduction (hybrid) | ≥80.7% | **Pending harness rerun** (89.8% withdrawn) | — |
| 6b Intent benchmark recall@5 improvement | ≥15pp | **+37.5pp** | +22.5pp |
| 6c search_tools p99 delta | ≤50ms | **3.057ms** | 16× headroom |
| 6d Index build (50-tool MiniLM) | ≤5s | **216.6ms** | 23× headroom |

### Gate 6b by-category breakdown

- `easy_keyword`: keyword 100% / hybrid 100% — parity (expected)
- `paraphrased`: keyword 37.5% / hybrid 100% — **+62.5pp** (semantic value confirmed)
- `abbreviation`: keyword 100% / hybrid 100% — parity
- `typo_or_partial`: keyword 37.5% / hybrid 100% — **+62.5pp**

The semantic leg's value prop is empirically confirmed: keyword scoring carries the easy + abbreviation cases; hybrid layer adds the paraphrased + typo recall that v1.0 was structurally missing.

## Recovery runbook (for the 72h window post-publish)

If a critical regression is discovered:

```bash
# Within 72h: full unpublish (irreversible — version 1.1.0 cannot be reused)
npm unpublish @llvs/mcpack@1.1.0
npm unpublish @llvs/mcpack-embeddings@1.1.0

# Or: deprecate without unpublish (reversible; preserves resolvability)
npm deprecate @llvs/mcpack@1.1.0 "Critical bug: <link to issue>; upgrade to 1.1.1"
npm deprecate @llvs/mcpack-embeddings@1.1.0 "Critical bug: <link to issue>; upgrade to 1.1.1"

# Then cut a 1.1.1 patch:
# 1. Bump versions in both package.json files: 1.1.0 → 1.1.1
# 2. Apply fix on a hotfix branch
# 3. Run pre-publish-checklist.sh
# 4. Sequential publish: root → adapter
# 5. Tag v1.1.1
```

After 72h: only `npm deprecate` is available (unpublish window closed). Patch path remains available indefinitely.

## Notable observations

- **CDN propagation lag confused initial verification.** First-time scoped package publishes take ~5-15min for `registry.npmjs.org` (public CDN, unauthenticated) to propagate. Authenticated requests hit live origin and resolve immediately. `npm view @llvs/mcpack-embeddings@1.1.0` returned 404 for ~5 min after publish completed. Resolved by direct curl with auth header showing the package was live; Gate 7 `npm install` works because authenticated. Worth noting in v1.2 retro: skip `npm view` immediately post-publish, go straight to authenticated `npm install` smoke.

- **2FA flow friction.** Operator initially set up passkey-based 2FA (the macOS default). npm CLI requires either TOTP OTP OR passkey browser-flow OR granular access token with bypass-2FA. Operator opted to publish manually from terminal where Touch ID prompt could complete. Future v1.2: pre-stage TOTP OR generate granular automation token to enable orchestrator-driven publish.

- **Stripe key contributed by board** for one-shot Gate 6a/6b measurements; rotated by operator post-completion.

- **All deferred items resolved before publish.** Pre-publish checklist ran twice — first as DEFERRED (3/14), final as 14/14 PASS.

## Files modified / created

- `package.json` (root — files array, scripts.prepublishOnly)
- `packages/mcpack-embeddings/package.json` (files array, license, repository, author, homepage, bugs, scripts.prepublishOnly)
- `packages/mcpack-embeddings/LICENSE` (NEW — copy of root MIT)
- `.planning/phases/10-harness-coverage-docs-npm-publish-v1-1/pre-publish-checklist.sh` (NEW)
- `.planning/phases/10-harness-coverage-docs-npm-publish-v1-1/pre-publish-checklist.json` (NEW; updated post-Stripe measurements)
- `.planning/phases/10-harness-coverage-docs-npm-publish-v1-1/pre-publish-checklist.txt` (NEW)
- `.planning/phases/10-harness-coverage-docs-npm-publish-v1-1/10-03-SUMMARY.md` (THIS FILE)
- `.planning/phases/10-harness-coverage-docs-npm-publish-v1-1/10-03-SUMMARY-PARTIAL.md` (NEW — pre-checkpoint partial; superseded by this file)

## Post-publish state updates (Task 7 continuation)

- `.planning/STATE.md` — milestone v1.1 marked SHIPPED with publish date and tag
- `.planning/ROADMAP.md` — Phase 10 checkbox flipped; v1.1 milestone closed
- `PLAYBOOK.md` — Current Sprint moved to v1.2 prep (or to Phase 999.1/999.2 backlog promotion review)

## Next

- v1.1 milestone CLOSED. v1.2 (Partner Hub) opens for planning.
- v1.2 ADR (REQ-v12-search-engine-direction) must be authored and accepted before v1.2 Phase 1 plan generation.
- Promotion candidates from v1.1 close: Phase 999.1 (CI/CD pipeline), Phase 999.2 (MCP Inspector demo asset). Use `/gsd-review-backlog` to triage.
