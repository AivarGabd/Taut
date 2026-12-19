import { resolve } from 'node:path'
import {
  buildAuditPack,
  buildBrief,
  findAffectedTests,
  findPrimitives,
  formatAuditMarkdown,
  formatBriefMarkdown,
} from './brief.ts'
import { recordDecision } from './decisions.ts'
import { runTautCheck } from './verifier.ts'
import type { TautMode } from './types.ts'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string }
}

export interface McpServerOptions {
  /**
   * When pinned by the host (via `taut mcp --mode builder` or `TAUT_MODE=builder`),
   * the MCP server enforces this mode and ignores any agent attempt to self-escalate.
   */
  pinnedMode?: TautMode
}

const TOOLS = [
  {
    name: 'taut_brief',
    description:
      'Call BEFORE editing files or planning a feature. Returns a compact (~2 KiB, 0 LLM tokens) brief for target files or keywords: Architect-Lock zone status (protected/open), caller/callee blast radius, active contracts, historical dead-ends ("tried & failed" + working methods), and canonical primitives to reuse.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Target file path(s) or topic keywords (e.g. "src/lib/serverFetch.ts" or "checkout billing").',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: 'Output format (default: markdown).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'taut_check',
    description:
      'Call AFTER editing code. Runs deterministic (<1s, 0 LLM tokens) verification over boundaries, AST effects/taint, literal-return invariants, browser syntax floor, dead-end stop triggers, Architect-Lock detector (in builder mode), anti-cheat diff/untracked checks, and DRY clone detection on new files. Note: if the MCP server was launched with `--mode builder` or `TAUT_MODE=builder`, mode is server-pinned and cannot be escalated by tool arguments.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['architect', 'builder'],
          description: 'Requested check mode (ignored when the MCP server is externally pinned to builder mode).',
        },
        diffOnly: {
          type: 'boolean',
          description: 'Restrict reported violations to currently changed files plus lock/anti-cheat checks.',
        },
        baseRef: {
          type: 'string',
          description: 'Optional git base ref for commit-range verification.',
        },
        includeBackend: {
          type: 'boolean',
          description: 'Also run heuristic Python backend scan on backendRoot (default: true).',
        },
        includeDryNewFiles: {
          type: 'boolean',
          description: 'Check newly created files for structural duplication against existing modules (default: true).',
        },
      },
    },
  },
  {
    name: 'taut_affected',
    description:
      'Returns ONLY the unit tests impacted by current git changes (or explicit file paths) using reverse import graph reachability — avoids running the entire test suite on small edits.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of changed relative file paths. Omit to inspect current git working tree.',
        },
        baseRef: {
          type: 'string',
          description: 'Optional git base ref (defaults to HEAD).',
        },
      },
    },
  },
  {
    name: 'taut_find_primitive',
    description:
      'Call BEFORE creating a new component, hook, or helper. Searches canonical project primitives and existing exports to prevent reinventing the wheel (DRY bloat).',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What you are about to build (e.g. "viewport lazy loader", "playlist card", "tag collapse").',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'taut_audit',
    description:
      'Generates a compact deterministic X-Ray Audit Pack (violations, structural DRY clones, explicit `any` hotspots, oversized files, heuristic Python backend suspects) so a frontier model can audit the project without scanning hundreds of files manually.',
    inputSchema: {
      type: 'object',
      properties: {
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: 'Output format (default: markdown).',
        },
      },
    },
  },
  {
    name: 'taut_record_decision',
    description:
      'Record a solved technical dead-end and working method into .taut/decisions.json so future developers and AI agents never waste time repeating failed approaches.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Short kebab-case identifier (e.g. "safari-flex-sticky-bug").' },
        title: { type: 'string', description: 'Concise summary of the rule/lesson.' },
        scopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'File paths or globs this lesson applies to.',
        },
        triedAndFailed: {
          type: 'array',
          items: { type: 'string' },
          description: 'Specific approaches that were tried and failed.',
        },
        whyItFailed: { type: 'string', description: 'Root cause of why those approaches failed.' },
        workingMethod: { type: 'string', description: 'The proven approach that works.' },
        forbidPattern: {
          type: 'string',
          description: 'Optional regex stop-trigger that blocks re-introducing the dead-end inside `scopes`.',
        },
        forbidReason: { type: 'string', description: 'Explanation shown if forbidPattern triggers.' },
        evidenceRef: { type: 'string', description: 'Optional commit hash, file#lines, or doc path.' },
      },
      required: ['id', 'title', 'scopes', 'triedAndFailed', 'whyItFailed', 'workingMethod'],
    },
  },
]

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  }
}

export function resolveEffectiveMcpMode(
  requested: unknown,
  pinnedMode?: TautMode,
): TautMode {
  if (pinnedMode) return pinnedMode
  const envMode = process.env.TAUT_MODE?.trim().toLowerCase()
  if (envMode === 'builder' || envMode === 'architect') return envMode
  return requested === 'builder' ? 'builder' : 'architect'
}

