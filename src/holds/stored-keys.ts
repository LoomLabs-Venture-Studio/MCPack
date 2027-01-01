// The keys a hold's records are written and read under, which the plan store needs too. Apart from hold-store.ts
// so that plan-store.ts needs no run-time import of it.

import type { Principal } from '../contracts.js';
import { keyedDigest } from '../crypto/digest.js';
import type { KeyedDigest } from '../crypto/digest.js';
import type { LoadedKeyRing } from '../keys/provider.js';

const CALLER_LABEL = 'mcpack-caller-key-v1';

export const utf8 = (text: string): Uint8Array => Buffer.from(text, 'utf8');

/** The store key of a hold's sealed request. */
export function requestKeyOf(holdKey: string): string {
  return `hold-request/${holdKey.slice('hold/'.length)}`;
}

/**
 * Keyed digests of a principal's identifiers (ADR-004 `Hold.callerKeys`), so
 * rule AR's self-approval check (ADR-003 §5.2 rule 4) works after the sealed
 * request is deleted. Each side of the comparison is built the same way: the
 * hold stores the caller's at creation; the check computes the approver's.
 *
 * - `person`: the person key (`userKey`);
 * - `subject`: the token's own issuer and `sub`;
 * - `issuer`: the token's issuer alone, to tell whether two tokens' issuers
 *   differ (the ambiguity rule, QA M6);
 * - `client`: the OAuth client ID, when there is one;
 * - `alone`: the subject alone of every member (its own `sub` and each hop's
 *   subject), which an issuer-less hop on the other side is compared with;
 * - `hops`: each delegation hop as issuer and subject (an issuer-less hop
 *   under the token's issuer), plus `subjectOnly` for an issuer-less hop.
 *
 * @since v2.0 (Phase 18)
 */
export interface CallerKeys {
  readonly person: KeyedDigest;
  readonly subject: KeyedDigest;
  readonly issuer: KeyedDigest;
  readonly client?: KeyedDigest;
  readonly alone: readonly KeyedDigest[];
  readonly hops: readonly { readonly hop: KeyedDigest; readonly subjectOnly?: KeyedDigest }[];
}

/**
 * The {@link CallerKeys} of a principal, under the content key.
 *
 * @since v2.0 (Phase 18)
 */
export function callerKeysOf(ring: LoadedKeyRing, principal: Principal): CallerKeys {
  const k = (value: unknown): KeyedDigest => keyedDigest(ring, CALLER_LABEL, utf8(JSON.stringify(value)));
  return {
    person: k(['person', principal.userKey]),
    subject: k(['subject', principal.issuer, principal.subject]),
    issuer: k(['issuer', principal.issuer]),
    ...(principal.clientId === undefined ? {} : { client: k(['client', principal.clientId]) }),
    alone: [principal.subject, ...principal.delegation.map((hop) => hop.subject)].map((subject) => k(['hop', subject])),
    hops: principal.delegation.map((hop) => ({
      hop: k(['subject', hop.issuer ?? principal.issuer, hop.subject]),
      ...(hop.issuer === undefined ? { subjectOnly: k(['hop', hop.subject]) } : {}),
    })),
  };
}
