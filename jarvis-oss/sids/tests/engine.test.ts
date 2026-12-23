import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Y from 'yjs'
import { bindYjs, MemoryDisk, MemoryStore, Records, Space } from '../src/index.ts'
import { first, join, restart, settle } from './kit.ts'

test('deleting: an edit made elsewhere at the same time wins over the deletion', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('n', { title: 't', body: 'b' })
  await a.space.sync()
  const b = await join(a.code, store)
  await a.notes.delete('n')
  await b.notes.put('n', { body: 'but I was working on this' })
  await settle(a, b)
  for (const d of [a, b]) assert.deepEqual(d.notes.get('n'), { body: 'but I was working on this' })
  await a.notes.delete('n')
  await settle(a, b)
  for (const d of [a, b]) assert.equal(d.notes.get('n'), undefined)
})

test('checkpoints: many edits become one small file, and deleted text leaves the storage', async () => {
  const store = new MemoryStore()
  const a = await first(store, { checkpointEvery: 10 })
  await a.notes.put('old', { body: 'x'.repeat(50_000) })
  await a.space.sync()
  await a.notes.delete('old')
  for (let i = 0; i < 40; i++) {
    await a.notes.put('n', { body: `version ${i}` })
    await a.space.sync()
  }
  const files = [...store.files].filter(([p]) => p.includes('/d/'))
  assert.ok(files.length <= 10, `${files.length} files`)
  assert.ok(files.reduce((n, [, b]) => n + b.length, 0) < 20_000)
  const b = await join(a.code, store)
  assert.equal(b.notes.get('n')?.body, 'version 39')
  assert.equal(b.notes.get('old'), undefined)
  const again = await restart(a)
  assert.equal(again.notes.get('n')?.body, 'version 39')
})

test('Yjs: two people type in the same sentence, offline, and both are kept', async () => {
  const store = new MemoryStore()
  const a = await first(store, { checkpointEvery: 3 })
  const da = new Y.Doc()
  bindYjs(Y, a.space, 'doc', da)
  da.getText('t').insert(0, 'the cat sat')
  await a.space.sync()
  const b = await join(a.code, store)
  const db = new Y.Doc()
  bindYjs(Y, b.space, 'doc', db)
  assert.equal(db.getText('t').toString(), 'the cat sat')
  da.getText('t').insert(4, 'black ')
  db.getText('t').insert(11, ' on the mat')
  await settle(a, b)
  for (const d of [da, db]) assert.equal(d.getText('t').toString(), 'the black cat sat on the mat')
  for (let i = 0; i < 12; i++) {
    da.getText('t').insert(0, `${i} `)
    await a.space.sync()
  }
  const dc = new Y.Doc()
  bindYjs(Y, (await join(a.code, store)).space, 'doc', dc)
  assert.equal(dc.getText('t').toString(), da.getText('t').toString())
})

test('moving house: point a device at another store and everything follows', async () => {
  const [github, bucket] = [new MemoryStore(), new MemoryStore()]
  const a = await first(github)
  await a.notes.put('n', { body: 'hello' })
  await a.space.sync()
  const b = await join(a.code, github)
  await b.notes.put('m', { body: 'there' })
  await settle(b, a)
  a.space.moveTo(bucket)
  await a.space.sync()
  assert.deepEqual((await join(a.code, bucket)).notes.ids(), ['m', 'n'])
})

test('carried by hand: two devices that never share a network', async () => {
  const stick = new MemoryStore()
  const a = await first(stick)
  await a.notes.put('n', { body: 'from the ship' })
  await a.space.sync()
  const b = await join(a.code, stick)
  await b.notes.put('m', { body: 'from the shore' })
  await b.space.sync()
  await a.space.sync()
  assert.deepEqual(a.notes.all(), b.notes.all())
})

test('sync calls that overlap are safe, and the last one always sends the last edit', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  const calls: Promise<unknown>[] = []
  for (let i = 0; i < 30; i++) {
    void a.notes.put('n', { body: `${i}` })
    calls.push(a.space.sync())
  }
  await Promise.all(calls)
  assert.equal((await join(a.code, store)).notes.get('n')?.body, '29')
})

test('nothing to do costs one listing', async () => {
  const real = new MemoryStore()
  let calls = 0
  const store = { list: (p: string) => (calls++, real.list(p)), get: (p: string) => (calls++, real.get(p)), create: (p: string, b: Uint8Array) => (calls++, real.create(p, b)), remove: (p: string) => (calls++, real.remove(p)) }
  const a = await first(store)
  await a.notes.put('n', { body: 'x' })
  await a.space.sync()
  calls = 0
  await a.space.sync()
  assert.equal(calls, 1)
})

test('screens are told when something changes, and only then', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.space.sync()
  const b = await join(a.code, store)
  await settle(a, b)
  let told = 0
  b.notes.onChange(() => told++)
  await b.space.sync()
  assert.equal(told, 0)
  await a.notes.put('n', { body: 'x' })
  await a.space.sync()
  await b.space.sync()
  assert.equal(told, 1)
})

