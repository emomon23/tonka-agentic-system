import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parsePlaybook } from '../src/playbooks.js'
import { createRunbooks } from '../src/runbooks.js'

const DEMO = '---\nname: demo\ntitle: Build a demo\ndescription: A demo.\nroles: [owner, admin]\ntriggers: ["build a demo"]\n---\n# Demo\nAsk one question.'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'rb-'))
  const builtInDir = join(root, 'builtin')
  mkdirSync(builtInDir)
  writeFileSync(join(builtInDir, 'demo.md'), DEMO)
  const rb = createRunbooks({ builtInDir, dir: join(root, 'data', 'runbooks') })
  return { rb, root, dir: join(root, 'data', 'runbooks') }
}
const input = { name: 'onboard-client', title: 'Onboard a client', description: 'Set up a new client account.', roles: ['owner', 'admin', 'bogus'], triggers: ['onboard a client', ' ', 'onboard a client'], body: '# Onboard\r\nAsk for their email.' }

describe('runbooks', () => {
  it('creates, edits and deletes your own runbooks, in the format the connector reads', () => {
    const t = setup()
    expect(t.rb.list().runbooks.map((r) => [r.name, r.source])).toEqual([['demo', 'built-in']])
    const { runbook, created } = t.rb.save(input, '')
    expect(created).toBe(true)
    expect(runbook).toMatchObject({ name: 'onboard-client', roles: ['owner', 'admin'], triggers: ['onboard a client'], body: '# Onboard\nAsk for their email.', source: 'yours' })
    expect(parsePlaybook(readFileSync(join(t.dir, 'onboard-client.md'), 'utf8')).title).toBe('Onboard a client')
    expect(t.rb.playbooks().map((p) => p.name)).toEqual(['demo', 'onboard-client'])
    expect(() => t.rb.save(input, '')).toThrow(/already a runbook called onboard-client/)
    const saved = t.rb.save({ ...input, title: 'Onboard a new client' }, runbook.hash).runbook
    expect(() => t.rb.save({ ...input, title: 'Mine' }, runbook.hash)).toThrow(/changed by someone else/)
    expect(t.rb.remove('onboard-client', saved.hash)).toBe('removed')
    expect(existsSync(join(t.dir, 'onboard-client.md'))).toBe(false)
  })

  it('edits a built-in as your own version, resets it, deletes and restores it', () => {
    const t = setup()
    const demo = t.rb.get('demo')!
    const edited = t.rb.save({ name: 'demo', title: 'My demo', description: 'Mine.', roles: ['owner'], triggers: [], body: 'Different.' }, demo.hash).runbook
    expect(edited.source).toBe('edited')
    expect(t.rb.remove('demo', edited.hash)).toBe('reset')
    expect(t.rb.get('demo')!.title).toBe('Build a demo')
    expect(t.rb.remove('demo', t.rb.get('demo')!.hash)).toBe('hidden')
    expect(t.rb.playbooks()).toEqual([])
    expect(t.rb.list().deleted.map((p) => p.name)).toEqual(['demo'])
    t.rb.restore('demo')
    expect(t.rb.playbooks().map((p) => p.name)).toEqual(['demo'])
    expect(() => t.rb.restore('demo')).toThrow(/not a deleted/)
  })

  it('refuses bad input', () => {
    const t = setup()
    expect(() => t.rb.save({ ...input, name: 'Bad Name' }, '')).toThrow(/lowercase/)
    expect(() => t.rb.save({ ...input, roles: [] }, '')).toThrow(/who can use it/)
    expect(() => t.rb.save({ ...input, body: '  ' }, '')).toThrow(/instructions/)
    expect(() => t.rb.save({ ...input, description: '' }, '')).toThrow(/what it does/)
    expect(() => t.rb.remove('nope', 'x')).toThrow(/No runbook/)
  })
})
