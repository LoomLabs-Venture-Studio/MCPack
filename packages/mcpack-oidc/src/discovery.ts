/**
 * OIDC discovery (OpenID Connect Discovery 1.0 §4): the issuer's
 * `jwks_uri`, and `subject_types_supported` for core's startup check that
 * refuses `sub` as the person claim of a pairwise-only issuer (D-17-15,
 * research Q6).
 *
 * The document is fetched with the same hardening as the key set
 * (`fetchJson`: HTTPS only, no redirects, a hard timeout, a size cap, JSON
 * only). Its `issuer` must equal the configured issuer exactly (§4.3), which
 * stops one issuer's metadata being used for another (issuer mix-up).
 * @since v2.0 (Phase 17)
 */
import { fetchJson, isAllowedUrl } from './jwks.js';
import type { FetchFailure } from './jwks.js';

// ─── Types ───

/**
 * What discovery yields for one issuer.
 * @since v2.0 (Phase 17)
 */
export interface IssuerMetadata {
  readonly jwksUri: string;
  /** `subject_types_supported`, only when the document has it as a list of strings. */
  readonly subjectTypesSupported?: readonly string[];
}

/** @since v2.0 (Phase 17) */
export interface FetchIssuerMetadataOptions {
  fetch: typeof fetch;
  timeoutMs: number;
  maxBytes: number;
  /** Allow `http:` issuers and key-set URLs on localhost, 127.0.0.1 or [::1] (tests only). */
  allowInsecureLocalhost: boolean;
}

/**
 * Discovery failed. `kind` is the failure class: `fetch`, `response` and
 * `document` as for the key set, or `issuer-mismatch` when the document names
 * another issuer. The message names the configured issuer and a fixed outcome,
 * never content from the document.
 * @since v2.0 (Phase 17)
 */
export class DiscoveryError extends Error {
  readonly issuer: string;
  readonly kind: FetchFailure['failure'] | 'issuer-mismatch';
  readonly outcome: string;

  constructor(issuer: string, kind: DiscoveryError['kind'], outcome: string) {
    super(`MCPack: OIDC discovery for issuer ${JSON.stringify(issuer)} failed (${kind}: ${outcome}).`);
    this.name = 'DiscoveryError';
    this.issuer = issuer;
    this.kind = kind;
    this.outcome = outcome;
  }
}

// ─── Discovery ───

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(object: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(object, name) ? object[name] : undefined;
}

/**
 * The discovery document URL for `issuer`: one terminating `/` is removed
 * before `/.well-known/openid-configuration` is appended (§4).
 * @since v2.0 (Phase 17)
 */
export function discoveryUrl(issuer: string): string {
  return `${issuer.endsWith('/') ? issuer.slice(0, -1) : issuer}/.well-known/openid-configuration`;
}

/**
 * Fetch and check `issuer`'s discovery document. Throws `DiscoveryError` when
 * it cannot be fetched, is not a JSON object, names another issuer, or has no
 * usable `jwks_uri`; throws a plain `Error` (without fetching) when `issuer`
 * itself is not an allowed issuer URL.
 * @since v2.0 (Phase 17)
 */
export async function fetchIssuerMetadata(issuer: string, opts: FetchIssuerMetadataOptions): Promise<IssuerMetadata> {
  const { allowInsecureLocalhost } = opts;
  if (!isAllowedUrl(issuer, { allowInsecureLocalhost, allowQuery: false })) {
    throw new Error(
      'MCPack: an OIDC issuer must be an absolute https: URL (http: only on a loopback host with ' +
        'allowInsecureLocalhost) with no credentials, query or fragment.',
    );
  }
  const result = await fetchJson(discoveryUrl(issuer), opts);
  if (!result.ok) throw new DiscoveryError(issuer, result.failure, result.outcome);
  const document = result.value;
  if (!isObject(document)) throw new DiscoveryError(issuer, 'document', 'not a JSON object');
  if (own(document, 'issuer') !== issuer) {
    throw new DiscoveryError(issuer, 'issuer-mismatch', 'the document names a different issuer');
  }
  const jwksUri = own(document, 'jwks_uri');
  if (!isAllowedUrl(jwksUri, { allowInsecureLocalhost, allowQuery: true })) {
    throw new DiscoveryError(issuer, 'document', 'jwks_uri is missing or not an allowed https: URL');
  }
  const types = own(document, 'subject_types_supported');
  const subjectTypesSupported =
    Array.isArray(types) && types.every((type) => typeof type === 'string') ? Object.freeze([...(types as string[])]) : undefined;
  return Object.freeze(subjectTypesSupported === undefined ? { jwksUri } : { jwksUri, subjectTypesSupported });
}
