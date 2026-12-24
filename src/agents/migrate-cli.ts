import { join } from 'node:path'
import { createGit } from '../bootstrap/git.js'
import { agentDirs, federatedDir, loadConfig } from '../config.js'
import { codeHostFromConfig } from '../githost/fromConfig.js'
import { openDb } from '../queue/db.js'
import { Registry } from '../router/registry.js'
import { createFederatedAgents } from './federated.js'
import { applyMigration, planMigration, planText } from './migrate.js'

// Moves the registered projects onto specialist agents (run inside the agents container):
//   docker compose exec agents node dist/agents/migrate-cli.js           (dry run: report only)
//   docker compose exec agents node dist/agents/migrate-cli.js --apply   (commit per project)
// Run it while nothing is in the queue: it commits to each project's default branch.

async function main() {
  const apply = process.argv.includes('--apply')
  const only = process.argv.find((a) => a.startsWith('--project='))?.slice('--project='.length)
  const cfg = loadConfig()
  const dir = federatedDir(cfg)
  if (!dir) throw new Error('FEDERATED_AGENTS_REPO is not set')
  const git = createGit(codeHostFromConfig(cfg).gitAuth(), { name: cfg.GIT_AUTHOR_NAME, email: cfg.GIT_AUTHOR_EMAIL })
  const fed = createFederatedAgents({ repoUrl: cfg.FEDERATED_AGENTS_REPO, dir, git, log: console, minIntervalMs: 0 })
  const commit = await fed.sync()
  if (!commit) throw new Error(`the federated repo could not be cloned: ${fed.status().error ?? 'unknown error'}`)
  const db = openDb(join(cfg.DATA_DIR, 'agents.sqlite'))
  const registry = new Registry(db, cfg.PROJECTS_DIR)
  const projects = registry.list().filter((p) => p.status === 'active' && (!only || p.slug === only))
  const plans = planMigration({ projects, agentDirs: agentDirs(cfg), builtInDirs: [...cfg.EXTRA_AGENTS_DIRS, cfg.AGENTS_DIR, cfg.ROLES_DIR], federatedDir: dir })
  console.log(`Federated repo at ${commit.slice(0, 7)}.\n`)
  console.log(planText(plans))
  if (!apply) {
    console.log('\nDry run: nothing changed. Add --apply to commit.')
    return
  }
  for (const p of plans) {
    if (!p.changes.length || p.error) continue
    try {
      const sha = await applyMigration(p, { fetch: git.fetch, readAtRef: git.readAtRef!, commitFileToBase: git.commitFileToBase! })
      console.log(`${p.name}: ${sha ? `committed ${sha.slice(0, 8)} to ${p.base}` : 'already up to date'}`)
    } catch (e) {
      console.log(`${p.name}: NOT applied: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
