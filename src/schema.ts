import type {
  Contract,
  ContractsFile,
  DecisionRecord,
  DecisionsFile,
  PrimitiveRecord,
  PrimitivesFile,
  Severity,
  TautConfig,
} from './types.ts'

const VALID_SEVERITIES = new Set<Severity>(['error', 'warn', 'info'])
const VALID_CONTRACT_KINDS = new Set([
  'boundary',
  'effect',
  'taint',
  'invariant',
  'syntax_floor',
  'pattern',
  'backend_scan',
])
const MAX_REGEX_LENGTH = 500

/**
 * Rejects invalid regexes and classic nested-quantifier ReDoS patterns before compiling.
 */
export function compileSafeRegex(pattern: string, context: string, flags = ''): RegExp {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error(`${context}: regex pattern must be a non-empty string.`)
  }
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`${context}: regex pattern exceeds ${MAX_REGEX_LENGTH} characters.`)
  }
  // Detect nested quantifiers like `(a+)+`, `(.*)*`, `(\w+){2,}` that trigger catastrophic backtracking.
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) {
    throw new Error(
      `${context}: rejected potentially catastrophic nested-quantifier regex "${pattern}".`,
    )
  }
  try {
    return new RegExp(pattern, flags)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`${context}: invalid regex "${pattern}" (${msg}).`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertRecord(value: unknown, context: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${context}: expected an object.`)
  return value
}

function assertString(value: unknown, context: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.trim().length === 0)) {
    throw new Error(`${context}: expected a ${allowEmpty ? '' : 'non-empty '}string.`)
  }
  return value
}

function assertStringArray(value: unknown, context: string, optional = false): string[] {
  if (value === undefined && optional) return []
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new Error(`${context}: expected an array of strings.`)
  }
  return value
}

export function validateConfig(raw: unknown): TautConfig {
  const obj = assertRecord(raw, '.taut/config.json')
  if (typeof obj.version !== 'number') {
    throw new Error('.taut/config.json: "version" must be a number.')
  }
  assertString(obj.project, '.taut/config.json.project')
  assertString(obj.frontendRoot, '.taut/config.json.frontendRoot')
  if (obj.backendRoot !== undefined) assertString(obj.backendRoot, '.taut/config.json.backendRoot')
  if (obj.tsconfig !== undefined) assertString(obj.tsconfig, '.taut/config.json.tsconfig')

  assertStringArray(obj.clientEntryGlobs, '.taut/config.json.clientEntryGlobs')
  assertStringArray(obj.ignoreGlobs, '.taut/config.json.ignoreGlobs')

  const zones = assertRecord(obj.zones, '.taut/config.json.zones')
  assertStringArray(zones.protected, '.taut/config.json.zones.protected')
  assertStringArray(zones.adminOnly, '.taut/config.json.zones.adminOnly')
  assertStringArray(zones.serverOnly, '.taut/config.json.zones.serverOnly')

  const antiCheat = assertRecord(obj.antiCheat, '.taut/config.json.antiCheat')
  if (!Array.isArray(antiCheat.forbidInDiff)) {
    throw new Error('.taut/config.json.antiCheat.forbidInDiff: expected an array.')
  }
  for (let i = 0; i < antiCheat.forbidInDiff.length; i++) {
    const item = assertRecord(antiCheat.forbidInDiff[i], `.taut/config.json.antiCheat.forbidInDiff[${i}]`)
    assertString(item.id, `.taut/config.json.antiCheat.forbidInDiff[${i}].id`)
    const pat = assertString(item.pattern, `.taut/config.json.antiCheat.forbidInDiff[${i}].pattern`)
    compileSafeRegex(pat, `.taut/config.json.antiCheat.forbidInDiff[${i}].pattern`)
    assertString(item.message, `.taut/config.json.antiCheat.forbidInDiff[${i}].message`)
  }

  const dry = assertRecord(obj.dry, '.taut/config.json.dry')
  assertStringArray(dry.scanGlobs, '.taut/config.json.dry.scanGlobs')
  if (typeof dry.minTokens !== 'number' || dry.minTokens < 1) {
    throw new Error('.taut/config.json.dry.minTokens: expected a positive number.')
  }
  if (typeof dry.similarityThreshold !== 'number' || dry.similarityThreshold <= 0 || dry.similarityThreshold > 1) {
    throw new Error('.taut/config.json.dry.similarityThreshold: expected a number in (0, 1].')
  }

  return obj as unknown as TautConfig
}

export function validateContractsFile(raw: unknown): ContractsFile {
  const obj = assertRecord(raw, '.taut/contracts.json')
  if (typeof obj.version !== 'number') {
    throw new Error('.taut/contracts.json: "version" must be a number.')
  }
  if (!Array.isArray(obj.contracts)) {
    throw new Error('.taut/contracts.json.contracts: expected an array.')
  }

  for (let i = 0; i < obj.contracts.length; i++) {
    const ctx = `.taut/contracts.json.contracts[${i}]`
    const c = assertRecord(obj.contracts[i], ctx)
    assertString(c.id, `${ctx}.id`)
    assertString(c.title, `${ctx}.title`)
    assertString(c.fixHint, `${ctx}.fixHint`)
    if (typeof c.severity !== 'string' || !VALID_SEVERITIES.has(c.severity as Severity)) {
      throw new Error(`${ctx}.severity: expected "error", "warn", or "info".`)
    }
    if (typeof c.kind !== 'string' || !VALID_CONTRACT_KINDS.has(c.kind)) {
      throw new Error(`${ctx}.kind: unknown contract kind "${String(c.kind)}".`)
    }

    switch (c.kind) {
      case 'boundary':
        assertStringArray(c.targetFiles, `${ctx}.targetFiles`)
        assertStringArray(c.allowedImporters, `${ctx}.allowedImporters`, true)
        assertStringArray(c.forbidTransitiveFrom, `${ctx}.forbidTransitiveFrom`, true)
        break
      case 'effect':
        assertStringArray(c.scope, `${ctx}.scope`)
        assertStringArray(c.exclude, `${ctx}.exclude`, true)
        assertStringArray(c.forbidCalls, `${ctx}.forbidCalls`)
        break
      case 'taint':
        assertStringArray(c.scope, `${ctx}.scope`)
        assertStringArray(c.exclude, `${ctx}.exclude`, true)
        assertStringArray(c.forbidCalls, `${ctx}.forbidCalls`, true)
        assertStringArray(c.forbidMemberAccess, `${ctx}.forbidMemberAccess`, true)
        break
      case 'invariant':
        assertString(c.file, `${ctx}.file`)
        assertString(c.functionName, `${ctx}.functionName`)
        if (
          c.mustReturnLiteral !== null &&
          typeof c.mustReturnLiteral !== 'boolean' &&
          typeof c.mustReturnLiteral !== 'string' &&
          typeof c.mustReturnLiteral !== 'number'
        ) {
          throw new Error(`${ctx}.mustReturnLiteral: expected boolean, string, number, or null.`)
        }
        break
      case 'syntax_floor':
        assertStringArray(c.scope, `${ctx}.scope`)
        assertStringArray(c.exclude, `${ctx}.exclude`, true)
        break
      case 'pattern':
        assertStringArray(c.scope, `${ctx}.scope`)
        assertStringArray(c.exclude, `${ctx}.exclude`, true)
        if (!Array.isArray(c.forbidPatterns)) {
          throw new Error(`${ctx}.forbidPatterns: expected an array.`)
        }
        for (let j = 0; j < c.forbidPatterns.length; j++) {
          const p = assertRecord(c.forbidPatterns[j], `${ctx}.forbidPatterns[${j}]`)
          const pat = assertString(p.pattern, `${ctx}.forbidPatterns[${j}].pattern`)
          compileSafeRegex(pat, `${ctx}.forbidPatterns[${j}].pattern`)
          assertString(p.reason, `${ctx}.forbidPatterns[${j}].reason`)
        }
        break
      case 'backend_scan':
        assertStringArray(c.checks, `${ctx}.checks`)
        break
    }
  }

  return obj as unknown as { version: number; contracts: Contract[] }
}

export function validateDecisionsFile(raw: unknown): DecisionsFile {
  const obj = assertRecord(raw, '.taut/decisions.json')
  if (typeof obj.version !== 'number') {
    throw new Error('.taut/decisions.json: "version" must be a number.')
  }
  if (!Array.isArray(obj.decisions)) {
    throw new Error('.taut/decisions.json.decisions: expected an array.')
  }
  for (let i = 0; i < obj.decisions.length; i++) {
    const ctx = `.taut/decisions.json.decisions[${i}]`
    const d = assertRecord(obj.decisions[i], ctx)
    assertString(d.id, `${ctx}.id`)
    assertString(d.title, `${ctx}.title`)
    assertString(d.date, `${ctx}.date`)
    if (d.status !== 'active' && d.status !== 'retired') {
      throw new Error(`${ctx}.status: expected "active" or "retired".`)
    }
    assertStringArray(d.scopes, `${ctx}.scopes`)
    assertStringArray(d.triedAndFailed, `${ctx}.triedAndFailed`)
    assertString(d.whyItFailed, `${ctx}.whyItFailed`)
    assertString(d.workingMethod, `${ctx}.workingMethod`)
    if (d.forbidPatterns !== undefined) {
      if (!Array.isArray(d.forbidPatterns)) {
        throw new Error(`${ctx}.forbidPatterns: expected an array.`)
      }
      for (let j = 0; j < d.forbidPatterns.length; j++) {
        const fp = assertRecord(d.forbidPatterns[j], `${ctx}.forbidPatterns[${j}]`)
        assertStringArray(fp.scope, `${ctx}.forbidPatterns[${j}].scope`)
        const pat = assertString(fp.pattern, `${ctx}.forbidPatterns[${j}].pattern`)
        compileSafeRegex(pat, `${ctx}.forbidPatterns[${j}].pattern`)
        assertString(fp.reason, `${ctx}.forbidPatterns[${j}].reason`)
      }
    }
  }
  return obj as unknown as { version: number; decisions: DecisionRecord[] }
}

export function validatePrimitivesFile(raw: unknown): PrimitivesFile {
  const obj = assertRecord(raw, '.taut/primitives.json')
  if (typeof obj.version !== 'number') {
    throw new Error('.taut/primitives.json: "version" must be a number.')
  }
  if (!Array.isArray(obj.primitives)) {
    throw new Error('.taut/primitives.json.primitives: expected an array.')
  }
  for (let i = 0; i < obj.primitives.length; i++) {
    const ctx = `.taut/primitives.json.primitives[${i}]`
    const p = assertRecord(obj.primitives[i], ctx)
    assertString(p.name, `${ctx}.name`)
    assertString(p.path, `${ctx}.path`)
    assertString(p.category, `${ctx}.category`)
    assertString(p.purpose, `${ctx}.purpose`)
    assertStringArray(p.keywords, `${ctx}.keywords`)
    assertStringArray(p.useInsteadOf, `${ctx}.useInsteadOf`)
  }
  return obj as unknown as { version: number; primitives: PrimitiveRecord[] }
}
