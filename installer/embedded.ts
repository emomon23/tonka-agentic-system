// Files the installer needs besides its code. In a checkout they are read from the repo;
// the release bundle (scripts/build-installer.ts) replaces this module with one that has
// them built in, so `node agentic.mjs` needs nothing else.
import { readdirSync, readFileSync } from 'node:fs'

const repo = (p: string) => new URL(`../${p}`, import.meta.url)

export const INSTALLER_VERSION: string = (JSON.parse(readFileSync(repo('package.json'), 'utf8')) as { version: string }).version

// The release images' digests (sha256:...), filled in by the release build; none in a checkout.
export const IMAGE_DIGESTS: { engine?: string; hostRunner?: string } = {}

export const releaseCompose = (): string => readFileSync(repo('release/docker-compose.yml'), 'utf8')

export const stackFiles = (): { name: string; text: string }[] =>
  readdirSync(repo('stacks'))
    .filter((f) => f.endsWith('.yaml'))
    .map((name) => ({ name, text: readFileSync(repo(`stacks/${name}`), 'utf8') }))
