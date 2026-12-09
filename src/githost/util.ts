import { run } from '../util/exec.js'
import { GIT_SAFETY, gitEnv } from '../bootstrap/git.js'
import type { CiResult } from './types.js'

// The origin URL of a clone or worktree (credentials stripped).
export async function originUrl(dir: string): Promise<string> {
  const r = await run('git', [...GIT_SAFETY, 'remote', 'get-url', 'origin'], { cwd: dir, env: gitEnv(), timeoutMs: 15_000 })
  return r.stdout.trim().replace(/^(https?:\/\/)[^@/]+@/, '$1')
}

// Polls CI for a commit until every run finished. `poll` returns the runs seen so far
// (empty when none started yet). No run within `graceMs` means the repo has no CI for it.
export async function pollCi(
  poll: () => Promise<{ done: boolean; ok: boolean; conclusion: string; url?: string; name: string }[]>,
  opts: { timeoutMs: number; intervalMs: number; graceMs: number },
): Promise<CiResult> {
  const started = Date.now()
  let seen = false
  while (Date.now() - started < opts.timeoutMs) {
    const runs = await poll().catch(() => [])
    if (runs.length) seen = true
    if (seen && runs.every((r) => r.done)) {
      const failed = runs.find((r) => !r.ok)
      return { conclusion: failed ? failed.conclusion : 'success', url: (failed ?? runs[0])?.url, workflows: runs.map((r) => r.name) }
    }
    if (!seen && Date.now() - started > opts.graceMs) return { conclusion: 'no-workflow', workflows: [] }
    await new Promise((r) => setTimeout(r, opts.intervalMs))
  }
  return { conclusion: 'timed-out', workflows: [] }
}

export async function httpJson<T>(f: typeof fetch, method: string, url: string, headers: Record<string, string>, body?: unknown, okMissing = false): Promise<T | null> {
  const res = await f(url, {
    method,
    headers: { Accept: 'application/json', ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (okMissing && res.status === 404) return null
  if (!res.ok) throw new Error(`${method} ${url.replace(/\?.*$/, '')} failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`)
  if (res.status === 204) return null
  const text = await res.text()
  return (text ? JSON.parse(text) : null) as T
}
