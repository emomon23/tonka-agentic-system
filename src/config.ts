import { join } from 'node:path'
import { z } from 'zod'
import { parseStoredTriggers } from './project/triggers.js'

const bool = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes')

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),

  // Inbound: the GUID Azure DevOps sends in X-Webhook-Secret.
  WEBHOOK_SECRET: z.string().min(16, 'WEBHOOK_SECRET must be at least 16 characters'),
  // Bearer token for /status, /pause, /resume. Unset = those endpoints are disabled.
  ADMIN_TOKEN: z.string().min(16).optional(),

  // Where stories live and where code lives (src/tracker, src/githost).
  TRACKER: z.enum(['ado', 'gdrive', 'jira', 'github-issues']).default('ado'),
  CODE_HOST: z.enum(['github', 'ado-repos', 'gitlab']).default('github'),
  // Team mode (src/team): standalone = everything here (default); server = also the team
  // API, dashboard and merge lock; worker = a machine that works its user's stories.
  TEAM_ROLE: z.enum(['standalone', 'server', 'worker']).default('standalone'),
  TEAM_DATABASE_URL: z.string().optional(), // server: Postgres for team state; empty = this engine's SQLite
  TEAM_MIN_WORKER_VERSION: z.string().optional(), // server: refuse older workers (default: the server's version)
  TEAM_SERVER_URL: z.string().url().optional(), // worker
  TEAM_JOIN_CODE: z.string().optional(), // worker: first start only
  TEAM_WORKER_NAME: z.string().optional(), // worker: default the hostname
  TEAM_TRACKER_USER: z.string().optional(), // worker: the tracker user whose stories it works
  TEAM_HEARTBEAT_SEC: z.coerce.number().int().min(10).max(600).default(60),
  // The tracker account the agents write as; webhook events it caused are skipped
  // (Jira accountId, GitHub login). Azure DevOps uses ADO_AGENT_IDENTITY.
  TRACKER_AGENT_IDENTITY: z.string().optional(),

  // Jira (TRACKER=jira; also on whenever JIRA_URL is set, next to another tracker).
  JIRA_URL: z.string().url().optional(), // https://<site>.atlassian.net
  JIRA_EMAIL: z.string().optional(),
  JIRA_API_TOKEN: z.string().optional(),
  JIRA_STORY_TYPES: z
    .string()
    .default('Story')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
  JIRA_TASK_TYPE: z.string().default('Task'),
  JIRA_PROJECT_TEMPLATE: z.string().optional(),
  // GitHub Issues (TRACKER=github-issues, or next to another tracker with ENABLE_GITHUB_ISSUES).
  ENABLE_GITHUB_ISSUES: bool.default(false),
  GITHUB_ISSUES_OWNER: z.string().optional(), // default GITHUB_OWNER
  // Azure DevOps Repos (CODE_HOST=ado-repos; also on next to another host when set):
  // the ADO project that holds the repos. Uses ADO_ORG and ADO_PAT.
  ADO_REPOS_PROJECT: z.string().optional(),
  // GitLab (CODE_HOST=gitlab; also on next to another host when GITLAB_TOKEN is set).
  GITLAB_URL: z.string().url().default('https://gitlab.com'),
  GITLAB_TOKEN: z.string().optional(),
  GITLAB_NAMESPACE: z.string().optional(), // group or user new repos go under

  ADO_ORG: z.string().min(1).optional(),
  ADO_PAT: z.string().min(1).optional(),
  // uniqueName (email) of the identity the agents write as; its own changes are ignored.
  ADO_AGENT_IDENTITY: z.string().optional(),

  AUTOBUILD_TAG: z.string().min(1).default('autobuild'),
  DRY_RUN: bool.default(true),
  RECONCILE_INTERVAL_SEC: z.coerce.number().int().min(0).default(300),
  // How many stories the agents work on at once (1 = one at a time, as before).
  MAX_PARALLEL_STORIES: z.coerce.number().int().min(1).max(8).default(3),
  MAX_EVENT_ATTEMPTS: z.coerce.number().int().min(1).default(5),

  DATA_DIR: z.string().default('./data'),
  LOGS_DIR: z.string().default('./logs'),
  RUNS_DIR: z.string().default('./runs'),
  PROJECTS_DIR: z.string().default('./workspace/projects'),

  // Phase 2: live execution is limited to the projects listed here (slugs), and
  // only when DRY_RUN=false. Everything else stays a dry run.
  LIVE_PROJECTS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
  GITHUB_TOKEN: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  AGENT_MODEL: z.string().default('claude-opus-5-5'),
  PROVISION_DATABASE_URL: z.string().optional(),
  // Postgres host as the apps and agents see it on the tonkasource-db network.
  PROJECT_DB_HOST: z.string().default('postgres:5432'),
  SECRETS_DIR: z.string().default('./data/secrets'),
  TEMPLATES_DIR: z.string().default('./templates'),
  // Agent packs (agents/<name>/): the built-in folder, and the team's own folders searched
  // first (comma-separated). ROLES_DIR is the old roles/<name>.md layout, still read last.
  AGENTS_DIR: z.string().default('./agents'),
  STACKS_DIR: z.string().default('./stacks'),
  // Off: skip the stack and toolchain check before bootstrap and stories.
  TOOLCHAIN_CHECK: z.enum(['on', 'off']).default('on'),
  // Agents as their own user (src/agents/isolation.ts). auto = when the image's helper works,
  // required = refuse to start without it, off = agents run as the engine's user.
  AGENT_ISOLATION: z.enum(['auto', 'required', 'off']).default('auto'),
  EXTRA_AGENTS_DIRS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
  EXTRA_STACKS_DIRS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
  ROLES_DIR: z.string().default('./roles'),
  // The federated agents repo (src/agents/federated.ts): the global agent definitions,
  // guardrails and per-project overrides, cloned to FEDERATED_AGENTS_DIR and pulled before
  // every agent run. Unset = only the folders above.
  FEDERATED_AGENTS_REPO: z.string().optional(),
  FEDERATED_AGENTS_DIR: z.string().optional(),
  // Hiring (src/agents/hire.ts): when a new project needs a specialist that doesn't exist,
  // the recruiter agent writes one into the federated repo (active at once; the owner is
  // told). Only with a federated repo. HIRE_BUDGET_USD caps each hire.
  AGENT_HIRING: z.enum(['on', 'off']).default('on'),
  HIRE_BUDGET_USD: z.coerce.number().positive().default(2),
  PLAYBOOKS_DIR: z.string().default('./playbooks'),
  // Runbooks made or edited on the dashboard (default: DATA_DIR/runbooks); they replace a
  // built-in one with the same name.
  RUNBOOKS_DIR: z.string().optional(),
  // Apps are served at <slug>.<APPS_DOMAIN>.
  APPS_DOMAIN: z.string().min(1).default('localhost'),
  HOST_RUNNER_URL: z.string().default('http://host-runner:4000'),
  HOST_RUNNER_TOKEN: z.string().optional(),
  // Phase 5: the Claude connector at <PUBLIC_BASE_URL>/claude.
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
  // The owner's password sign-in (scripts/hash-password.ts or the installer writes it).
  // Extra hosts connector OAuth clients may redirect to (comma-separated), besides claude.ai / claude.com.
  CONNECTOR_REDIRECT_HOSTS: z.string().optional(),
  OWNER_PASSWORD_HASH: z.string().regex(/^scrypt[$][0-9]+[$][A-Za-z0-9_-]+[$][A-Za-z0-9_-]+$/).optional(),
  // Defaults for projects set up from now on (the installer writes them).
  NEW_PROJECT_MERGE: z.enum(['auto', 'pr']).optional(),
  NEW_PROJECT_STAGING: bool.default(false),
  NEW_PROJECT_TRIGGERS: z
    .string()
    .optional()
    .refine((v) => v === undefined || parseStoredTriggers(v) !== null, 'NEW_PROJECT_TRIGGERS must be triggers JSON, e.g. {"architect":{"on":"on-save"},"build":{"on":"after-architect"}}'),
  // The runbook served at /setup (site/SETUP.md) and the repo it tells people to clone.
  SITE_DIR: z.string().default('site'),
  SETUP_REPO_URL: z.string().default('https://github.com/emomon23/tonka-agentic-system.git'),
  OWNER_EMAIL: z.string().email().optional(),
  ADO_ASSIGNEE: z.string().optional(), // who new stories are assigned to (ADO uniqueName)
  // Names shown in stories, emails, pages and the connector (src/brand.ts).
  PRODUCT_NAME: z.string().min(1).default('Agentic System'),
  PRODUCT_SHORT_NAME: z.string().min(1).optional(),
  OPERATOR_NAME: z.string().min(1).optional(),
  GITHUB_OWNER: z.string().min(1).optional(), // user or org new repos are created under
  // Who the agents' commits are signed as.
  GIT_AUTHOR_NAME: z.string().min(1).default('Agentic System'),
  GIT_AUTHOR_EMAIL: z.string().email().default('agents@localhost'),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  // Google Drive story tracker (projects created with tracker: gdrive). Connect once at
  // /admin/google-drive/connect; this env var, if set, overrides the stored token.
  GOOGLE_DRIVE_REFRESH_TOKEN: z.string().optional(),
  GOOGLE_DRIVE_ROOT_FOLDER_ID: z.string().optional(), // parent folder for project folders (default: My Drive)
  GOOGLE_DRIVE_SCOPE: z.string().default('https://www.googleapis.com/auth/drive.file'),
  MS_CLIENT_ID: z.string().optional(),
  MS_CLIENT_SECRET: z.string().optional(),
  // Projects created through the connector are live without editing LIVE_PROJECTS.
  MCP_PROJECTS_LIVE: bool.default(true),
  // Intake "manual": no polling, no webhooks; a story begins only when someone says
  // "work on story N" (connector work_on_story, the dashboard, or the agent:start tag).
  MANUAL_START: bool.default(false),
  // Milestone emails (Gmail SMTP with an app password). Empty = log only.
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  NOTIFY_EMAIL_TO: z.string().optional(),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
})

