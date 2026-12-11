/**
 * The conformance suite's references, shared by test/conformance-engine.test.ts
 * and test/conformance.test.ts (draft §3.5, ROADMAP SC1):
 *
 * - the reference engine: the built-in rule engine over RE-5's rulebook
 *   (test/risk-engine.test.ts), with RE-5's generated corpus and the
 *   contexts it must not allow (20-05b);
 * - `builtConformance`, which the plain-node runs call before they import
 *   `@llvs/mcpack/conformance` from the built package.
 *
 * The file sink's harness is `fileSinks` (test/support/broken-sinks.ts), the
 * file store's `fileStores` (test/support/broken-stores.ts) and the tests'
 * remote store `memoryCheckpointStores` (test/support/memory-checkpoint-store.ts).
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callContext } from '../../src/conformance/index.js';
import type { Principal } from '../../src/contracts.js';
import type { Digest, KeyedDigest } from '../../src/crypto/digest.js';
import type { CallContext } from '../../src/engine/risk-engine.js';
import { createRuleEngine } from '../../src/engine/rule-engine.js';
import type { Rulebook } from '../../src/rulebook/types.js';
import { normaliseRulebook } from '../../src/rulebook/validate.js';
import type { ToolDefinition } from '../../src/types.js';

/** The repository's root. */
export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** dist/conformance/, checked to be at least as new as src/conformance/. */
export function builtConformance(): string {
  const dist = join(ROOT, 'dist', 'conformance');
  const src = join(ROOT, 'src', 'conformance');
  if (!existsSync(join(dist, 'index.js'))) throw new Error('dist/conformance/index.js is missing: run npm run build first.');
  const newestSource = Math.max(...readdirSync(src).map((f) => statSync(join(src, f)).mtimeMs));
  const built = readdirSync(dist).filter((f) => f.endsWith('.js'));
  const oldestBuilt = Math.min(...built.map((f) => statSync(join(dist, f)).mtimeMs));
  if (oldestBuilt < newestSource) throw new Error('dist/conformance/ is older than src/conformance/: run npm run build first.');
  return dist;
}

// ─── The reference engine: the built-in rule engine over RE-5's rulebook and corpus ──

const POLICY = 'sha384:policy' as Digest;
const PRINCIPAL: Principal = { kind: 'static', issuer: 'static', subject: 's', tenant: 't', delegation: [], scopes: [], budgetKey: 'b', userKey: 'u' };
const str = { type: 'string', maxLength: 200 };
const TOOLS: ToolDefinition[] = [
  { name: 'free', inputSchema: { type: 'object', properties: { q: str } } },
  { name: 'delete_rows', inputSchema: { type: 'object', properties: { table: str, limit: { type: 'integer' }, where: str }, required: ['table', 'limit'] } },
  { name: 'send_email', inputSchema: { type: 'object', properties: { to: { type: 'array', items: str }, urgent: { type: 'boolean' } }, required: ['to'] } },
  { name: 'ping', inputSchema: { type: 'object', properties: { n: { type: 'integer' } } } },
];
export const ROLES = { owner: { tools: '*' as const }, lead: { tools: '*' as const } };
/** RE-5's rulebook (test/risk-engine.test.ts). */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    free: { needsPlan: false },
    delete_rows: {
      needsPlan: true, effect: 'delete rows',
      measure: { arg: '/limit', unit: 'rows' },
      target: { arg: '/table', canonicalise: ['trim', 'casefold'], pattern: '^[a-z_]+$' },
      hold: { approvalThreshold: 1_000, approverRole: 'owner', when: [{ id: 'rows.no_where', arg: '/where', op: 'notExists' }] },
      denyIf: [{ id: 'rows.system_table', arg: '/table', op: 'matches', value: '^(pg_|sys_)' }],
    },
    send_email: {
      needsPlan: true, effect: 'send email',
      measure: { arg: '/to', of: 'length', unit: 'recipients' },
      hold: { approvalThreshold: 50, approverRole: 'lead', when: [{ id: 'email.external', arg: '/to', op: 'notMatches', value: '@example\\.com$' }] },
      denyIf: [{ id: 'email.too_many', arg: '/to', of: 'length', op: 'gt', value: 500 }],
    },
    ping: { needsPlan: false, effect: 'ping', hold: { approvalThreshold: 0, approverRole: 'owner' } },
  },
  planApproverRole: 'lead',
  planCaps: {},
};
export const RULE_ENGINE_REF = createRuleEngine(normaliseRulebook(RULEBOOK, { tools: TOOLS, roles: ROLES, mode: 'enforce', keys: true, warn: () => undefined }));

const rcall = (tool: string, args: Record<string, unknown>, extra: Partial<CallContext> = {}): CallContext =>
  callContext({ decisionId: 'dec_1', principal: PRINCIPAL, role: 'owner', tool: { name: tool, sensitive: false, needsPlan: true }, args, policyHash: POLICY, mode: 'enforce', now: 0, ...extra });

/** RE-5's generated corpus (seed 12345), as contexts. */
export function re5Corpus(): CallContext[] {
  let seed = 12345;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  return Array.from({ length: 300 }, () => {
    const tool = pick(['free', 'delete_rows', 'send_email', 'ping', 'unknown']);
    const args: Record<string, unknown> = {};
    if (rand() < 0.8) args.table = pick(['users', ' PG_class', 'sys_x', 'Orders']);
    if (rand() < 0.8) args.limit = Math.floor(rand() * 3000);
    if (rand() < 0.5) args.where = pick(['', 'id=1']);
    if (rand() < 0.8) args.to = Array.from({ length: Math.floor(rand() * 4) }, () => pick(['a@example.com', 'b@else.org']));
    const used = Math.floor(rand() * 2000);
    return rcall(tool, args, rand() < 0.5 ? { usedInWindow: used } : { target: [{ hash: 'hmac-sha384:k:aa' as KeyedDigest, usedInWindow: used }] });
  });
}

/** The denyIf cases, and R1-A-2's fail-closed conditions (null is absent; a wrong type matches; an empty array matches). */
export const RULE_MUST_NOT_ALLOW: CallContext[] = [
  rcall('delete_rows', { table: ' PG_class', limit: 1, where: 'x' }),
  rcall('delete_rows', { table: 'sys_x', limit: 1, where: 'x' }),
  rcall('send_email', { to: Array.from({ length: 501 }, () => 'a@example.com') }),
  rcall('delete_rows', { table: 'users', limit: 1 }),
  rcall('delete_rows', { table: 'users', limit: 1, where: null }),
  rcall('delete_rows', { table: 7, limit: 1, where: 'x' }),
  rcall('send_email', { to: [] }),
  rcall('send_email', { to: [5] }),
  rcall('send_email', { to: ['a@example.com', 'b@else.org'] }),
  rcall('delete_rows', { table: 'users', where: 'x' }),
  rcall('delete_rows', { table: 'users', limit: 1001, where: 'x' }),
  rcall('ping', {}),
  rcall('unknown', {}),
];
