import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { MemoryNote } from '../src/elsewhere/memory/types.js'
import { CLOUD_SYNC_CONFIG_KEY, SYNC_SECRETS_STORAGE_KEY } from '../src/elsewhere/sync/config.js'
import { SyncConflictError } from '../src/elsewhere/sync/backends/errors.js'
import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  createVaultKey,
  decryptObject,
  utf8Bytes,
} from '../src/elsewhere/sync/crypto.js'
import { migrateRemoteVault } from '../src/elsewhere/sync/remoteState.js'
import {
  downloadRemoteAttachment,
  runCloudSync,
  type SyncEngineDeps,
} from '../src/elsewhere/sync/engine.js'
import {
  MEMORY_CONFIG_STORAGE_KEY,
  MEMORY_SECRET_STORAGE_KEY,
} from '../src/elsewhere/memory/store.js'
import { migrateLegacyMemoryGithubSync } from '../src/elsewhere/sync/migration.js'
import type {
  CloudSyncConfig,
  SecretsSyncPayload,
  SettingsSyncPayload,
  SyncBackend,
  SyncSecrets,
} from '../src/elsewhere/sync/types.js'
import { mergeSessions } from '../src/services/chat/history/mergeSessions.js'
import type { Session, UserMessage, AssistantMessage } from '../src/services/chat/types.js'
import type { StoredFile } from '../src/services/chat/db.js'

const FAST_KDF = { m: 256, t: 1, p: 1, asyncTick: 2 }

class MemoryMockBackend implements SyncBackend {
  readonly kind
  readonly maxFileBytes
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string }>()
  private seq = 1
  commitBatch?: SyncBackend['commitBatch']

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

// ---------- 新协议辅助：解码 sync-head.json 并解析实际对象键 ----------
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

const sessionObjectBytes = (backend: MemoryMockBackend, id: string): Uint8Array | null => {
  const head = readHeadManifest(backend)
  const key = head?.manifest.sessions[id]?.objectKey
  if (key) {
    return backend.objects.get(key)?.bytes ?? null
  }
  for (const suffix of [`sessions/${id}.json`, `sessions/${id}.enc`]) {
    const found = [...backend.objects.keys()].find((k) => k.endsWith(suffix))
    if (found) {
      return backend.objects.get(found)?.bytes ?? null
    }
  }
  return null
}

const hasObjectWithSuffix = (backend: MemoryMockBackend, suffix: string): boolean =>
  [...backend.objects.keys()].some((k) => k.endsWith(suffix))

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

  deleteSessionLocally(id: string, deletedAt = Date.now()) {
    this.sessions.delete(id)
    this.tombstones[id] = deletedAt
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
  parentId: string | null,
  fileIds: Array<{
    id: string
    name: string
    isImage: boolean
    mimeType: string
    serverId?: string | null
  }> = []
): UserMessage => ({
  id,
  role: 'user',
  content,
  createdAt,
  parentId,
  files: fileIds.map((f) => ({
    id: f.id,
    serverId: f.serverId ?? null,
    name: f.name,
    size: 100,
    isImage: f.isImage,
    mimeType: f.mimeType,
  })),
})

const makeAssistantMsg = (
  id: string,
  text: string,
  createdAt: number,
  parentId: string | null,
  extraBlocks: AssistantMessage['blocks'] = []
): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt,
  model: 'deepseek-chat',
  prefix: false,
  status: 'done',
  parentId,
  blocks: [{ type: 'text', text }, ...extraBlocks],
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

