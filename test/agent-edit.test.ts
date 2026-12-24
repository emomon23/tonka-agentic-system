import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bumpVersion, createAgent, deleteSkill, readGlobal, readOverride, resetProjectRole, saveRole, saveSkill, textHash } from '../src/agents/edit.js'
import { createFederatedAgents, resolveAgent } from '../src/agents/federated.js'
import { frontmatter, importSkill, parseSkillRef } from '../src/agents/skillImport.js'
import { createGit } from '../src/bootstrap/git.js'

const silent = { info: () => undefined, warn: () => undefined }
const who = { by: 'the owner' }
const ROLE = '# Role: frontend implementer\n\n- Follow the contract exactly, and never print or write secrets.\n'

function write(root: string, files: Record<string, string>) {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(join(root, p, '..'), { recursive: true })
    writeFileSync(join(root, p), t)
  }
}
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' }).toString().trim()

async function repo() {
  const root = mkdtempSync(join(tmpdir(), 'edit-'))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  const seed = join(root, 'seed')
  execFileSync('git', ['clone', '-q', remote, seed], { stdio: 'pipe' })
  write(seed, {
    'agents/react-frontend/agent.yaml': '# keep me\nname: react-frontend\nversion: 1.0.0\nstatus: ready\nrole: frontend\nframeworks: [react]\n',
    'agents/react-frontend/role.md': ROLE,
    'agents/react-frontend/skills/react-hooks.md': '# Hooks\n- Keep effects small.',
  })
  git(seed, 'checkout', '-q', '-b', 'main')
  git(seed, 'add', '-A')
  git(seed, 'commit', '-qm', 'seed')
  git(seed, 'push', '-q', 'origin', 'main')
  const dir = join(root, 'fed')
  const fed = createFederatedAgents({ repoUrl: remote, dir, git: createGit(), log: silent, minIntervalMs: 60_000 })
  await fed.sync()
  const pull = () => (git(seed, 'pull', '-q', 'origin', 'main'), seed)
  return { fed, dir, seed, pull, deps: { fed } }
}

