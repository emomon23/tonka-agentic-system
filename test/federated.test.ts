import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFederatedAgents, resolveAgent, withFederatedAgents } from '../src/agents/federated.js'
import { createGit } from '../src/bootstrap/git.js'
import { agentDirs } from '../src/config.js'
import type { AgentRunInput, AgentRunResult } from '../src/agents/run.js'

const silent = { warn: () => undefined, info: () => undefined }

function write(root: string, files: Record<string, string>) {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(join(root, p, '..'), { recursive: true })
    writeFileSync(join(root, p), t)
  }
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'fed-'))
  const builtIn = join(root, 'builtin')
  write(builtIn, {
    'frontend/agent.yaml': 'name: frontend\nstatus: ready\n',
    'frontend/role.md': '# Built-in frontend',
    'backend/agent.yaml': 'name: backend\nstatus: ready\n',
    'backend/role.md': '# Built-in backend',
  })
  const fed = join(root, 'fed')
  write(fed, {
    'GUARDRAILS.md': '# Guardrails\nNo secrets.',
    'guardrails/README.md': 'not a rule',
    'guardrails/testing.md': '# Testing\nWrite tests.',
    'agents/frontend/agent.yaml': 'name: frontend\nversion: 1.0.0\nstatus: ready\n',
    'agents/frontend/role.md': '# Federated frontend',
    'agents/react-frontend/agent.yaml': 'name: react-frontend\nversion: 1.2.0\nstatus: ready\nrole: frontend\nframeworks: [react]\n',
    'agents/react-frontend/role.md': '# React frontend',
    'agents/react-frontend/skills/hooks.md': '# Hooks (global)',
    'agents/react-frontend/skills/styling.md': '# Styling (global)',
    'projects/harbor/agents/react-frontend/role.append.md': 'Harbor uses Tailwind.',
    'projects/harbor/agents/react-frontend/skills/hooks.md': '# Hooks (Harbor)',
    'projects/harbor/agents/react-frontend/skills/forms.md': '# Forms (Harbor)',
    'projects/harbor/agents/react-frontend/agent.yaml': 'removeSkills: [styling]\n',
    'projects/harbor/agents/harbor-etl/agent.yaml': 'version: 0.3.0\n',
    'projects/harbor/agents/harbor-etl/role.md': '# Harbor ETL only',
    'projects/harbor/guardrails/data.md': '# Harbor data rules',
  })
  const dirs = [join(fed, 'agents'), builtIn]
  return { root, builtIn, fed, dirs }
}

describe('federated agents: resolving a definition', () => {
  it('without the federated repo, an agent is exactly the built-in pack (no guardrails)', () => {
    const f = fixture()
    const r = resolveAgent({ name: 'backend', agentDirs: [f.builtIn], federatedDir: null, project: 'harbor' })
    expect(r).toMatchObject({ source: 'built-in', prompt: '# Built-in backend', skills: [], overridden: false, commit: null })
  })

  it('the federated definition wins over the built-in one, and guardrails are added (READMEs skipped)', () => {
    const f = fixture()
    const r = resolveAgent({ name: 'frontend', agentDirs: f.dirs, federatedDir: f.fed, project: 'other', commit: 'abc123' })
    expect(r.source).toBe('federated')
    expect(r.prompt).toBe('# Federated frontend\n\n---\n# Guardrails\nNo secrets.\n\n---\n# Testing\nWrite tests.')
    expect(r.prompt).not.toContain('not a rule')
    expect(r.commit).toBe('abc123')
    // An agent only the built-in folder has still resolves (from there), with the guardrails.
    expect(resolveAgent({ name: 'backend', agentDirs: f.dirs, federatedDir: f.fed }).source).toBe('built-in')
  })

  it('project overrides: role.append, a replaced skill, a new skill, a removed skill and project guardrails', () => {
    const f = fixture()
    const r = resolveAgent({ name: 'react-frontend', agentDirs: f.dirs, federatedDir: f.fed, project: 'harbor', commit: 'c1' })
    expect(r).toMatchObject({ source: 'federated', version: '1.2.0', overridden: true })
    expect(r.prompt.startsWith('# React frontend\n\nHarbor uses Tailwind.')).toBe(true)
    expect(r.prompt).toContain('# Harbor data rules')
    expect(r.skills).toEqual([
      { name: 'hooks', text: '# Hooks (Harbor)', from: 'project' },
      { name: 'forms', text: '# Forms (Harbor)', from: 'project' },
    ])
    // Another project gets the global definition.
    const g = resolveAgent({ name: 'react-frontend', agentDirs: f.dirs, federatedDir: f.fed, project: 'other' })
    expect(g.overridden).toBe(false)
    expect(g.skills.map((s) => s.text)).toEqual(['# Hooks (global)', '# Styling (global)'])
    expect(g.prompt).not.toContain('Harbor')
  })

  it('an agent defined only for one project', () => {
    const f = fixture()
    expect(resolveAgent({ name: 'harbor-etl', agentDirs: f.dirs, federatedDir: f.fed, project: 'harbor' })).toMatchObject({ source: 'project-only', version: '0.3.0' })
    expect(resolveAgent({ name: 'harbor-etl', agentDirs: f.dirs, federatedDir: f.fed, project: 'other' }).source).toBe('none')
    expect(resolveAgent({ name: '../etc', agentDirs: f.dirs, federatedDir: f.fed, project: '../x' }).source).toBe('none')
  })

  it('agentDirs puts the federated agents first only when the repo is configured', () => {
    const base = { EXTRA_AGENTS_DIRS: [], AGENTS_DIR: './agents', ROLES_DIR: './roles', DATA_DIR: '/d' }
    expect(agentDirs(base)).toEqual(['./agents', './roles'])
    expect(agentDirs({ ...base, FEDERATED_AGENTS_REPO: 'https://github.com/x/y' })).toEqual(['/d/federated/agents', './agents', './roles'])
  })
})

