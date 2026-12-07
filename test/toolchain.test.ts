import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadStacks, type Stack } from '../src/toolchain/catalog.js'
import { detectStacks, stacksFromText } from '../src/toolchain/detect.js'
import { createToolchainCheck, describeToolchain, prepareToolchain } from '../src/toolchain/index.js'
import { parseProjectConfig } from '../src/project/config.js'
import { sh } from '../src/util/exec.js'

const BUILT_IN = loadStacks([join(import.meta.dirname, '../stacks')])
const AGENTS = [join(import.meta.dirname, '../agents')]

function repo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-'))
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true })
    writeFileSync(join(dir, f), body)
  }
  return dir
}

const stack = (s: Partial<Stack> & { id: string }): Stack => ({ name: s.id, aliases: [], detect: [], agents: [], toolchain: [], ...s })

describe('stack catalog', () => {
  it('loads every built-in stack, each with ready agents (except the Web Forms example) and a way to get its tools', () => {
    expect(BUILT_IN.map((s) => s.id).sort()).toEqual(['aspnet-webforms', 'dotnet', 'go', 'java', 'node', 'php', 'python', 'ruby'])
    for (const s of BUILT_IN) {
      expect(s.toolchain.length, s.id).toBeGreaterThan(0)
      for (const t of s.toolchain) expect(t.image || t.install, `${s.id}: ${t.name}`).toBeTruthy()
    }
  })

  it('lets a team folder replace a built-in stack and add new ones; rejects an id that does not match its file', () => {
    const team = mkdtempSync(join(tmpdir(), 'stacks-'))
    writeFileSync(join(team, 'node.yaml'), 'id: node\nname: Node (team)\ndetect: [package.json]\n')
    writeFileSync(join(team, 'cobol.yaml'), 'id: cobol\nname: COBOL\ndetect: ["*.cbl"]\nagents: [cobol]\n')
    const all = loadStacks([team, join(import.meta.dirname, '../stacks')])
    expect(all.find((s) => s.id === 'node')!.name).toBe('Node (team)')
    expect(all.some((s) => s.id === 'cobol')).toBe(true)
    writeFileSync(join(team, 'bad.yaml'), 'id: other\nname: X\n')
    expect(() => loadStacks([team])).toThrow(/does not match the file name/)
  })

  it('accepts stacks in .agents/project.yaml', () => {
    const yaml = 'name: Shop\nslug: shop\ntracker: { project: Shop }\nstacks: [dotnet, node]\ntiers:\n  - { id: api, agent: backend, paths: ["src/**"] }\n'
    expect(parseProjectConfig(yaml).stacks).toEqual(['dotnet', 'node'])
  })
})

describe('stack detection', () => {
  it('finds stacks from build files at any depth, ignoring dependency and build folders', () => {
    const dir = repo({
      'package.json': '{}',
      'src/Api/Api.csproj': '<Project/>',
      'node_modules/x/pom.xml': '',
      'tools/bin/go.mod': '',
      'packages/web/requirements.txt': '',
    })
    expect(detectStacks(dir, BUILT_IN).sort()).toEqual(['dotnet', 'node', 'python'])
    expect(detectStacks(repo({ 'Default.aspx': '', 'Web.config': '' }), BUILT_IN)).toEqual(['aspnet-webforms'])
    expect(detectStacks(repo({ 'README.md': '# hi' }), BUILT_IN)).toEqual([])
  })

  it('reads stacks from the free text of a create_project request', () => {
    expect(stacksFromText('Python FastAPI back end with a React front end', BUILT_IN).sort()).toEqual(['node', 'python'])
    expect(stacksFromText('ASP.NET Web Forms on .NET Framework 4.8', BUILT_IN)).toContain('aspnet-webforms')
    expect(stacksFromText('C# ASP.NET Core API', BUILT_IN)).toEqual(['dotnet'])
    expect(stacksFromText('Ruby on Rails', BUILT_IN)).toEqual(['ruby'])
    expect(stacksFromText('a nice app', BUILT_IN)).toEqual([])
  })
})

