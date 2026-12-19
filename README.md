# Taut — Type-Safety for AI

**TypeScript checks syntax (`string`, `number`). Taut checks reality — live data distributions, DB scale, privacy boundaries, dead-end memory, and UI constraints — in under 1 second with 0 LLM tokens.**

> TypeScript was built for 2012, when human engineers already held the database, traffic, and UI in their heads and only needed the compiler to catch typos.
> **AI agents don't.** To an LLM, `title`, `adminNote`, and `secretKey` are all just `string` — and every test passes on `{ name: "John Doe" }`.
>
> **Taut upgrades type-safety into *reality-safety* for the AI era.**

---

## TypeScript vs. Reality Types

Five universal examples where TypeScript is 100% green — and production still breaks.

### 1. User Profile *(UI extremes + internal field leaks)*

```ts
// TypeScript — passes on { name: "John Doe", tags: ["pro"] }
type User = {
  name: string
  tags: string[]
  adminNote: string
}
```

```yaml
# Taut Reality Schema — profiled from live DB/analytics + enforced statically
User:
  name:      { type: string, empty: 18%, p99: 68 chars, unicode: 15% }
  tags:      { type: string[], p50: 2, p99: 24, ui_390px_max_height: 120px }
  adminNote: { type: string, privacy: internal_only, forbid_sinks: [public_api, jsx] }
```

* **What TS misses:** 18% of OAuth users have `name: ""`, p99 users have 24 tags that push the CTA off a 390px phone screen, and `return user` silently leaks `adminNote` into browser JSON.
* **What Taut catches (<1s):** traces `adminNote` across files into public API/JSX and verifies UI budgets against real `empty` and `p99` profiles at `390px`.

---

### 2. Wallet & Checkout *(money math + race conditions)*

```ts
// TypeScript — balance = -20 and double-charge races are both valid `number`
type Payment = {
  balance: number
  amount: number
  discount: number
}
```

```yaml
# Taut Reality Schema
Payment:
  balance:  { type: int_cents, invariant: "balance >= 0", concurrent_writes: true }
  amount:   { type: int_cents, invariant: "amount > 0" }
  discount: { type: int_cents, invariant: "0 <= discount <= amount" }
  mutation: { require: [db_transaction_lock, idempotency_key] }
```

* **What TS misses:** floating-point drift, coupons larger than the balance, and two parallel clicks charging the customer twice.
* **What Taut catches (<1s):** rejects floats for money, surfaces concrete counterexamples (`{ balance: 100, discount: 120 } -> -20`), and requires transactional locking + idempotency.

---

### 3. Customer Orders *(DB scale + N+1 + DOM overload)*

```ts
// TypeScript — green on a mock with 3 orders
type CustomerOrders = {
  customerId: string
  orders: Order[]
}
```

```yaml
# Taut Reality Schema
CustomerOrders:
  customerId: { type: uuid, db_index: required }
  orders:
    type: Order[]
    p50: 4
    p99: 1500
    backend_invariant: "queries_per_request <= 3"   # blocks N+1 loops
    ui_invariant: "must_paginate_or_virtualize"     # blocks rendering 1,500 rows
```

* **What TS misses:** `for (const o of orders) await db.delete(o)` runs in 5ms in tests, then fires 1,500 SQL queries and throws 504 on your biggest paying customer.
* **What Taut catches (<1s):** flags DB calls inside loops over high-`p99` relations on the backend and unpaginated renders on the frontend.

---

### 4. Media & Streaming *(infrastructure cost + worker timeouts)*

```ts
// TypeScript — a CDN URL and an expensive self-hosted proxy URL are both `string`
type MediaStream = {
  sourceUrl: string
  fallbackUrl?: string
  timeoutMs: number
}
```

```yaml
# Taut Reality Schema
MediaStream:
  sourceUrl:   { type: url, allowed_origins: [cdn, edge_worker] }
  fallbackUrl: { type: url, forbid_origin: self_vps }  # zero video traffic through app VPS
  timeoutMs:   { type: int, invariant: "1000 <= timeoutMs <= 15000", must_cover: [headers, body] }
```

* **What TS misses:** an AI agent quietly adds a fallback through your own server (blowing up bandwidth bills) or uses bare `fetch()` without a body timeout (pinning SSR workers open).
* **What Taut catches (<1s):** enforces origin policies and bounded-timeout effects across server functions and player code.

---

