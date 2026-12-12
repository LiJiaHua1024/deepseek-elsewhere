import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { MemoryNote } from '../src/elsewhere/memory/types.js'
import { SyncConflictError } from '../src/elsewhere/sync/backends/errors.js'
import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  createVaultKey,
  decryptObject,
  encryptObject,
  utf8Bytes,
} from '../src/elsewhere/sync/crypto.js'
import {
  encodeHead,
  migrateRemoteVault,
  publishHead,
  readRemoteHead,
  revisionPath,
} from '../src/elsewhere/sync/remoteState.js'
import { runCloudSync, type SyncEngineDeps } from '../src/elsewhere/sync/engine.js'
import { mergeSecretsSnapshots } from '../src/elsewhere/sync/settingsSync.js'
import type {
  CloudSyncConfig,
  SecretsSyncPayload,
  SettingsSyncPayload,
  SyncBackend,
  SyncSecrets,
} from '../src/elsewhere/sync/types.js'
import { mergeSessions } from '../src/services/chat/history/mergeSessions.js'
import type { Session, UserMessage } from '../src/services/chat/types.js'
import type { StoredFile } from '../src/services/chat/db.js'
import { createGithubBackend } from '../src/elsewhere/sync/backends/github.js'
import type { NativeHttpRequestOptions, NativeHttpResponse } from '../src/app/android.js'

const FAST_KDF = { m: 256, t: 1, p: 1, asyncTick: 2 }

class MemoryMockBackend implements SyncBackend {
  readonly kind
  readonly maxFileBytes
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string }>()
  private seq = 1
  commitBatch?: SyncBackend['commitBatch']
  failNextPuts = 0

  constructor(
    kind: 's3' | 'webdav' | 'github' = 's3',
    maxFileBytes = 32 * 1024 * 1024,
    batch?: boolean
  ) {
    this.kind = kind
    this.maxFileBytes = maxFileBytes
    const useBatch = batch ?? kind === 'github'
    if (useBatch) {
      this.commitBatch = async (ops: {
        puts: { path: string; bytes: Uint8Array; contentType?: string }[]
        deletes: string[]
      }) => {
        for (const p of ops.puts) {
          await this.putObject(p.path, p.bytes)
        }
        for (const d of ops.deletes) {
          await this.deleteObject(d)
        }
      }
    }
  }

  async testConnection() {
    return { detail: 'ok' }
  }

  async getObject(path: string) {
    const entry = this.objects.get(path)
    return entry ? { bytes: Uint8Array.from(entry.bytes), etag: entry.etag } : null
  }

  async putObject(
    path: string,
    bytes: Uint8Array,
    options?: { ifMatch?: string; ifNoneMatch?: '*' }
  ) {
    if (this.failNextPuts > 0) {
      this.failNextPuts -= 1
      throw new Error('injected PUT failure')
    }
    const existing = this.objects.get(path)
    if (options?.ifMatch && (!existing || existing.etag !== options.ifMatch)) {
      throw new SyncConflictError('etag mismatch', 412)
    }
    if (options?.ifNoneMatch === '*' && existing) {
      throw new SyncConflictError('already exists', 412)
    }
    const etag = `"etag-${this.seq++}"`
    this.objects.set(path, { bytes: Uint8Array.from(bytes), etag })
    return { etag }
  }

  async deleteObject(path: string) {
    this.objects.delete(path)
  }
}

const readHeadManifest = (backend: MemoryMockBackend, dek?: Uint8Array) => {
  const obj = backend.objects.get('sync-head.json')
  if (!obj) {
    return null
  }
  const wire = JSON.parse(bytesToUtf8(obj.bytes)) as {
    version: number
    vaultKey: unknown
    manifest: string
  }
  const manifest = wire.vaultKey
    ? JSON.parse(bytesToUtf8(decryptObject(dek!, 'sync-head.json', base64ToBytes(wire.manifest))))
    : JSON.parse(wire.manifest)
  return { wire, manifest }
}

