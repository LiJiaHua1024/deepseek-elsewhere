import clsx from 'clsx'
import { useState } from 'react'
import { IconCheckOutline16, IconChevronRightOutline14 } from '../../components/base/icons.js'
import { Modal } from '../../components/base/Modal.js'
import { SettingsSwitch } from '../SettingsSwitch.js'
import { useText } from '../text.js'
import {
  S3_PRESETS,
  WEBDAV_PRESETS,
  dismissMigrationNotice,
  getBackendDisplayName,
  isBackendConfigured,
  readSyncSecrets,
  updateCloudSyncConfig,
  useCloudSyncStore,
  writeSyncSecrets,
} from './config.js'
import {
  changeCloudSyncPassphrase,
  disableCloudSyncE2ee,
  enableCloudSyncE2ee,
  shouldUseLegacyMemoryRoot,
  testCloudSyncConnection,
  unlockCloudSyncWithPassphrase,
} from './engine.js'
import { triggerManualSync } from './scheduler.js'
import type { S3PresetId, SyncBackendKind, WebdavPresetId } from './types.js'
import styles from './CloudSyncViews.module.css'

type Variant = 'web' | 'android'

const scorePassphrase = (passphrase: string): 0 | 1 | 2 | 3 => {
  if (!passphrase) {
    return 0
  }
  if (passphrase.length < 8) {
    return 1
  }
  const classes = [
    /[a-z]/.test(passphrase),
    /[A-Z]/.test(passphrase),
    /[0-9]/.test(passphrase),
    /[^a-zA-Z0-9]/.test(passphrase),
  ].filter(Boolean).length
  if (passphrase.length >= 12 && classes >= 2) {
    return 3
  }
  return classes >= 2 || passphrase.length >= 10 ? 2 : 1
}

const formatRelativeSyncTime = (timestamp: number, tx: ReturnType<typeof useText>): string => {
  const diff = Date.now() - timestamp
  if (diff < 60_000) {
    return tx('刚刚完成', 'Just now')
  }
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) {
    return tx('{count} 分钟前同步', 'Synced {count}m ago', { count: mins })
  }
  const date = new Date(timestamp)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return tx('同步于 {time}', 'Synced at {time}', { time: `${hh}:${mm}` })
}

