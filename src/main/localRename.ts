import { lstat, rename } from 'node:fs/promises'

/** Serializes renames in this process: lstat + rename is not atomic, so two
 *  concurrent renames to the same target could both pass the check and the
 *  second would silently overwrite the first (Node's rename replaces). */
let queue: Promise<void> = Promise.resolve()

/** Refuse existing entries, including dangling symlinks. */
export function renameNoReplace(from: string, to: string): Promise<void> {
  const run = queue.catch(() => undefined).then(() => renameChecked(from, to))
  queue = run.catch(() => undefined)
  return run
}

async function renameChecked(from: string, to: string): Promise<void> {
  if (from === to) return
  let target: Awaited<ReturnType<typeof lstat>> | undefined
  try {
    target = await lstat(to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (target) {
    // Case-only rename on a case-insensitive filesystem (macOS / Windows):
    // "foo" → "Foo" resolves to the same entry, not a different one.
    const source = await lstat(from)
    if (source.dev === target.dev && source.ino === target.ino) {
      await rename(from, to)
      return
    }
    throw new Error('target-exists')
  }
  await rename(from, to)
}
