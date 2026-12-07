---
phase: 17
slug: sdk-2-x-port-and-identity-foundation
status: planned
nyquist_compliant: true
wave_0_complete: false
created: 2026-12-05
---

# Phase 17 — Validation Strategy

> Per-phase validation contract for feedback sampling during execution. Built from `17-RESEARCH.md` § Validation Architecture, which holds the full test catalogue.

**Labels.** Phase 17's own tests use eight prefixes: **IV** token verifier, **IM** token-to-principal mapping, **IE** both protocol eras and the port, **IH** handles and schema delivery, **IA** approver-endpoint identity, **SR** static resolver, **IG** ingress edge, **LT** latency re-measure. Tests named by the accepted ADRs keep their IDs: **CT-1 to CT-4** (`call_tool` gated exactly like a direct call, ADR-002 §1), **RR-1 to RR-4** (role-resolution refusals, ADR-004 decision 13), the identity parts of **AP-6, AP-15, AP-16** (approver audience, tenant, person key; ADR-003 §5.2), the ingress part of **AV-4** (byte limits; ADR-003 §5a), and the delegation-depth part of **T-S2** (ADR-001 §7). **FU-nn** are the Phase 17 follow-ups in `REQUIREMENTS.md` §3. In the tables, **R-n** is one of the threat model's 36 security requirements, **TM-nn** a threat in that model, and **RT-nn** a design gap the red teams found (for example RT-06: a tool named like a role granted that whole role; TM-73: role resolution granting more than the configuration says). "The D4 scenario" is the client test written for board decision D4, the choice of SDK and protocol version (`LABELS.md` lists every label).

---

## Test Infrastructure

| Property | Value |
|----------|-------|
| **Framework** | vitest ^4.1.0 with @vitest/coverage-v8 (root); a separate vitest config in `packages/mcpack-oidc` |
| **Config file** | `vitest.config.ts` (root; statements ≥ 99%); new `packages/mcpack-oidc/vitest.config.ts` |
| **Runtime** | Node 22.13.0 or later (the local default shell may be Node 20; select Node 22 with nvm or a `.nvmrc`) |
| **Quick run command** | `npx vitest run test/<area>.test.ts` (one area); adapter: `npm --prefix packages/mcpack-oidc test` |
| **Full suite command** | `npm run typecheck && npm run build && npm run test:coverage && npm --prefix packages/mcpack-oidc run test:coverage` |
| **Harness (recorded, not CI-gated in Phase 17)** | `npx tsx test/harness/latency-v2.ts` (LT), `npx tsx test/harness/surface-cost.ts` (FU-05) |
| **Estimated runtime** | quick < 30 s; full suite ~ 90 s |

---

## Sampling Rate

- **After every task commit:** `npm run typecheck` plus the touched area's quick command
- **After every plan wave:** the full suite command (root coverage ≥ 99% statements; adapter coverage); the four-way era suite (IE-1) in full
- **Before `/gsd-verify-work`:** full suite green on Node 22.13.0 and the latest Node 22 in CI; `npm audit --omit=dev --audit-level=high`; full-length latency run (no `--quick`) recorded; FU-05 decision recorded; FU-01 and FU-02 results, and FU-03 and FU-04 results or waivers, in the phase folder; the CTO's private-content check
- **Max feedback latency:** 30 seconds per task commit

---

## Requirement → Test Map

