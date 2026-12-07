import { afterEach, describe, expect, it } from 'vitest'
import { brand, setBrand } from '../src/brand.js'
import { loadConfig } from '../src/config.js'

const base = { WEBHOOK_SECRET: 's'.repeat(20) }

describe('config', () => {
  it('needs Azure DevOps settings only when the tracker is Azure DevOps', () => {
    expect(() => loadConfig({ ...base })).toThrow(/ADO_ORG: required when TRACKER=ado/)
    expect(loadConfig({ ...base, TRACKER: 'gdrive' }).TRACKER).toBe('gdrive')
    expect(loadConfig({ ...base, ADO_ORG: 'org', ADO_PAT: 'pat' }).ADO_ORG).toBe('org')
  })

  it('carries no one else’s domain, owner or name by default', () => {
    const c = loadConfig({ ...base, TRACKER: 'gdrive' })
    expect(c.APPS_DOMAIN).toBe('localhost')
    expect(c.PUBLIC_BASE_URL).toBe('http://localhost:3000')
    expect(c.GITHUB_OWNER).toBeUndefined()
    expect(c.PRODUCT_NAME).toBe('Agentic System')
    expect(c.GIT_AUTHOR_NAME).toBe('Agentic System')
    expect(c.CODE_HOST).toBe('github')
  })
})

describe('brand', () => {
  afterEach(() => setBrand({ product: 'Agentic System' }))
  it('falls back to the product name for the short and operator names', () => {
    setBrand({ product: 'Acme Agents' })
    expect(brand).toEqual({ product: 'Acme Agents', short: 'Acme Agents', operator: 'Acme Agents' })
    setBrand({ product: 'Acme Agents', short: 'Acme', operator: 'Acme Inc' })
    expect(brand).toEqual({ product: 'Acme Agents', short: 'Acme', operator: 'Acme Inc' })
  })
})
