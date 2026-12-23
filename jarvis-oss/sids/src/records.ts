/**
 * Records with fields, for ordinary app data. Two devices can edit the same
 * record offline: different fields both survive, and if they changed the same
 * field, one value is shown and the other is kept as a conflict. An edit only
 * ever disappears when someone who could see it replaced it.
 */
import { rank, type Entry, type Vector } from './files.ts'
import type { Channel, Space } from './space.ts'

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
export type Fields = Record<string, Json>
/** d: delete first. f: then set these fields. */
type Op = { r: string; d?: 1; f?: Fields }
type Value = { dev: string; seq: number; ctx: Vector; value: Json }
type Tomb = { dev: string; seq: number; ctx: Vector }
type Rec = { fields: Map<string, Value[]>; tombs: Tomb[] }

const sees = (ctx: Vector, x: { dev: string; seq: number }) => (ctx[x.dev] ?? 0) >= x.seq
const sameEntry = (a: { dev: string; seq: number }, b: { dev: string; seq: number }) => a.dev === b.dev && a.seq === b.seq
/** Later first. Every device must pick the same winner, so there are no ties. */
const best = (a: Value, b: Value) => rank(b.ctx) - rank(a.ctx) || (a.dev === b.dev ? b.seq - a.seq : a.dev < b.dev ? 1 : -1)

export class Records<T extends Fields = Fields> {
  #space: Space
  #name: string
  #all = new Map<string, Rec>()
  #drafts = new Map<string, { d: boolean; f: Fields }>()
  #listeners = new Set<() => void>()

  constructor(space: Space, name = 'records') {
    this.#space = space
    this.#name = name
    const channel: Channel<Op> = {
      apply: (op, from) => this.#apply(op, from),
      draft: (op) => this.#draft(op),
      settle: () => this.#drafts.clear(),
      reset: () => (this.#all.clear(), this.#drafts.clear()),
      coalesce,
      compact: (own) => own.map(({ entry, ops }) => ops.map((op) => this.#alive(op, entry)).filter((op) => op !== null)),
      changed: () => this.#tell(),
    }
    space.attach(name, channel)
  }

  /** Set some fields. Fields you leave out keep their value. */
  put(id: string, fields: Partial<T>): Promise<void> {
    return this.#edit({ r: id, f: fields as Fields })
  }

  /** Delete a record. An edit made elsewhere at the same time brings it back: work is never thrown away. */
  delete(id: string): Promise<void> {
    return this.#edit({ r: id, d: 1 })
  }

  get(id: string): T | undefined {
    const out: Fields = {}
    const draft = this.#drafts.get(id)
    if (!draft?.d) for (const [name, values] of this.#all.get(id)?.fields ?? []) if (values.length) out[name] = [...values].sort(best)[0].value
    Object.assign(out, draft?.f)
    return Object.keys(out).length ? (out as T) : undefined
  }

  /** Every value of every field that was changed in two places at once, the shown one first. */
  conflicts(id: string): Record<string, Json[]> {
    const out: Record<string, Json[]> = {}
    const draft = this.#drafts.get(id)
    if (draft?.d) return out
    for (const [name, values] of this.#all.get(id)?.fields ?? []) {
      if (draft && name in draft.f) continue
      const different = [...new Map([...values].sort(best).map((v) => [JSON.stringify(v.value), v.value])).values()]
      if (different.length > 1) out[name] = different
    }
    return out
  }

  ids(): string[] {
    return [...new Set([...this.#all.keys(), ...this.#drafts.keys()])].filter((id) => this.get(id) !== undefined).sort()
  }

  all(): [string, T][] {
    return this.ids().map((id) => [id, this.get(id)!])
  }

  onChange(fn: () => void) {
    this.#listeners.add(fn)
    return () => void this.#listeners.delete(fn)
  }

  #edit(op: Op) {
    this.#draft(op)
    const saved = this.#space.append(this.#name, op)
    this.#tell()
    return saved
  }

  #tell() {
    for (const fn of this.#listeners) fn()
  }

  #draft(op: Op) {
    const was = op.d ? { d: true, f: {} } : (this.#drafts.get(op.r) ?? { d: false, f: {} })
    this.#drafts.set(op.r, { d: was.d, f: { ...was.f, ...op.f } })
  }

  /** Works in any order: a value is dropped exactly when some edit that had seen it replaced it. */
  #apply(op: Op, from: Entry) {
    if (typeof op?.r !== 'string' || (op.f !== undefined && (typeof op.f !== 'object' || op.f === null))) throw new TypeError('this is not an edit of a record')
    let rec = this.#all.get(op.r)
    if (!rec) this.#all.set(op.r, (rec = { fields: new Map(), tombs: [] }))
    if (op.d) {
      for (const [name, values] of rec.fields) rec.fields.set(name, values.filter((v) => !sees(from.ctx, v)))
      if (!rec.tombs.some((t) => sameEntry(t, from) || covers(t.ctx, from.ctx))) {
        rec.tombs = [...rec.tombs.filter((t) => !covers(from.ctx, t.ctx)), { dev: from.dev, seq: from.seq, ctx: from.ctx }]
      }
    }
    for (const [name, value] of Object.entries(op.f ?? {})) {
      if (name === '__proto__') continue // means something else to JavaScript
      const others = (rec.fields.get(name) ?? []).filter((v) => !sameEntry(v, from))
      const late = others.some((v) => sees(v.ctx, from)) || rec.tombs.some((t) => !sameEntry(t, from) && sees(t.ctx, from))
      if (!late) rec.fields.set(name, [...others.filter((v) => !sees(from.ctx, v)), { dev: from.dev, seq: from.seq, ctx: from.ctx, value }])
    }
  }

  #alive(op: Op, e: Entry): Op | null {
    if (typeof op?.r !== 'string') return null
    const rec = this.#all.get(op.r)
    const f = Object.fromEntries(Object.entries(op.f ?? {}).filter(([name]) => rec?.fields.get(name)?.some((v) => sameEntry(v, e))))
    const d = op.d && rec?.tombs.some((t) => sameEntry(t, e))
    return d || Object.keys(f).length ? { r: op.r, ...(d && { d: 1 as const }), ...(Object.keys(f).length && { f }) } : null
  }
}

/** Does having seen `a` include everything in `b`? */
const covers = (a: Vector, b: Vector) => Object.entries(b).every(([d, n]) => (a[d] ?? 0) >= n)

function coalesce(ops: Op[]): Op[] {
  const out = new Map<string, Op>()
  for (const op of ops) {
    const was = op.d ? undefined : out.get(op.r)
    out.set(op.r, { r: op.r, ...((op.d || was?.d) && { d: 1 as const }), ...((op.f || was?.f) && { f: { ...was?.f, ...op.f } }) })
  }
  return [...out.values()]
}
