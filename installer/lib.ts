// The installer's logic, kept free of prompts and processes so it can be tested.
// agentic.ts asks the questions and runs things; this file decides what they mean.
import { randomBytes } from 'node:crypto'

export const ROLES = ['standalone', 'server', 'worker'] as const
export const TRACKERS = ['ado', 'jira', 'github-issues', 'gdrive'] as const
export const CODE_HOSTS = ['github', 'ado-repos', 'gitlab'] as const
export const TUNNELS = ['cloudflared', 'ngrok', 'none'] as const
export const INTAKES = ['webhooks', 'polling', 'manual'] as const
export const ARCHITECT = ['on-active', 'on-save', 'on-assignment'] as const
export const BUILD = ['after-architect', 'on-active'] as const
export const MERGES = ['pr', 'auto'] as const
export const DEPLOYS = ['staging', 'none'] as const
export const STACKS = ['node', 'python', 'dotnet', 'java', 'go', 'ruby', 'php'] as const

// Every non-secret answer. Written to agentic.yaml; secrets only ever go to .env.
export interface Answers {
  role: (typeof ROLES)[number]
  tracker: (typeof TRACKERS)[number]
  codeHost: (typeof CODE_HOSTS)[number]
  ownerEmail?: string
  // What the owner calls their system: "BCBC" makes it the "BCBC Tonka Agentic System".
  systemName?: string
  publicUrl?: string // https://agents.example.com (standalone/server)
  appsDomain?: string // apps.example.com: <slug>.<appsDomain> for apps hosted here
  projectsDir?: string // unused since 0.6.3: project clones live in the tonka-projects Docker volume
  // tracker details
  adoOrg?: string
  jiraUrl?: string
  jiraEmail?: string
  // code host details
  githubOwner?: string
  gitlabUrl?: string
  gitlabNamespace?: string
  adoReposProject?: string
  // how work arrives and what happens to it
  tunnel: (typeof TUNNELS)[number]
  intake: (typeof INTAKES)[number]
  architect: (typeof ARCHITECT)[number]
  assignee?: string
  build: (typeof BUILD)[number]
  merge: (typeof MERGES)[number]
  deploy: (typeof DEPLOYS)[number]
  stacks: string[]
  budgetUsd: number
  // Existing tracker projects (slugs) the agents may work on. Projects created through the
  // Claude connector are always allowed; '*' = every project (not recommended).
  liveProjects?: string[]
  // team worker
  teamServerUrl?: string
  workerName?: string
  trackerUser?: string
}

export const DEFAULTS: Answers = {
  role: 'standalone',
  tracker: 'ado',
  codeHost: 'github',
  tunnel: 'cloudflared',
  intake: 'polling',
  architect: 'on-active',
  build: 'after-architect',
  merge: 'pr',
  deploy: 'staging',
  stacks: ['node'],
  budgetUsd: 20,
}

// ---- the questions, in order --------------------------------------------------------------
export interface Question {
  key: keyof Answers
  flag: string
  text: string
  choices?: readonly string[]
  when?: (a: Partial<Answers>) => boolean
  required?: boolean
  list?: boolean
  number?: boolean
}

