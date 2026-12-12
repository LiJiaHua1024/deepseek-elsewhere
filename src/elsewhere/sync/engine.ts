import { initMemoryStore, sortedMemoryNotes, useMemoryStore } from '../memory/store.js'
import { planMemorySynchronization, type RemoteMemoryNote } from '../memory/merge.js'
import type { MemoryNote } from '../memory/types.js'
import { performHttpRequest, type HttpTransport } from '../search/http.js'
import * as chatDb from '../../services/chat/db.js'
import { mergeSessions } from '../../services/chat/history/mergeSessions.js'
import { applyRemoteSessionSync, useChatStore } from '../../services/chat/store.js'
import type { Session, SessionSummary } from '../../services/chat/types.js'
import { useSettings } from '../../services/settings.js'
import { registerRemoteAttachmentDownloader } from './attachmentLoader.js'
import { SyncConflictError } from './backends/errors.js'
import {
  commitLegacyGithubMemoryChanges,
  createGithubBackend,
  fetchLegacyGithubMemoryNotes,
} from './backends/github.js'
import { createS3Backend } from './backends/s3.js'
import { createWebdavBackend } from './backends/webdav.js'
import {
  cacheUnlockedVaultDek,
  clearCachedVaultDek,
  getCachedVaultDek,
  isBackendConfigured,
  readSyncSecrets,
  updateCloudSyncConfig,
  useCloudSyncStore,
} from './config.js'
import {
  base64ToBytes,
  bytesToUtf8,
  createVaultKey,
  decryptObject,
  encryptObject,
  rewrapVaultKey,
  sha256Hex,
  unlockVaultKey,
  utf8Bytes,
} from './crypto.js'
import {
  clearLocalSessionTombstones,
  pruneOldTombstones,
  readLocalSessionTombstones,
  readPinnedUpdatedAt,
  runWithSyncSuppressed,
} from './events.js'
import {
  LEGACY_VAULT_KEY_PATH,
  collectReferencedKeys,
  createEmptyManifest,
  encodeHead,
  fileCanonicalPath,
  getRequiredObject,
  memoryCanonicalPath,
  migrateRemoteVault,
  publishHead,
  readRemoteHead,
  resolveFileObjectKey,
  resolveMemoryObjectKey,
  resolveSecretsObjectKey,
  resolveSessionObjectKey,
  resolveSettingsObjectKey,
  revisionPath,
  sessionCanonicalPath,
  settingsCanonicalPath,
  type RemoteHeadSnapshot,
} from './remoteState.js'
import {
  applyMergedSettings,
  collectLocalSecretsSnapshot,
  collectLocalSettingsSnapshot,
  mergeSecretsSnapshots,
  mergeSettingsSnapshots,
} from './settingsSync.js'
import type {
  CloudSyncConfig,
  CloudSyncSummary,
  SecretsSyncPayload,
  SettingsSyncPayload,
  SyncBackend,
  SyncManifest,
  SyncSecrets,
  VaultKeyDocument,
} from './types.js'

const SYNC_SESSION_HASHES_KEY = 'elsewhere:sync-session-hashes-v1'
const MAX_CONFLICT_RETRIES = 2
const RECENT_ATTACHMENT_SESSIONS = 5
const ATTACHMENT_CONCURRENCY = 2

export type SyncEngineDeps = {
  getConfig: () => CloudSyncConfig
  getSecrets: () => SyncSecrets
  createBackend: (config: CloudSyncConfig, secrets: SyncSecrets) => SyncBackend
  getStreamingIds: () => ReadonlySet<string>
  getActiveSessionId: () => string | null
  loadSessionSummaries: () => Promise<SessionSummary[]>
  loadSession: (id: string) => Promise<Session | undefined>
  existingFileIds: (ids: string[]) => Promise<Set<string>>
  loadFile: (id: string) => Promise<Blob | undefined>
  saveFiles: (files: chatDb.StoredFile[]) => Promise<void>
  applyRemoteSessionSync: typeof applyRemoteSessionSync
  getPinnedSessions: () => string[]
  getPinnedUpdatedAt: () => number
  readLocalSessionTombstones: () => Record<string, number>
  clearLocalSessionTombstones: (ids: readonly string[]) => void
  initMemoryStore: () => Promise<void>
  getMemoryState: () => {
    enabled: boolean
    notes: MemoryNote[]
    deletedPaths: ReturnType<typeof useMemoryStore.getState>['deletedPaths']
    dreamedSessions: Record<string, number>
  }
  hydrateMemoryFromSync: typeof import('../memory/store.js').hydrateMemoryFromSync
  collectLocalSettingsSnapshot: () => SettingsSyncPayload
  collectLocalSecretsSnapshot: () => SecretsSyncPayload
  applyMergedSettings: (merged: SettingsSyncPayload, secrets?: SecretsSyncPayload) => void
  readSessionSyncHashes: () => Record<string, string>
  writeSessionSyncHashes: (hashes: Record<string, string>) => void
  dispatchFileReady: (fileId: string) => void
  transport?: HttpTransport
}

const readSessionSyncHashesDefault = (): Record<string, string> => {
  try {
    if (typeof localStorage === 'undefined') {
      return {}
    }
    const raw = localStorage.getItem(SYNC_SESSION_HASHES_KEY)
    if (!raw) {
      return {}
    }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') {
        out[k] = v
      }
    }
    return out
  } catch {
    return {}
  }
}

const writeSessionSyncHashesDefault = (hashes: Record<string, string>) => {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SYNC_SESSION_HASHES_KEY, JSON.stringify(hashes))
    }
  } catch {
    // 存储受限时忽略
  }
}

export const createBackendFromConfig = (
  config: CloudSyncConfig,
  secrets: SyncSecrets,
  transport: HttpTransport = performHttpRequest
): SyncBackend => {
  if (config.backend === 's3') {
    return createS3Backend(config.s3, secrets.s3SecretAccessKey ?? '', transport)
  }
  if (config.backend === 'webdav') {
    return createWebdavBackend(config.webdav, secrets.webdavPassword ?? '', transport)
  }
  return createGithubBackend(config.github, secrets.githubToken ?? '', transport)
}

const defaultDeps = async (): Promise<SyncEngineDeps> => {
  const { hydrateMemoryFromSync } = await import('../memory/store.js')
  return {
    getConfig: () => useCloudSyncStore.getState().config,
    getSecrets: readSyncSecrets,
    createBackend: (config, secrets) => createBackendFromConfig(config, secrets),
    getStreamingIds: () => new Set(Object.keys(useChatStore.getState().streaming)),
    getActiveSessionId: () => useChatStore.getState().activeId,
    loadSessionSummaries: chatDb.loadSessionSummaries,
    loadSession: chatDb.loadSession,
    existingFileIds: chatDb.existingFileIds,
    loadFile: chatDb.loadFile,
    saveFiles: chatDb.saveFiles,
    applyRemoteSessionSync,
    getPinnedSessions: () => useSettings.getState().pinnedSessions,
    getPinnedUpdatedAt: readPinnedUpdatedAt,
    readLocalSessionTombstones,
    clearLocalSessionTombstones,
    initMemoryStore,
    getMemoryState: () => {
      const state = useMemoryStore.getState()
      return {
        enabled: state.config.enabled,
        notes: sortedMemoryNotes(),
        deletedPaths: state.deletedPaths,
        dreamedSessions: state.dreamedSessions,
      }
    },
    hydrateMemoryFromSync,
    collectLocalSettingsSnapshot,
    collectLocalSecretsSnapshot,
    applyMergedSettings,
    readSessionSyncHashes: readSessionSyncHashesDefault,
    writeSessionSyncHashes: writeSessionSyncHashesDefault,
    dispatchFileReady: (fileId) => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('elsewhere-sync-file-ready', { detail: { fileId } }))
      }
    },
  }
}

export const stripServerFileHandles = (session: Session): Session => ({
  ...session,
  messages: session.messages.map((message) => {
    if (message.role !== 'user' || message.files.length === 0) {
      return message
    }
    return {
      ...message,
      files: message.files.map((file) => ({
        ...file,
        serverId: null,
        serverImage: undefined,
      })),
    }
  }),
})

