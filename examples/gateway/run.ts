/**
 * One gate in front of three sources, without credentials or network:
 *
 *   npm ci && npm run build && npm run example:gateway
 *
 * This run is in watch mode, because this process, the agent, shares an OS user with the gate. It forwards every call
 * the agent's role allows, the email after the customer record included, and records what enforce mode would have done.
 * Nothing is held and nobody approves anything. A real hold and approval need a gate that runs as another OS user
 * (docs/enforce-mode.md); the `separate-user` CI job runs them.
 *
 * The sources are a server the gate starts (`crm`), a server over HTTPS on this machine with a test certificate made for
 * the run (`mail`), and the operator's own tools. The agent's role has all of `crm` and all of `mail` (`'<id>.*'`) and
 * one own tool. It declares one plan over all three, sends an email, reads a customer record and sends the same email
 * again. The evidence must say that enforce mode would have held the second one for approval by `finance`, under the
 * rule that the read in the other server set off, and must have no such mark on the first.
 *
 * Every step prints one line, and the run exits 0 only if every check held. `MCPACK_E2E_FAULT=gateway-read-late` has the
 * agent read the customer record only after both emails; the run must then fail. It needs `openssl`, and is POSIX only.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { readFileSinkRecords, verifyEvidenceChain } from '@llvs/mcpack';
import type { CallerEvidenceRecord } from '@llvs/mcpack';
import { makeHttpsFiles } from '../e2e/certificates.js';

const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));
const WAIT_MS = 60_000;
const FAULT = 'gateway-read-late';
const RULE = 'after_customer_data';

const fault = process.env.MCPACK_E2E_FAULT ?? '';
if (fault !== '' && fault !== FAULT) {
  console.log(`MCPACK_E2E_FAULT must be ${FAULT}, or unset`);
  process.exit(2);
}
if (process.platform === 'win32') {
  console.log('The gateway example is POSIX only: run it inside WSL.');
  process.exit(1);
}

let checks = 0;
/** Print one line for a step that held; otherwise say what was found and stop the run. */
function check(ok: boolean, what: string, found: unknown = ''): asserts ok {
  if (!ok) throw new Error(`FAIL  ${what}\n      ${typeof found === 'string' ? found : JSON.stringify(found)}`);
  checks += 1;
  console.log(`PASS  ${what}`);
}

/** The package's own `mcpack` command, run with this Node (never `npx mcpack`, which would fetch 1.x from npm). */
function mcpack(args: readonly string[]): Promise<{ code: number | null; output: string }> {
  const bin = join(dirname(fileURLToPath(import.meta.resolve('@llvs/mcpack'))), 'bin', 'mcpack.js');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: WAIT_MS });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    child.on('error', reject).on('close', (code) => resolve({ code, output }));
  });
}

/** Start the mail server over HTTPS; resolves with its URL once it listens. */
async function startMail(runDir: string, files: ReturnType<typeof makeHttpsFiles>) {
  const child = spawn(
    process.execPath,
    [here('./servers.mjs'), '--name=mail', `--ledger=${join(runDir, 'mail.jsonl')}`, `--cert=${files.cert}`, `--key=${files.key}`, `--token-file=${files.serverToken}`],
    { env: getDefaultEnvironment(), stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const stop = async (): Promise<void> => {
    child.stdin.end();
    const killer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(killer);
  };
  const url = await new Promise<string>((resolve, reject) => {
    const late = setTimeout(() => reject(new Error("the mail server didn't start")), WAIT_MS);
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.startsWith('mail: listening ')) return;
      clearTimeout(late);
      resolve(line.slice('mail: listening '.length));
    });
    child.once('close', () => (clearTimeout(late), reject(new Error("the mail server didn't start"))));
  }).catch(async (error: unknown) => {
    await stop();
    throw error;
  });
  return { url, stop };
}

const started = performance.now();
const runDir = mkdtempSync(join(tmpdir(), 'mcpack-gateway-'));
const gateLines: string[] = [];
let agent: Client | undefined;
let mail: Awaited<ReturnType<typeof startMail>> | undefined;
let gateEnded: Promise<void> = Promise.resolve();
let passed = false;

