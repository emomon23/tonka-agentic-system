import { describe, expect, it } from 'vitest'

describe('new-project defaults from the installer', () => {
  it('turns on staging and sets the merge mode in the starter project.yaml', async () => {
    const { applyNewProjectDefaults } = await import('../src/bootstrap/index.js')
    const { mkdtempSync, copyFileSync, readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const f = join(mkdtempSync(join(tmpdir(), 'nd-')), 'project.yaml')
    copyFileSync('templates/stacks/react-node-postgres/.agents/project.yaml', f)
    await applyNewProjectDefaults(f, { merge: 'pr', staging: true })
    const y = readFileSync(f, 'utf8')
    expect(y).toContain('hosting: { kind: local, staging: true }')
    expect(y).toContain('merge: { mode: pr, approval: phone }')
  })
})
