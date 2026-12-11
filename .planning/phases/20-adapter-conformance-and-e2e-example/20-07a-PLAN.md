---
phase: 20-adapter-conformance-and-e2e-example
plan: 07a
type: execute
wave: 2
depends_on: []
files_modified:
  - src/contracts.ts
  - src/identity/limits.ts
  - src/identity/principal.ts
  - src/identity/static.ts
  - src/identity/config.ts
  - src/identity/resolver.ts
  - CHANGELOG.md
  - test/identity-limits.test.ts
  - test/identity-http.test.ts
  - test/identity-static.test.ts
  - test/identity-mapping.test.ts
  - test/identity-surrogates.test.ts
  - test/admission.test.ts
  - test/contracts.test.ts
autonomous: true
board_checkpoint: "Stop if a signed limit, the order copy-check-freeze, a refusal's wire text or an operator line (draft §7) would change; if the worst-case held-call test finds a call that fails after admission (at the writer) rather than at it; or if CI's latency job on PR #9 misses a CI ceiling after the merge."
requirements: []
must_haves:
  truths:
    - "PERSISTED_LIMITS gains exactly the eight signed keys and values (§7)"
    - "One check copies a principal's own fields, checks every §7 limit on the copy, deep-freezes it and returns only the copy; MCPack-made principals are kept in a WeakSet and pass without a copy"
    - "A token whose principal would be over any limit gets today's 401 invalid_token with the fixed text, and the operator line once per issuer"
    - "A static principal (identity.static or developerApprover.principal) whose derived budgetKey is over 2,048 bytes is a startup error; a claims allowlist over 64 names, or with a name over 256 bytes or a lone surrogate, is a startup error"
    - "A custom identity.resolver's principal goes through the check; over a limit, the token is refused and the resolver's operator line is printed once"
    - "8 KiB of arguments with the largest principal the limits allow is either held or denied record_too_large at admission; nothing fails later at the writer"
---

<objective>
Identity limits (Q4g, carry 14) for the principals MCPack makes and for custom resolvers. This is the first half of the outline's 20-07. The signed draft grew it past the scope limits. 20-07b applies the same check at the other entry points and adds the webhook verifier's removal floor.

Builds draft §7 (f011bf3):
- the eight `PERSISTED_LIMITS` keys;
- "What the scope limits do", with the worst-case test;
- "Principals made by MCPack";
- the checks of "Principals from outside", for the resolver;
- the cache;
- the refusal table's HTTP, approver-endpoint and stdio rows;
- the operator lines for tokens and the resolver;
- B-20-4, in part.

The field is still `budgetKey` here. 20-14a renames it `quotaKey` (§8.1), and `principalKeyBytes` applies to it under either name. The check on sealed principals read back from storage (§8.1, `openStoredRequest` and `openPlanRequest`) is 20-14a's.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§7, §8.1, §10 B-20-4, §11 the attention notes)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (Q4g)

