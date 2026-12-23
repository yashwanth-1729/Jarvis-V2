/** One set of promises, checked against every kind of storage. The HTTP ones talk to small stand-in servers on this machine. */
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join as at } from 'node:path'
import { after, test } from 'node:test'
import 'fake-indexeddb/auto'
import { AlreadyExists, ForgetfulStore, GitHubStore, IndexedDbDisk, MemoryStore, Records, S3Store, serve as answer, Space, WebDavStore, WebStore, type Disk, type Store } from '../src/index.ts'
import { FolderDisk } from '../src/disks/folder.ts'
import { FolderStore } from '../src/stores/folder.ts'
import { signV4 } from '../src/stores/s3.ts'
import { first, join, settle, type Dev } from './kit.ts'

const cleanup: (() => unknown)[] = []
after(async () => {
  for (const f of cleanup) await f()
})
const folder = async () => {
  const d = await mkdtemp(at(tmpdir(), 'sids-'))
  cleanup.push(() => rm(d, { recursive: true, force: true }))
  return d
}
type Files = Map<string, Buffer>
async function serve(handle: (req: IncomingMessage, body: Buffer, res: ServerResponse, files: Files, url: URL) => void) {
  const files: Files = new Map()
  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (d) => parts.push(d)).on('end', () => handle(req, Buffer.concat(parts), res, files, new URL(req.url!, 'http://x')))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  cleanup.push(() => server.close())
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

