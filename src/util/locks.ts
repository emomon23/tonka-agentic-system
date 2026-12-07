// Keyed async mutex for work that must not overlap while several stories run at once:
// git commands on one repository, the checks that share a project's test database, and
// the merge + deploy lane of a project. First come, first served per key. In-memory:
// there is one agents process, and a restart drops held locks along with their holders.

const tails = new Map<string, Promise<void>>()

export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>((r) => (release = r))
  const tail = prev.then(() => mine)
  tails.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (tails.get(key) === tail) tails.delete(key)
  }
}

export const heldLocks = (): string[] => [...tails.keys()]

// One key per repository: a story worktree (<repo>.worktrees/<name>) shares the main
// clone's .git, so it locks with it.
export const repoKey = (dir: string | undefined): string => `git:${dir ? dir.replace(/\.worktrees\/[^/]+\/?$/, '') : 'clone'}`
