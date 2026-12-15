import { describe, expect, it } from 'vitest'
import { DEFAULTS, folderMoves, INSTALL_GITIGNORE, SKILL_NAME, skillFor, applicable, installEnv, layoutOf, servicesFor, envFor, mergeEnv, parseAnswer, parseArgs, parseEnv, parseYaml, QUESTIONS, secretsFor, testSecret, yamlFor, type Answers } from '../installer/lib.js'
import { collectSecretsViaWeb, formHtml } from '../installer/secrets-form.js'
import { loadConfig } from '../src/config.js'
import { parseStoredTriggers } from '../src/project/triggers.js'

const jira: Answers = {
  ...DEFAULTS,
  tracker: 'jira',
  codeHost: 'gitlab',
  jiraUrl: 'https://acme.atlassian.net',
  jiraEmail: 'dev@acme.io',
  gitlabNamespace: 'acme',
  ownerEmail: 'boss@acme.io',
  publicUrl: 'https://agents.acme.io',
  appsDomain: 'apps.acme.io',
  projectsDir: '/srv/projects',
  architect: 'on-assignment',
  assignee: 'Dana',
  merge: 'auto',
}

describe('installer', () => {
  it('parses flags, rejects unknown ones, and validates answers', () => {
    expect(parseArgs(['setup', '--tracker', 'jira', '--yes', '--budget=15'])).toMatchObject({ command: 'setup', flags: { tracker: 'jira', budget: '15' } })
    expect(() => parseArgs(['setup', '--nope', 'x'])).toThrow('unknown flag --nope')
    expect(() => parseArgs(['setup', '--tracker'])).toThrow('needs a value')
    const q = (k: string) => QUESTIONS.find((x) => x.key === k)!
    expect(() => parseAnswer(q('tracker'), 'trello')).toThrow('one of')
    expect(parseAnswer(q('stacks'), 'Node, dotnet')).toEqual(['node', 'dotnet'])
    expect(() => parseAnswer(q('jiraUrl'), 'acme.atlassian.net')).toThrow('https://')
    expect(parseAnswer(q('publicUrl'), 'https://a.io/')).toBe('https://a.io')
    expect(() => parseAnswer(q('ownerEmail'), 'nope')).toThrow('email')
    expect(() => parseAnswer(q('budgetUsd'), '-3')).toThrow('positive')
  })

  it('asks only what applies: a worker skips server questions and must name its server', () => {
    const keys = applicable({ ...DEFAULTS, role: 'worker', tracker: 'ado' }).map((q) => q.key)
    expect(keys).toContain('teamServerUrl')
    expect(keys).toContain('trackerUser')
    expect(keys).not.toContain('ownerEmail')
    expect(keys).not.toContain('tunnel')
    expect(applicable(jira).map((q) => q.key)).toEqual(expect.arrayContaining(['jiraUrl', 'jiraEmail', 'gitlabNamespace', 'assignee']))
  })

  it('needs exactly the secrets of the chosen services', () => {
    expect(secretsFor(jira).map((s) => s.name)).toEqual(['JIRA_API_TOKEN', 'GITLAB_TOKEN', 'ANTHROPIC_API_KEY', 'TUNNEL_TOKEN', 'OWNER_PASSWORD'])
    const ado = secretsFor({ ...DEFAULTS, role: 'worker', adoOrg: 'contoso', teamServerUrl: 'https://team.io' })
    expect(ado.map((s) => s.name)).toEqual(['ADO_PAT', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'TEAM_JOIN_CODE'])
    expect(ado[0]!.page).toBe('https://dev.azure.com/contoso/_usersSettings/tokens')
  })

  it('writes a .env the engine accepts, with the answers as new-project defaults', () => {
    const env = envFor(jira, { JIRA_API_TOKEN: 'jt', GITLAB_TOKEN: 'gt', ANTHROPIC_API_KEY: 'ak', OWNER_PASSWORD: 'never written' })
    expect(Object.values(env)).not.toContain('never written')
    expect(env).toMatchObject({ TRACKER: 'jira', CODE_HOST: 'gitlab', NEW_PROJECT_MERGE: 'auto', NEW_PROJECT_STAGING: 'true', RECONCILE_INTERVAL_SEC: '60', COMPOSE_PROFILES: 'cloudflared' })
    expect(parseStoredTriggers(env.NEW_PROJECT_TRIGGERS)).toEqual({ architect: { on: 'on-assignment', assignee: 'Dana' }, build: { on: 'after-architect' } })
    const cfg = loadConfig({ ...env, PROJECTS_DIR: '/work/projects' })
    expect(cfg).toMatchObject({ TRACKER: 'jira', JIRA_URL: 'https://acme.atlassian.net', NEW_PROJECT_STAGING: true, DRY_RUN: false })
    // Generated tokens survive a reconfigure.
    expect(envFor(jira, {}, env).ADMIN_TOKEN).toBe(env.ADMIN_TOKEN)
  })

  it('updates an existing .env in place and round-trips agentic.yaml', () => {
    const before = '# mine\nADO_PAT=old\nKEEP=1\n'
    const after = mergeEnv(before, { ADO_PAT: 'new', NEW_KEY: 'a b' })
    expect(after).toBe("# mine\nADO_PAT=new\nKEEP=1\n\n# Written by agentic setup\nNEW_KEY='a b'\n")
    expect(parseEnv(after)).toMatchObject({ ADO_PAT: 'new', KEEP: '1', NEW_KEY: 'a b' })
    const y = yamlFor(jira)
    expect(y).not.toMatch(/token|password/i)
    expect(parseYaml(y)).toMatchObject({ tracker: 'jira', stacks: ['node'], budgetUsd: 20, assignee: 'Dana' })
  })

  it('tests each token against its service', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = []
    const fake = (status: number, body: unknown) =>
      (async (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url, headers: init.headers })
        return new Response(JSON.stringify(body), { status })
      }) as unknown as typeof fetch
    expect(await testSecret('JIRA_API_TOKEN', 'tok', jira, fake(200, { displayName: 'Dev' }))).toEqual({ ok: true, detail: 'signed in as Dev' })
    expect(seen[0]!.url).toBe('https://acme.atlassian.net/rest/api/3/myself')
    expect(seen[0]!.headers.Authorization).toBe(`Basic ${Buffer.from('dev@acme.io:tok').toString('base64')}`)
    expect(await testSecret('GITLAB_TOKEN', 'g', jira, fake(401, {}))).toMatchObject({ ok: false, detail: expect.stringContaining('wrong token') })
    expect(seen[1]!.headers['PRIVATE-TOKEN']).toBe('g')
    expect((await testSecret('ANTHROPIC_API_KEY', 'k', jira, fake(200, {}))).ok).toBe(true)
    expect(seen[2]!.headers['x-api-key']).toBe('k')
    expect((await testSecret('OWNER_PASSWORD', 'short', jira)).ok).toBe(false)
  })

  it('names the system: "BCBC" makes it the BCBC Tonka Agentic System, everywhere the engine shows its name', async () => {
    const q = QUESTIONS.find((x) => x.key === 'systemName')!
    expect(applicable({ ...DEFAULTS, role: 'worker' }).map((x) => x.key)).not.toContain('systemName')
    expect(parseAnswer(q, 'BCBC')).toBe('BCBC')
    expect(parseAnswer(q, 'BCBC Tonka Agentic System')).toBe('BCBC') // they typed the whole title
    expect(parseAnswer(q, '')).toBeUndefined() // optional
    expect(() => parseAnswer(q, 'x'.repeat(41))).toThrow('up to 40')
    const env = envFor({ ...jira, systemName: 'BCBC' }, { JIRA_API_TOKEN: 'jt', GITLAB_TOKEN: 'gt', ANTHROPIC_API_KEY: 'ak' })
    expect(env).toMatchObject({ PRODUCT_NAME: 'BCBC Tonka Agentic System', PRODUCT_SHORT_NAME: 'BCBC', OPERATOR_NAME: 'BCBC' })
    expect(loadConfig({ ...env, PROJECTS_DIR: '/work/projects' })).toMatchObject({ PRODUCT_NAME: 'BCBC Tonka Agentic System' })
    const plain = envFor(jira, {})
    expect(plain.PRODUCT_NAME).toBe('Tonka Agentic System')
    expect(plain.PRODUCT_SHORT_NAME).toBeUndefined()
    expect(envFor({ ...DEFAULTS, role: 'worker', teamServerUrl: 'https://t.io' }, {}).PRODUCT_NAME).toBeUndefined()
  })

  it('asks for a GitHub token on an account just for the agents, covering all its repos, and checks it sees the owner', async () => {
    const gh: Answers = { ...DEFAULTS, codeHost: 'github', githubOwner: 'acme-apps' }
    const spec = secretsFor(gh).find((x) => x.name === 'GITHUB_TOKEN')!
    expect(spec.scopes).toContain('just for the agents')
    expect(spec.scopes).toContain('All repositories')
    expect(spec.scopes).toContain('Administration')
    const calls: string[] = []
    const fake = (owner: number) =>
      (async (url: string) => {
        calls.push(url)
        return new Response(JSON.stringify(url.endsWith('/user') ? { login: 'agents-bot' } : {}), { status: url.endsWith('/user') ? 200 : owner })
      }) as unknown as typeof fetch
    expect(await testSecret('GITHUB_TOKEN', 't', gh, fake(200))).toEqual({ ok: true, detail: 'signed in as agents-bot; can see acme-apps' })
    expect(calls).toEqual(['https://api.github.com/user', 'https://api.github.com/users/acme-apps']) // reads only
    expect(await testSecret('GITHUB_TOKEN', 't', gh, fake(404))).toMatchObject({ ok: false, detail: expect.stringContaining('acme-apps was not found') })
  })

  it('moves a pre-0.6.3 install\'s folders into the Docker volumes, and only such an install', () => {
    const j = (...p: string[]) => p.join('/')
    const files = new Set(['/inst/data/agents.sqlite', '/inst/data', '/inst/runs', '/srv/projects'])
    const moves = folderMoves('/inst', { PROJECTS_HOST_DIR: '/srv/projects' }, (p) => files.has(p), j)
    expect(moves.map((m) => [m.from, m.volume])).toEqual([
      ['/inst/data', 'tonka-agents-data'],
      ['/inst/runs', 'tonka-agents-runs'],
      ['/srv/projects', 'tonka-projects'],
    ])
    // Already on volumes (no database in ./data): nothing to move.
    expect(folderMoves('/inst', { PROJECTS_HOST_DIR: '/srv/projects' }, (p) => p === '/srv/projects', j)).toEqual([])
  })

  it('offers manual start: no polling, no webhooks, stories start when told', () => {
    const q = QUESTIONS.find((x) => x.key === 'intake')!
    expect(parseAnswer(q, 'manual')).toBe('manual')
    const env = envFor({ ...jira, intake: 'manual' }, { JIRA_API_TOKEN: 'jt', GITLAB_TOKEN: 'gt', ANTHROPIC_API_KEY: 'ak' })
    expect(env).toMatchObject({ RECONCILE_INTERVAL_SEC: '0', MANUAL_START: 'true' })
    expect(loadConfig({ ...env, PROJECTS_DIR: '/work/projects' })).toMatchObject({ MANUAL_START: true, RECONCILE_INTERVAL_SEC: 0 })
    expect(envFor({ ...jira, intake: 'polling' }, {})).toMatchObject({ RECONCILE_INTERVAL_SEC: '60', MANUAL_START: 'false' })
  })

  it('writes a Claude Code skill that sends "work on story N" to this system', () => {
    const md = skillFor('BCBC Tonka Agentic System', 'https://agents.bcbc.org/claude')
    expect(md).toMatch(new RegExp(`^---\\nname: ${SKILL_NAME}\\ndescription: `))
    for (const p of ['work on story N', 'workon story N', 'execute story N', 'start story N', 'continue developing story N', 'work_on_story', "Don't write the story's code yourself", 'claude mcp add --transport http agentic https://agents.bcbc.org/claude'])
      expect(md).toContain(p)
  })

  it('takes secrets through a one-time local form that needs its token and rejects bad values', async () => {
    const specs = secretsFor(jira).filter((s) => s.name === 'JIRA_API_TOKEN' || s.name === 'TUNNEL_TOKEN')
    expect(formHtml(specs, 'tkn')).toContain('type="password" name="JIRA_API_TOKEN"')
    let url = ''
    const done = collectSecretsViaWeb(specs, async (v): Promise<Record<string, string>> => (v.JIRA_API_TOKEN === 'good' ? {} : { JIRA_API_TOKEN: 'refused (401)' }), (u) => (url = u))
    while (!url) await new Promise((r) => setTimeout(r, 10))
    const u = new URL(url)
    expect(u.hostname).toBe('127.0.0.1')
    expect((await fetch(`${u.origin}/?t=wrong`)).status).toBe(404)
    expect((await fetch(url)).status).toBe(200)
    const post = (body: string) => fetch(`${u.origin}/submit?t=${u.searchParams.get('t')}`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    const bad = await post('JIRA_API_TOKEN=bad')
    expect(bad.status).toBe(400)
    expect(await bad.text()).toContain('refused (401)')
    expect((await post('JIRA_API_TOKEN=good&EXTRA=x')).status).toBe(200)
    expect(await done).toEqual({ JIRA_API_TOKEN: 'good' })
  })

  it('tells an engine checkout from an install folder, and sets an install folder up for the published images', () => {
    expect(layoutOf(JSON.stringify({ name: 'tonkasource-agents' }))).toBe('checkout')
    expect(layoutOf(null)).toBe('install')
    expect(layoutOf(JSON.stringify({ name: 'my-team-repo' }))).toBe('install')
    const e = installEnv('0.6.0', {})
    expect(e).toMatchObject({ ENGINE_VERSION: '0.6.0', PROJECT_DB_HOST: 'postgres:5432', APPS_DOMAIN: 'localhost' })
    expect(e.PROVISION_DATABASE_URL).toBe(`postgres://postgres:${e.PG_ADMIN_PASSWORD}@postgres:5432/postgres`)
    // The database password is made once; an upgrade moves the version only.
    const again = installEnv('0.7.0', { ...e, APPS_DOMAIN: 'apps.acme.io' })
    expect(again.PG_ADMIN_PASSWORD).toBe(e.PG_ADMIN_PASSWORD)
    expect(again.ENGINE_VERSION).toBe('0.7.0')
    expect(again.APPS_DOMAIN).toBeUndefined()
    expect(servicesFor({ ...DEFAULTS, role: 'worker' }, 'install')).toEqual(['agents', 'host-runner', 'postgres'])
    expect(servicesFor(DEFAULTS, 'install')).toEqual([])
    for (const must of ['.env', 'data/', 'routes/']) expect(INSTALL_GITIGNORE.split('\n')).toContain(must)
  })

  it('the release compose file uses the published images and needs what the installer writes', async () => {
    const { releaseCompose } = await import('../installer/embedded.js')
    const y = releaseCompose()
    expect(y).toContain('ghcr.io/emomon23/tonka-agentic-system}:${ENGINE_VERSION')
    expect(y).not.toMatch(/^\s+build:/m)
    for (const v of ['ENGINE_VERSION', 'PG_ADMIN_PASSWORD']) expect(y).toContain(`\${${v}:?`)
    // Engine data and project clones live in Docker volumes (permissions enforced even on
    // Docker Desktop), never in host folders the agents' user could read.
    expect(y).not.toContain('PROJECTS_HOST_DIR')
    for (const v of ['agents-data:/app/data', 'projects:/work/projects', 'name: tonka-projects', 'PROJECTS_VOLUME: tonka-projects']) expect(y).toContain(v)
    expect(y).not.toMatch(/- \.\/data/)
  })
})

