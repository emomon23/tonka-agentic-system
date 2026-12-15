import {
  assigneeMatches,
  effectiveTriggers,
  isAssigned,
  isDefaultTriggers,
  OPEN_STATE_KINDS,
  type ProjectTriggers,
} from '../project/triggers.js'
import { hasTag, type Story } from '../tracker/types.js'

// The orchestrator's state machine. Pure: (story, trigger config) -> next action.
// State lives in the story's tags so it survives restarts.

export const TAGS = {
  architected: 'agent:architected',
  building: 'agent:building',
  qa: 'agent:qa',
  shipped: 'agent:shipped',
  needsInfo: 'agent:needs-info',
  blocked: 'agent:blocked',
  stop: 'agent:stop',
  // Written or changed by a client account: waits until the owner or an admin approves it
  // (approve_story), because story text steers agents that have a shell.
  needsApproval: 'agent:needs-approval',
  // The architect split this story into smaller stories; it is not built itself.
  split: 'agent:split',
  // Someone said "work on story N" (connector work_on_story, the dashboard, or by hand):
  // the story runs now, whatever the project's triggers and its state.
  start: 'agent:start',
} as const

export type StageAction = 'architect' | 'build' | 'qa'

export type Decision =
  | { action: StageAction; reason: string }
  | { action: 'none'; reason: string }

export interface Trigger {
  tag: string
  state: string
  assignee?: string
}

// Shown in messages; each tracker has its own name for it (ADO: "User Story").
export const STORY_TYPE = 'story'

export function storyFacts(s: Story) {
  return { type: s.type, kind: s.kind, state: s.state, stateKind: s.stateKind, tags: s.tags, assignedTo: s.assignee }
}

// `gates` are the project's triggers (src/project/triggers.ts). Without them (or with the
// defaults) this is the original single gate: tag + state (+ optional assignee) for every stage.
// manualStart: the install starts stories only when told (intake "manual"): a story that
// hasn't begun runs only with agent:start. Stories already under way carry on.
export function decide(wi: Story, trigger: Trigger, gates?: ProjectTriggers, o: { manualStart?: boolean } = {}): Decision {
  const f = storyFacts(wi)
  const none = (reason: string): Decision => ({ action: 'none', reason })
  const g = gates ?? effectiveTriggers(null, trigger)
  const legacy = isDefaultTriggers(g)
  const started = hasTag(f.tags, TAGS.start)

  if (f.kind !== 'story') return none(`work item type is "${f.type}", not a story`)
  if (hasTag(f.tags, TAGS.stop)) return none('agent:stop (kill switch)')
  if (hasTag(f.tags, TAGS.needsApproval)) return none('waiting for approval (agent:needs-approval)')
  if (!hasTag(f.tags, trigger.tag)) return none(`no "${trigger.tag}" tag`)
  const begun = [TAGS.architected, TAGS.building, TAGS.qa, TAGS.shipped].some((t) => hasTag(f.tags, t))
  if (o.manualStart && !started && !begun) return none('manual start: waiting for "work on story" (agent:start)')
  if (started) {
    // An explicit start: the triggers and the story's state don't hold it back.
    if (hasTag(f.tags, TAGS.shipped)) return none('already shipped')
    if (hasTag(f.tags, TAGS.blocked)) return none('blocked; waiting for a human')
    if (hasTag(f.tags, TAGS.needsInfo)) return none('needs info; waiting for a human')
    if (hasTag(f.tags, TAGS.qa)) return { action: 'qa', reason: 'started by hand: QA / fix loop' }
    if (hasTag(f.tags, TAGS.building)) return { action: 'build', reason: 'started by hand: implementers' }
    if (hasTag(f.tags, TAGS.architected)) return { action: 'build', reason: 'started by hand: architected, start implementers' }
    return { action: 'architect', reason: 'started by hand' }
  }
  const state = f.state.toLowerCase()
  const isActive = state === trigger.state.toLowerCase()
  if (legacy) {
    if (!isActive) return none(`state is "${f.state}", trigger needs "${trigger.state}"`)
    const want = g.architect.assignee
    if (want && !assigneeMatches(wi.assignee, want)) return none(`not assigned to ${want}`)
  } else {
    const open = isActive || (OPEN_STATE_KINDS as readonly string[]).includes(f.stateKind)
    if (!open) return none(`state is "${f.state}"; agents only work on New or Active stories`)
  }

  // Precedence: terminal / waiting tags first, then the furthest stage reached.
  if (hasTag(f.tags, TAGS.shipped)) return none('already shipped')
  if (hasTag(f.tags, TAGS.blocked)) return none('blocked; waiting for a human')
  if (hasTag(f.tags, TAGS.needsInfo)) return none('needs info; waiting for a human')
  if (hasTag(f.tags, TAGS.qa)) return { action: 'qa', reason: 'QA / fix loop in progress' }
  if (hasTag(f.tags, TAGS.building)) return { action: 'build', reason: 'implementers in progress' }
  if (hasTag(f.tags, TAGS.architected)) {
    if (!buildGateOpen(wi, trigger, g)) return none('planned; dev & QA start when the story is set Active')
    return { action: 'build', reason: 'architected; start implementers' }
  }
  if (legacy) return { action: 'architect', reason: 'new autobuild story' }

  switch (g.architect.on) {
    case 'on-active':
      if (!isActive) return none(`architect starts when the story is ${trigger.state}`)
      if (g.architect.assignee && !assigneeMatches(wi.assignee, g.architect.assignee)) {
        return none(`not assigned to ${g.architect.assignee}`)
      }
      return { action: 'architect', reason: 'autobuild story is Active' }
    case 'on-save':
      return { action: 'architect', reason: 'new autobuild story saved' }
    case 'on-assignment': {
      const want = g.architect.assignee
      if (want) {
        if (!assigneeMatches(wi.assignee, want)) return none(`architect starts when the story is assigned to ${want}`)
        return { action: 'architect', reason: `story assigned to ${want}` }
      }
      if (!isAssigned(wi.assignee)) return none('architect starts when the story is assigned')
      return { action: 'architect', reason: 'story assigned' }
    }
  }
}

// Whether the dev/QA agents may start on an architected story.
export function buildGateOpen(wi: Story, trigger: Pick<Trigger, 'state'>, g: ProjectTriggers): boolean {
  if (g.build.on === 'after-architect' || hasTag(wi.tags, TAGS.start)) return true
  return wi.state.toLowerCase() === trigger.state.toLowerCase()
}
