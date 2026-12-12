import { SyncConflictError } from './backends/errors.js'
import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  createUuidV4,
  decryptObject,
  encryptObject,
  sha256Hex,
  utf8Bytes,
} from './crypto.js'
import type { SyncBackend, SyncManifest, VaultKeyDocument } from './types.js'

export const SYNC_HEAD_PATH = 'sync-head.json'

export type WireHead = {
  version: 2
  vaultKey: VaultKeyDocument | null
  manifest: string
}

export const createEmptyManifest = (deviceId: string): SyncManifest => ({
  version: 1,
  deviceId,
  updatedAt: 0,
  sessions: {},
  sessionTombstones: {},
  files: {},
})

export const revisionPath = (canonicalPath: string): string =>
  `objects/${createUuidV4()}/${canonicalPath}`

// ---------- 稳定 canonical 路径（legacy 平面布局与新 objects/ 布局共用同一 canonical 名） ----------
export const sessionCanonicalPath = (encrypted: boolean, id: string) =>
  encrypted ? `sessions/${id}.enc` : `sessions/${id}.json`
export const fileCanonicalPath = (encrypted: boolean, id: string) =>
  encrypted ? `files/${id}.enc` : `files/${id}.bin`
export const settingsCanonicalPath = (encrypted: boolean) =>
  encrypted ? 'settings.enc' : 'settings.json'
export const memoryCanonicalPath = (encrypted: boolean, notePath: string) =>
  encrypted ? `memory/${sha256Hex(notePath)}.enc` : `memory/${notePath}`
export const SECRETS_CANONICAL_PATH = 'secrets.enc'

export const LEGACY_VAULT_KEY_PATH = 'vault-key.json'
export const legacyManifestPath = (encrypted: boolean) =>
  encrypted ? 'manifest.enc' : 'manifest.json'

// ---------- 双布局解析：有 objectKey 用 objectKey，否则回退 legacy 稳定路径 ----------
const OBJECTS_KEY_PREFIX =
  /^objects\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//

const assertSafeCanonical = (canonical: string): void => {
  for (const segment of canonical.split('/')) {
    if (segment === '.' || segment === '..') {
      throw new Error('云端对象路径无效')
    }
  }
}

/**
 * 显式 objectKey 必须等于 legacy canonical 键，或 objects/<有效 uuid>/<canonical>。
 * 除此之外（包括 sync-head.json、其他命名空间、跨对象指向）一律拒绝，
 * 使损坏/恶意的 manifest 在任何读写与删除目标计算之前失败。
 */
export const resolveObjectKey = (explicit: string | undefined, canonical: string): string => {
  assertSafeCanonical(canonical)
  if (explicit === undefined || explicit === canonical) {
    return canonical
  }
  const prefix = OBJECTS_KEY_PREFIX.exec(explicit)?.[0]
  if (!prefix || explicit.slice(prefix.length) !== canonical) {
    throw new Error('云端对象路径无效')
  }
  return explicit
}

export const resolveSessionObjectKey = (
  entry: { objectKey?: string } | undefined,
  id: string,
  encrypted: boolean
): string => resolveObjectKey(entry?.objectKey, sessionCanonicalPath(encrypted, id))

export const resolveFileObjectKey = (
  entry: { objectKey?: string } | undefined,
  id: string,
  encrypted: boolean
): string => resolveObjectKey(entry?.objectKey, fileCanonicalPath(encrypted, id))

export const resolveSettingsObjectKey = (
  settings: { objectKey?: string } | undefined,
  encrypted: boolean
): string => resolveObjectKey(settings?.objectKey, settingsCanonicalPath(encrypted))

export const resolveSecretsObjectKey = (
  settings: { secretsObjectKey?: string } | undefined
): string => resolveObjectKey(settings?.secretsObjectKey, SECRETS_CANONICAL_PATH)

export const resolveMemoryObjectKey = (
  entry: { objectKey?: string } | undefined,
  notePath: string,
  encrypted: boolean
): string => resolveObjectKey(entry?.objectKey, memoryCanonicalPath(encrypted, notePath))

