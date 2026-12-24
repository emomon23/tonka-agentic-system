import type { FileText, ProjectOverride } from '../agents/edit.js'
import { escapeHtml } from '../util/html.js'
import { badges, card, fmtTokens, money, pill, shell, skillBlock, statusPill, when, type AgentDetail, type AgentSummary, type Skill } from './agents.js'

// The Agents pages you edit on: one agent (its role, skills, report and the projects it is
// assigned to, each project's own role and skills), a new agent, and one project's agents.
// Saving goes to /api/agents/... (src/portal/http.ts -> src/agents/edit.ts): one commit to
// the federated repo per change.

export interface ProjectView {
  projectId: string
  name: string
  slug: string
  tiers: string[]
  override: ProjectOverride
  // The project repo's own .agents/skills for those tiers (read only here).
  repoSkills: Skill[]
}

export interface EditView {
  canEdit: boolean
  // The agent's files in the federated repo; null when it isn't there (built-in only).
  global: { role: FileText | null; skills: FileText[] } | null
  projects: ProjectView[]
  // Why editing is off, when it is.
  readOnlyReason?: string
}

const api = (agent: string, what: string) => `/api/agents/${encodeURIComponent(agent)}/${what}`
const attr = (o: unknown) => escapeHtml(JSON.stringify(o))
let ids = 0
const uid = (p: string) => `${p}-${++ids}`

// The fields of a skill editor: name, an import link, the text.
function skillFields(o: { name?: string; text?: string; nameLocked?: boolean; importable?: boolean }): string {
  return `${o.nameLocked ? `<input type="hidden" name="skill" value="${escapeHtml(o.name ?? '')}">` : `<label class="f">Skill name <span class="mute">(lowercase, dashes)</span></label><input type="text" name="skill" value="${escapeHtml(o.name ?? '')}" placeholder="e.g. angular-testing">`}
${o.importable === false ? '' : `<label class="f">Or copy one from skills.sh or GitHub</label><div class="row"><input type="text" name="importUrl" placeholder="https://skills.sh/owner/repo/skill" style="flex:1"><button data-import>Fetch</button></div><input type="hidden" name="source" value="">`}
<label class="f">Skill text <span class="mute">(Markdown)</span></label><textarea name="text">${escapeHtml(o.text ?? '')}</textarea>`
}

// One editable skill: its text, and Edit / Remove.
function skillItem(agent: string, s: FileText, opts: { canEdit: boolean; projectId?: string; tag?: string }): string {
  const id = uid('skill')
  const body = { skill: s.name, baseHash: s.hash, ...(opts.projectId ? { projectId: opts.projectId } : {}) }
  const controls = opts.canEdit
    ? `<div class="row"><button data-toggle="${id}">Edit</button><button class="danger" data-post="${api(agent, 'skills/delete')}" data-body="${attr(body)}" data-confirm="Click again to remove ${escapeHtml(s.name)}">Remove</button><span class="msg"></span></div>
<form class="editor" id="${id}" hidden data-post="${api(agent, 'skills')}" data-body="${attr(body)}" data-skillbox>${skillFields({ name: s.name, text: s.text, nameLocked: true, importable: false })}<div class="row"><button type="submit" class="primary">Save skill</button><button data-toggle="${id}">Cancel</button><span class="msg"></span></div></form>`
    : ''
  return `<details><summary>${escapeHtml(s.name)}${opts.tag ? ` <span class="pill">${escapeHtml(opts.tag)}</span>` : ''}</summary>${controls}<div class="doc">${escapeHtml(s.text)}</div></details>`
}

