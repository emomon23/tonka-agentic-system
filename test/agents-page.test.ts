import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { agentDetail, agentOfStep, agentsListHtml, buildAgents } from '../src/portal/agents.js'
import { agentDetailHtml, projectAgentBlock } from '../src/portal/agentEditor.js'
import type { StepLog } from '../src/steps.js'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agents-page-'))
  const builtIn = join(root, 'agents')
  const pack = (name: string, yaml: string, role: string, skills: Record<string, string> = {}) => {
    mkdirSync(join(builtIn, name, 'skills'), { recursive: true })
    writeFileSync(join(builtIn, name, 'agent.yaml'), yaml)
    writeFileSync(join(builtIn, name, 'role.md'), role)
    for (const [f, t] of Object.entries(skills)) writeFileSync(join(builtIn, name, 'skills', f), t)
  }
  pack('backend', 'name: backend\ndescription: "Server side"\nversion: 1.2.0\nstatus: ready\n', '# Backend role\nFollow the <contract>.', { 'api-style.md': '# API style\nUse REST.' })
  pack('architect', 'name: architect\ndescription: "Plans stories"\nstatus: ready\n', '# Architect')
  pack('ux', 'name: ux\ndescription: "Draft UX agent"\nstatus: draft\n', '# UX')
  const proj = join(root, 'harbor')
  mkdirSync(join(proj, '.agents', 'skills'), { recursive: true })
  writeFileSync(
    join(proj, '.agents', 'project.yaml'),
    'name: Harbor\nslug: harbor\nado: { project: Harbor }\ntiers:\n  - { id: api, agent: backend, paths: ["app/**"], skills: [dotnet, missing-one] }\n',
  )
  writeFileSync(join(proj, '.agents', 'skills', 'dotnet.md'), '# .NET\nRun dotnet test.')
  const now = Date.parse('2026-12-20T12:00:00Z')
  const at = (minAgo: number) => new Date(now - minAgo * 60000).toISOString()
  const steps: (StepLog & { agent?: string })[] = [
    { name: 'architect', startedAt: at(100), finishedAt: at(96), status: 'ok', costUsd: 0.5, model: 'claude-opus-5-5' },
    { name: 'api', startedAt: at(90), finishedAt: at(80), status: 'ok', costUsd: 1.5, tokens: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 } },
    { name: 'checks', startedAt: at(79), finishedAt: at(78), status: 'failed', error: 'tests failed' },
    { name: 'fix1-api', startedAt: at(70), finishedAt: at(60), status: 'blocked', costUsd: 1, error: 'cannot fix' },
    { name: 'resolve-conflicts', agent: 'backend', startedAt: at(10), status: 'running' },
  ]
  const input = {
    dirs: [builtIn],
    builtInDir: builtIn,
    model: 'claude-opus-5-5',
    projects: [{ id: 'p1', name: 'Harbor', slug: 'harbor', folder: proj }],
    runs: [{ projectId: 'p1', project: 'Harbor', workItemId: 7, title: 'Add <invoices>', kind: 'story' as const, steps }],
    now,
  }
  return { input, builtIn }
}

