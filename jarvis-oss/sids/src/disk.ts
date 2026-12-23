/** Where one device keeps its own copy. A batch is saved completely or not at all. */
export interface Disk {
  load(): Promise<Map<string, Uint8Array>>
  /** null deletes the key. */
  save(batch: Map<string, Uint8Array | null>): Promise<void>
  close?(): Promise<void>
}

export class MemoryDisk implements Disk {
  data = new Map<string, Uint8Array>()
  async load() {
    return new Map([...this.data].map(([k, v]) => [k, v.slice()]))
  }
  async save(batch: Map<string, Uint8Array | null>) {
    for (const [k, v] of batch) v ? this.data.set(k, v.slice()) : this.data.delete(k)
  }
}
