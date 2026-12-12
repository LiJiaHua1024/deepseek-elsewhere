import { isNetworkLikeError } from './backends/errors.js'
import { isBackendConfigured, useCloudSyncStore } from './config.js'
import { runCloudSync, type CloudSyncRunResult } from './engine.js'
import { onSyncLocalChange } from './events.js'
import { migrateLegacyMemoryGithubSync } from './migration.js'

const LOCAL_DEBOUNCE_MS = 3_000
const FOREGROUND_COOLDOWN_MS = 30_000
const BACKOFF_STEPS_MS = [10_000, 30_000, 120_000, 300_000]

let initialized = false
let runningPromise: Promise<CloudSyncRunResult> | null = null
let pendingRerun = false
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let backoffIndex = 0
let dirty = false
let lastAutoSuccessAt = 0

const canAutoSync = () => {
  const { config, needsUnlock } = useCloudSyncStore.getState()
  return config.enabled && config.autoSync && !needsUnlock && isBackendConfigured(config)
}

const clearRetryTimer = () => {
  if (retryTimer !== null) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

const scheduleBackoffRetry = () => {
  clearRetryTimer()
  const delay = BACKOFF_STEPS_MS[Math.min(backoffIndex, BACKOFF_STEPS_MS.length - 1)]
  backoffIndex = Math.min(backoffIndex + 1, BACKOFF_STEPS_MS.length - 1)
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (canAutoSync()) {
      void executeSync(false)
    }
  }, delay)
}

const executeSync = async (manual: boolean): Promise<CloudSyncRunResult> => {
  if (runningPromise) {
    pendingRerun = true
    return runningPromise
  }
  if (manual) {
    backoffIndex = 0
    clearRetryTimer()
  }
  const task = (async (): Promise<CloudSyncRunResult> => {
    try {
      const result = await runCloudSync()
      if (result.status === 'synced') {
        backoffIndex = 0
        dirty = false
        lastAutoSuccessAt = Date.now()
      }
      return result
    } catch (error) {
      if (!manual && isNetworkLikeError(error)) {
        dirty = true
        scheduleBackoffRetry()
        return { status: 'skipped' }
      }
      throw error
    } finally {
      runningPromise = null
      if (pendingRerun) {
        pendingRerun = false
        if (manual || canAutoSync()) {
          void executeSync(false).catch(() => {})
        }
      }
    }
  })()
  runningPromise = task
  return task
}

export const triggerManualSync = (): Promise<CloudSyncRunResult> => executeSync(true)

export const triggerAutoSync = () => {
  if (!canAutoSync()) {
    return
  }
  void executeSync(false).catch(() => {})
}

export const scheduleDebouncedSync = () => {
  dirty = true
  if (!canAutoSync()) {
    return
  }
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    triggerAutoSync()
  }, LOCAL_DEBOUNCE_MS)
}

export const notifyAppChatReady = () => {
  triggerAutoSync()
}

export const initCloudSync = (): (() => void) | undefined => {
  migrateLegacyMemoryGithubSync()
  if (initialized) {
    return undefined
  }
  initialized = true

  const unsubChange = onSyncLocalChange(() => {
    scheduleDebouncedSync()
  })

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return () => {
      unsubChange()
      initialized = false
    }
  }

  const onForeground = () => {
    if (document.visibilityState === 'visible') {
      if (Date.now() - lastAutoSuccessAt >= FOREGROUND_COOLDOWN_MS) {
        triggerAutoSync()
      }
    }
  }

  const onFocus = () => {
    if (Date.now() - lastAutoSuccessAt >= FOREGROUND_COOLDOWN_MS) {
      triggerAutoSync()
    }
  }

  const onOnline = () => {
    const { lastError } = useCloudSyncStore.getState()
    if (dirty || lastError) {
      backoffIndex = 0
      clearRetryTimer()
      triggerAutoSync()
    }
  }

  document.addEventListener('visibilitychange', onForeground)
  window.addEventListener('focus', onFocus)
  window.addEventListener('online', onOnline)

  return () => {
    unsubChange()
    document.removeEventListener('visibilitychange', onForeground)
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('online', onOnline)
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    clearRetryTimer()
    initialized = false
  }
}
