/** A private folder on this computer. Node only. A batch goes through a journal, so it lands whole or not at all. */
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fromBase64, toBase64 } from '../bytes.ts'
import type { Disk } from '../disk.ts'

const file = (key: string) => encodeURIComponent(key)

export class FolderDisk implements Disk {
  #root: string
  private constructor(root: string) {
    this.#root = root
  }

  static async open(root: string, patience = 5000): Promise<FolderDisk> {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const lock = join(root, '.lock')
    for (const until = Date.now() + patience; ; ) {
      try {
        await writeFile(lock, String(process.pid), { flag: 'wx' })
        break
      } catch (e) {
        if ((e as { code?: string }).code !== 'EEXIST') throw e
        const pid = Number(await readFile(lock, 'utf8').catch(() => '0'))
        if (!alive(pid)) await rm(lock, { force: true }) // its owner crashed
        else if (Date.now() > until) throw new Error(`process ${pid} is using ${root}`)
        else await new Promise((r) => setTimeout(r, 40))
      }
    }
    const disk = new FolderDisk(root)
    const journal = await readFile(join(root, '.journal'), 'utf8').catch(() => null)
    if (journal) await disk.#land(JSON.parse(journal)) // finish what a crash interrupted
    return disk
  }

  async load() {
    const names = (await readdir(this.#root)).filter((n) => !n.startsWith('.'))
    return new Map(await Promise.all(names.map(async (n) => [decodeURIComponent(n), new Uint8Array(await readFile(join(this.#root, n)))] as const)))
  }

  async save(batch: Map<string, Uint8Array | null>) {
    const steps = [...batch].map(([k, v]) => [file(k), v && toBase64(v)] as [string, string | null])
    const temp = join(this.#root, '.journal.new')
    const h = await open(temp, 'w', 0o600)
    await h.writeFile(JSON.stringify(steps))
    await h.sync()
    await h.close()
    await rename(temp, join(this.#root, '.journal')) // from this moment on the batch is saved
    await this.#land(steps)
  }

  async #land(steps: [string, string | null][]) {
    await Promise.all(steps.map(([n, v]) => (v === null ? rm(join(this.#root, n), { force: true }) : writeFile(join(this.#root, n), fromBase64(v), { mode: 0o600 }))))
    await rm(join(this.#root, '.journal'), { force: true })
  }

  async close() {
    await rm(join(this.#root, '.lock'), { force: true })
  }
}

function alive(pid: number) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM'
  }
}
