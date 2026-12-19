# Taut — Complete Agent Guide (What, Why, and How It Works)

This document is written specifically for **AI coding agents** (Antigravity, Claude Code, Codex, Cursor, Gemini CLI, and custom subagents) and the engineers orchestrating them. It explains **why Taut exists**, **how the engine works internally**, **the exact workflow agents must follow**, and **how to author high-signal `.taut/` files without creating noise**.

---

## 1. Why Taut Exists (The Core Mental Model)

Traditional software engineering tools assume a human holds the database, traffic profile, architecture boundaries, and history of failed experiments in their head. **AI agents do not:**

1. **Syntax types are blind to reality.** TypeScript treats `userTitle`, `adminNote`, and `vpsProxyUrl` as identical `string` values. A build passes `tsc` while leaking internal fields into client JSX, calling bare `fetch()` without timeouts in SSR, or sneaking `as any` past review.
2. **Agent amnesia causes massive token waste and DRY entropy.** Each fresh chat starts blind. Agents either burn tens of millions of tokens crawling hundreds of files with `grep`, or keep one bloated 200k-token chat alive across dozens of compactions until context rots. Worse, agents reinvent existing helpers/components under new names (`NearViewport` when `WhenNear` already exists).
3. **Teammates and future sessions repeat already-solved dead ends.** Session A spends hours learning that `AbortSignal.timeout()` hangs under Bun on stalled TLS handshakes. Two weeks later, Session B "cleans up" `Promise.race` back into `AbortSignal.timeout()` and re-ships the outage.
4. **Full test suites kill agent velocity.** Running 1,000+ unit tests and E2E suites after every 5-line edit slows the feedback loop to minutes and encourages cheap models to hack around failures.

**Taut solves all four with one deterministic, sub-second engine ($0 LLM tokens):**
* **Before editing (`brief` + `map`):** delivers a surgical ~2 KiB brief (zones, callers, active contracts, historical dead-ends, reusable primitives) so you start in a clean short chat with zero blind crawling.
* **After editing (`check` + `affected`):** verifies boundaries, effects, taint, invariants, browser floor, dead-end stop triggers, Architect-Lock zones, anti-cheat diff checks, and DRY clones in `<1s`, then tells you the exact 1–5 unit tests impacted by your diff.
* **After solving a hard bug (`record`):** saves the dead-end + root cause + working method into `.taut/decisions.json` (git-tracked) so no future agent or human hits the same wall.
* **Before a deep review (`audit`):** generates a zero-token X-Ray Audit Pack of grey zones, clones, `any` hotspots, large files, and cross-repo backend suspects.

---

## 2. How Taut Works Under the Hood

Taut intentionally avoids calling LLMs during verification. Every result is computed deterministically from your real codebase using Bun and the TypeScript Compiler API:

### A. Real TypeScript AST & Module Graph (`src/tsGraph.ts`)
* Reads the target repository's `tsconfig.json` (including path aliases like `#/*`, `@/*`, `~/*`).
* Parses every TS/TSX/JS/MJS file with `ts.createSourceFile` and resolves every relative/aliased import with `ts.resolveModuleName`.
* **Runtime vs. Type-Only separation:** Strictly separates `import type { Foo }` and `import { type Foo }` from runtime imports (`runtimeImports` vs. `typeImports`). Sharing a type from a `*.server.ts` file into a client component is allowed; pulling runtime code across that boundary is caught.
* **Framework RPC boundary awareness:** Transitive boundary BFS (`shortestRuntimePath`) stops crossing *through* framework RPC boundary files (`*.functions.ts`) because fullstack bundlers (like TanStack Start) strip server bodies from client chunks, while still catching any direct or indirect client path that bypasses `*.functions.ts`.
* **Reverse Impact Graph (`findReverseImpact`):** Walks reverse edges (`runtimeImporters` + `typeImporters`) from changed files to find every transitively impacted `*.test.ts(x)` file for `taut affected`.
* **Structural AST Shingling (DRY detector):** For each exported component, hook, or function, normalizes identifiers/literals (`ID`, `STR`, `NUM`), keeps structural control flow (`IfStatement`, `ForOfStatement`, `ReturnStatement`), HTML tags (`JSX:div`, `JSX:button`), and React hooks (`CALL:useEffect`, `CALL:useState`), then builds 5-gram shingle sets and computes Jaccard similarity. Two copy-pasted components match (>90%) even if every variable and component name was renamed.

