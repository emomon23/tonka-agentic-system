import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Git } from '../src/bootstrap/git.js'
import { deploymentsOf, latestDeployment, promote, recordDeployment, type PromoteDeps } from '../src/deploy/index.js'
import { parseProjectConfig } from '../src/project/config.js'
import { openDb } from '../src/queue/db.js'
import { Registry } from '../src/router/registry.js'
import { silentLog } from './helpers.js'

const yaml = (hosting: string, db = true) =>
  `name: Shop\nslug: shop\ntracker: { project: Shop }\nhosting: ${hosting}\n${db ? 'database: { engine: postgres, name: shop_dev, testName: shop_test }\n' : ''}tiers:\n  - { id: api, agent: backend, paths: ["server/**"] }\n`

function setup(o: { hosting?: string; healthy?: boolean[]; deployFails?: number[] } = {}) {
  const db = openDb(':memory:')
  const registry = new Registry(db, '/work/projects')
  registry.claimForBootstrap({ adoProjectId: 'p-shop', name: 'Shop', storyId: null, repoUrl: 'https://github.com/x/shop' })
  registry.setStatus('p-shop', 'active')
  const project = registry.get('p-shop')!
  const config = parseProjectConfig(yaml(o.hosting ?? '{ kind: local, staging: true }'))
  const calls: string[] = []
  const healthy = [...(o.healthy ?? [true])]
  let deployN = 0
  const secretsDir = mkdtempSync(join(tmpdir(), 'secrets-'))
  const deps: PromoteDeps = {
    db,
    git: {
      checkoutRelease: async (dir: string, path: string, sha: string) => void calls.push(`checkout ${path} ${sha}`),
      tagAndPush: async (_dir: string, tag: string, sha: string) => void calls.push(`tag ${tag} ${sha}`),
    } as unknown as Git,
    host: {
      deploy: async (slug, env) => {
        calls.push(`deploy ${slug} ${env}`)
        if ((o.deployFails ?? []).includes(deployN++)) throw new Error('npm ERR! build broke')
        return { ok: true }
      },
    },
    waitForHealthy: async (url) => (calls.push(`health ${url}`), healthy.shift() ?? true),
    provisionProdDb: async (slug) => {
      calls.push(`provision ${slug}`)
      writeFileSync(join(secretsDir, `${slug}.prod.env`), 'DATABASE_URL=x')
    },
    secretsDir,
    appsDomain: 'apps.example.com',
    log: silentLog,
    now: () => new Date('2026-12-07T19:30:05Z'),
  }
  const stage = (sha: string) => recordDeployment(db, { projectId: 'p-shop', env: 'staging', sha, url: 'https://shop-staging.apps.example.com', conclusion: 'success', storyId: 5 })
  return { db, project, config, deps, calls, stage }
}

describe('promote to production', () => {
  it('refuses projects without staging, and when nothing is staged', async () => {
    const plain = setup({ hosting: '{ kind: local }' })
    expect((await promote(plain.project, plain.config, { by: 'jordan@x.com' }, plain.deps)).message).toMatch(/no staging to promote from/)
    const t = setup()
    expect((await promote(t.project, t.config, { by: 'jordan@x.com' }, t.deps)).message).toMatch(/Nothing has been deployed to Shop's staging yet/)
    expect((await promote(t.project, t.config, { sha: 'not-a-sha!', by: 'jordan@x.com' }, t.deps)).message).toMatch(/not a commit id/)
  })

  it('local: first promotion creates the production database, builds the release worktree as production, and records it', async () => {
    const t = setup()
    t.stage('aaaaaaa1111')
    const r = await promote(t.project, t.config, { by: 'jordan@x.com' }, t.deps)
    expect(r).toMatchObject({ ok: true, sha: 'aaaaaaa1111', url: 'https://shop.apps.example.com' })
    expect(t.calls).toEqual([
      'provision shop',
      'checkout /work/projects/shop.worktrees/release aaaaaaa1111',
      'deploy shop production',
      'health https://shop.apps.example.com/api/health',
    ])
    expect(latestDeployment(t.db, 'p-shop', 'production')).toMatchObject({ sha: 'aaaaaaa1111', by: 'jordan@x.com', detail: 'first production deploy' })
    // Again: nothing to do. A newer staged commit: no new database this time.
    expect((await promote(t.project, t.config, { by: 'jordan@x.com' }, t.deps)).message).toMatch(/already in production/)
    t.stage('bbbbbbb2222')
    t.calls.length = 0
    expect((await promote(t.project, t.config, { by: 'jo@x.com' }, t.deps)).ok).toBe(true)
    expect(t.calls[0]).toBe('checkout /work/projects/shop.worktrees/release bbbbbbb2222')
    expect(latestDeployment(t.db, 'p-shop', 'production')).toMatchObject({ sha: 'bbbbbbb2222', by: 'jo@x.com', detail: 'replaced aaaaaaa1' })
  })

  it('local: an unhealthy release goes back to the previous production commit', async () => {
    const t = setup({ healthy: [true, false] })
    t.stage('aaaaaaa1111')
    await promote(t.project, t.config, { by: 'jordan@x.com' }, t.deps)
    t.stage('bbbbbbb2222')
    t.calls.length = 0
    const r = await promote(t.project, t.config, { by: 'jordan@x.com' }, t.deps)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/Production is back on aaaaaaa1/)
    expect(t.calls).toEqual([
      'checkout /work/projects/shop.worktrees/release bbbbbbb2222',
      'deploy shop production',
      'health https://shop.apps.example.com/api/health',
      'checkout /work/projects/shop.worktrees/release aaaaaaa1111',
      'deploy shop production',
    ])
    expect(latestDeployment(t.db, 'p-shop', 'production')!.sha).toBe('aaaaaaa1111')
    expect(deploymentsOf(t.db, 'p-shop')[0]).toMatchObject({ env: 'production', sha: 'bbbbbbb2222', conclusion: 'failure' })
  })

  it('promotes a given commit, and a failed first promotion has nothing to roll back to', async () => {
    const t = setup({ deployFails: [0] })
    t.stage('aaaaaaa1111')
    const r = await promote(t.project, t.config, { sha: 'ccccccc3333', by: 'jordan@x.com' }, t.deps)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/build broke\. There was no earlier production version/)
    expect(t.calls[1]).toBe('checkout /work/projects/shop.worktrees/release ccccccc3333')
  })

  it('CI hosting: tags the staged commit release-<date> and pushes the tag', async () => {
    const t = setup({ hosting: '{ kind: cloudrun, staging: true }' })
    t.stage('ddddddd4444')
    const r = await promote(t.project, t.config, { by: 'jordan@x.com' }, t.deps)
    expect(r).toMatchObject({ ok: true, sha: 'ddddddd4444' })
    expect(t.calls).toEqual(['tag release-20261207-193005 ddddddd4444'])
    expect(latestDeployment(t.db, 'p-shop', 'production')).toMatchObject({ conclusion: 'tagged', detail: 'release-20261207-193005' })
  })
})
