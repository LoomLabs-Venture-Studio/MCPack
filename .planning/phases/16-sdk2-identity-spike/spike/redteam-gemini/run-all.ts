/**
 * Runs all Gemini red-team verification scripts and writes consolidated evidence to results.json.
 * Local 127.0.0.1 only; no external network; no secrets printed.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = new URL('.', import.meta.url).pathname;
const scripts = [
  'attack-plan-caps-targets.ts',
  'attack-auth-oauth-dos.ts',
  'attack-roles-and-gate-internals.ts',
  'attack-sqlite-locks.ts',
  'attack-stdio-and-evidence.ts',
];

const out: Record<string, unknown> = {
  generated_at: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
};

for (const s of scripts) {
  const stdout = execFileSync(process.execPath, ['--no-warnings', join(DIR, s)], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  out[s] = JSON.parse(stdout);
}

writeFileSync(join(DIR, 'results.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`Ran ${scripts.length} scripts successfully; wrote redteam-gemini/results.json`);
