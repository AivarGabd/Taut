import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import ts from 'typescript'
import { matchesAny, relPosix, toPosix, walkFiles } from './glob.ts'

export interface ExportedBlock {
  file: string
  name: string
  kind: 'component' | 'hook' | 'function'
  line: number
  tokenCount: number
  shingles: Set<string>
}

export interface ParsedFile {
  relPath: string
  absPath: string
  text: string
  lineCount: number
  sourceFile: ts.SourceFile
  runtimeImports: Set<string>
  typeImports: Set<string>
  exports: string[]
  exportedBlocks: ExportedBlock[]
}

export interface ProjectGraph {
  rootDir: string
  files: Map<string, ParsedFile>
  /** Reverse map: target file -> set of files that runtime-import it. */
  runtimeImporters: Map<string, Set<string>>
  /** Reverse map: target file -> set of files that type-import it. */
  typeImporters: Map<string, Set<string>>
}

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])

function loadCompilerOptions(rootDir: string, tsconfigRel = 'tsconfig.json'): ts.CompilerOptions {
  const tsconfigPath = resolve(rootDir, tsconfigRel)
  if (existsSync(tsconfigPath)) {
    const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile)
    if (!read.error) {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, rootDir)
      return parsed.options
    }
  }
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
  }
}

function scriptKindFor(path: string): ts.ScriptKind {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (path.endsWith('.js') || path.endsWith('.mjs') || path.endsWith('.cjs')) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function isImportDeclarationTypeOnly(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name) return false
  const bindings = clause.namedBindings
  if (!bindings) return false
  if (ts.isNamespaceImport(bindings)) return false
  if (bindings.elements.length === 0) return false
  return bindings.elements.every((el) => el.isTypeOnly)
}

function isExportDeclarationTypeOnly(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true
  const clause = node.exportClause
  if (clause && ts.isNamedExports(clause) && clause.elements.length > 0) {
    return clause.elements.every((el) => el.isTypeOnly)
  }
  return false
}

function extractAliasPrefixes(compilerOptions: ts.CompilerOptions): string[] {
  const prefixes = new Set<string>(['./', '../', '#/', '@/', '~/'])
  if (compilerOptions.paths) {
    for (const pattern of Object.keys(compilerOptions.paths)) {
      const star = pattern.indexOf('*')
      const prefix = star >= 0 ? pattern.slice(0, star) : pattern
      if (prefix) prefixes.add(prefix)
    }
  }
  return [...prefixes]
}

function shouldAttemptResolve(
  specifier: string,
  aliasPrefixes: string[],
  hasBaseUrl: boolean,
): boolean {
  if (!specifier || specifier.startsWith('node:')) return false
  if (specifier.startsWith('.')) return true
  for (const prefix of aliasPrefixes) {
    if (specifier === prefix || specifier.startsWith(prefix)) return true
  }
  // When tsconfig defines baseUrl, non-scoped local specifiers may resolve to workspace files.
  return hasBaseUrl
}

function buildAstShingles(node: ts.Node, sourceFile: ts.SourceFile): { count: number; shingles: Set<string> } {
  const tokens: string[] = []

  function visit(n: ts.Node) {
    if (ts.isTypeNode(n)) return
    switch (n.kind) {
      case ts.SyntaxKind.Identifier:
        tokens.push('ID')
        return
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
        tokens.push('STR')
        return
      case ts.SyntaxKind.NumericLiteral:
        tokens.push('NUM')
        return
      case ts.SyntaxKind.JsxOpeningElement:
      case ts.SyntaxKind.JsxSelfClosingElement: {
        const tag = (n as ts.JsxOpeningElement | ts.JsxSelfClosingElement).tagName.getText(sourceFile)
        tokens.push(tag[0] && tag[0] === tag[0].toLowerCase() ? `JSX:${tag}` : 'JSX:CMP')
        break
      }
      case ts.SyntaxKind.CallExpression: {
        const expr = (n as ts.CallExpression).expression
        if (ts.isIdentifier(expr)) {
          const name = expr.text
          if (name.startsWith('use') || name === 'fetch' || name === 'setTimeout') {
            tokens.push(`CALL:${name}`)
          } else {
            tokens.push('CALL')
          }
        } else if (ts.isPropertyAccessExpression(expr)) {
          tokens.push(`MCALL:${expr.name.text}`)
        } else {
          tokens.push('CALL')
        }
        break
      }
      default:
        if (
          ts.isIfStatement(n) ||
          ts.isForStatement(n) ||
          ts.isForOfStatement(n) ||
          ts.isForInStatement(n) ||
          ts.isWhileStatement(n) ||
          ts.isSwitchStatement(n) ||
          ts.isReturnStatement(n) ||
          ts.isTryStatement(n) ||
          ts.isConditionalExpression(n) ||
          ts.isBinaryExpression(n) ||
          ts.isAwaitExpression(n) ||
          ts.isArrowFunction(n) ||
          ts.isFunctionDeclaration(n) ||
          ts.isObjectLiteralExpression(n) ||
          ts.isArrayLiteralExpression(n)
        ) {
          tokens.push(ts.SyntaxKind[n.kind])
        }
    }
    ts.forEachChild(n, visit)
  }

  visit(node)

  const shingles = new Set<string>()
  const k = 5
  for (let i = 0; i <= tokens.length - k; i++) {
    shingles.add(tokens.slice(i, i + k).join('|'))
  }
  return { count: tokens.length, shingles }
}

