/**
 * The guards of the gateway live run (test/harness/gateway-live/guards.mjs), and its command's refusals. The run itself
 * needs Docker; `run.sh --stand-in` is how it is checked (docs/gateway-live-run.md).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MAX_OBJECTS,
  checkKeys,
  checkProject,
  checkRemoteCall,
  checkStripeKey,
  createBudget,
  createScanner,
  shapeProblem,
} from './harness/gateway-live/guards.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

describe('the live run refuses before it acts', () => {
  it('runs only with a test-mode Stripe key, and never repeats the key', () => {
    for (const key of ['sk_test_abc123', 'rk_test_abc123']) expect(() => checkStripeKey(key)).not.toThrow();
    for (const key of ['sk_live_abc123', 'rk_live_abc123', 'pk_test_abc123', 'sk_test_', ' sk_test_abc', 'sk_test_abc def', 'sk_org_test_abc']) {
      expect(() => checkStripeKey(key), key).toThrow(/test-mode/);
      try {
        checkStripeKey(key);
      } catch (error) {
        expect((error as Error).message).not.toContain(key.trim().slice(8) || 'nothing to leak');
      }
    }
  });

  it('takes each key only from its own file, and never repeats it', () => {
    const [stripe, linear] = ['sk_test_stripevalue', 'lin_api_linearvalue'];
    expect(() => checkKeys(stripe, linear)).not.toThrow();
    for (const [first, second, why] of [
      [linear, stripe, /the Stripe key is not a test-mode key/],
      [stripe, stripe, /hold the same key/],
      [linear, linear, /hold the same key/],
      ['sk_live_stripevalue', linear, /Stripe key file holds a live Stripe key/],
      [stripe, 'sk_live_otherlive', /Linear key file holds a live Stripe key/],
      [stripe, 'rk_org_live_otherlive', /Linear key file holds a live Stripe key/],
      [stripe, 'sk_test_othertest', /Linear key file has no Linear key/],
    ] as const) {
      let said = '';
      try {
        checkKeys(first, second);
      } catch (error) {
        said = (error as Error).message;
      }
      expect(said).toMatch(why);
      expect(said).toContain('Nothing was sent.');
      for (const key of [first, second]) expect(said).not.toContain(key.slice(-9));
    }
  });

  const project = (name: string, teams = ['t1'], id = 'p1') => ({ id, name, teams: { nodes: teams.map((team) => ({ id: team })) } });

  it('works only in the one project of that name, with one team', () => {
    expect(checkProject('W', 'sample project', [project('SAMPLE Project')])).toEqual({ projectId: 'p1', teamId: 't1', project: 'SAMPLE Project' });
    expect(() => checkProject('W', 'sample', [])).toThrow(/"W" has no project named "sample".*Nothing was made/);
    expect(() => checkProject('W', 'sample', [project('other')])).toThrow(/no project/);
    expect(() => checkProject('W', 'sample', [project('sample'), project('Sample', ['t1'], 'p2')])).toThrow(/2 projects named/);
    expect(() => checkProject('W', 'sample', [project('sample', [])])).toThrow(/no team/);
    expect(() => checkProject('W', 'sample', [project('sample', ['t1', 't2'])])).toThrow(/more than one team/);
  });

  it('makes at most five objects of each kind', () => {
    const budget = createBudget();
    for (let made = 0; made < MAX_OBJECTS; made++) budget.take('linear');
    expect(() => budget.take('linear')).toThrow(/at most 5 linear/);
    expect(() => budget.take('stripe')).not.toThrow();
    expect(budget.used).toEqual({ linear: 5, stripe: 1 });
  });

  const linear = { projectId: 'aaaa-1111', teamId: 'bbbb-2222', name: 'MCPack live run 2026-01-01' };
  const view = { type: 'Project', projectId: linear.projectId };
  const issue = { title: `${linear.name} x`, description: 'd', project: { id: linear.projectId }, team: { id: linear.teamId } };

  it('never calls what deletes or changes something', () => {
    expect(() => checkRemoteCall('stripe.stripe_api_read', { stripe_api_operation_id: 'GetCustomers' })).not.toThrow();
    expect(() => checkRemoteCall('stripe.stripe_api_search', { intent: 'list', resource: 'customer' })).not.toThrow();
    expect(() => checkRemoteCall('stripe.stripe_api_write', { stripe_api_operation_id: 'PostCustomers' })).not.toThrow();
    for (const [tool, args] of [
      ['stripe.stripe_api_write', { stripe_api_operation_id: 'DeleteCustomersCustomer' }],
      ['stripe.stripe_api_write', { stripe_api_operation_id: 'PostRefunds' }],
      ['stripe.stripe_api_read', { stripe_api_operation_id: 'PostCustomers' }],
      ['stripe.send_money', {}],
    ] as const) {
      expect(() => checkRemoteCall(tool, args, linear), tool).toThrow(/never calls/);
    }
  });

  it('for Linear, lists and creates only in the one project', () => {
    expect(() => checkRemoteCall('linear.ListIssues', { view }, linear)).not.toThrow();
    expect(() => checkRemoteCall('linear.ListIssues', { view, limit: 50 }, linear)).not.toThrow();
    expect(() => checkRemoteCall('linear.CreateIssue', issue, linear)).not.toThrow();
    // Without the set-up's project, nothing at all.
    expect(() => checkRemoteCall('linear.ListIssues', { view })).toThrow(/never calls/);
    expect(() => checkRemoteCall('linear.CreateIssue', issue)).toThrow(/never calls/);
    const lists: Record<string, unknown>[] = [
      {},
      { view: { type: 'All' } },
      { view: { type: 'Team', teamId: linear.teamId, facet: 'all' } },
      { view: { type: 'Project', projectId: 'cccc-3333' } },
      { view: { type: 'Project', projectId: linear.projectId.toUpperCase() } },
      { view: { ...view, extra: 1 } },
      { view, filter: {} },
      { view, select: {} },
      { view, archiveMode: 'All' },
      { view, limit: 1000 },
    ];
    for (const args of lists) expect(() => checkRemoteCall('linear.ListIssues', args, linear), JSON.stringify(args)).toThrow(/never calls/);
    const { project: _project, ...noProject } = issue;
    const creates: Record<string, unknown>[] = [
      noProject,
      { ...issue, project: { id: 'cccc-3333' } },
      { ...issue, project: { id: linear.projectId.toUpperCase() } },
      { ...issue, project: { id: `https://linear.app/w/project/${linear.projectId}` } },
      { ...issue, project: { name: 'sample' } },
      { ...issue, project: linear.projectId },
      { ...issue, project: { id: linear.projectId, name: 'sample' } },
      { ...issue, team: { id: 'cccc-3333' } },
      { ...issue, team: { key: 'ABC' } },
      { ...issue, parent: { id: 'x' } },
      { ...issue, template: { id: 'x' } },
      { ...issue, labels: [] },
      { ...issue, id: 'x' },
      { ...issue, title: 'another title' },
      { ...issue, description: null },
    ];
    for (const args of creates) expect(() => checkRemoteCall('linear.CreateIssue', args, linear), JSON.stringify(args)).toThrow(/never calls/);
    for (const tool of ['linear.ListTeams', 'linear.UpdateIssue', 'linear.DeleteIssue', 'linear.CreateProject', 'linear.RunAutomation', 'linear.list_issues']) {
      expect(() => checkRemoteCall(tool, {}, linear), tool).toThrow(/never calls/);
    }
  });

  it('finds a key in anything written, replaces it and remembers', () => {
    const scanner = createScanner(['sk_test_secretvalue', 'lin_api_othervalue']);
    expect(scanner.clean('all good')).toBe('all good');
    expect(scanner.found).toBe(false);
    expect(scanner.has(Buffer.from('x lin_api_othervalue y'))).toBe(true);
    expect(scanner.clean('a sk_test_secretvalue b sk_test_secretvalue')).toBe('a <KEY> b <KEY>');
    expect(scanner.found).toBe(true);
  });

  it('says why arguments do not fit a schema', () => {
    const schema = { properties: { a: {}, b: {} }, required: ['a'] };
    expect(shapeProblem(schema, { a: 1 })).toBeUndefined();
    expect(shapeProblem(schema, { b: 1 })).toContain('missing [a]');
    expect(shapeProblem(schema, { a: 1, c: 2 })).toContain('unknown arguments [c]');
  });

  it('looks inside nested objects', () => {
    const id = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
    const nested = {
      properties: {
        team: { anyOf: [id, { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] }] },
        view: { oneOf: [{ type: 'object', properties: { type: { const: 'Project' }, projectId: { type: 'string' } }, required: ['type', 'projectId'] }] },
        note: { type: ['string', 'null'] },
      },
    };
    expect(shapeProblem(nested, { team: { id: 'x' }, view: { type: 'Project', projectId: 'p' }, note: null })).toBeUndefined();
    expect(shapeProblem(nested, { team: 'x' })).toContain('arguments.team fits no branch');
    expect(shapeProblem(nested, { team: { name: 'x' } })).toContain('unknown arguments [name]');
    expect(shapeProblem(nested, { view: { type: 'All', projectId: 'p' } })).toContain('must be "Project"');
    expect(shapeProblem(nested, { view: { type: 'Project' } })).toContain('missing [projectId]');
    expect(shapeProblem(nested, { note: 1 })).toContain('must be string or null');
  });
});

describe('run.sh and the page', () => {
  const run = (...args: string[]) => spawnSync('bash', [join(root, 'test/harness/gateway-live/run.sh'), ...args], { encoding: 'utf8' });

  it('refuses a command without both key files, or keys or a fault mixed with --stand-in', () => {
    for (const args of [[], ['--stripe-key', 'nowhere'], ['--stand-in', '--stripe-key', 'x'], ['--stripe-key', 'a', '--linear-key', 'b'], ['--unknown'],
      // Real keys without a project, and a project with the stand-ins.
      ['--stripe-key', 'package.json', '--linear-key', 'package.json'], ['--stand-in', '--linear-project', 'x']]) {
      const done = run(...args);
      expect(done.status, args.join(' ')).toBe(2);
      expect(done.stderr).toContain('usage:');
    }
  });

  it('runs the image at a pinned digest and hashed Python packages', () => {
    expect(read('test/harness/gateway-live/Dockerfile')).toMatch(/^FROM node:22\.\d+\.\d+-bookworm-slim@sha256:[0-9a-f]{64}$/m);
    expect(read('test/harness/gateway-live/Dockerfile')).toContain('--require-hashes');
  });

  it('names every fault the run can plant on the page, which the nav lists', () => {
    const faults = read('test/harness/gateway-live/run.mjs').match(/const FAULTS = \[(.*)\];/)![1]!.match(/[a-z-]+/g)!;
    const page = read('docs/gateway-live-run.md');
    for (const fault of faults) expect(page, fault).toContain(`\`${fault}\``);
    expect(read('mkdocs.yml')).toContain('gateway-live-run.md');
  });
});