export function handleToolCall(
  rootDir: string,
  name: string,
  args: Record<string, unknown>,
  options: McpServerOptions = {},
) {
  switch (name) {
    case 'taut_brief': {
      const query = String(args.query ?? '').trim()
      if (!query) return textResult('Missing required argument: query', true)
      const brief = buildBrief(rootDir, query)
      const fmt = args.format === 'json' ? 'json' : 'markdown'
      return textResult(fmt === 'json' ? JSON.stringify(brief, null, 2) : formatBriefMarkdown(brief))
    }
    case 'taut_check': {
      const mode = resolveEffectiveMcpMode(args.mode, options.pinnedMode)
      const report = runTautCheck({
        rootDir,
        mode,
        diffOnly: Boolean(args.diffOnly),
        baseRef: typeof args.baseRef === 'string' ? args.baseRef : undefined,
        includeBackend: args.includeBackend !== false,
        includeDryNewFiles: args.includeDryNewFiles !== false,
      })
      return textResult(JSON.stringify(report, null, 2), !report.passed)
    }
    case 'taut_affected': {
      const files = Array.isArray(args.files) ? args.files.map(String) : undefined
      const baseRef = typeof args.baseRef === 'string' ? args.baseRef : undefined
      const report = findAffectedTests(rootDir, { files, baseRef })
      return textResult(JSON.stringify(report, null, 2))
    }
    case 'taut_find_primitive': {
      const query = String(args.query ?? '').trim()
      const res = findPrimitives(rootDir, query)
      return textResult(JSON.stringify(res, null, 2))
    }
    case 'taut_audit': {
      const pack = buildAuditPack(rootDir)
      const fmt = args.format === 'json' ? 'json' : 'markdown'
      return textResult(fmt === 'json' ? JSON.stringify(pack, null, 2) : formatAuditMarkdown(pack))
    }
    case 'taut_record_decision': {
      if (options.pinnedMode === 'builder') {
        return textResult(
          'Builder-pinned MCP server cannot modify `.taut/decisions.json`. Escalate to Architect mode.',
          true,
        )
      }
      const scopes = Array.isArray(args.scopes) ? args.scopes.map(String) : []
      const triedAndFailed = Array.isArray(args.triedAndFailed) ? args.triedAndFailed.map(String) : []
      const forbidPattern = typeof args.forbidPattern === 'string' && args.forbidPattern.trim()
        ? [
            {
              scope: scopes,
              pattern: args.forbidPattern.trim(),
              reason: typeof args.forbidReason === 'string' && args.forbidReason.trim()
                ? args.forbidReason.trim()
                : String(args.whyItFailed ?? 'Dead-end pattern forbidden'),
            },
          ]
        : undefined
      const saved = recordDecision(rootDir, {
        id: String(args.id ?? ''),
        title: String(args.title ?? ''),
        scopes,
        triedAndFailed,
        whyItFailed: String(args.whyItFailed ?? ''),
        workingMethod: String(args.workingMethod ?? ''),
        forbidPatterns: forbidPattern,
        evidenceRef: typeof args.evidenceRef === 'string' ? args.evidenceRef : undefined,
      })
      return textResult(JSON.stringify(saved, null, 2))
    }
    default:
      return textResult(`Unknown tool: ${name}`, true)
  }
}

export function startMcpServer(rootDir: string, options: McpServerOptions = {}): void {
  const absRoot = resolve(rootDir)
  let useContentLength = false
  let buffer = ''

  function send(res: JsonRpcResponse) {
    const body = JSON.stringify(res)
    if (useContentLength) {
      const bytes = Buffer.byteLength(body, 'utf8')
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${body}`)
    } else {
      process.stdout.write(body + '\n')
    }
  }

  function dispatch(raw: string) {
    let req: JsonRpcRequest
    try {
      req = JSON.parse(raw) as JsonRpcRequest
    } catch {
      return
    }
    const id = req.id ?? null

    if (req.id === undefined && req.method.startsWith('notifications/')) {
      return
    }

    try {
      if (req.method === 'initialize') {
        const protocolVersion =
          typeof req.params?.protocolVersion === 'string'
            ? req.params.protocolVersion
            : '2024-11-05'
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'taut-mcp', version: '0.1.1' },
          },
        })
        return
      }
      if (req.method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} })
        return
      }
      if (req.method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
        return
      }
      if (req.method === 'tools/call') {
        const toolName = String(req.params?.name ?? '')
        const toolArgs =
          req.params?.arguments && typeof req.params.arguments === 'object'
            ? (req.params.arguments as Record<string, unknown>)
            : {}
        const result = handleToolCall(absRoot, toolName, toolArgs, options)
        send({ jsonrpc: '2.0', id, result })
        return
      }
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: msg },
      })
    }
  }

  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk
    while (buffer.length > 0) {
      if (buffer.startsWith('Content-Length:')) {
        useContentLength = true
        const headerEnd = buffer.indexOf('\r\n\r\n')
        if (headerEnd < 0) break
        const header = buffer.slice(0, headerEnd)
        const match = /Content-Length:\s*(\d+)/i.exec(header)
        if (!match) {
          buffer = buffer.slice(headerEnd + 4)
          continue
        }
        const len = Number(match[1])
        const rest = buffer.slice(headerEnd + 4)
        if (Buffer.byteLength(rest, 'utf8') < len) break
        const payloadBuf = Buffer.from(rest, 'utf8')
        const message = payloadBuf.subarray(0, len).toString('utf8')
        buffer = payloadBuf.subarray(len).toString('utf8')
        dispatch(message)
      } else {
        const nl = buffer.indexOf('\n')
        if (nl < 0) break
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line) dispatch(line)
      }
    }
  })
}
