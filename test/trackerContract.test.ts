import { describe, expect, it } from 'vitest'
import { openDb } from '../src/queue/db.js'
import { createGithubIssuesTracker } from '../src/tracker/github/index.js'
import { createJiraTracker } from '../src/tracker/jira/index.js'
import { RefStore, EXTERNAL_ID_BASE } from '../src/tracker/refs.js'
import { changeTags, type Tracker } from '../src/tracker/types.js'
import { fakeGithub, fakeJira } from './fakeTrackers.js'

// The contract every tracker adapter keeps: what the router, the story pipeline, the
// reconcile poll and the connector rely on. New adapters add a row below.

interface Setup {
  tracker: Tracker
  project: string // a project name that exists
  // Deletes a story behind the engine's back (for missingIds).
  remove(id: number): void
}

const ADAPTERS: [string, () => Setup][] = [
  [
    'Jira',
    () => {
      const j = fakeJira()
      const refs = new RefStore(openDb(':memory:'))
      return { tracker: createJiraTracker({ api: j.api, refs }), project: 'Anchor', remove: (id) => j.remove(refs.get(id)!.native) }
    },
  ],
  [
    'GitHub Issues',
    () => {
      const g = fakeGithub()
      const refs = new RefStore(openDb(':memory:'))
      return {
        tracker: createGithubIssuesTracker({ api: g.api, refs, owner: 'acme' }),
        project: 'acme/anchor',
        remove: (id) => {
          const [repo, n] = refs.get(id)!.native.split('#')
          g.remove(repo!, Number(n))
        },
      }
    },
  ],
]

