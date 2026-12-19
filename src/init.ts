import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { tautDirFor } from './verifier.ts'
import type { ContractsFile, DecisionsFile, PrimitivesFile, TautConfig } from './types.ts'

export interface InitResult {
  tautDir: string
  created: string[]
  skipped: string[]
}

function detectProjectName(rootDir: string): string {
  const pkgPath = resolve(rootDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string }
      if (pkg.name) return pkg.name
    } catch {
      // Fall back to directory basename.
    }
  }
  return basename(resolve(rootDir))
}

export function initTaut(rootDir: string, options: { force?: boolean } = {}): InitResult {
  const absRoot = resolve(rootDir)
  const dir = tautDirFor(absRoot)
  mkdirSync(dir, { recursive: true })

  const project = detectProjectName(absRoot)

  const config: TautConfig = {
    version: 1,
    project,
    frontendRoot: '.',
    tsconfig: 'tsconfig.json',
    clientEntryGlobs: [
      'src/routes/**/*.tsx',
      'src/pages/**/*.tsx',
      'src/components/**/*.tsx',
      'src/hooks/**/*.ts',
      'src/hooks/**/*.tsx',
    ],
    ignoreGlobs: [
      '**/*.test.ts',
      '**/*.test.tsx',
      '**/*.spec.ts',
      'tests/**',
      'dist/**',
      'node_modules/**',
    ],
    zones: {
      protected: ['.taut/**', 'AGENTS.md'],
      adminOnly: ['src/routes/admin.*', 'src/pages/admin/**'],
      serverOnly: ['src/lib/*.server.ts', 'src/lib/*.functions.ts'],
    },
    antiCheat: {
      forbidInDiff: [
        { id: 'no-new-as-any', pattern: '\\bas\\s+any\\b', message: 'Do not bypass type verification with `as any`.' },
        { id: 'no-new-ts-ignore', pattern: '@ts-(?:ignore|nocheck)', message: 'Do not silence TypeScript errors with @ts-ignore / @ts-nocheck.' },
        { id: 'no-empty-catch', pattern: 'catch\\s*(?:\\([^)]*\\))?\\s*\\{\\s*\\}', message: 'Empty catch block swallows errors silently.' },
        { id: 'no-skipped-tests', pattern: '\\b(?:it|test|describe)\\.skip\\s*\\(', message: 'Do not disable tests with .skip().' },
      ],
    },
    dry: {
      scanGlobs: ['src/components/**/*.tsx', 'src/pages/**/*.tsx', 'src/lib/**/*.ts', 'src/hooks/**/*.ts'],
      minTokens: 45,
      similarityThreshold: 0.62,
    },
  }

  const contracts: ContractsFile = {
    version: 1,
    contracts: [
      {
        id: 'server-modules-boundary',
        severity: 'error',
        kind: 'boundary',
        title: '*.server.ts modules must never enter client runtime bundles',
        targetFiles: ['src/lib/*.server.ts'],
        allowedImporters: ['src/lib/*.functions.ts', 'src/lib/*.server.ts'],
        forbidTransitiveFrom: ['src/components/**/*.tsx', 'src/hooks/**/*.ts', 'src/context/**/*.tsx'],
        ignoreTypeOnlyImports: true,
        fixHint: 'Use `import type` for shared shapes and keep runtime imports inside server functions.',
      },
      {
        id: 'no-process-env-in-client',
        severity: 'error',
        kind: 'taint',
        title: 'process.env must not be read in client components or hooks',
        scope: ['src/components/**/*.tsx', 'src/hooks/**/*.ts', 'src/hooks/**/*.tsx'],
        forbidMemberAccess: ['process.env'],
        fixHint: 'Read environment secrets strictly on the server.',
      },
    ],
  }

  const decisions: DecisionsFile = {
    version: 1,
    decisions: [],
  }

  const primitives: PrimitivesFile = {
    version: 1,
    primitives: [],
  }

  const files: Array<[string, unknown]> = [
    ['config.json', config],
    ['contracts.json', contracts],
    ['decisions.json', decisions],
    ['primitives.json', primitives],
  ]

  const created: string[] = []
  const skipped: string[] = []

  for (const [name, data] of files) {
    const target = resolve(dir, name)
    if (existsSync(target) && !options.force) {
      skipped.push(`.taut/${name}`)
      continue
    }
    writeFileSync(target, JSON.stringify(data, null, 2) + '\n', 'utf8')
    created.push(`.taut/${name}`)
  }

  return { tautDir: dir, created, skipped }
}
