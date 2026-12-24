import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bestAgent, detectTier } from '../src/agents/match.js'
import { applyMigration, planMigration, withTierAgents } from '../src/agents/migrate.js'
import { listPacks } from '../src/agents/packs.js'
import { parseProjectConfig } from '../src/project/config.js'

function write(root: string, files: Record<string, string>) {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(join(root, p, '..'), { recursive: true })
    writeFileSync(join(root, p), t)
  }
}

const YAML = `name: Harbor
slug: harbor
ado: { project: Harbor }
# the layers
tiers:
  - { id: db, agent: db, paths: ["db/**"], skills: [postgres-migrations] }
  - { id: backend, agent: backend, paths: ["server/src/**"], skills: [node-api], dependsOn: [db] }
  - { id: frontend, agent: frontend, paths: ["web/src/**", "web/index.html"], skills: [react-web] }
  - { id: qa, agent: qa, paths: ["server/tests/**"] }
database: { engine: postgres, name: harbor_dev, testName: harbor_test }
`

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mig-'))
  const builtIn = join(root, 'builtin')
  const fed = join(root, 'fed')
  const role = (n: string) => `# Role: ${n} implementer\nRules.`
  for (const n of ['frontend', 'backend', 'db', 'qa']) {
    write(builtIn, { [`${n}/agent.yaml`]: `name: ${n}\nstatus: ready\n`, [`${n}/role.md`]: role(n) })
    write(fed, { [`agents/${n}/agent.yaml`]: `name: ${n}\nstatus: ready\nrole: ${n}\n`, [`agents/${n}/role.md`]: role(n) })
  }
  write(fed, {
    'GUARDRAILS.md': '# Guardrails',
    'agents/react-frontend/agent.yaml': 'name: react-frontend\nstatus: ready\nrole: frontend\nframeworks: [react]\n',
    'agents/react-frontend/role.md': role('frontend'),
    'agents/react-frontend-with-redux/agent.yaml': 'name: react-frontend-with-redux\nstatus: ready\nrole: frontend\nframeworks: [react]\ntraits: [redux]\n',
    'agents/react-frontend-with-redux/role.md': '# Redux specialist',
    'agents/angular-frontend/agent.yaml': 'name: angular-frontend\nstatus: draft\nrole: frontend\nframeworks: [angular]\n',
    'agents/angular-frontend/role.md': '# Angular',
    'agents/node-backend/agent.yaml': 'name: node-backend\nstatus: ready\nrole: backend\nframeworks: [node]\n',
    'agents/node-backend/role.md': role('backend'),
    'agents/postgres-db/agent.yaml': 'name: postgres-db\nstatus: ready\nrole: db\nframeworks: [postgres]\n',
    'agents/postgres-db/role.md': '# Postgres specialist, changed',
  })
  const proj = join(root, 'harbor')
  write(proj, {
    '.agents/project.yaml': YAML,
    'web/package.json': JSON.stringify({ dependencies: { react: '19', 'react-dom': '19' }, devDependencies: { vite: '7' } }),
    'server/package.json': JSON.stringify({ dependencies: { fastify: '5', pg: '8' } }),
  })
  const dirs = [join(fed, 'agents'), builtIn]
  return { root, builtIn, fed, proj, dirs }
}

describe('best-match agents', () => {
  it('detects what each tier is built with', () => {
    const f = fixture()
    const cfg = parseProjectConfig(YAML)
    const tags = (id: string) => detectTier(f.proj, cfg, cfg.tiers.find((t) => t.id === id)!)
    // Only the db tier gets the project's database engine; the backend's comes from its pg driver.
    expect(tags('frontend')).toEqual(['node', 'react', 'vite'])
    expect(tags('backend')).toEqual(['fastify', 'node', 'postgres'])
    expect(tags('db')).toEqual(['postgres'])
    expect(tags('qa')).toEqual(['fastify', 'node', 'postgres'])
  })

  it('picks the most specific ready specialist; generic and draft agents never win', () => {
    const packs = listPacks(fixture().dirs)
    expect(bestAgent('frontend', ['react', 'vite'], packs).agent).toBe('react-frontend')
    expect(bestAgent('frontend', ['react', 'redux'], packs).agent).toBe('react-frontend-with-redux')
    expect(bestAgent('frontend', ['angular'], packs).agent).toBeNull() // draft
    expect(bestAgent('qa', ['vitest'], packs).agent).toBeNull()
  })
})

describe('moving projects onto specialists', () => {
  it('dry run: proposes specialists and checks each one against today\'s agent', () => {
    const f = fixture()
    const [plan] = planMigration({ projects: [{ ado_project_id: 'p1', name: 'Harbor', slug: 'harbor', folder: f.proj }], agentDirs: f.dirs, builtInDirs: [f.builtIn], federatedDir: f.fed })
    expect(plan!.changes.map((c) => [c.tier, c.from, c.to, c.sameAsCurrent, c.todayPlusGuardrails])).toEqual([
      ['db', 'db', 'postgres-db', false, false], // changed role: not the same as today
      ['backend', 'backend', 'node-backend', true, true],
      ['frontend', 'frontend', 'react-frontend', true, true],
    ])
    expect(plan!.kept).toEqual([{ tier: 'qa', agent: 'qa', tags: ['fastify', 'node', 'postgres'], reason: 'no specialist for qa with fastify, node, postgres' }])
  })

  it('keeps comments and layout when it changes the tiers\' agents', () => {
    const out = withTierAgents(YAML, { frontend: 'react-frontend', backend: 'node-backend' })
    expect(out).toContain('# the layers')
    expect(out).toBe(YAML.replace('agent: frontend', 'agent: react-frontend').replace('agent: backend', 'agent: node-backend'))
    expect(parseProjectConfig(out).tiers.map((t) => t.agent)).toEqual(['db', 'node-backend', 'react-frontend', 'qa'])
  })

  it('applies only changes that are the same as today, one commit per project', async () => {
    const f = fixture()
    const [plan] = planMigration({ projects: [{ ado_project_id: 'p1', name: 'Harbor', slug: 'harbor', folder: f.proj }], agentDirs: f.dirs, builtInDirs: [f.builtIn], federatedDir: f.fed })
    const commits: { message: string; content: string }[] = []
    const git = {
      fetch: async () => undefined,
      readAtRef: async () => YAML,
      commitFileToBase: async (_d: string, _b: string, _p: string, content: string, message: string) => (commits.push({ message, content }), 'abc12345'),
    }
    await expect(applyMigration(plan!, git)).rejects.toThrow(/postgres-db differ/)
    expect(commits).toHaveLength(0)
    plan!.changes = plan!.changes.filter((c) => c.sameAsCurrent)
    expect(await applyMigration(plan!, git)).toBe('abc12345')
    expect(commits[0]!.message).toBe('Agents: assign specialist agents (backend: backend -> node-backend, frontend: frontend -> react-frontend)')
    expect(parseProjectConfig(commits[0]!.content).tiers.map((t) => t.agent)).toEqual(['db', 'node-backend', 'react-frontend', 'qa'])
  })
})
