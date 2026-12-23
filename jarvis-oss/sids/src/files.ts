/**
 * The three kinds of file a space is made of. All of them are signed, none of
 * them ever changes after it is written:
 *
 *   m/<hash>         the owner adds or removes a device
 *   d/<device>/<n>   the n-th batch of edits from one device
 *   d/<device>/<n>c  a checkpoint: everything still alive from batches 1 to n
 *
 * Layout: 3-byte header length, header (JSON, readable by the store), sealed
 * body, 64-byte Ed25519 signature over all of it.
 */
import { concat, fromBase64, text, toBase32, toBase64, utf8 } from './bytes.ts'
import { open, pad, random, seal, SIG, sha256, sign, unpad, verify, type SignKey } from './crypto.ts'
import { deviceIdOf, spaceIdOf, type Owner } from './identity.ts'

/** For each device, how many of its batches had been seen. */
export type Vector = Record<string, number>
export type Entry = { dev: string; seq: number; ctx: Vector; ops: Record<string, unknown[]> }
/** A content key, and the devices that were already removed when it was made. Signed by its maker, so nobody can pass off a key as someone else's. */
export type KeyInfo = { by: string; not: string[]; sig: string; to: Record<string, string> }
/** Which files of a removed device still count: up to batch n, each by name and hash. Nothing is left to argue about. */
export type Pin = { n: number; f: Record<string, string> }
/**
 * k: keys handed out. m: removals the author knows of, repeated here so that
 * the store cannot hide them. y: removed devices whose work the author had seen
 * more of than the one who removed them.
 */
export type Header = { v: 2; s: string; d: string; n: number; p: string; e: string; i: string; c?: 1; k?: Record<string, KeyInfo>; m?: string[]; y?: Record<string, Pin> }

const BATCH = 'sids/2/batch'
const MEMBER = 'sids/2/member'
const KEY = 'sids/2/key'

/**
 * How late an edit is, for choosing which of several simultaneous values to
 * show first: the number of batches its author had seen. Counted here rather
 * than claimed by the author, and an edit that has seen another always ranks
 * above it.
 */
export function rank(ctx: Vector): number {
  let n = 0
  for (const d in ctx) n += ctx[d]
  return n
}

function frame(header: object, body: Uint8Array) {
  const h = utf8(JSON.stringify(header))
  if (h.byteLength > 0xffffff) throw new Error('header too large')
  return concat(Uint8Array.of(h.byteLength >> 16, (h.byteLength >> 8) & 255, h.byteLength & 255), h, body)
}

function unframe(bytes: Uint8Array) {
  const n = (bytes[0] << 16) | (bytes[1] << 8) | bytes[2]
  if (bytes.byteLength < 3 + n + SIG) throw new Error('file is cut short')
  const end = bytes.byteLength - SIG
  return { bound: bytes.subarray(0, 3 + n), header: JSON.parse(text(bytes.subarray(3, 3 + n))), body: bytes.subarray(3 + n, end), signed: bytes.subarray(0, end), sig: bytes.subarray(end) }
}

export const hashOf = async (bytes: Uint8Array) => toBase32((await sha256(bytes)).subarray(0, 20))
export const batchName = (n: number, checkpoint = false) => `${String(n).padStart(8, '0')}${checkpoint ? 'c' : ''}`
export const batchPath = (dev: string, n: number, checkpoint = false) => `d/${dev}/${batchName(n, checkpoint)}`

/** Read a batch path back. Runs for every file on every sync, so it looks at characters instead of using a pattern. */
export function parsePath(path: string): { dev: string; n: number; checkpoint: boolean } | null {
  if (path.charCodeAt(0) !== 100 || path.charCodeAt(1) !== 47) return null // "d/"
  const checkpoint = path.charCodeAt(path.length - 1) === 99 // "c"
  const end = checkpoint ? path.length - 1 : path.length
  const slash = end - 9
  if (slash < 3 || path.charCodeAt(slash) !== 47) return null
  let n = 0
  for (let i = slash + 1; i < end; i++) {
    const digit = path.charCodeAt(i) - 48
    if (digit < 0 || digit > 9) return null
    n = n * 10 + digit
  }
  const dev = path.slice(2, slash)
  return dev.includes('/') ? null : { dev, n, checkpoint }
}