const notWorker = (a: Partial<Answers>) => a.role !== 'worker'
export const QUESTIONS: Question[] = [
  { key: 'role', flag: 'role', text: 'What is this machine? standalone = everything here; server = a team server; worker = a laptop that joins a team server', choices: ROLES },
  { key: 'teamServerUrl', flag: 'team-server', text: 'Team server URL (https://...)', when: (a) => a.role === 'worker', required: true },
  { key: 'workerName', flag: 'worker-name', text: "This worker's name (shown on the team page)", when: (a) => a.role === 'worker' },
  { key: 'systemName', flag: 'system-name', text: 'What do you want to call your system? For example BCBC, which makes it the "BCBC Tonka Agentic System" (empty = Tonka Agentic System)', when: notWorker },
  { key: 'tracker', flag: 'tracker', text: 'Where are the stories? ado = Azure DevOps, jira, github-issues, gdrive = Google Drive', choices: TRACKERS },
  { key: 'adoOrg', flag: 'ado-org', text: 'Azure DevOps organization (the name in dev.azure.com/<org>)', when: (a) => a.tracker === 'ado' || a.codeHost === 'ado-repos', required: true },
  { key: 'jiraUrl', flag: 'jira-url', text: 'Jira site URL (https://<site>.atlassian.net)', when: (a) => a.tracker === 'jira', required: true },
  { key: 'jiraEmail', flag: 'jira-email', text: 'Jira account email (the one the API token belongs to)', when: (a) => a.tracker === 'jira', required: true },
  { key: 'trackerUser', flag: 'tracker-user', text: 'Your name or email in the tracker (this worker takes only stories assigned to it)', when: (a) => a.role === 'worker', required: true },
  { key: 'codeHost', flag: 'code-host', text: 'Where does the code live? github, ado-repos = Azure DevOps Repos, gitlab', choices: CODE_HOSTS },
  { key: 'githubOwner', flag: 'github-owner', text: 'GitHub user or organization for new repos', when: (a) => a.codeHost === 'github' || a.tracker === 'github-issues', required: true },
  { key: 'gitlabUrl', flag: 'gitlab-url', text: 'GitLab URL', when: (a) => a.codeHost === 'gitlab' },
  { key: 'gitlabNamespace', flag: 'gitlab-namespace', text: 'GitLab group or user for new repos', when: (a) => a.codeHost === 'gitlab', required: true },
  { key: 'adoReposProject', flag: 'ado-repos-project', text: 'Azure DevOps project that holds the repos', when: (a) => a.codeHost === 'ado-repos', required: true },
  { key: 'ownerEmail', flag: 'owner-email', text: "Owner's email (signs in to the dashboard and the Claude connector)", when: notWorker, required: true },
  { key: 'publicUrl', flag: 'public-url', text: 'Public URL of this server (https://agents.example.com); empty if nothing outside reaches it', when: notWorker },
  { key: 'appsDomain', flag: 'apps-domain', text: 'Domain for apps hosted here (each app at <slug>.<domain>)', when: notWorker },
  { key: 'tunnel', flag: 'tunnel', text: 'How does the internet reach this server? cloudflared, ngrok, none (your own domain/proxy, or polling only)', choices: TUNNELS, when: notWorker },
  { key: 'intake', flag: 'intake', text: 'How does work arrive? webhooks (the tracker calls in; needs a public URL), polling (checks every 60s, works anywhere), or manual (no webhooks, no polling: a story starts when you tell Claude "work on story N")', choices: INTAKES, when: notWorker },
  { key: 'architect', flag: 'architect', text: 'What starts the architect? on-active, on-save, on-assignment', choices: ARCHITECT },
  { key: 'assignee', flag: 'assignee', text: 'Only stories assigned to (name or email; empty = anyone)', when: (a) => a.architect === 'on-assignment' },
  { key: 'build', flag: 'build', text: 'What starts the developers? after-architect, on-active', choices: BUILD },
  { key: 'merge', flag: 'merge', text: "When a story's work is done: pr = open a pull request, auto = merge to main", choices: MERGES },
  { key: 'deploy', flag: 'deploy', text: 'When main changes: staging = deploy to staging (promote to production by hand), none', choices: DEPLOYS },
  { key: 'stacks', flag: 'stacks', text: `Tech stacks your projects use, comma-separated (${STACKS.join(', ')}, or others)`, list: true },
  { key: 'budgetUsd', flag: 'budget', text: 'Spending limit per story, in USD', number: true },
  { key: 'liveProjects', flag: 'live-projects', text: 'Existing projects the agents may work on (comma-separated project slugs; empty = only projects you create through Claude; * = all)', list: true, when: notWorker },
]

export const applicable = (a: Partial<Answers>) => QUESTIONS.filter((q) => !q.when || q.when(a))

