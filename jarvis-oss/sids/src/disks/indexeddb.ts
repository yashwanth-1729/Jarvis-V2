/**
 * A browser, Electron, Tauri or a webview. One database per name, so two
 * accounts in one browser never mix. Only one tab may hold it at a time.
 */
import type { Disk } from '../disk.ts'

export class AlreadyOpen extends Error {
  override name = 'AlreadyOpen'
}

export class IndexedDbDisk implements Disk {
  #db: IDBDatabase
  #release: () => void
  private constructor(db: IDBDatabase, release: () => void) {
    this.#db = db
    this.#release = release
  }

  static async open(name: string): Promise<IndexedDbDisk> {
    const release = await hold(`sids:${name}`)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(`sids:${name}`, 1)
      r.onupgradeneeded = () => r.result.createObjectStore('kv')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    return new IndexedDbDisk(db, release)
  }

  load() {
    return new Promise<Map<string, Uint8Array>>((resolve, reject) => {
      const t = this.#db.transaction('kv').objectStore('kv')
      const keys = t.getAllKeys()
      const values = t.getAll()
      t.transaction.oncomplete = () => resolve(new Map(keys.result.map((k, i) => [String(k), values.result[i]])))
      t.transaction.onerror = () => reject(t.transaction.error)
    })
  }

  save(batch: Map<string, Uint8Array | null>) {
    return new Promise<void>((resolve, reject) => {
      const t = this.#db.transaction('kv', 'readwrite', { durability: 'strict' })
      for (const [k, v] of batch) v ? t.objectStore('kv').put(v, k) : t.objectStore('kv').delete(k)
      // done when the whole transaction is, not when a single request is
      t.oncomplete = () => resolve()
      t.onerror = t.onabort = () => reject(t.error)
    })
  }

  async close() {
    this.#db.close()
    this.#release()
  }
}

/** Hold a name until released. The browser lets go by itself when the tab closes or crashes. */
function hold(name: string): Promise<() => void> {
  if (!globalThis.navigator?.locks) return Promise.resolve(() => {})
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) return reject(new AlreadyOpen('this is already open in another tab'))
        return new Promise<void>((release) => resolve(release))
      })
      .catch(reject)
  })
}
