import { describe, expect, it } from 'vitest'
import { changeTags } from '../src/tracker/types.js'
import { stateKindOf, storyFromWorkItem, wiqlFor } from '../src/tracker/workitem.js'
import { fakeAdo, story } from './helpers.js'

describe('work item tracker (Azure DevOps and Drive)', () => {
  it('maps a work item to a neutral story', () => {
    const s = storyFromWorkItem(
      story(7, {
        'System.TeamProject': 'Anchor',
        'System.Title': 'Add ping',
        'System.Description': '<p>GET /ping</p>',
        'Microsoft.VSTS.Common.AcceptanceCriteria': '<ol><li>200</li></ol>',
        'System.Tags': 'autobuild; agent:architected',
        'System.AssignedTo': { displayName: 'Jordan Rivera', uniqueName: 'jordan@example.com' },
        'System.CreatedDate': '2026-12-07T00:00:00Z',
      }),
    )
    expect(s).toMatchObject({
      id: 7,
      project: 'Anchor',
      kind: 'story',
      type: 'User Story',
      title: 'Add ping',
      state: 'Active',
      stateKind: 'active',
      tags: ['autobuild', 'agent:architected'],
      assignee: { displayName: 'Jordan Rivera', uniqueName: 'jordan@example.com' },
      createdAt: '2026-12-07T00:00:00Z',
    })
    expect(storyFromWorkItem(story(8, { 'System.WorkItemType': 'Task' })).kind).toBe('task')
  })

  it('maps state names to kinds', () => {
    expect(['New', 'active', 'Resolved', 'Closed', 'Removed'].map(stateKindOf)).toEqual(['new', 'active', 'resolved', 'closed', 'other'])
  })

  it('turns a story query into WIQL', () => {
    const q = wiqlFor({ stateKinds: ['new', 'active'], withTag: "auto'build", withoutTags: ['agent:shipped'], titleContains: 'ping', newestFirst: true })
    expect(q).toContain("[System.WorkItemType] = 'User Story'")
    expect(q).toContain("[System.State] IN ('New', 'Active')")
    expect(q).toContain("[System.Tags] CONTAINS 'auto''build'")
    expect(q).toContain("NOT [System.Tags] CONTAINS 'agent:shipped'")
    expect(q).toContain("[System.Title] CONTAINS 'ping'")
    expect(q).toContain('ORDER BY [System.ChangedDate] DESC')
    expect(wiqlFor({ states: ['Active'] })).toContain("[System.State] = 'Active'")
  })

  it('creates stories and tasks, inheriting ADO placement', async () => {
    const parent = story(1, { 'System.TeamProject': 'Anchor', 'System.AreaPath': 'Anchor\\Web', 'System.AssignedTo': 'Jordan <m@x.com>' })
    const t = fakeAdo([parent], [{ id: 'p1', name: 'Anchor' }])
    const { id } = await t.client.createStory('Anchor', {
      kind: 'story',
      title: 'Part 1',
      description: '<p>d</p>',
      acceptance: '<ol></ol>',
      tags: ['autobuild', 'agent:split-part'],
      parentId: 1,
      inheritFrom: storyFromWorkItem(parent),
    })
    const wi = (await t.raw.getWorkItem(id))!
    expect(wi.fields).toMatchObject({
      'System.WorkItemType': 'User Story',
      'System.Title': 'Part 1',
      'System.Tags': 'autobuild; agent:split-part',
      'System.AreaPath': 'Anchor\\Web',
      'System.AssignedTo': 'Jordan <m@x.com>',
    })
    const task = await t.client.createStory('Anchor', { kind: 'task', title: '[api] x', parentId: 1 })
    expect((await t.raw.getWorkItem(task.id))!.fields['System.WorkItemType']).toBe('Task')
  })

  it('updates state by kind and description, and changes tags', async () => {
    const t = fakeAdo([story(1, { 'System.TeamProject': 'Anchor', 'System.Tags': 'autobuild' })], [{ id: 'p1', name: 'Anchor' }])
    await t.client.update(1, { state: 'resolved', description: '<p>done</p>' })
    const wi = (await t.raw.getWorkItem(1))!
    expect(wi.fields['System.State']).toBe('Resolved')
    expect(wi.fields['System.Description']).toBe('<p>done</p>')
    expect(await changeTags(t.client, 1, ['agent:shipped'], ['AUTOBUILD'])).toEqual(['agent:shipped'])
  })
})
