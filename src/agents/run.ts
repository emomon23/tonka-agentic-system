import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { rolePrompt } from './packs.js'
import type { ResolvedAgent } from './federated.js'
import { AGENT_HOME, isolation, shareWithAgents, spawnAgentProcess } from './isolation.js'
import { readInside } from '../util/safefs.js'
import { query, type HookCallback, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'

// Runs one agent role as a real Claude Code agent (Claude Agent SDK) inside a project
// folder. The container is the sandbox; on top of that:
//  - the agent runs as its own user (src/agents/isolation.ts): no access to the engine's
//    environment, data or other secrets
//  - file writes (Write/Edit/MultiEdit/NotebookEdit) are limited to the role's paths
//  - the agent's environment carries only what it needs (no ADO/GitHub/tunnel secrets)
//  - spend is capped (maxBudgetUsd) and turns are capped

export interface AgentRunInput {
  role: string
  cwd: string
  prompt: string
  allowedPaths: string[] // globs relative to cwd; ['**'] = anywhere in the project
  agentDirs: string[] // agent pack search path (src/agents/packs.ts)
  skillFiles?: string[] // absolute paths, appended to the system prompt
  // The agent's definition resolved from the federated repo (src/agents/federated.ts):
  // used instead of looking the pack up in agentDirs.
  definition?: ResolvedAgent
  // The project's slug, for its overrides in the federated repo.
  project?: string
  model: string
  apiKey: string
  budgetUsd: number
  maxTurns?: number
  extraEnv?: Record<string, string>
  transcriptFile: string
  signal?: AbortSignal
}

export interface AgentRunResult {
  status: 'ready' | 'blocked'
  summary: string
  filesChanged: string[]
  costUsd: number
  // Tokens in all, and per model (absent from runners that don't report them).
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  models?: Record<string, { costUsd: number; input: number; output: number }>
  turns: number
  subtype: string
  // Which definition ran (set by withFederatedAgents).
  agent?: { name: string; version: string | null; commit: string | null; overridden: boolean; source: string }
  // The agent's full final JSON report (e.g. the architect's tiers and questions).
  report: Record<string, unknown>
}

export type AgentRunner = (input: AgentRunInput) => Promise<AgentRunResult>

// ---- path guard ---------------------------------------------------------------

function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') {
          i++
          re += '(?:.*/)?'
        } else re += '.*'
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

export function pathAllowed(cwd: string, filePath: string, allowed: string[]): boolean {
  const abs = isAbsolute(filePath) ? filePath : resolve(cwd, filePath)
  const rel = relative(cwd, abs).split('\\').join('/')
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false
  if (rel === '.git' || rel.startsWith('.git/')) return false
  return allowed.some((g) => globToRegExp(g).test(rel))
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

export function pathGuardHook(cwd: string, allowed: string[]): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || !WRITE_TOOLS.has(input.tool_name)) return {}
    const ti = (input.tool_input ?? {}) as { file_path?: string; notebook_path?: string }
    const target = ti.file_path ?? ti.notebook_path
    if (target && pathAllowed(cwd, target, allowed)) return {}
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `This role may only write to: ${allowed.join(', ')} (inside the project). ${target ?? '(no path)'} is outside that.`,
      },
    }
  }
}

// Tools that run in Docker images through shims (src/toolchain): tell the agent where they
// are, in case its shell resets PATH.
function toolchainNote(env: Record<string, string> = {}): string {
  const dir = env.TOOLCHAIN_BIN
  if (!dir) return ''
  return `\n\nSome of this project's build tools run in containers through commands in ${dir} (already first on PATH). If a build tool is "not found", run it as ${dir}/<tool> or start the command with \`export PATH="${dir}:$PATH";\`. These commands do not read stdin.`
}

// ---- environment -------------------------------------------------------------

// Only these reach the agent's process. Everything else in process.env (ADO_PAT,
// GITHUB_TOKEN, TUNNEL_TOKEN, WEBHOOK_SECRET, ADMIN_TOKEN, PROVISION_DATABASE_URL, ...)
// is left out.
export function agentEnv(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: isolation().enabled ? AGENT_HOME : (process.env.HOME ?? '/home/node'),
    LANG: 'C.UTF-8',
    CI: '1',
    ANTHROPIC_API_KEY: apiKey,
  }
  return { ...base, ...extra }
}

// ---- result parsing ------------------------------------------------------------

