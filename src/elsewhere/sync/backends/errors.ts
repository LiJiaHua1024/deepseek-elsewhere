export class SyncConflictError extends Error {
  readonly status: number

  constructor(message = 'Remote sync state changed concurrently', status = 412) {
    super(message)
    this.name = 'SyncConflictError'
    this.status = status
  }
}

export class SyncBackendError extends Error {
  readonly status: number
  readonly isNetwork: boolean

  constructor(message: string, options?: { status?: number; isNetwork?: boolean }) {
    super(message)
    this.name = 'SyncBackendError'
    this.status = options?.status ?? 0
    this.isNetwork = options?.isNetwork ?? false
  }
}

export const isNetworkLikeError = (error: unknown): boolean => {
  if (error instanceof SyncBackendError) {
    return error.isNetwork || error.status === 0 || error.status >= 500 || error.status === 429
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return false
  }
  if (error instanceof Error) {
    return /network|timeout|timed out|failed to fetch|connection|socket|dns|econn|enotfound/i.test(
      error.message
    )
  }
  return false
}
