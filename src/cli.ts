#!/usr/bin/env bun
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  buildAuditPack,
  buildBrief,
  findAffectedTests,
  findPrimitives,
  formatAuditMarkdown,
  formatBriefMarkdown,
} from './brief.ts'
import { queryDecisions, recordDecision } from './decisions.ts'
import { initTaut } from './init.ts'
import { startMcpServer } from './mcp.ts'
import { runTautCheck } from './verifier.ts'
import type { CheckReport, TautMode } from './types.ts'

function parseFlags(args: string[]): { positionals: string[]; flags: Map<string, string[]> } {
  const positionals: string[] = []
  const flags = new Map<string, string[]>()

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq > 0) {
        const key = arg.slice(2, eq)
        const val = arg.slice(eq + 1)
        flags.set(key, [...(flags.get(key) ?? []), val])
      } else {
        const key = arg.slice(2)
        const next = args[i + 1]
        if (next && !next.startsWith('--')) {
          flags.set(key, [...(flags.get(key) ?? []), next])
          i += 1
        } else {
          flags.set(key, [...(flags.get(key) ?? []), 'true'])
        }
      }
    } else {
      positionals.push(arg)
    }
  }

  return { positionals, flags }
}

function getFlag(flags: Map<string, string[]>, name: string): string | undefined {
  const list = flags.get(name)
  return list?.[list.length - 1]
}

function hasFlag(flags: Map<string, string[]>, name: string): boolean {
  return flags.has(name)
}

function printCheckHuman(report: CheckReport) {
  const badge = report.passed ? 'PASS' : 'FAIL'
  console.log(
    `[Taut ${badge}] project=${report.project} mode=${report.mode} files=${report.filesScanned} contracts=${report.contractsChecked} decisions=${report.decisionsChecked} time=${report.durationMs}ms`,
  )
  console.log(`Diff: ${report.diffSource} | Errors: ${report.errorCount} | Warnings: ${report.warnCount}`)

  if (report.violations.length === 0) {
    console.log('All invariants, boundaries, and dead-end locks verified.')
    return
  }

  console.log('')
  for (const v of report.violations) {
    const loc = v.line ? `${v.file}:${v.line}` : v.file
    console.log(`[${v.severity.toUpperCase()}] (${v.category}) ${v.ruleId} -> ${loc}`)
    console.log(`  ${v.message}`)
    if (v.trace && v.trace.length > 0) {
      console.log(`  trace: ${v.trace.join(' -> ')}`)
    }
    if (v.fixHint) {
      console.log(`  fix:   ${v.fixHint}`)
    }
  }
}

function printHelp() {
  console.log(`Taut — Token Saver & Deterministic Engineering Guard for AI-Coded Repos

Usage:
  taut init [--force]
  taut check [--mode architect|builder] [--diff] [--base <ref>] [--no-backend] [--dry-new] [--json]
  taut brief <file-or-topic> [--json]
  taut map [query] [--json]
  taut affected [files...] [--base <ref>] [--json]
  taut audit [--json] [--out <file>]
  taut decisions [filter] [--json]
  taut record --id <id> --title <t> --scope <glob> --failed <text> --why <text> --working <text> [--forbid <regex>] [--evidence <ref>]
  taut mcp [--mode architect|builder]

Common options:
  --root <dir>   Target repository root (defaults to current working directory)
  --json         Emit machine-readable JSON output
`)
}

