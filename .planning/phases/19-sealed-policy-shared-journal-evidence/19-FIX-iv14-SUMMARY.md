---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-iv14
kind: fix (not a numbered plan); security
status: complete; CTO decisions recorded (2026-12-10); on the 19-18 board list as security fixes, with one known limitation
---

# 19-FIX-iv14 Summary: the key set's age and the verifier's clock (`packages/mcpack-oidc`)

`test/identity-http.test.ts` SC2 IV-14 ("a retired key is refused once the key cache passes its maximum age") failed once in the CTO's merge gate under load, with `expected 200 to be 401`. It passed 6 of 6 alone.

**The cause is environmental, but it exposed two bounded weaknesses in the verifier's key cache, both fixed here:**
- **R1:** a backward step of the system clock let a retired key verify past the maximum age.
- **R2:** a key set's age counted from the end of its fetch, not its start.

**A sweep of the rest of the code** found one same-shaped weakness in the same package, also fixed: token expiry on a clock that could go back. It found one bigger one, carried to Phase 20 as a known limitation: the webhook replay window (below).

There is no public API change and no new dependency. Nothing under `src/` changed.

## The WSL2 clock (for D-18-51 and the judged latency runs)

**On the board machine, the system clock steps backwards about 2.6 s every 32 s:**
- the kernel log has 532 `Time jumped backwards` lines from journald, and syslog has 9,192 `Clock change detected` lines from `systemd-resolved`, about two a minute;
- a 2-minute probe sampled `Date.now()` against `performance.now()` every 20 ms. It saw three backward steps, −2,595, −2,544 and −2,559 ms, at 32, 64 and 97 s.

**Between steps, the two clocks advance together; only the steps separate them.** Over 120 s of monotonic time, the wall clock advanced 112.2 s.
- The VM's clocks run about 7% fast against the host. 19-01 measured 10.8% for `hrtime`.
- The host's time sync pulls the wall clock back in steps. If each step brings it back to the host's time (an inference from the steps' direction and size), the wall clock is ahead of true time by 0 to about 2.6 s, in a sawtooth, and never behind it.

**What it means:**
- **D-18-51 (the gate clock):** the high-water mark freezes gate time for about 2.4 s after each step (the fast clock catches up). Steps stay under the 5 s alarm tolerance. Because the wall clock is never behind true time here, the gate's time never is either: expiries are never late against true time. The freeze only removes the overshoot. `metrics().clock.largestStepMs` should read about 2,600 on this machine.
- **Judged latency runs:** the harness times calls with `performance.now()`, which steps don't touch, so no run sees a jump. But absolute durations read about 7–11% long.
  - Both sides of a judged comparison are inflated alike, and F as well.
  - In `d ≤ base + 2F`, that tightens the fixed `base` part by about the same 7–11%; the 2F part scales with d.
  - So a judged run on this machine is slightly stricter than its limits.
  - The per-run drift 19-16 records is near 0 without a step and about −2.6 s divided by the run's length with one.
- **Any code that measures an interval on the wall clock** can see it shortened by up to one step. That is R1 below.

## How the flake happened

IV-14's clock was `Date.now() + clockOffsetMs`, with a margin of 1,000 ms past the maximum age. If a step landed between the key set loading and the check, and less than about 1.6 s passed in between, the verifier read 599.4 s instead of 602 s. The cache still counted as fresh, and the retired key verified: a 200. That is rare alone and more likely under load.

**Not the cause** (checked first):
- no stale-while-revalidate: a stale cache waits for the refresh;
- no fallback to the old set after a failed or slow refresh;
- a request that joins a refresh in flight re-checks freshness after it;
- MCPack's identity layer caches no tokens;
- the signature cache only hits for the very key `keyFor` serves now.

## The fixes

| | Weakness | Fix | Where |
|---|---|---|---|
| R1 | A key's age was measured on the system clock only. A backward step shortened it, so a retired key verified up to one step past the maximum age (about 2.6 s here; the size of a step anywhere) | Ages count on two clocks and the larger wins: the system clock, never below the latest value read (D-18-51's rule), and the monotonic clock (`performance.now()`, unaffected by steps). A forward step or a suspend (the monotonic clock stops) still ages keys through the system clock. Where the monotonic clock runs fast, keys expire early, which fails closed | `jwks.ts` (`#instant`, `#since`, `Instant`; internal option `monotonic`) |
| R2 | `#loadedAt` was stamped when a fetch completed. A key the issuer retired while the fetch was in flight verified for one maximum age from the fetch's end: up to the fetch's duration longer (at most `timeoutMs`, default 5 s, at most 30 s) | `#loadedAt` (and `#lastFetchAt`) are the fetch's start, on both clocks. Edge case: a `maxKeyAgeMs` shorter than a fetch makes the keys stale on arrival, which fails closed | `jwks.ts` `#refresh` |
| Sweep | The token checks (`exp`, `nbf`, `iat`) and the verified-signature cache's expiry read the raw `now()`. After a backward step, an expired token could verify again | The verifier's clock is `nonDecreasing(now)`: never below the latest value it returned. It is shared by the token checks, the signature cache and the key caches | `index.ts` |