export const collectSessionFileIds = (session: Session): string[] => {
  const ids = new Set<string>()
  for (const message of session.messages) {
    if (message.role === 'user') {
      for (const file of message.files) {
        if (file.id) {
          ids.add(file.id)
        }
      }
    }
  }
  return [...ids]
}

const serializeSessionForSync = (
  session: Session
): { json: string; hash: string; fileIds: string[] } => {
  const cleaned = stripServerFileHandles(session)
  const json = JSON.stringify(cleaned)
  return {
    json,
    hash: sha256Hex(json),
    fileIds: collectSessionFileIds(cleaned),
  }
}

const parseJsonObject = <T>(bytes: Uint8Array): T => JSON.parse(bytesToUtf8(bytes)) as T

const encodeSyncBytes = (
  dek: Uint8Array | null,
  objectKey: string,
  plaintext: Uint8Array,
  compress: boolean
): Uint8Array => (dek ? encryptObject(dek, objectKey, plaintext, { compress }) : plaintext)

const decodeSyncBytes = (
  dek: Uint8Array | null,
  objectKey: string,
  payload: Uint8Array
): Uint8Array => (dek ? decryptObject(dek, objectKey, payload) : payload)

const encodeJsonObject = (
  dek: Uint8Array | null,
  objectKey: string,
  value: unknown,
  compress = true
): Uint8Array => encodeSyncBytes(dek, objectKey, utf8Bytes(JSON.stringify(value)), compress)

const decodeJsonObject = <T>(dek: Uint8Array | null, objectKey: string, bytes: Uint8Array): T =>
  parseJsonObject<T>(decodeSyncBytes(dek, objectKey, bytes))

export const shouldUseLegacyMemoryRoot = (config: CloudSyncConfig): boolean =>
  config.legacyMemoryRoot &&
  config.backend === 'github' &&
  config.syncMemory &&
  !config.syncChats &&
  !config.syncSettings &&
  !config.e2eeEnabled

const skippedOversizedFileIds = new Set<string>()
const inflightAttachmentDownloads = new Map<string, Promise<boolean>>()

// 同设备互斥：sync / enable / disable / unlock / change 共用，防止本端并发写同一远端头
class SyncMutex {
  private chain: Promise<void> = Promise.resolve()

  acquire(): Promise<() => void> {
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const acquired = this.chain.then(() => release)
    this.chain = this.chain.then(() => next)
    return acquired
  }
}

const syncMutex = new SyncMutex()

const runWithConcurrency = async <T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>
) => {
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      await worker(items[index])
    }
  })
  await Promise.all(runners)
}

const blobToBytes = async (blob: Blob): Promise<Uint8Array> =>
  new Uint8Array(await blob.arrayBuffer())

const extractDekFromSecrets = (
  secrets: SyncSecrets,
  expectedVaultId?: string
): Uint8Array | null => {
  if (!secrets.vaultDekBase64) {
    return null
  }
  if (expectedVaultId && secrets.vaultId && secrets.vaultId !== expectedVaultId) {
    return null
  }
  try {
    const bytes = base64ToBytes(secrets.vaultDekBase64)
    return bytes.length === 32 ? bytes : null
  } catch {
    return null
  }
}

const resolveSnapshotDek = (
  secrets: SyncSecrets,
  snapshot: Pick<RemoteHeadSnapshot, 'vaultKey'>
): Uint8Array | null =>
  snapshot.vaultKey ? extractDekFromSecrets(secrets, snapshot.vaultKey.vaultId) : null

export const downloadRemoteAttachment = (
  fileId: string,
  customDeps?: SyncEngineDeps,
  signal?: AbortSignal
): Promise<boolean> => {
  const existing = inflightAttachmentDownloads.get(fileId)
  if (existing) {
    return existing
  }
  const task = (async () => {
    const deps = customDeps ?? (await defaultDeps())
    const config = deps.getConfig()
    const secrets = deps.getSecrets()
    if (
      !config.enabled ||
      !config.syncChats ||
      !config.syncAttachments ||
      !isBackendConfigured(config, secrets)
    ) {
      return false
    }
    const backend = deps.createBackend(config, secrets)
    // 读取最新远端头，获得正确的实际对象键与 vault ID
    const snapshot = await readRemoteHead(backend, {
      deviceId: config.deviceId,
      resolveDek: (vk) => extractDekFromSecrets(secrets, vk.vaultId),
      signal,
    })
    if (snapshot.locked || !snapshot.manifest) {
      return false
    }
    const dek = resolveSnapshotDek(secrets, snapshot)
    const entry = snapshot.manifest.files[fileId]
    if (!entry) {
      return false
    }
    const objectKey = resolveFileObjectKey(entry, fileId, snapshot.encrypted)
    const result = await backend.getObject(objectKey, signal)
    if (!result) {
      return false
    }
    const rawBytes = decodeSyncBytes(dek, objectKey, result.bytes)
    const blob = new Blob([Uint8Array.from(rawBytes)], { type: entry.mimeType ?? '' })
    await deps.saveFiles([{ id: fileId, blob }])
    deps.dispatchFileReady(fileId)
    return true
  })()
    .catch(() => false)
    .finally(() => {
      inflightAttachmentDownloads.delete(fileId)
    })
  inflightAttachmentDownloads.set(fileId, task)
  return task
}

registerRemoteAttachmentDownloader((fileId) => downloadRemoteAttachment(fileId))

export type CloudSyncRunResult = {
  status: 'synced' | 'needs_unlock' | 'skipped'
  summary?: CloudSyncSummary
  vaultKey?: VaultKeyDocument
}

const runLegacyMemorySync = async (
  deps: SyncEngineDeps,
  config: CloudSyncConfig,
  secrets: SyncSecrets,
  signal?: AbortSignal
): Promise<CloudSyncRunResult> => {
  await deps.initMemoryStore()
  const memState = deps.getMemoryState()
  const token = secrets.githubToken ?? ''
  const remote = await fetchLegacyGithubMemoryNotes(
    config.github,
    token,
    deps.transport ?? performHttpRequest,
    signal
  )
  const plan = planMemorySynchronization({
    localNotes: memState.notes,
    remoteNotes: remote.notes,
    deletedPaths: memState.deletedPaths,
  })
  const remoteByPath = new Map(remote.notes.map((n) => [n.path, n]))
  const baselineUpdates: MemoryNote[] = []
  for (const localNote of memState.notes) {
    const remoteNote = remoteByPath.get(localNote.path)
    if (
      remoteNote &&
      remoteNote.content === localNote.content &&
      (localNote.remoteSha !== remoteNote.sha || localNote.baseContent !== remoteNote.content)
    ) {
      baselineUpdates.push({
        ...localNote,
        remoteSha: remoteNote.sha,
        baseContent: remoteNote.content,
      })
    }
  }
  const pulls: MemoryNote[] = plan.pulls.map((note) => ({
    path: note.path,
    content: note.content,
    updatedAt: Date.now(),
    remoteSha: note.sha,
    baseContent: note.content,
  }))
  const conflictNotes: MemoryNote[] = plan.conflicts
    .filter((c) => c.remoteContent)
    .map((c) => ({ path: c.path, content: c.remoteContent, updatedAt: Date.now() }))

  let pushed = 0
  let pulled = pulls.length
  if (plan.pushes.length > 0 || plan.remoteDeletes.length > 0) {
    const res = await commitLegacyGithubMemoryChanges({
      config: config.github,
      token,
      headSha: remote.headSha,
      pushes: plan.pushes,
      remoteDeletes: plan.remoteDeletes,
      transport: deps.transport ?? performHttpRequest,
      signal,
    })
    for (const note of plan.pushes) {
      const sha = res.blobShas[note.path]
      baselineUpdates.push({
        ...note,
        updatedAt: Date.now(),
        ...(sha ? { remoteSha: sha } : {}),
        baseContent: note.content,
      })
    }
    pushed = plan.pushes.length + plan.remoteDeletes.length
  }

  await deps.hydrateMemoryFromSync({
    upserts: [...baselineUpdates, ...pulls, ...conflictNotes],
    clearTombstones: plan.remoteDeletes.map((d) => d.path),
  })

  const summary: CloudSyncSummary = {
    syncedChats: 0,
    syncedNotes: deps.getMemoryState().notes.length,
    pulledChats: 0,
    pushedChats: 0,
    pulledNotes: pulled,
    pushedNotes: pushed,
    uploadedFiles: 0,
    downloadedFiles: 0,
    conflicts: plan.conflicts.map((c) => c.path),
  }
  return { status: 'synced', summary }
}

