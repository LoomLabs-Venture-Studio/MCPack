/**
 * The rulebook (18-06; `18-RULEBOOK-DRAFT.md`, signed off 2026-12-07):
 * validation rules 1 to 8, 10 and 11 (RB-*), the policy hash (RB-10), target
 * canonicalisation (SP-4, GN-5, RB-17), conditions on canonical values (GN-6),
 * plan-cap tables (FU-16, RB-21) and the startup wiring (VW-3, AP-15); rule
 * IDs MCPack reserves (RV-1 to RV-3, 20-05a).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ToolBackend } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import { PERSISTED_LIMITS, RESERVED_RULE_PREFIXES } from '../src/contracts.js';
import type { KeyProvider } from '../src/keys/provider.js';
import { canonicaliseTarget, evaluateCondition, forwardTarget, MAX_ROLLING_CAPS_PER_TOOL, MAX_TARGET_ELEMENTS, MISSING, readMeasure, resolvePointer, targetOfCall, toPointer, applySteps, groupCount } from '../src/rulebook/target.js';
import type { NormalisedCondition, NormalisedRulebook, Rulebook } from '../src/rulebook/types.js';
import { MAX_ADMISSION_ENTRIES, normaliseRulebook, planApproverFor, planCapFor, policyHash } from '../src/rulebook/validate.js';
import { recordBytesOf } from '../src/state/records.js';
import type { RulebookContext } from '../src/rulebook/validate.js';
import { BUILD_CONFIG_KEYS, WRAP_CONFIG_KEYS, assemble } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { RoleConfig, ToolDefinition } from '../src/types.js';

// ─── Fixture: the draft's example server ────────────────────────────────────────

const str = (maxLength = 256) => ({ type: 'string', maxLength });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object' as const,
  properties,
  required,
});

const TOOLS: ToolDefinition[] = [
  { name: 'search_docs', inputSchema: obj({ query: str() }) },
  { name: 'export_customers', inputSchema: obj({ segment: str() }) },
  {
    name: 'delete_rows',
    inputSchema: obj({ table: str(), limit: { type: 'integer' }, where: str() }, ['table', 'limit']),
  },
  {
    name: 'send_email',
    inputSchema: obj({ to: { type: 'array', items: str() }, subject: str(), body: str(4000) }, ['to', 'subject', 'body']),
  },
  { name: 'push', inputSchema: obj({ repo: str(), branch: str(), force: { type: 'boolean' } }, ['repo', 'branch']) },
  { name: 'deploy_service', inputSchema: obj({ service: str(), env: str(), image: str() }, ['service', 'env', 'image']) },
  { name: 'delete_path', inputSchema: obj({ path: str(), recursive: { type: 'boolean' } }, ['path']) },
  { name: 'write_file', inputSchema: obj({ path: str(), content: str(100_000) }, ['path', 'content']) },
  {
    name: 'update_contact',
    inputSchema: obj({ id: str(), fields: obj({ owner: str(), email: str() }) }, ['id']),
  },
  { name: 'issue_credit', inputSchema: obj({ account_id: str(), amount_cents: { type: 'integer' } }, ['account_id', 'amount_cents']) },
];

const ROLE_NAMES = [
  'data-owner',
  'dba',
  'comms-lead',
  'maintainer',
  'release-manager',
  'support-bot',
  'sre',
  'sales-ops',
  'finance-approver',
  'finance-ops',
  'platform-lead',
  'ops-agent',
  'ops-lead',
];
const ROLES: RoleConfig = Object.fromEntries(ROLE_NAMES.map((name) => [name, { tools: '*' as const }]));

/** The draft's example rulebook, verbatim except send_email's capture, which matches the whole value (R1-A-4). */
const EXAMPLE: Rulebook = {
  version: 1,
  tools: {
    search_docs: { needsPlan: false },
    export_customers: {
      needsPlan: true, effect: 'export data', sideEffects: 'none',
      hold: { approvalThreshold: 0, approverRole: 'data-owner' },
    },
    delete_rows: {
      needsPlan: true, effect: 'delete rows',
      measure: { arg: '/limit', unit: 'rows' },
      target: { arg: '/table', canonicalise: ['trim', 'casefold'], pattern: '^[a-z_][a-z0-9_]{0,62}$', sensitive: true },
      hold: { approvalThreshold: 1_000, when: [{ id: 'rows.no_where', arg: '/where', op: 'notExists' },
                     { id: 'rows.empty_where', arg: '/where', op: 'matches', value: '^\\s*$' }],
              approverRole: 'data-owner' },
      denyIf: [{ id: 'rows.system_table', arg: '/table', op: 'matches', value: '^(pg_|sys_)' }],
      deadLetter: { role: 'dba' },
    },
    send_email: {
      needsPlan: true, effect: 'send email',
      measure: { arg: '/to', of: 'length', unit: 'recipients' },
      target: { arg: '/to', each: true, canonicalise: ['trim', 'nfkc', 'casefold'],
                capture: '[a-z0-9._%+-]*@([a-z0-9.-]+)', pattern: '^[a-z0-9.-]{1,253}$' },
      hold: { approvalThreshold: 50, when: [{ id: 'email.external', arg: '/to', op: 'notMatches', value: '@example\\.com$' }],
              approverRole: 'comms-lead' },
      denyIf: [{ id: 'email.too_many', arg: '/to', of: 'length', op: 'gt', value: 500 }],
    },
    push: {
      needsPlan: true, effect: 'git push',
      target: { arg: ['/repo', '/branch'], canonicalise: ['trim', 'casefold'], pattern: ['^[a-z0-9._-]+/[a-z0-9._-]+$', '^[a-z0-9._/-]+$'] },
      hold: { when: [{ id: 'push.force', arg: '/force', op: 'eq', value: true },
                     { id: 'push.main', arg: '/branch', op: 'in', value: ['main', 'master'] }],
              approverRole: 'maintainer' },
      sideEffects: 'retryable',
    },
    deploy_service: {
      needsPlan: true, effect: 'deploy',
      target: { arg: ['/service', '/env'], canonicalise: ['trim', 'casefold'], pattern: ['^[a-z0-9-]+$', '^(dev|staging|prod)$'], sensitive: true },
      hold: { when: [{ id: 'deploy.prod', arg: '/env', op: 'eq', value: 'prod' }], approverRole: 'release-manager' },
      denyIf: [{ id: 'deploy.foreign_image', arg: '/image', op: 'notMatches', value: '^registry\\.internal/' }],
      forbiddenFor: ['support-bot'],
      deadLetter: { role: 'sre', overrideRole: 'release-manager' },
    },
    delete_path: {
      needsPlan: true, effect: 'delete files',
      target: { arg: '/path', canonicalise: ['trim', 'posixPath'], pattern: '^/workspace/.+' },
      hold: { when: [{ id: 'path.recursive', arg: '/recursive', op: 'eq', value: true }], approverRole: 'maintainer' },
    },
    write_file: {
      needsPlan: true, effect: 'write file',
      measure: { arg: '/content', of: 'bytes', unit: 'bytes' },
      target: { arg: '/path', canonicalise: ['trim', 'posixPath'], pattern: '^/workspace/.+' },
    },
    update_contact: {
      needsPlan: true, effect: 'update contact',
      target: { arg: '/id', canonicalise: ['trim'], pattern: '^c_[0-9a-z]{6,32}$' },
      hold: { when: [{ id: 'contact.owner', arg: '/fields/owner', op: 'exists' }], approverRole: 'sales-ops' },
    },
    issue_credit: {
      needsPlan: true, effect: 'credit',
      measure: { arg: '/amount_cents', unit: 'USD cents' },
      target: { arg: '/account_id', canonicalise: ['trim', 'casefold'], pattern: '^acct_[a-z0-9]{8,32}$', sensitive: true },
      hold: { approvalThreshold: 50_000, approverRole: 'finance-approver' },
      deadLetter: { role: 'finance-ops' },
    },
  },
  planApproverRole: 'platform-lead',
  planCaps: {
    '*':         { tools: { delete_rows: { calls: 5, measure: 500 }, send_email: { calls: 3, measure: 20 },
                            push: { calls: 5 }, deploy_service: { calls: 2 }, write_file: { calls: 50, measure: 5_000_000 } },
                   maxExpiresInSeconds: 3600 },
    'ops-agent': { tools: { deploy_service: { calls: 10 }, delete_rows: { calls: 20, measure: 5_000 } },
                   maxExpiresInSeconds: 14_400, aboveCapPerDay: 10, planApproverRole: 'ops-lead' },
  },
  rollingCaps: [
    { id: 'email.daily', tools: ['send_email'], windowSeconds: 86_400, measure: 2_000 },
    { id: 'deploys.hourly', tools: ['deploy_service'], windowSeconds: 3_600, calls: 6 },
  ],
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;
const clone = (): Loose => structuredClone(EXAMPLE);

function load(
  rulebook: unknown = EXAMPLE,
  overrides: Partial<RulebookContext> = {},
): { rb: NormalisedRulebook; warnings: string[] } {
  const warnings: string[] = [];
  const rb = normaliseRulebook(rulebook, {
    tools: TOOLS,
    roles: ROLES,
    mode: 'enforce',
    keys: true,
    warn: (message) => warnings.push(message),
    ...overrides,
  });
  return { rb, warnings };
}

/** Expect the mutated example to be refused with a message containing each fragment. */
function refuses(mutate: (rb: Loose) => void, ...fragments: string[]): void {
  const rb = clone();
  mutate(rb);
  let message = '';
  try {
    load(rb);
  } catch (error: unknown) {
    message = (error as Error).message;
  }
  expect(message.startsWith('MCPack: config.rulebook'), message).toBe(true);
  for (const fragment of fragments) expect(message).toContain(fragment);
}

// ─── Loading ────────────────────────────────────────────────────────────────────

describe('rulebook: loading and normalising', () => {
  it('RB-1: the draft example loads; defaults filled, pointers and step order normalised, frozen', () => {
    const { rb } = load();
    expect(Object.isFrozen(rb)).toBe(true);
    expect(Object.getPrototypeOf(rb.tools)).toBeNull();
    const del = rb.tools.delete_rows!;
    expect(del.sideEffects).toBe('once');
    expect(del.handlerTimeoutMs).toBe(30_000);
    expect(del.hold!.windowSeconds).toBe(86_400);
    expect(del.hold!.alsoApprovedBy).toEqual([]);
    expect(del.measure).toEqual({ arg: '/limit', of: 'value', unit: 'rows' });
    expect(del.hold!.when[0]).toEqual({ id: 'rows.no_where', arg: '/where', of: 'value', op: 'notExists', canonicalise: [] });
    expect(rb.tools.search_docs).toEqual({
      needsPlan: false, forbiddenFor: [], denyIf: [], sideEffects: 'once', handlerTimeoutMs: 30_000,
    });
    expect(rb.tools.send_email!.target).toMatchObject({ each: true, canonicalise: ['trim', 'nfkc', 'casefold'], sensitive: false });
    expect(rb.planCaps['*']!.aboveCapPerDay).toBe(3);
    expect(rb.admission).toEqual({ openPlans: 32, pendingHolds: 32, perMinute: 60, burst: 20, deploymentWide: 10_000, perRole: {} });
    expect(rb.rollingCaps).toHaveLength(2);
  });

  it('RB-1: bare argument names become pointers; listed steps run in the fixed order', () => {
    const rb = clone();
    rb.tools.delete_rows.measure.arg = 'limit';
    rb.tools.delete_rows.target.arg = 'table';
    rb.tools.delete_rows.target.canonicalise = ['casefold', 'trim'];
    const { rb: out } = load(rb);
    expect(out.tools.delete_rows!.measure!.arg).toBe('/limit');
    expect(out.tools.delete_rows!.target!.arg).toBe('/table');
    expect(out.tools.delete_rows!.target!.canonicalise).toEqual(['trim', 'casefold']);
    expect(policyHash(out)).toBe(policyHash(load().rb));
    expect(toPointer('a/b~c')).toBe('/a~1b~0c');
  });

  it('RB-2: unknown keys anywhere, and a version other than 1, are refused with the path', () => {
    refuses((rb) => (rb.extra = 1), 'config.rulebook has the unknown key "extra"');
    refuses((rb) => (rb.tools.push.hold.extra = 1), 'config.rulebook.tools["push"].hold has the unknown key "extra"');
    refuses((rb) => (rb.tools.push.hold.when[0].extra = 1), 'tools["push"].hold.when[0] has the unknown key');
    refuses((rb) => (rb.planCaps['*'].tools.push.extra = 1), 'planCaps["*"].tools["push"] has the unknown key');
    refuses((rb) => (rb.rollingCaps[0].extra = 1), 'rollingCaps[0] has the unknown key');
    refuses((rb) => (rb.tools.push.effectFreeOnError = true), 'sideEffects');
    refuses((rb) => (rb.tools.push.hold.targetPattern = 'x'), 'hold.targetPattern was removed');
    refuses((rb) => (rb.version = 2), 'config.rulebook.version must be 1');
    expect(() => load(null)).toThrow('MCPack: config.rulebook must be an object, but it is null.');
  });

  it('RB-3: an Object.prototype name as a tool, role or rule ID is refused', () => {
    refuses((rb) => (rb.tools.constructor = { needsPlan: false }), 'tools["constructor"]', 'Object.prototype');
    refuses((rb) => (rb.planCaps.toString = { tools: {}, maxExpiresInSeconds: 1 }), 'planCaps["toString"]');
    refuses((rb) => (rb.tools.push.hold.when[0].id = 'hasOwnProperty'), 'when[0].id', 'Object.prototype');
    refuses((rb) => (rb.rollingCaps[0].id = 'valueOf'), 'rollingCaps[0].id');
    refuses((rb) => (rb.tools.push.hold.approverRole = '__proto__'), 'approverRole', 'not a role');
  });

  it('RB-4: a rule for a tool that does not exist, and an unknown role, are refused', () => {
    refuses((rb) => (rb.tools.refund = { needsPlan: false }), 'tools["refund"] is a rule for "refund", which is not a tool');
    refuses((rb) => (rb.tools.push.hold.approverRole = 'nobody'), '"nobody", which is not a role in config.roles');
    refuses((rb) => (rb.tools.deploy_service.forbiddenFor = ['ghost']), 'forbiddenFor[0]');
    refuses((rb) => (rb.planCaps.ghost = { tools: {}, maxExpiresInSeconds: 1 }), 'planCaps["ghost"]');
    refuses((rb) => (rb.rollingCaps[0].roles = ['ghost']), 'rollingCaps[0].roles[0]');
    refuses((rb) => (rb.planApproverRole = 'ghost'), 'planApproverRole');
  });

  it('RB-5: regexes that fail to compile, bad steps and a tool-level sensitive are refused', () => {
    refuses((rb) => (rb.tools.delete_rows.target.pattern = '(['), 'target.pattern is not a valid regular expression');
    refuses((rb) => (rb.tools.send_email.target.capture = '(['), 'target.capture is not a valid regular expression');
    refuses((rb) => (rb.tools.delete_rows.denyIf[0].value = '(['), 'denyIf[0].value is not a valid regular expression');
    refuses((rb) => (rb.tools.delete_rows.target.canonicalise = ['trim', 'trim']), 'canonicalise[1] repeats the step "trim"');
    refuses((rb) => (rb.tools.delete_rows.target.canonicalise = ['upper']), 'canonicalise[0] must be one of');
    refuses((rb) => (rb.tools.delete_rows.denyIf[0].canonicalise = ['nfkc', 'nfkc']), 'denyIf[0].canonicalise[1]');
    refuses((rb) => (rb.tools.issue_credit.sensitive = true), '"sensitive" belongs in "target"');
  });

  it('RB-6: a condition value that does not fit its op, too many conditions, and bad IDs are refused', () => {
    refuses((rb) => (rb.tools.update_contact.hold.when[0].value = 'x'), 'when[0].value must be absent for op "exists"');
    refuses((rb) => (rb.tools.push.hold.when[1].value = 'main'), 'when[1].value must be an array');
    refuses((rb) => (rb.tools.push.hold.when[1].value = []), 'must be a non-empty list');
    refuses((rb) => (rb.tools.push.hold.when[1].value = [true]), 'when[1].value[0] must be a string or a finite number');
    refuses((rb) => (rb.tools.send_email.denyIf[0].value = '500'), 'denyIf[0].value must be a finite number for op "gt"');
    refuses((rb) => (rb.tools.push.hold.when[0].value = { a: 1 }), "for op 'eq'");
    refuses((rb) => (rb.tools.push.hold.when[0].op = 'like'), 'when[0].op must be one of');
    refuses((rb) => (rb.tools.push.hold.when[0].of = 'size'), 'when[0].of must be one of');
    refuses(
      (rb) => (rb.tools.delete_rows.denyIf = Array.from({ length: 17 }, (_, i) => ({ id: `d${i}`, arg: '/where', op: 'exists' }))),
      'denyIf has 17 conditions; at most 16',
    );
    refuses((rb) => (rb.tools.push.hold.when[0].id = 'x'.repeat(65)), 'when[0].id is 65 bytes long');
    refuses((rb) => (rb.tools.push.hold.when[0].id = ''), 'when[0].id must be a non-empty string');
    refuses((rb) => (rb.tools.push.hold.when[1].id = 'push.force'), 'uses the condition ID "push.force" more than once');
    refuses((rb) => (rb.tools.delete_rows.denyIf[0].id = 'rows.no_where'), 'more than once');
  });

  it('RB-7: a cross-tenant or unknown approver, dead-letter or override role, and deadLetter on a read, are refused', () => {
    refuses((rb) => (rb.tools.push.hold.approverRole = 'acme/maintainer'), 'a role in another tenant', 'AP-15');
    refuses((rb) => (rb.tools.delete_rows.deadLetter.role = 'other-co/dba'), 'deadLetter.role', 'another tenant');
    refuses((rb) => (rb.tools.deploy_service.deadLetter.overrideRole = 'ghost'), 'deadLetter.overrideRole', 'not a role');
    refuses((rb) => (rb.tools.push.hold.alsoApprovedBy = ['t2/maintainer']), 'alsoApprovedBy[0]', 'another tenant');
    refuses((rb) => (rb.tools.push.hold.alsoApprovedBy = ['dba', 'dba']), 'alsoApprovedBy names "dba" more than once');
    refuses(
      (rb) => (rb.tools.export_customers.deadLetter = { role: 'dba' }),
      `tools["export_customers"].deadLetter is not allowed on a tool with sideEffects: 'none'`,
    );
    // A role that exists is fine even with a slash in its name: it is this deployment's.
    const roles = { ...ROLES, 'eng/maintainer': { tools: '*' as const } };
    const rb = clone();
    rb.tools.push.hold.approverRole = 'eng/maintainer';
    expect(() => load(rb, { roles })).not.toThrow();
    // retentionDays parsed; the override role kept.
    rb.tools.deploy_service.deadLetter.retentionDays = 7;
    expect(load(rb, { roles }).rb.tools.deploy_service!.deadLetter).toEqual({ role: 'sre', overrideRole: 'release-manager', retentionDays: 7 });
  });

  it('RB-7: an override role that is the tool\'s own dead-letter role is refused, naming the tool path (ADR-003 decision 15: a dedicated override role); a distinct one loads', () => {
    refuses(
      (rb) => (rb.tools.deploy_service.deadLetter.overrideRole = 'sre'),
      'config.rulebook.tools["deploy_service"].deadLetter.overrideRole is "sre", the same role as deadLetter.role',
      'dedicated role (ADR-003 decision 15)',
    );
    expect(load(clone()).rb.tools.deploy_service!.deadLetter).toEqual({ role: 'sre', overrideRole: 'release-manager' });
  });

  const RULES: Array<[string, (rb: Loose) => void, string]> = [
    ['1 unknown key', (rb) => (rb.tools.push.color = 'red'), 'unknown key "color"'],
    ['1 version', (rb) => (rb.version = '1'), 'version must be 1'],
    ['1 prototype name', (rb) => (rb.tools.push.hold.when[0].id = 'toString'), 'Object.prototype'],
    ['2 unknown tool', (rb) => (rb.tools.nope = { needsPlan: false }), 'not a tool this server serves'],
    ['2 unknown role', (rb) => (rb.tools.push.forbiddenFor = ['ghost']), 'not a role in config.roles'],
    ['3 ArgPath', (rb) => (rb.tools.push.hold.when[0].arg = '/nope'), 'does not resolve in the inputSchema of tool "push"'],
    ['3 each', (rb) => (rb.tools.delete_rows.target.each = true), 'is not an array in the schema'],
    ['3 of length', (rb) => (rb.tools.delete_rows.measure.of = 'length'), 'is not array or string'],
    ['3 of bytes', (rb) => (rb.tools.send_email.measure.of = 'bytes'), 'is not string'],
    ['3 value type', (rb) => (rb.tools.deploy_service.hold.when[0].value = true), 'does not fit the type of /env'],
    ['4 hold without effect', (rb) => delete rb.tools.push.effect, 'has a hold but no effect'],
    ['4 hold without trigger', (rb) => delete rb.tools.push.hold.when, 'needs an approvalThreshold, a when list, or both'],
    ['4 facts-only display', (rb) => (rb.tools.push.display = 'facts'), 'VW-3'],
    ['5 pattern', (rb) => (rb.tools.push.target.pattern[1] = '(?<'), 'pattern[1] is not a valid regular expression'],
    ['5 capture groups', (rb) => (rb.tools.send_email.target.capture = '@[a-z]+$'), 'exactly one group, but it has 0'],
    ['5 steps', (rb) => (rb.tools.push.target.canonicalise = ['trim', 'trim']), 'repeats the step'],
    ['5 composite pattern', (rb) => (rb.tools.push.target.pattern = '^.+$'), 'must be a list of 2 patterns'],
    ['5 composite capture', (rb) => (rb.tools.push.target.capture = '(x)'), 'capture is not allowed on a composite'],
    ['6 op value', (rb) => (rb.tools.delete_path.hold.when[0].value = undefined), "for op 'eq'"],
    ['6 ID length', (rb) => (rb.tools.delete_path.hold.when[0].id = 'é'.repeat(33)), '66 bytes long'],
    ['7 cross-tenant', (rb) => (rb.tools.delete_path.hold.approverRole = 'x/y'), 'another tenant'],
    ['7 deadLetter on a read', (rb) => (rb.tools.export_customers.deadLetter = { role: 'sre' }), "sideEffects: 'none'"],
    ['8 planApproverRole', (rb) => delete rb.planApproverRole, 'planApproverRole is missing'],
    ['8 cap on needsPlan false', (rb) => (rb.planCaps['*'].tools.search_docs = { calls: 1 }), 'has needsPlan: false'],
    ['8 cap on forbidden tool', (rb) => (rb.planCaps['support-bot'] = { tools: { deploy_service: { calls: 1 } }, maxExpiresInSeconds: 60 }), 'forbidden to role "support-bot"'],
    ['8 cap measure without one', (rb) => (rb.planCaps['*'].tools.push.measure = 3), 'tool "push" has no measure'],
    ['8 cap unknown tool', (rb) => (rb.planCaps['*'].tools.refund = { calls: 1 }), 'has no entry in config.rulebook.tools'],
    ['8 mixed units', (rb) => (rb.rollingCaps[0].tools = ['send_email', 'write_file']), 'mixes measure units ("recipients", "bytes")'],
    ['8 rolling measure without one', (rb) => (rb.rollingCaps[0].tools = ['push']), 'tool "push" has no measure'],
    ['8 negative', (rb) => (rb.planCaps['*'].tools.push.calls = -1), 'must be a safe integer of at least 0'],
    ['8 non-integer', (rb) => (rb.tools.issue_credit.hold.approvalThreshold = 1.5), 'safe integer'],
    ['8 unsafe', (rb) => (rb.rollingCaps[1].calls = 2 ** 53), 'safe integer'],
    ['8 zero window', (rb) => (rb.rollingCaps[1].windowSeconds = 0), 'at least 1'],
    ['10 tool without entry', (rb) => delete rb.tools.search_docs, 'has no entry for "search_docs"'],
  ];
  it.each(RULES)('RB-8 rule %s is refused', (_name, mutate, fragment) => {
    refuses(mutate, fragment);
  });

  it('RB-8 shapes: wrong types are refused with the path', () => {
    refuses((rb) => (rb.tools = []), 'config.rulebook.tools must be an object, but it is an array');
    refuses((rb) => (rb.tools.push.needsPlan = 'yes'), 'needsPlan must be true or false');
    refuses((rb) => (rb.tools.push.effect = ''), 'effect must be a non-empty string');
    refuses((rb) => (rb.tools.push.sideEffects = 'maybe'), 'sideEffects must be one of');
    refuses((rb) => (rb.tools.push.hold.when = 'x'), 'hold.when must be an array');
    refuses((rb) => (rb.tools.push.target.arg = []), 'target.arg must name at least one argument');
    refuses((rb) => (rb.tools.push.target.arg = ['/repo', '/repo']), 'target.arg names /repo more than once');
    refuses((rb) => (rb.tools.push.target.each = true), 'each is not allowed on a composite');
    refuses((rb) => (rb.tools.delete_rows.target.pattern = ['^a$']), 'must be a single pattern');
    refuses((rb) => (rb.tools.update_contact.target.arg = '/fields'), 'is /fields, which is not a string or a number');
    refuses((rb) => (rb.tools.delete_rows.measure.arg = '/table'), 'is not number or integer');
    refuses((rb) => (rb.tools.delete_rows.measure.arg = '/a~2'), 'not a valid JSON Pointer');
    refuses((rb) => (rb.tools.update_contact.hold.when[0].arg = '/fields/nope'), 'does not resolve');
    refuses((rb) => (rb.tools.delete_rows.handlerTimeoutMs = 0), 'handlerTimeoutMs must be an integer from 1 to 2147483647');
    refuses((rb) => (rb.rollingCaps[0].id = 'email.daily', rb.rollingCaps[1].id = 'email.daily'), 'repeats the rolling cap ID');
    refuses((rb) => (rb.rollingCaps[0].tools = []), 'must name at least one tool');
    refuses((rb) => (rb.rollingCaps[0].tools = ['send_email', 'send_email']), 'tools[1] repeats "send_email"');
    refuses((rb) => (rb.rollingCaps[0].tools = ['refund']), 'has no entry in config.rulebook.tools');
    refuses((rb) => (rb.admission = { openPlans: 1 }), 'admission.pendingHolds must be a safe integer');
    refuses((rb) => (rb.admission = { ...admission(), perRole: { ghost: {} } }), 'admission.perRole["ghost"]');
    refuses((rb) => (rb.admission = { ...admission(), perRole: { dba: { burst: -1 } } }), 'perRole["dba"].burst');
    refuses((rb) => (rb.tools.send_email.denyIf[0].of = 'bytes'), 'is not a string');
    refuses((rb) => (rb.tools.delete_rows.denyIf[0].of = 'length', rb.tools.delete_rows.denyIf[0].arg = '/limit'), 'neither an array nor a string');
  });

  function admission() {
    return { openPlans: 1, pendingHolds: 2, perMinute: 3, burst: 4, deploymentWide: 5 };
  }

  it('RB-8 admission: limits and per-role overrides are parsed', () => {
    const rb = clone();
    rb.admission = { ...admission(), perRole: { 'ops-agent': { openPlans: 40 } } };
    expect(load(rb).rb.admission).toEqual({ ...admission(), perRole: { 'ops-agent': { openPlans: 40 } } });
  });

  it('20-RV-12 #4a: openPlans and pendingHolds, rulebook-wide or per role, are at most 50 (a person\'s admission record must fit recordBytes); the others are not capped; 50 is accepted', () => {
    const at = (n: number) => ({ ...admission(), openPlans: n, pendingHolds: n });
    const ok = clone();
    ok.admission = { ...at(50), perRole: { 'ops-agent': { openPlans: 50, pendingHolds: 50 } } };
    expect(load(ok).rb.admission.openPlans).toBe(50);
    const refuses = (admissionOf: unknown, message: string): void => {
      const rb = clone();
      rb.admission = admissionOf;
      expect(() => load(rb)).toThrow(`MCPack: config.rulebook.${message}`);
    };
    refuses(at(51), 'admission.openPlans must be an integer from 0 to 50, but it is number 51.');
    refuses({ ...admission(), pendingHolds: 51 }, 'admission.pendingHolds must be an integer from 0 to 50, but it is number 51.');
    refuses({ ...admission(), perRole: { 'ops-agent': { openPlans: 51 } } }, 'admission.perRole["ops-agent"].openPlans must be an integer from 0 to 50, but it is number 51.');
    refuses({ ...admission(), perRole: { 'ops-agent': { pendingHolds: 120 } } }, 'admission.perRole["ops-agent"].pendingHolds must be an integer from 0 to 50, but it is number 120.');
    const rate = clone();
    rate.admission = { ...admission(), perMinute: 100_000, burst: 100_000, deploymentWide: 1_000_000 };
    expect(load(rate).rb.admission.deploymentWide).toBe(1_000_000);
  });

  it('20-RV-12 #4a: at the cap, a person\'s admission record at its worst (50 open plans with the longest keys, 50 holds, 60 unused instants, the default above-cap limit) is within recordBytes with room to spare', () => {
    const key = `plan/hmac-sha512:${'k'.repeat(32)}:${'0'.repeat(128)}`;
    const at = Number.MAX_SAFE_INTEGER;
    const worst = {
      open: Array.from({ length: MAX_ADMISSION_ENTRIES }, () => ({ key, expiresAt: at, auto: false })),
      holds: Array.from({ length: MAX_ADMISSION_ENTRIES }, () => at),
      rate: { tokens: 19.999999999999996, at, dry: true },
      aboveCap: [at, at, at],
      unused: Array.from({ length: MAX_ADMISSION_ENTRIES + 10 }, () => at),
    };
    const bytes = recordBytesOf(`admission/user/hmac-sha512:${'k'.repeat(32)}:${'0'.repeat(128)}`, worst);
    expect(bytes).toBeLessThan(PERSISTED_LIMITS.recordBytes - 2_500);
  });
});

// ─── Enforce mode, schemas, targets ─────────────────────────────────────────────

describe('rulebook: enforce mode and schema checks', () => {
  it('RB-11: in enforce mode a tool without an entry is refused; { needsPlan: false } is accepted; keys required', () => {
    const rb = clone();
    delete rb.tools.write_file;
    delete rb.planCaps['*'].tools.write_file;
    expect(() => load(rb)).toThrow(
      'MCPack: config.rulebook.tools has no entry for "write_file". Every tool needs one, in watch and enforce mode; use { needsPlan: false } for a harmless tool.',
    );
    rb.tools.write_file = { needsPlan: false };
    expect(load(rb).rb.tools.write_file!.needsPlan).toBe(false);
    expect(() => load(EXAMPLE, { keys: false })).toThrow('config.keys is missing');
    // Outside enforce mode neither applies.
    expect(() => load({ ...clone(), tools: { search_docs: { needsPlan: false } }, planCaps: {}, rollingCaps: [] }, { mode: 'watch', keys: false })).not.toThrow();
  });

  it('RB-12: an ArgPath must resolve in the tool inputSchema (nested and array items too)', () => {
    const rb = clone();
    rb.tools.update_contact.hold.when[0].arg = 'fields/owner'; // a bare name: one key "fields/owner"
    expect(() => load(rb)).toThrow('is "fields/owner", which does not resolve in the inputSchema of tool "update_contact"');
    rb.tools.update_contact.hold.when[0].arg = '/fields/email';
    expect(load(rb).rb.tools.update_contact!.hold!.when[0]).toHaveProperty('arg', '/fields/email');
    rb.tools.send_email.hold.when[0].arg = '/to/0';
    expect(load(rb).rb.tools.send_email!.hold!.when[0]).toHaveProperty('arg', '/to/0');
    rb.tools.send_email.hold.when[0].arg = '/to/x';
    expect(() => load(rb)).toThrow('does not resolve');
    rb.tools.send_email.hold.when[0].arg = '';
    expect(() => load(rb)).toThrow('must be a non-empty string');
  });

  it('RB-13: each needs an array schema; of length needs an array or a string', () => {
    refuses((rb) => (rb.tools.issue_credit.target.each = true), 'target.each is true, but /account_id is not an array');
    refuses((rb) => (rb.tools.issue_credit.measure.of = 'length'), "measure.of is \"length\", but /amount_cents is not array or string");
    refuses((rb) => (rb.tools.issue_credit.denyIf = [{ id: 'x', arg: '/amount_cents', of: 'length', op: 'gt', value: 1 }]), "is 'length', but /amount_cents is neither");
    const rb = clone();
    rb.tools.delete_rows.denyIf.push({ id: 'rows.long_where', arg: '/where', of: 'length', op: 'gt', value: 1000 });
    expect(() => load(rb)).not.toThrow();
    refuses(
      (r) => (r.tools.send_email.target.arg = '/subject'),
      'target.each is true, but /subject is not an array',
    );
  });

  it('RB-14: a hold needs an approvalThreshold or when (and an effect)', () => {
    refuses((rb) => delete rb.tools.issue_credit.hold.approvalThreshold, 'hold needs an approvalThreshold, a when list, or both');
    refuses((rb) => delete rb.tools.issue_credit.effect, 'has a hold but no effect');
    const rb = clone();
    delete rb.tools.send_email.hold.approvalThreshold;
    expect(load(rb).rb.tools.send_email!.hold!.approvalThreshold).toBeUndefined();
  });

  it('RB-15: capture must have exactly one group', () => {
    refuses((rb) => (rb.tools.send_email.target.capture = '@(([a-z]+))$'), 'exactly one group, but it has 2');
    refuses((rb) => (rb.tools.send_email.target.capture = '@[a-z]+$'), 'exactly one group, but it has 0');
    const rb = clone();
    rb.tools.send_email.target.capture = '@(?:x\\.)?(?<domain>[a-z0-9.-]+)$';
    expect(() => load(rb)).not.toThrow();
    expect(groupCount('(a)(?:b)')).toBe(1);
  });

  it('RB-16: a holdable tool with an unbounded string argument gets a warning (8 KiB held-request limit)', () => {
    expect(load().warnings.filter((w) => w.includes('without maxLength'))).toEqual([]);
    const tools = TOOLS.map((t) =>
      t.name === 'push' ? { ...t, inputSchema: obj({ repo: str(), branch: str(), force: { type: 'boolean' }, note: { type: 'string' } }, ['repo', 'branch']) } : t,
    );
    const { warnings } = load(EXAMPLE, { tools });
    expect(warnings).toContain(
      'MCPack: tool "push" can be held and has a string argument without maxLength; a held call\'s canonical request must fit 8192 bytes, and a larger one is denied.',
    );
    // More than one holdable tool: one line, with the count and, past five, `and <n> more`.
    const open = obj({ note: { type: 'string' } });
    const many = (count: number): string[] => {
      const names = Array.from({ length: count }, (_, i) => `t${i + 1}`);
      const rule = { needsPlan: true, effect: 'x', hold: { approvalThreshold: 1, approverRole: 'release-manager' } };
      const rb = { ...clone(), tools: { ...clone().tools, ...Object.fromEntries(names.map((name) => [name, rule])) } };
      for (const name of names) rb.tools[name].measure = { arg: '/n', unit: 'units' };
      const added = names.map((name) => ({ name, inputSchema: obj({ n: { type: 'integer', minimum: 0 }, note: open.properties!.note }) }));
      return load(rb, { tools: [...TOOLS, ...added] }).warnings.filter((w) => w.includes('without maxLength'));
    };
    const rest = 'a string argument without maxLength';
    const advice = "; a held call's canonical request must fit 8192 bytes, and a larger one is denied.";
    expect(many(2)).toEqual([`MCPack: 2 tools can be held and have ${rest}: "t1", "t2"${advice}`]);
    expect(many(5)).toEqual([`MCPack: 5 tools can be held and have ${rest}: "t1", "t2", "t3", "t4", "t5"${advice}`]);
    expect(many(139)).toEqual([`MCPack: 139 tools can be held and have ${rest}: "t1", "t2", "t3", "t4", "t5" and 134 more${advice}`]);
    // A tool that is never held gets none.
    const quiet = TOOLS.map((t) => (t.name === 'search_docs' ? { ...t, inputSchema: obj({ query: { type: 'string' } }) } : t));
    expect(load(EXAMPLE, { tools: quiet }).warnings.some((w) => w.includes('without maxLength'))).toBe(false);
    // Deep and array strings count.
    const deep = TOOLS.map((t) =>
      t.name === 'issue_credit' ? { ...t, inputSchema: obj({ account_id: str(), amount_cents: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } }, ['account_id', 'amount_cents']) } : t,
    );
    expect(load(EXAMPLE, { tools: deep }).warnings.some((w) => w.includes('"issue_credit" can be held'))).toBe(true);
  });

  it('RB-17: composite targets — per-part patterns, no capture or each, stored as a canonical JSON array', () => {
    refuses((rb) => (rb.tools.push.target.pattern = ['^a$']), 'has 1 patterns, but arg names 2 parts');
    refuses((rb) => (rb.tools.push.target.pattern = '^.*$'), 'must be a list of 2 patterns, one per part');
    refuses((rb) => (rb.tools.push.target.capture = '(a)'), 'capture is not allowed on a composite');
    refuses((rb) => (rb.tools.push.target.each = true), 'each is not allowed on a composite');
    const { rb } = load();
    const push = rb.tools.push!.target!;
    expect(push.arg).toEqual(['/repo', '/branch']);
    // Each part full-matches its own pattern.
    expect(targetOfCall(push, { repo: ' Org/Repo ', branch: 'Feature/X' })).toEqual({
      ok: true, keys: ['["org/repo","feature/x"]'], parts: ['org/repo', 'feature/x'],
    });
    expect(targetOfCall(push, { repo: 'no-slash', branch: 'main' })).toEqual({ ok: false, reason: 'pattern' });
    expect(targetOfCall(push, { repo: 'a/b', branch: 'main!' })).toEqual({ ok: false, reason: 'pattern' });
    expect(targetOfCall(push, { repo: 'a/b' })).toEqual({ ok: false, reason: 'missing' });
    // A plan's composite target is a string[]; a joined string or the wrong count is refused.
    expect(canonicaliseTarget(push, ['A/B', 'MAIN'])).toMatchObject({ ok: true, keys: ['["a/b","main"]'] });
    expect(canonicaliseTarget(push, 'a/b,main')).toEqual({ ok: false, reason: 'parts' });
    expect(canonicaliseTarget(push, ['a/b'])).toEqual({ ok: false, reason: 'parts' });
    expect(canonicaliseTarget(push, ['a/b', { x: 1 }])).toEqual({ ok: false, reason: 'not_scalar' });
    // No separator collisions: ["a,b","c"] and ["a","b,c"] are different keys.
    const loose = { arg: ['/x', '/y'], each: false, canonicalise: [], pattern: ['^.*$', '^.*$'], sensitive: false, onVariant: 'refuse' } as const;
    const k1 = canonicaliseTarget(loose, ['a,b', 'c']);
    const k2 = canonicaliseTarget(loose, ['a', 'b,c']);
    expect(k1).toMatchObject({ ok: true, keys: ['["a,b","c"]'] });
    expect(k2).toMatchObject({ ok: true, keys: ['["a","b,c"]'] });
  });

  it('RB-18: a measure argument that is not required gets a warning', () => {
    expect(load().warnings.some((w) => w.includes('is not required'))).toBe(false);
    const rb = clone();
    rb.tools.update_contact.measure = { arg: '/fields/owner', of: 'bytes', unit: 'bytes' };
    const { warnings } = load(rb);
    expect(warnings).toContain(
      'MCPack: config.rulebook.tools["update_contact"].measure.arg /fields/owner is not required in the inputSchema of tool "update_contact"; a call without it is refused.',
    );
  });

  it('RB-19: an eq/in/matches condition on a canonicalised target argument gets a warning', () => {
    const { warnings } = load();
    const canonical = warnings.filter((w) => w.includes('sees the canonical value'));
    expect(canonical.map((w) => /\("([^"]+)"\)/.exec(w)![1])).toEqual(['rows.system_table', 'push.main', 'deploy.prod']);
    expect(canonical[2]).toBe(
      'MCPack: config.rulebook.tools["deploy_service"].hold.when[0] ("deploy.prod") compares /env, which the target canonicalises (trim, casefold); it sees the canonical value, not the value as sent.',
    );
  });

  it('RB-20: a condition value must fit the argument schema type', () => {
    refuses((rb) => (rb.tools.deploy_service.hold.when[0].value = true), 'is boolean true, which does not fit the type of /env');
    refuses((rb) => (rb.tools.issue_credit.denyIf = [{ id: 'x', arg: '/amount_cents', op: 'matches', value: '^1' }]), 'is a regular expression, but /amount_cents is not a string');
    refuses((rb) => (rb.tools.issue_credit.denyIf = [{ id: 'x', arg: '/account_id', op: 'gt', value: 1 }]), 'is a number, but /account_id is not a number');
    refuses((rb) => (rb.tools.push.hold.when[1].value = ['main', 3]), 'is number 3, which does not fit the type of /branch');
    refuses((rb) => (rb.tools.push.hold.when[0].value = 'yes'), 'does not fit the type of /force');
    refuses((rb) => (rb.tools.send_email.denyIf[0].op = 'matches', rb.tools.send_email.denyIf[0].value = 'x'), 'is not a string here');
    // An array argument is compared element by element; an untyped schema accepts any value.
    const rb = clone();
    rb.tools.send_email.denyIf.push({ id: 'email.ceo', arg: '/to', op: 'in', value: ['ceo@example.com'] });
    expect(() => load(rb)).not.toThrow();
    const untyped = TOOLS.map((t) => (t.name === 'deploy_service' ? { ...t, inputSchema: obj({ service: str(), env: {}, image: str() }) } : t));
    const rb2 = clone();
    rb2.tools.deploy_service.hold.when[0].value = 7;
    expect(() => load(rb2, { tools: untyped })).not.toThrow();
  });

  it('RB-21: planApproverRole is required; a per-role override is accepted', () => {
    refuses((rb) => delete rb.planApproverRole, 'planApproverRole is missing; a plan hold for a tool without its own hold would have no approver.');
    const { rb } = load();
    expect(planApproverFor(rb, 'ops-agent')).toBe('ops-lead');
    expect(planApproverFor(rb, 'dba')).toBe('platform-lead');
    expect(planApproverFor(rb, undefined)).toBe('platform-lead');
    refuses((r) => (r.planCaps['ops-agent'].planApproverRole = 'ghost'), 'planCaps["ops-agent"].planApproverRole');
  });

  it('FU-16: per-role aboveCapPerDay is parsed; role tables override "*" per tool and fall back to it', () => {
    const { rb } = load();
    expect(rb.planCaps['ops-agent']!.aboveCapPerDay).toBe(10);
    expect(rb.planCaps['*']!.aboveCapPerDay).toBe(3);
    expect(planCapFor(rb, 'ops-agent', 'deploy_service')).toEqual({ calls: 10 });
    expect(planCapFor(rb, 'ops-agent', 'push')).toEqual({ calls: 5 });
    expect(planCapFor(rb, 'dba', 'delete_rows')).toEqual({ calls: 5, measure: 500 });
    expect(planCapFor(rb, undefined, 'send_email')).toEqual({ calls: 3, measure: 20 });
    // A tool in neither table is always plan-held.
    expect(planCapFor(rb, 'ops-agent', 'issue_credit')).toBeUndefined();
    const noStar = clone();
    delete noStar.planCaps['*'];
    expect(planCapFor(load(noStar).rb, 'dba', 'push')).toBeUndefined();
    refuses((r) => (r.planCaps['ops-agent'].aboveCapPerDay = -1), 'aboveCapPerDay');
  });
});

// ─── Policy hash ────────────────────────────────────────────────────────────────

describe('rulebook: policy hash', () => {
  it('RB-10: the hash is stable under key order and changes on any value', () => {
    const { rb } = load();
    const hash = policyHash(rb);
    // D-19-05 (19-06): lowercase hex, as every other digest (ADR-004 decision 9); Phase 18 wrote base64url.
    expect(hash).toMatch(/^sha384:[0-9a-f]{96}$/);
    const reverse = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reverse);
      if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverse(v)]));
      }
      return value;
    };
    expect(policyHash(load(reverse(EXAMPLE)).rb)).toBe(hash);
    const changes: Array<(rb: Loose) => void> = [
      (rb) => (rb.tools.issue_credit.hold.approvalThreshold = 50_001),
      (rb) => (rb.tools.push.hold.when[1].value = ['main']),
      (rb) => (rb.planCaps['*'].maxExpiresInSeconds = 3601),
      (rb) => (rb.rollingCaps[1].calls = 7),
      (rb) => (rb.tools.delete_path.target.canonicalise = ['trim']),
      (rb) => (rb.tools.search_docs.handlerTimeoutMs = 30_001),
      (rb) => rb.rollingCaps.reverse(),
    ];
    const seen = new Set([hash]);
    for (const change of changes) {
      const rb2 = clone();
      change(rb2);
      const h = policyHash(load(rb2).rb);
      expect(seen.has(h)).toBe(false);
      seen.add(h);
    }
    // Writing a default explicitly does not change the hash.
    const explicit = clone();
    explicit.tools.push.handlerTimeoutMs = 30_000;
    explicit.planCaps['*'].aboveCapPerDay = 3;
    expect(policyHash(load(explicit).rb)).toBe(hash);
  });

  it('SL-4: the policy hash is sha384 and the lowercase hex of the canonical rulebook; no rulebook hashes null', () => {
    const { rb } = load();
    const hash = policyHash(rb);
    expect(hash).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(hash).toBe(`sha384:${createHash('sha384').update(canonicalise(rb), 'utf8').digest('hex')}`);
    expect(policyHash(null)).toBe(`sha384:${createHash('sha384').update('null').digest('hex')}`);
    expect(policyHash(null)).toMatch(/^sha384:[0-9a-f]{96}$/);
  });
});

