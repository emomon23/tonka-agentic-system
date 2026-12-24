import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assignAgents } from '../src/agents/assign.js'
import { createFederatedAgents } from '../src/agents/federated.js'
import { checkHired, hireAgent, type HireRequest, type HireResult } from '../src/agents/hire.js'
import { primaryFramework } from '../src/agents/match.js'
import { findPack } from '../src/agents/packs.js'
import type { AgentRunInput, AgentRunResult } from '../src/agents/run.js'
import { createGit } from '../src/bootstrap/git.js'
import { parseProjectConfig } from '../src/project/config.js'

const silent = { info: () => undefined, warn: () => undefined }
const BUILTIN = join(import.meta.dirname, '..', 'agents')
const FRONTEND_ROLE = readFileSync(join(BUILTIN, 'frontend', 'role.md'), 'utf8')

function write(root: string, files: Record<string, string>) {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(join(root, p, '..'), { recursive: true })
    writeFileSync(join(root, p), t)
  }
}

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' }).toString().trim()

// A federated repo (bare remote + the engine's clone) seeded with generic agents and react-frontend.
async function fedRepo() {
  const root = mkdtempSync(join(tmpdir(), 'hire-'))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  const seed = join(root, 'seed')
  execFileSync('git', ['clone', '-q', remote, seed], { stdio: 'pipe' })
  write(seed, {
    'GUARDRAILS.md': '# Guardrails\n- no secrets',
    'agents/frontend/agent.yaml': 'name: frontend\nstatus: ready\nrole: frontend\n',
    'agents/frontend/role.md': FRONTEND_ROLE,
    'agents/react-frontend/agent.yaml': 'name: react-frontend\nstatus: ready\nrole: frontend\nframeworks: [react]\n',
    'agents/react-frontend/role.md': FRONTEND_ROLE,
    'agents/vue-frontend/agent.yaml': 'name: vue-frontend\nstatus: draft\nrole: frontend\nframeworks: [vue]\n',
    'agents/vue-frontend/role.md': FRONTEND_ROLE,
  })
  git(seed, 'checkout', '-q', '-b', 'main')
  git(seed, 'add', '-A')
  git(seed, 'commit', '-qm', 'seed')
  git(seed, 'push', '-q', 'origin', 'main')
  const dir = join(root, 'fed')
  const fed = createFederatedAgents({ repoUrl: remote, dir, git: createGit(), log: silent, minIntervalMs: 0 })
  await fed.sync()
  return { root, remote, seed, dir, fed, agentDirs: [join(dir, 'agents'), BUILTIN] }
}

// A recruiter that does what its role says: keeps the rules, adds a section and skills.
function recruiter(opts: { dropRule?: boolean; blocked?: boolean } = {}) {
  const calls: AgentRunInput[] = []
  const run = async (input: AgentRunInput): Promise<AgentRunResult> => {
    calls.push(input)
    let role = readFileSync(join(input.cwd, 'role.md'), 'utf8').replace('# Role: frontend implementer', '# Role: Angular frontend implementer')
    if (opts.dropRule) role = role.split('\n').filter((l) => !l.includes('Never print or write secrets')).join('\n')
    writeFileSync(join(input.cwd, 'role.md'), `${role}\n## Angular specifics\n- Standalone components, signals for local state.\n- Typed reactive forms.\n`)
    for (const s of ['angular-components', 'angular-state', 'angular-testing'])
      writeFileSync(join(input.cwd, 'skills', `${s}.md`), `# ${s}\n${'- A concrete, useful convention for Angular projects.\n'.repeat(4)}`)
    return { status: opts.blocked ? 'blocked' : 'ready', summary: 'wrote it', filesChanged: [], costUsd: 0.4, turns: 3, subtype: 'success', report: {} }
  }
  return { run, calls }
}

const angular: HireRequest = { role: 'frontend', framework: 'angular', tags: ['angular', 'node'], project: 'harbor', projectName: 'Harbor' }

