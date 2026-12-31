/**
 * The board's real-client test server for Phase 18 (plan 18-20, Task 1):
 * Claude Code and Claude Desktop run declare -> hold -> approve against it
 * over stdio. The runbook is
 * `.planning/phases/18-gate-pipeline-and-declared-plans/18-RC-real-clients.md`.
 *
 * Run from the repository root (this is the clients' stdio command):
 *   npx tsx test/harness/rc18-server.ts [--mrtr] [--phase17-list]
 * Check it end to end without a client first:
 *   npx tsx test/harness/rc18-self-check.ts
 *
 * What it serves: enforce mode (through the test seam, 21A-17a: watch no
 * longer holds, and enforce has no developer approver, so the approver is a
 * separate verified principal, see below), a rulebook, and two no-op tools (nothing is deployed or
 * sent anywhere).
 * - `deploy_service(service, env, image)` needs a plan; its target is the
 *   composite `[/service, /env]`; a call with env `prod` is held
 *   (`hold.when`, rule `deploy.prod`) for the `release-manager` role.
 * - `send_email(to[], subject, body?)` needs a plan; its measure is `/to` of
 *   `length` (recipients, counted by the gate from the arguments); its target
 *   is each element of `/to`, with the domain captured.
 * - Plan caps let the runbook prompt's plans be approved automatically (up to
 *   5 deploys; up to 5 emails and 10 recipients; any expiry up to 7 days).
 *
 * Identity: the stdio caller is a static principal with the `agent` role.
 * The approver is a separate verified principal (a verifier that knows only
 * the token file's token; `test/support/separate-approver.ts`), a
 * distinct person with the `release-manager` role, on the approver
 * listener's default Unix socket (`<os tmpdir>/mcpack-<uid>/approver.sock`).
 * Only one RC server can hold that socket: start one client at a time. A
 * start waits up to 5 s for a server that is stopping to free it (a client
 * may probe the protocol era on a short-lived process first). With
 * `--private-socket` the socket is `approver.sock` in the server's own
 * private directory instead, so several instances never contend: Claude
 * Desktop starts the same configured server twice and keeps both.
 *
 * At start it creates a private directory (0700) under the OS temp directory,
 * named `mcpack-rc18-*`, holding the developer approver's token file (0600)
 * and the run log (0600), and prints both paths and the socket path to
 * stderr, never the token. `mcpack-approve --token-file <path>` approves.
 * The log is the board's record (17-20 finding 2: the model may say nothing
 * was held): every tools/list and tools/call on the wire with its answer,
 * each no-op execution with its arguments and running counts, each hold
 * event (created, decided, completed), each evidence record in short form,
 * and each plan's usage as the gate counted it. Read it before the client
 * closes: the directory is removed when the server stops.
 *
 * Options:
 *   --mrtr           holdPrompt 'mrtr': a held call is answered, for a client
 *                    that can show it, with the hold prompt form (RC-3)
 *   --phase17-list   tools/list serves the Phase 17 surface (search_tools and
 *                    call_tool only, byte-identical to Phase 17's definitions)
 *                    and the tools/list_changed notification is not sent:
 *                    a client's cached Phase 17 list, so the client can reach
 *                    declare_intent only through call_tool (RC-4, 17-20
 *                    finding 1; the gate itself still accepts it directly)
 *   --private-socket the approver socket is `<private dir>/approver.sock`, not
 *                    the default: every instance has its own (Claude Desktop
 *                    runs two); approve with `--socket <that path>`
 *   -h, --help       print this help
 *
 * Holds last until their plan expires (plans default to 1 hour; MCPack's
 * hold lifetime is 24 hours, never past the plan). The server stops on
 * stdin close (the client went away), SIGTERM, SIGINT or SIGHUP: it removes
 * its private directory, closes the socket and exits.
 *
 * Test-only internals: the in-memory store is refused in enforce mode
 * outside tests (D-18-07, D-18-36), so this goes through `assemble` with
 * `createTestMemoryStateStore`, as the tests do. Keys are generated in
 * memory per run; nothing here is a real credential. POSIX only (the
 * approver listener is, D-18-11): on Windows, run it inside WSL.
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Transform, Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { currentEnvironment, defaultApproverSocketPath } from '../../src/approver/listener.js';
import { createBuildBackend } from '../../src/backend.js';
import type { BuildToolDefinition } from '../../src/backend.js';
import { escapeForDisplay } from '../../src/display.js';
import type { HoldEventSubscriber } from '../../src/events/delivery.js';
import type { StaticPrincipalConfig } from '../../src/identity/config.js';
import { KEY_PURPOSES } from '../../src/keys/provider.js';
import type { KeyProvider, KeyRing } from '../../src/keys/provider.js';
import type { Rulebook } from '../../src/rulebook/types.js';
import { servingSurface, startAssembled } from '../../src/serve.js';
import { assembleEnforcing } from '../support/enforce.js';
import { tokenApprover } from '../support/separate-approver.js';
import type { ServingSurface } from '../../src/serve.js';
import type { MemoryStateStore } from '../../src/state/memory-store.js';
import type { CallerEvidenceRecord } from '../../src/state/store.js';
import { createTestMemoryStateStore } from '../../src/state/test-only.js';
import type { MCPackApproverListener, MCPackConfig } from '../../src/types.js';

// ─── Options ───────────────────────────────────────────────────────────────────

const TAG = 'rc18-server';

const USAGE = `Usage: npx tsx test/harness/rc18-server.ts [--mrtr] [--phase17-list]

MCPack's Phase 18 real-client test server (plan 18-20): a stdio MCP server
with two no-op tools (deploy_service, send_email), enforce mode, a rulebook,
the test-only in-memory store and the developer approver on the default
approver socket. Run it from the repository root, as a client's stdio command.
See .planning/phases/18-gate-pipeline-and-declared-plans/18-RC-real-clients.md.

Options:
  --mrtr           holdPrompt 'mrtr': a held call is answered with the hold
                   prompt form when the client can show it (RC-3)
  --phase17-list   serve Phase 17's tools/list (search_tools and call_tool
                   only) and never send tools/list_changed: a client's cached
                   Phase 17 list (RC-4)
  --private-socket put the approver socket in this server's private directory
                   instead of the default, so several instances never contend
                   (Claude Desktop runs two); approve with --socket <path>
  -h, --help       print this help

On start it prints to stderr the private directory, the developer approver's
token file, the approver socket and the run log. Approve with:
  node dist/bin/mcpack-approve.js list --token-file <token file>
(adding --socket <socket> with --private-socket). It stops when stdin closes
or on SIGTERM, SIGINT or SIGHUP, and removes its private directory. Without
--private-socket only one RC server can run at a time (one default socket).
`;

interface Settings {
  readonly mrtr: boolean;
  readonly phase17List: boolean;
  readonly privateSocket: boolean;
}

class UsageError extends Error {}

function readSettings(argv: readonly string[]): Settings | 'help' {
  let values: { mrtr?: boolean; 'phase17-list'?: boolean; 'private-socket'?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        mrtr: { type: 'boolean' },
        'phase17-list': { type: 'boolean' },
        'private-socket': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (error: unknown) {
    throw new UsageError((error as Error).message);
  }
  if (values.help === true) return 'help';
  return {
    mrtr: values.mrtr === true,
    phase17List: values['phase17-list'] === true,
    privateSocket: values['private-socket'] === true,
  };
}

// ─── The deployment ────────────────────────────────────────────────────────────

const AGENT_ROLE = 'agent';
const APPROVER_ROLE = 'release-manager';

/** The stdio caller: a static principal with the agent role. */
const CALLER: StaticPrincipalConfig = Object.freeze({
  issuer: 'static',
  subject: 'rc18-agent',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'rc18-agent']),
  role: AGENT_ROLE,
});

