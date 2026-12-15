import { describe, expect, it } from 'vitest'
import { identityOf } from '../src/ado/client.js'
import { ConnectorStore } from '../src/connector/store.js'
import { ConnectorTools, ToolError } from '../src/connector/tools.js'
import { buildGateOpen, decide } from '../src/orchestrator/state.js'
import {
  assigneeMatches,
  describeTriggers,
  effectiveTriggers,
  newStoryFields,
  type ProjectTriggers,
} from '../src/project/triggers.js'
import { openDb, schemaVersion, SCHEMA_VERSION } from '../src/queue/db.js'
import { reconcileQuery } from '../src/reconcile.js'
import { wiqlFor } from '../src/tracker/workitem.js'
const reconcileWiql = (...a: Parameters<typeof reconcileQuery>) => wiqlFor(reconcileQuery(...a))
import { asStory, fakeAdo, story } from './helpers.js'

const trigger = { tag: 'autobuild', state: 'Active' }
const JORDAN = { displayName: 'Jordan Rivera', uniqueName: 'jordan@example.com' }
const T = (architect: ProjectTriggers['architect'], build: ProjectTriggers['build']['on'] = 'after-architect'): ProjectTriggers => ({
  architect,
  build: { on: build },
})
const d = (fields: Record<string, unknown>, g: ProjectTriggers) => decide(asStory(story(1, { 'System.Tags': 'autobuild', ...fields })), trigger, g)

describe('architect triggers', () => {
  it('default: only Active stories, exactly as before', () => {
    const g = T({ on: 'on-active' })
    expect(d({}, g).action).toBe('architect')
    expect(d({ 'System.State': 'New' }, g).action).toBe('none')
  })
  it('on-save: a new story (New or Active) starts the architect', () => {
    const g = T({ on: 'on-save' })
    expect(d({ 'System.State': 'New' }, g).action).toBe('architect')
    expect(d({ 'System.State': 'Active' }, g).action).toBe('architect')
    expect(d({ 'System.State': 'Closed' }, g).action).toBe('none')
  })
  it('on-assignment to anyone: waits until someone is assigned', () => {
    const g = T({ on: 'on-assignment' })
    expect(d({ 'System.State': 'New' }, g).action).toBe('none')
    expect(d({ 'System.State': 'New', 'System.AssignedTo': { displayName: 'Joe' } }, g).action).toBe('architect')
  })
  it('on-assignment to a person: matches display name or email, case-insensitive', () => {
    const g = T({ on: 'on-assignment', assignee: 'jordan rivera' })
    expect(d({ 'System.State': 'New', 'System.AssignedTo': JORDAN }, g).action).toBe('architect')
    expect(d({ 'System.State': 'New', 'System.AssignedTo': { displayName: 'Joe', uniqueName: 'joe@example.com' } }, g).action).toBe('none')
    expect(d({ 'System.State': 'New' }, T({ on: 'on-assignment', assignee: 'JORDAN@example.com' })).action).toBe('none')
    expect(d({ 'System.State': 'New', 'System.AssignedTo': JORDAN }, T({ on: 'on-assignment', assignee: 'JORDAN@example.com' })).action).toBe('architect')
  })
  it('always requires the autobuild tag and a User Story', () => {
    const g = T({ on: 'on-save' })
    expect(decide(asStory(story(1, { 'System.Tags': '', 'System.State': 'New' })), trigger, g).action).toBe('none')
    expect(decide(asStory(story(1, { 'System.Tags': 'autobuild', 'System.WorkItemType': 'Task' })), trigger, g).action).toBe('none')
  })
})

describe('dev & QA triggers', () => {
  it('after-architect: an architected story builds straight away (default)', () => {
    expect(d({ 'System.Tags': 'autobuild; agent:architected', 'System.State': 'New' }, T({ on: 'on-save' })).action).toBe('build')
  })
  it('on-active: an architected story waits (planned) until it is set Active', () => {
    const g = T({ on: 'on-assignment' }, 'on-active')
    const planned = d({ 'System.Tags': 'autobuild; agent:architected', 'System.State': 'New', 'System.AssignedTo': JORDAN }, g)
    expect(planned).toMatchObject({ action: 'none', reason: expect.stringContaining('planned') })
    expect(d({ 'System.Tags': 'autobuild; agent:architected', 'System.State': 'Active', 'System.AssignedTo': JORDAN }, g).action).toBe('build')
  })
  it('once building has started it continues regardless of the gate', () => {
    const g = T({ on: 'on-save' }, 'on-active')
    expect(d({ 'System.Tags': 'autobuild; agent:building', 'System.State': 'New' }, g).action).toBe('build')
    expect(d({ 'System.Tags': 'autobuild; agent:qa', 'System.State': 'New' }, g).action).toBe('qa')
  })
  it('buildGateOpen', () => {
    expect(buildGateOpen(asStory(story(1, { 'System.State': 'New' })), trigger, T({ on: 'on-save' }))).toBe(true)
    expect(buildGateOpen(asStory(story(1, { 'System.State': 'New' })), trigger, T({ on: 'on-save' }, 'on-active'))).toBe(false)
    expect(buildGateOpen(asStory(story(1, { 'System.State': 'Active' })), trigger, T({ on: 'on-save' }, 'on-active'))).toBe(true)
  })
})

