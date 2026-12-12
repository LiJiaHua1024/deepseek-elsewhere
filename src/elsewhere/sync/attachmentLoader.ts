import { useCloudSyncStore } from './config.js'

type AttachmentDownloader = (fileId: string) => Promise<boolean>

let downloader: AttachmentDownloader | null = null

export const registerRemoteAttachmentDownloader = (fn: AttachmentDownloader | null) => {
  downloader = fn
}

export const isRemoteAttachmentAvailable = (fileId: string): boolean => {
  const { config, remoteFileIds } = useCloudSyncStore.getState()
  return (
    config.enabled &&
    config.syncChats &&
    config.syncAttachments &&
    Object.hasOwn(remoteFileIds, fileId)
  )
}

export const ensureRemoteAttachmentDownloaded = async (fileId: string): Promise<boolean> => {
  if (!downloader || !isRemoteAttachmentAvailable(fileId)) {
    return false
  }
  return downloader(fileId)
}
