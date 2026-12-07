/**
 * Approver CLI for the Phase 16 test server.
 *
 *   node src/approve.ts --run-dir runs/<id> list            # pending holds
 *   node src/approve.ts --run-dir runs/<id> approve <hold_id>
 *   node src/approve.ts --run-dir runs/<id> status          # upstream effect count
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'run-dir': { type: 'string' } } });
if (!values['run-dir']) { console.error('--run-dir is required'); process.exit(2); }
const dir = resolve(values['run-dir']);
const token = readFileSync(join(dir, 'approver.token'), 'utf8').trim();
const port = readFileSync(join(dir, 'admin.port'), 'utf8').trim();
const [cmd, arg] = positionals;
const base = `http://127.0.0.1:${port}`;
const headers = { authorization: `Bearer ${token}` };

if (cmd === 'list') console.log(JSON.stringify(await (await fetch(`${base}/holds`, { headers })).json(), null, 2));
else if (cmd === 'status') console.log(JSON.stringify(await (await fetch(`${base}/status`, { headers })).json(), null, 2));
else if (cmd === 'approve' && arg) console.log(JSON.stringify(await (await fetch(`${base}/approve/${encodeURIComponent(arg)}`, { method: 'POST', headers })).json()));
else { console.error('usage: approve.ts --run-dir <dir> list | status | approve <hold_id>'); process.exit(2); }