const createDefaultSettingsPayload = (now = 1000): SettingsSyncPayload => ({
  version: 1,
  updatedAt: now,
  domainUpdatedAt: {
    models: now,
    prompts: now,
    voice: now,
    search: now,
    mcp: now,
    tools: now,
    prefs: now,
  },
  tombstones: { providers: {}, presets: {}, mcpServers: {} },
  models: { providers: [], activeModel: { source: 'official', model: 'deepseek-chat' } },
  prompts: { defaultPresetId: null, presets: [] },
  voice: {
    config: {
      ttsProvider: 'off',
      asrProvider: 'off',
      autoSendAsr: false,
      openaiTtsBaseUrl: '',
      openaiTtsModel: 'tts-1',
      openaiTtsVoice: 'alloy',
      openaiAsrBaseUrl: '',
      openaiAsrModel: 'whisper-1',
      qwenTtsModel: 'qwen3-tts-flash',
      qwenTtsVoice: 'Cherry',
      qwenAsrModel: 'qwen3-asr-flash',
      edgeTtsVoice: 'zh-CN-XiaoxiaoNeural',
      edgeTtsRate: '+0%',
    },
    ttsVoice: 'default',
    autoRead: false,
  },
  search: {
    engine: 'bing',
    searxngUrl: '',
    webFetchMode: 'off',
    useExternalOnOfficial: false,
  },
  mcp: { servers: [] },
  tools: { pythonEnabled: false, historySearchEnabled: false },
  prefs: {
    showUsageInChat: false,
    titleModel: 'auto',
    sliceLongImage: false,
    customPdfMode: 'pdf_text',
    foldThinking: false,
    accountProfile: { nickname: '', avatarDataUrl: null },
    chatConfig: { model: 'deepseek-chat', endpoint: '', format: 'deepseek' },
  },
})

const createDefaultSecretsPayload = (): SecretsSyncPayload => ({
  version: 1,
  updatedAt: 1000,
  officialApiKey: '',
  providerApiKeys: {},
  voiceSecrets: { ttsApiKey: '', asrApiKey: '' },
  searchApiKeys: {},
  mcpAuthSecrets: {},
})

class DeviceHarness {
  config: CloudSyncConfig
  secrets: SyncSecrets
  sessions = new Map<string, Session>()
  files = new Map<string, Blob>()
  pinnedSessions: string[] = []
  pinnedUpdatedAt = 0
  tombstones: Record<string, number> = {}
  streamingIds = new Set<string>()
  activeSessionId: string | null = null
  drafts = new Map<string, string>()
  memoryEnabled = true
  memoryNotes = new Map<string, MemoryNote>()
  memoryDeletedPaths = new Map<string, { path: string; deletedAt: number }>()
  dreamedSessions: Record<string, number> = {}
  settingsPayload: SettingsSyncPayload = createDefaultSettingsPayload()
  secretsPayload: SecretsSyncPayload = createDefaultSecretsPayload()
  syncHashes: Record<string, string> = {}
  fileReadyEvents: string[] = []

  constructor(
    deviceId: string,
    private readonly backend: SyncBackend,
    overrides?: Partial<CloudSyncConfig>
  ) {
    this.config = {
      version: 1,
      deviceId,
      enabled: true,
      autoSync: true,
      backend: backend.kind,
      s3: {
        preset: 'r2',
        endpoint: 'https://r2.example.com',
        bucket: 'vault',
        region: 'auto',
        accessKeyId: 'AKIA',
        prefix: 'elsewhere/',
        pathStyle: true,
      },
      webdav: {
        preset: 'jianguoyun',
        url: 'https://dav.example.com/dav/',
        username: 'u',
        dir: '/Elsewhere',
      },
      github: { repo: 'owner/repo', branch: 'main' },
      e2eeEnabled: false,
      syncChats: true,
      syncAttachments: true,
      syncSettings: true,
      syncMemory: true,
      legacyMemoryRoot: false,
      migratedFromMemorySync: false,
      migrationNoticeDismissed: true,
      ...overrides,
    }
    this.secrets = {
      s3SecretAccessKey: 'SECRET',
      webdavPassword: 'PASS',
      githubToken: 'ghp_tok',
    }
  }

