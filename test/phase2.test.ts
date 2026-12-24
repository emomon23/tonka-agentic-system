import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { agentEnv, parseAgentReport, pathAllowed, pathGuardHook, type AgentRunInput, type AgentRunResult } from '../src/agents/run.js'
import { runBootstrap, type BootstrapDeps } from '../src/bootstrap/index.js'
import type { Git } from '../src/bootstrap/git.js'
import { copyTemplate, fill } from '../src/bootstrap/scaffold.js'
import { isLive } from '../src/config.js'
import { execute } from '../src/orchestrator/executor.js'
import { skipReason } from '../src/orchestrator/loopGuard.js'
import { openDb } from '../src/queue/db.js'
import { Registry } from '../src/router/registry.js'
import { ComposeError, normalizeCompose, traefikRoute, validateSlug, visibilityOf } from '../host-runner/src/validate.ts'
import { parse as parseYaml } from 'yaml'
import { fakeAdo, silentLog, story } from './helpers.js'

const TEMPLATES = new URL('../templates', import.meta.url).pathname

// ---- host-runner compose validation -------------------------------------------------

describe('host-runner compose validation', () => {
  const opts = { projectDir: '/work/projects/app', composeFile: '/work/projects/app/deploy/compose.yml', secretsFile: '/secrets/app.env' }
  const ok = {
    services: {
      web: { build: { context: '..', dockerfile: 'deploy/web.Dockerfile' }, expose: ['80'], depends_on: ['server'] },
      server: { build: { context: '..', dockerfile: 'deploy/server.Dockerfile' }, expose: ['3000'] },
    },
  }

  it('accepts the template compose file and forces networks, env_file and restart', () => {
    const n = normalizeCompose(ok, opts)
    expect(n.services.web).toMatchObject({ build: { context: '/work/projects/app' }, networks: ['default', 'tonkasource-apps'], restart: 'unless-stopped' })
    expect(n.services.web).not.toHaveProperty('env_file')
    expect(n.services.server).toMatchObject({ networks: ['default', 'tonkasource-db'], env_file: ['/secrets/app.env'] })
    expect(n.networks['tonkasource-apps']).toEqual({ external: true })
  })

  it('accepts the real template file', async () => {
    const { parse } = await import('yaml')
    const raw = parse(readFileSync(join(TEMPLATES, 'stacks/react-node-postgres/deploy/compose.yml'), 'utf8'))
    expect(() => normalizeCompose(raw, opts)).not.toThrow()
  })

  it.each([
    ['volumes', { volumes: ['/:/host'] }],
    ['ports', { ports: ['80:80'] }],
    ['privileged', { privileged: true }],
    ['network_mode host', { network_mode: 'host' }],
    ['cap_add', { cap_add: ['SYS_ADMIN'] }],
    ['devices', { devices: ['/dev/sda'] }],
    ['labels', { labels: { 'traefik.enable': 'true' } }],
    ['networks', { networks: ['bridge'] }],
  ])('rejects %s', (_name, extra) => {
    const bad = { services: { ...ok.services, web: { ...ok.services.web, ...extra } } }
    expect(() => normalizeCompose(bad, opts)).toThrow(ComposeError)
  })

  it('rejects build contexts and dockerfiles outside the project, top-level extras, and no web service', () => {
    expect(() => normalizeCompose({ services: { web: { build: { context: '../..' } } } }, opts)).toThrow(/inside the project/)
    expect(() => normalizeCompose({ services: { web: { build: { context: '..', dockerfile: '../../etc/x' } } } }, opts)).toThrow(/inside the project/)
    expect(() => normalizeCompose({ ...ok, volumes: { data: {} } }, opts)).toThrow(ComposeError)
    expect(() => normalizeCompose({ services: { api: ok.services.server } }, opts)).toThrow(/"web"/)
  })

  it('validates slugs and writes a host route', () => {
    expect(validateSlug('anchor-erp')).toBe('anchor-erp')
    expect(() => validateSlug('../etc')).toThrow()
    expect(() => validateSlug('agents')).toThrow(/reserved/)
    expect(traefikRoute('anchor-erp', 'tonkasourceagents.com')).toContain('Host(`anchor-erp.tonkasourceagents.com`)')
    expect(traefikRoute('anchor-erp', 'tonkasourceagents.com')).toContain('http://anchor-erp-web-1:80')
  })

  it('routes a private site through the engine (forwardAuth); public routes are unchanged', () => {
    const pub = traefikRoute('anchor-erp', 'tonkasourceagents.com', 'public')
    expect(pub).toBe(traefikRoute('anchor-erp', 'tonkasourceagents.com'))
    expect(pub).not.toContain('middlewares')
    const priv = traefikRoute('anchor-erp', 'tonkasourceagents.com', 'private', 'http://agents:3000/_site/auth')
    expect(priv).toContain('      middlewares: [anchor-erp-gate]')
    expect(priv).toContain('        address: "http://agents:3000/_site/auth"')
    expect(parseYaml(priv).http.middlewares['anchor-erp-gate'].forwardAuth.trustForwardHeader).toBe(true)
    expect(parseYaml(priv).http.services['anchor-erp'].loadBalancer.servers[0].url).toBe('http://anchor-erp-web-1:80')
    expect(visibilityOf(undefined)).toBe('public')
    expect(() => visibilityOf('hidden')).toThrow(ComposeError)
  })
})

