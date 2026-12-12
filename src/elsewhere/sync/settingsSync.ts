import { hydrateSyncedBuiltinTools, useBuiltinToolsConfig } from '../python/config.js'
import { hydrateSyncedMcpServers, useMcpServers } from '../mcp/config.js'
import type { McpServerAuth, McpServerConfig } from '../mcp/types.js'
import { hydrateSyncedModels, useModelProviders } from '../models/config.js'
import type { ModelProviderConfig } from '../models/types.js'
import { hydrateSyncedPrefs, useElsewherePrefs } from '../preferences.js'
import { hydrateSyncedPrompts, useSystemPrompts } from '../prompts/config.js'
import type { SystemPromptPreset } from '../prompts/types.js'
import { hydrateSyncedSearch, useSearchToolsConfig } from '../search/config.js'
import type { SearchEngineKeyId } from '../tools/types.js'
import { hydrateSyncedVoice, useVoiceConfig } from '../voice/config.js'
import { hydrateSyncedSettings, useSettings } from '../../services/settings.js'
import {
  pruneOldTombstones,
  readCredentialUpdatedAt,
  readSettingsMeta,
  withSyncSuppressed,
  writeCredentialUpdatedAt,
  writeSettingsMeta,
} from './events.js'
import type {
  McpServerWithoutAuth,
  SecretsSyncPayload,
  SettingsSyncPayload,
  StoredProviderWithoutKey,
} from './types.js'

const jsonClone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const cloneMcpAuth = (auth: McpServerAuth): McpServerAuth =>
  auth.type === 'headers'
    ? { type: 'headers', headers: auth.headers.map((h) => ({ ...h })) }
    : { ...auth }

const stripProviderApiKeys = (
  providers: readonly ModelProviderConfig[]
): StoredProviderWithoutKey[] =>
  providers.map((provider) => ({
    id: provider.id,
    name: provider.name,
    ...(provider.builtin ? { builtin: provider.builtin } : {}),
    format: provider.format,
    baseUrl: provider.baseUrl,
    enabled: provider.enabled,
    models: provider.models.map((model) => ({ ...model })),
  }))

const stripMcpAuth = (servers: readonly McpServerConfig[]): McpServerWithoutAuth[] =>
  servers.map((server) => ({
    id: server.id,
    name: server.name,
    url: server.url,
    enabled: server.enabled,
    autoApprove: server.autoApprove,
    disabledTools: [...server.disabledTools],
    cachedTools: server.cachedTools.map((tool) => ({ ...tool })),
    ...(server.lastConnectedAt !== undefined ? { lastConnectedAt: server.lastConnectedAt } : {}),
    authType: server.auth.type,
  }))

const sortRecord = <T>(rec: Record<string, T>): Record<string, T> =>
  Object.fromEntries(
    Object.keys(rec)
      .sort()
      .map((k) => [k, rec[k]])
  )

const sortSearchApiKeys = (
  rec: SecretsSyncPayload['searchApiKeys']
): SecretsSyncPayload['searchApiKeys'] =>
  sortRecord(rec as Record<string, string>) as SecretsSyncPayload['searchApiKeys']

export const collectLocalSettingsSnapshot = (now = Date.now()): SettingsSyncPayload => {
  const settings = useSettings.getState()
  const models = useModelProviders.getState()
  const prompts = useSystemPrompts.getState()
  const voice = useVoiceConfig.getState()
  const search = useSearchToolsConfig.getState()
  const mcp = useMcpServers.getState()
  const tools = useBuiltinToolsConfig.getState()
  const prefs = useElsewherePrefs.getState()
  const meta = readSettingsMeta()
  const safeChatConfig = {
    model: settings.chatConfig.model,
    endpoint: settings.chatConfig.endpoint,
    format: settings.chatConfig.format,
  }

  const domainUpdatedAt = { ...meta.domainUpdatedAt }
  // updatedAt 只反映真实编辑时间，避免每次读取都引发头部变更
  const maxUpdated = Math.max(
    0,
    ...Object.values(domainUpdatedAt),
    ...prompts.presets.map((p) => p.updatedAt)
  )

  return {
    version: 1,
    updatedAt: maxUpdated,
    domainUpdatedAt,
    tombstones: {
      providers: pruneOldTombstones(meta.tombstones.providers, now),
      presets: pruneOldTombstones(meta.tombstones.presets, now),
      mcpServers: pruneOldTombstones(meta.tombstones.mcpServers, now),
    },
    models: {
      providers: stripProviderApiKeys(models.providers),
      activeModel: { ...models.activeModel },
    },
    prompts: {
      defaultPresetId: prompts.defaultPresetId,
      presets: prompts.presets.map((preset) => ({ ...preset })),
    },
    voice: {
      config: jsonClone(voice.config),
      ttsVoice: settings.ttsVoice,
      autoRead: settings.autoRead,
    },
    search: {
      engine: search.engine,
      searxngUrl: search.searxngUrl,
      webFetchMode: search.webFetchMode,
      useExternalOnOfficial: search.useExternalOnOfficial,
    },
    mcp: {
      servers: stripMcpAuth(mcp.servers),
    },
    tools: {
      pythonEnabled: tools.pythonEnabled,
      historySearchEnabled: tools.historySearchEnabled,
    },
    prefs: {
      showUsageInChat: prefs.showUsageInChat,
      titleModel: prefs.titleModel,
      sliceLongImage: prefs.sliceLongImage,
      customPdfMode: prefs.customPdfMode,
      foldThinking: settings.foldThinking,
      accountProfile: { ...settings.accountProfile },
      chatConfig: safeChatConfig,
    },
  }
}

