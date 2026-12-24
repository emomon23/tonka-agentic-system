import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { listPacks, type AgentPack } from '../agents/packs.js'
import type { ProjectConfig } from '../project/config.js'
import { baseConfig } from '../project/baseConfig.js'
import type { ProjectPlan } from '../agents/migrate.js'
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
  // Federated agents: the part it works on, what it specializes in, where it came from.
  role: string | null
  frameworks: string[]
  traits: string[]
  clonedFrom: string | null
  hiredFor: string | null
  model: string
  packSkills: Skill[]
  uses: AgentUse[]
  report: AgentReport
}

export interface AgentDetail extends AgentSummary {
  rolePrompt: string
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

// The settings stories use: the default branch at origin (agent assignments are committed
// there), else the working tree.
const projectConfig = (folder: string): ProjectConfig | null => baseConfig(folder)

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
  // The federated repo's clone, if any (its agents/ folder is first in dirs).
  federatedDir?: string | null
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
        source: parent === builtIn ? 'built-in' : input.federatedDir && parent === resolve(input.federatedDir, 'agents') ? 'federated repo' : `team (${parent})`,
        stacks: m.stacks,
        role: m.role ?? null,
        frameworks: m.frameworks,
        traits: m.traits,
        clonedFrom: m.clonedFrom ?? null,
        hiredFor: m.hiredFor ?? null,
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
  return { ...a, rolePrompt: pack ? readText(pack.rolePath) : '' }
}

// ---- pages ----------------------------------------------------------------------------------

export const money = (n: number | null) => (n === null ? '–' : `$${n.toFixed(2)}`)
export const when = (iso: string | null) => (iso ? `<time datetime="${escapeHtml(iso)}">${escapeHtml(iso.slice(0, 16).replace('T', ' '))}</time>` : '–')
export const pill = (a: AgentSummary) => (a.active ? '<span class="pill on">Active</span>' : '<span class="pill off">Inactive (draft)</span>')
export const statusPill = (s: string) => `<span class="pill st-${escapeHtml(s)}">${escapeHtml(s)}</span>`
export const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))

