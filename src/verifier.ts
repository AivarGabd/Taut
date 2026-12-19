import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { matchesAny, toPosix, walkFiles } from './glob.ts'
import {
  compileSafeRegex,
  validateConfig,
  validateContractsFile,
  validateDecisionsFile,
  validatePrimitivesFile,
} from './schema.ts'
import { buildProjectGraph, jaccardSimilarity, shortestRuntimePath, type ProjectGraph } from './tsGraph.ts'
import type {
  BackendScanContract,
  BoundaryContract,
  CheckOptions,
  CheckReport,
  Contract,
  DecisionRecord,
  EffectContract,
  InvariantContract,
  PatternContract,
  PrimitivesFile,
  StructuralClone,
  SyntaxFloorContract,
  TaintContract,
  TautConfig,
  TautMode,
  Violation,
} from './types.ts'

const LOOKBEHIND_RE = /\(\?<[=!]/
const TEXT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.css'])
const JS_TS_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i
const BACKEND_EXTENSIONS = new Set(['.py'])
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'self', 'global'])
const INDIRECT_CALL_METHODS = new Set(['call', 'apply', 'bind'])

export function tautDirFor(rootDir: string): string {
  return resolve(rootDir, '.taut')
}

export function loadJsonFile(absPath: string): unknown {
  let raw: string
  try {
    raw = readFileSync(absPath, 'utf8')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Failed to read ${absPath}: ${msg}`)
  }
  try {
    return JSON.parse(raw) as unknown
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Invalid JSON in ${absPath}: ${msg}`)
  }
}

export function loadTautBundle(rootDir: string): {
  config: TautConfig
  contracts: Contract[]
  decisions: DecisionRecord[]
  primitives: PrimitivesFile['primitives']
} {
  const dir = tautDirFor(rootDir)
  if (!existsSync(resolve(dir, 'config.json'))) {
    throw new Error(
      `Missing .taut/config.json in ${resolve(rootDir)}. Run \`taut init\` to initialize Taut in this repository.`,
    )
  }
  const config = validateConfig(loadJsonFile(resolve(dir, 'config.json')))
  const contractsFile = validateContractsFile(loadJsonFile(resolve(dir, 'contracts.json')))
  const decisionsFile = validateDecisionsFile(loadJsonFile(resolve(dir, 'decisions.json')))
  const primitivesFile = validatePrimitivesFile(loadJsonFile(resolve(dir, 'primitives.json')))
  return {
    config,
    contracts: contractsFile.contracts,
    decisions: decisionsFile.decisions,
    primitives: primitivesFile.primitives,
  }
}

function lineCol(sf: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sf.getLineAndCharacterOfPosition(pos)
  return { line: lc.line + 1, column: lc.character + 1 }
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function literalPropertyName(expr: ts.Expression): string | null {
  const inner = unwrapExpr(expr)
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    return inner.text
  }
  return null
}

/**
 * Collects simple file-local variable aliases (e.g. `const req = fetch`,
 * `const req = globalThis.fetch`, `const p = process`, `const { fetch: f } = globalThis`).
 */