// ---------- 阶段二：附件上传与下载（独立 CAS 循环，始终基于最新远端头） ----------
const syncAttachmentsPhase = async ({
  deps,
  backend,
  secrets,
  summary,
  signal,
  requireEncrypted,
}: {
  deps: SyncEngineDeps
  backend: SyncBackend
  secrets: SyncSecrets
  summary: CloudSyncSummary
  signal?: AbortSignal
  requireEncrypted: boolean
}) => {
  const config = deps.getConfig()
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
    signal?.throwIfAborted()
    const snapshot = await readRemoteHead(backend, {
      deviceId: config.deviceId,
      resolveDek: (vk) => extractDekFromSecrets(secrets, vk.vaultId),
      signal,
    })
    if (requireEncrypted && !snapshot.vaultKey) {
      throw new Error('云端未启用端到端加密，但本机配置为加密模式；请在设置中关闭加密或重新启用')
    }
    if (snapshot.locked || !snapshot.manifest) {
      return
    }
    const dek = resolveSnapshotDek(secrets, snapshot)
    const encrypted = snapshot.encrypted
    const manifest = snapshot.manifest

    const allFileIds = new Set<string>()
    const sessionEntries = Object.entries(manifest.sessions)
    for (const [, entry] of sessionEntries) {
      for (const fileId of entry.fileIds) {
        allFileIds.add(fileId)
      }
    }

    // 1. 上传远端缺失的本地附件（仅最新会话仍引用的文件）
    const missingRemoteIds = [...allFileIds].filter(
      (id) => !Object.hasOwn(manifest.files, id) && !skippedOversizedFileIds.has(id)
    )
    const localExistingForUpload =
      missingRemoteIds.length > 0 ? await deps.existingFileIds(missingRemoteIds) : new Set<string>()
    const uploadQueue = missingRemoteIds.filter((id) => localExistingForUpload.has(id))

    const batch = Boolean(backend.commitBatch)
    const collectedPuts: { path: string; bytes: Uint8Array; contentType?: string }[] = []
    const preStagedKeys: string[] = []
    const newlyUploaded: Array<{
      id: string
      key: string
      meta: { size: number; mimeType: string; sha256: string; objectKey: string }
    }> = []
    let uploadFailed = false

    await runWithConcurrency(uploadQueue, ATTACHMENT_CONCURRENCY, async (fileId) => {
      signal?.throwIfAborted()
      const blob = await deps.loadFile(fileId)
      if (!blob) {
        return
      }
      if (blob.size > backend.maxFileBytes) {
        skippedOversizedFileIds.add(fileId)
        return
      }
      const rawBytes = await blobToBytes(blob)
      if (rawBytes.byteLength > backend.maxFileBytes) {
        skippedOversizedFileIds.add(fileId)
        return
      }
      const objectKey = revisionPath(fileCanonicalPath(encrypted, fileId))
      const encoded = encodeSyncBytes(dek, objectKey, rawBytes, false)
      if (encoded.byteLength > backend.maxFileBytes) {
        skippedOversizedFileIds.add(fileId)
        return
      }
      const meta = {
        size: blob.size,
        mimeType: blob.type || 'application/octet-stream',
        sha256: sha256Hex(rawBytes),
        objectKey,
      }
      const contentType = dek ? 'application/octet-stream' : meta.mimeType
      if (batch) {
        collectedPuts.push({ path: objectKey, bytes: encoded, contentType })
      } else {
        try {
          await backend.putObject(objectKey, encoded, { contentType }, signal)
          preStagedKeys.push(objectKey)
        } catch {
          uploadFailed = true
          return
        }
      }
      newlyUploaded.push({ id: fileId, key: objectKey, meta })
    })

    if (uploadFailed) {
      throw new Error('附件上传失败')
    }

    if (newlyUploaded.length > 0) {
      const nextManifest: SyncManifest = {
        ...manifest,
        updatedAt: Date.now(),
        files: { ...manifest.files },
      }
      // 仅登记最新头中会话仍引用的文件
      const stillReferenced = new Set<string>()
      for (const [, entry] of Object.entries(manifest.sessions)) {
        for (const fid of entry.fileIds) {
          stillReferenced.add(fid)
        }
      }
      let added = 0
      for (const item of newlyUploaded) {
        if (!stillReferenced.has(item.id)) {
          continue
        }
        nextManifest.files[item.id] = item.meta
        added += 1
      }
      if (added > 0) {
        const headBytes = encodeHead(nextManifest, snapshot.vaultKey, dek)
        try {
          await publishHead(backend, snapshot, headBytes, batch ? collectedPuts : [], [], signal, {
            preStagedKeys,
          })
        } catch (error) {
          if (error instanceof SyncConflictError && attempt < MAX_CONFLICT_RETRIES) {
            continue
          }
          throw error
        }
        summary.uploadedFiles += added
        useCloudSyncStore.setState({
          remoteFileIds: Object.fromEntries(
            Object.keys(nextManifest.files).map((id) => [id, true as const])
          ),
        })
      }
    }

    // 2. 下载最近会话及当前打开会话缺失的附件（键解析自同一最新头）
    const activeId = deps.getActiveSessionId()
    const recentIds = sessionEntries
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, RECENT_ATTACHMENT_SESSIONS)
      .map(([id]) => id)
    if (activeId && !recentIds.includes(activeId)) {
      recentIds.unshift(activeId)
    }
    const desiredFileIds = new Set<string>()
    for (const sid of recentIds) {
      const entry = manifest.sessions[sid]
      if (!entry) {
        continue
      }
      for (const fileId of entry.fileIds) {
        if (Object.hasOwn(manifest.files, fileId)) {
          desiredFileIds.add(fileId)
        }
      }
    }
    if (desiredFileIds.size > 0) {
      const haveLocal = await deps.existingFileIds([...desiredFileIds])
      const toDownload = [...desiredFileIds].filter((id) => !haveLocal.has(id))
      const downloadedFiles: chatDb.StoredFile[] = []
      await runWithConcurrency(toDownload, ATTACHMENT_CONCURRENCY, async (fileId) => {
        signal?.throwIfAborted()
        const fileEntry = manifest.files[fileId]
        if (!fileEntry) {
          return
        }
        const objectKey = resolveFileObjectKey(fileEntry, fileId, encrypted)
        const res = await backend.getObject(objectKey, signal)
        if (!res) {
          return
        }
        const rawBytes = decodeSyncBytes(dek, objectKey, res.bytes)
        downloadedFiles.push({
          id: fileId,
          blob: new Blob([Uint8Array.from(rawBytes)], { type: fileEntry.mimeType ?? '' }),
        })
      })
      if (downloadedFiles.length > 0) {
        await deps.saveFiles(downloadedFiles)
        summary.downloadedFiles += downloadedFiles.length
        for (const item of downloadedFiles) {
          deps.dispatchFileReady(item.id)
        }
      }
    }
    return
  }
  throw new Error('附件同步重试次数耗尽')
}

type InnerSyncOptions = {
  deps?: SyncEngineDeps
  signal?: AbortSignal
  waitForAttachments?: boolean
}

let lastBackgroundAttachments: Promise<void> | null = null