Line references are to `feat/20-conformance-e2e` at 576920b.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-07a): ...` / `test(20-07a): ...`.

**Timeouts.** Only a test whose subject is a timeout gets a short timeout. Time with `performance.now()`, never `Date.now()`.

**Test first.** Write each limit's test first, and commit it failing.

**Latency (call path).** The token mapping and the resolver run on every HTTP request. Keep the check to one pass over the copy, and keep MCPack-made principals on the `WeakSet` fast path. Engineers don't run the latency harness locally. The gate is CI's `latency` job on PR #9 after the merge, both steps. `ph2-timing` must stay PASS.

**Merge order.** `src/contracts.ts` and `test/contracts.test.ts`: after 20-05a, before 20-14a. No other shared file in the §3 order is touched.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The limits and the one check</name>
  <files>src/contracts.ts, src/identity/limits.ts, test/identity-limits.test.ts, test/contracts.test.ts</files>
  <read_first>
    - Draft §7: the limits block, "Principals from outside" steps 1–3, "The cache"
    - `src/contracts.ts:96-102` (`PERSISTED_LIMITS` and its comment)
    - `src/identity/resolver.ts:215-231` (`isUsablePrincipal`, `carriesLoneSurrogate`)
    - `src/identity/principal.ts:199-204` (tenant) and `:268` (finite claim numbers); `src/identity/static.ts:153` (`TENANT_BYTES`)
  </read_first>
  <action>
    1. Add the eight keys to `PERSISTED_LIMITS` with the signed values: `principalScopes` 128, `scopeBytes` 256, `principalScopesBytes` 4096, `issuerBytes` 2048, `tenantBytes` 289, `principalKeyBytes` 2048, `principalClaims` 64, `claimNameBytes` 256. Use one comment per key, as in the draft. Leave the existing comment's engine sentence to 20-14b.

       **The drift test.** `test/contracts.test.ts` compares `PERSISTED_LIMITS` word for word with ADR-004 v0. Add it to 20-05a's `PHASE_20_PENDING` map (§7). For it, assert that every v0 key keeps its v0 value (parsed from the v0 block) and that the only other keys are the eight above, with their values. 20-15b removes the map once v1's block exists.
    2. Create `src/identity/limits.ts` with one internal check, for example `admitPrincipal(value): Principal | undefined`:
       - **Fast path:** a principal in the module's `WeakSet` (made or already admitted by MCPack) is returned as it is.
       - **Copy:** otherwise, copy the principal's own data fields (`kind`, `issuer`, `subject`, `tenant?`, `clientId?`, `budgetKey`, `userKey`, `scopes`, `delegation`, `claims?`, `tokenExpiresAt?`). Read each field once, and drop unknown fields.
       - **Check** every §7 limit on the copy, as listed in "Principals from outside", step 2: `kind`; `issuer` (`issuerBytes`); `subject`; `tenant`; `clientId`; `budgetKey` and `userKey` (`principalKeyBytes`); `scopes` (own string elements, no holes, the three scope limits, with `principalScopesBytes` measured on `JSON.stringify(scopes)`); `delegation` (at most 8 own hop objects); `claims` (count, name bytes, value types and sizes, finite numbers); `tokenExpiresAt` (finite); and no lone surrogate anywhere.
       - **Freeze:** deep-freeze the copy, add it to the `WeakSet`, and return it.

       Export a way for MCPack's own constructors to register what they made: the token mapping's result, `createStaticPrincipal`'s result.
    3. Keep `isUsablePrincipal` as it is in this plan, so the other entry points work until 20-07b switches them.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npx vitest run test/identity-limits.test.ts test/contracts.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - Tests (family `ID-L-n`), at each limit's edge (at the limit passes, one over fails, multibyte UTF-8 at the edge):
      - 128 scopes pass and 129 fail;
      - a 256-byte scope passes and 257 fails;
      - scopes whose JSON is 4,096 bytes pass and 4,097 fail, including escapes that grow the JSON;
      - issuer 2,048 and 2,049; tenant 289 and 290; `budgetKey` and `userKey` 2,048 and 2,049;
      - `subject` and `clientId` 256 and 257 bytes; `delegation` 8 and 9 hops, and each hop's strings at their limits; a claim value at 256 and 257 bytes; empty strings where a field must be non-empty; a `kind` other than the signed values;
      - 64 claims and 65; a 256-byte claim name and 257;
      - a `NaN` and an `Infinity` claim fail; a non-finite `tokenExpiresAt` fails;
      - a sparse `scopes` array fails; a `scopes` getter is read once;
      - a lone surrogate in any string fails.
    - The copy drops an unknown field.
    - A shallow-frozen input with a mutable `scopes` array, changed after admission, leaves the admitted copy unchanged.
    - A principal already admitted is returned as it is, without another copy.
  </acceptance_criteria>
  <done>One check enforces §7's limits everywhere it is called.</done>
</task>

<task type="auto">
  <name>Task 2: MCPack's own principals, the resolver, and the operator lines</name>
  <files>src/identity/principal.ts, src/identity/static.ts, src/identity/config.ts, src/identity/resolver.ts, CHANGELOG.md, test/identity-http.test.ts, test/identity-static.test.ts, test/identity-mapping.test.ts, test/identity-surrogates.test.ts</files>
  <read_first>
    - Draft §7: "Principals made by MCPack", the refusal table, "Operator lines"
    - `src/identity/principal.ts:75-112` (the token mapping; scopes at :83-84) and `:246-251` (the operator-line style)
    - `src/identity/static.ts:124-134` (`validateStaticConfig`) and `:218-239`; `src/serve.ts:668` and `:1132-1142` (both call `validateStaticConfig`, so no `serve.ts` change is expected)
    - `src/identity/config.ts:340-351` (`checkUrl`, no length limit) and `:534-543` (`snapshotClaims`, with `claimName` at :369)
    - `src/identity/resolver.ts:98-112` (a custom resolver's result) and `:152` (the fixed text)
    - `src/approver/routes.ts:121` (the approver endpoint's 401)
  </read_first>
  <action>
    1. **The token mapping.** After the lone-surrogate check (`principal.ts:84`), apply the three scope limits. Before returning, run the built principal through Task 1's check, and register it on success. If it is over any limit (including an issuer over 2,048 bytes, or a `budgetKey` or `userKey` that JSON escaping grew past 2,048), refuse the token: `null`, so today's 401 `invalid_token` and fixed text, at the MCP and approver endpoints alike. Print the first signed operator line at most once per process per issuer, with the issuer display-escaped:

       `MCPack: a token from issuer "<issuer>" was refused: its principal is over MCPack's identity limits (PERSISTED_LIMITS; most often more than 128 scopes, a scope over 256 bytes, or more than 4,096 bytes of scopes as JSON). Check what this issuer puts in access tokens for this server's audiences (the MCP endpoint and the approver endpoint).`

       Bound the per-issuer set by the number of configured issuers.
    2. **The static principal.** `validateStaticConfig` also refuses a derived `budgetKey` (`JSON.stringify([issuer, tenant, subject, clientId])`) over 2,048 bytes, as a startup error that names the field. It covers `identity.static` and `config.developerApprover.principal`. `createStaticPrincipal` registers its result.
    3. **The claims allowlist.** `snapshotClaims` refuses more than 64 names, and `claimName` refuses a name over 256 UTF-8 bytes or with a lone surrogate. Both are startup errors that name the issuer's field.
    4. **A custom resolver.** At `resolver.ts:106`, replace `isUsablePrincipal` and the separate surrogate check with Task 1's check, and use only the returned copy from then on, the static-transport checks included. On failure, refuse as today (`null`). Print the second signed line once per process for this source:

       `MCPack: the identity resolver gave a principal over MCPack's identity limits; it was refused.`
    5. **CHANGELOG** "Upgrade notes": B-20-4's parts built here (tokens, resolvers, static principals, the claims allowlist). 20-07b adds the rest.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/identity-http.test.ts test/identity-static.test.ts test/identity-mapping.test.ts test/identity-surrogates.test.ts test/identity-approver.test.ts test/identity-kit.test.ts test/oauth-renewal.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - New tests, each failing on 576920b:
      - a token with 129 scopes, a 257-byte scope, or 4,097 bytes of scopes as JSON gets 401 `invalid_token` with the fixed text, at the MCP endpoint and at the approver endpoint;
      - the operator line is printed once per issuer over three such tokens, at both endpoints together;
      - a configured issuer of 2,049 bytes has every token refused, and the line names it escaped;
      - a static principal whose derived `budgetKey` is 2,049 bytes stops startup, for `identity.static` and for `developerApprover.principal`;
      - a claims allowlist of 65 names, a 257-byte name, or a lone-surrogate name stops startup;
      - a custom resolver returning a principal over a limit, with an extra field, or with a mutable `scopes` array: over the limit is refused with its line printed once; the extra field is dropped; the mutable array can't change the principal used.
    - The existing identity suites pass unchanged.
  </acceptance_criteria>
  <done>No principal MCPack makes, or takes from a resolver, can exceed §7's limits.</done>
