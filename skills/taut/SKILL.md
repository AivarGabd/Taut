---
name: taut
description: Use Taut's deterministic verification, context slicing, canonical primitive map, affected-test selector, and dead-end memory in any repository with a `.taut/` folder. Trigger before editing files (`brief`/`map`), after editing (`check`/`affected`), before deep audits (`audit`), and after solving non-obvious dead ends (`record`).
---

# Taut Agent Workflow Skill

Taut enforces load-bearing architectural contracts, prevents repeating historical dead ends, catches structural DRY clones, and slices minimal context (~2 KiB) in under 1 second with **0 LLM tokens**.

## When to Invoke

Use Taut (via MCP tools `taut_*` if connected, otherwise via CLI `bun run taut ...` or `bun /path/to/Taut/src/cli.ts ...`) at these exact checkpoints:

1. **Before editing existing files or planning a feature (`brief`):**
   * Run `taut brief <file-or-topic>` (or call MCP `taut_brief`).
   * Inspect:
     * **Zones:** files labeled `[protected]` require Architect-level approval; never modify them in Builder mode.
     * **Blast radius:** check direct callers before altering exports/signatures.
     * **Dead-Ends:** never retry an approach listed under `Tried & failed` unless explicitly instructed with new evidence.
     * **Active Contracts & Canonical Primitives:** obey listed invariants and reuse existing primitives.

2. **Before creating any new component, hook, or utility (`map`):**
   * Run `taut map <keywords>` (or call MCP `taut_find_primitive`).
   * If a canonical primitive or existing exported symbol already covers the use case, reuse or extend it instead of creating a duplicate.

3. **After editing code (`check`):**
   * Run `taut check --no-backend` (add `--mode builder --diff --dry-new` when acting as a routine/worker Builder agent, or omit `--no-backend` when touching backend/cross-repo paths).
   * If any violation fails:
     * Read the exact `trace` (`fileA -> fileB -> fileC`) and `fixHint`.
     * Fix the root cause cleanly — **never** bypass verification using `as any`, `@ts-ignore`, empty `catch {}`, `.skip()`, or by weakening `.taut/contracts.json`.
   * **Builder escalation rule:** if blocked by `architect-lock:protected-zone` or unable to resolve a contract violation in 3 attempts without changing an architectural interface, stop and escalate to the Architect/user with the exact `ruleId` and `trace`.

4. **Before running tests (`affected`):**
   * Run `taut affected` (or call MCP `taut_affected`) to get ONLY the unit tests transitively impacted by your changes.
   * Run those targeted tests first for sub-second feedback, then run full `typecheck` / full test suites before final delivery.

5. **Before a broad codebase audit (`audit`):**
   * Run `taut audit` (or call MCP `taut_audit`) first to get a zero-token X-Ray report of violations, DRY structural clones, `any` hotspots, oversized modules, and cross-repo backend suspects. Focus reasoning on those concrete hotspots instead of crawling every file manually.

6. **After solving a tricky, non-obvious dead end (`record`):**
   * When an approach failed for a subtle runtime, platform, browser, SQL, or product reason and you found the proven working method, save it immediately:
     ```bash
     taut record \
       --id "short-kebab-id" \
       --title "Concise rule summary" \
       --scope "src/relevant/path.ts" \
       --failed "Approach that failed" \
       --why "Root cause" \
       --working "Proven working method" \
       --forbid "optionalRegexStopTrigger"
     ```
   * Keep `scopes` narrow so future `brief` outputs stay focused and compact.

## Reference

For full internal mechanics, all 7 `.taut/contracts.json` contract types, and anti-patterns, read `docs/AGENT_GUIDE.md` in the Taut repository.
