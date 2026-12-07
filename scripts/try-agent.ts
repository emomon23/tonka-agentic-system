// Tries an agent pack (even a draft) once on a folder, the way a story would run it, to
// see whether its role and skills do the job before it is marked ready.
//   node --env-file=.env scripts/try-agent.ts <pack> <folder> "<task>" [budgetUsd=2]
// Uses ANTHROPIC_API_KEY and spends up to the budget. Work on a scratch copy: the agent
// changes files in <folder>. The transcript is written next to it.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { findPack } from '../src/agents/packs.ts'
import { runAgent } from '../src/agents/run.ts'
import { loadStacks } from '../src/toolchain/catalog.ts'
import { describeToolchain, prepareToolchain } from '../src/toolchain/index.ts'
import { sh } from '../src/util/exec.ts'

const [name, folder, task, budget = '2'] = process.argv.slice(2)
if (!name || !folder || !task) {
  console.error('usage: node --env-file=.env scripts/try-agent.ts <pack> <folder> "<task>" [budgetUsd]')
  process.exit(2)
}
const list = (v?: string) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const agentDirs = [...list(process.env.EXTRA_AGENTS_DIRS), process.env.AGENTS_DIR ?? 'agents'].map((d) => resolve(d))
const stackDirs = [...list(process.env.EXTRA_STACKS_DIRS), process.env.STACKS_DIR ?? 'stacks'].map((d) => resolve(d))
const pack = findPack(agentDirs, name)
if (!pack) {
  console.error(`no agent pack "${name}" in ${agentDirs.join(', ')}`)
  process.exit(2)
}
const dir = resolve(folder)
if (!existsSync(dir)) {
  console.error(`${dir} does not exist`)
  process.exit(2)
}
const apiKey = process.env.ANTHROPIC_API_KEY
if (!apiKey) {
  console.error('ANTHROPIC_API_KEY is not set')
  process.exit(2)
}

// The toolchain this folder needs, checked on this machine (no host-runner here).
const stacks = loadStacks(stackDirs)
const declared = pack.manifest.stacks.filter((s) => s !== 'any')
const tc = await prepareToolchain(
  dir,
  { declared: declared.length ? declared : undefined, runDir: dir },
  { stacks, agentDirs, checkLocal: (c) => sh(c, { timeoutMs: 30_000 }).then(() => true, () => false) },
)
console.log(`stacks: ${tc.stacks.join(', ') || 'none'}; ${describeToolchain(tc)}`)
const missingTools = tc.report.filter((r) => r.how !== 'local')
if (missingTools.length) console.log(`note: not installed here: ${missingTools.map((r) => r.tool).join(', ')} (on the server they run in Docker images)`)

const transcript = resolve(dir, `..`, `try-${name}-${Date.now()}.jsonl`)
const out = await runAgent({
  role: name,
  cwd: dir,
  prompt: `This is a trial run of the "${name}" agent; there is no contract file. Your task:\n\n${task}`,
  allowedPaths: ['**'],
  agentDirs,
  model: process.env.AGENT_MODEL ?? 'claude-opus-5-5',
  apiKey,
  budgetUsd: Number(budget) || 2,
  transcriptFile: transcript,
})
console.log(JSON.stringify({ status: out.status, costUsd: Number(out.costUsd.toFixed(2)), filesChanged: out.filesChanged, summary: out.summary }, null, 2))
console.log(`transcript: ${transcript}`)
