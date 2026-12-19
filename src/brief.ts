import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { matchesAny, toPosix } from './glob.ts'
import { buildProjectGraph, findReverseImpact, type ProjectGraph } from './tsGraph.ts'
import {
  findStructuralClones,
  loadTautBundle,
  readGitDiff,
  runTautCheck,
} from './verifier.ts'
import type {
  AffectedReport,
  AuditReport,
  BriefReport,
  Contract,
  DecisionRecord,
  PrimitiveRecord,
  TautConfig,
} from './types.ts'

const QUERY_STOP_WORDS = new Set([
  'src',
  'lib',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'css',
  'json',
  'components',
  'pages',
  'routes',
  'hooks',
  'context',
  'constants',
  'index',
  'test',
  'spec',
  'file',
  'the',
  'and',
  'for',
  'with',
])

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9а-яё_-]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !QUERY_STOP_WORDS.has(t))
}

function zonesForFile(rel: string, config: TautConfig): string[] {
  const result: string[] = []
  if (matchesAny(rel, config.zones.protected)) result.push('protected')
  if (matchesAny(rel, config.zones.adminOnly)) result.push('adminOnly')
  if (matchesAny(rel, config.zones.serverOnly)) result.push('serverOnly')
  if (result.length === 0) result.push('open')
  return result
}

function contractAppliesToFile(contract: Contract, rel: string): boolean {
  switch (contract.kind) {
    case 'boundary':
      return (
        matchesAny(rel, contract.targetFiles) ||
        matchesAny(rel, contract.allowedImporters) ||
        matchesAny(rel, contract.forbidTransitiveFrom)
      )
    case 'effect':
    case 'taint':
    case 'syntax_floor':
    case 'pattern':
      return matchesAny(rel, contract.scope) && !matchesAny(rel, contract.exclude)
    case 'invariant':
      return toPosix(contract.file) === toPosix(rel)
    case 'backend_scan':
      return rel.startsWith('..')
  }
}

function scoreDecision(decision: DecisionRecord, matchedFiles: string[], tokens: string[]): number {
  let score = 0
  for (const file of matchedFiles) {
    for (const scope of decision.scopes) {
      if (!matchesAny(file, [scope])) continue
      if (!scope.includes('*')) score += 15
      else if (scope.startsWith('src/**')) score += 1
      else score += 8
    }
  }
  const haystack = [
    decision.id,
    decision.title,
    decision.whyItFailed,
    decision.workingMethod,
    ...decision.triedAndFailed,
  ]
    .join(' ')
    .toLowerCase()

  for (const tok of tokens) {
    if (haystack.includes(tok)) score += 3
  }
  return score
}

function scorePrimitive(primitive: PrimitiveRecord, matchedFiles: string[], tokens: string[]): number {
  let score = 0
  for (const file of matchedFiles) {
    if (toPosix(file) === toPosix(primitive.path)) score += 12
  }
  const haystack = [
    primitive.name,
    primitive.path,
    primitive.category,
    primitive.purpose,
    ...primitive.keywords,
    ...primitive.useInsteadOf,
  ]
    .join(' ')
    .toLowerCase()

  for (const tok of tokens) {
    if (haystack.includes(tok)) score += 3
  }
  return score
}