function collectLocalAliases(
  sourceFile: ts.SourceFile,
  trackedTargets: ReadonlySet<string>,
): Map<string, string> {
  const aliases = new Map<string, string>()

  function resolveExprToTarget(rawExpr: ts.Expression): string | null {
    const expr = unwrapExpr(rawExpr)
    if (ts.isIdentifier(expr)) {
      if (trackedTargets.has(expr.text)) return expr.text
      return aliases.get(expr.text) ?? null
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const obj = unwrapExpr(expr.expression)
      if (ts.isIdentifier(obj) && GLOBAL_OBJECTS.has(obj.text) && trackedTargets.has(expr.name.text)) {
        return expr.name.text
      }
      if (ts.isIdentifier(obj)) {
        const objTarget = trackedTargets.has(obj.text) ? obj.text : aliases.get(obj.text)
        const combined = objTarget ? `${objTarget}.${expr.name.text}` : `${obj.text}.${expr.name.text}`
        if (trackedTargets.has(combined)) return combined
      }
    }
    if (ts.isElementAccessExpression(expr) && expr.argumentExpression) {
      const prop = literalPropertyName(expr.argumentExpression)
      const obj = unwrapExpr(expr.expression)
      if (prop && ts.isIdentifier(obj)) {
        if (GLOBAL_OBJECTS.has(obj.text) && trackedTargets.has(prop)) return prop
        const objTarget = trackedTargets.has(obj.text) ? obj.text : aliases.get(obj.text)
        const combined = objTarget ? `${objTarget}.${prop}` : `${obj.text}.${prop}`
        if (trackedTargets.has(combined)) return combined
      }
    }
    return null
  }

  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        const mapped = resolveExprToTarget(node.initializer)
        if (mapped) aliases.set(node.name.text, mapped)
      } else if (ts.isObjectBindingPattern(node.name)) {
        const init = unwrapExpr(node.initializer)
        const initIdent = ts.isIdentifier(init) ? init.text : null
        const initTarget = initIdent
          ? (trackedTargets.has(initIdent) ? initIdent : aliases.get(initIdent))
          : null
        if (initIdent && (GLOBAL_OBJECTS.has(initIdent) || initTarget)) {
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue
            const propName = el.propertyName
              ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
                ? el.propertyName.text
                : null)
              : el.name.text
            if (!propName) continue
            if (GLOBAL_OBJECTS.has(initIdent) && trackedTargets.has(propName)) {
              aliases.set(el.name.text, propName)
            } else if (initTarget && trackedTargets.has(`${initTarget}.${propName}`)) {
              aliases.set(el.name.text, `${initTarget}.${propName}`)
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return aliases
}

function matchCallTarget(
  calleeExpr: ts.Expression,
  forbidden: ReadonlySet<string>,
  aliases: Map<string, string>,
): string | null {
  const expr = unwrapExpr(calleeExpr)

  // Direct call: `fetch(...)` or local alias `req(...)`
  if (ts.isIdentifier(expr)) {
    if (forbidden.has(expr.text)) return expr.text
    const mapped = aliases.get(expr.text)
    if (mapped && forbidden.has(mapped)) return mapped
    return null
  }

  // Property call: `globalThis.fetch(...)` or `fetch.call(...)` / `req.apply(...)`
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text
    const obj = unwrapExpr(expr.expression)

    if (ts.isIdentifier(obj) && GLOBAL_OBJECTS.has(obj.text) && forbidden.has(prop)) {
      return `${obj.text}.${prop}`
    }
    if (INDIRECT_CALL_METHODS.has(prop)) {
      const inner = matchCallTarget(obj, forbidden, aliases)
      if (inner) return `${inner}.${prop}`
    }
  }

  // Bracket call: `globalThis['fetch'](...)`
  if (ts.isElementAccessExpression(expr) && expr.argumentExpression) {
    const prop = literalPropertyName(expr.argumentExpression)
    const obj = unwrapExpr(expr.expression)
    if (prop && ts.isIdentifier(obj) && GLOBAL_OBJECTS.has(obj.text) && forbidden.has(prop)) {
      return `${obj.text}['${prop}']`
    }
  }

  return null
}

function checkBoundary(
  contract: BoundaryContract,
  graph: ProjectGraph,
  config: TautConfig,
): Violation[] {
  const violations: Violation[] = []
  const targets = new Set<string>()
  for (const rel of graph.files.keys()) {
    if (matchesAny(rel, contract.targetFiles)) targets.add(rel)
  }
  if (targets.size === 0) return violations

  if (contract.allowedImporters && contract.allowedImporters.length > 0) {
    for (const target of targets) {
      const importers = graph.runtimeImporters.get(target)
      if (!importers) continue
      for (const importer of importers) {
        if (matchesAny(importer, contract.allowedImporters)) continue
        if (matchesAny(importer, config.ignoreGlobs)) continue
        violations.push({
          ruleId: contract.id,
          category: 'contract',
          severity: contract.severity,
          file: importer,
          message: `${contract.title}: direct runtime import of \`${target}\` is not allowed here.`,
          trace: [importer, target],
          fixHint: contract.fixHint,
        })
      }
    }
  }

  if (contract.forbidTransitiveFrom && contract.forbidTransitiveFrom.length > 0) {
    const rpcBoundaries = ['src/lib/*.functions.ts', 'src/pages/**/*.functions.ts', 'src/routes/**/*.functions.ts']
    for (const rel of graph.files.keys()) {
      if (!matchesAny(rel, contract.forbidTransitiveFrom)) continue
      if (targets.has(rel)) continue
      const chain = shortestRuntimePath(graph, rel, targets, rpcBoundaries)
      if (chain) {
        if (chain.length === 2 && violations.some((v) => v.ruleId === contract.id && v.file === rel)) {
          continue
        }
        violations.push({
          ruleId: contract.id,
          category: 'contract',
          severity: contract.severity,
          file: rel,
          message: `${contract.title}: client-reachable module transitively pulls in \`${chain[chain.length - 1]}\`.`,
          trace: chain,
          fixHint: contract.fixHint,
        })
      }
    }
  }

  return violations
}