/** The developer approver: a different person, with the rulebook's approver role, so self-approval never applies. */
const APPROVER: StaticPrincipalConfig = Object.freeze({
  issuer: 'static',
  subject: 'rc18-approver',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'rc18-approver']),
  role: APPROVER_ROLE,
});

/** Seven days: the largest plan expiry declare_intent accepts, so no requested expiry makes a plan wait. */
const MAX_PLAN_EXPIRY_SECONDS = 7 * 24 * 3600;

/**
 * The rulebook (18-RULEBOOK-DRAFT.md shapes). `deploy.prod` compares a target
 * part, so MCPack warns at startup that it sees the canonical value: that is
 * intended (`Prod` is held too, D-18-32).
 */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    deploy_service: {
      needsPlan: true,
      effect: 'deploy',
      target: {
        arg: ['/service', '/env'],
        canonicalise: ['trim', 'casefold'],
        pattern: ['^[a-z0-9][a-z0-9-]{0,62}$', '^(dev|staging|prod)$'],
      },
      hold: { when: [{ id: 'deploy.prod', arg: '/env', op: 'eq', value: 'prod' }], approverRole: APPROVER_ROLE },
      sideEffects: 'once',
    },
    send_email: {
      needsPlan: true,
      effect: 'send email',
      measure: { arg: '/to', of: 'length', unit: 'recipients' },
      target: {
        arg: '/to',
        each: true,
        canonicalise: ['trim', 'nfkc', 'casefold'],
        capture: '[a-z0-9._%+-]*@([a-z0-9.-]+)',
        pattern: '^[a-z0-9.-]{1,253}$',
        onVariant: 'forward',
      },
      sideEffects: 'once',
    },
  },
  planApproverRole: APPROVER_ROLE,
  planCaps: {
    '*': {
      tools: { deploy_service: { calls: 5 }, send_email: { calls: 5, measure: 10 } },
      maxExpiresInSeconds: MAX_PLAN_EXPIRY_SECONDS,
    },
  },
};