export function shell(product: string, title: string, body: string): string {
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
  details.card { background:#fff; border:1px solid var(--line); border-radius:10px; padding:.75rem 1.25rem; margin:0 0 1.25rem }
  details.card > summary { list-style:none; font-weight:400 } details.card > summary::-webkit-details-marker { display:none }
  details.card > summary h2 { display:inline; margin:0 } details.card > summary::before { content:'▸ '; color:var(--mute) } details.card[open] > summary::before { content:'▾ ' }
  details.card[open] > summary { margin-bottom:.8rem } details.sub { border:0; padding:0; margin:.75rem 0 0 } details.sub > summary { font-weight:600 }
  textarea { width:100%; min-height:14rem; box-sizing:border-box; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:.82rem; line-height:1.45; padding:.6rem; border:1px solid #c8cdd6; border-radius:6px }
  input[type=text], select { padding:.35rem .5rem; border:1px solid #c8cdd6; border-radius:6px; font:inherit } input[type=text] { min-width:14rem }
  button, a.button { display:inline-block; padding:.35rem .8rem; border-radius:6px; border:1px solid #c8cdd6; background:#fff; cursor:pointer; font:inherit; font-size:.88rem; color:var(--ink); text-decoration:none }
  button.primary, a.button.primary { background:#2b59c3; border-color:#2b59c3; color:#fff } button.danger { color:var(--bad) } button:disabled { opacity:.6; cursor:default }
  .row { display:flex; gap:.5rem; align-items:center; flex-wrap:wrap; margin:.5rem 0 } .editor { margin:.6rem 0; padding:.75rem; background:#fafbfc; border:1px dashed #c8cdd6; border-radius:8px }
  .msg { color:var(--mute); font-size:.85rem } label.f { display:block; margin:.5rem 0 .2rem; font-weight:600; font-size:.88rem }
  summary { cursor:pointer; font-weight:600 } .doc { white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:.82rem; line-height:1.45; margin:.6rem 0 0; max-height: 36rem; overflow:auto; background:#fafbfc; padding:.75rem; border-radius:6px }
</style></head>
<body>
<header><h1>${escapeHtml(title)}</h1><a href="/">← Dashboard</a>${title === 'Agents' || title === 'Access' || title === 'Runbooks' ? '' : '<a href="/agents">← Agents</a>'}</header>
<main>${body}</main>
<script>${CLIENT_JS}</script>
</body></html>`
}

// The pages' shared behaviour (no dialogs): [data-toggle] shows/hides an element; forms
// and buttons with data-post send JSON to that URL (a button with data-confirm needs a
// second click); [data-import] fetches a skill from a link into its [data-skillbox].
const CLIENT_JS = `(function () {
  function post(url, body) {
    return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {} }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j }) })
  }
  function say(el, t) { var m = el && (el.querySelector('.msg') || (el.parentNode && el.parentNode.querySelector('.msg'))); if (m) m.textContent = t }
  function done(b, f) { return function (j) { say(f || b, j.message || 'Done.'); setTimeout(function () { if (!j.redirect) return location.reload(); var u = new URL(j.redirect, location.href); if (u.pathname === location.pathname) { location.hash = u.hash; location.reload() } else location.href = j.redirect }, 900) } }
  function fail(b, f) { return function (err) { say(f || b, err.message); if (b) { b.disabled = false; if (b.dataset.label) { b.textContent = b.dataset.label; delete b.dataset.armed } } } }
  if (location.hash.length > 1) { var h = document.getElementById(decodeURIComponent(location.hash.slice(1))); if (h && h.tagName === 'DETAILS') { h.open = true; h.scrollIntoView() } }
  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-toggle]')
    if (t) { e.preventDefault(); var el = document.getElementById(t.dataset.toggle); if (el) { el.hidden = !el.hidden; var ta = el.querySelector('textarea,input[type=text]'); if (!el.hidden && ta) ta.focus() } return }
    var add = e.target.closest('[data-addskill]')
    if (add) { e.preventDefault(); var tpl = document.getElementById('skill-tpl'); var box = document.getElementById(add.dataset.addskill); if (tpl && box) box.appendChild(tpl.content.cloneNode(true)); return }
    var rm = e.target.closest('[data-removerow]')
    if (rm) { e.preventDefault(); rm.closest('[data-skillbox]').remove(); return }
    var imp = e.target.closest('button[data-import]')
    if (imp) {
      e.preventDefault()
      var f = imp.closest('[data-skillbox]'); var url = f.querySelector('[name=importUrl]').value.trim()
      if (!url) { say(f, 'Paste a skills.sh or GitHub link first.'); return }
      imp.disabled = true; say(f, 'Fetching...')
      post('/api/skill-import', { url: url }).then(function (j) {
        f.querySelector('[name=skill]').value = j.name; f.querySelector('[name=text]').value = j.text
        var s = f.querySelector('[name=source]'); if (s) s.value = j.source
        say(f, 'Copied from ' + j.source + '. Read it, change the name if you like, then save.' + (j.note ? ' (' + j.note + ')' : '')); imp.disabled = false
      }, function (err) { say(f, err.message); imp.disabled = false })
      return
    }
    var b = e.target.closest('button[data-post]')
    if (b) {
      e.preventDefault()
      if (b.dataset.confirm && !b.dataset.armed) { b.dataset.armed = '1'; b.dataset.label = b.textContent; b.textContent = b.dataset.confirm; setTimeout(function () { if (b.dataset.armed) { delete b.dataset.armed; b.textContent = b.dataset.label } }, 5000); return }
      b.disabled = true; post(b.dataset.post, JSON.parse(b.dataset.body || '{}')).then(done(b), fail(b))
    }
  })
  document.addEventListener('submit', function (e) {
    var f = e.target
    if (!f.dataset || !f.dataset.post) return
    e.preventDefault()
    var body = JSON.parse(f.dataset.body || '{}')
    if (f.dataset.kind === 'new-agent') {
      f.querySelectorAll('[name]').forEach(function (i) { if (!i.closest('[data-skillbox]')) body[i.name] = i.value })
      body.skills = []
      f.querySelectorAll('[data-skillbox]').forEach(function (s) {
        var n = s.querySelector('[name=skill]').value.trim(), tx = s.querySelector('[name=text]').value, src = s.querySelector('[name=source]')
        if (n || tx.trim()) body.skills.push({ name: n, text: tx, source: (src && src.value) || undefined })
      })
    } else f.querySelectorAll('[name]').forEach(function (i) {
      if (i.name === 'importUrl') return
      if (i.type === 'checkbox') { body[i.name] = body[i.name] || []; if (i.checked) body[i.name].push(i.value); return }
      if (i.type === 'radio') { if (i.checked) body[i.name] = i.value; return }
      body[i.name] = i.value
    })
    var btn = f.querySelector('button[type=submit]'); if (btn) btn.disabled = true
    say(f, 'Saving...'); post(f.dataset.post, body).then(done(btn, f), fail(btn, f))
  })
})()`

// A section that opens and closes.
export const card = (title: string, body: string, opts: { open?: boolean; id?: string } = {}) =>
  `<details class="card"${opts.open === false ? '' : ' open'}${opts.id ? ` id="${escapeHtml(opts.id)}"` : ''}><summary><h2>${title}</h2></summary>${body}</details>`

export interface FederatedInfo {
  repo: string | null
  commit: string | null
  syncedAt: string | null
  error: string | null
}

// Role and specialty, and where a specialist came from.
export function badges(a: AgentSummary): string {
  const spec = [...a.frameworks, ...a.traits]
  const out = [
    a.role && spec.length ? `<span class="pill">${escapeHtml(a.role)}: ${escapeHtml(spec.join(', '))}</span>` : '',
    a.hiredFor ? `<span class="pill st-running">hired for ${escapeHtml(a.hiredFor)}</span>` : '',
    a.clonedFrom ? `<span class="pill">cloned from ${escapeHtml(a.clonedFrom)}</span>` : '',
  ].filter(Boolean)
  return out.length ? `<div>${out.join(' ')}</div>` : ''
}

// "Assign best agents": for each project, the specialists its tiers would get. Owner and
// admins only; each Assign commits the project's .agents/project.yaml.
export function assignSectionHtml(plans: ProjectPlan[]): string {
  const rows = plans
    .map((p) => {
      if (p.error) return `<tr><td><a href="/agents/projects/${encodeURIComponent(p.projectId)}">${escapeHtml(p.name)}</a></td><td colspan="2" class="mute">${escapeHtml(p.error)}</td></tr>`
      const changes = p.changes
        .map((c) => `<div><code>${escapeHtml(c.tier)}</code>: ${escapeHtml(c.from)} → <b>${escapeHtml(c.to)}</b> <span class="mute">(${escapeHtml(c.tags.join(', '))})</span> ${c.sameAsCurrent ? '<span class="pill on">same instructions</span>' : '<span class="pill st-blocked">different instructions</span>'}</div>`)
        .join('')
      const needs = p.kept.filter((k) => k.hire).map((k) => `<div class="mute"><code>${escapeHtml(k.tier)}</code>: no ${escapeHtml(k.hire!)} yet; one is hired when a new project needs it</div>`).join('')
      const action = p.changes.length ? `<button data-assign="${escapeHtml(p.projectId)}" data-name="${escapeHtml(p.name)}">Assign</button>` : '<span class="mute">Up to date</span>'
      return `<tr><td><a href="/agents/projects/${encodeURIComponent(p.projectId)}"><b>${escapeHtml(p.name)}</b></a><div class="mute">its agents and skills</div></td><td>${changes || '<span class="mute">Every tier has its best agent.</span>'}${needs}</td><td>${action}</td></tr>`
    })
    .join('')
  return card(
    'Assign best agents',
    `<p class="mute">Select a project to see the agents assigned to it and their skills, and to change a skill or the role for that project only. The specialist each project's tiers would get, from what each tier is built with. Assign commits the new agent names to the project's <code>.agents/project.yaml</code> (one commit, revertible); stories pick them up from the next run. "Different instructions" means the specialist's role or skills differ from the agent the tier has today.</p>
