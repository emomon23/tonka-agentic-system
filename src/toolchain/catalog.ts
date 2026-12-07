import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'

// The stack catalog (stacks/*.yaml): how to recognise a stack, which agent packs work on
// it, and the tools its builds need. See stacks/README.md.

const toolSchema = z.object({
  name: z.string().min(1),
  check: z.string().min(1),
  bins: z.array(z.string().regex(/^[A-Za-z0-9._+-]+$/)).default([]),
  image: z.string().regex(/^[a-z0-9][a-z0-9._\/:@-]*$/).optional(),
  install: z.string().optional(),
})

const stackSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string().min(1),
  aliases: z.array(z.coerce.string()).default([]),
  detect: z.array(z.string()).default([]),
  agents: z.array(z.string()).default([]),
  toolchain: z.array(toolSchema).default([]),
})

export type Tool = z.infer<typeof toolSchema>
export type Stack = z.infer<typeof stackSchema>

// Every stack along the search path; earlier folders win when ids clash.
export function loadStacks(dirs: string[]): Stack[] {
  const byId = new Map<string, Stack>()
  for (const d of dirs) {
    if (!existsSync(d)) continue
    for (const f of readdirSync(d).filter((x) => x.endsWith('.yaml') || x.endsWith('.yml')).sort()) {
      const s = stackSchema.parse(parse(readFileSync(join(d, f), 'utf8')))
      if (s.id !== f.replace(/\.ya?ml$/, '')) throw new Error(`stack ${join(d, f)}: id "${s.id}" does not match the file name`)
      if (!byId.has(s.id)) byId.set(s.id, s)
    }
  }
  return [...byId.values()]
}