describe('toolchain resolver', () => {
  const runDir = () => mkdtempSync(join(tmpdir(), 'run-'))
  const local = (ok: string[]) => async (check: string) => ok.some((o) => check.startsWith(o))

  it('uses local tools when present (no env, nothing written)', async () => {
    const dir = repo({ 'package.json': '{}', 'App.csproj': '' })
    const r = await prepareToolchain(dir, { runDir: runDir() }, { stacks: BUILT_IN, agentDirs: AGENTS, checkLocal: local(['node', 'dotnet']) })
    expect(r).toMatchObject({ stacks: ['dotnet', 'node'], env: {} })
    expect(r.blocked).toBeUndefined()
    expect(describeToolchain(r)).toBe('.NET SDK: in the agents image; Node.js: in the agents image')
  })

  it('runs a missing tool from its image: writes shims and gets a ticket for the project folder', async () => {
    const dir = repo({ Gemfile: '' })
    const rd = runDir()
    const tickets: [string, string[]][] = []
    const r = await prepareToolchain(dir, { runDir: rd }, {
      stacks: BUILT_IN,
      agentDirs: AGENTS,
      checkLocal: local([]),
      execTicket: async (root, images) => (tickets.push([root, images]), { url: 'http://host-runner:4000', ticket: 'abc' }),
    })
    expect(r.blocked).toBeUndefined()
    expect(tickets).toEqual([[dir, ['ruby:3.3-bookworm']]])
    expect(r.report[0]).toMatchObject({ stack: 'ruby', how: 'docker', image: 'ruby:3.3-bookworm' })
    const bin = join(rd, 'toolchain-bin')
    expect(r.env).toMatchObject({ TOOLCHAIN_BIN: bin, TOOLCHAIN_EXEC_URL: 'http://host-runner:4000', TOOLCHAIN_TICKET: 'abc' })
    expect(r.env.PATH!.startsWith(`${bin}:`)).toBe(true)
    for (const b of ['ruby', 'bundle', 'gem', 'rake', 'rails']) expect(existsSync(join(bin, b))).toBe(true)
    expect(readFileSync(join(bin, 'bundle'), 'utf8')).toContain('"ruby:3.3-bookworm" "bundle" "$@"')
  })

  it('blocks with install steps when a tool is missing and has no image (or host-runner cannot run images)', async () => {
    const dir = repo({ 'go.mod': '' })
    const r = await prepareToolchain(dir, { runDir: runDir() }, { stacks: BUILT_IN, agentDirs: AGENTS, checkLocal: local([]) })
    expect(r.blocked).toContain('Go needs Go, which is not available here. https://go.dev/dl/')
  })

  it('blocks with the /new-agent hint when a stack has no ready agent pack', async () => {
    const dir = repo({ 'Default.aspx': '' })
    const r = await prepareToolchain(dir, { runDir: runDir() }, { stacks: BUILT_IN, agentDirs: AGENTS, checkLocal: local(['msbuild']) })
    expect(r.blocked).toContain('No ready agent pack for ASP.NET Web Forms: webforms. Create it with /new-agent webforms')

    const packs = mkdtempSync(join(tmpdir(), 'packs-'))
    mkdirSync(join(packs, 'webforms'))
    writeFileSync(join(packs, 'webforms/agent.yaml'), 'name: webforms\nstatus: draft\nstacks: [aspnet-webforms]\n')
    writeFileSync(join(packs, 'webforms/role.md'), '# Web Forms')
    const draft = await prepareToolchain(dir, { runDir: runDir() }, { stacks: BUILT_IN, agentDirs: [packs, ...AGENTS], checkLocal: local(['msbuild']) })
    expect(draft.blocked).toContain('/new-agent webforms')
    writeFileSync(join(packs, 'webforms/agent.yaml'), 'name: webforms\nstatus: ready\nstacks: [aspnet-webforms]\n')
    const ready = await prepareToolchain(dir, { runDir: runDir() }, { stacks: BUILT_IN, agentDirs: [packs, ...AGENTS], checkLocal: local(['msbuild']) })
    expect(ready.blocked).toBeUndefined()
  })

  it('prefers declared stacks, then files, then the requested stack text; rejects unknown declared stacks', async () => {
    const dir = repo({ 'package.json': '{}' })
    const deps = { stacks: BUILT_IN, agentDirs: AGENTS, checkLocal: local(['node', 'python3', 'dotnet']) }
    expect((await prepareToolchain(dir, { declared: ['python'], runDir: runDir() }, deps)).stacks).toEqual(['python'])
    expect((await prepareToolchain(dir, { requested: 'Python', runDir: runDir() }, deps)).stacks).toEqual(['node'])
    const empty = repo({})
    expect((await prepareToolchain(empty, { requested: 'Python FastAPI', runDir: runDir() }, deps)).stacks).toEqual(['python'])
    expect((await prepareToolchain(empty, { runDir: runDir() }, deps)).stacks).toEqual([])
    expect((await prepareToolchain(dir, { declared: ['cobol'], runDir: runDir() }, deps)).blocked).toContain('unknown stack cobol')
  })

  it('probes each local check once per process', async () => {
    const runs: string[] = []
    const check = createToolchainCheck({
      stacks: [stack({ id: 'x', detect: ['x.txt'], toolchain: [{ name: 'X', check: 'x --version', bins: [] }] })],
      agentDirs: AGENTS,
      projectsDir: mkdtempSync(join(tmpdir(), 'p-')),
      run: async (c) => void runs.push(c),
    })
    const dir = repo({ 'x.txt': '' })
    await check(dir, { runDir: runDir() })
    await check(dir, { runDir: runDir() })
    expect(runs).toEqual(['x --version'])
  })
})

