import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

// The owner's built-in password sign-in (OWNER_PASSWORD_HASH), for installs without a
// Google or Microsoft app. Stored as scrypt$<N>$<salt b64url>$<hash b64url>; the installer
// (or `node scripts/hash-password.ts`) writes it, never the password itself.

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, o: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>
const N = 1 << 15

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16)
  const h = await scrypt(pw, salt, 32, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  return `scrypt$${N}$${salt.toString('base64url')}$${h.toString('base64url')}`
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [kind, n, salt, hash] = stored.split('$')
  if (kind !== 'scrypt' || !n || !salt || !hash) return false
  const want = Buffer.from(hash, 'base64url')
  const got = await scrypt(pw, Buffer.from(salt, 'base64url'), want.length, { N: Number(n), r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  return got.length === want.length && timingSafeEqual(got, want)
}

export interface PasswordLogin {
  email: string
  hash: string
}

// The email this password signs in as, or null. The password is checked whatever the
// email, so a wrong email takes as long as a wrong password.
export async function checkPasswordLogin(login: PasswordLogin | undefined, email: unknown, password: unknown): Promise<string | null> {
  if (!login || typeof email !== 'string' || typeof password !== 'string' || !password) return null
  const ok = await verifyPassword(password.slice(0, 1000), login.hash)
  return ok && email.trim().toLowerCase() === login.email.toLowerCase() ? login.email.toLowerCase() : null
}

const attr = (v: string) => v.replace(/[^A-Za-z0-9_.:/-]/g, '')

export const passwordForm = (action: string, hidden: Record<string, string> = {}) =>
  `<form method="post" action="${attr(action)}" style="margin:16px 0;display:grid;gap:8px;max-width:22rem">` +
  Object.entries(hidden)
    .map(([k, v]) => `<input type="hidden" name="${attr(k)}" value="${attr(v)}">`)
    .join('') +
  '<label>Email <input name="email" type="email" autocomplete="username" required style="width:100%"></label>' +
  '<label>Password <input name="password" type="password" autocomplete="current-password" required style="width:100%"></label>' +
  '<button type="submit" class="btn">Sign in</button></form>'
