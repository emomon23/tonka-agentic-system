import { decide, storyFacts, TAGS, type Decision } from '../orchestrator/state.js'
import { ProjectConfigError, type ProjectConfig } from '../project/config.js'
import { effectiveTriggers } from '../project/triggers.js'
import { hasTag, type Story, type Tracker } from '../tracker/types.js'
import type { ProjectRow, Registry } from './registry.js'

// The project router: which project is this story for, what state is that project in,
// and what should happen next. It never trusts the webhook payload: the work item and
// its project are re-read from the tracker with our own credentials.

export type Route =
  | { kind: 'ignore'; reason: string; workItemId: number; adoProjectId?: string }
  | { kind: 'wait'; reason: string; workItemId: number; project: ProjectRow }
  | {
      kind: 'bootstrap'
      resume: boolean
      workItemId: number
      project: ProjectRow
      repoUrl: string | null
      // Bootstrap can't start without a repo; the executor tags agent:needs-info and asks.
      needsInfo: string | null
    }
  | { kind: 'misconfigured'; reason: string; workItemId: number; project: ProjectRow }
  | { kind: 'orchestrate'; workItemId: number; project: ProjectRow; config: ProjectConfig; decision: Decision }
  // A "create the GitHub repo" story: handled without agents (src/story/createRepo.ts).
  | { kind: 'create-repo'; workItemId: number; project: ProjectRow; config: ProjectConfig }

export interface RouterDeps {
  ado: Tracker
  registry: Registry
  loadProjectConfig: (folder: string) => Promise<ProjectConfig | null>
  autobuildTag: string
  // Called with each work item's title as it is read (for the portal).
  onTitle?: (workItemId: number, title: unknown) => void
  // Triggers chosen when the project was created through the connector (JSON or null);
  // copied into the registry when the project is claimed for its bootstrap.
  pendingTriggers?: (adoProjectId: string) => string | null | undefined
  // Whether a URL is a repo on one of the configured code hosts (GitHub, ADO Repos and
  // gitlab.com are recognised anyway).
  repoHostOwns?: (url: string) => boolean
  // Intake "manual": stories begin only with agent:start (see decide).
  manualStart?: boolean
  // Team mode (src/team): workers never set projects up (bootstrap, create-repo), and
  // each side only works the stories that are its own.
  team?: {
    bootstrap: boolean
    accept: (story: string, assignee: { displayName?: string; uniqueName?: string }) => Promise<string | null>
  }
}

