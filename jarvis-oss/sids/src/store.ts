/**
 * The whole contract with the outside world. If something can do these four
 * things, SIDS can sync through it: a bucket, a git repository, a WebDAV
 * server, a shared folder, a USB stick.
 */
export interface Store {
  /** Every path that starts with `prefix`. May lag behind recent writes. */
  list(prefix: string): Promise<string[]>
  /** The file, or null if there is none. */
  get(path: string): Promise<Uint8Array | null>
  /** Create a new file. If one is already there, throw AlreadyExists and leave it alone. */
  create(path: string, bytes: Uint8Array): Promise<void>
  /** Delete a file. Deleting nothing is not an error. */
  remove(path: string): Promise<void>
}

export class AlreadyExists extends Error {
  override name = 'AlreadyExists'
}

export class MemoryStore implements Store {
  files = new Map<string, Uint8Array>()
  async list(prefix: string) {
    return [...this.files.keys()].filter((p) => p.startsWith(prefix))
  }
  async get(path: string) {
    return this.files.get(path)?.slice() ?? null
  }
  async create(path: string, bytes: Uint8Array) {
    if (this.files.has(path)) throw new AlreadyExists(path)
    this.files.set(path, bytes.slice())
  }
  async remove(path: string) {
    this.files.delete(path)
  }
}