/** The measure unit per tool, for the plan-usage lines. */
const UNITS: ReadonlyMap<string, string> = new Map([['send_email', 'recipients']]);

/** Fresh random keys for every purpose, generated once per run and never written anywhere. */
function generatedKeyProvider(): KeyProvider {
  const rings = new Map<string, KeyRing>(
    KEY_PURPOSES.map((purpose) => [purpose, { active: { id: `rc18-${purpose}`, key: randomBytes(32) }, retired: [] }]),
  );
  return Object.freeze({ name: 'rc18-generated', load: async (purpose: string) => rings.get(purpose)! });
}

// ─── The run log ───────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** One log-safe line: JSON for objects, every control, BiDi and invisible character escaped, at most `max` characters. */
function shown(value: unknown, max = 400): string {
  const text = escapeForDisplay(typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value)));
  // Plan handles are the agent's capabilities: the log keeps only their start.
  const short = text.replace(/pln_[A-Za-z0-9_-]{6}[A-Za-z0-9_-]+/g, (handle) => `${handle.slice(0, 10)}...`);
  return short.length <= max ? short : `${short.slice(0, max)}... (${short.length - max} more characters)`;
}

/** The human-readable log in the private directory; quiet once the directory is gone. */
class RunLog {
  private closed = false;
  constructor(readonly path: string) {}

  line(category: string, text: string): void {
    if (this.closed) return;
    try {
      appendFileSync(this.path, `${new Date().toISOString()}  ${category.padEnd(8)}  ${text}\n`, { mode: 0o600 });
    } catch {
      // The directory was removed (shutdown) or the disk refused: the log is best effort.
    }
  }

  close(): void {
    this.closed = true;
  }
}

/** What ran, as the no-op tools saw it, and what the hold events said. */
class Counts {
  deploys = 0;
  readonly deploysByEnv = new Map<string, number>();
  deploysOnApproval = 0;
  emails = 0;
  recipients = 0;
  holdsCreated = 0;
  holdsApproved = 0;
  holdsDenied = 0;
  holdsCompleted = 0;

  lines(): string[] {
    const envs = [...this.deploysByEnv].map(([env, n]) => `${shown(env, 32)} ${n}`).join(', ');
    return [
      `deploy_service ran ${this.deploys} time(s)${envs === '' ? '' : ` (${envs})`}, ${this.deploysOnApproval} of them on approval`,
      `send_email ran ${this.emails} time(s), ${this.recipients} recipient(s) in all`,
      `holds: ${this.holdsCreated} created, ${this.holdsApproved} approved, ${this.holdsDenied} denied, ${this.holdsCompleted} completed`,
    ];
  }
}

// ─── The tools ─────────────────────────────────────────────────────────────────

function testTools(log: RunLog, counts: Counts, afterRun: () => void): BuildToolDefinition[] {
  const totals = (): void => {
    log.line('totals', counts.lines().join('; '));
    afterRun();
  };
  return [
    {
      name: 'deploy_service',
      description:
        'Deploy a service image to an environment (dev, staging or prod). Test server: a no-op, nothing is deployed.',
      inputSchema: {
        type: 'object',
        properties: {
          service: { type: 'string', maxLength: 63, description: 'The service name, for example web' },
          env: { type: 'string', maxLength: 16, description: 'The environment: dev, staging or prod' },
          image: { type: 'string', maxLength: 128, description: 'The image to deploy, for example web:1.4' },
        },
        required: ['service', 'env', 'image'],
        additionalProperties: false,
      },
      handler: (args, ctx) => {
        const env = String(args.env);
        counts.deploys += 1;
        counts.deploysByEnv.set(env, (counts.deploysByEnv.get(env) ?? 0) + 1);
        if (ctx.trigger === 'approval') counts.deploysOnApproval += 1;
        const how = ctx.trigger === 'approval' ? 'run by MCPack on approval' : 'as the agent called it';
        log.line('run', `deploy_service #${counts.deploys} (${how}) ${shown(args)}`);
        totals();
        return `Deployed ${String(args.service)} (image ${String(args.image)}) to ${env}. (Test server: no-op.)`;
      },
    },
    {
      name: 'send_email',
      description: 'Send an email to one or more recipients. Test server: a no-op, nothing is sent.',
      inputSchema: {
        type: 'object',
        properties: {
          to: {
            type: 'array',
            items: { type: 'string', maxLength: 254 },
            minItems: 1,
            maxItems: 20,
            description: 'The recipients\' email addresses',
          },
          subject: { type: 'string', maxLength: 200, description: 'The subject line' },
          body: { type: 'string', maxLength: 4000, description: 'The message text (optional)' },
        },
        required: ['to', 'subject'],
        additionalProperties: false,
      },
      handler: (args) => {
        const to = Array.isArray(args.to) ? args.to : [];
        counts.emails += 1;
        counts.recipients += to.length;
        log.line('run', `send_email #${counts.emails} (${to.length} recipient(s)) ${shown(args)}`);
        totals();
        return `Sent "${String(args.subject)}" to ${to.length} recipient(s). (Test server: no-op.)`;
      },
    },
  ];
}

