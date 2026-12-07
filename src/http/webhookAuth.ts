import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

// Constant-time comparison that does not leak the secret's length:
// both sides are hashed to the same size before comparing.
export function secretMatches(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export function bearerToken(header: unknown): string | undefined {
  if (typeof header !== 'string') return undefined
  const m = /^Bearer\s+(.+)$/i.exec(header.trim())
  return m?.[1]
}

// GitHub (X-Hub-Signature-256) and Jira (X-Hub-Signature) sign the raw body:
// "sha256=<hex HMAC-SHA256 of the body with the webhook secret>".
export function hmacMatches(header: unknown, rawBody: string, secret: string): boolean {
  if (typeof header !== 'string' || !secret) return false
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim())
  if (!m) return false
  const want = createHmac('sha256', secret).update(rawBody).digest()
  const got = Buffer.from(m[1]!, 'hex')
  return got.length === want.length && timingSafeEqual(got, want)
}
