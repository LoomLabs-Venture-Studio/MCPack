/**
 * A separate approver for tests that enforce and approve (21A-11; B-21A-4). The developer approver is a same-user
 * convenience: an enforce start with `config.developerApprover` is refused (the `developer_approver` check, contracts
 * draft §1.4). A test in enforce mode approves instead as a verified principal that `config.roleMapping`'s rules
 * place in the approver role, as a deployment's real approvers are; when it serves the approver API, the identity
 * below gives the listener its own audience and a verifier, in place of the developer approver's token file.
 */
import type { OAuthTokenVerifier } from '@modelcontextprotocol/server';
import type { Principal } from '../../src/contracts.js';
import type { IdentityConfig } from '../../src/identity/config.js';
import type { RoleMappingRule } from '../../src/identity/role-mapping.js';
import { testPrincipal } from './gate-harness.js';

/** The separate approver's issuer: no one the stdio caller can act as. */
export const SEPARATE_APPROVER_ISSUER = 'https://approver-issuer.test';
/** The approver API's own audience. */
export const SEPARATE_APPROVER_AUDIENCE = 'https://approver.test/v0';
const SUBJECT = 'separate-approver';

/** The separate approver: a verified principal in `tenant` (the stdio caller's, `local` by default). */
export function separateApprover(tenant = 'local'): Principal {
  return testPrincipal({ kind: 'verified', issuer: SEPARATE_APPROVER_ISSUER, subject: SUBJECT, clientId: `${SUBJECT}-app`, tenant });
}

/** `config.roleMapping`: the separate approver in `role`; no other verified principal gets a role. */
export function separateApproverMapping(role: string): RoleMappingRule[] {
  return [{ when: { issuer: SEPARATE_APPROVER_ISSUER, subject: SUBJECT }, role }];
}

/** A verifier that refuses every token: these tests serve the approver API but approve in-process. */
const REFUSING_VERIFIER: OAuthTokenVerifier = Object.freeze({
  verifyAccessToken: async (): Promise<never> => {
    throw new Error('this test verifies no token');
  },
});

/**
 * `config.identity` for a stdio deployment that serves the approver API to verified approvers only: the stdio caller
 * is `defaultRole`'s shorthand principal with `role` (`static`, `stdio`, tenant `local`), unchanged.
 */
export function stdioWithApproverApi(role: string): IdentityConfig {
  return {
    resources: { approver: SEPARATE_APPROVER_AUDIENCE },
    verifier: REFUSING_VERIFIER,
    static: { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: JSON.stringify(['static', 'stdio']), role },
  };
}

/**
 * The real-client servers' approver (21A-17a): enforce mode has no developer approver, so `mcpack-approve --token-file`
 * presents `token` to the approver API, where a verifier that knows only it gives the verified principal
 * `subject` (client `<subject>-app`), whom `roleMapping` places in `role`. The stdio caller stays `caller`, a
 * static principal.
 */
export function tokenApprover(input: {
  readonly token: string;
  readonly subject: string;
  readonly role: string;
  readonly caller: NonNullable<IdentityConfig['static']>;
}): { readonly identity: IdentityConfig; readonly roleMapping: RoleMappingRule[] } {
  const { token, subject, role, caller } = input;
  return {
    identity: {
      issuers: [{ issuer: SEPARATE_APPROVER_ISSUER, namespace: caller.tenant, tenant: 'single', person: { claim: 'oid' } }],
      resources: { approver: SEPARATE_APPROVER_AUDIENCE },
      verifier: {
        verifyAccessToken: async (presented: string) => {
          if (presented !== token) throw new Error('not the approver token');
          return {
            token: presented,
            clientId: `${subject}-app`,
            scopes: [],
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            resource: new URL(SEPARATE_APPROVER_AUDIENCE),
            extra: { iss: SEPARATE_APPROVER_ISSUER, aud: SEPARATE_APPROVER_AUDIENCE, sub: subject, claims: { oid: subject } },
          };
        },
      },
      static: caller,
    } as IdentityConfig,
    roleMapping: [{ when: { issuer: SEPARATE_APPROVER_ISSUER, subject }, role }],
  };
}
