import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Logger } from 'pino'
import type { Git } from '../bootstrap/git.js'
import type { HostRunner } from '../hosting/client.js'
import type { ProjectConfig } from '../project/config.js'
import type { ProjectRow } from '../router/registry.js'
import { withLock } from '../util/locks.js'

// Staging and production. A project with staging (hosting.staging: true) deploys every
// merge to staging; production changes only when someone promotes a staged commit:
//  - local hosting: production is its own instance (<slug>.<domain>), built from the
//    release worktree at the promoted commit, with its own database (<id>_prod)
//  - CI hosting: promoting tags the commit release-<date>; the project's production
//    workflow runs on those tags
// Every deploy and promotion is recorded in `deployments`.

export type DeployEnv = 'staging' | 'production' | 'default'

export interface DeploymentRow {
  id: number
  project_id: string
  env: DeployEnv
  sha: string
  url: string | null
  conclusion: string
  story_id: number | null
  by: string | null
  detail: string | null
  at: number
}

export function recordDeployment(
  db: DatabaseSync,
  d: { projectId: string; env: DeployEnv; sha: string; url?: string; conclusion: string; storyId?: number; by?: string; detail?: string },
  now = Date.now(),
): void {
  db.prepare('INSERT INTO deployments (project_id, env, sha, url, conclusion, story_id, by, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    d.projectId,
    d.env,
    d.sha,
    d.url ?? null,
    d.conclusion,
    d.storyId ?? null,
    d.by ?? null,
    d.detail?.slice(0, 2000) ?? null,
    now,
  )
}

// The newest successful deploy of an environment ('tagged' counts for CI promotions).
export function latestDeployment(db: DatabaseSync, projectId: string, env: DeployEnv): DeploymentRow | undefined {
  return db
    .prepare("SELECT * FROM deployments WHERE project_id = ? AND env = ? AND conclusion IN ('success', 'tagged') ORDER BY id DESC LIMIT 1")
    .get(projectId, env) as DeploymentRow | undefined
}

export function deploymentsOf(db: DatabaseSync, projectId: string, limit = 20): DeploymentRow[] {
  return db.prepare('SELECT * FROM deployments WHERE project_id = ? ORDER BY id DESC LIMIT ?').all(projectId, limit) as unknown as DeploymentRow[]
}

export const hasStaging = (c: ProjectConfig) => (c.hosting as { staging?: boolean }).staging === true
export const stagingHost = (slug: string, domain: string) => `${slug}-staging.${domain}`

export interface PromoteDeps {
  db: DatabaseSync
  git: Git
  host?: HostRunner
  waitForHealthy?: (url: string) => Promise<boolean>
  // Creates the production database (<id>_prod, <slug>.prod.env) if it doesn't exist.
  provisionProdDb?: (slug: string) => Promise<unknown>
  secretsDir: string
  appsDomain: string
  log: Logger
  now?: () => Date
}

export interface PromoteResult {
  ok: boolean
  message: string
  sha?: string
  url?: string
}

const short = (sha: string) => sha.slice(0, 8)

export async function promote(project: ProjectRow, config: ProjectConfig, o: { sha?: string; by: string }, d: PromoteDeps): Promise<PromoteResult> {
  if (!hasStaging(config)) {
    return { ok: false, message: `${project.name} deploys every merge straight to production; it has no staging to promote from. To use staging, set staging: true under hosting in .agents/project.yaml.` }
  }
  const staged = latestDeployment(d.db, project.ado_project_id, 'staging')
  const sha = o.sha?.trim() || staged?.sha
  if (!sha) return { ok: false, message: `Nothing has been deployed to ${project.name}'s staging yet.` }
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return { ok: false, message: `"${sha}" is not a commit id.` }

  return withLock(`promote:${project.slug}`, async () => {
    const prev = latestDeployment(d.db, project.ado_project_id, 'production')
    if (prev && prev.sha.startsWith(sha)) return { ok: true, sha: prev.sha, url: prev.url ?? undefined, message: `${short(prev.sha)} is already in production.` }

    // ---- CI hosting: tag it -----------------------------------------------------------
    if (config.hosting.kind !== 'local') {
      if (!d.git.tagAndPush) return { ok: false, message: 'promoting needs git tagging, which this engine build lacks' }
      const n = (d.now?.() ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
      const tag = `release-${n}`
      try {
        await d.git.tagAndPush(project.folder, tag, sha)
      } catch (e) {
        recordDeployment(d.db, { projectId: project.ado_project_id, env: 'production', sha, conclusion: 'failure', by: o.by, detail: (e as Error).message })
        return { ok: false, sha, message: `Could not tag ${short(sha)}: ${(e as Error).message}` }
      }
      recordDeployment(d.db, { projectId: project.ado_project_id, env: 'production', sha, conclusion: 'tagged', by: o.by, detail: tag })
      return { ok: true, sha, message: `Tagged ${short(sha)} as ${tag} and pushed it. ${project.name}'s production workflow deploys it (it runs on release-* tags).` }
    }

    // ---- local hosting: build the release worktree as the production instance ----------
    if (!d.host || !d.waitForHealthy || !d.git.checkoutRelease) return { ok: false, message: 'host-runner is not configured on the agents service' }
    const url = `https://${config.hosting.kind === 'local' && config.hosting.hostname ? config.hosting.hostname : `${project.slug}.${d.appsDomain}`}`
    const release = join(`${project.folder}.worktrees`, 'release')
    const record = (conclusion: string, s: string, detail?: string) =>
      recordDeployment(d.db, { projectId: project.ado_project_id, env: 'production', sha: s, url, conclusion, by: o.by, detail })
    try {
      if (config.database && !existsSync(join(d.secretsDir, `${project.slug}.prod.env`))) {
        if (!d.provisionProdDb) return { ok: false, message: 'the production database does not exist and this server cannot create databases (PROVISION_DATABASE_URL)' }
        await d.provisionProdDb(project.slug)
        d.log.info({ project: project.name }, 'production database created')
      }
      await d.git.checkoutRelease(project.folder, release, sha)
      await d.host.deploy(project.slug, 'production')
      if (await d.waitForHealthy(`${url}/api/health`)) {
        record('success', sha, prev ? `replaced ${short(prev.sha)}` : 'first production deploy')
        return { ok: true, sha, url, message: `${short(sha)} is live in production at ${url}.` }
      }
      throw new Error(`${url}/api/health did not answer`)
    } catch (e) {
      const problem = (e as Error).message.slice(-1200)
      if (!prev) {
        record('failure', sha, problem)
        return { ok: false, sha, url, message: `Promoting ${short(sha)} failed: ${problem}. There was no earlier production version to go back to.` }
      }
      try {
        await d.git.checkoutRelease(project.folder, release, prev.sha)
        await d.host.deploy(project.slug, 'production')
        record('failure', sha, `${problem}; rolled back to ${short(prev.sha)}`)
        return { ok: false, sha, url, message: `Promoting ${short(sha)} failed: ${problem}. Production is back on ${short(prev.sha)}.` }
      } catch (e2) {
        record('failure', sha, `${problem}; rollback failed: ${(e2 as Error).message}`)
        return { ok: false, sha, url, message: `Promoting ${short(sha)} failed: ${problem}. Going back to ${short(prev.sha)} also failed: ${(e2 as Error).message.slice(-600)}` }
      }
    }
  })
}
