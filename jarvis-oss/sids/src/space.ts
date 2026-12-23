/**
 * A space: one set of data, shared by a few devices, stored somewhere none of
 * them has to trust.
 *
 * The idea in one paragraph. A device never changes a file that exists. It only
 * adds new ones, numbered, signed, sealed, and each carrying the hash of the
 * one before. So a space is just a growing set of files that cannot be edited,
 * and syncing means making two sets equal: fetch what I lack, create what the
 * store lacks. There is no shared file to fight over, a save that dies halfway
 * leaves nothing broken, and a store that loses or rolls back files gets them
 * back from any device that still has them.
 */
import { fromBase32, fromBase64, same, text, toBase32, toBase64, utf8 } from './bytes.ts'
import { random, sha256, unwrap, wrap, type BoxKey } from './crypto.ts'
import type { Disk } from './disk.ts'
import { batchName, batchPath, betterPin, Forged, hashOf, isMadeBy, keyIdOf, parsePath, rank, readBatch, readMember, signKeyInfo, writeBatch, writeMember, type Entry, type KeyInfo, type MemberOp, type Pin, type Sealed, type Vector } from './files.ts'
import { deviceFrom, deviceIdOf, newRecoveryCode, ownerFrom, type DeviceKeys } from './identity.ts'
import { AlreadyExists, type Store } from './store.ts'

/** One kind of data inside a space. `Records` is one, a Yjs document is another. */
export interface Channel<Op = unknown> {
  /** Must give the same result in any order, and when the same entry arrives twice. */
  apply(op: Op, from: Entry): void
  /** Show a local edit that has not been stamped yet. */
  draft?(op: Op): void
  /** Forget drafts: they are about to arrive through apply. */
  settle?(): void
  /** Forget everything: it is about to be replayed. */
  reset(): void
  /** Squeeze several unsent edits into fewer. */
  coalesce?(ops: Op[]): Op[]
  /** Drop what no longer matters from this device's own past. */
  compact?(own: { entry: Entry; ops: Op[] }[]): Op[][]
  changed?(): void
}

export type Trouble =
  | { kind: 'forged'; path: string; why: string }
  /** The store keeps something back, or is late. `saidBy` lists the devices that mention it. */
  | { kind: 'hidden'; device: string; batch: number; saidBy: string[] }
  | { kind: 'locked'; path: string }
  /** An edit this version of the app cannot make sense of. It is kept, but not shown. */
  | { kind: 'unreadable'; device: string; batch: number; channel: string }
export type Report = { pulled: number; pushed: number; restored: number; trouble: Trouble[]; status: Status }
export type Status = 'member' | 'waiting' | 'removed'
export type DeviceInfo = { id: string; name: string; me: boolean; removed: boolean; batches: number }

type Member = { id: string; sign: Uint8Array; box: Uint8Array }
/** `proven`: its maker's signature has been checked. Any key may open files, only a proven one may seal them. */
type Key = { raw: Uint8Array; by: string; not: string[]; sig: string; proven: boolean; to: Set<string> }
type Head = { seq: number; hash: string }
/** One file's worth of history, and everything that has to be there before it may be shown. */
type Unit = { n: number; need: Vector; entries: Entry[]; whole: boolean }
type Options = { store: Store; disk: Disk; checkpointEvery?: number }

export class NoSuchSpace extends Error {
  override name = 'NoSuchSpace'
}

const OWNER = 'owner'
const SYSTEM = '~'
const PARALLEL = 24
/** Letters in a ticket: 16 for the id, 26 for the secret. */
const TICKET = 42
/** Unsynced edits are squeezed together when there are this many. */
const SQUASH = 2000

export class Space {
  readonly id: string
  readonly me: DeviceKeys
  #store: Store
  #disk: Disk
  #every: number
  #saving: Promise<void> = Promise.resolve()
  #running: Promise<Report> | null = null
  #next: Promise<Report> | null = null

  /** The secret that keeps handed-out keys safe even if X25519 falls. Null until this device has been let in. */
  #pair: Uint8Array | null = null
  /** Shown on this device's screen while it waits, and never sent. The owner uses it to pass on `pair`. */
  #once: Uint8Array | null = null

  /** Every file this device holds, by path inside the space. */
  #files = new Map<string, Uint8Array>()
  #confirmed = new Set<string>()
  /** Our own batches up to n, and our checkpoint c, have been seen in the store, not just listed there. */
  #sent = { n: 0, c: 0 }
  #sentSaved = this.#sent
  #members = new Map<string, Member>()
  #removed = new Set<string>()
  /** Which files of a removed device count, according to the owner and to the devices that had seen more. */
  #pins = new Map<string, Map<string, Pin>>()
  /** What this device has said about that itself, repeated in its checkpoints. */
  #vouched: Record<string, Pin> = {}
  /** Removed devices of which we hold exactly the files that count. */
  #settled = new Map<string, Pin>()
  /** Goes up whenever something changes how files must be read. */
  #news = 0
  /** For each device, the most it has shown to have seen of every other. */
  #views = new Map<string, Vector>()
  /** Membership files that remove someone. */
  #leaving = new Set<string>()
  #ownerBox: Uint8Array | null = null
  #keys = new Map<string, Key>()
  /** Wrapped copies this device has handed out, repeated in its checkpoints. */
  #handed: Record<string, KeyInfo> = {}
  #heads = new Map<string, Head>()
  /** What is shown: the largest part of what we hold in which nothing refers to something missing. */
  #shown: Vector = {}
  #parked = new Map<string, Unit[]>()
  #log = new Map<string, Map<number, Entry>>()
  /** Batches the store has skipped, as seen in this round's listing. */
  #gaps: Vector = {}
  /** Checkpoints of our own, made by a twin of this device, that we have looked at but do not hold. */
  #vetted = new Set<string>()
  /** Files that turned out not to be genuine, in this round. */
  #refused = new Set<string>()
  /** Removals this device has already repeated in a file of its own. */
  #told = new Set<string>()
  #unreadable = new Map<string, Trouble>()
  /** Stamped but not sealed into a file yet. */
  #unsent: Entry[] = []
  /** Edits since the last stamp. On disk they are a journal: saving an edit only ever adds, it never rewrites the others. */
  #pending: Record<string, unknown[]> = {}
  #journal: string[] = []
  /** Journal keys whose edits have been stamped. They go when the stamped entry is saved, not before. */
  #spent = new Set<string>()
  #nextKey = 0
  #squashAt = SQUASH
  #gathering: { batch: Map<string, Uint8Array | null>; pages: Map<string, string[]>; saved: Promise<void> } | null = null
  /** The journal page that takes the next edit. */
  #page: string | null = null
  #count = 0
  /** Files asked for before anyone needed them. */
  #coming = new Map<string, Promise<Uint8Array | null>>()
  /** Entries already shown have been rewritten, so the channels must be replayed. */
  #redraw = false
  #channels = new Map<string, Channel<any>>()
  #names = new Map<string, { name: string; rank: number }>()
  #listeners = new Set<() => void>()
  #onEdit: (() => void) | null = null

