import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { matchesAny, toPosix } from './glob.ts'
import { tautDirFor } from './verifier.ts'
import type { DecisionForbidPattern, DecisionRecord, DecisionsFile } from './types.ts'

export interface NewDecisionInput {
  id: string
  title: string
  scopes: string[]
  triedAndFailed: string[]
  whyItFailed: string
  workingMethod: string
  forbidPatterns?: DecisionForbidPattern[]
  evidenceRef?: string
  status?: 'active' | 'retired'
}

export function loadDecisions(rootDir: string): DecisionsFile {
  const path = resolve(tautDirFor(rootDir), 'decisions.json')
  return JSON.parse(readFileSync(path, 'utf8')) as DecisionsFile
}

export function recordDecision(rootDir: string, input: NewDecisionInput): {
  action: 'created' | 'updated'
  decision: DecisionRecord
} {
  const id = input.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
  if (!id) throw new Error('Decision id is required.')
  if (!input.title.trim()) throw new Error('Decision title is required.')
  if (!input.scopes.length) throw new Error('At least one scope glob/path is required.')
  if (!input.triedAndFailed.length) throw new Error('At least one triedAndFailed entry is required.')
  if (!input.workingMethod.trim()) throw new Error('workingMethod is required.')

  const filePath = resolve(tautDirFor(rootDir), 'decisions.json')
  const file = loadDecisions(rootDir)

  const record: DecisionRecord = {
    id,
    title: input.title.trim(),
    date: new Date().toISOString().slice(0, 10),
    status: input.status ?? 'active',
    scopes: input.scopes.map((s) => toPosix(s.trim())).filter(Boolean),
    triedAndFailed: input.triedAndFailed.map((s) => s.trim()).filter(Boolean),
    whyItFailed: input.whyItFailed.trim(),
    workingMethod: input.workingMethod.trim(),
    ...(input.forbidPatterns?.length ? { forbidPatterns: input.forbidPatterns } : {}),
    ...(input.evidenceRef?.trim() ? { evidenceRef: input.evidenceRef.trim() } : {}),
  }

  const idx = file.decisions.findIndex((d) => d.id === id)
  let action: 'created' | 'updated'
  if (idx >= 0) {
    file.decisions[idx] = record
    action = 'updated'
  } else {
    file.decisions.unshift(record)
    action = 'created'
  }

  writeFileSync(filePath, JSON.stringify(file, null, 2) + '\n', 'utf8')
  return { action, decision: record }
}

export function queryDecisions(rootDir: string, filter?: string): DecisionRecord[] {
  const { decisions } = loadDecisions(rootDir)
  if (!filter || !filter.trim()) return decisions
  const norm = toPosix(filter.trim())
  const lower = norm.toLowerCase()
  return decisions.filter((d) => {
    if (matchesAny(norm, d.scopes)) return true
    const hay = `${d.id} ${d.title} ${d.whyItFailed} ${d.workingMethod} ${d.triedAndFailed.join(' ')} ${d.scopes.join(' ')}`.toLowerCase()
    return hay.includes(lower)
  })
}
