import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildAuditPack, buildBrief, findAffectedTests, findPrimitives } from '../src/brief.ts'
import { queryDecisions, recordDecision } from '../src/decisions.ts'
import { matchesGlob, walkFiles } from '../src/glob.ts'
import { initTaut } from '../src/init.ts'
import { handleToolCall } from '../src/mcp.ts'
import { compileSafeRegex } from '../src/schema.ts'
import { buildProjectGraph } from '../src/tsGraph.ts'
import { findStructuralClones, loadTautBundle, runTautCheck } from '../src/verifier.ts'

const tempDirs: string[] = []

function makeFixtureRepo(files: Record<string, string>, initGit = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'taut-test-'))
  tempDirs.push(dir)

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }

  if (initGit) {
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Taut Test'])
    git(['add', '.'])
    git(['commit', '-m', 'init'])
  }

  return dir
}

const BASE_TAUT_FILES: Record<string, string> = {
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      jsx: 'react-jsx',
      module: 'ESNext',
      moduleResolution: 'bundler',
      paths: {
        '#/*': ['./src/*'],
        '@core/*': ['./src/core/*'],
      },
    },
  }),
  '.taut/config.json': JSON.stringify({
    version: 1,
    project: 'fixture-app',
    frontendRoot: '.',
    tsconfig: 'tsconfig.json',
    clientEntryGlobs: ['src/components/**/*.tsx'],
    ignoreGlobs: ['**/*.test.ts', '**/*.test.tsx', 'tests/**'],
    zones: {
      protected: ['.taut/**', 'src/lib/serverFetch.ts', 'src/lib/mediaPolicy.ts'],
      adminOnly: ['src/admin/**'],
      serverOnly: ['src/lib/serverFetch.ts', 'src/lib/*.server.ts'],
    },
    antiCheat: {
      forbidInDiff: [
        { id: 'no-new-as-any', pattern: '\\bas\\s+any\\b', message: 'No as any' },
        { id: 'no-new-ts-ignore', pattern: '@ts-ignore', message: 'No @ts-ignore' },
        { id: 'no-empty-catch', pattern: 'catch\\s*(?:\\([^)]*\\))?\\s*\\{\\s*\\}', message: 'No empty catch' },
      ],
    },
    dry: {
      scanGlobs: ['src/components/**/*.tsx', 'src/lib/**/*.ts'],
      minTokens: 20,
      similarityThreshold: 0.65,
    },
  }),
  '.taut/contracts.json': JSON.stringify({
    version: 1,
    contracts: [
      {
        id: 'server-fetch-boundary',
        severity: 'error',
        kind: 'boundary',
        title: 'serverFetch only in *.functions.ts',
        targetFiles: ['src/lib/serverFetch.ts', 'src/core/serverOnly.ts'],
        allowedImporters: ['src/lib/*.functions.ts'],
        forbidTransitiveFrom: ['src/components/**/*.tsx'],
        ignoreTypeOnlyImports: true,
        fixHint: 'Use a server function.',
      },
      {
        id: 'bounded-ssr-fetch',
        severity: 'error',
        kind: 'effect',
        title: 'No bare fetch in server functions',
        scope: ['src/lib/*.functions.ts'],
        forbidCalls: ['fetch'],
        fixHint: 'Use fetchWithTimeout.',
      },
      {
        id: 'no-env-in-client',
        severity: 'error',
        kind: 'taint',
        title: 'No process.env in client',
        scope: ['src/components/**/*.tsx'],
        forbidMemberAccess: ['process.env'],
        fixHint: 'Read env on server only.',
      },
      {
        id: 'no-self-vps-proxy',
        severity: 'error',
        kind: 'invariant',
        title: 'allowVpsProxyFallback stays false',
        file: 'src/lib/mediaPolicy.ts',
        functionName: 'allowVpsProxyFallback',
        mustReturnLiteral: false,
        fixHint: 'Return literal false.',
      },
      {
        id: 'safari-15-no-lookbehind',
        severity: 'error',
        kind: 'syntax_floor',
        title: 'No regex lookbehind in client',
        scope: ['src/components/**/*.tsx'],
        forbidRegexLookbehind: true,
        fixHint: 'Avoid lookbehind.',
      },
    ],
  }),
  '.taut/decisions.json': JSON.stringify({
    version: 1,
    decisions: [
      {
        id: 'bun-abort-signal-tls-hang',
        title: 'Never use AbortSignal.timeout under Bun',
        date: '2026-12-01',
        status: 'active',
        scopes: ['src/lib/serverFetch.ts'],
        triedAndFailed: ['Using AbortSignal.timeout(ms)'],
        whyItFailed: 'Hangs on stalled TLS handshake under Bun.',
        workingMethod: 'Use Promise.race with setTimeout + AbortController.',
        forbidPatterns: [
          {
            scope: ['src/lib/serverFetch.ts'],
            pattern: 'AbortSignal\\.timeout\\s*\\(',
            reason: 'AbortSignal.timeout hangs under Bun.',
          },
        ],
      },
    ],
  }),
  '.taut/primitives.json': JSON.stringify({
    version: 1,
    primitives: [
      {
        name: 'WhenNear',
        path: 'src/components/WhenNear.tsx',
        category: 'viewport',
        purpose: 'Lazy mount near viewport',
        keywords: ['lazy', 'viewport', 'intersection'],
        useInsteadOf: ['NearViewport'],
      },
    ],
  }),
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('glob matcher & symlink safety (T-03)', () => {
  it('matches nested and flat patterns', () => {
    expect(matchesGlob('src/lib/serverFetch.ts', 'src/lib/*.ts')).toBe(true)
    expect(matchesGlob('src/pages/home/HomeFeed.tsx', 'src/pages/**/*.tsx')).toBe(true)
    expect(matchesGlob('src/routes/admin.users.tsx', 'src/routes/admin.*')).toBe(true)
    expect(matchesGlob('src/routes/index.tsx', 'src/routes/admin.*')).toBe(false)
  })

  it('ignores symlinks/junctions pointing outside root and cyclic parent symlinks', () => {
    const outsideDir = makeFixtureRepo({ 'secret.ts': 'export const secret = 1\n' })
    const dir = makeFixtureRepo({ 'src/ok.ts': 'export const ok = 1\n' })

    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(outsideDir, join(dir, 'src/escape-link'), linkType)
    symlinkSync(dir, join(dir, 'src/parent-loop'), linkType)

    const files = walkFiles(dir, new Set(['.ts']))
    expect(files).toEqual(['src/ok.ts'])
  })
})

