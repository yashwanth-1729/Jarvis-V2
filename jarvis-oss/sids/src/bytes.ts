const enc = new TextEncoder()
const dec = new TextDecoder()

export const utf8 = (s: string): Uint8Array => enc.encode(s)
export const text = (b: Uint8Array): string => dec.decode(b)

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.byteLength
  }
  return out
}

export function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
  return true
}

export function toBase64(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.byteLength; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s)
}

export function fromBase64(s: string): Uint8Array {
  const raw = atob(s)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

// Crockford base32: no I, L, O or U, so a code survives being read aloud or
// written on paper, and file names survive disks that ignore case.
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'

export function toBase32(b: Uint8Array): string {
  let out = ''
  let bits = 0
  let acc = 0
  for (const byte of b) {
    acc = (acc << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += ALPHABET[(acc >> bits) & 31]
    }
    acc &= (1 << bits) - 1
  }
  if (bits) out += ALPHABET[(acc << (5 - bits)) & 31]
  return out
}

export function fromBase32(s: string): Uint8Array {
  const clean = s.toLowerCase().replace(/[\s-]/g, '').replace(/[il]/g, '1').replace(/o/g, '0')
  const out: number[] = []
  let bits = 0
  let acc = 0
  for (const c of clean) {
    const v = ALPHABET.indexOf(c)
    if (v < 0) throw new Error(`"${c}" is not used in these codes`)
    acc = (acc << 5) | v
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((acc >> bits) & 255)
      acc &= (1 << bits) - 1
    }
  }
  return new Uint8Array(out)
}