export function buildBrief(
  rootDir: string,
  query: string,
  preloadedGraph?: ProjectGraph,
): BriefReport {
  const absRoot = resolve(rootDir)
  const { config, contracts, decisions, primitives } = loadTautBundle(absRoot)
  const graph =
    preloadedGraph ??
    buildProjectGraph(absRoot, {
      tsconfig: config.tsconfig,
      ignoreGlobs: config.ignoreGlobs,
    })

  const rawParts = query
    .split(/[,\s]+/)
    .map((p) => toPosix(p.trim()))
    .filter(Boolean)

  const matchedFileSet = new Set<string>()
  for (const part of rawParts) {
    if (graph.files.has(part)) {
      matchedFileSet.add(part)
      continue
    }
    if (existsSync(resolve(absRoot, part))) {
      matchedFileSet.add(part)
      continue
    }
    if (part.length >= 4 && !part.includes(' ')) {
      const lower = part.toLowerCase()
      for (const rel of graph.files.keys()) {
        if (rel.toLowerCase().includes(lower)) {
          matchedFileSet.add(rel)
        }
      }
    }
  }

  const tokens = tokenizeQuery(query)
  if (matchedFileSet.size === 0 && tokens.length > 0) {
    const scored: Array<{ rel: string; score: number }> = []
    for (const [rel, parsed] of graph.files) {
      const hay = `${rel} ${parsed.exports.join(' ')}`.toLowerCase()
      let s = 0
      for (const tok of tokens) {
        if (hay.includes(tok)) s += 1
      }
      if (s > 0) scored.push({ rel, score: s })
    }
    scored.sort((a, b) => b.score - a.score)
    for (const item of scored.slice(0, 6)) {
      matchedFileSet.add(item.rel)
    }
  }

  const matchedFiles = [...matchedFileSet].sort().slice(0, 10)
  const zones: Record<string, string[]> = {}
  const importedBy: Record<string, string[]> = {}
  const imports: Record<string, string[]> = {}

  for (const file of matchedFiles) {
    zones[file] = zonesForFile(file, config)
    const parsed = graph.files.get(file)
    imports[file] = parsed ? [...parsed.runtimeImports].sort() : []
    const rev = graph.runtimeImporters.get(file)
    importedBy[file] = rev ? [...rev].sort() : []
  }

  const applicableContracts = contracts
    .filter((c) => matchedFiles.some((f) => contractAppliesToFile(c, f)))
    .map((c) => ({
      id: c.id,
      severity: c.severity,
      title: c.title,
      fixHint: c.fixHint,
    }))

  const relevantDecisions = decisions
    .filter((d) => d.status === 'active')
    .map((d) => ({ d, score: scoreDecision(d, matchedFiles, tokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((x) => x.d)

  const relevantPrimitives = primitives
    .map((p) => ({ p, score: scorePrimitive(p, matchedFiles, tokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((x) => x.p)

  return {
    query,
    matchedFiles,
    zones,
    blastRadius: { importedBy, imports },
    applicableContracts,
    relevantDecisions,
    relevantPrimitives,
  }
}

export function findPrimitives(
  rootDir: string,
  query: string,
  preloadedGraph?: ProjectGraph,
): {
  curated: PrimitiveRecord[]
  codeMatches: Array<{ file: string; symbol: string; kind: string; line: number; usedByCount: number }>
} {
  const absRoot = resolve(rootDir)
  const { config, primitives } = loadTautBundle(absRoot)
  const graph =
    preloadedGraph ??
    buildProjectGraph(absRoot, {
      tsconfig: config.tsconfig,
      ignoreGlobs: config.ignoreGlobs,
    })

  const tokens = tokenizeQuery(query)

  const curated =
    tokens.length === 0
      ? primitives
      : primitives
          .map((p) => ({ p, score: scorePrimitive(p, [], tokens) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .map((x) => x.p)

  const codeMatches: Array<{ file: string; symbol: string; kind: string; line: number; usedByCount: number }> = []
  if (tokens.length > 0) {
    for (const [rel, parsed] of graph.files) {
      if (!matchesAny(rel, config.dry.scanGlobs)) continue
      const usedByCount = graph.runtimeImporters.get(rel)?.size ?? 0
      for (const block of parsed.exportedBlocks) {
        const hay = `${rel} ${block.name}`.toLowerCase()
        if (tokens.some((tok) => hay.includes(tok))) {
          codeMatches.push({
            file: rel,
            symbol: block.name,
            kind: block.kind,
            line: block.line,
            usedByCount,
          })
        }
      }
    }
    codeMatches.sort((a, b) => b.usedByCount - a.usedByCount)
  }

  return { curated, codeMatches: codeMatches.slice(0, 15) }
}

/**
 * Computes the minimal set of unit test files impacted by `explicitFiles` or current `git diff`
 * using reverse transitive reachability across the TypeScript import graph.
 */
export function findAffectedTests(
  rootDir: string,
  options: { files?: string[]; baseRef?: string } = {},
): AffectedReport {
  const started = performance.now()
  const absRoot = resolve(rootDir)
  const { config } = loadTautBundle(absRoot)

  // Build a dedicated test-inclusive graph: keep build/e2e ignores, but do not exclude unit tests in `tests/**` or `*.test.*`.
  const graphIgnore = config.ignoreGlobs.filter((g) => {
    const lower = g.toLowerCase()
    if (lower.includes('.test.') || lower.includes('.spec.')) return false
    if (lower === 'tests/**' || lower === 'test/**' || lower === '__tests__/**') return false
    return true
  })
  const graph = buildProjectGraph(absRoot, {
    tsconfig: config.tsconfig,
    ignoreGlobs: [...graphIgnore, 'tests/e2e/**', '**/e2e/**'],
  })

  const changedFiles =
    options.files && options.files.length > 0
      ? options.files.map(toPosix)
      : readGitDiff(absRoot, options.baseRef).changedFiles

  const tsChanged = changedFiles.filter((f) => graph.files.has(f))
  const impactedSet = findReverseImpact(graph, tsChanged)

  let totalTestsInRepo = 0
  const affectedTests: string[] = []
  const impactedModules: string[] = []

  for (const rel of graph.files.keys()) {
    const isTest = TEST_FILE_RE.test(rel)
    if (isTest) totalTestsInRepo += 1
    if (!impactedSet.has(rel)) continue
    if (isTest) affectedTests.push(rel)
    else impactedModules.push(rel)
  }

  affectedTests.sort()
  impactedModules.sort()

  return {
    project: config.project,
    durationMs: Math.round(performance.now() - started),
    changedFiles: tsChanged,
    impactedModules,
    affectedTests,
    totalTestsInRepo,
  }
}

function collectAnyHotspots(graph: ProjectGraph): Array<{ file: string; count: number; lines: number[] }> {
  const hotspots: Array<{ file: string; count: number; lines: number[] }> = []

  for (const [rel, parsed] of graph.files) {
    const lines: number[] = []
    function visit(node: ts.Node) {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const lc = parsed.sourceFile.getLineAndCharacterOfPosition(node.getStart(parsed.sourceFile))
        lines.push(lc.line + 1)
      }
      ts.forEachChild(node, visit)
    }
    visit(parsed.sourceFile)
    if (lines.length > 0) {
      hotspots.push({ file: rel, count: lines.length, lines: lines.slice(0, 10) })
    }
  }

  hotspots.sort((a, b) => b.count - a.count)
  return hotspots
}

export function buildAuditPack(rootDir: string): AuditReport {
  const started = performance.now()
  const absRoot = resolve(rootDir)
  const { config, decisions, primitives } = loadTautBundle(absRoot)
  const graph = buildProjectGraph(absRoot, {
    tsconfig: config.tsconfig,
    ignoreGlobs: config.ignoreGlobs,
  })

  const checkReport = runTautCheck(
    { rootDir: absRoot, mode: 'architect', includeBackend: true },
    graph,
  )

  const clones = findStructuralClones(graph, config)
  const anyHotspots = collectAnyHotspots(graph)

  let totalLines = 0
  const largeFiles: Array<{ file: string; lines: number }> = []
  for (const [rel, parsed] of graph.files) {
    totalLines += parsed.lineCount
    if (parsed.lineCount > 500) {
      largeFiles.push({ file: rel, lines: parsed.lineCount })
    }
  }
  largeFiles.sort((a, b) => b.lines - a.lines)

  const backendSuspects = checkReport.violations.filter((v) => v.category === 'backend')
  const coreViolations = checkReport.violations.filter((v) => v.category !== 'backend')

  return {
    project: config.project,
    generatedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - started),
    summary: {
      tsFiles: graph.files.size,
      totalLines,
      contractErrors: checkReport.errorCount,
      contractWarnings: checkReport.warnCount,
      dryClonePairs: clones.length,
      anyCastHotspots: anyHotspots.length,
      largeFilesOver500Lines: largeFiles.length,
      backendSuspects: backendSuspects.length,
    },
    violations: coreViolations,
    topDryClones: clones.slice(0, 15),
    anyHotspots: anyHotspots.slice(0, 15),
    largeFiles: largeFiles.slice(0, 15),
    backendSuspects: backendSuspects.slice(0, 20),
    canonicalPrimitivesCount: primitives.length,
    activeDecisionsCount: decisions.filter((d) => d.status === 'active').length,
  }
}

export function formatBriefMarkdown(report: BriefReport): string {
  const out: string[] = []
  out.push(`# Taut Brief · \`${report.query}\``)
  out.push('')

  if (report.matchedFiles.length > 0) {
    out.push('## Target files & zones')
    for (const file of report.matchedFiles) {
      const z = report.zones[file]?.join(', ') ?? 'open'
      const callers = report.blastRadius.importedBy[file]?.length ?? 0
      const deps = report.blastRadius.imports[file]?.length ?? 0
      out.push(`- \`${file}\` [${z}] — imports ${deps}, imported by ${callers}`)
      if (callers > 0) {
        const sample = report.blastRadius.importedBy[file].slice(0, 5).map((c) => `\`${c}\``).join(', ')
        out.push(`  - callers: ${sample}${callers > 5 ? ` (+${callers - 5} more)` : ''}`)
      }
    }
    out.push('')
  }

  if (report.relevantDecisions.length > 0) {
    out.push('## Dead-Ends & Working Methods (DO NOT REPEAT)')
    for (const d of report.relevantDecisions) {
      out.push(`- **${d.id}**: ${d.title}`)
      for (const failed of d.triedAndFailed) {
        out.push(`  - Tried & failed: ${failed}`)
      }
      out.push(`  - Why: ${d.whyItFailed}`)
      out.push(`  - Working method: ${d.workingMethod}`)
    }
    out.push('')
  }

  if (report.applicableContracts.length > 0) {
    out.push('## Active Contracts (enforced by Taut)')
    for (const c of report.applicableContracts) {
      out.push(`- [${c.severity.toUpperCase()}] \`${c.id}\`: ${c.title}`)
      out.push(`  - Hint: ${c.fixHint}`)
    }
    out.push('')
  }

  if (report.relevantPrimitives.length > 0) {
    out.push('## Canonical Primitives (reuse instead of reinventing)')
    for (const p of report.relevantPrimitives) {
      out.push(`- **${p.name}** (\`${p.path}\`): ${p.purpose}`)
      if (p.useInsteadOf.length > 0) {
        out.push(`  - Use instead of: ${p.useInsteadOf.join(', ')}`)
      }
    }
    out.push('')
  }

  return out.join('\n').trim() + '\n'
}

export function formatAuditMarkdown(report: AuditReport): string {
  const out: string[] = []
  out.push(`# Taut X-Ray Audit Pack · ${report.project}`)
  out.push(`Generated: ${report.generatedAt} (${report.durationMs} ms, 0 LLM tokens)`)
  out.push('')
  out.push('## Summary')
  out.push(`- TS/TSX modules scanned: **${report.summary.tsFiles}** (${report.summary.totalLines} lines)`)
  out.push(`- Active contracts: **${report.summary.contractErrors} errors**, **${report.summary.contractWarnings} warnings**`)
  out.push(`- Canonical primitives indexed: **${report.canonicalPrimitivesCount}** | Active dead-end records: **${report.activeDecisionsCount}**`)
  out.push(`- DRY structural clone candidates: **${report.summary.dryClonePairs}**`)
  out.push(`- Explicit \`any\` hotspots: **${report.summary.anyCastHotspots}** files`)
  out.push(`- Large files (>500 lines): **${report.summary.largeFilesOver500Lines}**`)
  out.push(`- Cross-repo backend suspects: **${report.summary.backendSuspects}**`)
  out.push('')

  if (report.violations.length > 0) {
    out.push('## Contract / Dead-End / Anti-Cheat Findings')
    for (const v of report.violations) {
      const loc = v.line ? `${v.file}:${v.line}` : v.file
      out.push(`- [${v.severity.toUpperCase()}] \`${v.ruleId}\` at \`${loc}\`: ${v.message}`)
      if (v.trace && v.trace.length > 0) out.push(`  - trace: ${v.trace.join(' -> ')}`)
    }
    out.push('')
  }

  if (report.topDryClones.length > 0) {
    out.push('## Top DRY Structural Clone Candidates')
    for (const c of report.topDryClones) {
      out.push(
        `- **${Math.round(c.similarity * 100)}%** \`${c.fileA}:${c.lineA}\` (\`${c.symbolA}\`) <-> \`${c.fileB}:${c.lineB}\` (\`${c.symbolB}\`)`,
      )
    }
    out.push('')
  }

  if (report.backendSuspects.length > 0) {
    out.push('## Cross-Repo Backend Suspects')
    for (const b of report.backendSuspects) {
      out.push(`- [${b.severity.toUpperCase()}] \`${b.file}:${b.line ?? 1}\` (${b.ruleId}): ${b.message}`)
    }
    out.push('')
  }

  if (report.anyHotspots.length > 0) {
    out.push('## Explicit `any` Hotspots')
    for (const h of report.anyHotspots) {
      out.push(`- \`${h.file}\`: ${h.count}× (lines: ${h.lines.join(', ')})`)
    }
    out.push('')
  }

  if (report.largeFiles.length > 0) {
    out.push('## Oversized Modules (>500 lines)')
    for (const f of report.largeFiles) {
      out.push(`- \`${f.file}\`: ${f.lines} lines`)
    }
    out.push('')
  }

  return out.join('\n').trim() + '\n'
}