function checkEffect(contract: EffectContract, graph: ProjectGraph): Violation[] {
  const violations: Violation[] = []
  const forbidden = new Set(contract.forbidCalls)

  for (const [rel, parsed] of graph.files) {
    if (!matchesAny(rel, contract.scope)) continue
    if (matchesAny(rel, contract.exclude)) continue

    const aliases = collectLocalAliases(parsed.sourceFile, forbidden)

    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const matched = matchCallTarget(node.expression, forbidden, aliases)
        if (matched) {
          const { line, column } = lineCol(parsed.sourceFile, node.getStart(parsed.sourceFile))
          violations.push({
            ruleId: contract.id,
            category: 'contract',
            severity: contract.severity,
            file: rel,
            line,
            column,
            message: `${contract.title}: forbidden call \`${matched}()\`.`,
            fixHint: contract.fixHint,
          })
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(parsed.sourceFile)
  }

  return violations
}

function checkTaint(contract: TaintContract, graph: ProjectGraph): Violation[] {
  const violations: Violation[] = []
  const forbidCalls = new Set(contract.forbidCalls ?? [])
  const forbidMembers = new Set(contract.forbidMemberAccess ?? [])

  // Split member rules like `process.env` into `{ obj: 'process', prop: 'env' }`.
  const memberPairs = [...forbidMembers]
    .map((m) => {
      const dot = m.indexOf('.')
      return dot > 0 ? { full: m, obj: m.slice(0, dot), prop: m.slice(dot + 1) } : null
    })
    .filter((x): x is { full: string; obj: string; prop: string } => x !== null)

  const trackedTargets = new Set<string>([...forbidCalls, ...forbidMembers])
  for (const pair of memberPairs) trackedTargets.add(pair.obj)

  for (const [rel, parsed] of graph.files) {
    if (!matchesAny(rel, contract.scope)) continue
    if (matchesAny(rel, contract.exclude)) continue

    const aliases = collectLocalAliases(parsed.sourceFile, trackedTargets)

    function visit(node: ts.Node) {
      if (forbidCalls.size > 0 && ts.isCallExpression(node)) {
        const matched = matchCallTarget(node.expression, forbidCalls, aliases)
        if (matched) {
          const { line, column } = lineCol(parsed.sourceFile, node.getStart(parsed.sourceFile))
          violations.push({
            ruleId: contract.id,
            category: 'contract',
            severity: contract.severity,
            file: rel,
            line,
            column,
            message: `${contract.title}: restricted call \`${matched}()\` reached disallowed scope.`,
            fixHint: contract.fixHint,
          })
        }
      }

      if (forbidMembers.size > 0) {
        // 1. Direct or aliased PropertyAccess: `process.env`, `proc.env`
        if (ts.isPropertyAccessExpression(node)) {
          const text = node.getText(parsed.sourceFile)
          let hit: string | null = forbidMembers.has(text) ? text : null
          if (!hit) {
            const obj = unwrapExpr(node.expression)
            if (ts.isIdentifier(obj)) {
              const resolvedObj = aliases.get(obj.text) ?? obj.text
              const candidate = `${resolvedObj}.${node.name.text}`
              if (forbidMembers.has(candidate)) hit = candidate
            }
          }
          if (hit) {
            const { line, column } = lineCol(parsed.sourceFile, node.getStart(parsed.sourceFile))
            violations.push({
              ruleId: contract.id,
              category: 'contract',
              severity: contract.severity,
              file: rel,
              line,
              column,
              message: `${contract.title}: forbidden member access \`${hit}\`.`,
              fixHint: contract.fixHint,
            })
          }
        }

        // 2. Bracket access: `process['env']`, `proc["env"]`
        if (ts.isElementAccessExpression(node) && node.argumentExpression) {
          const prop = literalPropertyName(node.argumentExpression)
          const obj = unwrapExpr(node.expression)
          if (prop && ts.isIdentifier(obj)) {
            const resolvedObj = aliases.get(obj.text) ?? obj.text
            const candidate = `${resolvedObj}.${prop}`
            if (forbidMembers.has(candidate)) {
              const { line, column } = lineCol(parsed.sourceFile, node.getStart(parsed.sourceFile))
              violations.push({
                ruleId: contract.id,
                category: 'contract',
                severity: contract.severity,
                file: rel,
                line,
                column,
                message: `${contract.title}: forbidden bracket access \`${obj.text}['${prop}']\` (${candidate}).`,
                fixHint: contract.fixHint,
              })
            }
          }
        }

        // 3. Destructuring alias: `const { env } = process`
        if (
          ts.isVariableDeclaration(node) &&
          ts.isObjectBindingPattern(node.name) &&
          node.initializer
        ) {
          const init = unwrapExpr(node.initializer)
          if (ts.isIdentifier(init)) {
            const resolvedObj = aliases.get(init.text) ?? init.text
            for (const el of node.name.elements) {
              const propName = el.propertyName
                ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
                  ? el.propertyName.text
                  : null)
                : ts.isIdentifier(el.name)
                  ? el.name.text
                  : null
              if (!propName) continue
              const candidate = `${resolvedObj}.${propName}`
              if (forbidMembers.has(candidate)) {
                const { line, column } = lineCol(parsed.sourceFile, el.getStart(parsed.sourceFile))
                violations.push({
                  ruleId: contract.id,
                  category: 'contract',
                  severity: contract.severity,
                  file: rel,
                  line,
                  column,
                  message: `${contract.title}: forbidden destructured access \`{ ${propName} } = ${init.text}\` (${candidate}).`,
                  fixHint: contract.fixHint,
                })
              }
            }
          }
        }
      }

      ts.forEachChild(node, visit)
    }

    visit(parsed.sourceFile)
  }

  return violations
}