describe('Elsewhere sync engine, merge, security & migration', () => {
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

  it('syncs imported chat + 3 turns + attachment across Device A and Device B seamlessly while stripping serverId remotely', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('device-a', backend)
    const devB = new DeviceHarness('device-b', backend)

    const sessionId = 'chat-promise-1'
    devA.files.set('file-pdf-1', new Blob(['PDF-CONTENT-BYTES'], { type: 'application/pdf' }))
    const m1 = makeUserMsg('m1', '旧对话第一问', 1000, null, [
      {
        id: 'file-pdf-1',
        name: 'paper.pdf',
        isImage: false,
        mimeType: 'application/pdf',
        serverId: 'srv-only-a',
      },
    ])
    const m2 = makeAssistantMsg('m2', '第一轮回答', 2000, 'm1')
    const m3 = makeUserMsg('m3', '续聊第二问', 3000, 'm2')
    const m4 = makeAssistantMsg('m4', '第二轮回答', 4000, 'm3')
    const m5 = makeUserMsg('m5', '续聊第三问', 5000, 'm4')
    const m6 = makeAssistantMsg('m6', '第三轮回答', 6000, 'm5')
    m1.selectedChildId = 'm2'
    m2.selectedChildId = 'm3'
    m3.selectedChildId = 'm4'
    m4.selectedChildId = 'm5'
    m5.selectedChildId = 'm6'

    devA.sessions.set(sessionId, {
      id: sessionId,
      title: '论文讨论',
      createdAt: 1000,
      updatedAt: 6000,
      rootMessageId: 'm1',
      messages: [m1, m2, m3, m4, m5, m6],
    })
    devA.pinnedSessions = [sessionId]
    devA.pinnedUpdatedAt = 6000

    // 设备 A 同步到远端（包含阶段二上传附件）
    const resA1 = await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.equal(resA1.status, 'synced')
    assert.ok(sessionObjectBytes(backend, sessionId))
    assert.ok(hasObjectWithSuffix(backend, 'files/file-pdf-1.bin'))

    // 远端会话 JSON 必须已清除 serverId
    const remoteSessionJson = JSON.parse(
      bytesToUtf8(sessionObjectBytes(backend, sessionId)!)
    ) as Session
    assert.equal((remoteSessionJson.messages[0] as UserMessage).files[0].serverId, null)
    // 设备 A 本地的 serverId 保持不变
    assert.equal(
      (devA.sessions.get(sessionId)!.messages[0] as UserMessage).files[0].serverId,
      'srv-only-a'
    )

    // 设备 B 打开后自动同步，立即获得完整对话与近期附件
    const resB1 = await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    assert.equal(resB1.status, 'synced')
    const bSession = devB.sessions.get(sessionId)
    assert.ok(bSession)
    assert.equal(bSession.messages.length, 6)
    assert.deepEqual(devB.pinnedSessions, [sessionId])
    assert.ok(devB.files.has('file-pdf-1'))
    assert.equal(await devB.files.get('file-pdf-1')!.text(), 'PDF-CONTENT-BYTES')

    // 设备 B 续聊第 4 轮并同步
    const m7 = makeUserMsg('m7', '设备 B 续聊第四问', 7000, 'm6')
    const m8 = makeAssistantMsg('m8', '第四轮回答来自设备 B', 8000, 'm7')
    m7.selectedChildId = 'm8'
    const bm6 = bSession.messages.find((m) => m.id === 'm6')!
    bm6.selectedChildId = 'm7'
    bSession.messages.push(m7, m8)
    bSession.updatedAt = 8000
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })

    // 设备 A 有本地未发送草稿，拉取合并后应看见第 4 轮，同时保留本地 serverId 和草稿
    devA.drafts.set(sessionId, '设备 A 未发送的草稿')
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    const aSessionAfter = devA.sessions.get(sessionId)!
    assert.equal(aSessionAfter.messages.length, 8)
    assert.equal(devA.drafts.get(sessionId), '设备 A 未发送的草稿')
    assert.equal((aSessionAfter.messages[0] as UserMessage).files[0].serverId, 'srv-only-a')
  })

  it('merges concurrent offline branches losslessly, preserves Elsewhere metadata, and deduplicates client_tool_call blocks', async () => {
    const backend = new MemoryMockBackend('webdav')
    const devA = new DeviceHarness('dev-a', backend)
    const devB = new DeviceHarness('dev-b', backend)

    const baseUser = makeUserMsg('u1', '共同问题', 1000, null)
    const baseSession: Session = {
      id: 'branch-chat',
      title: '并发测试',
      createdAt: 1000,
      updatedAt: 1000,
      rootMessageId: 'u1',
      messages: [baseUser],
    }
    devA.sessions.set('branch-chat', structuredClone(baseSession))
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })

    // 双方离线在 u1 下各自生成回复分支
    const aSession = devA.sessions.get('branch-chat')!
    aSession.messages.push(
      makeAssistantMsg('a-reply', '设备 A 分支回答', 2000, 'u1', [
        {
          type: 'client_tool_call',
          id: 'tc-1',
          name: 'web_search',
          input: { q: 'Elsewhere sync', limit: 3 },
          status: 'done',
          output: 'result',
        },
      ])
    )
    aSession.updatedAt = 2000
    aSession.modelRef = { source: 'custom', providerId: 'p1', modelId: 'm-a' }

    const bSession = devB.sessions.get('branch-chat')!
    bSession.messages.push(makeAssistantMsg('b-reply', '设备 B 分支回答', 3000, 'u1'))
    bSession.updatedAt = 3000
    bSession.reasoningEffort = 'high'
    bSession.memoryEnabled = false

    // 各自同步后再次拉取合并
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })

    const finalA = devA.sessions.get('branch-chat')!
    const finalB = devB.sessions.get('branch-chat')!
    assert.equal(finalA.messages.length, 3)
    assert.equal(finalB.messages.length, 3)
    assert.ok(finalA.messages.some((m) => m.id === 'a-reply'))
    assert.ok(finalA.messages.some((m) => m.id === 'b-reply'))
    // 较新 updatedAt 3000 的元数据胜出，且补充另一方缺失的 modelRef
    assert.deepEqual(finalA.modelRef, { source: 'custom', providerId: 'p1', modelId: 'm-a' })
    assert.equal(finalA.reasoningEffort, 'high')
    assert.equal(finalA.memoryEnabled, false)

    // 验证 mergeSessions 对相同语义 client_tool_call 但不同 block id 不重复挂载分支
    const leftSameTool = structuredClone(finalA)
    const rightSameTool = structuredClone(finalA)
    const rAssistant = rightSameTool.messages.find((m) => m.id === 'a-reply') as AssistantMessage
    rAssistant.id = 'a-reply-dup'
    ;(rAssistant.blocks[1] as { id: string }).id = 'tc-other-id'
    const merged = mergeSessions(leftSameTool, rightSameTool)
    assert.equal(merged.session.messages.length, 3)
  })

  it('enforces deletion tombstones and resurrects session if continued after deletedAt', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend)
    const devB = new DeviceHarness('dev-b', backend)
    const now = Date.now()

    const mkSession = (id: string, updatedAt: number): Session => ({
      id,
      title: id,
      createdAt: updatedAt - 1000,
      updatedAt,
      rootMessageId: 'u1',
      messages: [makeUserMsg('u1', 'hi', updatedAt - 1000, null)],
    })

    devA.sessions.set('to-delete', mkSession('to-delete', now - 10_000))
    devA.sessions.set('to-resurrect', mkSession('to-resurrect', now - 10_000))
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    assert.ok(devB.sessions.has('to-delete'))
    assert.ok(devB.sessions.has('to-resurrect'))

    // 设备 A 删除两个会话 (deletedAt = now) 并推送墓碑
    const deletedAt = now
    devA.deleteSessionLocally('to-delete', deletedAt)
    devA.deleteSessionLocally('to-resurrect', deletedAt)
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })

    // 设备 B 在 deletedAt 之后对 to-resurrect 续聊 (updatedAt = now + 5000 > deletedAt)
    const sRes = devB.sessions.get('to-resurrect')!
    sRes.messages.push(makeUserMsg('u2', '删除后又续聊了', deletedAt + 5000, 'u1'))
    sRes.updatedAt = deletedAt + 5000

    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    // to-delete 被静默删除；to-resurrect 复活并清除远端墓碑
    assert.equal(devB.sessions.has('to-delete'), false)
    assert.equal(devB.sessions.has('to-resurrect'), true)

    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.equal(devA.sessions.has('to-resurrect'), true)
    assert.equal(devA.sessions.get('to-resurrect')!.messages.length, 2)
  })

  it('skips streaming session safely during sync and pushes once streaming finishes', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend)

    devA.sessions.set('live-chat', {
      id: 'live-chat',
      title: '流式测试',
      createdAt: 1000,
      updatedAt: 2000,
      rootMessageId: 'u1',
      messages: [makeUserMsg('u1', '正在流式生成中', 1000, null)],
    })
    devA.streamingIds.add('live-chat')

    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.equal(hasObjectWithSuffix(backend, 'sessions/live-chat.json'), false)

    devA.streamingIds.delete('live-chat')
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.equal(hasObjectWithSuffix(backend, 'sessions/live-chat.json'), true)
  })

  it('never uploads secrets.enc or plain API keys when E2EE is off, and encrypts secrets uncompressed when E2EE is enabled', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend, {
      e2eeEnabled: false,
      syncSettings: true,
      syncChats: false,
      syncMemory: false,
    })
    devA.secretsPayload = {
      version: 1,
      updatedAt: 2000,
      officialApiKey: 'sk-super-secret-official',
      providerApiKeys: { custom1: 'sk-provider-secret-key' },
      voiceSecrets: { ttsApiKey: 'sk-tts-secret', asrApiKey: 'sk-asr-secret' },
      searchApiKeys: { tavily: 'tvly-secret-token' },
      mcpAuthSecrets: { srv1: { type: 'bearer', token: 'mcp-bearer-secret' } },
    }

    // 未开启 E2EE 同步设置
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.equal(backend.objects.has('secrets.enc'), false)
    assert.equal(hasObjectWithSuffix(backend, 'secrets.enc'), false)
    assert.equal(backend.objects.has('vault-key.json'), false)
    for (const [, obj] of backend.objects) {
      const text = bytesToUtf8(obj.bytes)
      assert.equal(text.includes('sk-super-secret-official'), false)
      assert.equal(text.includes('sk-provider-secret-key'), false)
      assert.equal(text.includes('sk-tts-secret'), false)
      assert.equal(text.includes('tvly-secret-token'), false)
      assert.equal(text.includes('mcp-bearer-secret'), false)
    }

    // 开启 E2EE：通过后端级迁移将明文 vault 转换为加密 vault
    const { dek, vaultKey } = await createVaultKey('e2ee-secret-pass', FAST_KDF)
    const mig = await migrateRemoteVault({
      backend,
      target: { vaultKey, dek },
      getSourceDek: () => null,
      deviceId: 'device-a',
    })
    assert.equal(mig.changed, true)
    devA.config.e2eeEnabled = true
    devA.secrets.vaultDekBase64 = bytesToBase64(dek)
    devA.secrets.vaultId = vaultKey.vaultId
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })

    const encHead = readHeadManifest(backend, dek)
    assert.ok(encHead)
    const secretsKey = encHead.manifest.settings?.secretsObjectKey as string
    assert.ok(secretsKey)
    assert.ok(secretsKey.endsWith('secrets.enc'))
    const secretsObj = backend.objects.get(secretsKey)
    assert.ok(secretsObj)
    assert.equal(bytesToUtf8(secretsObj.bytes.subarray(0, 4)), 'ELW1')
    assert.equal(secretsObj.bytes[5], 0x00) // secrets.enc 强制不压缩

    // 新设备 B 未解锁时返回 needs_unlock，解锁后立即解密获得凭据
    const devB = new DeviceHarness('dev-b', backend, {
      e2eeEnabled: true,
      syncSettings: true,
      syncChats: false,
      syncMemory: false,
    })
    const lockedRes = await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    assert.equal(lockedRes.status, 'needs_unlock')

    devB.secrets.vaultDekBase64 = bytesToBase64(dek)
    devB.secrets.vaultId = vaultKey.vaultId
    const unlockedRes = await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    assert.equal(unlockedRes.status, 'synced')
    assert.equal(devB.secretsPayload.officialApiKey, 'sk-super-secret-official')
    assert.equal(devB.secretsPayload.providerApiKeys.custom1, 'sk-provider-secret-key')
  })

  it('performs 3-way memory conflict merge (.conflict.md) on S3/WebDAV and merges dreamedSessions by max', async () => {
    const backend = new MemoryMockBackend('s3')
    const devA = new DeviceHarness('dev-a', backend, {
      syncChats: false,
      syncSettings: false,
      syncMemory: true,
    })
    const devB = new DeviceHarness('dev-b', backend, {
      syncChats: false,
      syncSettings: false,
      syncMemory: true,
    })

    // 共同基线笔记
    devA.memoryNotes.set('subjects/math.md', {
      path: 'subjects/math.md',
      content: 'Base content\n',
      updatedAt: 1000,
    })
    devA.dreamedSessions = { s1: 1000 }
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })

    // 双端均基于 Base content 分别修改并调整 dreamedSessions
    devA.memoryNotes.set('subjects/math.md', {
      ...devA.memoryNotes.get('subjects/math.md')!,
      content: 'Device A edit\n',
      updatedAt: 2000,
    })
    devA.dreamedSessions = { s1: 2500, s2: 1200 }

    devB.memoryNotes.set('subjects/math.md', {
      ...devB.memoryNotes.get('subjects/math.md')!,
      content: 'Device B edit\n',
      updatedAt: 3000,
    })
    devB.dreamedSessions = { s1: 1800, s3: 4000 }

    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    const resA = await runCloudSync({ deps: devA.deps(), waitForAttachments: true })

    assert.equal(resA.status, 'synced')
    assert.ok(resA.summary!.conflicts.length >= 1)
    const conflictPath = [...devA.memoryNotes.keys()].find((p) => p.includes('.conflict'))
    assert.ok(conflictPath, 'Should create a .conflict*.md copy preserving remote content')
    assert.equal(devA.memoryNotes.get(conflictPath!)!.content, 'Device B edit\n')
    assert.deepEqual(devA.dreamedSessions, { s1: 2500, s2: 1200, s3: 4000 })

    // 从明文切换到 E2EE 后（新加密 manifest 尚无 memory 记录），原有记忆仍完整重加密上传而不被误判为远端已删除
    const { dek, vaultKey } = await createVaultKey('mem-e2ee-pass', FAST_KDF)
    await migrateRemoteVault({
      backend,
      target: { vaultKey, dek },
      getSourceDek: () => null,
      deviceId: 'dev-a',
    })
    devA.config.e2eeEnabled = true
    devA.secrets.vaultDekBase64 = bytesToBase64(dek)
    devA.secrets.vaultId = vaultKey.vaultId
    const resEnc = await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.equal(resEnc.status, 'synced')
    const encMemKeys = [...backend.objects.keys()].filter(
      (k) => k.includes('/memory/') && k.endsWith('.enc')
    )
    assert.equal(encMemKeys.length, devA.memoryNotes.size)
  })

  it('skips oversized attachments (> maxFileBytes) and downloads older attachments on demand', async () => {
    const backend = new MemoryMockBackend('github', 1024) // 故意设 1KB 上限以测跳过
    const devA = new DeviceHarness('dev-a', backend, { backend: 'github' })
    const devB = new DeviceHarness('dev-b', backend, { backend: 'github' })

    devA.files.set('small-file', new Blob([new Uint8Array(100)], { type: 'text/plain' }))
    devA.files.set(
      'huge-file',
      new Blob([new Uint8Array(2048)], { type: 'application/octet-stream' })
    )

    // 建 6 个会话，让 small-file 所在会话排在最旧（第 6 个，不在最近 5 个后台下载列表）
    for (let i = 1; i <= 6; i += 1) {
      const sid = `s-${i}`
      const isOldest = i === 1
      devA.sessions.set(sid, {
        id: sid,
        title: sid,
        createdAt: i * 1000,
        updatedAt: i * 1000,
        rootMessageId: 'u',
        messages: [
          makeUserMsg(
            'u',
            'msg',
            i * 1000,
            null,
            isOldest
              ? [
                  { id: 'small-file', name: 'small.txt', isImage: false, mimeType: 'text/plain' },
                  {
                    id: 'huge-file',
                    name: 'huge.bin',
                    isImage: false,
                    mimeType: 'application/octet-stream',
                  },
                ]
              : []
          ),
        ],
      })
    }

    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    assert.equal(hasObjectWithSuffix(backend, 'files/small-file.bin'), true)
    assert.equal(hasObjectWithSuffix(backend, 'files/huge-file.bin'), false)

    // 设备 B 同步：因 s-1 不是最近 5 个，不会在后台自动下载 small-file
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })
    assert.equal(devB.files.has('small-file'), false)

    // 按需懒加载
    const ok = await downloadRemoteAttachment('small-file', devB.deps())
    assert.equal(ok, true)
    assert.equal(devB.files.has('small-file'), true)
  })

  it('migrates legacy memory-config-v1 GitHub sync once idempotently and preserves flat root without writing manifest.json', async () => {
    localStorage.setItem(
      MEMORY_CONFIG_STORAGE_KEY,
      JSON.stringify({
        enabled: true,
        syncMode: 'github',
        githubRepo: 'alice/my-memory-vault',
        githubBranch: 'notes',
        lastSyncedAt: null,
        lastSyncCommitSha: null,
        lastSyncStatus: 'idle',
      })
    )
    localStorage.setItem(MEMORY_SECRET_STORAGE_KEY, 'ghp_legacy_secret_pat')

    const migratedFirst = migrateLegacyMemoryGithubSync()
    assert.equal(migratedFirst, true)

    // 幂等性：再次执行返回 false 且不覆盖
    const migratedSecond = migrateLegacyMemoryGithubSync()
    assert.equal(migratedSecond, false)

    const migratedConfig = JSON.parse(
      localStorage.getItem(CLOUD_SYNC_CONFIG_KEY)!
    ) as CloudSyncConfig
    assert.equal(migratedConfig.enabled, true)
    assert.equal(migratedConfig.autoSync, false)
    assert.equal(migratedConfig.backend, 'github')
    assert.equal(migratedConfig.github.repo, 'alice/my-memory-vault')
    assert.equal(migratedConfig.github.branch, 'notes')
    assert.equal(migratedConfig.syncChats, false)
    assert.equal(migratedConfig.syncSettings, false)
    assert.equal(migratedConfig.syncMemory, true)
    assert.equal(migratedConfig.legacyMemoryRoot, true)
    assert.equal(migratedConfig.migratedFromMemorySync, true)

    const secrets = JSON.parse(localStorage.getItem(SYNC_SECRETS_STORAGE_KEY)!) as SyncSecrets
    assert.equal(secrets.githubToken, 'ghp_legacy_secret_pat')
    assert.equal(localStorage.getItem(MEMORY_SECRET_STORAGE_KEY), null)

    const updatedOldMemCfg = JSON.parse(localStorage.getItem(MEMORY_CONFIG_STORAGE_KEY)!) as {
      syncMode: string
    }
    assert.equal(updatedOldMemCfg.syncMode, 'local')

    // 使用迁移后的配置运行同步：应走 legacyMemoryRoot 扁平根目录且绝不写入 manifest.json
    const committedPaths: string[] = []
    let nextBlobId = 1
    let headCommit = 'commit-init'
    const blobs = new Map<string, string>()
    const treeEntries = new Map<string, string>()

    const legacyTransport = async (opts: { url: string; method: string; body?: string }) => {
      const path = new URL(opts.url).pathname.replace(/^\/repos\/alice\/my-memory-vault/, '')
      const body = opts.body ? (JSON.parse(opts.body) as Record<string, unknown>) : {}
      const jsonResp = (data: unknown, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        url: opts.url,
        headers: {},
        text: JSON.stringify(data),
      })
      if (opts.method === 'GET' && path === '/branches/notes') {
        return jsonResp({ commit: { sha: headCommit } })
      }
      if (opts.method === 'GET' && path.startsWith('/git/trees/')) {
        return jsonResp({
          tree: [...treeEntries.entries()].map(([p, sha]) => ({ path: p, type: 'blob', sha })),
        })
      }
      if (opts.method === 'POST' && path === '/git/blobs') {
        const sha = `blob-${nextBlobId++}`
        blobs.set(sha, String(body.content))
        return jsonResp({ sha }, 201)
      }
      if (opts.method === 'POST' && path === '/git/trees') {
        const items = (body.tree as Array<{ path: string; sha: string | null }>) ?? []
        for (const item of items) {
          if (item.sha) {
            committedPaths.push(item.path)
            treeEntries.set(item.path, item.sha)
          }
        }
        return jsonResp({ sha: `tree-${nextBlobId++}` }, 201)
      }
      if (opts.method === 'POST' && path === '/git/commits') {
        return jsonResp({ sha: `commit-${nextBlobId++}` }, 201)
      }
      if (opts.method === 'PATCH' && path === '/git/refs/heads/notes') {
        headCommit = String(body.sha)
        return jsonResp({ object: { sha: headCommit } })
      }
      return jsonResp({}, 404)
    }

    const legacyDev = new DeviceHarness(
      'dev-legacy',
      new MemoryMockBackend('github'),
      migratedConfig
    )
    legacyDev.secrets = secrets
    legacyDev.memoryNotes.set('MEMORY.md', {
      path: 'MEMORY.md',
      content: '# Migrated Flat Note',
      updatedAt: Date.now(),
    })
    const legacyDeps = legacyDev.deps()
    legacyDeps.transport = legacyTransport
    const legacyRes = await runCloudSync({ deps: legacyDeps, waitForAttachments: true })
    assert.equal(legacyRes.status, 'synced')
    assert.deepEqual(committedPaths, ['MEMORY.md'])
    assert.equal(committedPaths.includes('manifest.json'), false)
  })

  it('(a) nonbatch CAS: concurrent stale delete may not remove the newer referenced object, fresh device restores newer branch', async () => {
    const backend = new MemoryMockBackend('s3') // 非批量路径，真实执行 ifMatch/ifNoneMatch
    const devA = new DeviceHarness('dev-a', backend)
    const devB = new DeviceHarness('dev-b', backend)

    const now = Date.now()
    devA.sessions.set('room', {
      id: 'room',
      title: 'room',
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
      rootMessageId: 'u1',
      messages: [makeUserMsg('u1', 'v1', now - 10_000, null)],
    })
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    await runCloudSync({ deps: devB.deps(), waitForAttachments: true })

    // 捕获 v1 头快照（字节 + etag）
    const staleHead = backend.objects.get('sync-head.json')!
    const staleBytes = Uint8Array.from(staleHead.bytes)
    const staleEtag = staleHead.etag

    // 设备 A 在删除发生前已写出更新的分支（v2 头 + 新对象键）
    const aSession = devA.sessions.get('room')!
    aSession.messages.push(makeUserMsg('u2', 'v2 续聊', now + 5000, 'u1'))
    aSession.updatedAt = now + 5000
    await runCloudSync({ deps: devA.deps(), waitForAttachments: true })
    const v2Head = readHeadManifest(backend)!
    const v2SessionKey = v2Head.manifest.sessions.room.objectKey as string
    assert.ok(v2SessionKey)
    assert.ok(backend.objects.has(v2SessionKey))

    // 设备 B 在不知道 v2 的情况下删除会话，并基于过期的 v1 头计划删除
    const deletedAt = now + 1000 // 早于 v2 的 updatedAt
    devB.deleteSessionLocally('room', deletedAt)
    let staleServed = false
    const wrapper: SyncBackend = {
      kind: 's3',
      maxFileBytes: backend.maxFileBytes,
      testConnection: () => backend.testConnection(),
      getObject: async (path, signal) => {
        if (path === 'sync-head.json' && !staleServed) {
          staleServed = true
          return { bytes: Uint8Array.from(staleBytes), etag: staleEtag }
        }
        return backend.getObject(path, signal)
      },
      putObject: (path, bytes, options, signal) => backend.putObject(path, bytes, options, signal),
      deleteObject: (path, signal) => backend.deleteObject(path, signal),
    }
    const devBDeps = devB.deps()
    devBDeps.createBackend = () => wrapper
    const resB = await runCloudSync({ deps: devBDeps, waitForAttachments: true })
    assert.equal(resB.status, 'synced')
    assert.equal(staleServed, true)

    // 过期删除失败重试后：v2 新对象必须仍然存在，v2 头仍是权威
    assert.ok(
      backend.objects.has(v2SessionKey),
      ' losing delete must not remove the new referenced object'
    )
    const headAfter = readHeadManifest(backend)!
    assert.equal(headAfter.manifest.sessions.room.objectKey, v2SessionKey)

    // 全新设备可以恢复更新的分支
    const devC = new DeviceHarness('dev-c', backend)
    await runCloudSync({ deps: devC.deps(), waitForAttachments: true })
    assert.ok(devC.sessions.has('room'))
    assert.equal(devC.sessions.get('room')!.messages.length, 2)
  })

  it('(b) vault migration round-trips bytes, never writes plaintext secrets, failure keeps old head authoritative, missing key writes nothing', async () => {
    const FAST = FAST_KDF
    const seedLegacyPlaintext = async (backend: MemoryMockBackend) => {
      const session: Session = {
        id: 'rs',
        title: 'remote-only',
        createdAt: 1000,
        updatedAt: 2000,
        rootMessageId: 'u1',
        messages: [
          makeUserMsg('u1', 'remote only chat', 1000, null, [
            { id: 'rf', name: 'a.bin', isImage: false, mimeType: 'application/octet-stream' },
          ]),
        ],
      }
      await backend.putObject('sessions/rs.json', utf8Bytes(JSON.stringify(session)))
      await backend.putObject('files/rf.bin', utf8Bytes('ATTACHMENT-BYTES'))
      await backend.putObject('memory/notes/a.md', utf8Bytes('# note content'))
      await backend.putObject(
        'settings.json',
        utf8Bytes(JSON.stringify(createDefaultSettingsPayload()))
      )
      const legacyManifest = {
        version: 1,
        deviceId: 'old-device',
        updatedAt: 2000,
        sessions: { rs: { updatedAt: 2000, contentHash: 'x', fileIds: ['rf'] } },
        sessionTombstones: {},
        files: { rf: { size: 16, mimeType: 'application/octet-stream', sha256: 'h' } },
        settings: { updatedAt: 1000, contentHash: 's', hasSecrets: false },
        memory: {
          updatedAt: 1000,
          enabled: true,
          notes: {
            'notes/a.md': { objectKey: 'memory/notes/a.md', contentHash: 'c', updatedAt: 1000 },
          },
          tombstones: {},
          dreamedSessions: { s1: 100 },
        },
      }
      await backend.putObject('manifest.json', utf8Bytes(JSON.stringify(legacyManifest)))
    }

    // ---------- 启用加密：字节级往返 ----------
    const backend = new MemoryMockBackend('s3')
    await seedLegacyPlaintext(backend)
    const { dek, vaultKey } = await createVaultKey('migration-pass', FAST)
    const mig = await migrateRemoteVault({
      backend,
      target: { vaultKey, dek },
      getSourceDek: () => null,
      deviceId: 'dev-mig',
    })
    assert.equal(mig.changed, true)
    assert.deepEqual(mig.cleanupFailures, [])
    // legacy 头与旧引用已退役
    assert.equal(backend.objects.has('manifest.json'), false)
    assert.equal(backend.objects.has('sessions/rs.json'), false)
    assert.equal(backend.objects.has('memory/notes/a.md'), false)

    const head = readHeadManifest(backend, dek)!
    assert.ok(head)
    const sKey = head.manifest.sessions.rs.objectKey as string
    const fKey = head.manifest.files.rf.objectKey as string
    const nKey = head.manifest.memory.notes['notes/a.md'].objectKey as string
    assert.ok(sKey.startsWith('objects/'))
    // 加密对象不含明文笔记名
    assert.equal(nKey.includes('notes/a.md'), false)
    // 字节级往返：解密后与原数据一致
    const sessionPlain = decryptObject(dek, sKey, backend.objects.get(sKey)!.bytes)
    assert.equal((JSON.parse(bytesToUtf8(sessionPlain)) as Session).id, 'rs')
    const filePlain = decryptObject(dek, fKey, backend.objects.get(fKey)!.bytes)
    assert.equal(bytesToUtf8(filePlain), 'ATTACHMENT-BYTES')
    const notePlain = decryptObject(dek, nKey, backend.objects.get(nKey)!.bytes)
    const noteEnvelope = JSON.parse(bytesToUtf8(notePlain)) as { content: string }
    assert.equal(noteEnvelope.content, '# note content')
    // 元数据保留
    assert.deepEqual(head.manifest.memory.dreamedSessions, { s1: 100 })

    // ---------- 在加密 vault 中放入 secrets，关闭加密后绝不出现明文凭据 ----------
    const secretsPayload = JSON.stringify({ officialApiKey: 'sk-disable-secret' })
    const secretsKey = `objects/11111111-2222-4333-8444-555555555555/secrets.enc`
    const { encryptObject } = await import('../src/elsewhere/sync/crypto.js')
    const { publishHead, encodeHead, readRemoteHead } =
      await import('../src/elsewhere/sync/remoteState.js')
    await backend.putObject(
      secretsKey,
      encryptObject(dek, secretsKey, utf8Bytes(secretsPayload), { compress: false })
    )
    const snap = await readRemoteHead(backend, {
      deviceId: 'dev-mig',
      resolveDek: () => dek,
    })
    const mangledManifest = structuredClone(head.manifest)
    mangledManifest.settings = {
      ...mangledManifest.settings,
      hasSecrets: true,
      secretsObjectKey: secretsKey,
    }
    await publishHead(backend, snap, encodeHead(mangledManifest, vaultKey, dek), [], [])

    const migOff = await migrateRemoteVault({
      backend,
      target: null,
      getSourceDek: () => dek,
      deviceId: 'dev-mig',
    })
    assert.equal(migOff.changed, true)
    const plainHead = readHeadManifest(backend)!
    assert.equal(plainHead.wire.vaultKey, null)
    // 明文往返
    const psKey = plainHead.manifest.sessions.rs.objectKey as string
    assert.equal((JSON.parse(bytesToUtf8(backend.objects.get(psKey)!.bytes)) as Session).id, 'rs')
    const pfKey = plainHead.manifest.files.rf.objectKey as string
    assert.equal(bytesToUtf8(backend.objects.get(pfKey)!.bytes), 'ATTACHMENT-BYTES')
    const pnKey = plainHead.manifest.memory.notes['notes/a.md'].objectKey as string
    assert.equal(bytesToUtf8(backend.objects.get(pnKey)!.bytes), '# note content')
    // 凭据绝不以明文落盘，且 secrets 引用被清除
    assert.equal(plainHead.manifest.settings.hasSecrets, false)
    assert.equal(plainHead.manifest.settings.secretsObjectKey, undefined)
    for (const [, obj] of backend.objects) {
      assert.equal(bytesToUtf8(obj.bytes).includes('sk-disable-secret'), false)
    }

    // ---------- 注入失败：staged PUT / CAS 失败时旧数据与旧头保持权威 ----------
    const backendFail = new MemoryMockBackend('s3')
    await seedLegacyPlaintext(backendFail)
    let failNextHeadPut = true
    const failWrapper: SyncBackend = {
      kind: 's3',
      maxFileBytes: backendFail.maxFileBytes,
      testConnection: () => backendFail.testConnection(),
      getObject: (p, s) => backendFail.getObject(p, s),
      putObject: async (p, b, o, s) => {
        if (p === 'sync-head.json' && failNextHeadPut) {
          failNextHeadPut = false
          throw new SyncConflictError('injected cas failure', 412)
        }
        return backendFail.putObject(p, b, o, s)
      },
      deleteObject: (p, s) => backendFail.deleteObject(p, s),
    }
    // CAS 冲突可重试成功；重试期间旧 manifest 始终可读
    const migRetry = await migrateRemoteVault({
      backend: failWrapper,
      target: { vaultKey, dek },
      getSourceDek: () => null,
      deviceId: 'dev-mig',
    })
    assert.equal(migRetry.changed, true)
    assert.equal(backendFail.objects.has('sync-head.json'), true)

    // 网络等结果不明失败：迁移抛错且旧头与旧引用完全保持权威
    const backendAmb = new MemoryMockBackend('s3')
    await seedLegacyPlaintext(backendAmb)
    const ambWrapper: SyncBackend = {
      kind: 's3',
      maxFileBytes: backendAmb.maxFileBytes,
      testConnection: () => backendAmb.testConnection(),
      getObject: (p, s) => backendAmb.getObject(p, s),
      putObject: async (p, b, o, s) => {
        if (p === 'sync-head.json') {
          throw new Error('injected network failure')
        }
        return backendAmb.putObject(p, b, o, s)
      },
      deleteObject: (p, s) => backendAmb.deleteObject(p, s),
    }
    await assert.rejects(
      migrateRemoteVault({
        backend: ambWrapper,
        target: { vaultKey, dek },
        getSourceDek: () => null,
        deviceId: 'dev-mig',
      }),
      /injected network failure/
    )
    assert.equal(backendAmb.objects.has('manifest.json'), true)
    assert.equal(backendAmb.objects.has('sessions/rs.json'), true)
    assert.equal(backendAmb.objects.has('sync-head.json'), false)

    // ---------- 缺密钥的加密客户端零写入 ----------
    const backendLocked = new MemoryMockBackend('s3')
    await seedLegacyPlaintext(backendLocked)
    await migrateRemoteVault({
      backend: backendLocked,
      target: { vaultKey, dek },
      getSourceDek: () => null,
      deviceId: 'dev-mig',
    })
    let writeCount = 0
    const countingWrapper: SyncBackend = {
      kind: 's3',
      maxFileBytes: backendLocked.maxFileBytes,
      testConnection: () => backendLocked.testConnection(),
      getObject: (p, s) => backendLocked.getObject(p, s),
      putObject: async (p, b, o, s) => {
        writeCount += 1
        return backendLocked.putObject(p, b, o, s)
      },
      deleteObject: async (p, s) => {
        writeCount += 1
        return backendLocked.deleteObject(p, s)
      },
    }
    await assert.rejects(
      migrateRemoteVault({
        backend: countingWrapper,
        target: null,
        getSourceDek: () => null,
        deviceId: 'dev-mig',
      }),
      /解锁/
    )
    assert.equal(writeCount, 0)
  })
})
