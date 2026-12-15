import { describe, expect, it } from 'vitest'
import { CHECK_LABEL, setupCheck } from '../src/setup/check.js'
import type { Tracker } from '../src/tracker/types.js'

function tracker(tags: string[]) {
  const writes: string[][] = []
  const t = {
    listProjects: async () => [{ id: 'p1', name: 'Shop' }],
    findStoryIds: async (_p: string, q: { withoutTags?: string[] }) => (q.withoutTags?.includes('autobuild') ? [7] : []),
    getStory: async (id: number) => ({ id, title: 'Checkout page', tags: writes.at(-1) ?? tags }),
    setTags: async (_id: number, next: string[]) => void writes.push(next),
  } as unknown as Tracker
  return { t, writes }
}

describe('setup self-check', () => {
  it('reads the tracker and a story, and only writes a label when asked, putting it back', async () => {
    const a = tracker(['ux'])
    const read = await setupCheck({ tracker: a.t, autobuildTag: 'autobuild', write: false })
    expect(read.map((c) => [c.name, c.ok])).toEqual([['Tracker access', true], ['Read a story', true]])
    expect(a.writes).toEqual([])
    const w = await setupCheck({ tracker: a.t, autobuildTag: 'autobuild', write: true })
    expect(w.at(-1)).toMatchObject({ name: 'Write a label (and remove it)', ok: true })
    expect(a.writes).toEqual([['ux', CHECK_LABEL], ['ux']])
  })

  it('reports a tracker that refuses', async () => {
    const t = { listProjects: async () => Promise.reject(new Error('401 unauthorized')) } as unknown as Tracker
    expect(await setupCheck({ tracker: t, autobuildTag: 'autobuild', write: true })).toEqual([{ name: 'Tracker access', ok: false, detail: '401 unauthorized' }])
  })
})

describe('/setup', () => {
  it('serves the runbook with the repo filled in, as text', async () => {
    const { buildServer } = await import('../src/http/server.js')
    const { openDb } = await import('../src/queue/db.js')
    const { Registry } = await import('../src/router/registry.js')
    const { silentLog } = await import('./helpers.js')
    const { readFileSync } = await import('node:fs')
    const db = openDb(':memory:')
    const app = buildServer({
      db,
      registry: new Registry(db, '/tmp/p'),
      log: silentLog,
      webhookSecret: 'x'.repeat(20),
      dryRun: true,
      setupGuide: () => readFileSync('site/SETUP.md', 'utf8').replaceAll('{{REPO}}', 'https://example.com/engine.git'),
    })
    const r = await app.inject({ url: '/setup' })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toContain('text/plain')
    expect(r.body).toContain('releases/latest/download/agentic.mjs')
    expect(r.body).not.toContain('{{')
    expect((await app.inject({ url: '/setup.md' })).headers['content-type']).toContain('text/markdown')
  })

  it('tells Claude to create nothing during setup, then offer a demo and say how', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const md = readFileSync('site/SETUP.md', 'utf8')
    expect(md).toContain("Don't create a test project, repo or story yourself")
    expect(md).toContain('is set up and ready for its first project')
    expect(md).toContain('Would you like to create a demo project now?')
    expect(md).toContain('"build a demo project"')
    expect(md).toContain('BCBC Tonka Agentic System')
    expect(md).not.toContain('Have them create a small story')
    expect(md).not.toContain('limit it to the repos the agents should touch')
  })
})
