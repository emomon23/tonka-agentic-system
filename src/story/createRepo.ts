import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from 'pino'
import { changeTags, type Tracker } from '../tracker/types.js'
import { escapeHtml } from '../util/html.js'
import type { Git } from '../bootstrap/git.js'
import { TAGS } from '../orchestrator/state.js'
import type { Route } from '../router/index.js'
import type { Registry } from '../router/registry.js'
import { brand } from '../brand.js'

// A "create the GitHub repo" story, handled without agents:
// - the project already has a GitHub repo that exists: the story is closed as done;
// - otherwise the repo is created (or an existing empty one with the project's name is
//   used), the local history is pushed to it, origin is switched to GitHub, the repo URL
//   is written to .agents/project.yaml, and the project leaves local-only mode.

export interface CreateRepoDeps {
  ado: Tracker
  registry: Registry
  git: Git
  log: Logger
  // `gh repo view`: does this GitHub repo exist (and can we see it)?
  repoExists: (url: string) => Promise<boolean>
  // `gh repo create <owner>/<name>`; returns the https URL.
  createRepo: (name: string, description: string) => Promise<string>
  // The URL createRepo would use for this name (to adopt an existing repo of that name).
  repoUrlFor: (name: string) => string
}

export async function runCreateRepo(route: Extract<Route, { kind: 'create-repo' }>, deps: CreateRepoDeps): Promise<string> {
  const { ado, registry, git } = deps
  const { project, workItemId: id } = route
  const projectName = route.config.tracker.project
  const close = async (html: string) => {
    await ado.comment(projectName, id, `<p><b>${brand.product}</b>: ${html}</p>`)
    await changeTags(ado, id, [TAGS.shipped], [TAGS.needsInfo, TAGS.blocked])
    await ado.update(id, { state: 'resolved' }).catch((e) =>
      deps.log.warn({ err: (e as Error).message, workItemId: id }, 'could not set the story to Resolved'),
    )
  }

  const existing = project.repo_mode !== 'local' ? (project.repo_url ?? route.config.repo ?? null) : null
  if (existing && (await deps.repoExists(existing))) {
    await close(`${escapeHtml(project.name)} already has a GitHub repo: <a href="${escapeHtml(existing)}">${escapeHtml(existing)}</a>. Nothing to do.`)
    return `create-repo #${id}: repo already exists (${existing}); story closed`
  }

  try {
    const dir = project.folder
    const branch = route.config.defaultBranch
    const candidate = deps.repoUrlFor(project.slug)
    const url = (await deps.repoExists(candidate))
      ? candidate
      : await deps.createRepo(project.slug, `${project.name} (built by ${brand.product})`)

    // Move the history: everything merged so far is on the local origin's default branch.
    const localOrigin = await git.originUrl(dir)
    if (localOrigin && localOrigin !== url) {
      await git.fetch(dir)
      await git.pushTo(dir, url, branch, `refs/remotes/origin/${branch}`)
    } else {
      await git.pushTo(dir, url, branch)
    }
    await git.setOrigin(dir, url)
    await git.fetch(dir)

    // Record the repo in the project config, on the default branch.
    const yamlFile = join(dir, '.agents', 'project.yaml')
    const yaml = await readFile(yamlFile, 'utf8').catch(() => null)
    if (yaml !== null) {
      const next = /^repo:.*$/m.test(yaml) ? yaml.replace(/^repo:.*$/m, `repo: ${url}`) : `${yaml.trimEnd()}\nrepo: ${url}\n`
      if (next !== yaml) {
        await writeFile(yamlFile, next)
        if (await git.commitAll(dir, `Record the GitHub repo (story #${id})`)) await git.push(dir, branch)
      }
    }

    registry.update(project.ado_project_id, { repo_url: url, repo_mode: 'github' })
    await close(
      `created the GitHub repo <a href="${escapeHtml(url)}">${escapeHtml(url)}</a> and pushed ${escapeHtml(project.name)}'s history (${escapeHtml(branch)}). ` +
        'From now on stories push and merge there.',
    )
    return `create-repo #${id}: ${url} created and pushed; story closed`
  } catch (e) {
    const msg = (e as Error).message
    deps.log.error({ err: msg, workItemId: id }, 'create-repo failed')
    await changeTags(ado, id, [TAGS.blocked])
    await ado.comment(projectName, id, `<p><b>${brand.product}</b>: could not create the GitHub repo: <code>${escapeHtml(msg.slice(0, 1500))}</code>. Remove agent:blocked to retry.</p>`)
    return `create-repo #${id} blocked: ${msg}`
  }
}
