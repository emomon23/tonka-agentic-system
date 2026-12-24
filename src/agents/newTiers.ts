import { isSeq, parseDocument } from 'yaml'
import { parseProjectConfig, type ProjectConfig } from '../project/config.js'

// A new tier the architect asks for: work no existing tier owns (scheduled jobs that clean
// up the database, a worker, a CLI ...). The engine checks it, gives it an agent (hiring
// one if needed: src/agents/hire.ts), adds it to the project's .agents/project.yaml on the
// default branch, and builds it in the same story.

type Tier = ProjectConfig['tiers'][number]

export interface NewTier {
  id: string
  agent: string
  role: string
  framework?: string
  paths: string[]
  dependsOn: string[]
  purpose: string
}

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/
// Paths a tier can never own: agent config, CI, contracts, history, dependencies, git.
const FORBIDDEN = /^(\.agents|\.github|\.git|docs\/contracts|docs\/history|node_modules)(\/|$)/
const MAX_TIERS = 2

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

function checkPath(p: string): string | null {
  if (!p || p.length > 200) return 'empty or too long'
  if (p.startsWith('/') || p.includes('\\') || p.split('/').some((s) => s === '..' || s === '.')) return 'must be a relative path inside the repo'
  if (FORBIDDEN.test(p)) return 'is agent config, CI or git'
  const fixed = p.split('/').filter((s) => !/[*?[{]/.test(s))
  if (!fixed.length || /[*?[{]/.test(p.split('/')[0]!)) return 'must start with a folder (not a wildcard)'
  return null
}

export function parseNewTiers(raw: unknown, existing: Tier[]): { tiers: NewTier[]; rejected: string[] } {
  const tiers: NewTier[] = []
  const rejected: string[] = []
  if (!Array.isArray(raw)) return { tiers, rejected }
  const taken = new Set(existing.map((t) => t.id))
  for (const item of raw.slice(0, 5)) {
    const o = (item ?? {}) as Record<string, unknown>
    const id = str(o.id).toLowerCase()
    const role = (str(o.role) || id).toLowerCase()
    const agent = (str(o.agent) || role).toLowerCase()
    const framework = str(o.framework).toLowerCase() || undefined
    const why = (m: string) => rejected.push(`new tier ${id || '(no id)'}: ${m}`)
    if (!NAME.test(id) || id === 'qa') {
      why('the id is lowercase letters, digits and dashes, and not qa')
      continue
    }
    if (taken.has(id)) {
      why('a tier with that id exists; use it instead')
      continue
    }
    if (!NAME.test(role) || !NAME.test(agent) || (framework && !NAME.test(framework))) {
      why('role, agent and framework are lowercase letters, digits and dashes')
      continue
    }
    const paths = (Array.isArray(o.paths) ? o.paths : []).map(str).filter(Boolean).slice(0, 10)
    const bad = paths.map((p) => [p, checkPath(p)] as const).filter(([, e]) => e)
    if (!paths.length || bad.length) {
      why(paths.length ? `path ${bad[0]![0]} ${bad[0]![1]}` : 'it needs the paths it owns')
      continue
    }
    if (tiers.length >= MAX_TIERS) {
      why(`at most ${MAX_TIERS} new tiers per story`)
      continue
    }
    const dependsOn = (Array.isArray(o.dependsOn) ? o.dependsOn : []).map(str).filter((d) => taken.has(d) || tiers.some((t) => t.id === d))
    taken.add(id)
    tiers.push({ id, agent, role, framework, paths, dependsOn, purpose: str(o.purpose).slice(0, 1000) })
  }
  return { tiers, rejected }
}

// project.yaml with the tiers added after its last tier. The new lines are inserted as
// text, so everything already in the file stays exactly as it was.
export function withNewTiers(text: string, tiers: (NewTier & { agent: string })[]): string {
  const doc = parseDocument(text)
  if (doc.errors.length) throw new Error(`.agents/project.yaml does not parse: ${doc.errors[0]!.message}`)
  const seq = doc.get('tiers', true)
  if (!isSeq(seq) || seq.flow || !seq.items.length) throw new Error('.agents/project.yaml has no tiers list to add to')
  const first = seq.items[0] as { range?: [number, number, number] }
  const last = seq.items[seq.items.length - 1] as { range?: [number, number, number] }
  if (!first.range || !last.range) throw new Error('.agents/project.yaml: cannot place the new tier')
  const lineStart = text.lastIndexOf('\n', first.range[0] - 1) + 1
  const dash = text.slice(lineStart, first.range[0]).replace(/-\s*$/, '')
  if (!/^ *$/.test(dash)) throw new Error('.agents/project.yaml: unusual tiers layout')
  const flow = (v: string[]) => `[${v.map((x) => JSON.stringify(x)).join(', ')}]`
  const lines = tiers
    .map((t) =>
      [
        ...(t.purpose ? [`${dash}# ${t.purpose.replace(/\s+/g, ' ').slice(0, 200)} (added by the architect)`] : []),
        `${dash}- { id: ${t.id}, agent: ${t.agent}, paths: ${flow(t.paths)}, skills: []${t.dependsOn.length ? `, dependsOn: [${t.dependsOn.join(', ')}]` : ''} }`,
      ].join('\n'),
    )
    .join('\n')
  const nl = text.indexOf('\n', Math.max(0, last.range[1] - 1))
  const out = nl === -1 ? `${text}\n${lines}\n` : `${text.slice(0, nl + 1)}${lines}\n${text.slice(nl + 1)}`
  const parsed = parseProjectConfig(out)
  for (const t of tiers) if (!parsed.tiers.some((x) => x.id === t.id && x.agent === t.agent)) throw new Error(`could not add the tier ${t.id} to .agents/project.yaml`)
  return out
}
