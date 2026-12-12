import { performHttpRequest, type HttpTransport } from '../../search/http.js'
import { base64ToBytes, bytesToBase64, utf8Bytes } from '../crypto.js'
import type { SyncBackend, SyncObjectResult, WebdavConfig } from '../types.js'
import { SyncBackendError, SyncConflictError } from './errors.js'

export const WEBDAV_MAX_FILE_BYTES = 32 * 1024 * 1024

const normalizeBaseUrl = (raw: string): URL => {
  const trimmed = raw.trim()
  if (!trimmed || /^https?:\/\/?$/i.test(trimmed)) {
    throw new Error('请先填写 WebDAV 服务器地址')
  }
  const url = new URL(trimmed)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
    throw new Error('WebDAV 服务器地址无效')
  }
  return url
}

const normalizeDirSegments = (dir: string): string[] =>
  dir
    .trim()
    .replaceAll('\\', '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..')

export const buildWebdavUrl = (
  config: Pick<WebdavConfig, 'url' | 'dir'>,
  relativePath: string
): string => {
  const base = normalizeBaseUrl(config.url)
  const baseSegments = base.pathname
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return decodeURIComponent(s)
      } catch {
        return s
      }
    })
  const dirSegments = normalizeDirSegments(config.dir)
  const relSegments = relativePath
    .replace(/^\/+/, '')
    .split('/')
    .filter((s) => s.length > 0)
  const all = [...baseSegments, ...dirSegments, ...relSegments].map(encodeURIComponent)
  return `${base.origin}/${all.join('/')}`
}

export const encodeBasicAuth = (username: string, password: string): string =>
  `Basic ${bytesToBase64(utf8Bytes(`${username}:${password}`))}`

