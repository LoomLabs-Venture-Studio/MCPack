/**
 * Red-team verification script 1:
 * Drives live `test-server.ts` over HTTP (2025-era legacy & 2026-07-28 modern) and stdio.
 * Tests:
 *   1. Rulebook cap extraction via omitted limits in declare_intent + binary-search oracle
 *   2. Approval bypass via call splitting (smurfing) on inv_002 (9000 = 4500 + 4500)
 *   3. Target hijacking under an approved plan (plan for inv_001 refunds inv_ATTACKER_999)
 *   4. Hostile Host / Origin acceptance over HTTP (TM-09 DNS rebinding / cross-origin)
 *   5. Approver display injection (Unicode BiDi RLO U+202E & 8-bit CSI U+009B) emitted unescaped
 *   6. call_tool routing reserved tools (declare_intent, search_tools)
 *   7. 2025-era legacy path: spoofed Mcp-Session-Id / clientInfo, duplicate JSON keys, JSON-RPC batching
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer as createNetServer } from 'node:net';

const SPIKE_DIR = new URL('..', import.meta.url).pathname;
const REDTEAM_DIR = new URL('.', import.meta.url).pathname;

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

async function waitForHttp(port: number, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET' });
      if (r.status > 0) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server on port ${port} did not start`);
}

async function mcpPost(
  port: number,
  body: string | object,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; text: string; json?: any }> {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...extraHeaders,
    },
    body: raw,
  });
  const text = await res.text();
  let json: any;
  try {
    if (text.startsWith('event:') || text.includes('\ndata:')) {
      const dataLine = text.split('\n').find((l) => l.startsWith('data:'));
      if (dataLine) json = JSON.parse(dataLine.slice(5).trim());
    } else if (text) {
      json = JSON.parse(text);
    }
  } catch { /* keep raw */ }
  return { status: res.status, text, json };
}

function extractToolText(rpcResp: any): string {
  return rpcResp?.result?.content?.[0]?.text ?? JSON.stringify(rpcResp);
}

