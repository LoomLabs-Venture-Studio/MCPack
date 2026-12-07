# Labels used in the v2.0 planning documents

**Purpose:** the v2.0 design uses short labels for decisions, requirements, threats, findings and tests. This page says what each one means in plain words. Every v2.0 planning document also explains a label in words the first time it uses it, so this page is a reference, not a prerequisite.
**Written:** 2026-12-05, when milestone v2.0 opened (task A5).
**Sources:** `.planning/ROADMAP-v2-DRAFT.md` §4 for the decisions; the Phase 16 folder (`.planning/phases/16-sdk2-identity-spike/`) for everything else.

---

## 1. Board decisions D1 to D9

The roadmap draft numbered the nine big product decisions D1 to D9 (draft §4). `PROJECT.md` records the approved ones in its Key Decisions table, where six of them also have older names, `DEC-BOARD-06` to `DEC-BOARD-11`.

| Label | Older name | What was decided, in plain words | Status |
|---|---|---|---|
| **D1** | DEC-BOARD-06 | MCPack v2.0 is a secure gate for MCP tool calls, and it replaces the planned v1.2 Partner Hub. | Approved 2026-11-30 |
| **D2** | DEC-BOARD-07 | The core package ships the mechanism and simple reference implementations only. Production scoring engines, response detectors and storage backends live in separate adapter packages. | Approved 2026-11-30 |
| **D3** | DEC-BOARD-08 | Evolve this repository into 2.0.0 instead of starting again: keep the engine, search, roles and analytics code, and replace the transport layer (`wrap.ts`, `build.ts`). | Approved 2026-11-30 |
| **D4** | DEC-BOARD-09 | Which MCP SDK and protocol version to build on. The target was SDK 2.x and protocol revision 2026-07-28, provided at least two of Claude Desktop, Claude Code and Cursor passed a client test. | Approved 2026-11-30 as provisional. **Outcome 2026-12-05:** the test bar was not met, because only Claude Code speaks 2026-07-28. The board chose option (a): ship v2 on SDK 2.x, which also serves older (2025-era) clients, and keep v1.1.x available with 6 months of security fixes (ADR-002 §1, §4) |
| **D5** | — | Deployment shape: **build mode first** (the developer builds the server with MCPack). Wrap mode stays, rebuilt as an in-process proxy that uses only public SDK interfaces. Proxy mode is supported but secondary; a standalone gateway comes later. | Decided 2026-12-05 (ADR-002 §2, §4 decision 5) |
| **D6** | DEC-BOARD-10 | Identity: **MCPack checks who is calling and never issues identity.** No identity provider, credential store or agent registry inside MCPack. | Approved 2026-11-30; the board signed off the public identity types `Principal` and `VerifiedToken` on 2026-12-05 (ADR-004 decision 1) |
| **D7** | — | Language: stay on TypeScript. | **Confirmed by the board on 2026-12-05.** |
| **D8** | DEC-BOARD-11 | Where state lives (budgets, approvals, plans) so it survives restarts. Originally one process per deployment with a single-writer lock. **Revised 2026-12-05:** clients start several copies of a server (Claude Desktop starts at least two), so every copy of one deployment on one machine shares one journal file, taking an operating-system write lock for each write. The in-memory store is for tests only in enforce mode. Several machines sharing state need a later adapter. | Approved 2026-11-30, revised 2026-12-05 (ADR-001 §4.7) |
| **D9** | — | What happens when an evidence record can't be written. If the evidence buffer is full or the disk fails, enforce mode refuses gated calls (fails closed) and watch-only mode carries on and records a gap with a count of unrecorded decisions. | **Confirmed by the board on 2026-12-05.** The design is built into ADR-001 §4.4 and ADR-002 §3. |

## 2. ID families

