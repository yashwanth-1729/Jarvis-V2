/**
 * The hardest enemy: not a stranger and not the storage, but someone who holds
 * one of the devices. It is a genuine member with genuine keys, running its own
 * software, and it knows it will be thrown out sooner or later.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryDisk, MemoryStore, Records, Space, type Store } from '../src/index.ts'
import { fromBase64, text, toBase32, toBase64, utf8 } from '../src/bytes.ts'
import { random, sha256, unwrap, wrap } from '../src/crypto.ts'
import { batchPath, signKeyInfo, writeBatch } from '../src/files.ts'
import { deviceFrom, ownerFrom } from '../src/identity.ts'
import { first, join, restart, settle, type Dev, type Note } from './kit.ts'

const parts = (f: Uint8Array) => {
  const n = (f[0] << 16) | (f[1] << 8) | f[2]
  return JSON.parse(text(f.subarray(3, 3 + n)))
}
/** The stolen phone, opened up: its keys are out, and it signs whatever it likes. */
async function crack(d: Dev, store: MemoryStore) {
  await d.space.sync()
  const me = JSON.parse(text(d.disk.data.get('me')!))
  const device = await deviceFrom(fromBase64(me.seed))
  const keys: Record<string, any> = JSON.parse(text(d.disk.data.get('keys')!))
  const id = d.space.id
  const mine = () => [...store.files.keys()].filter((p) => p.includes(`/d/${device.id}/`)).sort().at(-1)!
  const write = async (body: any, head: any = {}) => {
    const last = store.files.get(mine())!
    const n = parts(last).n + 1
    const p = toBase32((await sha256(last)).subarray(0, 20))
    const e = Object.keys(keys)[0]
    const bytes = await writeBatch(device.sign, { s: id, d: device.id, n, p, e, ...head }, fromBase64(keys[e].raw), body)
    store.files.set(`${id}/${batchPath(device.id, n, !!head.c)}`, bytes)
    return n
  }
  return { me, device, keys, write, id }
}
const three = async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('n', { body: 'hello' })
  await a.space.sync()
  const b = await join(a.code, store, 'tablet')
  const phone = await join(a.code, store, 'stolen phone')
  await settle(phone, a, b)
  return { store, a, b, phone, evil: await crack(phone, store) }
}

test('thief: a key planted in someone else’s name is never used after the removal', async () => {
  const { store, a, b, evil } = await three()
  // a key only the thief knows, said to come from the laptop, said to be safe from the thief, and first in the alphabet
  let raw = random(32)
  let id = ''
  for (;;) {
    raw = random(32)
    id = toBase32((await sha256(new Uint8Array([...utf8('sids/2/key'), ...raw]))).subarray(0, 10))
    if (id.startsWith('0')) break
  }
  const to: Record<string, string> = {}
  for (const d of [a, b]) to[d.space.me.id] = await wrap(d.space.me.box.pub, raw, utf8(`${evil.id}/${id}/${d.space.me.id}`), fromBase64(evil.me.pair))
  const sig = await signKeyInfo(evil.device.sign, evil.id, id, [evil.device.id])
  await evil.write({ c: {}, o: {} }, { k: { [id]: { by: a.space.me.id, not: [evil.device.id], sig, to } } })
  await settle(a, b)
  await a.space.revoke(a.code, evil.device.id)
  await a.notes.put('pin', { body: '4071' })
  await settle(a, b)
  await b.notes.put('pin 2', { body: '9999' })
  await settle(a, b)
  for (const d of [a, b]) {
    const last = [...store.files.keys()].filter((p) => p.includes(`/d/${d.space.me.id}/`)).sort().at(-1)!
    assert.notEqual(parts(store.files.get(last)!).e, id, 'sealed with the key the thief planted')
    assert.ok(!(parts(store.files.get(last)!).e in evil.keys))
  }
  assert.equal(b.notes.get('pin')?.body, '4071')
})

test('thief: claiming to have seen batches that do not exist cannot silence the others for good', async () => {
  const { a, b, evil } = await three()
  await evil.write({ c: { [a.space.me.id]: 999_999, [b.space.me.id]: 999_999 }, o: {} })
  await settle(a, b)
  await a.space.revoke(a.code, evil.device.id)
  await a.notes.put('n', { body: 'still here' })
  await settle(a, b)
  assert.equal(b.notes.get('n')?.body, 'still here')
  await b.notes.put('n', { body: 'me too' })
  await settle(b, a)
  assert.equal(a.notes.get('n')?.body, 'me too')
  for (const d of [a, b]) assert.deepEqual((await d.space.sync()).trouble, [])
})

