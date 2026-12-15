#!/usr/bin/env node
// agentic: sets up this machine as a standalone install, a team server or a team worker.
//   node installer/agentic.ts setup [--flags]        ask what is missing, write agentic.yaml and .env, start
//   node installer/agentic.ts setup --reconfigure    change answers; keeps everything else
//   node installer/agentic.ts verify                 test the saved tokens and the running containers
//   node installer/agentic.ts uninstall [--keep-secrets]
// Every question has a flag (see --help), so a coding agent can run it without a terminal.
// Secrets come from environment variables of the same name, a hidden prompt, or (--web, the
// default without a terminal) a one-time form on 127.0.0.1 that the person opens themselves.
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { hashPassword } from '../src/connector/password.ts'
import { loadStacks } from '../src/toolchain/catalog.ts'
import {
  DEFAULTS,
  INSTALL_GITIGNORE,
  PACKS_README,
  QUESTIONS,
  applicable,
  composeProfiles,
  envFor,
  installEnv,
  layoutOf,
  mergeEnv,
  parseAnswer,
  parseArgs,
  parseEnv,
  parseYaml,
  secretsFor,
  servicesFor,
  testSecret,
  yamlFor,
  type Answers,
  type Layout,
  type SecretSpec,
  systemTitle,
  folderMoves,
  SKILL_NAME,
  skillFor,
} from './lib.ts'
import { IMAGE_DIGESTS, INSTALLER_VERSION, releaseCompose, stackFiles } from './embedded.ts'
import { collectSecretsViaWeb } from './secrets-form.ts'

const say = (s = '') => process.stdout.write(s + '\n')
const tty = !!process.stdin.isTTY && !!process.stdout.isTTY

function help(): void {
  say('agentic setup | verify | skill | uninstall\n')
  say('Setup flags (each skips its question):')
  for (const q of QUESTIONS) say(`  --${q.flag.padEnd(18)} ${q.text}${q.choices ? '' : ''}`)
  say('  --dir <folder>       the engine checkout (default: this one)')
  say('  --yes                accept defaults for anything not given (no questions)')
  say('  --reconfigure        start from the saved agentic.yaml')
  say('  --web | --no-web     secrets through a one-time local web form (default without a terminal)')
  say('  --no-start           write the files but do not start the containers')
  say('  --adopt              update a .env that setup did not write (keeps every other line)')
  say('\nverify checks every token and the engine without changing anything; verify --write also')
  say('adds and removes a label on one story in a project the agents work on.')
  say('\nskill installs the Claude Code skill that sends "work on story N" to this system (setup does it too).')
  say('On another machine: node agentic.mjs skill --public-url https://agents.example.com --system-name BCBC')
  say('\nSecrets: set ADO_PAT, JIRA_API_TOKEN, GITHUB_TOKEN, GITLAB_TOKEN, ANTHROPIC_API_KEY, TEAM_JOIN_CODE,')
  say('TUNNEL_TOKEN, NGROK_AUTHTOKEN or OWNER_PASSWORD in the environment to skip their prompts.')
}

async function ask(rl: ReturnType<typeof createInterface> | null, text: string, def?: string): Promise<string> {
  if (!rl) return def ?? ''
  const a = await rl.question(`${text}${def ? ` [${def}]` : ''}: `)
  return a.trim() || def || ''
}

// A prompt that does not echo what is typed.
async function askHidden(text: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
  const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream }
  let muted = false
  out._writeToOutput = (s: string) => {
    if (!muted || s.includes('\n')) out.output.write(muted ? '\n' : s)
  }
  const p = rl.question(`${text}: `)
  muted = true
  const v = await p
  muted = false
  rl.close()
  return v.trim()
}