describe('hiring a specialist', () => {
  it('knows which framework a tier specializes in', () => {
    expect(primaryFramework('frontend', ['node', 'react', 'vite'])).toBe('react')
    expect(primaryFramework('frontend', ['angular', 'node'])).toBe('angular')
    expect(primaryFramework('backend', ['express', 'node'])).toBe('node')
    expect(primaryFramework('backend', ['dotnet'])).toBe('dotnet')
    expect(primaryFramework('db', ['postgres'])).toBe('postgres')
    expect(primaryFramework('qa', ['playwright'])).toBeNull()
  })

  it('writes, checks and commits the new agent to the federated repo, active at once', async () => {
    const f = await fedRepo()
    const r = recruiter()
    const out = await hireAgent(angular, { fed: f.fed, runAgent: r.run, agentDirs: f.agentDirs, model: 'm', apiKey: 'k', budgetUsd: 2, scratchDir: join(f.root, 'scratch'), runsDir: join(f.root, 'runs'), log: silent })
    expect(out).toMatchObject({ name: 'angular-frontend', existing: false, costUsd: 0.4, clonedFrom: 'frontend' })
    expect(r.calls[0]).toMatchObject({ role: 'recruiter', allowedPaths: ['role.md', 'skills/*.md'], budgetUsd: 2, project: 'harbor' })
    const pack = findPack(f.agentDirs, 'angular-frontend')!
    expect(pack.manifest).toMatchObject({ status: 'ready', role: 'frontend', frameworks: ['angular'], clonedFrom: 'frontend', hiredFor: 'harbor', version: '1.0.0' })
    expect(pack.skillFiles).toHaveLength(3)
    // Pushed: the remote has it, and the scratch copy is gone.
    git(f.seed, 'pull', '-q', 'origin', 'main')
    expect(existsSync(join(f.seed, 'agents', 'angular-frontend', 'skills', 'angular-testing.md'))).toBe(true)
    expect(git(f.seed, 'log', '-1', '--format=%s')).toBe('Hire angular-frontend (frontend, angular) for Harbor')
    expect(out.commit).toBe(git(f.seed, 'rev-parse', 'HEAD'))
    expect(existsSync(join(f.root, 'scratch'))).toBe(true)
    expect(execFileSync('ls', [join(f.root, 'scratch')]).toString().trim()).toBe('')
    // Hiring it again is a no-op.
    expect(await hireAgent(angular, { fed: f.fed, runAgent: r.run, agentDirs: f.agentDirs, model: 'm', apiKey: 'k', budgetUsd: 2, scratchDir: join(f.root, 'scratch'), runsDir: join(f.root, 'runs'), log: silent })).toMatchObject({ existing: true, costUsd: 0 })
    expect(r.calls).toHaveLength(1)
  })

  it('rejects a definition that drops one of the generic role\'s rules, and commits nothing', async () => {
    const f = await fedRepo()
    const before = git(f.seed, 'rev-parse', 'HEAD')
    const deps = { fed: f.fed, runAgent: recruiter({ dropRule: true }).run, agentDirs: f.agentDirs, model: 'm', apiKey: 'k', budgetUsd: 2, scratchDir: join(f.root, 'scratch'), runsDir: join(f.root, 'runs'), log: silent }
    await expect(hireAgent(angular, deps)).rejects.toThrow(/dropped or changed 1 of the generic role's rules/)
    await expect(hireAgent(angular, { ...deps, runAgent: recruiter({ blocked: true }).run })).rejects.toThrow(/recruiter is blocked/)
    expect(git(f.dir, 'rev-parse', 'HEAD')).toBe(before)
    expect(findPack(f.agentDirs, 'angular-frontend')).toBeNull()
  })

  it('never hires over an inactive agent', async () => {
    const f = await fedRepo()
    const deps = { fed: f.fed, runAgent: recruiter().run, agentDirs: f.agentDirs, model: 'm', apiKey: 'k', budgetUsd: 2, scratchDir: join(f.root, 'scratch'), runsDir: join(f.root, 'runs'), log: silent }
    await expect(hireAgent({ ...angular, framework: 'vue' }, deps)).rejects.toThrow(/vue-frontend exists but is inactive/)
  })

  it('checks size, file names and secrets', () => {
    const w = mkdtempSync(join(tmpdir(), 'chk-'))
    write(w, { 'role.md': `${FRONTEND_ROLE}\nUse token ghp_abcdefabcdefabcdef`, 'skills/Bad Name.md': 'x', 'skills/ok-one.md': 'short' })
    const p = checkHired(w, FRONTEND_ROLE)
    expect(p.join('\n')).toMatch(/expected 3 to 5/)
    expect(p.join('\n')).toMatch(/Bad Name\.md: not a skill file name/)
    expect(p.join('\n')).toMatch(/ok-one\.md is too short/)
    expect(p.join('\n')).toMatch(/role\.md looks like it contains a secret/)
  })

  it('publishing refuses paths outside agents/, projects/ and guardrails/', async () => {
    const f = await fedRepo()
    await expect(f.fed.publish({ '.github/workflows/x.yaml': 'x' }, 'm')).rejects.toThrow(/not a federated repo path/)
    await expect(f.fed.publish({ 'agents/../x.md': 'x' }, 'm')).rejects.toThrow(/not a federated repo path/)
  })

  it('publishing survives someone else pushing first', async () => {
    const f = await fedRepo()
    write(f.seed, { 'agents/other/agent.yaml': 'name: other\n', 'agents/other/role.md': 'x' })
    git(f.seed, 'add', '-A')
    git(f.seed, 'commit', '-qm', 'someone else')
    git(f.seed, 'push', '-q', 'origin', 'main')
    const sha = await f.fed.publish({ 'guardrails/testing.md': '# Testing\n- run the tests' }, 'Add testing guardrails')
    git(f.seed, 'pull', '-q', 'origin', 'main')
    expect(git(f.seed, 'rev-parse', 'HEAD')).toBe(sha)
    expect(existsSync(join(f.seed, 'agents', 'other', 'role.md'))).toBe(true)
    expect(existsSync(join(f.seed, 'guardrails', 'testing.md'))).toBe(true)
  })
})

const PROJECT = `name: Harbor
slug: harbor
ado: { project: Harbor }
tiers:
  # layers
  - { id: db, agent: db, paths: ["db/**"] }
  - { id: backend, agent: backend, paths: ["server/src/**"] }
  - { id: frontend, agent: frontend, paths: ["web/src/**"] }
  - { id: admin, agent: frontend, paths: ["admin/src/**"] }
  - { id: qa, agent: qa, paths: ["server/tests/**"] }
database: { engine: postgres, name: h, testName: h_test }
`

function project(frontendDeps: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'assign-'))
  write(dir, {
    '.agents/project.yaml': PROJECT,
    'web/package.json': JSON.stringify({ dependencies: frontendDeps }),
    'admin/package.json': JSON.stringify({ dependencies: frontendDeps }),
    'server/package.json': JSON.stringify({ dependencies: { fastify: '5', pg: '8' } }),
  })
  return dir
}