| Requirement | Behaviour | Tests | Automated command | File exists |
|-------------|-----------|-------|-------------------|-------------|
| REQ-v2-sdk2-both-eras | Both eras, stdio and HTTP, `server/discover` | IE-1, IE-3, IE-4 | `npx vitest run test/eras.test.ts` | ❌ W0 |
| REQ-v2-engine-once | Engine and index built once | IE-5 | `npx vitest run test/eras.test.ts -t IE-5` | ❌ W0 |
| REQ-v2-build-mode-first | Build mode on public SDK APIs | IE-6, ported build suite | `npx vitest run test/build.test.ts test/guards.test.ts` | ✅ port / ❌ |
| REQ-v2-wrap-as-proxy | Proxy; late tools refused | IE-7 | `npx vitest run test/wrap.test.ts` | ✅ rewrite |
| REQ-v2-runtime-floor | Node 22.13; peers equal imports | IE-9 | `npx vitest run test/guards.test.ts -t IE-9` | ❌ W0 |
| REQ-v2-ingress-edge | Byte limits, Host/Origin, SDK reads nothing | IG-1 to IG-9 | `npx vitest run test/http-edge.test.ts test/stdio-edge.test.ts` | ❌ W0 |
| REQ-v2-schema-delivery | Opt-in elision behind principal-bound handles | IH-1 to IH-6 | `npx vitest run test/handles.test.ts test/core.test.ts` | ❌ / ✅ port |
| REQ-v2-search-detail-levels | Detail levels, re-fetch, strict arguments | IH-7, IH-8 | `npx vitest run test/core.test.ts -t IH-7` | ✅ extend |
| REQ-v2-v1-compat | v1.1 suites pass with documented changes | IE-10 | `npm test` | ✅ |
| REQ-v2-identity-hook | One hook, both endpoints, 401 with challenge | IV-14, IE-3, IA-2 | `npx vitest run test/identity-http.test.ts` | ❌ W0 |
| REQ-v2-static-resolver | Static resolver refusals | SR-1 to SR-6 | `npx vitest run test/identity-static.test.ts` | ❌ W0 |
| REQ-v2-oidc-adapter | Verifier rules, zero runtime dependencies | IV-1 to IV-13, IV-15 | `npm --prefix packages/mcpack-oidc test` | ❌ W0 |
| REQ-v2-tenant-namespaces | Canonical tenant and refusals | IM-6 | `npx vitest run test/identity-mapping.test.ts -t IM-6` | ❌ W0 |
| REQ-v2-role-mapping | Configured mapping, default deny | IM-9 | `npx vitest run test/identity-mapping.test.ts -t IM-9` | ❌ W0 |
| REQ-v2-no-token-passthrough | A canary in the token never reaches handlers, the wrapped server or an upstream | IE-8, IG-9 | `npx vitest run test/passthrough.test.ts` | ❌ W0 |
| REQ-v2-approver-identity-groundwork | Approver audience, both-audience refusal, approver principal fields, reusable kit | IA-1 to IA-6 | `npx vitest run test/identity-approver.test.ts` | ❌ W0 |
| REQ-v2-latency-remeasure | ≤ 1 ms added p99 at 1 call, ≤ 2 ms at 32, on 2026-07-28 | LT-1 to LT-3 | `npx tsx test/harness/latency-v2.ts` | ❌ W0 |
| R-1 | No state keyed by transport session | IH-2, IH-4, IE-2 | `npx vitest run test/handles.test.ts test/guards.test.ts` | ❌ W0 |
| R-8 | Principal contents, person key, refusals | IM-1 to IM-8 | `npx vitest run test/identity-mapping.test.ts` | ❌ W0 |
| R-11 | `call_tool` gated like a direct call | CT-1 to CT-4 | `npx vitest run test/call-tool.test.ts` | ❌ W0 |
| R-21 | Identity only from the token or the static principal, both eras | IE-2, IE-3, SR-2 | `npx vitest run test/eras.test.ts -t IE-2` | ❌ W0 |
| R-36 | Role-resolution refusals | RR-1 to RR-4 | `npx vitest run test/roles.test.ts` | ✅ extend |
| FU-01 | Claude Desktop over HTTP | board run | results file `17-FU01-desktop-http.md` | manual |
| FU-02 | OAuth renewal on real clients | SDK-client precursor automated; board run | `npx vitest run test/oauth-renewal.test.ts` + results file `17-FU02-oauth-renewal.md` | ❌ W0 / manual |
| FU-03 | MRTR on real clients (optional) | board run or waiver | phase summary | manual |
| FU-04 | Cursor `call_tool` chat over stdio (optional) | board run or waiver | phase summary | manual |
| FU-05 | Default tool surface decided by token cost | harness + CTO checkpoint | `npx tsx test/harness/surface-cost.ts` | ❌ W0 |
| FU-18 | Prototype finding P-18 regressions | IM-2, IM-3, IM-6 | `npx vitest run test/identity-mapping.test.ts -t FU-18` | ❌ W0 |
| FU-19 | Prototype finding P-19 regressions | IV-8, IV-9, IV-10 | `npm --prefix packages/mcpack-oidc test -- -t FU-19` | ❌ W0 |

