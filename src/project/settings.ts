import { parseDocument } from 'yaml'
import { z } from 'zod'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Git } from '../bootstrap/git.js'
import type { Registry } from '../router/registry.js'
import { withLock } from '../util/locks.js'
import { parseProjectConfig, PROJECT_CONFIG_PATH } from './config.js'

// Project settings edited on the dashboard (⚙): environment links (stored in the engine's
// DB, projects.links) and the PR gate (merge.mode in the repo's .agents/project.yaml, so
// the setting lives with the code; every story reads it from the default branch).

export const linkSchema = z.object({
  name: z.string().trim().min(1, 'Give the environment a name.').max(40),
  url: z
    .string()
    .trim()
    .max(500)
    .refine((u) => /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(u), 'Links must start with https:// (or http://).'),
})
export const linksSchema = z.array(linkSchema).max(20, 'At most 20 environments.')
export type ProjectLink = z.infer<typeof linkSchema>

export function parseLinks(json: string | null | undefined): ProjectLink[] {
  if (!json) return []
  try {
    const r = linksSchema.safeParse(JSON.parse(json))
    return r.success ? r.data : []
  } catch {
    return []
  }
}

export type MergeMode = 'pr' | 'auto'

// project.yaml text -> the PR gate (merge.mode; the schema's default is 'pr').
export function mergeModeOf(text: string): MergeMode {
  return parseProjectConfig(text).merge.mode
}

// project.yaml text with merge.mode set, keeping its comments and layout.
export function withMergeMode(text: string, mode: MergeMode): string {
  const doc = parseDocument(text)
  if (doc.errors.length) throw new Error(`.agents/project.yaml does not parse: ${doc.errors[0]!.message}`)
  doc.setIn(['merge', 'mode'], mode)
  const out = doc.toString()
  parseProjectConfig(out) // still valid
  return out
}

// ---- the PR gate in the project's repo --------------------------------------------------

export interface ProjectRepoSettings {
  mergeMode(projectId: string): Promise<MergeMode>
  setMergeMode(projectId: string, mode: MergeMode, by: string): Promise<string>
}

export function createProjectRepoSettings(git: Git, registry: Registry): ProjectRepoSettings {
  const where = (projectId: string) => {
    const p = registry.get(projectId)
    if (!p) throw new Error('Unknown project.')
    let base = 'main'
    try {
      base = parseProjectConfig(readFileSync(join(p.folder, PROJECT_CONFIG_PATH), 'utf8')).defaultBranch
    } catch {
      /* not checked out yet: main */
    }
    return { p, base }
  }
  const read = async (projectId: string) => {
    const { p, base } = where(projectId)
    if (!git.readAtRef) throw new Error('This engine cannot read project settings from the repo.')
    await git.fetch(p.folder)
    const text = await git.readAtRef(p.folder, `origin/${base}`, PROJECT_CONFIG_PATH)
    if (text === null) throw new Error(`${PROJECT_CONFIG_PATH} is not on ${base} yet (the project isn't set up).`)
    return { p, base, text }
  }
  return {
    async mergeMode(projectId) {
      return mergeModeOf((await read(projectId)).text)
    },
    async setMergeMode(projectId, mode, by) {
      if (!git.commitFileToBase) throw new Error('This engine cannot change project settings in the repo.')
      // In the project's ship lane, so it never races a story's merge.
      return withLock(`ship:${projectId}`, async () => {
        const { p, base, text } = await read(projectId)
        if (mergeModeOf(text) === mode) return `The PR gate is already ${mode === 'pr' ? 'on' : 'off'}.`
        const sha = await git.commitFileToBase!(
          p.folder,
          base,
          PROJECT_CONFIG_PATH,
          withMergeMode(text, mode),
          `Dashboard: PR gate ${mode === 'pr' ? 'on' : 'off'} (merge.mode: ${mode}), set by ${by}`,
          `${p.folder}.worktrees/settings`,
        )
        return mode === 'pr'
          ? `PR gate on: finished stories open a pull request for a person to merge (committed ${sha?.slice(0, 8) ?? ''} to ${base}).`
          : `PR gate off: finished stories merge into ${base} and deploy by themselves (committed ${sha?.slice(0, 8) ?? ''} to ${base}).`
      })
    },
  }
}
