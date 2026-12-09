// Reading and writing files inside a folder an agent can write to (a worktree, or a project
// folder during its bootstrap). An agent could replace a file, or a folder on its path, with
// a symlink to a secret (/proc/1/environ, the engine's database) and wait for the engine to
// read it into a prompt or a tracker comment, or to overwrite it. These never follow a
// symlink: every path component is checked, the file is opened with O_NOFOLLOW, and the
// opened file's real path is compared with the one asked for.
import { constants } from 'node:fs'
import { lstat, mkdir, open, readlink, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export class UnsafePathError extends Error {}

function target(root: string, rel: string): { abs: string; parts: string[] } {
  const abs = resolve(root, rel)
  const r = relative(root, abs)
  if (!r || r.startsWith('..') || isAbsolute(r)) throw new UnsafePathError(`${rel} is outside ${root}`)
  return { abs, parts: r.split(sep) }
}

// Every folder between root and the file must be a real folder (no symlinks).
async function checkDirs(root: string, parts: string[], create: boolean): Promise<void> {
  let p = root
  for (const part of parts.slice(0, -1)) {
    p = join(p, part)
    const st = await lstat(p).catch(() => null)
    if (!st) {
      if (!create) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
      await mkdir(p)
      continue
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new UnsafePathError(`${p} is a symlink or not a folder`)
  }
}

async function openedPath(fd: number, fallback: string): Promise<string> {
  return readlink(`/proc/self/fd/${fd}`).catch(() => realpath(fallback))
}

export async function readInside(root: string, rel: string): Promise<string> {
  const { abs, parts } = target(root, rel)
  await checkDirs(root, parts, false)
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ELOOP') throw new UnsafePathError(`${rel} is a symlink`)
    throw e
  })
  try {
    const st = await fh.stat()
    if (!st.isFile()) throw new UnsafePathError(`${rel} is not a regular file`)
    const real = await openedPath(fh.fd, abs)
    if (real !== resolve(await realpath(root), relative(root, abs))) throw new UnsafePathError(`${rel} resolves outside ${root}`)
    return await fh.readFile('utf8')
  } finally {
    await fh.close()
  }
}

export async function writeInside(root: string, rel: string, data: string): Promise<void> {
  const { abs, parts } = target(root, rel)
  await checkDirs(root, parts, true)
  // No O_TRUNC until the opened file is known to be the right one.
  const fh = await open(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o664).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ELOOP') throw new UnsafePathError(`${rel} is a symlink`)
    throw e
  })
  try {
    const st = await fh.stat()
    if (!st.isFile()) throw new UnsafePathError(`${rel} is not a regular file`)
    const real = await openedPath(fh.fd, abs)
    if (real !== resolve(await realpath(root), relative(root, abs))) throw new UnsafePathError(`${rel} resolves outside ${root}`)
    await fh.truncate(0)
    await fh.writeFile(data)
  } finally {
    await fh.close()
  }
}
