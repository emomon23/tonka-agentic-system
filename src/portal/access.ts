import { ACCESS_LABEL, ACCESS_LEVELS, type Access, type Role } from '../connector/store.js'
import { escapeHtml } from '../util/html.js'
import { card, shell } from './agents.js'

// The Access page (owner only): who can use the dashboard, for which projects, at what
// level. Saves go to /api/access/*.

export interface AccessPerson {
  email: string
  role: Role
  access: Access | null
  allProjects: boolean
  projects: { id: string; access: Access | null; projectRole: 'owner' | 'member' }[]
}

const e = escapeHtml
const attr = (o: unknown) => e(JSON.stringify(o))
const DESCRIBE: Record<Access, string> = {
  read: 'See projects, stories and reports. Change nothing.',
  write: 'Also rerun and stop stories, pause, create stories, change settings and promote to production. No deleting.',
  full: 'Everything, including deleting projects and choosing who can open a site.',
}

const levelSelect = (name: string, value: Access = 'read') =>
  `<select name="${name}">${ACCESS_LEVELS.map((l) => `<option value="${l}"${l === value ? ' selected' : ''}>${e(ACCESS_LABEL[l])}</option>`).join('')}</select>`

function personRow(p: AccessPerson, names: Map<string, string>): string {
  if (p.role === 'owner') return `<tr><td>${e(p.email)}</td><td>Owner: everything</td><td></td></tr>`
  const legacy = (a: Access | null) => e(a ? ACCESS_LABEL[a] : p.role === 'client' ? 'Client (as before)' : p.role === 'admin' ? 'Admin (as before)' : 'Member (as before)')
  const parts: string[] = []
  if (p.allProjects) {
    parts.push(
      `<div><b>Whole dashboard:</b> ${legacy(p.access)} <button data-post="/api/access/grant" data-body="${attr({ email: p.email, scope: 'all', access: null })}" data-confirm="Click again to remove whole-dashboard access" class="danger">Remove</button></div>`,
    )
  }
  for (const g of p.projects) {
    const n = names.get(g.id) ?? g.id
    parts.push(
      `<div>${e(n)}: ${legacy(g.access)}${g.projectRole === 'owner' ? ' (project owner)' : ''} <button data-post="/api/access/revoke" data-body="${attr({ email: p.email, projectId: g.id })}" data-confirm="Click again to remove ${e(n)}" class="danger">Remove</button></div>`,
    )
  }
  if (!parts.length) parts.push('<span class="msg">No projects</span>')
  return `<tr><td>${e(p.email)}${p.role !== 'member' ? ` <span class="msg">(${p.role})</span>` : ''}</td><td>${parts.join('')}<span class="msg"></span></td><td><button data-post="/api/access/remove" data-body="${attr({ email: p.email })}" data-confirm="Click again: ${e(p.email)} loses all access" class="danger">Remove person</button><span class="msg"></span></td></tr>`
}

export function accessPageHtml(product: string, people: AccessPerson[], projects: { id: string; name: string }[]): string {
  const names = new Map(projects.map((p) => [p.id, p.name]))
  const grant = card(
    'Give someone access',
    `<form data-post="/api/access/grant">
      <label class="f">Email address</label><input type="text" name="email" placeholder="name@example.com" autocomplete="off" required>
      <span class="msg">They sign in to the dashboard with this address.</span>
      <label class="f">Where</label>
      <label><input type="radio" name="scope" value="all"> The whole dashboard: every project, including new ones</label><br>
      <label><input type="radio" name="scope" value="projects" checked> Only these projects:</label>
      <div style="margin:.3rem 0 0 1.5rem">${projects.length ? projects.map((p) => `<label style="display:block"><input type="checkbox" name="projects" value="${e(p.id)}"> ${e(p.name)}</label>`).join('') : '<span class="msg">No projects yet.</span>'}</div>
      <label class="f">Access</label>${levelSelect('access')}
      <ul class="msg">${ACCESS_LEVELS.map((l) => `<li><b>${e(ACCESS_LABEL[l])}:</b> ${DESCRIBE[l]}</li>`).join('')}</ul>
      <div class="row"><button type="submit" class="primary">Give access</button><span class="msg"></span></div>
    </form>
    <p class="msg">Giving the same person access again changes their level. Only you can give or remove access, and every change is in the audit log.</p>`,
  )
  const list = card(
    `People (${people.length})`,
    `<table><thead><tr><th>Email</th><th>Access</th><th></th></tr></thead><tbody>${people.map((p) => personRow(p, names)).join('')}</tbody></table>`,
  )
  return shell(product, 'Access', grant + list)
}
