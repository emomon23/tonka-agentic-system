import { z } from 'zod'
import type { ParseResult } from '../ado/events.js'
import type { GithubIssuesTracker } from './github/index.js'
import type { JiraTracker } from './jira/index.js'

// GitHub Issues and Jira webhooks (POST /webhook/github, /webhook/jira). The signature is
// checked by the caller. Payloads are UNTRUSTED hints: they name the issue and its
// revision; the router re-reads the story from the tracker. The event that comes out is
// the one an Azure DevOps service hook produces, so the queue and router are unchanged.

const ghSchema = z
  .object({
    action: z.string(),
    issue: z.object({ number: z.number().int(), title: z.string().optional(), updated_at: z.string(), pull_request: z.unknown().optional() }).passthrough(),
    repository: z.object({ full_name: z.string() }).passthrough(),
    sender: z.object({ login: z.string() }).passthrough().optional(),
  })
  .passthrough()

export function parseGithubIssuesHook(event: unknown, body: unknown, tracker: GithubIssuesTracker | undefined, agentIdentity?: string): ParseResult {
  if (!tracker) return { ok: false, status: 400, reason: 'GitHub Issues projects are not enabled' }
  if (event === 'ping') return { ok: false, status: 202, reason: 'ping' }
  if (event !== 'issues') return { ok: false, status: 202, reason: `event ${String(event)} ignored` }
  const p = ghSchema.safeParse(body)
  if (!p.success) return { ok: false, status: 400, reason: 'not a GitHub issues payload' }
  const { action, issue, repository, sender } = p.data
  if (issue.pull_request) return { ok: false, status: 202, reason: 'pull request ignored' }
  if (agentIdentity && sender?.login.toLowerCase() === agentIdentity.toLowerCase()) return { ok: false, status: 202, reason: 'changed by the agent identity' }
  return {
    ok: true,
    event: {
      eventType: action === 'opened' ? 'workitem.created' : 'workitem.updated',
      workItemId: tracker.idForIssue(repository.full_name, issue.number),
      rev: Date.parse(issue.updated_at) || 1,
      projectIdHint: `gh:${repository.full_name}`,
      ...(issue.title?.trim() ? { title: issue.title.trim().slice(0, 250) } : {}),
    },
  }
}

const jiraSchema = z
  .object({
    webhookEvent: z.string(),
    timestamp: z.number().optional(),
    user: z.object({ accountId: z.string().optional() }).passthrough().optional(),
    issue: z
      .object({
        id: z.string(),
        key: z.string().optional(),
        fields: z.object({ summary: z.string().optional(), updated: z.string().optional(), project: z.object({ id: z.string() }).passthrough().optional() }).passthrough().optional(),
      })
      .passthrough(),
  })
  .passthrough()

export function parseJiraHook(body: unknown, tracker: JiraTracker | undefined, agentIdentity?: string): ParseResult {
  if (!tracker) return { ok: false, status: 400, reason: 'Jira projects are not enabled' }
  const p = jiraSchema.safeParse(body)
  if (!p.success) return { ok: false, status: 400, reason: 'not a Jira issue webhook payload' }
  const { webhookEvent, issue, user, timestamp } = p.data
  if (!['jira:issue_created', 'jira:issue_updated', 'jira:issue_deleted'].includes(webhookEvent)) return { ok: false, status: 202, reason: `event ${webhookEvent} ignored` }
  if (agentIdentity && user?.accountId === agentIdentity) return { ok: false, status: 202, reason: 'changed by the agent identity' }
  const projectId = issue.fields?.project ? `jira:${issue.fields.project.id}` : ''
  return {
    ok: true,
    event: {
      eventType: webhookEvent === 'jira:issue_created' ? 'workitem.created' : 'workitem.updated',
      workItemId: tracker.idForIssue(issue.id, projectId),
      rev: Date.parse(issue.fields?.updated ?? '') || timestamp || Date.now(),
      ...(projectId ? { projectIdHint: projectId } : {}),
      ...(issue.fields?.summary?.trim() ? { title: issue.fields.summary.trim().slice(0, 250) } : {}),
    },
  }
}
