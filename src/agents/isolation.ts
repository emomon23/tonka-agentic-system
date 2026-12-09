// Agent isolation: agents (the Claude Code CLI, its shell, and the project's own build and
// test commands, which agents write) run as their own user through the setuid helper
// /usr/local/bin/run-as-agent (docker/run-as-agent.c), never as the engine's user.
//
// What that buys: the engine's environment (every token in .env) is in /proc/<pid>/environ,
// readable only by the engine's uid; DATA_DIR (the database, project secrets) is mode 700.
// Agents share group "agentwork" with the engine and get group write access only to the
// folders they work in (shareWithAgents). The main clone's .git stays the engine's: git
// refuses repos whose pieces another user owns, and agents can't write its config.
import { spawn, spawnSync } from 'node:child_process'
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { existsSync } from 'node:fs'
import { chmod, lchown, lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export const AGENT_UID = 1001
export const AGENT_GID = 1001
export const AGENT_HOME = '/home/agent'
const DEFAULT_HELPER = '/usr/local/bin/run-as-agent'

export type IsolationMode = 'auto' | 'required' | 'off'

export interface Isolation {
  enabled: boolean
  helper?: string
  reason: string
}

let current: Isolation = { enabled: false, reason: 'not checked yet' }
export const isolation = (): Isolation => current

// Tests and non-container runs.
export function setIsolation(i: Isolation): void {
  current = i
}

// Checks the helper really drops to the agent user and that the agent user can't read the
// engine's environment. `auto` falls back to running agents as the engine's user (with a
// warning) where the helper is missing, e.g. a checkout run with `node dist/index.js`.
export function initIsolation(mode: IsolationMode, helper = process.env.AGENT_RUNAS ?? DEFAULT_HELPER): Isolation {
  const off = (reason: string): Isolation => {
    if (mode === 'required') throw new Error(`agent isolation is required but unavailable: ${reason}`)
    return (current = { enabled: false, reason })
  }
  if (mode === 'off') return (current = { enabled: false, reason: 'AGENT_ISOLATION=off' })
  if (!existsSync(helper)) return off(`${helper} not found`)
  const id = spawnSync(helper, ['id', '-u'], { encoding: 'utf8', timeout: 10_000 })
  if (id.status !== 0 || id.stdout.trim() !== String(AGENT_UID)) return off(`${helper} did not switch to uid ${AGENT_UID}: ${(id.stderr || id.stdout).trim().slice(0, 200)}`)
  const peek = spawnSync(helper, ['cat', `/proc/${process.pid}/environ`], { encoding: 'utf8', timeout: 10_000 })
  if (peek.status === 0) return off("the agent user can read the engine's environment")
  return (current = { enabled: true, helper, reason: `agents run as uid ${AGENT_UID}` })
}

// Wraps a command so it runs as the agent user (unchanged when isolation is off).
export function asAgent(cmd: string, args: string[]): { cmd: string; args: string[] } {
  return current.enabled && current.helper ? { cmd: current.helper, args: [cmd, ...args] } : { cmd, args }
}

// The SDK's spawnClaudeCodeProcess: the Claude Code CLI as the agent user.
export function spawnAgentProcess(o: SpawnOptions): SpawnedProcess {
  const w = asAgent(o.command, o.args)
  const child = spawn(w.cmd, w.args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'], signal: o.signal })
  child.stderr?.resume() // drained, so a chatty CLI never blocks on a full pipe
  child.on('error', () => undefined) // surfaces through the SDK as an exit
  return child as unknown as SpawnedProcess
}

// Gives the agent user write access to `dir` (a story worktree, or a project folder during
// its bootstrap): group agentwork, group-writable, setgid directories. Skips any `.git`
// (the engine's), symlinks (never followed) and files the engine doesn't own (the agent's
// own). A no-op when isolation is off.
export async function shareWithAgents(dir: string): Promise<void> {
  if (!current.enabled) return
  const uid = process.getuid?.()
  const walk = async (p: string, isRoot: boolean): Promise<void> => {
    const st = await lstat(p).catch(() => null)
    if (!st || st.isSymbolicLink()) return
    if (st.uid === uid) {
      if (st.gid !== AGENT_GID) await lchown(p, -1, AGENT_GID).catch(() => undefined)
      const want = st.isDirectory() ? (st.mode & 0o7777) | 0o2070 : (st.mode & 0o7777) | 0o060
      if ((st.mode & 0o7777) !== want) await chmod(p, want).catch(() => undefined)
    } else if (!isRoot) {
      return // the agent's own file or folder: everything below is the agent's too
    }
    if (!st.isDirectory()) return
    for (const name of await readdir(p).catch(() => [] as string[])) {
      if (name === '.git') continue
      await walk(join(p, name), false)
    }
  }
  await walk(dir, true)
}

// Takes write access back (after a bootstrap ran in the project folder itself): the
// engine's files and folders stop being group-writable. Agent-owned files stay as they are.
export async function unshareWithAgents(dir: string): Promise<void> {
  if (!current.enabled) return
  const uid = process.getuid?.()
  const walk = async (p: string): Promise<void> => {
    const st = await lstat(p).catch(() => null)
    if (!st || st.isSymbolicLink() || st.uid !== uid) return
    if (st.mode & 0o020) await chmod(p, (st.mode & 0o7777) & ~0o2020).catch(() => undefined)
    if (!st.isDirectory()) return
    for (const name of await readdir(p).catch(() => [] as string[])) {
      if (name === '.git') continue
      await walk(join(p, name))
    }
  }
  await walk(dir)
}