describe('shell commands and shims', () => {
  it('keeps the caller PATH and toolchain shims in front of what the login shell sets', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'bin-'))
    const other = mkdtempSync(join(tmpdir(), 'other-'))
    writeFileSync(join(bin, 'mytool'), '#!/bin/sh\necho shim "$@"\n')
    writeFileSync(join(other, 'othertool'), '#!/bin/sh\necho other\n')
    chmodSync(join(bin, 'mytool'), 0o755)
    chmodSync(join(other, 'othertool'), 0o755)
    const env = { PATH: `${other}:/usr/bin:/bin`, HOME: process.env.HOME ?? '/tmp', TOOLCHAIN_BIN: bin }
    expect((await sh('mytool a b', { env })).stdout.trim()).toBe('shim a b')
    expect((await sh('othertool', { env })).stdout.trim()).toBe('other')
  })

  it('a shim runs its command through host-runner /exec with the ticket and passes output and exit code through', async () => {
    const got: { auth?: string; body?: Record<string, unknown> }[] = []
    const server = createServer((req, res) => {
      let data = ''
      req.on('data', (c) => (data += c))
      req.on('end', () => {
        got.push({ auth: req.headers.authorization, body: JSON.parse(data) })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, code: 3, stdout: 'built\n', stderr: 'warn\n' }))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    try {
      const dir = repo({ Gemfile: '' })
      const rd = mkdtempSync(join(tmpdir(), 'run-'))
      const r = await prepareToolchain(dir, { runDir: rd }, {
        stacks: BUILT_IN,
        agentDirs: AGENTS,
        checkLocal: async () => false,
        execTicket: async () => ({ url: `http://127.0.0.1:${port}`, ticket: 'f'.repeat(48) }),
      })
      const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = execFile(join(rd, 'toolchain-bin', 'bundle'), ['exec', 'rake', 'test'], { cwd: dir, env: { ...r.env, RAILS_ENV: 'test', ANTHROPIC_API_KEY: 'sk-secret' } }, (_e, stdout, stderr) =>
          resolve({ code: child.exitCode, stdout, stderr }),
        )
      })
      expect(out).toEqual({ code: 3, stdout: 'built\n', stderr: 'warn\n' })
      expect(got[0]!.auth).toBe(`Ticket ${'f'.repeat(48)}`)
      expect(got[0]!.body).toMatchObject({ image: 'ruby:3.3-bookworm', cwd: dir, argv: ['bundle', 'exec', 'rake', 'test'] })
      const env = got[0]!.body!.env as Record<string, string>
      expect(env.RAILS_ENV).toBe('test')
      expect(env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(env.TOOLCHAIN_TICKET).toBeUndefined()
    } finally {
      server.close()
    }
  })
})