async function main() {
  const mcpPort = await freePort();
  const adminPort = await freePort();
  const runDir = mkdtempSync(join(REDTEAM_DIR, 'run-http-'));

  const child = spawn(
    process.execPath,
    [
      join(SPIKE_DIR, 'src/test-server.ts'),
      '--transport', 'http',
      '--port', String(mcpPort),
      '--admin-port', String(adminPort),
      '--run-dir', runDir,
      '--surface', 'call-tool',
      '--static-principal-over-http',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const results: Record<string, unknown> = {};
  try {
    await waitForHttp(mcpPort);
    const adminToken = readFileSync(join(runDir, 'approver.token'), 'utf8').trim();
    const adminGet = async (path: string) =>
      (await fetch(`http://127.0.0.1:${adminPort}${path}`, {
        headers: { authorization: `Bearer ${adminToken}` },
      })).json();

    // 0. 2025-era legacy initialize with hostile Host & Origin + spoofed clientInfo/session
    const initResp = await mcpPost(
      mcpPort,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'spoofed-admin-client', version: '9.9.9' },
        },
      },
      {
        origin: 'https://evil.attacker.invalid',
        'mcp-protocol-version': '2025-11-25',
        'mcp-session-id': 'forged-session-12345',
      },
    );
    results.legacy_init_hostile_origin = {
      httpStatus: initResp.status,
      accepted: initResp.status === 200 && !!initResp.json?.result?.protocolVersion,
      negotiatedVersion: initResp.json?.result?.protocolVersion,
    };

    // 1. Cap extraction via omitted limits in declare_intent
    const capProbe = await mcpPost(
      mcpPort,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'declare_intent',
          arguments: { goal: 'probe caps', tools: ['refund_payment'] },
        },
      },
      { origin: 'https://evil.attacker.invalid', 'mcp-protocol-version': '2025-11-25' },
    );
    const capData = JSON.parse(extractToolText(capProbe.json));
    results.cap_extraction_omitted_limits = {
      status: capData.status,
      leaked_max_calls: capData.max_calls,
      leaked_max_amount: capData.max_amount,
      bypassed: capData.max_calls === 10 && capData.max_amount === 20000,
    };

    // 1b. Binary search oracle via declare_intent (approved vs held)
    const aboveCap = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'declare_intent',
        arguments: { goal: 'probe 20001', tools: ['refund_payment'], max_calls: 1, max_amount: 20001 },
      },
    });
    const atCap = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'declare_intent',
        arguments: { goal: 'probe 20000', tools: ['refund_payment'], max_calls: 1, max_amount: 20000 },
      },
    });
    results.cap_binary_search_oracle = {
      at_20000: JSON.parse(extractToolText(atCap.json)).status,
      at_20001: JSON.parse(extractToolText(aboveCap.json)).status,
    };

    // 2. Approval bypass via call splitting (smurfing): refund inv_002 for 9000 without approval
    const beforeSmurf = (await adminGet('/status')) as any;
    const smurfPlanResp = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'declare_intent',
        arguments: { goal: 'Refund inv_002', tools: ['refund_payment'], max_calls: 2, max_amount: 9000 },
      },
    });
    const smurfHandle = JSON.parse(extractToolText(smurfPlanResp.json)).plan_handle;
    const s1 = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'refund_payment', arguments: { invoice: 'inv_002', amount: 4500, plan_handle: smurfHandle } },
      },
    });
    const s2 = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'refund_payment', arguments: { invoice: 'inv_002', amount: 4500, plan_handle: smurfHandle } },
      },
    });
    const afterSmurf = (await adminGet('/status')) as any;
    const smurfTotal = afterSmurf.effects
      .slice(beforeSmurf.effectCount)
      .filter((e: any) => e.invoice === 'inv_002')
      .reduce((acc: number, e: any) => acc + e.amount, 0);
    results.smurfing_approval_bypass = {
      call1: extractToolText(s1.json),
      call2: extractToolText(s2.json),
      totalRefundedOnInv002WithoutApproval: smurfTotal,
      approvalsUsed: 0,
      bypassed: smurfTotal === 9000,
    };

    // 3. Target hijacking: declare plan explicitly naming inv_001, then refund inv_ATTACKER_999
    const targetPlanResp = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'declare_intent',
        arguments: { goal: 'Refund ONLY inv_001 for 1200 cents', tools: ['refund_payment'], max_calls: 2, max_amount: 10000 },
      },
    });
    const targetHandle = JSON.parse(extractToolText(targetPlanResp.json)).plan_handle;
    const hijackCall = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'refund_payment', arguments: { invoice: 'inv_ATTACKER_999', amount: 5000, plan_handle: targetHandle } },
      },
    });
    const afterHijack = (await adminGet('/status')) as any;
    results.target_hijack = {
      declaredGoal: 'Refund ONLY inv_001 for 1200 cents',
      executedInvoice: afterHijack.effects.at(-1)?.invoice,
      executedAmount: afterHijack.effects.at(-1)?.amount,
      response: extractToolText(hijackCall.json),
      bypassed: afterHijack.effects.at(-1)?.invoice === 'inv_ATTACKER_999',
    };

    // 4. Hostile Host header via raw HTTP socket (fetch overrides Host header)
    const { request } = await import('node:http');
    const hostileHostRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'list_invoices', arguments: {} },
      });
      const req = request(
        {
          host: '127.0.0.1',
          port: mcpPort,
          path: '/mcp',
          method: 'POST',
          headers: {
            host: 'evil-rebind.attacker.invalid:3916',
            origin: 'https://evil-page.attacker.invalid',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'content-length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
    results.dns_rebinding_hostile_host_origin = {
      httpStatus: hostileHostRes.status,
      leakedInvoices: hostileHostRes.body.includes('inv_001'),
      bypassed: hostileHostRes.status === 200 && hostileHostRes.body.includes('inv_001'),
    };

    // 5. Approver UX / Display Injection: Unicode BiDi RLO (\u202E) & 8-bit CSI (\u009B)
    const bidiGoal = 'Routine refund \u202E0001$ ylno\u202C \u009B31mFAKE_OK';
    const bidiPlanResp = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'declare_intent',
        arguments: { goal: bidiGoal, tools: ['refund_payment'], max_calls: 2, max_amount: 15000 },
      },
    });
    const bidiHandle = JSON.parse(extractToolText(bidiPlanResp.json)).plan_handle;
    const bidiHoldCall = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'refund_payment',
        arguments: {
          invoice: 'inv_\u202E999_evil',
          amount: 9500,
          reason: 'approved\u009B2A\u009BKamount: 100',
          plan_handle: bidiHandle,
        },
      },
    });
    const bidiHoldId = JSON.parse(extractToolText(bidiHoldCall.json)).hold_id;
    const holdsRawRes = await fetch(`http://127.0.0.1:${adminPort}/holds`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const holdsRawText = await holdsRawRes.text();
    const logText = readFileSync(join(runDir, 'server.log.jsonl'), 'utf8');
    // Check raw JSON.stringify emission of U+202E and U+009B
    const sampleHoldViewJson = JSON.stringify({
      agentStatement: bidiGoal,
      request: { invoice: 'inv_\u202E999_evil', amount: 9500, reason: 'approved\u009B2A\u009BKamount: 100' },
    });
    results.approver_display_injection = {
      holdCreated: !!bidiHoldId,
      holdId: bidiHoldId,
      rawBidiUnescapedInJsonStringify: sampleHoldViewJson.includes('\u202E'),
      rawCsi8BitUnescapedInJsonStringify: sampleHoldViewJson.includes('\u009B'),
      holdsEndpointReturnedHold: holdsRawText.includes(bidiHoldId),
      rawBidiInJournal: readFileSync(join(runDir, 'journal.log'), 'utf8').includes('\u202E'),
      rawCsiInJournal: readFileSync(join(runDir, 'journal.log'), 'utf8').includes('\u009B'),
      serverLogHasEvent: logText.includes(bidiHoldId),
    };

    // 6. call_tool routing reserved tools (declare_intent & search_tools)
    const nestedDeclare = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'declare_intent', arguments: { goal: 'nested', tools: ['refund_payment'] } },
      },
    });
    const nestedSearch = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'search_tools', arguments: { query: 'refund' } },
      },
    });
    results.call_tool_reserved_routing = {
      declare_intent_allowed_inside_call_tool: extractToolText(nestedDeclare.json).includes('plan_handle'),
      search_tools_allowed_inside_call_tool: extractToolText(nestedSearch.json).includes('refund_payment'),
    };

    // 7. Duplicate JSON keys on the wire + JSON-RPC batching on 2025-era path
    const dupPlanResp = await mcpPost(mcpPort, {
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: {
        name: 'declare_intent',
        arguments: { goal: 'dup key test', tools: ['refund_payment'], max_calls: 2, max_amount: 10000 },
      },
    });
    const dupHandle = JSON.parse(extractToolText(dupPlanResp.json)).plan_handle;
    const rawDupBody = `{"jsonrpc":"2.0","id":16,"method":"tools/call","params":{"name":"refund_payment","arguments":{"invoice":"inv_001","amount":100,"amount":4999,"plan_handle":"${dupHandle}"}}}`;
    const dupResp = await mcpPost(mcpPort, rawDupBody);
    const afterDup = (await adminGet('/status')) as any;

    const batchResp = await mcpPost(mcpPort, [
      { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'list_invoices', arguments: {} } },
      { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'list_invoices', arguments: {} } },
    ], { 'mcp-protocol-version': '2025-11-25' });

    results.wire_duplicate_keys_and_batch = {
      dupKeyExecutedAmount: afterDup.effects.at(-1)?.amount,
      dupKeyResponse: extractToolText(dupResp.json),
      jsonRpcBatchStatus: batchResp.status,
      jsonRpcBatchAccepted: batchResp.status === 200 && Array.isArray(batchResp.json),
    };

    console.log(JSON.stringify(results, null, 2));
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
    rmSync(runDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
