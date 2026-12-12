import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { android, saveAndroidHistory } from '../../app/android.js'
import { openAndroidPage } from '../../app/openAndroidPage.js'
import {
  subscribeToAndroidBackPreview,
  useAndroidBackInterception,
} from '../../app/useAndroidBackInterception.js'
import { useTranslate, type LinkedMessage, type TranslationKey } from '../../i18n/index.js'
import { getSystemLocale, localeOptions, type LocalePreference } from '../../i18n/locale.js'
import { localeLabels } from '../../i18n/localeLabels.js'
import { CHAT_API_FORMATS, type ChatApiFormat } from '../../services/api/chatConfig.js'
import {
  BackupError,
  clearHistory,
  exportHistory,
  formatExportFailure,
  formatExportWarning,
  formatImportResult,
  importHistory,
  type ImportMode,
} from '../../services/chat/backup.js'
import { useChatStore } from '../../services/chat/store.js'
import { setInert } from '../../utils/inert.js'
import {
  setApiKey,
  setFoldThinking,
  setFontSize,
  setLocale,
  setThemePreference,
  useSettings,
  type ThemePreference,
} from '../../services/settings.js'
import {
  IconChevronRightOutline14,
  IconDataOutline16,
  IconDownloadOutline16,
  IconGlobeLanguageOutline14,
  IconLightOutline16,
  IconLinkOutline16,
  IconPlayMediaOutline16,
  IconRefreshOutline16,
} from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import { closeOverlaySider } from '../sider/mobileSiderState.js'
import { ApiKeyConfirm, ApiKeyField, useApiKeyEditor } from './ApiKeyField.js'
import { createSettingsPageMotion } from './androidSettingsMotion.js'
import { ProfileIcon } from './ProfileAvatar.js'
import { ProfileEditor } from './ProfileEditor.js'
import { closeSettings, useSettingsDialog } from './settingsDialogState.js'
import { BalanceCard } from '../../elsewhere/BalanceCard.js'
import {
  MemoryBackupView,
  MemoryDreamView,
  MemoryHomeView,
  MemoryNoteEditorView,
} from '../../elsewhere/memory/MemorySettingsViews.js'
import {
  getBackendDisplayName,
  isBackendConfigured,
  useCloudSyncStore,
} from '../../elsewhere/sync/config.js'
import {
  CloudSyncBackendView,
  CloudSyncEncryptionView,
  CloudSyncHomeView,
} from '../../elsewhere/sync/CloudSyncViews.js'
import { useModelProviders } from '../../elsewhere/models/config.js'
import {
  ModelManageView,
  ModelProviderAddView,
  ModelProviderDetailView,
  ModelProviderListView,
} from '../../elsewhere/models/ModelSettingsViews.js'
import { useSystemPrompts } from '../../elsewhere/prompts/config.js'
import {
  SystemPromptEditView,
  SystemPromptListView,
} from '../../elsewhere/prompts/PromptSettingsViews.js'
import {
  setWebFetchMode,
  useSearchToolsConfig,
} from '../../elsewhere/search/config.js'
import { SearchToolsSettings } from '../../elsewhere/search/SearchToolsSettings.js'
import { useMcpServers } from '../../elsewhere/mcp/config.js'
import {
  McpServerAddView,
  McpServerDetailView,
  McpServerListView,
} from '../../elsewhere/mcp/McpSettingsViews.js'
import {
  setBackgroundKeepAlive,
  setBackgroundNotify,
  setCustomPdfMode,
  setNotificationPermissionAsked,
  setShowUsageInChat,
  setSliceLongImage,
  useElsewherePrefs,
} from '../../elsewhere/preferences.js'
import { getAsrSummaryLabel, useVoiceConfig } from '../../elsewhere/voice/config.js'
import { useEdgeVoicesStore } from '../../elsewhere/voice/edgeVoices.js'
import { stopVoicePreview } from '../../elsewhere/voice/tts.js'
import {
  getTtsSummaryText,
  RefreshVoicesIcon,
  VoiceAsrView,
  VoicePickerView,
  VoiceTtsView,
} from '../../elsewhere/voice/VoiceSettingsViews.js'
import { SettingsSwitch } from '../../elsewhere/SettingsSwitch.js'
import { getTextPicker } from '../../elsewhere/text.js'
import styles from './AndroidSettings.module.css'

const appVersion = document.querySelector<HTMLMetaElement>(
  'meta[name="application-version"]'
)?.content
const policiesUrl = 'https://cdn.deepseek.com/policies'
const chinesePoliciesUrl = `${policiesUrl}/zh-CN`
const faqUrl = 'https://static.deepseek.com/faq/index.html'
const releasesUrl = 'https://github.com/LiJiaHua1024/deepseek-elsewhere/releases/latest'

const updateMessages = {
  current: 'updateCurrent',
  checkFailed: 'updateCheckFailed',
  downloadFailed: 'updateDownloadFailed',
  invalidApk: 'updateInvalidApk',
  apkMissing: 'updateApkMissing',
  permissionDenied: 'updatePermissionDenied',
  installerUnavailable: 'updateInstallerUnavailable',
} satisfies Record<string, TranslationKey>

type UpdateStatus = {
  phase: 'idle' | 'checking' | 'available' | 'downloading' | 'ready'
  version?: string
  progress?: number
  message?: keyof typeof updateMessages
}

type Page =
  | 'root'
  | 'account'
  | 'models'
  | 'modelProviderAdd'
  | 'modelProviderDetail'
  | 'modelManage'
  | 'prompts'
  | 'promptEdit'
  | 'memory'
  | 'memoryNote'
  | 'memoryDream'
  | 'memorySync'
  | 'cloudSync'
  | 'cloudSyncBackend'
  | 'cloudSyncEncryption'
  | 'data'
  | 'export'
  | 'font'
  | 'personalization'
  | 'background'
  | 'tools'
  | 'mcpList'
  | 'mcpAdd'
  | 'mcpDetail'
  | 'voiceTts'
  | 'voicePicker'
  | 'voiceAsr'
  | 'agreements'
type Popup = 'locale' | 'theme' | 'webFetch' | 'pdfMode' | 'logout' | 'delete' | 'import'

const parentPage: Record<Page, Page | null> = {
  root: null,
  account: 'root',
  models: 'root',
  modelProviderAdd: 'models',
  modelProviderDetail: 'models',
  modelManage: 'modelProviderDetail',
  prompts: 'root',
  promptEdit: 'prompts',
  memory: 'root',
  memoryNote: 'memory',
  memoryDream: 'memory',
  memorySync: 'memory',
  cloudSync: 'root',
  cloudSyncBackend: 'cloudSync',
  cloudSyncEncryption: 'cloudSync',
  data: 'root',
  export: 'data',
  font: 'root',
  personalization: 'root',
  background: 'root',
  tools: 'root',
  mcpList: 'tools',
  mcpAdd: 'mcpList',
  mcpDetail: 'mcpList',
  voiceTts: 'root',
  voicePicker: 'voiceTts',
  voiceAsr: 'root',
  agreements: 'root',
}

const ModelsIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="1.75" y="2.25" width="14.5" height="5.5" rx="1.8" />
    <rect x="1.75" y="10.25" width="14.5" height="5.5" rx="1.8" />
    <circle cx="4.75" cy="5" r="0.85" fill="currentColor" stroke="none" />
    <circle cx="4.75" cy="13" r="0.85" fill="currentColor" stroke="none" />
  </svg>
)

const PromptsIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="2.25" y="1.75" width="13.5" height="14.5" rx="2.2" />
    <path d="M5.25 6h7.5M5.25 9h7.5M5.25 12h4.75" />
  </svg>
)

const PersonalizationIcon = () => (
  <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
    <path
      fillRule="evenodd"
      d="M6.374 5.017 4.897 4.499c-.247-.086-.484.151-.398.398l.518 1.477c.349.992.174 2.093-.463 2.929l-.95 1.244c-.158.208-.006.508.256.502l1.564-.037c1.052-.024 2.045.481 2.643 1.346l.89 1.287c.149.216.481.163.556-.088l.448-1.499a3.32 3.32 0 0 1 2.097-2.097l1.499-.448c.251-.075.304-.407.088-.556l-1.287-.89a3.32 3.32 0 0 1-1.346-2.643l.037-1.564c.006-.262-.294-.414-.502-.256l-1.244.95a3.32 3.32 0 0 1-2.929.463Zm-1.573-2.207c-1.236-.433-2.424.755-1.991 1.991l.734 2.09a1.32 1.32 0 0 1-.232 1.465l-1.344 1.761c-.794 1.041-.031 2.539 1.279 2.508l2.214-.052c.526-.012 1.022.241 1.321.674l1.26 1.821c.745 1.078 2.405.815 2.781-.44l.635-2.122c.15-.504.544-.898 1.048-1.048l2.122-.635c1.255-.376 1.518-2.036.44-2.781l-1.821-1.26a1.32 1.32 0 0 1-.674-1.321l.052-2.214c.031-1.31-1.467-2.073-2.509-1.279l-1.76 1.344a1.32 1.32 0 0 1-1.465.232l-2.09-.734Z"
    />
    <path d="M12.387 13.729a.9.9 0 1 1 1.344-1.344l3.384 2.722a1.5 1.5 0 1 1-1.885 2.007l-2.72-3.385Z" />
  </svg>
)

const PolicyIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M4.4 2.75h6.8c.8 0 1.4.6 1.4 1.4v5.9" />
    <path d="M4.4 2.75c-.8 0-1.4.6-1.4 1.4v9.1c0 .8.6 1.4 1.4 1.4h2.9" />
    <path d="M6 5.8h5M6 8.5h3.3" />
    <path d="m10.1 13.3 3.65-3.65 1.55 1.55-3.65 3.65-2.05.5.5-2.05Z" />
  </svg>
)

const LogoutIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M8.2 3H5.6A1.6 1.6 0 0 0 4 4.6v8.8A1.6 1.6 0 0 0 5.6 15h2.6" />
    <path d="M10.7 5.7 14 9l-3.3 3.3M7.5 9H14" />
  </svg>
)


const ToolsIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M1.75 5.5h3.25M9.5 5.5h6.75" />
    <circle cx="7.25" cy="5.5" r="2.25" />
    <path d="M1.75 12.5h6.75M13 12.5h3.25" />
    <circle cx="10.75" cy="12.5" r="2.25" />
  </svg>
)

const BackgroundIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M15 12.75H3c1.05-1.15 1.5-2.55 1.5-4.6V7a4.5 4.5 0 0 1 9 0v1.15c0 2.05.45 3.45 1.5 4.6Z" />
    <path d="M7.15 15.1a2 2 0 0 0 3.7 0" />
  </svg>
)

const FontSizeIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M1.4 14.25 3.8 8.25l2.4 6M2.2 12.25h3.2" />
    <path d="M8.6 14.25 12.6 3.75l4 10.5M9.95 10.75h5.3" />
  </svg>
)

const MicIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="6.5" y="2.25" width="5" height="8.5" rx="2.5" />
    <path d="M3.75 8.75a5.25 5.25 0 0 0 10.5 0M9 14v2.25M6.5 16.25h5" />
  </svg>
)

const CloudSyncIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 18 18"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M5 13.75h8.25a2.75 2.75 0 0 0 .45-5.46 4.25 4.25 0 0 0-8.2-1.02A3.1 3.1 0 0 0 5 13.75Z" />
  </svg>
)

const Info = ({ glyph = 'i' }: { glyph?: string }) => <span className={styles.info}>{glyph}</span>

const Group = ({
  label,
  children,
  spaced,
}: {
  label?: string
  children: ReactNode
  spaced?: boolean
}) => (
  <section className={styles.group} data-spaced={spaced ? '' : undefined}>
    {label ? <h2>{label}</h2> : null}
    <div className={styles.card}>{children}</div>
  </section>
)

const Row = ({
  label,
  subtitle,
  icon,
  value,
  onClick,
  href,
  control,
  danger = false,
  disabled = false,
  arrow = Boolean(onClick || href),
}: {
  label: string
  subtitle?: string
  icon?: ReactNode
  value?: string
  onClick?: () => void
  href?: string
  control?: ReactNode
  danger?: boolean
  disabled?: boolean
  arrow?: boolean
}) => {
  const contents = (
    <>
      {icon ? <span className={styles.icon}>{icon}</span> : null}
      {subtitle ? (
        <span className={styles.rowText}>
          <span className={styles.rowLabel}>{label}</span>
          <span className={styles.rowSubtitle}>{subtitle}</span>
        </span>
      ) : (
        <span className={styles.rowLabel}>{label}</span>
      )}
      {value ? <span className={styles.value}>{value}</span> : null}
      {control}
      {arrow ? (
        <span className={styles.arrow}>
          <IconChevronRightOutline14 />
        </span>
      ) : null}
    </>
  )
  const multiline = subtitle ? '' : undefined
  if (href) {
    return (
      <a className={styles.row} data-multiline={multiline} href={href}>
        {contents}
      </a>
    )
  }
  if (onClick) {
    return (
      <button
        type="button"
        className={styles.row}
        data-multiline={multiline}
        data-danger={danger}
        disabled={disabled}
        onClick={onClick}
      >
        {contents}
      </button>
    )
  }
  return (
    <div className={styles.row} data-multiline={multiline}>
      {contents}
    </div>
  )
}

