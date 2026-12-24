import type { Playbook } from '../playbooks.js'
import { ROLES, type Runbook } from '../runbooks.js'
import { escapeHtml } from '../util/html.js'
import { card, shell } from './agents.js'

// The Runbooks page: the scripted conversations Claude can follow through the Tonka
// connector. Owner and admins create, edit and delete them; saves go to /api/runbooks/*.

const e = escapeHtml
const attr = (o: unknown) => e(JSON.stringify(o))
const ROLE_LABEL: Record<(typeof ROLES)[number], string> = { owner: 'Owner', admin: 'Admins', member: 'Team members', client: 'Clients' }
const SOURCE: Record<Runbook['source'], string> = { yours: 'yours', 'built-in': 'built in', edited: 'built in, edited by you' }

function fields(r: Partial<Runbook> & { roles?: string[] }, isNew: boolean): string {
  const roles = r.roles ?? ['owner', 'admin']
  return [
    isNew
      ? '<label class="f">Name</label><input type="text" name="name" placeholder="e.g. onboard-client" pattern="[a-z0-9][a-z0-9-]*" required><span class="msg">Lowercase letters, digits and dashes. Claude asks for it by this name.</span>'
      : `<input type="hidden" name="name" value="${e(r.name ?? '')}">`,
    `<label class="f">Title</label><input type="text" name="title" value="${e(r.title ?? '')}" style="width:100%" required>`,
    `<label class="f">What it does</label><input type="text" name="description" value="${e(r.description ?? '')}" style="width:100%" required><span class="msg">One sentence. Claude reads this to decide when to use it.</span>`,
    `<label class="f">Who can use it</label>${ROLES.map((x) => `<label style="margin-right:1rem"><input type="checkbox" name="roles" value="${x}"${roles.includes(x) ? ' checked' : ''}> ${ROLE_LABEL[x]}</label>`).join('')}`,
    `<label class="f">Phrases that start it (one per line)</label><textarea name="triggers" rows="3" placeholder="build a demo project">${e((r.triggers ?? []).join('\n'))}</textarea>`,
    `<label class="f">Instructions for Claude (markdown)</label><textarea name="body" rows="${isNew ? 14 : 18}" required placeholder="# Runbook: ...&#10;&#10;Ask one question at a time...">${e(r.body ?? '')}</textarea>`,
  ].join('\n')
}

function runbookCard(r: Runbook, canEdit: boolean): string {
  const head = `<p class="msg">${e(r.description)}</p><p class="msg">Name <code>${e(r.name)}</code> · ${SOURCE[r.source]} · for ${r.roles.map((x) => ROLE_LABEL[x as (typeof ROLES)[number]]).join(', ')}${r.triggers.length ? ` · starts on: ${r.triggers.map((t) => `“${e(t)}”`).join(', ')}` : ''}</p>`
  if (!canEdit) return card(e(r.title), `${head}<pre style="white-space:pre-wrap">${e(r.body)}</pre>`, { open: false })
  const del =
    r.source === 'edited'
      ? `<button data-post="/api/runbooks/delete" data-body="${attr({ name: r.name, baseHash: r.hash })}" data-confirm="Click again to undo your edits">Reset to built-in</button>`
      : `<button class="danger" data-post="/api/runbooks/delete" data-body="${attr({ name: r.name, baseHash: r.hash })}" data-confirm="Click again: Claude can no longer use ${e(r.name)}">Delete</button>`
  return card(
    `${e(r.title)} <span class="msg">(${e(r.name)})</span>`,
    `${head}<form data-post="/api/runbooks" data-body="${attr({ baseHash: r.hash })}">${fields(r, false)}
      <div class="row"><button type="submit" class="primary">Save</button>${del}<span class="msg"></span></div></form>`,
    { open: false, id: `rb-${r.name}` },
  )
}

export function runbooksPageHtml(product: string, o: { runbooks: Runbook[]; deleted: Playbook[]; canEdit: boolean }): string {
  const intro = `<p class="msg">Runbooks are scripted conversations Claude follows when you use the ${e(product)} connector. Claude lists them with <code>list_playbooks</code>, reads one with <code>get_playbook</code>, and they also appear as prompts in Claude's attach menu. Changes apply to the next request; no restart.</p>`
  const create = o.canEdit
    ? card('New runbook', `<form data-post="/api/runbooks" data-body="${attr({ baseHash: '' })}">${fields({}, true)}<div class="row"><button type="submit" class="primary">Create</button><span class="msg"></span></div></form>`, { open: false, id: 'new' })
    : ''
  const list = o.runbooks.length ? o.runbooks.map((r) => runbookCard(r, o.canEdit)).join('') : '<p class="msg">No runbooks yet.</p>'
  const deleted =
    o.canEdit && o.deleted.length
      ? card(
          'Deleted built-in runbooks',
          o.deleted.map((p) => `<div class="row">${e(p.title)} <span class="msg">(${e(p.name)})</span> <button data-post="/api/runbooks/restore" data-body="${attr({ name: p.name })}">Restore</button><span class="msg"></span></div>`).join(''),
          { open: false },
        )
      : ''
  return shell(product, 'Runbooks', intro + create + `<h2 style="margin:1.2rem 0 .4rem">Runbooks (${o.runbooks.length})</h2>` + list + deleted)
}
