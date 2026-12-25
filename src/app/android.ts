import { readBlobChunks } from '../utils/blob.js'
import { createId } from '../utils/id.js'

export type AndroidBridge = {
  statusInset: () => number
  buttonNavigationInset: () => number
  systemFontScale: () => number
  openAppPermissions: () => void
  updateStatus: () => string
  checkForUpdate: () => void
  installUpdate: () => void
  getMusicVolume?: () => number
  openSourcePage: (
    url: string,
    dark: boolean,
    closeLabel: string,
    browserLabel: string,
    loadingLabel: string,
    errorLabel: string,
    retryLabel: string
  ) => void
  readApiKey: () => string | null
  writeApiKey: (value: string | null) => boolean
  readChatConfig: () => string | null
  writeChatConfig: (value: string | null) => boolean
  readProviderSecrets?: () => string | null
  writeProviderSecrets?: (value: string | null) => boolean
  readMemorySyncSecret?: () => string | null
  writeMemorySyncSecret?: (value: string | null) => boolean
  readSyncSecrets?: () => string | null
  writeSyncSecrets?: (value: string | null) => boolean
  readVoiceSecrets?: () => string | null
  writeVoiceSecrets?: (value: string | null) => boolean
  beginEdgeTts?: (requestId: string, payload: string) => boolean
  cancelEdgeTts?: (requestId: string) => void
  fetchEdgeVoices?: (requestId: string) => boolean
  listSystemTtsVoices?: (requestId: string) => void
  speakSystemTts?: (utteranceId: string, text: string, voiceId: string, rate: number) => void
  stopSystemTts?: () => void
  isSystemAsrAvailable?: () => boolean
  startSystemAsr?: (langTag: string) => void
  stopSystemAsr?: () => void
  cancelSystemAsr?: () => void
  systemAsrLevel?: () => number
  beginAsrUpload?: (requestId: string, payload: string) => boolean
  beginChatRequest: (endpoint: string, format: string, body: string) => string | null
  cancelChatRequest: (id: string) => void
  beginHttpRequest?: (requestId: string, payload: string) => boolean
  cancelHttpRequest?: (requestId: string) => void
  beginHttpStream?: (streamId: string, payload: string) => boolean
  cancelHttpStream?: (streamId: string) => void
  getPyodideStatus?: () => string
  beginPyodideDownload?: () => void
  cancelPyodideDownload?: () => void
  clearPyodideCache?: () => boolean
  ensurePyodideFiles?: (requestId: string, filesJsonArray: string) => boolean
  cancelPyodideFiles?: (requestId: string) => void
  requestOfficialBalance?: (requestId: string) => void
  readAccountProfile: () => string | null
  writeAccountProfile: (value: string | null) => boolean
  setDarkBars: (dark: boolean) => void
  setHandlesBack: (handlesBack: boolean) => void
  setBackPreviewEnabled: (enabled: boolean) => void
  setImageViewerFullscreen: (fullscreen: boolean) => void
  requestRecentPhotos: () => void
  prefetchRecentPhotos: () => void
  requestHistoryExport: (name: string) => void
  writeHistoryExport: (bytes: string) => boolean
  finishHistoryExport: () => boolean
  chatStorage?: (method: string, payload: string) => string
  chatStorageAsync?: (id: string, method: string, payload: string) => void
  chatStorageAppendAsync?: (id: string, object: string, data: string) => void
  chatStorageAppendTextAsync?: (id: string, object: string, data: string) => void
  chatStorageWriteSessionAsync?: (id: string, metaJson: string, sessionJson: string) => void
  shadowList?: (dir: 'sessions' | 'files') => string | null
  shadowReadChunk?: (path: string, offset: number) => string | null
  shadowClearAll?: () => boolean
  requestImageSavePermission?: () => void
  beginImageSave: (name: string, mime: string) => boolean
  writeImageSave: (bytes: string) => boolean
  finishImageSave: (keep: boolean) => boolean
  beginShareCapture: (requestId: string, html: string, bgColor: string, widthCssPx: number) => void
  cancelShareCapture: (requestId: string) => void
  saveCapturedShareImage: (token: string, fileName: string) => void
  shareCapturedShareImage: (token: string, title: string) => void
  discardCapturedShareImage: (token: string) => void
  requestRecording: () => void
  finishRecording: (keep: boolean) => boolean
  recordingLevel: () => number
  setSelectionExclusion?: (
    startLeft: number,
    startTop: number,
    startRight: number,
    startBottom: number,
    endLeft: number,
    endTop: number,
    endRight: number,
    endBottom: number,
    active: boolean
  ) => void
  syncKeepAlive?: (payloadJson: string) => void
  notifyBackgroundEvent?: (payloadJson: string) => void
  clearSessionNotification?: (sessionId: string) => void
  requestNotificationPermission?: () => void
  areNotificationsEnabled?: () => boolean
  isIgnoringBatteryOptimizations?: () => boolean
  openBatteryOptimizationSettings?: () => void
}

