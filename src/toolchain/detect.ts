import { readdirSync } from 'node:fs'
import { join, matchesGlob, relative } from 'node:path'
import type { Stack } from './catalog.js'

const SKIP = new Set(['.git', 'node_modules', 'bin', 'obj', 'dist', 'build', 'vendor', '.venv', 'venv', 'target', '__pycache__', '.agents'])

// The files of a repo, a few levels deep (the build files that identify a stack sit near
// the top), without dependency and build output folders.
function files(dir: string, maxDepth: number): string[] {
  const out: string[] = []
  const walk = (d: string, depth: number) => {
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (depth < maxDepth && !SKIP.has(e.name) && !e.name.startsWith('.')) walk(join(d, e.name), depth + 1)
      } else out.push(relative(dir, join(d, e.name)))
      if (out.length > 20_000) return
    }
  }
  walk(dir, 0)
  return out
}

// Stacks whose detect patterns match a file. A pattern without "/" matches a file name
// at any depth; with "/" it matches the path from the repo root.
export function detectStacks(dir: string, stacks: Stack[], maxDepth = 4): string[] {
  const all = files(dir, maxDepth)
  const base = (f: string) => f.split(/[\\/]/).pop()!
  return stacks
    .filter((s) => s.detect.some((p) => all.some((f) => (p.includes('/') ? matchesGlob(f, p) : matchesGlob(base(f), p)))))
    .map((s) => s.id)
}

// Stacks named in free text, such as the stack asked for at create_project
// ("Python FastAPI with a React front end").
export function stacksFromText(text: string, stacks: Stack[]): string[] {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9.#+]+/g, ' ')} `
  const has = (alias: string) => t.includes(` ${alias.toLowerCase().replace(/[^a-z0-9.#+]+/g, ' ').trim()} `)
  return stacks.filter((s) => [s.id, s.name, ...s.aliases].some(has)).map((s) => s.id)
}