// ---- agent guard rails ------------------------------------------------------------------

describe('agent guard rails', () => {
  it('limits writes to the allowed globs inside the project', () => {
    const cwd = '/work/projects/app'
    expect(pathAllowed(cwd, 'web/src/App.tsx', ['**'])).toBe(true)
    expect(pathAllowed(cwd, '/work/projects/app/.agents/project.yaml', ['.agents/**'])).toBe(true)
    expect(pathAllowed(cwd, 'web/src/App.tsx', ['.agents/**', 'docs/history/**'])).toBe(false)
    expect(pathAllowed(cwd, '../other/x', ['**'])).toBe(false)
    expect(pathAllowed(cwd, '/etc/passwd', ['**'])).toBe(false)
    expect(pathAllowed(cwd, '.git/config', ['**'])).toBe(false)
    expect(pathAllowed(cwd, 'server/tests/a.test.ts', ['server/tests/**'])).toBe(true)
    expect(pathAllowed(cwd, 'web/src/x/App.test.tsx', ['web/src/**/*.test.tsx'])).toBe(true)
  })

  it('the PreToolUse hook denies out-of-bounds writes and ignores other tools', async () => {
    const hook = pathGuardHook('/p', ['.agents/**'])
    const base = { session_id: 's', transcript_path: 't', cwd: '/p', hook_event_name: 'PreToolUse' as const, tool_use_id: 'u' }
    const signal = new AbortController().signal
    const denied = await hook({ ...base, tool_name: 'Write', tool_input: { file_path: '/p/src/x.ts' } } as never, 'u', { signal })
    expect(denied).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(await hook({ ...base, tool_name: 'Edit', tool_input: { file_path: '/p/.agents/project.yaml' } } as never, 'u', { signal })).toEqual({})
    expect(await hook({ ...base, tool_name: 'Bash', tool_input: { command: 'ls' } } as never, 'u', { signal })).toEqual({})
  })

  it('never passes service secrets to the agent', () => {
    const saved = { ...process.env }
    Object.assign(process.env, { ADO_PAT: 'x', GITHUB_TOKEN: 'y', TUNNEL_TOKEN: 'z', WEBHOOK_SECRET: 'w', ADMIN_TOKEN: 'a', PROVISION_DATABASE_URL: 'p' })
    try {
      const env = agentEnv('sk-test', { DATABASE_URL: 'postgres://app' })
      for (const k of ['ADO_PAT', 'GITHUB_TOKEN', 'TUNNEL_TOKEN', 'WEBHOOK_SECRET', 'ADMIN_TOKEN', 'PROVISION_DATABASE_URL']) expect(env).not.toHaveProperty(k)
      expect(env).toMatchObject({ ANTHROPIC_API_KEY: 'sk-test', DATABASE_URL: 'postgres://app' })
    } finally {
      process.env = saved
    }
  })

  it('parses the final JSON report', () => {
    const text = 'done.\n```json\n{"status":"ready","summary":"built it","filesChanged":["a.ts"]}\n```'
    expect(parseAgentReport(text)).toMatchObject({ status: 'ready', summary: 'built it', filesChanged: ['a.ts'] })
    expect(parseAgentReport('no json')).toEqual({})
  })
})

