/**
 * The contracts page against the code and the history (plan 21A-27b).
 *
 * `test/contracts.test.ts` compares the page's marked blocks with `src/`. This file checks what a block can't:
 * - every Phase 21A breaking change (B-21A-1 to B-21A-37) has a row in Appendix B of the history and an anchor that
 *   still exists in the code or the docs it names, so a row can't outlive the thing it describes;
 * - the exported names, the configuration's member names, the check IDs, the fixed texts and the rule IDs the page
 *   states are the ones `src/` exports and writes;
 * - the same names are on the page, so a rename or removal in code fails here until the page says so too.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { CONFIG_MODE_REFUSAL } from '../src/enforce/config.js';
import { CHECK_IDS } from '../src/enforce/check.js';
import { ENFORCE_CHECK_EXIT } from '../src/enforce/cli.js';
import { WATCH_LISTENER_LINE, WATCH_LISTENER_MESSAGE } from '../src/approver/listener.js';
import { RELAY_LIMITS } from '../src/meta/relay.js';
import { UNAVAILABLE_TEXT } from '../src/pipeline/refusals.js';
import * as conformance from '../src/conformance/index.js';

const root = resolve(import.meta.dirname, '..');
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8');

const PAGE = read('docs/contracts.md');
const RULES = read('docs/evidence-rules.md');
const HISTORY = read('.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-HISTORY.md');
const INDEX = read('src/index.ts');

/** One row per Phase 21A breaking change: its anchor in code or docs, and a phrase the page holds when it states it. */
interface Row {
  readonly id: number;
  readonly file: string;
  readonly anchor: string;
  /** A phrase on docs/contracts.md; absent where the item is operator-level (docs/enforce-mode.md and the like). */
  readonly page?: string;
}

const ROWS: readonly Row[] = [
  { id: 1, file: 'src/enforce/report.ts', anchor: "doesn't fall back to watch mode", page: 'never falls back to watch mode' },
  { id: 2, file: 'src/enforce/config.ts', anchor: 'config.mode is gone in 2.0', page: 'config.mode is gone in 2.0' },
  { id: 3, file: 'src/types.ts', anchor: 'readonly launcher: {', page: '`launcher`' },
  { id: 4, file: 'src/enforce/checks/developer-approver.ts', anchor: 'same-user convenience', page: '`developer_approver`' },
  { id: 5, file: 'src/journal/format.ts', anchor: 'WRITER_KEYS_V0', page: 'enforcement { checked, failed }' },
  { id: 6, file: 'src/manifest/fingerprint.ts', anchor: 'fingerprint: 2,', page: '`fingerprint: 2`' },
  { id: 7, file: 'src/proxy.ts', anchor: 'after the check and before the upstream starts' },
  { id: 8, file: 'src/meta/relay.ts', anchor: 'RELAY_LIMITS', page: 'The progress relay' },
  { id: 9, file: 'src/meta/result.ts', anchor: 'HOST_ACTION_META_NAMES', page: 'host-action keys' },
  { id: 10, file: 'src/holds/hold-store.ts', anchor: 'fittingArgHash', page: 'One form for a held call' },
  { id: 11, file: 'src/holds/admit.ts', anchor: 'hold.approvers_incompatible', page: '`hold.approvers_incompatible`' },
  { id: 12, file: 'src/evidence/buffer.ts', anchor: 'evidence_unavailable:', page: 'The refusal names its cause at the commit' },
  { id: 13, file: 'src/approvals/rule-ar.ts', anchor: "| 'watch_mode'", page: "reason: 'watch_mode'" },
  { id: 14, file: 'src/metrics.ts', anchor: 'readonly wouldHold: number', page: '`decisions.wouldDeny`' },
  { id: 15, file: 'src/identity/static.ts', anchor: 'the static principal is never run over HTTP, in any mode' },
  { id: 16, file: 'src/approver/listener.ts', anchor: 'APPROVER_SOCKET_UNDER_TMPDIR' },
  { id: 17, file: 'src/journal/format.ts', anchor: "['torn_tail', 'accepted_truncation']", page: 'no longer carries `gapCount`' },
  { id: 18, file: 'src/plans/plan-store.ts', anchor: 'plan.engine_deny', page: 'with the engine\'s rule IDs kept' },
  { id: 19, file: 'src/proxy.ts', anchor: 'secretFiles' },
  { id: 20, file: 'src/evidence/buffer.ts', anchor: 'isFencedBatch', page: 'Queued ordinary batches are fenced under the lock' },
  { id: 21, file: 'src/state/records.ts', anchor: 'export function fitRecord', page: 'Fitting a record' },
  { id: 22, file: 'examples/e2e/run.ts', anchor: 'watch' },
  { id: 23, file: 'src/serve.ts', anchor: '1 to 64 UTF-8 bytes', page: '/^[A-Za-z0-9_-]{1,64}$/' },
  { id: 24, file: 'src/pipeline/stages.ts', anchor: 'parseSent', page: 'Every forwarded call carries its arguments as sent' },
  { id: 25, file: 'src/enforce/checks/upstream.ts', anchor: 'upstreamCode', page: '`upstreamCode`' },
  { id: 26, file: 'src/enforce/node-options.ts', anchor: 'export' },
  { id: 27, file: 'src/enforce/sudo/defaults.ts', anchor: 'env_keep' },
  { id: 28, file: 'src/holds/admit.ts', anchor: 'hold.too_many_rules', page: '`hold.too_many_rules`' },
  { id: 29, file: 'src/holds/hold-store.ts', anchor: 'hold.legacy', page: '`hold.legacy`' },
  { id: 30, file: 'src/manifest/fingerprint.ts', anchor: 'durableWaitTimeoutMs', page: 'the effective durable wait' },
  { id: 31, file: 'src/holds/admit.ts', anchor: 'carriedAdmission' },
  { id: 32, file: 'src/serve.ts', anchor: 'snapshotForStartup' },
  { id: 33, file: 'src/pipeline/refusals.ts', anchor: 'UNAVAILABLE_TEXT', page: UNAVAILABLE_TEXT.slice(0, 60) },
  { id: 34, file: 'src/journal/switch.ts', anchor: 'the content-key switch would carry' },
  { id: 35, file: 'src/evidence/sink.ts', anchor: 'readDestination', page: '**`destination`**' },
  { id: 36, file: 'src/evidence/file-sink.ts', anchor: 'group or others' },
  { id: 37, file: 'src/evidence/buffer.ts', anchor: 'isFencedBatch', page: 'Decision mutations are fenced too' },
];

