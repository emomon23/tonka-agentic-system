import { PROJECT_CONFIG_PATH, parseProjectConfig } from '../project/config.js'
import { readInside, writeInside } from '../util/safefs.js'
import type { HireRequest, HireResult } from './hire.js'
import { bestAgent, detectTier, hireName, isGeneric, primaryFramework, roleOf } from './match.js'
import { withTierAgents } from './migrate.js'
import { listPacks } from './packs.js'

// Bootstrap's last word on agents: once the project's .agents/project.yaml is written and
// its checks pass, each tier that has a generic agent (frontend, backend, db ...) gets the
// best-match specialist for what it is built with. When none fits its main framework, one
// is hired (src/agents/hire.ts). Only the tiers' agent names change in the file.

export interface AssignResult {
  changes: { tier: string; from: string; to: string; tags: string[]; hired: boolean }[]
  // Tiers that keep their generic agent although a specialist was wanted.
  gaps: { tier: string; wanted: string; error: string }[]
  hires: HireResult[]
  costUsd: number
}

export async function assignAgents(opts: {
  dir: string
  slug: string
  name: string
  agentDirs: string[]
  // Absent: no hiring (no federated repo, or hiring is off); gaps are reported instead.
  hire?: (req: HireRequest) => Promise<HireResult>
}): Promise<AssignResult> {
  const out: AssignResult = { changes: [], gaps: [], hires: [], costUsd: 0 }
  const text = await readInside(opts.dir, PROJECT_CONFIG_PATH)
  const config = parseProjectConfig(text)
  const hired = new Map<string, Promise<HireResult>>()
  for (const t of config.tiers) {
    const packs = listPacks(opts.agentDirs)
    if (!isGeneric(t.agent, packs)) continue
    const role = roleOf(t.agent, packs)
    const tags = detectTier(opts.dir, config, t, role)
    let to = bestAgent(role, tags, packs).agent
    let wasHired = false
    if (!to) {
      const framework = primaryFramework(role, tags)
      if (!framework) continue
      const wanted = hireName(role, framework)
      if (!opts.hire) {
        out.gaps.push({ tier: t.id, wanted, error: 'hiring is off' })
        continue
      }
      const first = !hired.has(wanted)
      if (first) hired.set(wanted, opts.hire({ role, framework, tags, project: opts.slug, projectName: opts.name }))
      try {
        const r = await hired.get(wanted)!
        if (first) {
          out.costUsd += r.costUsd
          if (!r.existing) out.hires.push(r)
        }
        to = r.name
        wasHired = !r.existing
      } catch (e) {
        const err = e as Error & { costUsd?: number }
        if (first) out.costUsd += err.costUsd ?? 0
        out.gaps.push({ tier: t.id, wanted, error: err.message.slice(0, 500) })
        continue
      }
    }
    if (to && to !== t.agent) out.changes.push({ tier: t.id, from: t.agent, to, tags, hired: wasHired })
  }
  if (out.changes.length) await writeInside(opts.dir, PROJECT_CONFIG_PATH, withTierAgents(text, Object.fromEntries(out.changes.map((c) => [c.tier, c.to]))))
  return out
}

export function assignText(r: AssignResult): string {
  const lines = r.changes.map((c) => `${c.tier}: ${c.from} -> ${c.to}${c.hired ? ' (hired)' : ''}`)
  for (const g of r.gaps) lines.push(`${g.tier}: kept the generic agent; ${g.wanted} could not be hired: ${g.error}`)
  return lines.join('\n') || 'every tier keeps its agent'
}
