import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'

// Playbooks: scripted conversations Claude follows when asked (e.g. playbooks/demo.md).
// Each is a markdown file with YAML front matter; the body is instructions to Claude.
// Served by the connector (list_playbooks / get_playbook, and as MCP prompts).

const frontMatter = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  title: z.string().min(1),
  description: z.string().min(1),
  roles: z.array(z.enum(['owner', 'admin', 'member', 'client'])).default(['owner', 'admin']),
  triggers: z.array(z.string()).default([]),
})

export type Playbook = z.infer<typeof frontMatter> & { body: string }

export function parsePlaybook(text: string, file = 'playbook'): Playbook {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!m) throw new Error(`${file}: missing front matter`)
  const meta = frontMatter.safeParse(parse(m[1]!))
  if (!meta.success) throw new Error(`${file}: ${meta.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
  return { ...meta.data, body: m[2]!.trim() }
}

// Reads every playbook in the folder; a broken file is skipped (and reported), not fatal.
export function loadPlaybooks(dir: string, onError?: (msg: string) => void): Playbook[] {
  if (!existsSync(dir)) return []
  const out: Playbook[] = []
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) {
    try {
      out.push(parsePlaybook(readFileSync(join(dir, f), 'utf8'), f))
    } catch (e) {
      onError?.((e as Error).message)
    }
  }
  return out
}

export const playbooksFor = (all: Playbook[], role: string) => all.filter((p) => (p.roles as string[]).includes(role))
