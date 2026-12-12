import type { NativeHttpResponse } from '../../../app/android.js'
import { normalizeMemoryPath } from '../../memory/store.js'
import type { DeletedMemoryPath, MemoryNote } from '../../memory/types.js'
import { performHttpRequest, type HttpTransport } from '../../search/http.js'
import { base64ToBytes, bytesToBase64, bytesToUtf8, utf8Bytes } from '../crypto.js'
import type { GithubSyncConfig, SyncBackend, SyncObjectResult } from '../types.js'
import { SyncBackendError, SyncConflictError } from './errors.js'

export const GITHUB_MAX_FILE_BYTES = 10 * 1024 * 1024

export class GithubBranchMovedError extends SyncConflictError {
  constructor() {
    super('GitHub 分支在同步期间有新提交', 409)
    this.name = 'GithubBranchMovedError'
  }
}

export const parseGithubRepo = (value: string): { owner: string; repo: string } | null => {
  const trimmed = value
    .trim()
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
  const parts = trimmed.split('/').filter(Boolean)
  if (parts.length !== 2) {
    return null
  }
  const [owner, repo] = parts
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    return null
  }
  return { owner, repo }
}

export const encodeBase64Utf8 = (text: string): string => bytesToBase64(utf8Bytes(text))

export const decodeBase64Utf8 = (base64: string): string => bytesToUtf8(base64ToBytes(base64))

const apiHeaders = (token: string) => ({
  Accept: 'application/vnd.github+json',
  Authorization: `Bearer ${token}`,
  'X-GitHub-Api-Version': '2022-11-28',
})

const encodeBranchPath = (branch: string) => branch.split('/').map(encodeURIComponent).join('/')

const apiUrl = (repo: string, suffix: string) => {
  const parsed = parseGithubRepo(repo)
  if (!parsed) {
    throw new Error('仓库格式应为 owner/repository')
  }
  return `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}${suffix}`
}

type GithubJson = Record<string, unknown> | unknown[]