const runCloudSyncInner = async (options?: InnerSyncOptions): Promise<CloudSyncRunResult> => {
  const deps = options?.deps ?? (await defaultDeps())
  const signal = options?.signal
  let config = deps.getConfig()
  const secrets = deps.getSecrets()

  if (!config.enabled || !isBackendConfigured(config, secrets)) {
    return { status: 'skipped' }
  }

  useCloudSyncStore.setState({ syncing: true, phase: 'syncing', lastError: null })

  try {
    if (shouldUseLegacyMemoryRoot(config)) {
      const legacyResult = await runLegacyMemorySync(deps, config, secrets, signal)
      useCloudSyncStore.setState({
        syncing: false,
        phase: 'idle',
        needsUnlock: false,
        lastSyncedAt: Date.now(),
        lastError: null,
        lastSummary: legacyResult.summary ?? null,
      })
      return legacyResult
    }

    const backend = deps.createBackend(config, secrets)

    let finalManifest!: SyncManifest
    let finalVaultKey: VaultKeyDocument | null = null
    const summary: CloudSyncSummary = {
      syncedChats: 0,
      syncedNotes: 0,
      pulledChats: 0,
      pushedChats: 0,
      pulledNotes: 0,
      pushedNotes: 0,
      uploadedFiles: 0,
      downloadedFiles: 0,
      conflicts: [],
    }

    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
      signal?.throwIfAborted()

      // 规划与发布整体位于 CAS 重试范围；成功提交后的本地 hydration 不重试
      let planCommitted = false
      try {
        // 远端模式与 manifest 读取位于 CAS 重试循环内，每次重试都基于最新头
        const snapshot = await readRemoteHead(backend, {
          deviceId: config.deviceId,
          resolveDek: (vk) => extractDekFromSecrets(secrets, vk.vaultId),
          signal,
        })
        if (snapshot.locked) {
          useCloudSyncStore.setState({
            syncing: false,
            phase: 'needs_unlock',
            needsUnlock: true,
            remoteVaultKey: snapshot.vaultKey,
            lastError: null,
          })
          return { status: 'needs_unlock', vaultKey: snapshot.vaultKey ?? undefined }
        }
        if (!snapshot.vaultKey && config.e2eeEnabled) {
          throw new Error(
            '云端未启用端到端加密，但本机配置为加密模式；请在设置中关闭加密或重新启用'
          )
        }
        const dek = resolveSnapshotDek(secrets, snapshot)
        const encrypted = snapshot.encrypted
        // 成功解码加密快照后，仅对真实当前配置补齐加密开关；缺失云端密钥时绝不清除。
        // 仅当存储中的配置仍是本次启动时的同一对象（用户未中途切换后端）才更新，
        // 并用更新后的配置继续，避免重试时按过期明文配置降级。
        if (
          encrypted &&
          !config.e2eeEnabled &&
          !options?.deps &&
          useCloudSyncStore.getState().config === config
        ) {
          config = updateCloudSyncConfig({ e2eeEnabled: true })
        }
        useCloudSyncStore.setState({ needsUnlock: false, remoteVaultKey: snapshot.vaultKey })

        const remoteManifest: SyncManifest =
          snapshot.manifest ?? createEmptyManifest(config.deviceId)

        const nextSessionsMap = new Map(Object.entries(remoteManifest.sessions))
        const nextSessionTombstonesMap = new Map(
          Object.entries(pruneOldTombstones({ ...remoteManifest.sessionTombstones }))
        )
        const nextManifest: SyncManifest = {
          version: 1,
          deviceId: config.deviceId,
          updatedAt: Date.now(),
          sessions: remoteManifest.sessions,
          sessionTombstones: remoteManifest.sessionTombstones,
          ...(remoteManifest.pinnedSessions
            ? { pinnedSessions: { ...remoteManifest.pinnedSessions } }
            : {}),
          files: { ...remoteManifest.files },
          ...(remoteManifest.settings ? { settings: { ...remoteManifest.settings } } : {}),
          ...(remoteManifest.memory
            ? {
                memory: {
                  updatedAt: remoteManifest.memory.updatedAt,
                  enabled: remoteManifest.memory.enabled,
                  notes: { ...remoteManifest.memory.notes },
                  tombstones: pruneOldTombstones({ ...remoteManifest.memory.tombstones }),
                  dreamedSessions: { ...remoteManifest.memory.dreamedSessions },
                },
              }
            : {}),
        }

        const puts: { path: string; bytes: Uint8Array; contentType?: string }[] = []
        let manifestChanged = snapshot.format !== 'head'
        let clearTombstones: string[] = []
        let upsertedSessions: Session[] = []
        let deletedSessionIds: string[] = []
        let notifyChatsCount = 0
        let nextPinnedIds: string[] | undefined
        let nextPinnedUpdatedAt: number | undefined
        let memoryHydratePayload: Parameters<SyncEngineDeps['hydrateMemoryFromSync']>[0] | null =
          null
        let settingsHydratePayload: {
          merged: SettingsSyncPayload
          secrets?: SecretsSyncPayload
        } | null = null
        const syncedHashes = deps.readSessionSyncHashes()
        const nextSyncedHashesMap = new Map(Object.entries(syncedHashes))

        // ---------- 阶段一 Domain 1: 聊天记录 ----------
        if (config.syncChats) {
          const streamingIds = deps.getStreamingIds()
          const localSummaries = await deps.loadSessionSummaries()
          const localSummaryMap = new Map(localSummaries.map((s) => [s.id, s]))
          const localTombstones = deps.readLocalSessionTombstones()
          const fileTypes = new Map<string, string>()
          for (const [fid, fmeta] of Object.entries(remoteManifest.files)) {
            if (fmeta.mimeType) {
              fileTypes.set(fid, fmeta.mimeType)
            }
          }

          // 先处理本地墓碑（当前设备删除了会话）
          const tombstonesToClear: string[] = []
          for (const [id, deletedAt] of Object.entries(localTombstones)) {
            if (streamingIds.has(id) || localSummaryMap.has(id)) {
              continue
            }
            const remoteEntry = remoteManifest.sessions[id]
            if (remoteEntry && remoteEntry.updatedAt > deletedAt) {
              // 另一设备删除后又续聊，以续聊为准复活
              tombstonesToClear.push(id)
              nextSessionTombstonesMap.delete(id)
            } else {
              if (nextSessionTombstonesMap.get(id) !== deletedAt) {
                nextSessionTombstonesMap.set(
                  id,
                  Math.max(nextSessionTombstonesMap.get(id) ?? 0, deletedAt)
                )
                manifestChanged = true
              }
              if (remoteEntry) {
                nextSessionsMap.delete(id)
                manifestChanged = true
                summary.pushedChats += 1
              }
              nextSyncedHashesMap.delete(id)
            }
          }

          // 再处理远端墓碑（其他设备删除了会话）
          for (const [id, remoteDeletedAt] of [...nextSessionTombstonesMap.entries()]) {
            if (streamingIds.has(id)) {
              continue
            }
            const localSummary = localSummaryMap.get(id)
            if (!localSummary) {
              continue
            }
            if (localSummary.updatedAt <= remoteDeletedAt) {
              deletedSessionIds.push(id)
              localSummaryMap.delete(id)
              nextSyncedHashesMap.delete(id)
            } else {
              // 本地删除后又续聊，清除墓碑并准备推送
              nextSessionTombstonesMap.delete(id)
              manifestChanged = true
            }
          }

          // 对比双方会话列表
          const allIds = new Set([...localSummaryMap.keys(), ...nextSessionsMap.keys()])
          for (const id of allIds) {
            if (streamingIds.has(id)) {
              continue
            }
            const hasLocal = localSummaryMap.has(id)
            const remoteEntry = nextSessionsMap.get(id)
            const localSession = hasLocal ? await deps.loadSession(id) : undefined

            if (localSession && remoteEntry) {
              const localSerialized = serializeSessionForSync(localSession)
              const lastSynced = syncedHashes[id]
              if (localSerialized.hash === remoteEntry.contentHash) {
                nextSyncedHashesMap.set(id, localSerialized.hash)
                continue
              }
              // 远端未变且仅本地修改，直接推送免去拉取
              if (lastSynced && lastSynced === remoteEntry.contentHash) {
                const objectKey = revisionPath(sessionCanonicalPath(encrypted, id))
                puts.push({
                  path: objectKey,
                  bytes: encodeSyncBytes(dek, objectKey, utf8Bytes(localSerialized.json), true),
                  contentType: dek ? 'application/octet-stream' : 'application/json',
                })
                nextSessionsMap.set(id, {
                  updatedAt: localSession.updatedAt,
                  contentHash: localSerialized.hash,
                  fileIds: localSerialized.fileIds,
                  objectKey,
                })
                nextSyncedHashesMap.set(id, localSerialized.hash)
                manifestChanged = true
                summary.pushedChats += 1
                continue
              }
              // 远端有变化：拉取并分支合并
              const readKey = resolveSessionObjectKey(remoteEntry, id, encrypted)
              const remoteObj = await getRequiredObject(backend, readKey, signal)
              const remoteSession = decodeJsonObject<Session>(dek, readKey, remoteObj.bytes)
              const merged = mergeSessions(localSession, remoteSession, { fileTypes })
              const finalSession = merged.changed ? merged.session : localSession
              if (merged.changed) {
                upsertedSessions.push(finalSession)
                summary.pulledChats += 1
                if (merged.addedMessages > 0 || merged.updatedMessages > 0) {
                  notifyChatsCount += 1
                }
              }
              const mergedSerialized = serializeSessionForSync(finalSession)
              nextSyncedHashesMap.set(id, mergedSerialized.hash)
              if (mergedSerialized.hash !== remoteEntry.contentHash) {
                const objectKey = revisionPath(sessionCanonicalPath(encrypted, id))
                puts.push({
                  path: objectKey,
                  bytes: encodeSyncBytes(dek, objectKey, utf8Bytes(mergedSerialized.json), true),
                  contentType: dek ? 'application/octet-stream' : 'application/json',
                })
                nextSessionsMap.set(id, {
                  updatedAt: finalSession.updatedAt,
                  contentHash: mergedSerialized.hash,
                  fileIds: mergedSerialized.fileIds,
                  objectKey,
                })
                manifestChanged = true
                summary.pushedChats += 1
              }
            } else if (localSession && !remoteEntry) {
              const localSerialized = serializeSessionForSync(localSession)
              const objectKey = revisionPath(sessionCanonicalPath(encrypted, id))
              puts.push({
                path: objectKey,
                bytes: encodeSyncBytes(dek, objectKey, utf8Bytes(localSerialized.json), true),
                contentType: dek ? 'application/octet-stream' : 'application/json',
              })
              nextSessionsMap.set(id, {
                updatedAt: localSession.updatedAt,
                contentHash: localSerialized.hash,
                fileIds: localSerialized.fileIds,
                objectKey,
              })
              nextSyncedHashesMap.set(id, localSerialized.hash)
              manifestChanged = true
              summary.pushedChats += 1
            } else if (!localSession && remoteEntry) {
              const readKey = resolveSessionObjectKey(remoteEntry, id, encrypted)
              const remoteObj = await getRequiredObject(backend, readKey, signal)
              const remoteSession = decodeJsonObject<Session>(dek, readKey, remoteObj.bytes)
              const normalized = stripServerFileHandles(remoteSession)
              upsertedSessions.push(normalized)
              nextSyncedHashesMap.set(id, serializeSessionForSync(normalized).hash)
              summary.pulledChats += 1
              notifyChatsCount += 1
            }
          }

          // 置顶列表同步
          const localPinned = deps.getPinnedSessions()
          const localPinnedAt = deps.getPinnedUpdatedAt()
          const remotePinned = remoteManifest.pinnedSessions
          // 远端更新时无条件应用（含相同列表，保证水位时间戳推进）；
          // 本地较新且列表不同（含显式清空为 []）或首个快照有实质内容时推送
          const pinnedIdsDiffer =
            JSON.stringify(remotePinned?.ids ?? []) !== JSON.stringify(localPinned)
          if (remotePinned && remotePinned.updatedAt > localPinnedAt) {
            nextPinnedIds = remotePinned.ids
            nextPinnedUpdatedAt = remotePinned.updatedAt
          } else if (
            (remotePinned && localPinnedAt > remotePinned.updatedAt && pinnedIdsDiffer) ||
            (!remotePinned && (localPinned.length > 0 || localPinnedAt > 0))
          ) {
            nextManifest.pinnedSessions = {
              ids: [...localPinned],
              updatedAt: localPinnedAt || Date.now(),
            }
            manifestChanged = true
          }

          clearTombstones = tombstonesToClear
        }
        nextManifest.sessions = Object.fromEntries(nextSessionsMap)
        nextManifest.sessionTombstones = Object.fromEntries(nextSessionTombstonesMap)
        const nextSyncedHashes = Object.fromEntries(nextSyncedHashesMap)

        // ---------- 阶段一 Domain 2: 模型、指令与语音配置 ----------
        if (config.syncSettings) {
          const localSettings = deps.collectLocalSettingsSnapshot()
          const localSettingsJson = JSON.stringify(localSettings)
          const localSettingsHash = sha256Hex(localSettingsJson)
          const remoteSettingsObj = remoteManifest.settings
            ? await getRequiredObject(
                backend,
                resolveSettingsObjectKey(remoteManifest.settings, encrypted),
                signal
              )
            : null

          let mergedSettings = localSettings
          let shouldPushSettings = !remoteManifest.settings || !remoteSettingsObj
          if (remoteSettingsObj) {
            const remoteKey = resolveSettingsObjectKey(remoteManifest.settings ?? {}, encrypted)
            const remoteSettings = decodeJsonObject<SettingsSyncPayload>(
              dek,
              remoteKey,
              remoteSettingsObj.bytes
            )
            const remoteHash = sha256Hex(JSON.stringify(remoteSettings))
            if (remoteHash !== localSettingsHash) {
              mergedSettings = mergeSettingsSnapshots(localSettings, remoteSettings)
              const mergedJson = JSON.stringify(mergedSettings)
              const mergedHash = sha256Hex(mergedJson)
              if (mergedHash !== localSettingsHash) {
                settingsHydratePayload = { merged: mergedSettings }
              }
              shouldPushSettings = mergedHash !== remoteHash
            } else {
              shouldPushSettings = false
            }
          }

          // 仅在端到端加密实际启用时才同步 secrets
          let shouldPushSecrets = false
          let secretsObjectKey: string | null = null
          if (dek !== null) {
            const localSecrets = deps.collectLocalSecretsSnapshot()
            const remoteSecretsObj = remoteManifest.settings?.hasSecrets
              ? await getRequiredObject(
                  backend,
                  resolveSecretsObjectKey(remoteManifest.settings),
                  signal
                )
              : null
            let mergedSecrets = localSecrets
            if (remoteSecretsObj) {
              const secretsKey = resolveSecretsObjectKey(remoteManifest.settings ?? {})
              const remoteSecrets = decodeJsonObject<SecretsSyncPayload>(
                dek,
                secretsKey,
                remoteSecretsObj.bytes
              )
              mergedSecrets = mergeSecretsSnapshots(localSecrets, remoteSecrets)
              if (JSON.stringify(mergedSecrets) !== JSON.stringify(localSecrets)) {
                settingsHydratePayload = {
                  merged: mergedSettings,
                  secrets: mergedSecrets,
                }
              }
              shouldPushSecrets = JSON.stringify(mergedSecrets) !== JSON.stringify(remoteSecrets)
            } else {
              shouldPushSecrets = true
            }
            if (shouldPushSecrets) {
              secretsObjectKey = revisionPath('secrets.enc')
              puts.push({
                path: secretsObjectKey,
                bytes: encodeJsonObject(dek, secretsObjectKey, mergedSecrets, false),
                contentType: 'application/octet-stream',
              })
            }
          }

          if (shouldPushSettings) {
            const mergedJson = JSON.stringify(mergedSettings)
            const objectKey = revisionPath(settingsCanonicalPath(encrypted))
            puts.push({
              path: objectKey,
              bytes: encodeSyncBytes(dek, objectKey, utf8Bytes(mergedJson), true),
              contentType: dek ? 'application/octet-stream' : 'application/json',
            })
            // 重写 settings 对象时保留既有 secrets 指针，避免误回收仍在引用的凭据对象
            const retainedSecretsKey = dek
              ? (secretsObjectKey ?? remoteManifest.settings?.secretsObjectKey)
              : undefined
            nextManifest.settings = {
              updatedAt: mergedSettings.updatedAt,
              contentHash: sha256Hex(mergedJson),
              hasSecrets: dek !== null,
              objectKey,
              ...(retainedSecretsKey ? { secretsObjectKey: retainedSecretsKey } : {}),
            }
            manifestChanged = true
          } else if (shouldPushSecrets && nextManifest.settings) {
            nextManifest.settings = {
              ...nextManifest.settings,
              hasSecrets: true,
              ...(secretsObjectKey ? { secretsObjectKey } : {}),
            }
            manifestChanged = true
          }
        }

        // ---------- 阶段一 Domain 3: 聊天记忆 ----------
        if (config.syncMemory) {
          await deps.initMemoryStore()
          const memState = deps.getMemoryState()
          const remoteMem = remoteManifest.memory
          const localByPath = new Map(memState.notes.map((n) => [n.path, n]))
          const remoteNotes: RemoteMemoryNote[] = []
          const remoteNoteEntries = remoteMem?.notes ?? {}

          for (const [notePath, entry] of Object.entries(remoteNoteEntries)) {
            const localNote = localByPath.get(notePath)
            if (localNote && sha256Hex(localNote.content) === entry.contentHash) {
              remoteNotes.push({
                path: notePath,
                content: localNote.content,
                sha: entry.contentHash,
                updatedAt: entry.updatedAt,
              })
              continue
            }
            const noteKey = resolveMemoryObjectKey(entry, notePath, encrypted)
            const obj = await getRequiredObject(backend, noteKey, signal)
            if (dek) {
              const decoded = decodeJsonObject<{
                path: string
                content: string
                updatedAt: number
              }>(dek, noteKey, obj.bytes)
              remoteNotes.push({
                path: decoded.path || notePath,
                content: decoded.content,
                sha: entry.contentHash,
                updatedAt: decoded.updatedAt ?? entry.updatedAt,
              })
            } else {
              remoteNotes.push({
                path: notePath,
                content: bytesToUtf8(obj.bytes),
                sha: entry.contentHash,
                updatedAt: entry.updatedAt,
              })
            }
          }

          // 远端墓碑优先于三方合并：远端已删除且覆盖本地编辑时间的笔记不再参与合并
          const remoteTombstones = pruneOldTombstones({ ...remoteMem?.tombstones })
          const remoteDeleteCutoffs: Record<string, number> = Object.fromEntries(
            memState.notes.flatMap((note) => {
              const ts = remoteTombstones[note.path]
              return note.path !== 'MEMORY.md' &&
                ts !== undefined &&
                ts >= note.updatedAt &&
                !remoteMem?.notes[note.path]
                ? [[note.path, ts]]
                : []
            })
          )
          // 若云端 manifest 尚未记录任何记忆（例如初次切换加密态或切换新后端），清除旧基线以免误判为远端已删除
          const localNotesForPlan = (
            remoteMem
              ? memState.notes
              : memState.notes.map((n) => ({
                  ...n,
                  baseContent: undefined,
                  remoteSha: undefined,
                }))
          ).flatMap((note) => {
            if (remoteDeleteCutoffs[note.path] !== undefined) {
              return []
            }
            const ts = remoteTombstones[note.path]
            if (
              note.path !== 'MEMORY.md' &&
              ts !== undefined &&
              ts < note.updatedAt &&
              !remoteMem?.notes[note.path] &&
              note.baseContent !== undefined
            ) {
              // 墓碑早于本地真实重建：剥离基线让 planner 按新增推送，而非误报删除冲突
              return [{ ...note, baseContent: undefined, remoteSha: undefined }]
            }
            return [note]
          })
          const plan = planMemorySynchronization({
            localNotes: localNotesForPlan,
            remoteNotes,
            deletedPaths: memState.deletedPaths,
          })

          const mergedMemTombstonesMap = new Map(
            Object.entries(pruneOldTombstones({ ...(remoteMem?.tombstones ?? {}) }))
          )
          for (const del of plan.remoteDeletes) {
            mergedMemTombstonesMap.set(
              del.path,
              Math.max(mergedMemTombstonesMap.get(del.path) ?? 0, del.deletedAt)
            )
          }
          // 本地已确认删除且远端无对应条目的路径也写入合并墓碑，保证删除跨设备传播
          const localNotePaths = new Set(memState.notes.map((n) => n.path))
          for (const del of memState.deletedPaths) {
            if (
              del.path === 'MEMORY.md' ||
              remoteNoteEntries[del.path] ||
              localNotePaths.has(del.path)
            ) {
              continue
            }
            mergedMemTombstonesMap.set(
              del.path,
              Math.max(mergedMemTombstonesMap.get(del.path) ?? 0, del.deletedAt)
            )
          }
          const mergedDreamed: Record<string, number> = { ...(remoteMem?.dreamedSessions ?? {}) }
          for (const [sid, ts] of Object.entries(memState.dreamedSessions)) {
            mergedDreamed[sid] = Math.max(mergedDreamed[sid] ?? 0, ts)
          }

          const remoteByPath = new Map(remoteNotes.map((n) => [n.path, n]))
          const baselineUpserts: MemoryNote[] = []
          for (const localNote of localNotesForPlan) {
            const remoteNote = remoteByPath.get(localNote.path)
            if (
              remoteNote &&
              remoteNote.content === localNote.content &&
              (localNote.baseContent !== remoteNote.content ||
                localNote.remoteSha !== remoteNote.sha)
            ) {
              baselineUpserts.push({
                ...localNote,
                remoteSha: remoteNote.sha,
                baseContent: remoteNote.content,
              })
            }
          }

          const pulledNotes: MemoryNote[] = plan.pulls.map((note) => ({
            path: note.path,
            content: note.content,
            updatedAt: note.updatedAt ?? Date.now(),
            remoteSha: note.sha,
            baseContent: note.content,
          }))

          const conflictNotes: MemoryNote[] = plan.conflicts
            .filter((c) => c.remoteContent)
            .map((c) => ({
              path: c.path,
              content: c.remoteContent,
              updatedAt: Date.now(),
            }))

          const nextNoteMetaMap = new Map(Object.entries(remoteNoteEntries))
          const notesToPush = [...plan.pushes, ...conflictNotes]
          for (const note of notesToPush) {
            const objectKey = revisionPath(memoryCanonicalPath(encrypted, note.path))
            const contentHash = sha256Hex(note.content)
            const payloadBytes = dek
              ? encodeJsonObject(dek, objectKey, {
                  path: note.path,
                  content: note.content,
                  updatedAt: note.updatedAt,
                })
              : utf8Bytes(note.content)
            puts.push({
              path: objectKey,
              bytes: payloadBytes,
              contentType: dek ? 'application/octet-stream' : 'text/markdown; charset=utf-8',
            })
            nextNoteMetaMap.set(note.path, {
              objectKey,
              contentHash,
              updatedAt: note.updatedAt,
            })
            mergedMemTombstonesMap.delete(note.path)
            baselineUpserts.push({
              ...note,
              remoteSha: contentHash,
              baseContent: note.content,
            })
            manifestChanged = true
          }

          for (const del of plan.remoteDeletes) {
            nextNoteMetaMap.delete(del.path)
            manifestChanged = true
          }

          const remoteEnabled = remoteMem?.enabled
          const effectiveEnabled =
            remoteMem && remoteMem.updatedAt > 0
              ? remoteEnabled || memState.enabled
              : memState.enabled

          const prunedMergedTombstones = pruneOldTombstones(
            Object.fromEntries(mergedMemTombstonesMap)
          )
          const sortedJson = (rec: Record<string, number>) =>
            JSON.stringify(
              Object.fromEntries(
                Object.keys(rec)
                  .sort()
                  .map((k) => [k, rec[k]])
              )
            )
          if (
            !remoteMem ||
            manifestChanged ||
            JSON.stringify(mergedDreamed) !== JSON.stringify(remoteMem.dreamedSessions) ||
            effectiveEnabled !== remoteMem.enabled ||
            sortedJson(prunedMergedTombstones) !==
              sortedJson(pruneOldTombstones({ ...(remoteMem.tombstones ?? {}) }))
          ) {
            nextManifest.memory = {
              updatedAt: Date.now(),
              enabled: effectiveEnabled,
              notes: Object.fromEntries(nextNoteMetaMap),
              tombstones: prunedMergedTombstones,
              dreamedSessions: mergedDreamed,
            }
            manifestChanged = true
          }

          summary.pulledNotes = pulledNotes.length
          summary.pushedNotes = notesToPush.length + plan.remoteDeletes.length
          summary.conflicts = plan.conflicts.map((c) => c.path)

          // 已并入远端墓碑的本地删除标记在提交后清除（本地冗余副本）
          const confirmedTombstones = memState.deletedPaths
            .filter((del) => (mergedMemTombstonesMap.get(del.path) ?? 0) >= del.deletedAt)
            .map((del) => del.path)
          memoryHydratePayload = {
            enabled: effectiveEnabled,
            upserts: [...baselineUpserts, ...pulledNotes, ...conflictNotes],
            deletePaths: Object.keys(remoteDeleteCutoffs),
            deleteCutoffs: remoteDeleteCutoffs,
            clearTombstones: [
              ...new Set([...plan.remoteDeletes.map((d) => d.path), ...confirmedTombstones]),
            ],
            dreamedSessions: mergedDreamed,
          }
        }

        // ---------- 计算退役对象并原子提交阶段一 ----------
        const stillReferenced = collectReferencedKeys(nextManifest, encrypted)
        const retiredSet = new Set<string>()
        for (const key of collectReferencedKeys(remoteManifest, encrypted)) {
          if (!stillReferenced.has(key)) {
            retiredSet.add(key)
          }
        }
        if (snapshot.format === 'legacy') {
          if (snapshot.legacyManifestPath) {
            retiredSet.add(snapshot.legacyManifestPath)
          }
          if (snapshot.vaultKey) {
            retiredSet.add(LEGACY_VAULT_KEY_PATH)
          }
        }
        // 退役集合绝不包含新头仍引用的键
        const retired = [...retiredSet].filter((key) => !stillReferenced.has(key))

        if (puts.length > 0 || retired.length > 0 || manifestChanged) {
          const headBytes = encodeHead(nextManifest, snapshot.vaultKey, dek)
          await publishHead(backend, snapshot, headBytes, puts, retired, signal)
        }
        planCommitted = true

        // 阶段一写入成功后应用本地状态与 UI 原地刷新；此处错误不再重试（已提交）
        if (config.syncChats) {
          if (clearTombstones.length > 0) {
            deps.clearLocalSessionTombstones(clearTombstones)
          }
          if (
            upsertedSessions.length > 0 ||
            deletedSessionIds.length > 0 ||
            nextPinnedIds !== undefined
          ) {
            await deps.applyRemoteSessionSync({
              upserted: upsertedSessions,
              deletedIds: deletedSessionIds,
              pinnedIds: nextPinnedIds,
              pinnedUpdatedAt: nextPinnedUpdatedAt,
              notifyCount: notifyChatsCount,
            })
          }
          deps.writeSessionSyncHashes(nextSyncedHashes)
        }
        if (settingsHydratePayload) {
          deps.applyMergedSettings(settingsHydratePayload.merged, settingsHydratePayload.secrets)
        }
        if (memoryHydratePayload) {
          await deps.hydrateMemoryFromSync(memoryHydratePayload)
        }

        finalManifest = nextManifest
        finalVaultKey = snapshot.vaultKey
        summary.syncedChats = Object.keys(nextManifest.sessions).length
        summary.syncedNotes = Object.keys(nextManifest.memory?.notes ?? {}).length
      } catch (error) {
        if (
          !planCommitted &&
          error instanceof SyncConflictError &&
          attempt < MAX_CONFLICT_RETRIES
        ) {
          continue
        }
        throw error
      }
      break
    }

    if (!finalManifest) {
      throw new Error('同步重试次数耗尽')
    }

    useCloudSyncStore.setState({
      remoteFileIds: Object.fromEntries(
        Object.keys(finalManifest.files).map((id) => [id, true as const])
      ),
      lastSummary: summary,
      ...(finalVaultKey ? { remoteVaultKey: finalVaultKey } : {}),
    })

    // ---------- 阶段二：后台附件同步 ----------
    if (config.syncChats && config.syncAttachments) {
      const attachmentPromise = (async () => {
        useCloudSyncStore.setState({ phase: 'syncing_attachments' })
        await syncAttachmentsPhase({
          deps,
          backend,
          secrets,
          summary,
          signal,
          requireEncrypted: Boolean(finalVaultKey) || config.e2eeEnabled,
        })
      })()
      if (options?.waitForAttachments) {
        await attachmentPromise
        lastBackgroundAttachments = null
      } else {
        // completion 链已处理 rejection，wrapper 再挂 finally 不会产生未处理拒绝
        const completion = attachmentPromise
          .catch((error) => {
            // 附件阶段失败如实呈现，不静默标记成功
            const message = error instanceof Error ? error.message : String(error)
            useCloudSyncStore.setState({ lastError: message, phase: 'error' })
          })
          .finally(() => {
            useCloudSyncStore.setState((state) => ({
              syncing: false,
              phase: state.phase === 'error' ? 'error' : 'idle',
              lastSyncedAt: Date.now(),
              lastSummary: { ...summary },
            }))
          })
        lastBackgroundAttachments = completion
        void completion
        useCloudSyncStore.setState({
          lastSyncedAt: Date.now(),
          lastSummary: { ...summary },
        })
        return { status: 'synced', summary }
      }
    }

    useCloudSyncStore.setState({
      syncing: false,
      phase: 'idle',
      lastSyncedAt: Date.now(),
      lastError: null,
      lastSummary: { ...summary },
    })
    return { status: 'synced', summary }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    useCloudSyncStore.setState({
      syncing: false,
      phase: 'error',
      lastError: message,
    })
    throw error
  }
}

