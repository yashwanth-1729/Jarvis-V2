/** Everything that went wrong in version 1, each reproduced against it first (see FLAWS.md), now held as a promise. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryDisk, MemoryStore, Records, Space } from '../src/index.ts'
import { dying, first, join, restart, settle, slow } from './kit.ts'

test('1. text typed while a sync is running is kept, and arrives', async () => {
  for (let delay = 0; delay < 40; delay += 3) {
    const store = new MemoryStore()
    const a = await first(slow(store))
    void a.notes.put('n', { body: 'first' })
    const going = a.space.sync()
    await new Promise((r) => setTimeout(r, delay))
    void a.notes.put('n', { body: 'first, and more typed meanwhile' })
    await going
    assert.equal(a.notes.get('n')?.body, 'first, and more typed meanwhile')
    await a.space.sync()
    const b = await join(a.code, store)
    assert.equal(b.notes.get('n')?.body, 'first, and more typed meanwhile')
  }
})

test('2. a device that dies in the middle of a save, at any point, harms nobody', async () => {
  for (let calls = 0; calls < 9; calls++) {
    const store = new MemoryStore()
    const a = await first(store)
    await a.notes.put('n', { body: 'v1' })
    await a.space.sync()
    const b = await join(a.code, store)
    await a.notes.put('n', { body: 'v2' })
    a.space.moveTo(dying(store, calls))
    await a.space.sync().catch(() => {})
    // the laptop never comes back
    await b.notes.put('n', { title: 'from the phone' })
    await b.notes.put('other', { body: 'unrelated' })
    assert.deepEqual((await b.space.sync()).trouble, [])
    const c = await join(a.code, store)
    assert.equal(c.notes.get('n')?.title, 'from the phone')
    assert.equal(c.notes.get('other')?.body, 'unrelated')
    assert.match(c.notes.get('n')!.body, /v1|v2/)
  }
})

test('3. an app killed at any point of its very first sync carries on after a restart', async () => {
  for (let calls = 0; calls < 6; calls++) {
    const store = new MemoryStore()
    const a = await first(dying(store, calls))
    await a.notes.put('n', { body: 'hello' })
    await a.space.sync().catch(() => {})
    const again = await restart(a, store)
    await again.space.sync()
    assert.equal(again.space.unsynced, false)
    assert.equal((await join(a.code, store)).notes.get('n')?.body, 'hello')
  }
})

test('4. a store that deletes or rolls back files gets them back', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  for (let i = 0; i < 5; i++) {
    await a.notes.put(`n${i}`, { body: `${i}` })
    await a.space.sync()
  }
  const b = await join(a.code, store)
  const old = new Map([...store.files].slice(0, 3))
  store.files = new Map(old) // the store goes back in time
  const report = await b.space.sync()
  assert.ok(report.restored >= 3)
  assert.equal((await join(a.code, store)).notes.ids().length, 5)
  store.files.clear() // and now it loses everything
  await a.space.sync()
  await b.space.sync()
  assert.equal((await join(a.code, store)).notes.ids().length, 5)
})

test('5. a store that shows two devices two histories is caught as soon as they meet', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('n', { body: 'base' })
  await a.space.sync()
  const b = await join(a.code, store)
  await settle(a, b)
  assert.equal(await a.space.fingerprint(), await b.space.fingerprint())
  const other = new MemoryStore()
  other.files = new Map(store.files)
  b.space.moveTo(other) // from now on the store lies to the phone
  await a.notes.put('x', { body: 'only on the laptop' })
  await b.notes.put('y', { body: 'only on the phone' })
  await a.space.sync()
  await b.space.sync()
  assert.notEqual(await a.space.fingerprint(), await b.space.fingerprint()) // comparing nine digits shows it
  b.space.moveTo(store)
  await settle(a, b)
  for (const d of [a, b]) assert.deepEqual(d.notes.ids(), ['n', 'x', 'y']) // and nothing was lost
  assert.equal(await a.space.fingerprint(), await b.space.fingerprint())
})

test('6. a file the store keeps back is noticed, because later files mention it', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('n', { body: '1' })
  await a.space.sync()
  const b = await join(a.code, store)
  await b.notes.put('n', { body: '2' })
  await b.space.sync()
  await a.space.sync()
  await a.notes.put('n', { body: '3' })
  await a.space.sync()
  const hidden = [...store.files.keys()].find((p) => p.includes(b.space.me.id) && p.includes('/d/'))!
  const bytes = store.files.get(hidden)!
  store.files.delete(hidden)
  const c = await join(a.code, store)
  assert.ok((await c.space.sync()).trouble.some((t) => t.kind === 'hidden' && t.device === b.space.me.id))
  store.files.set(hidden, bytes)
  assert.deepEqual((await c.space.sync()).trouble, [])
  assert.equal(c.notes.get('n')?.body, '3')
})

test('7. two people edit the same note: different fields merge, same field keeps both', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('n', { title: 'plan', body: 'draft' })
  await a.space.sync()
  const b = await join(a.code, store)
  await a.notes.put('n', { body: 'an hour of writing on the laptop' })
  await b.notes.put('n', { title: 'Plan!', body: 'a quick fix on the phone' })
  await settle(a, b)
  for (const d of [a, b]) {
    assert.equal(d.notes.get('n')?.title, 'Plan!')
    assert.deepEqual(d.notes.conflicts('n').body?.toSorted(), ['a quick fix on the phone', 'an hour of writing on the laptop'])
  }
  assert.deepEqual(a.notes.get('n'), b.notes.get('n'))
  await b.notes.put('n', { body: 'both, merged by hand' })
  await settle(a, b)
  assert.deepEqual(a.notes.conflicts('n'), {})
  assert.equal(a.notes.get('n')?.body, 'both, merged by hand')
})

test('8. two copies of one device (a restored backup) both keep their edits', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('n', { body: 'start' })
  await a.space.sync()
  const copy = new MemoryDisk()
  copy.data = await a.disk.load()
  const twin = await restart({ ...a, disk: copy })
  await a.notes.put('n', { body: 'from the original' })
  await twin.notes.put('n', { body: 'from the copy' })
  await a.space.sync()
  await twin.space.sync()
  await settle(a, twin)
  assert.deepEqual([a.notes.get('n')!.body, ...a.notes.conflicts('n').body].toSorted().filter((v, i, l) => v !== l[i - 1]), ['from the copy', 'from the original'])
  assert.deepEqual(a.notes.get('n'), twin.notes.get('n'))
})

test('9. losing a race is not reported as damage', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.space.sync()
  const all = [a, ...(await Promise.all(['b', 'c', 'd'].map((n) => join(a.code, store, n))))]
  for (let i = 0; i < 5; i++) {
    all.forEach((d, k) => void d.notes.put(`n${i}`, { body: `${k}` }))
    for (const r of await Promise.all(all.map((d) => d.space.sync()))) assert.equal(r.trouble.filter((t) => t.kind === 'forged').length, 0)
  }
  await settle(...all)
  assert.equal(new Set(all.map((d) => JSON.stringify(d.notes.all()))).size, 1)
})

test('10. an edit is on this disk before anything is synced', async () => {
  const a = await first()
  await a.notes.put('n', { body: 'typed on a train' })
  assert.equal((await restart(a)).notes.get('n')?.body, 'typed on a train')
})

test('11. two accounts never mix', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  const b = await first(store)
  await a.notes.put('n', { body: 'mine' })
  await b.notes.put('n', { body: 'yours' })
  await settle(a, b)
  assert.equal(a.notes.get('n')?.body, 'mine')
  assert.equal(b.notes.get('n')?.body, 'yours')
  await assert.rejects(b.space.revoke(a.code, b.space.me.id), /different space/)
})

test('12. a stranger looking at the storage learns no names, kinds, counts or deletions', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('salary-2026', { title: 'SECRET-TITLE', body: 'SECRET-BODY' })
  await a.notes.delete('old-note')
  await a.space.sync()
  const seen = [...store.files].map(([p, b]) => p + Buffer.from(b).toString('latin1')).join('\n')
  for (const word of ['salary', 'SECRET', 'notes', 'old-note', 'laptop', 'title', 'body']) assert.ok(!seen.includes(word), word)
})

test('13. a thousand notes are one file, not a thousand and one', async () => {
  let writes = 0
  const real = new MemoryStore()
  const a = await first({ list: (p) => real.list(p), get: (p) => real.get(p), create: (p, b) => (writes++, real.create(p, b)), remove: (p) => real.remove(p) })
  for (let i = 0; i < 1000; i++) void a.notes.put(`${i}`, { body: `note number ${i}` })
  await a.space.sync()
  assert.equal(writes, 2) // the device itself, and its batch
  assert.equal((await join(a.code, real)).notes.ids().length, 1000)
})

test('the unattached: data of a kind this version does not know is carried along untouched', async () => {
  const store = new MemoryStore()
  const a = await first(store, { checkpointEvery: 2 })
  const later = new Records(a.space, 'something new')
  await later.put('x', { a: 1 })
  const disk = new MemoryDisk()
  await a.space.sync()
  const old = await Space.join({ store, disk, name: 'old app', recoveryCode: a.code, checkpointEvery: 1 })
  await old.sync()
  const b = await Space.join({ store, disk: new MemoryDisk(), name: 'new app', recoveryCode: a.code })
  assert.deepEqual(new Records(b, 'something new').get('x'), { a: 1 })
})
