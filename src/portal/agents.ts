import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { listPacks, type AgentPack } from '../agents/packs.js'
import { parseProjectConfig, PROJECT_CONFIG_PATH, type ProjectConfig } from '../project/config.js'
import type { StepLog } from '../steps.js'
import { escapeHtml } from '../util/html.js'

// The Agents page: every agent pack (agents/<name>/ and the team's own folders), whether
// it is active, its version, which projects use it, the skills it gets (its own and each
// project's), and a report of its runs from the stories' step logs.

export interface AgentProject {
  id: string
  name: string
  slug: string
  folder: string
}

export interface AgentRunSource {
  projectId: string
  project: string
  workItemId: number
  title: string
  kind: 'story' | 'setup'
  steps: StepLog[]
}

export interface Skill {
  name: string
  file: string
  text: string
  missing?: boolean
}

export interface AgentUse {
  projectId: string
  project: string
  tiers: string[]
  skills: Skill[]
}

export interface AgentReport {
  runs: number
  ok: number
  blocked: number
  failed: number
  running: number
  successRate: number | null
  costUsd: number
  avgCostUsd: number | null
  avgMinutes: number | null
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }
  runs30d: number
  stories: number
  models: string[]
  last: { at: string; status: string; project: string; workItemId: number; title: string; step: string } | null
  recent: { at: string; status: string; project: string; workItemId: number; title: string; step: string; costUsd: number | null; minutes: number | null; error: string | null }[]
}

export interface AgentSummary {
  name: string
  description: string
  status: 'ready' | 'draft'
  active: boolean
  version: string
  fingerprint: string
  updatedAt: string | null
  source: string
  stacks: string[]
  model: string
  packSkills: Skill[]
  uses: AgentUse[]
  report: AgentReport
}

export interface AgentDetail extends AgentSummary {
  role: string
}

// Agents the engine runs on its own, whatever the project's tiers say.
const ALWAYS = new Set(['architect', 'bootstrap'])

const readText = (file: string) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function fingerprint(pack: AgentPack): { hash: string; updatedAt: string | null } {
  const h = createHash('sha256')
  let latest = 0
  for (const f of [join(pack.dir, 'agent.yaml'), pack.rolePath, ...pack.skillFiles]) {
    h.update(basename(f)).update('\0').update(readText(f)).update('\0')
    try {
      latest = Math.max(latest, statSync(f).mtimeMs)
    } catch {
      /* gone */
    }
  }
  return { hash: h.digest('hex').slice(0, 8), updatedAt: latest ? new Date(latest).toISOString() : null }
}

function projectConfig(folder: string): ProjectConfig | null {
  const file = join(folder, PROJECT_CONFIG_PATH)
  if (!existsSync(file)) return null
  try {
    return parseProjectConfig(readFileSync(file, 'utf8'), file)
  } catch {
    return null
  }
}

const SKILL_NAME = /^[a-z0-9][a-z0-9._-]*$/i

function projectSkill(folder: string, name: string): Skill {
  const file = join('.agents', 'skills', `${name}.md`)
  if (!SKILL_NAME.test(name)) return { name, file, text: '', missing: true }
  const full = join(folder, file)
  const text = existsSync(full) ? readText(full) : ''
  return { name, file, text, missing: !existsSync(full) }
}

// Which agent ran a step. New steps say so; older ones are worked out from the step name
// (architect, architect-finish, <tier id>, fix1-<tier>+<tier>, a setup step named after its agent).
export function agentOfStep(step: StepLog & { agent?: string }, tiers: Map<string, string>, packNames: Set<string>): string | null {
  if (step.agent) return step.agent
  const n = step.name
  if (n.startsWith('architect')) return 'architect'
  const byName = (x: string) => (tiers.has(x) ? tiers.get(x)! : packNames.has(x) ? x : null)
  const direct = byName(n) ?? (n.startsWith('build-') ? byName(n.slice(6)) : null)
  if (direct) return direct
  const fix = /^fix\d+-([a-z0-9-]+)/.exec(n)
  if (fix && fix[1] && tiers.has(fix[1])) return tiers.get(fix[1])!
  if (n.startsWith('bootstrap')) return 'bootstrap'
  // qa-run and similar: <agent>-<what>.
  const head = n.split('-')[0]!
  return packNames.has(head) ? head : null
}

const minutes = (s: StepLog) => (s.finishedAt ? (Date.parse(s.finishedAt) - Date.parse(s.startedAt)) / 60000 : null)

function emptyReport(): AgentReport {
  return {
    runs: 0, ok: 0, blocked: 0, failed: 0, running: 0, successRate: null, costUsd: 0, avgCostUsd: null, avgMinutes: null,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, runs30d: 0, stories: 0, models: [], last: null, recent: [],
  }
}