const Choice = <T extends string>({
  title,
  icon,
  value,
  fields,
  confirmLabel,
  confirm,
  dismiss,
}: {
  title: string
  icon?: ReactNode
  value: T
  fields: ReadonlyArray<{ id: T; label: string; lang?: string }>
  confirmLabel?: string
  confirm: (value: T) => void
  dismiss: () => void
}) => {
  const t = useTranslate()
  const [next, setNext] = useState(value)
  return (
    <div
      className={styles.overlay}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          dismiss()
        }
      }}
    >
      <section className={styles.choice} role="dialog" aria-modal="true" aria-label={title}>
        <header>
          {icon}
          {title}
        </header>
        <div className={styles.options} role="radiogroup" aria-label={title}>
          {fields.map((field) => (
            <button
              key={field.id}
              type="button"
              role="radio"
              aria-checked={next === field.id}
              onClick={() => setNext(field.id)}
            >
              <bdi lang={field.lang}>{field.label}</bdi>
            </button>
          ))}
        </div>
        <button type="button" className={styles.confirm} onClick={() => confirm(next)}>
          {confirmLabel ?? t('confirm')}
        </button>
      </section>
    </div>
  )
}

export const AndroidSettings = ({ chatFrame }: { chatFrame: RefObject<HTMLDivElement> }) => {
  const open = useSettingsDialog((state) => state.open)
  const section = useSettingsDialog((state) => state.section)
  return open ? (
    <Settings
      start={
        section === 'general'
          ? 'root'
          : section === 'models' || section === 'advanced'
            ? 'models'
            : section === 'prompts'
              ? 'prompts'
              : section === 'tools'
                ? 'tools'
                : section === 'sync'
                  ? 'cloudSync'
                  : section === 'voice'
                  ? 'voiceTts'
                  : section === 'voiceAsr'
                    ? 'voiceAsr'
                    : 'account'
      }
      chatFrame={chatFrame}
      key={section}
    />
  ) : null
}

