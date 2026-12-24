import { join } from 'node:path'
import { parseDocument, isMap, isScalar, isSeq } from 'yaml'
import type { Git } from '../bootstrap/git.js'
import { parseProjectConfig, PROJECT_CONFIG_PATH, type ProjectConfig } from '../project/config.js'
import { resolveAgent } from './federated.js'
import { bestAgent, detectTier, hireName, isGeneric, primaryFramework, roleOf } from './match.js'
import { baseConfigText } from '../project/baseConfig.js'
import { listPacks } from './packs.js'

// Moving existing projects onto specialist agents. Dry run first: for every tier, the
// detected technologies, today's agent, the best-match specialist, and whether the
// specialist's definition is the same as what the tier gets today. Applying commits the
// new agent names to the project's .agents/project.yaml (one commit per project, so each
// project can be reverted on its own).

export interface TierChange {
  tier: string
  from: string
  to: string
  tags: string[]
  // The specialist's prompt and skills equal the current agent's in the federated repo.
  sameAsCurrent: boolean
  // The federated prompt is today's built-in prompt plus the guardrails, nothing else.
  todayPlusGuardrails: boolean
}

export interface ProjectPlan {
  projectId: string
  name: string
  slug: string
  folder: string
  base: string
  changes: TierChange[]
  // hire: the specialist a tier would need (no ready agent for its main framework yet).
  kept: { tier: string; agent: string; tags: string[]; reason: string; hire?: string }[]
  error?: string
}

export interface MigrationProject {
  ado_project_id: string
  name: string
  slug: string
  folder: string
}

const sameDef = (a: ReturnType<typeof resolveAgent>, b: ReturnType<typeof resolveAgent>) =>
  a.prompt === b.prompt && JSON.stringify(a.skills.map((s) => [s.name, s.text])) === JSON.stringify(b.skills.map((s) => [s.name, s.text]))

export function planMigration(opts: { projects: MigrationProject[]; agentDirs: string[]; builtInDirs: string[]; federatedDir: string }): ProjectPlan[] {
  const packs = listPacks(opts.agentDirs)
  return opts.projects.map((p) => {
    const plan: ProjectPlan = { projectId: p.ado_project_id, name: p.name, slug: p.slug, folder: p.folder, base: 'main', changes: [], kept: [] }
    const file = join(p.folder, PROJECT_CONFIG_PATH)
    let config: ProjectConfig
    try {
      // As stories see it: the default branch at origin (else the working tree).
      const text = baseConfigText(p.folder)
      if (text === null) throw new Error(`${PROJECT_CONFIG_PATH} is missing`)
      config = parseProjectConfig(text, file)
    } catch (e) {
      plan.error = e instanceof Error ? e.message : String(e)
      return plan
    }
    plan.base = config.defaultBranch
    for (const t of config.tiers) {
      const role = roleOf(t.agent, packs)
      const tags = detectTier(p.folder, config, t, role)
      const m = bestAgent(role, tags, packs)
      // A specialist already assigned is only replaced by a more specific one.
      const current = m.candidates.find((c) => c.name === t.agent)
      const better = m.agent && m.agent !== t.agent && (isGeneric(t.agent, packs) || (current ? m.score > current.score : false))
      if (!better) {
        const primary = m.agent ? null : primaryFramework(role, tags)
        const reason = m.agent === t.agent ? 'already the best match' : m.agent ? `${t.agent} was chosen for this tier; ${m.agent} is not more specific` : `no specialist for ${role} with ${tags.join(', ') || 'nothing detected'}`
        plan.kept.push({ tier: t.id, agent: t.agent, tags, reason, ...(primary && isGeneric(t.agent, packs) ? { hire: hireName(role, primary) } : {}) })
        continue
      }
      if (!m.agent) continue
      const cur = resolveAgent({ name: t.agent, agentDirs: opts.agentDirs, federatedDir: opts.federatedDir, project: p.slug })
      const next = resolveAgent({ name: m.agent, agentDirs: opts.agentDirs, federatedDir: opts.federatedDir, project: p.slug })
      const today = resolveAgent({ name: t.agent, agentDirs: opts.builtInDirs, federatedDir: null, project: p.slug })
      const guardrailsOnly = next.prompt.startsWith(today.prompt) && /^(\n\n---\n[\s\S]*)?$/.test(next.prompt.slice(today.prompt.length))
      plan.changes.push({
        tier: t.id,
        from: t.agent,
        to: m.agent,
        tags,
        sameAsCurrent: sameDef(cur, next),
        todayPlusGuardrails: guardrailsOnly && JSON.stringify(today.skills.map((s) => s.text)) === JSON.stringify(next.skills.map((s) => s.text)),
      })
    }
    return plan
  })
}

