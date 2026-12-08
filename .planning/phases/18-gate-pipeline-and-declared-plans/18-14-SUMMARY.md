---
phase: 18-gate-pipeline-and-declared-plans
plan: 14
status: complete
requirements: [R-26]
---

# 18-14 Summary: hold events, scoped subscribers, signed webhooks

ADR-004 decision 11; ADR-001 §4.7 item 8 (the single delivery duty) and §5 (the webhook key); D-18-05, D-18-08. Red team RT-25.

## What was built

- `src/events/delivery.ts`:
  - `HoldEventSubscriber`, copied word for word from ADR-004.
  - `createHoldEventDelivery(store, subscribers, { contentKey, now, deadLetterRole?, pollIntervalMs?, retryInitialMs?, retryMaxMs?, deliveryTimeoutMs?, backlog?, maxBatch? })`. It returns `{ start, poll, stop, status }`.
  - **Order.** Each poll scans `outbox/` and keeps the entries whose store version is past what it has read. It sorts them by version, then by event ID. The delivered event's `seq` is that version: the store-wide counter of the batch that wrote it. The stored event keeps the placeholder `seq: 0` until Phase 19's journal writes it. Events of one batch share a `seq`, and one delivery never splits them.
  - **Scope (EV-1, RT-25).** The duty reads each event's hold record (`holdKeyOf` under the content key) and applies rule AR's own filter, rules 2 and 3, as the approval queue does:
    - the hold's tenant;
    - for a call hold, `approverRole` plus `alsoApprovedBy`; for a plan hold, every role in `approverRoles` (D-18-42). The fallback is `approverRole` when a record has no `approverRoles`;
    - for a dead letter, the tool's dead-letter role, through the `deadLetterRole(tool)` hook. That role is added when the event's status is `uncertain` or the record carries `deadLetterUntil`.

    A subscriber gets an event when its tenant is the hold's tenant and one of its roles is in that set. Some events reach no subscriber: those whose hold has no tenant, whose record is gone, or whose record is past its tombstone. They are counted as `unscoped`, and no subscriber's `missed` changes, so nothing leaks through the count.
  - **Isolation.** Each subscriber has its own queue and one delivery in flight. A delivery is abandoned after `deliveryTimeoutMs`, and its signal aborts. Retries back off from `retryInitialMs`, doubling up to `retryMaxMs`. One subscriber's state never waits on another's.
  - **Backlog.** Past `backlog` undelivered events, the oldest are dropped into `missed`. A failed delivery puts its events and its `missed` count back at the front, then trims. The next attempt carries the count. That attempt comes from the retry timer, so a loss is reported without waiting for a new event.
  - **Acknowledgements.** `ackedThroughSeq` is clamped to the delivery's last `seq`. Events past it go back to the queue and are retried. An answer that is not a safe integer, a rejection, a synchronous throw or a timeout counts as a failure.
  - **Stored positions.** Each subscriber's acknowledged position is stored at `outbox-cursor/<encodeURIComponent(name)>` as `{ v: 1, seq }`. The write is a CAS, never moves the position back, and tries up to 4 times. A failed write is counted, and the position is written again with the next acknowledgement. A new duty resumes after the stored position. A subscriber with no stored position starts at the beginning of the outbox.
  - **Failures.** A failed outbox read or hold lookup hands out nothing. It is counted, and the next poll reads the same entries again, whole.
  - **Lifecycle.** `stop()` clears the timers, aborts deliveries in flight and waits for position writes. A read or delivery that finishes after `stop()` hands out nothing. Every timer is `unref`'d.
  - **Creation checks.** Creation refuses:
    - an empty subscriber list;
    - duplicate names;
    - a name over 128 characters;
    - a scope without a canonical tenant (at most 289 bytes: a 32-byte namespace, `/`, a 256-byte label) or without at least one role;
    - a missing `deliver`, content key or clock;
    - any option that is not a positive integer.

    The duty filters on a frozen copy of each scope.
  - **Defaults:** poll 1 s; retry 1 s, doubling to 60 s; delivery timeout 30 s; backlog 1,000; at most 100 events per delivery.
