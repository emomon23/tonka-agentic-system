import type { StepLog } from '../steps.js'

// Reporting numbers for a story, beside cost and step times (kept in the story's JSON state).

export interface Tokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface StoryMetrics {
  runs: number // times the pipeline picked the story up
  retries: number // runs after it was blocked or waiting for answers
  blocks: { at: string; reason: string }[] // the latest 20
  needsInfo: number // times the architect stopped to ask questions
  questions: number // how many questions in all
  qaFailures: number // check runs that failed (each starts a fix round)
  humanWaitMs: number // time spent blocked or waiting for answers
  heldSince?: string // set while blocked or waiting for answers
  tokens: Tokens
  models: Record<string, { costUsd: number; input: number; output: number }>
  code?: { files: number; added: number; removed: number; testFiles: number }
  shippedAt?: string
}

export const emptyTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

export function metricsOf(holder: { metrics?: StoryMetrics }): StoryMetrics {
  holder.metrics ??= { runs: 0, retries: 0, blocks: [], needsInfo: 0, questions: 0, qaFailures: 0, humanWaitMs: 0, tokens: emptyTokens(), models: {} }
  return holder.metrics
}

export function addUsage(m: StoryMetrics, usage: Tokens | undefined, models: StoryMetrics['models'] | undefined): void {
  if (usage) for (const k of Object.keys(usage) as (keyof Tokens)[]) m.tokens[k] += usage[k] || 0
  for (const [name, u] of Object.entries(models ?? {})) {
    const cur = (m.models[name] ??= { costUsd: 0, input: 0, output: 0 })
    cur.costUsd += u.costUsd || 0
    cur.input += u.input || 0
    cur.output += u.output || 0
  }
}

// The story stopped for a person (blocked, or questions to answer).
export function held(m: StoryMetrics, kind: 'blocked' | 'needs-info', reason: string, questions = 0, now = new Date()): void {
  m.heldSince ??= now.toISOString()
  if (kind === 'needs-info') {
    m.needsInfo++
    m.questions += questions
  }
  m.blocks.push({ at: now.toISOString(), reason: `${kind === 'needs-info' ? 'needs info: ' : ''}${reason}`.slice(0, 300) })
  if (m.blocks.length > 20) m.blocks.splice(0, m.blocks.length - 20)
}

// A person let it go again.
export function resumed(m: StoryMetrics, now = Date.now()): void {
  m.retries++
  if (m.heldSince) m.humanWaitMs += Math.max(0, now - Date.parse(m.heldSince))
  delete m.heldSince
}

export type Stage = 'architect' | 'build' | 'qa' | 'ship' | 'deploy' | 'other'

// The stage a step belongs to, by its name (see the labels in src/story/index.ts).
export function stageOf(name: string): Stage {
  const n = name.toLowerCase()
  if (n.startsWith('architect') || n.startsWith('split')) return 'architect'
  if (/^(checks|qa|fix|verify)/.test(n)) return 'qa'
  if (/^(deploy|promote)/.test(n)) return 'deploy'
  if (/^(push|merge|pull request|sync with|resolve-conflicts|history)/.test(n)) return 'ship'
  if (/^(prepare|toolchain)/.test(n)) return 'other'
  return 'build'
}

// Milliseconds spent in each stage (from the step timeline).
export function stageTimes(steps: StepLog[]): Record<Stage, number> {
  const out: Record<Stage, number> = { architect: 0, build: 0, qa: 0, ship: 0, deploy: 0, other: 0 }
  for (const s of steps) {
    if (!s.finishedAt) continue
    const ms = Date.parse(s.finishedAt) - Date.parse(s.startedAt)
    if (ms > 0) out[stageOf(s.name)] += ms
  }
  return out
}

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e)\/|\.(test|spec)\.[a-z0-9]+$/i

// `git diff --numstat` output -> files, lines added/removed, test files.
export function parseNumstat(out: string): NonNullable<StoryMetrics['code']> {
  const code = { files: 0, added: 0, removed: 0, testFiles: 0 }
  for (const line of out.split('\n')) {
    const [a, r, ...rest] = line.split('\t')
    const path = rest.join('\t').trim()
    if (!path) continue
    code.files++
    code.added += Number(a) || 0 // binary files show "-"
    code.removed += Number(r) || 0
    if (TEST_FILE.test(path)) code.testFiles++
  }
  return code
}
