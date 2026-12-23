export type Fetch = typeof fetch

export class StoreError extends Error {
  override name = 'StoreError'
  status: number
  constructor(what: string, status: number, detail = '') {
    super(`${what} answered ${status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
    this.status = status
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Try again when the other side is busy: 429 and 5xx, honouring Retry-After, with random spacing. */
export async function patiently(go: () => Promise<Response>, busy = (r: Response) => r.status === 429 || (r.status >= 500 && r.status !== 507), tries = 5): Promise<Response> {
  for (let i = 0; ; i++) {
    const r = await go()
    if (!busy(r) || i === tries - 1) return r
    const asked = Number(r.headers.get('retry-after')) * 1000
    await wait(asked > 0 ? Math.min(asked, 60_000) : Math.random() * 400 * 2 ** i)
  }
}

export const encodePath = (p: string) => p.split('/').map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/')