// Turns one typed or flagged value into an answer; throws with a readable message.
export function parseAnswer(q: Question, raw: string): Answers[keyof Answers] | undefined {
  const v = raw.trim()
  if (!v) {
    if (q.required) throw new Error(`${q.flag} is required`)
    return undefined
  }
  if (q.choices && !q.choices.includes(v)) throw new Error(`${q.flag} must be one of: ${q.choices.join(', ')}`)
  if (q.number) {
    const n = Number(v)
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${q.flag} must be a positive number`)
    return n
  }
  if (q.list) return v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  if (/url$/i.test(q.key) && !/^https?:\/\/[^\s]+$/.test(v)) throw new Error(`${q.flag} must be a URL starting with https://`)
  if (q.key === 'systemName') {
    const name = v.replace(/\s*(tonka\s+)?agentic\s+system\s*$/i, '').trim()
    if (!name) return undefined
    if (!/^[\p{L}\p{N}][\p{L}\p{N} .&'-]{0,39}$/u.test(name)) throw new Error(`${q.flag}: up to 40 letters, digits, spaces and . & ' -`)
    return name
  }
  if (q.key === 'ownerEmail' || q.key === 'jiraEmail') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error(`${q.flag} must be an email address`)
  }
  return v.replace(/\/+$/, '')
}

// ---- the Claude Code skill ----------------------------------------------------------------
// Installed on the machine (and on any machine that should drive this system) so that
// "work on story N", "execute story N", ... make Claude use the system's work_on_story tool
// instead of writing the code itself.
export const SKILL_NAME = 'tonka-agentic-stories'

export function skillFor(title: string, connectorUrl: string): string {
  return `---
name: ${SKILL_NAME}
description: Use when the user says "work on story N", "workon story N", "execute story N", "start story N" or "continue developing story N" (N a story number like 1234 or a key like MEATA-1). Those stories are built by the ${title}, not by you - send them to it with its connector's work_on_story tool.
---

# Stories are built by the ${title}

When the user says **work on story N**, **workon story N**, **execute story N**, **start story N** or **continue developing story N**:

1. Call the \`work_on_story\` tool of the ${title} connector with \`story\` = N (a number like \`1234\`, or a key like \`MEATA-1\`), and \`project\` if the user named one.
   It sends the story to the system's orchestrator, which routes it to the architect agent, or to the developer agents if the story is already planned. It also clears \`agent:stop\`, \`agent:blocked\` and \`agent:needs-info\`, so a stuck story continues.
2. Tell the user what it answered, in a sentence or two.
3. **Don't write the story's code yourself**, don't create branches for it, and don't run its tests. The agents do that.
4. For progress, use \`get_story\` or \`project_status\` (same connector), or the dashboard.

If the connector's tools aren't available, it isn't connected in this Claude. Tell the user, and give them this to run:

\`\`\`
claude mcp add --transport http agentic ${connectorUrl}
\`\`\`

Then \`/mcp\` to sign in. If the story is waiting for answers (\`agent:needs-info\`), add them first with \`answer_story\`, then call \`work_on_story\` again.
`
}

// ---- moving pre-0.6.3 folders into Docker volumes ---------------------------------------
// Since 0.6.3 the engine's data, logs, run transcripts and project clones live in Docker
// volumes (file permissions are enforced there, even on Docker Desktop). An install from before
// keeps them in folders next to agentic.yaml, and in PROJECTS_HOST_DIR: setup moves them in.
export interface FolderMove {
  from: string // absolute folder
  volume: string
  what: string
}

export function folderMoves(
  dir: string,
  existingEnv: Record<string, string>,
  has: (path: string) => boolean, // the path exists (and, for folders, is not empty)
  join: (...p: string[]) => string,
): FolderMove[] {
  // Only an install whose engine database is still in ./data.
  if (!has(join(dir, 'data', 'agents.sqlite'))) return []
  const out: FolderMove[] = [{ from: join(dir, 'data'), volume: 'tonka-agents-data', what: "the engine's data" }]
  if (has(join(dir, 'logs'))) out.push({ from: join(dir, 'logs'), volume: 'tonka-agents-logs', what: 'logs' })
  if (has(join(dir, 'runs'))) out.push({ from: join(dir, 'runs'), volume: 'tonka-agents-runs', what: 'run transcripts' })
  const projects = existingEnv.PROJECTS_HOST_DIR?.trim()
  if (projects && has(projects)) out.push({ from: projects, volume: 'tonka-projects', what: 'project clones' })
  return out
}

// ---- flags --------------------------------------------------------------------------------
export interface Parsed {
  command: string
  flags: Record<string, string>
  bools: Set<string>
}

const BOOL_FLAGS = new Set(['yes', 'reconfigure', 'no-start', 'help', 'keep-secrets', 'web', 'no-web', 'adopt', 'write'])

export function parseArgs(argv: string[]): Parsed {
  const first = argv[0]
  const [command = 'help', ...rest] = first === '--help' || first === '-h' ? ['help', ...argv.slice(1)] : argv
  const flags: Record<string, string> = {}
  const bools = new Set<string>()
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (!a.startsWith('--')) throw new Error(`unexpected argument "${a}"`)
    const [k, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined]
    if (BOOL_FLAGS.has(k)) {
      bools.add(k)
      continue
    }
    const v = inline ?? rest[++i]
    if (v === undefined) throw new Error(`--${k} needs a value`)
    flags[k] = v
  }
  const known = new Set([...QUESTIONS.map((q) => q.flag), 'dir', 'secrets'])
  for (const k of Object.keys(flags)) if (!known.has(k)) throw new Error(`unknown flag --${k}`)
  return { command, flags, bools }
}

// ---- secrets ------------------------------------------------------------------------------
export interface SecretSpec {
  name: string // .env name
  label: string
  page: string // where to make it
  scopes: string
  optional?: boolean
}

export function secretsFor(a: Answers): SecretSpec[] {
  const out: SecretSpec[] = []
  if (a.tracker === 'ado' || a.codeHost === 'ado-repos') {
    out.push({
      name: 'ADO_PAT',
      label: 'Azure DevOps personal access token',
      page: `https://dev.azure.com/${a.adoOrg ?? '<org>'}/_usersSettings/tokens`,
      scopes: `Organization: ${a.adoOrg ?? 'yours'} only (not "All accessible organizations"). Scopes: Work Items (Read, write & manage), Project and Team (Read)${a.codeHost === 'ado-repos' ? ', Code (Read, write & manage)' : ''}. Note the expiry date.`,
    })
  }
  if (a.tracker === 'jira') {
    out.push({ name: 'JIRA_API_TOKEN', label: 'Jira API token', page: 'https://id.atlassian.com/manage-profile/security/api-tokens', scopes: `Create an API token for ${a.jiraEmail ?? 'your account'}. Note the expiry date.` })
  }
  if (a.codeHost === 'github' || a.tracker === 'github-issues') {
    out.push({
      name: 'GITHUB_TOKEN',
      label: 'GitHub token',
      page: 'https://github.com/settings/personal-access-tokens/new',
      scopes: `Use a GitHub account or organization just for the agents' repos (${a.githubOwner ?? 'the owner above'}), never one that holds anything else. Fine-grained token, resource owner ${a.githubOwner ?? 'that account'}, Repository access: All repositories ("Only select repositories" can't push to the repos the agents create). Permissions, read and write: Contents, Pull requests, Workflows${a.tracker === 'github-issues' ? ', Issues' : ''}, Administration (creates the repos). The installer does not reuse \`gh auth token\` unless AGENTIC_USE_GH_TOKEN=1.`,
    })
  }
  if (a.codeHost === 'gitlab') {
    out.push({ name: 'GITLAB_TOKEN', label: 'GitLab personal access token', page: `${a.gitlabUrl ?? 'https://gitlab.com'}/-/user_settings/personal_access_tokens`, scopes: 'Scopes: api, write_repository. Note the expiry date.' })
  }
  out.push({ name: 'ANTHROPIC_API_KEY', label: 'Anthropic API key (your own or your team\'s; any valid key works)', page: 'https://console.anthropic.com/settings/keys', scopes: 'It is checked with Anthropic right away. Set a spend limit in the console too.' })
  if (a.role === 'worker') out.push({ name: 'TEAM_JOIN_CODE', label: 'Team join code', page: `${a.teamServerUrl ?? 'the team server'}/team`, scopes: 'An admin makes one on the team page (Team > Add worker).' })
  if (a.role !== 'worker' && a.tunnel === 'cloudflared') {
    out.push({ name: 'TUNNEL_TOKEN', label: 'Cloudflare tunnel token', page: 'https://one.dash.cloudflare.com/ > Networks > Tunnels > Create', scopes: 'Create a tunnel, copy its token, and route the public hostname to http://agents:3000 and *.<apps domain> to http://traefik:80.', optional: true })
  }
  if (a.role !== 'worker' && a.tunnel === 'ngrok') {
    out.push({ name: 'NGROK_AUTHTOKEN', label: 'ngrok authtoken', page: 'https://dashboard.ngrok.com/get-started/your-authtoken', scopes: 'Your authtoken; a reserved domain makes the public URL stable.', optional: true })
  }
  if (a.role !== 'worker') {
    out.push({ name: 'OWNER_PASSWORD', label: 'Owner password for the dashboard and connector (12+ characters; stored only as a hash)', page: '', scopes: 'Leave empty to sign in with Google or Microsoft instead.', optional: true })
  }
  return out
}

// Checks one secret against its service right away. fetchImpl is injectable for tests.
export async function testSecret(name: string, value: string, a: Answers, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; detail: string }> {
  const get = async (url: string, headers: Record<string, string>) => {
    try {
      const r = await fetchImpl(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15_000) })
      return { status: r.status, body: r.ok ? ((await r.json().catch(() => ({}))) as Record<string, unknown>) : {} }
    } catch (e) {
      return { status: 0, body: { error: (e as Error).message } }
    }
  }
  const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`
  const verdict = (status: number, okDetail: string) =>
    status >= 200 && status < 300
      ? { ok: true, detail: okDetail }
      : { ok: false, detail: status === 0 ? 'could not reach the service' : status === 401 || status === 403 ? `refused (${status}): wrong token or missing scopes` : `unexpected answer (${status})` }
  switch (name) {
    case 'ADO_PAT': {
      const r = await get(`https://dev.azure.com/${encodeURIComponent(a.adoOrg ?? '')}/_apis/projects?api-version=7.1&$top=100`, { Authorization: basic('', value) })
      return verdict(r.status, `sees ${(r.body.count as number | undefined) ?? '?'} project(s) in ${a.adoOrg}`)
    }
    case 'JIRA_API_TOKEN': {
      const r = await get(`${a.jiraUrl}/rest/api/3/myself`, { Authorization: basic(a.jiraEmail ?? '', value) })
      return verdict(r.status, `signed in as ${(r.body.displayName as string | undefined) ?? a.jiraEmail}`)
    }
    case 'GITHUB_TOKEN': {
      const h = { Authorization: `Bearer ${value}`, 'X-GitHub-Api-Version': '2022-11-28' }
      const r = await get('https://api.github.com/user', h)
      const login = (r.body.login as string | undefined) ?? '?'
      if (r.status !== 200 || !a.githubOwner || a.githubOwner.toLowerCase() === login.toLowerCase()) return verdict(r.status, `signed in as ${login}`)
      // Repos go under another owner (an organization): check the token can see it.
      const o = await get(`https://api.github.com/users/${encodeURIComponent(a.githubOwner)}`, h)
      return o.status === 200 ? verdict(200, `signed in as ${login}; can see ${a.githubOwner}`) : { ok: false, detail: `signed in as ${login}, but ${a.githubOwner} was not found (HTTP ${o.status})` }
    }
    case 'GITLAB_TOKEN': {
      const r = await get(`${a.gitlabUrl ?? 'https://gitlab.com'}/api/v4/user`, { 'PRIVATE-TOKEN': value })
      return verdict(r.status, `signed in as ${(r.body.username as string | undefined) ?? '?'}`)
    }
    case 'ANTHROPIC_API_KEY': {
      const r = await get('https://api.anthropic.com/v1/models?limit=1', { 'x-api-key': value, 'anthropic-version': '2023-06-01' })
      return verdict(r.status, 'key accepted')
    }
    case 'OWNER_PASSWORD':
      return value.length >= 12 ? { ok: true, detail: 'long enough' } : { ok: false, detail: 'use at least 12 characters' }
    default:
      return { ok: true, detail: 'not tested here (checked when the containers start)' }
  }
}