export const collectLocalSecretsSnapshot = (now = Date.now()): SecretsSyncPayload => {
  void now // 读取不产生编辑时间戳；保留参数兼容既有调用
  const settings = useSettings.getState()
  const models = useModelProviders.getState()
  const voice = useVoiceConfig.getState()
  const search = useSearchToolsConfig.getState()
  const mcp = useMcpServers.getState()
  const credentialUpdatedAt = readCredentialUpdatedAt()

  const providerApiKeys: Record<string, string> = {}
  const providerIds = new Set(models.providers.filter((p) => !p.builtin).map((p) => p.id))
  for (const provider of models.providers) {
    if (provider.builtin) {
      continue
    }
    const value = provider.apiKey.trim()
    // 有元数据的 id 输出显式清除（空串），无元数据只收集非空值
    if (value || credentialUpdatedAt[`provider:${provider.id}`] !== undefined) {
      providerApiKeys[provider.id] = value
    }
  }
  for (const key of Object.keys(credentialUpdatedAt)) {
    if (key.startsWith('provider:')) {
      const id = key.slice('provider:'.length)
      if (!providerIds.has(id)) {
        providerApiKeys[id] = ''
      }
    }
  }

  const searchApiKeys: Partial<Record<SearchEngineKeyId, string>> = {}
  for (const [id, value] of Object.entries(search.apiKeys)) {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (trimmed || credentialUpdatedAt[`search:${id}`] !== undefined) {
      searchApiKeys[id as SearchEngineKeyId] = trimmed
    }
  }
  for (const key of Object.keys(credentialUpdatedAt)) {
    if (key.startsWith('search:')) {
      const id = key.slice('search:'.length) as SearchEngineKeyId
      if (searchApiKeys[id] === undefined) {
        searchApiKeys[id] = ''
      }
    }
  }

  const mcpAuthSecrets: Record<string, McpServerAuth> = {}
  const serverIds = new Set(mcp.servers.map((server) => server.id))
  for (const server of mcp.servers) {
    if (server.auth.type !== 'none' || credentialUpdatedAt[`mcp:${server.id}`] !== undefined) {
      mcpAuthSecrets[server.id] = cloneMcpAuth(server.auth)
    }
  }
  for (const key of Object.keys(credentialUpdatedAt)) {
    if (key.startsWith('mcp:')) {
      const id = key.slice('mcp:'.length)
      if (!serverIds.has(id)) {
        mcpAuthSecrets[id] = { type: 'none' }
      }
    }
  }

  return {
    version: 1,
    updatedAt: Math.max(0, ...Object.values(credentialUpdatedAt)),
    credentialUpdatedAt: sortRecord(credentialUpdatedAt),
    officialApiKey: settings.apiKey?.trim() ?? '',
    providerApiKeys: sortRecord(providerApiKeys),
    voiceSecrets: {
      ttsApiKey: voice.secrets.ttsApiKey.trim(),
      asrApiKey: voice.secrets.asrApiKey.trim(),
    },
    searchApiKeys: sortSearchApiKeys(searchApiKeys),
    mcpAuthSecrets: sortRecord(mcpAuthSecrets),
  }
}

