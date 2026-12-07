import { join } from 'node:path'
import { createAdoClient } from './ado/client.js'
import { workItemTracker } from './tracker/workitem.js'
import { setBrand } from './brand.js'
import { loadConfig } from './config.js'
import { ConnectorStore, normEmail, type Role } from './connector/store.js'
import { ConnectorTools } from './connector/tools.js'
import { isPaused, isProjectPaused, openDb, setFlag, setProjectPaused } from './queue/db.js'
import { Registry } from './router/registry.js'

// Admin command line for the Claude connector's users (run inside the agents container):
//   docker compose exec agents node dist/admin.js list
//   docker compose exec agents node dist/admin.js add-user joe@example.com [--admin]
//   docker compose exec agents node dist/admin.js remove-user joe@example.com
//   docker compose exec agents node dist/admin.js grant joe@example.com "YachtYo"
//   docker compose exec agents node dist/admin.js revoke joe@example.com "YachtYo"
//   docker compose exec agents node dist/admin.js set-owner jessy@example.com "ERP Anchor"
//   docker compose exec agents node dist/admin.js members "ERP Anchor"
//   (add-user also takes --client for a customer)
// It acts as the owner (OWNER_EMAIL).

async function main() {
  const [cmd, a1, a2] = process.argv.slice(2)
  const cfg = loadConfig()
  setBrand({ product: cfg.PRODUCT_NAME, short: cfg.PRODUCT_SHORT_NAME, operator: cfg.OPERATOR_NAME })
  if (!cfg.OWNER_EMAIL) throw new Error('OWNER_EMAIL is not set')
  const owner = normEmail(cfg.OWNER_EMAIL)
  const db = openDb(join(cfg.DATA_DIR, 'agents.sqlite'))
  const store = new ConnectorStore(db)
  const registry = new Registry(db, cfg.PROJECTS_DIR)
  store.ensureOwner(owner)
  const ado = workItemTracker(createAdoClient({ org: cfg.ADO_ORG ?? '', pat: cfg.ADO_PAT ?? '' }))
  const tools = new ConnectorTools({
    store,
    ado,
    unregister: () => undefined,
    createRepo: async () => {
      throw new Error('not available from the CLI')
    },
    cfg: {
      org: cfg.ADO_ORG ?? '',
      publicBaseUrl: cfg.PUBLIC_BASE_URL,
      webhookSecret: cfg.WEBHOOK_SECRET,
      assignee: cfg.ADO_ASSIGNEE,
      appsDomain: cfg.APPS_DOMAIN,
      ownerEmail: owner,
    },
    // Pausing from the CLI takes effect when the worker next looks (within a few minutes for held work).
    controls: {
      isPaused: (id) => isProjectPaused(db, id),
      setPaused: (id, paused) => setProjectPaused(db, id, paused),
      isAllPaused: () => isPaused(db),
      setAllPaused: (paused) => setFlag(db, 'paused', paused ? 'true' : 'false'),
      project: (id) => {
        const r = registry.get(id)
        return r ? { slug: r.slug, status: r.status } : undefined
      },
      stories: () => [],
    },
  })
  const need = (v: string | undefined, what: string) => {
    if (!v) throw new Error(`missing ${what}`)
    return v
  }
  switch (cmd) {
    case 'list':
      console.log(await tools.listUsers(owner))
      break
    case 'add-user': {
      const role: Exclude<Role, 'owner'> = process.argv.includes('--admin') ? 'admin' : process.argv.includes('--client') ? 'client' : 'member'
      console.log(tools.registerUser(owner, need(a1, 'email'), role))
      break
    }
    case 'remove-user':
      console.log(tools.removeUser(owner, need(a1, 'email')))
      break
    case 'grant':
      console.log(await tools.grantProject(owner, need(a1, 'email'), need(a2, 'project')))
      break
    case 'revoke':
      console.log(await tools.revokeProject(owner, need(a1, 'email'), need(a2, 'project')))
      break
    case 'set-owner':
      console.log(await tools.setProjectOwner(owner, need(a1, 'email'), need(a2, 'project')))
      break
    case 'members':
      console.log(await tools.listProjectMembers(owner, need(a1, 'project')))
      break
    default:
      console.log(
        'usage: admin.js list | add-user <email> [--admin|--client] | remove-user <email> | grant <email> <project> | revoke <email> <project> | set-owner <email> <project> | members <project>',
      )
      process.exitCode = 1
  }
}

main().catch((e) => {
  console.error((e as Error).message)
  process.exit(1)
})
