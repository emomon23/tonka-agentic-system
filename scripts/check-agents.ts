// Checks agent packs and stacks together: every file parses, every stack's agents exist
// and are ready, every pack's stacks exist. Run: npm run check:agents [-- <extra dirs>]
// Extra folders: EXTRA_AGENTS_DIRS and EXTRA_STACKS_DIRS (comma-separated), as the engine reads them.
import { listPacks, findPack } from '../src/agents/packs.ts'
import { loadStacks } from '../src/toolchain/catalog.ts'

const list = (v?: string) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const agentDirs = [...list(process.env.EXTRA_AGENTS_DIRS), process.env.AGENTS_DIR ?? 'agents']
const stackDirs = [...list(process.env.EXTRA_STACKS_DIRS), process.env.STACKS_DIR ?? 'stacks']

const errors: string[] = []
const warnings: string[] = []
let stacks: ReturnType<typeof loadStacks> = []
try {
  stacks = loadStacks(stackDirs)
} catch (e) {
  errors.push(`stacks: ${(e as Error).message}`)
}
let packs: ReturnType<typeof listPacks> = []
try {
  packs = listPacks(agentDirs)
} catch (e) {
  errors.push(`agent packs: ${(e as Error).message}`)
}
const stackIds = new Set(stacks.map((s) => s.id))
for (const p of packs) {
  for (const s of p.manifest.stacks) if (s !== 'any' && !stackIds.has(s)) errors.push(`agent ${p.manifest.name}: stack "${s}" is not in ${stackDirs.join(', ')}`)
  if (p.manifest.status !== 'ready') warnings.push(`agent ${p.manifest.name} is a draft: projects can't use it until status: ready`)
}
for (const s of stacks) {
  for (const a of s.agents) {
    const p = findPack(agentDirs, a)
    if (!p) warnings.push(`stack ${s.id}: agent "${a}" does not exist, so ${s.name} projects are blocked until it does (create it with /new-agent ${a})`)
    else if (p.manifest.status !== 'ready') warnings.push(`stack ${s.id}: agent "${a}" is a draft, so ${s.name} projects are blocked until it is ready`)
  }
  for (const t of s.toolchain) if (!t.image && !t.install) warnings.push(`stack ${s.id}: tool "${t.name}" has neither an image nor install steps`)
}
console.log(`agent packs (${agentDirs.join(', ')}): ${packs.map((p) => `${p.manifest.name}${p.manifest.status === 'ready' ? '' : ' (draft)'}`).join(', ') || 'none'}`)
console.log(`stacks (${stackDirs.join(', ')}): ${stacks.map((s) => s.id).join(', ') || 'none'}`)
for (const w of warnings) console.log(`warning: ${w}`)
for (const e of errors) console.log(`error: ${e}`)
process.exit(errors.length ? 1 : 0)