export function parseAgentReport(text: string): {
  status?: 'ready' | 'blocked'
  summary?: string
  filesChanged?: string[]
  raw?: Record<string, unknown>
} {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].map((m) => m[1]!)
  for (const b of blocks.reverse()) {
    try {
      const o = JSON.parse(b) as { status?: string; summary?: string; filesChanged?: unknown }
      if (o.status === 'ready' || o.status === 'blocked') {
        return {
          raw: o as Record<string, unknown>,
          status: o.status,
          summary: typeof o.summary === 'string' ? o.summary : undefined,
          filesChanged: Array.isArray(o.filesChanged) ? o.filesChanged.filter((f): f is string => typeof f === 'string') : undefined,
        }
      }
    } catch {
      /* not JSON */
    }
  }
  return {}
}

const REPORT_INSTRUCTIONS = `

When you are finished, end your final message with a fenced JSON block exactly like:
\`\`\`json
{"status": "ready" | "blocked", "summary": "<2-6 sentences: what you built or why you are blocked>", "filesChanged": ["path", "..."]}
\`\`\`
Use "blocked" only if you cannot complete the task (missing information, impossible requirement); say why in the summary.`

// ---- runner --------------------------------------------------------------------

export const runAgent: AgentRunner = async (input) => {
  const def = input.definition
  const role = def ? { prompt: def.prompt, skillFiles: [] as string[] } : rolePrompt(input.agentDirs, input.role)
  // Pack skills are the engine's own files; project skills live in the agent-writable
  // folder, so they are read without following symlinks (an agent could link one to a
  // secret and get it put into its own prompt).
  const skills = await Promise.all([
    ...(def ? def.skills.map((s) => Promise.resolve(s.text)) : []),
    ...role.skillFiles.filter((f) => existsSync(f)).map((f) => readFile(f, 'utf8')),
    ...(input.skillFiles ?? []).filter((f) => existsSync(f)).map((f) => readInside(input.cwd, relative(input.cwd, f)).catch(() => '')),
  ])
  await shareWithAgents(input.cwd)
  const append = [role.prompt, ...skills.map((s) => `\n---\n${s}`)].join('\n')

  const abort = new AbortController()
  input.signal?.addEventListener('abort', () => abort.abort())

  const options: Options = {
    cwd: input.cwd,
    model: input.model,
    systemPrompt: { type: 'preset', preset: 'claude_code', append },
    settingSources: [],
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    disallowedTools: ['WebSearch'],
    maxTurns: input.maxTurns ?? 150,
    maxBudgetUsd: input.budgetUsd,
    env: agentEnv(input.apiKey, input.extraEnv),
    abortController: abort,
    ...(isolation().enabled ? { spawnClaudeCodeProcess: spawnAgentProcess } : {}),
    hooks: {
      PreToolUse: [{ matcher: 'Write|Edit|MultiEdit|NotebookEdit', hooks: [pathGuardHook(input.cwd, input.allowedPaths)] }],
    },
  }

  await mkdir(join(input.transcriptFile, '..'), { recursive: true })
  // The exact definition this run used, next to its transcript.
  if (def) {
    const head = `<!-- agent ${def.name} v${def.version ?? '?'} from ${def.source}${def.commit ? ` @ ${def.commit}` : ''}${def.overridden ? ' (project overrides)' : ''} -->\n`
    await writeFile(input.transcriptFile.replace(/\.jsonl$/, '') + '.agent.md', head + append).catch(() => undefined)
  }
  let finalText = ''
  let cost = 0
  let turns = 0
  let subtype = 'unknown'
  let usage: AgentRunResult['usage']
  let models: AgentRunResult['models']
  for await (const msg of query({ prompt: input.prompt + toolchainNote(input.extraEnv) + REPORT_INSTRUCTIONS, options }) as AsyncIterable<SDKMessage>) {
    await appendFile(input.transcriptFile, JSON.stringify(msg) + '\n')
    if (msg.type === 'result') {
      cost = msg.total_cost_usd
      turns = msg.num_turns
      subtype = msg.subtype
      if (msg.subtype === 'success') finalText = msg.result
      const u = msg.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined
      if (u) usage = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 }
      const mu = (msg as { modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number; costUSD?: number }> }).modelUsage
      if (mu) models = Object.fromEntries(Object.entries(mu).map(([k, v]) => [k, { costUsd: v.costUSD ?? 0, input: v.inputTokens ?? 0, output: v.outputTokens ?? 0 }]))
    }
  }

  const report = parseAgentReport(finalText)
  return {
    status: subtype === 'success' && report.status !== 'blocked' ? 'ready' : 'blocked',
    summary: report.summary ?? (subtype === 'success' ? finalText.slice(-1500) : `agent stopped: ${subtype}`),
    filesChanged: report.filesChanged ?? [],
    costUsd: cost,
    ...(usage ? { usage } : {}),
    ...(models ? { models } : {}),
    turns,
    subtype,
    report: report.raw ?? {},
  }
}