// project.yaml with the tiers' agents changed, everything else (comments, layout) kept.
export function withTierAgents(text: string, agents: Record<string, string>): string {
  const doc = parseDocument(text)
  if (doc.errors.length) throw new Error(`.agents/project.yaml does not parse: ${doc.errors[0]!.message}`)
  const tiers = doc.get('tiers')
  if (!isSeq(tiers)) throw new Error('.agents/project.yaml has no tiers list')
  // Only the agent values change: each is replaced where it is in the text, so comments,
  // quoting and layout stay exactly as they were.
  const edits: { start: number; end: number; value: string }[] = []
  for (const item of tiers.items) {
    if (!isMap(item)) continue
    const id = String(item.get('id'))
    const to = agents[id]
    if (!to) continue
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(to)) throw new Error(`not an agent name: ${to}`)
    const node = item.get('agent', true)
    if (!isScalar(node) || !node.range) throw new Error(`tier ${id} has no agent to change`)
    edits.push({ start: node.range[0], end: node.range[1], value: to })
  }
  let out = text
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.value + out.slice(e.end)
  parseProjectConfig(out) // still valid
  return out
}

// allowDifferent: the owner asked for it from the dashboard ("Assign best agents") and saw
// which specialists differ from today's agent. The migration tool never sets it.
export async function applyMigration(
  plan: ProjectPlan,
  git: Pick<Git, 'fetch'> & Required<Pick<Git, 'readAtRef' | 'commitFileToBase'>>,
  opts: { allowDifferent?: boolean; by?: string } = {},
): Promise<string | null> {
  if (plan.error || !plan.changes.length) return null
  const unsafe = plan.changes.filter((c) => !c.sameAsCurrent)
  if (unsafe.length && !opts.allowDifferent) throw new Error(`${plan.name}: ${unsafe.map((c) => c.to).join(', ')} differ from today's agent; not applied`)
  await git.fetch(plan.folder)
  const text = await git.readAtRef(plan.folder, `origin/${plan.base}`, PROJECT_CONFIG_PATH)
  if (text === null) throw new Error(`${plan.name}: ${PROJECT_CONFIG_PATH} is not on ${plan.base}`)
  const next = withTierAgents(text, Object.fromEntries(plan.changes.map((c) => [c.tier, c.to])))
  return git.commitFileToBase(
    plan.folder,
    plan.base,
    PROJECT_CONFIG_PATH,
    next,
    `Agents: assign specialist agents (${plan.changes.map((c) => `${c.tier}: ${c.from} -> ${c.to}`).join(', ')})${opts.by ? `\n\nRequested by ${opts.by} from the dashboard.` : ''}`,
    `${plan.folder}.worktrees/settings`,
  )
}

export function planText(plans: ProjectPlan[]): string {
  const lines: string[] = []
  for (const p of plans) {
    lines.push(`${p.name} (${p.slug})${p.error ? `: SKIPPED, ${p.error}` : ''}`)
    for (const c of p.changes)
      lines.push(`  ${c.tier}: ${c.from} -> ${c.to}  [${c.tags.join(', ')}]  same as today's agent: ${c.sameAsCurrent ? 'yes' : 'NO'}; today's prompt + guardrails only: ${c.todayPlusGuardrails ? 'yes' : 'NO'}`)
    for (const k of p.kept) lines.push(`  ${k.tier}: keeps ${k.agent}  [${k.tags.join(', ')}]  (${k.reason}${k.hire ? `; would need ${k.hire}` : ''})`)
  }
  return lines.join('\n')
}