describe('taut init & runtime schema validation', () => {
  it('scaffolds .taut files without overwriting existing config', () => {
    const dir = makeFixtureRepo({
      'package.json': JSON.stringify({ name: 'acme-saas' }),
    })
    const first = initTaut(dir)
    expect(first.created).toHaveLength(4)
    expect(existsSync(join(dir, '.taut/config.json'))).toBe(true)

    const second = initTaut(dir)
    expect(second.created).toHaveLength(0)
    expect(second.skipped).toHaveLength(4)
  })

  it('throws a clear runtime schema error when .taut/contracts.json has an invalid field', () => {
    const dir = makeFixtureRepo({
      ...BASE_TAUT_FILES,
      '.taut/contracts.json': JSON.stringify({
        version: 1,
        contracts: [{ id: 'broken', severity: 'error', kind: 'unknown_kind', title: 'Bad', fixHint: 'Fix' }],
      }),
    })
    expect(() => loadTautBundle(dir)).toThrow(/unknown contract kind/i)
  })

  it('rejects catastrophic nested-quantifier ReDoS regexes before compiling', () => {
    expect(() => compileSafeRegex('(a+)+$', 'test')).toThrow(/nested-quantifier/i)
  })
})

describe('Taut deterministic verifier & adversarial regressions', () => {
  it('passes a clean fixture and allows type-only imports from server modules', () => {
    const dir = makeFixtureRepo({
      ...BASE_TAUT_FILES,
      'src/lib/serverFetch.ts':
        'export type ApiResponse = { ok: boolean }\nexport async function fetchWithTimeout(url: string) { return url }\n',
      'src/lib/feed.functions.ts':
        "import { fetchWithTimeout } from '#/lib/serverFetch'\nexport const load = () => fetchWithTimeout('/api')\n",
      'src/components/Card.tsx':
        "import type { ApiResponse } from '#/lib/serverFetch'\nexport function Card(props: { data: ApiResponse }) { return <div>{String(props.data.ok)}</div> }\n",
      'src/lib/mediaPolicy.ts':
        'export function allowVpsProxyFallback(_source: string): boolean { return false }\n',
    })

    const report = runTautCheck({ rootDir: dir, includeBackend: false })
    expect(report.passed).toBe(true)
    expect(report.errorCount).toBe(0)
  })

  it('catches transitive boundary leaks, bare fetch, env taint, broken invariant, lookbehind, and dead-end triggers', () => {
    const dir = makeFixtureRepo({
      ...BASE_TAUT_FILES,
      'src/lib/serverFetch.ts':
        'export const fetchWithTimeout = (u: string) => fetch(u, { signal: AbortSignal.timeout(5000) })\n',
      'src/lib/middleHelper.ts':
        "import { fetchWithTimeout } from '#/lib/serverFetch'\nexport const run = () => fetchWithTimeout('/x')\n",
      'src/lib/feed.functions.ts':
        'export const badLoader = () => fetch("/api/slow")\n',
      'src/components/LeakyCard.tsx': [
        "import { run } from '#/lib/middleHelper'",
        'const RE = /(?<=foo)bar/',
        'export function LeakyCard() {',
        '  const key = process.env.SECRET',
        '  void run; void RE',
        '  return <div>{key}</div>',
        '}',
      ].join('\n'),
      'src/lib/mediaPolicy.ts':
        'export function allowVpsProxyFallback(source: string): boolean { return source === "legacy" }\n',
    })

    const report = runTautCheck({ rootDir: dir, includeBackend: false })
    expect(report.passed).toBe(false)

    const ruleIds = new Set(report.violations.map((v) => v.ruleId))
    expect(ruleIds.has('server-fetch-boundary')).toBe(true)
    expect(ruleIds.has('bounded-ssr-fetch')).toBe(true)
    expect(ruleIds.has('no-env-in-client')).toBe(true)
    expect(ruleIds.has('no-self-vps-proxy')).toBe(true)
    expect(ruleIds.has('safari-15-no-lookbehind')).toBe(true)
    expect(ruleIds.has('dead-end:bun-abort-signal-tls-hang')).toBe(true)

    const transitive = report.violations.find(
      (v) => v.ruleId === 'server-fetch-boundary' && v.file === 'src/components/LeakyCard.tsx',
    )
    expect(transitive?.trace).toEqual([
      'src/components/LeakyCard.tsx',
      'src/lib/middleHelper.ts',
      'src/lib/serverFetch.ts',
    ])
  })

  it('catches AST effect & taint bypasses: globalThis.fetch, local alias, fetch.call, process["env"], destructuring (T-05)', () => {
    const dir = makeFixtureRepo({
      ...BASE_TAUT_FILES,
      'src/lib/mediaPolicy.ts': 'export function allowVpsProxyFallback(): boolean { return false }\n',
      'src/lib/sneaky.functions.ts': [
        'export async function a(u: string) { return globalThis.fetch(u) }',
        'export async function b(u: string) { const req = fetch; return req(u) }',
        'export async function c(u: string) { return fetch.call(globalThis, u) }',
      ].join('\n'),
      'src/components/SneakyEnv.tsx': [
        'export function SneakyEnv() {',
        '  const { env } = process',
        "  const b = process['env'].TOKEN",
        '  return <div>{env.API_KEY}{b}</div>',
        '}',
      ].join('\n'),
    })

    const report = runTautCheck({ rootDir: dir, includeBackend: false })
    const effectHits = report.violations.filter((v) => v.ruleId === 'bounded-ssr-fetch')
    const taintHits = report.violations.filter((v) => v.ruleId === 'no-env-in-client')
    expect(effectHits.length).toBe(3)
    expect(taintHits.length).toBe(2)
  })

  it('resolves custom tsconfig path aliases (@core/*) and CommonJS require() in boundary checks (T-06)', () => {
    const dir = makeFixtureRepo({
      ...BASE_TAUT_FILES,
      'src/lib/mediaPolicy.ts': 'export function allowVpsProxyFallback(): boolean { return false }\n',
      'src/core/serverOnly.ts': 'export const secretDb = () => "db"\n',
      'src/components/AliasLeak.tsx':
        "import { secretDb } from '@core/serverOnly'\nexport const AliasLeak = () => <div>{secretDb()}</div>\n",
      'src/components/CjsLeak.tsx':
        "const srv = require('../core/serverOnly')\nexport const CjsLeak = () => <div>{String(srv)}</div>\n",
    })

    const report = runTautCheck({ rootDir: dir, includeBackend: false })
    const files = new Set(
      report.violations.filter((v) => v.ruleId === 'server-fetch-boundary').map((v) => v.file),
    )
    expect(files.has('src/components/AliasLeak.tsx')).toBe(true)
    expect(files.has('src/components/CjsLeak.tsx')).toBe(true)
  })

  it('fails closed in Builder Mode when git is unavailable (T-01)', () => {
    const dir = makeFixtureRepo({
      ...BASE_TAUT_FILES,
      'src/lib/mediaPolicy.ts': 'export function allowVpsProxyFallback(): boolean { return false }\n',
    })
    // Not a git repo -> builder mode must FAIL closed instead of silently passing.
    const report = runTautCheck({ rootDir: dir, mode: 'builder', includeBackend: false })
    expect(report.passed).toBe(false)
    expect(report.violations.some((v) => v.ruleId === 'git:diff-unavailable')).toBe(true)
  })

  it('checks untracked new files, multiline empty catch, protected edits, and commit range --base (T-01, T-02)', () => {
    const dir = makeFixtureRepo(
      {
        ...BASE_TAUT_FILES,
        'src/lib/serverFetch.ts': 'export const ok = true\n',
        'src/lib/mediaPolicy.ts': 'export function allowVpsProxyFallback(): boolean { return false }\n',
        'src/components/Widget.tsx': 'export function Widget(x: { n: number }) { return <span>{x.n}</span> }\n',
      },
      true,
    )

    // 1. Untracked new `.tsx` file with `as any` and multiline empty catch (not yet `git add`ed)
    writeFileSync(
      join(dir, 'src/components/UntrackedSneak.tsx'),
      [
        'export function UntrackedSneak(data: unknown) {',
        '  try {',
        '    return <span>{(data as any).secret}</span>',
        '  } catch (err) {',
        '',
        '  }',
        '  return null',
        '}',
      ].join('\n'),
      'utf8',
    )
    // 2. Edit protected file
    writeFileSync(join(dir, 'src/lib/serverFetch.ts'), 'export const ok = false\n', 'utf8')

    const report = runTautCheck({ rootDir: dir, mode: 'builder', includeBackend: false })
    expect(report.passed).toBe(false)
    expect(report.violations.some((v) => v.ruleId === 'architect-lock:protected-zone')).toBe(true)
    expect(
      report.violations.some(
        (v) => v.ruleId === 'anti-cheat:no-new-as-any' && v.file === 'src/components/UntrackedSneak.tsx',
      ),
    ).toBe(true)
    expect(
      report.violations.some(
        (v) => v.ruleId === 'anti-cheat:no-empty-catch' && v.file === 'src/components/UntrackedSneak.tsx',
      ),
    ).toBe(true)

    // 3. Commit the change and verify commit-range checking via `--base HEAD~1`
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    execFileSync('git', ['commit', '-m', 'builder commit'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })

    const rangeReport = runTautCheck({
      rootDir: dir,
      mode: 'builder',
      baseRef: 'HEAD~1',
      includeBackend: false,
    })
    expect(rangeReport.passed).toBe(false)
    expect(rangeReport.violations.some((v) => v.ruleId === 'architect-lock:protected-zone')).toBe(true)
    expect(rangeReport.violations.some((v) => v.ruleId === 'anti-cheat:no-new-as-any')).toBe(true)
  })

  it('enforces server-pinned builder mode in MCP even when caller requests architect (T-04)', () => {
    const dir = makeFixtureRepo(
      {
        ...BASE_TAUT_FILES,
        'src/lib/serverFetch.ts': 'export const ok = true\n',
        'src/lib/mediaPolicy.ts': 'export function allowVpsProxyFallback(): boolean { return false }\n',
      },
      true,
    )
    writeFileSync(join(dir, 'src/lib/serverFetch.ts'), 'export const ok = false\n', 'utf8')

    // Caller tries to self-escalate to `architect`, but server is pinned to `builder`.
    const checkRes = handleToolCall(
      dir,
      'taut_check',
      { mode: 'architect', includeBackend: false },
      { pinnedMode: 'builder' },
    )
    expect(checkRes.isError).toBe(true)
    const parsed = JSON.parse(checkRes.content[0].text) as { mode: string; passed: boolean }
    expect(parsed.mode).toBe('builder')
    expect(parsed.passed).toBe(false)

    // Builder-pinned server also blocks modifying `.taut/decisions.json`.
    const recRes = handleToolCall(
      dir,
      'taut_record_decision',
      {
        id: 'x',
        title: 'x',
        scopes: ['src/**'],
        triedAndFailed: ['a'],
        whyItFailed: 'b',
        workingMethod: 'c',
      },
      { pinnedMode: 'builder' },
    )
    expect(recRes.isError).toBe(true)
  })

  it('detects structural DRY clones even when identifiers are renamed', () => {
    const dir = makeFixtureRepo({
      ...BASE_TAUT_FILES,
      'src/lib/mediaPolicy.ts': 'export function allowVpsProxyFallback(): boolean { return false }\n',
      'src/components/WhenNear.tsx': [
        'export function WhenNear(props: { items: string[]; limit: number }) {',
        '  const visible = props.items.length > props.limit ? props.items.slice(0, props.limit) : props.items',
        '  if (visible.length === 0) return null',
        '  return (',
        '    <section>',
        '      <div>{visible.map((item) => <button key={item} type="button">{item}</button>)}</div>',
        '    </section>',
        '  )',
        '}',
      ].join('\n'),
      'src/components/NearViewport.tsx': [
        'export function NearViewport(cfg: { tags: string[]; max: number }) {',
        '  const shown = cfg.tags.length > cfg.max ? cfg.tags.slice(0, cfg.max) : cfg.tags',
        '  if (shown.length === 0) return null',
        '  return (',
        '    <section>',
        '      <div>{shown.map((tag) => <button key={tag} type="button">{tag}</button>)}</div>',
        '    </section>',
        '  )',
        '}',
      ].join('\n'),
    })

    const { config } = loadTautBundle(dir)
    const graph = buildProjectGraph(dir, { tsconfig: config.tsconfig, ignoreGlobs: config.ignoreGlobs })
    const clones = findStructuralClones(graph, config)

    expect(clones.length).toBeGreaterThanOrEqual(1)
    expect(clones[0].similarity).toBeGreaterThanOrEqual(0.9)
  })

  it('finds affected unit tests in BOTH co-located files and tests/unit/ even with default taut init config (T-07)', () => {
    const dir = makeFixtureRepo({
      'package.json': JSON.stringify({ name: 'acme' }),
      'tsconfig.json': BASE_TAUT_FILES['tsconfig.json'],
      'src/lib/price.ts': 'export const addTax = (n: number) => n * 1.2\n',
      'src/lib/cart.ts': "import { addTax } from '#/lib/price'\nexport const total = (n: number) => addTax(n)\n",
      'src/lib/cart.test.ts': "import { total } from './cart'\nexport const t = total(10)\n",
      'tests/unit/billing.test.ts': "import { addTax } from '#/lib/price'\nexport const b = addTax(5)\n",
      'src/lib/unrelated.ts': 'export const x = 1\n',
      'src/lib/unrelated.test.ts': "import { x } from './unrelated'\nexport const u = x\n",
    })
    initTaut(dir)

    const affected = findAffectedTests(dir, { files: ['src/lib/price.ts'] })
    expect(affected.affectedTests).toEqual(['src/lib/cart.test.ts', 'tests/unit/billing.test.ts'])
    expect(affected.totalTestsInRepo).toBe(3)
  })

  it('slices briefs, finds primitives, builds audit packs, and persists new dead-end decisions', () => {
    const dir = makeFixtureRepo({
      ...BASE_TAUT_FILES,
      'src/lib/serverFetch.ts': 'export function fetchWithTimeout(u: string) { return u }\n',
      'src/lib/feed.functions.ts': "import { fetchWithTimeout } from '#/lib/serverFetch'\nexport const load = () => fetchWithTimeout('/x')\n",
      'src/lib/mediaPolicy.ts': 'export function allowVpsProxyFallback(): boolean { return false }\n',
    })

    const brief = buildBrief(dir, 'src/lib/serverFetch.ts')
    expect(brief.zones['src/lib/serverFetch.ts']).toContain('protected')
    expect(brief.blastRadius.importedBy['src/lib/serverFetch.ts']).toEqual(['src/lib/feed.functions.ts'])
    expect(brief.relevantDecisions.some((d) => d.id === 'bun-abort-signal-tls-hang')).toBe(true)

    const found = findPrimitives(dir, 'viewport lazy')
    expect(found.curated.some((p) => p.name === 'WhenNear')).toBe(true)

    const saved = recordDecision(dir, {
      id: 'mobile-scroll-preview',
      title: 'Keep mobile preview active while scrolling',
      scopes: ['src/components/**'],
      triedAndFailed: ['Stopping playback after 10px touchmove'],
      whyItFailed: 'Killed previews during normal scroll.',
      workingMethod: 'Keep preview playing and only suppress tap navigation on drag.',
    })
    expect(saved.action).toBe('created')
    expect(queryDecisions(dir, 'mobile-scroll-preview')).toHaveLength(1)

    const audit = buildAuditPack(dir)
    expect(audit.summary.tsFiles).toBe(3)
    expect(audit.activeDecisionsCount).toBe(2)
  })
})