export const android =
  typeof window === 'undefined'
    ? undefined
    : (window as Window & { DeepSeekAndroid?: AndroidBridge }).DeepSeekAndroid

export type NativeHttpRequestOptions = {
  url: string
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'MKCOL'
  headers?: Record<string, string>
  body?: string
  bodyBase64?: string
  responseEncoding?: 'text' | 'base64'
  timeoutMs?: number
}

export type NativeHttpResponse = {
  ok: boolean
  status: number
  contentType: string
  headers?: Record<string, string>
  text: string
  bodyBase64?: string
  truncated?: boolean
  error?: string
}

export type NativeHttpStreamResponse = {
  ok: boolean
  status: number
  contentType: string
  headers: Record<string, string>
  body: ReadableStream<Uint8Array> | null
}

export type NativePyodideStatus = {
  version: string
  installed: boolean
  downloading: boolean
  progress: number
  downloadedBytes: number
  totalBytes: number
  cachedBytes: number
  error: string
}

const normalizeResponseHeaders = (raw: unknown): Record<string, string> => {
  if (!raw || typeof raw !== 'object') {
    return {}
  }
  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      normalized[key.toLowerCase()] = value
    }
  }
  return normalized
}

export const httpRequest = (
  options: NativeHttpRequestOptions,
  signal?: AbortSignal
): Promise<NativeHttpResponse> => {
  const device = android
  if (!device?.beginHttpRequest) {
    return Promise.reject(new Error('Android HTTP bridge is unavailable'))
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  const requestId = createId()
  return new Promise<NativeHttpResponse>((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('android-http-response', onResponse)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      device.cancelHttpRequest?.(requestId)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const onResponse = (event: Event) => {
      const detail = (event as CustomEvent<NativeHttpResponse & { id?: string }>).detail
      if (detail?.id !== requestId) {
        return
      }
      cleanup()
      resolve({
        ok: Boolean(detail.ok),
        status: typeof detail.status === 'number' ? detail.status : 0,
        contentType: typeof detail.contentType === 'string' ? detail.contentType : '',
        headers: normalizeResponseHeaders(detail.headers),
        text: typeof detail.text === 'string' ? detail.text : '',
        ...(typeof detail.bodyBase64 === 'string' ? { bodyBase64: detail.bodyBase64 } : {}),
        truncated: Boolean(detail.truncated),
        ...(typeof detail.error === 'string' && detail.error ? { error: detail.error } : {}),
      })
    }
    window.addEventListener('android-http-response', onResponse)
    signal?.addEventListener('abort', onAbort, { once: true })
    const started = device.beginHttpRequest?.(requestId, JSON.stringify(options))
    if (!started) {
      cleanup()
      reject(new Error('Unable to start Android HTTP request'))
    }
  })
}

type NativeHttpStreamEvent = { id?: string } & (
  | { type: 'headers'; status: number; contentType?: string; headers?: Record<string, string> }
  | { type: 'data'; bytes: string }
  | { type: 'end' }
  | { type: 'error'; message?: string }
)

export const httpStream = (
  options: NativeHttpRequestOptions,
  signal?: AbortSignal
): { response: Promise<NativeHttpStreamResponse>; close: () => void } => {
  const device = android
  if (!device?.beginHttpStream) {
    return {
      response: Promise.reject(new Error('Android HTTP stream bridge is unavailable')),
      close: () => {},
    }
  }
  if (signal?.aborted) {
    return {
      response: Promise.reject(
        signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      ),
      close: () => {},
    }
  }

  let activeId: string | null = createId()
  let headersReceived = false
  let settled = false
  let receiver: ReadableStreamDefaultController<Uint8Array> | null = null
  let resolvePromise: (res: NativeHttpStreamResponse) => void = () => {}
  let rejectPromise: (err: unknown) => void = () => {}

  const response = new Promise<NativeHttpStreamResponse>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })

  const close = () => {
    window.removeEventListener('android-http-stream', onEvent)
    signal?.removeEventListener('abort', onAbort)
    if (activeId) {
      const idToCancel = activeId
      activeId = null
      device.cancelHttpStream?.(idToCancel)
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      receiver = controller
    },
    cancel: () => {
      close()
    },
  })

  const fail = (error: unknown) => {
    if (settled && !headersReceived) {
      return
    }
    close()
    if (headersReceived) {
      try {
        receiver?.error(error)
      } catch {
        // Stream may already be closed
      }
    } else if (!settled) {
      settled = true
      rejectPromise(error)
    }
  }

  const onAbort = () =>
    fail(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))

  const onEvent = (event: Event) => {
    const detail = (event as CustomEvent<NativeHttpStreamEvent>).detail
    if (!detail || !activeId || detail.id !== activeId) {
      return
    }
    switch (detail.type) {
      case 'headers': {
        headersReceived = true
        settled = true
        const headers = normalizeResponseHeaders(detail.headers)
        const contentType =
          typeof detail.contentType === 'string'
            ? detail.contentType
            : (headers['content-type'] ?? '')
        const status = typeof detail.status === 'number' ? detail.status : 0
        const hasNoBody = status === 204 || status === 205
        resolvePromise({
          ok: status >= 200 && status < 300,
          status,
          contentType,
          headers,
          body: hasNoBody ? null : stream,
        })
        if (hasNoBody) {
          close()
        }
        break
      }
      case 'data': {
        if (!detail.bytes || !receiver) {
          return
        }
        const binary = atob(detail.bytes)
        const chunk = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) {
          chunk[i] = binary.charCodeAt(i)
        }
        receiver.enqueue(chunk)
        break
      }
      case 'end': {
        close()
        try {
          receiver?.close()
        } catch {
          // Stream already closed
        }
        break
      }
      case 'error': {
        fail(new Error(detail.message || 'HTTP stream failed'))
        break
      }
    }
  }

  window.addEventListener('android-http-stream', onEvent)
  signal?.addEventListener('abort', onAbort, { once: true })
  const started = device.beginHttpStream(activeId, JSON.stringify(options))
  if (!started) {
    fail(new Error('Unable to start Android HTTP stream'))
  }
  return { response, close }
}