| Label | What it is | Where it is defined |
|---|---|---|
| **R-1 to R-36** | The 36 **security requirements** the threat model places on the design (for example R-21, "identity comes only from a verified token or the configured static principal, in both protocol eras"). `REQUIREMENTS.md` maps each to exactly one v2.0 phase. | `16-THREAT-MODEL.md` §3 |
| **TM-01 to TM-73** | The 64 **threats** in the threat model, each with its mitigation, evidence and owning phase. The numbers have gaps. | `16-THREAT-MODEL.md` §2 |
| **RT-01 to RT-28** | The 28 **design gaps found by three red teams** on 2026-12-05. All are fixed in the ADRs; the board decided the nine that needed a decision. | `spike/redteam/CONSOLIDATED-FINDINGS.md` §2, §6 |
| **P-01 to P-19** | Red-team findings that affect **only the throwaway prototype**. The design already covers them; each needs a regression test. | same file, §3 |
| **A-1 to A-3** | Risks the red teams confirmed and the board **accepted** as residual. | same file, §3 |
| **F-1 to F-16, L-1 to L-15** | Findings of the **first QA review** of the Phase 16 spike (F for findings, L for lower severity). | `16-SPIKE-REPORT.md` §5 |
| **M1 to M6, NEW-M1 to NEW-M6, LOW-1 to LOW-7, LOW-A to LOW-G** | Findings of the **later QA rounds** on the ADR revisions. The LOW items still open are Phase 17 follow-ups. | `16-SPIKE-REPORT.md` §7; `CONSOLIDATED-FINDINGS.md` §6 |
| **Q1 to Q11** | The 11 **questions the Phase 16 spike answered**. | `16-SPIKE-REPORT.md` §1 |
| **S1 to S4** | Steps of the **D4 client test**: S1 discovery, S2 speaks protocol 2026-07-28, S3 gated call, S4 held-call retry. | `16-THRESHOLDS.md` §2.2 |
| **ADR-001 to ADR-004** | The four **accepted design records**: session identity and state; SDK target, modes and latency; plan binding; interface contracts. | Phase 16 folder |
| **H1 to H3** | The three items of the **v1.1.1 hygiene patch**: harness method, SDK floor, CI. | `ROADMAP-v2-DRAFT.md` §5 |
| **REQ-v2-…** | v2.0 **product requirements** (things to build that aren't threat-model requirements). | `REQUIREMENTS.md` |
| **D-17-01 onward** | Phase 17's **planning decisions** (locked, from the accepted design). They are not the board decisions D1 to D9; later phases use D-18-…, D-19-… and so on. | `17-CONTEXT.md` |
| **FU-01 to FU-19** | The **Phase 17 follow-ups**: the open items the spike report lists in §7 (FU-01 to FU-17) and two prototype findings assigned to Phase 17's tests (FU-18, FU-19), numbered so each maps to one phase. | `REQUIREMENTS.md` §3 |

## 3. Test ID prefixes

The ADRs name the tests later phases must pass. The prefix says what area a test covers.

| Prefix | Area | Defined in | Phase |
|---|---|---|---|
| **CT-1 to CT-4** | `call_tool`: a hidden, unknown or reserved inner tool name gets the same `Unknown tool` answer as a direct call | ADR-002 §1 | 17 |
| **RR-1 to RR-4** | Role resolution: no tool-named-like-a-role escalation, no crash on names like `constructor`, empty role set refused in enforce mode, cycles refused | ADR-004 decision 13 | 17 |
| **IV, IM, IE, IH, IA, SR, IG, LT** | Phase 17's own tests: token verifier, token-to-principal mapping, identity in both protocol eras, handles, approver-endpoint identity, static resolver, ingress edge, latency re-measure | `17-CONTEXT.md`, `17-VALIDATION.md` | 17 |
| **PH-1 to PH-5** | Plan recovery hints and secret automatic-approval caps | ADR-003 §1, §3 | 18 |
| **SP-1 to SP-4, PT-1 to PT-3** | Split actions and cumulative thresholds; targets named in plans | ADR-003 §3a | 18 |
| **H-1 to H-12** | Holds: expiry, policy change, caller-status hook, rules changed while pending | ADR-003 §5.8 | 18 |
| **RA-1 to RA-13** | Running an approved call: at most once, sealing, byte scans, record size | ADR-003 §5.8 | 18 |
| **CB-1 to CB-6** | The agent's check-back with `hold_id` | ADR-003 §5.8 | 18 |
| **FL-1 to FL-3** | Admission limits and floods | ADR-003 §5.8 | 18 |
| **AP-1 to AP-16** | Who may approve (rule AR): approver role, no self-approval, person key, tenant, audience | ADR-003 §5.2 | 18 |
| **RD-1 to RD-16** | Dead letters: uncertain runs, operator settlement and re-dispatch | ADR-003 §5.10 | 18 |
| **VW-1 to VW-3** | What an approver sees: target in full, invisible characters escaped | ADR-004 decision 10 | 18 |
| **EV-1, EV-2** | Hold events: scoped subscribers, signed deliveries | ADR-004 decision 11 | 18 |
| **AV-1 to AV-4** | Robustness of the inputs and the approver listener (oversized messages, malformed requests, port squatting, body limits) | ADR-003 §5a; `CONSOLIDATED-FINDINGS.md` §3 | 17 (ingress limits) and 18 |
| **test 7** | Phase 18's fuzz test of raw input (duplicate keys, prototype keys, nesting) | ADR-003 §5a | 18 |
| **T-L, T-D, T-C, T-R, T-S, T-T, T-K, T-I, T-M** | The durable journal: write lock, durable writes, corruption and checkpoints, restarts, size, time, duplicate keys, state tamper, several copies | ADR-001 §7 | 19 |
| **T-J1 to T-J6** | Journal forgery and the enforce-mode startup check (separate OS user) | ADR-001 §7 | 19 and 21 |

## 4. Terms

| Term | Meaning |
|---|---|
| **Protocol 2026-07-28** | The MCP specification revision of 2026-07-28. It removed protocol sessions (`Mcp-Session-Id`) and deprecated HTTP+SSE. |
| **2025-era client** | A client that still opens with the older `initialize` handshake (protocol 2025-11-25). Claude Desktop and Cursor did on 2026-12-05. SDK 2.x serves them through its stateless fallback. |
| **Principal** | The verified caller, built from a verified token (HTTP) or from configuration (stdio): issuer, subject, client, tenant, delegation chain and two keys (below). |
| **Budget key** | The key plans and budgets are charged to: issuer, tenant, subject and client. It stays the same when a token is refreshed. |
| **Person key** | The key for "the same human": the issuer plus a **stable person claim** the deployment configures per identity provider (for example Entra `oid`). Self-approval checks and per-person caps use it, so signing in through a second app doesn't make one person look like two (RT-03). |
| **Tenant namespace** | An operator-chosen name for each trusted identity provider. A tenant is compared only within its namespace, so equal tenant labels from different providers never match (RT-24). |
| **Audience** | The endpoint a token was issued for. A token must name exactly one audience, the endpoint's own, so one token can't serve both the agent endpoint and the approver API (RT-19). |
| **Enforce mode / watch mode** | Enforce mode blocks calls the rules refuse. Watch mode records every decision and blocks nothing on risk; identity and role checks still apply. Enforce mode requires the gate to run as a separate OS user that the AI agent can't become; otherwise the gate runs in watch mode (RT-01, board decision 2026-12-05). |
| **Hold** | A call the gate keeps for a person to approve. Once approved, the gate runs it itself, at most once; the agent checks back for the result. |
| **Dead letter** | A held call whose run ended with an unknown outcome. It is never re-run automatically; an operator settles it or re-dispatches it (kept 7 days). |
| **fsync_p99** | The 99th-percentile time to flush a write to disk on the deployment's own storage. The latency budget is 1 ms + 2 × fsync_p99, measured per machine. |
| **Evidence profile** | What an evidence record may hold in clear: `minimal` (keyed hashes only), `facts` (the default: the facts the rulebook declares, such as amount and target) or `raw` (also the raw arguments, an explicit opt-in). |