  private constructor(id: string, me: DeviceKeys, o: Options) {
    this.id = id
    this.me = me
    this.#store = o.store
    this.#disk = o.disk
    this.#every = o.checkpointEvery ?? 64
    this.#channels.set(SYSTEM, {
      apply: (op: { name: string }, from) => {
        const was = this.#names.get(from.dev)
        const late = rank(from.ctx)
        if (typeof op?.name !== 'string') throw new TypeError('this is not a name')
        if (!was || late >= was.rank) this.#names.set(from.dev, { name: op.name.slice(0, 80), rank: late })
      },
      reset: () => this.#names.clear(),
      coalesce: (ops) => ops.slice(-1),
      compact: (own) => own.map((o, i) => (i === own.length - 1 ? o.ops : [])),
    })
  }

  // ---------- ways in ----------

  /** Start a new space. Works offline. The recovery code is shown once and never stored. */
  static async create(o: Options & { name: string }): Promise<{ space: Space; recoveryCode: string }> {
    const recoveryCode = await newRecoveryCode()
    const owner = await ownerFrom(recoveryCode)
    const space = new Space(owner.space, await deviceFrom(random(32)), o)
    space.#pair = owner.pair
    await space.#addMember(await writeMember(owner, addOp(space.me)))
    await space.#begin(o.name)
    return { space, recoveryCode }
  }

  /** Enter a space with its recovery code. The code is used once, here, and forgotten. */
  static async join(o: Options & { name: string; recoveryCode: string }): Promise<Space> {
    const owner = await ownerFrom(o.recoveryCode)
    const listed = await o.store.list(`${owner.space}/`)
    if (!listed.some((p) => p.startsWith(`${owner.space}/m/`))) throw new NoSuchSpace('nothing in this storage belongs to that recovery code')
    const space = new Space(owner.space, await deviceFrom(random(32)), o)
    space.#pair = owner.pair
    await space.#addMember(await writeMember(owner, addOp(space.me)))
    await space.#begin(o.name)
    await space.#sync(owner.box, listed)
    return space
  }

  /** Ask to be let in. Someone with the recovery code types in, or scans, this device's `ticket`. */
  static async request(o: Options & { name: string; space: string }): Promise<Space> {
    const space = new Space(o.space, await deviceFrom(random(32)), o)
    space.#once = random(16)
    await space.#begin(o.name)
    const ask = utf8(JSON.stringify(addOp(space.me)))
    await o.store.create(`${o.space}/r/${space.me.id}`, ask).catch(ignoreExisting)
    return space
  }

  /** Continue where this device left off, or null if it has never been here. */
  static async open(o: Options): Promise<Space | null> {
    const saved = await o.disk.load()
    const me = saved.get('me')
    if (!me) return null
    const { space: id, seed, pair, once } = JSON.parse(text(me))
    const space = new Space(id, await deviceFrom(fromBase64(seed)), o)
    space.#pair = pair ? fromBase64(pair) : null
    space.#once = once ? fromBase64(once) : null
    for (const [k, v] of saved) if (k.startsWith('f/')) space.#files.set(k.slice(2), v)
    const keys = saved.get('keys')
    if (keys) for (const [kid, k] of Object.entries<any>(JSON.parse(text(keys)))) space.#keys.set(kid, { ...k, raw: fromBase64(k.raw), to: new Set(k.to) })
    for (const [path, bytes] of space.#files) if (path.startsWith('m/')) await space.#learnMember(bytes)
    const mine = [...space.#files.keys()].map(parsePath).filter((p) => !!p)
    mine.sort((a, b) => a.n - b.n || Number(a.checkpoint) - Number(b.checkpoint))
    const read = await parallel(mine.filter((at) => space.#members.has(at.dev) || space.#removed.has(at.dev)), async (at) => {
      const file = await readBatch(space.#files.get(batchPath(at.dev, at.n, at.checkpoint))!, id, at, null)
      return { at, file, got: await file.read(space.#keys.get(file.header.e)!.raw) }
    })
    for (const { at, file, got } of read) {
      space.#admit(at.dev, got.entries, { seq: at.n, hash: got.upto ?? file.hash }, got.seen)
      space.#noteVouches(at.dev, file)
      if (at.dev !== space.me.id) continue
      Object.assign(space.#handed, mergeKeys(space.#handed, file.header.k))
      Object.assign(space.#vouched, file.header.y)
      for (const m of file.header.m ?? []) space.#told.add(`m/${await hashOf(fromBase64(m))}`)
    }
    if (saved.has('sent')) space.#sent = space.#sentSaved = JSON.parse(text(saved.get('sent')!))
    const unsent = saved.get('unsent')
    if (unsent) space.#unsent = JSON.parse(text(unsent))
    for (const e of space.#unsent) space.#noteView(space.me.id, e.ctx)
    space.#settle()
    for (const k of [...saved.keys()].filter((k) => k.startsWith('p/')).sort()) {
      for (const [channel, op] of JSON.parse(text(saved.get(k)!))) {
        ;(space.#pending[channel] ??= []).push(op)
        space.#count++
      }
      space.#journal.push(k)
      space.#nextKey = Number(k.slice(2)) + 1
    }
    space.#replay()
    return space
  }

  async #begin(name: string) {
    const b = new Map<string, Uint8Array | null>([['me', this.#meBytes()]])
    for (const [p, bytes] of this.#files) b.set(`f/${p}`, bytes)
    await this.#save(b)
    await this.append(SYSTEM, { name })
  }

  #meBytes() {
    return utf8(JSON.stringify({ space: this.id, seed: toBase64(this.me.seed), ...(this.#pair && { pair: toBase64(this.#pair) }), ...(this.#once && { once: toBase64(this.#once) }) }))
  }

  /** What a waiting device shows on its screen: its id, and a secret for the owner's eyes only. */
  get ticket(): string | null {
    return this.#once && [this.me.id, toBase32(this.#once)].join('').toUpperCase().match(/.{1,6}/g)!.join('-')
  }

  async close() {
    await this.#running?.catch(() => {})
    await this.#saving
    await this.#disk.close?.()
  }

  // ---------- using it ----------

  /** Attach a kind of data. Everything already known is replayed into it. */
  attach<Op>(name: string, channel: Channel<Op>) {
    if (this.#channels.has(name)) throw new Error(`"${name}" is already attached`)
    this.#channels.set(name, channel)
    this.#replayInto(name, channel)
  }

  /** Record a local edit. Resolves once it is safe on this device's own disk. */
  append(channel: string, op: unknown): Promise<void> {
    ;(this.#pending[channel] ??= []).push(op)
    const g = this.#gather()
    this.#record(g.pages, channel, op)
    if (this.#count >= this.#squashAt) this.#squash(g)
    this.#onEdit?.()
    return g.saved
  }

  /** Edits made in quick succession share one page, and one trip to the disk. */
  #gather() {
    if (!this.#gathering) {
      const batch = new Map<string, Uint8Array | null>()
      const pages = new Map<string, string[]>()
      const saved = this.#saving.then(() => {
        this.#gathering = this.#page = null
        for (const [key, lines] of pages) batch.set(key, utf8(`[${lines.join(',')}]`))
        return this.#disk.save(batch)
      })
      this.#saving = saved.catch(() => {})
      this.#page = null
      this.#gathering = { batch, pages, saved }
    }
    return this.#gathering
  }

  #record(pages: Map<string, string[]>, channel: string, op: unknown) {
    if (!this.#page) {
      this.#page = `p/${String(this.#nextKey++).padStart(12, '0')}`
      this.#journal.push(this.#page)
      pages.set(this.#page, [])
    }
    pages.get(this.#page)!.push(JSON.stringify([channel, op]))
    this.#count++
  }

  /** Weeks offline: many small edits become fewer, on disk and in memory. */
  #squash({ batch, pages }: { batch: Map<string, Uint8Array | null>; pages: Map<string, string[]> }) {
    for (const k of this.#journal) {
      batch.set(k, null)
      pages.delete(k)
    }
    this.#closePages()
    for (const [name, list] of Object.entries(this.#pending)) {
      this.#pending[name] = this.#channels.get(name)?.coalesce?.(list) ?? list
      for (const op of this.#pending[name]) this.#record(pages, name, op)
    }
    this.#squashAt = Math.max(SQUASH, this.#count * 2)
  }

  #closePages() {
    this.#journal = []
    this.#page = null
    this.#count = 0
    this.#squashAt = SQUASH
  }

  onChange(fn: () => void) {
    this.#listeners.add(fn)
    return () => void this.#listeners.delete(fn)
  }

  get status(): Status {
    return this.#removed.has(this.me.id) ? 'removed' : this.#members.has(this.me.id) ? 'member' : 'waiting'
  }

  /** Edits this device has made that no store has confirmed yet. */
  get unsynced(): boolean {
    return this.#unsent.length > 0 || Object.values(this.#pending).some((p) => p.length) || [...this.#files.keys()].some((p) => p.startsWith(`d/${this.me.id}/`) && !this.#confirmed.has(p))
  }

  devices(): DeviceInfo[] {
    return [...this.#members.keys()].map((id) => ({ id, name: this.#names.get(id)?.name ?? '', me: id === this.me.id, removed: this.#removed.has(id), batches: this.#heads.get(id)?.seq ?? 0 }))
  }

  /** Two devices that show the same digits hold exactly the same history. */
  async fingerprint(): Promise<string> {
    const all = [...this.#heads].sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, h]) => `${d}:${h.seq}:${h.hash}`)
    const n = new DataView((await sha256(utf8(all.join('\n')))).buffer)
    return `${String(n.getUint32(0) % 1000).padStart(3, '0')} ${String(n.getUint32(4) % 1000).padStart(3, '0')} ${String(n.getUint32(8) % 1000).padStart(3, '0')}`
  }

  // ---------- the owner's two powers ----------

  /** Let a waiting device in, by the ticket on its screen. */
  async approve(recoveryCode: string, ticket: string): Promise<void> {
    const owner = await this.#owner(recoveryCode)
    const typed = ticket.toLowerCase().replace(/[^0-9a-z]/g, '').replace(/[il]/g, '1').replace(/o/g, '0')
    if (typed.length !== TICKET) throw new Error('that is not a whole ticket')
    const id = typed.slice(0, 16)
    const once = fromBase32(typed.slice(16))
    const ask = await this.#store.get(`${this.id}/r/${id}`)
    if (!ask) throw new Error('no device with that id has asked to join')
    const op = JSON.parse(text(ask)) as MemberOp & { t: 'add' }
    if ((await deviceIdOf(fromBase64(op.sk), fromBase64(op.bk))) !== id) throw new Forged('the storage swapped the keys of that device')
    const w = await wrap(fromBase64(op.bk), owner.pair, bound(this.id, 'pair', id), once)
    await this.#addMember(await writeMember(owner, { t: 'add', d: id, sk: op.sk, bk: op.bk, w }))
    await this.#sync(owner.box)
    await this.#store.remove(`${this.id}/r/${id}`)
  }

  /** Shut a device out. It cannot read anything written from now on, and nothing it writes is accepted. */
  async revoke(recoveryCode: string, device: string): Promise<void> {
    const owner = await this.#owner(recoveryCode)
    await this.#sync(owner.box) // the code opens everything, so nothing depends on keys the thief was meant to pass on
    if (!this.#members.has(device)) throw new Error('no such device')
    const c: Record<string, Pin> = {}
    for (const d of new Set([device, ...this.#removed])) c[d] = betterPin(this.#pin(d), await this.#pinFrom(d))
    await this.#addMember(await writeMember(owner, { t: 'remove', d: device, c }))
    for (const fn of this.#listeners) fn()
    await this.#sync(owner.box)
  }

  async #owner(code: string) {
    const owner = await ownerFrom(code)
    if (owner.space !== this.id) throw new NoSuchSpace('that recovery code belongs to a different space')
    return owner
  }

  // ---------- syncing ----------

  /** Make this device and the store hold the same files. Safe to call at any time, from anywhere. */
  sync(): Promise<Report> {
    return this.#sync()
  }

  #sync(ownerKey?: BoxKey, known?: string[]): Promise<Report> {
    if (!this.#running) {
      return (this.#running = this.#cycle(ownerKey, known).finally(() => {
        this.#running = null
        this.#coming.clear()
      }))
    }
    // one is already on its way and may be past the point of sending, so queue exactly one more
    return (this.#next ??= this.#running
      .catch(() => {})
      .then(() => {
        this.#next = null
        return this.#sync(ownerKey)
      }))
  }

  async #cycle(ownerKey?: BoxKey, known?: string[]): Promise<Report> {
    const report: Report = { pulled: 0, pushed: 0, restored: 0, trouble: [], status: 'waiting' }
    for (let round = 0; ; round++) {
      const listed = await this.#list(round ? undefined : known)
      report.trouble = []
      this.#gaps = {}
      this.#refused.clear()
      this.#fetchAhead(listed)
      await this.#pullMembers(listed, report)
      // what arrives can bring keys for files we could not open, tell of a removal, vouch for a removed device's work,
      // or turn out to be junk that stood in the way of the real thing: then look again
      for (let had = -1, i = 0; i < 8 && had !== this.#news; i++) {
        had = this.#news
        report.trouble = report.trouble.filter((t) => t.kind === 'forged' && t.path.startsWith('m/'))
        await this.#pullBatches(listed, report, ownerKey)
        await this.#conform(listed, report, ownerKey)
      }
      await this.#adopt(listed, report)
      if (this.status !== 'member') break
      // who is in and who is out never has to wait: these files carry no numbers
      const members = parallel([...this.#files.keys()].filter((p) => p.startsWith('m/') && !listed.has(p)), async (p) => {
        await this.#store.create(`${this.id}/${p}`, this.#files.get(p)!).catch(ignoreExisting)
        this.#confirmed.add(p)
        listed.add(p)
      })
      members.catch(() => {}) // whoever waits for it below will meet the error
      // Others have seen more of this device than it has itself: it was restored from an old backup.
      // Writing now would reuse numbers. Whoever holds the missing batches puts them back when they sync.
      await this.#findOwn(listed, report)
      if (this.#claims(this.me.id).batch > this.#head(this.me.id).seq || this.#parked.get(this.me.id)?.length) {
        await members
        break
      }
      await this.#sealUnsent()
      const [sent] = await together([this.#upload(listed, report), members] as const)
      if (sent === 'blocked') break
      if (sent === 'all') {
        if (this.#sinceCheckpoint() >= this.#every && !(await this.#checkpoint(listed, report))) break
        await this.#sweep(listed)
        break
      }
      // a twin of this device (a restored backup, a copied profile) took our number: renumber and go again
      if (round === 5) break
    }
    for (const dev of new Set([...Object.keys(this.#gaps), ...[...this.#views.values()].flatMap((v) => Object.keys(v))])) {
      const { batch, saidBy } = this.#claims(dev)
      if (batch > (this.#shown[dev] ?? 0) && batch <= this.#cut(dev) && !report.trouble.some((t) => t.kind === 'hidden' && t.device === dev)) report.trouble.push({ kind: 'hidden', device: dev, batch, saidBy })
    }
    for (const t of this.#unreadable.values()) if (t.kind === 'unreadable' && !this.#removed.has(t.device)) report.trouble.push(t)
    report.status = this.status
    return report
  }

  /**
   * How far a device must have got, going by what the others say they have seen
   * and by gaps in the listing. Worked out afresh each time, from devices that
   * are still in: what a removed one claimed no longer counts for anything.
   * Our own numbers are provisional until they are uploaded, so what we say
   * about ourselves proves nothing.
   */
  #claims(dev: string): { batch: number; saidBy: string[] } {
    let batch = this.#gaps[dev] ?? 0
    let saidBy: string[] = []
    for (const [who, view] of this.#views) {
      const n = view[dev] ?? 0
      if (!n || n < batch || this.#removed.has(who) || (who === dev && who === this.me.id)) continue
      saidBy = n > batch ? [who] : [...saidBy, who]
      batch = n
    }
    return { batch, saidBy }
  }

  /** Does the store hold files of ours that are newer than what we know? A name in a listing proves nothing, so look for our signature. */
  async #findOwn(listed: Set<string>, report: Report) {
    const newer = [...listed].map(parsePath).filter((at) => at?.dev === this.me.id && (at.n > this.#head(this.me.id).seq || (at.checkpoint && !this.#files.has(batchPath(at.dev, at.n, true)) && !this.#vetted.has(batchPath(at.dev, at.n, true))))) as { dev: string; n: number; checkpoint: boolean }[]
    await parallel(newer, async (at) => {
      const path = batchPath(at.dev, at.n, at.checkpoint)
      // look twice, because taking a damaged download for junk here would mean using a number again
      for (let i = 0; i < 2; i++) {
        const bytes = await this.#store.get(`${this.id}/${path}`)
        if (!bytes) return
        try {
          await readBatch(bytes, this.id, at, this.me.sign.pub)
          if (at.checkpoint && at.n <= this.#head(at.dev).seq) this.#vetted.add(path)
          else this.#gaps[this.me.id] = Math.max(this.#gaps[this.me.id] ?? 0, at.n)
          return
        } catch (e) {
          if (!(e instanceof Forged)) throw e
          if (i) report.trouble.push({ kind: 'forged', path, why: e.message })
        }
      }
    })
  }

  async #list(known?: string[]) {
    const listed = new Set<string>()
    for (const p of known ?? (await this.#store.list(`${this.id}/`))) listed.add(p.slice(this.id.length + 1))
    for (const p of listed) {
      if (!this.#files.has(p)) continue
      const at = parsePath(p)
      if (at?.dev !== this.me.id || (at.checkpoint ? at.n === this.#sent.c : at.n <= this.#sent.n)) this.#confirmed.add(p)
    }
    return listed
  }

  /** For each device, how far a checkpoint in the store reaches that we have read ourselves. Names of files we have not read count for nothing. */
  #reach(listed: Set<string>) {
    const upto = new Map<string, number>()
    for (const p of listed) {
      const at = parsePath(p)
      if (at?.checkpoint && (this.#vetted.has(p) || (at.dev === this.me.id ? this.#confirmed : this.#files).has(p))) upto.set(at.dev, Math.max(upto.get(at.dev) ?? 0, at.n))
    }
    return upto
  }

  /**
   * Someone has rewritten their past as one file. We know that past, so check
   * the file against it, then keep it instead of the many small ones. If it
   * tells another story we keep, and put back, what we had.
   */
  async #adopt(listed: Set<string>, report: Report) {
    const latest = new Map<string, number>()
    for (const p of listed) {
      const at = parsePath(p)
      if (at?.checkpoint && at.dev !== this.me.id && this.#members.has(at.dev) && !this.#removed.has(at.dev) && at.n <= (this.#shown[at.dev] ?? 0) && !this.#refused.has(p)) latest.set(at.dev, Math.max(latest.get(at.dev) ?? 0, at.n))
    }
    const batch = new Map<string, Uint8Array | null>()
    await parallel([...latest].filter(([dev, n]) => !this.#files.has(batchPath(dev, n, true)) && this.#files.has(batchPath(dev, n))), async ([dev, n]) => {
      const path = batchPath(dev, n, true)
      const bytes = await this.#get(path)
      if (!bytes) return
      try {
        const file = await readBatch(bytes, this.id, { dev, n, checkpoint: true }, this.#members.get(dev)!.sign)
        const key = this.#keys.get(file.header.e)
        if (!key) return
        const got = await file.read(key.raw)
        const log = this.#logOf(dev)
        const honest = got.upto === (await hashOf(this.#files.get(batchPath(dev, n))!)) && got.entries.every((e) => sameVector(e.ctx, log.get(e.seq)?.ctx)) && Object.entries(got.seen!).every(([d, m]) => Math.min(m, this.#cut(d)) <= (this.#shown[d] ?? 0))
        if (!honest) throw new Forged('it does not match what this device had written before')
        for (const old of this.#covered(dev, n)) batch.set(`f/${old}`, null)
        this.#files.set(path, bytes)
        this.#confirmed.add(path)
        batch.set(`f/${path}`, bytes)
        for (const seq of [...log.keys()]) if (seq <= n) log.delete(seq)
        for (const e of got.entries) log.set(e.seq, e)
        this.#noteView(dev, got.seen!)
      } catch (e) {
        if (!(e instanceof Forged)) throw e
        report.trouble.push({ kind: 'forged', path, why: e.message })
      }
    })
    if (!batch.size) return
    this.#replay()
    await this.#save(batch)
  }

  /** This file is in the store, seen with our own eyes. How far our own files have got is kept across restarts, so that they are not checked again. */
  #confirm(path: string) {
    this.#confirmed.add(path)
    if (!path.startsWith(`d/${this.me.id}/`)) return
    const at = parsePath(path)!
    const { n, c } = this.#sent
    if (at.checkpoint ? at.n > c : at.n > n) this.#sent = at.checkpoint ? { n, c: at.n } : { n: at.n, c }
  }

  #saveSent() {
    if (this.#sent === this.#sentSaved) return
    this.#sentSaved = this.#sent
    void this.#save(new Map([['sent', utf8(JSON.stringify(this.#sent))]])).catch(() => {}) // if this is lost, they are checked once more
  }

  /**
   * New devices in the list: which of their batches count is only known once
   * their membership has been read. Rather than wait for that, ask for
   * everything at once and sort it out on arrival. Nothing is trusted earlier.
   */
  #fetchAhead(listed: Set<string>) {
    const members = [...listed].filter((p) => p.startsWith('m/') && !this.#files.has(p))
    if (!members.length) return
    const paths = [...members, ...this.#wanted(listed, true).map((at) => batchPath(at.dev, at.n, at.checkpoint))]
    const settle = new Map<string, { yes: (b: Uint8Array | null) => void; no: (e: unknown) => void }>()
    for (const p of paths) {
      const coming = new Promise<Uint8Array | null>((yes, no) => settle.set(p, { yes, no }))
      coming.catch(() => {}) // whoever needs the file will meet the error
      this.#coming.set(p, coming)
    }
    void parallel(paths, (p) => this.#store.get(`${this.id}/${p}`).then(settle.get(p)!.yes, settle.get(p)!.no))
  }

  #get(path: string) {
    const coming = this.#coming.get(path)
    this.#coming.delete(path)
    return coming ?? this.#store.get(`${this.id}/${path}`)
  }

  async #pullMembers(listed: Set<string>, report: Report) {
    const fresh = [...listed].filter((p) => p.startsWith('m/') && !this.#files.has(p))
    const got = await parallel(fresh, async (p) => [p, await this.#get(p)] as const)
    for (const [path, bytes] of got) {
      if (!bytes) continue
      try {
        // the name of a membership file is its hash, so the store cannot answer with another one
        if (`m/${await hashOf(bytes)}` !== path) throw new Forged('it is not the file it claims to be')
        await this.#addMember({ path, bytes })
        this.#confirmed.add(path)
      } catch (e) {
        if (!(e instanceof Forged)) throw e
        report.trouble.push({ kind: 'forged', path, why: e.message })
      }
    }
  }

  /** Which files are new to us. With `anyone`, also those of devices we have not been introduced to yet. */
  #wanted(listed: Set<string>, anyone = false) {
    const offered = new Map<string, { batches: Set<number>; checkpoint: number }>()
    for (const p of listed) {
      const at = parsePath(p)
      if (!at || !(anyone || this.#members.has(at.dev)) || (this.#removed.has(at.dev) && (at.n > this.#cut(at.dev) || this.#cut(at.dev) === this.#pin(at.dev).n)) || (at.checkpoint && this.#refused.has(p))) continue
      const o = offered.get(at.dev) ?? { batches: new Set(), checkpoint: 0 }
      if (at.checkpoint) o.checkpoint = Math.max(o.checkpoint, at.n)
      else o.batches.add(at.n)
      offered.set(at.dev, o)
    }

    const want: { dev: string; n: number; checkpoint: boolean }[] = []
    for (const [dev, o] of offered) {
      let from = this.#head(dev).seq
      let single = 0
      for (const n of o.batches) if (n > from && n <= o.checkpoint) single++
      if (o.checkpoint > from + single) {
        want.push({ dev, n: o.checkpoint, checkpoint: true })
        from = o.checkpoint
      }
      while (o.batches.has(++from)) want.push({ dev, n: from, checkpoint: false })
      if (anyone || dev === this.me.id) continue
      let last = 0
      for (const n of o.batches) if (n > from) last = Math.max(last, n)
      if (last) this.#gaps[dev] = last
    }
    return want
  }

  async #pullBatches(listed: Set<string>, report: Report, ownerKey?: BoxKey) {
    // 1. work out which files are new
    const want = this.#wanted(listed)
    if (!want.length) return

    // 2. fetch them, check who signed them, and collect the keys they carry
    const broken = new Set<string>()
    const files = await parallel(want, async (at) => {
      const path = batchPath(at.dev, at.n, at.checkpoint)
      const bytes = await this.#get(path)
      if (!bytes) return null
      try {
        const file = await readBatch(bytes, this.id, at, this.#members.get(at.dev)!.sign)
        await this.#learnKeys(file, ownerKey)
        return { at, path, bytes, file }
      } catch (e) {
        if (!(e instanceof Forged)) throw e
        report.trouble.push({ kind: 'forged', path, why: e.message })
        this.#refused.add(path)
        this.#news++
        return null
      }
    })
    for (const f of files) if (f) this.#noteVouches(f.at.dev, f.file)

    // Someone who was removed changes how everything else must be read, so that comes first. The caller looks again.
    if (await this.#hear(files.flatMap((f) => f?.file.header.m ?? []))) return

    // 3. open them all, then follow each device's chain
    const opened = await parallel(files, async (f) => {
      const key = f && this.#keys.get(f.file.header.e)
      return key ? f.file.read(key.raw).catch((e) => (e instanceof Forged ? e : new Forged('it does not open with its key'))) : null
    })
    const accepted: { at: (typeof want)[number]; path: string; bytes: Uint8Array; entries: Entry[]; head: Head; seen?: Vector; keys?: Record<string, KeyInfo> }[] = []
    const heads = new Map<string, Head>()
    for (let i = 0; i < want.length; i++) {
      const { dev } = want[i]
      const f = files[i]
      if (broken.has(dev)) continue
      const head = heads.get(dev) ?? this.#head(dev)
      if (f && !f.at.checkpoint && head.hash !== f.file.header.p) {
        report.trouble.push({ kind: 'forged', path: f.path, why: 'it does not follow the batch before it' })
        broken.add(dev)
        continue
      }
      const got = opened[i]
      if (f && !got) report.trouble.push({ kind: 'locked', path: f.path })
      if (!f || !got) {
        broken.add(dev) // later batches of this device must wait for this one
        continue
      }
      if (got instanceof Forged) {
        report.trouble.push({ kind: 'forged', path: f.path, why: got.message })
        broken.add(dev)
        continue
      }
      const next = { seq: f.at.n, hash: got.upto ?? f.file.hash }
      heads.set(dev, next)
      accepted.push({ at: f.at, path: f.path, bytes: f.bytes, entries: got.entries, head: next, seen: got.seen, keys: f.file.header.k })
    }
    if (!accepted.length) return

    // 4. take them in. From here to the end nothing waits, so no edit can slip in between:
    //    whatever the user typed until now is stamped as made without having seen these.
    this.#stamp()
    const batch = this.#unsentBatch()
    const twin = accepted.some((a) => a.at.dev === this.me.id)
    if (twin) this.#mergeUnsent(accepted.filter((a) => a.at.dev === this.me.id).at(-1)!.head.seq)
    for (const a of accepted) {
      this.#admit(a.at.dev, a.entries, a.head, a.seen)
      if (a.at.dev === this.me.id) this.#handed = mergeKeys(this.#handed, a.keys)
      this.#files.set(a.path, a.bytes)
      this.#confirm(a.path)
      batch.set(`f/${a.path}`, a.bytes)
    }
    const fresh = this.#settle()
    this.#tidy(batch)
    report.pulled += fresh.length
    if (twin || this.#redraw) batch.set('unsent', utf8(JSON.stringify(this.#unsent)))
    if (twin) this.#redraw = true
    this.#present(fresh)
    batch.set('keys', this.#keysBytes())
    await this.#save(batch)
  }

  /** Removals travel inside other devices' files too. A store that hides one has to hide those files as well, and that is noticed. */
  async #hear(removals: string[]): Promise<boolean> {
    let news = false
    for (const m of new Set(removals)) {
      try {
        const bytes = fromBase64(m)
        const path = `m/${await hashOf(bytes)}`
        if (this.#files.has(path) || (await readMember(bytes, this.id)).op.t !== 'remove') continue
        await this.#addMember({ path, bytes })
        news = true
      } catch (e) {
        if (!(e instanceof Forged || e instanceof DOMException)) throw e // a thief may write anything here
      }
    }
    return news
  }

  /** Let go of files that a checkpoint replaces, but only once that checkpoint is on screen. */
  #tidy(batch: Map<string, Uint8Array | null>) {
    for (const p of [...this.#files.keys()]) {
      const at = parsePath(p)
      if (at?.checkpoint && at.n <= (this.#shown[at.dev] ?? 0) && !this.#parked.get(at.dev)?.some((u) => u.whole && u.n === at.n)) for (const old of this.#covered(at.dev, at.n)) batch.set(`f/${old}`, null)
    }
  }

  /** Files of `dev` that a checkpoint at `n` makes unnecessary. Dropped here and returned. */
  #covered(dev: string, n: number) {
    const gone: string[] = []
    for (const p of this.#files.keys()) {
      const at = parsePath(p)
      if (at && at.dev === dev && (at.n < n || (at.n === n && !at.checkpoint))) gone.push(p)
    }
    for (const p of gone) this.#files.delete(p)
    return gone
  }

  /**
   * Create whatever the store lacks: new batches, and anything it has lost.
   * 'twin' if a twin of this device had taken our number. 'blocked' if there is
   * junk under our name: `audit` clears that away.
   */
  async #upload(listed: Set<string>, report: Report): Promise<'all' | 'twin' | 'blocked'> {
    const checkpoints = this.#reach(listed)
    const missing = [...this.#files.keys()].filter((p) => {
      const at = parsePath(p)
      if (!at || (listed.has(p) && (at.dev !== this.me.id || this.#confirmed.has(p)))) return false
      if (this.#removed.has(at.dev)) return batchName(at.n, at.checkpoint) in this.#pin(at.dev).f || (at.n > this.#pin(at.dev).n && at.n <= this.#cut(at.dev))
      if (at.n > (checkpoints.get(at.dev) ?? 0)) return true
      this.#confirmed.add(p) // a checkpoint in the store says the same
      return false
    })
    const put = async (path: string) => {
      const mine = path.startsWith(`d/${this.me.id}/`) && !this.#confirmed.has(path)
      const { how, made } = await this.#place(path, report)
      if (how !== 'all') return how
      if (made) report[mine ? 'pushed' : 'restored']++
      this.#confirm(path)
      listed.add(path)
      return how
    }
    // our own batches go in order, so nothing ever leaves a hole in them. The rest can go at the same time.
    const own = missing.filter((p) => p.startsWith(`d/${this.me.id}/`)).sort((a, b) => Number(parsePath(a)!.checkpoint) - Number(parsePath(b)!.checkpoint) || (a < b ? -1 : 1))
    const mine = async () => {
      for (const path of own) {
        const how = await put(path)
        if (how !== 'all') return { how, path }
      }
      return null
    }
    const [stop] = await together([mine(), parallel(missing.filter((p) => !p.startsWith(`d/${this.me.id}/`)), put)] as const)
    if (stop?.how === 'twin') await this.#yieldTo(parsePath(stop.path)!.n)
    else this.#saveSent()
    return stop?.how ?? 'all'
  }

  /** Create one file. If something is there already, and it should be ours, make sure that it is: a name proves nothing. */
  async #place(path: string, report: Report): Promise<{ how: 'all' | 'twin' | 'blocked'; made?: true }> {
    const bytes = this.#files.get(path)!
    try {
      await this.#store.create(`${this.id}/${path}`, bytes)
      return { how: 'all', made: true }
    } catch (e) {
      if (!(e instanceof AlreadyExists)) throw e
    }
    const at = parsePath(path)
    if (at?.dev !== this.me.id) return { how: 'all' }
    const there = await this.#store.get(`${this.id}/${path}`)
    if (!there) return { how: 'blocked' }
    if (same(there, bytes)) return { how: 'all' } // our own retry
    try {
      await readBatch(there, this.id, at, this.me.sign.pub)
    } catch (e) {
      if (!(e instanceof Forged)) throw e
      report.trouble.push({ kind: 'forged', path, why: e.message })
      return { how: 'blocked' }
    }
    return { how: at.checkpoint ? 'all' : 'twin' }
  }

  /** Delete our own batches once a checkpoint that covers them is safely in the store. */
  async #sweep(listed: Set<string>) {
    const own = [...listed].map((path) => ({ path, at: parsePath(path) })).filter((x) => x.at?.dev === this.me.id)
    const upto = this.#reach(listed).get(this.me.id) ?? 0
    const old = own.filter(({ at }) => at!.n < upto || (at!.n === upto && !at!.checkpoint))
    await parallel(old, async ({ path }) => {
      await this.#store.remove(`${this.id}/${path}`)
      this.#confirmed.delete(path)
    })
  }

  // ---------- stamping, sealing, checkpoints ----------

  /** Turn edits so far into one entry that remembers exactly what this device had seen. Never waits. */
  #stamp() {
    const ops: Record<string, unknown[]> = {}
    for (const [name, list] of Object.entries(this.#pending)) if (list.length) ops[name] = this.#channels.get(name)?.coalesce?.(list) ?? list
    if (!Object.keys(ops).length) return
    const ctx = this.#vector()
    const entry: Entry = { dev: this.me.id, seq: this.#nextSeq(), ctx, ops }
    this.#pending = {}
    for (const k of this.#journal) this.#spent.add(k)
    this.#closePages() // an edit made from here on must not land on a page that is about to go
    for (const name of Object.keys(ops)) this.#channels.get(name)?.settle?.()
    this.#unsent.push(entry)
    this.#noteView(this.me.id, ctx)
    this.#apply(entry, new Set())
    if (this.#parked.get(this.me.id)?.length) this.#mergeUnsent(this.#head(this.me.id).seq)
  }

  #nextSeq() {
    return (this.#unsent.at(-1)?.seq ?? this.#head(this.me.id).seq) + 1
  }

  async #sealUnsent() {
    this.#stamp()
    const key = await this.#currentKey()
    const k = await this.#keysToHand(key)
    const vouch = await this.#vouch()
    if (!this.#unsent.length) {
      if (!Object.keys(k).length && !vouch) return
      const ctx = this.#vector()
      this.#unsent.push({ dev: this.me.id, seq: this.#nextSeq(), ctx, ops: {} })
    }
    const sending = [...this.#unsent]
    const batch = new Map<string, Uint8Array | null>()
    let hand: Record<string, KeyInfo> | undefined = Object.keys(k).length ? k : undefined
    const tell = this.#removals().filter((p) => !this.#told.has(p))
    let y = vouch
    let m: string[] | undefined = tell.length ? tell.map((p) => toBase64(this.#files.get(p)!)) : undefined
    for (const e of sending) {
      const bytes = await writeBatch(this.me.sign, { s: this.id, d: this.me.id, n: e.seq, p: this.#head(this.me.id).hash, e: key, ...(hand && { k: hand }), ...(m && { m }), ...(y && { y }) }, this.#keys.get(key)!.raw, { c: e.ctx, o: e.ops })
      hand = m = y = undefined
      for (const p of tell) this.#told.add(p)
      const path = batchPath(this.me.id, e.seq)
      this.#files.set(path, bytes)
      batch.set(`f/${path}`, bytes)
      const hash = await hashOf(bytes)
      this.#admit(this.me.id, [e], { seq: e.seq, hash })
      this.#present(this.#settle().filter((x) => x !== e)) // ours is on screen already
    }
    this.#handed = mergeKeys(this.#handed, k)
    this.#unsent = this.#unsent.filter((e) => !sending.includes(e))
    for (const [n, v] of this.#unsentBatch()) batch.set(n, v)
    batch.set('keys', this.#keysBytes())
    // saved before it is uploaded: after a crash the very same bytes are sent again, which is harmless
    await this.#save(batch)
  }

  #removals() {
    return [...this.#files.keys()].filter((p) => p.startsWith('m/') && this.#leaving.has(p))
  }

  #sinceCheckpoint() {
    let n = 0
    for (const p of this.#files.keys()) {
      const at = parsePath(p)
      if (at && at.dev === this.me.id && !at.checkpoint) n++
    }
    return n
  }

  /** Rewrite our own past as one file that holds only what is still alive. Runs only when all of it is uploaded. */
  async #checkpoint(listed: Set<string>, report: Report): Promise<boolean> {
    const me = this.me.id
    const head = this.#head(me)
    if ((this.#shown[me] ?? 0) < head.seq) return true // not everything of ours is on screen, so we cannot tell what is still alive
    const own = [...this.#logOf(me).values()].filter((e) => e.seq <= head.seq).sort((a, b) => a.seq - b.seq)
    // what we drop, we drop because of edits seen by now, so the checkpoint vouches for those
    const seen = { ...this.#vector(), [me]: head.seq }
    const kept = own.map((e) => ({ ...e, ops: {} as Record<string, unknown[]> }))
    for (const name of new Set(own.flatMap((e) => Object.keys(e.ops)))) {
      const channel = this.#channels.get(name)
      const list = own.map((entry) => ({ entry, ops: entry.ops[name] ?? [] }))
      const small = channel?.compact ? channel.compact(list) : list.map((l) => l.ops)
      small.forEach((ops, i) => ops.length && (kept[i].ops[name] = ops))
    }
    // the last entry always stays: it carries what this device had seen
    const entries = kept.filter((e, i) => i === kept.length - 1 || Object.keys(e.ops).length)
    const key = await this.#currentKey()
    const bytes = await writeBatch(this.me.sign, { s: this.id, d: me, n: head.seq, p: '', e: key, c: 1, k: this.#handed, m: this.#removals().map((p) => toBase64(this.#files.get(p)!)), y: this.#vouched }, this.#keys.get(key)!.raw, {
      u: head.hash,
      v: seen,
      g: entries.map((e) => ({ n: e.seq, c: e.ctx, o: e.ops })),
    })
    const path = batchPath(me, head.seq, true)
    const batch = new Map<string, Uint8Array | null>([[`f/${path}`, bytes]])
    this.#files.set(path, bytes)
    for (const old of this.#covered(me, head.seq)) batch.set(`f/${old}`, null)
    const log = this.#logOf(me)
    for (const seq of [...log.keys()]) if (seq <= head.seq) log.delete(seq)
    for (const e of entries) log.set(e.seq, e)
    this.#noteView(me, seen)
    await this.#save(batch)
    if ((await this.#place(path, report)).how !== 'all') return false
    this.#confirm(path)
    listed.add(path)
    return true
  }

  /** A twin already used batch number `n`. Take ours back and let the next round renumber it. */
  async #yieldTo(n: number) {
    const batch = new Map<string, Uint8Array | null>()
    const at = { dev: this.me.id, n, checkpoint: false }
    const before = (await readBatch(this.#files.get(batchPath(this.me.id, n))!, this.id, at, this.me.sign.pub)).header.p
    const log = this.#logOf(this.me.id)
    const mine = [...log.values()].filter((e) => e.seq >= n).sort((a, b) => a.seq - b.seq)
    for (const e of mine) {
      const path = batchPath(this.me.id, e.seq)
      const own = await readBatch(this.#files.get(path)!, this.id, { dev: this.me.id, n: e.seq, checkpoint: false }, this.me.sign.pub)
      // the keys it carried were never delivered, so they have to be handed out again
      for (const [id, k] of Object.entries(own.header.k ?? {})) for (const who of Object.keys(k.to)) {
        this.#keys.get(id)?.to.delete(who)
        delete this.#handed[id]?.to[who]
      }
      for (const d of Object.keys(own.header.y ?? {})) {
        this.#pins.get(d)?.delete(this.me.id)
        delete this.#vouched[d]
      }
      for (const m of own.header.m ?? []) this.#told.delete(`m/${await hashOf(fromBase64(m))}`)
      this.#files.delete(path)
      log.delete(e.seq)
      batch.set(`f/${path}`, null)
    }
    this.#heads.set(this.me.id, { seq: n - 1, hash: before })
    this.#shown[this.me.id] = Math.min(this.#shown[this.me.id] ?? 0, n - 1)
    this.#sent = { ...this.#sent, n: Math.min(this.#sent.n, n - 1) }
    this.#unsent = [...mine, ...this.#unsent]
    batch.set('unsent', utf8(JSON.stringify(this.#unsent)))
    await this.#save(batch)
  }

  /** After a twin's batches up to `last`: ours becomes one entry, made without having seen the twin's. */
  #mergeUnsent(last: number) {
    if (!this.#unsent.length) return
    const [first] = this.#unsent
    const ops: Record<string, unknown[]> = {}
    for (const e of this.#unsent) for (const [name, list] of Object.entries(e.ops)) (ops[name] ??= []).push(...list)
    for (const name of Object.keys(ops)) ops[name] = this.#channels.get(name)?.coalesce?.(ops[name]) ?? ops[name]
    this.#redraw = true
    this.#unsent = [{ ...first, seq: last + 1, ops }]
  }

  // ---------- keys ----------

  /**
   * The key new batches are sealed with: any key that every removed device was
   * kept out of, made by a device that is still in, which signed for that.
   * Without the signature, a thief could plant a key in someone else's name
   * before being removed, and read on. If there is no such key, make one. No
   * device has to be in charge, so removing two devices from two places at once
   * still ends well.
   */
  async #currentKey(): Promise<string> {
    const out = [...this.#removed]
    const fit = [...this.#keys].filter(([, k]) => !this.#removed.has(k.by) && out.every((d) => k.not.includes(d))).sort(([a, x], [b, y]) => y.not.length - x.not.length || (a < b ? -1 : 1))
    for (const [id, k] of fit) if ((k.proven ||= await this.#proves(id, k))) return id
    const raw = random(32)
    const id = await keyIdOf(raw)
    this.#keys.set(id, { raw, by: this.me.id, not: out, sig: await signKeyInfo(this.me.sign, this.id, id, out), proven: true, to: new Set() })
    return id
  }

  async #proves(id: string, k: Omit<KeyInfo, 'to'>) {
    const maker = this.#members.get(k.by)
    return !!maker && isMadeBy(maker.sign, this.id, id, k)
  }

  /**
   * Wrap every key for everyone who should have it and, as far as we know, does
   * not. The key we are about to use also goes to ourselves and to the owner in
   * a file of our own, whoever else may have handed it out: so each device's
   * folder can be opened without relying on anyone else's.
   */
  async #keysToHand(using: string): Promise<Record<string, KeyInfo>> {
    const people: [string, Uint8Array][] = [...this.#members.values()].filter((m) => !this.#removed.has(m.id)).map((m) => [m.id, m.box])
    if (this.#ownerBox) people.push([OWNER, this.#ownerBox])
    const out: Record<string, KeyInfo> = {}
    for (const [id, k] of this.#keys) {
      for (const [who, box] of people) {
        const ours = id === using && (who === this.me.id || who === OWNER)
        if ((ours ? this.#handed[id]?.to[who] : k.to.has(who)) || k.not.includes(who)) continue
        out[id] ??= { by: k.by, not: k.not, sig: k.sig, to: {} }
        out[id].to[who] = await wrap(box, k.raw, bound(this.id, id, who), this.#pair!)
        k.to.add(who)
      }
    }
    return out
  }

  async #learnKeys(file: Sealed, ownerKey?: BoxKey) {
    const pair = this.#pair
    if (!pair) return
    for (const [id, info] of Object.entries(file.header.k ?? {})) {
      let k = this.#keys.get(id)
      if (!k) {
        const mine = info.to[this.me.id]
        const owners = ownerKey && info.to[OWNER]
        if (!mine && !owners) continue
        const raw = await (mine ? unwrap(this.me.box, mine, bound(this.id, id, this.me.id), pair) : unwrap(ownerKey!, owners!, bound(this.id, id, OWNER), pair)).catch(() => null)
        if (!raw || (await keyIdOf(raw)) !== id) continue // the name of a key is its hash, so a wrong one is noticed
        // another file may have taught us the same key while we waited
        k = this.#keys.get(id) ?? { raw, by: info.by, not: info.not, sig: info.sig, proven: false, to: new Set() }
        this.#keys.set(id, k)
        this.#news++
      }
      // a liar may have told us about this key first: the version its maker signed replaces any other
      if (!k.proven && (await this.#proves(id, info))) Object.assign(k, { by: info.by, not: info.not, sig: info.sig, proven: true })
      // a device that was thrown out may have claimed deliveries it never made
      if (!this.#removed.has(file.header.d)) for (const who of Object.keys(info.to)) k.to.add(who)
    }
  }

  #keysBytes() {
    return utf8(JSON.stringify(Object.fromEntries([...this.#keys].map(([id, k]) => [id, { raw: toBase64(k.raw), by: k.by, not: k.not, sig: k.sig, proven: k.proven, to: [...k.to] }]))))
  }

  // ---------- members ----------

  async #addMember(m: { path: string; bytes: Uint8Array }) {
    const waiting = !this.#pair
    const t = await this.#learnMember(m.bytes)
    this.#files.set(m.path, m.bytes)
    const batch = new Map<string, Uint8Array | null>([[`f/${m.path}`, m.bytes]])
    if (waiting && this.#pair) batch.set('me', this.#meBytes()) // this file let us in
    if (t === 'remove') {
      // files of a removed device may disappear, and with them the keys it had handed out: only count our own deliveries
      for (const [id, k] of this.#keys) k.to = new Set(Object.keys(this.#handed[id]?.to ?? {}))
      batch.set('keys', this.#keysBytes())
      this.#news++
    }
    await this.#save(batch)
    return t
  }

  async #learnMember(bytes: Uint8Array) {
    const { op, ownerBox } = await readMember(bytes, this.id)
    this.#ownerBox = ownerBox
    if (op.t === 'add') {
      this.#members.set(op.d, { id: op.d, sign: fromBase64(op.sk), box: fromBase64(op.bk) })
      if (op.d === this.me.id && op.w && this.#once) {
        this.#pair = await unwrap(this.me.box, op.w, bound(this.id, 'pair', op.d), this.#once).catch(() => this.#pair)
        if (this.#pair) this.#once = null
      }
    } else {
      this.#leaving.add(`m/${await hashOf(bytes)}`)
      for (const [d, pin] of Object.entries(op.c)) {
        this.#removed.add(d)
        this.#notePin(d, OWNER, pin)
      }
    }
    return op.t
  }

  // ---------- what a removed device leaves behind ----------

  /**
   * Which files of a removed device count. The owner signs a list when removing
   * it. A device that had already seen more, and may have built on it, signs a
   * longer one. The longest wins, every device picks the same, and because the
   * list names each file by its hash, nothing the removed device says or signs
   * later makes any difference.
   */
  #pin(dev: string): Pin {
    let best: Pin = { n: 0, f: {} }
    for (const [who, pin] of this.#pins.get(dev) ?? []) if (!this.#removed.has(who)) best = betterPin(pin, best)
    return best
  }

  #notePin(dev: string, who: string, pin: Pin) {
    const all = this.#pins.get(dev) ?? new Map<string, Pin>()
    const was = all.get(who)
    all.set(who, was ? betterPin(was, pin) : pin)
    this.#pins.set(dev, all)
    if (all.get(who) !== was) this.#news++
  }

  #noteVouches(who: string, file: Sealed) {
    for (const [dev, pin] of Object.entries(file.header.y ?? {})) this.#notePin(dev, who, pin)
  }

  /** The list this device would sign: what it holds of `dev` and has on screen. */
  async #pinFrom(dev: string): Promise<Pin> {
    const n = this.#shown[dev] ?? 0
    const held = [...this.#files.keys()].map(parsePath).filter((at) => at?.dev === dev && at.n <= n) as { dev: string; n: number; checkpoint: boolean }[]
    const from = Math.max(0, ...held.map((at) => (at.checkpoint ? at.n : 0)))
    const f: Record<string, string> = {}
    for (const at of held) if (at.n > from || (at.n === from && at.checkpoint)) f[batchName(at.n, at.checkpoint)] = await hashOf(this.#files.get(batchPath(dev, at.n, at.checkpoint))!)
    return { n, f }
  }

  /** Say so if we had seen more of a removed device than anyone has put on record. */
  async #vouch(): Promise<Record<string, Pin> | undefined> {
    const y: Record<string, Pin> = {}
    for (const dev of this.#removed) {
      if ((this.#shown[dev] ?? 0) <= this.#pin(dev).n) continue
      this.#vouched[dev] = y[dev] = await this.#pinFrom(dev)
      this.#notePin(dev, this.me.id, y[dev])
    }
    return Object.keys(y).length ? y : undefined
  }

  /** Hold exactly those files of every removed device that count: fetch the missing ones, then change over in one go. */
  async #conform(listed: Set<string>, report: Report, ownerKey?: BoxKey) {
    const ready = new Map<string, { pin: Pin; files: { path: string; bytes: Uint8Array }[]; units: { entries: Entry[]; head: Head; seen?: Vector }[] }>()
    for (const dev of this.#removed) {
      const pin = this.#pin(dev)
      if (dev === this.me.id || this.#settled.get(dev) === pin || this.#ahead(dev)) continue
      let same = true
      const files = await parallel(Object.keys(pin.f).sort(), async (name) => {
        const path = `d/${dev}/${name}`
        const mine = this.#files.get(path)
        if (mine && (await hashOf(mine)) === pin.f[name]) return { path, bytes: mine }
        same = false
        const bytes = listed.has(path) ? await this.#get(path) : null
        if (bytes && (await hashOf(bytes)) === pin.f[name]) return { path, bytes }
        if (bytes) report.trouble.push({ kind: 'forged', path, why: 'it is not the one that counts' })
        return null
      })
      if (same && files.length === this.#filesOf(dev).length) {
        this.#settled.set(dev, pin)
        continue
      }
      const units = []
      for (const f of files) {
        const at = f && parsePath(f.path)!
        const file = f && (await readBatch(f.bytes, this.id, at!, null))
        if (file) await this.#learnKeys(file, ownerKey)
        const key = file && this.#keys.get(file.header.e)
        if (!key) break
        const got = await file.read(key.raw)
        units.push({ entries: got.entries, seen: got.seen, head: { seq: at!.n, hash: got.upto ?? file.hash } })
      }
      if (units.length === files.length) ready.set(dev, { pin, files: files as { path: string; bytes: Uint8Array }[], units })
    }

    // two removed devices may have built on each other, so they change over together or not at all
    const there = (d: string) => (this.#removed.has(d) && this.#settled.get(d) !== this.#pin(d) ? ready.has(d) && this.#cut(d) : this.#head(d).seq) || 0
    for (let again = true; again; ) {
      again = false
      for (const [dev, { units }] of ready) {
        const need = Object.entries(needOf(units.flatMap((u) => [...u.entries, ...(u.seen ? [{ ctx: u.seen }] : [])])))
        if (need.some(([d, n]) => d !== dev && Math.min(n, this.#cut(d)) > there(d))) again = ready.delete(dev)
      }
    }
    for (const dev of this.#removed) if (dev !== this.me.id && !ready.has(dev) && this.#settled.get(dev) !== this.#pin(dev) && !this.#ahead(dev)) report.trouble.push({ kind: 'hidden', device: dev, batch: this.#cut(dev), saidBy: [] })
    if (!ready.size) return

    // from here to the end nothing waits, as in #pullBatches
    this.#stamp()
    const batch = this.#unsentBatch()
    const undo = this.#snapshot()
    const was = { ...this.#shown }
    for (const [dev, { pin, files, units }] of ready) {
      for (const p of this.#filesOf(dev)) {
        this.#files.delete(p)
        batch.set(`f/${p}`, null)
      }
      this.#log.delete(dev)
      this.#parked.delete(dev)
      this.#heads.delete(dev)
      this.#views.delete(dev)
      this.#shown[dev] = 0
      for (const { path, bytes } of files) {
        this.#files.set(path, bytes)
        batch.set(`f/${path}`, bytes)
      }
      for (const u of units) this.#admit(dev, u.entries, u.head, u.seen)
      this.#settled.set(dev, pin)
    }
    this.#settle()
    // nothing that is on screen may vanish for a while just because other files are late
    const late = [...ready.keys()].filter((d) => (this.#shown[d] ?? 0) < (was[d] ?? 0))
    if (late.length) {
      undo()
      for (const d of late) report.trouble.push({ kind: 'hidden', device: d, batch: this.#pin(d).n, saidBy: [] })
      return this.#save(this.#unsentBatch())
    }
    this.#tidy(batch)
    this.#news++
    this.#replay()
    batch.set('keys', this.#keysBytes())
    await this.#save(batch)
  }

  /** Returns a function that puts everything about what is held and shown back as it is now. */
  #snapshot() {
    const [files, heads, views, settled, shown] = [new Map(this.#files), new Map(this.#heads), new Map(this.#views), new Map(this.#settled), { ...this.#shown }]
    const parked = new Map([...this.#parked].map(([d, units]) => [d, [...units]]))
    const log = new Map([...this.#log].map(([d, l]) => [d, new Map(l)]))
    return () => {
      ;[this.#files, this.#heads, this.#views, this.#settled, this.#shown, this.#parked, this.#log] = [files, heads, views, settled, shown, parked, log]
    }
  }

  #filesOf(dev: string) {
    return [...this.#files.keys()].filter((p) => parsePath(p)?.dev === dev)
  }

  /**
   * How many batches of a device count. If a device that is still in builds on
   * a later batch than any list has, that batch counts too: whoever gets hold
   * of it first puts it on record.
   */
  #cut(dev: string): number {
    if (!this.#removed.has(dev)) return Infinity
    let n = this.#pin(dev).n
    for (const [who, view] of this.#views) if (!this.#removed.has(who)) n = Math.max(n, view[dev] ?? 0)
    return n
  }

  /** Do we hold something of a removed device that is not on any list yet, but should be? */
  #ahead(dev: string) {
    const { n } = this.#pin(dev)
    return (this.#shown[dev] ?? 0) > n || (this.#head(dev).seq > n && this.#cut(dev) > n)
  }

  // ---------- small things ----------

  #head(dev: string): Head {
    return this.#heads.get(dev) ?? { seq: 0, hash: '' }
  }

  /** What this device can see at this moment. */
  #vector(): Vector {
    const last = this.#unsent.at(-1)
    return last ? { ...this.#shown, [this.me.id]: last.seq } : { ...this.#shown }
  }

  #logOf(dev: string) {
    let log = this.#log.get(dev)
    if (!log) this.#log.set(dev, (log = new Map()))
    return log
  }

  /** Take in one file's worth of entries. They are shown once `settle` finds everything they build on. */
  #admit(dev: string, entries: Entry[], head: Head, seen?: Vector) {
    this.#heads.set(dev, head)
    const need = needOf(entries, seen)
    this.#noteView(dev, need)
    const parked = this.#parked.get(dev) ?? []
    parked.push({ n: head.seq, need, entries, whole: !!seen })
    this.#parked.set(dev, parked)
  }

  /**
   * Show as much as can be shown. Start by assuming everything we hold is fine,
   * then take back whatever builds on something missing, until nothing does.
   * Files that need each other are found to be fine together, which matters
   * because a checkpoint may contain both the cause and the effect of an edit.
   */
  #settle(): Entry[] {
    const top: Vector = { ...this.#shown }
    for (const [dev, units] of this.#parked) if (units.length) top[dev] = Math.max(top[dev] ?? 0, units.at(-1)!.n)
    for (let again = true; again; ) {
      again = false
      for (const [dev, units] of this.#parked) {
        const bad = units.find((u) => u.n <= (top[dev] ?? 0) && Object.entries(u.need).some(([d, n]) => Math.min(n, this.#cut(d)) > (top[d] ?? 0)))
        if (!bad) continue
        top[dev] = Math.max(this.#shown[dev] ?? 0, ...units.filter((u) => u.n < bad.n).map((u) => u.n))
        again = bad.n > top[dev]
        if (again) break
      }
    }
    const fresh: Entry[] = []
    for (const [dev, units] of this.#parked) {
      const log = this.#logOf(dev)
      for (const u of units.filter((u) => u.n <= (top[dev] ?? 0))) {
        // a checkpoint is the whole past up to there: what it leaves out goes, so that the screen always matches the files
        if (u.whole) for (const seq of [...log.keys()]) if (seq <= u.n) this.#redraw = log.delete(seq)
        for (const e of u.entries) {
          if (!log.has(e.seq)) fresh.push(e)
          log.set(e.seq, e)
        }
      }
      this.#parked.set(dev, units.filter((u) => u.n > (top[dev] ?? 0)))
    }
    this.#shown = top
    return fresh
  }

  #noteView(dev: string, seen: Vector) {
    const view = this.#views.get(dev) ?? {}
    for (const [d, n] of Object.entries(seen)) view[d] = Math.max(view[d] ?? 0, n)
    this.#views.set(dev, view)
  }

  #apply(e: Entry, touched: Set<string>) {
    for (const [name, ops] of Object.entries(e.ops)) {
      const c = this.#channels.get(name)
      if (!c) continue
      for (const op of ops) this.#show(name, c, op, e)
      touched.add(name)
    }
  }

  /** One edit that makes no sense, from a thief or from a newer version of the app, must not keep the others from the screen. */
  #show(name: string, c: Channel, op: unknown, e: Entry) {
    try {
      c.apply(op, e)
    } catch {
      this.#unreadable.set(`${e.dev}/${e.seq}/${name}`, { kind: 'unreadable', device: e.dev, batch: e.seq, channel: name })
    }
  }

  #replayInto(name: string, c: Channel) {
    for (const list of [...this.#log.values()].map((l) => [...l.values()]).concat([this.#unsent])) for (const e of list) for (const op of e.ops[name] ?? []) this.#show(name, c, op, e)
    for (const op of this.#pending[name] ?? []) c.draft?.(op)
    c.changed?.()
  }

  #replay() {
    this.#redraw = false
    this.#unreadable.clear()
    for (const [name, c] of this.#channels) {
      c.reset()
      this.#replayInto(name, c)
    }
    for (const fn of this.#listeners) fn()
  }

  /** Bring what has just become visible to the screen. */
  #present(fresh: Entry[]) {
    if (this.#redraw) return this.#replay()
    const touched = new Set<string>()
    for (const e of fresh) this.#apply(e, touched)
    this.#announce(touched)
  }

  #announce(touched: Set<string>) {
    for (const name of touched) this.#channels.get(name)?.changed?.()
    if (touched.size) for (const fn of this.#listeners) fn()
  }

  #unsentBatch() {
    const batch = new Map<string, Uint8Array | null>([['unsent', utf8(JSON.stringify(this.#unsent))]])
    for (const k of this.#spent) batch.set(k, null)
    return batch
  }

  #save(batch: Map<string, Uint8Array | null>): Promise<void> {
    const next = this.#saving.then(async () => {
      await this.#disk.save(batch)
      if (batch.has('unsent')) for (const k of batch.keys()) this.#spent.delete(k)
    })
    this.#saving = next.catch(() => {})
    return next
  }

  /** For tests and curious people: what is held, what is shown, and what is waiting for something. */
  inspect() {
    return { pins: Object.fromEntries([...this.#pins].map(([d, all]) => [d, Object.fromEntries(all)])), heads: Object.fromEntries([...this.#heads].map(([d, h]) => [d, h.seq])), shown: { ...this.#shown }, waiting: [...this.#parked].flatMap(([d, u]) => u.map((x) => ({ device: d, batch: x.n, needs: x.need }))), cuts: Object.fromEntries([...this.#removed].map((d) => [d, this.#cut(d)])), files: [...this.#files.keys()], log: [...this.#log.values()].flatMap((l) => [...l.values()]), unsent: this.#unsent, keys: [...this.#keys].map(([id, k]) => ({ id, by: k.by, not: k.not, proven: k.proven })) }
  }

  // ---------- care of the store ----------

  /**
   * Compare every file with the store. Put back what was altered, and clear away
   * junk that somebody left in the way. Reads everything once, so call it after
   * a removal, when `sync` reports forged files, or now and then.
   *
   * `forked` lists devices that signed two different files under one number. A
   * thief does that to show two people two stories. Honest software does it only
   * after an old backup met a store that had lost that device's newest files.
   * Either way: remove the device. From then on only one of the two stories
   * counts, and all screens agree again.
   */
  async audit(): Promise<{ repaired: string[]; forked: string[]; junk: string[] }> {
    const listed = await this.#list()
    const [repaired, junk] = [[], []] as string[][]
    const forked = new Set<string>()
    await parallel([...listed].filter((p) => this.#files.has(p) || this.#members.has(parsePath(p)?.dev ?? '')), async (p) => {
      const mine = this.#files.get(p)
      const at = parsePath(p)
      let there: Uint8Array | null = null
      let genuine = false
      const out = !!at && this.#removed.has(at.dev)
      const pin = out ? this.#pin(at.dev) : null
      if (pin && (at!.dev === this.me.id || this.#cut(at!.dev) > pin.n)) return // not settled yet
      for (let i = 0; i < 2 && !genuine; i++) { // look twice: a bad connection damages things too
        there = await this.#store.get(`${this.id}/${p}`)
        if (!there || (mine && same(there, mine))) return
        if (pin) genuine = pin.f[batchName(at!.n, at!.checkpoint)] === (await hashOf(there))
        else genuine = !!at && (await readBatch(there, this.id, at, this.#members.get(at.dev)!.sign).then(() => true, () => false))
      }
      if (genuine) {
        // two versions of a checkpoint say the same thing, two versions of a batch do not
        if (mine && !pin && !at!.checkpoint) forked.add(at!.dev)
        return
      }
      await this.#store.remove(`${this.id}/${p}`)
      listed.delete(p)
      if (mine) await this.#store.create(`${this.id}/${p}`, mine).catch(ignoreExisting)
      ;(mine ? repaired : junk).push(p)
    })
    return { repaired, forked: [...forked], junk }
  }

  /** Move house: from now on sync with another store. The next sync copies everything over. */
  moveTo(store: Store) {
    this.#store = store
    this.#confirmed.clear()
    this.#vetted.clear()
    this.#sent = { n: 0, c: 0 }
  }

  /**
   * Keep in step by itself: right after an edit here, often while others are
   * busy, seldom when nothing happens. Damaged or forged files are cleared away
   * as they are found. Call `nudge` when there is reason to look at once, such
   * as the app coming back to the front or the network returning.
   */
  live(o: { busy?: number; idle?: number; onReport?: (r: Report) => void; onError?: (e: unknown) => void } = {}): { nudge(): void; stop(): void } {
    const { busy = 1500, idle = 60_000 } = o
    let wait = busy
    let timer: ReturnType<typeof setTimeout> | undefined
    let on = true
    let cleaned = 0
    // a little irregular, so that devices do not march in step
    const again = (ms: number) => {
      clearTimeout(timer)
      if (on) timer = setTimeout(look, ms * (0.8 + Math.random() * 0.4))
    }
    const look = async () => {
      try {
        const r = await this.sync()
        if (r.trouble.some((t) => t.kind === 'forged') && Date.now() - cleaned > 60_000) {
          cleaned = Date.now()
          await this.audit()
        }
        wait = r.pulled || r.pushed || r.restored ? busy : Math.min(idle, wait * 1.5)
        o.onReport?.(r)
      } catch (e) {
        wait = Math.min(idle, wait * 2)
        o.onError?.(e)
      }
      again(wait)
    }
    const nudge = () => {
      wait = busy
      again(0)
    }
    this.#onEdit = () => {
      wait = busy
      again(Math.min(300, busy))
    }
    nudge()
    return {
      nudge,
      stop: () => {
        on = false
        this.#onEdit = null
        clearTimeout(timer)
      },
    }
  }
}

/** Everything that must be there before these entries may be shown. */
function needOf(entries: { ctx: Vector }[], seen?: Vector): Vector {
  const need: Vector = {}
  for (const ctx of [...entries.map((e) => e.ctx), ...(seen ? [seen] : [])]) for (const d in ctx) if (ctx[d] > (need[d] ?? 0)) need[d] = ctx[d]
  return need
}

const sameVector = (a: Vector, b?: Vector) => !!b && Object.keys({ ...a, ...b }).every((d) => (a[d] ?? 0) === (b[d] ?? 0))

const addOp = (d: DeviceKeys): MemberOp => ({ t: 'add', d: d.id, sk: toBase64(d.sign.pub), bk: toBase64(d.box.pub) })
const bound = (space: string, key: string, who: string) => utf8(`${space}/${key}/${who}`)
const ignoreExisting = (e: unknown) => {
  if (!(e instanceof AlreadyExists)) throw e
}

function mergeKeys(a: Record<string, KeyInfo>, b: Record<string, KeyInfo> = {}): Record<string, KeyInfo> {
  const out = { ...a }
  for (const [id, k] of Object.entries(b)) out[id] = { ...k, to: { ...out[id]?.to, ...k.to } }
  return out
}

/** Wait for everything, then report the first failure. So a sync that fails has nothing still running when the next one starts. */
async function together<T extends readonly unknown[]>(work: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const all = await Promise.allSettled(work)
  for (const r of all) if (r.status === 'rejected') throw r.reason
  return all.map((r) => (r as PromiseFulfilledResult<unknown>).value) as { -readonly [K in keyof T]: Awaited<T[K]> }
}

async function parallel<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      try {
        out[i] = await work(items[i])
      } catch (e) {
        next = items.length // no point in starting the rest
        throw e
      }
    }
  }
  await together(Array.from({ length: Math.min(PARALLEL, items.length) }, worker))
  return out
}
