import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export type ProjectStatus = 'bootstrapping' | 'failed' | 'active'

export interface ProjectRow {
  ado_project_id: string
  name: string
  slug: string
  repo_url: string | null
  folder: string
  status: ProjectStatus
  bootstrap_story_id: number | null
  last_error: string | null
  mode: 'scaffold' | 'onboard' | null
  state: string | null
  // 'local': no GitHub repo; the app lives in local git only (until a create-repo story).
  repo_mode: RepoMode
  // JSON ProjectTriggers (src/project/triggers.ts), or null = project.yaml's trigger.
  triggers?: string | null
  // JSON [{name, url}] environment links (src/project/settings.ts), null = none.
  links?: string | null
  // Who can see the site on this machine: public (null), private or unpublished.
  visibility?: string | null
}

export type RepoMode = 'github' | 'local'

export const RESERVED_SLUGS = new Set(['www', 'agents', 'api', 'mail', 'admin', 'claude', 'traefik', 'host-runner', 'tonkasource-agents', 'tonka-agentic', 'tonkasource-apps', 'tonkasource-db'])

export function slugify(name: string): string {
  const s = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
  return s || 'project'
}

export class Registry {
  constructor(
    private readonly db: DatabaseSync,
    private readonly projectsDir: string,
  ) {}

  get(adoProjectId: string): ProjectRow | undefined {
    return this.db.prepare('SELECT * FROM projects WHERE ado_project_id = ?').get(adoProjectId) as ProjectRow | undefined
  }

  getBySlug(slug: string): ProjectRow | undefined {
    return this.db.prepare('SELECT * FROM projects WHERE slug = ?').get(slug) as ProjectRow | undefined
  }

  remove(adoProjectId: string): void {
    this.db.prepare('DELETE FROM projects WHERE ado_project_id = ?').run(adoProjectId)
  }

  list(): ProjectRow[] {
    return this.db.prepare('SELECT * FROM projects ORDER BY name').all() as unknown as ProjectRow[]
  }

  // Atomically registers an unknown project as 'bootstrapping'.
  // Returns the row if this call created it, or null if the project was already registered
  // (e.g. the "created" and "updated" events for the same story raced each other).
  claimForBootstrap(
    p: { adoProjectId: string; name: string; storyId: number | null; repoUrl: string | null; repoMode?: RepoMode },
    now = Date.now(),
  ): ProjectRow | null {
    const slug = this.uniqueSlug(slugify(p.name), p.adoProjectId)
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO projects (ado_project_id, name, slug, repo_url, repo_mode, folder, status, bootstrap_story_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'bootstrapping', ?, ?, ?)`,
      )
      .run(p.adoProjectId, p.name, slug, p.repoUrl, p.repoMode ?? 'github', join(this.projectsDir, slug), p.storyId, now, now)
    return res.changes === 1 ? (this.get(p.adoProjectId) ?? null) : null
  }

  update(adoProjectId: string, fields: Partial<Pick<ProjectRow, 'repo_url' | 'mode' | 'state' | 'repo_mode' | 'triggers' | 'links' | 'visibility'>>, now = Date.now()): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[]
    if (keys.length === 0) return
    const sets = keys.map((k) => `${k} = ?`).join(', ')
    this.db
      .prepare(`UPDATE projects SET ${sets}, updated_at = ? WHERE ado_project_id = ?`)
      .run(...keys.map((k) => fields[k] ?? null), now, adoProjectId)
  }

  setStatus(adoProjectId: string, status: ProjectStatus, lastError: string | null = null, now = Date.now()): void {
    this.db
      .prepare('UPDATE projects SET status = ?, last_error = ?, updated_at = ? WHERE ado_project_id = ?')
      .run(status, lastError, now, adoProjectId)
  }

  // Team worker: a project the team server set up, as active (workers never bootstrap).
  // Returns true when it was new here.
  adopt(p: { adoProjectId: string; name: string; slug: string; repoUrl: string | null; repoMode: RepoMode; triggers: string | null }, now = Date.now()): boolean {
    const cur = this.get(p.adoProjectId)
    if (cur) {
      this.db
        .prepare("UPDATE projects SET name = ?, repo_url = ?, repo_mode = ?, triggers = ?, status = 'active', updated_at = ? WHERE ado_project_id = ?")
        .run(p.name, p.repoUrl, p.repoMode, p.triggers, now, p.adoProjectId)
      return false
    }
    const slug = this.uniqueSlug(slugify(p.slug) || slugify(p.name), p.adoProjectId)
    this.db
      .prepare(
        `INSERT INTO projects (ado_project_id, name, slug, repo_url, repo_mode, folder, status, triggers, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(p.adoProjectId, p.name, slug, p.repoUrl, p.repoMode, join(this.projectsDir, slug), p.triggers, now, now)
    return true
  }

  private uniqueSlug(base: string, adoProjectId: string): string {
    const taken = this.db.prepare('SELECT ado_project_id FROM projects WHERE slug = ?')
    for (let i = 1; ; i++) {
      const candidate = i === 1 && !RESERVED_SLUGS.has(base) ? base : `${base}-${i}`
      const row = taken.get(candidate) as { ado_project_id: string } | undefined
      if (!row || row.ado_project_id === adoProjectId) return candidate
    }
  }
}
