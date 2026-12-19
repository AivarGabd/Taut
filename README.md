# Taut — Stop Burning AI Rate Limits & Tokens. Type-Safety for AI.

**Sub-second (`<1s`), `$0`-token deterministic guardrails, 2 KiB context briefs, dead-end memory, and affected-test slicing for AI-coded TypeScript repositories.**

> Most AI coding limits don't burn on writing new code. They burn on **150k-token mega-chats**, **50 blind `grep`/debug turns**, **running 1,000 tests for a 5-line edit**, and **cheap models sneaking in `as any` or repeating solved dead ends**.
>
> **Taut** turns `AGENTS.md` into deterministic, sub-second checks + git-tracked project memory — cutting token & rate-limit burn while keeping your architecture intact.

---

## Why Taut Saves 50–90% of AI Tokens & Rate Limits

```mermaid
flowchart LR
    A["Frontier Architect (10% tokens)"] -->|"defines contracts, zones & decisions"| T["Taut Engine (<1s, 0 LLM tokens)"]
    T -->|"~2 KiB targeted brief"| B["Fast / Cheap / Local Builder (90% work)"]
    B -->|"edit"| T
    T -->|"exact trace / anti-cheat / affected tests"| B
    T -->|"verified ✅"| P["Ship + CI Gate"]
```

### 4 Token & Rate-Limit Drains Taut Eliminates Today (`v0.1.1`)

1. **Kill 150k-token mega-chats (`taut brief`, ~2 KiB instead of 200k tokens)**
   Teams keep one giant thread alive for weeks because product memory lives inside the chat. Taut externalizes protected zones, callers, active contracts, canonical primitives, and solved dead ends into `.taut/` — so any fresh short chat starts grounded in `<1s`.
2. **Replace 50 blind debug turns with 1 exact trace (`taut check`, `<1s`, `$0` LLM tokens)**
   Deterministic TypeScript Compiler API checks catch transitive server→client import leaks (`A.tsx -> B.ts -> serverFetch.ts`), forbidden effects/taint, dead-end regressions, and browser-floor syntax locally instead of burning dozens of agent turns.
3. **Run 1 affected test, not 170 (`taut affected`, ~550ms)**
   Reverse import-graph reachability lists only the unit tests impacted by your diff — avoiding slow full-suite runs during inner agent loops *(keep full CI/build/typecheck gates before merge)*.
4. **Stretch flagship rate limits 5×–10× (`--mode builder` + pinned MCP)**
   Run Taut's MCP server externally pinned to `--mode builder` (`TAUT_MODE=builder`). Taut acts as a deterministic post-edit/CI detector that flags edits to protected Architect zones, blocks diff/untracked anti-cheat shortcuts (`as any`, `@ts-ignore`, multiline empty `catch {}`, `.skip()`), and warns on structural DRY clones (`--dry-new`) so cheap/fast/local models safely handle routine work.

### Realistic Savings on a Living Repo (50+ files)

| Workflow | Without Taut | With Taut | Savings |
| --- | --- | --- | --- |
| **Daily feature dev & debugging** | Giant compacted threads, full test runs, rollbacks | 2 KiB `brief`, `<1s` `check`, `affected` tests first | **−40% to −70% tokens & turns** |
| **Full repo audit with a new model** | Hundreds of shell scans across every file | 1 zero-token X-Ray `audit` pack of grey zones & clones | **−80% to −90% tokens** |
| **Flagship model rate limits** | Flagship model on every edit to avoid regressions | Flagship locks contracts; cheap/local model builds | **5×–10× longer quota life** |

---

## What Ships Today (`v0.1.1`) vs. The Reality Types Vision (`v0.2–v0.3`)

We keep a strict boundary between **working, tested code in `v0.1.1`** and **roadmap direction**:

### Shipped & Tested in `v0.1.1` (`src/` + `tests/taut.test.ts`)
* **TypeScript Compiler API Import Graph (`src/tsGraph.ts`):** Resolves relative imports, *all* custom `tsconfig.json` `paths` aliases (`#/*`, `@core/*`, `$lib/*`), dynamic `import()`, and CommonJS `require()`, while separating `import type` from runtime imports and respecting `*.functions.ts` RPC stubs.
* **Executable Contracts (`src/verifier.ts`):**
  * `boundary` — direct & transitive runtime import checks with shortest witness trace (`A -> B -> C`);
  * `effect` — AST checks for forbidden calls (including `globalThis.fetch`, `window.fetch`, `fetch.call`, and file-local aliases);
  * `taint` — AST checks for restricted calls and member access (including `process.env`, `process['env']`, local aliases, and `const { env } = process`);
  * `invariant` — literal-return policy guard (verifies a named function unconditionally returns an exact literal such as `false`);
  * `syntax_floor` & `pattern` — Safari 15 regex lookbehind AST check (`/.../` & `new RegExp()`) and CSS/text pattern checks across `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs/.css`;
  * `backend_scan` — heuristic Python N+1 DB loop & FastAPI `StreamingResponse` proxy detector for sibling backends.
