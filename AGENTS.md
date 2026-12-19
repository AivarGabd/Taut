# AGENTS.md — Taut

Taut is a standalone, zero-LLM-token deterministic verifier, context slicer, dead-end memory, DRY clone detector, affected-test selector, and stdio MCP server for AI-coded repositories. Runtime: Bun + TypeScript Compiler API (`typescript`).

## Commands

```bash
bun install                  # install typescript, vitest, @types/node
bun --bun run typecheck      # tsc --noEmit (strict, verbatimModuleSyntax)
bun --bun run test           # vitest run (all unit tests in tests/)
bun src/cli.ts --help        # inspect CLI subcommands
bun src/cli.ts check --root examples/saas-starter
```

## Architecture & Module Map

| File | Responsibility |
| --- | --- |
| `src/types.ts` | All shared JSON schemas and report types (`TautConfig`, 7 `Contract` kinds, `DecisionRecord`, `PrimitiveRecord`, `CheckReport`, `BriefReport`, `AffectedReport`, `AuditReport`). |
| `src/schema.ts` | Runtime JSON schema validation for `.taut/{config,contracts,decisions,primitives}.json` and ReDoS-safe regex compilation (`compileSafeRegex`). |
| `src/glob.ts` | Zero-dependency POSIX glob matcher (`**`, `*`, `?`, `{a,b}`) and `lstat`-based symlink-safe directory walker preventing cyclic recursion and root escape. |
| `src/tsGraph.ts` | Parses TS/TSX/JS/MJS/CJS modules via `ts.createSourceFile` + `ts.resolveModuleName` (supporting all custom `tsconfig.json` `paths` aliases and CommonJS `require()`). Separates `runtimeImports` from `typeImports`, runs BFS `shortestRuntimePath` (stopping at `*.functions.ts` RPC stubs), runs `findReverseImpact` for affected tests, and computes normalized AST 5-gram shingles for structural DRY clone detection. |
| `src/verifier.ts` | Runs all 7 contract evaluators (`boundary`, `effect`, `taint`, `invariant`, `syntax_floor`, `pattern`, heuristic Python `backend_scan`), active dead-end stop triggers from `.taut/decisions.json`, fail-closed `git diff` + untracked-file Architect-Lock & AST Anti-Cheat checks (`--mode builder`), and new-file DRY clone detection. |
| `src/brief.ts` | Implements `buildBrief` (~2 KiB context slicer), `findPrimitives` (canonical map + live exports), `findAffectedTests` (reverse import graph across co-located tests and `tests/**` unit suites), and `buildAuditPack` (zero-token X-Ray audit report). |
| `src/decisions.ts` | Reads, searches, validates, and persists Dead-End & Playbook entries in `.taut/decisions.json`. |
| `src/init.ts` | Scaffolds `.taut/{config,contracts,decisions,primitives}.json` in any target repo without overwriting existing files. |
| `src/mcp.ts` | Zero-dependency JSON-RPC 2.0 stdio MCP server (`taut-mcp`) with host-pinned mode enforcement (`--mode builder` / `TAUT_MODE=builder`). Exposes 6 tools (`taut_brief`, `taut_check`, `taut_affected`, `taut_find_primitive`, `taut_audit`, `taut_record_decision`). |
| `src/cli.ts` | Human & JSON CLI entrypoint (`#!/usr/bin/env bun`). |
| `tests/taut.test.ts` | End-to-end fixture & regression tests using isolated temp repos (including real `git` diffs, untracked files, symlinks, custom aliases, CommonJS, and pinned MCP checks). |

## Hard Engineering Rules for Taut Itself

1. **Sub-second, deterministic, $0 runtime:** Never call an LLM inside `check`, `brief`, `map`, `affected`, or `audit`. Everything in the verification loop must be fast (<1s on ~400 modules) and 100% reproducible.
2. **Zero unnecessary runtime dependencies:** Keep `package.json` runtime dependencies minimal (`typescript` only). Do not add heavy AST wrappers or MCP SDK bloat unless clearly justified.
3. **Never confuse `import type` with runtime imports:** `tsGraph.ts` must always separate `import type` and all-type named imports from runtime edges so shared type definitions from `*.server.ts` never trigger false boundary violations.
4. **No regex lookbehinds inside `src/`:** Keep Taut's own code free of regex lookbehind patterns so it remains clean and portable across JS runtimes.
5. **Silence subprocess stderr noise:** Always pass `stdio: ['ignore', 'pipe', 'pipe']` to `git` calls so Windows CRLF warnings never corrupt CLI or MCP stdout/stderr.
6. **Public-repo hygiene:** Never embed proprietary app names, private URLs, credentials, or internal project paths in `Taut`. Keep all examples universal (`examples/saas-starter/`).
7. **Test every detector with both a clean pass and a failing fixture:** Any new contract kind, anti-cheat rule, or MCP tool must have a deterministic test in `tests/taut.test.ts` before merging.

## Further Reading for Agents

- [docs/AGENT_GUIDE.md](docs/AGENT_GUIDE.md) — complete guide on *why* Taut exists, *how* every mechanism works under the hood, full `.taut/*.json` schema reference, and the Architect/Builder operating protocol.
- [skills/taut/SKILL.md](skills/taut/SKILL.md) — drop-in Agent Skill instructions for using Taut inside target repositories.