describe('Appendix B: the Phase 21A breaking changes (B-21A-1 to B-21A-37)', () => {
  it('the table covers every row of the history, once, in order', () => {
    const inHistory = [...HISTORY.matchAll(/^\| B-21A-(\d+) \|/gm)].map((match) => Number(match[1]));
    expect(inHistory).toEqual(Array.from({ length: 37 }, (_, i) => i + 1));
    expect(ROWS.map((row) => row.id)).toEqual(inHistory);
  });

  it.each(ROWS.map((row) => [row.id, row] as const))('B-21A-%i: its anchor is in the code or docs it names', (_id, row) => {
    expect(read(row.file), `${row.file} lost ${JSON.stringify(row.anchor)}`).toContain(row.anchor);
  });

  it.each(ROWS.filter((row) => row.page !== undefined).map((row) => [row.id, row] as const))(
    'B-21A-%i: docs/contracts.md states it',
    (_id, row) => {
      expect(PAGE, `the page lost ${JSON.stringify(row.page)}`).toContain(row.page!);
    },
  );

  it('every B-21A row of the history names where it came from', () => {
    for (const match of HISTORY.matchAll(/^\| B-21A-(\d+) \|(.*)$/gm)) {
      const cells = match[2]!.split('|').map((cell) => cell.trim());
      expect(cells.filter((cell) => cell !== '').length, `B-21A-${match[1]} lacks a column`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('the page names what the package exports', () => {
  // Types and values Phase 21A added to the package root, or whose page text it changed.
  const NAMES = ['WouldBeStage', 'MetaEvidence', 'MetaKeyRule', 'EnforceConfig', 'ApprovalRefusal', 'MCPackMetrics', 'MCPackHandlerContext', 'ToolRule', 'SessionCondition'];

  it.each(NAMES)('%s is exported from the package root and named on the page', (name) => {
    expect(INDEX).toMatch(new RegExp(`\\b${name}\\b`));
    expect(PAGE).toContain(name);
  });

  it('every export of @llvs/mcpack/conformance is on the page', () => {
    for (const name of Object.keys(conformance)) expect(PAGE, `the page lost ${name}`).toContain(name);
    const source = read('src/conformance/index.ts');
    for (const match of source.matchAll(/export type \{([^}]+)\}/g)) {
      for (const name of match[1]!.split(',').map((part) => part.trim())) expect(PAGE, `the page lost ${name}`).toContain(name);
    }
  });

  it("every member of EnforceConfig, the launcher's and the declaration's, is on the page", () => {
    const file = ts.createSourceFile('types.ts', read('src/types.ts'), ts.ScriptTarget.Latest, true);
    const names: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) && node.name.text === 'EnforceConfig') {
        const collect = (members: readonly ts.TypeElement[]): void => {
          for (const member of members) {
            if (!ts.isPropertySignature(member) || !ts.isIdentifier(member.name)) continue;
            names.push(member.name.text);
            if (member.type !== undefined && ts.isTypeLiteralNode(member.type)) collect(member.type.members);
          }
        };
        collect(node.members);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(names).toEqual(expect.arrayContaining(['launcher', 'paths', 'upstreamCode', 'declaredPrograms', 'declaration', 'wrapper', 'serviceFile', 'cwd', 'command', 'env', 'noAgentRunsAsGateUser', 'windowsSideTrusted']));
    for (const name of new Set(names)) expect(PAGE, `the page lost EnforceConfig.${name}`).toContain(name);
  });
});

describe('the page states what the code fixes', () => {
  it('the eleven check IDs, in the order the check runs them', () => {
    expect(CHECK_IDS).toHaveLength(11);
    const start = PAGE.indexOf('**The checks.**');
    const paragraph = PAGE.slice(start, PAGE.indexOf('\n\n', start));
    const at = CHECK_IDS.map((id) => paragraph.indexOf(`\`${id}\``));
    for (const [index, position] of at.entries()) expect(position, `the page lost ${CHECK_IDS[index]}`).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('the fixed texts and exit codes', () => {
    expect(PAGE).toContain(CONFIG_MODE_REFUSAL);
    expect(PAGE).toContain(WATCH_LISTENER_LINE);
    expect(PAGE).toContain(WATCH_LISTENER_MESSAGE);
    expect(ENFORCE_CHECK_EXIT).toEqual({ ok: 0, failed: 1, usage: 2, io: 4 });
    expect(PAGE).toContain('0 no check it ran failed, 1 a check failed');
    expect(PAGE).toContain('2 usage error, 4 I/O error');
  });

  it("the progress relay's limits", () => {
    expect(RELAY_LIMITS).toMatchObject({ callPerSecond: 10, callBurst: 10, callTotal: 1000, queued: 32, principalCalls: 16, principalPerSecond: 50 });
    const relay = PAGE.slice(PAGE.indexOf('**Bounds,**'), PAGE.indexOf('**A known limit:**'));
    for (const phrase of ['10 a second (a burst of 10)', '1,000 in all', '32 sends', '16 calls relaying at once', '50 notifications a second']) {
      expect(relay).toContain(phrase);
    }
  });

  it('the hold limits and the fitting order', () => {
    for (const phrase of ['`hold.too_many_rules`', '`hold.request_too_large`', '`heldPrincipalBytes`', '1,230 record bytes', 'might not fit the journal\'s record limit']) {
      expect(PAGE).toContain(phrase);
    }
    const table = PAGE.slice(PAGE.indexOf('#### Fitting a record'), PAGE.indexOf('**Hold limits.**'));
    const steps = ['`meta.values` and `meta.redacted`', '`meta.wouldDrop`', '`meta.received`, emptied', '`scores` past the first four', 'the rest of `scores`', '| `args` |', '`rulesFired` past its first four'];
    let last = -1;
    for (const step of steps) {
      const position = table.indexOf(step);
      expect(position, `the page lost ${step}`).toBeGreaterThan(last);
      last = position;
    }
  });
});

describe('the evidence catalogue holds Phase 21A rule IDs', () => {
  const IDS = [
    'hold.approvers_incompatible',
    'plan.approvers_incompatible',
    'hold.too_many_rules',
    'hold.request_too_large',
    'rules.other_hold',
    'hold.legacy',
    'plan.legacy',
    'plan.watch_only',
    'evidence.buffer_full',
    'journal.disk_low',
    'journal.failed',
    'journal.durable_timeout',
    'journal.superseded',
  ];

  it.each(IDS)('%s is in docs/evidence-rules.md and named in §9.9', (id) => {
    expect(RULES).toContain(`\`${id}\``);
    const section = PAGE.slice(PAGE.indexOf('### 9.9 '), PAGE.indexOf('## 10. Hashes'));
    expect(section).toContain(`\`${id}\``);
  });

  it('the page gives the "gap" record only its two causes', () => {
    expect(PAGE).toContain("only the causes `'torn_tail'` and `'accepted_truncation'`");
  });
});
