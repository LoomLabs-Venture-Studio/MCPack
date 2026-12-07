/**
 * Prototype identity mapping (spike only). The normative v0 shape is in
 * ADR-004; this file is what the spike code runs against.
 *
 * D6: MCPack maps an already-verified token to a Principal. It never issues
 * identity, stores credentials or keeps an agent registry.
 */
import type { AuthInfo } from '@modelcontextprotocol/server';

export interface DelegationHop { subject: string; issuer?: string }

export interface Principal {
  /** 'verified' = from a verified bearer token; 'static' = configured for tests/stdio. */
  kind: 'verified' | 'static';
  issuer: string;
  /** The token subject (the user, or the service for client-credentials tokens). */
  subject: string;
  /** The OAuth client the token was issued to (agent / client application). */
  clientId?: string;
  tenant?: string;
  /** RFC 8693 `act` chain, nearest actor first. Empty when there is no delegation. */
  delegation: DelegationHop[];
  scopes: string[];
  /** Stable across token refresh: issuer + tenant + subject + clientId. Never includes jti or exp. */
  budgetKey: string;
  tokenExpiresAt?: number;
}

function actChain(act: unknown): DelegationHop[] {
  const out: DelegationHop[] = [];
  let cur: any = act;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8; depth++) {
    if (typeof cur.sub === 'string') out.push({ subject: cur.sub, ...(typeof cur.iss === 'string' ? { issuer: cur.iss } : {}) });
    cur = cur.act;
  }
  return out;
}

export function principalFromAuthInfo(a: AuthInfo): Principal {
  const x = (a.extra ?? {}) as Record<string, unknown>;
  const issuer = String(x.iss ?? '');
  const subject = String(x.sub ?? '');
  if (!issuer || !subject) throw new Error('verified token lacks iss/sub');
  const tenant = typeof x.tenant === 'string' ? x.tenant : undefined;
  return {
    kind: 'verified',
    issuer,
    subject,
    clientId: a.clientId || undefined,
    tenant,
    delegation: actChain(x.act),
    scopes: [...a.scopes],
    budgetKey: JSON.stringify([issuer, tenant ?? '', subject, a.clientId ?? '']),
    tokenExpiresAt: a.expiresAt,
  };
}

/** Static principal for tests and stdio. Refused over HTTP by the caller (see test-server). */
export function staticPrincipal(subject: string): Principal {
  return { kind: 'static', issuer: 'static', subject, delegation: [], scopes: [], budgetKey: JSON.stringify(['static', '', subject, '']) };
}

/** Role mapping: the "authorization contract" (Phase 17). Config, not code, in the real build. */
export type RoleMapping = (p: Principal) => string | undefined;