function classifySymbol(name: string, file: string): 'component' | 'hook' | 'function' {
  if (/^use[A-Z]/.test(name)) return 'hook'
  if (/^[A-Z]/.test(name) && file.endsWith('.tsx')) return 'component'
  return 'function'
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false
  const mods = ts.getModifiers(node)
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
}

function extractExportsAndBlocks(sourceFile: ts.SourceFile, relPath: string): {
  exports: string[]
  blocks: ExportedBlock[]
} {
  const exports: string[] = []
  const blocks: ExportedBlock[] = []

  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && hasExportModifier(stmt) && stmt.name) {
      const name = stmt.name.text
      exports.push(name)
      const { count, shingles } = buildAstShingles(stmt, sourceFile)
      const line = sourceFile.getLineAndCharacterOfPosition(stmt.getStart(sourceFile)).line + 1
      blocks.push({
        file: relPath,
        name,
        kind: classifySymbol(name, relPath),
        line,
        tokenCount: count,
        shingles,
      })
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue
        const name = decl.name.text
        exports.push(name)
        if (decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          const { count, shingles } = buildAstShingles(decl.initializer, sourceFile)
          const line = sourceFile.getLineAndCharacterOfPosition(decl.getStart(sourceFile)).line + 1
          blocks.push({
            file: relPath,
            name,
            kind: classifySymbol(name, relPath),
            line,
            tokenCount: count,
            shingles,
          })
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        exports.push(el.name.text)
      }
    }
  }

  return { exports, blocks }
}

