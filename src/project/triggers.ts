import { z } from 'zod'
import type { Identity } from '../tracker/types.js'

// Per-project triggers: what starts the architect, and what starts the dev/QA agents.
// The `autobuild` tag (project.yaml `trigger.tag`) is always required on top of these:
// it marks a story as part of the agent system.
//
// Set from the portal or the Claude connector and stored in projects.triggers (JSON).
// When unset, the project behaves as before: project.yaml `trigger` (Active, optional
// assignee filter), and the dev/QA agents start right after the architect.

export const ARCHITECT_ON = ['on-active', 'on-save', 'on-assignment'] as const
export const BUILD_ON = ['after-architect', 'on-active'] as const
export type ArchitectOn = (typeof ARCHITECT_ON)[number]
export type BuildOn = (typeof BUILD_ON)[number]

export const projectTriggersSchema = z.object({
  architect: z.object({
    on: z.enum(ARCHITECT_ON),
    assignee: z.string().trim().min(1).max(200).optional(), // display name or email; absent = anyone
  }),
  build: z.object({ on: z.enum(BUILD_ON) }),
})
export type ProjectTriggers = z.infer<typeof projectTriggersSchema>

export const DEFAULT_TRIGGERS: ProjectTriggers = { architect: { on: 'on-active' }, build: { on: 'after-architect' } }

// The states a story may be in for the non-default triggers: New or Active, by meaning
// (each tracker names them; the adapter maps them).
export const OPEN_STATE_KINDS = ['new', 'active'] as const

// Parses the stored JSON; null/invalid means "not set" (fall back to project.yaml).
export function parseStoredTriggers(json: string | null | undefined): ProjectTriggers | null {
  if (!json) return null
  try {
    const r = projectTriggersSchema.safeParse(JSON.parse(json))
    return r.success ? r.data : null
  } catch {
    return null
  }
}

// What the project actually uses: the stored setting, or the legacy project.yaml trigger.
export function effectiveTriggers(stored: string | null | undefined, legacy?: { assignee?: string }): ProjectTriggers {
  const s = parseStoredTriggers(stored)
  if (s) return s
  return { architect: { on: 'on-active', ...(legacy?.assignee ? { assignee: legacy.assignee } : {}) }, build: { on: 'after-architect' } }
}

export const isDefaultTriggers = (t: ProjectTriggers) => t.architect.on === 'on-active' && t.build.on === 'after-architect'

// Assigned-to matching: case-insensitive on the uniqueName (usually the email) or the display name.
export function assigneeMatches(who: Identity, want: string): boolean {
  const w = want.trim().toLowerCase()
  return [who.uniqueName, who.displayName].some((v) => !!v && v.toLowerCase() === w)
}

export const isAssigned = (who: Identity) => {
  return !!(who.uniqueName || who.displayName)
}

export function describeArchitect(t: ProjectTriggers): string {
  switch (t.architect.on) {
    case 'on-save':
      return 'when a new story is saved'
    case 'on-assignment':
      return t.architect.assignee ? `when a story is assigned to ${t.architect.assignee}` : 'when a story is assigned to anyone'
    default:
      return t.architect.assignee ? `when a story is Active and assigned to ${t.architect.assignee}` : 'when a story is Active'
  }
}

export function describeBuild(t: ProjectTriggers): string {
  return t.build.on === 'on-active' ? 'when the story is set Active' : 'right after the architect'
}

export function describeTriggers(t: ProjectTriggers, tag = 'autobuild'): string {
  return `Architect: ${describeArchitect(t)}. Dev & QA: ${describeBuild(t)}. (Only stories tagged "${tag}".)`
}

// What a person must do, after creating a story, for the agents to start.
export function nextStepHint(t: ProjectTriggers): string | null {
  if (t.architect.on === 'on-assignment') {
    return t.architect.assignee
      ? `Assign it to ${t.architect.assignee} to start the architect.`
      : 'Assign it to someone to start the architect.'
  }
  if (t.build.on === 'on-active') return 'The architect plans it now; set the story Active to start the dev and QA agents.'
  return null
}

// How create_story should write a new story under these triggers.
export function newStoryFields(t: ProjectTriggers): { assign: boolean; state: 'New' | 'Active' } {
  return {
    assign: t.architect.on !== 'on-assignment',
    state: t.build.on === 'on-active' ? 'New' : 'Active',
  }
}