---

## Per-Task Verification Map

Generated from the 23 final plans (54 tasks) on 2026-12-05. Every task has an automated command; the longest run of tasks without one is 0. Commands run under Node 22 (each plan's command starts by selecting Node 22 with nvm; that prefix is omitted here). Long commands are shortened with "…"; the plan file holds the full text. Requirements are the plan's; threat references are the threat-model and red-team IDs its `<threat_model>` names (first four).

| Task ID | Plan | Wave | Requirements | Threat Ref | Task | Type | Automated Command | Status |
|---------|------|------|--------------|------------|------|------|-------------------|--------|
| 17-01-1 | 01 | 1 | REQ-v2-runtime-floor | RT-06 | Verify the PR #4 gate, branch from main, record the Node floor, prove the baseline | auto | `test "$(gh pr view 4 --json state -q .state)" = MERGED && test "$(cat .nvmrc)" = "22.13.0" && git merge-base --is-ancestor origin/main HE…` | ⬜ pending |
| 17-01-2 | 01 | 1 | REQ-v2-runtime-floor | RT-06 | Board approval of the SDK 2.x dependency change (D-17-02, D-17-39) | checkpoint | `git diff --quiet origin/main -- package.json package-lock.json && echo "package.json unchanged before approval"` | ⬜ pending |
| 17-01-3 | 01 | 1 | REQ-v2-runtime-floor | RT-06 | Apply the approved dependency change | auto | `node --input-type=module -e "const s=await import('@modelcontextprotocol/server');const st=await import('@modelcontextprotocol/server/std…` | ⬜ pending |
| 17-02-1 | 02 | 2 | R-36, REQ-v2-v1-compat | TM-73 | ADR-004 identity contracts and public type exports | auto | `npm run typecheck && npm run build && npx vitest run test/contracts.test.ts && grep -q "Principal" dist/index.d.ts && grep -q "GateMode" …` | ⬜ pending |
| 17-02-2 | 02 | 2 | R-36, REQ-v2-v1-compat | TM-73 | v2 role format and startup refusals (RR-1 to RR-4) | auto | `npm run typecheck && npx vitest run test/roles.test.ts test/analytics-store.test.ts && npm run test:coverage` | ⬜ pending |
| 17-03-1 | 03 | 2 | REQ-v2-approver-identity-groundwork, REQ-v2-oidc-adapter | TM-01 | TestIssuer minting, forging, delegation chains and the canary helper | auto | `npx vitest run test/identity-kit.test.ts` | ⬜ pending |
| 17-03-2 | 03 | 2 | REQ-v2-approver-identity-groundwork, REQ-v2-oidc-adapter | TM-01 | Loopback issuer server (discovery + JWKS) and toVerifiedToken | auto | `npx vitest run test/identity-kit.test.ts` | ⬜ pending |
| 17-04-1 | 04 | 2 | REQ-v2-ingress-edge | RT-18 | Shared ingress pieces and the byte-limited HTTP body reader | auto | `npm run typecheck && npx vitest run test/ingress.test.ts` | ⬜ pending |
| 17-04-2 | 04 | 2 | REQ-v2-ingress-edge | RT-18 | MCPackStdioTransport and the stdio edge tests (IG-7, IG-8 stdio, AV-4 stdio) | auto | `npm run typecheck && npx vitest run test/stdio-edge.test.ts test/ingress.test.ts && npm run test:coverage` | ⬜ pending |
| 17-05-1 | 05 | 3 | R-8, REQ-v2-tenant-namespaces, FU-18 | RT-03, RT-19, RT-24, TM-01 | Identity configuration snapshot and startup refusals (IM-8, mode) | auto | `npm run typecheck && npx vitest run test/identity-mapping.test.ts -t "IM-8\|mode"` | ⬜ pending |
| 17-05-2 | 05 | 3 | R-8, REQ-v2-tenant-namespaces, FU-18 | RT-03, RT-19, RT-24, TM-01 | VerifiedToken → Principal (IM-1 to IM-7, FU-18) | auto | `npm run typecheck && npx vitest run test/identity-mapping.test.ts && npm run test:coverage` | ⬜ pending |
| 17-06-1 | 06 | 3 | REQ-v2-oidc-adapter, FU-19 | RT-19, TM-01 | Package scaffold for @llvs/mcpack-oidc | auto | `npm --prefix packages/mcpack-oidc run typecheck && node -e "const p=require('./packages/mcpack-oidc/package.json');if(p.dependencies)thro…` | ⬜ pending |
| 17-06-2 | 06 | 3 | REQ-v2-oidc-adapter, FU-19 | RT-19, TM-01 | verifyJws with the D-17-13 / D-17-38 rules (IV-1 to IV-9, IV-12, FU-19) | auto | `npm --prefix packages/mcpack-oidc run typecheck && npm --prefix packages/mcpack-oidc run test:coverage && npm --prefix packages/mcpack-oi…` | ⬜ pending |
| 17-07-1 | 07 | 4 | REQ-v2-schema-delivery, REQ-v2-search-detail-levels, R-1 | TM-07, TM-08 | Principal-bound HandleStore (IH-1, IH-2, IH-6) | auto | `npm run typecheck && npx vitest run test/handles.test.ts` | ⬜ pending |
| 17-07-2 | 07 | 4 | REQ-v2-schema-delivery, REQ-v2-search-detail-levels, R-1 | TM-07, TM-08 | Engine search path v2: strict arguments, detail levels, opt-in elision (IH-2..IH-5, IH-7, IH-8) | auto | `npm run typecheck && npm run build && npx vitest run test/core.test.ts test/handles.test.ts test/build.test.ts test/wrap.test.ts && npm r…` | ⬜ pending |
| 17-08-1 | 08 | 3 | REQ-v2-ingress-edge, REQ-v2-no-token-passthrough | RT-18, TM-02, TM-09 | Token-free AuthInfo, the HTTP edge (both faces) and its refusal tests (IG-1, IG-4, IG-5, IG-6, IV-14) | auto | `npm run typecheck && npm run build && npx vitest run test/http-edge.test.ts` | ⬜ pending |
| 17-08-2 | 08 | 3 | REQ-v2-ingress-edge, REQ-v2-no-token-passthrough | RT-18, TM-02, TM-09 | Remaining edge tests (IG-2, IG-3, IG-8 HTTP, IG-9, fetch-face parity) | auto | `npx vitest run test/http-edge.test.ts && npm run test:coverage` | ⬜ pending |
| 17-09-1 | 09 | 4 | REQ-v2-oidc-adapter, FU-19 | RT-03, TM-01, TM-05 | JwksCache with single flight, minimum interval, max age and hardened fetch (IV-10, IV-11, IV-13, FU-19) | auto | `npm --prefix packages/mcpack-oidc run typecheck && npm --prefix packages/mcpack-oidc test -- jwks && npm --prefix packages/mcpack-oidc te…` | ⬜ pending |
| 17-09-2 | 09 | 4 | REQ-v2-oidc-adapter, FU-19 | RT-03, TM-01, TM-05 | Discovery, createOidcVerifier and README (IV-15, end-to-end) | auto | `npm --prefix packages/mcpack-oidc run typecheck && npm --prefix packages/mcpack-oidc run build && npm --prefix packages/mcpack-oidc run t…` | ⬜ pending |
| 17-10-1 | 10 | 5 | REQ-v2-v1-compat | — | Port the engine-level test suites | auto | `npx vitest run test/hybrid-ranking.test.ts test/semantic-index-build.test.ts test/index-builder.test.ts && ! grep -n "handleSearchTools\\…` | ⬜ pending |
| 17-10-2 | 10 | 5 | REQ-v2-v1-compat | — | Port the harness scripts and the harness test | auto | `npx vitest run test/harness-session.test.ts && env -u STRIPE_SECRET_KEY npx tsx test/harness/stripe-harness.ts && ! grep -n "handleSearch…` | ⬜ pending |
| 17-11-1 | 11 | 5 | R-11, REQ-v2-engine-once, REQ-v2-build-mode-first, REQ-v2-no-token-passthrough, REQ-v2-schema-delivery | TM-02, TM-21, TM-51, TM-73 | Gate and build backend | auto | `npm run typecheck && npm run build && ! grep -nE "as any\|sessionId\|clientInfo\|McpServer" src/gate.ts src/backend.ts \| grep -vE ":[0-9…` | ⬜ pending |
| 17-11-2 | 11 | 5 | R-11, REQ-v2-engine-once, REQ-v2-build-mode-first, REQ-v2-no-token-passthrough, REQ-v2-schema-delivery | TM-02, TM-21, TM-51, TM-73 | Public-API gate harness and gate tests (IE-11 surface, snapshot refusal, IH-5, handler context, IE-5 precursor) | auto | `npx vitest run test/gate.test.ts` | ⬜ pending |
| 17-11-3 | 11 | 5 | R-11, REQ-v2-engine-once, REQ-v2-build-mode-first, REQ-v2-no-token-passthrough, REQ-v2-schema-delivery | TM-02, TM-21, TM-51, TM-73 | call_tool parity suite (CT-1 to CT-4) | auto | `npx vitest run test/call-tool.test.ts && npm run test:coverage` | ⬜ pending |
| 17-12-1 | 12 | 5 | REQ-v2-identity-hook, REQ-v2-static-resolver, REQ-v2-role-mapping, REQ-v2-approver-identity-groundwork, R-21 | RT-03, RT-19, TM-03, TM-58 | Role mapping and the static resolver (IM-9, SR-1 to SR-6) | auto | `npm run typecheck && npx vitest run test/identity-mapping.test.ts test/identity-static.test.ts` | ⬜ pending |
| 17-12-2 | 12 | 5 | REQ-v2-identity-hook, REQ-v2-static-resolver, REQ-v2-role-mapping, REQ-v2-approver-identity-groundwork, R-21 | RT-03, RT-19, TM-03, TM-58 | The identity hook for both endpoints (IA-1 to IA-6) | auto | `npm run typecheck && npx vitest run test/identity-approver.test.ts test/identity-static.test.ts test/identity-mapping.test.ts && npm run …` | ⬜ pending |
| 17-13-1 | 13 | 6 | REQ-v2-build-mode-first, REQ-v2-sdk2-both-eras, REQ-v2-engine-once, REQ-v2-v1-compat, REQ-v2-static-resolver | TM-02, TM-03 | Shared assembly (serve.ts) with serving and startup-refusal tests | auto | `npm run typecheck && npx vitest run test/serve.test.ts test/build.test.ts` | ⬜ pending |
| 17-13-2 | 13 | 6 | REQ-v2-build-mode-first, REQ-v2-sdk2-both-eras, REQ-v2-engine-once, REQ-v2-v1-compat, REQ-v2-static-resolver | TM-02, TM-03 | Move the build-mode suites onto the assembly (IE-10 build part) | auto | `npm run typecheck && npx vitest run test/build.test.ts test/analytics-integration.test.ts` | ⬜ pending |
| 17-13-3 | 13 | 6 | REQ-v2-build-mode-first, REQ-v2-sdk2-both-eras, REQ-v2-engine-once, REQ-v2-v1-compat, REQ-v2-static-resolver | TM-02, TM-03 | Switch createMCPackServer and the public types to v2 | auto | `npm run typecheck && npm run build && ! grep -nE "@modelcontextprotocol/sdk\|_requestHandlers\|markToolLoaded" src/build.ts src/serve.ts …` | ⬜ pending |
| 17-14-1 | 14 | 7 | REQ-v2-wrap-as-proxy, REQ-v2-v1-compat, REQ-v2-no-token-passthrough, R-1 | TM-02, TM-21 | Wrap backend with its own tests (paging, N1, pass-through, token hygiene, peer error) | auto | `npm run typecheck && npx vitest run test/wrap-backend.test.ts` | ⬜ pending |
| 17-14-2 | 14 | 7 | REQ-v2-wrap-as-proxy, REQ-v2-v1-compat, REQ-v2-no-token-passthrough, R-1 | TM-02, TM-21 | mcpack() as an in-process proxy and the rewritten wrap suite (IE-7) | auto | `npm run typecheck && npx vitest run test/wrap.test.ts test/analytics-integration.test.ts test/wrap-backend.test.ts && ! grep -rnE "_reque…` | ⬜ pending |
| 17-14-3 | 14 | 7 | REQ-v2-wrap-as-proxy, REQ-v2-v1-compat, REQ-v2-no-token-passthrough, R-1 | TM-02, TM-21 | Delete the legacy v1 session path | auto | `test ! -e src/session.ts && npm run typecheck && npm run build && ! grep -rnE "handleSearchTools\|markToolLoaded\|STDIO_SESSION_ID\|Sessi…` | ⬜ pending |
| 17-15-1 | 15 | 7 | REQ-v2-latency-remeasure | — | Shared corpus and the era-asserted latency harness (LT-1, LT-2, LT-3) | auto | `npm run latency -- --quick && node -e "const r=require('./test/harness/latency-v2-report.json');if(!r.runs.every(x=>x.protocol==='2026-07…` | ⬜ pending |
| 17-15-2 | 15 | 7 | REQ-v2-latency-remeasure | — | Full-length run and the recorded result | auto | `node -e "const r=require('./test/harness/latency-v2-report.json');if(r.quick)throw new Error('quick report');if(!r.runs.every(x=>x.protoc…` | ⬜ pending |
| 17-16-1 | 16 | 7 | REQ-v2-identity-hook, R-8, R-21, REQ-v2-oidc-adapter, FU-02, FU-18, FU-19 | RT-19, TM-01, TM-04, TM-58 | HTTP identity integration suite (success criterion 2, IV-14, IE-3, FU-18, FU-19) | auto | `npx vitest run test/identity-http.test.ts` | ⬜ pending |
| 17-16-2 | 16 | 7 | REQ-v2-identity-hook, R-8, R-21, REQ-v2-oidc-adapter, FU-02, FU-18, FU-19 | RT-19, TM-01, TM-04, TM-58 | Local test authorization server and the SDK-client renewal precursor (FU-02) | auto | `npx vitest run test/oauth-renewal.test.ts` | ⬜ pending |
| 17-16-3 | 16 | 7 | REQ-v2-identity-hook, R-8, R-21, REQ-v2-oidc-adapter, FU-02, FU-18, FU-19 | RT-19, TM-01, TM-04, TM-58 | The board's FU-02 server | auto | `out="$(mktemp)" && npx tsx test/harness/fu02-server.ts --self-test --access-ttl 2 --max-lifetime-minutes 1 2>"$out" && ! grep -q "eyJ" "$…` | ⬜ pending |
| 17-17-1 | 17 | 8 | REQ-v2-sdk2-both-eras, REQ-v2-engine-once, R-1, R-21, REQ-v2-v1-compat | TM-07, TM-08, TM-58 | Four-way client matrix with era assertion | auto | `npx tsc --noEmit --strict --skipLibCheck --module NodeNext --moduleResolution NodeNext --target ES2022 --verbatimModuleSyntax --types nod…` | ⬜ pending |
| 17-17-2 | 17 | 8 | REQ-v2-sdk2-both-eras, REQ-v2-engine-once, R-1, R-21, REQ-v2-v1-compat | TM-07, TM-08, TM-58 | Both-eras suite (IE-1 to IE-5, IE-11; success criterion 1) | auto | `npx vitest run test/eras.test.ts && npm run test:coverage` | ⬜ pending |
| 17-18-1 | 18 | 9 | REQ-v2-no-token-passthrough, REQ-v2-runtime-floor, REQ-v2-build-mode-first, R-21, R-1 | TM-02, TM-58 | Static guards (IE-2 source scan, IE-6, IE-9) | auto | `npx vitest run test/guards.test.ts` | ⬜ pending |
| 17-18-2 | 18 | 9 | REQ-v2-no-token-passthrough, REQ-v2-runtime-floor, REQ-v2-build-mode-first, R-21, R-1 | TM-02, TM-58 | Canary passthrough test (IE-8, IG-9 end to end) | auto | `npx vitest run test/passthrough.test.ts test/guards.test.ts && npm run test:coverage` | ⬜ pending |
| 17-19-1 | 19 | 8 | FU-05 | TM-51 | Surface-cost harness and the 50-tool measurement | auto | `env -u STRIPE_SECRET_KEY npx tsx test/harness/surface-cost.ts && node -e "const r=require('./test/harness/surface-cost-report.json');if(!…` | ⬜ pending |
| 17-19-2 | 19 | 8 | FU-05 | TM-51 | CTO decision on the default tool surface (FU-05) | checkpoint | `test -s test/harness/surface-cost-report.json && test -s .planning/phases/17-sdk-2-x-port-and-identity-foundation/17-FU05-surface.md` | ⬜ pending |
| 17-19-3 | 19 | 8 | FU-05 | TM-51 | Record the decision and apply it | auto | `grep -nE "^Decision: (call-tool-only\|opt-in-listing)" .planning/phases/17-sdk-2-x-port-and-identity-foundation/17-FU05-surface.md && npm…` | ⬜ pending |
| 17-20-1 | 20 | 8 | FU-01, FU-02, FU-03, FU-04 | TM-03 | Prepare the procedures, the spike host patch and the results files | auto | `cd .planning/phases/17-sdk-2-x-port-and-identity-foundation && test -s 17-FU01-spike-host.patch && grep -q "host" 17-FU01-spike-host.patc…` | ⬜ pending |
| 17-20-2 | 20 | 8 | FU-01, FU-02, FU-03, FU-04 | TM-03 | Board runs FU-01 and FU-02 (and FU-03, FU-04 if time allows) | checkpoint | `test -s .planning/phases/17-sdk-2-x-port-and-identity-foundation/17-FU01-desktop-http.md && test -s .planning/phases/17-sdk-2-x-port-and-…` | ⬜ pending |
| 17-20-3 | 20 | 8 | FU-01, FU-02, FU-03, FU-04 | TM-03 | Record the board's results | auto | `cd .planning/phases/17-sdk-2-x-port-and-identity-foundation && grep -qE "^Result: (PASS\|FAIL)" 17-FU01-desktop-http.md && grep -q "Teard…` | ⬜ pending |
| 17-21-1 | 21 | 9 | REQ-v2-runtime-floor, REQ-v2-wrap-as-proxy, REQ-v2-v1-compat, REQ-v2-oidc-adapter | — | CI for SDK 2.x, Node 22.13 and the adapter | auto | `grep -q "22.13.0" .github/workflows/ci.yml && grep -q "sdk2-compat" .github/workflows/ci.yml && grep -q "@modelcontextprotocol/server@" .…` | ⬜ pending |
| 17-21-2 | 21 | 9 | REQ-v2-runtime-floor, REQ-v2-wrap-as-proxy, REQ-v2-v1-compat, REQ-v2-oidc-adapter | — | CHANGELOG upgrade notes and minimal doc corrections | auto | `cmp -s README.md docs/index.md && grep -q "Upgrade notes (2.0.0 in progress)" CHANGELOG.md && for t in "22.13" "createHttpListener" "serv…` | ⬜ pending |
| 17-22-1 | 22 | 10 | REQ-v2-runtime-floor, REQ-v2-v1-compat | — | Full local gate and the gate record | auto | `npm run typecheck && npm run build && npm run test:coverage && npm --prefix packages/mcpack-oidc run test:coverage && npm audit --omit=de…` | ⬜ pending |
| 17-22-2 | 22 | 10 | REQ-v2-runtime-floor, REQ-v2-v1-compat | — | CTO private-content check, push and draft PR | checkpoint | `test -z "$(git status --porcelain)" && git log --oneline origin/main..HEAD \| head -50` | ⬜ pending |
| 17-22-3 | 22 | 10 | REQ-v2-runtime-floor, REQ-v2-v1-compat | — | Watch CI and record the results | auto | `gh pr checks && grep -q "CI run" .planning/phases/17-sdk-2-x-port-and-identity-foundation/17-PHASE-GATE.md && grep -q "22.13.0" .planning…` | ⬜ pending |
| 17-23-1 | 23 | 3 | R-36, REQ-v2-v1-compat | TM-73 | Build mode passes the role options; build-mode tests updated | auto | `npm run typecheck && npx vitest run test/build.test.ts test/analytics-integration.test.ts test/roles.test.ts` | ⬜ pending |
| 17-23-2 | 23 | 3 | R-36, REQ-v2-v1-compat | TM-73 | Wrap mode passes the role options; options become required | auto | `npm run typecheck && npm run build && npm run test:coverage` | ⬜ pending |

*Status: ⬜ pending · ✅ green · ❌ red · ⚠️ flaky*

---

## Wave 0 Requirements

The test infrastructure each later test depends on, and the plan that creates it. Each is created no later than the first plan whose commands use it.

- [ ] Board checkpoint D-17-02 approved; `package.json` and lockfile updated (peers, dev dependencies, `engines`), `.nvmrc` — plan 17-01
- [ ] `test/support/identity-kit.ts` — local issuers, JWKS and discovery server, attack-token minting, canary — plan 17-03
- [ ] `test/support/line-transport.ts` — stdio test transport — plan 17-04
- [ ] `packages/mcpack-oidc/` scaffold with its own `vitest.config.ts`, tsconfig and package.json (no `dependencies`) — plan 17-06
- [ ] `test/support/gate-harness.ts` — a public-API replacement for the ported v1.1 suites' calls into the SDK's private handler map — plan 17-11
- [ ] `test/support/clients.ts` — the four-way client matrix, with the protocol era asserted on every connection — plan 17-17 (17-18 depends on it)
- [ ] `test/harness/latency-v2.ts` — plan 17-15; `test/harness/surface-cost.ts` — plan 17-19
- [ ] CI: Node 22.13.0 and latest Node 22; SDK 2.x floor and latest; the adapter's tests — plan 17-21
- [ ] The test files marked ❌ W0 above — each created by the plan whose tasks run it

---

## Manual-Only Verifications

| Behavior | Requirement | Why Manual | Test Instructions |
|----------|-------------|------------|-------------------|
| Claude Desktop reaches the gate over HTTP through a short-lived public deployment | FU-01 | Needs the board's Railway project and Claude Desktop on the board's machine | `spike/clients/BOARD-RUNBOOK.md`, the D4 scenario on the `call_tool` surface; deployment torn down afterwards |
| A real client renews its OAuth token without a second sign-in | FU-02 | Claude Code's sign-in opens a browser on the board's machine; Desktop needs public HTTPS | `16-THRESHOLDS.md` §2.4 against Phase 17's HTTP endpoint and the test authorization server, with D-17-39 item 6's safeguards |
| MRTR holds on real clients | FU-03 (optional) | Only Claude Code speaks 2026-07-28; needs the board's machine | Runbook optional step (`--hold-mode mrtr`), or a recorded waiver |
| Cursor `call_tool` chat over stdio | FU-04 (optional) | Needs the board's Cursor | Runbook, or a recorded waiver |
| The default tool surface | FU-05 | A product decision on measured numbers | CTO reviews the `surface-cost.ts` results and records the decision |

---

## Validation Sign-Off

- [x] All tasks have `<automated>` verify or Wave 0 dependencies (54 of 54)
- [x] Sampling continuity: no 3 consecutive tasks without automated verify (longest run: 0)
- [x] Wave 0 covers all MISSING references (each mapped to its creating plan above)
- [x] No watch-mode flags in any verify command
- [x] Feedback latency < 30 s for per-task commands, with three deliberate exceptions the plans name: 17-01 Task 1 (baseline suite), 17-15 Task 1 (benchmark smoke run) and 17-22 Task 1 (phase gate); full suites run at each plan's last task
- [x] `nyquist_compliant: true` set in frontmatter

**Approval:** planning sign-off 2026-12-05. `wave_0_complete` turns true during execution, when plans 17-01, 17-03, 17-04, 17-06, 17-11 and 17-17 are done.
