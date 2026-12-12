import { create } from 'zustand'
import { android } from '../../app/android.js'
import type { TextPicker } from '../text.js'
import { base64ToBytes, bytesToBase64, createUuidV4 } from './crypto.js'
import type {
  CloudSyncConfig,
  CloudSyncSummary,
  S3Config,
  S3PresetId,
  SyncBackendKind,
  SyncRunPhase,
  SyncSecrets,
  VaultKeyDocument,
  WebdavConfig,
  WebdavPresetId,
} from './types.js'

export const CLOUD_SYNC_CONFIG_KEY = 'elsewhere:cloud-sync-config-v1'
export const SYNC_SECRETS_STORAGE_KEY = 'elsewhere:sync-secrets-v1'

export const S3_PRESETS: Record<
  S3PresetId,
  Pick<S3Config, 'preset' | 'region' | 'pathStyle' | 'prefix'>
> = {
  r2: { preset: 'r2', region: 'auto', pathStyle: true, prefix: 'elsewhere/' },
  oss: { preset: 'oss', region: 'oss-cn-hangzhou', pathStyle: false, prefix: 'elsewhere/' },
  custom: { preset: 'custom', region: 'us-east-1', pathStyle: true, prefix: 'elsewhere/' },
}

export const WEBDAV_PRESETS: Record<
  WebdavPresetId,
  Pick<WebdavConfig, 'preset' | 'url' | 'dir'>
> = {
  jianguoyun: {
    preset: 'jianguoyun',
    url: 'https://dav.jianguoyun.com/dav/',
    dir: '/Elsewhere',
  },
  nas: {
    preset: 'nas',
    url: 'https://',
    dir: '/Elsewhere',
  },
  custom: {
    preset: 'custom',
    url: 'https://',
    dir: '/Elsewhere',
  },
}

const createDefaultConfig = (deviceId = createUuidV4()): CloudSyncConfig => ({
  version: 1,
  deviceId,
  enabled: false,
  autoSync: true,
  backend: 's3',
  s3: {
    preset: 'r2',
    endpoint: '',
    bucket: '',
    region: S3_PRESETS.r2.region,
    accessKeyId: '',
    prefix: S3_PRESETS.r2.prefix,
    pathStyle: S3_PRESETS.r2.pathStyle,
  },
  webdav: {
    preset: 'jianguoyun',
    url: WEBDAV_PRESETS.jianguoyun.url,
    username: '',
    dir: WEBDAV_PRESETS.jianguoyun.dir,
  },
  github: {
    repo: '',
    branch: 'main',
  },
  e2eeEnabled: false,
  syncChats: true,
  syncAttachments: true,
  syncSettings: true,
  syncMemory: true,
  legacyMemoryRoot: false,
  migratedFromMemorySync: false,
  migrationNoticeDismissed: true,
})

const readStorage = (key: string): string | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
  } catch {
    return null
  }
}

const writeStorage = (key: string, value: string | null): boolean => {
  try {
    if (typeof localStorage === 'undefined') {
      return false
    }
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
    return true
  } catch {
    return false
  }
}

const normalizeBackend = (value: unknown): SyncBackendKind =>
  value === 'webdav' || value === 'github' ? value : 's3'

const normalizeS3Preset = (value: unknown): S3PresetId =>
  value === 'oss' || value === 'custom' ? value : 'r2'

const normalizeWebdavPreset = (value: unknown): WebdavPresetId =>
  value === 'nas' || value === 'custom' ? value : 'jianguoyun'