### B. Deterministic Verification Passes (`src/verifier.ts`)
`taut check` validates `.taut/*.json` at load time (`src/schema.ts`, rejecting malformed schemas and nested-quantifier ReDoS regexes) and executes up to 9 independent passes in a single sub-second run:
1. **`boundary`** — checks direct `allowedImporters` and transitive `forbidTransitiveFrom` reachability across ESM imports, dynamic `import()`, all `tsconfig.json` `paths` aliases, and CommonJS `require()`, outputting the exact witness path (`Component.tsx -> helper.ts -> serverFetch.ts`).
2. **`effect`** — AST pattern + file-local alias walk flagging forbidden calls (`fetch()`, `globalThis.fetch()`, `window.fetch()`, `fetch.call()`, and `const req = fetch; req()`). *Note: cross-file dynamic callback aliasing requires full TypeChecker dataflow (v0.2).*
3. **`taint`** — AST pattern + file-local alias walk flagging restricted helper calls and member access (`process.env`, `process['env']`, `const { env } = process`, and local aliases like `const p = process; p.env`). *Note: full interprocedural source→sink semantic taint is planned for v0.2.*
4. **`invariant`** — literal-return AST guard verifying that a named top-level policy function (e.g., `allowVpsProxyFallback`) unconditionally returns an exact literal (`false`) with no branches or overrides. *Note: general business/money SMT proofs are on the v0.3 roadmap.*
5. **`syntax_floor`** — AST walk inspecting both regex literals (`/(?<=...)/`) and `new RegExp("...")` literals for syntax that crashes older browsers (e.g., Safari < 16.4 / iOS 15).
6. **`pattern`** — line-level safe-regex enforcement across `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs/.css`.
7. **`backend_scan`** — optional heuristic Python scanner for sibling backend repositories (`backendRoot` in `.taut/config.json`) flagging potential N+1 DB calls inside Python `for`/`while` loops and FastAPI `StreamingResponse` proxy routes. *Note: does not parse SQL files yet; Python detection is indentation/regex heuristic.*
8. **Dead-End Stop Triggers (`.taut/decisions.json`)** — scans non-comment lines in scoped files for regexes representing previously tried & failed approaches. If triggered, blocks the edit and prints the exact historical root cause and proven working method.
9. **Architect-Lock Detector & Anti-Cheat (`git diff` + untracked files)** — inspects current working-tree, staged, commit-range (`--base`), and **untracked new files** (fail-closed if git is unavailable in `builder`/`--diff` mode):
   * In **`--mode builder`**, any edit to `zones.protected` is a hard error (`architect-lock:protected-zone`).
   * On newly added non-comment lines and untracked files, catches newly introduced `as any`, `@ts-ignore` / `@ts-nocheck`, single- or multiline empty `catch` blocks (via AST `CatchClause`), and disabled `.skip()` tests.
   * With **`--dry-new`**, compares newly created files against existing exported symbols using AST shingles and warns if a new file structurally duplicates an existing component/helper.
   * *Security note:* Architect-Lock is a **post-edit/CI detector**, not an OS filesystem sandbox. Pin `--mode builder` (`TAUT_MODE=builder`) on the MCP server for worker agents, and pair with Git pre-commit hooks + CI branch protection for hard enforcement.

---

## 3. Mandatory Agent Workflow (The 6-Step Loop)

Every agent working in a Taut-enabled repository should follow this exact sequence:

```text
1. BRIEF    -> taut brief <file-or-topic>           (BEFORE reading/editing files)
2. MAP      -> taut map <topic>                     (BEFORE creating any new component/hook/util)
3. EDIT     -> make targeted edits inside allowed zones
4. CHECK    -> taut check --no-backend              (use `--mode builder --diff --dry-new` for worker/routine passes)
5. AFFECTED -> taut affected                        (run ONLY impacted unit tests first)
6. RECORD   -> taut record ...                      (AFTER solving any non-obvious dead-end)
```