const poison: [string, any, any?][] = [
  ['nothing at all', null],
  ['a list', []],
  ['edits that are not a list', { c: {}, o: { notes: 'x' } }],
  ['an empty edit', { c: {}, o: { notes: [null] } }],
  ['an edit of the wrong shape', { c: {}, o: { notes: [{ r: { a: 1 }, f: 7 }, { r: 'n', f: null, d: 'yes' }, 5] } }],
  ['a device name that is not one', { c: {}, o: { '~': [null, { name: { a: 1 } }, 3] } }],
  ['a vector of nonsense', { c: { a: 'b', c: -1, d: 1.5 }, o: {} }],
  ['a vector with text in it', { c: { '0123456789abcdef': 'soon' }, o: {} }],
  ['a vector that never ends', { c: { '0123456789abcdef': 1e999 }, o: {} }],
  ['no vector', { o: {} }],
  ['names with a meaning in JavaScript', { c: { __proto__x: 1 }, o: { constructor: [1], notes: [{ r: '__proto__', f: { __proto__x: 1, constructor: 2 } }] } }],
  ['a header with broken keys', { c: {}, o: {} }, { k: { x: null, y: { by: 1 }, z: { by: 'q', not: 'no', to: 4 } } }],
  ['a checkpoint with a hole in it', { u: 5, v: null, g: [null] }, { c: 1, p: '' }],
  ['a checkpoint without contents', { u: 'x', v: {} }, { c: 1, p: '' }],
]
for (const [what, body, head] of poison) {
  test(`thief: ${what}, properly signed, does not stop the others`, async () => {
    const { store, a, b, evil } = await three()
    await evil.write(body, head)
    await a.notes.put('n', { body: 'one' })
    await settle(a, b)
    assert.equal(b.notes.get('n')?.body, 'one')
    await a.space.revoke(a.code, evil.device.id)
    await b.notes.put('n', { body: 'two' })
    await settle(b, a)
    assert.equal(a.notes.get('n')?.body, 'two')
    assert.equal(({} as any).x, undefined)
    // and after a restart, and for someone new
    const again = await restart(a)
    await again.space.sync()
    assert.equal(again.notes.get('n')?.body, 'two')
    assert.equal((await join(a.code, store, 'new')).notes.get('n')?.body, 'two')
  })
}

test('thief: a value that claims to come from the future can still be replaced', async () => {
  const { a, b, evil } = await three()
  const n = 3
  await evil.write({ u: 'whatever', v: {}, g: [{ n: 5_000_000, c: {}, o: { notes: [{ r: 'n', f: { body: 'forever' } }] } }] }, { c: 1, p: '', n })
  await settle(a, b)
  await a.notes.put('n', { body: 'gone' })
  await settle(a, b)
  assert.equal(b.notes.get('n')?.body, 'gone')
  assert.deepEqual(b.notes.conflicts('n'), {})
})

test('thief: saying "the tablet already has this key" does not lock the tablet out for good', async () => {
  const { a, b, store, evil } = await three()
  await a.space.revoke(a.code, (await join(a.code, store, 'other')).space.me.id) // makes a new key
  const [id, k] = Object.entries<any>(JSON.parse(text(a.disk.data.get('keys')!))).find(([, k]) => k.not.length)!
  await evil.write({ c: {}, o: {} }, { k: { [id]: { by: k.by, not: k.not, sig: k.sig, to: { [b.space.me.id]: toBase64(random(80)) } } } })
  await settle(a, b)
  await a.space.revoke(a.code, evil.device.id)
  await a.notes.put('n', { body: 'for the tablet' })
  await settle(a, b)
  assert.equal(b.notes.get('n')?.body, 'for the tablet')
})

test('storage: a file invented under my name does not silence me, here or in the next storage', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.space.sync()
  const b = await join(a.code, store)
  await settle(a, b)
  store.files.set(`${a.space.id}/${batchPath(a.space.me.id, 99_999_999)}`, random(300))
  await a.notes.put('n', { body: 'said anyway' })
  await a.space.sync()
  await b.space.sync()
  assert.equal(b.notes.get('n')?.body, 'said anyway')
  const next = new MemoryStore()
  for (const d of [a, b]) d.space.moveTo(next)
  await a.notes.put('n', { body: 'moved' })
  await settle(a, b)
  assert.equal(b.notes.get('n')?.body, 'moved')
  assert.deepEqual((await a.space.sync()).trouble, [])
})

test('storage: hiding a removal from one device does not make it write for the thief', async () => {
  const { store, a, b, evil } = await three()
  await a.space.revoke(a.code, evil.device.id)
  await a.notes.put('n', { body: 'the phone is gone' })
  await a.space.sync()
  // the tablet is shown everything except the note that says who was removed
  const out = [...store.files].filter(([p, f]) => p.includes('/m/') && parts(f).t === 'remove').map(([p]) => p)
  assert.equal(out.length, 1)
  const partial: Store = { list: async (p) => (await store.list(p)).filter((x) => !out.includes(x)), get: async (p) => (out.includes(p) ? null : store.get(p)), create: (p, x) => store.create(p, x), remove: (p) => store.remove(p) }
  b.space.moveTo(partial)
  await b.space.sync()
  await b.notes.put('pin', { body: '4071' })
  await b.space.sync()
  const last = [...store.files.keys()].filter((p) => p.includes(`/d/${b.space.me.id}/`)).sort().at(-1)!
  assert.ok(!(parts(store.files.get(last)!).e in evil.keys), 'the tablet used a key the thief has')
  assert.deepEqual(b.space.devices().filter((d) => d.removed).map((d) => d.id), [evil.device.id])
})

