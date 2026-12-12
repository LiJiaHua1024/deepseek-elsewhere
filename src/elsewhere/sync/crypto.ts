import { argon2idAsync } from '@noble/hashes/argon2'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'
import { sha512 } from '@noble/hashes/sha512'
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils'
import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import { gunzipSync, gzipSync } from 'fflate'
import type { Argon2KdfParams, VaultKeyDocument } from './types.js'

export const VAULT_KEY_VERSION = 1
export const DEFAULT_ARGON2_M = 65536
export const DEFAULT_ARGON2_T = 3
export const DEFAULT_ARGON2_P = 1
export const DEFAULT_ARGON2_ASYNC_TICK = 16

const ELW1_MAGIC = [0x45, 0x4c, 0x57, 0x31] as const // "ELW1"
const ELW1_SUITE_XCHACHA_HKDF_SHA512 = 0x01
const ELW1_FLAG_RAW = 0x00
const ELW1_FLAG_GZIP = 0x01
const ELW1_HEADER_LENGTH = 32
const ELW1_TAG_LENGTH = 16
const GZIP_MIN_BYTES = 512

const decoder = new TextDecoder('utf-8', { fatal: true })

export const utf8Bytes = (text: string): Uint8Array => utf8ToBytes(text)

export const bytesToUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes)

export const bytesToBase64 = (bytes: Uint8Array): string => {
  const chunks: string[] = []
  const chunkSize = 0x4000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(bytes.length, i + chunkSize)
    let str = ''
    for (let j = i; j < end; j += 1) {
      str += String.fromCharCode(bytes[j])
    }
    chunks.push(str)
  }
  return btoa(chunks.join(''))
}

export const base64ToBytes = (base64: string): Uint8Array => {
  const clean = base64.replace(/\s+/g, '')
  const binary = atob(clean)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export const sha256Hex = (input: Uint8Array | string): string =>
  bytesToHex(sha256(typeof input === 'string' ? utf8ToBytes(input) : input))

export const randomBytes = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length)
  globalThis.crypto.getRandomValues(bytes)
  return bytes
}

