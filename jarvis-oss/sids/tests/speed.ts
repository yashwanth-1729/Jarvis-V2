/**
 * Where the time goes. Each line is one thing a person would wait for.
 * "trips" is how many times it has to wait for the network, one after another:
 * on a real connection that matters far more than the computing.
 *
 *   node tests/speed.ts            this version
 *   SRC=/path/to/src node ...      another copy of the engine
 */
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

const from = process.env.SRC ? `${pathToFileURL(process.env.SRC).href}/index.ts` : '../src/index.ts'
const { MemoryDisk, MemoryStore, Records, Space } = (await import(from)) as typeof import('../src/index.ts')
type Store = import('../src/index.ts').Store
type Space = import('../src/index.ts').Space

const RTT = 40
/** Counts calls, and how many had to wait for an earlier one. */
class Far implements Store {
  calls = 0
  real: InstanceType<typeof MemoryStore>
  ms: number
  constructor(real: InstanceType<typeof MemoryStore>, ms = 0) {
    this.real = real
    this.ms = ms
  }
  async #trip() {
    this.calls++
    if (this.ms) await new Promise((r) => setTimeout(r, this.ms))
  }
  async list(p: string) { await this.#trip(); return this.real.list(p) }
  async get(p: string) { await this.#trip(); return this.real.get(p) }
  async create(p: string, b: Uint8Array) { await this.#trip(); return this.real.create(p, b) }
  async remove(p: string) { await this.#trip(); return this.real.remove(p) }
}

const words = 'Some ordinary words, about as long as a short note tends to be. '
const note = (i: number) => ({ title: `Note ${i}`, body: words.repeat(1 + (i % 4)) })
const rows: [string, number, number, number][] = []
const only = process.argv[2]
async function time(name: string, far: Far | null, go: () => Promise<unknown>, tries = 1) {
  const all: number[] = []
  let calls = 0
  for (let i = 0; i < tries; i++) {
    if (far) far.calls = 0
    const t = performance.now()
    await go()
    all.push(performance.now() - t)
    calls = far?.calls ?? 0
  }
  const ms = all.sort((a, b) => a - b)[all.length >> 1]
  rows.push([name, ms, calls, far?.ms ? Math.round(ms / far.ms) : 0])
  console.log(`${name.padEnd(52)} ${ms.toFixed(ms < 10 ? 2 : 0).padStart(8)} ms ${calls ? `${String(calls).padStart(6)} calls` : ''}${far?.ms ? `  ~${Math.round(ms / far.ms)} trips` : ''}`)
}
const make = async (store: Store, name = 'a', disk = new MemoryDisk()) => {
  const { space, recoveryCode } = await Space.create({ store, disk, name })
  return { space, recoveryCode, disk, notes: new Records(space) }
}

if (!only || only === 'bulk') {
  for (const n of [1000, 5000]) {
    const real = new MemoryStore()
    const a = await make(new Far(real))
    await time(`type in ${n} notes, one call each`, null, async () => { const all = []; for (let i = 0; i < n; i++) all.push(a.notes.put(`${i}`, note(i))); await Promise.all(all) })
    await time(`upload ${n} notes`, null, () => a.space.sync())
    let b!: Space
    await time(`a new device joins and reads ${n} notes`, null, async () => { b = await Space.join({ store: new Far(real), disk: new MemoryDisk(), name: 'b', recoveryCode: a.recoveryCode }); new Records(b).all() })
    await time(`open the app again with ${n} notes`, null, async () => { const s = (await Space.open({ store: real, disk: a.disk }))!; new Records(s).all() }, 3)
    await time(`list all ${n} notes for the screen`, null, async () => a.notes.all(), 5)
  }
}
if (!only || only === 'long') {
  // a long life: two devices, thousands of small syncs, no checkpoints yet
  const real = new MemoryStore()
  const a = await Space.create({ store: real, disk: new MemoryDisk(), name: 'a', checkpointEvery: 1e9 })
  const na = new Records(a.space)
  await a.space.sync()
  const disk = new MemoryDisk()
  const b = await Space.join({ store: real, disk, name: 'b', recoveryCode: a.recoveryCode, checkpointEvery: 1e9 })
  const nb = new Records(b)
  await time('1,000 rounds of edit, send, receive', null, async () => { for (let i = 0; i < 500; i++) { void na.put(`${i % 50}`, note(i)); await a.space.sync(); await b.sync(); void nb.put(`${i % 50}`, note(i + 1)); await b.sync(); await a.space.sync() } })
  await time('one more sync after that, nothing new', null, () => b.sync(), 9)
  await time('a new device joins that history (1,000 files)', null, async () => { const c = await Space.join({ store: real, disk: new MemoryDisk(), name: 'c', recoveryCode: a.recoveryCode }); new Records(c).all() })
  await time('open the app again with that history', null, async () => { new Records((await Space.open({ store: real, disk }))!).all() }, 3)
}
if (!only || only === 'far') {
  const real = new MemoryStore()
  const far = new Far(real, RTT)
  const a = await make(far)
  for (let i = 0; i < 100; i++) void a.notes.put(`${i}`, note(i))
  await time(`network of ${RTT} ms: first upload`, far, () => a.space.sync())
  const farB = new Far(real, RTT)
  let b!: Space
  await time('  second device joins', farB, async () => { b = await Space.join({ store: farB, disk: new MemoryDisk(), name: 'b', recoveryCode: a.recoveryCode }) })
  await a.space.sync()
  await time('  send one edit', far, async () => { void a.notes.put('1', note(9)); await a.space.sync() }, 5)
  void a.notes.put('1', note(9))
  await a.space.sync()
  await time('  receive one edit', farB, () => b.sync())
  await time('  check, nothing new', farB, () => b.sync(), 3)
  for (let i = 0; i < 60; i++) { a.space.moveTo(real); void a.notes.put(`${i}`, note(i)); await a.space.sync() }
  await time('  catch up on 60 missed files', farB, () => b.sync())
}
