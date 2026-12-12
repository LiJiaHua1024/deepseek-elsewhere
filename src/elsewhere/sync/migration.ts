import {
  MEMORY_CONFIG_STORAGE_KEY,
  getMemorySecret,
  setMemorySecret,
  updateMemoryConfig,
} from '../memory/store.js'
import {
  CLOUD_SYNC_CONFIG_KEY,
  loadCloudSyncConfig,
  persistCloudSyncConfig,
  reloadCloudSyncConfig,
  writeSyncSecrets,
} from './config.js'

const readLegacyMemoryConfig = (): {
  syncMode?: unknown
  githubRepo?: unknown
  githubBranch?: unknown
} | null => {
  try {
    if (typeof localStorage === 'undefined') {
      return null
    }
    const raw = localStorage.getItem(MEMORY_CONFIG_STORAGE_KEY)
    if (!raw) {
      return null
    }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    return parsed as { syncMode?: unknown; githubRepo?: unknown; githubBranch?: unknown }
  } catch {
    return null
  }
}

/**
 * 一次性将旧版「聊天记忆 GitHub 同步」配置与访问令牌无感迁移到统一云同步。
 * 若新配置已存在或旧配置未开启 GitHub 同步，幂等跳过。
 */
export const migrateLegacyMemoryGithubSync = (): boolean => {
  if (typeof localStorage === 'undefined') {
    return false
  }
  try {
    if (localStorage.getItem(CLOUD_SYNC_CONFIG_KEY) !== null) {
      return false
    }
  } catch {
    return false
  }

  const legacy = readLegacyMemoryConfig()
  if (!legacy || legacy.syncMode !== 'github') {
    return false
  }
  const repo = typeof legacy.githubRepo === 'string' ? legacy.githubRepo.trim() : ''
  if (!repo) {
    return false
  }
  const branch =
    typeof legacy.githubBranch === 'string' && legacy.githubBranch.trim()
      ? legacy.githubBranch.trim()
      : 'main'

  const oldToken = getMemorySecret().trim()
  if (oldToken) {
    const wrote = writeSyncSecrets({ githubToken: oldToken })
    if (wrote) {
      setMemorySecret('')
    }
  }

  const base = loadCloudSyncConfig()
  const migrated = {
    ...base,
    enabled: true,
    autoSync: false,
    backend: 'github' as const,
    github: { repo, branch },
    e2eeEnabled: false,
    syncChats: false,
    syncAttachments: false,
    syncSettings: false,
    syncMemory: true,
    legacyMemoryRoot: true,
    migratedFromMemorySync: true,
    migrationNoticeDismissed: false,
  }
  persistCloudSyncConfig(migrated)
  updateMemoryConfig({ syncMode: 'local' })
  reloadCloudSyncConfig()
  return true
}