- `src/events/webhook.ts`, `webhookSubscriber({ name?, url, scope, keyRing, now })` over `node:http`/`node:https`, version 1 of the wire format:
  - `POST`, `content-type: application/json`, body `{"events":[…],"missed":n}`. Events carry ADR-004's minimal fields, and a plan hold's `approverRoles`; nothing else is copied from the outbox entry.
  - Headers:
    - `mcpack-webhook-timestamp`: the gate time in whole seconds.
    - `mcpack-webhook-key-id`: the active webhook key's ID.
    - `mcpack-webhook-signature`: `v1=` plus the lowercase hex HMAC-SHA-256 of `<timestamp>.<body bytes>`.
  - **Answers.** Any 2xx acknowledges every event in the delivery. Anything else fails it, including a redirect, which is never followed. A fresh connection is used per delivery (`agent: false`); the answer's body is discarded.
  - **URL rule.** The URL must be `https:`, or `http:` to a loopback host (`localhost`, `127.x.x.x`, `[::1]`). A refusal never repeats the URL, which may carry credentials. The default name is `webhook <origin><path>`, which drops credentials, query and fragment.
  - **Key.** The active key is checked: an ID of `[A-Za-z0-9_-]{1,32}` and 32 bytes. Its bytes are copied.
- `src/events/verify.ts`, `verifyHoldWebhook({ headers, body, keyRing, toleranceSeconds?, seen, now? })`, for receivers. It is synchronous; `now` defaults to `Date.now`, the receiver's own clock. Checks, in order:
  1. `malformed`: a header is missing, repeated or ill-formed. Node headers are read in any letter case, and a fetch `Headers` is accepted.
  2. `unknown_key`: the key ID names no active or retired key.
  3. `bad_signature`: constant-time `timingSafeEqual` over the raw body bytes.
  4. `stale`: the timestamp is more than `toleranceSeconds` (default 300) from the receiver's clock.
  5. `malformed`: the signed body is not `{ events: HoldEvent[], missed }`.
  6. `replayed`: the same signature was accepted within the window.

  An accepted delivery's signature and event IDs go into `seen` (a `Map` from ID to keep-until time) until its timestamp leaves the window. Entries past their time are pruned on each call. Events seen before are left out of `events` and counted in `duplicates`, so a retry of a processed delivery is still answered 2xx. The ring, `seen` and the tolerance are checked on every call; a misconfiguration throws.
- `src/index.ts` (added lines only): see "Public API additions".

## Tests (`test/hold-events.test.ts`, 24)

- **EV-1, real gate.** Call holds and multi-role plan holds are made in tenants `corp/t1` and `corp/t2`, with five subscribers.
  - Each subscriber gets only its own tenant's holds.
  - `controller` hears call holds through `alsoApprovedBy`.
  - `lead` hears a plan hold whose `approverRole` is `finance`, through `approverRoles` (D-18-42).
  - Delivered events carry exactly ADR-004's fields, plus `approverRoles` on plan holds.
  - `seq` equals each outbox entry's store version, and every subscriber's events are in `seq` order.
  - After an approval, `hold.decided` and `hold.completed` reach t1's finance and controller only.
- **EV-1, ten-minute stall (fake timers).** Subscriber B stalls for ten minutes while events arrive in both scopes every 30 s.
  - A gets each event within one poll interval, with no failures.
  - Each of B's stalled attempts is aborted at the timeout.
  - B recovers with no new event in its scope. Within the retry interval it gets one delivery carrying `missed: 15` and the newest 5 events (backlog 5).
- **EV-1, failed delivery.** A failed delivery puts its events and its `missed` count back; the next retry reports both.
- **EV-2, real `node:http` receiver on 127.0.0.1.** The receiver verifies with an injected clock.
  - The body and headers are as specified, and the verdict is `ok`.
  - The captured delivery replayed within the window is `replayed`.
  - Replayed 5 min 1 s later, it is `stale`.
  - With its timestamp moved to the present, it fails as `bad_signature`, and so does a changed body.
- **EV-2, retries and the window edge.** A retry (new timestamp, same events) is accepted with `duplicates: 1`. At exactly the tolerance a replay is still refused; 1 ms later it is `stale`. Pruning works, and a delivery carrying only `missed` is accepted.
- **Scope.** No tenant, record gone, or past the tombstone: `unscoped`, with no `missed`. A call record without `alsoApprovedBy`. The dead-letter role, read as events happen and read late, and with no hook. A plan record without `approverRoles`. One batch shares a `seq` and is never split by `maxBatch`.
- **Acknowledgements and positions.** Partial, past-the-end, bad and thrown acknowledgements. Backoff timing: 0, 1.5, 3.5, 7.5, 11.5, 15.5 s with a 500 ms timeout and a 4 s cap. Stored positions resume, a new subscriber starts at the beginning, and a later position is never moved back. Unreadable and unwritable positions, and failed scans and lookups, are counted and read again whole. A malformed outbox entry is counted once, also when its read is retried. `stop()` during a delivery, during a read, and during a poll the timer started. Creation refusals, including the 289-byte tenant boundary.
- **Webhook and verifier.**
  - Webhook: 500 then 302, both retried, then 200; redirects not followed. An abort ends a hung delivery. An `https:` URL goes through TLS: a handshake against the plain-HTTP receiver fails. URL, key, clock and scope refusals, and the default name.
  - Verifier: header forms, key rotation, the body as bytes or text, the tolerance option, the default clock, 16 malformed signed bodies, extra fields dropped, option refusals.
  - The package entry exports `verifyHoldWebhook`.