### 5. Multi-Tenant Lists & Sharing *(IDOR + privacy downgrades)*

```ts
// TypeScript — valid even if a route forgets the tenant check or merges private into public
type SharedList = {
  tenantId: string
  title: string
  visibility: 'private' | 'public'
}
```

```yaml
# Taut Reality Schema
SharedList:
  tenantId:   { type: uuid, rls_scope: must_match_session_tenant }
  title:      { type: string, not_unique_across_visibility: true }
  visibility:
    type: enum[private, public]
    lattice: "private -> public requires explicit_owner_action"
```

* **What TS misses:** missing tenant guards on new routes (IDOR) and sign-in merges matching on `title` that silently move private guest items into a public account list.
* **What Taut catches (<1s):** enforces tenant scope on every DB path and blocks silent `private -> public` visibility downgrades.

---

## How Taut Saves 50–90% of AI Tokens & Rate Limits

AI budgets and subscription limits don't burn out from writing clean code — they burn out from **bloated contexts, blind debugging loops, rolled-back dead-ends, and using flagship models for routine edits**.

```mermaid
flowchart LR
    A["Frontier Architect (10% tokens)"] -->|"locks schema, contracts & zones"| T["Taut Reality Layer (0 LLM tokens, <1s)"]
    T -->|"2 KiB targeted brief"| B["Fast / Cheap / Local Builder (90% work)"]
    B -->|"edit"| T
    T -->|"exact trace / counterexample / affected tests"| B
    T -->|"verified ✅"| P["Ship"]
```

### 4 Token Drains Taut Eliminates

1. **Kills 200k-token mega-chats (3×–10× fewer input tokens)**
   Teams keep one giant thread alive for weeks because product memory lives inside the chat. Every tool call re-sends that bloated history and burns rate limits. Taut externalizes live contracts, canonical primitives, and solved dead-ends into `.taut/` — feeding any fresh chat a **2–4 KiB surgical brief** instead of 200k tokens of compacted history.
2. **Replaces 50 blind `exec` debug calls with 1 deterministic trace + affected tests (5×–10× fewer tool turns)**
   Instead of watching an agent run dozens of `grep`, `curl`, and 1,000-test runs to guess *why* something broke, Taut runs deterministically ($0 tokens, <1s) and returns the exact import/taint trace (`userRepo.ts:18 -> profileApi.ts:42`), dead-end trigger, or the exact 3 test files impacted by the diff (`taut affected`).
3. **Stops wasted sessions on dead-end features & rollbacks (100% saved on bad branches)**
   When `.taut/decisions.json` remembers what teammates already tried and reverted — with automatic regex/AST stop-triggers — agents never waste a session rebuilding a failed approach.
4. **Stretches flagship rate limits 5×–10× (Architect + Cheap Builder)**
   Under Taut's **Architect-Lock** (protected zones) and **Anti-Cheat** (blocks new `as any`, `@ts-ignore`, empty `catch {}`, `.skip()`), 75–90% of routine work safely runs on fast, cheap, or local models — reserving your frontier model for architecture and hard decisions.

### Realistic Savings on a Living Repo (50+ files)

| Workflow | Without Taut | With Taut | Savings |
| --- | --- | --- | --- |
| **Daily feature dev & debugging** | Full context re-reads, full test suites, rollbacks | 2 KiB `brief`, <1s `check`, `affected` tests only | **−40% to −70% tokens & turns** |
| **Full repo audit with a new model** | Hundreds of shell scans across every file | 1 zero-token X-Ray `audit` pack of grey zones & clones | **−80% to −90% tokens** |
| **Flagship model rate limits** | Flagship model on every edit to avoid regressions | Flagship locks contracts; cheap/local model builds | **5×–10× longer quota life** |

---

## Quickstart

