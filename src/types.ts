export type Severity = 'error' | 'warn' | 'info'

export type TautMode = 'architect' | 'builder'

export interface AntiCheatPattern {
  id: string
  pattern: string
  message: string
}

export interface TautConfig {
  version: number
  project: string
  frontendRoot: string
  backendRoot?: string
  tsconfig?: string
  clientEntryGlobs: string[]
  ignoreGlobs: string[]
  zones: {
    protected: string[]
    adminOnly: string[]
    serverOnly: string[]
  }
  antiCheat: {
    forbidInDiff: AntiCheatPattern[]
  }
  dry: {
    scanGlobs: string[]
    minTokens: number
    similarityThreshold: number
  }
}

export interface BoundaryContract {
  id: string
  severity: Severity
  kind: 'boundary'
  title: string
  targetFiles: string[]
  allowedImporters?: string[]
  forbidTransitiveFrom?: string[]
  ignoreTypeOnlyImports?: boolean
  fixHint: string
}

export interface EffectContract {
  id: string
  severity: Severity
  kind: 'effect'
  title: string
  scope: string[]
  exclude?: string[]
  forbidCalls: string[]
  fixHint: string
}

export interface TaintContract {
  id: string
  severity: Severity
  kind: 'taint'
  title: string
  scope: string[]
  exclude?: string[]
  forbidCalls?: string[]
  forbidMemberAccess?: string[]
  fixHint: string
}

export interface InvariantContract {
  id: string
  severity: Severity
  kind: 'invariant'
  title: string
  file: string
  functionName: string
  mustReturnLiteral: boolean | string | number | null
  fixHint: string
}

export interface SyntaxFloorContract {
  id: string
  severity: Severity
  kind: 'syntax_floor'
  title: string
  scope: string[]
  exclude?: string[]
  forbidRegexLookbehind?: boolean
  fixHint: string
}

export interface PatternRule {
  pattern: string
  reason: string
}

export interface PatternContract {
  id: string
  severity: Severity
  kind: 'pattern'
  title: string
  scope: string[]
  exclude?: string[]
  forbidPatterns: PatternRule[]
  fixHint: string
}

export interface BackendScanContract {
  id: string
  severity: Severity
  kind: 'backend_scan'
  title: string
  checks: Array<'python_db_in_loop' | 'vps_stream_route_audit'>
  fixHint: string
}

export type Contract =
  | BoundaryContract
  | EffectContract
  | TaintContract
  | InvariantContract
  | SyntaxFloorContract
  | PatternContract
  | BackendScanContract

export interface ContractsFile {
  version: number
  contracts: Contract[]
}

export interface DecisionForbidPattern {
  scope: string[]
  pattern: string
  reason: string
}

export interface DecisionRecord {
  id: string
  title: string
  date: string
  status: 'active' | 'retired'
  scopes: string[]
  triedAndFailed: string[]
  whyItFailed: string
  workingMethod: string
  forbidPatterns?: DecisionForbidPattern[]
  evidenceRef?: string
}

export interface DecisionsFile {
  version: number
  decisions: DecisionRecord[]
}

export interface PrimitiveRecord {
  name: string
  path: string
  category: string
  purpose: string
  keywords: string[]
  useInsteadOf: string[]
}

export interface PrimitivesFile {
  version: number
  primitives: PrimitiveRecord[]
}

export interface Violation {
  ruleId: string
  category: 'contract' | 'dead-end' | 'architect-lock' | 'anti-cheat' | 'dry' | 'backend' | 'git'
  severity: Severity
  file: string
  line?: number
  column?: number
  message: string
  trace?: string[]
  fixHint?: string
}

export interface CheckOptions {
  rootDir: string
  mode?: TautMode
  diffOnly?: boolean
  baseRef?: string
  includeBackend?: boolean
  includeDryNewFiles?: boolean
}

export interface CheckReport {
  project: string
  mode: TautMode
  diffSource: string
  durationMs: number
  filesScanned: number
  contractsChecked: number
  decisionsChecked: number
  passed: boolean
  errorCount: number
  warnCount: number
  violations: Violation[]
}

export interface StructuralClone {
  fileA: string
  symbolA: string
  lineA: number
  fileB: string
  symbolB: string
  lineB: number
  similarity: number
  tokenCountA: number
  tokenCountB: number
}

export interface BriefReport {
  query: string
  matchedFiles: string[]
  zones: Record<string, string[]>
  blastRadius: {
    importedBy: Record<string, string[]>
    imports: Record<string, string[]>
  }
  applicableContracts: Array<{ id: string; severity: Severity; title: string; fixHint: string }>
  relevantDecisions: DecisionRecord[]
  relevantPrimitives: PrimitiveRecord[]
}

export interface AffectedReport {
  project: string
  durationMs: number
  changedFiles: string[]
  impactedModules: string[]
  affectedTests: string[]
  totalTestsInRepo: number
}

export interface AuditReport {
  project: string
  generatedAt: string
  durationMs: number
  summary: {
    tsFiles: number
    totalLines: number
    contractErrors: number
    contractWarnings: number
    dryClonePairs: number
    anyCastHotspots: number
    largeFilesOver500Lines: number
    backendSuspects: number
  }
  violations: Violation[]
  topDryClones: StructuralClone[]
  anyHotspots: Array<{ file: string; count: number; lines: number[] }>
  largeFiles: Array<{ file: string; lines: number }>
  backendSuspects: Violation[]
  canonicalPrimitivesCount: number
  activeDecisionsCount: number
}