test('records keep any JSON, and two kinds of data share one space', async () => {
  const store = new MemoryStore()
  const { space, recoveryCode } = await Space.create({ store, disk: new MemoryDisk(), name: 'x' })
  const tasks = new Records<{ done: boolean; tags: string[]; at: { h: number } }>(space, 'tasks')
  const config = new Records(space, 'config')
  await tasks.put('1', { done: false, tags: ['a', 'ü', '😀'], at: { h: 6 } })
  await config.put('__proto__', { constructor: 'fine' })
  await space.sync()
  const s2 = await Space.join({ store, disk: new MemoryDisk(), name: 'y', recoveryCode })
  assert.deepEqual(new Records(s2, 'tasks').get('1'), { done: false, tags: ['a', 'ü', '😀'], at: { h: 6 } })
  assert.deepEqual(new Records(s2, 'config').ids(), ['__proto__'])
})

test('the journal: edits survive a power cut at every single moment around a sync, and none comes twice', async () => {
  class CutDisk extends MemoryDisk {
    left = Infinity
    override async save(b: Map<string, Uint8Array | null>) {
      if (this.left-- <= 0) throw new Error('power cut')
      await super.save(b)
    }
  }
  for (let left = 0; left < 8; left++) {
    const store = new MemoryStore()
    const disk = new CutDisk()
    const { space, recoveryCode } = await Space.create({ store, disk, name: 'x' })
    const notes = new Records(space)
    await notes.put('a', { t: 1 })
    await notes.put('b', { t: 1 })
    disk.left = left
    const syncing = space.sync().catch(() => {})
    const typed = notes.put('b', { t: 2 }).then(() => true, () => false)
    await syncing
    const kept = await typed
    disk.left = Infinity
    const again = (await Space.open({ store, disk }))!
    const after = new Records(again)
    assert.deepEqual(after.get('a'), { t: 1 })
    if (kept) assert.deepEqual(after.get('b'), { t: 2 })
    await again.sync()
    // someone else changes both. If an old edit were still in the journal, it would now come back and win
    const other = await Space.join({ store, disk: new MemoryDisk(), name: 'y', recoveryCode })
    const theirs = new Records(other)
    assert.deepEqual(theirs.get('a'), { t: 1 })
    await theirs.put('a', { t: 9 })
    await theirs.put('b', { t: 9 })
    await other.sync()
    assert.deepEqual([...disk.data.keys()].filter((k) => k.startsWith('p/')), [])
    const third = (await Space.open({ store, disk }))!
    await third.sync()
    const end = new Records(third)
    assert.deepEqual([end.get('a'), end.get('b'), end.conflicts('a'), end.conflicts('b')], [{ t: 9 }, { t: 9 }, {}, {}])
  }
})

test('the journal: ten thousand edits offline are quick, few on disk, and all there', async () => {
  let saves = 0
  class CountingDisk extends MemoryDisk {
    override async save(b: Map<string, Uint8Array | null>) {
      saves++
      await super.save(b)
    }
  }
  const disk = new CountingDisk()
  const store = new MemoryStore()
  const { space } = await Space.create({ store, disk, name: 'x' })
  const notes = new Records(space)
  saves = 0
  const started = performance.now()
  await Promise.all(Array.from({ length: 10_000 }, (_, i) => notes.put(`${i % 500}`, { t: i })))
  assert.ok(performance.now() - started < 2000)
  assert.ok(saves <= 2, `${saves} saves`)
  for (let i = 0; i < 5000; i++) await notes.put('one', { t: i })
  const again = new Records((await Space.open({ store, disk }))!)
  assert.equal(again.ids().length, 501)
  assert.deepEqual([again.get('one'), again.get('499')], [{ t: 4999 }, { t: 9999 }])
  assert.ok([...disk.data.keys()].filter((k) => k.startsWith('p/')).length <= 2001)
})

test('a disk that fails once loses nothing and repeats nothing', async () => {
  class Moody extends MemoryDisk {
    fail = 0
    override async save(b: Map<string, Uint8Array | null>) {
      if (this.fail-- > 0) throw new Error('disk busy')
      await super.save(b)
    }
  }
  const store = new MemoryStore()
  const disk = new Moody()
  const { space, recoveryCode } = await Space.create({ store, disk, name: 'x' })
  const notes = new Records(space)
  await notes.put('a', { t: 1 })
  disk.fail = 1
  await space.sync().catch(() => {})
  await space.sync()
  await space.sync()
  const other = await Space.join({ store, disk: new MemoryDisk(), name: 'y', recoveryCode })
  const theirs = new Records(other)
  assert.deepEqual(theirs.get('a'), { t: 1 })
  await theirs.put('a', { t: 2 })
  await other.sync()
  const again = (await Space.open({ store, disk }))!
  await again.sync()
  assert.deepEqual(new Records(again).get('a'), { t: 2 })
})

test('live: edits travel by themselves, junk is cleared away, and stop means stop', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.space.sync()
  const b = await join(a.code, store)
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10))
    assert.ok(ok())
  }
  const live = [a, b].map((d) => d.space.live({ busy: 10, idle: 40 }))
  await a.notes.put('n', { body: 'one' })
  await until(() => b.notes.get('n')?.body === 'one')
  const junk = `${a.space.id}/d/${a.space.me.id}/99999999c`
  store.files.set(junk, new Uint8Array(200))
  await until(() => !store.files.has(junk))
  live.forEach((l) => l.stop())
  await new Promise((r) => setTimeout(r, 80))
  await a.notes.put('n', { body: 'two' })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(b.notes.get('n')?.body, 'one')
})
