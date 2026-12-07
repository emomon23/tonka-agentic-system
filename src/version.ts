import { readFileSync } from 'node:fs'

// The engine's version (package.json), compared by the team server against its minimum.
export const ENGINE_VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version
  } catch {
    return '0.0.0'
  }
})()
