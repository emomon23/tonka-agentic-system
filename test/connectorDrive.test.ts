import { describe, expect, it } from 'vitest'
import { workItemTracker } from '../src/tracker/workitem.js'
import type { AdoClient, WorkItem } from '../src/ado/client.js'
import { ConnectorStore } from '../src/connector/store.js'
import { ConnectorTools } from '../src/connector/tools.js'
import { createGdriveTracker, type DocRef } from '../src/gdrive/tracker.js'
import { openDb } from '../src/queue/db.js'
import { createTracker } from '../src/tracker/composite.js'
import { fakeAdo, fakeDrive } from './helpers.js'

const OWNER = 'jordan@example.com'

function setup(withDrive = true) {
  const db = openDb(':memory:')
  const store = new ConnectorStore(db)
  store.ensureOwner(OWNER)
  const drive = fakeDrive()
  const gdrive = withDrive ? createGdriveTracker({ db, drive: drive.api }) : undefined
  const items: WorkItem[] = []
  const ado = { ...fakeAdo(items, [{ id: 'p-yy', name: 'YachtYo' }]), items }
  const hooks: { ref: DocRef; eventType: string }[] = []
  const repos: string[] = []
  const tools = new ConnectorTools({
    store,
    ado: workItemTracker(createTracker(ado.raw, gdrive)),
    gdrive,
    postGdriveHook: async (ref, eventType) => void hooks.push({ ref, eventType }),
    createRepo: async (name) => (repos.push(name), `https://github.com/acme-dev/${name}`),
    unregister: () => {},
    cfg: { org: 'contoso', publicBaseUrl: 'https://agents.example.com', webhookSecret: 's', appsDomain: 'example.com', ownerEmail: OWNER },
    controls: { isPaused: () => false, setPaused: () => {}, isAllPaused: () => false, setAllPaused: () => {}, project: () => undefined, stories: () => [] },
  })
  return { tools, ado, drive, gdrive, hooks, repos }
}

describe('create_project options', () => {
  it('ADO (default) is unchanged: ADO project, webhooks, repo, story #1', async () => {
    const t = setup()
    const out = await t.tools.createProject(OWNER, { name: 'Anchor ERP', description: 'x' })
    expect(out).toContain('Azure DevOps project "Anchor ERP"')
    expect(t.repos).toEqual(['anchor-erp'])
    expect(t.hooks).toEqual([])
    expect(t.drive.files.size).toBe(0)
  })

  it('createRepo: false skips the GitHub repo and tags story #1 no-repo', async () => {
    const t = setup()
    const out = await t.tools.createProject(OWNER, { name: 'Anchor ERP', description: 'x', createRepo: false })
    expect(t.repos).toEqual([])
    expect(out).toContain('No GitHub repo')
    expect(String(t.ado.items.at(-1)!.fields['System.Tags'])).toBe('autobuild; via-mcp; no-repo')
  })

  it("tracker 'gdrive': creates the Drive folder and story #1 as a doc, then calls the webhook", async () => {
    const t = setup()
    const out = await t.tools.createProject(OWNER, { name: 'Ice Ice Baby', description: 'Song lyrics app', tracker: 'gdrive', createRepo: false })
    expect(out).toContain('Google Drive folder "Ice Ice Baby"')
    const names = [...t.drive.files.values()].map((f) => f.name)
    expect(names).toEqual(['Ice Ice Baby', 'Initialize Ice Ice Baby'])
    expect(t.ado.writes).toEqual([]) // nothing went to ADO
    expect(t.hooks).toHaveLength(1)
    expect(t.hooks[0]).toMatchObject({ eventType: 'created', ref: { fileName: 'Initialize Ice Ice Baby' } })
    const wi = (await t.gdrive!.getWorkItem(t.hooks[0]!.ref.id))!
    expect(wi.fields).toMatchObject({ 'System.State': 'Active', 'System.Tags': 'autobuild; via-mcp; no-repo', 'System.TeamProject': 'Ice Ice Baby' })
    // Stories added later are docs in the same folder and also call the webhook.
    await t.tools.createStory(OWNER, 'Ice Ice Baby', { title: 'Add a lyrics page', description: 'Shows lyrics' })
    expect(t.hooks.map((h) => h.ref.fileName)).toEqual(['Initialize Ice Ice Baby', 'Add a lyrics page'])
    expect(await t.tools.listProjects(OWNER)).toContain('Ice Ice Baby')
  })

  it("tracker 'gdrive' without Drive configured fails clearly before creating anything", async () => {
    const t = setup(false)
    await expect(t.tools.createProject(OWNER, { name: 'Ice Ice Baby', description: 'x', tracker: 'gdrive' })).rejects.toThrow('not enabled')
    expect(t.repos).toEqual([])
  })

  it('start_story queues a hand-written doc from the project folder', async () => {
    const t = setup()
    await t.tools.createProject(OWNER, { name: 'Ice Ice Baby', description: 'x', tracker: 'gdrive', createRepo: false })
    const folder = [...t.drive.files.values()].find((f) => f.name === 'Ice Ice Baby')!
    const doc = await t.drive.api.createDoc('Contact page', '<p>c</p>', folder.id)
    const out = await t.tools.startStory(OWNER, 'Ice Ice Baby', `https://docs.google.com/document/d/${doc.id}/edit`)
    expect(out).toContain('"Contact page"')
    expect(t.hooks.at(-1)).toMatchObject({ eventType: 'updated', ref: { docId: doc.id } })
    await expect(t.tools.startStory(OWNER, 'YachtYo', doc.id)).rejects.toThrow('not a Google Drive project')
  })

  it('create_repo adds a create-repo story', async () => {
    const t = setup()
    const out = await t.tools.createRepoStory(OWNER, 'YachtYo')
    expect(out).toContain('"Create GitHub repo"')
    expect(t.ado.items.at(-1)!.fields).toMatchObject({ 'System.Title': 'Create GitHub repo', 'System.Tags': 'autobuild; via-mcp; create-repo' })
  })
})