// ─── Evidence and plan usage ───────────────────────────────────────────────────

/** The fields of a stored plan record this log reads (an internal record; read defensively). */
interface PlanUsage {
  readonly id: string;
  readonly status?: string;
  readonly goal?: string;
  readonly tools: readonly string[];
  readonly used: Readonly<Record<string, { readonly calls?: number; readonly measure?: number }>>;
}

const isPlanUsage = (value: unknown): value is PlanUsage =>
  isObject(value) && typeof value.id === 'string' && Array.isArray(value.tools) && isObject(value.used);

function evidenceLine(record: CallerEvidenceRecord): string {
  const parts = [
    record.phase.padEnd(10),
    shown(record.tool, 128),
    `outcome=${record.outcome}`,
    `rules=${record.rulesFired.length === 0 ? '-' : shown(record.rulesFired.join(','), 200)}`,
    `plan=${record.planId ?? '-'}`,
    `hold=${record.holdId ?? '-'}`,
    `recorded ${new Date(record.ts).toISOString().slice(11)}`,
  ];
  if (record.facts !== null) {
    const facts = Object.entries(record.facts).map(
      ([key, value]) => `${shown(key, 64)}=${typeof value === 'object' ? `(truncated, ${value.bytes} bytes)` : shown(value, 128)}`,
    );
    parts.push(`facts: ${facts.join(' ')}`);
  }
  const approval = record.approval;
  if (approval !== undefined) {
    parts.push(
      `approval: ${approval.decision} by role ${shown(approval.approverRole, 64)} (${approval.approverKind}), selfApproval ${String(approval.selfApproval)}`,
    );
  }
  return parts.join('  ');
}

/** Logs evidence records as they appear in the store, and the usage of the plans they name. */
class EvidenceWatch {
  private readonly seen = new Set<string>();
  private readonly usage = new Map<string, string>();
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: MemoryStateStore,
    private readonly log: RunLog,
  ) {}

  /** Scan for new records (serialised: one scan at a time). */
  scan(): Promise<void> {
    this.chain = this.chain.then(() => this.scanOnce()).catch(() => undefined);
    return this.chain;
  }

  private async scanOnce(): Promise<void> {
    const fresh: CallerEvidenceRecord[] = [];
    for await (const [key, entry] of this.store.scan('evidence/')) {
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      // Caller records only: a gate record (the clock alarm's) has no caller (19-05).
      if ('principalKey' in (entry.value as object)) fresh.push(entry.value as CallerEvidenceRecord);
    }
    fresh.sort((a, b) => a.ts - b.ts);
    const plans = new Set<string>();
    for (const record of fresh) {
      this.log.line('evidence', evidenceLine(record));
      if (record.planId !== null) plans.add(record.planId);
    }
    if (plans.size > 0) await this.logUsage(plans);
  }

  private async logUsage(plans: ReadonlySet<string>): Promise<void> {
    for await (const [, entry] of this.store.scan('plan/')) {
      const plan = entry.value;
      if (!isPlanUsage(plan) || !plans.has(plan.id)) continue;
      const used = plan.tools.map((tool) => {
        const u = plan.used[tool] ?? {};
        const unit = UNITS.get(tool);
        return `${shown(tool, 128)} ${u.calls ?? 0} call(s)${unit === undefined ? '' : `, ${u.measure ?? 0} ${unit}`}`;
      });
      const text = `${plan.id} (${plan.status ?? 'unknown'}), goal ${shown(plan.goal ?? '', 160)}: used ${used.join('; ')}`;
      if (this.usage.get(plan.id) === text) continue;
      this.usage.set(plan.id, text);
      this.log.line('plan', text);
    }
  }
}

// ─── The wire tap ──────────────────────────────────────────────────────────────

/** The Phase 17 tools/list surface: what a client that cached the Phase 17 list holds. */
const PHASE17_TOOLS: ReadonlySet<string> = new Set(['search_tools', 'call_tool']);