* **Dead-End & Playbook Registry (`.taut/decisions.json`):** Stores *tried & failed → why → working method* with comment-aware regex stop triggers so future agents and teammates don't repeat solved mistakes.
* **Architect-Lock Detector & Anti-Cheat (`--mode builder`):** Fail-closed on unavailable git diffs, inspects both `git diff` and **untracked new files**, detects multiline empty `catch` via AST `CatchClause`, and supports externally pinned MCP mode (`taut mcp --mode builder` / `TAUT_MODE=builder`). *(For hard permission enforcement, pair with Git hooks and CI branch protection.)*
* **AST-Shingle DRY Clone Detector & Affected Test Selector:** Normalized AST 5-gram shingling catches renamed copy-paste components, and `taut affected` walks reverse imports into both co-located tests and `tests/**` unit suites.
* **Runtime Config Validation & Safe Regex (`src/schema.ts`):** Validates `.taut/*.json` schemas at load time and rejects nested-quantifier ReDoS regexes. Symlink-safe `lstat` file walking prevents cyclic loops or escaping root.

---

## Beyond TypeScript: The Reality Types Direction (`v0.2–v0.3` Roadmap)

TypeScript was built for 2012, when human engineers already knew their database, traffic, and UI and only needed the compiler to catch syntax typos. To an LLM, `title`, `adminNote`, and `vpsProxyUrl` are all just `string` — and every unit test passes on `{ name: "John Doe" }`.

Below are 5 universal cases illustrating how Taut is evolving from **v0.1 AST engineering guardrails** into **v0.2–v0.3 Reality Types** *(live DB `p50/p99` profiling + TypeChecker interprocedural taint + Z3 SMT proofs + 390px UI checks)*:

### 1. User Profile *(UI extremes + internal field leaks)*

```ts
// TypeScript — passes on { name: "John Doe", tags: ["pro"] }
type User = { name: string; tags: string[]; adminNote: string }
```

```yaml
# Target Reality Schema (taint/boundary checks in v0.1; live empty%/p99 + 390px UI probe in v0.2–v0.3)
User:
  name:      { type: string, empty: 18%, p99: 68 chars, unicode: 15% }
  tags:      { type: string[], p50: 2, p99: 24, ui_390px_max_height: 120px }
  adminNote: { type: string, privacy: internal_only, forbid_sinks: [public_api, jsx] }
```

### 2. Wallet & Checkout *(money math + race conditions — Z3 SMT in v0.3)*

```ts
// TypeScript — balance = -20 and double-charge races are both valid `number`
type Payment = { balance: number; amount: number; discount: number }
```

```yaml
Payment:
  balance:  { type: int_cents, invariant: "balance >= 0", concurrent_writes: true }
  amount:   { type: int_cents, invariant: "amount > 0" }
  discount: { type: int_cents, invariant: "0 <= discount <= amount" }
  mutation: { require: [db_transaction_lock, idempotency_key] }
```

### 3. Customer Orders *(DB scale + N+1 + DOM overload)*

```ts
// TypeScript — green on a mock with 3 orders
type CustomerOrders = { customerId: string; orders: Order[] }
```

```yaml
CustomerOrders:
  customerId: { type: uuid, db_index: required }
  orders:
    type: Order[]
    p50: 4
    p99: 1500
    backend_invariant: "queries_per_request <= 3"   # Python heuristic in v0.1; AST/SQL in v0.2
    ui_invariant: "must_paginate_or_virtualize"
```

### 4. Media & Streaming *(infra cost + worker timeouts — enforced today in v0.1!)*

```ts
// TypeScript — a CDN URL and an expensive self-hosted proxy URL are both `string`
type MediaStream = { sourceUrl: string; fallbackUrl?: string; timeoutMs: number }
```

```yaml
MediaStream:
  sourceUrl:   { type: url, allowed_origins: [cdn, edge_worker] }
  fallbackUrl: { type: url, forbid_origin: self_vps }  # literal-return & origin policy
  timeoutMs:   { type: int, invariant: "1000 <= timeoutMs <= 15000", must_cover: [headers, body] }
```

