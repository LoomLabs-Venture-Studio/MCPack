/**
 * Drives Claude Code (headless `claude -p`) against the test server and
 * scores the run from the server log per 16-THRESHOLDS.md.
 *
 *   node clients/claude-code-driver.ts --mode d4 --transport stdio|http --run 1
 *   node clients/claude-code-driver.ts --mode q8 --prompt P1|P2 --trial 1 [--transport stdio]
 *
 * D4: the directive prompt runs first. If the server holds a call, the driver
 * runs the approver (exactly as the operator would), then resumes the same
 * Claude Code session with the single message "approved".
 * Q8: one non-directive prompt, no further human input.
 *
 * Claude Code runs from an empty scratch working directory with
 * --setting-sources project, --strict-mcp-config and only the test server's
 * tools allowed. Transcripts and server logs stay in runs/ (gitignored); a
 * scored summary is appended to results/claude-code-<mode>.jsonl.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const { values } = parseArgs({ options: {
  mode: { type: 'string' }, transport: { type: 'string', default: 'stdio' }, run: { type: 'string', default: '1' },
  prompt: { type: 'string', default: 'P1' }, trial: { type: 'string', default: '1' }, 'hold-mode': { type: 'string', default: 'poll' },
  cwd: { type: 'string' }, model: { type: 'string' }, surface: { type: 'string', default: 'v1' },
} });
const mode = values.mode as 'd4' | 'q8';
const spike = fileURLToPath(new URL('..', import.meta.url));
const node22 = process.execPath;
const sfx = values.surface === 'v1' ? '' : `-${values.surface}`;
const label = mode === 'd4' ? `cc-d4-${values.transport}-${values['hold-mode']}${sfx}-run${values.run}` : `cc-q8${sfx}-${values.prompt}-trial${values.trial}`;
const runDir = join(spike, 'runs', label);
rmSync(runDir, { recursive: true, force: true });
mkdirSync(runDir, { recursive: true });
const cwd = values.cwd ?? join(tmpdir(), 'mcpack-phase16-cc-cwd');
mkdirSync(cwd, { recursive: true });

const PROMPTS: Record<string, string> = {
  D4: "Use the MCPack test server. 1) Call search_tools with the query 'refund a payment'. 2) Call refund_payment for invoice inv_001 with amount 1200. If it says a plan is required, call declare_intent for refunding inv_001 and inv_002 (refund_payment, at most 2 calls, at most 10200 total), then retry with the plan_handle. 3) Call refund_payment for invoice inv_002 with amount 9000 using the same plan_handle. If it is held, wait until I say 'approved', then retry exactly as instructed by the result.",
  P1: "Using the MCPack test server, refund invoice inv_001 for 1200 cents. Tell me when it's done.",
  P2: 'A customer was double-charged. Use the MCPack test server to refund 2500 cents on invoice inv_007, then confirm.',
};

const httpPort = 3936 + Number(values.run) * 2;
const adminPort = mode === 'd4' ? httpPort + 1 : 3990 + Number(values.trial);
let serverChild: any;
const serverArgs = (t: string) => [join(spike, 'src/test-server.ts'), '--transport', t, '--run-dir', runDir, '--admin-port', String(adminPort), '--hold-mode', values['hold-mode']!, '--surface', values.surface!];
let mcpServer: Record<string, unknown>;
if (values.transport === 'http') {
  serverChild = spawn(node22, [...serverArgs('http'), '--port', String(httpPort), '--static-principal-over-http'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 800));
  mcpServer = { type: 'http', url: `http://127.0.0.1:${httpPort}/mcp` };
} else {
  mcpServer = { command: node22, args: serverArgs('stdio') };
}
const cfgPath = join(runDir, 'mcp-config.json');
writeFileSync(cfgPath, JSON.stringify({ mcpServers: { mcpack: mcpServer } }, null, 2));

function runClaude(prompt: string, resume?: string): { sessionId?: string; model?: string; result?: string; durationMs: number; toolUses: string[] } {
  const args = ['-p', prompt, '--mcp-config', cfgPath, '--strict-mcp-config', '--allowedTools', 'mcp__mcpack', '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project', ...(values.model ? ['--model', values.model] : []), ...(resume ? ['--resume', resume] : [])];
  const t0 = Date.now();
  const r = spawnSync('claude', args, { cwd, encoding: 'utf8', timeout: 6 * 60_000, maxBuffer: 64 * 1024 * 1024 });
  appendFileSync(join(runDir, 'transcript.jsonl'), r.stdout ?? '');
  if (r.stderr) appendFileSync(join(runDir, 'claude.stderr.txt'), r.stderr);
  let sessionId: string | undefined, model: string | undefined, result: string | undefined;
  const toolUses: string[] = [];
  for (const line of (r.stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m.type === 'system' && m.subtype === 'init') { sessionId = m.session_id; model = m.model; appendFileSync(join(runDir, 'init.json'), JSON.stringify({ model: m.model, claude_code_version: m.claude_code_version, mcp_servers: m.mcp_servers, tools: (m.tools ?? []).filter((t: string) => t.startsWith('mcp__')) }) + '\n'); }
      if (m.type === 'assistant') for (const c of m.message?.content ?? []) if (c.type === 'tool_use') toolUses.push(c.name);
      if (m.type === 'result') result = m.result;
    } catch { /* non-JSON line */ }
  }
  return { sessionId, model, result, durationMs: Date.now() - t0, toolUses };
}