async function gatherAnswers(flags: Record<string, string>, base: Partial<Answers>, yes: boolean): Promise<Answers> {
  const a: Partial<Answers> = { ...DEFAULTS, ...base }
  const rl = tty && !yes ? createInterface({ input: process.stdin, output: process.stdout }) : null
  try {
    // Questions depend on earlier answers, so walk them in order.
    for (const q of QUESTIONS) {
      if (q.when && !q.when(a)) {
        delete (a as Record<string, unknown>)[q.key]
        continue
      }
      const cur = a[q.key]
      const def = cur === undefined ? (q.key === 'projectsDir' ? join(homedir(), 'agentic-projects') : undefined) : Array.isArray(cur) ? cur.join(',') : String(cur)
      let raw = flags[q.flag]
      for (;;) {
        if (raw === undefined) {
          if (!rl) {
            if (q.required && !def) throw new Error(`--${q.flag} is required (${q.text})`)
            raw = def ?? ''
          } else raw = await ask(rl, q.text + (q.choices ? ` (${q.choices.join('/')})` : ''), def)
        }
        try {
          const v = parseAnswer(q, raw)
          if (v === undefined) delete (a as Record<string, unknown>)[q.key]
          else (a as Record<string, unknown>)[q.key] = v
          break
        } catch (e) {
          if (!rl || flags[q.flag] !== undefined) throw e
          say(`  ${(e as Error).message}`)
          raw = undefined
        }
      }
    }
  } finally {
    rl?.close()
  }
  return a as Answers
}

async function gatherSecrets(a: Answers, existing: Record<string, string>, useWeb: boolean): Promise<Record<string, string>> {
  const specs = secretsFor(a)
  const got: Record<string, string> = {}
  const missing: SecretSpec[] = []
  for (const s of specs) {
    // gh's own login token usually has far more rights than the agents need: only used on request.
    const fromGh = s.name === 'GITHUB_TOKEN' && process.env.AGENTIC_USE_GH_TOKEN === '1' ? ghToken() : ''
    const v = process.env[s.name]?.trim() || (s.name === 'OWNER_PASSWORD' ? '' : existing[s.name]) || fromGh
    if (v) got[s.name] = v
    else if (!(s.name === 'OWNER_PASSWORD' && existing.OWNER_PASSWORD_HASH)) missing.push(s)
  }
  const check = async (values: Record<string, string>) => {
    const errors: Record<string, string> = {}
    for (const s of missing) {
      const v = values[s.name]
      if (!v) {
        if (!s.optional) errors[s.name] = 'required'
        continue
      }
      const r = await testSecret(s.name, v, a)
      if (!r.ok) errors[s.name] = r.detail
    }
    return errors
  }
  if (missing.length && useWeb) {
    const values = await collectSecretsViaWeb(missing, check, (url) => {
      say('\nOpen this link in a browser on this computer to type the secrets (it works once, for 30 minutes):')
      say(`  ${url}\n`)
      say('Waiting for the form...')
    })
    Object.assign(got, values)
  } else {
    for (const s of missing) {
      if (!tty && s.optional) continue
      if (!tty) throw new Error(`${s.name} is missing: set it in the environment, or run with --web`)
      say(`\n${s.label}${s.optional ? ' (optional, Enter to skip)' : ''}`)
      if (s.page) say(`  Make it at: ${s.page}`)
      say(`  ${s.scopes}`)
      for (;;) {
        const v = await askHidden('  Paste it (hidden)')
        if (!v && s.optional) break
        if (!v) continue
        const r = await testSecret(s.name, v, a)
        say(`  ${r.ok ? 'OK' : 'Not accepted'}: ${r.detail}`)
        if (r.ok) {
          got[s.name] = v
          break
        }
      }
    }
  }
  // Re-test what came from the environment or the old .env.
  for (const s of specs) {
    if (!got[s.name] || missing.includes(s)) continue
    const r = await testSecret(s.name, got[s.name]!, a)
    say(`${s.label}: ${r.ok ? 'OK' : 'NOT accepted'}, ${r.detail}`)
    if (!r.ok && !s.optional) throw new Error(`${s.name} was not accepted: ${r.detail}`)
  }
  return got
}