/** Of two pins for the same device, every device must pick the same one: the longer, or else the first in the alphabet. */
export const betterPin = (a: Pin, b: Pin) => (a.n !== b.n ? (a.n > b.n ? a : b) : JSON.stringify(Object.entries(a.f).sort()) <= JSON.stringify(Object.entries(b.f).sort()) ? a : b)

// ---------- batches and checkpoints ----------

type Wire = { c: Vector; o: Record<string, unknown[]> }
type CheckpointWire = { u: string; v: Vector; g: { n: number; c: Vector; o: Record<string, unknown[]> }[] }

// A signature proves who wrote a file, not that they mean well. A stolen device
// signs whatever its thief likes, so nothing past this point may trip over a
// strange shape: it is refused here, as a whole, the same way on every device.
const isMap = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const isPins = (y: unknown): y is Record<string, Pin> => isMap(y) && Object.values(y).every((p) => isMap(p) && isCount(p.n) && isMap(p.f) && Object.entries(p.f).every(([name, hash]) => /^\d{8}c?$/.test(name) && typeof hash === 'string'))
const isCount = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0

/** A vector may not claim that the author had seen this very file, or later ones of its own. */
function isVector(v: unknown, self: string, before: number): v is Vector {
  if (!isMap(v)) return false
  for (const d in v) if (d.length !== 16 || !isCount(v[d]) || (d === self && (v[d] as number) >= before)) return false
  return true
}
function isOps(o: unknown): o is Record<string, unknown[]> {
  if (!isMap(o)) return false
  for (const name in o) if (!Array.isArray(o[name])) return false
  return true
}
function isKeyInfo(k: unknown): k is KeyInfo {
  return isMap(k) && typeof k.by === 'string' && typeof k.sig === 'string' && Array.isArray(k.not) && k.not.every((d) => typeof d === 'string') && isMap(k.to) && Object.values(k.to).every((w) => typeof w === 'string')
}

export async function writeBatch(me: SignKey, h: Omit<Header, 'v' | 'i'>, key: Uint8Array, body: Wire | CheckpointWire) {
  const iv = random(12)
  const header: Header = { v: 2, ...h, i: toBase64(iv) }
  const bound = frame(header, new Uint8Array(0))
  const signed = concat(bound, await seal(key, iv, pad(utf8(JSON.stringify(body))), bound))
  return concat(signed, await sign(me, BATCH, signed))
}

export class Forged extends Error {
  override name = 'Forged'
}

const ODD = 'it is signed, but no honest device writes files of this shape'

export type Sealed = { header: Header; hash: string; read(key: Uint8Array): Promise<{ entries: Entry[]; upto?: string; seen?: Vector }> }

/**
 * Checks who wrote a file and that it sits where it claims to belong. Does not decrypt.
 * Without `pub` the signature is not checked again: only for files this device checked before it saved them.
 */