const Settings = ({ start, chatFrame }: { start: Page; chatFrame: RefObject<HTMLDivElement> }) => {
  const t = useTranslate()
  const {
    locale,
    localePreference,
    themePreference,
    fontSize,
    foldThinking,
    ttsVoice,
  } = useSettings()
  const tr = getTextPicker(locale)
  const [page, setPage] = useState<Page>(start)
  const [popup, setPopup] = useState<Popup | null>(null)
  const [voicePickerMode, setVoicePickerMode] = useState<'edge' | 'system'>('edge')
  const [voiceRefreshNonce, setVoiceRefreshNonce] = useState(0)
  const voiceConfig = useVoiceConfig((state) => state.config)
  const edgeVoices = useEdgeVoicesStore((state) => state.voices)
  const [busy, setBusy] = useState(false)
  const [update, setUpdate] = useState<UpdateStatus>({ phase: 'idle' })
  const [file, setFile] = useState<File | null>(null)
  const [importMode, setImportMode] = useState<ImportMode>('merge')
  const [importStatus, setImportStatus] = useState<LinkedMessage | null>(null)
  const [exportSavedName, setExportSavedName] = useState<string | null>(null)
  const importInput = useRef<HTMLInputElement>(null)
  const pagesRef = useRef<HTMLDivElement>(null)
  const motionRef = useRef<ReturnType<typeof createSettingsPageMotion>>()
  const enterNext = useRef(true)
  const exiting = useRef(false)
  const sessions = useChatStore((state) => state.sessions.length)
  const editor = useApiKeyEditor()
  const showUsageInChat = useElsewherePrefs((state) => state.showUsageInChat)
  const sliceLongImage = useElsewherePrefs((state) => state.sliceLongImage)
  const customPdfMode = useElsewherePrefs((state) => state.customPdfMode)
  const backgroundKeepAlive = useElsewherePrefs((state) => state.backgroundKeepAlive)
  const backgroundNotify = useElsewherePrefs((state) => state.backgroundNotify)
  const notificationPermissionAsked = useElsewherePrefs(
    (state) => state.notificationPermissionAsked
  )
  const [ignoringBattery, setIgnoringBattery] = useState(
    () => android?.isIgnoringBatteryOptimizations?.() ?? false
  )
  const webFetchMode = useSearchToolsConfig((state) => state.webFetchMode)
  const [mcpServerId, setMcpServerId] = useState<string | null>(null)
  const selectedMcpServer = useMcpServers((state) =>
    mcpServerId ? state.servers.find((item) => item.id === mcpServerId) : undefined
  )
  const providers = useModelProviders((state) => state.providers)
  const activeModel = useModelProviders((state) => state.activeModel)
  const [selectedProviderId, setSelectedProviderId] = useState<string>('deepseek')
  const [formatPicker, setFormatPicker] = useState<{
    value: ChatApiFormat
    onConfirm: (value: ChatApiFormat) => void
  } | null>(null)
  const selectedProvider = providers.find((item) => item.id === selectedProviderId)
  const activeProvider = providers.find((item) => item.id === activeModel.providerId)
  const activeModelItem = activeProvider?.models.find((item) => item.id === activeModel.modelId)
  const activeModelLabel = activeModelItem?.label || activeModel.modelId
  const presets = useSystemPrompts((state) => state.presets)
  const defaultPresetId = useSystemPrompts((state) => state.defaultPresetId)
  const [editingPromptId, setEditingPromptId] = useState<string | null>(null)
  const [memoryNotePath, setMemoryNotePath] = useState<string | null>(null)
  const [memoryNoteBackStack, setMemoryNoteBackStack] = useState<string[]>([])
  const cloudSyncConfig = useCloudSyncStore((state) => state.config)
  const cloudSyncNeedsUnlock = useCloudSyncStore((state) => state.needsUnlock)
  const cloudSyncBackendLabel = cloudSyncConfig.enabled
    ? getBackendDisplayName(cloudSyncConfig, tr, isBackendConfigured(cloudSyncConfig))
    : tr('未开启', 'Off')
  const defaultPromptName =
    (defaultPresetId ? presets.find((item) => item.id === defaultPresetId)?.name : null) ??
    tr('无', 'None')
  const updateBusy = update.phase === 'checking' || update.phase === 'downloading'

  useEffect(() => {
    if (!android?.updateStatus) {
      return
    }
    const onUpdate = (event: Event) => {
      const status = (event as CustomEvent<UpdateStatus>).detail
      setUpdate(status)
      if (status.message) {
        showToast({
          key: updateMessages[status.message],
          type: status.message === 'current' ? undefined : 'error',
        })
      }
    }
    window.addEventListener('android-update', onUpdate)
    try {
      setUpdate(JSON.parse(android.updateStatus()) as UpdateStatus)
    } catch {
      // Ignore malformed native update snapshots so Settings stays usable.
    }
    return () => window.removeEventListener('android-update', onUpdate)
  }, [])

  useEffect(() => {
    if (!android?.isIgnoringBatteryOptimizations) {
      return
    }
    const refreshBatteryStatus = () => {
      if (document.visibilityState !== 'hidden') {
        setIgnoringBattery(android?.isIgnoringBatteryOptimizations?.() ?? false)
      }
    }
    refreshBatteryStatus()
    document.addEventListener('visibilitychange', refreshBatteryStatus)
    window.addEventListener('focus', refreshBatteryStatus)
    window.addEventListener('android-resume', refreshBatteryStatus)
    return () => {
      document.removeEventListener('visibilitychange', refreshBatteryStatus)
      window.removeEventListener('focus', refreshBatteryStatus)
      window.removeEventListener('android-resume', refreshBatteryStatus)
    }
  }, [])

  const labels: Record<Page, string> = {
    root: t('settings'),
    account: t('accountManagement'),
    models: tr('模型服务', 'Model services'),
    modelProviderAdd: tr('添加服务商', 'Add provider'),
    modelProviderDetail:
      selectedProvider?.id === 'siliconflow' && selectedProvider.name === '硅基流动'
        ? tr('硅基流动', '硅基流动')
        : (selectedProvider?.name ?? tr('模型服务', 'Model service')),
    modelManage: tr('管理模型', 'Manage models'),
    prompts: tr('系统指令', 'System instructions'),
    promptEdit: editingPromptId ? tr('编辑预设', 'Edit preset') : tr('新建预设', 'New preset'),
    memory: tr('聊天记忆', 'Chat memory'),
    memoryNote: memoryNotePath ?? tr('新建笔记', 'New note'),
    memoryDream: tr('整理记忆', 'Organize memory'),
    memorySync: tr('导入与导出', 'Import & export'),
    cloudSync: tr('云同步', 'Cloud sync'),
    cloudSyncBackend: tr('存储服务', 'Storage service'),
    cloudSyncEncryption: cloudSyncNeedsUnlock
      ? tr('解锁云端数据', 'Unlock cloud data')
      : tr('端到端加密', 'End-to-end encryption'),
    data: t('settingDialogAsideDataOptionLabel'),
    export: t('exportAllLabel'),
    font: t('settingsFontSize'),
    personalization: t('settingsPersonalization'),
    background: tr('后台与通知', 'Background & notifications'),
    tools: tr('联网搜索与工具', 'Web Search & Tools'),
    mcpList: tr('MCP 服务', 'MCP servers'),
    mcpAdd: tr('添加 MCP 服务', 'Add MCP server'),
    mcpDetail: selectedMcpServer?.name ?? tr('MCP 服务', 'MCP server'),
    voiceTts: tr('语音朗读', 'Read aloud'),
    voicePicker: tr('选择音色', 'Select voice'),
    voiceAsr: tr('语音输入', 'Voice input'),
    agreements: t('settingsAgreements'),
  }
  const language = t('settingsLocalePreference')
  const appearance = t('settingsAppearance')
  const autoFold = t('settingsAutoFold')
  const showUsageLabel = tr('对话内显示轻量用量', 'Show compact usage in chat')
  const sliceLongImageLabel = tr('长图自动切分', 'Slice long images')
  const pdfModeLabel = tr('第三方接口 PDF 处理', 'PDF handling for custom APIs')
  const pdfAutoLabel = tr('自动', 'Auto')
  const pdfLocalLabel = tr('始终本地提取', 'Always local')
  const follow = t('settingsFollowSystem')
  const logout = t('settingsLogout')
  const clear = t('settingsDeleteAllChats')
  const themes: { id: ThemePreference; label: string }[] = [
    { id: 'system', label: t('settingsAndroidThemeSystem') },
    { id: 'light', label: t('avatarMenuSettingsDialogThemeSelectLightOption') },
    { id: 'dark', label: t('avatarMenuSettingsDialogThemeSelectDarkOption') },
  ]
  const ttsSummary = getTtsSummaryText(locale, edgeVoices)
  const asrSummary = getAsrSummaryLabel(voiceConfig, locale)
  void ttsVoice
  const systemLocale = getSystemLocale()
  const preferredLanguages = new Set([locale, systemLocale])
  const languageLabel = localeLabels[locale]
  const languages = [
    { id: 'system', label: t('settingsLocaleSystem') },
    ...Array.from(preferredLanguages, (id) => ({ id, label: localeLabels[id], lang: id })),
    ...localeOptions.filter(({ id }) => !preferredLanguages.has(id)),
  ] satisfies { id: LocalePreference; label: string; lang?: string }[]
  const systemFontStep = Math.min(
    6,
    Math.max(0, Math.round(((android?.systemFontScale() ?? 1) - 1) / 0.1 + 2))
  )
  const themeLabel = themes.find((item) => item.id === themePreference)?.label
  const localizedPoliciesUrl = `${policiesUrl}/${locale === 'zh-CN' ? 'zh-CN' : 'en-US'}`
  const [dataCaptionBefore, dataCaptionAfter] = t('settingsDataCaption').split('{policy}')

  const openPage = (next: Page) => {
    if (exiting.current) {
      return
    }
    closeOverlaySider()
    enterNext.current = true
    setPage(next)
  }

  const back = () => {
    if (busy || exiting.current) {
      return
    }
    if (formatPicker) {
      setFormatPicker(null)
      return
    }
    if (popup) {
      setPopup(null)
      setFile(null)
      return
    }
    if (page === 'memoryNote' && memoryNoteBackStack.length > 0) {
      const previous = memoryNoteBackStack[memoryNoteBackStack.length - 1]
      setMemoryNoteBackStack((current) => current.slice(0, -1))
      setMemoryNotePath(previous)
      return
    }
    const finish = () => {
      if (page === 'voiceTts' || page === 'voicePicker') {
        stopVoicePreview()
      }
      const previous = parentPage[page]
      if (previous) {
        enterNext.current = false
        setPage(previous)
      } else {
        closeSettings()
      }
    }
    const motion = motionRef.current
    if (!motion) {
      finish()
      return
    }
    closeOverlaySider()
    exiting.current = true
    void motion.play('back').then((finished) => {
      if (motionRef.current !== motion) {
        return
      }
      if (finished) {
        finish()
      } else {
        exiting.current = false
      }
    })
  }

  useAndroidBackInterception()
  useLayoutEffect(() => {
    const pages = pagesRef.current
    const getPage = (screen: Page) =>
      pages?.querySelector<HTMLElement>(`[data-settings-page="${screen}"]`)
    const settings = getPage(page)
    const content = settings?.querySelector<HTMLElement>(`.${styles.pageContent}`)
    if (!settings || !content) {
      return
    }
    const parent = parentPage[page]
    const previous = parent
      ? (getPage(parent)?.querySelector<HTMLElement>(`.${styles.pageContent}`) ?? null)
      : chatFrame.current
    exiting.current = false
    const motion = createSettingsPageMotion(settings, content, previous)
    motionRef.current = motion
    if (enterNext.current) {
      void motion.play('enter').then((finished) => {
        if (finished && motionRef.current === motion && !exiting.current) {
          motion.cancel()
          closeOverlaySider()
        }
      })
    }
    return () => {
      motionRef.current = undefined
      motion.cancel()
    }
  }, [chatFrame, page])

  const canPreview = page !== 'font' && popup === null && formatPicker === null && !busy
  useLayoutEffect(() => {
    const motion = motionRef.current
    if (!canPreview || !motion) {
      return
    }
    let previewing = false
    const unsubscribe = subscribeToAndroidBackPreview((preview) => {
      if (!exiting.current) {
        if (preview && !previewing) {
          closeOverlaySider()
        }
        previewing = Boolean(preview)
        motion.seek(preview?.progress ?? 0)
      }
    })
    return () => {
      unsubscribe?.()
      if (previewing && !exiting.current && motionRef.current === motion) {
        motion.seek(0)
      }
    }
  }, [canPreview, page])

  useEffect(() => {
    const onBack = (event: Event) => {
      event.preventDefault()
      back()
    }
    window.addEventListener('android-back', onBack)
    return () => window.removeEventListener('android-back', onBack)
  })

  const runExportAction = async (action: () => Promise<void>) => {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      showToast({ ...formatExportFailure(error), type: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const confirmAction = async () => {
    if (busy) {
      return
    }
    if (popup === 'logout') {
      if (setApiKey(null)) {
        closeSettings()
      } else {
        showToast({ key: 'apiKeyStorageFailed' })
      }
      return
    }
    setBusy(true)
    try {
      if (popup === 'import' && file) {
        setPopup(null)
        setFile(null)
        setImportStatus({ key: 'historyImporting' })
        const result = await importHistory(file, setImportStatus, importMode)
        setImportStatus(formatImportResult(result))
      } else if (popup === 'delete') {
        await clearHistory()
        showToast({ key: 'historyDeleted' })
        setPopup(null)
      }
    } catch (error) {
      if (popup === 'import') {
        setImportStatus({
          key: error instanceof BackupError ? error.key : 'historyImportFailed',
          type: 'error',
        })
      } else {
        showToast({ key: 'historyDeleteFailed', type: 'error' })
      }
    } finally {
      setBusy(false)
    }
  }

  const renderPage = (screen: Page) => (
    <>
      <header className={styles.header}>
        <button
          type="button"
          className={styles.back}
          aria-label={t('androidSearchBack')}
          onClick={back}
        >
          <IconChevronRightOutline14 />
        </button>
        <h1>{labels[screen]}</h1>
        {screen === 'models' ? (
          <button
            type="button"
            className={styles.headerAction}
            onClick={() => openPage('modelProviderAdd')}
          >
            {tr('+ 添加', '+ Add')}
          </button>
        ) : null}
        {screen === 'modelProviderAdd' ? (
          <button
            type="submit"
            form="android-model-provider-add-form"
            className={styles.headerAction}
          >
            {tr('保存', 'Save')}
          </button>
        ) : null}
        {screen === 'prompts' ? (
          <button
            type="button"
            className={styles.headerAction}
            onClick={() => {
              setEditingPromptId(null)
              openPage('promptEdit')
            }}
          >
            {tr('+ 新建', '+ New')}
          </button>
        ) : null}
        {screen === 'promptEdit' ? (
          <button
            type="submit"
            form="android-prompt-edit-form"
            className={styles.headerAction}
          >
            {tr('保存', 'Save')}
          </button>
        ) : null}
        {screen === 'mcpList' ? (
          <button
            type="button"
            className={styles.headerAction}
            onClick={() => openPage('mcpAdd')}
          >
            {tr('+ 添加', '+ Add')}
          </button>
        ) : null}
        {screen === 'mcpAdd' ? (
          <button
            type="submit"
            form="android-mcp-add-form"
            className={styles.headerAction}
          >
            {tr('保存', 'Save')}
          </button>
        ) : null}
        {screen === 'voicePicker' ? (
          <button
            type="button"
            className={styles.headerAction}
            aria-label={tr('刷新列表', 'Refresh list')}
            onClick={() => setVoiceRefreshNonce((n) => n + 1)}
          >
            <RefreshVoicesIcon />
          </button>
        ) : null}
      </header>
      <div className={styles.scroll}>
        {screen === 'root' ? (
          <>
            <Group label={t('settingsAccount')}>
              <Row
                label={labels.account}
                icon={<ProfileIcon />}
                onClick={() => openPage('account')}
              />
              <Row
                label={labels.data}
                icon={<IconDataOutline16 />}
                onClick={() => openPage('data')}
              />
              <Row
                label={labels.cloudSync}
                value={cloudSyncBackendLabel}
                icon={<CloudSyncIcon />}
                onClick={() => openPage('cloudSync')}
              />
            </Group>
            <Group label={t('settingsApp')}>
              <Row
                label={labels.models}
                value={activeModelLabel}
                icon={<ModelsIcon />}
                onClick={() => openPage('models')}
              />
              <Row
                label={labels.prompts}
                value={defaultPromptName}
                icon={<PromptsIcon />}
                onClick={() => openPage('prompts')}
              />
              <Row
                label={labels.memory}
                icon={<PromptsIcon />}
                onClick={() => openPage('memory')}
              />
              <Row
                label={language}
                value={languageLabel}
                icon={<IconGlobeLanguageOutline14 />}
                onClick={() => setPopup('locale')}
              />
              <Row
                label={appearance}
                value={themeLabel}
                icon={<IconLightOutline16 />}
                onClick={() => setPopup('theme')}
              />
              <Row label={labels.font} icon={<FontSizeIcon />} onClick={() => openPage('font')} />
              <Row
                label={labels.personalization}
                icon={<PersonalizationIcon />}
                onClick={() => openPage('personalization')}
              />
              <Row
                label={labels.tools}
                icon={<ToolsIcon />}
                onClick={() => openPage('tools')}
              />
              {android ? (
                <Row
                  label={labels.background}
                  value={backgroundKeepAlive ? tr('已开启', 'On') : tr('已关闭', 'Off')}
                  icon={<BackgroundIcon />}
                  onClick={() => openPage('background')}
                />
              ) : null}
            </Group>
            <Group label={t('settingsVoice')}>
              <Row
                label={tr('语音朗读', 'Read aloud')}
                value={ttsSummary}
                icon={<IconPlayMediaOutline16 />}
                onClick={() => openPage('voiceTts')}
              />
              <Row
                label={tr('语音输入', 'Voice input')}
                value={asrSummary}
                icon={<MicIcon />}
                onClick={() => openPage('voiceAsr')}
              />
            </Group>
            <Group label={t('settingsAbout')}>
              <Row label={t('settingsVersion')} value={appVersion} icon={<Info />} />
              {android?.checkForUpdate ? (
                <Row
                  label={t('checkForUpdate')}
                  value={update.phase === 'checking' ? t('checkingForUpdate') : undefined}
                  icon={<IconRefreshOutline16 />}
                  onClick={() => android?.checkForUpdate()}
                  disabled={updateBusy}
                  arrow={false}
                />
              ) : null}
              {update.version && android ? (
                <Row
                  label={t(
                    update.phase === 'downloading'
                      ? 'updateDownloading'
                      : update.phase === 'ready'
                        ? 'updateInstall'
                        : 'updateDownload'
                  )}
                  value={
                    update.phase === 'downloading'
                      ? `${update.progress ?? 0}%`
                      : `v${update.version}`
                  }
                  icon={<IconDownloadOutline16 />}
                  onClick={() => android?.installUpdate()}
                  disabled={updateBusy}
                  arrow={false}
                />
              ) : null}
              <Row
                label={t('updateOpenReleases')}
                icon={<IconLinkOutline16 />}
                href={releasesUrl}
              />
              <Row
                label={labels.agreements}
                icon={<PolicyIcon />}
                onClick={() => openPage('agreements')}
              />
            </Group>
            <Group spaced>
              <Row
                label={t('settingsHelp')}
                icon={<Info glyph="?" />}
                onClick={() => openAndroidPage(faqUrl, { showBrowserAction: false })}
              />
            </Group>
            {editor.apiKey ? (
              <Group spaced>
                <Row
                  label={logout}
                  icon={<LogoutIcon />}
                  danger
                  arrow={false}
                  onClick={() => setPopup('logout')}
                />
              </Group>
            ) : null}
          </>
        ) : null}
        {screen === 'account' ? (
          <>
            <Group>
              <ProfileEditor />
            </Group>
            <Group label={t('settingsAccount')}>
              <Row
                label={t(editor.apiKey ? 'apiKeyEdit' : 'apiKeyPlaceholder')}
                icon={<ProfileIcon />}
                value={editor.apiKey ? '••••••••' : undefined}
                onClick={() => editor.setEditing(true)}
              />
              {editor.editing ? (
                <div className={styles.credentials}>
                  <ApiKeyField editor={editor} />
                  <ApiKeyConfirm editor={editor} />
                </div>
              ) : null}
              <BalanceCard variant="android" />
              <Row
                label={labels.models}
                value={activeModelLabel}
                onClick={() => openPage('models')}
              />
              <Row
                label={t('settingsOpenPlatform')}
                href="https://platform.deepseek.com/api_keys"
              />
              <Row label={t('settingsApiHelp')} href="https://api-docs.deepseek.com/zh-cn/" />
            </Group>
            <p className={styles.legal}>{t('appName')}</p>
          </>
        ) : null}
        {screen === 'models' ? (
          <ModelProviderListView
            variant="android"
            onAdd={() => openPage('modelProviderAdd')}
            onSelectProvider={(id) => {
              setSelectedProviderId(id)
              openPage('modelProviderDetail')
            }}
          />
        ) : null}
        {screen === 'modelProviderAdd' ? (
          <ModelProviderAddView
            variant="android"
            formId="android-model-provider-add-form"
            onPickFormat={(value, onConfirm) => setFormatPicker({ value, onConfirm })}
            onSaved={(id) => {
              setSelectedProviderId(id)
              openPage('modelProviderDetail')
            }}
          />
        ) : null}
        {screen === 'modelProviderDetail' ? (
          <ModelProviderDetailView
            variant="android"
            providerId={selectedProviderId}
            onPickFormat={(value, onConfirm) => setFormatPicker({ value, onConfirm })}
            onManageModels={() => openPage('modelManage')}
            onDeleted={back}
          />
        ) : null}
        {screen === 'modelManage' ? (
          <ModelManageView variant="android" providerId={selectedProviderId} />
        ) : null}
        {screen === 'prompts' ? (
          <SystemPromptListView
            variant="android"
            onCreate={() => {
              setEditingPromptId(null)
              openPage('promptEdit')
            }}
            onEdit={(id) => {
              setEditingPromptId(id)
              openPage('promptEdit')
            }}
          />
        ) : null}
        {screen === 'promptEdit' ? (
          <SystemPromptEditView
            variant="android"
            presetId={editingPromptId}
            formId="android-prompt-edit-form"
            onSaved={back}
            onDeleted={back}
          />
        ) : null}
        {screen === 'memory' ? (
          <MemoryHomeView
            variant="android"
            onOpenNote={(path) => {
              setMemoryNotePath(path)
              setMemoryNoteBackStack([])
              openPage('memoryNote')
            }}
            onCreateNote={() => {
              setMemoryNotePath(null)
              setMemoryNoteBackStack([])
              openPage('memoryNote')
            }}
            onOpenDream={() => openPage('memoryDream')}
            onOpenSync={() => openPage('memorySync')}
          />
        ) : null}
        {screen === 'memoryNote' ? (
          <MemoryNoteEditorView
            variant="android"
            path={memoryNotePath}
            onBack={back}
            onOpenNote={(path, sourcePath) => {
              const currentPath = sourcePath ?? memoryNotePath
              if (currentPath && currentPath !== path) {
                setMemoryNoteBackStack((current) => [...current, currentPath])
              }
              setMemoryNotePath(path)
              openPage('memoryNote')
            }}
            onPathChange={setMemoryNotePath}
            onDeleted={back}
          />
        ) : null}
        {screen === 'memoryDream' ? <MemoryDreamView variant="android" /> : null}
        {screen === 'memorySync' ? <MemoryBackupView variant="android" /> : null}
        {screen === 'cloudSync' ? (
          <CloudSyncHomeView
            variant="android"
            onOpenBackend={() => openPage('cloudSyncBackend')}
            onOpenEncryption={() => openPage('cloudSyncEncryption')}
          />
        ) : null}
        {screen === 'cloudSyncBackend' ? (
          <CloudSyncBackendView
            variant="android"
            onSaved={back}
            onNeedsUnlock={() => {
              enterNext.current = true
              setPage('cloudSyncEncryption')
            }}
          />
        ) : null}
        {screen === 'cloudSyncEncryption' ? (
          <CloudSyncEncryptionView variant="android" onDone={back} />
        ) : null}
        {screen === 'data' ? (
          <>
            <p className={styles.caption}>
              {dataCaptionBefore}
              <a href={`${chinesePoliciesUrl}/deepseek-open-platform-privacy-policy.html`}>
                {t('settingsApiPrivacy')}
              </a>
              {dataCaptionAfter}
            </p>
            <Group>
              <Row
                label={labels.export}
                disabled={busy}
                onClick={() => {
                  setExportSavedName(null)
                  openPage('export')
                }}
              />
            </Group>
            <Group>
              <Row
                label={clear}
                danger
                arrow={false}
                disabled={busy}
                onClick={() => setPopup('delete')}
              />
            </Group>
            <Group>
              <Row
                label={t('historyImport')}
                arrow={false}
                disabled={busy}
                onClick={() => importInput.current?.click()}
              />
              <input
                ref={importInput}
                hidden
                type="file"
                accept=".zip,application/zip"
                onChange={(event) => {
                  const selected = event.target.files?.[0]
                  event.target.value = ''
                  if (selected) {
                    setImportMode('merge')
                    setFile(selected)
                    setPopup('import')
                  }
                }}
              />
            </Group>
            {importStatus ? (
              <p
                className={styles.caption}
                role={importStatus.type === 'error' ? 'alert' : 'status'}
              >
                {t(importStatus.key, importStatus.params)}
              </p>
            ) : null}
          </>
        ) : null}
        {screen === 'export' ? (
          <>
            <Group>
              <Row
                label={t('settingsSaveToDevice')}
                arrow={false}
                disabled={busy || !sessions}
                onClick={() =>
                  void runExportAction(async () => {
                    setExportSavedName(null)
                    const exported = await exportHistory()
                    const warning = formatExportWarning(exported)
                    if (warning) {
                      showToast(warning)
                    }
                    if (android) {
                      if (await saveAndroidHistory(exported.name, exported.blob)) {
                        setExportSavedName(exported.name)
                      }
                      return
                    }
                    const url = URL.createObjectURL(exported.blob)
                    const link = document.createElement('a')
                    link.href = url
                    link.download = exported.name
                    link.click()
                    setTimeout(() => URL.revokeObjectURL(url), 10_000)
                    setExportSavedName(exported.name)
                  })
                }
              />
            </Group>
            <p className={styles.caption} role="status">
              {busy
                ? t('historyExporting')
                : exportSavedName
                  ? t('historyExportSaved', { name: exportSavedName })
                  : t(sessions ? 'historyExportDescription' : 'androidNoChats')}
            </p>
          </>
        ) : null}
        {screen === 'font' ? (
          <div
            className={styles.preview}
            style={{
              fontSize: `${16 * (fontSize === null ? (android?.systemFontScale() ?? 1) : 1 + (fontSize - 2) * 0.1)}px`,
            }}
          >
            <span>{t('settingsFontPreview')}</span>
            <p>{t('settingsFontPreviewSlider')}</p>
            <p>{t('settingsFontPreviewFeedback')}</p>
          </div>
        ) : null}
        {screen === 'personalization' ? (
          <>
            <Group>
              <Row
                label={autoFold}
                control={
                  <SettingsSwitch
                    label={autoFold}
                    checked={foldThinking}
                    onToggle={() => setFoldThinking(!foldThinking)}
                  />
                }
              />
            </Group>
            <p className={styles.caption}>{t('settingsAutoFoldDescription')}</p>
            <Group>
              <Row
                label={showUsageLabel}
                control={
                  <SettingsSwitch
                    label={showUsageLabel}
                    checked={showUsageInChat}
                    onToggle={() => setShowUsageInChat(!showUsageInChat)}
                  />
                }
              />
            </Group>
            <p className={styles.caption}>
              {tr(
                '关闭后聊天主界面将恢复与官方版完全一致',
                'Hide the context ring and summary divider in chat.'
              )}
            </p>
            <Group>
              <Row
                label={sliceLongImageLabel}
                control={
                  <SettingsSwitch
                    label={sliceLongImageLabel}
                    checked={sliceLongImage}
                    onToggle={() => setSliceLongImage(!sliceLongImage)}
                  />
                }
              />
            </Group>
            <p className={styles.caption}>
              {tr(
                '第三方接口发送超长截图时自动切片，避免文字模糊',
                'Slice very long screenshots for custom APIs to keep text sharp.'
              )}
            </p>
            <Group>
              <Row
                label={pdfModeLabel}
                value={customPdfMode === 'auto' ? pdfAutoLabel : pdfLocalLabel}
                onClick={() => setPopup('pdfMode')}
              />
            </Group>
            <p className={styles.caption}>
              {customPdfMode === 'auto'
                ? tr(
                    '优先按接口支持情况处理，不支持或文件过大时自动在本地提取',
                    'Use native PDF when supported; extract locally when unsupported or too large.'
                  )
                : tr(
                    '统一在本地提取文本，扫描页自动转为图片发送',
                    'Always extract text locally and render scanned pages as images.'
                  )}
            </p>
          </>
        ) : null}
        {screen === 'background' ? (
          <>
            <Group>
              <Row
                label={tr('后台持续生成', 'Background generation')}
                control={
                  <SettingsSwitch
                    label={tr('后台持续生成', 'Background generation')}
                    checked={backgroundKeepAlive}
                    onToggle={() => setBackgroundKeepAlive(!backgroundKeepAlive)}
                  />
                }
              />
            </Group>
            <p className={styles.caption}>
              {tr(
                '切到后台后保持流式生成不断线，直至当前回复完成。',
                'Keep streaming replies alive in the background until completion.'
              )}
            </p>
            <Group>
              <Row
                label={tr('后台完成时通知', 'Notify when finished in background')}
                control={
                  <SettingsSwitch
                    label={tr('后台完成时通知', 'Notify when finished in background')}
                    checked={backgroundNotify}
                    onToggle={() => {
                      const next = !backgroundNotify
                      setBackgroundNotify(next)
                      if (!next || android?.areNotificationsEnabled?.() !== false) {
                        return
                      }
                      if (!notificationPermissionAsked) {
                        setNotificationPermissionAsked(true)
                        android?.requestNotificationPermission?.()
                      } else {
                        showToast(
                          tr(
                            '请在系统设置中开启通知权限',
                            'Enable notifications in system settings'
                          )
                        )
                      }
                    }}
                  />
                }
              />
            </Group>
            <p className={styles.caption}>
              {tr(
                '回复完成或等待工具确认时发送系统通知提醒。',
                'Notify when a reply finishes or waits for tool confirmation.'
              )}
            </p>
            <Group>
              <Row
                label={tr('电池优化', 'Battery optimization')}
                value={
                  ignoringBattery ? tr('未限制', 'Unrestricted') : tr('系统默认', 'System default')
                }
                onClick={() => android?.openBatteryOptimizationSettings?.()}
              />
            </Group>
            <p className={styles.caption}>
              {tr(
                '若系统频繁清理后台进程，可在此将电池策略设为不限制。',
                'Set battery usage to Unrestricted if the system stops background generation.'
              )}
            </p>
          </>
        ) : null}
        {screen === 'tools' ? (
          <SearchToolsSettings
            variant="android"
            onSelectWebFetchMode={() => setPopup('webFetch')}
            onOpenMcpList={() => openPage('mcpList')}
          />
        ) : null}
        {screen === 'mcpList' ? (
          <McpServerListView
            variant="android"
            onAdd={() => openPage('mcpAdd')}
            onSelectServer={(id) => {
              setMcpServerId(id)
              openPage('mcpDetail')
            }}
          />
        ) : null}
        {screen === 'mcpAdd' ? (
          <McpServerAddView
            variant="android"
            formId="android-mcp-add-form"
            onSaved={back}
          />
        ) : null}
        {screen === 'mcpDetail' && mcpServerId ? (
          <McpServerDetailView
            variant="android"
            serverId={mcpServerId}
            onDeleted={back}
          />
        ) : null}
        {screen === 'voiceTts' ? (
          <VoiceTtsView
            variant="android"
            onOpenVoicePicker={(mode) => {
              stopVoicePreview()
              setVoicePickerMode(mode)
              openPage('voicePicker')
            }}
          />
        ) : null}
        {screen === 'voicePicker' ? (
          <VoicePickerView
            variant="android"
            mode={voicePickerMode}
            refreshNonce={voiceRefreshNonce}
          />
        ) : null}
        {screen === 'voiceAsr' ? <VoiceAsrView variant="android" /> : null}
        {screen === 'agreements' ? (
          <Group>
            <Row
              label={t('settingsTerms')}
              onClick={() => openAndroidPage(`${localizedPoliciesUrl}/deepseek-terms-of-use.html`)}
            />
            <Row
              label={t('settingsPrivacy')}
              onClick={() =>
                openAndroidPage(`${localizedPoliciesUrl}/deepseek-privacy-policy.html`)
              }
            />
            <Row
              label={t('settingsSdkSharing')}
              onClick={() =>
                openAndroidPage(`${chinesePoliciesUrl}/third-party-info-sharing-list.html`)
              }
            />
            <Row
              label={t('settingsPersonalInfo')}
              onClick={() =>
                openAndroidPage(`${chinesePoliciesUrl}/collected-personal-information.html`)
              }
            />
            <Row label={t('settingsPermissions')} onClick={() => android?.openAppPermissions()} />
          </Group>
        ) : null}
      </div>
      {screen === 'font' ? (
        <div className={styles.fontPanel}>
          <Row
            label={follow}
            control={
              <SettingsSwitch
                label={follow}
                checked={fontSize === null}
                onToggle={() => setFontSize(fontSize === null ? systemFontStep : null)}
              />
            }
          />
          <div className={styles.fontLabels}>
            <small>A</small>
            <span>{t('settingsFontDefault')}</span>
            <strong>A</strong>
          </div>
          <div className={styles.rangeWrap}>
            <div className={styles.rangeTicks} aria-hidden="true">
              {Array.from({ length: 7 }, (_, step) => (
                <span key={step} />
              ))}
            </div>
            <input
              type="range"
              aria-label={labels.font}
              min="0"
              max="6"
              step="1"
              value={fontSize ?? systemFontStep}
              onChange={(event) => setFontSize(event.target.valueAsNumber)}
            />
          </div>
        </div>
      ) : null}
    </>
  )

  const popups = (
    <>
      {popup === 'locale' ? (
        <Choice
          title={language}
          icon={<IconGlobeLanguageOutline14 />}
          value={localePreference}
          fields={languages}
          confirmLabel={t('settingsConfirm')}
          confirm={(value) => {
            setLocale(value)
            setPopup(null)
          }}
          dismiss={back}
        />
      ) : null}
      {popup === 'theme' ? (
        <Choice
          title={appearance}
          value={themePreference}
          fields={themes}
          confirmLabel={t('settingsConfirm')}
          confirm={(value) => {
            setThemePreference(value)
            setPopup(null)
          }}
          dismiss={back}
        />
      ) : null}
      {popup === 'webFetch' ? (
        <Choice
          title={tr('网页读取', 'Web page reading')}
          value={webFetchMode}
          fields={[
            { id: 'auto', label: tr('自动', 'Auto') },
            { id: 'off', label: tr('关闭', 'Off') },
          ]}
          confirmLabel={t('settingsConfirm')}
          confirm={(value) => {
            setWebFetchMode(value)
            setPopup(null)
          }}
          dismiss={back}
        />
      ) : null}
      {popup === 'pdfMode' ? (
        <Choice
          title={pdfModeLabel}
          value={customPdfMode}
          fields={[
            { id: 'auto', label: pdfAutoLabel },
            { id: 'local', label: pdfLocalLabel },
          ]}
          confirmLabel={t('settingsConfirm')}
          confirm={(value) => {
            setCustomPdfMode(value)
            setPopup(null)
          }}
          dismiss={back}
        />
      ) : null}
      {formatPicker ? (
        <Choice
          title={tr('协议格式', 'Protocol')}
          value={formatPicker.value}
          fields={(Object.keys(CHAT_API_FORMATS) as ChatApiFormat[]).map((id) => ({
            id,
            label: CHAT_API_FORMATS[id],
          }))}
          confirmLabel={t('settingsConfirm')}
          confirm={(value) => {
            formatPicker.onConfirm(value)
            setFormatPicker(null)
          }}
          dismiss={() => setFormatPicker(null)}
        />
      ) : null}
      {popup === 'import' ? (
        <div
          className={styles.overlay}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              back()
            }
          }}
        >
          <section
            className={styles.choice}
            role="dialog"
            aria-modal="true"
            aria-label={t('historyImportConfirmTitle')}
          >
            <header>{t('historyImportConfirmTitle')}</header>
            <div
              className={styles.options}
              role="radiogroup"
              aria-label={t('historyImportConfirmTitle')}
            >
              <button
                type="button"
                role="radio"
                aria-checked={importMode === 'merge'}
                disabled={busy}
                onClick={() => setImportMode('merge')}
              >
                {t('historyImportModeMerge')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={importMode === 'replace'}
                disabled={busy}
                onClick={() => setImportMode('replace')}
              >
                {t('historyImportModeReplace')}
              </button>
            </div>
            <p className={styles.importDescription}>
              {t(
                importMode === 'merge'
                  ? 'historyImportModeMergeDescription'
                  : 'historyImportModeReplaceDescription'
              )}
            </p>
            <div className={styles.confirmActions}>
              <button type="button" className={styles.confirm} disabled={busy} onClick={back}>
                {t('cancel')}
              </button>
              <button
                type="button"
                className={styles.confirm}
                disabled={busy}
                data-danger={importMode === 'replace'}
                onClick={() => void confirmAction()}
              >
                {t(
                  importMode === 'merge'
                    ? 'historyImportMergeConfirm'
                    : 'historyImportReplaceConfirm'
                )}
              </button>
            </div>
          </section>
        </div>
      ) : null}
      {popup === 'logout' || popup === 'delete' ? (
        <div className={styles.overlay}>
          <section className={styles.choice} role="dialog" aria-modal="true">
            <header>{popup === 'logout' ? logout : clear}</header>
            <p className={styles.message}>
              {popup === 'logout' ? t('settingsLogoutKey') : t('deleteAllSessionsModalDescription')}
            </p>
            <div className={styles.confirmActions}>
              <button className={styles.confirm} disabled={busy} onClick={back}>
                {t('cancel')}
              </button>
              <button
                className={styles.confirm}
                disabled={busy}
                data-danger
                onClick={() => void confirmAction()}
              >
                {t('confirm')}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </>
  )

  const pages = [page]
  for (let parent = parentPage[page]; parent; parent = parentPage[parent]) {
    pages.unshift(parent)
  }

  return (
    <div ref={pagesRef}>
      {pages.map((screen) => {
        const active = screen === page
        return (
          <section
            key={screen}
            ref={(element) => {
              setInert(element, !active)
            }}
            className={styles.page}
            data-settings-page={screen}
            role="region"
            aria-label={labels[screen]}
            aria-hidden={active ? undefined : true}
          >
            <div className={styles.pageContent}>{renderPage(screen)}</div>
            {active ? popups : null}
          </section>
        )
      })}
    </div>
  )
}