// The "Add a skill" button and its form.
function addSkill(agent: string, opts: { canEdit: boolean; projectId?: string; label?: string }): string {
  if (!opts.canEdit) return ''
  const id = uid('add')
  return `<div class="row"><button class="primary" data-toggle="${id}">${escapeHtml(opts.label ?? 'Add a skill')}</button></div>
<form class="editor" id="${id}" hidden data-post="${api(agent, 'skills')}" data-body="${attr({ baseHash: '', ...(opts.projectId ? { projectId: opts.projectId } : {}) })}" data-skillbox>${skillFields({})}
<div class="row"><button type="submit" class="primary">Add skill</button><button data-toggle="${id}">Cancel</button><span class="msg"></span></div></form>`
}

function roleEditor(agent: string, text: string, baseHash: string, opts: { projectId?: string; label: string }): string {
  const id = uid('role')
  return `<div class="row"><button data-toggle="${id}">${escapeHtml(opts.label)}</button><span class="msg"></span></div>
<form class="editor" id="${id}" hidden data-post="${api(agent, 'role')}" data-body="${attr({ baseHash, ...(opts.projectId ? { projectId: opts.projectId } : {}) })}">
<label class="f">role.md</label><textarea name="text" style="min-height:24rem">${escapeHtml(text)}</textarea>
<div class="row"><button type="submit" class="primary">Save role</button><button data-toggle="${id}">Cancel</button><span class="msg"></span></div></form>`
}

// One project's version of an agent: its role (As Is or its own) and its skills.
export function projectAgentBlock(agent: string, p: ProjectView, global: EditView['global'], canEdit: boolean, opts: { open?: boolean; heading?: string } = {}): string {
  const o = p.override
  const globalRole = global?.role?.text ?? ''
  const role =
    o.role !== null
      ? `<p><span class="pill st-running">Own role for ${escapeHtml(p.name)}</span> replaces the global role on this project.</p>
<details><summary>role.md for ${escapeHtml(p.name)}</summary><div class="doc">${escapeHtml(o.role)}</div></details>
${canEdit ? roleEditor(agent, o.role, o.roleHash, { projectId: p.projectId, label: 'Edit the role for this project' }) + `<div class="row"><button class="danger" data-post="${api(agent, 'role/reset')}" data-body="${attr({ projectId: p.projectId, baseHash: o.roleHash })}" data-confirm="Click again to use the global role">Use the global role</button><span class="msg"></span></div>` : ''}`
      : `<p><b>Role:</b> As Is <span class="mute">(the global role)</span></p>${canEdit && global?.role ? roleEditor(agent, globalRole, '', { projectId: p.projectId, label: 'Change the role for this project' }) : ''}`
  const append = o.append !== null ? `<details><summary>Added to the role for this project (role.append.md)</summary><div class="doc">${escapeHtml(o.append)}</div></details>` : ''
  const custom = o.skills.length
    ? `<p><b>Skills for this project:</b> ${o.skills.length} of its own <span class="mute">(a skill with the same name as a global one replaces it here)</span></p>${o.skills.map((s) => skillItem(agent, s, { canEdit, projectId: p.projectId, tag: global?.skills.some((g) => g.name === s.name) ? 'replaces the global skill' : 'project only' })).join('')}`
    : '<p><b>Skills for this project:</b> As Is <span class="mute">(the global skills)</span></p>'
  const removed = o.removeSkills.length ? `<p class="mute">Global skills not used on this project: ${escapeHtml(o.removeSkills.join(', '))}</p>` : ''
  const repo = p.repoSkills.length
    ? `<details><summary>Conventions from the project's repo <span class="mute">(.agents/skills, ${p.repoSkills.length})</span></summary><p class="mute">Kept with the code and changed there; every agent on these tiers gets them.</p>${p.repoSkills.map((s) => skillBlock(s)).join('')}</details>`
    : ''
  return `<details class="sub"${opts.open ? ' open' : ''}><summary>${opts.heading ?? escapeHtml(p.name)} <span class="mute">${p.tiers.length ? `tier${p.tiers.length > 1 ? 's' : ''} ${escapeHtml(p.tiers.join(', '))}` : 'runs on every story'}</span></summary>
<div class="editor" style="border-style:solid;background:#fff">${role}${append}${custom}${removed}${addSkill(agent, { canEdit, projectId: p.projectId, label: `Add a skill for ${p.name}` })}${repo}</div></details>`
}