export const CloudSyncHomeView = ({
  variant,
  onOpenBackend,
  onOpenEncryption,
}: {
  variant: Variant
  onOpenBackend: () => void
  onOpenEncryption: () => void
}) => {
  const tx = useText()
  const config = useCloudSyncStore((state) => state.config)
  const syncing = useCloudSyncStore((state) => state.syncing)
  const needsUnlock = useCloudSyncStore((state) => state.needsUnlock)
  const lastSyncedAt = useCloudSyncStore((state) => state.lastSyncedAt)
  const lastError = useCloudSyncStore((state) => state.lastError)
  const lastSummary = useCloudSyncStore((state) => state.lastSummary)
  const [pendingLegacyAction, setPendingLegacyAction] = useState<{
    label: string
    run: () => void
  } | null>(null)

  const configured = isBackendConfigured(config)
  const backendName = getBackendDisplayName(config, tx, configured)

  const guardLegacyMigration = (label: string, action: () => void) => {
    if (!config.legacyMemoryRoot) {
      action()
      return
    }
    setPendingLegacyAction({ label, run: action })
  }

  const runNow = async () => {
    if (needsUnlock) {
      onOpenEncryption()
      return
    }
    if (!configured) {
      onOpenBackend()
      return
    }
    try {
      await triggerManualSync()
    } catch {
      // 错误已写入 lastError 并在页面展示
    }
  }

  const statusText = syncing
    ? tx('正在同步…', 'Syncing…')
    : needsUnlock
      ? tx('需输入口令解锁', 'Passphrase required')
      : lastError
        ? tx('同步失败', 'Sync failed')
        : lastSyncedAt
          ? formatRelativeSyncTime(lastSyncedAt, tx)
          : configured
            ? tx('等待同步', 'Ready to sync')
            : tx('请先配置存储服务', 'Configure storage backend first')

  const countText = lastSummary
    ? config.syncChats
      ? tx('{count} 个对话', '{count} chats', { count: lastSummary.syncedChats })
      : config.syncMemory
        ? tx('{count} 篇记忆', '{count} notes', { count: lastSummary.syncedNotes })
        : ''
    : ''

  const dotClass = syncing
    ? styles.statusDotBusy
    : needsUnlock
      ? styles.statusDotWarn
      : lastError
        ? styles.statusDotErr
        : lastSyncedAt
          ? styles.statusDotOk
          : undefined

  const encryptionLabel = needsUnlock
    ? tx('需解锁', 'Unlock required')
    : config.e2eeEnabled
      ? tx('已开启', 'On')
      : tx('未开启', 'Off')

  const attachmentsSubtitle = !config.syncChats
    ? tx('需先开启聊天记录同步', 'Requires chat history sync')
    : config.backend === 'github'
      ? tx('单文件超过 10 MB 将跳过', 'Files over 10 MB are skipped')
      : tx('同步对话中的图片与文档', 'Sync images and documents in chats')

  const settingsSubtitle = config.e2eeEnabled
    ? tx('含模型服务、提示词、语音与 API Key', 'Includes models, prompts, voice, and API keys')
    : tx('未开启加密时不同步 API Key', 'API keys are excluded without encryption')

  return (
    <div className={clsx(styles.container, variant === 'android' && styles.androidContainer)}>
      {config.migratedFromMemorySync && !config.migrationNoticeDismissed ? (
        <div className={styles.noticeCard}>
          <div className={styles.noticeHeader}>
            <span className={styles.noticeTitle}>
              {tx('已自动迁移原聊天记忆同步配置', 'Migrated previous memory sync settings')}
            </span>
            <button
              type="button"
              className={styles.noticeDismiss}
              onClick={dismissMigrationNotice}
            >
              {tx('知道了', 'Got it')}
            </button>
          </div>
          <div className={styles.noticeBody}>
            {tx(
              '已保留原 GitHub 仓库与访问令牌，当前仅同步聊天记忆。如需同时同步对话记录，建议开启端到端加密或更换独立仓库。',
              'Kept your GitHub repository and access token for chat memory sync. Before enabling chat history sync, consider turning on encryption or using a dedicated repository.'
            )}
          </div>
        </div>
      ) : null}

      <div className={styles.card}>
        <div className={styles.row}>
          <span className={styles.rowLabel}>{tx('开启云同步', 'Enable cloud sync')}</span>
          <SettingsSwitch
            label={tx('开启云同步', 'Enable cloud sync')}
            checked={config.enabled}
            onToggle={() => updateCloudSyncConfig({ enabled: !config.enabled })}
          />
        </div>
        {config.enabled ? (
          <div className={styles.syncPanel}>
            <div className={styles.statusRow}>
              <span className={styles.statusLeft}>
                <span className={clsx(styles.statusDot, dotClass)} aria-hidden="true" />
                <span>{statusText}</span>
              </span>
              {countText ? <span className={styles.statusCount}>{countText}</span> : null}
            </div>
            {lastError && !syncing ? <div className={styles.errorNote}>{lastError}</div> : null}
            <button
              type="button"
              className={styles.primaryButton}
              disabled={syncing}
              onClick={() => void runNow()}
            >
              {needsUnlock
                ? tx('解锁云端数据', 'Unlock cloud data')
                : syncing
                  ? tx('正在同步…', 'Syncing…')
                  : tx('立即同步', 'Sync now')}
            </button>
          </div>
        ) : null}
      </div>

      <div className={styles.card}>
        <div className={styles.row}>
          <div className={styles.rowText}>
            <span className={styles.rowLabel}>{tx('自动同步', 'Auto sync')}</span>
            <span className={styles.rowSub}>
              {tx('打开应用与回复结束后自动同步', 'Sync on launch and after replies finish')}
            </span>
          </div>
          <SettingsSwitch
            label={tx('自动同步', 'Auto sync')}
            checked={config.autoSync}
            onToggle={() => updateCloudSyncConfig({ autoSync: !config.autoSync })}
          />
        </div>
        <button
          type="button"
          className={styles.row}
          onClick={() =>
            guardLegacyMigration(tx('更换存储服务', 'Change storage backend'), onOpenBackend)
          }
        >
          <span className={styles.rowLabel}>{tx('存储服务', 'Storage service')}</span>
          <span className={styles.rowRight}>
            <span>{backendName}</span>
            <span className={styles.chevron} aria-hidden="true">
              <IconChevronRightOutline14 />
            </span>
          </span>
        </button>
        <button
          type="button"
          className={styles.row}
          onClick={() =>
            config.e2eeEnabled || needsUnlock
              ? onOpenEncryption()
              : guardLegacyMigration(tx('开启端到端加密', 'Enable encryption'), onOpenEncryption)
          }
        >
          <span className={styles.rowLabel}>{tx('端到端加密', 'End-to-end encryption')}</span>
          <span className={styles.rowRight}>
            <span
              className={clsx(
                needsUnlock
                  ? styles.valueAmber
                  : config.e2eeEnabled
                    ? styles.valueGreen
                    : undefined
              )}
            >
              {encryptionLabel}
            </span>
            <span className={styles.chevron} aria-hidden="true">
              <IconChevronRightOutline14 />
            </span>
          </span>
        </button>
      </div>

      <div className={styles.sectionTitle}>{tx('同步内容', 'Sync scope')}</div>
      <div className={styles.card}>
        <div className={styles.row}>
          <div className={styles.rowText}>
            <span className={styles.rowLabel}>{tx('聊天记录', 'Chat history')}</span>
            <span className={styles.rowSub}>
              {tx('跨设备合并对话与分支', 'Merge conversations and branches across devices')}
            </span>
          </div>
          <SettingsSwitch
            label={tx('聊天记录', 'Chat history')}
            checked={config.syncChats}
            onToggle={() => {
              const next = !config.syncChats
              if (next) {
                guardLegacyMigration(tx('开启聊天记录同步', 'Enable chat history sync'), () =>
                  updateCloudSyncConfig({ legacyMemoryRoot: false, syncChats: true })
                )
              } else {
                updateCloudSyncConfig({ syncChats: false, syncAttachments: false })
              }
            }}
          />
        </div>
        <div className={styles.row}>
          <div className={styles.rowText}>
            <span className={styles.rowLabel}>
              {tx('图片与文档附件', 'Images and documents')}
            </span>
            <span className={styles.rowSub}>{attachmentsSubtitle}</span>
          </div>
          <SettingsSwitch
            label={tx('图片与文档附件', 'Images and documents')}
            checked={config.syncChats && config.syncAttachments}
            disabled={!config.syncChats}
            onToggle={() =>
              updateCloudSyncConfig({ syncAttachments: !config.syncAttachments })
            }
          />
        </div>
        <div className={styles.row}>
          <div className={styles.rowText}>
            <span className={styles.rowLabel}>
              {tx('模型、指令与语音配置', 'Models, instructions, and voice')}
            </span>
            <span className={styles.rowSub}>{settingsSubtitle}</span>
          </div>
          <SettingsSwitch
            label={tx('模型、指令与语音配置', 'Models, instructions, and voice')}
            checked={config.syncSettings}
            onToggle={() => {
              const next = !config.syncSettings
              if (next) {
                guardLegacyMigration(tx('开启配置同步', 'Enable settings sync'), () =>
                  updateCloudSyncConfig({ legacyMemoryRoot: false, syncSettings: true })
                )
              } else {
                updateCloudSyncConfig({ syncSettings: false })
              }
            }}
          />
        </div>
        <div className={styles.row}>
          <div className={styles.rowText}>
            <span className={styles.rowLabel}>{tx('聊天记忆', 'Chat memory')}</span>
            <span className={styles.rowSub}>
              {tx('同步本地 Markdown 记忆笔记', 'Sync Markdown memory notes')}
            </span>
          </div>
          <SettingsSwitch
            label={tx('聊天记忆', 'Chat memory')}
            checked={config.syncMemory}
            onToggle={() => updateCloudSyncConfig({ syncMemory: !config.syncMemory })}
          />
        </div>
      </div>

      {pendingLegacyAction ? (
        <div className={styles.modalOverlay}>
          <section className={styles.confirmDialog} role="dialog" aria-modal="true">
            <div className={styles.cardHeading}>{pendingLegacyAction.label}</div>
            <div className={styles.cardIntro}>
              {tx(
                '即将切换为统一云同步目录结构。如果当前 GitHub 仓库仍与其他工具共享，建议先更换独立仓库或改用 S3 / WebDAV。',
                'This switches to the unified cloud sync layout. If your current GitHub repository is shared with other tools, consider using a separate repository or S3 / WebDAV.'
              )}
            </div>
            <div className={styles.confirmActions}>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => setPendingLegacyAction(null)}
              >
                {tx('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className={styles.primaryButton}
                onClick={() => {
                  const action = pendingLegacyAction.run
                  setPendingLegacyAction(null)
                  updateCloudSyncConfig({ legacyMemoryRoot: false })
                  action()
                }}
              >
                {tx('继续', 'Continue')}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  )
}

export const CloudSyncBackendView = ({
  variant,
  onSaved,
  onNeedsUnlock,
}: {
  variant: Variant
  onSaved: () => void
  onNeedsUnlock: () => void
}) => {
  const tx = useText()
  const initialConfig = useCloudSyncStore((state) => state.config)
  const initialSecrets = readSyncSecrets()

  const [backend, setBackend] = useState<SyncBackendKind>(initialConfig.backend)
  const [s3, setS3] = useState(initialConfig.s3)
  const [s3Secret, setS3Secret] = useState(initialSecrets.s3SecretAccessKey ?? '')
  const [webdav, setWebdav] = useState(initialConfig.webdav)
  const [webdavPassword, setWebdavPassword] = useState(initialSecrets.webdavPassword ?? '')
  const [github, setGithub] = useState(initialConfig.github)
  const [githubToken, setGithubToken] = useState(initialSecrets.githubToken ?? '')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)

  const applyS3Preset = (preset: S3PresetId) => {
    const def = S3_PRESETS[preset]
    setS3((current) => ({
      ...current,
      preset,
      region: def.region,
      pathStyle: def.pathStyle,
      prefix: current.prefix || def.prefix,
    }))
  }

  const applyWebdavPreset = (preset: WebdavPresetId) => {
    const def = WEBDAV_PRESETS[preset]
    setWebdav((current) => ({
      ...current,
      preset,
      url: preset === 'jianguoyun' ? def.url : current.url === WEBDAV_PRESETS.jianguoyun.url ? def.url : current.url,
      dir: current.dir || def.dir,
    }))
  }

  const draftConfig = {
    ...initialConfig,
    backend,
    s3,
    webdav,
    github,
  }
  const draftSecrets = {
    ...initialSecrets,
    s3SecretAccessKey: s3Secret,
    webdavPassword,
    githubToken,
  }

  const runTest = async () => {
    setBusy(true)
    setFeedback(null)
    try {
      const { detail } = await testCloudSyncConnection(draftConfig, draftSecrets)
      setFeedback({
        ok: true,
        text: tx('连接成功：{detail}', 'Connected: {detail}', { detail }),
      })
    } catch (error) {
      setFeedback({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    setBusy(true)
    setFeedback(null)
    try {
      const repoChanged =
        backend === 'github' &&
        (github.repo.trim() !== initialConfig.github.repo.trim() ||
          github.branch.trim() !== initialConfig.github.branch.trim())
      const clearLegacy =
        initialConfig.legacyMemoryRoot && (backend !== 'github' || repoChanged)

      writeSyncSecrets({
        s3SecretAccessKey: s3Secret,
        webdavPassword,
        githubToken,
      })
      const savedConfig = updateCloudSyncConfig({
        backend,
        s3,
        webdav,
        github,
        enabled: true,
        ...(clearLegacy ? { legacyMemoryRoot: false } : {}),
      })

      if (!shouldUseLegacyMemoryRoot(savedConfig)) {
        try {
          const res = await testCloudSyncConnection(savedConfig, readSyncSecrets())
          if (res.remoteVaultKey && useCloudSyncStore.getState().needsUnlock) {
            onNeedsUnlock()
            return
          }
        } catch {
          // 保存后即使网络暂不可达也允许退回主页再手动测试
        }
      }
      onSaved()
    } catch (error) {
      setFeedback({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={clsx(styles.container, variant === 'android' && styles.androidContainer)}>
      <div className={styles.segmented} role="tablist">
        {(
          [
            ['s3', 'S3 / R2'],
            ['webdav', 'WebDAV'],
            ['github', 'GitHub'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={backend === id}
            className={clsx(styles.segmentButton, backend === id && styles.segmentButtonActive)}
            onClick={() => {
              setBackend(id)
              setFeedback(null)
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {backend === 's3' ? (
        <div className={styles.cardPadded}>
          <div className={styles.pills}>
            {(
              [
                ['r2', 'Cloudflare R2'],
                ['oss', tx('阿里云 OSS', 'Alibaba OSS')],
                ['custom', tx('自定义 S3', 'Custom S3')],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={clsx(styles.pill, s3.preset === id && styles.pillActive)}
                onClick={() => applyS3Preset(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className={styles.field}>
            <span>Endpoint</span>
            <input
              className={styles.input}
              value={s3.endpoint}
              placeholder="https://xxx.r2.cloudflarestorage.com"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setS3((cur) => ({ ...cur, endpoint: e.target.value }))}
            />
          </label>
          <div className={styles.fieldRow}>
            <label className={styles.field}>
              <span>{tx('存储桶', 'Bucket')}</span>
              <input
                className={styles.input}
                value={s3.bucket}
                placeholder="elsewhere"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setS3((cur) => ({ ...cur, bucket: e.target.value }))}
              />
            </label>
            <label className={styles.field}>
              <span>{tx('区域', 'Region')}</span>
              <input
                className={styles.input}
                value={s3.region}
                placeholder="auto"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setS3((cur) => ({ ...cur, region: e.target.value }))}
              />
            </label>
          </div>
          <label className={styles.field}>
            <span>Access Key ID</span>
            <input
              className={styles.input}
              value={s3.accessKeyId}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setS3((cur) => ({ ...cur, accessKeyId: e.target.value }))}
            />
          </label>
          <label className={styles.field}>
            <span>Secret Access Key</span>
            <input
              className={styles.input}
              type="password"
              value={s3Secret}
              autoComplete="new-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setS3Secret(e.target.value)}
            />
          </label>
          <label className={styles.field}>
            <span>{tx('目录前缀', 'Prefix')}</span>
            <input
              className={styles.input}
              value={s3.prefix}
              placeholder="elsewhere/"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setS3((cur) => ({ ...cur, prefix: e.target.value }))}
            />
          </label>
          <div className={styles.switchRow}>
            <span>{tx('路径样式访问', 'Path-style access')}</span>
            <SettingsSwitch
              label={tx('路径样式访问', 'Path-style access')}
              checked={s3.pathStyle}
              onToggle={() => setS3((cur) => ({ ...cur, pathStyle: !cur.pathStyle }))}
            />
          </div>
        </div>
      ) : null}

      {backend === 'webdav' ? (
        <div className={styles.cardPadded}>
          <div className={styles.pills}>
            {(
              [
                ['jianguoyun', tx('坚果云', 'Jianguoyun')],
                ['nas', tx('飞牛 OS / NAS', 'fnOS / NAS')],
                ['custom', tx('自定义', 'Custom')],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={clsx(styles.pill, webdav.preset === id && styles.pillActive)}
                onClick={() => applyWebdavPreset(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className={styles.field}>
            <span>{tx('服务器地址', 'Server URL')}</span>
            <input
              className={styles.input}
              value={webdav.url}
              placeholder="https://dav.jianguoyun.com/dav/"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setWebdav((cur) => ({ ...cur, url: e.target.value }))}
            />
          </label>
          <label className={styles.field}>
            <span>{tx('用户名', 'Username')}</span>
            <input
              className={styles.input}
              value={webdav.username}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setWebdav((cur) => ({ ...cur, username: e.target.value }))}
            />
          </label>
          <label className={styles.field}>
            <span>{tx('应用密码', 'App password')}</span>
            <input
              className={styles.input}
              type="password"
              value={webdavPassword}
              autoComplete="new-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setWebdavPassword(e.target.value)}
            />
          </label>
          <label className={styles.field}>
            <span>{tx('同步目录', 'Sync directory')}</span>
            <input
              className={styles.input}
              value={webdav.dir}
              placeholder="/Elsewhere"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setWebdav((cur) => ({ ...cur, dir: e.target.value }))}
            />
          </label>
        </div>
      ) : null}

      {backend === 'github' ? (
        <div className={styles.cardPadded}>
          <label className={styles.field}>
            <span>{tx('私有仓库', 'Private repository')}</span>
            <input
              className={styles.input}
              value={github.repo}
              placeholder="owner/elsewhere-sync"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setGithub((cur) => ({ ...cur, repo: e.target.value }))}
            />
          </label>
          <label className={styles.field}>
            <span>{tx('分支', 'Branch')}</span>
            <input
              className={styles.input}
              value={github.branch}
              placeholder="main"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setGithub((cur) => ({ ...cur, branch: e.target.value }))}
            />
          </label>
          <label className={styles.field}>
            <span>Personal Access Token</span>
            <input
              className={styles.input}
              type="password"
              value={githubToken}
              placeholder="github_pat_…"
              autoComplete="new-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setGithubToken(e.target.value)}
            />
          </label>
          <div className={styles.amberBox}>
            {tx(
              '建议使用独立私有仓库，不要与代码项目混用。',
              'Use a dedicated private repository separate from code projects.'
            )}
          </div>
        </div>
      ) : null}

      <div className={styles.dualButtons}>
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={busy}
          onClick={() => void runTest()}
        >
          {tx('测试连接', 'Test connection')}
        </button>
        <button
          type="button"
          className={styles.primaryButton}
          disabled={busy}
          onClick={() => void save()}
        >
          {tx('保存', 'Save')}
        </button>
      </div>

      {feedback ? (
        <div className={feedback.ok ? styles.feedbackOk : styles.feedbackError}>
          {feedback.text}
        </div>
      ) : null}
    </div>
  )
}

export const CloudSyncEncryptionView = ({
  variant,
  onDone,
}: {
  variant: Variant
  onDone: () => void
}) => {
  const tx = useText()
  const config = useCloudSyncStore((state) => state.config)
  const needsUnlock = useCloudSyncStore((state) => state.needsUnlock)

  const [passphrase, setPassphrase] = useState('')
  const [confirmPass, setConfirmPass] = useState('')
  const [oldPass, setOldPass] = useState('')
  const [newPass, setNewPass] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirmDisable, setConfirmDisable] = useState(false)

  const strength = scorePassphrase(passphrase)

  const handleEnable = async () => {
    if (passphrase.length < 8) {
      setError(tx('同步口令至少需要 8 位字符', 'Passphrase must be at least 8 characters'))
      return
    }
    if (passphrase !== confirmPass) {
      setError(tx('两次输入的口令不一致', 'Passphrases do not match'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await enableCloudSyncE2ee(passphrase)
      onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleUnlock = async () => {
    if (!passphrase) {
      setError(tx('请输入同步口令', 'Enter your sync passphrase'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await unlockCloudSyncWithPassphrase(passphrase)
      onDone()
    } catch {
      setError(tx('口令不正确，请重新输入', 'Incorrect passphrase, please try again'))
    } finally {
      setBusy(false)
    }
  }

  const handleChangePassphrase = async () => {
    if (!oldPass) {
      setError(tx('请输入当前口令', 'Enter current passphrase'))
      return
    }
    if (newPass.length < 8) {
      setError(tx('新口令至少需要 8 位字符', 'New passphrase must be at least 8 characters'))
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await changeCloudSyncPassphrase(oldPass, newPass)
      setOldPass('')
      setNewPass('')
      setNotice(tx('同步口令已更新', 'Sync passphrase updated'))
    } catch {
      setError(tx('当前口令不正确', 'Current passphrase is incorrect'))
    } finally {
      setBusy(false)
    }
  }

  const handleDisable = async () => {
    setBusy(true)
    setError(null)
    try {
      await disableCloudSyncE2ee()
      setConfirmDisable(false)
      onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (needsUnlock) {
    return (
      <div className={clsx(styles.container, variant === 'android' && styles.androidContainer)}>
        <div className={styles.cardPadded}>
          <div className={styles.cardHeading}>
            {tx('检测到已加密的云端数据', 'Encrypted cloud data detected')}
          </div>
          <div className={styles.cardIntro}>
            {tx(
              '输入你在其他设备设置的同步口令，即可解密并合并云端对话与配置。',
              'Enter the sync passphrase set on another device to decrypt and merge your data.'
            )}
          </div>
          <label className={styles.field}>
            <span>{tx('同步口令', 'Sync passphrase')}</span>
            <input
              className={clsx(styles.input, error && styles.inputInvalid)}
              type="password"
              value={passphrase}
              autoComplete="off"
              onChange={(e) => {
                setPassphrase(e.target.value)
                setError(null)
              }}
            />
          </label>
          {error ? <div className={styles.feedbackError}>{error}</div> : null}
          <button
            type="button"
            className={styles.primaryButton}
            disabled={busy || !passphrase}
            onClick={() => void handleUnlock()}
          >
            {busy ? tx('正在解锁…', 'Unlocking…') : tx('解锁并同步', 'Unlock & sync')}
          </button>
        </div>
      </div>
    )
  }

  if (config.e2eeEnabled) {
    return (
      <div className={clsx(styles.container, variant === 'android' && styles.androidContainer)}>
        <div className={styles.greenStatusCard}>
          <IconCheckOutline16 />
          <span>{tx('端到端加密已开启', 'End-to-end encryption enabled')}</span>
        </div>

        <div className={styles.cardPadded}>
          <div className={styles.cardHeading}>{tx('修改同步口令', 'Change sync passphrase')}</div>
          <label className={styles.field}>
            <span>{tx('当前口令', 'Current passphrase')}</span>
            <input
              className={styles.input}
              type="password"
              value={oldPass}
              autoComplete="off"
              onChange={(e) => setOldPass(e.target.value)}
            />
          </label>
          <label className={styles.field}>
            <span>{tx('新口令（至少 8 位）', 'New passphrase (8+ characters)')}</span>
            <input
              className={styles.input}
              type="password"
              value={newPass}
              autoComplete="off"
              onChange={(e) => setNewPass(e.target.value)}
            />
          </label>
          {error ? <div className={styles.feedbackError}>{error}</div> : null}
          {notice ? <div className={styles.feedbackOk}>{notice}</div> : null}
          <button
            type="button"
            className={styles.primaryButton}
            disabled={busy || !oldPass || newPass.length < 8}
            onClick={() => void handleChangePassphrase()}
          >
            {busy ? tx('正在更新…', 'Updating…') : tx('更新口令', 'Update passphrase')}
          </button>
        </div>

        <button
          type="button"
          className={styles.dangerCardButton}
          disabled={busy}
          onClick={() => setConfirmDisable(true)}
        >
          {tx('关闭端到端加密', 'Turn off encryption')}
        </button>

        {confirmDisable ? (
          <div className={styles.modalOverlay}>
            <section className={styles.confirmDialog} role="dialog" aria-modal="true">
              <div className={styles.cardHeading}>{tx('关闭端到端加密', 'Turn off encryption')}</div>
              <div className={styles.cardIntro}>
                {tx(
                  '关闭后将删除云端加密凭据并以明文保存对话与非敏感配置，API Key 将不再上传到云端。',
                  'Turning off encryption deletes cloud credentials and stores chats and non-sensitive settings unencrypted. API keys will no longer be uploaded.'
                )}
              </div>
              <div className={styles.confirmActions}>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  disabled={busy}
                  onClick={() => setConfirmDisable(false)}
                >
                  {tx('取消', 'Cancel')}
                </button>
                <button
                  type="button"
                  className={styles.primaryButton}
                  disabled={busy}
                  onClick={() => void handleDisable()}
                >
                  {tx('确认关闭', 'Turn off')}
                </button>
              </div>
            </section>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className={clsx(styles.container, variant === 'android' && styles.androidContainer)}>
      <div className={styles.cardPadded}>
        <div className={styles.cardHeading}>{tx('设置同步口令', 'Set sync passphrase')}</div>
        <div className={styles.cardIntro}>
          {tx(
            '开启后，你的对话记录、附件、记忆与 API Key 都会在上传前完成本地加密。',
            'When enabled, your chats, attachments, memory, and API keys are encrypted locally before upload.'
          )}
        </div>
        <label className={styles.field}>
          <span>{tx('同步口令（至少 8 位）', 'Sync passphrase (8+ characters)')}</span>
          <input
            className={styles.input}
            type="password"
            value={passphrase}
            autoComplete="off"
            onChange={(e) => {
              setPassphrase(e.target.value)
              setError(null)
            }}
          />
        </label>
        <div className={styles.strengthBars} aria-hidden="true">
          <span
            className={clsx(
              styles.strengthBar,
              strength === 1 && styles.strengthWeak,
              strength === 2 && styles.strengthMedium,
              strength === 3 && styles.strengthStrong
            )}
          />
          <span
            className={clsx(
              styles.strengthBar,
              strength === 2 && styles.strengthMedium,
              strength === 3 && styles.strengthStrong
            )}
          />
          <span className={clsx(styles.strengthBar, strength === 3 && styles.strengthStrong)} />
        </div>
        <label className={styles.field}>
          <span>{tx('确认口令', 'Confirm passphrase')}</span>
          <input
            className={styles.input}
            type="password"
            value={confirmPass}
            autoComplete="off"
            onChange={(e) => {
              setConfirmPass(e.target.value)
              setError(null)
            }}
          />
        </label>
        <div className={styles.amberBox}>
          {tx(
            '口令不会上传，遗忘后无法解密云端数据。',
            'Your passphrase is never uploaded. If forgotten, cloud data cannot be decrypted.'
          )}
        </div>
        {error ? <div className={styles.feedbackError}>{error}</div> : null}
        <button
          type="button"
          className={styles.primaryButton}
          disabled={busy || passphrase.length < 8 || confirmPass.length < 8}
          onClick={() => void handleEnable()}
        >
          {busy ? tx('正在启用…', 'Enabling…') : tx('启用端到端加密', 'Enable encryption')}
        </button>
      </div>
    </div>
  )
}

export const CloudSyncSettings = () => {
  const tx = useText()
  const needsUnlock = useCloudSyncStore((state) => state.needsUnlock)
  const [view, setView] = useState<'home' | 'backend' | 'encryption'>('home')

  if (view === 'backend') {
    return (
      <>
        <div className={styles.topBar}>
          <button type="button" className={styles.backButton} onClick={() => setView('home')}>
            ‹ {tx('返回', 'Back')}
          </button>
          <span className={styles.topBarTitle}>{tx('存储服务', 'Storage service')}</span>
        </div>
        <CloudSyncBackendView
          variant="web"
          onSaved={() => setView('home')}
          onNeedsUnlock={() => setView('encryption')}
        />
      </>
    )
  }

  if (view === 'encryption') {
    return (
      <>
        <div className={styles.topBar}>
          <button type="button" className={styles.backButton} onClick={() => setView('home')}>
            ‹ {tx('返回', 'Back')}
          </button>
          <span className={styles.topBarTitle}>
            {needsUnlock
              ? tx('解锁云端数据', 'Unlock cloud data')
              : tx('端到端加密', 'End-to-end encryption')}
          </span>
        </div>
        <CloudSyncEncryptionView variant="web" onDone={() => setView('home')} />
      </>
    )
  }

  return (
    <CloudSyncHomeView
      variant="web"
      onOpenBackend={() => setView('backend')}
      onOpenEncryption={() => setView('encryption')}
    />
  )
}

export const CloudSyncRestoreDialog = ({ onClose }: { onClose: () => void }) => {
  const tx = useText()
  const [step, setStep] = useState<'backend' | 'unlock'>('backend')
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const runInitialPull = async () => {
    setSyncing(true)
    setError(null)
    try {
      const result = await triggerManualSync()
      if (result.status === 'needs_unlock') {
        setStep('unlock')
        return
      }
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSyncing(false)
    }
  }

  return (
    <Modal
      title={
        step === 'unlock'
          ? tx('解锁云端数据', 'Unlock cloud data')
          : tx('从云同步恢复', 'Restore from cloud sync')
      }
      closable
      className={styles.restoreModal}
      onClose={onClose}
    >
      {step === 'backend' ? (
        <>
          <CloudSyncBackendView
            variant="web"
            onSaved={() => void runInitialPull()}
            onNeedsUnlock={() => setStep('unlock')}
          />
          {syncing ? (
            <div className={styles.cardIntro}>{tx('正在拉取云端数据…', 'Restoring cloud data…')}</div>
          ) : null}
          {error ? <div className={styles.feedbackError}>{error}</div> : null}
        </>
      ) : (
        <CloudSyncEncryptionView variant="web" onDone={onClose} />
      )}
    </Modal>
  )
}