export type Config = z.infer<typeof schema>

// Where agent packs are looked up, in order.
export const stackDirs = (c: Pick<Config, 'EXTRA_STACKS_DIRS' | 'STACKS_DIR'>) => [...c.EXTRA_STACKS_DIRS, c.STACKS_DIR]
export const federatedDir = (c: Pick<Config, 'FEDERATED_AGENTS_REPO' | 'FEDERATED_AGENTS_DIR' | 'DATA_DIR'>): string | null =>
  c.FEDERATED_AGENTS_REPO ? (c.FEDERATED_AGENTS_DIR ?? join(c.DATA_DIR, 'federated')) : null
export const agentDirs = (c: Pick<Config, 'EXTRA_AGENTS_DIRS' | 'AGENTS_DIR' | 'ROLES_DIR'> & Partial<Pick<Config, 'FEDERATED_AGENTS_REPO' | 'FEDERATED_AGENTS_DIR' | 'DATA_DIR'>>) => {
  const fed = c.FEDERATED_AGENTS_REPO ? federatedDir({ FEDERATED_AGENTS_REPO: c.FEDERATED_AGENTS_REPO, FEDERATED_AGENTS_DIR: c.FEDERATED_AGENTS_DIR, DATA_DIR: c.DATA_DIR ?? './data' }) : null
  return [...(fed ? [join(fed, 'agents')] : []), ...c.EXTRA_AGENTS_DIRS, c.AGENTS_DIR, c.ROLES_DIR]
}