- **No sleeps.** Timing uses `vi.useFakeTimers` (setTimeout, clearTimeout and Date only) or hand-moved clocks. The suite runs in under 1 s and passed 10 of 10 consecutive runs.
- **Coverage.** All three new files are at 100% statements. `delivery.ts` has 98.72% branches: one sort-comparator direction is not reached, and neither is the "delivery with no events" case below.

## Deviations

1. **Tenant scoping reads the hold record; it adds no field to the outbox.** `HoldEvent` and its outbox entry carry no tenant. Adding one would mean changing every event writer (`admit.ts`, `hold-store.ts`, `approvals/queue.ts`, `approvals/run.ts`, `plan-store.ts`), none of which this plan may touch, and 18-12 is changing two of them now. It would also break 18-11's R1-1 property: the outbox is never pruned, so a tenant in it would outlive the tombstone, after which the store must hold nothing of the caller. The record also gives what the event lacks: a call hold's `alsoApprovedBy`, which rule AR lets decide. **Consequence:** an event read after its hold's tombstone (only if the duty was down for more than about 24 h) reaches no one and is counted as `unscoped`.
2. **Dead-letter scope is a hook, `deadLetterRole(tool)`.** The duty has no rulebook. The role is added when the event's status is `uncertain` or the record carries `deadLetterUntil`, so it covers `hold.uncertain` and the settle and re-dispatch events after it. Events of the hold that are read only after it became a dead letter also reach the role, since it owns the hold by then. This depends on a settled or re-dispatched record keeping `deadLetterUntil`; today's `hold-store.ts` keeps it. Carry item for 18-12.
3. **No store change.** `StateStore` has no read-after-version, so each poll scans `outbox/` (in the memory store, every key, then a sort). This is fine for the test-only memory store; Phase 19 should give the journal a tail read. Nothing in `src/state` or `src/keys` changed.
4. **Delivered `seq` is the store version.** Stored events keep `seq: 0` (`records.ts`).
5. **A delivery with no events and only `missed` can't arise here.** Overflow keeps the newest `backlog` events, so a missed count always travels with kept events. The ADR's "a loss is reported even in silence" still holds: the count goes out at the next retry with no new event needed (EV-1 tests both forms). The code path stays as a guard, and the receiver accepts such a delivery.
6. **`HoldEventSubscriber` lives in `src/events/delivery.ts`.** `contracts.ts` is outside this plan; it moves at the Phase 20 revision, like the store types (18-05).
7. **`webhookSubscriber` and `createHoldEventDelivery` are not on the package entry.** The webhook key is a deployment key loaded at startup, so webhooks are built by the wiring from config (carry item). Only the receiver side is public.
8. **No separate in-process callback helper.** ADR-004's "in-process callback" is any object implementing `HoldEventSubscriber`.
9. **HMAC-SHA-256**, not the deployment's hash setting (sha384). Webhook receivers in other languages expect SHA-256. The `v1=` prefix leaves room for another algorithm later.
10. **`http:` only to loopback.** This is stricter than the plan. Hold IDs, timing and status in cleartext tell an observer about approval activity (RT-25). It needs a CTO decision; relaxing it is one condition.
11. The brief cited D-18-43 for keeping key bytes separate between purposes. That rule is `assertDistinctPurposes` in `src/keys/provider.ts`, already present; the `webhook` purpose was already declared. Nothing changed there.

## ADR-004 change log for Phase 20 (D-18-14)

1. **`HoldEvent.seq`.** It is the store version of the batch that wrote the outbox entry. The stored entry carries 0 until Phase 19's journal assigns it at write time.
2. **`HoldEventSubscriber.scope`.** It is matched against the hold record with rule AR rules 2 and 3: tenant, call-hold `approverRole` plus `alsoApprovedBy`, plan-hold `approverRoles`. The tool's dead-letter role is added for dead letters (status `uncertain`, or a record with `deadLetterUntil`). Holds with no tenant, or with a record gone or past its tombstone, reach no subscriber. A scope needs a canonical tenant (≤ 289 bytes) and at least one role. Subscriber names are unique and at most 128 characters.
3. **Webhook wire details** ("not in v0"):
   - headers `mcpack-webhook-timestamp`, `mcpack-webhook-key-id` and `mcpack-webhook-signature` (`v1=` + hex HMAC-SHA-256 of `<ts>.<body>`);
   - body `{ events, missed }`;
   - 2xx acknowledges; redirects are not followed; `https:` or loopback `http:` only;
   - retry 1 s doubling to 60 s; delivery timeout 30 s; backlog 1,000; 100 events per delivery; poll 1 s.
