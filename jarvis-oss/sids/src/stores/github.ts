/**
 * A GitHub repository. Good for trying things out and for data that already
 * lives beside code. Note that git keeps history: a file SIDS deletes stays
 * readable (still sealed) in old commits.
 */
import { toBase64 } from '../bytes.ts'
import { AlreadyExists, type Store } from '../store.ts'
import { encodePath, patiently, StoreError, type Fetch } from './http.ts'

export type GitHubOptions = { repo: string; token?: string; branch?: string; folder?: string; fetch?: Fetch }

export class GitHubStore implements Store {
  #o: Required<Omit<GitHubOptions, 'token'>> & { token?: string }
  constructor(o: GitHubOptions) {
    this.#o = { branch: 'main', folder: 'sids', fetch: (...a) => fetch(...a), ...o }
  }
  #call(path: string, init: RequestInit = {}, accept = 'application/vnd.github+json') {
    const headers = { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', ...(this.#o.token && { Authorization: `Bearer ${this.#o.token}` }) }
    // 409: someone else moved the branch at the same moment. Nothing was written, so asking again is safe.
    const busy = (r: Response) => r.status === 429 || r.status >= 500 || (r.status === 409 && init.method !== undefined) || (r.status === 403 && r.headers.has('retry-after'))
    return patiently(() => this.#o.fetch(`https://api.github.com/repos/${this.#o.repo}/${path}`, { ...init, headers, cache: 'no-store' }), busy, 8)
  }
  #at(path: string) {
    return `contents/${encodePath(`${this.#o.folder}/${path}`)}`
  }
  async list(prefix: string) {
    const dir = prefix.replace(/\/?[^/]*$/, '')
    const tree = `${this.#o.branch}:${this.#o.folder}${dir && `/${dir}`}`
    const r = await this.#call(`git/trees/${encodeURIComponent(tree)}?recursive=1`)
    if (r.status === 404 || r.status === 409) return [] // 409: an empty repository
    if (!r.ok) throw new StoreError('GitHub', r.status, await r.text())
    const { tree: found, truncated } = (await r.json()) as { tree: { path: string; type: string }[]; truncated: boolean }
    if (truncated) throw new StoreError('GitHub', 200, 'the listing was cut short: this repository holds too many files')
    return found.filter((f) => f.type === 'blob').map((f) => (dir ? `${dir}/${f.path}` : f.path)).filter((p) => p.startsWith(prefix))
  }
  async get(path: string) {
    const r = await this.#call(`${this.#at(path)}?ref=${encodeURIComponent(this.#o.branch)}`, {}, 'application/vnd.github.raw+json')
    if (r.status === 404) return null
    if (!r.ok) throw new StoreError('GitHub', r.status, await r.text())
    return new Uint8Array(await r.arrayBuffer())
  }
  async create(path: string, bytes: Uint8Array) {
    const r = await this.#call(this.#at(path), { method: 'PUT', body: JSON.stringify({ message: 'sids', branch: this.#o.branch, content: toBase64(bytes) }) })
    if (r.ok) return
    const why = await r.text()
    // without a "sha" GitHub refuses to replace a file, which is exactly the promise we need
    if (r.status === 422 && why.includes('sha')) throw new AlreadyExists(path)
    throw new StoreError('GitHub', r.status, why)
  }
  async remove(path: string) {
    const r = await this.#call(`${this.#at(path)}?ref=${encodeURIComponent(this.#o.branch)}`, {}, 'application/vnd.github.object+json')
    if (r.status === 404) return
    if (!r.ok) throw new StoreError('GitHub', r.status, await r.text())
    const { sha } = (await r.json()) as { sha: string }
    const d = await this.#call(this.#at(path), { method: 'DELETE', body: JSON.stringify({ message: 'sids', branch: this.#o.branch, sha }) })
    if (!d.ok && d.status !== 404) throw new StoreError('GitHub', d.status, await d.text())
  }
}
