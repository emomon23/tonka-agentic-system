import { mkdtempSync } from 'node:fs'
import { workItemTracker } from '../src/tracker/workitem.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { changeTags, LINK, relatedIds, type AdoClient } from '../src/ado/client.js'
import { createGdriveTracker, docHtml, GDRIVE_ID_BASE, splitDocHtml } from '../src/gdrive/tracker.js'
import { parseGdriveHook } from '../src/gdrive/webhook.js'
import { buildServer } from '../src/http/server.js'
import { loadProjectConfig } from '../src/project/config.js'
import { openDb } from '../src/queue/db.js'
import { route } from '../src/router/index.js'
import { Registry } from '../src/router/registry.js'
import { createTracker } from '../src/tracker/composite.js'
import { fakeAdo, fakeDrive, silentLog, story } from './helpers.js'

function setup() {
  const db = openDb(':memory:')
  const drive = fakeDrive()
  const created: number[] = []
  const gdrive = createGdriveTracker({ db, drive: drive.api, onStoryCreated: (id) => void created.push(id) })
  const ado = fakeAdo([story(42, { 'System.TeamProject': 'YachtYo', 'System.Title': 'ADO story' })], [{ id: 'p-y', name: 'YachtYo' }])
  const tracker = createTracker(ado.raw, gdrive)
  return { db, drive, gdrive, ado, tracker, created }
}

