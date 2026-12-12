import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'
import {
  VAULT_KEY_VERSION,
  base64ToBytes,
  bytesToUtf8,
  createVaultKey,
  decryptObject,
  encryptObject,
  rewrapVaultKey,
  sha256Hex,
  unlockVaultKey,
  utf8Bytes,
} from '../src/elsewhere/sync/crypto.js'

const FAST_KDF = { m: 256, t: 1, p: 1, asyncTick: 4 }

describe('Elsewhere sync E2EE crypto (ELW1 + vault-key)', () => {
  it('creates vault-key.json, unlocks with NFC passphrase, rejects wrong passphrase, and rewraps DEK cleanly', async () => {
    const passNfd = 'correct-horse-e\u0301clair-passphrase'
    const passNfc = 'correct-horse-\u00e9clair-passphrase'
    const newPass = 'brand-new-stronger-passphrase-2026'

    const { dek, vaultKey } = await createVaultKey(passNfd, FAST_KDF)
    assert.equal(vaultKey.version, VAULT_KEY_VERSION)
    assert.equal(vaultKey.kdf.alg, 'argon2id')
    assert.equal(vaultKey.wrap.alg, 'xchacha20-poly1305')
    assert.equal(vaultKey.wrap.aad, `elsewhere:vault-key:v1:${vaultKey.vaultId}`)
    assert.equal(dek.length, 32)
    assert.equal(base64ToBytes(vaultKey.kdf.salt).length, 16)
    assert.equal(base64ToBytes(vaultKey.wrap.nonce).length, 24)
    assert.equal(base64ToBytes(vaultKey.wrap.ciphertext).length, 48)

    // 解锁应支持 Unicode NFC 等价口令
    const unlocked = await unlockVaultKey(vaultKey, passNfc, { asyncTick: 4 })
    assert.deepEqual(unlocked, dek)

    // 错误口令必须认证失败
    await assert.rejects(() => unlockVaultKey(vaultKey, 'wrong-passphrase', { asyncTick: 4 }))

    // 加密一段测试数据（模拟历史密文）
    const historicalEnvelope = encryptObject(
      dek,
      'sessions/old-chat.enc',
      utf8Bytes(JSON.stringify({ id: 'old-chat', msg: '你好 Elsewhere' })),
      { compress: true }
    )

    // 修改口令仅重包同一份 DEK，不重传历史密文
    const rewrapped = await rewrapVaultKey(vaultKey, dek, newPass, FAST_KDF)
    assert.equal(rewrapped.vaultId, vaultKey.vaultId)
    assert.notEqual(rewrapped.kdf.salt, vaultKey.kdf.salt)
    assert.notEqual(rewrapped.wrap.nonce, vaultKey.wrap.nonce)

    await assert.rejects(() => unlockVaultKey(rewrapped, passNfc, { asyncTick: 4 }))
    const dekAfterRewrap = await unlockVaultKey(rewrapped, newPass, { asyncTick: 4 })
    assert.deepEqual(dekAfterRewrap, dek)

    // 新口令解出的 DEK 必须可直接解开旧密文
    const decrypted = JSON.parse(
      bytesToUtf8(decryptObject(dekAfterRewrap, 'sessions/old-chat.enc', historicalEnvelope))
    )
    assert.deepEqual(decrypted, { id: 'old-chat', msg: '你好 Elsewhere' })
  })

  it('supports default RFC 9106 Argon2id parameters end-to-end', async () => {
    const { dek, vaultKey } = await createVaultKey('default-rfc9106-passphrase')
    assert.equal(vaultKey.kdf.m, 65536)
    assert.equal(vaultKey.kdf.t, 3)
    assert.equal(vaultKey.kdf.p, 1)

    const unlocked = await unlockVaultKey(vaultKey, 'default-rfc9106-passphrase')
    assert.deepEqual(unlocked, dek)
  })

  it('round-trips empty bytes, small UTF-8, compressible JSON (>512B), and large binary payloads', async () => {
    const { dek } = await createVaultKey('round-trip-pass', FAST_KDF)

    // 1. 空字节
    const emptyEnv = encryptObject(dek, 'files/empty.enc', new Uint8Array(0))
    assert.equal(bytesToUtf8(emptyEnv.subarray(0, 4)), 'ELW1')
    assert.equal(emptyEnv[4], 0x01)
    assert.equal(emptyEnv[5], 0x00)
    assert.deepEqual(decryptObject(dek, 'files/empty.enc', emptyEnv), new Uint8Array(0))

    // 2. 小于等于 512 B 不压缩
    const smallJson = utf8Bytes(JSON.stringify({ hello: '世界', ok: true }))
    const smallEnv = encryptObject(dek, 'sessions/s1.enc', smallJson, { compress: true })
    assert.equal(smallEnv[5], 0x00)
    assert.deepEqual(decryptObject(dek, 'sessions/s1.enc', smallEnv), smallJson)

    // 3. 大于 512 B 且允许压缩时启用 gzip (flags = 0x01)
    const bigJson = utf8Bytes(JSON.stringify({ text: '重复文本片段-'.repeat(120) }))
    assert.ok(bigJson.byteLength > 512)
    const compressedEnv = encryptObject(dek, 'sessions/big.enc', bigJson, { compress: true })
    assert.equal(compressedEnv[5], 0x01)
    assert.ok(compressedEnv.byteLength < bigJson.byteLength)
    assert.deepEqual(decryptObject(dek, 'sessions/big.enc', compressedEnv), bigJson)

    // 4. 大二进制（files/*.enc 默认不压缩 flags = 0x00）
    const binary = new Uint8Array(96 * 1024)
    for (let i = 0; i < binary.length; i += 1) {
      binary[i] = (i * 31 + 7) & 0xff
    }
    const binEnv = encryptObject(dek, 'files/img-1.enc', binary, { compress: false })
    assert.equal(binEnv[5], 0x00)
    assert.deepEqual(decryptObject(dek, 'files/img-1.enc', binEnv), binary)
  })

  it('forces flags = 0x00 (uncompressed) for secrets.enc even when compress: true and >512 bytes', async () => {
    const { dek } = await createVaultKey('secrets-pass', FAST_KDF)
    const secretPayload = utf8Bytes(
      JSON.stringify({
        officialApiKey: `sk-${'a'.repeat(700)}`,
        providerApiKeys: { p1: 'sk-provider-secret' },
      })
    )
    assert.ok(secretPayload.byteLength > 512)

    const env = encryptObject(dek, 'secrets.enc', secretPayload, { compress: true })
    assert.equal(env[5], 0x00)
    assert.deepEqual(decryptObject(dek, 'secrets.enc', env), secretPayload)
  })

  it('rejects ciphertext tampering, header modification, and cross-path object swapping', async () => {
    const { dek } = await createVaultKey('tamper-test-pass', FAST_KDF)
    const plain = utf8Bytes(JSON.stringify({ secret: 'top-secret-data', count: 42 }))
    const envelope = encryptObject(dek, 'sessions/chat-a.enc', plain, { compress: true })

    // 1. 翻转密文区任一字节
    for (const index of [32, Math.floor((32 + envelope.length) / 2), envelope.length - 1]) {
      const tampered = Uint8Array.from(envelope)
      tampered[index] ^= 0x01
      assert.throws(() => decryptObject(dek, 'sessions/chat-a.enc', tampered))
    }

    // 2. 篡改头部魔数/版本/标志位/保留位
    const badMagic = Uint8Array.from(envelope)
    badMagic[0] = 0x58
    assert.throws(() => decryptObject(dek, 'sessions/chat-a.enc', badMagic))

    const badVersion = Uint8Array.from(envelope)
    badVersion[4] = 0x02
    assert.throws(() => decryptObject(dek, 'sessions/chat-a.enc', badVersion))

    const badFlags = Uint8Array.from(envelope)
    badFlags[5] ^= 0x01
    assert.throws(() => decryptObject(dek, 'sessions/chat-a.enc', badFlags))

    const badReserved = Uint8Array.from(envelope)
    badReserved[6] = 0x01
    assert.throws(() => decryptObject(dek, 'sessions/chat-a.enc', badReserved))

    // 3. 跨路径掉包（将 path A 的密文放到 path B 解密）必须因 AAD/HKDF 不匹配而失败
    assert.throws(() => decryptObject(dek, 'sessions/chat-b.enc', envelope))

    // 4. 错误密钥
    const { dek: otherDek } = await createVaultKey('other-pass', FAST_KDF)
    assert.throws(() => decryptObject(otherDek, 'sessions/chat-a.enc', envelope))
  })

  it('executes crypto primitives cleanly when BigInt is unavailable (Chrome 60-66 compatibility)', () => {
    const script = `
      globalThis.BigInt = undefined;
      import('./src/elsewhere/sync/crypto.js').then(async (crypto) => {
        if (typeof BigInt !== 'undefined') throw new Error('BigInt should be undefined');
        if (crypto.sha256Hex('abc') !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') {
          throw new Error('sha256 vector mismatch');
        }
        const { dek, vaultKey } = await crypto.createVaultKey('chrome60-pass', { m: 256, t: 1, p: 1, asyncTick: 2 });
        const unlocked = await crypto.unlockVaultKey(vaultKey, 'chrome60-pass', { asyncTick: 2 });
        const env = crypto.encryptObject(unlocked, 'sessions/c60.enc', crypto.utf8Bytes('hello chrome 60'), { compress: true });
        const out = crypto.bytesToUtf8(crypto.decryptObject(dek, 'sessions/c60.enc', env));
        if (out !== 'hello chrome 60') throw new Error('round-trip mismatch');
      });
    `
    execFileSync(
      process.execPath,
      [
        '--experimental-transform-types',
        '--import',
        './tests/ts-loader.mjs',
        '--input-type=module',
        '-e',
        script,
      ],
      { cwd: process.cwd(), stdio: 'pipe' }
    )
    assert.equal(
      sha256Hex('abc'),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
  })
})