export const runCloudSync = async (options?: {
  deps?: SyncEngineDeps
  signal?: AbortSignal
  waitForAttachments?: boolean
}): Promise<CloudSyncRunResult> => {
  const release = await syncMutex.acquire()
  try {
    const result = await runCloudSyncInner(options)
    const bg = lastBackgroundAttachments
    if (bg) {
      // 锁持有至后台附件阶段结束，但阶段一结果立即返回调用方
      void bg.finally(() => {
        lastBackgroundAttachments = null
        release()
      })
    } else {
      release()
    }
    return result
  } catch (error) {
    release()
    throw error
  }
}

export const testCloudSyncConnection = async (
  config: CloudSyncConfig = useCloudSyncStore.getState().config,
  secrets: SyncSecrets = readSyncSecrets(),
  signal?: AbortSignal
): Promise<{ detail: string; remoteVaultKey: VaultKeyDocument | null }> => {
  const backend = createBackendFromConfig(config, secrets)
  const res = await backend.testConnection(signal)
  let remoteVaultKey: VaultKeyDocument | null = null
  if (!shouldUseLegacyMemoryRoot(config)) {
    const snapshot = await readRemoteHead(backend, {
      deviceId: config.deviceId,
      resolveDek: (vk) => extractDekFromSecrets(secrets, vk.vaultId),
      signal,
    })
    remoteVaultKey = snapshot.vaultKey
  }
  useCloudSyncStore.setState({
    remoteVaultKey,
    needsUnlock: Boolean(remoteVaultKey && !getCachedVaultDek(remoteVaultKey.vaultId)),
  })
  return { detail: res.detail, remoteVaultKey }
}

