import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { parsePlaybook, type Playbook } from './playbooks.js'

// Runbooks (the connector calls them playbooks): scripted conversations Claude follows
// through the Tonka connector (list_playbooks / get_playbook and MCP prompts).
// Built-in ones ship in the image (PLAYBOOKS_DIR, read-only); the owner's live in
// RUNBOOKS_DIR on the data volume. One there with the same name replaces the built-in
// (an edit), and one with `disabled: true` hides it (a deleted built-in, restorable).

export class RunbookError extends Error {}

export type RunbookSource = 'yours' | 'built-in' | 'edited'
export interface Runbook extends Playbook {
  source: RunbookSource
  hash: string
}

export const ROLES = ['owner', 'admin', 'member', 'client'] as const
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const hash = (t: string) => createHash('sha256').update(t).digest('hex').slice(0, 12)

function readDir(dir: string, onError?: (m: string) => void): Map<string, { text: string; pb: Playbook | null; disabled: boolean }> {
  const out = new Map<string, { text: string; pb: Playbook | null; disabled: boolean }>()
  if (!existsSync(dir)) return out
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) {
    const text = readFileSync(join(dir, f), 'utf8')
    const name = f.slice(0, -3)
    if (/^---\r?\n[\s\S]*?\bdisabled:\s*true\b[\s\S]*?\r?\n---/.test(text)) {
      out.set(name, { text, pb: null, disabled: true })
      continue
    }
    try {
      out.set(name, { text, pb: parsePlaybook(text, f), disabled: false })
    } catch (e) {
      onError?.((e as Error).message)
    }
  }
  return out
}

export function createRunbooks(o: { builtInDir: string; dir: string; onError?: (m: string) => void }) {
  const builtIn = () => readDir(o.builtInDir, o.onError)
  const own = () => readDir(o.dir, o.onError)

  // Everything Claude can use (deleted built-ins left out), plus the deleted built-ins.
  function list(): { runbooks: Runbook[]; deleted: Playbook[] } {
    const b = builtIn()
    const y = own()
    const runbooks: Runbook[] = []
    const deleted: Playbook[] = []
    for (const name of [...new Set([...b.keys(), ...y.keys()])].sort()) {
      const mine = y.get(name)
      const base = b.get(name)
      if (mine?.disabled) {
        if (base?.pb) deleted.push(base.pb)
        continue
      }
      const use = mine?.pb ? mine : base
      if (!use?.pb) continue
      runbooks.push({ ...use.pb, source: mine?.pb ? (base?.pb ? 'edited' : 'yours') : 'built-in', hash: hash(use.text) })
    }
    return { runbooks, deleted }
  }
  const playbooks = (): Playbook[] => list().runbooks.map(({ source: _s, hash: _h, ...p }) => p)
  const get = (name: string) => list().runbooks.find((r) => r.name === name)

  function write(name: string, text: string) {
    mkdirSync(o.dir, { recursive: true })
    const tmp = join(o.dir, `.${name}.md.tmp`)
    writeFileSync(tmp, text)
    renameSync(tmp, join(o.dir, `${name}.md`))
  }

  // Creates (baseHash '') or saves a runbook. Saving a built-in stores your version.
  function save(
    input: { name: string; title: string; description: string; roles: string[]; triggers: string[]; body: string },
    baseHash: string,
  ): { runbook: Runbook; created: boolean } {
    const name = input.name.trim().toLowerCase()
    if (!NAME.test(name)) throw new RunbookError('The name is lowercase letters, digits and dashes, e.g. onboard-client.')
    const title = input.title.trim()
    const description = input.description.trim().replace(/\s+/g, ' ')
    if (!title || title.length > 120) throw new RunbookError('Give it a title (up to 120 characters).')
    if (!description || description.length > 500) throw new RunbookError('Say in a sentence what it does (up to 500 characters); Claude uses this to choose it.')
    const roles = ROLES.filter((r) => input.roles.includes(r))
    if (!roles.length) throw new RunbookError('Choose who can use it.')
    const triggers = [...new Set(input.triggers.map((t) => t.trim()).filter(Boolean))].slice(0, 30)
    if (triggers.some((t) => t.length > 200)) throw new RunbookError('Keep each trigger phrase under 200 characters.')
    const body = input.body.replace(/\r\n/g, '\n').trim()
    if (!body) throw new RunbookError('Write the instructions Claude follows.')
    if (body.length > 100_000) throw new RunbookError('The instructions are too long (100,000 characters at most).')
    const cur = get(name)
    if (!baseHash && cur) throw new RunbookError(`There is already a runbook called ${name}. Open it to edit it.`)
    if (baseHash && (!cur || cur.hash !== baseHash)) throw new RunbookError('This runbook was changed by someone else since you opened it. Reload to see the latest version.')
    const text = `---\n${stringify({ name, title, description, roles, triggers }, { lineWidth: 0 }).trim()}\n---\n\n${body}\n`
    parsePlaybook(text, `${name}.md`) // what the connector will read
    write(name, text)
    return { runbook: get(name)!, created: !cur }
  }

  // Yours: removed. A built-in: hidden (restorable). Your edit of a built-in: back to the built-in.
  function remove(name: string, baseHash: string): 'removed' | 'hidden' | 'reset' {
    const cur = get(name)
    if (!cur) throw new RunbookError(`No runbook called ${name}.`)
    if (cur.hash !== baseHash) throw new RunbookError('This runbook was changed by someone else since you opened it. Reload to see the latest version.')
    if (cur.source === 'yours') {
      rmSync(join(o.dir, `${name}.md`), { force: true })
      return 'removed'
    }
    if (cur.source === 'edited') {
      rmSync(join(o.dir, `${name}.md`), { force: true })
      return 'reset'
    }
    write(name, `---\nname: ${name}\ndisabled: true\n---\nThe built-in runbook ${name} was deleted from the dashboard. Remove this file to restore it.\n`)
    return 'hidden'
  }

  function restore(name: string): void {
    if (!list().deleted.some((p) => p.name === name)) throw new RunbookError(`${name} is not a deleted built-in runbook.`)
    rmSync(join(o.dir, `${name}.md`), { force: true })
  }

  return { list, playbooks, get, save, remove, restore, dir: o.dir }
}
export type Runbooks = ReturnType<typeof createRunbooks>