**Deviation from the CTO's instruction for R1.** The instruction was `max(last, now())`, which is a high-water mark on the system clock. I implemented it and it wasn't enough; R1's regression test still failed. A high-water mark keeps the clock from going backwards, but it doesn't restore lost time. After a step, time freezes until the raw clock catches up, so the key's age gains nothing meanwhile: the same extension, frozen instead of rewound. In IV-14's own sequence (load, step back, then `+601 s`), every read after the step is still 2.6 s short. The two-clock rule above fixes it, and the system clock keeps the high-water mark as instructed. **The CTO accepted it** (decision 1).

## Tests

**IV-14 (`test/identity-http.test.ts`)** now uses a monotonic clock, `performance.timeOrigin + performance.now() + clockOffsetMs`, so the wall clock never reaches it.

**Regression tests.** Each one fails without the fix and passes with it. Both runs were made by restoring the unfixed file and then the fixed one.

| Test | Without the fix | With it |
|---|---|---|
| `test/oidc-key-age.test.ts` control: IV-14's sequence, no step | pass (a baseline passes either way) | pass |
| `test/oidc-key-age.test.ts` R1: the same with a 2.6 s backward step (monotonic time through a `performance.now` spy) | **fail**: `expected true to be false` | pass |
| `test/oidc-key-age.test.ts` R2: a JWKS fetch held open while the issuer retires the key | **fail**: `expected true to be false` | pass |
| `jwks.test.ts` IV-11: a backward step can't keep a retired key (two clocks; R1) | **fail** | pass |
| `jwks.test.ts` IV-11: a step back after a failed refresh brings no stale key back (high-water mark; R1) | **fail** | pass |
| `jwks.test.ts` IV-11: a key set's age counts from its fetch's start (R2) | **fail** | pass |
| `jwks.test.ts` IV-11: `monotonic`, when given, must be a function | **fail** | pass |
| `verifier.test.ts`: an expired token stays refused when the clock steps back (sweep) | **fail**: `expected undefined to be an instance of OAuthError` | pass |

**One existing expectation changed.** `verified-token-cache.test.ts`, "nbf is still enforced on a hit (the clock moved back)", moved the verifier's injected clock backwards to make a cached token "not yet valid". The verifier's clock can't go back any more. The test now asserts that the token stays valid and is served from the cache. That `nbf` runs on the cache-hit path is still tested at the JWS layer: the hit-path table seeds an entry and expects `token not yet valid`.

## The sweep: wall-clock security decisions elsewhere (`src/`, `packages/`)

From a read-only audit, then checked here:

| Site | Decision | Clock | Backward step | Action |
|---|---|---|---|---|
| `packages/mcpack-oidc/src/jws.ts` `exp`, `nbf`, `iat`; `signature-cache.ts` expiry | token time claims; reuse of a verified signature | the verifier's `now` (default `Date.now`) | `exp`: an expired token valid again (fails open). `nbf`/`iat`: fails closed, mostly inside the skew | **fixed** (same shape, same package): `nonDecreasing(now)` |
| `src/events/verify.ts` `verifyHoldWebhook`, the `seen` pruning and replay check | webhook replay protection | caller's `now` (default `Date.now`); the approval connector passes its own, also `Date.now` | **fails open.** Pruning drops entries whose `until < now`. After a step back, a captured delivery whose window ends inside the step's gap is fresh again and no longer in `seen`, so the replay is accepted. The window is about one step at the end of the 300 s tolerance. Events carry no authority, but `onEvent` sees the duplicates, and "a captured delivery can't be replayed" (`connector.ts`) is broken | **carried to Phase 20** (CTO decision 3; a known limitation on the 19-18 board list). The fix needs state kept beside the caller's `seen` map, such as a high-water mark in a `WeakMap` keyed by it, or a pruning margin, in a public Phase 18 function |
| `src/handles.ts` session-handle idle TTL (`HandleStore`, `Date.now`) | expiry of a `ses_` handle | raw | a handle lives a few seconds longer. Harmless: it holds only the delivered-schema set, is owner-bound, and roles are checked separately | reported |
| `src/journal/duties.ts` liveness (`wallNow`) | when a copy may take over a duty | raw, against another process's heartbeat | fails closed (a takeover is delayed by the step). A forward step is the risky direction, and a private high-water mark would make a live holder look older | reported; not the same shape |
| `plan-store.ts`, `hold-store.ts`, `reserve.ts` | default `now = Date.now` | never reached in production: every caller passes the gate's clock | none today | reported: making `now` required would close it |
| `src/transport/auth-info.ts` | copies the token's `exp` to the SDK's auth info | the SDK's own comparison | not audited (SDK code) | reported |

