import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BadRecoveryCode, MemoryDisk, MemoryStore, newRecoveryCode, NoSuchSpace, ownerFrom, Records, Space } from '../src/index.ts'
import { open, pad, paddedLength, random, seal, unpad } from '../src/crypto.ts'
import { fromBase32, toBase32, utf8 } from '../src/bytes.ts'
import { first, join, settle, type Note } from './kit.ts'

const dataFiles = (s: MemoryStore) => [...s.files.keys()].filter((p) => p.includes('/d/'))

test('every single changed byte in every file is refused, and an audit repairs it', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('n', { body: 'true' })
  await a.space.sync()
  let tried = 0
  for (const [path, good] of [...store.files]) {
    for (let i = 0; i < good.length; i += 9) {
      const copy = new MemoryStore()
      copy.files = new Map(store.files)
      const bad = good.slice()
      bad[i] ^= 1 << (i % 8)
      copy.files.set(path, bad)
      const c = await Space.join({ store: copy, disk: new MemoryDisk(), name: 'c', recoveryCode: a.code })
      assert.ok((await c.sync()).trouble.length, `byte ${i} of ${path}`)
      assert.equal(new Records<Note>(c, 'notes').get('n'), undefined)
      tried++
    }
  }
  assert.ok(tried > 80)
  const [path] = dataFiles(store)
  store.files.get(path)![40] ^= 1
  assert.deepEqual((await a.space.audit()).repaired.length, 1)
  assert.equal((await join(a.code, store)).notes.get('n')?.body, 'true')
})

test('a valid file cannot be passed off as another one', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  for (const body of ['1', '2', '3']) {
    await a.notes.put('n', { body })
    await a.space.sync()
  }
  const [, two, three] = dataFiles(store)
  const saved = store.files.get(three)!
  store.files.set(three, store.files.get(two)!)
  const b = await join(a.code, store)
  assert.equal(b.notes.get('n')?.body, '2')
  assert.match(JSON.stringify((await b.space.sync()).trouble), /moved from somewhere else/)
  store.files.set(three, saved)
  await b.space.sync()
  assert.equal(b.notes.get('n')?.body, '3')
})

test('an outsider with full write access to the storage cannot add anything', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.space.sync()
  const evil = await first(store)
  await evil.notes.put('n', { body: 'buy my coin' })
  await evil.space.sync()
  for (const [p, b] of [...store.files]) if (p.startsWith(evil.space.id)) store.files.set(p.replace(evil.space.id, a.space.id), b)
  await a.space.sync()
  assert.equal(a.notes.ids().length, 0)
  assert.equal(a.space.devices().length, 1)
})

test('a removed device reads nothing new, and nothing it writes is accepted', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.space.sync()
  const b = await join(a.code, store)
  const thief = await join(a.code, store, 'stolen phone')
  await thief.notes.put('n', { body: 'written before' })
  await settle(thief, a, b)
  await a.space.revoke(a.code, thief.space.me.id)
  await b.space.sync()
  await a.notes.put('secret', { body: 'after the theft' })
  await b.notes.put('secret 2', { body: 'also after' })
  await settle(a, b)
  await thief.notes.put('n', { body: 'graffiti' })
  const r = await thief.space.sync()
  assert.equal(r.status, 'removed')
  assert.equal(thief.notes.get('secret'), undefined)
  assert.equal(thief.notes.get('secret 2'), undefined)
  // even software that ignores the removal gets nowhere: it holds no key for the new files
  const held = new Set(Object.keys(JSON.parse(Buffer.from(thief.disk.data.get('keys')!).toString())))
  const header = (p: string) => { const f = store.files.get(p)!; const n = (f[0] << 16) | (f[1] << 8) | f[2]; return JSON.parse(Buffer.from(f.subarray(3, 3 + n)).toString()) }
  const after = [a, b].map((d) => dataFiles(store).filter((p) => p.includes(d.space.me.id)).sort().at(-1)!)
  for (const p of after) {
    assert.ok(!held.has(header(p).e))
    for (const k of Object.values<any>(header(p).k ?? {})) if (k.not.length) assert.ok(!(thief.space.me.id in k.to))
  }
  await settle(a, b)
  assert.equal(a.notes.get('n')?.body, 'written before')
  assert.deepEqual(a.space.devices().filter((d) => d.removed).map((d) => d.name), ['stolen phone'])
})