/**
 * Watches the JSON-RPC lines between the client and MCPack's stdio transport.
 * It never changes a request. It changes server output only with
 * `--phase17-list` (the tools/list answer, the list_changed notification);
 * otherwise every line is forwarded byte for byte.
 */
class WireTap {
  private readonly pending = new Map<string, { readonly kind: 'list' | 'call'; readonly label: string }>();
  private readonly clients = new Set<string>();
  private calls = 0;
  private listChangedDropped = false;

  constructor(
    private readonly settings: Settings,
    private readonly log: RunLog,
    private readonly onAnswer: () => void,
  ) {}

  /** A line the client sent. */
  fromClient(line: string): void {
    const message = parse(line);
    if (message === undefined || typeof message.method !== 'string') return;
    const params = isObject(message.params) ? message.params : {};
    this.noteClient(message.method, params);
    if (!Object.hasOwn(message, 'id')) return;
    const id = JSON.stringify(message.id);
    if (message.method === 'tools/list') {
      this.pending.set(id, { kind: 'list', label: 'tools/list' });
    } else if (message.method === 'tools/call') {
      this.calls += 1;
      const name = params.name;
      const args = params.arguments;
      let label = shown(name, 128);
      let shownArgs: unknown = args;
      if (name === 'call_tool' && isObject(args)) {
        label = `call_tool -> ${shown(args.name, 128)}`;
        shownArgs = args.arguments;
      }
      const extras: string[] = [];
      if (Object.hasOwn(params, 'requestState')) extras.push('[MRTR retry: carries the requestState]');
      if (isObject(params.inputResponses)) extras.push(`[inputResponses ${shown(params.inputResponses, 200)}]`);
      const text = `#${this.calls} ${label} ${shown(shownArgs ?? {})}${extras.length === 0 ? '' : ` ${extras.join(' ')}`}`;
      this.log.line('call', text);
      this.pending.set(id, { kind: 'call', label: `#${this.calls} ${label}` });
    }
  }

  /** A line the server is about to send: the line to send, or undefined to send nothing. */
  fromServer(line: string): string | undefined {
    const message = parse(line);
    if (message === undefined) return line;
    if (message.method === 'notifications/tools/list_changed' && this.settings.phase17List) {
      if (!this.listChangedDropped) {
        this.log.line('list', 'notifications/tools/list_changed not sent (--phase17-list: the client keeps its Phase 17 list)');
        this.listChangedDropped = true;
      }
      return undefined;
    }
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) this.log.line('server', `request to the client: ${shown(message.method, 64)}`);
      return line;
    }
    if (!Object.hasOwn(message, 'id')) return line;
    const id = JSON.stringify(message.id);
    const request = this.pending.get(id);
    if (request === undefined) return line;
    this.pending.delete(id);
    if (request.kind === 'list') return this.listAnswer(message, line);
    this.log.line('answer', `${request.label}: ${answerSummary(message)}`);
    this.onAnswer();
    return line;
  }

  private listAnswer(message: Json, line: string): string {
    const result = message.result;
    if (!isObject(result) || !Array.isArray(result.tools)) {
      this.log.line('list', `tools/list -> ${shown(message.error ?? result, 200)}`);
      return line;
    }
    const names = (tools: readonly unknown[]): string =>
      tools.map((tool) => shown(isObject(tool) ? tool.name : tool, 64)).join(', ');
    if (!this.settings.phase17List) {
      this.log.line('list', `tools/list -> ${names(result.tools)}`);
      return line;
    }
    const kept = result.tools.filter((tool) => isObject(tool) && PHASE17_TOOLS.has(tool.name as string));
    this.log.line('list', `tools/list -> ${names(kept)} (--phase17-list; the server listed ${names(result.tools)})`);
    return JSON.stringify({ ...message, result: { ...result, tools: kept } });
  }

  /** The client's name, version and protocol, once per distinct client. */
  private noteClient(method: string, params: Json): void {
    if (method === 'server/discover') {
      this.log.line('client', 'server/discover (the client probes the protocol era)');
    }
    let info: unknown;
    let protocol: unknown;
    let capabilities: unknown;
    let how: string;
    if (method === 'initialize') {
      info = params.clientInfo;
      protocol = params.protocolVersion;
      capabilities = params.capabilities;
      how = 'initialize';
    } else {
      const meta = params._meta;
      if (!isObject(meta) || !Object.hasOwn(meta, PROTOCOL_VERSION_META_KEY)) return;
      info = meta[CLIENT_INFO_META_KEY];
      protocol = meta[PROTOCOL_VERSION_META_KEY];
      capabilities = meta[CLIENT_CAPABILITIES_META_KEY];
      how = 'per-request envelope';
    }
    const name = isObject(info) ? info.name : undefined;
    const version = isObject(info) ? info.version : undefined;
    const caps = isObject(capabilities) ? Object.keys(capabilities) : [];
    const form = isObject(capabilities) && isObject(capabilities.elicitation) ? ' (elicitation declared)' : '';
    const text = `${shown(name ?? 'unnamed client', 80)} ${shown(version ?? '', 40)}, protocol ${shown(protocol ?? 'unknown', 32)} (${how}), capabilities: ${caps.length === 0 ? 'none' : shown(caps.join(', '), 200)}${form}`;
    if (this.clients.has(text)) return;
    this.clients.add(text);
    this.log.line('client', text);
  }
}