const mergeTombstoneMaps = (
  a: Record<string, number>,
  b: Record<string, number>,
  now: number
): Record<string, number> => {
  const merged: Record<string, number> = { ...a }
  for (const [id, ts] of Object.entries(b)) {
    merged[id] = Math.max(merged[id] ?? 0, ts)
  }
  return pruneOldTombstones(merged, now)
}

const mergeByIdWithTombstones = <T extends { id: string }>({
  localItems,
  remoteItems,
  localTs,
  remoteTs,
  tombstones,
  itemUpdatedAt,
}: {
  localItems: readonly T[]
  remoteItems: readonly T[]
  localTs: number
  remoteTs: number
  tombstones: Record<string, number>
  itemUpdatedAt?: (item: T) => number
}): T[] => {
  const localMap = new Map(localItems.map((item) => [item.id, item]))
  const remoteMap = new Map(remoteItems.map((item) => [item.id, item]))
  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()])
  const result: T[] = []

  for (const id of allIds) {
    const loc = localMap.get(id)
    const rem = remoteMap.get(id)
    const deletedAt = tombstones[id] ?? 0
    if (loc && rem) {
      const locItemTs = itemUpdatedAt ? itemUpdatedAt(loc) : localTs
      const remItemTs = itemUpdatedAt ? itemUpdatedAt(rem) : remoteTs
      result.push(remItemTs > locItemTs ? rem : loc)
    } else if (loc) {
      const locItemTs = itemUpdatedAt ? itemUpdatedAt(loc) : localTs
      if (!deletedAt || locItemTs > deletedAt) {
        result.push(loc)
      }
    } else if (rem) {
      const remItemTs = itemUpdatedAt ? itemUpdatedAt(rem) : remoteTs
      if (!deletedAt || remItemTs > deletedAt) {
        result.push(rem)
      }
    }
  }
  return result
}

export const mergeSettingsSnapshots = (
  local: SettingsSyncPayload,
  remote: SettingsSyncPayload,
  now = Date.now()
): SettingsSyncPayload => {
  const tombstones = {
    providers: mergeTombstoneMaps(local.tombstones.providers, remote.tombstones.providers, now),
    presets: mergeTombstoneMaps(local.tombstones.presets, remote.tombstones.presets, now),
    mcpServers: mergeTombstoneMaps(local.tombstones.mcpServers, remote.tombstones.mcpServers, now),
  }

  const pickNewerDomain = <K extends keyof SettingsSyncPayload['domainUpdatedAt']>(
    key: K
  ): 'local' | 'remote' =>
    remote.domainUpdatedAt[key] > local.domainUpdatedAt[key] ? 'remote' : 'local'

  const modelsSide = pickNewerDomain('models')
  const promptsSide = pickNewerDomain('prompts')
  const voiceSide = pickNewerDomain('voice')
  const searchSide = pickNewerDomain('search')
  const toolsSide = pickNewerDomain('tools')
  const prefsSide = pickNewerDomain('prefs')

  const mergedProviders = mergeByIdWithTombstones({
    localItems: local.models.providers,
    remoteItems: remote.models.providers,
    localTs: local.domainUpdatedAt.models,
    remoteTs: remote.domainUpdatedAt.models,
    tombstones: tombstones.providers,
  })
  const mergedPresets = mergeByIdWithTombstones<SystemPromptPreset>({
    localItems: local.prompts.presets,
    remoteItems: remote.prompts.presets,
    localTs: local.domainUpdatedAt.prompts,
    remoteTs: remote.domainUpdatedAt.prompts,
    tombstones: tombstones.presets,
    itemUpdatedAt: (item) => item.updatedAt,
  })
  const mergedMcpServers = mergeByIdWithTombstones({
    localItems: local.mcp.servers,
    remoteItems: remote.mcp.servers,
    localTs: local.domainUpdatedAt.mcp,
    remoteTs: remote.domainUpdatedAt.mcp,
    tombstones: tombstones.mcpServers,
  })

  return {
    version: 1,
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
    domainUpdatedAt: {
      models: Math.max(local.domainUpdatedAt.models, remote.domainUpdatedAt.models),
      prompts: Math.max(local.domainUpdatedAt.prompts, remote.domainUpdatedAt.prompts),
      voice: Math.max(local.domainUpdatedAt.voice, remote.domainUpdatedAt.voice),
      search: Math.max(local.domainUpdatedAt.search, remote.domainUpdatedAt.search),
      mcp: Math.max(local.domainUpdatedAt.mcp, remote.domainUpdatedAt.mcp),
      tools: Math.max(local.domainUpdatedAt.tools, remote.domainUpdatedAt.tools),
      prefs: Math.max(local.domainUpdatedAt.prefs, remote.domainUpdatedAt.prefs),
    },
    tombstones,
    models: {
      providers: mergedProviders,
      activeModel: modelsSide === 'remote' ? remote.models.activeModel : local.models.activeModel,
    },
    prompts: {
      defaultPresetId:
        promptsSide === 'remote' ? remote.prompts.defaultPresetId : local.prompts.defaultPresetId,
      presets: mergedPresets,
    },
    voice: voiceSide === 'remote' ? remote.voice : local.voice,
    search: searchSide === 'remote' ? remote.search : local.search,
    mcp: {
      servers: mergedMcpServers,
    },
    tools: toolsSide === 'remote' ? remote.tools : local.tools,
    prefs: prefsSide === 'remote' ? remote.prefs : local.prefs,
  }
}

