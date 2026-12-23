/**
 * Nextcloud, ownCloud, a NAS: anything that speaks WebDAV and honours
 * `If-None-Match: *`. Tried against Apache 2.4. Apache looks and writes in two
 * steps, so of two uploads to one name within the same few milliseconds both
 * may succeed. Only two copies of the same device can ever do that, and
 * `audit` reports it.
 */
import { toBase64, utf8 } from '../bytes.ts'
import { AlreadyExists, type Store } from '../store.ts'
import { encodePath, patiently, StoreError, type Fetch } from './http.ts'

export type WebDavOptions = { url: string; user?: string; password?: string; fetch?: Fetch }

export class WebDavStore implements Store {
  #url: string
  #auth: Record<string, string>
  #fetch: Fetch
  #made = new Set<string>()
  constructor(o: WebDavOptions) {
    this.#url = o.url.replace(/\/+$/, '')
    this.#auth = o.user ? { Authorization: `Basic ${toBase64(utf8(`${o.user}:${o.password ?? ''}`))}` } : {}
    this.#fetch = o.fetch ?? ((...a) => fetch(...a))
  }
  #call(method: string, path: string, headers: Record<string, string> = {}, body?: Uint8Array) {
    return patiently(() => this.#fetch(`${this.#url}/${encodePath(path)}`, { method, headers: { ...this.#auth, ...headers }, ...(body && { body: body as unknown as BodyInit }) }))
  }
  async list(prefix: string) {
    const root = decodeURIComponent(new URL(`${this.#url}/`).pathname)
    const out: string[] = []
    // folder by folder: many servers refuse to list everything in one go
    const walk = async (dir: string): Promise<void> => {
      const r = await this.#call('PROPFIND', dir, { Depth: '1' })
      if (r.status === 404) return
      const xml = await r.text()
      if (!r.ok) throw new StoreError('WebDAV', r.status, xml)
      const below: string[] = []
      for (const [, href] of xml.matchAll(/<(?:\w+:)?href>\s*([^<]*?)\s*<\/(?:\w+:)?href>/g)) {
        const full = decodeURIComponent(new URL(href.replaceAll('&amp;', '&'), `${this.#url}/`).pathname)
        const path = full.startsWith(root) ? full.slice(root.length) : ''
        if (!path || path.replace(/\/$/, '') === dir.replace(/\/$/, '')) continue
        if (path.endsWith('/')) below.push(path)
        else out.push(path)
      }
      await Promise.all(below.map(walk))
    }
    await walk(prefix.replace(/[^/]*$/, ''))
    return out.filter((p) => p.startsWith(prefix))
  }
  async get(path: string) {
    const r = await this.#call('GET', path)
    if (r.status === 404) return null
    if (!r.ok) throw new StoreError('WebDAV', r.status, await r.text())
    return new Uint8Array(await r.arrayBuffer())
  }
  async create(path: string, bytes: Uint8Array) {
    const parts = path.split('/').slice(0, -1)
    for (let i = 1; i <= parts.length; i++) {
      const dir = `${parts.slice(0, i).join('/')}/`
      if (this.#made.has(dir)) continue
      const r = await this.#call('MKCOL', dir)
      if (!r.ok && r.status !== 405) throw new StoreError('WebDAV', r.status, await r.text()) // 405: it was already there
      this.#made.add(dir)
    }
    const r = await this.#call('PUT', path, { 'If-None-Match': '*' }, bytes)
    if (r.status === 412) throw new AlreadyExists(path)
    if (!r.ok) throw new StoreError('WebDAV', r.status, await r.text())
  }
  async remove(path: string) {
    const r = await this.#call('DELETE', path)
    if (!r.ok && r.status !== 404) throw new StoreError('WebDAV', r.status, await r.text())
  }
}
