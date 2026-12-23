/**
 * Every primitive comes from the platform (Web Crypto). Nothing is implemented
 * here, only composed: Ed25519 signatures, X25519 key agreement, HKDF-SHA-256,
 * AES-256-GCM. Each use of a key gets its own HKDF label.
 */
import { concat, fromBase64, toBase64, utf8 } from './bytes.ts'

const S = () => globalThis.crypto.subtle
const src = (b: Uint8Array) => b as unknown as BufferSource

export const random = (n: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(n))

export async function sha256(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await S().digest('SHA-256', src(b)))
}

export async function hkdf(secret: Uint8Array, label: string, bytes = 32): Promise<Uint8Array> {
  const k = await S().importKey('raw', src(secret), 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await S().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: src(new Uint8Array(0)), info: src(utf8(label)) }, k, bytes * 8))
}

export class UnsupportedRuntime extends Error {
  override name = 'UnsupportedRuntime'
}

// A raw 32-byte seed wrapped in the fixed PKCS#8 header each algorithm expects.
const PKCS8 = {
  Ed25519: Uint8Array.from([0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20]),
  X25519: Uint8Array.from([0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x6e, 4, 0x22, 4, 0x20]),
}

async function fromSeed(alg: 'Ed25519' | 'X25519', seed: Uint8Array) {
  const use: KeyUsage[] = alg === 'Ed25519' ? ['sign'] : ['deriveBits']
  let key: CryptoKey
  try {
    key = await S().importKey('pkcs8', src(concat(PKCS8[alg], seed)), { name: alg }, true, use)
  } catch (e) {
    throw new UnsupportedRuntime(`this browser or runtime has no ${alg} (${(e as Error).message})`)
  }
  const jwk = await S().exportKey('jwk', key)
  return { key, pub: fromBase64(jwk.x!.replace(/-/g, '+').replace(/_/g, '/')) }
}

export type SignKey = { key: CryptoKey; pub: Uint8Array }
export type BoxKey = { key: CryptoKey; pub: Uint8Array }
export const signKey = (seed: Uint8Array): Promise<SignKey> => fromSeed('Ed25519', seed)
export const boxKey = (seed: Uint8Array): Promise<BoxKey> => fromSeed('X25519', seed)

export const SIG = 64
export async function sign(k: SignKey, label: string, message: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await S().sign({ name: 'Ed25519' }, k.key, src(concat(utf8(label), message))))
}

/** The same few keys are used for thousands of files, so each is prepared once and kept for as long as its bytes are. */
function once(make: (raw: Uint8Array) => Promise<CryptoKey>) {
  const ready = new WeakMap<Uint8Array, Promise<CryptoKey>>()
  return (raw: Uint8Array) => {
    let k = ready.get(raw)
    if (!k) ready.set(raw, (k = make(raw)))
    return k
  }
}
const verifier = once((pub) => S().importKey('raw', src(pub), { name: 'Ed25519' }, false, ['verify']))

export async function verify(pub: Uint8Array, label: string, message: Uint8Array, sig: Uint8Array): Promise<boolean> {
  try {
    const k = await verifier(pub)
    return await S().verify({ name: 'Ed25519' }, k, src(sig), src(concat(utf8(label), message)))
  } catch {
    return false
  }
}

const aes = once((raw) => S().importKey('raw', src(raw), 'AES-GCM', false, ['encrypt', 'decrypt']))

export async function seal(key: Uint8Array, iv: Uint8Array, plain: Uint8Array, bound: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await S().encrypt({ name: 'AES-GCM', iv: src(iv), additionalData: src(bound) }, await aes(key), src(plain)))
}

export async function open(key: Uint8Array, iv: Uint8Array, sealed: Uint8Array, bound: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await S().decrypt({ name: 'AES-GCM', iv: src(iv), additionalData: src(bound) }, await aes(key), src(sealed)))
}

async function shared(mine: CryptoKey, theirs: Uint8Array, ephemeral: Uint8Array, to: Uint8Array, pair: Uint8Array) {
  const pub = await S().importKey('raw', src(theirs), { name: 'X25519' }, false, [])
  const secret = new Uint8Array(await S().deriveBits({ name: 'X25519', public: pub } as AlgorithmIdentifier, mine, 256))
  return hkdf(concat(secret, ephemeral, to, pair), 'sids/2/wrap')
}

/**
 * Encrypts a 32-byte key so that only the holder of `to` can read it, and only
 * if they also know `pair`, a secret that never travels through the storage.
 * X25519 may fall to a quantum computer one day, and a storage can keep files
 * until then. The secret half is symmetric, so it does not fall with it. (The
 * same idea as WireGuard's pre-shared key.)
 */
export async function wrap(to: Uint8Array, secret: Uint8Array, bound: Uint8Array, pair: Uint8Array): Promise<string> {
  const eph = await boxKey(random(32))
  const k = await shared(eph.key, to, eph.pub, to, pair)
  // the wrapping key is used exactly once, so a fixed nonce is safe here
  return toBase64(concat(eph.pub, await seal(k, new Uint8Array(12), secret, bound)))
}

export async function unwrap(me: BoxKey, wrapped: string, bound: Uint8Array, pair: Uint8Array): Promise<Uint8Array> {
  const b = fromBase64(wrapped)
  const eph = b.subarray(0, 32)
  return open(await shared(me.key, eph, eph, me.pub, pair), new Uint8Array(12), b.subarray(32), bound)
}

/**
 * Padmé padding (Nikitin et al., PETS 2019): the stored size reveals only the
 * rough magnitude of the content, at a cost of at most 12% extra. Small
 * contents all round up to 256 bytes.
 */
export function paddedLength(n: number): number {
  if (n <= 256) return 256
  const e = Math.floor(Math.log2(n))
  const low = e - (Math.floor(Math.log2(e)) + 1)
  const mask = 2 ** low - 1
  return Math.ceil(n / (mask + 1)) * (mask + 1)
}

export function pad(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(paddedLength(b.byteLength + 4))
  new DataView(out.buffer).setUint32(0, b.byteLength)
  out.set(b, 4)
  return out
}

export function unpad(b: Uint8Array): Uint8Array {
  const n = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0)
  if (n + 4 > b.byteLength) throw new Error('bad padding')
  return b.subarray(4, 4 + n)
}
