import { mkdirSync, readFileSync } from 'node:fs'
import { chmod, lchown } from 'node:fs/promises'
import { join } from 'node:path'
import { createAdoClient } from './ado/client.js'
import { checkAdoWebhooks, type HookClient } from './ado/hookcheck.js'
import { runAgent } from './agents/run.js'
import { createFederatedAgents, withFederatedAgents } from './agents/federated.js'
import { assignAgents } from './agents/assign.js'
import { listPacks } from './agents/packs.js'
import { applyMigration, planMigration, type MigrationProject, type ProjectPlan } from './agents/migrate.js'
import { hireAgent, type HireRequest } from './agents/hire.js'
import { runBootstrap } from './bootstrap/index.js'
import { createGit } from './bootstrap/git.js'
import { createProjectRepoSettings } from './project/settings.js'
import { SiteAccess, visibilityOfRow } from './hosting/siteAccess.js'
import { codeHostFromConfig } from './githost/fromConfig.js'
import { combineTrackers } from './tracker/combine.js'
import { createGithubIssuesApi } from './tracker/github/api.js'
import { createGithubIssuesTracker } from './tracker/github/index.js'
import { createJiraApi } from './tracker/jira/api.js'
import { createJiraTracker } from './tracker/jira/index.js'
import { createJiraSpaces } from './tracker/jira/spaces.js'
import { RefStore } from './tracker/refs.js'
import { createNotifier } from './notify.js'
import { runStory } from './story/index.js'
import { runCreateRepo } from './story/createRepo.js'
import { DEFAULT_REDIRECT_HOSTS, registerConnector } from './connector/http.js'
import { ConnectorStore } from './connector/store.js'
import { ConnectorTools } from './connector/tools.js'
import { PortalData } from './portal/data.js'
import { registerPortal } from './portal/http.js'
import { run, sh } from './util/exec.js'
import { describeDemoPurge, purgeDemo, runningWork, type DemoPurgeDeps } from './demo/purge.js'
import { createRunbooks } from './runbooks.js'
import { setBrand } from './brand.js'
import { agentDirs, federatedDir, isLive, loadConfig, stackDirs } from './config.js'
import { loadStacks } from './toolchain/catalog.js'
import { createToolchainCheck } from './toolchain/index.js'
import { ENGINE_VERSION } from './version.js'
import { setupCheck } from './setup/check.js'
import { latestDeployment, promote, recordDeployment } from './deploy/index.js'
import { serverCoordinator, workerCoordinator, type TeamCoordinator } from './team/coordinator.js'
import { TeamClient } from './team/client.js'
import { registerTeamApi, teamStatus } from './team/server.js'
import { postgresDb, sqliteDb } from './team/sql.js'
import { TeamStore } from './team/store.js'
import { loadOrJoin, startTeamWorker } from './team/worker.js'
import { hostname } from 'node:os'
import { createHostRunner, waitForHealthy } from './hosting/client.js'
import { TAGS } from './orchestrator/state.js'
import { dropProjectDb, provisionProjectDb } from './provision/postgres.js'
import { buildServer } from './http/server.js'
import { createLogger } from './log.js'
import { loadProjectConfig } from './project/config.js'
import { backfillTitles, isPaused, isProjectPaused, openDb, rememberTitle, SCHEMA_VERSION, schemaVersion, setFlag, setProjectPaused } from './queue/db.js'
import { enqueue, releaseHeld } from './queue/events.js'
import { createDriveApi } from './gdrive/api.js'
import { driveRefreshToken, registerDriveConnect } from './gdrive/connect.js'
import { createGdriveTracker, type DocRef } from './gdrive/tracker.js'
import { createTracker } from './tracker/composite.js'
import { changeTags, hasTag } from './tracker/types.js'
import { workItemTracker } from './tracker/workitem.js'
import { escapeHtml } from './util/html.js'
import { startWorker } from './queue/worker.js'
import { pruneDeleted, reconcileOnce } from './reconcile.js'
import { Registry, slugify } from './router/registry.js'
import { brand } from './brand.js'
import { AGENT_GID, initIsolation, type Isolation } from './agents/isolation.js'

// What agents must not read (the database, project secrets, logs) is private to the engine;
// the toolchain containers' shared HOME is writable by the agent group.
async function lockDownForAgents(cfg: { DATA_DIR: string; LOGS_DIR: string; SECRETS_DIR: string; PROJECTS_DIR: string }, iso: Isolation) {
  if (!iso.enabled) return
  for (const d of [cfg.DATA_DIR, cfg.SECRETS_DIR]) await chmod(d, 0o700).catch(() => undefined)
  await chmod(cfg.LOGS_DIR, 0o750).catch(() => undefined)
  const home = join(cfg.PROJECTS_DIR, '.toolchain-home')
  mkdirSync(home, { recursive: true })
  await lchown(home, -1, AGENT_GID).catch(() => undefined)
  await chmod(home, 0o2775).catch(() => undefined)
}

