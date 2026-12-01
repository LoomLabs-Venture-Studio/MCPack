/**
 * Board helper for the Claude Desktop and Cursor runs (see BOARD-RUNBOOK.md).
 *
 *   node clients/board-helper.ts setup --client desktop|cursor --mode d4|q8|oauth --transport stdio|http \
 *        --surface v1|call-tool [--plan-hint on|off] [--hold-mode poll|mrtr] --label <label>
 *     Creates runs/<label>/ and prints the MCP config snippet to paste into the
 *     client (stdio) or the command to start the HTTP server.
 *
 *   node clients/board-helper.ts score --label <label> --client-version <v> --model <name> [--notes "..."]
 *     Scores runs/<label>/server.log.jsonl (D4: S1-S4; Q8: trial pass) and
 *     appends one line to results/board-<client>-<mode>.jsonl.
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { release } from 'node:os';
import { scoreD4 } from './score-d4.ts';
import { scoreQ8 } from './score-q8.ts';
import { scoreOAuth } from './score-oauth.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  client: { type: 'string' }, mode: { type: 'string' }, transport: { type: 'string', default: 'stdio' },
  surface: { type: 'string', default: 'call-tool' }, 'plan-hint': { type: 'string', default: 'on' }, 'hold-mode': { type: 'string', default: 'poll' },
  label: { type: 'string' }, port: { type: 'string', default: '3916' }, 'admin-port': { type: 'string', default: '3917' },
  'client-version': { type: 'string' }, model: { type: 'string' }, notes: { type: 'string', default: '' },
} });
const spike = fileURLToPath(new URL('..', import.meta.url));
const cmd = positionals[0];
if (!values.label) { console.error('--label is required'); process.exit(2); }
const runDir = join(spike, 'runs', values.label);
const metaPath = join(runDir, 'board-run.json');

if (cmd === 'setup') {
  if (!values.client || !values.mode) { console.error('--client and --mode are required'); process.exit(2); }
  if (existsSync(join(runDir, 'server.log.jsonl'))) { console.error(`runs/${values.label} already has a server log. Use a new label for every run.`); process.exit(2); }
  mkdirSync(runDir, { recursive: true });
  const serverArgs = [join(spike, 'src/test-server.ts'), '--transport', values.transport!, '--run-dir', runDir, '--admin-port', values['admin-port']!, '--surface', values.surface!, '--plan-hint', values['plan-hint']!, '--hold-mode', values['hold-mode']!];
  const meta = { label: values.label, client: values.client, mode: values.mode, transport: values.transport, surface: values.surface, planHint: values['plan-hint'], holdMode: values['hold-mode'], node: process.version, os: `macOS (Darwin ${release()})`, setupAt: new Date().toISOString() };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  console.log(`Run directory: ${runDir}\n`);
  if (values.transport === 'stdio') {
    console.log('Paste this into the client\'s MCP configuration (replace any previous "mcpack-phase16" entry), then fully restart the client:\n');
    console.log(JSON.stringify({ mcpServers: { 'mcpack-phase16': { command: process.execPath, args: serverArgs } } }, null, 2));
  } else {
    console.log('Start the server in a separate terminal and leave it running for this run:\n');
    console.log(`${process.execPath} ${serverArgs.join(' ')} --port ${values.port} ${values.mode === 'oauth' ? '--auth local --access-ttl 120' : '--static-principal-over-http'}\n`);
    console.log('Then add this server to the client\'s MCP configuration and restart the client:\n');
    console.log(JSON.stringify({ mcpServers: { 'mcpack-phase16': { url: `http://127.0.0.1:${values.port}/mcp` } } }, null, 2));
  }
  console.log(`\nApprover commands for this run:\n  ${process.execPath} ${join(spike, 'src/approve.ts')} --run-dir ${runDir} list\n  ${process.execPath} ${join(spike, 'src/approve.ts')} --run-dir ${runDir} approve <hold_id>`);
} else if (cmd === 'score') {
  if (!existsSync(metaPath)) { console.error(`no board-run.json in runs/${values.label}; run setup first`); process.exit(2); }
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  const logPath = join(runDir, 'server.log.jsonl');
  const log = existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const score = meta.mode === 'd4' ? scoreD4(log, meta.transport) : meta.mode === 'oauth' ? scoreOAuth(log) : scoreQ8(log, 0);
  const line = { ...meta, scoredAt: new Date().toISOString(), clientVersion: values['client-version'] ?? null, model: values.model ?? null, notes: values.notes, serverLogLines: log.length, ...score };
  appendFileSync(join(spike, 'results', `board-${meta.client}-${meta.mode}.jsonl`), JSON.stringify(line) + '\n');
  console.log(JSON.stringify(line, null, 2));
} else {
  console.error('usage: board-helper.ts setup|score --label <label> ...');
  process.exit(2);
}
