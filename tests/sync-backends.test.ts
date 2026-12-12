import assert from 'node:assert/strict'
import { createHmac, createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import type { NativeHttpRequestOptions, NativeHttpResponse } from '../src/app/android.js'
import { SyncConflictError } from '../src/elsewhere/sync/backends/errors.js'
import {
  GITHUB_MAX_FILE_BYTES,
  GithubBranchMovedError,
  commitLegacyGithubMemoryChanges,
  createGithubBackend,
  fetchLegacyGithubMemoryNotes,
} from '../src/elsewhere/sync/backends/github.js'
import {
  S3_MAX_FILE_BYTES,
  buildS3ObjectUrl,
  createS3Backend,
  encodeRfc3986,
  signS3Request,
} from '../src/elsewhere/sync/backends/s3.js'
import {
  WEBDAV_MAX_FILE_BYTES,
  buildWebdavUrl,
  createWebdavBackend,
  encodeBasicAuth,
} from '../src/elsewhere/sync/backends/webdav.js'
import { base64ToBytes, bytesToBase64, bytesToUtf8, utf8Bytes } from '../src/elsewhere/sync/crypto.js'

const okJson = (data: unknown, status = 200): NativeHttpResponse => ({
  ok: status >= 200 && status < 300,
  status,
  url: '',
  headers: {},
  text: JSON.stringify(data),
})

describe('Sync backends: S3 / WebDAV / GitHub', () => {
  it('S3: computes RFC 3986 URLs, virtual-hosted vs path-style, valid AWS SigV4, and handles 412 If-Match conflicts', async () => {
    assert.equal(S3_MAX_FILE_BYTES, 32 * 1024 * 1024)
    assert.equal(encodeRfc3986("a!b'c(d)e*f "), 'a%21b%27c%28d%29e%2Af%20')

    const pathStyleUrl = buildS3ObjectUrl(
      {
        preset: 'r2',
        endpoint: 'https://account-id.r2.cloudflarestorage.com',
        bucket: 'my-vault',
        prefix: '/elsewhere/',
        pathStyle: true,
      },
      "sessions/test!*(1)'a.enc"
    )
    assert.equal(
      pathStyleUrl.toString(),
      'https://account-id.r2.cloudflarestorage.com/my-vault/elsewhere/sessions/test%21%2A%281%29%27a.enc'
    )

    const virtualUrl = buildS3ObjectUrl(
      {
        preset: 'oss',
        endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
        bucket: 'elsewhere-oss',
        prefix: 'sync',
        pathStyle: false,
      },
      'manifest.json'
    )
    assert.equal(virtualUrl.toString(), 'https://elsewhere-oss.oss-cn-hangzhou.aliyuncs.com/sync/manifest.json')

    // 验证 AWS SigV4 与 node:crypto HMAC-SHA256 一致
    const fixedDate = new Date('2026-06-15T12:34:56.000Z')
    const body = utf8Bytes('{"hello":"world"}')
    const url = new URL('https://example-s3.test/bucket/elsewhere/manifest.json')
    const headers = signS3Request({
      method: 'PUT',
      url,
      region: 'auto',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETKEYEXAMPLE',
      payloadBytes: body,
      extraHeaders: { 'content-type': 'application/json', 'If-Match': '"etag-1"' },
      now: fixedDate,
    })

    const expectedPayloadHash = createHash('sha256').update(body).digest('hex')
    assert.equal(headers['x-amz-content-sha256'], expectedPayloadHash)
    assert.equal(headers['x-amz-date'], '20260615T123456Z')

    const canonicalRequest = [
      'PUT',
      '/bucket/elsewhere/manifest.json',
      '',
      `content-type:application/json\nhost:example-s3.test\nif-match:"etag-1"\nx-amz-content-sha256:${expectedPayloadHash}\nx-amz-date:20260615T123456Z\n`,
      'content-type;host;if-match;x-amz-content-sha256;x-amz-date',
      expectedPayloadHash,
    ].join('\n')
    const scope = '20260615/auto/s3/aws4_request'
    const sts = [
      'AWS4-HMAC-SHA256',
      '20260615T123456Z',
      scope,
      createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n')
    const kDate = createHmac('sha256', 'AWS4SECRETKEYEXAMPLE').update('20260615').digest()
    const kRegion = createHmac('sha256', kDate).update('auto').digest()
    const kService = createHmac('sha256', kRegion).update('s3').digest()
    const kSigning = createHmac('sha256', kService).update('aws4_request').digest()
    const expectedSig = createHmac('sha256', kSigning).update(sts).digest('hex')
    assert.equal(
      headers.Authorization,
      `AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/${scope}, SignedHeaders=content-type;host;if-match;x-amz-content-sha256;x-amz-date, Signature=${expectedSig}`
    )

    // 模拟 412 If-Match 冲突与正常读写删
    const store = new Map<string, { bytes: Uint8Array; etag: string }>()
    const transport = async (opts: NativeHttpRequestOptions): Promise<NativeHttpResponse> => {
      const key = new URL(opts.url).pathname
      if (opts.method === 'PUT') {
        const ifMatch = opts.headers?.['if-match'] ?? opts.headers?.['If-Match']
        const existing = store.get(key)
        if (ifMatch && existing && existing.etag !== ifMatch) {
          return { ok: false, status: 412, url: opts.url, headers: {}, text: 'PreconditionFailed' }
        }
        const bytes = opts.bodyBase64 ? base64ToBytes(opts.bodyBase64) : utf8Bytes(opts.body ?? '')
        const etag = `"etag-${store.size + 1}"`
        store.set(key, { bytes, etag })
        return { ok: true, status: 200, url: opts.url, headers: { etag }, text: '' }
      }
      if (opts.method === 'GET') {
        const existing = store.get(key)
        if (!existing) {
          return { ok: false, status: 404, url: opts.url, headers: {}, text: '' }
        }
        return {
          ok: true,
          status: 200,
          url: opts.url,
          headers: { etag: existing.etag },
          text: opts.responseEncoding === 'base64' ? '' : bytesToUtf8(existing.bytes),
          bodyBase64: opts.responseEncoding === 'base64' ? bytesToBase64(existing.bytes) : undefined,
        }
      }
      if (opts.method === 'DELETE') {
        store.delete(key)
        return { ok: true, status: 204, url: opts.url, headers: {}, text: '' }
      }
      return { ok: false, status: 400, url: opts.url, headers: {}, text: '' }
    }

    const s3 = createS3Backend(
      {
        preset: 'r2',
        endpoint: 'https://r2.example.com',
        bucket: 'vault',
        region: 'auto',
        accessKeyId: 'AKIA1',
        prefix: 'elsewhere/',
        pathStyle: true,
      },
      'SECRET1',
      transport
    )

    await s3.testConnection()
    const put1 = await s3.putObject('manifest.json', utf8Bytes('v1'))
    assert.equal(put1.etag, '"etag-1"')
    await assert.rejects(
      () => s3.putObject('manifest.json', utf8Bytes('v2'), { ifMatch: '"stale-etag"' }),
      SyncConflictError
    )
    const got = await s3.getObject('manifest.json')
    assert.equal(bytesToUtf8(got!.bytes), 'v1')
  })

  it('WebDAV: handles UTF-8 Basic Auth, nested MKCOL (including 405), dir cache, and binary round-trips', async () => {
    assert.equal(WEBDAV_MAX_FILE_BYTES, 32 * 1024 * 1024)
    const auth = encodeBasicAuth('用户@example.com', '密码-✓')
    assert.equal(auth, `Basic ${bytesToBase64(utf8Bytes('用户@example.com:密码-✓'))}`)

    assert.equal(
      buildWebdavUrl({ url: 'https://dav.jianguoyun.com/dav/', dir: '/Elsewhere' }, 'sessions/a.enc'),
      'https://dav.jianguoyun.com/dav/Elsewhere/sessions/a.enc'
    )

    const mkcolCalls: string[] = []
    const files = new Map<string, Uint8Array>()
    const existingDirs = new Set<string>(['/dav/Elsewhere/']) // 测试已存在目录返回 405

    const transport = async (opts: NativeHttpRequestOptions): Promise<NativeHttpResponse> => {
      assert.equal(opts.headers?.Authorization, auth)
      const pathname = decodeURIComponent(new URL(opts.url).pathname)
      if (opts.method === 'MKCOL') {
        mkcolCalls.push(pathname)
        if (existingDirs.has(pathname)) {
          return { ok: false, status: 405, url: opts.url, headers: {}, text: 'Method Not Allowed' }
        }
        existingDirs.add(pathname)
        return { ok: true, status: 201, url: opts.url, headers: {}, text: '' }
      }
      if (opts.method === 'PUT') {
        const bytes = opts.bodyBase64 ? base64ToBytes(opts.bodyBase64) : utf8Bytes(opts.body ?? '')
        files.set(pathname, bytes)
        return { ok: true, status: 201, url: opts.url, headers: { etag: '"wd-1"' }, text: '' }
      }
      if (opts.method === 'GET') {
        const found = files.get(pathname)
        if (!found) {
          return { ok: false, status: 404, url: opts.url, headers: {}, text: '' }
        }
        return {
          ok: true,
          status: 200,
          url: opts.url,
          headers: { etag: '"wd-1"' },
          text: '',
          bodyBase64: bytesToBase64(found),
        }
      }
      if (opts.method === 'DELETE') {
        files.delete(pathname)
        return { ok: true, status: 204, url: opts.url, headers: {}, text: '' }
      }
      return { ok: false, status: 400, url: opts.url, headers: {}, text: '' }
    }

    const webdav = createWebdavBackend(
      { preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/', username: '用户@example.com', dir: '/Elsewhere' },
      '密码-✓',
      transport
    )

    await webdav.testConnection()
    const payload = new Uint8Array([0, 1, 2, 254, 255, 42])
    await webdav.putObject('sessions/deep/nested.enc', payload)
    // 第二次写同目录应命中目录缓存，不再重复发送 MKCOL
    const mkcolCountBeforeSecondPut = mkcolCalls.length
    await webdav.putObject('sessions/deep/second.enc', utf8Bytes('ok'))
    assert.equal(mkcolCalls.length, mkcolCountBeforeSecondPut)
    assert.ok(mkcolCalls.includes('/dav/Elsewhere/'))
    assert.ok(mkcolCalls.includes('/dav/Elsewhere/sessions/'))
    assert.ok(mkcolCalls.includes('/dav/Elsewhere/sessions/deep/'))

    const loaded = await webdav.getObject('sessions/deep/nested.enc')
    assert.deepEqual(loaded!.bytes, payload)
  })

  it('GitHub: initializes empty repo, runs atomic commitBatch, detects 409 conflicts, rejects >10MB files, and supports legacyMemoryRoot', async () => {
    assert.equal(GITHUB_MAX_FILE_BYTES, 10 * 1024 * 1024)

    let emptyRepo = true
    let headCommitSha = ''
    let nextId = 1
    let forceConflictOnNextRefPatch = false
    const blobs = new Map<string, string>() // blobSha -> base64
    const commits = new Map<string, { treeSha: string }>()
    const trees = new Map<string, Array<{ path: string; type: 'blob'; sha: string }>>()

    const transport = async (opts: NativeHttpRequestOptions): Promise<NativeHttpResponse> => {
      const url = new URL(opts.url)
      const path = url.pathname.replace(/^\/repos\/owner\/repo/, '')
      const body = opts.body ? (JSON.parse(opts.body) as Record<string, unknown>) : {}

      if (opts.method === 'GET' && path === '/branches/main') {
        if (emptyRepo) {
          return okJson({ message: 'Branch not found' }, 404)
        }
        return okJson({ commit: { sha: headCommitSha } })
      }
      if (opts.method === 'GET' && path === '') {
        return okJson({ full_name: 'owner/repo', default_branch: 'main' })
      }
      if (opts.method === 'PUT' && path === '/contents/.elsewhere-init') {
        emptyRepo = false
        const blobSha = `blob-${nextId++}`
        blobs.set(blobSha, String(body.content))
        const treeSha = `tree-${nextId++}`
        trees.set(treeSha, [{ path: '.elsewhere-init', type: 'blob', sha: blobSha }])
        headCommitSha = `commit-${nextId++}`
        commits.set(headCommitSha, { treeSha })
        return okJson({ commit: { sha: headCommitSha } }, 201)
      }
      if (opts.method === 'GET' && path.startsWith('/git/trees/')) {
        const refSha = decodeURIComponent(path.replace('/git/trees/', ''))
        const commit = commits.get(refSha)
        const treeSha = commit?.treeSha ?? refSha
        const entries = trees.get(treeSha) ?? []
        return okJson({ tree: entries })
      }
      if (opts.method === 'GET' && path.startsWith('/git/blobs/')) {
        const sha = decodeURIComponent(path.replace('/git/blobs/', ''))
        const content = blobs.get(sha)
        if (!content) {
          return okJson({ message: 'Not Found' }, 404)
        }
        return okJson({ content, encoding: 'base64' })
      }
      if (opts.method === 'POST' && path === '/git/blobs') {
        const sha = `blob-${nextId++}`
        blobs.set(sha, String(body.content))
        return okJson({ sha }, 201)
      }
      if (opts.method === 'POST' && path === '/git/trees') {
        const baseTree = typeof body.base_tree === 'string' ? trees.get(body.base_tree) ?? [] : []
        const map = new Map(baseTree.map((e) => [e.path, e.sha]))
        const updates = (body.tree as Array<{ path: string; sha: string | null }>) ?? []
        for (const item of updates) {
          if (item.sha === null) {
            map.delete(item.path)
          } else {
            map.set(item.path, item.sha)
          }
        }
        const newSha = `tree-${nextId++}`
        trees.set(
          newSha,
          [...map.entries()].map(([p, sha]) => ({ path: p, type: 'blob' as const, sha }))
        )
        return okJson({ sha: newSha }, 201)
      }
      if (opts.method === 'POST' && path === '/git/commits') {
        const newCommit = `commit-${nextId++}`
        commits.set(newCommit, { treeSha: String(body.tree) })
        return okJson({ sha: newCommit }, 201)
      }
      if (opts.method === 'PATCH' && path === '/git/refs/heads/main') {
        if (forceConflictOnNextRefPatch) {
          forceConflictOnNextRefPatch = false
          return okJson({ message: 'Update is not a fast forward' }, 422)
        }
        headCommitSha = String(body.sha)
        return okJson({ object: { sha: headCommitSha } })
      }
      return okJson({ message: `Unhandled ${opts.method} ${path}` }, 404)
    }

    const gh = createGithubBackend({ repo: 'owner/repo', branch: 'main' }, 'ghp_test', transport)
    assert.equal(gh.maxFileBytes, 10 * 1024 * 1024)

    // 1. 超过 10 MB 拒绝写入
    const overLimit = new Uint8Array(GITHUB_MAX_FILE_BYTES + 1)
    await assert.rejects(() => gh.putObject('files/huge.bin', overLimit), /10 MB/)

    // 2. 空仓库自动创建 .elsewhere-init 并执行 commitBatch
    await gh.commitBatch!({
      puts: [
        { path: 'manifest.json', bytes: utf8Bytes('{"version":1}') },
        { path: 'sessions/s1.json', bytes: utf8Bytes('{"id":"s1"}') },
      ],
      deletes: [],
    })
    assert.equal(emptyRepo, false)
    assert.equal(bytesToUtf8((await gh.getObject('manifest.json'))!.bytes), '{"version":1}')
    assert.equal(bytesToUtf8((await gh.getObject('sessions/s1.json'))!.bytes), '{"id":"s1"}')

    // 3. 分支前进冲突返回 GithubBranchMovedError
    forceConflictOnNextRefPatch = true
    await assert.rejects(
      () => gh.putObject('manifest.json', utf8Bytes('{"version":1,"n":2}')),
      GithubBranchMovedError
    )

    // 4. legacyMemoryRoot 扁平根目录 Markdown 读写不写入 manifest.json
    const committed = await commitLegacyGithubMemoryChanges({
      config: { repo: 'owner/repo', branch: 'main' },
      token: 'ghp_test',
      headSha: headCommitSha,
      pushes: [{ path: 'MEMORY.md', content: '# Legacy Memory', updatedAt: 1000 }],
      remoteDeletes: [],
      transport,
    })
    assert.ok(committed.blobShas['MEMORY.md'])
    const legacyNotes = await fetchLegacyGithubMemoryNotes(
      { repo: 'owner/repo', branch: 'main' },
      'ghp_test',
      transport
    )
    assert.ok(legacyNotes.notes.some((n) => n.path === 'MEMORY.md' && n.content === '# Legacy Memory'))
  })

  it('GitHub: stale legacy head aborts with GithubBranchMovedError before any POST or PATCH', async () => {
    let headCommitSha = ''
    let nextId = 1
    const blobs = new Map<string, string>()
    const commits = new Map<string, { treeSha: string }>()
    const trees = new Map<string, Array<{ path: string; type: 'blob'; sha: string }>>()
    let writeRequests = 0
    let counting = false

    const transport = async (opts: NativeHttpRequestOptions): Promise<NativeHttpResponse> => {
      const url = new URL(opts.url)
      const path = url.pathname.replace(/^\/repos\/owner\/repo/, '')
      const body = opts.body ? (JSON.parse(opts.body) as Record<string, unknown>) : {}
      if (counting && (opts.method === 'POST' || opts.method === 'PATCH' || opts.method === 'PUT')) {
        writeRequests += 1
      }
      if (opts.method === 'GET' && path === '/branches/main') {
        return okJson({ commit: { sha: headCommitSha } })
      }
      if (opts.method === 'PUT' && path === '/contents/.elsewhere-init') {
        const blobSha = `blob-${nextId++}`
        blobs.set(blobSha, String(body.content))
        const treeSha = `tree-${nextId++}`
        trees.set(treeSha, [{ path: '.elsewhere-init', type: 'blob', sha: blobSha }])
        headCommitSha = `commit-${nextId++}`
        commits.set(headCommitSha, { treeSha })
        return okJson({ commit: { sha: headCommitSha } }, 201)
      }
      if (opts.method === 'GET' && path.startsWith('/git/trees/')) {
        const refSha = decodeURIComponent(path.replace('/git/trees/', ''))
        const commit = commits.get(refSha)
        const treeSha = commit?.treeSha ?? refSha
        return okJson({ tree: trees.get(treeSha) ?? [] })
      }
      if (opts.method === 'GET' && path.startsWith('/git/blobs/')) {
        const sha = decodeURIComponent(path.replace('/git/blobs/', ''))
        const content = blobs.get(sha)
        if (!content) {
          return okJson({ message: 'Not Found' }, 404)
        }
        return okJson({ content, encoding: 'base64' })
      }
      if (opts.method === 'POST' && path === '/git/blobs') {
        const sha = `blob-${nextId++}`
        blobs.set(sha, String(body.content))
        return okJson({ sha }, 201)
      }
      if (opts.method === 'POST' && path === '/git/trees') {
        const baseTree = typeof body.base_tree === 'string' ? trees.get(body.base_tree) ?? [] : []
        const map = new Map(baseTree.map((e) => [e.path, e.sha]))
        for (const item of (body.tree as Array<{ path: string; sha: string | null }>) ?? []) {
          if (item.sha === null) {
            map.delete(item.path)
          } else {
            map.set(item.path, item.sha)
          }
        }
        const newSha = `tree-${nextId++}`
        trees.set(newSha, [...map.entries()].map(([p, sha]) => ({ path: p, type: 'blob' as const, sha })))
        return okJson({ sha: newSha }, 201)
      }
      if (opts.method === 'POST' && path === '/git/commits') {
        const newCommit = `commit-${nextId++}`
        commits.set(newCommit, { treeSha: String(body.tree) })
        return okJson({ sha: newCommit }, 201)
      }
      if (opts.method === 'PATCH' && path === '/git/refs/heads/main') {
        headCommitSha = String(body.sha)
        return okJson({ object: { sha: headCommitSha } })
      }
      return okJson({ message: `Unhandled ${opts.method} ${path}` }, 404)
    }

    // 初始提交，建立 legacy 扁平记忆布局
    await commitLegacyGithubMemoryChanges({
      config: { repo: 'owner/repo', branch: 'main' },
      token: 'ghp_test',
      headSha: null,
      pushes: [{ path: 'MEMORY.md', content: '# seed', updatedAt: 1000 }],
      remoteDeletes: [],
      transport,
    })
    // 读取当时的 head（随后将被外部推进，变为过期）
    const { headSha: staleHeadSha } = await fetchLegacyGithubMemoryNotes(
      { repo: 'owner/repo', branch: 'main' },
      'ghp_test',
      transport
    )
    assert.ok(staleHeadSha)

    // 外部写入推进分支头
    const external = createGithubBackend({ repo: 'owner/repo', branch: 'main' }, 'ghp_test', transport)
    await external.putObject('EXTERNAL.md', utf8Bytes('external write'))
    assert.notEqual(headCommitSha, staleHeadSha)

    // 用过期的 head 提交：必须在任何写入请求之前失败
    counting = true
    await assert.rejects(
      commitLegacyGithubMemoryChanges({
        config: { repo: 'owner/repo', branch: 'main' },
        token: 'ghp_test',
        headSha: staleHeadSha,
        pushes: [{ path: 'MEMORY.md', content: '# stale write', updatedAt: 2000 }],
        remoteDeletes: [],
        transport,
      }),
      GithubBranchMovedError
    )
    assert.equal(writeRequests, 0)
  })
})
