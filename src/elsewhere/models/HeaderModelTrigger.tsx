import clsx from 'clsx'
import { android } from '../../app/android.js'
import { IconChevronDownOutline14 } from '../../components/base/icons.js'
import { useChatStore } from '../../services/chat/store.js'
import { useText } from '../text.js'
import { resolveEffectivePrompt, useSystemPrompts } from '../prompts/config.js'
import { useCloudSyncStore } from '../sync/config.js'
import { useModelProviders } from './config.js'
import { openModelDrawer, useDraftSessionConfig } from './sessionDrawerState.js'
import styles from './HeaderModelTrigger.module.css'

const useCurrentTriggerSubtitle = (): string => {
  const activeId = useChatStore((state) => state.activeId)
  const session = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
      ? state.sessionCache[state.activeId]
      : undefined
  )
  const draftPromptOverride = useDraftSessionConfig((state) => state.promptOverride)
  const providers = useModelProviders((state) => state.providers)
  const activeModel = useModelProviders((state) => state.activeModel)
  const presets = useSystemPrompts((state) => state.presets)
  const defaultPresetId = useSystemPrompts((state) => state.defaultPresetId)

  const provider = providers.find((item) => item.id === activeModel.providerId)
  const model = provider?.models.find((item) => item.id === activeModel.modelId)
  const modelLabel = model?.label || activeModel.modelId || 'DeepSeek Flash'

  const effectiveOverride = activeId !== null ? session?.promptOverride : draftPromptOverride
  const { preset } = resolveEffectivePrompt(presets, defaultPresetId, effectiveOverride)
  return preset ? `${modelLabel} · ${preset.name}` : modelLabel
}

const SyncingIndicator = () => (
  <span className={styles.syncIndicator} aria-hidden="true">
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.66" />
      <path d="M13.75 2.5v2.75H11" />
    </svg>
  </span>
)

export const HeaderModelTrigger = ({ title }: { title?: string }) => {
  const tx = useText()
  const subtitle = useCurrentTriggerSubtitle()
  const syncing = useCloudSyncStore((state) => state.syncing)
  const ariaLabel = tx(
    '切换模型或会话设置（当前：{subtitle}）',
    'Switch model or session settings ({subtitle})',
    { subtitle }
  )

  if (title === undefined) {
    return (
      <div className={styles.centerSlot} data-side-shift={android ? 'edge' : undefined}>
        <button
          type="button"
          className={styles.pillButton}
          aria-label={ariaLabel}
          onClick={() => openModelDrawer('model')}
        >
          <span className={styles.pillText}>{subtitle}</span>
          {syncing ? <SyncingIndicator /> : null}
          <span className={styles.chevron} aria-hidden="true">
            <IconChevronDownOutline14 />
          </span>
        </button>
      </div>
    )
  }

  return (
    <div className={styles.centerSlot} data-side-shift={android ? 'edge' : undefined}>
      <button
        type="button"
        className={styles.sessionButton}
        aria-label={ariaLabel}
        onClick={() => openModelDrawer('model')}
      >
        <span className={styles.sessionTitle}>{title}</span>
        <span className={styles.sessionSubRow}>
          <span className={styles.sessionSubText}>{subtitle}</span>
          {syncing ? <SyncingIndicator /> : null}
          <span className={styles.chevron} aria-hidden="true">
            <IconChevronDownOutline14 />
          </span>
        </span>
      </button>
    </div>
  )
}

export const DesktopModelTrigger = ({ className }: { className?: string }) => {
  const tx = useText()
  const subtitle = useCurrentTriggerSubtitle()
  const syncing = useCloudSyncStore((state) => state.syncing)
  const ariaLabel = tx(
    '切换模型或会话设置（当前：{subtitle}）',
    'Switch model or session settings ({subtitle})',
    { subtitle }
  )

  return (
    <button
      type="button"
      className={clsx(styles.desktopTrigger, className)}
      aria-label={ariaLabel}
      onClick={() => openModelDrawer('model')}
    >
      <span className={styles.pillText}>{subtitle}</span>
      {syncing ? <SyncingIndicator /> : null}
      <span className={styles.chevron} aria-hidden="true">
        <IconChevronDownOutline14 />
      </span>
    </button>
  )
}
