---
template: home.html
title: MCPack — RBAC for MCP Servers
hide:
  - navigation
  - toc
---

<div class="mp-features">
  <div class="mp-card">
    <div class="mp-card__icon mp-card__icon--roles">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M12 1 3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5zm0 6c1.4 0 2.8 1.1 2.8 2.5V11c.6 0 1.2.6 1.2 1.3v3.5c0 .6-.6 1.2-1.3 1.2H9.2c-.6 0-1.2-.6-1.2-1.3v-3.5c0-.6.6-1.2 1.2-1.2V9.5C9.2 8.1 10.6 7 12 7m0 1.2c-.8 0-1.5.5-1.5 1.3V11h3V9.5c0-.8-.7-1.3-1.5-1.3"/></svg>
    </div>
    <h3 class="mp-card__title">Two-Layer RBAC</h3>
    <p class="mp-card__text">Discovery layer: agents only see tools their role permits. Execution layer: <code>tools/call</code> blocked for out-of-role tools. The error says "Unknown tool" — invisible, not just blocked.</p>
  </div>
  <div class="mp-card">
    <div class="mp-card__icon mp-card__icon--search">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M9.5 3A6.5 6.5 0 0 1 16 9.5c0 1.61-.59 3.09-1.56 4.23l.27.27h.79l5 5-1.5 1.5-5-5v-.79l-.27-.27A6.52 6.52 0 0 1 9.5 16 6.5 6.5 0 0 1 3 9.5 6.5 6.5 0 0 1 9.5 3m0 2C7 5 5 7 5 9.5S7 14 9.5 14 14 12 14 9.5 12 5 9.5 5"/></svg>
    </div>
    <h3 class="mp-card__title">Lazy Discovery</h3>
    <p class="mp-card__text">Agents search for tools by keyword instead of receiving every schema upfront. 5-tier scoring surfaces the most relevant results. Role-scoped by default.</p>
  </div>
  <div class="mp-card">
    <div class="mp-card__icon mp-card__icon--session">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M12 3c-4.97 0-9 4.03-9 9s4.03 9 9 9 9-4.03 9-9-4.03-9-9-9m0 16c-3.86 0-7-3.14-7-7s3.14-7 7-7 7 3.14 7 7-3.14 7-7 7m.5-11H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>
    </div>
    <h3 class="mp-card__title">Session Memory</h3>
    <p class="mp-card__text">Within an opt-in session, schemas already delivered are returned as references on later searches. No duplicate payloads across the session lifetime.</p>
  </div>
  <div class="mp-card">
    <div class="mp-card__icon mp-card__icon--modes">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M9.4 16.6 4.8 12l4.6-4.6L8 6l-6 6 6 6zm5.2 0 4.6-4.6-4.6-4.6L16 6l6 6-6 6z"/></svg>
    </div>
    <h3 class="mp-card__title">Wrap or Build</h3>
    <p class="mp-card__text">Wrap any existing MCP server in one line and add RBAC on top, or build a new server from scratch with roles baked in from the start.</p>
  </div>
</div>

---

## How It Works

<div class="mp-how">
  <div class="mp-step">
    <h4 class="mp-step__title">Define Roles</h4>
    <p class="mp-step__text">Map role names to allowed tool lists. <code>'*'</code> for admin access. Each caller gets a role: from its verified token over HTTP, or the configured one on stdio. A caller with no role sees no tools.</p>
  </div>
  <div class="mp-step">
    <h4 class="mp-step__title">Agents Search</h4>
    <p class="mp-step__text"><code>tools/list</code> returns <code>search_tools</code>, <code>declare_intent</code> and <code>call_tool</code>. Agents query with natural language. Results are filtered by role and ranked by relevance.</p>
  </div>
  <div class="mp-step">
    <h4 class="mp-step__title">Enforce on Execute</h4>
    <p class="mp-step__text">Even if an agent guesses a tool name, <code>tools/call</code> returns "Unknown tool" for anything outside their role. No leaking tool names. No "access denied" hints.</p>
  </div>
</div>

![The gate's decision pipeline. A tool call, direct or through call_tool, passes nine stages in order: 1 raw input and identity, 2 role, 3 check-back (a call carrying hold_id only reads its hold), 4 hard rules, 5 argument parsing, 6 plan, 7 your rules then the optional risk engine, 8 hold admission, 9 quota reservation then dispatch. The first stage that refuses decides. The call then runs and the agent gets the tool's result, or it is held and the agent gets a hold_id, or it is refused with a fixed text and a decision ID that never names the rule.](assets/diagrams/gate-pipeline-dark.svg#only-dark)
![The gate's decision pipeline. A tool call, direct or through call_tool, passes nine stages in order: 1 raw input and identity, 2 role, 3 check-back (a call carrying hold_id only reads its hold), 4 hard rules, 5 argument parsing, 6 plan, 7 your rules then the optional risk engine, 8 hold admission, 9 quota reservation then dispatch. The first stage that refuses decides. The call then runs and the agent gets the tool's result, or it is held and the agent gets a hold_id, or it is refused with a fixed text and a decision ID that never names the rule.](assets/diagrams/gate-pipeline-light.svg#only-light)

*MCPack 2.0 (in progress): every tool call passes the same nine stages; the first stage that refuses decides whether it runs, is held or is refused.*

---

## Token Reduction: A Side Effect Worth Measuring

RBAC scopes what agents see, so they load only the schemas they need. How much that saves depends on how many tools the server has and how narrow the query is.

Measured **2026-12-06** on Stripe's hosted MCP server (`stripe-mcp` 1.0.0, through `@stripe/mcp` 0.3.1 and 0.3.4), which exposes **9 tools**. Five queries, each in a fresh MCPack session. Character-based estimates: tokens ≈ characters of serialized JSON ÷ 4.

| Query | Without MCPack | Keyword | Hybrid (MiniLM) |
|-------|----------------|---------|-----------------|
| create a payment | 6,361 est. tokens | 5,110 (**19.7%** less) | 2,728 (**57.1%** less) |
| manage customers | 6,361 | 1,069 (**83.2%** less) | 2,277 (**64.2%** less) |
| subscription billing | 6,361 | 3,371 (**47.0%** less) | 4,648 (**26.9%** less) |
| issue refund | 6,361 | miss: no tools returned | 2,345 (**63.1%** less) |
| list invoices | 6,361 | 4,761 (**25.1%** less) | 4,997 (**21.4%** less) |
| **Aggregate** | | **43.8%** less (4 queries, 1 miss) | **46.6%** less (5 queries) |

<small>A miss is not counted as a saving. On 2026-03-22 (v1.0), the same keyword queries saved 80.7% against the 28 per-resource tools Stripe's server exposed then (character-based estimate); Stripe has since replaced those tools, so that figure can't be reproduced. Details in the <a href="docs/#token-reduction-a-side-effect-worth-measuring">documentation</a>.</small>

<div class="mp-footer-cta">
  <a href="docs/" class="mp-btn mp-btn--primary">
    <span>Read the Docs</span>
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 8h10M9 4l4 4-4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </a>
  <a href="https://github.com/LoomLabs-Venture-Studio/mcpack" class="mp-btn mp-btn--ghost">
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>
    <span>View on GitHub</span>
  </a>
</div>