  deps(): SyncEngineDeps {
    return {
      getConfig: () => this.config,
      getSecrets: () => this.secrets,
      createBackend: () => this.backend,
      getStreamingIds: () => this.streamingIds,
      getActiveSessionId: () => this.activeSessionId,
      loadSessionSummaries: async () =>
        [...this.sessions.values()].map((s) => ({
          id: s.id,
          title: s.title,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        })),
      loadSession: async (id) => {
        const s = this.sessions.get(id)
        return s ? structuredClone(s) : undefined
      },
      existingFileIds: async (ids) => new Set(ids.filter((id) => this.files.has(id))),
      loadFile: async (id) => this.files.get(id),
      saveFiles: async (items: StoredFile[]) => {
        for (const item of items) {
          this.files.set(item.id, item.blob)
        }
      },
      applyRemoteSessionSync: async ({ upserted, deletedIds, pinnedIds, pinnedUpdatedAt }) => {
        for (const id of deletedIds) {
          this.sessions.delete(id)
        }
        for (const s of upserted) {
          this.sessions.set(s.id, structuredClone(s))
        }
        if (pinnedIds) {
          this.pinnedSessions = [...pinnedIds]
        }
        if (pinnedUpdatedAt !== undefined) {
          this.pinnedUpdatedAt = pinnedUpdatedAt
        }
      },
      getPinnedSessions: () => this.pinnedSessions,
      getPinnedUpdatedAt: () => this.pinnedUpdatedAt,
      readLocalSessionTombstones: () => ({ ...this.tombstones }),
      clearLocalSessionTombstones: (ids) => {
        for (const id of ids) {
          delete this.tombstones[id]
        }
      },
      initMemoryStore: async () => {},
      getMemoryState: () => ({
        enabled: this.memoryEnabled,
        notes: [...this.memoryNotes.values()],
        deletedPaths: [...this.memoryDeletedPaths.values()],
        dreamedSessions: { ...this.dreamedSessions },
      }),
      hydrateMemoryFromSync: async ({
        enabled,
        upserts = [],
        deletePaths = [],
        deleteCutoffs,
        clearTombstones = [],
        dreamedSessions,
      }) => {
        if (enabled !== undefined) {
          this.memoryEnabled = enabled
        }
        for (const note of upserts) {
          this.memoryNotes.set(note.path, { ...note })
        }
        for (const p of deletePaths) {
          const cutoff = deleteCutoffs?.[p]
          if (cutoff !== undefined && (this.memoryNotes.get(p)?.updatedAt ?? 0) > cutoff) {
            continue
          }
          this.memoryNotes.delete(p)
        }
        for (const p of clearTombstones) {
          this.memoryDeletedPaths.delete(p)
        }
        if (dreamedSessions) {
          this.dreamedSessions = { ...this.dreamedSessions, ...dreamedSessions }
        }
      },
      collectLocalSettingsSnapshot: () => structuredClone(this.settingsPayload),
      collectLocalSecretsSnapshot: () => structuredClone(this.secretsPayload),
      applyMergedSettings: (merged, secrets) => {
        this.settingsPayload = structuredClone(merged)
        if (secrets) {
          this.secretsPayload = structuredClone(secrets)
        }
      },
      readSessionSyncHashes: () => ({ ...this.syncHashes }),
      writeSessionSyncHashes: (hashes) => {
        this.syncHashes = { ...hashes }
      },
      dispatchFileReady: (fileId) => {
        this.fileReadyEvents.push(fileId)
      },
    }
  }
}

const makeUserMsg = (
  id: string,
  content: string,
  createdAt: number,
  parentId: string | null
): UserMessage => ({
  id,
  role: 'user',
  content,
  createdAt,
  parentId,
  files: [],
})

const makeMockStorage = () => {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    key(index: number) {
      return [...map.keys()][index] ?? null
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null
    },
    setItem(key: string, value: string) {
      map.set(key, String(value))
    },
    removeItem(key: string) {
      map.delete(key)
    },
    clear() {
      map.clear()
    },
  }
}

const seedSession = (id: string, updatedAt = 1000): Session => ({
  id,
  title: `会话 ${id}`,
  createdAt: updatedAt - 100,
  updatedAt,
  rootMessageId: 'u1',
  messages: [makeUserMsg('u1', 'hello', updatedAt - 50, null)],
})

