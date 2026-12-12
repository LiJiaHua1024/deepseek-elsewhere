import { conflictArchivePath } from './archive.js'
import type { DeletedMemoryPath, MemoryNote } from './types.js'

export type RemoteMemoryNote = {
  path: string
  content: string
  sha?: string
  updatedAt?: number
}

export type MemorySyncPlan = {
  pulls: RemoteMemoryNote[]
  pushes: MemoryNote[]
  remoteDeletes: DeletedMemoryPath[]
  conflicts: { path: string; remoteContent: string; localPath?: string }[]
  unchanged: number
}

export const planMemorySynchronization = ({
  localNotes,
  remoteNotes,
  deletedPaths = [],
  now = Date.now(),
}: {
  localNotes: readonly MemoryNote[]
  remoteNotes: readonly RemoteMemoryNote[]
  deletedPaths?: readonly DeletedMemoryPath[]
  now?: number
}): MemorySyncPlan => {
  const local = new Map(localNotes.map((note) => [note.path, note]))
  const remote = new Map(remoteNotes.map((note) => [note.path, note]))
  const tombstones = new Map(deletedPaths.map((item) => [item.path, item]))
  const paths = new Set([...local.keys(), ...remote.keys()])
  const pulls: RemoteMemoryNote[] = []
  const pushes: MemoryNote[] = []
  const remoteDeletes: DeletedMemoryPath[] = []
  const conflicts: MemorySyncPlan['conflicts'] = []
  let unchanged = 0

  for (const path of paths) {
    const localNote = local.get(path)
    const remoteNote = remote.get(path)
    if (localNote && remoteNote) {
      if (localNote.content === remoteNote.content) {
        unchanged += 1
        continue
      }
      const base = localNote.baseContent
      const localChanged = base === undefined ? true : localNote.content !== base
      const remoteChanged = base === undefined ? true : remoteNote.content !== base
      if (localChanged && remoteChanged) {
        conflicts.push({
          path: conflictArchivePath(path, now),
          remoteContent: remoteNote.content,
          localPath: path,
        })
      } else if (remoteChanged) {
        pulls.push(remoteNote)
      } else if (localChanged) {
        pushes.push(localNote)
      } else {
        unchanged += 1
      }
      continue
    }
    if (localNote && !remoteNote) {
      const base = localNote.baseContent
      if (base !== undefined && localNote.content === base) {
        conflicts.push({
          path: conflictArchivePath(path, now),
          remoteContent: '',
          localPath: path,
        })
      } else {
        pushes.push(localNote)
      }
      continue
    }
    if (!localNote && remoteNote) {
      const tombstone = tombstones.get(path)
      if (tombstone) {
        if (
          !tombstone.remoteSha ||
          !remoteNote.sha ||
          tombstone.remoteSha === remoteNote.sha
        ) {
          remoteDeletes.push(tombstone)
        } else {
          conflicts.push({ path: conflictArchivePath(path, now), remoteContent: remoteNote.content })
        }
      } else {
        pulls.push(remoteNote)
      }
    }
  }
  return { pulls, pushes, remoteDeletes, conflicts, unchanged }
}