// ---- what gets written ----------------------------------------------------------------------
const TRIGGER_JSON = (a: Answers) =>
  JSON.stringify({ architect: { on: a.architect, ...(a.architect === 'on-assignment' && a.assignee ? { assignee: a.assignee } : {}) }, build: { on: a.build } })

// "BCBC Tonka Agentic System", or "Tonka Agentic System" without a name.
export const systemTitle = (a: Partial<Answers>) => (a.systemName ? `${a.systemName} Tonka Agentic System` : 'Tonka Agentic System')

// The .env values for these answers (non-secret settings plus the secrets given).
// Generated secrets (webhook, admin, host-runner tokens) are made once and kept on reconfigure.
export function envFor(a: Answers, secrets: Record<string, string>, existing: Record<string, string> = {}): Record<string, string> {
  const gen = (k: string) => existing[k] || randomBytes(24).toString('base64url')
  const e: Record<string, string> = {
    TEAM_ROLE: a.role,
    TRACKER: a.tracker === 'github-issues' ? 'github-issues' : a.tracker,
    CODE_HOST: a.codeHost,
    WEBHOOK_SECRET: gen('WEBHOOK_SECRET'),
    ADMIN_TOKEN: gen('ADMIN_TOKEN'),
    HOST_RUNNER_TOKEN: gen('HOST_RUNNER_TOKEN'),
    RECONCILE_INTERVAL_SEC: a.role === 'worker' || a.intake === 'polling' ? '60' : a.intake === 'manual' ? '0' : '300',
    MANUAL_START: a.role !== 'worker' && a.intake === 'manual' ? 'true' : 'false',
    NEW_PROJECT_MERGE: a.merge,
    NEW_PROJECT_STAGING: a.deploy === 'staging' ? 'true' : 'false',
    NEW_PROJECT_TRIGGERS: TRIGGER_JSON(a),
    DRY_RUN: 'false',
    // Nothing is live by default: only the projects named here, plus those created through
    // the Claude connector (MCP_PROJECTS_LIVE).
    LIVE_PROJECTS: (a.liveProjects ?? []).join(','),
    COMPOSE_PROFILES: a.role !== 'worker' && a.tunnel !== 'none' ? a.tunnel : '',
    // Cloudflare's client-IP header is trustworthy only behind the Cloudflare tunnel.
    TRUST_CF_HEADER: a.role !== 'worker' && a.tunnel === 'cloudflared' ? '1' : '0',
  }
  if (a.role !== 'worker') {
    // The name the dashboard, emails, stories and Claude's tools use (src/brand.ts).
    e.PRODUCT_NAME = systemTitle(a)
    if (a.systemName) e.PRODUCT_SHORT_NAME = e.OPERATOR_NAME = a.systemName
  }
  if (a.ownerEmail) e.OWNER_EMAIL = e.ADO_ASSIGNEE = a.ownerEmail
  if (a.publicUrl) e.PUBLIC_BASE_URL = a.publicUrl
  if (a.publicUrl && a.tunnel === 'ngrok') e.NGROK_DOMAIN = new URL(a.publicUrl).host
  if (a.appsDomain) e.APPS_DOMAIN = a.appsDomain
  if (a.adoOrg) e.ADO_ORG = a.adoOrg
  if (a.jiraUrl) e.JIRA_URL = a.jiraUrl
  if (a.jiraEmail) e.JIRA_EMAIL = a.jiraEmail
  if (a.githubOwner) e.GITHUB_OWNER = a.githubOwner
  if (a.tracker === 'github-issues') {
    e.ENABLE_GITHUB_ISSUES = 'true'
    e.GITHUB_ISSUES_OWNER = a.githubOwner ?? ''
  }
  if (a.gitlabUrl) e.GITLAB_URL = a.gitlabUrl
  if (a.gitlabNamespace) e.GITLAB_NAMESPACE = a.gitlabNamespace
  if (a.adoReposProject) e.ADO_REPOS_PROJECT = a.adoReposProject
  if (a.role === 'worker') {
    e.TEAM_SERVER_URL = a.teamServerUrl ?? ''
    if (a.workerName) e.TEAM_WORKER_NAME = a.workerName
    if (a.trackerUser) e.TEAM_TRACKER_USER = a.trackerUser
  }
  for (const [k, v] of Object.entries(secrets)) if (v && k !== 'OWNER_PASSWORD') e[k] = v
  return e
}

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line)
    if (!m) continue
    let v = m[2]!.trim()
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1)
    out[m[1]!] = v
  }
  return out
}