export async function readBatch(bytes: Uint8Array, space: string, at: { dev: string; n: number; checkpoint: boolean }, pub: Uint8Array | null): Promise<Sealed> {
  let f: ReturnType<typeof unframe>
  try {
    f = unframe(bytes)
  } catch (e) {
    throw new Forged((e as Error).message)
  }
  if (pub && !(await verify(pub, BATCH, f.signed, f.sig))) throw new Forged('the signature does not match')
  const h = f.header as Header
  if (h?.v !== 2 || h.s !== space || h.d !== at.dev || h.n !== at.n || !!h.c !== at.checkpoint) throw new Forged('the file was moved from somewhere else')
  if (typeof h.e !== 'string' || typeof h.i !== 'string' || typeof h.p !== 'string') throw new Forged(ODD)
  if (h.k !== undefined && !(isMap(h.k) && Object.values(h.k).every(isKeyInfo))) throw new Forged(ODD)
  if (h.y !== undefined && !isPins(h.y)) throw new Forged(ODD)
  if (h.m !== undefined && !(Array.isArray(h.m) && h.m.every((m) => typeof m === 'string'))) throw new Forged(ODD)
  return {
    header: h,
    hash: await hashOf(bytes),
    async read(key) {
      const plain = JSON.parse(text(unpad(await open(key, fromBase64(h.i), f.body, f.bound))))
      if (!isMap(plain)) throw new Forged(ODD)
      if (!h.c) {
        if (!isVector(plain.c, h.d, h.n) || !isOps(plain.o)) throw new Forged(ODD)
        return { entries: [{ dev: h.d, seq: h.n, ctx: plain.c, ops: plain.o }] }
      }
      const w = plain as Partial<CheckpointWire>
      if (typeof w.u !== 'string' || !isVector(w.v, h.d, h.n + 1) || !Array.isArray(w.g)) throw new Forged(ODD)
      let last = 0
      const entries = w.g.map((g): Entry => {
        if (!isMap(g) || !isCount(g.n) || g.n <= last || g.n > h.n || !isVector(g.c, h.d, g.n) || !isOps(g.o)) throw new Forged(ODD)
        last = g.n
        return { dev: h.d, seq: g.n, ctx: g.c, ops: g.o }
      })
      return { upto: w.u, seen: w.v, entries }
    },
  }
}

// ---------- content keys ----------

export const keyIdOf = async (raw: Uint8Array) => toBase32((await sha256(concat(utf8(KEY), raw))).subarray(0, 10))
const about = (space: string, id: string, not: string[]) => utf8(`/${space}/${id}/${[...not].sort().join()}`)
/** The maker of a key signs for whom it was kept from. */
export const signKeyInfo = async (me: SignKey, space: string, id: string, not: string[]) => toBase64(await sign(me, KEY, about(space, id, not)))
export async function isMadeBy(maker: Uint8Array, space: string, id: string, k: Omit<KeyInfo, 'to'>) {
  try {
    return await verify(maker, KEY, about(space, id, k.not), fromBase64(k.sig))
  } catch {
    return false // not even base64
  }
}

// ---------- membership ----------

/** w: the space's pair secret, wrapped for a device that was let in without the recovery code. */
export type MemberOp = { t: 'add'; d: string; sk: string; bk: string; w?: string } | { t: 'remove'; d: string; c: Record<string, Pin> }

export async function writeMember(owner: Owner, op: MemberOp) {
  const signed = frame({ v: 2, s: owner.space, os: toBase64(owner.sign.pub), ob: toBase64(owner.box.pub), ...op }, new Uint8Array(0))
  const bytes = concat(signed, await sign(owner.sign, MEMBER, signed))
  return { path: `m/${await hashOf(bytes)}`, bytes }
}

export async function readMember(bytes: Uint8Array, space: string): Promise<{ op: MemberOp; ownerBox: Uint8Array }> {
  try {
    const f = unframe(bytes)
    const { s, os, ob, ...op } = f.header
    const ownerSign = fromBase64(os)
    const ownerBox = fromBase64(ob)
    if (s !== space || (await spaceIdOf(ownerSign, ownerBox)) !== space) throw new Forged('signed by someone who does not own this space')
    if (!(await verify(ownerSign, MEMBER, f.signed, f.sig))) throw new Forged('the signature does not match')
    if (op.t === 'add' && (await deviceIdOf(fromBase64(op.sk), fromBase64(op.bk))) !== op.d) throw new Forged('the device id does not match its keys')
    if (op.t === 'remove' && !(isPins(op.c) && op.d in op.c)) throw new Forged('it does not say what counts')
    return { op: op as MemberOp, ownerBox }
  } catch (e) {
    // anything that goes wrong while reading a stranger's bytes means the same thing
    throw e instanceof Forged ? e : new Forged((e as Error).message)
  }
}