test('storage: junk that looks like my own checkpoint does not make me delete or withhold anything', async () => {
  const store = new MemoryStore()
  const a = await first(store)
  await a.notes.put('n', { body: 'one' })
  await a.space.sync()
  const real = [...store.files.keys()].filter((p) => p.includes(`/d/${a.space.me.id}/`))
  store.files.set(`${a.space.id}/${batchPath(a.space.me.id, 99_999_999, true)}`, random(300))
  await a.notes.put('n', { body: 'two' })
  await a.space.sync()
  for (const p of real) assert.ok(store.files.has(p), `${p} is gone`)
  assert.equal((await join(a.code, store)).notes.get('n')?.body, 'two')
})

test('storage: junk in the place of my next checkpoint does not cost anyone a note', async () => {
  const store = new MemoryStore()
  const a = await first(store, { checkpointEvery: 3 })
  await a.notes.put('n', { body: 'one' })
  await a.space.sync()
  for (const n of [2, 3, 4]) store.files.set(`${a.space.id}/${batchPath(a.space.me.id, n, true)}`, random(300))
  for (const body of ['two', 'three', 'four']) {
    await a.notes.put(body, { body })
    await a.space.sync()
  }
  const b = await join(a.code, store)
  assert.deepEqual(b.notes.ids(), ['four', 'n', 'three', 'two'])
  await a.space.audit()
  await a.space.sync()
  assert.equal(a.space.unsynced, false)
  assert.deepEqual((await a.space.sync()).trouble, [])
})

test('thief: it cannot rewrite its own past in a checkpoint', async () => {
  const { store, a, b, phone, evil } = await three()
  await phone.notes.put('promise', { body: 'I owe you 500' })
  await settle(phone, a, b)
  const mine = [...store.files.keys()].filter((p) => p.includes(`/d/${evil.device.id}/`)).sort()
  const n = parts(store.files.get(mine.at(-1)!)!).n
  const bytes = await writeBatch(evil.device.sign, { s: evil.id, d: evil.device.id, n, p: '', e: Object.keys(evil.keys)[0], c: 1 }, fromBase64(evil.keys[Object.keys(evil.keys)[0]].raw), { u: 'x', v: {}, g: [{ n: 1, c: {}, o: { notes: [{ r: 'promise', f: { body: 'I owe you nothing' } }] } }] })
  store.files.set(`${evil.id}/${batchPath(evil.device.id, n, true)}`, bytes)
  for (const p of mine) store.files.delete(p)
  await settle(a, b)
  for (const d of [a, b, await restart(a), await join(a.code, store, 'new')]) assert.equal(d.notes.get('promise')?.body, 'I owe you 500')
})

test('others’ checkpoints are taken over, so the past does not pile up on any disk', async () => {
  const store = new MemoryStore()
  const a = await first(store, { checkpointEvery: 5 })
  await a.space.sync()
  const b = await join(a.code, store, 'phone', { checkpointEvery: 5 })
  for (let i = 0; i < 40; i++) {
    await a.notes.put('n', { body: `${i}` })
    await a.space.sync()
    await b.space.sync()
  }
  assert.equal(b.notes.get('n')?.body, '39')
  assert.ok([...b.disk.data.keys()].filter((k) => k.startsWith('f/d/')).length < 12)
  assert.equal((await restart(b)).notes.get('n')?.body, '39')
})

test('storage: breaking X25519 one day does not open the files kept until then', async () => {
  const { store, a, b, evil } = await three()
  const friend = await Space.request({ space: a.space.id, store, disk: new MemoryDisk(), name: 'friend' })
  await a.space.approve(a.code, friend.ticket!)
  await friend.sync()
  assert.equal(friend.status, 'member')
  // as if a quantum computer had turned every public key into its private key
  const owner = await ownerFrom(a.code)
  const broken = { owner: owner.box, [a.space.me.id]: a.space.me.box, [b.space.me.id]: b.space.me.box, [friend.me.id]: friend.me.box }
  let tried = 0
  for (const f of store.files.values()) {
    const h = parts(f)
    if (h.w) await assert.rejects(unwrap(friend.me.box, h.w, utf8(`${evil.id}/pair/${h.d}`), new Uint8Array(16)))
    for (const [id, k] of Object.entries<any>(h.k ?? {})) {
      for (const [who, box] of Object.entries(broken)) {
        if (!(who in k.to)) continue
        const bound = utf8(`${evil.id}/${id}/${who}`)
        await assert.rejects(unwrap(box, k.to[who], bound, new Uint8Array(0)))
        assert.equal((await unwrap(box, k.to[who], bound, owner.pair)).length, 32) // the secret half was all that was missing
        tried++
      }
    }
    for (const secret of [owner.pair, fromBase64(evil.me.seed)]) assert.ok(!Buffer.from(f).includes(toBase64(secret)))
  }
  assert.ok(tried >= 4)
})