export function buildProjectGraph(
  rootDir: string,
  options: { tsconfig?: string; ignoreGlobs?: string[]; scanRoots?: string[] } = {},
): ProjectGraph {
  const absRoot = resolve(rootDir)
  let realRoot = absRoot
  try {
    realRoot = realpathSync(absRoot)
  } catch {
    // Keep absRoot when realpath is unavailable.
  }
  const compilerOptions = loadCompilerOptions(absRoot, options.tsconfig)
  const aliasPrefixes = extractAliasPrefixes(compilerOptions)
  const hasBaseUrl = Boolean(compilerOptions.baseUrl)
  const resolutionHost: ts.ModuleResolutionHost = ts.sys
  const resolutionCache = ts.createModuleResolutionCache(
    absRoot,
    (f) => f.toLowerCase(),
    compilerOptions,
  )

  const allFiles = walkFiles(absRoot, TS_EXTENSIONS, options.ignoreGlobs ?? [])
  const selected =
    options.scanRoots && options.scanRoots.length > 0
      ? allFiles.filter((f) => matchesAny(f, options.scanRoots))
      : allFiles

  const files = new Map<string, ParsedFile>()
  const runtimeImporters = new Map<string, Set<string>>()
  const typeImporters = new Map<string, Set<string>>()

  function resolveSpecifier(fromAbs: string, specifier: string): string | null {
    if (!shouldAttemptResolve(specifier, aliasPrefixes, hasBaseUrl)) return null
    const res = ts.resolveModuleName(
      specifier,
      fromAbs,
      compilerOptions,
      resolutionHost,
      resolutionCache,
    )
    const resolvedFile = res.resolvedModule?.resolvedFileName
    if (!resolvedFile) return null
    if (resolvedFile.includes('node_modules')) return null
    // Ignore resolutions outside the target repository root.
    let realResolved = resolve(resolvedFile)
    try {
      realResolved = realpathSync(realResolved)
    } catch {
      // Keep resolved path.
    }
    const normRoot = realRoot.toLowerCase()
    const normResolved = realResolved.toLowerCase()
    if (normResolved !== normRoot && !normResolved.startsWith(normRoot + sep)) return null
    return relPosix(realRoot, realResolved)
  }

  function recordEdge(
    map: Map<string, Set<string>>,
    target: string,
    importer: string,
  ) {
    let set = map.get(target)
    if (!set) {
      set = new Set<string>()
      map.set(target, set)
    }
    set.add(importer)
  }

  for (const relPath of selected) {
    const absPath = resolve(absRoot, relPath)
    let text: string
    try {
      text = readFileSync(absPath, 'utf8')
    } catch {
      continue
    }
    const sourceFile = ts.createSourceFile(
      absPath,
      text,
      ts.ScriptTarget.ES2022,
      true,
      scriptKindFor(relPath),
    )
    const runtimeImports = new Set<string>()
    const typeImports = new Set<string>()

    function walkImports(node: ts.Node) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const resolved = resolveSpecifier(absPath, node.moduleSpecifier.text)
        if (resolved) {
          if (isImportDeclarationTypeOnly(node)) {
            typeImports.add(resolved)
          } else {
            runtimeImports.add(resolved)
          }
        }
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const resolved = resolveSpecifier(absPath, node.moduleSpecifier.text)
        if (resolved) {
          if (isExportDeclarationTypeOnly(node)) {
            typeImports.add(resolved)
          } else {
            runtimeImports.add(resolved)
          }
        }
      } else if (
        ts.isCallExpression(node) &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        const resolved = resolveSpecifier(absPath, node.arguments[0].text)
        if (resolved) {
          runtimeImports.add(resolved)
        }
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        const resolved = resolveSpecifier(absPath, node.moduleReference.expression.text)
        if (resolved) {
          runtimeImports.add(resolved)
        }
      }
      ts.forEachChild(node, walkImports)
    }

    walkImports(sourceFile)

    for (const target of runtimeImports) {
      recordEdge(runtimeImporters, target, relPath)
    }
    for (const target of typeImports) {
      recordEdge(typeImporters, target, relPath)
    }

    const { exports, blocks } = extractExportsAndBlocks(sourceFile, relPath)
    const lineCount = text.split(/\r?\n/).length
    files.set(relPath, {
      relPath,
      absPath,
      text,
      lineCount,
      sourceFile,
      runtimeImports,
      typeImports,
      exports,
      exportedBlocks: blocks,
    })
  }

  return { rootDir: absRoot, files, runtimeImporters, typeImporters }
}

/**
 * Finds the shortest runtime import chain from `startFile` to any file in `targets`.
 * Stops crossing through framework RPC stubs (`*.functions.ts`) whose server bodies
 * are compiled out of client bundles.
 */
export function shortestRuntimePath(
  graph: ProjectGraph,
  startFile: string,
  targets: ReadonlySet<string>,
  stopThroughGlobs: string[] = [],
): string[] | null {
  const start = toPosix(startFile)
  if (targets.has(start)) return [start]

  const visited = new Set<string>([start])
  const queue: string[][] = [[start]]

  while (queue.length > 0) {
    const chain = queue.shift()!
    const current = chain[chain.length - 1]
    const parsed = graph.files.get(current)
    if (!parsed) continue

    for (const next of parsed.runtimeImports) {
      if (targets.has(next)) {
        return [...chain, next]
      }
      if (visited.has(next)) continue
      if (stopThroughGlobs.length > 0 && matchesAny(next, stopThroughGlobs)) continue
      visited.add(next)
      queue.push([...chain, next])
    }
  }
  return null
}

/**
 * Reverse-BFS over runtime + type importers to find every file transitively impacted
 * by changes to `seedFiles`.
 */
export function findReverseImpact(graph: ProjectGraph, seedFiles: string[]): Set<string> {
  const visited = new Set<string>()
  const queue: string[] = []

  for (const seed of seedFiles) {
    const norm = toPosix(seed)
    if (!visited.has(norm)) {
      visited.add(norm)
      queue.push(norm)
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!
    const runtimeRev = graph.runtimeImporters.get(current)
    const typeRev = graph.typeImporters.get(current)
    for (const rev of [runtimeRev, typeRev]) {
      if (!rev) continue
      for (const caller of rev) {
        if (!visited.has(caller)) {
          visited.add(caller)
          queue.push(caller)
        }
      }
    }
  }

  return visited
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  for (const item of smaller) {
    if (larger.has(item)) intersection += 1
  }
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}