// Updates an existing .env in place: changed keys are rewritten where they are, new keys
// are appended under a marker, comments and unrelated keys stay as they were.
export function mergeEnv(text: string, updates: Record<string, string>): string {
  const left = new Map(Object.entries(updates))
  const quote = (v: string) => (/^[A-Za-z0-9_./:@,+=-]*$/.test(v) ? v : `'${v.replace(/'/g, '')}'`)
  const lines = text.split(/\r?\n/).map((line) => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)
    if (!m || !left.has(m[1]!)) return line
    const v = left.get(m[1]!)!
    left.delete(m[1]!)
    return `${m[1]}=${quote(v)}`
  })
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  if (left.size) {
    lines.push('', '# Written by agentic setup')
    for (const [k, v] of left) lines.push(`${k}=${quote(v)}`)
  }
  return lines.join('\n') + '\n'
}

export function yamlFor(a: Answers): string {
  const lines = ['# agentic setup answers (no secrets: those are in .env). Change with: agentic setup --reconfigure']
  for (const q of QUESTIONS) {
    const v = a[q.key]
    if (v === undefined || v === '') continue
    lines.push(`${q.key}: ${Array.isArray(v) ? `[${v.map((s) => JSON.stringify(s)).join(', ')}]` : typeof v === 'number' ? v : JSON.stringify(v)}`)
  }
  return lines.join('\n') + '\n'
}

