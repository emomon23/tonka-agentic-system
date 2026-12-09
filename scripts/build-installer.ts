// Builds the release installer: one file, dist-installer/agentic.mjs, with its code, its
// dependencies, the release compose file and the stack catalog built in. Run: npm run build:installer
import { readdirSync, readFileSync } from 'node:fs'
import { build } from 'esbuild'

const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version
const compose = readFileSync('release/docker-compose.yml', 'utf8')
// The release workflow passes the digests of the images it just pushed, so the installer
// pins them (a re-pushed tag cannot change what an install runs).
const digest = (v: string | undefined) => (v && /^sha256:[0-9a-f]{64}$/.test(v) ? v : undefined)
const digests = { engine: digest(process.env.ENGINE_DIGEST), hostRunner: digest(process.env.HOST_RUNNER_DIGEST) }
if (process.env.REQUIRE_DIGESTS === '1' && (!digests.engine || !digests.hostRunner)) throw new Error('ENGINE_DIGEST and HOST_RUNNER_DIGEST are required')
const stacks = readdirSync('stacks')
  .filter((f) => f.endsWith('.yaml'))
  .map((name) => ({ name, text: readFileSync(`stacks/${name}`, 'utf8') }))

await build({
  entryPoints: ['installer/agentic.ts'],
  outfile: 'dist-installer/agentic.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'inline',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [
    {
      name: 'embedded',
      setup(b) {
        b.onLoad({ filter: /installer[\\/]embedded\.ts$/ }, () => ({
          loader: 'ts',
          contents:
            `export const INSTALLER_VERSION = ${JSON.stringify(version)}\n` +
            `export const IMAGE_DIGESTS = ${JSON.stringify(digests)}\n` +
            `export const releaseCompose = () => ${JSON.stringify(compose)}\n` +
            `const STACKS = ${JSON.stringify(stacks)}\n` +
            'export const stackFiles = () => STACKS\n',
        }))
      },
    },
  ],
})
console.log(`dist-installer/agentic.mjs (${version})`)
