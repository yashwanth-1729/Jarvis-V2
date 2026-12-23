/**
 * Two kinds of identity, on purpose:
 *
 *  - The recovery code is the owner. It can add and remove devices and read
 *    everything. It belongs on paper, and no device keeps it.
 *  - A device has its own keys. Losing a phone means removing one device, not
 *    abandoning the account.
 */
import { concat, fromBase32, toBase32, utf8 } from './bytes.ts'
import { boxKey, hkdf, random, sha256, signKey, type BoxKey, type SignKey } from './crypto.ts'

const SEED = 20 // 160 random bits. It is not a password, so no slow hash is needed.
const CHECK = 5 // two whole groups of four characters

/** `pair` is known to every device and never to the storage: it is mixed into every key that is handed out. */
export type Owner = { space: string; sign: SignKey; box: BoxKey; pair: Uint8Array }
export type DeviceKeys = { id: string; seed: Uint8Array; sign: SignKey; box: BoxKey }

const checksum = async (seed: Uint8Array) => (await sha256(concat(utf8('sids/2/code'), seed))).subarray(0, CHECK)

export async function newRecoveryCode(): Promise<string> {
  const seed = random(SEED)
  const code = toBase32(concat(seed, await checksum(seed))).toUpperCase()
  return code.match(/.{4}/g)!.join('-')
}

export class BadRecoveryCode extends Error {
  override name = 'BadRecoveryCode'
}

export async function ownerFrom(code: string): Promise<Owner> {
  let raw: Uint8Array
  try {
    raw = fromBase32(code)
  } catch (e) {
    throw new BadRecoveryCode((e as Error).message)
  }
  const seed = raw.subarray(0, SEED)
  const ok = raw.byteLength === SEED + CHECK && toBase32(await checksum(seed)) === toBase32(raw.subarray(SEED))
  if (!ok) throw new BadRecoveryCode('that recovery code has a typing mistake in it')
  const sign = await signKey(await hkdf(seed, 'sids/2/owner/sign'))
  const box = await boxKey(await hkdf(seed, 'sids/2/owner/box'))
  return { space: await spaceIdOf(sign.pub, box.pub), sign, box, pair: await hkdf(seed, 'sids/2/owner/pair') }
}

/** A space is named after its owner's public keys, so the name itself proves who owns it. */
export async function spaceIdOf(sign: Uint8Array, box: Uint8Array): Promise<string> {
  return toBase32((await sha256(concat(utf8('sids/2/space'), sign, box))).subarray(0, 15))
}

export async function deviceIdOf(sign: Uint8Array, box: Uint8Array): Promise<string> {
  return toBase32((await sha256(concat(utf8('sids/2/device'), sign, box))).subarray(0, 10))
}

export async function deviceFrom(seed: Uint8Array): Promise<DeviceKeys> {
  const sign = await signKey(await hkdf(seed, 'sids/2/device/sign'))
  const box = await boxKey(await hkdf(seed, 'sids/2/device/box'))
  return { id: await deviceIdOf(sign.pub, box.pub), seed, sign, box }
}