<table><thead><tr><th>Project</th><th>Changes</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="3" class="mute">No projects.</td></tr>'}</tbody></table>
<p id="assign-msg" class="mute"></p>
<script>
document.querySelectorAll('button[data-assign]').forEach(function (b) {
  b.addEventListener('click', function () {
    b.disabled = true
    var msg = document.getElementById('assign-msg')
    msg.textContent = 'Assigning agents for ' + b.dataset.name + '...'
    fetch('/api/agents/assign', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectId: b.dataset.assign }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j } }) })
      .then(function (x) { msg.textContent = x.ok ? x.j.message : (x.j.error || 'That did not work.'); if (x.ok) setTimeout(function () { location.reload() }, 1500); else b.disabled = false })
      .catch(function (e) { msg.textContent = String(e); b.disabled = false })
  })
})
</script>`,
  )
}

// A hire started from the dashboard (kept in memory while the engine runs).
export interface HireJob {
  name: string
  role: string
  framework: string
  startedAt: string
  finishedAt?: string
  status: 'running' | 'done' | 'failed'
  message: string
}

// "Hire an agent": pick a role and framework; the recruiter writes the specialist into the
// federated repo. Owner and admins only.
export function hireSectionHtml(frameworks: Record<string, string[]>, agents: AgentSummary[], jobs: HireJob[]): string {
  const have = new Set(agents.map((a) => a.name))
  const options = Object.keys(frameworks)
    .map((r) => `<option value="${escapeHtml(r)}">${escapeHtml(r)}</option>`)
    .join('')
  const jobRows = jobs
    .map(
      (j) =>
        `<tr><td>${have.has(j.name) && j.status === 'done' ? `<a href="/agents/${encodeURIComponent(j.name)}"><b>${escapeHtml(j.name)}</b></a>` : `<b>${escapeHtml(j.name)}</b>`}</td><td>${statusPill(j.status === 'done' ? 'ok' : j.status)}</td><td>${when(j.startedAt)}</td><td>${escapeHtml(j.message)}</td></tr>`,
    )
    .join('')
  const taken = JSON.stringify([...have]).replace(/</g, '\\u003c')
  const fw = JSON.stringify(frameworks).replace(/</g, '\\u003c')
  return card(
    'Hire an agent',
    `<p class="mute">Define a new agent yourself: its role (role.md) and its skills, written here or copied from skills.sh or GitHub. It is committed to the federated repo and is active at once.</p>
