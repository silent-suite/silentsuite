import type { NoteContactRef } from '@silentsuite/core'

type NoteMove = { epoch: number; source: NoteContactRef; destination: NoteContactRef }
type LinkSync = {
  refresh: (epoch: number) => void
  reset: () => void
  moved: (move: NoteMove) => void
}

let current: LinkSync | undefined

export function bindNoteContactLinkSync(sync: LinkSync): () => void {
  current = sync
  return () => {
    if (current === sync) current = undefined
  }
}

export function requestNoteContactLinkRefresh(epoch: number): void {
  current?.refresh(epoch)
}

export function resetNoteContactLinks(): void {
  current?.reset()
}

export function noteContactLinkMoveCommitted(move: NoteMove): void {
  current?.moved(move)
}