// Repo URLs in a story's text: GitHub, Azure DevOps Repos, and any URL the configured code
// host claims (e.g. a self-managed GitLab). Returned as the repo's web URL.
const GITHUB_REPO = /^https?:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/i
const ADO_REPO = /^https:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#\s]+)/i
const GITLAB_COM = /^https:\/\/gitlab\.com\/((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+)/i

export function normalizeRepoUrl(url: string, hostOwns?: (url: string) => boolean): string | null {
  const u = url.replace(/[).,;:'"]+$/, '')
  let m = GITHUB_REPO.exec(u)
  if (m) {
    const repo = m[2]!.replace(/\.+$/, '').replace(/\.git$/i, '')
    return repo ? `https://github.com/${m[1]}/${repo}` : null
  }
  m = ADO_REPO.exec(u)
  if (m) return `https://dev.azure.com/${m[1]}/${m[2]}/_git/${m[3]!.replace(/\.git$/i, '')}`
  const own = hostOwns?.(u)
  m = GITLAB_COM.exec(u)
  if (m || own) {
    const clean = u.replace(/\/-\/.*$/, '').replace(/[?#].*$/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
    return clean.split('/').length >= 5 ? clean : null
  }
  return null
}

export function extractRepoUrl(wi: Story, hostOwns?: (url: string) => boolean): string | null {
  const text = [wi.description, wi.acceptance, wi.title]
    .filter(Boolean)
    .join('\n')
    .replace(/&amp;/g, '&')
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
    const url = normalizeRepoUrl(m[0], hostOwns)
    if (url) return url
  }
  return null
}

// Bootstrap without a GitHub repo: the bootstrap story carries this tag (MCP create_project
// with createRepo: false). The app is built, committed and deployed from local git only.
export const NO_REPO_TAG = 'no-repo'
// A story that asks for the project's GitHub repo to be created (MCP create_repo).
export const CREATE_REPO_TAG = 'create-repo'
const CREATE_REPO_TITLE = /\bcreate\s+(?:a\s+|the\s+)?github\s+repo(?:sitory)?\b/i

export function isCreateRepoStory(wi: Story): boolean {
  return hasTag(storyFacts(wi).tags, CREATE_REPO_TAG) || CREATE_REPO_TITLE.test(wi.title)
}

const NEEDS_REPO = 'The story does not include a GitHub repo URL for this project.'

export const NOT_FOUND = 'work item not found'

export async function route(workItemId: number, deps: RouterDeps): Promise<Route> {
  const wi = await deps.ado.getStory(workItemId)
  if (!wi) return { kind: 'ignore', reason: `${NOT_FOUND} in the organization (or no access)`, workItemId }
  deps.onTitle?.(workItemId, wi.title)

  const projectName = wi.project
  if (!projectName) return { kind: 'ignore', reason: 'work item has no project', workItemId }
  const adoProject = await deps.ado.getProject(projectName)
  if (!adoProject) return { kind: 'ignore', reason: `project "${projectName}" not found in the organization`, workItemId }

  let project = deps.registry.get(adoProject.id)
  const facts = storyFacts(wi)

  if (!project && deps.team && !deps.team.bootstrap) {
    return { kind: 'ignore', reason: 'team worker: this project is not set up on the team server (yet)', workItemId, adoProjectId: adoProject.id }
  }
  if (!project) {
    // The webhook is the opt-in, but only a tagged User Story may start a bootstrap.
    // This protects against an org-wide hook firing for hand-managed projects.
    if (facts.kind !== 'story') {
      return { kind: 'ignore', reason: `unregistered project; ${facts.type || 'work item'} is not a story`, workItemId, adoProjectId: adoProject.id }
    }
    if (!hasTag(facts.tags, deps.autobuildTag)) {
      return { kind: 'ignore', reason: `unregistered project; story has no "${deps.autobuildTag}" tag`, workItemId, adoProjectId: adoProject.id }
    }
    if (hasTag(facts.tags, TAGS.stop) || hasTag(facts.tags, TAGS.needsApproval)) {
      return { kind: 'ignore', reason: 'unregistered project; story has agent:stop or agent:needs-approval', workItemId, adoProjectId: adoProject.id }
    }
    const local = hasTag(facts.tags, NO_REPO_TAG)
    const repoUrl = local ? null : extractRepoUrl(wi, deps.repoHostOwns)
    const claimed = deps.registry.claimForBootstrap({
      adoProjectId: adoProject.id,
      name: adoProject.name,
      storyId: wi.id,
      repoUrl,
      repoMode: local ? 'local' : 'github',
    })
    if (claimed) {
      const pending = deps.pendingTriggers?.(adoProject.id)
      if (pending) {
        deps.registry.update(adoProject.id, { triggers: pending })
        claimed.triggers = pending
      }
      return {
        kind: 'bootstrap',
        resume: false,
        workItemId,
        project: claimed,
        repoUrl,
        needsInfo: repoUrl || local ? null : NEEDS_REPO,
      }
    }
    // Lost a race with another event for the same project: treat it as registered.
    project = deps.registry.get(adoProject.id)
    if (!project) throw new Error(`registry claim for ${adoProject.id} failed without a row`)
  }

  if (project.status === 'bootstrapping' || project.status === 'failed') {
    if (deps.team && !deps.team.bootstrap) return { kind: 'ignore', reason: `team worker: the team server is still setting up ${project.name}`, workItemId, adoProjectId: project.ado_project_id }
    if (wi.id !== project.bootstrap_story_id) {
      return { kind: 'wait', reason: `project is ${project.status}; story #${project.bootstrap_story_id} must finish first`, workItemId, project }
    }
    if (hasTag(facts.tags, TAGS.stop)) return { kind: 'ignore', reason: 'bootstrap story has agent:stop', workItemId, adoProjectId: project.ado_project_id }
    if (hasTag(facts.tags, TAGS.needsApproval)) return { kind: 'ignore', reason: 'bootstrap story is waiting for approval', workItemId, adoProjectId: project.ado_project_id }
    const local = project.repo_mode === 'local'
    const repoUrl = local ? null : (project.repo_url ?? extractRepoUrl(wi, deps.repoHostOwns))
    return {
      kind: 'bootstrap',
      resume: true,
      workItemId,
      project,
      repoUrl,
      needsInfo: repoUrl || local ? null : NEEDS_REPO,
    }
  }

  let config: ProjectConfig | null
  try {
    config = await deps.loadProjectConfig(project.folder)
  } catch (e) {
    if (e instanceof ProjectConfigError) return { kind: 'misconfigured', reason: e.message, workItemId, project }
    throw e
  }
  if (!config) return { kind: 'misconfigured', reason: `no .agents/project.yaml in ${project.folder}`, workItemId, project }

  if (deps.team) {
    if (isCreateRepoStory(wi) && !deps.team.bootstrap) return { kind: 'ignore', reason: 'team worker: create-repo stories run on the team server', workItemId, adoProjectId: project.ado_project_id }
    const refuse = await deps.team.accept(`${project.ado_project_id}:${wi.id}`, wi.assignee ?? {})
    if (refuse) return { kind: 'ignore', reason: `team: ${refuse}`, workItemId, adoProjectId: project.ado_project_id }
  }

  // A create-repo story runs once the default trigger fires (tag + Active), whatever the
  // project's own triggers, and without agents. Finished ones (shipped, stopped, blocked)
  // fall through to "none".
  if (isCreateRepoStory(wi)) {
    const d = decide(wi, { tag: config.trigger.tag, state: config.trigger.state })
    if (d.action !== 'none') return { kind: 'create-repo', workItemId, project, config }
    return { kind: 'orchestrate', workItemId, project, config, decision: d }
  }
  const decision = decide(wi, config.trigger, effectiveTriggers(project.triggers, config.trigger), { manualStart: deps.manualStart })
  return { kind: 'orchestrate', workItemId, project, config, decision }
}
