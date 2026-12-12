import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'
import { performHttpRequest, type HttpTransport } from '../../search/http.js'
import { base64ToBytes, bytesToBase64, sha256Hex } from '../crypto.js'
import type { S3Config, SyncBackend, SyncObjectResult } from '../types.js'
import { SyncBackendError, SyncConflictError } from './errors.js'

export const S3_MAX_FILE_BYTES = 32 * 1024 * 1024

export const encodeRfc3986 = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  )

const encodePathSegments = (path: string): string =>
  path
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(encodeRfc3986)
    .join('/')

const normalizeEndpoint = (raw: string): URL => {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('请先填写 S3 Endpoint')
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  const url = new URL(withScheme)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
    throw new Error('S3 Endpoint 格式无效')
  }
  return url
}

const normalizePrefix = (raw: string): string => {
  const cleaned = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  return cleaned ? `${cleaned}/` : ''
}

export const buildS3ObjectUrl = (
  config: Pick<S3Config, 'endpoint' | 'bucket' | 'prefix' | 'pathStyle'>,
  relativePath: string
): URL => {
  const endpoint = normalizeEndpoint(config.endpoint)
  const bucket = config.bucket.trim()
  if (!bucket) {
    throw new Error('请先填写存储桶名称')
  }
  const prefix = normalizePrefix(config.prefix)
  const key = `${prefix}${relativePath.replace(/^\/+/, '')}`
  const encodedKey = encodePathSegments(key)
  const basePath = endpoint.pathname.replace(/\/+$/, '')

  if (config.pathStyle) {
    const encodedBucket = encodeRfc3986(bucket)
    const fullPath = `${basePath}/${encodedBucket}${encodedKey ? `/${encodedKey}` : ''}`
    return new URL(`${endpoint.origin}${fullPath}`)
  }

  const virtualOrigin = `${endpoint.protocol}//${encodeRfc3986(bucket)}.${endpoint.host}`
  const fullPath = `${basePath}${encodedKey ? `/${encodedKey}` : '/'}`
  return new URL(`${virtualOrigin}${fullPath}`)
}

const formatAmzDate = (date: Date): { amzDate: string; dateStamp: string } => {
  const iso = date.toISOString() // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = iso.slice(0, 10).replace(/-/g, '')
  const timeStamp = iso.slice(11, 19).replace(/:/g, '')
  return { amzDate: `${dateStamp}T${timeStamp}Z`, dateStamp }
}