export const ensureAndroidPyodideFiles = (
  files: readonly string[],
  signal?: AbortSignal
): Promise<void> => {
  const device = android
  if (!device?.ensurePyodideFiles) {
    return Promise.resolve()
  }
  if (files.length === 0) {
    return Promise.resolve()
  }
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    )
  }
  const requestId = createId()
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('android-pyodide-files', onDone)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      device.cancelPyodideFiles?.(requestId)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const onDone = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; ok?: boolean; error?: string }>).detail
      if (detail?.id !== requestId) {
        return
      }
      cleanup()
      if (detail.ok) {
        resolve()
      } else {
        reject(new Error(detail.error || 'Failed to download Python package'))
      }
    }
    window.addEventListener('android-pyodide-files', onDone)
    signal?.addEventListener('abort', onAbort, { once: true })
    const started = device.ensurePyodideFiles?.(requestId, JSON.stringify(files))
    if (!started) {
      cleanup()
      reject(new Error('Unable to start Python package download'))
    }
  })
}

const writeAndroidBlob = async (blob: Blob, append: (base64: string) => boolean) => {
  const chunkSize = 32768
  for await (const chunk of readBlobChunks(blob)) {
    for (let offset = 0; offset < chunk.length; offset += chunkSize) {
      const base64 = btoa(String.fromCharCode(...chunk.subarray(offset, offset + chunkSize)))
      if (!append(base64)) {
        throw new Error('Unable to write the file')
      }
    }
  }
}