export function buildAgents(input: {
  dirs: string[]
  builtInDir: string
  model: string
  projects: AgentProject[]
  runs: AgentRunSource[]
  now?: number
}): AgentSummary[] {
  const packs = listPacks(input.dirs)
  const names = new Set(packs.map((p) => p.manifest.name))
  const configs = new Map(input.projects.map((p) => [p.id, projectConfig(p.folder)]))
  const tierMaps = new Map<string, Map<string, string>>()
  for (const [id, c] of configs) tierMaps.set(id, new Map((c?.tiers ?? []).map((t) => [t.id, t.agent])))

  // Runs per agent.
  const now = input.now ?? Date.now()
  const reports = new Map<string, AgentReport>()
  const storiesOf = new Map<string, Set<string>>()
  const minutesOf = new Map<string, number[]>()
  const models = new Map<string, Set<string>>()
  for (const src of input.runs) {
    const tiers = tierMaps.get(src.projectId) ?? new Map()
    for (const s of src.steps) {
      const a = agentOfStep(s, tiers, names)
      if (!a) continue
      // Mechanical steps (checks, merges, deploys) record no cost or model.
      if (!(s as { agent?: string }).agent && s.costUsd === undefined && !s.model && s.status !== 'running') continue
      const r = reports.get(a) ?? emptyReport()
      reports.set(a, r)
      r.runs++
      if (s.status === 'ok') r.ok++
      else if (s.status === 'blocked') r.blocked++
      else if (s.status === 'failed') r.failed++
      else r.running++
      r.costUsd += s.costUsd ?? 0
      if (s.tokens) for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) r.tokens[k] += s.tokens[k] ?? 0
      if (now - Date.parse(s.startedAt) <= 30 * 86400000) r.runs30d++
      const key = `${src.projectId}#${src.workItemId}#${src.kind}`
      const set = storiesOf.get(a) ?? new Set<string>()
      set.add(key)
      storiesOf.set(a, set)
      const m = minutes(s)
      if (m !== null && m >= 0) (minutesOf.get(a) ?? minutesOf.set(a, []).get(a)!).push(m)
      if (s.model) for (const x of s.model.split(',').map((v) => v.trim()).filter(Boolean)) (models.get(a) ?? models.set(a, new Set()).get(a)!).add(x)
      r.recent.push({
        at: s.startedAt, status: s.status, project: src.project, workItemId: src.workItemId, title: src.title, step: s.name,
        costUsd: s.costUsd ?? null, minutes: m === null ? null : Math.round(m * 10) / 10, error: s.error ? s.error.slice(0, 300) : null,
      })
    }
  }
  for (const [a, r] of reports) {
    const done = r.ok + r.blocked + r.failed
    r.successRate = done ? Math.round((r.ok / done) * 100) : null
    r.avgCostUsd = r.runs ? Math.round((r.costUsd / r.runs) * 100) / 100 : null
    r.costUsd = Math.round(r.costUsd * 100) / 100
    const ms = minutesOf.get(a) ?? []
    r.avgMinutes = ms.length ? Math.round((ms.reduce((x, y) => x + y, 0) / ms.length) * 10) / 10 : null
    r.stories = storiesOf.get(a)?.size ?? 0
    r.models = [...(models.get(a) ?? [])]
    r.recent.sort((x, y) => y.at.localeCompare(x.at))
    r.recent = r.recent.slice(0, 25)
    const l = r.recent[0]
    r.last = l ? { at: l.at, status: l.status, project: l.project, workItemId: l.workItemId, title: l.title, step: l.step } : null
  }

  const builtIn = resolve(input.builtInDir)
  return packs
    .map((pack) => {
      const m = pack.manifest
      const uses: AgentUse[] = []
      for (const p of input.projects) {
        const c = configs.get(p.id)
        const tiers = (c?.tiers ?? []).filter((t) => t.agent === m.name)
        if (!tiers.length && !(ALWAYS.has(m.name) && c)) continue
        const skillNames = [...new Set(tiers.flatMap((t) => t.skills))]
        uses.push({ projectId: p.id, project: p.name, tiers: tiers.map((t) => t.id), skills: skillNames.map((n) => projectSkill(p.folder, n)) })
      }
      const fp = fingerprint(pack)
      const parent = resolve(pack.dir, '..')
      return {
        name: m.name,
        description: m.description,
        status: m.status,
        active: m.status === 'ready',
        version: m.version ?? '1.0.0',
        fingerprint: fp.hash,
        updatedAt: fp.updatedAt,
        source: parent === builtIn ? 'built-in' : `team (${parent})`,
        stacks: m.stacks,
        model: input.model,
        packSkills: pack.skillFiles.map((f) => ({ name: basename(f, '.md'), file: join('skills', basename(f)), text: readText(f) })),
        uses,
        report: reports.get(m.name) ?? emptyReport(),
      }
    })
    .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name))
}