export const createWebdavBackend = (
  config: WebdavConfig,
  password: string,
  transport: HttpTransport = performHttpRequest
): SyncBackend => {
  const username = config.username.trim()
  if (!username || !password) {
    throw new Error('请先填写 WebDAV 用户名与密码')
  }
  const authHeader = encodeBasicAuth(username, password)
  const ensuredDirs = new Set<string>()

  const ensureDirPath = async (dirRelPath: string, signal?: AbortSignal) => {
    const clean = dirRelPath.replace(/^\/+|\/+$/g, '')
    if (ensuredDirs.has(clean)) {
      return
    }
    const url = buildWebdavUrl(config, clean) + (clean ? '/' : '/')
    const response = await transport(
      {
        url: url.replace(/\/+$/, '') + '/',
        method: 'MKCOL',
        headers: { Authorization: authHeader },
        timeoutMs: 30_000,
      },
      signal
    )
    if (response.status === 0) {
      throw new SyncBackendError(response.error || '网络连接失败', { status: 0, isNetwork: true })
    }
    // 201 Created, 405 Already Exists, 301/200 均视为目录就绪
    if (
      response.status === 201 ||
      response.status === 405 ||
      response.status === 301 ||
      response.status === 200
    ) {
      ensuredDirs.add(clean)
      return
    }
    if (!response.ok) {
      throw new SyncBackendError(`WebDAV 创建目录失败（${response.status}）`, {
        status: response.status,
        isNetwork: response.status >= 500 || response.status === 429,
      })
    }
    ensuredDirs.add(clean)
  }

  const ensureDirectoriesFor = async (relativePath: string, signal?: AbortSignal) => {
    // 若配置了同步目录，先确保同步根目录存在
    const dirSegments = normalizeDirSegments(config.dir)
    if (dirSegments.length > 0 && !ensuredDirs.has('')) {
      const base = normalizeBaseUrl(config.url)
      const basePath = base.pathname.replace(/\/+$/, '')
      let acc = basePath
      for (const seg of dirSegments) {
        acc = `${acc}/${encodeURIComponent(seg)}`
        const res = await transport(
          {
            url: `${base.origin}${acc}/`,
            method: 'MKCOL',
            headers: { Authorization: authHeader },
            timeoutMs: 30_000,
          },
          signal
        )
        if (res.status === 0) {
          throw new SyncBackendError(res.error || '网络连接失败', { status: 0, isNetwork: true })
        }
        if (
          res.status !== 201 &&
          res.status !== 405 &&
          res.status !== 301 &&
          res.status !== 200 &&
          !res.ok
        ) {
          throw new SyncBackendError(`WebDAV 创建目录失败（${res.status}）`, {
            status: res.status,
            isNetwork: res.status >= 500 || res.status === 429,
          })
        }
      }
      ensuredDirs.add('')
    }

    const segments = relativePath.replace(/^\/+/, '').split('/').filter(Boolean)
    if (segments.length <= 1) {
      return
    }
    let current = ''
    for (let i = 0; i < segments.length - 1; i += 1) {
      current = current ? `${current}/${segments[i]}` : segments[i]
      await ensureDirPath(current, signal)
    }
  }

  return {
    kind: 'webdav',
    maxFileBytes: WEBDAV_MAX_FILE_BYTES,

    async getObject(path, signal): Promise<SyncObjectResult | null> {
      const response = await transport(
        {
          url: buildWebdavUrl(config, path),
          method: 'GET',
          headers: { Authorization: authHeader },
          responseEncoding: 'base64',
          timeoutMs: 60_000,
        },
        signal
      )
      if (response.status === 0) {
        throw new SyncBackendError(response.error || '网络连接失败', { status: 0, isNetwork: true })
      }
      if (response.status === 404) {
        return null
      }
      if (!response.ok) {
        throw new SyncBackendError(`WebDAV 读取失败（${response.status}）`, {
          status: response.status,
          isNetwork: response.status >= 500 || response.status === 429,
        })
      }
      const bytes = response.bodyBase64
        ? base64ToBytes(response.bodyBase64)
        : utf8Bytes(response.text)
      return {
        bytes,
        ...(response.headers?.etag ? { etag: response.headers.etag } : {}),
      }
    },

    async putObject(path, bytes, options, signal) {
      await ensureDirectoriesFor(path, signal)
      const headers: Record<string, string> = {
        Authorization: authHeader,
        'Content-Type': options?.contentType || 'application/octet-stream',
      }
      if (options?.ifMatch) {
        headers['If-Match'] = options.ifMatch
      }
      if (options?.ifNoneMatch) {
        headers['If-None-Match'] = options.ifNoneMatch
      }
      const response = await transport(
        {
          url: buildWebdavUrl(config, path),
          method: 'PUT',
          headers,
          bodyBase64: bytesToBase64(bytes),
          timeoutMs: 60_000,
        },
        signal
      )
      if (response.status === 0) {
        throw new SyncBackendError(response.error || '网络连接失败', { status: 0, isNetwork: true })
      }
      if (response.status === 412) {
        throw new SyncConflictError('远端数据已被其他设备更新', 412)
      }
      if (!response.ok) {
        throw new SyncBackendError(`WebDAV 写入失败（${response.status}）`, {
          status: response.status,
          isNetwork: response.status >= 500 || response.status === 429,
        })
      }
      return {
        ...(response.headers?.etag ? { etag: response.headers.etag } : {}),
      }
    },

    async deleteObject(path, signal) {
      const response = await transport(
        {
          url: buildWebdavUrl(config, path),
          method: 'DELETE',
          headers: { Authorization: authHeader },
          timeoutMs: 30_000,
        },
        signal
      )
      if (response.status === 0) {
        throw new SyncBackendError(response.error || '网络连接失败', { status: 0, isNetwork: true })
      }
      if (response.status === 404 || response.ok) {
        return
      }
      throw new SyncBackendError(`WebDAV 删除失败（${response.status}）`, {
        status: response.status,
        isNetwork: response.status >= 500 || response.status === 429,
      })
    },

    async testConnection(signal) {
      const probePath = '.elsewhere-probe'
      const payload = utf8Bytes(`elsewhere-probe-${Date.now()}`)
      await this.putObject(probePath, payload, { contentType: 'text/plain' }, signal)
      const fetched = await this.getObject(probePath, signal)
      if (!fetched || fetched.bytes.length !== payload.length) {
        throw new Error('探测文件校验失败')
      }
      await this.deleteObject(probePath, signal)
      return { detail: config.dir.trim() || '/' }
    },
  }
}
