/**
 * Version 1 and version 2 live through the same histories. Only everyday
 * trouble here: three devices edit offline, sync, keep typing while syncing,
 * and sometimes lose power in the middle. The store itself is perfect and
 * honest. Afterwards everybody syncs, and we count two things:
 *
 *   lost   an edit that is gone although nobody who saw it replaced it
 *   stuck  a device that can no longer sync, however often it tries
 *
 *   node tests/versus.ts [runs]
 */
import { importAesKey } from '../../sldt/src/crypto.ts'
import { InMemoryStore, type Store as OldStore } from '../../sldt/src/store.ts'
import { initialSyncState, syncOnce, upsert, type LocalObjectSet, type SyncState } from '../../sldt/src/sync.ts'
import { MemoryDisk, MemoryStore, Records, Space, type Store } from '../src/index.ts'

type Device = { on: boolean; put(id: string, v: string): void; seen(id: string): string[]; sync(cutAfter: number, meanwhile: () => void): Promise<boolean> }

function dice(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pause = () => new Promise<void>((r) => setImmediate(r))
class PowerCut extends Error {}
const wire = (left: { n: number }, off: () => void) => async () => {
  await pause()
  if (left.n-- > 0) return
  off()
  throw new PowerCut()
}

async function oldWorld(n: number): Promise<Device[]> {
  const store = new InMemoryStore()
  const keys = { encryptionKey: await importAesKey(crypto.getRandomValues(new Uint8Array(32))), authKey: crypto.getRandomValues(new Uint8Array(32)) }
  return Array.from({ length: n }, (_, i) => {
    const deviceId = `device-${i}`
    let local: LocalObjectSet = new Map()
    let state: SyncState = initialSyncState()
    let disk = structuredClone([...local])
    const device: Device = {
      on: true,
      put(id, v) {
        upsert(local, deviceId, id, 'note', { v })
        disk = structuredClone([...local]) // kinder than the real client, which saves only after a sync
      },
      seen: (id) => (local.has(id) ? [(local.get(id)!.payload as { v: string }).v] : []),
      async sync(cutAfter, meanwhile) {
        const left = { n: cutAfter }
        const tick = wire(left, () => (device.on = false))
        const s: OldStore = { get: async (p) => (await tick(), store.get(p)), put: async (p, c, v) => (await tick(), store.put(p, c, v)) }
        const going = syncOnce({ store: s, ...keys, deviceId, local, state, retryBackoffMs: () => 0 })
        meanwhile()
        try {
          state = (await going).state
          disk = structuredClone([...local])
          return true
        } catch (e) {
          if (e instanceof PowerCut) local = new Map(structuredClone(disk)) // power back on: what the disk says
          else disk = structuredClone([...local])
          device.on = true
          return false
        }
      },
    }
    return device
  })
}

async function newWorld(n: number): Promise<Device[]> {
  const real = new MemoryStore()
  const make = async (code: string | null) => {
    const disk = new MemoryDisk()
    const left = { n: Infinity }
    let device: Device | null = null
    const tick = wire(left, () => device && (device.on = false))
    const store: Store = { list: async (p) => (await tick(), real.list(p)), get: async (p) => (await tick(), real.get(p)), create: async (p, b) => (await tick(), real.create(p, b)), remove: async (p) => (await tick(), real.remove(p)) }
    let space: Space
    let recoveryCode = code!
    if (code) space = await Space.join({ store, disk, name: 'x', recoveryCode: code })
    else ({ space, recoveryCode } = await Space.create({ store, disk, name: 'x' }))
    await space.sync()
    let notes = new Records<{ v: string }>(space)
    device = {
      on: true,
      put: (id, v) => void notes.put(id, { v }),
      seen: (id) => (notes.get(id) ? [notes.get(id)!.v, ...((notes.conflicts(id).v ?? []) as string[])] : []),
      async sync(cutAfter, meanwhile) {
        left.n = cutAfter
        const going = space.sync()
        meanwhile()
        try {
          await going
          return true
        } catch (e) {
          if (!(e instanceof PowerCut)) throw e
          left.n = Infinity
          space = (await Space.open({ store, disk }))!
          notes = new Records(space)
          device!.on = true
          return false
        }
      },
    }
    return { device, recoveryCode }
  }
  const a = await make(null)
  const out = [a.device]
  for (let i = 1; i < n; i++) out.push((await make(a.recoveryCode)).device)
  return out
}

async function live(world: (n: number) => Promise<Device[]>, seed: number, careful: boolean, steps = 40) {
  const d = dice(seed)
  const devices = await world(3)
  const slot = new Map<string, string>()
  const replaced = new Set<string>()
  let token = 0
  const write = (dev: Device) => {
    const id = `note ${Math.floor(d() * 6)}`
    const v = `${++token}`
    for (const x of dev.seen(id)) replaced.add(x)
    slot.set(v, id)
    dev.put(id, v)
  }
  for (let i = 0; i < steps; i++) {
    const dev = devices[Math.floor(d() * 3)]
    if (careful) await dev.sync(Infinity, () => {}) // never two people at once: catch up first, send right after
    const only = d() < 0.55
    if (only) write(dev)
    if (!only || careful) {
      const cut = d() < 0.08 ? Math.floor(d() * 6) : Infinity
      const typing = d() < 0.2
      const wait = Math.floor(d() * 6)
      let busy: Promise<void> = Promise.resolve()
      await dev.sync(cut, () => {
        if (typing) busy = (async () => { for (let k = 0; k < wait || !dev.on; k++) await pause(); write(dev) })() // nobody types on a machine that is off
      })
      await busy
    }
  }
  let ok: boolean[] = []
  for (let i = 0; i < 5; i++) {
    ok = []
    for (const dev of devices) ok.push(await dev.sync(Infinity, () => {}))
  }
  const alive = new Set(devices.flatMap((dev) => [...slot.values()].flatMap((id) => dev.seen(id))))
  const agree = new Set(devices.map((dev) => JSON.stringify([...new Set(slot.values())].sort().map((id) => dev.seen(id)[0])))).size === 1
  return { edits: slot.size, lost: [...slot.keys()].filter((v) => !alive.has(v) && !replaced.has(v)).length, stuck: ok.some((x) => !x), agree }
}

const runs = Number(process.argv[2] ?? 1000)
for (const [title, careful] of [['Several people, or several devices offline at once', false], ['One careful person: always syncs before and after typing', true]] as const) {
  console.log(`\n${title}`)
  for (const [name, world] of [['version 1', oldWorld], ['version 2', newWorld]] as const) {
    const t = { edits: 0, lost: 0, lossy: 0, stuck: 0, split: 0 }
    for (let s = 1; s <= runs; s++) {
      const r = await live(world, s, careful)
      t.edits += r.edits
      t.lost += r.lost
      t.lossy += Number(r.lost > 0)
      t.stuck += Number(r.stuck)
      t.split += Number(!r.agree)
    }
    const pc = (n: number) => `${((100 * n) / runs).toFixed(1)}%`
    console.log(`  ${name}: ${t.lost} of ${t.edits} edits lost silently (${((100 * t.lost) / t.edits).toFixed(1)}%), in ${pc(t.lossy)} of ${runs} histories. A device stuck for good: ${pc(t.stuck)}. Devices disagree at the end: ${pc(t.split)}.`)
  }
}
