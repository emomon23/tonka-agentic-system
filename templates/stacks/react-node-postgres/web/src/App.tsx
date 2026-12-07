import { useEffect, useState } from 'react'

export const APP_NAME = '__APP_NAME__'

type Health = { ok: boolean; db?: string }

export default function App() {
  const [health, setHealth] = useState<Health | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    fetch('/api/health')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API returned ${r.status}`))))
      .then(setHealth)
      .catch((e: Error) => setError(e.message))
  }, [])

  return (
    <main className="page">
      <h1>Hello from {APP_NAME}</h1>
      <p className="status" role="status">
        {error ? `API unavailable: ${error}` : health ? `API ok, database ${health.db ?? 'unknown'}` : 'Checking the API…'}
      </p>
    </main>
  )
}