Everything in the gate reads the gate clock and is protected: plans, holds, approvals, quotas, `requestState`, caller status, tombstones and commit deadlines.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm --prefix packages/mcpack-oidc run typecheck`, `typecheck:test` | pass |
| oidc `test:coverage` | 5 files, **421 tests passed, 100% statements** (601 / 601) |
| core `typecheck`, `typecheck:test`, `test:coverage` (one `&&` chain, 03:26–03:34 UTC) | 95 files, **4,050 tests passed, 99.51% statements** (14,546 / 14,617) |
| `npm run check:invisible`; `cmp README.md docs/docs.md` | 555 files clean; pass |
| The regression tests without and with the fix | above: each new test fails without and passes with it |
| Privacy: the private-terms check over tracked files and commit messages; no absolute local paths or host names; code-point scan of added lines | clean |

Branch `fix/19-iv14` from `feat/19-sealed-journal` at 9a0e606. Not pushed.

| Commit | Change |
|---|---|
| `33d349e` fix(oidc) | the key cache's two clocks and fetch-start stamping (R1, R2); the verifier's non-decreasing clock; the oidc regression tests |
| `38b496c` fix(oidc) | IV-14 on a monotonic clock; `test/oidc-key-age.test.ts` (control, R1, R2) |

This summary is the last commit.

## CTO decisions (2026-12-10)

1. **R1, the two-clock key age, accepted.** A key's age is the larger of its age on the system clock (with its high-water mark) and its monotonic age. It fails closed where the monotonic clock runs fast. On the board machine keys age about 7% fast, so the cache refetches slightly early, never late. A 600 s maximum age is about 560 s of true time there.
2. **The verifier's non-decreasing clock, accepted:** the token `exp`, `nbf` and `iat` checks and the verified-signature cache. So is the changed expectation in `verified-token-cache.test.ts`.
3. **The `verifyHoldWebhook` replay window is carried to Phase 20.** It needs new state in a public Phase 18 function, and events carry no authority.
4. **The reported-only items are carried** (below).
5. **The WSL2 notes stand as written.** That judged runs are slightly stricter on the board machine matters for 19-18.

## For the 19-18 board list

- **Security fixes** (`@llvs/mcpack-oidc`, unreleased, no public API change):
  - R1: a key's age on two clocks, so a backward wall-clock step can't keep a retired key;
  - R2: a key set's age from its fetch's start;
  - the verifier's non-decreasing clock: an expired token can't verify again after a step back.
- **Known limitation:** "a captured hold-event delivery may be replayed in a window about one clock step wide at the end of the 300 s tolerance, after a backward wall-clock step; events are notification-only."
- **For the judged latency runs:** on the board machine absolute durations read about 7–11% long (the VM's clocks run fast). That makes a judged run there slightly stricter than its limits (the WSL2 section above).

## Carry items (Phase 20)

- **`verifyHoldWebhook`'s replay window** (the known limitation above). Fix options: keep a high-water mark beside the caller's `seen` map (a `WeakMap` keyed by it), or prune with a margin of at least one clock step.
- **Session-handle TTL** (`src/handles.ts`, `HandleStore` on `Date.now`): a `ses_` handle lives a few seconds longer after a backward step. Harmless: it holds only the delivered-schema set, is owner-bound, and roles are checked separately.
- **Duty liveness** (`src/journal/duties.ts`, `wallNow`): fails closed, since a takeover is delayed by the step. A forward step is the risky direction; not the key cache's shape.
- **The `Date.now` defaults** in `plan-store.ts`, `hold-store.ts` and `reserve.ts`: never reached in production, since every caller passes the gate's clock. Making `now` required is a Phase 20 API decision.
- **The SDK's expiry check** on the auth info (`src/transport/auth-info.ts` copies the token's `exp`): not audited.

## ADR change log (D-19-37; not edited here)

- **ADR-004 / the OIDC adapter (Phase 17, D-17-13):**
  - a key set's age counts from its fetch's start, on the larger of the system clock (non-decreasing) and the monotonic clock;
  - the verifier's clock for token time claims and the verified-signature cache never goes below the latest value it read.
