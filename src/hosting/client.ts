// Client for host-runner, the only service with the Docker socket.

export interface HostRunner {
  // env: staging | production for projects with staging; absent = the single instance.
  deploy(slug: string, env?: 'staging' | 'production'): Promise<{ ok: boolean; url?: string; output?: string }>
  // Demo delete: stop the app, remove its route, images and volumes.
  purge?(slug: string): Promise<{ ok: boolean; output?: string }>
  // A ticket for host-runner's /exec: run commands of these images in `root` only.
  execTicket?(root: string, images: string[]): Promise<{ url: string; ticket: string }>
  // Who can see the project's site (rewrites the routes of its running instances).
  setVisibility?(slug: string, visibility: Visibility): Promise<{ ok: boolean; instances: string[] }>
}

export type Visibility = 'public' | 'private' | 'unpublished'
export const VISIBILITIES = ['public', 'private', 'unpublished'] as const

// visibilityOf: the project's setting, sent with every deploy so a redeploy keeps it.
export function createHostRunner(
  baseUrl: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
  visibilityOf: (slug: string) => Visibility = () => 'public',
): HostRunner {
  return {
    async deploy(slug, env) {
      if (!token) throw new Error('HOST_RUNNER_TOKEN is not set')
      const res = await fetchImpl(`${baseUrl}/deploy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug, ...(env ? { env } : {}), visibility: visibilityOf(slug) }),
        signal: AbortSignal.timeout(20 * 60_000),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; url?: string; output?: string }
      if (!res.ok || !body.ok) throw new Error(`host-runner deploy failed (${res.status}): ${body.error ?? body.output ?? 'unknown error'}`)
      return { ok: true, url: body.url, output: body.output }
    },
    async execTicket(root, images) {
      if (!token) throw new Error('HOST_RUNNER_TOKEN is not set')
      const res = await fetchImpl(`${baseUrl}/exec-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ root, images, ttlSec: 6 * 3600 }),
        signal: AbortSignal.timeout(30_000),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; ticket?: string }
      if (!res.ok || !body.ok || !body.ticket) throw new Error(`host-runner exec-ticket failed (${res.status}): ${body.error ?? 'unknown error'}`)
      return { url: baseUrl, ticket: body.ticket }
    },
    async setVisibility(slug, visibility) {
      if (!token) throw new Error('HOST_RUNNER_TOKEN is not set')
      const res = await fetchImpl(`${baseUrl}/visibility`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug, visibility }),
        signal: AbortSignal.timeout(60_000),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; instances?: string[] }
      if (!res.ok || !body.ok) throw new Error(`host-runner could not change the site's visibility (${res.status}): ${body.error ?? 'unknown error'}`)
      return { ok: true, instances: body.instances ?? [] }
    },
    async purge(slug) {
      if (!token) throw new Error('HOST_RUNNER_TOKEN is not set')
      const res = await fetchImpl(`${baseUrl}/purge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug }),
        signal: AbortSignal.timeout(10 * 60_000),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; output?: string }
      if (!res.ok || !body.ok) throw new Error(`host-runner purge failed (${res.status}): ${body.error ?? body.output ?? 'unknown error'}`)
      return { ok: true, output: body.output }
    },
  }
}

// Polls a URL until it answers 2xx or the deadline passes.
export async function waitForHealthy(url: string, timeoutMs = 180_000, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) })
      if (r.ok) return true
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 5000))
  }
  return false
}