export const saveAndroidHistory = async (name: string, blob: Blob): Promise<boolean> => {
  const device = android
  if (!device) {
    return false
  }
  const status = await new Promise<string>((resolve) => {
    window.addEventListener(
      'android-export',
      (event) => resolve((event as CustomEvent<string>).detail),
      { once: true }
    )
    device.requestHistoryExport(name)
  })
  if (status === 'cancelled') {
    return false
  }
  if (status !== 'ready') {
    throw new Error('Unable to open the export document')
  }
  let closed = false
  try {
    await writeAndroidBlob(blob, (base64) => device.writeHistoryExport(base64))
    closed = device.finishHistoryExport()
    if (!closed) {
      throw new Error('Unable to close the export document')
    }
    return true
  } finally {
    if (!closed) {
      device.finishHistoryExport()
    }
  }
}

const ensureAndroidImageSavePermission = async (device: AndroidBridge) => {
  if (!device.requestImageSavePermission) {
    return
  }
  const status = await new Promise<string>((resolve) => {
    window.addEventListener(
      'android-image-save-permission',
      (event) => resolve((event as CustomEvent<string>).detail),
      { once: true }
    )
    device.requestImageSavePermission?.()
  })
  if (status !== 'granted') {
    throw new Error('Permission denied')
  }
}

export const saveAndroidImage = async (name: string, blob: Blob) => {
  const device = android
  if (!device) {
    throw new Error('Unable to create the image')
  }
  await ensureAndroidImageSavePermission(device)
  if (!device.beginImageSave(name, blob.type)) {
    throw new Error('Unable to create the image')
  }
  try {
    await writeAndroidBlob(blob, (base64) => device.writeImageSave(base64))
  } catch (error) {
    device.finishImageSave(false)
    throw error
  }
  if (!device.finishImageSave(true)) {
    throw new Error('Unable to save the image')
  }
}