export const normalizeCloudSyncConfig = (raw: unknown): CloudSyncConfig => {
  const defaults = createDefaultConfig()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults
  }
  const obj = raw as Record<string, unknown>
  const s3Raw = obj.s3 && typeof obj.s3 === 'object' ? (obj.s3 as Record<string, unknown>) : {}
  const webdavRaw =
    obj.webdav && typeof obj.webdav === 'object' ? (obj.webdav as Record<string, unknown>) : {}
  const githubRaw =
    obj.github && typeof obj.github === 'object' ? (obj.github as Record<string, unknown>) : {}

  const s3Preset = normalizeS3Preset(s3Raw.preset)
  const webdavPreset = normalizeWebdavPreset(webdavRaw.preset)
  const syncChats = obj.syncChats !== false

  return {
    version: 1,
    deviceId: typeof obj.deviceId === 'string' && obj.deviceId.trim() ? obj.deviceId.trim() : defaults.deviceId,
    enabled: obj.enabled === true,
    autoSync: obj.autoSync !== false,
    backend: normalizeBackend(obj.backend),
    s3: {
      preset: s3Preset,
      endpoint: typeof s3Raw.endpoint === 'string' ? s3Raw.endpoint.trim() : '',
      bucket: typeof s3Raw.bucket === 'string' ? s3Raw.bucket.trim() : '',
      region:
        typeof s3Raw.region === 'string' && s3Raw.region.trim()
          ? s3Raw.region.trim()
          : S3_PRESETS[s3Preset].region,
      accessKeyId: typeof s3Raw.accessKeyId === 'string' ? s3Raw.accessKeyId.trim() : '',
      prefix:
        typeof s3Raw.prefix === 'string'
          ? s3Raw.prefix.trim()
          : S3_PRESETS[s3Preset].prefix,
      pathStyle:
        typeof s3Raw.pathStyle === 'boolean' ? s3Raw.pathStyle : S3_PRESETS[s3Preset].pathStyle,
    },
    webdav: {
      preset: webdavPreset,
      url:
        typeof webdavRaw.url === 'string'
          ? webdavRaw.url.trim()
          : WEBDAV_PRESETS[webdavPreset].url,
      username: typeof webdavRaw.username === 'string' ? webdavRaw.username.trim() : '',
      dir:
        typeof webdavRaw.dir === 'string' && webdavRaw.dir.trim()
          ? webdavRaw.dir.trim()
          : WEBDAV_PRESETS[webdavPreset].dir,
    },
    github: {
      repo: typeof githubRaw.repo === 'string' ? githubRaw.repo.trim() : '',
      branch:
        typeof githubRaw.branch === 'string' && githubRaw.branch.trim()
          ? githubRaw.branch.trim()
          : 'main',
    },
    e2eeEnabled: obj.e2eeEnabled === true,
    syncChats,
    syncAttachments: syncChats && obj.syncAttachments !== false,
    syncSettings: obj.syncSettings !== false,
    syncMemory: obj.syncMemory !== false,
    legacyMemoryRoot: obj.legacyMemoryRoot === true,
    migratedFromMemorySync: obj.migratedFromMemorySync === true,
    migrationNoticeDismissed: obj.migrationNoticeDismissed !== false,
  }
}

export const loadCloudSyncConfig = (): CloudSyncConfig => {
  const raw = readStorage(CLOUD_SYNC_CONFIG_KEY)
  if (!raw) {
    return createDefaultConfig()
  }
  try {
    return normalizeCloudSyncConfig(JSON.parse(raw))
  } catch {
    return createDefaultConfig()
  }
}

export const persistCloudSyncConfig = (config: CloudSyncConfig): boolean =>
  writeStorage(CLOUD_SYNC_CONFIG_KEY, JSON.stringify(config))

export const readSyncSecrets = (): SyncSecrets => {
  try {
    const raw = android?.readSyncSecrets
      ? android.readSyncSecrets()
      : readStorage(SYNC_SECRETS_STORAGE_KEY)
    if (!raw) {
      return {}
    }
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    return {
      ...(typeof parsed.s3SecretAccessKey === 'string' && parsed.s3SecretAccessKey
        ? { s3SecretAccessKey: parsed.s3SecretAccessKey }
        : {}),
      ...(typeof parsed.webdavPassword === 'string' && parsed.webdavPassword
        ? { webdavPassword: parsed.webdavPassword }
        : {}),
      ...(typeof parsed.githubToken === 'string' && parsed.githubToken
        ? { githubToken: parsed.githubToken }
        : {}),
      ...(typeof parsed.vaultDekBase64 === 'string' && parsed.vaultDekBase64
        ? { vaultDekBase64: parsed.vaultDekBase64 }
        : {}),
      ...(typeof parsed.vaultId === 'string' && parsed.vaultId
        ? { vaultId: parsed.vaultId }
        : {}),
      ...(typeof parsed.vaultKeyUpdatedAt === 'number' && Number.isFinite(parsed.vaultKeyUpdatedAt)
        ? { vaultKeyUpdatedAt: parsed.vaultKeyUpdatedAt }
        : {}),
    }
  } catch {
    return {}
  }
}

