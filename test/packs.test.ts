import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findPack, listPacks, rolePrompt } from '../src/agents/packs.js'

const BUILTIN = join(__dirname, '..', 'agents')

function pack(dir: string, name: string, yaml: string, role: string, skills: Record<string, string> = {}) {
  mkdirSync(join(dir, name, 'skills'), { recursive: true })
  writeFileSync(join(dir, name, 'agent.yaml'), yaml)
  writeFileSync(join(dir, name, 'role.md'), role)
  for (const [f, t] of Object.entries(skills)) writeFileSync(join(dir, name, 'skills', f), t)
}

describe('agent packs', () => {
  it('ships every built-in role as a ready pack', () => {
    const names = listPacks([BUILTIN]).map((p) => p.manifest.name).sort()
    expect(names).toEqual(['architect', 'backend', 'bootstrap', 'db', 'devops', 'frontend', 'qa', 'recruiter'])
    for (const p of listPacks([BUILTIN])) expect(p.manifest.status).toBe('ready')
    expect(rolePrompt([BUILTIN], 'architect').prompt).toContain('# Role: architect')
  })

  it("lets a team's pack replace a built-in one and add new ones", () => {
    const team = mkdtempSync(join(tmpdir(), 'packs-'))
    pack(team, 'qa', 'name: qa\nstatus: ready\n', 'team qa', { 'b.md': 'B', 'a.md': 'A' })
    pack(team, 'webforms', 'name: webforms\nstacks: [aspnet-webforms]\ndetect: ["*.aspx"]\n', 'webforms role')
    const dirs = [team, BUILTIN]
    expect(rolePrompt(dirs, 'qa').prompt).toBe('team qa')
    expect(rolePrompt(dirs, 'qa').skillFiles.map((f) => f.slice(-4))).toEqual(['a.md', 'b.md'])
    expect(rolePrompt(dirs, 'backend').prompt).toContain('backend')
    const wf = findPack(dirs, 'webforms')!
    expect(wf.manifest).toMatchObject({ status: 'draft', stacks: ['aspnet-webforms'], detect: ['*.aspx'] })
    expect(listPacks(dirs)).toHaveLength(9)
  })

  it('still reads the legacy roles/<name>.md layout, and rejects odd names', () => {
    const legacy = mkdtempSync(join(tmpdir(), 'roles-'))
    writeFileSync(join(legacy, 'ops.md'), 'old ops role')
    expect(rolePrompt([BUILTIN, legacy], 'ops').prompt).toBe('old ops role')
    expect(rolePrompt([BUILTIN], '../etc/passwd').prompt).toBe('')
    expect(rolePrompt([BUILTIN], 'nope').prompt).toBe('')
  })

  it('a specialist that cannot be found falls back to the generic agent for its role', () => {
    expect(rolePrompt([BUILTIN], 'react-frontend').prompt).toBe(rolePrompt([BUILTIN], 'frontend').prompt)
    expect(rolePrompt([BUILTIN], 'react-frontend-with-redux').prompt).toContain('# Role: frontend')
    expect(rolePrompt([BUILTIN], 'postgres-db').prompt).toBe(rolePrompt([BUILTIN], 'db').prompt)
    expect(rolePrompt([BUILTIN], 'angular-thing').prompt).toBe('')
  })

  it('refuses a pack whose name does not match its folder', () => {
    const d = mkdtempSync(join(tmpdir(), 'bad-'))
    pack(d, 'one', 'name: two\n', 'x')
    expect(() => findPack([d], 'one')).toThrow(/does not match/)
  })
})