describe('Google Drive tracker', () => {
  it('splits a doc into description and acceptance criteria, and writes them back', () => {
    const s = splitDocHtml('<html><head><style>x</style></head><body><p>Build a page</p><h2>Acceptance Criteria</h2><ol><li>It loads</li></ol><h2>Notes</h2><p>n</p></body></html>')
    expect(s.description).toBe('<p>Build a page</p><h2>Notes</h2><p>n</p>')
    expect(s.acceptanceCriteria).toBe('<ol><li>It loads</li></ol>')
    expect(splitDocHtml(docHtml('<p>d</p>', '<p>a</p>'))).toEqual({ description: '<p>d</p>', acceptanceCriteria: '<p>a</p>' })
  })

  it('creates a project folder and story docs that read back as work items', async () => {
    const t = setup()
    const p = await t.gdrive.createProject('Ice Ice Baby', 'a test app')
    expect(p.id).toMatch(/^gdrive:file/)
    expect([...t.drive.files.values()][0]).toMatchObject({ name: 'Ice Ice Baby' })
    const { id } = await t.tracker.createWorkItem('Ice Ice Baby', 'User Story', {
      'System.Title': 'Initialize Ice Ice Baby',
      'System.Description': '<p>Hello page</p>',
      'Microsoft.VSTS.Common.AcceptanceCriteria': '<p>Shows hello</p>',
      'System.Tags': 'autobuild; via-mcp',
    })
    expect(id).toBe(GDRIVE_ID_BASE)
    expect(t.created).toEqual([GDRIVE_ID_BASE])
    await t.tracker.updateFields(id, { 'System.State': 'Active' })
    const wi = (await t.tracker.getWorkItem(id))!
    expect(wi.fields).toMatchObject({
      'System.Title': 'Initialize Ice Ice Baby',
      'System.TeamProject': 'Ice Ice Baby',
      'System.State': 'Active',
      'System.WorkItemType': 'User Story',
      'System.Description': '<p>Hello page</p>',
      'Microsoft.VSTS.Common.AcceptanceCriteria': '<p>Shows hello</p>',
    })
    expect(wi.rev).toBe(2)
  })

  it('keeps tags, comments, description rewrites, tasks and links working for the story pipeline', async () => {
    const t = setup()
    await t.gdrive.createProject('Ice Ice Baby', '')
    const { id } = await t.tracker.createWorkItem('Ice Ice Baby', 'User Story', { 'System.Title': 'S', 'System.Description': '<p>d</p>', 'Microsoft.VSTS.Common.AcceptanceCriteria': '<p>ac</p>' })
    await changeTags(t.tracker, id, ['agent:building'])
    expect(String((await t.tracker.getWorkItem(id))!.fields['System.Tags'])).toBe('agent:building')
    await t.tracker.addComment('Ice Ice Baby', id, '<p><b>Tonka Source Agents</b>: done &amp; dusted</p>')
    expect(t.drive.comments[0]!.text).toBe('Tonka Source Agents: done & dusted')
    // The pipeline prepends a summary to the description; the AC section survives.
    await t.tracker.updateFields(id, { 'System.Description': '<p>SUMMARY</p><hr/><p>d</p>' })
    expect((await t.tracker.getWorkItem(id))!.fields).toMatchObject({ 'System.Description': '<p>SUMMARY</p><hr/><p>d</p>', 'Microsoft.VSTS.Common.AcceptanceCriteria': '<p>ac</p>' })
    const task = await t.tracker.createWorkItem('Ice Ice Baby', 'Task', { 'System.Title': 'backend' }, id)
    expect(t.created).toEqual([id]) // tasks are not queued
    const tasksFolder = [...t.drive.files.values()].find((f) => f.name === 'Tasks')!
    expect(t.drive.files.get(t.gdrive.ref(task.id)!.docId)!.parents).toEqual([tasksFolder.id])
    expect(relatedIds((await t.tracker.getWorkItem(id))!, LINK.child)).toEqual([task.id])
    const other = await t.tracker.createWorkItem('Ice Ice Baby', 'User Story', { 'System.Title': 'Other' })
    await t.tracker.addLink(other.id, LINK.predecessor, id)
    expect(relatedIds((await t.tracker.getWorkItem(other.id))!, LINK.predecessor)).toEqual([id])
    expect(relatedIds((await t.tracker.getWorkItem(id))!, LINK.successor)).toEqual([other.id])
  })

  it('answers the WIQL the engine sends, and reports deleted docs as missing', async () => {
    const t = setup()
    await t.gdrive.createProject('Ice Ice Baby', '')
    const a = await t.tracker.createWorkItem('Ice Ice Baby', 'User Story', { 'System.Title': 'Login page', 'System.State': 'Active', 'System.Tags': 'autobuild' })
    await t.tracker.createWorkItem('Ice Ice Baby', 'User Story', { 'System.Title': 'Shipped', 'System.State': 'Active', 'System.Tags': 'autobuild; agent:shipped' })
    const wiql = "SELECT [System.Id] FROM WorkItems WHERE [System.State] = 'Active' AND [System.Tags] CONTAINS 'autobuild' AND NOT [System.Tags] CONTAINS 'agent:shipped'"
    expect(await t.tracker.queryIds('Ice Ice Baby', wiql)).toEqual([a.id])
    expect(await t.tracker.queryIds('Ice Ice Baby', "SELECT x WHERE [System.Title] CONTAINS 'login'")).toEqual([a.id])
    t.drive.files.get(t.gdrive.ref(a.id)!.docId)!.trashed = true
    expect(await t.tracker.getWorkItem(a.id)).toBeNull()
    expect(await t.tracker.missingIds([a.id, 999_999_999])).toEqual([999_999_999])
  })

  it('sends ADO calls to ADO and Drive calls to Drive', async () => {
    const t = setup()
    await t.gdrive.createProject('Ice Ice Baby', '')
    expect((await t.tracker.getWorkItem(42))!.fields['System.Title']).toBe('ADO story')
    expect(await t.tracker.getProject('YachtYo')).toEqual({ id: 'p-y', name: 'YachtYo' })
    expect((await t.tracker.getProject('ice ice baby'))!.id).toMatch(/^gdrive:/)
    const { id } = await t.tracker.createWorkItem('Ice Ice Baby', 'User Story', { 'System.Title': 'D' })
    await t.tracker.updateFields(42, { 'System.State': 'Resolved' })
    expect(t.ado.writes).toEqual(['fields 42 System.State'])
    expect((await t.tracker.getRevs([42, id])).map((r) => r.id)).toEqual([42, id])
  })
})