export const createUuidV4 = (): string => {
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytesToHex(bytes)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const vaultKeyAad = (vaultId: string): Uint8Array =>
  utf8ToBytes(`elsewhere:vault-key:v1:${vaultId}`)

export const deriveKekFromPassphrase = async (
  passphrase: string,
  kdf: Pick<Argon2KdfParams, 'm' | 't' | 'p' | 'salt'>,
  asyncTick = DEFAULT_ARGON2_ASYNC_TICK
): Promise<Uint8Array> => {
  const normalized = passphrase.normalize('NFC')
  const saltBytes = base64ToBytes(kdf.salt)
  if (saltBytes.length < 8) {
    throw new Error('Invalid KDF salt length')
  }
  return argon2idAsync(utf8ToBytes(normalized), saltBytes, {
    m: kdf.m,
    t: kdf.t,
    p: kdf.p,
    dkLen: 32,
    asyncTick,
  })
}

export const createVaultKey = async (
  passphrase: string,
  options?: { m?: number; t?: number; p?: number; now?: number; asyncTick?: number }
): Promise<{ dek: Uint8Array; vaultKey: VaultKeyDocument }> => {
  const dek = randomBytes(32)
  const vaultId = createUuidV4()
  const salt = randomBytes(16)
  const nonce = randomBytes(24)
  const m = options?.m ?? DEFAULT_ARGON2_M
  const t = options?.t ?? DEFAULT_ARGON2_T
  const p = options?.p ?? DEFAULT_ARGON2_P
  const kdf: Argon2KdfParams = {
    alg: 'argon2id',
    m,
    t,
    p,
    salt: bytesToBase64(salt),
  }
  const kek = await deriveKekFromPassphrase(passphrase, kdf, options?.asyncTick)
  const aadStr = `elsewhere:vault-key:v1:${vaultId}`
  const ciphertext = xchacha20poly1305(kek, nonce, utf8ToBytes(aadStr)).encrypt(dek)
  kek.fill(0)
  return {
    dek,
    vaultKey: {
      version: VAULT_KEY_VERSION,
      vaultId,
      kdf,
      wrap: {
        alg: 'xchacha20-poly1305',
        nonce: bytesToBase64(nonce),
        aad: aadStr,
        ciphertext: bytesToBase64(ciphertext),
      },
      updatedAt: options?.now ?? Date.now(),
    },
  }
}

export const unlockVaultKey = async (
  vaultKey: VaultKeyDocument,
  passphrase: string,
  options?: { asyncTick?: number }
): Promise<Uint8Array> => {
  if (
    !vaultKey ||
    vaultKey.version !== VAULT_KEY_VERSION ||
    vaultKey.kdf?.alg !== 'argon2id' ||
    vaultKey.wrap?.alg !== 'xchacha20-poly1305'
  ) {
    throw new Error('Unsupported vault key format')
  }
  const kek = await deriveKekFromPassphrase(passphrase, vaultKey.kdf, options?.asyncTick)
  try {
    const nonce = base64ToBytes(vaultKey.wrap.nonce)
    const ciphertext = base64ToBytes(vaultKey.wrap.ciphertext)
    const aad = vaultKeyAad(vaultKey.vaultId)
    if (vaultKey.wrap.aad !== bytesToUtf8(aad)) {
      throw new Error('Vault key AAD mismatch')
    }
    const dek = xchacha20poly1305(kek, nonce, aad).decrypt(ciphertext)
    if (dek.length !== 32) {
      throw new Error('Invalid DEK length')
    }
    return dek
  } finally {
    kek.fill(0)
  }
}

export const rewrapVaultKey = async (
  current: VaultKeyDocument,
  dek: Uint8Array,
  newPassphrase: string,
  options?: { m?: number; t?: number; p?: number; now?: number; asyncTick?: number }
): Promise<VaultKeyDocument> => {
  if (dek.length !== 32) {
    throw new Error('Invalid DEK length')
  }
  const salt = randomBytes(16)
  const nonce = randomBytes(24)
  const kdf: Argon2KdfParams = {
    alg: 'argon2id',
    m: options?.m ?? current.kdf.m ?? DEFAULT_ARGON2_M,
    t: options?.t ?? current.kdf.t ?? DEFAULT_ARGON2_T,
    p: options?.p ?? current.kdf.p ?? DEFAULT_ARGON2_P,
    salt: bytesToBase64(salt),
  }
  const kek = await deriveKekFromPassphrase(newPassphrase, kdf, options?.asyncTick)
  const aadStr = `elsewhere:vault-key:v1:${current.vaultId}`
  const ciphertext = xchacha20poly1305(kek, nonce, utf8ToBytes(aadStr)).encrypt(dek)
  kek.fill(0)
  return {
    version: VAULT_KEY_VERSION,
    vaultId: current.vaultId,
    kdf,
    wrap: {
      alg: 'xchacha20-poly1305',
      nonce: bytesToBase64(nonce),
      aad: aadStr,
      ciphertext: bytesToBase64(ciphertext),
    },
    updatedAt: options?.now ?? Date.now(),
  }
}

const deriveObjectSubkey = (
  dek: Uint8Array,
  nonce: Uint8Array,
  canonicalPath: string
): Uint8Array => hkdf(sha512, dek, nonce, utf8ToBytes(`elsewhere:obj:v1:${canonicalPath}`), 32)

const buildObjectAad = (header: Uint8Array, canonicalPath: string): Uint8Array =>
  concatBytes(header, utf8ToBytes('|'), utf8ToBytes(canonicalPath))

export const encryptObject = (
  dek: Uint8Array,
  canonicalPath: string,
  plaintext: Uint8Array,
  options?: { compress?: boolean }
): Uint8Array => {
  if (dek.length !== 32) {
    throw new Error('Invalid DEK length')
  }
  // secrets.enc 严禁压缩，防止压缩侧信道泄露凭据长度特征
  const shouldCompress =
    canonicalPath !== 'secrets.enc' &&
    !canonicalPath.endsWith('/secrets.enc') &&
    options?.compress === true &&
    plaintext.byteLength > GZIP_MIN_BYTES
  const flags = shouldCompress ? ELW1_FLAG_GZIP : ELW1_FLAG_RAW
  const body = shouldCompress ? gzipSync(plaintext) : plaintext
  const nonce = randomBytes(24)

  const header = new Uint8Array(ELW1_HEADER_LENGTH)
  header[0] = ELW1_MAGIC[0]
  header[1] = ELW1_MAGIC[1]
  header[2] = ELW1_MAGIC[2]
  header[3] = ELW1_MAGIC[3]
  header[4] = ELW1_SUITE_XCHACHA_HKDF_SHA512
  header[5] = flags
  header[6] = 0x00
  header[7] = 0x00
  header.set(nonce, 8)

  const subkey = deriveObjectSubkey(dek, nonce, canonicalPath)
  const aad = buildObjectAad(header, canonicalPath)
  try {
    const ciphertext = xchacha20poly1305(subkey, nonce, aad).encrypt(body)
    return concatBytes(header, ciphertext)
  } finally {
    subkey.fill(0)
  }
}

export const decryptObject = (
  dek: Uint8Array,
  canonicalPath: string,
  envelope: Uint8Array
): Uint8Array => {
  if (dek.length !== 32) {
    throw new Error('Invalid DEK length')
  }
  if (envelope.byteLength < ELW1_HEADER_LENGTH + ELW1_TAG_LENGTH) {
    throw new Error('Encrypted object is truncated')
  }
  if (
    envelope[0] !== ELW1_MAGIC[0] ||
    envelope[1] !== ELW1_MAGIC[1] ||
    envelope[2] !== ELW1_MAGIC[2] ||
    envelope[3] !== ELW1_MAGIC[3]
  ) {
    throw new Error('Invalid encrypted object magic')
  }
  if (envelope[4] !== ELW1_SUITE_XCHACHA_HKDF_SHA512) {
    throw new Error('Unsupported cipher suite')
  }
  const flags = envelope[5]
  if (flags !== ELW1_FLAG_RAW && flags !== ELW1_FLAG_GZIP) {
    throw new Error('Invalid encrypted object flags')
  }
  if (envelope[6] !== 0x00 || envelope[7] !== 0x00) {
    throw new Error('Invalid encrypted object header')
  }

  const header = envelope.subarray(0, ELW1_HEADER_LENGTH)
  const nonce = envelope.subarray(8, ELW1_HEADER_LENGTH)
  const ciphertext = envelope.subarray(ELW1_HEADER_LENGTH)
  const subkey = deriveObjectSubkey(dek, nonce, canonicalPath)
  const aad = buildObjectAad(header, canonicalPath)
  let body: Uint8Array
  try {
    body = xchacha20poly1305(subkey, nonce, aad).decrypt(ciphertext)
  } finally {
    subkey.fill(0)
  }
  return flags === ELW1_FLAG_GZIP ? gunzipSync(body) : body
}