describe('editing agents from the dashboard', () => {
  it('edits the global role and skills, raising the version each time', async () => {
    const r = await repo()
    const g = readGlobal(r.dir, 'react-frontend')!
    await saveRole(r.deps, { agent: 'react-frontend' }, `${ROLE}- Prefer server components.\n`, g.role!.hash, who)
    const s = r.pull()
    expect(readFileSync(join(s, 'agents/react-frontend/role.md'), 'utf8')).toContain('Prefer server components')
    expect(readFileSync(join(s, 'agents/react-frontend/agent.yaml'), 'utf8')).toMatch(/# keep me[\s\S]*version: 1\.0\.1/)
    expect(git(s, 'log', '-1', '--format=%B')).toBe('Edit react-frontend role\n\nEdited by the owner from the dashboard.')

    await saveSkill(r.deps, { agent: 'react-frontend' }, 'react-testing', '# Testing\n- Use Testing Library.', '', who, 'https://github.com/x/y/blob/main/SKILL.md')
    const hooks = readGlobal(r.dir, 'react-frontend')!.skills.find((x) => x.name === 'react-hooks')!
    await saveSkill(r.deps, { agent: 'react-frontend' }, 'react-hooks', '# Hooks\n- Keep effects small and few.', hooks.hash, who)
    await deleteSkill(r.deps, { agent: 'react-frontend' }, 'react-testing', textHash('# Testing\n- Use Testing Library.'), who)
    r.pull()
    expect(existsSync(join(s, 'agents/react-frontend/skills/react-testing.md'))).toBe(false)
    expect(readFileSync(join(s, 'agents/react-frontend/skills/react-hooks.md'), 'utf8')).toContain('and few')
    expect(readFileSync(join(s, 'agents/react-frontend/agent.yaml'), 'utf8')).toContain('version: 1.0.4')
    expect(git(s, 'log', '--format=%s', '-4').split('\n')).toEqual([
      'Remove react-frontend skill react-testing',
      'Edit react-frontend skill react-hooks',
      'Add react-frontend skill react-testing (imported from https://github.com/x/y/blob/main/SKILL.md)',
      'Edit react-frontend role',
    ])
  })

  it('refuses a save made from an old copy, and commits nothing', async () => {
    const r = await repo()
    const old = readGlobal(r.dir, 'react-frontend')!.role!.hash
    write(r.seed, { 'agents/react-frontend/role.md': `${ROLE}- Someone else.\n` })
    git(r.seed, 'commit', '-qam', 'elsewhere')
    git(r.seed, 'push', '-q', 'origin', 'main')
    const head = git(r.seed, 'rev-parse', 'HEAD')
    await expect(saveRole(r.deps, { agent: 'react-frontend' }, `${ROLE}- Mine.\n`, old, who)).rejects.toThrow(/changed by someone else/)
    await expect(saveSkill(r.deps, { agent: 'react-frontend' }, 'react-hooks', 'x'.repeat(10), '', who)).rejects.toThrow(/already has a skill called react-hooks/)
    expect(git(r.pull(), 'rev-parse', 'HEAD')).toBe(head)
  })

  it('a project gets its own role and skills; the global ones stay as they are', async () => {
    const r = await repo()
    const project = { slug: 'harbor', name: 'Harbor' }
    await saveRole(r.deps, { agent: 'react-frontend', project }, `${ROLE}- Harbor uses MUI.\n`, '', who)
    await saveSkill(r.deps, { agent: 'react-frontend', project }, 'react-hooks', '# Hooks at Harbor\n- Use the Harbor hooks.', '', who)
    await saveSkill(r.deps, { agent: 'react-frontend', project }, 'harbor-forms', '# Forms\n- Formik.', '', who)
    const o = readOverride(r.dir, 'harbor', 'react-frontend')
    expect(o.role).toContain('Harbor uses MUI')
    expect(o.skills.map((s) => s.name)).toEqual(['harbor-forms', 'react-hooks'])
    const def = resolveAgent({ name: 'react-frontend', agentDirs: [join(r.dir, 'agents')], federatedDir: r.dir, project: 'harbor' })
    expect(def.prompt).toContain('Harbor uses MUI')
    expect(def.skills.map((s) => [s.name, s.from])).toEqual([['react-hooks', 'project'], ['harbor-forms', 'project']])
    expect(readGlobal(r.dir, 'react-frontend')!.skills[0]!.text).toBe('# Hooks\n- Keep effects small.')
    expect(readFileSync(join(r.pull(), 'agents/react-frontend/agent.yaml'), 'utf8')).toContain('version: 1.0.0') // project edits don't bump
    await resetProjectRole(r.deps, { agent: 'react-frontend', project }, o.roleHash, who)
    expect(readOverride(r.dir, 'harbor', 'react-frontend').role).toBeNull()
  })

  it('creates a new agent with its skills, and checks names, sizes and secrets', async () => {
    const r = await repo()
    await createAgent(r.deps, { name: 'angular-frontend', role: 'frontend', frameworks: ['Angular'], traits: [], description: 'Angular "UI"', rolePrompt: ROLE, skills: [{ name: 'angular-signals', text: '# Signals\n- Use signals.', source: 'https://skills.sh/a/b/c' }], clonedFrom: 'react-frontend' }, who)
    const s = r.pull()
    expect(readFileSync(join(s, 'agents/angular-frontend/agent.yaml'), 'utf8')).toContain('frameworks: [angular]')
    expect(readFileSync(join(s, 'agents/angular-frontend/agent.yaml'), 'utf8')).toContain('clonedFrom: react-frontend')
    expect(git(s, 'log', '-1', '--format=%B')).toContain('Imported skills: angular-signals from https://skills.sh/a/b/c')
    await expect(createAgent(r.deps, { name: 'angular-frontend', role: 'frontend', rolePrompt: ROLE, skills: [] }, who)).rejects.toThrow(/already exists/)
    await expect(createAgent(r.deps, { name: 'Bad Name', role: 'frontend', rolePrompt: ROLE, skills: [] }, who)).rejects.toThrow(/lowercase/)
    await expect(createAgent(r.deps, { name: 'x-frontend', role: 'frontend', rolePrompt: `token ${'ghp_' + 'abcdef'.repeat(4)}`, skills: [] }, who)).rejects.toThrow(/secret/)
    await expect(createAgent(r.deps, { name: 'x-frontend', role: 'frontend', rolePrompt: ROLE, skills: [{ name: 'a', text: 'x' }, { name: 'a', text: 'y' }] }, who)).rejects.toThrow(/two skills called a/)
  })

  it('bumps patch versions and keeps comments', () => {
    expect(bumpVersion('# c\nname: x\nversion: 1.2.9\n')).toBe('# c\nname: x\nversion: 1.2.10\n')
    expect(bumpVersion('name: x\n')).toContain('version: 1.0.1')
  })
})

describe('importing a skill', () => {
  it('reads skills.sh, GitHub and shorthand links, and nothing else', () => {
    expect(parseSkillRef('https://skills.sh/vercel-labs/agent-skills/vercel-react-best-practices')).toEqual({ owner: 'vercel-labs', repo: 'agent-skills', skill: 'vercel-react-best-practices' })
    expect(parseSkillRef('https://github.com/o/r/tree/main/skills/x')).toEqual({ owner: 'o', repo: 'r', ref: 'main', path: 'skills/x' })
    expect(parseSkillRef('o/r@x')).toEqual({ owner: 'o', repo: 'r', skill: 'x' })
    expect(() => parseSkillRef('https://evil.example.com/o/r/x')).toThrow(/Only skills.sh and GitHub/)
    expect(() => parseSkillRef('http://skills.sh/o/r/x')).toThrow(/https/)
    expect(() => parseSkillRef('https://github.com/o/r/tree/main/..%2F..%2Fx')).toThrow(/not a skill link/)
    expect(frontmatter('---\nname: my-skill\ndescription: "Does X"\n---\n# body')).toEqual({ name: 'my-skill', description: 'Does X' })
  })

  it('finds the SKILL.md whose name matches when the folder is named differently, contacting only GitHub', async () => {
    const asked: string[] = []
    const files: Record<string, string> = {
      'https://raw.githubusercontent.com/o/r/main/skills/best/SKILL.md': '---\nname: vendor-best\ndescription: Best practices\n---\n# Best\n- Do it well.',
    }
    const fake = async (url: string) => {
      asked.push(url)
      const res = (status: number, body: unknown) => ({ ok: status < 300, status, text: async () => String(body), json: async () => body })
      if (url === 'https://api.github.com/repos/o/r') return res(200, { default_branch: 'main' })
      if (url.startsWith('https://api.github.com/repos/o/r/git/trees/main')) return res(200, { tree: [{ path: 'skills/best/SKILL.md', type: 'blob' }, { path: 'README.md', type: 'blob' }] })
      return files[url] ? res(200, files[url]) : res(404, '')
    }
    const s = await importSkill('https://skills.sh/o/r/vendor-best', fake)
    expect(s).toMatchObject({ name: 'vendor-best', source: 'https://github.com/o/r/blob/main/skills/best/SKILL.md', note: 'Best practices' })
    expect(s.text).toMatch(/^<!-- Imported from https:\/\/github\.com\/o\/r\/blob\/main\/skills\/best\/SKILL\.md\./)
    expect(asked.every((u) => u.startsWith('https://api.github.com/') || u.startsWith('https://raw.githubusercontent.com/'))).toBe(true)
    await expect(importSkill('o/r@nothing-here', fake)).rejects.toThrow(/Could not find the skill nothing-here/)
  })
})