describe('Google Drive webhook', () => {
  it('turns a doc-saved payload into the same event an ADO service hook produces', async () => {
    const t = setup()
    const p = await t.gdrive.createProject('Ice Ice Baby', '')
    const { id } = await t.tracker.createWorkItem('Ice Ice Baby', 'User Story', { 'System.Title': 'Initialize Ice Ice Baby', 'System.Tags': 'autobuild' })
    await t.tracker.updateFields(id, { 'System.State': 'Active' })
    const ref = t.gdrive.ref(id)!
    const folderId = p.id.slice('gdrive:'.length)
    const created = await parseGdriveHook({ source: 'gdrive', folderId, docId: ref.docId, fileName: ref.fileName, eventType: 'created' }, t.gdrive)
    expect(created).toEqual({ ok: true, event: { eventType: 'workitem.created', workItemId: id, rev: 2, projectIdHint: p.id, title: 'Initialize Ice Ice Baby' } })
    const updated = await parseGdriveHook({ source: 'gdrive', folderId, docId: ref.docId }, t.gdrive)
    expect(updated).toMatchObject({ ok: true, event: { eventType: 'workitem.updated', workItemId: id, rev: 3 } })
  })

  it('adopts a doc written by hand in the project folder, and rejects docs outside it', async () => {
    const t = setup()
    const p = await t.gdrive.createProject('Ice Ice Baby', '')
    const folderId = p.id.slice('gdrive:'.length)
    const doc = await t.drive.api.createDoc('Add a contact page', '<p>contact</p>', folderId)
    const r = await parseGdriveHook({ source: 'gdrive', folderId, docId: doc.id }, t.gdrive)
    expect(r).toMatchObject({ ok: true, event: { workItemId: GDRIVE_ID_BASE } })
    expect((await t.tracker.getWorkItem(GDRIVE_ID_BASE))!.fields).toMatchObject({ 'System.State': 'Active', 'System.Tags': 'autobuild', 'System.Title': 'Add a contact page' })
    const stray = await t.drive.api.createDoc('elsewhere', '<p/>', 'someOtherFolder1')
    expect(await parseGdriveHook({ source: 'gdrive', folderId, docId: stray.id }, t.gdrive)).toMatchObject({ ok: false, status: 400 })
    expect(await parseGdriveHook({ source: 'gdrive', folderId: 'unknownFolder1', docId: doc.id }, t.gdrive)).toMatchObject({ ok: false, status: 400 })
  })

  it('/webhook picks the parser by source; ADO payloads work as before; the secret is required for both', async () => {
    const t = setup()
    const registry = new Registry(t.db, mkdtempSync(join(tmpdir(), 'gd-')))
    const app = buildServer({ db: t.db, registry, log: silentLog, webhookSecret: 's3cret', dryRun: true, gdrive: t.gdrive })
    const p = await t.gdrive.createProject('Ice Ice Baby', '')
    const { id } = await t.tracker.createWorkItem('Ice Ice Baby', 'User Story', { 'System.Title': 'S' })
    const docId = t.gdrive.ref(id)!.docId
    const body = { source: 'gdrive', folderId: p.id.slice(7), docId, eventType: 'created' }
    expect((await app.inject({ method: 'POST', url: '/webhook', headers: { 'x-webhook-secret': 'nope' }, payload: body })).statusCode).toBe(401)
    const ok = await app.inject({ method: 'POST', url: '/webhook', headers: { 'x-webhook-secret': 's3cret' }, payload: body })
    expect(ok.statusCode).toBe(202)
    expect(t.db.prepare('SELECT work_item_id, project_hint FROM events').all()).toEqual([{ work_item_id: id, project_hint: p.id }])
    const adoHook = {
      publisherId: 'tfs',
      eventType: 'workitem.updated',
      resource: { workItemId: 42, rev: 7, revision: { id: 42, rev: 7, fields: { 'System.Title': 'ADO story' } } },
      resourceContainers: { project: { id: 'p-y' } },
    }
    const r = await app.inject({ method: 'POST', url: '/webhook', headers: { 'x-webhook-secret': 's3cret' }, payload: adoHook })
    expect(r.statusCode).toBe(202)
    expect(t.db.prepare('SELECT work_item_id FROM events ORDER BY id').all()).toEqual([{ work_item_id: id }, { work_item_id: 42 }])
  })

  it('routes a Drive bootstrap story to a new project keyed by its folder', async () => {
    const t = setup()
    const p = await t.gdrive.createProject('Ice Ice Baby', '')
    const { id } = await t.tracker.createWorkItem('Ice Ice Baby', 'User Story', { 'System.Title': 'Initialize Ice Ice Baby', 'System.Tags': 'autobuild; via-mcp; no-repo' })
    await t.tracker.updateFields(id, { 'System.State': 'Active' })
    const registry = new Registry(t.db, mkdtempSync(join(tmpdir(), 'gd-')))
    const r = await route(id, { ado: workItemTracker(t.tracker), registry, loadProjectConfig, autobuildTag: 'autobuild' })
    expect(r).toMatchObject({ kind: 'bootstrap', needsInfo: null, repoUrl: null })
    expect(registry.get(p.id)).toMatchObject({ name: 'Ice Ice Baby', slug: 'ice-ice-baby', repo_mode: 'local', bootstrap_story_id: id })
  })
})