### Step-by-Step Rules for Agents

1. **Always start with `brief`, not blind `grep`.**
   Run `taut brief <target-file-or-keywords>` first. Read all 4 sections it prints:
   * **Zones:** If a file is marked `[protected]`, do NOT casually refactor it; in Builder mode, escalate to the Architect/user.
   * **Callers:** Know your blast radius before changing function signatures.
   * **Dead-Ends:** Never re-attempt an approach listed under `Tried & failed` unless the user explicitly asks to revisit it with new evidence.
   * **Canonical Primitives:** Reuse listed components/hooks instead of creating new ones.
2. **Always check `map` before adding a new file.**
   Before creating `src/components/Foo.tsx` or `src/hooks/useBar.ts`, run `taut map <keywords>`. If an existing primitive covers >=70% of the need, extend or reuse it.
3. **Never cheat to make `check` pass.**
   Do not add `as any`, `@ts-ignore`, empty `catch {}`, or `.skip()` on failing tests, and do not weaken `.taut/contracts.json` to silence an error. Fix the actual violation using the `trace` and `fixHint` Taut prints.
4. **Test fast first, test wide before shipping.**
   Run `taut affected` to get the exact impacted `*.test.ts(x)` files and run them immediately (usually 1–5 files in <2s). Run full `typecheck` / `build` / broader suites before final commit/deploy.
5. **Record hard-won dead-ends immediately.**
   Whenever you hit a subtle runtime bug, platform quirk (Bun/Safari/nginx/SQL), or rejected experiment that took real effort to uncover, save it with `taut record` (or `taut_record_decision` via MCP). Future agents will automatically see it in `brief`!
6. **Before running a full-repo audit, generate `audit` first.**
   Never run 100 shell commands scanning for duplicates, `any` casts, oversized modules, or N+1 backend loops. Run `taut audit` once (~700ms, 0 tokens) and focus your reasoning strictly on the surfaced grey zones and business logic.

---

## 4. Two-Tier Protocol: Architect vs. Builder Mode

Taut is designed to let teams run **expensive frontier models** on architecture (5–10% of tokens) and **cheap, fast, or local models** on routine implementation (90% of work) safely.

| Role | Typical Model | Taut Mode | Permissions |
| --- | --- | --- | --- |
| **Architect** | Frontier model (Opus / Pro / GPT-6 / Neon) | `--mode architect` | May edit `zones.protected`, update `.taut/contracts.json`, change shared interfaces, and resolve escalations. |
| **Builder** | Fast / cheap / local model (Flash / Haiku / DeepSeek / Qwen) | `--mode builder --diff --dry-new` | Restricted to `open` zones. Blocked on `zones.protected` edits, blocked on anti-cheat (`as any`, `@ts-ignore`, empty `catch {}`, `.skip()`), and warned on structural DRY clones. |

### Escalation Rule (Circuit Breaker)
When running as a **Builder** agent:
* You have at most **3 repair iterations** on a failing Taut check.
* If `taut check --mode builder` blocks you on a `protected` file OR you cannot satisfy a contract within 3 attempts **without** changing an interface or architectural rule: **STOP immediately** and report back to the Architect/user with the exact `ruleId`, `trace`, and what interface/contract change is needed. Never bypass the lock.

---

## 5. Complete `.taut/` Schema Reference

All repository rules live in four plain JSON files under `.taut/` (committed to git and reviewed in PRs).

### `.taut/config.json`
Controls repo roots, ignored paths, Architect-Lock zones, diff Anti-Cheat patterns, and DRY similarity thresholds.