function ghToken(): string {
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

// The built-in stacks (this version's), after the install folder's own stacks/.
function stackCatalog(dir: string) {
  const builtIn = mkdtempSync(join(tmpdir(), 'agentic-stacks-'))
  try {
    for (const f of stackFiles()) writeFileSync(join(builtIn, f.name), f.text)
    return loadStacks([join(dir, 'stacks'), builtIn])
  } finally {
    rmSync(builtIn, { recursive: true, force: true })
  }
}

function toolchainReport(dir: string, stacks: string[]): string[] {
  const catalog = stackCatalog(dir)
  const lines: string[] = []
  for (const id of stacks) {
    const s = catalog.find((c) => c.id === id || c.aliases?.includes(id))
    if (!s) {
      lines.push(`${id}: no stack file yet. Make one with /new-agent in Claude Code (see agents/README.md).`)
      continue
    }
    for (const t of s.toolchain) {
      const [cmd, ...args] = t.check.split(/\s+/)
      const r = spawnSync(cmd!, args, { encoding: 'utf8', timeout: 20_000 })
      const v = r.status === 0 ? (r.stdout || r.stderr).trim().split('\n')[0] : ''
      lines.push(
        `${s.name} / ${t.name}: ${v ? `installed (${v})` : t.image ? `not installed here; the agents run it in ${t.image}` : `missing; install it: ${t.install ?? 'see the stack file'}`}`,
      )
    }
  }
  return lines
}

const layoutAt = (dir: string): Layout => layoutOf(existsSync(join(dir, 'package.json')) ? readFileSync(join(dir, 'package.json'), 'utf8') : null)

// An install folder gets the release compose file, a .gitignore, and folders for its own packs.
function prepareInstallFolder(dir: string): void {
  mkdirSync(dir, { recursive: true })
  const composePath = join(dir, 'docker-compose.yml')
  const fresh = releaseCompose()
  if (!existsSync(composePath)) writeFileSync(composePath, fresh)
  else if (readFileSync(composePath, 'utf8') !== fresh) {
    writeFileSync(join(dir, 'docker-compose.release.yml'), fresh)
    say('  docker-compose.yml was changed here, so it was kept; this version\'s file is docker-compose.release.yml')
  }
  const gi = join(dir, '.gitignore')
  const cur = existsSync(gi) ? readFileSync(gi, 'utf8') : ''
  const missing = INSTALL_GITIGNORE.split('\n').filter((l) => l && !l.startsWith('#') && !cur.split(/\r?\n/).includes(l))
  if (!cur) writeFileSync(gi, INSTALL_GITIGNORE)
  else if (missing.length) writeFileSync(gi, cur.replace(/\n*$/, '\n') + '\n# Added by the Tonka Agentic System installer\n' + missing.join('\n') + '\n')
  for (const sub of ['agents', 'stacks', 'data', 'routes']) mkdirSync(join(dir, sub), { recursive: true })
  for (const sub of ['agents', 'stacks']) if (!existsSync(join(dir, sub, 'README.md'))) writeFileSync(join(dir, sub, 'README.md'), PACKS_README)
}

function compose(dir: string, a: Answers, args: string[]): number {
  const prof = composeProfiles(a).flatMap((p) => ['--profile', p])
  const r = spawnSync('docker', ['compose', ...prof, ...args], { cwd: dir, stdio: 'inherit' })
  return r.status ?? 1
}

// Moves an older install's data folders into the Docker volumes (see folderMoves). Never copies
// into a volume that already has something in it; the folders are kept, renamed *.pre-0.6.3.
function moveFoldersToVolumes(dir: string, a: Answers, existing: Record<string, string>): void {
  const has = (p: string) => existsSync(p) && (!statSync(p).isDirectory() || readdirSync(p).length > 0)
  const moves = folderMoves(resolve(dir), existing, has, join)
  if (!moves.length) return
  say('\nThis install keeps its data in folders; since 0.6.3 it lives in Docker volumes. Moving it:')
  compose(dir, a, ['stop', 'agents', 'host-runner'])
  const helper = 'alpine:3.21'
  const docker = (args: string[]) => spawnSync('docker', args, { encoding: 'utf8' })
  for (const m of moves) {
    docker(['volume', 'create', m.volume])
    const peek = docker(['run', '--rm', '-v', `${m.volume}:/to`, helper, 'sh', '-c', 'ls -A /to | head -1'])
    if (peek.status !== 0) {
      say(`  ${m.what}: could not check volume ${m.volume} (${(peek.stderr || '').trim().slice(0, 200)}); left in ${m.from}`)
      continue
    }
    if (peek.stdout.trim()) {
      say(`  ${m.what}: volume ${m.volume} already has data, so ${m.from} was NOT copied. Compare them before deleting either.`)
      continue
    }
    const cp = docker(['run', '--rm', '--mount', `type=bind,src=${m.from},dst=/from,readonly`, '-v', `${m.volume}:/to`, helper, 'sh', '-c', 'cp -a /from/. /to/ && chown -R 1000:1000 /to'])
    if (cp.status !== 0) {
      say(`  ${m.what}: copying ${m.from} into ${m.volume} failed (${(cp.stderr || '').trim().slice(0, 200)}); left as it was`)
      continue
    }
    const kept = `${m.from}.pre-0.6.3`
    try {
      renameSync(m.from, kept)
      say(`  ${m.what}: copied into volume ${m.volume}; the folder is kept as ${kept}`)
    } catch {
      say(`  ${m.what}: copied into volume ${m.volume}; ${m.from} is no longer used (rename or delete it later)`)
    }
  }
}

// Writes the Claude Code skill to ~/.claude/skills/<name>/SKILL.md (see skillFor).
function installSkill(title: string, connectorUrl: string): string {
  const dirPath = join(homedir(), '.claude', 'skills', SKILL_NAME)
  mkdirSync(dirPath, { recursive: true })
  const file = join(dirPath, 'SKILL.md')
  writeFileSync(file, skillFor(title, connectorUrl))
  return file
}

async function waitHealthy(url: string, ms = 180_000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(5000) })).ok) return true
    } catch {}
    await new Promise((r) => setTimeout(r, 3000))
  }
  return false
}

