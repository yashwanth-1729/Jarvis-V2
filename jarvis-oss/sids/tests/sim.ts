/**
 * A machine that tries to break SIDS. Each run is decided by one number (the
 * seed): a few devices edit, delete, sync, lose power in the middle of any
 * network or disk call, restore old backups, get added and removed, while the
 * store lags, fails, hides files, loses files, invents files and hands out
 * damaged bytes. In a third of the runs one device is a traitor: it holds genuine
 * keys, signs whatever may hurt the others, and is thrown out in the end.
 *
 * Then everything calms down, and four things must hold:
 *   1. every device shows exactly the same data
 *   2. an edit is gone only if someone who could see it replaced or deleted it
 *   3. damaged, invented and malformed files were never accepted
 *   4. no file sealed after a removal can be opened with any key the removed
 *      device ever had. This one is checked at the moment of sealing
 *
 * The second rule is checked by a bookkeeper that knows nothing about clocks,
 * vectors or files. It only watches what was on each screen.
 *
 *   node tests/sim.ts            1000 runs
 *   node tests/sim.ts 5000 200   5000 runs of 200 steps
 *   node tests/sim.ts --seed 42  one run, with a log
 */
import { MemoryDisk, MemoryStore, Records, Space, type Disk, type Store } from '../src/index.ts'
import { fromBase64, same, text, utf8 } from '../src/bytes.ts'
import { random, wrap } from '../src/crypto.ts'
import { batchPath, hashOf, keyIdOf, signKeyInfo, writeBatch } from '../src/files.ts'
import { deviceFrom } from '../src/identity.ts'

class PowerCut extends Error {}
class Offline extends Error {}

function dice(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { chance: (p: number) => next() < p, int: (n: number) => Math.floor(next() * n), pick: <T>(l: T[]): T => l[Math.floor(next() * l.length)] }
}
type Dice = ReturnType<typeof dice>

/**
 * Real encryption runs on other threads and finishes whenever it likes. Here
 * every result is handed out in the order it was asked for, one at a time, and
 * random bytes come from the seed. So a seed replays exactly, however many
 * times and on whatever machine.
 */
const native = globalThis.crypto
function steadyCrypto(d: Dice) {
  const waiting: { work: Promise<unknown>; done: (go: () => void) => void }[] = []
  let busy = false
  const pump = async () => {
    busy = true
    while (waiting.length) {
      const { work, done } = waiting.shift()!
      await work.catch(() => {})
      await new Promise<void>((next) => setImmediate(() => (done(() => {}), next())))
    }
    busy = false
  }
  const subtle = new Proxy(native.subtle, {
    get: (t, name) => (...args: unknown[]) => {
      const work = (t as any)[name](...args) as Promise<unknown>
      work.catch(() => {})
      return new Promise((resolve, reject) => {
        waiting.push({ work, done: () => work.then(resolve, reject) })
        if (!busy) void pump()
      })
    },
  })
  const getRandomValues = (b: Uint8Array) => {
    for (let i = 0; i < b.length; i++) b[i] = d.int(256)
    return b
  }
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { subtle, getRandomValues, randomUUID: () => native.randomUUID() } })
}

/** One boot of one device. When its power goes, everything it had started stops for good. */
class Boot implements Disk {
  dead = false
  disk: MemoryDisk
  /** Called for every file this device has just sealed. */
  onSeal: (path: string, bytes: Uint8Array) => void = () => {}
  constructor(disk: MemoryDisk) {
    this.disk = disk
  }
  load() {
    return this.disk.load()
  }
  async save(batch: Map<string, Uint8Array | null>) {
    if (this.dead) throw new PowerCut()
    for (const [k, v] of batch) if (v && k.startsWith('f/d/') && !this.disk.data.has(k)) this.onSeal(k.slice(2), v)
    await this.disk.save(batch)
  }
}