const CLEANUP_WARNING = '加密模式已切换，但部分旧副本可能仍残留在云端，请在存储服务中检查'

export const enableCloudSyncE2ee = async (
  passphrase: string,
  signal?: AbortSignal
): Promise<VaultKeyDocument> => {
  const release = await syncMutex.acquire()
  try {
    const config = useCloudSyncStore.getState().config
    const secrets = readSyncSecrets()
    if (!isBackendConfigured(config, secrets)) {
      throw new Error('请先配置并保存存储服务')
    }
    const backend = createBackendFromConfig(config, secrets)
    const probe = await readRemoteHead(backend, { deviceId: config.deviceId, signal })
    if (probe.vaultKey) {
      throw new Error('云端已存在加密密钥，请直接输入口令解锁')
    }

    const { dek, vaultKey } = await createVaultKey(passphrase)
    // 仅在本地凭据存储成功后才提交云端切换
    if (!cacheUnlockedVaultDek(dek, vaultKey)) {
      throw new Error('本地凭据存储失败，未进行任何云端更改')
    }
    try {
      const result = await migrateRemoteVault({
        backend,
        target: { vaultKey, dek },
        getSourceDek: () => null,
        deviceId: config.deviceId,
        signal,
      })
      // 头已提交：更新加密开关（即使提交后清理失败）
      updateCloudSyncConfig({ e2eeEnabled: true, legacyMemoryRoot: false })
      useCloudSyncStore.setState({
        needsUnlock: false,
        remoteVaultKey: vaultKey,
        lastError: result.cleanupFailures.length > 0 ? CLEANUP_WARNING : null,
      })
      return vaultKey
    } catch (error) {
      // 切换失败：源配置不变，且不保留生效中的密钥变更
      clearCachedVaultDek()
      throw error
    }
  } finally {
    release()
  }
}

