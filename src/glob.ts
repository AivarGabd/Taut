import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-ssr',
  '.tanstack',
  '.nitro',
  '.output',
  '.wrangler',
  'venv',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.ruff_cache',
  'test-results',
  'playwright-report',
])

export function toPosix(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function relPosix(rootDir: string, absPath: string): string {
  return toPosix(relative(rootDir, absPath))
}

function isInsideRoot(realRoot: string, candidateReal: string): boolean {
  const normRoot = realRoot.toLowerCase()
  const normCandidate = candidateReal.toLowerCase()
  return normCandidate === normRoot || normCandidate.startsWith(normRoot + sep)
}

function globToRegExp(pattern: string): RegExp {
  const normalized = toPosix(pattern)
  let out = '^'
  let i = 0
  while (i < normalized.length) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
        } else {
          out += '.*'
          i += 2
        }
      } else {
        out += '[^/]*'
        i += 1
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      i += 1
      continue
    }
    if (ch === '{') {
      const close = normalized.indexOf('}', i)
      if (close > i) {
        const inner = normalized
          .slice(i + 1, close)
          .split(',')
          .map((part) => part.replace(/[.+^$|()[\]\\]/g, '\\$&'))
          .join('|')
        out += `(?:${inner})`
        i = close + 1
        continue
      }
    }
    if (/[.+^$|()[\]\\]/.test(ch)) {
      out += '\\' + ch
    } else {
      out += ch
    }
    i += 1
  }
  out += '$'
  return new RegExp(out)
}

const regexCache = new Map<string, RegExp>()

export function matchesGlob(filePath: string, pattern: string): boolean {
  const p = toPosix(filePath)
  let re = regexCache.get(pattern)
  if (!re) {
    re = globToRegExp(pattern)
    regexCache.set(pattern, re)
  }
  return re.test(p)
}

export function matchesAny(filePath: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return false
  const p = toPosix(filePath)
  return patterns.some((pat) => matchesGlob(p, pat))
}

/**
 * Safely walks files inside `rootDir` without following symlinks outside root
 * or entering cyclic symlink/junction loops.
 */
export function walkFiles(
  rootDir: string,
  extensions: ReadonlySet<string>,
  ignoreGlobs: string[] = [],
): string[] {
  const absRoot = resolve(rootDir)
  let realRoot: string
  try {
    realRoot = realpathSync(absRoot)
  } catch {
    return []
  }

  const visitedDirs = new Set<string>([realRoot.toLowerCase()])
  const results: string[] = []

  function visit(dir: string) {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue
      const full = join(dir, name)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      // Never traverse symlinks (prevents infinite parent-dir recursion and escaping rootDir).
      if (st.isSymbolicLink()) continue

      if (st.isDirectory()) {
        let realDir: string
        try {
          realDir = realpathSync(full)
        } catch {
          continue
        }
        if (!isInsideRoot(realRoot, realDir)) continue
        const key = realDir.toLowerCase()
        if (visitedDirs.has(key)) continue
        visitedDirs.add(key)

        const relDir = relPosix(absRoot, full)
        if (matchesAny(relDir + '/', ignoreGlobs)) continue
        visit(full)
      } else if (st.isFile()) {
        const dot = name.lastIndexOf('.')
        const ext = dot >= 0 ? name.slice(dot).toLowerCase() : ''
        if (!extensions.has(ext)) continue
        const rel = relPosix(absRoot, full)
        if (matchesAny(rel, ignoreGlobs)) continue
        results.push(rel)
      }
    }
  }

  visit(absRoot)
  results.sort()
  return results
}