// ---- live gating and loop guard ---------------------------------------------------------------

describe('live gating', () => {
  it('is live only for listed projects with DRY_RUN=false', () => {
    expect(isLive({ DRY_RUN: false, LIVE_PROJECTS: ['anchor-erp'] }, 'anchor-erp')).toBe(true)
    expect(isLive({ DRY_RUN: false, LIVE_PROJECTS: ['anchor-erp'] }, 'yachtyo')).toBe(false)
    expect(isLive({ DRY_RUN: true, LIVE_PROJECTS: ['anchor-erp'] }, 'anchor-erp')).toBe(false)
  })

  it('a non-live project stays a dry run even when live handlers exist', async () => {
    const db = openDb(':memory:')
    const registry = new Registry(db, '/tmp/x')
    const project = registry.claimForBootstrap({ adoProjectId: 'p-y', name: 'YachtYo', storyId: 9, repoUrl: 'https://github.com/a/b' })!
    let called = false
    const out = await execute(
      { kind: 'bootstrap', resume: false, workItemId: 9, project, repoUrl: 'https://github.com/a/b', needsInfo: null },
      { eventId: 1, rev: 1 },
      {
        db,
        log: silentLog,
        runsDir: mkdtempSync(join(tmpdir(), 'runs-')),
        dryRun: false,
        live: { isLive: (s) => s === 'anchor-erp', bootstrap: async () => ((called = true), 'live'), reportMisconfigured: async () => 'x', runStory: async () => 'story' },
      },
    )
    expect(called).toBe(false)
    expect(out).toContain('would start bootstrap')
  })

  it('processes a human removing agent:blocked, but skips the agents adding tags', () => {
    const ev = (oldValue: string, newValue: string) => ({
      eventType: 'workitem.updated' as const,
      workItemId: 1,
      rev: 2,
      changedFields: { 'System.Rev': {}, 'System.Tags': { oldValue, newValue } },
    })
    expect(skipReason(ev('autobuild; agent:blocked', 'autobuild'))).toBeNull()
    expect(skipReason(ev('autobuild; agent:blocked', 'autobuild; agent:shipped'))).toBe('only agent:* tags changed')
  })
})

// ---- scaffold template -------------------------------------------------------------------

describe('scaffold', () => {
  it('fills placeholders, longest first', () => {
    expect(fill('db: __DB_IDENT___dev', { __DB_IDENT__: 'anchor_erp' })).toBe('db: anchor_erp_dev')
  })

  it('copies the stack and keeps existing files', async () => {
    const dest = mkdtempSync(join(tmpdir(), 'scaf-'))
    writeFileSync(join(dest, 'README.md'), 'mine')
    const written = await copyTemplate(join(TEMPLATES, 'stacks/react-node-postgres'), dest, {
      __APP_NAME__: 'Anchor ERP',
      __APP_SLUG__: 'anchor-erp',
      __APP_HOST__: 'anchor-erp.tonkasourceagents.com',
      __ADO_PROJECT__: 'Anchor ERP',
      __REPO_URL__: 'https://github.com/acme-dev/anchor-erp',
      __DB_IDENT__: 'anchor_erp',
    })
    expect(readFileSync(join(dest, 'README.md'), 'utf8')).toBe('mine')
    expect(written).toContain(join('web', 'package-lock.json'))
    expect(readFileSync(join(dest, 'web/src/App.tsx'), 'utf8')).toContain("APP_NAME = 'Anchor ERP'")
    const yaml = readFileSync(join(dest, '.agents/project.yaml'), 'utf8')
    expect(yaml).toContain('name: anchor_erp_dev')
    expect(yaml).not.toMatch(/__[A-Z_]+__/)
    const { parseProjectConfig } = await import('../src/project/config.js')
    expect(parseProjectConfig(yaml).hosting).toEqual({ kind: 'local', hostname: 'anchor-erp.tonkasourceagents.com' })
  })
})