try {
  console.log("MCPack gateway example, watch mode: this agent and the gate share a user, so the gate forwards every call the role allows, the email after the customer record too, and only records what enforce mode would have done.");
  console.log('Nothing is held or approved here. A real hold and approval need a gate that runs as another OS user (docs/enforce-mode.md; the separate-user CI job).');
  const keys = await mcpack(['keys', 'init', join(runDir, 'keys.json'), '--json']);
  check(keys.code === 0, 'setup     deployment keys written', keys.output);
  const { keyIds } = JSON.parse(keys.output) as { keyIds: { content: string; principal: string } };
  const files = makeHttpsFiles(runDir);
  mail = await startMail(runDir, files);
  check(mail.url.startsWith('https://127.0.0.1:'), 'setup     mail server over HTTPS on this machine, with a certificate and a token made for this run', mail.url);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...process.execArgv, here('./gate.ts'), runDir, mail.url],
    env: getDefaultEnvironment(),
    stderr: 'pipe',
  });
  const stderr = transport.stderr!;
  gateEnded = new Promise((resolve) => stderr.once('end', () => resolve()).once('close', () => resolve()));
  createInterface({ input: stderr as NodeJS.ReadableStream }).on('line', (line) => gateLines.push(line));
  agent = new Client({ name: 'gateway-example-agent', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
  await agent.connect(transport, { timeout: WAIT_MS });

  type Result = { content?: { type: string; text?: string }[]; isError?: boolean };
  const call = async (name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
    const result = (await agent!.callTool({ name, arguments: args }, { timeout: WAIT_MS })) as Result;
    return { text: result.content?.find((part) => part.type === 'text')?.text ?? '', isError: result.isError === true };
  };

  const found = await call('search_tools', { query: 'customer ticket email sent note reset case file', limit: 20 });
  const names = (JSON.parse(found.text) as { tools: { name: string }[] }).tools.map((tool) => tool.name).sort();
  const granted = ['crm.get_customer', 'crm.list_tickets', 'mail.list_sent', 'mail.send_email', 'note'];
  check(isDeepStrictEqual(names, granted), `agent     search_tools lists all of crm and mail, and note, not admin_reset: ${names.join(', ')}`, names);
  const denied = await call('admin_reset', {});
  check(denied.text === 'Unknown tool: admin_reset', 'agent     admin_reset is outside the role: Unknown tool', denied.text);

  const plan = await call('declare_intent', {
    goal: 'Answer one customer and note it',
    tools: ['crm.get_customer', 'mail.send_email', 'note'],
    limits: { 'crm.get_customer': { max_calls: 1 }, 'mail.send_email': { max_calls: 2 }, note: { max_calls: 1 } },
    expires_in_seconds: 600,
  });
  const { status, plan_handle: handle } = JSON.parse(plan.text) as { status?: string; plan_handle?: string };
  check(status === 'approved' && typeof handle === 'string', "agent     declare_intent: one plan over crm, mail and note, approved by the rulebook's caps (no person)", plan.text);

  const step = async (name: string, args: Record<string, unknown>, what: string): Promise<void> => {
    const result = await call(name, { ...args, plan_handle: handle });
    check(!result.isError, what, result.text);
  };
  const email = { to: 'ada@example.test', subject: 'Your ticket' };
  const read = (): Promise<void> => step('crm.get_customer', { id: 'cus_ada' }, 'agent     crm.get_customer: ran (its answer is customer data)');
  await step('mail.send_email', email, 'agent     mail.send_email: forwarded');
  if (fault !== FAULT) await read();
  await step('mail.send_email', email, 'agent     mail.send_email, the same email again: forwarded');
  if (fault === FAULT) await read();
  await step('note', { text: 'answered Ada' }, 'agent     note: ran');

  await agent.close();
  agent = undefined;
  await Promise.race([gateEnded, new Promise((resolve) => setTimeout(resolve, WAIT_MS).unref())]);

  const ledger = (file: string): { tool: string; arguments: Record<string, unknown> }[] =>
    readFileSync(join(runDir, file), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { tool: string; arguments: Record<string, unknown> });
  const crmGot = ledger('crm.jsonl').map((each) => each.tool);
  check(isDeepStrictEqual(crmGot, ['get_customer']), 'ledger    crm got get_customer once, under its own name', crmGot);
  const mailGot = ledger('mail.jsonl').map((each) => `${each.tool} ${String(each.arguments.to)}`);
  const sent = `send_email ${email.to}`;
  check(isDeepStrictEqual(mailGot, [sent, sent]), 'ledger    mail got the email both times: watch mode forwarded it', mailGot);

  const records = await readFileSinkRecords(join(runDir, 'journal', 'evidence'));
  const chain = verifyEvidenceChain(records, { setting: { alg: 'sha384', contentKeyId: keyIds.content, principalKeyId: keyIds.principal } });
  const [first] = records as { evidenceSeq?: number }[];
  check(chain.ok && first?.evidenceSeq === 1, `auditor   the evidence chain verifies from its first record (${records.length} records)`, chain);
  const evidence = records as readonly CallerEvidenceRecord[];
  const calls = evidence.filter((record): record is CallerEvidenceRecord => 'principalKey' in record && record.phase === 'authorized');
  const [before, after] = calls.filter((record) => record.tool === 'mail.send_email');
  check(
    before !== undefined && before.wouldBe === undefined && !before.rulesFired.includes(RULE),
    `auditor   the email before the read: no ${RULE}, and nothing enforce mode would have done differently`,
    before,
  );
  // The record names the rule; who would approve is the rule's, in the manifest the gate is pinned to.
  const manifest = JSON.parse(readFileSync(here('./manifest.json'), 'utf8')) as { rulebook: { tools: Record<string, { hold?: { approverRole?: string } }> } };
  check(
    after?.argHash === before.argHash &&
      after?.wouldBe?.outcome === 'hold' &&
      after.wouldBe.stage === 'rules' &&
      after.rulesFired.includes(RULE) &&
      manifest.rulebook.tools['mail.send_email']?.hold?.approverRole === 'finance',
    `auditor   the same email after the read in crm: enforce mode would have held it for finance (${RULE})`,
    after,
  );
  check(evidence.every((record) => !('tool' in record) || !record.tool?.startsWith('mail.') || record.upstream === 'mail'), 'auditor   records about mail tools name the server mail');
  const verified = await mcpack(['journal', 'verify', join(runDir, 'journal'), '--checkpoints', join(runDir, 'journal', 'evidence', 'checkpoints.jsonl')]);
  check(verified.code === 0, 'auditor   mcpack journal verify with the checkpoints: exit 0', verified.output);
  passed = true;
} catch (error) {
  console.log(error instanceof Error ? error.message : String(error));
  if (gateLines.length > 0) console.log(gateLines.map((line) => `      gate: ${line}`).join('\n'));
} finally {
  await agent?.close().catch(() => undefined);
  await mail?.stop();
  if (passed) rmSync(runDir, { recursive: true, force: true });
  else console.log(`run directory kept: ${runDir}`);
}
const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(passed ? `gateway example passed: ${checks} checks in ${seconds} s` : `gateway example FAILED after ${checks} checks`);
process.exit(passed ? 0 : 1);
