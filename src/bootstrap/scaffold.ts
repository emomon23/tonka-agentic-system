import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'

// Copies a stack template into a project folder, filling in placeholders.
// Existing files (e.g. a README GitHub created) are kept.

const TEXT_EXT = new Set(['.md', '.json', '.yaml', '.yml', '.ts', '.tsx', '.js', '.html', '.css', '.sql', '.conf', ''])
const TEXT_NAMES = new Set(['Dockerfile', '.gitignore'])
const SKIP = new Set(['node_modules', 'dist', '.git'])

export type Placeholders = Record<string, string>

export function fill(text: string, values: Placeholders): string {
  let out = text
  // Longest keys first so __DB_IDENT__ isn't clobbered by a shorter key.
  for (const k of Object.keys(values).sort((a, b) => b.length - a.length)) out = out.split(k).join(values[k]!)
  return out
}

export async function copyTemplate(src: string, dest: string, values: Placeholders): Promise<string[]> {
  const written: string[] = []
  async function walk(rel: string) {
    const entries = await readdir(join(src, rel), { withFileTypes: true })
    for (const e of entries) {
      if (SKIP.has(e.name)) continue
      const r = join(rel, e.name)
      if (e.isDirectory()) {
        await mkdir(join(dest, r), { recursive: true })
        await walk(r)
        continue
      }
      const target = join(dest, r)
      if (existsSync(target)) continue
      const isText = TEXT_EXT.has(extname(e.name)) || TEXT_NAMES.has(e.name) || e.name.endsWith('.Dockerfile')
      if (isText && !e.name.endsWith('package-lock.json')) {
        await writeFile(target, fill(await readFile(join(src, r), 'utf8'), values))
      } else {
        await copyFile(join(src, r), target)
      }
      written.push(r)
    }
  }
  await mkdir(dest, { recursive: true })
  await walk('')
  return written
}
