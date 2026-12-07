// A toolchain shim: `<bin> args...` on the agents' PATH runs `bin args...` in a Docker
// image through host-runner, in the current folder (which host-runner mounts at the same
// path). Usage (from the generated shim script): node shim.js <image> <bin> [args...]
// stdin is not forwarded; stdout, stderr and the exit code are.

const SKIP = new Set(['PATH', 'HOME', 'ANTHROPIC_API_KEY', 'TOOLCHAIN_BIN', 'TOOLCHAIN_EXEC_URL', 'TOOLCHAIN_TICKET', 'PWD', 'OLDPWD', 'SHLVL', '_'])

async function main() {
  const [image, bin, ...args] = process.argv.slice(2)
  const url = process.env.TOOLCHAIN_EXEC_URL
  const ticket = process.env.TOOLCHAIN_TICKET
  if (!image || !bin || !url || !ticket) {
    process.stderr.write(`toolchain shim: ${bin ?? 'command'} is not available (no toolchain ticket)\n`)
    return process.exit(127)
  }
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !SKIP.has(k) && /^[A-Z_][A-Z0-9_]*$/.test(k)) env[k] = v
  let res: Response
  try {
    res = await fetch(`${url.replace(/\/+$/, '')}/exec`, {
      method: 'POST',
      headers: { Authorization: `Ticket ${ticket}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ image, cwd: process.cwd(), argv: [bin, ...args], env }),
      signal: AbortSignal.timeout(65 * 60_000),
    })
  } catch (e) {
    process.stderr.write(`toolchain shim: host-runner unreachable: ${(e as Error).message}\n`)
    return process.exit(125)
  }
  const body = (await res.json().catch(() => ({}))) as { code?: number; stdout?: string; stderr?: string; error?: string }
  if (!res.ok) {
    process.stderr.write(`toolchain shim: ${body.error ?? `host-runner answered ${res.status}`}\n`)
    return process.exit(125)
  }
  if (body.stdout) process.stdout.write(body.stdout)
  if (body.stderr) process.stderr.write(body.stderr)
  process.exit(typeof body.code === 'number' ? body.code : 1)
}

void main()