const canonicalizeQuery = (url: URL): string => {
  const pairs: Array<[string, string]> = []
  url.searchParams.forEach((value, key) => {
    pairs.push([encodeRfc3986(key), encodeRfc3986(value)])
  })
  pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

export const signS3Request = ({
  method,
  url,
  region,
  accessKeyId,
  secretAccessKey,
  payloadBytes,
  extraHeaders = {},
  now = new Date(),
}: {
  method: string
  url: URL
  region: string
  accessKeyId: string
  secretAccessKey: string
  payloadBytes?: Uint8Array
  extraHeaders?: Record<string, string>
  now?: Date
}): Record<string, string> => {
  const { amzDate, dateStamp } = formatAmzDate(now)
  const payloadHash = sha256Hex(payloadBytes ?? new Uint8Array(0))
  const headerEntries = new Map<string, string>()
  headerEntries.set('host', url.host)
  headerEntries.set('x-amz-content-sha256', payloadHash)
  headerEntries.set('x-amz-date', amzDate)
  for (const [k, v] of Object.entries(extraHeaders)) {
    const lower = k.toLowerCase().trim()
    if (lower && v !== undefined) {
      headerEntries.set(lower, v.trim().replace(/\s+/g, ' '))
    }
  }

  const sortedNames = Array.from(headerEntries.keys()).sort()
  const canonicalHeaders = sortedNames
    .map((name) => `${name}:${headerEntries.get(name) ?? ''}\n`)
    .join('')
  const signedHeaders = sortedNames.join(';')
  const canonicalUri = url.pathname || '/'
  const canonicalQuery = canonicalizeQuery(url)

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const regionName = region.trim() || 'us-east-1'
  const scope = `${dateStamp}/${regionName}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmac(sha256, utf8ToBytes(`AWS4${secretAccessKey}`), utf8ToBytes(dateStamp))
  const kRegion = hmac(sha256, kDate, utf8ToBytes(regionName))
  const kService = hmac(sha256, kRegion, utf8ToBytes('s3'))
  const kSigning = hmac(sha256, kService, utf8ToBytes('aws4_request'))
  const signature = bytesToHex(hmac(sha256, kSigning, utf8ToBytes(stringToSign)))

  const finalHeaders: Record<string, string> = {}
  for (const [name, value] of headerEntries.entries()) {
    if (name !== 'host') {
      finalHeaders[name] = value
    }
  }
  finalHeaders.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return finalHeaders
}

export const createS3Backend = (
  config: S3Config,
  secretAccessKey: string,
  transport: HttpTransport = performHttpRequest
): SyncBackend => {
  const accessKeyId = config.accessKeyId.trim()
  const secretKey = secretAccessKey.trim()
  if (!accessKeyId || !secretKey) {
    throw new Error('请先填写 S3 Access Key ID 与 Secret Access Key')
  }

  const send = async ({
    method,
    relativePath,
    payloadBytes,
    extraHeaders,
    responseEncoding,
    signal,
  }: {
    method: 'GET' | 'PUT' | 'DELETE' | 'HEAD'
    relativePath: string
    payloadBytes?: Uint8Array
    extraHeaders?: Record<string, string>
    responseEncoding?: 'text' | 'base64'
    signal?: AbortSignal
  }) => {
    const url = buildS3ObjectUrl(config, relativePath)
    const headers = signS3Request({
      method,
      url,
      region: config.region,
      accessKeyId,
      secretAccessKey: secretKey,
      payloadBytes,
      extraHeaders,
    })
    const response = await transport(
      {
        url: url.toString(),
        method,
        headers,
        ...(payloadBytes !== undefined && method === 'PUT'
          ? { bodyBase64: bytesToBase64(payloadBytes) }
          : {}),
        ...(responseEncoding ? { responseEncoding } : {}),
        timeoutMs: 60_000,
      },
      signal
    )
    if (response.status === 0) {
      throw new SyncBackendError(response.error || '网络连接失败', { status: 0, isNetwork: true })
    }
    return response
  }

  return {
    kind: 's3',
    maxFileBytes: S3_MAX_FILE_BYTES,

    async getObject(path, signal): Promise<SyncObjectResult | null> {
      const response = await send({
        method: 'GET',
        relativePath: path,
        responseEncoding: 'base64',
        signal,
      })
      if (response.status === 404) {
        return null
      }
      if (!response.ok) {
        throw new SyncBackendError(`S3 读取失败（${response.status}）`, {
          status: response.status,
          isNetwork: response.status >= 500 || response.status === 429,
        })
      }
      const bytes = response.bodyBase64
        ? base64ToBytes(response.bodyBase64)
        : utf8ToBytes(response.text)
      return {
        bytes,
        ...(response.headers?.etag ? { etag: response.headers.etag } : {}),
      }
    },

    async putObject(path, bytes, options, signal) {
      const extraHeaders: Record<string, string> = {
        'content-type': options?.contentType || 'application/octet-stream',
      }
      if (options?.ifMatch) {
        extraHeaders['if-match'] = options.ifMatch
      }
      if (options?.ifNoneMatch) {
        extraHeaders['if-none-match'] = options.ifNoneMatch
      }
      const response = await send({
        method: 'PUT',
        relativePath: path,
        payloadBytes: bytes,
        extraHeaders,
        signal,
      })
      // 条件写入不受支持时必须显式失败，绝不可退化为无条件覆盖
      if (
        (options?.ifMatch || options?.ifNoneMatch) &&
        (response.status === 501 ||
          (response.status === 400 &&
            /notimplemented|conditional|if-match|if-none-match/i.test(response.text)))
      ) {
        throw new SyncBackendError('当前 S3 服务不支持条件写入，无法安全同步', {
          status: response.status,
        })
      }
      if (
        response.status === 412 ||
        ((options?.ifMatch || options?.ifNoneMatch) && response.status === 409)
      ) {
        throw new SyncConflictError('远端数据已被其他设备更新', response.status)
      }
      if (!response.ok) {
        throw new SyncBackendError(`S3 写入失败（${response.status}）`, {
          status: response.status,
          isNetwork: response.status >= 500 || response.status === 429,
        })
      }
      return {
        ...(response.headers?.etag ? { etag: response.headers.etag } : {}),
      }
    },

    async deleteObject(path, signal) {
      const response = await send({
        method: 'DELETE',
        relativePath: path,
        signal,
      })
      if (response.status === 404 || response.ok) {
        return
      }
      throw new SyncBackendError(`S3 删除失败（${response.status}）`, {
        status: response.status,
        isNetwork: response.status >= 500 || response.status === 429,
      })
    },

    async testConnection(signal) {
      const probePath = '.elsewhere-probe'
      const payload = utf8ToBytes(`elsewhere-probe-${Date.now()}`)
      await this.putObject(probePath, payload, { contentType: 'text/plain' }, signal)
      const fetched = await this.getObject(probePath, signal)
      if (!fetched || fetched.bytes.length !== payload.length) {
        throw new Error('探测文件校验失败')
      }
      await this.deleteObject(probePath, signal)
      return {
        detail: `${config.bucket.trim()}/${normalizePrefix(config.prefix)}`.replace(/\/$/, ''),
      }
    },
  }
}