describe('rulebook: rule IDs MCPack reserves (20-05a; contracts draft §2.1 rule 8, open item 3)', () => {
  const rename = 'rename it, for example under a prefix of your own.';

  it('RV-1: a denyIf ID under a reserved prefix, a hold.when ID equal to a bare prefix and a rolling cap ID under one are startup errors naming the field', () => {
    refuses(
      (rb) => (rb.tools.delete_rows.denyIf[0].id = 'hold.x'),
      `MCPack: config.rulebook.tools["delete_rows"].denyIf[0].id is "hold.x", which is under MCPack's reserved prefix "hold."; ${rename}`,
    );
    refuses(
      (rb) => (rb.tools.push.hold.when[0].id = 'rules'),
      `MCPack: config.rulebook.tools["push"].hold.when[0].id is "rules", which is MCPack's reserved prefix "rules"; ${rename}`,
    );
    refuses(
      (rb) => (rb.rollingCaps[0].id = 'quota.daily'),
      `MCPack: config.rulebook.rollingCaps[0].id is "quota.daily", which is under MCPack's reserved prefix "quota."; ${rename}`,
    );
    refuses(
      (rb) => (rb.tools.push.hold.when[1].id = 'record_too_large'),
      `MCPack: config.rulebook.tools["push"].hold.when[1].id is "record_too_large", which is a rule ID MCPack reserves; ${rename}`,
    );
    for (const prefix of RESERVED_RULE_PREFIXES) {
      refuses((rb) => (rb.tools.delete_rows.denyIf[0].id = prefix), 'denyIf[0].id', `reserved prefix "${prefix}"`);
      refuses((rb) => (rb.tools.delete_rows.hold.when[0].id = `${prefix}.x`), 'when[0].id', `reserved prefix "${prefix}."`);
      refuses((rb) => (rb.rollingCaps[1].id = `${prefix}.hourly`), 'rollingCaps[1].id', `reserved prefix "${prefix}."`);
    }
  });

  it('RV-2: look-alikes load: holdings.x, my.hold, callx, record_too_large.x', () => {
    const rb = clone();
    rb.tools.delete_rows.denyIf[0].id = 'holdings.x';
    rb.tools.push.hold.when[0].id = 'my.hold';
    rb.tools.push.hold.when[1].id = 'callx';
    rb.rollingCaps[0].id = 'record_too_large.x';
    const loaded = load(rb).rb;
    expect(loaded.tools.delete_rows!.denyIf[0]!.id).toBe('holdings.x');
    expect(loaded.tools.push!.hold!.when.map((c) => c.id)).toEqual(['my.hold', 'callx']);
    expect(loaded.rollingCaps[0]!.id).toBe('record_too_large.x');
  });

  it('RV-3: the check is validation only: the example rulebook\'s policy hash is what it was before it (576920b)', () => {
    expect(policyHash(load().rb)).toBe(
      'sha384:c6115067becbd420696c45f08f6f4abb7b74d6e1a33f47ac2403ad2fdf1c32efaf4fc0ccc5bd11307f216f27481a99fc',
    );
  });
});

