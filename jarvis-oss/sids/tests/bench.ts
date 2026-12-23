/** How much work the storage has to do, version 1 against version 2. Counts are exact, times are from this machine. */
import { performance } from 'node:perf_hooks'
import { importAesKey } from '../../sldt/src/crypto.ts'
import { InMemoryStore } from '../../sldt/src/store.ts'
import { initialSyncState, syncOnce, upsert, type LocalObjectSet } from '../../sldt/src/sync.ts'
import { MemoryDisk, MemoryStore, Records, Space } from '../src/index.ts'

const NOTES = Number(process.argv[2] ?? 1000)
const text = (i: number) => `Note number ${i}. ` + 'Some ordinary words, about as long as a short note tends to be. '.repeat(3)
type Row = { calls: number; kb: number; ms: number }
const rows: [string, Row, Row][] = []

const old = { calls: 0, bytes: 0 }
const s1 = new InMemoryStore()
const c1 = { get: async (p: string) => { old.calls++; const r = await s1.get(p); old.bytes += r?.content.length ?? 0; return r }, put: async (p: string, c: Uint8Array, v: string | null) => (old.calls++, (old.bytes += c.length), s1.put(p, c, v)) }
const keys = { encryptionKey: await importAesKey(crypto.getRandomValues(new Uint8Array(32))), authKey: crypto.getRandomValues(new Uint8Array(32)) }
const dev1 = (deviceId: string) => {
  const d = { deviceId, local: new Map() as LocalObjectSet, state: initialSyncState() }
  return { ...d, sync: async () => void (d.state = (await syncOnce({ store: c1, ...keys, ...d })).state) }
}
const now = { calls: 0, bytes: 0 }
const s2 = new MemoryStore()
const c2 = {
  list: async (p: string) => { now.calls++; const l = await s2.list(p); now.bytes += l.join('').length; return l },
  get: async (p: string) => { now.calls++; const b = await s2.get(p); now.bytes += b?.length ?? 0; return b },
  create: async (p: string, b: Uint8Array) => (now.calls++, (now.bytes += b.length), s2.create(p, b)),
  remove: async (p: string) => (now.calls++, s2.remove(p)),
}
const measure = async (c: { calls: number; bytes: number }, go: () => Promise<unknown>): Promise<Row> => {
  c.calls = c.bytes = 0
  const t = performance.now()
  await go()
  return { ms: performance.now() - t, calls: c.calls, kb: c.bytes / 1024 }
}

const a1 = dev1('a')
const b1 = dev1('b')
const { space: a2, recoveryCode } = await Space.create({ store: c2, disk: new MemoryDisk(), name: 'a' })
const n2 = new Records<{ t: string }>(a2)
for (let i = 0; i < NOTES; i++) {
  upsert(a1.local, 'a', `${i}`, 'note', { t: text(i) })
  void n2.put(`${i}`, { t: text(i) })
}
rows.push([`First upload of ${NOTES} notes`, await measure(old, a1.sync), await measure(now, () => a2.sync())])
let b2!: Space
rows.push(['A second device joins', await measure(old, b1.sync), await measure(now, async () => { b2 = await Space.join({ store: c2, disk: new MemoryDisk(), name: 'b', recoveryCode }); new Records(b2) })])
await a2.sync()
upsert(a1.local, 'a', '7', 'note', { t: 'changed' })
void n2.put('7', { t: 'changed' })
rows.push(['Send one edit', await measure(old, a1.sync), await measure(now, () => a2.sync())])
rows.push(['Receive one edit', await measure(old, b1.sync), await measure(now, () => b2.sync())])
rows.push(['Check, nothing new', await measure(old, b1.sync), await measure(now, () => b2.sync())])

const f = (r: Row) => `${String(r.calls).padStart(6)} calls ${r.kb.toFixed(1).padStart(8)} KB ${r.ms.toFixed(0).padStart(5)} ms`
for (const [name, x, y] of rows) console.log(`${name.padEnd(30)} v1 ${f(x)}   v2 ${f(y)}`)