/** What one device's network looks like. `calm` turns all the trouble off. */
class RoughStore implements Store {
  calm = false
  /** Known limit, see PROTOCOL.md: right after an old backup is restored, the store must not hide or damage this device's own files. */
  amnesia = () => false
  fuse = Infinity // calls left before the power goes
  real: MemoryStore
  d: Dice
  stale: Map<string, Uint8Array>
  boot: Boot
  constructor(real: MemoryStore, d: Dice, boot: Boot) {
    this.boot = boot
    this.real = real
    this.d = d
    this.stale = new Map(real.files)
  }
  #trouble() {
    if (this.boot.dead || this.fuse-- <= 0) this.#cut()
    if (!this.calm && this.d.chance(0.02)) throw new Offline()
  }
  #cut(): never {
    this.boot.dead = true
    throw new PowerCut()
  }
  async list(prefix: string) {
    this.#trouble()
    if (!this.calm && !this.amnesia() && this.d.chance(0.15)) return [...this.stale.keys()].filter((p) => p.startsWith(prefix)) // an old listing
    this.stale = new Map(this.real.files)
    let all = await this.real.list(prefix)
    if (!this.calm && !this.amnesia() && this.d.chance(0.1)) all = all.filter(() => !this.d.chance(0.2)) // some files kept from view
    return all
  }
  async get(path: string) {
    this.#trouble()
    const b = await this.real.get(path)
    if (b && !this.calm && !this.amnesia() && this.d.chance(0.03)) {
      if (this.d.chance(0.5)) b[this.d.int(b.length)] ^= 1 << this.d.int(8)
      else return b.subarray(0, this.d.int(b.length))
    }
    if (b && !this.calm && this.d.chance(0.01)) return this.real.get(this.d.pick([...this.real.files.keys()])) // a different file
    return b
  }
  async create(path: string, bytes: Uint8Array) {
    this.#trouble()
    await this.real.create(path, bytes)
    if (!this.calm && this.d.chance(0.03)) throw new Offline() // it worked, but the answer got lost
    if (this.fuse-- <= 0) this.#cut()
  }
  async remove(path: string) {
    this.#trouble()
    await this.real.remove(path)
  }
}

const header = (f: Uint8Array) => JSON.parse(text(f.subarray(3, 3 + ((f[0] << 16) | (f[1] << 8) | f[2]))))

/** Everything a thief might sign with genuine keys. Shapes that no honest device writes, and lies in the right shape. */
const JUNK: any[] = [null, [], 7, 'x', {}, { c: {} }, { c: null, o: {} }, { c: {}, o: { records: 'x' } }, { c: {}, o: { records: [null] } }, { c: {}, o: { records: [{ r: 5 }, { r: 'note 1', f: 'x' }] } }, { c: {}, o: { '~': [null, { name: [] }] } }, { c: { a: 1 }, o: {} }, { c: {}, o: { nothing: [1, 2] } }]

type Person = { n: number; disk: MemoryDisk; net: RoughStore; space: Space; rec: Records<{ [k: string]: string }>; backup: MemoryDisk | null; gone: boolean; last: Promise<unknown>; reach: number; saw: Record<string, number> }

export type Outcome = { ok: boolean; why?: string; lies: number; edits: number; cuts: number; clashes: number; forged: number; removed: number; healed: number; twins: number; checkpoints: number }