// Reads agentic.yaml back (the subset of YAML yamlFor writes).
export function parseYaml(text: string): Partial<Answers> {
  const out: Record<string, unknown> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z]+):\s*(.+)$/.exec(line)
    if (!m) continue
    try {
      out[m[1]!] = JSON.parse(m[2]!)
    } catch {
      out[m[1]!] = m[2]!.trim()
    }
  }
  return out as Partial<Answers>
}

// The compose profile list for `docker compose up`.
export const composeProfiles = (a: Answers) => (a.role !== 'worker' && a.tunnel !== 'none' ? [a.tunnel] : [])

// ---- install folders (an install from the published images) -------------------------------
// A checkout of the engine builds its own images; any other folder is an install folder:
// the release compose file, agentic.yaml, .env, and agents/ + stacks/ for the team's own packs.
// It can be the team's own git repo; .gitignore keeps secrets and state out.
export type Layout = 'checkout' | 'install'

export function layoutOf(packageJson: string | null): Layout {
  if (!packageJson) return 'install'
  try {
    return (JSON.parse(packageJson) as { name?: string }).name === 'tonkasource-agents' ? 'checkout' : 'install'
  } catch {
    return 'install'
  }
}

export const INSTALL_GITIGNORE = `# Written by the Tonka Agentic System installer. Never commit secrets or state.
.env
.env.*
!.env.example
data/
logs/
runs/
routes/
*.sqlite
*.sqlite-*
*.pem
*.key
`

