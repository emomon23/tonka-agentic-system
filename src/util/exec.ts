import { spawn } from 'node:child_process'
import { asAgent } from '../agents/isolation.js'

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export class ExecError extends Error {
  constructor(
    message: string,
    readonly result: ExecResult,
  ) {
    super(message)
  }
}

export interface ExecOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  input?: string
  // Strings to mask in error messages and logs (tokens passed on the command line).
  secrets?: string[]
  // Run as the agent user (src/agents/isolation.ts): for commands agents wrote or chose,
  // such as a project's build and test commands.
  asAgent?: boolean
}

const MAX_CAPTURE = 2_000_000

export function mask(text: string, secrets: string[] = []): string {
  let out = text
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join('***')
  return out
}

// Runs a command without a shell. Resolves with the result; throws ExecError on a
// non-zero exit or a timeout, with secrets masked.
export function run(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const w = opts.asAgent ? asAgent(cmd, args) : { cmd, args }
    const child = spawn(w.cmd, w.args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-MAX_CAPTURE)))
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-MAX_CAPTURE)))
    let timedOut = false
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          child.kill('SIGKILL')
        }, opts.timeoutMs)
      : undefined
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      reject(new ExecError(mask(`${cmd} failed to start: ${e.message}`, opts.secrets), { code: -1, stdout, stderr }))
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      const result = { code: code ?? -1, stdout: mask(stdout, opts.secrets), stderr: mask(stderr, opts.secrets) }
      if (timedOut) return reject(new ExecError(`${cmd} timed out after ${opts.timeoutMs}ms`, result))
      if (result.code !== 0) {
        const shown = mask([cmd, ...args].join(' '), opts.secrets)
        return reject(new ExecError(`${shown} exited ${result.code}: ${(result.stderr || result.stdout).slice(-2000)}`, result))
      }
      resolve(result)
    })
    if (opts.input !== undefined) child.stdin.end(opts.input)
    else child.stdin.end()
  })
}

// Runs a shell command line (for project-defined commands such as "npm ci && npm test").
// A login shell resets PATH from /etc/profile (dropping e.g. /usr/local/go/bin), so the
// caller's PATH is put back in front of it, after any toolchain shims (TOOLCHAIN_BIN).
export function sh(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
  const env = opts.env ?? process.env
  const prefix = 'PATH="${TOOLCHAIN_BIN:+$TOOLCHAIN_BIN:}${ENGINE_PATH:+$ENGINE_PATH:}$PATH"; export PATH\n'
  return run('bash', ['-lc', prefix + command], { ...opts, env: { ...env, ENGINE_PATH: env.PATH ?? '' } })
}