export async function run(seed: number, steps: number, log: (s: string) => void = () => {}): Promise<Outcome> {
  const d = dice(seed)
  const skip = process.env.SKIP ?? ''
  steadyCrypto(dice(seed ^ 0x5eed))
  const real = new MemoryStore()
  const every = d.pick([3, 6, 1000])
  const o: Outcome = { ok: true, lies: 0, edits: 0, cuts: 0, clashes: 0, forged: 0, removed: 0, healed: 0, twins: 0, checkpoints: 0 }
  const people: Person[] = []
  if (process.env.WATCH) (globalThis as any).world = { people, real }
  const secrets: string[] = []
  let traitor: Person | null = null as Person | null
  /** Every key a device has ever been able to open. */
  const ever = new Map<string, Set<string>>()
  const known = (p: Person) => {
    const all = ever.get(p.space.me.id) ?? new Set<string>()
    ever.set(p.space.me.id, all)
    const keys = p.disk.data.get('keys')
    if (keys) for (const id of Object.keys(JSON.parse(text(keys)))) all.add(id)
    return all
  }
  /** The traitor's own software: one signed file that is meant to hurt. */
  const betray = async (p: Person) => {
    await p.last
    const { seed: s64, pair } = JSON.parse(text(p.disk.data.get('me')!))
    const keys = JSON.parse(text(p.disk.data.get('keys') ?? utf8('{}')))
    const me = await deviceFrom(fromBase64(s64))
    const mine = [...real.files.keys()].filter((f) => f.includes(`/d/${me.id}/`) && !f.endsWith('c') && !invented.has(f)).sort().at(-1)
    const [e] = Object.keys(keys)
    if (!mine || !e) return
    const space = p.space.id
    const others = people.filter((x) => x !== p).map((x) => x.space.me)
    const n = header(real.files.get(mine)!).n + 1
    let body: any = { c: {}, o: {} }
    let head: any = {}
    const how = d.int(5)
    if (how === 0) body = d.pick(JUNK)
    else if (how === 1) body = { c: { [d.pick(others).id]: d.pick([n + 7, 1e9]) }, o: {} }
    else if (how === 2) {
      const raw = random(32)
      const id = await keyIdOf(raw)
      const to: Record<string, string> = {}
      for (const x of others) to[x.id] = await wrap(x.box.pub, raw, utf8(`${space}/${id}/${x.id}`), fromBase64(pair))
      head = { k: { [id]: { by: d.pick(others).id, not: people.map((x) => x.space.me.id), sig: await signKeyInfo(me.sign, space, id, people.map((x) => x.space.me.id)), to } } }
      known(p).add(id)
    } else if (how === 3) {
      const id = d.pick(Object.keys(keys))
      head = { k: { [id]: { by: d.pick(others).id, not: [], sig: 'AAAA', to: Object.fromEntries(others.map((x) => [x.id, 'AAAA'])) } } }
    } else {
      body = { u: d.pick(['', 'x']), v: { [d.pick(others).id]: 1e9 }, g: d.pick([[], [null], [{ n: 1e9, c: {}, o: { records: [{ r: 'note 1', f: { body: 'forever' } }] } }], [{ n: 1, c: {}, o: {} }, { n: 1, c: {}, o: {} }]]) }
      head = { c: 1, p: '' }
    }
    const bytes = await writeBatch(me.sign, { s: space, d: me.id, n, p: await hashOf(real.files.get(mine)!), e, ...head }, fromBase64(keys[e].raw), body)
    real.files.set(`${space}/${batchPath(me.id, n, !!head.c)}`, bytes)
    log(`   device ${p.n} betrays the others: ${JSON.stringify(body)} ${Object.keys(head)}`)
    o.lies++
  }
  const boot = async (p: Omit<Person, 'space' | 'rec'>, space: Space) => {
    const who = p as Person
    who.space = space
    who.rec = new Records(space)
    who.net.boot.onSeal = (path, bytes) => {
      const h = header(bytes)
      if (h.d !== space.me.id || who === traitor || real.files.has(`${space.id}/${path}`)) return
      for (const x of people) {
        if (x === who || !(x.space.me.id in space.inspect().cuts)) continue
        if (known(x).has(h.e)) secrets.push(`device ${who.n} sealed ${path} with a key that the removed device ${x.n} has`)
      }
    }
    who.net.amnesia = () => (who.space.inspect().heads[who.space.me.id] ?? 0) < who.reach
    return who
  }
  const enter = async (code: string | null) => {
    const disk = new MemoryDisk()
    const plug = new Boot(disk)
    const net = new RoughStore(real, d, plug)
    net.calm = true
    const n = people.length
    let recovery = code
    let space: Space
    if (code && people.length && d.chance(0.3)) {
      // the other way in: someone with the recovery code lets the newcomer in by its ticket
      const host = d.pick(people.filter((x) => !x.gone))
      space = await Space.request({ space: host.space.id, store: net, disk: plug, name: `device ${n}`, checkpointEvery: every })
      const was = host.net.calm
      host.net.calm = true
      await host.space.approve(code, space.ticket!)
      host.net.calm = was
      await space.sync()
    } else if (code) space = await Space.join({ recoveryCode: code, store: net, disk: plug, name: `device ${n}`, checkpointEvery: every })
    else ({ space, recoveryCode: recovery } = await Space.create({ store: net, disk: plug, name: `device ${n}`, checkpointEvery: every }))
    net.calm = false
    people.push(await boot({ n, disk, net, backup: null, gone: false, last: Promise.resolve(), reach: 0, saw: {} }, space))
    return recovery!
  }
  const restart = async (p: Person, disk = p.disk) => {
    p.disk = disk
    p.net.boot.dead = true
    const plug = new Boot(disk)
    p.net = new RoughStore(real, d, plug)
    const space = await Space.open({ store: p.net, disk: plug, checkpointEvery: every })
    await boot(p, space!)
  }

  const code = await enter(null)
  await people[0].space.sync().catch(() => {})
  people[0].net.calm = true
  await people[0].space.sync()
  people[0].net.calm = false
  for (let i = d.int(3) + 1; i > 0; i--) await enter(code)
  traitor = people.length > 2 && d.chance(0.5) && !skip.includes('traitor') ? people.at(-1)! : null
  const evict = async (p: Person, out: Person) => {
    p.net.calm = true
    known(out)
    await p.space.revoke(code, out.space.me.id)
    p.net.calm = false
    out.gone = true
    if (out === traitor) traitor = null
    o.removed++
    for (const [v, w] of written) if (w.by === out) unsure.add(v)
  }

  // the bookkeeper: every value ever written, and those someone replaced while looking at them
  const written = new Map<string, { slot: string; by: Person }>()
  const replaced = new Set<string>()
  const unsure = new Set<string>() // typed on a machine that was then restored from an old backup, or removed
  let token = 0
  const invented = new Set<string>()
  const look = (p: Person, id: string, field?: string) => {
    const shown = p.rec.get(id) ?? {}
    const other = p.rec.conflicts(id)
    return (field ? [field] : Object.keys(shown)).flatMap((f) => (f in shown ? [shown[f], ...((other[f] ?? []) as string[])] : []))
  }

  const sync = async (p: Person) => {
    try {
      await p.last
      const r = await p.space.sync()
      o.forged += r.trouble.filter((t) => t.kind === 'forged').length
      o.healed += r.restored
    } catch (e) {
      if (!(e instanceof PowerCut) && !(e instanceof Offline)) throw e
    }
    if (p.net.boot.dead) {
      o.cuts++
      await restart(p)
    }
  }

  const show = (p: { rec: Person['rec'] }) => JSON.stringify(p.rec.ids().map((id) => [id, Object.entries(p.rec.get(id)!).sort(), Object.entries(p.rec.conflicts(id)).sort()]))
  /** What is on screen must be exactly what a restart would show. */
  const steady = async (p: Person, s: number) => {
    const copy = new MemoryDisk()
    copy.data = await p.disk.load()
    const space = (await Space.open({ store: real, disk: copy }))!
    const [now, then] = [show(p), show({ rec: new Records(space) })]
    if (now !== then) throw new Error(`after step ${s - 1} device ${p.n} shows something its own disk does not say\nshows ${now}\ndisk  ${then}`)
  }

  for (let s = 0; s < steps; s++) {
    for (const x of people) if (!x.gone) for (const [d, n] of Object.entries(x.space.inspect().shown)) x.saw[d] = Math.max(x.saw[d] ?? 0, n)
    if (process.env.STRICT) for (const p of people.filter((x) => !x.gone)) await p.last.then(() => steady(p, s))
    const p = d.pick(people.filter((x) => !x.gone))
    const what = d.int(100)
    if (p === traitor && s > steps / 3 && d.chance(0.4)) {
      await betray(p)
      continue
    }
    if (what < 42) {
      const id = `note ${d.int(4)}`
      const field = d.pick(['title', 'body'])
      const value = `${++token}`
      for (const v of look(p, id, field)) replaced.add(v)
      written.set(value, { slot: `${id}/${field}`, by: p })
      const saved = (p.last = p.rec.put(id, { [field]: value }).catch(() => unsure.add(value)))
      log(`${s} device ${p.n} writes ${id}/${field} = ${value}`)
      if (d.chance(0.5)) await saved
      o.edits++
    } else if (what < 46) {
      const id = `note ${d.int(4)}`
      for (const v of look(p, id)) replaced.add(v)
      log(`${s} device ${p.n} deletes ${id}`)
      await p.rec.delete(id)
    } else if (what < 82) {
      if (d.chance(0.12)) p.net.fuse = d.int(12)
      log(`${s} device ${p.n} syncs${p.net.fuse < Infinity ? `, power out after ${p.net.fuse} calls` : ''}`)
      const going = sync(p)
      if (d.chance(0.35)) {
        // keep typing while it syncs
        for (let i = d.int(8); i > 0; i--) await null
        const id = `note ${d.int(4)}`
        const value = `${++token}`
        const was = p.space
        for (const v of look(p, id, 'body')) replaced.add(v)
        written.set(value, { slot: `${id}/body`, by: p })
        log(`${s}   ... and types ${id}/body = ${value} meanwhile`)
        const kept = await Promise.race([p.rec.put(id, { body: value }).then(() => true, () => null), going.then(() => null)])
        await going
        o.edits++
        if (p.space !== was && kept === null) unsure.add(value)
      }
      await going
      p.net.fuse = Infinity
    } else if (what < 88) {
      log(`${s} device ${p.n} is switched off and on`)
      await p.space.close().catch(() => {})
      await restart(p)
    } else if (what < 90) {
      await p.last
      p.backup = new MemoryDisk()
      p.backup.data = await p.disk.load()
      p.backup.data.set('~when', new TextEncoder().encode(String(token)))
      log(`${s} device ${p.n} makes a backup`)
    } else if (what < 92 && p.backup && !traitor && !skip.includes('backup')) {
      // (nor with a thief about, who may delete what only the backup's owner had seen)
      // the same limit: the store must still have this device's newest files
      if ([...p.disk.data].some(([k, v]) => k.startsWith('f/d/') && !same(v, real.files.get(`${p.space.id}/${k.slice(2)}`) ?? new Uint8Array(0)))) continue
      p.reach = Math.max(p.reach, p.space.inspect().heads[p.space.me.id] ?? 0)
      const when = Number(new TextDecoder().decode(p.backup.data.get('~when')))
      p.backup.data.delete('~when')
      log(`${s} device ${p.n} is restored from a backup made at ${when}`)
      await p.space.close().catch(() => {})
      for (const [v, w] of written) if (w.by === p && Number(v) > when) unsure.add(v)
      await restart(p, p.backup)
      p.backup = null
      o.twins++
    } else if (what < 94 && !skip.includes('lose')) {
      const all = [...real.files.keys()].filter((f) => f.includes('/d/') && people.every((x) => (x.space.inspect().heads[x.space.me.id] ?? 0) >= x.reach || !f.includes(x.space.me.id)))
      if (all.length) {
        // a file nobody has any more is gone for good, whatever the software does: some device must still hold it
        const held = new Set(people.filter((x) => !x.gone && x !== traitor).flatMap((x) => x.space.inspect().files.map((f) => `${x.space.id}/${f}`)))
        const lost = all.filter((f) => d.chance(0.3) && held.has(f))
        log(`${s} the store loses ${lost.length} files: ${lost.map((f) => f.slice(27, 31) + f.slice(-3)).join(' ')}`)
        for (const f of lost) real.files.delete(f)
      }
    } else if (what < 95 && people.length < 6) {
      people.forEach((x) => (x.net.calm = true))
      await enter(code)
      people.forEach((x) => (x.net.calm = false))
      log(`${s} device ${people.length - 1} joins`)
    } else if (what < 96 && !skip.includes('remove') && people.filter((x) => !x.gone).length > 2) {
      const out = d.pick(people.filter((x) => !x.gone && x !== p))
      // the other known limit: a file that only the removed device still had is gone with it
      const kept = new Set([...real.files.keys(), ...people.filter((x) => !x.gone && x !== out).flatMap((x) => x.space.inspect().files.map((f) => `${x.space.id}/${f}`))])
      const id = out.space.me.id
      const seen = Math.max(0, ...people.filter((x) => !x.gone && x !== out).map((x) => x.saw[id] ?? 0))
      if (out.space.inspect().files.some((f) => f.startsWith('d/') && !(f.includes(id) && Number(f.slice(19, 27)) > seen) && !kept.has(`${out.space.id}/${f}`))) continue
      log(`${s} device ${p.n} removes device ${out.n}`)
      await evict(p, out)
    } else if (what < 97 && !skip.includes('invent')) {
      // the store makes up a file, in the name of someone it knows
      const at = d.pick(people).space
      const n = d.pick([(at.inspect().heads[at.me.id] ?? 0) + 1 + d.int(3), 99_999_999])
      const path = `${at.id}/${batchPath(at.me.id, n, d.chance(0.5))}`
      if (!real.files.has(path)) invented.add(path), real.files.set(path, random(d.int(600)))
      log(`${s} the store invents ${path}`)
    }
  }
  if (traitor) {
    log(`device ${traitor.n} is found out`)
    // the known limit again: a file that only this device still had would be gone with it
    const kept = new Set([...real.files.keys(), ...people.filter((x) => !x.gone && x !== traitor).flatMap((x) => x.space.inspect().files.map((f) => `${x.space.id}/${f}`))])
    for (const [k, v] of traitor.disk.data) if (k.startsWith('f/') && !kept.has(`${traitor.space.id}/${k.slice(2)}`)) real.files.set(`${traitor.space.id}/${k.slice(2)}`, v)
    await evict(d.pick(people.filter((x) => !x.gone && x !== traitor)), traitor)
  }

  // everything calms down
  const left = people.filter((p) => !p.gone)
  for (const p of left) p.net.calm = true
  for (let i = 0; i < 4; i++) for (const p of left) await p.space.sync()
  for (let i = 0; i < 3; i++) {
    for (const p of left) {
      const honest = (await p.space.audit()).forked.filter((f) => left.some((x) => x.space.me.id === f))
      if (honest.length) return { ...o, ok: false, why: `seed ${seed}: device ${p.n} found a fork` }
      o.healed += (await p.space.sync()).restored
    }
  }
  // handing out keys and vouching can take a few more rounds, but it has to end
  for (let i = 0, moved = 1; moved && i < 6; i++) {
    moved = 0
    for (const p of left) {
      const r = await p.space.sync()
      moved += r.pushed + r.pulled + r.restored
    }
  }
  o.checkpoints = [...real.files.keys()].filter((f) => f.endsWith('c')).length

  const fail = (why: string) => ({ ...o, ok: false, why: `seed ${seed}: ${why}` })
  if (secrets.length) return fail(secrets[0])
  for (const p of left) {
    if (show(p) !== show(left[0])) return fail(`device ${p.n} and device ${left[0].n} differ\n${show(p)}\n${show(left[0])}`)
    const r = await p.space.sync()
    if (r.trouble.length) return fail(`device ${p.n} still reports ${JSON.stringify(r.trouble[0])}`)
    if (r.pushed + r.pulled + r.restored) return fail(`device ${p.n} never settles: ${JSON.stringify(r)}`)
    if (p.space.unsynced) return fail(`device ${p.n} thinks something is unsent`)
  }
  if (new Set(await Promise.all(left.map((p) => p.space.fingerprint()))).size !== 1) return fail('fingerprints differ')
  const alive = new Set(left[0].rec.ids().flatMap((id) => look(left[0], id)))
  for (const [v, w] of written) {
    if (!alive.has(v) && !replaced.has(v) && !unsure.has(v)) return fail(`LOST ${v} (${w.slot}, written on device ${w.by.n}): nobody who saw it replaced it`)
  }
  for (const v of alive) if (!written.has(v)) return fail(`"${v}" was never written by anyone`)
  o.clashes = left[0].rec.ids().filter((id) => Object.keys(left[0].rec.conflicts(id)).length).length
  // a fresh device that reads only the store sees the same
  await enter(code)
  if (show(people.at(-1)!) !== show(left[0])) return fail('a new device sees something else')
  return o
}

if (import.meta.main) {
  const [a, b] = process.argv.slice(2)
  if (a === '--seed') {
    console.log(await run(Number(b), 120, console.log))
  } else {
    const from = Number(process.env.FROM ?? 0)
    const runs = Number(a ?? 1000)
    const t0 = Date.now()
    const sum: Record<string, number> = {}
    let bad = 0
    for (let s = from; s < from + runs; s++) {
      const r = await run(s, Number(b ?? 120)).catch((e) => ({ ok: false, why: `seed ${s}: ${e.stack}` }) as Outcome)
      if (!r.ok) {
        if (++bad <= 3) console.log(r.why)
      } else for (const [k, v] of Object.entries(r)) if (typeof v === 'number') sum[k] = (sum[k] ?? 0) + v
    }
    console.log(`${runs - bad} of ${runs} runs held. ${JSON.stringify(sum)} ${((Date.now() - t0) / 1000).toFixed(1)}s`)
    process.exit(bad ? 1 : 0)
  }
}
