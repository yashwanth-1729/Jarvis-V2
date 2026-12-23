/**
 * Any S3-compatible bucket that honours `If-None-Match: *` on uploads (Amazon
 * S3 has since August 2024). Requests are signed here with Signature Version 4.
 */
import { utf8 } from '../bytes.ts'
import { AlreadyExists, type Store } from '../store.ts'
import { encodePath, patiently, StoreError, type Fetch } from './http.ts'

export type S3Options = {
  /** e.g. https://my-bucket.s3.eu-west-1.amazonaws.com or https://<account>.r2.cloudflarestorage.com/my-bucket */
  url: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  folder?: string
  fetch?: Fetch
}

const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as ArrayBuffer)].map((x) => x.toString(16).padStart(2, '0')).join('')
const sha = async (b: Uint8Array) => hex(await crypto.subtle.digest('SHA-256', b as unknown as BufferSource))
async function hmac(key: Uint8Array, message: string) {
  const k = await crypto.subtle.importKey('raw', key as unknown as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8(message) as unknown as BufferSource))
}

/** AWS Signature Version 4, exported so it can be checked against Amazon's published example. */
export async function signV4(req: { method: string; url: URL; headers: Record<string, string>; body: Uint8Array; region: string; accessKeyId: string; secretAccessKey: string; now: Date }) {
  const stamp = req.now.toISOString().replace(/[-:]|\.\d{3}/g, '')
  const day = stamp.slice(0, 8)
  const bodyHash = await sha(req.body)
  const headers: Record<string, string> = { ...req.headers, host: req.url.host, 'x-amz-content-sha256': bodyHash, 'x-amz-date': stamp }
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort()
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]))
  const e = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  const query = [...req.url.searchParams].map(([k, v]) => [e(k), e(v)]).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&')
  const canonical = [req.method, req.url.pathname, query, ...names.map((n) => `${n}:${lower[n]}`), '', names.join(';'), bodyHash].join('\n')
  const scope = `${day}/${req.region}/s3/aws4_request`
  let key = utf8(`AWS4${req.secretAccessKey}`)
  for (const part of [day, req.region, 's3', 'aws4_request']) key = await hmac(key, part)
  const signature = hex(await hmac(key, ['AWS4-HMAC-SHA256', stamp, scope, await sha(utf8(canonical))].join('\n')))
  const signed: Record<string, string> = { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${req.accessKeyId}/${scope},SignedHeaders=${names.join(';')},Signature=${signature}` }
  return signed
}

const unescape = (s: string) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, n: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[n]!)

export class S3Store implements Store {
  #o: S3Options
  #folder: string
  #fetch: Fetch
  constructor(o: S3Options) {
    this.#o = { ...o, url: o.url.replace(/\/+$/, '') }
    this.#folder = `${o.folder ?? 'sids'}/`
    this.#fetch = o.fetch ?? ((...a) => fetch(...a))
  }
  #call(method: string, path: string, query: Record<string, string> = {}, body: Uint8Array = new Uint8Array(0), headers: Record<string, string> = {}) {
    const url = new URL(`${this.#o.url}/${encodePath(path)}`)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    if (this.#o.sessionToken) headers = { ...headers, 'x-amz-security-token': this.#o.sessionToken }
    return patiently(async () => {
      const { host: _, ...signed } = await signV4({ ...this.#o, method, url, headers, body, now: new Date() })
      return this.#fetch(url, { method, headers: signed, ...(method === 'PUT' && { body: body as unknown as BodyInit }) })
    })
  }
  async list(prefix: string) {
    const out: string[] = []
    for (let token = ''; ; ) {
      const r = await this.#call('GET', '', { 'list-type': '2', prefix: this.#folder + prefix, ...(token && { 'continuation-token': token }) })
      const xml = await r.text()
      if (!r.ok) throw new StoreError('S3', r.status, xml)
      for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) out.push(unescape(m[1]).slice(this.#folder.length))
      token = unescape(/<NextContinuationToken>([^<]*)</.exec(xml)?.[1] ?? '')
      if (!token) return out
    }
  }
  async get(path: string) {
    const r = await this.#call('GET', this.#folder + path)
    if (r.status === 404) return null
    if (!r.ok) throw new StoreError('S3', r.status, await r.text())
    return new Uint8Array(await r.arrayBuffer())
  }
  async create(path: string, bytes: Uint8Array) {
    const r = await this.#call('PUT', this.#folder + path, {}, bytes, { 'if-none-match': '*' })
    if (r.status === 412 || r.status === 409) throw new AlreadyExists(path)
    if (!r.ok) throw new StoreError('S3', r.status, await r.text())
  }
  async remove(path: string) {
    const r = await this.#call('DELETE', this.#folder + path)
    if (!r.ok && r.status !== 404) throw new StoreError('S3', r.status, await r.text())
  }
}
