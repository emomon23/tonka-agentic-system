import { existsSync } from 'node:fs'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findPack } from '../agents/packs.js'
import type { Stack, Tool } from './catalog.js'
import { detectStacks, stacksFromText } from './detect.js'

// Before a project's agents run (bootstrap and every story): which stacks it uses, whether
// a ready agent pack exists for each, and where each stack's tools come from:
//   1. local:  the check command works where the agents run (the agents image)
//   2. docker: the tool's image runs through host-runner; shims on PATH forward its
//              commands there (src/toolchain/shim.ts)
//   3. missing: blocked, with install instructions

export interface ToolStatus {
  stack: string
  tool: string
  how: 'local' | 'docker' | 'missing'
  image?: string
  bins: string[]
  install?: string
}

export interface ToolchainDeps {
  stacks: Stack[]
  agentDirs: string[]
  // Does `check` succeed where the agents run?
  checkLocal(check: string): Promise<boolean>
  // A ticket for host-runner's /exec, limited to `root` and `images`; absent when
  // host-runner can't run toolchain containers.
  execTicket?: (root: string, images: string[]) => Promise<{ url: string; ticket: string }>
}

export interface ToolchainResult {
  stacks: string[]
  report: ToolStatus[]
  blocked?: string
  env: Record<string, string> // PATH with shims, ticket (empty when everything is local)
}

const shimScript = () => {
  const js = fileURLToPath(new URL('./shim.js', import.meta.url))
  return existsSync(js) ? js : fileURLToPath(new URL('./shim.ts', import.meta.url))
}

export async function resolveTools(stacks: Stack[], deps: Pick<ToolchainDeps, 'checkLocal' | 'execTicket'>): Promise<ToolStatus[]> {
  const out: ToolStatus[] = []
  for (const s of stacks) {
    for (const t of s.toolchain) {
      const base = { stack: s.id, tool: t.name, bins: t.bins, image: t.image, install: t.install }
      if (await deps.checkLocal(t.check)) out.push({ ...base, how: 'local' })
      else if (t.image && t.bins.length && deps.execTicket) out.push({ ...base, how: 'docker' })
      else out.push({ ...base, how: 'missing' })
    }
  }
  return out
}

function missingPacks(stack: Stack, agentDirs: string[]): string[] {
  return stack.agents.filter((a) => {
    try {
      return findPack(agentDirs, a)?.manifest.status !== 'ready'
    } catch {
      return true
    }
  })
}

export async function prepareToolchain(
  root: string,
  opts: { declared?: string[]; requested?: string | null; fallback?: string[]; runDir: string },
  deps: ToolchainDeps,
): Promise<ToolchainResult> {
  const byId = new Map(deps.stacks.map((s) => [s.id, s]))
  const unknown = (opts.declared ?? []).filter((id) => !byId.has(id))
  if (unknown.length) {
    return { stacks: [], report: [], env: {}, blocked: `unknown stack${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} in .agents/project.yaml (known: ${[...byId.keys()].join(', ')})` }
  }
  let ids = opts.declared?.length ? opts.declared : detectStacks(root, deps.stacks)
  if (!ids.length && opts.requested) ids = stacksFromText(opts.requested, deps.stacks)
  if (!ids.length) ids = opts.fallback ?? []
  const stacks = ids.map((id) => byId.get(id)!).filter(Boolean)

  const problems: string[] = []
  for (const s of stacks) {
    const missing = missingPacks(s, deps.agentDirs)
    if (missing.length) {
      problems.push(
        `No ready agent pack for ${s.name}: ${missing.join(', ')}. Create ${missing.length > 1 ? 'them' : 'it'} with /new-agent ${missing[0]} (Claude Code, in your agents repo), then retry.`,
      )
    }
  }
  const report = await resolveTools(stacks, deps)
  for (const r of report.filter((x) => x.how === 'missing')) {
    problems.push(`${stacks.find((s) => s.id === r.stack)!.name} needs ${r.tool}, which is not available here${r.install ? `. ${r.install}` : ''}`)
  }
  if (problems.length) return { stacks: ids, report, env: {}, blocked: problems.join('\n') }

  const docker = report.filter((r) => r.how === 'docker')
  if (!docker.length) return { stacks: ids, report, env: {} }
  const { url, ticket } = await deps.execTicket!(root, [...new Set(docker.map((d) => d.image!))])
  const binDir = join(opts.runDir, 'toolchain-bin')
  await mkdir(binDir, { recursive: true })
  const shim = shimScript()
  for (const d of docker) {
    for (const bin of d.bins) {
      const file = join(binDir, bin)
      await writeFile(file, `#!/bin/sh\n# Runs ${bin} in ${d.image} through host-runner (${d.stack}).\nexec "${process.execPath}" "${shim}" "${d.image}" "${bin}" "$@"\n`)
      await chmod(file, 0o755)
    }
  }
  return {
    stacks: ids,
    report,
    env: { PATH: `${binDir}:${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`, TOOLCHAIN_BIN: binDir, TOOLCHAIN_EXEC_URL: url, TOOLCHAIN_TICKET: ticket },
  }
}

export function describeToolchain(r: ToolchainResult): string {
  if (!r.stacks.length) return 'no stack detected'
  return r.report.map((t) => `${t.tool}: ${t.how === 'local' ? 'in the agents image' : t.how === 'docker' ? `via ${t.image}` : 'missing'}`).join('; ')
}

export type { Stack, Tool }

export type ToolchainCheck = (root: string, opts: { declared?: string[]; requested?: string | null; runDir: string }) => Promise<ToolchainResult>

// The check the engine runs: local tools are probed once per process (the image doesn't
// change while it runs); docker tools get a ticket from host-runner.
export function createToolchainCheck(opts: {
  stacks: Stack[]
  agentDirs: string[]
  projectsDir: string
  run: (command: string) => Promise<unknown> // rejects when the command fails
  host?: { execTicket?(root: string, images: string[]): Promise<{ url: string; ticket: string }> }
}): ToolchainCheck {
  const seen = new Map<string, Promise<boolean>>()
  const checkLocal = (check: string) => {
    let p = seen.get(check)
    if (!p) {
      p = opts.run(check).then(
        () => true,
        () => false,
      )
      seen.set(check, p)
    }
    return p
  }
  const execTicket = opts.host?.execTicket
    ? async (root: string, images: string[]) => {
        await mkdir(join(opts.projectsDir, '.toolchain-home'), { recursive: true })
        return opts.host!.execTicket!(root, images)
      }
    : undefined
  return (root, o) => prepareToolchain(root, o, { stacks: opts.stacks, agentDirs: opts.agentDirs, checkLocal, execTicket })
}