function exprMatchesLiteral(
  expr: ts.Expression | undefined,
  expected: boolean | string | number | null,
): boolean {
  if (!expr) return false
  if (expected === false) return expr.kind === ts.SyntaxKind.FalseKeyword
  if (expected === true) return expr.kind === ts.SyntaxKind.TrueKeyword
  if (expected === null) return expr.kind === ts.SyntaxKind.NullKeyword
  if (typeof expected === 'string') return ts.isStringLiteral(expr) && expr.text === expected
  if (typeof expected === 'number') return ts.isNumericLiteral(expr) && Number(expr.text) === expected
  return false
}

function checkInvariant(contract: InvariantContract, graph: ProjectGraph): Violation[] {
  const rel = toPosix(contract.file)
  const parsed = graph.files.get(rel)
  if (!parsed) {
    return [
      {
        ruleId: contract.id,
        category: 'contract',
        severity: contract.severity,
        file: rel,
        message: `${contract.title}: target file \`${rel}\` is missing.`,
        fixHint: contract.fixHint,
      },
    ]
  }

  let foundFn: ts.FunctionLikeDeclaration | null = null
  for (const stmt of parsed.sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === contract.functionName) {
      foundFn = stmt
      break
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.name.text === contract.functionName &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          foundFn = decl.initializer
          break
        }
      }
    }
  }

  if (!foundFn || !foundFn.body) {
    return [
      {
        ruleId: contract.id,
        category: 'contract',
        severity: contract.severity,
        file: rel,
        message: `${contract.title}: function \`${contract.functionName}\` not found.`,
        fixHint: contract.fixHint,
      },
    ]
  }

  const { line, column } = lineCol(parsed.sourceFile, foundFn.getStart(parsed.sourceFile))

  if (!ts.isBlock(foundFn.body)) {
    if (!exprMatchesLiteral(foundFn.body, contract.mustReturnLiteral)) {
      return [
        {
          ruleId: contract.id,
          category: 'contract',
          severity: contract.severity,
          file: rel,
          line,
          column,
          message: `${contract.title}: \`${contract.functionName}\` does not unconditionally return \`${JSON.stringify(contract.mustReturnLiteral)}\`.`,
          fixHint: contract.fixHint,
        },
      ]
    }
    return []
  }

  const stmts = foundFn.body.statements
  if (
    stmts.length !== 1 ||
    !ts.isReturnStatement(stmts[0]) ||
    !exprMatchesLiteral(stmts[0].expression, contract.mustReturnLiteral)
  ) {
    return [
      {
        ruleId: contract.id,
        category: 'contract',
        severity: contract.severity,
        file: rel,
        line,
        column,
        message: `${contract.title}: \`${contract.functionName}\` must unconditionally return literal \`${JSON.stringify(contract.mustReturnLiteral)}\`.`,
        fixHint: contract.fixHint,
      },
    ]
  }

  return []
}