// Read only, from what the Agents page already knows (no federated repo details).
export const plainView = (a: AgentDetail): EditView => ({
  canEdit: false,
  global: null,
  projects: a.uses.map((u) => ({ projectId: u.projectId, name: u.project, slug: '', tiers: u.tiers, override: { role: null, roleHash: '', append: null, skills: [], removeSkills: [] }, repoSkills: u.skills })),
})

export function agentDetailHtml(product: string, a: AgentDetail, view: EditView = plainView(a)): string {
  const r = a.report
  const tok = r.tokens
  const canEdit = view.canEdit && !!view.global
  const stat = (label: string, value: string) => `<div class="stat"><span class="mute">${label}</span><b>${value}</b></div>`
  const recent = r.recent.length
    ? `<table><thead><tr><th>When</th><th>Project</th><th>Story</th><th>Step</th><th>Status</th><th>Time</th><th>Cost</th></tr></thead><tbody>${r.recent
        .map(
          (x) =>
            `<tr><td>${when(x.at)}</td><td>${escapeHtml(x.project)}</td><td>#${x.workItemId} ${escapeHtml(x.title)}</td><td><code>${escapeHtml(x.step)}</code></td><td>${statusPill(x.status)}${x.error ? `<div class="mute">${escapeHtml(x.error)}</div>` : ''}</td><td>${x.minutes === null ? '–' : `${x.minutes} min`}</td><td>${money(x.costUsd)}</td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="mute">No runs yet.</p>'
  const editNote = view.canEdit && !view.global ? `<p class="mute">${escapeHtml(view.readOnlyReason ?? 'This agent is not in the federated repo, so it can only be read here.')}</p>` : ''

  const summary = card(
    `${escapeHtml(a.name)} ${pill(a)}`,
    `<p>${escapeHtml(a.description)}</p>${badges(a)}
<table><tbody>
<tr><th>Version</th><td>v${escapeHtml(a.version)} <span class="mute">· content fingerprint <code>${escapeHtml(a.fingerprint)}</code>, changed ${when(a.updatedAt)}</span></td></tr>
<tr><th>Source</th><td>${escapeHtml(a.source)}</td></tr>
${a.role ? `<tr><th>Role</th><td>${escapeHtml(a.role)}</td></tr>` : ''}
<tr><th>Specializes in</th><td>${[...a.frameworks, ...a.traits].length ? escapeHtml([...a.frameworks, ...a.traits].join(', ')) : 'nothing: a generic agent, used when no specialist fits'}</td></tr>
${a.clonedFrom ? `<tr><th>Cloned from</th><td><a href="/agents/${encodeURIComponent(a.clonedFrom)}">${escapeHtml(a.clonedFrom)}</a></td></tr>` : ''}
${a.hiredFor ? `<tr><th>Hired for</th><td>${escapeHtml(a.hiredFor)}</td></tr>` : ''}
<tr><th>Stacks</th><td>${escapeHtml(a.stacks.join(', '))}</td></tr>
<tr><th>Model</th><td>${escapeHtml(r.models.length ? r.models.join(', ') : a.model)}</td></tr>
<tr><th>Used by</th><td>${a.uses.length ? escapeHtml(a.uses.map((u) => u.project).join(', ')) : '–'}</td></tr>
</tbody></table>${editNote}`,
  )
  const report = card(
    'Report',
    `<div class="grid">
${stat('Runs', String(r.runs))}${stat('Last 30 days', String(r.runs30d))}${stat('Stories', String(r.stories))}
${stat('Success', r.successRate === null ? '–' : `${r.successRate}%`)}${stat('Blocked / failed', `${r.blocked} / ${r.failed}`)}${stat('Running now', String(r.running))}
${stat('Total cost', money(r.costUsd))}${stat('Cost per run', money(r.avgCostUsd))}${stat('Time per run', r.avgMinutes === null ? '–' : `${r.avgMinutes} min`)}
${stat('Tokens in / out', `${fmtTokens(tok.input + tok.cacheRead + tok.cacheWrite)} / ${fmtTokens(tok.output)}`)}${stat('Last run', r.last ? when(r.last.at) : '–')}
</div>
<details class="sub"><summary>Recent runs <span class="mute">(${r.recent.length})</span></summary>${recent}</details>`,
  )
  const roleText = view.global?.role?.text ?? a.rolePrompt
  const role = card(
    'Role',
    `<p class="mute">The agent's system prompt (<code>role.md</code>), on every project that doesn't have its own. Saving raises the agent's version.</p>
${canEdit && view.global?.role ? roleEditor(a.name, view.global.role.text, view.global.role.hash, { label: 'Edit role.md' }) : ''}
<div class="doc">${escapeHtml(roleText || '(empty)')}</div>`,
  )
  const globalSkills: FileText[] = view.global?.skills ?? a.packSkills.map((s) => ({ name: s.name, text: s.text, hash: '' }))
  const skills = card(
    `Skills <span class="mute">(${globalSkills.length})</span>`,
    `<p class="mute">Given to this agent on every project. Add one by writing it, or by copying it from skills.sh or GitHub.</p>
${globalSkills.length ? globalSkills.map((s) => skillItem(a.name, s, { canEdit })).join('') : '<p class="mute">None yet. This agent gets its stack details from each project\'s skills.</p>'}
${addSkill(a.name, { canEdit, label: 'Add' })}`,
  )
  const projects = card(
    `Projects <span class="mute">(${view.projects.length})</span>`,
    view.projects.length
      ? `<p class="mute">The projects this agent is assigned to. Each can have its own role and skills for this agent; everything else is As Is (the global role and skills).</p>${view.projects.map((p) => projectAgentBlock(a.name, p, view.global, canEdit)).join('')}`
      : '<p class="mute">No project uses this agent yet.</p>',
  )
  return shell(product, `Agent: ${a.name}`, summary + report + role + skills + projects)
}

