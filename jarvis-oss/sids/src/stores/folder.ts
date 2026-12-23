/** A folder: a shared drive, a USB stick, or anything Syncthing or Dropbox keeps in step. Node only. */
import { link, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { AlreadyExists, type Store } from '../store.ts'

const code = (e: unknown) => (e as { code?: string }).code

export class FolderStore implements Store {
  #root: string
  constructor(root: string) {
    this.#root = root
  }
  async list(prefix: string) {
    const dir = prefix.replace(/[^/]*$/, '')
    const found = await readdir(join(this.#root, dir), { recursive: true, withFileTypes: true }).catch((e) => {
      if (code(e) === 'ENOENT') return []
      throw e
    })
    return found
      .filter((f) => f.isFile() && !f.name.startsWith('.'))
      .map((f) => join(f.parentPath, f.name).slice(join(this.#root, '/').length).replaceAll('\\', '/'))
      .filter((p) => p.startsWith(prefix))
  }
  async get(path: string) {
    return readFile(join(this.#root, path)).then(
      (b) => new Uint8Array(b),
      (e) => {
        if (code(e) === 'ENOENT') return null
        throw e
      },
    )
  }
  async create(path: string, bytes: Uint8Array) {
    const to = join(this.#root, path)
    await mkdir(dirname(to), { recursive: true })
    // write beside it, then link into place: readers see all of the file or none of it
    const temp = join(dirname(to), `.${crypto.randomUUID()}`)
    try {
      await writeFile(temp, bytes)
      await link(temp, to)
    } catch (e) {
      if (code(e) === 'EEXIST') throw new AlreadyExists(path)
      // USB sticks (FAT, exFAT) have no hard links
      if (code(e) !== 'EPERM' && code(e) !== 'ENOTSUP' && code(e) !== 'EOPNOTSUPP') throw e
      await writeFile(to, bytes, { flag: 'wx' }).catch((e2) => {
        throw code(e2) === 'EEXIST' ? new AlreadyExists(path) : e2
      })
    } finally {
      await unlink(temp).catch(() => {})
    }
  }
  async remove(path: string) {
    await rm(join(this.#root, path), { force: true })
  }
}