describe('assigning agents at bootstrap', () => {
  const dirs = () => {
    const fed = mkdtempSync(join(tmpdir(), 'fedagents-'))
    write(fed, {
      'react-frontend/agent.yaml': 'name: react-frontend\nstatus: ready\nrole: frontend\nframeworks: [react]\n',
      'react-frontend/role.md': 'r',
      'node-backend/agent.yaml': 'name: node-backend\nstatus: ready\nrole: backend\nframeworks: [node]\n',
      'node-backend/role.md': 'n',
      'postgres-db/agent.yaml': 'name: postgres-db\nstatus: ready\nrole: db\nframeworks: [postgres]\n',
      'postgres-db/role.md': 'p',
    })
    return [fed, BUILTIN]
  }

  it('gives each generic tier its specialist and changes only the agent names', async () => {
    const dir = project({ react: '19' })
    const r = await assignAgents({ dir, slug: 'harbor', name: 'Harbor', agentDirs: dirs() })
    expect(r.changes.map((c) => [c.tier, c.to])).toEqual([['db', 'postgres-db'], ['backend', 'node-backend'], ['frontend', 'react-frontend'], ['admin', 'react-frontend']])
    const text = readFileSync(join(dir, '.agents/project.yaml'), 'utf8')
    expect(text).toBe(PROJECT.replace('agent: db', 'agent: postgres-db').replace('agent: backend', 'agent: node-backend').replaceAll('agent: frontend', 'agent: react-frontend'))
    expect(parseProjectConfig(text).tiers.find((t) => t.id === 'qa')!.agent).toBe('qa')
  })

  it('hires a missing specialist once, even when two tiers need it', async () => {
    const dir = project({ '@angular/core': '20' })
    const asked: HireRequest[] = []
    const hire = async (req: HireRequest): Promise<HireResult> => (asked.push(req), { name: 'angular-frontend', commit: 'abc', costUsd: 0.5, existing: false })
    const r = await assignAgents({ dir, slug: 'harbor', name: 'Harbor', agentDirs: dirs(), hire })
    expect(asked).toEqual([{ role: 'frontend', framework: 'angular', tags: ['angular', 'node'], project: 'harbor', projectName: 'Harbor' }])
    expect(r.changes.filter((c) => c.hired).map((c) => c.tier)).toEqual(['frontend', 'admin'])
    expect(r.costUsd).toBe(0.5)
    expect(r.hires).toHaveLength(1)
  })

  it('keeps the generic agent and reports the gap when hiring fails or is off', async () => {
    const dir = project({ '@angular/core': '20' })
    const hire = async (): Promise<HireResult> => {
      throw Object.assign(new Error('budget exceeded'), { costUsd: 0.3 })
    }
    const r = await assignAgents({ dir, slug: 'harbor', name: 'Harbor', agentDirs: dirs(), hire })
    expect(r.gaps).toEqual([
      { tier: 'frontend', wanted: 'angular-frontend', error: 'budget exceeded' },
      { tier: 'admin', wanted: 'angular-frontend', error: 'budget exceeded' },
    ])
    expect(r.costUsd).toBe(0.3)
    expect(parseProjectConfig(readFileSync(join(dir, '.agents/project.yaml'), 'utf8')).tiers.find((t) => t.id === 'frontend')!.agent).toBe('frontend')
    const off = await assignAgents({ dir: project({ '@angular/core': '20' }), slug: 'harbor', name: 'Harbor', agentDirs: dirs() })
    expect(off.gaps[0]).toMatchObject({ wanted: 'angular-frontend', error: 'hiring is off' })
  })

  it('leaves an agent someone chose on purpose alone', async () => {
    const dir = project({ react: '19' })
    writeFileSync(join(dir, '.agents/project.yaml'), PROJECT.replace('{ id: frontend, agent: frontend', '{ id: frontend, agent: react-frontend'))
    const r = await assignAgents({ dir, slug: 'harbor', name: 'Harbor', agentDirs: dirs() })
    expect(r.changes.map((c) => c.tier)).toEqual(['db', 'backend', 'admin'])
  })
})