export const unlockCloudSyncWithPassphrase = async (
  passphrase: string,
  signal?: AbortSignal
): Promise<CloudSyncRunResult> => {
  const release = await syncMutex.acquire()
  let releasedByBackground = false
  try {
    const config = useCloudSyncStore.getState().config
    const secrets = readSyncSecrets()
    const backend = createBackendFromConfig(config, secrets)
    // 读取当前所选后端的真实远端头，而非草稿 UI 状态
    const snapshot = await readRemoteHead(backend, { deviceId: config.deviceId, signal })
    const vaultKey = snapshot.vaultKey
    if (!vaultKey) {
      throw new Error('未检测到云端密钥文件')
    }
    const dek = await unlockVaultKey(vaultKey, passphrase)
    if (!cacheUnlockedVaultDek(dek, vaultKey)) {
      throw new Error('无法持久化解开的加密密钥，未启用端到端加密')
    }
    updateCloudSyncConfig({ e2eeEnabled: true, legacyMemoryRoot: false })
    useCloudSyncStore.setState({ needsUnlock: false, remoteVaultKey: vaultKey, lastError: null })
    lastBackgroundAttachments = null
    const result = await runCloudSyncInner({ signal })
    const bg = lastBackgroundAttachments as Promise<void> | null
    if (bg) {
      // 与正常同步一致：锁持有至后台附件阶段结束
      releasedByBackground = true
      void bg.finally(() => {
        lastBackgroundAttachments = null
        release()
      })
    }
    return result
  } finally {
    if (!releasedByBackground) {
      release()
    }
  }
}

