import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GIT_SAFETY, gitEnv } from '../bootstrap/git.js'
import { parseProjectConfig, PROJECT_CONFIG_PATH, type ProjectConfig } from './config.js'

// A project's settings as stories see them: .agents/project.yaml on the default branch
// at origin (src/story reads it there too), not the main clone's working tree, which only
// moves on a deploy. Falls back to the working tree when there is no origin copy.

export function baseConfigText(folder: string): string | null {
  const file = join(folder, PROJECT_CONFIG_PATH)
  const local = existsSync(file) ? readFileSync(file, 'utf8') : null
  let branch = 'main'
  if (local) {
    try {
      branch = parseProjectConfig(local, file).defaultBranch ?? 'main'
    } catch {
      /* keep main */
    }
  }
  if (existsSync(join(folder, '.git')) && /^[A-Za-z0-9._/-]+$/.test(branch)) {
    try {
      return execFileSync('git', [...GIT_SAFETY, '-C', folder, 'show', `origin/${branch}:${PROJECT_CONFIG_PATH.split('\\').join('/')}`], {
        encoding: 'utf8',
        env: gitEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10_000,
      })
    } catch {
      /* no origin copy: use the working tree */
    }
  }
  return local
}

export function baseConfig(folder: string): ProjectConfig | null {
  const text = baseConfigText(folder)
  if (text === null) return null
  try {
    return parseProjectConfig(text, join(folder, PROJECT_CONFIG_PATH))
  } catch {
    return null
  }
}