4. **Outbox internals** ("not in v0"): acknowledged positions at `outbox-cursor/<encoded name>` = `{ v: 1, seq }`. A subscriber without one starts at the beginning of the outbox.
5. **Receiver contract.**
   - `verifyHoldWebhook(options) → VerifyHoldWebhookResult`; rejections are `malformed | unknown_key | bad_signature | stale | replayed`.
   - `seen` is a `Map<string, number>` holding signatures and event IDs until the delivery leaves the tolerance.
   - Duplicate events are dropped from `events` and counted in `duplicates`.
6. **"Core ships an in-process callback":** any `HoldEventSubscriber` object; no helper.
7. **`HoldEventSubscriber`** moves from `src/events/delivery.ts` to `contracts.ts`.

## Public API additions (package entry)

- `verifyHoldWebhook` (function).
- Types: `VerifyHoldWebhookOptions`, `VerifyHoldWebhookResult`, `HoldWebhookRejection`, `HoldWebhookHeaders`, `HoldEventSubscriber`, `HoldEvent`, `HoldEventType`.

`HoldEvent`, `HoldEventType` and `HoldEventSubscriber` are ADR-004's names; `verifyHoldWebhook` is the plan's and the board list's (board-visible item 4).

## Carry items

- **18-13 / 18-15, wiring in `src/serve.ts`** (not touched here):
  - **Config.** A config shape for subscribers, for example `holdEvents: { webhooks: [{ name?, url, scope }], subscribers?: HoldEventSubscriber[] }`.
  - **Building it.**
    - Build each webhook with `webhookSubscriber({ …, keyRing: keys.webhook, now: gate clock })`.
    - Then call `createHoldEventDelivery(store, subscribers, { contentKey, now: gate clock, deadLetterRole: (tool) => rulebook.tools[tool]?.deadLetter?.role })`.
    - `start()` after the keys load; `stop()` in the handle's `destroy()`; `status()` into metrics.
    - One duty per process until Phase 19's duty locks.
  - **Board-visible item 6** (outbound webhook calls) is now concrete; 18-21 presents it.
- **18-15, the reference connector:**
  - Keep one `seen` `Map` for the receiver's lifetime.
  - Pass the raw body bytes and cap the body size.
  - Answer 2xx to an accepted delivery, duplicates included.
  - On a processing error, delete the delivery's event IDs from `seen` before answering an error.
  - The docs give the header names, the signed string, the tolerance and the loopback-only `http:` rule.
- **18-12:** keep `deadLetterUntil` (or another marker) on a call-hold record after a dead letter is settled or re-dispatched, so those events still reach the dead-letter role.
- **Phase 19:**
  - a tail or read-after-version read of the outbox instead of a full `outbox/` scan per poll;
  - outbox pruning or compaction (entries are never deleted today, so the scan grows);
  - the delivery duty under duty locks and epochs (ADR-001 §4.7 item 8);
  - the journal writing `seq`;
  - webhook key IDs and check values in the configuration fingerprint (item 10).

## For the CTO

1. Accept scoping from the hold record, with no tenant in the outbox (deviation 1)?
2. `http:` only to loopback, or an opt-in for internal plain-HTTP hosts (deviation 10)?
3. A subscriber with no stored position starts at the beginning of the outbox: at least once, reported as `missed` past the backlog. The alternative is starting at the head.
4. The dead-letter role rule and its dependency on 18-12 (deviation 2).
5. Keep `webhookSubscriber` internal until the wiring, or export it now (deviation 7)?

## Gates (Node 22.23.3)

- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass. `cmp README.md docs/docs.md` reports no difference.
- `npm run test:coverage`: 58 files, 2,744 tests pass (2,720 before, plus 24).
  - Statements 99.77% (6,124 / 6,138; branch baseline 99.75%). The same 14 statements are uncovered as before.
  - Branches 98.68%, functions 99.59%, lines 99.94%.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (unchanged).
- The plan's verify loop passes: EV-1 and EV-2 are present.
- `npx tsx test/harness/ph2-timing.ts` exits 0 (PASS, 3 repeats).
- `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0. Quick runs are not judged.
  - Gp′ − B1′ HL: 0.382 ms (N=1), 23.24 ms (N=32).
  - G0′ − B1′ HL: 0.097 ms (N=1), −0.799 ms (N=32).
  - Delivery is not wired, so the call path is unchanged; 18-11 measured the base at 21.8 to 24.8 ms for N=32 in quick mode on this machine.
- The privacy grep over tracked files and every commit message prints nothing. There are no absolute local paths.