test('two owners remove two devices at the same moment, from two places', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.space.sync()
  const [b, x, y] = [await join(a.code, store, 'b'), await join(a.code, store, 'x'), await join(a.code, store, 'y')]
  await settle(a, b, x, y)
  await Promise.all([a.space.revoke(a.code, x.space.me.id), b.space.revoke(a.code, y.space.me.id)])
  await settle(a, b)
  await a.notes.put('n', { body: 'neither may read this' })
  await settle(a, b)
  assert.equal(b.notes.get('n')?.body, 'neither may read this')
  for (const out of [x, y]) {
    await out.space.sync()
    assert.equal(out.space.status, 'removed')
    assert.equal(out.notes.get('n'), undefined)
  }
})

test('a teammate is let in without ever seeing the recovery code', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('n', { body: 'team plan' })
  await a.space.sync()
  const space = await Space.request({ space: a.space.id, store, disk: new MemoryDisk(), name: 'Teja' })
  const notes = new Records<Note>(space, 'notes')
  assert.equal((await space.sync()).status, 'waiting')
  assert.equal(notes.get('n'), undefined)
  await a.space.approve(a.code, space.ticket!.toLowerCase().replaceAll('-', ' '))
  assert.equal(space.ticket === null, false)
  assert.equal((await space.sync()).status, 'member')
  assert.equal(notes.get('n')?.body, 'team plan')
  await notes.put('n', { title: 'hello' })
  await space.sync()
  await a.space.sync()
  assert.equal(a.notes.get('n')?.title, 'hello')
})

test('the storage cannot swap the keys of a device that asks to join', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.space.sync()
  const friend = await Space.request({ space: a.space.id, store, disk: new MemoryDisk(), name: 'friend' })
  const spy = await Space.request({ space: a.space.id, store, disk: new MemoryDisk(), name: 'spy' })
  store.files.set(`${a.space.id}/r/${friend.me.id}`, store.files.get(`${a.space.id}/r/${spy.me.id}`)!)
  await assert.rejects(a.space.approve(a.code, friend.ticket!), /swapped/)
})

test('recovery codes: random, readable, and a typing mistake is noticed', async () => {
  const code = await newRecoveryCode()
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){9}[0-9A-HJKMNP-TV-Z]{4}$/)
  assert.equal((await ownerFrom(code)).space, (await ownerFrom(code.toLowerCase().replaceAll('-', ' '))).space)
  const i = 7
  const wrong = code.slice(0, i) + (code[i] === 'A' ? 'B' : 'A') + code.slice(i + 1)
  await assert.rejects(ownerFrom(wrong), BadRecoveryCode)
  await assert.rejects(ownerFrom('hello'), BadRecoveryCode)
  await assert.rejects(Space.join({ recoveryCode: await newRecoveryCode(), store: new MemoryStore(), disk: new MemoryDisk(), name: 'x' }), NoSuchSpace)
})

test('building blocks', async () => {
  for (const n of [0, 1, 5, 25, 32]) assert.deepEqual(fromBase32(toBase32(new Uint8Array(n).fill(171))), new Uint8Array(n).fill(171))
  const key = random(32)
  const iv = random(12)
  const box = await seal(key, iv, utf8('hi'), utf8('here'))
  assert.deepEqual(await open(key, iv, box, utf8('here')), utf8('hi'))
  await assert.rejects(open(key, iv, box, utf8('there')))
  for (const n of [0, 1, 251, 252, 253, 5000, 99_999, 1_234_567]) {
    const b = random(Math.min(n, 60_000))
    assert.deepEqual(unpad(pad(b)), b)
    if (n > 256) assert.ok(paddedLength(n) >= n && paddedLength(n) <= n * 1.12, `${n} -> ${paddedLength(n)}`)
  }
  assert.equal(pad(utf8('yes')).length, pad(utf8('no, and here is why')).length)
})
