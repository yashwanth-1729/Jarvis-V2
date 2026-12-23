/**
 * Carry a Yjs document, so two people can type in the same paragraph. Yjs does
 * the merging, SIDS does the rest. Yjs itself is passed in, so it is not a
 * dependency:
 *
 *   import * as Y from 'yjs'
 *   const doc = new Y.Doc()
 *   const stop = bindYjs(Y, space, 'notes/today', doc)
 */
import { fromBase64, toBase64 } from './bytes.ts'
import type { Space } from './space.ts'

type YDoc = { on(event: 'update', fn: (update: Uint8Array, origin: unknown) => void): void; off(event: 'update', fn: (update: Uint8Array, origin: unknown) => void): void }
type YModule = { applyUpdate(doc: any, update: Uint8Array, origin?: unknown): void; mergeUpdates(updates: Uint8Array[]): Uint8Array }

export function bindYjs(Y: YModule, space: Space, name: string, doc: YDoc): () => void {
  const from = {}
  const merge = (ops: string[]) => (ops.length > 1 ? [toBase64(Y.mergeUpdates(ops.map(fromBase64)))] : ops)
  space.attach<string>(`yjs:${name}`, {
    apply: (u) => Y.applyUpdate(doc, fromBase64(u), from),
    draft: (u) => Y.applyUpdate(doc, fromBase64(u), from),
    reset: () => {}, // applying an update twice changes nothing in Yjs
    coalesce: merge,
    compact: (own) => {
      const all = merge(own.flatMap((o) => o.ops))
      return own.map((_, i) => (i === own.length - 1 ? all : []))
    },
  })
  const onUpdate = (u: Uint8Array, origin: unknown) => void (origin !== from && space.append(`yjs:${name}`, toBase64(u)))
  doc.on('update', onUpdate)
  return () => doc.off('update', onUpdate)
}