async function main() {
  const cfg = loadConfig()
  setBrand({ product: cfg.PRODUCT_NAME, short: cfg.PRODUCT_SHORT_NAME, operator: cfg.OPERATOR_NAME })
  const log = createLogger(cfg.LOGS_DIR, cfg.LOG_LEVEL)
  for (const d of [cfg.DATA_DIR, cfg.RUNS_DIR, cfg.PROJECTS_DIR, cfg.SECRETS_DIR]) mkdirSync(d, { recursive: true })
  const iso = initIsolation(cfg.AGENT_ISOLATION)
  await lockDownForAgents(cfg, iso)
  log.info({ agentIsolation: iso.enabled, detail: iso.reason }, iso.enabled ? 'agents run as their own user' : 'AGENT ISOLATION IS OFF: agents run as the engine user and can read its secrets')

  const db = openDb(join(cfg.DATA_DIR, 'agents.sqlite'))
  backfillTitles(db)
  const registry = new Registry(db, cfg.PROJECTS_DIR)
  const adoClient = createAdoClient({ org: cfg.ADO_ORG ?? '', pat: cfg.ADO_PAT ?? '' })
  // Google Drive as an alternative story tracker (projects created with tracker: gdrive).
  // Every part of the engine uses `ado`, which sends Drive projects' calls to Drive and
  // everything else to Azure DevOps unchanged.
  const gdrive =
    cfg.GOOGLE_CLIENT_ID && cfg.GOOGLE_CLIENT_SECRET
      ? createGdriveTracker({
          db,
          drive: createDriveApi({
            clientId: cfg.GOOGLE_CLIENT_ID,
            clientSecret: cfg.GOOGLE_CLIENT_SECRET,
            refreshToken: () => driveRefreshToken(db, cfg.GOOGLE_DRIVE_REFRESH_TOKEN),
          }),
          rootFolderId: cfg.GOOGLE_DRIVE_ROOT_FOLDER_ID,
          // A story the engine creates itself (a split part): queue it, as an ADO webhook would.
          onStoryCreated: (id, rev, projectId) => {
            if (enqueue(db, { eventType: 'workitem.created', workItemId: id, rev, projectIdHint: projectId }) !== null) kickWorker()
          },
        })
      : undefined
  // Jira and GitHub Issues (src/tracker/jira, src/tracker/github), next to Azure DevOps and
  // Drive: the combined tracker sends each call to the tracker that owns the id or project.
  const refs = new RefStore(db)
  const jiraApi =
    cfg.JIRA_URL && cfg.JIRA_EMAIL && cfg.JIRA_API_TOKEN
      ? createJiraApi({ baseUrl: cfg.JIRA_URL, email: cfg.JIRA_EMAIL, token: cfg.JIRA_API_TOKEN, projectTemplate: cfg.JIRA_PROJECT_TEMPLATE })
      : undefined
  const jira =
    jiraApi
      ? createJiraTracker({
          api: jiraApi,
          refs,
          storyTypes: cfg.JIRA_STORY_TYPES,
          taskType: cfg.JIRA_TASK_TYPE,
        })
      : undefined
  const githubIssues =
    (cfg.TRACKER === 'github-issues' || cfg.ENABLE_GITHUB_ISSUES) && cfg.GITHUB_TOKEN
      ? createGithubIssuesTracker({ api: createGithubIssuesApi({ token: cfg.GITHUB_TOKEN }), refs, owner: cfg.GITHUB_ISSUES_OWNER ?? cfg.GITHUB_OWNER ?? '' })
      : undefined
  const workItems = workItemTracker(createTracker(adoClient, gdrive))
  const forNewProjects = cfg.TRACKER === 'jira' && jira ? jira : cfg.TRACKER === 'github-issues' && githubIssues ? githubIssues : workItems
  const ado = combineTrackers(workItems, [jira, githubIssues].filter((t): t is NonNullable<typeof t> => !!t), forNewProjects)
  // The MCP's "doc saved" call: POST to our own public /webhook, exactly like ADO does.
  const postGdriveHook = async (ref: DocRef, eventType: 'created' | 'updated') => {
    const res = await fetch(`${cfg.PUBLIC_BASE_URL.replace(/\/$/, '')}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': cfg.WEBHOOK_SECRET },
      body: JSON.stringify({ source: 'gdrive', folderId: ref.folderId, docId: ref.docId, fileName: ref.fileName, eventType }),
    })
    if (!res.ok) throw new Error(`the webhook answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
  }

  // Where code lives (CODE_HOST); every gh / host REST call goes through it.
  const codeHost = codeHostFromConfig(cfg)
  // "<owner>/<name>" for a repo URL the engine would have created on its code host.
  const ownRepoName = (url: string) => {
    const name = url.replace(/\.git$/i, '').replace(/\/+$/, '').split('/').pop()
    return name && url.replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase() === codeHost.urlFor(name).toLowerCase() ? `${codeHost.owner}/${name}` : null
  }
  const git = createGit(codeHost.gitAuth(), { name: cfg.GIT_AUTHOR_NAME, email: cfg.GIT_AUTHOR_EMAIL })
  // Agent definitions from the federated repo, pulled right before each agent is created.
  const federated = createFederatedAgents({ repoUrl: cfg.FEDERATED_AGENTS_REPO, dir: federatedDir(cfg), git, log })
  const agentRunner = withFederatedAgents(runAgent, federated)
  void federated.sync()
  // Every deploy carries the project's site visibility (public / private / unpublished).
  const host = createHostRunner(cfg.HOST_RUNNER_URL, cfg.HOST_RUNNER_TOKEN, fetch, (slug) => visibilityOfRow(registry.getBySlug(slug)))
  const stacks = loadStacks(stackDirs(cfg))
  const toolchain =
    cfg.TOOLCHAIN_CHECK === 'on'
      ? createToolchainCheck({
          stacks,
          agentDirs: agentDirs(cfg),
          projectsDir: cfg.PROJECTS_DIR,
          run: (c) => sh(c, { timeoutMs: 30_000 }),
          host: cfg.HOST_RUNNER_TOKEN ? host : undefined,
        })
      : undefined
  log.info({ stacks: stacks.map((s) => s.id), toolchainCheck: cfg.TOOLCHAIN_CHECK }, 'stack catalog loaded')
  const notify = createNotifier({ user: cfg.SMTP_USER, pass: cfg.SMTP_PASS, to: cfg.NOTIFY_EMAIL_TO, log })
  // Best-match specialists for a new project's tiers, hiring the ones that don't exist yet.
  const agentsPage = (name: string) => `${cfg.PUBLIC_BASE_URL.replace(/\/$/, '')}/agents/${encodeURIComponent(name)}`
  // Hiring, from a new project's setup (when AGENT_HIRING=on) or the Agents page; the owner
  // is emailed either way.
  const hireWithNotice = federated.dir
    ? async (r: HireRequest) => {
        const forWhat = r.projectName ? ` for ${r.projectName}` : ''
        const kind = r.framework ? `${r.framework} ${r.role}` : `${r.name ?? r.role}`
        try {
          const h = await hireAgent(r, { fed: federated, runAgent: agentRunner, agentDirs: agentDirs(cfg), model: cfg.AGENT_MODEL, apiKey: cfg.ANTHROPIC_API_KEY, budgetUsd: cfg.HIRE_BUDGET_USD, scratchDir: join(cfg.PROJECTS_DIR, '.hire'), runsDir: cfg.RUNS_DIR, log })
          if (!h.existing) {
            await notify.notify(
              `Hired ${h.name}${forWhat}`,
              `${r.projectName ? `${r.projectName} needed ${r.framework ? `a ${r.role} specialist for ${r.framework}` : `an agent for ${r.purpose ?? r.role}`} and none existed, so ` : 'On request: '}${h.name} was hired (started from ${h.clonedFrom}) and is active now.\n` +
                `Detected: ${r.tags.join(', ') || 'nothing'}. Cost $${h.costUsd.toFixed(2)}. Commit ${h.commit?.slice(0, 7) ?? '?'} in the federated agents repo.\n\nReview or change it: ${agentsPage(h.name)}`,
            )
          }
          return h
        } catch (e) {
          await notify.notify(`Could not hire the ${kind} agent${forWhat}`, `${(e as Error).message}\n\n${r.projectName ? `The ${r.role} tier keeps the generic ${r.role} agent. ` : ''}${agentsPage(r.role)}`)
          throw e
        }
      }
    : undefined
  const hire = cfg.AGENT_HIRING === 'on' ? hireWithNotice : undefined
  // "Assign best agents" on the Agents page, for projects that already exist.
  const assignPlanner = federated.dir
    ? {
        plan: (projects: MigrationProject[]) => planMigration({ projects, agentDirs: agentDirs(cfg), builtInDirs: [cfg.AGENTS_DIR], federatedDir: federated.dir! }),
        apply: (plan: ProjectPlan, by: string) => applyMigration(plan, git as Parameters<typeof applyMigration>[1], { allowDifferent: true, by }),
      }
    : undefined
  const assignBest = federated.dir ? (dir: string, slug: string, name: string) => assignAgents({ dir, slug, name, agentDirs: agentDirs(cfg), hire }) : undefined
  const provision = (slug: string) => {
    if (!cfg.PROVISION_DATABASE_URL) throw new Error('PROVISION_DATABASE_URL is not set')
    return provisionProjectDb({ provisionUrl: cfg.PROVISION_DATABASE_URL, dbHost: cfg.PROJECT_DB_HOST, secretsDir: cfg.SECRETS_DIR, slug })
  }
  const store = new ConnectorStore(db)
  if (cfg.OWNER_EMAIL) store.ensureOwner(cfg.OWNER_EMAIL)
  const projectIsLive = (slug: string) => {
    if (isLive(cfg, slug)) return true
    // A team worker works the projects the team server set up (and allowed).
    if (cfg.TEAM_ROLE === 'worker') return !cfg.DRY_RUN && !!registry.getBySlug(slug)
    if (cfg.DRY_RUN || !cfg.MCP_PROJECTS_LIVE) return false
    const row = registry.getBySlug(slug)
    return !!row && !!store.creatorOf(row.ado_project_id)
  }
  // Late-bound: the worker starts after the connector tools are built.
  let kickWorker = () => {}
  const recipients = (adoProjectId: string) =>
    store
      .projectMembers(adoProjectId)
      .filter((m) => m.userRole === 'client')
      .map((m) => m.email)
  const demoDeps: DemoPurgeDeps = {
    db,
    registry,
    projectsDir: cfg.PROJECTS_DIR,
    runsDir: cfg.RUNS_DIR,
    appsDomain: cfg.APPS_DOMAIN,
    githubOwner: codeHost.owner,
    ownRepoName,
    purgeApp: (slug) => {
      if (!host.purge) throw new Error('host-runner cannot purge')
      return host.purge(slug)
    },
    dropDb: (slug) => {
      if (!cfg.PROVISION_DATABASE_URL) throw new Error('PROVISION_DATABASE_URL is not set')
      return dropProjectDb({ provisionUrl: cfg.PROVISION_DATABASE_URL, secretsDir: cfg.SECRETS_DIR, slug })
    },
    canDeleteRepo: () => codeHost.canDeleteRepo(),
    deleteRepo: (r) => codeHost.deleteRepo(r),
    deleteTrackerProject: (id) => ado.deleteProject(id),
    forgetAccess: (id) => store.forgetProject(id),
  }
  const environmentsOf = (id: string) => {
    const pick = (env: 'staging' | 'production' | 'default') => latestDeployment(db, id, env)
    const s = pick('staging')
    const p = pick('production')
    const d = pick('default')
    return {
      staging: s && { sha: s.sha, url: s.url, at: s.at },
      production: p && { sha: p.sha, url: p.url, at: p.at, by: p.by },
      single: d && { sha: d.sha, url: d.url, at: d.at },
    }
  }
  const runbooks = createRunbooks({ builtInDir: cfg.PLAYBOOKS_DIR, dir: cfg.RUNBOOKS_DIR ?? join(cfg.DATA_DIR, 'runbooks'), onError: (msg) => log.warn({ msg }, 'skipped a broken runbook') })
  const tools = new ConnectorTools({
    agents: hireWithNotice
      ? {
          list: () =>
            listPacks(agentDirs(cfg)).map((p) => ({ name: p.manifest.name, role: p.manifest.role ?? null, frameworks: p.manifest.frameworks, active: p.manifest.status === 'ready', description: p.manifest.description, hiredFor: p.manifest.hiredFor ?? null })),
          hire: hireWithNotice,
        }
      : undefined,
    promote: async (id, o) => {
      const row = registry.get(id)
      if (!row) return { ok: false, message: 'That project is not set up by the agents yet.' }
      const config = await loadProjectConfig(row.folder).catch(() => null)
      if (!config) return { ok: false, message: `${row.name} has no readable .agents/project.yaml.` }
      return promote(row, config, o, {
        db,
        git,
        host,
        waitForHealthy: (url) => waitForHealthy(url),
        provisionProdDb: cfg.PROVISION_DATABASE_URL
          ? (slug) => provisionProjectDb({ provisionUrl: cfg.PROVISION_DATABASE_URL!, dbHost: cfg.PROJECT_DB_HOST, secretsDir: cfg.SECRETS_DIR, slug, production: true })
          : undefined,
        secretsDir: cfg.SECRETS_DIR,
        appsDomain: cfg.APPS_DOMAIN,
        log,
      })
    },
    playbooks: () => runbooks.playbooks(),
    demo: {
      running: (id) => runningWork(db, registry, id),
      describe: (t) => describeDemoPurge(t, demoDeps),
      purge: (t) => purgeDemo(t, demoDeps),
    },
    store,
    ado,
    // New projects in Jira: create_project checks, adopts and marks Jira spaces.
    jira:
      cfg.TRACKER === 'jira' && jiraApi
        ? createJiraSpaces({ api: jiraApi, email: cfg.JIRA_EMAIL!, storyTypes: cfg.JIRA_STORY_TYPES, taskType: cfg.JIRA_TASK_TYPE })
        : undefined,
    repoDescription: (name) => codeHost.repoDescription?.(codeHost.urlFor(name)) ?? Promise.resolve(null),
    canPush: (url) => codeHost.canPush?.(url) ?? Promise.resolve(null),
    gdrive,
    postGdriveHook,
    notify: (subject, text) => notify.notify(subject, text),
    // create_project's first story: queued now, as its webhook would be.
    kickoff: async (projectId, storyId) => {
      const [r] = await ado.getRevs([storyId])
      if (!r) throw new Error(`story #${storyId} not found`)
      if (enqueue(db, { eventType: 'workitem.created', workItemId: storyId, rev: r.rev, projectIdHint: projectId }) !== null) kickWorker()
    },
    deletedProjects: () => adoClient.listDeletedProjects!(),
    webhooks: {
      list: (projectId) => adoClient.listWorkItemHooks!(projectId),
      test: (projectId, url, headers) =>
        checkAdoWebhooks({
          client: adoClient as HookClient,
          projectId,
          url,
          headers,
        }),
    },
    unregister: (id) => registry.remove(id),
    createRepo: (name, description) => codeHost.createRepo(name, description),
    repoUrlFor: (name) => codeHost.urlFor(name),
    cfg: {
      org: cfg.ADO_ORG ?? '',
      publicBaseUrl: cfg.PUBLIC_BASE_URL,
      webhookSecret: cfg.WEBHOOK_SECRET,
      assignee: cfg.ADO_ASSIGNEE,
      appsDomain: cfg.APPS_DOMAIN,
      ownerEmail: cfg.OWNER_EMAIL ?? '',
      githubOwner: cfg.GITHUB_OWNER,
      manualStart: cfg.MANUAL_START,
    },
    controls: {
      isPaused: (id) => isProjectPaused(db, id),
      setPaused: (id, paused) => {
        setProjectPaused(db, id, paused)
        if (!paused && releaseHeld(db)) kickWorker()
      },
      isAllPaused: () => isPaused(db),
      setAllPaused: (paused) => {
        setFlag(db, 'paused', paused ? 'true' : 'false')
        if (!paused) kickWorker()
      },
      project: (id) => {
        const r = registry.get(id)
        return r ? { slug: r.slug, status: r.status, bootstrapStoryId: r.bootstrap_story_id, lastError: r.last_error } : undefined
      },
      triggers: (id) => registry.get(id)?.triggers ?? null,
      environments: environmentsOf,
      setTriggers: (id, json) => {
        if (!registry.get(id)) return false
        registry.update(id, { triggers: json })
        return true
      },
      stories: (id) =>
        (
          db.prepare('SELECT work_item_id, status, state, updated_at FROM stories WHERE ado_project_id = ? ORDER BY updated_at DESC LIMIT 20').all(id) as {
            work_item_id: number
            status: string
            state: string
            updated_at: number
          }[]
        ).map((r) => {
          let costUsd = 0
          try {
            costUsd = Number((JSON.parse(r.state) as { costUsd?: number }).costUsd ?? 0)
          } catch {
            /* keep 0 */
          }
          return { workItemId: Number(r.work_item_id), status: r.status, costUsd, updatedAt: Number(r.updated_at) }
        }),
    },
  })
  const providers = {
    ...(cfg.GOOGLE_CLIENT_ID && cfg.GOOGLE_CLIENT_SECRET ? { google: { clientId: cfg.GOOGLE_CLIENT_ID, clientSecret: cfg.GOOGLE_CLIENT_SECRET } } : {}),
    ...(cfg.MS_CLIENT_ID && cfg.MS_CLIENT_SECRET ? { microsoft: { clientId: cfg.MS_CLIENT_ID, clientSecret: cfg.MS_CLIENT_SECRET } } : {}),
  }

  const live = {
    runStory: (route: { project: Parameters<typeof runStory>[0]['project']; config: Parameters<typeof runStory>[0]['config']; workItemId: number }) =>
      runStory(
        { project: route.project, config: route.config, workItemId: route.workItemId },
        {
          ado,
          db,
          git,
          runAgent: agentRunner,
          ensureDb: (slug) => provision(slug),
          openPullRequest: (dir, p) => codeHost.openPullRequest(dir, p),
          waitForDeploy: (repoUrl, sha) => codeHost.waitForCi(repoUrl, sha),
          host,
          waitForHealthy: (url) => waitForHealthy(url),
          notify,
          recipients,
          toolchain,
          teamLock: team ? (name, fn) => team!.withLock(name, fn) : undefined,
          hire,
          log,
          cfg: { agentDirs: agentDirs(cfg), runsDir: cfg.RUNS_DIR, agentModel: cfg.AGENT_MODEL, anthropicApiKey: cfg.ANTHROPIC_API_KEY, appsDomain: cfg.APPS_DOMAIN },
        },
      ),
    isLive: projectIsLive,
    bootstrap: (route: { project: Parameters<typeof runBootstrap>[0]['project']; workItemId: number | null; repoUrl: string | null }) =>
      runBootstrap(
        { project: route.project, workItemId: route.workItemId, repoUrl: route.repoUrl },
        {
          ado,
          registry,
          git,
          runAgent: agentRunner,
          host,
          waitForHealthy: (url) => waitForHealthy(url),
          provisionDb: (slug) => provision(slug),
          openPullRequest: (dir, p) => codeHost.openPullRequest(dir, p),
          repoUrlFor: (slug) => codeHost.urlFor(slug),
          notify,
          recipients,
          requestedStack: (id) => store.projectMeta(id)?.stack ?? null,
          toolchain,
          recordDeploy: (d) => recordDeployment(db, d),
          assignAgents: assignBest,
          log,
          cfg: {
            templatesDir: cfg.TEMPLATES_DIR,
            agentDirs: agentDirs(cfg),
            secretsDir: cfg.SECRETS_DIR,
            runsDir: cfg.RUNS_DIR,
            appsDomain: cfg.APPS_DOMAIN,
            agentModel: cfg.AGENT_MODEL,
            anthropicApiKey: cfg.ANTHROPIC_API_KEY,
            stack: 'react-node-postgres',
            maxFixRounds: 2,
            budgetUsd: 20,
            newProject: { merge: cfg.NEW_PROJECT_MERGE, staging: cfg.NEW_PROJECT_STAGING, triggers: cfg.NEW_PROJECT_TRIGGERS },
          },
        },
      ),
    createRepo: (route: Parameters<typeof runCreateRepo>[0]) =>
      runCreateRepo(route, { ado, registry, git, log, repoExists: (u) => codeHost.repoExists(u), createRepo: (n, d) => codeHost.createRepo(n, d), repoUrlFor: (n) => codeHost.urlFor(n) }),
    reportMisconfigured: async (route: { workItemId: number; reason: string; project: { name: string } }) => {
      const wi = await ado.getStory(route.workItemId)
      if (!wi || hasTag(wi.tags, TAGS.blocked)) return `misconfigured: ${route.reason}`
      await changeTags(ado, wi.id, [TAGS.blocked])
      await ado.comment(
        wi.project || route.project.name,
        wi.id,
        `<p><b>${brand.product}</b>: this project's agent configuration has a problem, so I can't work on this story.</p><pre>${escapeHtml(route.reason)}</pre>`,
      )
      return `misconfigured (reported on #${wi.id}): ${route.reason}`
    },
  }

  // ---- team mode ----------------------------------------------------------------------
  let team: TeamCoordinator | undefined
  let teamStore: TeamStore | undefined
  let teamClient: TeamClient | undefined
  const minWorkerVersion = cfg.TEAM_MIN_WORKER_VERSION ?? ENGINE_VERSION
  if (cfg.TEAM_ROLE === 'server') {
    teamStore = await new TeamStore(cfg.TEAM_DATABASE_URL ? await postgresDb(cfg.TEAM_DATABASE_URL) : sqliteDb(db)).init()
    await teamStore.ensureServerWorker(ENGINE_VERSION)
    team = serverCoordinator(teamStore)
    log.info({ store: cfg.TEAM_DATABASE_URL ? 'postgres' : 'sqlite', minWorkerVersion }, 'team server')
  } else if (cfg.TEAM_ROLE === 'worker') {
    const name = cfg.TEAM_WORKER_NAME ?? hostname()
    const id = await loadOrJoin(join(cfg.DATA_DIR, 'team-worker.json'), {
      serverUrl: cfg.TEAM_SERVER_URL!,
      joinCode: cfg.TEAM_JOIN_CODE,
      name,
      trackerUser: cfg.TEAM_TRACKER_USER!,
      version: ENGINE_VERSION,
    })
    teamClient = new TeamClient(id.serverUrl, id.token)
    team = workerCoordinator(teamClient, { workerId: id.workerId, trackerUser: cfg.TEAM_TRACKER_USER! })
    log.info({ server: id.serverUrl, worker: id.name, workerId: id.workerId, trackerUser: cfg.TEAM_TRACKER_USER }, 'team worker')
  }

  const worker = startWorker({
    db,
    log,
    agentIdentity: cfg.ADO_AGENT_IDENTITY,
    maxAttempts: cfg.MAX_EVENT_ATTEMPTS,
    router: {
      ado,
      registry,
      loadProjectConfig,
      autobuildTag: cfg.AUTOBUILD_TAG,
      onTitle: (id, title) => rememberTitle(db, id, title),
      pendingTriggers: (id) => store.projectMeta(id)?.pendingTriggers,
      repoHostOwns: (url) => codeHost.owns(url),
      manualStart: cfg.MANUAL_START,
      team: team ? { bootstrap: team.role === 'server', accept: (s, a) => team!.accept(s, a) } : undefined,
    },
    team,
    executor: { db, log, runsDir: cfg.RUNS_DIR, dryRun: cfg.DRY_RUN, live },
    slots: cfg.MAX_PARALLEL_STORIES,
  })
  kickWorker = worker.kick

  const onRegister = async ({ adoProject, repoUrl }: { adoProject: string; repoUrl: string }) => {
    const p = await ado.getProject(adoProject)
    if (!p) return { status: 404, message: `tracker project "${adoProject}" not found` }
    const existing = registry.get(p.id)
    if (existing?.status === 'active') return { status: 409, message: `${p.name} is already registered (slug ${existing.slug})` }
    const row = existing ?? registry.claimForBootstrap({ adoProjectId: p.id, name: p.name, storyId: null, repoUrl })
    if (!row) return { status: 409, message: 'registration already in progress' }
    if (!projectIsLive(row.slug)) return { status: 409, message: `add "${row.slug}" to LIVE_PROJECTS (and DRY_RUN=false) first; registered as ${row.status}` }
    log.info({ project: p.name, slug: row.slug }, 'registration started')
    void live
      .bootstrap({ project: row, workItemId: null, repoUrl })
      .then((out) => log.info({ project: p.name }, `registration: ${out}`))
      .catch((e) => log.error({ project: p.name, err: (e as Error).message }, 'registration failed'))
    return { status: 202, message: `registering ${p.name} as "${row.slug}"; it clones the repo, describes it in .agents/ and opens a PR. Watch /status.` }
  }

  const ownerPassword = cfg.OWNER_EMAIL && cfg.OWNER_PASSWORD_HASH ? { email: cfg.OWNER_EMAIL, hash: cfg.OWNER_PASSWORD_HASH } : undefined
  const app = buildServer({
    onRegister,
    setupGuide: () => {
      try {
        return readFileSync(join(cfg.SITE_DIR, 'SETUP.md'), 'utf8').replaceAll('{{REPO}}', cfg.SETUP_REPO_URL)
      } catch {
        return null
      }
    },
    setupCheck: (write) =>
      setupCheck({ tracker: ado, codeHost, autobuildTag: cfg.AUTOBUILD_TAG, write, ours: (p) => !!registry.get(p.id) || projectIsLive(slugify(p.name)) }),
    extend: (a) => {
      registerConnector(a, { store, tools, log, baseUrl: cfg.PUBLIC_BASE_URL, providers, password: ownerPassword, redirectHosts: [...DEFAULT_REDIRECT_HOSTS, ...(cfg.CONNECTOR_REDIRECT_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)] })
      if (cfg.GOOGLE_CLIENT_ID && cfg.GOOGLE_CLIENT_SECRET) {
        registerDriveConnect(a, { db, store, log, baseUrl: cfg.PUBLIC_BASE_URL, clientId: cfg.GOOGLE_CLIENT_ID, clientSecret: cfg.GOOGLE_CLIENT_SECRET, scope: cfg.GOOGLE_DRIVE_SCOPE })
      }
      const teamView = teamStore
        ? {
            status: () => teamStatus(teamStore!, { version: ENGINE_VERSION, minWorkerVersion, heartbeatSec: cfg.TEAM_HEARTBEAT_SEC }),
            joinCode: (note: string) => teamStore!.createJoinCode(note),
            reassign: (story: string, to: string) => teamStore!.reassign(story, to),
            remove: (id: string) => teamStore!.removeWorker(id),
          }
        : undefined
      registerPortal(a, { store, tools, data: new PortalData(db, registry, ado, cfg.APPS_DOMAIN), registry, worker, log, baseUrl: cfg.PUBLIC_BASE_URL, adoOrg: cfg.ADO_ORG ?? '', providers, team: teamView, environments: environmentsOf, password: ownerPassword, projectRepo: createProjectRepoSettings(git, registry), host, appsDomain: cfg.APPS_DOMAIN, siteAccess: new SiteAccess(db), runbooks, agents: { dirs: agentDirs(cfg), builtInDir: cfg.AGENTS_DIR, model: cfg.AGENT_MODEL, federatedDir: federated.dir, federated: () => federated.status(), assign: assignPlanner, hire: hireWithNotice, fed: federated.dir ? federated : undefined } })
      if (teamStore) {
        registerTeamApi(a, {
          store: teamStore,
          version: ENGINE_VERSION,
          minWorkerVersion,
          adminToken: cfg.ADMIN_TOKEN,
          heartbeatSec: cfg.TEAM_HEARTBEAT_SEC,
          log,
          projects: () =>
            registry
              .list()
              .filter((p) => p.status === 'active')
              .map((p) => ({ adoProjectId: p.ado_project_id, name: p.name, slug: p.slug, repoUrl: p.repo_url, repoMode: p.repo_mode, triggers: p.triggers ?? null })),
        })
      }
    },
    portalHome: true,
    publicBaseUrl: cfg.PUBLIC_BASE_URL,
    worker,
    db,
    registry,
    log,
    webhookSecret: cfg.WEBHOOK_SECRET,
    adminToken: cfg.ADMIN_TOKEN,
    dryRun: cfg.DRY_RUN,
    onEnqueued: worker.kick,
    gdrive,
    jira,
    githubIssues,
    trackerAgentIdentity: cfg.TRACKER_AGENT_IDENTITY,
  })

  let reconcileTimer: NodeJS.Timeout | undefined
  const tick = () =>
    reconcileOnce({ db, ado, registry, autobuildTag: cfg.AUTOBUILD_TAG, log })
      .then((r) => r.enqueued && worker.kick())
      .catch((e) => log.warn({ err: (e as Error).message }, 'reconcile failed'))
      .then(() => pruneDeleted({ db, ado, log }))
      .catch((e) => log.warn({ err: (e as Error).message }, 'pruning deleted stories failed'))
  if (cfg.RECONCILE_INTERVAL_SEC > 0) {
    reconcileTimer = setInterval(tick, cfg.RECONCILE_INTERVAL_SEC * 1000)
    setTimeout(tick, 30_000)
  }

  const teamWorker = teamClient
    ? startTeamWorker({
        client: teamClient,
        db,
        registry,
        clone: (url, dir) => git.clone(url, dir),
        version: ENGINE_VERSION,
        heartbeatSec: cfg.TEAM_HEARTBEAT_SEC,
        queue: worker,
        onWake: () => void tick(),
        log,
      })
    : undefined

  await app.listen({ port: cfg.PORT, host: cfg.HOST })
  log.info({ port: cfg.PORT, dryRun: cfg.DRY_RUN, live: cfg.DRY_RUN ? [] : cfg.LIVE_PROJECTS, org: cfg.ADO_ORG }, 'tonkasource-agents started')
  const dbSchema = schemaVersion(db)
  if (dbSchema > SCHEMA_VERSION) {
    log.warn({ dbSchema, codeSchema: SCHEMA_VERSION }, 'the database is NEWER than this code (rolled back?). Running anyway: schema changes are additive. See VERSIONS.md')
  } else {
    log.info({ dbSchema, codeSchema: SCHEMA_VERSION }, 'database schema version')
  }

  const shutdown = async (signal: string) => {
    log.info({ signal }, 'shutting down')
    if (reconcileTimer) clearInterval(reconcileTimer)
    teamWorker?.stop()
    await app.close()
    await worker.stop()
    db.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
