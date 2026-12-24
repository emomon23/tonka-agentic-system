import type { Config } from '../config.js'
import { createAdoReposHost } from './adoRepos.js'
import { combineHosts } from './combine.js'
import { createGithubHost } from './github.js'
import { createGitlabHost } from './gitlab.js'

// Where code lives (CODE_HOST), plus any other configured hosts for repos elsewhere.
export function codeHostFromConfig(cfg: Config) {
  const hosts = {
    github: cfg.CODE_HOST === 'github' || cfg.GITHUB_TOKEN ? createGithubHost({ token: cfg.GITHUB_TOKEN, owner: cfg.GITHUB_OWNER ?? '' }) : undefined,
    'ado-repos':
      cfg.ADO_REPOS_PROJECT && cfg.ADO_ORG && cfg.ADO_PAT ? createAdoReposHost({ org: cfg.ADO_ORG, project: cfg.ADO_REPOS_PROJECT, pat: cfg.ADO_PAT }) : undefined,
    gitlab: cfg.GITLAB_TOKEN && cfg.GITLAB_NAMESPACE ? createGitlabHost({ baseUrl: cfg.GITLAB_URL, token: cfg.GITLAB_TOKEN, namespace: cfg.GITLAB_NAMESPACE }) : undefined,
  }
  const primaryHost = hosts[cfg.CODE_HOST]
  if (!primaryHost) throw new Error(`CODE_HOST=${cfg.CODE_HOST} is not configured`)
  return combineHosts(
    primaryHost,
    Object.values(hosts).filter((h): h is NonNullable<typeof h> => !!h && h !== primaryHost),
  )
}