export const mergeSecretsSnapshots = (
  local: SecretsSyncPayload,
  remote: SecretsSyncPayload
): SecretsSyncPayload => {
  // 每个凭据键独立决策：有版本时间戳时按时间戳赢（显式空白可清除旧非空）；
  // 都无时间戳时退回遗留语义，非空优先，空白/缺失不覆盖非空
  const choose = <T>(
    key: string,
    l: T | undefined,
    r: T | undefined,
    hasValue: (v: T | undefined) => boolean
  ): T | undefined => {
    const lt = local.credentialUpdatedAt?.[key] ?? 0
    const rt = remote.credentialUpdatedAt?.[key] ?? 0
    if (lt || rt) {
      return rt >= lt ? r : l
    }
    return hasValue(r) ? r : l
  }

  const mergedMeta: Record<string, number> = {}
  for (const source of [local.credentialUpdatedAt, remote.credentialUpdatedAt]) {
    for (const [key, ts] of Object.entries(source ?? {})) {
      mergedMeta[key] = Math.max(mergedMeta[key] ?? 0, ts)
    }
  }
  const hasMeta = (key: string) =>
    (local.credentialUpdatedAt?.[key] ?? 0) > 0 || (remote.credentialUpdatedAt?.[key] ?? 0) > 0

  const hasText = (v: string | undefined) => Boolean(v && v.trim())
  const pickText = (
    key: string,
    l: string | undefined,
    r: string | undefined
  ): string | undefined => {
    const chosen = choose(key, l, r, hasText)
    if (chosen !== undefined) {
      return chosen.trim()
    }
    // 版本化胜者缺失时解析为清除哨兵
    return hasMeta(key) ? '' : undefined
  }

  const officialApiKey = pickText('official', local.officialApiKey, remote.officialApiKey) ?? ''

  const providerApiKeys: Record<string, string> = {}
  const providerIds = new Set([
    ...Object.keys(local.providerApiKeys),
    ...Object.keys(remote.providerApiKeys),
  ])
  for (const key of Object.keys(mergedMeta)) {
    if (key.startsWith('provider:')) {
      providerIds.add(key.slice('provider:'.length))
    }
  }
  for (const id of providerIds) {
    const value = pickText(`provider:${id}`, local.providerApiKeys[id], remote.providerApiKeys[id])
    if (value !== undefined && (value || hasMeta(`provider:${id}`))) {
      providerApiKeys[id] = value
    }
  }

  const searchApiKeys: Partial<Record<SearchEngineKeyId, string>> = {}
  const searchIds = new Set<string>([
    ...Object.keys(local.searchApiKeys),
    ...Object.keys(remote.searchApiKeys),
  ])
  for (const key of Object.keys(mergedMeta)) {
    if (key.startsWith('search:')) {
      searchIds.add(key.slice('search:'.length))
    }
  }
  for (const id of searchIds) {
    const key = `search:${id}`
    const value = pickText(
      key,
      local.searchApiKeys[id as SearchEngineKeyId],
      remote.searchApiKeys[id as SearchEngineKeyId]
    )
    if (value !== undefined && (value || hasMeta(key))) {
      searchApiKeys[id as SearchEngineKeyId] = value
    }
  }

  const hasAuth = (v: McpServerAuth | undefined) => v !== undefined && v.type !== 'none'
  const mcpAuthSecrets: Record<string, McpServerAuth> = {}
  const mcpIds = new Set([
    ...Object.keys(local.mcpAuthSecrets),
    ...Object.keys(remote.mcpAuthSecrets),
  ])
  for (const key of Object.keys(mergedMeta)) {
    if (key.startsWith('mcp:')) {
      mcpIds.add(key.slice('mcp:'.length))
    }
  }
  for (const id of mcpIds) {
    const key = `mcp:${id}`
    const chosen = choose(key, local.mcpAuthSecrets[id], remote.mcpAuthSecrets[id], hasAuth)
    if (chosen !== undefined) {
      mcpAuthSecrets[id] = chosen
    } else if (hasMeta(key)) {
      mcpAuthSecrets[id] = { type: 'none' }
    }
  }

  const ttsApiKey =
    pickText('tts', local.voiceSecrets.ttsApiKey, remote.voiceSecrets.ttsApiKey) ?? ''
  const asrApiKey =
    pickText('asr', local.voiceSecrets.asrApiKey, remote.voiceSecrets.asrApiKey) ?? ''

  return {
    version: 1,
    updatedAt: Math.max(0, ...Object.values(mergedMeta)),
    credentialUpdatedAt: sortRecord(mergedMeta),
    officialApiKey,
    providerApiKeys: sortRecord(providerApiKeys),
    voiceSecrets: { ttsApiKey, asrApiKey },
    searchApiKeys: sortSearchApiKeys(searchApiKeys),
    mcpAuthSecrets: sortRecord(mcpAuthSecrets),
  }
}

