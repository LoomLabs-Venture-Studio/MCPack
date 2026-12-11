// check-engine.mjs: node test/fixtures/conformance/check-engine.mjs
//
// The conformance suite from a plain node script, with no test runner
// (contracts draft §3.5, for a risk engine). It resolves
// @llvs/mcpack/conformance through the package's own exports map, so it needs
// a build (npm run build). CHECK_ENGINE_BROKEN=1 fires a rule under one of
// MCPack's reserved prefixes, which F1 refuses: the script then exits 1.
import { checkRiskEngine, formatReport } from '@llvs/mcpack/conformance';

const broken = process.env.CHECK_ENGINE_BROKEN === '1';
const id = { name: 'inline-engine', version: '1.0.0' };

const engine = {
  ...id,
  evaluateCall(ctx, signal) {
    if (signal.aborted) throw new Error('aborted');
    const rows = typeof ctx.args.limit === 'number' ? ctx.args.limit : 0;
    const rulesFired = rows > 1000 ? [{ id: 'inline.many_rows', severity: 'high' }] : [];
    if (broken) rulesFired.push({ id: 'hold.inline' });
    return {
      outcome: rows > 1000 ? 'hold' : 'allow',
      decisionId: ctx.decisionId,
      policyHash: ctx.policyHash,
      engine: id,
      scores: { 'inline.rows': rows },
      rulesFired,
      ...(rows > 1000 ? { hold: { reason: 'many rows' } } : {}),
    };
  },
};

const report = await checkRiskEngine(engine);
process.stdout.write(`${formatReport(report)}\n`);
process.exitCode = report.ok ? 0 : 1;
