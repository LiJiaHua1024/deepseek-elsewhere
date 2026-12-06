import clsx from 'clsx'
import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { android } from '../../app/android.js'
import { useAndroidBackInterception } from '../../app/useAndroidBackInterception.js'
import { useIsMobile } from '../../app/viewport.js'
import { IconCloseOutline16 } from '../../components/base/icons.js'
import { PythonImageGallery } from '../python/PythonCharts.js'
import { getSearchEngineLabel } from '../search/config.js'
import { useIsZh, zt } from '../text.js'
import { closeToolDetail, useToolDetail } from './toolDetailState.js'
import type { ClientToolCallBlock } from './types.js'
import styles from './ToolDetailSheet.module.css'

const formatServiceLabel = (block: ClientToolCallBlock, zh: boolean): string => {
  if (block.meta?.kind === 'search') {
    const engine = getSearchEngineLabel(block.meta.engine, zh)
    return zt(`内置搜索 · ${engine}`, `Built-in Search · ${engine}`)
  }
  if (block.name === 'web_search') {
    return zt('内置搜索', 'Built-in Search')
  }
  if (block.name === 'web_fetch') {
    return zt('内置网页读取', 'Built-in Page Fetch')
  }
  if (block.name === 'run_python') {
    return zt('内置 Python', 'Built-in Python')
  }
  if (block.name === 'search_history') {
    return zt('内置历史检索', 'Built-in History Search')
  }
  if (block.name === 'memory_read' || block.name === 'memory_search' || block.name === 'memory_write') {
    return zt('聊天记忆', 'Chat Memory')
  }
  return block.serverName || (zt('内置工具', 'Built-in Tool'))
}

const formatStatusAndDuration = (block: ClientToolCallBlock): string => {
  let statusText: string
  switch (block.status) {
    case 'awaiting_confirmation':
      statusText = zt('等待确认', 'Awaiting confirmation')
      break
    case 'running':
      statusText = zt('运行中', 'Running')
      break
    case 'done':
      statusText = zt('已完成', 'Done')
      break
    case 'error':
      statusText = zt('失败', 'Failed')
      break
    case 'denied':
      statusText = zt('已拒绝', 'Denied')
      break
    case 'stopped':
      statusText = zt('已停止', 'Stopped')
      break
    case 'aborted_loop':
      statusText = zt('已停止重复调用', 'Stopped')
      break
  }
  if (block.endedAt === undefined) {
    return statusText
  }
  const ms = Math.max(0, block.endedAt - block.startedAt)
  const durationText =
    ms < 100
      ? zt('< 0.1 秒', '< 0.1s')
      : ms < 10_000
        ? zt(`${(ms / 1000).toFixed(1)} 秒`, `${(ms / 1000).toFixed(1)}s`)
        : zt(`${Math.round(ms / 1000)} 秒`, `${Math.round(ms / 1000)}s`)
  return `${statusText} · ${durationText}`
}

export const ToolDetailSheet = () => {
  const block = useToolDetail((state) => state.block)
  if (!block) {
    return null
  }
  return <ToolDetailContent block={block} />
}

const ToolDetailContent = ({ block }: { block: ClientToolCallBlock }) => {
  const zh = useIsZh()
  const isMobile = useIsMobile()
  const bottomSheet = isMobile || Boolean(android)

  useAndroidBackInterception(true)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeToolDetail()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const argsText = block.rawInput ?? JSON.stringify(block.input, null, 2)
  const resultText =
    block.error ??
    block.output ??
    (block.status === 'awaiting_confirmation'
      ? zt('等待确认…', 'Awaiting confirmation...')
      : block.status === 'running'
        ? zt('执行中…', 'Running...')
        : '')
  const truncated =
    Boolean(block.meta && 'truncated' in block.meta && block.meta.truncated)
  const pythonImages = block.meta?.kind === 'python' ? (block.meta.images ?? []) : []

  return createPortal(
    <div
      className={clsx(styles.overlay, bottomSheet && styles.sheetOverlay)}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          closeToolDetail()
        }
      }}
    >
      <section
        className={clsx(styles.panel, bottomSheet && styles.sheet)}
        role="dialog"
        aria-modal="true"
        aria-label={zt('工具调用详情', 'Tool Call Details')}
      >
        {bottomSheet ? <div className={styles.handle} aria-hidden="true" /> : null}
        <header className={styles.header}>
          <h2 className={styles.title}>{zt('工具调用详情', 'Tool Call Details')}</h2>
          {!bottomSheet ? (
            <button
              type="button"
              className={styles.closeButton}
              aria-label={zt('关闭', 'Close')}
              onClick={closeToolDetail}
            >
              <IconCloseOutline16 />
            </button>
          ) : null}
        </header>

        <dl className={styles.metaList}>
          <div className={styles.metaRow}>
            <dt>{zt('来源服务', 'Service')}</dt>
            <dd>{formatServiceLabel(block, zh)}</dd>
          </div>
          <div className={styles.metaRow}>
            <dt>{zt('工具名称', 'Tool')}</dt>
            <dd className={styles.mono}>{block.displayName ?? block.name}</dd>
          </div>
          <div className={styles.metaRow}>
            <dt>{zt('状态与耗时', 'Status')}</dt>
            <dd className={clsx(block.status === 'error' && styles.errorText)}>
              <span>{formatStatusAndDuration(block)}</span>
              {truncated ? (
                <span className={styles.truncatedBadge}>{zt('已截断', 'Truncated')}</span>
              ) : null}
            </dd>
          </div>
        </dl>

        <div className={styles.section}>
          <div className={styles.sectionLabel}>{zt('传入参数', 'Arguments')}</div>
          <pre className={styles.codeBox}>{argsText}</pre>
        </div>

        <div className={styles.section}>
          <div className={styles.sectionLabel}>{block.name === 'memory_write' ? (zt('写入内容', 'Write diff')) : zt('返回结果', 'Result')}</div>
          <pre
            className={clsx(
              styles.codeBox,
              (block.status === 'error' || block.status === 'denied') && styles.errorText
            )}
          >
            {resultText}
          </pre>
          {pythonImages.length > 0 ? <PythonImageGallery images={pythonImages} compact /> : null}
        </div>
      </section>
    </div>,
    document.body
  )
}