async function setup(flags: Record<string, string>, bools: Set<string>, dir: string): Promise<void> {
  const layout = layoutAt(dir)
  say(layout === 'checkout' ? `Engine checkout at ${dir}: images are built from this code.` : `Install folder ${dir}: Tonka Agentic System ${INSTALLER_VERSION} from the published images.`)
  const yamlPath = join(dir, 'agentic.yaml')
  const envPath = join(dir, '.env')
  const envText = existsSync(envPath) ? readFileSync(envPath, 'utf8') : ''
  const existing = parseEnv(envText)
  // A .env that setup did not write (no agentic.yaml next to it) belongs to someone: never
  // rewrite it unless told to.
  if (envText.trim() && !existsSync(yamlPath) && !bools.has('adopt')) {
    throw new Error(`${envPath} exists and was not written by setup (there is no agentic.yaml). Run setup in an empty folder, or pass --adopt to update that .env in place.`)
  }
  if (existsSync(yamlPath) && !bools.has('reconfigure') && !bools.has('yes') && Object.keys(flags).filter((k) => k !== 'dir').length === 0 && tty) {
    say('This folder is already set up. Use --reconfigure to change answers.')
  }
  const base = existsSync(yamlPath) ? parseYaml(readFileSync(yamlPath, 'utf8')) : {}

  say('Checking this computer...')
  for (const [cmd, args, why] of [
    ['git', ['--version'], 'git'],
    ['docker', ['compose', 'version'], 'Docker with Compose (Docker Desktop on Mac/Windows)'],
  ] as const) {
    const r = spawnSync(cmd, [...args], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`${why} is needed and was not found.`)
    say(`  ${r.stdout.trim().split('\n')[0]}`)
  }

  const a = await gatherAnswers(flags, base, bools.has('yes'))
  const useWeb = bools.has('web') || (!tty && !bools.has('no-web'))
  const secrets = await gatherSecrets(a, existing, useWeb)

  const env = { ...(layout === 'install' ? installEnv(INSTALLER_VERSION, existing, IMAGE_DIGESTS) : {}), ...envFor(a, secrets, existing) }
  if (secrets.OWNER_PASSWORD) env.OWNER_PASSWORD_HASH = await hashPassword(secrets.OWNER_PASSWORD)
  if (layout === 'install') prepareInstallFolder(dir)
  writeFileSync(yamlPath, yamlFor(a))
  writeFileSync(envPath, mergeEnv(envText, env), { mode: 0o600 })
  chmodSync(envPath, 0o600)
  say(`\nWrote ${yamlPath} (answers) and ${envPath} (secrets, readable only by you).`)

  say('\nToolchains:')
  for (const l of toolchainReport(dir, a.stacks)) say(`  ${l}`)

  if (bools.has('no-start')) {
    say(`\nNot starting the containers (--no-start). Start them with: docker compose up -d${layout === 'checkout' ? ' --build' : ''}`)
    return
  }
  for (const net of ['tonkasource-db', 'tonkasource-apps']) spawnSync('docker', ['network', 'create', net], { stdio: 'ignore' })
  moveFoldersToVolumes(dir, a, existing)
  say(layout === 'checkout' ? '\nBuilding and starting the containers (the first build takes a few minutes)...' : '\nDownloading and starting the containers (a few minutes the first time)...')
  const services = servicesFor(a, layout)
  if (compose(dir, a, ['up', '-d', ...(layout === 'checkout' ? ['--build'] : ['--pull', 'missing']), ...services]) !== 0) throw new Error('docker compose up failed (see above)')
  // Read-only: the checks ping each service; nothing is created or changed during setup.
  await verify(dir, a)
}

