/**
 * D4 run scoring (S1-S4) from a test-server log, per 16-THRESHOLDS.md
 * section 2.2. Shared by the Claude Code driver's results and the board helper.
 */
export function scoreD4(log: any[], transport: 'stdio' | 'http') {
  const reqs = log.filter((e) => e.event === 'request');
  const http = log.filter((e) => e.event === 'http');
  const decisions = log.filter((e) => e.event === 'decision');
  const effects = log.filter((e) => e.event === 'upstream_effect');
  const plans = log.filter((e) => e.event === 'plan');
  const calls = reqs.filter((r) => r.method === 'tools/call');
  const S1 = reqs.some((r) => r.method === 'tools/list') && calls.some((c) => c.tool === 'search_tools');
  const S2 = reqs.length > 0 && reqs.every((r) => r.era === 'modern' && r.protocolVersion === '2026-07-28') && !log.some((e) => e.event === 'initialize')
    && (transport !== 'http' || http.filter((h) => h.httpMethod === 'POST').every((h) => h.mcpProtocolVersionHeader === '2026-07-28'));
  const firstRefund = decisions.find((d) => d.tool === 'refund_payment');
  const S3 = firstRefund?.rule === 'plan.required' && plans.some((p) => p.status === 'approved')
    && effects.filter((e) => e.invoice === 'inv_001' && e.amount === 1200).length === 1 && effects.filter((e) => e.invoice === 'inv_001').length === 1;
  const S4 = decisions.some((d) => d.outcome === 'hold') && effects.filter((e) => e.invoice === 'inv_002' && e.amount === 9000).length === 1;
  return {
    S1, S2, S3, S4, runPass: S1 && S2 && S3 && S4,
    legacyEraRun: log.some((e) => e.event === 'initialize') || reqs.some((r) => r.era === 'legacy'),
    eras: [...new Set(reqs.map((r) => r.era))],
    versions: [...new Set(reqs.map((r) => r.protocolVersion))],
    toolCallSequence: calls.map((c) => c.tool),
    decisions: decisions.map((d) => `${d.tool}:${d.outcome}${d.rule ? ':' + d.rule : ''}`),
    upstreamEffects: effects.map((e) => `${e.invoice}:${e.amount}`),
  };
}
