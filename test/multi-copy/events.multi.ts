/**
 * Hold-event delivery as a single duty across real copies (plan 19-12 Task 1;
 * D-19-23; ADR-004 decision 11; red team RT-25; EV-1, EV-2 with two copies).
 *
 * DU-4: with two copies, scoped subscribers hear only holds in their scope
 * (EV-1), the webhook's signed deliveries pass the reference receiver and a
 * replay is refused (EV-2), and the events a killed holder delivered but
 * never saw acknowledged are delivered again by the copy that takes the duty
 * over, under the same `eventId`, which the receiver absorbs.
 *
 * Real processes (`dist/`): at least 30 s each.
 */
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOLD_WEBHOOK_HEADERS } from '../../src/events/webhook.js';
import { verifyHoldWebhook } from '../../src/events/verify.js';
import type { VerifyHoldWebhookResult } from '../../src/events/verify.js';
import { DUTY_NAMES } from '../../src/journal/duties.js';
import type { MCPackMetrics } from '../../src/metrics.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess } from '../support/copy-runner.js';
import { completeLines } from '../support/complete-lines.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-ev-'));
  roots.push(dir);
  return dir;
}

interface Captured {
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
  readonly result: VerifyHoldWebhookResult;
}

/** The reference receiver (EV-2): every delivery verified with one `seen` map; the first one's answer can be held back. */
async function receiver(webhookKey: () => string): Promise<{
  readonly url: string;
  readonly deliveries: Captured[];
  readonly seen: Map<string, number>;
  holdNext(): void;
  release(): void;
}> {
  const deliveries: Captured[] = [];
  const seen = new Map<string, number>();
  let holding = false;
  let held: (() => void) | undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const result = verifyHoldWebhook({ headers: req.headers, body, keyRing: { active: { id: 'w1', key: Buffer.from(webhookKey(), 'base64url') }, retired: [] }, seen });
      deliveries.push({ headers: req.headers, body, result });
      const answer = (): void => {
        res.writeHead(result.ok ? 200 : 400);
        res.end();
      };
      if (holding && result.ok) {
        holding = false;
        held = answer;
        return;
      }
      answer();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/hold-events`,
    deliveries,
    seen,
    holdNext() {
      holding = true;
    },
    release() {
      held?.();
      held = undefined;
    },
  };
}

async function start(d: CopyDeployment): Promise<CopyProcess> {
  const proc = await d.start();
  procs.push(proc);
  return proc;
}

async function heldRefund(proc: CopyProcess): Promise<string> {
  const plan = await proc.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 10 });
  const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150, plan_handle: plan.plan_handle } });
  return (JSON.parse(answer.text) as { hold_id: string }).hold_id;
}

type Delivered = { eventId: string; seq: number; holdId: string; type: string };

function deliveredTo(d: CopyDeployment, name: string): Delivered[] {
  const file = join(d.root, `events-${name}.jsonl`);
  if (!existsSync(file)) return [];
  return completeLines(readFileSync(file, 'utf8'))
    .flatMap((l) => (JSON.parse(l) as { events: Delivered[] }).events);
}

const accepted = (deliveries: readonly Captured[]) =>
  deliveries.flatMap((c) => (c.result.ok ? c.result.events.map((e) => ({ eventId: e.eventId, holdId: e.holdId, type: e.type })) : []));

describe('hold-event delivery as a single duty', () => {
  it(
    'DU-4: with two copies, scoped subscribers hear only their holds (EV-1), signed deliveries verify and a replay is refused (EV-2), and duplicates after a takeover are absorbed by eventId',
    async () => {
      let key = '';
      const hook = await receiver(() => key);
      const d = copyDeployment(root(), {
        deploymentId: 'du4',
        events: { subscribers: [{ name: 'fin', roles: ['finance'] }, { name: 'ops', roles: ['ops'] }], webhookUrl: hook.url },
      });
      key = d.webhookKey;
      const a = await start(d);
      const b = await start(d);
      const dutiesOf = async (p: CopyProcess) => (await p.request<MCPackMetrics>('metricsAll')).duties!;
      expect((await dutiesOf(a)).events.held).toBe(true);
      expect((await dutiesOf(b)).events.held).toBe(false);

      // Holds through both copies; A delivers them all.
      const h1 = await heldRefund(a);
      const h2 = await heldRefund(b);
      await vi.waitFor(() => {
        const created = accepted(hook.deliveries).filter((e) => e.type === 'hold.created').map((e) => e.holdId);
        expect(created).toEqual(expect.arrayContaining([h1, h2]));
        expect(deliveredTo(d, 'fin').map((e) => e.holdId)).toEqual(expect.arrayContaining([h1, h2]));
      }, { timeout: 15_000, interval: 100 });

      // The next webhook delivery is accepted by the receiver but its answer held back; A dies before it hears it.
      hook.holdNext();
      const h3 = await heldRefund(a);
      await vi.waitFor(() => expect(accepted(hook.deliveries).some((e) => e.holdId === h3)).toBe(true), { timeout: 15_000, interval: 50 });
      await a.kill();
      hook.release();
      // B takes the delivery duty (the lock freed) and delivers from the stored positions: h3 again, under its eventId.
      await vi.waitFor(async () => expect((await dutiesOf(b)).events.held).toBe(true), { timeout: 10_000, interval: 100 });
      const h4 = await heldRefund(b);
      await vi.waitFor(() => {
        expect(accepted(hook.deliveries).some((e) => e.holdId === h4)).toBe(true);
        expect(deliveredTo(d, 'fin').some((e) => e.holdId === h4)).toBe(true);
      }, { timeout: 15_000, interval: 100 });
      const redelivered = hook.deliveries.filter((c) => c.result.ok && c.result.duplicates > 0);
      expect(redelivered.length).toBeGreaterThan(0);

      // EV-2: every delivery was signed and verified; each event accepted once (the seen map absorbed the rest).
      expect(hook.deliveries.every((c) => c.result.ok)).toBe(true);
      const ids = accepted(hook.deliveries).map((e) => e.eventId);
      expect(new Set(ids).size).toBe(ids.length);
      for (const holdId of [h1, h2, h3, h4]) expect(accepted(hook.deliveries).some((e) => e.holdId === holdId && e.type === 'hold.created')).toBe(true);
      // A captured delivery replayed is refused; with its timestamp changed, its signature fails.
      const first = hook.deliveries[0]!;
      const replay = verifyHoldWebhook({ headers: first.headers, body: first.body, keyRing: { active: { id: 'w1', key: Buffer.from(key, 'base64url') }, retired: [] }, seen: hook.seen });
      expect(replay).toEqual({ ok: false, reason: 'replayed' });
      const moved = { ...first.headers, [HOLD_WEBHOOK_HEADERS.timestamp]: String(Number(first.headers[HOLD_WEBHOOK_HEADERS.timestamp]) + 1) };
      expect(verifyHoldWebhook({ headers: moved, body: first.body, keyRing: { active: { id: 'w1', key: Buffer.from(key, 'base64url') }, retired: [] }, seen: new Map() })).toEqual({
        ok: false,
        reason: 'bad_signature',
      });

      // EV-1: the finance subscriber heard every hold; the ops subscriber, scoped to dead letters' role, nothing.
      const fin = deliveredTo(d, 'fin');
      for (const holdId of [h1, h2, h3, h4]) expect(fin.some((e) => e.holdId === holdId && e.type === 'hold.created')).toBe(true);
      // Redeliveries to the in-process subscriber carry the same event under the same ID.
      const shapes = new Map<string, string>();
      for (const e of fin) {
        const shape = `${e.seq}|${e.holdId}|${e.type}`;
        expect(shapes.get(e.eventId) ?? shape).toBe(shape);
        shapes.set(e.eventId, shape);
      }
      expect(deliveredTo(d, 'ops')).toEqual([]);
      // One copy delivers: the one holding the duty (every duty but the listener, which no copy here asked for).
      const metrics = await b.request<MCPackMetrics>('metricsAll');
      expect(metrics.holdEvents?.subscribers.map((s) => s.name).sort()).toEqual(['fin', 'hook', 'ops']);
      expect(DUTY_NAMES.filter((name) => metrics.duties![name].held)).toEqual(['events', 'drain', 'sweep', 'compaction']);
    },
    60_000,
  );
});