describe('trigger settings', () => {
  it('falls back to project.yaml (and its assignee) when nothing is stored', () => {
    expect(effectiveTriggers(null)).toEqual({ architect: { on: 'on-active' }, build: { on: 'after-architect' } })
    expect(effectiveTriggers(null, { assignee: 'jordan@example.com' }).architect).toEqual({ on: 'on-active', assignee: 'jordan@example.com' })
    expect(effectiveTriggers('not json')).toEqual(effectiveTriggers(null))
    const stored = JSON.stringify(T({ on: 'on-assignment', assignee: 'Jordan Rivera' }, 'on-active'))
    expect(effectiveTriggers(stored, { assignee: 'x' }).architect.assignee).toBe('Jordan Rivera')
  })
  it('describes and shapes new stories', () => {
    const t = T({ on: 'on-assignment', assignee: 'Jordan Rivera' }, 'on-active')
    expect(describeTriggers(t)).toContain('assigned to Jordan Rivera')
    expect(describeTriggers(t)).toContain('set Active')
    expect(newStoryFields(t)).toEqual({ assign: false, state: 'New' })
    expect(newStoryFields(T({ on: 'on-active' }))).toEqual({ assign: true, state: 'Active' })
    expect(assigneeMatches(identityOf('Jordan Rivera <jordan@example.com>'), 'jordan@example.com')).toBe(true)
  })
  it('reconcile polls New stories only for non-default triggers', () => {
    expect(reconcileWiql('autobuild')).toContain("[System.State] = 'Active'")
    expect(reconcileWiql('autobuild', T({ on: 'on-active' }))).toContain("[System.State] = 'Active'")
    expect(reconcileWiql('autobuild', T({ on: 'on-save' }))).toContain("[System.State] IN ('New', 'Active')")
  })
  it('records the schema version, and never lowers a newer one', () => {
    const db = openDb(':memory:')
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`)
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION + 5)
  })
})

describe('connector: set_project_triggers and create_story', () => {
  const OWNER = 'jordan@example.com'
  const JOE = 'joe@example.com'
  const CLIENT = 'jessy@client.example'
  function setup() {
    const db = openDb(':memory:')
    const store = new ConnectorStore(db)
    store.ensureOwner(OWNER)
    const ado = fakeAdo([], [{ id: 'p-u', name: 'UGitFit2' }])
    const stored = new Map<string, string | null>()
    const tools = new ConnectorTools({
      store,
      ado: ado.client,
      createRepo: async () => 'https://github.com/x/y',
      unregister: () => undefined,
      cfg: { org: 'contoso', publicBaseUrl: 'https://a.example.com', webhookSecret: 's'.repeat(20), assignee: OWNER, appsDomain: 'example.com', ownerEmail: OWNER },
      controls: {
        isPaused: () => false,
        setPaused: () => undefined,
        isAllPaused: () => false,
        setAllPaused: () => undefined,
        project: () => ({ slug: 'ugitfit2', status: 'active' }),
        stories: () => [{ workItemId: 5, status: 'planned', costUsd: 1, updatedAt: 0 }],
        triggers: (id) => stored.get(id) ?? null,
        setTriggers: (id, json) => (stored.set(id, json), true),
      },
    })
    return { tools, ado, stored, store }
  }

  it('sets triggers from the phrases people use, and shows them in project_status', async () => {
    const t = setup()
    expect(await t.tools.setProjectTriggers(OWNER, 'ugitfit', { architect: 'on-save' })).toContain('when a new story is saved')
    expect(await t.tools.setProjectTriggers(OWNER, 'ugitfit', { architect: 'on-assignment', assignee: 'Jordan Rivera' })).toContain('assigned to Jordan Rivera')
    // "on user assignment" (anyone) clears the person
    expect(await t.tools.setProjectTriggers(OWNER, 'ugitfit', { architect: 'on-assignment', assignee: '' })).toContain('assigned to anyone')
    const r = await t.tools.setProjectTriggers(OWNER, 'ugitfit', { build: 'on-active' })
    expect(r).toContain('assigned to anyone') // architect unchanged
    expect(r).toContain('set Active')
    expect(await t.tools.projectStatus(OWNER, 'ugitfit')).toContain('Triggers: Architect: when a story is assigned to anyone')
    // back to dev & QA right after the architect: planned stories are pointed out
    expect(await t.tools.setProjectTriggers(OWNER, 'ugitfit', { build: 'after-architect' })).toContain('1 planned story is still waiting')
  })

  it('only the owner, admins and the project owner may change triggers', async () => {
    const t = setup()
    t.tools.registerUser(OWNER, JOE)
    await t.tools.grantProject(OWNER, JOE, 'UGitFit2')
    await expect(t.tools.setProjectTriggers(JOE, 'ugitfit', { architect: 'on-save' })).rejects.toThrow(ToolError)
    await t.tools.setProjectOwner(OWNER, CLIENT, 'UGitFit2')
    expect(await t.tools.setProjectTriggers(CLIENT, 'ugitfit', { architect: 'on-save' })).toContain('Updated UGitFit2')
  })

  it('create_story leaves the story unassigned and New when the triggers wait for a person', async () => {
    const t = setup()
    await t.tools.setProjectTriggers(OWNER, 'ugitfit', { architect: 'on-assignment', assignee: 'Jordan Rivera', build: 'on-active' })
    const out = await t.tools.createStory(OWNER, 'ugitfit', { title: 'Add ping', description: 'GET /api/ping' })
    expect(out).toContain('Assign it to Jordan Rivera to start the architect')
    const wi = await t.ado.raw.getWorkItem(1000)
    expect(wi?.fields['System.AssignedTo']).toBeUndefined()
    expect(wi?.fields['System.State']).toBeUndefined() // never set Active: ADO creates it as New
    expect(wi?.fields['System.Tags']).toBe('autobuild; via-mcp')
  })

  it('create_story keeps the old behaviour with default triggers', async () => {
    const t = setup()
    await t.tools.createStory(OWNER, 'ugitfit', { title: 'Add ping', description: 'GET /api/ping' })
    expect((await t.ado.raw.getWorkItem(1000))?.fields).toMatchObject({ 'System.State': 'Active', 'System.AssignedTo': OWNER })
  })
})

describe('starting a story by hand (agent:start) and manual-start installs', () => {
  const s = (tags: string, state = 'New') => asStory(story(1, { 'System.Tags': tags, 'System.State': state }))
  it('an explicit start runs the story whatever the triggers and its state, routed by where it stands', () => {
    const g = T({ on: 'on-assignment', assignee: 'Jordan' }, 'on-active')
    expect(decide(s('autobuild'), trigger, g).action).toBe('none')
    expect(decide(s('autobuild; agent:start'), trigger, g)).toMatchObject({ action: 'architect', reason: 'started by hand' })
    expect(decide(s('autobuild; agent:start; agent:architected'), trigger, g).action).toBe('build')
    expect(decide(s('autobuild; agent:start; agent:qa'), trigger, g).action).toBe('qa')
    expect(decide(s('autobuild; agent:start; agent:shipped'), trigger, g).action).toBe('none')
    expect(decide(s('autobuild; agent:start; agent:stop'), trigger, g).action).toBe('none') // the kill switch still wins
    // The build gate ("set Active") opens for a story started by hand.
    expect(buildGateOpen(s('autobuild; agent:start; agent:architected'), trigger, g)).toBe(true)
    expect(buildGateOpen(s('autobuild; agent:architected'), trigger, g)).toBe(false)
  })
  it('manual start: an autobuild story waits for agent:start; stories already under way carry on', () => {
    const g = T({ on: 'on-save' })
    expect(decide(s('autobuild', 'Active'), trigger, g, { manualStart: true })).toMatchObject({ action: 'none', reason: expect.stringContaining('manual start') })
    expect(decide(s('autobuild; agent:start'), trigger, g, { manualStart: true }).action).toBe('architect')
    expect(decide(s('autobuild; agent:building', 'Active'), trigger, g, { manualStart: true }).action).toBe('build')
    expect(decide(s('autobuild', 'Active'), trigger, g).action).toBe('architect') // without manual start, as before
  })
})