// ---- a new agent -------------------------------------------------------------------------------

export interface Template {
  name: string
  role: string | null
  frameworks: string[]
  rolePrompt: string
  skills: { name: string; text: string }[]
}

const json = (o: unknown) => JSON.stringify(o).replace(/</g, '\\u003c')

export function newAgentHtml(product: string, opts: { roles: string[]; templates: Template[]; canEdit: boolean; readOnlyReason?: string }): string {
  if (!opts.canEdit) return shell(product, 'Hire an agent', card('Hire an agent', `<p class="mute">${escapeHtml(opts.readOnlyReason ?? 'Only the owner or an admin can hire agents.')}</p>`))
  const roles = [...new Set([...opts.roles, ...opts.templates.map((t) => t.role).filter((r): r is string => !!r)])].sort()
  const body = card(
    'Hire an agent',
    `<form data-post="/api/agents/new" data-kind="new-agent">
<p class="mute">Write the agent's role and skills, or start from an existing agent and change what you need. It is committed to the federated repo and active at once; projects get it when it is assigned to them (Assign best agents, or a new project's setup).</p>
<label class="f">Start from</label><select id="start"><option value="">Nothing (blank)</option>${opts.templates.map((t) => `<option value="${escapeHtml(t.name)}">${escapeHtml(t.name)}</option>`).join('')}</select> <span class="mute">copies its role and skills into the form</span>
<div class="row" style="margin-top:.8rem">
<div><label class="f">Name</label><input type="text" name="name" placeholder="e.g. angular-frontend" required></div>
<div><label class="f">Role</label><input type="text" name="role" list="roles" placeholder="frontend" required><datalist id="roles">${roles.map((r) => `<option value="${escapeHtml(r)}">`).join('')}</datalist></div>
<div><label class="f">Frameworks <span class="mute">(comma-separated)</span></label><input type="text" name="frameworks" placeholder="angular"></div>
<div><label class="f">Traits <span class="mute">(optional)</span></label><input type="text" name="traits" placeholder="ngrx"></div>
</div>
<label class="f">Description</label><input type="text" name="description" style="width:100%" placeholder="One line: what this agent does">
<input type="hidden" name="clonedFrom" value="">
<label class="f">role.md <span class="mute">(the agent's system prompt)</span></label><textarea name="rolePrompt" style="min-height:22rem" required></textarea>
<h3>Skills</h3><div id="skills"></div>
<div class="row"><button data-addskill="skills">Add a skill</button></div>
<div class="row" style="margin-top:1rem"><button type="submit" class="primary">Hire</button><a class="button" href="/agents">Cancel</a><span class="msg"></span></div>
</form>
<template id="skill-tpl"><div class="editor" data-skillbox>${skillFields({})}<div class="row"><button data-removerow class="danger">Remove this skill</button><span class="msg"></span></div></div></template>
<script type="application/json" id="templates">${json(opts.templates)}</script>
<script>
(function () {
  var t = JSON.parse(document.getElementById('templates').textContent), f = document.querySelector('form[data-kind=new-agent]')
  document.getElementById('start').addEventListener('change', function () {
    var a = t.find(function (x) { return x.name === this.value }, this)
    var box = document.getElementById('skills'); box.innerHTML = ''
    f.querySelector('[name=clonedFrom]').value = a ? a.name : ''
    f.querySelector('[name=rolePrompt]').value = a ? a.rolePrompt : ''
    if (a && a.role) f.querySelector('[name=role]').value = a.role
    if (a) a.skills.forEach(function (s) {
      box.appendChild(document.getElementById('skill-tpl').content.cloneNode(true))
      var row = box.lastElementChild; row.querySelector('[name=skill]').value = s.name; row.querySelector('[name=text]').value = s.text
    })
  })
})()
</script>`,
  )
  return shell(product, 'Hire an agent', body)
}