const fakeResult: AgentRunResult = { status: 'ready', summary: 'ok', filesChanged: [], costUsd: 0.1, turns: 1, subtype: 'success', report: {} }

describe('federated agents: pulling the repo and the runner wrapper', () => {
  it('clones once, then fast-forwards at most every interval; a failed pull keeps the last good copy', async () => {
    const f = fixture()
    const dir = join(f.root, 'clone')
    let t = 0
    const calls: string[] = []
    let fail = false
    const git = {
      clone: async (_url: string, d: string) => {
        calls.push('clone')
        mkdirSync(join(d, '.git'), { recursive: true })
      },
      fastForward: async () => {
        calls.push('ff')
        if (fail) throw new Error('network down')
        return `sha${calls.length}`
      },
      head: async () => 'sha-head',
    }
    const fed = createFederatedAgents({ repoUrl: 'https://github.com/x/fed', dir, git, log: silent, minIntervalMs: 1000, now: () => t })
    expect(await fed.sync()).toBe('sha2')
    t = 500
    expect(await fed.sync()).toBe('sha2') // throttled
    t = 2000
    fail = true
    expect(await fed.sync()).toBe('sha2') // pull failed: last good copy
    expect(fed.status().error).toContain('network down')
    t = 4000
    fail = false
    expect(await fed.sync()).toBe('sha4')
    expect(fed.status().error).toBeNull()
    expect(calls).toEqual(['clone', 'ff', 'ff', 'ff'])
  })

  it('never blocks: no copy at all means the plain runner, with no definition', async () => {
    const seen: AgentRunInput[] = []
    const runner = async (i: AgentRunInput) => (seen.push(i), fakeResult)
    const dir = join(mkdtempSync(join(tmpdir(), 'fed-')), 'none')
    const fed = createFederatedAgents({
      repoUrl: 'https://github.com/x/fed',
      dir,
      git: {
        clone: async () => {
          throw new Error('no access')
        },
      },
      log: silent,
    })
    const out = await withFederatedAgents(runner, fed)({ role: 'frontend', cwd: '/w', prompt: 'p', allowedPaths: ['**'], agentDirs: ['./agents'], model: 'm', apiKey: 'k', budgetUsd: 1, transcriptFile: '/t.jsonl' })
    expect(seen[0]!.definition).toBeUndefined()
    expect(out.agent).toBeUndefined()
    // Not configured: the runner itself, unwrapped.
    expect(withFederatedAgents(runner, createFederatedAgents({ dir: null, git: { clone: async () => undefined }, log: silent }))).toBe(runner)
    expect(withFederatedAgents(runner, null)).toBe(runner)
  })

  it('end to end with a real git remote: an edit pushed to the repo is used by the next agent run', async () => {
    const f = fixture()
    const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' }).toString().trim()
    const remote = join(f.root, 'remote.git')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
    const work = join(f.root, 'work')
    execFileSync('git', ['clone', '-q', remote, work], { stdio: 'pipe' })
    write(work, { 'agents/react-frontend/agent.yaml': 'name: react-frontend\nversion: 1.0.0\nstatus: ready\n', 'agents/react-frontend/role.md': '# v1 role', 'GUARDRAILS.md': '# G' })
    g(work, 'add', '-A')
    g(work, 'commit', '-qm', 'v1')
    g(work, 'push', '-q', 'origin', 'HEAD:main')

    const dir = join(f.root, 'clone')
    const fed = createFederatedAgents({ repoUrl: remote, dir, git: createGit(), log: silent, minIntervalMs: 0 })
    const seen: AgentRunInput[] = []
    const run = withFederatedAgents(async (i) => (seen.push(i), fakeResult), fed)
    const input = { role: 'react-frontend', project: 'harbor', cwd: '/w', prompt: 'p', allowedPaths: ['**'], agentDirs: [join(dir, 'agents'), f.builtIn], model: 'm', apiKey: 'k', budgetUsd: 1, transcriptFile: '/t.jsonl' }
    const first = await run(input)
    expect(seen[0]!.definition!.prompt).toContain('# v1 role')
    expect(first.agent).toMatchObject({ version: '1.0.0', source: 'federated', commit: g(work, 'rev-parse', 'HEAD') })

    write(work, { 'agents/react-frontend/agent.yaml': 'name: react-frontend\nversion: 1.0.1\nstatus: ready\n', 'agents/react-frontend/role.md': '# v2 role' })
    g(work, 'commit', '-qam', 'v2')
    g(work, 'push', '-q', 'origin', 'HEAD:main')
    const second = await run(input)
    expect(seen[1]!.definition!.prompt).toContain('# v2 role')
    expect(second.agent).toMatchObject({ version: '1.0.1', commit: g(work, 'rev-parse', 'HEAD') })
  })
})
