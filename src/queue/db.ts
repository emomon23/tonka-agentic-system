import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// One SQLite file holds the event queue, the project registry, run records and flags.
// node:sqlite is synchronous, so each statement is atomic with respect to this process.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id    INTEGER NOT NULL,
  rev             INTEGER NOT NULL,
  event_type      TEXT    NOT NULL,
  project_hint    TEXT,
  payload         TEXT    NOT NULL,
  status          TEXT    NOT NULL DEFAULT 'pending',   -- pending | processing | done | skipped | failed
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  outcome         TEXT,
  received_at     INTEGER NOT NULL,
  processed_at    INTEGER,
  UNIQUE (work_item_id, rev)
);
CREATE INDEX IF NOT EXISTS events_pending ON events (status, next_attempt_at, id);

CREATE TABLE IF NOT EXISTS projects (
  ado_project_id     TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  slug               TEXT NOT NULL UNIQUE,
  repo_url           TEXT,
  folder             TEXT NOT NULL,
  status             TEXT NOT NULL,                     -- bootstrapping | failed | active
  bootstrap_story_id INTEGER,
  last_error         TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id       INTEGER NOT NULL,
  ado_project_id TEXT,
  work_item_id   INTEGER NOT NULL,
  rev            INTEGER NOT NULL,
  decision       TEXT    NOT NULL,
  dry_run        INTEGER NOT NULL,
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stories (
  ado_project_id TEXT    NOT NULL,
  work_item_id   INTEGER NOT NULL,
  status         TEXT    NOT NULL,                       -- running | blocked | needs-info | shipped
  state          TEXT    NOT NULL,                       -- JSON progress (steps, cost, commits, tasks)
  last_error     TEXT,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (ado_project_id, work_item_id)
);

-- Story titles for the portal (queued stories have no state yet). Filled from webhooks,
-- from every work item read, and from ADO for anything still missing.
CREATE TABLE IF NOT EXISTS work_item_titles (
  work_item_id INTEGER PRIMARY KEY,
  title        TEXT NOT NULL,
  updated_at   INTEGER NOT NULL
);

-- Google Drive story tracker (src/gdrive/tracker.ts): a project is a Drive folder and
-- each story or task is a Google Doc. The doc holds the text; state, tags and links live
-- here. Ids start at 1,000,000 so they never collide with ADO work item ids.
CREATE TABLE IF NOT EXISTS gdrive_projects (
  project_id      TEXT PRIMARY KEY,                       -- 'gdrive:<folderId>'
  name            TEXT NOT NULL UNIQUE COLLATE NOCASE,
  folder_id       TEXT NOT NULL UNIQUE,
  tasks_folder_id TEXT,
  created_at      INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gdrive_items (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT    NOT NULL,
  doc_id      TEXT    NOT NULL UNIQUE,
  type        TEXT    NOT NULL,                           -- User Story | Task
  title       TEXT    NOT NULL,
  state       TEXT    NOT NULL,
  tags        TEXT    NOT NULL DEFAULT '',
  assigned_to TEXT,
  relations   TEXT    NOT NULL DEFAULT '[]',              -- JSON [{rel, id}]
  rev         INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT    NOT NULL
);

-- Jira, GitHub Issues and later trackers (src/tracker/refs.ts): the engine's numeric id
-- for each native issue ('ANC-12', 'owner/repo#7'), and links the engine made that the
-- tracker can't hold natively. Ids start at 10,000,000 (ADO < 1,000,000; Drive from
-- 1,000,000) so they never collide.
CREATE TABLE IF NOT EXISTS tracker_refs (
  id         INTEGER PRIMARY KEY,
  tracker    TEXT    NOT NULL,                            -- jira | github-issues
  native     TEXT    NOT NULL,
  project_id TEXT    NOT NULL,
  relations  TEXT    NOT NULL DEFAULT '[]',               -- JSON [{rel, id}]
  created_at INTEGER NOT NULL,
  UNIQUE (tracker, native)
);

-- App deploys per environment (src/deploy): what is on staging, what was promoted to
-- production, and when. 'default' is a project without staging.
CREATE TABLE IF NOT EXISTS deployments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT    NOT NULL,
  env         TEXT    NOT NULL,                           -- staging | production | default
  sha         TEXT    NOT NULL,
  url         TEXT,
  conclusion  TEXT    NOT NULL,                           -- success | failure | ...
  story_id    INTEGER,
  by          TEXT,                                       -- who promoted (email), null = agents
  detail      TEXT,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deployments_project ON deployments (project_id, env, id);

-- Private sites (projects.visibility = private): a one-time ticket from the dashboard
-- sign-in, swapped on the site's own host for a session cookie scoped to that host.
CREATE TABLE IF NOT EXISTS site_tickets (
  ticket_hash TEXT PRIMARY KEY,
  host        TEXT NOT NULL,
  email       TEXT NOT NULL,
  next        TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS site_sessions (
  token_hash TEXT PRIMARY KEY,
  host       TEXT NOT NULL,
  email      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

// Columns added after phase 1; applied to existing databases on open.
const ADDED_COLUMNS: [table: string, column: string, ddl: string][] = [
  ['projects', 'mode', 'TEXT'], // scaffold | onboard
  ['projects', 'state', 'TEXT'], // JSON: bootstrap progress (steps done, cost, commits)
  ['projects', 'repo_mode', "TEXT NOT NULL DEFAULT 'github'"], // github | local (no GitHub repo yet)
  ['projects', 'triggers', 'TEXT'], // JSON ProjectTriggers, null = project.yaml trigger (schema 2)
  ['projects', 'links', 'TEXT'], // JSON [{name, url}]: environment links shown on the dashboard (schema 6)
  ['projects', 'visibility', 'TEXT'], // public | private | unpublished; null = public (schema 7)
]

// Stored in the DB as PRAGMA user_version. Bump it with every schema change, and keep
// changes additive (new tables/columns only) so older code still runs on a newer DB and
// a rollback (VERSIONS.md, scripts/rollback.sh) can keep the data.
//   0: before versioning (engine version 1)   1: the version-1 tables   2: projects.triggers
//   3: mcp_projects.demo / stack / pending_triggers / created_repo_url (src/connector/store.ts)
//   4: tracker_refs (Jira and GitHub Issues ids and links)
//   5: deployments (staging and production deploys, promotions)
//   6: projects.links (dashboard environment links)
//   7: projects.visibility, site_tickets, site_sessions (public / private / unpublished sites)
export const SCHEMA_VERSION = 7

export function schemaVersion(db: DatabaseSync): number {
  return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
}

export function openDb(file: string): DatabaseSync {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
  db.exec(SCHEMA)
  for (const [table, column, ddl] of ADDED_COLUMNS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
  }
  // Never lower it: older code on a newer DB leaves the newer number in place.
  if (schemaVersion(db) < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  return db
}

export function getFlag(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value
}

export function setFlag(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

// ---- titles ------------------------------------------------------------------------------
export function rememberTitle(db: DatabaseSync, workItemId: number, title: unknown, now = Date.now()): void {
  if (typeof title !== 'string' || !title.trim() || !(workItemId > 0)) return
  db.prepare(
    'INSERT INTO work_item_titles (work_item_id, title, updated_at) VALUES (?, ?, ?) ON CONFLICT(work_item_id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at',
  ).run(workItemId, title.trim().slice(0, 250), now)
}

export function titlesFor(db: DatabaseSync, ids: number[]): Map<number, string> {
  const out = new Map<number, string>()
  if (!ids.length) return out
  const rows = db.prepare('SELECT work_item_id, title FROM work_item_titles WHERE work_item_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as {
    work_item_id: number
    title: string
  }[]
  for (const r of rows) out.set(Number(r.work_item_id), r.title)
  return out
}

// One-time fill from titles the story and setup states already know.
export function backfillTitles(db: DatabaseSync): void {
  db.exec(`INSERT OR IGNORE INTO work_item_titles (work_item_id, title, updated_at)
    SELECT work_item_id, json_extract(state, '$.title'), updated_at FROM stories
    WHERE json_valid(state) AND json_extract(state, '$.title') IS NOT NULL AND json_extract(state, '$.title') != ''`)
  db.exec(`INSERT OR IGNORE INTO work_item_titles (work_item_id, title, updated_at)
    SELECT bootstrap_story_id, json_extract(state, '$.title'), updated_at FROM projects
    WHERE bootstrap_story_id IS NOT NULL AND json_valid(state) AND json_extract(state, '$.title') IS NOT NULL AND json_extract(state, '$.title') != ''`)
}

export const isPaused = (db: DatabaseSync) => getFlag(db, 'paused') === 'true'

// Per-project pause (by ADO project id). Events for a paused project wait in the queue.
export const isProjectPaused = (db: DatabaseSync, adoProjectId: string) => getFlag(db, `paused:${adoProjectId}`) === 'true'
export const setProjectPaused = (db: DatabaseSync, adoProjectId: string, paused: boolean) =>
  setFlag(db, `paused:${adoProjectId}`, paused ? 'true' : 'false')
