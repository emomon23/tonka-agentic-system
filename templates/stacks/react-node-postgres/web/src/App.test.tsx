import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App, { APP_NAME } from './App'

afterEach(() => vi.unstubAllGlobals())

describe('App', () => {
  it('greets with the app name and shows API health', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, db: 'up' }), { status: 200 })))
    render(<App />)
    expect(screen.getByRole('heading', { name: `Hello from ${APP_NAME}` })).toBeInTheDocument()
    expect(await screen.findByText('API ok, database up')).toBeInTheDocument()
  })

  it('says when the API is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
    render(<App />)
    expect(await screen.findByText('API unavailable: API returned 503')).toBeInTheDocument()
  })
})