export const collectReferencedKeys = (manifest: SyncManifest, encrypted: boolean): Set<string> => {
  const keys = new Set<string>()
  for (const [id, entry] of Object.entries(manifest.sessions)) {
    keys.add(resolveSessionObjectKey(entry, id, encrypted))
  }
  for (const [id, entry] of Object.entries(manifest.files)) {
    keys.add(resolveFileObjectKey(entry, id, encrypted))
  }
  if (manifest.settings) {
    keys.add(resolveSettingsObjectKey(manifest.settings, encrypted))
    if (manifest.settings.hasSecrets) {
      keys.add(resolveSecretsObjectKey(manifest.settings))
    }
  }
  if (manifest.memory) {
    for (const [notePath, entry] of Object.entries(manifest.memory.notes)) {
      keys.add(resolveMemoryObjectKey(entry, notePath, encrypted))
    }
  }
  return keys
}

// ---------- 编解码 ----------
export const encodeHead = (
  manifest: SyncManifest,
  vaultKey: VaultKeyDocument | null,
  dek: Uint8Array | null
): Uint8Array => {
  const manifestJson = JSON.stringify(manifest)
  const wire: WireHead = {
    version: 2,
    vaultKey,
    manifest: dek
      ? bytesToBase64(
          encryptObject(dek, SYNC_HEAD_PATH, utf8Bytes(manifestJson), { compress: true })
        )
      : manifestJson,
  }
  return utf8Bytes(JSON.stringify(wire))
}