<p><a class="button primary" href="/agents/new">Hire</a></p>
<details class="sub"${jobs.length ? ' open' : ''}><summary>Or let the recruiter agent write one</summary>
<p class="mute">The recruiter writes the specialist from the generic agent for the role; the engine checks it keeps every one of that agent's rules. Takes a few minutes and costs up to the hiring budget; you also get an email.</p>
<p><label>Role <select id="hire-role">${options}</select></label> <label>Framework <select id="hire-fw"></select></label> <button id="hire-go">Hire</button> <span id="hire-name" class="mute"></span></p>
<p id="hire-msg" class="mute"></p>
${jobs.length ? `<table><thead><tr><th>Agent</th><th>Status</th><th>Started</th><th></th></tr></thead><tbody>${jobRows}</tbody></table>` : ''}
<script>
(function () {
  var fw = ${fw}, taken = ${taken}
  var role = document.getElementById('hire-role'), sel = document.getElementById('hire-fw'), go = document.getElementById('hire-go')
  var nameEl = document.getElementById('hire-name'), msg = document.getElementById('hire-msg')
  function name() { return sel.value + '-' + role.value }
  function show() {
    var n = name(), exists = taken.indexOf(n) >= 0
    nameEl.textContent = exists ? n + ' already exists' : 'will be named ' + n
    go.disabled = exists
  }
  function fill() {
    sel.innerHTML = ''
    fw[role.value].forEach(function (f) { var o = document.createElement('option'); o.value = f; o.textContent = f; sel.appendChild(o) })
    show()
  }
  role.addEventListener('change', fill); sel.addEventListener('change', show); fill()
  go.addEventListener('click', function () {
    go.disabled = true
    msg.textContent = 'Starting...'
    fetch('/api/agents/hire', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: role.value, framework: sel.value }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j } }) })
      .then(function (x) { msg.textContent = x.ok ? x.j.message : (x.j.error || 'That did not work.'); if (x.ok) setTimeout(function () { location.reload() }, 1500); else go.disabled = false })
      .catch(function (e) { msg.textContent = String(e); go.disabled = false })
  })
  ${jobs.some((j) => j.status === 'running') ? 'setTimeout(function () { location.reload() }, 10000)' : ''}
})()
</script></details>`,
    { open: true },
  )
}

export function agentsListHtml(product: string, agents: AgentSummary[], fed?: FederatedInfo | null, extra = ''): string {
  const rows = agents
    .map((a) => {
      const r = a.report
      const skills = a.packSkills.length + new Set(a.uses.flatMap((u) => u.skills.map((s) => `${u.projectId}/${s.name}`))).size
      return `<tr class="click"><td><a href="/agents/${encodeURIComponent(a.name)}"><b>${escapeHtml(a.name)}</b></a><div class="mute">${escapeHtml(a.description)}</div>${badges(a)}</td>