export const writeSyncSecrets = (patch: Partial<SyncSecrets>): boolean => {
  const current = readSyncSecrets()
  const merged: SyncSecrets = { ...current, ...patch }
  const clean: SyncSecrets = {}
  if (merged.s3SecretAccessKey?.trim()) {
    clean.s3SecretAccessKey = merged.s3SecretAccessKey.trim()
  }
  if (merged.webdavPassword) {
    clean.webdavPassword = merged.webdavPassword
  }
  if (merged.githubToken?.trim()) {
    clean.githubToken = merged.githubToken.trim()
  }
  if (merged.vaultDekBase64?.trim()) {
    clean.vaultDekBase64 = merged.vaultDekBase64.trim()
  }
  if (merged.vaultId?.trim()) {
    clean.vaultId = merged.vaultId.trim()
  }
  if (typeof merged.vaultKeyUpdatedAt === 'number' && Number.isFinite(merged.vaultKeyUpdatedAt)) {
    clean.vaultKeyUpdatedAt = merged.vaultKeyUpdatedAt
  }
  const serialized = Object.keys(clean).length > 0 ? JSON.stringify(clean) : null
  if (android?.writeSyncSecrets) {
    return android.writeSyncSecrets(serialized)
  }
  return writeStorage(SYNC_SECRETS_STORAGE_KEY, serialized)
}

export const getCachedVaultDek = (expectedVaultId?: string): Uint8Array | null => {
  const secrets = readSyncSecrets()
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

export const cacheUnlockedVaultDek = (dek: Uint8Array, vaultKey: VaultKeyDocument): boolean =>
  writeSyncSecrets({
    vaultDekBase64: bytesToBase64(dek),
    vaultId: vaultKey.vaultId,
    vaultKeyUpdatedAt: vaultKey.updatedAt,
  })

export const clearCachedVaultDek = (): boolean =>
  writeSyncSecrets({
    vaultDekBase64: undefined,
    vaultId: undefined,
    vaultKeyUpdatedAt: undefined,
  })

export type CloudSyncStoreState = {
  config: CloudSyncConfig
  syncing: boolean
  phase: SyncRunPhase
  needsUnlock: boolean
  remoteVaultKey: VaultKeyDocument | null
  lastSyncedAt: number | null
  lastError: string | null
  lastSummary: CloudSyncSummary | null
  remoteFileIds: Record<string, true>
}

export const useCloudSyncStore = create<CloudSyncStoreState>(() => ({
  config: loadCloudSyncConfig(),
  syncing: false,
  phase: 'idle',
  needsUnlock: false,
  remoteVaultKey: null,
  lastSyncedAt: null,
  lastError: null,
  lastSummary: null,
  remoteFileIds: {},
}))

export const reloadCloudSyncConfig = () => {
  useCloudSyncStore.setState({ config: loadCloudSyncConfig() })
}

export const updateCloudSyncConfig = (
  updater: Partial<CloudSyncConfig> | ((current: CloudSyncConfig) => CloudSyncConfig)
) => {
  const current = useCloudSyncStore.getState().config
  const draft = typeof updater === 'function' ? updater(current) : { ...current, ...updater }
  const next = normalizeCloudSyncConfig(draft)
  persistCloudSyncConfig(next)
  useCloudSyncStore.setState({ config: next })
  return next
}

export const dismissMigrationNotice = () => {
  updateCloudSyncConfig({ migrationNoticeDismissed: true })
}

export const isBackendConfigured = (
  config: CloudSyncConfig = useCloudSyncStore.getState().config,
  secrets: SyncSecrets = readSyncSecrets()
): boolean => {
  if (config.backend === 's3') {
    return Boolean(
      config.s3.endpoint.trim() &&
        config.s3.bucket.trim() &&
        config.s3.accessKeyId.trim() &&
        secrets.s3SecretAccessKey?.trim()
    )
  }
  if (config.backend === 'webdav') {
    return Boolean(
      config.webdav.url.trim() &&
        !/^https?:\/\/?$/i.test(config.webdav.url.trim()) &&
        config.webdav.username.trim() &&
        secrets.webdavPassword
    )
  }
  return Boolean(config.github.repo.trim() && secrets.githubToken?.trim())
}

export const getBackendDisplayName = (
  config: CloudSyncConfig,
  tx: TextPicker,
  configured?: boolean
): string => {
  const ready = configured ?? isBackendConfigured(config)
  if (!ready) {
    return tx('未配置', 'Not configured')
  }
  if (config.backend === 's3') {
    if (config.s3.preset === 'r2') {
      return 'Cloudflare R2'
    }
    if (config.s3.preset === 'oss') {
      return tx('阿里云 OSS', 'Alibaba OSS')
    }
    return tx('自定义 S3', 'Custom S3')
  }
  if (config.backend === 'webdav') {
    if (config.webdav.preset === 'jianguoyun') {
      return tx('坚果云 WebDAV', 'Jianguoyun WebDAV')
    }
    if (config.webdav.preset === 'nas') {
      return tx('NAS WebDAV', 'NAS WebDAV')
    }
    return 'WebDAV'
  }
  return tx('GitHub 仓库', 'GitHub repository')
}