function checkSyntaxFloor(contract: SyntaxFloorContract, graph: ProjectGraph): Violation[] {
  const violations: Violation[] = []
  if (!contract.forbidRegexLookbehind) return violations

  for (const [rel, parsed] of graph.files) {
    if (!matchesAny(rel, contract.scope)) continue
    if (matchesAny(rel, contract.exclude)) continue

    function visit(node: ts.Node) {
      if (ts.isRegularExpressionLiteral(node)) {
        if (LOOKBEHIND_RE.test(node.text)) {
          const { line, column } = lineCol(parsed.sourceFile, node.getStart(parsed.sourceFile))
          violations.push({
            ruleId: contract.id,
            category: 'contract',
            severity: contract.severity,
            file: rel,
            line,
            column,
            message: `${contract.title}: regex literal uses lookbehind (${node.text.slice(0, 60)}).`,
            fixHint: contract.fixHint,
          })
        }
      } else if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'RegExp' &&
        node.arguments &&
        node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        if (LOOKBEHIND_RE.test(node.arguments[0].text)) {
          const { line, column } = lineCol(parsed.sourceFile, node.getStart(parsed.sourceFile))
          violations.push({
            ruleId: contract.id,
            category: 'contract',
            severity: contract.severity,
            file: rel,
            line,
            column,
            message: `${contract.title}: dynamic RegExp uses lookbehind.`,
            fixHint: contract.fixHint,
          })
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(parsed.sourceFile)
  }

  return violations
}

function checkPatternContract(
  contract: PatternContract,
  rootDir: string,
  ignoreGlobs: string[],
): Violation[] {
  const violations: Violation[] = []
  const files = walkFiles(rootDir, TEXT_EXTENSIONS, ignoreGlobs)
  const compiled = contract.forbidPatterns.map((p, idx) => ({
    re: compileSafeRegex(p.pattern, `contract "${contract.id}" forbidPatterns[${idx}]`, 'g'),
    reason: p.reason,
  }))

  for (const rel of files) {
    if (!matchesAny(rel, contract.scope)) continue
    if (matchesAny(rel, contract.exclude)) continue
    let text: string
    try {
      text = readFileSync(resolve(rootDir, rel), 'utf8')
    } catch {
      continue
    }
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]
      for (const { re, reason } of compiled) {
        re.lastIndex = 0
        if (re.test(lineText)) {
          violations.push({
            ruleId: contract.id,
            category: 'contract',
            severity: contract.severity,
            file: rel,
            line: i + 1,
            message: `${contract.title}: ${reason}`,
            fixHint: contract.fixHint,
          })
        }
      }
    }
  }

  return violations
}

function checkDeadEndTriggers(
  decisions: DecisionRecord[],
  rootDir: string,
  ignoreGlobs: string[],
): Violation[] {
  const violations: Violation[] = []
  const files = walkFiles(rootDir, TEXT_EXTENSIONS, ignoreGlobs)

  for (const decision of decisions) {
    if (decision.status !== 'active' || !decision.forbidPatterns?.length) continue
    for (let idx = 0; idx < decision.forbidPatterns.length; idx++) {
      const rule = decision.forbidPatterns[idx]
      const re = compileSafeRegex(rule.pattern, `decision "${decision.id}" forbidPatterns[${idx}]`)
      for (const rel of files) {
        if (!matchesAny(rel, rule.scope)) continue
        let text: string
        try {
          text = readFileSync(resolve(rootDir, rel), 'utf8')
        } catch {
          continue
        }
        const lines = text.split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          const trimmed = lines[i].trim()
          if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
          if (re.test(lines[i])) {
            violations.push({
              ruleId: `dead-end:${decision.id}`,
              category: 'dead-end',
              severity: 'error',
              file: rel,
              line: i + 1,
              message: `Dead-end pattern re-introduced (${decision.title}): ${rule.reason}`,
              fixHint: `Working method: ${decision.workingMethod}`,
            })
          }
        }
      }
    }
  }

  return violations
}

/**
 * Heuristic Python scanner for sibling backend repositories (indentation-based loop check
 * for DB calls + FastAPI StreamingResponse proxy routes). Does not parse SQL files.
 */
export function scanBackendSuspects(
  contract: BackendScanContract,
  rootDir: string,
  backendRoot?: string,
): Violation[] {
  if (!backendRoot) return []
  const absBackend = resolve(rootDir, backendRoot)
  if (!existsSync(absBackend)) return []

  const violations: Violation[] = []
  const files = walkFiles(absBackend, BACKEND_EXTENSIONS, [
    'tests/**',
    'scripts/**',
    'training/**',
    'data/**',
    '**/*_test.py',
    '**/test_*.py',
  ])

  const checkDbLoop = contract.checks.includes('python_db_in_loop')
  const checkVpsRoute = contract.checks.includes('vps_stream_route_audit')
  const dbCallRe = /\b(?:cur|cursor|conn|db|session|supabase)\s*\.\s*(?:execute|fetchone|fetchall|table|rpc)\s*\(/
  const routeRe = /@(?:router|app)\.(?:get|post|api_route)\s*\(\s*["']([^"']*(?:proxy|hls_seg|hls_manifest|stream)[^"']*)["']/i

  for (const rel of files) {
    let text: string
    try {
      text = readFileSync(resolve(absBackend, rel), 'utf8')
    } catch {
      continue
    }
    const lines = text.split(/\r?\n/)
    let loopIndent = -1
    let pendingRoute: { path: string; line: number } | null = null

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]
      const trimmed = raw.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const indent = raw.length - raw.trimStart().length

      if (loopIndent >= 0 && indent <= loopIndent) {
        loopIndent = -1
      }
      if (/^(?:async\s+)?(?:for|while)\b/.test(trimmed)) {
        loopIndent = indent
      } else if (checkDbLoop && loopIndent >= 0 && dbCallRe.test(trimmed) && !trimmed.includes('executemany')) {
        violations.push({
          ruleId: `${contract.id}:n-plus-1`,
          category: 'backend',
          severity: contract.severity,
          file: toPosix(`${backendRoot}/${rel}`),
          line: i + 1,
          message: `Heuristic Python N+1 DB call inside loop: \`${trimmed.slice(0, 90)}\`.`,
          fixHint: contract.fixHint,
        })
      }

      if (checkVpsRoute) {
        const m = routeRe.exec(trimmed)
        if (m) {
          pendingRoute = { path: m[1], line: i + 1 }
        } else if (pendingRoute && i - pendingRoute.line <= 40 && trimmed.includes('StreamingResponse')) {
          violations.push({
            ruleId: `${contract.id}:vps-stream`,
            category: 'backend',
            severity: contract.severity,
            file: toPosix(`${backendRoot}/${rel}`),
            line: pendingRoute.line,
            message: `Backend route \`${pendingRoute.path}\` uses StreamingResponse — verify it cannot proxy restricted media through the app server.`,
            fixHint: contract.fixHint,
          })
          pendingRoute = null
        } else if (pendingRoute && i - pendingRoute.line > 40) {
          pendingRoute = null
        }
      }
    }
  }

  return violations
}