<td>${pill(a)}</td><td>v${escapeHtml(a.version)} <span class="mute">· ${escapeHtml(a.fingerprint)}</span></td>
<td>${a.uses.length}</td><td>${skills}</td><td>${r.runs}${r.running ? ` <span class="pill st-running">${r.running} running</span>` : ''}</td>
<td>${r.successRate === null ? '–' : `${r.successRate}%`}</td><td>${money(r.runs ? r.costUsd : null)}</td><td>${r.last ? when(r.last.at) : '–'}</td></tr>`
    })
    .join('')
  const active = agents.filter((a) => a.active).length
  return shell(
    product,
    'Agents',
    card(
      'Agents',
      `${fed ? `<p class="mute">Definitions come from the federated repo <code>${escapeHtml((fed.repo ?? '').replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, ''))}</code>${fed.commit ? ` at <code>${escapeHtml(fed.commit.slice(0, 7))}</code>` : ''}, pulled before every agent run${fed.syncedAt ? ` (last pull ${when(fed.syncedAt)})` : ''}.${fed.error ? ` <span class="pill off">last pull failed</span> ${escapeHtml(fed.error)}. Agents use the last good copy.` : ''}</p>` : ''}
<p class="mute">${agents.length} agents, ${active} active. Active agents are used on stories; inactive (draft) agents are listed but never run. Select an agent to see its role, its skills and its report.</p>
<table><thead><tr><th>Agent</th><th>Status</th><th>Version</th><th>Projects</th><th>Skills</th><th>Runs</th><th>Success</th><th>Cost</th><th>Last run</th></tr></thead><tbody>${rows || '<tr><td colspan="9" class="mute">No agent packs found.</td></tr>'}</tbody></table>`,
    ) + extra,
  )
}

export const skillBlock = (s: Skill, open = false) =>
  `<details${open ? ' open' : ''}><summary>${escapeHtml(s.name)} <span class="mute">${escapeHtml(s.file)}</span>${s.missing ? ' <span class="pill off">file missing</span>' : ''}</summary><div class="doc">${escapeHtml(s.text || '(empty)')}</div></details>`