// ---- one project's agents ------------------------------------------------------------------------

export interface ProjectAgent {
  agent: AgentSummary
  global: EditView['global']
  view: ProjectView
}

export function projectAgentsHtml(product: string, project: { name: string }, agents: ProjectAgent[], canEdit: boolean): string {
  const blocks = agents.map((x) =>
    card(
      `<a href="/agents/${encodeURIComponent(x.agent.name)}">${escapeHtml(x.agent.name)}</a> ${pill(x.agent)} <span class="mute">${x.view.tiers.length ? escapeHtml(x.view.tiers.join(', ')) : 'every story'}</span>`,
      `<p class="mute">${escapeHtml(x.agent.description)}</p>${badges(x.agent)}
${(x.global?.skills ?? []).length ? `<details class="sub"><summary>Global skills <span class="mute">(${x.global!.skills.length})</span></summary>${x.global!.skills.map((s) => skillBlock({ name: s.name, file: `skills/${s.name}.md`, text: s.text })).join('')}<p class="mute">Change these on the <a href="/agents/${encodeURIComponent(x.agent.name)}">agent's page</a> (every project) or add one for ${escapeHtml(project.name)} below.</p></details>` : '<p class="mute">No global skills.</p>'}
${projectAgentBlock(x.agent.name, x.view, x.global, canEdit && !!x.global, { open: true, heading: `For ${escapeHtml(project.name)}` })}`,
      { open: false },
    ),
  )
  return shell(
    product,
    `Agents: ${project.name}`,
    card(escapeHtml(project.name), `<p class="mute">The agents assigned to ${escapeHtml(project.name)}'s tiers. Open one to see its skills, or to give it a role or skills of its own on this project.</p>`) + (blocks.join('') || '<p class="mute">No agents assigned.</p>'),
  )
}
