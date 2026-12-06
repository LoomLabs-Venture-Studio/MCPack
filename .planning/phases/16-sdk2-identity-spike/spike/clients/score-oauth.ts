/**
 * OAuth token-renewal scoring (16-THRESHOLDS.md §2.4) from a test-server log
 * produced with --auth local. Passes if, after the first access token expired,
 * the client used its refresh token (no second /authorize, so no new consent)
 * and a later tools/call succeeded with the renewed token.
 */
export function scoreOAuth(log: any[]) {
  const oauth = log.filter((e) => e.event === 'oauth');
  const authorizes = oauth.filter((e) => e.step === 'authorize');
  const refreshOk = oauth.filter((e) => e.step === 'token' && e.grant === 'refresh_token' && e.ok);
  const firstRefreshIdx = refreshOk.length ? log.indexOf(refreshOk[0]) : -1;
  const callAfterRefresh = firstRefreshIdx >= 0 && log.slice(firstRefreshIdx).some((e) => e.event === 'request' && e.method === 'tools/call' && e.principal);
  return {
    renewalPass: refreshOk.length >= 1 && authorizes.length === 1 && callAfterRefresh,
    authorizeCount: authorizes.length,
    refreshGrantsOk: refreshOk.length,
    expiredTokenRefusals: log.filter((e) => e.event === 'auth_refused' && /expired/i.test(e.reason ?? '')).length,
    oauthEvents: oauth.map((e) => `${e.step}${e.grant ? ':' + e.grant : ''}${e.ok === false ? ':FAILED' : ''}`),
    clientKinds: [...new Set(authorizes.map((e) => e.clientKind))],
  };
}
