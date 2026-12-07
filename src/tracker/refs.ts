import type { DatabaseSync } from 'node:sqlite'

// Engine ids for trackers whose own ids are not small unique numbers (Jira keys such as
// ANC-12, GitHub issues owner/repo#7). Each native issue gets a stable number from
// EXTERNAL_ID_BASE up; the engine keeps working with numbers everywhere.
//
// Links the engine creates (parent/child for split stories, predecessor/successor for
// dependencies) are kept here too, because not every tracker can hold them natively.

export const EXTERNAL_ID_BASE = 10_000_000
export const isExternalId = (id: number) => id >= EXTERNAL_ID_BASE

export type RelKind = 'parent' | 'child' | 'predecessor' | 'successor'
const REVERSE: Record<RelKind, RelKind> = { parent: 'child', child: 'parent', predecessor: 'successor', successor: 'predecessor' }

export interface Ref {
  id: number
  tracker: string
  native: string
  projectId: string
}

export class RefStore {
  constructor(private readonly db: DatabaseSync) {}

  // The engine id for a native issue, creating it the first time.
  idFor(tracker: string, native: string, projectId: string): number {
    const got = this.db.prepare('SELECT id FROM tracker_refs WHERE tracker = ? AND native = ?').get(tracker, native) as { id: number } | undefined
    if (got) return got.id
    const next = this.db.prepare('SELECT MAX(id) AS m FROM tracker_refs').get() as { m: number | null }
    const id = Math.max((next.m ?? 0) + 1, EXTERNAL_ID_BASE)
    this.db.prepare('INSERT INTO tracker_refs (id, tracker, native, project_id, created_at) VALUES (?, ?, ?, ?, ?)').run(id, tracker, native, projectId, Date.now())
    return id
  }

  get(id: number): Ref | null {
    const r = this.db.prepare('SELECT id, tracker, native, project_id FROM tracker_refs WHERE id = ?').get(id) as
      | { id: number; tracker: string; native: string; project_id: string }
      | undefined
    return r ? { id: r.id, tracker: r.tracker, native: r.native, projectId: r.project_id } : null
  }

  // Changes the native key (an issue moved, e.g. a Jira key renamed by a project move).
  rename(id: number, native: string, projectId: string) {
    this.db.prepare('UPDATE tracker_refs SET native = ?, project_id = ? WHERE id = ?').run(native, projectId, id)
  }

  trackerOf(id: number): string | null {
    return this.get(id)?.tracker ?? null
  }

  relations(id: number): { rel: RelKind; id: number }[] {
    const r = this.db.prepare('SELECT relations FROM tracker_refs WHERE id = ?').get(id) as { relations: string } | undefined
    return r ? (JSON.parse(r.relations) as { rel: RelKind; id: number }[]) : []
  }

  related(id: number, rel: RelKind): number[] {
    return this.relations(id)
      .filter((x) => x.rel === rel)
      .map((x) => x.id)
  }

  // Records `id --rel--> target` and the reverse link on the target.
  link(id: number, rel: RelKind, target: number) {
    const add = (from: number, r: RelKind, to: number) => {
      const cur = this.relations(from)
      if (cur.some((x) => x.rel === r && x.id === to)) return
      this.db.prepare('UPDATE tracker_refs SET relations = ? WHERE id = ?').run(JSON.stringify([...cur, { rel: r, id: to }]), from)
    }
    add(id, rel, target)
    add(target, REVERSE[rel], id)
  }
}