// ─── Canonical targets and conditions ───────────────────────────────────────────

describe('rulebook: canonical targets and conditions', () => {
  it('SP-4 (canonicalisation part): spellings of one invoice give one target; steps run in the fixed order', () => {
    const target = {
      arg: '/invoice_id', each: false, sensitive: false, onVariant: 'refuse' as const,
      canonicalise: ['stripLeadingZeros', 'casefold', 'nfkc', 'trim'] as const,
      pattern: '^inv-[0-9]+$',
    };
    const key = (v: string) => canonicaliseTarget({ ...target, canonicalise: [...target.canonicalise] }, v);
    expect(key('INV-0042')).toEqual({ ok: true, keys: ['inv-42'] });
    expect(key(' inv-042 ')).toEqual({ ok: true, keys: ['inv-42'] });
    expect(key('ＩＮＶ－００４２')).toEqual({ ok: true, keys: ['inv-42'] });
    // A plan naming INV-42 accepts a call on ' inv-0042'.
    expect(key('INV-42')).toEqual(key(' inv-0042'));
    // A target that doesn't match the pattern (in full) is refused.
    expect(key('INV-42x')).toEqual({ ok: false, reason: 'pattern' });
    expect(key('x INV-42')).toEqual({ ok: false, reason: 'pattern' });
    expect(canonicaliseTarget({ ...target, canonicalise: [] }, 42)).toEqual({ ok: false, reason: 'pattern' });
    expect(canonicaliseTarget({ ...target, canonicalise: [], pattern: '^[0-9]+$' }, 42)).toEqual({ ok: true, keys: ['42'] });
    expect(canonicaliseTarget({ ...target, canonicalise: [] }, null)).toEqual({ ok: false, reason: 'not_scalar' });
    expect(canonicaliseTarget({ ...target, canonicalise: [] }, undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(canonicaliseTarget({ ...target, canonicalise: [] }, MISSING)).toEqual({ ok: false, reason: 'missing' });
    // Fixed order: casefold before digitsOnly, then stripLeadingZeros; a zero run keeps one zero.
    expect(applySteps(' A-007-000 ', ['stripLeadingZeros', 'digitsOnly', 'trim'])).toBe('7000');
    expect(applySteps('x-000', ['stripLeadingZeros'])).toBe('x-0');
    expect(applySteps('Straße', ['casefold'])).toBe('strasse');
  });

  it('GN-5: posixPath plus the pattern refuses ../ escapes; equivalent paths share one counter key', () => {
    const { rb } = load();
    const target = rb.tools.delete_path!.target!;
    expect(targetOfCall(target, { path: '/workspace/../etc/passwd' })).toEqual({ ok: false, reason: 'pattern' });
    const a = targetOfCall(target, { path: '/workspace//a/./b' });
    const b = targetOfCall(target, { path: '/workspace/a/b' });
    expect(a).toEqual({ ok: true, keys: ['/workspace/a/b'] });
    expect(a).toEqual(b);
    expect(targetOfCall(target, { path: ' /workspace/a/b/ ' })).toEqual(b);
    expect(targetOfCall(target, { path: '/workspace/' })).toEqual({ ok: false, reason: 'pattern' });
    expect(applySteps('/', ['posixPath'])).toBe('/');
  });

  it('GN-6: conditions on target parts see canonical values (env "Prod" → deploy.prod; branch " MAIN" → push.main)', () => {
    const { rb } = load();
    const deploy = rb.tools.deploy_service!;
    const prod = deploy.hold!.when[0] as NormalisedCondition;
    expect(evaluateCondition(prod, { service: 'api', env: 'Prod', image: 'registry.internal/api' }, deploy.target)).toBe(true);
    expect(evaluateCondition(prod, { service: 'api', env: ' PROD ', image: 'x' }, deploy.target)).toBe(true);
    expect(evaluateCondition(prod, { service: 'api', env: 'staging', image: 'x' }, deploy.target)).toBe(false);
    // Without the target, the raw value is compared.
    expect(evaluateCondition(prod, { env: 'Prod' })).toBe(false);
    const push = rb.tools.push!;
    const main = push.hold!.when[1]! as NormalisedCondition;
    expect(evaluateCondition(main, { repo: 'a/b', branch: ' MAIN' }, push.target)).toBe(true);
    expect(evaluateCondition(main, { repo: 'a/b', branch: 'Master' }, push.target)).toBe(true);
    expect(evaluateCondition(main, { repo: 'a/b', branch: 'dev' }, push.target)).toBe(false);
    // A non-target argument with its own canonicalise.
    const foreign = { ...(deploy.denyIf[0] as NormalisedCondition), canonicalise: ['trim', 'casefold'] as const };
    expect(evaluateCondition({ ...foreign, canonicalise: [...foreign.canonicalise] }, { image: ' REGISTRY.internal/api' })).toBe(false);
    expect(evaluateCondition(deploy.denyIf[0] as NormalisedCondition, { image: ' REGISTRY.internal/api' })).toBe(true);
  });

  it('measures are read from the arguments, never self-reported', () => {
    const { rb } = load();
    expect(readMeasure(rb.tools.delete_rows!, { table: 't', limit: 700 })).toBe(700);
    expect(readMeasure(rb.tools.delete_rows!, { table: 't' })).toBeUndefined();
    expect(readMeasure(rb.tools.delete_rows!, { table: 't', limit: 'many' })).toBeUndefined();
    expect(readMeasure(rb.tools.send_email!, { to: ['a@x.io', 'b@y.io'] })).toBe(2);
    expect(readMeasure(rb.tools.send_email!, { to: 'héllo' })).toBe(5);
    expect(readMeasure(rb.tools.send_email!, { to: 3 })).toBeUndefined();
    expect(readMeasure(rb.tools.write_file!, { path: '/workspace/a', content: 'héllo' })).toBe(6);
    expect(readMeasure(rb.tools.write_file!, { path: '/workspace/a', content: 6 })).toBeUndefined();
    expect(readMeasure(rb.tools.push!, { repo: 'a/b', branch: 'x' })).toBe(1);
  });

  it('each and capture: every element is a target, captured after canonicalise', () => {
    const { rb } = load();
    const target = rb.tools.send_email!.target!;
    expect(targetOfCall(target, { to: [' Bob@Example.COM', 'ann@ｅｘａｍｐｌｅ.org'] })).toEqual({
      ok: true, keys: ['example.com', 'example.org'],
    });
    expect(targetOfCall(target, { to: [] })).toEqual({ ok: false, reason: 'empty' }); // R1-A-13
    expect(targetOfCall(target, { to: ['no-at-sign'] })).toEqual({ ok: false, reason: 'no_capture' });
    expect(targetOfCall(target, { to: 'a@b.c' })).toEqual({ ok: false, reason: 'not_array' });
    expect(targetOfCall(target, { to: [{}] })).toEqual({ ok: false, reason: 'not_scalar' });
    expect(targetOfCall(target, { to: [`a@${'x'.repeat(254)}`] })).toEqual({ ok: false, reason: 'pattern' });
  });

  it('pointers resolve own properties and array indexes only', () => {
    const args = { a: { 'b/c': [10, 20], 'd~e': 1 }, n: null };
    expect(resolvePointer(args, '/a/b~1c/1')).toBe(20);
    expect(resolvePointer(args, '/a/d~0e')).toBe(1);
    expect(resolvePointer(args, '/a/b~1c/2')).toBe(MISSING);
    expect(resolvePointer(args, '/a/b~1c/01')).toBe(MISSING);
    expect(resolvePointer(args, '/a/toString')).toBe(MISSING);
    expect(resolvePointer(args, '/n')).toBeNull();
    expect(resolvePointer(args, '/n/x')).toBe(MISSING);
    expect(resolvePointer(args, 'a')).toBe(MISSING);
    expect(resolvePointer(args, '/a~2')).toBe(MISSING);
    expect(resolvePointer({ u: undefined }, '/u')).toBe(MISSING);
  });
});

// ─── Startup wiring ─────────────────────────────────────────────────────────────

describe('rulebook: startup (assemble)', () => {
  const backend: ToolBackend = { call: async () => ({ content: [] }) };
  const keys: KeyProvider = { name: 'test', load: async () => ({ active: { id: 'k1', key: new Uint8Array(32) }, retired: [] }) };
  const input = () => ({
    backend,
    toolDefinitions: TOOLS,
    serverInfo: { name: 'rb', version: '1.0.0' },
    store: createTestMemoryStateStore(),
  });
  const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  it('rulebook is a config key in build and wrap mode; assemble validates it and exposes the policy hash', () => {
    expect(BUILD_CONFIG_KEYS).toContain('rulebook');
    expect(WRAP_CONFIG_KEYS).toContain('rulebook');
    const warn = quiet();
    const assembled = assembleEnforcing({ roles: ROLES, keys, rulebook: EXAMPLE }, input());
    expect(assembled.rulebook!.tools.push!.sideEffects).toBe('retryable');
    expect(assembled.policyHash).toBe(policyHash(load().rb));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sees the canonical value'));
    assembled.handle.destroy();
    warn.mockRestore();
    const plain = assembleEnforcing({ roles: ROLES }, input());
    expect(plain.rulebook).toBeUndefined();
    expect(plain.policyHash).toBeUndefined();
    plain.handle.destroy();
  });

  it('19-06: a rulebook from the manifest names manifest.rulebook in every refusal', () => {
    const context = { tools: TOOLS, roles: ROLES, mode: 'enforce', keys: true, path: 'manifest.rulebook', warn: () => undefined } as const;
    expect(() => normaliseRulebook({ ...clone(), version: 2 }, context)).toThrow('MCPack: manifest.rulebook.version must be 1');
    expect(() => normaliseRulebook(clone(), { ...context, keys: false })).toThrow(
      'MCPack: manifest.rulebook is set in enforce mode, but config.keys is missing',
    );
    const capped = clone();
    capped.planCaps['*'].tools.nowhere = { calls: 1 };
    expect(() => normaliseRulebook(capped, context)).toThrow('which has no entry in manifest.rulebook.tools.');
    const rolling = clone();
    rolling.rollingCaps[0].tools = ['nowhere'];
    expect(() => normaliseRulebook(rolling, context)).toThrow('which has no entry in manifest.rulebook.tools.');
    // The default path stays config.rulebook.
    expect(() => normaliseRulebook(rolling, { ...context, path: undefined })).toThrow('which has no entry in config.rulebook.tools.');
  });

  it('config.rulebook triggers the journal requirement (D-18-36; 19-07) and the keys requirement (rule 10)', () => {
    const { store: _store, ...noStore } = input();
    expect(() => assembleEnforcing({ roles: ROLES, keys, rulebook: EXAMPLE }, noStore)).toThrow('config.journal.dir is required');
    expect(() => assembleEnforcing({ roles: ROLES, rulebook: EXAMPLE }, input())).toThrow(
      'MCPack: config.rulebook is set in enforce mode, but config.keys is missing',
    );
  });

  it('VW-3 (startup part): a facts-only display for a tool with a target is refused at startup', () => {
    const rb = clone();
    rb.tools.issue_credit.display = 'facts';
    expect(() => assembleEnforcing({ roles: ROLES, keys, rulebook: rb }, input())).toThrow(
      /config\.rulebook\.tools\["issue_credit"\] has the unknown key "display".*always shown to the approver in full.*VW-3/,
    );
  });

  it('AP-15 (startup part): a rulebook naming a cross-tenant approver role is refused at startup', () => {
    const rb = clone();
    rb.tools.issue_credit.hold.approverRole = 'other-tenant/finance-approver';
    expect(() => assembleEnforcing({ roles: ROLES, keys, rulebook: rb }, input())).toThrow(
      'MCPack: config.rulebook.tools["issue_credit"].hold.approverRole names "other-tenant/finance-approver", a role in another tenant. Cross-tenant approver roles are out of scope for v2.0 (AP-15).',
    );
  });

  it('with allowAll no role is known, so a rulebook naming roles is refused', () => {
    expect(() => assembleEnforcing({ allowAll: true, keys, rulebook: EXAMPLE }, input())).toThrow('which is not a role in config.roles');
  });
});

// ─── Review round 1 (R1-A) ──────────────────────────────────────────────────────

describe('rulebook: review round 1 (R1-A)', () => {
  it('R1-A-6: a string over 4 KiB is never tested by a rulebook regex; a target over it is refused, a condition on it matches', () => {
    const { rb } = load();
    const del = rb.tools.delete_rows!;
    // The review's quadratic case: '\\s+$' on 40,000 spaces took ~0.4 s; now it isn't run, and the condition fails closed.
    const spaces = `${' '.repeat(40_000)}x`;
    const system = del.denyIf[0] as NormalisedCondition;
    expect(evaluateCondition({ ...system, arg: '/where', value: '\\s+$' }, { table: 't', limit: 1, where: spaces })).toBe(true);
    expect(evaluateCondition(del.hold!.when[1] as NormalisedCondition, { table: 't', limit: 1, where: spaces })).toBe(true);
    expect(evaluateCondition(system, { table: 'u'.repeat(4097), limit: 1 })).toBe(true);
    expect(evaluateCondition({ ...system, op: 'notMatches' }, { table: 'u'.repeat(4097), limit: 1 })).toBe(true);
    // At the limit (4,096 UTF-8 bytes) the regex still decides; one byte over, it doesn't.
    expect(evaluateCondition(system, { table: 'u'.repeat(4096), limit: 1 })).toBe(false);
    expect(evaluateCondition(system, { table: 'é'.repeat(2048), limit: 1 })).toBe(false);
    expect(evaluateCondition(system, { table: `${'é'.repeat(2048)}u`, limit: 1 })).toBe(true);
    // Targets: the canonical value is checked before capture and pattern.
    const path = rb.tools.delete_path!.target!;
    expect(targetOfCall(path, { path: `/workspace/${'a'.repeat(4096 - 11)}` })).toMatchObject({ ok: true });
    expect(targetOfCall(path, { path: `/workspace/${'a'.repeat(4096 - 10)}` })).toEqual({ ok: false, reason: 'too_long' });
    expect(targetOfCall(rb.tools.send_email!.target!, { to: ['a@example.com', `${'b'.repeat(4096)}@example.com`] })).toEqual({ ok: false, reason: 'too_long' });
    expect(targetOfCall(rb.tools.push!.target!, { repo: 'a/b', branch: 'x'.repeat(4097) })).toEqual({ ok: false, reason: 'too_long' });
  });

  it('R1-A-9: forbiddenFor applies to the listed role and to every role that inherits from it, directly or not', () => {
    const roles: RoleConfig = {
      ...ROLES,
      'support-lead': { inherits: ['support-bot'], tools: [] },
      'support-head': { inherits: ['support-lead', 'sre'], tools: [] },
      'legacy-support': ['support-bot', 'search_docs'],
      'loop-a': { inherits: ['loop-b'], tools: [] },
      'loop-b': { inherits: ['loop-a'], tools: [] },
    };
    const { rb } = load(EXAMPLE, { roles });
    expect(rb.tools.deploy_service!.forbiddenFor).toEqual(['support-bot', 'legacy-support', 'support-head', 'support-lead']);
    expect(rb.tools.push!.forbiddenFor).toEqual([]);
    // A role that inherits a forbidden role can't have a plan cap for the tool either.
    const capped = clone();
    capped.planCaps['support-lead'] = { tools: { deploy_service: { calls: 1 } }, maxExpiresInSeconds: 60 };
    expect(() => load(capped, { roles })).toThrow('names "deploy_service", which is forbidden to role "support-lead".');
    // The role list is part of the policy: a new inheriting role changes the hash.
    expect(policyHash(rb)).not.toBe(policyHash(load(EXAMPLE, { roles: { ...roles, 'support-new': { inherits: ['support-bot'], tools: [] } } }).rb));
  });

  it('R1-A-3: onVariant defaults to refuse, accepts forward, and is part of the policy hash (D-18-38)', () => {
    const { rb } = load();
    expect(rb.tools.issue_credit!.target!.onVariant).toBe('refuse');
    expect(rb.tools.push!.target!.onVariant).toBe('refuse');
    const fwd = clone();
    fwd.tools.send_email.target.onVariant = 'forward';
    fwd.tools.push.target.onVariant = 'forward';
    expect(load(fwd).rb.tools.send_email!.target!.onVariant).toBe('forward');
    expect(policyHash(load(fwd).rb)).not.toBe(policyHash(rb));
    const explicit = clone();
    explicit.tools.push.target.onVariant = 'refuse';
    expect(policyHash(load(explicit).rb)).toBe(policyHash(rb));
    refuses((r) => (r.tools.push.target.onVariant = 'warn'), 'tools["push"].target.onVariant must be one of "refuse", "forward"');
  });

  it('R1-A-3: forwardTarget compares the whole value as sent with its canonical form; refuse, or forward the canonical value', () => {
    const { rb } = load();
    const credit = rb.tools.issue_credit!.target!;
    expect(forwardTarget(credit, { account_id: 'acct_abcdefgh', amount_cents: 1 })).toEqual({ ok: true, args: { account_id: 'acct_abcdefgh', amount_cents: 1 } });
    // The review's case: a case-sensitive ID in another case points at another object upstream.
    expect(forwardTarget(credit, { account_id: 'ACCT_ABCDEFGH', amount_cents: 1 })).toEqual({ ok: false });
    expect(forwardTarget(credit, { account_id: ' acct_abcdefgh', amount_cents: 1 })).toEqual({ ok: false });
    const fwd = { ...credit, onVariant: 'forward' as const };
    const sent = { account_id: ' ACCT_abcdefgh ', amount_cents: 1 };
    expect(forwardTarget(fwd, sent)).toEqual({ ok: true, args: { account_id: 'acct_abcdefgh', amount_cents: 1 } });
    expect(sent.account_id).toBe(' ACCT_abcdefgh ');
    // Full-width look-alike paths: nfkc + posixPath.
    const path = { ...rb.tools.delete_path!.target!, canonicalise: ['nfkc', 'posixPath'] as const };
    const wide = { path: '/\uFF57\uFF4F\uFF52\uFF4B\uFF53\uFF50\uFF41\uFF43\uFF45/x' };
    expect(forwardTarget({ ...path, canonicalise: [...path.canonicalise] }, wide)).toEqual({ ok: false });
    expect(forwardTarget({ ...path, canonicalise: [...path.canonicalise], onVariant: 'forward' }, wide)).toEqual({ ok: true, args: { path: '/workspace/x' } });
    // each: every element; with capture the whole element is compared and forwarded, not the captured part.
    const email = rb.tools.send_email!.target!;
    expect(forwardTarget(email, { to: ['x1@example.com', 'X2@Example.com'] })).toEqual({ ok: false });
    expect(forwardTarget({ ...email, onVariant: 'forward' }, { to: ['x1@example.com', ' X2@Example.com'], subject: 's' })).toEqual({
      ok: true, args: { to: ['x1@example.com', 'x2@example.com'], subject: 's' },
    });
    // Composite: each part; nested pointers keep null-prototype copies.
    const push = { ...rb.tools.push!.target!, onVariant: 'forward' as const };
    expect(forwardTarget(push, { repo: 'Org/Repo', branch: 'main', force: true })).toEqual({ ok: true, args: { repo: 'org/repo', branch: 'main', force: true } });
    expect(forwardTarget(rb.tools.push!.target!, { repo: 'org/repo', branch: ' main' })).toEqual({ ok: false });
    const nested = { arg: '/fields/email', each: false, canonicalise: ['casefold'], pattern: '^.+$', sensitive: false, onVariant: 'forward' } as const;
    const out = forwardTarget({ ...nested, canonicalise: [...nested.canonicalise] }, { id: 'c', fields: { email: 'A@B', owner: 'o' } });
    expect(out).toEqual({ ok: true, args: { id: 'c', fields: { email: 'a@b', owner: 'o' } } });
    expect(out.ok && Object.getPrototypeOf(out.args.fields)).toBeNull();
    // A target under an array element is replaced in a copy of that array.
    const first = { arg: '/rows/0/id', each: false, canonicalise: ['trim'], pattern: '^.+$', sensitive: false, onVariant: 'forward' } as const;
    const rows = { rows: [{ id: ' r1 ', n: 1 }, { id: ' r2 ' }] };
    expect(forwardTarget({ ...first, canonicalise: [...first.canonicalise] }, rows)).toEqual({ ok: true, args: { rows: [{ id: 'r1', n: 1 }, { id: ' r2 ' }] } });
    expect(rows.rows[0]!.id).toBe(' r1 ');
    // A number whose canonical text differs is refused even with forward; one that doesn't is kept as a number.
    const digits = { arg: '/n', each: false, canonicalise: ['digitsOnly'], pattern: '^[0-9]+$', sensitive: false, onVariant: 'forward' } as const;
    expect(forwardTarget({ ...digits, canonicalise: [...digits.canonicalise] }, { n: -5 })).toEqual({ ok: false });
    expect(forwardTarget({ ...digits, canonicalise: [...digits.canonicalise] }, { n: 42 })).toEqual({ ok: true, args: { n: 42 } });
    // Missing, non-scalar or a non-array each value: left for targetOfCall to refuse.
    expect(forwardTarget(credit, { amount_cents: 1 })).toEqual({ ok: true, args: { amount_cents: 1 } });
    expect(forwardTarget(credit, { account_id: { x: 1 } })).toEqual({ ok: true, args: { account_id: { x: 1 } } });
    expect(forwardTarget(email, { to: 'a@b' })).toEqual({ ok: true, args: { to: 'a@b' } });
    // An each array over the element cap is not canonicalised at all; targetOfCall refuses it.
    const many = { to: Array.from({ length: MAX_TARGET_ELEMENTS + 1 }, () => 'A@B.C') };
    expect(forwardTarget({ ...email, onVariant: 'forward' }, many)).toEqual({ ok: true, args: many });
    expect(forwardTarget(email, { to: [] })).toEqual({ ok: true, args: { to: [] } });
  });

  it('R1-A-4: capture must match the whole canonical value, like pattern, so comma-joined recipients are refused (review PoC)', () => {
    const joined = { to: ['x1@outside.net, x2@example.com'] };
    // The draft's search-style capture now has to match from the start: it captures nothing.
    const draft = clone();
    draft.tools.send_email.target.capture = '@([a-z0-9.-]+)$';
    expect(targetOfCall(load(draft).rb.tools.send_email!.target!, joined)).toEqual({ ok: false, reason: 'no_capture' });
    expect(targetOfCall(load(draft).rb.tools.send_email!.target!, { to: ['x2@example.com'] })).toEqual({ ok: false, reason: 'no_capture' });
    // A whole-value capture names the local part too.
    const target = load().rb.tools.send_email!.target!;
    expect(targetOfCall(target, joined)).toEqual({ ok: false, reason: 'no_capture' });
    expect(targetOfCall(target, { to: ['x2@example.com', 'x3@partner.org'] })).toEqual({ ok: true, keys: ['example.com', 'partner.org'] });
    expect(targetOfCall(target, { to: ['x2@example.com x'] })).toEqual({ ok: false, reason: 'no_capture' });
    // A plan can still name a domain as '@example.com'.
    expect(canonicaliseTarget({ ...target, each: false }, '@Example.com')).toEqual({ ok: true, keys: ['example.com'] });
  });

  it('R1-A-8: handlerTimeoutMs is at most 2^31 − 1 ms (setTimeout fires at once above it)', () => {
    refuses((rb) => (rb.tools.push.handlerTimeoutMs = 2 ** 31), 'tools["push"].handlerTimeoutMs', 'from 1 to 2147483647');
    refuses((rb) => (rb.tools.push.handlerTimeoutMs = Number.MAX_SAFE_INTEGER), 'from 1 to 2147483647');
    const rb = clone();
    rb.tools.push.handlerTimeoutMs = 2 ** 31 - 1;
    expect(load(rb).rb.tools.push!.handlerTimeoutMs).toBe(2_147_483_647);
  });

  it('R1-A-2: anyOf / oneOf argument types resolve to a type set, so a condition must fit it (D-18-40)', () => {
    const nullable = (where: unknown) => TOOLS.map((t) => (t.name === 'delete_rows' ? { ...t, inputSchema: obj({ table: str(), limit: { type: 'integer', minimum: 0 }, where }, ['table', 'limit']) } : t));
    const optional = nullable({ anyOf: [str(), { type: 'null' }] });
    // The draft's delete_rows conditions fit a string-or-null where.
    expect(() => load(EXAMPLE, { tools: optional })).not.toThrow();
    expect(() => load(EXAMPLE, { tools: nullable({ oneOf: [str(), { type: 'null' }] }) })).not.toThrow();
    const gt = clone();
    gt.tools.delete_rows.hold.when[1] = { id: 'rows.big_where', arg: '/where', op: 'gt', value: 3 };
    for (const where of [{ anyOf: [str(), { type: 'null' }] }, { oneOf: [{ type: ['string', 'null'] }, { type: 'boolean' }] }]) {
      expect(() => load(gt, { tools: nullable(where) })).toThrow('is a number, but /where is not a number here');
    }
    // A branch without a type leaves the set unknown, as before: any value is accepted, and the condition fails closed at run time.
    expect(() => load(gt, { tools: nullable({ anyOf: [str(), {}] }) })).not.toThrow();
  });

  it('R1-A-1: a measure is a non-negative safe integer; validation warns when the schema allows a negative one', () => {
    const { rb, warnings } = load();
    const del = rb.tools.delete_rows!;
    for (const bad of [-1, -0.5, 1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(readMeasure(del, { table: 't', limit: bad }), String(bad)).toBeUndefined();
    }
    expect(readMeasure(del, { table: 't', limit: 0 })).toBe(0);
    expect(readMeasure(del, { table: 't', limit: Number.MAX_SAFE_INTEGER })).toBe(Number.MAX_SAFE_INTEGER);
    // The draft's delete_rows and issue_credit declare no minimum: both get the warning; length and bytes never do.
    const negative = warnings.filter((w) => w.includes('negative'));
    expect(negative).toEqual([
      'MCPack: config.rulebook.tools["delete_rows"].measure.arg /limit has no minimum of 0 or more in the inputSchema of tool "delete_rows"; a call with a negative measure is refused.',
      'MCPack: config.rulebook.tools["issue_credit"].measure.arg /amount_cents has no minimum of 0 or more in the inputSchema of tool "issue_credit"; a call with a negative measure is refused.',
    ]);
    const bounded = TOOLS.map((t) =>
      t.name === 'delete_rows' ? { ...t, inputSchema: obj({ table: str(), limit: { type: 'integer', minimum: 0 }, where: str() }, ['table', 'limit']) }
        : t.name === 'issue_credit' ? { ...t, inputSchema: obj({ account_id: str(), amount_cents: { type: 'integer', exclusiveMinimum: 0 } }, ['account_id', 'amount_cents']) }
          : t,
    );
    expect(load(EXAMPLE, { tools: bounded }).warnings.filter((w) => w.includes('negative'))).toEqual([]);
    const loose = TOOLS.map((t) => (t.name === 'delete_rows' ? { ...t, inputSchema: obj({ table: str(), limit: { type: 'integer', minimum: -5 }, where: str() }, ['table', 'limit']) } : t));
    expect(load(EXAMPLE, { tools: loose }).warnings.filter((w) => w.includes('negative'))).toHaveLength(2);
  });
});

// ─── Review round 1, batch C (R1-C) ─────────────────────────────────────────────

describe('review round 1 (R1-C)', () => {
  it('R1-C-9: a measured needsPlan tool whose cap has no measure warns at load, in "*" or a role table: such plans are always held', () => {
    const held = (warnings: string[]) => warnings.filter((w) => w.includes('always held'));
    // The example: every measured tool's cap has a measure; push and deploy_service are calls-only but unmeasured.
    expect(held(load().warnings)).toEqual([]);
    const star = clone();
    star.planCaps['*'].tools.delete_rows = { calls: 5 };
    expect(held(load(star).warnings)).toEqual([
      'MCPack: config.rulebook.planCaps["*"].tools["delete_rows"] has no measure, but tool "delete_rows" has one; ' +
        'every plan naming it under this table is always held for approval (plan.no_measure_cap).',
    ]);
    const role = clone();
    role.planCaps['ops-agent'].tools.delete_rows = { calls: 20 };
    expect(held(load(role).warnings)).toEqual([
      'MCPack: config.rulebook.planCaps["ops-agent"].tools["delete_rows"] has no measure, but tool "delete_rows" has one; ' +
        'every plan naming it under this table is always held for approval (plan.no_measure_cap).',
    ]);
  });

  it('R1-C-10: at most MAX_ROLLING_CAPS_PER_TOOL rolling caps may name one tool; more is refused at load', () => {
    const caps = (n: number, tools: string[]) => Array.from({ length: n }, (_, j) => ({ id: `c${j}`, tools, windowSeconds: 60 + j, calls: 10 }));
    const at = clone();
    at.rollingCaps = caps(MAX_ROLLING_CAPS_PER_TOOL, ['send_email', 'push']);
    expect(load(at).rb.rollingCaps).toHaveLength(MAX_ROLLING_CAPS_PER_TOOL);
    refuses(
      (rb) => (rb.rollingCaps = [...caps(MAX_ROLLING_CAPS_PER_TOOL, ['push']), { id: 'extra', tools: ['send_email', 'push'], windowSeconds: 60, calls: 1 }]),
      `config.rulebook.rollingCaps[${MAX_ROLLING_CAPS_PER_TOOL}].tools[1] names "push" in a rolling cap again; ` +
        `at most ${MAX_ROLLING_CAPS_PER_TOOL} rolling caps may name one tool.`,
    );
  });
});
