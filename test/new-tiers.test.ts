import { describe, expect, it } from 'vitest'
import { parseNewTiers, withNewTiers } from '../src/agents/newTiers.js'
import { hiredManifest, nameFor } from '../src/agents/hire.js'

const tiers = [{ id: 'db' }, { id: 'backend' }] as Parameters<typeof parseNewTiers>[1]
const YAML = 'name: H\nslug: h\nado: { project: H }\ntiers:\n  # layers\n  - { id: db, agent: postgres-db, paths: ["db/**"] }\n  - { id: backend, agent: node-backend, paths: ["server/src/**"], dependsOn: [db] }  # api\ncommands: { test: npm test }\n'

describe('new tiers from the architect', () => {
  it('keeps safe ones and says why the others were refused', () => {
    const { tiers: ok, rejected } = parseNewTiers(
      [
        { id: 'jobs', role: 'jobs', agent: 'scheduled-jobs', paths: ['server/jobs/**'], dependsOn: ['db', 'nope'], purpose: 'cron' },
        { id: 'backend', paths: ['x/**'] },
        { id: 'qa', paths: ['x/**'] },
        { id: 'a', paths: ['.agents/**'] },
        { id: 'b', paths: ['../up/**'] },
        { id: 'c', paths: ['**/*.js'] },
        { id: 'd', paths: [] },
        { id: 'Bad Id', paths: ['x'] },
      ],
      tiers,
    )
    expect(ok).toEqual([{ id: 'jobs', agent: 'scheduled-jobs', role: 'jobs', framework: undefined, paths: ['server/jobs/**'], dependsOn: ['db'], purpose: 'cron' }])
    expect(rejected).toHaveLength(4) // only the first five are looked at
    expect(rejected.join('\n')).toMatch(/backend: a tier with that id exists[\s\S]*qa: the id[\s\S]*a: path .agents\/\*\* is agent config[\s\S]*b: path ..\/up/)
    expect(parseNewTiers([{ id: 'c', paths: ['**/*.js'] }, { id: 'd', paths: [] }], tiers).rejected).toEqual(['new tier c: path **/*.js must start with a folder (not a wildcard)', 'new tier d: it needs the paths it owns'])
    expect(parseNewTiers(undefined, tiers)).toEqual({ tiers: [], rejected: [] })
    const three = parseNewTiers(['x', 'y', 'z'].map((id) => ({ id, paths: [`${id}/**`] })), tiers)
    expect(three.tiers.map((t) => t.id)).toEqual(['x', 'y'])
    expect(three.rejected).toEqual(['new tier z: at most 2 new tiers per story'])
  })

  it('adds tiers to project.yaml as text, leaving the rest exactly as it was', () => {
    const out = withNewTiers(YAML, [{ id: 'jobs', agent: 'scheduled-jobs', role: 'jobs', paths: ['server/jobs/**'], dependsOn: ['db'], purpose: 'Nightly\ncleanup' }])
    expect(out).toBe(YAML.replace('# api\n', '# api\n  # Nightly cleanup (added by the architect)\n  - { id: jobs, agent: scheduled-jobs, paths: ["server/jobs/**"], skills: [], dependsOn: [db] }\n'))
    expect(() => withNewTiers('name: H\ntiers: []\n', [])).toThrow(/no tiers list/)
  })

  it('names and describes hires for a new kind of work', () => {
    expect(nameFor({ role: 'frontend', framework: 'angular' })).toBe('angular-frontend')
    expect(nameFor({ role: 'jobs', name: 'scheduled-jobs' })).toBe('scheduled-jobs')
    expect(() => nameFor({ role: 'jobs' })).toThrow(/framework or a name/)
    const m = hiredManifest({ name: 'scheduled-jobs', role: 'jobs', clonedFrom: 'backend', project: 'harbor', purpose: 'Cron "jobs"\nnightly' })
    expect(m).toContain('description: "Cron  jobs  nightly (hired for harbor)."')
    expect(m).toContain('frameworks: []')
  })
})
