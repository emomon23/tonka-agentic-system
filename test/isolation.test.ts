// Phase B of the security review: agents run as their own user, the engine never follows a
// symlink an agent planted, and stories waiting for approval are left alone.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { asAgent, initIsolation, setIsolation, spawnAgentProcess } from '../src/agents/isolation.js'
import { agentEnv } from '../src/agents/run.js'
import { decide, TAGS } from '../src/orchestrator/state.js'
import { run } from '../src/util/exec.js'
import { readInside, UnsafePathError, writeInside } from '../src/util/safefs.js'

afterEach(() => setIsolation({ enabled: false, reason: 'test' }))

describe('agent isolation', () => {
  it('is off (with a reason) when the helper is missing, and refuses to start when required', () => {
    expect(initIsolation('auto', '/nonexistent/run-as-agent')).toMatchObject({ enabled: false })
    expect(() => initIsolation('required', '/nonexistent/run-as-agent')).toThrow(/required/)
    expect(initIsolation('off')).toMatchObject({ enabled: false, reason: 'AGENT_ISOLATION=off' })
  })

  it('refuses a helper that does not switch user', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iso-'))
    const fake = join(dir, 'run-as-agent')
    // Reports a uid other than the agent's whatever user runs the tests (CI runners are 1001).
    writeFileSync(fake, '#!/bin/sh\n[ "$1" = id ] && { echo 4242; exit 0; }\nexec "$@"\n')
    chmodSync(fake, 0o755)
    expect(initIsolation('auto', fake).enabled).toBe(false)
    expect(() => initIsolation('required', fake)).toThrow(/did not switch/)
  })

  it('wraps agent processes and project commands with the helper when on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'iso-'))
    const fake = join(dir, 'helper')
    writeFileSync(fake, `#!/bin/sh\necho "as-agent:$*" > ${dir}/called\nexec "$@"\n`)
    chmodSync(fake, 0o755)
    expect(asAgent('node', ['x'])).toEqual({ cmd: 'node', args: ['x'] })
    setIsolation({ enabled: true, helper: fake, reason: 'test' })
    expect(asAgent('node', ['x'])).toEqual({ cmd: fake, args: ['node', 'x'] })
    expect(agentEnv('k').HOME).toBe('/home/agent')
    await run('echo', ['hi'], { asAgent: true })
    expect(readFileSync(join(dir, 'called'), 'utf8')).toBe('as-agent:echo hi\n')
    const child = spawnAgentProcess({ command: 'true', args: [], env: { PATH: process.env.PATH }, signal: new AbortController().signal })
    await new Promise((r) => (child as unknown as NodeJS.EventEmitter).once('exit', r))
    expect(readFileSync(join(dir, 'called'), 'utf8')).toBe('as-agent:true\n')
    // Engine commands stay the engine's.
    await run('echo', ['engine'])
    expect(readFileSync(join(dir, 'called'), 'utf8')).toBe('as-agent:true\n')
  })
})

describe('files in agent-writable folders', () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'safefs-'))
    const secret = join(mkdtempSync(join(tmpdir(), 'secret-')), 'env')
    writeFileSync(secret, 'ADO_PAT=do-not-leak')
    mkdirSync(join(root, 'docs', 'contracts'), { recursive: true })
    return { root, secret }
  }

  it('reads and writes normal files', async () => {
    const { root } = setup()
    await writeInside(root, 'docs/history/story-1.md', 'hello')
    expect(await readInside(root, 'docs/history/story-1.md')).toBe('hello')
    await writeInside(root, 'docs/history/story-1.md', 'hi')
    expect(await readInside(root, 'docs/history/story-1.md')).toBe('hi')
  })

  it('never reads through a symlinked file or folder', async () => {
    const { root, secret } = setup()
    symlinkSync(secret, join(root, 'docs/contracts/story-1.md'))
    await expect(readInside(root, 'docs/contracts/story-1.md')).rejects.toThrow(UnsafePathError)
    symlinkSync(join(secret, '..'), join(root, 'linked'))
    await expect(readInside(root, 'linked/env')).rejects.toThrow(UnsafePathError)
    await expect(readInside(root, '../outside')).rejects.toThrow(UnsafePathError)
  })

  it('never writes through a symlink (and leaves its target untouched)', async () => {
    const { root, secret } = setup()
    mkdirSync(join(root, 'docs/history'))
    symlinkSync(secret, join(root, 'docs/history/story-1.md'))
    await expect(writeInside(root, 'docs/history/story-1.md', 'x')).rejects.toThrow(UnsafePathError)
    symlinkSync(join(secret, '..'), join(root, 'docs/evil'))
    await expect(writeInside(root, 'docs/evil/env', 'x')).rejects.toThrow(UnsafePathError)
    expect(readFileSync(secret, 'utf8')).toBe('ADO_PAT=do-not-leak')
  })
})

describe('stories waiting for approval', () => {
  it('are never worked on, whatever else they are tagged', () => {
    const story = { id: 1, kind: 'story', type: 'User Story', state: 'Active', stateKind: 'active', tags: ['autobuild', TAGS.needsApproval], title: 't', description: '', acceptance: '', project: 'P' }
    expect(decide(story as never, { tag: 'autobuild', state: 'Active' })).toEqual({ action: 'none', reason: 'waiting for approval (agent:needs-approval)' })
    expect(decide({ ...story, tags: ['autobuild'] } as never, { tag: 'autobuild', state: 'Active' }).action).not.toBe('none')
  })
})