### 5. Multi-Tenant Lists & Sharing *(IDOR + privacy downgrades — v0.3 SMT/RLS)*

```ts
// TypeScript — valid even if a route forgets tenant scope or merges private into public
type SharedList = { tenantId: string; title: string; visibility: 'private' | 'public' }
```

```yaml
SharedList:
  tenantId:   { type: uuid, rls_scope: must_match_session_tenant }
  title:      { type: string, not_unique_across_visibility: true }
  visibility:
    type: enum[private, public]
    lattice: "private -> public requires explicit_owner_action"
```

---

## Quickstart

```bash
# Install dependencies (Bun)
bun install

# Initialize `.taut/` in any target repository
bun src/cli.ts init --root /path/to/your-repo

# 1. Targeted ~2 KiB brief BEFORE editing (zones, callers, contracts, dead-ends, primitives)
bun src/cli.ts brief src/lib/serverFetch.ts --root /path/to/your-repo

# 2. Check canonical primitives BEFORE creating a new component/hook (prevents DRY bloat)
bun src/cli.ts map playlist --root /path/to/your-repo

# 3. Deterministic verification (<1s, 0 LLM tokens) — use `--mode builder` for cheap/worker models
bun src/cli.ts check --mode builder --diff --dry-new --root /path/to/your-repo

# 4. List ONLY unit tests impacted by current changes (reverse import graph)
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

Connect Taut as a local stdio MCP server. For cheap/worker agents, **pin `--mode builder` on the server process** so the agent cannot self-escalate to `architect` mode:

```json
{
  "mcpServers": {
    "taut": {
      "command": "bun",
      "args": ["/path/to/Taut/src/cli.ts", "mcp", "--mode", "builder", "--root", "/path/to/your-repo"]
    }
  }
}
```

### Exposed MCP Tools

* `taut_brief` — call **before** editing (zones, blast radius, active contracts, dead-ends, reusable primitives).
* `taut_find_primitive` — call **before** creating a new component/hook (prevents DRY duplication).
* `taut_check` — call **after** editing (boundaries, AST effects/taint, invariants, dead-end triggers, Architect-Lock detector, diff + untracked anti-cheat, DRY clones).
* `taut_affected` — returns only unit tests impacted by current `git diff` via reverse import graph.
* `taut_audit` — generates the compact X-Ray Audit Pack for frontier reviews.
* `taut_record_decision` — persists newly solved dead-ends & working methods into `.taut/decisions.json` (blocked on builder-pinned servers).

### Built-in Agent Docs & Drop-in Skill

* **[`docs/AGENT_GUIDE.md`](docs/AGENT_GUIDE.md)** — complete guide for AI agents (mechanics, 6-step loop, `.taut/*.json` schema reference, Architect vs. Builder escalation protocol, anti-patterns).
* **[`skills/taut/SKILL.md`](skills/taut/SKILL.md)** — drop-in Agent Skill (`name: taut`) ready for Antigravity, Codex, Claude Code, and Cursor.
* **[`AGENTS.md`](AGENTS.md)** — architecture map and engineering rules for contributors & agents working on Taut itself.

---

## Roadmap

* [x] **v0.1.1 — Hardened Deterministic Core, Affected Tests & Pinned MCP**
  TS Compiler API graph (all `tsconfig.paths` aliases + CommonJS `require()` + `import type` separation), fail-closed git diff, untracked-file + AST multiline `catch` anti-cheat, symlink-safe traversal, runtime `.taut/*.json` validation + ReDoS guard, AST effect/taint alias checks, Dead-End Registry with stop triggers, AST-shingle DRY guard, `tests/**`-aware `taut affected`, heuristic Python backend scanner, and host-pinned stdio MCP server.
* [ ] **v0.2 — Live Data Profiler (`taut profile`) & Interprocedural Semantic Taint**
  Read-only sampling of Postgres / API responses (`empty%`, `p50/p99`, cardinality) + full TypeChecker cross-file symbol taint + Python/SQL AST analyzers.
* [ ] **v0.3 — Formal SMT Proofs (Z3) + 390px UI Probe**
  Prove billing/balance & RLS invariants with mathematical counterexamples and simulate UI layout budgets on real `empty` / `p99` samples.
* [ ] **v0.4 — Native Rust/Oxc Core & Two-Tier Orchestrator**
  Sub-100ms monorepo verification + automated `Architect -> Lock -> Cheap Builder -> Verify -> Escalate` loop + GitHub Actions PR Gate.

---

## License

[Apache 2.0](LICENSE)
