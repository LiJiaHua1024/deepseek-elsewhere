import type { ChatConfig } from '../../services/api/chatConfig.js'
import type { TtsVoice } from '../../services/api/speech.js'
import type { McpServerAuth, McpServerConfig } from '../mcp/types.js'
import type { ActiveModelRef, ModelProviderConfig } from '../models/types.js'
import type { SystemPromptPreset } from '../prompts/types.js'
import type { SearchEngineId, SearchEngineKeyId, WebFetchMode } from '../tools/types.js'
import type { VoiceConfig, VoiceSecrets } from '../voice/types.js'

export type SyncBackendKind = 's3' | 'webdav' | 'github'

export type S3PresetId = 'r2' | 'oss' | 'custom'

export type WebdavPresetId = 'jianguoyun' | 'nas' | 'custom'

export type S3Config = {
  preset: S3PresetId
  endpoint: string
  bucket: string
  region: string
  accessKeyId: string
  prefix: string
  pathStyle: boolean
}

export type WebdavConfig = {
  preset: WebdavPresetId
  url: string
  username: string
  dir: string
}

export type GithubSyncConfig = {
  repo: string
  branch: string
}

export type CloudSyncConfig = {
  version: 1
  deviceId: string
  enabled: boolean
  autoSync: boolean
  backend: SyncBackendKind
  s3: S3Config
  webdav: WebdavConfig
  github: GithubSyncConfig
  e2eeEnabled: boolean
  syncChats: boolean
  syncAttachments: boolean
  syncSettings: boolean
  syncMemory: boolean
  legacyMemoryRoot: boolean
  migratedFromMemorySync: boolean
  migrationNoticeDismissed: boolean
}

export type SyncSecrets = {
  s3SecretAccessKey?: string
  webdavPassword?: string
  githubToken?: string
  vaultDekBase64?: string
  vaultId?: string
  vaultKeyUpdatedAt?: number
}

export type Argon2KdfParams = {
  alg: 'argon2id'
  m: number
  t: number
  p: number
  salt: string
}

export type VaultKeyDocument = {
  version: 1
  vaultId: string
  kdf: Argon2KdfParams
  wrap: {
    alg: 'xchacha20-poly1305'
    nonce: string
    aad: string
    ciphertext: string
  }
  updatedAt: number
}

export type SyncManifest = {
  version: 1
  deviceId: string
  updatedAt: number
  sessions: Record<
    string,
    {
      updatedAt: number
      contentHash: string
      fileIds: string[]
      objectKey?: string
    }
  >
  sessionTombstones: Record<string, number>
  pinnedSessions?: {
    ids: string[]
    updatedAt: number
  }
  files: Record<
    string,
    {
      size: number
      mimeType: string
      sha256: string
      objectKey?: string
    }
  >
  settings?: {
    updatedAt: number
    contentHash: string
    hasSecrets: boolean
    objectKey?: string
    secretsObjectKey?: string
  }
  memory?: {
    updatedAt: number
    enabled: boolean
    notes: Record<
      string,
      {
        objectKey: string
        contentHash: string
        updatedAt: number
      }
    >
    tombstones: Record<string, number>
    dreamedSessions: Record<string, number>
  }
}

export type SyncObjectResult = {
  bytes: Uint8Array
  etag?: string
}

export interface SyncBackend {
  readonly kind: SyncBackendKind
  readonly maxFileBytes: number
  testConnection(signal?: AbortSignal): Promise<{ detail: string }>
  getObject(path: string, signal?: AbortSignal): Promise<SyncObjectResult | null>
  putObject(
    path: string,
    bytes: Uint8Array,
    options?: { contentType?: string; ifMatch?: string; ifNoneMatch?: '*' },
    signal?: AbortSignal
  ): Promise<{ etag?: string }>
  deleteObject(path: string, signal?: AbortSignal): Promise<void>
  commitBatch?(
    ops: {
      puts: { path: string; bytes: Uint8Array; contentType?: string }[]
      deletes: string[]
      expectedHead?: string | null
    },
    signal?: AbortSignal
  ): Promise<void>
}

export type SyncDomain = 'chats' | 'settings' | 'memory'

export type SyncRunPhase = 'idle' | 'syncing' | 'syncing_attachments' | 'needs_unlock' | 'error'

export type CloudSyncSummary = {
  syncedChats: number
  syncedNotes: number
  pulledChats: number
  pushedChats: number
  pulledNotes: number
  pushedNotes: number
  uploadedFiles: number
  downloadedFiles: number
  conflicts: string[]
}

export type StoredProviderWithoutKey = Omit<ModelProviderConfig, 'apiKey'>

export type McpServerWithoutAuth = Omit<McpServerConfig, 'auth'> & {
  authType: McpServerAuth['type']
}

export type SettingsDomainTimestamps = {
  models: number
  prompts: number
  voice: number
  search: number
  mcp: number
  tools: number
  prefs: number
}

export type SettingsTombstones = {
  providers: Record<string, number>
  presets: Record<string, number>
  mcpServers: Record<string, number>
}

export type SettingsSyncPayload = {
  version: 1
  updatedAt: number
  domainUpdatedAt: SettingsDomainTimestamps
  tombstones: SettingsTombstones
  models: {
    providers: StoredProviderWithoutKey[]
    activeModel: ActiveModelRef
  }
  prompts: {
    defaultPresetId: string | null
    presets: SystemPromptPreset[]
  }
  voice: {
    config: VoiceConfig
    ttsVoice: TtsVoice
    autoRead: boolean
  }
  search: {
    engine: SearchEngineId
    searxngUrl: string
    webFetchMode: WebFetchMode
    useExternalOnOfficial: boolean
  }
  mcp: {
    servers: McpServerWithoutAuth[]
  }
  tools: {
    pythonEnabled: boolean
    historySearchEnabled: boolean
  }
  prefs: {
    showUsageInChat: boolean
    titleModel: string
    sliceLongImage: boolean
    customPdfMode: 'auto' | 'local'
    foldThinking: boolean
    accountProfile: {
      username: string
      avatar: string | null
    }
    chatConfig: Omit<ChatConfig, 'apiKey'>
  }
}

export type SecretsSyncPayload = {
  version: 1
  updatedAt: number
  credentialUpdatedAt?: Record<string, number>
  officialApiKey: string
  providerApiKeys: Record<string, string>
  voiceSecrets: VoiceSecrets
  searchApiKeys: Partial<Record<SearchEngineKeyId, string>>
  mcpAuthSecrets: Record<string, McpServerAuth>
}