export const PACKS_README = `# Your own agent packs and stacks

Put agent packs in agents/<name>/ (agent.yaml, role.md, skills/) and stacks in
stacks/<id>.yaml. They come before the built-in ones. Make one with /new-agent in
Claude Code from an engine checkout, or copy a built-in pack and change it.
Docs: https://github.com/emomon23/tonka-agentic-system/blob/main/agents/README.md
`

// .env values only an install folder needs: the image version and its own Postgres.
export function installEnv(version: string, existing: Record<string, string>, digests: { engine?: string; hostRunner?: string } = {}): Record<string, string> {
  const pw = existing.PG_ADMIN_PASSWORD || randomBytes(24).toString('base64url')
  return {
    ENGINE_VERSION: version,
    // Image digests of this release (empty = by tag only).
    ENGINE_DIGEST: digests.engine ?? '',
    HOST_RUNNER_DIGEST: digests.hostRunner ?? '',
    PG_ADMIN_PASSWORD: pw,
    PROVISION_DATABASE_URL: `postgres://postgres:${pw}@postgres:5432/postgres`,
    PROJECT_DB_HOST: 'postgres:5432',
    ...(existing.APPS_DOMAIN ? {} : { APPS_DOMAIN: 'localhost' }),
  }
}

// Which services to start: workers do not host apps or take webhooks.
export const servicesFor = (a: Answers, layout: Layout) =>
  a.role === 'worker' ? (layout === 'install' ? ['agents', 'host-runner', 'postgres'] : ['agents', 'host-runner']) : []