export const changeCloudSyncPassphrase = async (
  oldPassphrase: string,
  newPassphrase: string,
  signal?: AbortSignal
): Promise<VaultKeyDocument> => {
  const release = await syncMutex.acquire()
  try {
    const config = useCloudSyncStore.getState().config
    const secrets = readSyncSecrets()
    const backend = createBackendFromConfig(config, secrets)
    // 口令派生的 DEK 与本地缓存无关：先按 vaultId 解锁，再用同一 DEK 解码头
    let passphraseDek: { vaultId: string; ciphertext: string; dek: Uint8Array } | null = null
    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
      const probe = await readRemoteHead(backend, { deviceId: config.deviceId, signal })
      if (!probe.vaultKey) {
        throw new Error('云端未启用端到端加密')
      }
      const cachedDek = passphraseDek as {
        vaultId: string
        ciphertext: string
        dek: Uint8Array
      } | null
      let dek: Uint8Array
      if (
        cachedDek?.vaultId === probe.vaultKey.vaultId &&
        cachedDek.ciphertext === probe.vaultKey.wrap.ciphertext
      ) {
        dek = cachedDek.dek
      } else {
        dek = await unlockVaultKey(probe.vaultKey, oldPassphrase)
        passphraseDek = {
          vaultId: probe.vaultKey.vaultId,
          ciphertext: probe.vaultKey.wrap.ciphertext,
          dek,
        }
      }
      const snapshot = await readRemoteHead(backend, {
        deviceId: config.deviceId,
        resolveDek: (vk) => (vk.vaultId === probe.vaultKey?.vaultId ? dek : null),
        signal,
      })
      if (!snapshot.vaultKey || snapshot.locked || !snapshot.manifest) {
        throw new Error('云端同步头状态异常')
      }
      if (snapshot.vaultKey.vaultId !== probe.vaultKey.vaultId) {
        throw new Error('云端加密密钥已在其他设备更换，请重新解锁')
      }
      if (snapshot.vaultKey.wrap.ciphertext !== probe.vaultKey.wrap.ciphertext) {
        // 并发轮换已改变包装：从最新头重新开始，绝不用过期口令覆盖
        if (attempt < MAX_CONFLICT_RETRIES) {
          continue
        }
        throw new Error('云端加密密钥已在其他设备更换，请重新解锁')
      }
      // 口令轮换仅重写同一权威头的 vault 包装，对象体保持不动
      const updatedVk = await rewrapVaultKey(snapshot.vaultKey, dek, newPassphrase)
      const headBytes = encodeHead(snapshot.manifest, updatedVk, dek)
      const retired =
        snapshot.format === 'legacy'
          ? [snapshot.legacyManifestPath, LEGACY_VAULT_KEY_PATH].filter(
              (p): p is string => typeof p === 'string'
            )
          : []
      try {
        await publishHead(backend, snapshot, headBytes, [], retired, signal)
      } catch (error) {
        if (error instanceof SyncConflictError && attempt < MAX_CONFLICT_RETRIES) {
          continue
        }
        throw error
      }
      cacheUnlockedVaultDek(dek, updatedVk)
      useCloudSyncStore.setState({ remoteVaultKey: updatedVk, needsUnlock: false })
      return updatedVk
    }
    throw new Error('口令轮换重试次数耗尽')
  } finally {
    release()
  }
}

export const disableCloudSyncE2ee = async (signal?: AbortSignal): Promise<void> => {
  const release = await syncMutex.acquire()
  try {
    const config = useCloudSyncStore.getState().config
    const secrets = readSyncSecrets()
    const backend = createBackendFromConfig(config, secrets)
    const probe = await readRemoteHead(backend, {
      deviceId: config.deviceId,
      resolveDek: (vk) => getCachedVaultDek(vk.vaultId),
      signal,
    })

    if (!probe.vaultKey) {
      // 远端已是明文：仅清理本地配置，绝不删除任何数据
      clearCachedVaultDek()
      await runWithSyncSuppressed(async () => {
        updateCloudSyncConfig({ e2eeEnabled: false })
      })
      useCloudSyncStore.setState({ needsUnlock: false, remoteVaultKey: null })
      return
    }

    const cachedDek = getCachedVaultDek(probe.vaultKey.vaultId)
    if (!cachedDek) {
      throw new Error('请先使用口令解锁后再关闭端到端加密')
    }

    const result = await migrateRemoteVault({
      backend,
      target: null,
      getSourceDek: (vaultId) => getCachedVaultDek(vaultId),
      deviceId: config.deviceId,
      signal,
    })
    clearCachedVaultDek()
    await runWithSyncSuppressed(async () => {
      updateCloudSyncConfig({ e2eeEnabled: false })
    })
    useCloudSyncStore.setState({
      needsUnlock: false,
      remoteVaultKey: null,
      lastError: result.cleanupFailures.length > 0 ? CLEANUP_WARNING : null,
    })
  } finally {
    release()
  }
}