function main() {
  const rawArgs = process.argv.slice(2)
  const command = rawArgs[0]
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp()
    return
  }

  const { positionals, flags } = parseFlags(rawArgs.slice(1))
  const rootDir = resolve(getFlag(flags, 'root') ?? process.cwd())
  const asJson = hasFlag(flags, 'json')

  switch (command) {
    case 'init': {
      const res = initTaut(rootDir, { force: hasFlag(flags, 'force') })
      if (asJson) {
        console.log(JSON.stringify(res, null, 2))
      } else {
        console.log(`Initialized Taut in ${res.tautDir}`)
        if (res.created.length) console.log(`  created: ${res.created.join(', ')}`)
        if (res.skipped.length) console.log(`  skipped: ${res.skipped.join(', ')}`)
      }
      return
    }

    case 'check': {
      const rawMode = getFlag(flags, 'mode') ?? process.env.TAUT_MODE
      const mode: TautMode = rawMode === 'builder' ? 'builder' : 'architect'
      const report = runTautCheck({
        rootDir,
        mode,
        diffOnly: hasFlag(flags, 'diff'),
        baseRef: getFlag(flags, 'base'),
        includeBackend: !hasFlag(flags, 'no-backend'),
        includeDryNewFiles: hasFlag(flags, 'dry-new'),
      })
      if (asJson) {
        console.log(JSON.stringify(report, null, 2))
      } else {
        printCheckHuman(report)
      }
      if (!report.passed) process.exit(1)
      return
    }

    case 'brief': {
      const query = positionals.join(' ').trim()
      if (!query) {
        console.error('Usage: taut brief <file-or-topic>')
        process.exit(1)
      }
      const brief = buildBrief(rootDir, query)
      console.log(asJson ? JSON.stringify(brief, null, 2) : formatBriefMarkdown(brief))
      return
    }

    case 'map': {
      const query = positionals.join(' ').trim()
      const result = findPrimitives(rootDir, query)
      if (asJson) {
        console.log(JSON.stringify(result, null, 2))
        return
      }
      console.log(`# Canonical Primitives${query ? ` matching "${query}"` : ''}`)
      for (const p of result.curated) {
        console.log(`- ${p.name} (${p.path}) [${p.category}]: ${p.purpose}`)
        if (p.useInsteadOf.length) console.log(`  reuse instead of: ${p.useInsteadOf.join(', ')}`)
      }
      if (result.codeMatches.length > 0) {
        console.log('\n# Existing Exported Symbols')
        for (const m of result.codeMatches) {
          console.log(`- ${m.symbol} [${m.kind}] at ${m.file}:${m.line} (imported by ${m.usedByCount} files)`)
        }
      }
      return
    }

    case 'affected': {
      const report = findAffectedTests(rootDir, {
        files: positionals.length > 0 ? positionals : undefined,
        baseRef: getFlag(flags, 'base'),
      })
      if (asJson) {
        console.log(JSON.stringify(report, null, 2))
        return
      }
      console.log(
        `[Taut Affected] project=${report.project} changed=${report.changedFiles.length} impacted=${report.impactedModules.length} tests=${report.affectedTests.length}/${report.totalTestsInRepo} time=${report.durationMs}ms`,
      )
      if (report.affectedTests.length === 0) {
        console.log('No unit test files affected.')
      } else {
        for (const t of report.affectedTests) console.log(`- ${t}`)
      }
      return
    }

    case 'audit': {
      const pack = buildAuditPack(rootDir)
      const content = asJson ? JSON.stringify(pack, null, 2) : formatAuditMarkdown(pack)
      const outPath = getFlag(flags, 'out')
      if (outPath) {
        writeFileSync(resolve(rootDir, outPath), content, 'utf8')
        console.log(`Audit pack written to ${outPath} (${pack.durationMs}ms).`)
      } else {
        console.log(content)
      }
      return
    }

    case 'decisions': {
      const filter = positionals.join(' ').trim()
      const list = queryDecisions(rootDir, filter || undefined)
      if (asJson) {
        console.log(JSON.stringify(list, null, 2))
        return
      }
      console.log(`# Dead-End & Playbook Registry (${list.length} records)`)
      for (const d of list) {
        console.log(`\n## ${d.id} (${d.date}) — ${d.title}`)
        console.log(`Scopes: ${d.scopes.join(', ')}`)
        for (const f of d.triedAndFailed) console.log(`- Tried & failed: ${f}`)
        console.log(`- Why: ${d.whyItFailed}`)
        console.log(`- Working method: ${d.workingMethod}`)
      }
      return
    }

    case 'record': {
      const id = getFlag(flags, 'id') ?? ''
      const title = getFlag(flags, 'title') ?? ''
      const scopes = flags.get('scope') ?? []
      const failed = flags.get('failed') ?? []
      const why = getFlag(flags, 'why') ?? ''
      const working = getFlag(flags, 'working') ?? ''
      const forbid = getFlag(flags, 'forbid')
      const evidence = getFlag(flags, 'evidence')
      const saved = recordDecision(rootDir, {
        id,
        title,
        scopes,
        triedAndFailed: failed,
        whyItFailed: why,
        workingMethod: working,
        forbidPatterns: forbid
          ? [{ scope: scopes, pattern: forbid, reason: why || 'Forbidden dead-end pattern' }]
          : undefined,
        evidenceRef: evidence,
      })
      console.log(JSON.stringify(saved, null, 2))
      return
    }

    case 'mcp': {
      const rawMode = getFlag(flags, 'mode') ?? process.env.TAUT_MODE
      const pinnedMode: TautMode | undefined =
        rawMode === 'builder' ? 'builder' : rawMode === 'architect' ? 'architect' : undefined
      startMcpServer(rootDir, { pinnedMode })
      return
    }

    default:
      console.error(`Unknown command: ${command}`)
      printHelp()
      process.exit(1)
  }
}

main()
