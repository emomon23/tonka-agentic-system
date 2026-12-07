import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose'

// "Sign in with Google" / "Sign in with Microsoft" for the connector's login page.
// Only verified email addresses are accepted:
//  - Google: email_verified must be true.
//  - Microsoft: personal (consumer-tenant) accounts, or work accounts whose email is marked
//    verified by the xms_edov claim. Otherwise a multi-tenant app could be fed any address.

export type Provider = 'google' | 'microsoft'

export const MS_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad'

export interface ProviderConfig {
  clientId: string
  clientSecret: string
}

const ENDPOINTS = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
  },
  microsoft: {
    authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    jwks: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
  },
} as const

const jwks = {
  google: createRemoteJWKSet(new URL(ENDPOINTS.google.jwks)),
  microsoft: createRemoteJWKSet(new URL(ENDPOINTS.microsoft.jwks)),
}

export function authorizeUrl(provider: Provider, cfg: ProviderConfig, redirectUri: string, state: string, nonce: string): string {
  const u = new URL(ENDPOINTS[provider].authorize)
  u.searchParams.set('client_id', cfg.clientId)
  u.searchParams.set('redirect_uri', redirectUri)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('scope', 'openid email profile')
  u.searchParams.set('state', state)
  u.searchParams.set('nonce', nonce)
  u.searchParams.set('prompt', 'select_account')
  return u.toString()
}

// Pure claim checks (unit-tested); returns the verified email or throws.
export function emailFromClaims(provider: Provider, claims: JWTPayload & Record<string, unknown>, expectedNonce: string): string {
  if (claims.nonce !== expectedNonce) throw new Error('sign-in nonce mismatch')
  const email = typeof claims.email === 'string' ? claims.email : undefined
  if (provider === 'google') {
    if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') throw new Error('unexpected Google issuer')
    if (!email || claims.email_verified !== true) throw new Error('Google did not confirm a verified email address')
    return email.toLowerCase()
  }
  const tid = typeof claims.tid === 'string' ? claims.tid : ''
  if (claims.iss !== `https://login.microsoftonline.com/${tid}/v2.0`) throw new Error('unexpected Microsoft issuer')
  const consumer = tid === MS_CONSUMER_TENANT
  const verified = claims.xms_edov === true || claims.xms_edov === '1' || claims.xms_edov === 1
  const addr = email ?? (consumer && typeof claims.preferred_username === 'string' ? claims.preferred_username : undefined)
  if (!addr || !/@/.test(addr)) throw new Error('Microsoft did not return an email address')
  if (!consumer && !verified) throw new Error('Microsoft did not confirm this work account email is verified')
  return addr.toLowerCase()
}

export async function exchangeCode(
  provider: Provider,
  cfg: ProviderConfig,
  code: string,
  redirectUri: string,
  nonce: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl(ENDPOINTS[provider].token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
    }),
  })
  const body = (await res.json().catch(() => ({}))) as { id_token?: string; error_description?: string; error?: string }
  if (!res.ok || !body.id_token) throw new Error(`sign-in failed: ${body.error_description ?? body.error ?? res.status}`)
  const { payload } = await jwtVerify(body.id_token, jwks[provider], { audience: cfg.clientId })
  return emailFromClaims(provider, payload as JWTPayload & Record<string, unknown>, nonce)
}