function parse(line: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A tools/call answer in one line: what the agent was told. */
function answerSummary(message: Json): string {
  if (isObject(message.error)) return `JSON-RPC error ${shown(message.error.code, 16)}: ${shown(message.error.message, 200)}`;
  const result = message.result;
  if (!isObject(result)) return shown(result);
  if (result.resultType === 'input_required' || isObject(result.inputRequests)) {
    return 'input required: the hold prompt form (MRTR); the client shows it, then retries the call with the requestState';
  }
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const text = isObject(first) && typeof first.text === 'string' ? first.text : undefined;
  if (text === undefined) return shown(result);
  const body = parse(text);
  const error = result.isError === true;
  if (body !== undefined && !error) {
    if (body.status === 'held' && typeof body.plan_handle === 'string') {
      return `plan held for approval: ${shown(body.hold_id, 64)} (plan ${shown(body.plan_handle, 64)})`;
    }
    if (body.status === 'held') return `held: ${shown(body.hold_id, 64)}, expires ${shown(body.expires_at, 40)}`;
    if (body.status === 'approved' && typeof body.plan_handle === 'string') {
      const limits = body.limits === undefined ? 'none requested' : shown(body.limits, 200);
      const targets = body.targets === undefined ? '' : `, targets ${shown(body.targets, 200)}`;
      return `plan approved: ${shown(body.plan_handle, 64)}, tools ${shown(body.tools, 200)}, limits ${limits}${targets}, expires ${shown(body.expires_at, 40)}`;
    }
    if (Array.isArray(body.tools) && Object.hasOwn(body, 'total_available')) {
      const names = body.tools.map((tool) => (isObject(tool) ? tool.name : tool));
      return `found ${names.length === 0 ? 'nothing' : shown(names.join(', '), 200)} (${shown(body.total_available, 8)} available)`;
    }
    if (typeof body.status === 'string') return `${shown(body.status, 32)}: ${shown(body.message ?? '', 300)}`;
  }
  return `${error ? 'refused or failed' : 'ok'}: ${shown(text, 300)}`;
}

/** Split a byte stream into UTF-8 lines, keeping the partial last one. */
class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';

  push(chunk: Buffer): string[] {
    const lines = (this.pending + this.decoder.write(chunk)).split('\n');
    this.pending = lines.pop() ?? '';
    return lines;
  }

  rest(): string {
    const rest = this.pending + this.decoder.end();
    this.pending = '';
    return rest;
  }
}

/** stdin to the transport, unchanged, with every complete line shown to the tap. */
function tappedInput(tap: WireTap): Transform {
  const lines = new LineSplitter();
  const input = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      for (const line of lines.push(chunk)) tap.fromClient(line);
      callback(null, chunk);
    },
  });
  process.stdin.pipe(input);
  return input;
}

/** The transport to stdout, line by line through the tap, with stdout's backpressure. */
function tappedOutput(tap: WireTap, onError: (error: Error) => void): Writable {
  const lines = new LineSplitter();
  const send = (text: string, done: () => void): void => {
    if (text === '' || process.stdout.write(text)) done();
    else process.stdout.once('drain', done);
  };
  process.stdout.on('error', onError);
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      let out = '';
      for (const line of lines.push(chunk)) {
        const forwarded = tap.fromServer(line);
        if (forwarded !== undefined) out += `${forwarded}\n`;
      }
      send(out, () => callback());
    },
    final(callback) {
      send(lines.rest(), () => callback());
    },
  });
}

// ─── Main ──────────────────────────────────────────────────────────────────────