describe.each(ADAPTERS)('tracker contract: %s', (_name, setup) => {
  it('creates a story and reads it back as a neutral Story', async () => {
    const { tracker, project } = setup()
    const { id } = await tracker.createStory(project, {
      kind: 'story',
      title: 'Add ping',
      description: '<p>GET /ping returns <b>pong</b></p>',
      acceptance: '<ol><li>200 OK</li></ol>',
      tags: ['autobuild', 'via-mcp'],
    })
    expect(id).toBeGreaterThanOrEqual(EXTERNAL_ID_BASE)
    const s = (await tracker.getStory(id))!
    expect(s).toMatchObject({ id, kind: 'story', title: 'Add ping', stateKind: 'new', tags: ['autobuild', 'via-mcp'] })
    expect(s.project.toLowerCase()).toContain(project.toLowerCase().split('/').pop()!)
    expect(s.description).toContain('pong')
    expect(s.description).not.toMatch(/acceptance criteria/i)
    expect(s.acceptance).toContain('200 OK')
    expect(s.rev).toBeGreaterThan(0)
    expect(s.url).toMatch(/^https:\/\//)
    expect(await tracker.getStory(id + 999)).toBeNull()
  })

  it('moves through states by kind', async () => {
    const { tracker, project } = setup()
    const { id } = await tracker.createStory(project, { kind: 'story', title: 'S' })
    for (const k of ['active', 'resolved', 'new', 'closed'] as const) {
      await tracker.update(id, { state: k })
      const want = k === 'closed' ? ['closed', 'resolved'] : [k]
      expect(want).toContain((await tracker.getStory(id))!.stateKind)
    }
  })

  it('changes tags, and keeps the acceptance criteria when the description changes', async () => {
    const { tracker, project } = setup()
    const { id } = await tracker.createStory(project, { kind: 'story', title: 'S', description: '<p>old</p>', acceptance: '<p>keep me</p>', tags: ['autobuild'] })
    await tracker.update(id, { state: 'active' })
    expect(await changeTags(tracker, id, ['agent:architected'], ['AUTOBUILD'])).toEqual(['agent:architected'])
    expect((await tracker.getStory(id))!.tags).toEqual(['agent:architected'])
    expect((await tracker.getStory(id))!.stateKind).toBe('active') // tags never touch the state
    const before = (await tracker.getStory(id))!.rev
    await tracker.update(id, { description: '<p><b>Report</b></p><hr/><p>old</p>' })
    const s = (await tracker.getStory(id))!
    expect(s.description).toContain('Report')
    expect(s.description).toContain('old')
    expect(s.acceptance).toContain('keep me')
    expect(s.rev).toBeGreaterThan(before)
    expect((await tracker.getRevs([id]))[0]).toEqual({ id, rev: s.rev })
  })

  it('creates tasks under a story, and links split parts and dependencies both ways', async () => {
    const { tracker, project } = setup()
    const { id: story } = await tracker.createStory(project, { kind: 'story', title: 'Parent' })
    const { id: task } = await tracker.createStory(project, { kind: 'task', title: '[api] Parent', tags: ['tier:api', 'agent:task'], parentId: story })
    expect((await tracker.getStory(task))!).toMatchObject({ kind: 'task', parentIds: [story] })
    expect((await tracker.getStory(story))!.childIds).toContain(task)

    const parent = (await tracker.getStory(story))!
    const { id: a } = await tracker.createStory(project, { kind: 'story', title: 'Part 1', parentId: story, inheritFrom: parent, tags: ['agent:split-part'] })
    const { id: b } = await tracker.createStory(project, { kind: 'story', title: 'Part 2', parentId: story, inheritFrom: parent })
    await tracker.addPredecessor(b, a)
    expect((await tracker.getStory(b))!.predecessorIds).toEqual([a])
    expect((await tracker.getStory(a))!.successorIds).toEqual([b])
    expect((await tracker.getStory(a))!.parentIds).toEqual([story])
    expect((await tracker.getStory(story))!.childIds).toEqual(expect.arrayContaining([task, a, b]))
    expect((await tracker.getStory(a))!.kind).toBe('story')
  })

  it('finds stories by kind, state, tags and title', async () => {
    const { tracker, project } = setup()
    const mk = async (title: string, tags: string[], state?: 'active' | 'resolved') => {
      const { id } = await tracker.createStory(project, { kind: 'story', title, tags })
      if (state) await tracker.update(id, { state })
      return id
    }
    const active = await mk('Active one', ['autobuild'], 'active')
    const fresh = await mk('New one', ['autobuild'])
    const shipped = await mk('Shipped one', ['autobuild', 'agent:shipped'], 'active')
    const done = await mk('Done one', ['autobuild'], 'resolved')
    const untagged = await mk('No tag', [], 'active')
    await tracker.createStory(project, { kind: 'task', title: 'A task', tags: ['autobuild'], parentId: active })

    const q = (x: Parameters<Tracker['findStoryIds']>[1]) => tracker.findStoryIds(project, x)
    expect(await q({ kind: 'story', stateKinds: ['active'], withTag: 'autobuild', withoutTags: ['agent:shipped'] })).toEqual([active])
    expect((await q({ kind: 'story', stateKinds: ['new', 'active'], withTag: 'autobuild', withoutTags: ['agent:shipped'] })).sort()).toEqual([active, fresh].sort())
    expect(await q({ kind: 'story', stateKinds: ['resolved'] })).toEqual([done])
    expect((await q({ kind: 'story', titleContains: 'one' })).sort()).toEqual([active, fresh, shipped, done].sort())
    expect((await q({ kind: 'story', newestFirst: true }))[0]).toBe(untagged)
    expect(await q({ kind: 'story', withTag: 'nothing-has-this' })).toEqual([])
  })

  it('comments, lists stories in bulk, and reports deleted ones', async () => {
    const { tracker, project, remove } = setup()
    const { id: a } = await tracker.createStory(project, { kind: 'story', title: 'A' })
    const { id: b } = await tracker.createStory(project, { kind: 'story', title: 'B' })
    await tracker.comment(project, a, '<p><b>Agentic System</b>: done</p>')
    expect((await tracker.getStories([a, b, 424242])).map((s) => s.title)).toEqual(['A', 'B'])
    remove(b)
    expect(await tracker.missingIds([a, b])).toEqual([b])
    expect(await tracker.getStory(b)).toBeNull()
  })

  it('lists and finds projects by name or id, and registers one webhook', async () => {
    const { tracker, project } = setup()
    const all = await tracker.listProjects()
    const p = all.find((x) => x.name.toLowerCase() === project.toLowerCase())!
    expect(p).toBeTruthy()
    expect(await tracker.getProject(p.id)).toEqual(p)
    expect(await tracker.getProject(project)).toEqual(p)
    expect(await tracker.getProject('does-not-exist/at-all')).toBeNull()
    await tracker.registerWebhook(p.id, 'created', 'https://agents.example.com/webhook', 'X-Webhook-Secret:s3cret')
    await tracker.registerWebhook(p.id, 'updated', 'https://agents.example.com/webhook', 'X-Webhook-Secret:s3cret')
  })
})