async function verify(dir: string, a?: Answers, write = false): Promise<void> {
  const ans = a ?? ({ ...DEFAULTS, ...parseYaml(readFileSync(join(dir, 'agentic.yaml'), 'utf8')) } as Answers)
  const env = parseEnv(readFileSync(join(dir, '.env'), 'utf8'))
  let bad = 0
  for (const s of secretsFor(ans)) {
    const v = env[s.name]
    if (!v) {
      if (!s.optional && s.name !== 'OWNER_PASSWORD') (bad++, say(`${s.label}: missing`))
      continue
    }
    const r = await testSecret(s.name, v, ans)
    if (!r.ok) bad++
    say(`${s.label}: ${r.ok ? 'OK' : 'NOT accepted'}, ${r.detail}`)
  }
  const local = `http://127.0.0.1:${env.ENGINE_PORT || '3000'}`
  const healthy = await waitHealthy(`${local}/health`)
  say(`Engine: ${healthy ? 'running' : `not answering on ${local}/health (docker compose logs agents)`}`)
  if (!healthy) bad++
  if (healthy && env.ADMIN_TOKEN) {
    try {
      const r = await fetch(`${local}/api/setup/check${write ? '?write=1' : ''}`, { headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` }, signal: AbortSignal.timeout(60_000) })
      const j = (await r.json()) as { checks?: { name: string; ok: boolean; detail: string; warn?: boolean }[] }
      for (const c of j.checks ?? []) {
        if (!c.ok) bad++
        say(`${c.name}: ${c.ok ? (c.warn ? 'WARNING' : 'OK') : 'FAILED'}, ${c.detail}`)
      }
    } catch (e) {
      say(`Engine self-check: could not run (${(e as Error).message})`)
    }
  }
  say(bad ? `\n${bad} check(s) need attention.` : '\nAll checks passed.')
  if (ans.role !== 'worker') {
    const base = env.PUBLIC_BASE_URL
    const title = env.PRODUCT_NAME || systemTitle(ans)
    if (!bad) say(`\nYour ${title} is set up and ready for its first project.`)
    say('\nNext:')
    if (base) say(`  Dashboard: ${base}`)
    else say(`  Dashboard: http://localhost:${env.ENGINE_PORT || '3000'} (only on this computer until a public URL is set)`)
    say(
      base
        ? `  Connect Claude: Settings > Connectors > Add custom connector, URL ${base}/claude (sign in as ${ans.ownerEmail ?? 'the owner'})`
        : `  Connect Claude Code: claude mcp add --transport http agentic http://localhost:${env.ENGINE_PORT || '3000'}/claude   (then /mcp to sign in as ${ans.ownerEmail ?? 'the owner'})`,
    )
    say('  Try it with a demo: in Claude, say "build a demo project". It asks a few questions, creates nothing until you confirm,')
    say('  and "delete the demo project <name>" removes it completely afterwards.')
    say('  Or start a real one: say "create a new project called <name>".')
    try {
      const file = installSkill(title, `${base ?? `http://localhost:${env.ENGINE_PORT || '3000'}`}/claude`)
      say(`  Claude Code skill installed (${file}): "work on story N", "execute story N", "start story N" and`)
      say('  "continue developing story N" send that story to the agents. For another machine: node agentic.mjs skill')
    } catch (e) {
      say(`  Could not install the Claude Code skill (${(e as Error).message}); run: node agentic.mjs skill`)
    }
    if (env.MANUAL_START === 'true') say('  Manual start: nothing starts on its own. Tell Claude "work on story N" to start a story.')
    if (ans.intake === 'webhooks') say(`  Webhooks: point your tracker's service hook at ${base ?? '<public url>'}/webhook${ans.tracker === 'jira' ? '/jira' : ans.tracker === 'github-issues' ? '/github' : ''} (see SETUP.md, step 5)`)
  } else say(`\nThis worker reports to ${ans.teamServerUrl}/team.`)
  if (bad) process.exitCode = 1
}

async function uninstall(dir: string, bools: Set<string>): Promise<void> {
  const a = existsSync(join(dir, 'agentic.yaml')) ? ({ ...DEFAULTS, ...parseYaml(readFileSync(join(dir, 'agentic.yaml'), 'utf8')) } as Answers) : DEFAULTS
  if (tty && !bools.has('yes')) {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const ok = (await rl.question(`Stop and remove this install's containers${bools.has('keep-secrets') ? '' : ' and delete .env (your tokens)'}? Project folders and data/ stay. (yes/no): `)).trim()
    rl.close()
    if (ok !== 'yes') {
      say('Nothing changed.')
      return
    }
  } else if (!bools.has('yes')) throw new Error('uninstall needs --yes without a terminal')
  compose(dir, a, ['down'])
  if (!bools.has('keep-secrets')) rmSync(join(dir, '.env'), { force: true })
  say('Removed the containers' + (bools.has('keep-secrets') ? '.' : ' and .env. Revoke the tokens at the pages listed in SETUP.md.'))
}

async function main(): Promise<void> {
  const { command, flags, bools } = parseArgs(process.argv.slice(2))
  // Default folder: run from source (installer/agentic.ts), the engine checkout it is in;
  // the release bundle (agentic.mjs), wherever it lives, the current folder.
  const fromSource = /[\\/]installer[\\/]agentic\.ts$/.test(import.meta.filename)
  const dir = resolve(flags.dir ?? (fromSource ? join(import.meta.dirname, '..') : process.cwd()))
  delete flags.dir
  if (bools.has('help') || command === 'help') return help()
  if (command === 'version') {
    say(INSTALLER_VERSION)
    return
  }
  if (command === 'setup') return setup(flags, bools, dir)
  if (command === 'verify') return verify(dir, undefined, bools.has('write'))
  if (command === 'skill') {
    // On this machine (install folder) or another one: --public-url and --system-name say which system.
    const env = existsSync(join(dir, '.env')) ? parseEnv(readFileSync(join(dir, '.env'), 'utf8')) : {}
    const name = flags['system-name']?.trim()
    const title = name ? `${name} Tonka Agentic System` : env.PRODUCT_NAME || 'Tonka Agentic System'
    const url = (flags['public-url']?.trim() || env.PUBLIC_BASE_URL || `http://localhost:${env.ENGINE_PORT || '3000'}`).replace(/\/+$/, '')
    say(`Installed ${installSkill(title, `${url}/claude`)}`)
    return
  }
  if (command === 'uninstall') return uninstall(dir, bools)
  throw new Error(`unknown command "${command}" (setup, verify, skill, uninstall)`)
}

main().catch((e) => {
  process.stderr.write(`agentic: ${(e as Error).message}\n`)
  process.exit(1)
})