export const applyMergedSettings = (merged: SettingsSyncPayload, secrets?: SecretsSyncPayload) => {
  // 网络 I/O 期间的本地凭据变更不被覆盖：写入前重新采集本地快照再合并
  const credentials = secrets
    ? mergeSecretsSnapshots(collectLocalSecretsSnapshot(), secrets)
    : undefined
  withSyncSuppressed(() => {
    if (credentials) {
      writeCredentialUpdatedAt(credentials.credentialUpdatedAt ?? {})
    }
    writeSettingsMeta({
      domainUpdatedAt: merged.domainUpdatedAt,
      tombstones: merged.tombstones,
    })

    const currentMcpAuth = new Map(
      useMcpServers.getState().servers.map((server) => [server.id, server.auth])
    )
    const mcpWithAuth: McpServerConfig[] = merged.mcp.servers.map((server) => ({
      id: server.id,
      name: server.name,
      url: server.url,
      enabled: server.enabled,
      autoApprove: server.autoApprove,
      disabledTools: server.disabledTools,
      cachedTools: server.cachedTools,
      ...(server.lastConnectedAt !== undefined ? { lastConnectedAt: server.lastConnectedAt } : {}),
      auth: credentials?.mcpAuthSecrets[server.id] ??
        currentMcpAuth.get(server.id) ?? { type: 'none' },
    }))
    hydrateSyncedMcpServers(mcpWithAuth)

    hydrateSyncedModels(
      merged.models.providers,
      merged.models.activeModel,
      credentials?.providerApiKeys
    )
    hydrateSyncedPrompts(merged.prompts.defaultPresetId, merged.prompts.presets)
    hydrateSyncedVoice(merged.voice.config, credentials?.voiceSecrets)
    hydrateSyncedSearch(merged.search, credentials?.searchApiKeys)
    hydrateSyncedBuiltinTools(merged.tools)
    hydrateSyncedPrefs({
      showUsageInChat: merged.prefs.showUsageInChat,
      titleModel: merged.prefs.titleModel,
      sliceLongImage: merged.prefs.sliceLongImage,
      customPdfMode: merged.prefs.customPdfMode,
    })

    const currentChatConfig = useSettings.getState().chatConfig
    hydrateSyncedSettings({
      ...(credentials ? { apiKey: credentials.officialApiKey || null } : {}),
      chatConfig: {
        ...merged.prefs.chatConfig,
        apiKey:
          credentials?.providerApiKeys[merged.models.activeModel.providerId] ??
          useModelProviders
            .getState()
            .providers.find((p) => p.id === merged.models.activeModel.providerId)?.apiKey ??
          currentChatConfig.apiKey,
      },
      accountProfile: merged.prefs.accountProfile,
      ttsVoice: merged.voice.ttsVoice,
      autoRead: merged.voice.autoRead,
      foldThinking: merged.prefs.foldThinking,
    })
  })
}