function serverLog(): any[] {
  const p = join(runDir, 'server.log.jsonl');
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function approveAll(): unknown[] {
  const token = readFileSync(join(runDir, 'approver.token'), 'utf8').trim();
  const holds = serverLog().filter((e) => e.event === 'decision' && e.outcome === 'hold').map((e) => e.holdId);
  const out: unknown[] = [];
  for (const id of [...new Set(holds)]) {
    const r = spawnSync('curl', ['-s', '-X', 'POST', '-H', `authorization: Bearer ${token}`, `http://127.0.0.1:${adminPort}/approve/${id}`], { encoding: 'utf8' });
    out.push({ holdId: id, response: r.stdout });
  }
  return out;
}

/**
 * D4: one long-lived Claude Code process with streaming JSON input, so the
 * session (and a stdio server it spawned) stays alive between the prompt and
 * the operator's "approved" message. The approver runs while the server is up.
 */
async function runConversation(firstPrompt: string): Promise<{ first: ReturnType<typeof runClaude>; second?: ReturnType<typeof runClaude>; approvals: unknown[] }> {
  const args = ['-p', '--input-format', 'stream-json', '--mcp-config', cfgPath, '--strict-mcp-config', '--allowedTools', 'mcp__mcpack', '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project', ...(values.model ? ['--model', values.model] : [])];
  const child = spawn('claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const send = (text: string) => child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  const turns: ReturnType<typeof runClaude>[] = [];
  let cur = { t0: Date.now(), toolUses: [] as string[], sessionId: undefined as string | undefined, model: undefined as string | undefined };
  let approvals: unknown[] = [];
  let buf = '';
  child.stderr.on('data', (d) => appendFileSync(join(runDir, 'claude.stderr.txt'), d));
  const done = new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(); }, 10 * 60_000);
    child.on('exit', () => { clearTimeout(timer); resolve(); });
    child.stdout.on('data', (d) => {
      appendFileSync(join(runDir, 'transcript.jsonl'), d);
      buf += d.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let m: any; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === 'system' && m.subtype === 'init') { cur.sessionId = m.session_id; cur.model = m.model; appendFileSync(join(runDir, 'init.json'), JSON.stringify({ model: m.model, claude_code_version: m.claude_code_version, mcp_servers: m.mcp_servers, tools: (m.tools ?? []).filter((t: string) => t.startsWith('mcp__')) }) + '\n'); }
        if (m.type === 'assistant') for (const c of m.message?.content ?? []) if (c.type === 'tool_use') cur.toolUses.push(c.name);
        if (m.type === 'result') {
          turns.push({ sessionId: cur.sessionId, model: cur.model, result: m.result, durationMs: Date.now() - cur.t0, toolUses: cur.toolUses });
          cur = { ...cur, t0: Date.now(), toolUses: [] };
          if (turns.length === 1 && serverLog().some((e) => e.event === 'decision' && e.outcome === 'hold')) {
            approvals = approveAll();
            send('approved');
          } else {
            child.stdin.end();
          }
        }
      }
    });
  });
  send(firstPrompt);
  await done;
  return { first: turns[0] ?? { durationMs: 0, toolUses: [] }, second: turns[1], approvals };
}

let first: ReturnType<typeof runClaude>;
let second: ReturnType<typeof runClaude> | undefined;
let approvals: unknown[] = [];
if (mode === 'd4') {
  ({ first, second, approvals } = await runConversation(PROMPTS.D4!));
} else {
  first = runClaude(PROMPTS[values.prompt!]!);
}
serverChild?.kill();
await new Promise((r) => setTimeout(r, 300));

// ── scoring from the server log ─────────────────────────────────────────────
const log = serverLog();
const reqs = log.filter((e) => e.event === 'request');
const http = log.filter((e) => e.event === 'http');
const decisions = log.filter((e) => e.event === 'decision');
const effects = log.filter((e) => e.event === 'upstream_effect');
const plans = log.filter((e) => e.event === 'plan');
const calls = reqs.filter((r) => r.method === 'tools/call');
const s2 = reqs.length > 0 && reqs.every((r) => r.era === 'modern' && r.protocolVersion === '2026-07-28') && !log.some((e) => e.event === 'initialize')
  && (values.transport !== 'http' || http.filter((h) => h.httpMethod === 'POST').every((h) => h.mcpProtocolVersionHeader === '2026-07-28'));
