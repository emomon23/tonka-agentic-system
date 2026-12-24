import { EditError, SKILL_NAME } from './edit.js'
import { SECRET } from './hire.js'

// Importing a skill someone published (skills.sh, or straight from GitHub): find its
// SKILL.md and return a copy to save as one of an agent's skills. Only GitHub is
// contacted (api.github.com and raw.githubusercontent.com), whatever the link says, so a
// link can't make the engine fetch anything else. Only SKILL.md is copied, not any other
// files in the skill's folder. The text is shown to the editor before it is saved.
//
// Accepted:
//   https://skills.sh/<owner>/<repo>/<skill>
//   https://github.com/<owner>/<repo>/tree/<ref>/<folder>   (or blob/<ref>/<folder>/SKILL.md)
//   https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>/SKILL.md
//   <owner>/<repo>@<skill>   and   <owner>/<repo>/<skill>

export interface ImportedSkill {
  name: string
  text: string
  source: string // the GitHub URL the text came from
  note?: string
}

type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> }>

const SEG = /^[A-Za-z0-9._-]+$/
const MAX = 60_000

interface Ref {
  owner: string
  repo: string
  ref?: string
  path?: string // folder or file inside the repo
  skill?: string // a skill's name, to look for
}

export function parseSkillRef(input: string): Ref {
  const s = input.trim()
  const ok = (r: Ref) => {
    for (const v of [r.owner, r.repo, r.ref, r.skill, ...(r.path ?? '').split('/').filter(Boolean)]) if (v !== undefined && (!SEG.test(v) || v === '..')) throw new EditError('That is not a skill link I can read.')
    return r
  }
  let m = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:@|\/)([A-Za-z0-9._-]+)$/.exec(s)
  if (m && !s.includes('://')) return ok({ owner: m[1]!, repo: m[2]!, skill: m[3]! })
  let url: URL
  try {
    url = new URL(s)
  } catch {
    throw new EditError('Paste a skills.sh or GitHub link to the skill, or owner/repo@skill.')
  }
  if (url.protocol !== 'https:') throw new EditError('Use an https link.')
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  const host = url.hostname.toLowerCase()
  if (host === 'skills.sh' || host === 'www.skills.sh') {
    if (parts.length < 3) throw new EditError('A skills.sh link looks like https://skills.sh/<owner>/<repo>/<skill>.')
    return ok({ owner: parts[0]!, repo: parts[1]!, skill: parts[2]! })
  }
  if (host === 'github.com' || host === 'www.github.com') {
    if (parts.length < 2) throw new EditError('Link to the skill inside the repository.')
    const [owner, repo, kind, ref, ...rest] = parts
    if (!kind) return ok({ owner: owner!, repo: repo! })
    if ((kind === 'tree' || kind === 'blob') && ref) return ok({ owner: owner!, repo: repo!, ref, path: rest.join('/') })
    throw new EditError('Link to the skill folder (…/tree/<branch>/<folder>) or its SKILL.md.')
  }
  if (host === 'raw.githubusercontent.com') {
    const [owner, repo, ref, ...rest] = parts
    if (!owner || !repo || !ref || !rest.length) throw new EditError('That raw link has no file path.')
    return ok({ owner, repo, ref, path: rest.join('/') })
  }
  throw new EditError('Only skills.sh and GitHub links can be imported.')
}

// name and description from the SKILL.md frontmatter.
export function frontmatter(text: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return {}
  const get = (k: string) => new RegExp(`^${k}:\\s*["']?(.*?)["']?\\s*$`, 'm').exec(m[1]!)?.[1]
  return { name: get('name'), description: get('description') }
}

export const skillNameOf = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'imported-skill'