</task>

<task type="auto">
  <name>Task 3: The worst-case held call</name>
  <files>test/admission.test.ts</files>
  <read_first>
    - Draft §7 "What the scope limits do"
    - `src/holds/admit.ts:393-396` (`heldRequestBytes` on `{ tool, args }`) and `:521-526` (`recordBytes` after sealing)
  </read_first>
  <action>
    1. Build the largest principal Task 1 allows: 128 scopes filling 4,096 bytes of JSON, a 2,048-byte issuer, a 289-byte tenant, 2,048-byte keys, 64 claims at their limits, and 8 delegation hops. Put it through a held call with canonical `{ tool, args }` at exactly 8 KiB (`heldRequestBytes`), on the journal store.
    2. Assert it is either held, or denied `record_too_large` at admission. Then:
       - the journal writer never refuses a batch;
       - no record is written in part;
       - if held, approving it runs the call once.
    3. Repeat with the same principal and small arguments. Assert it is held or denied `record_too_large` at admission (expect the denial: `StoredRequest` seals the whole principal, `hold-store.ts:344-364`, and 64 claims at their limits are about 32 KiB, over `recordBytes`), never a writer refusal and nothing written in part. No stop: this is the decided outcome (plan check M2).
    4. **Measure the two practical limits.** Bisect on the claim count, with every other field at its limit, to find the largest principal that can be held with small arguments, and the largest with 8 KiB arguments. Pin both in tests (the largest held, one claim more denied `record_too_large`), in the CHANGELOG's known limits, and in the summary.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck:test && npm run build && npx vitest run test/admission.test.ts test/holds.test.ts && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Every case passes; the outcome of the 8 KiB case and the two measured limits are recorded in the summary and the CHANGELOG, and pinned in tests.
    - `npm run test:coverage` ≥ 99% statements.
  </acceptance_criteria>
  <done>The limits fail closed at admission, never at the writer.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-07a-01 | Denial of service | A token or resolver principal with huge scopes or claims bloats every record and the journal | mitigate | Limits checked on a copy at entry (Tasks 1, 2) |
| T-20-07a-02 | Tampering | A shallow-frozen principal with a mutable array passes once, then changes | mitigate | Deep copy, deep freeze, only the copy is used |
| T-20-07a-03 | Info disclosure | The refusal names a limit or echoes a claim value | mitigate | The fixed 401 text; operator lines name the configured issuer only, escaped |
| T-20-07a-04 | Denial of service | A held call admitted, then refused by the writer, wedging the hold | mitigate | The worst-case test (Task 3) |
</threat_model>

<success_criteria>
Carry 14's scope cap and the other identity limits hold for tokens, resolvers and static principals. Their parts of B-20-4 are in the CHANGELOG.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-07a-SUMMARY.md`, with the `admitPrincipal` API 20-07b uses and the worst-case outcome.
</output>