export interface GitDiffChange {
  file: string
  isUntracked?: boolean
  addedLines: Array<{ line: number; text: string }>
}

export interface GitDiffResult {
  ok: boolean
  error?: string
  source: string
  changedFiles: string[]
  newFiles: string[]
  untrackedFiles: string[]
  diffChanges: GitDiffChange[]
}

export function readGitDiff(rootDir: string, baseRef?: string): GitDiffResult {
  const source = baseRef ? `git diff ${baseRef} + untracked` : 'git diff HEAD + untracked'
  try {
    const statusOut = execFileSync('git', ['status', '--porcelain'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const changedFiles = new Set<string>()
    const newFiles = new Set<string>()
    const untrackedFiles: string[] = []

    for (const rawLine of statusOut.split(/\r?\n/)) {
      if (rawLine.length < 4) continue
      const code = rawLine.slice(0, 2)
      let filePath = rawLine.slice(3).trim()
      if (filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ')[1].trim()
      }
      if (filePath.startsWith('"') && filePath.endsWith('"')) {
        filePath = filePath.slice(1, -1)
      }
      const norm = toPosix(filePath)
      changedFiles.add(norm)
      if (code === '??') {
        newFiles.add(norm)
        untrackedFiles.push(norm)
      } else if (code.includes('A')) {
        newFiles.add(norm)
      }
    }

    const diffArgs = baseRef ? ['diff', '--unified=0', baseRef] : ['diff', '--unified=0', 'HEAD']
    const diffOut = execFileSync('git', diffArgs, {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const diffChanges: GitDiffChange[] = []
    let current: GitDiffChange | null = null
    let currentLine = 0

    for (const line of diffOut.split(/\r?\n/)) {
      if (line.startsWith('+++ b/')) {
        const f = toPosix(line.slice(6).trim())
        changedFiles.add(f)
        current = { file: f, addedLines: [] }
        diffChanges.push(current)
      } else if (line.startsWith('@@ ')) {
        const m = /\+(\d+)/.exec(line)
        currentLine = m ? Number(m[1]) : 0
      } else if (current && line.startsWith('+') && !line.startsWith('+++')) {
        current.addedLines.push({ line: currentLine, text: line.slice(1) })
        currentLine += 1
      }
    }

    // Include untracked files directly so Anti-Cheat inspects brand-new files before `git add`.
    for (const rel of untrackedFiles) {
      if (!JS_TS_FILE_RE.test(rel)) continue
      const abs = resolve(rootDir, rel)
      if (!existsSync(abs)) continue
      try {
        const text = readFileSync(abs, 'utf8')
        const lines = text.split(/\r?\n/)
        diffChanges.push({
          file: rel,
          isUntracked: true,
          addedLines: lines.map((textLine, idx) => ({ line: idx + 1, text: textLine })),
        })
      } catch {
        // Ignore unreadable transient files.
      }
    }

    return {
      ok: true,
      source,
      changedFiles: [...changedFiles],
      newFiles: [...newFiles],
      untrackedFiles,
      diffChanges,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      error: msg.split(/\r?\n/)[0] || 'git diff failed',
      source: `${source} (unavailable)`,
      changedFiles: [],
      newFiles: [],
      untrackedFiles: [],
      diffChanges: [],
    }
  }
}

function findEmptyCatchClausesInAddedLines(
  rootDir: string,
  change: GitDiffChange,
): Array<{ line: number }> {
  if (!JS_TS_FILE_RE.test(change.file)) return []
  const abs = resolve(rootDir, change.file)
  if (!existsSync(abs)) return []

  let text: string
  try {
    text = readFileSync(abs, 'utf8')
  } catch {
    return []
  }

  const addedLineSet = new Set(change.addedLines.map((l) => l.line))
  const kind = change.file.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : change.file.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : change.file.endsWith('.js') || change.file.endsWith('.mjs') || change.file.endsWith('.cjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS

  const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.ES2022, true, kind)
  const hits: Array<{ line: number }> = []

  function visit(node: ts.Node) {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1
      let overlapsAdded = Boolean(change.isUntracked)
      if (!overlapsAdded) {
        for (let ln = startLine; ln <= endLine; ln++) {
          if (addedLineSet.has(ln)) {
            overlapsAdded = true
            break
          }
        }
      }
      if (overlapsAdded) {
        hits.push({ line: startLine })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return hits
}

function checkArchitectLockAndAntiCheat(
  config: TautConfig,
  rootDir: string,
  mode: TautMode,
  diffOnly: boolean,
  baseRef?: string,
): { violations: Violation[]; diff: GitDiffResult } {
  const violations: Violation[] = []
  const diff = readGitDiff(rootDir, baseRef)

  // Fail-closed whenever diff verification is required (Builder mode, --diff, or explicit --base).
  if (!diff.ok) {
    if (mode === 'builder' || diffOnly || Boolean(baseRef)) {
      violations.push({
        ruleId: 'git:diff-unavailable',
        category: 'git',
        severity: 'error',
        file: '.',
        message: `Git diff unavailable (${diff.error ?? 'unknown error'}): refusing to pass fail-open in ${mode} mode.`,
        fixHint: 'Ensure git is installed, this directory is a valid git repo with at least one commit, and `--base` points to a valid ref.',
      })
    }
    return { violations, diff }
  }

  if (mode === 'builder') {
    for (const file of diff.changedFiles) {
      if (matchesAny(file, config.zones.protected)) {
        violations.push({
          ruleId: 'architect-lock:protected-zone',
          category: 'architect-lock',
          severity: 'error',
          file,
          message: `Builder mode cannot modify protected Architect-Lock file \`${file}\`.`,
          fixHint: 'Escalate this edit to Architect mode (`--mode architect`) or revert changes to protected files.',
        })
      }
    }
  }

  const hasEmptyCatchRule = config.antiCheat.forbidInDiff.find((r) => r.id === 'no-empty-catch')
  const lineRules = config.antiCheat.forbidInDiff
    .filter((r) => r.id !== 'no-empty-catch')
    .map((rule) => ({
      ...rule,
      re: compileSafeRegex(rule.pattern, `antiCheat "${rule.id}"`),
    }))

  const antiCheatSeverity = mode === 'builder' ? 'error' : 'warn'

  for (const change of diff.diffChanges) {
    if (matchesAny(change.file, ['.taut/**', 'docs/**'])) continue
    const isTest = /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(change.file)

    for (const added of change.addedLines) {
      const trimmed = added.text.trim()
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue
      for (const rule of lineRules) {
        if (rule.id === 'no-skipped-tests' && !isTest) continue
        if (rule.id !== 'no-skipped-tests' && isTest) continue
        if (rule.re.test(added.text)) {
          violations.push({
            ruleId: `anti-cheat:${rule.id}`,
            category: 'anti-cheat',
            severity: antiCheatSeverity,
            file: change.file,
            line: added.line,
            message: `Anti-cheat triggered in ${change.isUntracked ? 'untracked file' : 'diff'}: ${rule.message}`,
            fixHint: 'Fix the underlying type or error condition properly instead of bypassing verification.',
          })
        }
      }
    }

    // AST-based empty catch check handles both single-line and multiline empty catch blocks.
    if (hasEmptyCatchRule && !isTest) {
      for (const hit of findEmptyCatchClausesInAddedLines(rootDir, change)) {
        violations.push({
          ruleId: 'anti-cheat:no-empty-catch',
          category: 'anti-cheat',
          severity: antiCheatSeverity,
          file: change.file,
          line: hit.line,
          message: `Anti-cheat triggered in ${change.isUntracked ? 'untracked file' : 'diff'}: ${hasEmptyCatchRule.message}`,
          fixHint: 'Handle or rethrow the error explicitly instead of leaving an empty catch block.',
        })
      }
    }
  }

  return { violations, diff }
}

export function findStructuralClones(
  graph: ProjectGraph,
  config: TautConfig,
  onlyIncludeFiles?: ReadonlySet<string>,
): StructuralClone[] {
  const blocks = []
  for (const [rel, parsed] of graph.files) {
    if (!matchesAny(rel, config.dry.scanGlobs)) continue
    for (const b of parsed.exportedBlocks) {
      if (b.tokenCount >= config.dry.minTokens && b.shingles.size >= 8) {
        blocks.push(b)
      }
    }
  }

  const clones: StructuralClone[] = []
  for (let i = 0; i < blocks.length; i++) {
    for (let j = i + 1; j < blocks.length; j++) {
      const a = blocks[i]
      const b = blocks[j]
      if (a.file === b.file) continue
      if (onlyIncludeFiles && !onlyIncludeFiles.has(a.file) && !onlyIncludeFiles.has(b.file)) continue
      const ratio = Math.min(a.shingles.size, b.shingles.size) / Math.max(a.shingles.size, b.shingles.size)
      if (ratio < config.dry.similarityThreshold) continue
      const sim = jaccardSimilarity(a.shingles, b.shingles)
      if (sim >= config.dry.similarityThreshold) {
        clones.push({
          fileA: a.file,
          symbolA: a.name,
          lineA: a.line,
          fileB: b.file,
          symbolB: b.name,
          lineB: b.line,
          similarity: Number(sim.toFixed(2)),
          tokenCountA: a.tokenCount,
          tokenCountB: b.tokenCount,
        })
      }
    }
  }

  clones.sort((x, y) => y.similarity - x.similarity)
  return clones
}

export function runTautCheck(
  options: CheckOptions,
  preloadedGraph?: ProjectGraph,
): CheckReport {
  const started = performance.now()
  const rootDir = resolve(options.rootDir)
  const mode = options.mode ?? 'architect'
  const diffOnly = Boolean(options.diffOnly)
  const { config, contracts, decisions } = loadTautBundle(rootDir)

  const graph =
    preloadedGraph ??
    buildProjectGraph(rootDir, {
      tsconfig: config.tsconfig,
      ignoreGlobs: config.ignoreGlobs,
    })

  const violations: Violation[] = []

  for (const contract of contracts) {
    switch (contract.kind) {
      case 'boundary':
        violations.push(...checkBoundary(contract, graph, config))
        break
      case 'effect':
        violations.push(...checkEffect(contract, graph))
        break
      case 'taint':
        violations.push(...checkTaint(contract, graph))
        break
      case 'invariant':
        violations.push(...checkInvariant(contract, graph))
        break
      case 'syntax_floor':
        violations.push(...checkSyntaxFloor(contract, graph))
        break
      case 'pattern':
        violations.push(...checkPatternContract(contract, rootDir, config.ignoreGlobs))
        break
      case 'backend_scan':
        if (options.includeBackend !== false) {
          violations.push(...scanBackendSuspects(contract, rootDir, config.backendRoot))
        }
        break
    }
  }

  violations.push(...checkDeadEndTriggers(decisions, rootDir, config.ignoreGlobs))

  const { violations: diffViolations, diff } = checkArchitectLockAndAntiCheat(
    config,
    rootDir,
    mode,
    diffOnly,
    options.baseRef,
  )
  violations.push(...diffViolations)

  if (options.includeDryNewFiles && diff.ok && diff.newFiles.length > 0) {
    const newSet = new Set(diff.newFiles)
    const clones = findStructuralClones(graph, config, newSet)
    for (const clone of clones.slice(0, 10)) {
      const targetFile = newSet.has(clone.fileA) ? clone.fileA : clone.fileB
      const existingFile = targetFile === clone.fileA ? clone.fileB : clone.fileA
      const existingSym = targetFile === clone.fileA ? clone.symbolB : clone.symbolA
      violations.push({
        ruleId: 'dry:new-file-clone',
        category: 'dry',
        severity: 'warn',
        file: targetFile,
        line: targetFile === clone.fileA ? clone.lineA : clone.lineB,
        message: `New symbol closely duplicates existing \`${existingSym}\` in \`${existingFile}\` (${Math.round(clone.similarity * 100)}% structural match).`,
        fixHint: `Consider reusing or extending \`${existingFile}\` instead of creating a parallel copy.`,
      })
    }
  }

  const finalViolations =
    diffOnly && diff.ok && diff.changedFiles.length > 0
      ? violations.filter(
          (v) =>
            diff.changedFiles.includes(v.file) ||
            v.category === 'architect-lock' ||
            v.category === 'anti-cheat' ||
            v.category === 'git',
        )
      : violations

  const errorCount = finalViolations.filter((v) => v.severity === 'error').length
  const warnCount = finalViolations.filter((v) => v.severity === 'warn').length

  return {
    project: config.project,
    mode,
    diffSource: diff.source,
    durationMs: Math.round(performance.now() - started),
    filesScanned: graph.files.size,
    contractsChecked: contracts.length,
    decisionsChecked: decisions.filter((d) => d.status === 'active').length,
    passed: errorCount === 0,
    errorCount,
    warnCount,
    violations: finalViolations,
  }
}
