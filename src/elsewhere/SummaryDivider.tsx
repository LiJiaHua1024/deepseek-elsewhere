import { memo } from 'react'
import { useElsewherePrefs } from './preferences.js'
import { openSessionStatus } from './statusSheetState.js'
import { useText } from './text.js'
import styles from './SummaryDivider.module.css'

/** 已触发自动摘要时，在消息流对应位置展示轻分割提示，点击可查看摘要详情。 */
export const SummaryDivider = memo(function SummaryDivider({
  sessionId,
  summarizedRounds,
}: {
  sessionId: string
  summarizedRounds: number
}) {
  const tx = useText()
  const showUsageInChat = useElsewherePrefs((state) => state.showUsageInChat)

  if (!showUsageInChat || summarizedRounds <= 0) {
    return null
  }

  const label = tx(
    '已自动摘要较早 {rounds} 轮 · 查看',
    `Summarized {rounds} earlier ${summarizedRounds === 1 ? 'turn' : 'turns'} · View`,
    { rounds: summarizedRounds }
  )

  return (
    <div className={styles.divider}>
      <span className={styles.line} aria-hidden="true" />
      <button
        type="button"
        className={styles.pill}
        onClick={() => openSessionStatus(sessionId, true)}
      >
        {label}
      </button>
      <span className={styles.line} aria-hidden="true" />
    </div>
  )
})
