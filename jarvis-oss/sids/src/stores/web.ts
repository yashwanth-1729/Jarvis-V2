/**
 * The smallest server that SIDS can sync through, for apps that have a website
 * but no storage: a `Store` behind four HTTP calls. `serve` is a plain
 * `Request` to `Response` function, so it runs on Vercel, Cloudflare, Deno and
 * Node alike, in front of whatever store you give it. It holds no keys, checks
 * no passwords and cannot read a thing. `WebStore` is the other end.
 *
 *   GET    /store?list=<prefix>   the paths, one per line
 *   GET    /store?path=<path>     the file
 *   PUT    /store?path=<path>     201, or 409 if there is one already
 *   DELETE /store?path=<path>
 */
import { AlreadyExists, type Store } from '../store.ts'
import { patiently, StoreError, type Fetch } from './http.ts'

export class WebStore implements Store {
  #url: string
  #fetch: Fetch
  constructor(o: { url: string; fetch?: Fetch }) {
    this.#url = o.url
    this.#fetch = o.fetch ?? ((...a) => fetch(...a))
  }
  async #call(method: string, query: Record<string, string>, body?: Uint8Array) {
    const r = await patiently(() => this.#fetch(`${this.#url}?${new URLSearchParams(query)}`, { method, cache: 'no-store', ...(body && { body: body as unknown as BodyInit }) }))
    if (!r.ok && r.status !== 404 && r.status !== 409) throw new StoreError('The server', r.status, await r.text())
    return r
  }
  async list(prefix: string) {
    return (await (await this.#call('GET', { list: prefix })).text()).split('\n').filter(Boolean)
  }
  async get(path: string) {
    const r = await this.#call('GET', { path })
    return r.status === 404 ? null : new Uint8Array(await r.arrayBuffer())
  }
  async create(path: string, bytes: Uint8Array) {
    if ((await this.#call('PUT', { path }, bytes)).status === 409) throw new AlreadyExists(path)
  }
  async remove(path: string) {
    await this.#call('DELETE', { path })
  }
}

export class StoreFull extends Error {
  override name = 'StoreFull'
}

const PATH = /^[0-9a-z]{24}\/(?:m\/[0-9a-z]{32}|r\/[0-9a-z]{16}|d\/[0-9a-z]{16}\/\d{8}c?)$/
const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' }
const say = (status: number, body: BodyInit | null = null) => new Response(body, { status, headers })

/** `maxBytes` is the largest file it takes. A space's name is 120 random-looking bits, so only its devices know where to look. */
export function serve(store: Store, o: { maxBytes?: number } = {}): (request: Request) => Promise<Response> {
  const { maxBytes = 1_000_000 } = o
  return async (request) => {
    const query = new URL(request.url).searchParams
    const list = query.get('list')
    if (request.method === 'GET' && list !== null) return /^[0-9a-z]{24}\/$/.test(list) ? say(200, (await store.list(list)).join('\n')) : say(400)
    const path = query.get('path') ?? ''
    if (!PATH.test(path)) return say(400)
    if (request.method === 'GET') {
      const bytes = await store.get(path)
      return bytes ? say(200, bytes as unknown as BodyInit) : say(404)
    }
    if (request.method === 'PUT') {
      if (Number(request.headers.get('content-length') ?? 0) > maxBytes) return say(413)
      const bytes = new Uint8Array(await request.arrayBuffer())
      if (bytes.byteLength > maxBytes) return say(413)
      try {
        await store.create(path, bytes)
        return say(201)
      } catch (e) {
        if (e instanceof AlreadyExists) return say(409)
        if (e instanceof StoreFull) return say(507)
        throw e
      }
    }
    if (request.method === 'DELETE') {
      await store.remove(path)
      return say(204)
    }
    return say(405)
  }
}

/**
 * Storage that forgets. Files live in memory for `keepMs` after they were last
 * asked for, and are gone when the process stops. That would ruin any ordinary
 * app. Here the devices still have everything and put it back.
 */
export class ForgetfulStore implements Store {
  #spaces = new Map<string, { files: Map<string, Uint8Array>; size: number; at: number }>()
  #o: { keepMs: number; perSpace: number; spaces: number }
  constructor(o: { keepMs?: number; perSpace?: number; spaces?: number } = {}) {
    this.#o = { keepMs: 3_600_000, perSpace: 1_000_000, spaces: 200, ...o }
  }
  #space(path: string, make = false) {
    const now = Date.now()
    for (const [id, s] of this.#spaces) if (now - s.at > this.#o.keepMs) this.#spaces.delete(id)
    const id = path.slice(0, path.indexOf('/'))
    let s = this.#spaces.get(id)
    if (!s && make) {
      if (this.#spaces.size >= this.#o.spaces) this.#spaces.delete(this.#spaces.keys().next().value!) // the one untouched for longest
      s = { files: new Map(), size: 0, at: now }
    }
    if (!s) return null
    s.at = now
    this.#spaces.delete(id) // last in the row again
    this.#spaces.set(id, s)
    return s
  }
  async list(prefix: string) {
    return [...(this.#space(prefix)?.files.keys() ?? [])].filter((p) => p.startsWith(prefix))
  }
  async get(path: string) {
    return this.#space(path)?.files.get(path) ?? null
  }
  async create(path: string, bytes: Uint8Array) {
    const s = this.#space(path, true)!
    if (s.files.has(path)) throw new AlreadyExists(path)
    if (s.size + bytes.byteLength > this.#o.perSpace) throw new StoreFull('this space is full')
    s.files.set(path, bytes)
    s.size += bytes.byteLength
  }
  async remove(path: string) {
    const s = this.#space(path)
    s && (s.size -= s.files.get(path)?.byteLength ?? 0)
    s?.files.delete(path)
  }
}
