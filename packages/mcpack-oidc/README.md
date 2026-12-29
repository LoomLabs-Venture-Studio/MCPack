# @llvs/mcpack-oidc

OIDC/JWKS bearer-token verifier for [`@llvs/mcpack`](https://github.com/LoomLabs-Venture-Studio/MCPack).

`@llvs/mcpack-oidc` checks the OAuth 2.0 / OpenID Connect access tokens that callers send to an MCPack endpoint. It verifies each token's signature against the issuer's published key set (JWKS) and checks its claims. It returns the MCP SDK's `AuthInfo` shape (the `OAuthTokenVerifier` interface), which MCPack maps to a verified caller. MCPack verifies callers and never issues identity, so this package only reads tokens. It has **no runtime dependencies**: it uses Node's built-in `crypto` and `fetch`.

## Status

**Unreleased (Phase 17).** This package is under development for `@llvs/mcpack` 2.0 and is not on npm yet.

## Install

```bash
npm install @llvs/mcpack @llvs/mcpack-oidc @modelcontextprotocol/server
```

`@modelcontextprotocol/server` (`^2.4.0`) is a peer dependency. MCPack and this package must share one copy of it, so that a refusal is the same `OAuthError` class MCPack's HTTP edge checks for. Node.js 22.13 or later is required.

## Usage

```ts
import { createMCPackServer } from '@llvs/mcpack';
import { createOidcVerifier } from '@llvs/mcpack-oidc';

const issuer = 'https://login.example.com';
const resource = 'https://mcp.example.com/mcp';

// Fetches each issuer's discovery document once. Throws on any invalid option.
const verifier = await createOidcVerifier({
  issuers: [{ issuer, audiences: [resource] }],
});

const server = await createMCPackServer({
  name: 'my-server',
  version: '1.0.0',
  tools,
  roles,
  roleMapping,
  identity: {
    issuers: [{ issuer, namespace: 'example', tenant: 'single', person: { claim: 'oid' } }],
    resources: { mcp: resource },
    verifier,
  },
});
```

For agents that sign in as themselves, where no person is behind the token, see [agents with their own identity](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/agent-identity.md).

- `createOidcVerifier` checks every option before it makes any request, and throws `MCPack: createOidcVerifier …` naming the option if one is missing, malformed or out of range. A misconfiguration therefore stops startup instead of showing up later as 401s.
- Then it fetches each issuer's discovery document (`<issuer>/.well-known/openid-configuration`) once:
  - The document must name exactly the configured issuer, or creation fails.
  - Its `jwks_uri` is used unless you set `jwksUri`.
  - Its `subject_types_supported` is exposed as `verifier.metadata`, which MCPack reads at startup. MCPack refuses `sub` as an issuer's person claim unless the issuer issues public subject identifiers.
  - If discovery fails and you set `jwksUri`, creation continues without that metadata and logs one line. Without `jwksUri`, creation fails with an error naming the issuer.
  - With `discovery: false` and a `jwksUri`, nothing is fetched at creation.
- Key sets are fetched on first use. `verifier.fetchCounts()` reports the fetches made so far.
- The verifier also works on its own with the SDK: `verifyBearerToken('Bearer ' + token, { verifier, expectedResource: new URL(resource) })`.

### Options

| Option | Default | Accepted |
|---|---|---|
| `issuers[].issuer` | (required) | absolute `https:` URL, no credentials, query or fragment; each issuer once |
| `issuers[].audiences` | (required) | non-empty list of distinct absolute `https:` URLs, no credentials, query or fragment |
| `issuers[].jwksUri` | from discovery | absolute `https:` URL, no credentials or fragment |
| `issuers[].discovery` | `true` | boolean; `false` requires `jwksUri` |
| `issuers[].typ` | `['at+jwt', 'JWT']` | non-empty list of media type names |
| `issuers[].clientIdClaims` | `['client_id', 'azp']` | list of claim names |
| `issuers[].scopeClaims` | `['scope', 'scp']` | list of claim names |
| `issuers[].tenantClaim` | none | a claim name, copied to `AuthInfo.extra.tenant` |
| `algorithms` | `['ES256', 'RS256']` | non-empty list of distinct `ES256`, `ES384`, `RS256`, `PS256`, `EdDSA` |
| `clockSkewSeconds` | `60` | 0 to 300 |
| `minRefetchIntervalMs` | `30000` | 1 000 to 86 400 000, and at most `maxKeyAgeMs` |
| `maxKeyAgeMs` | `600000` | 1 000 to 86 400 000 |
| `timeoutMs` | `5000` | 100 to 30 000 |
| `maxResponseBytes` | `65536` | 1 024 to 1 048 576 |
| `maxTokenBytes` | `16384` | 1 024 to 65 536 |
| `allowInsecureLocalhost` | `false` | boolean. Allows `http:` issuers, key sets and audiences on `localhost`, `127.0.0.1` or `[::1]`. **For tests only.** |
| `fetch`, `now` | global `fetch`, `Date.now` | functions; `now()` returns milliseconds |
| `verifiedTokenCache` | on | `false` turns it off, or `{ maxEntries, maxTtlMs }` (see [Verified-token cache](#verified-token-cache)) |
| `verifiedTokenCache.maxEntries` | `1024` | integer, 1 to 65 536 |
| `verifiedTokenCache.maxTtlMs` | `300000` | integer, 1 000 to 3 600 000 |

Unknown option names are refused, so a misspelled option can't be silently ignored.

### `typ` and identity providers

**A token without a `typ` header is refused.** Identity providers that leave `typ` out of their access tokens won't work with this verifier.

The default list is `['at+jwt', 'JWT']`. Values are compared as media types (RFC 7515 §4.1.9): a value without `/` means `application/…`, and letter case is ignored (ASCII only). So the default accepts `at+jwt`, `application/at+jwt` (RFC 9068 access tokens) and `JWT`. Nothing else is normalised: spaces and parameters must match a configured entry exactly.

### Microsoft Entra ID

Entra ID **v2.0** access tokens carry the API's client ID (a GUID, not a URL) as their audience, so the one-URL-audience rule below refuses them. To use Entra ID:
- configure the API with an **App ID URI equal to the endpoint URL** (the value in `audiences` and `identity.resources.mcp`);
- request **v1.0 access tokens** for that API;
- use a **tenant-specific issuer**, not the multi-tenant `common` template.

v1.0 tokens carry the client in `appid`, so set `clientIdClaims: ['appid', 'azp']`. Scopes are in `scp`, which the default `scopeClaims` covers. Entra's `typ` is `JWT`, which the default `typ` list covers. Use `oid` as the person claim in MCPack's `identity.issuers`.

### Key set outages: the stale-key policy

A key is never used longer than `maxKeyAgeMs` (default 10 minutes) after its key set was fetched, even when the refresh fails. So **a key set outage longer than `maxKeyAgeMs` refuses every token from that issuer** until a refresh succeeds; tokens from other issuers are unaffected. This is deliberate: a key the issuer has retired, for example after a compromise, stops being accepted within `maxKeyAgeMs`.

If your issuer's key endpoint is less available than your MCP endpoint needs, raise `maxKeyAgeMs`, up to 24 hours (`86400000`). The trade-off is the other way round: a retired key can then be accepted for up to that long. Each failed refresh logs one line (see [Errors and logging](#errors-and-logging)).

### Pinning `jwksUri`

By default the key set URL comes from the issuer's discovery document. Discovery accepts any `https:` `jwks_uri`, including one on a private, link-local or loopback address: the issuer is already trusted, so MCPack does not block such hosts. If you don't want the verifier to fetch keys from wherever the discovery document points (for example because your MCP server can reach internal hosts), set `issuers[].jwksUri` to the key set URL you expect. The verifier then fetches keys only from that URL, and still reads the discovery document for its issuer check and metadata. With `discovery: false` as well, it fetches nothing but the key set; the verifier then has no discovery metadata for that issuer, so MCPack refuses `sub` as the issuer's person claim unless you supply the metadata through MCPack's `identity.issuerMetadata`.

## Rules

Every token must pass all of these. Anything else is refused.

- **Asymmetric algorithms only, from an allowlist.** The supported algorithms are `ES256`, `ES384`, `RS256`, `PS256` and `EdDSA` (Ed25519), and a deployment can narrow the list. `none` and every HMAC algorithm (`HS256` and the others) are never accepted, so a token can't be signed with a public key used as an HMAC secret.
- **The key must fit the algorithm.** `ES256` needs a P-256 key and `ES384` a P-384 key. `RS256` needs an RSA key and `PS256` an RSA or RSA-PSS key, of 2048 to 8192 bits with an odd public exponent from 3 to 2^32 − 1 (65537 is usual). These limits also apply to a `KeyObject` passed straight to `verifyJws` or `checkKeyForAlg`, not only to keys loaded from a key set. `EdDSA` needs an Ed25519 key. The signature must have the length the algorithm and key produce.
- **Keys come only from the issuer's configured key set,** looked up by the header's `kid`. A key URL or key inside the token (`jku`, `x5u`, `jwk`, `x5c`) is ignored and never fetched. From the key set, a key is used only if:
  - it is an EC, RSA or OKP key (never a symmetric `oct` key) without private members;
  - its `use` is absent or `sig`, and its `key_ops`, if present, include `verify`;
  - its `alg`, if present, matches the token's.
  A `kid` with two keys that both fit the token's algorithm is refused as ambiguous.
- **No refetch storms.** Concurrent lookups of unknown keys share one fetch. After any fetch, successful or not, unknown keys are refused without fetching for `minRefetchIntervalMs`, so random `kid` values can't flood the issuer.
- **No stale keys.** Keys loaded longer ago than `maxKeyAgeMs` are never used, even if the refresh fails. A retired key therefore stops working within `maxKeyAgeMs`.
- **Hardened fetches.** Discovery and key set fetches are `https:` only, never follow redirects, and must answer status 200 with a JSON media type and strict UTF-8 JSON within `maxResponseBytes`. Each has a hard timeout of `timeoutMs` covering the whole exchange, body included. MCPack's HTTP edge has no timeout of its own while it authenticates a request, so this one bounds how long a request can wait for keys.
- **Strict token format.** A token must have exactly three segments of base64url characters (`A–Z a–z 0–9 - _`), with no padding, in canonical form, and be at most `maxTokenBytes` long. The header and the payload must be JSON objects. A `crit` header is refused. The `typ` header must be present and match the issuer's `typ` list (see above).
- **Exact issuer match.** The `iss` claim must equal a configured issuer exactly, character for character. A trailing slash or a different letter case counts as another issuer.
- **Time claims are numbers, checked with the clock skew.** `exp` is required, must be a number, and must not have passed. `nbf`, if present, must be a number and must not be in the future. A string `nbf` is refused, never skipped. `iat`, if present, must be a number and must not be in the future.
- **Exactly one audience, and it must be the endpoint's own resource** (RFC 8707). `aud` must be one string, or an array with exactly one string. That string must be an absolute URL that the issuer's `audiences` list. A token naming several audiences is refused, even if one of them matches. A non-URL audience is refused as an invalid token, never with a raw `TypeError`.

## Verified-token cache

A client sends the same access token on every request until it expires, and checking its signature is the most expensive step. So each verifier remembers, for a short time, that a token's signature verified. It is on by default; `verifiedTokenCache: false` turns it off.

**What is cached:** only the fact that a token's signature verified under one particular key. An entry is keyed by HMAC-SHA256 of the exact token, under a random 32-byte key drawn for each verifier, and holds that key and an expiry time. The token itself is never stored, and nothing else about it is kept. Verifiers share nothing.

**What still runs on every request,** whether or not the token is in the cache:
- the size cap and the strict token format;
- the header (`alg`, `kid`, no `crit`, `typ`) and the exact issuer;
- the key lookup in the issuer's current key set, which never serves a key past `maxKeyAgeMs`. A cached entry counts only if the key it names is the very key the key set serves for the token now;
- `exp`, `nbf` and `iat` against the current clock with `clockSkewSeconds`, the audience rule and the claim types.

So the cache skips only the public-key operation, and a token is never accepted that the same verifier would refuse with the cache off.

**When an entry stops counting:**
- at the token's `exp`, or `maxTtlMs` after it was added, whichever comes first;
- when its key is no longer served for the token's `kid`: rotated, removed, or past `maxKeyAgeMs`. The token is then checked in full;
- every key set fetch, successful or not, empties the cache.

Only a token that passed every check is added. A refused token is never cached, so every refused token is checked in full each time.

**Memory bound:** at most `maxEntries` entries (default 1 024; at most 65 536). When it is full, the oldest entries are dropped in one batch of 1/16 of `maxEntries` (at least one), so eviction costs the same at any size. An entry takes about 130 bytes, so the default holds about 130 KiB and the cap about 8 MiB (approximate).

## Errors and logging

Every refusal throws the SDK's `OAuthError` with code `invalid_token`. MCPack's edge answers it with HTTP 401 and `WWW-Authenticate: Bearer error="invalid_token"` and `resource_metadata="…"`. The message is one of a fixed set and never contains a value from the token:

`malformed token`, `unsupported algorithm`, `unsupported token type`, `untrusted issuer`, `unknown signing key`, `signing key does not fit the algorithm`, `invalid signature`, `token expired`, `token not yet valid`, `invalid claims`, `invalid audience`, `token verification failed`.

A failed key set fetch refuses the token with `unknown signing key`. It also writes one `console.warn` line, at most once per `minRefetchIntervalMs` per issuer, of this form:

```text
MCPack: OIDC key set refresh failed for issuer "https://login.example.com" (fetch: no complete answer within 5000 ms); unknown kids and keys past their maximum age are refused until a refresh succeeds.
```

The line names only the configured issuer, the failure class (`fetch`, `response` or `document`) and the outcome (for example `HTTP status 503`, `redirect refused` or `body larger than 65536 bytes`). It never contains a token, a claim value or response content.

## `AuthInfo` for third-party verifiers

MCPack accepts any `OAuthTokenVerifier`. To be mapped to a caller, a verifier's `AuthInfo` must carry:
- `clientId` (a string, `''` when none);
- `scopes` (an array of strings);
- `expiresAt` (the token's `exp` in seconds);
- `resource`, a `URL` of the token's single audience.

Its `extra` must carry:
- `iss`, the issuer, which must be one of `identity.issuers`;
- `sub`;
- `act`, the RFC 8693 delegation chain, if any;
- `aud`, the raw audience value;
- `claims`, all verified claims, from which MCPack reads the tenant and person claims and the allowlisted claims.

This package also sets `extra.tenant` when `tenantClaim` is configured. MCPack checks the audience a second time itself, and refuses anything missing or malformed.

## License

MIT (same license as `@llvs/mcpack`).