describe('sync batch2: credentials, sessions, pins, memory, github bridge, hardening', () => {
  const originalLocalStorage = globalThis.localStorage

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: makeMockStorage(),
      configurable: true,
      writable: true,
    })
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    })
  })

  // ---------- F1 凭据合并 ----------
  it('credential merge: rotated remote key beats stale local, explicit clear propagates, independent keys survive', () => {
    const base = createDefaultSecretsPayload()
    // 设备 B 在 t=200 轮换 official；设备 A 快照在 t=100 仍是旧值
    const staleA: SecretsSyncPayload = {
      ...base,
      updatedAt: 100,
      credentialUpdatedAt: { official: 100 },
      officialApiKey: 'sk-old',
    }
    const rotatedB: SecretsSyncPayload = {
      ...base,
      updatedAt: 200,
      credentialUpdatedAt: { official: 200 },
      officialApiKey: 'sk-new',
    }
    const merged = mergeSecretsSnapshots(staleA, rotatedB)
    assert.equal(merged.officialApiKey, 'sk-new')
    assert.equal(merged.credentialUpdatedAt?.official, 200)
    // 反向合并结果一致
    assert.equal(mergeSecretsSnapshots(rotatedB, staleA).officialApiKey, 'sk-new')

    // 显式清除（t=300 空串）胜过更旧的非空（t=200）
    const cleared: SecretsSyncPayload = {
      ...base,
      updatedAt: 300,
      credentialUpdatedAt: { official: 300 },
      officialApiKey: '',
    }
    const afterClear = mergeSecretsSnapshots(cleared, rotatedB)
    assert.equal(afterClear.officialApiKey, '')

    // 清除 official 不影响独立的 provider 键；第二轮合并后轮换与撤销都保持
    const withProvider: SecretsSyncPayload = {
      ...rotatedB,
      credentialUpdatedAt: { official: 200, 'provider:p1': 150 },
      providerApiKeys: { p1: 'provider-key' },
    }
    const independent = mergeSecretsSnapshots(cleared, withProvider)
    assert.equal(independent.officialApiKey, '')
    assert.equal(independent.providerApiKeys.p1, 'provider-key')
    const secondMerge = mergeSecretsSnapshots(independent, rotatedB)
    // 清除（300）仍胜过轮换（200）：第二轮合并不回退撤销
    assert.equal(secondMerge.officialApiKey, '')
    assert.equal(secondMerge.providerApiKeys.p1, 'provider-key')
  })

  it('credential merge: legacy nonempty values merge without timestamps, blank legacy does not overwrite', () => {
    const base = createDefaultSecretsPayload()
    const legacyLocal: SecretsSyncPayload = {
      ...base,
      officialApiKey: '',
      providerApiKeys: { p1: '' },
    }
    const legacyRemote: SecretsSyncPayload = {
      ...base,
      officialApiKey: 'sk-remote',
      providerApiKeys: { p1: 'remote-p1' },
    }
    const merged = mergeSecretsSnapshots(legacyLocal, legacyRemote)
    assert.equal(merged.officialApiKey, 'sk-remote')
    assert.equal(merged.providerApiKeys.p1, 'remote-p1')
    // 同快照重复合并深度相等（幂等）
    const again = mergeSecretsSnapshots(merged, merged)
    assert.deepEqual(again, merged)

    // searchApiKeys 插入顺序相反时序列化结果一致（避免无谓头部变更）
    const orderA: SecretsSyncPayload = {
      ...base,
      searchApiKeys: { tavily: 'k1', brave: 'k2' } as SecretsSyncPayload['searchApiKeys'],
    }
    const orderB: SecretsSyncPayload = {
      ...base,
      searchApiKeys: { brave: 'k2', tavily: 'k1' } as SecretsSyncPayload['searchApiKeys'],
    }
    const mergedA = mergeSecretsSnapshots(orderA, base)
    const mergedB = mergeSecretsSnapshots(orderB, base)
    assert.equal(JSON.stringify(mergedA.searchApiKeys), JSON.stringify(mergedB.searchApiKeys))
  })

  it('credential touch: real setters record timestamps only on actual change, hydration stays silent', async () => {
    const { setApiKey } = await import('../src/services/settings.js')
    const { readCredentialUpdatedAt, touchCredential, runWithSyncSuppressed } =
      await import('../src/elsewhere/sync/events.js')
    // 首次设置真实变更 → 记录
    setApiKey('sk-first')
    const meta1 = readCredentialUpdatedAt()
    assert.ok(meta1.official > 0)
    // 相同值重复设置 → 时间戳不前进
    const before = meta1.official
    setApiKey('sk-first')
    assert.equal(readCredentialUpdatedAt().official, before)
    // 真实变更 → 前进
    await new Promise((resolve) => setTimeout(resolve, 2))
    setApiKey('sk-second')
    const afterSecond = readCredentialUpdatedAt().official
    assert.ok(afterSecond >= before)
    // 抑制（hydration 路径）内 touch 无效
    await runWithSyncSuppressed(async () => {
      touchCredential('official')
    })
    assert.equal(readCredentialUpdatedAt().official, afterSecond)

    // map 键：provider setter 经由 commitState —— 用 touchCredential 直接验证键格式即可，
    // 真实 setter 路径已由 typecheck 与 merge 测试覆盖
    const { setSearchEngineApiKey } = await import('../src/elsewhere/search/config.js')
    setSearchEngineApiKey('tavily' as never, 'tvly-key')
    assert.ok((readCredentialUpdatedAt()['search:tavily'] ?? 0) > 0)
  })

  // ---------- F2 会话逐键设置 ----------
  it('mergeSessions: per-key stamps win over updatedAt, independent edits survive, updatedAt unchanged', () => {
    const mk = (overrides: Partial<Session>): Session => ({
      ...seedSession('s1', 5000),
      ...overrides,
    })
    // A 改 memory=false（t=6000 戳），B 仍是 true（无戳）；两侧 updatedAt 相同
    const a = mk({
      memoryEnabled: false,
      sessionSettingsUpdatedAt: { memoryEnabled: 6000 },
    })
    const b = mk({ memoryEnabled: true })
    const merged1 = mergeSessions(b, a)
    assert.equal(merged1.session.memoryEnabled, false)
    const merged2 = mergeSessions(a, b)
    assert.equal(merged2.session.memoryEnabled, false)

    // 对端分别独立编辑不同键：合并两者并存
    const aMem = mk({
      memoryEnabled: false,
      sessionSettingsUpdatedAt: { memoryEnabled: 6000 },
    })
    const bReason = mk({
      reasoningEffort: 'high',
      sessionSettingsUpdatedAt: { reasoningEffort: 6100 },
    })
    const both = mergeSessions(aMem, bReason)
    assert.equal(both.session.memoryEnabled, false)
    assert.equal(both.session.reasoningEffort, 'high')
    assert.equal(both.session.sessionSettingsUpdatedAt?.memoryEnabled, 6000)
    assert.equal(both.session.sessionSettingsUpdatedAt?.reasoningEffort, 6100)

    // updatedAt 不被设置合并扰动
    assert.equal(both.session.updatedAt, 5000)
  })

  // ---------- F3 置顶 ----------
  it('pins: pin then unpin propagates empty list and watermark advances', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend)
    const devB = new DeviceHarness('dev-b', backend)
    devA.sessions.set('s1', seedSession('s1'))

    // A 置顶并同步
    devA.pinnedSessions = ['s1']
    devA.pinnedUpdatedAt = 5000
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    // B 拉取到置顶
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    assert.deepEqual(devB.pinnedSessions, ['s1'])
    assert.equal(devB.pinnedUpdatedAt, 5000)

    // A 取消置顶（空列表 + 更晚时间戳）并同步
    devA.pinnedSessions = []
    devA.pinnedUpdatedAt = 6000
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    const head = readHeadManifest(backend)
    assert.deepEqual(head?.manifest.pinnedSessions?.ids, [])

    // B 再次同步看到空列表，水位推进
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    assert.deepEqual(devB.pinnedSessions, [])
    assert.equal(devB.pinnedUpdatedAt, 6000)
  })

  // ---------- F4 记忆远端墓碑 ----------
  it('memory: remote tombstone deletion does not resurrect, newer recreation pushes, MEMORY.md protected', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend)
    const devB = new DeviceHarness('dev-b', backend)

    const t0 = Date.now() - 60_000
    const note: MemoryNote = {
      path: 'notes/x.md',
      content: 'v1',
      updatedAt: t0,
    }
    devA.memoryNotes.set('notes/x.md', { ...note })
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    assert.ok(devB.memoryNotes.has('notes/x.md'))

    // B 删除并同步（写远端墓碑）
    devB.memoryNotes.delete('notes/x.md')
    devB.memoryDeletedPaths.set('notes/x.md', { path: 'notes/x.md', deletedAt: t0 + 40_000 })
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    const headAfterDelete = readHeadManifest(backend)
    assert.equal(headAfterDelete?.manifest.memory?.notes['notes/x.md'], undefined)
    assert.ok((headAfterDelete?.manifest.memory?.tombstones ?? {})['notes/x.md'] >= t0 + 40_000)

    // A 仍持有更新时间为 1000 的旧笔记；同步后不得复活，且本地被删除
    const resA = await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.equal(resA.status, 'synced')
    assert.equal(devA.memoryNotes.has('notes/x.md'), false)
    const headAfterA = readHeadManifest(backend)
    assert.equal(headAfterA?.manifest.memory?.notes['notes/x.md'], undefined)

    // 第二次同步也不复活
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.equal(readHeadManifest(backend)?.manifest.memory?.notes['notes/x.md'], undefined)

    // 真实重建（更新于墓碑之后）清除墓碑并推送
    devA.memoryNotes.set('notes/x.md', {
      path: 'notes/x.md',
      content: 'v2-recreated',
      updatedAt: Date.now(),
      remoteSha: 'stale-sha',
      baseContent: 'v1',
    })
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    const headRecreated = readHeadManifest(backend)
    assert.ok(headRecreated?.manifest.memory?.notes['notes/x.md'])
    assert.equal((headRecreated?.manifest.memory?.tombstones ?? {})['notes/x.md'], undefined)

    // MEMORY.md 保护：即使远端头被植入墓碑，本地 MEMORY.md 也不被删除
    devA.memoryNotes.set('MEMORY.md', {
      path: 'MEMORY.md',
      content: '# core memory',
      updatedAt: Date.now() - 30_000,
    })
    const snapInject = await readRemoteHead(backend, { deviceId: 'dev-inject' })
    const injected = structuredClone(readHeadManifest(backend)!.manifest)
    injected.memory = {
      ...injected.memory,
      tombstones: { ...(injected.memory?.tombstones ?? {}), 'MEMORY.md': Date.now() },
      notes: { ...(injected.memory?.notes ?? {}) },
    }
    delete injected.memory.notes['MEMORY.md']
    await publishHead(backend, snapInject, encodeHead(injected, null, null), [], [])
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.ok(devA.memoryNotes.has('MEMORY.md'), 'MEMORY.md must survive remote tombstone')
  })

  // ---------- F5 GitHub base64 桥 ----------
  it('github backend: GET uses base64 encoding, exact binary round trip, truncated response throws', async () => {
    const requests: NativeHttpRequestOptions[] = []
    const blobBytes = new Uint8Array(2 * 1024 * 1024)
    for (let i = 0; i < blobBytes.length; i += 1) {
      blobBytes[i] = (i * 31 + 7) % 256
    }
    const blobB64 = bytesToBase64(blobBytes)
    const blobSha = 'abc123'
    const transport = async (options: NativeHttpRequestOptions): Promise<NativeHttpResponse> => {
      requests.push(options)
      const url = options.url
      const jsonResponse = (obj: unknown): NativeHttpResponse => {
        const text = JSON.stringify(obj)
        return {
          ok: true,
          status: 200,
          contentType: 'application/json',
          text,
          bodyBase64:
            options.responseEncoding === 'base64' ? bytesToBase64(utf8Bytes(text)) : undefined,
        }
      }
      if (url.includes('/branches/')) {
        return jsonResponse({ commit: { sha: 'headsha1' } })
      }
      if (url.includes('/git/trees/')) {
        return jsonResponse({
          sha: 'headsha1',
          tree: [{ type: 'blob', path: 'objects/x/test.bin', sha: blobSha }],
        })
      }
      if (url.includes('/git/blobs/')) {
        return jsonResponse({ sha: blobSha, content: blobB64, encoding: 'base64' })
      }
      return jsonResponse({ message: 'not found' })
    }
    const backend = createGithubBackend(
      { repo: 'owner/repo', branch: 'main' },
      'tok',
      transport as never
    )
    const result = await backend.getObject('objects/x/test.bin', undefined)
    // 2MiB 二进制经 base64 桥完整往返
    assert.ok(result)
    assert.equal(result.bytes.length, blobBytes.length)
    assert.deepEqual(result.bytes, blobBytes)
    const getRequests = requests.filter((r) => (r.method ?? 'GET') === 'GET')
    assert.ok(getRequests.length >= 3)
    for (const r of getRequests) {
      assert.equal(r.responseEncoding, 'base64')
    }
    const blobReq = requests.find((r) => r.url.includes('/git/blobs/'))
    assert.ok(blobReq)

    // 截断的成功响应必须抛错
    const truncatedTransport = async (
      options: NativeHttpRequestOptions
    ): Promise<NativeHttpResponse> => ({
      ok: true,
      status: 200,
      contentType: 'application/json',
      text: '{"sha":"x"',
      bodyBase64: bytesToBase64(utf8Bytes('{"sha":"x"')),
      truncated: true,
    })
    const backend2 = createGithubBackend(
      { repo: 'owner/repo', branch: 'main' },
      'tok',
      truncatedTransport as never
    )
    await assert.rejects(() => backend2.testConnection(undefined), /截断|truncated|无法安全解析/i)
  })

  // ---------- F6d 危险 objectKey 防御 ----------
  it('rejects manifest with objectKey=sync-head.json before any writes or deletes', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend)
    devA.sessions.set('s1', seedSession('s1'))
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })

    // 篡改远端头：settings.objectKey 指向 sync-head.json
    const head = readHeadManifest(backend)!
    const mangled = structuredClone(head.manifest)
    mangled.settings = { ...mangled.settings, objectKey: 'sync-head.json' }
    const snap = await readRemoteHead(backend, { deviceId: 'dev-x' })
    await publishHead(backend, snap, encodeHead(mangled, null, null), [], [])

    const keysBefore = [...backend.objects.keys()].sort()
    const headBytesBefore = backend.objects.get('sync-head.json')!.bytes.slice()

    devA.settingsPayload = { ...devA.settingsPayload, updatedAt: 99999 }
    devA.secretsPayload.officialApiKey = 'sk-x'
    await assert.rejects(
      runCloudSync({ deps: devA.deps(), waitForAttachments: true }),
      /路径无效|invalid/i
    )
    // 头未被覆写、无对象删除
    assert.deepEqual(backend.objects.get('sync-head.json')!.bytes, headBytesBefore)
    for (const key of keysBefore) {
      assert.ok(backend.objects.has(key), `object ${key} must survive`)
    }
  })

  // ---------- F6b 迁移回滚 ----------
  it('migration disable: injected pre-head PUT failure leaves no plaintext staged', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend)
    devA.sessions.set('rs', seedSession('rs'))
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })

    const { dek, vaultKey } = await createVaultKey('rollback-pass', FAST_KDF)
    await migrateRemoteVault({
      backend,
      target: { vaultKey, dek },
      getSourceDek: () => null,
      deviceId: 'dev-a',
    })
    assert.ok(readHeadManifest(backend, dek))

    // 注入第二次 PUT 失败（第一个对象成功后、头写入前失败）
    backend.failNextPuts = 0
    const originalPut = backend.putObject.bind(backend)
    let puts = 0
    backend.putObject = async (path, bytes, options) => {
      puts += 1
      if (puts === 2) {
        throw new Error('injected mid-staging failure')
      }
      return originalPut(path, bytes, options)
    }
    const plaintextMarker = bytesToUtf8(
      (await backend.getObject('sync-head.json'))!.bytes
    ).includes('rs')
    void plaintextMarker
    await assert.rejects(
      migrateRemoteVault({
        backend,
        target: null,
        getSourceDek: () => dek,
        deviceId: 'dev-a',
      }),
      /injected/
    )
    backend.putObject = originalPut

    // 云端仍是加密头；扫描所有 objects/ 暂存键，不得存在明文会话内容
    for (const [key, value] of backend.objects) {
      if (key.startsWith('objects/') && key.endsWith('.json')) {
        const text = bytesToUtf8(value.bytes)
        assert.equal(text.includes('"hello"'), false, `plaintext staged at ${key}`)
      }
    }
    assert.ok(readHeadManifest(backend, dek), 'encrypted head still authoritative')
  })

  // ---------- 加密 settings 重同步保留 secrets 指针 ----------
  it('encrypted sync: unchanged credentials + changed preference keeps secretsObjectKey readable across repeats', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend, { syncChats: false, syncMemory: false })
    devA.secretsPayload = {
      ...devA.secretsPayload,
      officialApiKey: 'sk-repeat-secret',
      credentialUpdatedAt: { official: 100 },
      updatedAt: 100,
    }
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })

    const { dek, vaultKey } = await createVaultKey('repeat-pass', FAST_KDF)
    await migrateRemoteVault({
      backend,
      target: { vaultKey, dek },
      getSourceDek: () => null,
      deviceId: 'dev-a',
    })
    devA.config.e2eeEnabled = true
    devA.secrets.vaultDekBase64 = bytesToBase64(dek)
    devA.secrets.vaultId = vaultKey.vaultId

    // 重复多轮：凭据不变，偏好时间戳变化
    for (let round = 0; round < 3; round += 1) {
      devA.settingsPayload = {
        ...devA.settingsPayload,
        updatedAt: 2000 + round,
        domainUpdatedAt: { ...devA.settingsPayload.domainUpdatedAt, prefs: 2000 + round },
      }
      const res = await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
      assert.equal(res.status, 'synced')
      const head = readHeadManifest(backend, dek)
      const secretsKey = head?.manifest.settings?.secretsObjectKey as string | undefined
      assert.ok(secretsKey, `round ${round}: secretsObjectKey must be retained`)
      const obj = backend.objects.get(secretsKey)
      assert.ok(obj, `round ${round}: secrets object must exist`)
      const plain = decryptObject(dek, secretsKey, obj.bytes)
      const parsed = JSON.parse(bytesToUtf8(plain)) as SecretsSyncPayload
      assert.equal(parsed.officialApiKey, 'sk-repeat-secret')
    }

    // 新设备解密验证
    const devFresh = new DeviceHarness('dev-fresh', backend, {
      e2eeEnabled: true,
      syncChats: false,
      syncMemory: false,
    })
    devFresh.secrets.vaultDekBase64 = bytesToBase64(dek)
    devFresh.secrets.vaultId = vaultKey.vaultId
    const resFresh = await runCloudSync({ deps: devFresh.deps(), waitForAttachments: true })
    assert.equal(resFresh.status, 'synced')
    assert.equal(devFresh.secretsPayload.officialApiKey, 'sk-repeat-secret')
  })

  // ---------- 后台附件 rejection 不产生 unhandled rejection ----------
  it('background attachment failure does not create unhandled rejection', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend)
    // 会话引用本地存在的附件，阶段二上传时注入失败
    const session = seedSession('s-att')
    session.messages = [
      {
        ...makeUserMsg('u1', 'with file', 950, null),
        files: [
          {
            id: 'f1',
            serverId: null,
            name: 'a.bin',
            size: 10,
            isImage: false,
            mimeType: 'application/octet-stream',
          },
        ],
      },
    ]
    devA.sessions.set('s-att', session)
    devA.files.set('f1', new Blob(['0123456789']))

    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })

    // 删除远端附件对象并让上传失败，制造阶段二错误
    let failures = 0
    const onUnhandled = () => {
      failures += 1
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const originalPut = backend.putObject.bind(backend)
      backend.putObject = async (path, bytes, options) => {
        if (path.includes('/files/')) {
          throw new Error('injected attachment upload failure')
        }
        return originalPut(path, bytes, options)
      }
      // 新增附件引用触发阶段二上传
      const session2 = seedSession('s-att2')
      session2.messages = [
        {
          ...makeUserMsg('u2', 'new file', 960, null),
          files: [
            {
              id: 'f2',
              serverId: null,
              name: 'b.bin',
              size: 10,
              isImage: false,
              mimeType: 'application/octet-stream',
            },
          ],
        },
      ]
      devA.sessions.set('s-att2', session2)
      devA.files.set('f2', new Blob(['abcdefgh']))
      // 不等待附件：阶段一立即返回，阶段二后台失败
      const res = await runCloudSync({ deps: devA.deps() })
      assert.equal(res.status, 'synced')
      backend.putObject = originalPut
      // 给后台 promise 与 rejection 追踪留出时间
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(failures, 0, 'no unhandled rejection may escape')
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
