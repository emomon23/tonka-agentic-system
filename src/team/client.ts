import type { StoryReport } from './store.js'

// A worker's HTTP client for the team server (/api/team/*). Outbound HTTPS only: a
// laptop needs no public address.

export class TeamVersionError extends Error {
  constructor(readonly minVersion: string) {
    super(`the team server needs engine version ${minVersion} or newer; update this worker`)
  }
}

export interface SyncedProject {
  adoProjectId: string
  name: string
  slug: string
  repoUrl: string | null
  repoMode: 'github' | 'local'
  triggers: string | null
}

async function call<T>(f: typeof fetch, url: string, init: { method: string; token?: string; body?: unknown }): Promise<T> {
  const res = await f(url, {
    method: init.method,
    headers: { ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}), ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(30_000),
  })
  const body = (await res.json().catch(() => ({}))) as T & { error?: string; minVersion?: string }
  if (res.status === 426) throw new TeamVersionError(body.minVersion ?? '?')
  if (!res.ok) throw new Error(`team server ${init.method} ${new URL(url).pathname} failed (${res.status}): ${body.error ?? 'unknown error'}`)
  return body
}

export async function registerWithServer(
  serverUrl: string,
  r: { code: string; name: string; trackerUser: string; version: string },
  f: typeof fetch = fetch,
): Promise<{ workerId: string; token: string }> {
  return call(f, `${serverUrl.replace(/\/+$/, '')}/api/team/register`, { method: 'POST', body: r })
}

export class TeamClient {
  private readonly base: string
  constructor(serverUrl: string, private readonly token: string, private readonly f: typeof fetch = fetch) {
    this.base = `${serverUrl.replace(/\/+$/, '')}/api/team`
  }
  private post<T>(path: string, body: unknown) {
    return call<T>(this.f, `${this.base}${path}`, { method: 'POST', token: this.token, body })
  }
  heartbeat(h: { version: string; busy: number; slots: number; stories: StoryReport[] }) {
    return this.post<{ ok: true; reassigned: string[]; minVersion: string; heartbeatSec?: number }>('/heartbeat', h)
  }
  claim(r: StoryReport) {
    return this.post<{ granted: boolean; holder?: string }>('/claim', r)
  }
  async release(story: string) {
    await this.post('/release', { story })
  }
  async holder(story: string): Promise<string | null> {
    return (await call<{ workerId: string | null }>(this.f, `${this.base}/holder?story=${encodeURIComponent(story)}`, { method: 'GET', token: this.token })).workerId
  }
  async acquire(name: string, holder: string, ttlMs: number) {
    return (await this.post<{ granted: boolean }>('/locks/acquire', { name, holder, ttlSec: Math.ceil(ttlMs / 1000) })).granted
  }
  async releaseLock(name: string, holder: string) {
    await this.post('/locks/release', { name, holder })
  }
  async projects(): Promise<SyncedProject[]> {
    return (await call<{ projects: SyncedProject[] }>(this.f, `${this.base}/projects`, { method: 'GET', token: this.token })).projects
  }
}