// ---- bootstrap runner ------------------------------------------------------------------------

function fakeGit(): Git & { pushes: string[]; commits: number; clones: string[]; inits: string[] } {
  const g = {
    pushes: [] as string[],
    commits: 0,
    clones: [] as string[],
    inits: [] as string[],
    async clone(url: string, dir: string) {
      g.clones.push(url)
      mkdirSync(dir, { recursive: true })
    },
    async initLocal(dir: string, bare: string) {
      g.inits.push(bare)
      mkdirSync(dir, { recursive: true })
    },
    originUrl: async () => null,
    setOrigin: async () => undefined,
    pushTo: async () => undefined,
    isEmptyRepo: async () => true,
    hasAppFiles: async () => false,
    ensureBranch: async () => undefined,
    async commitAll() {
      g.commits++
      return `sha${g.commits}000000`
    },
    async push(_d: string, b: string) {
      g.pushes.push(b)
    },
    head: async () => 'sha',
    changedFiles: async () => [],
    fetch: async () => undefined,
    addWorktree: async () => undefined,
    removeWorktree: async () => undefined,
    mergeAndPush: async () => 'mergesha',
    syncTo: async () => undefined,
    mergeBaseInto: async () => ({ upToDate: true, conflicts: [] }),
    abortMerge: async () => undefined,
  }
  return g
}