describe('Agents page', () => {
  it('lists every pack with status, version, projects, skills and a run report', () => {
    const { input } = fixture()
    const list = buildAgents(input)
    expect(list.map((a) => a.name)).toEqual(['architect', 'backend', 'ux'])
    const be = list.find((a) => a.name === 'backend')!
    expect(be).toMatchObject({ active: true, version: '1.2.0', source: 'built-in' })
    expect(be.fingerprint).toMatch(/^[0-9a-f]{8}$/)
    expect(be.packSkills.map((s) => s.name)).toEqual(['api-style'])
    expect(be.uses).toHaveLength(1)
    expect(be.uses[0]!.tiers).toEqual(['api'])
    expect(be.uses[0]!.skills.map((s) => [s.name, !!s.missing])).toEqual([['dotnet', false], ['missing-one', true]])
    // api (ok), fix1-api (blocked), resolve-conflicts (running); the checks step isn't an agent run.
    expect(be.report).toMatchObject({ runs: 3, ok: 1, blocked: 1, running: 1, successRate: 50, costUsd: 2.5, stories: 1, runs30d: 3 })
    expect(be.report.last?.step).toBe('resolve-conflicts')
    expect(be.report.tokens.input).toBe(1000)
    const arch = list.find((a) => a.name === 'architect')!
    expect(arch.version).toBe('1.0.0')
    expect(arch.uses.map((u) => u.project)).toEqual(['Harbor']) // runs on every story
    expect(arch.report).toMatchObject({ runs: 1, ok: 1, successRate: 100, models: ['claude-opus-5-5'] })
    const ux = list.find((a) => a.name === 'ux')!
    expect(ux).toMatchObject({ active: false, uses: [] })
    expect(ux.report.runs).toBe(0)
  })

  it('the version fingerprint changes when the role changes', () => {
    const { input, builtIn } = fixture()
    const before = buildAgents(input).find((a) => a.name === 'backend')!.fingerprint
    writeFileSync(join(builtIn, 'backend', 'role.md'), '# Backend role v2')
    expect(buildAgents(input).find((a) => a.name === 'backend')!.fingerprint).not.toBe(before)
  })

  it('works out the agent of older steps from their names', () => {
    const tiers = new Map([['api', 'backend']])
    const names = new Set(['backend', 'qa'])
    const s = (name: string): StepLog => ({ name, startedAt: '', status: 'ok' })
    expect(agentOfStep(s('architect-finish'), tiers, names)).toBe('architect')
    expect(agentOfStep(s('qa'), tiers, names)).toBe('qa')
    expect(agentOfStep(s('fix2-api+web'), tiers, names)).toBe('backend')
    expect(agentOfStep(s('bootstrap agent (round 1)'), tiers, names)).toBe('bootstrap')
    expect(agentOfStep(s('build-api'), tiers, names)).toBe('backend')
    expect(agentOfStep(s('build-qa'), tiers, names)).toBe('qa')
    expect(agentOfStep(s('qa-run'), tiers, names)).toBe('qa')
    expect(agentOfStep(s('deploy'), tiers, names)).toBeNull()
  })

  it('pages escape everything and show the role and each skill to read', () => {
    const { input } = fixture()
    const list = buildAgents(input)
    const listHtml = agentsListHtml('Acme', list)
    expect(listHtml).toContain('href="/agents/backend"')
    expect(listHtml).toContain('Inactive (draft)')
    const d = agentDetail(list, input.dirs, 'backend')!
    const html = agentDetailHtml('Acme', d)
    expect(html).toContain('Follow the &lt;contract&gt;.')
    expect(html).toContain('# API style')
    expect(html).toContain('Run dotnet test.')
    expect(html).toContain('file missing')
    expect(html).toContain('#7 Add &lt;invoices&gt;')
    expect(html).not.toContain('<invoices>')
    expect(agentDetail(list, input.dirs, 'nope')).toBeNull()
  })

  it("a project's version of an agent: As Is, or its own role and skills to edit and remove", () => {
    const global = { role: { name: 'role', text: '# global', hash: 'g1' }, skills: [{ name: 'api', text: '# API', hash: 'a1' }] }
    const base = { projectId: 'p1', name: 'Harbor', slug: 'harbor', tiers: ['frontend'], repoSkills: [{ name: 'web', file: '.agents/skills/web.md', text: '# web' }] }
    const none = { role: null, roleHash: '', append: null, skills: [], removeSkills: [] }
    const asIs = projectAgentBlock('react-frontend', { ...base, override: none }, global, true)
    expect(asIs).toContain('<b>Role:</b> As Is')
    expect(asIs).toContain('<b>Skills for this project:</b> As Is')
    expect(asIs).toContain('Change the role for this project')
    expect(asIs).toContain('Add a skill for Harbor')
    expect(asIs).toContain('Conventions from the project')
    const own = projectAgentBlock('react-frontend', { ...base, override: { ...none, role: '# Harbor role', roleHash: 'h1', skills: [{ name: 'api', text: '# Harbor API', hash: 'b1' }, { name: 'forms', text: '# Forms', hash: 'c1' }] } }, global, true)
    expect(own).toContain('Own role for Harbor')
    expect(own).toContain('Use the global role')
    expect(own).toContain('replaces the global skill')
    expect(own).toContain('project only')
    expect(own).toContain('Click again to remove forms')
    expect(own).toContain('&quot;projectId&quot;:&quot;p1&quot;')
    const readOnly = projectAgentBlock('react-frontend', { ...base, override: none }, global, false)
    expect(readOnly).not.toContain('<form')
  })
})