// Settings that are required only for some choices of tracker or code host.
function missingFor(c: Config): string[] {
  const out: string[] = []
  // Azure DevOps stays reachable while TRACKER=gdrive: Drive-only installs set neither.
  const need = (ok: unknown, what: string) => void (ok ? null : out.push(what))
  if (c.TRACKER === 'ado') {
    need(c.ADO_ORG, 'ADO_ORG: required when TRACKER=ado')
    need(c.ADO_PAT, 'ADO_PAT: required when TRACKER=ado')
  }
  if (c.TRACKER === 'jira' || c.JIRA_URL) {
    need(c.JIRA_URL, 'JIRA_URL: required when TRACKER=jira')
    need(c.JIRA_EMAIL, 'JIRA_EMAIL: required for Jira')
    need(c.JIRA_API_TOKEN, 'JIRA_API_TOKEN: required for Jira')
  }
  if (c.TRACKER === 'github-issues' || c.ENABLE_GITHUB_ISSUES) {
    need(c.GITHUB_TOKEN, 'GITHUB_TOKEN: required for GitHub Issues')
    need(c.GITHUB_ISSUES_OWNER ?? c.GITHUB_OWNER, 'GITHUB_OWNER (or GITHUB_ISSUES_OWNER): required for GitHub Issues')
  }
  if (c.CODE_HOST === 'ado-repos') {
    need(c.ADO_ORG && c.ADO_PAT, 'ADO_ORG and ADO_PAT: required when CODE_HOST=ado-repos')
    need(c.ADO_REPOS_PROJECT, 'ADO_REPOS_PROJECT: required when CODE_HOST=ado-repos')
  }
  if (c.TEAM_ROLE === 'worker') {
    need(c.TEAM_SERVER_URL, 'TEAM_SERVER_URL: required when TEAM_ROLE=worker')
    need(c.TEAM_TRACKER_USER, "TEAM_TRACKER_USER: required when TEAM_ROLE=worker (the tracker user whose stories this worker works)")
  }
  if (c.CODE_HOST === 'gitlab') {
    need(c.GITLAB_TOKEN, 'GITLAB_TOKEN: required when CODE_HOST=gitlab')
    need(c.GITLAB_NAMESPACE, 'GITLAB_NAMESPACE: required when CODE_HOST=gitlab')
  }
  return out
}

export function isLive(cfg: Pick<Config, 'DRY_RUN' | 'LIVE_PROJECTS'>, slug: string): boolean {
  return !cfg.DRY_RUN && (cfg.LIVE_PROJECTS.includes('*') || cfg.LIVE_PROJECTS.includes(slug.toLowerCase()))
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings (KEY= in .env) as unset so defaults apply.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''))
  const parsed = schema.safeParse(cleaned)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')
    throw new Error(`Invalid configuration:\n${issues}`)
  }
  const missing = missingFor(parsed.data)
  if (missing.length) throw new Error(`Invalid configuration:\n${missing.map((m) => `  ${m}`).join('\n')}`)
  return parsed.data
}