const decodeBase64Bytes = (base64: string): Uint8Array => {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export const synthesizeAndroidEdgeTts = (
  options: { text: string; voice: string; rate: string },
  signal?: AbortSignal
): Promise<Uint8Array> => {
  const device = android
  if (!device?.beginEdgeTts) {
    return Promise.reject(new Error('Android Edge speech bridge is unavailable'))
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  const requestId = createId()
  return new Promise<Uint8Array>((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('android-edge-tts', onEvent)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      device.cancelEdgeTts?.(requestId)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const onEvent = (event: Event) => {
      const detail = (
        event as CustomEvent<{ id?: string; type?: string; bytes?: string; message?: string }>
      ).detail
      if (detail?.id !== requestId) {
        return
      }
      cleanup()
      if (detail.type === 'audio' && typeof detail.bytes === 'string') {
        resolve(decodeBase64Bytes(detail.bytes))
      } else {
        reject(new Error(detail.message || 'Edge speech synthesis failed'))
      }
    }
    window.addEventListener('android-edge-tts', onEvent)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (!device.beginEdgeTts?.(requestId, JSON.stringify(options))) {
      cleanup()
      reject(new Error('Unable to start Edge speech synthesis'))
    }
  })
}

export const fetchAndroidEdgeVoices = (signal?: AbortSignal): Promise<string> => {
  const device = android
  if (!device?.fetchEdgeVoices) {
    return Promise.reject(new Error('Android Edge voice list bridge is unavailable'))
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  const requestId = createId()
  return new Promise<string>((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('android-edge-voices', onEvent)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      device.cancelEdgeTts?.(requestId)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const onEvent = (event: Event) => {
      const detail = (
        event as CustomEvent<{ id?: string; ok?: boolean; text?: string; error?: string }>
      ).detail
      if (detail?.id !== requestId) {
        return
      }
      cleanup()
      if (detail.ok && typeof detail.text === 'string') {
        resolve(detail.text)
      } else {
        reject(new Error(detail.error || 'Failed to load Edge voice list'))
      }
    }
    window.addEventListener('android-edge-voices', onEvent)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (!device.fetchEdgeVoices?.(requestId)) {
      cleanup()
      reject(new Error('Unable to start Edge voice list request'))
    }
  })
}

export type NativeSystemVoiceRaw = {
  id: string
  name: string
  locale: string
  network?: boolean
}

export const listAndroidSystemVoices = (
  signal?: AbortSignal
): Promise<NativeSystemVoiceRaw[]> => {
  const device = android
  if (!device?.listSystemTtsVoices) {
    return Promise.reject(new Error('Android system speech bridge is unavailable'))
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  const requestId = createId()
  return new Promise<NativeSystemVoiceRaw[]>((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('android-system-tts-voices', onEvent)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const onEvent = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          id?: string
          ok?: boolean
          voices?: NativeSystemVoiceRaw[]
          error?: string
        }>
      ).detail
      if (detail?.id !== requestId) {
        return
      }
      cleanup()
      if (detail.ok && Array.isArray(detail.voices)) {
        resolve(detail.voices)
      } else {
        reject(new Error(detail.error || 'Unable to list system voices'))
      }
    }
    window.addEventListener('android-system-tts-voices', onEvent)
    signal?.addEventListener('abort', onAbort, { once: true })
    device.listSystemTtsVoices?.(requestId)
  })
}

export const speakAndroidSystemTts = (
  options: { text: string; voiceId: string; rate: number },
  signal?: AbortSignal,
  onStart?: () => void
): Promise<void> => {
  const device = android
  if (!device?.speakSystemTts) {
    return Promise.reject(new Error('Android system speech bridge is unavailable'))
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  const utteranceId = createId()
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('android-system-tts', onEvent)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      device.stopSystemTts?.()
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const onEvent = (event: Event) => {
      const detail = (
        event as CustomEvent<{ id?: string; type?: string; message?: string }>
      ).detail
      if (detail?.id !== utteranceId) {
        return
      }
      if (detail.type === 'start') {
        onStart?.()
        return
      }
      cleanup()
      if (detail.type === 'done') {
        resolve()
      } else {
        reject(new Error(detail.message || 'System speech failed'))
      }
    }
    window.addEventListener('android-system-tts', onEvent)
    signal?.addEventListener('abort', onAbort, { once: true })
    device.speakSystemTts?.(utteranceId, options.text, options.voiceId, options.rate)
  })
}