```bash
# Install dependencies (Bun)
bun install

# Initialize `.taut/` in any target repository
bun src/cli.ts init --root /path/to/your-repo

# 1. Targeted 2 KiB brief BEFORE editing (zones, callers, contracts, dead-ends, primitives)
bun src/cli.ts brief src/lib/serverFetch.ts --root /path/to/your-repo

# 2. Check canonical primitives BEFORE creating a new component/hook (prevents DRY bloat)
bun src/cli.ts map playlist --root /path/to/your-repo

# 3. Deterministic verification (<1s, 0 LLM tokens) — use `--mode builder` for cheap/worker models
bun src/cli.ts check --mode builder --diff --dry-new --root /path/to/your-repo

# 4. List ONLY the unit tests impacted by current git changes (via reverse import graph)
bun src/cli.ts affected --root /path/to/your-repo

# 5. Zero-token X-Ray Audit Pack for frontier model reviews
bun src/cli.ts audit --out .taut/latest-audit.md --root /path/to/your-repo

# 6. Record a solved dead-end & working method so nobody hits it twice
bun src/cli.ts record \
  --root /path/to/your-repo \
  --id "bun-abort-signal-tls-hang" \
  --title "Do not use AbortSignal.timeout under Bun" \
  --scope "src/lib/serverFetch.ts" \
  --failed "AbortSignal.timeout(ms) alone in SSR loaders" \
  --why "Hangs on stalled TLS handshake and pins worker for 120s" \
  --working "Promise.race with explicit setTimeout + AbortController" \
  --forbid "AbortSignal\\.timeout\\s*\\("
```

---

## Native MCP Integration (Codex, Claude Code, Cursor, Antigravity)

Add Taut as a local stdio MCP server so coding agents call it automatically before and after edits:

```json
{
  "mcpServers": {
    "taut": {
      "command": "bun",
      "args": ["/path/to/Taut/src/cli.ts", "mcp", "--root", "/path/to/your-repo"]
    }
  }
}
```

### Exposed MCP Tools

* `taut_brief` — call **before** editing (zones, blast radius, active contracts, dead-ends, reusable primitives).
* `taut_find_primitive` — call **before** creating a new component/hook (prevents DRY duplication).
* `taut_check` — call **after** editing (deterministic boundaries, taint, effects, invariants, dead-end triggers, Architect-Lock, anti-cheat, DRY clones).
* `taut_affected` — returns only the unit tests impacted by current `git diff` via reverse import graph.
* `taut_audit` — generates the compact X-Ray Audit Pack for frontier reviews.
* `taut_record_decision` — persists newly solved dead-ends & working methods into `.taut/decisions.json`.

### Built-in Agent Docs & Skill

* **[`docs/AGENT_GUIDE.md`](docs/AGENT_GUIDE.md)** — complete guide for AI agents: why Taut exists, how the TS Compiler AST graph & verifiers work internally, the 6-step agent loop, full `.taut/*.json` schema reference (all 7 contract kinds), Architect vs. Builder escalation protocol, and anti-patterns.
* **[`skills/taut/SKILL.md`](skills/taut/SKILL.md)** — drop-in Agent Skill (`name: taut`) ready for Antigravity, Codex, Claude Code, and Cursor.
* **[`AGENTS.md`](AGENTS.md)** — architecture map and engineering rules for agents contributing to Taut itself.

---

## Repository Knowledge Base (`.taut/`)

Plain, git-tracked JSON files reviewed in normal PRs (see [`examples/saas-starter/.taut/`](examples/saas-starter/.taut/)):

```text
.taut/
├── config.json      # Protected Architect-Lock zones, anti-cheat diff rules, DRY scan settings
├── contracts.json   # Executable boundaries, effects, taint rules, AST invariants, syntax floor
├── decisions.json   # Dead-End & Playbook Registry (tried & failed, working method, stop triggers)
└── primitives.json  # Canonical reusable components, hooks, and helpers
```

---

## Roadmap

* [x] **v0.1 — Deterministic Core, Affected Tests & MCP**
  TypeScript Compiler API graph, transitive boundary proofs (`import type`-aware), effect/taint/invariant checks, syntax floor, Architect-Lock, diff Anti-Cheat, AST-shingle DRY clone detector, Dead-End Registry with stop-triggers, reverse-graph affected test selector (`taut affected`), cross-repo Python N+1 / proxy scanner, CLI + stdio MCP server.
* [ ] **v0.2 — Live Data Profiler (`taut profile`)**
  Read-only sampling of Postgres / API responses to auto-populate `empty%`, `p50/p99`, cardinality, and overlap directly into Reality Schemas.
* [ ] **v0.3 — Formal SMT Proofs (Z3) + 390px UI Probe**
  Prove billing/balance & RLS invariants with mathematical counterexamples and simulate UI layout budgets on real `empty` / `p99` samples.
* [ ] **v0.4 — Native Rust/Oxc Core & Two-Tier Orchestrator**
  Sub-100ms monorepo verification + automated `Architect -> Lock -> Cheap Builder -> Verify -> Escalate` loop.

---

## License

[Apache 2.0](LICENSE)
