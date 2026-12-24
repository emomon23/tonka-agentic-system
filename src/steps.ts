// A timeline of the steps a story (or project setup) went through: each agent run and
// each mechanical step, with start/finish times, cost and error. Kept in the story's
// JSON state and shown on the portal.

export type StepStatus = 'running' | 'ok' | 'blocked' | 'failed'

export interface StepLog {
  name: string
  startedAt: string
  finishedAt?: string
  status: StepStatus
  costUsd?: number
  error?: string
  // Agent steps: which agent pack ran, the model(s) used and the tokens.
  agent?: string
  // The agent definition's version, and the federated repo commit it came from.
  agentVersion?: string
  agentCommit?: string
  agentOverridden?: boolean
  model?: string
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number }
}

const MAX_STEPS = 300

export function stepTracker(holder: { steps?: StepLog[] }, save: () => void) {
  return async function step<T>(name: string, fn: (rec: StepLog) => Promise<T>): Promise<T> {
    const rec: StepLog = { name, startedAt: new Date().toISOString(), status: 'running' }
    const steps = (holder.steps ??= [])
    steps.push(rec)
    if (steps.length > MAX_STEPS) steps.splice(0, steps.length - MAX_STEPS)
    save()
    try {
      const out = await fn(rec)
      if (rec.status === 'running') rec.status = 'ok'
      rec.finishedAt = new Date().toISOString()
      save()
      return out
    } catch (e) {
      rec.status = 'failed'
      rec.error = (e instanceof Error ? e.message : String(e)).slice(0, 2000)
      rec.finishedAt = new Date().toISOString()
      save()
      throw e
    }
  }
}