export const uploadAndroidAsrAudio = (
  options: {
    url: string
    headers?: Record<string, string>
    fields?: Record<string, string>
    fileField?: string
    fileName?: string
    fileMime?: string
    timeoutMs?: number
  },
  signal?: AbortSignal
): Promise<NativeHttpResponse> => {
  const device = android
  if (!device?.beginAsrUpload) {
    return Promise.reject(new Error('Android audio upload bridge is unavailable'))
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  const requestId = createId()
  return new Promise<NativeHttpResponse>((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('android-http-response', onResponse)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      device.cancelHttpRequest?.(requestId)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const onResponse = (event: Event) => {
      const detail = (event as CustomEvent<NativeHttpResponse & { id?: string }>).detail
      if (detail?.id !== requestId) {
        return
      }
      cleanup()
      resolve({
        ok: Boolean(detail.ok),
        status: typeof detail.status === 'number' ? detail.status : 0,
        contentType: typeof detail.contentType === 'string' ? detail.contentType : '',
        headers: normalizeResponseHeaders(detail.headers),
        text: typeof detail.text === 'string' ? detail.text : '',
        ...(typeof detail.bodyBase64 === 'string' ? { bodyBase64: detail.bodyBase64 } : {}),
        truncated: Boolean(detail.truncated),
        ...(typeof detail.error === 'string' && detail.error ? { error: detail.error } : {}),
      })
    }
    window.addEventListener('android-http-response', onResponse)
    signal?.addEventListener('abort', onAbort, { once: true })
    const started = device.beginAsrUpload?.(requestId, JSON.stringify(options))
    if (!started) {
      cleanup()
      reject(new Error('Unable to start Android audio upload'))
    }
  })
}

type ShareCaptureDetail = {
  id: string
  ok: boolean
  token: string | null
  width: number
  height: number
  error: string | null
}

let shareCaptureSeq = 0

export const captureAndroidShareImage = (
  html: string,
  bgColor: string,
  widthCssPx: number,
  signal: AbortSignal
): Promise<{ token: string; width: number; height: number }> => {
  const device = android
  if (!device) {
    return Promise.reject(new Error('Android bridge unavailable'))
  }
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }
  const requestId = `capture-${++shareCaptureSeq}`
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('android-share-capture', onCapture)
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      device.cancelShareCapture(requestId)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const onCapture = (event: Event) => {
      const detail = (event as CustomEvent<ShareCaptureDetail>).detail
      if (!detail || detail.id !== requestId) {
        return
      }
      cleanup()
      if (detail.ok && detail.token) {
        resolve({ token: detail.token, width: detail.width, height: detail.height })
      } else {
        reject(new Error(detail.error ?? 'failed'))
      }
    }
    window.addEventListener('android-share-capture', onCapture)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      device.beginShareCapture(requestId, html, bgColor, widthCssPx)
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

export const saveCapturedShareImage = async (token: string, fileName: string) => {
  const device = android
  if (!device) {
    throw new Error('Android bridge unavailable')
  }
  await ensureAndroidImageSavePermission(device)
  await new Promise<void>((resolve, reject) => {
    const onSaved = (event: Event) => {
      const detail = (event as CustomEvent<{ token: string | null; ok: boolean }>).detail
      if (!detail || detail.token !== token) {
        return
      }
      window.removeEventListener('android-share-image-saved', onSaved)
      if (detail.ok) {
        resolve()
      } else {
        reject(new Error('Unable to save the image'))
      }
    }
    window.addEventListener('android-share-image-saved', onSaved)
    try {
      device.saveCapturedShareImage(token, fileName)
    } catch (error) {
      window.removeEventListener('android-share-image-saved', onSaved)
      reject(error)
    }
  })
}

export const shareCapturedShareImage = async (token: string, title: string) => {
  const device = android
  if (!device) {
    throw new Error('Android bridge unavailable')
  }
  await new Promise<void>((resolve, reject) => {
    const onShared = (event: Event) => {
      const detail = (event as CustomEvent<{ token: string | null; ok: boolean }>).detail
      if (!detail || detail.token !== token) {
        return
      }
      window.removeEventListener('android-image-share', onShared)
      if (detail.ok) {
        resolve()
      } else {
        reject(new Error('Unable to open the Android share sheet'))
      }
    }
    window.addEventListener('android-image-share', onShared)
    try {
      device.shareCapturedShareImage(token, title)
    } catch (error) {
      window.removeEventListener('android-image-share', onShared)
      reject(error)
    }
  })
}

export const discardCapturedShareImage = (token: string) => {
  android?.discardCapturedShareImage(token)
}