const requestJson = async (
  transport: HttpTransport,
  config: GithubSyncConfig,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  suffix: string,
  body?: unknown,
  signal?: AbortSignal
): Promise<{ status: number; json: GithubJson; response: NativeHttpResponse }> => {
  const trimmedToken = token.trim()
  if (!trimmedToken) {
    throw new Error('请先填写 Personal Access Token')
  }
  const response = await transport(
    {
      url: apiUrl(config.repo, suffix),
      method,
      headers: {
        ...apiHeaders(trimmedToken),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      // GET 走二进制桥避免大 blob/tree 被文本桥截断
      ...(method === 'GET' ? { responseEncoding: 'base64' as const } : {}),
      timeoutMs: 45_000,
    },
    signal
  )
  if (response.status === 0) {
    throw new SyncBackendError(response.error || '网络连接失败', { status: 0, isNetwork: true })
  }
  const bodyText =
    response.bodyBase64 !== undefined
      ? bytesToUtf8(base64ToBytes(response.bodyBase64))
      : response.text
  let json: GithubJson = {}
  try {
    json = bodyText ? (JSON.parse(bodyText) as GithubJson) : {}
  } catch {
    json = {}
  }
  if (response.ok && response.truncated === true) {
    throw new SyncBackendError('GitHub 响应被截断，无法安全解析', {
      status: response.status,
      isNetwork: true,
    })
  }
  if (!response.ok) {
    const message =
      !Array.isArray(json) && typeof json.message === 'string'
        ? json.message
        : response.error || `GitHub 请求失败（${response.status}）`
    throw new SyncBackendError(message, {
      status: response.status,
      isNetwork: response.status >= 500 || response.status === 429,
    })
  }
  return { status: response.status, json, response }
}

const readBranchHead = async (
  transport: HttpTransport,
  config: GithubSyncConfig,
  token: string,
  signal?: AbortSignal
): Promise<string | null> => {
  const branch = encodeBranchPath(config.branch.trim() || 'main')
  try {
    const { json } = await requestJson(
      transport,
      config,
      token,
      'GET',
      `/branches/${branch}`,
      undefined,
      signal
    )
    if (!Array.isArray(json) && json.commit && typeof json.commit === 'object') {
      const commit = json.commit as Record<string, unknown>
      return typeof commit.sha === 'string' ? commit.sha : null
    }
    return null
  } catch (error) {
    if (error instanceof SyncBackendError && error.status === 404) {
      return null
    }
    throw error
  }
}

const fetchTreeIndex = async (
  transport: HttpTransport,
  config: GithubSyncConfig,
  token: string,
  signal?: AbortSignal
): Promise<{ headSha: string | null; treeShas: Map<string, string> }> => {
  const headSha = await readBranchHead(transport, config, token, signal)
  const treeShas = new Map<string, string>()
  if (!headSha) {
    return { headSha: null, treeShas }
  }
  const { json: treeJson } = await requestJson(
    transport,
    config,
    token,
    'GET',
    `/git/trees/${encodeURIComponent(headSha)}?recursive=1`,
    undefined,
    signal
  )
  if (Array.isArray(treeJson) || !Array.isArray(treeJson.tree) || treeJson.truncated === true) {
    throw new SyncBackendError('GitHub 目录树不完整或无效，中止以避免误判为不存在', {
      status: 200,
      isNetwork: true,
    })
  }
  const tree = treeJson.tree
  for (const item of tree) {
    if (
      item &&
      typeof item === 'object' &&
      (item as Record<string, unknown>).type === 'blob' &&
      typeof (item as Record<string, unknown>).path === 'string' &&
      typeof (item as Record<string, unknown>).sha === 'string'
    ) {
      treeShas.set(
        String((item as Record<string, unknown>).path),
        String((item as Record<string, unknown>).sha)
      )
    }
  }
  return { headSha, treeShas }
}

const initializeEmptyRepoIfNeeded = async (
  transport: HttpTransport,
  config: GithubSyncConfig,
  token: string,
  signal?: AbortSignal
): Promise<string> => {
  const branch = config.branch.trim() || 'main'
  const { json } = await requestJson(
    transport,
    config,
    token,
    'PUT',
    '/contents/.elsewhere-init',
    {
      message: 'Initialize Elsewhere sync',
      content: encodeBase64Utf8('Elsewhere sync storage\n'),
      branch,
    },
    signal
  )
  if (!Array.isArray(json) && json.commit && typeof json.commit === 'object') {
    const sha = (json.commit as Record<string, unknown>).sha
    if (typeof sha === 'string' && sha) {
      return sha
    }
  }
  const head = await readBranchHead(transport, config, token, signal)
  if (!head) {
    throw new Error('GitHub 空仓库初始化失败')
  }
  return head
}

export const createGithubBackend = (
  config: GithubSyncConfig,
  token: string,
  transport: HttpTransport = performHttpRequest
): SyncBackend => {
  const normalizedConfig: GithubSyncConfig = {
    repo: config.repo.trim(),
    branch: config.branch.trim() || 'main',
  }
  if (!parseGithubRepo(normalizedConfig.repo)) {
    throw new Error('仓库格式应为 owner/repository')
  }
  if (!token.trim()) {
    throw new Error('请先填写 Personal Access Token')
  }

  let cachedIndex: { headSha: string | null; treeShas: Map<string, string> } | null = null

  const ensureIndex = async (signal?: AbortSignal) => {
    if (!cachedIndex) {
      cachedIndex = await fetchTreeIndex(transport, normalizedConfig, token, signal)
    }
    return cachedIndex
  }

  const runBatchCommit = async (
    ops: {
      puts: { path: string; bytes: Uint8Array; contentType?: string }[]
      deletes: string[]
      expectedHead?: string | null
    },
    signal?: AbortSignal
  ) => {
    if (ops.puts.length === 0 && ops.deletes.length === 0) {
      return
    }
    const index = await ensureIndex(signal)
    if (ops.expectedHead !== undefined && index.headSha !== ops.expectedHead) {
      cachedIndex = null
      throw new GithubBranchMovedError()
    }
    let headSha = index.headSha
    if (!headSha) {
      headSha = await initializeEmptyRepoIfNeeded(transport, normalizedConfig, token, signal)
      index.headSha = headSha
      index.treeShas.set('.elsewhere-init', '')
    }

    type TreeEntry = {
      path: string
      mode: '100644'
      type: 'blob'
      sha: string | null
    }

    const treeEntries: TreeEntry[] = []
    const newBlobShas = new Map<string, string>()

    const CONCURRENCY = 3
    for (let i = 0; i < ops.puts.length; i += CONCURRENCY) {
      const slice = ops.puts.slice(i, i + CONCURRENCY)
      const results = await Promise.all(
        slice.map(async (item) => {
          if (item.bytes.byteLength > GITHUB_MAX_FILE_BYTES) {
            throw new Error(`文件 ${item.path} 超过 GitHub 10 MB 上限`)
          }
          const cleanPath = item.path.replace(/^\/+/, '')
          const { json } = await requestJson(
            transport,
            normalizedConfig,
            token,
            'POST',
            '/git/blobs',
            { content: bytesToBase64(item.bytes), encoding: 'base64' },
            signal
          )
          if (Array.isArray(json) || typeof json.sha !== 'string') {
            throw new Error('GitHub 返回了无法识别的文件内容')
          }
          return { path: cleanPath, sha: json.sha }
        })
      )
      for (const { path, sha } of results) {
        newBlobShas.set(path, sha)
        treeEntries.push({ path, mode: '100644', type: 'blob', sha })
      }
    }

    const deletedPaths: string[] = []
    for (const rawPath of ops.deletes) {
      const cleanPath = rawPath.replace(/^\/+/, '')
      if (index.treeShas.has(cleanPath)) {
        deletedPaths.push(cleanPath)
        treeEntries.push({ path: cleanPath, mode: '100644', type: 'blob', sha: null })
      }
    }

    if (treeEntries.length === 0) {
      return
    }

    const { json: treeJson } = await requestJson(
      transport,
      normalizedConfig,
      token,
      'POST',
      '/git/trees',
      { base_tree: headSha, tree: treeEntries },
      signal
    )
    if (Array.isArray(treeJson) || typeof treeJson.sha !== 'string') {
      throw new Error('GitHub 返回了无法识别的目录快照')
    }

    const { json: commitJson } = await requestJson(
      transport,
      normalizedConfig,
      token,
      'POST',
      '/git/commits',
      {
        message: 'Update Elsewhere sync data',
        tree: treeJson.sha,
        parents: [headSha],
      },
      signal
    )
    if (Array.isArray(commitJson) || typeof commitJson.sha !== 'string') {
      throw new Error('GitHub 返回了无法识别的提交')
    }

    try {
      await requestJson(
        transport,
        normalizedConfig,
        token,
        'PATCH',
        `/git/refs/heads/${encodeBranchPath(normalizedConfig.branch)}`,
        { sha: commitJson.sha, force: false },
        signal
      )
    } catch (error) {
      if (error instanceof SyncBackendError && (error.status === 409 || error.status === 422)) {
        cachedIndex = null
        throw new GithubBranchMovedError()
      }
      throw error
    }

    index.headSha = commitJson.sha
    for (const [path, sha] of newBlobShas) {
      index.treeShas.set(path, sha)
    }
    for (const path of deletedPaths) {
      index.treeShas.delete(path)
    }
  }

  return {
    kind: 'github',
    maxFileBytes: GITHUB_MAX_FILE_BYTES,

    async testConnection(signal) {
      const { json } = await requestJson(
        transport,
        normalizedConfig,
        token,
        'GET',
        '',
        undefined,
        signal
      )
      if (!Array.isArray(json)) {
        const perms = json.permissions as Record<string, unknown> | undefined
        if (perms && perms.push === false) {
          throw new Error('该 Token 缺少仓库写入权限')
        }
        if (typeof json.full_name === 'string') {
          return { detail: json.full_name }
        }
      }
      return { detail: normalizedConfig.repo }
    },

    async getObject(path, signal): Promise<SyncObjectResult | null> {
      const cleanPath = path.replace(/^\/+/, '')
      const index = await ensureIndex(signal)
      const sha = index.treeShas.get(cleanPath)
      if (!sha) {
        return null
      }
      const { json: blob } = await requestJson(
        transport,
        normalizedConfig,
        token,
        'GET',
        `/git/blobs/${encodeURIComponent(sha)}`,
        undefined,
        signal
      )
      if (Array.isArray(blob) || typeof blob.content !== 'string') {
        throw new Error('GitHub 返回了无法识别的文件对象')
      }
      return {
        bytes: base64ToBytes(blob.content),
        etag: sha,
      }
    },

    async putObject(path, bytes, options, signal) {
      await runBatchCommit(
        { puts: [{ path, bytes, contentType: options?.contentType }], deletes: [] },
        signal
      )
      const sha = cachedIndex?.treeShas.get(path.replace(/^\/+/, ''))
      return { ...(sha ? { etag: sha } : {}) }
    },

    async deleteObject(path, signal) {
      await runBatchCommit({ puts: [], deletes: [path] }, signal)
    },

    commitBatch: runBatchCommit,
  }
}

export type LegacyGithubMemoryNote = {
  path: string
  content: string
  sha: string
}

export const fetchLegacyGithubMemoryNotes = async (
  config: GithubSyncConfig,
  token: string,
  transport: HttpTransport = performHttpRequest,
  signal?: AbortSignal
): Promise<{ headSha: string | null; notes: LegacyGithubMemoryNote[] }> => {
  const { headSha, treeShas } = await fetchTreeIndex(transport, config, token, signal)
  if (!headSha) {
    return { headSha: null, notes: [] }
  }
  const notes: LegacyGithubMemoryNote[] = []
  let count = 0
  for (const [rawPath, sha] of treeShas.entries()) {
    if (!/\.md$/i.test(rawPath)) {
      continue
    }
    const normalized = normalizeMemoryPath(rawPath)
    if (!normalized) {
      continue
    }
    if (count >= 500) {
      break
    }
    count += 1
    const { json: blob } = await requestJson(
      transport,
      config,
      token,
      'GET',
      `/git/blobs/${encodeURIComponent(sha)}`,
      undefined,
      signal
    )
    if (!Array.isArray(blob) && typeof blob.content === 'string') {
      notes.push({
        path: normalized,
        content: decodeBase64Utf8(blob.content),
        sha,
      })
    }
  }
  return { headSha, notes }
}

export const commitLegacyGithubMemoryChanges = async ({
  config,
  token,
  headSha,
  pushes,
  remoteDeletes,
  transport = performHttpRequest,
  signal,
}: {
  config: GithubSyncConfig
  token: string
  headSha: string | null
  pushes: readonly MemoryNote[]
  remoteDeletes: readonly DeletedMemoryPath[]
  transport?: HttpTransport
  signal?: AbortSignal
}): Promise<{ commitSha: string; blobShas: Record<string, string> }> => {
  const normalizedConfig: GithubSyncConfig = {
    repo: config.repo.trim(),
    branch: config.branch.trim() || 'main',
  }
  const backend = createGithubBackend(normalizedConfig, token, transport)
  await backend.commitBatch?.(
    {
      puts: pushes.map((note) => ({
        path: note.path,
        bytes: utf8Bytes(note.content),
        contentType: 'text/markdown; charset=utf-8',
      })),
      deletes: remoteDeletes.map((item) => item.path),
      expectedHead: headSha,
    },
    signal
  )
  // 再次读取索引以返回精准 commitSha 与 blobSha（若无外部并发改动可精确匹配）
  const refreshed = await fetchTreeIndex(transport, normalizedConfig, token, signal)
  const blobShas: Record<string, string> = {}
  for (const note of pushes) {
    const sha = refreshed.treeShas.get(note.path)
    if (sha) {
      blobShas[note.path] = sha
    }
  }
  return {
    commitSha: refreshed.headSha ?? headSha ?? '',
    blobShas,
  }
}