const S3KEYS = { region: 'eu-west-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'not-a-real-secret' }
const s3 = async () => {
  const url = await serve(async (req, body, res, files, u) => {
    // like the real thing: work out the signature independently from what arrived, and compare
    const names = /SignedHeaders=([^,]+)/.exec(req.headers.authorization!)![1].split(';').filter((n) => !['host', 'x-amz-date', 'x-amz-content-sha256'].includes(n))
    const stamp = String(req.headers['x-amz-date'])
    const now = new Date(stamp.replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, '$1-$2-$3T$4:$5:$6Z'))
    const good = await signV4({ ...S3KEYS, method: req.method!, url: new URL(`http://${req.headers.host}${req.url}`), headers: Object.fromEntries(names.map((n) => [n, String(req.headers[n])])), body: new Uint8Array(body), now })
    if (good.authorization !== req.headers.authorization) return void res.writeHead(403).end('<Error><Code>SignatureDoesNotMatch</Code></Error>')
    const key = decodeURIComponent(u.pathname.slice('/bucket/'.length))
    if (req.method === 'GET' && u.searchParams.has('list-type')) {
      const all = [...files.keys()].filter((k) => k.startsWith(u.searchParams.get('prefix')!)).sort()
      const from = Number(u.searchParams.get('continuation-token') ?? 0)
      const next = from + 2 < all.length ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ''
      return void res.end(`<ListBucketResult>${all.slice(from, from + 2).map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}${next}</ListBucketResult>`)
    }
    if (req.method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && files.has(key)) return void res.writeHead(412).end()
      files.set(key, body)
      return void res.end()
    }
    if (req.method === 'DELETE') return void (files.delete(key), res.writeHead(204).end())
    files.has(key) ? res.end(files.get(key)) : res.writeHead(404).end()
  })
  return new S3Store({ url: `${url}/bucket`, ...S3KEYS })
}
const github = async () => {
  let clash = 0
  const url = await serve((req, body, res, files, u) => {
    const json = (status: number, b: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(b))
    const path = decodeURIComponent(u.pathname)
    if (path.startsWith('/repos/me/data/git/trees/main:')) {
      const dir = `${path.slice('/repos/me/data/git/trees/main:'.length)}/`
      const found = [...files.keys()].filter((f) => f.startsWith(dir))
      return found.length ? json(200, { truncated: false, tree: found.map((f) => ({ type: 'blob', path: f.slice(dir.length) })) }) : json(404, { message: 'Not Found' })
    }
    const file = path.slice('/repos/me/data/contents/'.length)
    const sent = body.length ? JSON.parse(body.toString()) : {}
    if (req.method !== 'GET' && ++clash % 3 === 0) return json(409, { message: 'is at abc but expected def' }) // someone else committed first
    if (req.method === 'PUT') {
      if (files.has(file) && !sent.sha) return json(422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' })
      files.set(file, Buffer.from(sent.content, 'base64'))
      return json(201, {})
    }
    if (!files.has(file)) return json(404, { message: 'Not Found' })
    if (req.method === 'DELETE') return void (sent.sha === 'abc' ? (files.delete(file), json(200, {})) : json(422, {}))
    req.headers.accept?.includes('raw') ? res.end(files.get(file)) : json(200, { sha: 'abc' })
  })
  return new GitHubStore({ repo: 'me/data', token: 't', fetch: (u, i) => fetch(String(u).replace('https://api.github.com', url), i) })
}
const webdav = async () => {
  const dirs = new Set(['/dav/'])
  const url = await serve((req, body, res, files, u) => {
    const path = decodeURIComponent(u.pathname)
    if (req.headers.authorization !== `Basic ${Buffer.from('me:pw ü').toString('base64')}`) return void res.writeHead(401).end()
    if (req.method === 'PROPFIND') {
      if (!dirs.has(path)) return void res.writeHead(404).end()
      const kids = [...[...dirs].filter((d) => d !== path && d.startsWith(path) && !d.slice(path.length, -1).includes('/')), ...[...files.keys()].filter((f) => f.startsWith(path) && !f.slice(path.length).includes('/'))]
      return void res.writeHead(207).end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${[path, ...kids].map((p) => `<d:response><d:href>${encodeURI(p)}</d:href></d:response>`).join('')}</d:multistatus>`)
    }
    if (req.method === 'MKCOL') return void (dirs.has(path) ? res.writeHead(405).end() : (dirs.add(path), res.writeHead(201).end()))
    if (req.method === 'PUT') {
      if (!dirs.has(path.replace(/[^/]*$/, ''))) return void res.writeHead(409).end()
      if (req.headers['if-none-match'] === '*' && files.has(path)) return void res.writeHead(412).end()
      return void (files.set(path, body), res.writeHead(201).end())
    }
    if (!files.has(path)) return void res.writeHead(404).end()
    if (req.method === 'DELETE') return void (files.delete(path), res.writeHead(204).end())
    res.end(files.get(path))
  })
  return new WebDavStore({ url: `${url}/dav`, user: 'me', password: 'pw ü' })
}

const kinds: Record<string, () => Promise<Store>> = { memory: async () => new MemoryStore(), folder: async () => new FolderStore(await folder()), s3, github, webdav }
for (const [name, make] of Object.entries(kinds)) {
  test(`${name}: list, get, create once, remove`, async () => {
    const s = await make()
    assert.deepEqual(await s.list('space/'), [])
    assert.equal(await s.get('space/d/a/1'), null)
    const bytes = crypto.getRandomValues(new Uint8Array(3000))
    await s.create('space/d/a/1', bytes)
    await s.create('space/d/b/1', bytes)
    await s.create('space/m/x', new Uint8Array([1]))
    await s.create('other/m/x', new Uint8Array([1]))
    assert.deepEqual(await s.get('space/d/a/1'), bytes)
    await assert.rejects(s.create('space/d/a/1', new Uint8Array([9])), AlreadyExists)
    assert.deepEqual(await s.get('space/d/a/1'), bytes)
    assert.deepEqual((await s.list('space/')).sort(), ['space/d/a/1', 'space/d/b/1', 'space/m/x'])
    assert.deepEqual((await s.list('space/m/')).sort(), ['space/m/x'])
    await s.remove('space/d/a/1')
    await s.remove('space/d/a/1')
    assert.equal(await s.get('space/d/a/1'), null)
    // of many who try at once, exactly one succeeds
    const tries = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => s.create('space/race', new Uint8Array([i]))))
    assert.equal(tries.filter((t) => t.status === 'fulfilled').length, 1)
  })
  test(`${name}: three devices agree`, async () => {
    const store = await make()
    const a = await first(store, { checkpointEvery: 3 })
    await a.notes.put('n', { title: 'hi' })
    await a.space.sync()
    const all = [a, await join(a.code, store, 'b', { checkpointEvery: 3 }), await join(a.code, store, 'c')]
    for (let i = 0; i < 5; i++) await Promise.all(all.map(async (d, k) => (await d.notes.put(`n${k}`, { body: `${i}` }), d.space.sync())))
    await settle(...all)
    for (const d of all) assert.deepEqual(d.notes.all(), [['n', { title: 'hi' }], ['n0', { body: '4' }], ['n1', { body: '4' }], ['n2', { body: '4' }]])
  })
}

test('S3 signatures match the worked example in Amazon’s documentation', async () => {
  const base = { region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', now: new Date('2013-05-24T00:00:00Z'), body: new Uint8Array(0), method: 'GET' }
  const sig = async (url: string, headers = {}) => /Signature=(\w+)/.exec((await signV4({ ...base, url: new URL(url), headers })).authorization)![1]
  assert.equal(await sig('https://examplebucket.s3.amazonaws.com/test.txt', { range: 'bytes=0-9' }), 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41')
  assert.equal(await sig('https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J'), '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7')
})

const disks: Record<string, () => Promise<() => Promise<Disk>>> = {
  folder: async () => {
    const root = await folder()
    return () => FolderDisk.open(root)
  },
  indexeddb: async () => {
    const name = crypto.randomUUID()
    return () => IndexedDbDisk.open(name)
  },
}
for (const [name, make] of Object.entries(disks)) {
  test(`${name} disk: a space survives closing and opening`, async () => {
    const open = await make()
    const store = new MemoryStore()
    const { space } = await Space.create({ store, disk: await open(), name: 'x' })
    const notes = new Records(space)
    await notes.put('a/b ü', { t: 1 })
    await space.sync()
    await notes.put('later', { t: 2 })
    await space.close()
    const again = (await Space.open({ store, disk: await open() }))!
    assert.deepEqual(new Records(again).all(), [['a/b ü', { t: 1 }], ['later', { t: 2 }]])
    assert.equal(again.me.id, space.me.id)
    await again.close()
  })
}

test('folder disk: a batch that was cut off in the middle is finished on the next start', async () => {
  const root = await folder()
  await writeFile(at(root, 'old'), 'x')
  await writeFile(at(root, '.journal'), JSON.stringify([['old', null], ['new', btoa('y')]]))
  const disk = await FolderDisk.open(root)
  assert.deepEqual([...(await disk.load())].map(([k, v]) => [k, Buffer.from(v).toString()]), [['new', 'y']])
  await assert.rejects(FolderDisk.open(root, 100), /is using/) // one owner at a time
  await disk.close()
  await writeFile(at(root, '.lock'), '999999') // left behind by a crash
  await (await FolderDisk.open(root)).close()
  assert.deepEqual((await readdir(root)).filter((f) => f.startsWith('.')), [])
})

/** The website's own demo: a server without a database, of which there may be several at once, each knowing only part of the files and forgetting everything now and then. */
test('web: three devices agree through servers that keep nothing and forget', async () => {
  let servers = [new ForgetfulStore(), new ForgetfulStore(), new ForgetfulStore()]
  const ask = async (url: string | URL | Request, init?: RequestInit) => answer(servers[Math.floor(Math.random() * servers.length)], { maxBytes: 64_000 })(new Request(new URL(String(url), 'http://x'), init))
  const web = () => new WebStore({ url: 'http://x/store', fetch: ask as typeof fetch })
  const a = await first(web())
  await a.notes.put('n', { body: 'start' })
  // a newcomer may ask a server that has not heard of this space yet, and has to ask again
  const enter = async (name: string): Promise<Dev> => {
    await a.space.sync()
    return join(a.code, web(), name).catch(() => enter(name))
  }
  const all = [a, await enter('b'), await enter('c')]
  for (let i = 0; i < 9; i++) {
    await all[i % 3].notes.put(`n${i % 3}`, { body: `${i}` })
    for (const d of all) await d.space.sync()
    if (i % 4 === 1) servers[i % 3] = new ForgetfulStore()
    if (i === 6) servers = [new ForgetfulStore(), new ForgetfulStore(), new ForgetfulStore()]
  }
  const right = JSON.stringify([['n', { body: 'start' }], ['n0', { body: '6' }], ['n1', { body: '7' }], ['n2', { body: '8' }]])
  for (let i = 0; i < 200 && all.some((d) => JSON.stringify(d.notes.all()) !== right); i++) for (const d of all) await d.space.sync()
  for (const d of all) assert.equal(JSON.stringify(d.notes.all()), right)
})

test('web: the server takes only files that belong to a space, and only small ones', async () => {
  const go = answer(new ForgetfulStore({ perSpace: 5000 }), { maxBytes: 3000 })
  const at = (q: string, method = 'GET', body?: Uint8Array) => go(new Request(`http://x/store?${q}`, { method, ...(body && { body: body as unknown as BodyInit }) })).then((r) => r.status)
  const id = '0'.repeat(24)
  const file = (n: number) => `path=${id}/d/${'1'.repeat(16)}/${String(n).padStart(8, '0')}`
  assert.equal(await at(file(1), 'PUT', new Uint8Array(2000)), 201)
  assert.equal(await at(file(1), 'PUT', new Uint8Array(2000)), 409)
  assert.equal(await at(file(2), 'PUT', new Uint8Array(4000)), 413)
  assert.equal(await at(file(2), 'PUT', new Uint8Array(2900)), 201)
  assert.equal(await at(file(3), 'PUT', new Uint8Array(2900)), 507)
  assert.equal(await at(file(1)), 200)
  assert.equal(await at(file(9)), 404)
  for (const bad of ['path=../../etc/passwd', 'path=index.html', `path=${id}/d/x/1`, 'list=', 'list=0', '']) assert.equal(await at(bad), 400)
  assert.equal(await at(file(1), 'POST'), 405)
})