describe('bootstrap runner', () => {
  let root: string
  let registry: Registry
  const REPO = 'https://github.com/acme-dev/anchor-erp'

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'boot-'))
    registry = new Registry(openDb(':memory:'), join(root, 'projects'))
  })

  function setup(agent: (i: AgentRunInput) => Promise<AgentRunResult>, items = [story(42, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild', 'System.Title': 'Initialize Anchor ERP', 'System.Description': `Repo ${REPO}` })]) {
    const ado = fakeAdo(items, [{ id: 'p-anchor', name: 'Anchor ERP' }])
    const git = fakeGit()
    const deployed: string[] = []
    const deps: BootstrapDeps = {
      ado: ado.client,
      registry,
      git,
      runAgent: agent,
      provisionDb: async (slug) => ({ role: slug, devDb: 'd', testDb: 't', databaseUrl: 'postgres://dev', testDatabaseUrl: 'postgres://test', envFile: '' }),
      host: { deploy: async (slug) => (deployed.push(slug), { ok: true }) },
      waitForHealthy: async () => true,
      openPullRequest: async () => 'https://github.com/x/pull/1',
      runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
      log: silentLog,
      cfg: {
        templatesDir: TEMPLATES,
        agentDirs: [join(TEMPLATES, '..', 'agents')],
        secretsDir: join(root, 'secrets'),
        runsDir: join(root, 'runs'),
        appsDomain: 'tonkasourceagents.com',
        agentModel: 'claude-opus-5-5',
        anthropicApiKey: 'sk-test',
        stack: 'react-node-postgres',
        maxFixRounds: 2,
        budgetUsd: 20,
      },
    }
    const project = registry.claimForBootstrap({ adoProjectId: 'p-anchor', name: 'Anchor ERP', storyId: 42, repoUrl: REPO })!
    return { deps, ado, git, deployed, project, items }
  }

  const readyAgent = async (i: AgentRunInput): Promise<AgentRunResult> => {
    expect(i.extraEnv).toMatchObject({ DATABASE_URL: 'postgres://dev' })
    return { status: 'ready', summary: 'Kept the hello page.', filesChanged: ['web/src/App.tsx'], costUsd: 1.25, turns: 10, subtype: 'success', report: {} }
  }

  it('scaffolds, provisions, builds, pushes, hosts and reports', async () => {
    const t = setup(readyAgent)
    const out = await runBootstrap({ project: t.project, workItemId: 42, repoUrl: REPO }, t.deps)
    expect(out).toContain('https://anchor-erp.tonkasourceagents.com')
    const row = registry.get('p-anchor')!
    expect(row).toMatchObject({ status: 'active', mode: 'scaffold' })
    expect(JSON.parse(row.state!).done).toEqual(['clone', 'detect', 'scaffold', 'provision', 'build', 'publish', 'host', 'finish'])
    expect(existsSync(join(row.folder, 'docs/history/story-42.md'))).toBe(true)
    expect(readFileSync(join(row.folder, 'docs/history/story-42.md'), 'utf8')).toContain('POST AGENT SUMMARY')
    expect(t.deployed).toEqual(['anchor-erp'])
    expect(t.git.pushes).toEqual(['main', 'main'])
    expect(String(t.items[0]!.fields['System.Tags'])).toContain('agent:shipped')
    expect(t.items[0]!.fields['System.State']).toBe('Resolved')
    expect(String(t.items[0]!.fields['System.Description'])).toContain('POST AGENT SUMMARY')
  })

  it('assigns specialist agents before publishing, and a failure there never stops the setup', async () => {
    const t = setup(readyAgent)
    const seen: string[] = []
    t.deps.assignAgents = async (dir, slug) => {
      seen.push(slug)
      expect(existsSync(join(dir, '.agents/project.yaml'))).toBe(true)
      return { changes: [{ tier: 'frontend', from: 'frontend', to: 'react-frontend', tags: ['react'], hired: false }], gaps: [{ tier: 'db', wanted: 'mysql-db', error: 'budget' }], hires: [], costUsd: 0.5 }
    }
    await runBootstrap({ project: t.project, workItemId: 42, repoUrl: REPO }, t.deps)
    const state = JSON.parse(registry.get('p-anchor')!.state!)
    expect(seen).toEqual(['anchor-erp'])
    expect(state.done).toEqual(['clone', 'detect', 'scaffold', 'provision', 'build', 'assign', 'publish', 'host', 'finish'])
    expect(state.agents).toEqual({ frontend: 'react-frontend' })
    expect(state.costUsd).toBe(1.75)
    expect(state.steps.find((s: { name: string }) => s.name === 'assign agents')).toMatchObject({ status: 'ok', costUsd: 0.5, error: expect.stringContaining('mysql-db could not be hired') })

    registry.remove('p-anchor')
    const t2 = setup(readyAgent)
    t2.deps.assignAgents = async () => {
      throw new Error('federated repo unreachable')
    }
    expect(await runBootstrap({ project: t2.project, workItemId: 42, repoUrl: REPO }, t2.deps)).toContain('bootstrapped')
    const s2 = JSON.parse(registry.get('p-anchor')!.state!)
    expect(registry.get('p-anchor')!.status).toBe('active')
    expect(s2.steps.find((s: { name: string }) => s.name === 'assign agents').error).toMatch(/keep their generic agents\): federated repo unreachable/)
  })

  it('without a GitHub repo: inits local git with a local origin, never clones, and still hosts', async () => {
    const t = setup(readyAgent, [
      story(42, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild; no-repo', 'System.Title': 'Initialize Anchor ERP', 'System.Description': 'Repo: none' }),
    ])
    registry.remove('p-anchor')
    const project = registry.claimForBootstrap({ adoProjectId: 'p-anchor', name: 'Anchor ERP', storyId: 42, repoUrl: null, repoMode: 'local' })!
    const out = await runBootstrap({ project, workItemId: 42, repoUrl: null }, t.deps)
    expect(out).toContain('https://anchor-erp.tonkasourceagents.com')
    expect(t.git.clones).toEqual([])
    expect(t.git.inits).toEqual([join(project.folder, '..', '.local-remotes', 'anchor-erp.git')])
    expect(registry.get('p-anchor')).toMatchObject({ status: 'active', repo_url: null, repo_mode: 'local' })
    expect(t.deployed).toEqual(['anchor-erp'])
    expect(String(t.items[0]!.fields['System.Tags'])).toContain('agent:shipped')
    expect(String(t.items[0]!.fields['System.Tags'])).not.toContain('agent:needs-info')
    // project.yaml from the template has an empty repo, which the config accepts.
    expect(readFileSync(join(project.folder, '.agents/project.yaml'), 'utf8')).toMatch(/^repo:\s*$/m)
  })

  it('blocks on failure, then resumes after a human removes agent:blocked without redoing finished steps', async () => {
    let calls = 0
    const flaky = async (i: AgentRunInput): Promise<AgentRunResult> => {
      calls++
      if (calls === 1) throw new Error('API overloaded')
      return readyAgent(i)
    }
    const t = setup(flaky)
    const first = await runBootstrap({ project: t.project, workItemId: 42, repoUrl: REPO }, t.deps)
    expect(first).toContain('bootstrap blocked')
    expect(registry.get('p-anchor')!.status).toBe('failed')
    expect(String(t.items[0]!.fields['System.Tags'])).toContain('agent:blocked')

    // While blocked, nothing runs.
    expect(await runBootstrap({ project: registry.get('p-anchor')!, workItemId: 42, repoUrl: REPO }, t.deps)).toContain('remove the tag')

    t.items[0]!.fields['System.Tags'] = 'autobuild'
    let cloned = false
    t.deps.git.clone = async () => void (cloned = true)
    const second = await runBootstrap({ project: registry.get('p-anchor')!, workItemId: 42, repoUrl: REPO }, t.deps)
    expect(second).toContain('bootstrapped Anchor ERP')
    expect(cloned).toBe(false)
    expect(registry.get('p-anchor')!.status).toBe('active')
    expect(String(t.items[0]!.fields['System.Tags'])).not.toContain('agent:blocked')
  })

  it('sends verification failures back to the agent and blocks after the cap', async () => {
    const prompts: string[] = []
    const t = setup(async (i) => (prompts.push(i.prompt), readyAgent(i)))
    t.deps.runCommand = async (cmd) => {
      if (cmd.includes('npm test')) throw new Error('1 test failed')
      return { code: 0, stdout: '', stderr: '' }
    }
    const out = await runBootstrap({ project: t.project, workItemId: 42, repoUrl: REPO }, t.deps)
    expect(out).toContain('verification still failing after 3 rounds')
    expect(prompts).toHaveLength(3)
    expect(prompts[1]).toContain('1 test failed')
  })

  it('asks once for a repo URL when there is none', async () => {
    const t = setup(readyAgent, [story(42, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild', 'System.Description': 'Make an ERP' })])
    registry.update('p-anchor', { repo_url: null })
    const p = registry.get('p-anchor')!
    expect(await runBootstrap({ project: p, workItemId: 42, repoUrl: null }, t.deps)).toContain('needs-info')
    expect(await runBootstrap({ project: p, workItemId: 42, repoUrl: null }, t.deps)).toContain('needs-info')
    expect(t.ado.writes.filter((w) => w.startsWith('comment'))).toHaveLength(1)
    expect(String(t.items[0]!.fields['System.Tags'])).toContain('agent:needs-info')
  })

  it('onboards an existing repo as a pull request touching only .agents/', async () => {
    const t = setup(async (i) => {
      expect(i.allowedPaths).toEqual(['.agents/**', 'docs/history/**'])
      mkdirSync(join(i.cwd, '.agents'), { recursive: true })
      writeFileSync(
        join(i.cwd, '.agents/project.yaml'),
        `name: YachtYo\nslug: yachtyo\nado: { project: YachtYo }\nrepo: https://github.com/acme-dev/YachtYo\ntiers:\n  - { id: backend, agent: backend, paths: [YachtYoApp/Server/**] }\nhosting: { kind: cloudrun }\n`,
      )
      return { status: 'ready', summary: 'Described the repo.', filesChanged: ['.agents/project.yaml'], costUsd: 0.5, turns: 5, subtype: 'success', report: {} }
    })
    t.git.isEmptyRepo = async () => false
    t.git.hasAppFiles = async () => true
    t.git.changedFiles = async () => ['.agents/']
    const out = await runBootstrap({ project: t.project, workItemId: 42, repoUrl: REPO }, t.deps)
    expect(out).toContain('PR https://github.com/x/pull/1')
    expect(t.deployed).toEqual([])
    expect(t.git.pushes.every((b) => b === 'agents/onboard-42')).toBe(true)
    expect(registry.get('p-anchor')!.mode).toBe('onboard')
    // Onboarding never marks the triggering story shipped: it is real work for the pipeline.
    expect(String(t.items[0]!.fields['System.Tags'])).not.toContain('agent:shipped')
    expect(t.items[0]!.fields['System.State']).toBe('Active')
    expect(t.ado.writes.some((w) => w.startsWith('comment 42'))).toBe(true)
    expect(registry.get('p-anchor')!.status).toBe('active')
  })

  it('registers an existing repo without a story', async () => {
    const t = setup(async (i) => {
      mkdirSync(join(i.cwd, '.agents'), { recursive: true })
      writeFileSync(join(i.cwd, '.agents/project.yaml'), `name: Y\nslug: y\nado: { project: Y }\nrepo: ${REPO}\ntiers:\n  - { id: b, agent: backend, paths: [src/**] }\n`)
      return { status: 'ready', summary: 'ok', filesChanged: [], costUsd: 0.1, turns: 1, subtype: 'success', report: {} }
    })
    t.git.isEmptyRepo = async () => false
    t.git.hasAppFiles = async () => true
    t.git.changedFiles = async () => ['.agents/project.yaml']
    const out = await runBootstrap({ project: t.project, workItemId: null, repoUrl: REPO }, t.deps)
    expect(out).toContain('onboarded')
    expect(t.git.pushes).toEqual(['agents/onboard-register'])
    expect(t.ado.writes).toEqual([])
    expect(registry.get('p-anchor')!.status).toBe('active')
    expect(await runBootstrap({ project: registry.get('p-anchor')!, workItemId: null, repoUrl: REPO }, t.deps)).toBe('already set up')
  })

  it('refuses to scaffold an empty repo without a story', async () => {
    const t = setup(readyAgent)
    expect(await runBootstrap({ project: t.project, workItemId: null, repoUrl: REPO }, t.deps)).toContain('registration blocked')
  })
})

describe('host-runner instances (staging and production)', () => {
  it('maps an env to a compose project, folder and secrets file', async () => {
    const { instanceOf, envOf } = await import('../host-runner/src/validate.ts')
    expect(instanceOf('shop', undefined)).toEqual({ name: 'shop', folder: 'shop', secrets: 'shop.env' })
    expect(instanceOf('shop', 'staging')).toEqual({ name: 'shop-staging', folder: 'shop', secrets: 'shop.env' })
    expect(instanceOf('shop', 'production')).toEqual({ name: 'shop', folder: 'shop.worktrees/release', secrets: 'shop.prod.env' })
    expect(envOf('')).toBeUndefined()
    expect(() => envOf('../etc')).toThrow('env must be staging or production')
  })
})