```json
{
  "version": 1,
  "project": "my-app",
  "frontendRoot": ".",
  "backendRoot": "../my-backend",
  "tsconfig": "tsconfig.json",
  "clientEntryGlobs": ["src/routes/**/*.tsx", "src/components/**/*.tsx"],
  "ignoreGlobs": ["**/*.test.ts", "**/*.test.tsx", "tests/**", "dist/**", "node_modules/**"],
  "zones": {
    "protected": [".taut/**", "AGENTS.md", "src/lib/serverFetch.ts", "src/lib/billing.ts"],
    "adminOnly": ["src/routes/admin.*", "src/pages/admin/**"],
    "serverOnly": ["src/lib/serverFetch.ts", "src/lib/*.server.ts", "src/lib/*.functions.ts"]
  },
  "antiCheat": {
    "forbidInDiff": [
      { "id": "no-new-as-any", "pattern": "\\bas\\s+any\\b", "message": "Do not bypass types with `as any`." }
    ]
  },
  "dry": {
    "scanGlobs": ["src/components/**/*.tsx", "src/lib/**/*.ts", "src/hooks/**/*.ts"],
    "minTokens": 45,
    "similarityThreshold": 0.62
  }
}
```

### `.taut/contracts.json` (All 7 Contract Kinds)

1. **`boundary`** — forbids direct or transitive runtime imports across architectural walls:
   ```json
   {
     "id": "server-fetch-boundary",
     "severity": "error",
     "kind": "boundary",
     "title": "serverFetch.ts only inside *.functions.ts",
     "targetFiles": ["src/lib/serverFetch.ts"],
     "allowedImporters": ["src/lib/*.functions.ts"],
     "forbidTransitiveFrom": ["src/components/**/*.tsx", "src/hooks/**/*.ts"],
     "ignoreTypeOnlyImports": true,
     "fixHint": "Call a server function instead of importing serverFetch.ts in client code."
   }
   ```
2. **`effect`** — forbids bare function calls inside scoped files:
   ```json
   {
     "id": "bounded-ssr-fetch",
     "severity": "error",
     "kind": "effect",
     "title": "Server functions must use fetchWithTimeout instead of bare fetch()",
     "scope": ["src/lib/*.functions.ts"],
     "forbidCalls": ["fetch"],
     "fixHint": "Use fetchWithTimeout(url, timeoutMs)."
   }
   ```
3. **`taint`** — forbids tainted helper calls or member accesses (`process.env`) in restricted scopes:
   ```json
   {
     "id": "no-env-in-client",
     "severity": "error",
     "kind": "taint",
     "title": "process.env must not be read in client code",
     "scope": ["src/components/**/*.tsx", "src/hooks/**/*.ts"],
     "forbidMemberAccess": ["process.env"],
     "fixHint": "Read secrets on the server only."
   }
   ```
4. **`invariant`** — proves a named policy function unconditionally returns an exact literal (`false`, `true`, string, number, or `null`):
   ```json
   {
     "id": "no-self-vps-proxy",
     "severity": "error",
     "kind": "invariant",
     "title": "allowVpsProxyFallback must unconditionally return false",
     "file": "src/lib/mediaPolicy.ts",
     "functionName": "allowVpsProxyFallback",
     "mustReturnLiteral": false,
     "fixHint": "Keep allowVpsProxyFallback returning literal false."
   }
   ```
5. **`syntax_floor`** — AST regex check blocking lookbehinds (`(?<=` / `(?<!`) in client code:
   ```json
   {
     "id": "safari-15-no-lookbehind",
     "severity": "error",
     "kind": "syntax_floor",
     "title": "No regex lookbehind in client code (Safari < 16.4)",
     "scope": ["src/**/*.ts", "src/**/*.tsx"],
     "exclude": ["src/lib/*.server.ts", "src/lib/*.functions.ts"],
     "forbidRegexLookbehind": true,
     "fixHint": "Use capture groups or string methods."
   }
   ```
6. **`pattern`** — regex patterns across TS/TSX/CSS (e.g., banning `color-mix(` or hardcoded secrets):
   ```json
   {
     "id": "no-color-mix",
     "severity": "error",
     "kind": "pattern",
     "title": "No CSS color-mix() (unsupported on Safari 15 / Chrome 99)",
     "scope": ["src/**/*.css", "src/**/*.tsx"],
     "forbidPatterns": [{ "pattern": "color-mix\\s*\\(", "reason": "Unsupported on Safari 15" }],
     "fixHint": "Use explicit rgba/hex tokens or Tailwind opacity classes."
   }
   ```
