import type { SettingsDomainTimestamps, SettingsTombstones, SyncDomain } from './types.js'

const SESSION_TOMBSTONES_KEY = 'elsewhere:sync-session-tombstones-v1'
const PINNED_UPDATED_AT_KEY = 'elsewhere:sync-pinned-updated-v1'
const SETTINGS_META_KEY = 'elsewhere:sync-settings-meta-v1'

export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

let suppressDepth = 0
const listeners = new Set<(domain: SyncDomain) => void>()

export const isSyncSuppressed = () => suppressDepth > 0

export const withSyncSuppressed = <T>(fn: () => T): T => {
  suppressDepth += 1
  try {
    return fn()
  } finally {
    suppressDepth -= 1
  }
}

export const runWithSyncSuppressed = async <T>(fn: () => Promise<T>): Promise<T> => {
  suppressDepth += 1
  try {
    return await fn()
  } finally {
    suppressDepth -= 1
  }
}

export const emitSyncLocalChange = (domain: SyncDomain) => {
  if (suppressDepth > 0) {
    return
  }
  for (const listener of listeners) {
    listener(domain)
  }
}

export const onSyncLocalChange = (listener: (domain: SyncDomain) => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const readStorage = (key: string): string | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
  } catch {
    return null
  }
}

const writeStorage = (key: string, value: string | null) => {
  try {
    if (typeof localStorage === 'undefined') {
      return
    }
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储受限时忽略
  }
}

export const pruneOldTombstones = (
  tombstones: Record<string, number>,
  now = Date.now()
): Record<string, number> => {
  const cutoff = now - TOMBSTONE_RETENTION_MS
  const result: Record<string, number> = {}
  for (const [key, deletedAt] of Object.entries(tombstones)) {
    if (typeof deletedAt === 'number' && Number.isFinite(deletedAt) && deletedAt >= cutoff) {
      result[key] = deletedAt
    }
  }
  return result
}

const readTombstoneMap = (raw: string | null, prune = true): Record<string, number> => {
  if (!raw) {
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const result: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        result[k] = v
      }
    }
    return prune ? pruneOldTombstones(result) : result
  } catch {
    return {}
  }
}

const CREDENTIAL_META_KEY = 'elsewhere:sync-credentials-meta-v1'

// 凭据删除时间戳永不过期，保证清除操作能跨设备传播
export const readCredentialUpdatedAt = (): Record<string, number> =>
  readTombstoneMap(readStorage(CREDENTIAL_META_KEY), false)

export const writeCredentialUpdatedAt = (meta: Record<string, number>) => {
  writeStorage(CREDENTIAL_META_KEY, JSON.stringify(meta))
}

export const touchCredential = (key: string) => {
  if (isSyncSuppressed()) {
    return
  }
  const current = readCredentialUpdatedAt()
  current[key] = Math.max(Date.now(), (current[key] ?? 0) + 1)
  writeCredentialUpdatedAt(current)
}

export const readLocalSessionTombstones = (): Record<string, number> =>
  readTombstoneMap(readStorage(SESSION_TOMBSTONES_KEY))

export const recordLocalSessionTombstone = (sessionId: string, deletedAt = Date.now()) => {
  if (suppressDepth > 0 || !sessionId) {
    return
  }
  const current = readLocalSessionTombstones()
  current[sessionId] = deletedAt
  writeStorage(SESSION_TOMBSTONES_KEY, JSON.stringify(current))
}

export const clearLocalSessionTombstones = (sessionIds: readonly string[]) => {
  if (sessionIds.length === 0) {
    return
  }
  const removeSet = new Set(sessionIds)
  const current = readLocalSessionTombstones()
  const next = Object.fromEntries(Object.entries(current).filter(([id]) => !removeSet.has(id)))
  if (Object.keys(next).length !== Object.keys(current).length) {
    writeStorage(SESSION_TOMBSTONES_KEY, Object.keys(next).length > 0 ? JSON.stringify(next) : null)
  }
}

export const readPinnedUpdatedAt = (): number => {
  const raw = readStorage(PINNED_UPDATED_AT_KEY)
  const num = raw ? Number(raw) : 0
  return Number.isFinite(num) && num > 0 ? num : 0
}

export const setPinnedUpdatedAt = (updatedAt: number) => {
  writeStorage(PINNED_UPDATED_AT_KEY, String(updatedAt))
}

export const touchPinnedUpdatedAt = (updatedAt = Date.now()) => {
  if (suppressDepth > 0) {
    return
  }
  // 严格递增，避免显式取消置顶继承相同或更早的时间戳
  setPinnedUpdatedAt(Math.max(updatedAt, readPinnedUpdatedAt() + 1))
}

export type SettingsSyncMeta = {
  domainUpdatedAt: SettingsDomainTimestamps
  tombstones: SettingsTombstones
}

const DEFAULT_SETTINGS_META = (): SettingsSyncMeta => ({
  domainUpdatedAt: {
    models: 0,
    prompts: 0,
    voice: 0,
    search: 0,
    mcp: 0,
    tools: 0,
    prefs: 0,
  },
  tombstones: {
    providers: {},
    presets: {},
    mcpServers: {},
  },
})

export const readSettingsMeta = (): SettingsSyncMeta => {
  const fallback = DEFAULT_SETTINGS_META()
  const raw = readStorage(SETTINGS_META_KEY)
  if (!raw) {
    return fallback
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SettingsSyncMeta> | null
    if (!parsed || typeof parsed !== 'object') {
      return fallback
    }
    const domains = parsed.domainUpdatedAt
    const tombstones = parsed.tombstones
    return {
      domainUpdatedAt: {
        models: typeof domains?.models === 'number' ? domains.models : 0,
        prompts: typeof domains?.prompts === 'number' ? domains.prompts : 0,
        voice: typeof domains?.voice === 'number' ? domains.voice : 0,
        search: typeof domains?.search === 'number' ? domains.search : 0,
        mcp: typeof domains?.mcp === 'number' ? domains.mcp : 0,
        tools: typeof domains?.tools === 'number' ? domains.tools : 0,
        prefs: typeof domains?.prefs === 'number' ? domains.prefs : 0,
      },
      tombstones: {
        providers: readTombstoneMap(
          tombstones?.providers ? JSON.stringify(tombstones.providers) : null
        ),
        presets: readTombstoneMap(tombstones?.presets ? JSON.stringify(tombstones.presets) : null),
        mcpServers: readTombstoneMap(
          tombstones?.mcpServers ? JSON.stringify(tombstones.mcpServers) : null
        ),
      },
    }
  } catch {
    return fallback
  }
}

export const writeSettingsMeta = (meta: SettingsSyncMeta) => {
  writeStorage(SETTINGS_META_KEY, JSON.stringify(meta))
}

export const touchSettingsDomain = (
  domain: keyof SettingsDomainTimestamps,
  updatedAt = Date.now()
) => {
  if (suppressDepth > 0) {
    return
  }
  const meta = readSettingsMeta()
  meta.domainUpdatedAt[domain] = updatedAt
  writeSettingsMeta(meta)
}

export const recordDeletedSettingItem = (
  kind: keyof SettingsTombstones,
  id: string,
  deletedAt = Date.now()
) => {
  if (suppressDepth > 0 || !id) {
    return
  }
  const meta = readSettingsMeta()
  meta.tombstones[kind][id] = deletedAt
  writeSettingsMeta(meta)
}