export function agentDetail(list: AgentSummary[], dirs: string[], name: string): AgentDetail | null {
  const a = list.find((x) => x.name === name)
  if (!a) return null
  const pack = listPacks(dirs).find((p) => p.manifest.name === name)
  return { ...a, role: pack ? readText(pack.rolePath) : '' }
}

// ---- pages ----------------------------------------------------------------------------------

const money = (n: number | null) => (n === null ? '–' : `$${n.toFixed(2)}`)
const when = (iso: string | null) => (iso ? `<time datetime="${escapeHtml(iso)}">${escapeHtml(iso.slice(0, 16).replace('T', ' '))}</time>` : '–')
const pill = (a: AgentSummary) => (a.active ? '<span class="pill on">Active</span>' : '<span class="pill off">Inactive (draft)</span>')
const statusPill = (s: string) => `<span class="pill st-${escapeHtml(s)}">${escapeHtml(s)}</span>`
const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))

function shell(product: string, title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(product)}: ${escapeHtml(title)}</title>
<style>
  :root { --ink:#1d2330; --mute:#5b6475; --line:#e3e6ec; --ok:#1f7a4d; --warn:#a15c00; --bad:#b42318; --bg:#f7f8fa }
  body { font-family: system-ui, sans-serif; color: var(--ink); background: var(--bg); margin: 0 }
  header { display:flex; align-items:center; gap:1rem; padding: .9rem 1.5rem; background:#fff; border-bottom:1px solid var(--line) }
  header h1 { font-size:1.15rem; margin:0 } header a { color: var(--mute); text-decoration:none; font-size:.9rem }
  main { max-width: 72rem; margin: 1.5rem auto; padding: 0 1.5rem }
  section { background:#fff; border:1px solid var(--line); border-radius:10px; padding:1rem 1.25rem; margin-bottom:1.25rem }
  h2 { font-size:1rem; margin:.1rem 0 .8rem } h3 { font-size:.95rem; margin:1rem 0 .4rem } .mute { color: var(--mute); font-size:.85rem }
  table { width:100%; border-collapse: collapse; font-size:.9rem }
  th, td { text-align:left; padding:.45rem .5rem; border-top:1px solid var(--line); vertical-align: top }
  th { color: var(--mute); font-weight:600; border-top:0 }
  a { color:#2b59c3 } tr.click:hover { background:#f3f6fb }
  .pill { display:inline-block; padding:.05rem .5rem; border-radius:99px; font-size:.78rem; font-weight:600; background:#eef0f4; color:var(--mute) }
  .on, .st-ok { background:#e3f4ea; color: var(--ok) } .off, .st-failed { background:#fdecea; color: var(--bad) }
  .st-blocked { background:#fff3e0; color: var(--warn) } .st-running { background:#e8effc; color:#2b59c3 }
  code { background:#f0f2f5; padding:.1rem .35rem; border-radius:4px }
  .grid { display:grid; grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr)); gap:.75rem }
  .stat { border:1px solid var(--line); border-radius:8px; padding:.6rem .75rem } .stat b { display:block; font-size:1.2rem }
  details { border:1px solid var(--line); border-radius:8px; padding:.5rem .75rem; margin:.5rem 0 }
  summary { cursor:pointer; font-weight:600 } .doc { white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:.82rem; line-height:1.45; margin:.6rem 0 0; max-height: 36rem; overflow:auto; background:#fafbfc; padding:.75rem; border-radius:6px }
</style></head>
<body>
<header><h1>${escapeHtml(title)}</h1><a href="/">← Dashboard</a>${title === 'Agents' ? '' : '<a href="/agents">← Agents</a>'}</header>
<main>${body}</main>
</body></html>`
}

export function agentsListHtml(product: string, agents: AgentSummary[]): string {
  const rows = agents
    .map((a) => {
      const r = a.report
      const skills = a.packSkills.length + new Set(a.uses.flatMap((u) => u.skills.map((s) => `${u.projectId}/${s.name}`))).size
      return `<tr class="click"><td><a href="/agents/${encodeURIComponent(a.name)}"><b>${escapeHtml(a.name)}</b></a><div class="mute">${escapeHtml(a.description)}</div></td>
<td>${pill(a)}</td><td>v${escapeHtml(a.version)} <span class="mute">· ${escapeHtml(a.fingerprint)}</span></td>
<td>${a.uses.length}</td><td>${skills}</td><td>${r.runs}${r.running ? ` <span class="pill st-running">${r.running} running</span>` : ''}</td>
<td>${r.successRate === null ? '–' : `${r.successRate}%`}</td><td>${money(r.runs ? r.costUsd : null)}</td><td>${r.last ? when(r.last.at) : '–'}</td></tr>`
    })
    .join('')
  const active = agents.filter((a) => a.active).length
  return shell(
    product,
    'Agents',
    `<section><h2>Agents</h2>
<p class="mute">${agents.length} agents, ${active} active. Active agents are used on stories; inactive (draft) agents are listed but never run. Select an agent to see its role, its skills and its report.</p>
<table><thead><tr><th>Agent</th><th>Status</th><th>Version</th><th>Projects</th><th>Skills</th><th>Runs</th><th>Success</th><th>Cost</th><th>Last run</th></tr></thead><tbody>${rows || '<tr><td colspan="9" class="mute">No agent packs found.</td></tr>'}</tbody></table></section>`,
  )
}

const skillBlock = (s: Skill, open = false) =>
  `<details${open ? ' open' : ''}><summary>${escapeHtml(s.name)} <span class="mute">${escapeHtml(s.file)}</span>${s.missing ? ' <span class="pill off">file missing</span>' : ''}</summary><div class="doc">${escapeHtml(s.text || '(empty)')}</div></details>`

export function agentDetailHtml(product: string, a: AgentDetail): string {
  const r = a.report
  const stat = (label: string, value: string) => `<div class="stat"><span class="mute">${label}</span><b>${value}</b></div>`
  const tok = r.tokens
  const uses = a.uses.length
    ? a.uses
        .map(
          (u) =>
            `<h3>${escapeHtml(u.project)} <span class="mute">${u.tiers.length ? `tier${u.tiers.length > 1 ? 's' : ''} ${escapeHtml(u.tiers.join(', '))}` : 'runs on every story'}</span></h3>` +
            (u.skills.length ? u.skills.map((s) => skillBlock(s)).join('') : '<p class="mute">No project skills.</p>'),
        )
        .join('')
    : '<p class="mute">No project uses this agent yet.</p>'
  const recent = r.recent.length
    ? `<table><thead><tr><th>When</th><th>Project</th><th>Story</th><th>Step</th><th>Status</th><th>Time</th><th>Cost</th></tr></thead><tbody>${r.recent
        .map(
          (x) =>
            `<tr><td>${when(x.at)}</td><td>${escapeHtml(x.project)}</td><td>#${x.workItemId} ${escapeHtml(x.title)}</td><td><code>${escapeHtml(x.step)}</code></td><td>${statusPill(x.status)}${x.error ? `<div class="mute">${escapeHtml(x.error)}</div>` : ''}</td><td>${x.minutes === null ? '–' : `${x.minutes} min`}</td><td>${money(x.costUsd)}</td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="mute">No runs yet.</p>'
  return shell(
    product,
    `Agent: ${a.name}`,
    `<section><h2>${escapeHtml(a.name)} ${pill(a)}</h2>
<p>${escapeHtml(a.description)}</p>
<table><tbody>
<tr><th>Version</th><td>v${escapeHtml(a.version)} <span class="mute">· content fingerprint <code>${escapeHtml(a.fingerprint)}</code>, changed ${when(a.updatedAt)}</span></td></tr>
<tr><th>Source</th><td>${escapeHtml(a.source)}</td></tr>
<tr><th>Stacks</th><td>${escapeHtml(a.stacks.join(', '))}</td></tr>
<tr><th>Model</th><td>${escapeHtml(r.models.length ? r.models.join(', ') : a.model)}</td></tr>
<tr><th>Used by</th><td>${a.uses.length ? escapeHtml(a.uses.map((u) => u.project).join(', ')) : '–'}</td></tr>
</tbody></table></section>
<section><h2>Report</h2><div class="grid">
${stat('Runs', String(r.runs))}${stat('Last 30 days', String(r.runs30d))}${stat('Stories', String(r.stories))}
${stat('Success', r.successRate === null ? '–' : `${r.successRate}%`)}${stat('Blocked / failed', `${r.blocked} / ${r.failed}`)}${stat('Running now', String(r.running))}
${stat('Total cost', money(r.costUsd))}${stat('Cost per run', money(r.avgCostUsd))}${stat('Time per run', r.avgMinutes === null ? '–' : `${r.avgMinutes} min`)}
${stat('Tokens in / out', `${fmtTokens(tok.input + tok.cacheRead + tok.cacheWrite)} / ${fmtTokens(tok.output)}`)}${stat('Last run', r.last ? when(r.last.at) : '–')}
</div>
<h3>Recent runs</h3>${recent}</section>
<section><h2>Role</h2><p class="mute">The agent's system prompt (<code>role.md</code>).</p>${skillBlock({ name: 'role.md', file: '', text: a.role })}</section>
<section><h2>Skills</h2>
<h3>Agent skills <span class="mute">given on every project</span></h3>${a.packSkills.length ? a.packSkills.map((s) => skillBlock(s)).join('') : '<p class="mute">None. This agent gets its stack details from each project\'s skills.</p>'}
${uses}</section>`,
  )
}