const say = (text: string): void => {
  process.stderr.write(`${TAG}: ${text}\n`);
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for `promise`, at most `ms`; never rejects. */
const within = (promise: Promise<unknown> | undefined, ms: number): Promise<unknown> =>
  Promise.race([Promise.resolve(promise).catch(() => undefined), sleep(ms)]);

/** How long a start waits for the approver socket held by a server that is stopping (a client's probe process). */
const SOCKET_WAIT_MS = 5_000;

/** The approver listener: on `socketPath` (--private-socket), else on the default socket, waiting for a stopping server. */
async function listen(surface: ServingSurface, log: RunLog, socketPath: string, privateSocket: boolean): Promise<MCPackApproverListener> {
  // An enforce copy refuses a default socket under the temporary directory (21A-17a), so the default's path is named.
  if (privateSocket) return surface.createApproverListener({ socketPath });
  const deadline = Date.now() + SOCKET_WAIT_MS;
  let waiting = false;
  for (;;) {
    try {
      return await surface.createApproverListener({ socketPath });
    } catch (error: unknown) {
      const busy = /another process is listening/.test((error as Error).message);
      if (!busy || Date.now() >= deadline) {
        if (busy) {
          throw new Error(
            `${(error as Error).message} Only one RC server can run at a time on the default socket: close the other client (or wait for its server to stop) and try again, or start each with --private-socket.`,
          );
        }
        throw error;
      }
      if (!waiting) {
        waiting = true;
        say('the approver socket is in use; waiting up to 5 s for another RC server to stop');
        log.line('server', 'approver socket in use; waiting for another RC server to stop');
      }
      await sleep(250);
    }
  }
}

async function main(): Promise<number> {
  let settings: Settings | 'help';
  try {
    settings = readSettings(process.argv.slice(2));
  } catch (error: unknown) {
    say(`${(error as Error).message}`);
    process.stderr.write(USAGE);
    return 2;
  }
  if (settings === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (process.platform === 'win32') {
    say('the approver socket is POSIX-only in this release: run the server inside WSL.');
    return 1;
  }
  const run: Settings = settings;

  // The private directory first, so every later failure can remove it.
  const privateDir = mkdtempSync(join(tmpdir(), 'mcpack-rc18-'));
  // The token is read over the socket, so on Linux it is in memory (`mcpack-approve` takes it from nowhere else).
  const tokenDir = process.platform === 'linux' ? mkdtempSync('/dev/shm/mcpack-rc18-') : privateDir;
  const removePrivateDir = (): void => {
    try {
      if (tokenDir !== privateDir) rmSync(tokenDir, { recursive: true, force: true });
      rmSync(privateDir, { recursive: true, force: true });
    } catch {
      // Best effort; the teardown step in the runbook checks.
    }
  };
  process.on('exit', removePrivateDir);
  const tokenFile = join(tokenDir, 'approver.token');
  writeFileSync(tokenFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600, flag: 'wx' });
  const log = new RunLog(join(privateDir, 'rc18.log'));
  const counts = new Counts();
  // --private-socket: inside the private 0700 directory, so no other instance contends for it.
  const socketPath = run.privateSocket ? join(privateDir, 'approver.sock') : defaultApproverSocketPath(currentEnvironment());
  const socketDir = dirname(socketPath);
  const createdSocketDir = !run.privateSocket && !existsSync(socketDir);

  let stopping = false;
  let finish: (code: number) => void = () => undefined;
  const finished = new Promise<number>((resolve) => (finish = resolve));
  let surface: ServingSurface | undefined;
  let listener: MCPackApproverListener | undefined;
  let served: { close(): Promise<void> } | undefined;
  let evidence: EvidenceWatch | undefined;

  const stop = async (reason: string, code = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await within(evidence?.scan(), 200);
    const summary = counts.lines();
    log.line('server', `stop: ${reason}`);
    for (const line of summary) log.line('summary', line);
    log.close();
    // The token file goes first, before anything that could be slow.
    removePrivateDir();
    await within(served?.close(), 500);
    await within(listener?.close(), 500);
    surface?.handle.destroy();
    if (createdSocketDir) {
      try {
        rmdirSync(socketDir);
      } catch {
        // Not empty (another server's socket) or already gone.
      }
    }
    for (const line of summary) say(`summary: ${line}`);
    say(`stopped (${reason}); removed ${privateDir}`);
    finish(code);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => void stop(signal));
  process.on('uncaughtException', (error) => {
    say(`unexpected error: ${error.message}`);
    void stop('unexpected error', 1);
  });
  process.on('unhandledRejection', (error) => {
    say(`unexpected rejection: ${(error as Error)?.message ?? String(error)}`);
    void stop('unexpected rejection', 1);
  });

  try {
    log.line('server', `MCPack RC test server (plan 18-20) started: node ${process.version}, pid ${process.pid}`);
    log.line(
      'server',
      `surface ${run.phase17List ? 'phase 17 list (search_tools, call_tool)' : 'phase 18 (search_tools, declare_intent, call_tool)'}; hold prompt ${run.mrtr ? 'mrtr' : 'none (hold_id, check back)'}; socket ${run.privateSocket ? 'private (in this directory)' : 'default'}`,
    );
    log.line('server', 'this log is the record of what ran; the model may say nothing was held (17-20 finding 2). Times are UTC.');

    const store = createTestMemoryStateStore();
    evidence = new EvidenceWatch(store, log);
    const watch = evidence;
    // After a run or an answer: read the hold-event outbox and the evidence soon, so the log stays in order.
    let poll: () => Promise<void> = () => watch.scan();
    const nudge = (): void => {
      setTimeout(() => {
        if (!stopping) void poll().catch(() => undefined);
      }, 50).unref();
    };
    let acked = 0;
    const subscriber: HoldEventSubscriber = {
      name: 'rc18-log',
      scope: { tenant: 'local', roles: [APPROVER_ROLE] },
      deliver: async ({ events, missed }) => {
        if (missed > 0) log.line('hold', `${missed} hold event(s) missed`);
        for (const event of events) {
          if (event.type === 'hold.created') counts.holdsCreated += 1;
          if (event.type === 'hold.completed') counts.holdsCompleted += 1;
          if (event.type === 'hold.decided') {
            if (event.status === 'denied') counts.holdsDenied += 1;
            else if (event.status === 'executing' || event.status === 'approved') counts.holdsApproved += 1;
          }
          log.line(
            'hold',
            `${event.type.padEnd(14)} ${shown(event.holdId, 64)} (${event.kind} hold) status ${event.status}, approver role ${shown(event.approverRole, 64)}`,
          );
          acked = Math.max(acked, event.seq);
        }
        if (events.length > 0) log.line('totals', counts.lines().join('; '));
        await watch.scan();
        return { ackedThroughSeq: acked };
      },
    };

    const config: MCPackConfig = {
      roles: { [AGENT_ROLE]: { tools: ['deploy_service', 'send_email'] }, [APPROVER_ROLE]: { tools: [] } },
      rulebook: RULEBOOK,
      keys: generatedKeyProvider(),
      ...tokenApprover({ token: readFileSync(tokenFile, 'utf8').trim(), subject: APPROVER.subject, role: APPROVER_ROLE, caller: CALLER }),
      holdEvents: { subscribers: [subscriber] },
      holdPrompt: run.mrtr ? 'mrtr' : 'none',
    };
    const assembled = await startAssembled(
      assembleEnforcing(config, {
        ...createBuildBackend(testTools(log, counts, nudge)),
        serverInfo: { name: 'mcpack-rc18-test', version: '1.0.0' },
        store,
      }),
    );
    surface = servingSurface(assembled);
    const delivery = assembled.holdEventDelivery;
    if (delivery !== undefined) poll = () => delivery.poll();
    if (stopping) return finished;
    listener = await listen(surface, log, socketPath, run.privateSocket);
    const address = listener.address as { socketPath?: string };
    if (stopping) return finished;

    const tap = new WireTap(run, log, () => {
      void watch.scan();
      nudge();
    });
    const input = tappedInput(tap);
    const output = tappedOutput(tap, () => void stop('stdout closed'));
    input.once('end', () => void stop('stdin closed'));
    process.stdin.once('close', () => void stop('stdin closed'));
    served = await surface.serveStdio({ input, output });

    say('MCPack Phase 18 real-client test server (plan 18-20). No-op tools: nothing is deployed or sent.');
    say(`node ${process.version}, pid ${process.pid}`);
    say(
      `surface: ${run.phase17List ? 'phase 17 list (tools/list: search_tools, call_tool; no list_changed)' : 'phase 18 (tools/list: search_tools, declare_intent, call_tool)'}`,
    );
    say(`hold prompt: ${run.mrtr ? 'mrtr (the client may show a form; approve first, then Accept once)' : 'none (held calls return a hold_id; check back after approval)'}`);
    say('store: test-only in-memory store, enforce mode; holds last until their plan expires (1 hour by default)');
    say(`private dir: ${privateDir}`);
    say(`token file: ${tokenFile}`);
    const socket = address.socketPath ?? socketPath;
    say(`socket: ${socket}`);
    if (run.privateSocket) say('the socket is private to this instance: mcpack-approve needs --socket with that path');
    say(`log: ${log.path}`);
    say(
      `approve with: node dist/bin/mcpack-approve.js list --token-file ${tokenFile}${run.privateSocket ? ` --socket "${socket}"` : ''}`,
    );
    say('ready');
    log.line('server', `ready: socket ${socket}${run.privateSocket ? ' (private to this instance; mcpack-approve needs --socket)' : ''}`);
  } catch (error: unknown) {
    say(`could not start: ${(error as Error)?.message ?? String(error)}`);
    await stop('start failed', 1);
  }
  return finished;
}

process.exitCode = await main();
process.exit();