7. **`backend_scan`** — cross-repo Python/SQL heuristics in `backendRoot`:
   ```json
   {
     "id": "backend-safety-scan",
     "severity": "warn",
     "kind": "backend_scan",
     "title": "Watch for N+1 DB loops and streaming proxy routes in backend",
     "checks": ["python_db_in_loop", "vps_stream_route_audit"],
     "fixHint": "Batch SQL writes/queries and verify streaming routes cannot proxy restricted media."
   }
   ```

### `.taut/decisions.json` (Dead-End & Playbook Registry)
```json
{
  "id": "bun-abort-signal-tls-hang",
  "title": "Do not replace Promise.race timeout with AbortSignal.timeout under Bun",
  "date": "2026-12-01",
  "status": "active",
  "scopes": ["src/lib/serverFetch.ts", "src/lib/*.functions.ts"],
  "triedAndFailed": ["Using AbortSignal.timeout(ms) alone on fetch()"],
  "whyItFailed": "Hangs on stalled TLS handshakes under Bun and pins SSR streams open for 120s.",
  "workingMethod": "Race setTimeout + AbortController across both headers and body buffering.",
  "forbidPatterns": [
    {
      "scope": ["src/lib/serverFetch.ts"],
      "pattern": "AbortSignal\\.timeout\\s*\\(",
      "reason": "AbortSignal.timeout hangs on stalled TLS handshakes under Bun."
    }
  ],
  "evidenceRef": "src/lib/serverFetch.ts#L29-L63"
}
```
*Note: Taut automatically skips `//`, `*`, and `/*` comment lines when checking `forbidPatterns`, so explaining a dead-end in a code comment will not self-trigger.*

### `.taut/primitives.json` (Canonical Primitives Registry)
```json
{
  "name": "WhenNear",
  "path": "src/components/WhenNear.tsx",
  "category": "viewport",
  "purpose": "Defers mounting/loading content until a section approaches the viewport.",
  "keywords": ["lazy", "viewport", "intersection", "near", "defer"],
  "useInsteadOf": ["NearViewport", "LazySection", "custom IntersectionObserver wrappers"]
}
```

---

## 6. MCP Tools & Structured Output

Start Taut as a local stdio MCP server:
```bash
bun /path/to/Taut/src/cli.ts mcp --root /path/to/target-repo
```

| MCP Tool | Purpose | Key Arguments |
| --- | --- | --- |
| `taut_brief` | Targeted ~2 KiB context before edits | `query` (file path or topic), `format` (`markdown`\|`json`) |
| `taut_find_primitive` | Check reusable primitives before creating files | `query` |
| `taut_check` | Run deterministic verification | `mode` (`architect`\|`builder`), `diffOnly`, `includeBackend`, `includeDryNewFiles` |
| `taut_affected` | Compute impacted unit test files from reverse import graph | `files` (optional array), `baseRef` (optional git ref) |
| `taut_audit` | Generate zero-token X-Ray Audit Pack | `format` (`markdown`\|`json`) |
| `taut_record_decision` | Persist solved dead-end & working method to `.taut/decisions.json` | `id`, `title`, `scopes`, `triedAndFailed`, `whyItFailed`, `workingMethod`, optional `forbidPattern` |

---

## 7. Anti-Patterns (How NOT to Use Taut)

* **Do NOT dump every minor coding style preference into `.taut/contracts.json`.** Style/formatting belongs in Biome/Prettier. Put only **load-bearing walls** (security, data leaks, infra cost, concurrency, browser crashes, irreversible invariants) into Taut — noisy rules waste agent tokens.
* **Do NOT use broad `src/**/*.ts` scopes on narrow dead-end records.** Scope each `decisions.json` entry tightly to the files/directories where it actually matters so `brief` stays razor-focused and under ~2 KiB.
* **Do NOT leave retired experiments as `status: "active"` if the product genuinely changed direction.** Flip superseded records to `"status": "retired"` (or update them via `taut record` with the same `id`) so Taut evolves with a living product instead of freezing it.
* **Do NOT skip `taut check` just because `tsc --noEmit` passed.** TypeScript verifies shapes; Taut verifies boundaries, effects, taint, dead-ends, anti-cheat, and architectural contracts.