export async function importSkill(input: string, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<ImportedSkill> {
  const r = parseSkillRef(input)
  const signal = AbortSignal.timeout(15_000)
  const headers = { 'user-agent': 'skill-import', accept: 'application/vnd.github+json' }
  const raw = async (ref: string, path: string) => {
    const url = `https://raw.githubusercontent.com/${r.owner}/${r.repo}/${encodeURIComponent(ref)}/${path.split('/').map(encodeURIComponent).join('/')}`
    const res = await fetchImpl(url, { headers: { 'user-agent': 'skill-import' }, signal })
    if (!res.ok) return null
    const text = await res.text()
    return { url: `https://github.com/${r.owner}/${r.repo}/blob/${ref}/${path}`, text }
  }
  let ref = r.ref
  if (!ref) {
    const res = await fetchImpl(`https://api.github.com/repos/${r.owner}/${r.repo}`, { headers, signal })
    if (res.status === 404) throw new EditError(`There is no public GitHub repository ${r.owner}/${r.repo}.`)
    if (!res.ok) throw new EditError(`GitHub did not answer (${res.status}); try again in a minute.`)
    ref = String(((await res.json()) as { default_branch?: string }).default_branch ?? 'main')
    if (!SEG.test(ref)) throw new EditError('That repository has an unusual default branch name.')
  }
  let found: { url: string; text: string } | null = null
  if (r.path !== undefined && r.path !== '') {
    found = r.path.toLowerCase().endsWith('.md') ? await raw(ref, r.path) : await raw(ref, `${r.path.replace(/\/$/, '')}/SKILL.md`)
    if (!found) throw new EditError(`No SKILL.md at ${r.owner}/${r.repo}/${r.path}.`)
  } else if (r.skill) {
    for (const p of [`skills/${r.skill}/SKILL.md`, `${r.skill}/SKILL.md`, `.agents/skills/${r.skill}/SKILL.md`, `.claude/skills/${r.skill}/SKILL.md`]) {
      found = await raw(ref, p)
      if (found) break
    }
    if (!found) {
      // The folder can be named differently from the skill: look through every SKILL.md.
      const res = await fetchImpl(`https://api.github.com/repos/${r.owner}/${r.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, { headers, signal })
      if (!res.ok) throw new EditError(`Could not list ${r.owner}/${r.repo} on GitHub (${res.status}).`)
      const tree = ((await res.json()) as { tree?: { path?: string; type?: string }[] }).tree ?? []
      const paths = tree.filter((e) => e.type === 'blob' && typeof e.path === 'string' && /(^|\/)SKILL\.md$/.test(e.path)).map((e) => e.path!).slice(0, 60)
      const want = r.skill.toLowerCase()
      const byFolder = paths.find((p) => p.split('/').slice(-2, -1)[0]?.toLowerCase() === want)
      if (byFolder) found = await raw(ref, byFolder)
      for (const p of byFolder ? [] : paths) {
        const f = await raw(ref, p)
        if (f && (frontmatter(f.text).name ?? '').toLowerCase() === want) {
          found = f
          break
        }
      }
    }
    if (!found) throw new EditError(`Could not find the skill ${r.skill} in ${r.owner}/${r.repo}.`)
  } else {
    found = await raw(ref, 'SKILL.md')
    if (!found) throw new EditError(`${r.owner}/${r.repo} has no SKILL.md at its root; link to the skill's folder.`)
  }
  if (found.text.length > MAX) throw new EditError(`That SKILL.md is over ${MAX.toLocaleString('en-US')} characters.`)
  if (!found.text.trim()) throw new EditError('That SKILL.md is empty.')
  if (SECRET.test(found.text)) throw new EditError('That SKILL.md looks like it contains a secret; it was not imported.')
  const fm = frontmatter(found.text)
  const name = skillNameOf(fm.name ?? r.skill ?? (r.path ?? '').split('/').filter((x) => x && x !== 'SKILL.md').pop() ?? r.repo)
  if (!SKILL_NAME.test(name)) throw new EditError('Could not work out a name for that skill; type one.')
  const header = `<!-- Imported from ${found.url}. Only SKILL.md was copied; the skill's other files, if any, were not. -->\n`
  return { name, text: header + found.text, source: found.url, note: fm.description ? `${fm.description}`.slice(0, 300) : undefined }
}