export const parseWireHead = (bytes: Uint8Array): WireHead => {
  let parsed: unknown
  try {
    parsed = JSON.parse(bytesToUtf8(bytes))
  } catch {
    throw new Error('云端同步头不是有效 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('云端同步头结构无效')
  }
  const obj = parsed as Record<string, unknown>
  if (obj.version !== 2) {
    throw new Error('云端同步头版本不受支持')
  }
  if (typeof obj.manifest !== 'string') {
    throw new Error('云端同步头缺少 manifest 字段')
  }
  if (obj.vaultKey !== null && (typeof obj.vaultKey !== 'object' || Array.isArray(obj.vaultKey))) {
    throw new Error('云端同步头 vaultKey 字段无效')
  }
  return obj as unknown as WireHead
}

export const decodeHeadManifest = (wire: WireHead, dek: Uint8Array | null): SyncManifest => {
  if (wire.vaultKey) {
    if (!dek) {
      throw new Error('缺少解密密钥')
    }
    const plain = decryptObject(dek, SYNC_HEAD_PATH, base64ToBytes(wire.manifest))
    return JSON.parse(bytesToUtf8(plain)) as SyncManifest
  }
  return JSON.parse(wire.manifest) as SyncManifest
}

export type RemoteHeadSnapshot = {
  format: 'head' | 'legacy' | 'empty'
  root: { exists: boolean; etag?: string }
  vaultKey: VaultKeyDocument | null
  manifest: SyncManifest | null
  locked: boolean
  encrypted: boolean
  legacyManifestPath: 'manifest.enc' | 'manifest.json' | null
}

export const readRemoteHead = async (
  backend: SyncBackend,
  options: {
    deviceId: string
    resolveDek?: (vaultKey: VaultKeyDocument) => Uint8Array | null
    signal?: AbortSignal
  }
): Promise<RemoteHeadSnapshot> => {
  const signal = options.signal
  const headObj = await backend.getObject(SYNC_HEAD_PATH, signal)
  if (headObj) {
    const wire = parseWireHead(headObj.bytes)
    const dek = wire.vaultKey ? (options.resolveDek?.(wire.vaultKey) ?? null) : null
    if (wire.vaultKey && !dek) {
      return {
        format: 'head',
        root: { exists: true, ...(headObj.etag ? { etag: headObj.etag } : {}) },
        vaultKey: wire.vaultKey,
        manifest: null,
        locked: true,
        encrypted: true,
        legacyManifestPath: null,
      }
    }
    return {
      format: 'head',
      root: { exists: true, ...(headObj.etag ? { etag: headObj.etag } : {}) },
      vaultKey: wire.vaultKey,
      manifest: decodeHeadManifest(wire, dek),
      locked: false,
      encrypted: wire.vaultKey !== null,
      legacyManifestPath: null,
    }
  }

  // legacy 回退：vault-key.json + manifest.enc / manifest.json
  const vkObj = await backend.getObject(LEGACY_VAULT_KEY_PATH, signal)
  let vaultKey: VaultKeyDocument | null = null
  if (vkObj) {
    vaultKey = JSON.parse(bytesToUtf8(vkObj.bytes)) as VaultKeyDocument
    if (!vaultKey || typeof vaultKey !== 'object' || vaultKey.version !== 1) {
      throw new Error('云端 vault-key.json 结构无效')
    }
  }
  const encrypted = vaultKey !== null
  const mPath = legacyManifestPath(encrypted)
  const mObj = await backend.getObject(mPath, signal)
  const dek = vaultKey ? (options.resolveDek?.(vaultKey) ?? null) : null

  if (!mObj) {
    // 无 manifest：加密态视为加密空库，明文态视为空远端
    return {
      format: vaultKey ? 'legacy' : 'empty',
      root: { exists: false },
      vaultKey,
      manifest: createEmptyManifest(options.deviceId),
      locked: Boolean(vaultKey && !dek),
      encrypted,
      legacyManifestPath: vaultKey ? mPath : null,
    }
  }

  if (encrypted && !dek) {
    return {
      format: 'legacy',
      root: { exists: false },
      vaultKey,
      manifest: null,
      locked: true,
      encrypted,
      legacyManifestPath: mPath,
    }
  }
  const manifest = encrypted
    ? (JSON.parse(bytesToUtf8(decryptObject(dek as Uint8Array, mPath, mObj.bytes))) as SyncManifest)
    : (JSON.parse(bytesToUtf8(mObj.bytes)) as SyncManifest)
  return {
    format: 'legacy',
    root: { exists: false },
    vaultKey,
    manifest,
    locked: false,
    encrypted,
    legacyManifestPath: mPath,
  }
}

export const getRequiredObject = async (
  backend: SyncBackend,
  key: string,
  signal?: AbortSignal
): Promise<{ bytes: Uint8Array; etag?: string }> => {
  const obj = await backend.getObject(key, signal)
  if (!obj) {
    throw new SyncConflictError(`云端引用的对象缺失: ${key}`)
  }
  return obj
}

export type PublishHeadResult = {
  cleanupFailures: string[]
}

/**
 * 原子发布共享头：对象先写入唯一路径，最后以 CAS 提交 sync-head.json，
 * 提交成功后仅回收上一头不再引用的确切旧键。CAS 冲突时仅清理本次暂存的唯一对象。
 */
export const publishHead = async (
  backend: SyncBackend,
  snapshot: Pick<RemoteHeadSnapshot, 'root'>,
  bytes: Uint8Array,
  puts: { path: string; bytes: Uint8Array; contentType?: string }[],
  retiredPaths: string[],
  signal?: AbortSignal,
  options?: { preStagedKeys?: string[] }
): Promise<PublishHeadResult> => {
  const headPut = { path: SYNC_HEAD_PATH, bytes, contentType: 'application/json' }
  if (backend.commitBatch) {
    await backend.commitBatch({ puts: [...puts, headPut], deletes: retiredPaths }, signal)
    return { cleanupFailures: [] }
  }

  if (snapshot.root.exists && !snapshot.root.etag) {
    throw new Error('Cloud storage did not expose an ETag; conditional sync cannot continue')
  }
  for (const put of puts) {
    await backend.putObject(put.path, put.bytes, { contentType: put.contentType }, signal)
  }
  try {
    await backend.putObject(
      SYNC_HEAD_PATH,
      bytes,
      {
        contentType: 'application/json',
        ...(snapshot.root.exists
          ? { ifMatch: snapshot.root.etag as string }
          : { ifNoneMatch: '*' as const }),
      },
      signal
    )
  } catch (error) {
    if (error instanceof SyncConflictError) {
      // 明确的 CAS 失败：本次暂存对象不可能被任何头引用，尽力清理
      const staged = [...puts.map((p) => p.path), ...(options?.preStagedKeys ?? [])]
      for (const key of staged) {
        try {
          await backend.deleteObject(key)
        } catch {
          // 尽力清理，失败可接受
        }
      }
    }
    // 网络等结果不明的失败：不删除任何可能被已提交头引用的对象
    throw error
  }

  // 已提交：仅回收上一头中被替换的确切旧键，绝不按命名空间整体清除
  const cleanupFailures: string[] = []
  for (const path of retiredPaths) {
    try {
      await backend.deleteObject(path, signal)
    } catch {
      cleanupFailures.push(path)
    }
  }
  return { cleanupFailures }
}

export type MigrateVaultResult = {
  changed: boolean
  cleanupFailures: string[]
  vaultKey: VaultKeyDocument | null
}

const MIGRATE_MAX_RETRIES = 2

/**
 * 后端级加密态迁移：以远端头为唯一事实来源，逐对象取回、解密、重加密（或转明文），
 * 一次性以 CAS 发布新 manifest + 密钥（或 null）。staged PUT 或 CAS 失败时旧数据与密钥保持权威。
 */
export const migrateRemoteVault = async ({
  backend,
  target,
  getSourceDek,
  deviceId,
  signal,
}: {
  backend: SyncBackend
  target: { vaultKey: VaultKeyDocument; dek: Uint8Array } | null
  getSourceDek: (vaultId: string) => Uint8Array | null
  deviceId: string
  signal?: AbortSignal
}): Promise<MigrateVaultResult> => {
  for (let attempt = 0; attempt <= MIGRATE_MAX_RETRIES; attempt += 1) {
    signal?.throwIfAborted()
    const snapshot = await readRemoteHead(backend, {
      deviceId,
      resolveDek: (vk) => getSourceDek(vk.vaultId),
      signal,
    })
    if (snapshot.locked || (snapshot.vaultKey && !getSourceDek(snapshot.vaultKey.vaultId))) {
      throw new Error('缺少当前云端加密密钥的本地凭据，请先解锁')
    }
    const sourceEncrypted = snapshot.encrypted
    const sourceDek =
      sourceEncrypted && snapshot.vaultKey ? getSourceDek(snapshot.vaultKey.vaultId) : null
    if (!sourceEncrypted && !target) {
      // 远端已是明文：仅本地配置需要清理，绝不删除任何数据
      return { changed: false, cleanupFailures: [], vaultKey: null }
    }
    const manifest = snapshot.manifest ?? createEmptyManifest(deviceId)
    const targetEncrypted = target !== null

    type WorkItem = {
      domain: 'session' | 'file' | 'settings' | 'secrets' | 'note'
      id: string
      oldKey: string
      canonical: string
      compress: boolean
      contentType: string
    }
    const work: WorkItem[] = []
    for (const [id, entry] of Object.entries(manifest.sessions)) {
      work.push({
        domain: 'session',
        id,
        oldKey: resolveSessionObjectKey(entry, id, sourceEncrypted),
        canonical: sessionCanonicalPath(targetEncrypted, id),
        compress: true,
        contentType: targetEncrypted ? 'application/octet-stream' : 'application/json',
      })
    }
    for (const [id, entry] of Object.entries(manifest.files)) {
      work.push({
        domain: 'file',
        id,
        oldKey: resolveFileObjectKey(entry, id, sourceEncrypted),
        canonical: fileCanonicalPath(targetEncrypted, id),
        compress: false,
        contentType: targetEncrypted
          ? 'application/octet-stream'
          : entry.mimeType || 'application/octet-stream',
      })
    }
    if (manifest.settings) {
      work.push({
        domain: 'settings',
        id: 'settings',
        oldKey: resolveSettingsObjectKey(manifest.settings, sourceEncrypted),
        canonical: settingsCanonicalPath(targetEncrypted),
        compress: true,
        contentType: targetEncrypted ? 'application/octet-stream' : 'application/json',
      })
      if (manifest.settings.hasSecrets && targetEncrypted) {
        work.push({
          domain: 'secrets',
          id: 'secrets',
          oldKey: resolveSecretsObjectKey(manifest.settings),
          canonical: SECRETS_CANONICAL_PATH,
          compress: false,
          contentType: 'application/octet-stream',
        })
      }
    }
    if (manifest.memory) {
      for (const [notePath, entry] of Object.entries(manifest.memory.notes)) {
        work.push({
          domain: 'note',
          id: notePath,
          oldKey: resolveMemoryObjectKey(entry, notePath, sourceEncrypted),
          canonical: memoryCanonicalPath(targetEncrypted, notePath),
          compress: targetEncrypted,
          contentType: targetEncrypted
            ? 'application/octet-stream'
            : 'text/markdown; charset=utf-8',
        })
      }
    }

    const nextManifest: SyncManifest = JSON.parse(JSON.stringify(manifest)) as SyncManifest
    nextManifest.deviceId = deviceId
    nextManifest.updatedAt = Date.now()

    const batch = Boolean(backend.commitBatch)
    const collectedPuts: { path: string; bytes: Uint8Array; contentType?: string }[] = []
    const preStagedKeys: string[] = []

    // 无 ETag 的非批量后端无法 CAS，在任何暂存前失败
    if (!batch && snapshot.root.exists && !snapshot.root.etag) {
      throw new Error('Cloud storage did not expose an ETag; conditional sync cannot continue')
    }

    const rollbackStaged = async () => {
      for (const key of preStagedKeys) {
        try {
          await backend.deleteObject(key)
        } catch {
          // 尽力回滚，失败可接受
        }
      }
    }

    try {
      for (const item of work) {
        signal?.throwIfAborted()
        const obj = await getRequiredObject(backend, item.oldKey, signal)
        let plain = sourceEncrypted
          ? decryptObject(sourceDek as Uint8Array, item.oldKey, obj.bytes)
          : obj.bytes
        // 记忆笔记在两种加密态下字节表示不同：加密态为 JSON 信封，明文态为原始 Markdown
        if (item.domain === 'note') {
          if (!sourceEncrypted && targetEncrypted) {
            const entry = manifest.memory?.notes[item.id]
            plain = utf8Bytes(
              JSON.stringify({
                path: item.id,
                content: bytesToUtf8(plain),
                updatedAt: entry?.updatedAt ?? Date.now(),
              })
            )
          } else if (sourceEncrypted && !targetEncrypted) {
            try {
              const envelope = JSON.parse(bytesToUtf8(plain)) as { content?: unknown }
              if (typeof envelope.content === 'string') {
                plain = utf8Bytes(envelope.content)
              }
            } catch {
              // 非信封格式时按原始字节写出
            }
          }
        }
        const newKey = revisionPath(item.canonical)
        const outBytes = targetEncrypted
          ? encryptObject((target as { dek: Uint8Array }).dek, newKey, plain, {
              compress: item.compress,
            })
          : plain
        if (batch) {
          collectedPuts.push({ path: newKey, bytes: outBytes, contentType: item.contentType })
        } else {
          // 非批量后端逐对象流式写入，避免全部附件同时驻留内存；先登记键以便失败回滚
          preStagedKeys.push(newKey)
          await backend.putObject(newKey, outBytes, { contentType: item.contentType }, signal)
        }
        if (item.domain === 'session') {
          nextManifest.sessions[item.id] = { ...nextManifest.sessions[item.id], objectKey: newKey }
        } else if (item.domain === 'file') {
          nextManifest.files[item.id] = { ...nextManifest.files[item.id], objectKey: newKey }
        } else if (item.domain === 'settings' && nextManifest.settings) {
          nextManifest.settings = { ...nextManifest.settings, objectKey: newKey }
        } else if (item.domain === 'secrets' && nextManifest.settings) {
          nextManifest.settings = { ...nextManifest.settings, secretsObjectKey: newKey }
        } else if (item.domain === 'note' && nextManifest.memory) {
          nextManifest.memory.notes[item.id] = {
            ...nextManifest.memory.notes[item.id],
            objectKey: newKey,
          }
        }
      }
    } catch (error) {
      // 头尚未写入：回滚本次暂存的唯一键，绝不留存未引用的明文/密文碎片
      await rollbackStaged()
      if (error instanceof SyncConflictError && attempt < MIGRATE_MAX_RETRIES) {
        continue
      }
      throw error
    }

    if (nextManifest.settings) {
      if (targetEncrypted) {
        nextManifest.settings.hasSecrets = Boolean(manifest.settings?.hasSecrets)
        if (!manifest.settings?.hasSecrets) {
          delete nextManifest.settings.secretsObjectKey
        }
      } else {
        // 关闭加密：凭据绝不以明文落盘
        nextManifest.settings.hasSecrets = false
        delete nextManifest.settings.secretsObjectKey
      }
    }

    const headBytes = encodeHead(nextManifest, target?.vaultKey ?? null, target?.dek ?? null)

    const stillReferenced = collectReferencedKeys(nextManifest, targetEncrypted)
    const retired = new Set<string>()
    for (const key of collectReferencedKeys(manifest, sourceEncrypted)) {
      if (!stillReferenced.has(key)) {
        retired.add(key)
      }
    }
    if (snapshot.format === 'legacy') {
      if (snapshot.legacyManifestPath) {
        retired.add(snapshot.legacyManifestPath)
      }
      retired.add(LEGACY_VAULT_KEY_PATH)
    }

    try {
      const result = await publishHead(
        backend,
        snapshot,
        headBytes,
        collectedPuts,
        [...retired],
        signal,
        { preStagedKeys }
      )
      return {
        changed: true,
        cleanupFailures: result.cleanupFailures,
        vaultKey: target?.vaultKey ?? null,
      }
    } catch (error) {
      if (error instanceof SyncConflictError && attempt < MIGRATE_MAX_RETRIES) {
        continue
      }
      throw error
    }
  }
  throw new Error('云端加密态迁移重试次数耗尽')
}
