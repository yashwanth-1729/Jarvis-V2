import { MemoryDisk, MemoryStore, Records, Space, type Store } from '../src/index.ts'

export type Note = { title: string; body: string }
export type Dev = { space: Space; notes: Records<Note>; disk: MemoryDisk; store: Store }

export async function first(store: Store = new MemoryStore(), o: { checkpointEvery?: number } = {}): Promise<Dev & { code: string }> {
  const disk = new MemoryDisk()
  const { space, recoveryCode } = await Space.create({ store, disk, name: 'laptop', ...o })
  return { space, notes: new Records<Note>(space, 'notes'), disk, store, code: recoveryCode }
}
export async function join(code: string, store: Store, name = 'phone', o: { checkpointEvery?: number } = {}): Promise<Dev> {
  const disk = new MemoryDisk()
  const space = await Space.join({ store, disk, name, recoveryCode: code, ...o })
  return { space, notes: new Records<Note>(space, 'notes'), disk, store }
}
export async function restart(d: Dev, store = d.store): Promise<Dev> {
  const space = (await Space.open({ store, disk: d.disk }))!
  return { space, notes: new Records<Note>(space, 'notes'), disk: d.disk, store }
}
export const settle = async (...all: Dev[]) => {
  for (let i = 0; i < 3; i++) for (const d of all) await d.space.sync()
}
/** A store whose every call takes a little while, so other things can happen meanwhile. */
export const slow = (s: Store, ms = 4): Store => {
  const wait = () => new Promise((r) => setTimeout(r, ms))
  return { list: async (p) => (await wait(), s.list(p)), get: async (p) => (await wait(), s.get(p)), create: async (p, b) => (await wait(), s.create(p, b)), remove: async (p) => (await wait(), s.remove(p)) }
}
/** A store that works for `n` more calls and then is unreachable. */
export const dying = (s: Store, n: number): Store => {
  const live = () => {
    if (n-- <= 0) throw new Error('connection lost')
  }
  return { list: async (p) => (live(), s.list(p)), get: async (p) => (live(), s.get(p)), create: async (p, b) => (live(), s.create(p, b)), remove: async (p) => (live(), s.remove(p)) }
}