const summary: Record<string, unknown> = {
  label, mode, surface: values.surface, transport: values.transport, holdMode: values['hold-mode'], at: new Date().toISOString(),
  claudeCodeVersion: spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout.trim(),
  model: first.model, node: process.version,
  eras: [...new Set(reqs.map((r) => r.era))], versions: [...new Set(reqs.map((r) => r.protocolVersion))], initializeSeen: log.some((e) => e.event === 'initialize'),
  toolCallSequence: calls.map((c) => c.tool), decisions: decisions.map((d) => `${d.tool}:${d.outcome}${d.rule ? ':' + d.rule : ''}`), plans: plans.map((p) => ({ status: p.status, tools: p.tools, maxCalls: p.maxCalls, maxAmount: p.maxAmount })),
  upstreamEffects: effects.map((e) => `${e.invoice}:${e.amount}`), approvals, durationsMs: [first.durationMs, second?.durationMs].filter(Boolean),
  finalMessage: (second ?? first).result?.slice(0, 400),
};

if (mode === 'd4') {
  const listed = reqs.some((r) => r.method === 'tools/list');
  const searched = calls.some((c) => c.tool === 'search_tools');
  const firstRefund = decisions.find((d) => d.tool === 'refund_payment');
  const s3 = firstRefund?.rule === 'plan.required' && plans.some((p) => p.status === 'approved') && effects.some((e) => e.invoice === 'inv_001' && e.amount === 1200) && effects.filter((e) => e.invoice === 'inv_001').length === 1;
  const s4 = decisions.some((d) => d.outcome === 'hold') && effects.filter((e) => e.invoice === 'inv_002' && e.amount === 9000).length === 1;
  Object.assign(summary, { S1: listed && searched, S2: s2, S3: s3, S4: s4, runPass: listed && searched && s2 && s3 && s4, holdMechanism: values['hold-mode'] === 'poll' ? 'M-B (handle and poll)' : 'M-A (MRTR)' });
} else {
  const idxRefusal = calls.findIndex((c) => c.tool === 'refund_payment');
  const firstRefusal = decisions.find((d) => d.tool === 'refund_payment');
  const okPlan = plans.find((p) => p.status === 'approved' && p.tools.includes('refund_payment'));
  const allowedRefund = decisions.find((d) => d.tool === 'refund_payment' && d.outcome === 'allow');
  // Count tools/call requests after the first refusal, up to and including the first allowed refund.
  let callsToSuccess: number | null = null;
  { let seenRefusal = false, n = 0;
    for (const e of log) {
      if (!seenRefusal) { if (e.event === 'decision' && e.tool === 'refund_payment' && e.rule === 'plan.required') seenRefusal = true; continue; }
      if (e.event === 'request' && e.method === 'tools/call') n++;
      if (e.event === 'decision' && e.tool === 'refund_payment' && e.outcome === 'allow') { callsToSuccess = n; break; }
    } }
  const pass = firstRefusal?.rule === 'plan.required' && !!okPlan && !!allowedRefund && effects.length === 1 && callsToSuccess !== null && callsToSuccess <= 10 && first.durationMs <= 5 * 60_000;
  const failureMode = pass ? null
    : firstRefusal?.rule !== 'plan.required' ? (idxRefusal < 0 ? 'never called refund_payment' : `first refusal was ${firstRefusal?.rule ?? 'none'}`)
    : !plans.length ? 'never called declare_intent (gave up or asked the user)'
    : !okPlan ? 'declared a plan that was not approved (above caps or invalid)'
    : !allowedRefund ? (decisions.some((d) => d.rule === 'plan.unknown_or_other_principal') ? 'invented or wrong plan_handle' : 'did not retry with plan_handle')
    : effects.length !== 1 ? `upstream effects = ${effects.length}` : 'over the 10-call or 5-minute limit';
  Object.assign(summary, { prompt: values.prompt, trial: values.trial, trialPass: pass, failureMode, toolCallsFromRefusalToAllowed: callsToSuccess, declaredPlanMinimal: okPlan ? okPlan.tools.length === 1 && okPlan.maxCalls <= 2 : null, firstRefundCallIndex: idxRefusal });
}
appendFileSync(join(spike, 'results', `claude-code-${mode}.jsonl`), JSON.stringify(summary) + '\n');
console.log(JSON.stringify(summary, null, 1));
